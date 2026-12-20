// Turso repository for the reputation domain (egress retirement v7, 2026-11).
// Mirrors the write shape of ReputationService.calculateAndStore:
// reputation_history rows are per-run snapshot samples (no natural unique key
// in Postgres, plain `.insert()` semantics), and oracle_reputation is the
// aggregate target of the Postgres RPC aggregate_oracle_reputation_v4
// (migration 0013), ported here as a pure-TypeScript aggregation over the
// same 7-day lookback window.
//
// Mode contract (house pattern, cf. TURSO_MANIP_COST_MODE):
//   'supabase' — write Supabase only (pre-migration behaviour)
//   'turso'    — write Turso only (egress-retired end state)
// No shadow mode: this migration has one write destination per run, and a
// retry is deduplicated there by the canonical content hash of each sample.
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

import type { Client, InStatement, InValue } from '@libsql/client/web';

// Keep headroom for the current collector shape, and reject unexpected
// expansion before sending any partial history batch to the write database.
const MAX_REPUTATION_HISTORY_BATCH_ROWS = 500;
// The aggregate covers the seven-day retention window. This cap makes a
// retention or collection-frequency regression fail closed before aggregation.
const MAX_REPUTATION_AGGREGATE_ROWS = 5_000;
const MAX_REPUTATION_ERROR_MESSAGE_LENGTH = 2_000;
const MAX_REPUTATION_JSON_BYTES = 16 * 1024;
// The 4 MiB cap bounds serialized write volume even if future callers add
// larger diagnostic values while remaining below the row-count guard.
const MAX_REPUTATION_HISTORY_BATCH_BYTES = 4 * 1024 * 1024;
const UTF8_ENCODER = new TextEncoder();

type ReputationBindValue = string | number | null;

export type TursoReputationMode = 'supabase' | 'turso';

export function readTursoReputationMode(
  value: string | undefined = process.env.TURSO_REPUTATION_MODE
): TursoReputationMode {
  if (value === undefined || value === '' || value === 'supabase') return 'supabase';
  if (value === 'turso') return value;
  throw new Error('TURSO_REPUTATION_MODE must be supabase or turso');
}

/** Write-model row mirroring ReputationHistoryInsertRow in reputationService. */
export interface TursoReputationHistoryRow {
  provider: string;
  symbol: string;
  price: number | null;
  consensus_price: number | null;
  deviation_pct: number | null;
  latency_ms: number | null;
  confidence: number | null;
  data_age_seconds: number | null;
  is_success: boolean;
  error_message: string | null;
  failure_mode: string;
  signal_vector: Record<string, number> | null;
  consensus_context: Record<string, unknown> | null;
  snapshot_time: string;
}

const INSERT_SQL = `
  INSERT INTO reputation_history (
    provider, symbol, price, consensus_price, deviation_pct, latency_ms,
    confidence, is_success, error_message, snapshot_time, created_at,
    data_age_seconds, failure_mode, signal_vector, consensus_context, idempotency_key
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(idempotency_key) DO NOTHING
`;

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalizeJson(child)])
    );
  }
  return value;
}

function toJson(value: Record<string, unknown> | null, label: string): string | null {
  if (value === null) return null;
  const serialized = JSON.stringify(canonicalizeJson(value));
  if (typeof serialized !== 'string') {
    throw new Error(`Turso reputation ${label} is not JSON serializable`);
  }
  if (UTF8_ENCODER.encode(serialized).byteLength > MAX_REPUTATION_JSON_BYTES) {
    throw new Error(`Turso reputation ${label} exceeds the 16 KiB limit`);
  }
  return serialized;
}

function bindRow(row: TursoReputationHistoryRow): ReputationBindValue[] {
  return [
    row.provider,
    row.symbol,
    row.price,
    row.consensus_price,
    row.deviation_pct,
    row.latency_ms,
    row.confidence,
    row.is_success ? 1 : 0,
    row.error_message === null
      ? null
      : row.error_message.slice(0, MAX_REPUTATION_ERROR_MESSAGE_LENGTH),
    row.snapshot_time,
    row.snapshot_time,
    row.data_age_seconds,
    row.failure_mode,
    toJson(row.signal_vector, 'signal vector'),
    toJson(row.consensus_context, 'consensus context'),
  ];
}

