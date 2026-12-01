// Slot-aligned page reader for Turso (libSQL) history tables.
//
// Why this exists (2026-12-01): the previous page query sorted by
// `(slot, k1, k2, k3)` in the page direction and computed `ROW_NUMBER()` over
// each slot. Neither `price_snapshots` nor `hourly_price_snapshots` has an
// index in that exact direction, so SQLite materialised and sorted every row
// of the requested time window before honouring `LIMIT`/`OFFSET`
// (`USE TEMP B-TREE FOR ORDER BY`, confirmed with EXPLAIN QUERY PLAN on the
// 2026-11-29 turso-ops backup). Rows are ordered by slot first, so a page can
// only ever touch the slots that span it; reading exactly those slots — in
// full, so within-slot ranks are exact — returns the same rows in the same
// order while reading `limit + two slots` rows instead of the whole window.
//
// Measurement source for the claims above: local SQLite replay of
// turso-ops-20261129.sql (gh run 46326102758) on 2026-12-01.
import type { Client, InValue, ResultSet, Row } from '@libsql/client';

type Direction = 'ASC' | 'DESC';

export interface SlotAlignedCursor {
  /** Slot value of the last row of the previous page. */
  slot: InValue;
  /** Within-slot key (ASC tuple) of the last row of the previous page. */
  key: InValue[];
}

export interface SlotAlignedPageSpec {
  table: string;
  /** Column that orders rows first (a time bucket). */
  slotColumn: string;
  /** Columns that break ties inside a slot; together the ASC tuple is the within-slot rank key. */
  keyColumns: readonly string[];
  /**
   * SELECT expressions for each page row, joined verbatim. Callers pass only
   * schema-validated column names (and fixed expressions such as
   * `is_success = 1 AS is_success`); they must include the slot and key
   * columns because the page order is computed from the returned rows.
   */
  selectColumns: readonly string[];
  /** Filter predicate *without* the cursor; placeholders bind to `args`. */
  where: string;
  args: InValue[];
  limit: number;
  offset: number;
  ascending: boolean;
  /** Exclusive start cursor in page direction. `offset` must be 0 when set. */
  cursor?: SlotAlignedCursor;
  /**
   * Upper bound on rows a single slot may contribute. A block that reaches
   * `limit + 2 * maxSlotRows + 1` rows means a slot exceeded it and the page
   * is rejected rather than returning approximate within-slot ranks.
   */
  maxSlotRows: number;
}

export interface SlotAlignedPage {
  rows: Row[];
  /** For each returned row, its 0-based rank inside its slot by ASC key tuple. */
  ordinals: number[];
}

/**
 * SQLite compares TEXT in BINARY (UTF-8 byte) order. JavaScript's `<` on
 * strings compares UTF-16 code units, which differs for non-BMP characters,
 * so bytes are compared explicitly to keep the JS sort identical to SQL.
 */
function compareText(left: string, right: string): number {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.compare(b) || 0;
}

function normalize(value: unknown): InValue {
  if (typeof value === 'bigint') return Number(value);
  return value as InValue;
}

/** SQLite BINARY ordering of two values of the same stored type. */
export function compareSqliteValues(left: unknown, right: unknown): number {
  const a = normalize(left);
  const b = normalize(right);
  if (a === null || b === null) {
    if (a === b) return 0;
    // NULL sorts first in ASC; history keys are declared NOT NULL so this is defensive.
    return a === null ? -1 : 1;
  }
  if (typeof a === 'number' && typeof b === 'number') return a === b ? 0 : a < b ? -1 : 1;
  if (typeof a === 'string' && typeof b === 'string') return compareText(a, b);
  if (typeof a === 'boolean' && typeof b === 'boolean') return a === b ? 0 : a ? 1 : -1;
  throw new Error('Unsupported Turso page key type');
}

function compareKeyTuples(
  left: readonly unknown[],
  right: readonly unknown[],
  direction: Direction
): number {
  const sign = direction === 'ASC' ? 1 : -1;
  for (let index = 0; index < left.length; index += 1) {
    const compared = compareSqliteValues(left[index], right[index]);
    if (compared !== 0) return compared * sign;
  }
  return 0;
}

function quote(identifier: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(identifier)) {
    throw new Error('Invalid Turso page identifier');
  }
  return `"${identifier}"`;
}

