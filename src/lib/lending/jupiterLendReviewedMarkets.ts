/** Reviewed Jupiter Lend markets admitted to the Telegram read-only assessment path. */

export const JUPITER_LEND_EARN_ENDPOINT = 'https://api.jup.ag/lend/v1/earn/tokens' as const;
export const JUPITER_LEND_BORROW_ENDPOINT = 'https://api.jup.ag/lend/v1/borrow/vaults' as const;
export const JUPITER_LEND_CLUSTER = 'mainnet-beta' as const;

export type JupiterLendEarnMarket = {
  marketId: number;
  assetMint: string;
  shareMint: string;
  symbol: string;
};

export type JupiterLendBorrowMarket = {
  market: 'main';
  vaultId: number;
  collateralMint: string;
  collateralSymbol: string;
  debtMint: string;
  debtSymbol: string;
};

const WSOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const JUPSOL = 'jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v';

/** Identity-bound Earn reserves checked against the 2026-12-20 catalog. */
export const JUPITER_LEND_EARN_MARKETS: Readonly<Record<string, JupiterLendEarnMarket>> = {
  [USDC]: {
    marketId: 2,
    assetMint: USDC,
    shareMint: '9BEcn9aPEmhSPbPQeFGjidRiEKki46fVQDyPpSQXPA2D',
    symbol: 'USDC',
  },
  [WSOL]: {
    marketId: 3,
    assetMint: WSOL,
    shareMint: '2uQsyo1fXXQkDtcpXnLofWy88PxcvnfH2L8FPSE62FVU',
    symbol: 'WSOL',
  },
  [USDT]: {
    marketId: 4,
    assetMint: USDT,
    shareMint: 'Cmn4v2wipYV41dkakDvCgFJpxhtaaKt11NyWV8pjSE8A',
    symbol: 'USDT',
  },
};

/** Identity-bound Borrow vaults checked against the 2026-12-20 main catalog. */
export const JUPITER_LEND_BORROW_MARKETS: Readonly<Record<string, JupiterLendBorrowMarket>> = {
  '1': {
    market: 'main',
    vaultId: 1,
    collateralMint: WSOL,
    collateralSymbol: 'WSOL',
    debtMint: USDC,
    debtSymbol: 'USDC',
  },
  '4': {
    market: 'main',
    vaultId: 4,
    collateralMint: JUPSOL,
    collateralSymbol: 'JUPSOL',
    debtMint: WSOL,
    debtSymbol: 'WSOL',
  },
};

export function jupiterLendEarnMarket(assetMint: string): JupiterLendEarnMarket | null {
  return JUPITER_LEND_EARN_MARKETS[assetMint] ?? null;
}

export function jupiterLendBorrowMarket(vaultId: string): JupiterLendBorrowMarket | null {
  return JUPITER_LEND_BORROW_MARKETS[vaultId] ?? null;
}
