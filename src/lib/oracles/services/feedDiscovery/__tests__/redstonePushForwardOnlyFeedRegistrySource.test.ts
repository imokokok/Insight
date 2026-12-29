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
  USDT: 99_901_000n,
  DAI: 99_956_428n,
  FDUSD: 99_578_347n,
  PYUSD: 99_939_960n,
  USDe: 99_971_651n,
  sUSDe: 126_561_030n,
  GHO: 99_942_585n,
  USDG: 99_998_610n,
  WBTC: 4_869_321_374_235n,
  'WBTC/BTC': 100_021_267n,
  weETH: 174_056_126_846n,
  'weETH/ETH': 111_041_099n,
  'wstETH/stETH': 125_321_173n,
  SOL: 5_994_314_752n,
  BNB: 46_179_979_384n,
  LINK: 764_259_955n,
  XRP: 76_353_873n,
  DOGE: 4_726_416n,
  AAVE: 9_624_629_520n,
  UNI: 466_425_221n,
  ADA: 12_357_267n,
  LTC: 3_971_149_074n,
  BCH: 18_467_141_385n,
  DOT: 51_629_523n,
  FIL: 43_178_989n,
  TRX: 28_608_202n,
  CAKE: 151_410_218n,
  XVS: 227_321_444n,
  ARB: 9_868_539n,
  HYPE: 6_884_268_965n,
};

function buildBatchResponse(
  calls: BatchCall[],
  options: {
    nowSeconds: number;
    chainId?: number;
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
      (entry) =>
        entry.address.toLowerCase() === callParams.to.toLowerCase() &&
        (options.chainId === undefined || entry.chainId === options.chainId)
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
      // Fresh readings stay inside the tightest reviewed heartbeat bound
      // (BNB: 60s heartbeat -> 120s max age).
      const updatedAt = options.staleFeedNames?.has(feed.feedName)
        ? options.nowSeconds - 200_000
        : options.nowSeconds - 60;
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

/**
 * Infer which deployment chain a batch targets. Some reviewed aggregators share
 * a deterministic address across chains (e.g. Base wstETH and HyperEVM WBTC),
 * so identify the chain from an address that is unique to one reviewed feed.
 */
function inferBatchChainId(calls: BatchCall[]): number | null {
  for (const call of calls) {
    if (call.method !== 'eth_call') continue;
    const [params] = (call.params ?? []) as [{ to?: string }];
    const matches = REVIEWED_REDSTONE_PUSH_FEEDS.filter(
      (entry) => entry.address.toLowerCase() === params?.to?.toLowerCase()
    );
    if (matches.length === 1) return matches[0]!.chainId;
  }
  return null;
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
        const chainId = inferBatchChainId(calls);
        if (chainId === null) return jsonResponse([]);
        return jsonResponse(
          buildBatchResponse(calls, { nowSeconds, chainId }).map((entry) =>
            entry.id === 'chainId' ? { ...entry, result: `0x${chainId.toString(16)}` } : entry
          )
        );
      }
      return jsonResponse([]);
    });

    const result = await collectRedstonePushForwardOnlyFeedRegistrySnapshot({ nowMs });
    expect(fetchMock).toHaveBeenCalledTimes(6);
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
      const chainId = inferBatchChainId(calls) ?? 1;
      return jsonResponse(
        buildBatchResponse(calls, {
          nowSeconds,
          chainId,
          staleFeedNames: new Set(['SolvBTC_FUNDAMENTAL/USD']),
          wrongDescriptionFeedNames: new Set(['SolvBTC_FUNDAMENTAL']),
        }).map((entry) =>
          chainIdCall && entry.id === 'chainId'
            ? { ...entry, result: `0x${chainId.toString(16)}` }
            : entry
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

  it('retries a chain on the next endpoint when a batch partially rate-limits', async () => {
    const nowMs = Date.parse('2026-12-23T18:00:00.000Z');
    const nowSeconds = Math.floor(nowMs / 1000);
    const rateLimitedFeeds = new Set(
      REVIEWED_REDSTONE_PUSH_FEEDS.filter(
        (feed) => feed.chainId === 8453 && (feed.feedName === 'USDC' || feed.feedName === 'cbBTC')
      ).map((feed) => feed.address.toLowerCase())
    );
    let baseAttempts = 0;
    const fetchMock = installFetch((_url, init) => {
      const calls = JSON.parse(String(init?.body)) as BatchCall[];
      const chainId = inferBatchChainId(calls);
      if (chainId === null) return jsonResponse([]);
      const response = buildBatchResponse(calls, { nowSeconds, chainId }).map((entry) =>
        entry.id === 'chainId' ? { ...entry, result: `0x${chainId.toString(16)}` } : entry
      );
      if (chainId === 8453) {
        baseAttempts += 1;
        if (baseAttempts === 1) {
          return jsonResponse(
            response.map((entry) =>
              rateLimitedFeeds.has(entry.id.split(':')[0]!)
                ? { jsonrpc: '2.0', id: entry.id, error: { code: -32007, message: 'rate limited' } }
                : entry
            )
          );
        }
      }
      return jsonResponse(response);
    });

    const result = await collectRedstonePushForwardOnlyFeedRegistrySnapshot({ nowMs });
    expect(baseAttempts).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(7);
    expect(result.activeRows).toHaveLength(REVIEWED_REDSTONE_PUSH_FEEDS.length);
    expect(result.excludedCandidates).toHaveLength(0);
  });

  it('marks a chain source_unavailable when every reviewed endpoint fails', async () => {
    const nowMs = Date.parse('2026-12-23T18:00:00.000Z');
    const nowSeconds = Math.floor(nowMs / 1000);
    installFetch((url, init) => {
      if (url.includes('base')) {
        return Promise.reject(new Error('base rpc unavailable'));
      }
      const calls = JSON.parse(String(init?.body)) as BatchCall[];
      const chainId = inferBatchChainId(calls);
      if (chainId === null) return jsonResponse([]);
      return jsonResponse(
        buildBatchResponse(calls, { nowSeconds, chainId }).map((entry) =>
          entry.id === 'chainId' ? { ...entry, result: `0x${chainId.toString(16)}` } : entry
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
