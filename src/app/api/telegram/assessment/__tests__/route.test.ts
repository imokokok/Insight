const mockIsTelegramServiceRequest = jest.fn();
const mockGetWalletBalance = jest.fn();
const mockAssessPredictionGuard = jest.fn();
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

describe('POST /api/telegram/assessment', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsTelegramServiceRequest.mockResolvedValue(true);
    mockGetWalletBalance.mockResolvedValue({ balance: 100, frozen: 0 });
    mockFrom.mockImplementation(() => linkedAccountLookup());
    mockRpc.mockResolvedValue({ data: { ok: true, balance: 95 }, error: null });
  });

  it('rejects unsupported input before account lookup or billing', async () => {
    const response = await post(
      request({ protocolId: 'unknown', marketTicker: 'bad', action: 'buy_yes' })
    );

    expect(response.status).toBe(400);
    expect(mockFrom).not.toHaveBeenCalled();
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it('rejects Kalshi venue before account lookup or billing', async () => {
    const response = await post(
      request({ kind: 'multi_outcome', venue: 'kalshi', groupId: 'KXTEST' })
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      success: false,
      message: 'Unsupported prediction-market venue',
    });
    expect(mockFrom).not.toHaveBeenCalled();
    expect(mockRpc).not.toHaveBeenCalled();
  });
});
