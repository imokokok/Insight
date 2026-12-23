/* eslint-disable no-console */
import { getTursoOpsClient } from '@/lib/turso/ops/client';
import { resolveInsightTimeseriesD1Database } from '@/lib/d1/insightTimeseriesD1';
import {
  HOURLY_SNAPSHOTS_MAX_BATCH,
  upsertHourlySnapshotsToD1,
  type HourlySnapshotUpsertRow,
} from '@/lib/d1/hourlySnapshotsRepository';

// One-time idempotent backfill: import the durable hourly projection from the
// retired Turso ops data plane into the insight-timeseries D1 archive, so the
// D1-backed analysis surfaces (deviation, correlation, latency, risk summary,
// hourly history, user export) keep a continuous time series across the
// 2026-12-23 legacy-store cutover.
//
// Semantics:
//  - imports only rows with snapshot_hour < --before (exclusive, required);
//  - keyset-paged reads on (snapshot_hour, id), 500 rows per page;
//  - reuses upsertHourlySnapshotsToD1, whose conflict rule never lets a
//    backfilled row overwrite an existing D1 success — reruns are safe;
//  - refuses to run from a non-main ref unless --allow-local is passed.

interface TursoHourlyRaw {
  id: unknown;
  snapshot_hour: unknown;
  provider: unknown;
  symbol: unknown;
  chain_id: unknown;
  price: unknown;
  consensus_price: unknown;
  deviation_pct: unknown;
  latency_ms: unknown;
  data_age_seconds: unknown;
  confidence: unknown;
  is_success: unknown;
  error_message: unknown;
}

function nonNullString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`BACKFILL_INVALID_${field.toUpperCase()}`);
  }
  return value;
}

function toRow(raw: TursoHourlyRaw): HourlySnapshotUpsertRow {
  const price = Number(raw.price);
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error('BACKFILL_INVALID_PRICE');
  }
  const chainId = Number(raw.chain_id);
  if (!Number.isSafeInteger(chainId) || chainId < 0) {
    throw new Error('BACKFILL_INVALID_CHAIN_ID');
  }
  const nullable = (value: unknown): number | null => {
    if (value === null || value === undefined) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  return {
    snapshot_hour: nonNullString(raw.snapshot_hour, 'snapshot_hour'),
    provider: nonNullString(raw.provider, 'provider'),
    symbol: nonNullString(raw.symbol, 'symbol'),
    chain_id: chainId,
    price,
    consensus_price: nullable(raw.consensus_price),
    deviation_pct: nullable(raw.deviation_pct),
    latency_ms: nullable(raw.latency_ms),
    data_age_seconds: nullable(raw.data_age_seconds),
    confidence: nullable(raw.confidence),
    is_success: Number(raw.is_success) === 1 || raw.is_success === true,
    error_message: typeof raw.error_message === 'string' ? raw.error_message : null,
    source_metadata: 'backfill:turso-ops',
  };
}

async function readTursoPage(
  client: ReturnType<typeof getTursoOpsClient>,
  beforeIso: string,
  cursor: { hour: string; id: number } | undefined
): Promise<TursoHourlyRaw[]> {
  const baseSql = `SELECT id, snapshot_hour, provider, symbol, chain_id, price,
                          consensus_price, deviation_pct, latency_ms, data_age_seconds,
                          confidence, is_success, error_message
                   FROM hourly_price_snapshots
                   WHERE snapshot_hour < ?`;
  const sql = cursor
    ? `${baseSql} AND (snapshot_hour > ? OR (snapshot_hour = ? AND id > ?))
       ORDER BY snapshot_hour ASC, id ASC LIMIT ${HOURLY_SNAPSHOTS_MAX_BATCH}`
    : `${baseSql} ORDER BY snapshot_hour ASC, id ASC LIMIT ${HOURLY_SNAPSHOTS_MAX_BATCH}`;
  const args: Array<string | number> = cursor
    ? [beforeIso, cursor.hour, cursor.hour, cursor.id]
    : [beforeIso];
  const result = await client.execute({ sql, args });
  return result.rows as unknown as TursoHourlyRaw[];
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const beforeIndex = argv.indexOf('--before');
  const beforeArg = beforeIndex >= 0 ? argv[beforeIndex + 1] : undefined;
  if (!beforeArg || !Number.isFinite(Date.parse(beforeArg))) {
    throw new Error('Required --before <ISO timestamp> (exclusive upper bound) missing or invalid');
  }
  const beforeIso = new Date(beforeArg).toISOString();
  const dryRun = argv.includes('--dry-run');
  const allowLocal = argv.includes('--allow-local');
  if (!allowLocal && process.env.GITHUB_REF !== 'refs/heads/main') {
    throw new Error('Backfill runs only from main (or pass --allow-local explicitly)');
  }

  const client = getTursoOpsClient();
  const db = await resolveInsightTimeseriesD1Database();

  let cursor: { hour: string; id: number } | undefined;
  let read = 0;
  let written = 0;
  let batchCount = 0;
  for (;;) {
    const rawPage = await readTursoPage(client, beforeIso, cursor);
    if (rawPage.length === 0) break;
    const rows = rawPage.map(toRow);
    read += rows.length;
    const last = rawPage[rawPage.length - 1]!;
    cursor = {
      hour: nonNullString(last.snapshot_hour, 'snapshot_hour'),
      id: Number(last.id),
    };
    if (dryRun) continue;
    for (let offset = 0; offset < rows.length; offset += HOURLY_SNAPSHOTS_MAX_BATCH) {
      const batch = rows.slice(offset, offset + HOURLY_SNAPSHOTS_MAX_BATCH);
      batchCount++;
      written += await upsertHourlySnapshotsToD1(db, batch);
    }
    console.log(`[backfill] progress: read=${read} written=${written}`);
  }

  console.log(
    `[backfill] done: read=${read} written=${written} batches=${batchCount} before=${beforeIso}${dryRun ? ' (dry-run)' : ''}`
  );
}

main()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error('[backfill] failed:', error instanceof Error ? error.message : error);
    process.exit(1);
  });
