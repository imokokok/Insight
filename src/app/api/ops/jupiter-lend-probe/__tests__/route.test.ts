const mockVerifyCronSecret = jest.fn();
const mockReadEarn = jest.fn();
const mockReadBorrow = jest.fn();

jest.mock('@/lib/api/cronAuth', () => ({
  verifyCronSecret: (...args: unknown[]) => mockVerifyCronSecret(...args),
}));
jest.mock('@/lib/lending/jupiterLendMarketData', () => ({
  readJupiterLendEarnMarket: (...args: unknown[]) => mockReadEarn(...args),
}));
jest.mock('@/lib/lending/jupiterBorrowMarketData', () => ({
  readJupiterBorrowMarket: (...args: unknown[]) => mockReadBorrow(...args),
}));

const request = () => new Request('https://www.oracleinsight.xyz/api/ops/jupiter-lend-probe');

describe('GET /api/ops/jupiter-lend-probe', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockVerifyCronSecret.mockReturnValue(null);
    mockReadEarn.mockResolvedValue({
      source: 'https://api.jup.ag/lend/v1/earn/tokens',
      marketId: 2,
      assetMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      retrievedAt: '2026-12-20T00:00:00.000Z',
    });
    mockReadBorrow.mockResolvedValue({
      source: 'https://api.jup.ag/lend/v1/borrow/vaults',
      market: 'main',
      vaultId: 1,
      retrievedAt: '2026-12-20T00:00:00.000Z',
    });
    process.env.JUPITER_API_KEY = 'test-key';
  });

  it('rejects unauthenticated callers before touching Jupiter', async () => {
    mockVerifyCronSecret.mockReturnValue(
      new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 })
    );
    const { GET } = await import('../route');

    const response = await GET(request());

    expect(response.status).toBe(401);
    expect(mockReadEarn).not.toHaveBeenCalled();
    expect(mockReadBorrow).not.toHaveBeenCalled();
  });

  it('reports both reviewed market reads without leaking the API key', async () => {
    const { GET } = await import('../route');

    const response = await GET(request());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      status: 'ok',
      earn: { marketId: 2 },
      borrow: { market: 'main', vaultId: 1 },
    });
    expect(mockReadEarn).toHaveBeenCalledWith(
      'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      'test-key'
    );
    expect(JSON.stringify(body)).not.toContain('test-key');
  });

  it('fails closed when the API key is absent', async () => {
    delete process.env.JUPITER_API_KEY;
    const { GET } = await import('../route');

    const response = await GET(request());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      code: 'JUPITER_API_KEY_MISSING',
    });
    expect(mockReadEarn).not.toHaveBeenCalled();
  });

  it('fails closed when a provider read fails', async () => {
    mockReadBorrow.mockRejectedValue(new Error('JUPITER_BORROW_HTTP_ERROR'));
    const { GET } = await import('../route');

    const response = await GET(request());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      code: 'JUPITER_BORROW_HTTP_ERROR',
    });
  });
});
