import { neon } from '@neondatabase/serverless';

import { getTursoPriceClient } from '@/lib/turso/price/client';
import { ensureTursoPriceSchema } from '@/lib/turso/price/schema';

import { SETTLEMENT_MARKET_BINDINGS, type SettlementMarketBinding } from '../marketBindings';
import { resetNeonSettlementClientForTests } from '../neonClient';
import {
  ensureSettlementEvidenceSchema,
  getOracleConsensusObservations,
  getWatchMarket,
  upsertWatchMarkets,
} from '../repository';

jest.mock('@neondatabase/serverless', () => ({
  neon: jest.fn(),
}));
jest.mock('@/lib/turso/price/client', () => ({
  getTursoPriceClient: jest.fn(),
}));
jest.mock('@/lib/turso/price/schema', () => ({
  ensureTursoPriceSchema: jest.fn(),
}));

const mockNeonQuery = jest.fn();
const mockNeonTransaction = jest.fn();
const mockedNeonFactory = jest.mocked(neon);
const mockedGetTursoPriceClient = jest.mocked(getTursoPriceClient);
const mockedEnsureTursoPriceSchema = jest.mocked(ensureTursoPriceSchema);

function watchRow() {
  return {
    marketSlug: 'btc-updown-5m-2026-11-05',
    gammaId: 'gamma-1',
    question: 'Bitcoin Up or Down?',
    asset: 'BTC',
    windowSeconds: 300,
    windowStartMs: 1_800_000_000_000,
    windowEndMs: 1_800_000_300_000,
    settlementVenue: 'chainlink-stream' as const,
    resolutionSourceUrl: 'https://data.chain.link/streams/btc-usd',
    closed: false,
    declaredOutcome: null,
    outcomePricesJson: null,
    ruleText: 'Reviewed test fixture rule',
    outcomesJson: JSON.stringify([
      { name: 'Up', id: 'up-id' },
      { name: 'Down', id: 'down-id' },
    ]),
    firstSeenMs: 1_800_000_000_000,
    updatedAtMs: 1_800_000_000_000,
  };
}

beforeAll(() => {
  const row = watchRow();
  const bindings = SETTLEMENT_MARKET_BINDINGS as SettlementMarketBinding[];
  for (const slug of [row.marketSlug, 'market-1']) {
    bindings.push({
      gammaId: row.gammaId,
      slug,
      asset: row.asset,
      question: row.question,
      resolutionSource: row.resolutionSourceUrl!,
      ruleText: 'Reviewed test fixture rule',
      outcomes: [
        { name: 'Up', id: 'up-id' },
        { name: 'Down', id: 'down-id' },
      ],
    });
  }
});

afterAll(() => {
  (SETTLEMENT_MARKET_BINDINGS as SettlementMarketBinding[]).length = 0;
});

beforeEach(() => {
  delete process.env.NEON_SETTLEMENT_DATABASE_URL;
  delete process.env.NEON_SETTLEMENT_READ_ENABLED;
  process.env.NEON_SETTLEMENT_ORACLE_SOURCE_MODE = 'neon';
  resetNeonSettlementClientForTests();
  mockedGetTursoPriceClient.mockClear();
  mockedEnsureTursoPriceSchema.mockClear();
  mockedNeonFactory.mockReset();
  mockedNeonFactory.mockReturnValue({
    query: mockNeonQuery,
    transaction: mockNeonTransaction,
  } as never);
  mockNeonQuery.mockReset().mockResolvedValue([]);
  mockNeonTransaction.mockReset().mockResolvedValue([]);
});

