import { createClient, type Client } from '@libsql/client';

import { reputationService } from '@/lib/oracles/services/reputationService';
import { createServiceRoleClient } from '@/lib/supabase/server';
import {
  aggregateTursoOracleReputation,
  insertTursoReputationHistory,
  orderLatestReputationTrendRows,
  readTursoOracleReputation,
  readTursoOracleReputations,
  readTursoReputationTrend,
  readTursoReputationMode,
  roundPostgresNumericToInteger,
  roundPostgresNumericToScale,
  seedTursoOracleReputations,
  trimTursoReputationHistory,
  type TursoReputationHistoryRow,
  type TursoOracleReputationSeed,
  type ReputationTrendSourceRow,
} from '@/lib/turso/ops/reputationRepository';
import { ensureArchiveBStagingSchema, ensureTursoOpsSchema } from '@/lib/turso/ops/schema';
import { OracleProvider } from '@/types/oracle';

jest.mock('@/lib/supabase/server', () => ({
  createServiceRoleClient: jest.fn(),
}));
jest.mock('@/lib/oracles/factory', () => ({
  getDefaultFactory: jest.fn(),
}));

let client: Client;

function historyRow(overrides: Partial<TursoReputationHistoryRow> = {}): TursoReputationHistoryRow {
  return {
    provider: 'chainlink',
    symbol: 'BTC',
    price: 65_000,
    consensus_price: 65_100,
    deviation_pct: 0.15,
    latency_ms: 420,
    confidence: 0.92,
    data_age_seconds: 30,
    is_success: true,
    error_message: null,
    failure_mode: 'none',
    signal_vector: { freshness: 0.9, consistency: 0.8 },
    consensus_context: { consensusPrice: 65_100, agreement: 0.95 },
    snapshot_time: '2026-11-11T03:00:00.000Z',
    ...overrides,
  };
}

/** Build n success rows for one provider/symbol with tight deviations. */
function consensusBatch(
  n: number,
  overrides: Partial<TursoReputationHistoryRow> = {}
): TursoReputationHistoryRow[] {
  return Array.from({ length: n }, (_, i) =>
    historyRow({
      snapshot_time: new Date(Date.parse('2026-11-11T03:00:00Z') + i * 1_000).toISOString(),
      ...overrides,
    })
  );
}

beforeAll(async () => {
  client = createClient({ url: 'file::memory:' });
  await ensureTursoOpsSchema(client);
});

describe('orderLatestReputationTrendRows', () => {
  function trendRow(id: number, timeMs: number): ReputationTrendSourceRow {
    return {
      id,
      snapshot_time: new Date(timeMs).toISOString(),
      is_success: true,
      deviation_pct: null,
      latency_ms: null,
    };
  }

  it('keeps and chronologically sorts exactly 5,000 trend rows', () => {
    const start = Date.parse('2026-01-01T00:00:00.000Z');
    const rows = Array.from({ length: 5_000 }, (_, index) =>
      trendRow(index + 1, start + index * 1_000)
    ).reverse();

    const ordered = orderLatestReputationTrendRows(rows, 5_000);

    expect(ordered).toHaveLength(5_000);
    expect(ordered[0].id).toBe(1);
    expect(ordered.at(-1)?.id).toBe(5_000);
  });

  it('retains only the newest 5,000 rows when the source exceeds the cap', () => {
    const start = Date.parse('2026-01-01T00:00:00.000Z');
    const rows = Array.from({ length: 5_001 }, (_, index) =>
      trendRow(index + 1, start + index * 1_000)
    ).reverse();

    const ordered = orderLatestReputationTrendRows(rows, 5_000);

    expect(ordered).toHaveLength(5_000);
    expect(ordered[0].id).toBe(2);
    expect(ordered.at(-1)?.id).toBe(5_001);
  });

  it('orders equal timestamps by stable row id', () => {
    const time = Date.parse('2026-01-01T00:00:00.000Z');
    const rows = [trendRow(3, time + 1_000), trendRow(2, time), trendRow(1, time)];

    expect(orderLatestReputationTrendRows(rows, 5_000).map((row) => row.id)).toEqual([1, 2, 3]);
  });
});

