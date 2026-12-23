import type { SnapshotRow } from '@/lib/reports/types';

import { resolveInsightTimeseriesD1Database } from './insightTimeseriesD1';

import type { Database, D1Query, Result } from './insightTimeseriesD1';

export type HourlySnapshotUpsertRow = {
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
  source_metadata?: string | null;
};

export type HourlySnapshotD1Row = SnapshotRow & { id: number };

export const HOURLY_SNAPSHOTS_PAGE_SIZE = 1000;
export const HOURLY_SNAPSHOTS_MAX_BATCH = 500;
const HOURLY_SNAPSHOTS_BATCH_CHUNK = 50;

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function rowFromD1(row: Record<string, unknown>): HourlySnapshotD1Row {
  const id = Number(row.id);
  if (!Number.isSafeInteger(id) || id < 1) {
    throw new Error('HOURLY_SNAPSHOTS_D1_INVALID_ID');
  }
  return {
    id,
    snapshot_hour: String(row.snapshot_hour),
    provider: String(row.provider),
    symbol: String(row.symbol),
    chain_id: Number(row.chain_id),
    price: Number(row.price),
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

/** Resolve the shared insight-timeseries D1 database for Node schedulers. */
export async function resolveHourlySnapshotsD1Database(): Promise<Database> {
  return resolveInsightTimeseriesD1Database();
}

/**
 * Read one bounded UTC range from D1 with a stable (snapshot_hour, id) cursor.
 * Duplicate IDs or short pages before the expected count abort the read so a
 * daily report never runs on silently truncated input.
 */
export async function readHourlySnapshotsFromD1(
  db: Database,
  startAt: string,
  endAt: string
): Promise<SnapshotRow[]> {
  const start = Date.parse(startAt);
  const end = Date.parse(endAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    throw new Error('Invalid hourly snapshot read window');
  }
  if (end === start) return [];

  const snapshots: HourlySnapshotD1Row[] = [];
  const seenIds = new Set<number>();
  let cursor: { hour: string; id: number } | undefined;

  for (;;) {
    const baseSql = `SELECT id, snapshot_hour, provider, symbol, chain_id, price,
                            consensus_price, deviation_pct, latency_ms, data_age_seconds,
                            confidence, is_success, error_message
                     FROM hourly_price_snapshots
                     WHERE snapshot_hour >= ? AND snapshot_hour < ?`;
    const sql = cursor
      ? `${baseSql} AND (snapshot_hour > ? OR (snapshot_hour = ? AND id > ?))
         ORDER BY snapshot_hour ASC, id ASC LIMIT ${HOURLY_SNAPSHOTS_PAGE_SIZE}`
      : `${baseSql} ORDER BY snapshot_hour ASC, id ASC LIMIT ${HOURLY_SNAPSHOTS_PAGE_SIZE}`;
    const params: Array<string | number> = cursor
      ? [startAt, endAt, cursor.hour, cursor.hour, cursor.id]
      : [startAt, endAt];
    const result = await db
      .prepare(sql)
      .bind(...params)
      .all<Record<string, unknown>>();
    if (result.success === false || !Array.isArray(result.results)) {
      throw new Error('HOURLY_SNAPSHOTS_D1_READ_FAILED');
    }
    const rows = result.results.map(rowFromD1);
    for (const row of rows) {
      if (seenIds.has(row.id)) {
        throw new Error('HOURLY_SNAPSHOTS_D1_DUPLICATE_ID');
      }
      seenIds.add(row.id);
      snapshots.push(row);
    }
    if (rows.length < HOURLY_SNAPSHOTS_PAGE_SIZE) break;
    const last = rows[rows.length - 1]!;
    cursor = { hour: last.snapshot_hour, id: last.id };
  }

  return snapshots
    .sort((a, b) => Date.parse(a.snapshot_hour) - Date.parse(b.snapshot_hour))
    .map((row) => ({
      snapshot_hour: row.snapshot_hour,
      provider: row.provider,
      symbol: row.symbol,
      chain_id: row.chain_id,
      price: row.price,
      consensus_price: row.consensus_price,
      deviation_pct: row.deviation_pct,
      latency_ms: row.latency_ms,
      data_age_seconds: row.data_age_seconds,
      confidence: row.confidence,
      is_success: row.is_success,
      error_message: row.error_message,
    }));
}

/**
 * JS port of the upsert_hourly_price_snapshots RPC (migrations 0099/0113):
 * dedupe the batch to one row per (snapshot_hour, provider, symbol, chain_id),
 * success beats failure, later ordinality breaks ties, then replace an existing
 * row only when the existing row is a failure and the incoming row succeeds.
 */
export async function upsertHourlySnapshotsToD1(
  db: Database,
  rows: HourlySnapshotUpsertRow[]
): Promise<number> {
  if (rows.length === 0) return 0;
  if (rows.length > HOURLY_SNAPSHOTS_MAX_BATCH) {
    throw new Error(
      `Expected an hourly snapshot batch of at most ${HOURLY_SNAPSHOTS_MAX_BATCH} rows`
    );
  }

  const dedup = new Map<string, HourlySnapshotUpsertRow>();
  for (const row of rows) {
    const normalized: HourlySnapshotUpsertRow = {
      ...row,
      snapshot_hour: new Date(row.snapshot_hour).toISOString(),
      source_metadata: row.source_metadata ?? null,
    };
    const key = `${normalized.snapshot_hour}|${normalized.provider}|${normalized.symbol}|${normalized.chain_id}`;
    const existing = dedup.get(key);
    // Match upsert_hourly_price_snapshots: ORDER BY is_success DESC, ordinality DESC.
    // A later failure must never displace an earlier success in the same batch.
    if (!existing || normalized.is_success || !existing.is_success) {
      dedup.set(key, normalized);
    }
  }

  const nowIso = new Date().toISOString();
  const sql = `INSERT INTO hourly_price_snapshots (
                 snapshot_hour, provider, symbol, chain_id, price,
                 consensus_price, deviation_pct, latency_ms, data_age_seconds,
                 confidence, is_success, error_message, source_metadata, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT (provider, symbol, chain_id, snapshot_hour) DO UPDATE
                 SET price = excluded.price,
                     consensus_price = excluded.consensus_price,
                     deviation_pct = excluded.deviation_pct,
                     latency_ms = excluded.latency_ms,
                     data_age_seconds = excluded.data_age_seconds,
                     confidence = excluded.confidence,
                     is_success = excluded.is_success,
                     error_message = excluded.error_message,
                     source_metadata = excluded.source_metadata
                 WHERE NOT hourly_price_snapshots.is_success
                   AND excluded.is_success`;
  const queries: D1Query[] = [...dedup.values()].map((row) => ({
    sql,
    params: [
      row.snapshot_hour,
      row.provider,
      row.symbol,
      row.chain_id,
      row.price,
      row.consensus_price,
      row.deviation_pct,
      row.latency_ms,
      row.data_age_seconds,
      row.confidence,
      row.is_success ? 1 : 0,
      row.error_message,
      row.source_metadata ?? null,
      nowIso,
    ],
  }));

  let written = 0;
  for (let offset = 0; offset < queries.length; offset += HOURLY_SNAPSHOTS_BATCH_CHUNK) {
    const chunk = queries.slice(offset, offset + HOURLY_SNAPSHOTS_BATCH_CHUNK);
    let results: Array<Result<unknown>>;
    if (db.executeBatch) {
      results = await db.executeBatch(chunk);
    } else {
      results = [];
      for (const query of chunk) {
        results.push(
          await db
            .prepare(query.sql)
            .bind(...query.params)
            .run()
        );
      }
    }
    for (const result of results) {
      if (result.success === false) throw new Error('HOURLY_SNAPSHOTS_D1_WRITE_FAILED');
      written += Number(result.meta?.changes ?? 0);
    }
  }
  return written;
}
