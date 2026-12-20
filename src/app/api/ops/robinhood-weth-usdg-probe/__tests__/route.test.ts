const mockVerifyCronSecret = jest.fn();
const mockSnapshot = jest.fn();
const mockBenchmarkLeg = jest.fn();
const mockProfile = jest.fn();
const mockRpcCall = jest.fn();

jest.mock('@/lib/api/cronAuth', () => ({
  verifyCronSecret: (...args: unknown[]) => mockVerifyCronSecret(...args),
}));
jest.mock('@/lib/dex/uniswapV3Market', () => ({
  reviewedUniswapV3PublicProfile: (...args: unknown[]) => mockProfile(...args),
  getUniswapV3MarketSnapshot: (...args: unknown[]) => mockSnapshot(...args),
  UniswapV3MarketRpcClient: class {
    constructor(
      public readonly chainId: number,
      public readonly endpoints: readonly string[]
    ) {}
    async getChainId() {
      return this.chainId;
    }
    async getBlockNumber() {
      return 1n;
    }
    async getBlock() {
      return {};
    }
    async call(...args: unknown[]) {
      return mockRpcCall(...args);
    }
    async getCode() {
      return '0x';
    }
  },
}));
jest.mock('@/lib/dex/telegramDexAssessment', () => ({
  readRobinhoodUsdgBenchmarkLegForProbe: (...args: unknown[]) => mockBenchmarkLeg(...args),
}));

const request = () =>
  new Request('https://www.oracleinsight.xyz/api/ops/robinhood-weth-usdg-probe');

interface ProbeSnapshotOptions {
  rpc: {
    call(to: string, data: string, blockNumber: bigint): Promise<string>;
  };
}

function snapshotFixture() {
  return {
    chainId: 4663,
    venue: 'uniswap-v3',
    block: {
      number: '142400000',
      hash: `0x${'1'.repeat(64)}`,
      timestamp: new Date(Date.now() - 5_000).toISOString(),
    },
    sourceFreshnessSeconds: 5,
    contracts: {
      pool: '0x52e65b17fb6e5ba00ed806f37afcd2daa50271ca',
      feeTier: 100,
      codeIdentity: {
        factory: `0x${'a'.repeat(64)}`,
        quoterV2: `0x${'b'.repeat(64)}`,
        pool: `0x${'c'.repeat(64)}`,
      },
    },
    quotes: [{}, {}, {}],
  };
}

