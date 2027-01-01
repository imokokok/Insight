/** @jest-environment node */
import { CRON_TRIGGER_HEADER, CRON_TRIGGER_VALUE } from '@/lib/api/cronAuth';

import { GET } from '../route';

const mockEnv: Record<string, unknown> = {};
jest.mock(
  'cloudflare:workers',
  () => ({
    get env() {
      return mockEnv;
    },
  }),
  { virtual: true }
);

const AUTH_HEADERS = {
  Authorization: 'Bearer test-ops-cron',
  [CRON_TRIGGER_HEADER]: CRON_TRIGGER_VALUE,
};

function mockD1(results: Record<string, unknown>[]) {
  return {
    prepare: jest.fn(() => ({ all: jest.fn().mockResolvedValue({ results }) })),
  };
}

const prior = process.env.CRON_SECRET;
beforeEach(() => {
  process.env.CRON_SECRET = 'test-ops-cron';
  for (const key of Object.keys(mockEnv)) delete mockEnv[key];
});
afterEach(() => {
  if (prior === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = prior;
});

it('returns 401 without the CF cron trigger header', async () => {
  const db = mockD1([]);
  mockEnv.INSIGHT_TIMESERIES = db;
  const response = await GET(
    new Request('https://test/api/cron/feed-operations-watch', {
      headers: { Authorization: 'Bearer test-ops-cron' },
    })
  );
  expect(response.status).toBe(401);
  expect(db.prepare).not.toHaveBeenCalled();
});

it('returns 401 for a direct public request', async () => {
  const db = mockD1([]);
  mockEnv.INSIGHT_TIMESERIES = db;
  const response = await GET(new Request('https://test/api/cron/feed-operations-watch'));
  expect(response.status).toBe(401);
  expect(db.prepare).not.toHaveBeenCalled();
});

it('fails closed when the D1 binding is unavailable', async () => {
  const response = await GET(
    new Request('https://test/api/cron/feed-operations-watch', { headers: AUTH_HEADERS })
  );
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({
    success: false,
    error: 'FEED_OPS_D1_UNAVAILABLE',
  });
});

it('reports a healthy registry and snapshot', async () => {
  const now = Date.now();
  mockEnv.INSIGHT_TIMESERIES = mockD1([
    {
      published_at_ms: now - 600_000,
      source_cutoff_utc: new Date(now - 600_000).toISOString(),
      snapshot_hour: new Date(now - 600_000).toISOString(),
    },
  ]);
  const response = await GET(
    new Request('https://test/api/cron/feed-operations-watch', { headers: AUTH_HEADERS })
  );
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.success).toBe(true);
  expect(body.status).toBe('healthy');
  expect(body.registryStale).toBe(false);
  expect(body.snapshotStale).toBe(false);
});

it('reports stale publication without failing the request', async () => {
  const now = Date.now();
  mockEnv.INSIGHT_TIMESERIES = mockD1([
    {
      published_at_ms: now - 10_000_000,
      source_cutoff_utc: new Date(now - 10_000_000).toISOString(),
      snapshot_hour: new Date(now - 600_000).toISOString(),
    },
  ]);
  const response = await GET(
    new Request('https://test/api/cron/feed-operations-watch', { headers: AUTH_HEADERS })
  );
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.status).toBe('stale');
  expect(body.registryStale).toBe(true);
});

it('returns a bounded failure code on malformed D1 rows', async () => {
  mockEnv.INSIGHT_TIMESERIES = mockD1([{ published_at_ms: 'invalid' }]);
  const response = await GET(
    new Request('https://test/api/cron/feed-operations-watch', { headers: AUTH_HEADERS })
  );
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({
    success: false,
    error: 'FEED_OPS_CHECK_FAILED',
  });
});
