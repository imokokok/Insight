/**
 * Reviewed feed catalog derived strictly from the reviewed Feed document
 * (`docs/feed-catalog.md`, sourced from `Insight-feed-reserve-plan.md`).
 *
 * This is the exact, finite allowlist for forward-only D1 registry publication.
 * USD rows are resolved from the committed versioned catalog by exact
 * (chainId, USD base symbol). Custom rate proxies are explicitly pinned below.
 * No ticker is ever inferred into an address, and
 * out-of-plan tickers (e.g. ADA, AVAX, BCH, COMP, CRV, MKR, SNX) are excluded.
 * Pyth keys remain pinned in `pythForwardOnlyFeedRegistrySource.ts`.
 */

import { getAllCatalogFeeds, type CatalogFeed } from './chainlinkCatalogLoader';
import { resolveReviewedChainlinkRateFeeds as resolveDirectoryRateFeeds } from './reviewedChainlinkRateFeedCatalog';

/**
 * EVM chains with reviewed Chainlink AggregatorV3 deployments for the reserve
 * plan's asset set. The first six are the reserve plan's EVM lending/venue
 * chains; Optimism and Avalanche add exact independent cross-chain references
 * for the same reviewed USD assets (no new out-of-plan tickers).
 */
export const REVIEWED_CHAINLINK_CHAIN_IDS = [
  1, 10, 56, 137, 8453, 42161, 43114, 999, 4663,
] as const;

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

/**
 * Exact standard proxies verified against the official provider directories and
 * on-chain descriptions on 2026-12-24. These are rates in the named quote unit.
 */
const REVIEWED_CHAINLINK_RATE_FEEDS: readonly ReviewedChainlinkFeed[] = [
  // Lido lists these exact multichain wstETH/stETH rate proxies.
  {
    chainId: 8453,
    symbol: 'WSTETH',
    quote: 'STETH',
    proxyAddress: '0xB88BAc61a4Ca37C43a3725912B1f472c9A5bc061',
    decimals: 18,
    category: 'crypto',
    heartbeat: null,
    expectedDescription: 'wstETH-stETH Exchange Rate',
    quoteType: 'exchange-rate',
  },
  {
    chainId: 42161,
    symbol: 'WSTETH',
    quote: 'STETH',
    proxyAddress: '0xB1552C5e96B312d0bF8b554186F846C40614a540',
    decimals: 18,
    category: 'crypto',
    heartbeat: null,
    expectedDescription: 'wstETH-stETH Exchange Rate',
    quoteType: 'exchange-rate',
  },
  {
    chainId: 10,
    symbol: 'WSTETH',
    quote: 'STETH',
    proxyAddress: '0xe59EBa0D492cA53C6f46015EEa00517F2707dc77',
    decimals: 18,
    category: 'crypto',
    heartbeat: null,
    expectedDescription: 'wstETH-stETH Exchange Rate',
    quoteType: 'exchange-rate',
  },
  {
    chainId: 56,
    symbol: 'WSTETH',
    quote: 'STETH',
    proxyAddress: '0x4c75d01cfa4D998770b399246400a6dc40FB9645',
    decimals: 18,
    category: 'crypto',
    heartbeat: null,
    expectedDescription: 'wstETH / stETH Exchange Rate',
    quoteType: 'exchange-rate',
  },
  {
    chainId: 42161,
    symbol: 'EZETH',
    quote: 'ETH',
    proxyAddress: '0x989a480b6054389075CBCdC385C18CfB6FC08186',
    decimals: 18,
    category: 'crypto',
    heartbeat: 86_400,
    expectedDescription: 'ezETH / ETH Exchange Rate',
    quoteType: 'exchange-rate',
  },
  {
    chainId: 8453,
    symbol: 'RSETH',
    quote: 'ETH',
    proxyAddress: '0x99DAf760d2CFB770cc17e883dF45454FE421616b',
    decimals: 18,
    category: 'crypto',
    heartbeat: null,
    expectedDescription: 'rsETH / ETH Exchange Rate',
    quoteType: 'exchange-rate',
  },
  {
    chainId: 1,
    symbol: 'SOLVBTC',
    quote: 'BTC',
    proxyAddress: '0x936B31C428C29713343E05D631e69304f5cF5f49',
    decimals: 8,
    category: 'crypto',
    heartbeat: null,
    quoteType: 'exchange-rate',
  },
  {
    chainId: 56,
    symbol: 'SOLVBTC',
    quote: 'BTC',
    proxyAddress: '0xf93b9B23c46331704EC550c24CB4110975057863',
    decimals: 8,
    category: 'crypto',
    heartbeat: null,
    quoteType: 'exchange-rate',
  },
  {
    chainId: 999,
    symbol: 'WSTHYPE',
    quote: 'STHYPE',
    proxyAddress: '0x693B36686C9296b45789b74De588B7fdF4d3257c',
    decimals: 18,
    category: 'crypto',
    heartbeat: 86_400,
    expectedDescription: 'WSTHYPE / STHYPE Exchange Rate',
    quoteType: 'exchange-rate',
  },
  {
    chainId: 999,
    symbol: 'BEHYPE',
    quote: 'HYPE',
    proxyAddress: '0xcAED794504b747629BE4E96463D61DF7B62D52be',
    decimals: 18,
    category: 'crypto',
    heartbeat: 86_400,
    expectedDescription: 'BEHYPE / HYPE Exchange Rate',
    quoteType: 'exchange-rate',
  },
];

