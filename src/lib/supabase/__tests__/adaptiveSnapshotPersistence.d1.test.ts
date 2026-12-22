/** @jest-environment node */
import {
  HOURLY_SNAPSHOTS_MAX_BATCH,
  resolveHourlySnapshotsD1Database,
  upsertHourlySnapshotsToD1,
} from '@/lib/d1/hourlySnapshotsRepository';
import { createServiceRoleClient } from '@/lib/supabase/server';
import { getTursoOpsClient } from '@/lib/turso/ops/client';
import { readTursoPriceProjectionMode } from '@/lib/turso/ops/hourlyPriceProjectionRepository';
import {
  getTursoPriceClient,
  readTursoPriceConfig,
  readTursoPriceReadCutoverMs,
  readTursoPriceWriteMode,
} from '@/lib/turso/price/client';
import { ensureTursoPriceSchema } from '@/lib/turso/price/schema';
import {
  acknowledgeTursoPriceSlot,
  listPendingTursoPriceSlots,
  recordTursoPriceProjectionFailure,
} from '@/lib/turso/price/slotRepository';

import { reconcilePendingTursoPriceSlots } from '../adaptiveSnapshotPersistence';

jest.mock('@/lib/d1/hourlySnapshotsRepository', () => ({
  HOURLY_SNAPSHOTS_MAX_BATCH: 500,
  resolveHourlySnapshotsD1Database: jest.fn(),
  upsertHourlySnapshotsToD1: jest.fn(),
}));
jest.mock('@/lib/turso/ops/hourlyPriceProjectionRepository', () => ({
  readTursoPriceProjectionMode: jest.fn(),
  writeProjectedTursoPriceSlot: jest.fn(),
}));
jest.mock('@/lib/turso/ops/client', () => ({ getTursoOpsClient: jest.fn() }));
jest.mock('@/lib/turso/ops/schema', () => ({ ensureTursoOpsSchema: jest.fn() }));
jest.mock('@/lib/turso/price/client', () => ({
  getTursoPriceClient: jest.fn(),
  readTursoPriceConfig: jest.fn(),
  readTursoPriceReadCutoverMs: jest.fn(),
  readTursoPriceWriteMode: jest.fn(),
}));
jest.mock('@/lib/turso/price/schema', () => ({ ensureTursoPriceSchema: jest.fn() }));
jest.mock('@/lib/turso/price/slotRepository', () => ({
  acknowledgeTursoPriceSlot: jest.fn(),
  listPendingTursoPriceSlots: jest.fn(),
  recordTursoPriceProjectionFailure: jest.fn(),
}));
jest.mock('@/lib/supabase/server', () => ({ createServiceRoleClient: jest.fn() }));
jest.mock('@/lib/utils/logger', () => ({
  createLogger: jest.fn(() => ({ info: jest.fn(), warn: jest.fn() })),
}));

const pendingSlot = {
  slotMs: Date.parse('2026-12-22T08:00:00.000Z'),
  inputHash: 'a'.repeat(64),
  rawDigest: 'b'.repeat(64),
  inputs: [
    {
      provider: 'pyth',
      symbol: 'SOL',
      chainId: 1,
      price: 150,
      consensusPrice: 150,
      deviationPct: 0,
      latencyMs: 12,
      dataAgeSeconds: 1,
      confidence: 0.95,
      isSuccess: true,
      errorMessage: null,
      snapshotHourMs: Date.parse('2026-12-22T08:00:00.000Z'),
      sourceMetadata: null,
    },
  ],
};

describe('D1 hourly projection target', () => {
  const fakeDb = { prepare: jest.fn() };

  beforeEach(() => {
    jest.mocked(readTursoPriceWriteMode).mockReturnValue('primary');
    jest.mocked(readTursoPriceReadCutoverMs).mockReturnValue(0);
    jest.mocked(readTursoPriceConfig).mockReturnValue({ partitionKey: 'bootstrap' });
    jest.mocked(readTursoPriceProjectionMode).mockReturnValue('d1');
    jest.mocked(getTursoPriceClient).mockReturnValue({ execute: jest.fn() } as never);
    jest.mocked(ensureTursoPriceSchema).mockResolvedValue(undefined);
    jest.mocked(listPendingTursoPriceSlots).mockResolvedValue([pendingSlot]);
    jest.mocked(acknowledgeTursoPriceSlot).mockResolvedValue(undefined);
    jest.mocked(recordTursoPriceProjectionFailure).mockResolvedValue({
      attempts: 1,
      quarantined: false,
      retryAfterMs: 0,
    });
    jest.mocked(resolveHourlySnapshotsD1Database).mockResolvedValue(fakeDb as never);
    jest.mocked(upsertHourlySnapshotsToD1).mockResolvedValue(1);
  });

  it('writes projected hourly rows to D1 and acknowledges the slot without Supabase or Turso ops', async () => {
    const summary = await reconcilePendingTursoPriceSlots(4);

    expect(summary).toEqual({ selected: 1, projected: 1, retrying: 0, quarantined: 0 });
    expect(resolveHourlySnapshotsD1Database).toHaveBeenCalledTimes(1);
    expect(upsertHourlySnapshotsToD1).toHaveBeenCalledTimes(1);
    const [db, rows] = jest.mocked(upsertHourlySnapshotsToD1).mock.calls[0];
    expect(db).toBe(fakeDb);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      provider: 'pyth',
      symbol: 'SOL',
      chain_id: 1,
      price: 150,
      snapshot_hour: '2026-12-22T08:00:00.000Z',
    });
    expect(acknowledgeTursoPriceSlot).toHaveBeenCalledWith(
      expect.anything(),
      pendingSlot.slotMs,
      pendingSlot.inputHash
    );
    expect(createServiceRoleClient).not.toHaveBeenCalled();
    expect(getTursoOpsClient).not.toHaveBeenCalled();
  });

  it('chunks rows beyond the D1 batch limit', async () => {
    const manyInputs = Array.from({ length: HOURLY_SNAPSHOTS_MAX_BATCH + 2 }, (_, index) => ({
      ...pendingSlot.inputs[0],
      symbol: `S${index}`,
    }));
    jest
      .mocked(listPendingTursoPriceSlots)
      .mockResolvedValue([{ ...pendingSlot, inputs: manyInputs }]);
    jest.mocked(upsertHourlySnapshotsToD1).mockImplementation(async (_db, rows) => rows.length);

    const summary = await reconcilePendingTursoPriceSlots(4);

    expect(summary.projected).toBe(1);
    expect(upsertHourlySnapshotsToD1).toHaveBeenCalledTimes(2);
    expect(jest.mocked(upsertHourlySnapshotsToD1).mock.calls[0][1]).toHaveLength(
      HOURLY_SNAPSHOTS_MAX_BATCH
    );
    expect(jest.mocked(upsertHourlySnapshotsToD1).mock.calls[1][1]).toHaveLength(2);
  });
});
