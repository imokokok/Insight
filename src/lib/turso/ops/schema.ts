// Versioned DDL for the operational data plane that is migrating off Supabase
// (egress-quota retirement, 2026-11). Applied by scripts/turso/migrate-ops.mts
// and by ensureTursoOpsSchema() at run time when allowed.
//
// Postgres → SQLite transcription rules used throughout:
//   timestamptz        → TEXT (ISO-8601 UTC strings; comparisons stay lexicographic)
//   boolean            → INTEGER CHECK (col IN (0, 1))
//   double precision   → REAL
//   bigint identity    → INTEGER PRIMARY KEY AUTOINCREMENT
//   Postgres view with percentile_cont(0.5) is NOT ported (SQLite has no
//   ordered-set aggregate); hourly aggregates are computed on read by the
//   repository instead (see marketReferenceRepository.readHourlyAggregates).
// House typing convention (cf. price/schema.ts): type against the node
// entry's Client — the web client used at runtime is structurally compatible,
// and tests use the node client against file::memory: databases.
import type { Client } from '@libsql/client';

export const TURSO_OPS_SCHEMA_VERSION = 11;
export const TURSO_OPS_BASE_SCHEMA_VERSION = 10;

const OPS_SCHEMA_RECHECK_MS = 5 * 60_000;
const schemaEnsures = new WeakMap<Client, { promise: Promise<void>; expiresAt: number }>();
const archiveBSchemaEnsures = new WeakMap<Client, { promise: Promise<void>; expiresAt: number }>();

const MARKET_REFERENCE_SNAPSHOTS_DDL = [
  `CREATE TABLE IF NOT EXISTS market_reference_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    snapshot_ts TEXT NOT NULL,
    symbol TEXT NOT NULL,
    quote TEXT NOT NULL DEFAULT 'USD',
    exchange TEXT NOT NULL,
    ref_price REAL,
    volume REAL,
    bid REAL,
    ask REAL,
    bid_ask_spread_pct REAL,
    data_age_seconds INTEGER,
    source_observed_at TEXT,
    rights_scope TEXT NOT NULL DEFAULT 'research-quarantined',
    rights_reference TEXT,
    delivery_policy TEXT NOT NULL DEFAULT 'not-authorized',
    is_success INTEGER NOT NULL CHECK (is_success IN (0, 1)),
    error_message TEXT,
    collector_version TEXT,
    created_at TEXT NOT NULL,
    CONSTRAINT market_reference_snapshots_unique
      UNIQUE (snapshot_ts, symbol, quote, exchange)
  )`,
  `CREATE INDEX IF NOT EXISTS market_reference_symbol_ts_idx
     ON market_reference_snapshots (symbol, snapshot_ts DESC)`,
  `CREATE INDEX IF NOT EXISTS market_reference_ts_idx
     ON market_reference_snapshots (snapshot_ts DESC)`,
  `CREATE INDEX IF NOT EXISTS market_reference_success_symbol_ts_idx
     ON market_reference_snapshots (symbol, snapshot_ts DESC)
     WHERE is_success = 1`,
];

// Projection target for the Turso price-slot outbox (egress retirement v2).
// Mirrors Supabase public.hourly_price_snapshots: the independent projector
// (turso-price-project.yml) used to deliver business hourly rows back to
// Supabase via project_turso_price_slot; under TURSO_PRICE_PROJECTION_MODE=turso
// it lands here instead. Unique key matches the Postgres table.
const HOURLY_PRICE_SNAPSHOTS_DDL = [
  `CREATE TABLE IF NOT EXISTS hourly_price_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL,
    symbol TEXT NOT NULL,
    chain_id INTEGER NOT NULL,
    price REAL NOT NULL,
    consensus_price REAL,
    deviation_pct REAL,
    latency_ms INTEGER,
    data_age_seconds INTEGER,
    confidence REAL,
    is_success INTEGER NOT NULL CHECK (is_success IN (0, 1)),
    error_message TEXT,
    source_metadata TEXT,
    snapshot_hour TEXT NOT NULL,
    created_at TEXT NOT NULL,
    CONSTRAINT hourly_price_snapshots_unique
      UNIQUE (provider, symbol, chain_id, snapshot_hour)
  )`,
  `CREATE INDEX IF NOT EXISTS hourly_price_snapshots_symbol_hour_idx
     ON hourly_price_snapshots (symbol, snapshot_hour DESC)`,
  `CREATE INDEX IF NOT EXISTS hourly_price_snapshots_hour_idx
     ON hourly_price_snapshots (snapshot_hour DESC)`,
];

