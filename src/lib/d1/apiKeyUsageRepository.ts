export const API_USAGE_HISTOGRAM_BIN_COUNT = 24;
export const API_USAGE_MAX_ENDPOINTS_PER_KEY_HOUR = 32;
export const API_USAGE_MAX_SNAPSHOT_BYTES = 64 * 1024;
export const API_USAGE_D1_FLUSH_ROWS_PER_TABLE = 25;
export const API_USAGE_D1_FLUSH_MAX_ROWS = API_USAGE_D1_FLUSH_ROWS_PER_TABLE * 2;
/** Application-side accounting cap for SQL text plus JSON-serialized bound values. */
export const API_USAGE_D1_FLUSH_MAX_BYTES = 4 * 1024 * 1024;
export const API_USAGE_RETENTION_DAYS = 90;
export const API_USAGE_D1_RETENTION_ROWS_PER_BATCH = 100;
const API_USAGE_D1_RETENTION_MORE_DELAY_MS = 60_000;
const API_USAGE_D1_RETENTION_IDLE_DELAY_MS = 24 * 60 * 60 * 1000;
const API_USAGE_D1_RETENTION_FAILURE_DELAY_MS = 5 * 60_000;
export const API_USAGE_OPS_WINDOW_MAX_ROWS = 10_000;
export const API_USAGE_OPS_WINDOW_MAX_BYTES = 16 * 1024 * 1024;
export const API_USAGE_OPS_PAGE_ROWS = 50;
export const API_USAGE_OPS_MAX_READ_QUERIES =
  Math.ceil((API_USAGE_OPS_WINDOW_MAX_ROWS + 1) / API_USAGE_OPS_PAGE_ROWS) + 1;
export const API_USAGE_USER_WINDOW_MAX_ROWS = 168;
export const API_USAGE_USER_WINDOW_MAX_BYTES = 8 * 1024 * 1024;
export const API_USAGE_USER_PAGE_ROWS = 25;
export const API_USAGE_USER_MAX_READ_QUERIES = Math.ceil(
  (API_USAGE_USER_WINDOW_MAX_ROWS + 1) / API_USAGE_USER_PAGE_ROWS
);
export const API_USAGE_DROPPED_ROW_MAX_BYTES = 128;
export const API_USAGE_D1_BINDING_NAME = 'INSIGHT_TIMESERIES';

export type D1BoundValue = string | number | null | ArrayBuffer | ArrayBufferView;

export interface ApiUsageD1Result<Row = Record<string, unknown>> {
  success: boolean;
  results?: Row[];
  error?: string;
  meta?: { changes?: number };
}

export interface ApiUsageD1PreparedStatement {
  bind(...values: D1BoundValue[]): ApiUsageD1PreparedStatement;
  all<Row = Record<string, unknown>>(): Promise<ApiUsageD1Result<Row>>;
}

export interface ApiUsageD1Database {
  prepare(query: string): ApiUsageD1PreparedStatement;
  batch(
    statements: ApiUsageD1PreparedStatement[]
  ): Promise<ApiUsageD1Result<Record<string, unknown>>[]>;
}

export interface ApiKeyUsageEndpointAggregate {
  requests: number;
  errors: number;
  latencySumMs: number;
  latencyHistogram: number[];
}

export type ApiKeyUsageMetrics = Record<string, ApiKeyUsageEndpointAggregate>;

export interface ApiKeyUsageHourlySnapshot {
  apiKeyHash: string;
  hourStart: string;
  metricsJson: string;
}

export interface ApiKeyUsageCapacityDropSnapshot {
  shardId: string;
  hourStart: string;
  droppedCount: number;
}

export interface ApiKeyUsageHourlyRow extends ApiKeyUsageHourlySnapshot {
  metrics: ApiKeyUsageMetrics;
}

export interface ApiKeyUsageSummary {
  total: number;
  byDate: Array<{ date: string; count: number }>;
  byEndpoint: Array<{ endpoint: string; count: number }>;
}

