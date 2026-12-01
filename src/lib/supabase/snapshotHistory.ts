import { z } from 'zod';

import { getTursoOpsClient } from '@/lib/turso/ops/client';
import {
  loadTursoHourlyHistoryPage,
  readTursoHourlyHistoryReadCutoverMs,
  readTursoPriceProjectionMode,
  type TursoHourlyHistoryField,
} from '@/lib/turso/ops/hourlyPriceProjectionRepository';
import { ensureTursoOpsSchema } from '@/lib/turso/ops/schema';
import {
  getTursoPriceClient,
  readTursoPriceReadCutoverMs,
  readTursoPriceWriteMode,
} from '@/lib/turso/price/client';
import { loadTursoPriceHistoryPage } from '@/lib/turso/price/historyRepository';

import type { SupabaseClient } from '@supabase/supabase-js';

const timestamp = z.string().refine((value) => Number.isFinite(Date.parse(value)));
const fields = {
  id: z.number().int().positive().safe(),
  snapshot_ts: timestamp,
  snapshot_hour: timestamp,
  provider: z.string().min(1),
  symbol: z.string().min(1),
  chain_id: z.number().int().nonnegative(),
  price: z.number().finite(),
  consensus_price: z.number().finite().nullable(),
  deviation_pct: z.number().finite().nullable(),
  latency_ms: z.number().finite().nullable(),
  data_age_seconds: z.number().int().nullable(),
  confidence: z.number().finite().nullable(),
  is_success: z.boolean(),
  error_message: z.string().nullable(),
  created_at: timestamp.nullable(),
};
type Column = keyof typeof fields;
type Snapshot = z.infer<z.ZodObject<typeof fields>>;

interface PageOptions {
  providers?: string[];
  symbol?: string;
  chainId?: number;
  successOnly?: boolean;
  ascending?: boolean;
  limit?: number;
  offset?: number;
  inclusiveBefore?: boolean;
  /**
   * Keyset cursor (exclusive) in page order. Only valid when the whole
   * window is served by Turso; the Supabase RPC keeps offset paging.
   */
  cursor?: SnapshotHistoryCursor;
}

interface SnapshotHistoryCursor {
  // price
  slotMs?: number;
  // hourly
  snapshotHour?: string;
  // both: synthetic (price) or row id (hourly) of the last row of the previous page
  id: number;
  provider: string;
  symbol: string;
  chainId: number;
}

interface ValidatedPage {
  start: number;
  end: number;
  limit: number;
  offset: number;
  time: 'snapshot_ts' | 'snapshot_hour';
  selected: Column[];
}

function validatePage<C extends Column>(
  kind: 'price' | 'hourly',
  from: string,
  before: string,
  columns: readonly C[],
  options: PageOptions
): ValidatedPage {
  const start = Date.parse(from);
  const end = Date.parse(before);
  const limit = options.limit ?? 1000;
  const offset = options.offset ?? 0;
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 10001 ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    columns.length === 0 ||
    columns.some((column) => !Object.hasOwn(fields, column))
  ) {
    throw new Error('Invalid snapshot history page');
  }
  const time = kind === 'price' ? 'snapshot_ts' : 'snapshot_hour';
  const selected: Column[] = [
    ...new Set<Column>([
      ...columns,
      'id',
      time,
      'provider',
      'symbol',
      'chain_id',
      ...(options.successOnly ? (['price', 'is_success'] as const) : []),
    ]),
  ];
  return { start, end, limit, offset, time, selected };
}

async function loadSupabaseRows(
  client: SupabaseClient,
  kind: 'price' | 'hourly',
  from: string,
  before: string,
  selected: readonly Column[],
  options: PageOptions
): Promise<Snapshot[]> {
  const { data, error } = await client
    .rpc('get_snapshot_history_page', {
      p_kind: kind,
      p_from: from,
      p_before: before,
      p_columns: selected,
      p_providers: options.providers ?? null,
      p_symbol: options.symbol ?? null,
      p_chain_id: options.chainId ?? null,
      p_success_only: options.successOnly ?? false,
      p_ascending: options.ascending ?? false,
      p_limit: options.limit ?? 1000,
      p_offset: options.offset ?? 0,
      p_inclusive_before: options.inclusiveBefore ?? false,
    })
    .abortSignal(AbortSignal.timeout(30_000));
  if (error) throw new Error(`Snapshot history read failed: ${error.message}`);
  return z
    .array(z.object(Object.fromEntries(selected.map((column) => [column, fields[column]]))))
    .parse(data) as Snapshot[];
}

