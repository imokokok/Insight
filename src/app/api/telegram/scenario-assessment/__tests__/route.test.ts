const mockIsTelegramServiceRequest = jest.fn();
const mockGetWalletBalance = jest.fn();
const mockCreateTelegramScenarioAssessment = jest.fn();
const mockRpc = jest.fn();
const mockFrom = jest.fn();

jest.mock('@/lib/telegram/serviceAuth', () => {
  const actual = jest.requireActual('@/lib/telegram/serviceAuth');
  return {
    ...actual,
    isTelegramServiceRequest: (...args: unknown[]) => mockIsTelegramServiceRequest(...args),
    sha256Hex: async () => 'a'.repeat(64),
    telegramAssessmentMeteringKey: async () => 'telegram:test-metering-key',
  };
});
jest.mock('@/lib/billing/creditWallet', () => ({
  getWalletBalance: (...args: unknown[]) => mockGetWalletBalance(...args),
}));
jest.mock('@/lib/telegram/scenario-assessment', () => {
  const actual = jest.requireActual('@/lib/telegram/scenario-assessment');
  return {
    ...actual,
    createTelegramScenarioAssessment: (...args: unknown[]) =>
      mockCreateTelegramScenarioAssessment(...args),
  };
});
jest.mock('@/lib/supabase/server', () => ({
  createServiceRoleClient: () => ({
    from: (...args: unknown[]) => mockFrom(...args),
    rpc: (...args: unknown[]) => mockRpc(...args),
  }),
}));

function linkedAccountLookup() {
  const chain: Record<string, jest.Mock> = {};
  chain.select = jest.fn(() => chain);
  chain.eq = jest.fn(() => chain);
  chain.maybeSingle = jest.fn().mockResolvedValue({ data: { user_id: 'user-1' }, error: null });
  return chain;
}

function request(overrides: Record<string, unknown> = {}): Request {
  return new Request('https://www.oracleinsight.xyz/api/telegram/scenario-assessment', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      telegramUserId: '123',
      updateId: 17,
      request: {
        scenario: 'base_lending',
        input: {
          chainId: 8453,
          protocolId: 'aave-v3-base',
          action: 'borrow',
          collateralSymbol: 'WETH',
          loanSymbol: 'USDC',
          collateralValueUsd: 5_000,
          debtValueUsd: 1_200,
        },
      },
      ...overrides,
    }),
  });
}

async function post(body: Request): Promise<Response> {
  const { POST } = await import('../route');
  return POST(body);
}

