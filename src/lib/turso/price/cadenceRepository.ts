import {
  readTursoFeedRegistryPolicy,
  readTursoPriceReadCutoverMs,
  readTursoPriceWriteMode,
  type TursoFeedRegistryPolicy,
} from '@/lib/turso/price/client';
import { readTursoFeedRegistry } from '@/lib/turso/price/controlPlaneRepository';
import { ensureTursoPriceSchema } from '@/lib/turso/price/schema';

import type { Client, InValue, Transaction } from '@libsql/client';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * Collector-side mirror of the Supabase
 * `refresh_oracle_feed_cadence_baselines` RPC (migrations 0044/0072).
 *
 * The egress-restricted Supabase project cannot serve the RPC any more, so the
 * feed-cadence cron computes the same statistic directly from the Turso raw
 * stream: p90 of `price_snapshots.data_age_seconds` over the trailing window,
 * per (provider, symbol, chain_id), restricted to the trusted provider
 * allow-list, gated by a minimum sample count, and written back for every
 * active feed (NULL for feeds without enough evidence, exactly like the RPC's
 * LEFT JOIN baseline set).
 *
 * The active-feed enumeration comes from the mirrored feed registry instead of
 * `oracle_feeds.is_active` — the registry is the Turso-side authority that
 * collection already trusts, and it only ever contains active feeds.
 */
export const TRUSTED_CADENCE_PROVIDERS: readonly string[] = [
  'chainlink',
  'api3',
  'supra',
  'twap',
  'flare',
  'switchboard',
  'winklink',
];

export interface TursoFeedCadenceBaselineResult {
  /** Active feeds written this run (parity with the RPC's updated_count). */
  updated: number;
  /** Active feeds scanned this run (parity with the RPC's scanned_count). */
  scanned: number;
}

export interface TursoFeedCadenceOptions {
  /** Match the source RPC: read hot snapshots through 120h, history through 720h. */
  lookbackHours?: number;
  minSamples?: number;
  nowMs?: number;
}

const DEFAULT_LOOKBACK_HOURS = 48;
const MAX_CADENCE_LOOKBACK_HOURS = 720;
const CADENCE_HISTORY_HOT_WINDOW_HOURS = 120;
const DEFAULT_MIN_SAMPLES = 12;
// Configured application guards selected 2026-12-11, not observed provider limits:
// at most 50,000 window rows plus one overflow sentinel and a 16 MiB estimated
// response budget (UTF-8 provider/symbol bytes plus 128 estimated bytes per row).
const MAX_CADENCE_WINDOW_ROWS = 50_000;
const MAX_CADENCE_WINDOW_ESTIMATED_BYTES = 16 * 1024 * 1024;
const MAX_CADENCE_ROW_ESTIMATED_BYTES = 2 * 1024;
const CADENCE_BASELINE_PUBLISH_FENCE_KEY = 'feed-cadence-baselines';
const ACTIVE_FEED_REGISTRY_KEY = 'active-oracle-feeds';
const CADENCE_WINDOW_PAGE_ROWS = 1_000;
// `feed_registry` permits 128 provider and 256 symbol code points. Under
// UTF-8, at most four bytes per code point bounds a history symbol to 1 KiB
// before it reaches Node. Turso uses a byte-width sentinel in its projection;
// the Supabase history view applies the same safe projection width with a
// PostgREST regex and a short-ID overflow probe.
const MAX_CADENCE_PROVIDER_UTF8_BYTES = 128 * 4;
const MAX_CADENCE_SYMBOL_CODE_POINTS = 256;
const MAX_CADENCE_SYMBOL_UTF8_BYTES = MAX_CADENCE_SYMBOL_CODE_POINTS * 4;
const POSTGRES_INTEGER_MIN = -2_147_483_648;
const POSTGRES_INTEGER_MAX = 2_147_483_647;
// Configured app caps selected 2026-12-11 (not measurements): the registry's
// 10,000-feed maximum plus the existing 4 MiB bounded-batch convention from
// controlPlaneRepository (recorded 2026-12-09).
const MAX_CADENCE_BASELINE_ROWS = 10_000;
const MAX_CADENCE_PUBLICATION_BYTES = 4 * 1024 * 1024;
const UTF8_ENCODER = new TextEncoder();

