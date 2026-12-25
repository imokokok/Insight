import { encodeFunctionResult } from 'viem';

import { RedStoneClient } from '@/lib/oracles/clients/redstone';
import { REVIEWED_REDSTONE_PUSH_FEEDS } from '@/lib/oracles/constants/reviewedRedstonePushFeedCatalog';
import { fetchRedStoneFeedSnapshot } from '@/lib/oracles/services/redstoneGateway';
import {
  REDSTONE_PUSH_AGGREGATOR_ABI,
  REDSTONE_PUSH_AGGREGATOR_SELECTORS,
  clearRedstonePushIdentityCache,
  parseRedstonePushRawReading,
  readRedstonePushAggregator,
} from '@/lib/oracles/services/redstonePushOnChain';
import { verifyRegisteredPriceIdentity } from '@/lib/oracles/utils/feedIdentityVerification';
import { Blockchain, OracleProvider } from '@/types/oracle';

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

interface BatchCall {
  id: string;
  method?: string;
  params?: [{ data?: string }];
}

function buildBatchResponseForCalls(
  calls: BatchCall[],
  feed: typeof solvBtcUsdFeed,
  updatedAt: number
) {
  return calls.map((call) => {
    if (call.id === 'chainId') {
      return { jsonrpc: '2.0', id: call.id, result: `0x${feed.chainId.toString(16)}` };
    }
    if (call.id === 'description') {
      return {
        jsonrpc: '2.0',
        id: call.id,
        result: encodeFunctionResult({
          abi: REDSTONE_PUSH_AGGREGATOR_ABI,
          functionName: 'description',
          result: feed.expectedDescription,
        }),
      };
    }
    if (call.id === 'decimals') {
      return {
        jsonrpc: '2.0',
        id: call.id,
        result: encodeFunctionResult({
          abi: REDSTONE_PUSH_AGGREGATOR_ABI,
          functionName: 'decimals',
          result: feed.decimals,
        }),
      };
    }
    if (call.id === 'latestRoundData') {
      return {
        jsonrpc: '2.0',
        id: call.id,
        result: encodeFunctionResult({
          abi: REDSTONE_PUSH_AGGREGATOR_ABI,
          functionName: 'latestRoundData',
          result: [1n, 4_695_399_918_230n, BigInt(updatedAt - 10), BigInt(updatedAt), 1n],
        }),
      };
    }
    return { jsonrpc: '2.0', id: call.id, error: { code: -32601 } };
  });
}

