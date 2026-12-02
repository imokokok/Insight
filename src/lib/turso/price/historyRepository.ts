import { z } from 'zod';

import { MAX_OFFSET_PAGE_WINDOW, isWithinOffsetPageWindow } from '@/lib/database/readBudget';
import { loadSlotAlignedPage } from '@/lib/turso/slotAlignedPage';

import {
  CONFIDENCE_SCALE,
  DEVIATION_SCALE,
  decimalToScaled,
  PRICE_SCALE,
  scaledToNumber as scaledDecimalToNumber,
} from './decimal';

import type { Client } from '@libsql/client';

const PRICE_HISTORY_KEY_COLUMNS = ['provider', 'symbol', 'chain_id'] as const;
const PRICE_HISTORY_ROW_COLUMNS = [
  'slot_ms',
  'snapshot_hour_ms',
  'provider',
  'symbol',
  'chain_id',
  'price_e8',
  'consensus_price_e8',
  'deviation_e4',
  'latency_ms',
  'data_age_seconds',
  'confidence_e4',
  'is_success',
  'error_message',
  'created_at_ms',
] as const;

export const TURSO_PRICE_HISTORY_FIELDS = [
  'id',
  'snapshot_ts',
  'snapshot_hour',
  'provider',
  'symbol',
  'chain_id',
  'price',
  'consensus_price',
  'deviation_pct',
  'latency_ms',
  'data_age_seconds',
  'confidence',
  'is_success',
  'error_message',
  'created_at',
] as const;

export type TursoPriceHistoryField = (typeof TURSO_PRICE_HISTORY_FIELDS)[number];

export interface TursoPriceHistoryCursor {
  /** Slot timestamp (ms) of the last row of the previous page. */
  slotMs: number;
  provider: string;
  symbol: string;
  chainId: number;
}

export interface TursoPriceHistoryPageOptions {
  providers?: string[];
  symbol?: string;
  chainId?: number;
  successOnly?: boolean;
  ascending?: boolean;
  limit?: number;
  offset?: number;
  inclusiveBefore?: boolean;
  /**
   * Keyset cursor: return the rows strictly after this key in page order.
   * Sequential pages then cost `limit` reads each instead of re-reading
   * `offset + limit` rows. Requires `offset` 0.
   */
  cursor?: TursoPriceHistoryCursor;
}

export type TursoPriceHistoryRecord = Record<
  TursoPriceHistoryField,
  string | number | boolean | null
>;

export interface TursoLatestPriceRecord {
  snapshot_ts: string;
  provider: string;
  symbol: string;
  chain_id: number;
  price: number;
  confidence: number | null;
  data_age_seconds: number | null;
  is_success: boolean;
}

const MAX_PAGE_SIZE = MAX_OFFSET_PAGE_WINDOW;
const ROWS_PER_SLOT = 1_024;
const LATEST_PAYLOAD_LOOKBACK_MS = 60 * 60 * 1000;
const MAX_SNAPSHOT_PRICE = 9_999_999_999_999_999.99999999;
const latestPayloadInputSchema = z.object({
  provider: z.string().trim().min(1).max(128),
  symbol: z
    .string()
    .trim()
    .regex(/^[A-Z0-9][A-Z0-9._-]{0,31}$/),
  chainId: z.number().int().min(0),
  price: z.number().finite().min(0).max(MAX_SNAPSHOT_PRICE),
  confidence: z.number().finite().min(0).max(1).nullable(),
  dataAgeSeconds: z.number().int().min(0).max(2_147_483_647).nullable(),
  isSuccess: z.boolean(),
});
const maxSlotMsForSyntheticId = Math.floor(
  (Number.MAX_SAFE_INTEGER - ROWS_PER_SLOT) / ROWS_PER_SLOT
);
const HISTORY_CACHE_TTL_MS = 30_000;
const LATEST_CACHE_TTL_MS = 5_000;
const MAX_CACHE_ENTRIES = 256;

interface CacheEntry<T> {
  value: T;
  expiresAtMs: number;
}

const completedReads = new Map<string, CacheEntry<unknown>>();
const inFlightReads = new Map<string, Promise<unknown>>();
const clientIds = new WeakMap<Client, number>();
let nextClientId = 1;

const nonemptyText = z.string().min(1);

