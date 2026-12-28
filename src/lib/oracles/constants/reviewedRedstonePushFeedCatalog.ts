/**
 * Reviewed RedStone Push on-chain AggregatorV3 feeds.
 *
 * Pinned from the official RedStone push-feeds catalog
 * (https://app.redstone.finance/app/feeds/) on 2026-12-24 (Asia/Shanghai) and
 * verified by reading `description()`, `decimals()`, and `latestRoundData()`
 * directly from each pinned aggregator over public EVM RPC. RedStone Push
 * aggregators are Chainlink-compatible and require no gateway API key.
 *
 * Base (8453) market feeds (ETH, USDC, BTC, cbBTC, AERO, wstETH) were pinned
 * from the same catalog and verified on-chain on 2026-12-28.
 *
 * Every entry keeps the exact provider feed name and expected on-chain
 * description so identity is verified before a reading is projected. The
 * deployment chain is recorded in metadata/networkId; rows are projected with
 * chain_id 0 because RedStone prices are asset-level (the repository's
 * chain-agnostic convention for RedStone).
 */
export interface ReviewedRedstonePushFeed {
  /** Chain where the AggregatorV3 contract is deployed and read. */
  chainId: number;
  /** Exact pinned AggregatorV3 contract address. */
  address: `0x${string}`;
  /** Official RedStone feed name from the push-feeds catalog. */
  feedName: string;
  /** Exact `description()` returned by the pinned aggregator. */
  expectedDescription: string;
  /** Canonical base symbol used in the projected feed key. */
  base: string;
  /** Quote asset (`USD`, `ETH`, `BTC`, `SLISBNB`, `BNB`). */
  quote: string;
  /** `price` for USD-denominated price feeds; `exchange-rate` for rates. */
  quoteType: 'price' | 'exchange-rate';
  /** Registry projection category. */
  category: 'crypto' | 'reference-rate';
  /** On-chain `decimals()` pinned for this aggregator. */
  decimals: number;
  /**
   * RedStone `updateTriggers.timeSinceLastUpdateInMilliseconds` converted to
   * seconds. Freshness uses `max(heartbeatSeconds * 2, 120)` consistent with
   * the Chainlink aggregator source.
   */
  heartbeatSeconds: number;
}

