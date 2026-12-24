import { encodeFunctionResult } from 'viem';

import { collectChainlinkForwardOnlyFeedRegistrySnapshot } from '../chainlinkForwardOnlyFeedRegistrySource';

const mockReviewedFeeds = jest.fn();
jest.mock('@/lib/oracles/constants/reviewedFeedCatalog', () => ({
  REVIEWED_CHAINLINK_CHAIN_IDS: [1],
  resolveReviewedChainlinkFeedSet: () => mockReviewedFeeds(),
}));
jest.mock('@/lib/oracles/services/chainlinkDataSources/rpcConfig', () => ({
  CHAINLINK_RPC_CONFIG: {
    1: { endpoints: ['https://rpc.test.invalid'], chainId: 1, name: 'Ethereum' },
  },
}));

const ABI_DESCRIPTION = [
  { type: 'function', name: 'description', outputs: [{ type: 'string' }] },
] as const;
const ABI_DECIMALS = [
  { type: 'function', name: 'decimals', outputs: [{ type: 'uint8' }] },
] as const;
const ABI_ROUND = [
  {
    type: 'function',
    name: 'latestRoundData',
    outputs: [
      { name: 'roundId', type: 'uint80' },
      { name: 'answer', type: 'int256' },
      { name: 'startedAt', type: 'uint256' },
      { name: 'updatedAt', type: 'uint256' },
      { name: 'answeredInRound', type: 'uint80' },
    ],
  },
] as const;

function batchResponse(
  calls: Array<{ id: string }>,
  description: string,
  updatedAt: number,
  decimals = 8,
  answer = 50_000_000_000n
) {
  const byMethod = (id: string) => id.split(':').at(-1);
  return calls.map((call) => {
    const method = byMethod(call.id);
    let result: `0x${string}`;
    if (method === 'description') {
      result = encodeFunctionResult({
        abi: ABI_DESCRIPTION,
        functionName: 'description',
        result: description,
      });
    } else if (method === 'decimals') {
      result = encodeFunctionResult({
        abi: ABI_DECIMALS,
        functionName: 'decimals',
        result: decimals,
      });
    } else {
      result = encodeFunctionResult({
        abi: ABI_ROUND,
        functionName: 'latestRoundData',
        result: [1n, answer, BigInt(updatedAt - 10), BigInt(updatedAt), 1n],
      });
    }
    return { jsonrpc: '2.0', id: call.id, result };
  });
}

function singleCallResponse(call: { id: string }, description: string, updatedAt: number) {
  return batchResponse([call], description, updatedAt)[0];
}

