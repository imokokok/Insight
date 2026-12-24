import { encodeFunctionResult, parseAbi } from 'viem';

import {
  attachTwapUsdReferences,
  collectTwapTokenForwardOnlyFeedRegistrySnapshot,
  computeTwapRateE8,
} from '../twapTokenForwardOnlyFeedRegistrySource';

jest.mock('@/lib/oracles/services/chainlinkDataSources/rpcConfig', () => ({
  CHAINLINK_RPC_CONFIG: {
    1: { endpoints: ['https://ethereum.test.invalid'] },
    56: { endpoints: ['https://bnb.test.invalid'] },
  },
}));

const abi = parseAbi([
  'function token0() view returns(address)',
  'function token1() view returns(address)',
  'function factory() view returns(address)',
  'function fee() view returns(uint24)',
  'function liquidity() view returns(uint128)',
  'function observe(uint32[]) view returns(int56[],uint160[])',
]);

const pools = {
  56: [
    ['0x55d398326f99059ff775485246999027b3197955', '0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c'],
    ['0x77734e70b6e88b4d82fe632a168edf6e700912b6', '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c'],
  ],
  1: [
    ['0x2260fac5e5542a773aa44fbcfedf7c193bc2c599', '0x73e0c0d45e048d25fc26fa3159b0aa04bfa4db98'],
    ['0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', '0xcd5fe23c85820f7b72d0926fc9b05b43e359b7ee'],
    ['0xae78736cd615f374d3085123a210448e74fc6393', '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2'],
  ],
} as const;

function mockRpc(blockMs: number, mismatched = false) {
  return jest.fn(async (url: string, init?: RequestInit) => {
    const chain = url.includes('bnb') ? 56 : 1;
    const calls = JSON.parse(String(init?.body)) as Array<{ id: string }>;
    const response = calls.map(({ id }) => {
      if (id === 'chain') return { jsonrpc: '2.0', id, result: '0x' + chain.toString(16) };
      if (id.startsWith('twap-header-'))
        return {
          jsonrpc: '2.0',
          id,
          result: { number: '0x123', timestamp: '0x' + Math.floor(blockMs / 1000).toString(16) },
        };
      const [index, method] = id.split('-');
      const pair = pools[chain][Number(index)];
      let result: `0x${string}`;
      switch (method) {
        case 'token0':
          result = encodeFunctionResult({
            abi,
            functionName: 'token0',
            result: (mismatched
              ? '0x0000000000000000000000000000000000000001'
              : pair[0]) as `0x${string}`,
          });
          break;
        case 'token1':
          result = encodeFunctionResult({ abi, functionName: 'token1', result: pair[1] });
          break;
        case 'factory':
          result = encodeFunctionResult({
            abi,
            functionName: 'factory',
            result:
              chain === 56
                ? '0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865'
                : '0x1f98431c8ad98523631ae4a59f267346ea31f984',
          });
          break;
        case 'fee':
          result = encodeFunctionResult({
            abi,
            functionName: 'fee',
            result: chain === 56 || Number(index) === 1 ? 500 : 100,
          });
          break;
        case 'liquidity':
          result = encodeFunctionResult({ abi, functionName: 'liquidity', result: 1000000n });
          break;
        default:
          result = encodeFunctionResult({
            abi,
            functionName: 'observe',
            result: [
              [0n, 0n],
              [0n, 1800n << 100n],
            ],
          });
      }
      return { jsonrpc: '2.0', id, result };
    });
    const bytes = new TextEncoder().encode(JSON.stringify(response));
    let delivered = false;
    return {
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          read: async () => {
            if (delivered) return { done: true };
            delivered = true;
            return { done: false, value: bytes };
          },
          cancel: async () => undefined,
        }),
      },
    } as unknown as Response;
  });
}

describe('V3 pool TWAP references', () => {
  const originalFetch = globalThis.fetch;
  beforeAll(() =>
    Object.defineProperty(globalThis, 'fetch', {
      value: jest.fn(),
      configurable: true,
      writable: true,
    })
  );
  afterEach(() => jest.restoreAllMocks());
  afterAll(() =>
    Object.defineProperty(globalThis, 'fetch', {
      value: originalFetch,
      configurable: true,
      writable: true,
    })
  );

  it('uses the correct orientation and floors negative mean ticks', () => {
    expect(computeTwapRateE8([0n, 0n], 18, 18, true)).toBe('100000000');
    expect(computeTwapRateE8([0n, -1n], 18, 18, true)).toBe('99990001');
    expect(computeTwapRateE8([0n, -1n], 18, 18, false)).toBe('100010000');
    expect(computeTwapRateE8([0n, 2_000_000_000n], 18, 18, true)).toBeNull();
    expect(computeTwapRateE8([0n], 18, 18, true)).toBeNull();
  });

  it('batches by chain, verifies pool identities and retains pair units', async () => {
    const nowMs = Date.now();
    const fetchMock = mockRpc(nowMs - 10_000);
    jest.spyOn(globalThis, 'fetch').mockImplementation(fetchMock as typeof fetch);
    const result = await collectTwapTokenForwardOnlyFeedRegistrySnapshot({ nowMs });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(result.activeRows.map((row) => row.projection.symbol)).toEqual([
      'BTCB/USDT.RR',
      'ASBNB/WBNB.RR',
      'KBTC/WBTC.RR',
      'WEETH/WETH.RR',
      'RETH/WETH.RR',
    ]);
    expect(result.excludedCandidates).toHaveLength(0);
    expect(result.observations).toHaveLength(0);
    attachTwapUsdReferences(
      result.activeRows,
      [
        {
          providerId: 'chainlink',
          networkId: 'evm:56',
          naturalKey: 'bnb-feed',
          symbol: 'BNB/USD',
          source: 'chainlink-reviewed-aggregator',
          priceE8: '50000000000',
          sourceTimestampMs: nowMs - 1000,
          observedAtMs: nowMs,
          ttlMs: 60_000,
          sourceTimestampIsOracleUpdate: true,
        },
      ],
      nowMs
    );
    expect(result.activeRows[1].projection.metadata).toMatchObject({
      derivedUsdReference: {
        symbol: 'ASBNB/USD',
        priceE8: '50000000000',
        countsAsIndependentPrice: false,
      },
    });
    expect(result.activeRows[2].projection.metadata).not.toHaveProperty('derivedUsdReference');
  });

  it('excludes stale blocks and mismatched pools', async () => {
    const nowMs = Date.now();
    jest.spyOn(globalThis, 'fetch').mockImplementation(mockRpc(nowMs - 200_000) as typeof fetch);
    const stale = await collectTwapTokenForwardOnlyFeedRegistrySnapshot({ nowMs });
    expect(stale.activeRows).toHaveLength(0);
    expect(stale.excludedCandidates).toHaveLength(5);
    jest.mocked(fetch).mockImplementation(mockRpc(nowMs - 1000, true) as typeof fetch);
    const mismatched = await collectTwapTokenForwardOnlyFeedRegistrySnapshot({ nowMs });
    expect(mismatched.activeRows).toHaveLength(0);
  });
});
