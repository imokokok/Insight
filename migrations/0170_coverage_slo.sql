-- Forward-only coverage slots. No rollout is enabled by this migration.
CREATE TABLE coverage_slo_d1_rollout (
  cadence_seconds INTEGER NOT NULL CHECK (cadence_seconds IN (900, 1800)),
  policy_id TEXT NOT NULL,
  start_slot INTEGER NOT NULL CHECK (start_slot >= 0 AND start_slot % cadence_seconds = 0),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  retention_ready INTEGER NOT NULL DEFAULT 0 CHECK (retention_ready IN (0, 1)),
  CHECK (enabled = 0 OR retention_ready = 1),
  PRIMARY KEY (cadence_seconds, policy_id)
);
CREATE TABLE coverage_slo_d1_targets (
  target_id TEXT PRIMARY KEY NOT NULL,
  asset TEXT NOT NULL,
  chain_id INTEGER NOT NULL CHECK (chain_id > 0),
  policy_id TEXT NOT NULL,
  objective_bps INTEGER NOT NULL CHECK (objective_bps BETWEEN 1 AND 9999),
  enrolled_at_ms INTEGER NOT NULL CHECK (enrolled_at_ms >= 0)
);
-- Cadence is part of the key: 900s and 1800s are separate immutable ledgers.
CREATE TABLE coverage_slo_d1_samples (
  target_id TEXT NOT NULL REFERENCES coverage_slo_d1_targets(target_id),
  cadence_seconds INTEGER NOT NULL CHECK (cadence_seconds IN (900, 1800)),
  slot INTEGER NOT NULL CHECK (slot >= 0 AND slot % cadence_seconds = 0),
  status TEXT NOT NULL CHECK (length(status) BETWEEN 1 AND 64),
  signed_ready INTEGER NOT NULL CHECK (signed_ready IN (0, 1)),
  reasons_json TEXT NOT NULL CHECK (json_valid(reasons_json)),
  proof_json TEXT CHECK (proof_json IS NULL OR json_valid(proof_json)),
  recorded_at_ms INTEGER NOT NULL CHECK (recorded_at_ms >= 0),
  CHECK (signed_ready = 0 OR status = 'PASS'),
  PRIMARY KEY (target_id, cadence_seconds, slot)
);
-- Supports bounded, cadence-specific retention without scanning recent samples.
CREATE INDEX coverage_slo_d1_samples_retention
  ON coverage_slo_d1_samples (cadence_seconds, recorded_at_ms);
-- Rollout remains disabled until retention and consumer dependencies are verified.
