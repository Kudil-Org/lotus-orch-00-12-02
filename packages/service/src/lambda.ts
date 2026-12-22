// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { resolve } from 'node:path';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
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
  origin: string;
  windmill_db_password: string;
  clickhouse_password: string;
  windmill_hmac_secret: string;
  windmill_api_token?: string;
  dcv_token_secret?: string;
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

interface ApiGatewayRestEvent {
  httpMethod: string;
  path: string;
  queryStringParameters?: Record<string, string | undefined> | null;
  headers?: Record<string, string | undefined> | null;
  body?: string | null;
  isBase64Encoded?: boolean;
  requestContext: { authorizer?: { claims?: Record<string, unknown> } };
}

/** The gateway authenticates Cognito; normalize both event formats during rollout. */
export function normalizeGatewayEvent(event: ApiGatewayV2Event | ApiGatewayRestEvent): ApiGatewayV2Event {
  const headers = Object.fromEntries(Object.entries(event.headers ?? {}).map(([k,v]) => [k.toLowerCase(),v]));
  if ('rawPath' in event) return {...event,headers};
  const query = new URLSearchParams();
  for (const [k,v] of Object.entries(event.queryStringParameters ?? {})) if (v !== undefined) query.set(k,v);
  const claims = event.requestContext.authorizer?.claims;
  return { rawPath:event.path, rawQueryString:query.toString(), headers,
    ...(event.body != null ? {body:event.body} : {}),
    ...(event.isBase64Encoded !== undefined ? {isBase64Encoded:event.isBase64Encoded} : {}),
    requestContext:{http:{method:event.httpMethod,path:event.path},...(claims ? {authorizer:{jwt:{claims}}} : {})} };
}

export function validGatewayClaims(claims: Record<string, unknown> | undefined, issuer: string, audiences: string[], now = Date.now()): boolean {
  return !!claims && claims.token_use === 'id' && typeof claims.sub === 'string' && claims.sub.length > 0 &&
    claims.iss === issuer && typeof claims.aud === 'string' && audiences.filter(Boolean).includes(claims.aud) &&
    Number.isFinite(Number(claims.exp)) && Number(claims.exp) * 1000 > now;
}

interface ApiGatewayV2Result {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

let cachedRouter: OrchRouter | null = null;
let expectedOrigin: string;
let storage: PostgresOrchStore;
let sink: ClickHouseEventSink;
let serviceInstance: OrchService;
let windmillInstance: HttpWindmillClient;
let authInstance: CognitoAuthVerifier;
let poolInstance: Pool | undefined;
let journalPoolInstance: Pool | undefined;
let poolPassword: string | undefined;
let refreshAt = 0;

async function getRouter(): Promise<OrchRouter> {
  if (cachedRouter && Date.now() < refreshAt) {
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
  if (process.env.ORCH_WINDMILL_TOKEN_ARN) {
    const token = await sm.send(new GetSecretValueCommand({SecretId:process.env.ORCH_WINDMILL_TOKEN_ARN})).catch(err => {
      if (err?.name==='ResourceNotFoundException') return null;
      throw err;
    });
    if (token?.SecretString) secrets.windmill_api_token=token.SecretString;
  }

  expectedOrigin = secrets.origin;
  const poolOptions = {
    host: process.env.ORCH_PG_HOST,
    port: 5432,
    database: 'orch',
    user: 'postgres',
    password: secrets.windmill_db_password,
    max: 3,
    connectionTimeoutMillis: 3500,
    idleTimeoutMillis: 30000,
    statement_timeout: 12000,
  };
  const reusePools = poolPassword === secrets.windmill_db_password && poolInstance && journalPoolInstance;
  const pgPool = reusePools ? poolInstance! : new Pool(poolOptions);
  // Independent durable writes cannot exhaust the transaction pool while its connections hold locks.
  const journalPool = reusePools ? journalPoolInstance! : new Pool({...poolOptions,max:1});

  const sowDir = process.env.ORCH_SOW_DIR ?? resolve(process.cwd(), 'sow');
  const registry = new SchemaRegistry(sowDir);
  const store = new PostgresOrchStore(pgPool, journalPool);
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
    store,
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
      ...(secrets.dcv_token_secret ? {dcvTokenSecret:secrets.dcv_token_secret} : {}),
    },
    store,
    registry,
    auth,
    aws,
    windmill,
    events,
  );

