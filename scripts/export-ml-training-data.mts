import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';

import { createClient } from '@libsql/client/web';

import { formatSupabaseRestFailure } from './lib/ml-archive-error.mjs';

const LOOKBACK_WEEKS = Number(process.env.ML_TRAINING_LOOKBACK_WEEKS ?? '8');
const PAGE_SIZE = 5_000;
const archiveUrl = requiredUrl('SUPABASE_ARCHIVE_URL');
const archiveKey = requiredEnv('SUPABASE_ARCHIVE_SERVICE_ROLE_KEY');
const outputDir = process.env.ML_TRAINING_DATA_DIR ?? '.ml-training-data';
const priceUrl = process.env.TURSO_PRICE_DATABASE_URL?.trim();
const priceToken = process.env.TURSO_PRICE_AUTH_TOKEN?.trim();

if (!Number.isInteger(LOOKBACK_WEEKS) || LOOKBACK_WEEKS < 1 || LOOKBACK_WEEKS > 52) {
  throw new Error('ML_TRAINING_LOOKBACK_WEEKS must be between 1 and 52');
}
if (!priceUrl || !/^libsqls?:\/\//.test(priceUrl) || !priceToken) {
  throw new Error('TURSO_PRICE_DATABASE_URL and TURSO_PRICE_AUTH_TOKEN are required');
}

const client = createClient({ url: priceUrl, authToken: priceToken, concurrency: 4 });
const now = new Date();
const cutoff = new Date(now.getTime() - LOOKBACK_WEEKS * 7 * 24 * 60 * 60 * 1000);
const cutoffIso = cutoff.toISOString();
const cutoffMs = cutoff.getTime();

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

function requiredUrl(name: string): string {
  const value = requiredEnv(name).replace(/\/$/, '');
  const parsed = new URL(value);
  if (parsed.protocol !== 'https:') throw new Error(`${name} must use HTTPS`);
  return value;
}

function endpoint(base: string, table: string, params: Record<string, string>): string {
  const url = new URL(`/rest/v1/${table}`, base);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

async function readArchive(kind: 'hourly' | 'price'): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  let lastId = 0;
  for (;;) {
    const url = endpoint(archiveUrl, 'snapshot_archive_exports', {
      select: 'archive_id,kind,archive_day,provider,symbol,chain_id,row_count,checksum,payload',
      kind: `eq.${kind}`,
      archive_day: `gte.${cutoff.toISOString().slice(0, 10)}`,
      archive_id: `gt.${lastId}`,
      order: 'archive_id.asc',
      limit: '100',
    });
    const response = await fetch(url, {
      headers: {
        apikey: archiveKey,
        Authorization: `Bearer ${archiveKey}`,
        Range: '0-99',
      },
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      throw new Error(`Archive ${kind} read failed: ${await formatSupabaseRestFailure(response)}`);
    }
    const body: unknown = await response.json();
    if (!Array.isArray(body)) throw new Error(`Archive ${kind} response is not an array`);
    if (body.length === 0) break;
    for (const chunk of body) {
      if (!chunk || typeof chunk !== 'object') throw new Error(`Invalid ${kind} archive chunk`);
      const value = chunk as Record<string, unknown>;
      if (
        !Number.isSafeInteger(value.archive_id) ||
        Number(value.archive_id) <= lastId ||
        value.kind !== kind ||
        typeof value.payload !== 'string' ||
        typeof value.checksum !== 'string'
      ) {
        throw new Error(`Invalid ${kind} archive cursor or payload`);
      }
      const digest = createHash('sha256').update(value.payload, 'utf8').digest('hex');
      if (digest !== value.checksum) throw new Error(`${kind} archive checksum mismatch`);
      const entries: unknown = JSON.parse(value.payload);
      if (!Array.isArray(entries) || entries.length !== value.row_count) {
        throw new Error(`${kind} archive row count mismatch`);
      }
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') throw new Error(`Invalid ${kind} archive row`);
        const row = entry as Record<string, unknown>;
        const timestamp = Date.parse(
          String(kind === 'hourly' ? row.snapshot_hour : row.snapshot_ts)
        );
        if (
          row.provider !== value.provider ||
          row.symbol !== value.symbol ||
          row.chain_id !== value.chain_id ||
          typeof row.is_success !== 'boolean' ||
          !Number.isSafeInteger(row.id) ||
          !Number.isFinite(timestamp) ||
          new Date(timestamp).toISOString().slice(0, 10) !== value.archive_day
        ) {
          throw new Error(`${kind} archive row does not match its verified chunk metadata`);
        }
        if (
          row.is_success === true &&
          Number.isFinite(timestamp) &&
          timestamp >= cutoffMs &&
          timestamp <= now.getTime()
        ) {
          rows.push(row);
        }
      }
      lastId = Number(value.archive_id);
    }
  }
  return rows;
}