// Delivery ledger for projected slots (audit + replay detection). One row per
// (slot_ms, input_hash); re-projection of the same immutable payload is
// idempotent and flips the replayed flag on the response.
const PRICE_SLOT_PROJECTION_RUNS_DDL = [
  `CREATE TABLE IF NOT EXISTS price_slot_projection_runs (
    slot_ms INTEGER NOT NULL,
    input_hash TEXT NOT NULL,
    raw_digest TEXT NOT NULL,
    partition_key TEXT NOT NULL,
    hourly_written INTEGER NOT NULL,
    projected_at TEXT NOT NULL,
    PRIMARY KEY (slot_ms, input_hash)
  )`,
];

// Manipulation-cost domain (egress retirement v3). Mirrors Supabase
// public.manip_cost_pool_snapshots (migration 0082): one row per
// (snapshot_ts, pool_key), 365-day retention. JSON columns (pool_state,
// cost_curve) are stored as TEXT — the repository stringifies on write and
// parses on read.
const MANIP_COST_POOL_SNAPSHOTS_DDL = [
  `CREATE TABLE IF NOT EXISTS manip_cost_pool_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    snapshot_ts TEXT NOT NULL,
    pool_key TEXT NOT NULL,
    chain TEXT NOT NULL,
    pool_addr TEXT NOT NULL,
    dex TEXT NOT NULL,
    fee_tier TEXT,
    block_number INTEGER,
    mid_price REAL,
    tvl_usd REAL,
    eth_usd_mid REAL,
    pool_state TEXT,
    cost_curve TEXT,
    is_success INTEGER NOT NULL CHECK (is_success IN (0, 1)),
    error_message TEXT,
    collector_version TEXT,
    CONSTRAINT manip_cost_pool_snapshots_unique
      UNIQUE (snapshot_ts, pool_key)
  )`,
  `CREATE INDEX IF NOT EXISTS manip_cost_pool_snapshots_ts_idx
     ON manip_cost_pool_snapshots (snapshot_ts DESC)`,
];

// Coverage-SLO domain (egress retirement v4). Mirrors Supabase
// public.coverage_slo_targets (enrollment baseline) and
// public.coverage_slo_samples (one row per (target_id, slot), slot = 30-min
// grid). reasons/proof are JSON payloads stored as TEXT.
const COVERAGE_SLO_DDL = [
  `CREATE TABLE IF NOT EXISTS coverage_slo_targets (
    id TEXT PRIMARY KEY,
    asset TEXT NOT NULL,
    chain_id INTEGER NOT NULL,
    policy_id TEXT NOT NULL,
    objective_bps INTEGER NOT NULL,
    enrolled_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS coverage_slo_samples (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target_id TEXT NOT NULL,
    slot INTEGER NOT NULL,
    status TEXT NOT NULL,
    signed_ready INTEGER NOT NULL CHECK (signed_ready IN (0, 1)),
    reasons TEXT NOT NULL,
    proof TEXT,
    recorded_at TEXT NOT NULL,
    CONSTRAINT coverage_slo_samples_unique UNIQUE (target_id, slot)
  )`,
  `CREATE INDEX IF NOT EXISTS coverage_slo_samples_target_slot_idx
     ON coverage_slo_samples (target_id, slot DESC)`,
  // 90-day retention support (migration 0138, keyed on recorded_at).
  `CREATE INDEX IF NOT EXISTS coverage_slo_samples_retention_idx
     ON coverage_slo_samples (recorded_at)`,
];