describe('Supabase reputation trend keyset pagination', () => {
  const trendSnapshotTime = '2026-11-11T03:00:00.000Z';
  let previousMode: string | undefined;
  type PageCall = {
    limit: number;
    cursor: { snapshot_time: string; id: string } | null;
    orderCalls: unknown[][];
    provider: string | null;
    since: string | null;
    selected: string | null;
    returnedCount: number;
    lastReturnedId: string | null;
  };

  function uuidFor(id: number): string {
    return `00000000-0000-4000-8000-${id.toString(16).padStart(12, '0')}`;
  }

  function trendRows(
    count: number,
    provider = OracleProvider.CHAINLINK,
    snapshotTime = trendSnapshotTime,
    firstId = 1
  ): Array<ReputationTrendSourceRow & { provider: string }> {
    return Array.from({ length: count }, (_, index) => ({
      id: uuidFor(firstId + index),
      provider,
      snapshot_time: snapshotTime,
      is_success: true,
      deviation_pct: index + 1,
      latency_ms: index + 1,
    }));
  }

  function supabaseClientFor(
    sourceRows: Array<ReputationTrendSourceRow & { provider: string }>,
    calls: PageCall[]
  ): ReturnType<typeof createServiceRoleClient> {
    const createQuery = () => {
      let cursor: { snapshot_time: string; id: string } | null = null;
      let provider: string | null = null;
      let since: string | null = null;
      let selected: string | null = null;
      const orderCalls: unknown[][] = [];
      const query: Record<string, unknown> = {};
      query.select = jest.fn((fields: string) => {
        selected = fields;
        return query;
      });
      query.eq = jest.fn((column: string, value: string) => {
        if (column !== 'provider') throw new Error(`Unexpected equality filter: ${column}`);
        provider = value;
        return query;
      });
      query.gte = jest.fn((column: string, value: string) => {
        if (column !== 'snapshot_time') throw new Error(`Unexpected range filter: ${column}`);
        since = value;
        return query;
      });
      query.order = jest.fn((...args: unknown[]) => {
        orderCalls.push(args);
        return query;
      });
      query.or = jest.fn((filter: string) => {
        const match =
          /^snapshot_time\.lt\.(.+),and\(snapshot_time\.eq\.(.+),id\.lt\.([0-9a-f-]+)\)$/i.exec(
            filter
          );
        if (!match || match[1] !== match[2]) {
          throw new Error(`Unexpected reputation trend cursor filter: ${filter}`);
        }
        cursor = { snapshot_time: match[2], id: match[3] };
        return query;
      });
      query.limit = jest.fn(async (limit: number) => {
        if (provider === null || since === null || selected === null) {
          throw new Error('Reputation trend query is missing its provider/time projection filters');
        }
        const page = sourceRows
          .filter(
            (row) =>
              row.provider === provider &&
              row.snapshot_time >= since &&
              (!cursor ||
                row.snapshot_time < cursor.snapshot_time ||
                (row.snapshot_time === cursor.snapshot_time && String(row.id) < cursor.id))
          )
          .sort((left, right) => {
            if (left.snapshot_time !== right.snapshot_time) {
              return left.snapshot_time > right.snapshot_time ? -1 : 1;
            }
            return String(left.id) > String(right.id)
              ? -1
              : String(left.id) < String(right.id)
                ? 1
                : 0;
          })
          .slice(0, limit);
        calls.push({
          limit,
          cursor,
          orderCalls: [...orderCalls],
          provider,
          since,
          selected,
          returnedCount: page.length,
          lastReturnedId: page.length > 0 ? String(page[page.length - 1].id) : null,
        });
        return { data: page, error: null };
      });
      return query;
    };

    return {
      from: jest.fn((table: string) => {
        if (table !== 'reputation_history') throw new Error(`Unexpected table: ${table}`);
        return createQuery();
      }),
    } as unknown as ReturnType<typeof createServiceRoleClient>;
  }
  beforeEach(() => {
    previousMode = process.env.TURSO_REPUTATION_MODE;
    process.env.TURSO_REPUTATION_MODE = 'supabase';
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-12T00:00:00.000Z'));
    (createServiceRoleClient as jest.MockedFunction<typeof createServiceRoleClient>).mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (previousMode === undefined) delete process.env.TURSO_REPUTATION_MODE;
    else process.env.TURSO_REPUTATION_MODE = previousMode;
  });

  it.each([5_000, 5_001])(
    'reads the newest bounded set from %i same-time rows in five 1,000-row requests',
    async (count) => {
      const calls: PageCall[] = [];
      const windowRows = trendRows(count);
      const wrongProviderRows = trendRows(2, OracleProvider.PYTH, trendSnapshotTime, 20_001);
      const outsideWindowRows = trendRows(
        2,
        OracleProvider.CHAINLINK,
        '2026-10-12T23:59:59.999Z',
        30_001
      );
      const supabase = supabaseClientFor(
        [...windowRows, ...wrongProviderRows, ...outsideWindowRows],
        calls
      );
      (
        createServiceRoleClient as jest.MockedFunction<typeof createServiceRoleClient>
      ).mockReturnValue(supabase);

      const points = await reputationService.getReputationTrend(OracleProvider.CHAINLINK, 30);

      expect(points).toHaveLength(1);
      expect(calls).toHaveLength(5);
      expect(calls.map(({ limit }) => limit)).toEqual([1_000, 1_000, 1_000, 1_000, 1_000]);
      expect(calls.reduce((sum, call) => sum + call.returnedCount, 0)).toBe(5_000);
      expect(calls.every((call) => call.provider === OracleProvider.CHAINLINK)).toBe(true);
      expect(calls.every((call) => call.since === '2026-10-13T00:00:00.000Z')).toBe(true);
      expect(
        calls.every(
          (call) => call.selected === 'id, snapshot_time, is_success, deviation_pct, latency_ms'
        )
      ).toBe(true);
      expect(calls[0].cursor).toBeNull();
      expect(calls[1].cursor).toEqual({
        snapshot_time: trendSnapshotTime,
        id: uuidFor(count - 999),
      });
      expect(calls[0].orderCalls).toEqual([
        ['snapshot_time', { ascending: false }],
        ['id', { ascending: false }],
      ]);
      expect(calls.at(-1)?.cursor?.id).toBe(uuidFor(count - 3_999));
      expect(calls.at(-1)?.lastReturnedId).toBe(uuidFor(count === 5_000 ? 1 : 2));
    }
  );

  it('stops after a partial page without an additional probe query', async () => {
    const calls: PageCall[] = [];
    const supabase = supabaseClientFor(trendRows(1_500), calls);
    (
      createServiceRoleClient as jest.MockedFunction<typeof createServiceRoleClient>
    ).mockReturnValue(supabase);

    await reputationService.getReputationTrend(OracleProvider.CHAINLINK, 30);

    expect(calls).toHaveLength(2);
    expect(calls.map(({ limit }) => limit)).toEqual([1_000, 1_000]);
  });
});

