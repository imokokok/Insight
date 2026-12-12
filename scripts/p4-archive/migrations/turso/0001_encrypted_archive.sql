-- P4 provider-local schema version 0001; separate from the Supabase ledger.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS p4_archive_generations (
  archive_id TEXT PRIMARY KEY CHECK (length(archive_id) BETWEEN 1 AND 100),
  generation_token TEXT NOT NULL CHECK (length(generation_token) = 36),
  worker_fence INTEGER NOT NULL DEFAULT 0 CHECK (worker_fence BETWEEN 0 AND 2147483646),
  key_id TEXT NOT NULL CHECK (length(key_id) BETWEEN 1 AND 128),
  manifest_sha256 TEXT NOT NULL CHECK (
    length(manifest_sha256) = 64 AND manifest_sha256 NOT GLOB '*[^0-9a-f]*'
  ),
  chunk_count INTEGER NOT NULL CHECK (chunk_count BETWEEN 1 AND 2560),
  next_sequence INTEGER NOT NULL DEFAULT 0 CHECK (
    next_sequence BETWEEN 0 AND chunk_count
  ),
  state TEXT NOT NULL DEFAULT 'staging' CHECK (state IN ('staging', 'committed')),
  staging_expires_at TEXT,
  manifest_bytes BLOB CHECK (
    manifest_bytes IS NULL OR length(manifest_bytes) BETWEEN 2 AND 1048576
  ),
  health_state TEXT CHECK (health_state IN ('uploading', 'staging', 'failed')),
  health_next_sequence INTEGER CHECK (
    health_next_sequence IS NULL OR health_next_sequence BETWEEN 0 AND chunk_count
  ),
  health_total_chunks INTEGER CHECK (
    health_total_chunks IS NULL OR health_total_chunks = chunk_count
  ),
  health_backlog_chunks INTEGER CHECK (
    health_backlog_chunks IS NULL OR health_backlog_chunks BETWEEN 0 AND chunk_count
  ),
  health_retries INTEGER CHECK (
    health_retries IS NULL OR health_retries BETWEEN 0 AND 1024
  ),
  health_failure_code TEXT CHECK (
    health_failure_code IS NULL OR health_failure_code IN (
      'timeout', 'retry_exhausted', 'target_error', 'manifest_error'
    )
  ),
  health_revision INTEGER NOT NULL DEFAULT 0 CHECK (health_revision BETWEEN 0 AND 2147483646),
  health_event_sha256 TEXT CHECK (
    health_event_sha256 IS NULL OR (
      length(health_event_sha256) = 64 AND health_event_sha256 NOT GLOB '*[^0-9a-f]*'
    )
  ),
  CHECK (
    (health_revision = 0 AND health_event_sha256 IS NULL) OR
    (health_revision > 0 AND health_event_sha256 IS NOT NULL)
  ),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (
    state <> 'committed' OR (next_sequence = chunk_count AND manifest_bytes IS NOT NULL)
  ),
  CHECK (
    (state = 'staging' AND staging_expires_at IS NOT NULL) OR
    (state = 'committed' AND staging_expires_at IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS p4_archive_single_staging_generation
  ON p4_archive_generations (state) WHERE state = 'staging';

CREATE TABLE IF NOT EXISTS p4_archive_chunks (
  archive_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence BETWEEN 0 AND 2559),
  idempotency_key TEXT NOT NULL,
  ciphertext_sha256 TEXT NOT NULL CHECK (
    length(ciphertext_sha256) = 64 AND ciphertext_sha256 NOT GLOB '*[^0-9a-f]*'
  ),
  ciphertext BLOB NOT NULL CHECK (
    length(ciphertext) BETWEEN 17 AND 65552
  ),
  PRIMARY KEY (archive_id, sequence),
  UNIQUE (archive_id, idempotency_key),
  CHECK (idempotency_key = archive_id || ':' || sequence),
  FOREIGN KEY (archive_id) REFERENCES p4_archive_generations(archive_id) ON DELETE CASCADE
);
