import { DurableObject } from 'cloudflare:workers';

import type {
  ApiKeyUsageRecordResult,
  RateLimitDurableObjectStub,
  RateLimitResult,
} from '@/lib/api/middleware/rateLimitStore';
import {
  API_USAGE_HISTOGRAM_BIN_COUNT,
  API_USAGE_MAX_SNAPSHOT_BYTES,
  API_USAGE_MAX_ENDPOINTS_PER_KEY_HOUR,
  flushApiKeyUsageHourlySnapshots,
  getApiKeyUsageD1DatabaseFromEnvironment,
  normalizeApiUsageEndpoint,
  trimApiKeyUsageRetention,
  type ApiUsageD1Database,
  type ApiKeyUsageHourlySnapshot,
  type ApiKeyUsageMetrics,
  type ApiKeyUsageCapacityDropSnapshot,
} from '@/lib/d1/apiKeyUsageRepository';

interface SqlCursor<Row> {
  one(): Row;
  toArray(): Row[];
}

interface SqlStorage {
  exec<Row>(query: string, ...values: Array<string | number>): SqlCursor<Row>;
}

interface DurableObjectStorage {
  sql: SqlStorage;
  getAlarm(): Promise<number | null>;
  setAlarm(time: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

interface DurableObjectStateLike {
  storage: DurableObjectStorage;
}

interface CounterRow {
  count: number;
  reset_time: number;
}

interface NextExpiryRow {
  next_expiry: number | null;
}

interface UsageRow {
  api_key_hash: string;
  hour_start_ms: number;
  metrics_json: string;
}

interface UsageJsonRow {
  metrics_json: string;
}

interface UsageRetryRow {
  enabled: number;
  failure_count: number;
  retry_at: number;
  retention_check_after: number;
}

interface UsageDropRow {
  shard_id: string;
  hour_start_ms: number;
  dropped_count: number;
  warned: number;
}

interface NextUsageRow {
  next_hour_start: number | null;
}

interface RateLimitDurableObjectEnvironment {
  INSIGHT_TIMESERIES?: unknown;
  RATE_LIMITER?: unknown;
}

const MAX_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const CLEANUP_BATCH_SIZE = 1_000;
const USAGE_CLEANUP_BATCH_SIZE = 100;
const USAGE_FLUSH_BATCH_SIZE = 25;
const USAGE_FLUSH_SHARD_SLOT_MS = 40;
const USAGE_FLUSH_INTERVAL_MS = 256 * USAGE_FLUSH_SHARD_SLOT_MS;
const USAGE_LOCAL_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const MAX_PENDING_USAGE_ROWS_PER_SHARD = 128;
const USAGE_RETRY_BASE_MS = 60_000;
const USAGE_RETRY_MAX_MS = 6 * 60 * 60 * 1000;
const USAGE_RETRY_MAX_FAILURE_COUNT = 10;
const USAGE_FLUSH_FAILURE_ALARM_MS = 5 * 60_000;
const MIN_ALARM_RETRY_DELAY_MS = 1_000;
const HOUR_MS = 60 * 60 * 1000;
const MAX_RECORDED_LATENCY_MS = 60 * 60 * 1000;

function latencyBucket(responseTimeMs: number): number {
  return Math.min(API_USAGE_HISTOGRAM_BIN_COUNT - 1, Math.ceil(Math.log2(responseTimeMs + 1)));
}

function parseMetrics(value: string): ApiKeyUsageMetrics {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error('Stored API usage metrics JSON is corrupt');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Stored API usage metrics JSON has an invalid shape');
  }
  const metrics = parsed as Record<string, unknown>;
  if (Object.keys(metrics).length > API_USAGE_MAX_ENDPOINTS_PER_KEY_HOUR) {
    throw new Error('Stored API usage metrics exceed the endpoint bound');
  }
  const result = Object.create(null) as ApiKeyUsageMetrics;
  for (const [endpoint, raw] of Object.entries(metrics)) {
    if (
      normalizeApiUsageEndpoint(endpoint) !== endpoint ||
      endpoint.length > 160 ||
      /[\u0000-\u001f\u007f]/.test(endpoint) ||
      raw === null ||
      typeof raw !== 'object' ||
      Array.isArray(raw)
    ) {
      throw new Error('Stored API usage endpoint aggregate is invalid');
    }
    const value = raw as Record<string, unknown>;
    if (
      !Number.isSafeInteger(value.requests) ||
      !Number.isSafeInteger(value.errors) ||
      !Number.isSafeInteger(value.latencySumMs) ||
      Number(value.requests) < 1 ||
      Number(value.errors) < 0 ||
      Number(value.errors) > Number(value.requests) ||
      Number(value.latencySumMs) < 0 ||
      !Array.isArray(value.latencyHistogram) ||
      value.latencyHistogram.length !== API_USAGE_HISTOGRAM_BIN_COUNT ||
      value.latencyHistogram.some((bin) => !Number.isSafeInteger(bin) || Number(bin) < 0)
    ) {
      throw new Error('Stored API usage endpoint aggregate is invalid');
    }
    result[endpoint] = {
      requests: Number(value.requests),
      errors: Number(value.errors),
      latencySumMs: Number(value.latencySumMs),
      latencyHistogram: value.latencyHistogram.map(Number),
    };
  }
  return result;
}

/** A 256-shard SQLite-backed store. Each key is kept only as a short-lived hash. */
export class RateLimitDurableObject extends DurableObject implements RateLimitDurableObjectStub {
  private readonly state: DurableObjectStateLike;
  private readonly environment: RateLimitDurableObjectEnvironment;
  private d1Database?: ApiUsageD1Database;

