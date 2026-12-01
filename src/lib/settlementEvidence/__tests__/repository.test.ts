import { neon } from '@neondatabase/serverless';

import { getTursoPriceClient } from '@/lib/turso/price/client';
import { ensureTursoPriceSchema } from '@/lib/turso/price/schema';

import { resetNeonSettlementClientForTests } from '../neonClient';
import { upsertWatchMarkets } from '../repository';

jest.mock('@/lib/turso/price/client', () => ({
  getTursoPriceClient: jest.fn(),
}));
jest.mock('@/lib/turso/price/schema', () => ({
  ensureTursoPriceSchema: jest.fn(),
}));
jest.mock('@neondatabase/serverless', () => ({
  neon: jest.fn(),
}));

const mockTursoBatch = jest.fn();
const mockTursoExecute = jest.fn();
const mockTursoClient = { batch: mockTursoBatch, execute: mockTursoExecute };
const mockNeonQuery = jest.fn();
const mockNeonTransaction = jest.fn();
const mockedNeonFactory = jest.mocked(neon);
const mockedGetTursoClient = jest.mocked(getTursoPriceClient);
const mockedEnsureSchema = jest.mocked(ensureTursoPriceSchema);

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
    resolutionSourceUrl: null,
    closed: false,
    declaredOutcome: null,
    outcomePricesJson: null,
    firstSeenMs: 1_800_000_000_000,
    updatedAtMs: 1_800_000_000_000,
  };
}

beforeEach(() => {
  delete process.env.NEON_SETTLEMENT_DATABASE_URL;
  resetNeonSettlementClientForTests();
  mockedNeonFactory.mockReset();
  mockedNeonFactory.mockReturnValue({
    query: mockNeonQuery,
    transaction: mockNeonTransaction,
  } as never);
  mockNeonQuery.mockReset().mockResolvedValue([]);
  mockNeonTransaction.mockReset().mockResolvedValue([]);
  mockTursoBatch.mockReset().mockResolvedValue([]);
  mockTursoExecute.mockReset().mockResolvedValue({});
  mockedGetTursoClient.mockReturnValue(mockTursoClient as never);
  mockedEnsureSchema.mockResolvedValue(undefined);
});

describe('settlement writer attribution', () => {
  it('reports a successful Neon batch without mirroring it to Turso', async () => {
    process.env.NEON_SETTLEMENT_DATABASE_URL = 'postgres://user:pass@ep.example.neon.tech/db';
    const observer = jest.fn();

    await expect(upsertWatchMarkets([watchRow()], observer)).resolves.toBe(1);

    expect(mockNeonTransaction).toHaveBeenCalledTimes(1);
    expect(mockTursoBatch).not.toHaveBeenCalled();
    expect(observer).toHaveBeenCalledWith(
      expect.objectContaining({
        writer: 'market_watch',
        backend: 'neon',
        fallback: false,
        fallbackReason: null,
        requestedRows: 1,
        success: true,
      })
    );
  });

  it('reports and completes a Turso fallback after a Neon write failure', async () => {
    process.env.NEON_SETTLEMENT_DATABASE_URL = 'postgres://user:pass@ep.example.neon.tech/db';
    mockNeonTransaction.mockRejectedValue(new Error('temporary Neon failure'));
    const observer = jest.fn();

    await expect(upsertWatchMarkets([watchRow()], observer)).resolves.toBe(1);

    expect(mockTursoBatch).toHaveBeenCalledTimes(1);
    expect(observer).toHaveBeenCalledWith(
      expect.objectContaining({
        writer: 'market_watch',
        backend: 'turso',
        fallback: true,
        fallbackReason: 'neon_write_error',
        requestedRows: 1,
        success: true,
      })
    );
  });

  it('distinguishes the configured Turso path from an outage fallback', async () => {
    const observer = jest.fn();

    await expect(upsertWatchMarkets([watchRow()], observer)).resolves.toBe(1);

    expect(mockedNeonFactory).not.toHaveBeenCalled();
    expect(mockTursoBatch).toHaveBeenCalledTimes(1);
    expect(observer).toHaveBeenCalledWith(
      expect.objectContaining({
        backend: 'turso',
        fallback: false,
        fallbackReason: 'neon_unconfigured',
        success: true,
      })
    );
  });
});
