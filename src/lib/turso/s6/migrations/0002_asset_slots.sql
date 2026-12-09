-- S6 Turso schema version 2. Version 1 is published and immutable: it reserved
-- provider names as attempt slots. This migration adds asset-keyed tables and
-- keeps all version-1 reservations as an irrevocable legacy budget charge.
-- It is not a Supabase migration and does not consume the repository-wide
-- Supabase migration sequence.

CREATE TABLE s6_attempt_ledger_schema_v2 (
  schema_version INTEGER PRIMARY KEY CHECK (schema_version = 2)
);

INSERT INTO s6_attempt_ledger_schema_v2 (schema_version) VALUES (2);

CREATE TRIGGER s6_attempt_ledger_schema_v2_insert_once
BEFORE INSERT ON s6_attempt_ledger_schema_v2
WHEN EXISTS (SELECT 1 FROM s6_attempt_ledger_schema_v2)
BEGIN
  SELECT RAISE(ABORT, 'S6_SCHEMA_V2_IMMUTABLE');
END;

CREATE TRIGGER s6_attempt_ledger_schema_v2_no_update
BEFORE UPDATE ON s6_attempt_ledger_schema_v2
BEGIN
  SELECT RAISE(ABORT, 'S6_SCHEMA_V2_IMMUTABLE');
END;

CREATE TRIGGER s6_attempt_ledger_schema_v2_no_delete
BEFORE DELETE ON s6_attempt_ledger_schema_v2
BEGIN
  SELECT RAISE(ABORT, 'S6_SCHEMA_V2_IMMUTABLE');
END;

