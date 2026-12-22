-- Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
-- PRIVATE ADMIN RECOVERY ONLY. Never run from application or on mere absence of evidence.
-- Requires reviewed CloudTrail/request evidence establishing that the specific call was NOT executed.
-- psql -v effect_key=<64 hex> -v started_at='<exact timestamp>' -v evidence_ref='<ticket/evidence ID>' -v approved_by='<reviewer>' -v confirm=CONFIRMED_NOT_EXECUTED -f scripts/reconcile-effect.sql
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='15s';
-- Match the provider-wide gate: existing app requests hold the shared counterpart.
SELECT pg_advisory_xact_lock(hashtextextended('orch:provider-teardown',0));
CREATE TEMP TABLE recover_exact_receipt ON COMMIT DROP AS
SELECT effect_key,started_at,customer_scope FROM external_effects
WHERE effect_key=:'effect_key' AND effect_key ~ '^[0-9a-f]{64}$'
  AND started_at=:'started_at'::timestamptz AND started_at<now()-interval '1 hour'
  AND NOT completed AND NOT acknowledged AND :'confirm'='CONFIRMED_NOT_EXECUTED';
-- Fail transaction if not exactly one matching unresolved receipt.
DO $$ BEGIN
  IF (SELECT count(*) FROM recover_exact_receipt) <> 1 THEN
    RAISE EXCEPTION 'No uniquely eligible unresolved receipt; no change made';
  END IF;
END $$;
INSERT INTO external_effect_recovery_log(effect_key,started_at,customer_scope,decision,evidence_ref,approved_by)
SELECT effect_key,started_at,customer_scope,'confirmed-not-executed',:'evidence_ref',:'approved_by' FROM recover_exact_receipt;
DELETE FROM external_effects e USING recover_exact_receipt r
WHERE e.effect_key=r.effect_key AND e.started_at=r.started_at AND NOT e.completed AND NOT e.acknowledged;
COMMIT;
