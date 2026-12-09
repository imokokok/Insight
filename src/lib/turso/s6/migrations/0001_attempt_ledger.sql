-- S6's isolated Turso schema version 1. This file is not a Supabase migration
-- and does not consume the repository-wide Supabase migration sequence.
-- Runtime tokens need only the table-scoped read/add actions required by the
-- repository and must omit data_update/data_delete/schema_add/schema_update/
-- schema_delete. Triggers enforce append-only behavior for that runtime role;
-- they do not prevent a database administrator from dropping or restoring the
-- database, or a privileged operator from retargeting the runtime endpoint.

CREATE TABLE s6_attempt_ledger_schema (
  schema_version INTEGER PRIMARY KEY CHECK (schema_version = 1)
);

INSERT INTO s6_attempt_ledger_schema (schema_version) VALUES (1);

CREATE TRIGGER s6_attempt_ledger_schema_insert_once
BEFORE INSERT ON s6_attempt_ledger_schema
WHEN EXISTS (SELECT 1 FROM s6_attempt_ledger_schema)
BEGIN
  SELECT RAISE(ABORT, 'S6_SCHEMA_IMMUTABLE');
END;

CREATE TRIGGER s6_attempt_ledger_schema_no_update
BEFORE UPDATE ON s6_attempt_ledger_schema
BEGIN
  SELECT RAISE(ABORT, 'S6_SCHEMA_IMMUTABLE');
END;

CREATE TRIGGER s6_attempt_ledger_schema_no_delete
BEFORE DELETE ON s6_attempt_ledger_schema
BEGIN
  SELECT RAISE(ABORT, 'S6_SCHEMA_IMMUTABLE');
END;