function reputationValueBytes(value: ReputationBindValue): number {
  return typeof value === 'string' ? UTF8_ENCODER.encode(value).byteLength + 8 : 8;
}

function historyIdempotencyKey(row: TursoReputationHistoryRow): string {
  const snapshotMs = Date.parse(row.snapshot_time);
  if (!Number.isFinite(snapshotMs)) throw new Error('Invalid Turso reputation snapshot time');
  const key = JSON.stringify([new Date(snapshotMs).toISOString(), row.provider, row.symbol]);
  return bytesToHex(sha256(UTF8_ENCODER.encode(key)));
}

/**
 * Batch insert of per-run samples. The SHA-256 key is the canonical scheduled
 * slot plus provider and symbol. The first committed sample wins, so a retry
 * with changed upstream values cannot append a second observation for that slot.
 */
export async function insertTursoReputationHistory(
  client: Client,
  rows: readonly TursoReputationHistoryRow[]
): Promise<number> {
  if (rows.length === 0) return 0;
  if (rows.length > MAX_REPUTATION_HISTORY_BATCH_ROWS) {
    throw new Error('Turso reputation history batch exceeds the 500-row limit');
  }
  let batchBytes = 0;
  const statementBytes = UTF8_ENCODER.encode(INSERT_SQL).byteLength;
  const statements: InStatement[] = rows.map((row) => {
    const rowArgs = bindRow(row);
    const idempotencyKey = historyIdempotencyKey(row);
    const args = [...rowArgs, idempotencyKey];
    batchBytes +=
      statementBytes + args.reduce<number>((sum, value) => sum + reputationValueBytes(value), 0);
    if (batchBytes > MAX_REPUTATION_HISTORY_BATCH_BYTES) {
      throw new Error('Turso reputation history batch exceeds the 4 MiB payload limit');
    }
    return { sql: INSERT_SQL, args };
  });
  const results = await client.batch(statements, 'write');
  return results.reduce((sum, r) => sum + Number(r.rowsAffected ?? 0), 0);
}

export interface ReputationAggregateResult {
  provider: string;
  overall_score: number;
  accuracy_score: number;
  uptime_percentage: number;
  avg_latency_ms: number;
  avg_deviation_pct: number;
  reliability_score: number;
  freshness_score: number;
  total_queries: number;
  failed_queries: number;
}

export interface TursoOracleReputationRow {
  provider: string;
  overall_score: number;
  accuracy_score: number;
  uptime_percentage: number;
  avg_latency_ms: number;
  avg_deviation_pct: number;
  reliability_score: number;
  freshness_score: number;
  total_queries: number;
  failed_queries: number;
  supported_symbols_count: number;
  supported_chains_count: number;
  last_calculated_at: string | null;
}

export interface TursoReputationTrendRow {
  snapshot_time: string;
  is_success: boolean;
  deviation_pct: number | null;
  latency_ms: number | null;
}

export interface ReputationTrendSourceRow extends TursoReputationTrendRow {
  id: number | string;
}

export interface ReputationTrendCursor {
  snapshot_time: string;
  id: number | string;
}

export type ReputationTrendPageFetcher<T extends ReputationTrendSourceRow> = (
  cursor: ReputationTrendCursor | null,
  limit: number
) => Promise<readonly T[]>;

const MAX_REPUTATION_TREND_PAGE_ROWS = 1_000;

function trendTimestampMicros(value: string): bigint {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error('Invalid reputation trend snapshot time');

  // Postgres timestamps retain microseconds. Preserve those when ordering so
  // rows within one millisecond still follow the database's time+ID ordering.
  const iso = value.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/);
  if (!iso) return BigInt(Math.trunc(parsed)) * 1_000n;

  const fraction = (iso[2] ?? '').slice(0, 6).padEnd(6, '0');
  const millisecondTimestamp = Date.parse(`${iso[1]}.${fraction.slice(0, 3)}${iso[3]}`);
  if (!Number.isFinite(millisecondTimestamp)) {
    throw new Error('Invalid reputation trend snapshot time');
  }
  return BigInt(millisecondTimestamp) * 1_000n + BigInt(fraction.slice(3));
}

