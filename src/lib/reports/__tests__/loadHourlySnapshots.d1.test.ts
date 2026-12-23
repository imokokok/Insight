import {
  readHourlySnapshotsFromD1,
  resolveHourlySnapshotsD1Database,
} from '@/lib/d1/hourlySnapshotsRepository';

import { loadHourlySnapshotsForRange } from '../loadHourlySnapshots';

jest.mock('@/lib/d1/hourlySnapshotsRepository', () => ({
  readHourlySnapshotsFromD1: jest.fn(),
  resolveHourlySnapshotsD1Database: jest.fn(),
}));

describe('loadHourlySnapshotsForRange D1 mode', () => {
  const startAt = '2026-12-22T00:00:00.000Z';
  const endAt = '2026-12-23T00:00:00.000Z';

  beforeEach(() => {
    jest.resetAllMocks();
    process.env.HOURLY_SNAPSHOTS_STORAGE = 'd1';
  });

  afterEach(() => {
    delete process.env.HOURLY_SNAPSHOTS_STORAGE;
  });

  it('reads the bounded window directly from D1 without touching Supabase or Turso', async () => {
    const snapshots = [
      {
        snapshot_hour: startAt,
        provider: 'chainlink',
        symbol: 'ETH',
        chain_id: 1,
        price: 3000,
        consensus_price: null,
        deviation_pct: null,
        latency_ms: null,
        data_age_seconds: null,
        confidence: null,
        is_success: true,
        error_message: null,
      },
    ];
    jest
      .mocked(resolveHourlySnapshotsD1Database)
      .mockResolvedValue({ prepare: jest.fn() } as never);
    jest.mocked(readHourlySnapshotsFromD1).mockResolvedValue(snapshots);

    const result = await loadHourlySnapshotsForRange(startAt, endAt);
    expect(result).toEqual(snapshots);
    expect(readHourlySnapshotsFromD1).toHaveBeenCalledTimes(1);
    expect(readHourlySnapshotsFromD1.mock.calls[0]?.slice(1)).toEqual([startAt, endAt]);
  });

  it('treats the legacy value as D1 (retired stores never come back)', async () => {
    process.env.HOURLY_SNAPSHOTS_STORAGE = 'legacy';
    jest
      .mocked(resolveHourlySnapshotsD1Database)
      .mockResolvedValue({ prepare: jest.fn() } as never);
    jest.mocked(readHourlySnapshotsFromD1).mockResolvedValue([]);
    const rows = await loadHourlySnapshotsForRange(startAt, endAt);
    expect(rows).toEqual([]);
    expect(readHourlySnapshotsFromD1).toHaveBeenCalledTimes(1);
  });

  it('ignores the storage-mode value entirely: D1 is the only store', async () => {
    process.env.HOURLY_SNAPSHOTS_STORAGE = 'turso';
    jest
      .mocked(resolveHourlySnapshotsD1Database)
      .mockResolvedValue({ prepare: jest.fn() } as never);
    jest.mocked(readHourlySnapshotsFromD1).mockResolvedValue([]);
    const rows = await loadHourlySnapshotsForRange(startAt, endAt);
    expect(rows).toEqual([]);
    expect(readHourlySnapshotsFromD1).toHaveBeenCalledTimes(1);
  });
});