CREATE TABLE s6_asset_attempt_plans_v2 (
  plan_id TEXT PRIMARY KEY CHECK (plan_id = 'insight-s6-base-assets-v2'),
  generation_id TEXT NOT NULL UNIQUE CHECK (length(generation_id) = 36),
  policy_fingerprint TEXT NOT NULL
    CHECK (policy_fingerprint = 'de6cfd27a57dbc033908e1615afa74a7e8a0e453646bb8f1b658205551f08519'),
  payment_network TEXT NOT NULL CHECK (payment_network = 'eip155:8453'),
  request_chain_id INTEGER NOT NULL CHECK (request_chain_id = 1),
  payment_chain_id INTEGER NOT NULL CHECK (payment_chain_id = 8453),
  payment_asset TEXT NOT NULL
    CHECK (payment_asset = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'),
  pay_to TEXT NOT NULL
    CHECK (pay_to = '0x5fbbbcbf2ade44f5c604e5e55f11945e1addd231'),
  item_cap_atomic_usdc INTEGER NOT NULL CHECK (item_cap_atomic_usdc = 20000),
  total_cap_atomic_usdc INTEGER NOT NULL CHECK (total_cap_atomic_usdc = 120000),
  trade_action TEXT NOT NULL CHECK (trade_action = 'swap'),
  trade_amount_usd INTEGER NOT NULL CHECK (trade_amount_usd = 1000),
  asset_requests_json TEXT NOT NULL CHECK (
    asset_requests_json = '[{"asset":"BTC","requestChainId":1,"action":"swap","tradeAmountUsd":1000,"expectedParticipants":["api3","band","chainlink","dia","reflector","twap"]},{"asset":"ETH","requestChainId":1,"action":"swap","tradeAmountUsd":1000,"expectedParticipants":["api3","band","chainlink","dia","reflector","twap"]},{"asset":"USDC","requestChainId":1,"action":"swap","tradeAmountUsd":1000,"expectedParticipants":["api3","band","chainlink","dia","reflector","twap"]},{"asset":"COMP","requestChainId":1,"action":"swap","tradeAmountUsd":1000,"expectedParticipants":["api3","chainlink","dia","twap"]},{"asset":"UNI","requestChainId":1,"action":"swap","tradeAmountUsd":1000,"expectedParticipants":["api3","band","chainlink","dia","reflector","twap"]},{"asset":"BNB","requestChainId":1,"action":"swap","tradeAmountUsd":1000,"expectedParticipants":["band","chainlink","dia"]}]'
  ),
  legacy_reserved_atomic_usdc INTEGER NOT NULL
    CHECK (legacy_reserved_atomic_usdc BETWEEN 0 AND 120000)
    CHECK (legacy_reserved_atomic_usdc % 20000 = 0),
  created_at TEXT NOT NULL
);

CREATE TRIGGER s6_asset_attempt_plans_v2_validate_insert
BEFORE INSERT ON s6_asset_attempt_plans_v2
WHEN
  EXISTS (SELECT 1 FROM s6_asset_attempt_plans_v2)
  OR NOT EXISTS (
    SELECT 1 FROM s6_attempt_ledger_schema WHERE schema_version = 1
  )
  OR NEW.legacy_reserved_atomic_usdc <> COALESCE((
    SELECT SUM(amount_atomic_usdc)
    FROM s6_attempt_reservations
    WHERE plan_id = 'insight-s6-base-capped-v1'
  ), 0)
  OR COALESCE((
    SELECT COUNT(*) FROM s6_attempt_reservations
    WHERE plan_id = 'insight-s6-base-capped-v1'
  ), 0) > 6
  OR (
    COALESCE((
      SELECT COUNT(*) FROM s6_attempt_reservations
      WHERE plan_id = 'insight-s6-base-capped-v1'
    ), 0) > 0
    AND NOT EXISTS (
      SELECT 1 FROM s6_attempt_plans
      WHERE plan_id = 'insight-s6-base-capped-v1'
        AND policy_fingerprint = '14bd21792ff8995dc157b72274cd8f2e21a42b2bdd5d1fc1d5eaf2462d7a6120'
        AND payment_network = 'eip155:8453'
        AND request_chain_id = 1
        AND payment_chain_id = 8453
        AND payment_asset = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
        AND pay_to = '0x5fbbbcbf2ade44f5c604e5e55f11945e1addd231'
        AND item_cap_atomic_usdc = 20000
        AND total_cap_atomic_usdc = 120000
        AND participants_json = '["api3","band","chainlink","dia","reflector","twap"]'
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'S6_ASSET_PLAN_V2_REJECTED');
END;

CREATE TRIGGER s6_asset_attempt_plans_v2_no_update
BEFORE UPDATE ON s6_asset_attempt_plans_v2
BEGIN
  SELECT RAISE(ABORT, 'S6_ASSET_PLAN_V2_IMMUTABLE');
END;

CREATE TRIGGER s6_asset_attempt_plans_v2_no_delete
BEFORE DELETE ON s6_asset_attempt_plans_v2
BEGIN
  SELECT RAISE(ABORT, 'S6_ASSET_PLAN_V2_IMMUTABLE');
END;

CREATE TABLE s6_asset_attempt_reservations_v2 (
  plan_id TEXT NOT NULL CHECK (plan_id = 'insight-s6-base-assets-v2'),
  attempt_no INTEGER NOT NULL CHECK (attempt_no BETWEEN 1 AND 6),
  asset_symbol TEXT NOT NULL CHECK (asset_symbol IN ('BTC', 'ETH', 'USDC', 'COMP', 'UNI', 'BNB')),
  request_chain_id INTEGER NOT NULL CHECK (request_chain_id = 1),
  expected_participants_json TEXT NOT NULL,
  amount_atomic_usdc INTEGER NOT NULL CHECK (amount_atomic_usdc = 20000),
  reserved_at TEXT NOT NULL,
  PRIMARY KEY (plan_id, asset_symbol),
  UNIQUE (plan_id, attempt_no)
);

CREATE TRIGGER s6_asset_attempt_reservations_v2_validate_insert
BEFORE INSERT ON s6_asset_attempt_reservations_v2
WHEN
  NEW.plan_id <> 'insight-s6-base-assets-v2'
  OR NEW.request_chain_id <> 1
  OR NEW.amount_atomic_usdc <> 20000
  OR NOT EXISTS (
    SELECT 1 FROM s6_asset_attempt_plans_v2
    WHERE plan_id = NEW.plan_id
      AND policy_fingerprint = 'de6cfd27a57dbc033908e1615afa74a7e8a0e453646bb8f1b658205551f08519'
      AND legacy_reserved_atomic_usdc = 0
  )
  OR NEW.attempt_no <> COALESCE((
    SELECT MAX(attempt_no) + 1
    FROM s6_asset_attempt_reservations_v2
    WHERE plan_id = NEW.plan_id
  ), 1)
  OR NOT (
    (NEW.attempt_no = 1 AND NEW.asset_symbol = 'BTC'
      AND NEW.expected_participants_json = '["api3","band","chainlink","dia","reflector","twap"]') OR
    (NEW.attempt_no = 2 AND NEW.asset_symbol = 'ETH'
      AND NEW.expected_participants_json = '["api3","band","chainlink","dia","reflector","twap"]') OR
    (NEW.attempt_no = 3 AND NEW.asset_symbol = 'USDC'
      AND NEW.expected_participants_json = '["api3","band","chainlink","dia","reflector","twap"]') OR
    (NEW.attempt_no = 4 AND NEW.asset_symbol = 'COMP'
      AND NEW.expected_participants_json = '["api3","chainlink","dia","twap"]') OR
    (NEW.attempt_no = 5 AND NEW.asset_symbol = 'UNI'
      AND NEW.expected_participants_json = '["api3","band","chainlink","dia","reflector","twap"]') OR
    (NEW.attempt_no = 6 AND NEW.asset_symbol = 'BNB'
      AND NEW.expected_participants_json = '["band","chainlink","dia"]')
  )
  OR EXISTS (
    SELECT 1 FROM s6_asset_attempt_reservations_v2
    WHERE plan_id = NEW.plan_id
      AND (asset_symbol = NEW.asset_symbol OR attempt_no = NEW.attempt_no)
  )
  OR COALESCE((
    SELECT legacy_reserved_atomic_usdc
    FROM s6_asset_attempt_plans_v2
    WHERE plan_id = NEW.plan_id
  ), 120001) + COALESCE((
    SELECT SUM(amount_atomic_usdc)
    FROM s6_asset_attempt_reservations_v2
    WHERE plan_id = NEW.plan_id
  ), 0) + NEW.amount_atomic_usdc > 120000
BEGIN
  SELECT RAISE(ABORT, 'S6_ASSET_RESERVATION_V2_REJECTED');
END;

CREATE TRIGGER s6_asset_attempt_reservations_v2_no_update
BEFORE UPDATE ON s6_asset_attempt_reservations_v2
BEGIN
  SELECT RAISE(ABORT, 'S6_ASSET_RESERVATION_V2_IMMUTABLE');
END;

CREATE TRIGGER s6_asset_attempt_reservations_v2_no_delete
BEFORE DELETE ON s6_asset_attempt_reservations_v2
BEGIN
  SELECT RAISE(ABORT, 'S6_ASSET_RESERVATION_V2_IMMUTABLE');
END;

CREATE TABLE s6_asset_attempt_outcomes_v2 (
  plan_id TEXT NOT NULL CHECK (plan_id = 'insight-s6-base-assets-v2'),
  asset_symbol TEXT NOT NULL CHECK (asset_symbol IN ('BTC', 'ETH', 'USDC', 'COMP', 'UNI', 'BNB')),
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
  PRIMARY KEY (plan_id, asset_symbol),
  CHECK (status <> 'confirmed' OR transaction_hash IS NOT NULL)
);

CREATE TRIGGER s6_asset_attempt_outcomes_v2_validate_insert
BEFORE INSERT ON s6_asset_attempt_outcomes_v2
WHEN
  NEW.plan_id <> 'insight-s6-base-assets-v2'
  OR NOT EXISTS (
    SELECT 1 FROM s6_asset_attempt_reservations_v2
    WHERE plan_id = NEW.plan_id AND asset_symbol = NEW.asset_symbol
  )
  OR EXISTS (
    SELECT 1 FROM s6_asset_attempt_outcomes_v2
    WHERE plan_id = NEW.plan_id AND asset_symbol = NEW.asset_symbol
  )
BEGIN
  SELECT RAISE(ABORT, 'S6_ASSET_OUTCOME_V2_REJECTED');
END;

CREATE TRIGGER s6_asset_attempt_outcomes_v2_no_update
BEFORE UPDATE ON s6_asset_attempt_outcomes_v2
BEGIN
  SELECT RAISE(ABORT, 'S6_ASSET_OUTCOME_V2_IMMUTABLE');
END;

CREATE TRIGGER s6_asset_attempt_outcomes_v2_no_delete
BEFORE DELETE ON s6_asset_attempt_outcomes_v2
BEGIN
  SELECT RAISE(ABORT, 'S6_ASSET_OUTCOME_V2_IMMUTABLE');
END;
