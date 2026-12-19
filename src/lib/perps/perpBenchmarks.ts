import { z } from 'zod';

import { COMMODITY_BENCHMARKS, type Commodity } from '../marketSessions/commoditySessions';

import {
  type PerpBenchmarkExpectation,
  type PerpBenchmarkObservation,
  readJsonWithEvidence,
} from './perpEvidence';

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

/** Public index/commodity benchmarks and their exact expected identities. */
export const XYZ_REFERENCES = {
  SP500: {
    benchmark: 'S&P 500',
    source: 'https://www.spglobal.com/spdji/en/indices/equity/sp-500/',
    provider: 'stooq:index:spx',
    marketId: 'stooq:index:^spx',
    assetIds: ['index:sp500'],
  },
  XYZ100: {
    benchmark: 'Nasdaq-100',
    source: 'https://indexes.nasdaqomx.com/Index/Overview/NDX',
    provider: 'stooq:index:ndx',
    marketId: 'stooq:index:^ndx',
    assetIds: ['index:nasdaq100'],
  },
  GOLD: {
    benchmark: COMMODITY_BENCHMARKS.GOLD.benchmark,
    source: COMMODITY_BENCHMARKS.GOLD.source,
    provider: 'cmex-reference:GC',
    marketId: 'COMEX:GC',
    assetIds: ['commodity:xau'],
  },
  SILVER: {
    benchmark: COMMODITY_BENCHMARKS.SILVER.benchmark,
    source: COMMODITY_BENCHMARKS.SILVER.source,
    provider: 'cmex-reference:SI',
    marketId: 'COMEX:SI',
    assetIds: ['commodity:xag'],
  },
  CL: {
    benchmark: COMMODITY_BENCHMARKS.CL.benchmark,
    source: COMMODITY_BENCHMARKS.CL.source,
    provider: 'nymex-reference:CL',
    marketId: 'NYMEX:CL',
    assetIds: ['commodity:wti'],
  },
  BRENTOIL: {
    benchmark: COMMODITY_BENCHMARKS.BRENTOIL.benchmark,
    source: COMMODITY_BENCHMARKS.BRENTOIL.source,
    provider: 'ice-reference:BRENT',
    marketId: 'ICE:BRENT',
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
    maxAgeSeconds: 30,
    maxDeviationBps: 200,
    referenceLabel: `${reference.benchmark} public benchmark (${reference.source})`,
    session,
  };
}