describe('readTursoReputationMode', () => {
  it('defaults to supabase and rejects unknown values', () => {
    expect(readTursoReputationMode(undefined)).toBe('supabase');
    expect(readTursoReputationMode('')).toBe('supabase');
    expect(readTursoReputationMode('turso')).toBe('turso');
    expect(() => readTursoReputationMode('shadow')).toThrow(
      'TURSO_REPUTATION_MODE must be supabase or turso'
    );
  });
});

describe('Turso ops schema v11 idempotency migration', () => {
  it('adds the unique history key to a v10 database without removing old samples', async () => {
    const legacyClient = createClient({ url: 'file::memory:' });
    try {
      await legacyClient.execute(`CREATE TABLE ops_schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`);
      await legacyClient.execute(
        `INSERT INTO ops_schema_meta(key,value) VALUES('schema_version','10')`
      );
      await legacyClient.execute(`CREATE TABLE reputation_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider TEXT NOT NULL,
        snapshot_time TEXT NOT NULL
      )`);
      await legacyClient.execute(
        `INSERT INTO reputation_history(provider,snapshot_time)
          VALUES('preserved-provider','2026-11-11T03:00:00.000Z')`
      );

      await ensureTursoOpsSchema(legacyClient);

      const columns = await legacyClient.execute('PRAGMA table_info(reputation_history)');
      expect(columns.rows.some((row) => String(row.name) === 'idempotency_key')).toBe(true);
      const index = await legacyClient.execute(
        `SELECT 1 FROM sqlite_master
          WHERE type='index' AND name='reputation_history_idempotency_key_unique'`
      );
      expect(index.rows).toHaveLength(1);
      const preserved = await legacyClient.execute(
        `SELECT provider,snapshot_time FROM reputation_history`
      );
      expect(preserved.rows).toEqual([
        { provider: 'preserved-provider', snapshot_time: '2026-11-11T03:00:00.000Z' },
      ]);
      const version = await legacyClient.execute(
        `SELECT value FROM ops_schema_meta WHERE key='schema_version'`
      );
      // Runtime ensure applies the additive idempotency evolution but keeps
      // the v10 marker: only the explicit Archive B staging migration owns
      // the bump to v11 (it also creates the archive_b_* tables).
      expect(String(version.rows[0]?.value)).toBe('10');

      await ensureArchiveBStagingSchema(legacyClient);
      const upgraded = await legacyClient.execute(
        `SELECT value FROM ops_schema_meta WHERE key='schema_version'`
      );
      expect(String(upgraded.rows[0]?.value)).toBe('11');
    } finally {
      legacyClient.close();
    }
  });
});