export function readTursoFeedCadenceLookbackHours(
  value: string | undefined = process.env.TURSO_FEED_CADENCE_LOOKBACK_HOURS
): number {
  if (value === undefined || value === '') return DEFAULT_LOOKBACK_HOURS;
  if (!/^\d+$/.test(value)) {
    throw new Error('TURSO_FEED_CADENCE_LOOKBACK_HOURS must be an integer between 1 and 720');
  }
  const hours = Number(value);
  if (!Number.isSafeInteger(hours) || hours < 1 || hours > MAX_CADENCE_LOOKBACK_HOURS) {
    throw new Error('TURSO_FEED_CADENCE_LOOKBACK_HOURS must be an integer between 1 and 720');
  }
  return hours;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const source = value === undefined || value === null ? fallback : value;
  if (!Number.isFinite(source)) throw new Error('Invalid feed-cadence parameter');
  return Math.max(min, Math.min(max, Math.round(source)));
}

function readLookbackHours(value: number | undefined): number {
  const hours = value ?? DEFAULT_LOOKBACK_HOURS;
  if (!Number.isSafeInteger(hours) || hours < 1 || hours > MAX_CADENCE_LOOKBACK_HOURS) {
    throw new Error('lookbackHours must be an integer between 1 and 720');
  }
  return hours;
}

/**
 * PG `percentile_cont(0.9) WITHIN GROUP (ORDER BY ...)` — continuous
 * interpolation between adjacent order statistics.
 */
function percentileCont(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) throw new Error('percentileCont of empty sample set');
  if (sorted.length === 1) return sorted[0];
  const index = p * (sorted.length - 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) return sorted[lower];
  const fraction = index - lower;
  return sorted[lower] + fraction * (sorted[upper] - sorted[lower]);
}

/** Match PostgreSQL round(float8)::integer ties-to-even, including negatives. */
export function roundPostgresFloat8ToInteger(value: number): number {
  if (!Number.isFinite(value)) throw new Error('Invalid feed-cadence percentile');
  const lower = Math.floor(value);
  const fraction = value - lower;
  let rounded: number;
  if (fraction < 0.5) rounded = lower;
  else if (fraction > 0.5) rounded = lower + 1;
  else rounded = lower % 2 === 0 ? lower : lower + 1;

  if (!Number.isSafeInteger(rounded) || rounded < -2_147_483_648 || rounded > 2_147_483_647) {
    throw new Error('Feed-cadence percentile is outside the PostgreSQL integer range');
  }
  return rounded === 0 ? 0 : rounded;
}

interface WindowAggregate {
  sampleCount: number;
  ages: number[];
}

interface WindowCursor {
  slotMs: number;
  provider: string;
  symbol: string;
  chainId: number;
}

interface CadenceWindowState {
  aggregates: Map<string, WindowAggregate>;
  rowsRead: number;
  estimatedBytesRead: number;
}

function createCadenceWindowState(): CadenceWindowState {
  return { aggregates: new Map(), rowsRead: 0, estimatedBytesRead: 0 };
}

function cadenceValueBytes(value: InValue): number {
  return typeof value === 'string' ? UTF8_ENCODER.encode(value).byteLength + 8 : 8;
}

function readPostgresInteger(value: unknown): number {
  const integer =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^-?(?:0|[1-9]\d*)$/.test(value)
        ? Number(value)
        : Number.NaN;
  if (
    !Number.isFinite(integer) ||
    !Number.isInteger(integer) ||
    integer < POSTGRES_INTEGER_MIN ||
    integer > POSTGRES_INTEGER_MAX
  ) {
    throw new Error('Invalid Turso cadence snapshot age; expected a PostgreSQL integer');
  }
  return integer;
}

function exceedsCodePointLimit(value: string, limit: number): boolean {
  let codePoints = 0;
  for (const _codePoint of value) {
    codePoints += 1;
    if (codePoints > limit) return true;
  }
  return false;
}

/**
 * Keyset-scan the composite snapshot primary key through the captured cutoff.
 * Reading every row before filtering keeps the 50,000-row guard on rows read
 * and examined, while the page and estimated-byte caps bound response memory.
 */
