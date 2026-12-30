import { encodeFunctionResult, keccak256, parseAbi } from 'viem';

import {
  REVIEWED_UNISWAP_V3_PUBLIC_PROFILE_IDS,
  assertUniswapV3MarketProfile,
  getUniswapV3MarketSnapshot,
  reviewedUniswapV3PublicProfile,
  uniswapV3ArithmeticMeanTick,
  uniswapV3Token1PerToken0FromTick,
  UniswapV3MarketRpcClient,
  type UniswapV3MarketProfile,
} from '../uniswapV3Market';

const baseProfile: UniswapV3MarketProfile = {
  id: 'example-uniswap-v3-token-usdc',
  chainId: 8453,
  venue: 'uniswap-v3',
  market: 'TOKEN/USDC',
  factory: '0x33128a8fC17869897dcE68Ed026d694621f6FDfD',
  quoterV2: '0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a',
  pool: '0x0000000000000000000000000000000000000001',
  token0: { address: '0x0000000000000000000000000000000000000002', symbol: 'TOKEN', decimals: 18 },
  token1: { address: '0x0000000000000000000000000000000000000003', symbol: 'USDC', decimals: 6 },
  feeTier: 3_000,
  twapWindowSeconds: 900,
  quoteAmountsToken0: [1, 1_000],
  rpcEndpoints: ['https://example.invalid'],
  maxSourceAgeSeconds: 120,
  cacheTtlMs: 10_000,
};

const factoryAbi = parseAbi(['function getPool(address,address,uint24) view returns (address)']);
const poolAbi = parseAbi([
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function fee() view returns (uint24)',
  'function liquidity() view returns (uint128)',
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)',
]);
const erc20Abi = parseAbi(['function balanceOf(address) view returns (uint256)']);
const quoterAbi = parseAbi([
  'function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)',
]);

const fixtureRuntimeCode = {
  factory: '0x60016000',
  quoter: '0x60026000',
  pool: '0x60036000',
} as const;

class FixtureRpc extends UniswapV3MarketRpcClient {
  private quoteCalls = 0;

  constructor() {
    super(baseProfile.chainId, baseProfile.rpcEndpoints);
  }

  override async getBlockNumber(): Promise<bigint> {
    return 123n;
  }

  override async getBlock(): Promise<{ number: bigint; hash: `0x${string}`; timestamp: number }> {
    return {
      number: 123n,
      hash: '0x1111111111111111111111111111111111111111111111111111111111111111',
      timestamp: Math.floor(Date.now() / 1000),
    };
  }

  override async getCode(address: `0x${string}`): Promise<`0x${string}`> {
    if (address.toLowerCase() === baseProfile.factory.toLowerCase())
      return fixtureRuntimeCode.factory;
    if (address.toLowerCase() === baseProfile.quoterV2.toLowerCase())
      return fixtureRuntimeCode.quoter;
    if (address.toLowerCase() === baseProfile.pool.toLowerCase()) return fixtureRuntimeCode.pool;
    throw new Error(`Unexpected fixture code request ${address}`);
  }

  override async call(_to: `0x${string}`, data: `0x${string}`): Promise<`0x${string}`> {
    switch (data.slice(0, 10)) {
      case '0x1698ee82':
        return encodeFunctionResult({
          abi: factoryAbi,
          functionName: 'getPool',
          result: baseProfile.pool,
        });
      case '0x0dfe1681':
        return encodeFunctionResult({
          abi: poolAbi,
          functionName: 'token0',
          result: baseProfile.token0.address,
        });
      case '0xd21220a7':
        return encodeFunctionResult({
          abi: poolAbi,
          functionName: 'token1',
          result: baseProfile.token1.address,
        });
      case '0xddca3f43':
        return encodeFunctionResult({ abi: poolAbi, functionName: 'fee', result: 3_000 });
      case '0x1a686502':
        return encodeFunctionResult({
          abi: poolAbi,
          functionName: 'liquidity',
          result: 1_000_000n,
        });
      case '0x3850c7bd':
        return encodeFunctionResult({
          abi: poolAbi,
          functionName: 'slot0',
          result: [79228162514264337593543950336n, 0, 0, 2, 2, 0, true],
        });
      case '0x883bdbfd':
        return encodeFunctionResult({
          abi: poolAbi,
          functionName: 'observe',
          result: [
            [0n, 0n],
            [0n, 0n],
          ],
        });
      case '0x70a08231':
        return encodeFunctionResult({
          abi: erc20Abi,
          functionName: 'balanceOf',
          result: 2_000_000n,
        });
      case '0xc6a5026a': {
        const amountOut = this.quoteCalls++ === 0 ? 1_000_000n : 990_000_000n;
        return encodeFunctionResult({
          abi: quoterAbi,
          functionName: 'quoteExactInputSingle',
          result: [amountOut, 0n, 1, 100_000n],
        });
      }
      default:
        throw new Error(`Unexpected fixture call selector ${data.slice(0, 10)}`);
    }
  }
}

