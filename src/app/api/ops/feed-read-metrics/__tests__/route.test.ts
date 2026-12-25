import { NextResponse } from 'next/server';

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
  });
});