describe('GET /api/ops/robinhood-weth-usdg-probe', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockVerifyCronSecret.mockReturnValue(null);
    mockProfile.mockImplementation((id: string) => ({
      id,
      chainId: 4663,
      rpcEndpoints: ['https://rpc.mainnet.chain.robinhood.com'],
      factory: `0x${'2'.repeat(40)}`,
      pool: '0x52e65b17fb6e5ba00ed806f37afcd2daa50271ca',
      quoterV2: `0x${'3'.repeat(40)}`,
      token0: { address: `0x${'4'.repeat(40)}` },
      token1: { address: `0x${'5'.repeat(40)}` },
    }));
    mockSnapshot.mockResolvedValue(snapshotFixture());
    mockBenchmarkLeg.mockResolvedValue({
      priceUsd: 1.00009905,
      observedAt: new Date(Date.now() - 3_600_000).toISOString(),
    });
    mockRpcCall.mockResolvedValue('0x');
  });

  it('rejects unauthenticated callers before touching the evidence path', async () => {
    mockVerifyCronSecret.mockReturnValue(
      new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 })
    );
    const { GET } = await import('../route');

    const response = await GET(request());

    expect(response.status).toBe(401);
    expect(mockSnapshot).not.toHaveBeenCalled();
    expect(mockBenchmarkLeg).not.toHaveBeenCalled();
  });

  it('reports the reviewed pool identity and benchmark-leg timing only', async () => {
    const { GET } = await import('../route');

    const response = await GET(request());
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      status: 'ok',
      profile: 'robinhood-uniswap-v3-weth-usdg-100',
      chainId: 4663,
      venue: 'uniswap-v3',
      pool: '0x52e65b17fb6e5ba00ed806f37afcd2daa50271ca',
      feeTier: 100,
      codeIdentityVerified: true,
      quoteCount: 3,
      benchmarkLeg: { provider: 'chainlink-data-feeds:4663:usdg-usd' },
    });
    expect(typeof body.sourceFreshnessSeconds).toBe('number');
    const payload = JSON.stringify(body);
    expect(payload).not.toContain('priceUsd');
    expect(payload).not.toContain('quotes');
  });

  it('maps a snapshot failure to a staged unavailable code', async () => {
    mockSnapshot.mockRejectedValue(new Error('ROBINHOOD_POOL_UNAVAILABLE'));
    const { GET } = await import('../route');

    const response = await GET(request());
    expect(response.status).toBe(503);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ status: 'unavailable', code: 'ROBINHOOD_POOL_UNAVAILABLE' });
  });

  it('maps a generic snapshot failure without exposing provider error text', async () => {
    mockSnapshot.mockRejectedValue(new Error('fetch failed: unexpected upstream text'));
    const { GET } = await import('../route');

    const response = await GET(request());
    expect(response.status).toBe(503);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ status: 'unavailable', code: 'ROBINHOOD_SNAPSHOT_FAILED' });
  });

  it('passes through staged RPC codes and maps reader validation failures', async () => {
    mockSnapshot.mockRejectedValue(new Error('ROBINHOOD_RPC_QUOTE_FAILED'));
    const { GET } = await import('../route');
    const staged = await GET(request());
    expect(staged.status).toBe(503);
    expect((await staged.json()) as Record<string, unknown>).toMatchObject({
      code: 'ROBINHOOD_RPC_QUOTE_FAILED',
    });

    mockSnapshot.mockRejectedValue(
      new Error('Uniswap V3 runtime code does not match the reviewed deployment.')
    );
    const mapped = await GET(request());
    expect(mapped.status).toBe(503);
    expect((await mapped.json()) as Record<string, unknown>).toMatchObject({
      code: 'ROBINHOOD_CODE_IDENTITY_MISMATCH',
    });
  });

  it('maps each reviewed pool read to a distinct staged RPC code', async () => {
    const cases = [
      ['0x0dfe1681', 'ROBINHOOD_RPC_POOL_TOKEN0_FAILED'],
      ['0xd21220a7', 'ROBINHOOD_RPC_POOL_TOKEN1_FAILED'],
      ['0xddca3f43', 'ROBINHOOD_RPC_POOL_FEE_FAILED'],
      ['0x1a686502', 'ROBINHOOD_RPC_POOL_LIQUIDITY_FAILED'],
      ['0x3850c7bd', 'ROBINHOOD_RPC_POOL_SLOT0_FAILED'],
      ['0x883bdbfd', 'ROBINHOOD_RPC_POOL_OBSERVE_FAILED'],
      ['0xdeadbeef', 'ROBINHOOD_RPC_POOL_CALL_FAILED'],
    ] as const;
    const { GET } = await import('../route');

    for (const [selector, expectedCode] of cases) {
      mockRpcCall.mockRejectedValueOnce(new Error('upstream socket hung up unexpectedly'));
      mockSnapshot.mockImplementationOnce(
        async (_profile: unknown, options: ProbeSnapshotOptions) => {
          await options.rpc.call('0x52e65b17fb6e5ba00ed806f37afcd2daa50271ca', selector, 1n);
          return snapshotFixture();
        }
      );

      const response = await GET(request());
      expect(response.status).toBe(503);
      expect((await response.json()) as Record<string, unknown>).toMatchObject({
        status: 'unavailable',
        code: expectedCode,
      });
    }
  });

  it('maps a benchmark-leg failure to a staged unavailable code', async () => {
    mockBenchmarkLeg.mockRejectedValue(new Error('SCENARIO_SOURCE_UNAVAILABLE'));
    const { GET } = await import('../route');

    const response = await GET(request());
    expect(response.status).toBe(503);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ status: 'unavailable', code: 'SCENARIO_SOURCE_UNAVAILABLE' });
  });

  it('maps a generic benchmark-leg failure without exposing provider error text', async () => {
    mockBenchmarkLeg.mockRejectedValue(new Error('upstream socket hung up unexpectedly'));
    const { GET } = await import('../route');

    const response = await GET(request());
    expect(response.status).toBe(503);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      status: 'unavailable',
      code: 'ROBINHOOD_BENCHMARK_LEG_FAILED',
    });
  });

  it('fails closed on a stale benchmark leg', async () => {
    mockBenchmarkLeg.mockResolvedValue({
      priceUsd: 1.00009905,
      observedAt: new Date(Date.now() - 90_000_000).toISOString(),
    });
    const { GET } = await import('../route');

    const response = await GET(request());
    expect(response.status).toBe(503);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ status: 'unavailable', code: 'ROBINHOOD_BENCHMARK_LEG_STALE' });
  });
});
