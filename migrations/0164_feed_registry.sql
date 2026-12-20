-- Forward-only D1 feed registry. Historical rows stay in their current stores.
-- Source identity is provider-native; projection JSON is the complete normalized
-- application view. Version rows become reachable only after writer read-back.
CREATE TABLE feed_registry_versions (
  registry_key TEXT NOT NULL CHECK (registry_key = 'active-oracle-feeds'),
  version TEXT NOT NULL CHECK (length(version) BETWEEN 1 AND 128),
  format_version INTEGER NOT NULL CHECK (format_version = 1),
  source_schema_version INTEGER NOT NULL CHECK (source_schema_version = 1),
  target_schema_version INTEGER NOT NULL CHECK (target_schema_version = 2),
  canonical_payload_bytes INTEGER NOT NULL CHECK (canonical_payload_bytes BETWEEN 1 AND 16777216),
  as_of_utc TEXT NOT NULL,
  published_at_ms INTEGER NOT NULL CHECK (published_at_ms >= 0),
  source_cutoff_utc TEXT NOT NULL,
  provider_count INTEGER NOT NULL CHECK (provider_count = 13),
  row_count INTEGER NOT NULL CHECK (row_count BETWEEN 1 AND 10000),
  excluded_count INTEGER NOT NULL CHECK (excluded_count BETWEEN 0 AND 10000),
  source_snapshot_sha256 TEXT NOT NULL
    CHECK (length(source_snapshot_sha256) = 64 AND source_snapshot_sha256 NOT GLOB '*[^a-f0-9]*'),
  canonical_rows_sha256 TEXT NOT NULL
    CHECK (length(canonical_rows_sha256) = 64 AND canonical_rows_sha256 NOT GLOB '*[^a-f0-9]*'),
  PRIMARY KEY (registry_key, version)
);

CREATE TABLE feed_registry_state (
  registry_key TEXT NOT NULL PRIMARY KEY CHECK (registry_key = 'active-oracle-feeds'),
  active_version TEXT NOT NULL,
  FOREIGN KEY (registry_key, active_version)
    REFERENCES feed_registry_versions (registry_key, version)
    ON UPDATE RESTRICT ON DELETE RESTRICT
);

CREATE TABLE feed_registry_provider_manifest (
  registry_key TEXT NOT NULL,
  version TEXT NOT NULL,
  manifest_ordinal INTEGER NOT NULL CHECK (manifest_ordinal BETWEEN 0 AND 12),
  provider_id TEXT NOT NULL CHECK (length(provider_id) BETWEEN 1 AND 128),
  source_identity TEXT NOT NULL CHECK (length(source_identity) BETWEEN 1 AND 256),
  source_revision TEXT NOT NULL CHECK (length(source_revision) BETWEEN 1 AND 256),
  observed_at_utc TEXT NOT NULL,
  source_cutoff_utc TEXT NOT NULL,
  candidate_count INTEGER NOT NULL CHECK (candidate_count >= 0),
  included_count INTEGER NOT NULL CHECK (included_count >= 0),
  excluded_count INTEGER NOT NULL CHECK (excluded_count >= 0),
  source_response_sha256 TEXT NOT NULL
    CHECK (length(source_response_sha256) = 64 AND source_response_sha256 NOT GLOB '*[^a-f0-9]*'),
  PRIMARY KEY (registry_key, version, manifest_ordinal),
  UNIQUE (registry_key, version, provider_id),
  CHECK (candidate_count = included_count + excluded_count),
  FOREIGN KEY (registry_key, version)
    REFERENCES feed_registry_versions (registry_key, version)
    ON UPDATE RESTRICT ON DELETE RESTRICT
);

CREATE TABLE feed_registry_rows (
  registry_key TEXT NOT NULL,
  version TEXT NOT NULL,
  row_ordinal INTEGER NOT NULL CHECK (row_ordinal BETWEEN 0 AND 9999),
  provider_id TEXT NOT NULL CHECK (length(provider_id) BETWEEN 1 AND 128),
  network_id TEXT NOT NULL CHECK (length(network_id) BETWEEN 1 AND 256),
  natural_key TEXT NOT NULL CHECK (length(natural_key) BETWEEN 1 AND 256),
  projection_json TEXT NOT NULL
    CHECK (json_valid(projection_json) = 1 AND length(CAST(projection_json AS BLOB)) <= 262144),
  PRIMARY KEY (registry_key, version, row_ordinal),
  UNIQUE (registry_key, version, provider_id, network_id, natural_key),
  FOREIGN KEY (registry_key, version)
    REFERENCES feed_registry_versions (registry_key, version)
    ON UPDATE RESTRICT ON DELETE RESTRICT
);