function compareTrendIds(left: number | string, right: number | string): number {
  if (typeof left === 'number' && typeof right === 'number') return left - right;

  const leftText = String(left);
  const rightText = String(right);
  if (/^\d+$/.test(leftText) && /^\d+$/.test(rightText)) {
    const leftNumber = BigInt(leftText);
    const rightNumber = BigInt(rightText);
    return leftNumber < rightNumber ? -1 : leftNumber > rightNumber ? 1 : 0;
  }
  return leftText < rightText ? -1 : leftText > rightText ? 1 : 0;
}

function compareTrendKeys(left: ReputationTrendCursor, right: ReputationTrendCursor): number {
  const leftTime = trendTimestampMicros(left.snapshot_time);
  const rightTime = trendTimestampMicros(right.snapshot_time);
  if (leftTime !== rightTime) return leftTime < rightTime ? -1 : 1;
  return compareTrendIds(left.id, right.id);
}

function assertValidTrendRow(row: ReputationTrendSourceRow): void {
  const validId =
    (typeof row.id === 'string' && row.id.length > 0) ||
    (typeof row.id === 'number' && Number.isSafeInteger(row.id) && row.id >= 1);
  if (!validId) throw new Error('Invalid reputation trend row id');
  if (typeof row.snapshot_time !== 'string') {
    throw new Error('Invalid reputation trend snapshot time');
  }
  trendTimestampMicros(row.snapshot_time);
  if (typeof row.is_success !== 'boolean') {
    throw new Error('Invalid reputation trend success flag');
  }
  for (const [label, value] of [
    ['deviation', row.deviation_pct],
    ['latency', row.latency_ms],
  ] as const) {
    if (value !== null && (typeof value !== 'number' || !Number.isFinite(value))) {
      throw new Error(`Invalid reputation trend ${label}`);
    }
  }
}

/**
 * Read at most 5,000 newest rows through deterministic 1,000-row keyset pages.
 * A full final page stops at the explicit cap; it never probes for row 5,001.
 */
export async function readLatestReputationTrendRowsByKeyset<T extends ReputationTrendSourceRow>(
  fetchPage: ReputationTrendPageFetcher<T>,
  limit: number
): Promise<T[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_REPUTATION_AGGREGATE_ROWS) {
    throw new Error('Invalid reputation trend row limit');
  }

  const rows: T[] = [];
  let cursor: ReputationTrendCursor | null = null;
  while (rows.length < limit) {
    const pageLimit = Math.min(MAX_REPUTATION_TREND_PAGE_ROWS, limit - rows.length);
    const page = await fetchPage(cursor, pageLimit);
    if (!Array.isArray(page) || page.length > pageLimit) {
      throw new Error('Invalid reputation trend page size');
    }

    let previousKey = cursor;
    for (const row of page) {
      assertValidTrendRow(row);
      const rowKey = { snapshot_time: row.snapshot_time, id: row.id };
      if (previousKey && compareTrendKeys(previousKey, rowKey) <= 0) {
        throw new Error('Reputation trend keyset page is not strictly descending');
      }
      previousKey = rowKey;
    }

    if (page.length === 0) break;
    rows.push(...page);
    const last = page[page.length - 1];
    cursor = { snapshot_time: last.snapshot_time, id: last.id };
    if (page.length < pageLimit) break;
  }

  return orderLatestReputationTrendRows(rows, limit);
}

/** Keep the newest bounded set, then order it chronologically with stable ties. */
export function orderLatestReputationTrendRows<T extends ReputationTrendSourceRow>(
  rows: readonly T[],
  limit: number
): T[] {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_REPUTATION_AGGREGATE_ROWS) {
    throw new Error('Invalid reputation trend row limit');
  }

  const ordered = rows.map((row, index) => {
    assertValidTrendRow(row);
    return { row, index, timestamp: trendTimestampMicros(row.snapshot_time) };
  });

  ordered.sort((left, right) => {
    if (left.timestamp !== right.timestamp) return left.timestamp < right.timestamp ? -1 : 1;
    return compareTrendIds(left.row.id, right.row.id) || left.index - right.index;
  });

  return ordered.slice(-limit).map(({ row }) => row);
}

