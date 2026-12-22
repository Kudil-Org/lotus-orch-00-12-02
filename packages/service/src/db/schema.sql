-- Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
-- Orch working database schema in PostgreSQL 18.7 (database: orch, separate from Windmill).

CREATE TABLE IF NOT EXISTS templates (
    template_guid  UUID PRIMARY KEY,
    kind           TEXT NOT NULL CHECK (kind IN ('workflow', 'form', 'script')),
    id             TEXT NOT NULL,
    version        INTEGER NOT NULL CHECK (version >= 1),
    fingerprint    TEXT NOT NULL,
    registered_at  TIMESTAMPTZ NOT NULL,
    template_json  JSONB NOT NULL,
    UNIQUE (kind, id, version)
);

CREATE INDEX IF NOT EXISTS idx_templates_kind_id_ver ON templates (kind, id, version DESC);

CREATE TABLE IF NOT EXISTS customers (
    customer_guid      UUID PRIMARY KEY,
    cognito_sub        TEXT UNIQUE,
    name               TEXT NOT NULL,
    email              TEXT NOT NULL UNIQUE,
    status             TEXT NOT NULL CHECK (status IN ('invited', 'onboarding', 'ready', 'leaving', 'left')),
    workflow_guid      UUID NOT NULL REFERENCES templates(template_guid),
    workflow_id        TEXT NOT NULL,
    workflow_version   INTEGER NOT NULL,
    external_id        TEXT NOT NULL UNIQUE,
    aws_account_id     TEXT,
    invited_at         TIMESTAMPTZ NOT NULL,
    updated_at         TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
    customer_guid       UUID PRIMARY KEY REFERENCES customers(customer_guid),
    workflow_guid       UUID NOT NULL REFERENCES templates(template_guid),
    workflow_id         TEXT NOT NULL,
    workflow_version    INTEGER NOT NULL,
    status              TEXT NOT NULL CHECK (status IN ('waiting', 'working', 'failed', 'finished')),
    current_step_id     TEXT,
    waiting_wants       TEXT CHECK (waiting_wants IN ('form', 'yes')),
    pinned_forms_json   JSONB NOT NULL,
    pinned_scripts_json JSONB NOT NULL,
    windmill_job_id     TEXT,
    windmill_resume_url TEXT,
    updated_at          TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS step_states (
    customer_guid  UUID NOT NULL REFERENCES customers(customer_guid),
    step_order     INTEGER NOT NULL,
    step_id        TEXT NOT NULL,
    name           TEXT NOT NULL,
    kind           TEXT NOT NULL CHECK (kind IN ('say', 'form', 'access-check', 'provision', 'script', 'desktop')),
    status         TEXT NOT NULL CHECK (status IN ('pending', 'working', 'waiting', 'done', 'failed')),
    attempts       INTEGER NOT NULL DEFAULT 0,
    started_at     TIMESTAMPTZ,
    finished_at    TIMESTAMPTZ,
    reports_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
    failure        TEXT,
    PRIMARY KEY (customer_guid, step_id)
);

CREATE TABLE IF NOT EXISTS step_attempts (
    attempt_id     BIGSERIAL PRIMARY KEY,
    customer_guid  UUID NOT NULL REFERENCES customers(customer_guid),
    step_id        TEXT NOT NULL,
    attempt_number INTEGER NOT NULL,
    status         TEXT NOT NULL CHECK (status IN ('working', 'waiting', 'done', 'failed')),
    reports_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
    failure        TEXT,
    recorded_at    TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS form_answers (
    customer_guid  UUID NOT NULL REFERENCES customers(customer_guid),
    step_id        TEXT NOT NULL,
    answers_json   JSONB NOT NULL,
    answered_at    TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (customer_guid, step_id)
);

CREATE TABLE IF NOT EXISTS offices (
    customer_guid     UUID PRIMARY KEY REFERENCES customers(customer_guid),
    state             TEXT NOT NULL CHECK (state IN ('none', 'making', 'installing', 'ready', 'removed')),
    size              TEXT CHECK (size IN ('low', 'medium', 'high')),
    region            TEXT,
    disk_gb           INTEGER,
    stack_name        TEXT,
    instance_id       TEXT,
    public_ip         TEXT,
    desktop_name      TEXT,
    certificate_until DATE,
    made_at           TIMESTAMPTZ,
    installed_json    JSONB,
    last_opened_at    TIMESTAMPTZ,
    failure           TEXT
);

ALTER TABLE offices ADD COLUMN IF NOT EXISTS stack_id TEXT;

CREATE TABLE IF NOT EXISTS desktop_tokens (
    token_hash     TEXT PRIMARY KEY,
    customer_guid  UUID NOT NULL REFERENCES customers(customer_guid),
    desktop_name   TEXT NOT NULL,
    expires_at     TIMESTAMPTZ NOT NULL,
    created_at     TIMESTAMPTZ NOT NULL
);

ALTER TABLE desktop_tokens ADD COLUMN IF NOT EXISTS instance_id TEXT;
CREATE INDEX IF NOT EXISTS desktop_tokens_expiry ON desktop_tokens(expires_at);

CREATE TABLE IF NOT EXISTS office_jobs (
    job_guid       UUID PRIMARY KEY,
    customer_guid  UUID NOT NULL REFERENCES customers(customer_guid),
    job            TEXT NOT NULL CHECK (job IN ('check', 'update', 'restart')),
    status         TEXT NOT NULL CHECK (status IN ('working', 'done', 'failed')),
    script_id      TEXT,
    script_version INTEGER,
    ssm_command_id TEXT,
    started_at     TIMESTAMPTZ NOT NULL,
    finished_at    TIMESTAMPTZ,
    reports_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
    failure        TEXT
);

CREATE INDEX IF NOT EXISTS idx_office_jobs_customer_started ON office_jobs (customer_guid, started_at DESC);

CREATE TABLE IF NOT EXISTS removal_steps (
    customer_guid  UUID NOT NULL REFERENCES customers(customer_guid),
    step_order     INTEGER NOT NULL,
    step_id        TEXT NOT NULL CHECK (step_id IN ('last-report', 'remove-machine', 'remove-name', 'remove-access', 'finish')),
    status         TEXT NOT NULL CHECK (status IN ('pending', 'working', 'waiting', 'done', 'failed')),
    updated_at     TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (customer_guid, step_id)
);

CREATE TABLE IF NOT EXISTS final_reports (
    customer_guid  UUID PRIMARY KEY REFERENCES customers(customer_guid),
    report_json    JSONB NOT NULL,
    captured_at    TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
    caller_sub      TEXT NOT NULL,
    operation_id    TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    request_hash    TEXT NOT NULL,
    status_code     INTEGER NOT NULL,
    response_json   JSONB NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (caller_sub, operation_id, idempotency_key)
);

-- Provider lifecycle gate. All API transactions acquire a shared lock before
-- reading this row. The private teardown SQL uses its exclusive counterpart.
CREATE TABLE IF NOT EXISTS provider_lifecycle (
  singleton BOOLEAN PRIMARY KEY CHECK (singleton),
  frozen BOOLEAN NOT NULL DEFAULT false
);
INSERT INTO provider_lifecycle(singleton, frozen) VALUES (true, false)
  ON CONFLICT (singleton) DO NOTHING;

-- Stored separately from customer-visible records. One row per customer.
CREATE TABLE IF NOT EXISTS execution_state (
  customer_guid UUID PRIMARY KEY REFERENCES customers(customer_guid),
  progress JSONB NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS one_working_job ON office_jobs(customer_guid) WHERE status='working';
CREATE UNIQUE INDEX IF NOT EXISTS unique_desktop ON offices(desktop_name) WHERE desktop_name IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS customer_address ON customers(lower(email));
CREATE TABLE IF NOT EXISTS event_outbox (
  sequence BIGSERIAL PRIMARY KEY,
  event_guid UUID UNIQUE NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Durable dispatch is committed with business state; separate worker leases tasks after commit.
CREATE TABLE IF NOT EXISTS windmill_dispatch (
  dispatch_key TEXT PRIMARY KEY,
  payload JSONB NOT NULL,
  available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  lease_until TIMESTAMPTZ,
  lease_id UUID,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS windmill_dispatch_due ON windmill_dispatch(available_at, lease_until);
-- This independent journal is deliberately not FK-bound to an uncommitted customer.
-- A pending or unacknowledged effect blocks teardown, even if the business transaction rolled back.
CREATE TABLE IF NOT EXISTS external_effects (
  effect_key TEXT PRIMARY KEY,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed BOOLEAN NOT NULL DEFAULT false,
  result JSONB,
  acknowledged BOOLEAN NOT NULL DEFAULT false
);
ALTER TABLE external_effects ADD COLUMN IF NOT EXISTS customer_scope TEXT;
CREATE INDEX IF NOT EXISTS external_effects_customer ON external_effects(customer_scope) WHERE NOT acknowledged;
CREATE INDEX IF NOT EXISTS unfinished_external_effects ON external_effects(started_at) WHERE NOT acknowledged;
CREATE INDEX IF NOT EXISTS working_runs ON runs(updated_at) WHERE status='working';
CREATE INDEX IF NOT EXISTS pending_removal ON removal_steps(updated_at) WHERE status='working';

-- Private, auditable recovery evidence. Does not permit a public API to discard uncertain effects.
CREATE TABLE IF NOT EXISTS external_effect_recovery_log (
  recovery_id BIGSERIAL PRIMARY KEY,
  effect_key TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL,
  customer_scope TEXT,
  decision TEXT NOT NULL CHECK(decision='confirmed-not-executed'),
  evidence_ref TEXT NOT NULL CHECK(length(evidence_ref) BETWEEN 8 AND 300),
  approved_by TEXT NOT NULL CHECK(length(approved_by) BETWEEN 3 AND 160),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(effect_key,started_at)
);
