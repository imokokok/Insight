import {
  enrollCoverageTarget,
  hasCoverageSample,
  insertCoverageSample,
  readCoverageHistory,
  readCoverageRollout,
  readCoverageSummaries,
  resolveCoverageSloBinding,
  trimCoverageSamples,
} from '@/lib/d1/coverageSloRepository';

import { collectCoverageSlo, getCoverageAlertChanges, getCoverageSlo } from '../collector';
import { assessCoverage } from '../service';

jest.mock('@/lib/d1/coverageSloRepository', () => ({
  enrollCoverageTarget: jest.fn(),
  hasCoverageSample: jest.fn(),
  insertCoverageSample: jest.fn(),
  readCoverageHistory: jest.fn(),
  readCoverageRollout: jest.fn(),
  readCoverageSummaries: jest.fn(),
  resolveCoverageSloBinding: jest.fn(),
  trimCoverageSamples: jest.fn(),
}));
jest.mock('../service', () => ({
  assessCoverage: jest.fn(),
  COVERAGE_POLICY_ID: `0x${'11'.repeat(32)}`,
}));

const db = {};
const mocked = {
  resolve: jest.mocked(resolveCoverageSloBinding),
  rollout: jest.mocked(readCoverageRollout),
  trim: jest.mocked(trimCoverageSamples),
  enroll: jest.mocked(enrollCoverageTarget),
  existing: jest.mocked(hasCoverageSample),
  insert: jest.mocked(insertCoverageSample),
  summaries: jest.mocked(readCoverageSummaries),
  history: jest.mocked(readCoverageHistory),
  assess: jest.mocked(assessCoverage),
};

const START_SLOT = 1_794_301_200;
const SLOT_MS = START_SLOT * 1000;

function passProof(overrides: Partial<Awaited<ReturnType<typeof assessCoverage>>> = {}) {
  return {
    report: {
      evaluation: {
        status: 'PASS',
        reasons: [],
        providers: [{ provider: 'chainlink', reasons: [] }],
      },
      validUntil: Math.floor(SLOT_MS / 1000) + 3600,
    },
    signature: '0xsig',
    ...overrides,
  } as unknown as Awaited<ReturnType<typeof assessCoverage>>;
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers({ now: new Date(SLOT_MS + 1_000) });
  mocked.resolve.mockResolvedValue(db as never);
  mocked.rollout.mockResolvedValue(START_SLOT);
  mocked.trim.mockResolvedValue(0);
  mocked.enroll.mockResolvedValue(undefined);
  mocked.existing.mockResolvedValue(false);
  mocked.insert.mockResolvedValue(true);
  mocked.assess.mockResolvedValue(passProof());
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it('fails closed before retention, enrollment, or probing when the D1 rollout gate is absent', async () => {
  mocked.rollout.mockRejectedValue(new Error('COVERAGE_D1_ROLLOUT_UNAVAILABLE'));

  await expect(
    collectCoverageSlo({ scheduledFor: new Date(SLOT_MS).toISOString() })
  ).rejects.toThrow('COVERAGE_D1_ROLLOUT_UNAVAILABLE');
  expect(mocked.trim).not.toHaveBeenCalled();
  expect(mocked.enroll).not.toHaveBeenCalled();
  expect(mocked.assess).not.toHaveBeenCalled();
});

it('collects all five coverage targets including HYPE on chain 999 into D1', async () => {
  const results = await collectCoverageSlo({ scheduledFor: new Date(SLOT_MS).toISOString() });

  expect(results).toEqual([
    { asset: 'ETH', chainId: 1, slot: START_SLOT, status: 'PASS' },
    { asset: 'USDC', chainId: 1, slot: START_SLOT, status: 'PASS' },
    { asset: 'ETH', chainId: 8453, slot: START_SLOT, status: 'PASS' },
    { asset: 'USDC', chainId: 8453, slot: START_SLOT, status: 'PASS' },
    { asset: 'HYPE', chainId: 999, slot: START_SLOT, status: 'PASS' },
  ]);
  expect(mocked.enroll).toHaveBeenCalledTimes(5);
  expect(mocked.insert).toHaveBeenCalledTimes(5);
  expect(mocked.insert).toHaveBeenCalledWith(
    db,
    expect.objectContaining({
      targetId: `HYPE:999:0x${'11'.repeat(32)}`,
      slot: START_SLOT,
      status: 'PASS',
      signedReady: true,
    }),
    1800,
    expect.any(AbortSignal)
  );
});

it('logs exact D1 retention deletion counts without changing collection results', async () => {
  mocked.trim.mockResolvedValue(7);
  const info = jest.spyOn(console, 'info').mockImplementation(() => {});

  await collectCoverageSlo({ scheduledFor: new Date(SLOT_MS).toISOString() });

  expect(info).toHaveBeenCalledWith('[coverage-slo] retention cleanup completed', {
    cadenceSeconds: 1800,
    retentionDays: 90,
    deleted: 7,
  });
});

it('fails the scheduled collection without leaking details when D1 cleanup fails', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  mocked.trim.mockRejectedValue(new Error('secret d1 detail'));

  await expect(
    collectCoverageSlo({ scheduledFor: new Date(SLOT_MS).toISOString() })
  ).rejects.toThrow('COVERAGE_SLO_RETENTION_CLEANUP_FAILED');
  expect(mocked.enroll).not.toHaveBeenCalled();
  expect(warn.mock.calls.flat().join(' ')).not.toContain('secret d1 detail');
});

