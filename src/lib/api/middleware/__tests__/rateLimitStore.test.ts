import { webcrypto } from 'node:crypto';

import { createRateLimitStore, type RateLimitDurableObjectNamespace } from '../rateLimitStore';

jest.mock('@/lib/utils/logger', () => ({
  normalizeError: (error: unknown) =>
    error instanceof Error ? error : new Error(typeof error === 'string' ? error : 'Unknown error'),
  createLogger: jest.fn(() => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  })),
}));

describe('Durable Object rate-limit store', () => {
  const originalEnvironment = {
    CI: process.env.CI,
    INSIGHT_E2E_RATE_LIMIT_STORE: process.env.INSIGHT_E2E_RATE_LIMIT_STORE,
    INSIGHT_RUNTIME: process.env.INSIGHT_RUNTIME,
    NODE_ENV: process.env.NODE_ENV,
  };
  const originalCryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');

  beforeEach(() => {
    Object.defineProperty(globalThis, 'crypto', { configurable: true, value: webcrypto });
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(originalEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (originalCryptoDescriptor) {
      Object.defineProperty(globalThis, 'crypto', originalCryptoDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'crypto');
    }
  });

  it('sends a stable SHA-256 key hash to a deterministic shard', async () => {
    process.env.NODE_ENV = 'production';
    const stub = { increment: jest.fn().mockResolvedValue({ count: 2, resetTime: 123_000 }) };
    const namespace: RateLimitDurableObjectNamespace = {
      idFromName: jest.fn((name: string) => name),
      get: jest.fn(() => stub),
    };
    const store = createRateLimitStore(async () => namespace);

    await expect(store.increment('api-key:opaque', 60_000)).resolves.toEqual({
      count: 2,
      resetTime: 123_000,
    });

    const keyHash = stub.increment.mock.calls[0][0] as string;
    expect(keyHash).toMatch(/^[a-f0-9]{64}$/);
    expect(namespace.idFromName).toHaveBeenCalledWith(`rate-limit-${keyHash.slice(0, 2)}`);
    expect(stub.increment).toHaveBeenCalledWith(keyHash, 60_000);
  });

  it('sends one aggregate usage RPC with a hashed key id and no request-level PII', async () => {
    process.env.NODE_ENV = 'production';
    const stub = {
      increment: jest.fn().mockResolvedValue({ count: 1, resetTime: 123_000 }),
      recordUsage: jest.fn().mockResolvedValue(undefined),
    };
    const namespace: RateLimitDurableObjectNamespace = {
      idFromName: jest.fn((name: string) => name),
      get: jest.fn(() => stub),
    };
    const store = createRateLimitStore(async () => namespace);

    await store.recordApiUsage({
      apiKeyId: 'api-key-id-1',
      endpoint: '/api/v1/prices/BTC',
      statusCode: 200,
      responseTimeMs: 25,
    });

    const apiKeyHash = stub.recordUsage.mock.calls[0][0] as string;
    expect(apiKeyHash).toMatch(/^[a-f0-9]{64}$/);
    expect(namespace.idFromName).toHaveBeenCalledWith(`rate-limit-${apiKeyHash.slice(0, 2)}`);
    expect(stub.recordUsage).toHaveBeenCalledTimes(1);
    expect(stub.recordUsage).toHaveBeenCalledWith(apiKeyHash, '/api/v1/prices/BTC', 200, 25);
  });

  it('fails closed in production when the Durable Object binding is missing', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.CI;
    delete process.env.INSIGHT_E2E_RATE_LIMIT_STORE;
    delete process.env.INSIGHT_RUNTIME;
    const store = createRateLimitStore(async () => null);

    await expect(store.increment('ip:192.0.2.1', 60_000)).rejects.toMatchObject({
      message: 'RATE_LIMIT_STORE_UNAVAILABLE',
      code: 'RATE_LIMIT_STORE_UNAVAILABLE',
    });
  });

  it('uses bounded process memory only outside production', async () => {
    process.env.NODE_ENV = 'test';
    const store = createRateLimitStore(async () => null);

    await expect(store.increment('ip:192.0.2.1', 60_000)).resolves.toMatchObject({ count: 1 });
    await expect(store.increment('ip:192.0.2.1', 60_000)).resolves.toMatchObject({ count: 2 });
  });

  it('allows the explicit CI E2E memory store without weakening the Cloudflare runtime', async () => {
    process.env.NODE_ENV = 'production';
    process.env.CI = 'true';
    process.env.INSIGHT_E2E_RATE_LIMIT_STORE = 'memory';
    delete process.env.INSIGHT_RUNTIME;
    const store = createRateLimitStore(async () => null);

    await expect(store.increment('ip:192.0.2.1', 60_000)).resolves.toMatchObject({ count: 1 });
    await expect(store.increment('ip:192.0.2.1', 60_000)).resolves.toMatchObject({ count: 2 });

    process.env.INSIGHT_RUNTIME = 'cloudflare';
    const cloudflareStore = createRateLimitStore(async () => null);
    await expect(cloudflareStore.increment('ip:192.0.2.1', 60_000)).rejects.toMatchObject({
      code: 'RATE_LIMIT_STORE_UNAVAILABLE',
    });
  });

  it('converts Durable Object failures into the established unavailable error', async () => {
    process.env.NODE_ENV = 'production';
    const namespace: RateLimitDurableObjectNamespace = {
      idFromName: () => 'shard',
      get: () => ({ increment: async () => Promise.reject(new Error('RPC unavailable')) }),
    };
    const store = createRateLimitStore(async () => namespace);

    await expect(store.increment('ip:192.0.2.1', 60_000)).rejects.toMatchObject({
      code: 'RATE_LIMIT_STORE_UNAVAILABLE',
    });
  });
});
