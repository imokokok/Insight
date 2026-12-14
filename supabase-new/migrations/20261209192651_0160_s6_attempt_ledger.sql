-- S6 Supabase/PostgreSQL 17 attempt ledger.
-- This migration creates schema and RPCs only; it does not initialize a plan.
-- The database owner may bootstrap the zero plan only after external read-only
-- evidence and human review support every source-absence/write-fence attestation.
-- The normalized payload digest proves payload integrity, not those underlying facts.
-- Existing or unknown Turso history is rejected and requires a separate import contract.

BEGIN;

DO $migration$
BEGIN
  IF pg_catalog.to_regnamespace('s6_private') IS NOT NULL
     OR EXISTS (
       SELECT 1
       FROM pg_catalog.pg_class AS c
       JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
       WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
         AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
         AND pg_catalog.left(c.relname, 3) = 's6_'
     )
     OR EXISTS (
       SELECT 1
       FROM pg_catalog.pg_proc AS p
       JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
       WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
         AND pg_catalog.left(p.proname, 10) = 's6_ledger_'
     )
  THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'S6_PARTIAL_STATE',
      DETAIL = 'S6 objects already exist; inspect them before applying this migration.';
  END IF;
END
$migration$;

CREATE SCHEMA s6_private AUTHORIZATION postgres;
COMMENT ON SCHEMA s6_private IS
  'Private, append-only S6 attempt ledger. Runtime access is through narrowly granted SECURITY DEFINER RPCs.';

CREATE TABLE s6_private.schema_version (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  version smallint NOT NULL CHECK (version = 2)
);
INSERT INTO s6_private.schema_version (singleton, version) VALUES (true, 2);