it('records UNAVAILABLE when assessment fails and still writes the sample', async () => {
  mocked.assess.mockRejectedValue(new Error('provider failure'));

  const results = await collectCoverageSlo({ scheduledFor: new Date(SLOT_MS).toISOString() });

  expect(results.every((row) => row.status === 'UNAVAILABLE')).toBe(true);
  expect(mocked.insert).toHaveBeenCalledWith(
    db,
    expect.objectContaining({ status: 'UNAVAILABLE', signedReady: false }),
    1800,
    expect.any(AbortSignal)
  );
});

it('does not re-probe an already recorded slot and reports ALREADY_RECORDED', async () => {
  mocked.existing.mockResolvedValue(true);

  const results = await collectCoverageSlo({ scheduledFor: new Date(SLOT_MS).toISOString() });

  expect(results.every((row) => row.status === 'ALREADY_RECORDED')).toBe(true);
  expect(mocked.assess).not.toHaveBeenCalled();
  expect(mocked.insert).not.toHaveBeenCalled();
});

it('returns ALREADY_RECORDED when a concurrent first-attempt insert wins the slot', async () => {
  mocked.insert.mockResolvedValue(false);

  const results = await collectCoverageSlo({ scheduledFor: new Date(SLOT_MS).toISOString() });

  expect(results.every((row) => row.status === 'ALREADY_RECORDED')).toBe(true);
});

it('refuses to persist a probe that finished after its immutable slot elapsed', async () => {
  mocked.assess.mockImplementation(async () => {
    jest.setSystemTime(SLOT_MS + 1800 * 1000);
    return passProof();
  });

  await expect(
    collectCoverageSlo({ scheduledFor: new Date(SLOT_MS).toISOString() })
  ).rejects.toThrow('COVERAGE_SAMPLE_SLOT_ELAPSED');
  expect(mocked.insert).not.toHaveBeenCalled();
});