describe('Turso reputation reads and seeding', () => {
  it('seeds provider rows idempotently and serves list and single reads', async () => {
    const seed: TursoOracleReputationSeed = {
      provider: 'read-provider',
      overall_score: 75,
      accuracy_score: 80,
      uptime_percentage: 99,
      avg_latency_ms: 500,
      avg_deviation_pct: 0.5,
      reliability_score: 78,
      freshness_score: 82,
      total_queries: 100,
      failed_queries: 2,
      supported_symbols_count: 9,
      supported_chains_count: 1,
      last_calculated_at: '2026-11-11T03:00:00.000Z',
    };

    await expect(seedTursoOracleReputations(client, [seed])).resolves.toBe(1);
    await expect(
      seedTursoOracleReputations(client, [{ ...seed, overall_score: 95 }])
    ).resolves.toBe(0);
    await expect(readTursoOracleReputation(client, seed.provider)).resolves.toMatchObject(seed);
    await expect(readTursoOracleReputations(client)).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining(seed)])
    );
  });

  it('returns indexed and bounded trend rows from the Turso history table', async () => {
    await insertTursoReputationHistory(client, [
      historyRow({
        provider: 'trend-provider',
        snapshot_time: '2026-11-11T01:00:00.000Z',
        deviation_pct: -0.25,
        latency_ms: 400,
      }),
      historyRow({
        provider: 'trend-provider',
        snapshot_time: '2026-11-11T02:00:00.000Z',
        is_success: false,
        consensus_price: null,
        deviation_pct: null,
        latency_ms: null,
        error_message: 'upstream unavailable',
        failure_mode: 'network_error',
        signal_vector: null,
        consensus_context: null,
      }),
    ]);

    await expect(
      readTursoReputationTrend(client, 'trend-provider', '2026-11-11T00:00:00.000Z', 2)
    ).resolves.toEqual([
      {
        snapshot_time: '2026-11-11T01:00:00.000Z',
        is_success: true,
        deviation_pct: -0.25,
        latency_ms: 400,
      },
      {
        snapshot_time: '2026-11-11T02:00:00.000Z',
        is_success: false,
        deviation_pct: null,
        latency_ms: null,
      },
    ]);
    await expect(
      readTursoReputationTrend(client, 'trend-provider', '2026-11-11T00:00:00Z', 5_001)
    ).rejects.toThrow('row limit');
  });

  it('selects the newest 5,000 Turso rows across equal-time IDs and caps larger histories', async () => {
    const snapshotTime = '2026-11-11T03:00:00.000Z';
    const insertRows = async (provider: string, count: number) => {
      const rows = Array.from({ length: count }, (_, index) =>
        historyRow({
          provider,
          snapshot_time: new Date(Date.parse(snapshotTime) + index).toISOString(),
          deviation_pct: index,
          latency_ms: index,
        })
      );
      for (let offset = 0; offset < rows.length; offset += 500) {
        await insertTursoReputationHistory(client, rows.slice(offset, offset + 500));
      }
    };

    await insertRows('turso-exact-trend-limit', 5_000);
    const exact = await readTursoReputationTrend(
      client,
      'turso-exact-trend-limit',
      '2026-11-11T00:00:00.000Z',
      5_000
    );
    expect(exact).toHaveLength(5_000);
    expect(exact[0].deviation_pct).toBe(0);
    expect(exact.at(-1)?.deviation_pct).toBe(4_999);

    await insertRows('turso-over-trend-limit', 5_001);
    const over = await readTursoReputationTrend(
      client,
      'turso-over-trend-limit',
      '2026-11-11T00:00:00.000Z',
      5_000
    );
    expect(over).toHaveLength(5_000);
    expect(over[0].deviation_pct).toBe(1);
    expect(over.at(-1)?.deviation_pct).toBe(5_000);
  });
});

