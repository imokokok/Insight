import { evaluateSwapQuotePolicy, type SwapQuotePolicyMetrics } from '../swapQuotePolicy';

const policy = {
  maxSlippageBps: 50,
  maxPriceImpactBps: 100,
  maxTwapDeviationBps: 200,
  maxReferenceDeviationBps: 150,
  maxQuoteAgeSeconds: 60,
  maxRouteSteps: 3,
};
const allEnforced = {
  slippage_bps: true,
  price_impact_bps: true,
  twap_deviation_bps: true,
  reference_deviation_bps: true,
  quote_age_seconds: true,
  route_steps: true,
};
const metrics: SwapQuotePolicyMetrics = {
  slippageBps: 25,
  priceImpactBps: 40,
  twapDeviationBps: 100,
  referenceDeviationBps: 120,
  quoteAgeSeconds: 8,
  routeSteps: 2,
};

describe('evaluateSwapQuotePolicy', () => {
  it('allows only when every required metric is present and within its limit', () => {
    expect(evaluateSwapQuotePolicy({ policy, metrics, enforced: allEnforced })).toMatchObject({
      status: 'WITHIN_LIMIT',
      policyVerdict: 'ALLOW',
    });
  });

  it('blocks a metric that exceeds a user limit', () => {
    const result = evaluateSwapQuotePolicy({
      policy,
      metrics: { ...metrics, priceImpactBps: 101 },
      enforced: allEnforced,
    });
    expect(result).toMatchObject({
      status: 'LIMIT_EXCEEDED',
      policyVerdict: 'BLOCK',
      checks: expect.arrayContaining([
        {
          name: 'price_impact_bps',
          observed: 101,
          limit: 100,
          unit: 'bps',
          status: 'limit_exceeded',
        },
      ]),
    });
  });

  it('marks quote-only limits as not enforced instead of passing them', () => {
    const result = evaluateSwapQuotePolicy({
      policy,
      metrics: { ...metrics, slippageBps: null },
      enforced: { ...allEnforced, slippage_bps: false, reference_deviation_bps: false },
    });
    expect(result.status).toBe('NOT_ENFORCED');
    expect(result.policyVerdict).toBe('CAUTION');
    expect(result.checks.find(({ name }) => name === 'slippage_bps')?.status).toBe('not_enforced');
  });

  it('keeps missing enforced data distinct from a limit violation', () => {
    const result = evaluateSwapQuotePolicy({
      policy,
      metrics: { ...metrics, twapDeviationBps: null },
      enforced: allEnforced,
    });
    expect(result.status).toBe('PARTIALLY_EVALUATED');
    expect(result.policyVerdict).toBe('CAUTION');
    expect(result.checks.find(({ name }) => name === 'twap_deviation_bps')?.status).toBe(
      'not_evaluable'
    );
  });
});
