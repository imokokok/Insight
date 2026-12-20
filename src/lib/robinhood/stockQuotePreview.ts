import { z } from 'zod';

const symbolSchema = z.string().regex(/^[A-Z0-9][A-Z0-9.-]{0,19}$/);
const decimal = z
  .string()
  .regex(/^\d+(?:\.\d+)?$/)
  .refine((s) => Number.isFinite(Number(s)));
const positive = decimal.refine((s) => Number(s) > 0);
const deployment = z.object({
  chainId: z.number().int().positive(),
  contractAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
});
const asset = z.object({
  tokenSymbol: symbolSchema,
  deployments: z.array(deployment).max(100),
  currentMultiplier: positive,
  status: z.string(),
});
const quote = z.object({
  tokenSymbol: symbolSchema,
  deployments: z.array(deployment).max(100),
  bid: positive,
  ask: positive,
  currency: z.literal('USD'),
  isTradingHalt: z.boolean(),
  generatedAt: z.string().datetime({ offset: true }),
});
const assetsResponse = z.object({ assets: z.array(asset).max(10000) });
const quotesResponse = z.object({ quotes: z.array(quote).max(10000) });

/**
 * Normalize issuer-reported underlying quotes into per-token USD amounts.
 * generatedAt is the issuer's server time, not an underlying exchange tick time.
 * These prices are not an independent benchmark.
 */
export function normalizeRobinhoodStockQuote(symbol: string, assets: unknown, quotes: unknown) {
  symbolSchema.parse(symbol);
  const matches = assetsResponse
    .parse(assets)
    .assets.filter(
      (a) =>
        a.tokenSymbol === symbol &&
        a.status === 'ASSET_STATUS_ACTIVE' &&
        a.deployments.some((d) => d.chainId === 4663)
    );
  if (matches.length !== 1) throw new Error('ROBINHOOD_ASSET_UNAVAILABLE');
  const selected = matches[0]!;
  const deployments = selected.deployments.filter((d) => d.chainId === 4663);
  if (deployments.length !== 1) throw new Error('ROBINHOOD_DEPLOYMENT_AMBIGUOUS');
  const address = deployments[0]!.contractAddress.toLowerCase();
  const prices = quotesResponse
    .parse(quotes)
    .quotes.filter(
      (q) =>
        q.tokenSymbol === symbol &&
        q.deployments.some((d) => d.chainId === 4663 && d.contractAddress.toLowerCase() === address)
    );
  if (prices.length !== 1) throw new Error('ROBINHOOD_QUOTE_UNAVAILABLE');
  const price = prices[0]!;
  if (Number(price.bid) > Number(price.ask)) throw new Error('ROBINHOOD_QUOTE_CROSSED');
  const multiplier = Number(selected.currentMultiplier);
  const bidUsd = Number(price.bid) * multiplier;
  const askUsd = Number(price.ask) * multiplier;
  if (!Number.isFinite(bidUsd) || !Number.isFinite(askUsd) || bidUsd <= 0) {
    throw new Error('ROBINHOOD_QUOTE_RANGE_INVALID');
  }
  return {
    symbol,
    chainId: 4663,
    contractAddress: deployments[0]!.contractAddress,
    source: 'robinhood-issuer' as const,
    rawBidUsd: price.bid,
    rawAskUsd: price.ask,
    multiplier: selected.currentMultiplier,
    tokenBidUsd: bidUsd,
    tokenAskUsd: askUsd,
    isTradingHalt: price.isTradingHalt,
    generatedAt: price.generatedAt,
  };
}

async function readIssuerJson(url: string, fetcher: typeof fetch): Promise<unknown> {
  const response = await fetcher(url, { signal: AbortSignal.timeout(8000), cache: 'no-store' });
  if (!response.ok) throw new Error('ROBINHOOD_HTTP_' + response.status);
  const body = await response.text();
  if (body.length > 4_000_000) throw new Error('ROBINHOOD_RESPONSE_TOO_LARGE');
  return JSON.parse(body) as unknown;
}

/** One-off read-only preview. The issuer response is never treated as independent pricing. */
export async function previewRobinhoodStockQuote(symbol: string, fetcher: typeof fetch = fetch) {
  symbolSchema.parse(symbol);
  const [assets, quotes] = await Promise.all([
    readIssuerJson('https://api.robinhood.com/rhj/assets', fetcher),
    readIssuerJson('https://api.robinhood.com/rhj/prices/' + encodeURIComponent(symbol), fetcher),
  ]);
  return {
    ...normalizeRobinhoodStockQuote(symbol, assets, quotes),
    retrievedAt: new Date().toISOString(),
  };
}
