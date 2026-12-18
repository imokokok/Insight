import { z } from 'zod';

const INFO = 'https://api.hyperliquid.xyz/info';
const index = z.number().int().nonnegative().safe();
const decimal = z
  .string()
  .regex(/^\d+(?:\.\d+)?$/)
  .refine((value) => Number.isFinite(Number(value)));
const positive = decimal.refine((value) => Number(value) > 0);
const token = z.object({ index, name: z.string().min(1).max(100) });
const pair = z.object({
  index,
  name: z.string().min(1).max(100),
  tokens: z.tuple([index, index]),
});
const meta = z.object({ tokens: z.array(token).max(10000), universe: z.array(pair).max(10000) });
const reserve = z.object({
  borrowYearlyRate: decimal,
  supplyYearlyRate: decimal,
  balance: decimal,
  utilization: decimal,
  oraclePx: positive,
  ltv: decimal,
  totalSupplied: decimal,
  totalBorrowed: decimal,
});
const level = z.object({ px: positive, sz: positive, n: index });
const book = z.object({
  coin: z.string(),
  time: index,
  levels: z.tuple([z.array(level).max(20), z.array(level).max(20)]),
});

export const HYPERCORE_SPOT_CANDIDATES = ['HYPE', 'UBTC', 'USOL', 'UETH'] as const;
export const HYPERCORE_LENDING_CANDIDATES = ['HYPE', 'UBTC', 'USDC', 'USDT0'] as const;
export type HypercoreSpotCandidate = (typeof HYPERCORE_SPOT_CANDIDATES)[number];
export type HypercoreLendingCandidate = (typeof HYPERCORE_LENDING_CANDIDATES)[number];

function namedToken(tokens: z.infer<typeof token>[], name: string) {
  const found = tokens.filter((item) => item.name === name);
  if (found.length !== 1) throw new Error('HYPERCORE_TOKEN_NAME_AMBIGUOUS');
  return found[0]!;
}

/** Resolve current indices from the spot catalog instead of assuming stable indices. */
export function resolveHypercoreCandidateIndices(metadata: unknown, asset: string) {
  const m = meta.parse(metadata);
  const base = namedToken(m.tokens, asset);
  const quote = namedToken(m.tokens, 'USDC');
  const pairs = m.universe.filter(
    (item) => item.tokens[0] === base.index && item.tokens[1] === quote.index
  );
  if (pairs.length !== 1) throw new Error('HYPERCORE_PAIR_NOT_FOUND');
  return { tokenIndex: base.index, pairIndex: pairs[0]!.index };
}

export function resolveHypercoreLendingIndex(metadata: unknown, asset: string) {
  return namedToken(meta.parse(metadata).tokens, asset).index;
}

function uniqueToken(tokens: z.infer<typeof token>[], tokenIndex: number) {
  const found = tokens.filter((item) => item.index === tokenIndex);
  if (found.length !== 1) throw new Error('HYPERCORE_TOKEN_NOT_FOUND');
  return found[0]!;
}

export function parseHypercoreReserve(metadata: unknown, state: unknown, tokenIndex: number) {
  index.parse(tokenIndex);
  const asset = uniqueToken(meta.parse(metadata).tokens, tokenIndex);
  const data = reserve.parse(state);
  return {
    tokenIndex,
    tokenName: asset.name,
    ...data,
    // The reserve response has no source timestamp.
    observedAt: null,
  };
}

