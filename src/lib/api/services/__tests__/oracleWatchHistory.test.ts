import { loadHourlyHistoryRange, resolveHourlyHistoryDatabase } from '@/lib/d1/hourlyHistory';

import { fetchHistoricalOracleState, clearOracleHistoryCache } from '../oracleWatchHistory';

jest.mock('@/lib/d1/hourlyHistory', () => ({
  loadHourlyHistoryRange: jest.fn(),
  resolveHourlyHistoryDatabase: jest.fn(),
}));

const db = { prepare: jest.fn() } as never;
const mockLoad = jest.mocked(loadHourlyHistoryRange);

/** Produce the canonical UTC hour keys stored by hourly_price_snapshots. */
function hoursAgo(n: number): string {
  const currentHour = Math.floor(Date.now() / 3600_000) * 3600_000;
  return new Date(currentHour - n * 3600_000).toISOString();
}

let rowId = 0;

/**
 * Seed one participant row per (hour, deviation). Every hour gets the same
 * provider count, with the deviation values standing in for per-provider
 * observations — the service groups them into per-hour baselines itself.
 */
function seedHistory(hourDeviations: number[][], price = 100): void {
  const rows = hourDeviations.flatMap((devs, i) =>
    devs.map((deviation_pct) => ({
      id: ++rowId,
      snapshot_hour: hoursAgo(hourDeviations.length - i),
      provider: 'chainlink',
      symbol: 'ETH',
      chain_id: 1,
      price,
      consensus_price: price,
      deviation_pct,
      latency_ms: null,
      data_age_seconds: null,
      confidence: null,
      is_success: true,
      error_message: null,
    }))
  );
  mockLoad.mockResolvedValue(rows as never);
}

const live = { maxDeviationPct: 0.3, consensusPrice: 100, participantCount: 6 };