describe('shared Uniswap V3 market evidence primitives', () => {
  it('keeps negative arithmetic-mean ticks aligned with Uniswap floor division', () => {
    expect(uniswapV3ArithmeticMeanTick(0n, -283_347_001n, 900)).toBe(-314_831);
  });

  it('calculates a token1-per-token0 price from each profile decimal scale', () => {
    expect(uniswapV3Token1PerToken0FromTick(-314_841, 18, 6)).toBeCloseTo(0.0212477391, 10);
    expect(uniswapV3Token1PerToken0FromTick(0, 6, 6)).toBe(1);
  });

  it('admits a reviewed Base profile without inheriting another profile identity', () => {
    expect(() => assertUniswapV3MarketProfile(baseProfile)).not.toThrow();
  });

  it('admits every reviewed public profile with checksummed addresses', () => {
    for (const id of REVIEWED_UNISWAP_V3_PUBLIC_PROFILE_IDS) {
      expect(() => assertUniswapV3MarketProfile(reviewedUniswapV3PublicProfile(id))).not.toThrow();
    }
  });

  it('pins the Ethereum and Arbitrum profiles to the deployed QuoterV2 contract', () => {
    // This is the canonical checksummed deployment. A case-only "checksum fix"
    // previously changed hex digits (bf -> ff, B -> b) and left every
    // Ethereum/Arbitrum quote failing the runtime-code identity check.
    for (const id of [
      'ethereum-uniswap-v3-usdc-weth-3000',
      'ethereum-uniswap-v3-usdc-usdt-100',
      'arbitrum-uniswap-v3-weth-usdc-500',
    ] as const) {
      expect(reviewedUniswapV3PublicProfile(id).quoterV2).toBe(
        '0x61fFE014bA17989E743c5F6cB21bF9697530B21e'
      );
    }
  });

  it('rejects a profile whose token metadata cannot identify two assets', () => {
    expect(() =>
      assertUniswapV3MarketProfile({
        ...baseProfile,
        token1: { ...baseProfile.token0 },
      })
    ).toThrow('reuses one token address');
  });

  it('returns a block-pinned snapshot with generic profile labels and an exact quote ladder', async () => {
    const snapshot = await getUniswapV3MarketSnapshot(baseProfile, {
      rpc: new FixtureRpc(),
      nowMs: Date.now(),
    });

    expect(snapshot).toMatchObject({
      chainId: 8453,
      market: 'TOKEN/USDC',
      venue: 'uniswap-v3',
      block: { number: '123' },
      contracts: { pool: baseProfile.pool },
      poolBalances: { token0: 0.000000000002, token1: 2 },
    });
    expect(snapshot.quotes[0]).toMatchObject({ amountIn: 1, amountOut: 1, priceImpactBps: 0 });
    expect(snapshot.quotes[1]).toMatchObject({ amountIn: 1_000, amountOut: 990 });
    expect(snapshot.quotes[1]?.priceImpactBps).toBeCloseTo(100, 8);
  });

  it('re-verifies a configured factory, quoter, and pool code identity at the pinned block', async () => {
    const profile: UniswapV3MarketProfile = {
      ...baseProfile,
      codeIdentity: {
        factory: keccak256(fixtureRuntimeCode.factory),
        quoterV2: keccak256(fixtureRuntimeCode.quoter),
        pool: keccak256(fixtureRuntimeCode.pool),
      },
    };
    const snapshot = await getUniswapV3MarketSnapshot(profile, {
      rpc: new FixtureRpc(),
      nowMs: Date.now(),
    });
    expect(snapshot.contracts.codeIdentity).toEqual(profile.codeIdentity);

    await expect(
      getUniswapV3MarketSnapshot(
        {
          ...profile,
          id: 'bad-code',
          codeIdentity: { ...profile.codeIdentity, pool: `0x${'00'.repeat(32)}` },
        },
        { rpc: new FixtureRpc(), nowMs: Date.now() }
      )
    ).rejects.toThrow('runtime code');
  });

  it('rejects an unordered quote ladder before it can distort price-impact evidence', () => {
    expect(() =>
      assertUniswapV3MarketProfile({ ...baseProfile, quoteAmountsToken0: [1_000, 1] })
    ).toThrow('invalid numeric configuration');
  });

  it('admits exact base-unit quote amounts for a transaction-bound pre-trade read', () => {
    expect(() =>
      assertUniswapV3MarketProfile({
        ...baseProfile,
        id: 'example-exact-input',
        quoteAmountsToken0: undefined,
        quoteAmountsToken0Raw: [1_234_567_890_123_456_789n],
      })
    ).not.toThrow();
  });

  it('rejects values that do not fit the Uniswap ABI integer fields', () => {
    expect(() => assertUniswapV3MarketProfile({ ...baseProfile, feeTier: 2 ** 24 })).toThrow(
      'invalid numeric configuration'
    );
    expect(() =>
      assertUniswapV3MarketProfile({ ...baseProfile, twapWindowSeconds: 2 ** 32 })
    ).toThrow('invalid numeric configuration');
  });
});

