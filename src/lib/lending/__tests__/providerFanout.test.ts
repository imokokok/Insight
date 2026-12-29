import type { PreTradeSafetyResult } from '@/lib/safety/preTrade/assess';

import { summarizeProviderFanout } from '../providerFanout';

function resultWith(args: {
  providerPrices?: Record<string, unknown>;
  providerCoverageErrors?: string[];
}): PreTradeSafetyResult {
  return {
    providerPrices: (args.providerPrices ?? {}) as PreTradeSafetyResult['providerPrices'],
    ...(args.providerCoverageErrors ? { providerCoverageErrors: args.providerCoverageErrors } : {}),
  } as PreTradeSafetyResult;
}

describe('provider fan-out summary', () => {
  it('counts the providers that were actually consulted', () => {
    const fanout = summarizeProviderFanout(
      resultWith({
        providerPrices: {
          chainlink: {
            price: 2000,
            status: 'success',
            countsTowardOracleQuorum: true,
            source: 'chainlink',
            deviationPct: 0,
            isOutlier: false,
            dataAgeSeconds: 5,
            isStale: false,
            confidence: 0.9,
            reputationScore: 80,
          },
          redstone: {
            price: 2010,
            status: 'success',
            countsTowardOracleQuorum: true,
            source: 'redstone',
            deviationPct: 0.5,
            isOutlier: false,
            dataAgeSeconds: 7,
            isStale: false,
            confidence: 0.8,
            reputationScore: 70,
          },
          pyth: {
            price: 0,
            status: 'unsupported',
            countsTowardOracleQuorum: false,
            source: 'pyth',
            deviationPct: null,
            isOutlier: false,
            dataAgeSeconds: null,
            isStale: false,
            confidence: null,
            reputationScore: null,
          },
        },
      })
    );

    expect(fanout).toMatchObject({
      consulted: 3,
      succeeded: 2,
      unsupported: 1,
      failed: 0,
      quorum: 2,
    });
    expect(fanout.sources).toEqual(['chainlink', 'redstone', 'pyth']);
    expect(fanout.failures).toEqual([]);
  });

  it('reports provider failures with their reason', () => {
    const fanout = summarizeProviderFanout(
      resultWith({
        providerPrices: {
          chainlink: {
            price: 0,
            status: 'error',
            countsTowardOracleQuorum: false,
            source: 'chainlink',
            errorMessage: 'upstream timeout',
            deviationPct: null,
            isOutlier: false,
            dataAgeSeconds: null,
            isStale: false,
            confidence: null,
            reputationScore: null,
          },
        },
      })
    );

    expect(fanout).toMatchObject({ consulted: 1, failed: 1, succeeded: 0, quorum: 0 });
    expect(fanout.failures).toEqual(['upstream timeout']);
  });

  it('keeps the reason a fan-out never started when no provider was consulted', () => {
    const fanout = summarizeProviderFanout(
      resultWith({
        providerCoverageErrors: ['Feed registry unavailable; no oracle provider could be selected'],
      })
    );

    expect(fanout.consulted).toBe(0);
    expect(fanout.failures).toEqual([
      'Feed registry unavailable; no oracle provider could be selected',
    ]);
  });
});