// The 30-minute namespace must not share the legacy 15-minute denominator.
// Rollout start slots are seeded once by ensureTursoCoverageCadenceSchema().
const COVERAGE_SLO_CADENCE_DDL = [
  `CREATE TABLE IF NOT EXISTS coverage_slo_samples_30m (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target_id TEXT NOT NULL,
    slot INTEGER NOT NULL,
    status TEXT NOT NULL,
    signed_ready INTEGER NOT NULL CHECK (signed_ready IN (0, 1)),
    reasons TEXT NOT NULL,
    proof TEXT,
    recorded_at TEXT NOT NULL,
    CONSTRAINT coverage_slo_samples_30m_unique UNIQUE (target_id, slot)
  )`,
  `CREATE INDEX IF NOT EXISTS coverage_slo_samples_30m_target_slot_idx
     ON coverage_slo_samples_30m (target_id, slot DESC)`,
  `CREATE INDEX IF NOT EXISTS coverage_slo_samples_30m_retention_idx
     ON coverage_slo_samples_30m (recorded_at)`,
  `CREATE TABLE IF NOT EXISTS coverage_slo_cadence_rollout (
    cadence_seconds INTEGER PRIMARY KEY CHECK (cadence_seconds IN (900, 1800)),
    rollout_start_slot INTEGER NOT NULL,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
  )`,
];

// Feed-health domain (egress retirement v6). Mirrors Supabase
// public.feed_health_snapshots (migrations 0034 + 0035): append-only Oracle
// Watch spine, one row per (symbol, chain, evaluated_at), 60-day retention
// (migration 0137). The collector writes; reads stay on Supabase until the
// read cutover.
const FEED_HEALTH_SNAPSHOTS_DDL = [
  `CREATE TABLE IF NOT EXISTS feed_health_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_id TEXT,
    symbol TEXT NOT NULL,
    chain TEXT,
    evaluated_at TEXT NOT NULL,
    verdict TEXT NOT NULL,
    recommendation TEXT NOT NULL,
    reason TEXT NOT NULL,
    max_deviation_pct REAL,
    agreement REAL NOT NULL,
    participant_count INTEGER NOT NULL,
    outlier_count INTEGER NOT NULL,
    stale_count INTEGER NOT NULL,
    consensus_price REAL,
    ml_risk_score REAL,
    ml_risk_level TEXT,
    avg_reputation REAL,
    min_reputation REAL,
    quorum_satisfied INTEGER,
    trust_score REAL,
    trust_level TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS feed_health_snapshots_symbol_ts_idx
     ON feed_health_snapshots (symbol, chain, evaluated_at DESC)`,
  // 60-day retention support (migration 0137, keyed on evaluated_at).
  `CREATE INDEX IF NOT EXISTS feed_health_snapshots_retention_idx
     ON feed_health_snapshots (evaluated_at)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS feed_health_snapshots_source_id_unique
     ON feed_health_snapshots (source_id)`,
];

// Daily-report domain (egress retirement v7). Mirrors Supabase
// public.daily_reports (one row per UTC report_date, upsert on publish).
// JSON payloads stored as TEXT — stringify on write, parse on read so the
// caller sees the same shapes Supabase REST returned.
const DAILY_REPORTS_DDL = [
  `CREATE TABLE IF NOT EXISTS daily_reports (
    report_date TEXT PRIMARY KEY,
    report_title TEXT NOT NULL,
    summary TEXT NOT NULL,
    recommendations TEXT NOT NULL,
    metrics TEXT NOT NULL,
    top_assets TEXT,
    provider_rankings TEXT,
    deviation_events TEXT,
    anomaly_summary TEXT,
    coverage_matrix TEXT,
    failure_breakdown TEXT,
    previous_day_comparison TEXT,
    risk_impacts TEXT,
    protocol_liquidation_risks TEXT,
    stablecoin_depeg TEXT,
    wrapped_asset_peg TEXT,
    settlement_evidence TEXT,
    generated_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS daily_reports_date_idx
     ON daily_reports (report_date DESC)`,
];