function addCadenceWindowRow(
  state: CadenceWindowState,
  row: {
    slotMs: number;
    provider: unknown;
    symbol: unknown;
    chainId: unknown;
    dataAgeSeconds: unknown;
  },
  sinceMs: number,
  throughMs: number,
  throughInclusive: boolean
): { slotMs: number; provider: string; symbol: string; chainId: number } {
  state.rowsRead += 1;
  if (state.rowsRead > MAX_CADENCE_WINDOW_ROWS) {
    throw new Error('Turso cadence window exceeds the 50000-row limit');
  }

  const { slotMs } = row;
  const chainId = Number(row.chainId);
  if (
    !Number.isSafeInteger(slotMs) ||
    slotMs < sinceMs ||
    (throughInclusive ? slotMs > throughMs : slotMs >= throughMs) ||
    typeof row.provider !== 'string' ||
    row.provider.length === 0 ||
    typeof row.symbol !== 'string' ||
    row.symbol.length === 0 ||
    !Number.isSafeInteger(chainId) ||
    chainId < 0 ||
    chainId > POSTGRES_INTEGER_MAX
  ) {
    throw new Error('Invalid Turso cadence snapshot row');
  }

  const providerBytes = UTF8_ENCODER.encode(row.provider).byteLength;
  if (exceedsCodePointLimit(row.symbol, MAX_CADENCE_SYMBOL_CODE_POINTS)) {
    throw new Error('Turso cadence snapshot symbol exceeds the configured 256-code-point limit');
  }
  const symbolBytes = UTF8_ENCODER.encode(row.symbol).byteLength;
  if (
    providerBytes > MAX_CADENCE_PROVIDER_UTF8_BYTES ||
    symbolBytes > MAX_CADENCE_SYMBOL_UTF8_BYTES
  ) {
    throw new Error('Turso cadence snapshot provider/symbol exceeds the configured byte limit');
  }

  const age = row.dataAgeSeconds === null ? null : readPostgresInteger(row.dataAgeSeconds);
  const rowBytes = providerBytes + symbolBytes + 128;
  if (rowBytes > MAX_CADENCE_ROW_ESTIMATED_BYTES) {
    throw new Error('Turso cadence snapshot row exceeds the estimated 2 KiB limit');
  }
  state.estimatedBytesRead += rowBytes;
  if (state.estimatedBytesRead > MAX_CADENCE_WINDOW_ESTIMATED_BYTES) {
    throw new Error('Turso cadence window exceeds the estimated 16 MiB read limit');
  }

  if (age !== null && TRUSTED_CADENCE_PROVIDERS.includes(row.provider) && age >= 0) {
    const key = JSON.stringify([row.provider, row.symbol, chainId]);
    let aggregate = state.aggregates.get(key);
    if (!aggregate) {
      aggregate = { sampleCount: 0, ages: [] };
      state.aggregates.set(key, aggregate);
    }
    aggregate.sampleCount += 1;
    aggregate.ages.push(age);
  }

  return { slotMs, provider: row.provider, symbol: row.symbol, chainId };
}

async function collectWindowAggregates(
  client: Client,
  sinceMs: number,
  throughMs: number,
  state: CadenceWindowState,
  throughInclusive = true
): Promise<void> {
  let cursor: WindowCursor | null = null;

  while (true) {
    // One extra row is the overflow sentinel. It is never aggregated or written.
    const pageLimit = Math.min(
      CADENCE_WINDOW_PAGE_ROWS,
      MAX_CADENCE_WINDOW_ROWS + 1 - state.rowsRead
    );
    const result = await client.execute({
      sql: `SELECT slot_ms,
          CASE WHEN length(CAST(provider AS BLOB)) <= ${MAX_CADENCE_PROVIDER_UTF8_BYTES}
            THEN provider ELSE NULL END AS provider,
          CASE WHEN length(CAST(symbol AS BLOB)) <= ${MAX_CADENCE_SYMBOL_UTF8_BYTES}
            THEN symbol ELSE NULL END AS symbol,
          CASE WHEN length(CAST(provider AS BLOB)) > ${MAX_CADENCE_PROVIDER_UTF8_BYTES}
                 OR length(CAST(symbol AS BLOB)) > ${MAX_CADENCE_SYMBOL_UTF8_BYTES}
            THEN 1 ELSE 0 END AS identity_text_overflow,
          chain_id, data_age_seconds
        FROM price_snapshots
        WHERE slot_ms >= ? AND slot_ms ${throughInclusive ? '<=' : '<'} ?
          ${cursor ? 'AND (slot_ms, provider, symbol, chain_id) > (?, ?, ?, ?)' : ''}
        ORDER BY slot_ms ASC, provider ASC, symbol ASC, chain_id ASC
        LIMIT ?`,
      args: cursor
        ? [
            sinceMs,
            throughMs,
            cursor.slotMs,
            cursor.provider,
            cursor.symbol,
            cursor.chainId,
            pageLimit,
          ]
        : [sinceMs, throughMs, pageLimit],
    });
    if (result.rows.length > pageLimit) {
      throw new Error('Turso cadence query exceeded its requested page size');
    }

    for (const row of result.rows) {
      const record = row as unknown as {
        slot_ms: number | string;
        provider: string | null;
        symbol: string | null;
        identity_text_overflow: number | string;
        chain_id: number | string;
        data_age_seconds: number | string | null;
      };
      const identityTextOverflow = Number(record.identity_text_overflow);
      if (identityTextOverflow === 1) {
        throw new Error('Turso cadence snapshot provider/symbol exceeds the configured byte limit');
      }
      if (identityTextOverflow !== 0) {
        throw new Error('Invalid Turso cadence snapshot identity-width sentinel');
      }
      cursor = addCadenceWindowRow(
        state,
        {
          slotMs: Number(record.slot_ms),
          provider: record.provider,
          symbol: record.symbol,
          chainId: record.chain_id,
          dataAgeSeconds: record.data_age_seconds,
        },
        sinceMs,
        throughMs,
        throughInclusive
      );
    }

    if (result.rows.length < pageLimit) break;
  }
}

