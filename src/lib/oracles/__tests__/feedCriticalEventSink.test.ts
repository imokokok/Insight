/** @jest-environment node */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  CRITICAL_SINK_DAILY_ISOLATE_LIMIT,
  CRITICAL_SINK_DEDUPE_WINDOW_MS,
  getFeedCriticalSinkStatsSnapshot,
  installFeedCriticalSinkRuntime,
  listRecentPersistedCriticalEvents,
  resetFeedCriticalSinkForTests,
  scheduleFeedCriticalRejectionPersistence,
  type FeedCriticalSinkD1Database,
} from '../feedCriticalEventSink';

class LocalSqliteD1 implements FeedCriticalSinkD1Database {
  insertQueries = 0;
  cleanupQueries = 0;
  selectQueries = 0;

  constructor(private readonly db: DatabaseSync) {}

  prepare(sql: string) {
    const isInsert = /^\s*INSERT\b/i.test(sql);
    const isDelete = /^\s*DELETE\b/i.test(sql);
    if (isInsert) this.insertQueries += 1;
    if (isDelete) this.cleanupQueries += 1;
    const runBound = (params: unknown[]) => ({
      bind: () => runBound(params),
      run: async () => {
        const info = this.db.prepare(sql).run(...(params as never[]));
        return { success: true, meta: { changes: Number(info.changes) } };
      },
      all: async <T>() => ({
        success: true,
        results: this.db.prepare(sql).all(...(params as never[])) as T[],
      }),
    });
    const stmt = runBound([]);
    return {
      bind: (...values: unknown[]) => runBound(values),
      run: () => stmt.run(),
      all: <T>() => stmt.all<T>(),
    };
  }
}

function createHarness() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(
    readFileSync(join(process.cwd(), 'migrations/0177_feed_read_critical_events.sql'), 'utf8')
  );
  const d1 = new LocalSqliteD1(sqlite);
  let tasks: Array<Promise<unknown>> = [];
  const install = () => {
    tasks = [];
    installFeedCriticalSinkRuntime({
      getDatabase: () => d1,
      waitUntil: (promise) => {
        tasks.push(promise);
      },
    });
  };
  install();
  const flush = async () => {
    await Promise.all(tasks);
  };
  const rowCount = () =>
    Number(
      (sqlite.prepare('SELECT COUNT(*) AS c FROM feed_read_critical_events').get() as { c: number })
        .c
    );
  return { sqlite, d1, install, flush, rowCount };
}

