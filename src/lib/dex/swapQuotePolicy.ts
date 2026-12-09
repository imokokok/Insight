export type SwapQuoteMetricName =
  | 'slippage_bps'
  | 'price_impact_bps'
  | 'twap_deviation_bps'
  | 'reference_deviation_bps'
  | 'quote_age_seconds'
  | 'route_steps';

export interface SwapQuotePolicy {
  maxSlippageBps: number;
  maxPriceImpactBps: number;
  maxTwapDeviationBps: number;
  maxReferenceDeviationBps: number;
  maxQuoteAgeSeconds: number;
  maxRouteSteps: number;
}

export interface SwapQuotePolicyMetrics {
  slippageBps: number | null;
  priceImpactBps: number | null;
  twapDeviationBps: number | null;
  referenceDeviationBps: number | null;
  quoteAgeSeconds: number | null;
  routeSteps: number | null;
}

export type SwapQuotePolicyCheckStatus =
  | 'within_limit'
  | 'limit_exceeded'
  | 'not_evaluable'
  | 'not_enforced';

export interface SwapQuotePolicyCheck {
  name: SwapQuoteMetricName;
  observed: number | null;
  limit: number;
  unit: 'bps' | 'seconds' | 'steps';
  status: SwapQuotePolicyCheckStatus;
}

export interface SwapQuotePolicyResult {
  status: 'WITHIN_LIMIT' | 'LIMIT_EXCEEDED' | 'PARTIALLY_EVALUATED' | 'NOT_ENFORCED';
  policyVerdict: 'ALLOW' | 'CAUTION' | 'BLOCK';
  checks: SwapQuotePolicyCheck[];
}

/** Compare quote metrics to caller limits without treating missing/unbound data as a pass. */
export function evaluateSwapQuotePolicy(args: {
  policy: SwapQuotePolicy;
  metrics: SwapQuotePolicyMetrics;
  enforced: Record<SwapQuoteMetricName, boolean>;
}): SwapQuotePolicyResult {
  const { policy, metrics, enforced } = args;
  const rows: Array<
    [SwapQuoteMetricName, number | null, number, SwapQuotePolicyCheck['unit'], boolean]
  > = [
    ['slippage_bps', metrics.slippageBps, policy.maxSlippageBps, 'bps', enforced.slippage_bps],
    [
      'price_impact_bps',
      metrics.priceImpactBps,
      policy.maxPriceImpactBps,
      'bps',
      enforced.price_impact_bps,
    ],
    [
      'twap_deviation_bps',
      metrics.twapDeviationBps,
      policy.maxTwapDeviationBps,
      'bps',
      enforced.twap_deviation_bps,
    ],
    [
      'reference_deviation_bps',
      metrics.referenceDeviationBps,
      policy.maxReferenceDeviationBps,
      'bps',
      enforced.reference_deviation_bps,
    ],
    [
      'quote_age_seconds',
      metrics.quoteAgeSeconds,
      policy.maxQuoteAgeSeconds,
      'seconds',
      enforced.quote_age_seconds,
    ],
    ['route_steps', metrics.routeSteps, policy.maxRouteSteps, 'steps', enforced.route_steps],
  ];
  const checks: SwapQuotePolicyCheck[] = rows.map(
    ([name, rawObserved, limit, unit, isEnforced]) => {
      if (!isEnforced) return { name, observed: rawObserved, limit, unit, status: 'not_enforced' };
      if (rawObserved === null || !Number.isFinite(rawObserved) || rawObserved < 0)
        return { name, observed: null, limit, unit, status: 'not_evaluable' };
      return {
        name,
        observed: rawObserved,
        limit,
        unit,
        status: rawObserved > limit ? 'limit_exceeded' : 'within_limit',
      };
    }
  );
  if (checks.some((check) => check.status === 'limit_exceeded'))
    return { status: 'LIMIT_EXCEEDED', policyVerdict: 'BLOCK', checks };
  if (checks.every((check) => check.status === 'within_limit'))
    return { status: 'WITHIN_LIMIT', policyVerdict: 'ALLOW', checks };
  if (checks.every((check) => check.status === 'within_limit' || check.status === 'not_enforced'))
    return { status: 'NOT_ENFORCED', policyVerdict: 'CAUTION', checks };
  return { status: 'PARTIALLY_EVALUATED', policyVerdict: 'CAUTION', checks };
}