CREATE TABLE s6_private.bootstrap_receipts (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  idempotency_key text NOT NULL UNIQUE,
  source_identity text NOT NULL
    CHECK (source_identity = 'insight-imokokok.aws-ap-southeast-1.turso.io'),
  source_schema_status text NOT NULL
    CHECK (source_schema_status = 'source_schema_absent_verified'),
  source_schema_version text NOT NULL CHECK (source_schema_version = 'absent'),
  source_mode text NOT NULL CHECK (source_mode = 'schema_absent_verified'),
  reservation_count smallint NOT NULL CHECK (reservation_count = 0),
  reserved_atomic_usdc bigint NOT NULL CHECK (reserved_atomic_usdc = 0),
  cutover_id uuid NOT NULL UNIQUE,
  target_plan_id text NOT NULL CHECK (target_plan_id = 'insight-s6-base-assets-v2'),
  target_generation_id uuid NOT NULL,
  verification_payload jsonb NOT NULL,
  evidence_sha256 text NOT NULL
    CHECK (evidence_sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  UNIQUE (idempotency_key, target_plan_id, target_generation_id)
);

CREATE TABLE s6_private.plans (
  plan_id text PRIMARY KEY
    CHECK (plan_id = 'insight-s6-base-assets-v2'),
  generation_id uuid NOT NULL UNIQUE,
  policy_fingerprint text NOT NULL
    CHECK (policy_fingerprint = 'de6cfd27a57dbc033908e1615afa74a7e8a0e453646bb8f1b658205551f08519'),
  payment_network text NOT NULL CHECK (payment_network = 'eip155:8453'),
  request_chain_id integer NOT NULL CHECK (request_chain_id = 1),
  payment_chain_id integer NOT NULL CHECK (payment_chain_id = 8453),
  payment_asset text NOT NULL
    CHECK (payment_asset = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'),
  pay_to text NOT NULL
    CHECK (pay_to = '0x5fbbbcbf2ade44f5c604e5e55f11945e1addd231'),
  item_cap_atomic_usdc bigint NOT NULL CHECK (item_cap_atomic_usdc = 20000),
  total_cap_atomic_usdc bigint NOT NULL CHECK (total_cap_atomic_usdc = 120000),
  trade_action text NOT NULL CHECK (trade_action = 'swap'),
  trade_amount_usd integer NOT NULL CHECK (trade_amount_usd = 1000),
  asset_requests_json jsonb NOT NULL CHECK (
    asset_requests_json =
      '[{"asset":"BTC","requestChainId":1,"action":"swap","tradeAmountUsd":1000,"expectedParticipants":["api3","band","chainlink","dia","reflector","twap"]},{"asset":"ETH","requestChainId":1,"action":"swap","tradeAmountUsd":1000,"expectedParticipants":["api3","band","chainlink","dia","reflector","twap"]},{"asset":"USDC","requestChainId":1,"action":"swap","tradeAmountUsd":1000,"expectedParticipants":["api3","band","chainlink","dia","reflector","twap"]},{"asset":"COMP","requestChainId":1,"action":"swap","tradeAmountUsd":1000,"expectedParticipants":["api3","chainlink","dia","twap"]},{"asset":"UNI","requestChainId":1,"action":"swap","tradeAmountUsd":1000,"expectedParticipants":["api3","band","chainlink","dia","reflector","twap"]},{"asset":"BNB","requestChainId":1,"action":"swap","tradeAmountUsd":1000,"expectedParticipants":["band","chainlink","dia"]}]'::jsonb
  ),
  legacy_reserved_atomic_usdc bigint NOT NULL
    CHECK (legacy_reserved_atomic_usdc = 0),
  bootstrap_key text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  FOREIGN KEY (bootstrap_key, plan_id, generation_id)
    REFERENCES s6_private.bootstrap_receipts (
      idempotency_key, target_plan_id, target_generation_id
    )
);

CREATE TABLE s6_private.reservations (
  plan_id text NOT NULL
    REFERENCES s6_private.plans (plan_id),
  attempt_no smallint NOT NULL CHECK (attempt_no BETWEEN 1 AND 6),
  asset_symbol text NOT NULL
    CHECK (asset_symbol IN ('BTC', 'ETH', 'USDC', 'COMP', 'UNI', 'BNB')),
  request_chain_id integer NOT NULL CHECK (request_chain_id = 1),
  expected_participants jsonb NOT NULL CHECK (
    (asset_symbol IN ('BTC', 'ETH', 'USDC', 'UNI')
      AND expected_participants = '["api3","band","chainlink","dia","reflector","twap"]'::jsonb)
    OR (asset_symbol = 'COMP'
      AND expected_participants = '["api3","chainlink","dia","twap"]'::jsonb)
    OR (asset_symbol = 'BNB'
      AND expected_participants = '["band","chainlink","dia"]'::jsonb)
  ),
  amount_atomic_usdc bigint NOT NULL CHECK (amount_atomic_usdc = 20000),
  reserved_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (plan_id, asset_symbol),
  UNIQUE (plan_id, attempt_no)
);

CREATE TABLE s6_private.outcomes (
  plan_id text NOT NULL,
  asset_symbol text NOT NULL,
  status text NOT NULL CHECK (status IN ('confirmed', 'failed', 'unknown')),
  transaction_hash text
    CHECK (transaction_hash IS NULL OR transaction_hash ~* '^0x[0-9a-f]{64}$'),
  recorded_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  PRIMARY KEY (plan_id, asset_symbol),
  FOREIGN KEY (plan_id, asset_symbol)
    REFERENCES s6_private.reservations (plan_id, asset_symbol),
  CHECK (status <> 'confirmed' OR transaction_hash IS NOT NULL)
);

CREATE FUNCTION s6_private.prevent_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $function$
BEGIN
  RAISE EXCEPTION USING
    ERRCODE = '42501',
    MESSAGE = 'S6_IMMUTABLE_LEDGER_ROW';
END
$function$;

CREATE TRIGGER schema_version_no_update_delete
BEFORE UPDATE OR DELETE ON s6_private.schema_version
FOR EACH ROW EXECUTE FUNCTION s6_private.prevent_mutation();
CREATE TRIGGER bootstrap_receipts_no_update_delete
BEFORE UPDATE OR DELETE ON s6_private.bootstrap_receipts
FOR EACH ROW EXECUTE FUNCTION s6_private.prevent_mutation();
CREATE TRIGGER plans_no_update_delete
BEFORE UPDATE OR DELETE ON s6_private.plans
FOR EACH ROW EXECUTE FUNCTION s6_private.prevent_mutation();
CREATE TRIGGER reservations_no_update_delete
BEFORE UPDATE OR DELETE ON s6_private.reservations
FOR EACH ROW EXECUTE FUNCTION s6_private.prevent_mutation();
CREATE TRIGGER outcomes_no_update_delete
BEFORE UPDATE OR DELETE ON s6_private.outcomes
FOR EACH ROW EXECUTE FUNCTION s6_private.prevent_mutation();

ALTER TABLE s6_private.schema_version ENABLE ROW LEVEL SECURITY;
ALTER TABLE s6_private.schema_version FORCE ROW LEVEL SECURITY;
ALTER TABLE s6_private.bootstrap_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE s6_private.bootstrap_receipts FORCE ROW LEVEL SECURITY;
ALTER TABLE s6_private.plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE s6_private.plans FORCE ROW LEVEL SECURITY;
ALTER TABLE s6_private.reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE s6_private.reservations FORCE ROW LEVEL SECURITY;
ALTER TABLE s6_private.outcomes ENABLE ROW LEVEL SECURITY;
ALTER TABLE s6_private.outcomes FORCE ROW LEVEL SECURITY;

REVOKE ALL ON SCHEMA s6_private FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON ALL TABLES IN SCHEMA s6_private FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION s6_private.snapshot(p_plan_id text)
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
  v_snapshot jsonb;
  v_attempt_count integer;
BEGIN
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

  v_expected_hash := pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(v_receipt.verification_payload::text, 'UTF8')),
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
      'summarySha256', v_receipt.evidence_sha256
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

CREATE FUNCTION s6_private.bootstrap_empty_plan(
  p_plan_id text,
  p_policy_fingerprint text,
  p_source_identity text,
  p_cutover_id uuid,
  p_source_evidence jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  v_receipt_key text;
  v_generation_id uuid;
  v_existing_receipt s6_private.bootstrap_receipts%ROWTYPE;
  v_existing_plan s6_private.plans%ROWTYPE;
  v_receipt_found boolean;
  v_plan_found boolean;
  v_key_count integer;
  v_payload jsonb;
  v_evidence_sha256 text;
BEGIN
  IF p_plan_id IS DISTINCT FROM 'insight-s6-base-assets-v2'
     OR p_policy_fingerprint IS DISTINCT FROM
       'de6cfd27a57dbc033908e1615afa74a7e8a0e453646bb8f1b658205551f08519'
     OR p_source_identity IS DISTINCT FROM
       'insight-imokokok.aws-ap-southeast-1.turso.io'
     OR p_cutover_id IS NULL
  THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'S6_BOOTSTRAP_IDENTITY_INVALID';
  END IF;

  IF pg_catalog.jsonb_typeof(p_source_evidence) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = 'S6_BOOTSTRAP_EVIDENCE_INVALID';
  END IF;

  SELECT pg_catalog.count(*)::integer INTO v_key_count
  FROM pg_catalog.jsonb_object_keys(p_source_evidence);

  IF v_key_count <> 14
     OR NOT (p_source_evidence ?& ARRAY[
       'sourceSchemaStatus',
       'sourceSchemaVersion',
       'missingSourceTables',
       'writerIdentityVerified',
       'noAlternativeDatabaseOrBranch',
       'noAlternativeLedger',
       'noLocalJournal',
       'noExternalAttempts',
       'noLedgerlessAttempts',
       'targetHasNoPartialS6State',
       'legacyWriterFrozen',
       'inFlightDrained',
       'recoveryHistoryReviewed',
       'sourceHistoryNoPriorLedgerDeletion'
     ])
     OR p_source_evidence->>'sourceSchemaStatus'
       IS DISTINCT FROM 'source_schema_absent_verified'
     OR p_source_evidence->>'sourceSchemaVersion' IS DISTINCT FROM 'absent'
     OR p_source_evidence->'missingSourceTables' IS DISTINCT FROM
       '["s6_attempt_ledger_schema","s6_attempt_plans","s6_attempt_reservations","s6_attempt_outcomes","s6_attempt_ledger_schema_v2","s6_asset_attempt_plans_v2","s6_asset_attempt_reservations_v2","s6_asset_attempt_outcomes_v2"]'::jsonb
     OR p_source_evidence->'writerIdentityVerified' IS DISTINCT FROM 'true'::jsonb
     OR p_source_evidence->'noAlternativeDatabaseOrBranch' IS DISTINCT FROM 'true'::jsonb
     OR p_source_evidence->'noAlternativeLedger' IS DISTINCT FROM 'true'::jsonb
     OR p_source_evidence->'noLocalJournal' IS DISTINCT FROM 'true'::jsonb
     OR p_source_evidence->'noExternalAttempts' IS DISTINCT FROM 'true'::jsonb
     OR p_source_evidence->'noLedgerlessAttempts' IS DISTINCT FROM 'true'::jsonb
     OR p_source_evidence->'targetHasNoPartialS6State' IS DISTINCT FROM 'true'::jsonb
     OR p_source_evidence->'legacyWriterFrozen' IS DISTINCT FROM 'true'::jsonb
     OR p_source_evidence->'inFlightDrained' IS DISTINCT FROM 'true'::jsonb
     OR p_source_evidence->'recoveryHistoryReviewed' IS DISTINCT FROM 'true'::jsonb
     OR p_source_evidence->'sourceHistoryNoPriorLedgerDeletion' IS DISTINCT FROM 'true'::jsonb
  THEN
    RAISE EXCEPTION USING
      ERRCODE = '22023',
      MESSAGE = 'S6_BOOTSTRAP_EVIDENCE_INVALID';
  END IF;

  v_receipt_key := 's6-empty-bootstrap:' || p_source_identity || ':' || p_cutover_id::text;

  -- Serialize first-time bootstrap even before the plan row exists.
  PERFORM pg_catalog.pg_advisory_xact_lock(70652026160001);

  SELECT r.* INTO v_existing_receipt
  FROM s6_private.bootstrap_receipts AS r
  WHERE r.singleton;
  v_receipt_found := FOUND;

  SELECT p.* INTO v_existing_plan
  FROM s6_private.plans AS p
  WHERE p.plan_id = p_plan_id;
  v_plan_found := FOUND;

  IF v_receipt_found OR v_plan_found THEN
    IF v_receipt_found AND v_plan_found THEN
      v_payload := p_source_evidence || pg_catalog.jsonb_build_object(
        'sourceDatabaseIdentity', p_source_identity,
        'sourceMode', 'schema_absent_verified',
        'reservationCount', 0,
        'reservedAtomicUsdc', '0',
        'cutoverId', p_cutover_id::text,
        'targetPlanId', p_plan_id,
        'targetGenerationId', v_existing_plan.generation_id::text
      );
      v_evidence_sha256 := pg_catalog.encode(
        pg_catalog.sha256(pg_catalog.convert_to(v_payload::text, 'UTF8')),
        'hex'
      );

      IF v_existing_receipt.idempotency_key = v_receipt_key
         AND v_existing_receipt.source_identity = p_source_identity
         AND v_existing_receipt.source_schema_status = 'source_schema_absent_verified'
         AND v_existing_receipt.source_schema_version = 'absent'
         AND v_existing_receipt.source_mode = 'schema_absent_verified'
         AND v_existing_receipt.reservation_count = 0
         AND v_existing_receipt.reserved_atomic_usdc = 0
         AND v_existing_receipt.cutover_id = p_cutover_id
         AND v_existing_receipt.target_plan_id = p_plan_id
         AND v_existing_receipt.target_generation_id = v_existing_plan.generation_id
         AND v_existing_receipt.verification_payload = v_payload
         AND v_existing_receipt.evidence_sha256 = v_evidence_sha256
         AND v_existing_plan.policy_fingerprint = p_policy_fingerprint
         AND v_existing_plan.generation_id = v_existing_receipt.target_generation_id
         AND v_existing_plan.legacy_reserved_atomic_usdc = 0
         AND v_existing_plan.bootstrap_key = v_receipt_key
      THEN
        RETURN s6_private.snapshot(p_plan_id);
      END IF;
    END IF;

    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'S6_BOOTSTRAP_PARTIAL_OR_CONFLICTING_STATE';
  END IF;

  v_generation_id := pg_catalog.gen_random_uuid();
  v_payload := p_source_evidence || pg_catalog.jsonb_build_object(
    'sourceDatabaseIdentity', p_source_identity,
    'sourceMode', 'schema_absent_verified',
    'reservationCount', 0,
    'reservedAtomicUsdc', '0',
    'cutoverId', p_cutover_id::text,
    'targetPlanId', p_plan_id,
    'targetGenerationId', v_generation_id::text
  );
  v_evidence_sha256 := pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(v_payload::text, 'UTF8')),
    'hex'
  );

  INSERT INTO s6_private.bootstrap_receipts (
    singleton,
    idempotency_key,
    source_identity,
    source_schema_status,
    source_schema_version,
    source_mode,
    reservation_count,
    reserved_atomic_usdc,
    cutover_id,
    target_plan_id,
    target_generation_id,
    verification_payload,
    evidence_sha256
  ) VALUES (
    true,
    v_receipt_key,
    p_source_identity,
    'source_schema_absent_verified',
    'absent',
    'schema_absent_verified',
    0,
    0,
    p_cutover_id,
    p_plan_id,
    v_generation_id,
    v_payload,
    v_evidence_sha256
  );

  INSERT INTO s6_private.plans (
    plan_id,
    generation_id,
    policy_fingerprint,
    payment_network,
    request_chain_id,
    payment_chain_id,
    payment_asset,
    pay_to,
    item_cap_atomic_usdc,
    total_cap_atomic_usdc,
    trade_action,
    trade_amount_usd,
    asset_requests_json,
    legacy_reserved_atomic_usdc,
    bootstrap_key
  ) VALUES (
    p_plan_id,
    v_generation_id,
    p_policy_fingerprint,
    'eip155:8453',
    1,
    8453,
    '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    '0x5fbbbcbf2ade44f5c604e5e55f11945e1addd231',
    20000,
    120000,
    'swap',
    1000,
    '[{"asset":"BTC","requestChainId":1,"action":"swap","tradeAmountUsd":1000,"expectedParticipants":["api3","band","chainlink","dia","reflector","twap"]},{"asset":"ETH","requestChainId":1,"action":"swap","tradeAmountUsd":1000,"expectedParticipants":["api3","band","chainlink","dia","reflector","twap"]},{"asset":"USDC","requestChainId":1,"action":"swap","tradeAmountUsd":1000,"expectedParticipants":["api3","band","chainlink","dia","reflector","twap"]},{"asset":"COMP","requestChainId":1,"action":"swap","tradeAmountUsd":1000,"expectedParticipants":["api3","chainlink","dia","twap"]},{"asset":"UNI","requestChainId":1,"action":"swap","tradeAmountUsd":1000,"expectedParticipants":["api3","band","chainlink","dia","reflector","twap"]},{"asset":"BNB","requestChainId":1,"action":"swap","tradeAmountUsd":1000,"expectedParticipants":["band","chainlink","dia"]}]'::jsonb,
    0,
    v_receipt_key
  );

  -- Receipt and zero plan are committed by the same function statement.
  RETURN s6_private.snapshot(p_plan_id);
