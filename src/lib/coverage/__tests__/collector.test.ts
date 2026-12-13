import { createServiceRoleClient } from '@/lib/supabase/server';
import { getTursoOpsClient } from '@/lib/turso/ops/client';
import {
  readTursoCoverageCadenceStartSlot,
  readTursoCoverageSummary,
} from '@/lib/turso/ops/coverageSloRepository';
import { ensureTursoOpsSchema } from '@/lib/turso/ops/schema';

import { collectCoverageSlo, getCoverageAlertChanges, getCoverageSlo } from '../collector';
import { assessCoverage } from '../service';

jest.mock('@/lib/supabase/server', () => ({ createServiceRoleClient: jest.fn() }));
jest.mock('@/lib/turso/ops/client', () => ({ getTursoOpsClient: jest.fn() }));
jest.mock('@/lib/turso/ops/schema', () => ({ ensureTursoOpsSchema: jest.fn() }));
jest.mock('@/lib/turso/ops/coverageSloRepository', () => ({
  ...jest.requireActual('@/lib/turso/ops/coverageSloRepository'),
  readTursoCoverageCadenceStartSlot: jest.fn(),
  readTursoCoverageSummary: jest.fn(),
}));
jest.mock('../service', () => ({
  assessCoverage: jest.fn(),
  COVERAGE_POLICY_ID: `0x${'11'.repeat(32)}`,
}));
const upsert = jest.fn();
const from = jest.fn();
const maybeSingle = jest.fn();
const rpc = jest.fn();
const history = jest.fn();
const upsertResult = jest.fn();
const readResult = jest.fn();
const sampleWriteResult = jest.fn();
const readinessResult = jest.fn();
const summaryResult = jest.fn();
const historyResult = jest.fn();
const originalCoverageSloMode = process.env.TURSO_COVERAGE_SLO_MODE;
beforeEach(() => {
  jest.clearAllMocks();
  process.env.TURSO_COVERAGE_SLO_MODE = 'supabase';
  const sampleWriteQuery = {
    select: jest.fn(),
    abortSignal: jest.fn(),
    maybeSingle: sampleWriteResult,
  };
  sampleWriteQuery.select.mockReturnValue(sampleWriteQuery);
  sampleWriteQuery.abortSignal.mockReturnValue(sampleWriteQuery);
  upsert.mockImplementation((row: Record<string, unknown>) =>
    'target_id' in row ? sampleWriteQuery : { abortSignal: upsertResult }
  );
  maybeSingle.mockImplementation(() => readResult());
  rpc.mockImplementation((name: string) => ({
    abortSignal: name === 'coverage_slo_30m_rollout_status' ? readinessResult : summaryResult,
  }));
  history.mockImplementation(() => ({ abortSignal: historyResult }));
  const chain = {
    select: jest.fn(),
    eq: jest.fn(),
    in: jest.fn(),
    abortSignal: jest.fn(),
    maybeSingle,
    upsert,
  };
  chain.select.mockReturnValue(chain);
  chain.eq.mockReturnValue(chain);
  chain.abortSignal.mockReturnValue(chain);
  chain.in.mockReturnValue({ gte: () => ({ lt: history }) });
  from.mockImplementation(() => chain);
  jest
    .mocked(createServiceRoleClient)
    .mockReturnValue({ from, rpc } as unknown as ReturnType<typeof createServiceRoleClient>);
  upsertResult.mockResolvedValue({ error: null });
  readResult.mockResolvedValue({ error: null, data: null });
  sampleWriteResult.mockResolvedValue({ error: null, data: { target_id: 'sample', slot: 1 } });
  readinessResult.mockResolvedValue({ error: null, data: 1_794_301_200 });
  historyResult.mockResolvedValue({ error: null, data: [] });
  jest.mocked(readTursoCoverageCadenceStartSlot).mockResolvedValue(1_794_301_200);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});