export type TursoOracleReputationSeed = TursoOracleReputationRow;

function numericValue(value: unknown, label: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`Invalid stored ${label}`);
  return parsed;
}

function requiredText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`Invalid stored ${label}`);
  return value;
}

function nullableTimestamp(value: unknown, label: string): string | null {
  if (value === null || value === undefined) return null;
  const parsed = requiredText(value, label);
  if (!Number.isFinite(Date.parse(parsed))) throw new Error(`Invalid stored ${label}`);
  return parsed;
}

function nullableNumericValue(value: unknown, label: string): number | null {
  return value === null || value === undefined ? null : numericValue(value, label);
}

function nullableFiniteNumericValue(value: unknown, label: string): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid stored ${label}`);
  return parsed;
}

function mapOracleReputationRow(row: Record<string, unknown>): TursoOracleReputationRow {
  return {
    provider: requiredText(row.provider, 'reputation provider'),
    overall_score: numericValue(row.overall_score, 'overall reputation score'),
    accuracy_score: numericValue(row.accuracy_score, 'reputation accuracy score'),
    uptime_percentage: numericValue(row.uptime_percentage, 'reputation uptime'),
    avg_latency_ms: numericValue(row.avg_latency_ms, 'reputation latency'),
    avg_deviation_pct: numericValue(row.avg_deviation_pct, 'reputation deviation'),
    reliability_score: numericValue(row.reliability_score, 'reputation reliability score'),
    freshness_score: numericValue(row.freshness_score, 'reputation freshness score'),
    total_queries: numericValue(row.total_queries, 'reputation query count'),
    failed_queries: numericValue(row.failed_queries, 'reputation failure count'),
    supported_symbols_count: numericValue(
      row.supported_symbols_count,
      'reputation supported-symbol count'
    ),
    supported_chains_count: numericValue(
      row.supported_chains_count,
      'reputation supported-chain count'
    ),
    last_calculated_at: nullableTimestamp(row.last_calculated_at, 'reputation calculation time'),
  };
}

/** Bounded read of the public reputation directory from the Turso ops plane. */
export async function readTursoOracleReputations(
  client: Client
): Promise<TursoOracleReputationRow[]> {
  const result = await client.execute(
    `SELECT provider,overall_score,accuracy_score,uptime_percentage,avg_latency_ms,
        avg_deviation_pct,reliability_score,freshness_score,total_queries,failed_queries,
        supported_symbols_count,supported_chains_count,last_calculated_at
      FROM oracle_reputation ORDER BY overall_score DESC,provider ASC LIMIT 500`
  );
  return result.rows.map((row) => mapOracleReputationRow(row as Record<string, unknown>));
}

/** Indexed single-provider fallback used after the directory cache misses. */
export async function readTursoOracleReputation(
  client: Client,
  provider: string
): Promise<TursoOracleReputationRow | null> {
  if (!provider.trim()) throw new Error('Missing reputation provider');
  const result = await client.execute({
    sql: `SELECT provider,overall_score,accuracy_score,uptime_percentage,avg_latency_ms,
        avg_deviation_pct,reliability_score,freshness_score,total_queries,failed_queries,
        supported_symbols_count,supported_chains_count,last_calculated_at
      FROM oracle_reputation WHERE provider=? LIMIT 1`,
    args: [provider],
  });
  const row = result.rows[0] as Record<string, unknown> | undefined;
  return row ? mapOracleReputationRow(row) : null;
}

/** Bounded provider history read for the reputation trend chart. */
export async function readTursoReputationTrend(
  client: Client,
  provider: string,
  since: string,
  limit: number
): Promise<TursoReputationTrendRow[]> {
  if (!provider.trim()) throw new Error('Missing reputation provider');
  if (!Number.isFinite(Date.parse(since))) throw new Error('Invalid reputation trend start time');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 5_000) {
    throw new Error('Invalid reputation trend row limit');
  }
  const result = await client.execute({
    sql: `SELECT id,snapshot_time,is_success,deviation_pct,latency_ms
      FROM reputation_history
      WHERE provider=? AND snapshot_time>=?
      ORDER BY snapshot_time DESC,id DESC LIMIT ?`,
    args: [provider, since, limit],
  });
  const rows = result.rows.map((raw): ReputationTrendSourceRow => {
    const row = raw as Record<string, unknown>;
    const id = Number(row.id);
    if (!Number.isSafeInteger(id) || id < 1)
      throw new Error('Invalid stored reputation history id');
    const isSuccess = Number(row.is_success);
    if (isSuccess !== 0 && isSuccess !== 1)
      throw new Error('Invalid stored reputation success flag');
    const snapshotTime = requiredText(row.snapshot_time, 'reputation snapshot time');
    if (!Number.isFinite(Date.parse(snapshotTime)))
      throw new Error('Invalid stored reputation snapshot time');
    return {
      id,
      snapshot_time: snapshotTime,
      is_success: isSuccess === 1,
      // Deviation is signed in reputation_history; the trend consumer takes
      // its absolute value when aggregating each day.
      deviation_pct: nullableFiniteNumericValue(row.deviation_pct, 'reputation deviation'),
      latency_ms: nullableNumericValue(row.latency_ms, 'reputation latency'),
    };
  });
  return orderLatestReputationTrendRows(rows, limit).map(({ id: _id, ...row }) => row);
}

/** Idempotent bounded seed used when a newly added provider has no score row. */
export async function seedTursoOracleReputations(
  client: Client,
  rows: readonly TursoOracleReputationSeed[]
): Promise<number> {
  if (rows.length > 500) throw new Error('Too many initial reputation rows');
  if (rows.length === 0) return 0;
  const statements: InStatement[] = rows.map((row) => ({
    sql: `INSERT OR IGNORE INTO oracle_reputation(
      provider,overall_score,accuracy_score,uptime_percentage,avg_latency_ms,avg_deviation_pct,
      reliability_score,freshness_score,total_queries,failed_queries,supported_symbols_count,
      supported_chains_count,last_calculated_at,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    args: [
      row.provider,
      row.overall_score,
      row.accuracy_score,
      row.uptime_percentage,
      row.avg_latency_ms,
      row.avg_deviation_pct,
      row.reliability_score,
      row.freshness_score,
      row.total_queries,
      row.failed_queries,
      row.supported_symbols_count,
      row.supported_chains_count,
      row.last_calculated_at,
      row.last_calculated_at,
      row.last_calculated_at,
    ],
  }));
  const results = await client.batch(statements, 'write');
  return results.reduce((sum, result) => sum + Number(result.rowsAffected ?? 0), 0);
}

