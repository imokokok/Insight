import { createServiceRoleClient } from '@/lib/supabase/server';

import { getApiUsage } from './apiUsageQueries';
import { getCronHealth } from './opsQueries';

const mockReadApiUsageWindow = jest.fn();
const mockD1Database = {};
const mockGetApiKeyUsageD1Database = jest.fn();

jest.mock('@/lib/d1/apiKeyUsageRepository', () => ({
  API_USAGE_HISTOGRAM_BIN_COUNT: 24,
  getApiKeyUsageD1DatabaseFromWorker: (...args: unknown[]) => mockGetApiKeyUsageD1Database(...args),
  readApiKeyUsageWindowWithDrops: (...args: unknown[]) => mockReadApiUsageWindow(...args),
}));

jest.mock('@/lib/supabase/server', () => ({ createServiceRoleClient: jest.fn() }));

beforeEach(() => {
  mockGetApiKeyUsageD1Database.mockReset().mockResolvedValue(mockD1Database);
});

const mockCreateClient = createServiceRoleClient as jest.MockedFunction<
  typeof createServiceRoleClient
>;

describe('getCronHealth', () => {
  it('starts independent freshness queries together and retains partial-error reporting', async () => {
    type QueryResult = {
      data: Record<string, string>[] | null;
      error: { message: string } | null;
    };
    const pending = new Map<string, (result: QueryResult) => void>();
    mockCreateClient.mockImplementation(
      () =>
        ({
          from: (table: string) => ({
            select: () => ({
              order: () => ({
                limit: () => new Promise<QueryResult>((resolve) => pending.set(table, resolve)),
              }),
            }),
          }),
        }) as unknown as ReturnType<typeof createServiceRoleClient>
    );

    const healthPromise = getCronHealth();
    expect(pending.size).toBe(3);

    pending.get('hourly_price_snapshots')!({
      data: [{ snapshot_hour: new Date().toISOString() }],
      error: null,
    });
    pending.get('oracle_reputation')!({ data: null, error: { message: 'unavailable' } });
    pending.get('pre_trade_checks')!({
      data: [{ created_at: new Date().toISOString() }],
      error: null,
    });

    const health = await healthPromise;
    expect(health.jobs).toHaveLength(3);
    expect(health.jobs[0].stale).toBe(false);
    expect(health.jobs[1].stale).toBe(true);
    expect(health.errored).toBe(true);
  });
});

describe('getApiUsage', () => {
  afterEach(() => jest.useRealTimers());

  it('aggregates closed D1 hour/key snapshots and marks histogram percentiles approximate', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-07T13:45:00.000Z'));
    const bucketTwo = Array.from({ length: 24 }, (_, index) => (index === 2 ? 2 : 0));
    const bucketFour = Array.from({ length: 24 }, (_, index) => (index === 4 ? 1 : 0));
    mockReadApiUsageWindow.mockResolvedValueOnce({
      rows: [
        {
          apiKeyHash: 'a'.repeat(64),
          hourStart: '2026-12-06T06:00:00.000Z',
          metricsJson: '{}',
          metrics: {
            '/api/v1/prices': {
              requests: 2,
              errors: 1,
              latencySumMs: 15,
              latencyHistogram: bucketTwo,
            },
          },
        },
        {
          apiKeyHash: 'b'.repeat(64),
          hourStart: '2026-12-06T06:00:00.000Z',
          metricsJson: '{}',
          metrics: {
            '/api/v1/markets': {
              requests: 1,
              errors: 0,
              latencySumMs: 12,
              latencyHistogram: bucketFour,
            },
          },
        },
      ],
      droppedCount: 7,
    });

    const usage = await getApiUsage(37);

    expect(usage).toMatchObject({
      windowHours: 37,
      finalizedThrough: '2026-12-07T13:00:00.000Z',
      totalRequests: 3,
      totalErrors: 1,
      capacityDroppedRequests: 7,
      errorRatePct: 33.33,
      latencyPercentilesApproximate: true,
    });
    expect(mockReadApiUsageWindow).toHaveBeenCalledWith(
      expect.anything(),
      '2026-12-06T00:00:00.000Z',
      '2026-12-07T13:00:00.000Z'
    );
    expect(usage.byHour).toHaveLength(1);
    expect(usage.byHour[0]).toMatchObject({ hour: '2026-12-06T06', requests: 3, errors: 1 });
    expect(usage.byHour[0].p50).not.toBeNull();
    expect(usage.byHour[0].p95).not.toBeNull();
    expect(usage.byEndpoint).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ endpoint: '/api/v1/prices', requests: 2, errors: 1, avgMs: 7.5 }),
        expect.objectContaining({ endpoint: '/api/v1/markets', requests: 1, errors: 0, avgMs: 12 }),
      ])
    );
  });

  it('reports an incomplete result when the bounded ops window overflows', async () => {
    mockReadApiUsageWindow.mockRejectedValueOnce(new Error('API_USAGE_WINDOW_LIMIT_EXCEEDED'));

    const usage = await getApiUsage(38);

    expect(usage).toMatchObject({
      finalizedThrough: expect.any(String),
      totalRequests: 0,
      totalErrors: 0,
      errorRatePct: null,
      byHour: [],
      byEndpoint: [],
      errored: true,
      latencyPercentilesApproximate: true,
    });
  });
});