// Calculated feeds have provider-specific descriptions and represent protocol
// valuations. Match exact deployments before accepting these descriptions.
const REVIEWED_CALCULATED_FEEDS: Readonly<Record<string, string>> = {
  '1:0x164b276057258d81941e97b0a900d4c7b358bce0': 'wstETH / USD Calculated',
  '137:0x5d37e4b374e6907de8fc7fb33ee3b0af403c7403': 'Calculated MaticX / USD',
};

// Additional exact Chainlink pair deployments from the per-network directory.
// Market pairs are kept distinct from protocol redemption rates.
const REVIEWED_CHAINLINK_PAIR_FEEDS = [
  [
    1,
    'RSETH',
    'ETH',
    '0x9d2F2f96B24C444ee32E57c04F7d944bcb8c8549',
    18,
    'rsETH / ETH Exchange Rate',
    'protocol-exchange-rate',
  ],
  [
    1,
    'EZETH',
    'ETH',
    '0x636A000262F6aA9e1F094ABF0aD8f645C44f641C',
    18,
    'ezETH / ETH',
    'market-pair',
  ],
  [
    1,
    'WEETH',
    'ETH',
    '0x5c9C449BbC9a6075A2c061dF312a35fd1E05fF22',
    18,
    'weETH / ETH',
    'market-pair',
  ],
  [
    1,
    'CBETH',
    'ETH',
    '0xF017fcB346A1885194689bA23Eff2fE6fA5C483b',
    18,
    'CBETH / ETH',
    'market-pair',
  ],
  [
    1,
    'STETH',
    'ETH',
    '0x86392dC19c0b719886221c78AB11eb8Cf5c52812',
    18,
    'STETH / ETH',
    'market-pair',
  ],
  [1, 'LBTC', 'BTC', '0x5c29868C58b6e15e2b962943278969Ab6a7D3212', 8, 'LBTC / BTC', 'market-pair'],
  [1, 'RETH', 'ETH', '0x536218f9E9Eb48863970252233c8F271f554C2d0', 18, 'RETH / ETH', 'market-pair'],
  [
    10,
    'CBETH',
    'ETH',
    '0x138b809B8472fF09Cd3E075E6EcbB2e42D41d870',
    18,
    'CBETH / ETH',
    'market-pair',
  ],
  [
    10,
    'RETH',
    'ETH',
    '0x22F3727be377781d1579B7C9222382b21c9d1a8f',
    18,
    'rETH-ETH Exchange Rate',
    'protocol-exchange-rate',
  ],
  [
    10,
    'WEETH',
    'ETH',
    '0xb4479d436DDa5c1A79bD88D282725615202406E3',
    18,
    'weETH / ETH',
    'market-pair',
  ],
  [56, 'LBTC', 'BTC', '0x41A292Dced910690b86b99A6cbC2e181dc56De57', 8, 'LBTC / BTC', 'market-pair'],
  [
    56,
    'EZETH',
    'ETH',
    '0x06F34EdD61Be3b2Ff3F630B500dF81eeA8312350',
    18,
    'ezETH / ETH Exchange Rate',
    'protocol-exchange-rate',
  ],
  [
    137,
    'MATICX',
    'POL',
    '0x864377d3620da9d42451f98674593e067a997308',
    18,
    'MaticX / POL Exchange Rate',
    'protocol-exchange-rate',
  ],
  [
    137,
    'CBETH',
    'ETH',
    '0x0a6a03CdF7d0b48d4e4BA8e362A4FfC3aAC4f3c0',
    18,
    'CBETH / ETH',
    'market-pair',
  ],
  [
    8453,
    'RETH',
    'ETH',
    '0x1E6A29666288a310326B37d823Fe4Ea3937424D2',
    18,
    'rETH / ETH Exchange Rate',
    'protocol-exchange-rate',
  ],
  [
    8453,
    'EZETH',
    'ETH',
    '0xC4300B7CF0646F0Fe4C5B2ACFCCC4dCA1346f5d8',
    18,
    'ezETH / ETH Exchange Rate',
    'protocol-exchange-rate',
  ],
  [
    8453,
    'CBETH',
    'ETH',
    '0x868a501e68F3D1E89CfC0D22F6b22E8dabce5F04',
    18,
    'cbETH-ETH Exchange Rate',
    'protocol-exchange-rate',
  ],
  [
    8453,
    'WEETH',
    'ETH',
    '0xFC1415403EbB0c693f9a7844b92aD2Ff24775C65',
    18,
    'weETH / ETH',
    'market-pair',
  ],
  [
    8453,
    'LBTC',
    'BTC',
    '0x1E6c22AAA11F507af12034A5Dc4126A6A25DC8d2',
    8,
    'LBTC / BTC',
    'market-pair',
  ],
  [
    42161,
    'RETH',
    'ETH',
    '0xF3272CAfe65b190e76caAF483db13424a3e23dD2',
    18,
    'rETH-ETH Exchange Rate',
    'protocol-exchange-rate',
  ],
  [
    42161,
    'CBETH',
    'ETH',
    '0x0518673439245BB95A58688Bc31cd513F3D5bDd6',
    18,
    'cbETH-ETH Exchange Rate',
    'protocol-exchange-rate',
  ],
  [
    42161,
    'WEETH',
    'ETH',
    '0xE141425bc1594b8039De6390db1cDaf4397EA22b',
    18,
    'weETH / ETH',
    'market-pair',
  ],
  [
    42161,
    'RSETH',
    'ETH',
    '0x3A917e6B5732dFCc4A45257e3930979fAE6a3737',
    18,
    'rsETH / ETH Exchange Rate',
    'protocol-exchange-rate',
  ],
  [
    42161,
    'LBTC',
    'BTC',
    '0x9fa74925F21ad6C86d8f402EF490cFbA2Fa5e9bE',
    8,
    'LBTC / BTC',
    'market-pair',
  ],
  [
    42161,
    'TBTC',
    'BTC',
    '0xe4c31C5B118d8aA92433eD1c7EC70afb430cd730',
    8,
    'TBTC / BTC',
    'market-pair',
  ],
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
  /** Optional stricter freshness limit for a reviewed deployment. */
  maxAgeSeconds?: number;
  /** Exact on-chain description for custom feeds. */
  expectedDescription?: string;
  quoteType?: 'price' | 'exchange-rate';
  /** Chainlink RDD attribute type for reviewed rate feeds. */
  attributeType?: string;
  rateMethod?: 'market-pair' | 'protocol-exchange-rate';
  /** Provider-computed price from a protocol rate and an underlying price. */
  priceMethod?: 'calculated';
}

