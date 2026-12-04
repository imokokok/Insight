import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { webcrypto } from 'node:crypto';

import { createServiceRoleClient } from '@/lib/supabase/server';

import { type X402Config } from '../config';
import {
  atomicUnitsToUsdc,
  handlePaidPreTradeRequest,
  hasAuthCredentials,
  isPaidRequest,
  normalizeAuditVerdict,
  paymentAuditFields,
  toNextResponse,
  X402_ACQUISITION_SOURCES,
  X402_AGENT_RETRY_MANUAL,
  x402AcquisitionSource,
  x402OnboardingHeaders,
} from '../guard';
import { getX402HttpServer } from '../resourceServer';

const mockInsert = jest.fn();
const mockAbortSignal = jest.fn(async () => ({ error: null }));
const incrementRateLimitMock = jest.fn();

function mockSettlementTable() {
  return {
    insert: (row: unknown) => {
      mockInsert(row);
      return { abortSignal: mockAbortSignal };
    },
  };
}

jest.mock('@/lib/supabase/server', () => ({
  createServiceRoleClient: jest.fn(() => ({
    from: () => mockSettlementTable(),
  })),
}));

jest.mock('@/lib/api/middleware/rateLimitStore', () => ({
  rateLimitStore: { increment: (...args: unknown[]) => incrementRateLimitMock(...args) },
}));

jest.mock('../resourceServer', () => ({
  getX402HttpServer: jest.fn(),
}));

// Minimal next/server stub: Next 16's NextRequest/NextResponse define read-only
// getters that clash with the repo's jsdom Request polyfill (jest.setup.ts).
// The guard only needs NextResponse.json / new NextResponse / after().
jest.mock('next/server', () => {
  class NextResponse {
    status: number;
    headers: Headers;
    private bodyText: string;

    constructor(body: string | null, init?: { status?: number; headers?: Record<string, string> }) {
      this.status = init?.status ?? 200;
      this.headers = new Headers(init?.headers);
      this.bodyText = body ?? '';
    }

    static json(data: unknown, init?: { status?: number; headers?: Record<string, string> }) {
      return new NextResponse(JSON.stringify(data), {
        ...init,
        headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
      });
    }

    json() {
      return Promise.resolve(this.bodyText ? JSON.parse(this.bodyText) : null);
    }

    clone() {
      return this;
    }
  }

  return { NextResponse, after: (fn: () => unknown) => void Promise.resolve().then(fn) };
});

const mockedGetServer = getX402HttpServer as jest.Mock;

// jest.config.js sets resetMocks: true, which wipes factory-installed
// implementations before every test — re-prime the service-role client and
// the insert recorder so audit assertions observe real calls.
beforeEach(() => {
  Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
  (createServiceRoleClient as jest.Mock).mockImplementation(() => ({
    from: () => mockSettlementTable(),
  }));
  mockInsert.mockClear();
  mockAbortSignal.mockClear();
  mockAbortSignal.mockImplementation(async () => ({ error: null }));
  incrementRateLimitMock.mockClear();
  incrementRateLimitMock.mockImplementation(async () => ({
    count: 1,
    resetTime: Date.now() + 60_000,
  }));
});

const CFG: X402Config = {
  enabled: true,
  network: 'eip155:8453',
  payTo: '0xAbC0000000000000000000000000000000000001',
  amountAtomic: '20000',
  priceUsd: 0.02,
  facilitatorUrl: 'https://x402.org/facilitator',
  facilitatorTimeoutMs: 15_000,
  maxTimeoutSeconds: 60,
};

function makeRequest(headers: Record<string, string> = {}): NextRequest {
  // Duck-typed instead of `new NextRequest(...)`: Next 16's NextRequest defines
  // a read-only `url` getter that clashes with the repo's jsdom Request
  // polyfill (jest.setup.ts). The guard only touches headers + nextUrl.
  return {
    headers: new Headers(headers),
    nextUrl: new URL(
      'https://oracleinsight.xyz/api/v1/safety/pre-trade?asset=ETH&chainId=1&action=swap&tradeAmountUsd=1000'
    ),
    method: 'GET',
  } as unknown as NextRequest;
}

const OK_BUSINESS = () => Promise.resolve(NextResponse.json({ ok: true }, { status: 200 }));

