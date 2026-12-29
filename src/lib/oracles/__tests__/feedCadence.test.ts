/** @jest-environment node */
import { DatabaseSync } from 'node:sqlite';

import { resolveInsightTimeseriesD1Database } from '@/lib/d1/insightTimeseriesD1';
import {
  isCadenceStale,
  isCadenceCautionEnabled,
  CAUTION_STALE_MULTIPLIER,
  STALE_FLOOR_SECONDS,
  HARD_STALE_BLOCK_SECONDS,
  getFeedStalenessBaselineMap,
  resetFeedStalenessBaselineCacheForTests,
} from '@/lib/oracles/feedCadence';

jest.mock('@/lib/d1/insightTimeseriesD1');

const mockedResolve = resolveInsightTimeseriesD1Database as jest.MockedFunction<
  typeof resolveInsightTimeseriesD1Database
>;

afterEach(() => {
  resetFeedStalenessBaselineCacheForTests();
  mockedResolve.mockReset();
  jest.restoreAllMocks();
});

afterEach(() => {
  resetFeedStalenessBaselineCacheForTests();
});

describe('isCadenceCautionEnabled', () => {
  const prev = process.env.ENABLE_CADENCE_CAUTION;

  afterEach(() => {
    if (prev === undefined) delete process.env.ENABLE_CADENCE_CAUTION;
    else process.env.ENABLE_CADENCE_CAUTION = prev;
  });

  it('is OFF by default', () => {
    delete process.env.ENABLE_CADENCE_CAUTION;
    expect(isCadenceCautionEnabled()).toBe(false);
  });

  it('is ON only when explicitly set to "true"', () => {
    process.env.ENABLE_CADENCE_CAUTION = 'true';
    expect(isCadenceCautionEnabled()).toBe(true);
    process.env.ENABLE_CADENCE_CAUTION = '1';
    expect(isCadenceCautionEnabled()).toBe(false);
    process.env.ENABLE_CADENCE_CAUTION = 'false';
    expect(isCadenceCautionEnabled()).toBe(false);
  });
});

describe('isCadenceStale (CAUTION switch enabled)', () => {
  // The path is opt-in; these logic tests only hold when the switch is on.
  let prev: string | undefined;
  beforeAll(() => {
    prev = process.env.ENABLE_CADENCE_CAUTION;
    process.env.ENABLE_CADENCE_CAUTION = 'true';
  });
  afterAll(() => {
    if (prev === undefined) delete process.env.ENABLE_CADENCE_CAUTION;
    else process.env.ENABLE_CADENCE_CAUTION = prev;
  });

  it('never flags when no baseline is known (absence of evidence is not staleness)', () => {
    expect(isCadenceStale(1_000_000, null)).toBe(false);
    expect(isCadenceStale(1_000_000, 0)).toBe(false);
  });

  it('never flags below the absolute floor, even if far behind cadence', () => {
    const baseline = 900; // 15min
    // 1h (3600s) is > K*baseline but <= floor -> not stale
    expect(isCadenceStale(STALE_FLOOR_SECONDS, baseline)).toBe(false);
    expect(isCadenceStale(STALE_FLOOR_SECONDS - 1, baseline)).toBe(false);
  });

  it('flags a fast feed that falls ~8x behind its own rhythm', () => {
    const baseline = 900; // Chainlink ~15min p90
    const threshold = CAUTION_STALE_MULTIPLIER * baseline; // 7200s
    expect(isCadenceStale(threshold + 1, baseline)).toBe(true);
    expect(isCadenceStale(threshold, baseline)).toBe(false);
    expect(isCadenceStale(baseline, baseline)).toBe(false); // normal cadence
  });

  it('never falsely blocks a slow-but-healthy source (API3 ~24h cadence)', () => {
    const baseline = 86_400; // 24h p90
    // Normal 24h update is well within rhythm -> not stale.
    expect(isCadenceStale(86_400, baseline)).toBe(false);
    // Even 5 days old is still < 8x threshold -> not stale.
    expect(isCadenceStale(5 * 86_400, baseline)).toBe(false);
    // 10 days old -> genuinely stuck -> stale.
    expect(isCadenceStale(10 * 86_400, baseline)).toBe(true);
  });

  it('respects custom multiplier and floor', () => {
    // baseline=100, K=5 -> threshold 500, floor=500
    expect(isCadenceStale(400, 100, 5, 500)).toBe(false); // below floor
    expect(isCadenceStale(1000, 100, 5, 500)).toBe(true); // above both
  });
});

describe('isCadenceStale (CAUTION switch DISABLED)', () => {
  let prev: string | undefined;
  beforeAll(() => {
    prev = process.env.ENABLE_CADENCE_CAUTION;
    delete process.env.ENABLE_CADENCE_CAUTION;
  });
  afterAll(() => {
    if (prev === undefined) delete process.env.ENABLE_CADENCE_CAUTION;
    else process.env.ENABLE_CADENCE_CAUTION = prev;
  });

  it('is fully dormant: never flags even with a clear stale signal', () => {
    const baseline = 900;
    expect(isCadenceStale(10 * baseline, baseline)).toBe(false);
    expect(isCadenceStale(1_000_000, null)).toBe(false);
    expect(isCadenceStale(1_000_000, baseline)).toBe(false);
  });
});

