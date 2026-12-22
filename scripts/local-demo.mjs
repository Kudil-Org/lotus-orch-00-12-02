// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { createHmac, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
const external = process.argv.includes('--model');
if (external)
  try {
    process.loadEnvFile?.(resolve(import.meta.dirname, '../.env'));
  } catch {}
import { OrchProblemError, SchemaRegistry, uuidv7 } from '../packages/shared/dist/index.js';
import { OrchRouter, OrchService, createOrchHttpServer } from '../packages/service/dist/index.js';

function makeDemoJwt(claims) {
  const h = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(
    JSON.stringify({ sub: claims.sub, email: claims.email, 'cognito:groups': claims.groups ?? [] }),
  ).toString('base64url');
  return `${h}.${p}.demo`;
}

class DemoStore {
  progressByCustomer = new Map();
  async progress(id) {
    return structuredClone(this.progressByCustomer.get(id) ?? {});
  }
  async saveProgress(id, state) {
    this.progressByCustomer.set(id, structuredClone(state));
  }
  templates = new Map();
  customers = new Map();
  runs = new Map();
  steps = new Map();
  attempts = [];
  answers = new Map();
  offices = new Map();
  tokens = new Map();
  jobs = new Map();
  removals = new Map();
  finalReports = new Map();
  idemp = new Map();

  async getLatestTemplate(kind, id) {
    return (
      [...this.templates.values()]
        .filter((t) => t.kind === kind && t.id === id)
        .sort((a, b) => b.version - a.version)[0] ?? null
    );
  }
  async getTemplateByFingerprint(kind, id, fp) {
    return (
      [...this.templates.values()].find((t) => t.kind === kind && t.id === id && t.fingerprint === fp) ??
      null
    );
  }
  async getTemplateByGuid(guid) {
    return this.templates.get(guid) ?? null;
  }
  async listTemplates() {
    return [...this.templates.values()];
  }
  async insertTemplate(rec) {
    this.templates.set(rec.template_guid, rec);
  }
  async getCustomerByGuid(guid) {
    return this.customers.get(guid) ?? null;
  }
  async getCustomerByEmail(email) {
    return [...this.customers.values()].find((c) => c.email.toLowerCase() === email.toLowerCase()) ?? null;
  }
  async getCustomerByCognitoSub(sub) {
    return [...this.customers.values()].find((c) => c.cognito_sub === sub) ?? null;
  }
  async listCustomers() {
    return [...this.customers.values()];
  }
  async insertCustomer(c) {
    this.customers.set(c.customer_guid, { ...c });
  }
  async updateCustomer(c) {
    this.customers.set(c.customer_guid, { ...c });
  }
  async getRun(guid) {
    return this.runs.get(guid) ?? null;
  }
  async upsertRun(r) {
    this.runs.set(r.customer_guid, { ...r });
  }
  async getStepStates(guid) {
    return (this.steps.get(guid) ?? []).map((s) => ({ ...s }));
  }
  async initializeStepStates(guid, wf) {
    if (this.steps.has(guid)) return;
    this.steps.set(
      guid,
      wf.steps.map((s) => ({
        id: s.id,
        name: s.name,
        kind: s.kind,
        status: 'pending',
        attempts: 0,
        started_at: null,
        finished_at: null,
        reports: {},
        failure: null,
      })),
    );
  }
  async updateStepState(guid, step) {
    const arr = this.steps.get(guid) ?? [];
    const idx = arr.findIndex((s) => s.id === step.id);
    if (idx >= 0) arr[idx] = { ...step };
    this.steps.set(guid, arr);
  }
  async appendStepAttempt(a) {
    this.attempts.push(a);
  }
  async getStepAttempts(guid, stepId) {
    return this.attempts.filter((a) => a.customer_guid === guid && (!stepId || a.step_id === stepId));
  }
  async saveFormAnswers(guid, stepId, ans) {
    this.answers.set(`${guid}:${stepId}`, { ...ans });
  }
  async getFormAnswers(guid, stepId) {
    return this.answers.get(`${guid}:${stepId}`) ?? null;
  }
  async getOffice(guid) {
    return this.offices.get(guid) ?? null;
  }
  async listOffices() {
    return [...this.offices.values()];
  }
  async upsertOffice(o) {
    this.offices.set(o.customer_guid, { ...o });
  }
  async saveDesktopToken(t) {
    this.tokens.set(t.token_hash, { ...t });
  }
  async getDesktopToken(h) {
    return this.tokens.get(h) ?? null;
  }
  async createOfficeJob(j) {
    this.jobs.set(j.job_guid, { ...j });
  }
  async updateOfficeJob(j) {
    this.jobs.set(j.job_guid, { ...j });
  }
  async getOfficeJob(cGuid, jGuid) {
    const j = this.jobs.get(jGuid);
    return j && j.customer_guid === cGuid ? j : null;
  }
  async getActiveOfficeJob(cGuid) {
    return [...this.jobs.values()].find((j) => j.customer_guid === cGuid && j.status === 'working') ?? null;
  }
  async getLatestCheckJob(cGuid) {
    return (
      [...this.jobs.values()]
        .filter(
          (j) =>
            j.customer_guid === cGuid &&
            (j.job === 'check' || j.job === 'restart') &&
            j.status !== 'working',
        )
        .sort((a, b) => (b.finished_at ?? '').localeCompare(a.finished_at ?? ''))[0] ?? null
    );
  }
  async getRemovalSteps(guid) {
    return this.removals.get(guid) ?? [];
  }
  async upsertRemovalSteps(guid, steps) {
    this.removals.set(guid, steps);
  }
  async saveFinalReport(guid, r) {
    this.finalReports.set(guid, r);
  }
  async getFinalReport(guid) {
    return this.finalReports.get(guid) ?? null;
  }
  async getIdempotency(sub, op, k) {
    return this.idemp.get(`${sub}:${op}:${k}`) ?? null;
  }
  async saveIdempotency(rec) {
    this.idemp.set(`${rec.caller_sub}:${rec.operation_id}:${rec.idempotency_key}`, rec);
  }
}

