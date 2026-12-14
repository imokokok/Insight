-- Forward-only repair for the S6 snapshot contract introduced by 0160.
-- Keep the applied 0160 migration immutable; this migration replaces only the
-- snapshot function body and pins the owners/search paths of S6 functions.

BEGIN;

DO $migration$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM s6_private.schema_version
    WHERE singleton IS TRUE AND version = 2
  ) THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'S6_SCHEMA_VERSION_UNSUPPORTED',
      DETAIL = 'Expected the installed S6 attempt ledger schema version 2.';
  END IF;
END
$migration$;

CREATE OR REPLACE FUNCTION s6_private.snapshot(p_plan_id text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_plan s6_private.plans%ROWTYPE;
  v_receipt s6_private.bootstrap_receipts%ROWTYPE;
  v_expected_hash text;
  v_payload_text text;
  v_schema_version smallint;
  v_snapshot jsonb;
  v_attempt_count integer;
BEGIN
  SELECT sv.version INTO v_schema_version
  FROM s6_private.schema_version AS sv
  WHERE sv.singleton IS TRUE;

  IF NOT FOUND OR v_schema_version IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'S6_SCHEMA_VERSION_UNSUPPORTED';
  END IF;

  SELECT p.* INTO v_plan
  FROM s6_private.plans AS p
  WHERE p.plan_id = p_plan_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT b.* INTO v_receipt
  FROM s6_private.bootstrap_receipts AS b
  WHERE b.idempotency_key = v_plan.bootstrap_key
    AND b.target_plan_id = v_plan.plan_id
    AND b.target_generation_id = v_plan.generation_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'S6_BOOTSTRAP_RECEIPT_MISSING';
  END IF;

  -- JSONB::text is PostgreSQL's normalized textual representation, not the
  -- original incoming JSON bytes. Return and hash these exact UTF-8 bytes.
  v_payload_text := v_receipt.verification_payload::text;
  v_expected_hash := pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(v_payload_text, 'UTF8')),
    'hex'
  );

  IF v_receipt.source_identity IS DISTINCT FROM 'insight-imokokok.aws-ap-southeast-1.turso.io'
     OR v_receipt.source_schema_status IS DISTINCT FROM 'source_schema_absent_verified'
     OR v_receipt.source_schema_version IS DISTINCT FROM 'absent'
     OR v_receipt.source_mode IS DISTINCT FROM 'schema_absent_verified'
     OR v_receipt.reservation_count IS DISTINCT FROM 0
     OR v_receipt.reserved_atomic_usdc IS DISTINCT FROM 0
     OR v_receipt.target_plan_id IS DISTINCT FROM v_plan.plan_id
     OR v_receipt.target_generation_id IS DISTINCT FROM v_plan.generation_id
     OR v_receipt.cutover_id IS NULL
     OR v_plan.legacy_reserved_atomic_usdc IS DISTINCT FROM v_receipt.reserved_atomic_usdc
     OR v_receipt.verification_payload->>'sourceDatabaseIdentity'
       IS DISTINCT FROM v_receipt.source_identity
     OR v_receipt.verification_payload->>'sourceSchemaStatus'
       IS DISTINCT FROM v_receipt.source_schema_status
     OR v_receipt.verification_payload->>'sourceSchemaVersion'
       IS DISTINCT FROM v_receipt.source_schema_version
     OR v_receipt.verification_payload->>'sourceMode'
       IS DISTINCT FROM v_receipt.source_mode
     OR v_receipt.verification_payload->>'cutoverId'
       IS DISTINCT FROM v_receipt.cutover_id::text
     OR v_receipt.verification_payload->>'targetPlanId'
       IS DISTINCT FROM v_plan.plan_id
     OR v_receipt.verification_payload->>'targetGenerationId'
       IS DISTINCT FROM v_plan.generation_id::text
     OR v_receipt.verification_payload->>'reservationCount' IS DISTINCT FROM '0'
     OR v_receipt.verification_payload->>'reservedAtomicUsdc' IS DISTINCT FROM '0'
     OR v_receipt.verification_payload->'missingSourceTables' IS DISTINCT FROM
       '["s6_attempt_ledger_schema","s6_attempt_plans","s6_attempt_reservations","s6_attempt_outcomes","s6_attempt_ledger_schema_v2","s6_asset_attempt_plans_v2","s6_asset_attempt_reservations_v2","s6_asset_attempt_outcomes_v2"]'::jsonb
     OR v_receipt.verification_payload->'writerIdentityVerified' IS DISTINCT FROM 'true'::jsonb
     OR v_receipt.verification_payload->'noAlternativeDatabaseOrBranch' IS DISTINCT FROM 'true'::jsonb
     OR v_receipt.verification_payload->'noAlternativeLedger' IS DISTINCT FROM 'true'::jsonb
     OR v_receipt.verification_payload->'noLocalJournal' IS DISTINCT FROM 'true'::jsonb
     OR v_receipt.verification_payload->'noExternalAttempts' IS DISTINCT FROM 'true'::jsonb
     OR v_receipt.verification_payload->'noLedgerlessAttempts' IS DISTINCT FROM 'true'::jsonb
     OR v_receipt.verification_payload->'targetHasNoPartialS6State' IS DISTINCT FROM 'true'::jsonb
     OR v_receipt.verification_payload->'legacyWriterFrozen' IS DISTINCT FROM 'true'::jsonb
     OR v_receipt.verification_payload->'inFlightDrained' IS DISTINCT FROM 'true'::jsonb
     OR v_receipt.verification_payload->'recoveryHistoryReviewed' IS DISTINCT FROM 'true'::jsonb
     OR v_receipt.verification_payload->'sourceHistoryNoPriorLedgerDeletion' IS DISTINCT FROM 'true'::jsonb
     OR v_receipt.evidence_sha256 IS DISTINCT FROM v_expected_hash
  THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'S6_BOOTSTRAP_RECEIPT_INVALID';
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_attempt_count
  FROM s6_private.reservations AS r
  WHERE r.plan_id = p_plan_id;

  IF v_attempt_count > 6
     OR v_plan.legacy_reserved_atomic_usdc < 0
     OR v_plan.legacy_reserved_atomic_usdc > 120000
     OR v_plan.legacy_reserved_atomic_usdc % 20000 <> 0
     OR v_plan.legacy_reserved_atomic_usdc + (v_attempt_count * 20000) > 120000
  THEN
    RAISE EXCEPTION USING
      ERRCODE = '23514',
      MESSAGE = 'S6_ATTEMPT_HISTORY_OVER_CAP';
  END IF;

  SELECT pg_catalog.jsonb_build_object(
    'schemaVersion', v_schema_version::integer,
    'planId', p.plan_id,
    'generationId', p.generation_id::text,
    'policyFingerprint', p.policy_fingerprint,
    'legacyReservedAtomicUsdc', p.legacy_reserved_atomic_usdc::text,
    'bootstrapReceipt', pg_catalog.jsonb_build_object(
      'receiptId', v_receipt.idempotency_key,
      'sourceLedgerId', v_receipt.source_identity,
      'sourceMode', v_receipt.source_mode,
      'reservationCount', v_receipt.reservation_count::integer,
      'reservedAtomicUsdc', v_receipt.reserved_atomic_usdc::text,
      'receiptPayloadText', v_payload_text,
      'summarySha256', v_expected_hash
    ),
    'attempts', COALESCE(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'asset', r.asset_symbol,
          'requestChainId', r.request_chain_id,
          'expectedParticipants', r.expected_participants,
          'amountAtomicUsdc', r.amount_atomic_usdc::text,
          'status', COALESCE(o.status, 'reserved')
        ) || CASE
          WHEN o.transaction_hash IS NULL THEN '{}'::jsonb
          ELSE pg_catalog.jsonb_build_object('transaction', o.transaction_hash)
        END
        ORDER BY r.attempt_no
      ) FILTER (WHERE r.asset_symbol IS NOT NULL),
      '[]'::jsonb
    )
  )
  INTO v_snapshot
  FROM s6_private.plans AS p
  LEFT JOIN s6_private.reservations AS r ON r.plan_id = p.plan_id
  LEFT JOIN s6_private.outcomes AS o
    ON o.plan_id = r.plan_id AND o.asset_symbol = r.asset_symbol
  WHERE p.plan_id = p_plan_id
    AND p.bootstrap_key = v_receipt.idempotency_key
  GROUP BY p.plan_id, p.generation_id, p.policy_fingerprint,
           p.legacy_reserved_atomic_usdc;

  RETURN v_snapshot;
