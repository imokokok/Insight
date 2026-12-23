import {
  persistReputationD1Batch,
  resolveReputationD1Binding,
  trimReputationD1History,
  type ReputationD1Database,
  type ReputationD1HistoryRow,
  type ReputationD1ProviderPolicy,
} from '@/lib/d1/reputationRepository';
import { OracleProvider } from '@/types/oracle';
import { FailureMode } from '@/types/oracle/signals';

import { oracleSupportedSymbols } from '../../constants/supportedSymbols';
import { reputationService } from '../reputationService';

jest.mock('@/lib/oracles/factory', () => ({
  getDefaultFactory: jest.fn(() => ({ getClient: jest.fn() })),
}));

const REGISTRY_SYMBOLS = ['BTC', 'ETH', 'SOL', 'BNB', 'USDC', 'USDT', 'DAI', 'XRP'] as const;

// calculateAndStore reads the active D1 feed registry before scoring. Return a
// minimal chainlink-only registry whose symbols match the test basket.
jest.mock('@/lib/d1/feedRegistry', () => ({
  FEED_REGISTRY_TARGET_SCHEMA_VERSION: 2,
  readActiveFeedRegistry: async () => ({
    feeds: ['BTC', 'ETH', 'SOL', 'BNB', 'USDC', 'USDT', 'DAI', 'XRP'].map((symbol) => ({
      provider: 'chainlink',
      symbol,
    })),
    version: 'test',
    versionHash: 'test',
    publishedAtMs: 0,
    freshnessDeadlineMs: 0,
    sourceCutoffUtc: '2026-12-20T00:00:00.000Z',
    targetSchemaVersion: 2,
  }),
}));

jest.mock('@/lib/d1/reputationRepository', () => {
  const actual = jest.requireActual('@/lib/d1/reputationRepository');
  return {
    ...actual,
    resolveReputationD1Binding: jest.fn(),
    persistReputationD1Batch: jest.fn(),
    trimReputationD1History: jest.fn(),
  };
});

const SLOT = '2026-12-20T00:00:00.000Z';
const DB = {
  prepare: () => ({}),
  withSession: () => ({ prepare: () => ({}) }),
} as unknown as ReputationD1Database;

const service = reputationService as unknown as Record<string, unknown>;

function makeEntry(symbol: string, overrides: Record<string, unknown> = {}) {
  return {
    provider: OracleProvider.CHAINLINK,
    symbol,
    price: 50000,
    consensus_price: 50000,
    deviation_pct: 0.1,
    latency_ms: 120,
    confidence: 0.9,
    data_age_seconds: 30,
    is_success: true,
    error_message: undefined,
    failure_mode: FailureMode.NONE,
    signal_vector: null,
    consensus_context: null,
    ...overrides,
  };
}

function installServiceSpies(options: { entryOverrides?: Record<string, unknown> } = {}) {
  (service.calculateSymbolEntries as jest.Mock).mockImplementation(
    async (_factory: unknown, symbol: string) => ({
      entries: [makeEntry(symbol, options.entryOverrides)],
      total: 1,
      success: 1,
      failed: 0,
    })
  );
  (service.getSupportedChainsCount as jest.Mock).mockReturnValue(3);
}

describe('reputationService calculateAndStore D1 writer', () => {
  let resolveMock: jest.Mock;
  let persistMock: jest.Mock;
  let trimMock: jest.Mock;

  beforeAll(() => {
    (service.calculateSymbolEntries as jest.Mock) = jest.fn();
    (service.getSupportedChainsCount as jest.Mock) = jest.fn();
    resolveMock = resolveReputationD1Binding as unknown as jest.Mock;
    persistMock = persistReputationD1Batch as unknown as jest.Mock;
    trimMock = trimReputationD1History as unknown as jest.Mock;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    resolveMock.mockResolvedValue(DB);
    persistMock.mockResolvedValue({ inserted: REGISTRY_SYMBOLS.length, scored: 1 });
    trimMock.mockResolvedValue(0);
    installServiceSpies();
  });

  it('routes the computed slot to the D1 batch writer with provider policies', async () => {
    const result = await reputationService.calculateAndStore({ snapshotTime: SLOT });

    expect(result).toEqual({
      total: REGISTRY_SYMBOLS.length,
      success: REGISTRY_SYMBOLS.length,
      failed: 0,
    });
    expect(persistMock).toHaveBeenCalledTimes(1);
    const [db, rows, policies, calculatedAt] = persistMock.mock.calls[0] as [
      ReputationD1Database,
      ReputationD1HistoryRow[],
      ReputationD1ProviderPolicy[],
      Date,
    ];
    expect(db).toBe(DB);
    // One row per registry symbol, all bound to the same replay-safe slot.
    expect(rows).toHaveLength(REGISTRY_SYMBOLS.length);
    expect(new Set(rows.map((row) => row.snapshot_time))).toEqual(new Set([SLOT]));
    expect(rows.every((row) => row.provider === 'chainlink')).toBe(true);
    expect(calculatedAt.toISOString()).toBe(SLOT);
    expect(policies).toEqual([
      {
        provider: 'chainlink',
        latencyBaseline: 1200,
        supportedSymbolsCount: oracleSupportedSymbols.chainlink.length,
        supportedChainsCount: 3,
      },
    ]);
    expect(trimMock).toHaveBeenCalledWith(DB, 7);
  });

  it('truncates oversized error messages to the D1 statement limit', async () => {
    installServiceSpies({ entryOverrides: { error_message: 'x'.repeat(3000) } });

    await reputationService.calculateAndStore({ snapshotTime: SLOT });

    const rows = persistMock.mock.calls[0][1] as ReputationD1HistoryRow[];
    expect(
      rows.every((row) => row.error_message !== null && row.error_message.length === 2048)
    ).toBe(true);
  });
});
