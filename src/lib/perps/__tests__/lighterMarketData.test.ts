import { ReadableStream } from 'node:stream/web';

import { readLighterPerpMarket } from '../lighterMarketData';

import type { PerpBenchmarkObservation } from '../perpEvidence';

const now = Date.parse('2026-12-19T00:00:00Z');
const market = {
  market_id: 1,
  symbol: 'BTC',
  market_type: 'perp',
  status: 'active',
  mark_price: '100',
  index_price: '99',
  open_interest: 12,
  default_initial_margin_fraction: 1000,
  maintenance_margin_fraction: 500,
  is_frozen: false,
};

function mockFetch(details: unknown, book: unknown): typeof fetch {
  return (async (url: URL | RequestInfo) => {
    const data = String(url).includes('orderBookDetails') ? details : book;
    return {
      ok: true,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from(JSON.stringify(data)));
          controller.close();
        },
      }),
    } as unknown as Response;
  }) as typeof fetch;
}

const book = {
  code: 200,
  bids: [
    { price: '98', remaining_base_amount: '1' },
    { price: '97', remaining_base_amount: '2' },
  ],
  asks: [{ price: '102', remaining_base_amount: '1' }],
};

function benchmark(price: number, overrides: Partial<PerpBenchmarkObservation> = {}) {
  const observedAt = new Date(now - 1_000).toISOString();
  return {
    kind: 'oracle_assessment' as const,
    provider: 'coinbase-exchange-ticker:BTC-USD',
    marketId: 'coinbase:spot:BTC-USD',
    assetIds: ['coinbase:product:BTC-USD'],
    endpoint: 'https://api.exchange.coinbase.com/products/BTC-USD/ticker',
    method: 'GET /products/BTC-USD/ticker; public last trade',
    schemaVersion: 'coinbase-exchange-ticker-v1',
    observedAt,
    retrievedAt: new Date(now).toISOString(),
    rawPayload: JSON.stringify({ price: String(price), time: observedAt }),
    payloadLocator: 'https://api.exchange.coinbase.com/products/BTC-USD/ticker',
    maxAgeSeconds: 30,
    price,
    ...overrides,
  };
}

const fetcher = mockFetch({ code: 200, order_book_details: [market] }, book);

test('reads a selected perpetual with bound identity, retrieval time and evidence payload', async () => {
  const result = await readLighterPerpMarket(1, fetcher, {
    expectedAsset: 'BTC',
    benchmark: benchmark(100),
    nowMs: now,
  });
  expect(result.symbol).toBe('BTC');
  expect(result.markPrice).toBe(100);
  expect(result.bids[0]?.price).toBe(98);
  expect(result.observedAt).toBe(new Date(now).toISOString());
  expect(result.observedAtBasis).toBe('retrieval-proxy');
  expect(result.status).toBe('VERIFIED');
  expect(result.allowEligible).toBe(true);
  expect(result.sourceEvidence).toHaveLength(2);
  expect(result.sourceEvidence[0]).toMatchObject({
    kind: 'venue_market',
    provider: 'lighter-orderbook-api',
    source: { marketId: 'lighter:perp:1:BTC', sourceType: 'http_api' },
  });
  expect(result.sourceEvidence[0]?.payloadDigest).toMatch(/^0x[\da-f]{64}$/);
  expect(result.sourceEvidence[0]?.verification.status).toBe('passed');
  expect(result.rawResponseSummary.rawResponseDigests.details).toMatch(/^0x[\da-f]{64}$/);
});

test('rejects mismatched, frozen, crossed and wrong-asset markets', async () => {
  await expect(
    readLighterPerpMarket(2, mockFetch({ code: 200, order_book_details: [market] }, book))
  ).rejects.toThrow('NOT_FOUND');
  await expect(
    readLighterPerpMarket(
      1,
      mockFetch({ code: 200, order_book_details: [{ ...market, is_frozen: true }] }, book)
    )
  ).rejects.toThrow('INACTIVE');
  await expect(
    readLighterPerpMarket(
      1,
      mockFetch(
        { code: 200, order_book_details: [market] },
        { ...book, asks: [{ price: '90', remaining_base_amount: '1' }] }
      )
    )
  ).rejects.toThrow('BOOK_INVALID');
  await expect(
    readLighterPerpMarket(1, fetcher, {
      expectedAsset: 'ETH',
      benchmark: benchmark(100),
      nowMs: now,
    })
  ).rejects.toThrow('ASSET_MISMATCH');
});

test('fails closed when the independent benchmark is missing, stale or conflicting', async () => {
  const missing = await readLighterPerpMarket(1, fetcher, {
    expectedAsset: 'BTC',
    benchmark: null,
    nowMs: now,
  });
  expect(missing).toMatchObject({
    status: 'UNAVAILABLE',
    decision: 'CAUTION',
    allowEligible: false,
  });

  const stale = await readLighterPerpMarket(1, fetcher, {
    expectedAsset: 'BTC',
    benchmark: benchmark(100, { observedAt: new Date(now - 120_000).toISOString() }),
    nowMs: now,
  });
  expect(stale).toMatchObject({ status: 'STALE', allowEligible: false });

  const conflict = await readLighterPerpMarket(1, fetcher, {
    expectedAsset: 'BTC',
    benchmark: benchmark(120),
    nowMs: now,
  });
  expect(conflict).toMatchObject({ status: 'CONFLICT', decision: 'BLOCK', allowEligible: false });
});

test('rejects a benchmark that reuses the venue path or has the wrong identity', async () => {
  const circular = await readLighterPerpMarket(1, fetcher, {
    expectedAsset: 'BTC',
    benchmark: benchmark(100, {
      provider: 'lighter-orderbook-api',
      marketId: 'lighter:perp:1:BTC',
    }),
    nowMs: now,
  });
  expect(circular).toMatchObject({ status: 'UNMAPPED', decision: 'BLOCK', allowEligible: false });

  const wrongIdentity = await readLighterPerpMarket(1, fetcher, {
    expectedAsset: 'BTC',
    benchmark: benchmark(100, { assetIds: ['coinbase:product:ETH-USD'] }),
    nowMs: now,
  });
  expect(wrongIdentity.status).toBe('UNMAPPED');
  expect(wrongIdentity.allowEligible).toBe(false);
});
