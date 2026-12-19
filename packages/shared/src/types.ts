// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

export type ProblemType =
  | 'invalid-request'
  | 'file-fails-schema'
  | 'secret-found'
  | 'secret-asked'
  | 'template-not-found'
  | 'not-signed-in'
  | 'not-allowed'
  | 'not-found'
  | 'already-invited'
  | 'not-waiting'
  | 'answer-refused'
  | 'office-not-ready'
  | 'job-running'
  | 'still-working'
  | 'signature-refused'
  | 'part-not-answering'
  | 'internal';

export interface Problem {
  type: ProblemType;
  title: string;
  status: number;
  detail?: string;
}

export type TemplateKind = 'workflow' | 'form' | 'script';

export type StepKind =
  | 'say'
  | 'form'
  | 'access-check'
  | 'provision'
  | 'script'
  | 'desktop';

export type StepFailurePolicy = 'stop' | 'retry' | 'ask-again';

export interface WorkflowStepDefinition {
  id: string;
  name: string;
  kind: StepKind;
  says: string;
  form: string | null;
  script: string | null;
  needs_yes: boolean;
  if_it_fails: StepFailurePolicy;
  retries: number;
}

export interface WorkflowTemplate {
  schema_version: '2.0.0';
  id: string;
  name: string;
  starts: 'by-invitation';
  steps: WorkflowStepDefinition[];
}

export interface FormButton {
  label: string;
  opens: 'address' | 'access-grant';
  address: string | null;
}

export interface FormFieldChoice {
  id: string;
  label: string;
}

export type FormFieldKind = 'text' | 'email' | 'digits' | 'choice' | 'yes';

export interface FormFieldDefinition {
  id: string;
  label: string;
  kind: FormFieldKind;
  required: boolean;
  help: string | null;
  pattern: string | null;
  choices: FormFieldChoice[] | null;
}

export interface FormTemplate {
  schema_version: '1.0.0';
  id: string;
  title: string;
  intro: string;
  button: FormButton | null;
  fields: FormFieldDefinition[];
  send_label: string;
}

export type ScriptSubstitution = 'desktop_name' | 'verifier_address' | 'page_address';

export interface ScriptTemplate {
  schema_version: '1.0.0';
  id: string;
  name: string;
  runs: 'first' | 'on-request';
  uses: ScriptSubstitution[];
  timeout_minutes: number;
  reports: string[];
  commands: string;
}

export type AnyTemplate = WorkflowTemplate | FormTemplate | ScriptTemplate;

export interface RegisterTemplateRequest {
  kind: TemplateKind;
  template: AnyTemplate;
}

export interface TemplateRecord {
  template_guid: string;
  kind: TemplateKind;
  id: string;
  version: number;
  fingerprint: string;
  registered_at: string;
  template: Record<string, unknown>;
}

export interface TemplateList {
  templates: TemplateRecord[];
}

export type CustomerStatus = 'invited' | 'onboarding' | 'ready' | 'leaving' | 'left';

export type OfficeState = 'none' | 'making' | 'installing' | 'ready' | 'removed';

export type OfficeSize = 'low' | 'medium' | 'high';

export type OfficeRegion = 'ap-south-1' | 'us-east-1' | 'eu-west-1';

export type RunStatus = 'waiting' | 'working' | 'failed' | 'finished';

export type StepStatus = 'pending' | 'working' | 'waiting' | 'done' | 'failed';

export interface CreateCustomerRequest {
  name: string;
  email: string;
  workflow: string;
}

export interface CustomerRecord {
  customer_guid: string;
  name: string;
  email: string;
  status: CustomerStatus;
  workflow: {
    id: string;
    version: number;
  };
  step: string | null;
  run_status: RunStatus | null;
  office: {
    state: OfficeState;
    size: OfficeSize | null;
    region: string | null;
  };
  invited_at: string;
  updated_at: string;
}

