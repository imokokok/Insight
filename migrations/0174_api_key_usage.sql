-- Forward-only hourly API key usage aggregates (replaces the retired Turso ops tables).
CREATE TABLE api_key_usage_hourly (
  api_key_hash TEXT NOT NULL CHECK (length(api_key_hash) = 64),
  hour_start TEXT NOT NULL,
  metrics_json TEXT NOT NULL CHECK (json_valid(metrics_json)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (api_key_hash, hour_start)
);
-- Serves the ops window keyset scan (hour_start, api_key_hash) and retention deletes.
CREATE INDEX api_key_usage_hourly_hour
  ON api_key_usage_hourly (hour_start, api_key_hash);

CREATE TABLE api_key_usage_capacity_drops (
  shard_id TEXT NOT NULL CHECK (length(shard_id) = 2),
  hour_start TEXT NOT NULL,
  dropped_count INTEGER NOT NULL CHECK (dropped_count > 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (shard_id, hour_start)
);
CREATE INDEX api_key_usage_capacity_drops_hour
  ON api_key_usage_capacity_drops (hour_start, shard_id);

-- One-row lease so only one Durable Object runs a bounded retention batch.
CREATE TABLE api_key_usage_retention_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  cleanup_after_ms INTEGER NOT NULL CHECK (cleanup_after_ms >= 0)
);
