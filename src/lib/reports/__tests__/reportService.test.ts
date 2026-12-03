import { getMlOutcomeMetrics } from '@/lib/api/services/mlOutcomeMetrics';
import { getModelStatus } from '@/lib/ml/inference';
import { createServiceRoleClient } from '@/lib/supabase/server';

import { buildMlModelHealth, reportService } from '../reportService';

jest.mock('@/lib/supabase/snapshotArchives', () => ({
  loadArchivedSnapshots: async () => [],
  loadLatestArchiveDay: async () => null,
}));

jest.mock('@/lib/supabase/server');
jest.mock('@/lib/api/services/mlOutcomeMetrics', () => ({ getMlOutcomeMetrics: jest.fn() }));
jest.mock('@/lib/ml/inference', () => ({ getModelStatus: jest.fn() }));

const mockedCreateServiceRoleClient = createServiceRoleClient as jest.MockedFunction<
  typeof createServiceRoleClient
>;
const mockedGetMlOutcomeMetrics = getMlOutcomeMetrics as jest.MockedFunction<
  typeof getMlOutcomeMetrics
>;
const mockedGetModelStatus = getModelStatus as jest.MockedFunction<typeof getModelStatus>;

describe('buildMlModelHealth', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.resetAllMocks();
  });

  it('surfaces stale model age, test sample support, market labels, and both realized horizons', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-03T00:00:00.000Z'));
    mockedGetModelStatus.mockReturnValue({
      active: true,
      trainedAt: '2026-10-01T00:00:00.000Z',
      metrics: {
        '1h': {
          n_train: 100,
          n_validation: 20,
          n_test: 30,
          n_positive_test: 2,
          n_positive_episodes_test: 1,
          n_market_reference_test: 24,
          n_pos_divergence_test: 1,
        },
        '6h': {
          n_train: 200,
          n_validation: 40,
          n_test: 50,
          n_positive_test: 8,
          n_positive_episodes_test: 5,
          n_market_reference_test: 42,
          n_pos_divergence_test: 3,
        },
      },
      horizonDetails: [
        {
          name: '1h',
          verified: true,
          evalWindowHours: 1,
          auc: 0.62,
          precision: 0.4,
          recall: 0.5,
          mediumThreshold: 0.25,
          highThreshold: 0.55,
        },
        {
          name: '6h',
          verified: true,
          evalWindowHours: 6,
          auc: 0.71,
          precision: 0.6,
          recall: 0.7,
          mediumThreshold: 0.3,
          highThreshold: 0.65,
        },
      ],
      horizons: ['1h', '6h'],
      featureSchemaVersion: 5,
      labelSpecVersion: 2,
      mediumThreshold: 0.3,
      highThreshold: 0.6,
    });
    mockedGetMlOutcomeMetrics.mockResolvedValue({
      windowHours: 168,
      labeled: 12,
      positives: 2,
      baseRate: 1 / 6,
      auc: 0.75,
      buckets: [],
      byClass: { stable: null, volatile: null },
      operatingThresholds: { medium: 0.3, high: 0.6 },
      byHorizon: {
        '1h': {
          labeled: 5,
          positives: 1,
          baseRate: 0.2,
          auc: 0.8,
          buckets: [],
          byClass: { stable: null, volatile: null },
          operatingThresholds: { medium: 0.3, high: 0.6 },
        },
        '6h': {
          labeled: 7,
          positives: 1,
          baseRate: 1 / 7,
          auc: 0.7,
          buckets: [],
          byClass: { stable: null, volatile: null },
          operatingThresholds: { medium: 0.3, high: 0.6 },
        },
      },
    });

    const health = await buildMlModelHealth();

    expect(health).toMatchObject({
      active: true,
      ageDays: 63,
      freshness: 'stale',
      reviewAfterDays: 30,
      horizons: [
        {
          name: '1h',
          trainSamples: 100,
          validationSamples: 20,
          testSamples: 30,
          testPositives: 2,
          testPositiveEpisodes: 1,
          marketReferenceTestSamples: 24,
          marketDivergenceTestPositives: 1,
          highThreshold: 0.55,
        },
        {
          name: '6h',
          trainSamples: 200,
          validationSamples: 40,
          testSamples: 50,
          testPositives: 8,
          testPositiveEpisodes: 5,
          marketReferenceTestSamples: 42,
          marketDivergenceTestPositives: 3,
          highThreshold: 0.65,
        },
      ],
      realized: {
        windowHours: 168,
        labeled: 12,
        byHorizon: {
          '1h': { labeled: 5, positives: 1, auc: 0.8 },
          '6h': { labeled: 7, positives: 1, auc: 0.7 },
        },
      },
    });
  });

  it('keeps invalid or future training timestamps at unknown freshness', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-03T00:00:00.000Z'));
    mockedGetModelStatus.mockReturnValue({
      active: true,
      trainedAt: 'invalid-date',
      metrics: {},
      horizonDetails: [],
      horizons: [],
      featureSchemaVersion: 5,
      labelSpecVersion: 2,
      mediumThreshold: null,
      highThreshold: null,
    });
    mockedGetMlOutcomeMetrics.mockRejectedValue(new Error('metrics unavailable'));

    await expect(buildMlModelHealth()).resolves.toMatchObject({
      freshness: 'unknown',
      ageDays: null,
      realized: null,
    });
  });

  it('preserves empty realized samples as missing feedback rather than a zero-error result', async () => {
    mockedGetModelStatus.mockReturnValue({
      active: true,
      trainedAt: '2026-12-03T00:00:00.000Z',
      metrics: {},
      horizonDetails: [],
      horizons: [],
      featureSchemaVersion: 5,
      labelSpecVersion: 2,
      mediumThreshold: null,
      highThreshold: null,
    });
    const emptyHorizon = {
      labeled: 0,
      positives: 0,
      baseRate: null,
      auc: null,
      buckets: [],
      byClass: { stable: null, volatile: null },
      operatingThresholds: { medium: 0.3, high: 0.6 },
    };
    mockedGetMlOutcomeMetrics.mockResolvedValue({
      windowHours: 168,
      labeled: 0,
      positives: 0,
      baseRate: null,
      auc: null,
      buckets: [],
      byClass: { stable: null, volatile: null },
      operatingThresholds: { medium: 0.3, high: 0.6 },
      byHorizon: { '1h': emptyHorizon, '6h': emptyHorizon },
    });

    await expect(buildMlModelHealth()).resolves.toMatchObject({
      freshness: 'current',
      realized: {
        labeled: 0,
        positives: 0,
        auc: null,
        byHorizon: {
          '1h': { labeled: 0, positives: 0, auc: null },
          '6h': { labeled: 0, positives: 0, auc: null },
        },
      },
    });
  });
});