CREATE TABLE feed_registry_excluded_candidates (
  registry_key TEXT NOT NULL,
  version TEXT NOT NULL,
  provider_id TEXT NOT NULL CHECK (length(provider_id) BETWEEN 1 AND 128),
  network_id TEXT NOT NULL CHECK (length(network_id) BETWEEN 1 AND 256),
  excluded_ordinal INTEGER NOT NULL CHECK (excluded_ordinal BETWEEN 0 AND 9999),
  natural_key TEXT NOT NULL CHECK (length(natural_key) BETWEEN 1 AND 256),
  reason_code TEXT NOT NULL
    CHECK (length(reason_code) BETWEEN 1 AND 64 AND reason_code NOT GLOB '*[^a-z0-9._-]*'),
  PRIMARY KEY (registry_key, version, excluded_ordinal),
  UNIQUE (registry_key, version, provider_id, network_id, natural_key),
  FOREIGN KEY (registry_key, version)
    REFERENCES feed_registry_versions (registry_key, version)
    ON UPDATE RESTRICT ON DELETE RESTRICT
);

CREATE TABLE feed_registry_run_receipts (
  run_id TEXT NOT NULL PRIMARY KEY CHECK (length(run_id) BETWEEN 1 AND 256),
  registry_key TEXT NOT NULL CHECK (registry_key = 'active-oracle-feeds'),
  task_name TEXT NOT NULL CHECK (length(task_name) BETWEEN 1 AND 128),
  scheduled_for_utc TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 1 CHECK (attempt_count >= 1),
  status TEXT NOT NULL CHECK (status IN ('started', 'published', 'failed')),
  started_at_ms INTEGER NOT NULL CHECK (started_at_ms >= 0),
  finished_at_ms INTEGER CHECK (finished_at_ms IS NULL OR finished_at_ms >= started_at_ms),
  source_snapshot_sha256 TEXT
    CHECK (source_snapshot_sha256 IS NULL OR
      (length(source_snapshot_sha256) = 64 AND source_snapshot_sha256 NOT GLOB '*[^a-f0-9]*')),
  published_version TEXT,
  provider_count INTEGER CHECK (provider_count IS NULL OR provider_count = 13),
  row_count INTEGER CHECK (row_count IS NULL OR row_count BETWEEN 1 AND 10000),
  excluded_count INTEGER CHECK (excluded_count IS NULL OR excluded_count BETWEEN 0 AND 10000),
  receipt_sha256 TEXT
    CHECK (receipt_sha256 IS NULL OR
      (length(receipt_sha256) = 64 AND receipt_sha256 NOT GLOB '*[^a-f0-9]*')),
  error_code TEXT CHECK (error_code IS NULL OR
      (length(error_code) BETWEEN 1 AND 64 AND error_code NOT GLOB '*[^a-z0-9._-]*')),
  UNIQUE (task_name, scheduled_for_utc),
  FOREIGN KEY (registry_key, published_version)
    REFERENCES feed_registry_versions (registry_key, version)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CHECK (
    (status = 'started' AND finished_at_ms IS NULL AND receipt_sha256 IS NULL
      AND published_version IS NULL AND error_code IS NULL)
    OR
    (status = 'published' AND finished_at_ms IS NOT NULL AND receipt_sha256 IS NOT NULL
      AND source_snapshot_sha256 IS NOT NULL AND published_version IS NOT NULL
      AND provider_count = 13 AND row_count > 0 AND excluded_count IS NOT NULL AND error_code IS NULL)
    OR
    (status = 'failed' AND finished_at_ms IS NOT NULL AND receipt_sha256 IS NOT NULL
      AND error_code IS NOT NULL AND published_version IS NULL)
  )
);

CREATE INDEX feed_registry_run_receipts_status_idx
  ON feed_registry_run_receipts (status, scheduled_for_utc DESC);