describe('fetchHistoricalOracleState', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearOracleHistoryCache();
    jest.mocked(resolveHourlyHistoryDatabase).mockResolvedValue(db);
  });

  it('computes a normal z-score without clamping it', async () => {
    // Stable ~0.2% baseline; live 0.3% sits about +2 sd above it.
    seedHistory([[0.2], [0.2], [0.2], [0.2], [0.15], [0.25]]);

    const state = await fetchHistoricalOracleState('ETH', live);

    expect(state.history.length).toBe(6);
    expect(state.maxDeviationZscore24h).toBeGreaterThan(0);
    expect(Math.abs(state.maxDeviationZscore24h)).toBeLessThanOrEqual(10);
    expect(loadHourlyHistoryRange).toHaveBeenCalledWith(
      db,
      expect.any(String),
      expect.any(String),
      expect.objectContaining({ symbol: 'ETH', successOnly: true })
    );
  });

  it('bounds the z-score when the baseline is poisoned by a broken feed', async () => {
    // Mirrors LINK/chainlink@Avalanche: a LINK/AVAX cross-rate registered as a
    // USD quote, parked near -86% every hour. The live value (outlier-excluded)
    // is 0.3%, so the unbounded formula yields roughly -779.
    seedHistory([
      [86.35, 0.2],
      [86.32, 0.2],
      [86.4, 0.2],
      [86.29, 0.2],
    ]);

    const state = await fetchHistoricalOracleState('LINK', live);

    expect(state.maxDeviationZscore24h).toBeGreaterThanOrEqual(-10);
    expect(state.maxDeviationZscore24h).toBeLessThanOrEqual(10);
  });

  it('reports no temporal signal when there are too few completed hours', async () => {
    // Fewer points than training's rolling(24, min_periods=3): a "24h baseline"
    // built from two points is not a 24h baseline.
    seedHistory([
      [86.35, 0.2],
      [86.32, 0.2],
    ]);

    const state = await fetchHistoricalOracleState('LINK', live);

    expect(state.maxDeviationZscore24h).toBe(0);
  });

  it('does not treat a gapped observation as the 1h predecessor', async () => {
    // Hour 3 at price 99, hour 2 at price 100; no hour-1 row.
    mockLoad.mockResolvedValue([
      {
        id: 1,
        snapshot_hour: hoursAgo(3),
        provider: 'chainlink',
        symbol: 'ETH',
        chain_id: 1,
        price: 99,
        consensus_price: 99,
        deviation_pct: 0.2,
        latency_ms: null,
        data_age_seconds: null,
        confidence: null,
        is_success: true,
        error_message: null,
      },
      {
        id: 2,
        snapshot_hour: hoursAgo(2),
        provider: 'chainlink',
        symbol: 'ETH',
        chain_id: 1,
        price: 100,
        consensus_price: 100,
        deviation_pct: 0.4,
        latency_ms: null,
        data_age_seconds: null,
        confidence: null,
        is_success: true,
        error_message: null,
      },
    ] as never);

    const state = await fetchHistoricalOracleState('ETH', live);

    expect(state.deviationVelocity1h).toBe(0);
    expect(state.participantCountDelta1h).toBe(0);
    expect(state.deviationVelocity3h).toBeCloseTo(0.1, 4);
  });

  it('degrades to an empty history when the table has no rows', async () => {
    mockLoad.mockResolvedValue([] as never);

    const state = await fetchHistoricalOracleState('ETH', live);

    expect(state.history).toEqual([]);
    expect(state.maxDeviationZscore24h).toBe(0);
    expect(state.rollingVolatility6h).toBe(0);
  });

  it('degrades to an empty history when the query fails', async () => {
    mockLoad.mockRejectedValue(new Error('boom'));

    const state = await fetchHistoricalOracleState('ETH', live);

    expect(state.history).toEqual([]);
    expect(state.maxDeviationZscore24h).toBe(0);
  });
  it('shares parallel historical reads while computing fresh live features', async () => {
    seedHistory([[0.2], [0.3], [0.4]]);
    const states = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        fetchHistoricalOracleState('ETH', { ...live, maxDeviationPct: i + 1 })
      )
    );
    expect(mockLoad).toHaveBeenCalledTimes(1);
    expect(states[0].deviationVelocity1h).not.toBe(states[1].deviationVelocity1h);
    states[0].history[0].consensusPrice = 999;
    expect((await fetchHistoricalOracleState('ETH', live)).history[0].consensusPrice).toBe(100);
  });

  it('retries a failed query without caching it', async () => {
    mockLoad.mockRejectedValueOnce(new Error('temporary'));
    expect((await fetchHistoricalOracleState('ETH', live)).history).toEqual([]);
    seedHistory([[0.2]]);
    expect((await fetchHistoricalOracleState('ETH', live)).history).toHaveLength(1);
    expect(mockLoad).toHaveBeenCalledTimes(2);
  });

  it('drops rows with non-positive prices from the baseline', async () => {
    // participant_count is derived locally from the surviving row count on the
    // D1 path, so it cannot be invalid; the equivalent guard is the RPC's
    // price > 0 filter, mirrored by the local baseline computation.
    mockLoad.mockResolvedValue([
      {
        id: 1,
        snapshot_hour: hoursAgo(1),
        provider: 'chainlink',
        symbol: 'ETH',
        chain_id: 1,
        price: 0,
        consensus_price: 0,
        deviation_pct: 0.2,
        latency_ms: null,
        data_age_seconds: null,
        confidence: null,
        is_success: true,
        error_message: null,
      },
    ] as never);
    expect((await fetchHistoricalOracleState('ETH', live)).history).toEqual([]);
  });

  it('does not reuse a baseline across an hour boundary', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-09-27T05:59:59Z'));
    try {
      seedHistory([[0.2], [0.3], [0.4]]);
      await fetchHistoricalOracleState('ETH', live);
      clock.mockReturnValue(Date.parse('2026-09-27T06:00:01Z'));
      seedHistory([[0.2], [0.3], [0.4]]);
      await fetchHistoricalOracleState('ETH', live);
      expect(mockLoad).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });
});
