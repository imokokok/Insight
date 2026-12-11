-- Rebase the immutable coverage SLO denominator on the 30-minute collect cadence.
-- Historical migration 0056 remains unchanged so applied migration history is stable.
BEGIN;

CREATE OR REPLACE FUNCTION public.coverage_slo_summary(window_hours integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE result jsonb;
BEGIN
  IF window_hours NOT IN (24,168,672) THEN RAISE EXCEPTION 'Unsupported SLO window'; END IF;
  WITH bounds AS (
    SELECT floor(extract(epoch FROM now()) / 1800)::bigint * 1800 AS end_slot
  ), windows AS (
    SELECT t.*, b.end_slot,
      greatest(ceil(extract(epoch FROM t.enrolled_at) / 1800)::bigint * 1800,
        b.end_slot - window_hours::bigint * 3600) AS start_slot
    FROM public.coverage_slo_targets t CROSS JOIN bounds b
  ), counts AS (
    SELECT w.id, w.asset, w.chain_id, w.policy_id, w.objective_bps, w.enrolled_at,
      w.start_slot, w.end_slot, greatest(0,(w.end_slot-w.start_slot)/1800) AS expected,
      count(s.slot) AS observed,
      count(s.slot) FILTER (WHERE s.status='PASS') AS data_ready,
      count(s.slot) FILTER (WHERE s.signed_ready) AS signed_ready,
      count(s.slot) FILTER (WHERE s.status='UNAVAILABLE') AS unavailable
    FROM windows w LEFT JOIN public.coverage_slo_samples s ON s.target_id=w.id
      AND s.slot>=w.start_slot AND s.slot<w.end_slot
    GROUP BY w.id,w.asset,w.chain_id,w.policy_id,w.objective_bps,w.enrolled_at,w.start_slot,w.end_slot
  ) SELECT coalesce(jsonb_agg(to_jsonb(c) || jsonb_build_object(
    'missing', greatest(0,c.expected-c.observed),
    'latest', (SELECT jsonb_build_object('slot',s.slot,'status',s.status,'signedReady',s.signed_ready,
      'reasons',s.reasons,'providers',s.proof->'report'->'evaluation'->'providers')
      FROM public.coverage_slo_samples s WHERE s.target_id=c.id ORDER BY s.slot DESC LIMIT 1)
  ) ORDER BY c.asset,c.chain_id,c.policy_id),'[]'::jsonb) INTO result FROM counts c;
  RETURN result;
END $$;

REVOKE ALL ON FUNCTION public.coverage_slo_summary(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.coverage_slo_summary(integer) TO service_role;
COMMENT ON TABLE public.coverage_slo_samples IS
  '30-minute first-attempt sampled coverage. Missing complete slots count against readiness. Owner-managed retention must exceed 28 days.';

COMMIT;
