import { OracleProvider, type PriceData } from '@/types/oracle';

import { extractFeedSourceTime } from '../feedSourceTime';

const now = 1_800_000_000_000;
const timestamp = now - 10_000;
const chainlink: PriceData = {
  provider: OracleProvider.CHAINLINK,
  symbol: 'ETH/USD',
  price: 100,
  timestamp,
  roundId: '123',
  answeredInRound: '123',
  verification: {
    type: 'on-chain',
    contractAddress: 'feed',
    chainId: 1,
    explorerUrl: 'example',
    method: 'latestRoundData',
  },
};
const pyth: PriceData = {
  provider: OracleProvider.PYTH,
  symbol: 'ETH/USD',
  price: 100,
  timestamp,
  publishTime: timestamp / 1000,
  feedId: 'feed',
  dataSource: 'real',
  verification: {
    type: 'on-chain',
    contractAddress: 'feed',
    chainId: 1,
    explorerUrl: 'example',
    method: 'getPriceUnsafe(bytes32)+freshness-and-confidence-gates',
    sourceTimestamp: timestamp / 1000,
  },
};

describe('extractFeedSourceTime', () => {
  it('uses native Chainlink round milliseconds and Pyth publish seconds', () => {
    expect(extractFeedSourceTime(chainlink, now)).toEqual({
      sourceType: 'push_oracle',
      sourceUpdatedAtMs: timestamp,
    });
    expect(extractFeedSourceTime(pyth, now)).toEqual({
      sourceType: 'pull_oracle',
      sourceUpdatedAtMs: timestamp,
    });
  });
  it('accepts native Solana source metadata', () => {
    expect(
      extractFeedSourceTime(
        {
          ...chainlink,
          dataSource: 'real',
          verification: {
            ...chainlink.verification!,
            method: 'getMultipleAccounts(base64)+OCR2-Transmissions/owner/pair/heartbeat gates',
            sourceTimestamp: timestamp / 1000,
          },
        },
        now
      )?.sourceType
    ).toBe('push_oracle');
    expect(
      extractFeedSourceTime(
        {
          ...pyth,
          verification: {
            ...pyth.verification!,
            method: 'getMultipleAccounts(base64)+PriceUpdateV2+PDA/owner/feed/freshness gates',
          },
        },
        now
      )?.sourceType
    ).toBe('pull_oracle');
  });
  it('rejects wrong units, future, zero and invalid times', () => {
    for (const t of [timestamp / 1000, now + 1, 0, NaN, Infinity, -1, 1.5]) {
      expect(extractFeedSourceTime({ ...chainlink, timestamp: t }, now)).toBeNull();
    }
    for (const t of [timestamp, now / 1000 + 1, 0, NaN, Infinity, -1, 1.5]) {
      expect(extractFeedSourceTime({ ...pyth, publishTime: t }, now)).toBeNull();
    }
  });
  it('rejects incomplete, mismatched and non-native evidence', () => {
    expect(extractFeedSourceTime({ ...chainlink, roundId: undefined }, now)).toBeNull();
    expect(extractFeedSourceTime({ ...chainlink, answeredInRound: '122' }, now)).toBeNull();
    expect(extractFeedSourceTime({ ...chainlink, verification: undefined }, now)).toBeNull();
    expect(extractFeedSourceTime({ ...pyth, timestamp: timestamp - 1000 }, now)).toBeNull();
    expect(extractFeedSourceTime({ ...pyth, feedId: undefined }, now)).toBeNull();
    expect(
      extractFeedSourceTime(
        { ...pyth, verification: { ...pyth.verification!, sourceTimestamp: 1 } },
        now
      )
    ).toBeNull();
  });
  it('does not infer source time from ingestion or age for unknown or fallback data', () => {
    expect(
      extractFeedSourceTime(
        { ...chainlink, provider: OracleProvider.DIA, ingestionTimestamp: now, dataAge: 1 },
        now
      )
    ).toBeNull();
    expect(extractFeedSourceTime({ ...chainlink, dataSource: 'fallback' }, now)).toBeNull();
    expect(extractFeedSourceTime({ ...pyth, dataSource: 'mock' }, now)).toBeNull();
    expect(
      extractFeedSourceTime(
        { ...pyth, publishTime: undefined, ingestionTimestamp: now, dataAge: 0 },
        now
      )
    ).toBeNull();
  });
});
