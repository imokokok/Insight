/**
 * Exact Chainlink OCR2 Transmissions accounts on Solana mainnet-beta for
 * reserve-plan USD assets. Addresses are pinned from the official Chainlink
 * Reference Data Directory and cross-checked against the legacy on-chain
 * reader's owner/discriminator gates on 2026-12-23; no account is inferred
 * from a ticker at publish time.
 */

import { CHAINLINK_SOLANA_STORE_PROGRAM_ID } from './chainlinkSolana';

export interface ReviewedChainlinkSolanaFeed {
  /** Canonical USD pair alias, matching the account's on-chain description. */
  alias: string;
  base: string;
  quote: 'USD';
  accountAddress: string;
  heartbeatSeconds: number;
  category: string;
}

export const REVIEWED_CHAINLINK_SOLANA_FEEDS: readonly ReviewedChainlinkSolanaFeed[] =
  Object.freeze([
    {
      alias: 'BTC/USD',
      base: 'BTC',
      quote: 'USD',
      accountAddress: 'Cv4T27XbjVoKUYwP72NQQanvZeA7W4YF9L4EnYT9kx5o',
      heartbeatSeconds: 180,
      category: 'crypto',
    },
    {
      alias: 'SOL/USD',
      base: 'SOL',
      quote: 'USD',
      accountAddress: 'CH31Xns5z3M1cTAbKW34jcxPPciazARpijcHj9rxtemt',
      heartbeatSeconds: 180,
      category: 'crypto',
    },
    {
      alias: 'EURC/USD',
      base: 'EURC',
      quote: 'USD',
      accountAddress: '6GAPXtBGkRY81eUPevQpyhmm6oyT7tdFnHHHLxvZ8SAT',
      heartbeatSeconds: 180,
      category: 'crypto',
    },
    {
      alias: 'JLP/USD',
      base: 'JLP',
      quote: 'USD',
      accountAddress: 'AyxByfn15hAEhR4G2jR89kqEXZwbaWX4sgyTpGCxSom8',
      heartbeatSeconds: 180,
      category: 'crypto',
    },
    {
      alias: 'WBTC/USD',
      base: 'WBTC',
      quote: 'USD',
      accountAddress: '6ZQGhGCYPySaET2ktqJ893KA8J5SmgYVUYCvR9aCdoMg',
      heartbeatSeconds: 180,
      category: 'crypto',
    },
  ]);

export const REVIEWED_CHAINLINK_SOLANA_OWNER = CHAINLINK_SOLANA_STORE_PROGRAM_ID;
