/** @jest-environment node */

import {
  getHistoricalPricesFromDatabase,
  getLatestPriceSnapshotFromDatabase,
  getPriceFromDatabase,
  savePriceToDatabase,
  savePricesToDatabase,
} from '../storage';

const mockLatest = jest.fn();
const mockHistoryPage = jest.fn();
const mockLoggerError = jest.fn();
const mockEnsureSchema = jest.fn();
const mockClient = {};

jest.mock('@/lib/turso/price/client', () => ({
  getTursoPriceClient: () => mockClient,
}));
jest.mock('@/lib/turso/price/historyRepository', () => ({
  loadTursoLatestPrice: (...args: unknown[]) => mockLatest(...args),
  loadTursoPriceHistoryPage: (...args: unknown[]) => mockHistoryPage(...args),
}));
jest.mock('@/lib/turso/price/schema', () => ({
  ensureTursoPriceSchema: (...args: unknown[]) => mockEnsureSchema(...args),
}));
jest.mock('@/lib/utils/logger', () => ({
  createLogger: () => ({ error: (...args: unknown[]) => mockLoggerError(...args) }),
  normalizeError: (error: unknown) => error,
}));

function makeSnapshot(timestamp: string) {
  return {
    snapshot_ts: timestamp,
    provider: 'chainlink',
    symbol: 'BTC',
    chain_id: 1,
    price: 50_100,
    confidence: 0.98,
    data_age_seconds: 90,
    is_success: true,
  };
}

describe('canonical Turso oracle storage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockEnsureSchema.mockResolvedValue(undefined);
  });

  it('does not write excluded rich price_records rows', async () => {
    await expect(
      savePriceToDatabase({
        provider: 'chainlink',
        symbol: 'BTC',
        price: 50_100,
        timestamp: Date.now(),
      })
    ).resolves.toBe(false);
    await expect(savePricesToDatabase([])).resolves.toBe(0);
  });

  it('reads the newest canonical price as an outage fallback', async () => {
    const snapshotTs = new Date().toISOString();
    mockLatest.mockResolvedValue(makeSnapshot(snapshotTs));

    const fallback = await getLatestPriceSnapshotFromDatabase('chainlink', 'BTC', 'ethereum');

    expect(fallback).toMatchObject({
      provider: 'chainlink',
      symbol: 'BTC',
      chain: 'ethereum',
      price: 50_100,
      source: 'price_snapshots',
    });
    expect(fallback?.timestamp).toBe(Date.parse(snapshotTs) - 90_000);
    expect(mockLatest).toHaveBeenCalledWith(mockClient, {
      provider: 'chainlink',
      symbol: 'BTC',
      chainId: 1,
      successOnly: true,
    });
    expect(mockEnsureSchema).toHaveBeenCalledWith(mockClient);
    expect(mockLoggerError.mock.calls).toEqual([]);
  });

  it('reads the latest price from Turso price_latest', async () => {
    const snapshotTs = new Date().toISOString();
    mockLatest.mockResolvedValue(makeSnapshot(snapshotTs));

    const price = await getPriceFromDatabase('chainlink', 'BTC', 'ethereum');

    expect(price?.source).toBe('price_latest');
    expect(price?.timestamp).toBe(Date.parse(snapshotTs) - 90_000);
  });

  it('reads bounded history from Turso price_snapshots', async () => {
    const snapshotTs = new Date().toISOString();
    mockHistoryPage.mockResolvedValue([makeSnapshot(snapshotTs)]);

    const prices = await getHistoricalPricesFromDatabase('chainlink', 'BTC', 'ethereum', 48);

    expect(prices).toHaveLength(1);
    expect(prices?.[0]).toMatchObject({
      provider: 'chainlink',
      symbol: 'BTC',
      chain: 'ethereum',
      price: 50_100,
      source: 'price_snapshots',
    });
    expect(mockHistoryPage).toHaveBeenCalledWith(
      mockClient,
      expect.any(Number),
      expect.any(Number),
      {
        providers: ['chainlink'],
        symbol: 'BTC',
        chainId: 1,
        successOnly: true,
        ascending: true,
        limit: 192,
      }
    );
  });

  it('caps large history reads and rejects invalid periods', async () => {
    mockHistoryPage.mockResolvedValue([]);
    await getHistoricalPricesFromDatabase('chainlink', 'BTC', undefined, 10_000);
    expect(mockHistoryPage.mock.calls[0][3]).toMatchObject({ limit: 10_000 });

    await expect(
      getHistoricalPricesFromDatabase('chainlink', 'BTC', undefined, 0)
    ).resolves.toBeNull();
    expect(mockHistoryPage).toHaveBeenCalledTimes(1);
  });
});
