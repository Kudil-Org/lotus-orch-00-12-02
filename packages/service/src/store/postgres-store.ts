// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import type { Pool, PoolClient } from 'pg';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { OrchProblemError } from '@lotus-orch/shared';
import type { WindmillDispatch } from './types.js';
import type { WindmillClient } from '../windmill/client.js';
import type { ExecutionState } from './types.js';
import type {
  CustomerRecord,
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
  private readonly scope = new AsyncLocalStorage<PoolClient>();
  constructor(private readonly db: Pool, private readonly journalDb: Pool = db) {}
  private get pool() {
    return this.scope.getStore() ?? this.db;
  }

  async atomic<T>(key: string, work: () => Promise<T>): Promise<T> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout = '3s'");
      await client.query(
        "SELECT pg_advisory_xact_lock_shared(hashtextextended('orch:provider-teardown', 0))",
      );
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
      const result = await this.scope.run(client, work);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async isTeardownFrozen(): Promise<boolean> {
    const result = await this.pool.query('SELECT frozen FROM provider_lifecycle WHERE singleton=true');
    if (result.rows.length !== 1) throw new Error('Provider lifecycle gate is missing.');
    return result.rows[0].frozen !== false;
  }

  async lockCustomer(id: string) {
    await this.pool.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [id]);
  }

  async lockIdempotency(sub: string, op: string, key: string) {
    await this.pool.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(['idempotency',sub,op,key])]);
  }

  async progress(id: string): Promise<ExecutionState> {
    const res = await this.pool.query('SELECT progress FROM execution_state WHERE customer_guid=$1', [id]);
    return res.rows[0]?.progress ?? {};
  }
  async saveProgress(id: string, state: ExecutionState) {
    await this.pool.query(
      'INSERT INTO execution_state(customer_guid,progress) VALUES ($1,$2) ON CONFLICT (customer_guid) DO UPDATE SET progress=EXCLUDED.progress',
      [id, JSON.stringify(state)],
    );
  }

  async queueWindmill(task: WindmillDispatch): Promise<void> {
    const key = task.type + ':' + (task.type === 'start' ? task.payload.wake : task.wake);
    await this.pool.query('INSERT INTO windmill_dispatch(dispatch_key,payload) VALUES ($1,$2) ON CONFLICT DO NOTHING',
      [key, JSON.stringify(task)]);
  }

  // The receipt is durable independently of the request transaction. A lost response is NOT permission to send again.
  async externalEffect<T>(key: string, perform: () => Promise<T>, reconcile?: (startedAt:Date) => Promise<T | null>,scope?:string): Promise<T> {
    const inserted = await this.journalDb.query(
      'INSERT INTO external_effects(effect_key,customer_scope) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING effect_key', [key,scope??null]);
    let value: T;
    if (!inserted.rows.length) {
      const result = await this.journalDb.query('SELECT completed,result,started_at FROM external_effects WHERE effect_key=$1', [key]);
      const row = result.rows[0];
      if (row?.completed) value = row.result as T;
      else {
        const recovered = reconcile ? await reconcile(new Date(row?.started_at ?? 0)).catch(() => null) : null;
        if (recovered === null) throw new OrchProblemError('part-not-answering', 503,
          'A previous cloud request has an uncertain outcome. It must be reconciled before another is sent.');
        value = recovered;
        await this.journalDb.query('UPDATE external_effects SET completed=true,result=$2 WHERE effect_key=$1',
          [key, JSON.stringify(value ?? null)]);
      }
    } else {
      try {
        value = await perform();
      } catch (err) {
        // Explicit rejection cannot have created a resource. Network/unknown failures are retained.
        if (err instanceof Error && ['AccessDenied','AccessDeniedException','InvalidInstanceId','ValidationException','ValidationError','ThrottlingException','UsernameExistsException'].includes(err.name)) {
          await this.journalDb.query('DELETE FROM external_effects WHERE effect_key=$1 AND NOT completed', [key]);
          throw err;
        }
        throw new OrchProblemError('part-not-answering', 503, 'The cloud request outcome is uncertain. Recovery will reconcile it before retrying.');
      }
      await this.journalDb.query('UPDATE external_effects SET completed=true,result=$2 WHERE effect_key=$1',
        [key, JSON.stringify(value ?? null)]);
    }
    // Acknowledge only if the caller's *business* transaction commits.
    await this.pool.query('UPDATE external_effects SET acknowledged=true WHERE effect_key=$1', [key]);
    return value;
  }

  async hasPendingEffect(key:string) {
    const row=await this.journalDb.query('SELECT 1 FROM external_effects WHERE effect_key=$1 AND NOT completed',[key]);
    return row.rows.length>0;
  }
  async hasDueWork() {
    const row=await this.db.query(`SELECT EXISTS(SELECT 1 FROM windmill_dispatch WHERE available_at<=now() AND (lease_until IS NULL OR lease_until<now())) OR EXISTS(SELECT 1 FROM event_outbox) AS due`);
    return row.rows[0]?.due===true;
  }
  async backlogHealth() {
    const result=await this.db.query(`SELECT
      (SELECT count(*) FROM windmill_dispatch) AS dispatch,
      (SELECT count(*) FROM event_outbox) AS events,
      (SELECT count(*) FROM external_effects WHERE NOT acknowledged AND started_at<now()-interval '15 minutes') AS unresolved,
      GREATEST(0,COALESCE((SELECT extract(epoch from now()-min(created_at)) FROM windmill_dispatch),0),COALESCE((SELECT extract(epoch from now()-min(created_at)) FROM event_outbox),0)) AS oldest`);
    const row=result.rows[0];return {PendingDispatch:Number(row.dispatch),PendingEvents:Number(row.events),UnresolvedEffects:Number(row.unresolved),OldestPendingSeconds:Number(row.oldest)};
  }
  async pruneExpiredDesktopTokens() {
    // Expiry is already enforced at authentication. Keep recent expired rows for diagnosis; never prune effect receipts.
    await this.db.query(`DELETE FROM desktop_tokens WHERE token_hash IN (SELECT token_hash FROM desktop_tokens WHERE expires_at<now()-interval '7 days' ORDER BY expires_at LIMIT 500)`);
  }
  async hasUnresolvedEffect(scope:string) {
    const result=await this.pool.query('SELECT 1 FROM external_effects WHERE customer_scope=$1 AND NOT acknowledged LIMIT 1',[scope]);
    return result.rows.length>0;
  }

  async dispatchWindmill(windmill: WindmillClient, limit = 16) {
    const lease = randomUUID();
    const rows = await this.db.query(`WITH due AS (
       SELECT dispatch_key FROM windmill_dispatch WHERE available_at <= now()
       AND (lease_until IS NULL OR lease_until < now()) ORDER BY available_at LIMIT $1 FOR UPDATE SKIP LOCKED
     ) UPDATE windmill_dispatch d SET lease_until=now()+interval '90 seconds',lease_id=$2,attempts=d.attempts+1
       FROM due WHERE d.dispatch_key=due.dispatch_key RETURNING d.*`, [limit,lease]);
    for (let offset=0;offset<rows.rows.length;offset+=4) await Promise.all(rows.rows.slice(offset,offset+4).map(async row => {
      const task = row.payload as WindmillDispatch;
      const id = task.type === 'start' ? task.payload.customer_guid : task.customer;
      const wake = task.type === 'start' ? task.payload.wake : task.wake;
      const key = task.type === 'resume' || task.payload.purpose === 'step' ? 'wake' :
        task.payload.purpose === 'job' ? 'jobWake' : 'removalWake';
      try {
        // A replaced wake may not be replayed; duplicate starts use the same reference.
        const state = await this.progress(id);
        if (state[key] === wake) {
          if (task.type === 'start') {
            const result = await windmill.startWorkflow(task.payload);
            if (task.payload.purpose === 'step')
              await this.atomic(id, async () => {
                const current = await this.progress(id);
                if (current.wake !== wake) return;
                const run = await this.getRun(id);
                if (run) { run.windmill_job_id = result.jobId; await this.upsertRun(run); }
              });
          } else await windmill.resumeWorkflow(task.url, {step:task.step,answered:true});
        }
        await this.db.query('DELETE FROM windmill_dispatch WHERE dispatch_key=$1 AND lease_id=$2',[row.dispatch_key,lease]);
      } catch {
        await this.db.query(`UPDATE windmill_dispatch SET lease_until=NULL,lease_id=NULL,
          available_at=now()+ (LEAST(300, 5 * power(2, LEAST(attempts,6))) * interval '1 second')
          WHERE dispatch_key=$1 AND lease_id=$2`,[row.dispatch_key,lease]);
      }
    }));
  }

  async stalledCustomers(limit = 12): Promise<string[]> {
    const cutoff = Date.now() - 5 * 60000;
    const rows = await this.db.query(`SELECT c.customer_guid FROM customers c
      LEFT JOIN execution_state e ON e.customer_guid=c.customer_guid
      LEFT JOIN runs r ON r.customer_guid=c.customer_guid
      WHERE (c.status='onboarding' AND r.status='working' AND
        COALESCE((e.progress->>'wakeAt')::bigint,extract(epoch from r.updated_at)::bigint*1000) < $1)
      OR (EXISTS(SELECT 1 FROM office_jobs j WHERE j.customer_guid=c.customer_guid AND j.status='working') AND
        COALESCE((e.progress->>'jobWakeAt')::bigint,0) < $1)
      OR (c.status='leaving' AND EXISTS(SELECT 1 FROM removal_steps m WHERE m.customer_guid=c.customer_guid AND m.status='working') AND
        COALESCE((e.progress->>'removalWakeAt')::bigint,0) < $1)
      ORDER BY c.updated_at LIMIT $2`,[cutoff,limit]);
    return rows.rows.map(r => String(r.customer_guid));
  }

  async enqueue(id: string, event: unknown) {
    await this.pool.query(
      'INSERT INTO event_outbox(event_guid,payload) VALUES ($1,$2) ON CONFLICT DO NOTHING',
      [id, JSON.stringify(event)],
    );
  }
  async flush(send: (event: Record<string, unknown>) => Promise<void>) {
    return this.atomic('outbox', async () => {
      const rows = await this.pool.query(
        'SELECT event_guid,payload FROM event_outbox ORDER BY sequence LIMIT 5 FOR UPDATE',
      );
      for (const row of rows.rows) {
        await send(row.payload);
        await this.pool.query('DELETE FROM event_outbox WHERE event_guid=$1', [row.event_guid]);
      }
      return rows.rows.length === 5;
    });
  }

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

  async listCustomerRecords():Promise<CustomerRecord[]> {
    const rows=await this.pool.query(`SELECT c.customer_guid,c.name,c.email,c.status,c.workflow_id,c.workflow_version,c.invited_at,c.updated_at,
      r.current_step_id,r.status AS run_status,o.state AS office_state,o.size,o.region
      FROM customers c LEFT JOIN runs r ON r.customer_guid=c.customer_guid LEFT JOIN offices o ON o.customer_guid=c.customer_guid ORDER BY c.invited_at ASC`);
    return rows.rows.map(row=>({customer_guid:String(row.customer_guid),name:String(row.name),email:String(row.email),status:row.status,
      workflow:{id:String(row.workflow_id),version:Number(row.workflow_version)},step:row.current_step_id??null,run_status:row.run_status??null,
      office:{state:row.office_state??'none',size:row.size??null,region:row.region??null},invited_at:toIso(row.invited_at),updated_at:toIso(row.updated_at)}));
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
    const changed = await this.pool.query(
      `UPDATE customers
       SET cognito_sub = COALESCE(cognito_sub,$2), name = $3, status = $4, aws_account_id = $5, updated_at = $6
       WHERE customer_guid = $1 AND (cognito_sub IS NULL OR cognito_sub=$2)`,
      [
        customer.customer_guid,
        customer.cognito_sub,
        customer.name,
        customer.status,
        customer.aws_account_id,
        customer.updated_at,
      ],
    );
    if (!changed.rowCount) throw new Error('Customer identity cannot be reassigned.');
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
      `INSERT INTO offices (customer_guid, state, size, region, disk_gb, stack_name, instance_id, public_ip, desktop_name, certificate_until, made_at, installed_json, last_opened_at, failure, stack_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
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
         failure = EXCLUDED.failure, stack_id = EXCLUDED.stack_id`,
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
        office.stack_id ?? null,
      ],
    );
  }

  async saveDesktopToken(token: StoredDesktopToken): Promise<void> {
    await this.pool.query(
      'INSERT INTO desktop_tokens (token_hash, customer_guid, desktop_name, expires_at, created_at, instance_id) VALUES ($1, $2, $3, $4, $5, $6)',
      [token.token_hash, token.customer_guid, token.desktop_name, token.expires_at, token.created_at, token.instance_id ?? null],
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
      instance_id: row.instance_id == null ? null : String(row.instance_id),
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

  async saveFinalReport(customerGuid: string, report: OfficeReport, capturedAt: string): Promise<void> {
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
      stack_id: row.stack_id ? String(row.stack_id) : null,
      instance_id: row.instance_id ? String(row.instance_id) : null,
      public_ip: row.public_ip ? String(row.public_ip) : null,
      desktop_name: row.desktop_name ? String(row.desktop_name) : null,
      certificate_until: row.certificate_until
        ? row.certificate_until instanceof Date
          ? [
              row.certificate_until.getFullYear(),
              String(row.certificate_until.getMonth() + 1).padStart(2, '0'),
              String(row.certificate_until.getDate()).padStart(2, '0'),
            ].join('-')
          : String(row.certificate_until).slice(0, 10)
        : null,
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
