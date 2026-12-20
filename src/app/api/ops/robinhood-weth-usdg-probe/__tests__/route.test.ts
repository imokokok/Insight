const mockVerifyCronSecret = jest.fn();
const mockSnapshot = jest.fn();
const mockBenchmarkLeg = jest.fn();

jest.mock('@/lib/api/cronAuth', () => ({
  verifyCronSecret: (...args: unknown[]) => mockVerifyCronSecret(...args),
}));
jest.mock('@/lib/dex/uniswapV3Market', () => ({
  reviewedUniswapV3PublicProfile: jest.fn((id: string) => ({ id })),
  getUniswapV3MarketSnapshot: (...args: unknown[]) => mockSnapshot(...args),
}));
jest.mock('@/lib/dex/telegramDexAssessment', () => ({
  readRobinhoodUsdgBenchmarkLegForProbe: (...args: unknown[]) => mockBenchmarkLeg(...args),
}));

const request = () =>
  new Request('https://www.oracleinsight.xyz/api/ops/robinhood-weth-usdg-probe');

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
    mockSnapshot.mockResolvedValue(snapshotFixture());
    mockBenchmarkLeg.mockResolvedValue({
      priceUsd: 1.00009905,
      observedAt: new Date(Date.now() - 3_600_000).toISOString(),
    });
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
