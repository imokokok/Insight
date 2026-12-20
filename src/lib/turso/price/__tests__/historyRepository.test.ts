import { createClient, type Client } from '@libsql/client';

import {
  loadTursoLatestPrice,
  loadTursoPriceHistoryPage,
  resetTursoPriceReadCacheForTests,
} from '../historyRepository';
import { ensureTursoPriceSchema } from '../schema';
import { captureTursoPriceSlot } from '../slotRepository';

describe('Turso price history repository', () => {
  let client: Client;

  beforeEach(async () => {
    client = createClient({ url: 'file::memory:' });
    await ensureTursoPriceSchema(client, 1);
    await captureTursoPriceSlot(
      client,
      [
        {
          provider: 'dia',
          symbol: 'ETH',
          chainId: 1,
          price: 2_000.12345678,
          consensusPrice: 2_001,
          deviationPct: -0.0432,
          latencyMs: 12,
          dataAgeSeconds: 3,
          confidence: 0.9876,
          isSuccess: true,
          errorMessage: null,
          snapshotHourMs: 3_600_000,
        },
        {
          provider: 'pyth',
          symbol: 'UNI',
          chainId: 1,
          price: 10,
          consensusPrice: null,
          deviationPct: null,
          latencyMs: null,
          dataAgeSeconds: null,
          confidence: null,
          isSuccess: false,
          errorMessage: 'upstream unavailable',
          snapshotHourMs: 3_600_000,
        },
      ],
      3_600_000,
      2
    );
  });

  afterEach(() => {
    resetTursoPriceReadCacheForTests();
    client.close();
  });

  it('returns typed immutable rows with a stable synthetic cursor', async () => {
    const rows = await loadTursoPriceHistoryPage(client, 0, 7_200_000, { ascending: true });
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      id: expect.any(Number),
      snapshot_ts: '1970-01-01T01:00:00.000Z',
      snapshot_hour: '1970-01-01T01:00:00.000Z',
      provider: 'dia',
      symbol: 'ETH',
      price: 2_000.12345678,
      deviation_pct: -0.0432,
      confidence: 0.9876,
      is_success: true,
    });
    expect(rows[1]).toMatchObject({
      symbol: 'UNI',
      is_success: false,
      error_message: 'upstream unavailable',
    });
    expect(rows[0].id).toBeLessThan(rows[1].id);
  });

  it('applies source filters before pagination', async () => {
    await expect(
      loadTursoPriceHistoryPage(client, 0, 7_200_000, {
        providers: ['dia'],
        successOnly: true,
        limit: 1,
      })
    ).resolves.toMatchObject([{ symbol: 'ETH', is_success: true }]);
    await expect(
      loadTursoPriceHistoryPage(client, 0, 7_200_000, { symbol: 'UNI', successOnly: true })
    ).resolves.toEqual([]);
  });

  it('serves recent current-price reads from the exact slot payload', async () => {
    const latest = await loadTursoLatestPrice(client, {
      provider: 'dia',
      symbol: 'ETH',
      chainId: 1,
      successOnly: true,
    });
    expect(latest).toEqual(
      expect.objectContaining({
        snapshot_ts: '1970-01-01T01:00:00.000Z',
        price: 2_000.12345678,
        confidence: 0.9876,
        is_success: true,
      })
    );

    await expect(
      loadTursoLatestPrice(client, {
        provider: 'pyth',
        symbol: 'UNI',
        chainId: 1,
        successOnly: true,
      })
    ).resolves.toBeNull();
  });

  it('falls back to the prior successful event when the latest collection failed', async () => {
    await captureTursoPriceSlot(
      client,
      [
        {
          provider: 'dia',
          symbol: 'ETH',
          chainId: 1,
          price: 2_100,
          consensusPrice: null,
          deviationPct: null,
          latencyMs: null,
          dataAgeSeconds: null,
          confidence: null,
          isSuccess: false,
          errorMessage: 'upstream unavailable',
          snapshotHourMs: 3_600_000,
        },
      ],
      4_500_000,
      3
    );
    const latest = await loadTursoLatestPrice(client, {
      provider: 'dia',
      symbol: 'ETH',
      chainId: 1,
      successOnly: true,
    });
    expect(latest).toMatchObject({
      snapshot_ts: '1970-01-01T01:00:00.000Z',
      price: 2_000.12345678,
      is_success: true,
    });
  });

  it('uses the newest 30-minute payload even while the compatibility row is hourly', async () => {
    const hourMs = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    const slotMs = hourMs + 1_800_000;
    const first = {
      provider: 'dia',
      symbol: 'SOL',
      chainId: 1,
      price: 120,
      consensusPrice: 120,
      deviationPct: 0,
      latencyMs: 10,
      dataAgeSeconds: 1,
      confidence: 0.9,
      isSuccess: true,
      errorMessage: null,
      snapshotHourMs: hourMs,
    };
    await captureTursoPriceSlot(client, [first], slotMs, Date.now());
    await captureTursoPriceSlot(
      client,
      [{ ...first, price: 121, consensusPrice: 121 }],
      slotMs + 1_800_000,
      Date.now()
    );

    const latest = await loadTursoLatestPrice(client, {
      provider: 'dia',
      symbol: 'SOL',
      chainId: 1,
      successOnly: true,
    });
    expect(latest).toMatchObject({
      snapshot_ts: new Date(slotMs + 1_800_000).toISOString(),
      price: 121,
      is_success: true,
    });

    // A slot is immutable: replay its original payload instead of replacing
    // the same half-hour slot with a different observation.
    await captureTursoPriceSlot(
      client,
      [{ ...first, price: 121, consensusPrice: 121 }],
      slotMs + 1_800_000,
      Date.now()
    );
    resetTursoPriceReadCacheForTests();
    await expect(
      loadTursoLatestPrice(client, {
        provider: 'dia',
        symbol: 'SOL',
        chainId: 1,
        successOnly: true,
      })
    ).resolves.toMatchObject({
      snapshot_ts: new Date(slotMs + 1_800_000).toISOString(),
      price: 121,
      is_success: true,
    });
  });

  it('coalesces identical in-flight history reads without sharing callers mutable rows', async () => {
    const execute = jest.spyOn(client, 'execute');
    const batch = jest.spyOn(client, 'batch');
    const [first, second] = await Promise.all([
      loadTursoPriceHistoryPage(client, 0, 7_200_000, { ascending: true }),
      loadTursoPriceHistoryPage(client, 0, 7_200_000, { ascending: true }),
    ]);
    // One page read: one probe round trip and one block round trip.
    expect(batch).toHaveBeenCalledTimes(2);
    expect(execute).not.toHaveBeenCalled();
    expect(first).toEqual(second);
    expect(first).not.toBe(second);
    first[0].price = 0;
    expect(second[0].price).toBe(2_000.12345678);
  });
});
