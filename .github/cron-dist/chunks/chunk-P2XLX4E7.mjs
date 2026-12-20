import { createRequire as __createRequire } from 'node:module'; import { fileURLToPath as __fileURLToPath } from 'node:url'; import { dirname as __pathDirname } from 'node:path'; const require = __createRequire(import.meta.url); const __filename = __fileURLToPath(import.meta.url); const __dirname = __pathDirname(__filename);
var TURSO_OPS_SCHEMA_VERSION=11,TURSO_OPS_BASE_SCHEMA_VERSION=10;var schemaEnsures=new WeakMap,archiveBSchemaEnsures=new WeakMap,MARKET_REFERENCE_SNAPSHOTS_DDL=[`CREATE TABLE IF NOT EXISTS market_reference_snapshots (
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
  )`,`CREATE INDEX IF NOT EXISTS market_reference_symbol_ts_idx
     ON market_reference_snapshots (symbol, snapshot_ts DESC)`,`CREATE INDEX IF NOT EXISTS market_reference_ts_idx
     ON market_reference_snapshots (snapshot_ts DESC)`,`CREATE INDEX IF NOT EXISTS market_reference_success_symbol_ts_idx
     ON market_reference_snapshots (symbol, snapshot_ts DESC)
     WHERE is_success = 1`],HOURLY_PRICE_SNAPSHOTS_DDL=[`CREATE TABLE IF NOT EXISTS hourly_price_snapshots (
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
  )`,`CREATE INDEX IF NOT EXISTS hourly_price_snapshots_symbol_hour_idx
     ON hourly_price_snapshots (symbol, snapshot_hour DESC)`,`CREATE INDEX IF NOT EXISTS hourly_price_snapshots_hour_idx
     ON hourly_price_snapshots (snapshot_hour DESC)`],PRICE_SLOT_PROJECTION_RUNS_DDL=[`CREATE TABLE IF NOT EXISTS price_slot_projection_runs (
    slot_ms INTEGER NOT NULL,
    input_hash TEXT NOT NULL,
    raw_digest TEXT NOT NULL,
    partition_key TEXT NOT NULL,
    hourly_written INTEGER NOT NULL,
    projected_at TEXT NOT NULL,
    PRIMARY KEY (slot_ms, input_hash)
  )`],MANIP_COST_POOL_SNAPSHOTS_DDL=[`CREATE TABLE IF NOT EXISTS manip_cost_pool_snapshots (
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
  )`,`CREATE INDEX IF NOT EXISTS manip_cost_pool_snapshots_ts_idx
     ON manip_cost_pool_snapshots (snapshot_ts DESC)`],COVERAGE_SLO_DDL=[`CREATE TABLE IF NOT EXISTS coverage_slo_targets (
    id TEXT PRIMARY KEY,
    asset TEXT NOT NULL,
    chain_id INTEGER NOT NULL,
    policy_id TEXT NOT NULL,
    objective_bps INTEGER NOT NULL,
    enrolled_at TEXT NOT NULL
  )`,`CREATE TABLE IF NOT EXISTS coverage_slo_samples (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target_id TEXT NOT NULL,
    slot INTEGER NOT NULL,
    status TEXT NOT NULL,
    signed_ready INTEGER NOT NULL CHECK (signed_ready IN (0, 1)),
    reasons TEXT NOT NULL,
    proof TEXT,
    recorded_at TEXT NOT NULL,
    CONSTRAINT coverage_slo_samples_unique UNIQUE (target_id, slot)
  )`,`CREATE INDEX IF NOT EXISTS coverage_slo_samples_target_slot_idx
     ON coverage_slo_samples (target_id, slot DESC)`,`CREATE INDEX IF NOT EXISTS coverage_slo_samples_retention_idx
     ON coverage_slo_samples (recorded_at)`],COVERAGE_SLO_CADENCE_DDL=[`CREATE TABLE IF NOT EXISTS coverage_slo_samples_30m (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target_id TEXT NOT NULL,
    slot INTEGER NOT NULL,
    status TEXT NOT NULL,
    signed_ready INTEGER NOT NULL CHECK (signed_ready IN (0, 1)),
    reasons TEXT NOT NULL,
    proof TEXT,
    recorded_at TEXT NOT NULL,
    CONSTRAINT coverage_slo_samples_30m_unique UNIQUE (target_id, slot)
  )`,`CREATE INDEX IF NOT EXISTS coverage_slo_samples_30m_target_slot_idx
     ON coverage_slo_samples_30m (target_id, slot DESC)`,`CREATE INDEX IF NOT EXISTS coverage_slo_samples_30m_retention_idx
     ON coverage_slo_samples_30m (recorded_at)`,`CREATE TABLE IF NOT EXISTS coverage_slo_cadence_rollout (
    cadence_seconds INTEGER PRIMARY KEY CHECK (cadence_seconds IN (900, 1800)),
    rollout_start_slot INTEGER NOT NULL,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
  )`],FEED_HEALTH_SNAPSHOTS_DDL=[`CREATE TABLE IF NOT EXISTS feed_health_snapshots (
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
  )`,`CREATE INDEX IF NOT EXISTS feed_health_snapshots_symbol_ts_idx
     ON feed_health_snapshots (symbol, chain, evaluated_at DESC)`,`CREATE INDEX IF NOT EXISTS feed_health_snapshots_retention_idx
     ON feed_health_snapshots (evaluated_at)`,`CREATE UNIQUE INDEX IF NOT EXISTS feed_health_snapshots_source_id_unique
     ON feed_health_snapshots (source_id)`],DAILY_REPORTS_DDL=[`CREATE TABLE IF NOT EXISTS daily_reports (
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
  )`,`CREATE INDEX IF NOT EXISTS daily_reports_date_idx
     ON daily_reports (report_date DESC)`],OPS_SCHEMA_META_DDL=[`CREATE TABLE IF NOT EXISTS ops_schema_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`],REPUTATION_HISTORY_DDL=[`CREATE TABLE IF NOT EXISTS reputation_history (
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
  )`,`CREATE UNIQUE INDEX IF NOT EXISTS reputation_history_idempotency_key_unique
     ON reputation_history (idempotency_key)`,`CREATE INDEX IF NOT EXISTS reputation_history_provider_ts_idx
     ON reputation_history (provider, snapshot_time)`,`CREATE INDEX IF NOT EXISTS reputation_history_retention_idx
     ON reputation_history (snapshot_time)`,`CREATE UNIQUE INDEX IF NOT EXISTS reputation_history_source_id_unique
     ON reputation_history (source_id)`],ORACLE_REPUTATION_DDL=[`CREATE TABLE IF NOT EXISTS oracle_reputation (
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
  )`],ARCHIVE_B_ARTIFACTS_DDL=[`CREATE TABLE IF NOT EXISTS archive_b_artifacts (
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
  )`,`CREATE TABLE IF NOT EXISTS archive_b_chunks (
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
  )`],BASE_DDL=[...OPS_SCHEMA_META_DDL,...MARKET_REFERENCE_SNAPSHOTS_DDL,...HOURLY_PRICE_SNAPSHOTS_DDL,...PRICE_SLOT_PROJECTION_RUNS_DDL,...MANIP_COST_POOL_SNAPSHOTS_DDL,...COVERAGE_SLO_DDL,...COVERAGE_SLO_CADENCE_DDL,...FEED_HEALTH_SNAPSHOTS_DDL,...REPUTATION_HISTORY_DDL,...ORACLE_REPUTATION_DDL,...DAILY_REPORTS_DDL,"DROP INDEX IF EXISTS market_reference_retention_idx","DROP INDEX IF EXISTS hourly_price_snapshots_retention_idx","DROP INDEX IF EXISTS manip_cost_pool_snapshots_retention_idx"],ALL_DDL=[...BASE_DDL,...ARCHIVE_B_ARTIFACTS_DDL];function tursoOpsMigrations(){return ALL_DDL}async function isTursoOpsSchemaCurrent(client){try{let result=await client.execute("SELECT value FROM ops_schema_meta WHERE key = 'schema_version'"),version=Number(result.rows[0]?.value);return version===10||version===11}catch{return!1}}async function isArchiveBStagingSchemaCurrent(client){try{let[versionResult,tablesResult]=await Promise.all([client.execute("SELECT value FROM ops_schema_meta WHERE key = 'schema_version'"),client.execute({sql:`SELECT name FROM sqlite_master
              WHERE type = 'table' AND name IN (?, ?)`,args:["archive_b_artifacts","archive_b_chunks"]})]);return Number(versionResult.rows[0]?.value)===11&&tablesResult.rows.length===2}catch{return!1}}async function ensureCoverageTargetsEnrolledAt(client){let info=await client.execute("PRAGMA table_info(coverage_slo_targets)");if(info.rows.length===0)return;info.rows.some(row=>String(row.name)==="enrolled_at")||await client.execute(`ALTER TABLE coverage_slo_targets
       ADD COLUMN enrolled_at TEXT NOT NULL DEFAULT ''`)}async function ensureHourlySourceMetadata(client){let info=await client.execute("PRAGMA table_info(hourly_price_snapshots)");if(info.rows.length===0)return;info.rows.some(row=>String(row.name)==="source_metadata")||await client.execute("ALTER TABLE hourly_price_snapshots ADD COLUMN source_metadata TEXT")}async function ensureReputationHistoryIdempotencyKey(client){let info=await client.execute("PRAGMA table_info(reputation_history)");if(info.rows.length===0)return;info.rows.some(row=>String(row.name)==="idempotency_key")||await client.execute("ALTER TABLE reputation_history ADD COLUMN idempotency_key TEXT"),await client.execute(`CREATE UNIQUE INDEX IF NOT EXISTS reputation_history_idempotency_key_unique
       ON reputation_history (idempotency_key)`)}async function ensureFeedHealthSourceId(client){let info=await client.execute("PRAGMA table_info(feed_health_snapshots)");info.rows.length!==0&&(info.rows.some(row=>String(row.name)==="source_id")||await client.execute("ALTER TABLE feed_health_snapshots ADD COLUMN source_id TEXT"),await client.execute(`CREATE UNIQUE INDEX IF NOT EXISTS feed_health_snapshots_source_id_unique
       ON feed_health_snapshots (source_id)`))}async function ensureReputationHistorySourceId(client){let info=await client.execute("PRAGMA table_info(reputation_history)");info.rows.length!==0&&(info.rows.some(row=>String(row.name)==="source_id")||await client.execute("ALTER TABLE reputation_history ADD COLUMN source_id TEXT"),await client.execute(`CREATE UNIQUE INDEX IF NOT EXISTS reputation_history_source_id_unique
       ON reputation_history (source_id)`))}async function ensureTursoCoverageCadenceSchema(client){for(let ddl of COVERAGE_SLO_CADENCE_DDL)await client.execute(ddl);for(let[cadenceSeconds,enabled]of[[900,0],[1800,1]]){let rolloutStartSlot=Math.ceil(Date.now()/1e3/cadenceSeconds)*cadenceSeconds;await client.execute({sql:`INSERT INTO coverage_slo_cadence_rollout
              (cadence_seconds, rollout_start_slot, enabled)
            VALUES (?, ?, ?)
            ON CONFLICT (cadence_seconds) DO NOTHING`,args:[cadenceSeconds,rolloutStartSlot,enabled]})}}async function ensureTursoOpsSchema(client){let existing=schemaEnsures.get(client);if(existing&&existing.expiresAt>Date.now())return existing.promise;let pending=applyTursoOpsSchema(client),entry={promise:pending,expiresAt:Number.POSITIVE_INFINITY};schemaEnsures.set(client,entry);try{await pending,entry.expiresAt=Date.now()+3e5}catch(error){throw schemaEnsures.get(client)===entry&&schemaEnsures.delete(client),error}}async function applyTursoOpsSchema(client){await ensureCoverageTargetsEnrolledAt(client),await ensureHourlySourceMetadata(client),await ensureReputationHistoryIdempotencyKey(client),await ensureFeedHealthSourceId(client),await ensureReputationHistorySourceId(client),await ensureTursoCoverageCadenceSchema(client);let current=!1;try{current=await isTursoOpsSchemaCurrent(client)}catch{current=!1}if(!current){for(let ddl of BASE_DDL)await client.execute(ddl);await client.execute(`INSERT INTO ops_schema_meta (key, value)
     VALUES ('schema_version', '10')
     ON CONFLICT(key) DO UPDATE SET value =
       CASE WHEN CAST(ops_schema_meta.value AS INTEGER) > CAST(excluded.value AS INTEGER)
            THEN ops_schema_meta.value ELSE excluded.value END`)}}async function ensureArchiveBStagingSchema(client){let existing=archiveBSchemaEnsures.get(client);if(existing&&existing.expiresAt>Date.now())return existing.promise;let pending=applyArchiveBStagingSchema(client),entry={promise:pending,expiresAt:Number.POSITIVE_INFINITY};archiveBSchemaEnsures.set(client,entry);try{await pending,entry.expiresAt=Date.now()+3e5}catch(error){throw archiveBSchemaEnsures.get(client)===entry&&archiveBSchemaEnsures.delete(client),error}}async function applyArchiveBStagingSchema(client){if(await ensureTursoOpsSchema(client),!await isArchiveBStagingSchemaCurrent(client)){for(let ddl of ARCHIVE_B_ARTIFACTS_DDL)await client.execute(ddl);if(await client.execute(`INSERT INTO ops_schema_meta (key, value) VALUES ('schema_version', '11')
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`),!await isArchiveBStagingSchemaCurrent(client))throw new Error("Archive B Turso ops schema v11 verification failed")}}export{TURSO_OPS_SCHEMA_VERSION,TURSO_OPS_BASE_SCHEMA_VERSION,tursoOpsMigrations,isTursoOpsSchemaCurrent,isArchiveBStagingSchemaCurrent,ensureTursoOpsSchema,ensureArchiveBStagingSchema};
