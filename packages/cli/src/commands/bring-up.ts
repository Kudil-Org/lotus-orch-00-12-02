// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CloudFrontClient, CreateInvalidationCommand } from '@aws-sdk/client-cloudfront';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  DescribeInstanceInformationCommand,
  GetCommandInvocationCommand,
  SendCommandCommand,
  SSMClient,
} from '@aws-sdk/client-ssm';
import * as yaml from 'js-yaml';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import type { TemplateKind } from '@lotus-orch/shared';
import { OrchCliError, OrchHttpClient } from '../http-client.js';
import { runCommand } from './exec.js';

interface ComposeService {
  image?: string;
  '<<'?: ComposeService | ComposeService[];
}

interface ComposeDoc {
  services: Record<string, ComposeService>;
}

function requireEnv(name: string): string {
  const val = process.env[name]?.trim();
  if (!val) {
    throw new OrchCliError(`Missing required environment variable: ${name}`);
  }
  return val;
}

function contentTypeFor(file: string): string {
  if (file.endsWith('.html')) return 'text/html; charset=utf-8';
  if (file.endsWith('.js')) return 'application/javascript; charset=utf-8';
  if (file.endsWith('.css')) return 'text/css; charset=utf-8';
  if (file.endsWith('.json')) return 'application/json; charset=utf-8';
  if (file.endsWith('.svg')) return 'image/svg+xml';
  return 'application/octet-stream';
}

function walkFiles(dir: string, base = ''): Array<{ rel: string; full: string }> {
  const out: Array<{ rel: string; full: string }> = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const rel = base ? `${base}/${entry}` : entry;
    if (statSync(full).isDirectory()) {
      out.push(...walkFiles(full, rel));
    } else {
      out.push({ rel, full });
    }
  }
  return out;
}

function resolveServiceImage(svc: ComposeService): string | undefined {
  if (svc.image) return svc.image;
  const merged = svc['<<'];
  if (!merged) return undefined;
  const list = Array.isArray(merged) ? merged : [merged];
  for (const item of list) {
    const img = resolveServiceImage(item);
    if (img) return img;
  }
  return undefined;
}

export function extractExpectedImagesFromCompose(composeYamlPath: string): string[] {
  const doc = yaml.load(readFileSync(composeYamlPath, 'utf8')) as ComposeDoc;
  const images = new Set<string>();
  for (const [name, svc] of Object.entries(doc.services ?? {})) {
    const image = resolveServiceImage(svc);
    if (!image) {
      throw new OrchCliError(`Service "${name}" in compose file has no pinned image.`);
    }
    if (image.endsWith(':latest') || !image.includes(':')) {
      throw new OrchCliError(`Refusing non-pinned image in compose file: ${image}`);
    }
    images.add(image);
  }
  return [...images];
}