function asSafeInteger(value: unknown, field: string): number {
  const parsed = typeof value === 'bigint' ? Number(value) : Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(`Invalid Turso ${field}`);
  return parsed;
}

function asNonnegativeInteger(value: unknown, field: string): number {
  const parsed = asSafeInteger(value, field);
  if (parsed < 0) throw new Error(`Invalid Turso ${field}`);
  return parsed;
}

function asNullableInteger(value: unknown, field: string): number | null {
  return value === null || value === undefined ? null : asSafeInteger(value, field);
}

function asText(value: unknown, field: string): string {
  try {
    return nonemptyText.parse(value);
  } catch {
    throw new Error(`Invalid Turso ${field}`);
  }
}

function asNullableText(value: unknown, field: string): string | null {
  return value === null || value === undefined ? null : asText(value, field);
}

function scaledToNumber(value: unknown, scale: number, field: string): number {
  let scaled: bigint;
  try {
    if (typeof value === 'string') scaled = BigInt(value);
    else if (typeof value === 'bigint') scaled = value;
    else if (typeof value === 'number' && Number.isSafeInteger(value)) scaled = BigInt(value);
    else throw new Error('invalid scaled value');
  } catch {
    throw new Error(`Invalid Turso ${field}`);
  }
  const result = Number(scaled) / 10 ** scale;
  if (!Number.isFinite(result)) throw new Error(`Invalid Turso ${field}`);
  return result;
}

function nullableScaledToNumber(value: unknown, scale: number, field: string): number | null {
  return value === null || value === undefined ? null : scaledToNumber(value, scale, field);
}

function asBoolean(value: unknown, field: string): boolean {
  if (value === 1 || value === 1n) return true;
  if (value === 0 || value === 0n) return false;
  throw new Error(`Invalid Turso ${field}`);
}