const OPS_SCHEMA_META_DDL = [
  `CREATE TABLE IF NOT EXISTS ops_schema_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
];

const REPUTATION_HISTORY_DDL = [
  `CREATE TABLE IF NOT EXISTS reputation_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_id TEXT,
    provider TEXT NOT NULL,
    symbol TEXT NOT NULL,
    price REAL,
    consensus_price REAL,
    deviation_pct REAL,
    latency_ms INTEGER,
    confidence REAL,
    is_success INTEGER NOT NULL DEFAULT 1 CHECK (is_success IN (0, 1)),
    error_message TEXT,
    snapshot_time TEXT NOT NULL,
    created_at TEXT,
    data_age_seconds INTEGER,
    failure_mode TEXT NOT NULL DEFAULT 'none',
    signal_vector TEXT,
    consensus_context TEXT,
    idempotency_key TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS reputation_history_idempotency_key_unique
     ON reputation_history (idempotency_key)`,
  `CREATE INDEX IF NOT EXISTS reputation_history_provider_ts_idx
     ON reputation_history (provider, snapshot_time)`,
  // 7-day retention support (migration 0138 / cleanup_old_reputation_history).
  `CREATE INDEX IF NOT EXISTS reputation_history_retention_idx
     ON reputation_history (snapshot_time)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS reputation_history_source_id_unique
     ON reputation_history (source_id)`,
];
const ORACLE_REPUTATION_DDL = [
  `CREATE TABLE IF NOT EXISTS oracle_reputation (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL,
    overall_score REAL NOT NULL DEFAULT 0,
    accuracy_score REAL NOT NULL DEFAULT 0,
    uptime_percentage REAL NOT NULL DEFAULT 100,
    avg_latency_ms INTEGER NOT NULL DEFAULT 0,
    avg_deviation_pct REAL NOT NULL DEFAULT 0,
    reliability_score REAL NOT NULL DEFAULT 0,
    freshness_score REAL NOT NULL DEFAULT 0,
    total_queries INTEGER NOT NULL DEFAULT 0,
    failed_queries INTEGER NOT NULL DEFAULT 0,
    supported_symbols_count INTEGER NOT NULL DEFAULT 0,
    supported_chains_count INTEGER NOT NULL DEFAULT 0,
    last_calculated_at TEXT,
    created_at TEXT,
    updated_at TEXT,
    CONSTRAINT oracle_reputation_provider_unique UNIQUE (provider)
  )`,
];

// Archive B one-time encrypted package store (v11). The artifact table is the
// manifest and completion marker; chunks use only their composite primary key
// and have no secondary indexes. Encryption keys remain outside Turso.
const ARCHIVE_B_ARTIFACTS_DDL = [
  `CREATE TABLE IF NOT EXISTS archive_b_artifacts (
    artifact_sha256 TEXT PRIMARY KEY CHECK (
      length(artifact_sha256) = 64 AND artifact_sha256 NOT GLOB '*[^0-9a-f]*'
    ),
    source_run_id TEXT NOT NULL CHECK (
      length(source_run_id) BETWEEN 1 AND 32 AND source_run_id NOT GLOB '*[^0-9]*'
    ),
    artifact_name TEXT NOT NULL,
    compressed_bytes INTEGER NOT NULL CHECK (compressed_bytes BETWEEN 1 AND 67108864),
    uncompressed_bytes INTEGER NOT NULL CHECK (uncompressed_bytes BETWEEN 0 AND 2147483648),
    archive_row_count INTEGER NOT NULL CHECK (archive_row_count BETWEEN 0 AND 250000),
    chunk_size INTEGER NOT NULL CHECK (chunk_size = 262144),
    chunk_count INTEGER NOT NULL CHECK (chunk_count BETWEEN 1 AND 256),
    encryption_key_id TEXT NOT NULL CHECK (length(encryption_key_id) BETWEEN 1 AND 96),
    status TEXT NOT NULL CHECK (status IN ('staging', 'complete')),
    created_at TEXT NOT NULL,
    completed_at TEXT,
    CHECK (
      (status = 'staging' AND completed_at IS NULL) OR
      (status = 'complete' AND completed_at IS NOT NULL)
    )
  )`,
  `CREATE TABLE IF NOT EXISTS archive_b_chunks (
    artifact_sha256 TEXT NOT NULL CHECK (
      length(artifact_sha256) = 64 AND artifact_sha256 NOT GLOB '*[^0-9a-f]*'
    ),
    chunk_index INTEGER NOT NULL CHECK (chunk_index BETWEEN 0 AND 255),
    plaintext_bytes INTEGER NOT NULL CHECK (plaintext_bytes BETWEEN 1 AND 262144),
    plaintext_sha256 TEXT NOT NULL CHECK (
      length(plaintext_sha256) = 64 AND plaintext_sha256 NOT GLOB '*[^0-9a-f]*'
    ),
    nonce BLOB NOT NULL CHECK (length(nonce) = 12),
    auth_tag BLOB NOT NULL CHECK (length(auth_tag) = 16),
    ciphertext BLOB NOT NULL CHECK (length(ciphertext) = plaintext_bytes),
    PRIMARY KEY (artifact_sha256, chunk_index)
  )`,
];

const BASE_DDL: string[] = [
  ...OPS_SCHEMA_META_DDL,
  ...MARKET_REFERENCE_SNAPSHOTS_DDL,
  ...HOURLY_PRICE_SNAPSHOTS_DDL,
  ...PRICE_SLOT_PROJECTION_RUNS_DDL,
  ...MANIP_COST_POOL_SNAPSHOTS_DDL,
  ...COVERAGE_SLO_DDL,
  ...COVERAGE_SLO_CADENCE_DDL,
  ...FEED_HEALTH_SNAPSHOTS_DDL,
  ...REPUTATION_HISTORY_DDL,
  ...ORACLE_REPUTATION_DDL,
  ...DAILY_REPORTS_DDL,
  // Version 9 removes retention indexes duplicated by the existing timestamp
  // indexes. SQLite can scan a B-tree in either direction, so the retained
  // DESC indexes still support the ascending cutoff scans used by cleanup.
  'DROP INDEX IF EXISTS market_reference_retention_idx',
  'DROP INDEX IF EXISTS hourly_price_snapshots_retention_idx',
  'DROP INDEX IF EXISTS manip_cost_pool_snapshots_retention_idx',
];

const ALL_DDL: string[] = [...BASE_DDL, ...ARCHIVE_B_ARTIFACTS_DDL];

export function tursoOpsMigrations(): readonly string[] {
  return ALL_DDL;
}

/** True when the shared runtime schema is at v10 or the full schema is at v11. */
export async function isTursoOpsSchemaCurrent(client: Client): Promise<boolean> {
  try {
    const result = await client.execute(
      `SELECT value FROM ops_schema_meta WHERE key = 'schema_version'`
    );
    const version = Number(result.rows[0]?.value);
    return version === TURSO_OPS_BASE_SCHEMA_VERSION || version === TURSO_OPS_SCHEMA_VERSION;
  } catch {
    return false;
  }
}

/** True only after the explicit Archive B v11 migration created both tables. */
export async function isArchiveBStagingSchemaCurrent(client: Client): Promise<boolean> {
  try {
    const [versionResult, tablesResult] = await Promise.all([
      client.execute(`SELECT value FROM ops_schema_meta WHERE key = 'schema_version'`),
      client.execute({
        sql: `SELECT name FROM sqlite_master
              WHERE type = 'table' AND name IN (?, ?)`,
        args: ['archive_b_artifacts', 'archive_b_chunks'],
      }),
    ]);
    return (
      Number(versionResult.rows[0]?.value) === TURSO_OPS_SCHEMA_VERSION &&
      tablesResult.rows.length === 2
    );
  } catch {
    return false;
  }
}

/**
 * Column-level evolution step for v5: `CREATE TABLE IF NOT EXISTS` cannot add
 * a column to a table that already exists from v4, so the enrolled_at column
 * is checked via PRAGMA and added idempotently. The empty default keeps v4
 * rows valid; enrollment writes the real timestamp on first insert.
 */
async function ensureCoverageTargetsEnrolledAt(client: Client): Promise<void> {
  const info = await client.execute('PRAGMA table_info(coverage_slo_targets)');
  // An empty PRAGMA result means the table itself does not exist yet (fresh
  // database); the CREATE TABLE DDL below then already includes the column.
  if (info.rows.length === 0) return;
  const hasColumn = info.rows.some((row) => String(row.name) === 'enrolled_at');
  if (!hasColumn) {
    await client.execute(
      `ALTER TABLE coverage_slo_targets
       ADD COLUMN enrolled_at TEXT NOT NULL DEFAULT ''`
    );
  }
}

/** Additive v10 evolution: keep bounded oracle provenance on existing hourly rows. */
async function ensureHourlySourceMetadata(client: Client): Promise<void> {
  const info = await client.execute('PRAGMA table_info(hourly_price_snapshots)');
  if (info.rows.length === 0) return;
  const hasColumn = info.rows.some((row) => String(row.name) === 'source_metadata');
  if (!hasColumn) {
    await client.execute('ALTER TABLE hourly_price_snapshots ADD COLUMN source_metadata TEXT');
  }
}

/** Additive v11 evolution: make exact retries of a normalized history sample idempotent. */
async function ensureReputationHistoryIdempotencyKey(client: Client): Promise<void> {
  const info = await client.execute('PRAGMA table_info(reputation_history)');
  if (info.rows.length === 0) return;
  const hasColumn = info.rows.some((row) => String(row.name) === 'idempotency_key');
  if (!hasColumn) {
    await client.execute('ALTER TABLE reputation_history ADD COLUMN idempotency_key TEXT');
  }
  await client.execute(
    `CREATE UNIQUE INDEX IF NOT EXISTS reputation_history_idempotency_key_unique
       ON reputation_history (idempotency_key)`
  );
}

/** Keep source identities stable across append-only Supabase backfill retries. */
async function ensureFeedHealthSourceId(client: Client): Promise<void> {
  const info = await client.execute('PRAGMA table_info(feed_health_snapshots)');
  if (info.rows.length === 0) return;
  if (!info.rows.some((row) => String(row.name) === 'source_id')) {
    await client.execute('ALTER TABLE feed_health_snapshots ADD COLUMN source_id TEXT');
  }
  await client.execute(
    `CREATE UNIQUE INDEX IF NOT EXISTS feed_health_snapshots_source_id_unique
       ON feed_health_snapshots (source_id)`
  );
}

/** Keep source identities stable across append-only Supabase backfill retries. */
async function ensureReputationHistorySourceId(client: Client): Promise<void> {
  const info = await client.execute('PRAGMA table_info(reputation_history)');
  if (info.rows.length === 0) return;
  if (!info.rows.some((row) => String(row.name) === 'source_id')) {
    await client.execute('ALTER TABLE reputation_history ADD COLUMN source_id TEXT');
  }
  await client.execute(
    `CREATE UNIQUE INDEX IF NOT EXISTS reputation_history_source_id_unique
       ON reputation_history (source_id)`
  );
}

/**
 * Add cadence-scoped samples and their persisted rollout boundaries. The 15m
 * path remains disabled until separately reviewed; 30m starts on a full slot.
 */
async function ensureTursoCoverageCadenceSchema(client: Client): Promise<void> {
  for (const ddl of COVERAGE_SLO_CADENCE_DDL) await client.execute(ddl);
  for (const [cadenceSeconds, enabled] of [
    [900, 0],
    [1800, 1],
  ] as const) {
    const rolloutStartSlot = Math.ceil(Date.now() / 1000 / cadenceSeconds) * cadenceSeconds;
    await client.execute({
      sql: `INSERT INTO coverage_slo_cadence_rollout
              (cadence_seconds, rollout_start_slot, enabled)
            VALUES (?, ?, ?)
            ON CONFLICT (cadence_seconds) DO NOTHING`,
      args: [cadenceSeconds, rolloutStartSlot, enabled],
    });
  }
}

/**
 * Idempotent schema application with the price-domain fast path: a cheap
 * version read short-circuits convergent databases, and DDL only runs when
 * the meta table is missing or behind.
 */
export async function ensureTursoOpsSchema(client: Client): Promise<void> {
  const existing = schemaEnsures.get(client);
  if (existing && existing.expiresAt > Date.now()) return existing.promise;

  const pending = applyTursoOpsSchema(client);
  const entry = { promise: pending, expiresAt: Number.POSITIVE_INFINITY };
  schemaEnsures.set(client, entry);
  try {
    await pending;
    entry.expiresAt = Date.now() + OPS_SCHEMA_RECHECK_MS;
  } catch (error) {
    // Failed checks/migrations must stay retryable on the next request.
    if (schemaEnsures.get(client) === entry) schemaEnsures.delete(client);
    throw error;
  }
}

async function applyTursoOpsSchema(client: Client): Promise<void> {
  // Column evolution runs even when the version marker looks current: a
  // previous release could have stamped the marker before its evolution step
  // existed (that is exactly how production lost the enrolled_at column).
  await ensureCoverageTargetsEnrolledAt(client);
  await ensureHourlySourceMetadata(client);
  await ensureReputationHistoryIdempotencyKey(client);
  await ensureFeedHealthSourceId(client);
  await ensureReputationHistorySourceId(client);
  await ensureTursoCoverageCadenceSchema(client);

  let current = false;
  try {
    current = await isTursoOpsSchemaCurrent(client);
  } catch {
    current = false;
  }
  if (current) return;

  for (const ddl of BASE_DDL) {
    await client.execute(ddl);
  }
  await client.execute(
    `INSERT INTO ops_schema_meta (key, value)
     VALUES ('schema_version', '${TURSO_OPS_BASE_SCHEMA_VERSION}')
     ON CONFLICT(key) DO UPDATE SET value =
       CASE WHEN CAST(ops_schema_meta.value AS INTEGER) > CAST(excluded.value AS INTEGER)
            THEN ops_schema_meta.value ELSE excluded.value END`
  );
}

/**
 * Explicit v11 migration. Runtime callers of ensureTursoOpsSchema() stay on
 * the v10 base DDL; only the manual migrate-ops command invokes this upgrade.
 */
export async function ensureArchiveBStagingSchema(client: Client): Promise<void> {
  const existing = archiveBSchemaEnsures.get(client);
  if (existing && existing.expiresAt > Date.now()) return existing.promise;

  const pending = applyArchiveBStagingSchema(client);
  const entry = { promise: pending, expiresAt: Number.POSITIVE_INFINITY };
  archiveBSchemaEnsures.set(client, entry);
  try {
    await pending;
    entry.expiresAt = Date.now() + OPS_SCHEMA_RECHECK_MS;
  } catch (error) {
    if (archiveBSchemaEnsures.get(client) === entry) archiveBSchemaEnsures.delete(client);
    throw error;
  }
}

async function applyArchiveBStagingSchema(client: Client): Promise<void> {
  await ensureTursoOpsSchema(client);
  if (await isArchiveBStagingSchemaCurrent(client)) return;

  for (const ddl of ARCHIVE_B_ARTIFACTS_DDL) await client.execute(ddl);
  await client.execute(
    `INSERT INTO ops_schema_meta (key, value) VALUES ('schema_version', '${TURSO_OPS_SCHEMA_VERSION}')
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  );
  if (!(await isArchiveBStagingSchemaCurrent(client))) {
    throw new Error('Archive B Turso ops schema v11 verification failed');
  }
}