describe('HARD_STALE_BLOCK_SECONDS', () => {
  it('is 7 days', () => {
    expect(HARD_STALE_BLOCK_SECONDS).toBe(604800);
  });
});

describe('getFeedStalenessBaselineMap (D1 registry baselines)', () => {
  function baselineDb(
    results: Array<{ provider_id: string; p90_seconds: number | null; calculated_at_ms: number }>,
    success = true
  ) {
    return {
      prepare: jest.fn().mockReturnValue({
        bind: jest.fn().mockReturnValue({
          all: jest.fn().mockResolvedValue({ success, results }),
        }),
      }),
    } as never;
  }

  it('keeps the most lenient fresh baseline per provider', async () => {
    const now = Date.now();
    mockedResolve.mockResolvedValue(
      baselineDb([
        { provider_id: 'pyth', p90_seconds: 900, calculated_at_ms: now },
        { provider_id: 'pyth', p90_seconds: 1200, calculated_at_ms: now },
        { provider_id: 'chainlink', p90_seconds: 300, calculated_at_ms: now },
      ])
    );

    const map = await getFeedStalenessBaselineMap('ETH');
    expect(map.get('pyth')).toBe(1200);
    expect(map.get('chainlink')).toBe(300);
  });

  it('treats stale baselines as absent so the absolute backstop still applies', async () => {
    const now = Date.now();
    mockedResolve.mockResolvedValue(
      baselineDb([
        { provider_id: 'pyth', p90_seconds: 900, calculated_at_ms: now - 27 * 3600 * 1000 },
      ])
    );
    const map = await getFeedStalenessBaselineMap('ETH');
    expect(map.get('pyth')).toBeNull();
  });

  it('caches a non-empty baseline briefly and returns defensive maps', async () => {
    const now = Date.now();
    const db = baselineDb([{ provider_id: 'pyth', p90_seconds: 900, calculated_at_ms: now }]);
    mockedResolve.mockResolvedValue(db);

    const first = await getFeedStalenessBaselineMap('ETH');
    first.set('pyth', 1);
    const second = await getFeedStalenessBaselineMap('ETH');

    expect(mockedResolve).toHaveBeenCalledTimes(1);
    expect(second.get('pyth')).toBe(900);
  });

  it('coalesces concurrent reads for the same symbol', async () => {
    const now = Date.now();
    let resolveDb!: (value: unknown) => void;
    mockedResolve.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveDb = resolve;
        })
    );

    const first = getFeedStalenessBaselineMap('ETH');
    const second = getFeedStalenessBaselineMap('ETH');

    resolveDb(baselineDb([{ provider_id: 'pyth', p90_seconds: 900, calculated_at_ms: now }]));

    await expect(Promise.all([first, second])).resolves.toEqual([
      new Map([['pyth', 900]]),
      new Map([['pyth', 900]]),
    ]);
  });
});

it('uses a prior baseline only for the same active feed, symbol and source', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE feed_registry_state (registry_key TEXT PRIMARY KEY, active_version TEXT);
      CREATE TABLE feed_registry_rows (
        registry_key TEXT, version TEXT, row_ordinal INTEGER, provider_id TEXT, network_id TEXT,
        natural_key TEXT, projection_json TEXT, PRIMARY KEY(registry_key,version,row_ordinal),
        UNIQUE(registry_key,version,provider_id,network_id,natural_key)
      );
      CREATE TABLE feed_cadence_baselines (
        provider_id TEXT, network_id TEXT, natural_key TEXT, registry_version TEXT,
        p90_seconds INTEGER, calculated_at_ms INTEGER, PRIMARY KEY(provider_id,network_id,natural_key)
      );
      INSERT INTO feed_registry_state VALUES ('active-oracle-feeds','v2');
    `);
    const insert = db.prepare('INSERT INTO feed_registry_rows VALUES (?,?,?,?,?,?,?)');
    const projection = JSON.stringify({ symbol: 'ETH', source: 'oracle-a' });
    insert.run('active-oracle-feeds', 'v1', 0, 'chainlink', 'eth', 'feed', projection);
    insert.run('active-oracle-feeds', 'v2', 0, 'chainlink', 'eth', 'feed', projection);
    db.prepare('INSERT INTO feed_cadence_baselines VALUES (?,?,?,?,?,?)').run(
      'chainlink',
      'eth',
      'feed',
      'v1',
      900,
      Date.now()
    );
    mockedResolve.mockResolvedValue({
      prepare: (sql: string) => ({
        bind: (...values: (string | number)[]) => ({
          all: async () => ({ success: true, results: db.prepare(sql).all(...values) }),
        }),
      }),
    } as never);
    expect((await getFeedStalenessBaselineMap('ETH')).get('chainlink')).toBe(900);
    db.prepare("UPDATE feed_registry_rows SET projection_json=? WHERE version='v2'").run(
      JSON.stringify({ symbol: 'ETH', source: 'oracle-b' })
    );
    resetFeedStalenessBaselineCacheForTests();
    expect((await getFeedStalenessBaselineMap('ETH')).get('chainlink')).toBeNull();
    resetFeedStalenessBaselineCacheForTests();
    expect(await getFeedStalenessBaselineMap('BTC')).toEqual(new Map());
  } finally {
    db.close();
  }
});
