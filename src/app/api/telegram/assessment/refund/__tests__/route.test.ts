const mockIsTelegramServiceRequest = jest.fn();
const mockTopUpCredits = jest.fn();
const mockFrom = jest.fn();

jest.mock('@/lib/telegram/serviceAuth', () => {
  const actual = jest.requireActual('@/lib/telegram/serviceAuth');
  return {
    ...actual,
    isTelegramServiceRequest: (...args: unknown[]) => mockIsTelegramServiceRequest(...args),
    telegramAssessmentMeteringKey: async () => 'telegram:test-metering-key',
  };
});
jest.mock('@/lib/billing/productPricing', () => ({
  getEndpointCreditCost: () => 5,
}));
jest.mock('@/lib/billing/creditWallet', () => ({
  topUpCredits: (...args: unknown[]) => mockTopUpCredits(...args),
}));
jest.mock('@/lib/supabase/server', () => ({
  createServiceRoleClient: () => ({ from: (...args: unknown[]) => mockFrom(...args) }),
}));

function chargeLookup(data: unknown, error: unknown = null) {
  const chain: Record<string, jest.Mock> = {};
  chain.select = jest.fn(() => chain);
  chain.eq = jest.fn(() => chain);
  chain.maybeSingle = jest.fn().mockResolvedValue({ data, error });
  return chain;
}

function request(overrides: Record<string, unknown> = {}): Request {
  return new Request('https://www.oracleinsight.xyz/api/telegram/assessment/refund', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ telegramUserId: '123', updateId: 17, ...overrides }),
  });
}

async function post(body: Request): Promise<Response> {
  const { POST } = await import('../route');
  return POST(body);
}

describe('POST /api/telegram/assessment/refund', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsTelegramServiceRequest.mockResolvedValue(true);
    mockFrom.mockImplementation(() =>
      chargeLookup({
        user_id: 'user-1',
        delta: -5,
        kind: 'usage',
        reason: 'telegram_base_lending_assessment',
      })
    );
    mockTopUpCredits.mockResolvedValue(95);
  });

  it('does not create a refund when the update has no ledger charge', async () => {
    mockFrom.mockImplementation(() => chargeLookup(null));

    const response = await post(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      refunded: false,
      reason: 'NOT_CHARGED',
    });
    expect(mockTopUpCredits).not.toHaveBeenCalled();
  });

  it('refunds a supported scenario charge under an idempotent refund key', async () => {
    const response = await post(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      refunded: true,
      balance: 95,
    });
    expect(mockFrom).toHaveBeenCalledWith('credit_ledger');
    expect(mockTopUpCredits).toHaveBeenCalledWith({
      userId: 'user-1',
      amount: 5,
      meteringKey: 'refund:telegram:test-metering-key',
      kind: 'refund',
      ref: 'telegram:test-metering-key',
      source: 'wallet',
      reason: 'telegram_delivery_failed',
      requestId: 'tg-refund-17',
      meta: { channel: 'telegram', product: 'base_lending', reason: 'delivery_failed' },
    });
  });

  it('refuses to refund a charge with the wrong amount', async () => {
    mockFrom.mockImplementation(() =>
      chargeLookup({
        user_id: 'user-1',
        delta: -10,
        kind: 'usage',
        reason: 'telegram_base_lending_assessment',
      })
    );

    const response = await post(request());

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ success: false });
    expect(mockTopUpCredits).not.toHaveBeenCalled();
  });

  it('reports an unconfirmed refund when the ledger credit write cannot be verified', async () => {
    mockTopUpCredits.mockResolvedValue(null);

    const response = await post(request());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      success: false,
      message: 'Refund could not be confirmed',
    });
  });

  it('rejects unauthorized and malformed refund requests before ledger access', async () => {
    mockIsTelegramServiceRequest.mockResolvedValue(false);
    const unauthorized = await post(request());
    expect(unauthorized.status).toBe(401);

    mockIsTelegramServiceRequest.mockResolvedValue(true);
    const invalid = await post(request({ product: 'unknown' }));
    expect(invalid.status).toBe(400);
    expect(mockFrom).not.toHaveBeenCalled();
    expect(mockTopUpCredits).not.toHaveBeenCalled();
  });
});
