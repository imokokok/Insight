/** @jest-environment node */
import { CRON_TRIGGER_HEADER, CRON_TRIGGER_VALUE } from '@/lib/api/cronAuth';
import {
  collectCoverageSlo,
  getCoverageAlertChanges,
  getCoverageSlo,
} from '@/lib/coverage/collector';
import { RequestDeadlineExceededError } from '@/lib/utils/requestDeadline';

import { GET } from '../route';

jest.mock('@/lib/coverage/collector', () => ({
  collectCoverageSlo: jest.fn(),
  getCoverageSlo: jest.fn(),
  getCoverageAlertChanges: jest.fn(),
}));
const prior = process.env.CRON_SECRET;
beforeEach(() => {
  process.env.CRON_SECRET = 'test-coverage-cron';
  jest.mocked(getCoverageAlertChanges).mockResolvedValue({ newFailures: [], recoveries: [] });
});
afterEach(() => {
  if (prior === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = prior;
});
it('requires actual cron authentication before sampling', async () => {
  const response = await GET(new Request('https://test/api/cron/coverage-slo'));
  expect(response.status).toBe(401);
  expect(collectCoverageSlo).not.toHaveBeenCalled();
});
it('returns 401 when the CF cron trigger header is missing', async () => {
  const response = await GET(
    new Request('https://test/api/cron/coverage-slo', {
      headers: { Authorization: 'Bearer test-coverage-cron' },
    })
  );
  expect(response.status).toBe(401);
  expect(collectCoverageSlo).not.toHaveBeenCalled();
});
it('keeps historical SLO alerts separate from a healthy latest sample', async () => {
  jest.mocked(collectCoverageSlo).mockResolvedValue([]);
  jest.mocked(getCoverageSlo).mockResolvedValue({
    targets: [
      {
        asset: 'USDC',
        chain_id: 1,
        status: 'MEASUREMENT_GAP',
        signedStatus: 'BELOW_OBJECTIVE',
        latest: { status: 'PASS', signedReady: true, reasons: [] },
      },
    ],
  } as Awaited<ReturnType<typeof getCoverageSlo>>);
  const response = await GET(
    new Request('https://test/api/cron/coverage-slo', {
      headers: {
        Authorization: 'Bearer test-coverage-cron',
        [CRON_TRIGGER_HEADER]: CRON_TRIGGER_VALUE,
      },
    })
  );
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body.alerts).toHaveLength(1);
  expect(body.latestAlerts).toEqual([]);
  expect(body.newFailures).toEqual([]);
});
it('reports an unhealthy latest sample independently of the rolling SLO', async () => {
  jest.mocked(collectCoverageSlo).mockResolvedValue([]);
  jest.mocked(getCoverageSlo).mockResolvedValue({
    targets: [
      {
        asset: 'USDC',
        chain_id: 8453,
        status: 'HEALTHY',
        signedStatus: 'HEALTHY',
        latest: {
          status: 'INSUFFICIENT_COVERAGE',
          signedReady: false,
          reasons: ['INSUFFICIENT_COVERAGE'],
        },
      },
    ],
  } as Awaited<ReturnType<typeof getCoverageSlo>>);
  const response = await GET(
    new Request('https://test/api/cron/coverage-slo', {
      headers: {
        Authorization: 'Bearer test-coverage-cron',
        [CRON_TRIGGER_HEADER]: CRON_TRIGGER_VALUE,
      },
    })
  );

  const body = await response.json();
  expect(body.alerts).toEqual([]);
  expect(body.latestAlerts).toEqual([
    {
      asset: 'USDC',
      chainId: 8453,
      status: 'INSUFFICIENT_COVERAGE',
      signedReady: false,
      reasons: ['INSUFFICIENT_COVERAGE'],
    },
  ]);
});
it('surfaces only a new incident as a workflow failure signal', async () => {
  jest.mocked(collectCoverageSlo).mockResolvedValue([]);
  jest
    .mocked(getCoverageSlo)
    .mockResolvedValue({ targets: [] } as Awaited<ReturnType<typeof getCoverageSlo>>);
  jest.mocked(getCoverageAlertChanges).mockResolvedValue({
    newFailures: [{ asset: 'ETH', chainId: 8453, status: 'INSUFFICIENT_COVERAGE', reasons: [] }],
    recoveries: [],
  });
  const response = await GET(
    new Request('https://test/api/cron/coverage-slo', {
      headers: {
        Authorization: 'Bearer test-coverage-cron',
        [CRON_TRIGGER_HEADER]: CRON_TRIGGER_VALUE,
      },
    })
  );
  expect((await response.json()).newFailures).toEqual([
    { asset: 'ETH', chainId: 8453, status: 'INSUFFICIENT_COVERAGE', reasons: [] },
  ]);
});
it('fails the run on persistence failure', async () => {
  jest.mocked(collectCoverageSlo).mockRejectedValue(new Error('storage unavailable'));
  const response = await GET(
    new Request('https://test/api/cron/coverage-slo', {
      headers: {
        Authorization: 'Bearer test-coverage-cron',
        [CRON_TRIGGER_HEADER]: CRON_TRIGGER_VALUE,
      },
    })
  );
  expect(response.status).toBe(503);
});
it('returns a safe stage code for an unavailable coverage database read', async () => {
  jest.mocked(collectCoverageSlo).mockRejectedValue(new Error('COVERAGE_SLO_READ_FAILED'));
  const response = await GET(
    new Request('https://test/api/cron/coverage-slo', {
      headers: {
        Authorization: 'Bearer test-coverage-cron',
        [CRON_TRIGGER_HEADER]: CRON_TRIGGER_VALUE,
      },
    })
  );
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ success: false, error: 'COVERAGE_SLO_READ_FAILED' });
});

it('forwards the route deadline signal to every coverage stage', async () => {
  jest.mocked(collectCoverageSlo).mockResolvedValue([]);
  jest
    .mocked(getCoverageSlo)
    .mockResolvedValue({ targets: [] } as Awaited<ReturnType<typeof getCoverageSlo>>);
  const response = await GET(
    new Request('https://test/api/cron/coverage-slo', {
      headers: {
        Authorization: 'Bearer test-coverage-cron',
        [CRON_TRIGGER_HEADER]: CRON_TRIGGER_VALUE,
      },
    })
  );

  expect(response.status).toBe(200);
  expect(collectCoverageSlo).toHaveBeenCalledWith(
    expect.objectContaining({ signal: expect.anything() })
  );
  expect(getCoverageSlo).toHaveBeenCalledWith(
    24,
    expect.objectContaining({ signal: expect.anything() })
  );
  expect(getCoverageAlertChanges).toHaveBeenCalledWith(
    [],
    expect.any(Object),
    expect.objectContaining({ signal: expect.anything() })
  );
});

it('returns a retryable deadline code before the platform hard timeout', async () => {
  jest
    .mocked(collectCoverageSlo)
    .mockRejectedValue(new RequestDeadlineExceededError('Coverage collection deadline exceeded'));
  const response = await GET(
    new Request('https://test/api/cron/coverage-slo', {
      headers: {
        Authorization: 'Bearer test-coverage-cron',
        [CRON_TRIGGER_HEADER]: CRON_TRIGGER_VALUE,
      },
    })
  );

  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({
    success: false,
    error: 'COVERAGE_COLLECTION_DEADLINE_EXCEEDED',
  });
});
