import { commodityHolidayCalendar } from '../../marketSessions/commoditySessions';
import {
  parseAsterCandidate,
  parseHyperliquidCandidate,
  readExpandedPerpMarket,
} from '../expandedPerpMarketData';
import { fetchXyzBenchmark } from '../perpBenchmarks';

import type { PerpBenchmarkObservation } from '../perpEvidence';

const now = 1700000000000;
const contexts = [{ universe: [{ name: 'SOL', szDecimals: 3, maxLeverage: 20 }] }];
const ctx = [
  { markPx: '100', oraclePx: '99', funding: '-0.01', openInterest: '100', dayNtlVlm: '1000' },
];
const snapshot = {
  coin: 'SOL',
  time: now - 1000,
  levels: [[{ px: '99', sz: '2', n: 1 }], [{ px: '101', sz: '2', n: 1 }]],
};

function coinbaseBenchmark(price: number, overrides: Partial<PerpBenchmarkObservation> = {}) {
  const observedAt = new Date(now - 1_000).toISOString();
  return {
    kind: 'oracle_assessment' as const,
    provider: 'coinbase-exchange-ticker:SOL-USD',
    marketId: 'coinbase:spot:SOL-USD',
    assetIds: ['coinbase:product:SOL-USD'],
    endpoint: 'https://api.exchange.coinbase.com/products/SOL-USD/ticker',
    method: 'GET /products/SOL-USD/ticker; public last trade',
    schemaVersion: 'coinbase-exchange-ticker-v1',
    observedAt,
    retrievedAt: new Date(now).toISOString(),
    rawPayload: JSON.stringify({ price: String(price), time: observedAt }),
    payloadLocator: 'https://api.exchange.coinbase.com/products/SOL-USD/ticker',
    maxAgeSeconds: 30,
    price,
    ...overrides,
  };
}

function hypeBenchmark(price: number, overrides: Partial<PerpBenchmarkObservation> = {}) {
  const observedAt = new Date(now - 1_000).toISOString();
  return {
    kind: 'oracle_assessment' as const,
    provider: 'coingecko-simple-price:hyperliquid',
    marketId: 'coingecko:asset:hyperliquid',
    assetIds: ['coingecko:asset:hyperliquid'],
    endpoint: 'https://api.coingecko.com/api/v3/simple/price?ids=hyperliquid',
    method: 'GET /simple/price; public HYPE-USD reference',
    schemaVersion: 'coingecko-simple-price-v1',
    observedAt,
    retrievedAt: new Date(now).toISOString(),
    rawPayload: JSON.stringify({ hyperliquid: { usd: price, last_updated_at: now / 1000 - 1 } }),
    maxAgeSeconds: 60,
    price,
    ...overrides,
  };
}

function xyzBenchmark(price: number, overrides: Partial<PerpBenchmarkObservation> = {}) {
  const observedAt = new Date(now - 1_000).toISOString();
  return {
    kind: 'oracle_assessment' as const,
    provider: 'chainlink-aggregator:1:0x214ed9da11d2fbe465a6fc601a91e62ebec1a0d6',
    marketId: 'chainlink:evm:1:XAU/USD',
    assetIds: ['commodity:xau'],
    endpoint:
      'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=%40GC.1',
    method: 'GET restQuote; public front-month futures last price',
    schemaVersion: 'cnbc-quote-v1',
    observedAt,
    retrievedAt: new Date(now).toISOString(),
    rawPayload: JSON.stringify({ symbol: '@GC.1', last: String(price), last_time: observedAt }),
    maxAgeSeconds: 60,
    price,
    ...overrides,
  };
}