it('builds D1 summaries for the active targets and clamps the rollout window', async () => {
  mocked.summaries.mockResolvedValue([
    {
      id: `ETH:1:0x${'11'.repeat(32)}`,
      asset: 'ETH',
      chain_id: 1,
      policy_id: `0x${'11'.repeat(32)}`,
      objective_bps: 9900,
      expected: 48,
      observed: 48,
      data_ready: 48,
      signed_ready: 48,
      unavailable: 0,
      missing: 0,
      latest: { slot: START_SLOT, status: 'PASS', signedReady: true, reasons: [] },
    },
  ] as never);

  const summary = await getCoverageSlo(24);

  expect(summary.windowHours).toBe(24);
  expect(summary.cadenceSeconds).toBe(1800);
  expect(summary.targets).toHaveLength(1);
  expect(summary.targets[0]).toMatchObject({ asset: 'ETH', status: 'HEALTHY' });
  expect(mocked.summaries).toHaveBeenCalledWith(
    db,
    expect.arrayContaining([expect.objectContaining({ asset: 'HYPE', chainId: 999 })]),
    1800,
    START_SLOT,
    24,
    expect.any(Number),
    undefined
  );
});

it('opens one incident after two bad slots and records recovery after two good slots', async () => {
  const targetId = `ETH:1:0x${'11'.repeat(32)}`;
  const summary = {
    targets: [
      {
        id: targetId,
        asset: 'ETH',
        chainId: 1,
        latest: {
          slot: START_SLOT,
          status: 'UNAVAILABLE',
          signedReady: false,
          reasons: ['PROBE_UNAVAILABLE'],
        },
      },
    ],
  } as unknown as Awaited<ReturnType<typeof getCoverageSlo>>;

  mocked.history.mockResolvedValue([
    {
      target_id: targetId,
      slot: START_SLOT - 1800,
      status: 'UNAVAILABLE',
      signed_ready: 0,
    },
    {
      target_id: targetId,
      slot: START_SLOT - 3600,
      status: 'PASS',
      signed_ready: 1,
    },
  ] as never);

  const failures = await getCoverageAlertChanges(
    [{ asset: 'ETH', chainId: 1, slot: START_SLOT, status: 'UNAVAILABLE' }],
    summary
  );
  expect(failures.newFailures).toEqual([
    {
      asset: 'ETH',
      chainId: 1,
      status: 'UNAVAILABLE',
      reasons: ['PROBE_UNAVAILABLE'],
    },
  ]);

  const recoveredSummary = {
    targets: [
      {
        id: targetId,
        asset: 'ETH',
        chainId: 1,
        latest: { slot: START_SLOT, status: 'PASS', signedReady: true, reasons: [] },
      },
    ],
  } as unknown as Awaited<ReturnType<typeof getCoverageSlo>>;
  mocked.history.mockResolvedValue([
    {
      target_id: targetId,
      slot: START_SLOT - 1800,
      status: 'PASS',
      signed_ready: 1,
    },
    {
      target_id: targetId,
      slot: START_SLOT - 3600,
      status: 'UNAVAILABLE',
      signed_ready: 0,
    },
  ] as never);

  const recovered = await getCoverageAlertChanges(
    [{ asset: 'ETH', chainId: 1, slot: START_SLOT, status: 'PASS' }],
    recoveredSummary
  );
  expect(recovered.recoveries).toEqual([{ asset: 'ETH', chainId: 1 }]);
});

it('fails closed when prior incident history is unavailable', async () => {
  mocked.history.mockRejectedValue(new Error('d1 unavailable'));

  await expect(
    getCoverageAlertChanges([{ asset: 'ETH', chainId: 1, slot: START_SLOT, status: 'PASS' }], {
      targets: [
        {
          id: `ETH:1:0x${'11'.repeat(32)}`,
          asset: 'ETH',
          chainId: 1,
          latest: { slot: START_SLOT, status: 'PASS', signedReady: true, reasons: [] },
        },
      ],
    } as unknown as Awaited<ReturnType<typeof getCoverageSlo>>)
  ).rejects.toThrow('d1 unavailable');
});

it('returns no alerts when every sample of the slot was already recorded', async () => {
  const result = await getCoverageAlertChanges(
    [{ asset: 'ETH', chainId: 1, slot: START_SLOT, status: 'ALREADY_RECORDED' }],
    { targets: [] } as unknown as Awaited<ReturnType<typeof getCoverageSlo>>
  );
  expect(result).toEqual({ newFailures: [], recoveries: [] });
  expect(mocked.history).not.toHaveBeenCalled();
});
