import { z } from 'zod';

import {
  cryptoBenchmarkExpectation,
  fetchCryptoBenchmark,
  type CryptoPerpAsset,
} from './perpBenchmarks';
import {
  assessPerpEvidence,
  type PerpBenchmarkExpectation,
  type PerpBenchmarkObservation,
  readJsonWithEvidence,
} from './perpEvidence';

// Lighter public API, as described by elliottech/lighter-python OrderApi.
const API = 'https://mainnet.zklighter.elliot.ai/api/v1/';
const decimal = z
  .union([z.number(), z.string().regex(/^\d+(?:\.\d+)?$/)])
  .transform(Number)
  .refine((value) => Number.isFinite(value) && value >= 0);
const positiveDecimal = decimal.refine((value) => value > 0);
const marketSchema = z.object({
  market_id: z.number().int().nonnegative(),
  symbol: z.string().min(1).max(64),
  market_type: z.literal('perp'),
  status: z.string(),
  mark_price: positiveDecimal,
  index_price: positiveDecimal,
  open_interest: decimal,
  default_initial_margin_fraction: z.number().int().nonnegative(),
  maintenance_margin_fraction: z.number().int().nonnegative(),
  is_frozen: z.boolean(),
});
const orderSchema = z.object({ price: positiveDecimal, remaining_base_amount: decimal });
const detailsSchema = z.object({
  code: z.literal(200),
  order_book_details: z.array(z.unknown()).max(1000),
});
const bookSchema = z.object({
  code: z.literal(200),
  bids: z.array(orderSchema).max(100),
  asks: z.array(orderSchema).max(100),
});

const VENUE_PROVIDER = 'lighter-orderbook-api';

export interface LighterPerpReadOptions {
  /** Required for Telegram candidate use; binds the numeric market ID to an asset. */
  expectedAsset?: 'BTC' | 'ETH';
  /** Pass null to explicitly exercise the fail-closed path without a benchmark. */
  benchmark?: PerpBenchmarkObservation | null;
  nowMs?: number;
}

