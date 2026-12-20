/* eslint-disable no-console */
/**
 * Phase B backfill, direct-pg variant: copies the same B/C-group history as
 * backfill-from-supabase.ts, but reads the source tables over a raw Postgres
 * (Supavisor pooler) connection instead of the PostgREST REST gateway.
 *
 * Why this exists: while the Supabase org is egress-restricted every REST
 * request 402s, but direct pg connections keep working (verified 2026-11-11,
 * org "Insight v1.0" FREE plan). This lets Phase B run before the quota
 * reset instead of waiting for it.
 *
 * Fidelity: each row is fetched as `to_jsonb(row)` — the exact server-side
 * JSON encoder Supabase REST uses — so timestamptz strings ("…T…+00:00"),
 * numerics, booleans and jsonb payloads arrive byte-identical to the REST
 * path. `SET TIME ZONE 'UTC'` pins timestamptz rendering to UTC regardless
 * of the pooler session defaults. Writes go through the same
 * INSERT … ON CONFLICT DO NOTHING machinery, so re-runs stay idempotent.
 *
 * Transport: shells out to the Supabase CLI (`supabase db query --db-url …
 * -o json`) because the repo has no `pg` client dependency and the pooler
 * hostname is outside the local DNS-pollution zone (*.supabase.co is
 * polluted on dev boxes; *.pooler.supabase.com is not).
 *
 * Usage:
 *   npx tsx --tsconfig tsconfig.json scripts/turso/backfill-from-supabase-pg.ts \
 *     [--dry-run] [--table=hourly_price_snapshots] [--page-size=250] [--lookback-hours=720]
 *
 * Resource bounds: 1-500 rows and 2 MiB payload per page (4 MiB CLI envelope),
 * 100,000 rows and 64 MiB per run, 400 read pages and 30 minutes total.
 * Reads time out at 30s; sequential Turso writes have 5s attempts, at most 3 attempts.
 *
 * Requires: SUPABASE_DB_PASSWORD (pooler auth), SUPABASE_URL (ref extraction)
 * and TURSO_OPS_DATABASE_URL + TURSO_OPS_AUTH_TOKEN (writes).
 */
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { createClient } from '@libsql/client';

const POOLER_HOST = 'aws-1-ap-south-1.pooler.supabase.com:5432';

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
  /** Optional source-history bound. Small current-state tables are bounded by row caps. */
  timeFilter?: { column: string; kind: 'timestamp' | 'epoch-seconds' | 'date' };
  /** Supabase columns with no counterpart in the Turso ops schema (dropped on
   * copy; the source data stays intact in Supabase).
   */
  dropCols: string[];
  /**
   * When set, conflicts become DO UPDATE refreshing only these columns —
   * used to repair rows an earlier run inserted with those columns NULL.
   * Rows that exist only in Turso (post-cutover collector output) never
   * conflict, so the update never touches them.
   */
  upsertRefreshCols?: string[];
}