class DemoAuth {
  secret = randomBytes(32);
  async authenticateBearer(header) {
    if (!header?.startsWith('Bearer ')) {
      throw new OrchProblemError('not-signed-in', 401, 'Sign-in token is missing.');
    }
    const parts = header.slice(7).trim().split('.');
    if (parts.length < 2 || !parts[1]) {
      throw new OrchProblemError('not-signed-in', 401, 'Invalid sign-in token.');
    }
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const groups = Array.isArray(payload['cognito:groups']) ? payload['cognito:groups'].map(String) : [];
    return {
      sub: String(payload.sub ?? 'demo-sub'),
      email: String(payload.email ?? ''),
      role: groups.includes('orch-operators') ? 'operator' : 'customer',
    };
  }
  verifyWindmillSignature(rawBody, sig) {
    if (!sig) return false;
    return createHmac('sha256', this.secret).update(rawBody, 'utf8').digest('hex') === sig.toLowerCase();
  }
}

class DemoAws {
  stacks = new Map();
  revoked = new Set();
  commands = new Map();

  async inviteCustomerInCognito(email) {
    return { cognitoSub: `sub-${email}` };
  }
  async verifyCustomerAccess(accountId) {
    if (accountId === '000000000000' || this.revoked.has(accountId)) {
      return { ok: false, reason: 'AWS role check failed for that account number.' };
    }
    return {
      ok: true,
      actualAccountId: accountId,
      credentials: { accessKeyId: `DEMO_${accountId}`, secretAccessKey: 'demo', sessionToken: 'demo' },
    };
  }
  async createOfficeStack(creds, region, stackName) {
    const acc = creds.accessKeyId.replace('DEMO_', '');
    this.stacks.set(`${acc}:${region}:${stackName}`, {
      exists: true,
      status: 'CREATE_COMPLETE',
      statusReason: null,
      machineId: `i-demo-${acc.slice(-4)}`,
      machineAddress: '127.0.0.1',
    });
  }
  async describeOfficeStack(creds, region, stackName) {
    const acc = creds.accessKeyId.replace('DEMO_', '');
    return (
      this.stacks.get(`${acc}:${region}:${stackName}`) ?? {
        exists: false,
        status: null,
        statusReason: null,
        machineId: null,
        machineAddress: null,
      }
    );
  }
  async deleteOfficeStack(creds, region, stackName) {
    const acc = creds.accessKeyId.replace('DEMO_', '');
    this.stacks.delete(`${acc}:${region}:${stackName}`);
    setTimeout(() => this.revoked.add(acc), 1500);
  }
  async upsertDesktopDnsRecord() {}
  async deleteDesktopDnsRecord() {}
  async isSsmInstanceOnline() {
    return true;
  }
  async sendSsmShellScript(_c, _r, _i, script) {
    const id = uuidv7();
    this.commands.set(id, script);
    return id;
  }
  async getSsmCommandResult(_c, _r, commandId) {
    if (this.commands.get(commandId).includes('lotus-office-install.log')) {
      return {
        commandId,
        status: 'Success',
        stderr: '',
        stdout:
          'ubuntu=24.04\ndcv=2026.0.25174-1\nchrome=143.0.7499.109-1\nhelper=3.3.6133.0\ncertificate_until=2027-03-19\ninstalled_at=2026-12-20T00:00:00Z\nstatus=done\n',
      };
    }
    if (this.commands.get(commandId).includes('lotus-office-update.log')) {
      return {
        commandId,
        status: 'Success',
        stderr: '',
        stdout:
          'packages_updated=3\nrestart_needed=no\nubuntu=24.04\ndcv=2026.0.25174-1\nchrome=143.0.7499.109-1\nstatus=done\n',
      };
    }
    return {
      commandId,
      status: 'Success',
      stderr: '',
      stdout:
        'disk_used_percent=12\nmemory_free_mb=6120\ndesktop_running=yes\nsession_running=yes\nhelper_running=yes\ncertificate_days_left=89\nupdates_waiting=0\nrestart_needed=no\nubuntu=24.04\ndcv=2026.0.25174-1\nchrome=143.0.7499.109-1\nstatus=done\n',
    };
  }
  async rebootEc2Instance() {}
  async inspectOfficeFresh(accountId, _ext, region, stackName) {
    if (this.revoked.has(accountId)) {
      return {
        accessState: 'gone',
        machineState: 'removed',
        diskGb: null,
        backupState: 'none',
        backupEveryHours: null,
        backupKept: null,
        failure: null,
      };
    }
    const s = this.stacks.get(`${accountId}:${region}:${stackName}`);
    if (!s?.exists) {
      return {
        accessState: 'given',
        machineState: 'none',
        diskGb: null,
        backupState: 'none',
        backupEveryHours: null,
        backupKept: null,
        failure: null,
      };
    }
    return {
      accessState: 'given',
      machineState: 'ready',
      diskGb: 100,
      backupState: 'on',
      backupEveryHours: 24,
      backupKept: 7,
      failure: null,
    };
  }
}

