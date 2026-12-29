import { UnsupportedSymbolError } from '@/lib/errors';

import {
  providerCoverageErrorsFromAbort,
  providerPricesFromAbort,
  providerStatusesFromAbort,
} from '../providerCoverage';

describe('provider coverage of an aborted consensus read', () => {
  it('restores the per-provider fan-out detail carried on the abort', () => {
    const error = UnsupportedSymbolError.create('ETH', [], undefined, [
      { provider: 'chainlink', status: 'unsupported' },
      { provider: 'redstone', status: 'error', errorMessage: 'upstream timeout' },
    ]);

    expect(providerStatusesFromAbort(error)).toEqual([
      { provider: 'chainlink', status: 'unsupported' },
      { provider: 'redstone', status: 'error', errorMessage: 'upstream timeout' },
    ]);

    const prices = providerPricesFromAbort(error);
    expect(Object.keys(prices)).toEqual(['chainlink', 'redstone']);
    expect(prices.chainlink).toMatchObject({
      price: 0,
      status: 'unsupported',
      countsTowardOracleQuorum: false,
      source: 'chainlink',
    });
    expect(prices.redstone).toMatchObject({
      price: 0,
      status: 'error',
      countsTowardOracleQuorum: false,
      errorMessage: 'upstream timeout',
    });
  });

  it('reports why the fan-out never started when no provider was consulted', () => {
    const error = UnsupportedSymbolError.create(
      'ETH',
      [],
      undefined,
      undefined,
      'Feed registry unavailable; no oracle provider could be selected'
    );

    expect(providerCoverageErrorsFromAbort(error)).toEqual([
      'Feed registry unavailable; no oracle provider could be selected',
    ]);
    expect(providerStatusesFromAbort(error)).toEqual([]);
    expect(providerPricesFromAbort(error)).toEqual({});
  });

  it('ignores errors that carry no coverage detail', () => {
    const error = new Error('boom');
    expect(providerCoverageErrorsFromAbort(error)).toEqual([]);
    expect(providerStatusesFromAbort(error)).toEqual([]);
    expect(providerPricesFromAbort(error)).toEqual({});
  });
});
