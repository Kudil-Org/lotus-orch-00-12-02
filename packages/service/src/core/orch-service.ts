// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import type { AssumedRoleCredentials } from '../aws/gateway.js';
import type { CommandProgress, StepTransitionReceipt } from '../store/types.js';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type {
  AnswerRequest,
  CreateCustomerRequest,
  CustomerList,
  CustomerRecord,
  DesktopToken,
  DesktopTokenQuestion,
  FormTemplate,
  OfficeJob,
  OfficeJobRequest,
  OfficeRegion,
  OfficeReport,
  OfficeSize,
  Received,
  RegisterTemplateRequest,
  Removal,
  RemovalStepId,
  RunRecord,
  SchemaRegistry,
  ScriptTemplate,
  StepReport,
  StepResult,
  TemplateList,
  TemplateRecord,
  WorkflowTemplate,
} from '@lotus-orch/shared';
import {
  fingerprintJson,
  detectEmbeddedSecret,
  OrchProblemError,
  uuidv7,
  validateFormAnswers,
  isAccessGrantForm,
  isOfficeChoiceForm,
  validateTemplateForRegistration,
} from '@lotus-orch/shared';
import type { AuthenticatedCaller, AuthVerifier } from '../auth/cognito.js';
import type { AwsGateway } from '../aws/gateway.js';
import type { EventSink } from '../events/clickhouse.js';
import type {
  OrchStore,
  StoredCustomer,
  StoredOffice,
  StoredRemovalStep,
  StoredRun,
} from '../store/types.js';
import type { WindmillClient } from '../windmill/client.js';
import { buildOfficeReport, parseNameValueLines, renderScriptCommands } from './report-builder.js';

export interface OrchServiceConfig {
  providerAccountId: string;
  providerRegion: string;
  serviceRoleName: string;
  route53Domain: string;
  endpointUrl: string;
  uiUrl: string;
  customerAccessCfnUrl: string;
  cloudOfficeCfnUrl: string;
  dcvTokenSecret?: string;
}

const REMOVAL_STEP_ORDER: RemovalStepId[] = [
  'last-report',
  'remove-machine',
  'remove-name',
  'remove-access',
  'finish',
];

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function buildCustomerRecord(
  c: StoredCustomer,
  run: StoredRun | null,
  office: StoredOffice | null,
): CustomerRecord {
  return {
    customer_guid: c.customer_guid,
    name: c.name,
    email: c.email,
    status: c.status,
    workflow: {
      id: c.workflow_id,
      version: c.workflow_version,
    },
    step: run?.current_step_id ?? null,
    run_status: run?.status ?? null,
    office: {
      state: office?.state ?? 'none',
      size: office?.size ?? null,
      region: office?.region ?? null,
    },
    invited_at: c.invited_at,
    updated_at: c.updated_at,
  };
}

// SSM delivery and the local database cannot commit atomically. An exclusive
// machine-local marker prevents a redelivered first command from reinstalling.
function guardInstaller(commands: string) {
  const marker = '/var/lib/lotus-office/first-command';
  return [
    '#!/bin/bash',
    'mkdir -p /var/lib/lotus-office || exit 1',
    'mkdir ' + marker + ' 2>/dev/null || { echo failed_at=duplicate; echo status=failed; exit 1; }',
    commands,
  ].join('\n');
}

function safeFailure(reason: string) {
  return reason
    .replace(/arn:[^\s]+/gi, '[resource]')
    .replace(/\d{12}|[\w.+-]+@[\w.-]+/g, '[private]')
    .replace(/(?:https?:\/\/|Bearer\s+|AKIA|ASIA)\S+/gi, '[private]')
    .slice(0, 400);
}

function validScriptOutput(stdout: string, keys: string[], values: Record<string, string>): boolean {
  const seen = new Set<string>();
  const declared = new Set(keys);
  const lines = stdout.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  for (const line of lines) {
    const m = /^([a-z][a-z0-9_]*)=(.*)$/.exec(line);
    if (!m || !declared.has(m[1]!)) continue;
    if (seen.has(m[1]!) || m[2]!.length > 200) return false;
    seen.add(m[1]!);
  }
  if (lines.at(-1) !== 'status=done' || values.status !== 'done' || seen.has('failed_at') ||
      lines.some(x => /^failed_at=/.test(x))) return false;
  return keys.filter(k => k !== 'failed_at').every(k => {
    const v = values[k];
    if (!v) return false;
    if (['desktop_running','session_running','helper_running','restart_needed'].includes(k)) return /^(yes|no)$/.test(v);
    if (k === 'disk_used_percent') return /^\d+$/.test(v) && Number(v) <= 100;
    if (['memory_free_mb','updates_waiting','packages_updated'].includes(k)) return /^\d+$/.test(v) && Number.isSafeInteger(Number(v));
    if (k === 'certificate_days_left') return /^-?\d+$/.test(v) && Number.isSafeInteger(Number(v));
    if (k === 'certificate_until') return /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0,10) === v;
    if (k === 'installed_at') return Number.isFinite(Date.parse(v));
    if (['ubuntu','dcv','chrome','helper'].includes(k)) return /^\d[\w.+:~-]{0,39}$/.test(v);
    return true;
  });
}

export class OrchService {
  private readonly running = new Set<string>();
  private readonly requests = new Map<string, { hash: string; result: Promise<unknown> }>();

  constructor(
    private readonly config: OrchServiceConfig,
    private readonly store: OrchStore,
    private readonly registry: SchemaRegistry,
    private readonly auth: AuthVerifier,
    private readonly aws: AwsGateway,
    private readonly windmill: WindmillClient,
    private readonly events: EventSink,
  ) {}

  private async effect<T>(key: string, perform: () => Promise<T>, reconcile?: (startedAt:Date) => Promise<T | null>,scope?:string): Promise<T> {
    return this.store.externalEffect ? this.store.externalEffect(hashToken(key),perform,reconcile,scope) : perform();
  }

  private requireOperator(caller: AuthenticatedCaller): void {
    if (caller.role !== 'operator') {
      throw new OrchProblemError('not-allowed', 403, 'Only an operator may perform this action.');
    }
  }

  private requireOwnerOnly(caller: AuthenticatedCaller): void {
    if (caller.role !== 'customer') {
      throw new OrchProblemError('not-allowed', 403, 'Only the owning customer may perform this action.');
    }
  }

  private async resolveAccessibleCustomer(
    caller: AuthenticatedCaller,
    customerGuid: string,
  ): Promise<StoredCustomer> {
    const customer = await this.store.getCustomerByGuid(customerGuid);
    if (!customer) {
      throw new OrchProblemError('not-found', 404, 'No such customer.');
    }
    if (caller.role === 'operator') {
      return customer;
    }
    const matchesSub = customer.cognito_sub !== null && customer.cognito_sub === caller.sub;
    const matchesEmail =
      customer.cognito_sub === null &&
      caller.emailVerified === true &&
      caller.email.length > 0 &&
      customer.email.toLowerCase() === caller.email.toLowerCase();
    if (!matchesSub && !matchesEmail) {
      throw new OrchProblemError('not-found', 404, 'No such customer.');
    }
    if (matchesEmail && customer.cognito_sub === null) {
      customer.cognito_sub = caller.sub;
      customer.updated_at = new Date().toISOString();
      await this.store.updateCustomer(customer);
    }
    return customer;
  }

  private async withIdempotency<T>(
    caller: AuthenticatedCaller,
    operationId: string,
    idempotencyKey: string | undefined,
    bodyForHash: unknown,
    expectedStatus: number,
    fn: () => Promise<T>,
  ): Promise<{ status: number; body: T }> {
    if (!idempotencyKey || !/^[A-Za-z0-9._-]{8,128}$/.test(idempotencyKey)) {
      throw new OrchProblemError(
        'invalid-request',
        400,
        'Header Idempotency-Key (8-128 characters) is required.',
      );
    }

    const key = JSON.stringify([caller.sub, operationId, idempotencyKey]);
    const hash = fingerprintJson(bodyForHash);
    const pending = this.requests.get(key);
    if (pending) {
      if (pending.hash !== hash)
        throw new OrchProblemError('invalid-request', 400, 'Request key reused with different input.');
      return pending.result as Promise<{ status: number; body: T }>;
    }
    const result = this.executeOnce(caller, operationId, idempotencyKey, bodyForHash, expectedStatus, fn);
    this.requests.set(key, { hash, result });
    try {
      return await result;
    } finally {
      this.requests.delete(key);
    }
  }
  private async executeOnce<T>(
    caller: AuthenticatedCaller,
    operationId: string,
    idempotencyKey: string,
    bodyForHash: unknown,
    expectedStatus: number,
    fn: () => Promise<T>,
  ) {
    const reqHash = fingerprintJson(bodyForHash ?? null);
    await this.store.lockIdempotency?.(caller.sub, operationId, idempotencyKey);
    const existing = await this.store.getIdempotency(caller.sub, operationId, idempotencyKey);
    if (existing) {
      if (existing.request_hash !== reqHash) {
        throw new OrchProblemError(
          'invalid-request',
          400,
          'Idempotency-Key was reused with a different request payload.',
        );
      }
      return { status: existing.status_code, body: existing.response_json as T };
    }
    const result = await fn();
    await this.store.saveIdempotency({
      caller_sub: caller.sub,
      operation_id: operationId,
      idempotency_key: idempotencyKey,
      request_hash: reqHash,
      status_code: expectedStatus,
      response_json: result,
    });
    return { status: expectedStatus, body: result };
  }

  async registerTemplate(caller: AuthenticatedCaller, req: RegisterTemplateRequest): Promise<TemplateRecord> {
    this.requireOperator(caller);
    const validated = await validateTemplateForRegistration(this.registry, req.kind, req.template, {
      hasTemplate: async (kind, id) => {
        const rec = await this.store.getLatestTemplate(kind, id);
        return rec ? (rec.template as unknown as FormTemplate | ScriptTemplate) : null;
      },
    });

    const fp = fingerprintJson(validated);
    const existingSame = await this.store.getTemplateByFingerprint(req.kind, validated.id, fp);
    if (existingSame) {
      return existingSame;
    }

    const latest = await this.store.getLatestTemplate(req.kind, validated.id);
    const record: TemplateRecord = {
      template_guid: uuidv7(),
      kind: req.kind,
      id: validated.id,
      version: (latest?.version ?? 0) + 1,
      fingerprint: fp,
      registered_at: new Date().toISOString(),
      template: validated as unknown as Record<string, unknown>,
    };
    await this.store.insertTemplate(record);
    return record;
  }

