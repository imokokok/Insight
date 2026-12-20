import { NextResponse } from 'next/server';

import { verifyCronSecret } from '@/lib/api/cronAuth';
import { reputationService } from '@/lib/oracles/services/reputationService';

import { GET } from '../route';
import { normalizeReputationScheduledFor, runReputationCalculation } from '../runner';

jest.mock('@/lib/api/cronAuth', () => ({
  verifyCronSecret: jest.fn(),
}));

jest.mock('@/lib/oracles/services/reputationService', () => ({
  reputationService: { calculateAndStore: jest.fn() },
}));

jest.mock('@/lib/utils/logger', () => ({
  normalizeError: (e: unknown) => (e instanceof Error ? e : new Error(String(e))),
  createLogger: () => ({
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  }),
}));

const mockedVerify = verifyCronSecret as jest.MockedFunction<typeof verifyCronSecret>;
const mockedCalculate = reputationService.calculateAndStore as jest.MockedFunction<
  typeof reputationService.calculateAndStore
>;

function githubRunResponse(metadata: Record<string, unknown>, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => metadata,
  } as Response;
}

function githubRunOptions(runId: string) {
  return {
    eventName: 'schedule',
    githubRun: {
      apiUrl: 'https://api.github.com',
      repository: 'insight-labs/insight',
      runId,
      token: 'unit-test-token',
    },
  };
}

let originalFetch: typeof globalThis.fetch | undefined;
let fetchMock: jest.Mock;