export interface ApiKeyUsageDroppedWindow {
  droppedCount: number;
  rowsRead: number;
  bytesRead: number;
}

export interface ApiKeyUsageWindowWithDrops {
  rows: ApiKeyUsageHourlyRow[];
  droppedCount: number;
}

export interface ApiKeyUsageRetentionResult {
  deleted: number;
  moreDue: boolean;
  nextRunAt: number;
}

const MAX_ENDPOINT_LENGTH = 160;
const HOUR_MS = 60 * 60 * 1000;
const RETENTION_HOURLY_SQL = `DELETE FROM api_key_usage_hourly
  WHERE rowid IN (
    SELECT rowid FROM api_key_usage_hourly
    WHERE hour_start < ? ORDER BY hour_start ASC LIMIT ?
  )`;
const RETENTION_DROPS_SQL = `DELETE FROM api_key_usage_capacity_drops
  WHERE rowid IN (
    SELECT rowid FROM api_key_usage_capacity_drops
    WHERE hour_start < ? ORDER BY hour_start ASC LIMIT ?
  )`;

/** Retain a static API resource group; path parameters can contain IDs or PII. */
export function normalizeApiUsageEndpoint(endpoint: string): string {
  if (endpoint === '__other__') return endpoint;
  if (!endpoint.startsWith('/') || /[\u0000-\u001f\u007f]/.test(endpoint)) return '__other__';
  const segments = endpoint.split('/').filter(Boolean);
  if (segments.length === 0 || `/${segments.join('/')}` !== endpoint) return '__other__';
  let normalized: string;
  if (segments[0] === 'api') {
    const groupLength = segments[1] === 'v1' ? 3 : 2;
    normalized = `/${segments.slice(0, groupLength).join('/')}`;
  } else if (segments[0] === 'mcp' && segments[1] === 'tools') {
    normalized = '/mcp/tools';
  } else {
    return '__other__';
  }
  return normalized.length <= MAX_ENDPOINT_LENGTH ? normalized : '__other__';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeCount(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new Error(`Invalid API usage aggregate ${field}`);
  }
  return Number(value);
}

export function parseApiKeyUsageMetrics(value: unknown): ApiKeyUsageMetrics {
  let parsed: unknown;
  try {
    parsed = typeof value === 'string' ? JSON.parse(value) : value;
  } catch {
    throw new Error('Invalid API usage metrics payload');
  }
  if (!isRecord(parsed)) throw new Error('Invalid API usage metrics payload');
  const endpointNames = Object.keys(parsed);
  if (endpointNames.length > API_USAGE_MAX_ENDPOINTS_PER_KEY_HOUR) {
    throw new Error('API usage metrics contain too many endpoints');
  }

  const metrics = Object.create(null) as ApiKeyUsageMetrics;
  for (const endpoint of endpointNames) {
    if (
      normalizeApiUsageEndpoint(endpoint) !== endpoint ||
      endpoint.length > MAX_ENDPOINT_LENGTH ||
      /[\u0000-\u001f\u007f]/.test(endpoint)
    ) {
      throw new Error('Invalid API usage endpoint label');
    }
    const raw = parsed[endpoint];
    if (!isRecord(raw) || !Array.isArray(raw.latencyHistogram)) {
      throw new Error('Invalid API usage endpoint aggregate');
    }
    const histogram = raw.latencyHistogram.map((bin) => safeCount(bin, 'histogram bin'));
    if (histogram.length !== API_USAGE_HISTOGRAM_BIN_COUNT) {
      throw new Error('Invalid API usage latency histogram length');
    }
    const requests = safeCount(raw.requests, 'requests');
    const errors = safeCount(raw.errors, 'errors');
    const latencySumMs = safeCount(raw.latencySumMs, 'latency sum');
    if (
      requests < 1 ||
      errors > requests ||
      histogram.reduce((sum, count) => sum + count, 0) !== requests
    ) {
      throw new Error('Inconsistent API usage endpoint aggregate');
    }
    metrics[endpoint] = { requests, errors, latencySumMs, latencyHistogram: histogram };
  }
  return metrics;
}

