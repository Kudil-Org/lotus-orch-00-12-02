// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  FormTemplate,
  OfficeJob,
  OfficeReport,
  OfficeSize,
  OrchEvent,
  ScriptTemplate,
  StepResult,
  TemplateKind,
  TemplateRecord,
  WorkflowTemplate,
} from '@lotus-orch/shared';
import { OrchProblemError, SchemaRegistry, uuidv7 } from '@lotus-orch/shared';
import {
  OrchRouter,
  OrchService,
  type AssumedRoleCredentials,
  type AuthenticatedCaller,
  type AuthVerifier,
  type AwsFreshOfficeInspection,
  type AwsGateway,
  type AwsSsmExecutionResult,
  type AwsStackInfo,
  type EventSink,
  type OrchStore,
  type ExecutionState,
  type StepAttemptRecord,
  type StoredCustomer,
  type StoredDesktopToken,
  type StoredIdempotency,
  type StoredOffice,
  type StoredRemovalStep,
  type StoredRun,
  type WindmillClient,
} from '../../packages/service/dist/index.js';

export class InMemoryOrchStore implements OrchStore {
  private progressByCustomer = new Map<string, ExecutionState>();
  async progress(id: string) {
    return structuredClone(this.progressByCustomer.get(id) ?? {});
  }
  async saveProgress(id: string, state: ExecutionState) {
    this.progressByCustomer.set(id, structuredClone(state));
  }
  public templates = new Map<string, TemplateRecord>();
  public customers = new Map<string, StoredCustomer>();
  public runs = new Map<string, StoredRun>();
  public steps = new Map<string, StepResult[]>();
  public attempts: StepAttemptRecord[] = [];
  public answers = new Map<string, Record<string, string | boolean>>();
  public offices = new Map<string, StoredOffice>();
  public desktopTokens = new Map<string, StoredDesktopToken>();
  public jobs = new Map<string, OfficeJob>();
  public removals = new Map<string, StoredRemovalStep[]>();
  public finalReports = new Map<string, OfficeReport>();
  public idempotency = new Map<string, StoredIdempotency>();

  async getLatestTemplate(kind: TemplateKind, id: string): Promise<TemplateRecord | null> {
    const matches = [...this.templates.values()]
      .filter((t) => t.kind === kind && t.id === id)
      .sort((a, b) => b.version - a.version);
    return matches[0] ?? null;
  }

  async getTemplateByFingerprint(
    kind: TemplateKind,
    id: string,
    fingerprint: string,
  ): Promise<TemplateRecord | null> {
    return (
      [...this.templates.values()].find(
        (t) => t.kind === kind && t.id === id && t.fingerprint === fingerprint,
      ) ?? null
    );
  }

  async getTemplateByGuid(templateGuid: string): Promise<TemplateRecord | null> {
    return this.templates.get(templateGuid) ?? null;
  }

  async listTemplates(): Promise<TemplateRecord[]> {
    return [...this.templates.values()].sort((a, b) => {
      if (a.kind !== b.kind) return a.kind.localeCompare(b.kind);
      if (a.id !== b.id) return a.id.localeCompare(b.id);
      return b.version - a.version;
    });
  }

  async insertTemplate(record: TemplateRecord): Promise<void> {
    this.templates.set(record.template_guid, record);
  }

  async getCustomerByGuid(customerGuid: string): Promise<StoredCustomer | null> {
    return this.customers.get(customerGuid) ?? null;
  }

  async getCustomerByEmail(email: string): Promise<StoredCustomer | null> {
    return [...this.customers.values()].find((c) => c.email.toLowerCase() === email.toLowerCase()) ?? null;
  }

  async getCustomerByCognitoSub(sub: string): Promise<StoredCustomer | null> {
    return [...this.customers.values()].find((c) => c.cognito_sub === sub) ?? null;
  }

  async listCustomers(): Promise<StoredCustomer[]> {
    return [...this.customers.values()];
  }

  async insertCustomer(customer: StoredCustomer): Promise<void> {
    this.customers.set(customer.customer_guid, { ...customer });
  }