function keyTupleSql(keyColumns: readonly string[]): string {
  return `(${keyColumns.map(quote).join(', ')})`;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

/**
 * Exclusive cursor predicate: rows strictly after the cursor in page order.
 * The within-slot comparison uses the ASC tuple; for DESC pages the sign is
 * flipped, which is exactly "after" in DESC order.
 */
function cursorPredicate(
  spec: SlotAlignedPageSpec,
  cursor: SlotAlignedCursor
): {
  sql: string;
  args: InValue[];
} {
  const slot = quote(spec.slotColumn);
  const tuple = keyTupleSql(spec.keyColumns);
  const comparison = spec.ascending ? '>' : '<';
  const keyArgs = cursor.key.map(normalize);
  return {
    sql: `(${slot} ${comparison} ? OR (${slot} = ? AND ${tuple} ${comparison} (${placeholders(keyArgs.length)})))`,
    args: [normalize(cursor.slot), normalize(cursor.slot), ...keyArgs],
  };
}

interface PageKey {
  slot: unknown;
  key: unknown[];
}

function rowKey(row: Row, slotColumn: string, keyColumns: readonly string[]): PageKey {
  return {
    slot: row[slotColumn],
    key: keyColumns.map((column) => row[column]),
  };
}

/**
 * Build a predicate that keeps whole slots: `slot BETWEEN lower AND upper`.
 * ISO timestamps stored with different suffixes (`.000Z` vs `+00:00`) still
 * order consistently in SQL, and SQL performs the comparison here.
 */
function slotRangePredicate(
  spec: SlotAlignedPageSpec,
  first: unknown,
  last: unknown
): { sql: string; args: InValue[] } {
  const slot = quote(spec.slotColumn);
  const [lower, upper] = compareSqliteValues(first, last) <= 0 ? [first, last] : [last, first];
  return {
    sql: `${slot} >= ? AND ${slot} <= ?`,
    args: [normalize(lower), normalize(upper)],
  };
}

function single(result: ResultSet | undefined): Row | undefined {
  const row = result?.rows[0];
  return row === undefined ? undefined : row;
}

/**
 * Read one page of a slot-ordered history table without sorting the whole
 * window. Two round trips: (1) index-only probes locate the first and last
 * slot the page touches, (2) those slots are read in full.
 */
export async function loadSlotAlignedPage(
  client: Client,
  spec: SlotAlignedPageSpec
): Promise<SlotAlignedPage> {
  if (
    !Number.isSafeInteger(spec.limit) ||
    spec.limit < 1 ||
    !Number.isSafeInteger(spec.offset) ||
    spec.offset < 0 ||
    !Number.isSafeInteger(spec.maxSlotRows) ||
    spec.maxSlotRows < 1 ||
    spec.keyColumns.length === 0 ||
    spec.selectColumns.length === 0
  ) {
    throw new Error('Invalid Turso slot-aligned page');
  }
  if (spec.cursor && spec.offset !== 0) {
    throw new Error('Turso slot-aligned cursor pages must start at offset 0');
  }

  const table = quote(spec.table);
  const slot = quote(spec.slotColumn);
  const keyColumnsSql = spec.keyColumns.map(quote).join(', ');
  const direction: Direction = spec.ascending ? 'ASC' : 'DESC';
  const filter = spec.cursor
    ? `${spec.where} AND ${cursorPredicate(spec, spec.cursor).sql}`
    : spec.where;
  const filterArgs = spec.cursor
    ? [...spec.args, ...cursorPredicate(spec, spec.cursor).args]
    : [...spec.args];

  const probeSql = `SELECT ${slot} AS __slot, ${keyColumnsSql} FROM ${table} WHERE ${filter} ORDER BY ${slot} ${direction} LIMIT 1 OFFSET ?`;
  // The last row of the filtered set sits at the opposite end of the index.
  const endSql = `SELECT ${slot} AS __slot FROM ${table} WHERE ${filter} ORDER BY ${slot} ${spec.ascending ? 'DESC' : 'ASC'} LIMIT 1`;
  const lastOffset = spec.offset + spec.limit - 1;
  if (!Number.isSafeInteger(lastOffset)) throw new Error('Invalid Turso slot-aligned page');

  const probes = await client.batch([
    { sql: probeSql, args: [...filterArgs, spec.offset] },
    { sql: probeSql, args: [...filterArgs, lastOffset] },
    { sql: endSql, args: filterArgs },
  ]);
  const first = single(probes[0]);
  if (first === undefined) return { rows: [], ordinals: [] };
  const firstSlot = first.__slot;
  // The page's last slot: the slot holding the last in-page position, or the
  // final slot of the filtered set when the page runs to the end.
  const lastSlot = single(probes[1])?.__slot ?? single(probes[2])?.__slot;
  if (lastSlot === undefined) throw new Error('Invalid Turso slot-aligned page end');

  const range = slotRangePredicate(spec, firstSlot, lastSlot);
  const blockLimit = spec.limit + 2 * spec.maxSlotRows + 1;
  // The block is read WITHOUT the cursor predicate: within-slot ranks must
  // be computed over the complete slot, and the cursor only decides where
  // inside the first slot the page starts.
  //
  // Offset mode also needs the number of filtered rows in slots before the
  // first one in page order (index-only count, bounded by `offset`). The
  // probe row is NOT the page start: an index may order rows inside a slot
  // in the opposite direction from the page, so the page start is derived
  // from the global offset: start index inside the block = offset - before.
  // Rows before the first slot in page order: smaller slots when ascending, larger when descending.
  const beforeSql = `SELECT count(*) AS __count FROM ${table} WHERE ${spec.where} AND ${slot} ${spec.ascending ? '<' : '>'} ?`;
  const [block, before] = await client.batch([
    {
      sql: `SELECT ${spec.selectColumns.join(', ')} FROM ${table} WHERE ${spec.where} AND ${range.sql} LIMIT ?`,
      args: [...spec.args, ...range.args, blockLimit],
    },
    // Cursor pages start at the cursor, so the count is only needed for offsets.
    {
      sql: spec.cursor ? 'SELECT 0 AS __count' : beforeSql,
      args: spec.cursor ? [] : [...spec.args, firstSlot],
    },
  ]);
  if (block.rows.length >= blockLimit) {
    throw new Error('Turso slot-aligned page slot exceeds the row bound');
  }

  // Page order: slot in page direction, then within-slot key in page direction.
  const ordered = [...block.rows].sort((left, right) => {
    const a = rowKey(left, spec.slotColumn, spec.keyColumns);
    const b = rowKey(right, spec.slotColumn, spec.keyColumns);
    const compared = compareSqliteValues(a.slot, b.slot) * (direction === 'ASC' ? 1 : -1);
    return compared !== 0 ? compared : compareKeyTuples(a.key, b.key, direction);
  });

  // Index of the page start inside the block.
  //  - offset mode: offset minus every row in slots before the first slot.
  //  - cursor mode: every row of the cursor slot up to and including the key.
  let skip: number;
  if (spec.cursor) {
    skip = 0;
    const cursorKey = spec.cursor.key.map(normalize);
    for (const row of ordered) {
      if (compareSqliteValues(row[spec.slotColumn], normalize(spec.cursor.slot)) !== 0) continue;
      if (
        compareKeyTuples(rowKey(row, spec.slotColumn, spec.keyColumns).key, cursorKey, direction) <=
        0
      ) {
        skip += 1;
      }
    }
  } else {
    const beforeCount = Number(single(before)?.__count ?? NaN);
    if (!Number.isSafeInteger(beforeCount) || beforeCount < 0 || beforeCount > spec.offset) {
      throw new Error('Invalid Turso slot-aligned page offset');
    }
    skip = spec.offset - beforeCount;
  }
  const rows = ordered.slice(skip, skip + spec.limit);
  if (rows.length === 0) throw new Error('Invalid Turso slot-aligned page window');

  // Exact within-slot ranks need each touched slot complete, which the block
  // guarantees. Sorting each slot once by the ASC key tuple makes the rank
  // of a row its position inside its slot (O(block log block)).
  const ranked = new Map<string, Map<Row, number>>();
  const slots = new Map<string, Row[]>();
  for (const row of ordered) {
    const id = String(normalize(row[spec.slotColumn]));
    const bucket = slots.get(id) ?? [];
    bucket.push(row);
    slots.set(id, bucket);
  }
  for (const [id, bucket] of slots) {
    const asc = [...bucket].sort((left, right) =>
      compareKeyTuples(
        rowKey(left, spec.slotColumn, spec.keyColumns).key,
        rowKey(right, spec.slotColumn, spec.keyColumns).key,
        'ASC'
      )
    );
    ranked.set(id, new Map(asc.map((row, rank) => [row, rank] as const)));
  }

  const ordinals = rows.map((row) => {
    const rank = ranked.get(String(normalize(row[spec.slotColumn])))?.get(row);
    if (rank === undefined) throw new Error('Invalid Turso slot-aligned rank');
    return rank;
  });

  return { rows, ordinals };
}