export const BACKFILL_LIMITS = {
  minLookbackHours: 120,
  maxLookbackHours: 720,
  defaultLookbackHours: 720,
  defaultPageSize: 250,
  maxPageSize: 500,
  maxPageBytes: 2 * 1024 * 1024,
  maxCliOutputBytes: 4 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
  maxTotalRows: 100_000,
  maxPageRequests: 400,
  pageTimeoutMs: 30_000,
  writeTimeoutMs: 5_000,
  maxWriteAttempts: 3,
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
  const timeout = AbortSignal.timeout(BACKFILL_LIMITS.writeTimeoutMs);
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
    dropCols: [],
    cursorColumns: ['id'],
    timeFilter: { column: 'snapshot_hour', kind: 'timestamp' },
  },
  {
    table: 'market_reference_snapshots',
    conflictKeys: ['snapshot_ts', 'symbol', 'quote', 'exchange'],
    boolCols: ['is_success'],
    jsonCols: [],
    dropCols: [],
    cursorColumns: ['id'],
    timeFilter: { column: 'snapshot_ts', kind: 'timestamp' },
  },
  {
    table: 'manip_cost_pool_snapshots',
    conflictKeys: ['snapshot_ts', 'pool_key'],
    boolCols: ['is_success'],
    jsonCols: ['pool_state', 'cost_curve'],
    dropCols: ['created_at'],
    upsertRefreshCols: ['mid_price', 'tvl_usd', 'eth_usd_mid'],
    cursorColumns: ['id'],
    timeFilter: { column: 'snapshot_ts', kind: 'timestamp' },
  },
  {
    table: 'coverage_slo_samples',
    conflictKeys: ['target_id', 'slot'],
    boolCols: ['signed_ready'],
    jsonCols: ['reasons', 'proof'],
    dropCols: [],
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
    dropCols: [],
    cursorColumns: ['target_id', 'slot'],
    timeFilter: { column: 'slot', kind: 'epoch-seconds' },
  },
  {
    table: 'feed_health_snapshots',
    conflictKeys: ['source_id'],
    boolCols: ['quorum_satisfied'],
    jsonCols: [],
    dropCols: [],
    cursorColumns: ['id'],
    sourceIdColumn: 'id',
    timeFilter: { column: 'evaluated_at', kind: 'timestamp' },
  },
  {
    table: 'dex_market_swap_events',
    conflictKeys: ['chain_id', 'dex', 'pool_address', 'tx_hash', 'log_index'],
    boolCols: [],
    jsonCols: [],
    dropCols: [],
    cursorColumns: ['chain_id', 'dex', 'pool_address', 'tx_hash', 'log_index'],
    timeFilter: { column: 'block_timestamp', kind: 'timestamp' },
  },
  {
    table: 'dex_market_sync_cursors',
    conflictKeys: ['chain_id', 'dex', 'pool_address'],
    boolCols: [],
    jsonCols: [],
    dropCols: [],
    cursorColumns: ['chain_id', 'dex', 'pool_address'],
  },
  {
    table: 'daily_reports',
    conflictKeys: ['report_date'],
    boolCols: [],
    jsonCols: [
      'recommendations',
      'metrics',
      'top_assets',
      'provider_rankings',
      'deviation_events',
      'anomaly_summary',
      'coverage_matrix',
      'failure_breakdown',
      'previous_day_comparison',
      'risk_impacts',
      'protocol_liquidation_risks',
      'stablecoin_depeg',
      'wrapped_asset_peg',
    ],
    // Supabase has a surrogate id; the Turso mirror keys on report_date.
    // (settlement_evidence exists only in Turso and backfills as NULL.)
    dropCols: ['id'],
    cursorColumns: ['report_date'],
    timeFilter: { column: 'report_date', kind: 'date' },
  },
];

export function parsePgBackfillArgs(args: readonly string[] = process.argv.slice(2)) {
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

function readSupabaseUrl(): string {
  return process.env.SUPABASE_URL ?? readEnv('NEXT_PUBLIC_SUPABASE_URL');
}

function buildPoolerUrl(): string {
  const ref = readSupabaseUrl()
    .replace(/^https?:\/\//, '')
    .split('.')[0];
  const password = readEnv('SUPABASE_DB_PASSWORD');
  const encoded = encodeURIComponent(password);
  return `postgresql://postgres.${ref}:${encoded}@${POOLER_HOST}/postgres`;
}

function quoteIdentifier(value: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(value)) throw new Error('BACKFILL_SQL_IDENTIFIER_INVALID');
  return `"${value}"`;
}

function quoteLiteral(value: string | number): string {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('BACKFILL_SQL_VALUE_INVALID');
    return String(value);
  }
  return `'${value.replace(/'/g, "''")}'`;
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

function buildSqlKeysetCondition(spec: TableSpec, cursor: Cursor): string {
  if (spec.cursorColumns.length === 0 || spec.cursorColumns.length !== cursor.length) {
    throw new Error('BACKFILL_CURSOR_INVALID');
  }
  const arms = spec.cursorColumns.map((column, index) => {
    const prefix = spec.cursorColumns
      .slice(0, index)
      .map(
        (prefixColumn, prefixIndex) =>
          `t.${quoteIdentifier(prefixColumn)} = ${quoteLiteral(cursor[prefixIndex])}`
      );
    const greater = `t.${quoteIdentifier(column)} > ${quoteLiteral(cursor[index])}`;
    return prefix.length > 0 ? `(${[...prefix, greater].join(' AND ')})` : greater;
  });
  return `(${arms.join(' OR ')})`;
}

export function buildPgPageSql(
  spec: TableSpec,
  cutoff: Date,
  cursor: Cursor | null,
  pageSize: number
): string {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > BACKFILL_LIMITS.maxPageSize) {
    throw new Error('BACKFILL_PAGE_SIZE_INVALID');
  }
  const where: string[] = [];
  if (spec.timeFilter) {
    where.push(
      `t.${quoteIdentifier(spec.timeFilter.column)} >= ${quoteLiteral(cutoffValue(spec.timeFilter, cutoff))}`
    );
  }
  if (cursor) where.push(buildSqlKeysetCondition(spec, cursor));
  const order = spec.cursorColumns.map((column) => `t.${quoteIdentifier(column)} ASC`).join(', ');
  const cursorProjection = spec.cursorColumns
    .map((column, index) => `t.${quoteIdentifier(column)} AS "k${index}"`)
    .join(', ');
  const cursorOrder = spec.cursorColumns.map((_, index) => `page."k${index}" ASC`).join(', ');
  return `WITH tz AS MATERIALIZED (SELECT set_config('TimeZone', 'UTC', true))
SELECT coalesce(jsonb_agg(page.j ORDER BY ${cursorOrder}), '[]'::jsonb)::text AS payload
FROM (
  SELECT to_jsonb(t.*) AS j, ${cursorProjection}
  FROM ${quoteIdentifier(spec.table)} AS t CROSS JOIN tz
  ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
  ORDER BY ${order}
  LIMIT ${pageSize}
) AS page;`;
}

