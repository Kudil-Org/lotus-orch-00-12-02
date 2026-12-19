// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { createHash, randomBytes } from 'node:crypto';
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
  OrchProblemError,
  uuidv7,
  validateFormAnswers,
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

export class OrchService {
  constructor(
    private readonly config: OrchServiceConfig,
    private readonly store: OrchStore,
    private readonly registry: SchemaRegistry,
    private readonly auth: AuthVerifier,
    private readonly aws: AwsGateway,
    private readonly windmill: WindmillClient,
    private readonly events: EventSink,
  ) {}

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
    const reqHash = fingerprintJson(bodyForHash ?? null);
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

  async registerTemplate(
    caller: AuthenticatedCaller,
    req: RegisterTemplateRequest,
  ): Promise<TemplateRecord> {
    this.requireOperator(caller);
    const validated = await validateTemplateForRegistration(
      this.registry,
      req.kind,
      req.template,
      {
        hasTemplate: async (kind, id) => {
          const rec = await this.store.getLatestTemplate(kind, id);
          return rec ? (rec.template as unknown as FormTemplate | ScriptTemplate) : null;
        },
      },
    );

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

      let cognitoSub: string | null = null;
      try {
        const invited = await this.aws.inviteCustomerInCognito(
          req.email,
          req.name,
          this.config.uiUrl,
        );
        cognitoSub = invited.cognitoSub;
      } catch (err) {
        throw new OrchProblemError(
          'part-not-answering',
          503,
          'The sign-in service did not answer the invitation request.',
          err instanceof Error ? err.message : undefined,
        );
      }

      const now = new Date().toISOString();
      const customerGuid = uuidv7();
      const customer: StoredCustomer = {
        customer_guid: customerGuid,
        cognito_sub: cognitoSub,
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

    let customer = await this.store.getCustomerByCognitoSub(caller.sub);
    if (!customer && caller.email) {
      customer = await this.store.getCustomerByEmail(caller.email);
      if (customer) {
        customer.cognito_sub = caller.sub;
        customer.updated_at = new Date().toISOString();
        await this.store.updateCustomer(customer);
      }
    }
    if (!customer) {
      return { customers: [] };
    }

    // R-24.15: The customer's first call to list_customers starts their run.
    let run = await this.store.getRun(customer.customer_guid);
    if (!run) {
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

    for (const step of workflow.steps) {
      if (step.form && !pinnedForms[step.form]) {
        const f = await this.store.getLatestTemplate('form', step.form);
        if (f) pinnedForms[step.form] = f.template as unknown as FormTemplate;
      }
      if (step.script && !pinnedScripts[step.script]) {
        const s = await this.store.getLatestTemplate('script', step.script);
        if (s) pinnedScripts[step.script] = s.template as unknown as ScriptTemplate;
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

    // Advance automatic steps (like initial 'say') up to the first waiting/interactive point,
    // and dispatch to Windmill if configured.
    await this.advanceWorkflowFromIndex(customer, run, workflow, 0);
    const updatedRun = await this.store.getRun(customer.customer_guid);
    return updatedRun ?? run;
  }

  private async advanceWorkflowFromIndex(
    customer: StoredCustomer,
    run: StoredRun,
    workflow: WorkflowTemplate,
    startIndex: number,
  ): Promise<void> {
    try {
      const started = await this.windmill.startWorkflow({
        customer_guid: customer.customer_guid,
        workflow,
        start_step_index: startIndex,
        orch_callback_url: `${this.config.endpointUrl}/office/orch/step-results`,
      });
      run.windmill_job_id = started.jobId;
      run.updated_at = new Date().toISOString();
      await this.store.upsertRun(run);
    } catch {
      // If Windmill is deferred/unreachable during step start, still advance deterministic synchronous steps
      // up to the next waiting step or execute local step transitions without stalling `say`/`form`.
    }

    // Also evaluate immediate step readiness when Windmill runs synchronously or delegates state
    await this.driveAutomaticSteps(customer, run, workflow, startIndex);
  }

  private async driveAutomaticSteps(
    customer: StoredCustomer,
    run: StoredRun,
    workflow: WorkflowTemplate,
    startIndex: number,
  ): Promise<void> {
    for (let i = startIndex; i < workflow.steps.length; i++) {
      const stepDef = workflow.steps[i];
      if (!stepDef) break;

      const steps = await this.store.getStepStates(customer.customer_guid);
      const stepState = steps.find((s) => s.id === stepDef.id);
      if (!stepState) break;
      if (stepState.status === 'done') continue;

      const now = new Date().toISOString();
      if (stepDef.kind === 'say') {
        const startedAt = stepState.started_at ?? now;
        stepState.status = 'done';
        stepState.attempts += 1;
        stepState.started_at = startedAt;
        stepState.finished_at = now;
        stepState.failure = null;
        await this.store.updateStepState(customer.customer_guid, stepState);
        await this.store.appendStepAttempt({
          customer_guid: customer.customer_guid,
          step_id: stepDef.id,
          attempt_number: stepState.attempts,
          status: 'done',
          reports: {},
          failure: null,
          recorded_at: now,
        });
        await this.events.emit({
          name: 'step.done',
          outcome: 'ok',
          template_guid: run.workflow_guid,
          instance_guid: customer.customer_guid,
          actor_guid: null,
          trace_id: null,
          data: { step: stepDef.id, kind: stepDef.kind, ms: 1 },
        });
        continue;
      }

      if (stepDef.kind === 'form' || stepDef.needs_yes) {
        const wants: 'form' | 'yes' = stepDef.kind === 'form' ? 'form' : 'yes';
        stepState.status = 'waiting';
        stepState.started_at = stepState.started_at ?? now;
        stepState.failure = null;
        await this.store.updateStepState(customer.customer_guid, stepState);
        run.status = 'waiting';
        run.current_step_id = stepDef.id;
        run.waiting_wants = wants;
        run.updated_at = now;
        await this.store.upsertRun(run);
        await this.events.emit({
          name: 'step.waiting',
          outcome: 'ok',
          template_guid: run.workflow_guid,
          instance_guid: customer.customer_guid,
          actor_guid: null,
          trace_id: null,
          data: { step: stepDef.id, wants },
        });
        return;
      }

      if (stepDef.kind === 'access-check') {
        const ok = await this.executeAccessCheckStep(customer, run, workflow, i, stepState);
        if (!ok) return;
        continue;
      }

      if (stepDef.kind === 'provision') {
        // Needs customer yes first (handled above), then runs after answer_step(yes=true)
        return;
      }

      if (stepDef.kind === 'script') {
        const ok = await this.executeScriptStep(customer, run, workflow, i, stepState, stepDef.script!);
        if (!ok) return;
        continue;
      }

      if (stepDef.kind === 'desktop') {
        const office = await this.store.getOffice(customer.customer_guid);
        if (office && office.state === 'ready') {
          stepState.status = 'done';
          stepState.attempts += 1;
          stepState.started_at = stepState.started_at ?? now;
          stepState.finished_at = now;
          await this.store.updateStepState(customer.customer_guid, stepState);
          await this.events.emit({
            name: 'step.done',
            outcome: 'ok',
            template_guid: run.workflow_guid,
            instance_guid: customer.customer_guid,
            actor_guid: null,
            trace_id: null,
            data: { step: stepDef.id, kind: stepDef.kind, ms: 1 },
          });
          continue;
        }
        return;
      }
    }

    // All steps finished
    const finalSteps = await this.store.getStepStates(customer.customer_guid);
    if (finalSteps.every((s) => s.status === 'done')) {
      const doneAt = new Date().toISOString();
      run.status = 'finished';
      run.current_step_id = workflow.steps[workflow.steps.length - 1]?.id ?? null;
      run.waiting_wants = null;
      run.updated_at = doneAt;
      await this.store.upsertRun(run);
      customer.status = 'ready';
      customer.updated_at = doneAt;
      await this.store.updateCustomer(customer);
      await this.events.emit({
        name: 'run.finished',
        outcome: 'ok',
        template_guid: run.workflow_guid,
        instance_guid: customer.customer_guid,
        actor_guid: null,
        trace_id: null,
        data: { steps: finalSteps.length },
      });
    }
  }

  private async handleStepFailure(
    customer: StoredCustomer,
    run: StoredRun,
    workflow: WorkflowTemplate,
    stepIndex: number,
    stepState: StepResult,
    reason: string,
  ): Promise<boolean> {
    const stepDef = workflow.steps[stepIndex]!;
    const now = new Date().toISOString();
    stepState.attempts += 1;

    await this.events.emit({
      name: 'step.failed',
      outcome: 'failed',
      template_guid: run.workflow_guid,
      instance_guid: customer.customer_guid,
      actor_guid: null,
      trace_id: null,
      data: { step: stepDef.id, attempt: stepState.attempts, then: stepDef.if_it_fails },
    });

    if (stepDef.if_it_fails === 'ask-again') {
      stepState.status = 'failed';
      stepState.failure = reason.slice(0, 400);
      await this.store.updateStepState(customer.customer_guid, stepState);
      await this.store.appendStepAttempt({
        customer_guid: customer.customer_guid,
        step_id: stepDef.id,
        attempt_number: stepState.attempts,
        status: 'failed',
        reports: stepState.reports,
        failure: stepState.failure,
        recorded_at: now,
      });

      // Find nearest earlier form step
      let priorFormIndex = -1;
      for (let j = stepIndex - 1; j >= 0; j--) {
        if (workflow.steps[j]?.kind === 'form') {
          priorFormIndex = j;
          break;
        }
      }
      if (priorFormIndex >= 0) {
        const priorDef = workflow.steps[priorFormIndex]!;
        const allSteps = await this.store.getStepStates(customer.customer_guid);
        const priorState = allSteps.find((s) => s.id === priorDef.id);
        if (priorState) {
          priorState.status = 'waiting';
          priorState.finished_at = null;
          priorState.failure = reason.slice(0, 400);
          await this.store.updateStepState(customer.customer_guid, priorState);
        }
        run.status = 'waiting';
        run.current_step_id = priorDef.id;
        run.waiting_wants = 'form';
        run.updated_at = now;
        await this.store.upsertRun(run);
        await this.events.emit({
          name: 'step.waiting',
          outcome: 'ok',
          template_guid: run.workflow_guid,
          instance_guid: customer.customer_guid,
          actor_guid: null,
          trace_id: null,
          data: { step: priorDef.id, wants: 'form' },
        });
        return false;
      }
    }

    if (stepDef.if_it_fails === 'retry' && stepState.attempts <= stepDef.retries) {
      stepState.status = 'working';
      stepState.failure = reason.slice(0, 400);
      await this.store.updateStepState(customer.customer_guid, stepState);
      await this.store.appendStepAttempt({
        customer_guid: customer.customer_guid,
        step_id: stepDef.id,
        attempt_number: stepState.attempts,
        status: 'failed',
        reports: stepState.reports,
        failure: stepState.failure,
        recorded_at: now,
      });
      return true;
    }

    stepState.status = 'failed';
    stepState.finished_at = now;
    stepState.failure = reason.slice(0, 400);
    await this.store.updateStepState(customer.customer_guid, stepState);
    await this.store.appendStepAttempt({
      customer_guid: customer.customer_guid,
      step_id: stepDef.id,
      attempt_number: stepState.attempts,
      status: 'failed',
      reports: stepState.reports,
      failure: stepState.failure,
      recorded_at: now,
    });
    run.status = 'failed';
    run.current_step_id = stepDef.id;
    run.waiting_wants = null;
    run.updated_at = now;
    await this.store.upsertRun(run);
    return false;
  }

  private async executeAccessCheckStep(
    customer: StoredCustomer,
    run: StoredRun,
    workflow: WorkflowTemplate,
    stepIndex: number,
    stepState: StepResult,
  ): Promise<boolean> {
    const startMs = Date.now();
    const now = new Date().toISOString();
    stepState.started_at = stepState.started_at ?? now;
    stepState.status = 'working';
    await this.store.updateStepState(customer.customer_guid, stepState);

    if (!customer.aws_account_id) {
      return this.handleStepFailure(
        customer,
        run,
        workflow,
        stepIndex,
        stepState,
        'No AWS account number has been provided yet.',
      );
    }

    const result = await this.aws.verifyCustomerAccess(
      customer.aws_account_id,
      customer.external_id,
      this.config.providerRegion,
    );
    if (!result.ok) {
      return this.handleStepFailure(customer, run, workflow, stepIndex, stepState, result.reason);
    }

    const doneAt = new Date().toISOString();
    stepState.status = 'done';
    stepState.attempts += 1;
    stepState.finished_at = doneAt;
    stepState.failure = null;
    await this.store.updateStepState(customer.customer_guid, stepState);
    await this.store.appendStepAttempt({
      customer_guid: customer.customer_guid,
      step_id: stepState.id,
      attempt_number: stepState.attempts,
      status: 'done',
      reports: {},
      failure: null,
      recorded_at: doneAt,
    });
    await this.events.emit({
      name: 'step.done',
      outcome: 'ok',
      template_guid: run.workflow_guid,
      instance_guid: customer.customer_guid,
      actor_guid: null,
      trace_id: null,
      data: { step: stepState.id, kind: 'access-check', ms: Date.now() - startMs },
    });
    return true;
  }

  private async executeProvisionStep(
    customer: StoredCustomer,
    run: StoredRun,
    workflow: WorkflowTemplate,
    stepIndex: number,
    stepState: StepResult,
    scriptId: string,
  ): Promise<boolean> {
    const startMs = Date.now();
    const now = new Date().toISOString();
    stepState.started_at = stepState.started_at ?? now;
    stepState.status = 'working';
    await this.store.updateStepState(customer.customer_guid, stepState);

    const choiceAnswers = await this.store.getFormAnswers(customer.customer_guid, 'choose-office');
    const size = (choiceAnswers?.size as OfficeSize | undefined) ?? 'low';
    const region = (choiceAnswers?.region as OfficeRegion | undefined) ?? 'ap-south-1';

    if (!customer.aws_account_id) {
      return this.handleStepFailure(
        customer,
        run,
        workflow,
        stepIndex,
        stepState,
        'Customer AWS account is not verified.',
      );
    }

    const access = await this.aws.verifyCustomerAccess(
      customer.aws_account_id,
      customer.external_id,
      region,
    );
    if (!access.ok) {
      return this.handleStepFailure(customer, run, workflow, stepIndex, stepState, access.reason);
    }

    const stackName = 'lotus-office';
    const shortId = customer.customer_guid.slice(0, 8);
    const desktopName = `office-${shortId}.${this.config.route53Domain}`;

    // R-29.08: Clear any prior failed stack & DNS name before recreating
    const existingStack = await this.aws.describeOfficeStack(access.credentials, region, stackName);
    if (existingStack.exists && existingStack.status?.includes('FAILED')) {
      if (existingStack.machineAddress) {
        await this.aws.deleteDesktopDnsRecord(desktopName, existingStack.machineAddress);
      }
      await this.aws.deleteOfficeStack(access.credentials, region, stackName);
    }

    const existingOffice = await this.store.getOffice(customer.customer_guid);
    if (!existingOffice || existingOffice.state === 'none' || existingOffice.state === 'removed') {
      await this.store.upsertOffice({
        customer_guid: customer.customer_guid,
        state: 'making',
        size,
        region,
        disk_gb: 100,
        stack_name: stackName,
        instance_id: null,
        public_ip: null,
        desktop_name: desktopName,
        certificate_until: null,
        made_at: null,
        installed: null,
        last_opened_at: null,
        failure: null,
      });

      try {
        await this.aws.createOfficeStack(
          access.credentials,
          region,
          stackName,
          this.config.cloudOfficeCfnUrl,
          size,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'AWS refused office stack creation.';
        return this.handleStepFailure(customer, run, workflow, stepIndex, stepState, msg);
      }
    }

    const stackInfo = await this.aws.describeOfficeStack(access.credentials, region, stackName);
    if (!stackInfo.exists || stackInfo.status?.includes('FAILED') || stackInfo.status === 'ROLLBACK_COMPLETE') {
      const reason = stackInfo.statusReason ?? 'AWS failed to create the lotus-office stack.';
      if (stackInfo.exists) {
        await this.aws.deleteOfficeStack(access.credentials, region, stackName);
      }
      return this.handleStepFailure(customer, run, workflow, stepIndex, stepState, reason);
    }

    if (stackInfo.status !== 'CREATE_COMPLETE' || !stackInfo.machineId || !stackInfo.machineAddress) {
      // Still provisioning in AWS (Windmill polls once per minute)
      return false;
    }

    await this.aws.upsertDesktopDnsRecord(desktopName, stackInfo.machineAddress);
    const office: StoredOffice = {
      customer_guid: customer.customer_guid,
      state: 'installing',
      size,
      region,
      disk_gb: 100,
      stack_name: stackName,
      instance_id: stackInfo.machineId,
      public_ip: stackInfo.machineAddress,
      desktop_name: desktopName,
      certificate_until: null,
      made_at: now,
      installed: null,
      last_opened_at: null,
      failure: null,
    };
    await this.store.upsertOffice(office);

    const ssmReady = await this.aws.isSsmInstanceOnline(access.credentials, region, stackInfo.machineId);
    if (!ssmReady) {
      return false;
    }

    const script = run.pinned_scripts[scriptId];
    if (!script) {
      return this.handleStepFailure(
        customer,
        run,
        workflow,
        stepIndex,
        stepState,
        `Pinned script "${scriptId}" is missing.`,
      );
    }

    // R-30.07: Never rerun first script on the same machine if already installed
    if (!office.installed) {
      const verifierUrl = `${this.config.endpointUrl}/office/orch/desktop-tokens?customer=${customer.customer_guid}`;
      const rendered = renderScriptCommands(script.commands, script.uses, {
        desktop_name: desktopName,
        verifier_address: verifierUrl,
        page_address: this.config.uiUrl,
      });
      const cmdId = await this.aws.sendSsmShellScript(
        access.credentials,
        region,
        stackInfo.machineId,
        rendered,
        script.timeout_minutes * 60,
      );
      const execResult = await this.aws.getSsmCommandResult(
        access.credentials,
        region,
        cmdId,
        stackInfo.machineId,
      );
      if (execResult.status === 'InProgress') {
        return false;
      }
      const parsed = parseNameValueLines(execResult.stdout, script.reports);
      if (execResult.status !== 'Success' || parsed.status !== 'done') {
        const failReason = `First script failed${parsed.failed_at ? ` at ${parsed.failed_at}` : ''}.`;
        return this.handleStepFailure(customer, run, workflow, stepIndex, stepState, failReason);
      }

      const scriptMeta = await this.store.getLatestTemplate('script', scriptId);
      office.installed = {
        script: { id: scriptId, version: scriptMeta?.version ?? 1 },
        ubuntu: parsed.ubuntu ?? '24.04',
        dcv: parsed.dcv ?? '2026.0.25174-1',
        chrome: parsed.chrome ?? 'unknown',
        helper: parsed.helper ?? 'unknown',
        installed_at: parsed.installed_at ?? new Date().toISOString(),
      };
      office.certificate_until = parsed.certificate_until ?? null;
      office.state = 'ready';
      await this.store.upsertOffice(office);
      stepState.reports = parsed;
    }

    const doneAt = new Date().toISOString();
    stepState.status = 'done';
    stepState.attempts += 1;
    stepState.finished_at = doneAt;
    stepState.failure = null;
    await this.store.updateStepState(customer.customer_guid, stepState);
    await this.store.appendStepAttempt({
      customer_guid: customer.customer_guid,
      step_id: stepState.id,
      attempt_number: stepState.attempts,
      status: 'done',
      reports: stepState.reports,
      failure: null,
      recorded_at: doneAt,
    });
    await this.events.emit({
      name: 'step.done',
      outcome: 'ok',
      template_guid: run.workflow_guid,
      instance_guid: customer.customer_guid,
      actor_guid: null,
      trace_id: null,
      data: { step: stepState.id, kind: 'provision', ms: Date.now() - startMs },
    });
    return true;
  }

  private async executeScriptStep(
    customer: StoredCustomer,
    run: StoredRun,
    workflow: WorkflowTemplate,
    stepIndex: number,
    stepState: StepResult,
    scriptId: string,
  ): Promise<boolean> {
    const startMs = Date.now();
    const now = new Date().toISOString();
    stepState.started_at = stepState.started_at ?? now;
    stepState.status = 'working';
    await this.store.updateStepState(customer.customer_guid, stepState);

    const office = await this.store.getOffice(customer.customer_guid);
    const script = run.pinned_scripts[scriptId];
    if (!office || !office.instance_id || !office.region || !customer.aws_account_id || !script) {
      return this.handleStepFailure(
        customer,
        run,
        workflow,
        stepIndex,
        stepState,
        'Office machine is not available for script execution.',
      );
    }

    const access = await this.aws.verifyCustomerAccess(
      customer.aws_account_id,
      customer.external_id,
      office.region,
    );
    if (!access.ok) {
      return this.handleStepFailure(customer, run, workflow, stepIndex, stepState, access.reason);
    }

    let currentAttemptOk = false;
    let lastError = 'Script check failed.';
    const maxTries = workflow.steps[stepIndex]?.if_it_fails === 'retry'
      ? (workflow.steps[stepIndex]?.retries ?? 0) + 1
      : 1;

    for (let t = 0; t < maxTries; t++) {
      const rendered = renderScriptCommands(script.commands, script.uses, {
        ...(office.desktop_name ? { desktop_name: office.desktop_name } : {}),
        verifier_address: `${this.config.endpointUrl}/office/orch/desktop-tokens?customer=${customer.customer_guid}`,
        page_address: this.config.uiUrl,
      });
      const cmdId = await this.aws.sendSsmShellScript(
        access.credentials,
        office.region,
        office.instance_id,
        rendered,
        script.timeout_minutes * 60,
      );
      const execResult = await this.aws.getSsmCommandResult(
        access.credentials,
        office.region,
        cmdId,
        office.instance_id,
      );
      const parsed = parseNameValueLines(execResult.stdout, script.reports);
      if (execResult.status === 'Success' && parsed.status === 'done') {
        stepState.reports = parsed;
        currentAttemptOk = true;
        break;
      }
      lastError = execResult.stderr || `Script "${scriptId}" failed (status=${execResult.status}).`;
      const keepRetrying = await this.handleStepFailure(
        customer,
        run,
        workflow,
        stepIndex,
        stepState,
        lastError,
      );
      if (!keepRetrying) {
        return false;
      }
    }

    if (!currentAttemptOk) {
      return false;
    }

    const doneAt = new Date().toISOString();
    stepState.status = 'done';
    stepState.attempts += 1;
    stepState.finished_at = doneAt;
    stepState.failure = null;
    await this.store.updateStepState(customer.customer_guid, stepState);
    await this.store.appendStepAttempt({
      customer_guid: customer.customer_guid,
      step_id: stepState.id,
      attempt_number: stepState.attempts,
      status: 'done',
      reports: stepState.reports,
      failure: null,
      recorded_at: doneAt,
    });
    await this.events.emit({
      name: 'step.done',
      outcome: 'ok',
      template_guid: run.workflow_guid,
      instance_guid: customer.customer_guid,
      actor_guid: null,
      trace_id: null,
      data: { step: stepState.id, kind: 'script', ms: Date.now() - startMs },
    });
    return true;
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
    if (!run) {
      if (caller.role === 'customer') {
        run = await this.startCustomerRun(customer);
      } else {
        throw new OrchProblemError('not-found', 404, 'No run exists for this customer yet.');
      }
    }
    const steps = await this.store.getStepStates(customer.customer_guid);
    let waitingFor: RunRecord['waiting_for'] = null;

    if (run.status === 'waiting' && run.current_step_id && run.waiting_wants) {
      const wfRec = await this.store.getTemplateByGuid(run.workflow_guid);
      const wf = wfRec?.template as unknown as WorkflowTemplate | undefined;
      const stepDef = wf?.steps.find((s) => s.id === run.current_step_id);
      if (stepDef) {
        const form = stepDef.form ? run.pinned_forms[stepDef.form] ?? null : null;
        let accessGrantAddress: string | null = null;
        if (form?.button?.opens === 'access-grant') {
          const url = new URL(
            `https://${this.config.providerRegion}.console.aws.amazon.com/cloudformation/home`,
          );
          url.searchParams.set('region', this.config.providerRegion);
          url.hash = `/stacks/quickcreate?templateURL=${encodeURIComponent(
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
      steps,
    };
  }

  async answerStep(
    caller: AuthenticatedCaller,
    customerGuid: string,
    idempotencyKey: string | undefined,
    req: AnswerRequest,
  ): Promise<{ status: number; body: RunRecord }> {
    this.requireOwnerOnly(caller);
    const customer = await this.resolveAccessibleCustomer(caller, customerGuid);
    return this.withIdempotency(caller, 'answer_step', idempotencyKey, { customerGuid, req }, 200, async () => {
      const run = await this.store.getRun(customer.customer_guid);
      if (!run || run.status !== 'waiting' || run.current_step_id !== req.step || !run.waiting_wants) {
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

      if (run.waiting_wants === 'form') {
        const form = stepDef.form ? run.pinned_forms[stepDef.form] : null;
        if (!form) {
          throw new OrchProblemError('internal', 500, 'Pinned form template is missing.');
        }
        const check = validateFormAnswers(form, req.answers);
        if (!check.valid) {
          throw new OrchProblemError('answer-refused', 422, check.reason);
        }
        await this.store.saveFormAnswers(customer.customer_guid, stepDef.id, req.answers!, now);
        if (form.id === 'grant-access' && typeof req.answers?.account === 'string') {
          customer.aws_account_id = req.answers.account;
          customer.updated_at = now;
          await this.store.updateCustomer(customer);
        }

        stepState.status = 'done';
        stepState.attempts += 1;
        stepState.finished_at = now;
        stepState.failure = null;
        await this.store.updateStepState(customer.customer_guid, stepState);
        await this.store.appendStepAttempt({
          customer_guid: customer.customer_guid,
          step_id: stepDef.id,
          attempt_number: stepState.attempts,
          status: 'done',
          reports: {},
          failure: null,
          recorded_at: now,
        });
        await this.events.emit({
          name: 'step.done',
          outcome: 'ok',
          template_guid: run.workflow_guid,
          instance_guid: customer.customer_guid,
          actor_guid: customer.customer_guid,
          trace_id: null,
          data: { step: stepDef.id, kind: stepDef.kind, ms: 1 },
        });

        run.status = 'working';
        run.waiting_wants = null;
        run.updated_at = now;
        await this.store.upsertRun(run);

        if (run.windmill_resume_url) {
          await this.windmill.resumeWorkflow(run.windmill_resume_url, { step: stepDef.id, answered: true }).catch(() => {});
        }
        await this.driveAutomaticSteps(customer, run, workflow, stepIndex + 1);
        return this.getRun(caller, customer.customer_guid);
      }

      // Waiting for explicit 'yes'
      if (req.yes !== true) {
        // R-26.06 / A15: Declining leaves the run waiting and creates nothing.
        return this.getRun(caller, customer.customer_guid);
      }

      run.status = 'working';
      run.waiting_wants = null;
      run.updated_at = now;
      await this.store.upsertRun(run);

      if (stepDef.kind === 'provision') {
        const ok = await this.executeProvisionStep(customer, run, workflow, stepIndex, stepState, stepDef.script!);
        if (ok) {
          await this.driveAutomaticSteps(customer, run, workflow, stepIndex + 1);
        }
      } else {
        stepState.status = 'done';
        stepState.attempts += 1;
        stepState.finished_at = now;
        await this.store.updateStepState(customer.customer_guid, stepState);
        await this.driveAutomaticSteps(customer, run, workflow, stepIndex + 1);
      }

      return this.getRun(caller, customer.customer_guid);
    });
  }

  async continueRun(
    caller: AuthenticatedCaller,
    customerGuid: string,
    idempotencyKey: string | undefined,
  ): Promise<{ status: number; body: RunRecord }> {
    const customer = await this.resolveAccessibleCustomer(caller, customerGuid);
    return this.withIdempotency(caller, 'continue_run', idempotencyKey, { customerGuid }, 202, async () => {
      const run = await this.store.getRun(customer.customer_guid);
      if (!run || run.status !== 'failed' || !run.current_step_id) {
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
        stepState.status = 'working';
        stepState.failure = null;
        await this.store.updateStepState(customer.customer_guid, stepState);
      }

      run.status = 'working';
      run.updated_at = new Date().toISOString();
      await this.store.upsertRun(run);

      const failedDef = workflow.steps[failedIdx]!;
      if (failedDef.kind === 'provision' && stepState) {
        const ok = await this.executeProvisionStep(
          customer,
          run,
          workflow,
          failedIdx,
          stepState,
          failedDef.script!,
        );
        if (ok) {
          await this.driveAutomaticSteps(customer, run, workflow, failedIdx + 1);
        }
      } else {
        await this.driveAutomaticSteps(customer, run, workflow, failedIdx);
      }

      return this.getRun(caller, customer.customer_guid);
    });
  }

  async recordStep(
    rawBody: string,
    signatureHex: string | undefined,
    report: StepReport,
  ): Promise<Received> {
    if (!this.auth.verifyWindmillSignature(rawBody, signatureHex)) {
      throw new OrchProblemError('signature-refused', 401, 'The step result signature is invalid.');
    }

    const customer = await this.store.getCustomerByGuid(report.customer_guid);
    const run = customer ? await this.store.getRun(report.customer_guid) : null;
    if (!customer || !run) {
      throw new OrchProblemError('not-found', 404, 'Customer run not found.');
    }

    const steps = await this.store.getStepStates(report.customer_guid);
    const stepState = steps.find((s) => s.id === report.step);
    if (!stepState) {
      throw new OrchProblemError('invalid-request', 400, 'Step ID is not part of the active run.');
    }

    const now = new Date().toISOString();
    if (report.status === 'working') {
      stepState.status = 'working';
      stepState.started_at = stepState.started_at ?? now;
      run.status = 'working';
      run.current_step_id = report.step;
      run.waiting_wants = null;
    } else if (report.status === 'waiting') {
      stepState.status = 'waiting';
      stepState.started_at = stepState.started_at ?? now;
      run.status = 'waiting';
      run.current_step_id = report.step;
      run.waiting_wants = stepState.kind === 'form' ? 'form' : 'yes';
      await this.events.emit({
        name: 'step.waiting',
        outcome: 'ok',
        template_guid: run.workflow_guid,
        instance_guid: customer.customer_guid,
        actor_guid: null,
        trace_id: null,
        data: { step: report.step, wants: run.waiting_wants },
      });
    } else if (report.status === 'done') {
      stepState.status = 'done';
      stepState.attempts += 1;
      stepState.started_at = stepState.started_at ?? now;
      stepState.finished_at = now;
      stepState.reports = report.reports;
      stepState.failure = null;
      await this.store.appendStepAttempt({
        customer_guid: customer.customer_guid,
        step_id: report.step,
        attempt_number: stepState.attempts,
        status: 'done',
        reports: report.reports,
        failure: null,
        recorded_at: now,
      });
      await this.events.emit({
        name: 'step.done',
        outcome: 'ok',
        template_guid: run.workflow_guid,
        instance_guid: customer.customer_guid,
        actor_guid: null,
        trace_id: null,
        data: { step: report.step, kind: stepState.kind, ms: 1 },
      });
    } else {
      stepState.status = 'failed';
      stepState.attempts += 1;
      stepState.finished_at = now;
      stepState.reports = report.reports;
      stepState.failure = report.failure;
      run.status = 'failed';
      run.current_step_id = report.step;
      await this.store.appendStepAttempt({
        customer_guid: customer.customer_guid,
        step_id: report.step,
        attempt_number: stepState.attempts,
        status: 'failed',
        reports: report.reports,
        failure: report.failure,
        recorded_at: now,
      });
      await this.events.emit({
        name: 'step.failed',
        outcome: 'failed',
        template_guid: run.workflow_guid,
        instance_guid: customer.customer_guid,
        actor_guid: null,
        trace_id: null,
        data: { step: report.step, attempt: stepState.attempts, then: 'stop' },
      });
    }

    run.updated_at = now;
    await this.store.updateStepState(customer.customer_guid, stepState);
    await this.store.upsertRun(run);
    return { received: true };
  }

  async getDesktop(caller: AuthenticatedCaller, customerGuid: string): Promise<DesktopToken> {
    this.requireOwnerOnly(caller);
    const customer = await this.resolveAccessibleCustomer(caller, customerGuid);
    const office = await this.store.getOffice(customer.customer_guid);
    if (!office || office.state !== 'ready' || !office.desktop_name || customer.status === 'leaving' || customer.status === 'left') {
      throw new OrchProblemError('office-not-ready', 409, 'This office is not ready to open.');
    }

    const nowMs = Date.now();
    const expiresAt = new Date(nowMs + 10 * 60 * 1000).toISOString();
    const token = randomBytes(48).toString('base64url');
    await this.store.saveDesktopToken({
      token_hash: hashToken(token),
      customer_guid: customer.customer_guid,
      desktop_name: office.desktop_name,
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

  async verifyDesktopToken(
    question: DesktopTokenQuestion,
    expectedCustomerGuid?: string,
  ): Promise<string> {
    const stored = await this.store.getDesktopToken(hashToken(question.authenticationToken));
    const isExpired = stored ? Date.parse(stored.expires_at) <= Date.now() : true;
    const customerMatches =
      !expectedCustomerGuid || (stored !== null && stored.customer_guid === expectedCustomerGuid);
    const valid =
      stored !== null &&
      !isExpired &&
      question.sessionId === 'office' &&
      customerMatches;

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

    const office = await this.store.getOffice(stored.customer_guid);
    if (!office || office.state !== 'ready') {
      return '<auth result="no"><message>The office is not ready.</message></auth>';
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
        return preserved;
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
            office.stack_name,
            office.instance_id,
          )
        : null;

    return buildOfficeReport({
      customer,
      run,
      steps,
      office,
      freshAws,
      latestCheck,
      registry: this.registry,
    });
  }

  async startOfficeJob(
    caller: AuthenticatedCaller,
    customerGuid: string,
    idempotencyKey: string | undefined,
    req: OfficeJobRequest,
  ): Promise<{ status: number; body: OfficeJob }> {
    this.requireOperator(caller);
    const customer = await this.resolveAccessibleCustomer(caller, customerGuid);
    return this.withIdempotency(caller, 'start_office_job', idempotencyKey, { customerGuid, req }, 202, async () => {
      const office = await this.store.getOffice(customer.customer_guid);
      if (!office || office.state !== 'ready' || !office.instance_id || !office.region) {
        throw new OrchProblemError('office-not-ready', 409, 'The office is not ready for maintenance jobs.');
      }

      const active = await this.store.getActiveOfficeJob(customer.customer_guid);
      if (active) {
        throw new OrchProblemError('job-running', 409, 'Another job of this office is still working.');
      }

      const scriptId = req.job === 'update' ? 'update-office' : 'check-office';
      const scriptRec = await this.store.getLatestTemplate('script', scriptId);
      if (!scriptRec) {
        throw new OrchProblemError('template-not-found', 422, `Script Template "${scriptId}" is not registered.`);
      }
      const script = scriptRec.template as unknown as ScriptTemplate;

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

      if (!customer.aws_account_id) {
        job.status = 'failed';
        job.finished_at = new Date().toISOString();
        job.failure = 'Customer AWS account access is missing.';
        await this.store.updateOfficeJob(job);
        return job;
      }

      const access = await this.aws.verifyCustomerAccess(
        customer.aws_account_id,
        customer.external_id,
        office.region,
      );
      if (!access.ok) {
        job.status = 'failed';
        job.finished_at = new Date().toISOString();
        job.failure = 'Customer withdrew AWS access; the Service can no longer reach the machine.';
        await this.store.updateOfficeJob(job);
        await this.events.emit({
          name: 'job.done',
          outcome: 'failed',
          template_guid: scriptRec.template_guid,
          instance_guid: customer.customer_guid,
          actor_guid: null,
          trace_id: null,
          data: { job: req.job, ms: Date.now() - startMs },
        });
        return job;
      }

      try {
        if (req.job === 'restart') {
          await this.aws.rebootEc2Instance(access.credentials, office.region, office.instance_id);
        }
        const rendered = renderScriptCommands(script.commands, script.uses, {
          ...(office.desktop_name ? { desktop_name: office.desktop_name } : {}),
          verifier_address: `${this.config.endpointUrl}/office/orch/desktop-tokens?customer=${customer.customer_guid}`,
          page_address: this.config.uiUrl,
        });
        const cmdId = await this.aws.sendSsmShellScript(
          access.credentials,
          office.region,
          office.instance_id,
          rendered,
          script.timeout_minutes * 60,
        );
        const execResult = await this.aws.getSsmCommandResult(
          access.credentials,
          office.region,
          cmdId,
          office.instance_id,
        );

        if (execResult.status === 'InProgress') {
          await this.store.updateOfficeJob({ ...job, ssm_command_id: cmdId });
          return job;
        }

        const parsed = parseNameValueLines(execResult.stdout, script.reports);
        const succeeded = execResult.status === 'Success' && parsed.status === 'done';
        job.status = succeeded ? 'done' : 'failed';
        job.finished_at = new Date().toISOString();
        job.reports = parsed;
        job.failure = succeeded ? null : execResult.stderr || `Job failed with status ${execResult.status}.`;
        await this.store.updateOfficeJob({ ...job, ssm_command_id: cmdId });

        await this.events.emit({
          name: 'job.done',
          outcome: succeeded ? 'ok' : 'failed',
          template_guid: scriptRec.template_guid,
          instance_guid: customer.customer_guid,
          actor_guid: null,
          trace_id: null,
          data: { job: req.job, ms: Date.now() - startMs },
        });
      } catch (err) {
        job.status = 'failed';
        job.finished_at = new Date().toISOString();
        job.failure = err instanceof Error ? err.message.slice(0, 400) : 'Job execution failed.';
        await this.store.updateOfficeJob(job);
      }

      return job;
    });
  }

  async getOfficeJob(
    caller: AuthenticatedCaller,
    customerGuid: string,
    jobGuid: string,
  ): Promise<OfficeJob> {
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
      throw new OrchProblemError('invalid-request', 400, 'Customer confirmation yes=true is required to leave.');
    }

    return this.withIdempotency(caller, 'remove_office', idempotencyKey, { customerGuid, req }, 202, async () => {
      const [run, activeJob, office] = await Promise.all([
        this.store.getRun(customer.customer_guid),
        this.store.getActiveOfficeJob(customer.customer_guid),
        this.store.getOffice(customer.customer_guid),
      ]);

      if (run?.status === 'working' || activeJob !== null) {
        throw new OrchProblemError(
          'still-working',
          409,
          'A step or maintenance job is still working; please wait before removing your office.',
        );
      }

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
        const snapshot = await this.getOfficeReport(caller, customer.customer_guid);
        const finalCopy: OfficeReport = {
          ...snapshot,
          status: 'left',
          access: { state: 'gone', checked_at: now },
          machine: { ...snapshot.machine, state: 'removed' },
        };
        await this.store.saveFinalReport(customer.customer_guid, finalCopy, now);
        lastReportStep.status = 'done';
        lastReportStep.updated_at = now;
      }

      // Step 2: remove-machine
      const removeMachineStep = getStep('remove-machine');
      if (removeMachineStep.status !== 'done') {
        if (office && office.region && office.stack_name && customer.aws_account_id && office.state !== 'removed' && office.state !== 'none') {
          const access = await this.aws.verifyCustomerAccess(
            customer.aws_account_id,
            customer.external_id,
            office.region,
          );
          if (!access.ok) {
            removeMachineStep.status = 'failed';
            removeMachineStep.updated_at = now;
            await this.store.upsertRemovalSteps(customer.customer_guid, steps);
            throw new OrchProblemError(
              'part-not-answering',
              503,
              'Access role was already removed before the cloud machine could be deleted.',
            );
          }
          await this.aws.deleteOfficeStack(access.credentials, office.region, office.stack_name);
          office.state = 'removed';
          await this.store.upsertOffice(office);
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
        removeNameStep.status = 'done';
        removeNameStep.updated_at = now;
      }

      // Step 4: remove-access (customer deletes lotus-office-access stack in AWS Console)
      const removeAccessStep = getStep('remove-access');
      let accessRemovalAddress: string | null = null;
      if (removeAccessStep.status !== 'done') {
        const region = office?.region ?? this.config.providerRegion;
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
    });
  }

  async hasActiveOffices(): Promise<boolean> {
    const offices = await this.store.listOffices();
    return offices.some((o) => o.state !== 'none' && o.state !== 'removed');
  }
}