describe('Uniswap V3 RPC abort bridging', () => {
  type FetchHost = { fetch?: typeof fetch };
  const fetchHost = globalThis as FetchHost;
  const originalFetch = fetchHost.fetch;

  afterEach(() => {
    fetchHost.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('bridges an already-aborted caller signal without AbortSignal.any', async () => {
    const seen: AbortSignal[] = [];
    fetchHost.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.signal).toBeDefined();
      seen.push(init!.signal as AbortSignal);
      return {
        ok: false,
        status: 499,
      } as unknown as Response;
    }) as typeof fetch;
    const client = new UniswapV3MarketRpcClient(8453, ['https://example.invalid']);
    const aborted = AbortSignal.abort();

    await expect(client.getChainId(aborted)).rejects.toThrow('unavailable');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.aborted).toBe(true);
  });

  it('aborts in-flight reads when the caller signal fires', async () => {
    let boundSignal: AbortSignal | undefined;
    fetchHost.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      boundSignal = init?.signal as AbortSignal;
      // A real fetch rejects immediately when handed an already-aborted signal.
      if (boundSignal!.aborted) throw new Error('aborted');
      return new Promise<Response>((_resolve, reject) => {
        boundSignal!.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }) as typeof fetch;
    const client = new UniswapV3MarketRpcClient(8453, ['https://example.invalid']);
    const controller = new AbortController();
    const pending = client.getChainId(controller.signal);
    controller.abort();

    await expect(pending).rejects.toThrow('unavailable');
    expect(boundSignal?.aborted).toBe(true);
  });
});

