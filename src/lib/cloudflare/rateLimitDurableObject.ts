import { DurableObject } from 'cloudflare:workers';

import type {
  RateLimitDurableObjectStub,
  RateLimitResult,
} from '@/lib/api/middleware/rateLimitStore';

interface SqlCursor<Row> {
  one(): Row;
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

const MAX_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const CLEANUP_BATCH_SIZE = 1_000;
const MIN_ALARM_RETRY_DELAY_MS = 1_000;

/** A 256-shard SQLite-backed store. Each key is kept only as a short-lived hash. */
export class RateLimitDurableObject extends DurableObject implements RateLimitDurableObjectStub {
  private readonly state: DurableObjectStateLike;

  constructor(state: DurableObjectStateLike, environment: unknown) {
    super(state, environment);
    this.state = state;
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

  async alarm(): Promise<void> {
    const now = Date.now();
    this.deleteExpiredBatch(now);
    const { next_expiry: nextExpiry } = this.state.storage.sql
      .exec<NextExpiryRow>('SELECT MIN(reset_time) AS next_expiry FROM rate_limit_counters')
      .one();

    if (typeof nextExpiry !== 'number') {
      await this.state.storage.deleteAlarm();
      return;
    }
    await this.state.storage.setAlarm(
      nextExpiry <= now ? now + MIN_ALARM_RETRY_DELAY_MS : nextExpiry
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
}
