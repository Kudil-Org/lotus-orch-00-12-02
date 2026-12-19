// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import {
  OrchProblemError,
  SchemaRegistry,
  uuidv7,
  type FormTemplate,
  type OfficeJob,
  type OfficeReport,
  type OrchEvent,
  type ScriptTemplate,
  type StepResult,
  type TemplateKind,
  type TemplateRecord,
  type WorkflowTemplate,
} from '../packages/shared/dist/index.js';
import {
  OrchRouter,
  OrchService,
  createOrchHttpServer,
  type AssumedRoleCredentials,
  type AuthenticatedCaller,
  type AuthVerifier,
  type AwsFreshOfficeInspection,
  type AwsGateway,
  type AwsSsmExecutionResult,
  type AwsStackInfo,
  type EventSink,
  type OrchStore,
  type StepAttemptRecord,
  type StoredCustomer,
  type StoredDesktopToken,
  type StoredIdempotency,
  type StoredOffice,
  type StoredRemovalStep,
  type StoredRun,
  type WindmillClient,
} from '../packages/service/dist/index.js';

function makeDemoJwt(claims: { sub: string; email: string; groups?: string[] }): string {
  const h = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(
    JSON.stringify({ sub: claims.sub, email: claims.email, 'cognito:groups': claims.groups ?? [] }),
  ).toString('base64url');
  return `${h}.${p}.demo`;
}

class DemoStore implements OrchStore {
  templates = new Map<string, TemplateRecord>();
  customers = new Map<string, StoredCustomer>();
  runs = new Map<string, StoredRun>();
  steps = new Map<string, StepResult[]>();
  attempts: StepAttemptRecord[] = [];
  answers = new Map<string, Record<string, string | boolean>>();
  offices = new Map<string, StoredOffice>();
  tokens = new Map<string, StoredDesktopToken>();
  jobs = new Map<string, OfficeJob>();
  removals = new Map<string, StoredRemovalStep[]>();
  finalReports = new Map<string, OfficeReport>();
  idemp = new Map<string, StoredIdempotency>();

  async getLatestTemplate(kind: TemplateKind, id: string) {
    return (
      [...this.templates.values()]
        .filter((t) => t.kind === kind && t.id === id)
        .sort((a, b) => b.version - a.version)[0] ?? null
    );
  }
  async getTemplateByFingerprint(kind: TemplateKind, id: string, fp: string) {
    return [...this.templates.values()].find((t) => t.kind === kind && t.id === id && t.fingerprint === fp) ?? null;
  }
  async getTemplateByGuid(guid: string) { return this.templates.get(guid) ?? null; }
  async listTemplates() { return [...this.templates.values()]; }
  async insertTemplate(rec: TemplateRecord) { this.templates.set(rec.template_guid, rec); }
  async getCustomerByGuid(guid: string) { return this.customers.get(guid) ?? null; }
  async getCustomerByEmail(email: string) {
    return [...this.customers.values()].find((c) => c.email.toLowerCase() === email.toLowerCase()) ?? null;
  }
  async getCustomerByCognitoSub(sub: string) {
    return [...this.customers.values()].find((c) => c.cognito_sub === sub) ?? null;
  }
  async listCustomers() { return [...this.customers.values()]; }
  async insertCustomer(c: StoredCustomer) { this.customers.set(c.customer_guid, { ...c }); }
  async updateCustomer(c: StoredCustomer) { this.customers.set(c.customer_guid, { ...c }); }
  async getRun(guid: string) { return this.runs.get(guid) ?? null; }
  async upsertRun(r: StoredRun) { this.runs.set(r.customer_guid, { ...r }); }
  async getStepStates(guid: string) { return (this.steps.get(guid) ?? []).map((s) => ({ ...s })); }
  async initializeStepStates(guid: string, wf: WorkflowTemplate) {
    if (this.steps.has(guid)) return;
    this.steps.set(
      guid,
      wf.steps.map((s) => ({
        id: s.id, name: s.name, kind: s.kind, status: 'pending', attempts: 0,
        started_at: null, finished_at: null, reports: {}, failure: null,
      })),
    );
  }
  async updateStepState(guid: string, step: StepResult) {
    const arr = this.steps.get(guid) ?? [];
    const idx = arr.findIndex((s) => s.id === step.id);
    if (idx >= 0) arr[idx] = { ...step };
    this.steps.set(guid, arr);
  }
  async appendStepAttempt(a: StepAttemptRecord) { this.attempts.push(a); }
  async getStepAttempts(guid: string, stepId?: string) {
    return this.attempts.filter((a) => a.customer_guid === guid && (!stepId || a.step_id === stepId));
  }
  async saveFormAnswers(guid: string, stepId: string, ans: Record<string, string | boolean>) {
    this.answers.set(`${guid}:${stepId}`, { ...ans });
  }
  async getFormAnswers(guid: string, stepId: string) { return this.answers.get(`${guid}:${stepId}`) ?? null; }
  async getOffice(guid: string) { return this.offices.get(guid) ?? null; }
  async listOffices() { return [...this.offices.values()]; }
  async upsertOffice(o: StoredOffice) { this.offices.set(o.customer_guid, { ...o }); }
  async saveDesktopToken(t: StoredDesktopToken) { this.tokens.set(t.token_hash, { ...t }); }
  async getDesktopToken(h: string) { return this.tokens.get(h) ?? null; }
  async createOfficeJob(j: OfficeJob) { this.jobs.set(j.job_guid, { ...j }); }
  async updateOfficeJob(j: OfficeJob) { this.jobs.set(j.job_guid, { ...j }); }
  async getOfficeJob(cGuid: string, jGuid: string) {
    const j = this.jobs.get(jGuid);
    return j && j.customer_guid === cGuid ? j : null;
  }
  async getActiveOfficeJob(cGuid: string) {
    return [...this.jobs.values()].find((j) => j.customer_guid === cGuid && j.status === 'working') ?? null;
  }
  async getLatestCheckJob(cGuid: string) {
    return [...this.jobs.values()]
      .filter((j) => j.customer_guid === cGuid && (j.job === 'check' || j.job === 'restart') && j.status !== 'working')
      .sort((a, b) => (b.finished_at ?? '').localeCompare(a.finished_at ?? ''))[0] ?? null;
  }
  async getRemovalSteps(guid: string) { return this.removals.get(guid) ?? []; }
  async upsertRemovalSteps(guid: string, steps: StoredRemovalStep[]) { this.removals.set(guid, steps); }
  async saveFinalReport(guid: string, r: OfficeReport) { this.finalReports.set(guid, r); }
  async getFinalReport(guid: string) { return this.finalReports.get(guid) ?? null; }
  async getIdempotency(sub: string, op: string, k: string) { return this.idemp.get(`${sub}:${op}:${k}`) ?? null; }
  async saveIdempotency(rec: StoredIdempotency) {
    this.idemp.set(`${rec.caller_sub}:${rec.operation_id}:${rec.idempotency_key}`, rec);
  }
}