async function readTursoHourly(): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  let cursor: { snapshotHour: string; id: number } | null = null;
  for (;;) {
    const cursorClause = cursor ? 'AND (snapshot_hour, id) > (?, ?)' : '';
    const result = await client.execute({
      sql: `SELECT id, symbol, snapshot_hour, provider, chain_id, price, deviation_pct,
                   data_age_seconds, is_success
            FROM hourly_price_snapshots
            WHERE snapshot_hour >= ? AND snapshot_hour <= ? AND is_success = 1
              ${cursorClause}
            ORDER BY snapshot_hour, id LIMIT ?`,
      args: cursor
        ? [cutoffIso, now.toISOString(), cursor.snapshotHour, cursor.id, PAGE_SIZE]
        : [cutoffIso, now.toISOString(), PAGE_SIZE],
    });
    const page = result.rows as unknown as Record<string, unknown>[];
    rows.push(...page);
    if (result.rows.length < PAGE_SIZE) break;
    const last = page.at(-1);
    if (!last || typeof last.snapshot_hour !== 'string' || !Number.isSafeInteger(last.id)) {
      throw new Error('Invalid Turso hourly snapshot cursor');
    }
    cursor = { snapshotHour: last.snapshot_hour, id: Number(last.id) };
  }
  return rows;
}

async function readTursoFine(): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  const endExclusiveMs = now.getTime() + 1;
  const windowMs = 24 * 60 * 60 * 1000;

  // Keep every keyset page inside a one-day range. Turso otherwise has to
  // revisit a much larger historical range as pages advance, consuming a
  // large share of the free daily row-read budget for this unchanged window.
  for (let windowStartMs = cutoffMs; windowStartMs < endExclusiveMs; ) {
    const windowEndMs = Math.min(windowStartMs + windowMs, endExclusiveMs);
    let cursor: { slotMs: number; provider: string; symbol: string; chainId: number } | null = null;

    for (;;) {
      const cursorClause = cursor ? 'AND (slot_ms, provider, symbol, chain_id) > (?, ?, ?, ?)' : '';
      const result = await client.execute({
        sql: `SELECT slot_ms, provider, symbol, chain_id, price_e8, deviation_e4,
                     data_age_seconds, is_success
              FROM price_snapshots WHERE slot_ms >= ? AND slot_ms < ?
                AND is_success = 1 ${cursorClause}
              ORDER BY slot_ms, provider, symbol, chain_id LIMIT ?`,
        args: cursor
          ? [
              windowStartMs,
              windowEndMs,
              cursor.slotMs,
              cursor.provider,
              cursor.symbol,
              cursor.chainId,
              PAGE_SIZE,
            ]
          : [windowStartMs, windowEndMs, PAGE_SIZE],
      });
      const page = result.rows as unknown as Record<string, unknown>[];
      for (const raw of page) {
        rows.push({
          snapshot_ts: new Date(Number(raw.slot_ms)).toISOString(),
          provider: raw.provider,
          symbol: raw.symbol,
          chain_id: Number(raw.chain_id),
          price: Number(raw.price_e8) / 1e8,
          deviation_pct: raw.deviation_e4 == null ? null : Number(raw.deviation_e4) / 1e4,
          data_age_seconds: raw.data_age_seconds == null ? null : Number(raw.data_age_seconds),
          is_success: Number(raw.is_success) === 1,
          id: Number(raw.slot_ms),
        });
      }
      if (page.length < PAGE_SIZE) break;
      const last = page.at(-1);
      if (
        !last ||
        !Number.isSafeInteger(last.slot_ms) ||
        typeof last.provider !== 'string' ||
        typeof last.symbol !== 'string' ||
        !Number.isSafeInteger(last.chain_id)
      ) {
        throw new Error('Invalid Turso 30-minute snapshot cursor');
      }
      cursor = {
        slotMs: Number(last.slot_ms),
        provider: last.provider,
        symbol: last.symbol,
        chainId: Number(last.chain_id),
      };
    }

    windowStartMs = windowEndMs;
  }
  return rows;
}

