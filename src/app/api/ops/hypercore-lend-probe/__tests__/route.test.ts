const mockVerifyCronSecret = jest.fn();
const mockReadNamedReserve = jest.fn();
const mockReadPinnedReserve = jest.fn();

jest.mock('@/lib/api/cronAuth', () => ({
  verifyCronSecret: (...args: unknown[]) => mockVerifyCronSecret(...args),
}));
jest.mock('@/lib/hypercore/hypercoreMarketData', () => ({
  readHypercoreNamedReserve: (...args: unknown[]) => mockReadNamedReserve(...args),
}));
jest.mock('@/lib/hypercore/hypercoreEvmEvidence', () => ({
  HYPERCORE_AMOUNT_SCALE: 100_000_000,
  readHypercoreReserveAtPinnedBlock: (...args: unknown[]) => mockReadPinnedReserve(...args),
}));

const request = () => new Request('https://www.oracleinsight.xyz/api/ops/hypercore-lend-probe');

describe('GET /api/ops/hypercore-lend-probe', () => {
  let pinned: Record<string, unknown>;

  beforeEach(() => {
    jest.clearAllMocks();
    mockVerifyCronSecret.mockReturnValue(null);
    pinned = {
      blockNumber: '54231568',
      blockHash: '0x04b005e557a153aac406b0773f358d5280889b149c2ef6e22f1662207524be5c',
      blockTimestamp: new Date().toISOString(),
      precompile: '0x0000000000000000000000000000000000000812',
      ltvBps: '6500',
      oraclePxRaw: '66010493',
      totalSuppliedRaw: '1628864544072460',
      retrievedAt: new Date().toISOString(),
    };
    mockReadNamedReserve.mockResolvedValue({
      tokenIndex: 150,
      tokenName: 'HYPE',
      oraclePx: '66.010493',
      ltv: '0.65',
      totalSupplied: '16288645.44072460',
      retrievedAt: '2026-12-20T00:00:00.000Z',
    });
    mockReadPinnedReserve.mockResolvedValue(pinned);
  });

  it('rejects unauthenticated callers before touching HyperCore', async () => {
    mockVerifyCronSecret.mockReturnValue(
      new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 })
    );
    const { GET } = await import('../route');

    const response = await GET(request());

    expect(response.status).toBe(401);
    expect(mockReadNamedReserve).not.toHaveBeenCalled();
    expect(mockReadPinnedReserve).not.toHaveBeenCalled();
  });

  it('reports the reviewed reserve identity after the cross-check', async () => {
    const { GET } = await import('../route');

    const response = await GET(request());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      status: 'ok',
      asset: 'HYPE',
      tokenIndex: 150,
      block: {
        number: '54231568',
        hash: '0x04b005e557a153aac406b0773f358d5280889b149c2ef6e22f1662207524be5c',
      },
      precompile: '0x0000000000000000000000000000000000000812',
    });
    expect(mockReadNamedReserve).toHaveBeenCalledWith('HYPE');
    expect(mockReadPinnedReserve).toHaveBeenCalledWith(150);
    expect(JSON.stringify(body)).not.toContain('1628864544072460');
  });

  it('fails closed on a stale pinned block', async () => {
    mockReadPinnedReserve.mockResolvedValue({
      ...pinned,
      blockTimestamp: new Date(Date.now() - 10 * 60_000).toISOString(),
    });
    const { GET } = await import('../route');

    const response = await GET(request());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ code: 'HYPERCORE_BLOCK_STALE' });
  });

  it('fails closed on an LTV cross-check mismatch', async () => {
    mockReadPinnedReserve.mockResolvedValue({ ...pinned, ltvBps: '7000' });
    const { GET } = await import('../route');

    const response = await GET(request());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ code: 'HYPERCORE_LTV_MISMATCH' });
  });

  it('fails closed when the precompile read throws', async () => {
    mockReadPinnedReserve.mockRejectedValue(new Error('HYPERCORE_L1_READ_EMPTY'));
    const { GET } = await import('../route');

    const response = await GET(request());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ code: 'HYPERCORE_L1_READ_EMPTY' });
  });

  it('maps a generic Info API failure to a staged code', async () => {
    mockReadNamedReserve.mockRejectedValue(new Error('fetch failed'));
    const { GET } = await import('../route');

    const response = await GET(request());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ code: 'HYPERCORE_INFO_READ_FAILED' });
  });

  it('maps a generic precompile failure to a staged code', async () => {
    mockReadPinnedReserve.mockRejectedValue(new Error('transport closed'));
    const { GET } = await import('../route');

    const response = await GET(request());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({ code: 'HYPERCORE_EVM_READ_FAILED' });
  });
});