class DemoAuth implements AuthVerifier {
  private readonly secret = 'local-demo-hmac';
  async authenticateBearer(header: string | undefined): Promise<AuthenticatedCaller> {
    if (!header?.startsWith('Bearer ')) {
      throw new OrchProblemError('not-signed-in', 401, 'Sign-in token is missing.');
    }
    const parts = header.slice(7).trim().split('.');
    if (parts.length < 2 || !parts[1]) {
      throw new OrchProblemError('not-signed-in', 401, 'Invalid sign-in token.');
    }
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>;
    const groups = Array.isArray(payload['cognito:groups']) ? payload['cognito:groups'].map(String) : [];
    return {
      sub: String(payload.sub ?? 'demo-sub'),
      email: String(payload.email ?? ''),
      role: groups.includes('orch-operators') ? 'operator' : 'customer',
    };
  }
  verifyWindmillSignature(rawBody: string, sig: string | undefined): boolean {
    if (!sig) return false;
    return createHmac('sha256', this.secret).update(rawBody, 'utf8').digest('hex') === sig.toLowerCase();
  }
}

class DemoAws implements AwsGateway {
  private stacks = new Map<string, AwsStackInfo>();
  private revoked = new Set<string>();
  private lastCmd = '';

  async inviteCustomerInCognito(email: string) { return { cognitoSub: `sub-${email}` }; }
  async verifyCustomerAccess(accountId: string) {
    if (accountId === '000000000000' || this.revoked.has(accountId)) {
      return { ok: false as const, reason: 'AWS role check failed for that account number.' };
    }
    return {
      ok: true as const,
      actualAccountId: accountId,
      credentials: { accessKeyId: `DEMO_${accountId}`, secretAccessKey: 'demo', sessionToken: 'demo' } satisfies AssumedRoleCredentials,
    };
  }
  async createOfficeStack(creds: AssumedRoleCredentials, region: string, stackName: string) {
    const acc = creds.accessKeyId.replace('DEMO_', '');
    this.stacks.set(`${acc}:${region}:${stackName}`, {
      exists: true, status: 'CREATE_COMPLETE', statusReason: null,
      machineId: `i-demo-${acc.slice(-4)}`, machineAddress: '127.0.0.1',
    });
  }
  async describeOfficeStack(creds: AssumedRoleCredentials, region: string, stackName: string) {
    const acc = creds.accessKeyId.replace('DEMO_', '');
    return this.stacks.get(`${acc}:${region}:${stackName}`) ?? {
      exists: false, status: null, statusReason: null, machineId: null, machineAddress: null,
    };
  }
  async deleteOfficeStack(creds: AssumedRoleCredentials, region: string, stackName: string) {
    const acc = creds.accessKeyId.replace('DEMO_', '');
    this.stacks.delete(`${acc}:${region}:${stackName}`);
    // Simulate customer finishing access revocation on next check in demo
    setTimeout(() => this.revoked.add(acc), 2000);
  }
  async upsertDesktopDnsRecord() {}
  async deleteDesktopDnsRecord() {}
  async isSsmInstanceOnline() { return true; }
  async sendSsmShellScript(_c: AssumedRoleCredentials, _r: string, _i: string, script: string) {
    this.lastCmd = script;
    return `demo-cmd-${Date.now()}`;
  }
  async getSsmCommandResult(_c: AssumedRoleCredentials, _r: string, commandId: string): Promise<AwsSsmExecutionResult> {
    if (this.lastCmd.includes('lotus-office-install.log')) {
      return {
        commandId, status: 'Success', stderr: '',
        stdout: 'ubuntu=24.04\ndcv=2026.0.25174-1\nchrome=143.0.7499.109-1\nhelper=3.3.6133.0\ncertificate_until=2027-03-19\ninstalled_at=2026-12-20T00:00:00Z\nstatus=done\n',
      };
    }
    if (this.lastCmd.includes('lotus-office-update.log')) {
      return {
        commandId, status: 'Success', stderr: '',
        stdout: 'packages_updated=3\nrestart_needed=no\nubuntu=24.04\ndcv=2026.0.25174-1\nchrome=143.0.7499.109-1\nstatus=done\n',
      };
    }
    return {
      commandId, status: 'Success', stderr: '',
      stdout: 'disk_used_percent=12\nmemory_free_mb=6120\ndesktop_running=yes\nsession_running=yes\nhelper_running=yes\ncertificate_days_left=89\nupdates_waiting=0\nrestart_needed=no\nubuntu=24.04\ndcv=2026.0.25174-1\nchrome=143.0.7499.109-1\nstatus=done\n',
    };
  }
  async rebootEc2Instance() {}
  async inspectOfficeFresh(accountId: string, _ext: string, region: string, stackName: string): Promise<AwsFreshOfficeInspection> {
    if (this.revoked.has(accountId)) {
      return { accessState: 'gone', machineState: 'removed', diskGb: null, backupState: 'none', backupEveryHours: null, backupKept: null, failure: null };
    }
    const s = this.stacks.get(`${accountId}:${region}:${stackName}`);
    if (!s?.exists) {
      return { accessState: 'given', machineState: 'none', diskGb: null, backupState: 'none', backupEveryHours: null, backupKept: null, failure: null };
    }
    return { accessState: 'given', machineState: 'ready', diskGb: 100, backupState: 'on', backupEveryHours: 24, backupKept: 7, failure: null };
  }
}

