import { ensureApiKeyUsageSchema } from './apiKeyUsageSchema';

import type { Client, InValue } from '@libsql/client';

export const API_USAGE_HISTOGRAM_BIN_COUNT = 24;
export const API_USAGE_MAX_ENDPOINTS_PER_KEY_HOUR = 32;
export const API_USAGE_TURSO_BATCH_ROWS = 100;
export const API_USAGE_TURSO_BATCH_BYTES = 256 * 1024;
export const API_USAGE_RETENTION_DAYS = 90;
export const API_USAGE_OPS_WINDOW_MAX_ROWS = 10_000;
export const API_USAGE_OPS_WINDOW_MAX_BYTES = 16 * 1024 * 1024;
export const API_USAGE_OPS_PAGE_ROWS = 50;
// User charts read exactly seven finalized UTC days, excluding the current hour.
export const API_USAGE_USER_WINDOW_MAX_ROWS = 168;
export const API_USAGE_USER_WINDOW_MAX_BYTES = 8 * 1024 * 1024;
export const API_USAGE_USER_PAGE_ROWS = 25;
export const API_USAGE_DROPS_PAGE_ROWS = 100;
export const API_USAGE_MAX_SNAPSHOT_BYTES = 64 * 1024;

const API_USAGE_DROPPED_ROW_MAX_BYTES = 128;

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

/** Retain only a static API resource group; path parameters can contain IDs or PII. */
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

const RETENTION_BATCH_ROWS = 100;
const RETENTION_MORE_DELAY_MS = 60_000;
const RETENTION_IDLE_DELAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_FAILURE_DELAY_MS = 5 * 60_000;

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
  const parsed: unknown = typeof value === 'string' ? JSON.parse(value) : value;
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
      histogram.reduce((sum, n) => sum + n, 0) !== requests
    ) {
      throw new Error('Inconsistent API usage endpoint aggregate');
    }
    metrics[endpoint] = { requests, errors, latencySumMs, latencyHistogram: histogram };
  }
  return metrics;
}

function validateSnapshot(snapshot: ApiKeyUsageHourlySnapshot): ApiKeyUsageHourlySnapshot {
  if (!/^[a-f0-9]{64}$/.test(snapshot.apiKeyHash)) throw new Error('Invalid API key hash');
  const hourMs = Date.parse(snapshot.hourStart);
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/.test(snapshot.hourStart) ||
    !Number.isFinite(hourMs) ||
    new Date(hourMs).toISOString() !== snapshot.hourStart
  ) {
    throw new Error('Invalid API usage hour');
  }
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
  const hourMs = Date.parse(snapshot.hourStart);
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/.test(snapshot.hourStart) ||
    !Number.isFinite(hourMs) ||
    new Date(hourMs).toISOString() !== snapshot.hourStart
  ) {
    throw new Error('Invalid API usage drop hour');
  }
  if (!Number.isSafeInteger(snapshot.droppedCount) || snapshot.droppedCount < 1) {
    throw new Error('Invalid API usage dropped count');
  }
  return snapshot;
}

/**
 * Upserts immutable, already-closed hour snapshots. Each statement replaces
 * the absolute aggregate payload under a stable (key hash, hour) primary key,
 * so replay after a lost acknowledgement cannot double-count requests.
 */
export async function upsertApiKeyUsageHourlySnapshots(
  client: Client,
  snapshots: readonly ApiKeyUsageHourlySnapshot[]
): Promise<number> {
  if (snapshots.length > API_USAGE_TURSO_BATCH_ROWS) {
    throw new Error(`API usage batch exceeds ${API_USAGE_TURSO_BATCH_ROWS} rows`);
  }
  if (snapshots.length === 0) return 0;

  const statements = snapshots.map((raw) => {
    const snapshot = validateSnapshot(raw);
    return {
      sql: `INSERT INTO api_key_usage_hourly
              (api_key_hash, hour_start, metrics_json, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(api_key_hash, hour_start) DO UPDATE SET
              metrics_json = excluded.metrics_json,
              updated_at = excluded.updated_at`,
      args: [
        snapshot.apiKeyHash,
        snapshot.hourStart,
        snapshot.metricsJson,
        new Date(Date.parse(snapshot.hourStart) + 60 * 60 * 1000).toISOString(),
      ],
    } satisfies { sql: string; args: InValue[] };
  });

  let written = 0;
  let batch: typeof statements = [];
  let bytes = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    const results = await client.batch(batch, 'write');
    written += results.length;
    batch = [];
    bytes = 0;
  };

  for (const statement of statements) {
    const encoder = new TextEncoder();
    const rowBytes =
      encoder.encode(statement.sql).byteLength +
      encoder.encode(JSON.stringify(statement.args)).byteLength;
    if (batch.length > 0 && bytes + rowBytes > API_USAGE_TURSO_BATCH_BYTES) await flush();
    batch.push(statement);
    bytes += rowBytes;
    if (batch.length >= API_USAGE_TURSO_BATCH_ROWS) await flush();
  }
  await flush();
  return written;
}