// Keep 250 safe-integer IDs per `.in()` request; the actual postgrest-js URL
// builder test verifies the complete filtered URL stays below 8 KiB. Each
// non-empty page uses one short key read, one ID-scoped width sentinel, and one
// ID-scoped full-row read; 50,000 rows therefore require at most 601 requests.
const CADENCE_HISTORY_PAGE_ROWS = 250;
// PostgreSQL ARE supports a maximum repetition count of 255, so express the
// 256-code-point cap as 0..255 plus an optional final code point. `(?s)` makes
// the dot include newlines. Every UTF-8 code point is at most four bytes.
export const CADENCE_HISTORY_SYMBOL_SOURCE_FILTER = '(?s)\\A(?:.{0,255}.{0,1})\\Z';

/** Quote a static PostgREST filter literal, including reserved characters. */
export function quotePostgrestFilterLiteral(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

const POSTGRES_TIMESTAMPTZ_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|([+-])(\d{2})(?::?(\d{2}))?)$/;

/** Parse an ISO timestamptz without dropping PostgreSQL's microsecond precision. */
function parsePostgresTimestamptzMicroseconds(value: unknown): bigint | undefined {
  if (typeof value !== 'string') return undefined;
  const match = POSTGRES_TIMESTAMPTZ_PATTERN.exec(value);
  if (!match) return undefined;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = (match[7] ?? '').padEnd(6, '0');
  const zone = match[8];
  const offsetSign = match[9] === '+' ? 1 : match[9] === '-' ? -1 : 0;
  const offsetHours = Number(match[10] ?? 0);
  const offsetMinutes = Number(match[11] ?? 0);

  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHours > 23 ||
    offsetMinutes > 59 ||
    (zone !== 'Z' && !match[9])
  ) {
    return undefined;
  }

  const millisecond = Number(fraction.slice(0, 3));
  const withinMillisecondMicroseconds = Number(fraction.slice(3));
  const localDate = new Date(0);
  localDate.setUTCFullYear(year, month - 1, day);
  localDate.setUTCHours(hour, minute, second, millisecond);
  if (
    localDate.getUTCFullYear() !== year ||
    localDate.getUTCMonth() !== month - 1 ||
    localDate.getUTCDate() !== day ||
    localDate.getUTCHours() !== hour ||
    localDate.getUTCMinutes() !== minute ||
    localDate.getUTCSeconds() !== second ||
    localDate.getUTCMilliseconds() !== millisecond
  ) {
    return undefined;
  }

  const offsetMillis = offsetSign * (offsetHours * 60 + offsetMinutes) * 60_000;
  const epochMilliseconds = localDate.getTime() - offsetMillis;
  if (!Number.isSafeInteger(epochMilliseconds)) return undefined;
  return BigInt(epochMilliseconds) * 1_000n + BigInt(withinMillisecondMicroseconds);
}