  storage = store;
  sink = events;
  serviceInstance = service;
  windmillInstance = windmill;
  authInstance = auth;
  if (poolInstance && poolInstance !== pgPool) void poolInstance.end().catch(() => {});
  if (journalPoolInstance && journalPoolInstance !== journalPool) void journalPoolInstance.end().catch(() => {});
  poolInstance = pgPool;
  journalPoolInstance = journalPool;
  poolPassword = secrets.windmill_db_password;
  refreshAt = Date.now() + 5*60000;
  const router = new OrchRouter(service, auth);
  cachedRouter = secrets.windmill_api_token ? router : null;
  return router;
}

let lastWorkerKick=0;
async function kickWorker():Promise<void> {
  // The worker is asynchronous; the durable minute schedule remains the fallback.
  if (!process.env.AWS_LAMBDA_FUNCTION_NAME || Date.now()-lastWorkerKick<1000) return;
  lastWorkerKick=Date.now();
  try {
    if (!(await storage.hasDueWork())) return;
    const client = new LambdaClient({
      ...(process.env.ORCH_AWS_REGION ? { region: process.env.ORCH_AWS_REGION } : {}),
      maxAttempts: 1,
    });
    await client.send(new InvokeCommand({FunctionName:process.env.AWS_LAMBDA_FUNCTION_NAME,InvocationType:'Event',Payload:Buffer.from(JSON.stringify({source:'orch.dispatch','detail-type':'Drain committed work'}))}),{abortSignal:AbortSignal.timeout(1500)});
  } catch { console.warn('Orch immediate dispatch deferred to scheduled recovery'); }
}