/**
 * Resolve reviewed USD feeds and the explicitly pinned exchange-rate proxies.
 * Deterministic, offline, and bounded to the reviewed symbol/chain set.
 */
export function resolveReviewedChainlinkFeeds(): readonly ReviewedChainlinkFeed[] {
  const feeds: ReviewedChainlinkFeed[] = [];
  for (const candidate of getAllCatalogFeeds()) {
    if (!REVIEWED_CHAIN_IDS.has(candidate.chainId)) continue;
    if (!REVIEWED_SYMBOLS.has(candidate.symbol)) continue;
    if (candidate.entry.quote.toUpperCase() !== 'USD') continue;
    const calculatedDescription =
      REVIEWED_CALCULATED_FEEDS[
        `${candidate.chainId}:${candidate.entry.proxyAddress.toLowerCase()}`
      ];
    feeds.push({
      quoteType: 'price',
      chainId: candidate.chainId,
      symbol: candidate.symbol,
      quote: candidate.entry.quote,
      proxyAddress: candidate.entry.proxyAddress as `0x${string}`,
      decimals: candidate.entry.decimals,
      category: candidate.entry.category,
      heartbeat: candidate.entry.heartbeat ?? null,
      ...(calculatedDescription
        ? { expectedDescription: calculatedDescription, priceMethod: 'calculated' as const }
        : {}),
    });
  }
  // Robinhood Chain's USDG feed is listed in Chainlink's deployment directory
  // and is already pinned by the reviewed WETH/USDG route. The committed
  // multi-chain catalog does not yet contain this deployment.
  feeds.push({
    chainId: 4663,
    symbol: 'USDG',
    quote: 'USD',
    proxyAddress: '0x61B7e5650328764B076A108EFF5fa7282a1B9aD2',
    decimals: 8,
    category: 'stablecoin',
    heartbeat: 86_400,
    maxAgeSeconds: 86_400,
    quoteType: 'price',
  });
  return feeds.sort(
    (left, right) =>
      left.chainId - right.chainId ||
      left.symbol.localeCompare(right.symbol) ||
      left.proxyAddress.localeCompare(right.proxyAddress)
  );
}