  constructor(state: DurableObjectStateLike, environment: unknown) {
    super(state, environment);
    this.state = state;
    this.environment = (environment ?? {}) as RateLimitDurableObjectEnvironment;
    this.state.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS rate_limit_counters (
        key_hash TEXT PRIMARY KEY,
        count INTEGER NOT NULL CHECK (count > 0),
        reset_time INTEGER NOT NULL CHECK (reset_time >= 0)
      )
    `);
    this.state.storage.sql.exec(
      'CREATE INDEX IF NOT EXISTS rate_limit_counters_reset_time_idx ON rate_limit_counters(reset_time)'
    );
    this.state.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS api_key_usage_hourly_local (
        api_key_hash TEXT NOT NULL CHECK (length(api_key_hash) = 64),
        hour_start_ms INTEGER NOT NULL,
        metrics_json TEXT NOT NULL,
        PRIMARY KEY (api_key_hash, hour_start_ms)
      )
    `);
    this.state.storage.sql.exec(
      'CREATE INDEX IF NOT EXISTS api_key_usage_hourly_local_hour_idx ON api_key_usage_hourly_local(hour_start_ms, api_key_hash)'
    );
    this.state.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS api_key_usage_capacity_drops_local (
        shard_id TEXT NOT NULL CHECK (length(shard_id) = 2),
        hour_start_ms INTEGER NOT NULL,
        dropped_count INTEGER NOT NULL DEFAULT 1 CHECK (dropped_count > 0),
        warned INTEGER NOT NULL DEFAULT 1 CHECK (warned IN (0, 1)),
        PRIMARY KEY (shard_id, hour_start_ms)
      )
    `);
    this.state.storage.sql.exec(
      'CREATE INDEX IF NOT EXISTS api_key_usage_capacity_drops_local_hour_idx ON api_key_usage_capacity_drops_local(hour_start_ms, shard_id)'
    );
    this.state.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS api_key_usage_flush_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
        failure_count INTEGER NOT NULL DEFAULT 0,
        retry_at INTEGER NOT NULL DEFAULT 0,
        retention_check_after INTEGER NOT NULL DEFAULT 0
      )
    `);
    this.state.storage.sql.exec(
      'INSERT OR IGNORE INTO api_key_usage_flush_state(id, enabled, failure_count, retry_at, retention_check_after) VALUES(1, 0, 0, 0, 0)'
    );
  }

  async increment(keyHash: string, windowMs: number): Promise<RateLimitResult> {
    if (!/^[a-f0-9]{64}$/.test(keyHash)) throw new Error('Invalid rate-limit key hash');
    if (!Number.isSafeInteger(windowMs) || windowMs < 1 || windowMs > MAX_WINDOW_MS) {
      throw new Error('Invalid rate-limit window');
    }

    const now = Date.now();
    const nextResetTime = now + windowMs;
    const row = this.state.storage.sql
      .exec<CounterRow>(
        `INSERT INTO rate_limit_counters(key_hash, count, reset_time)
         VALUES(?, 1, ?)
         ON CONFLICT(key_hash) DO UPDATE SET
           count = CASE WHEN rate_limit_counters.reset_time < ? THEN 1
                        ELSE rate_limit_counters.count + 1 END,
           reset_time = CASE WHEN rate_limit_counters.reset_time < ? THEN ?
                             ELSE rate_limit_counters.reset_time END
         RETURNING count, reset_time`,
        keyHash,
        nextResetTime,
        now,
        now,
        nextResetTime
      )
      .one();

    if (
      !Number.isSafeInteger(row.count) ||
      row.count < 1 ||
      !Number.isSafeInteger(row.reset_time)
    ) {
      throw new Error('Durable Object returned an invalid rate-limit counter');
    }
    await this.scheduleCleanup(row.reset_time);
    return { count: row.count, resetTime: row.reset_time };
  }

  /**
   * Persist one request into an hour/key aggregate. No request-level row or
   * IP/user-agent field is stored. The current hour is selected in the DO so
   * a closed hour can never be mutated while its absolute snapshot is flushing.
   */
  async recordUsage(
    apiKeyHash: string,
    endpoint: string,
    statusCode: number,
    responseTimeMs: number
  ): Promise<ApiKeyUsageRecordResult> {
    if (!/^[a-f0-9]{64}$/.test(apiKeyHash)) throw new Error('Invalid API key usage hash');
    if (typeof endpoint !== 'string' || endpoint.length < 1 || endpoint.length > 8_192) {
      throw new Error('Invalid API key usage endpoint');
    }
    if (!Number.isSafeInteger(statusCode) || statusCode < 100 || statusCode > 599) {
      throw new Error('Invalid API key usage status code');
    }
    if (!Number.isFinite(responseTimeMs) || responseTimeMs < 0) {
      throw new Error('Invalid API key usage latency');
    }

    const now = Date.now();
    const hourStartMs = Math.floor(now / HOUR_MS) * HOUR_MS;
    const found = this.state.storage.sql
      .exec<UsageJsonRow>(
        `SELECT metrics_json FROM api_key_usage_hourly_local
         WHERE api_key_hash = ? AND hour_start_ms = ?`,
        apiKeyHash,
        hourStartMs
      )
      .toArray()[0];
    if (!found) {
      const pending = this.state.storage.sql
        .exec<{
          pending_rows: number;
        }>('SELECT COUNT(*) AS pending_rows FROM api_key_usage_hourly_local')
        .one();
      if (pending.pending_rows >= MAX_PENDING_USAGE_ROWS_PER_SHARD) {
        const shardId = apiKeyHash.slice(0, 2);
        const drop = this.recordCapacityDrop(shardId, hourStartMs);
        const shardOffset = Number.parseInt(shardId, 16) * USAGE_FLUSH_SHARD_SLOT_MS;
        await this.scheduleCleanup(hourStartMs + HOUR_MS + shardOffset);
        return {
          recorded: false,
          ...(drop.shouldWarn
            ? {
                capacityWarning: {
                  shardId,
                  hourStart: new Date(hourStartMs).toISOString(),
                  droppedCount: drop.droppedCount,
                },
              }
            : {}),
        };
      }
    }
    const metrics = found
      ? parseMetrics(found.metrics_json)
      : (Object.create(null) as ApiKeyUsageMetrics);
    let endpointKey = normalizeApiUsageEndpoint(endpoint);
    const ordinaryEndpointCount = Object.keys(metrics).filter(
      (name) => name !== '__other__'
    ).length;
    if (
      !metrics[endpointKey] &&
      endpointKey !== '__other__' &&
      ordinaryEndpointCount >= API_USAGE_MAX_ENDPOINTS_PER_KEY_HOUR - 1
    ) {
      endpointKey = '__other__';
    }
    const usage = metrics[endpointKey] ?? {
      requests: 0,
      errors: 0,
      latencySumMs: 0,
      latencyHistogram: Array.from({ length: API_USAGE_HISTOGRAM_BIN_COUNT }, () => 0),
    };
    const boundedLatency = Math.min(Math.round(responseTimeMs), MAX_RECORDED_LATENCY_MS);
    usage.requests++;
    if (statusCode >= 500) usage.errors++;
    usage.latencySumMs += boundedLatency;
    usage.latencyHistogram[latencyBucket(boundedLatency)]++;
    if (!Number.isSafeInteger(usage.requests) || !Number.isSafeInteger(usage.latencySumMs)) {
      throw new Error('API key usage aggregate exceeded its numeric bound');
    }
    metrics[endpointKey] = usage;
    const metricsJson = JSON.stringify(metrics);
    if (new TextEncoder().encode(metricsJson).byteLength > API_USAGE_MAX_SNAPSHOT_BYTES) {
      throw new Error('API usage aggregate exceeds its 64 KiB row bound');
    }
    this.state.storage.sql.exec(
      `INSERT INTO api_key_usage_hourly_local(api_key_hash, hour_start_ms, metrics_json)
       VALUES(?, ?, ?)
       ON CONFLICT(api_key_hash, hour_start_ms) DO UPDATE SET metrics_json = excluded.metrics_json`,
      apiKeyHash,
      hourStartMs,
      metricsJson
    );
    this.state.storage.sql.exec(
      'UPDATE api_key_usage_flush_state SET enabled = 1 WHERE id = 1 AND enabled = 0'
    );
    const shardOffset = Number.parseInt(apiKeyHash.slice(0, 2), 16) * USAGE_FLUSH_SHARD_SLOT_MS;
    await this.scheduleCleanup(hourStartMs + HOUR_MS + shardOffset);
    return { recorded: true };
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    this.deleteExpiredBatch(now);
    this.deleteExpiredUsageBatch(now - USAGE_LOCAL_RETENTION_MS);
    this.deleteExpiredUsageDropsBatch(now - USAGE_LOCAL_RETENTION_MS);

    let nextUsageAlarm: number | null = null;
    const retry = this.state.storage.sql
      .exec<UsageRetryRow>(
        'SELECT enabled, failure_count, retry_at, retention_check_after FROM api_key_usage_flush_state WHERE id = 1'
      )
      .one();
    const currentHourStart = Math.floor(now / HOUR_MS) * HOUR_MS;
    const pending = this.state.storage.sql
      .exec<UsageRow>(
        `SELECT api_key_hash, hour_start_ms, metrics_json
         FROM api_key_usage_hourly_local
         WHERE hour_start_ms < ? AND hour_start_ms >= ?
         ORDER BY hour_start_ms ASC, api_key_hash ASC
         LIMIT ${USAGE_FLUSH_BATCH_SIZE}`,
        currentHourStart,
        now - USAGE_LOCAL_RETENTION_MS
      )
      .toArray();
    const pendingDrops = this.state.storage.sql
      .exec<UsageDropRow>(
        `SELECT shard_id, hour_start_ms, dropped_count, warned
         FROM api_key_usage_capacity_drops_local
         WHERE hour_start_ms < ? AND hour_start_ms >= ?
         ORDER BY hour_start_ms ASC, shard_id ASC
         LIMIT ${USAGE_FLUSH_BATCH_SIZE}`,
        currentHourStart,
        now - USAGE_LOCAL_RETENTION_MS
      )
      .toArray();

    const oldestHourStart = Math.min(
      ...pending.map((row) => row.hour_start_ms),
      ...pendingDrops.map((row) => row.hour_start_ms)
    );
    const shardId = pending[0]?.api_key_hash.slice(0, 2) ?? pendingDrops[0]?.shard_id ?? '00';
    const shardOffset = Number.parseInt(shardId, 16) * USAGE_FLUSH_SHARD_SLOT_MS;
    const firstFlushAt = oldestHourStart + HOUR_MS + shardOffset;
    const nextAllowedFlushAt = Math.max(retry.retry_at, firstFlushAt);
    if ((pending.length > 0 || pendingDrops.length > 0) && nextAllowedFlushAt <= now) {
      const snapshots: ApiKeyUsageHourlySnapshot[] = pending.map((row) => ({
        apiKeyHash: row.api_key_hash,
        hourStart: new Date(row.hour_start_ms).toISOString(),
        metricsJson: row.metrics_json,
      }));
      const dropSnapshots: ApiKeyUsageCapacityDropSnapshot[] = pendingDrops.map((row) => ({
        shardId: row.shard_id,
        hourStart: new Date(row.hour_start_ms).toISOString(),
        droppedCount: row.dropped_count,
      }));
      try {
        const writtenRows = await flushApiKeyUsageHourlySnapshots(
          this.getD1Database(),
          snapshots,
          dropSnapshots
        );
        if (pending.length > 0) {
          const placeholders = pending.map(() => '(?, ?, ?)').join(', ');
          const args = pending.flatMap((row) => [
            row.api_key_hash,
            row.hour_start_ms,
            row.metrics_json,
          ]);
          this.state.storage.sql.exec(
            `DELETE FROM api_key_usage_hourly_local
             WHERE (api_key_hash, hour_start_ms, metrics_json) IN (VALUES ${placeholders})`,
            ...args
          );
        }
        if (pendingDrops.length > 0) {
          const placeholders = pendingDrops.map(() => '(?, ?, ?, ?)').join(', ');
          const args = pendingDrops.flatMap((row) => [
            row.shard_id,
            row.hour_start_ms,
            row.dropped_count,
            row.warned,
          ]);
          this.state.storage.sql.exec(
            `DELETE FROM api_key_usage_capacity_drops_local
             WHERE (shard_id, hour_start_ms, dropped_count, warned) IN (VALUES ${placeholders})`,
            ...args
          );
        }
        nextUsageAlarm = now + USAGE_FLUSH_INTERVAL_MS;
        // eslint-disable-next-line no-console -- keep bounded production flush evidence visible at info level.
        console.info('API usage hourly aggregate flush completed', {
          usageRows: snapshots.length,
          capacityDropRows: dropSnapshots.length,
          writtenRows,
          nextFlushAt: new Date(nextUsageAlarm).toISOString(),
        });
        this.state.storage.sql.exec(
          'UPDATE api_key_usage_flush_state SET failure_count = 0, retry_at = ? WHERE id = 1',
          nextUsageAlarm
        );
      } catch {
        const failureCount = Math.min(
          USAGE_RETRY_MAX_FAILURE_COUNT,
          Math.max(0, retry.failure_count) + 1
        );
        const retryDelay = Math.min(
          USAGE_RETRY_BASE_MS * 2 ** (failureCount - 1),
          USAGE_RETRY_MAX_MS
        );
        nextUsageAlarm = now + retryDelay + shardOffset;
        console.error('API usage hourly aggregate flush failed; retry scheduled', {
          usageRows: snapshots.length,
          capacityDropRows: dropSnapshots.length,
          retryAt: new Date(nextUsageAlarm).toISOString(),
        });
        this.state.storage.sql.exec(
          'UPDATE api_key_usage_flush_state SET failure_count = ?, retry_at = ? WHERE id = 1',
          failureCount,
          nextUsageAlarm
        );
      }
    } else if (pending.length > 0 || pendingDrops.length > 0) {
      nextUsageAlarm = nextAllowedFlushAt;
    }

    let retentionRetryAt: number | null = null;
    if (retry.enabled === 1) {
      if (retry.retention_check_after <= now) {
        try {
          const retention = await trimApiKeyUsageRetention(this.getD1Database(), now);
          retentionRetryAt = retention.nextRunAt;
          // eslint-disable-next-line no-console -- this records real cleanup counts for the ops audit trail.
          console.info('API usage retention batch completed', {
            deletedRows: retention.deleted,
            moreDue: retention.moreDue,
            nextRunAt: new Date(retention.nextRunAt).toISOString(),
          });
          this.state.storage.sql.exec(
            'UPDATE api_key_usage_flush_state SET retention_check_after = ? WHERE id = 1',
            retention.nextRunAt
          );
        } catch {
          retentionRetryAt = now + USAGE_FLUSH_FAILURE_ALARM_MS;
          console.error('API usage retention batch failed; retry scheduled', {
            retryAt: new Date(retentionRetryAt).toISOString(),
          });
          this.state.storage.sql.exec(
            'UPDATE api_key_usage_flush_state SET retention_check_after = ? WHERE id = 1',
            retentionRetryAt
          );
        }
      } else {
        retentionRetryAt = retry.retention_check_after;
      }
    }

    const { next_expiry: nextExpiry } = this.state.storage.sql
      .exec<NextExpiryRow>('SELECT MIN(reset_time) AS next_expiry FROM rate_limit_counters')
      .one();

    const { next_hour_start: nextUsageHour } = this.state.storage.sql
      .exec<NextUsageRow>(
        `SELECT MIN(hour_start_ms) AS next_hour_start FROM (
           SELECT hour_start_ms FROM api_key_usage_hourly_local
           UNION ALL
           SELECT hour_start_ms FROM api_key_usage_capacity_drops_local
         )`
      )
      .one();
    if (typeof nextUsageHour === 'number') {
      const usageWake =
        nextUsageHour < currentHourStart
          ? (nextUsageAlarm ?? now + MIN_ALARM_RETRY_DELAY_MS)
          : nextUsageHour + HOUR_MS + shardOffset;
      nextUsageAlarm = nextUsageAlarm === null ? usageWake : Math.min(nextUsageAlarm, usageWake);
    }
    if (retentionRetryAt !== null) {
      nextUsageAlarm =
        nextUsageAlarm === null ? retentionRetryAt : Math.min(nextUsageAlarm, retentionRetryAt);
    }

    const nextAlarm =
      typeof nextExpiry === 'number' && nextUsageAlarm !== null
        ? Math.min(nextExpiry, nextUsageAlarm)
        : typeof nextExpiry === 'number'
          ? nextExpiry
          : nextUsageAlarm;
    if (nextAlarm === null) {
      await this.state.storage.deleteAlarm();
      return;
    }
    await this.state.storage.setAlarm(
      nextAlarm <= now ? now + MIN_ALARM_RETRY_DELAY_MS : nextAlarm
    );
  }

  private async scheduleCleanup(resetTime: number): Promise<void> {
    const alarmTime = await this.state.storage.getAlarm();
    if (alarmTime === null || resetTime < alarmTime) {
      await this.state.storage.setAlarm(resetTime);
    }
  }

  private deleteExpiredBatch(now: number): void {
    this.state.storage.sql.exec(
      `DELETE FROM rate_limit_counters
       WHERE key_hash IN (
         SELECT key_hash FROM rate_limit_counters
         WHERE reset_time < ?
         ORDER BY reset_time
         LIMIT ${CLEANUP_BATCH_SIZE}
       )`,
      now
    );
  }

  private deleteExpiredUsageBatch(cutoff: number): void {
    this.state.storage.sql.exec(
      `DELETE FROM api_key_usage_hourly_local
       WHERE (api_key_hash, hour_start_ms) IN (
         SELECT api_key_hash, hour_start_ms FROM api_key_usage_hourly_local
         WHERE hour_start_ms <= ?
         ORDER BY hour_start_ms
         LIMIT ${USAGE_CLEANUP_BATCH_SIZE}
       )`,
      cutoff
    );
  }

  private deleteExpiredUsageDropsBatch(cutoff: number): void {
    this.state.storage.sql.exec(
      `DELETE FROM api_key_usage_capacity_drops_local
       WHERE (shard_id, hour_start_ms) IN (
         SELECT shard_id, hour_start_ms FROM api_key_usage_capacity_drops_local
         WHERE hour_start_ms <= ?
         ORDER BY hour_start_ms
         LIMIT ${USAGE_CLEANUP_BATCH_SIZE}
       )`,
      cutoff
    );
  }

  private recordCapacityDrop(
    shardId: string,
    hourStartMs: number
  ): { droppedCount: number; shouldWarn: boolean } {
    const existing = this.state.storage.sql
      .exec<{ dropped_count: number; warned: number }>(
        `SELECT dropped_count, warned FROM api_key_usage_capacity_drops_local
         WHERE shard_id = ? AND hour_start_ms = ?`,
        shardId,
        hourStartMs
      )
      .toArray()[0];
    if (!existing) {
      this.state.storage.sql.exec(
        `INSERT INTO api_key_usage_capacity_drops_local
         (shard_id, hour_start_ms, dropped_count, warned) VALUES(?, ?, 1, 1)`,
        shardId,
        hourStartMs
      );
      return { droppedCount: 1, shouldWarn: true };
    }
    if (
      !Number.isSafeInteger(existing.dropped_count) ||
      existing.dropped_count >= Number.MAX_SAFE_INTEGER
    ) {
      throw new Error('API usage dropped counter exceeded its numeric bound');
    }
    const droppedCount = existing.dropped_count + 1;
    this.state.storage.sql.exec(
      `UPDATE api_key_usage_capacity_drops_local
       SET dropped_count = ?, warned = 1 WHERE shard_id = ? AND hour_start_ms = ?`,
      droppedCount,
      shardId,
      hourStartMs
    );
    return { droppedCount, shouldWarn: existing.warned === 0 };
  }

  private getD1Database(): ApiUsageD1Database {
    if (!this.d1Database) {
      this.d1Database = getApiKeyUsageD1DatabaseFromEnvironment(this.environment);
    }
    return this.d1Database;
  }
}