test('reads Hyperliquid candidates with fresh book, market identity and independent benchmark', () => {
  const result = parseHyperliquidCandidate(
    'SOL',
    [contexts[0], ctx],
    snapshot,
    now,
    'hyperliquid',
    undefined,
    coinbaseBenchmark(100)
  );
  expect(result).toMatchObject({
    asset: 'SOL',
    status: 'VERIFIED',
    decision: 'ALLOW',
    allowEligible: true,
    bookAgeSeconds: 1,
    marketId: 'hyperliquid:perp:SOL:0',
    observedAtBasis: 'l2Book.time',
    contextObservedAtBasis: 'l2Book.time proxy',
  });
  expect(result.contextObservedAt).toBe(new Date(now - 1000).toISOString());
  expect(result.sourceEvidence).toHaveLength(2);
  expect(() =>
    parseHyperliquidCandidate('SOL', [contexts[0], ctx], { ...snapshot, coin: 'ETH' }, now)
  ).toThrow('BOOK_UNAVAILABLE');
  expect(() =>
    parseHyperliquidCandidate('SOL', [contexts[0], ctx], snapshot, now + 31_000)
  ).toThrow('BOOK_UNAVAILABLE');
});

test('fails closed for stale, conflicting and venue-circular Hyperliquid benchmarks', () => {
  const stale = parseHyperliquidCandidate(
    'SOL',
    [contexts[0], ctx],
    snapshot,
    now,
    'hyperliquid',
    undefined,
    coinbaseBenchmark(100, { observedAt: new Date(now - 120_000).toISOString() })
  );
  expect(stale).toMatchObject({ status: 'STALE', allowEligible: false });

  const conflict = parseHyperliquidCandidate(
    'SOL',
    [contexts[0], ctx],
    snapshot,
    now,
    'hyperliquid',
    undefined,
    coinbaseBenchmark(130)
  );
  expect(conflict).toMatchObject({ status: 'CONFLICT', decision: 'BLOCK', allowEligible: false });

  const circular = parseHyperliquidCandidate(
    'SOL',
    [contexts[0], ctx],
    snapshot,
    now,
    'hyperliquid',
    undefined,
    coinbaseBenchmark(100, {
      provider: 'hyperliquid-info-api',
      marketId: 'hyperliquid:perp:SOL:0',
    })
  );
  expect(circular).toMatchObject({ status: 'UNMAPPED', allowEligible: false });
});

test('requires a genuinely external HYPE reference price', () => {
  const hypeMeta = [{ universe: [{ name: 'HYPE', szDecimals: 2, maxLeverage: 20 }] }];
  const hypeBook = { ...snapshot, coin: 'HYPE' };
  const external = parseHyperliquidCandidate(
    'HYPE',
    [hypeMeta[0], ctx],
    hypeBook,
    now,
    'hyperliquid',
    undefined,
    hypeBenchmark(100)
  );
  expect(external).toMatchObject({ status: 'VERIFIED', allowEligible: true });
  expect(external.benchmark?.independent).toBe(true);

  const venueOwn = parseHyperliquidCandidate(
    'HYPE',
    [hypeMeta[0], ctx],
    hypeBook,
    now,
    'hyperliquid',
    undefined,
    hypeBenchmark(100, {
      provider: 'hyperliquid-info-api',
      marketId: 'hyperliquid:perp:HYPE:0',
    })
  );
  expect(venueOwn).toMatchObject({ status: 'UNMAPPED', allowEligible: false });
});

test('reads Aster candidates only with matching active perpetual and verified reference', () => {
  const premium = {
    symbol: 'SOLUSDT',
    markPrice: '100',
    indexPrice: '99',
    lastFundingRate: '0.01',
    time: now,
  };
  const symbols = [
    { symbol: 'SOLUSDT', status: 'TRADING', contractType: 'PERPETUAL', requiredMarginPercent: '5' },
  ];
  expect(
    parseAsterCandidate('SOL', premium, { symbols }, now, coinbaseBenchmark(100))
  ).toMatchObject({
    status: 'VERIFIED',
    allowEligible: true,
    observedAtBasis: 'premiumIndex.time',
  });
  expect(parseAsterCandidate('SOL', premium, { symbols }, now, null)).toMatchObject({
    status: 'UNAVAILABLE',
    allowEligible: false,
  });
  expect(() =>
    parseAsterCandidate('SOL', { ...premium, symbol: 'ETHUSDT' }, { symbols }, now)
  ).toThrow('UNAVAILABLE');
});

