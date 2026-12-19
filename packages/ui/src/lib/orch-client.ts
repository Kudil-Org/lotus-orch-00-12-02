// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import type { UiFormTemplate } from './form-validator';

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
  if (operationId === 'get_desktop') {
    const d = result as UiDesktopToken;
    return {
      desktop_ready: true,
      desktop_address: d.desktop_address,
      expires_at: d.expires_at,
    };
  }
  if (operationId === 'list_customers') {
    const list = result as { customers: UiCustomerRecord[] };
    return {
      customers: list.customers.map((c) => ({
        customer_guid: c.customer_guid,
        status: c.status,
        workflow: c.workflow,
        step: c.step,
        run_status: c.run_status,
        office: c.office,
      })),
    };
  }
  if (operationId === 'get_customer' || operationId === 'create_customer') {
    const c = result as UiCustomerRecord;
    return {
      customer_guid: c.customer_guid,
      status: c.status,
      workflow: c.workflow,
      step: c.step,
      run_status: c.run_status,
      office: c.office,
    };
  }
  return result;
}

export class OrchApiClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
  ) {}

  async callOperation<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    useIdempotency = false,
  ): Promise<T> {
    const base = this.baseUrl.replace(/\/+$/, '');
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (useIdempotency) {
      headers['Idempotency-Key'] = makeIdempotencyKey();
    }

    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const parsed = text ? (JSON.parse(text) as unknown) : null;
    if (!res.ok) {
      const prob = parsed as ProblemResponse | null;
      throw new Error(prob?.title ? `${prob.type}: ${prob.title}` : `HTTP ${res.status}`);
    }
    return parsed as T;
  }

  async executeGeneratedTool(
    tool: OpenApiToolSpec,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    let resolvedPath = tool.path;
    for (const p of tool.pathParameters) {
      const val = args[p.name];
      if (typeof val !== 'string' || !val) {
        throw new Error(`Missing required parameter "${p.name}".`);
      }
      resolvedPath = resolvedPath.replace(`{${p.name}}`, encodeURIComponent(val));
    }
    const raw = await this.callOperation<unknown>(
      tool.method,
      resolvedPath,
      args.body,
      tool.requiresIdempotencyKey,
    );
    return sanitizeToolResultForModel(tool.operationId, raw);
  }

  listCustomers(): Promise<{ customers: UiCustomerRecord[] }> {
    return this.callOperation('GET', '/office/orch/customers');
  }

  createCustomer(payload: {
    name: string;
    email: string;
    workflow: string;
  }): Promise<UiCustomerRecord> {
    return this.callOperation('POST', '/office/orch/customers', payload, true);
  }

  getRun(customerGuid: string): Promise<UiRunRecord> {
    return this.callOperation('GET', `/office/orch/customers/${customerGuid}/run`);
  }

  answerStep(
    customerGuid: string,
    payload: { step: string; answers: Record<string, string | boolean> | null; yes: boolean | null },
  ): Promise<UiRunRecord> {
    return this.callOperation(
      'POST',
      `/office/orch/customers/${customerGuid}/run/answers`,
      payload,
      true,
    );
  }

  continueRun(customerGuid: string): Promise<UiRunRecord> {
    return this.callOperation(
      'POST',
      `/office/orch/customers/${customerGuid}/run/continuation`,
      undefined,
      true,
    );
  }

  getDesktop(customerGuid: string): Promise<UiDesktopToken> {
    return this.callOperation('GET', `/office/orch/customers/${customerGuid}/desktop`);
  }

  getReport(customerGuid: string): Promise<Record<string, unknown>> {
    return this.callOperation('GET', `/office/orch/customers/${customerGuid}/report`);
  }

  startJob(customerGuid: string, job: 'check' | 'update' | 'restart'): Promise<Record<string, unknown>> {
    return this.callOperation(
      'POST',
      `/office/orch/customers/${customerGuid}/jobs`,
      { job },
      true,
    );
  }

  removeOffice(customerGuid: string): Promise<UiRemoval> {
    return this.callOperation(
      'POST',
      `/office/orch/customers/${customerGuid}/removal`,
      { yes: true },
      true,
    );
  }
}