/** Read one explicitly selected perpetual market and a bounded public order book. */
export async function readLighterPerpMarket(
  marketId: number,
  fetcher: typeof fetch = fetch,
  options: LighterPerpReadOptions = {}
) {
  if (!Number.isSafeInteger(marketId) || marketId < 0) throw new Error('LIGHTER_MARKET_ID_INVALID');
  const nowMs = options.nowMs ?? Date.now();

  const detailsUrl = new URL('orderBookDetails', API);
  detailsUrl.searchParams.set('market_id', String(marketId));
  const detailsEvidence = await readJsonWithEvidence(
    detailsUrl,
    fetcher,
    1_000_000,
    'LIGHTER_HTTP_ERROR',
    nowMs
  );
  const details = detailsSchema.parse(detailsEvidence.data);
  const matching = details.order_book_details
    .map((item) => marketSchema.safeParse(item))
    .filter((item) => item.success && item.data.market_id === marketId);
  if (matching.length !== 1 || !matching[0]?.success) throw new Error('LIGHTER_MARKET_NOT_FOUND');
  const market = matching[0].data;
  if (market.status !== 'active' || market.is_frozen) throw new Error('LIGHTER_MARKET_INACTIVE');
  if (options.expectedAsset && market.symbol !== options.expectedAsset) {
    throw new Error('LIGHTER_ASSET_MISMATCH');
  }

  const bookUrl = new URL('orderBookOrders', API);
  bookUrl.searchParams.set('market_id', String(marketId));
  bookUrl.searchParams.set('limit', '50');
  const bookEvidence = await readJsonWithEvidence(
    bookUrl,
    fetcher,
    1_000_000,
    'LIGHTER_HTTP_ERROR',
    nowMs
  );
  const book = bookSchema.parse(bookEvidence.data);
  const bids = book.bids
    .filter((order) => order.remaining_base_amount > 0)
    .sort((a, b) => b.price - a.price);
  const asks = book.asks
    .filter((order) => order.remaining_base_amount > 0)
    .sort((a, b) => a.price - b.price);
  if (!bids.length || !asks.length || bids[0]!.price >= asks[0]!.price) {
    throw new Error('LIGHTER_BOOK_INVALID');
  }

  // These endpoints do not publish an exchange observation timestamp. The latest
  // successful bounded read time is recorded explicitly as a retrieval proxy.
  const observedAt = bookEvidence.retrievedAt;
  const venueMarketId = `lighter:perp:${marketId}:${market.symbol}`;
  const rawResponseSummary = {
    details: {
      code: details.code,
      marketId: market.market_id,
      symbol: market.symbol,
      status: market.status,
      markPrice: market.mark_price,
      indexPrice: market.index_price,
      openInterest: market.open_interest,
    },
    book: {
      code: book.code,
      bestBid: bids[0]!.price,
      bestAsk: asks[0]!.price,
      bidCount: bids.length,
      askCount: asks.length,
    },
    rawResponseDigests: {
      details: detailsEvidence.digest,
      book: bookEvidence.digest,
    },
  };
  const venuePrice = market.mark_price;
  const benchmarkAsset: CryptoPerpAsset | null =
    market.symbol === 'BTC' || market.symbol === 'ETH' ? market.symbol : null;
  const expectation: PerpBenchmarkExpectation = benchmarkAsset
    ? cryptoBenchmarkExpectation(benchmarkAsset, [VENUE_PROVIDER], [venueMarketId])
    : {
        provider: 'unmapped-benchmark',
        marketId: 'unmapped',
        assetIds: [],
        forbiddenProviders: [VENUE_PROVIDER],
        forbiddenMarketIds: [venueMarketId],
        maxAgeSeconds: 30,
        maxDeviationBps: 150,
        referenceLabel: 'unmapped Lighter asset has no independent benchmark',
      };
  const benchmark =
    options.benchmark !== undefined
      ? options.benchmark
      : benchmarkAsset
        ? await fetchCryptoBenchmark(benchmarkAsset, fetcher, nowMs)
        : null;
  const assessment = assessPerpEvidence({
    venue: {
      kind: 'venue_market',
      provider: VENUE_PROVIDER,
      marketId: venueMarketId,
      assetIds: [`lighter:market:${marketId}`, `lighter:asset:${market.symbol}`],
      endpoint: detailsUrl.toString(),
      method: 'GET orderBookDetails + orderBookOrders; bounded public CLOB snapshot',
      schemaVersion: 'lighter-perp-clob-v1',
      observedAt,
      retrievedAt: bookEvidence.retrievedAt,
      rawPayload: JSON.stringify(rawResponseSummary),
      payloadLocator: detailsUrl.toString(),
      maxAgeSeconds: 30,
    },
    venuePrice,
    benchmark,
    expectedBenchmark: expectation,
    nowMs,
  });

  return {
    marketId,
    symbol: market.symbol,
    markPrice: market.mark_price,
    indexPrice: market.index_price,
    openInterest: market.open_interest,
    initialMarginFraction: market.default_initial_margin_fraction,
    maintenanceMarginFraction: market.maintenance_margin_fraction,
    bids,
    asks,
    retrievedAt: bookEvidence.retrievedAt,
    observedAt,
    observedAtBasis: 'retrieval-proxy' as const,
    sourceMetadata: {
      provider: VENUE_PROVIDER,
      marketId: venueMarketId,
      detailsEndpoint: detailsUrl.toString(),
      bookEndpoint: bookUrl.toString(),
      schemaVersion: 'lighter-perp-clob-v1',
      rawResponseDigests: rawResponseSummary.rawResponseDigests,
    },
    rawResponseSummary,
    status: assessment.status,
    decision: assessment.decision,
    allowEligible: assessment.allowEligible,
    reasons: assessment.reasons,
    freshnessSeconds: assessment.freshnessSeconds,
    benchmark: assessment.benchmark,
    sourceEvidence: assessment.sourceEvidence,
  };
}