test('rejects non-candidates before network access', async () => {
  await expect(
    readExpandedPerpMarket('xyz', 'UNKNOWN', (() => {
      throw new Error('unexpected fetch');
    }) as typeof fetch)
  ).rejects.toThrow('CANDIDATE_UNAVAILABLE');
});

test('maps xyz market names using the venue-qualified coin', () => {
  const xyzContexts = [{ universe: [{ name: 'xyz:XYZ100', szDecimals: 2, maxLeverage: 20 }] }, ctx];
  const result = parseHyperliquidCandidate(
    'XYZ100',
    xyzContexts,
    { ...snapshot, coin: 'xyz:XYZ100' },
    now,
    'xyz'
  );
  expect(result).toMatchObject({
    venue: 'xyz',
    asset: 'XYZ100',
    status: 'UNAVAILABLE',
    marketId: 'xyz:perp:xyz:XYZ100:0',
  });
});

test('includes the US cash reference session for xyz indices', () => {
  const at = Date.parse('2026-03-09T13:30:00Z');
  const result = parseHyperliquidCandidate(
    'XYZ100',
    [{ universe: [{ name: 'xyz:XYZ100', szDecimals: 2, maxLeverage: 20 }] }, ctx],
    { ...snapshot, coin: 'xyz:XYZ100', time: at },
    at,
    'xyz'
  );
  expect(result).toMatchObject({
    cashSession: { calendar: 'NYSE_CORE', status: 'open', opensAt: '2026-03-09T13:30:00.000Z' },
  });
});

test('keeps commodity sessions unknown when a calendar omits the local date and requires a reference', () => {
  const at = Date.parse('2026-03-09T15:00:00Z');
  const data = [{ universe: [{ name: 'xyz:GOLD', szDecimals: 2, maxLeverage: 20 }] }, ctx];
  const xyzBook = { ...snapshot, coin: 'xyz:GOLD', time: at };
  const unknown = parseHyperliquidCandidate('GOLD', data, xyzBook, at, 'xyz', {
    source: 'dated exchange calendar',
    dates: {},
  });
  expect(unknown).toMatchObject({
    benchmarkSession: { benchmark: 'XAU/USD spot', effectiveSession: 'unknown' },
    status: 'UNAVAILABLE',
    allowEligible: false,
  });
  const withCalendar = parseHyperliquidCandidate('GOLD', data, xyzBook, at, 'xyz', {
    source: 'dated exchange calendar',
    dates: { '2026-03-09': 'regular' },
  });
  expect(withCalendar.benchmarkSession).toMatchObject({ effectiveSession: 'open' });
  expect(withCalendar.allowEligible).toBe(false);

  const ready = parseHyperliquidCandidate(
    'GOLD',
    data,
    xyzBook,
    at,
    'xyz',
    {
      source: 'dated exchange calendar',
      dates: { '2026-03-09': 'regular' },
    },
    xyzBenchmark(100, {
      observedAt: new Date(at - 1_000).toISOString(),
      retrievedAt: new Date(at).toISOString(),
    })
  );
  expect(ready).toMatchObject({ status: 'VERIFIED', allowEligible: true });
});

test('uses the built-in dated commodity calendar and fails closed on covered holidays', () => {
  const holiday = Date.parse('2026-04-03T15:00:00Z');
  const data = [{ universe: [{ name: 'xyz:GOLD', szDecimals: 2, maxLeverage: 20 }] }, ctx];
  const result = parseHyperliquidCandidate(
    'GOLD',
    data,
    { ...snapshot, coin: 'xyz:GOLD', time: holiday },
    holiday,
    'xyz'
  );
  expect(result).toMatchObject({
    benchmarkSession: { effectiveSession: 'closed' },
    status: 'UNAVAILABLE',
    allowEligible: false,
  });
});

