/** @jest-environment node */
import { NextRequest } from 'next/server';

import { getCoverageDiagnostic } from '@/lib/api/services/coverageDiagnostics';
import { getCrossChainPriceEvidenceCandidate } from '@/lib/api/services/crossChainPriceEvidenceCandidate';
import { getAllActiveFeedsByProviderWithStatus } from '@/lib/oracles/utils/dynamicFeedResolver';

import { GET } from '../route';

jest.mock('@/lib/api/handler', () => ({
  createApiHandler:
    (handler: (request: NextRequest, context: unknown) => unknown, options: unknown) =>
    async (request: NextRequest, context: unknown) => {
      const { createZodValidationMiddleware } = jest.requireActual('@/lib/validation/middleware');
      const validation = createZodValidationMiddleware(
        (options as { validation: unknown }).validation
      );
      const result = await validation(request);
      if (!result.success) return result.response;
      return handler(request, { ...(context as object), validated: result.data });
    },
  createOptionsHandler: () => jest.fn(),
  ApiResponseBuilder: {
    success: (data: unknown) => ({ success: true, data }),
    error: (code: string, message: string) => ({ success: false, code, message }),
  },
  V1_PROTOCOL_TIER_MIDDLEWARES: [],
}));
jest.mock('@/lib/oracles/utils/dynamicFeedResolver', () => ({
  getAllActiveFeedsByProviderWithStatus: jest.fn(),
}));
jest.mock('@/lib/api/services/coverageDiagnostics', () => ({ getCoverageDiagnostic: jest.fn() }));
jest.mock('@/lib/api/services/crossChainPriceEvidenceCandidate', () => ({
  getCrossChainPriceEvidenceCandidate: jest.fn(),
}));

beforeEach(() => jest.clearAllMocks());

it.each([
  ['true', true],
  ['false', false],
  ['', false],
])('accepts HTTP probe=%s through the actual query middleware', async (value, probe) => {
  jest
    .mocked(getAllActiveFeedsByProviderWithStatus)
    .mockResolvedValue({ feeds: new Map(), errored: false });
  const query = new URLSearchParams({ asset: 'USDC', chainId: '1' });
  if (value) query.set('probe', value);
  // Live probes are credential-gated under the public-tier contract; probe=false
  // is registry-only and would work anonymously, but the key is harmless there.
  const response = await (
    GET as unknown as (request: NextRequest, context: unknown) => Promise<Response>
  )(
    new NextRequest(`https://test/api/v1/coverage?${query}`, {
      headers: { 'x-api-key': 'test-key' },
    }),
    { requestId: 'test' }
  );
  expect(response.status).toBe(200);
  expect(getCoverageDiagnostic).toHaveBeenCalledWith(
    expect.objectContaining({ asset: 'USDC', chainId: 1, probe }),
    expect.any(Map)
  );
});

it('rejects anonymous live probes with 401 (public tier gate)', async () => {
  const response = await (
    GET as unknown as (request: NextRequest, context: unknown) => Promise<Response>
  )(new NextRequest('https://test/api/v1/coverage?asset=USDC&chainId=1&probe=true'), {
    requestId: 'test',
  });
  expect(response.status).toBe(401);
  expect(getAllActiveFeedsByProviderWithStatus).not.toHaveBeenCalled();
  expect(getCoverageDiagnostic).not.toHaveBeenCalled();
});

it('rejects an invalid HTTP probe before reading the registry', async () => {
  const response = await (
    GET as unknown as (request: NextRequest, context: unknown) => Promise<Response>
  )(new NextRequest('https://test/api/v1/coverage?asset=USDC&chainId=1&probe=yes'), {
    requestId: 'test',
  });
  expect(response.status).toBe(400);
  expect(getAllActiveFeedsByProviderWithStatus).not.toHaveBeenCalled();
});

it('keeps cross-chain evidence default-off', async () => {
  jest
    .mocked(getAllActiveFeedsByProviderWithStatus)
    .mockResolvedValue({ feeds: new Map(), errored: false });
  const response = await (
    GET as unknown as (request: NextRequest, context: unknown) => Promise<Response>
  )(
    new NextRequest('https://test/api/v1/coverage?asset=USDC&chainId=8453&probe=true', {
      headers: { 'x-api-key': 'test-key' },
    }),
    { requestId: 'test' }
  );

  expect(response.status).toBe(200);
  expect(getCrossChainPriceEvidenceCandidate).not.toHaveBeenCalled();
  expect((await response.json()).data.crossChainCandidate).toBeUndefined();
});

it('returns cross-chain evidence only after an explicit live-probe opt-in', async () => {
  jest
    .mocked(getAllActiveFeedsByProviderWithStatus)
    .mockResolvedValue({ feeds: new Map(), errored: false });
  jest.mocked(getCrossChainPriceEvidenceCandidate).mockResolvedValue({
    activationStatus: 'NOT_PROMOTED',
    mayAuthorizeExecution: false,
  } as never);
  const response = await (
    GET as unknown as (request: NextRequest, context: unknown) => Promise<Response>
  )(
    new NextRequest(
      'https://test/api/v1/coverage?asset=USDC&chainId=8453&probe=true&maxSourceAgeSeconds=300&includeCrossChainCandidate=true',
      { headers: { 'x-api-key': 'test-key' } }
    ),
    { requestId: 'test' }
  );

  expect(response.status).toBe(200);
  expect(getCrossChainPriceEvidenceCandidate).toHaveBeenCalledWith({
    asset: 'USDC',
    subjectChainId: 8453,
    maxSourceAgeSeconds: 300,
  });
  expect((await response.json()).data.crossChainCandidate).toEqual({
    activationStatus: 'NOT_PROMOTED',
    mayAuthorizeExecution: false,
  });
});