export async function runBringUp(repoRoot: string): Promise<void> {
  if (existsSync(resolve(repoRoot,'infra/.build/teardown-receipt.json')))
    throw new OrchCliError('An incomplete guarded teardown exists. Finish the authorized bring-down before bring-up.');

  // Fail before provisioning if required local tooling is missing.
  runCommand('aws',['--version'],repoRoot);
  const awsAccountId = requireEnv('ORCH_AWS_ACCOUNT_ID');
  const awsRegion = process.env.ORCH_AWS_REGION?.trim() || 'ap-south-1';
  const cognitoPoolId = requireEnv('ORCH_COGNITO_USER_POOL_ID');
  const cognitoClientId = requireEnv('ORCH_COGNITO_APP_CLIENT_ID');
  const litellmEndpoint = requireEnv('ORCH_LITELLM_ENDPOINT');
  const route53Domain = requireEnv('ORCH_ROUTE53_DOMAIN');
  const route53ZoneId = process.env.ORCH_ROUTE53_ZONE_ID?.trim() ?? '';
  const operatorToken = requireEnv('ORCH_OPERATOR_TOKEN');

  const modelUrl = new URL(litellmEndpoint);
  if (
    modelUrl.protocol !== 'https:' ||
    modelUrl.username ||
    modelUrl.password ||
    modelUrl.search ||
    modelUrl.hash
  )
    throw new OrchCliError('Use a credential-free HTTPS LiteLLM URL.');
  if (!/^[a-z]{2}(-[a-z]+)+-[0-9]$/.test(awsRegion)) throw new OrchCliError('Invalid provider Region.');
  if (!/^\d{12}$/.test(awsAccountId) || !cognitoPoolId.startsWith(awsRegion + '_'))
    throw new OrchCliError('Invalid provider account or Cognito pool Region.');
  // Validate the operator and account before provisioning billable resources.
  const issuer = `https://cognito-idp.${awsRegion}.amazonaws.com/${cognitoPoolId}`;
  try {
    const { payload } = await jwtVerify(
      operatorToken,
      createRemoteJWKSet(new URL(issuer + '/.well-known/jwks.json')),
      {
        issuer,
        audience: cognitoClientId,
      },
    );
    if (
      payload.token_use !== 'id' ||
      !payload.sub ||
      !Array.isArray(payload['cognito:groups']) ||
      !payload['cognito:groups'].includes('orch-operators')
    )
      throw new Error('Operator role required');
  } catch {
    throw new OrchCliError('Supply a current Cognito ID token for an orch-operators member before bring-up.');
  }
  const identity = await new STSClient({ region: awsRegion }).send(new GetCallerIdentityCommand({}));
  if (identity.Account !== awsAccountId) throw new OrchCliError('AWS caller is not in the provider account.');
  runCommand('node', ['scripts/verify-p01.mjs'], repoRoot, true);

  const sowDir = resolve(repoRoot, 'sow');
  const composePath = resolve(sowDir, 'orch.compose.yaml');
  extractExpectedImagesFromCompose(composePath);
  const compose = yaml.load(readFileSync(composePath, 'utf8')) as ComposeDoc;
  const checks = Object.entries(compose.services).map(([service, definition]) => {
    const image = resolveServiceImage(definition)!;
    if (!/^[a-zA-Z0-9._/:-]+$/.test(image) || !/^[a-z_]+$/.test(service))
      throw new OrchCliError('Invalid container definition.');
    return 'verify ' + service + ' ' + image + ' ' + (service === 'windmill_worker' ? 2 : 1);
  });

  // 1. Build service Lambda bundle & UI dist
  runCommand('npm', ['run', 'build', '--workspace=@lotus-orch/shared'], repoRoot);
  runCommand('npm', ['run', 'build', '--workspace=@lotus-orch/service'], repoRoot);
  runCommand('npm', ['run', 'bundle:lambda', '--workspace=@lotus-orch/service'], repoRoot);
  runCommand('npm', ['run', 'build', '--workspace=@lotus-orch/ui'], repoRoot);

  // Existing public template contract requires bucket policy to be usable. Never turn off account-wide protection.
  try {
    const policy = JSON.parse(runCommand('aws',['s3control','get-public-access-block','--account-id',awsAccountId,
      '--region',awsRegion,'--output','json'],repoRoot)) as {PublicAccessBlockConfiguration?: {BlockPublicPolicy?:boolean;RestrictPublicBuckets?:boolean}};
    const settings=policy.PublicAccessBlockConfiguration;
    if (settings?.BlockPublicPolicy || settings?.RestrictPublicBuckets)
      throw new OrchCliError('Account S3 public-access protection blocks the supplied public template contract. Obtain an approved private-template approach before bring-up.');
  } catch (err) {
    if (err instanceof OrchCliError) throw err;
    const stderr = String((err as {stderr?:unknown})?.stderr ?? '');
    if (!stderr.includes('NoSuchPublicAccessBlockConfiguration'))
      throw new OrchCliError('Could not verify account-level S3 public-access settings. Bring-up stopped before applying infrastructure.');
  }
  // 2. Apply OpenTofu infrastructure
  const infraDir = resolve(repoRoot, 'infra');
  runCommand('tofu', ['init', '-input=false'], infraDir, true);
  runCommand(
    'tofu',
    [
      'apply',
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

  const outputs = JSON.parse(runCommand('tofu', ['output', '-json'], infraDir)) as Record<
    string,
    { value: string }
  >;
  const endpoint = outputs.orch_endpoint?.value;
  const uiBucket = outputs.ui_bucket?.value;
  const cfDistId = outputs.cloudfront_distribution_id?.value;
  const backendInstanceId = outputs.backend_instance_id?.value;
  const backendPrivateIp = outputs.backend_private_ip?.value;
  const dataVolumeId=outputs.backend_data_volume_id?.value;
  const secretArn = outputs.secret_arn?.value;
  const windmillTokenArn = outputs.windmill_token_arn?.value;

  if (!endpoint || !uiBucket || !cfDistId || !backendInstanceId || !backendPrivateIp || !dataVolumeId || !/^vol-[0-9a-f]+$/.test(dataVolumeId) || !secretArn || !windmillTokenArn) {
    throw new OrchCliError('OpenTofu did not produce required outputs.');
  }

  if (!windmillTokenArn.startsWith(`arn:aws:secretsmanager:${awsRegion}:${awsAccountId}:secret:`) || !/^arn:[a-zA-Z0-9:/_+=.@-]+$/.test(windmillTokenArn))
    throw new OrchCliError('Could not verify Windmill token secret identity.');
  // 3. Upload UI bundle with runtime config (no secrets)
  const uiDistDir = resolve(repoRoot, 'packages/ui/dist');
  const s3 = new S3Client({ region: awsRegion });
  for (const file of walkFiles(uiDistDir)) {
    await s3.send(
      new PutObjectCommand({
        Bucket: uiBucket,
        Key: `ui/${file.rel}`,
        Body: readFileSync(file.full),
        ContentType: contentTypeFor(file.rel),
      }),
    );
  }
  await s3.send(
    new PutObjectCommand({
      Bucket: uiBucket,
      Key: 'ui/orch-config.json',
      Body: JSON.stringify({
        endpointUrl: endpoint,
        cognitoUserPoolId: cognitoPoolId,
        cognitoAppClientId: outputs.portal_client_id!.value,
        cognitoDomain: outputs.portal_domain!.value,
        operatorGroup: outputs.operator_group!.value,
        litellmModel: process.env.ORCH_LITELLM_MODEL || 'gpt-4o-mini',
        cognitoRegion: awsRegion,
        litellmEndpoint,
        litellmAuthMode: "cognito",
      }),
      ContentType: 'application/json',
    }),
  );
  const cf = new CloudFrontClient({ region: awsRegion });
  await cf.send(
    new CreateInvalidationCommand({
      DistributionId: cfDistId,
      InvalidationBatch: {
        CallerReference: String(Date.now()),
        Paths: { Quantity: 1, Items: ['/*'] },
      },
    }),
  );

  // 4. Bring up private backend containers via SSM and verify exact image tags + digests
  const composeB64 = Buffer.from(readFileSync(resolve(sowDir, 'orch.compose.yaml'), 'utf8')).toString(
    'base64',
  );
  const clickhouseSqlB64 = Buffer.from(
    readFileSync(resolve(sowDir, 'events.clickhouse.sql'), 'utf8'),
  ).toString('base64');
  const pgSchemaB64 = Buffer.from(
    readFileSync(resolve(repoRoot, 'packages/service/src/db/schema.sql'), 'utf8'),
  ).toString('base64');
  const flowJson = JSON.parse(
    readFileSync(resolve(repoRoot, 'windmill/orch_workflow_runner.flow.json'), 'utf8'),
  ) as Record<string, unknown>;
  const flowCreateB64 = Buffer.from(JSON.stringify({ path: 'f/orch/workflow_runner', ...flowJson })).toString(
    'base64',
  );

  const script = [
    '#!/bin/bash',
    'set -euo pipefail',
    'cloud-init status --wait >/dev/null || echo Cloud-init-repair-required',
    `export ORCH_DATA_VOLUME_ID=${dataVolumeId}`,
    // Run in a subshell so the healthy-host early exit does not skip service bootstrap.
    '(',
    readFileSync(resolve(repoRoot,'scripts/prepare-backend.sh'),'utf8').replace(/\r/g,''),
    ')',
    `SECRET_JSON=$(aws secretsmanager get-secret-value --region ${awsRegion} --secret-id ${secretArn} --query SecretString --output text)`,
    `export REGION=${awsRegion} SECRET_ID=${secretArn} TOKEN_SECRET_ID=${windmillTokenArn} PORTAL=${endpoint}`,
    `export BIND_ADDRESS=${backendPrivateIp}`,
    `export WINDMILL_BASE_URL=http://${backendPrivateIp}:8000`,
    `echo '${composeB64}' | base64 -d > /opt/orch/orch.compose.yaml`,
    `echo '${clickhouseSqlB64}' | base64 -d > /opt/orch/events.clickhouse.sql`,
    `echo '${pgSchemaB64}' | base64 -d > /opt/orch/schema.sql`,
    `echo '${flowCreateB64}' | base64 -d > /opt/orch/flow-create.json`,
    readFileSync(resolve(repoRoot, 'scripts/bootstrap.sh'), 'utf8').replace(/\r/g, ''),
    ...checks,
  ].join('\n');

  const ssm = new SSMClient({ region: awsRegion });
  let online = false;
  for (let i = 0; i < 60; i++) {
    const result = await ssm.send(
      new DescribeInstanceInformationCommand({
        Filters: [{ Key: 'InstanceIds', Values: [backendInstanceId] }],
      }),
    );
    if (result.InstanceInformationList?.[0]?.PingStatus === 'Online') {
      online = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 10000));
  }
  if (!online) throw new OrchCliError('Backend did not register with Systems Manager in ten minutes.');
  const sendRes = await ssm.send(
    new SendCommandCommand({
      DocumentName: 'AWS-RunShellScript',
      InstanceIds: [backendInstanceId],
      TimeoutSeconds: 900,
      Parameters: { commands: [script], executionTimeout: ['1200'] },
    }),
  );
  const cmdId = sendRes.Command?.CommandId;
  if (!cmdId) {
    throw new OrchCliError('Failed to dispatch SSM backend initialization command.');
  }

  let ssmOut = '';
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 10000));
    const inv = await ssm
      .send(new GetCommandInvocationCommand({ CommandId: cmdId, InstanceId: backendInstanceId }))
      .catch((error) => {
        if (error.name === 'InvocationDoesNotExist') return null;
        throw error;
      });
    if (!inv) continue;
    if (inv.Status === 'Success') {
      ssmOut = inv.StandardOutputContent ?? '';
      break;
    }
    if (inv.Status === 'Failed' || inv.Status === 'TimedOut' || inv.Status === 'Cancelled') {
      throw new OrchCliError('Backend setup failed. Inspect the private SSM invocation.');
    }
  }
  if (!ssmOut) {
    throw new OrchCliError('Timed out waiting for backend setup.');
  }
  process.stdout.write(ssmOut);

  // 5. Register 4 forms and 3 scripts before the 1 workflow (SOW p. 18, R-18.08)
  const client = new OrchHttpClient(endpoint, operatorToken);
  await client.assertOperator();
  const seedOrder: Array<{ kind: TemplateKind; file: string }> = [
    { kind: 'form', file: 'own-gmail.form-template.json' },
    { kind: 'form', file: 'own-aws-account.form-template.json' },
    { kind: 'form', file: 'grant-access.form-template.json' },
    { kind: 'form', file: 'choose-office.form-template.json' },
    { kind: 'script', file: 'install-office.script-template.json' },
    { kind: 'script', file: 'check-office.script-template.json' },
    { kind: 'script', file: 'update-office.script-template.json' },
    { kind: 'workflow', file: 'cloud-office.workflow-template.json' },
  ];
  for (const item of seedOrder) {
    const payload = JSON.parse(readFileSync(resolve(sowDir, item.file), 'utf8')) as unknown;
    const rec = await client.registerTemplate(item.kind, payload);
    console.log(`Registered ${rec.kind} ${rec.id} v${rec.version} (${rec.template_guid})`);
  }

  console.log(`Orch endpoint ready: ${endpoint}`);
}
