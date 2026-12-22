// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { resolve } from 'node:path';
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { isIP } from 'node:net';
import { SSMClient, SendCommandCommand, GetCommandInvocationCommand } from '@aws-sdk/client-ssm';
import { STSClient, GetCallerIdentityCommand } from '@aws-sdk/client-sts';
import type { CustomerRecord } from '@lotus-orch/shared';
import { OrchCliError, OrchHttpClient } from '../http-client.js';
import { runCommand } from './exec.js';

export function assertNoActiveOffices(customers: CustomerRecord[]): void {
  if (!Array.isArray(customers)) throw new OrchCliError('Could not verify customer offices.');
  const active = customers.filter(
    (c) =>
      (c.status === 'ready' && c.run_status !== 'finished') ||
      c.status === 'leaving' ||
      c.run_status === 'working' ||
      (c.office.state !== 'none' && c.office.state !== 'removed'),
  );
  if (active.length > 0) {
    throw new OrchCliError(`bring-down refused: ${active.length} customer office(s) or work in progress.`);
  }
}

async function freezeProvider(
  repoRoot: string,
  region: string,
  account: string,
  deployment: Record<string, { value: string }>,
): Promise<void> {
  const id = deployment.backend_instance_id?.value;
  const host = deployment.backend_private_ip?.value;
  const secret = deployment.secret_arn?.value;
  if (
    !id ||
    !/^i-[0-9a-f]+$/.test(id) ||
    !host ||
    isIP(host) !== 4 ||
    !secret ||
    !secret.startsWith(`arn:aws:secretsmanager:${region}:${account}:secret:`) ||
    !/^arn:[a-zA-Z0-9:/_+=.@-]+$/.test(secret)
  ) {
    throw new OrchCliError('Could not verify the private backend identity.');
  }
  const actual = await new STSClient({ region }).send(new GetCallerIdentityCommand({}));
  if (actual.Account !== account) throw new OrchCliError('AWS caller is not in the provider account.');

  const sql = Buffer.from(readFileSync(resolve(repoRoot, 'scripts/guard-teardown.sql'), 'utf8')).toString(
    'base64',
  );
  const script = [
    'set -euo pipefail',
    `export PGHOST=${host} PGUSER=postgres PGDATABASE=orch`,
    `export PGPASSWORD=$(aws secretsmanager get-secret-value --region ${region} --secret-id ${secret} --query SecretString --output text | jq -er .windmill_db_password)`,
    `printf '%s' '${sql}' | base64 -d | psql -X -qAt -v ON_ERROR_STOP=1`,
  ].join('\n');
  // The database rechecks under an exclusive lock. Delayed calls cannot create
  // resources between the safety check and infrastructure destruction.
  const ssm = new SSMClient({ region });
  const response = await ssm.send(
    new SendCommandCommand({
      InstanceIds: [id],
      DocumentName: 'AWS-RunShellScript',
      TimeoutSeconds: 150,
      Parameters: { commands: [script], executionTimeout: ['120'] },
    }),
  );
  const commandId = response.Command?.CommandId;
  if (!commandId) throw new OrchCliError('Could not dispatch the provider teardown guard.');
  for (let attempt = 0; attempt < 60; attempt++) {
    await new Promise((r) => setTimeout(r, 3000));
    const result = await ssm
      .send(
        new GetCommandInvocationCommand({
          CommandId: commandId,
          InstanceId: id,
        }),
      )
      .catch((error) => {
        if (error.name === 'InvocationDoesNotExist') return null;
        throw error;
      });
    if (!result || ['Pending', 'InProgress', 'Delayed'].includes(result.Status ?? '')) continue;
    if (
      result.Status === 'Success' &&
      result.StandardOutputContent?.split(/\r?\n/).includes('ORCH_TEARDOWN_FROZEN')
    )
      return;
    throw new OrchCliError(
      'bring-down refused: the private teardown guard did not confirm that all offices are inactive.',
    );
  }
  throw new OrchCliError(
    'Teardown guard timed out. No destroy was started. Check the private SSM invocation before retrying.',
  );
}