function validateHour(value: string, label: string): number {
  const milliseconds = Date.parse(value);
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/.test(value) ||
    !Number.isFinite(milliseconds) ||
    new Date(milliseconds).toISOString() !== value
  ) {
    throw new Error(`Invalid API usage ${label}`);
  }
  return milliseconds;
}

function validateWindow(sinceHour: string, throughHour: string): void {
  const sinceMs = validateHour(sinceHour, 'lower bound');
  const throughMs = validateHour(throughHour, 'upper bound');
  if (throughMs <= sinceMs) throw new Error('Invalid API usage upper bound');
}

function validateSnapshot(snapshot: ApiKeyUsageHourlySnapshot): ApiKeyUsageHourlySnapshot {
  if (!/^[a-f0-9]{64}$/.test(snapshot.apiKeyHash)) throw new Error('Invalid API key hash');
  validateHour(snapshot.hourStart, 'hour');
  parseApiKeyUsageMetrics(snapshot.metricsJson);
  if (new TextEncoder().encode(snapshot.metricsJson).byteLength > API_USAGE_MAX_SNAPSHOT_BYTES) {
    throw new Error('API usage snapshot exceeds the 64 KiB row bound');
  }
  return snapshot;
}

function validateCapacityDrop(
  snapshot: ApiKeyUsageCapacityDropSnapshot
): ApiKeyUsageCapacityDropSnapshot {
  if (!/^[a-f0-9]{2}$/.test(snapshot.shardId)) throw new Error('Invalid API usage shard id');
  validateHour(snapshot.hourStart, 'drop hour');
  if (!Number.isSafeInteger(snapshot.droppedCount) || snapshot.droppedCount < 1) {
    throw new Error('Invalid API usage dropped count');
  }
  return snapshot;
}

function d1BindingFromEnvironment(environment: unknown): ApiUsageD1Database {
  if (!isRecord(environment)) throw new Error('API_USAGE_D1_BINDING_UNAVAILABLE');
  const binding = environment[API_USAGE_D1_BINDING_NAME];
  if (
    !isRecord(binding) ||
    typeof binding.prepare !== 'function' ||
    typeof binding.batch !== 'function'
  ) {
    throw new Error('API_USAGE_D1_BINDING_UNAVAILABLE');
  }
  return binding as unknown as ApiUsageD1Database;
}

/** Resolve the future INSIGHT_TIMESERIES Worker binding without reading config or secrets. */
export function getApiKeyUsageD1DatabaseFromEnvironment(environment: unknown): ApiUsageD1Database {
  return d1BindingFromEnvironment(environment);
}

/** Resolve the D1 binding exposed by the Cloudflare Workers runtime. */
export async function getApiKeyUsageD1DatabaseFromWorker(): Promise<ApiUsageD1Database> {
  const workerModule = (await import('cloudflare:workers')) as { env?: unknown };
  return d1BindingFromEnvironment(workerModule.env);
}

interface BoundStatement {
  sql: string;
  values: D1BoundValue[];
}

function buildHourlyStatements(snapshots: readonly ApiKeyUsageHourlySnapshot[]): BoundStatement[] {
  if (snapshots.length > API_USAGE_D1_FLUSH_ROWS_PER_TABLE) {
    throw new Error(`API usage D1 batch exceeds ${API_USAGE_D1_FLUSH_ROWS_PER_TABLE} hourly rows`);
  }
  return snapshots.map((raw) => {
    const snapshot = validateSnapshot(raw);
    return {
      sql: `INSERT INTO api_key_usage_hourly
              (api_key_hash, hour_start, metrics_json, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(api_key_hash, hour_start) DO UPDATE SET
              metrics_json = excluded.metrics_json,
              updated_at = excluded.updated_at`,
      values: [
        snapshot.apiKeyHash,
        snapshot.hourStart,
        snapshot.metricsJson,
        new Date(Date.parse(snapshot.hourStart) + HOUR_MS).toISOString(),
      ],
    };
  });
}