function floorMicrosecondsToMilliseconds(value: bigint): number {
  const wholeMilliseconds = value / 1_000n;
  const floored = value % 1_000n < 0n ? wholeMilliseconds - 1n : wholeMilliseconds;
  return Number(floored);
}

const CADENCE_HISTORY_COLUMNS = [
  'id',
  'snapshot_ts',
  'provider',
  'symbol',
  'chain_id',
  'data_age_seconds',
] as const;

async function collectSupabaseHistoryAggregates(
  client: SupabaseClient,
  sinceMs: number,
  beforeMs: number,
  state: CadenceWindowState
): Promise<void> {
  let cursor: { snapshotTime: string; id: number } | undefined;
  let previous: { snapshotMicros: bigint; id: number } | undefined;
  const sinceMicros = BigInt(sinceMs) * 1_000n;
  const beforeMicros = BigInt(beforeMs) * 1_000n;
  const providers = [...TRUSTED_CADENCE_PROVIDERS];
  const from = new Date(sinceMs).toISOString();
  const before = new Date(beforeMs).toISOString();
  const fromDay = from.slice(0, 10);
  const throughDay = before.slice(0, 10);
  const quotedSymbolFilter = quotePostgrestFilterLiteral(CADENCE_HISTORY_SYMBOL_SOURCE_FILTER);

  while (true) {
    const pageLimit = Math.min(
      CADENCE_HISTORY_PAGE_ROWS,
      MAX_CADENCE_WINDOW_ROWS + 1 - state.rowsRead
    );
    let keyQuery = client
      .from('price_snapshot_history')
      .select('id,snapshot_ts')
      .gte('snapshot_ts', from)
      .lt('snapshot_ts', before)
      .gte('archive_day', fromDay)
      .lte('archive_day', throughDay)
      .in('provider', providers)
      .order('snapshot_ts', { ascending: true })
      .order('id', { ascending: true })
      .limit(pageLimit);
    if (cursor) {
      keyQuery = keyQuery.or(
        `snapshot_ts.gt.${cursor.snapshotTime},and(snapshot_ts.eq.${cursor.snapshotTime},id.gt.${cursor.id})`
      );
    }
    const { data: keyRows, error: keyError } = await keyQuery.abortSignal(
      AbortSignal.timeout(30_000)
    );
    if (keyError) throw new Error(`Cadence price history key read failed: ${keyError.message}`);
    if (!Array.isArray(keyRows) || keyRows.length > pageLimit) {
      throw new Error('Cadence price history returned an invalid bounded key page');
    }
    if (keyRows.length === 0) break;
    if (state.rowsRead + keyRows.length > MAX_CADENCE_WINDOW_ROWS) {
      throw new Error('Cadence price history exceeds the 50000-row limit');
    }

    const pageKeys: Array<{
      id: number;
      snapshotTime: string;
      snapshotMicros: bigint;
      snapshotMs: number;
    }> = [];
    let pagePrevious = previous;
    for (const value of keyRows) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('Cadence price history returned an invalid key row');
      }
      const row = value as Record<string, unknown>;
      const id = Number(row.id);
      const snapshotTime = row.snapshot_ts;
      const snapshotMicros = parsePostgresTimestamptzMicroseconds(snapshotTime);
      if (
        !Number.isSafeInteger(id) ||
        id < 1 ||
        snapshotMicros === undefined ||
        snapshotMicros < sinceMicros ||
        snapshotMicros >= beforeMicros
      ) {
        throw new Error('Cadence price history returned an invalid key row');
      }
      if (
        pagePrevious &&
        (snapshotMicros < pagePrevious.snapshotMicros ||
          (snapshotMicros === pagePrevious.snapshotMicros && id <= pagePrevious.id))
      ) {
        throw new Error('Cadence price history returned an out-of-order keyset page');
      }
      const key = {
        id,
        snapshotTime: snapshotTime as string,
        snapshotMicros,
        snapshotMs: floorMicrosecondsToMilliseconds(snapshotMicros),
      };
      pageKeys.push(key);
      pagePrevious = key;
    }

    const ids = pageKeys.map((key) => key.id);
    const { data: overflowRows, error: overflowError } = await client
      .from('price_snapshot_history')
      .select('id')
      .gte('snapshot_ts', from)
      .lt('snapshot_ts', before)
      .gte('archive_day', fromDay)
      .lte('archive_day', throughDay)
      .in('provider', providers)
      .in('id', ids)
      .not('symbol', 'match', quotedSymbolFilter)
      .limit(1)
      .abortSignal(AbortSignal.timeout(30_000));
    if (overflowError) {
      throw new Error(`Cadence price history width check failed: ${overflowError.message}`);
    }
    if (!Array.isArray(overflowRows) || overflowRows.length > 1) {
      throw new Error('Cadence price history width check returned an invalid bounded response');
    }
    if (overflowRows.length > 0) {
      throw new Error(
        `Cadence price history contains a symbol exceeding the ${MAX_CADENCE_SYMBOL_CODE_POINTS}-code-point / ${MAX_CADENCE_SYMBOL_UTF8_BYTES}-byte source width limit`
      );
    }

    const { data: pageRows, error: pageError } = await client
      .from('price_snapshot_history')
      .select(CADENCE_HISTORY_COLUMNS.join(','))
      .gte('snapshot_ts', from)
      .lt('snapshot_ts', before)
      .gte('archive_day', fromDay)
      .lte('archive_day', throughDay)
      .in('provider', providers)
      .in('id', ids)
      .filter('symbol', 'match', quotedSymbolFilter)
      .order('snapshot_ts', { ascending: true })
      .order('id', { ascending: true })
      .limit(pageLimit)
      .abortSignal(AbortSignal.timeout(30_000));
    if (pageError) throw new Error(`Cadence price history read failed: ${pageError.message}`);
    if (!Array.isArray(pageRows) || pageRows.length !== pageKeys.length) {
      throw new Error('Cadence price history ID/content page mismatch');
    }

    const pageIds = new Set(ids);
    const rowsById = new Map<number, Record<string, unknown>>();
    for (const value of pageRows) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('Cadence price history returned an invalid row');
      }
      const row = value as Record<string, unknown>;
      const id = Number(row.id);
      if (!Number.isSafeInteger(id) || !pageIds.has(id) || rowsById.has(id)) {
        throw new Error('Cadence price history ID/content page mismatch');
      }
      rowsById.set(id, row);
    }
    if (rowsById.size !== pageKeys.length) {
      throw new Error('Cadence price history ID/content page mismatch');
    }

    for (const key of pageKeys) {
      const row = rowsById.get(key.id);
      if (!row || row.snapshot_ts !== key.snapshotTime) {
        throw new Error('Cadence price history ID/content page mismatch');
      }
      addCadenceWindowRow(
        state,
        {
          slotMs: key.snapshotMs,
          provider: row.provider,
          symbol: row.symbol,
          chainId: row.chain_id,
          dataAgeSeconds: row.data_age_seconds,
        },
        sinceMs,
        beforeMs,
        false
      );
      previous = key;
      cursor = { snapshotTime: key.snapshotTime, id: key.id };
    }

    if (pageKeys.length < pageLimit) break;
  }
}