  async listTemplates(caller: AuthenticatedCaller): Promise<TemplateList> {
    this.requireOperator(caller);
    const templates = await this.store.listTemplates();
    return { templates };
  }

  async getTemplate(caller: AuthenticatedCaller, templateGuid: string): Promise<TemplateRecord> {
    this.requireOperator(caller);
    const found = await this.store.getTemplateByGuid(templateGuid);
    if (!found) {
      throw new OrchProblemError('not-found', 404, 'Template not found.');
    }
    return found;
  }

  async createCustomer(
    caller: AuthenticatedCaller,
    idempotencyKey: string | undefined,
    req: CreateCustomerRequest,
  ): Promise<{ status: number; body: CustomerRecord }> {
    this.requireOperator(caller);
    return this.withIdempotency(caller, 'create_customer', idempotencyKey, req, 201, async () => {
      const existingByEmail = await this.store.getCustomerByEmail(req.email);
      if (existingByEmail) {
        await this.events.emit({
          name: 'customer.invited',
          outcome: 'refused',
          template_guid: existingByEmail.workflow_guid,
          instance_guid: existingByEmail.customer_guid,
          actor_guid: null,
          trace_id: null,
          data: { reason: 'already-invited' },
        });
        throw new OrchProblemError(
          'already-invited',
          409,
          'A customer with that email address has already been invited.',
        );
      }

      const wfRecord = await this.store.getLatestTemplate('workflow', req.workflow);
      if (!wfRecord) {
        throw new OrchProblemError(
          'template-not-found',
          422,
          `Workflow Template "${req.workflow}" is not registered.`,
        );
      }

      const now = new Date().toISOString();
      const customerGuid = uuidv7();
      const customer: StoredCustomer = {
        customer_guid: customerGuid,
        cognito_sub: null,
        name: req.name,
        email: req.email,
        status: 'invited',
        workflow_guid: wfRecord.template_guid,
        workflow_id: wfRecord.id,
        workflow_version: wfRecord.version,
        external_id: `lotus-${uuidv7()}`,
        aws_account_id: null,
        invited_at: now,
        updated_at: now,
      };
      await this.store.insertCustomer(customer);
      await this.store.upsertOffice({
        customer_guid: customerGuid,
        state: 'none',
        size: null,
        region: null,
        disk_gb: null,
        stack_name: null,
        instance_id: null,
        public_ip: null,
        desktop_name: null,
        certificate_until: null,
        made_at: null,
        installed: null,
        last_opened_at: null,
        failure: null,
      });

      try {
        const invited = await this.effect('invite:' + req.email.toLowerCase(),
          () => this.aws.inviteCustomerInCognito(req.email, req.name, this.config.uiUrl),
          startedAt => this.aws.reconcileInvitation?.(req.email,req.name,startedAt) ?? Promise.resolve(null));
        customer.cognito_sub = invited.cognitoSub;
        await this.store.updateCustomer(customer);
      } catch (err) {
        if (err instanceof OrchProblemError) throw err;
        if (err instanceof Error && err.name === 'UsernameExistsException')
          throw new OrchProblemError(
            'part-not-answering',
            503,
            'Cognito already has this account. Verify the original invitation.',
          );
        throw new OrchProblemError(
          'part-not-answering',
          503,
          'The sign-in service did not answer the invitation request.',
        );
      }

      await this.events.emit({
        name: 'customer.invited',
        outcome: 'ok',
        template_guid: wfRecord.template_guid,
        instance_guid: customerGuid,
        actor_guid: null,
        trace_id: null,
        data: {},
      });

      return buildCustomerRecord(customer, null, null);
    });
  }

  async listCustomers(caller: AuthenticatedCaller): Promise<CustomerList> {
    if (caller.role === 'operator') {
      if (this.store.listCustomerRecords) return {customers:await this.store.listCustomerRecords()};
      const all = await this.store.listCustomers();
      const records = await Promise.all(
        all.map(async (c) => {
          const [run, office] = await Promise.all([
            this.store.getRun(c.customer_guid),
            this.store.getOffice(c.customer_guid),
          ]);
          return buildCustomerRecord(c, run, office);
        }),
      );
      return { customers: records };
    }

    const bySubject = await this.store.getCustomerByCognitoSub(caller.sub);
    const invitation =
      !bySubject && caller.emailVerified && caller.email
        ? await this.store.getCustomerByEmail(caller.email)
        : null;
    const customer =
      bySubject ??
      (invitation && !invitation.cognito_sub
        ? await this.resolveAccessibleCustomer(caller, invitation.customer_guid)
        : null);
    if (!customer) {
      return { customers: [] };
    }

    // R-24.15: The customer's first call to list_customers starts their run.
    await this.store.lockCustomer?.(customer.customer_guid);
    let run = await this.store.getRun(customer.customer_guid);
    if (!run && customer.status === 'invited') {
      run = await this.startCustomerRun(customer);
    }
    const office = await this.store.getOffice(customer.customer_guid);
    return { customers: [buildCustomerRecord(customer, run, office)] };
  }

  private async startCustomerRun(customer: StoredCustomer): Promise<StoredRun> {
    const wfRec = await this.store.getTemplateByGuid(customer.workflow_guid);
    if (!wfRec) {
      throw new OrchProblemError('internal', 500, 'Customer workflow record is missing.');
    }
    const workflow = wfRec.template as unknown as WorkflowTemplate;
    const pinnedForms: Record<string, FormTemplate> = {};
    const pinnedScripts: Record<string, ScriptTemplate> = {};

    const versions: Record<string, number> = {};
    for (const step of workflow.steps) {
      if (step.form && !pinnedForms[step.form]) {
        const f = await this.store.getLatestTemplate('form', step.form);
        if (f) pinnedForms[step.form] = f.template as unknown as FormTemplate;
      }
      if (step.script && !pinnedScripts[step.script]) {
        const s = await this.store.getLatestTemplate('script', step.script);
        if (!s) throw new OrchProblemError('template-not-found', 422, 'A required script is missing.');
        const script = s.template as unknown as ScriptTemplate;
        if (script.runs !== (step.kind === 'provision' ? 'first' : 'on-request'))
          throw new OrchProblemError('file-fails-schema', 422, 'A script changed its execution mode.');
        pinnedScripts[step.script] = script;
        versions[step.script] = s.version;
      }
    }

    const now = new Date().toISOString();
    const firstStep = workflow.steps[0];
    const run: StoredRun = {
      customer_guid: customer.customer_guid,
      workflow_guid: wfRec.template_guid,
      workflow_id: workflow.id,
      workflow_version: wfRec.version,
      status: 'working',
      current_step_id: firstStep?.id ?? null,
      waiting_wants: null,
      pinned_forms: pinnedForms,
      pinned_scripts: pinnedScripts,
      windmill_job_id: null,
      windmill_resume_url: null,
      updated_at: now,
    };

    await this.store.saveProgress(customer.customer_guid, { versions });
    await this.schedule(customer, run, workflow, 0);
    await this.store.initializeStepStates(customer.customer_guid, workflow);
    await this.store.upsertRun(run);
    customer.status = 'onboarding';
    customer.updated_at = now;
    await this.store.updateCustomer(customer);

    await this.events.emit({
      name: 'run.started',
      outcome: 'ok',
      template_guid: wfRec.template_guid,
      instance_guid: customer.customer_guid,
      actor_guid: customer.customer_guid,
      trace_id: null,
      data: { workflow: workflow.id, version: wfRec.version },
    });

    if (this.windmill.inline) await this.driveAutomaticSteps(customer, run, workflow, 0);
    return (await this.store.getRun(customer.customer_guid)) ?? run;
  }

  // The same exported flow is used for every step, including delayed AWS observations.
  private async schedule(
    customer: StoredCustomer,
    run: StoredRun,
    workflow: WorkflowTemplate,
    index: number,
    delay = 0,
    purpose: 'step' | 'job' | 'removal' = 'step',
  ) {
    const id = customer.customer_guid;
    const state = await this.store.progress(id);
    const wake = uuidv7();
    const def = workflow.steps[index]!;
    const field = purpose === 'step' ? 'wake' : purpose === 'job' ? 'jobWake' : 'removalWake';
    state[field] = wake;
    if (purpose === "step") delete state.transition;
    state[purpose === 'step' ? 'wakeAt' : purpose === 'job' ? 'jobWakeAt' : 'removalWakeAt'] = Date.now() + delay*1000;
    const wait = purpose === 'step' && (def.kind === 'form' || (def.needs_yes && state.approved !== def.id));
    if (purpose === 'step') {
      run.status = 'working';
      run.waiting_wants = null;
      run.current_step_id = def.id;
      run.windmill_resume_url = null;
      run.updated_at = new Date().toISOString();
    }
    try {
      const payload = {
        customer_guid: id,
        workflow,
        start_step_index: index,
        orch_callback_url: this.config.endpointUrl + '/office/orch/step-results',
        wake,
        purpose,
        wait,
        delay,
      };
      if (this.store.queueWindmill && !this.windmill.inline) {
        await this.store.queueWindmill({type:'start',payload});
      } else {
        const started = await this.windmill.startWorkflow(payload);
        if (purpose === 'step') run.windmill_job_id = started.jobId;
      }
    } catch {
      throw new OrchProblemError('part-not-answering', 503, 'Windmill could not schedule the next step.');
    }
    await this.store.saveProgress(id, state);
  }

  private async enqueueCare(customer: StoredCustomer, purpose: 'job' | 'removal') {
    if (this.windmill.inline) return;
    const run = await this.store.getRun(customer.customer_guid);
    const wf = await this.store.getTemplateByGuid(customer.workflow_guid);
    if (!wf || !run) throw new OrchProblemError('internal', 500, 'Office workflow unavailable.');
    await this.schedule(customer, run, wf.template as unknown as WorkflowTemplate, 0, 60, purpose);
  }

