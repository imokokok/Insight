/**
 * Read-only market-data integration for Synthetix Exchange on Ethereum Mainnet.
 *
 * This module calls only the public Info and exchange-status APIs. It never
 * reads user accounts, signs requests, or submits orders. Every API boundary
 * is parsed and bounded before its values reach an assessment or client route.
 */

import { z } from 'zod';

export const SYNTHETIX_MAINNET_API_BASE_URL = 'https://papi.synthetix.io' as const;
const API_USER_AGENT = 'Insight Synthetix Market Reader/1.0 (https://www.oracleinsight.xyz/)';
const API_TIMEOUT_MS = 5_000;
const MAX_API_RESPONSE_CHARS = 1_000_000;
export const SYNTHETIX_ORDERBOOK_LEVELS = 20;

const numericString = z.string().regex(/^-?(?:\d+(?:\.\d*)?|\.\d+)$/);
const positiveNumericString = z.string().regex(/^(?:\d+(?:\.\d*)?|\.\d+)$/);

const MarginTierSchema = z
  .object({
    minPositionSize: positiveNumericString,
    maxPositionSize: positiveNumericString.or(z.literal('')),
    maxLeverage: z.number().finite().positive(),
    initialMarginRequirement: positiveNumericString,
    maintenanceMarginRequirement: positiveNumericString,
    maintenanceDeductionValue: numericString,
  })
  .passthrough();

const MarketCatalogEntrySchema = z
  .object({
    symbol: z.string().min(1).max(32),
    baseAsset: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,19}$/),
    quoteAsset: z.string().min(1).max(20),
    settleAsset: z.string().min(1).max(20),
    isOpen: z.boolean(),
    isCloseOnly: z.boolean(),
  })
  .passthrough();

const MarketConfigurationSchema = MarketCatalogEntrySchema.extend({
  minOrderSize: positiveNumericString,
  priceIncrement: positiveNumericString,
  orderSizeIncrement: positiveNumericString,
  maintenanceMarginTiers: z.array(MarginTierSchema).min(1).max(20),
});

const MarketPriceSchema = z
  .object({
    symbol: z.string().min(1).max(32),
    markPrice: positiveNumericString,
    indexPrice: positiveNumericString,
    lastPrice: positiveNumericString,
    bestBid: positiveNumericString,
    bestAsk: positiveNumericString,
    timestamp: z.number().int().positive().max(8_640_000_000_000_000),
  })
  .passthrough();

const FundingRateSchema = z
  .object({
    symbol: z.string().min(1).max(32),
    estimatedFundingRate: numericString,
    lastSettlementRate: numericString.optional(),
    lastSettlementTime: z.number().int().nonnegative().optional(),
    nextFundingTime: z.number().int().positive().max(8_640_000_000_000_000).optional(),
    fundingInterval: z.number().int().positive().optional(),
  })
  .passthrough();

const OrderbookSchema = z
  .object({
    bids: z.array(z.tuple([positiveNumericString, positiveNumericString])).max(1_000),
    asks: z.array(z.tuple([positiveNumericString, positiveNumericString])).max(1_000),
  })
  .passthrough();

const InfoEnvelopeSchema = z
  .object({
    status: z.string(),
    response: z.unknown(),
  })
  .passthrough();

const ExchangeStatusSchema = z
  .object({
    status: z.string().min(1).max(64),
  })
  .passthrough();

export type SynthetixMainnetMarketCatalogEntry = z.infer<typeof MarketCatalogEntrySchema>;
export type SynthetixMainnetMarketConfiguration = z.infer<typeof MarketConfigurationSchema>;
export type SynthetixMainnetMarketPrice = z.infer<typeof MarketPriceSchema>;
export type SynthetixMainnetFundingRate = z.infer<typeof FundingRateSchema>;
export type SynthetixMainnetOrderbook = z.infer<typeof OrderbookSchema>;

export interface SynthetixMarketDataDependencies {
  fetcher?: typeof fetch;
}

export interface SynthetixPerpMarketSnapshotDependencies extends SynthetixMarketDataDependencies {
  now?: () => Date;
}

export interface SynthetixPerpMarketSnapshot {
  exchangeStatus: string;
  market: SynthetixMainnetMarketConfiguration | null;
  marketObservedAt: string;
  price: SynthetixMainnetMarketPrice | null;
  funding: SynthetixMainnetFundingRate | null;
  orderbook: SynthetixMainnetOrderbook | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function fetchJson(
  fetcher: typeof fetch,
  url: string,
  init: RequestInit = {}
): Promise<unknown> {
  const response = await fetcher(url, {
    ...init,
    cache: 'no-store',
    headers: {
      Accept: 'application/json',
      'User-Agent': API_USER_AGENT,
      ...init.headers,
    },
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error('SYNTHETIX_LIVE_DATA_UNAVAILABLE');
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_API_RESPONSE_CHARS)
    throw new Error('SYNTHETIX_RESPONSE_TOO_LARGE');
  const text = await response.text();
  if (text.length > MAX_API_RESPONSE_CHARS) throw new Error('SYNTHETIX_RESPONSE_TOO_LARGE');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error('SYNTHETIX_RESPONSE_INVALID_JSON');
  }
}

async function postInfo(
  fetcher: typeof fetch,
  params: Record<string, string | boolean | number>
): Promise<unknown> {
  const value = await fetchJson(fetcher, `${SYNTHETIX_MAINNET_API_BASE_URL}/v1/info`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ params }),
  });
  const envelope = InfoEnvelopeSchema.safeParse(value);
  if (!envelope.success || envelope.data.status !== 'ok')
    throw new Error('SYNTHETIX_INFO_RESPONSE_INVALID');
  return envelope.data.response;
}

