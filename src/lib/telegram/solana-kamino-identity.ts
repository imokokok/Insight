/**
 * Pinned Solana Kamino pilot identities.
 *
 * Kept dependency-free on purpose: `evidence-contract.ts` is imported by the
 * Telegram Worker's native `node --test` suite, which resolves only relative
 * and package specifiers (no `@/` tsconfig aliases). Importing the pilot module
 * here would pull `@/lib/execution/rpcEndpoints` into that runtime and break CI.
 */

export const SOLANA_KAMINO_PILOT_IDENTITY = {
  programId: 'KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD',
  scopeProgramId: 'HFn8GnPADiny6XqUoWE8uRPPxb29ikn4yTuPa9MF2fWJ',
  marketAddress: '7u3HeHxYDLhnCoErrtycNokbQYbWGzLs6JSDqGAv5PfF',
  // Candidate only: runtime reads must prove the owner, market, mint, and oracle links.
  reserveAddress: 'D6q6wuQSrifJKZYpR1M8R4YawnLDtDsMmWM1NbBmgJ59',
  usdcMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  tokenProgramId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  genesisHash: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
} as const;