async function collectCadenceWindowAggregates(
  client: Client,
  sinceMs: number,
  throughMs: number,
  lookbackHours: number,
  historyClient?: SupabaseClient
): Promise<Map<string, WindowAggregate>> {
  const state = createCadenceWindowState();
  if (lookbackHours <= CADENCE_HISTORY_HOT_WINDOW_HOURS) {
    await collectWindowAggregates(client, sinceMs, throughMs, state);
    return state.aggregates;
  }

  const writeMode = readTursoPriceWriteMode();
  if (writeMode !== 'primary') {
    if (!historyClient) {
      throw new Error('A service-role Supabase client is required for cadence history');
    }
    // Match the source RPC's >120h route: query the lossless history view,
    // whose SQL bounds the timestamp/date range and expands only requested days.
    await collectSupabaseHistoryAggregates(historyClient, sinceMs, throughMs, state);
    return state.aggregates;
  }

  if (sinceMs < throughMs) {
    const cutoverMs = readTursoPriceReadCutoverMs();
    if (cutoverMs > throughMs) {
      throw new Error('TURSO_PRICE_READ_CUTOVER_AT is in the future');
    }
    const supabaseEndMs = Math.min(throughMs, cutoverMs);
    const tursoStartMs = Math.max(sinceMs, cutoverMs);
    if (sinceMs < supabaseEndMs) {
      if (!historyClient) {
        throw new Error(
          'A service-role Supabase client is required for pre-cutover cadence history'
        );
      }
      await collectSupabaseHistoryAggregates(historyClient, sinceMs, supabaseEndMs, state);
    }
    if (tursoStartMs <= throughMs) {
      await collectWindowAggregates(client, tursoStartMs, throughMs, state);
    }
  }
  return state.aggregates;
}