describe('x402 guard', () => {
  describe('chain-aware payment audit fields', () => {
    it('formats verified Solana USDC requirements without assuming the EVM network', () => {
      expect(
        paymentAuditFields({
          network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
          asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
          amount: '20000',
        })
      ).toEqual({
        network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
        asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
        amountUsdc: '0.02',
      });
    });

    it('omits unsupported or malformed payment requirements from audit facts', () => {
      expect(
        paymentAuditFields({ network: 'solana:unknown', asset: 'not-a-mint', amount: '20000' })
      ).toEqual({ network: null });
      expect(
        paymentAuditFields({
          network: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
          asset: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
          amount: '20000',
        })
      ).toEqual({ network: null });
    });

    it('reads 18-decimal BNB Chain requirements on the token grid, not the 6-decimal USDC grid', () => {
      // 0.02 USDT atomic at 18 decimals must audit as 0.02, not 2e13.
      expect(
        paymentAuditFields({
          network: 'eip155:56',
          asset: '0x55d398326f99059fF775485246999027B3197955',
          amount: '20000000000000000',
        })
      ).toEqual({
        network: 'eip155:56',
        asset: '0x55d398326f99059fF775485246999027B3197955',
        amountUsdc: '0.02',
      });
      expect(atomicUnitsToUsdc('20000000000000000', 18)).toBe('0.02');
      expect(atomicUnitsToUsdc('20000')).toBe('0.02');
    });
  });

  describe('settlement audit verdict normalization', () => {
    it('uppercases both REST and preflight verdict variants', () => {
      expect(normalizeAuditVerdict('CAUTION')).toBe('CAUTION');
      expect(normalizeAuditVerdict('block')).toBe('BLOCK');
      expect(normalizeAuditVerdict(' allow ')).toBe('ALLOW');
      expect(normalizeAuditVerdict('danger')).toBe('DANGER');
    });

    it('drops non-verdict values so tool names cannot pollute the verdict column', () => {
      expect(normalizeAuditVerdict('mcp:get_symbols')).toBeUndefined();
      expect(normalizeAuditVerdict('unknown')).toBeUndefined();
      expect(normalizeAuditVerdict(undefined)).toBeUndefined();
    });
  });

  describe('header detection', () => {
    it('detects the v2 PAYMENT-SIGNATURE header', () => {
      expect(isPaidRequest(makeRequest({ 'payment-signature': 'abc' }))).toBe(true);
      expect(isPaidRequest(makeRequest())).toBe(false);
    });

    it('does not treat the legacy v1 X-PAYMENT header as payment', () => {
      expect(isPaidRequest(makeRequest({ 'x-payment': 'legacy' }))).toBe(false);
    });

    it('keeps entry attribution bounded and non-identifying', () => {
      expect(x402AcquisitionSource(makeRequest({ 'x-insight-entry-source': 'docs' }))).toBe('docs');
      expect(x402AcquisitionSource(makeRequest({ 'x-insight-entry-source': 'sendaifun' }))).toBe(
        'sendaifun'
      );
      expect(x402AcquisitionSource(makeRequest({ 'x-insight-entry-source': 'wallet_mcp' }))).toBe(
        'wallet_mcp'
      );
      expect(
        x402AcquisitionSource(makeRequest({ 'x-insight-entry-source': 'campaign-42-wallet-abc' }))
      ).toBe('unknown');
    });

    it('derives the entry source passively when the declared header is absent', () => {
      expect(
        x402AcquisitionSource(makeRequest({ referer: 'https://oracleinsight.xyz/docs/pre-trade' }))
      ).toBe('docs');
      expect(
        x402AcquisitionSource(makeRequest({ referer: 'https://x402scan.com/insight-oracle' }))
      ).toBe('bazaar');
      expect(
        x402AcquisitionSource(makeRequest({ origin: 'https://agent402.tools', referer: '' }))
      ).toBe('bazaar');
      expect(x402AcquisitionSource(makeRequest({ 'user-agent': 'x402-fetch/2.0' }))).toBe('sdk');
      expect(
        x402AcquisitionSource(
          makeRequest({ 'user-agent': 'Mozilla/5.0 (Macintosh) Chrome/130.0 Safari/605.1' })
        )
      ).toBe('direct');
    });

    it('stays unknown for non-browser automation without discovery signals', () => {
      expect(x402AcquisitionSource(makeRequest({ 'user-agent': 'undici/6.0' }))).toBe('unknown');
      expect(x402AcquisitionSource(makeRequest())).toBe('unknown');
      // A declared header always wins over passive derivation.
      expect(
        x402AcquisitionSource(
          makeRequest({ referer: 'https://x402scan.com/x', 'x-insight-entry-source': 'docs' })
        )
      ).toBe('docs');
    });

    it('detects API-key credentials for the legacy path', () => {
      expect(hasAuthCredentials(makeRequest({ 'x-api-key': 'isk_...' }))).toBe(true);
      expect(hasAuthCredentials(makeRequest({ authorization: 'Bearer isk_...' }))).toBe(true);
      expect(hasAuthCredentials(makeRequest())).toBe(false);
    });
  });

  describe('toNextResponse', () => {
    it('maps instructions status, headers, and JSON body', async () => {
      const res = toNextResponse({
        status: 402,
        headers: { 'PAYMENT-REQUIRED': 'quoted' },
        body: { accepts: [] },
      });
      expect(res.status).toBe(402);
      expect(res.headers.get('PAYMENT-REQUIRED')).toBe('quoted');
      const body = await res.json();
      expect(body).toEqual({ accepts: [], guidance: X402_AGENT_RETRY_MANUAL });
    });

    it('mirrors a header-encoded 402 challenge into the body for v1 parsers', async () => {
      const challenge = {
        x402Version: 2,
        error: 'Payment required',
        accepts: [
          {
            scheme: 'exact',
            network: 'eip155:8453',
            amount: '2000',
            asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
            payTo: '0x5FBbbCbF2Ade44F5c604E5E55f11945E1ADdD231',
          },
        ],
      };
      const res = toNextResponse({
        status: 402,
        headers: { 'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(challenge)).toString('base64') },
        body: {},
      });
      expect(res.status).toBe(402);
      await expect(res.json()).resolves.toEqual({
        ...challenge,
        guidance: X402_AGENT_RETRY_MANUAL,
      });
    });

    it('leaves an existing string guidance field untouched on 402 bodies', async () => {
      const res = toNextResponse({
        status: 402,
        headers: { 'PAYMENT-REQUIRED': 'quoted' },
        body: { accepts: [], guidance: 'custom guidance' },
      });
      await expect(res.json()).resolves.toEqual({ accepts: [], guidance: 'custom guidance' });
    });

    it('leaves non-402 bodies and undecodable 402 headers untouched', async () => {
      const ok = toNextResponse({
        status: 200,
        headers: { 'PAYMENT-REQUIRED': 'bm9wZQ==' },
        body: { verdict: 'PASS' },
      });
      await expect(ok.json()).resolves.toEqual({ verdict: 'PASS' });

      const bad = toNextResponse({
        status: 402,
        headers: { 'PAYMENT-REQUIRED': '!!!not-base64!!!' },
        body: {},
      });
      await expect(bad.json()).resolves.toEqual({});
    });
  });

  describe('handlePaidPreTradeRequest', () => {
    it('fails closed with a retryable 503 when the shared rate limit store is unavailable', async () => {
      const unavailable = Object.assign(new Error('database unavailable'), {
        code: 'RATE_LIMIT_STORE_UNAVAILABLE',
      });
      incrementRateLimitMock.mockRejectedValueOnce(unavailable);
      const business = jest.fn(OK_BUSINESS);

      const response = await handlePaidPreTradeRequest(makeRequest(), CFG, business);

      expect(response.status).toBe(503);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(response.headers.get('X-Request-Id')).toMatch(/^req_/);
      await expect(response.json()).resolves.toMatchObject({
        error: 'RATE_LIMIT_STORE_UNAVAILABLE',
      });
      expect(mockedGetServer).not.toHaveBeenCalled();
      expect(business).not.toHaveBeenCalled();
    });

    it('returns an explicit unavailable response when the selected rail cannot initialize', async () => {
      mockedGetServer.mockRejectedValueOnce(new Error('facilitator unavailable'));
      const business = jest.fn(OK_BUSINESS);

      const response = await handlePaidPreTradeRequest(makeRequest(), CFG, business);

      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toMatchObject({
        error: 'X402_PAYMENT_RAIL_UNAVAILABLE',
      });
      expect(response.headers.get('X-Request-Id')).toMatch(/^req_/);
      expect(business).not.toHaveBeenCalled();
    });

    it('returns the core 402 quote without running the business handler', async () => {
      const processHTTPRequest = jest.fn().mockResolvedValue({
        type: 'payment-error',
        response: {
          status: 402,
          headers: { 'PAYMENT-REQUIRED': 'quote' },
          body: { error: 'payment required' },
        },
      });
      mockedGetServer.mockResolvedValue({ processHTTPRequest });

      const business = jest.fn(OK_BUSINESS);
      const res = await handlePaidPreTradeRequest(makeRequest(), CFG, business);

      expect(res.status).toBe(402);
      expect(res.headers.get('PAYMENT-REQUIRED')).toBe('quote');
      expect(business).not.toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mockInsert).not.toHaveBeenCalled();
    });

    it('never appends a HyperCore quote (non-CAIP-2 network) to the bare 402 accepts', async () => {
      const originalFetch = global.fetch;
      const facilitatorFetch = jest.fn();
      global.fetch = facilitatorFetch as unknown as typeof fetch;
      try {
        const processHTTPRequest = jest.fn().mockResolvedValue({
          type: 'payment-error',
          response: {
            status: 402,
            headers: { 'PAYMENT-REQUIRED': 'quote' },
            body: {
              x402Version: 2,
              error: 'Payment required',
              accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: '20000' }],
            },
          },
        });
        mockedGetServer.mockResolvedValue({ processHTTPRequest });

        const config: X402Config = {
          ...CFG,
          hypercore: {
            network: 'hyperliquid:mainnet',
            payTo: '0xdef0000000000000000000000000000000000002',
            facilitatorUrl: 'https://hypercore-facilitator.example',
            merchantId: 'insight',
            merchantSecret: 'a-merchant-secret-that-is-long-enough',
            timeoutMs: 15_000,
            maxTimeoutSeconds: 60,
          },
        };
        const res = await handlePaidPreTradeRequest(makeRequest(), config, OK_BUSINESS);

        expect(res.status).toBe(402);
        const body = (await res.json()) as { accepts?: Array<{ network?: string }> };
        const networks = (body.accepts ?? []).map((entry) => entry.network ?? '');
        expect(networks.length).toBeGreaterThan(0);
        for (const network of networks) {
          expect(network.startsWith('eip155:') || network.startsWith('solana:')).toBe(true);
        }
        // The Core rail is not advertised on discovery-visible endpoints: the
        // self-hosted facilitator is its own resource and must never be hit
        // just to embellish a bare 402.
        expect(facilitatorFetch).not.toHaveBeenCalled();
      } finally {
        global.fetch = originalFetch;
      }
    });

    it('rejects quote floods before payment handling', async () => {
      incrementRateLimitMock.mockResolvedValue({
        count: 49,
        resetTime: Date.now() + 60_000,
      });
      const processHTTPRequest = jest.fn();
      mockedGetServer.mockResolvedValue({ processHTTPRequest });

      const res = await handlePaidPreTradeRequest(makeRequest(), CFG, OK_BUSINESS);

      expect(res.status).toBe(429);
      expect(res.headers.get('X-RateLimit-Limit')).toBe('48');
      expect(processHTTPRequest).not.toHaveBeenCalled();
      expect(mockedGetServer).not.toHaveBeenCalled();
    });

    it('allows the final quote in one full directory discovery sweep', async () => {
      incrementRateLimitMock.mockResolvedValue({
        count: 48,
        resetTime: Date.now() + 60_000,
      });
      const processHTTPRequest = jest.fn().mockResolvedValue({
        type: 'payment-error',
        response: {
          status: 402,
          headers: { 'PAYMENT-REQUIRED': 'quote' },
          body: { error: 'payment required' },
        },
      });
      mockedGetServer.mockResolvedValue({ processHTTPRequest });

      const res = await handlePaidPreTradeRequest(makeRequest(), CFG, OK_BUSINESS);

      expect(res.status).toBe(402);
      expect(processHTTPRequest).toHaveBeenCalledTimes(1);
    });

    it('settles after a 2xx business response and attaches settlement headers', async () => {
      const processHTTPRequest = jest.fn().mockResolvedValue({
        type: 'payment-verified',
        cancellationDispatcher: {},
        paymentPayload: { x402Version: 2 },
        paymentRequirements: {
          scheme: 'exact',
          network: 'eip155:8453',
          asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          amount: '20000',
        },
      });
      const processSettlement = jest.fn().mockResolvedValue({
        success: true,
        transaction: `0x${'a'.repeat(64)}`,
        payer: `0x${'b'.repeat(40)}`,
        // CDP v2 settle responses omit `amount`; the guard must fall back to
        // the configured atomic charge so audit rows keep their amount.
        amount: undefined,
        network: 'eip155:8453',
        headers: { 'PAYMENT-RESPONSE': 'receipt' },
        requirements: {},
      });
      mockedGetServer.mockResolvedValue({ processHTTPRequest, processSettlement });

      const business = jest.fn(() =>
        Promise.resolve(NextResponse.json({ ok: true, data: { verdict: 'PASS' } }, { status: 200 }))
      );
      mockInsert.mockClear();
      const res = await handlePaidPreTradeRequest(
        makeRequest({ 'x-insight-entry-source': 'docs' }),
        CFG,
        business
      );
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(business).toHaveBeenCalledTimes(1);
      expect(processSettlement).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(200);
      expect(res.headers.get('PAYMENT-RESPONSE')).toBe('receipt');
      expect(mockInsert).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'settled',
          tx_hash: `0x${'a'.repeat(64)}`,
          payer: `0x${'b'.repeat(40)}`,
          amount_usdc: '0.02',
          network: 'eip155:8453',
          verdict: 'PASS',
          acquisition_source: 'docs',
        })
      );
    });

    it('skips settlement when the business response is non-2xx', async () => {
      const processHTTPRequest = jest.fn().mockResolvedValue({
        type: 'payment-verified',
        cancellationDispatcher: {},
        paymentPayload: { x402Version: 2 },
        paymentRequirements: {
          scheme: 'exact',
          network: 'eip155:8453',
          asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          amount: '20000',
        },
      });
      const processSettlement = jest.fn();
      mockedGetServer.mockResolvedValue({ processHTTPRequest, processSettlement });

      const business = jest.fn(() =>
        Promise.resolve(NextResponse.json({ ok: false }, { status: 500 }))
      );
      const res = await handlePaidPreTradeRequest(makeRequest(), CFG, business);

      expect(res.status).toBe(500);
      expect(processSettlement).not.toHaveBeenCalled();
      expect(res.headers.get('PAYMENT-RESPONSE')).toBeNull();
    });

    it('attaches failure settlement headers but keeps the 200 business response', async () => {
      const processHTTPRequest = jest.fn().mockResolvedValue({
        type: 'payment-verified',
        cancellationDispatcher: {},
        paymentPayload: { x402Version: 2 },
        paymentRequirements: {
          scheme: 'exact',
          network: 'eip155:8453',
          asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          amount: '20000',
        },
      });
      const processSettlement = jest.fn().mockResolvedValue({
        success: false,
        errorReason: 'insufficient_funds',
        headers: { 'PAYMENT-RESPONSE': 'failed-receipt' },
        response: { status: 402, headers: {}, body: {} },
      });
      mockedGetServer.mockResolvedValue({ processHTTPRequest, processSettlement });

      const res = await handlePaidPreTradeRequest(makeRequest(), CFG, OK_BUSINESS);

      // The check completed; the client was not charged. Fail the settlement
      // on the header so the client can retry payment without re-running.
      expect(res.status).toBe(200);
      expect(res.headers.get('PAYMENT-RESPONSE')).toBe('failed-receipt');
    });

    it('routes a HyperCore usdSend payload through the self-hosted facilitator without invoking the EVM server', async () => {
      const originalFetch = global.fetch;
      const facilitatorFetch = jest.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/verify')) {
          return Response.json({ isValid: true, payer: `0x${'b'.repeat(40)}` });
        }
        if (url.endsWith('/settle')) {
          return Response.json({
            success: true,
            transaction: `hcx_${'a'.repeat(32)}`,
            network: 'hyperliquid:mainnet',
            payer: `0x${'b'.repeat(40)}`,
            amount: '0.02',
          });
        }
        throw new Error(`unexpected facilitator request ${url}`);
      });
      global.fetch = facilitatorFetch as unknown as typeof fetch;
      try {
        const config: X402Config = {
          ...CFG,
          hypercore: {
            network: 'hyperliquid:mainnet',
            payTo: '0xdef0000000000000000000000000000000000002',
            facilitatorUrl: 'https://hypercore-facilitator.example',
            merchantId: 'insight',
            merchantSecret: 'a-merchant-secret-that-is-long-enough',
            timeoutMs: 15_000,
            maxTimeoutSeconds: 60,
          },
        };
        const paymentPayload = {
          x402Version: 2,
          accepted: { network: 'hyperliquid:mainnet' },
          payload: { quoteId: 'quote_0123456789abcdefghijklmnopqrstuv' },
        };
        const header = Buffer.from(JSON.stringify(paymentPayload), 'utf8').toString('base64');
        const business = jest.fn(() =>
          Promise.resolve(NextResponse.json({ data: { verdict: 'PASS' } }))
        );
        const response = await handlePaidPreTradeRequest(
          makeRequest({ 'payment-signature': header }),
          config,
          business
        );
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(business).toHaveBeenCalledTimes(1);
        expect(mockedGetServer).not.toHaveBeenCalled();
        expect(facilitatorFetch).toHaveBeenCalledTimes(2);
        expect(response.headers.get('payment-response')).not.toBeNull();
        expect(mockInsert).toHaveBeenCalledWith(
          expect.objectContaining({
            status: 'settled',
            network: 'hyperliquid:mainnet',
            asset: 'USDC',
            tx_hash: `hcx_${'a'.repeat(32)}`,
          })
        );
      } finally {
        global.fetch = originalFetch;
      }
    });
  });
});