type StateSummary = {lineage:string;serial:number;resources:string[]};
export function summarizeState(state: any): StateSummary {
  if (typeof state?.lineage!=='string' || !Number.isInteger(state.serial) || !Array.isArray(state.resources))
    throw new OrchCliError('Cannot verify deployment state.');
  const resources = state.resources.flatMap((r:any)=>(r.instances??[]).map((i:any)=>createHash('sha256')
    .update(JSON.stringify([r.mode,r.module??'',r.type,r.name,i.index_key??'',i.attributes?.id??''])).digest('hex'))).sort();
  return {lineage:state.lineage,serial:state.serial,resources};
}
export function verifyResumeState(previous: StateSummary, current: StateSummary) {
  if(previous.lineage!==current.lineage || current.serial<previous.serial ||
    current.resources.some(x=>!previous.resources.includes(x)))
    throw new OrchCliError('Deployment state changed since the teardown guard; refusing to resume.');
}
export async function runBringDown(repoRoot: string, resume=false): Promise<void> {
  const endpoint = process.env.ORCH_ENDPOINT?.trim();
  const operatorToken = process.env.ORCH_OPERATOR_TOKEN?.trim();
  if (!endpoint || !operatorToken) {
    throw new OrchCliError(
      'ORCH_ENDPOINT and ORCH_OPERATOR_TOKEN are required to check active offices before bring-down.',
    );
  }

  // Fail closed on active customer offices before attempting any AWS or OpenTofu
  // operation. The private database guard below rechecks before destruction.
  if (!resume) {
    const client = new OrchHttpClient(endpoint, operatorToken);
    await client.assertOperator();
    assertNoActiveOffices((await client.listCustomers()).customers);
  }

  const infraDir = resolve(repoRoot, 'infra');
  const awsAccountId = process.env.ORCH_AWS_ACCOUNT_ID?.trim() ?? '';
  const awsRegion = process.env.ORCH_AWS_REGION?.trim() ?? '';
  if (!/^\d{12}$/.test(awsAccountId) || !/^[a-z]{2}(-[a-z]+)+-[0-9]$/.test(awsRegion))
    throw new OrchCliError('Supply the provider account and Region for teardown.');
  const receiptPath=resolve(infraDir,'.build','teardown-receipt.json');
  if (existsSync(receiptPath) && !resume)
    throw new OrchCliError('A guarded teardown was previously started. Use bring-down --resume after inspecting state.');
  const readState=()=>summarizeState(JSON.parse(runCommand('tofu',['state','pull'],infraDir)));
  const identity=await new STSClient({region:awsRegion}).send(new GetCallerIdentityCommand({}));
  if (identity.Account!==awsAccountId) throw new OrchCliError('Wrong provider account.');

  const cognitoPoolId = process.env.ORCH_COGNITO_USER_POOL_ID?.trim() ?? '';
  const cognitoClientId = process.env.ORCH_COGNITO_APP_CLIENT_ID?.trim() ?? '';
  const litellmEndpoint = process.env.ORCH_LITELLM_ENDPOINT?.trim() ?? '';
  const route53Domain = process.env.ORCH_ROUTE53_DOMAIN?.trim() ?? '';
  const route53ZoneId = process.env.ORCH_ROUTE53_ZONE_ID?.trim() ?? '';

  if (resume) {
    if (!existsSync(receiptPath)) throw new OrchCliError('No prior verified teardown receipt exists.');
    const receipt=JSON.parse(readFileSync(receiptPath,'utf8'));
    if(receipt.account!==awsAccountId||receipt.region!==awsRegion||receipt.endpoint!==endpoint.replace(/\/$/,''))
      throw new OrchCliError('Teardown receipt belongs to another deployment.');
    const issuer=`https://cognito-idp.${awsRegion}.amazonaws.com/${cognitoPoolId}`;
    const {payload}=await jwtVerify(operatorToken,createRemoteJWKSet(new URL(issuer+'/.well-known/jwks.json')),
      {issuer,audience:cognitoClientId}).catch(()=>{throw new OrchCliError('A fresh operator ID token is required.');});
    if(payload.token_use!=='id'||!Array.isArray(payload['cognito:groups'])||!payload['cognito:groups'].includes('orch-operators'))
      throw new OrchCliError('Operator role required.');
    verifyResumeState(receipt.state,readState());
  } else {
    const deployed=JSON.parse(runCommand('tofu',['output','-json'],infraDir));
    if(deployed.orch_endpoint?.value!==endpoint.replace(/\/$/,'')) throw new OrchCliError('Refusing to remove a different deployment.');
    await freezeProvider(repoRoot,awsRegion,awsAccountId,deployed);
    mkdirSync(resolve(infraDir,'.build'),{recursive:true});
    // Only the verified deployment lineage and hashed resource identities are retained.
    writeFileSync(receiptPath+'.tmp',JSON.stringify({account:awsAccountId,region:awsRegion,endpoint:endpoint.replace(/\/$/,''),state:readState()}),{mode:0o600});
    renameSync(receiptPath+'.tmp',receiptPath);
  }
  console.log('Provider is frozen and the private guard confirmed no active offices.');
  try {
    runCommand(
      'tofu',
      [
        'destroy',
        '-auto-approve',
        '-input=false',
        `-var=aws_account_id=${awsAccountId}`,
        `-var=aws_region=${awsRegion}`,
        `-var=cognito_user_pool_id=${cognitoPoolId}`,
        `-var=cognito_app_client_id=${cognitoClientId}`,
        `-var=litellm_endpoint=${litellmEndpoint}`,
        `-var=litellm_model=${process.env.ORCH_LITELLM_MODEL || "gpt-4o-mini"}`,
        `-var=route53_domain=${route53Domain}`,
        `-var=route53_zone_id=${route53ZoneId}`,
      ],
      infraDir,
      true,
    );
  } catch {
    throw new OrchCliError(
      'Destroy was not confirmed. Provider remains frozen. Inspect OpenTofu state; use bring-down --resume with a fresh operator token for the same verified deployment.',
    );
  }
  if (existsSync(receiptPath)) unlinkSync(receiptPath);
  console.log('bring-down completed: all provider resources removed.');
}