/** Runtime entry point used by DO alarms; schema application is idempotent. */
export async function flushApiKeyUsageHourlySnapshots(
  client: Client,
  snapshots: readonly ApiKeyUsageHourlySnapshot[],
  capacityDrops: readonly ApiKeyUsageCapacityDropSnapshot[] = []
): Promise<number> {
  await ensureApiKeyUsageSchema(client);
  const written = await upsertApiKeyUsageHourlySnapshots(client, snapshots);
  return written + (await upsertApiKeyUsageCapacityDrops(client, capacityDrops));
}

export async function upsertApiKeyUsageCapacityDrops(
  client: Client,
  capacityDrops: readonly ApiKeyUsageCapacityDropSnapshot[]
): Promise<number> {
  if (capacityDrops.length > API_USAGE_TURSO_BATCH_ROWS) {
    throw new Error(`API usage drop batch exceeds ${API_USAGE_TURSO_BATCH_ROWS} rows`);
  }
  if (capacityDrops.length === 0) return 0;

  const statements = capacityDrops.map((raw) => {
    const drop = validateCapacityDrop(raw);
    return {
      sql: `INSERT INTO api_key_usage_capacity_drops
              (shard_id, hour_start, dropped_count, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(shard_id, hour_start) DO UPDATE SET
              dropped_count = excluded.dropped_count,
              updated_at = excluded.updated_at`,
      args: [
        drop.shardId,
        drop.hourStart,
        drop.droppedCount,
        new Date(Date.parse(drop.hourStart) + 60 * 60 * 1000).toISOString(),
      ],
    } satisfies { sql: string; args: InValue[] };
  });

  let written = 0;
  let batch: typeof statements = [];
  let bytes = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    const results = await client.batch(batch, 'write');
    written += results.length;
    batch = [];
    bytes = 0;
  };
  for (const statement of statements) {
    const encoder = new TextEncoder();
    const rowBytes =
      encoder.encode(statement.sql).byteLength +
      encoder.encode(JSON.stringify(statement.args)).byteLength;
    if (batch.length > 0 && bytes + rowBytes > API_USAGE_TURSO_BATCH_BYTES) await flush();
    batch.push(statement);
    bytes += rowBytes;
    if (batch.length >= API_USAGE_TURSO_BATCH_ROWS) await flush();
  }
  await flush();
  return written;
}

