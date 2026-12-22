import { upsertHourlySnapshotsToD1 } from '@/lib/d1/hourlySnapshotsRepository';
import type { Database } from '@/lib/d1/insightTimeseriesD1';

import {
  toHourlySnapshotUpsertRow,
  writeHourlySnapshotsFromObservations,
} from '../hourlySnapshotsFromObservations';

jest.mock('@/lib/d1/hourlySnapshotsRepository', () => ({
  HOURLY_SNAPSHOTS_MAX_BATCH: 500,
  upsertHourlySnapshotsToD1: jest.fn(),
}));

const solanaObservation = {
  providerId: 'pyth',
  networkId: 'solana:mainnet-beta',
  naturalKey: 'a'.repeat(64),
  symbol: 'SOL/USD',
  source: 'pyth-solana-sponsored-registry',
  priceE8: '15012345678',
  sourceTimestampMs: Date.parse('2026-12-22T09:00:00.000Z'),
  observedAtMs: Date.parse('2026-12-22T09:00:12.000Z'),
  ttlMs: 60_000,
  sourceTimestampIsOracleUpdate: false,
  confidenceE4: 9500,
};

const hyperEvmObservation = {
  ...solanaObservation,
  networkId: 'hyperevm:999',
  symbol: 'HYPE/USD',
  observedAtMs: Date.parse('2026-12-22T09:12:00.000Z'),
  confidenceE4: undefined,
};

describe('hourlySnapshotsFromObservations', () => {
  beforeEach(() => {
    jest.mocked(upsertHourlySnapshotsToD1).mockImplementation(async (_db, rows) => rows.length);
  });

  it('maps Solana and HyperEVM observations to exact alias-keyed hourly rows', () => {
    expect(toHourlySnapshotUpsertRow(solanaObservation)).toEqual({
      snapshot_hour: '2026-12-22T09:00:00.000Z',
      provider: 'pyth',
      symbol: 'SOL/USD',
      chain_id: 0,
      price: 150.12345678,
      consensus_price: null,
      deviation_pct: null,
      latency_ms: null,
      data_age_seconds: 12,
      confidence: 0.95,
      is_success: true,
      error_message: null,
      source_metadata: null,
    });
    expect(toHourlySnapshotUpsertRow(hyperEvmObservation)).toMatchObject({
      chain_id: 999,
      symbol: 'HYPE/USD',
      confidence: null,
      data_age_seconds: 720,
    });
  });

  it('rejects unknown networks and non-positive prices', () => {
    expect(toHourlySnapshotUpsertRow({ ...solanaObservation, networkId: 'unknown:1' })).toBeNull();
    expect(toHourlySnapshotUpsertRow({ ...solanaObservation, priceE8: '0' })).toBeNull();
  });

  it('writes valid observations through the D1 upsert repository', async () => {
    const db = { prepare: jest.fn() } as unknown as Database;
    const written = await writeHourlySnapshotsFromObservations(db, [
      solanaObservation,
      hyperEvmObservation,
      { ...solanaObservation, networkId: 'unknown:1' },
    ]);

    expect(written).toBe(2);
    expect(upsertHourlySnapshotsToD1).toHaveBeenCalledWith(
      db,
      expect.arrayContaining([
        expect.objectContaining({ symbol: 'SOL/USD', chain_id: 0 }),
        expect.objectContaining({ symbol: 'HYPE/USD', chain_id: 999 }),
      ])
    );
    expect(jest.mocked(upsertHourlySnapshotsToD1).mock.calls[0][1]).toHaveLength(2);
  });
});