  private async advance(
    customer: StoredCustomer,
    run: StoredRun,
    wf: WorkflowTemplate,
    index: number,
    delay = 0,
  ) {
    if (index === wf.steps.length || this.windmill.inline) {
      if (delay && this.windmill.inline) return;
      await this.driveAutomaticSteps(customer, run, wf, index);
    } else {
      await this.schedule(customer, run, wf, index, delay);
      await this.store.upsertRun(run);
    }
  }

  private async driveAutomaticSteps(
    customer: StoredCustomer,
    run: StoredRun,
    workflow: WorkflowTemplate,
    startIndex: number,
    coordinateWake?: string,
  ): Promise<void> {
    const id = customer.customer_guid;
    const receipt = async (outcome: StepTransitionReceipt['outcome'], failures = 0) => {
      const state = await this.store.progress(id);
      state.transition = { wake: coordinateWake!, outcome, failures };
      state.wake = coordinateWake!;
      state.wakeAt = Date.now();
      await this.store.saveProgress(id, state);
    };
    const def = workflow.steps[startIndex];
    if (!def) {
      const steps = await this.store.getStepStates(id);
      if (steps.some((s) => s.status !== 'done'))
        throw new OrchProblemError('internal', 500, 'Workflow has unfinished steps.');
      if (run.status === 'finished') return;
      run.status = 'finished';
      run.waiting_wants = null;
      run.current_step_id = workflow.steps.at(-1)!.id;
      run.updated_at = new Date().toISOString();
      customer.status = 'ready';
      customer.updated_at = run.updated_at;
      await this.store.upsertRun(run);
      await this.store.updateCustomer(customer);
      await this.events.emit({
        name: 'run.finished',
        outcome: 'ok',
        template_guid: run.workflow_guid,
        instance_guid: id,
        actor_guid: null,
        trace_id: null,
        data: { steps: steps.length },
      });
      return;
    }
    const step = (await this.store.getStepStates(id)).find((s) => s.id === def.id)!;
    if (step.status === 'done') return coordinateWake ? receipt('done') : this.advance(customer, run, workflow, startIndex + 1);
    const progress = await this.store.progress(id);
    const now = new Date().toISOString();
    run.current_step_id = def.id;
    run.updated_at = now;
    step.started_at ??= now;
    step.finished_at = null;
    if ((def.needs_yes && progress.approved !== def.id) || def.kind === 'form') {
      step.status = 'waiting';
      run.status = 'waiting';
      run.waiting_wants = def.needs_yes && progress.approved !== def.id ? 'yes' : 'form';
      if (this.windmill.inline) run.windmill_resume_url = 'inline';
      if (!run.windmill_resume_url)
        throw new OrchProblemError('part-not-answering', 503, 'The workflow is not suspended yet.');
      await this.store.updateStepState(id, step);
      await this.store.upsertRun(run);
      await this.events.emit({
        name: 'step.waiting',
        outcome: 'ok',
        template_guid: run.workflow_guid,
        instance_guid: id,
        actor_guid: null,
        trace_id: null,
        data: { step: def.id, wants: run.waiting_wants },
      });
      return;
    }
    run.status = 'working';
    run.waiting_wants = null;
    step.status = 'working';
    await this.store.upsertRun(run);
    await this.store.updateStepState(id, step);
    let result: 'done' | 'pending' | { error: string };
    try {
      if (def.kind === 'access-check') {
        const access = customer.aws_account_id
          ? await this.aws.verifyCustomerAccess(
              customer.aws_account_id,
              customer.external_id,
              this.config.providerRegion,
            )
          : null;
        result = access?.ok
          ? 'done'
          : { error: 'AWS could not verify the office role. Check your account and stack.' };
      } else if (def.kind === 'provision') {
        result = await this.provision(customer, run, workflow, startIndex, step);
      } else if (def.kind === 'script') {
        result = await this.checkStep(customer, run, step, def.script!);
      } else if (def.kind === 'desktop') {
        result =
          (await this.store.getOffice(id))?.state === 'ready'
            ? 'done'
            : { error: 'The desktop is not ready.' };
      } else result = 'done';
    } catch (err) {
      if (err instanceof OrchProblemError) throw err;
      result = { error: 'The cloud service could not complete this step.' };
    }
    if (result === 'pending') return coordinateWake ? receipt('pending') : this.advance(customer, run, workflow, startIndex, 60);
    const state = await this.store.progress(id);
    delete state.check;
    if (result !== 'done') {
      const then = def.if_it_fails;
      step.attempts++;
      step.failure = safeFailure(result.error);
      step.finished_at = new Date().toISOString();
      step.status = 'failed';
      await this.store.updateStepState(id, step);
      await this.appendAttempt(id, step);
      await this.events.emit({
        name: 'step.failed',
        outcome: 'failed',
        template_guid: run.workflow_guid,
        instance_guid: id,
        actor_guid: null,
        trace_id: null,
        data: { step: def.id, attempt: step.attempts, then },
      });
      if (coordinateWake) {
        await this.store.saveProgress(id, state);
        return receipt('failed', step.attempts - (state.retryBaseline?.[step.id] ?? 0));
      }
      if (then === 'retry' && step.attempts - (state.retryBaseline?.[step.id] ?? 0) <= def.retries) {
        await this.store.saveProgress(id, state);
        return this.advance(customer, run, workflow, startIndex);
      }
      delete state.approved;
      await this.store.saveProgress(id, state);
      if (then === 'ask-again') {
        const prior = workflow.steps.slice(0, startIndex).findLastIndex((s) => s.kind === 'form');
        if (prior >= 0) {
          const previous = (await this.store.getStepStates(id)).find(
            (s) => s.id === workflow.steps[prior]!.id,
          )!;
          previous.status = 'pending';
          previous.finished_at = null;
          previous.failure = step.failure;
          await this.store.updateStepState(id, previous);
          return this.advance(customer, run, workflow, prior);
        }
      }
      run.status = 'failed';
      await this.store.upsertRun(run);
      return;
    }
    delete state.approved;
    await this.store.saveProgress(id, state);
    await this.finishStep(run, step);
    if (coordinateWake) return receipt('done');
    await this.advance(customer, run, workflow, startIndex + 1);
  }

  // Windmill chooses the transition using the pinned template and the work receipt.
  // Validate independently at the persistence boundary before changing the run.
  private async commitWorkflowTransition(
    customer: StoredCustomer, run: StoredRun, wf: WorkflowTemplate,
    idx: number, receipt: StepTransitionReceipt, action: string,
  ) {
    const id = customer.customer_guid;
    const def = wf.steps[idx]!;
    const prior = wf.steps.slice(0, idx).findLastIndex(s => s.kind === 'form');
    const expected = receipt.outcome === 'done' ? 'next'
      : receipt.outcome === 'pending' ? 'poll'
      : receipt.outcome === 'approved' ? 'execute'
      : def.if_it_fails === 'retry' && receipt.failures <= def.retries ? 'retry'
      : def.if_it_fails === 'ask-again' && prior >= 0 ? 'ask-again' : 'stop';
    if (action !== expected)
      throw new OrchProblemError('invalid-request', 400, 'The workflow transition disagrees with the recorded outcome.');
    const state = await this.store.progress(id);
    delete state.transition;
    delete state.wake;
    if (action === 'ask-again' || action === 'stop') delete state.approved;
    await this.store.saveProgress(id, state);
    if (action === 'stop') {
      run.status = 'failed';
      run.updated_at = new Date().toISOString();
      await this.store.upsertRun(run);
    } else if (action === 'ask-again') {
      const steps = await this.store.getStepStates(id);
      const previous = steps.find(s => s.id === wf.steps[prior]!.id)!;
      previous.status = 'pending';
      previous.finished_at = null;
      previous.failure = steps.find(s => s.id === def.id)?.failure ?? null;
      await this.store.updateStepState(id, previous);
      await this.advance(customer, run, wf, prior);
    } else await this.advance(customer, run, wf, action === 'next' ? idx + 1 : idx, action === 'poll' ? 60 : 0);
  }

  private async appendAttempt(id: string, step: StepResult) {
    await this.store.appendStepAttempt({
      customer_guid: id,
      step_id: step.id,
      attempt_number: step.attempts,
      status: step.status === 'done' ? 'done' : 'failed',
      reports: step.reports,
      failure: step.failure,
      recorded_at: step.finished_at!,
    });
  }

  private async finishStep(run: StoredRun, step: StepResult) {
    step.status = 'done';
    step.attempts++;
    step.failure = null;
    step.finished_at = new Date().toISOString();
    await this.store.updateStepState(run.customer_guid, step);
    await this.appendAttempt(run.customer_guid, step);
    await this.events.emit({
      name: 'step.done',
      outcome: 'ok',
      template_guid: run.workflow_guid,
      instance_guid: run.customer_guid,
      actor_guid: step.kind === 'form' ? run.customer_guid : null,
      trace_id: null,
      data: { step: step.id, kind: step.kind, ms: Math.max(0, Date.now() - Date.parse(step.started_at!)) },
    });
  }

