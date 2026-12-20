import type { MarketReferenceRow } from '@/lib/marketReference/collector';

// Minimal structural interface shared by a D1 database or session.
interface Result<T> {
  success?: boolean;
  results?: T[];
  meta?: { changes?: number };
}
interface Statement {
  bind(...values: unknown[]): Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<Result<T>>;
  run(): Promise<Result<never>>;
}
interface Database {
  prepare(sql: string): Statement;
  batch<T = Record<string, unknown>>(statements: Statement[]): Promise<Result<T>[]>;
}

const MAX_WRITE_ROWS = 32;
const MAX_READ_ROWS = 256;
const HOUR = 3_600_000;
const SYMBOLS = new Set(['BTC', 'ETH', 'WBTC', 'USDC', 'USDT', 'SOL', 'XRP', 'HYPE']);
const RIGHTS = new Set([
  'synthetic',
  'onchain',
  'customer-authorized',
  'vendor-licensed',
  'research-quarantined',
]);
const DELIVERY = new Set(['not-authorized', 'derived-analytics-only', 'raw-data-permitted']);

function timestamp(value: unknown): string {
  if (typeof value !== 'string' || value.length > 40 || !Number.isFinite(Date.parse(value))) {
    throw new Error('Invalid market-reference timestamp');
  }
  return new Date(value).toISOString();
}
function text(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw new Error('Invalid market-reference text');
  }
  return value;
}
function nullableNumber(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error('Invalid market-reference number');
  }
  return value;
}
function bindValues(row: MarketReferenceRow, createdAt: string): (string | number | null)[] {
  if (
    !row ||
    !SYMBOLS.has(row.symbol) ||
    row.quote !== 'USD' ||
    typeof row.is_success !== 'boolean'
  ) {
    throw new Error('Invalid market-reference identity');
  }
  const scope = row.rights_scope ?? 'research-quarantined';
  const delivery = row.delivery_policy ?? 'not-authorized';
  if (!RIGHTS.has(scope) || !DELIVERY.has(delivery))
    throw new Error('Invalid market-reference metadata');
  const price = nullableNumber(row.ref_price);
  if (row.is_success && (price === null || price <= 0)) throw new Error('Invalid successful price');
  return [
    timestamp(row.snapshot_ts),
    row.symbol,
    row.quote,
    text(row.exchange, 64),
    price,
    nullableNumber(row.volume),
    nullableNumber(row.bid),
    nullableNumber(row.ask),
    nullableNumber(row.bid_ask_spread_pct),
    nullableNumber(row.data_age_seconds),
    row.source_observed_at == null ? null : timestamp(row.source_observed_at),
    scope,
    row.rights_reference == null ? null : text(row.rights_reference, 512),
    delivery,
    row.is_success ? 1 : 0,
    row.error_message == null ? null : text(row.error_message, 2048),
    text(row.collector_version, 64),
    createdAt,
  ];
}
const INSERT = `INSERT INTO market_reference_snapshots (
  snapshot_ts, symbol, quote, exchange, ref_price, volume, bid, ask,
  bid_ask_spread_pct, data_age_seconds, source_observed_at, rights_scope,
  rights_reference, delivery_policy, is_success, error_message, collector_version, created_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(snapshot_ts, symbol, quote, exchange) DO NOTHING`;

// The existing collector must perform its source-rights checks before fetching
// and calling this function. This adapter never fetches or grants rights.
// One D1 batch is atomic. Oversized input fails before any write.
export async function writeMarketReferenceRows(db: Database, rows: readonly MarketReferenceRow[]) {
  if (!Array.isArray(rows) || rows.length > MAX_WRITE_ROWS)
    throw new Error('Market-reference batch too large');
  if (rows.length === 0) return { submitted: 0, inserted: 0 };
  const createdAt = new Date().toISOString();
  const values = rows.map((row) => bindValues(row, createdAt));
  const result = await db.batch(values.map((args) => db.prepare(INSERT).bind(...args)));
  if (
    result.length !== rows.length ||
    result.some(
      (r) =>
        r.success !== true || !Number.isSafeInteger(r.meta?.changes) || (r.meta?.changes ?? -1) < 0
    )
  ) {
    throw new Error('Market-reference batch result invalid');
  }
  return {
    submitted: rows.length,
    inserted: result.reduce((n, r) => n + (r.meta?.changes ?? 0), 0),
  };
}