/**
 * Recompute cadence baselines for every active feed from the Turso raw stream
 * and persist them to `feed_cadence_baselines`. Rows for feeds that have left
 * the active registry are removed by the full-refresh sweep, keeping the table
 * aligned with the registry rather than accumulating orphans.
 *
 * This cadence-refresh freshness gate is intentionally hard: unlike the
 * resolver's over-age warning, a missing, stale, or future registry must not
 * write baselines for feeds the control plane may have deactivated.
 */
export async function refreshTursoFeedCadenceBaselines(
  client: Client,
  options: TursoFeedCadenceOptions = {},
  policy: TursoFeedRegistryPolicy = readTursoFeedRegistryPolicy(),
  historyClient?: SupabaseClient
): Promise<TursoFeedCadenceBaselineResult> {
  const lookbackHours = readLookbackHours(options.lookbackHours);
  await ensureTursoPriceSchema(client);

  const nowMs = options.nowMs ?? Date.now();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    throw new Error('Invalid feed-cadence timestamp');
  }
  const publicationGeneration = await reserveCadenceBaselinePublication(client);
  const minSamples = clampInt(options.minSamples, DEFAULT_MIN_SAMPLES, 1, 10_000);

  const registry = await readTursoFeedRegistry(client);
  if (!registry) {
    throw new Error('Turso feed registry missing; cannot enumerate active feeds');
  }
  const registryAgeMs = nowMs - registry.publishedAtMs;
  if (registryAgeMs < 0) {
    throw new Error(
      `Turso feed registry mirror has a future publication timestamp (ageMs=${registryAgeMs})`
    );
  }
  if (registryAgeMs > policy.maxAgeMs) {
    throw new Error(
      `Turso feed registry mirror is stale (ageMs=${registryAgeMs}, maxAgeMs=${policy.maxAgeMs})`
    );
  }

  const trusted = new Set(TRUSTED_CADENCE_PROVIDERS);
  const sinceMs = nowMs - lookbackHours * 3_600_000;
  const aggregates = await collectCadenceWindowAggregates(
    client,
    sinceMs,
    nowMs,
    lookbackHours,
    historyClient
  );

  if (registry.feeds.length > MAX_CADENCE_BASELINE_ROWS) {
    throw new Error('Turso feed registry exceeds the 10000-row cadence publication limit');
  }

  const statements: { sql: string; args: InValue[] }[] = [];
  let publicationBytes = 0;
  const addStatement = (statement: { sql: string; args: InValue[] }) => {
    publicationBytes +=
      UTF8_ENCODER.encode(statement.sql).byteLength +
      statement.args.reduce<number>((sum, value) => sum + cadenceValueBytes(value), 0);
    if (publicationBytes > MAX_CADENCE_PUBLICATION_BYTES) {
      throw new Error('Turso cadence publication exceeds the 4 MiB payload limit');
    }
    statements.push(statement);
  };

  for (const feed of registry.feeds) {
    const key = JSON.stringify([feed.provider, feed.symbol, feed.chain_id]);
    const aggregate = aggregates.get(key);
    let p90Seconds: number | null = null;
    if (trusted.has(feed.provider) && aggregate && aggregate.sampleCount >= minSamples) {
      aggregate.ages.sort((a, b) => a - b);
      p90Seconds = roundPostgresFloat8ToInteger(percentileCont(aggregate.ages, 0.9));
    }
    addStatement({
      sql: `INSERT INTO feed_cadence_baselines(provider,symbol,chain_id,p90_seconds,updated_at_ms)
        SELECT ?,?,?,?,?
        WHERE EXISTS (
          SELECT 1 FROM feed_registry_publish_fences
          WHERE registry_key=? AND generation=?
        )
        AND EXISTS (
          SELECT 1 FROM feed_registry_state
          WHERE registry_key=? AND version_hash=? AND published_at_ms=?
        )
        ON CONFLICT(provider,symbol,chain_id) DO UPDATE SET
          p90_seconds=excluded.p90_seconds,
          updated_at_ms=excluded.updated_at_ms
        WHERE excluded.updated_at_ms>=feed_cadence_baselines.updated_at_ms`,
      args: [
        feed.provider,
        feed.symbol,
        feed.chain_id,
        p90Seconds,
        nowMs,
        CADENCE_BASELINE_PUBLISH_FENCE_KEY,
        publicationGeneration,
        ACTIVE_FEED_REGISTRY_KEY,
        registry.versionHash,
        registry.publishedAtMs,
      ],
    });
  }
  addStatement({
    sql: `DELETE FROM feed_cadence_baselines AS baseline
      WHERE NOT EXISTS (
        SELECT 1 FROM feed_registry AS active
        WHERE active.is_active=1
          AND active.provider=baseline.provider
          AND active.symbol=baseline.symbol
          AND active.chain_id=baseline.chain_id
      )
      AND EXISTS (
        SELECT 1 FROM feed_registry_publish_fences
        WHERE registry_key=? AND generation=?
      )
      AND EXISTS (
        SELECT 1 FROM feed_registry_state
        WHERE registry_key=? AND version_hash=? AND published_at_ms=?
      )`,
    args: [
      CADENCE_BASELINE_PUBLISH_FENCE_KEY,
      publicationGeneration,
      ACTIVE_FEED_REGISTRY_KEY,
      registry.versionHash,
      registry.publishedAtMs,
    ],
  });
  addStatement({
    sql: `SELECT fence.generation, state.version_hash, state.published_at_ms
      FROM feed_registry_publish_fences AS fence
      JOIN feed_registry_state AS state ON state.registry_key=?
      WHERE fence.registry_key=?`,
    args: [ACTIVE_FEED_REGISTRY_KEY, CADENCE_BASELINE_PUBLISH_FENCE_KEY],
  });

  // One bounded libSQL batch is one transaction: all new baselines and the
  // orphan sweep publish together, and a failed statement retains the old set.
  const results = await client.batch(statements, 'write');
  const publishState = results.at(-1)?.rows[0] as Record<string, unknown> | undefined;
  if (
    !publishState ||
    Number(publishState.generation) !== publicationGeneration ||
    String(publishState.version_hash) !== registry.versionHash ||
    Number(publishState.published_at_ms) !== registry.publishedAtMs
  ) {
    throw new Error('Turso cadence baseline publication was superseded');
  }

  return { updated: registry.feeds.length, scanned: registry.feeds.length };
}