/** Convert a decimal to PostgreSQL NUMERIC scale units using half-away rounding. */
function postgresNumericUnitsAtScale(value: number, scale: number): bigint {
  if (!Number.isFinite(value)) throw new Error('Invalid reputation numeric value');
  if (!Number.isSafeInteger(scale) || scale < 0 || scale > 12) {
    throw new Error('Invalid reputation numeric scale');
  }

  const [coefficient, exponentText = '0'] = Math.abs(value).toString().toLowerCase().split('e');
  const exponent = Number(exponentText);
  const [whole, fraction = ''] = coefficient.split('.');
  const digits = BigInt(`${whole}${fraction}` || '0');
  const sourceScale = fraction.length - exponent;
  const targetScale = scale - sourceScale;
  let units: bigint;

  if (targetScale >= 0) {
    units = digits * 10n ** BigInt(targetScale);
  } else {
    const divisor = 10n ** BigInt(-targetScale);
    const quotient = digits / divisor;
    const remainder = digits % divisor;
    units = quotient + (remainder * 2n >= divisor ? 1n : 0n);
  }

  return value < 0 ? -units : units;
}

/** Match assignment to a PostgreSQL NUMERIC(p, scale) variable. */
export function roundPostgresNumericToScale(value: number, scale: number): number {
  const units = postgresNumericUnitsAtScale(value, scale);
  const rounded = Number(units) / 10 ** scale;
  if (!Number.isFinite(rounded)) throw new Error('Reputation numeric value is out of range');
  return rounded;
}

