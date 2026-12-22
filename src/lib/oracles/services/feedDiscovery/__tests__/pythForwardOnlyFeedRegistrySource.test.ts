import {
  PYTH_HYPEREVM_SPONSORED_FEEDS,
  PYTH_HYPEREVM_CHAIN_ID,
} from '@/lib/oracles/constants/pythHyperEvm';
import { PYTH_SOLANA_SPONSORED_FEEDS } from '@/lib/oracles/constants/pythSolana';

import { resolveReviewedPythActiveMarketFeedKeys } from '../pythForwardOnlyFeedRegistrySource';

describe('resolveReviewedPythActiveMarketFeedKeys', () => {
  it('derives exact canonical feed keys for the reviewed Pyth alias set only', () => {
    const keys = resolveReviewedPythActiveMarketFeedKeys();
    const unique = new Set(keys);
    expect(unique.size).toBe(keys.length);
    expect(keys).toHaveLength(16);
    for (const key of keys) {
      expect(key).toMatch(/^pyth:(solana:mainnet-beta|hyperevm:999):(0x)?[a-f0-9]{64}$/);
    }
  });

  it('matches every documented Solana and HyperEVM sponsored feed without inferring tickers', () => {
    const keys = new Set(resolveReviewedPythActiveMarketFeedKeys());
    const solanaAliases = new Set([
      'SOL/USD',
      'MSOL/USD',
      'USDC/USD',
      'USDT/USD',
      'JLP/USD',
      'JUPSOL/SOL.RR',
      'LBTC/USD',
      'JITOSOL/USD',
      'JITOSOL/SOL.RR',
      'MSOL/SOL.RR',
      'EURC/USD',
      'XAU/USD',
    ]);
    const hyperEvmIds = [
      '983b7cabc6fab548e15a5b05500da9b99c1682107b3e2ff289344116c10ac02c',
      '2837a61ae8165c018b0e406ac32b1527270e57b81f0069260afbef71b9cf8ffe',
      'cfc1303ea9f083b1b4f99e1369fb9d2611f3230d5ea33a6abf2f86071c089fdc',
      '4279e31cc369bbcc2faf022b382b080e32a8e689ff20fbc530d2a603eb6cd98b',
    ];

    for (const feed of PYTH_SOLANA_SPONSORED_FEEDS) {
      const expected = `pyth:solana:mainnet-beta:${feed.id.toLowerCase()}`;
      expect(keys.has(expected)).toBe(solanaAliases.has(feed.alias.toUpperCase()));
    }
    const hyperKeys = [...keys].filter((key) =>
      key.startsWith(`pyth:hyperevm:${PYTH_HYPEREVM_CHAIN_ID}:`)
    );
    expect(PYTH_HYPEREVM_SPONSORED_FEEDS).toHaveLength(hyperEvmIds.length);
    expect(new Set(hyperKeys.map((key) => key.split(':').at(-1)))).toEqual(new Set(hyperEvmIds));
  });
});
