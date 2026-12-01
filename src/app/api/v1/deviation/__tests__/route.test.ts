/** @jest-environment node */
import { NextRequest } from 'next/server';

import { getDeviationTimeline } from '@/lib/api/services/deviationService';

import { GET } from '../route';

jest.mock('@/lib/api/services/deviationService', () => ({
  getDeviationTimeline: jest.fn(),
}));

type Handler = (request: NextRequest, context: unknown) => Promise<Response>;

function makeRequest(query: string, headers: Record<string, string> = {}) {
  return new NextRequest(`https://test/api/v1/deviation?${query}`, { headers });
}

beforeEach(() => {
  jest
    .mocked(getDeviationTimeline)
    .mockReset()
    .mockResolvedValue({
      symbol: 'BTC',
      dateRange: { from: '2026-11-24', to: '2026-12-01' },
      providers: [],
      timeline: [],
    });
});

describe('GET /api/v1/deviation public history window', () => {
  it('serves anonymous requests within the 7-day public window', async () => {
    const response = await (GET as unknown as Handler)(
      makeRequest('symbol=BTC&from=2026-11-24&to=2026-12-01'),
      { requestId: 'test' }
    );

    expect(response.status).toBe(200);
    expect(getDeviationTimeline).toHaveBeenCalledWith({
      symbol: 'BTC',
      from: '2026-11-24',
      to: '2026-12-01',
      interval: '24h',
    });
  });

  it('rejects anonymous ranges over 7 days before reading history', async () => {
    const response = await (GET as unknown as Handler)(
      makeRequest('symbol=BTC&from=2026-11-23&to=2026-12-01'),
      { requestId: 'test' }
    );

    expect(response.status).toBe(401);
    const body = await response.json();
    expect(body.error.code).toBe('UNAUTHORIZED');
    expect(body.error.details.publicTierLimits.rangeDays).toBe(7);
    expect(getDeviationTimeline).not.toHaveBeenCalled();
  });

  it('keeps full-history access for API-key callers', async () => {
    const response = await (GET as unknown as Handler)(
      makeRequest('symbol=BTC&from=2026-11-01&to=2026-12-01', { 'x-api-key': 'test-key' }),
      { requestId: 'test' }
    );

    expect(response.status).toBe(200);
    expect(getDeviationTimeline).toHaveBeenCalledWith({
      symbol: 'BTC',
      from: '2026-11-01',
      to: '2026-12-01',
      interval: '24h',
    });
  });
});
