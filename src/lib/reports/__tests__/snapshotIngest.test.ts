import { commitSnapshotDataSlot } from '@/lib/supabase/adaptiveSnapshotPersistence';
import { getTursoPriceClient, readTursoPriceWriteMode } from '@/lib/turso/price/client';
import {
  acquireTursoPriceIngestLease,
  completeTursoPriceIngestLease,
  failTursoPriceIngestLease,
} from '@/lib/turso/price/controlPlaneRepository';
import { ensureTursoPriceSchema } from '@/lib/turso/price/schema';

import {
  applyFeedHealthLifecycle,
  collectSnapshot,
  persistSelectedPriceRecords,
  resolveRequiredSnapshotSlot,
} from '../snapshotCollector';
import { runSnapshotIngest } from '../snapshotIngest';

jest.mock('../snapshotCollector', () => ({
  applyFeedHealthLifecycle: jest.fn(),
  collectSnapshot: jest.fn(),
  persistSelectedPriceRecords: jest.fn(),
  resolveRequiredSnapshotSlot: jest.fn(),
  SnapshotCollectionError: class SnapshotCollectionError extends Error {
    stage = 'invalid_slot';
  },
}));
jest.mock('@/lib/supabase/adaptiveSnapshotPersistence', () => ({
  commitSnapshotDataSlot: jest.fn(),
}));
jest.mock('@/lib/turso/price/client', () => ({
  getTursoPriceClient: jest.fn(),
  readTursoPriceWriteMode: jest.fn(),
}));
jest.mock('@/lib/turso/price/controlPlaneRepository', () => ({
  acquireTursoPriceIngestLease: jest.fn(),
  completeTursoPriceIngestLease: jest.fn(),
  failTursoPriceIngestLease: jest.fn(),
}));
jest.mock('@/lib/turso/price/schema', () => ({
  ensureTursoPriceSchema: jest.fn(),
}));

const mockedApplyFeedHealthLifecycle = applyFeedHealthLifecycle as jest.MockedFunction<
  typeof applyFeedHealthLifecycle
>;
const mockedCollectSnapshot = collectSnapshot as jest.MockedFunction<typeof collectSnapshot>;
const mockedPersistSelectedPriceRecords = persistSelectedPriceRecords as jest.MockedFunction<
  typeof persistSelectedPriceRecords
>;
const mockedResolveRequiredSnapshotSlot = resolveRequiredSnapshotSlot as jest.MockedFunction<
  typeof resolveRequiredSnapshotSlot
>;
const mockedCommitSnapshotDataSlot = commitSnapshotDataSlot as jest.MockedFunction<
  typeof commitSnapshotDataSlot
>;
const mockedGetTursoPriceClient = getTursoPriceClient as jest.MockedFunction<
  typeof getTursoPriceClient
>;
const mockedReadTursoPriceWriteMode = readTursoPriceWriteMode as jest.MockedFunction<
  typeof readTursoPriceWriteMode
>;
const mockedAcquireLease = acquireTursoPriceIngestLease as jest.MockedFunction<
  typeof acquireTursoPriceIngestLease
>;
const mockedCompleteLease = completeTursoPriceIngestLease as jest.MockedFunction<
  typeof completeTursoPriceIngestLease
>;
const mockedFailLease = failTursoPriceIngestLease as jest.MockedFunction<
  typeof failTursoPriceIngestLease
>;
const mockedEnsureTursoPriceSchema = ensureTursoPriceSchema as jest.MockedFunction<
  typeof ensureTursoPriceSchema
>;

const snapshotTs = new Date('2026-12-06T02:30:00.000Z');
const mockedTursoClient = {
  execute: jest.fn().mockResolvedValue({ rows: [{ slot_ms: snapshotTs.getTime() }] }),
};
const capturedSnapshot = {
  inputs: [{ provider: 'redstone', symbol: 'BTC', price: 100 }],
  snapshotTs,
  results: [{ symbol: 'BTC' }],
  priceRecords: [{ provider: 'redstone', symbol: 'BTC', price: 100 }],
  healthUpdates: [{ provider: 'redstone', symbol: 'BTC', chainId: 0, isSuccess: true }],
};

