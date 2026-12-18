import { z } from 'zod';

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

async function readJson(url: URL, fetcher: typeof fetch): Promise<unknown> {
  const response = await fetcher(url, { signal: AbortSignal.timeout(8000), cache: 'no-store' });
  if (!response.ok) throw new Error('LIGHTER_HTTP_ERROR');
  if (!response.body) throw new Error('LIGHTER_EMPTY_RESPONSE');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1_000_000) throw new Error('LIGHTER_RESPONSE_TOO_LARGE');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

/** Read one explicitly selected perpetual market and a bounded public order book. */
export async function readLighterPerpMarket(marketId: number, fetcher: typeof fetch = fetch) {
  if (!Number.isSafeInteger(marketId) || marketId < 0) throw new Error('LIGHTER_MARKET_ID_INVALID');
  const detailsUrl = new URL('orderBookDetails', API);
  detailsUrl.searchParams.set('market_id', String(marketId));
  const details = detailsSchema.parse(await readJson(detailsUrl, fetcher));
  const matching = details.order_book_details
    .map((item) => marketSchema.safeParse(item))
    .filter((item) => item.success && item.data.market_id === marketId);
  if (matching.length !== 1 || !matching[0]?.success) throw new Error('LIGHTER_MARKET_NOT_FOUND');
  const market = matching[0].data;
  if (market.status !== 'active' || market.is_frozen) throw new Error('LIGHTER_MARKET_INACTIVE');

  const bookUrl = new URL('orderBookOrders', API);
  bookUrl.searchParams.set('market_id', String(marketId));
  bookUrl.searchParams.set('limit', '50');
  const book = bookSchema.parse(await readJson(bookUrl, fetcher));
  const bids = book.bids
    .filter((order) => order.remaining_base_amount > 0)
    .sort((a, b) => b.price - a.price);
  const asks = book.asks
    .filter((order) => order.remaining_base_amount > 0)
    .sort((a, b) => a.price - b.price);
  if (!bids.length || !asks.length || bids[0]!.price >= asks[0]!.price) {
    throw new Error('LIGHTER_BOOK_INVALID');
  }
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
    retrievedAt: new Date().toISOString(),
    // These endpoints do not supply an exchange observation timestamp.
    observedAt: null,
  };
}