describe('Uniswap V3 RPC bounded retry', () => {
  type FetchHost = { fetch?: typeof fetch };
  const fetchHost = globalThis as FetchHost;
  const originalFetch = fetchHost.fetch;

  afterEach(() => {
    fetchHost.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  const rpcResult = (result: string) =>
    ({ ok: true, json: async () => ({ jsonrpc: '2.0', id: 1, result }) }) as unknown as Response;

  it('recovers from a transient HTTP failure on a later attempt', async () => {
    let calls = 0;
    fetchHost.fetch = (async () => {
      calls += 1;
      return calls < 3 ? ({ ok: false, status: 503 } as unknown as Response) : rpcResult('0x2105');
    }) as typeof fetch;
    const client = new UniswapV3MarketRpcClient(8453, ['https://example.invalid']);

    await expect(client.getChainId()).resolves.toBe(8453);
    expect(calls).toBe(3);
  });

  it('recovers from a transient JSON-RPC error response', async () => {
    let calls = 0;
    fetchHost.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: true,
          json: async () => ({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'busy' } }),
        } as unknown as Response;
      }
      return rpcResult('0x2105');
    }) as typeof fetch;
    const client = new UniswapV3MarketRpcClient(8453, ['https://example.invalid']);

    await expect(client.getChainId()).resolves.toBe(8453);
    expect(calls).toBe(2);
  });

  it('recovers from HTTP 429 rate limiting with a longer backoff', async () => {
    let calls = 0;
    fetchHost.fetch = (async () => {
      calls += 1;
      return calls === 1
        ? ({ ok: false, status: 429 } as unknown as Response)
        : rpcResult('0x2105');
    }) as typeof fetch;
    const client = new UniswapV3MarketRpcClient(8453, ['https://example.invalid']);

    await expect(client.getChainId()).resolves.toBe(8453);
    expect(calls).toBe(2);
  });

  it('stays fail-closed after the bounded retry budget is exhausted', async () => {
    let calls = 0;
    fetchHost.fetch = (async () => {
      calls += 1;
      return { ok: false, status: 503 } as unknown as Response;
    }) as typeof fetch;
    const client = new UniswapV3MarketRpcClient(8453, ['https://example.invalid']);

    await expect(client.getChainId()).rejects.toThrow('unavailable');
    expect(calls).toBe(5);
  });

  it('does not retry once the caller signal aborts', async () => {
    let calls = 0;
    const controller = new AbortController();
    fetchHost.fetch = (async () => {
      calls += 1;
      controller.abort();
      return { ok: false, status: 503 } as unknown as Response;
    }) as typeof fetch;
    const client = new UniswapV3MarketRpcClient(8453, ['https://example.invalid']);

    await expect(client.getChainId(controller.signal)).rejects.toThrow('unavailable');
    expect(calls).toBe(1);
  });

  it('serializes concurrent calls so a snapshot fan-out cannot burst the endpoint', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    fetchHost.fetch = (async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return rpcResult('0x2105');
    }) as typeof fetch;
    const client = new UniswapV3MarketRpcClient(8453, ['https://example.invalid']);

    await Promise.all(Array.from({ length: 12 }, () => client.getChainId()));
    expect(maxInFlight).toBe(1);
  });

  it('coalesces a snapshot fan-out into one JSON-RPC batch request', async () => {
    let fetchCalls = 0;
    let batchBody: Array<{ id: number; method: string }> = [];
    fetchHost.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls += 1;
      const body = JSON.parse(String(init?.body)) as Array<{ id: number; method: string }>;
      batchBody = body;
      return {
        ok: true,
        json: async () => body.map((call) => ({ jsonrpc: '2.0', id: call.id, result: '0x2105' })),
      } as unknown as Response;
    }) as typeof fetch;
    const client = new UniswapV3MarketRpcClient(8453, ['https://example.invalid']);

    const results = await Promise.all(Array.from({ length: 12 }, () => client.getChainId()));
    expect(fetchCalls).toBe(1);
    expect(batchBody).toHaveLength(12);
    expect(results.every((chainId) => chainId === 8453)).toBe(true);
  });

  it('falls back to single requests when the endpoint rejects a batch', async () => {
    let fetchCalls = 0;
    fetchHost.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls += 1;
      const body = JSON.parse(String(init?.body)) as unknown;
      if (Array.isArray(body)) return { ok: false, status: 405 } as unknown as Response;
      return rpcResult('0x2105');
    }) as typeof fetch;
    const client = new UniswapV3MarketRpcClient(8453, ['https://example.invalid']);

    const results = await Promise.all(Array.from({ length: 3 }, () => client.getChainId()));
    expect(results.every((chainId) => chainId === 8453)).toBe(true);
    expect(fetchCalls).toBeGreaterThan(1);
  });
});
