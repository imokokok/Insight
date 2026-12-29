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

function supraPushPrice(overrides: Partial<PriceData> = {}): PriceData {
  const timestamp = Math.floor((NOW - 5_000) / 1000) * 1000 + 123;
  return {
    provider: OracleProvider.SUPRA,
    chain: Blockchain.BNB_CHAIN,
    symbol: 'ETH/USD',
    price: 3000,
    timestamp,
    decimals: 8,
    roundId: '9',
    answeredInRound: '9',
    pairIndex: 19,
    feedId: '0xd02cc7a670047b6b012556a88e275c685d25e0c9:19',
    dataSource: 'real',
    failureMode: FailureMode.NONE,
    source: 'supra-push-onchain',
    verification: {
      type: 'on-chain',
      contractAddress: '0xd02cc7a670047b6b012556a88e275c685d25e0c9',
      chainId: 56,
      explorerUrl: 'example',
      method: 'getSvalue(uint256)+freshness-gate',
      sourceTimestamp: Math.floor(timestamp / 1000),
    },
    ...overrides,
  } as PriceData;
}

describe('Provider source-time contracts (§13, §20)', () => {
  it('extracts verified push source time from Supra S-Value on-chain only', () => {
    const timestamp = Math.floor((NOW - 5_000) / 1000) * 1000 + 123;
    expect(extractFeedSourceTime(supraPushPrice())).toEqual({
      sourceType: 'push_oracle',
      sourceUpdatedAtMs: timestamp,
    });
    // DORA REST reads are display-only and must never supply push source time.
    expect(
      extractFeedSourceTime(
        supraPushPrice({
          source: 'supra-dora',
          verification: {
            type: 'api',
            url: 'https://rpc-mainnet-dora-2.supra.com',
            method: 'fetchLatestPrice',
          } as never,
        })
      )
    ).toBeNull();
    expect(
      extractFeedSourceTime(
        supraPushPrice({
          verification: {
            ...supraPushPrice().verification!,
            method: 'getSvalue(uint256)',
          },
        })
      )
    ).toBeNull();
    expect(
      extractFeedSourceTime(
        supraPushPrice({
          verification: { ...supraPushPrice().verification!, sourceTimestamp: 1 },
        })
      )
    ).toBeNull();
    expect(extractFeedSourceTime(supraPushPrice({ roundId: '0' }))).toBeNull();
    expect(extractFeedSourceTime(supraPushPrice({ answeredInRound: '8' }))).toBeNull();
    expect(extractFeedSourceTime(supraPushPrice({ timestamp: NOW + 1_000 }))).toBeNull();
  });

  it('marks Supra S-Value push observations fresh and cacheable only with push metadata', async () => {
    const version = `supra-push-time-test-${NOW}-${Math.random()}`;
    const baseReq = {
      provider: OracleProvider.SUPRA,
      chain: Blockchain.BNB_CHAIN,
      chainId: 56,
      feedSymbol: 'ETH/USD',
      feedAddress: '0xd02cc7a670047b6b012556a88e275c685d25e0c9',
      feedDecimals: 8,
      registeredSourceId: '19',
      registeredMetadata: {
        method: 'getSvalue(uint256)+freshness-gate',
        contractAddress: '0xd02cc7a670047b6b012556a88e275c685d25e0c9',
        pairIndex: 19,
        maxAgeSeconds: 3600,
      },
      registryVersionHash: version,
      freshnessDeadlineMs: Date.now() + 60_000,
    };
    let loadCount = 0;
    const load = async () => {
      loadCount += 1;
      return supraPushPrice();
    };
    const first = await readPublicFeedPrice({ ...baseReq, load });
    const second = await readPublicFeedPrice({ ...baseReq, load });
    expect(first.feedObservation?.sourceType).toBe('push_oracle');
    expect(first.feedObservation?.status).toBe('fresh');
    expect(second.feedObservation?.sourceUpdatedAtMs).toBe(
      Math.floor((NOW - 5_000) / 1000) * 1000 + 123
    );
    expect(loadCount).toBe(1);

    // A DORA row (no push metadata) must not be annotated as a push oracle.
    const dora = await readPublicFeedPrice({
      ...baseReq,
      registeredMetadata: { pairIndex: 19, maxAgeSeconds: 3600 },
      registryVersionHash: `${version}-dora`,
      load,
    });
    expect(dora.feedObservation?.sourceType).toBe('unknown');
    expect(dora.feedObservation?.status).toBe('unknown');
  });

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