describe('Neon-only settlement repository', () => {
  it('writes a successful batch to Neon and reports no fallback', async () => {
    process.env.NEON_SETTLEMENT_DATABASE_URL = 'postgres://user:pass@ep.example.neon.tech/db';
    const observer = jest.fn();

    await expect(upsertWatchMarkets([watchRow()], observer)).resolves.toBe(1);

    expect(mockNeonTransaction).toHaveBeenCalledTimes(1);
    expect(observer).toHaveBeenCalledWith(
      expect.objectContaining({
        writer: 'market_watch',
        backend: 'neon',
        fallback: false,
        fallbackReason: null,
        failureReason: null,
        requestedRows: 1,
        success: true,
      })
    );
  });

  it('fails closed when Neon is not configured', async () => {
    const observer = jest.fn();

    await expect(upsertWatchMarkets([watchRow()], observer)).rejects.toThrow(
      'NEON_SETTLEMENT_DATABASE_URL'
    );

    expect(mockedNeonFactory).not.toHaveBeenCalled();
    expect(mockNeonTransaction).not.toHaveBeenCalled();
    expect(observer).toHaveBeenCalledWith(
      expect.objectContaining({
        backend: 'neon',
        fallback: false,
        fallbackReason: null,
        failureReason: 'neon_unconfigured',
        success: false,
      })
    );
  });

  it('fails closed when Neon client configuration throws', async () => {
    process.env.NEON_SETTLEMENT_DATABASE_URL = 'postgres://user:pass@ep.example.neon.tech/db';
    mockedNeonFactory.mockImplementation(() => {
      throw new Error('invalid Neon client configuration');
    });
    const observer = jest.fn();

    await expect(upsertWatchMarkets([watchRow()], observer)).rejects.toThrow(
      'invalid Neon client configuration'
    );

    expect(mockNeonTransaction).not.toHaveBeenCalled();
    expect(observer).toHaveBeenCalledWith(
      expect.objectContaining({
        backend: 'neon',
        fallback: false,
        fallbackReason: null,
        failureReason: 'neon_configuration_error',
        success: false,
      })
    );
  });

  it('propagates Neon write failures without falling back', async () => {
    process.env.NEON_SETTLEMENT_DATABASE_URL = 'postgres://user:pass@ep.example.neon.tech/db';
    mockNeonTransaction.mockRejectedValue(new Error('temporary Neon failure'));
    const observer = jest.fn();

    await expect(upsertWatchMarkets([watchRow()], observer)).rejects.toThrow(
      'temporary Neon failure'
    );

    expect(mockNeonTransaction).toHaveBeenCalledTimes(1);
    expect(observer).toHaveBeenCalledWith(
      expect.objectContaining({
        backend: 'neon',
        fallback: false,
        fallbackReason: null,
        failureReason: 'neon_write_error',
        success: false,
      })
    );
  });

  it('fails closed when the settlement read gate is off', async () => {
    await expect(getWatchMarket('market-1')).rejects.toThrow('NEON_SETTLEMENT_READ_ENABLED');
    expect(mockedNeonFactory).not.toHaveBeenCalled();
    expect(mockNeonQuery).not.toHaveBeenCalled();
  });

  it('fails closed when reads are enabled but Neon is not configured', async () => {
    process.env.NEON_SETTLEMENT_READ_ENABLED = 'true';

    await expect(getWatchMarket('market-1')).rejects.toThrow('NEON_SETTLEMENT_DATABASE_URL');
    expect(mockedNeonFactory).not.toHaveBeenCalled();
    expect(mockNeonQuery).not.toHaveBeenCalled();
  });

  it('propagates Neon read failures', async () => {
    process.env.NEON_SETTLEMENT_DATABASE_URL = 'postgres://user:pass@ep.example.neon.tech/db';
    process.env.NEON_SETTLEMENT_READ_ENABLED = 'true';
    mockNeonQuery.mockRejectedValue(new Error('temporary Neon query failure'));

    await expect(getWatchMarket('market-1')).rejects.toThrow('temporary Neon query failure');
    expect(mockNeonQuery).toHaveBeenCalledTimes(1);
  });

  it('reads oracle consensus observations through the gated Neon client', async () => {
    process.env.NEON_SETTLEMENT_DATABASE_URL = 'postgres://user:pass@ep.example.neon.tech/db';
    process.env.NEON_SETTLEMENT_READ_ENABLED = 'true';
    mockNeonQuery.mockResolvedValue([
      { slot_ms: 1_800_000_000_000, consensus_price_e8: '200000000000' },
    ]);

    await expect(
      getOracleConsensusObservations('btc', 1_799_999_000_000, 1_800_001_000_000)
    ).resolves.toEqual([{ slotMs: 1_800_000_000_000, consensusPrice: 2000 }]);

    expect(mockNeonQuery).toHaveBeenCalledTimes(1);
    expect(mockNeonQuery.mock.calls[0][0]).toContain('price_snapshots');
  });

  it('checks Neon configuration without creating or querying a schema', async () => {
    process.env.NEON_SETTLEMENT_DATABASE_URL = 'postgres://user:pass@ep.example.neon.tech/db';

    await expect(ensureSettlementEvidenceSchema()).resolves.toBeUndefined();

    expect(mockNeonQuery).not.toHaveBeenCalled();
    expect(mockNeonTransaction).not.toHaveBeenCalled();
  });

  it('fails schema readiness when Neon is not configured', async () => {
    await expect(ensureSettlementEvidenceSchema()).rejects.toThrow('NEON_SETTLEMENT_DATABASE_URL');
  });
});

afterEach(() => {
  expect(mockedGetTursoPriceClient).not.toHaveBeenCalled();
  expect(mockedEnsureTursoPriceSchema).not.toHaveBeenCalled();
});
