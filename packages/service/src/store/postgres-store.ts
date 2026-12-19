// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import type { Pool } from 'pg';
import type {
  FormTemplate,
  OfficeJob,
  OfficeReport,
  ScriptTemplate,
  StepResult,
  TemplateKind,
  TemplateRecord,
  WorkflowTemplate,
} from '@lotus-orch/shared';
import type {
  OrchStore,
  StepAttemptRecord,
  StoredCustomer,
  StoredDesktopToken,
  StoredIdempotency,
  StoredOffice,
  StoredRemovalStep,
  StoredRun,
} from './types.js';

function toIso(val: unknown): string {
  if (val instanceof Date) {
    return val.toISOString();
  }
  return String(val);
}

function toIsoNullable(val: unknown): string | null {
  if (val === null || val === undefined) {
    return null;
  }
  return toIso(val);
}

export class PostgresOrchStore implements OrchStore {
  constructor(private readonly pool: Pool) {}

  async getLatestTemplate(kind: TemplateKind, id: string): Promise<TemplateRecord | null> {
    const res = await this.pool.query(
      'SELECT template_guid, kind, id, version, fingerprint, registered_at, template_json FROM templates WHERE kind = $1 AND id = $2 ORDER BY version DESC LIMIT 1',
      [kind, id],
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    return row ? this.mapTemplateRow(row) : null;
  }

  async getTemplateByFingerprint(
    kind: TemplateKind,
    id: string,
    fingerprint: string,
  ): Promise<TemplateRecord | null> {
    const res = await this.pool.query(
      'SELECT template_guid, kind, id, version, fingerprint, registered_at, template_json FROM templates WHERE kind = $1 AND id = $2 AND fingerprint = $3 LIMIT 1',
      [kind, id, fingerprint],
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    return row ? this.mapTemplateRow(row) : null;
  }

  async getTemplateByGuid(templateGuid: string): Promise<TemplateRecord | null> {
    const res = await this.pool.query(
      'SELECT template_guid, kind, id, version, fingerprint, registered_at, template_json FROM templates WHERE template_guid = $1',
      [templateGuid],
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    return row ? this.mapTemplateRow(row) : null;
  }

  async listTemplates(): Promise<TemplateRecord[]> {
    const res = await this.pool.query(
      'SELECT template_guid, kind, id, version, fingerprint, registered_at, template_json FROM templates ORDER BY kind ASC, id ASC, version DESC',
    );
    return res.rows.map((r) => this.mapTemplateRow(r as Record<string, unknown>));
  }

  async insertTemplate(record: TemplateRecord): Promise<void> {
    await this.pool.query(
      'INSERT INTO templates (template_guid, kind, id, version, fingerprint, registered_at, template_json) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [
        record.template_guid,
        record.kind,
        record.id,
        record.version,
        record.fingerprint,
        record.registered_at,
        JSON.stringify(record.template),
      ],
    );
  }

  async getCustomerByGuid(customerGuid: string): Promise<StoredCustomer | null> {
    const res = await this.pool.query('SELECT * FROM customers WHERE customer_guid = $1', [customerGuid]);
    const row = res.rows[0] as Record<string, unknown> | undefined;
    return row ? this.mapCustomerRow(row) : null;
  }

  async getCustomerByEmail(email: string): Promise<StoredCustomer | null> {
    const res = await this.pool.query('SELECT * FROM customers WHERE LOWER(email) = LOWER($1)', [email]);
    const row = res.rows[0] as Record<string, unknown> | undefined;
    return row ? this.mapCustomerRow(row) : null;
  }

  async getCustomerByCognitoSub(sub: string): Promise<StoredCustomer | null> {
    const res = await this.pool.query('SELECT * FROM customers WHERE cognito_sub = $1', [sub]);
    const row = res.rows[0] as Record<string, unknown> | undefined;
    return row ? this.mapCustomerRow(row) : null;
  }

  async listCustomers(): Promise<StoredCustomer[]> {
    const res = await this.pool.query('SELECT * FROM customers ORDER BY invited_at ASC');
    return res.rows.map((r) => this.mapCustomerRow(r as Record<string, unknown>));
  }

  async insertCustomer(customer: StoredCustomer): Promise<void> {
    await this.pool.query(
      `INSERT INTO customers (customer_guid, cognito_sub, name, email, status, workflow_guid, workflow_id, workflow_version, external_id, aws_account_id, invited_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        customer.customer_guid,
        customer.cognito_sub,
        customer.name,
        customer.email,
        customer.status,
        customer.workflow_guid,
        customer.workflow_id,
        customer.workflow_version,
        customer.external_id,
        customer.aws_account_id,
        customer.invited_at,
        customer.updated_at,
      ],
    );
  }

  async updateCustomer(customer: StoredCustomer): Promise<void> {
    await this.pool.query(
      `UPDATE customers
       SET cognito_sub = $2, name = $3, status = $4, aws_account_id = $5, updated_at = $6
       WHERE customer_guid = $1`,
      [
        customer.customer_guid,
        customer.cognito_sub,
        customer.name,
        customer.status,
        customer.aws_account_id,
        customer.updated_at,
      ],
    );
  }

  async getRun(customerGuid: string): Promise<StoredRun | null> {
    const res = await this.pool.query('SELECT * FROM runs WHERE customer_guid = $1', [customerGuid]);
    const row = res.rows[0] as Record<string, unknown> | undefined;
    if (!row) {
      return null;
    }
    return {
      customer_guid: String(row.customer_guid),
      workflow_guid: String(row.workflow_guid),
      workflow_id: String(row.workflow_id),
      workflow_version: Number(row.workflow_version),
      status: row.status as StoredRun['status'],
      current_step_id: row.current_step_id ? String(row.current_step_id) : null,
      waiting_wants: (row.waiting_wants as 'form' | 'yes' | null) ?? null,
      pinned_forms: row.pinned_forms_json as Record<string, FormTemplate>,
      pinned_scripts: row.pinned_scripts_json as Record<string, ScriptTemplate>,
      windmill_job_id: row.windmill_job_id ? String(row.windmill_job_id) : null,
      windmill_resume_url: row.windmill_resume_url ? String(row.windmill_resume_url) : null,
      updated_at: toIso(row.updated_at),
    };
  }

  async upsertRun(run: StoredRun): Promise<void> {
    await this.pool.query(
      `INSERT INTO runs (customer_guid, workflow_guid, workflow_id, workflow_version, status, current_step_id, waiting_wants, pinned_forms_json, pinned_scripts_json, windmill_job_id, windmill_resume_url, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (customer_guid) DO UPDATE SET
         status = EXCLUDED.status,
         current_step_id = EXCLUDED.current_step_id,
         waiting_wants = EXCLUDED.waiting_wants,
         windmill_job_id = EXCLUDED.windmill_job_id,
         windmill_resume_url = EXCLUDED.windmill_resume_url,
         updated_at = EXCLUDED.updated_at`,
      [
        run.customer_guid,
        run.workflow_guid,
        run.workflow_id,
        run.workflow_version,
        run.status,
        run.current_step_id,
        run.waiting_wants,
        JSON.stringify(run.pinned_forms),
        JSON.stringify(run.pinned_scripts),
        run.windmill_job_id,
        run.windmill_resume_url,
        run.updated_at,
      ],
    );
  }

  async getStepStates(customerGuid: string): Promise<StepResult[]> {
    const res = await this.pool.query(
      'SELECT * FROM step_states WHERE customer_guid = $1 ORDER BY step_order ASC',
      [customerGuid],
    );
    return res.rows.map((r) => {
      const row = r as Record<string, unknown>;
      return {
        id: String(row.step_id),
        name: String(row.name),
        kind: row.kind as StepResult['kind'],
        status: row.status as StepResult['status'],
        attempts: Number(row.attempts),
        started_at: toIsoNullable(row.started_at),
        finished_at: toIsoNullable(row.finished_at),
        reports: (row.reports_json as Record<string, string>) ?? {},
        failure: row.failure ? String(row.failure) : null,
      };
    });
  }

  async initializeStepStates(customerGuid: string, workflow: WorkflowTemplate): Promise<void> {
    for (let idx = 0; idx < workflow.steps.length; idx++) {
      const step = workflow.steps[idx];
      if (!step) continue;
      await this.pool.query(
        `INSERT INTO step_states (customer_guid, step_order, step_id, name, kind, status, attempts, started_at, finished_at, reports_json, failure)
         VALUES ($1, $2, $3, $4, $5, 'pending', 0, NULL, NULL, '{}'::jsonb, NULL)
         ON CONFLICT (customer_guid, step_id) DO NOTHING`,
        [customerGuid, idx, step.id, step.name, step.kind],
      );
    }
  }

  async updateStepState(customerGuid: string, step: StepResult): Promise<void> {
    await this.pool.query(
      `UPDATE step_states
       SET status = $3, attempts = $4, started_at = $5, finished_at = $6, reports_json = $7, failure = $8
       WHERE customer_guid = $1 AND step_id = $2`,
      [
        customerGuid,
        step.id,
        step.status,
        step.attempts,
        step.started_at,
        step.finished_at,
        JSON.stringify(step.reports),
        step.failure,
      ],
    );
  }

  async appendStepAttempt(attempt: StepAttemptRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO step_attempts (customer_guid, step_id, attempt_number, status, reports_json, failure, recorded_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        attempt.customer_guid,
        attempt.step_id,
        attempt.attempt_number,
        attempt.status,
        JSON.stringify(attempt.reports),
        attempt.failure,
        attempt.recorded_at,
      ],
    );
  }

  async getStepAttempts(customerGuid: string, stepId?: string): Promise<StepAttemptRecord[]> {
    const res = stepId
      ? await this.pool.query(
          'SELECT * FROM step_attempts WHERE customer_guid = $1 AND step_id = $2 ORDER BY attempt_id ASC',
          [customerGuid, stepId],
        )
      : await this.pool.query(
          'SELECT * FROM step_attempts WHERE customer_guid = $1 ORDER BY attempt_id ASC',
          [customerGuid],
        );
    return res.rows.map((r) => {
      const row = r as Record<string, unknown>;
      return {
        customer_guid: String(row.customer_guid),
        step_id: String(row.step_id),
        attempt_number: Number(row.attempt_number),
        status: row.status as StepAttemptRecord['status'],
        reports: (row.reports_json as Record<string, string>) ?? {},
        failure: row.failure ? String(row.failure) : null,
        recorded_at: toIso(row.recorded_at),
      };
    });
  }

  async saveFormAnswers(
    customerGuid: string,
    stepId: string,
    answers: Record<string, string | boolean>,
    answeredAt: string,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO form_answers (customer_guid, step_id, answers_json, answered_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (customer_guid, step_id) DO UPDATE SET
         answers_json = EXCLUDED.answers_json,
         answered_at = EXCLUDED.answered_at`,
      [customerGuid, stepId, JSON.stringify(answers), answeredAt],
    );
  }

  async getFormAnswers(
    customerGuid: string,
    stepId: string,
  ): Promise<Record<string, string | boolean> | null> {
    const res = await this.pool.query(
      'SELECT answers_json FROM form_answers WHERE customer_guid = $1 AND step_id = $2',
      [customerGuid, stepId],
    );
    const row = res.rows[0] as { answers_json: Record<string, string | boolean> } | undefined;
    return row ? row.answers_json : null;
  }

  async getOffice(customerGuid: string): Promise<StoredOffice | null> {
    const res = await this.pool.query('SELECT * FROM offices WHERE customer_guid = $1', [customerGuid]);
    const row = res.rows[0] as Record<string, unknown> | undefined;
    return row ? this.mapOfficeRow(row) : null;
  }

  async listOffices(): Promise<StoredOffice[]> {
    const res = await this.pool.query('SELECT * FROM offices');
    return res.rows.map((r) => this.mapOfficeRow(r as Record<string, unknown>));
  }

  async upsertOffice(office: StoredOffice): Promise<void> {
    await this.pool.query(
      `INSERT INTO offices (customer_guid, state, size, region, disk_gb, stack_name, instance_id, public_ip, desktop_name, certificate_until, made_at, installed_json, last_opened_at, failure)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       ON CONFLICT (customer_guid) DO UPDATE SET
         state = EXCLUDED.state,
         size = EXCLUDED.size,
         region = EXCLUDED.region,
         disk_gb = EXCLUDED.disk_gb,
         stack_name = EXCLUDED.stack_name,
         instance_id = EXCLUDED.instance_id,
         public_ip = EXCLUDED.public_ip,
         desktop_name = EXCLUDED.desktop_name,
         certificate_until = EXCLUDED.certificate_until,
         made_at = EXCLUDED.made_at,
         installed_json = EXCLUDED.installed_json,
         last_opened_at = EXCLUDED.last_opened_at,
         failure = EXCLUDED.failure`,
      [
        office.customer_guid,
        office.state,
        office.size,
        office.region,
        office.disk_gb,
        office.stack_name,
        office.instance_id,
        office.public_ip,
        office.desktop_name,
        office.certificate_until,
        office.made_at,
        office.installed ? JSON.stringify(office.installed) : null,
        office.last_opened_at,
        office.failure,
      ],
    );
  }

  async saveDesktopToken(token: StoredDesktopToken): Promise<void> {
    await this.pool.query(
      'INSERT INTO desktop_tokens (token_hash, customer_guid, desktop_name, expires_at, created_at) VALUES ($1, $2, $3, $4, $5)',
      [token.token_hash, token.customer_guid, token.desktop_name, token.expires_at, token.created_at],
    );
  }

  async getDesktopToken(tokenHash: string): Promise<StoredDesktopToken | null> {
    const res = await this.pool.query('SELECT * FROM desktop_tokens WHERE token_hash = $1', [tokenHash]);
    const row = res.rows[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      token_hash: String(row.token_hash),
      customer_guid: String(row.customer_guid),
      desktop_name: String(row.desktop_name),
      expires_at: toIso(row.expires_at),
      created_at: toIso(row.created_at),
    };
  }

  async createOfficeJob(job: OfficeJob & { ssm_command_id?: string | null }): Promise<void> {
    await this.pool.query(
      `INSERT INTO office_jobs (job_guid, customer_guid, job, status, script_id, script_version, ssm_command_id, started_at, finished_at, reports_json, failure)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        job.job_guid,
        job.customer_guid,
        job.job,
        job.status,
        job.script?.id ?? null,
        job.script?.version ?? null,
        job.ssm_command_id ?? null,
        job.started_at,
        job.finished_at,
        JSON.stringify(job.reports),
        job.failure,
      ],
    );
  }

  async updateOfficeJob(job: OfficeJob & { ssm_command_id?: string | null }): Promise<void> {
    await this.pool.query(
      `UPDATE office_jobs
       SET status = $2, ssm_command_id = COALESCE($3, ssm_command_id), finished_at = $4, reports_json = $5, failure = $6
       WHERE job_guid = $1`,
      [
        job.job_guid,
        job.status,
        job.ssm_command_id ?? null,
        job.finished_at,
        JSON.stringify(job.reports),
        job.failure,
      ],
    );
  }

  async getOfficeJob(customerGuid: string, jobGuid: string): Promise<OfficeJob | null> {
    const res = await this.pool.query(
      'SELECT * FROM office_jobs WHERE customer_guid = $1 AND job_guid = $2',
      [customerGuid, jobGuid],
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    return row ? this.mapJobRow(row) : null;
  }

  async getActiveOfficeJob(customerGuid: string): Promise<OfficeJob | null> {
    const res = await this.pool.query(
      "SELECT * FROM office_jobs WHERE customer_guid = $1 AND status = 'working' ORDER BY started_at DESC LIMIT 1",
      [customerGuid],
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    return row ? this.mapJobRow(row) : null;
  }

  async getLatestCheckJob(customerGuid: string): Promise<OfficeJob | null> {
    const res = await this.pool.query(
      "SELECT * FROM office_jobs WHERE customer_guid = $1 AND job IN ('check', 'restart') AND status IN ('done', 'failed') ORDER BY finished_at DESC LIMIT 1",
      [customerGuid],
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    return row ? this.mapJobRow(row) : null;
  }

  async getRemovalSteps(customerGuid: string): Promise<StoredRemovalStep[]> {
    const res = await this.pool.query(
      'SELECT * FROM removal_steps WHERE customer_guid = $1 ORDER BY step_order ASC',
      [customerGuid],
    );
    return res.rows.map((r) => {
      const row = r as Record<string, unknown>;
      return {
        customer_guid: String(row.customer_guid),
        step_order: Number(row.step_order),
        id: row.step_id as StoredRemovalStep['id'],
        status: row.status as StoredRemovalStep['status'],
        updated_at: toIso(row.updated_at),
      };
    });
  }

  async upsertRemovalSteps(customerGuid: string, steps: StoredRemovalStep[]): Promise<void> {
    for (const s of steps) {
      await this.pool.query(
        `INSERT INTO removal_steps (customer_guid, step_order, step_id, status, updated_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (customer_guid, step_id) DO UPDATE SET
           status = EXCLUDED.status,
           updated_at = EXCLUDED.updated_at`,
        [customerGuid, s.step_order, s.id, s.status, s.updated_at],
      );
    }
  }

  async saveFinalReport(
    customerGuid: string,
    report: OfficeReport,
    capturedAt: string,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO final_reports (customer_guid, report_json, captured_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (customer_guid) DO NOTHING`,
      [customerGuid, JSON.stringify(report), capturedAt],
    );
  }

  async getFinalReport(customerGuid: string): Promise<OfficeReport | null> {
    const res = await this.pool.query('SELECT report_json FROM final_reports WHERE customer_guid = $1', [
      customerGuid,
    ]);
    const row = res.rows[0] as { report_json: OfficeReport } | undefined;
    return row ? row.report_json : null;
  }

  async getIdempotency(
    callerSub: string,
    operationId: string,
    key: string,
  ): Promise<StoredIdempotency | null> {
    const res = await this.pool.query(
      'SELECT * FROM idempotency_keys WHERE caller_sub = $1 AND operation_id = $2 AND idempotency_key = $3',
      [callerSub, operationId, key],
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      caller_sub: String(row.caller_sub),
      operation_id: String(row.operation_id),
      idempotency_key: String(row.idempotency_key),
      request_hash: String(row.request_hash),
      status_code: Number(row.status_code),
      response_json: row.response_json,
    };
  }

  async saveIdempotency(record: StoredIdempotency): Promise<void> {
    await this.pool.query(
      `INSERT INTO idempotency_keys (caller_sub, operation_id, idempotency_key, request_hash, status_code, response_json, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (caller_sub, operation_id, idempotency_key) DO NOTHING`,
      [
        record.caller_sub,
        record.operation_id,
        record.idempotency_key,
        record.request_hash,
        record.status_code,
        JSON.stringify(record.response_json),
        new Date().toISOString(),
      ],
    );
  }

  private mapTemplateRow(row: Record<string, unknown>): TemplateRecord {
    return {
      template_guid: String(row.template_guid),
      kind: row.kind as TemplateKind,
      id: String(row.id),
      version: Number(row.version),
      fingerprint: String(row.fingerprint),
      registered_at: toIso(row.registered_at),
      template: row.template_json as Record<string, unknown>,
    };
  }

  private mapCustomerRow(row: Record<string, unknown>): StoredCustomer {
    return {
      customer_guid: String(row.customer_guid),
      cognito_sub: row.cognito_sub ? String(row.cognito_sub) : null,
      name: String(row.name),
      email: String(row.email),
      status: row.status as StoredCustomer['status'],
      workflow_guid: String(row.workflow_guid),
      workflow_id: String(row.workflow_id),
      workflow_version: Number(row.workflow_version),
      external_id: String(row.external_id),
      aws_account_id: row.aws_account_id ? String(row.aws_account_id) : null,
      invited_at: toIso(row.invited_at),
      updated_at: toIso(row.updated_at),
    };
  }

  private mapOfficeRow(row: Record<string, unknown>): StoredOffice {
    return {
      customer_guid: String(row.customer_guid),
      state: row.state as StoredOffice['state'],
      size: (row.size as StoredOffice['size']) ?? null,
      region: row.region ? String(row.region) : null,
      disk_gb: row.disk_gb !== null && row.disk_gb !== undefined ? Number(row.disk_gb) : null,
      stack_name: row.stack_name ? String(row.stack_name) : null,
      instance_id: row.instance_id ? String(row.instance_id) : null,
      public_ip: row.public_ip ? String(row.public_ip) : null,
      desktop_name: row.desktop_name ? String(row.desktop_name) : null,
      certificate_until: row.certificate_until ? String(row.certificate_until).slice(0, 10) : null,
      made_at: toIsoNullable(row.made_at),
      installed: (row.installed_json as OfficeReport['installed']) ?? null,
      last_opened_at: toIsoNullable(row.last_opened_at),
      failure: row.failure ? String(row.failure) : null,
    };
  }

  private mapJobRow(row: Record<string, unknown>): OfficeJob {
    return {
      job_guid: String(row.job_guid),
      customer_guid: String(row.customer_guid),
      job: row.job as OfficeJob['job'],
      status: row.status as OfficeJob['status'],
      script:
        row.script_id && row.script_version
          ? { id: String(row.script_id), version: Number(row.script_version) }
          : null,
      started_at: toIso(row.started_at),
      finished_at: toIsoNullable(row.finished_at),
      reports: (row.reports_json as Record<string, string>) ?? {},
      failure: row.failure ? String(row.failure) : null,
    };
  }
}