END
$function$;

CREATE FUNCTION public.s6_ledger_read_plan(p_plan_id text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF p_plan_id IS DISTINCT FROM 'insight-s6-base-assets-v2' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'S6_PLAN_ID_MISMATCH';
  END IF;
  RETURN s6_private.snapshot(p_plan_id);
END
$function$;

CREATE FUNCTION public.s6_ledger_reserve_attempt(
  p_plan_id text,
  p_policy_fingerprint text,
  p_asset_symbol text,
  p_request_chain_id integer,
  p_expected_participants jsonb,
  p_amount_atomic_usdc bigint,
  p_total_cap_atomic_usdc bigint
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_plan s6_private.plans%ROWTYPE;
  v_count integer;
  v_next_asset text;
  v_expected_participants jsonb;
BEGIN
  IF p_plan_id IS DISTINCT FROM 'insight-s6-base-assets-v2'
     OR p_policy_fingerprint IS DISTINCT FROM
       'de6cfd27a57dbc033908e1615afa74a7e8a0e453646bb8f1b658205551f08519'
     OR p_request_chain_id IS DISTINCT FROM 1
     OR p_amount_atomic_usdc IS DISTINCT FROM 20000
     OR p_total_cap_atomic_usdc IS DISTINCT FROM 120000
  THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'S6_RESERVATION_POLICY_MISMATCH';
  END IF;

  v_expected_participants := CASE p_asset_symbol
    WHEN 'BTC' THEN '["api3","band","chainlink","dia","reflector","twap"]'::jsonb
    WHEN 'ETH' THEN '["api3","band","chainlink","dia","reflector","twap"]'::jsonb
    WHEN 'USDC' THEN '["api3","band","chainlink","dia","reflector","twap"]'::jsonb
    WHEN 'COMP' THEN '["api3","chainlink","dia","twap"]'::jsonb
    WHEN 'UNI' THEN '["api3","band","chainlink","dia","reflector","twap"]'::jsonb
    WHEN 'BNB' THEN '["band","chainlink","dia"]'::jsonb
    ELSE NULL
  END;

  IF v_expected_participants IS NULL
     OR p_expected_participants IS DISTINCT FROM v_expected_participants
  THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'S6_RESERVATION_REQUEST_INVALID';
  END IF;

  SELECT p.* INTO v_plan
  FROM s6_private.plans AS p
  WHERE p.plan_id = p_plan_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'S6_PLAN_NOT_INITIALIZED';
  END IF;

  IF v_plan.policy_fingerprint <> p_policy_fingerprint
     OR v_plan.legacy_reserved_atomic_usdc <> 0
  THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'S6_LEDGER_NOT_ELIGIBLE_FOR_RESERVATION';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM s6_private.reservations AS r
    WHERE r.plan_id = p_plan_id AND r.asset_symbol = p_asset_symbol
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23505', MESSAGE = 'S6_ASSET_ALREADY_RESERVED';
  END IF;

  SELECT pg_catalog.count(*)::integer INTO v_count
  FROM s6_private.reservations AS r
  WHERE r.plan_id = p_plan_id;

  IF v_count >= 6 THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'S6_TOTAL_CAP_REACHED';
  END IF;

  v_next_asset := CASE v_count + 1
    WHEN 1 THEN 'BTC'
    WHEN 2 THEN 'ETH'
    WHEN 3 THEN 'USDC'
    WHEN 4 THEN 'COMP'
    WHEN 5 THEN 'UNI'
    WHEN 6 THEN 'BNB'
    ELSE NULL
  END;

  IF p_asset_symbol IS DISTINCT FROM v_next_asset
     OR v_plan.legacy_reserved_atomic_usdc + ((v_count + 1) * 20000) > p_total_cap_atomic_usdc
  THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'S6_RESERVATION_ORDER_OR_CAP_REJECTED';
  END IF;

  INSERT INTO s6_private.reservations (
    plan_id,
    attempt_no,
    asset_symbol,
    request_chain_id,
    expected_participants,
    amount_atomic_usdc
  ) VALUES (
    p_plan_id,
    v_count + 1,
    p_asset_symbol,
    p_request_chain_id,
    p_expected_participants,
    p_amount_atomic_usdc
  );

  RETURN s6_private.snapshot(p_plan_id);
END
$function$;

CREATE FUNCTION public.s6_ledger_record_outcome(
  p_plan_id text,
  p_asset_symbol text,
  p_status text,
  p_transaction_hash text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_plan s6_private.plans%ROWTYPE;
  v_existing s6_private.outcomes%ROWTYPE;
  v_transaction_hash text;
  v_existing_found boolean;
BEGIN
  IF p_plan_id IS DISTINCT FROM 'insight-s6-base-assets-v2'
     OR p_asset_symbol NOT IN ('BTC', 'ETH', 'USDC', 'COMP', 'UNI', 'BNB')
     OR p_status NOT IN ('confirmed', 'failed', 'unknown')
     OR (p_transaction_hash IS NOT NULL AND p_transaction_hash !~* '^0x[0-9a-f]{64}$')
     OR (p_status = 'confirmed' AND p_transaction_hash IS NULL)
  THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'S6_OUTCOME_REQUEST_INVALID';
  END IF;

  v_transaction_hash := CASE
    WHEN p_transaction_hash IS NULL THEN NULL
    ELSE pg_catalog.lower(p_transaction_hash)
  END;

  SELECT p.* INTO v_plan
  FROM s6_private.plans AS p
  WHERE p.plan_id = p_plan_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'S6_PLAN_NOT_INITIALIZED';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM s6_private.reservations AS r
    WHERE r.plan_id = p_plan_id AND r.asset_symbol = p_asset_symbol
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'S6_ATTEMPT_NOT_RESERVED';
  END IF;

  SELECT o.* INTO v_existing
  FROM s6_private.outcomes AS o
  WHERE o.plan_id = p_plan_id AND o.asset_symbol = p_asset_symbol;
  v_existing_found := FOUND;

  IF v_existing_found THEN
    IF v_existing.status = p_status
       AND v_existing.transaction_hash IS NOT DISTINCT FROM v_transaction_hash
    THEN
      RETURN s6_private.snapshot(p_plan_id);
    END IF;
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'S6_OUTCOME_CONFLICT';
  END IF;

  INSERT INTO s6_private.outcomes (
    plan_id,
    asset_symbol,
    status,
    transaction_hash
  ) VALUES (
    p_plan_id,
    p_asset_symbol,
    p_status,
    v_transaction_hash
  );

  RETURN s6_private.snapshot(p_plan_id);
END
$function$;

REVOKE ALL ON FUNCTION s6_private.prevent_mutation() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION s6_private.snapshot(text) FROM PUBLIC, anon, authenticated, service_role;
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

COMMENT ON TABLE s6_private.bootstrap_receipts IS
  'Single-use, owner-attested receipt for the verified-absent source path. It stores only aggregate cutover evidence, never attempt events or credentials.';
COMMENT ON FUNCTION s6_private.bootstrap_empty_plan(text, text, text, uuid, jsonb) IS
  'Invoker-only bootstrap for the database owner. It normalizes and hashes source-absence evidence, then atomically records the receipt and zero plan.';
COMMENT ON FUNCTION public.s6_ledger_reserve_attempt(text, text, text, integer, jsonb, bigint, bigint) IS
  'Serializes fixed-order asset reservations on the plan row; each 20000-unit reservation is irrevocable.';
COMMENT ON FUNCTION public.s6_ledger_record_outcome(text, text, text, text) IS
  'Records one immutable terminal outcome. Unknown and failed outcomes keep the reservation charged.';

COMMIT;