async function parseRows(
  rows: readonly Record<string, unknown>[]
): Promise<ApiKeyUsageHourlyRow[]> {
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

function serializedDropRowBytes(row: {
  shardId: string;
  hourStart: string;
  droppedCount: number;
}): number {
  const bytes = new TextEncoder().encode(JSON.stringify(row)).byteLength;
  if (bytes > API_USAGE_DROPPED_ROW_MAX_BYTES) {
    throw new Error('API usage dropped row exceeds its byte bound');
  }
  return bytes;
}

export async function readApiKeyUsageForKey(
  client: Client,
  apiKeyHash: string,
  sinceHour: string,
  throughHour: string
): Promise<ApiKeyUsageHourlyRow[]> {
  if (!/^[a-f0-9]{64}$/.test(apiKeyHash)) throw new Error('Invalid API key hash');
  const sinceMs = Date.parse(sinceHour);
  const throughMs = Date.parse(throughHour);
  const validHour = (value: string, ms: number) =>
    /^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/.test(value) &&
    Number.isFinite(ms) &&
    new Date(ms).toISOString() === value;
  if (!validHour(sinceHour, sinceMs)) throw new Error('Invalid API usage lower bound');
  if (!validHour(throughHour, throughMs) || throughMs <= sinceMs) {
    throw new Error('Invalid API usage upper bound');
  }
  await ensureApiKeyUsageSchema(client);

  const rows: ApiKeyUsageHourlyRow[] = [];
  let bytesRead = 0;
  let cursorHour: string | null = null;
  while (true) {
    const pageLimit = Math.min(
      API_USAGE_USER_PAGE_ROWS,
      API_USAGE_USER_WINDOW_MAX_ROWS + 1 - rows.length
    );
    const result =
      cursorHour === null
        ? await client.execute({
            sql: `SELECT api_key_hash, hour_start, metrics_json
                FROM api_key_usage_hourly
                WHERE api_key_hash = ? AND hour_start >= ? AND hour_start < ?
                ORDER BY hour_start ASC
                LIMIT ?`,
            args: [apiKeyHash, sinceHour, throughHour, pageLimit],
          })
        : await client.execute({
            sql: `SELECT api_key_hash, hour_start, metrics_json
                FROM api_key_usage_hourly
                WHERE api_key_hash = ? AND hour_start >= ? AND hour_start < ? AND hour_start > ?
                ORDER BY hour_start ASC
                LIMIT ?`,
            args: [apiKeyHash, sinceHour, throughHour, cursorHour, pageLimit],
          });
    const rawPage = result.rows as Record<string, unknown>[];
    for (const raw of rawPage) {
      const rawSnapshot = {
        apiKeyHash: String(raw.api_key_hash),
        hourStart: String(raw.hour_start),
        metricsJson: String(raw.metrics_json),
      };
      const rowBytes = new TextEncoder().encode(JSON.stringify(rawSnapshot)).byteLength;
      bytesRead += rowBytes;
      if (bytesRead > API_USAGE_USER_WINDOW_MAX_BYTES) {
        throw new Error('API_USAGE_KEY_WINDOW_BYTE_LIMIT_EXCEEDED');
      }
    }
    const page = await parseRows(rawPage);
    rows.push(...page);
    if (rows.length > API_USAGE_USER_WINDOW_MAX_ROWS) {
      throw new Error('API_USAGE_KEY_WINDOW_LIMIT_EXCEEDED');
    }
    if (page.length < pageLimit) return rows;
    cursorHour = page[page.length - 1].hourStart;
  }
}

/** Preserve the user chart's totals/date/endpoint contract from hourly rows. */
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
      .sort((a, b) => a.date.localeCompare(b.date)),
    byEndpoint: Array.from(endpointCounts.entries())
      .map(([endpoint, count]) => ({ endpoint, count }))
      .sort((a, b) => b.count - a.count),
  };
}

/** Keyset-paginated window read; every SQL request returns at most 500 rows. */
export async function readApiKeyUsageWindow(
  client: Client,
  sinceHour: string,
  throughHour: string,
  pageSize = API_USAGE_OPS_PAGE_ROWS
): Promise<ApiKeyUsageHourlyRow[]> {
  const sinceMs = Date.parse(sinceHour);
  const throughMs = Date.parse(throughHour);
  const validHour = (value: string, ms: number) =>
    /^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/.test(value) &&
    Number.isFinite(ms) &&
    new Date(ms).toISOString() === value;
  if (!validHour(sinceHour, sinceMs)) throw new Error('Invalid API usage lower bound');
  if (!validHour(throughHour, throughMs) || throughMs <= sinceMs) {
    throw new Error('Invalid API usage upper bound');
  }
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > API_USAGE_OPS_PAGE_ROWS) {
    throw new Error(`API usage page size must be between 1 and ${API_USAGE_OPS_PAGE_ROWS}`);
  }
  await ensureApiKeyUsageSchema(client);

  const rows: ApiKeyUsageHourlyRow[] = [];
  let totalJsonBytes = 0;
  let cursorHour: string | null = null;
  let cursorHash: string | null = null;
  while (true) {
    // Read at most one sentinel row above the total cap. That distinguishes a
    // complete window of exactly 10,000 rows from a truncated larger window.
    const pageLimit = Math.min(pageSize, API_USAGE_OPS_WINDOW_MAX_ROWS + 1 - rows.length);
    const result =
      cursorHour === null
        ? await client.execute({
            sql: `SELECT api_key_hash, hour_start, metrics_json
                FROM api_key_usage_hourly
                WHERE hour_start >= ? AND hour_start < ?
                ORDER BY hour_start ASC, api_key_hash ASC
                LIMIT ?`,
            args: [sinceHour, throughHour, pageLimit],
          })
        : await client.execute({
            sql: `SELECT api_key_hash, hour_start, metrics_json
                FROM api_key_usage_hourly
                WHERE hour_start >= ? AND hour_start < ?
                  AND (hour_start > ? OR (hour_start = ? AND api_key_hash > ?))
                ORDER BY hour_start ASC, api_key_hash ASC
                LIMIT ?`,
            args: [sinceHour, throughHour, cursorHour, cursorHour, cursorHash, pageLimit],
          });
    const rawPage = result.rows as Record<string, unknown>[];
    for (const row of rawPage) {
      const bytes = new TextEncoder().encode(
        JSON.stringify({
          apiKeyHash: String(row.api_key_hash),
          hourStart: String(row.hour_start),
          metricsJson: String(row.metrics_json),
        })
      ).byteLength;
      totalJsonBytes += bytes;
      if (totalJsonBytes > API_USAGE_OPS_WINDOW_MAX_BYTES) {
        throw new Error('API_USAGE_WINDOW_BYTE_LIMIT_EXCEEDED');
      }
    }
    const page = await parseRows(rawPage);
    rows.push(...page);
    if (rows.length > API_USAGE_OPS_WINDOW_MAX_ROWS) {
      throw new Error('API_USAGE_WINDOW_LIMIT_EXCEEDED');
    }
    if (page.length < pageLimit) return rows;
    const last = page[page.length - 1];
    cursorHour = last.hourStart;
    cursorHash = last.apiKeyHash;
  }
}

