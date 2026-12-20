import {
  calculateD1ReputationScore,
  insertReputationHistory,
  installReputationD1BindingResolver,
  isReputationD1Enabled,
  persistReputationD1Batch,
  readReputationWindow,
  resolveReputationD1Binding,
  trimReputationD1History,
  type ReputationD1Database,
  type ReputationD1HistoryRow,
  type ReputationD1Score,
} from '../reputationRepository';

const SLOT = '2026-12-20T00:00:00.000Z';

interface StoredHistoryRow extends ReputationD1HistoryRow {
  id: number;
}

/**
 * Minimal in-memory D1 emulation. Dispatches on the statement text the
 * repository issues, applies the same conflict/retention semantics, and
 * records meta.changes the way the real HTTP binding does.
 */
function fakeD1() {
  const history = new Map<string, StoredHistoryRow>();
  const scores = new Map<string, ReputationD1Score>();
  let nextId = 1;
  let trimCalls = 0;
  const applyScore = (bound: unknown[]) => {
    const [
      provider,
      overall_score,
      accuracy_score,
      uptime_percentage,
      avg_latency_ms,
      avg_deviation_pct,
      reliability_score,
      freshness_score,
      total_queries,
      failed_queries,
      supported_symbols_count,
      supported_chains_count,
      last_calculated_at,
    ] = bound as [string, ...number[], string];
    const existing = scores.get(provider);
    if (existing && !(last_calculated_at > existing.last_calculated_at)) {
      return { success: true, meta: { changes: 0 } };
    }
    scores.set(provider, {
      provider,
      overall_score,
      accuracy_score,
      uptime_percentage,
      avg_latency_ms,
      avg_deviation_pct,
      reliability_score,
      freshness_score,
      total_queries,
      failed_queries,
      supported_symbols_count,
      supported_chains_count,
      last_calculated_at,
    });
    return { success: true, meta: { changes: 1 } };
  };
  const db = {
    prepare(sql: string) {
      let bound: unknown[] = [];
      const statement = {
        bind(...values: unknown[]) {
          bound = values;
          return statement;
        },
        async run() {
          if (sql.includes('INSERT INTO reputation_d1_history')) {
            const rows = JSON.parse(bound[1] as string) as ReputationD1HistoryRow[];
            let changes = 0;
            for (const row of rows) {
              const key = `${row.snapshot_time}|${row.provider}|${row.symbol}`;
              if (history.has(key)) continue;
              // SQLite JSON storage: json_extract maps true/false to 1/0 and
              // the INTEGER column round-trips booleans as integers.
              history.set(key, { ...row, is_success: row.is_success ? 1 : 0, id: nextId++ });
              changes++;
            }
            return { success: true, meta: { changes } };
          }
          if (sql.includes('INSERT INTO reputation_d1_scores')) return applyScore(bound);
          if (sql.includes('DELETE FROM reputation_d1_history')) {
            trimCalls++;
            const cutoff = bound[0] as string;
            let changes = 0;
            for (const [key, row] of [...history.entries()]) {
              if (row.snapshot_time < cutoff) {
                history.delete(key);
                changes++;
              }
            }
            return { success: true, meta: { changes } };
          }
          throw new Error(`Unexpected statement: ${sql}`);
        },
        async all<T = Record<string, unknown>>() {
          if (sql.includes('FROM reputation_d1_scores WHERE provider')) {
            const row = scores.get(bound[0] as string);
            return { success: true, results: row ? [row] : [] } as { results: T[]; success: true };
          }
          if (sql.includes('FROM reputation_d1_scores ORDER BY')) {
            return { success: true, results: [...scores.values()] } as {
              results: T[];
              success: true;
            };
          }
          if (sql.includes('FROM reputation_d1_history WHERE provider')) {
            const [provider, since, through] = bound as [string, string, string];
            const results = [...history.values()]
              .filter(
                (row) =>
                  row.provider === provider &&
                  row.snapshot_time >= since &&
                  row.snapshot_time <= through
              )
              .sort(
                (left, right) =>
                  right.snapshot_time.localeCompare(left.snapshot_time) || right.id - left.id
              )
              .slice(0, 5001);
            return { success: true, results } as { results: T[]; success: true };
          }
          throw new Error(`Unexpected statement: ${sql}`);
        },
      };
      return statement;
    },
  } as unknown as ReputationD1Database;
  return { db, history, scores, trimCalls: () => trimCalls };
}