// Merge the directory and separately reviewed exact deployments by on-chain identity.
export function resolveReviewedChainlinkRateFeeds(): readonly ReviewedChainlinkFeed[] {
  const feeds: ReviewedChainlinkFeed[] = [...resolveDirectoryRateFeeds()];
  feeds.push(
    ...REVIEWED_CHAINLINK_RATE_FEEDS.map((feed) => ({
      ...feed,
      category: 'reference-rate' as const,
      quoteType: 'exchange-rate' as const,
    }))
  );
  for (const [
    chainId,
    symbol,
    quote,
    proxyAddress,
    decimals,
    expectedDescription,
    rateMethod,
  ] of REVIEWED_CHAINLINK_PAIR_FEEDS) {
    feeds.push({
      chainId,
      symbol,
      quote,
      proxyAddress,
      decimals,
      expectedDescription,
      rateMethod,
      category: 'reference-rate',
      heartbeat: 86_400,
      quoteType: 'exchange-rate',
    });
  }
  const unique = new Map<string, ReviewedChainlinkFeed>();
  for (const feed of feeds) {
    const key = `${feed.chainId}:${feed.proxyAddress.toLowerCase()}`;
    unique.set(key, { ...unique.get(key), ...feed });
  }
  return [...unique.values()].sort(
    (a, b) =>
      a.chainId - b.chainId ||
      a.symbol.localeCompare(b.symbol) ||
      a.quote.localeCompare(b.quote) ||
      a.proxyAddress.localeCompare(b.proxyAddress)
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