async function loadTursoRows(
  fromMs: number,
  beforeMs: number,
  options: PageOptions
): Promise<Snapshot[]> {
  const cursor = options.cursor;
  const { cursor: _cursor, ...pageOptions } = options;
  if (cursor !== undefined && cursor.slotMs === undefined) {
    throw new Error('Invalid snapshot history page');
  }
  return (await loadTursoPriceHistoryPage(
    getTursoPriceClient(),
    fromMs,
    beforeMs,
    cursor === undefined
      ? pageOptions
      : {
          ...pageOptions,
          offset: 0,
          cursor: {
            slotMs: cursor.slotMs ?? 0,
            provider: cursor.provider,
            symbol: cursor.symbol,
            chainId: cursor.chainId,
          },
        }
  )) as unknown as Snapshot[];
}

async function loadTursoHourlyRows(
  fromMs: number,
  beforeMs: number,
  selected: readonly Column[],
  options: PageOptions
): Promise<Snapshot[]> {
  const client = getTursoOpsClient();
  await ensureTursoOpsSchema(client);
  const cursor = options.cursor;
  const { cursor: _cursor, ...pageOptions } = options;
  if (cursor !== undefined && cursor.snapshotHour === undefined) {
    throw new Error('Invalid snapshot history page');
  }
  return (await loadTursoHourlyHistoryPage(
    client,
    fromMs,
    beforeMs,
    selected as readonly TursoHourlyHistoryField[],
    cursor === undefined
      ? pageOptions
      : {
          ...pageOptions,
          offset: 0,
          cursor: { snapshotHour: cursor.snapshotHour ?? '', id: cursor.id },
        }
  )) as unknown as Snapshot[];
}

function cursorFromRow(kind: 'price' | 'hourly', row: Snapshot): SnapshotHistoryCursor {
  return kind === 'price'
    ? {
        slotMs: Date.parse(row.snapshot_ts),
        id: row.id,
        provider: row.provider,
        symbol: row.symbol,
        chainId: row.chain_id,
      }
    : {
        snapshotHour: row.snapshot_hour,
        id: row.id,
        provider: row.provider,
        symbol: row.symbol,
        chainId: row.chain_id,
      };
}

/**
 * True when every row of [from, before] on this kind is served by Turso, so
 * a range can be paged by keyset cursor instead of OFFSET.
 */
function rangeIsTursoOnly(kind: 'price' | 'hourly', startMs: number): boolean {
  if (kind === 'hourly') {
    const cutoverMs = readTursoHourlyHistoryReadCutoverMs();
    return (
      readTursoPriceProjectionMode() === 'turso' && cutoverMs !== undefined && startMs >= cutoverMs
    );
  }
  if (readTursoPriceWriteMode() !== 'primary') return false;
  const cutoverMs = readTursoPriceReadCutoverMs();
  return cutoverMs !== undefined && startMs >= cutoverMs;
}

type FetchRows = (offset: number, limit: number) => Promise<Snapshot[]>;

/**
 * A cutover can split one history request into two time-ordered sources. Read
 * in bounded chunks so an offset remains stable without a cross-database count.
 */
async function pageAcrossSources(
  sources: FetchRows[],
  offset: number,
  limit: number
): Promise<Snapshot[]> {
  const result: Snapshot[] = [];
  let remainingOffset = offset;
  for (const source of sources) {
    let sourceOffset = 0;
    while (result.length < limit) {
      const chunkSize = Math.min(10_001, Math.max(limit - result.length, 1));
      const chunk = await source(sourceOffset, chunkSize);
      if (chunk.length === 0) break;
      sourceOffset += chunk.length;
      if (remainingOffset >= chunk.length) {
        remainingOffset -= chunk.length;
      } else {
        result.push(...chunk.slice(remainingOffset, remainingOffset + (limit - result.length)));
        remainingOffset = 0;
      }
      if (chunk.length < chunkSize) break;
    }
    if (result.length === limit) break;
  }
  return result;
}