/**
 * Read shard/hour drop rows with a caller-supplied share of the ops window
 * cap. The ops caller subtracts API key-hour rows so both tables share one
 * explicit 10,000-row bound.
 */
export async function readApiKeyUsageDroppedWindow(
  client: Client,
  sinceHour: string,
  throughHour: string,
  maxRows: number,
  maxBytes = API_USAGE_OPS_WINDOW_MAX_BYTES,
  pageSize = API_USAGE_DROPS_PAGE_ROWS
): Promise<ApiKeyUsageDroppedWindow> {
  const sinceMs = Date.parse(sinceHour);
  const throughMs = Date.parse(throughHour);
  const validHour = (value: string, ms: number) =>
    /^\d{4}-\d{2}-\d{2}T\d{2}:00:00\.000Z$/.test(value) &&
    Number.isFinite(ms) &&
    new Date(ms).toISOString() === value;
  if (!validHour(sinceHour, sinceMs)) throw new Error('Invalid API usage lower bound');
  if (!validHour(throughHour, throughMs) || throughMs <= sinceMs) {
    throw new Error('Invalid API usage upper bound');
  }
  if (
    !Number.isSafeInteger(maxRows) ||
    maxRows < 0 ||
    maxRows > API_USAGE_OPS_WINDOW_MAX_ROWS ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 0 ||
    !Number.isSafeInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > API_USAGE_DROPS_PAGE_ROWS
  ) {
    throw new Error('Invalid API usage dropped-window bounds');
  }
  await ensureApiKeyUsageSchema(client);

  let rowsRead = 0;
  let droppedCount = 0;
  let bytesRead = 0;
  let cursorHour: string | null = null;
  let cursorShard: string | null = null;
  while (true) {
    const pageLimit = Math.min(pageSize, maxRows + 1 - rowsRead);
    const result =
      cursorHour === null
        ? await client.execute({
            sql: `SELECT shard_id, hour_start, dropped_count
                FROM api_key_usage_capacity_drops
                WHERE hour_start >= ? AND hour_start < ?
                ORDER BY hour_start ASC, shard_id ASC
                LIMIT ?`,
            args: [sinceHour, throughHour, pageLimit],
          })
        : await client.execute({
            sql: `SELECT shard_id, hour_start, dropped_count
                FROM api_key_usage_capacity_drops
                WHERE hour_start >= ? AND hour_start < ?
                  AND (hour_start > ? OR (hour_start = ? AND shard_id > ?))
                ORDER BY hour_start ASC, shard_id ASC
                LIMIT ?`,
            args: [sinceHour, throughHour, cursorHour, cursorHour, cursorShard, pageLimit],
          });
    const page = result.rows as Record<string, unknown>[];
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
    const last = page[page.length - 1];
    cursorHour = String(last.hour_start);
    cursorShard = String(last.shard_id);
  }
}