export async function handler(input: ApiGatewayV2Event | ApiGatewayRestEvent | {source: string; 'detail-type': string}): Promise<ApiGatewayV2Result> {
  if ('source' in input && ((input.source === 'aws.events' && input['detail-type'] === 'Scheduled Event') || (input.source === 'orch.dispatch' && input['detail-type'] === 'Drain committed work'))) {
    await getRouter();
    await Promise.allSettled([
      (async()=>{
        const deadline=Date.now()+35000;
        for(let batch=0;batch<4 && Date.now()<deadline;batch++) { if (!(await sink.flush())) break; }
      })(),
      storage.dispatchWindmill(windmillInstance),
      (async () => {
        if (input.source !== "aws.events") return;
        await storage.pruneExpiredDesktopTokens();
        const health=await storage.backlogHealth();
        // CloudWatch EMF emits aggregate metrics only: no customer identifiers or request payloads.
        console.log(JSON.stringify({_aws:{Timestamp:Date.now(),CloudWatchMetrics:[{Namespace:'Lotus/Orch',Dimensions:[['Service']],Metrics:[{Name:'PendingDispatch',Unit:'Count'},{Name:'PendingEvents',Unit:'Count'},{Name:'UnresolvedEffects',Unit:'Count'},{Name:'OldestPendingSeconds',Unit:'Seconds'}]}]},Service:'lotus-orch-api',...health}));
        const ids = await storage.stalledCustomers();
        for (let i=0; i<ids.length; i+=2) {
          await Promise.allSettled(ids.slice(i,i+2).map(id => storage.atomic(id, async () => {
            if (!(await storage.isTeardownFrozen())) await serviceInstance.recoverStalled(id);
          })));
        }
      })()
    ]).then(results => {
      if (results.some(x=>x.status === 'rejected')) console.warn('Orch background recovery deferred');
    });
    return {statusCode:200,headers:{'content-type':'application/json'},body:'{}'};
  }
  if (!('rawPath' in input) && !('httpMethod' in input)) return {statusCode:400,headers:{'content-type':'application/problem+json'},body:'{"type":"invalid-request","status":400,"title":"Invalid request."}'};

  const event = normalizeGatewayEvent(input);
  let router: OrchRouter;
  try {
    router = await getRouter();
  } catch {
    return {
      statusCode: 503,
      headers: { 'content-type': 'application/problem+json' },
      body: JSON.stringify({
        type: 'part-not-answering',
        title: 'The service could not initialize.',
        status: 503,
      }),
    };
  }
  if (!expectedOrigin || event.headers?.['x-orch-origin'] !== expectedOrigin) {
    return {
      statusCode: 403,
      headers: { 'content-type': 'application/problem+json' },
      body: JSON.stringify({ type: 'not-allowed', title: 'Use the Orch endpoint.', status: 403 }),
    };
  }
  if ((event.body?.length ?? 0) > 65536)
    return {statusCode:400,headers:{'content-type':'application/problem+json','cache-control':'no-store'},body:'{"type":"invalid-request","status":400,"title":"Request is too large."}'};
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
  const isStepCallback=event.rawPath.endsWith('/step-results');
  const isDesktopCallback=event.rawPath.endsWith('/desktop-tokens');
  if (isStepCallback && !authInstance.verifyWindmillSignature(rawBody,event.headers?.['x-orch-signature']))
    return {statusCode:401,headers:{'content-type':'application/problem+json','cache-control':'no-store'},body:'{"type":"signature-refused","status":401,"title":"The step result signature is invalid."}'};
  if (!isStepCallback && !isDesktopCallback && !validGatewayClaims(claims, `https://cognito-idp.${process.env.ORCH_AWS_REGION ?? 'ap-south-1'}.amazonaws.com/${process.env.ORCH_COGNITO_USER_POOL_ID}`, [process.env.ORCH_COGNITO_APP_CLIENT_ID ?? '',process.env.ORCH_COGNITO_PORTAL_CLIENT_ID ?? '']))
    return {statusCode:401,headers:{'content-type':'application/problem+json','cache-control':'no-store'},body:'{"type":"not-signed-in","status":401,"title":"A valid sign-in token is required."}'};


  const dispatch = (teardownFrozen: boolean) =>
    router.handle({
      method: event.requestContext.http.method,
      path: event.rawPath,
      query,
      headers: event.headers ?? {},
      rawBody,
      teardownFrozen,
      ...(claims ? { preVerifiedClaims: claims } : {}),
    });

  const fail = (status: number, type: string, title: string) => ({
    status,
    headers: { 'content-type': 'application/problem+json' },
    body: JSON.stringify({ status, type, title }),
  });
  // All state transitions for the same customer, including Windmill and desktop
  // callbacks, share one PostgreSQL transaction and an advisory lock.
  let customer = event.rawPath.match(/\/customers\/([a-f0-9-]{36})/i)?.[1] ?? query.customer;
  if (event.rawPath.endsWith('/step-results')) {
    try {
      customer = JSON.parse(rawBody)?.customer_guid;
    } catch {
      /* router reports invalid JSON */
    }
  }
  const key =
    typeof customer === 'string'
      ? customer.toLowerCase()
      : event.rawPath.endsWith('/templates')
        ? 'templates'
        : event.requestContext.http.method === 'POST'
          ? 'invites'
          : 'start-' + String(claims?.sub);
  let res;
  try {
    res = await storage.atomic(key, async () => {
      const result = await dispatch(await storage.isTeardownFrozen());
      if (result.status >= 500) throw result;
      return result;
    });
  } catch (err) {
    res =
      err && typeof err === 'object' && 'body' in err && 'headers' in err && 'status' in err
        ? (err as Awaited<ReturnType<typeof dispatch>>)
        : fail(503, 'part-not-answering', 'Storage could not confirm this request. Please retry.');
  }
  // The transaction has committed. Request a bounded asynchronous drain, with scheduled fallback.
  if (res.status < 500) await kickWorker();
  return {
    statusCode: res.status,
    headers: res.headers,
    body: res.body,
  };
}
