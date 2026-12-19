// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { resolve } from 'node:path';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { Pool } from 'pg';
import { SchemaRegistry } from '@lotus-orch/shared';
import { CognitoAuthVerifier } from './auth/cognito.js';
import { RealAwsGateway } from './aws/gateway.js';
import { OrchService } from './core/orch-service.js';
import { ClickHouseEventSink } from './events/clickhouse.js';
import { OrchRouter } from './http/router.js';
import { PostgresOrchStore } from './store/postgres-store.js';
import { HttpWindmillClient } from './windmill/client.js';

interface RuntimeSecrets {
  windmill_db_password: string;
  clickhouse_password: string;
  windmill_hmac_secret: string;
  windmill_api_token?: string;
}

interface ApiGatewayV2Event {
  rawPath: string;
  rawQueryString?: string;
  headers?: Record<string, string | undefined>;
  body?: string;
  isBase64Encoded?: boolean;
  requestContext: {
    http: { method: string; path: string };
    authorizer?: { jwt?: { claims?: Record<string, unknown> } };
  };
}

interface ApiGatewayV2Result {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

let cachedRouter: OrchRouter | null = null;

async function getRouter(): Promise<OrchRouter> {
  if (cachedRouter) {
    return cachedRouter;
  }

  const region = process.env.ORCH_AWS_REGION ?? 'ap-south-1';
  const secretArn = process.env.ORCH_SECRET_ARN;
  if (!secretArn) {
    throw new Error('ORCH_SECRET_ARN is required.');
  }

  const sm = new SecretsManagerClient({ region });
  const secRes = await sm.send(new GetSecretValueCommand({ SecretId: secretArn }));
  const secrets = JSON.parse(secRes.SecretString ?? '{}') as RuntimeSecrets;

  const pgPool = new Pool({
    host: process.env.ORCH_PG_HOST,
    port: 5432,
    database: 'orch',
    user: 'postgres',
    password: secrets.windmill_db_password,
    max: 5,
  });

  const sowDir = process.env.ORCH_SOW_DIR ?? resolve(process.cwd(), 'sow');
  const registry = new SchemaRegistry(sowDir);
  const store = new PostgresOrchStore(pgPool);
  const auth = new CognitoAuthVerifier(
    region,
    process.env.ORCH_COGNITO_USER_POOL_ID ?? '',
    process.env.ORCH_COGNITO_APP_CLIENT_ID ?? '',
    process.env.ORCH_OPERATOR_GROUP ?? 'orch-operators',
    secrets.windmill_hmac_secret,
  );
  const aws = new RealAwsGateway({
    providerRegion: region,
    cognitoUserPoolId: process.env.ORCH_COGNITO_USER_POOL_ID ?? '',
    route53ZoneId: process.env.ORCH_ROUTE53_ZONE_ID ?? '',
  });
  const windmill = new HttpWindmillClient(
    process.env.ORCH_WINDMILL_URL ?? '',
    'orch',
    'f/orch/workflow_runner',
    secrets.windmill_api_token ?? '',
  );
  const events = new ClickHouseEventSink(
    process.env.ORCH_CLICKHOUSE_URL ?? '',
    'orch',
    secrets.clickhouse_password,
    registry,
  );

  const service = new OrchService(
    {
      providerAccountId: process.env.ORCH_AWS_ACCOUNT_ID ?? '',
      providerRegion: region,
      serviceRoleName: process.env.ORCH_SERVICE_ROLE_NAME ?? 'orch-service-role',
      route53Domain: process.env.ORCH_ROUTE53_DOMAIN ?? '',
      endpointUrl: process.env.ORCH_ENDPOINT_URL ?? '',
      uiUrl: process.env.ORCH_UI_URL ?? '',
      customerAccessCfnUrl: process.env.ORCH_CUSTOMER_ACCESS_CFN_URL ?? '',
      cloudOfficeCfnUrl: process.env.ORCH_CLOUD_OFFICE_CFN_URL ?? '',
    },
    store,
    registry,
    auth,
    aws,
    windmill,
    events,
  );

  cachedRouter = new OrchRouter(service, auth);
  return cachedRouter;
}

export async function handler(event: ApiGatewayV2Event): Promise<ApiGatewayV2Result> {
  const router = await getRouter();
  const rawBody = event.body
    ? event.isBase64Encoded
      ? Buffer.from(event.body, 'base64').toString('utf8')
      : event.body
    : '';
  const queryParams = new URLSearchParams(event.rawQueryString ?? '');
  const query: Record<string, string | undefined> = {};
  for (const [k, v] of queryParams.entries()) {
    query[k] = v;
  }

  const claims = event.requestContext.authorizer?.jwt?.claims;
  const res = await router.handle({
    method: event.requestContext.http.method,
    path: event.rawPath,
    query,
    headers: event.headers ?? {},
    rawBody,
    ...(claims ? { preVerifiedClaims: claims } : {}),
  });

  return {
    statusCode: res.status,
    headers: res.headers,
    body: res.body,
  };
}
