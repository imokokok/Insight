/**
 * Durable cross-isolate sink for critical fail-closed feed rejections
 * (identity_mismatch and block_mismatch only).
 *
 * Why this exists alongside feedReadTelemetry.ts:
 * - Cloudflare Workers Logs run with head sampling (0.1 on insight-web), so
 *   console.warn alone drops most alerts on sampled-out invocations.
 * - Per-isolate in-memory counters and ring buffers vanish on isolate recycle.
 *
 * Resource guardrails (D1 bills rows read + rows written, and the same D1
 * database hosts the Feed Registry, so telemetry must never exhaust quota):
 * - Instance-local pre-throttle: 10 minutes per (provider, reason) BEFORE any
 *   D1 call. Repeat bursts in one isolate issue zero D1 queries.
 * - Global 10-minute dedupe via one conditional INSERT ... WHERE NOT EXISTS
 *   backed by (provider, reason, created_at_ms): losing checks write 0 rows
 *   and scan ~1 index row. At most 22 keys x 144 windows/day = 3,168 logical
 *   rows/day (~6,336 billed row writes with the single index), ~6.3% of the
 *   100k/day D1 free write limit even in a nonstop 24h all-source outage.
 * - Per-isolate daily attempt cap (50) as a circuit breaker on isolate churn.
 * - Background execution via Cloudflare `waitUntil`, fail-open on every error.
 * - Opportunistic bounded retention cleanup (30 days, max 1,000 rows per run,
 *   at most once per 24h per isolate after a real insert): requires no cron
 *   trigger on the Worker.
 */

export const CRITICAL_SINK_DEDUPE_WINDOW_MS = 10 * 60 * 1_000;
export const CRITICAL_SINK_DAILY_ISOLATE_LIMIT = 50;
export const CRITICAL_SINK_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
export const CRITICAL_SINK_CLEANUP_BATCH_SIZE = 1_000;
export const CRITICAL_SINK_CLEANUP_MIN_INTERVAL_MS = 24 * 60 * 60 * 1_000;
export const CRITICAL_SINK_PERSISTED_REASONS = ['identity_mismatch', 'block_mismatch'] as const;

export type CriticalSinkReason = (typeof CRITICAL_SINK_PERSISTED_REASONS)[number];

export interface FeedCriticalRejectionInput {
  provider: string;
  reason: string;
  atMs: number;
  feedSymbol?: string;
  feedAddress?: string;
}

export interface PersistedCriticalEvent {
  provider: string;
  reason: string;
  createdAtMs: number;
  feedSymbol: string | null;
  feedAddress: string | null;
}

export interface FeedCriticalSinkStatsSnapshot {
  persistedToD1: number;
  suppressedByIsolateThrottle: number;
  dedupedByGlobalWindow: number;
  droppedByDailyBudget: number;
  failedWrites: number;
  lastAttemptAtMs: number | null;
  lastPersistedAtMs: number | null;
  lastCleanupAtMs: number | null;
}

interface CriticalSinkStatement {
  bind(...values: unknown[]): CriticalSinkStatement;
  run(): Promise<{ success?: boolean; meta?: { changes?: number } }>;
  all<T = Record<string, unknown>>(): Promise<{
    success?: boolean;
    results?: T[];
  }>;
}

export interface FeedCriticalSinkD1Database {
  prepare(sql: string): CriticalSinkStatement;
}

interface FeedCriticalSinkRuntime {
  getDatabase: () => FeedCriticalSinkD1Database | null | undefined;
  waitUntil: (promise: Promise<unknown>) => void;
}

export type CriticalSinkScheduleResult =
  | 'scheduled'
  | 'not-critical'
  | 'no-runtime'
  | 'throttled-isolate'
  | 'budget-exhausted';

const CRITICAL_REASON_SET = new Set<string>(CRITICAL_SINK_PERSISTED_REASONS);

const INSERT_DEDUPED_SQL = `INSERT INTO feed_read_critical_events
  (provider, reason, created_at_ms, feed_symbol, feed_address)
SELECT ?, ?, ?, ?, ?
WHERE NOT EXISTS (
  SELECT 1 FROM feed_read_critical_events
  WHERE provider = ? AND reason = ? AND created_at_ms >= ?
)`;

// rowid DESC avoids a temp B-tree sort; the outer LIMIT bounds reads to <= 1,000 oldest rows.
const CLEANUP_EXPIRED_SQL = `DELETE FROM feed_read_critical_events
WHERE rowid IN (
  SELECT rowid FROM feed_read_critical_events
  WHERE created_at_ms < ?
  ORDER BY rowid ASC
  LIMIT ?
)`;

const LIST_RECENT_SQL = `SELECT provider, reason, created_at_ms, feed_symbol, feed_address
FROM feed_read_critical_events
ORDER BY rowid DESC
LIMIT ?`;

let runtime: FeedCriticalSinkRuntime | null = null;
let lastCleanupByIsolateMs = 0;
let dayKeyUtc = '';
let attemptsToday = 0;
let attemptedAtByKey = new Map<string, number>();
let stats: FeedCriticalSinkStatsSnapshot = emptyStats();

function emptyStats(): FeedCriticalSinkStatsSnapshot {
  return {
    persistedToD1: 0,
    suppressedByIsolateThrottle: 0,
    dedupedByGlobalWindow: 0,
    droppedByDailyBudget: 0,
    failedWrites: 0,
    lastAttemptAtMs: null,
    lastPersistedAtMs: null,
    lastCleanupAtMs: null,
  };
}

