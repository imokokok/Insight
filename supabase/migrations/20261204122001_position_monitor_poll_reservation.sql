-- Reserve one poll for a lifecycle-scoped position monitor. The retired
-- standalone Oracle Watch RPC stays retired; historical window/check rows are
-- retained and the existing table is reused for the included monitor.

BEGIN;

CREATE OR REPLACE FUNCTION public.reserve_position_monitor_poll(p_monitor_id uuid)
RETURNS TABLE(outcome text, poll_count integer, retry_after_seconds integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_monitor public.oracle_watch_windows%ROWTYPE;
  v_now timestamptz := clock_timestamp();
  v_poll_count integer;
  v_retry_after integer;
BEGIN
  SELECT * INTO v_monitor
  FROM public.oracle_watch_windows
  WHERE id = p_monitor_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'NOT_FOUND'::text, NULL::integer, NULL::integer;
    RETURN;
  END IF;
  IF v_monitor.status <> 'active' THEN
    RETURN QUERY SELECT 'WINDOW_CLOSED'::text, NULL::integer, NULL::integer;
    RETURN;
  END IF;
  IF v_monitor.expires_at <= v_now THEN
    RETURN QUERY SELECT 'WINDOW_EXPIRED'::text, NULL::integer, NULL::integer;
    RETURN;
  END IF;
  IF v_monitor.poll_count >= v_monitor.poll_cap THEN
    RETURN QUERY SELECT 'POLL_CAP_REACHED'::text, NULL::integer, NULL::integer;
    RETURN;
  END IF;
  IF v_monitor.last_poll_at IS NOT NULL
     AND v_monitor.last_poll_at + make_interval(secs => v_monitor.min_poll_interval_seconds) > v_now THEN
    v_retry_after := GREATEST(
      1,
      CEIL(EXTRACT(EPOCH FROM (
        v_monitor.last_poll_at
        + make_interval(secs => v_monitor.min_poll_interval_seconds)
        - v_now
      )))::integer
    );
    RETURN QUERY SELECT 'POLL_TOO_SOON'::text, NULL::integer, v_retry_after;
    RETURN;
  END IF;

  UPDATE public.oracle_watch_windows
  SET poll_count = poll_count + 1,
      last_poll_at = v_now
  WHERE id = p_monitor_id
  RETURNING public.oracle_watch_windows.poll_count INTO v_poll_count;

  RETURN QUERY SELECT 'RESERVED'::text, v_poll_count, NULL::integer;
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_position_monitor_poll(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_position_monitor_poll(uuid) TO service_role;

COMMENT ON FUNCTION public.reserve_position_monitor_poll(uuid) IS
  'Atomically reserves one bounded poll for an embedded Position Lifecycle monitor. Historical Oracle Watch rows remain intact.';

COMMIT;
