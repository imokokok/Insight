/**
 * Solana DEX-derived market-reference identities.
 *
 * Only the existing USDC and USDT market-reference sources are selected.
 * The broader CAIP-19 identity registry also serves other callers and does not
 * authorize market-reference collection for every registered token.
 */
import { SOLANA_SPL_TOKEN_ADDRESSES } from '@/lib/attestations/caip19';

export const SOLANA_DEX_PRICE_MINTS: Readonly<Record<string, string>> = Object.freeze({
  USDC: SOLANA_SPL_TOKEN_ADDRESSES.USDC![0]!,
  USDT: SOLANA_SPL_TOKEN_ADDRESSES.USDT![0]!,
});

/** Select only mints requested for this collection pass. */
export function selectedSolanaMarketReferenceMints(symbols: readonly string[]): string[] {
  return symbols.flatMap((symbol) => {
    const mint = SOLANA_DEX_PRICE_MINTS[symbol];
    return mint ? [mint] : [];
  });
}

export function isSolanaDexPricedSymbol(symbol: string): boolean {
  return Boolean(SOLANA_DEX_PRICE_MINTS[symbol]);
}
