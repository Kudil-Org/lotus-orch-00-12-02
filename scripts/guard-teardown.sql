-- Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
-- Executed only by the provider CLI on the private backend.
BEGIN;
SET LOCAL lock_timeout = '90s';
SELECT pg_advisory_xact_lock(hashtextextended('orch:provider-teardown', 0));
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM provider_lifecycle WHERE singleton=true) THEN
    RAISE EXCEPTION 'provider lifecycle gate missing';
  END IF;
  IF EXISTS (SELECT 1 FROM customers WHERE status = 'leaving' OR (status='ready' AND NOT EXISTS (SELECT 1 FROM runs WHERE runs.customer_guid=customers.customer_guid AND runs.status='finished')))
     OR EXISTS (SELECT 1 FROM offices WHERE state NOT IN ('none','removed'))
     OR EXISTS (SELECT 1 FROM runs WHERE status='working')
     OR EXISTS (SELECT 1 FROM office_jobs WHERE status='working')
     OR EXISTS (SELECT 1 FROM external_effects WHERE NOT acknowledged)
     OR EXISTS (SELECT 1 FROM event_outbox)
     OR EXISTS (SELECT 1 FROM windmill_dispatch) THEN
    RAISE EXCEPTION 'active office or work in progress';
  END IF;
  UPDATE provider_lifecycle SET frozen=true WHERE singleton=true;
END
$$;
COMMIT;
SELECT 'ORCH_TEARDOWN_FROZEN';