function assertPageRows(
  rows: Snapshot[],
  start: number,
  end: number,
  time: 'snapshot_ts' | 'snapshot_hour',
  options: PageOptions
): void {
  const ids = new Set<number>();
  let previous: { time: number; id: number } | undefined;
  for (const row of rows) {
    const at = Date.parse(row[time]);
    if (
      at < start ||
      at > end ||
      (!options.inclusiveBefore && at === end) ||
      (options.providers && !options.providers.includes(row.provider)) ||
      (options.symbol !== undefined && row.symbol !== options.symbol) ||
      (options.chainId !== undefined && row.chain_id !== options.chainId) ||
      (options.successOnly && (!row.is_success || !(row.price > 0))) ||
      ids.has(row.id) ||
      (previous &&
        (options.ascending
          ? at < previous.time || (at === previous.time && row.id <= previous.id)
          : at > previous.time || (at === previous.time && row.id >= previous.id)))
    ) {
      throw new Error('Snapshot history identity, order or window mismatch');
    }
    ids.add(row.id);
    previous = { time: at, id: row.id };
  }
}

/** The database expands only dates needed for this page, with hot rows preferred. */
export async function loadSnapshotHistoryPage<C extends Column>(
  client: SupabaseClient,
  kind: 'price' | 'hourly',
  from: string,
  before: string,
  columns: readonly C[],
  options: PageOptions = {}
): Promise<Pick<Snapshot, C>[]> {
  const page = validatePage(kind, from, before, columns, options);
  if (options.cursor !== undefined) {
    if (page.offset !== 0 || !rangeIsTursoOnly(kind, page.start)) {
      throw new Error('Invalid snapshot history page');
    }
  }
  let rows: Snapshot[];
  if (kind === 'hourly') {
    const cutoverMs = readTursoHourlyHistoryReadCutoverMs();
    if (readTursoPriceProjectionMode() !== 'turso' || cutoverMs === undefined) {
      rows = await loadSupabaseRows(client, kind, from, before, page.selected, options);
    } else {
      const legacyEnd = Math.min(page.end, cutoverMs);
      const tursoStart = Math.max(page.start, cutoverMs);
      const legacy: FetchRows | undefined =
        page.start < cutoverMs
          ? (offset, limit) =>
              loadSupabaseRows(
                client,
                kind,
                from,
                new Date(legacyEnd).toISOString(),
                page.selected,
                {
                  ...options,
                  offset,
                  limit,
                  inclusiveBefore: page.end < cutoverMs ? options.inclusiveBefore : false,
                }
              )
          : undefined;
      const turso: FetchRows | undefined =
        page.end > cutoverMs || (options.inclusiveBefore && page.end === cutoverMs)
          ? (offset, limit) =>
              loadTursoHourlyRows(tursoStart, page.end, page.selected, {
                ...options,
                offset,
                limit,
              })
          : undefined;
      const sources = options.ascending ? [legacy, turso] : [turso, legacy];
      rows = await pageAcrossSources(
        sources.filter((source): source is FetchRows => source !== undefined),
        page.offset,
        page.limit
      );
    }
  } else if (readTursoPriceWriteMode() !== 'primary') {
    rows = await loadSupabaseRows(client, kind, from, before, page.selected, options);
  } else {
    const cutoverMs = readTursoPriceReadCutoverMs();
    const legacyEnd = Math.min(page.end, cutoverMs);
    const tursoStart = Math.max(page.start, cutoverMs);
    const legacy: FetchRows | undefined =
      page.start < cutoverMs
        ? (offset, limit) =>
            loadSupabaseRows(
              client,
              'price',
              from,
              new Date(legacyEnd).toISOString(),
              page.selected,
              {
                ...options,
                offset,
                limit,
                inclusiveBefore: false,
              }
            )
        : undefined;
    const turso: FetchRows | undefined =
      page.end > cutoverMs || (options.inclusiveBefore && page.end === cutoverMs)
        ? (offset, limit) => loadTursoRows(tursoStart, page.end, { ...options, offset, limit })
        : undefined;
    const sources = options.ascending ? [legacy, turso] : [turso, legacy];
    rows = await pageAcrossSources(
      sources.filter((source): source is FetchRows => source !== undefined),
      page.offset,
      page.limit
    );
  }
  assertPageRows(rows, page.start, page.end, page.time, options);
  return rows.map(
    (row) => Object.fromEntries(columns.map((column) => [column, row[column]])) as Pick<Snapshot, C>
  );
}