function isoTimestamp(value: number, field: string): string {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid Turso ${field}`);
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) throw new Error(`Invalid Turso ${field}`);
  return date.toISOString();
}

function validatePage(
  fromMs: number,
  beforeMs: number,
  options: TursoPriceHistoryPageOptions
): Required<
  Pick<TursoPriceHistoryPageOptions, 'limit' | 'offset' | 'ascending' | 'inclusiveBefore'>
> {
  const limit = options.limit ?? 1_000;
  const offset = options.offset ?? 0;
  if (
    !Number.isSafeInteger(fromMs) ||
    !Number.isSafeInteger(beforeMs) ||
    fromMs < 0 ||
    beforeMs < fromMs ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_PAGE_SIZE ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !isWithinOffsetPageWindow(limit, offset) ||
    (options.chainId !== undefined &&
      (!Number.isSafeInteger(options.chainId) || options.chainId < 0)) ||
    (options.providers !== undefined &&
      options.providers.some((provider) => provider.trim().length === 0)) ||
    (options.cursor !== undefined &&
      (offset !== 0 ||
        !Number.isSafeInteger(options.cursor.slotMs) ||
        options.cursor.slotMs < fromMs ||
        (options.inclusiveBefore
          ? options.cursor.slotMs > beforeMs
          : options.cursor.slotMs >= beforeMs) ||
        options.cursor.provider.trim().length === 0 ||
        options.cursor.symbol.trim().length === 0 ||
        !Number.isSafeInteger(options.cursor.chainId) ||
        options.cursor.chainId < 0))
  ) {
    throw new Error('Invalid Turso price history page');
  }
  return {
    limit,
    offset,
    ascending: options.ascending ?? false,
    inclusiveBefore: options.inclusiveBefore ?? false,
  };
}

function cloneRows(rows: TursoPriceHistoryRecord[]): TursoPriceHistoryRecord[] {
  return rows.map((row) => ({ ...row }));
}

function cachedRead<T>(key: string, ttlMs: number, read: () => Promise<T>): Promise<T> {
  const nowMs = Date.now();
  const cached = completedReads.get(key) as CacheEntry<T> | undefined;
  if (cached && cached.expiresAtMs > nowMs) return Promise.resolve(cached.value);

  const pending = inFlightReads.get(key) as Promise<T> | undefined;
  if (pending) return pending;

  const request = read()
    .then((value) => {
      completedReads.set(key, { value, expiresAtMs: Date.now() + ttlMs });
      while (completedReads.size > MAX_CACHE_ENTRIES) {
        const oldest = completedReads.keys().next().value;
        if (oldest === undefined) break;
        completedReads.delete(oldest);
      }
      return value;
    })
    .finally(() => inFlightReads.delete(key));
  inFlightReads.set(key, request);
  return request;
}

function cacheNamespace(client: Client): number {
  const existing = clientIds.get(client);
  if (existing !== undefined) return existing;
  const created = nextClientId++;
  clientIds.set(client, created);
  return created;
}

/** Test seam; production entries expire quickly and remain process-local. */
export function resetTursoPriceReadCacheForTests(): void {
  completedReads.clear();
  inFlightReads.clear();
}

/**
 * Query Turso's immutable fine-price stream. IDs are deterministic local
 * cursor keys: every slot permits at most 500 inputs, well below 1,024.
 */
async function queryTursoPriceHistoryPage(
  client: Client,
  fromMs: number,
  beforeMs: number,
  options: TursoPriceHistoryPageOptions = {}
): Promise<TursoPriceHistoryRecord[]> {
  const page = validatePage(fromMs, beforeMs, options);
  if (fromMs > maxSlotMsForSyntheticId || beforeMs > maxSlotMsForSyntheticId) {
    throw new Error('Turso price history timestamp exceeds the cursor range');
  }

  const conditions = ['slot_ms >= ?', page.inclusiveBefore ? 'slot_ms <= ?' : 'slot_ms < ?'];
  const args: Array<string | number> = [fromMs, beforeMs];
  if (options.providers?.length) {
    conditions.push(`provider IN (${options.providers.map(() => '?').join(',')})`);
    args.push(...options.providers);
  }
  if (options.symbol !== undefined) {
    conditions.push('symbol = ?');
    args.push(options.symbol);
  }
  if (options.chainId !== undefined) {
    conditions.push('chain_id = ?');
    args.push(options.chainId);
  }
  if (options.successOnly) conditions.push("is_success = 1 AND price_e8 <> '0'");

  // Slot-aligned read: probes locate the page's first/last slot on the
  // covering index, then only those slots are read in full. Same rows, same
  // order and same within-slot ordinals as the former ROW_NUMBER() query,
  // without sorting the whole time window (see slotAlignedPage.ts).
  const pageRows = await loadSlotAlignedPage(client, {
    table: 'price_snapshots',
    slotColumn: 'slot_ms',
    keyColumns: PRICE_HISTORY_KEY_COLUMNS,
    selectColumns: PRICE_HISTORY_ROW_COLUMNS,
    where: conditions.join(' AND '),
    args,
    limit: page.limit,
    offset: page.offset,
    ascending: page.ascending,
    cursor: options.cursor && {
      slot: options.cursor.slotMs,
      key: [options.cursor.provider, options.cursor.symbol, options.cursor.chainId],
    },
    maxSlotRows: ROWS_PER_SLOT,
  });

  return pageRows.rows.map((row, index) => {
    const slotMs = asNonnegativeInteger(row.slot_ms, 'slot timestamp');
    const ordinal = pageRows.ordinals[index];
    if (ordinal >= ROWS_PER_SLOT || slotMs > maxSlotMsForSyntheticId) {
      throw new Error('Invalid Turso price history cursor');
    }
    return {
      id: slotMs * ROWS_PER_SLOT + ordinal + 1,
      snapshot_ts: isoTimestamp(slotMs, 'slot timestamp'),
      snapshot_hour: isoTimestamp(
        asNonnegativeInteger(row.snapshot_hour_ms, 'snapshot hour'),
        'snapshot hour'
      ),
      provider: asText(row.provider, 'provider'),
      symbol: asText(row.symbol, 'symbol'),
      chain_id: asNonnegativeInteger(row.chain_id, 'chain id'),
      price: scaledToNumber(row.price_e8, PRICE_SCALE, 'price'),
      consensus_price: nullableScaledToNumber(
        row.consensus_price_e8,
        PRICE_SCALE,
        'consensus price'
      ),
      deviation_pct: nullableScaledToNumber(row.deviation_e4, DEVIATION_SCALE, 'deviation'),
      latency_ms: asNullableInteger(row.latency_ms, 'latency'),
      data_age_seconds: asNullableInteger(row.data_age_seconds, 'data age'),
      confidence: nullableScaledToNumber(row.confidence_e4, CONFIDENCE_SCALE, 'confidence'),
      is_success: asBoolean(row.is_success, 'success flag'),
      error_message: asNullableText(row.error_message, 'error message'),
      created_at:
        row.created_at_ms === null || row.created_at_ms === undefined
          ? null
          : isoTimestamp(
              asNonnegativeInteger(row.created_at_ms, 'created timestamp'),
              'created timestamp'
            ),
    };
  });
}

export async function loadTursoPriceHistoryPage(
  client: Client,
  fromMs: number,
  beforeMs: number,
  options: TursoPriceHistoryPageOptions = {}
): Promise<TursoPriceHistoryRecord[]> {
  const key = `history:${cacheNamespace(client)}:${JSON.stringify({ fromMs, beforeMs, options })}`;
  const rows = await cachedRead(key, HISTORY_CACHE_TTL_MS, () =>
    queryTursoPriceHistoryPage(client, fromMs, beforeMs, options)
  );
  return cloneRows(rows);
}

function validateLatestOptions(options: {
  provider: string;
  symbol: string;
  chainId?: number;
  successOnly?: boolean;
}): void {
  if (
    options.provider.trim().length === 0 ||
    options.symbol.trim().length === 0 ||
    (options.chainId !== undefined &&
      (!Number.isSafeInteger(options.chainId) || options.chainId < 0))
  ) {
    throw new Error('Invalid Turso latest-price query');
  }
}

/**
 * This resilience read checks recent slot payloads within a bounded window,
 * then uses the hourly compatibility row for older or sparse feeds. Results
 * stay process-local cached; authenticated HTTP responses still run their
 * normal authorization, rate-limit, and credit-metering middleware.
 */
export async function loadTursoLatestPrice(
  client: Client,
  options: {
    provider: string;
    symbol: string;
    chainId?: number;
    successOnly?: boolean;
  }
): Promise<TursoLatestPriceRecord | null> {
  validateLatestOptions(options);
  const key = `latest:${cacheNamespace(client)}:${JSON.stringify(options)}`;
  const record = await cachedRead(key, LATEST_CACHE_TTL_MS, async () => {
    const conditions = ['provider=?', 'symbol=?'];
    const args: Array<string | number> = [options.provider, options.symbol];
    if (options.chainId !== undefined) {
      conditions.push('chain_id=?');
      args.push(options.chainId);
    }
    const payload = await readLatestPayloadInput(client, options);
    if (payload) {
      const latest = latestRecordFromPayload(payload);
      if (!options.successOnly || (latest.is_success && latest.price > 0)) return latest;

      const priorPayload = await readLatestPayloadInput(client, options, {
        beforeSlotMs: asNonnegativeInteger(payload.slot_ms, 'latest payload timestamp'),
        successfulOnly: true,
      });
      if (priorPayload) return latestRecordFromPayload(priorPayload);

      const priorRaw = await readPriorSuccessfulRawPrice(client, conditions, args);
      return priorRaw ? latestRecordFromStoredRow(priorRaw, 'fallback') : null;
    }

    // Keep the hourly compatibility row for sparse feeds and records created
    // before recent slot payloads became the preferred resilience source.
    const result = await client.execute({
      sql: `SELECT slot_ms,provider,symbol,chain_id,price_e8,confidence_e4,data_age_seconds,is_success
        FROM price_latest WHERE ${conditions.join(' AND ')}
        ORDER BY slot_ms DESC LIMIT 1`,
      args,
    });
    const raw = result.rows[0] as Record<string, unknown> | undefined;
    if (!raw) return null;
    const latest = latestRecordFromStoredRow(raw, 'latest');
    if (!options.successOnly || (latest.is_success && latest.price > 0)) return latest;
    const prior = await readPriorSuccessfulRawPrice(client, conditions, args);
    return prior ? latestRecordFromStoredRow(prior, 'fallback') : null;
  });
  return record === null ? null : { ...record };
}

async function readLatestPayloadInput(
  client: Client,
  options: { provider: string; symbol: string; chainId?: number },
  queryOptions: { beforeSlotMs?: number; successfulOnly?: boolean } = {}
): Promise<Record<string, unknown> | null> {
  const cutoffMs = Date.now() - LATEST_PAYLOAD_LOOKBACK_MS;
  const conditions = [
    'slots.slot_ms >= ?',
    "json_extract(input.value, '$.provider') = ?",
    "json_extract(input.value, '$.symbol') = ?",
  ];
  const args: Array<string | number> = [cutoffMs, options.provider, options.symbol];
  if (options.chainId !== undefined) {
    conditions.push("json_extract(input.value, '$.chainId') = ?");
    args.push(options.chainId);
  }
  if (queryOptions.beforeSlotMs !== undefined) {
    conditions.push('slots.slot_ms < ?');
    args.push(queryOptions.beforeSlotMs);
  }
  if (queryOptions.successfulOnly) {
    conditions.push("json_extract(input.value, '$.isSuccess') = 1");
    conditions.push("json_extract(input.value, '$.price') > 0");
  }
  const result = await client.execute({
    sql: `SELECT slots.slot_ms,input.value AS input_json
      FROM snapshot_slots AS slots
      JOIN json_each(
        CASE WHEN json_valid(slots.canonical_payload)
          THEN slots.canonical_payload ELSE '{"inputs":[]}' END,
        '$.inputs'
      ) AS input
      WHERE ${conditions.join(' AND ')}
      ORDER BY slots.slot_ms DESC LIMIT 1`,
    args,
  });
  const row = result.rows[0] as Record<string, unknown> | undefined;
  return row ?? null;
}

function latestRecordFromPayload(raw: Record<string, unknown>): TursoLatestPriceRecord {
  let decoded: unknown;
  try {
    decoded = JSON.parse(asText(raw.input_json, 'latest slot payload input')) as unknown;
  } catch {
    throw new Error('Invalid Turso latest slot payload input');
  }
  let input: z.infer<typeof latestPayloadInputSchema>;
  try {
    input = latestPayloadInputSchema.parse(decoded);
  } catch {
    throw new Error('Invalid Turso latest slot payload input');
  }
  return {
    snapshot_ts: isoTimestamp(
      asNonnegativeInteger(raw.slot_ms, 'latest payload timestamp'),
      'latest payload timestamp'
    ),
    provider: input.provider,
    symbol: input.symbol,
    chain_id: input.chainId,
    price: scaledDecimalToNumber(decimalToScaled(input.price, PRICE_SCALE, 'price'), PRICE_SCALE),
    confidence:
      input.confidence === null
        ? null
        : scaledDecimalToNumber(
            decimalToScaled(input.confidence, CONFIDENCE_SCALE, 'confidence'),
            CONFIDENCE_SCALE
          ),
    data_age_seconds: input.dataAgeSeconds,
    is_success: input.isSuccess,
  };
}

function latestRecordFromStoredRow(
  raw: Record<string, unknown>,
  label: 'latest' | 'fallback'
): TursoLatestPriceRecord {
  return {
    snapshot_ts: isoTimestamp(
      asNonnegativeInteger(raw.slot_ms, `${label} slot timestamp`),
      `${label} slot timestamp`
    ),
    provider: asText(raw.provider, `${label} provider`),
    symbol: asText(raw.symbol, `${label} symbol`),
    chain_id: asNonnegativeInteger(raw.chain_id, `${label} chain id`),
    price: scaledToNumber(raw.price_e8, PRICE_SCALE, `${label} price`),
    confidence: nullableScaledToNumber(raw.confidence_e4, CONFIDENCE_SCALE, `${label} confidence`),
    data_age_seconds: asNullableInteger(raw.data_age_seconds, `${label} data age`),
    is_success: asBoolean(raw.is_success, `${label} success flag`),
  };
}

async function readPriorSuccessfulRawPrice(
  client: Client,
  conditions: string[],
  args: Array<string | number>
): Promise<Record<string, unknown> | null> {
  const previous = await client.execute({
    sql: `SELECT slot_ms,provider,symbol,chain_id,price_e8,confidence_e4,data_age_seconds,is_success
      FROM price_snapshots
      WHERE ${conditions.join(' AND ')} AND is_success=1 AND price_e8<>'0'
      ORDER BY slot_ms DESC LIMIT 1`,
    args,
  });
  return (previous.rows[0] as Record<string, unknown> | undefined) ?? null;
}