it('rejects cross-chain evidence unless the caller also opts into a live probe', async () => {
  const response = await (
    GET as unknown as (request: NextRequest, context: unknown) => Promise<Response>
  )(
    new NextRequest(
      'https://test/api/v1/coverage?asset=USDC&chainId=8453&includeCrossChainCandidate=true'
    ),
    { requestId: 'test' }
  );

  expect(response.status).toBe(400);
  expect(getAllActiveFeedsByProviderWithStatus).not.toHaveBeenCalled();
  expect(getCrossChainPriceEvidenceCandidate).not.toHaveBeenCalled();
});

it('makes a registry outage explicit, uncached, and does not claim zero supported feeds', async () => {
  jest
    .mocked(getAllActiveFeedsByProviderWithStatus)
    .mockResolvedValue({ feeds: new Map(), errored: true });
  const response = await (
    GET as unknown as (request: NextRequest, context: unknown) => Promise<Response>
  )(new NextRequest('https://test/api/v1/coverage'), {
    requestId: 'test',
    validated: { query: { probe: false } },
  });
  expect(response.status).toBe(503);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  const body = await response.json();
  expect(body.code).toBe('REGISTRY_UNAVAILABLE');
  expect(body.data).toBeUndefined();
  expect(getCoverageDiagnostic).not.toHaveBeenCalled();
});

it('keeps an empty successful registry distinct from an outage', async () => {
  jest
    .mocked(getAllActiveFeedsByProviderWithStatus)
    .mockResolvedValue({ feeds: new Map(), errored: false });
  const response = await (
    GET as unknown as (request: NextRequest, context: unknown) => Promise<Response>
  )(new NextRequest('https://test/api/v1/coverage'), {
    requestId: 'test',
    validated: { query: { probe: false } },
  });
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.data.registryStatus).toBe('available');
  expect(body.data.summary.totalFeeds).toBe(0);
});

it('caps successful D1 HTTP caching at the remaining registry freshness window', async () => {
  const freshnessDeadlineMs = Date.now() + 60_000;
  jest.mocked(getAllActiveFeedsByProviderWithStatus).mockResolvedValue({
    feeds: new Map(),
    errored: false,
    registryVersionHash: 'a'.repeat(64),
    freshnessDeadlineMs,
  });
  const response = await (
    GET as unknown as (request: NextRequest, context: unknown) => Promise<Response>
  )(new NextRequest('https://test/api/v1/coverage'), {
    requestId: 'test',
    validated: { query: { probe: false } },
  });

  expect(response.status).toBe(200);
  const cacheControl = response.headers.get('Cache-Control') ?? '';
  const sharedMaxAge = Number(cacheControl.match(/s-maxage=(\d+)/)?.[1]);
  expect(sharedMaxAge).toBeGreaterThan(0);
  expect(sharedMaxAge).toBeLessThanOrEqual(59);
  expect(cacheControl).toContain('stale-while-revalidate=0');
});

it('disables HTTP caching when the D1 registry is about to expire', async () => {
  jest.mocked(getAllActiveFeedsByProviderWithStatus).mockResolvedValue({
    feeds: new Map(),
    errored: false,
    registryVersionHash: 'a'.repeat(64),
    freshnessDeadlineMs: Date.now() + 500,
  });
  const response = await (
    GET as unknown as (request: NextRequest, context: unknown) => Promise<Response>
  )(new NextRequest('https://test/api/v1/coverage'), {
    requestId: 'test',
    validated: { query: { probe: false } },
  });

  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store, must-revalidate');
});

it('builds coverage from active rows returned by the authoritative registry', async () => {
  jest.mocked(getAllActiveFeedsByProviderWithStatus).mockResolvedValue({
    feeds: new Map([
      [
        'chainlink',
        [
          {
            provider: 'chainlink',
            symbol: 'BTC',
            chain_id: 1,
            address: 'btc-address',
            name: 'Bitcoin',
            decimals: 8,
            category: 'crypto',
            is_active: true,
            source: 'registry-test',
            metadata: null,
          },
        ],
      ],
    ]),
    errored: false,
    registryVersionHash: 'a'.repeat(64),
  });

  const response = await (
    GET as unknown as (request: NextRequest, context: unknown) => Promise<Response>
  )(new NextRequest('https://test/api/v1/coverage'), {
    requestId: 'test',
    validated: { query: { probe: false } },
  });

  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.data.registryStatus).toBe('available');
  expect(body.data.summary).toMatchObject({
    totalFeeds: 1,
    totalProviders: 1,
    totalSymbols: 1,
    totalChains: 1,
  });
  expect(body.data.byProvider[0]).toMatchObject({
    provider: 'chainlink',
    feedCount: 1,
    symbols: ['BTC'],
  });
});