function jsonResponse(payload: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  let delivered = false;
  return {
    ok: true,
    status: 200,
    headers: new Map<string, string>(),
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

describe('collectChainlinkForwardOnlyFeedRegistrySnapshot', () => {
  const nowMs = Date.parse('2026-12-23T06:00:00.000Z');
  const nowSeconds = Math.floor(nowMs / 1000);

  beforeEach(() => {
    mockReviewedFeeds.mockReturnValue([
      {
        chainId: 1,
        symbol: 'CBBTC',
        quote: 'USD',
        proxyAddress: '0x0000000000000000000000000000000000000001' as const,
        decimals: 8,
        category: 'crypto',
        heartbeat: 3600,
      },
      {
        chainId: 1,
        symbol: 'STALE',
        quote: 'USD',
        proxyAddress: '0x0000000000000000000000000000000000000002' as const,
        decimals: 8,
        category: 'crypto',
        heartbeat: 60,
      },
    ]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('honors the reviewed deployment freshness bound', async () => {
    mockReviewedFeeds.mockReturnValue([
      {
        chainId: 1,
        symbol: 'USDG',
        quote: 'USD',
        proxyAddress: '0x0000000000000000000000000000000000000001',
        decimals: 8,
        category: 'stablecoin',
        heartbeat: 86_400,
        maxAgeSeconds: 86_400,
      },
    ]);
    const fetchMock = jest.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (body.method === 'eth_chainId') {
        return jsonResponse({ jsonrpc: '2.0', id: body.id, result: '0x1' });
      }
      return jsonResponse(batchResponse(body, 'USDG / USD', nowSeconds - 86_401));
    });
    Object.defineProperty(globalThis, 'fetch', { value: fetchMock, configurable: true });
    await expect(collectChainlinkForwardOnlyFeedRegistrySnapshot({ nowMs })).rejects.toThrow(
      'No currently verifiable Chainlink feed'
    );
  });

  it('preserves the quote unit and custom description for a reference rate', async () => {
    mockReviewedFeeds.mockReturnValue([
      {
        chainId: 1,
        symbol: 'WSTHYPE',
        quote: 'STHYPE',
        proxyAddress: '0x0000000000000000000000000000000000000001',
        decimals: 18,
        category: 'crypto',
        heartbeat: 3600,
        expectedDescription: 'WSTHYPE / STHYPE Exchange Rate',
        quoteType: 'exchange-rate',
      },
    ]);
    const fetchMock = jest.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (body.method === 'eth_chainId') {
        return jsonResponse({ jsonrpc: '2.0', id: body.id, result: '0x1' });
      }
      return jsonResponse(
        batchResponse(
          body,
          'WSTHYPE / STHYPE Exchange Rate',
          nowSeconds - 10,
          18,
          1_250_000_000_000_000_000n
        )
      );
    });
    Object.defineProperty(globalThis, 'fetch', { value: fetchMock, configurable: true });
    const result = await collectChainlinkForwardOnlyFeedRegistrySnapshot({ nowMs });
    expect(result.activeRows[0].projection).toMatchObject({
      symbol: 'WSTHYPE/STHYPE',
      metadata: { base: 'WSTHYPE', quote: 'STHYPE', quoteType: 'exchange-rate' },
    });
    expect(result.activeRows[0].projection.metadata).not.toHaveProperty('derivedUsdReference');
    expect(result.observations[0]).toMatchObject({
      symbol: 'WSTHYPE/STHYPE',
      priceE8: '125000000',
    });
  });

  it('adds a non-independent USD reference using a fresh same-chain base feed', async () => {
    mockReviewedFeeds.mockReturnValue([
      {
        chainId: 1,
        symbol: 'SOLVBTC',
        quote: 'BTC',
        proxyAddress: '0x0000000000000000000000000000000000000001',
        decimals: 8,
        category: 'crypto',
        heartbeat: 3600,
        quoteType: 'exchange-rate',
      },
      {
        chainId: 1,
        symbol: 'BTC',
        quote: 'USD',
        proxyAddress: '0x0000000000000000000000000000000000000002',
        decimals: 8,
        category: 'crypto',
        heartbeat: 3600,
      },
    ]);
    const fetchMock = jest.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (body.method === 'eth_chainId') {
        return jsonResponse({ jsonrpc: '2.0', id: body.id, result: '0x1' });
      }
      return jsonResponse(
        body.map((call: { id: string }) => {
          const rate = call.id.includes('0000000000000000000000000000000000000001');
          return batchResponse(
            [call],
            rate ? 'SOLVBTC / BTC' : 'BTC / USD',
            nowSeconds - 10,
            8,
            rate ? 99_000_000n : 5_000_000_000_000n
          )[0];
        })
      );
    });
    Object.defineProperty(globalThis, 'fetch', { value: fetchMock, configurable: true });
    const result = await collectChainlinkForwardOnlyFeedRegistrySnapshot({ nowMs });
    expect(result.activeRows[0].projection).toMatchObject({
      symbol: 'SOLVBTC/BTC',
      metadata: {
        derivedUsdReference: {
          symbol: 'SOLVBTC/USD',
          priceE8: '4950000000000',
          countsAsIndependentPrice: false,
          baseFeedAddress: '0x0000000000000000000000000000000000000002',
        },
      },
    });
    expect(result.observations).toHaveLength(2);
  });

  it('registers a calculated MaticX price without emitting an independent price observation', async () => {
    mockReviewedFeeds.mockReturnValue([
      {
        chainId: 1,
        symbol: 'MATICX',
        quote: 'USD',
        proxyAddress: '0x0000000000000000000000000000000000000001',
        decimals: 8,
        category: 'crypto',
        heartbeat: 3600,
        expectedDescription: 'Calculated MaticX / USD',
        priceMethod: 'calculated',
      },
    ]);
    const fetchMock = jest.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (body.method === 'eth_chainId') {
        return jsonResponse({ jsonrpc: '2.0', id: body.id, result: '0x1' });
      }
      return jsonResponse(batchResponse(body, 'Calculated MaticX / USD', nowSeconds - 10));
    });
    Object.defineProperty(globalThis, 'fetch', { value: fetchMock, configurable: true });
    const result = await collectChainlinkForwardOnlyFeedRegistrySnapshot({ nowMs });
    expect(result.activeRows[0].projection).toMatchObject({
      symbol: 'MATICX/USD',
      metadata: { quoteType: 'calculated-price', countsAsIndependentPrice: false },
    });
    expect(result.observations).toHaveLength(0);
  });

  it('verifies description casing, decimals and freshness, and records exact evidence', async () => {
    const fetchMock = jest.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (!Array.isArray(body) && body.method === 'eth_chainId') {
        return jsonResponse({ jsonrpc: '2.0', id: body.id, result: '0x1' });
      }
      return jsonResponse(
        body.map((call: { id: string }) => {
          const isFresh = call.id.includes('0000000000000000000000000000000000000001');
          return singleCallResponse(
            call,
            isFresh ? 'cbBTC / USD' : 'STALE / USD',
            nowSeconds - (isFresh ? 10 : 10_000)
          );
        })
      );
    });
    Object.defineProperty(globalThis, 'fetch', { value: fetchMock, configurable: true });

    const result = await collectChainlinkForwardOnlyFeedRegistrySnapshot({ nowMs });
    // One eth_chainId call plus one grouped JSON-RPC batch for both feeds.
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.activeRows).toHaveLength(1);
    expect(result.excludedCandidates).toEqual([
      {
        providerId: 'chainlink',
        networkId: 'evm:1',
        naturalKey: '0x0000000000000000000000000000000000000002',
        reasonCode: 'stale_or_unusable',
      },
    ]);
    expect(result.activeRows[0].projection).toMatchObject({
      provider: 'chainlink',
      symbol: 'CBBTC/USD',
      chain_id: 1,
      address: '0x0000000000000000000000000000000000000001',
      is_active: true,
    });
    expect((result.activeRows[0].projection.metadata as Record<string, unknown>).description).toBe(
      'cbBTC / USD'
    );
    expect(result.observations[0]).toMatchObject({
      providerId: 'chainlink',
      priceE8: '50000000000',
      sourceTimestampIsOracleUpdate: true,
    });
    expect(result.evidence.responseBytes?.byteLength).toBeGreaterThan(0);
  });

  it('projects pinned exchange-rate feeds as reference rates, never USD', async () => {
    mockReviewedFeeds.mockReturnValue([
      {
        chainId: 1,
        symbol: 'RSETH',
        quote: 'ETH',
        proxyAddress: '0x0000000000000000000000000000000000000003' as const,
        decimals: 8,
        category: 'reference-rate',
        heartbeat: 86400,
        quoteType: 'exchange-rate',
        expectedDescription: 'rsETH / ETH Exchange Rate',
        attributeType: 'exchange_rate',
      },
    ]);
    const fetchMock = jest.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (body.method === 'eth_chainId') {
        return jsonResponse({ jsonrpc: '2.0', id: body.id, result: '0x1' });
      }
      return jsonResponse(batchResponse(body, 'rsETH / ETH Exchange Rate', nowSeconds - 10));
    });
    Object.defineProperty(globalThis, 'fetch', { value: fetchMock, configurable: true });

    const result = await collectChainlinkForwardOnlyFeedRegistrySnapshot({ nowMs });
    expect(result.activeRows).toHaveLength(1);
    expect(result.activeRows[0].projection).toMatchObject({
      provider: 'chainlink',
      symbol: 'RSETH/ETH',
      category: 'reference-rate',
      source: 'chainlink-reviewed-rate-aggregator',
      is_active: true,
      metadata: {
        base: 'RSETH',
        quote: 'ETH',
        quoteType: 'exchange-rate',
        attributeType: 'exchange_rate',
        description: 'rsETH / ETH Exchange Rate',
      },
    });
    expect(result.observations[0]).toMatchObject({
      providerId: 'chainlink',
      symbol: 'RSETH/ETH',
      source: 'chainlink-reviewed-rate-aggregator',
      sourceTimestampIsOracleUpdate: true,
    });
  });

  it('excludes rate feeds whose on-chain description does not match the pinned identity', async () => {
    mockReviewedFeeds.mockReturnValue([
      {
        chainId: 1,
        symbol: 'CBBTC',
        quote: 'USD',
        proxyAddress: '0x0000000000000000000000000000000000000001' as const,
        decimals: 8,
        category: 'crypto',
        heartbeat: 3600,
        quoteType: 'price',
      },
      {
        chainId: 1,
        symbol: 'RSETH',
        quote: 'ETH',
        proxyAddress: '0x0000000000000000000000000000000000000004' as const,
        decimals: 8,
        category: 'reference-rate',
        heartbeat: 86400,
        quoteType: 'exchange-rate',
        expectedDescription: 'rsETH / ETH Exchange Rate',
        attributeType: 'exchange_rate',
      },
    ]);
    const fetchMock = jest.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      if (!Array.isArray(body) && body.method === 'eth_chainId') {
        return jsonResponse({ jsonrpc: '2.0', id: body.id, result: '0x1' });
      }
      return jsonResponse(
        body.map((call: { id: string }) => {
          const isUsd = call.id.includes('0000000000000000000000000000000000000001');
          return singleCallResponse(call, isUsd ? 'cbBTC / USD' : 'RSETH / USD', nowSeconds - 10);
        })
      );
    });
    Object.defineProperty(globalThis, 'fetch', { value: fetchMock, configurable: true });

    const result = await collectChainlinkForwardOnlyFeedRegistrySnapshot({ nowMs });
    expect(result.activeRows).toHaveLength(1);
    expect(result.activeRows[0].projection.symbol).toBe('CBBTC/USD');
    expect(result.excludedCandidates).toEqual([
      {
        providerId: 'chainlink',
        networkId: 'evm:1',
        naturalKey: '0x0000000000000000000000000000000000000004',
        reasonCode: 'stale_or_unusable',
      },
    ]);
  });
});
