/** Explicitly closed candidates. These are not Telegram allowlist entries. */
export const CLOSED_PERP_CANDIDATES = {
  variational: {
    venue: 'Variational Omni',
    status: 'SOURCE_REPORTED' as const,
    decision: 'BLOCK' as const,
    allowEligible: false,
    reasons: [
      'RFQ/OLP venue with indicative size quotes, not a public CLOB L2 depth feed',
      'public /metadata/v2/stats is marked Legacy and may be cached for up to 600 seconds',
      'no firm execution quote, no independent index benchmark and no replay-bound raw payload',
    ],
  },
  thorchainSwap: {
    venue: 'THORChain cross-chain swap',
    status: 'UNMAPPED' as const,
    decision: 'BLOCK' as const,
    allowEligible: false,
    reasons: [
      'cross-chain swap requires source/destination chain, RUNE intermediate pool, refund and finality evidence',
      'out of scope for this perpetual-adapter round',
    ],
  },
} as const;
