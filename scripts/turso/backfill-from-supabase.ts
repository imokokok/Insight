/* eslint-disable no-console */
/**
 * One-shot backfill: copy B/C-group history from Supabase into the Turso ops
 * data plane (Phase B of the egress retirement, 2026-11).
 *
 * Runs only when Supabase is reachable (i.e. after the egress quota reset —
 * while restricted every read 402s). Idempotent: every insert is
 * OR IGNORE against the same natural keys the Supabase tables enforce, so
 * re-runs and partial-run resumes are safe.
 *
 * Usage:
 *   npx tsx --tsconfig tsconfig.json scripts/turso/backfill-from-supabase.ts \
 *     [--dry-run] [--table=hourly_price_snapshots] [--page-size=250] [--lookback-hours=720]
 *
 * Resource bounds: 1-500 rows and 2 MiB per page, 100,000 rows and 64 MiB per
 * run, 400 page requests and 30 minutes total. Source reads time out at 30s,
 * Turso writes at 5s, and all pages/writes run sequentially; 120-720 hours is accepted.
 *
 * Requires: SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY (reads) and
 * TURSO_OPS_DATABASE_URL + TURSO_OPS_AUTH_TOKEN (writes).
 */
import { pathToFileURL } from 'node:url';

import { createClient } from '@libsql/client';
import { ProxyAgent } from 'undici';

// Local dev boxes may have polluted DNS for *.supabase.co; honor the standard
// proxy env vars (node fetch ignores them natively). GH runners have clean
// egress and skip this path entirely.
const proxyUrl = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY;
const dispatcher = proxyUrl ? (new ProxyAgent(proxyUrl) as never) : undefined;

interface TableSpec {
  /** Supabase/Postgres table name (same name used in Turso ops schema). */
  table: string;
  /** Conflict keys matching the Turso UNIQUE/PRIMARY constraint. */
  conflictKeys: string[];
  /** Postgres boolean columns stored as INTEGER CHECK in Turso. */
  boolCols: string[];
  /** JSON-object columns stored as TEXT in Turso. */
  jsonCols: string[];
  /** Unique, ordered columns used to continue with keyset pagination. */
  cursorColumns: string[];
  /** Preserve an upstream identifier in Turso instead of relying on a generated local row ID. */
  sourceIdColumn?: string;
  /** Optional source-history bound. Small current-state tables are fully bounded by row caps. */
  timeFilter?: { column: string; kind: 'timestamp' | 'epoch-seconds' | 'date' };
}

export const BACKFILL_LIMITS = {
  minLookbackHours: 120,
  maxLookbackHours: 720,
  defaultLookbackHours: 720,
  defaultPageSize: 250,
  maxPageSize: 500,
  maxPageBytes: 2 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
  maxTotalRows: 100_000,
  maxPageRequests: 400,
  pageTimeoutMs: 30_000,
  maxRunMs: 30 * 60_000,
} as const;

type CursorValue = string | number;
type Cursor = readonly CursorValue[];
export interface BackfillBudget {
  startedAt: number;
  rows: number;
  bytes: number;
  pages: number;
}

function fetchTursoWithTimeout(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const timeout = AbortSignal.timeout(5_000);
  return fetch(input, {
    ...init,
    signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
  });
}