function buildCapacityDropStatements(
  capacityDrops: readonly ApiKeyUsageCapacityDropSnapshot[]
): BoundStatement[] {
  if (capacityDrops.length > API_USAGE_D1_FLUSH_ROWS_PER_TABLE) {
    throw new Error(
      `API usage D1 batch exceeds ${API_USAGE_D1_FLUSH_ROWS_PER_TABLE} capacity-drop rows`
    );
  }
  return capacityDrops.map((raw) => {
    const drop = validateCapacityDrop(raw);
    return {
      sql: `INSERT INTO api_key_usage_capacity_drops
              (shard_id, hour_start, dropped_count, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(shard_id, hour_start) DO UPDATE SET
              dropped_count = excluded.dropped_count,
              updated_at = excluded.updated_at`,
      values: [
        drop.shardId,
        drop.hourStart,
        drop.droppedCount,
        new Date(Date.parse(drop.hourStart) + HOUR_MS).toISOString(),
      ],
    };
  });
}

function applicationBatchBytes(statements: readonly BoundStatement[]): number {
  const encoder = new TextEncoder();
  return statements.reduce(
    (total, statement) =>
      total +
      encoder.encode(statement.sql).byteLength +
      encoder.encode(JSON.stringify(statement.values)).byteLength,
    0
  );
}

/**
 * D1 batch is the transaction boundary for both snapshot tables. D1 commits
 * every statement in order or rolls back the whole batch; a thrown error or an
 * unsuccessful/incomplete result rejects this call so the DO keeps its local
 * backlog. Replays are safe because these statements replace absolute rows.
 */
async function writeSnapshotBatch(
  database: ApiUsageD1Database,
  statements: readonly BoundStatement[]
): Promise<number> {
  if (statements.length === 0) return 0;
  if (statements.length > API_USAGE_D1_FLUSH_MAX_ROWS) {
    throw new Error(`API usage D1 batch exceeds ${API_USAGE_D1_FLUSH_MAX_ROWS} total rows`);
  }
  if (applicationBatchBytes(statements) > API_USAGE_D1_FLUSH_MAX_BYTES) {
    throw new Error('API usage D1 batch exceeds the 4 MiB application byte bound');
  }

  const prepared = statements.map(({ sql, values }) => database.prepare(sql).bind(...values));
  const results = await database.batch(prepared);
  if (
    !Array.isArray(results) ||
    results.length !== prepared.length ||
    results.some((result) => !result || result.success !== true)
  ) {
    throw new Error('API usage D1 batch returned an incomplete or unsuccessful result');
  }
  return results.length;
}

/** Replace absolute closed-hour snapshots; never increment existing totals. */
export async function upsertApiKeyUsageHourlySnapshots(
  database: ApiUsageD1Database,
  snapshots: readonly ApiKeyUsageHourlySnapshot[]
): Promise<number> {
  return writeSnapshotBatch(database, buildHourlyStatements(snapshots));
}

export async function upsertApiKeyUsageCapacityDrops(
  database: ApiUsageD1Database,
  capacityDrops: readonly ApiKeyUsageCapacityDropSnapshot[]
): Promise<number> {
  return writeSnapshotBatch(database, buildCapacityDropStatements(capacityDrops));
}

/**
 * DO alarm entry point: at most 25 hourly plus 25 capacity-drop rows in one
 * D1 batch, so both tables commit atomically before local rows are deleted.
 */
export async function flushApiKeyUsageHourlySnapshots(
  database: ApiUsageD1Database,
  snapshots: readonly ApiKeyUsageHourlySnapshot[],
  capacityDrops: readonly ApiKeyUsageCapacityDropSnapshot[] = []
): Promise<number> {
  const statements = [
    ...buildHourlyStatements(snapshots),
    ...buildCapacityDropStatements(capacityDrops),
  ];
  return writeSnapshotBatch(database, statements);
}

