import { NextResponse } from 'next/server';

import {
  installFeedCriticalSinkRuntime,
  resetFeedCriticalSinkForTests,
} from '@/lib/oracles/feedCriticalEventSink';
import {
  resetFeedReadTelemetryForTests,
  recordFeedReadFailure,
} from '@/lib/oracles/feedReadTelemetry';

import { GET } from '../route';

const mockVerifyCronSecret = jest.fn();

jest.mock('@/lib/api/cronAuth', () => ({
  verifyCronSecret: (...args: unknown[]) => mockVerifyCronSecret(...args),
}));

describe('GET /api/ops/feed-read-metrics', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetFeedCriticalSinkForTests();
    resetFeedReadTelemetryForTests();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockVerifyCronSecret.mockReturnValue(null);
  });

  it('rejects unauthenticated callers', async () => {
    mockVerifyCronSecret.mockReturnValueOnce(
      NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    );
    const response = await GET(
      new Request('https://www.oracleinsight.xyz/api/ops/feed-read-metrics')
    );
    expect(response.status).toBe(401);
  });

  afterEach(() => {
    resetFeedCriticalSinkForTests();
    jest.restoreAllMocks();
  });

  it('returns non-destructive metrics and rejection telemetry with no-store headers', async () => {
    recordFeedReadFailure({
      provider: 'chainlink',
      error: new Error('Feed identity does not match registry'),
      chainId: 8453,
      feedSymbol: 'BTC/USD',
    });

    const response = await GET(
      new Request('https://www.oracleinsight.xyz/api/ops/feed-read-metrics')
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    const body = await response.json();
    expect(body.scope).toBe('instance-local');
    expect(body.telemetry.rejectionsByReason.identity_mismatch).toBe(1);
    expect(body.telemetry.rejectionsByProvider.chainlink.identity_mismatch).toBe(1);
    expect(body.telemetry.recentRejections).toHaveLength(1);
    expect(body.readMetrics.push_oracle.reads).toHaveProperty('loaded');

    // Polling twice must not drain counters.
    const second = await (
      await GET(new Request('https://www.oracleinsight.xyz/api/ops/feed-read-metrics'))
    ).json();
    expect(second.telemetry.rejectionsByReason.identity_mismatch).toBe(1);
    expect(body.criticalSink).toMatchObject({ persistedToD1: expect.any(Number) });
    expect(body.persistedCritical).toBeUndefined();
  });

  it('reads durable cross-isolate critical events from D1 only when persisted=1', async () => {
    const allMock = jest.fn(async () => ({
      success: true,
      results: [
        {
          provider: 'chainlink',
          reason: 'identity_mismatch',
          created_at_ms: 1_766_000_000_000,
          feed_symbol: 'ETH/USD',
          feed_address: '0xabc',
        },
      ],
    }));
    installFeedCriticalSinkRuntime({
      getDatabase: () => ({
        prepare: () => ({
          bind() {
            return this;
          },
          run: async () => ({ success: true, meta: { changes: 1 } }),
          all: allMock,
        }),
      }),
      waitUntil: (p) => {
        void p;
      },
    });

    const defaultBody = await (
      await GET(new Request('https://www.oracleinsight.xyz/api/ops/feed-read-metrics'))
    ).json();
    expect(defaultBody.persistedCritical).toBeUndefined();
    expect(allMock).not.toHaveBeenCalled();

    const persistedBody = await (
      await GET(new Request('https://www.oracleinsight.xyz/api/ops/feed-read-metrics?persisted=1'))
    ).json();
    expect(persistedBody.persistedCritical.available).toBe(true);
    expect(persistedBody.persistedCritical.events).toEqual([
      {
        provider: 'chainlink',
        reason: 'identity_mismatch',
        createdAtMs: 1_766_000_000_000,
        feedSymbol: 'ETH/USD',
        feedAddress: '0xabc',
      },
    ]);
    expect(allMock).toHaveBeenCalledTimes(1);
  });
});
