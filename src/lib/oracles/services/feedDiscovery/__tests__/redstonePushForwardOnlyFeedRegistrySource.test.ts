/** @jest-environment node */
import { encodeFunctionResult } from 'viem';

import {
  REVIEWED_REDSTONE_PUSH_FEEDS,
  redstonePushProjectedSymbol,
} from '@/lib/oracles/constants/reviewedRedstonePushFeedCatalog';
import {
  REDSTONE_PUSH_AGGREGATOR_ABI,
  REDSTONE_PUSH_AGGREGATOR_SELECTORS,
} from '@/lib/oracles/services/redstonePushOnChain';

import { collectRedstonePushForwardOnlyFeedRegistrySnapshot } from '../redstonePushForwardOnlyFeedRegistrySource';

function jsonResponse(payload: unknown, status = 200) {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  const text = new TextDecoder().decode(bytes);
  let delivered = false;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map<string, string>(),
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
  };
}

interface BatchCall {
  id: string;
  method: string;
  params?: unknown[];
}

const testAnswers: Record<string, bigint> = {
  'SolvBTC_FUNDAMENTAL/USD': 4_695_399_918_230n,
  SolvBTC_FUNDAMENTAL: 100_295_305n,
  asBNB_FUNDAMENTAL: 102_751_220n,
  slisBNB_FUNDAMENTAL: 104_037_448n,
  ezETH_FUNDAMENTAL: 109_229_180n,
  LBTC_FUNDAMENTAL: 100_697_411n,
  USDT0: 99_890_841n,
  beHYPE_MAIN_FUNDAMENTAL: 102_676_252n,
  ETH: 155_315_488_860n,
  USDC: 99_981_451n,
  BTC: 4_828_433_400_023n,
  cbBTC: 4_829_679_421_521n,
  AERO: 39_572_767n,
  wstETH: 194_468_532_906n,
};