describe('feedCriticalEventSink', () => {
  beforeEach(() => {
    resetFeedCriticalSinkForTests();
  });

  afterEach(() => {
    resetFeedCriticalSinkForTests();
  });

  it('migration creates table with a single covering index to bound write cost', () => {
    const { sqlite } = createHarness();
    const indexes = sqlite
      .prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'feed_read_critical_events'"
      )
      .all();
    expect(indexes).toHaveLength(1);
    expect(indexes[0]).toMatchObject({ name: 'feed_read_critical_events_window' });
    sqlite.close();
  });

  it('never touches D1 for non-critical reasons or without runtime', async () => {
    const h = createHarness();
    expect(
      scheduleFeedCriticalRejectionPersistence({
        provider: 'chainlink',
        reason: 'stale_observation',
        atMs: Date.UTC(2026, 11, 26, 1, 0, 0),
      })
    ).toBe('not-critical');
    await h.flush();
    expect(h.d1.insertQueries).toBe(0);

    resetFeedCriticalSinkForTests();
    expect(
      scheduleFeedCriticalRejectionPersistence({
        provider: 'chainlink',
        reason: 'identity_mismatch',
        atMs: Date.now(),
      })
    ).toBe('no-runtime');
    expect(h.rowCount()).toBe(0);
  });

  it('throttles bursts per isolate and dedupes globally across isolates within 10 minutes', async () => {
    const h = createHarness();
    const base = Date.UTC(2026, 11, 26, 1, 0, 0);

    for (let i = 0; i < 100; i++) {
      const result = scheduleFeedCriticalRejectionPersistence({
        provider: 'chainlink',
        reason: 'identity_mismatch',
        atMs: base + i * 1_000,
        feedSymbol: 'ETH/USD',
        feedAddress: '0xabc',
      });
      if (i === 0) expect(result).toBe('scheduled');
      else expect(result).toBe('throttled-isolate');
    }
    await h.flush();
    expect(h.d1.insertQueries).toBe(1);
    expect(h.rowCount()).toBe(1);
    expect(getFeedCriticalSinkStatsSnapshot().persistedToD1).toBe(1);

    // Simulate a brand-new isolate (empty memory) sharing the same production D1.
    resetFeedCriticalSinkForTests();
    h.install();
    const otherReason = scheduleFeedCriticalRejectionPersistence({
      provider: 'chainlink',
      reason: 'block_mismatch',
      atMs: base + 120_000,
    });
    const sameReason = scheduleFeedCriticalRejectionPersistence({
      provider: 'chainlink',
      reason: 'identity_mismatch',
      atMs: base + 180_000,
      feedSymbol: 'ETH/USD',
    });
    expect(otherReason).toBe('scheduled');
    expect(sameReason).toBe('scheduled');
    await h.flush();
    // block_mismatch inserts (new key); second identity_mismatch loses global dedupe and writes 0 rows.
    expect(h.rowCount()).toBe(2);
    expect(getFeedCriticalSinkStatsSnapshot().dedupedByGlobalWindow).toBe(1);

    // Past the 10-minute window a new row is accepted.
    scheduleFeedCriticalRejectionPersistence({
      provider: 'chainlink',
      reason: 'identity_mismatch',
      atMs: base + CRITICAL_SINK_DEDUPE_WINDOW_MS + 200_000,
      feedSymbol: 'BTC/USD',
    });
    await h.flush();
    expect(h.rowCount()).toBe(3);

    const listed = await listRecentPersistedCriticalEvents(10);
    expect(listed.available).toBe(true);
    expect(listed.events).toHaveLength(3);
    expect(listed.events[0].feedSymbol).toBe('BTC/USD');
  });

  it('enforces a per-isolate daily write attempt cap as a circuit breaker', async () => {
    const h = createHarness();
    const base = Date.UTC(2026, 11, 26, 1, 0, 0);
    for (let i = 0; i < CRITICAL_SINK_DAILY_ISOLATE_LIMIT; i++) {
      const r = scheduleFeedCriticalRejectionPersistence({
        provider: 'chainlink',
        reason: 'identity_mismatch',
        atMs: base + i * (CRITICAL_SINK_DEDUPE_WINDOW_MS + 1_000),
      });
      expect(r).toBe('scheduled');
      await h.flush();
    }
    const insertBefore = h.d1.insertQueries;
    const blocked = scheduleFeedCriticalRejectionPersistence({
      provider: 'pyth',
      reason: 'identity_mismatch',
      atMs: base + CRITICAL_SINK_DAILY_ISOLATE_LIMIT * (CRITICAL_SINK_DEDUPE_WINDOW_MS + 1_000),
    });
    await h.flush();
    expect(blocked).toBe('budget-exhausted');
    expect(h.d1.insertQueries).toBe(insertBefore);
    expect(getFeedCriticalSinkStatsSnapshot().droppedByDailyBudget).toBe(1);
  });

  it('deletes expired rows in bounded batches on a real insert without touching recent rows', async () => {
    const h = createHarness();
    const now = Date.UTC(2026, 11, 26, 1, 0, 0);
    const oldMs = now - 31 * 24 * 60 * 60 * 1_000;
    for (let i = 0; i < 3; i++) {
      h.sqlite
        .prepare(
          'INSERT INTO feed_read_critical_events (provider, reason, created_at_ms) VALUES (?, ?, ?)'
        )
        .run('chainlink', 'identity_mismatch', oldMs + i);
    }
    scheduleFeedCriticalRejectionPersistence({
      provider: 'pyth',
      reason: 'block_mismatch',
      atMs: now,
    });
    await h.flush();
    expect(h.d1.cleanupQueries).toBe(1);
    expect(h.rowCount()).toBe(1);
    const recent = await listRecentPersistedCriticalEvents(5);
    expect(recent.events[0]).toMatchObject({ provider: 'pyth', reason: 'block_mismatch' });
  });

  it('fails open when D1 throws or errors and still records failedWrites', async () => {
    const failingDb: FeedCriticalSinkD1Database = {
      prepare: () => ({
        bind() {
          return this;
        },
        run: async () => {
          throw new Error('D1 daily limit exceeded');
        },
        all: async () => ({ success: false, results: [] }),
      }),
    };
    const tasks: Array<Promise<unknown>> = [];
    installFeedCriticalSinkRuntime({
      getDatabase: () => failingDb,
      waitUntil: (p) => {
        tasks.push(p);
      },
    });
    expect(
      scheduleFeedCriticalRejectionPersistence({
        provider: 'chainlink',
        reason: 'block_mismatch',
        atMs: Date.now(),
      })
    ).toBe('scheduled');
    await Promise.all(tasks);
    expect(getFeedCriticalSinkStatsSnapshot().failedWrites).toBe(1);
    expect((await listRecentPersistedCriticalEvents()).available).toBe(true);
  });
});
