import { resolveInsightTimeseriesD1Database, type Database } from './insightTimeseriesD1';

/**
 * Filtered, paged reads over the D1 `hourly_price_snapshots` archive for the
 * analysis surfaces (deviation, correlation, latency, risk summary, hourly
 * snapshot history). This is the only history store since the legacy
 * Supabase/Turso feed stores were retired (2026-12-23): the daily-report
 * pipeline writes new hourly snapshots here and the one-time backfill imported
 * the pre-cutover Turso hourly projection.
 */

export type HourlyHistoryRow = {
  id: number;
  snapshot_hour: string;
  provider: string;
  symbol: string;
  chain_id: number;
  price: number;
  consensus_price: number | null;
  deviation_pct: number | null;
  latency_ms: number | null;
  data_age_seconds: number | null;
  confidence: number | null;
  is_success: boolean;
  error_message: string | null;
};

export interface HourlyHistoryOptions {
  symbol?: string;
  providers?: string[];
  chainId?: number;
  successOnly?: boolean;
  ascending?: boolean;
  /** Maximum rows returned. Defaults to 10_000. */
  limit?: number;
  /** Rows to skip in sort order. Defaults to 0. */
  offset?: number;
}

export interface HourlyHistoryPage {
  rows: HourlyHistoryRow[];
  /** True when more matching rows exist beyond the requested limit. */
  truncated: boolean;
}

export const HOURLY_HISTORY_MAX_LIMIT = 100_000;
const PAGE_SIZE = 1000;

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function rowFromD1(row: Record<string, unknown>): HourlyHistoryRow {
  const id = Number(row.id);
  if (!Number.isSafeInteger(id) || id < 1) {
    throw new Error('HOURLY_HISTORY_D1_INVALID_ID');
  }
  const price = Number(row.price);
  if (!Number.isFinite(price)) {
    throw new Error('HOURLY_HISTORY_D1_INVALID_PRICE');
  }
  return {
    id,
    snapshot_hour: String(row.snapshot_hour),
    provider: String(row.provider),
    symbol: String(row.symbol),
    chain_id: Number(row.chain_id),
    price,
    consensus_price: nullableNumber(row.consensus_price),
    deviation_pct: nullableNumber(row.deviation_pct),
    latency_ms: nullableNumber(row.latency_ms),
    data_age_seconds: nullableNumber(row.data_age_seconds),
    confidence: nullableNumber(row.confidence),
    is_success: Number(row.is_success) === 1,
    error_message:
      row.error_message === null || row.error_message === undefined
        ? null
        : String(row.error_message),
  };
}

function buildQuery(
  startAt: string,
  beforeAt: string,
  options: HourlyHistoryOptions,
  cursor: { hour: string; id: number } | undefined
): { sql: string; params: Array<string | number> } {
  const clauses = ['snapshot_hour >= ?', 'snapshot_hour < ?'];
  const params: Array<string | number> = [startAt, beforeAt];
  if (options.symbol !== undefined) {
    clauses.push('symbol = ?');
    params.push(options.symbol);
  }
  if (options.providers !== undefined && options.providers.length > 0) {
    clauses.push(`provider IN (${options.providers.map(() => '?').join(', ')})`);
    params.push(...options.providers);
  }
  if (options.chainId !== undefined) {
    clauses.push('chain_id = ?');
    params.push(options.chainId);
  }
  if (options.successOnly) {
    clauses.push('is_success = 1');
  }
  const direction = options.ascending ? 'ASC' : 'DESC';
  let sql = `SELECT id, snapshot_hour, provider, symbol, chain_id, price,
                    consensus_price, deviation_pct, latency_ms, data_age_seconds,
                    confidence, is_success, error_message
             FROM hourly_price_snapshots WHERE ${clauses.join(' AND ')}`;
  if (cursor) {
    const comparison = options.ascending ? '>' : '<';
    sql += ` AND (snapshot_hour ${comparison} ? OR (snapshot_hour = ? AND id ${comparison} ?))`;
    params.push(cursor.hour, cursor.hour, cursor.id);
  }
  sql += ` ORDER BY snapshot_hour ${direction}, id ${direction} LIMIT ${PAGE_SIZE}`;
  return { sql, params };
}

async function readAllRows(
  db: Database,
  startAt: string,
  beforeAt: string,
  options: HourlyHistoryOptions,
  maximum: number
): Promise<HourlyHistoryRow[]> {
  const rows: HourlyHistoryRow[] = [];
  const seenIds = new Set<number>();
  let cursor: { hour: string; id: number } | undefined;
  for (;;) {
    const { sql, params } = buildQuery(startAt, beforeAt, options, cursor);
    const result = await db
      .prepare(sql)
      .bind(...params)
      .all<Record<string, unknown>>();
    if (result.success === false || !Array.isArray(result.results)) {
      throw new Error('HOURLY_HISTORY_D1_READ_FAILED');
    }
    const page = result.results.map(rowFromD1);
    for (const row of page) {
      if (seenIds.has(row.id)) throw new Error('HOURLY_HISTORY_D1_DUPLICATE_ID');
      seenIds.add(row.id);
    }
    rows.push(...page);
    if (rows.length >= maximum || page.length < PAGE_SIZE) break;
    const last = page[page.length - 1]!;
    cursor = { hour: last.snapshot_hour, id: last.id };
  }
  return rows;
}

/** Resolve the shared insight-timeseries D1 database for this runtime. */
export function resolveHourlyHistoryDatabase(): Promise<Database> {
  return resolveInsightTimeseriesD1Database();
}

/**
 * Read one bounded UTC window of hourly snapshots from D1 in stable
 * (snapshot_hour, id) order with symbol/provider/chain/success filters.
 * Keyset paging keeps offset reads bounded without cross-page OFFSET re-scan.
 */
export async function loadHourlyHistoryPage(
  db: Database,
  fromAt: string,
  beforeAt: string,
  options: HourlyHistoryOptions = {}
): Promise<HourlyHistoryPage> {
  const start = Date.parse(fromAt);
  const end = Date.parse(beforeAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    throw new Error('Invalid hourly history read window');
  }
  const limit = options.limit ?? 10_000;
  const offset = options.offset ?? 0;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > HOURLY_HISTORY_MAX_LIMIT ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  ) {
    throw new Error('Invalid hourly history page');
  }
  if (options.providers !== undefined && options.providers.length > 100) {
    throw new Error('Too many hourly history provider filters');
  }

  const rows = await readAllRows(db, fromAt, beforeAt, options, offset + limit + 1);
  const page = rows.slice(offset, offset + limit);
  return { rows: page, truncated: rows.length > offset + limit };
}

/**
 * Read the full matching window (bounded by HOURLY_HISTORY_MAX_LIMIT) in sort
 * order, mirroring the former unlimited history-range reads.
 */
export async function loadHourlyHistoryRange(
  db: Database,
  fromAt: string,
  beforeAt: string,
  options: Omit<HourlyHistoryOptions, 'limit' | 'offset'> = {}
): Promise<HourlyHistoryRow[]> {
  const { rows } = await loadHourlyHistoryPage(db, fromAt, beforeAt, {
    ...options,
    limit: HOURLY_HISTORY_MAX_LIMIT,
  });
  return rows;
}
