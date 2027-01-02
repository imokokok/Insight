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
    expect(body.results).toHaveLength(9);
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
      /0x[0-9a-f]{8,}|bad code|secret [^=[\s]|secret=(?!\[redacted\])[^\s]/i
    );
  });

  it('runs only the requested case when ?case= is supplied', async () => {
    const { GET } = await import('../route');
    const response = await GET(
      new Request(
        'https://www.oracleinsight.xyz/api/ops/telegram-scenario-probe?case=perp_hyperliquid_btc_open_long'
      )
    );
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.results).toHaveLength(1);
    expect(body.results[0]).toMatchObject({
      caseId: 'perp_hyperliquid_btc_open_long',
      status: 'ok',
    });
    expect(mockCreateAssessment).toHaveBeenCalledTimes(1);
    expect(mockCreateAssessment).toHaveBeenCalledWith(
      expect.objectContaining({ scenario: 'hyperliquid_perps' })
    );
  });

  it('rejects unknown ?case= values without running any assessment', async () => {
    const { GET } = await import('../route');
    const response = await GET(
      new Request('https://www.oracleinsight.xyz/api/ops/telegram-scenario-probe?case=nope')
    );
    const body = await response.json();
    expect(response.status).toBe(400);
    expect(body.error).toBe('unknown_probe_case');
    expect(body.available).toContain('lending_base_aave_weth_usdc');
    expect(mockCreateAssessment).not.toHaveBeenCalled();
  });

  it('exposes the redacted cause summary for unexpected failures', async () => {
    const cause = new Error('fetch failed https://rpc.example/secret-key token=abc123');
    const error = new Error('Pre-trade audit persistence failed', { cause });
    mockCreateAssessment.mockRejectedValue(error);
    const { GET } = await import('../route');
    const response = await GET(request());
    const body = await response.json();
    expect(response.status).toBe(503);
    expect(body.results[0]).toMatchObject({
      errorSummary: 'Pre-trade audit persistence failed',
      causeSummary: 'fetch failed [url] token=[redacted]',
    });
    expect(JSON.stringify(body)).not.toMatch(/secret-key|abc123/);
  });

  it('exposes bounded evidence binding diagnostics on probe failure', async () => {
    const error = Object.assign(new Error('SCENARIO_BENCHMARK_CONFLICT'), {
      evidenceBinding: {
        descriptorCount: 5,
        usedCount: 4,
        sourceDiagnostics: ['BASE_REPLAY_LAG', 'not a code'],
        unmatched: [{ provider: 'aave-v3-base-pool', kind: 'protocol_parameters' }],
        benchmarkRows: [{ provider: 'kraken-ohlc-1m:ETH-USD', verificationStatus: 'failed' }],
      },
    });
    mockCreateAssessment.mockRejectedValue(error);
    const { GET } = await import('../route');
    const response = await GET(request());
    const body = await response.json();
    expect(response.status).toBe(503);
    expect(body.results[0]).toMatchObject({
      status: 'unavailable',
      code: 'SCENARIO_BENCHMARK_CONFLICT',
      failureCode: 'SCENARIO_BENCHMARK_CONFLICT',
      sourceDiagnostics: ['BASE_REPLAY_LAG'],
      evidenceBinding: {
        descriptorCount: 5,
        usedCount: 4,
        sourceDiagnostics: ['BASE_REPLAY_LAG', 'not a code'],
        unmatched: [{ provider: 'aave-v3-base-pool', kind: 'protocol_parameters' }],
        benchmarkRows: [{ provider: 'kraken-ohlc-1m:ETH-USD', verificationStatus: 'failed' }],
      },
    });
  });
});
