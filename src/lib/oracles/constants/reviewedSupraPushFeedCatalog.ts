/**
 * Reviewed Supra on-chain S-Value feeds on BNB Smart Chain (chain 56).
 *
 * Supra's pull-oracle storage contract (`0xD02cc7…e0c9`, an ERC-1967 proxy
 * whose implementation is written only by Supra's proof-verifying pull oracle)
 * exposes `getSvalue(uint256 pairIndex)` returning
 * `(round, decimals, time, price)` with millisecond timestamps. The contract
 * is listed by Supra as the BNB storage contract and is actively refreshed by
 * Supra's relayer; reads are free over public BSC RPC.
 *
 * Every entry was verified on-chain on 2026-12-29 (Asia/Shanghai) by reading
 * `getSvalue(pairIndex)` and checking the returned decimals, price scale, and
 * update timestamp. Only feeds that were fresh and matched the reviewed pair
 * index/symbol mapping were pinned; pairs whose on-chain slot is zero are not
 * listed here and stay excluded.
 */
export const SUPRA_PUSH_SOURCE = 'supra-push-onchain';
export const SUPRA_PUSH_METHOD = 'getSvalue(uint256)+freshness-gate';

export interface ReviewedSupraPushFeed {
  /** Chain where the storage contract is deployed and read. */
  chainId: 56;
  /** Exact pinned Supra storage contract address. */
  contractAddress: `0x${string}`;
  /** Supra pair index passed to `getSvalue(uint256)`. */
  pairIndex: number;
  /** Official Supra pair name (e.g. `ETH_USD`). */
  pair: string;
  /** Canonical base symbol used in the projected feed key. */
  base: string;
  /** Quote asset used by the registry projection (`USD`). */
  quote: 'USD';
  /** Actual quote asset carried by the provider pair (`USD` or `USDT`). */
  pairQuote: 'USD' | 'USDT';
  /** `price` for USD-denominated price feeds. */
  quoteType: 'price';
  /** Registry projection category. */
  category: 'crypto';
  /** On-chain `decimals` pinned for this pair. */
  decimals: number;
  /** Maximum accepted oracle age in seconds. */
  maxAgeSeconds: number;
}

const SUPRA_BNB_STORAGE = '0xD02cc7a670047b6b012556A88e275c685d25e0c9' as const;
const SUPRA_BNB_MAX_AGE_SECONDS = 3600;

function bnbFeed(
  pairIndex: number,
  pair: string,
  base: string,
  pairQuote: 'USD' | 'USDT',
  decimals: number
): ReviewedSupraPushFeed {
  return {
    chainId: 56,
    contractAddress: SUPRA_BNB_STORAGE,
    pairIndex,
    pair,
    base,
    quote: 'USD',
    pairQuote,
    quoteType: 'price',
    category: 'crypto',
    decimals,
    maxAgeSeconds: SUPRA_BNB_MAX_AGE_SECONDS,
  };
}

export const REVIEWED_SUPRA_PUSH_FEEDS: readonly ReviewedSupraPushFeed[] = [
  bnbFeed(2, 'LINK_USDT', 'LINK', 'USDT', 18),
  bnbFeed(3, 'DOGE_USDT', 'DOGE', 'USDT', 18),
  bnbFeed(10, 'SOL_USDT', 'SOL', 'USDT', 18),
  bnbFeed(14, 'XRP_USDT', 'XRP', 'USDT', 18),
  bnbFeed(18, 'BTC_USD', 'BTC', 'USD', 8),
  bnbFeed(19, 'ETH_USD', 'ETH', 'USD', 8),
  bnbFeed(48, 'USDT_USD', 'USDT', 'USD', 8),
  bnbFeed(49, 'BNB_USDT', 'BNB', 'USDT', 18),
  bnbFeed(89, 'USDC_USD', 'USDC', 'USD', 8),
];

export function supraPushProjectedSymbol(feed: ReviewedSupraPushFeed): string {
  return `${feed.base}/${feed.quote}`;
}

export function supraPushNaturalKey(feed: ReviewedSupraPushFeed): string {
  return `${feed.contractAddress.toLowerCase()}:${feed.pairIndex}`;
}

export function findReviewedSupraPushFeed(
  symbol: string,
  chainId: number
): ReviewedSupraPushFeed | null {
  const normalized = symbol.trim().toUpperCase().split('/')[0];
  if (!normalized) return null;
  return (
    REVIEWED_SUPRA_PUSH_FEEDS.find(
      (feed) => feed.chainId === chainId && feed.base.toUpperCase() === normalized
    ) ?? null
  );
}

/**
 * True when a D1 registry row's metadata authorises the on-chain S-Value read
 * path (and therefore a verified push-oracle source time).
 */
export function isSupraPushMetadata(metadata: Record<string, unknown> | null | undefined): boolean {
  if (!metadata) return false;
  return (
    metadata.method === SUPRA_PUSH_METHOD &&
    typeof metadata.contractAddress === 'string' &&
    typeof metadata.pairIndex === 'number'
  );
}