describe('insertTursoReputationHistory', () => {
  it('bounds provider error text before persistence', async () => {
    await insertTursoReputationHistory(client, [
      historyRow({ provider: 'error-bound-provider', error_message: 'x'.repeat(2_500) }),
    ]);
    const stored = await client.execute(
      "SELECT length(error_message) AS message_length FROM reputation_history WHERE provider='error-bound-provider'"
    );
    expect(Number(stored.rows[0].message_length)).toBe(2_000);
  });

  it('rejects oversized history batches before issuing a write', async () => {
    const batch = jest.fn();
    const boundedClient = { batch } as unknown as Client;

    await expect(
      insertTursoReputationHistory(
        boundedClient,
        Array.from({ length: 501 }, () => historyRow())
      )
    ).rejects.toThrow('500-row limit');
    expect(batch).not.toHaveBeenCalled();
  });

  it('rejects oversized JSON before issuing a write', async () => {
    const batch = jest.fn();
    const boundedClient = { batch } as unknown as Client;

    await expect(
      insertTursoReputationHistory(boundedClient, [
        historyRow({ consensus_context: { detail: 'x'.repeat(20_000) } }),
      ])
    ).rejects.toThrow('16 KiB limit');
    expect(batch).not.toHaveBeenCalled();
  });

  it('rejects oversized serialized batches before issuing a write', async () => {
    const batch = jest.fn();
    const boundedClient = { batch } as unknown as Client;
    const rows = Array.from({ length: 350 }, () =>
      historyRow({ consensus_context: { detail: 'x'.repeat(12_000) } })
    );

    await expect(insertTursoReputationHistory(boundedClient, rows)).rejects.toThrow(
      '4 MiB payload limit'
    );
    expect(batch).not.toHaveBeenCalled();
  });

  it('inserts rows with jsonb columns serialized as text', async () => {
    const inserted = await insertTursoReputationHistory(client, [historyRow()]);
    expect(inserted).toBe(1);

    const stored = await client.execute(
      `SELECT provider, symbol, price, deviation_pct, is_success, failure_mode,
              signal_vector, consensus_context, created_at
       FROM reputation_history WHERE provider = 'chainlink' AND symbol = 'BTC'`
    );
    expect(stored.rows).toHaveLength(1);
    const row = stored.rows[0];
    expect(Number(row.is_success)).toBe(1);
    expect(Number(row.deviation_pct)).toBeCloseTo(0.15);
    expect(JSON.parse(String(row.signal_vector))).toEqual({
      freshness: 0.9,
      consistency: 0.8,
    });
    expect(JSON.parse(String(row.consensus_context))).toEqual({
      consensusPrice: 65_100,
      agreement: 0.95,
    });
    // created_at mirrors the snapshot time (insert semantics have no separate
    // default clock in the transcription).
    expect(String(row.created_at)).toBe('2026-11-11T03:00:00.000Z');
  });

  it('keeps one provider/symbol sample per scheduled slot across changed retry payloads', async () => {
    const row = historyRow({
      provider: 'retry-provider',
      signal_vector: { freshness: 0.9, consistency: 0.8 },
      consensus_context: { agreement: 0.95, consensusPrice: 65_100 },
    });
    await expect(insertTursoReputationHistory(client, [row])).resolves.toBe(1);
    await expect(
      insertTursoReputationHistory(client, [
        historyRow({
          provider: 'retry-provider',
          signal_vector: { consistency: 0.8, freshness: 0.9 },
          consensus_context: { consensusPrice: 65_100, agreement: 0.95 },
        }),
      ])
    ).resolves.toBe(0);
    await expect(
      insertTursoReputationHistory(client, [
        historyRow({ provider: 'retry-provider', deviation_pct: 0.2 }),
      ])
    ).resolves.toBe(0);
    await expect(
      insertTursoReputationHistory(client, [
        historyRow({
          provider: 'retry-provider',
          snapshot_time: '2026-11-11T03:01:00.000Z',
          deviation_pct: 0.2,
        }),
      ])
    ).resolves.toBe(1);
    const all = await client.execute(
      "SELECT count(*) AS n FROM reputation_history WHERE provider='retry-provider'"
    );
    expect(Number(all.rows[0].n)).toBe(2);
    const sameSlot = await client.execute(
      "SELECT deviation_pct FROM reputation_history WHERE provider='retry-provider' AND snapshot_time='2026-11-11T03:00:00.000Z'"
    );
    expect(Number(sameSlot.rows[0].deviation_pct)).toBeCloseTo(0.15);
  });

  it('returns zero for an empty batch', async () => {
    await expect(insertTursoReputationHistory(client, [])).resolves.toBe(0);
  });
});

