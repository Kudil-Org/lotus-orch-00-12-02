// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import type { UiFormTemplate } from './form-validator';
import generated from '../generated/openapi-tools.json';

export interface OpenApiToolSpec {
  operationId: string;
  method: 'GET' | 'POST';
  path: string;
  summary: string;
  description: string;
  requiresIdempotencyKey: boolean;
  pathParameters: Array<{ name: string }>;
  parametersJsonSchema: Record<string, unknown>;
}

export interface UiCustomerRecord {
  customer_guid: string;
  name: string;
  email: string;
  status: 'invited' | 'onboarding' | 'ready' | 'leaving' | 'left';
  workflow: { id: string; version: number };
  step: string | null;
  run_status: 'waiting' | 'working' | 'failed' | 'finished' | null;
  office: {
    state: 'none' | 'making' | 'installing' | 'ready' | 'removed';
    size: 'low' | 'medium' | 'high' | null;
    region: string | null;
  };
  invited_at: string;
  updated_at: string;
}

export interface UiStepResult {
  id: string;
  name: string;
  kind: 'say' | 'form' | 'access-check' | 'provision' | 'script' | 'desktop';
  status: 'pending' | 'working' | 'waiting' | 'done' | 'failed';
  attempts: number;
  started_at: string | null;
  finished_at: string | null;
  reports: Record<string, string>;
  failure: string | null;
}

export interface UiRunRecord {
  customer_guid: string;
  status: 'waiting' | 'working' | 'failed' | 'finished';
  workflow: { id: string; version: number };
  waiting_for: {
    step: string;
    wants: 'form' | 'yes';
    says: string;
    form: UiFormTemplate | null;
    access_grant_address: string | null;
  } | null;
  steps: UiStepResult[];
}

export interface UiDesktopToken {
  desktop_address: string;
  session: 'office';
  token: string;
  expires_at: string;
}

export interface UiRemoval {
  customer_guid: string;
  status: string;
  steps: Array<{ id: string; status: string }>;
  access_removal_address: string | null;
}

export interface ProblemResponse {
  type: string;
  title: string;
  status: number;
  detail?: string;
}

function makeIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `orch-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Strips PII (email, name) and secrets/credentials (DesktopToken.token)
 * before returning tool results to the AI model context (SOW W31, W51, A12, A34, G-05).
 */
export function sanitizeToolResultForModel(operationId: string, result: unknown): unknown {
  if (typeof result !== 'object' || result === null) {
    return result;
  }
  const row = result as Record<string, any>;
  const summary = (c: UiCustomerRecord) => ({
    customer_guid: c.customer_guid,
    status: c.status,
    step: c.step,
    run_status: c.run_status,
    office_state: c.office?.state,
  });
  switch (operationId) {
    case 'list_customers':
      return { customers: row.customers.map(summary) };
    case 'get_customer':
    case 'create_customer':
      return summary(result as UiCustomerRecord);
    case 'get_desktop':
      return { desktop_ready: true };
    case 'get_run':
    case 'answer_step':
    case 'continue_run':
      return { status: row.status, step: row.waiting_for?.step, waiting: row.waiting_for?.wants };
    case 'get_office_report':
      return { status: row.status, machine: row.machine?.state, backup: row.backup?.state };
    case 'get_office_job':
    case 'start_office_job':
      return { status: row.status, job: row.job };
    case 'list_templates':
      return { templates: row.templates.map((t: any) => ({ kind: t.kind, id: t.id, version: t.version })) };
    case 'get_template':
    case 'register_template':
      return { kind: row.kind, id: row.id, version: row.version };
    default:
      return { status: row.status ?? 'received' };
  }
}

export class OrchApiClient {
  private readonly retryKeys = new Map<string,string>();
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly onDesktop?: (token: UiDesktopToken) => void,
  ) {}

  async callOperation<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    useIdempotency = false,
    deadline?: AbortSignal,
  ): Promise<T> {
    const base = this.baseUrl.replace(/\/+$/, '');
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    const intent = method + ':' + path + ':' + JSON.stringify(body ?? null);
    if (useIdempotency) {
      const key = this.retryKeys.get(intent) ?? makeIdempotencyKey();
      this.retryKeys.set(intent,key);
      headers['Idempotency-Key'] = key;
    }

    const res = await fetch(`${base}${path}`, {
      method,
      signal: deadline ? AbortSignal.any([deadline, AbortSignal.timeout(26000)]) : AbortSignal.timeout(26000),
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed: unknown = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { if (res.ok) throw new Error('Invalid server response. Please retry.'); }
    if (useIdempotency && (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429)))
      this.retryKeys.delete(intent);
    if (!res.ok) {
      const prob = parsed as ProblemResponse | null;
      throw new Error(prob?.title ? `${prob.type}: ${prob.title}` : `HTTP ${res.status}`);
    }
    return parsed as T;
  }

  async executeGeneratedTool(tool: OpenApiToolSpec, args: Record<string, unknown>, deadline?: AbortSignal): Promise<unknown> {
    if (tool.method !== 'GET' || tool.operationId === 'get_desktop')
      return {
        requires_confirmation: true,
        instruction: 'Use the visible controls. Never provide form answers or approval in chat.',
      };
    const raw = await this.invokeGenerated<unknown>(tool.operationId, args, undefined, deadline);
    return sanitizeToolResultForModel(tool.operationId, raw);
  }

  // Trusted page controls call the exact same generated OpenAPI operation
  // definitions as the model. This method is not exposed to the model loop.
  private invokeGenerated<T>(id:string, args:Record<string,unknown>={}, body?:unknown, deadline?:AbortSignal):Promise<T> {
    const spec=(generated as OpenApiToolSpec[]).find(t=>t.operationId===id);
    if(!spec) throw new Error('Unknown Orch operation');
    let path=spec.path;
    for(const p of spec.pathParameters){
      const value=args[p.name];
      if(typeof value!=='string'||!value||value==='.'||value==='..')throw new Error('Missing or invalid operation parameter');
      path=path.replace('{'+p.name+'}',encodeURIComponent(value));
    }
    return this.callOperation<T>(spec.method,path,spec.method==='GET'?undefined:body,spec.requiresIdempotencyKey,deadline);
  }
  listCustomers():Promise<{customers:UiCustomerRecord[]}> {return this.invokeGenerated('list_customers');}
  createCustomer(payload:{name:string;email:string;workflow:string}):Promise<UiCustomerRecord> {return this.invokeGenerated('create_customer',{},payload);}
  getCustomer(customerGuid:string):Promise<Record<string,unknown>> {return this.invokeGenerated('get_customer',{customer_guid:customerGuid});}
  getRun(customerGuid:string):Promise<UiRunRecord> {return this.invokeGenerated('get_run',{customer_guid:customerGuid});}
  answerStep(customerGuid:string,payload:{step:string;answers:Record<string,string|boolean>|null;yes:boolean|null}):Promise<UiRunRecord> {return this.invokeGenerated('answer_step',{customer_guid:customerGuid},payload);}
  continueRun(customerGuid:string):Promise<UiRunRecord> {return this.invokeGenerated('continue_run',{customer_guid:customerGuid});}
  getDesktop(customerGuid:string):Promise<UiDesktopToken> {return this.invokeGenerated('get_desktop',{customer_guid:customerGuid});}
  getReport(customerGuid:string):Promise<Record<string,unknown>> {return this.invokeGenerated('get_office_report',{customer_guid:customerGuid});}
  startJob(customerGuid:string,job:'check'|'update'|'restart'):Promise<Record<string,unknown>> {return this.invokeGenerated('start_office_job',{customer_guid:customerGuid},{job});}
  getJob(customerGuid:string,id:string):Promise<Record<string,unknown>> {return this.invokeGenerated('get_office_job',{customer_guid:customerGuid,job_guid:id});}
  removeOffice(customerGuid:string):Promise<UiRemoval> {return this.invokeGenerated('remove_office',{customer_guid:customerGuid},{yes:true});}
  listTemplates():Promise<{templates:Record<string,unknown>[]}> {return this.invokeGenerated('list_templates');}
  getTemplate(id:string):Promise<Record<string,unknown>> {return this.invokeGenerated('get_template',{template_guid:id});}
  registerTemplate(kind:'workflow'|'form'|'script',template:unknown):Promise<Record<string,unknown>> {return this.invokeGenerated('register_template',{},{kind,template});}
}