describe('RedStone Push on-chain reader', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearRedstonePushIdentityCache();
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

  it('verifies identity on cold reads, then uses chainId + latestRoundData with caching', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const fetchBodies: BatchCall[][] = [];
    const fetchMock = jest.fn(async (_url: string, init?: RequestInit) => {
      const calls = JSON.parse(String(init?.body)) as BatchCall[];
      fetchBodies.push(calls);
      return jsonResponse(buildBatchResponseForCalls(calls, solvBtcUsdFeed, nowSeconds - 300));
    });
    Object.defineProperty(globalThis, 'fetch', { value: fetchMock, configurable: true });

    const reading = await readRedstonePushAggregator(solvBtcUsdFeed);
    expect(reading).toMatchObject({ price: 46953.9991823, maxAgeSeconds: 43_200 });
    expect(fetchBodies[0]).toHaveLength(4);
    expect(fetchBodies[0]?.[1]?.params?.[0]?.data).toBe(
      REDSTONE_PUSH_AGGREGATOR_SELECTORS.description
    );

    const client = new RedStoneClient();
    const price = await client.getPrice('SOLVBTC/USD', Blockchain.BNB_CHAIN);
    expect(price).toMatchObject({
      provider: 'redstone',
      symbol: 'SOLVBTC/USD',
      price: 46953.9991823,
      decimals: 8,
      source: 'redstone-push-onchain',
    });
    expect(fetchBodies[1]?.map((call) => call.id)).toEqual(['chainId', 'latestRoundData']);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const cachedPrice = await client.getPrice('SOLVBTC/USD', Blockchain.BNB_CHAIN);
    expect(cachedPrice.price).toBe(price.price);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    jest.advanceTimersByTime(30_001);
    const refreshedPrice = await client.getPrice('SOLVBTC/USD', Blockchain.BNB_CHAIN);
    expect(refreshedPrice.price).toBe(price.price);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchBodies[2]?.map((call) => call.id)).toEqual(['chainId', 'latestRoundData']);

    expect(mockFetchSnapshot).not.toHaveBeenCalled();
    expect(price.verification).toMatchObject({
      type: 'on-chain',
      contractAddress: solvBtcUsdFeed.address,
      chainId: solvBtcUsdFeed.chainId,
      method: 'aggregator-v3-latestRoundData',
    });
    // The proof must survive the shared Registry identity contract using the
    // exact address projected by the D1 feed registry source.
    expect(() =>
      verifyRegisteredPriceIdentity(
        {
          provider: OracleProvider.REDSTONE,
          chainId: 0,
          feedSymbol: 'SOLVBTC/USD',
          feedAddress: solvBtcUsdFeed.address,
          feedDecimals: 8,
          registeredSourceId: solvBtcUsdFeed.address,
          metadata: { contractAddress: solvBtcUsdFeed.address },
        },
        price
      )
    ).not.toThrow();
    client.clearCache();
  });

  it('coalesces concurrent on-chain reads for the same symbol', async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const fetchMock = jest.fn(async (_url: string, init?: RequestInit) => {
      const calls = JSON.parse(String(init?.body)) as BatchCall[];
      return jsonResponse(buildBatchResponseForCalls(calls, solvBtcUsdFeed, nowSeconds - 300));
    });
    Object.defineProperty(globalThis, 'fetch', { value: fetchMock, configurable: true });

    const client = new RedStoneClient();
    const [first, second] = await Promise.all([
      client.getPrice('SOLVBTC/USD', Blockchain.BNB_CHAIN),
      client.getPrice('SOLVBTC/USD', Blockchain.BNB_CHAIN),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(first.price).toBe(second.price);
    client.clearCache();
  });

  it.each([
    [
      'stale',
      (nowSeconds: number) => buildBatchResponseForCalls([], solvBtcUsdFeed, nowSeconds - 200_000),
    ],
    [
      'identity mismatch',
      (nowSeconds: number) =>
        buildBatchResponseForCalls([], solvBtcUsdFeed, nowSeconds - 300).map((call) =>
          call.id === 'description'
            ? {
                ...call,
                result: encodeFunctionResult({
                  abi: REDSTONE_PUSH_AGGREGATOR_ABI,
                  functionName: 'description',
                  result: 'RedStone Price Feed for OTHER_FEED',
                }),
              }
            : call
        ),
    ],
  ])(
    'does not substitute the gateway when the registered push feed is %s',
    async (_case, buildResponse) => {
      const nowSeconds = Math.floor(Date.now() / 1000);
      const fetchMock = jest.fn(async (_url: string, init?: RequestInit) => {
        const calls = JSON.parse(String(init?.body)) as BatchCall[];
        const response = buildResponse(nowSeconds);
        const byId = new Map(response.map((item) => [item.id, item]));
        return jsonResponse(
          calls.map(
            (call) => byId.get(call.id) ?? { jsonrpc: '2.0', id: call.id, error: { code: -32601 } }
          )
        );
      });
      Object.defineProperty(globalThis, 'fetch', { value: fetchMock, configurable: true });
      mockFetchSnapshot.mockResolvedValue({
        dataFeedId: 'SOLVBTC/USD',
        value: 46_954,
        timestampMilliseconds: Date.now(),
      });

      const client = new RedStoneClient();
      await expect(client.getPrice('SOLVBTC/USD', Blockchain.BNB_CHAIN)).rejects.toThrow(
        /gateway fallback is disabled for registered feeds/
      );
      expect(mockFetchSnapshot).not.toHaveBeenCalled();
      client.clearCache();
    }
  );

  it('does not substitute the gateway when the registered push RPC fails', async () => {
    const fetchMock = jest.fn(async () => {
      throw new Error('RPC unavailable');
    });
    Object.defineProperty(globalThis, 'fetch', { value: fetchMock, configurable: true });
    mockFetchSnapshot.mockResolvedValue({
      dataFeedId: 'SOLVBTC/USD',
      value: 46_954,
      timestampMilliseconds: Date.now(),
    });

    const client = new RedStoneClient();
    await expect(client.getPrice('SOLVBTC/USD', Blockchain.BNB_CHAIN)).rejects.toThrow(
      /gateway fallback is disabled for registered feeds/
    );
    expect(mockFetchSnapshot).not.toHaveBeenCalled();
    client.clearCache();
  });
});
