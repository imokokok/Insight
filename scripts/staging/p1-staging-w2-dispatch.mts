import process from 'node:process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Staging-only SQL. This module never connects to or writes to a database. */
export const p1StagingW2SetupSql = String.raw`-- Staging-only operational setup. This is not a repository migration and must
-- never be applied to Production. Installing these objects creates no cron job.
-- After setup, create the Staging-only token in Vault through the Dashboard,
-- then explicitly call p1_staging_w2.activate(start_at, end_at).

BEGIN;

DO $preflight$
DECLARE
  v_cron_timezone text := current_setting('cron.timezone', true);
  v_pg_net_schema text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    RAISE EXCEPTION 'Staging setup requires pg_cron to be enabled';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_net') THEN
    RAISE EXCEPTION 'Staging setup requires pg_net to be enabled';
  END IF;

  SELECT namespace.nspname
    INTO v_pg_net_schema
  FROM pg_extension AS extension
  JOIN pg_namespace AS namespace ON namespace.oid = extension.extnamespace
  WHERE extension.extname = 'pg_net';
  IF v_pg_net_schema IS DISTINCT FROM 'extensions' THEN
    RAISE EXCEPTION
      'Staging pg_net must be installed in schema extensions; inspect its current installation before changing it';
  END IF;

  IF to_regclass('vault.secrets') IS NULL THEN
    RAISE EXCEPTION 'Staging setup requires Supabase Vault';
  END IF;

  IF v_cron_timezone IS DISTINCT FROM 'UTC'
     AND v_cron_timezone IS DISTINCT FROM 'GMT'
     AND v_cron_timezone IS DISTINCT FROM 'Etc/UTC' THEN
    RAISE EXCEPTION
      'Staging pg_cron must use UTC/GMT; observed cron.timezone=%', COALESCE(v_cron_timezone, '<unset>');
  END IF;

  IF to_regnamespace('cron') IS NULL OR to_regnamespace('net') IS NULL THEN
    RAISE EXCEPTION 'Staging pg_cron/pg_net schemas are unavailable';
  END IF;

  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'p1-staging-w2-dispatch') THEN
    RAISE EXCEPTION
      'p1-staging-w2-dispatch already exists; inspect its owner and schedule instead of replacing it';
  END IF;
END;
$preflight$;

CREATE SCHEMA IF NOT EXISTS p1_staging_w2;
REVOKE ALL ON SCHEMA p1_staging_w2 FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE IF NOT EXISTS p1_staging_w2.config (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  active boolean NOT NULL DEFAULT false,
  start_at timestamptz,
  end_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (end_at IS NULL OR start_at IS NOT NULL),
  CHECK (
    start_at IS NULL OR
    date_trunc('minute', start_at AT TIME ZONE 'UTC') = start_at AT TIME ZONE 'UTC'
  ),
  CHECK (
    end_at IS NULL OR
    date_trunc('minute', end_at AT TIME ZONE 'UTC') = end_at AT TIME ZONE 'UTC'
  ),
  CHECK (
    start_at IS NULL OR end_at IS NULL OR
    (end_at AT TIME ZONE 'UTC') = (start_at AT TIME ZONE 'UTC') + interval '24 hours'
  ),
  CHECK (NOT active OR (start_at IS NOT NULL AND end_at IS NOT NULL)),
  CHECK (start_at IS NULL OR extract(minute FROM start_at AT TIME ZONE 'UTC') IN (0, 30)),
  CHECK (end_at IS NULL OR extract(minute FROM end_at AT TIME ZONE 'UTC') IN (0, 30))
);

INSERT INTO p1_staging_w2.config (singleton)
VALUES (true)
ON CONFLICT (singleton) DO NOTHING;

CREATE TABLE IF NOT EXISTS p1_staging_w2.dispatch_audit (
  tick_at timestamptz PRIMARY KEY,
  slot_at timestamptz,
  decision text NOT NULL CHECK (decision IN (
    'dispatch_queued',
    'missing_token',
    'invalid_config',
    'before_start',
    'window_complete',
    'inactive',
    'outside_tick_window',
    'stale_tick',
    'enqueue_error',
    'prior_dispatch_failed'
  )),
  request_id bigint UNIQUE,
  submitted_at timestamptz,
  http_state text NOT NULL DEFAULT 'not_sent' CHECK (http_state IN (
    'not_sent',
    'pending',
    'accepted',
    'rejected',
    'timed_out',
    'transport_error',
    'missing_response',
    'enqueue_error'
  )),
  http_status integer,
  response_at timestamptz,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (request_id IS NULL OR submitted_at IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS dispatch_audit_slot_idx
  ON p1_staging_w2.dispatch_audit (slot_at)
  WHERE slot_at IS NOT NULL;

ALTER TABLE p1_staging_w2.config ENABLE ROW LEVEL SECURITY;
ALTER TABLE p1_staging_w2.dispatch_audit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA p1_staging_w2 FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION p1_staging_w2.expected_slots(
  p_start_at timestamptz,
  p_end_at timestamptz
)
RETURNS TABLE (slot_at timestamptz)
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog
AS $function$
  SELECT generated.slot_at
  FROM generate_series(p_start_at, p_end_at - interval '30 minutes', interval '30 minutes')
    AS generated(slot_at)
  WHERE (p_end_at AT TIME ZONE 'UTC') = (p_start_at AT TIME ZONE 'UTC') + interval '24 hours'
    AND date_trunc('minute', p_start_at AT TIME ZONE 'UTC') = p_start_at AT TIME ZONE 'UTC'
    AND date_trunc('minute', p_end_at AT TIME ZONE 'UTC') = p_end_at AT TIME ZONE 'UTC'
    AND extract(minute FROM p_start_at AT TIME ZONE 'UTC') IN (0, 30)
    AND extract(minute FROM p_end_at AT TIME ZONE 'UTC') IN (0, 30)
$function$;

CREATE OR REPLACE FUNCTION p1_staging_w2.activation_start_window(
  p_now timestamptz,
  p_start_at timestamptz
)
RETURNS text
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog
AS $function$
  SELECT CASE
    WHEN p_start_at <= p_now + interval '7 minutes' THEN 'too_soon'
    WHEN p_start_at > p_now + interval '37 minutes' THEN 'too_far'
    ELSE 'valid'
  END
$function$;

CREATE OR REPLACE FUNCTION p1_staging_w2.decide(
  p_now timestamptz,
  p_start_at timestamptz,
  p_end_at timestamptz,
  p_active boolean,
  p_cron_timezone text,
  p_token_available boolean
)
RETURNS TABLE (tick_at timestamptz, slot_at timestamptz, decision text)
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog
AS $function$
DECLARE
  v_now_utc timestamp without time zone := p_now AT TIME ZONE 'UTC';
  v_tick_utc timestamp without time zone;
  v_slot_utc timestamp without time zone;
  v_minute integer;
BEGIN
  IF NOT p_active THEN
    RETURN QUERY SELECT NULL::timestamptz, NULL::timestamptz, 'inactive'::text;
    RETURN;
  END IF;

  IF p_start_at IS NULL OR p_end_at IS NULL
     OR (p_end_at AT TIME ZONE 'UTC') <> (p_start_at AT TIME ZONE 'UTC') + interval '24 hours'
     OR date_trunc('minute', p_start_at AT TIME ZONE 'UTC') <> p_start_at AT TIME ZONE 'UTC'
     OR date_trunc('minute', p_end_at AT TIME ZONE 'UTC') <> p_end_at AT TIME ZONE 'UTC'
     OR extract(minute FROM p_start_at AT TIME ZONE 'UTC') NOT IN (0, 30)
     OR extract(minute FROM p_end_at AT TIME ZONE 'UTC') NOT IN (0, 30) THEN
    RETURN QUERY SELECT NULL::timestamptz, NULL::timestamptz, 'invalid_config'::text;
    RETURN;
  END IF;

  IF p_cron_timezone IS NULL OR p_cron_timezone NOT IN ('UTC', 'GMT', 'Etc/UTC') THEN
    RETURN QUERY SELECT NULL::timestamptz, NULL::timestamptz, 'invalid_config'::text;
    RETURN;
  END IF;

  IF p_now >= p_end_at THEN
    RETURN QUERY SELECT date_trunc('minute', p_now), p_end_at, 'window_complete'::text;
    RETURN;
  END IF;

  v_minute := extract(minute FROM v_now_utc)::integer;
  IF v_minute >= 37 THEN
    v_tick_utc := date_trunc('hour', v_now_utc) + interval '37 minutes';
  ELSIF v_minute >= 7 THEN
    v_tick_utc := date_trunc('hour', v_now_utc) + interval '7 minutes';
  ELSE
    v_tick_utc := date_trunc('hour', v_now_utc) - interval '23 minutes';
  END IF;

  v_slot_utc := date_trunc('hour', v_tick_utc)
    + CASE WHEN extract(minute FROM v_tick_utc)::integer = 7
      THEN interval '0 minutes' ELSE interval '30 minutes' END;

  IF (v_slot_utc AT TIME ZONE 'UTC') < p_start_at THEN
    RETURN QUERY SELECT v_tick_utc AT TIME ZONE 'UTC', v_slot_utc AT TIME ZONE 'UTC', 'before_start'::text;
    RETURN;
  END IF;
  IF (v_slot_utc AT TIME ZONE 'UTC') >= p_end_at THEN
    RETURN QUERY SELECT v_tick_utc AT TIME ZONE 'UTC', v_slot_utc AT TIME ZONE 'UTC', 'window_complete'::text;
    RETURN;
  END IF;
  IF v_now_utc < v_tick_utc OR v_now_utc > v_tick_utc + interval '10 minutes' THEN
    RETURN QUERY SELECT v_tick_utc AT TIME ZONE 'UTC', v_slot_utc AT TIME ZONE 'UTC', 'stale_tick'::text;
    RETURN;
  END IF;
  IF NOT p_token_available THEN
    RETURN QUERY SELECT v_tick_utc AT TIME ZONE 'UTC', v_slot_utc AT TIME ZONE 'UTC', 'missing_token'::text;
    RETURN;
  END IF;

  RETURN QUERY SELECT v_tick_utc AT TIME ZONE 'UTC', v_slot_utc AT TIME ZONE 'UTC', 'dispatch_queued'::text;
END;
$function$;

CREATE OR REPLACE FUNCTION p1_staging_w2.clock_utc()
RETURNS timestamptz
LANGUAGE sql
VOLATILE
SET search_path = pg_catalog
AS $function$
  SELECT clock_timestamp()
$function$;

CREATE OR REPLACE FUNCTION p1_staging_w2.cron_timezone()
RETURNS text
LANGUAGE sql
STABLE
SET search_path = pg_catalog
AS $function$
  SELECT current_setting('cron.timezone', true)
$function$;

CREATE OR REPLACE FUNCTION p1_staging_w2.unschedule()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_jobid bigint;
BEGIN
  SELECT jobid INTO v_jobid
  FROM cron.job
  WHERE jobname = 'p1-staging-w2-dispatch'
  LIMIT 1;
  IF v_jobid IS NOT NULL THEN
    PERFORM cron.unschedule(v_jobid);
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION p1_staging_w2.activate(
  p_start_at timestamptz,
  p_end_at timestamptz
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_jobid bigint;
  v_start_window text;
BEGIN
  IF p_start_at IS NULL OR p_end_at IS NULL
     OR (p_end_at AT TIME ZONE 'UTC') <> (p_start_at AT TIME ZONE 'UTC') + interval '24 hours'
     OR date_trunc('minute', p_start_at AT TIME ZONE 'UTC') <> p_start_at AT TIME ZONE 'UTC'
     OR date_trunc('minute', p_end_at AT TIME ZONE 'UTC') <> p_end_at AT TIME ZONE 'UTC'
     OR extract(minute FROM p_start_at AT TIME ZONE 'UTC') NOT IN (0, 30)
     OR extract(minute FROM p_end_at AT TIME ZONE 'UTC') NOT IN (0, 30) THEN
    RAISE EXCEPTION 'W2 start/end must be exact UTC half-hour boundaries exactly 24 hours apart';
  END IF;
  v_start_window := p1_staging_w2.activation_start_window(clock_timestamp(), p_start_at);
  IF v_start_window = 'too_soon' THEN
    RAISE EXCEPTION 'W2 start must be in the future with at least 7 minutes of lead time';
  END IF;
  IF v_start_window = 'too_far' THEN
    RAISE EXCEPTION 'W2 start must be within the next 37 minutes to avoid idle cron runs';
  END IF;
  IF current_setting('cron.timezone', true) IS NULL
     OR current_setting('cron.timezone', true) NOT IN ('UTC', 'GMT', 'Etc/UTC') THEN
    RAISE EXCEPTION 'Staging pg_cron timezone must be UTC/GMT before activation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM vault.secrets
    WHERE name = 'p1_staging_github_workflow_dispatch_token'
  ) THEN
    RAISE EXCEPTION 'Staging Vault token metadata is missing; create it through the Dashboard Vault UI';
  END IF;

  PERFORM 1 FROM p1_staging_w2.config WHERE singleton = true FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Install the Staging W2 setup before activation';
  END IF;
  IF EXISTS (SELECT 1 FROM p1_staging_w2.config WHERE singleton = true AND active) THEN
    RAISE EXCEPTION 'Staging W2 is already active';
  END IF;
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'p1-staging-w2-dispatch') THEN
    RAISE EXCEPTION 'Staging W2 cron job already exists; inspect it instead of replacing it';
  END IF;

  UPDATE p1_staging_w2.config
  SET active = true, start_at = p_start_at, end_at = p_end_at, updated_at = clock_timestamp()
  WHERE singleton = true;

  SELECT cron.schedule(
    'p1-staging-w2-dispatch',
    '7,37 * * * *',
    'SELECT p1_staging_w2.dispatch_tick();'
  ) INTO v_jobid;
  RETURN v_jobid;
END;
$function$;

CREATE OR REPLACE FUNCTION p1_staging_w2.deactivate()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
BEGIN
  UPDATE p1_staging_w2.config
  SET active = false, updated_at = clock_timestamp()
  WHERE singleton = true;
  PERFORM p1_staging_w2.unschedule();
END;
$function$;

CREATE OR REPLACE FUNCTION p1_staging_w2.audit_responses()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
BEGIN
  UPDATE p1_staging_w2.dispatch_audit AS audit
  SET http_state = CASE
        WHEN response.timed_out IS TRUE THEN 'timed_out'
        WHEN response.error_msg IS NOT NULL THEN 'transport_error'
        WHEN response.status_code = 204 THEN 'accepted'
        ELSE 'rejected'
      END,
      http_status = response.status_code,
      response_at = response.created
  FROM net._http_response AS response
  WHERE audit.request_id = response.id
    AND audit.response_at IS NULL;

  UPDATE p1_staging_w2.dispatch_audit
  SET http_state = 'missing_response'
  WHERE request_id IS NOT NULL
    AND response_at IS NULL
    AND http_state = 'pending'
    AND submitted_at < clock_timestamp() - interval '10 minutes';
END;
$function$;

CREATE OR REPLACE FUNCTION p1_staging_w2.dispatch_tick()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_now timestamptz := p1_staging_w2.clock_utc();
  v_config p1_staging_w2.config%ROWTYPE;
  v_token text;
  v_decision record;
  v_tick_at timestamptz;
  v_inserted_tick timestamptz;
  v_request_id bigint;
BEGIN
  PERFORM p1_staging_w2.audit_responses();

  SELECT * INTO v_config
  FROM p1_staging_w2.config
  WHERE singleton = true;
  IF NOT FOUND THEN
    PERFORM p1_staging_w2.unschedule();
    RETURN;
  END IF;
  IF NOT v_config.active THEN
    PERFORM p1_staging_w2.unschedule();
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM p1_staging_w2.dispatch_audit
    WHERE slot_at >= v_config.start_at
      AND slot_at < v_config.end_at
      AND (
        decision IN ('missing_token', 'invalid_config', 'stale_tick', 'enqueue_error')
        OR http_state IN ('rejected', 'timed_out', 'transport_error', 'missing_response', 'enqueue_error')
      )
  ) THEN
    UPDATE p1_staging_w2.config
    SET active = false, updated_at = v_now
    WHERE singleton = true;
    PERFORM p1_staging_w2.unschedule();
    RETURN;
  END IF;

  SELECT * INTO v_decision
  FROM p1_staging_w2.decide(
    v_now,
    v_config.start_at,
    v_config.end_at,
    v_config.active,
    current_setting('cron.timezone', true),
    true
  );

  v_tick_at := COALESCE(v_decision.tick_at, date_trunc('minute', v_now));
  IF v_decision.decision = 'window_complete' THEN
    INSERT INTO p1_staging_w2.dispatch_audit (tick_at, slot_at, decision)
    VALUES (v_tick_at, v_decision.slot_at, 'window_complete')
    ON CONFLICT (tick_at) DO NOTHING;
    UPDATE p1_staging_w2.config
    SET active = false, updated_at = v_now
    WHERE singleton = true;
    PERFORM p1_staging_w2.unschedule();
    RETURN;
  END IF;

  IF v_decision.decision = 'dispatch_queued' THEN
    SELECT decrypted_secret INTO v_token
    FROM vault.decrypted_secrets
    WHERE name = 'p1_staging_github_workflow_dispatch_token'
    LIMIT 1;
    IF v_token IS NULL OR length(v_token) < 20 THEN
      v_decision.decision := 'missing_token';
    END IF;
  END IF;

  INSERT INTO p1_staging_w2.dispatch_audit (tick_at, slot_at, decision, http_state)
  VALUES (
    v_tick_at,
    v_decision.slot_at,
    v_decision.decision,
    CASE WHEN v_decision.decision = 'dispatch_queued' THEN 'pending' ELSE 'not_sent' END
  )
  ON CONFLICT DO NOTHING
  RETURNING tick_at INTO v_inserted_tick;

  IF v_inserted_tick IS NULL THEN
    RETURN;
  END IF;

  IF v_decision.decision IN ('missing_token', 'invalid_config', 'stale_tick', 'outside_tick_window') THEN
    UPDATE p1_staging_w2.config
    SET active = false, updated_at = v_now
    WHERE singleton = true;
    PERFORM p1_staging_w2.unschedule();
    RETURN;
  END IF;

  IF v_decision.decision = 'dispatch_queued' THEN
    BEGIN
      v_request_id := net.http_post(
        url := 'https://api.github.com/repos/imokokok/Insight/actions/workflows/snapshot-collect.yml/dispatches',
        headers := jsonb_build_object(
          'Accept', 'application/vnd.github+json',
          'Authorization', 'Bearer ' || v_token,
          'Content-Type', 'application/json',
          'User-Agent', 'insight-staging-w2-pg-cron',
          'X-GitHub-Api-Version', '2022-11-28'
        ),
        body := jsonb_build_object(
          'ref', 'main',
          'inputs', jsonb_build_object(
            'scheduled_for', to_char(v_decision.slot_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
            'staging_validation', 'true',
            'turso_only_manual_validation', 'true'
          )
        ),
        timeout_milliseconds := 5000
      );

      IF v_request_id IS NULL THEN
        UPDATE p1_staging_w2.dispatch_audit
        SET decision = 'enqueue_error', http_state = 'enqueue_error'
        WHERE tick_at = v_inserted_tick;
        UPDATE p1_staging_w2.config
        SET active = false, updated_at = v_now
        WHERE singleton = true;
        PERFORM p1_staging_w2.unschedule();
      ELSE
        UPDATE p1_staging_w2.dispatch_audit
        SET request_id = v_request_id,
            submitted_at = v_now,
            http_state = 'pending'
        WHERE tick_at = v_inserted_tick;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      UPDATE p1_staging_w2.dispatch_audit
      SET decision = 'enqueue_error',
          http_state = 'enqueue_error',
          error_code = SQLSTATE
      WHERE tick_at = v_inserted_tick;
      UPDATE p1_staging_w2.config
      SET active = false, updated_at = v_now
      WHERE singleton = true;
      PERFORM p1_staging_w2.unschedule();
    END;
  END IF;
END;
$function$;

REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA p1_staging_w2 FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
`;

const isCli =
  process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isCli) {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0] !== '--print-sql') {
    process.stderr.write(
      'Usage: node --import tsx scripts/staging/p1-staging-w2-dispatch.mts --print-sql\n'
    );
    process.exitCode = 2;
  } else {
    process.stdout.write(`${p1StagingW2SetupSql}\n`);
  }
}
