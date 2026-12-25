import { Blockchain, OracleProvider, type PriceData } from '@/types/oracle';
import { FailureMode } from '@/types/oracle/signals';

import { extractFeedSourceTime } from '../feedSourceTime';
import { readPublicFeedPrice } from '../readPublicFeedPrice';

const NOW = Date.now();

function redstonePushPrice(overrides: Partial<PriceData> = {}): PriceData {
  const timestamp = Math.floor((NOW - 5_000) / 1000) * 1000;
  return {
    provider: OracleProvider.REDSTONE,
    chain: Blockchain.ETHEREUM,
    symbol: 'ETH/USD',
    price: 3000,
    timestamp,
    decimals: 8,
    roundId: '100',
    answeredInRound: '100',
    dataSource: 'real',
    source: 'redstone-push-onchain',
    verification: {
      type: 'on-chain',
      contractAddress: '0x1111111111111111111111111111111111111111',
      chainId: 1,
      explorerUrl: 'example',
      method: 'aggregator-v3-latestRoundData',
      sourceTimestamp: timestamp / 1000,
    },
    ...overrides,
  } as PriceData;
}

function api3Price(overrides: Partial<PriceData> = {}): PriceData {
  const timestamp = Math.floor((NOW - 5_000) / 1000) * 1000;
  return {
    provider: OracleProvider.API3,
    chain: Blockchain.ETHEREUM,
    symbol: 'ETH/USD',
    price: 3000,
    timestamp,
    decimals: 8,
    dapiName: 'ETH/USD',
    dataSource: 'real',
    failureMode: FailureMode.NONE,
    source: 'api3-dapi-ethereum',
    verification: {
      type: 'on-chain',
      contractAddress: '0x2222222222222222222222222222222222222222',
      chainId: 1,
      explorerUrl: 'example',
      method: 'readDataFeed',
      sourceTimestamp: timestamp / 1000,
    },
    ...overrides,
  } as PriceData;
}

describe('Provider source-time contracts (§13, §20)', () => {
  it('extracts verified push source time from RedStone Push on-chain only', () => {
    expect(extractFeedSourceTime(redstonePushPrice())).toEqual({
      sourceType: 'push_oracle',
      sourceUpdatedAtMs: Math.floor((NOW - 5_000) / 1000) * 1000,
    });
    // Gateway package must never be treated as push on-chain source time.
    expect(
      extractFeedSourceTime(
        redstonePushPrice({
          source: 'redstone-gateway',
          verification: {
            type: 'api',
            url: 'https://api.redstone.finance',
            method: 'getPrice',
          } as never,
        })
      )
    ).toBeNull();
    // Millisecond precision mismatch or missing sourceTimestamp binding fails closed.
    expect(
      extractFeedSourceTime(
        redstonePushPrice({
          verification: {
            ...redstonePushPrice().verification!,
            sourceTimestamp: undefined,
          },
        })
      )
    ).toBeNull();
    expect(
      extractFeedSourceTime(redstonePushPrice({ answeredInRound: '99', roundId: '100' }))
    ).toBeNull();
  });

  it('extracts verified push source time from API3 on-chain readDataFeed only', () => {
    expect(extractFeedSourceTime(api3Price())).not.toBeNull();
    expect(
      extractFeedSourceTime(api3Price({ metadataFallback: true, dataSource: 'fallback' }))
    ).toBeNull();
    expect(
      extractFeedSourceTime(
        api3Price({
          verification: { ...api3Price().verification!, method: 'api-response' },
        })
      )
    ).toBeNull();
  });

  it('allows bounded cache reuse for verified API3 source time but never caches fallback metadata', async () => {
    let loadCount = 0;
    const version = `api3-time-test-${NOW}-${Math.random()}`;
    const baseReq = {
      provider: OracleProvider.API3,
      chain: Blockchain.ETHEREUM,
      chainId: 1,
      feedSymbol: 'ETH/USD',
      feedAddress: '0x2222222222222222222222222222222222222222',
      feedDecimals: 8,
      registeredMetadata: { dapiName: 'ETH/USD', maxAgeSeconds: 300 },
      registryVersionHash: version,
      freshnessDeadlineMs: Date.now() + 60_000,
    };
    const first = await readPublicFeedPrice({
      ...baseReq,
      load: async () => {
        loadCount += 1;
        return api3Price();
      },
    });
    const second = await readPublicFeedPrice({
      ...baseReq,
      load: async () => {
        loadCount += 1;
        return api3Price();
      },
    });
    expect(loadCount).toBe(1);
    expect(first.feedObservation?.status).toBe('fresh');
    expect(second.feedObservation?.sourceUpdatedAtMs).not.toBeNull();

    let fallbackLoads = 0;
    const fallbackLoad = async () => {
      fallbackLoads += 1;
      return api3Price({
        metadataFallback: true,
        dataSource: 'fallback',
        failureMode: FailureMode.FALLBACK_METADATA,
      });
    };
    await readPublicFeedPrice({
      ...baseReq,
      registryVersionHash: `${version}-fallback`,
      load: fallbackLoad,
    });
    await readPublicFeedPrice({
      ...baseReq,
      registryVersionHash: `${version}-fallback`,
      load: fallbackLoad,
    });
    expect(fallbackLoads).toBe(2);
  });
});