async function readTursoHealth(): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  let cursor: { evaluatedAt: string; id: number } | null = null;
  for (;;) {
    const cursorClause = cursor ? 'AND (evaluated_at, id) > (?, ?)' : '';
    const result = await client.execute({
      sql: `SELECT id, symbol, chain, evaluated_at, agreement, outlier_count,
                   stale_count, avg_reputation, min_reputation
            FROM feed_health_snapshots
            WHERE evaluated_at >= ? AND evaluated_at <= ? AND chain IS NULL
              ${cursorClause}
            ORDER BY evaluated_at, id LIMIT ?`,
      args: cursor
        ? [cutoffIso, now.toISOString(), cursor.evaluatedAt, cursor.id, PAGE_SIZE]
        : [cutoffIso, now.toISOString(), PAGE_SIZE],
    });
    const page = result.rows as unknown as Record<string, unknown>[];
    rows.push(...page);
    if (page.length < PAGE_SIZE) break;
    const last = page.at(-1);
    if (!last || typeof last.evaluated_at !== 'string' || !Number.isSafeInteger(last.id)) {
      throw new Error('Invalid Turso feed-health cursor');
    }
    cursor = { evaluatedAt: last.evaluated_at, id: Number(last.id) };
  }
  return rows;
}

async function readTursoMarket(): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  let cursor: { snapshotTs: string; id: number } | null = null;
  for (;;) {
    const cursorClause = cursor ? 'AND (snapshot_ts < ? OR (snapshot_ts = ? AND id > ?))' : '';
    const result = await client.execute({
      // Match the snapshot_ts index so pagination only visits the requested
      // training window; an id-only cursor walks older, filtered-out rows.
      sql: `SELECT id, snapshot_ts, symbol, exchange, substr(snapshot_ts, 1, 13) AS hour_bucket,
                 ref_price, bid_ask_spread_pct, volume
          FROM market_reference_snapshots
          WHERE is_success = 1 AND ref_price > 0
            AND rights_scope = 'vendor-licensed'
            AND snapshot_ts >= ? AND snapshot_ts <= ? ${cursorClause}
          ORDER BY snapshot_ts DESC, id ASC LIMIT ?`,
      args: cursor
        ? [cutoffIso, now.toISOString(), cursor.snapshotTs, cursor.snapshotTs, cursor.id, PAGE_SIZE]
        : [cutoffIso, now.toISOString(), PAGE_SIZE],
    });
    const page = result.rows as unknown as Record<string, unknown>[];
    rows.push(...page);
    if (page.length < PAGE_SIZE) break;
    const last = page.at(-1);
    const nextSnapshotTs = last?.snapshot_ts;
    const nextId = last?.id;
    if (
      typeof nextSnapshotTs !== 'string' ||
      !Number.isFinite(Date.parse(nextSnapshotTs)) ||
      !Number.isSafeInteger(nextId) ||
      Number(nextId) < 1 ||
      (cursor !== null &&
        !(
          nextSnapshotTs < cursor.snapshotTs ||
          (nextSnapshotTs === cursor.snapshotTs && Number(nextId) > cursor.id)
        ))
    ) {
      throw new Error('Invalid Turso market-reference cursor');
    }
    cursor = { snapshotTs: nextSnapshotTs, id: Number(nextId) };
  }
  const byExchange = new Map<string, Record<string, unknown>[]>();
  for (const raw of rows) {
    const key = `${String(raw.symbol)}|${String(raw.hour_bucket)}|${String(raw.exchange)}`;
    const group = byExchange.get(key) ?? [];
    group.push(raw);
    byExchange.set(key, group);
  }
  const median = (values: number[]): number | null => {
    const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
    if (!sorted.length) return null;
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  };
  const bySymbolHour = new Map<string, Record<string, unknown>[]>();
  for (const [key, group] of byExchange) {
    const [symbol, hour, exchange] = key.split('|');
    const prices = group.map((row) => Number(row.ref_price)).filter((value) => value > 0);
    const bidAsk = group
      .filter((row) => row.bid_ask_spread_pct !== null && row.bid_ask_spread_pct !== undefined)
      .map((row) => Number(row.bid_ask_spread_pct))
      .filter((value) => value >= 0);
    const volumes = group
      .filter((row) => row.volume !== null && row.volume !== undefined)
      .map((row) => Number(row.volume))
      .filter((value) => value >= 0);
    const exchangeKey = `${symbol}|${hour}`;
    const exchanges = bySymbolHour.get(exchangeKey) ?? [];
    exchanges.push({
      exchange,
      ref_price: median(prices),
      median_bid_ask_spread_pct: median(bidAsk),
      median_volume: median(volumes),
    });
    bySymbolHour.set(exchangeKey, exchanges);
  }
  const output: Record<string, unknown>[] = [];
  for (const [key, exchanges] of bySymbolHour) {
    const [symbol, hour] = key.split('|');
    const prices = exchanges
      .map((row) => Number(row.ref_price))
      .filter((value) => Number.isFinite(value) && value > 0);
    if (prices.length === 0) continue;
    const min = Math.min(...prices);
    const max = Math.max(...prices);
    output.push({
      symbol,
      ref_hour: `${hour}:00:00Z`,
      ref_price: median(prices),
      exchange_count: prices.length,
      cross_exchange_spread_pct: max > 0 ? ((max - min) / max) * 100 : 0,
      median_bid_ask_spread_pct: median(
        exchanges
          .map((row) => row.median_bid_ask_spread_pct)
          .filter((value): value is number => typeof value === 'number')
      ),
      median_volume: median(
        exchanges
          .map((row) => row.median_volume)
          .filter((value): value is number => typeof value === 'number')
      ),
    });
  }
  return output.sort((a, b) => {
    const left = `${String(a.symbol)}|${String(a.ref_hour)}`;
    const right = `${String(b.symbol)}|${String(b.ref_hour)}`;
    return left.localeCompare(right);
  });
}