test('fetches venue-independent CNBC benchmarks for xyz indices and commodities', async () => {
  const streamResponse = (payload: unknown) => {
    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    return {
      ok: true,
      status: 200,
      body: {
        getReader() {
          let sent = false;
          return {
            read: async () =>
              sent
                ? { done: true, value: undefined }
                : ((sent = true), { done: false, value: bytes }),
            cancel: async () => undefined,
          };
        },
      },
    } as unknown as Response;
  };
  const indexNow = Date.parse('2026-12-18T15:30:05Z');
  const indexFetcher = (async () =>
    streamResponse({
      barData: {
        priceBars: [
          { close: '7290.00', tradeTimeinMills: indexNow - 61_000 },
          { close: '7301.33', tradeTimeinMills: indexNow - 1_000 },
        ],
      },
    })) as unknown as typeof fetch;
  const index = await fetchXyzBenchmark('SP500', indexFetcher, indexNow);
  expect(index).toMatchObject({
    provider: 'cnbc-chart:index:.SPX',
    marketId: 'cnbc:index:.SPX',
    assetIds: ['index:sp500'],
    price: 7301.33,
    maxAgeSeconds: 120,
  });

  const unused = jest.fn();
  expect(await fetchXyzBenchmark('CL', unused as typeof fetch, indexNow)).toBeNull();
  expect(await fetchXyzBenchmark('BRENTOIL', unused as typeof fetch, indexNow)).toBeNull();
  expect(unused).not.toHaveBeenCalled();
});

test('provides dated holiday calendars for CME commodities and ICE Brent', () => {
  const gold = commodityHolidayCalendar('GOLD');
  expect(gold.dates['2026-04-03']).toBe('closed');
  expect(gold.dates['2026-12-25']).toBe('closed');
  expect(gold.dates['2026-03-09']).toBeUndefined();
  expect(gold.source).toContain('cmegroup.com');
  const brent = commodityHolidayCalendar('BRENTOIL');
  expect(brent.dates['2026-04-03']).toBe('closed');
  expect(brent.dates['2026-12-28']).toBe('closed');
  expect(brent.source).toContain('ice.com');
});

test('fetches the independent Coinbase benchmark for BTC and reaches VERIFIED', async () => {
  const btcContexts = [{ universe: [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }] }];
  const btcSnapshot = { ...snapshot, coin: 'BTC' };
  const urls: string[] = [];
  const streamResponse = (payload: unknown) => {
    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    return {
      ok: true,
      status: 200,
      body: {
        getReader() {
          let sent = false;
          return {
            read: async () =>
              sent
                ? { done: true, value: undefined }
                : ((sent = true), { done: false, value: bytes }),
            cancel: async () => undefined,
          };
        },
      },
    } as unknown as Response;
  };
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    if (url.startsWith('https://api.exchange.coinbase.com/products/BTC-USD/ticker')) {
      return streamResponse({
        price: '100',
        time: new Date(now - 1_000).toISOString(),
      });
    }
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    if (body.type === 'metaAndAssetCtxs') return streamResponse([btcContexts[0], ctx]);
    if (body.type === 'l2Book') return streamResponse(btcSnapshot);
    throw new Error(`unexpected fetch: ${url}`);
  }) as unknown as typeof fetch;

  // Regression for 2027-01-01: BTC/ETH were admitted to this reader for the
  // Hyperliquid guard evidence path, but the benchmark gate excluded them, so
  // the contract carried a venue-only row and ALLOW was structurally withheld.
  const result = await readExpandedPerpMarket('hyperliquid', 'BTC', fetcher, undefined, {
    nowMs: now,
  });
  expect(urls).toContain('https://api.exchange.coinbase.com/products/BTC-USD/ticker');
  expect(result).toMatchObject({
    status: 'VERIFIED',
    allowEligible: true,
    marketId: 'hyperliquid:perp:BTC:0',
  });
  expect(result.benchmark).toMatchObject({ provider: 'coinbase-exchange-ticker:BTC-USD' });
  expect(result.sourceEvidence).toHaveLength(2);
});