CREATE TABLE s6_attempt_plans (
  plan_id TEXT PRIMARY KEY CHECK (plan_id = 'insight-s6-base-capped-v1'),
  generation_id TEXT NOT NULL UNIQUE CHECK (length(generation_id) = 36),
  policy_fingerprint TEXT NOT NULL
    CHECK (policy_fingerprint = '14bd21792ff8995dc157b72274cd8f2e21a42b2bdd5d1fc1d5eaf2462d7a6120'),
  payment_network TEXT NOT NULL CHECK (payment_network = 'eip155:8453'),
  request_chain_id INTEGER NOT NULL CHECK (request_chain_id = 1),
  payment_chain_id INTEGER NOT NULL CHECK (payment_chain_id = 8453),
  payment_asset TEXT NOT NULL
    CHECK (payment_asset = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'),
  pay_to TEXT NOT NULL
    CHECK (pay_to = '0x5fbbbcbf2ade44f5c604e5e55f11945e1addd231'),
  item_cap_atomic_usdc INTEGER NOT NULL CHECK (item_cap_atomic_usdc = 20000),
  total_cap_atomic_usdc INTEGER NOT NULL CHECK (total_cap_atomic_usdc = 120000),
  participants_json TEXT NOT NULL
    CHECK (participants_json = '["api3","band","chainlink","dia","reflector","twap"]'),
  created_at TEXT NOT NULL
);

CREATE TRIGGER s6_attempt_plans_insert_once
BEFORE INSERT ON s6_attempt_plans
WHEN EXISTS (SELECT 1 FROM s6_attempt_plans)
BEGIN
  SELECT RAISE(ABORT, 'S6_PLAN_ALREADY_EXISTS');
END;

CREATE TRIGGER s6_attempt_plans_no_update
BEFORE UPDATE ON s6_attempt_plans
BEGIN
  SELECT RAISE(ABORT, 'S6_PLAN_IMMUTABLE');
END;

CREATE TRIGGER s6_attempt_plans_no_delete
BEFORE DELETE ON s6_attempt_plans
BEGIN
  SELECT RAISE(ABORT, 'S6_PLAN_IMMUTABLE');
END;

CREATE TABLE s6_attempt_reservations (
  plan_id TEXT NOT NULL CHECK (plan_id = 'insight-s6-base-capped-v1'),
  attempt_no INTEGER NOT NULL CHECK (attempt_no BETWEEN 1 AND 6),
  participant TEXT NOT NULL
    CHECK (participant IN ('api3', 'band', 'chainlink', 'dia', 'reflector', 'twap')),
  amount_atomic_usdc INTEGER NOT NULL CHECK (amount_atomic_usdc = 20000),
  reserved_at TEXT NOT NULL,
  PRIMARY KEY (plan_id, participant),
  UNIQUE (plan_id, attempt_no)
);

CREATE TRIGGER s6_attempt_reservations_validate_insert
BEFORE INSERT ON s6_attempt_reservations
WHEN
  NEW.plan_id <> 'insight-s6-base-capped-v1'
  OR NEW.amount_atomic_usdc <> 20000
  OR NOT EXISTS (
    SELECT 1 FROM s6_attempt_plans
    WHERE plan_id = NEW.plan_id
      AND policy_fingerprint = '14bd21792ff8995dc157b72274cd8f2e21a42b2bdd5d1fc1d5eaf2462d7a6120'
  )
  OR NEW.attempt_no <> COALESCE((
    SELECT MAX(attempt_no) + 1 FROM s6_attempt_reservations WHERE plan_id = NEW.plan_id
  ), 1)
  OR NOT (
    (NEW.attempt_no = 1 AND NEW.participant = 'api3') OR
    (NEW.attempt_no = 2 AND NEW.participant = 'band') OR
    (NEW.attempt_no = 3 AND NEW.participant = 'chainlink') OR
    (NEW.attempt_no = 4 AND NEW.participant = 'dia') OR
    (NEW.attempt_no = 5 AND NEW.participant = 'reflector') OR
    (NEW.attempt_no = 6 AND NEW.participant = 'twap')
  )
  OR EXISTS (
    SELECT 1 FROM s6_attempt_reservations
    WHERE plan_id = NEW.plan_id
      AND (participant = NEW.participant OR attempt_no = NEW.attempt_no)
  )
  OR COALESCE((
    SELECT SUM(amount_atomic_usdc) FROM s6_attempt_reservations WHERE plan_id = NEW.plan_id
  ), 0) + NEW.amount_atomic_usdc > 120000
BEGIN
  SELECT RAISE(ABORT, 'S6_RESERVATION_REJECTED');
END;

CREATE TRIGGER s6_attempt_reservations_no_update
BEFORE UPDATE ON s6_attempt_reservations
BEGIN
  SELECT RAISE(ABORT, 'S6_RESERVATION_IMMUTABLE');
END;

CREATE TRIGGER s6_attempt_reservations_no_delete
BEFORE DELETE ON s6_attempt_reservations
BEGIN
  SELECT RAISE(ABORT, 'S6_RESERVATION_IMMUTABLE');
END;

CREATE TABLE s6_attempt_outcomes (
  plan_id TEXT NOT NULL CHECK (plan_id = 'insight-s6-base-capped-v1'),
  participant TEXT NOT NULL
    CHECK (participant IN ('api3', 'band', 'chainlink', 'dia', 'reflector', 'twap')),
  status TEXT NOT NULL CHECK (status IN ('confirmed', 'failed', 'unknown')),
  transaction_hash TEXT
    CHECK (
      transaction_hash IS NULL OR (
        length(transaction_hash) = 66
        AND substr(transaction_hash, 1, 2) = '0x'
        AND substr(transaction_hash, 3) NOT GLOB '*[^0-9a-fA-F]*'
      )
    ),
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (plan_id, participant),
  CHECK (status <> 'confirmed' OR transaction_hash IS NOT NULL)
);

CREATE TRIGGER s6_attempt_outcomes_validate_insert
BEFORE INSERT ON s6_attempt_outcomes
WHEN
  NEW.plan_id <> 'insight-s6-base-capped-v1'
  OR NOT EXISTS (
    SELECT 1 FROM s6_attempt_reservations
    WHERE plan_id = NEW.plan_id AND participant = NEW.participant
  )
  OR EXISTS (
    SELECT 1 FROM s6_attempt_outcomes
    WHERE plan_id = NEW.plan_id AND participant = NEW.participant
  )
BEGIN
  SELECT RAISE(ABORT, 'S6_OUTCOME_REJECTED');
END;

CREATE TRIGGER s6_attempt_outcomes_no_update
BEFORE UPDATE ON s6_attempt_outcomes
BEGIN
  SELECT RAISE(ABORT, 'S6_OUTCOME_IMMUTABLE');
END;

CREATE TRIGGER s6_attempt_outcomes_no_delete
BEFORE DELETE ON s6_attempt_outcomes
BEGIN
  SELECT RAISE(ABORT, 'S6_OUTCOME_IMMUTABLE');
END;
