-- Give 30-minute coverage samples their own immutable namespace and rollout gate.
-- Historical 15-minute rows in coverage_slo_samples remain untouched.
BEGIN;

SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.coverage_slo_samples_30m (
  target_id text NOT NULL REFERENCES public.coverage_slo_targets(id),
  slot bigint NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  status text NOT NULL CHECK (status IN ('PASS','INSUFFICIENT_COVERAGE','UNAVAILABLE')),
  signed_ready boolean NOT NULL,
  reasons jsonb NOT NULL,
  proof jsonb,
  PRIMARY KEY(target_id, slot),
  CHECK (slot = floor(extract(epoch FROM recorded_at) / 1800)::bigint * 1800),
  CHECK (NOT signed_ready OR (status = 'PASS' AND proof IS NOT NULL)),
  CHECK (jsonb_typeof(reasons) = 'array')
);

CREATE INDEX coverage_slo_samples_30m_target_slot_idx
  ON public.coverage_slo_samples_30m (target_id, slot DESC);
CREATE INDEX coverage_slo_samples_30m_retention_idx
  ON public.coverage_slo_samples_30m (recorded_at);

CREATE TRIGGER coverage_sample_clock_30m BEFORE INSERT ON public.coverage_slo_samples_30m
  FOR EACH ROW EXECUTE FUNCTION public.coverage_sample_clock();

ALTER TABLE public.coverage_slo_samples_30m ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.coverage_slo_samples_30m FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT ON public.coverage_slo_samples_30m TO service_role;

CREATE TABLE public.coverage_slo_cadence_rollout (
  cadence_seconds integer PRIMARY KEY CHECK (cadence_seconds = 1800),
  rollout_start_slot bigint NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (rollout_start_slot % cadence_seconds = 0)
);

ALTER TABLE public.coverage_slo_cadence_rollout ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.coverage_slo_cadence_rollout FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.coverage_slo_cadence_rollout TO service_role;

-- Start at the next full 30-minute slot so the first denominator is complete.
INSERT INTO public.coverage_slo_cadence_rollout
  (cadence_seconds, rollout_start_slot, enabled)
VALUES (
  1800,
  ceil(extract(epoch FROM clock_timestamp()) / 1800)::bigint * 1800,
  true
);

CREATE FUNCTION public.coverage_slo_30m_rollout_status()
RETURNS bigint LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
  SELECT rollout_start_slot
  FROM public.coverage_slo_cadence_rollout
  WHERE cadence_seconds = 1800 AND enabled
$$;

REVOKE ALL ON FUNCTION public.coverage_slo_30m_rollout_status() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.coverage_slo_30m_rollout_status() TO service_role;

CREATE FUNCTION public.coverage_slo_summary_30m(window_hours integer, cadence_seconds integer)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
  result jsonb;
  rollout_slot bigint;
BEGIN
  IF window_hours NOT IN (24,168,672) THEN RAISE EXCEPTION 'Unsupported SLO window'; END IF;
  IF cadence_seconds <> 1800 THEN RAISE EXCEPTION 'Unsupported SLO cadence'; END IF;

  SELECT r.rollout_start_slot INTO rollout_slot
  FROM public.coverage_slo_cadence_rollout AS r
  WHERE r.cadence_seconds = 1800 AND r.enabled;
  IF rollout_slot IS NULL THEN RAISE EXCEPTION '30-minute coverage rollout is disabled'; END IF;

  WITH bounds AS (
    SELECT floor(extract(epoch FROM now()) / 1800)::bigint * 1800 AS end_slot
  ), windows AS (
    SELECT t.*, b.end_slot,
      greatest(
        rollout_slot,
        ceil(extract(epoch FROM t.enrolled_at) / 1800)::bigint * 1800,
        b.end_slot - window_hours::bigint * 3600
      ) AS start_slot
    FROM public.coverage_slo_targets t CROSS JOIN bounds b
  ), counts AS (
    SELECT w.id, w.asset, w.chain_id, w.policy_id, w.objective_bps, w.enrolled_at,
      w.start_slot, w.end_slot, greatest(0,(w.end_slot-w.start_slot)/1800) AS expected,
      count(s.slot) AS observed,
      count(s.slot) FILTER (WHERE s.status='PASS') AS data_ready,
      count(s.slot) FILTER (WHERE s.signed_ready) AS signed_ready,
      count(s.slot) FILTER (WHERE s.status='UNAVAILABLE') AS unavailable
    FROM windows w LEFT JOIN public.coverage_slo_samples_30m s ON s.target_id=w.id
      AND s.slot>=w.start_slot AND s.slot<w.end_slot
    GROUP BY w.id,w.asset,w.chain_id,w.policy_id,w.objective_bps,w.enrolled_at,w.start_slot,w.end_slot
  )
  SELECT coalesce(jsonb_agg(to_jsonb(c) || jsonb_build_object(
    'missing', greatest(0,c.expected-c.observed),
    'latest', (
      SELECT jsonb_build_object(
        'slot',s.slot,'status',s.status,'signedReady',s.signed_ready,
        'reasons',s.reasons,'providers',s.proof->'report'->'evaluation'->'providers'
      )
      FROM public.coverage_slo_samples_30m s
      WHERE s.target_id=c.id AND s.slot>=rollout_slot
      ORDER BY s.slot DESC LIMIT 1
    )
  ) ORDER BY c.asset,c.chain_id,c.policy_id),'[]'::jsonb)
  INTO result FROM counts c;

  RETURN result;
END $$;

REVOKE ALL ON FUNCTION public.coverage_slo_summary_30m(integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.coverage_slo_summary_30m(integer, integer) TO service_role;
COMMENT ON TABLE public.coverage_slo_samples_30m IS
  '30-minute first-attempt coverage samples isolated from the legacy 15-minute table.';

COMMIT;
