import { encodeFunctionResult } from 'viem';

import { RedStoneClient } from '@/lib/oracles/clients/redstone';
import { REVIEWED_REDSTONE_PUSH_FEEDS } from '@/lib/oracles/constants/reviewedRedstonePushFeedCatalog';
import { fetchRedStoneFeedSnapshot } from '@/lib/oracles/services/redstoneGateway';
import {
  REDSTONE_PUSH_AGGREGATOR_ABI,
  REDSTONE_PUSH_AGGREGATOR_SELECTORS,
  parseRedstonePushRawReading,
  readRedstonePushAggregator,
} from '@/lib/oracles/services/redstonePushOnChain';
import { Blockchain } from '@/types/oracle';

jest.mock('@/lib/utils/logger', () => ({
  normalizeError: (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
  createLogger: () => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }),
}));

jest.mock('@/lib/oracles/utils/dynamicFeedResolver', () => ({
  resolveFeed: jest.fn(),
  isSymbolActiveInCacheSync: jest.fn(() => true),
}));

jest.mock('@/lib/oracles/services/redstoneGateway', () => ({
  REDSTONE_AUTHENTICATED_GATEWAY_URL: 'https://oracle-gateway.a.redstone.finance',
  fetchRedStoneFeedSnapshot: jest.fn(),
}));

const mockFetchSnapshot = jest.mocked(fetchRedStoneFeedSnapshot);
const solvBtcUsdFeed = REVIEWED_REDSTONE_PUSH_FEEDS.find(
  (feed) => feed.feedName === 'SolvBTC_FUNDAMENTAL/USD'
)!;

function jsonResponse(payload: unknown, status = 200) {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  const text = new TextDecoder().decode(bytes);
  let delivered = false;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    text: async () => text,
    json: async () => JSON.parse(text),
    arrayBuffer: async () => bytes.slice().buffer,
    body: {
      getReader: () => ({
        read: async () => {
          if (delivered) return { done: true, value: undefined };
          delivered = true;
          return { done: false, value: bytes };
        },
        cancel: async () => undefined,
      }),
    },
  } as unknown as Response;
}

function buildBatchResponse(feed: typeof solvBtcUsdFeed, updatedAt: number) {
  return [
    { jsonrpc: '2.0', id: 'chainId', result: `0x${feed.chainId.toString(16)}` },
    {
      jsonrpc: '2.0',
      id: 'description',
      result: encodeFunctionResult({
        abi: REDSTONE_PUSH_AGGREGATOR_ABI,
        functionName: 'description',
        result: feed.expectedDescription,
      }),
    },
    {
      jsonrpc: '2.0',
      id: 'decimals',
      result: encodeFunctionResult({
        abi: REDSTONE_PUSH_AGGREGATOR_ABI,
        functionName: 'decimals',
        result: feed.decimals,
      }),
    },
    {
      jsonrpc: '2.0',
      id: 'latestRoundData',
      result: encodeFunctionResult({
        abi: REDSTONE_PUSH_AGGREGATOR_ABI,
        functionName: 'latestRoundData',
        result: [1n, 4_695_399_918_230n, BigInt(updatedAt - 10), BigInt(updatedAt), 1n],
      }),
    },
  ];
}

describe('RedStone Push on-chain reader', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-23T18:00:00.000Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('parses a pinned aggregator only when description, decimals and freshness match', () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const raw = {
      descriptionResult: encodeFunctionResult({
        abi: REDSTONE_PUSH_AGGREGATOR_ABI,
        functionName: 'description',
        result: solvBtcUsdFeed.expectedDescription,
      }),
      decimalsResult: encodeFunctionResult({
        abi: REDSTONE_PUSH_AGGREGATOR_ABI,
        functionName: 'decimals',
        result: 8,
      }),
      latestRoundDataResult: encodeFunctionResult({
        abi: REDSTONE_PUSH_AGGREGATOR_ABI,
        functionName: 'latestRoundData',
        result: [1n, 4_695_399_918_230n, BigInt(nowSeconds - 310), BigInt(nowSeconds - 300), 1n],
      }),
    };
    expect(parseRedstonePushRawReading(solvBtcUsdFeed, raw, nowSeconds)).toMatchObject({
      priceE8: '4695399918230',
      maxAgeSeconds: 43_200,
    });
    expect(
      parseRedstonePushRawReading(
        solvBtcUsdFeed,
        {
          ...raw,
          descriptionResult: encodeFunctionResult({
            abi: REDSTONE_PUSH_AGGREGATOR_ABI,
            functionName: 'description',
            result: 'RedStone Price Feed for OTHER_FEED',
          }),
        },
        nowSeconds
      )
    ).toBeNull();
    expect(
      parseRedstonePushRawReading(
        solvBtcUsdFeed,
        {
          ...raw,
          latestRoundDataResult: encodeFunctionResult({
            abi: REDSTONE_PUSH_AGGREGATOR_ABI,
            functionName: 'latestRoundData',
            result: [
              1n,
              4_695_399_918_230n,
              BigInt(nowSeconds - 200_010),
              BigInt(nowSeconds - 200_000),
              1n,
            ],
          }),
        },
        nowSeconds
      )
    ).toBeNull();
  });

  it('reads the pinned on-chain aggregator and serves it through the RedStone client without the gateway', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const fetchMock = jest.fn(async (_url: string, init?: RequestInit) => {
      const calls = JSON.parse(String(init?.body)) as Array<{ params?: [{ data?: string }] }>;
      expect(calls).toHaveLength(4);
      expect(calls[1]?.params?.[0]?.data).toBe(REDSTONE_PUSH_AGGREGATOR_SELECTORS.description);
      return jsonResponse(buildBatchResponse(solvBtcUsdFeed, nowSeconds - 300));
    });
    Object.defineProperty(globalThis, 'fetch', { value: fetchMock, configurable: true });

    const reading = await readRedstonePushAggregator(solvBtcUsdFeed);
    expect(reading).toMatchObject({ price: 46953.9991823, maxAgeSeconds: 43_200 });

    const client = new RedStoneClient();
    const price = await client.getPrice('SOLVBTC/USD', Blockchain.BNB_CHAIN);
    expect(price).toMatchObject({
      provider: 'redstone',
      symbol: 'SOLVBTC/USD',
      price: 46953.9991823,
      decimals: 8,
      source: 'redstone-push-onchain',
    });
    expect(mockFetchSnapshot).not.toHaveBeenCalled();
    expect(price.verification?.contractAddress).toBe(
      'RedStone Push on-chain AggregatorV3; identity and freshness verified'
    );
    client.clearCache();
  });
});