export const REVIEWED_REDSTONE_PUSH_FEEDS: readonly ReviewedRedstonePushFeed[] = [
  {
    chainId: 56,
    address: '0x9a7FAe39f78f7711d46F28E9fd2271ECdca58f9a',
    feedName: 'SolvBTC_FUNDAMENTAL/USD',
    expectedDescription: 'RedStone Price Feed for SolvBTC_FUNDAMENTAL/USD',
    base: 'SOLVBTC',
    quote: 'USD',
    quoteType: 'price',
    category: 'crypto',
    decimals: 8,
    heartbeatSeconds: 21_600,
  },
  {
    chainId: 56,
    address: '0x77471661568DC65d4574EAd9544DfF1e618Adfb2',
    feedName: 'SolvBTC_FUNDAMENTAL',
    expectedDescription: 'RedStone Price Feed for SolvBTC_FUNDAMENTAL',
    base: 'SOLVBTC',
    quote: 'BTC',
    quoteType: 'exchange-rate',
    category: 'reference-rate',
    decimals: 8,
    heartbeatSeconds: 86_400,
  },
  {
    chainId: 56,
    address: '0xAd1A270a3F7FF685B90445d9da3EE7Eb22F8A1Ec',
    feedName: 'asBNB_FUNDAMENTAL',
    expectedDescription: 'RedStone Price Feed for asBNB_FUNDAMENTAL',
    base: 'ASBNB',
    quote: 'SLISBNB',
    quoteType: 'exchange-rate',
    category: 'reference-rate',
    decimals: 8,
    heartbeatSeconds: 86_400,
  },
  {
    chainId: 56,
    address: '0x0ABe8C71dc476a1cB4a9a3544169120F56ec59d0',
    feedName: 'slisBNB_FUNDAMENTAL',
    expectedDescription: 'RedStone Price Feed for slisBNB_FUNDAMENTAL',
    base: 'SLISBNB',
    quote: 'BNB',
    quoteType: 'exchange-rate',
    category: 'reference-rate',
    decimals: 8,
    heartbeatSeconds: 86_400,
  },
  {
    chainId: 1,
    address: '0x701e83Bd1B84D02c10587f0De9Dfad5A22419DF7',
    feedName: 'ezETH_FUNDAMENTAL',
    expectedDescription: 'RedStone Price Feed for ezETH_FUNDAMENTAL',
    base: 'EZETH',
    quote: 'ETH',
    quoteType: 'exchange-rate',
    category: 'reference-rate',
    decimals: 8,
    heartbeatSeconds: 43_200,
  },
  {
    chainId: 8453,
    address: '0x5C4c8d6f6Bf79B718F3e8399AaBdFEd01cB7e48f',
    feedName: 'LBTC_FUNDAMENTAL',
    expectedDescription: 'RedStone Price Feed for LBTC_FUNDAMENTAL',
    base: 'LBTC',
    quote: 'BTC',
    quoteType: 'exchange-rate',
    category: 'reference-rate',
    decimals: 8,
    heartbeatSeconds: 86_400,
  },
  {
    chainId: 8453,
    address: '0xe8D9FbC10e00ecc9f0694617075fDAF657a76FB2',
    feedName: 'ETH',
    expectedDescription: 'RedStone Price Feed for ETH',
    base: 'ETH',
    quote: 'USD',
    quoteType: 'price',
    category: 'crypto',
    decimals: 8,
    heartbeatSeconds: 86_400,
  },
  {
    chainId: 8453,
    address: '0xDd87FD0FD6F68AcB6897d05fCf31F3AB1165a49F',
    feedName: 'USDC',
    expectedDescription: 'RedStone Price Feed for USDC',
    base: 'USDC',
    quote: 'USD',
    quoteType: 'price',
    category: 'crypto',
    decimals: 8,
    heartbeatSeconds: 86_400,
  },
  {
    chainId: 8453,
    address: '0x24eDD61cdA334bFf871A80DEB135073a7d7a9187',
    feedName: 'BTC',
    expectedDescription: 'RedStone Price Feed for BTC',
    base: 'BTC',
    quote: 'USD',
    quoteType: 'price',
    category: 'crypto',
    decimals: 8,
    heartbeatSeconds: 86_400,
  },
  {
    chainId: 8453,
    address: '0x8B4736f5eaD8ed579Ecf65a13F9c1E8B44dEdF20',
    feedName: 'cbBTC',
    expectedDescription: 'RedStone Price Feed for cbBTC',
    base: 'CBBTC',
    quote: 'USD',
    quoteType: 'price',
    category: 'crypto',
    decimals: 8,
    heartbeatSeconds: 86_400,
  },
  {
    chainId: 8453,
    address: '0xBf3bA2b090188B40eF83145Be0e9F30C6ca63689',
    feedName: 'AERO',
    expectedDescription: 'RedStone Price Feed for AERO',
    base: 'AERO',
    quote: 'USD',
    quoteType: 'price',
    category: 'crypto',
    decimals: 8,
    heartbeatSeconds: 43_200,
  },
  {
    chainId: 8453,
    address: '0xddE3b77040cee3387C0cA661d1b619C3acA203b0',
    feedName: 'wstETH',
    expectedDescription: 'RedStone Price Feed for wstETH',
    base: 'WSTETH',
    quote: 'USD',
    quoteType: 'price',
    category: 'crypto',
    decimals: 8,
    heartbeatSeconds: 86_400,
  },
  {
    chainId: 999,
    address: '0x6682c5b9b47eC0D18BeB2088779F14535fC7BF47',
    feedName: 'beHYPE_MAIN_FUNDAMENTAL',
    expectedDescription: 'RedStone Price Feed for beHYPE_MAIN_FUNDAMENTAL',
    base: 'BEHYPE',
    quote: 'HYPE',
    quoteType: 'exchange-rate',
    category: 'reference-rate',
    decimals: 8,
    heartbeatSeconds: 21_600,
  },
  {
    chainId: 57073,
    address: '0xaE02D5bE17a23C8fdd0676C6A5f9143d91237979',
    feedName: 'USDT0',
    expectedDescription: 'RedStone Price Feed for USDT0',
    base: 'USDT0',
    quote: 'USD',
    quoteType: 'price',
    category: 'crypto',
    decimals: 8,
    heartbeatSeconds: 21_600,
  },
] as const;

export function redstonePushProjectedSymbol(feed: ReviewedRedstonePushFeed): string {
  return `${feed.base}/${feed.quote}`;
}

export function redstonePushMaxAgeSeconds(feed: ReviewedRedstonePushFeed): number {
  return Math.max(feed.heartbeatSeconds * 2, 120);
}

export function findReviewedRedstonePushFeedBySymbol(
  symbol: string
): ReviewedRedstonePushFeed | null {
  const normalized = symbol.trim().toUpperCase();
  if (!normalized) return null;
  return (
    REVIEWED_REDSTONE_PUSH_FEEDS.find((feed) => {
      const projected = redstonePushProjectedSymbol(feed);
      return projected === normalized || (feed.quoteType === 'price' && feed.base === normalized);
    }) ?? null
  );
}