function buildBatchResponse(
  calls: BatchCall[],
  options: {
    nowSeconds: number;
    staleFeedNames?: Set<string>;
    wrongDescriptionFeedNames?: Set<string>;
  }
) {
  return calls.map((call) => {
    if (call.method === 'eth_chainId') {
      return { jsonrpc: '2.0', id: call.id, result: '0x38' };
    }
    const [callParams] = (call.params ?? []) as [{ to: string; data: string }, string];
    const feed = REVIEWED_REDSTONE_PUSH_FEEDS.find(
      (entry) => entry.address.toLowerCase() === callParams.to.toLowerCase()
    );
    if (!feed) return { jsonrpc: '2.0', id: call.id, error: { code: -32000 } };
    if (callParams.data === REDSTONE_PUSH_AGGREGATOR_SELECTORS.description) {
      const description = options.wrongDescriptionFeedNames?.has(feed.feedName)
        ? 'RedStone Price Feed for UNREVIEWED_FEED'
        : feed.expectedDescription;
      return {
        jsonrpc: '2.0',
        id: call.id,
        result: encodeFunctionResult({
          abi: REDSTONE_PUSH_AGGREGATOR_ABI,
          functionName: 'description',
          result: description,
        }),
      };
    }
    if (callParams.data === REDSTONE_PUSH_AGGREGATOR_SELECTORS.decimals) {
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
    if (callParams.data === REDSTONE_PUSH_AGGREGATOR_SELECTORS.latestRoundData) {
      const updatedAt = options.staleFeedNames?.has(feed.feedName)
        ? options.nowSeconds - 200_000
        : options.nowSeconds - 300;
      return {
        jsonrpc: '2.0',
        id: call.id,
        result: encodeFunctionResult({
          abi: REDSTONE_PUSH_AGGREGATOR_ABI,
          functionName: 'latestRoundData',
          result: [1n, testAnswers[feed.feedName]!, BigInt(updatedAt - 10), BigInt(updatedAt), 1n],
        }),
      };
    }
    return { jsonrpc: '2.0', id: call.id, error: { code: -32000 } };
  });
}

function installFetch(handler: (url: string, init?: RequestInit) => unknown) {
  const mock = jest.fn(async (url: string, init?: RequestInit) => handler(url, init));
  Object.defineProperty(globalThis, 'fetch', { value: mock, configurable: true });
  return mock;
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('collectRedstonePushForwardOnlyFeedRegistrySnapshot', () => {
  it('collects reviewed RedStone Push on-chain feeds with one batch per deployment chain', async () => {
    const nowMs = Date.parse('2026-12-23T18:00:00.000Z');
    const nowSeconds = Math.floor(nowMs / 1000);
    const fetchMock = installFetch((_url, init) => {
      const calls = JSON.parse(String(init?.body)) as BatchCall[];
      // Chain 56 returns its real chain id in production; the other chains only
      // need the batch to be accepted by the test handler.
      const chainIdCall = calls.find((call) => call.method === 'eth_chainId');
      if (chainIdCall) {
        const feedOnChain = REVIEWED_REDSTONE_PUSH_FEEDS.find((entry) =>
          calls.some((call) => {
            const [params] = (call.params ?? []) as [{ to?: string }];
            return params?.to?.toLowerCase() === entry.address.toLowerCase();
          })
        );
        return jsonResponse(
          buildBatchResponse(calls, { nowSeconds }).map((entry) => {
            if (entry.id === 'chainId' && feedOnChain) {
              return {
                ...entry,
                result: `0x${feedOnChain.chainId.toString(16)}`,
              };
            }
            return entry;
          })
        );
      }
      return jsonResponse([]);
    });

    const result = await collectRedstonePushForwardOnlyFeedRegistrySnapshot({ nowMs });
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(result.activeRows).toHaveLength(REVIEWED_REDSTONE_PUSH_FEEDS.length);
    expect(result.excludedCandidates).toHaveLength(0);
    expect(result.evidence.candidateCount).toBe(REVIEWED_REDSTONE_PUSH_FEEDS.length);

    const rowsBySymbol = new Map(
      result.activeRows.map((row) => [row.projection.symbol, row.projection])
    );
    for (const feed of REVIEWED_REDSTONE_PUSH_FEEDS) {
      const projection = rowsBySymbol.get(redstonePushProjectedSymbol(feed));
      expect(projection).toMatchObject({
        provider: 'redstone',
        symbol: redstonePushProjectedSymbol(feed),
        chain_id: 0,
        address: feed.address.toLowerCase(),
        category: feed.category,
        is_active: true,
        metadata: {
          base: feed.base,
          quote: feed.quote,
          quoteType: feed.quoteType,
          feedName: feed.feedName,
          deploymentChainId: feed.chainId,
        },
      });
    }
    expect(rowsBySymbol.get('BEHYPE/HYPE')).toMatchObject({
      source: 'redstone-push-reviewed-rate-aggregator',
      category: 'reference-rate',
      address: '0x6682c5b9b47ec0d18beb2088779f14535fc7bf47',
    });
    expect(rowsBySymbol.get('SOLVBTC/USD')?.source).toBe('redstone-push-reviewed-aggregator');
    expect(rowsBySymbol.get('ASBNB/SLISBNB')?.source).toBe(
      'redstone-push-reviewed-rate-aggregator'
    );
    expect(
      result.observations.find((observation) => observation.symbol === 'SOLVBTC/USD')?.priceE8
    ).toBe('4695399918230');
    expect(result.evidence.responseBytes?.byteLength).toBeGreaterThan(0);
  });

  it('excludes stale values and description mismatches', async () => {
    const nowMs = Date.parse('2026-12-23T18:00:00.000Z');
    const nowSeconds = Math.floor(nowMs / 1000);
    installFetch((_url, init) => {
      const calls = JSON.parse(String(init?.body)) as BatchCall[];
      const chainIdCall = calls.find((call) => call.method === 'eth_chainId');
      const expectedChainId = chainIdCall
        ? (REVIEWED_REDSTONE_PUSH_FEEDS.find((entry) =>
            calls.some((call) => {
              const [params] = (call.params ?? []) as [{ to?: string }];
              return params?.to?.toLowerCase() === entry.address.toLowerCase();
            })
          )?.chainId ?? 1)
        : 1;
      return jsonResponse(
        buildBatchResponse(calls, {
          nowSeconds,
          staleFeedNames: new Set(['SolvBTC_FUNDAMENTAL/USD']),
          wrongDescriptionFeedNames: new Set(['SolvBTC_FUNDAMENTAL']),
        }).map((entry) =>
          entry.id === 'chainId' ? { ...entry, result: `0x${expectedChainId.toString(16)}` } : entry
        )
      );
    });

    const result = await collectRedstonePushForwardOnlyFeedRegistrySnapshot({ nowMs });
    expect(result.activeRows).toHaveLength(REVIEWED_REDSTONE_PUSH_FEEDS.length - 2);
    expect(result.excludedCandidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          providerId: 'redstone',
          naturalKey: '0x9a7fae39f78f7711d46f28e9fd2271ecdca58f9a',
          reasonCode: 'stale_or_unusable',
        }),
        expect.objectContaining({
          providerId: 'redstone',
          naturalKey: '0x77471661568dc65d4574ead9544dff1e618adfb2',
          reasonCode: 'stale_or_unusable',
        }),
      ])
    );
  });

  it('marks a chain source_unavailable when every reviewed endpoint fails', async () => {
    const nowMs = Date.parse('2026-12-23T18:00:00.000Z');
    const nowSeconds = Math.floor(nowMs / 1000);
    installFetch((url, init) => {
      if (url.includes('base')) {
        return Promise.reject(new Error('base rpc unavailable'));
      }
      const calls = JSON.parse(String(init?.body)) as BatchCall[];
      const feedOnChain = REVIEWED_REDSTONE_PUSH_FEEDS.find((entry) =>
        calls.some((call) => {
          const [params] = (call.params ?? []) as [{ to?: string }];
          return params?.to?.toLowerCase() === entry.address.toLowerCase();
        })
      );
      return jsonResponse(
        buildBatchResponse(calls, { nowSeconds }).map((entry) =>
          entry.id === 'chainId' && feedOnChain
            ? { ...entry, result: `0x${feedOnChain.chainId.toString(16)}` }
            : entry
        )
      );
    });

    const result = await collectRedstonePushForwardOnlyFeedRegistrySnapshot({ nowMs });
    const baseFeeds = REVIEWED_REDSTONE_PUSH_FEEDS.filter((feed) => feed.chainId === 8453);
    expect(result.activeRows).toHaveLength(REVIEWED_REDSTONE_PUSH_FEEDS.length - baseFeeds.length);
    expect(result.excludedCandidates).toHaveLength(baseFeeds.length);
    expect(result.excludedCandidates).toEqual(
      expect.arrayContaining(
        baseFeeds.map((feed) => ({
          providerId: 'redstone',
          networkId: 'evm:8453',
          naturalKey: feed.address.toLowerCase(),
          reasonCode: 'source_unavailable',
        }))
      )
    );
  });
});
