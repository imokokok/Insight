import { loadHourlyHistoryPage, resolveHourlyHistoryDatabase } from '@/lib/d1/hourlyHistory';

import { getLatencyStatistics } from '../latencyService';

jest.mock('@/lib/d1/hourlyHistory', () => ({
  loadHourlyHistoryPage: jest.fn(),
  resolveHourlyHistoryDatabase: jest.fn(),
}));

const db = { prepare: jest.fn() } as never;

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(resolveHourlyHistoryDatabase).mockResolvedValue(db);
});

function mockPage(rows: Array<Record<string, unknown>>, truncated = false) {
  jest.mocked(loadHourlyHistoryPage).mockResolvedValue({ rows: rows as never, truncated });
}

it('aggregates latency percentiles and success rates from the D1 hourly archive', async () => {
  mockPage([
    {
      id: 1,
      provider: 'chainlink',
      symbol: 'ETH',
      latency_ms: 10,
      is_success: true,
      snapshot_hour: '2026-09-18T00:00:00.000Z',
    },
    {
      id: 2,
      provider: 'chainlink',
      symbol: 'ETH',
      latency_ms: 900,
      is_success: false,
      snapshot_hour: '2026-09-18T01:00:00.000Z',
    },
    {
      id: 3,
      provider: 'chainlink',
      symbol: 'ETH',
      latency_ms: 900,
      is_success: true,
      snapshot_hour: '2026-09-18T02:00:00.000Z',
    },
    {
      id: 4,
      provider: 'chainlink',
      symbol: 'ETH',
      latency_ms: 900,
      is_success: true,
      snapshot_hour: '2026-09-18T03:00:00.000Z',
    },
  ]);

  const result = await getLatencyStatistics({
    from: '2026-09-18',
    to: '2026-09-19',
    provider: 'chainlink',
    symbol: 'ETH',
  });
  expect(loadHourlyHistoryPage).toHaveBeenCalledWith(
    db,
    '2026-09-18',
    '2026-09-20',
    expect.objectContaining({ providers: ['chainlink'], symbol: 'ETH', limit: 10001 })
  );
  expect(result).toMatchObject({
    sampleSize: 4,
    rowsExamined: 4,
    observationSource: 'hourly_price_snapshots',
    truncated: false,
    latencyDataAvailable: true,
    overall: { p50: 900, p95: 900, p99: 900 },
    entries: [{ successRate: 75 }],
  });
});

it('preserves an empty aggregate when the archive has no rows', async () => {
  mockPage([]);
  expect(await getLatencyStatistics({ from: '2026-09-18', to: '2026-09-18' })).toMatchObject({
    latencyDataAvailable: false,
    truncated: false,
    overall: null,
    entries: [],
  });
});

it('reports truncation instead of silently dropping rows beyond the 10,000-row cap', async () => {
  mockPage(
    [
      {
        id: 1,
        provider: 'chainlink',
        symbol: 'ETH',
        latency_ms: 5,
        is_success: true,
        snapshot_hour: '2026-09-18T00:00:00.000Z',
      },
    ],
    true
  );
  const result = await getLatencyStatistics({ from: '2026-09-18', to: '2026-09-18' });
  expect(result.truncated).toBe(true);
  expect(result.rowsExamined).toBe(1);
});

it('ignores non-finite latency samples while still counting the row', async () => {
  mockPage([
    {
      id: 1,
      provider: 'chainlink',
      symbol: 'ETH',
      latency_ms: null,
      is_success: true,
      snapshot_hour: '2026-09-18T00:00:00.000Z',
    },
  ]);
  const result = await getLatencyStatistics({ from: '2026-09-18', to: '2026-09-18' });
  expect(result).toMatchObject({
    sampleSize: 0,
    rowsExamined: 1,
    latencyDataAvailable: false,
    entries: [{ sampleSize: 0, successRate: 100 }],
  });
});