/** Reserve before reading the registry so later callers fence slow prior work across processes. */
async function reserveCadenceBaselinePublication(client: Client): Promise<number> {
  let transaction: Transaction | undefined;
  try {
    transaction = await client.transaction('write');
    await transaction.execute({
      sql: `INSERT INTO feed_registry_publish_fences(registry_key,generation) VALUES(?,1)
        ON CONFLICT(registry_key) DO UPDATE SET
          generation=feed_registry_publish_fences.generation+1`,
      args: [CADENCE_BASELINE_PUBLISH_FENCE_KEY],
    });
    const result = await transaction.execute({
      sql: 'SELECT generation FROM feed_registry_publish_fences WHERE registry_key=?',
      args: [CADENCE_BASELINE_PUBLISH_FENCE_KEY],
    });
    const generation = Number(result.rows[0]?.generation);
    if (!Number.isSafeInteger(generation) || generation < 1) {
      throw new Error('Invalid cadence baseline publication generation');
    }
    await transaction.commit();
    return generation;
  } catch (error) {
    try {
      await transaction?.rollback();
    } catch {
      // Preserve the original transaction error.
    }
    throw error;
  }
}

export interface TursoFeedCadenceBaselineRow {
  provider: string;
  symbol: string;
  chain_id: number;
  p90_seconds: number | null;
  updated_at_ms: number;
}

/** Phase-B read helper: baselines for one symbol, most lenient per provider. */
export async function readTursoFeedCadenceBaselines(
  client: Client,
  symbol: string
): Promise<Map<string, number | null>> {
  const result = await client.execute({
    sql: `SELECT provider, p90_seconds
      FROM feed_cadence_baselines
      WHERE symbol = ?`,
    args: [symbol],
  });
  const map = new Map<string, number | null>();
  for (const row of result.rows) {
    const record = row as unknown as { provider: string; p90_seconds: number | string | null };
    const value = record.p90_seconds === null ? null : Number(record.p90_seconds);
    const existing = map.get(record.provider);
    if (existing == null || (value != null && value > existing)) {
      map.set(record.provider, value);
    }
  }
  return map;
}