describe('POST /api/telegram/scenario-assessment', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsTelegramServiceRequest.mockResolvedValue(true);
    mockGetWalletBalance.mockResolvedValue({ balance: 100, frozen: 0 });
    mockCreateTelegramScenarioAssessment.mockResolvedValue({
      scenario: 'base_lending',
      assessment: { verdict: 'ALLOW', reasons: [] },
    });
    mockFrom.mockImplementation(() => linkedAccountLookup());
    mockRpc.mockResolvedValue({ data: { ok: true, balance: 80 }, error: null });
  });

  it('rejects an untrusted bot request before reading account or billing data', async () => {
    mockIsTelegramServiceRequest.mockResolvedValue(false);

    const response = await post(request());

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockFrom).not.toHaveBeenCalled();
    expect(mockCreateTelegramScenarioAssessment).not.toHaveBeenCalled();
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it('stops before source reads when available credits are insufficient', async () => {
    mockGetWalletBalance.mockResolvedValue({ balance: 4, frozen: 0 });

    const response = await post(request());

    expect(response.status).toBe(402);
    await expect(response.json()).resolves.toMatchObject({
      code: 'CREDIT_EXHAUSTED',
      costCredits: 20,
      availableCredits: 4,
    });
    expect(mockCreateTelegramScenarioAssessment).not.toHaveBeenCalled();
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it('does not charge when scenario sources cannot produce a trusted assessment', async () => {
    mockCreateTelegramScenarioAssessment.mockRejectedValue(
      new Error('SCENARIO_SOURCE_UNAVAILABLE')
    );

    const response = await post(request());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      success: false,
      code: 'SCENARIO_SOURCE_UNAVAILABLE',
      message: expect.stringMatching(/No credits were charged/),
    });
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it('retries a transient source outage once before charging', async () => {
    mockCreateTelegramScenarioAssessment
      .mockRejectedValueOnce(new Error('SCENARIO_SOURCE_UNAVAILABLE'))
      .mockResolvedValueOnce({ assessment: { verdict: 'CAUTION' }, attestation: {} });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const response = await post(request());
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ success: true });
      expect(mockCreateTelegramScenarioAssessment).toHaveBeenCalledTimes(2);
      expect(mockRpc).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('does not label unexpected assessment failures as source outages', async () => {
    const error = Object.assign(new Error('Assessment persistence failed'), {
      code: 'INTERNAL_ERROR',
      details: { component: 'assessment-store', operation: 'write' },
    });
    mockCreateTelegramScenarioAssessment.mockRejectedValue(error);
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const response = await post(request());

      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toMatchObject({
        success: false,
        code: 'SCENARIO_ASSESSMENT_FAILED',
        message: expect.stringMatching(/No credits were charged/),
      });
      expect(JSON.parse(log.mock.calls[0][0] as string)).toMatchObject({
        code: 'SCENARIO_ASSESSMENT_FAILED',
        stage: 'scenario_evaluation',
        errorName: 'Error',
        errorCode: 'INTERNAL_ERROR',
        component: 'assessment-store',
        operation: 'write',
      });
      expect(mockRpc).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('retains safe oracle diagnostics while redacting provider credentials', async () => {
    const error = Object.assign(new Error('All configured oracle price fetches failed'), {
      code: 'INTERNAL_ERROR',
      details: {
        component: 'consensus-price-service',
        operation: 'getConsensusPrice',
        originalError:
          'provider failed at https://provider.example/path?api_key=do-not-log-url; Bearer do-not-log-token; 0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      },
    });
    mockCreateTelegramScenarioAssessment.mockRejectedValue(error);
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const response = await post(request());

      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toMatchObject({
        success: false,
        code: 'SCENARIO_SOURCE_UNAVAILABLE',
      });
      const diagnostics = JSON.parse(log.mock.calls[0][0] as string) as Record<string, string>;
      expect(diagnostics).toMatchObject({
        code: 'SCENARIO_SOURCE_UNAVAILABLE',
        stage: 'oracle_consensus',
        component: 'consensus-price-service',
        operation: 'getConsensusPrice',
      });
      expect(diagnostics.causeSummary).toContain('[url]');
      expect(diagnostics.causeSummary).toContain('Bearer [redacted]');
      expect(JSON.stringify(diagnostics)).not.toContain('do-not-log');
      expect(JSON.stringify(diagnostics)).not.toContain(
        '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      );
      expect(mockRpc).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('charges only after assessment creation and returns the confirmed billing result', async () => {
    const calls: string[] = [];
    mockCreateTelegramScenarioAssessment.mockImplementation(async () => {
      calls.push('assessment');
      return { scenario: 'base_lending', assessment: { verdict: 'ALLOW', reasons: [] } };
    });
    mockRpc.mockImplementation(async () => {
      calls.push('charge');
      return { data: { ok: true, balance: 80 }, error: null };
    });

    const response = await post(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      data: { scenario: 'base_lending', assessment: { verdict: 'ALLOW' } },
      billing: { chargedCredits: 20, balanceAfter: 80, chargeConfirmed: true },
    });
    expect(calls).toEqual(['assessment', 'charge']);
    expect(mockRpc).toHaveBeenCalledWith(
      'consume_telegram_credits',
      expect.objectContaining({
        p_telegram_user_id: '123',
        p_cost: 20,
        p_metering_key: 'telegram:test-metering-key',
        p_meta: expect.objectContaining({ channel: 'telegram', product: 'base_lending' }),
      })
    );
  });

  it('does not return an assessment when the final atomic charge loses a balance race', async () => {
    mockRpc.mockResolvedValue({ data: { ok: false, reason: 'INSUFFICIENT_CREDITS' }, error: null });

    const response = await post(request());

    expect(response.status).toBe(402);
    const payload = await response.json();
    expect(payload).toMatchObject({ success: false, code: 'CREDIT_EXHAUSTED' });
    expect(mockCreateTelegramScenarioAssessment).toHaveBeenCalledTimes(1);
    expect(payload.data).toBeUndefined();
  });
});