describe('x402AcquisitionSource agent-native attribution', () => {
  it('exposes exactly the ten labels the database CHECK allows', () => {
    expect(X402_ACQUISITION_SOURCES).toEqual([
      'direct',
      'docs',
      'bazaar',
      'mcp',
      'sdk',
      'skill',
      'wallet_mcp',
      'sendaifun',
      'solana_directory',
      'unknown',
    ]);
  });

  it.each(['skill', 'wallet_mcp', 'sendaifun', 'solana_directory', 'mcp'])(
    'honors the declared %s label',
    (label) => {
      expect(x402AcquisitionSource(makeRequest({ 'x-insight-entry-source': label }))).toBe(label);
    }
  );

  it('ignores free-form values and falls back when the header is missing', () => {
    expect(x402AcquisitionSource(makeRequest({ 'x-insight-entry-source': 'campaign-42' }))).toBe(
      'unknown'
    );
    expect(x402AcquisitionSource(makeRequest())).toBe('unknown');
  });

  it('maps MCP bridges, Skill directories and Solana directories passively', () => {
    expect(
      x402AcquisitionSource(makeRequest({ 'user-agent': '@modelcontextprotocol/sdk/1.0.0' }))
    ).toBe('mcp');
    expect(x402AcquisitionSource(makeRequest({ referer: 'https://sendaifun.com/skills' }))).toBe(
      'sendaifun'
    );
    expect(
      x402AcquisitionSource(
        makeRequest({ referer: 'https://github.com/solana-foundation/awesome-solana-ai' })
      )
    ).toBe('solana_directory');
  });

  it('keeps a declared label authoritative over passive signals', () => {
    expect(
      x402AcquisitionSource(
        makeRequest({
          'x-insight-entry-source': 'skill',
          'user-agent': '@modelcontextprotocol/sdk/1.0.0',
        })
      )
    ).toBe('skill');
  });
});