export const BACKFILL_TABLE_SPECS: TableSpec[] = [
  {
    table: 'hourly_price_snapshots',
    conflictKeys: ['provider', 'symbol', 'chain_id', 'snapshot_hour'],
    boolCols: ['is_success'],
    jsonCols: [],
    cursorColumns: ['id'],
    timeFilter: { column: 'snapshot_hour', kind: 'timestamp' },
  },
  {
    table: 'market_reference_snapshots',
    conflictKeys: ['snapshot_ts', 'symbol', 'quote', 'exchange'],
    boolCols: ['is_success'],
    jsonCols: [],
    cursorColumns: ['id'],
    timeFilter: { column: 'snapshot_ts', kind: 'timestamp' },
  },
  {
    table: 'manip_cost_pool_snapshots',
    conflictKeys: ['snapshot_ts', 'pool_key'],
    boolCols: ['is_success'],
    jsonCols: ['pool_state', 'cost_curve'],
    cursorColumns: ['id'],
    timeFilter: { column: 'snapshot_ts', kind: 'timestamp' },
  },
  {
    table: 'coverage_slo_samples',
    conflictKeys: ['target_id', 'slot'],
    boolCols: ['signed_ready'],
    jsonCols: ['reasons', 'proof'],
    cursorColumns: ['target_id', 'slot'],
    timeFilter: { column: 'slot', kind: 'epoch-seconds' },
  },
  {
    // Cadence-isolated namespace: only rows already written as 30-minute
    // samples cross over; legacy 15-minute rows stay in coverage_slo_samples.
    // The cadence rollout marker is intentionally not copied: Turso remains
    // disabled until its own schema gate is reviewed and enabled.
    table: 'coverage_slo_samples_30m',
    conflictKeys: ['target_id', 'slot'],
    boolCols: ['signed_ready'],
    jsonCols: ['reasons', 'proof'],
    cursorColumns: ['target_id', 'slot'],
    timeFilter: { column: 'slot', kind: 'epoch-seconds' },
  },
  {
    table: 'feed_health_snapshots',
    conflictKeys: ['source_id'],
    boolCols: ['quorum_satisfied'],
    jsonCols: [],
    cursorColumns: ['id'],
    sourceIdColumn: 'id',
    timeFilter: { column: 'evaluated_at', kind: 'timestamp' },
  },
  {
    table: 'dex_market_swap_events',
    conflictKeys: ['chain_id', 'dex', 'pool_address', 'tx_hash', 'log_index'],
    boolCols: [],
    jsonCols: [],
    cursorColumns: ['chain_id', 'dex', 'pool_address', 'tx_hash', 'log_index'],
    timeFilter: { column: 'block_timestamp', kind: 'timestamp' },
  },
  {
    table: 'dex_market_sync_cursors',
    conflictKeys: ['chain_id', 'dex', 'pool_address'],
    boolCols: [],
    jsonCols: [],
    cursorColumns: ['chain_id', 'dex', 'pool_address'],
  },
  {
    // Reputation domain (v7 schema, 2026-11). history is append-only on
    // Supabase too; the 7-day retention window caps the copy size.
    table: 'reputation_history',
    conflictKeys: ['source_id'],
    boolCols: ['is_success'],
    jsonCols: ['signal_vector', 'consensus_context'],
    cursorColumns: ['id'],
    sourceIdColumn: 'id',
    timeFilter: { column: 'snapshot_time', kind: 'timestamp' },
  },
  {
    table: 'oracle_reputation',
    conflictKeys: ['provider'],
    boolCols: [],
    jsonCols: [],
    cursorColumns: ['id'],
  },
];

export function parseBackfillArgs(args: readonly string[] = process.argv.slice(2)) {
  const dryRun = args.includes('--dry-run');
  const tableArg = args.find((a) => a.startsWith('--table='));
  const pageSizeArg = args.find((a) => a.startsWith('--page-size='));
  const lookbackArg = args.find((a) => a.startsWith('--lookback-hours='));
  const pageSize = pageSizeArg
    ? Number(pageSizeArg.slice('--page-size='.length))
    : BACKFILL_LIMITS.defaultPageSize;
  const lookbackHours = lookbackArg
    ? Number(lookbackArg.slice('--lookback-hours='.length))
    : BACKFILL_LIMITS.defaultLookbackHours;
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > BACKFILL_LIMITS.maxPageSize) {
    throw new Error(`--page-size must be an integer from 1 to ${BACKFILL_LIMITS.maxPageSize}`);
  }
  if (
    !Number.isSafeInteger(lookbackHours) ||
    lookbackHours < BACKFILL_LIMITS.minLookbackHours ||
    lookbackHours > BACKFILL_LIMITS.maxLookbackHours
  ) {
    throw new Error(
      `--lookback-hours must be an integer from ${BACKFILL_LIMITS.minLookbackHours} to ${BACKFILL_LIMITS.maxLookbackHours}`
    );
  }
  return {
    dryRun,
    only: tableArg ? tableArg.slice('--table='.length) : undefined,
    pageSize,
    lookbackHours,
  };
}

function readEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

function cutoffValue(filter: NonNullable<TableSpec['timeFilter']>, cutoff: Date): string {
  if (filter.kind === 'epoch-seconds') return String(Math.floor(cutoff.getTime() / 1000));
  if (filter.kind === 'date') {
    // A date is treated as midnight UTC. Round up so the backfill never
    // includes a calendar row whose represented instant predates the window.
    return new Date(Math.ceil(cutoff.getTime() / 86_400_000) * 86_400_000)
      .toISOString()
      .slice(0, 10);
  }
  return cutoff.toISOString();
}