async function d1Rows<Row>(
  database: ApiUsageD1Database,
  sql: string,
  values: D1BoundValue[]
): Promise<Row[]> {
  const result = await database
    .prepare(sql)
    .bind(...values)
    .all<Row>();
  if (result.success !== true) {
    throw new Error(result.error || 'API usage D1 query failed');
  }
  if (!Array.isArray(result.results)) throw new Error('API usage D1 query returned no rows array');
  return result.results;
}

function parseRows(rows: readonly Record<string, unknown>[]): ApiKeyUsageHourlyRow[] {
  return rows.map((row) => {
    const snapshot = {
      apiKeyHash: String(row.api_key_hash),
      hourStart: String(row.hour_start),
      metricsJson: String(row.metrics_json),
    };
    validateSnapshot(snapshot);
    return { ...snapshot, metrics: parseApiKeyUsageMetrics(snapshot.metricsJson) };
  });
}

function serializedUsageRowBytes(row: ApiKeyUsageHourlyRow): number {
  return new TextEncoder().encode(
    JSON.stringify({
      apiKeyHash: row.apiKeyHash,
      hourStart: row.hourStart,
      metricsJson: row.metricsJson,
    })
  ).byteLength;
}

function serializedDropRowBytes(row: ApiKeyUsageCapacityDropSnapshot): number {
  const bytes = new TextEncoder().encode(JSON.stringify(row)).byteLength;
  if (bytes > API_USAGE_DROPPED_ROW_MAX_BYTES) {
    throw new Error('API usage dropped row exceeds its byte bound');
  }
  return bytes;
}

export async function readApiKeyUsageForKey(
  database: ApiUsageD1Database,
  apiKeyHash: string,
  sinceHour: string,
  throughHour: string
): Promise<ApiKeyUsageHourlyRow[]> {
  if (!/^[a-f0-9]{64}$/.test(apiKeyHash)) throw new Error('Invalid API key hash');
  validateWindow(sinceHour, throughHour);

  const rows: ApiKeyUsageHourlyRow[] = [];
  let bytesRead = 0;
  let cursorHour: string | null = null;
  let queries = 0;
  while (true) {
    const pageLimit = Math.min(
      API_USAGE_USER_PAGE_ROWS,
      API_USAGE_USER_WINDOW_MAX_ROWS + 1 - rows.length
    );
    const sql: string =
      cursorHour === null
        ? `SELECT api_key_hash, hour_start, metrics_json
         FROM api_key_usage_hourly
         WHERE api_key_hash = ? AND hour_start >= ? AND hour_start < ?
         ORDER BY hour_start ASC LIMIT ?`
        : `SELECT api_key_hash, hour_start, metrics_json
         FROM api_key_usage_hourly
         WHERE api_key_hash = ? AND hour_start >= ? AND hour_start < ? AND hour_start > ?
         ORDER BY hour_start ASC LIMIT ?`;
    const values: D1BoundValue[] =
      cursorHour === null
        ? [apiKeyHash, sinceHour, throughHour, pageLimit]
        : [apiKeyHash, sinceHour, throughHour, cursorHour, pageLimit];
    const rawPage = await d1Rows<Record<string, unknown>>(database, sql, values);
    queries++;
    if (queries > API_USAGE_USER_MAX_READ_QUERIES) {
      throw new Error('API_USAGE_KEY_QUERY_LIMIT_EXCEEDED');
    }
    for (const raw of rawPage) {
      bytesRead += new TextEncoder().encode(
        JSON.stringify({
          apiKeyHash: String(raw.api_key_hash),
          hourStart: String(raw.hour_start),
          metricsJson: String(raw.metrics_json),
        })
      ).byteLength;
      if (bytesRead > API_USAGE_USER_WINDOW_MAX_BYTES) {
        throw new Error('API_USAGE_KEY_WINDOW_BYTE_LIMIT_EXCEEDED');
      }
    }
    const page = parseRows(rawPage);
    rows.push(...page);
    if (rows.length > API_USAGE_USER_WINDOW_MAX_ROWS) {
      throw new Error('API_USAGE_KEY_WINDOW_LIMIT_EXCEEDED');
    }
    if (page.length < pageLimit) return rows;
    cursorHour = page[page.length - 1].hourStart;
  }
}