  private async provision(
    customer: StoredCustomer,
    run: StoredRun,
    workflow: WorkflowTemplate,
    index: number,
    step: StepResult,
  ): Promise<'done' | 'pending' | { error: string }> {
    const id = customer.customer_guid;
    const state = await this.store.progress(id);
    const choice = workflow.steps
      .slice(0, index)
      .reverse()
      .find((s) => s.form && run.pinned_forms[s.form] && isOfficeChoiceForm(run.pinned_forms[s.form]!));
    const answers = choice ? await this.store.getFormAnswers(id, choice.id) : null;
    const size = answers?.size as OfficeSize;
    const region = answers?.region as OfficeRegion;
    if (
      !customer.aws_account_id ||
      !['low', 'medium', 'high'].includes(size) ||
      !['ap-south-1', 'us-east-1', 'eu-west-1'].includes(region)
    )
      return { error: 'Select a valid size and Region and verify access first.' };
    const office = await this.store.getOffice(id);
    const target = office?.region ?? region;
    if (office?.region && office.state !== 'none' && office.state !== 'removed' &&
        (target !== region || office.size !== size))
      return { error: 'The previous machine must be removed before changing its size or Region.' };
    const access = await this.aws.verifyCustomerAccess(customer.aws_account_id, customer.external_id, target);
    if (!access.ok) return { error: 'The customer access role is unavailable.' };
    const creds = access.credentials;
    const stack = 'lotus-office';
    const desktop = 'office-' + id + '.' + this.config.route53Domain;
    let info = await this.aws.describeOfficeStack(creds, target, office?.stack_id ?? stack);
    if (info.exists && office?.stack_id && info.stackId && office.stack_id !== info.stackId) return {error:'Office stack identity changed.'};
    if (info.exists && info.owner !== undefined && info.owner !== id)
      return { error: 'This stack belongs to another office.' };
    if (
      info.exists &&
      (!office || office.state === 'none' || office.state === 'removed') &&
      info.owner !== id
    )
      return { error: 'An office stack already exists. No changes were made.' };
    const reset = async (reason: string) => {
      state.cleanup = safeFailure(reason);
      state.deletion ??= Date.now();
      if (info.exists && Date.now() - state.deletion > 90*60000) {
        return {error: 'AWS has not confirmed deletion. Restore access and remove the old machine before retrying.'};
      }
      await this.store.saveProgress(id, state);
      if (info.exists && !info.status?.startsWith('DELETE_'))
        await this.aws.deleteOfficeStack(creds, target, info.stackId ?? stack);
      if (info.exists && !this.windmill.inline) return 'pending' as const;
      if (info.exists && (await this.aws.describeOfficeStack(creds, target, stack)).exists)
        return 'pending' as const;
      if (office?.public_ip && office.desktop_name)
        await this.aws.deleteDesktopDnsRecord(office.desktop_name, office.public_ip);
      const current = await this.store.getOffice(id);
      if (current) {
        if (!office?.public_ip && current.public_ip && current.desktop_name)
          await this.aws.deleteDesktopDnsRecord(current.desktop_name, current.public_ip);
        await this.store.upsertOffice({
          ...current,
          state: 'none',
          size: null,
          region: null,
          stack_name: null,
          stack_id: null,
          desktop_name: null,
          instance_id: null,
          public_ip: null,
          installed: null,
          made_at: null,
          certificate_until: null,
          disk_gb: null,
          failure: safeFailure(reason),
        });
      }
      delete state.cleanup;
      delete state.deletion;
      delete state.stackStarted;
      delete state.installer;
      await this.store.saveProgress(id, state);
      return { error: reason };
    };
    if (info.status === 'DELETE_FAILED')
      return { error: 'AWS could not remove a failed stack. Check its events.' };
    if (state.cleanup) return reset(state.cleanup);
    if (office?.installed && office.state === 'ready' && info.machineId === office.instance_id) return 'done';
    if (!state.stackStarted) {
      state.stackStarted = Date.now();
      await this.store.saveProgress(id, state);
      await this.store.upsertOffice({
        customer_guid: id,
        state: 'making',
        size,
        region,
        disk_gb: 100,
        stack_name: stack,
        stack_id: info.stackId ?? null,
        instance_id: null,
        public_ip: null,
        desktop_name: desktop,
        certificate_until: null,
        made_at: null,
        installed: null,
        last_opened_at: null,
        failure: null,
      });
      {
        const generation = hashToken([id, step.id, step.attempts, target, size].join(':')).slice(0,48);
        const create = async () => {
          if (!info.exists) await this.aws.createOfficeStack(creds,target,stack,this.config.cloudOfficeCfnUrl,size,id,generation);
          return true;
        };
        try {
          await this.effect('stack:' + generation, create, async () => {
            const observed = await this.aws.describeOfficeStack(creds,target,stack);
            if (observed.exists) return observed.owner === id ? true : null;
            // CloudFormation's unique request token makes retrying the SAME generation safe.
            await this.aws.createOfficeStack(creds,target,stack,this.config.cloudOfficeCfnUrl,size,id,generation);
            return true;
          },id);
        } catch (err) {
          if (err instanceof Error && err.name === 'AlreadyExistsException') {
            delete state.stackStarted;
            await this.store.saveProgress(id, state);
            if (office) await this.store.upsertOffice(office);
            return { error: 'An office stack already exists.' };
          }
          if (((err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode ?? 500) >= 500)
            throw new OrchProblemError('part-not-answering', 503, 'AWS could not confirm creation.');
          return reset(safeFailure(err instanceof Error ? err.message : 'AWS refused to create the office.'));
        }
        if (!this.windmill.inline) return 'pending';
        info = await this.aws.describeOfficeStack(creds, target, stack);
      }
    }
    if (info.exists && info.stackId) {
      const existing = await this.store.getOffice(id);
      if (existing && !existing.stack_id) await this.store.upsertOffice({...existing,stack_id:info.stackId});
    }
    if (info.status?.includes('FAILED') || info.status?.includes('ROLLBACK'))
      return reset(info.statusReason ?? 'AWS could not create the office.');
    if (Date.now() - state.stackStarted > 90 * 60000) return reset('Office setup exceeded its deadline.');
    if (info.status !== 'CREATE_COMPLETE' || !info.machineId || !info.machineAddress) return 'pending';
    const machine = info.machineId;
    const current = (await this.store.getOffice(id))!;
    if (current.instance_id && current.instance_id !== machine)
      return { error: 'The office machine changed unexpectedly.' };
    if (current.public_ip !== info.machineAddress) {
      await this.aws.upsertDesktopDnsRecord(desktop, info.machineAddress);
      current.public_ip = info.machineAddress;
    }
    current.instance_id = machine;
    if (info.stackId) current.stack_id = info.stackId;
    current.state = 'installing';
    current.made_at = info.createdAt ?? current.made_at ?? new Date().toISOString();
    await this.store.upsertOffice(current);
    if (!state.installer && !(await this.aws.isSsmInstanceOnline(creds, target, machine))) return 'pending';
    const scriptId = workflow.steps[index]!.script!;
    const script = run.pinned_scripts[scriptId]!;
    if (!state.installer) {
      state.installer = await this.sendScript(script, id, current, creds, 'install:' + step.id);
      await this.store.saveProgress(id, state);
      if (!this.windmill.inline) return 'pending';
    }
    const result = await this.observe(script, current, creds, state.installer);
    if (!result) return 'pending';
    if (!result.ok) return reset('Office installation failed. A fresh machine is required.');
    const fields = result.values;
    const version = state.versions?.[scriptId];
    if (
      !version ||
      !fields.ubuntu ||
      !fields.dcv ||
      !fields.chrome ||
      !fields.helper ||
      !fields.installed_at ||
      !fields.certificate_until ||
      !/^\d{4}-\d{2}-\d{2}$/.test(fields.certificate_until) ||
      !Number.isFinite(Date.parse(fields.installed_at)) ||
      (scriptId === 'install-office' && !fields.dcv.startsWith('2026.0.25174'))
    )
      return reset('Installer returned an incomplete or unexpected version report.');
    current.installed = {
      script: { id: scriptId, version },
      ubuntu: fields.ubuntu,
      dcv: fields.dcv,
      chrome: fields.chrome,
      helper: fields.helper,
      installed_at: fields.installed_at,
    };
    current.certificate_until = fields.certificate_until;
    current.state = 'ready';
    current.failure = null;
    await this.store.upsertOffice(current);
    step.reports = fields;
    return 'done';
  }

  private machineProof(id: string, instance: string) {
    return this.config.dcvTokenSecret ? createHmac('sha256',this.config.dcvTokenSecret).update(id+':'+instance).digest('hex') : null;
  }
  private async sendScript(
    script: ScriptTemplate,
    id: string,
    office: StoredOffice,
    creds: AssumedRoleCredentials,
    operation: string,
  ) {
    const rendered = renderScriptCommands(script.commands, script.uses, {
      desktop_name: office.desktop_name!,
      page_address: this.config.uiUrl,
      verifier_address: this.config.endpointUrl + '/office/orch/desktop-tokens?customer=' + id + (this.machineProof(id,office.instance_id!) ? '&proof=' + this.machineProof(id,office.instance_id!) : ''),
    });
    const key = [id, office.instance_id, script.id, operation].join(':');
    const correlation = 'orch-' + hashToken(key).slice(0,48);
    const send = async () => {
      const commandId = await this.aws.sendSsmShellScript(
      creds,
      office.region!,
      office.instance_id!,
      script.runs === 'first' ? guardInstaller(rendered) : rendered,
      script.timeout_minutes * 60, correlation,
      );
      return { id: commandId, deadline: Date.now() + 2 * script.timeout_minutes * 60000 };
    };
    return this.effect('ssm:' + key, send, async startedAt => {
      const found = await this.aws.findSsmCommand?.(creds,office.region!,office.instance_id!,correlation,startedAt);
      return found ? {id:found,deadline:Date.now()+script.timeout_minutes*60000} : null;
    },id);
  }

  private async observe(
    script: ScriptTemplate,
    office: StoredOffice,
    creds: AssumedRoleCredentials,
    cmd: CommandProgress,
  ) {
    const res = await this.aws.getSsmCommandResult(creds, office.region!, cmd.id, office.instance_id!).catch(() => {
      throw new OrchProblemError('part-not-answering',503,'AWS could not confirm the running command. It will be checked again.');
    });
    // Never dispatch a replacement while AWS still reports the old command as running.
    // Delivery and execution can each consume the configured timeout.
    if (res.status === 'InProgress') {
      if (Date.now() >= cmd.deadline) await this.aws.cancelSsmCommand?.(creds, office.region!, cmd.id, office.instance_id!).catch(() => undefined);
      return null;
    }
    const values = parseNameValueLines(res.stdout, script.reports);
    for (const [key, value] of Object.entries(values)) {
      if (safeFailure(value) !== value || detectEmbeddedSecret(value) || /(?:password|api[_-]?key|token)\s*[:=]/i.test(value))
        delete values[key];
    }
    const ok =
      res.status === 'Success' &&
      validScriptOutput(res.stdout, script.reports, values);
    return { ok, values };
  }

  private async checkStep(
    customer: StoredCustomer,
    run: StoredRun,
    step: StepResult,
    scriptId: string,
  ): Promise<'done' | 'pending' | { error: string }> {
    const id = customer.customer_guid;
    const office = await this.store.getOffice(id);
    if (!office?.instance_id || !office.region || !customer.aws_account_id)
      return { error: 'The office is unavailable.' };
    const access = await this.aws.verifyCustomerAccess(
      customer.aws_account_id,
      customer.external_id,
      office.region,
    );
    if (!access.ok) return { error: 'AWS access is unavailable.' };
    const state = await this.store.progress(id);
    const script = run.pinned_scripts[scriptId]!;
    if (!state.check) {
      state.check = await this.sendScript(script, id, office, access.credentials, 'step:' + step.id + ':' + step.attempts);
      await this.store.saveProgress(id, state);
      if (!this.windmill.inline) return 'pending';
    }
    const result = await this.observe(script, office, access.credentials, state.check);
    if (!result) return 'pending';
    step.reports = result.values;
    if (
      !result.ok ||
      (scriptId === 'check-office' &&
        ['desktop_running', 'session_running', 'helper_running'].some((k) => result.values[k] !== 'yes'))
    )
      return { error: 'The office check failed. Verify machine and desktop availability.' };
    return 'done';
  }
  async getCustomer(caller: AuthenticatedCaller, customerGuid: string): Promise<CustomerRecord> {
    const customer = await this.resolveAccessibleCustomer(caller, customerGuid);
    const [run, office] = await Promise.all([
      this.store.getRun(customer.customer_guid),
      this.store.getOffice(customer.customer_guid),
    ]);
    return buildCustomerRecord(customer, run, office);
  }

  async getRun(caller: AuthenticatedCaller, customerGuid: string): Promise<RunRecord> {
    const customer = await this.resolveAccessibleCustomer(caller, customerGuid);
    let run = await this.store.getRun(customer.customer_guid);
    if (!run) throw new OrchProblemError('not-found', 404, 'No run exists for this customer yet.');
    const steps = await this.store.getStepStates(customer.customer_guid);
    let waitingFor: RunRecord['waiting_for'] = null;

    if (run.status === 'waiting' && run.current_step_id && run.waiting_wants) {
      const wfRec = await this.store.getTemplateByGuid(run.workflow_guid);
      const wf = wfRec?.template as unknown as WorkflowTemplate | undefined;
      const stepDef = wf?.steps.find((s) => s.id === run.current_step_id);
      if (stepDef) {
        const form =
          run.waiting_wants === 'form' && stepDef.form ? (run.pinned_forms[stepDef.form] ?? null) : null;
        let accessGrantAddress: string | null = null;
        if (form?.button?.opens === 'access-grant') {
          const url = new URL(
            `https://${this.config.providerRegion}.console.aws.amazon.com/cloudformation/home`,
          );
          url.searchParams.set('region', this.config.providerRegion);
          // AWS documents this review route for a prefilled quick-create stack.
          url.hash = `/stacks/create/review?templateURL=${encodeURIComponent(
            this.config.customerAccessCfnUrl,
          )}&stackName=lotus-office-access&param_TrustedAccount=${encodeURIComponent(
            this.config.providerAccountId,
          )}&param_TrustedRole=${encodeURIComponent(
            this.config.serviceRoleName,
          )}&param_ExternalId=${encodeURIComponent(customer.external_id)}`;
          accessGrantAddress = url.toString();
        }
        waitingFor = {
          step: stepDef.id,
          wants: run.waiting_wants,
          says: stepDef.says,
          form,
          access_grant_address: accessGrantAddress,
        };
      }
    }

    return {
      customer_guid: customer.customer_guid,
      status: run.status,
      workflow: { id: run.workflow_id, version: run.workflow_version },
      waiting_for: waitingFor,
      steps: await this.presentSteps(run, steps),
    };
  }

  private async presentSteps(run: StoredRun, steps: StepResult[]) {
    const wf = (await this.store.getTemplateByGuid(run.workflow_guid))!
      .template as unknown as WorkflowTemplate;
    return steps.map((s, i) => {
      const def = wf.steps[i];
      if (!def || s.status === 'pending') return s;
      const words = def.says.match(/[\s\S]{1,200}/gu) ?? [];
      if (def.kind !== 'say') return s;
      return {
        ...s,
        reports: { ...s.reports, ...Object.fromEntries(words.map((v, j) => ['says_' + j, v])) },
      };
    });
  }

  async answerStep(
    caller: AuthenticatedCaller,
    customerGuid: string,
    idempotencyKey: string | undefined,
    req: AnswerRequest,
  ): Promise<{ status: number; body: RunRecord }> {
    this.requireOwnerOnly(caller);
    const customer = await this.resolveAccessibleCustomer(caller, customerGuid);
    return this.withIdempotency(
      caller,
      'answer_step',
      idempotencyKey,
      { customerGuid, req },
      200,
      async () => {
        const run = await this.store.getRun(customer.customer_guid);
        if (
          customer.status !== 'onboarding' ||
          !run ||
          run.status !== 'waiting' ||
          run.current_step_id !== req.step ||
          !run.waiting_wants
        ) {
          throw new OrchProblemError('not-waiting', 409, 'The run is not waiting at that step.');
        }

        const wfRec = await this.store.getTemplateByGuid(run.workflow_guid);
        if (!wfRec) {
          throw new OrchProblemError('internal', 500, 'Pinned workflow template is missing.');
        }
        const workflow = wfRec.template as unknown as WorkflowTemplate;
        const stepIndex = workflow.steps.findIndex((s) => s.id === req.step);
        const stepDef = workflow.steps[stepIndex];
        if (!stepDef || stepIndex < 0) {
          throw new OrchProblemError('not-waiting', 409, 'The waiting step was not found in the workflow.');
        }

        const now = new Date().toISOString();
        const steps = await this.store.getStepStates(customer.customer_guid);
        const stepState = steps.find((s) => s.id === req.step)!;

        if (!run.windmill_resume_url)
          throw new OrchProblemError('part-not-answering', 503, 'The workflow is not ready to resume.');
        const state = await this.store.progress(customerGuid);
        if (run.waiting_wants === 'form') {
          const form = stepDef.form && run.pinned_forms[stepDef.form];
          if (!form || req.yes !== null)
            throw new OrchProblemError('answer-refused', 422, 'Please submit only the requested answers.');
          const check = validateFormAnswers(form, req.answers);
          if (!check.valid) throw new OrchProblemError('answer-refused', 422, check.reason);
          const answers = Object.fromEntries(
            Object.entries(req.answers!).map(([k, v]) => [k, typeof v === 'string' ? v.trim() : v]),
          );
          await this.store.saveFormAnswers(customerGuid, stepDef.id, answers, now);
          if (isAccessGrantForm(form) && typeof answers.account === 'string' && /^\d{12}$/.test(answers.account)) {
            customer.aws_account_id = answers.account;
            customer.updated_at = now;
            await this.store.updateCustomer(customer);
          }
          delete state.approved;
          await this.finishStep(run, stepState);
        } else {
          if (req.answers !== null)
            throw new OrchProblemError('answer-refused', 422, 'Please confirm this step separately.');
          if (req.yes !== true) return this.getRun(caller, customerGuid);
          state.approved = stepDef.id;
        }
        const url = run.windmill_resume_url;
        run.status = 'working';
        run.waiting_wants = null;
        run.windmill_resume_url = null;
        run.updated_at = now;
        state.wakeAt = Date.now();
        await this.store.saveProgress(customerGuid, state);
        await this.store.upsertRun(run);
        try {
          if (this.store.queueWindmill && !this.windmill.inline && state.wake)
            await this.store.queueWindmill({type:'resume',customer:customerGuid,wake:state.wake,url,step:stepDef.id});
          else await this.windmill.resumeWorkflow(url, { step: stepDef.id, answered: true });
        } catch {
          throw new OrchProblemError(
            'part-not-answering',
            503,
            'Windmill did not confirm resumption. Please retry.',
          );
        }
        if (this.windmill.inline)
          await this.advance(
            customer,
            run,
            workflow,
            stepState.status === 'done' ? stepIndex + 1 : stepIndex,
          );
        return this.getRun(caller, customerGuid);
      },
    );
  }

  async continueRun(
    caller: AuthenticatedCaller,
    customerGuid: string,
    idempotencyKey: string | undefined,
  ): Promise<{ status: number; body: RunRecord }> {
    const customer = await this.resolveAccessibleCustomer(caller, customerGuid);
    return this.withIdempotency(caller, 'continue_run', idempotencyKey, { customerGuid }, 202, async () => {
      const run = await this.store.getRun(customer.customer_guid);
      if (customer.status !== 'onboarding' || !run || run.status !== 'failed' || !run.current_step_id) {
        return this.getRun(caller, customer.customer_guid);
      }

      const wfRec = await this.store.getTemplateByGuid(run.workflow_guid);
      if (!wfRec) {
        throw new OrchProblemError('internal', 500, 'Workflow template missing.');
      }
      const workflow = wfRec.template as unknown as WorkflowTemplate;
      const failedIdx = workflow.steps.findIndex((s) => s.id === run.current_step_id);
      if (failedIdx < 0) {
        return this.getRun(caller, customer.customer_guid);
      }

      const steps = await this.store.getStepStates(customer.customer_guid);
      const stepState = steps.find((s) => s.id === run.current_step_id);
      if (stepState) {
        const progress = await this.store.progress(customer.customer_guid);
        progress.retryBaseline = { ...progress.retryBaseline, [stepState.id]: stepState.attempts };
        await this.store.saveProgress(customer.customer_guid, progress);
        stepState.status = 'working';
        stepState.failure = null;
        await this.store.updateStepState(customer.customer_guid, stepState);
      }

      run.status = 'working';
      run.updated_at = new Date().toISOString();
      await this.store.upsertRun(run);

      await this.advance(customer, run, workflow, failedIdx);
      return this.getRun(caller, customerGuid);
    });
  }

  async recordStep(rawBody: string, signatureHex: string | undefined, report: StepReport,
    onOutcome?: (receipt: StepTransitionReceipt | null) => void): Promise<Received> {
    if (!this.auth.verifyWindmillSignature(rawBody, signatureHex)) {
      throw new OrchProblemError('signature-refused', 401, 'The step result signature is invalid.');
    }

    const customer = await this.store.getCustomerByGuid(report.customer_guid);
    const run = customer ? await this.store.getRun(report.customer_guid) : null;
    if (!customer || !run) {
      throw new OrchProblemError('invalid-request', 400, 'The signed callback does not identify a run.');
    }

    const id = customer.customer_guid;
    const state = await this.store.progress(id);
    const wf = (await this.store.getTemplateByGuid(run.workflow_guid))!
      .template as unknown as WorkflowTemplate;
    const purpose = report.reports.purpose;
    const key = purpose === 'job' ? 'jobWake' : purpose === 'removal' ? 'removalWake' : 'wake';
    if (!report.reports.wake || !['step', 'job', 'removal'].includes(purpose ?? ''))
      throw new OrchProblemError('invalid-request', 400, 'The workflow reference is missing.');
    if (report.reports.wake !== state[key]) {
      // Acknowledge a duplicate delivery without replaying a transition.
      if (purpose === 'step' && report.reports.coordinator === 'v2') onOutcome?.(null);
      return { received: true };
    }
    if (
      purpose === 'step' &&
      (run.current_step_id !== report.step || run.status !== 'working' || customer.status !== 'onboarding')
    )
      throw new OrchProblemError('invalid-request', 400, 'Unexpected workflow step.');
    const idx = wf.steps.findIndex((s) => s.id === report.step);
    const step = purpose === 'step' ? (await this.store.getStepStates(id))[idx] : undefined;
    const coordinated = purpose === 'step' && !this.windmill.inline && report.reports.coordinator === 'v2';
    if (purpose === 'step' && state.transition?.wake === report.reports.wake) {
      if (!coordinated || idx < 0) throw new OrchProblemError('invalid-request', 400, 'Invalid workflow coordinator.');
      if (report.reports.transition) {
        const expectedStatus = state.transition.outcome === 'failed' ? 'failed' : state.transition.outcome === 'done' ? 'done' : 'working';
        if (report.status !== expectedStatus)
          throw new OrchProblemError('invalid-request', 400, 'Unexpected workflow outcome status.');
        await this.commitWorkflowTransition(customer, run, wf, idx, state.transition, report.reports.transition);
      } else onOutcome?.(state.transition);
      return { received: true };
    }
    if (report.reports.transition)
      throw new OrchProblemError('invalid-request', 400, 'No matching work receipt.');
    let resumeUrl: string | undefined;
    if (purpose === 'step') {
      if (idx < 0 || !step) throw new OrchProblemError('invalid-request', 400, 'Unknown workflow step.');
      if (report.status === 'waiting') {
        resumeUrl = [0,1,2,3,4,5,6,7].map(i => report.reports['resume' + i] ?? '').join('');
        const def = wf.steps[idx]!;
        if (!resumeUrl || !report.reports.after || !this.windmill.inline &&
            def.kind !== 'form' && !(def.needs_yes && state.approved !== def.id))
          throw new OrchProblemError('invalid-request', 400, 'Missing or unexpected suspension reference.');
      }
      if (report.status === 'done' && step.status !== 'done' && state.approved !== report.step)
        throw new OrchProblemError('invalid-request', 400, 'The customer has not answered.');
    }
    delete state[key];
    if (resumeUrl) {
      run.windmill_resume_url = resumeUrl;
      state.wake = report.reports.after!;
    }
    await this.store.saveProgress(id, state);
    if (purpose === 'job') {
      const job = await this.store.getActiveOfficeJob(id);
      if (job) await this.processJob(customer, job);
    } else if (purpose === 'removal') {
      if (customer.status === 'leaving')
        await this.removeOffice({ sub: customer.cognito_sub!, role: 'customer', email: '' }, id, uuidv7(), { yes: true });
    } else if (report.status === 'failed') {
      step!.status = 'failed';
      step!.attempts++;
      step!.failure = 'Workflow execution did not complete. Continue setup to recover.';
      step!.finished_at = new Date().toISOString();
      run.status = 'failed';
      run.waiting_wants = null;
      run.windmill_resume_url = null;
      run.updated_at = step!.finished_at;
      await this.store.updateStepState(id, step!);
      await this.appendAttempt(id, step!);
      await this.store.upsertRun(run);
      await this.events.emit({
        name:'step.failed', outcome:'failed', template_guid:run.workflow_guid, instance_guid:id,
        actor_guid:null, trace_id:null, data:{step: report.step, attempt:step!.attempts, then:'stop'},
      });
    } else if (report.status === 'done') {
      if (coordinated) {
        state.transition = { wake: report.reports.wake, outcome: step!.status === 'done' ? 'done' : 'approved', failures: 0 };
        state.wake = report.reports.wake;
        state.wakeAt = Date.now();
        await this.store.saveProgress(id, state);
        onOutcome?.(state.transition);
      } else await this.advance(customer, run, wf, step!.status === 'done' ? idx + 1 : idx);
    } else {
      await this.driveAutomaticSteps(customer, run, wf, idx, coordinated && report.status === 'working' ? report.reports.wake : undefined);
      if (coordinated && report.status === 'working') {
        const receipt = (await this.store.progress(id)).transition;
        if (receipt) onOutcome?.(receipt);
      }
    }
    return { received: true };
  }

  private async officeIsLive(customer: StoredCustomer, office: StoredOffice): Promise<boolean> {
    if (!customer.aws_account_id || !office.region || !office.stack_name || !office.instance_id) return false;
    try {
      const fresh = await this.aws.inspectOfficeFresh(customer.aws_account_id, customer.external_id,
        office.region, office.stack_id ?? office.stack_name, office.instance_id, customer.customer_guid);
      return fresh.accessState === 'given' && fresh.machineState === 'ready';
    } catch { return false; }
  }

  async getDesktop(caller: AuthenticatedCaller, customerGuid: string): Promise<DesktopToken> {
    this.requireOwnerOnly(caller);
    const customer = await this.resolveAccessibleCustomer(caller, customerGuid);
    const office = await this.store.getOffice(customer.customer_guid);
    if (!office || office.state !== 'ready' || customer.status !== 'ready' || !office.desktop_name) {
      throw new OrchProblemError('office-not-ready', 409, 'This office is not ready to open.');
    }

    if (!(await this.officeIsLive(customer, office)))
      throw new OrchProblemError('office-not-ready', 409, 'AWS could not confirm that your desktop is running.');
    const nowMs = Date.now();
    const expiresAt = new Date(nowMs + 10 * 60 * 1000).toISOString();
    const token = randomBytes(48).toString('base64url');
    await this.store.saveDesktopToken({
      token_hash: hashToken(token),
      customer_guid: customer.customer_guid,
      desktop_name: office.desktop_name,
      instance_id: office.instance_id,
      expires_at: expiresAt,
      created_at: new Date(nowMs).toISOString(),
    });

    return {
      desktop_address: `https://${office.desktop_name}:8443`,
      session: 'office',
      token,
      expires_at: expiresAt,
    };
  }

  async verifyDesktopToken(question: DesktopTokenQuestion, expectedCustomerGuid?: string, proof?: string): Promise<string> {
    const stored = await this.store.getDesktopToken(hashToken(question.authenticationToken));
    const isExpired = stored ? Date.parse(stored.expires_at) <= Date.now() : true;

    const office = stored ? await this.store.getOffice(stored.customer_guid) : null;
    const owner = stored ? await this.store.getCustomerByGuid(stored.customer_guid) : null;
    const expectedProof = stored && office?.instance_id ? this.machineProof(stored.customer_guid,office.instance_id) : null;
    const machineAuthenticated = !this.config.dcvTokenSecret ||
      (!!proof && /^[a-f0-9]{64}$/.test(proof) && !!expectedProof && timingSafeEqual(Buffer.from(proof,'hex'),Buffer.from(expectedProof,'hex')));
    const valid =
      machineAuthenticated &&
      !!stored &&
      !isExpired &&
      question.sessionId === 'office' &&
      !!expectedCustomerGuid &&
      stored.customer_guid === expectedCustomerGuid &&
      office?.state === 'ready' &&
      owner?.status === 'ready' &&
      office.desktop_name === stored.desktop_name &&
      (stored.instance_id === office.instance_id || (!this.config.dcvTokenSecret && !stored.instance_id)) &&
      await this.officeIsLive(owner, office);
    await this.events.emit({
      name: 'desktop.opened',
      outcome: valid ? 'ok' : 'refused',
      template_guid: null,
      instance_guid: stored?.customer_guid ?? expectedCustomerGuid ?? null,
      actor_guid: stored?.customer_guid ?? null,
      trace_id: null,
      data: {},
    });

    if (!valid || !stored) {
      return '<auth result="no"><message>The token is not good.</message></auth>';
    }

    office.last_opened_at = new Date().toISOString();
    await this.store.upsertOffice(office);
    return '<auth result="yes"><username>owner</username></auth>';
  }

  async getOfficeReport(caller: AuthenticatedCaller, customerGuid: string): Promise<OfficeReport> {
    const customer = await this.resolveAccessibleCustomer(caller, customerGuid);
    if (customer.status === 'left') {
      const preserved = await this.store.getFinalReport(customer.customer_guid);
      if (preserved) {
        return {
          ...preserved,
          status: 'left',
          access: { state: 'gone', checked_at: customer.updated_at },
          machine: { ...preserved.machine, state: 'removed' },
        };
      }
    }

    const [run, steps, office, latestCheck] = await Promise.all([
      this.store.getRun(customer.customer_guid),
      this.store.getStepStates(customer.customer_guid),
      this.store.getOffice(customer.customer_guid),
      this.store.getLatestCheckJob(customer.customer_guid),
    ]);

    const freshAws =
      customer.aws_account_id && office?.region && office?.stack_name
        ? await this.aws.inspectOfficeFresh(
            customer.aws_account_id,
            customer.external_id,
            office.region,
            office.stack_id ?? office.stack_name,
            office.instance_id,
            customerGuid,
          )
        : null;

    if (!freshAws && customer.aws_account_id) {
      const access = await this.aws.verifyCustomerAccess(
        customer.aws_account_id,
        customer.external_id,
        this.config.providerRegion,
      );
      return buildOfficeReport({
        customer,
        run,
        steps,
        office,
        freshAws: null,
        latestCheck,
        registry: this.registry,
        accessVerified: access.ok,
        workflow: await this.getWorkflow(customer),
      });
    }
    return buildOfficeReport({
      customer,
      workflow: await this.getWorkflow(customer),
      run,
      steps,
      office,
      freshAws,
      latestCheck,
      registry: this.registry,
    });
  }

  private async getWorkflow(customer: StoredCustomer) {
    return (await this.store.getTemplateByGuid(customer.workflow_guid))!
      .template as unknown as WorkflowTemplate;
  }
  async startOfficeJob(
    caller: AuthenticatedCaller,
    customerGuid: string,
    idempotencyKey: string | undefined,
    req: OfficeJobRequest,
  ): Promise<{ status: number; body: OfficeJob }> {
    this.requireOperator(caller);
    const customer = await this.resolveAccessibleCustomer(caller, customerGuid);
    return this.withIdempotency(
      caller,
      'start_office_job',
      idempotencyKey,
      { customerGuid, req },
      202,
      async () => {
        if (this.running.has(customerGuid))
          throw new OrchProblemError('job-running', 409, 'Another job is starting.');
        this.running.add(customerGuid);
        try {
          if (customer.status !== 'ready')
            throw new OrchProblemError('office-not-ready', 409, 'The office is not ready for a job.');
          const office = await this.store.getOffice(customer.customer_guid);
          if (!office || office.state !== 'ready' || !office.instance_id || !office.region) {
            throw new OrchProblemError(
              'office-not-ready',
              409,
              'The office is not ready for maintenance jobs.',
            );
          }

          if (await this.store.hasUnresolvedEffect?.(customerGuid))
            throw new OrchProblemError('job-running',409,'An earlier cloud operation has not been reconciled.');
          const active = await this.store.getActiveOfficeJob(customer.customer_guid);
          if (active) {
            throw new OrchProblemError('job-running', 409, 'Another job of this office is still working.');
          }

          const scriptId = req.job === 'update' ? 'update-office' : 'check-office';
          const scriptRec = await this.store.getLatestTemplate('script', scriptId);
          if (!scriptRec) {
            throw new OrchProblemError(
              'template-not-found',
              422,
              `Script Template "${scriptId}" is not registered.`,
            );
          }
          const script = scriptRec.template as unknown as ScriptTemplate;
          if (script.runs !== 'on-request')
            throw new OrchProblemError('file-fails-schema', 422, 'Maintenance requires an on-request script.');

          const startMs = Date.now();
          const job: OfficeJob = {
            job_guid: uuidv7(startMs),
            customer_guid: customer.customer_guid,
            job: req.job,
            status: 'working',
            script: { id: scriptRec.id, version: scriptRec.version },
            started_at: new Date(startMs).toISOString(),
            finished_at: null,
            reports: {},
            failure: null,
          };
          await this.store.createOfficeJob(job);

          const state = await this.store.progress(customerGuid);
          state.job = { guid: job.job_guid };
          await this.store.saveProgress(customerGuid, state);
          if (!this.windmill.inline && this.store.queueWindmill) {
            await this.enqueueCare(customer,'job');
            return job;
          }
          return await this.processJob(customer, job);
        } finally {
          this.running.delete(customerGuid);
        }
      },
    );
  }

  // A separate read-only probe confirms the new boot and exact certificate date, without changing supplied script output.
  // Read-only probes may be repeated, but only within a bounded observation window.
  private async machineFacts(office: StoredOffice, creds: AssumedRoleCredentials, task: NonNullable<import('../store/types.js').ExecutionState['job']>, verifyServed = false) {
    task.factsDeadline ??= Date.now() + 5 * 60000;
    if (Date.now() >= task.factsDeadline || (task.factsFailures ?? 0) >= 3)
      throw new Error('Machine inspection could not be confirmed within its retry budget.');
    const retry = () => { delete task.facts; task.factsFailures = (task.factsFailures ?? 0) + 1; return null; };
    if (!task.facts) {
      const script = "set -euo pipefail\n" + (verifyServed ? "FILE=$(openssl x509 -in /etc/dcv/dcv.pem -noout -fingerprint -sha256)\nSERVED=$(timeout 8 openssl s_client -connect 127.0.0.1:8443 </dev/null 2>/dev/null | openssl x509 -noout -fingerprint -sha256)\ntest \"$FILE\" = \"$SERVED\"\n" : "") + "echo boot_id=$(cat /proc/sys/kernel/random/boot_id)\n" +
        "echo certificate_until=$(date -u -d \"$(openssl x509 -enddate -noout -in /etc/dcv/dcv.pem | cut -d= -f2)\" +%Y-%m-%d)\necho status=done";
      try {
        const id = await this.aws.sendSsmShellScript(creds,office.region!,office.instance_id!,script,30);
        task.facts = {id,deadline:Date.now()+120000};
      } catch { return retry(); }
      return null;
    }
    let result;
    try { result = await this.aws.getSsmCommandResult(creds,office.region!,task.facts.id,office.instance_id!); }
    catch { return Date.now() < task.facts.deadline ? null : retry(); }
    if (result.status === 'InProgress' && Date.now() < task.facts.deadline) return null;
    const values = parseNameValueLines(result.stdout,['boot_id','certificate_until','status']);
    if (result.status !== 'Success' || values.status !== 'done' || !/^[a-f0-9-]{36}$/i.test(values.boot_id ?? '') ||
        !/^\d{4}-\d{2}-\d{2}$/.test(values.certificate_until ?? '') ||
        !Number.isFinite(Date.parse(values.certificate_until!)) || new Date(values.certificate_until!).toISOString().slice(0,10) !== values.certificate_until)
      return retry();
    delete task.facts;
    delete task.factsFailures;
    delete task.factsDeadline;
    return {boot:values.boot_id!,certificateUntil:values.certificate_until!};
  }

  private async processJob(customer: StoredCustomer, job: OfficeJob) {
    const id = customer.customer_guid;
    const state = await this.store.progress(id);
    const task = state.job;
    const office = await this.store.getOffice(id);
    const record = (await this.store.listTemplates()).find(
      (t) => t.kind === 'script' && t.id === job.script?.id && t.version === job.script?.version,
    );
    try {
      if (
        !task ||
        task.guid !== job.job_guid ||
        !record ||
        !office?.region ||
        !office.instance_id ||
        !customer.aws_account_id
      )
        throw new Error('Missing office job state.');
      const script = record.template as unknown as ScriptTemplate;
      const access = await this.aws.verifyCustomerAccess(
        customer.aws_account_id,
        customer.external_id,
        office.region,
      );
      if (!access.ok) {
        if (task.command || task.rebooted || await this.store.hasUnresolvedEffect?.(id)) {
          await this.enqueueCare(customer,'job');
          return job;
        }
        job.failure = 'AWS access to this office is no longer available.';
        job.status = 'failed';
      } else {
        if (job.job === 'restart') {
          if (this.aws.supportsMachineFacts && !task.bootBefore) {
            const facts = await this.machineFacts(office,access.credentials,task);
            if (facts) task.bootBefore = facts.boot;
            await this.store.saveProgress(id,state);
            await this.enqueueCare(customer,'job');
            return job;
          }
          if (!task.rebooted) {
            const effectKey = 'reboot:' + job.job_guid;
            let confirmedBoot = false;
            if (this.aws.supportsMachineFacts && await this.store.hasPendingEffect?.(hashToken(effectKey))) {
              // Recover only from positive evidence of a different boot; do not send another reboot.
              const facts = await this.machineFacts(office,access.credentials,task);
              if (!facts || facts.boot === task.bootBefore) {
                if (Date.now()-Date.parse(job.started_at)>15*60000) throw new Error('Uncertain reboot requires operator reconciliation.');
                await this.store.saveProgress(id,state);
                await this.enqueueCare(customer,'job');
                return job;
              }
              confirmedBoot=true;
              task.bootVerified=true;
              office.certificate_until=facts.certificateUntil;
              await this.store.upsertOffice(office);
            }
            task.rebooted = await this.effect(effectKey, async () => {
              await this.aws.rebootEc2Instance(access.credentials, office.region!, office.instance_id!);
              return Date.now();
            }, async () => confirmedBoot ? Date.now() : null,id);
            await this.store.saveProgress(id, state);
            if (!this.windmill.inline) {
              await this.enqueueCare(customer, 'job');
              return job;
            }
          }
          if (!(await this.aws.isSsmInstanceOnline(access.credentials, office.region, office.instance_id))) {
            if (Date.now() - task.rebooted > 15 * 60000) throw new Error('Restart timed out.');
            await this.enqueueCare(customer, 'job');
            return job;
          }
          if (this.aws.supportsMachineFacts && !task.bootVerified) {
            if (Date.now()-task.rebooted! > 15*60000) throw new Error('Restart could not be verified.');
            const facts = await this.machineFacts(office,access.credentials,task);
            if (facts && facts.boot !== task.bootBefore) {
              task.bootVerified=true;
              office.certificate_until=facts.certificateUntil;
              await this.store.upsertOffice(office);
            }
            await this.store.saveProgress(id,state);
            await this.enqueueCare(customer,'job');
            return job;
          }
        }
        if (!task.command) {
          task.command = await this.sendScript(script, id, office, access.credentials, 'job:' + job.job_guid);
          await this.store.saveProgress(id, state);
          await this.store.updateOfficeJob({ ...job, ssm_command_id: task.command.id });
          if (!this.windmill.inline) {
            await this.enqueueCare(customer, 'job');
            return job;
          }
        }
        const result = await this.observe(script, office, access.credentials, task.command);
        if (!result) {
          await this.enqueueCare(customer, 'job');
          return job;
        }
        if (result.ok && this.aws.supportsMachineFacts && (job.job === 'check' || job.job === 'update')) {
          const facts=await this.machineFacts(office,access.credentials,task,job.job === 'update');
          if (!facts) {
            await this.store.saveProgress(id,state);
            await this.enqueueCare(customer,'job');
            return job;
          }
          office.certificate_until=facts.certificateUntil;
          await this.store.upsertOffice(office);
        }
        job.reports = result.values;
        job.status = result.ok ? 'done' : 'failed';
        if (
          job.job === 'restart' &&
          (job.reports.desktop_running !== 'yes' || job.reports.session_running !== 'yes' || job.reports.helper_running !== 'yes')
        )
          job.status = 'failed';
        job.failure = job.status === 'done' ? null : 'The machine did not complete the requested operation.';
      }
    } catch (err) {
      if (err instanceof OrchProblemError) throw err;
      job.status = 'failed';
      job.failure = 'AWS could not complete the maintenance job.';
    }
    job.finished_at = new Date().toISOString();
    await this.store.updateOfficeJob(job);
    delete state.job;
    await this.store.saveProgress(id, state);
    await this.events.emit({
      name: 'job.done',
      outcome: job.status === 'done' ? 'ok' : 'failed',
      template_guid: record?.template_guid ?? null,
      instance_guid: id,
      actor_guid: null,
      trace_id: null,
      data: { job: job.job, ms: Date.now() - Date.parse(job.started_at) },
    });
    return job;
  }

  async getOfficeJob(caller: AuthenticatedCaller, customerGuid: string, jobGuid: string): Promise<OfficeJob> {
    this.requireOperator(caller);
    await this.resolveAccessibleCustomer(caller, customerGuid);
    const job = await this.store.getOfficeJob(customerGuid, jobGuid);
    if (!job) {
      throw new OrchProblemError('not-found', 404, 'Office job not found.');
    }
    return job;
  }

  async removeOffice(
    caller: AuthenticatedCaller,
    customerGuid: string,
    idempotencyKey: string | undefined,
    req: { yes: boolean },
  ): Promise<{ status: number; body: Removal }> {
    this.requireOwnerOnly(caller);
    const customer = await this.resolveAccessibleCustomer(caller, customerGuid);
    if (req.yes !== true) {
      throw new OrchProblemError(
        'invalid-request',
        400,
        'Customer confirmation yes=true is required to leave.',
      );
    }

    return this.withIdempotency(
      caller,
      'remove_office',
      idempotencyKey,
      { customerGuid, req },
      202,
      async () => {
        const [run, activeJob, office] = await Promise.all([
          this.store.getRun(customer.customer_guid),
          this.store.getActiveOfficeJob(customer.customer_guid),
          this.store.getOffice(customer.customer_guid),
        ]);

        if (run?.status === 'working' || activeJob !== null || this.running.has(customerGuid)) {
          throw new OrchProblemError(
            'still-working',
            409,
            'A step or maintenance job is still working; please wait before removing your office.',
          );
        }

        if (await this.store.hasUnresolvedEffect?.(customerGuid))
          throw new OrchProblemError('still-working',409,'An earlier cloud operation is unresolved. Restore access and recover the operation first.');
        let steps = await this.store.getRemovalSteps(customer.customer_guid);
        const now = new Date().toISOString();
        if (steps.length === 0) {
          steps = REMOVAL_STEP_ORDER.map((id, idx) => ({
            customer_guid: customer.customer_guid,
            step_order: idx,
            id,
            status: 'pending',
            updated_at: now,
          }));
        }

        if (customer.status === 'left') {
          return {
            customer_guid: customer.customer_guid,
            status: 'left',
            steps: steps.map((s) => ({ id: s.id, status: s.status })),
            access_removal_address: null,
          };
        }

        customer.status = 'leaving';
        customer.updated_at = now;
        await this.store.updateCustomer(customer);

        const getStep = (id: RemovalStepId): StoredRemovalStep => steps.find((s) => s.id === id)!;

        // Step 1: last-report
        const lastReportStep = getStep('last-report');
        if (lastReportStep.status !== 'done') {
          // An unavailable inspection must not prevent the customer from removing resources.
          const snapshot = await this.getOfficeReport(caller, customer.customer_guid).catch(async () =>
            buildOfficeReport({
              customer, run, steps: await this.store.getStepStates(customerGuid), office,
              freshAws: null, latestCheck: await this.store.getLatestCheckJob(customerGuid),
              registry: this.registry, workflow: await this.getWorkflow(customer), accessVerified: false,
            })
          );

          await this.store.saveFinalReport(customer.customer_guid, snapshot, now);
          lastReportStep.status = 'done';
          lastReportStep.updated_at = now;
        }

        // Step 2: remove-machine
        const removeMachineStep = getStep('remove-machine');
        if (removeMachineStep.status !== 'done') {
          if (
            office &&
            office.region &&
            office.stack_name &&
            customer.aws_account_id &&
            office.state !== 'removed' &&
            office.state !== 'none'
          ) {
            const access = await this.aws.verifyCustomerAccess(
              customer.aws_account_id,
              customer.external_id,
              office.region,
            );
            if (!access.ok) {
              removeMachineStep.status = 'failed';
              removeMachineStep.updated_at = now;
              await this.store.upsertRemovalSteps(customer.customer_guid, steps);
              return {
                customer_guid:customerGuid,status:'leaving' as const,
                steps:steps.map(({id,status})=>({id,status})),access_removal_address:null,
              };
            }

            const progress = await this.store.progress(customerGuid);
            const describe = () =>
              this.aws.describeOfficeStack(access.credentials, office.region!, office.stack_id ?? office.stack_name!);
            let info = await describe();
            if (
              info.exists &&
              ((info.owner !== undefined && info.owner !== customerGuid) ||
                (info.machineId && office.instance_id && info.machineId !== office.instance_id))
            )
              throw new OrchProblemError(
                'still-working',
                409,
                'Office identity changed. Removal has stopped.',
              );
            if (info.exists && !progress.deletion && info.status !== 'DELETE_IN_PROGRESS') {
              await this.aws.deleteOfficeStack(access.credentials, office.region, info.stackId ?? office.stack_name);
              progress.deletion = Date.now();
              await this.store.saveProgress(customerGuid, progress);
              if (this.windmill.inline) info = await describe();
            }
            if (info.exists) {
              if (info.status === 'DELETE_FAILED' || (progress.deletion && Date.now() - progress.deletion > 90 * 60000)) {
                delete progress.deletion;
                await this.store.saveProgress(customerGuid, progress);
                removeMachineStep.status = 'failed';
              } else {
                removeMachineStep.status = 'working';
                if (!progress.removalWake) await this.enqueueCare(customer, 'removal');
              }
              await this.store.upsertRemovalSteps(customerGuid, steps);
              return {
                customer_guid: customerGuid,
                status: 'leaving' as const,
                steps: steps.map(({ id, status }) => ({ id, status })),
                access_removal_address: null,
              };
            }
            office.state = 'removed';
          }
          removeMachineStep.status = 'done';
          removeMachineStep.updated_at = now;
        }

        // Step 3: remove-name
        const removeNameStep = getStep('remove-name');
        if (removeNameStep.status !== 'done') {
          if (office?.desktop_name && office.public_ip) {
            await this.aws.deleteDesktopDnsRecord(office.desktop_name, office.public_ip);
          }
          if (office) await this.store.upsertOffice(office);
          removeNameStep.status = 'done';
          removeNameStep.updated_at = now;
        }

        // Step 4: remove-access (customer deletes lotus-office-access stack in AWS Console)
        const removeAccessStep = getStep('remove-access');
        let accessRemovalAddress: string | null = null;
        if (removeAccessStep.status !== 'done') {
          const region = this.config.providerRegion;
          const stillHasAccess = customer.aws_account_id
            ? (await this.aws.verifyCustomerAccess(customer.aws_account_id, customer.external_id, region)).ok
            : false;

          if (stillHasAccess) {
            removeAccessStep.status = 'waiting';
            removeAccessStep.updated_at = now;
            accessRemovalAddress = `https://${region}.console.aws.amazon.com/cloudformation/home?region=${region}#/stacks`;
            await this.store.upsertRemovalSteps(customer.customer_guid, steps);
            return {
              customer_guid: customer.customer_guid,
              status: 'leaving',
              steps: steps.map((s) => ({ id: s.id, status: s.status })),
              access_removal_address: accessRemovalAddress,
            };
          }

          removeAccessStep.status = 'done';
          removeAccessStep.updated_at = now;
        }

        // Step 5: finish
        const finishStep = getStep('finish');
        finishStep.status = 'done';
        finishStep.updated_at = now;
        await this.store.upsertRemovalSteps(customer.customer_guid, steps);

        customer.status = 'left';
        customer.updated_at = now;
        await this.store.updateCustomer(customer);

        await this.events.emit({
          name: 'office.removed',
          outcome: 'ok',
          template_guid: null,
          instance_guid: customer.customer_guid,
          actor_guid: customer.customer_guid,
          trace_id: null,
          data: {},
        });

        return {
          customer_guid: customer.customer_guid,
          status: 'left',
          steps: steps.map((s) => ({ id: s.id, status: s.status })),
          access_removal_address: null,
        };
      },
    );
  }

  // The worker only recovers stale *working* states, never an idle customer waiting for input.
  async recoverStalled(id: string) {
    const customer = await this.store.getCustomerByGuid(id);
    if (!customer) return;
    const state = await this.store.progress(id);
    const cutoff = Date.now() - 5*60000;
    const run = await this.store.getRun(id);
    if (customer.status === 'onboarding' && run?.status === 'working' &&
        (state.wakeAt ?? Date.parse(run.updated_at)) < cutoff) {
      const workflow = await this.getWorkflow(customer);
      const idx = workflow.steps.findIndex(s => s.id === run.current_step_id);
      const steps = await this.store.getStepStates(id);
      if (idx >= 0 && state.transition && state.transition.wake === state.wake) {
        // Re-dispatch the same receipt, not the primitive: Windmill retries the decision.
        const payload = { customer_guid:id, workflow, start_step_index:idx,
          orch_callback_url:this.config.endpointUrl + '/office/orch/step-results',
          wake:state.transition.wake, purpose:'step' as const, wait:false, delay:0 };
        if (this.store.queueWindmill) await this.store.queueWindmill({type:'start',payload});
        else await this.windmill.startWorkflow(payload);
        state.wakeAt=Date.now();
        await this.store.saveProgress(id,state);
      } else if (idx >= 0) await this.advance(customer,run,workflow,steps[idx]?.status === 'done' ? idx+1 : idx);
    }
    if (await this.store.getActiveOfficeJob(id) && (state.jobWakeAt ?? 0) < cutoff)
      await this.enqueueCare(customer,'job');
    if (customer.status === 'leaving' && (state.removalWakeAt ?? 0) < cutoff &&
        (await this.store.getRemovalSteps(id)).some(s => s.status === 'working'))
      await this.enqueueCare(customer,'removal');
  }

  async hasActiveOffices(): Promise<boolean> {
    const offices = await this.store.listOffices();
    return offices.some((o) => o.state !== 'none' && o.state !== 'removed');
  }
}
