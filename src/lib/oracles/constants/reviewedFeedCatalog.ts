/**
 * Reviewed feed catalog derived strictly from the reviewed Feed document
 * (`docs/feed-catalog.md`, sourced from `Insight-feed-reserve-plan.md`).
 *
 * This is the exact, finite allowlist for forward-only D1 registry publication.
 * Every Chainlink row is resolved from the committed versioned catalog by exact
 * (chainId, USD base symbol); no ticker is ever inferred into an address, and
 * out-of-plan tickers (e.g. ADA, AVAX, BCH, COMP, CRV, MKR, SNX) are excluded.
 * Pyth keys remain pinned in `pythForwardOnlyFeedRegistrySource.ts`.
 */

import { getAllCatalogFeeds, type CatalogFeed } from './chainlinkCatalogLoader';
import { resolveReviewedChainlinkRateFeeds } from './reviewedChainlinkRateFeedCatalog';

/**
 * EVM chains with reviewed Chainlink AggregatorV3 deployments for the reserve
 * plan's asset set. The first six are the reserve plan's EVM lending/venue
 * chains; Optimism and Avalanche add exact independent cross-chain references
 * for the same reviewed USD assets (no new out-of-plan tickers).
 */
export const REVIEWED_CHAINLINK_CHAIN_IDS = [1, 10, 56, 137, 8453, 42161, 43114, 999] as const;

/**
 * USD base symbols named by the reserve plan's three scenarios.
 * Commodity/equity benchmark aliases: GOLD -> XAU, SILVER -> XAG, CL -> WTI.
 * WETH/WBNB resolve through consensus price aliases to ETH/BNB.
 * `UBTC` is named by the HyperCore Earn reserve requirement.
 */
export const REVIEWED_CHAINLINK_BASE_SYMBOLS = [
  // Crypto assets
  'BTC',
  'ETH',
  'SOL',
  'BNB',
  'HYPE',
  'XRP',
  'DOGE',
  'PEPE',
  'ARB',
  'LINK',
  'AAVE',
  'AERO',
  'CAKE',
  'ASTER',
  'POL',
  // Stablecoins
  'USDC',
  'USDT',
  'DAI',
  'USDE',
  'USDT0',
  'USDS',
  'PYUSD',
  'EURC',
  'GHO',
  'FDUSD',
  'USDG',
  // Equity spot references (HIP-3 stock tickers mapped separately)
  'AAPL',
  'AMZN',
  'TSLA',
  'GOOGL',
  'NVDA',
  'COIN',
  // Commodity benchmarks
  'XAU',
  'XAG',
  'WTI',
  // BTC wrapped / custodial
  'WBTC',
  'CBBTC',
  'TBTC',
  'BTCB',
  'LBTC',
  'SOLVBTC',
  'KBTC',
  // ETH wrapped / LST / restaking
  'WETH',
  'CBETH',
  'WSTETH',
  'STETH',
  'WEETH',
  'RETH',
  'RSETH',
  'EZETH',
  // HYPE wrapped / staked
  'WHYPE',
  'KHYPE',
  'WSTHYPE',
  'BEHYPE',
  // BNB / XRP / SOL wrapped
  'WBNB',
  'ASBNB',
  'CBXRP',
  'JITOSOL',
  'MSOL',
  'JUPSOL',
  'JLP',
  // Polygon migration / LST
  'WMATIC',
  'MATICX',
  'WPOL',
  'MATIC',
  // HyperCore Earn
  'UBTC',
] as const;

const REVIEWED_CHAIN_IDS = new Set<number>(REVIEWED_CHAINLINK_CHAIN_IDS);
const REVIEWED_SYMBOLS = new Set<string>(REVIEWED_CHAINLINK_BASE_SYMBOLS);

export interface ReviewedChainlinkFeed {
  chainId: number;
  /** Canonical catalog base symbol (e.g. `tBTC`, `CBBTC`, `XAU`). */
  symbol: string;
  quote: string;
  proxyAddress: `0x${string}`;
  decimals: number;
  category: CatalogFeed['category'] | 'reference-rate';
  heartbeat: number | null;
  /** `price` = USD price projection; `exchange-rate` = non-USD `${base}/${quote}` reference rate. */
  quoteType?: 'price' | 'exchange-rate';
  /** Exact on-chain `description()` pinned for reviewed rate feeds. */
  expectedDescription?: string;
  /** Chainlink RDD attribute type for reviewed rate feeds. */
  attributeType?: string;
}

/**
 * Resolve the exact reviewed Chainlink USD feeds from the committed catalog.
 * Deterministic, offline, and bounded to the reviewed symbol/chain set.
 */
export function resolveReviewedChainlinkFeeds(): readonly ReviewedChainlinkFeed[] {
  const feeds: ReviewedChainlinkFeed[] = [];
  for (const candidate of getAllCatalogFeeds()) {
    if (!REVIEWED_CHAIN_IDS.has(candidate.chainId)) continue;
    if (!REVIEWED_SYMBOLS.has(candidate.symbol)) continue;
    if (candidate.entry.quote.toUpperCase() !== 'USD') continue;
    feeds.push({
      chainId: candidate.chainId,
      symbol: candidate.symbol,
      quote: candidate.entry.quote,
      proxyAddress: candidate.entry.proxyAddress as `0x${string}`,
      decimals: candidate.entry.decimals,
      category: candidate.entry.category,
      heartbeat: candidate.entry.heartbeat ?? null,
      quoteType: 'price',
    });
  }
  return feeds.sort(
    (left, right) =>
      left.chainId - right.chainId ||
      left.symbol.localeCompare(right.symbol) ||
      left.proxyAddress.localeCompare(right.proxyAddress)
  );
}

/**
 * Complete reviewed Chainlink feed set: the committed USD price allowlist plus
 * the pinned non-USD exchange-rate allowlist for wrapped/LST assets. Each row
 * keeps its own quote type so a reference rate can never be projected as USD.
 */
export function resolveReviewedChainlinkFeedSet(): readonly ReviewedChainlinkFeed[] {
  return [...resolveReviewedChainlinkFeeds(), ...resolveReviewedChainlinkRateFeeds()].sort(
    (left, right) =>
      left.chainId - right.chainId ||
      left.symbol.localeCompare(right.symbol) ||
      left.quote.localeCompare(right.quote) ||
      left.proxyAddress.localeCompare(right.proxyAddress)
  );
}