export async function startDemo(port = Number(process.env.ORCH_DEMO_PORT || 5182)) {
  if (!Number.isInteger(port) || (port !== 0 && port < 1024) || port > 65535)
    throw Error('Invalid demo port');
  let origin = 'http://127.0.0.1:' + port;
  const root = resolve(import.meta.dirname, '..');
  const sowDir = resolve(root, 'sow');
  const registry = new SchemaRegistry(sowDir);
  const store = new DemoStore();
  const auth = new DemoAuth();
  const aws = new DemoAws();
  const events = {
    async emit(ev) {
      console.log(`[event] ${ev.name} (${ev.outcome})`);
    },
  };
  const windmill = {
    inline: true,
    async startWorkflow() {
      return { jobId: `wm-${uuidv7()}` };
    },
    async resumeWorkflow() {},
  };

  const service = new OrchService(
    {
      providerAccountId: '999988887777',
      providerRegion: 'ap-southeast-2',
      serviceRoleName: 'orch-service-role',
      route53Domain: 'demo.invalid',
      endpointUrl: origin,
      uiUrl: origin,
      customerAccessCfnUrl: 'https://s3.amazonaws.com/lotus-orch-demo/customer-access.cloudformation.yaml',
      cloudOfficeCfnUrl: 'https://s3.amazonaws.com/lotus-orch-demo/cloud-office.cloudformation.yaml',
    },
    store,
    registry,
    auth,
    aws,
    windmill,
    events,
  );

  const origGetDesktop = service.getDesktop.bind(service);
  service.getDesktop = async (caller, guid) => {
    const res = await origGetDesktop(caller, guid);
    return { ...res, desktop_address: origin + '/demo-dcv' };
  };

  const opCaller = { sub: 'op-demo', email: 'operator@example.com', role: 'operator' };
  const seedOrder = [
    ['form', 'own-gmail.form-template.json'],
    ['form', 'own-aws-account.form-template.json'],
    ['form', 'grant-access.form-template.json'],
    ['form', 'choose-office.form-template.json'],
    ['script', 'install-office.script-template.json'],
    ['script', 'check-office.script-template.json'],
    ['script', 'update-office.script-template.json'],
    ['workflow', 'cloud-office.workflow-template.json'],
  ];
  for (const [kind, file] of seedOrder) {
    const json = JSON.parse(readFileSync(resolve(sowDir, file), 'utf8'));
    await service.registerTemplate(opCaller, { kind, template: json });
  }

  await service.createCustomer(opCaller, 'demo-invite-001', {
    name: 'Demo Business Owner',
    email: 'demo-owner@example.com',
    workflow: 'cloud-office',
  });

  const router = new OrchRouter(service, auth);
  const apiServer = createOrchHttpServer(router);

  const customerToken = makeDemoJwt({ sub: 'sub-demo-owner@example.com', email: 'demo-owner@example.com' });
  const operatorToken = makeDemoJwt({
    sub: 'op-demo',
    email: 'operator@example.com',
    groups: ['orch-operators'],
  });
  const llmProxy = createServer((req, res) => {
    if (![origin, 'http://localhost:' + port].includes(req.headers.origin)) {
      res.writeHead(403);
      res.end();
      return;
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'content-type, authorization',
      });
      res.end();
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const apiKey = process.env.ORCH_DEMO_LLM_KEY?.trim();
      const targetUrl = process.env.ORCH_DEMO_LLM_URL?.trim();
      if (!apiKey) {
        res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content:
                    'I am guiding your Cloud Office onboarding. Complete the card below to move to the next step!',
                },
              },
            ],
          }),
        );
        return;
      }
      try {
        const upstream = await fetch(targetUrl, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(8000),
          body: Buffer.concat(chunks).toString('utf8'),
        });
        const txt = await upstream.text();
        if (!upstream.ok) {
          throw new Error(`Upstream ${upstream.status}`);
        }
        res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
        res.end(txt);
      } catch {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Model endpoint unavailable' }));
      }
    });
  });
  if (external && (!process.env.ORCH_DEMO_LLM_KEY || !process.env.ORCH_DEMO_LLM_URL))
    throw Error('Set the demo model endpoint and key before starting model mode.');

  const uiDist = resolve(root, 'packages/ui/dist');
  const uiServer = createServer((req, res) => {
    if (!['localhost:' + port, '127.0.0.1:' + port].includes(req.headers.host)) {
      res.writeHead(403);
      res.end();
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
    if (urlPath.startsWith('/office/orch/')) {
      if (req.headers.origin && ![origin, 'http://localhost:' + port].includes(req.headers.origin)) {
        res.writeHead(403);
        res.end();
        return;
      }
      apiServer.emit('request', req, res);
      return;
    }
    if (external && urlPath === '/v1/chat/completions') {
      llmProxy.emit('request', req, res);
      return;
    }
    if (urlPath === '/orch-config.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          endpointUrl: origin,
          cognitoRegion: 'ap-southeast-2',
          cognitoUserPoolId: '',
          cognitoAppClientId: '',
          litellmEndpoint: external ? origin : '',
          demo: { customer: customerToken, operator: operatorToken, offline: !external },
          litellmModel: process.env.ORCH_DEMO_LLM_MODEL || 'z-ai/glm-5.3-flash',
        }),
      );
      return;
    }
    if (urlPath.startsWith('/demo-dcv')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body style="margin:0;background:#1e293b;color:#f8fafc;font-family:system-ui;display:flex;flex-direction:column;height:100vh;">
        <div style="background:#0f172a;padding:10px 16px;display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #334155;">
          <span><strong>Simulated desktop ·</strong> office (owner@ubuntu-24.04)</span>
          <span style="color:#4ade80;">Local demonstration</span>
        </div>
        <div style="flex:1;padding:24px;display:flex;align-items:center;justify-content:center;">
          <div style="background:#ffffff;color:#0f172a;border-radius:12px;padding:28px;max-width:480px;box-shadow:0 20px 50px rgba(0,0,0,0.4);">
            <h2 style="margin-top:0;">Ubuntu 24.04 Cloud Desktop</h2>
            <p>This is a local preview. Your deployed office opens a real Amazon DCV session here.</p>
            <p><strong>Planned configuration:</strong> Google Chrome Stable · Daily Security Updates · Nightly Backup (24h, 7 kept)</p>
          </div>
        </div>
      </body></html>`);
      return;
    }
    const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    if (rel.includes('..') || rel.includes('\\')) {
      res.writeHead(404);
      res.end();
      return;
    }
    const full = join(uiDist, rel);
    const target = existsSync(full) && statSync(full).isFile() ? full : join(uiDist, 'index.html');
    const ext = extname(target);
    const ct =
      ext === '.html'
        ? 'text/html'
        : ext === '.js'
          ? 'application/javascript'
          : ext === '.css'
            ? 'text/css'
            : 'application/octet-stream';
    res.writeHead(200, { 'content-type': ct });
    res.end(readFileSync(target));
  });
  await new Promise((r, reject) => {
    uiServer.once('error', reject);
    uiServer.listen(port, '127.0.0.1', r);
  });

  port = uiServer.address().port;
  origin = 'http://127.0.0.1:' + port;
  console.log('\n=== ORCH LOCAL DEMO READY ===');
  console.log('Demo:', origin);
  console.log(
    'Demo AWS test hint: enter any 12-digit number (e.g. 111122223333) at grant-access; enter 000000000000 to test failure recovery.',
  );
  if (process.argv.includes('--open') && process.platform === 'win32') {
    const { spawn } = await import('node:child_process');
    spawn('explorer.exe', [origin], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  }
  return uiServer;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename)
  startDemo().catch((err) => {
    console.error(
      err.code === 'EADDRINUSE'
        ? 'This port is already in use. Set ORCH_DEMO_PORT to a free port.'
        : err.message,
    );
    process.exit(1);
  });
