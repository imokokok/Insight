import { z } from 'zod';

import { CLOSED_PERP_CANDIDATES } from './closedPerpCandidates.ts';

const URL_STATS = 'https://omni-client-api.prod.ap-northeast-1.variational.io/metadata/v2/stats';
const decimal = z
  .string()
  .regex(/^-?\d+(?:\.\d+)?$/)
  .refine((v) => Number.isFinite(Number(v)));
const positive = decimal.refine((v) => Number(v) > 0);
const nonnegative = decimal.refine((v) => Number(v) >= 0);
const quote = z
  .object({ bid: positive, ask: positive })
  .refine((q) => Number(q.bid) <= Number(q.ask));
const quotes = z.object({
  updated_at: z.string().datetime({ offset: true }),
  base: quote.optional(),
  size_1k: quote.optional(),
  size_100k: quote.optional(),
  size_1m: quote.optional(),
});
const rate = z.object({ annualized_rate: decimal, interval_rate: decimal });
const swapRate = z.object({
  annualized_long_rate: decimal,
  annualized_short_rate: decimal,
  interval_long_rate: decimal,
  interval_short_rate: decimal,
});
const funding = (r: typeof rate | typeof swapRate) =>
  z
    .object({
      last: r.nullable(),
      next: r.nullable(),
      interval_seconds: z.number().int().positive(),
      next_timestamp: z.number().int().positive().nullable(),
    })
    .nullable();
const common = z.object({
  ticker: z.string().min(1).max(100),
  mark_price: positive,
  volume_24h: nonnegative,
  open_interest: z.object({ long_open_interest: nonnegative, short_open_interest: nonnegative }),
  quotes: quotes.optional(),
});
const listing = z.discriminatedUnion('contract_type', [
  common.extend({ contract_type: z.literal('perpetual'), funding: funding(rate) }),
  common.extend({ contract_type: z.literal('swap'), funding: funding(swapRate) }),
]);
const stats = z.object({ listings: z.array(z.unknown()).max(5000) });
export type VariationalQuoteSize = 'base' | 'size_1k' | 'size_100k' | 'size_1m';

/** Parse a specific listing and exact published quote size. Quotes are indicative only. */
export function parseVariationalMarket(
  payload: unknown,
  ticker: string,
  contractType: 'perpetual' | 'swap',
  size: VariationalQuoteSize,
  maxQuoteAgeSeconds: number,
  nowMs = Date.now()
) {
  if (!Number.isFinite(maxQuoteAgeSeconds) || maxQuoteAgeSeconds <= 0 || !Number.isFinite(nowMs))
    throw new Error('VARIATIONAL_AGE_POLICY_INVALID');
  const matches = stats
    .parse(payload)
    .listings.filter(
      (item) =>
        typeof item === 'object' &&
        item !== null &&
        'ticker' in item &&
        item.ticker === ticker &&
        'contract_type' in item &&
        item.contract_type === contractType
    );
  if (matches.length !== 1) throw new Error('VARIATIONAL_MARKET_NOT_FOUND');
  const market = listing.parse(matches[0]);
  if (!market.quotes || !Object.hasOwn(market.quotes, size)) {
    throw new Error('VARIATIONAL_QUOTE_UNAVAILABLE');
  }
  const selected = market.quotes[size];
  const observedMs = Date.parse(market.quotes.updated_at);
  const ageSeconds = (nowMs - observedMs) / 1000;
  if (
    !selected ||
    !Number.isFinite(ageSeconds) ||
    ageSeconds < 0 ||
    ageSeconds > maxQuoteAgeSeconds
  ) {
    throw new Error('VARIATIONAL_QUOTE_STALE');
  }
  return {
    ticker: market.ticker,
    contractType: market.contract_type,
    markPriceUsdc: market.mark_price,
    volume24hUsdc: market.volume_24h,
    // Provider reports trader long and short OI separately.
    openInterestUsdc: market.open_interest,
    funding: market.funding,
    quote: {
      kind: 'indicative' as const,
      size,
      bid: selected.bid,
      ask: selected.ask,
      updatedAt: market.quotes.updated_at,
      ageSeconds,
    },
    telegramEligibility: CLOSED_PERP_CANDIDATES.variational,
  };
}

/** Read the legacy public stats endpoint once. No order or firm quote is requested. */
export async function readVariationalMarket(
  ticker: string,
  contractType: 'perpetual' | 'swap',
  size: VariationalQuoteSize,
  maxQuoteAgeSeconds: number,
  fetcher: typeof fetch = fetch
) {
  const response = await fetcher(URL_STATS, {
    signal: AbortSignal.timeout(8000),
    cache: 'no-store',
  });
  if (!response.ok || !response.body) throw new Error('VARIATIONAL_HTTP_ERROR');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 10_000_000) throw new Error('VARIATIONAL_RESPONSE_TOO_LARGE');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const body = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const payload: unknown = JSON.parse(new TextDecoder().decode(body));
  return {
    ...parseVariationalMarket(payload, ticker, contractType, size, maxQuoteAgeSeconds),
    retrievedAt: new Date().toISOString(),
  };
}