export interface CustomerList {
  customers: CustomerRecord[];
}

export interface StepResult {
  id: string;
  name: string;
  kind: StepKind;
  status: StepStatus;
  attempts: number;
  started_at: string | null;
  finished_at: string | null;
  reports: Record<string, string>;
  failure: string | null;
}

export interface WaitingFor {
  step: string;
  wants: 'form' | 'yes';
  says: string;
  form: FormTemplate | null;
  access_grant_address: string | null;
}

export interface RunRecord {
  customer_guid: string;
  status: RunStatus;
  workflow: {
    id: string;
    version: number;
  };
  waiting_for: WaitingFor | null;
  steps: StepResult[];
}

export interface AnswerRequest {
  step: string;
  answers: Record<string, string | boolean> | null;
  yes: boolean | null;
}

export interface DesktopToken {
  desktop_address: string;
  session: 'office';
  token: string;
  expires_at: string;
}

export type OfficeJobKind = 'check' | 'update' | 'restart';

export interface OfficeJobRequest {
  job: OfficeJobKind;
}

export interface OfficeJob {
  job_guid: string;
  customer_guid: string;
  job: OfficeJobKind;
  status: 'working' | 'done' | 'failed';
  script: {
    id: string;
    version: number;
  } | null;
  started_at: string;
  finished_at: string | null;
  reports: Record<string, string>;
  failure: string | null;
}

export interface RemoveRequest {
  yes: true;
}

export type RemovalStepId =
  | 'last-report'
  | 'remove-machine'
  | 'remove-name'
  | 'remove-access'
  | 'finish';

export interface Removal {
  customer_guid: string;
  status: CustomerStatus;
  steps: Array<{
    id: RemovalStepId;
    status: StepStatus;
  }>;
  access_removal_address: string | null;
}

export interface StepReport {
  customer_guid: string;
  step: string;
  status: 'working' | 'waiting' | 'done' | 'failed';
  reports: Record<string, string>;
  failure: string | null;
}

export interface Received {
  received: true;
}

export interface DesktopTokenQuestion {
  sessionId: string;
  authenticationToken: string;
  clientAddress: string;
}

export interface OfficeReport {
  schema_version: '1.0.0';
  customer_guid: string;
  status: CustomerStatus;
  time: string;
  workflow: {
    id: string;
    version: number;
  };
  steps: Array<{
    id: string;
    kind: StepKind;
    status: StepStatus;
    finished_at: string | null;
  }>;
  access: {
    state: 'none' | 'given' | 'gone';
    checked_at: string | null;
  };
  machine: {
    state: OfficeState;
    size: OfficeSize | null;
    region: string | null;
    disk_gb: number | null;
    made_at: string | null;
  };
  installed: {
    script: {
      id: string;
      version: number;
    };
    ubuntu: string;
    dcv: string;
    chrome: string;
    helper: string;
    installed_at: string;
  } | null;
  desktop: {
    name: string | null;
    certificate_until: string | null;
    last_opened_at: string | null;
  };
  backup: {
    every_hours: 24 | null;
    kept: 7 | null;
    state: 'none' | 'on' | 'off';
  };
  last_check: {
    at: string;
    status: 'done' | 'failed';
    reports: Record<string, string>;
  } | null;
  failure: string | null;
}

export type OrchEventName =
  | 'customer.invited'
  | 'run.started'
  | 'step.done'
  | 'step.waiting'
  | 'step.failed'
  | 'run.finished'
  | 'job.done'
  | 'desktop.opened'
  | 'office.removed';

export interface OrchEvent {
  event_guid: string;
  time: string;
  service: 'orch';
  name: OrchEventName;
  outcome: 'ok' | 'refused' | 'failed';
  template_guid: string | null;
  instance_guid: string | null;
  actor_guid: string | null;
  trace_id: string | null;
  data: Record<string, string | number | boolean | null>;
}