export async function fetchSynthetixExchangeStatus(
  dependencies: SynthetixMarketDataDependencies = {}
): Promise<string> {
  const payload = await fetchJson(
    dependencies.fetcher ?? fetch,
    `${SYNTHETIX_MAINNET_API_BASE_URL}/v1/exchange/status`
  );
  const parsed = ExchangeStatusSchema.safeParse(payload);
  if (!parsed.success) throw new Error('SYNTHETIX_EXCHANGE_STATUS_INVALID');
  return parsed.data.status;
}

async function readMarkets(fetcher: typeof fetch): Promise<unknown[]> {
  const response = await postInfo(fetcher, { action: 'getMarkets' });
  if (!Array.isArray(response) || response.length > 500)
    throw new Error('SYNTHETIX_MARKETS_RESPONSE_INVALID');
  return response;
}

/** Public selector catalog; malformed entries are skipped and never displayed. */
export async function fetchSynthetixMainnetMarkets(
  dependencies: SynthetixMarketDataDependencies = {}
): Promise<SynthetixMainnetMarketCatalogEntry[]> {
  const rows = await readMarkets(dependencies.fetcher ?? fetch);
  const seen = new Set<string>();
  const markets: SynthetixMainnetMarketCatalogEntry[] = [];
  for (const row of rows) {
    const market = MarketCatalogEntrySchema.safeParse(row);
    if (!market.success || seen.has(market.data.symbol)) continue;
    seen.add(market.data.symbol);
    markets.push(market.data);
  }
  return markets.sort((left, right) => left.symbol.localeCompare(right.symbol));
}

export async function fetchSynthetixMainnetMarketConfiguration(
  symbol: string,
  dependencies: SynthetixMarketDataDependencies = {}
): Promise<SynthetixMainnetMarketConfiguration | null> {
  const rows = await readMarkets(dependencies.fetcher ?? fetch);
  const row = rows.find((candidate) => isRecord(candidate) && candidate.symbol === symbol);
  if (row === undefined) return null;
  const parsed = MarketConfigurationSchema.safeParse(row);
  if (!parsed.success) throw new Error('SYNTHETIX_MARKET_CONFIGURATION_INVALID');
  return parsed.data;
}

export async function fetchSynthetixMainnetMarketPrice(
  symbol: string,
  dependencies: SynthetixMarketDataDependencies = {}
): Promise<SynthetixMainnetMarketPrice> {
  const response = await postInfo(dependencies.fetcher ?? fetch, { action: 'getMarketPrices' });
  if (!isRecord(response) || Object.keys(response).length > 500)
    throw new Error('SYNTHETIX_PRICES_RESPONSE_INVALID');
  const parsed = MarketPriceSchema.safeParse(response[symbol]);
  if (!parsed.success || parsed.data.symbol !== symbol)
    throw new Error('SYNTHETIX_MARKET_PRICE_UNAVAILABLE');
  return parsed.data;
}

export async function fetchSynthetixMainnetFundingRate(
  symbol: string,
  dependencies: SynthetixMarketDataDependencies = {}
): Promise<SynthetixMainnetFundingRate> {
  const response = await postInfo(dependencies.fetcher ?? fetch, {
    action: 'getFundingRate',
    symbol,
  });
  const parsed = FundingRateSchema.safeParse(response);
  if (!parsed.success || parsed.data.symbol !== symbol)
    throw new Error('SYNTHETIX_FUNDING_RATE_UNAVAILABLE');
  return parsed.data;
}

export async function fetchSynthetixMainnetOrderbook(
  symbol: string,
  dependencies: SynthetixMarketDataDependencies = {}
): Promise<SynthetixMainnetOrderbook> {
  const response = await postInfo(dependencies.fetcher ?? fetch, {
    action: 'getOrderbook',
    symbol,
    limit: SYNTHETIX_ORDERBOOK_LEVELS,
  });
  const parsed = OrderbookSchema.safeParse(response);
  if (!parsed.success) throw new Error('SYNTHETIX_ORDERBOOK_INVALID');
  return parsed.data;
}

/**
 * Fetch one bounded, read-only assessment snapshot. Market status/config is
 * checked before requesting prices, funding, or book depth, so unavailable or
 * closed markets do not fan out into unnecessary market-data requests.
 */
export async function fetchSynthetixPerpMarketSnapshot(
  symbol: string,
  dependencies: SynthetixPerpMarketSnapshotDependencies = {}
): Promise<SynthetixPerpMarketSnapshot> {
  const fetcher = dependencies.fetcher ?? fetch;
  const now = dependencies.now ?? (() => new Date());
  const [exchangeStatus, market] = await Promise.all([
    fetchSynthetixExchangeStatus({ fetcher }),
    fetchSynthetixMainnetMarketConfiguration(symbol, { fetcher }),
  ]);
  const marketObservedAt = now().toISOString();
  if (exchangeStatus !== 'ok' || !market || !market.isOpen || market.isCloseOnly) {
    return {
      exchangeStatus,
      market,
      marketObservedAt,
      price: null,
      funding: null,
      orderbook: null,
    };
  }

  const [price, funding, orderbook] = await Promise.all([
    fetchSynthetixMainnetMarketPrice(symbol, { fetcher }),
    fetchSynthetixMainnetFundingRate(symbol, { fetcher }),
    fetchSynthetixMainnetOrderbook(symbol, { fetcher }),
  ]);
  return { exchangeStatus, market, marketObservedAt, price, funding, orderbook };
}
