import { CHAINLINK_RPC_CONFIG } from '@/lib/oracles/services/chainlinkDataSources/rpcConfig';

import type { UniswapV3MarketProfile } from './uniswapV3Market';

/** HyperEVM mainnet's chain id. */
export const HYPEREVM_CHAIN_ID = 999;
export const HYPERSWAP_V3_FACTORY = '0xB1c0fa0B789320044A6F623cFe5eBda9562602E3' as const;
export const HYPERSWAP_V3_QUOTER_V2 = '0x03A918028f22D9E1473B7959C927AD7425A45C7C' as const;
export const HYPEREVM_WHYPE = '0x5555555555555555555555555555555555555555' as const;
export const HYPEREVM_USDC = '0xb88339cb7199b77e23db6e890353e22632ba630f' as const;

/** HyperSwap V3 WHYPE/USDC 0.05% pool, pinned to runtime identities. */
export const HYPERSWAP_V3_WHYPE_USDC_500 = {
  pool: '0x264A1f3B9EB574a3E7BE869Ac415DC5430dCf571' as const,
  feeTier: 500,
  twapWindowSeconds: 900,
  // Read from the official HyperEVM RPC at block 0x324943b on 2026-12-01;
  // the quote reader
  // compares these pins with the runtime bytecode at each request's block.
  poolCodeHash: '0xd6ac55997e0372d2f6192f034b58d64b4a177c27d4d7f65b76d65c9482a42370' as const,
  factoryCodeHash: '0xd668a05940a3aa339b641289658f88c6ef124b1cfcdfb4e1e129199a99e3ef08' as const,
  quoterCodeHash: '0x8e057a51d14a83e3c529f3cd2769726f049de16be42694c04270154ff0b5dde9' as const,
} as const;

function hyperEvmRpcEndpoints(): string[] {
  const configured = CHAINLINK_RPC_CONFIG[HYPEREVM_CHAIN_ID]?.endpoints ?? [];
  return [
    ...new Set(
      configured.filter((endpoint) => {
        try {
          return new URL(endpoint).protocol === 'https:';
        } catch {
          return false;
        }
      })
    ),
  ];
}

/** Reviewed, single-pool quote profile; it is not a price-consensus source. */
export function hyperSwapV3WhypeUsdcProfile(): UniswapV3MarketProfile {
  return {
    id: 'hyperevm-hyperswap-v3-whype-usdc-500',
    chainId: HYPEREVM_CHAIN_ID,
    venue: 'hyperswap-v3',
    market: 'WHYPE/USDC',
    factory: HYPERSWAP_V3_FACTORY,
    quoterV2: HYPERSWAP_V3_QUOTER_V2,
    pool: HYPERSWAP_V3_WHYPE_USDC_500.pool,
    codeIdentity: {
      factory: HYPERSWAP_V3_WHYPE_USDC_500.factoryCodeHash,
      quoterV2: HYPERSWAP_V3_WHYPE_USDC_500.quoterCodeHash,
      pool: HYPERSWAP_V3_WHYPE_USDC_500.poolCodeHash,
    },
    token0: { address: HYPEREVM_WHYPE, symbol: 'WHYPE', decimals: 18 },
    token1: { address: HYPEREVM_USDC, symbol: 'USDC', decimals: 6 },
    feeTier: HYPERSWAP_V3_WHYPE_USDC_500.feeTier,
    twapWindowSeconds: HYPERSWAP_V3_WHYPE_USDC_500.twapWindowSeconds,
    quoteAmountsToken0: [1, 10, 100],
    rpcEndpoints: hyperEvmRpcEndpoints(),
    maxSourceAgeSeconds: 60,
    cacheTtlMs: 10_000,
  };
}