export function summarizeApiKeyUsageRows(
  rows: readonly ApiKeyUsageHourlyRow[]
): ApiKeyUsageSummary {
  const dateCounts = new Map<string, number>();
  const endpointCounts = new Map<string, number>();
  let total = 0;
  for (const row of rows) {
    const date = row.hourStart.slice(0, 10);
    for (const [endpoint, aggregate] of Object.entries(row.metrics)) {
      dateCounts.set(date, (dateCounts.get(date) ?? 0) + aggregate.requests);
      endpointCounts.set(endpoint, (endpointCounts.get(endpoint) ?? 0) + aggregate.requests);
      total += aggregate.requests;
    }
  }
  return {
    total,
    byDate: Array.from(dateCounts.entries())
      .map(([date, count]) => ({ date, count }))
      .sort((left, right) => left.date.localeCompare(right.date)),
    byEndpoint: Array.from(endpointCounts.entries())
      .map(([endpoint, count]) => ({ endpoint, count }))
      .sort((left, right) => right.count - left.count),
  };
}

/** Ops reader: 50-row keyset pages and one shared 10,000-row/16 MiB app cap. */
export async function readApiKeyUsageWindow(
  database: ApiUsageD1Database,
  sinceHour: string,
  throughHour: string
): Promise<ApiKeyUsageHourlyRow[]> {
  validateWindow(sinceHour, throughHour);
  const rows: ApiKeyUsageHourlyRow[] = [];
  let totalJsonBytes = 0;
  let cursorHour: string | null = null;
  let cursorHash: string | null = null;
  let queries = 0;
  while (true) {
    const pageLimit = Math.min(
      API_USAGE_OPS_PAGE_ROWS,
      API_USAGE_OPS_WINDOW_MAX_ROWS + 1 - rows.length
    );
    const sql =
      cursorHour === null
        ? `SELECT api_key_hash, hour_start, metrics_json
         FROM api_key_usage_hourly
         WHERE hour_start >= ? AND hour_start < ?
         ORDER BY hour_start ASC, api_key_hash ASC LIMIT ?`
        : `SELECT api_key_hash, hour_start, metrics_json
         FROM api_key_usage_hourly
         WHERE hour_start >= ? AND hour_start < ?
           AND (hour_start > ? OR (hour_start = ? AND api_key_hash > ?))
         ORDER BY hour_start ASC, api_key_hash ASC LIMIT ?`;
    const values: D1BoundValue[] =
      cursorHour === null
        ? [sinceHour, throughHour, pageLimit]
        : [sinceHour, throughHour, cursorHour, cursorHour, cursorHash!, pageLimit];
    const rawPage = await d1Rows<Record<string, unknown>>(database, sql, values);
    queries++;
    if (queries > API_USAGE_OPS_MAX_READ_QUERIES) {
      throw new Error('API_USAGE_WINDOW_QUERY_LIMIT_EXCEEDED');
    }
    for (const row of rawPage) {
      totalJsonBytes += new TextEncoder().encode(
        JSON.stringify({
          apiKeyHash: String(row.api_key_hash),
          hourStart: String(row.hour_start),
          metricsJson: String(row.metrics_json),
        })
      ).byteLength;
      if (totalJsonBytes > API_USAGE_OPS_WINDOW_MAX_BYTES) {
        throw new Error('API_USAGE_WINDOW_BYTE_LIMIT_EXCEEDED');
      }
    }
    const page = parseRows(rawPage);
    rows.push(...page);
    if (rows.length > API_USAGE_OPS_WINDOW_MAX_ROWS) {
      throw new Error('API_USAGE_WINDOW_LIMIT_EXCEEDED');
    }
    if (page.length < pageLimit) return rows;
    const last: ApiKeyUsageHourlyRow = page[page.length - 1];
    cursorHour = last.hourStart;
    cursorHash = last.apiKeyHash;
  }
}