END
$function$;

-- Pin the owner and search path of every SECURITY DEFINER runtime function.
ALTER FUNCTION s6_private.prevent_mutation() OWNER TO postgres;
ALTER FUNCTION s6_private.prevent_mutation() SET search_path TO pg_catalog;
ALTER FUNCTION s6_private.snapshot(text) OWNER TO postgres;
ALTER FUNCTION s6_private.snapshot(text) SET search_path TO '';
ALTER FUNCTION public.s6_ledger_read_plan(text) OWNER TO postgres;
ALTER FUNCTION public.s6_ledger_read_plan(text) SET search_path TO '';
ALTER FUNCTION public.s6_ledger_reserve_attempt(text, text, text, integer, jsonb, bigint, bigint)
  OWNER TO postgres;
ALTER FUNCTION public.s6_ledger_reserve_attempt(text, text, text, integer, jsonb, bigint, bigint)
  SET search_path TO '';
ALTER FUNCTION public.s6_ledger_record_outcome(text, text, text, text) OWNER TO postgres;
ALTER FUNCTION public.s6_ledger_record_outcome(text, text, text, text) SET search_path TO '';

-- The owner-only bootstrap is SECURITY INVOKER, but its ownership and safe
-- path are pinned as well because it is the privileged installation entry.
ALTER FUNCTION s6_private.bootstrap_empty_plan(text, text, text, uuid, jsonb) OWNER TO postgres;
ALTER FUNCTION s6_private.bootstrap_empty_plan(text, text, text, uuid, jsonb)
  SET search_path TO '';

-- Reassert the narrow EXECUTE contract after replacing the snapshot function.
REVOKE ALL ON FUNCTION s6_private.prevent_mutation()
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION s6_private.snapshot(text)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION s6_private.bootstrap_empty_plan(text, text, text, uuid, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.s6_ledger_read_plan(text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.s6_ledger_reserve_attempt(text, text, text, integer, jsonb, bigint, bigint)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.s6_ledger_record_outcome(text, text, text, text)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.s6_ledger_read_plan(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.s6_ledger_reserve_attempt(text, text, text, integer, jsonb, bigint, bigint)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.s6_ledger_record_outcome(text, text, text, text)
  TO service_role;

COMMIT;
