import { ALCHEMY_RPC } from '@/lib/config/serverEnv';

export interface ChainlinkRPCConfig {
  endpoints: string[];
  chainId: number;
  name: string;
}

// Build RPC endpoint list, prioritizing Alchemy, then using reliable public nodes
function buildEndpoints(
  alchemyUrl: string,
  publicEndpoints: string[],
  preferAlchemy: boolean = true
): string[] {
  const hasAlchemy = alchemyUrl && alchemyUrl.length > 0;

  if (preferAlchemy && hasAlchemy) {
    // Alchemy priority mode: Alchemy first, then public nodes
    return [alchemyUrl, ...publicEndpoints];
  } else if (hasAlchemy) {
    // Public node priority mode (fallback)
    return [...publicEndpoints, alchemyUrl];
  } else {
    // No Alchemy available, using only public nodes
    return publicEndpoints;
  }
}

export const CHAINLINK_RPC_CONFIG: Record<number, ChainlinkRPCConfig> = {
  1: {
    endpoints: buildEndpoints(ALCHEMY_RPC.ethereum, [
      'https://ethereum.publicnode.com',
      'https://rpc.ankr.com/eth',
      'https://eth.drpc.org',
      'https://rpc.mevblocker.io',
    ]),
    chainId: 1,
    name: 'Ethereum Mainnet',
  },
  42161: {
    endpoints: buildEndpoints(ALCHEMY_RPC.arbitrum, [
      'https://arb1.arbitrum.io/rpc',
      'https://arbitrum.publicnode.com',
    ]),
    chainId: 42161,
    name: 'Arbitrum One',
  },
  137: {
    endpoints: buildEndpoints(ALCHEMY_RPC.polygon, [
      'https://polygon.publicnode.com',
      'https://polygon-rpc.com',
    ]),
    chainId: 137,
    name: 'Polygon',
  },
  8453: {
    endpoints: buildEndpoints(ALCHEMY_RPC.base, [
      'https://mainnet.base.org',
      'https://base.publicnode.com',
      'https://base.drpc.org',
    ]),
    chainId: 8453,
    name: 'Base',
  },
  43114: {
    endpoints: buildEndpoints(ALCHEMY_RPC.avalanche, [
      'https://api.avax.network/ext/bc/C/rpc',
      'https://avalanche.publicnode.com',
      'https://rpc.ankr.com/avalanche',
    ]),
    chainId: 43114,
    name: 'Avalanche C-Chain',
  },
  56: {
    endpoints: buildEndpoints(ALCHEMY_RPC.bnb, [
      'https://bsc-dataseed.binance.org',
      'https://bsc.publicnode.com',
      'https://rpc.ankr.com/bsc',
    ]),
    chainId: 56,
    name: 'BNB Chain',
  },
  10: {
    // Optimism: Alchemy may not be enabled, prefer official RPC
    endpoints: [
      'https://mainnet.optimism.io',
      'https://optimism.publicnode.com',
      ...(ALCHEMY_RPC.optimism ? [ALCHEMY_RPC.optimism] : []),
    ],
    chainId: 10,
    name: 'Optimism',
  },
  999: {
    // HyperEVM mainnet. The public endpoint is the only reviewed RPC and is
    // limited to 100 requests/minute/IP, so price reads must stay behind the
    // Chainlink price cache (30s), the cross-process metadata cache and the
    // in-flight read coalescing in chainlinkOnChainService.getPrice. Do not add
    // a per-request uncached probe here without a matching budget.
    //
    // Escape hatch: EXECUTION_RPC_999 (comma-separated, same convention as
    // execution/rpcEndpoints.ts) prepends dedicated provider endpoints ahead
    // of the reviewed public one. The reviewed endpoint stays last so a
    // misconfigured override fails over instead of silently replacing the
    // only known-good read path.
    endpoints: [
      ...(process.env.EXECUTION_RPC_999 ?? '')
        .split(',')
        .map((endpoint) => endpoint.trim())
        .filter((endpoint) => endpoint.length > 0),
      'https://rpc.hyperliquid.xyz/evm',
    ],
    chainId: 999,
    name: 'HyperEVM',
  },
  4663: {
    // Robinhood Chain mainnet (Arbitrum Orbit L2). The public endpoint is the
    // only reviewed RPC for the reviewed WETH/USDG quote route; keep reviewed
    // quote reads on the shared Uniswap V3 read path rather than adding
    // uncached per-request probes.
    //
    // Escape hatch: EXECUTION_RPC_4663 (comma-separated, same convention as
    // execution/rpcEndpoints.ts) prepends dedicated provider endpoints ahead
    // of the reviewed public one. The reviewed endpoint stays last so a
    // misconfigured override fails over instead of silently replacing the
    // only known-good read path.
    endpoints: [
      ...(process.env.EXECUTION_RPC_4663 ?? '')
        .split(',')
        .map((endpoint) => endpoint.trim())
        .filter((endpoint) => endpoint.length > 0),
      'https://rpc.mainnet.chain.robinhood.com',
    ],
    chainId: 4663,
    name: 'Robinhood Chain',
  },
};
