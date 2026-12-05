import { ValidationError } from '@/lib/errors';
import { API3Client } from '@/lib/oracles/clients/api3';
import { BandClient } from '@/lib/oracles/clients/band';
import { PythClient } from '@/lib/oracles/clients/pyth';
import { StorkEvmClient } from '@/lib/oracles/clients/storkEvm';
import { REPORT_PROVIDERS } from '@/lib/reports/constants';
import { OracleProvider } from '@/types/oracle';

import { getDefaultFactory, getSupportedOracleProviders } from '../factory';

jest.mock('@/lib/utils/logger', () => ({
  createLogger: () => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }),
}));

jest.mock('@/lib/config/env', () => ({
  FEATURE_FLAGS: { useRealChainlinkData: true },
}));

jest.mock('@api3/contracts', () => ({
  computeCommunalApi3ReaderProxyV1Address: jest.fn(),
}));

describe('OracleClientFactory', () => {
  it('returns one default factory instance', () => {
    expect(getDefaultFactory()).toBe(getDefaultFactory());
  });

  it('creates and caches one client per provider', () => {
    const factory = getDefaultFactory();
    const first = factory.getClient(OracleProvider.API3);
    const second = factory.getClient(OracleProvider.API3);

    expect(first).toBeInstanceOf(API3Client);
    expect(second).toBe(first);
  });

  it('rejects unknown providers', () => {
    expect(() => getDefaultFactory().getClient('unknown' as OracleProvider)).toThrow(
      ValidationError
    );
  });

  it('creates and caches the Band Protocol client', () => {
    const factory = getDefaultFactory();
    const first = factory.getClient(OracleProvider.BAND);
    const second = factory.getClient(OracleProvider.BAND);

    expect(first).toBeInstanceOf(BandClient);
    expect(second).toBe(first);
  });

  it('creates and caches the native Pyth Core client', () => {
    const factory = getDefaultFactory();
    const first = factory.getClient(OracleProvider.PYTH);
    const second = factory.getClient(OracleProvider.PYTH);

    expect(first).toBeInstanceOf(PythClient);
    expect(second).toBe(first);
  });

  it('creates and caches the Stork EVM client', () => {
    const factory = getDefaultFactory();
    const first = factory.getClient(OracleProvider.STORK);
    const second = factory.getClient(OracleProvider.STORK);

    expect(first).toBeInstanceOf(StorkEvmClient);
    expect(second).toBe(first);
  });

  it('rejects the retired Chronicle client while historical provider ids remain readable', () => {
    expect(() => getDefaultFactory().getClient(OracleProvider.CHRONICLE)).toThrow(ValidationError);
  });

  it('lists only providers with registered client constructors', () => {
    expect(getSupportedOracleProviders()).not.toContain(OracleProvider.CHRONICLE);
    expect(getSupportedOracleProviders()).toContain(OracleProvider.CHAINLINK);
    expect(REPORT_PROVIDERS).not.toContain(OracleProvider.CHRONICLE);
  });
});