export async function readApiKeyUsageDroppedWindow(
  database: ApiUsageD1Database,
  sinceHour: string,
  throughHour: string,
  maxRows: number,
  maxBytes = API_USAGE_OPS_WINDOW_MAX_BYTES
): Promise<ApiKeyUsageDroppedWindow> {
  validateWindow(sinceHour, throughHour);
  if (
    !Number.isSafeInteger(maxRows) ||
    maxRows < 0 ||
    maxRows > API_USAGE_OPS_WINDOW_MAX_ROWS ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 0
  ) {
    throw new Error('Invalid API usage dropped-window bounds');
  }

  let rowsRead = 0;
  let droppedCount = 0;
  let bytesRead = 0;
  let cursorHour: string | null = null;
  let cursorShard: string | null = null;
  let queries = 0;
  while (true) {
    const pageLimit = Math.min(API_USAGE_OPS_PAGE_ROWS, maxRows + 1 - rowsRead);
    const sql: string =
      cursorHour === null
        ? `SELECT shard_id, hour_start, dropped_count
         FROM api_key_usage_capacity_drops
         WHERE hour_start >= ? AND hour_start < ?
         ORDER BY hour_start ASC, shard_id ASC LIMIT ?`
        : `SELECT shard_id, hour_start, dropped_count
         FROM api_key_usage_capacity_drops
         WHERE hour_start >= ? AND hour_start < ?
           AND (hour_start > ? OR (hour_start = ? AND shard_id > ?))
         ORDER BY hour_start ASC, shard_id ASC LIMIT ?`;
    const values: D1BoundValue[] =
      cursorHour === null
        ? [sinceHour, throughHour, pageLimit]
        : [sinceHour, throughHour, cursorHour, cursorHour, cursorShard!, pageLimit];
    const page: Record<string, unknown>[] = await d1Rows<Record<string, unknown>>(
      database,
      sql,
      values
    );
    queries++;
    if (queries > API_USAGE_OPS_MAX_READ_QUERIES) {
      throw new Error('API_USAGE_WINDOW_QUERY_LIMIT_EXCEEDED');
    }
    rowsRead += page.length;
    if (rowsRead > maxRows) throw new Error('API_USAGE_WINDOW_LIMIT_EXCEEDED');
    for (const row of page) {
      const validated = validateCapacityDrop({
        shardId: String(row.shard_id),
        hourStart: String(row.hour_start),
        droppedCount: safeCount(row.dropped_count, 'dropped count'),
      });
      bytesRead += serializedDropRowBytes(validated);
      if (bytesRead > maxBytes) throw new Error('API_USAGE_WINDOW_BYTE_LIMIT_EXCEEDED');
      droppedCount += validated.droppedCount;
      if (!Number.isSafeInteger(droppedCount)) throw new Error('API usage dropped total overflow');
    }
    if (page.length < pageLimit) return { droppedCount, rowsRead, bytesRead };
    const last: Record<string, unknown> = page[page.length - 1];
    cursorHour = String(last.hour_start);
    cursorShard = String(last.shard_id);
  }
}

export async function readApiKeyUsageWindowWithDrops(
  database: ApiUsageD1Database,
  sinceHour: string,
  throughHour: string
): Promise<ApiKeyUsageWindowWithDrops> {
  const rows = await readApiKeyUsageWindow(database, sinceHour, throughHour);
  const usageBytes = rows.reduce((sum, row) => sum + serializedUsageRowBytes(row), 0);
  if (!Number.isSafeInteger(usageBytes) || usageBytes > API_USAGE_OPS_WINDOW_MAX_BYTES) {
    throw new Error('API_USAGE_WINDOW_BYTE_LIMIT_EXCEEDED');
  }
  const dropped = await readApiKeyUsageDroppedWindow(
    database,
    sinceHour,
    throughHour,
    API_USAGE_OPS_WINDOW_MAX_ROWS - rows.length,
    API_USAGE_OPS_WINDOW_MAX_BYTES - usageBytes
  );
  return { rows, droppedCount: dropped.droppedCount };
}