function postgrestValue(value: CursorValue): string {
  const text = String(value);
  return /[,.:*()"\\\s]/.test(text)
    ? `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    : text;
}

export function buildPostgrestKeysetFilter(columns: readonly string[], cursor: Cursor): string {
  if (columns.length === 0 || columns.length !== cursor.length || cursor.some((v) => v === '')) {
    throw new Error('BACKFILL_CURSOR_INVALID');
  }
  const arms = columns.map((column, index) => {
    const equalPrefix = columns
      .slice(0, index)
      .map(
        (prefixColumn, prefixIndex) => `${prefixColumn}.eq.${postgrestValue(cursor[prefixIndex])}`
      );
    const greater = `${column}.gt.${postgrestValue(cursor[index])}`;
    return equalPrefix.length > 0 ? `and(${[...equalPrefix, greater].join(',')})` : greater;
  });
  return `(${arms.join(',')})`;
}

function readCursor(row: Record<string, unknown>, columns: readonly string[]): Cursor {
  const cursor = columns.map((column) => row[column]);
  if (
    cursor.some(
      (value) =>
        (typeof value !== 'string' && typeof value !== 'number') ||
        (typeof value === 'number' && !Number.isFinite(value))
    )
  ) {
    throw new Error('BACKFILL_CURSOR_INVALID');
  }
  return cursor as Cursor;
}

export function assertCursorPageAdvances(
  previous: Cursor | null,
  rows: readonly Record<string, unknown>[],
  columns: readonly string[]
): Cursor {
  const seen = new Set<string>();
  let last: Cursor | null = null;
  for (const row of rows) {
    const current = readCursor(row, columns);
    const key = JSON.stringify(current);
    if (seen.has(key) || (last && JSON.stringify(last) === key)) {
      throw new Error('BACKFILL_DUPLICATE_CURSOR_KEY');
    }
    if (previous && JSON.stringify(previous) === key) {
      throw new Error('BACKFILL_CURSOR_DID_NOT_ADVANCE');
    }
    seen.add(key);
    last = current;
  }
  if (!last) throw new Error('BACKFILL_CURSOR_INVALID');
  return last;
}

export function buildSupabasePageUrl(
  base: string,
  spec: TableSpec,
  pageSize: number,
  cutoff: Date,
  cursor: Cursor | null
): URL {
  if (
    !Number.isSafeInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > BACKFILL_LIMITS.maxPageSize ||
    spec.cursorColumns.length === 0
  ) {
    throw new Error('BACKFILL_PAGE_SIZE_OR_CURSOR_INVALID');
  }
  const url = new URL(`/rest/v1/${spec.table}`, base);
  url.searchParams.set('select', '*');
  url.searchParams.set('order', spec.cursorColumns.map((column) => `${column}.asc`).join(','));
  url.searchParams.set('limit', String(pageSize));
  if (spec.timeFilter) {
    url.searchParams.set(spec.timeFilter.column, `gte.${cutoffValue(spec.timeFilter, cutoff)}`);
  }
  if (cursor) url.searchParams.set('or', buildPostgrestKeysetFilter(spec.cursorColumns, cursor));
  return url;
}

export function createBackfillBudget(startedAt = Date.now()): BackfillBudget {
  return { startedAt, rows: 0, bytes: 0, pages: 0 };
}

export function mapSupabaseBackfillRow(
  row: Record<string, unknown>,
  spec: TableSpec
): Record<string, unknown> {
  const mapped = Object.fromEntries(
    Object.entries(row).filter(([column]) => column !== 'id' && !spec.dropCols?.includes(column))
  );
  if (spec.sourceIdColumn) {
    const sourceId = row[spec.sourceIdColumn];
    if (
      (typeof sourceId !== 'string' &&
        !(typeof sourceId === 'number' && Number.isSafeInteger(sourceId))) ||
      (typeof sourceId === 'string' && sourceId.trim().length === 0)
    ) {
      throw new Error('BACKFILL_SOURCE_IDENTITY_INVALID');
    }
    mapped.source_id = String(sourceId);
  }
  return mapped;
}

export function assertBackfillCanRead(budget: BackfillBudget, now = Date.now()): void {
  if (now - budget.startedAt >= BACKFILL_LIMITS.maxRunMs) {
    throw new Error('BACKFILL_RUNTIME_LIMIT_EXCEEDED');
  }
  if (budget.pages >= BACKFILL_LIMITS.maxPageRequests) {
    throw new Error('BACKFILL_PAGE_LIMIT_EXCEEDED');
  }
  if (budget.rows >= BACKFILL_LIMITS.maxTotalRows) {
    throw new Error('BACKFILL_ROW_LIMIT_EXCEEDED');
  }
  if (budget.bytes >= BACKFILL_LIMITS.maxTotalBytes) {
    throw new Error('BACKFILL_BYTE_LIMIT_EXCEEDED');
  }
}

export function recordBackfillPage(
  budget: BackfillBudget,
  page: { rows: readonly unknown[]; bytes: number },
  now = Date.now()
): void {
  assertBackfillCanRead(budget, now);
  if (page.bytes < 0 || !Number.isSafeInteger(page.bytes)) {
    throw new Error('BACKFILL_PAGE_BYTES_INVALID');
  }
  if (page.rows.length > BACKFILL_LIMITS.maxTotalRows - budget.rows) {
    throw new Error('BACKFILL_ROW_LIMIT_EXCEEDED');
  }
  if (page.bytes > BACKFILL_LIMITS.maxPageBytes) {
    throw new Error('BACKFILL_PAGE_BYTES_EXCEEDED');
  }
  if (page.bytes > BACKFILL_LIMITS.maxTotalBytes - budget.bytes) {
    throw new Error('BACKFILL_BYTE_LIMIT_EXCEEDED');
  }
  budget.pages += 1;
  budget.rows += page.rows.length;
  budget.bytes += page.bytes;
}

async function readBoundedResponse(
  response: Response,
  maxBytes: number
): Promise<{
  text: string;
  bytes: number;
}> {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isSafeInteger(contentLength) && contentLength > maxBytes) {
    throw new Error('BACKFILL_PAGE_BYTES_EXCEEDED');
  }
  if (!response.body) throw new Error('BACKFILL_PAGE_BODY_UNAVAILABLE');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error('BACKFILL_PAGE_BYTES_EXCEEDED');
    }
    chunks.push(value);
  }
  return { text: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8'), bytes };
}

/** One bounded PostgREST page; reads are keyset-based and sequential. */
export async function fetchSupabasePage(
  base: string,
  key: string,
  spec: TableSpec,
  cutoff: Date,
  cursor: Cursor | null,
  pageSize: number,
  maxBytes: number,
  fetcher: typeof fetch = fetch
): Promise<{ rows: Record<string, unknown>[]; bytes: number }> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > BACKFILL_LIMITS.maxPageBytes) {
    throw new Error('BACKFILL_PAGE_BYTES_INVALID');
  }
  const url = buildSupabasePageUrl(base, spec, pageSize, cutoff, cursor);
  const response = await fetcher(url, {
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
    },
    signal: AbortSignal.timeout(BACKFILL_LIMITS.pageTimeoutMs),
    // @ts-expect-error undici dispatcher extension
    dispatcher,
  });
  if (response.status === 402) {
    throw new Error(`SUPABASE_STILL_RESTRICTED (402) — wait for the quota reset`);
  }
  if (!response.ok) {
    throw new Error(`Supabase read failed for ${spec.table}: HTTP ${response.status}`);
  }
  const body = await readBoundedResponse(response, maxBytes);
  const parsed: unknown = JSON.parse(body.text);
  if (!Array.isArray(parsed) || parsed.length > pageSize) {
    throw new Error('BACKFILL_PAGE_SHAPE_INVALID');
  }
  if (!parsed.every((row) => typeof row === 'object' && row !== null && !Array.isArray(row))) {
    throw new Error('BACKFILL_PAGE_SHAPE_INVALID');
  }
  return { rows: parsed as Record<string, unknown>[], bytes: body.bytes };
}

function toTursoValue(value: unknown, spec: TableSpec, column: string): string | number | null {
  if (value === null || value === undefined) return null;
  if (spec.boolCols.includes(column)) return value === true ? 1 : 0;
  if (spec.jsonCols.includes(column)) {
    return typeof value === 'string' ? value : JSON.stringify(value);
  }
  if (typeof value === 'object') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'string') return value;
  return String(value);
}

async function backfillTable(
  spec: TableSpec,
  turso: ReturnType<typeof createClient>,
  supabaseUrl: string,
  serviceKey: string,
  pageSize: number,
  cutoff: Date,
  budget: BackfillBudget,
  dryRun: boolean
): Promise<{ copied: number; skipped: number; scanned: number; pages: number; bytes: number }> {
  let copied = 0;
  let skipped = 0;
  let scanned = 0;
  let pages = 0;
  let bytes = 0;
  let insertStmt: { sql: string; columns: string[] } | null = null;
  let cursor: Cursor | null = null;

  for (;;) {
    assertBackfillCanRead(budget);
    const pageLimit = Math.min(pageSize, BACKFILL_LIMITS.maxTotalRows - budget.rows);
    const pageByteLimit = Math.min(
      BACKFILL_LIMITS.maxPageBytes,
      BACKFILL_LIMITS.maxTotalBytes - budget.bytes
    );
    const page = await fetchSupabasePage(
      supabaseUrl,
      serviceKey,
      spec,
      cutoff,
      cursor,
      pageLimit,
      pageByteLimit
    );
    recordBackfillPage(budget, page);
    pages += 1;
    bytes += page.bytes;
    const { rows } = page;
    if (rows.length === 0) break;
    const nextCursor = assertCursorPageAdvances(cursor, rows, spec.cursorColumns);
    const mappedRows = rows.map((row) => mapSupabaseBackfillRow(row, spec));

    if (!dryRun) {
      const rowColumns = Object.keys(mappedRows[0]);
      if (!insertStmt || insertStmt.columns.join(',') !== rowColumns.join(',')) {
        const placeholders = rowColumns.map(() => '?').join(', ');
        const conflict =
          spec.conflictKeys.length > 0
            ? ` ON CONFLICT (${spec.conflictKeys.join(', ')}) DO NOTHING`
            : '';
        insertStmt = {
          columns: rowColumns,
          sql: `INSERT INTO ${spec.table} (${rowColumns.join(', ')}) VALUES (${placeholders})${conflict}`,
        };
      }
      const batch = mappedRows.map((row) => ({
        sql: insertStmt!.sql,
        args: insertStmt!.columns.map((c) => toTursoValue(row[c], spec, c)),
      }));
      const results = await turso.batch(batch, 'write');
      // rowsAffected counts inserted rows only; the remainder were ignored
      // duplicates from earlier runs (or earlier pages).
      if (results.length !== rows.length) throw new Error('BACKFILL_WRITE_RESULT_COUNT_MISMATCH');
      const inserted = results.reduce((sum, r) => {
        const count = Number(r.rowsAffected ?? 0);
        if (!Number.isSafeInteger(count) || count < 0 || count > 1) {
          throw new Error('BACKFILL_WRITE_RESULT_INVALID');
        }
        return sum + count;
      }, 0);
      copied += inserted;
      skipped += rows.length - inserted;
    } else {
      copied += rows.length;
    }

    scanned += rows.length;
    cursor = nextCursor;
    if (rows.length < pageLimit) break;
  }
  return { copied, skipped, scanned, pages, bytes };
}

async function main(): Promise<void> {
  const { dryRun, only, pageSize, lookbackHours } = parseBackfillArgs();
  const supabaseUrl = readEnv('SUPABASE_URL').replace(/\/$/, '');
  const serviceKey = readEnv('SUPABASE_SERVICE_ROLE_KEY');
  const tursoUrl = readEnv('TURSO_OPS_DATABASE_URL');
  const tursoToken = readEnv('TURSO_OPS_AUTH_TOKEN');

  const turso = createClient({
    url: tursoUrl,
    authToken: tursoToken,
    concurrency: 1,
    fetch: fetchTursoWithTimeout,
  });
  const specs = only ? BACKFILL_TABLE_SPECS.filter((s) => s.table === only) : BACKFILL_TABLE_SPECS;
  if (specs.length === 0) throw new Error(`Unknown table: ${only}`);

  const cutoff = new Date(Date.now() - lookbackHours * 60 * 60 * 1000);
  const budget = createBackfillBudget();
  const summary: Record<
    string,
    { copied: number; skipped: number; scanned: number; pages: number; bytes: number }
  > = {};
  try {
    for (const spec of specs) {
      const started = Date.now();
      const result = await backfillTable(
        spec,
        turso,
        supabaseUrl,
        serviceKey,
        pageSize,
        cutoff,
        budget,
        dryRun
      );
      summary[spec.table] = result;
      console.log(
        `[backfill] ${spec.table}: scanned=${result.scanned} copied=${result.copied} skipped(dupes)=${result.skipped} pages=${result.pages} bytes=${result.bytes} in ${((Date.now() - started) / 1000).toFixed(1)}s`
      );
    }
    console.log(
      JSON.stringify(
        {
          dryRun,
          lookbackHours,
          limits: BACKFILL_LIMITS,
          totals: { rows: budget.rows, bytes: budget.bytes, pages: budget.pages },
          summary,
        },
        null,
        2
      )
    );
  } finally {
    turso.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error('[backfill] failed:', error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