export function parsePgPageOutput(
  stdout: string,
  pageSize: number,
  maxCliBytes = BACKFILL_LIMITS.maxCliOutputBytes
): { rows: Record<string, unknown>[]; bytes: number } {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > BACKFILL_LIMITS.maxPageSize) {
    throw new Error('BACKFILL_PAGE_SIZE_INVALID');
  }
  const bytes = Buffer.byteLength(stdout, 'utf8');
  if (bytes > maxCliBytes) throw new Error('BACKFILL_CLI_OUTPUT_BYTES_EXCEEDED');
  const outer: unknown = JSON.parse(stdout);
  if (
    !Array.isArray(outer) ||
    outer.length !== 1 ||
    typeof outer[0] !== 'object' ||
    outer[0] === null
  ) {
    throw new Error('BACKFILL_CLI_OUTPUT_SHAPE_INVALID');
  }
  const payload = (outer[0] as { payload?: unknown }).payload;
  if (typeof payload !== 'string') throw new Error('BACKFILL_CLI_OUTPUT_SHAPE_INVALID');
  if (Buffer.byteLength(payload, 'utf8') > BACKFILL_LIMITS.maxPageBytes) {
    throw new Error('BACKFILL_PAGE_BYTES_EXCEEDED');
  }
  const rows: unknown = JSON.parse(payload);
  if (!Array.isArray(rows) || rows.length > pageSize) {
    throw new Error('BACKFILL_PAGE_SHAPE_INVALID');
  }
  if (!rows.every((row) => typeof row === 'object' && row !== null && !Array.isArray(row))) {
    throw new Error('BACKFILL_PAGE_SHAPE_INVALID');
  }
  return { rows: rows as Record<string, unknown>[], bytes };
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
    if (seen.has(key)) throw new Error('BACKFILL_DUPLICATE_CURSOR_KEY');
    if (previous && JSON.stringify(previous) === key) {
      throw new Error('BACKFILL_CURSOR_DID_NOT_ADVANCE');
    }
    seen.add(key);
    last = current;
  }
  if (!last) throw new Error('BACKFILL_CURSOR_INVALID');
  return last;
}

export function createBackfillBudget(startedAt = Date.now()): BackfillBudget {
  return { startedAt, rows: 0, bytes: 0, pages: 0 };
}