export interface LatestMarketReference {
  symbol: string;
  ref_hour: string;
  ref_price: number;
  exchange_count: number;
  cross_exchange_spread_pct: number;
  median_bid_ask_spread_pct: number | null;
  median_volume: number | null;
}
interface ReadRow {
  snapshot_ts: unknown;
  exchange: unknown;
  ref_price: unknown;
  bid_ask_spread_pct: unknown;
  volume: unknown;
}
function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export interface MarketReferenceSourceSelection {
  exchange: string;
  rightsReference: string;
  deliveryPolicy: 'derived-analytics-only' | 'raw-data-permitted';
}

// The caller supplies currently eligible sources. Match the persisted agreement
// and delivery policy as well as the venue before aggregating any observations.
export async function readLatestMarketReference(
  db: Database,
  symbol: string,
  sources: readonly MarketReferenceSourceSelection[],
  now: Date = new Date()
): Promise<LatestMarketReference | null> {
  const key = typeof symbol === 'string' ? symbol.toUpperCase() : '';
  const nowMs = now.getTime();
  if (!SYMBOLS.has(key) || !Number.isFinite(nowMs))
    throw new Error('Invalid market-reference read');
  if (!Array.isArray(sources) || sources.length > 3) throw new Error('Invalid reference sources');
  if (sources.length === 0) return null;
  const seen = new Set<string>();
  for (const source of sources) {
    const exchange = text(source.exchange, 64);
    text(source.rightsReference, 512);
    if (
      seen.has(exchange) ||
      !['derived-analytics-only', 'raw-data-permitted'].includes(source.deliveryPolicy)
    ) {
      throw new Error('Invalid reference source selection');
    }
    seen.add(exchange);
  }
  const sourceFilter = sources
    .map(() => '(exchange = ? AND rights_reference = ? AND delivery_policy = ?)')
    .join(' OR ');
  const sourceArgs = sources.flatMap((source) => [
    source.exchange,
    source.rightsReference,
    source.deliveryPolicy,
  ]);
  const currentHour = Math.floor(nowMs / HOUR) * HOUR;
  const lower = currentHour - 2 * HOUR;
  const result = await db
    .prepare(
      `SELECT snapshot_ts, exchange, ref_price, bid_ask_spread_pct, volume
    FROM market_reference_snapshots
    WHERE symbol = ? AND is_success = 1 AND rights_scope = 'vendor-licensed'
      AND snapshot_ts >= ? AND snapshot_ts < ? AND ref_price > 0
      AND (${sourceFilter})
    ORDER BY snapshot_ts DESC LIMIT ?`
    )
    .bind(
      key,
      new Date(lower).toISOString(),
      new Date(nowMs + 1).toISOString(),
      ...sourceArgs,
      MAX_READ_ROWS + 1
    )
    .all<ReadRow>();
  if (!result.success || !Array.isArray(result.results) || result.results.length > MAX_READ_ROWS) {
    throw new Error('Market-reference read failed or exceeds bound');
  }
  let latestHour: number | null = null;
  const groups = new Map<string, { prices: number[]; spreads: number[]; volumes: number[] }>();
  for (const row of result.results) {
    const ms = Date.parse(timestamp(row.snapshot_ts));
    if (ms < lower || ms > nowMs) throw new Error('Market-reference time outside window');
    const bucket = Math.floor(ms / HOUR) * HOUR;
    if (latestHour === null) latestHour = bucket;
    if (bucket !== latestHour) continue;
    const exchange = text(row.exchange, 64);
    const price = nullableNumber(row.ref_price);
    if (price === null || price <= 0) throw new Error('Invalid stored market-reference price');
    const group = groups.get(exchange) ?? { prices: [], spreads: [], volumes: [] };
    group.prices.push(price);
    const spread = nullableNumber(row.bid_ask_spread_pct);
    const volume = nullableNumber(row.volume);
    if (spread !== null) group.spreads.push(spread);
    if (volume !== null) group.volumes.push(volume);
    groups.set(exchange, group);
  }
  if (latestHour === null || groups.size === 0) return null;
  const prices: number[] = [],
    spreads: number[] = [],
    volumes: number[] = [];
  for (const group of groups.values()) {
    const price = median(group.prices),
      spread = median(group.spreads),
      volume = median(group.volumes);
    if (price !== null) prices.push(price);
    if (spread !== null) spreads.push(spread);
    if (volume !== null) volumes.push(volume);
  }
  const price = median(prices);
  if (price === null) return null;
  const min = Math.min(...prices),
    max = Math.max(...prices);
  return {
    symbol: key,
    ref_hour: new Date(latestHour).toISOString(),
    ref_price: price,
    exchange_count: prices.length,
    cross_exchange_spread_pct: ((max - min) / max) * 100,
    median_bid_ask_spread_pct: median(spreads),
    median_volume: median(volumes),
  };
}