afterAll(() => {
  if (originalCoverageSloMode === undefined) {
    delete process.env.TURSO_COVERAGE_SLO_MODE;
  } else {
    process.env.TURSO_COVERAGE_SLO_MODE = originalCoverageSloMode;
  }
});
it('fails closed on a 15-minute cadence before using the fixed 30-minute Supabase RPC', async () => {
  const error = 'COVERAGE_SUPABASE_RPC_REQUIRES_1800S_CADENCE';
  await expect(collectCoverageSlo({ cadenceSeconds: 900 })).rejects.toThrow(error);
  await expect(getCoverageSlo(24, { cadenceSeconds: 900 })).rejects.toThrow(error);
  await expect(
    getCoverageAlertChanges([], { targets: [] } as Awaited<ReturnType<typeof getCoverageSlo>>, {
      cadenceSeconds: 900,
    })
  ).rejects.toThrow(error);
  expect(createServiceRoleClient).not.toHaveBeenCalled();
  expect(assessCoverage).not.toHaveBeenCalled();
});
it('keeps the 15-minute cadence available through the Turso summary path', async () => {
  process.env.TURSO_COVERAGE_SLO_MODE = 'turso';
  const tursoDb = {
    execute: jest.fn(),
    batch: jest.fn(),
  } as unknown as ReturnType<typeof getTursoOpsClient>;
  jest.mocked(getTursoOpsClient).mockReturnValue(tursoDb);
  jest.mocked(readTursoCoverageSummary).mockResolvedValue([]);

  const result = await getCoverageSlo(24, { cadenceSeconds: 900 });

  expect(result.cadenceSeconds).toBe(900);
  expect(ensureTursoOpsSchema).toHaveBeenCalledWith(tursoDb);
  expect(readTursoCoverageSummary).toHaveBeenCalledWith(tursoDb, 24, expect.any(Date), 900);
  expect(createServiceRoleClient).not.toHaveBeenCalled();
});
it('keeps enabled 900-second Turso collection on the legacy namespace', async () => {
  jest.useFakeTimers({ now: new Date(1_794_301_200_000) });
  process.env.TURSO_COVERAGE_SLO_MODE = 'turso';
  jest.mocked(assessCoverage).mockRejectedValue(new Error('provider failure'));
  const execute = jest.fn(async (_statement: string | { sql: string }) => ({
    rows: [],
    rowsAffected: 1,
  }));
  const batch = jest.fn(async (_statements: { sql: string }[]) => [{ rowsAffected: 1 }]);
  const tursoDb = { execute, batch } as unknown as ReturnType<typeof getTursoOpsClient>;
  jest.mocked(getTursoOpsClient).mockReturnValue(tursoDb);

  const results = await collectCoverageSlo({
    cadenceSeconds: 900,
    scheduledFor: new Date(1_794_301_200_000).toISOString(),
  });
  expect(results.every((row) => row.status === 'UNAVAILABLE')).toBe(true);
  expect(readTursoCoverageCadenceStartSlot).toHaveBeenCalledWith(tursoDb, 900);
  const sql = execute.mock.calls.map(([statement]) =>
    typeof statement === 'string' ? statement : statement.sql
  );
  expect(sql.some((statement) => statement.includes('FROM coverage_slo_samples WHERE'))).toBe(true);
  expect(sql.some((statement) => statement.includes('coverage_slo_samples_30m'))).toBe(false);
  expect(batch.mock.calls[0][0][0].sql).toContain('INSERT INTO coverage_slo_samples (');
  jest.useRealTimers();
});
it('records Turso cleanup deletion counts without changing collection results', async () => {
  jest.useFakeTimers({ now: new Date(1_794_301_200_000) });
  process.env.TURSO_COVERAGE_SLO_MODE = 'turso';
  jest.mocked(assessCoverage).mockRejectedValue(new Error('provider failure'));
  const execute = jest.fn(async (_statement: string | { sql: string }) => ({
    rows: [],
    rowsAffected: 7,
  }));
  const tursoDb = {
    execute,
    batch: jest.fn(async () => [{ rowsAffected: 1 }]),
  } as unknown as ReturnType<typeof getTursoOpsClient>;
  jest.mocked(getTursoOpsClient).mockReturnValue(tursoDb);
  const info = jest.spyOn(console, 'info').mockImplementation(() => {});

  const results = await collectCoverageSlo({
    cadenceSeconds: 900,
    scheduledFor: new Date(1_794_301_200_000).toISOString(),
  });

  expect(results).toHaveLength(5);
  expect(info).toHaveBeenCalledWith('[coverage-slo] retention cleanup completed', {
    cadenceSeconds: 900,
    retentionDays: 90,
    deleted: 7,
  });
  jest.useRealTimers();
});
it('reports Turso cleanup failures and fails the scheduled collection without leaking details', async () => {
  jest.useFakeTimers({ now: new Date(1_794_301_200_000) });
  process.env.TURSO_COVERAGE_SLO_MODE = 'turso';
  jest.mocked(assessCoverage).mockRejectedValue(new Error('provider failure'));
  const execute = jest.fn(async (statement: string | { sql: string }) => {
    const sql = typeof statement === 'string' ? statement : statement.sql;
    if (sql.startsWith('DELETE FROM coverage_slo_samples')) {
      throw new Error('cleanup failed: secret-value-should-not-leak');
    }
    return { rows: [], rowsAffected: 1 };
  });
  const tursoDb = {
    execute,
    batch: jest.fn(async () => [{ rowsAffected: 1 }]),
  } as unknown as ReturnType<typeof getTursoOpsClient>;
  jest.mocked(getTursoOpsClient).mockReturnValue(tursoDb);
  const originalSentryDsn = process.env.NEXT_PUBLIC_SENTRY_DSN;
  delete process.env.NEXT_PUBLIC_SENTRY_DSN;
  const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
  const batch = jest.fn();
  tursoDb.batch = batch;

  await expect(
    collectCoverageSlo({
      cadenceSeconds: 900,
      scheduledFor: new Date(1_794_301_200_000).toISOString(),
    })
  ).rejects.toThrow('COVERAGE_SLO_RETENTION_CLEANUP_FAILED');

  expect(batch).not.toHaveBeenCalled();
  expect(errorLog).toHaveBeenCalledWith(
    expect.stringContaining('[coverage-slo-collector]'),
    'Turso retention cleanup failed',
    {
      error: expect.objectContaining({
        name: 'Error',
        message: 'COVERAGE_SLO_RETENTION_CLEANUP_FAILED',
      }),
      cadenceSeconds: 900,
      retentionDays: 90,
      failureCode: 'COVERAGE_SLO_RETENTION_CLEANUP_FAILED',
      errorName: 'Error',
    }
  );
  expect(JSON.stringify(errorLog.mock.calls)).not.toContain('secret-value-should-not-leak');
  if (originalSentryDsn === undefined) delete process.env.NEXT_PUBLIC_SENTRY_DSN;
  else process.env.NEXT_PUBLIC_SENTRY_DSN = originalSentryDsn;
  jest.useRealTimers();
});
it('routes 30-minute Supabase samples and summaries through the isolated namespace', async () => {
  jest.useFakeTimers({ now: new Date(1_794_301_200_000) });
  jest.mocked(assessCoverage).mockRejectedValue(new Error('provider failure'));
  const results = await collectCoverageSlo({
    cadenceSeconds: 1800,
    scheduledFor: new Date(1_794_301_200_000).toISOString(),
  });
  expect(results.every((row) => row.status === 'UNAVAILABLE')).toBe(true);
  expect(from.mock.calls.map(([table]) => table)).toContain('coverage_slo_samples_30m');
  expect(from.mock.calls.map(([table]) => table)).not.toContain('coverage_slo_samples');
  expect(rpc.mock.calls[0][0]).toBe('coverage_slo_30m_rollout_status');

  summaryResult.mockResolvedValue({ error: null, data: [] });
  await getCoverageSlo();
  expect(rpc.mock.calls.at(-1)).toEqual([
    'coverage_slo_summary_30m',
    { window_hours: 24, cadence_seconds: 1800 },
  ]);
  jest.useRealTimers();
});
it('rejects scheduled_for when it would target a different immutable sample slot', async () => {
  const now = 1_794_301_200_000 + 1_799_000;
  jest.useFakeTimers({ now: new Date(now) });
  jest.mocked(assessCoverage).mockRejectedValue(new Error('provider failure'));
  const scheduledFor = new Date(now + 2_000).toISOString();

  await expect(collectCoverageSlo({ cadenceSeconds: 1800, scheduledFor })).rejects.toThrow(
    'COVERAGE_SAMPLE_SLOT_ELAPSED'
  );

  expect(upsert.mock.calls.filter(([row]) => 'target_id' in row)).toHaveLength(0);
  jest.useRealTimers();
});
it('fails closed before target enrollment or probing when the 30-minute rollout gate is absent', async () => {
  readinessResult.mockResolvedValue({ error: null, data: null });
  await expect(collectCoverageSlo()).rejects.toThrow('COVERAGE_SLO_30M_SCHEMA_UNAVAILABLE');
  expect(upsert).not.toHaveBeenCalled();
  expect(assessCoverage).not.toHaveBeenCalled();

  readinessResult.mockResolvedValue({ error: { message: 'RPC missing' }, data: null });
  await expect(getCoverageSlo()).rejects.toThrow('COVERAGE_SLO_30M_SCHEMA_UNAVAILABLE');

  readinessResult.mockResolvedValue({ error: null, data: 1_794_303_000 });
  await expect(
    collectCoverageSlo({ scheduledFor: new Date(1_794_301_200_000).toISOString() })
  ).rejects.toThrow('COVERAGE_SLOT_BEFORE_ROLLOUT');
  expect(upsert).not.toHaveBeenCalled();
  expect(assessCoverage).not.toHaveBeenCalled();
});
it('fails closed before Turso retention, enrollment, or probing when cadence gates are absent', async () => {
  process.env.TURSO_COVERAGE_SLO_MODE = 'turso';
  for (const [cadenceSeconds, error] of [
    [900, 'COVERAGE_SLO_900_SCHEMA_UNAVAILABLE'],
    [1800, 'COVERAGE_SLO_30M_SCHEMA_UNAVAILABLE'],
  ] as const) {
    const execute = jest.fn();
    const tursoDb = {
      execute,
      batch: jest.fn(),
    } as unknown as ReturnType<typeof getTursoOpsClient>;
    jest.mocked(getTursoOpsClient).mockReturnValue(tursoDb);
    jest.mocked(readTursoCoverageCadenceStartSlot).mockRejectedValue(new Error(error));
    await expect(collectCoverageSlo({ cadenceSeconds })).rejects.toThrow(error);
    expect(execute).not.toHaveBeenCalled();
    expect(assessCoverage).not.toHaveBeenCalled();
  }

  const execute = jest.fn();
  const tursoDb = {
    execute,
    batch: jest.fn(),
  } as unknown as ReturnType<typeof getTursoOpsClient>;
  jest.mocked(getTursoOpsClient).mockReturnValue(tursoDb);
  jest.mocked(readTursoCoverageCadenceStartSlot).mockResolvedValue(1_794_303_000);
  await expect(
    collectCoverageSlo({
      cadenceSeconds: 900,
      scheduledFor: new Date(1_794_301_200_000).toISOString(),
    })
  ).rejects.toThrow('COVERAGE_SLOT_BEFORE_ROLLOUT');
  expect(execute).not.toHaveBeenCalled();
  expect(assessCoverage).not.toHaveBeenCalled();
});
it('returns ALREADY_RECORDED when a concurrent first-attempt insert wins the slot', async () => {
  jest.useFakeTimers({ now: new Date(1_794_301_200_000) });
  jest.mocked(assessCoverage).mockRejectedValue(new Error('provider failure'));
  sampleWriteResult.mockResolvedValue({ error: null, data: null });
  const results = await collectCoverageSlo({
    cadenceSeconds: 1800,
    scheduledFor: new Date(1_794_301_200_000).toISOString(),
  });
  expect(results.every((row) => row.status === 'ALREADY_RECORDED')).toBe(true);
  expect(assessCoverage).toHaveBeenCalledTimes(5);
  jest.useRealTimers();
});
it('awaits durable failure recording for every target instead of dropping failed probes', async () => {
  jest.mocked(assessCoverage).mockRejectedValue(new Error('provider failure'));
  const results = await collectCoverageSlo();
  expect(results).toHaveLength(5);
  expect(results.every((r) => r.status === 'UNAVAILABLE')).toBe(true);
  expect(upsertResult.mock.calls[0][0]).toBeInstanceOf(AbortSignal);
  const samples = upsert.mock.calls.filter(([row]) => row.target_id);
  expect(samples).toHaveLength(5);
  expect(samples[0][0]).toMatchObject({ status: 'UNAVAILABLE', signed_ready: false, proof: null });
  expect(samples[0][1]).toEqual({ onConflict: 'target_id,slot', ignoreDuplicates: true });
});
it('does not re-probe an already recorded first-attempt slot', async () => {
  readResult.mockResolvedValue({ error: null, data: { slot: 123 } });
  expect((await collectCoverageSlo()).every((r) => r.status === 'ALREADY_RECORDED')).toBe(true);
  expect(assessCoverage).not.toHaveBeenCalled();
});
it('fails the run if enrollment/persistence is unavailable', async () => {
  upsertResult.mockResolvedValue({ error: { message: 'db error' } });
  await expect(collectCoverageSlo()).rejects.toThrow('ENROLLMENT_FAILED');
});
it('does not turn storage outages into empty healthy statistics', async () => {
  summaryResult.mockResolvedValue({ data: null, error: { message: 'db error' } });
  await expect(getCoverageSlo()).rejects.toThrow('STORAGE_UNAVAILABLE');
});
it('keeps old policy evidence without counting its stopped targets as current gaps', async () => {
  const counts = {
    expected: 1,
    observed: 1,
    data_ready: 1,
    signed_ready: 1,
    unavailable: 0,
    missing: 0,
    objective_bps: 9900,
  };
  summaryResult.mockResolvedValue({
    error: null,
    data: [
      { ...counts, id: 'old', policy_id: `0x${'22'.repeat(32)}` },
      { ...counts, id: 'current', policy_id: `0x${'11'.repeat(32)}` },
    ],
  });
  expect((await getCoverageSlo()).targets.map((target) => target.id)).toEqual(['current']);
});
it('opens one incident after two bad slots and records recovery after two good slots', async () => {
  const id = `ETH:8453:0x${'11'.repeat(32)}`;
  const slot = 9000;
  const sample = [{ asset: 'ETH', chainId: 8453, slot, status: 'INSUFFICIENT_COVERAGE' }];
  const summary = (status: string, signedReady: boolean) =>
    ({
      targets: [
        {
          id,
          latest: { slot, status, signedReady, reasons: ['INSUFFICIENT_COVERAGE'] },
        },
      ],
    }) as Awaited<ReturnType<typeof getCoverageSlo>>;

  const record = (recordSlot: number, status: string) => ({
    target_id: id,
    slot: recordSlot,
    status,
    signed_ready: status === 'PASS',
  });
  historyResult.mockResolvedValue({ error: null, data: [record(slot - 1800, 'PASS')] });
  expect(
    (await getCoverageAlertChanges(sample, summary('INSUFFICIENT_COVERAGE', false))).newFailures
  ).toEqual([]);
  expect(from.mock.calls.at(-1)?.[0]).toBe('coverage_slo_samples_30m');

  historyResult.mockResolvedValue({
    error: null,
    data: [record(slot - 1800, 'INSUFFICIENT_COVERAGE'), record(slot - 3600, 'PASS')],
  });
  expect(
    (await getCoverageAlertChanges(sample, summary('INSUFFICIENT_COVERAGE', false))).newFailures
  ).toHaveLength(1);
  historyResult.mockResolvedValue({
    error: null,
    data: [
      record(slot - 1800, 'INSUFFICIENT_COVERAGE'),
      record(slot - 3600, 'INSUFFICIENT_COVERAGE'),
    ],
  });
  expect(
    (await getCoverageAlertChanges(sample, summary('INSUFFICIENT_COVERAGE', false))).newFailures
  ).toEqual([]);
  historyResult.mockResolvedValue({
    error: null,
    data: [
      record(slot - 1800, 'INSUFFICIENT_COVERAGE'),
      record(slot - 3600, 'PASS'),
      record(slot - 5400, 'INSUFFICIENT_COVERAGE'),
    ],
  });
  expect(
    (await getCoverageAlertChanges(sample, summary('INSUFFICIENT_COVERAGE', false))).newFailures
  ).toEqual([]);
  expect(
    (await getCoverageAlertChanges([{ ...sample[0], status: 'PASS' }], summary('PASS', true)))
      .recoveries
  ).toEqual([]);
  historyResult.mockResolvedValue({
    error: null,
    data: [
      record(slot - 1800, 'PASS'),
      record(slot - 3600, 'INSUFFICIENT_COVERAGE'),
      record(slot - 5400, 'INSUFFICIENT_COVERAGE'),
    ],
  });
  expect(
    (await getCoverageAlertChanges([{ ...sample[0], status: 'PASS' }], summary('PASS', true)))
      .recoveries
  ).toEqual([{ asset: 'ETH', chainId: 8453 }]);
  expect(
    await getCoverageAlertChanges(
      [{ ...sample[0], status: 'ALREADY_RECORDED' }],
      summary('INSUFFICIENT_COVERAGE', false)
    )
  ).toEqual({ newFailures: [], recoveries: [] });
});
it('fails closed when prior incident history is unavailable', async () => {
  historyResult.mockResolvedValue({ error: { message: 'offline' }, data: null });
  const sample = [{ asset: 'ETH', chainId: 8453, slot: 9000, status: 'PASS' }];
  await expect(
    getCoverageAlertChanges(sample, { targets: [] } as Awaited<ReturnType<typeof getCoverageSlo>>)
  ).rejects.toThrow('COVERAGE_ALERT_HISTORY_UNAVAILABLE');
});
