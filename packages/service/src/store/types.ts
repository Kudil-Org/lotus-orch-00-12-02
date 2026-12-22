// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import type {
  CustomerStatus,
  CustomerRecord,
  FormTemplate,
  OfficeJob,
  OfficeJobKind,
  OfficeReport,
  OfficeSize,
  OfficeState,
  RemovalStepId,
  RunStatus,
  ScriptTemplate,
  StepKind,
  StepResult,
  StepStatus,
  TemplateKind,
  TemplateRecord,
  WorkflowTemplate,
} from '@lotus-orch/shared';

export interface StoredCustomer {
  customer_guid: string;
  cognito_sub: string | null;
  name: string;
  email: string;
  status: CustomerStatus;
  workflow_guid: string;
  workflow_id: string;
  workflow_version: number;
  external_id: string;
  aws_account_id: string | null;
  invited_at: string;
  updated_at: string;
}

export interface StoredRun {
  customer_guid: string;
  workflow_guid: string;
  workflow_id: string;
  workflow_version: number;
  status: RunStatus;
  current_step_id: string | null;
  waiting_wants: 'form' | 'yes' | null;
  pinned_forms: Record<string, FormTemplate>;
  pinned_scripts: Record<string, ScriptTemplate>;
  windmill_job_id: string | null;
  windmill_resume_url: string | null;
  updated_at: string;
}

export interface StoredOffice {
  customer_guid: string;
  state: OfficeState;
  size: OfficeSize | null;
  region: string | null;
  disk_gb: number | null;
  stack_name: string | null;
  stack_id?: string | null;
  instance_id: string | null;
  public_ip: string | null;
  desktop_name: string | null;
  certificate_until: string | null;
  made_at: string | null;
  installed: OfficeReport['installed'];
  last_opened_at: string | null;
  failure: string | null;
}

export interface StoredDesktopToken {
  token_hash: string;
  customer_guid: string;
  desktop_name: string;
  instance_id?: string | null;
  expires_at: string;
  created_at: string;
}

export interface StoredRemovalStep {
  customer_guid: string;
  step_order: number;
  id: RemovalStepId;
  status: StepStatus;
  updated_at: string;
}

export interface StoredIdempotency {
  caller_sub: string;
  operation_id: string;
  idempotency_key: string;
  request_hash: string;
  status_code: number;
  response_json: unknown;
}

export interface StepAttemptRecord {
  customer_guid: string;
  step_id: string;
  attempt_number: number;
  status: 'working' | 'waiting' | 'done' | 'failed';
  reports: Record<string, string>;
  failure: string | null;
  recorded_at: string;
}

export interface CommandProgress {
  id: string;
  deadline: number;
}
export type WindmillDispatch =
  | { type: 'start'; payload: import('../windmill/client.js').WindmillStartPayload }
  | { type: 'resume'; customer: string; wake: string; url: string; step: string };
export interface StepTransitionReceipt {
  wake: string;
  outcome: 'done' | 'pending' | 'failed' | 'approved';
  failures: number;
}
export interface ExecutionState {
  transition?: StepTransitionReceipt;
  wakeAt?: number;
  jobWakeAt?: number;
  removalWakeAt?: number;
  versions?: Record<string, number>;
  approved?: string;
  retryBaseline?: Record<string, number>;
  stackStarted?: number;
  cleanup?: string;
  installer?: CommandProgress;
  check?: CommandProgress;
  job?: { guid: string; command?: CommandProgress; rebooted?: number; facts?: CommandProgress; factsFailures?: number; factsDeadline?: number; bootBefore?: string; bootVerified?: boolean; };
  deletion?: number;
  wake?: string;
  removalWake?: string;
  jobWake?: string;
}
export interface OrchStore {
  lockCustomer?(id: string): Promise<void>;
  queueWindmill?(dispatch: WindmillDispatch): Promise<void>;
  externalEffect?<T>(key: string, perform: () => Promise<T>, reconcile?: (startedAt:Date) => Promise<T | null>, scope?: string): Promise<T>;
  hasUnresolvedEffect?(scope:string):Promise<boolean>;
  hasPendingEffect?(key:string):Promise<boolean>;
  lockIdempotency?(sub: string, op: string, key: string): Promise<void>;
  progress(customerGuid: string): Promise<ExecutionState>;
  saveProgress(customerGuid: string, progress: ExecutionState): Promise<void>;
  getLatestTemplate(kind: TemplateKind, id: string): Promise<TemplateRecord | null>;
  getTemplateByFingerprint(
    kind: TemplateKind,
    id: string,
    fingerprint: string,
  ): Promise<TemplateRecord | null>;
  getTemplateByGuid(templateGuid: string): Promise<TemplateRecord | null>;
  listTemplates(): Promise<TemplateRecord[]>;
  insertTemplate(record: TemplateRecord): Promise<void>;

  getCustomerByGuid(customerGuid: string): Promise<StoredCustomer | null>;
  getCustomerByEmail(email: string): Promise<StoredCustomer | null>;
  getCustomerByCognitoSub(sub: string): Promise<StoredCustomer | null>;
  listCustomers(): Promise<StoredCustomer[]>;
  listCustomerRecords?(): Promise<CustomerRecord[]>;
  insertCustomer(customer: StoredCustomer): Promise<void>;
  updateCustomer(customer: StoredCustomer): Promise<void>;

  getRun(customerGuid: string): Promise<StoredRun | null>;
  upsertRun(run: StoredRun): Promise<void>;
  getStepStates(customerGuid: string): Promise<StepResult[]>;
  initializeStepStates(customerGuid: string, workflow: WorkflowTemplate): Promise<void>;
  updateStepState(customerGuid: string, step: StepResult): Promise<void>;
  appendStepAttempt(attempt: StepAttemptRecord): Promise<void>;
  getStepAttempts(customerGuid: string, stepId?: string): Promise<StepAttemptRecord[]>;

  saveFormAnswers(
    customerGuid: string,
    stepId: string,
    answers: Record<string, string | boolean>,
    answeredAt: string,
  ): Promise<void>;
  getFormAnswers(customerGuid: string, stepId: string): Promise<Record<string, string | boolean> | null>;

  getOffice(customerGuid: string): Promise<StoredOffice | null>;
  listOffices(): Promise<StoredOffice[]>;
  upsertOffice(office: StoredOffice): Promise<void>;

  saveDesktopToken(token: StoredDesktopToken): Promise<void>;
  getDesktopToken(tokenHash: string): Promise<StoredDesktopToken | null>;

  createOfficeJob(job: OfficeJob & { ssm_command_id?: string | null }): Promise<void>;
  updateOfficeJob(job: OfficeJob & { ssm_command_id?: string | null }): Promise<void>;
  getOfficeJob(customerGuid: string, jobGuid: string): Promise<OfficeJob | null>;
  getActiveOfficeJob(customerGuid: string): Promise<OfficeJob | null>;
  getLatestCheckJob(customerGuid: string): Promise<OfficeJob | null>;

  getRemovalSteps(customerGuid: string): Promise<StoredRemovalStep[]>;
  upsertRemovalSteps(customerGuid: string, steps: StoredRemovalStep[]): Promise<void>;

  saveFinalReport(customerGuid: string, report: OfficeReport, capturedAt: string): Promise<void>;
  getFinalReport(customerGuid: string): Promise<OfficeReport | null>;

  getIdempotency(callerSub: string, operationId: string, key: string): Promise<StoredIdempotency | null>;
  saveIdempotency(record: StoredIdempotency): Promise<void>;
}
