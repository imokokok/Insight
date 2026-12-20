const mockSingle = jest.fn();
const mockFrom = jest.fn();
const mockRecordApiUsage = jest.fn();
const mockLoggerWarn = jest.fn();

jest.mock('@/lib/api/middleware/rateLimitStore', () => ({
  rateLimitStore: { recordApiUsage: mockRecordApiUsage },
}));

jest.mock('@/lib/supabase/server', () => ({
  createServiceRoleClient: () => ({ from: mockFrom }),
}));

jest.mock('@/lib/utils/logger', () => ({
  normalizeError: (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
  createLogger: () => ({
    info: jest.fn(),
    warn: mockLoggerWarn,
    error: jest.fn(),
    debug: jest.fn(),
  }),
}));

describe('validateApiKey expiration cache boundary', () => {
  const originalCrypto = globalThis.crypto;

  beforeEach(() => {
    jest.resetModules();
    mockSingle.mockReset();
    mockFrom.mockReset();
    mockRecordApiUsage.mockReset();
    mockLoggerWarn.mockReset();
    mockFrom.mockReturnValue({
      select: jest.fn().mockReturnThis(),
      eq: jest.fn().mockReturnThis(),
      abortSignal: jest.fn().mockReturnThis(),
      maybeSingle: mockSingle,
      update: jest.fn().mockReturnValue({
        eq: jest.fn().mockResolvedValue({ error: null }),
      }),
    });
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      value: {
        subtle: {
          digest: jest.fn(async () => new Uint8Array(32).buffer),
        },
      },
    });
  });

  afterEach(() => {
    jest.useRealTimers();
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: originalCrypto });
  });

  it('does not serve a cached key after expires_at', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-18T00:00:00.000Z'));
    const validRow = {
      id: 'key-1',
      user_id: 'user-1',
      plan: 'developer',
      rate_limit: 60,
      is_active: true,
      expires_at: '2026-11-18T00:00:01.000Z',
    };
    mockSingle
      .mockResolvedValueOnce({ data: validRow, error: null })
      .mockResolvedValueOnce({ data: validRow, error: null });
    const { validateApiKey } = await import('../apiKey');

    await expect(validateApiKey('ins_test-key')).resolves.toMatchObject({ keyId: 'key-1' });
    await expect(validateApiKey('ins_test-key')).resolves.toMatchObject({ keyId: 'key-1' });
    expect(mockSingle).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(1_001);
    await expect(validateApiKey('ins_test-key')).resolves.toBeNull();
    expect(mockSingle).toHaveBeenCalledTimes(2);
    jest.useRealTimers();
  });

  it('treats an absent key as an invalid credential without a database error', async () => {
    mockSingle.mockResolvedValueOnce({ data: null, error: null });
    const { validateApiKey } = await import('../apiKey');

    await expect(validateApiKey('ins_unknown-key')).resolves.toBeNull();
    await expect(validateApiKey('ins_unknown-key')).resolves.toBeNull();
    expect(mockSingle).toHaveBeenCalledTimes(1);
  });

  it('ignores surrounding copy/paste whitespace before validating a key', async () => {
    mockSingle.mockResolvedValueOnce({
      data: {
        id: 'key-2',
        user_id: 'user-1',
        plan: 'developer',
        rate_limit: 60,
        is_active: true,
        expires_at: null,
      },
      error: null,
    });
    const { validateApiKey } = await import('../apiKey');

    await expect(validateApiKey('  ins_copy-key\n')).resolves.toMatchObject({ keyId: 'key-2' });
    expect(mockSingle).toHaveBeenCalledTimes(1);
  });

  it('raises a retryable store error when the key lookup fails', async () => {
    mockSingle.mockResolvedValueOnce({ data: null, error: { message: 'database unavailable' } });
    const { ApiKeyStoreUnavailableError, validateApiKey } = await import('../apiKey');

    await expect(validateApiKey('ins_retry-key')).rejects.toBeInstanceOf(
      ApiKeyStoreUnavailableError
    );
  });

  it('keeps successful API responses independent from best-effort usage logging failures', async () => {
    mockRecordApiUsage.mockRejectedValueOnce(
      new Error('API_USAGE_STORE_UNAVAILABLE: API usage Durable Object pending storage is full')
    );
    const { logApiKeyUsage } = await import('../apiKeyUsage');

    await expect(
      logApiKeyUsage({
        apiKeyId: 'key-1',
        endpoint: '/api/v1/prices/BTC',
        method: 'GET',
        statusCode: 200,
        responseTimeMs: 25,
        ipAddress: '192.0.2.1',
        userAgent: 'test-agent',
      })
    ).resolves.toBeUndefined();
    expect(mockRecordApiUsage).toHaveBeenCalledWith({
      apiKeyId: 'key-1',
      endpoint: '/api/v1/prices/BTC',
      statusCode: 200,
      responseTimeMs: 25,
    });
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      'Failed to record API key usage aggregate',
      expect.objectContaining({
        error: expect.stringContaining('pending storage is full'),
      })
    );
  });
});
