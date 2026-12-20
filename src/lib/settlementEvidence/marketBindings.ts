/**
 * Reviewed prediction-market bindings. Add an entry only after the exact
 * Gamma identity and resolution rules have been verified against the Feed plan.
 * Stored rows do not yet retain rule text or outcome IDs. Persist and verify
 * that evidence before activating bindings for historical reads.
 */
export interface SettlementMarketBinding {
  gammaId: string;
  slug: string;
  asset: string;
  question: string;
  resolutionSource: string;
  ruleText: string;
  outcomes: readonly { name: string; id: string }[];
}

export const SETTLEMENT_MARKET_BINDINGS: readonly SettlementMarketBinding[] = [];

export function getSettlementMarketBinding(slug: string): SettlementMarketBinding | null {
  return SETTLEMENT_MARKET_BINDINGS.find((binding) => binding.slug === slug) ?? null;
}

export function matchesGammaSettlementBinding(
  market: {
    id: string;
    slug: string;
    question: string;
    resolutionSource?: string | null;
    description?: string | null;
    outcomes?: string | null;
    clobTokenIds?: string | null;
  },
  asset: string
): boolean {
  const binding = getSettlementMarketBinding(market.slug);
  if (!binding || !market.outcomes || !market.clobTokenIds) return false;
  let outcomes: unknown;
  let ids: unknown;
  try {
    outcomes = JSON.parse(market.outcomes);
    ids = JSON.parse(market.clobTokenIds);
  } catch {
    return false;
  }
  if (
    !Array.isArray(outcomes) ||
    !Array.isArray(ids) ||
    binding.outcomes.length !== 2 ||
    outcomes.length !== 2 ||
    ids.length !== 2 ||
    !binding.outcomes.every(
      (outcome, index) => outcome.name === outcomes[index] && outcome.id === ids[index]
    )
  ) {
    return false;
  }
  return (
    market.id === binding.gammaId &&
    asset === binding.asset &&
    market.question === binding.question &&
    market.resolutionSource === binding.resolutionSource &&
    market.description === binding.ruleText
  );
}

export function matchesStoredSettlementBinding(row: {
  marketSlug: string;
  gammaId: string;
  asset: string;
  question: string;
  resolutionSourceUrl: string | null;
}): boolean {
  const binding = getSettlementMarketBinding(row.marketSlug);
  return (
    !!binding &&
    row.gammaId === binding.gammaId &&
    row.asset === binding.asset &&
    row.question === binding.question &&
    row.resolutionSourceUrl === binding.resolutionSource
  );
}

export function matchesSettlementPayload(payload: {
  marketSlug: string;
  asset: string;
  question: string;
  resolutionSourceUrl: string | null;
}): boolean {
  const binding = getSettlementMarketBinding(payload.marketSlug);
  return (
    !!binding &&
    payload.asset === binding.asset &&
    payload.question === binding.question &&
    payload.resolutionSourceUrl === binding.resolutionSource
  );
}
