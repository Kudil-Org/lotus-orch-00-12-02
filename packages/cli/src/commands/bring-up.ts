// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CloudFrontClient, CreateInvalidationCommand } from '@aws-sdk/client-cloudfront';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { GetCommandInvocationCommand, SendCommandCommand, SSMClient } from '@aws-sdk/client-ssm';
import * as yaml from 'js-yaml';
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
  const awsAccountId = requireEnv('ORCH_AWS_ACCOUNT_ID');
  const awsRegion = process.env.ORCH_AWS_REGION?.trim() || 'ap-south-1';
  const cognitoPoolId = requireEnv('ORCH_COGNITO_USER_POOL_ID');
  const cognitoClientId = requireEnv('ORCH_COGNITO_APP_CLIENT_ID');
  const litellmEndpoint = requireEnv('ORCH_LITELLM_ENDPOINT');
  const route53Domain = requireEnv('ORCH_ROUTE53_DOMAIN');
  const route53ZoneId = requireEnv('ORCH_ROUTE53_ZONE_ID');
  const operatorToken = requireEnv('ORCH_OPERATOR_TOKEN');

  const sowDir = resolve(repoRoot, 'sow');
  const expectedImages = extractExpectedImagesFromCompose(resolve(sowDir, 'orch.compose.yaml'));

  // 1. Build service Lambda bundle & UI dist
  runCommand('npm', ['run', 'build', '--workspace=@lotus-orch/shared'], repoRoot);
  runCommand('npm', ['run', 'build', '--workspace=@lotus-orch/service'], repoRoot);
  runCommand('npm', ['run', 'bundle:lambda', '--workspace=@lotus-orch/service'], repoRoot);
  runCommand('npm', ['run', 'build', '--workspace=@lotus-orch/ui'], repoRoot);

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
  const secretArn = outputs.secret_arn?.value;

  if (!endpoint || !uiBucket || !cfDistId || !backendInstanceId || !backendPrivateIp || !secretArn) {
    throw new OrchCliError('OpenTofu did not produce required outputs.');
  }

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
        cognitoAppClientId: cognitoClientId,
        cognitoRegion: awsRegion,
        litellmEndpoint,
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
  const composeB64 = Buffer.from(readFileSync(resolve(sowDir, 'orch.compose.yaml'), 'utf8')).toString('base64');
  const clickhouseSqlB64 = Buffer.from(readFileSync(resolve(sowDir, 'events.clickhouse.sql'), 'utf8')).toString('base64');
  const pgSchemaB64 = Buffer.from(
    readFileSync(resolve(repoRoot, 'packages/service/src/db/schema.sql'), 'utf8'),
  ).toString('base64');
  const flowJson = JSON.parse(
    readFileSync(resolve(repoRoot, 'windmill/orch_workflow_runner.flow.json'), 'utf8'),
  ) as Record<string, unknown>;
  const flowCreateB64 = Buffer.from(
    JSON.stringify({ path: 'f/orch/workflow_runner', ...flowJson }),
  ).toString('base64');

  const script = [
    '#!/bin/bash',
    'set -euo pipefail',
    'cloud-init status --wait >/dev/null 2>&1 || true',
    `SECRET_JSON=$(aws secretsmanager get-secret-value --region ${awsRegion} --secret-id ${secretArn} --query SecretString --output text)`,
    'export WINDMILL_DB_PASSWORD=$(echo "$SECRET_JSON" | jq -r .windmill_db_password)',
    'export CLICKHOUSE_PASSWORD=$(echo "$SECRET_JSON" | jq -r .clickhouse_password)',
    'export WINDMILL_HMAC_SECRET=$(echo "$SECRET_JSON" | jq -r .windmill_hmac_secret)',
    'export EXISTING_WM_TOKEN=$(echo "$SECRET_JSON" | jq -r ".windmill_api_token // empty")',
    `export BIND_ADDRESS=${backendPrivateIp}`,
    `export WINDMILL_BASE_URL=http://${backendPrivateIp}:8000`,
    `echo '${composeB64}' | base64 -d > /opt/orch/orch.compose.yaml`,
    `echo '${clickhouseSqlB64}' | base64 -d > /opt/orch/events.clickhouse.sql`,
    `echo '${pgSchemaB64}' | base64 -d > /opt/orch/schema.sql`,
    `echo '${flowCreateB64}' | base64 -d > /opt/orch/flow-create.json`,
    'docker compose -f /opt/orch/orch.compose.yaml pull',
    'docker compose -f /opt/orch/orch.compose.yaml up -d',
    'for i in $(seq 1 30); do',
    `  curl -fsS http://${backendPrivateIp}:8000/api/version >/dev/null && curl -fsS http://${backendPrivateIp}:8123/ping >/dev/null && break`,
    '  sleep 5',
    'done',
    `PGPASSWORD="$WINDMILL_DB_PASSWORD" psql -h ${backendPrivateIp} -U postgres -tc "SELECT 1 FROM pg_database WHERE datname = 'orch'" | grep -q 1 || PGPASSWORD="$WINDMILL_DB_PASSWORD" psql -h ${backendPrivateIp} -U postgres -c "CREATE DATABASE orch"`,
    `PGPASSWORD="$WINDMILL_DB_PASSWORD" psql -h ${backendPrivateIp} -U postgres -d orch -f /opt/orch/schema.sql`,
    `curl -fsS -u "orch:$CLICKHOUSE_PASSWORD" "http://${backendPrivateIp}:8123/?database=orch" --data-binary @/opt/orch/events.clickhouse.sql`,
    `WM_TOKEN=$(curl -fsS -X POST "http://${backendPrivateIp}:8000/api/auth/login" -H "Content-Type: application/json" -d '{"email":"admin@windmill.dev","password":"changeme"}' | tr -d '"')`,
    `curl -sS -o /dev/null -X POST "http://${backendPrivateIp}:8000/api/workspaces/create" -H "Authorization: Bearer $WM_TOKEN" -H "Content-Type: application/json" -d '{"id":"orch","name":"orch","username":"admin"}' || true`,
    `VAR_BODY=$(jq -nc --arg val "$WINDMILL_HMAC_SECRET" '{path:"f/orch/hmac_secret",value:$val,is_secret:true,description:"Orch HMAC secret"}')`,
    `curl -fsS -X POST "http://${backendPrivateIp}:8000/api/w/orch/variables/create" -H "Authorization: Bearer $WM_TOKEN" -H "Content-Type: application/json" -d "$VAR_BODY" >/dev/null 2>&1 || curl -fsS -X POST "http://${backendPrivateIp}:8000/api/w/orch/variables/update/f/orch/hmac_secret" -H "Authorization: Bearer $WM_TOKEN" -H "Content-Type: application/json" -d "$(jq -nc --arg val "$WINDMILL_HMAC_SECRET" '{value:$val}')" >/dev/null`,
    `curl -fsS -X POST "http://${backendPrivateIp}:8000/api/w/orch/flows/create" -H "Authorization: Bearer $WM_TOKEN" -H "Content-Type: application/json" --data-binary @/opt/orch/flow-create.json >/dev/null 2>&1 || curl -fsS -X POST "http://${backendPrivateIp}:8000/api/w/orch/flows/update/f/orch/workflow_runner" -H "Authorization: Bearer $WM_TOKEN" -H "Content-Type: application/json" --data-binary @/opt/orch/flow-create.json >/dev/null`,
    'if [ -z "$EXISTING_WM_TOKEN" ]; then',
    `  EXISTING_WM_TOKEN=$(curl -fsS -X POST "http://${backendPrivateIp}:8000/api/users/tokens/create" -H "Authorization: Bearer $WM_TOKEN" -H "Content-Type: application/json" -d '{"label":"orch-lambda"}' | tr -d '"')`,
    `  UPDATED_SECRET=$(echo "$SECRET_JSON" | jq -c --arg tok "$EXISTING_WM_TOKEN" '. + {windmill_api_token:$tok}')`,
    `  aws secretsmanager put-secret-value --region ${awsRegion} --secret-id ${secretArn} --secret-string "$UPDATED_SECRET" >/dev/null`,
    'fi',
    'docker compose -f /opt/orch/orch.compose.yaml ps --format "{{.Name}} {{.Image}}"',
    ...expectedImages.map((img) => `docker image inspect --format "${img} {{index .RepoDigests 0}}" ${img}`),
  ].join('\n');

  const ssm = new SSMClient({ region: awsRegion });
  const sendRes = await ssm.send(
    new SendCommandCommand({
      DocumentName: 'AWS-RunShellScript',
      InstanceIds: [backendInstanceId],
      TimeoutSeconds: 900,
      Parameters: { commands: [script] },
    }),
  );
  const cmdId = sendRes.Command?.CommandId;
  if (!cmdId) {
    throw new OrchCliError('Failed to dispatch SSM backend initialization command.');
  }

  let ssmOut = '';
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 10000));
    const inv = await ssm.send(
      new GetCommandInvocationCommand({ CommandId: cmdId, InstanceId: backendInstanceId }),
    );
    if (inv.Status === 'Success') {
      ssmOut = inv.StandardOutputContent ?? '';
      break;
    }
    if (inv.Status === 'Failed' || inv.Status === 'TimedOut' || inv.Status === 'Cancelled') {
      throw new OrchCliError(`Backend setup failed: ${inv.StandardErrorContent ?? inv.Status}`);
    }
  }
  if (!ssmOut) {
    throw new OrchCliError('Timed out waiting for backend setup.');
  }
  process.stdout.write(ssmOut);

  // 5. Register 4 forms and 3 scripts before the 1 workflow (SOW p. 18, R-18.08)
  const client = new OrchHttpClient(endpoint, operatorToken);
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