describe('x402OnboardingHeaders 402 hints', () => {
  const headers = x402OnboardingHeaders();

  it('exposes exactly the four advisory hints', () => {
    expect(Object.keys(headers).sort()).toEqual([
      'x-insight-entry-source-hint',
      'x-insight-mcp-install',
      'x-insight-no-wallet',
      'x-insight-quickstart',
    ]);
  });

  it('advertises the existing verified signup grant, not an anonymous free tier', () => {
    const hint = headers['x-insight-no-wallet'];
    expect(hint).toContain('X-API-Key');
    expect(hint).toContain('400 credits');
    expect(hint).toContain('email verification');
    expect(hint).toContain('https://www.oracleinsight.xyz/docs/x402');
  });

  it('keeps every hint free of keys, wallets and payment challenges', () => {
    for (const value of Object.values(headers)) {
      expect(value).not.toMatch(/ins_[A-Za-z0-9]|0x[a-fA-F0-9]{20,}|PAYMENT-SIGNATURE|accepts/);
      expect(value).not.toContain('\n');
    }
  });

  it('keeps the attribution hint on the same ten-label vocabulary', () => {
    for (const label of X402_ACQUISITION_SOURCES) {
      expect(headers['x-insight-entry-source-hint']).toContain(label);
    }
  });

  it('advertises the branded launcher rather than the raw bridge', () => {
    const hint = headers['x-insight-mcp-install'];
    expect(hint).toBe('npx -y --package=oracle-insight-mcp insight-mcp');
    expect(hint).not.toContain('mcp-remote');
  });
});
