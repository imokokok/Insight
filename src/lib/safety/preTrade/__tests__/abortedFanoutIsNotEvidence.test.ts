import { UnsupportedSymbolError } from '@/lib/errors';

import { buildAssessmentScope } from '../diagnostics';
import { computeMaxDeviation, computeSpread, computeStaleRisk } from '../marketMetricsPolicy';
import { providerPricesFromAbort } from '../providerCoverage';
import { evaluateStalenessRules } from '../stalenessPolicy';

/**
 * The aborted fan-out now reports which providers were consulted and why each
 * one declined. That detail is observability, not evidence: it must never be
 * able to change a verdict. These cases lock that boundary down, so a future
 * change to the reporting cannot quietly turn a failed provider into a priced
 * one.
 */
describe('the aborted fan-out cannot influence a verdict', () => {
  const abort = UnsupportedSymbolError.create('ETH', [], undefined, [
    { provider: 'chainlink', status: 'unsupported' },
    { provider: 'redstone', status: 'error', errorMessage: 'upstream timeout' },
  ]);

  it('reports no deviation, no spread and no staleness from failed providers', () => {
    const prices = providerPricesFromAbort(abort);

    expect(computeMaxDeviation(prices)).toBe(0);
    expect(computeSpread(prices)).toBe(0);
    expect(computeStaleRisk(prices, new Map())).toEqual({
      staleRisk: false,
      maxAge: 0,
      staleProviders: [],
    });
  });

  it('raises no staleness block from a failed provider', () => {
    const prices = providerPricesFromAbort(abort);

    const result = evaluateStalenessRules({
      providerPrices: prices,
      stalenessBaselines: new Map(),
      maxAge: 0,
      staleProviders: [],
      staleRisk: false,
    });

    expect(result.verdict).toBeNull();
    expect(result.factors).toEqual([]);
  });

  it('leaves the oracle dimension unavailable instead of pretending it passed', () => {
    const prices = providerPricesFromAbort(abort);

    const scope = buildAssessmentScope(
      {
        asset: 'ETH',
        chainId: 1,
        action: 'swap',
        tradeAmountUsd: 1000,
      } as never,
      prices,
      null,
      null,
      false
    );

    expect(scope.evaluatedDimensions).not.toContain('oracle_consensus');
    expect(scope.unavailableDimensions).toContainEqual({
      dimension: 'oracle_consensus',
      reason: 'NO_RESPONDING_PROVIDERS',
    });
  });
});