beforeEach(() => {
  jest.clearAllMocks();
  mockedTursoClient.execute.mockResolvedValue({ rows: [{ slot_ms: snapshotTs.getTime() }] });
  mockedResolveRequiredSnapshotSlot.mockReturnValue(snapshotTs);
  mockedReadTursoPriceWriteMode.mockReturnValue('primary');
  mockedGetTursoPriceClient.mockReturnValue(
    mockedTursoClient as unknown as ReturnType<typeof getTursoPriceClient>
  );
  mockedEnsureTursoPriceSchema.mockResolvedValue(undefined);
  mockedAcquireLease.mockResolvedValue({
    state: 'acquired',
    slotMs: snapshotTs.getTime(),
    leaseId: 'lease-id',
    leaseExpiresAtMs: snapshotTs.getTime() + 60_000,
  });
  mockedCompleteLease.mockResolvedValue(undefined);
  mockedFailLease.mockResolvedValue(undefined);
  mockedCollectSnapshot.mockResolvedValue(capturedSnapshot as never);
  mockedCommitSnapshotDataSlot.mockResolvedValue({
    hourlyWritten: 0,
    projection: 'queued',
    persistence: {
      received: 1,
      candidates: 1,
      persisted: 1,
      fullResolution: 1,
      initial: 1,
      stateTransition: 0,
      errorChange: 0,
      hourlyBaseline: 0,
      priceChange: 0,
      deviationChange: 0,
      dataAgeChange: 0,
      confidenceChange: 0,
      stableSkipped: 0,
    },
  });
  mockedApplyFeedHealthLifecycle.mockResolvedValue({ updatedHealth: 1, deactivated: 0 });
  mockedPersistSelectedPriceRecords.mockResolvedValue(1);
});

it('captures a Turso slot without calling Supabase-backed side effects', async () => {
  const result = await runSnapshotIngest(snapshotTs.toISOString(), 'manual', {
    tursoOnlyManualValidation: true,
  });

  expect(mockedAcquireLease).toHaveBeenCalledWith(
    expect.anything(),
    snapshotTs.getTime(),
    'manual',
    expect.any(Number)
  );
  expect(mockedCollectSnapshot).toHaveBeenCalled();
  expect(mockedCommitSnapshotDataSlot).toHaveBeenCalledWith(capturedSnapshot.inputs, snapshotTs);
  expect(mockedTursoClient.execute).toHaveBeenCalledWith({
    sql: 'SELECT slot_ms FROM snapshot_slots WHERE slot_ms=? LIMIT 1',
    args: [snapshotTs.getTime()],
  });
  expect(mockedCompleteLease).toHaveBeenCalledWith(
    expect.anything(),
    snapshotTs.getTime(),
    'lease-id'
  );
  expect(mockedPersistSelectedPriceRecords).not.toHaveBeenCalled();
  expect(mockedApplyFeedHealthLifecycle).not.toHaveBeenCalled();
  expect(result).toMatchObject({
    outcome: 'captured',
    projection: 'queued',
    inputCount: 1,
    slotMs: snapshotTs.getTime(),
  });
});

it('rejects Turso-only validation for non-manual trigger sources', async () => {
  await expect(
    runSnapshotIngest(snapshotTs.toISOString(), 'github_actions', {
      tursoOnlyManualValidation: true,
    })
  ).rejects.toThrow('restricted to manual runs');

  expect(mockedAcquireLease).not.toHaveBeenCalled();
  expect(mockedCollectSnapshot).not.toHaveBeenCalled();
});

it('rejects Turso-only validation unless Turso is the primary writer', async () => {
  mockedReadTursoPriceWriteMode.mockReturnValue('legacy');

  await expect(
    runSnapshotIngest(snapshotTs.toISOString(), 'manual', {
      tursoOnlyManualValidation: true,
    })
  ).rejects.toThrow('requires TURSO_PRICE_WRITE_MODE=primary');

  expect(mockedGetTursoPriceClient).not.toHaveBeenCalled();
  expect(mockedAcquireLease).not.toHaveBeenCalled();
  expect(mockedCollectSnapshot).not.toHaveBeenCalled();
});