export function parseHypercoreSpot(metadata: unknown, snapshot: unknown, pairIndex: number) {
  index.parse(pairIndex);
  const m = meta.parse(metadata);
  const pairs = m.universe.filter((item) => item.index === pairIndex);
  if (pairs.length !== 1) throw new Error('HYPERCORE_PAIR_NOT_FOUND');
  const p = pairs[0]!;
  const base = uniqueToken(m.tokens, p.tokens[0]);
  const quote = uniqueToken(m.tokens, p.tokens[1]);
  const b = book.parse(snapshot);
  if (b.coin !== p.name) throw new Error('HYPERCORE_BOOK_MISMATCH');
  const [bids, asks] = b.levels;
  if (!bids.length || !asks.length || Number(bids[0]!.px) >= Number(asks[0]!.px)) {
    throw new Error('HYPERCORE_BOOK_INVALID');
  }
  return {
    pairIndex,
    coin: p.name,
    baseTokenIndex: base.index,
    baseTokenName: base.name,
    quoteTokenIndex: quote.index,
    quoteTokenName: quote.name,
    observedAt: new Date(b.time).toISOString(),
    bids,
    asks,
  };
}

async function info(body: object, fetcher: typeof fetch): Promise<unknown> {
  const response = await fetcher(INFO, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
    cache: 'no-store',
  });
  if (!response.ok || !response.body) throw new Error('HYPERCORE_HTTP_ERROR');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 4_000_000) throw new Error('HYPERCORE_RESPONSE_TOO_LARGE');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

/** A lending reserve uses a token index, which is distinct from a spot pair index. */
export async function readHypercoreReserve(tokenIndex: number, fetcher: typeof fetch = fetch) {
  index.parse(tokenIndex);
  const metadata = await info({ type: 'spotMeta' }, fetcher);
  const state = await info({ type: 'borrowLendReserveState', token: tokenIndex }, fetcher);
  return {
    ...parseHypercoreReserve(metadata, state, tokenIndex),
    retrievedAt: new Date().toISOString(),
  };
}

/** Spot books use the pair's exchange coin name, e.g. @107, or PURR/USDC. */
export async function readHypercoreSpot(pairIndex: number, fetcher: typeof fetch = fetch) {
  index.parse(pairIndex);
  const metadata = await info({ type: 'spotMeta' }, fetcher);
  const m = meta.parse(metadata);
  const pairs = m.universe.filter((item) => item.index === pairIndex);
  if (pairs.length !== 1) throw new Error('HYPERCORE_PAIR_NOT_FOUND');
  const snapshot = await info({ type: 'l2Book', coin: pairs[0]!.name }, fetcher);
  return {
    ...parseHypercoreSpot(metadata, snapshot, pairIndex),
    retrievedAt: new Date().toISOString(),
  };
}

/** Read a documented lending candidate using the current catalog's token index. */
export async function readHypercoreNamedReserve(
  asset: HypercoreLendingCandidate,
  fetcher: typeof fetch = fetch
) {
  if (!HYPERCORE_LENDING_CANDIDATES.includes(asset)) throw new Error('HYPERCORE_ASSET_INVALID');
  const metadata = await info({ type: 'spotMeta' }, fetcher);
  const tokenIndex = resolveHypercoreLendingIndex(metadata, asset);
  const state = await info({ type: 'borrowLendReserveState', token: tokenIndex }, fetcher);
  return {
    ...parseHypercoreReserve(metadata, state, tokenIndex),
    retrievedAt: new Date().toISOString(),
  };
}

/** Read the USDC spot book for a documented candidate by its current pair index. */
export async function readHypercoreNamedSpot(
  asset: HypercoreSpotCandidate,
  fetcher: typeof fetch = fetch
) {
  if (!HYPERCORE_SPOT_CANDIDATES.includes(asset)) throw new Error('HYPERCORE_ASSET_INVALID');
  const metadata = await info({ type: 'spotMeta' }, fetcher);
  const { pairIndex } = resolveHypercoreCandidateIndices(metadata, asset);
  const pair = meta.parse(metadata).universe.find((item) => item.index === pairIndex)!;
  const snapshot = await info({ type: 'l2Book', coin: pair.name }, fetcher);
  return {
    ...parseHypercoreSpot(metadata, snapshot, pairIndex),
    retrievedAt: new Date().toISOString(),
  };
}
