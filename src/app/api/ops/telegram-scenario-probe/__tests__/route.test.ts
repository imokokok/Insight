const mockVerifyCronSecret = jest.fn();
const mockCreateAssessment = jest.fn();
const mockGetOracleKeys = jest.fn();
const mockVerifyScenarioAssessment = jest.fn();

jest.mock('@/lib/api/cronAuth', () => ({
  verifyCronSecret: (...args: unknown[]) => mockVerifyCronSecret(...args),
}));
jest.mock('@/lib/telegram/scenario-assessment', () => ({
  createTelegramScenarioAssessment: (...args: unknown[]) => mockCreateAssessment(...args),
}));
jest.mock('@/lib/telegram/bot-verification', () => ({
  verifyInsightTelegramScenarioAssessment: (...args: unknown[]) =>
    mockVerifyScenarioAssessment(...args),
}));
jest.mock('@/app/.well-known/oracle-keys.json/route', () => ({
  GET: (...args: unknown[]) => mockGetOracleKeys(...args),
}));

const request = () => new Request('https://www.oracleinsight.xyz/api/ops/telegram-scenario-probe');

describe('GET /api/ops/telegram-scenario-probe', () => {
  const originalPacing = process.env.TELEGRAM_SCENARIO_PROBE_PACING_MS;

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalPacing === undefined) delete process.env.TELEGRAM_SCENARIO_PROBE_PACING_MS;
    else process.env.TELEGRAM_SCENARIO_PROBE_PACING_MS = originalPacing;
  });

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.TELEGRAM_SCENARIO_PROBE_PACING_MS = '0';
    mockVerifyCronSecret.mockReturnValue(null);
    mockGetOracleKeys.mockResolvedValue({ json: async () => ({ keys: [] }) });
    mockVerifyScenarioAssessment.mockResolvedValue({});
    mockCreateAssessment.mockResolvedValue({ assessment: { verdict: 'CAUTION', reasons: ['x'] } });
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

  it('returns bounded verdict and account read status without addresses', async () => {
    mockCreateAssessment
      .mockResolvedValue({ assessment: { verdict: 'CAUTION', reasons: ['x'] } })
      .mockResolvedValueOnce({
        assessment: { verdict: 'CAUTION', reasons: ['a', 'b'] },
      })
      .mockResolvedValueOnce({
        assessment: {
          verdict: 'CAUTION',
          reasons: ['a'],
          accountRead: { status: 'observed', collaterals: [], borrows: [] },
        },
      });
    const { GET } = await import('../route');
    const response = await GET(request());
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.status).toBe('ok');
    expect(body.results).toHaveLength(5);
    expect(body.results[0]).toMatchObject({
      caseId: 'lending_base_aave_weth_usdc',
      status: 'ok',
      verdict: 'CAUTION',
      reasonCount: 2,
    });
    expect(body.results[1]).toMatchObject({
      caseId: 'lending_base_aave_weth_usdc_zero_address',
      accountReadStatus: 'observed_empty',
    });
    expect(body.results[3]).toMatchObject({
      caseId: 'perp_hyperliquid_btc_open_long',
      status: 'ok',
      verdict: 'CAUTION',
    });
    expect(typeof body.results[0].elapsedMs).toBe('number');
    expect(JSON.stringify(body)).not.toMatch(/0x[0-9a-f]{8,}/i);
  });

  it('reports bounded reason codes and stage on failure', async () => {
    const error = Object.assign(new Error('SCENARIO_SOURCE_UNAVAILABLE'), {
      scenarioReasonCodes: ['BENCHMARK_CONSENSUS_INSUFFICIENT', 'bad code'],
      details: { component: 'consensus-price-service', originalError: 'secret 0x1234567890' },
    });
    mockCreateAssessment.mockRejectedValue(error);
    const { GET } = await import('../route');
    const response = await GET(request());
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body.status).toBe('degraded');
    expect(body.results[0]).toMatchObject({
      status: 'unavailable',
      code: 'SCENARIO_SOURCE_UNAVAILABLE',
      failureCode: 'SCENARIO_SOURCE_UNAVAILABLE',
      failureStage: 'oracle_consensus',
      stage: 'consensus-price-service',
      reasonCodes: ['BENCHMARK_CONSENSUS_INSUFFICIENT'],
    });
    expect(JSON.stringify(body)).not.toMatch(
      /0x[0-9a-f]{8,}|bad code|secret [^=[\s]|secret=[^\s]/i
    );
  });
});
