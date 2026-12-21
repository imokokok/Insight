import {
  persistReputationD1Batch,
  resolveReputationD1Binding,
  trimReputationD1History,
  type ReputationD1Database,
  type ReputationD1HistoryRow,
  type ReputationD1ProviderPolicy,
} from '@/lib/d1/reputationRepository';
import { insertTursoReputationHistory } from '@/lib/turso/ops/reputationRepository';
import { OracleProvider } from '@/types/oracle';
import { FailureMode } from '@/types/oracle/signals';

import { oracleSupportedSymbols } from '../../constants/supportedSymbols';
import { FALLBACK_TOP_SYMBOLS, reputationService } from '../reputationService';

jest.mock('@/lib/oracles/utils/dynamicFeedResolver', () => ({
  getAllActiveFeedsByProvider: async () => new Map(),
}));

jest.mock('@/lib/oracles/factory', () => ({
  getDefaultFactory: jest.fn(() => ({ getClient: jest.fn() })),
}));

jest.mock('@/lib/supabase/server', () => ({
  createServiceRoleClient: () => ({}),
}));

jest.mock('@/lib/turso/ops/client', () => ({
  getTursoOpsClient: () => ({}),
}));

jest.mock('@/lib/turso/ops/schema', () => ({
  ensureTursoOpsSchema: jest.fn(),
}));

// D1 mode reads the active feed registry before scoring. Return a minimal
// chainlink-only registry whose symbols match the fallback basket so the
// batch-writer assertions stay stable.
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

// The jest config sets resetMocks: true, so module-factory jest.fn(impl)
// implementations would be wiped between tests; plain functions are used for
// stubs that no assertion depends on, and assertions rely on jest.fn() call
// records only (which resetMocks preserves across tests, clearing calls).
jest.mock('@/lib/turso/ops/reputationRepository', () => ({
  readTursoReputationMode: (value?: string) =>
    value ?? process.env.TURSO_REPUTATION_MODE ?? 'supabase',
  insertTursoReputationHistory: jest.fn(),
  aggregateTursoOracleReputation: jest.fn(),
  trimTursoReputationHistory: () => 0,
  readTursoOracleReputation: jest.fn(),
  readTursoOracleReputations: jest.fn(),
  readTursoReputationTrend: jest.fn(),
  readLatestReputationTrendRowsByKeyset: jest.fn(),
  seedTursoOracleReputations: jest.fn(),
  roundPostgresNumericToScale: (value: number) => value,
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
  const previousEnv = { ...process.env };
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
    process.env.TURSO_REPUTATION_MODE = 'turso';
    resolveMock.mockResolvedValue(DB);
    persistMock.mockResolvedValue({ inserted: FALLBACK_TOP_SYMBOLS.length, scored: 1 });
    trimMock.mockResolvedValue(0);
    installServiceSpies();
  });

  afterEach(() => {
    process.env.REPUTATION_STORAGE = previousEnv.REPUTATION_STORAGE;
    if (previousEnv.REPUTATION_STORAGE === undefined) delete process.env.REPUTATION_STORAGE;
    process.env.TURSO_REPUTATION_MODE = previousEnv.TURSO_REPUTATION_MODE;
    if (previousEnv.TURSO_REPUTATION_MODE === undefined) delete process.env.TURSO_REPUTATION_MODE;
  });

  it('routes the computed slot to the D1 batch writer with provider policies', async () => {
    process.env.REPUTATION_STORAGE = 'd1';

    const result = await reputationService.calculateAndStore({ snapshotTime: SLOT });

    expect(result).toEqual({
      total: FALLBACK_TOP_SYMBOLS.length,
      success: FALLBACK_TOP_SYMBOLS.length,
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
    // One row per fallback symbol, all bound to the same replay-safe slot.
    expect(rows).toHaveLength(FALLBACK_TOP_SYMBOLS.length);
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
    expect(insertTursoReputationHistory).not.toHaveBeenCalled();
  });

  it('truncates oversized error messages to the D1 statement limit', async () => {
    process.env.REPUTATION_STORAGE = 'd1';
    installServiceSpies({ entryOverrides: { error_message: 'x'.repeat(3000) } });

    await reputationService.calculateAndStore({ snapshotTime: SLOT });

    const rows = persistMock.mock.calls[0][1] as ReputationD1HistoryRow[];
    expect(
      rows.every((row) => row.error_message !== null && row.error_message.length === 2048)
    ).toBe(true);
  });

  it('keeps the legacy Turso writer when REPUTATION_STORAGE is not d1', async () => {
    delete process.env.REPUTATION_STORAGE;

    const result = await reputationService.calculateAndStore({ snapshotTime: SLOT });

    expect(result).toEqual({
      total: FALLBACK_TOP_SYMBOLS.length,
      success: FALLBACK_TOP_SYMBOLS.length,
      failed: 0,
    });
    expect(persistMock).not.toHaveBeenCalled();
    expect(trimMock).not.toHaveBeenCalled();
    expect(insertTursoReputationHistory).toHaveBeenCalledTimes(1);
    const [client, rows] = (insertTursoReputationHistory as jest.Mock).mock.calls[0];
    expect(client).toEqual({});
    expect(rows).toHaveLength(FALLBACK_TOP_SYMBOLS.length);
  });
});