describe('aggregateTursoOracleReputation', () => {
  it('matches PostgreSQL NUMERIC AVG at the 0.1 deviation-score boundary', async () => {
    const deviations = [0.2416, 0.0272, 0.104, 0.0274];
    const rows = deviations.map((deviation_pct, index) =>
      historyRow({
        provider: 'numeric-average-boundary',
        symbol: 'SYM' + index,
        deviation_pct,
        latency_ms: 100,
        data_age_seconds: 0,
        snapshot_time: new Date(Date.parse('2026-11-11T03:00:00Z') + index * 1_000).toISOString(),
      })
    );
    await insertTursoReputationHistory(client, rows);

    const aggregate = await aggregateTursoOracleReputation(client, 'numeric-average-boundary', {
      now: new Date('2026-11-11T04:00:00Z'),
    });

    // PostgreSQL NUMERIC AVG is 0.10005 and rounds to 0.1001 at scale 4,
    // crossing the <= 0.1 score branch that binary-float averaging missed.
    expect(aggregate.avg_deviation_pct).toBe(0.1001);
    expect(aggregate.overall_score).toBe(95.19);
  });

  it('matches PostgreSQL NUMERIC accuracy rounding at the half-cent boundary', async () => {
    await insertTursoReputationHistory(client, [
      historyRow({
        provider: 'numeric-accuracy-half-cent',
        symbol: 'HALF',
        deviation_pct: 3.071,
        latency_ms: 100,
        data_age_seconds: 0,
        snapshot_time: '2026-11-11T03:00:00.000Z',
      }),
    ]);

    const aggregate = await aggregateTursoOracleReputation(client, 'numeric-accuracy-half-cent', {
      now: new Date('2026-11-11T04:00:00Z'),
    });

    // NUMERIC computes 100 - 3.0710 * 15 as exactly 53.935, then AVG's
    // scale-2 assignment rounds half away from zero to 53.94.
    expect(aggregate.accuracy_score).toBe(53.94);
  });

  it('rounds fixed-scale numeric values before applying consistency thresholds and weighting', async () => {
    const deviations = [0, 0, 0, 0, 0.103];
    const mean = deviations.reduce((sum, value) => sum + value, 0) / deviations.length;
    const sampleStddev = Math.sqrt(
      deviations.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (deviations.length - 1)
    );

    expect(sampleStddev).toBeCloseTo(0.046, 3);
    expect(roundPostgresNumericToScale(sampleStddev, 2)).toBe(0.05);
    expect(roundPostgresNumericToScale(0.04499, 2)).toBe(0.04);
    expect(roundPostgresNumericToScale(0.045, 2)).toBe(0.05);
    expect(roundPostgresNumericToScale(-0.045, 2)).toBe(-0.05);
    expect(roundPostgresNumericToScale(10.12345, 4)).toBe(10.1235);

    const shiftedRows = deviations.map((deviation, index) =>
      historyRow({
        provider: 'numeric-scale-consistency',
        deviation_pct: 10 + deviation,
        snapshot_time: new Date(Date.parse('2026-11-11T03:00:00Z') + index * 1_000).toISOString(),
      })
    );
    await insertTursoReputationHistory(client, shiftedRows);

    const aggregate = await aggregateTursoOracleReputation(client, 'numeric-scale-consistency', {
      now: new Date('2026-11-11T04:00:00Z'),
    });

    // The source SQL assigns STDDEV to DECIMAL(5,2): 0.046 -> 0.05 -> bonus 3.
    // The unrounded JS value would incorrectly choose bonus 4.
    expect(aggregate.accuracy_score).toBe(18);
    expect(aggregate.reliability_score).toBe(23);
  });

  it('rounds numeric averages half away from zero and preserves integers', () => {
    expect([1.5, -1.5, 0.5, -0.5, 4, -4].map(roundPostgresNumericToInteger)).toEqual([
      2, -2, 1, -1, 4, -4,
    ]);
    expect(() => roundPostgresNumericToInteger(2_147_483_647.5)).toThrow(/integer range/);
  });

  it('bounds the indexed lookback and rejects incomplete aggregate input', async () => {
    const execute = jest.fn().mockResolvedValue({
      rows: Array.from({ length: 5_001 }, () => ({
        is_success: 1,
        deviation_pct: 0.1,
        consensus_price: 100,
        latency_ms: 100,
        data_age_seconds: 10,
        snapshot_time: '2026-11-11T03:00:00.000Z',
        symbol: 'BTC',
      })),
    });
    const boundedClient = { execute } as unknown as Client;

    await expect(
      aggregateTursoOracleReputation(boundedClient, 'large-provider', {
        now: new Date('2026-11-11T04:00:00.000Z'),
      })
    ).rejects.toThrow('5000-row limit');
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        args: ['large-provider', expect.any(String), 5_001],
      })
    );
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('matches the v4 formula on a healthy consensus sample', async () => {
    // 30 success rows across 9 symbols with tight deviations and fast
    // latency → high sample factor, consistency bonus, coverage bonus.
    const rows = Array.from({ length: 30 }, (_, i) =>
      historyRow({
        // Distinct provider so the shared in-memory window only holds this
        // test's rows (earlier describes insert chainlink samples too).
        provider: 'bench-provider',
        symbol: ['BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'ADA', 'DOGE', 'AVAX', 'LINK'][i % 9],
        price: 65_000,
        consensus_price: 65_100,
        deviation_pct: 0.1538, // |65100-65000|/65100*100 ≈ 0.1536
        latency_ms: 400,
        data_age_seconds: 30,
        snapshot_time: new Date(Date.parse('2026-11-11T03:00:00Z') + i * 60_000).toISOString(),
      })
    );
    await insertTursoReputationHistory(client, rows);

    const now = new Date('2026-11-11T03:30:00Z');
    const aggregate = await aggregateTursoOracleReputation(client, 'bench-provider', {
      lookbackDays: 7,
      latencyBaseline: 1000,
      now,
    });

    // accuracy per row: 100 - min(0.1538*15, 85) ≈ 97.693
    expect(aggregate.accuracy_score).toBeGreaterThan(97);
    // uptime: 30/30 → 100
    expect(aggregate.uptime_percentage).toBe(100);
    expect(aggregate.avg_latency_ms).toBe(400);
    expect(aggregate.total_queries).toBe(30);
    expect(aggregate.failed_queries).toBe(0);
    // coverage bonus for 9 symbols (+3), sample factor 0.97 blend toward 75.
    expect(aggregate.overall_score).toBeGreaterThan(90);
    expect(aggregate.overall_score).toBeLessThanOrEqual(100);

    const stored = await client.execute(
      `SELECT * FROM oracle_reputation WHERE provider = 'bench-provider'`
    );
    expect(stored.rows).toHaveLength(1);
    expect(Number(stored.rows[0].overall_score)).toBe(aggregate.overall_score);
    expect(String(stored.rows[0].last_calculated_at)).toBe(now.toISOString());
  });

  it('uses PostgreSQL numeric-to-integer rounding for positive and negative latency averages', async () => {
    await insertTursoReputationHistory(client, [
      historyRow({
        provider: 'positive-half-latency',
        snapshot_time: '2026-11-11T03:00:00.000Z',
        latency_ms: 1,
      }),
      historyRow({
        provider: 'positive-half-latency',
        snapshot_time: '2026-11-11T03:00:01.000Z',
        latency_ms: 2,
      }),
      historyRow({
        provider: 'negative-half-latency',
        snapshot_time: '2026-11-11T03:00:00.000Z',
        latency_ms: -1,
      }),
      historyRow({
        provider: 'negative-half-latency',
        snapshot_time: '2026-11-11T03:00:01.000Z',
        latency_ms: -2,
      }),
    ]);

    const now = new Date('2026-11-11T03:10:00.000Z');
    const positive = await aggregateTursoOracleReputation(client, 'positive-half-latency', { now });
    const negative = await aggregateTursoOracleReputation(client, 'negative-half-latency', { now });
    expect(positive.avg_latency_ms).toBe(2);
    expect(negative.avg_latency_ms).toBe(-2);
  });

  it('upserts on the provider key without duplicating rows', async () => {
    await aggregateTursoOracleReputation(client, 'chainlink', {
      lookbackDays: 7,
      now: new Date('2026-11-11T04:00:00Z'),
    });
    await aggregateTursoOracleReputation(client, 'chainlink', {
      lookbackDays: 7,
      now: new Date('2026-11-11T05:00:00Z'),
    });
    const all = await client.execute(
      `SELECT count(*) AS n FROM oracle_reputation WHERE provider = 'chainlink'`
    );
    expect(Number(all.rows[0].n)).toBe(1);
    const updated = await client.execute(
      `SELECT last_calculated_at FROM oracle_reputation WHERE provider = 'chainlink'`
    );
    expect(String(updated.rows[0].last_calculated_at)).toBe('2026-11-11T05:00:00.000Z');
  });

  it('blends toward 75 with the 0.85 sample factor under 20 rows', async () => {
    // 10 rows, 1 failure, wide deviation → low scores pulled toward 75.
    await insertTursoReputationHistory(
      client,
      consensusBatch(9, { provider: 'pyth', symbol: 'BTC', deviation_pct: 1.8 }).concat([
        historyRow({
          provider: 'pyth',
          symbol: 'BTC',
          snapshot_time: '2026-11-11T03:00:09.000Z',
          is_success: false,
          price: 0,
          consensus_price: null,
          deviation_pct: null,
          latency_ms: null,
          confidence: null,
          data_age_seconds: null,
          error_message: 'Price returned invalid value',
          failure_mode: 'invalid_response',
          signal_vector: null,
          consensus_context: null,
        }),
      ])
    );
    const aggregate = await aggregateTursoOracleReputation(client, 'pyth', {
      lookbackDays: 7,
      now: new Date('2026-11-11T03:10:00Z'),
    });
    expect(aggregate.total_queries).toBe(10);
    expect(aggregate.failed_queries).toBe(1);
    // 1 symbol → no coverage bonus; deviation ~1.8% → deviation_score ≤ 55.
    expect(aggregate.overall_score).toBeGreaterThan(40);
    expect(aggregate.overall_score).toBeLessThan(90);
  });

  it('ignores rows outside the lookback window', async () => {
    await insertTursoReputationHistory(
      client,
      consensusBatch(25, {
        provider: 'supra',
        snapshot_time: '2026-10-01T00:00:00.000Z',
      })
    );
    const aggregate = await aggregateTursoOracleReputation(client, 'supra', {
      lookbackDays: 7,
      now: new Date('2026-11-11T03:00:00Z'),
    });
    expect(aggregate.total_queries).toBe(0);
    // Empty window → all defaults: uptime 95, accuracy 85, freshness 80.
    expect(aggregate.uptime_percentage).toBe(95);
    expect(aggregate.accuracy_score).toBe(85);
    expect(aggregate.freshness_score).toBe(80);
  });
});

describe('trimTursoReputationHistory', () => {
  it('deletes rows older than the retention window', async () => {
    const inserted = await insertTursoReputationHistory(
      client,
      consensusBatch(3, { provider: 'stale-provider', snapshot_time: '2025-10-01T00:00:00.000Z' })
    );
    expect(inserted).toBe(1);
    const removed = await trimTursoReputationHistory(client, 7, new Date('2026-11-11T03:00:00Z'));
    expect(removed).toBeGreaterThanOrEqual(1);
    const stale = await client.execute(
      `SELECT count(*) AS n FROM reputation_history WHERE provider = 'stale-provider'`
    );
    expect(Number(stale.rows[0].n)).toBe(0);
  });

  it('rejects a non-positive retention window', async () => {
    await expect(trimTursoReputationHistory(client, 0)).rejects.toThrow('positive integer');
  });
});