export async function loadSnapshotHistoryRange<C extends Column>(
  client: SupabaseClient,
  kind: 'price' | 'hourly',
  from: string,
  before: string,
  columns: readonly C[],
  options: Omit<PageOptions, 'offset'> = {}
): Promise<Pick<Snapshot, C>[]> {
  const maximum = options.limit ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(maximum) || maximum < 1) throw new Error('Invalid history limit');
  const rows: Pick<Snapshot, C>[] = [];
  if (rangeIsTursoOnly(kind, Date.parse(from))) {
    // Keyset paging bounds each page to its result rows plus up to two full
    // boundary slots. OFFSET paging re-reads the prefix; the old
    // window-function query also sorted the full matching window on every
    // page. See slotAlignedPage.ts for the local replay source and date.
    const keyColumns = [
      ...new Set<Column>([
        ...columns,
        'id',
        kind === 'price' ? 'snapshot_ts' : 'snapshot_hour',
        'provider',
        'symbol',
        'chain_id',
      ]),
    ];
    const collected: Snapshot[] = [];
    let cursor: SnapshotHistoryCursor | undefined = options.cursor;
    while (collected.length < maximum) {
      const limit = Math.min(10000, maximum - collected.length);
      const page = await loadSnapshotHistoryPage(client, kind, from, before, keyColumns, {
        ...options,
        limit,
        offset: 0,
        cursor,
      });
      collected.push(...page);
      if (page.length < limit) break;
      cursor = cursorFromRow(kind, page[page.length - 1]);
    }
    return collected.map(
      (row) =>
        Object.fromEntries(columns.map((column) => [column, row[column]])) as Pick<Snapshot, C>
    );
  }
  while (rows.length < maximum) {
    const limit = Math.min(10000, maximum - rows.length);
    const page = await loadSnapshotHistoryPage(client, kind, from, before, columns, {
      ...options,
      limit,
      offset: rows.length,
    });
    rows.push(...page);
    if (page.length < limit) break;
  }
  return rows;
}

export async function loadSnapshotUptime(
  client: SupabaseClient,
  from: string,
  before: string,
  provider?: string,
  symbol?: string
) {
  if (!Number.isFinite(Date.parse(from)) || !Number.isFinite(Date.parse(before))) {
    throw new Error('Invalid uptime window');
  }
  const { data, error } = await client
    .rpc('get_snapshot_uptime', {
      p_from: from,
      p_before: before,
      p_providers: provider ? [provider] : null,
      p_symbol: symbol ?? null,
    })
    .abortSignal(AbortSignal.timeout(30_000));
  if (error) throw new Error(`Snapshot uptime read failed: ${error.message}`);
  const count = z.number().int().nonnegative().safe();
  const rows = z
    .array(
      z
        .object({
          provider: z.string().min(1),
          symbol: z.string().min(1),
          snapshots: count,
          successes: count,
          hours: count,
        })
        .refine(
          (row) =>
            row.successes <= row.snapshots &&
            row.hours <= row.snapshots &&
            (provider === undefined || row.provider === provider) &&
            (symbol === undefined || row.symbol === symbol)
        )
    )
    .parse(data);
  if (new Set(rows.map((row) => JSON.stringify([row.provider, row.symbol]))).size !== rows.length) {
    throw new Error('Duplicate snapshot uptime identity');
  }
  return rows;
}
