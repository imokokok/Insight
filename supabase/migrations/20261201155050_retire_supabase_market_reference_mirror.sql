-- Retire the stale Supabase copy of market-reference observations.
--
-- Turso is the canonical writer and reader. Production collectors use
-- TURSO_MARKET_REF_MODE=turso; the Supabase copy has been idle since
-- 2026-11-09 and its full semantic contents match the verified Turso backup.
-- Keep this table and its RPC/schema for explicit rollback compatibility.
--
-- Preflight snapshot (Supabase SQL, 2026-12-01 18:37 CST):
--   count(*) = 43,125; min(snapshot_ts) = 2026-10-09 00:00:00+00;
--   max(snapshot_ts) = 2026-11-09 22:18:00.822+00;
--   rows in the last 7 days = 0;
--   pg_total_relation_size = 38,985,728 bytes.
--
-- The access-exclusive lock keeps the checked state stable through TRUNCATE.
-- Any changed row count or timestamp, or any recent row, aborts the migration.
-- Before/after count and relation size are emitted as NOTICE and independently
-- verified after commit; no space-reclaim claim is made by this file alone.

BEGIN;

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

LOCK TABLE public.market_reference_snapshots IN ACCESS EXCLUSIVE MODE;

DO $preflight$
DECLARE
  v_rows bigint;
  v_oldest timestamptz;
  v_newest timestamptz;
  v_recent_rows bigint;
  v_relation_bytes bigint;
BEGIN
  SELECT
    count(*),
    min(snapshot_ts),
    max(snapshot_ts),
    count(*) FILTER (WHERE snapshot_ts >= now() - interval '7 days')
  INTO v_rows, v_oldest, v_newest, v_recent_rows
  FROM public.market_reference_snapshots;

  v_relation_bytes := pg_total_relation_size('public.market_reference_snapshots');

  IF v_rows <> 43125
     OR v_oldest IS DISTINCT FROM '2026-10-09 00:00:00+00'::timestamptz
     OR v_newest IS DISTINCT FROM '2026-11-09 22:18:00.822+00'::timestamptz
     OR v_recent_rows <> 0 THEN
    RAISE EXCEPTION
      'market-reference mirror changed; expected 43125 rows from 2026-10-09 through 2026-11-09 22:18:00.822+00 and no rows in last 7 days, found rows=%, oldest=%, newest=%, recent_rows=%',
      v_rows, v_oldest, v_newest, v_recent_rows;
  END IF;

  RAISE NOTICE
    'market-reference-mirror-retirement preflight rows=%, relation_bytes=%',
    v_rows, v_relation_bytes;
END;
$preflight$;

TRUNCATE TABLE public.market_reference_snapshots;

DO $postflight$
DECLARE
  v_rows bigint;
  v_relation_bytes bigint;
BEGIN
  SELECT count(*) INTO v_rows
  FROM public.market_reference_snapshots;

  v_relation_bytes := pg_total_relation_size('public.market_reference_snapshots');

  IF v_rows <> 0 THEN
    RAISE EXCEPTION
      'market-reference mirror retirement postflight failed; rows_after=%',
      v_rows;
  END IF;

  RAISE NOTICE
    'market-reference-mirror-retirement postflight rows_after=%, relation_bytes_after=%',
    v_rows, v_relation_bytes;
END;
$postflight$;

COMMIT;