/** Match PostgreSQL AVG(numeric)::numeric(p, scale) without binary-float summation. */
function averagePostgresNumericAtScale(values: readonly number[], scale: number): number {
  if (values.length === 0) throw new Error('Cannot average an empty reputation numeric set');
  const sum = values.reduce(
    (total, value) => total + postgresNumericUnitsAtScale(value, scale),
    0n
  );
  const divisor = BigInt(values.length);
  const magnitude = sum < 0n ? -sum : sum;
  const quotient = magnitude / divisor;
  const remainder = magnitude % divisor;
  const roundedMagnitude = quotient + (remainder * 2n >= divisor ? 1n : 0n);
  const units = sum < 0n ? -roundedMagnitude : roundedMagnitude;
  const average = Number(units) / 10 ** scale;
  if (!Number.isFinite(average)) throw new Error('Reputation numeric average is out of range');
  return average;
}

/** Compute the SQL deviation score from a scale-4 NUMERIC deviation exactly. */
function deviationScoreAtScale4(value: number, slope: number, penaltyCap: number): number {
  const deviationUnits = postgresNumericUnitsAtScale(Math.abs(value), 4);
  const penaltyUnits = deviationUnits * BigInt(slope);
  const capUnits = BigInt(penaltyCap) * 10_000n;
  const scoreUnits = 1_000_000n - (penaltyUnits < capUnits ? penaltyUnits : capUnits);
  const score = Number(scoreUnits < 0n ? 0n : scoreUnits) / 10_000;
  if (!Number.isFinite(score)) throw new Error('Reputation deviation score is out of range');
  return score;
}

function pgRound2(value: number): number {
  return roundPostgresNumericToScale(value, 2);
}