/** Read both tables under one shared ops row and serialized-byte budget. */
export async function readApiKeyUsageWindowWithDrops(
  client: Client,
  sinceHour: string,
  throughHour: string
): Promise<ApiKeyUsageWindowWithDrops> {
  const rows = await readApiKeyUsageWindow(client, sinceHour, throughHour);
  const usageBytes = rows.reduce((sum, row) => sum + serializedUsageRowBytes(row), 0);
  if (!Number.isSafeInteger(usageBytes) || usageBytes > API_USAGE_OPS_WINDOW_MAX_BYTES) {
    throw new Error('API_USAGE_WINDOW_BYTE_LIMIT_EXCEEDED');
  }
  const dropped = await readApiKeyUsageDroppedWindow(
    client,
    sinceHour,
    throughHour,
    API_USAGE_OPS_WINDOW_MAX_ROWS - rows.length,
    API_USAGE_OPS_WINDOW_MAX_BYTES - usageBytes
  );
  return { rows, droppedCount: dropped.droppedCount };
}

/**
 * A database lease limits retention work to one bounded delete batch per
 * minute while a backlog exists, otherwise one batch per day across all DOs.
 */
export async function trimApiKeyUsageRetention(
  client: Client,
  nowMs: number,
  retentionDays = API_USAGE_RETENTION_DAYS
): Promise<ApiKeyUsageRetentionResult> {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error('Invalid retention clock');
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 1 || retentionDays > 365) {
    throw new Error('Invalid API usage retention window');
  }
  await ensureApiKeyUsageSchema(client);
  const cutoff = new Date(nowMs - retentionDays * 86_400_000).toISOString();
  await client.execute(
    `INSERT OR IGNORE INTO api_key_usage_retention_state (id, cleanup_after_ms) VALUES (1, 0)`
  );
  const lease = await client.execute({
    sql: `UPDATE api_key_usage_retention_state
          SET cleanup_after_ms = ?
          WHERE id = 1 AND cleanup_after_ms <= ?
          RETURNING id`,
    args: [nowMs + RETENTION_IDLE_DELAY_MS, nowMs],
  });
  if (lease.rows.length === 0) {
    const current = await client.execute(
      'SELECT cleanup_after_ms FROM api_key_usage_retention_state WHERE id = 1'
    );
    return {
      deleted: 0,
      moreDue: false,
      nextRunAt: Number(current.rows[0]?.cleanup_after_ms ?? nowMs + RETENTION_IDLE_DELAY_MS),
    };
  }

  try {
    const usageDeletion = await client.execute({
      sql: `DELETE FROM api_key_usage_hourly
            WHERE rowid IN (
              SELECT rowid FROM api_key_usage_hourly
              WHERE hour_start < ?
              ORDER BY hour_start ASC
              LIMIT ?
            )`,
      args: [cutoff, RETENTION_BATCH_ROWS],
    });
    const dropDeletion = await client.execute({
      sql: `DELETE FROM api_key_usage_capacity_drops
            WHERE rowid IN (
              SELECT rowid FROM api_key_usage_capacity_drops
              WHERE hour_start < ?
              ORDER BY hour_start ASC
              LIMIT ?
            )`,
      args: [cutoff, RETENTION_BATCH_ROWS],
    });
    const usageDeleted = Number(usageDeletion.rowsAffected ?? 0);
    const dropsDeleted = Number(dropDeletion.rowsAffected ?? 0);
    const deleted = usageDeleted + dropsDeleted;
    const moreDue = usageDeleted >= RETENTION_BATCH_ROWS || dropsDeleted >= RETENTION_BATCH_ROWS;
    const nextRunAt = nowMs + (moreDue ? RETENTION_MORE_DELAY_MS : RETENTION_IDLE_DELAY_MS);
    await client.execute({
      sql: 'UPDATE api_key_usage_retention_state SET cleanup_after_ms = ? WHERE id = 1',
      args: [nextRunAt],
    });
    return { deleted, moreDue, nextRunAt };
  } catch (error) {
    const nextRunAt = nowMs + RETENTION_FAILURE_DELAY_MS;
    await client.execute({
      sql: 'UPDATE api_key_usage_retention_state SET cleanup_after_ms = ? WHERE id = 1',
      args: [nextRunAt],
    });
    throw error;
  }
}