function historyRow(overrides: Partial<ReputationD1HistoryRow> = {}): ReputationD1HistoryRow {
  return {
    provider: 'chainlink',
    symbol: 'BTC',
    price: 50000,
    consensus_price: 50000,
    deviation_pct: 0.1,
    latency_ms: 120,
    confidence: 0.9,
    data_age_seconds: 30,
    is_success: true,
    error_message: null,
    failure_mode: 'none',
    signal_vector: null,
    consensus_context: null,
    snapshot_time: SLOT,
    ...overrides,
  };
}

function policy(overrides: Record<string, unknown> = {}) {
  return {
    provider: 'chainlink',
    latencyBaseline: 1200,
    supportedSymbolsCount: 9,
    supportedChainsCount: 6,
    ...overrides,
  };
}

describe('reputation D1 repository', () => {
  describe('mode flag', () => {
    const previous = process.env.REPUTATION_STORAGE;
    afterEach(() => {
      if (previous === undefined) delete process.env.REPUTATION_STORAGE;
      else process.env.REPUTATION_STORAGE = previous;
    });

    it('is disabled unless REPUTATION_STORAGE selects a mode', () => {
      delete process.env.REPUTATION_STORAGE;
      expect(isReputationD1Enabled()).toBe(false);
      process.env.REPUTATION_STORAGE = 'legacy';
      expect(isReputationD1Enabled()).toBe(false);
    });

    it('enables only the d1 mode and rejects unknown modes', () => {
      process.env.REPUTATION_STORAGE = 'd1';
      expect(isReputationD1Enabled()).toBe(true);
      process.env.REPUTATION_STORAGE = 'sqlite';
      expect(() => isReputationD1Enabled()).toThrow('REPUTATION_STORAGE_MODE_INVALID');
    });
  });

  describe('binding resolver', () => {
    afterEach(() => {
      installReputationD1BindingResolver(() => null);
    });

    it('rejects when no resolver is installed', async () => {
      installReputationD1BindingResolver(() => null);
      await expect(resolveReputationD1Binding()).rejects.toThrow(
        'REPUTATION_D1_BINDING_UNAVAILABLE'
      );
    });

    it('rejects a binding without prepare', async () => {
      installReputationD1BindingResolver(() => ({ nope: true }));
      await expect(resolveReputationD1Binding()).rejects.toThrow(
        'REPUTATION_D1_BINDING_UNAVAILABLE'
      );
    });

    it('resolves the installed binding', async () => {
      const { db } = fakeD1();
      installReputationD1BindingResolver(() => db);
      await expect(resolveReputationD1Binding()).resolves.toBe(db);
    });
  });

  describe('insertReputationHistory', () => {
    it('inserts valid rows and reports the inserted count', async () => {
      const { db, history } = fakeD1();
      const inserted = await insertReputationHistory(db, [
        historyRow(),
        historyRow({ provider: 'pyth', symbol: 'ETH' }),
      ]);
      expect(inserted).toBe(2);
      expect(history.size).toBe(2);
    });

    it('replays the same slot idempotently with zero inserts', async () => {
      const { db } = fakeD1();
      const rows = [historyRow(), historyRow({ provider: 'pyth', symbol: 'ETH' })];
      expect(await insertReputationHistory(db, rows)).toBe(2);
      expect(await insertReputationHistory(db, rows)).toBe(0);
    });

    it('rejects rows spanning multiple snapshot slots', async () => {
      const { db } = fakeD1();
      await expect(
        insertReputationHistory(db, [
          historyRow(),
          historyRow({ snapshot_time: '2026-12-20T00:05:00.000Z' }),
        ])
      ).rejects.toThrow('REPUTATION_D1_HISTORY_INVALID');
    });

    it('rejects duplicate provider/symbol keys inside one batch', async () => {
      const { db } = fakeD1();
      await expect(insertReputationHistory(db, [historyRow(), historyRow()])).rejects.toThrow(
        'REPUTATION_D1_HISTORY_INVALID'
      );
    });

    it('rejects more than 500 rows in one slot', async () => {
      const { db } = fakeD1();
      const rows = Array.from({ length: 501 }, (_, index) => historyRow({ symbol: `SYM${index}` }));
      await expect(insertReputationHistory(db, rows)).rejects.toThrow(
        'REPUTATION_D1_HISTORY_LIMIT'
      );
    });

    it('rejects rows failing field validation', async () => {
      const { db } = fakeD1();
      await expect(
        insertReputationHistory(db, [historyRow({ provider: 'bad provider!' })])
      ).rejects.toThrow('REPUTATION_D1_HISTORY_INVALID');
      await expect(
        insertReputationHistory(db, [historyRow({ snapshot_time: '2026-12-20 00:00:00' })])
      ).rejects.toThrow('REPUTATION_D1_HISTORY_INVALID');
    });
  });

  describe('calculateD1ReputationScore', () => {
    it('aggregates a synthetic window with the legacy formula shapes', async () => {
      const { db } = fakeD1();
      await insertReputationHistory(db, [
        historyRow({ symbol: 'BTC', deviation_pct: 0, latency_ms: 100 }),
        historyRow({ symbol: 'ETH', deviation_pct: 0, latency_ms: 140 }),
      ]);
      const score = await calculateD1ReputationScore(db, 'chainlink', {
        now: new Date(SLOT),
        latencyBaseline: 1200,
        supportedSymbolsCount: 9,
        supportedChainsCount: 6,
      });
      expect(score.provider).toBe('chainlink');
      // Both rows are successful consensus rows with zero deviation, so the
      // accuracy base is 100 and the consistency bonus needs >= 5 samples.
      expect(score.accuracy_score).toBe(100);
      expect(score.reliability_score).toBe(100);
      expect(score.uptime_percentage).toBe(100);
      expect(score.avg_latency_ms).toBe(120);
      expect(score.avg_deviation_pct).toBe(0);
      // freshness: data_age 30s -> 100 - min(30/60*4, 90) = 98
      expect(score.freshness_score).toBe(98);
      expect(score.total_queries).toBe(2);
      expect(score.failed_queries).toBe(0);
      expect(score.overall_score).toBeGreaterThanOrEqual(0);
      expect(score.overall_score).toBeLessThanOrEqual(100);
      expect(score.last_calculated_at).toBe(SLOT);
    });

    it('counts failures toward uptime and keeps latency at zero when unknown', async () => {
      const { db } = fakeD1();
      await insertReputationHistory(db, [
        historyRow({ symbol: 'BTC', is_success: true, latency_ms: null, consensus_price: null }),
        historyRow({ symbol: 'ETH', is_success: false, latency_ms: null, price: null }),
      ]);
      const score = await calculateD1ReputationScore(db, 'chainlink', {
        now: new Date(SLOT),
        latencyBaseline: 1200,
        supportedSymbolsCount: 9,
        supportedChainsCount: 6,
      });
      expect(score.uptime_percentage).toBe(50);
      expect(score.avg_latency_ms).toBe(0);
      // No consensus rows -> the v4 default accuracy of 85 applies.
      expect(score.accuracy_score).toBe(85);
    });

    it('rejects an unbounded window larger than 5000 rows', async () => {
      const { db } = fakeD1();
      // Seed 5001 rows directly to bypass the 500-row batch limit.
      for (let offset = 0; offset < 5001; offset += 500) {
        const batch = Array.from({ length: Math.min(500, 5001 - offset) }, (_, index) =>
          historyRow({ symbol: `S${offset + index}` })
        );
        await insertReputationHistory(db, batch);
      }
      await expect(
        readReputationWindow(db, 'chainlink', '2026-12-13T00:00:00.000Z', SLOT)
      ).rejects.toThrow('REPUTATION_D1_WINDOW_UNAVAILABLE');
    });
  });

  describe('persistReputationD1Batch', () => {
    it('persists one slot idempotently and scores every provider', async () => {
      const { db, history, scores } = fakeD1();
      const rows = [
        historyRow({ provider: 'chainlink' }),
        historyRow({ provider: 'pyth', symbol: 'BTC' }),
      ];
      const policies = [policy(), policy({ provider: 'pyth', latencyBaseline: 1000 })];
      const first = await persistReputationD1Batch(db, rows, policies, new Date(SLOT));
      expect(first.inserted).toBe(2);
      expect(first.scored).toBe(2);
      expect(history.size).toBe(2);
      expect(scores.size).toBe(2);
      expect(scores.get('chainlink')?.overall_score).toBeGreaterThanOrEqual(0);
      expect(scores.get('pyth')?.provider).toBe('pyth');

      const replay = await persistReputationD1Batch(db, rows, policies, new Date(SLOT));
      expect(replay.inserted).toBe(0);
      expect(replay.scored).toBe(2);
    });

    it('rejects rows newer than the calculated-at stamp', async () => {
      const { db } = fakeD1();
      await expect(
        persistReputationD1Batch(
          db,
          [historyRow({ snapshot_time: '2026-12-20T00:10:00.000Z' })],
          [policy()],
          new Date(SLOT)
        )
      ).rejects.toThrow('REPUTATION_D1_BATCH_SCOPE_INVALID');
    });

    it('rejects provider sets that the policies do not cover', async () => {
      const { db } = fakeD1();
      await expect(
        persistReputationD1Batch(db, [historyRow({ provider: 'pyth' })], [policy()], new Date(SLOT))
      ).rejects.toThrow('REPUTATION_D1_BATCH_SCOPE_INVALID');
    });

    it('rejects invalid or duplicated policies', async () => {
      const { db } = fakeD1();
      await expect(
        persistReputationD1Batch(
          db,
          [historyRow()],
          [policy({ latencyBaseline: 0 })],
          new Date(SLOT)
        )
      ).rejects.toThrow('REPUTATION_D1_BATCH_POLICY_INVALID');
      await expect(
        persistReputationD1Batch(db, [historyRow()], [policy(), policy()], new Date(SLOT))
      ).rejects.toThrow('REPUTATION_D1_BATCH_POLICY_INVALID');
    });

    it('rejects batches exceeding the 500-row or 32-policy caps', async () => {
      const { db } = fakeD1();
      const rows = Array.from({ length: 501 }, (_, index) => historyRow({ symbol: `S${index}` }));
      await expect(persistReputationD1Batch(db, rows, [policy()], new Date(SLOT))).rejects.toThrow(
        'REPUTATION_D1_BATCH_INVALID'
      );
      const manyPolicies = Array.from({ length: 33 }, (_, index) =>
        policy({ provider: `provider${index}` })
      );
      await expect(
        persistReputationD1Batch(db, [historyRow()], manyPolicies, new Date(SLOT))
      ).rejects.toThrow('REPUTATION_D1_BATCH_INVALID');
    });
  });

  describe('trimReputationD1History', () => {
    it('deletes rows strictly older than the retention cutoff', async () => {
      const { db, history } = fakeD1();
      // One batch carries exactly one snapshot slot, so each retained slot is
      // inserted separately.
      await insertReputationHistory(db, [
        historyRow({ snapshot_time: '2026-12-01T00:00:00.000Z' }),
      ]);
      await insertReputationHistory(db, [
        historyRow({ snapshot_time: '2026-12-13T00:00:00.001Z', symbol: 'ETH' }),
      ]);
      await insertReputationHistory(db, [
        historyRow({ snapshot_time: '2026-12-19T23:00:00.000Z', symbol: 'SOL' }),
      ]);
      const now = new Date('2026-12-20T00:00:00.000Z');
      const trimmed = await trimReputationD1History(db, 7, now);
      // Cutoff is 2026-12-13T00:00:00.000Z: the 12-01 row is deleted, the
      // 12-13T00:00:00.001Z row survives (strictly older is removed), and the
      // 12-19 row is inside the window.
      expect(trimmed).toBe(1);
      expect(history.size).toBe(2);
    });

    it('rejects non-positive or non-integer retention days', async () => {
      const { db } = fakeD1();
      await expect(trimReputationD1History(db, 0)).rejects.toThrow(
        'REPUTATION_D1_RETENTION_INVALID'
      );
      await expect(trimReputationD1History(db, 1.5)).rejects.toThrow(
        'REPUTATION_D1_RETENTION_INVALID'
      );
    });

    it('loops until a bounded delete reports no further changes', async () => {
      const { db, trimCalls } = fakeD1();
      const trimmed = await trimReputationD1History(db, 7, new Date(SLOT));
      expect(trimmed).toBe(0);
      expect(trimCalls()).toBe(1);
    });
  });
});