/** Called once from src/worker.ts with real env.INSIGHT_TIMESERIES and cloudflare:workers waitUntil. */
export function installFeedCriticalSinkRuntime(next: FeedCriticalSinkRuntime | null): void {
  runtime = next;
}

export function getFeedCriticalSinkStatsSnapshot(): FeedCriticalSinkStatsSnapshot {
  return { ...stats };
}

/** Test-only reset of process-local state (does not touch D1 rows). */
export function resetFeedCriticalSinkForTests(): void {
  runtime = null;
  lastCleanupByIsolateMs = 0;
  dayKeyUtc = '';
  attemptsToday = 0;
  attemptedAtByKey = new Map();
  stats = emptyStats();
}

function boundedOrNull(value: string | undefined, maxLength: number): string | null {
  return typeof value === 'string' && value.length > 0 ? value.slice(0, maxLength) : null;
}

/**
 * Synchronous admission control followed by a background, fail-open D1 write.
 * All per-isolate state is mutated before returning so concurrent calls in the
 * same tick cannot race past the throttle or the daily budget.
 */
export function scheduleFeedCriticalRejectionPersistence(
  input: FeedCriticalRejectionInput
): CriticalSinkScheduleResult {
  if (!CRITICAL_REASON_SET.has(input.reason)) return 'not-critical';
  if (!runtime) return 'no-runtime';

  const atMs = Number.isFinite(input.atMs) ? Math.floor(input.atMs) : Date.now();
  const day = new Date(atMs).toISOString().slice(0, 10);
  if (day !== dayKeyUtc) {
    dayKeyUtc = day;
    attemptsToday = 0;
  }
  if (attemptsToday >= CRITICAL_SINK_DAILY_ISOLATE_LIMIT) {
    stats.droppedByDailyBudget += 1;
    return 'budget-exhausted';
  }

  const key = `${input.provider}:${input.reason}`;
  const last = attemptedAtByKey.get(key);
  if (last !== undefined && atMs - last < CRITICAL_SINK_DEDUPE_WINDOW_MS) {
    stats.suppressedByIsolateThrottle += 1;
    return 'throttled-isolate';
  }

  attemptedAtByKey.set(key, atMs);
  attemptsToday += 1;
  stats.lastAttemptAtMs = atMs;

  const provider = input.provider.slice(0, 64);
  const symbol = boundedOrNull(input.feedSymbol, 64);
  const address = boundedOrNull(input.feedAddress, 80);
  const task = persistCriticalEvent({
    provider,
    reason: input.reason,
    atMs,
    symbol,
    address,
  }).catch(() => {
    stats.failedWrites += 1;
  });

  try {
    runtime.waitUntil(task);
  } catch {
    // Outside a Worker request scope waitUntil can throw; task already self-handles errors.
    void task;
  }
  return 'scheduled';
}

async function persistCriticalEvent(params: {
  provider: string;
  reason: string;
  atMs: number;
  symbol: string | null;
  address: string | null;
}): Promise<void> {
  try {
    const database = runtime?.getDatabase();
    if (!database) return;
    const result = await database
      .prepare(INSERT_DEDUPED_SQL)
      .bind(
        params.provider,
        params.reason,
        params.atMs,
        params.symbol,
        params.address,
        params.provider,
        params.reason,
        params.atMs - CRITICAL_SINK_DEDUPE_WINDOW_MS
      )
      .run();

    if (result?.meta?.changes === 0) {
      stats.dedupedByGlobalWindow += 1;
      return;
    }

    stats.persistedToD1 += 1;
    stats.lastPersistedAtMs = params.atMs;

    // Opportunistic, bounded retention cleanup once per 24h per isolate.
    if (params.atMs - lastCleanupByIsolateMs >= CRITICAL_SINK_CLEANUP_MIN_INTERVAL_MS) {
      lastCleanupByIsolateMs = params.atMs;
      try {
        await database
          .prepare(CLEANUP_EXPIRED_SQL)
          .bind(params.atMs - CRITICAL_SINK_RETENTION_MS, CRITICAL_SINK_CLEANUP_BATCH_SIZE)
          .run();
        stats.lastCleanupAtMs = params.atMs;
      } catch {
        // Cleanup failure never affects already-persisted critical rows.
      }
    }
  } catch {
    stats.failedWrites += 1;
  }
}

/** On-demand cross-isolate read for the authenticated ops endpoint. Default GET never calls this. */
export async function listRecentPersistedCriticalEvents(
  limit = 20
): Promise<{ available: boolean; events: PersistedCriticalEvent[] }> {
  const safeLimit = Math.min(Math.max(Math.floor(limit) || 20, 1), 50);
  const database = runtime?.getDatabase();
  if (!database) return { available: false, events: [] };
  try {
    const result = await database.prepare(LIST_RECENT_SQL).bind(safeLimit).all<{
      provider: string;
      reason: string;
      created_at_ms: number;
      feed_symbol: string | null;
      feed_address: string | null;
    }>();
    const rows = Array.isArray(result?.results) ? result.results : [];
    return {
      available: true,
      events: rows.map((row) => ({
        provider: String(row.provider),
        reason: String(row.reason),
        createdAtMs: Number(row.created_at_ms),
        feedSymbol: row.feed_symbol ?? null,
        feedAddress: row.feed_address ?? null,
      })),
    };
  } catch {
    return { available: false, events: [] };
  }
}
