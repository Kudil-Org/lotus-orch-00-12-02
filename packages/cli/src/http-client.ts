// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { uuidv7 } from '@lotus-orch/shared';
import type {
  CustomerList,
  CustomerRecord,
  OfficeJob,
  OfficeJobKind,
  OfficeReport,
  Problem,
  TemplateKind,
  TemplateRecord,
} from '@lotus-orch/shared';

export class OrchCliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrchCliError';
  }
}

export class OrchHttpClient {
  constructor(
    private readonly endpoint: string,
    private readonly token: string,
  ) {}

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    useIdempotency = false,
  ): Promise<T> {
    const base = this.endpoint.replace(/\/+$/, '');
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (useIdempotency) {
      headers['Idempotency-Key'] = uuidv7();
    }

    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      signal: AbortSignal.timeout(30000),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    if (!res.ok) {
      const prob = parsed as Partial<Problem> | null;
      const msg = prob?.type ? `${prob.type}: ${prob.title ?? res.statusText}` : `HTTP ${res.status}`;
      throw new OrchCliError(msg);
    }

    return parsed as T;
  }

  registerTemplate(kind: TemplateKind, template: unknown): Promise<TemplateRecord> {
    return this.request<TemplateRecord>('POST', '/office/orch/templates', { kind, template });
  }

  inviteCustomer(name: string, email: string, workflow: string): Promise<CustomerRecord> {
    return this.request<CustomerRecord>('POST', '/office/orch/customers', { name, email, workflow }, true);
  }

  async assertOperator(): Promise<void> {
    const response = await this.request<{ templates: unknown[] }>('GET', '/office/orch/templates');
    if (!Array.isArray(response.templates)) throw new OrchCliError('Operator access could not be verified.');
  }

  listCustomers(): Promise<CustomerList> {
    return this.request<CustomerList>('GET', '/office/orch/customers');
  }

  startJob(customerGuid: string, job: OfficeJobKind): Promise<OfficeJob> {
    return this.request<OfficeJob>('POST', `/office/orch/customers/${customerGuid}/jobs`, { job }, true);
  }

  getJob(customerGuid: string, jobGuid: string): Promise<OfficeJob> {
    return this.request<OfficeJob>('GET', `/office/orch/customers/${customerGuid}/jobs/${jobGuid}`);
  }

  getReport(customerGuid: string): Promise<OfficeReport> {
    return this.request<OfficeReport>('GET', `/office/orch/customers/${customerGuid}/report`);
  }
}