function isTursoReadBlocked(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; message?: unknown };
  return (
    candidate.code === 'BLOCKED' &&
    typeof candidate.message === 'string' &&
    /SQL read operations are forbidden/i.test(candidate.message)
  );
}

async function readTursoOrFallback(
  name: string,
  read: () => Promise<Record<string, unknown>[]>
): Promise<Record<string, unknown>[]> {
  try {
    return await read();
  } catch (error) {
    if (!isTursoReadBlocked(error)) throw error;
    console.warn(
      `[ml-export] Turso ${name} reads are explicitly blocked; using verified Archive B and primary Supabase sources where available.`
    );
    return [];
  }
}

const [archiveHourly, archiveFine, tursoHourly, tursoFine, health, market] = await Promise.all([
  readArchive('hourly'),
  readArchive('price'),
  readTursoOrFallback('hourly price history', readTursoHourly),
  readTursoOrFallback('fine-grained price history', readTursoFine),
  readTursoOrFallback('feed-health history', readTursoHealth),
  readTursoOrFallback('market-reference history', readTursoMarket),
]);

const hourly = [...archiveHourly, ...tursoHourly];
const fine = [...archiveFine, ...tursoFine];
const content = { hourly, fine, health, market };
await mkdir(outputDir, { recursive: true });
const fileHashes: Record<string, string> = {};
for (const [name, rows] of Object.entries(content)) {
  const serialized = JSON.stringify(rows);
  fileHashes[`${name}.json`] = createHash('sha256').update(serialized, 'utf8').digest('hex');
  await writeFile(`${outputDir}/${name}.json`, serialized);
}
const watermarkHash = createHash('sha256');
for (const name of Object.keys(fileHashes).sort()) {
  watermarkHash.update(`${name}\0${fileHashes[name]}\n`);
}
const watermark = watermarkHash.digest('hex');
await writeFile(
  `${outputDir}/manifest.json`,
  JSON.stringify({
    version: 1,
    cutoff: cutoffIso,
    capturedAt: now.toISOString(),
    sourceCounts: {
      archive: { hourly: archiveHourly.length, fine: archiveFine.length },
      turso: {
        hourly: tursoHourly.length,
        fine: tursoFine.length,
        health: health.length,
        market: market.length,
      },
      exported: {
        hourly: hourly.length,
        fine: fine.length,
        health: health.length,
        market: market.length,
      },
    },
    fileHashes,
    watermark,
  })
);
console.log(
  `[ml-export] hourly=${hourly.length} fine=${fine.length} health=${health.length} market=${market.length} watermark=${watermark}`
);
await client.close();