export function mapPgBackfillRow(
  row: Record<string, unknown>,
  spec: TableSpec
): Record<string, unknown> {
  const mapped = Object.fromEntries(
    Object.entries(row).filter(([column]) => column !== 'id' && !spec.dropCols.includes(column))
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
  if (!Number.isSafeInteger(page.bytes) || page.bytes < 0) {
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

/** Fetch one bounded, UTC-stable Supabase CLI page. */
export function fetchTablePage(
  spec: TableSpec,
  dbUrl: string,
  cutoff: Date,
  cursor: Cursor | null,
  pageSize: number
): { rows: Record<string, unknown>[]; bytes: number } {
  const sql = buildPgPageSql(spec, cutoff, cursor, pageSize);
  let stdout: string;
  try {
    stdout = execFileSync('supabase', ['db', 'query', '--db-url', dbUrl, '-o', 'json', sql], {
      maxBuffer: BACKFILL_LIMITS.maxCliOutputBytes,
      timeout: BACKFILL_LIMITS.pageTimeoutMs,
      encoding: 'utf8',
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOBUFS') throw new Error('BACKFILL_CLI_OUTPUT_BYTES_EXCEEDED');
    if (code === 'ETIMEDOUT') throw new Error('BACKFILL_PAGE_TIMEOUT');
    throw new Error(`BACKFILL_CLI_PAGE_FAILED${code ? `_${code}` : ''}`);
  }
  return parsePgPageOutput(stdout, pageSize);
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

/** Bounded Turso write retries; logs never include row or credential values. */
async function withRetry<T>(
  label: string,
  fn: () => Promise<T>,
  budget: BackfillBudget
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= BACKFILL_LIMITS.maxWriteAttempts) {
        throw new Error(
          `BACKFILL_TURSO_WRITE_FAILED_${error instanceof Error ? error.name : 'Unknown'}`
        );
      }
      if (Date.now() - budget.startedAt >= BACKFILL_LIMITS.maxRunMs) {
        throw new Error('BACKFILL_RUNTIME_LIMIT_EXCEEDED');
      }
      const delayMs = 250 * 2 ** (attempt - 1);
      console.log(
        `[backfill-pg] retry ${attempt}/${BACKFILL_LIMITS.maxWriteAttempts - 1} for ${label} after ${error instanceof Error ? error.name : 'UnknownError'} — waiting ${delayMs}ms`
      );
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

async function backfillTable(
  spec: TableSpec,
  turso: ReturnType<typeof createClient>,
  dbUrl: string,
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
  let cursor: Cursor | null = null;
  let sql: string | null = null;
  let rowColumns: string[] = [];

  for (;;) {
    assertBackfillCanRead(budget);
    const pageLimit = Math.min(pageSize, BACKFILL_LIMITS.maxTotalRows - budget.rows);
    const page = fetchTablePage(spec, dbUrl, cutoff, cursor, pageLimit);
    recordBackfillPage(budget, page);
    pages += 1;
    bytes += page.bytes;
    const { rows } = page;
    if (rows.length === 0) break;
    const nextCursor = assertCursorPageAdvances(cursor, rows, spec.cursorColumns);
    const mappedRows = rows.map((row) => mapPgBackfillRow(row, spec));

    if (!dryRun) {
      const columns = Object.keys(mappedRows[0]);
      if (!sql || rowColumns.join(',') !== columns.join(',')) {
        rowColumns = columns;
        const placeholders = rowColumns.map(() => '?').join(', ');
        let conflict = '';
        if (spec.upsertRefreshCols && spec.upsertRefreshCols.length > 0) {
          const updates = spec.upsertRefreshCols.map((c) => `${c} = excluded.${c}`).join(', ');
          conflict = ` ON CONFLICT (${spec.conflictKeys.join(', ')}) DO UPDATE SET ${updates}`;
        } else if (spec.conflictKeys.length > 0) {
          conflict = ` ON CONFLICT (${spec.conflictKeys.join(', ')}) DO NOTHING`;
        }
        sql = `INSERT INTO ${spec.table} (${rowColumns.join(', ')}) VALUES (${placeholders})${conflict}`;
      }
      const batch = mappedRows.map((row) => ({
        sql: sql!,
        args: rowColumns.map((c) => toTursoValue(row[c], spec, c)),
      }));
      const results = await withRetry(
        `${spec.table} page@${budget.pages}`,
        () => turso.batch(batch, 'write'),
        budget
      );
      if (results.length !== rows.length) throw new Error('BACKFILL_WRITE_RESULT_COUNT_MISMATCH');
      const inserted = results.reduce((sum, result) => {
        const count = Number(result.rowsAffected ?? 0);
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
  const { dryRun, only, pageSize, lookbackHours } = parsePgBackfillArgs();
  const dbUrl = buildPoolerUrl();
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
      const result = await backfillTable(spec, turso, dbUrl, pageSize, cutoff, budget, dryRun);
      summary[spec.table] = result;
      console.log(
        `[backfill-pg] ${spec.table}: scanned=${result.scanned} copied=${result.copied} skipped(dupes)=${result.skipped} pages=${result.pages} bytes=${result.bytes} in ${((Date.now() - started) / 1000).toFixed(1)}s`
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
    console.error('[backfill-pg] failed:', error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
