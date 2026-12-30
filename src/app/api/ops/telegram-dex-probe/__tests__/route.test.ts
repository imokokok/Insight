const mockVerifyCronSecret = jest.fn();
const mockCreateAssessment = jest.fn();

jest.mock('@/lib/api/cronAuth', () => ({
  verifyCronSecret: (...args: unknown[]) => mockVerifyCronSecret(...args),
}));
jest.mock('@/lib/dex/telegramDexAssessment', () => ({
  createTelegramDexAssessment: (...args: unknown[]) => mockCreateAssessment(...args),
  TelegramDexAssessmentInputSchema: {
    safeParse: (value: {
      profileId: string;
      direction: string;
      amountIn: string;
      deadlineUnixSeconds: number;
      maxSlippageBps?: number;
    }) => ({
      success: true,
      data: {
        profileId: value.profileId,
        direction: value.direction,
        amountIn: value.amountIn,
        deadlineUnixSeconds: value.deadlineUnixSeconds,
        ...(value.maxSlippageBps === undefined ? {} : { maxSlippageBps: value.maxSlippageBps }),
      },
    }),
  },
}));

const request = () => new Request('https://www.oracleinsight.xyz/api/ops/telegram-dex-probe');

describe('GET /api/ops/telegram-dex-probe', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockVerifyCronSecret.mockReturnValue(null);
    mockCreateAssessment.mockResolvedValue({ verdict: 'CAUTION', reasons: ['quote-only'] });
  });

  it('requires the cron secret', async () => {
    mockVerifyCronSecret.mockReturnValue(
      new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 })
    );
    const { GET } = await import('../route');
    const response = await GET(request());
    expect(response.status).toBe(401);
    expect(mockCreateAssessment).not.toHaveBeenCalled();
  });

  it('runs the three previously failing DEX routes and returns bounded status', async () => {
    const { GET } = await import('../route');
    const response = await GET(request());
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.status).toBe('ok');
    expect(body.results).toHaveLength(4);
    expect(body.results.map((row: { profileId: string }) => row.profileId)).toEqual([
      'ethereum-uniswap-v3-usdc-weth-3000',
      'ethereum-uniswap-v3-usdc-usdt-100',
      'arbitrum-uniswap-v3-weth-usdc-500',
      'solana-jupiter-sol-usdc',
    ]);
    expect(body.results[0]).toEqual({
      profileId: 'ethereum-uniswap-v3-usdc-weth-3000',
      status: 'ok',
      verdict: 'CAUTION',
      reasonCount: 1,
    });
    expect(JSON.stringify(body)).not.toMatch(/price|route|address|0x/i);
  });

  it('reports a scenario failure code without exposing error details', async () => {
    mockCreateAssessment
      .mockRejectedValueOnce(new Error('SCENARIO_SOURCE_UNAVAILABLE'))
      .mockResolvedValue({ verdict: 'CAUTION', reasons: [] });
    const { GET } = await import('../route');
    const response = await GET(request());
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.status).toBe('degraded');
    expect(body.results[0]).toEqual({
      profileId: 'ethereum-uniswap-v3-usdc-weth-3000',
      status: 'unavailable',
      code: 'SCENARIO_SOURCE_UNAVAILABLE',
    });
  });
});