function validDeletedCount(value: unknown): value is number {
  return (
    Number.isSafeInteger(value) &&
    Number(value) >= 0 &&
    Number(value) <= API_USAGE_D1_RETENTION_ROWS_PER_BATCH
  );
}

/**
 * Database-lease retention run: at most one batch of 100 rows per table per
 * minute while a backlog exists, otherwise one batch per day across all DOs.
 */
export async function trimApiKeyUsageRetention(
  database: ApiUsageD1Database,
  nowMs: number,
  retentionDays = API_USAGE_RETENTION_DAYS
): Promise<ApiKeyUsageRetentionResult> {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error('Invalid retention clock');
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 1 || retentionDays > 365) {
    throw new Error('Invalid API usage retention window');
  }

  const cutoff = new Date(nowMs - retentionDays * 86_400_000).toISOString();
  await database
    .prepare(
      'INSERT OR IGNORE INTO api_key_usage_retention_state (id, cleanup_after_ms) VALUES (1, 0)'
    )
    .bind()
    .all();
  const lease = await d1Rows<{ id: number }>(
    database,
    `UPDATE api_key_usage_retention_state
       SET cleanup_after_ms = ?
       WHERE id = 1 AND cleanup_after_ms <= ?
       RETURNING id`,
    [nowMs + API_USAGE_D1_RETENTION_IDLE_DELAY_MS, nowMs]
  );
  if (lease.length === 0) {
    const current = await d1Rows<{ cleanup_after_ms: unknown }>(
      database,
      'SELECT cleanup_after_ms FROM api_key_usage_retention_state WHERE id = 1',
      []
    );
    const nextRunAt = current[0]?.cleanup_after_ms;
    return {
      deleted: 0,
      moreDue: false,
      nextRunAt:
        Number.isSafeInteger(nextRunAt) && Number(nextRunAt) >= 0
          ? Number(nextRunAt)
          : nowMs + API_USAGE_D1_RETENTION_IDLE_DELAY_MS,
    };
  }

  try {
    const results = await database.batch([
      database.prepare(RETENTION_HOURLY_SQL).bind(cutoff, API_USAGE_D1_RETENTION_ROWS_PER_BATCH),
      database.prepare(RETENTION_DROPS_SQL).bind(cutoff, API_USAGE_D1_RETENTION_ROWS_PER_BATCH),
    ]);
    if (
      !Array.isArray(results) ||
      results.length !== 2 ||
      results.some((result) => !result || result.success !== true)
    ) {
      throw new Error('API usage D1 retention batch failed');
    }
    const hourlyChanges = results[0]!.meta?.changes;
    const dropChanges = results[1]!.meta?.changes;
    if (!validDeletedCount(hourlyChanges) || !validDeletedCount(dropChanges)) {
      throw new Error('API usage D1 retention batch returned an invalid deleted-row count');
    }
    const deleted = hourlyChanges + dropChanges;
    const moreDue =
      hourlyChanges >= API_USAGE_D1_RETENTION_ROWS_PER_BATCH ||
      dropChanges >= API_USAGE_D1_RETENTION_ROWS_PER_BATCH;
    const nextRunAt =
      nowMs +
      (moreDue ? API_USAGE_D1_RETENTION_MORE_DELAY_MS : API_USAGE_D1_RETENTION_IDLE_DELAY_MS);
    await database
      .prepare('UPDATE api_key_usage_retention_state SET cleanup_after_ms = ? WHERE id = 1')
      .bind(nextRunAt)
      .all();
    return { deleted, moreDue, nextRunAt };
  } catch (error) {
    const nextRunAt = nowMs + API_USAGE_D1_RETENTION_FAILURE_DELAY_MS;
    await database
      .prepare('UPDATE api_key_usage_retention_state SET cleanup_after_ms = ? WHERE id = 1')
      .bind(nextRunAt)
      .all()
      .catch(() => undefined);
    throw error;
  }
}