describe('reportService.generateDailyReport', () => {
  it('refuses to persist a successful-looking report when the day has no snapshots', async () => {
    const range = jest.fn().mockResolvedValue({ data: [], count: 0, error: null });
    const query = {
      gte: jest.fn(),
      lt: jest.fn(),
      order: jest.fn(),
      range,
    };
    query.gte.mockReturnValue(query);
    query.lt.mockReturnValue(query);
    query.order.mockReturnValue(query);
    const from = jest.fn().mockReturnValue({ select: jest.fn().mockReturnValue(query) });
    mockedCreateServiceRoleClient.mockReturnValue({ from } as never);

    await expect(reportService.generateDailyReport('2026-09-12')).rejects.toThrow(
      'no hourly price snapshots are available'
    );
    expect(from).toHaveBeenCalledTimes(1);
  });
});

describe('reportService.upsertHourlySnapshots', () => {
  it('delegates conditional hourly writes to the database function', async () => {
    const rpc = jest.fn().mockResolvedValue({ data: 1, error: null });
    mockedCreateServiceRoleClient.mockReturnValue({ rpc } as never);

    await expect(
      reportService.upsertHourlySnapshots([
        {
          snapshotHour: new Date('2026-10-25T13:00:00.000Z'),
          provider: 'dia',
          symbol: 'ETH',
          chainId: 1,
          price: 3210.5,
          isSuccess: true,
        },
      ])
    ).resolves.toBe(1);

    expect(rpc).toHaveBeenCalledWith('upsert_hourly_price_snapshots', {
      p_rows: [
        expect.objectContaining({
          snapshot_hour: '2026-10-25T13:00:00.000Z',
          provider: 'dia',
          symbol: 'ETH',
          chain_id: 1,
          is_success: true,
        }),
      ],
    });
  });
});
