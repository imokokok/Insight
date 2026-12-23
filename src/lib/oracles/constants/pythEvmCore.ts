/**
 * Pyth Core (pull oracle) feeds on EVM mainnets reviewed as cross-provider
 * validation sources for reserve-plan assets.
 *
 * Every entry pins the exact 32-byte Pyth Core price-feed ID, read through
 * `getPriceUnsafe(bytes32)` on the chain's Pyth contract. Feed IDs were
 * resolved from Pyth's public price-feed directory and each feed was verified
 * fresh on-chain on the listed chain before inclusion (2026-12-23). No ticker
 * is ever inferred into a Pyth read: an alias only resolves through the pinned
 * `(chainId, feedId)` entries below.
 */
export type PythEvmCoreChainId = 1 | 10 | 42161;

export interface PythEvmCoreChainConfig {
  chainId: PythEvmCoreChainId;
  /** Registry network id, matching `pyth:<networkId>:<feedId>` active-market keys. */
  networkId: `ethereum:1` | `optimism:10` | `arbitrum:42161`;
  /** Pyth Core contract deployed on the chain. */
  coreAddress: `0x${string}`;
  /** Public JSON-RPC endpoint used by the forward-only registry collector. */
  rpcUrl: string;
  /** Evidence artifact label for the collector's RPC capture bundle. */
  rpcLabel: string;
}

export const PYTH_EVM_CORE_CHAINS: Record<PythEvmCoreChainId, PythEvmCoreChainConfig> = {
  1: {
    chainId: 1,
    networkId: 'ethereum:1',
    coreAddress: '0x4305FB66699C3B2702D4d05CF36551390A4c69C6',
    rpcUrl: 'https://ethereum-rpc.publicnode.com',
    rpcLabel: 'ethereum-mainnet-rpc',
  },
  10: {
    chainId: 10,
    networkId: 'optimism:10',
    coreAddress: '0xff1a0f4744e8582DF1aE09D5611b887B6a12925C',
    rpcUrl: 'https://mainnet.optimism.io',
    rpcLabel: 'optimism-mainnet-rpc',
  },
  42161: {
    chainId: 42161,
    networkId: 'arbitrum:42161',
    coreAddress: '0xff1a0f4744e8582DF1aE09D5611b887B6a12925C',
    rpcUrl: 'https://arb1.arbitrum.io/rpc',
    rpcLabel: 'arbitrum-mainnet-rpc',
  },
};

export type PythEvmCoreAlias =
  | 'AERO/USD'
  | 'BEHYPE/HYPE.RR'
  | 'GHO/USD'
  | 'HYPE/USD'
  | 'PYUSD/USD'
  | 'USDE/USD'
  | 'USDG/USD'
  | 'USDS/USD';

export interface PythEvmCoreFeed {
  alias: PythEvmCoreAlias;
  chainId: PythEvmCoreChainId;
  /** Pyth's global feed ID, pinned from the public price-feed directory. */
  feedId: `0x${string}`;
  /** Pyth Core max allowed staleness target (seconds); the reader gates at 2x. */
  timeDifferenceSeconds: 3600;
  priceDeviationPercent: 0.2 | 2;
  quoteType: 'price' | 'reference-rate';
}

export const PYTH_EVM_CORE_REVIEWED_FEEDS: readonly PythEvmCoreFeed[] = [
  {
    alias: 'GHO/USD',
    chainId: 1,
    feedId: '0x2a0e948f637a8c251d9f06055e72eb4b3880dd57848bbdb02993c8165d7df4ee',
    timeDifferenceSeconds: 3600,
    priceDeviationPercent: 0.2,
    quoteType: 'price',
  },
  {
    alias: 'PYUSD/USD',
    chainId: 1,
    feedId: '0xc1da1b73d7f01e7ddd54b3766cf7fcd644395ad14f70aa706ec5384c59e76692',
    timeDifferenceSeconds: 3600,
    priceDeviationPercent: 0.2,
    quoteType: 'price',
  },
  {
    alias: 'USDE/USD',
    chainId: 1,
    feedId: '0x6ec879b1e9963de5ee97e9c8710b742d6228252a5e2ca12d4ae81d7fe5ee8c5d',
    timeDifferenceSeconds: 3600,
    priceDeviationPercent: 0.2,
    quoteType: 'price',
  },
  {
    alias: 'USDG/USD',
    chainId: 1,
    feedId: '0xdaa58c6a3ce7d4b9c46c32a6e646012c17c4a2b24c08dd8c5e476118b855a7da',
    timeDifferenceSeconds: 3600,
    priceDeviationPercent: 0.2,
    quoteType: 'price',
  },
  {
    alias: 'USDS/USD',
    chainId: 1,
    feedId: '0x77f0971af11cc8bac224917275c1bf55f2319ed5c654a1ca955c82fa2d297ea1',
    timeDifferenceSeconds: 3600,
    priceDeviationPercent: 0.2,
    quoteType: 'price',
  },
  {
    alias: 'AERO/USD',
    chainId: 10,
    feedId: '0x9db37f4d5654aad3e37e2e14ffd8d53265fb3026d1d8f91146539eebaa2ef45f',
    timeDifferenceSeconds: 3600,
    priceDeviationPercent: 0.2,
    quoteType: 'price',
  },
  {
    alias: 'BEHYPE/HYPE.RR',
    chainId: 10,
    feedId: '0x0f150eddafc98344c37f6ebe90fe303c12136436baf242f3c5ab412dbf91312c',
    timeDifferenceSeconds: 3600,
    priceDeviationPercent: 2,
    quoteType: 'reference-rate',
  },
  {
    alias: 'HYPE/USD',
    chainId: 10,
    feedId: '0x4279e31cc369bbcc2faf022b382b080e32a8e689ff20fbc530d2a603eb6cd98b',
    timeDifferenceSeconds: 3600,
    priceDeviationPercent: 0.2,
    quoteType: 'price',
  },
  {
    alias: 'HYPE/USD',
    chainId: 42161,
    feedId: '0x4279e31cc369bbcc2faf022b382b080e32a8e689ff20fbc530d2a603eb6cd98b',
    timeDifferenceSeconds: 3600,
    priceDeviationPercent: 0.2,
    quoteType: 'price',
  },
] as const;

/** Resolve an exact reviewed EVM Core feed for a symbol and chain id. */
export function resolvePythEvmCoreFeed(symbol: string, chainId: number): PythEvmCoreFeed | null {
  const normalized = symbol.trim().toUpperCase();
  if (!normalized) return null;
  return (
    PYTH_EVM_CORE_REVIEWED_FEEDS.find(
      (feed) =>
        feed.chainId === chainId &&
        (feed.alias === normalized || feed.alias === `${normalized}/USD`)
    ) ?? null
  );
}

/** All reviewed EVM Core feeds for a symbol, ordered by chain id. */
export function resolvePythEvmCoreFeedsForSymbol(symbol: string): PythEvmCoreFeed[] {
  const normalized = symbol.trim().toUpperCase();
  if (!normalized) return [];
  return PYTH_EVM_CORE_REVIEWED_FEEDS.filter(
    (feed) => feed.alias === normalized || feed.alias === `${normalized}/USD`
  ).sort((left, right) => left.chainId - right.chainId);
}
