const mockIsTelegramServiceRequest = jest.fn();
const mockGetWalletBalance = jest.fn();
const mockAssessPredictionGuard = jest.fn();
const mockAttestKalshiGuardResult = jest.fn();
const mockRpc = jest.fn();
const mockFrom = jest.fn();

jest.mock('@/lib/telegram/serviceAuth', () => {
  const actual = jest.requireActual('@/lib/telegram/serviceAuth');
  return {
    ...actual,
    isTelegramServiceRequest: (...args: unknown[]) => mockIsTelegramServiceRequest(...args),
    sha256Hex: async () => 'telegram-user-hash',
    telegramAssessmentMeteringKey: async () => 'telegram:test-metering-key',
  };
});
jest.mock('@/lib/billing/productPricing', () => ({
  getEndpointCreditCost: () => 5,
}));
jest.mock('@/lib/billing/creditWallet', () => ({
  getWalletBalance: (...args: unknown[]) => mockGetWalletBalance(...args),
}));
jest.mock('@/lib/prediction/predictionGuard', () => ({
  PredictionGuardInputSchema: jest.requireActual('@/lib/prediction/predictionGuard')
    .PredictionGuardInputSchema,
  assessPredictionGuard: (...args: unknown[]) => mockAssessPredictionGuard(...args),
}));
jest.mock('@/lib/prediction/kalshiGuardAttestation', () => ({
  attestKalshiGuardResult: (...args: unknown[]) => mockAttestKalshiGuardResult(...args),
}));
jest.mock('@/lib/prediction/polymarketGuardAttestation', () => ({
  attestPolymarketGuardResult: jest.fn(),
}));
jest.mock('@/lib/prediction/polymarketMarketAssessmentAttestation', () => ({
  attestPolymarketMarketAssessment: jest.fn(),
}));
jest.mock('@/lib/prediction/polymarketV2/market', () => ({
  PolymarketAssessmentInputSchema: { safeParse: () => ({ success: false }) },
  assessPolymarketMarket: jest.fn(),
}));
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

function request(input: unknown): Request {
  return new Request('https://www.oracleinsight.xyz/api/telegram/assessment', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ telegramUserId: '123', updateId: 17, input }),
  });
}

async function post(body: Request): Promise<Response> {
  const { POST } = await import('../route');
  return POST(body);
}

describe('POST /api/telegram/assessment Kalshi support', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsTelegramServiceRequest.mockResolvedValue(true);
    mockGetWalletBalance.mockResolvedValue({ balance: 100, frozen: 0 });
    mockFrom.mockImplementation(() => linkedAccountLookup());
    mockRpc.mockResolvedValue({ data: { ok: true, balance: 95 }, error: null });
  });

  it('verifies and bills a linked Kalshi assessment under its own ledger product', async () => {
    const guard = {
      schema: 'insight.kalshi-guard.v2',
      verdict: 'CAUTION',
      protocolId: 'kalshi-prediction-mainnet',
      action: 'buy_yes',
      market: { ticker: 'KXBTC-26JUN30-B100000' },
    };
    const decision = {
      schema: 'insight.kalshi-guard-decision.v1',
      guard,
      attestation: { signature: '0x1234' },
    };
    mockAssessPredictionGuard.mockResolvedValue(guard);
    mockAttestKalshiGuardResult.mockResolvedValue(decision);

    const response = await post(
      request({
        protocolId: 'kalshi-prediction-mainnet',
        marketTicker: 'KXBTC-26JUN30-B100000',
        action: 'buy_yes',
      })
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      data: decision,
      billing: { chargedCredits: 5, chargeConfirmed: true },
    });
    expect(mockAssessPredictionGuard).toHaveBeenCalledWith({
      protocolId: 'kalshi-prediction-mainnet',
      marketTicker: 'KXBTC-26JUN30-B100000',
      action: 'buy_yes',
    });
    expect(mockAttestKalshiGuardResult).toHaveBeenCalledWith(
      expect.objectContaining({
        ...guard,
        evidenceContract: expect.objectContaining({
          schema: 'insight.telegram-assessment-evidence.v2',
          accountState: 'not_read',
          request: {
            scenario: 'kalshi',
            input: {
              protocolId: 'kalshi-prediction-mainnet',
              marketTicker: 'KXBTC-26JUN30-B100000',
              action: 'buy_yes',
            },
          },
        }),
      })
    );
    expect(mockRpc).toHaveBeenCalledWith(
      'consume_telegram_credits',
      expect.objectContaining({
        p_cost: 5,
        p_meta: expect.objectContaining({
          channel: 'telegram',
          product: 'kalshi',
          verdict: 'CAUTION',
        }),
      })
    );
  });

  it('does not charge when Kalshi attestation is unavailable', async () => {
    mockAssessPredictionGuard.mockResolvedValue({
      protocolId: 'kalshi-prediction-mainnet',
      verdict: 'CAUTION',
    });
    mockAttestKalshiGuardResult.mockResolvedValue(null);

    const response = await post(
      request({
        protocolId: 'kalshi-prediction-mainnet',
        marketTicker: 'KXBTC-26JUN30-B100000',
        action: 'buy_no',
      })
    );

    expect(response.status).toBe(503);
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it('does not return a second assessment for an already charged Telegram update', async () => {
    mockAssessPredictionGuard.mockResolvedValue({
      schema: 'insight.kalshi-guard.v2',
      verdict: 'CAUTION',
      protocolId: 'kalshi-prediction-mainnet',
      action: 'buy_yes',
      market: { ticker: 'KXBTC-26JUN30-B100000' },
    });
    mockAttestKalshiGuardResult.mockResolvedValue({ schema: 'signed-decision' });
    mockRpc.mockResolvedValue({ data: { ok: true, idempotent: true, balance: 95 }, error: null });

    const response = await post(
      request({
        protocolId: 'kalshi-prediction-mainnet',
        marketTicker: 'KXBTC-26JUN30-B100000',
        action: 'buy_yes',
      })
    );

    expect(response.status).toBe(409);
    const payload = await response.json();
    expect(payload).toMatchObject({
      success: false,
      code: 'TELEGRAM_UPDATE_ALREADY_CHARGED',
    });
    expect(payload).not.toHaveProperty('data');
  });

  it('rejects unsupported input before account lookup or billing', async () => {
    const response = await post(
      request({ protocolId: 'unknown', marketTicker: 'bad', action: 'buy_yes' })
    );

    expect(response.status).toBe(400);
    expect(mockFrom).not.toHaveBeenCalled();
    expect(mockRpc).not.toHaveBeenCalled();
  });
});