  async updateCustomer(customer: StoredCustomer): Promise<void> {
    this.customers.set(customer.customer_guid, { ...customer });
  }

  async getRun(customerGuid: string): Promise<StoredRun | null> {
    return this.runs.get(customerGuid) ?? null;
  }

  async upsertRun(run: StoredRun): Promise<void> {
    this.runs.set(run.customer_guid, { ...run });
  }

  async getStepStates(customerGuid: string): Promise<StepResult[]> {
    return (this.steps.get(customerGuid) ?? []).map((s) => ({ ...s, reports: { ...s.reports } }));
  }

  async initializeStepStates(customerGuid: string, workflow: WorkflowTemplate): Promise<void> {
    if (this.steps.has(customerGuid)) return;
    this.steps.set(
      customerGuid,
      workflow.steps.map((s) => ({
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

  async updateStepState(customerGuid: string, step: StepResult): Promise<void> {
    const arr = this.steps.get(customerGuid) ?? [];
    const idx = arr.findIndex((s) => s.id === step.id);
    if (idx >= 0) {
      arr[idx] = { ...step, reports: { ...step.reports } };
    }
    this.steps.set(customerGuid, arr);
  }

  async appendStepAttempt(attempt: StepAttemptRecord): Promise<void> {
    this.attempts.push({ ...attempt, reports: { ...attempt.reports } });
  }

  async getStepAttempts(customerGuid: string, stepId?: string): Promise<StepAttemptRecord[]> {
    return this.attempts.filter(
      (a) => a.customer_guid === customerGuid && (!stepId || a.step_id === stepId),
    );
  }

  async saveFormAnswers(
    customerGuid: string,
    stepId: string,
    answers: Record<string, string | boolean>,
  ): Promise<void> {
    this.answers.set(`${customerGuid}:${stepId}`, { ...answers });
  }

  async getFormAnswers(
    customerGuid: string,
    stepId: string,
  ): Promise<Record<string, string | boolean> | null> {
    return this.answers.get(`${customerGuid}:${stepId}`) ?? null;
  }

  async getOffice(customerGuid: string): Promise<StoredOffice | null> {
    return this.offices.get(customerGuid) ?? null;
  }

  async listOffices(): Promise<StoredOffice[]> {
    return [...this.offices.values()];
  }

  async upsertOffice(office: StoredOffice): Promise<void> {
    this.offices.set(office.customer_guid, { ...office });
  }

  async saveDesktopToken(token: StoredDesktopToken): Promise<void> {
    this.desktopTokens.set(token.token_hash, { ...token });
  }

  async getDesktopToken(tokenHash: string): Promise<StoredDesktopToken | null> {
    return this.desktopTokens.get(tokenHash) ?? null;
  }

  async createOfficeJob(job: OfficeJob): Promise<void> {
    this.jobs.set(job.job_guid, { ...job });
  }

  async updateOfficeJob(job: OfficeJob): Promise<void> {
    this.jobs.set(job.job_guid, { ...job });
  }

  async getOfficeJob(customerGuid: string, jobGuid: string): Promise<OfficeJob | null> {
    const j = this.jobs.get(jobGuid);
    return j && j.customer_guid === customerGuid ? j : null;
  }

  async getActiveOfficeJob(customerGuid: string): Promise<OfficeJob | null> {
    return (
      [...this.jobs.values()].find((j) => j.customer_guid === customerGuid && j.status === 'working') ??
      null
    );
  }

  async getLatestCheckJob(customerGuid: string): Promise<OfficeJob | null> {
    const done = [...this.jobs.values()]
      .filter(
        (j) =>
          j.customer_guid === customerGuid &&
          (j.job === 'check' || j.job === 'restart') &&
          (j.status === 'done' || j.status === 'failed'),
      )
      .sort((a, b) => (b.finished_at ?? '').localeCompare(a.finished_at ?? ''));
    return done[0] ?? null;
  }

  async getRemovalSteps(customerGuid: string): Promise<StoredRemovalStep[]> {
    return this.removals.get(customerGuid) ?? [];
  }

  async upsertRemovalSteps(customerGuid: string, steps: StoredRemovalStep[]): Promise<void> {
    this.removals.set(
      customerGuid,
      steps.map((s) => ({ ...s })),
    );
  }

  async saveFinalReport(customerGuid: string, report: OfficeReport): Promise<void> {
    this.finalReports.set(customerGuid, report);
  }

  async getFinalReport(customerGuid: string): Promise<OfficeReport | null> {
    return this.finalReports.get(customerGuid) ?? null;
  }

  async getIdempotency(
    callerSub: string,
    operationId: string,
    key: string,
  ): Promise<StoredIdempotency | null> {
    return this.idempotency.get(`${callerSub}:${operationId}:${key}`) ?? null;
  }

  async saveIdempotency(record: StoredIdempotency): Promise<void> {
    this.idempotency.set(`${record.caller_sub}:${record.operation_id}:${record.idempotency_key}`, record);
  }
}

export class TestAuthVerifier implements AuthVerifier {
  public readonly hmacSecret = 'test-windmill-hmac-secret-0123456789abcdef';

  async authenticateBearer(authorizationHeader: string | undefined): Promise<AuthenticatedCaller> {
    if (!authorizationHeader || !authorizationHeader.startsWith('Bearer ')) {
      throw new OrchProblemError('not-signed-in', 401, 'Missing sign-in token.');
    }
    const token = authorizationHeader.slice('Bearer '.length).trim();
    const parts = token.split('.');
    if (parts.length !== 3 || !parts[1]) {
      throw new OrchProblemError('not-signed-in', 401, 'Invalid sign-in token.');
    }
    try {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<
        string,
        unknown
      >;
      const sub = String(payload.sub ?? '');
      if (!sub) {
        throw new Error('Missing sub');
      }
      const email = String(payload.email ?? '');
      const groups = Array.isArray(payload['cognito:groups']) ? payload['cognito:groups'].map(String) : [];
      return {
        sub,
        email,
        role: groups.includes('orch-operators') ? 'operator' : 'customer',
      };
    } catch {
      throw new OrchProblemError('not-signed-in', 401, 'Invalid sign-in token.');
    }
  }

  verifyWindmillSignature(rawBody: string, signatureHex: string | undefined): boolean {
    if (!signatureHex) return false;
    const expected = createHmac('sha256', this.hmacSecret).update(rawBody, 'utf8').digest('hex');
    return expected === signatureHex.toLowerCase();
  }
}

export function makeTestJwt(claims: { sub: string; email: string; groups?: string[] }): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(
    JSON.stringify({
      sub: claims.sub,
      email: claims.email,
      'cognito:groups': claims.groups ?? [],
    }),
  ).toString('base64url');
  return `${header}.${body}.sig`;
}

export class TestAwsGateway implements AwsGateway {
  public validAccounts = new Set<string>(['111122223333', '444455556666']);
  public revokedAccounts = new Set<string>();
  public stacks = new Map<string, AwsStackInfo>();
  public dnsRecords = new Map<string, string>();
  public ssmCalls: Array<{ instanceId: string; script: string }> = [];
  public machineStopped = new Set<string>();
  public checkScriptExtraOutput = false;
  public rebootCount = 0;

  async inviteCustomerInCognito(email: string): Promise<{ cognitoSub: string | null }> {
    return { cognitoSub: `sub-${email.split('@')[0]}` };
  }

  async verifyCustomerAccess(
    accountId: string,
    _externalId: string,
  ): Promise<
    | { ok: true; actualAccountId: string; credentials: AssumedRoleCredentials }
    | { ok: false; reason: string }
  > {
    if (!this.validAccounts.has(accountId) || this.revokedAccounts.has(accountId)) {
      return { ok: false, reason: 'Access role does not exist or account mismatch.' };
    }
    return {
      ok: true,
      actualAccountId: accountId,
      credentials: { accessKeyId: `AKIA_TEST_${accountId}`, secretAccessKey: 'test', sessionToken: 'test' },
    };
  }

  async createOfficeStack(
    credentials: AssumedRoleCredentials,
    region: string,
    stackName: string,
  ): Promise<void> {
    const account = credentials.accessKeyId.replace('AKIA_TEST_', '');
    this.stacks.set(`${account}:${region}:${stackName}`, {
      exists: true,
      status: 'CREATE_COMPLETE',
      statusReason: null,
      machineId: `i-${account.slice(0, 6)}`,
      machineAddress: `198.51.100.${account.endsWith('3') ? '10' : '20'}`,
    });
  }

  async describeOfficeStack(
    credentials: AssumedRoleCredentials,
    region: string,
    stackName: string,
  ): Promise<AwsStackInfo> {
    const account = credentials.accessKeyId.replace('AKIA_TEST_', '');
    return (
      this.stacks.get(`${account}:${region}:${stackName}`) ?? {
        exists: false,
        status: null,
        statusReason: null,
        machineId: null,
        machineAddress: null,
      }
    );
  }

  async deleteOfficeStack(
    credentials: AssumedRoleCredentials,
    region: string,
    stackName: string,
  ): Promise<void> {
    const account = credentials.accessKeyId.replace('AKIA_TEST_', '');
    this.stacks.delete(`${account}:${region}:${stackName}`);
  }

  async upsertDesktopDnsRecord(desktopName: string, ipAddress: string): Promise<void> {
    this.dnsRecords.set(desktopName, ipAddress);
  }

  async deleteDesktopDnsRecord(desktopName: string): Promise<void> {
    this.dnsRecords.delete(desktopName);
  }

  async isSsmInstanceOnline(
    _credentials: AssumedRoleCredentials,
    _region: string,
    instanceId: string,
  ): Promise<boolean> {
    return !this.machineStopped.has(instanceId);
  }

  async sendSsmShellScript(
    _credentials: AssumedRoleCredentials,
    _region: string,
    instanceId: string,
    scriptText: string,
  ): Promise<string> {
    this.ssmCalls.push({ instanceId, script: scriptText });
    return `cmd-${this.ssmCalls.length}`;
  }

  async getSsmCommandResult(
    _credentials: AssumedRoleCredentials,
    _region: string,
    commandId: string,
    instanceId: string,
  ): Promise<AwsSsmExecutionResult> {
    if (this.machineStopped.has(instanceId)) {
      return {
        commandId,
        status: 'Failed',
        stdout: '',
        stderr: 'Instance is stopped and unreachable via SSM.',
      };
    }

    const last = this.ssmCalls[this.ssmCalls.length - 1]?.script ?? '';
    if (last.includes('lotus-office-install.log')) {
      return {
        commandId,
        status: 'Success',
        stdout: [
          'ubuntu=24.04',
          'dcv=2026.0.25174-1',
          'chrome=143.0.7499.109-1',
          'helper=3.3.6133.0',
          'certificate_until=2027-03-18',
          'installed_at=2026-12-19T12:00:00Z',
          'status=done',
        ].join('\n'),
        stderr: '',
      };
    }

    if (last.includes('lotus-office-update.log')) {
      return {
        commandId,
        status: 'Success',
        stdout: [
          'packages_updated=5',
          'restart_needed=no',
          'ubuntu=24.04',
          'dcv=2026.0.25174-1',
          'chrome=143.0.7499.115-1',
          'status=done',
        ].join('\n'),
        stderr: '',
      };
    }

    const lines = [
      'disk_used_percent=14',
      'memory_free_mb=5200',
      'desktop_running=yes',
      'session_running=yes',
      'helper_running=yes',
      'certificate_days_left=89',
      'updates_waiting=0',
      'restart_needed=no',
      'ubuntu=24.04',
      'dcv=2026.0.25174-1',
      'chrome=143.0.7499.109-1',
      ...(this.checkScriptExtraOutput ? ['kernel_version=6.8.0-generic'] : []),
      'status=done',
    ];
    return { commandId, status: 'Success', stdout: lines.join('\n'), stderr: '' };
  }

  async rebootEc2Instance(): Promise<void> {
    this.rebootCount += 1;
  }

  async inspectOfficeFresh(
    accountId: string,
    _externalId: string,
    region: string,
    stackName: string,
  ): Promise<AwsFreshOfficeInspection> {
    if (this.revokedAccounts.has(accountId)) {
      return {
        accessState: 'gone',
        machineState: 'removed',
        diskGb: null,
        backupState: 'none',
        backupEveryHours: null,
        backupKept: null,
        failure: 'Access role revoked.',
      };
    }
    const stack = this.stacks.get(`${accountId}:${region}:${stackName}`);
    if (!stack?.exists) {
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

export class TestEventSink implements EventSink {
  public events: OrchEvent[] = [];
  constructor(private readonly registry: SchemaRegistry) {}

  async emit(input: Omit<OrchEvent, 'event_guid' | 'time' | 'service'>): Promise<void> {
    const ev: OrchEvent = {
      event_guid: uuidv7(),
      time: new Date().toISOString(),
      service: 'orch',
      ...input,
    };
    if (!this.registry.validateEvent(ev)) {
      throw new Error(`Invalid event: ${this.registry.getEventErrors()}`);
    }
    this.events.push(ev);
  }
}

export class TestWindmillClient implements WindmillClient {
  readonly inline = true;
  public starts = 0;
  public resumes = 0;

  async startWorkflow(): Promise<{ jobId: string }> {
    this.starts += 1;
    return { jobId: `wm-${this.starts}` };
  }

  async resumeWorkflow(): Promise<void> {
    this.resumes += 1;
  }
}

export function createTestHarness() {
  const repoRoot = resolve(import.meta.dirname, '../..');
  const sowDir = resolve(repoRoot, 'sow');
  const registry = new SchemaRegistry(sowDir);
  const store = new InMemoryOrchStore();
  const auth = new TestAuthVerifier();
  const aws = new TestAwsGateway();
  const events = new TestEventSink(registry);
  const windmill = new TestWindmillClient();

  const service = new OrchService(
    {
      providerAccountId: '999988887777',
      providerRegion: 'ap-south-1',
      serviceRoleName: 'orch-service-role',
      route53Domain: 'office.example.com',
      endpointUrl: 'https://orch.example.com',
      uiUrl: 'https://orch.example.com',
      customerAccessCfnUrl: 'https://s3.example.com/templates/customer-access.cloudformation.yaml',
      cloudOfficeCfnUrl: 'https://s3.example.com/templates/cloud-office.cloudformation.yaml',
    },
    store,
    registry,
    auth,
    aws,
    windmill,
    events,
  );
  const router = new OrchRouter(service, auth);

  async function seedAllEightTemplates(operatorCaller: AuthenticatedCaller) {
    const order: Array<{ kind: TemplateKind; file: string }> = [
      { kind: 'form', file: 'own-gmail.form-template.json' },
      { kind: 'form', file: 'own-aws-account.form-template.json' },
      { kind: 'form', file: 'grant-access.form-template.json' },
      { kind: 'form', file: 'choose-office.form-template.json' },
      { kind: 'script', file: 'install-office.script-template.json' },
      { kind: 'script', file: 'check-office.script-template.json' },
      { kind: 'script', file: 'update-office.script-template.json' },
      { kind: 'workflow', file: 'cloud-office.workflow-template.json' },
    ];
    for (const item of order) {
      const json = JSON.parse(readFileSync(resolve(sowDir, item.file), 'utf8')) as
        | WorkflowTemplate
        | FormTemplate
        | ScriptTemplate;
      await service.registerTemplate(operatorCaller, { kind: item.kind, template: json });
    }
  }

  return {
    repoRoot,
    sowDir,
    registry,
    store,
    auth,
    aws,
    events,
    windmill,
    service,
    router,
    seedAllEightTemplates,
  };
}
