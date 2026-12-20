import { z } from 'zod';

import { COMMODITY_BENCHMARKS, type Commodity } from '../marketSessions/commoditySessions.ts';

import {
  type PerpBenchmarkExpectation,
  type PerpBenchmarkObservation,
  readJsonWithEvidence,
} from './perpEvidence.ts';

export type CryptoPerpAsset = 'BTC' | 'ETH' | 'SOL' | 'XRP' | 'DOGE' | 'PEPE' | 'HYPE';
export type XyzPerpAsset = 'SP500' | 'XYZ100' | Commodity;

const COINBASE_PRODUCTS: Partial<Record<CryptoPerpAsset, string>> = {
  BTC: 'BTC-USD',
  ETH: 'ETH-USD',
  SOL: 'SOL-USD',
  XRP: 'XRP-USD',
  DOGE: 'DOGE-USD',
  PEPE: 'PEPE-USD',
};

const coinbaseTicker = z.object({
  price: z.string().regex(/^\d+(?:\.\d+)?$/),
  time: z.string().datetime({ offset: true }),
});

const coinGeckoPrice = z.object({
  usd: z.number().finite().positive(),
  last_updated_at: z.number().int().positive(),
});

/** Public, non-venue reference sources. A failed read yields no benchmark. */
export async function fetchCryptoBenchmark(
  asset: CryptoPerpAsset,
  fetcher: typeof fetch,
  nowMs = Date.now()
): Promise<PerpBenchmarkObservation | null> {
  try {
    const product = COINBASE_PRODUCTS[asset];
    if (product) {
      const endpoint = `https://api.exchange.coinbase.com/products/${product}/ticker`;
      const response = await readJsonWithEvidence(
        endpoint,
        fetcher,
        8_192,
        'BENCHMARK_UNAVAILABLE'
      );
      const ticker = coinbaseTicker.parse(response.data);
      const price = Number(ticker.price);
      if (!Number.isFinite(price) || price <= 0) return null;
      const observedMs = Date.parse(ticker.time);
      if (!Number.isFinite(observedMs) || observedMs > nowMs) return null;
      return {
        kind: 'oracle_assessment',
        provider: `coinbase-exchange-ticker:${product}`,
        marketId: `coinbase:spot:${product}`,
        assetIds: [`coinbase:product:${product}`],
        endpoint,
        method: 'GET /products/{product}/ticker; public last trade',
        schemaVersion: 'coinbase-exchange-ticker-v1',
        observedAt: new Date(observedMs).toISOString(),
        retrievedAt: response.retrievedAt,
        rawPayload: response.rawPayload,
        payloadLocator: endpoint,
        maxAgeSeconds: 30,
        price,
      };
    }
    if (asset === 'HYPE') {
      // HYPE has no venue-independent mark/index inside Hyperliquid. CoinGecko
      // provides a separately published USD reference; freshness is enforced.
      const endpoint =
        'https://api.coingecko.com/api/v3/simple/price?ids=hyperliquid&vs_currencies=usd&include_last_updated_at=true';
      const response = await readJsonWithEvidence(
        endpoint,
        fetcher,
        8_192,
        'BENCHMARK_UNAVAILABLE'
      );
      const parsed = z.object({ hyperliquid: coinGeckoPrice }).parse(response.data);
      const observedMs = parsed.hyperliquid.last_updated_at * 1_000;
      if (!Number.isFinite(observedMs) || observedMs > nowMs) return null;
      return {
        kind: 'oracle_assessment',
        provider: 'coingecko-simple-price:hyperliquid',
        marketId: 'coingecko:asset:hyperliquid',
        assetIds: ['coingecko:asset:hyperliquid'],
        endpoint,
        method: 'GET /simple/price; public HYPE-USD reference',
        schemaVersion: 'coingecko-simple-price-v1',
        observedAt: new Date(observedMs).toISOString(),
        retrievedAt: response.retrievedAt,
        rawPayload: response.rawPayload,
        payloadLocator: endpoint,
        maxAgeSeconds: 60,
        price: parsed.hyperliquid.usd,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function cryptoBenchmarkExpectation(
  asset: CryptoPerpAsset,
  venueProviders: string[],
  venueMarketIds: string[]
): PerpBenchmarkExpectation {
  const product = COINBASE_PRODUCTS[asset];
  const isHype = asset === 'HYPE';
  return {
    provider: isHype ? 'coingecko-simple-price:hyperliquid' : `coinbase-exchange-ticker:${product}`,
    marketId: isHype ? 'coingecko:asset:hyperliquid' : `coinbase:spot:${product}`,
    assetIds: [isHype ? 'coingecko:asset:hyperliquid' : `coinbase:product:${product}`],
    forbiddenProviders: venueProviders,
    forbiddenMarketIds: venueMarketIds,
    maxAgeSeconds: isHype ? 60 : 30,
    maxDeviationBps: isHype ? 300 : 150,
    referenceLabel: isHype
      ? 'CoinGecko hyperliquid simple price (independent of Hyperliquid mark/index)'
      : `Coinbase Exchange ${product} last trade (independent of venue mark/index)`,
  };
}

/**
 * Public CNBC quote endpoints used as venue-independent references for xyz
 * HIP-3 macro markets. Index levels come from the 1D intraday bar series
 * (minute bars with an exchange timestamp); commodities use the public
 * front-month futures quote. Neither endpoint is operated by Hyperliquid.
 */
const CNBC_INDEX_SYMBOLS: Partial<Record<XyzPerpAsset, string>> = {
  SP500: '.SPX',
  XYZ100: '.NDX',
};

const CNBC_FUTURES_SYMBOLS: Partial<Record<XyzPerpAsset, string>> = {
  GOLD: '@GC.1',
  SILVER: '@SI.1',
  CL: '@CL.1',
  BRENTOIL: '@LCO.1',
};

const cnbcQuote = z.object({
  FormattedQuoteResult: z.object({
    FormattedQuote: z.array(z.unknown()).max(20),
  }),
});
const cnbcQuoteRow = z.object({
  symbol: z.string(),
  code: z.number().int(),
  last: z.string().regex(/^\d[\d,]*(?:\.\d+)?$/),
  last_time: z.string().min(1).max(64),
});
const cnbcBars = z.object({
  barData: z.object({
    priceBars: z
      .array(
        z.object({
          close: z.string().regex(/^\d+(?:\.\d+)?$/),
          tradeTimeinMills: z.number().int().positive(),
        })
      )
      .min(1)
      .max(2_000),
  }),
});

/** Public index/commodity benchmarks and their exact expected identities. */
export const XYZ_REFERENCES = {
  SP500: {
    benchmark: 'S&P 500 Index',
    source: 'https://ts-api.cnbc.com/harmony/app/charts/1D.json?symbol=.SPX',
    provider: 'cnbc-chart:index:.SPX',
    marketId: 'cnbc:index:.SPX',
    assetIds: ['index:sp500'],
  },
  XYZ100: {
    benchmark: 'Nasdaq-100 Index',
    source: 'https://ts-api.cnbc.com/harmony/app/charts/1D.json?symbol=.NDX',
    provider: 'cnbc-chart:index:.NDX',
    marketId: 'cnbc:index:.NDX',
    assetIds: ['index:nasdaq100'],
  },
  GOLD: {
    benchmark: COMMODITY_BENCHMARKS.GOLD.benchmark,
    source:
      'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=%40GC.1',
    provider: 'cnbc-quote:@GC.1',
    marketId: 'cnbc:future:@GC.1',
    assetIds: ['commodity:xau'],
  },
  SILVER: {
    benchmark: COMMODITY_BENCHMARKS.SILVER.benchmark,
    source:
      'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=%40SI.1',
    provider: 'cnbc-quote:@SI.1',
    marketId: 'cnbc:future:@SI.1',
    assetIds: ['commodity:xag'],
  },
  CL: {
    benchmark: COMMODITY_BENCHMARKS.CL.benchmark,
    source:
      'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=%40CL.1',
    provider: 'cnbc-quote:@CL.1',
    marketId: 'cnbc:future:@CL.1',
    assetIds: ['commodity:wti'],
  },
  BRENTOIL: {
    benchmark: COMMODITY_BENCHMARKS.BRENTOIL.benchmark,
    source:
      'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=%40LCO.1',
    provider: 'cnbc-quote:@LCO.1',
    marketId: 'cnbc:future:@LCO.1',
    assetIds: ['commodity:brent'],
  },
} as const satisfies Record<
  XyzPerpAsset,
  {
    benchmark: string;
    source: string;
    provider: string;
    marketId: string;
    assetIds: readonly string[];
  }
>;

const XYZ_BENCHMARK_MAX_AGE_SECONDS: Record<XyzPerpAsset, number> = {
  SP500: 120,
  XYZ100: 120,
  GOLD: 60,
  SILVER: 60,
  CL: 60,
  BRENTOIL: 60,
};

const CNBC_QUOTE_BASE = 'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol';

function cnbcQuoteUrl(symbol: string): string {
  return `${CNBC_QUOTE_BASE}?symbols=${encodeURIComponent(symbol)}&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json&events=1`;
}

/** Read a bounded JSON body without the inline-evidence size cap. */
async function readBoundedJsonEvidence(
  url: string,
  fetcher: typeof fetch,
  maxBytes: number,
  nowMs: number
): Promise<{ data: unknown; retrievedAt: string }> {
  const response = await fetcher(url, {
    signal: AbortSignal.timeout(8_000),
    cache: 'no-store',
  });
  if (!response.ok || !response.body) throw new Error('BENCHMARK_UNAVAILABLE');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error('BENCHMARK_RESPONSE_TOO_LARGE');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return {
    data: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown,
    retrievedAt: new Date(nowMs).toISOString(),
  };
}

/**
 * Fetch the independent public benchmark for an xyz HIP-3 macro market.
 * Missing, malformed, future or stale references return null; the evidence
 * assessment then fails closed instead of inventing a price.
 */
export async function fetchXyzBenchmark(
  asset: XyzPerpAsset,
  fetcher: typeof fetch,
  nowMs = Date.now()
): Promise<PerpBenchmarkObservation | null> {
  try {
    const reference = XYZ_REFERENCES[asset];
    if (!reference) return null;
    const indexSymbol = CNBC_INDEX_SYMBOLS[asset];
    if (indexSymbol) {
      const endpoint = `https://ts-api.cnbc.com/harmony/app/charts/1D.json?symbol=${indexSymbol}`;
      const { data, retrievedAt } = await readBoundedJsonEvidence(
        endpoint,
        fetcher,
        512_000,
        nowMs
      );
      const bars = cnbcBars.parse(data).barData.priceBars;
      const last = bars[bars.length - 1]!;
      const price = Number(last.close);
      const observedMs = last.tradeTimeinMills;
      if (!Number.isFinite(price) || price <= 0) return null;
      if (observedMs > nowMs + 30_000 || nowMs - observedMs > 120_000) return null;
      const summary = JSON.stringify({
        source: 'cnbc-chart',
        symbol: indexSymbol,
        lastBar: { close: last.close, tradeTimeinMills: observedMs },
      });
      return {
        kind: 'oracle_assessment',
        provider: reference.provider,
        marketId: reference.marketId,
        assetIds: [...reference.assetIds],
        endpoint,
        method: 'GET /harmony/app/charts/1D.json; last intraday bar close',
        schemaVersion: 'cnbc-chart-1d-v1',
        observedAt: new Date(observedMs).toISOString(),
        retrievedAt,
        rawPayload: summary,
        payloadLocator: endpoint,
        maxAgeSeconds: XYZ_BENCHMARK_MAX_AGE_SECONDS[asset],
        price,
      };
    }
    const futuresSymbol = CNBC_FUTURES_SYMBOLS[asset];
    if (!futuresSymbol) return null;
    const endpoint = cnbcQuoteUrl(futuresSymbol);
    const response = await readJsonWithEvidence(
      endpoint,
      fetcher,
      16_384,
      'BENCHMARK_UNAVAILABLE',
      nowMs
    );
    const rows = cnbcQuote.parse(response.data).FormattedQuoteResult.FormattedQuote;
    const matches = rows.filter(
      (row) =>
        typeof row === 'object' && row !== null && 'symbol' in row && row.symbol === futuresSymbol
    );
    if (matches.length !== 1) return null;
    const quote = cnbcQuoteRow.parse(matches[0]);
    if (quote.code !== 0) return null;
    const price = Number(quote.last.replace(/,/g, ''));
    const observedMs = Date.parse(quote.last_time);
    if (!Number.isFinite(price) || price <= 0) return null;
    if (!Number.isFinite(observedMs) || observedMs > nowMs + 30_000) return null;
    if (nowMs - observedMs > XYZ_BENCHMARK_MAX_AGE_SECONDS[asset] * 1_000) return null;
    return {
      kind: 'oracle_assessment',
      provider: reference.provider,
      marketId: reference.marketId,
      assetIds: [...reference.assetIds],
      endpoint,
      method: 'GET restQuote; public front-month futures last price',
      schemaVersion: 'cnbc-quote-v1',
      observedAt: new Date(observedMs).toISOString(),
      retrievedAt: response.retrievedAt,
      rawPayload: response.rawPayload,
      payloadLocator: endpoint,
      maxAgeSeconds: XYZ_BENCHMARK_MAX_AGE_SECONDS[asset],
      price,
    };
  } catch {
    return null;
  }
}

export function xyzBenchmarkExpectation(
  asset: XyzPerpAsset,
  venueProviders: string[],
  venueMarketIds: string[],
  session: { status: 'open' | 'closed' | 'unknown'; label: string } | null
): PerpBenchmarkExpectation {
  const reference = XYZ_REFERENCES[asset];
  return {
    provider: reference.provider,
    marketId: reference.marketId,
    assetIds: [...reference.assetIds],
    forbiddenProviders: venueProviders,
    forbiddenMarketIds: venueMarketIds,
    maxAgeSeconds: XYZ_BENCHMARK_MAX_AGE_SECONDS[asset],
    maxDeviationBps: 200,
    referenceLabel: `${reference.benchmark} public benchmark (${reference.source})`,
    session,
  };
}
