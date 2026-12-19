// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { OrchCliError, OrchHttpClient } from '../http-client.js';

export async function runBringDown(repoRoot: string): Promise<void> {
  const endpoint = process.env.ORCH_ENDPOINT?.trim();
  const operatorToken = process.env.ORCH_OPERATOR_TOKEN?.trim();
  if (!endpoint || !operatorToken) {
    throw new OrchCliError('ORCH_ENDPOINT and ORCH_OPERATOR_TOKEN are required to check active offices before bring-down.');
  }

  const client = new OrchHttpClient(endpoint, operatorToken);
  const { customers } = await client.listCustomers();
  const active = customers.filter(
    (c) => c.office.state !== 'none' && c.office.state !== 'removed',
  );
  if (active.length > 0) {
    throw new OrchCliError(
      `bring-down refused: ${active.length} customer office(s) still active (${active.map((a) => a.customer_guid).join(', ')}).`,
    );
  }

  const awsAccountId = process.env.ORCH_AWS_ACCOUNT_ID?.trim() ?? '000000000000';
  const awsRegion = process.env.ORCH_AWS_REGION?.trim() || 'ap-south-1';
  const cognitoPoolId = process.env.ORCH_COGNITO_USER_POOL_ID?.trim() ?? '';
  const cognitoClientId = process.env.ORCH_COGNITO_APP_CLIENT_ID?.trim() ?? '';
  const litellmEndpoint = process.env.ORCH_LITELLM_ENDPOINT?.trim() ?? '';
  const route53Domain = process.env.ORCH_ROUTE53_DOMAIN?.trim() ?? '';
  const route53ZoneId = process.env.ORCH_ROUTE53_ZONE_ID?.trim() ?? '';

  const infraDir = resolve(repoRoot, 'infra');
  execFileSync(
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
      `-var=route53_domain=${route53Domain}`,
      `-var=route53_zone_id=${route53ZoneId}`,
    ],
    { cwd: infraDir, stdio: 'inherit' },
  );
  console.log('bring-down completed: all provider resources removed.');
}