async function main() {
  const root = resolve(import.meta.dirname, '..');
  const sowDir = resolve(root, 'sow');
  const registry = new SchemaRegistry(sowDir);
  const store = new DemoStore();
  const auth = new DemoAuth();
  const aws = new DemoAws();
  const events: EventSink = {
    async emit(ev: Omit<OrchEvent, 'event_guid' | 'time' | 'service'>) {
      console.log(`[event] ${ev.name} (${ev.outcome})`);
    },
  };
  const windmill: WindmillClient = {
    async startWorkflow() { return { jobId: `wm-${uuidv7()}` }; },
    async resumeWorkflow() {},
  };

  const service = new OrchService(
    {
      providerAccountId: '922364861845',
      providerRegion: 'ap-southeast-2',
      serviceRoleName: 'orch-service-role',
      route53Domain: 'lotussafi.work.gd',
      endpointUrl: 'http://127.0.0.1:4000',
      uiUrl: 'http://localhost:5173',
      customerAccessCfnUrl: 'https://s3.amazonaws.com/lotus-orch-demo/customer-access.cloudformation.yaml',
      cloudOfficeCfnUrl: 'https://s3.amazonaws.com/lotus-orch-demo/cloud-office.cloudformation.yaml',
    },
    store, registry, auth, aws, windmill, events,
  );

  // Override getDesktop ONLY for local demo iframe preview at http://localhost:5173/demo-dcv
  const origGetDesktop = service.getDesktop.bind(service);
  service.getDesktop = async (caller, guid) => {
    const res = await origGetDesktop(caller, guid);
    return { ...res, desktop_address: 'http://localhost:5173/demo-dcv' };
  };

  const opCaller: AuthenticatedCaller = { sub: 'op-demo', email: 'anuragsajwan888@gmail.com', role: 'operator' };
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
    const json = JSON.parse(readFileSync(resolve(sowDir, item.file), 'utf8')) as WorkflowTemplate | FormTemplate | ScriptTemplate;
    await service.registerTemplate(opCaller, { kind: item.kind, template: json });
  }

  await service.createCustomer(opCaller, 'demo-invite-001', {
    name: 'Demo Business Owner',
    email: 'demo-owner@example.com',
    workflow: 'cloud-office',
  });

  const router = new OrchRouter(service, auth);
  const apiServer = createOrchHttpServer(router);
  await new Promise<void>((r) => apiServer.listen(4000, '127.0.0.1', r));

  // Local AI model proxy (reads key from ORCH_DEMO_LLM_KEY env var only)
  const llmProxy = createServer((req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'content-type, authorization',
      });
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const apiKey = process.env.ORCH_DEMO_LLM_KEY?.trim();
      const targetUrl = process.env.ORCH_DEMO_LLM_URL?.trim() || 'https://integrate.api.nvidia.com/v1/chat/completions';
      if (!apiKey) {
        res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
        res.end(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'I am guiding your Cloud Office onboarding. Complete the card below to move to the next step!' } }],
        }));
        return;
      }
      try {
        const upstream = await fetch(targetUrl, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: Buffer.concat(chunks).toString('utf8'),
        });
        const txt = await upstream.text();
        res.writeHead(upstream.status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
        res.end(txt);
      } catch (e) {
        res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
        res.end(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'Your step is updated. Continue using the form below.' } }],
        }));
      }
    });
  });
  await new Promise<void>((r) => llmProxy.listen(4001, '127.0.0.1', r));

  const uiDist = resolve(root, 'packages/ui/dist');
  const uiServer = createServer((req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
    if (urlPath === '/orch-config.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        endpointUrl: 'http://127.0.0.1:4000',
        cognitoRegion: 'ap-southeast-2',
        cognitoUserPoolId: 'ap-southeast-2_Du9YIu8xz',
        cognitoAppClientId: '5b7p9dtjcq21ndmtu3cctgfm8q',
        litellmEndpoint: 'http://127.0.0.1:4001',
        litellmModel: process.env.ORCH_DEMO_LLM_MODEL || 'z-ai/glm-5.3-flash',
      }));
      return;
    }
    if (urlPath.startsWith('/demo-dcv')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body style="margin:0;background:#1e293b;color:#f8fafc;font-family:system-ui;display:flex;flex-direction:column;height:100vh;">
        <div style="background:#0f172a;padding:10px 16px;display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #334155;">
          <span><strong>Amazon DCV Session:</strong> office (owner@ubuntu-24.04)</span>
          <span style="color:#4ade80;">TLS Verified • Chrome Ready</span>
        </div>
        <div style="flex:1;padding:24px;display:flex;align-items:center;justify-content:center;">
          <div style="background:#ffffff;color:#0f172a;border-radius:12px;padding:28px;max-width:480px;box-shadow:0 20px 50px rgba(0,0,0,0.4);">
            <h2 style="margin-top:0;">Ubuntu 24.04 Cloud Desktop</h2>
            <p>Your isolated Amazon DCV 2026.0 desktop session is running inside the Orch conversation.</p>
            <p><strong>Installed:</strong> Google Chrome Stable • Daily Security Updates • Nightly Backup (24h, 7 kept)</p>
          </div>
        </div>
      </body></html>`);
      return;
    }
    const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const full = join(uiDist, rel);
    const target = existsSync(full) && statSync(full).isFile() ? full : join(uiDist, 'index.html');
    const ext = extname(target);
    const ct = ext === '.html' ? 'text/html' : ext === '.js' ? 'application/javascript' : ext === '.css' ? 'text/css' : 'application/octet-stream';
    res.writeHead(200, { 'content-type': ct });
    res.end(readFileSync(target));
  });
  await new Promise<void>((r) => uiServer.listen(5173, '127.0.0.1', r));

  const customerToken = makeDemoJwt({ sub: 'sub-demo-owner@example.com', email: 'demo-owner@example.com' });
  const operatorToken = makeDemoJwt({
    sub: 'op-demo',
    email: 'anuragsajwan888@gmail.com',
    groups: ['orch-operators'],
  });

  console.log('\n=== ORCH LOCAL DEMO READY ===');
  console.log('UI URL:         http://localhost:5173');
  console.log('API URL:        http://127.0.0.1:4000');
  console.log(`CUSTOMER_TOKEN: ${customerToken}`);
  console.log(`OPERATOR_TOKEN: ${operatorToken}`);
  console.log('Demo AWS test hint: enter any 12-digit number (e.g. 111122223333) at grant-access; enter 000000000000 to test failure recovery.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