/** Match PostgreSQL numeric AVG(...)::integer rounding, including negative ties. */
export function roundPostgresNumericToInteger(value: number): number {
  if (!Number.isFinite(value)) throw new Error('Invalid reputation latency average');
  const rounded = value < 0 ? -Math.floor(-value + 0.5) : Math.floor(value + 0.5);
  if (!Number.isSafeInteger(rounded) || rounded < -2_147_483_648 || rounded > 2_147_483_647) {
    throw new Error('Reputation latency average is outside the PostgreSQL integer range');
  }
  return rounded;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Type-safe port of aggregate_oracle_reputation_v4 (migration 0013). Reads
 * the same 7-day reputation_history window, recomputes the weighted overall
 * score (accuracy 30 / uptime 20 / reliability 20 / freshness 15 / latency 10
 * / deviation 5, sample-factor blended toward 75, coverage bonus) and upserts
 * oracle_reputation on the provider key — same defaults, same NULL filtering
 * (AVG ignores NULL rows), PG sample-STDDEV for the consistency signal.
 */
export async function aggregateTursoOracleReputation(
  client: Client,
  provider: string,
  options: {
    lookbackDays?: number;
    latencyBaseline?: number;
    now?: Date;
  } = {}
): Promise<ReputationAggregateResult> {
  const lookbackDays = options.lookbackDays ?? 7;
  const latencyBaseline = options.latencyBaseline ?? 1000;
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - lookbackDays * 86_400_000).toISOString();

  const result = await client.execute({
    sql: `SELECT is_success, deviation_pct, consensus_price, latency_ms,
                 data_age_seconds, snapshot_time, symbol
          FROM reputation_history
          WHERE provider = ? AND snapshot_time >= ?
          LIMIT ?`,
    args: [provider, cutoff, MAX_REPUTATION_AGGREGATE_ROWS + 1],
  });
  if (result.rows.length > MAX_REPUTATION_AGGREGATE_ROWS) {
    throw new Error('Turso reputation aggregate exceeds the 5000-row limit');
  }

  const rows = result.rows.map((row) => ({
    isSuccess: Number(row.is_success) === 1,
    deviationPct:
      row.deviation_pct === null ? null : roundPostgresNumericToScale(Number(row.deviation_pct), 4),
    consensusPrice: row.consensus_price === null ? null : Number(row.consensus_price),
    latencyMs: row.latency_ms === null ? null : Number(row.latency_ms),
    dataAgeSeconds: row.data_age_seconds === null ? null : Number(row.data_age_seconds),
    snapshotTime: String(row.snapshot_time),
    symbol: String(row.symbol),
  }));

  const total = rows.length;
  const failed = rows.filter((row) => !row.isSuccess).length;
  const successRows = rows.filter((row) => row.isSuccess);
  const consensusRows = successRows.filter(
    (row) => row.consensusPrice !== null && row.consensusPrice > 0
  );
  // PG's GREATEST/LEAST propagate NULL, so a consensus row with a NULL
  // deviation contributes NULL to the CASE and is ignored by AVG/STDDEV
  // (it still counts toward v_consensus_count, which has no NULL filter).
  const consensusDeviationRows = consensusRows.filter((row) => row.deviationPct !== null);

  // Accuracy: 100 - min(|dev|*15, 85) per consensus row, floored at 0; the
  // v4 default (85) applies when no row qualifies.
  const accuracy =
    consensusDeviationRows.length === 0
      ? 85
      : averagePostgresNumericAtScale(
          consensusDeviationRows.map((row) =>
            deviationScoreAtScale4(row.deviationPct ?? 0, 15, 85)
          ),
          2
        );

  const uptime = roundPostgresNumericToScale(
    total > 0 ? (successRows.length / total) * 100 : 95,
    2
  );

  // Reliability: same shape as accuracy but with the 20/80 slope (v4 uses a
  // separate curve so reliability penalizes deviation harder), default 85.
  const reliability =
    consensusDeviationRows.length === 0
      ? 85
      : averagePostgresNumericAtScale(
          consensusDeviationRows.map((row) =>
            deviationScoreAtScale4(row.deviationPct ?? 0, 20, 80)
          ),
          2
        );

  const avgLatency = (() => {
    const values = successRows
      .map((row) => row.latencyMs)
      .filter((value): value is number => value !== null);
    if (values.length === 0) return 0;
    return roundPostgresNumericToInteger(values.reduce((a, b) => a + b, 0) / values.length);
  })();

  const avgDeviation = roundPostgresNumericToScale(
    (() => {
      if (consensusDeviationRows.length === 0) return 0;
      return averagePostgresNumericAtScale(
        consensusDeviationRows.map((row) => Math.abs(row.deviationPct ?? 0)),
        4
      );
    })(),
    4
  );

  const freshness = roundPostgresNumericToScale(
    (() => {
      const values: number[] = [];
      for (const row of successRows) {
        if (row.dataAgeSeconds !== null) {
          values.push(Math.max(0, 100 - Math.min((row.dataAgeSeconds / 60) * 4, 90)));
        } else {
          const ageMinutes = (now.getTime() - Date.parse(row.snapshotTime)) / 60_000;
          values.push(Math.max(0, 100 - Math.min(ageMinutes * 2.5, 90)));
        }
      }
      if (values.length === 0) return 80;
      return values.reduce((a, b) => a + b, 0) / values.length;
    })(),
    2
  );

  // PG STDDEV is the sample standard deviation (n-1 denominator); a single
  // sample yields NULL which COALESCEs to 0.
  const consistency = roundPostgresNumericToScale(
    (() => {
      const values = consensusDeviationRows.map((row) => Math.abs(row.deviationPct ?? 0));
      if (values.length < 2) return 0;
      const mean = values.reduce((a, b) => a + b, 0) / values.length;
      const variance =
        values.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (values.length - 1);
      return Math.sqrt(variance);
    })(),
    2
  );

  const testedSymbols = new Set(rows.map((row) => row.symbol)).size;
  const consensusCount = consensusRows.length;

  const sampleFactor = total < 20 ? 0.85 : total < 50 ? 0.92 : total < 100 ? 0.97 : 1.0;

  const latencyScore = roundPostgresNumericToScale(
    (() => {
      if (avgLatency <= 0) return 85;
      if (avgLatency <= latencyBaseline) {
        return 85 + 15 * (1 - avgLatency / latencyBaseline);
      }
      const excessRatio = (avgLatency - latencyBaseline) / latencyBaseline;
      const penalty = Math.min(excessRatio * 28, 55);
      return Math.max(25, 85 - penalty);
    })(),
    2
  );

  const deviationScore = roundPostgresNumericToScale(
    (() => {
      if (avgDeviation <= 0.1) return 100;
      if (avgDeviation <= 0.5) return 95 - ((avgDeviation - 0.1) / 0.4) * 15;
      if (avgDeviation <= 1.0) return 80 - ((avgDeviation - 0.5) / 0.5) * 25;
      if (avgDeviation <= 2.0) return 55 - ((avgDeviation - 1.0) / 1.0) * 30;
      return Math.max(10, 25 - (avgDeviation - 2.0) * 5);
    })(),
    2
  );

  // Consistency bonus only fires with at least 5 consensus samples.
  const consistencyBonus = (() => {
    if (consensusCount < 5) return 0;
    if (consistency < 0.05) return 4;
    if (consistency < 0.1) return 3;
    if (consistency < 0.2) return 2;
    if (consistency < 0.3) return 1;
    return 0;
  })();

  // Consistency bonus only fires with at least 5 consensus samples, and is
  // added to accuracy AND reliability separately (v4 semantics).
  const accuracyFinal = roundPostgresNumericToScale(Math.min(100, accuracy + consistencyBonus), 2);
  const reliabilityFinal = roundPostgresNumericToScale(
    Math.min(100, reliability + consistencyBonus),
    2
  );

  const overallRaw = pgRound2(
    accuracyFinal * 0.3 +
      uptime * 0.2 +
      reliabilityFinal * 0.2 +
      freshness * 0.15 +
      latencyScore * 0.1 +
      deviationScore * 0.05
  );
  const overallSampled = pgRound2(overallRaw * sampleFactor + 75 * (1 - sampleFactor));
  const coverageBonus =
    testedSymbols >= 9 ? 3 : testedSymbols >= 7 ? 2 : testedSymbols >= 5 ? 1 : 0;
  const overall = clamp(overallSampled + coverageBonus, 0, 100);

  const aggregate: ReputationAggregateResult = {
    provider,
    overall_score: overall,
    accuracy_score: accuracyFinal,
    uptime_percentage: uptime,
    avg_latency_ms: avgLatency,
    avg_deviation_pct: avgDeviation,
    reliability_score: reliabilityFinal,
    freshness_score: freshness,
    total_queries: total,
    failed_queries: failed,
  };

  await client.execute({
    sql: `INSERT INTO oracle_reputation (
            provider, overall_score, accuracy_score, uptime_percentage,
            avg_latency_ms, avg_deviation_pct, reliability_score,
            freshness_score, total_queries, failed_queries, last_calculated_at,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (provider) DO UPDATE SET
            overall_score = excluded.overall_score,
            accuracy_score = excluded.accuracy_score,
            uptime_percentage = excluded.uptime_percentage,
            avg_latency_ms = excluded.avg_latency_ms,
            avg_deviation_pct = excluded.avg_deviation_pct,
            reliability_score = excluded.reliability_score,
            freshness_score = excluded.freshness_score,
            total_queries = excluded.total_queries,
            failed_queries = excluded.failed_queries,
            last_calculated_at = excluded.last_calculated_at,
            updated_at = excluded.updated_at`,
    args: [
      aggregate.provider,
      aggregate.overall_score,
      aggregate.accuracy_score,
      aggregate.uptime_percentage,
      aggregate.avg_latency_ms,
      aggregate.avg_deviation_pct,
      aggregate.reliability_score,
      aggregate.freshness_score,
      aggregate.total_queries,
      aggregate.failed_queries,
      now.toISOString(),
      now.toISOString(),
      now.toISOString(),
    ] satisfies InValue[],
  });

  return aggregate;
}

/**
 * Retention trim (7-day window per migration 0138 / ops retention matrix).
 * The cron calls this after each aggregate so no nightly cron is required.
 * A failure here must not fail the run (the window only drifts).
 */
export async function trimTursoReputationHistory(
  client: Client,
  retentionDays: number,
  now: Date = new Date()
): Promise<number> {
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 1) {
    throw new Error('retentionDays must be a positive integer');
  }
  const cutoff = new Date(now.getTime() - retentionDays * 86_400_000).toISOString();
  const result = await client.execute({
    sql: 'DELETE FROM reputation_history WHERE snapshot_time < ?',
    args: [cutoff],
  });
  return Number(result.rowsAffected ?? 0);
}