describe('reputation cron pipeline', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    originalFetch = globalThis.fetch;
    fetchMock = jest.fn();
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalFetch) globalThis.fetch = originalFetch;
    else Reflect.deleteProperty(globalThis, 'fetch');
  });

  it('exposes the same successful pipeline to scripts and the HTTP fallback', async () => {
    mockedCalculate.mockResolvedValue({ total: 10, success: 9, failed: 1 });

    await expect(runReputationCalculation()).resolves.toEqual({
      status: 200,
      body: {
        success: true,
        data: { total: 10, success: 9, failed: 1 },
        message: 'Cron calculation complete: 9/10 successful',
      },
    });
    expect(mockedCalculate).toHaveBeenCalledWith();
  });

  it('uses the timezone-qualified dispatch slot as the snapshot timestamp across retries', async () => {
    mockedCalculate.mockResolvedValue({ total: 10, success: 9, failed: 1 });
    const scheduledFor = '2026-12-12 10:13:00+00';

    await expect(runReputationCalculation({ scheduledFor })).resolves.toMatchObject({
      status: 200,
    });
    await expect(runReputationCalculation({ scheduledFor })).resolves.toMatchObject({
      status: 200,
    });

    expect(normalizeReputationScheduledFor(scheduledFor)).toBe('2026-12-12T10:13:00.000Z');
    expect(mockedCalculate).toHaveBeenNthCalledWith(1, {
      snapshotTime: '2026-12-12T10:13:00.000Z',
    });
    expect(mockedCalculate).toHaveBeenNthCalledWith(2, {
      snapshotTime: '2026-12-12T10:13:00.000Z',
    });
  });

  it('uses the stable workflow-run creation time for a native schedule and its rerun', async () => {
    mockedCalculate.mockResolvedValue({ total: 1, success: 1, failed: 0 });
    fetchMock.mockResolvedValue(
      githubRunResponse({
        id: 81001,
        event: 'schedule',
        created_at: '2026-12-12T10:07:13Z',
      })
    );

    await expect(runReputationCalculation(githubRunOptions('81001'))).resolves.toMatchObject({
      status: 200,
    });
    // The same run ID resolves to the same creation time on every attempt.
    await expect(runReputationCalculation(githubRunOptions('81001'))).resolves.toMatchObject({
      status: 200,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      new URL('https://api.github.com/repos/insight-labs/insight/actions/runs/81001'),
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({ Authorization: 'Bearer unit-test-token' }),
      })
    );
    expect(mockedCalculate).toHaveBeenNthCalledWith(1, {
      snapshotTime: '2026-12-12T10:07:13.000Z',
    });
    expect(mockedCalculate).toHaveBeenNthCalledWith(2, {
      snapshotTime: '2026-12-12T10:07:13.000Z',
    });
  });

  it('uses a distinct slot for a different native scheduled run ID', async () => {
    mockedCalculate.mockResolvedValue({ total: 1, success: 1, failed: 0 });
    const createdAt = new Map([
      ['81001', '2026-12-12T10:07:13Z'],
      ['81002', '2026-12-12T12:07:20Z'],
    ]);
    fetchMock.mockImplementation(async (input) => {
      const runId = new URL(String(input)).pathname.split('/').at(-1) ?? '';
      return githubRunResponse({
        id: Number(runId),
        event: 'schedule',
        created_at: createdAt.get(runId),
      });
    });

    await runReputationCalculation(githubRunOptions('81001'));
    await runReputationCalculation(githubRunOptions('81002'));

    expect(mockedCalculate).toHaveBeenNthCalledWith(1, {
      snapshotTime: '2026-12-12T10:07:13.000Z',
    });
    expect(mockedCalculate).toHaveBeenNthCalledWith(2, {
      snapshotTime: '2026-12-12T12:07:20.000Z',
    });
  });

  it.each(['', 'not-a-run-id'])(
    'fails closed for invalid native schedule run ID %s',
    async (runId) => {
      const result = await runReputationCalculation(githubRunOptions(runId));

      expect(result.status).toBe(500);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(mockedCalculate).not.toHaveBeenCalled();
    }
  );

  it('fails closed when GitHub returns metadata for a different run', async () => {
    fetchMock.mockResolvedValue(
      githubRunResponse({ id: 81002, event: 'schedule', created_at: '2026-12-12T10:07:13Z' })
    );

    const result = await runReputationCalculation(githubRunOptions('81001'));

    expect(result.status).toBe(500);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockedCalculate).not.toHaveBeenCalled();
  });

  it('fails closed when native schedule metadata omits created_at', async () => {
    fetchMock.mockResolvedValue(githubRunResponse({ id: 81001, event: 'schedule' }));

    const result = await runReputationCalculation(githubRunOptions('81001'));

    expect(result.status).toBe(500);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockedCalculate).not.toHaveBeenCalled();
  });

  it('fails closed when native schedule response JSON cannot be parsed', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('invalid JSON');
      },
    } as Response);

    const result = await runReputationCalculation(githubRunOptions('81001'));

    expect(result.status).toBe(500);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockedCalculate).not.toHaveBeenCalled();
  });

  it('fails closed for GitHub API errors and malformed timestamps', async () => {
    fetchMock.mockResolvedValueOnce(githubRunResponse({}, 403)).mockResolvedValueOnce(
      githubRunResponse({
        id: 81001,
        event: 'schedule',
        created_at: '2026-12-12T10:07:13',
      })
    );

    const apiError = await runReputationCalculation(githubRunOptions('81001'));
    const invalidTimestamp = await runReputationCalculation(githubRunOptions('81001'));

    expect(apiError.status).toBe(500);
    expect(invalidTimestamp.status).toBe(500);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mockedCalculate).not.toHaveBeenCalled();
  });

  it('fails closed when native schedule credentials are missing', async () => {
    const result = await runReputationCalculation({
      eventName: 'schedule',
      githubRun: { apiUrl: 'https://api.github.com', repository: 'insight-labs/insight' },
    });

    expect(result.status).toBe(500);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockedCalculate).not.toHaveBeenCalled();
  });

  it('uses an explicit dispatcher slot without calling the GitHub API', async () => {
    mockedCalculate.mockResolvedValue({ total: 1, success: 1, failed: 0 });

    await expect(
      runReputationCalculation({
        ...githubRunOptions('81001'),
        eventName: 'workflow_dispatch',
        scheduledFor: '2026-12-12 10:13:00+00',
      })
    ).resolves.toMatchObject({ status: 200 });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockedCalculate).toHaveBeenCalledWith({
      snapshotTime: '2026-12-12T10:13:00.000Z',
    });
  });

  it('normalizes Z and numeric-offset representations to the same logical slot', () => {
    expect(normalizeReputationScheduledFor('2026-12-12T10:13:00Z')).toBe(
      '2026-12-12T10:13:00.000Z'
    );
    expect(normalizeReputationScheduledFor('2026-12-12T18:13:00+08:00')).toBe(
      '2026-12-12T10:13:00.000Z'
    );
    expect(normalizeReputationScheduledFor('2026-12-12 18:13:00+08')).toBe(
      '2026-12-12T10:13:00.000Z'
    );
  });

  it.each([
    undefined,
    '2026-12-12T10:13:00',
    '2026-02-30T10:13:00Z',
    '2026-12-12T10:13:00+14:01',
    'not-a-timestamp',
  ])('fails closed without calling the service for invalid slot %p', async (scheduledFor) => {
    const result = await runReputationCalculation({ scheduledFor });

    expect(result.status).toBe(500);
    expect(result.body).toEqual({ success: false, error: 'Calculation failed' });
    expect(mockedCalculate).not.toHaveBeenCalled();
  });

  it('keeps the HTTP fallback protected by the cron secret', async () => {
    mockedVerify.mockReturnValue(new NextResponse('unauthorized', { status: 401 }));

    const response = await GET(new Request('https://www.oracleinsight.xyz/api/cron/reputation'));

    expect(response.status).toBe(401);
    expect(mockedCalculate).not.toHaveBeenCalled();
  });

  it('returns a failing status to make GitHub Actions fail visibly', async () => {
    mockedCalculate.mockRejectedValue(new Error('provider outage'));

    await expect(runReputationCalculation()).resolves.toEqual({
      status: 500,
      body: { success: false, error: 'Calculation failed' },
    });
  });
});
