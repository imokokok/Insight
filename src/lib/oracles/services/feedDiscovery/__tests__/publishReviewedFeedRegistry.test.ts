import {
  beginFeedRegistryRun,
  failFeedRegistryRun,
  publishForwardOnlyFeedRegistrySnapshot,
  type ForwardOnlyD1Database,
} from '@/lib/d1/forwardOnlyFeedRegistryPublisher';

import { writeHourlySnapshotsFromObservations } from '../hourlySnapshotsFromObservations';
import { publishReviewedFeedRegistry } from '../publishReviewedFeedRegistry';
import { collectPythForwardOnlyFeedRegistrySnapshot } from '../pythForwardOnlyFeedRegistrySource';

jest.mock('@/lib/d1/forwardOnlyFeedRegistryPublisher', () => ({
  beginFeedRegistryRun: jest.fn(),
  failFeedRegistryRun: jest.fn(),
  publishForwardOnlyFeedRegistrySnapshot: jest.fn(),
}));
jest.mock('../hourlySnapshotsFromObservations', () => ({
  writeHourlySnapshotsFromObservations: jest.fn(),
}));
jest.mock('../pythForwardOnlyFeedRegistrySource', () => ({
  collectPythForwardOnlyFeedRegistrySnapshot: jest.fn(),
  resolveReviewedPythActiveMarketFeedKeys: () => ['pyth:solana:mainnet-beta:' + 'a'.repeat(64)],
}));

const fakeDb = { prepare: jest.fn() } as unknown as ForwardOnlyD1Database;
const fakeSnapshot = { schemaVersion: 1, activeRows: [{ symbol: 'SOL/USD' }] };
const fakeReceipt = { version: 'v1-1-' + 'b'.repeat(64), activated: true };
const fakeObservation = {
  providerId: 'pyth',
  networkId: 'solana:mainnet-beta',
  naturalKey: 'a'.repeat(64),
  symbol: 'SOL/USD',
  source: 'pyth-solana-sponsored-registry',
  priceE8: '15000000000',
  sourceTimestampMs: 1_700_000_000_000,
  observedAtMs: 1_700_000_010_000,
  ttlMs: 60_000,
  sourceTimestampIsOracleUpdate: false,
};

describe('publishReviewedFeedRegistry', () => {
  beforeEach(() => {
    jest.mocked(beginFeedRegistryRun).mockResolvedValue(undefined);
    jest.mocked(failFeedRegistryRun).mockResolvedValue(undefined);
    jest.mocked(collectPythForwardOnlyFeedRegistrySnapshot).mockImplementation(async (options) => {
      options.onObservations?.([fakeObservation]);
      return fakeSnapshot as never;
    });
    jest.mocked(publishForwardOnlyFeedRegistrySnapshot).mockResolvedValue(fakeReceipt as never);
    jest.mocked(writeHourlySnapshotsFromObservations).mockResolvedValue(1);
  });

  it('publishes the registry and writes verified Pyth observations to D1 hourly snapshots', async () => {
    const receipt = await publishReviewedFeedRegistry(fakeDb);

    expect(receipt).toMatchObject({ ...fakeReceipt, hourlyWritten: 1 });
    expect(beginFeedRegistryRun).toHaveBeenCalledWith(
      fakeDb,
      expect.objectContaining({ taskName: 'forward-only-feed-registry' }),
      expect.any(Number)
    );
    expect(collectPythForwardOnlyFeedRegistrySnapshot).toHaveBeenCalledWith({
      activeMarketFeedKeys: ['pyth:solana:mainnet-beta:' + 'a'.repeat(64)],
      onObservations: expect.any(Function),
    });
    expect(publishForwardOnlyFeedRegistrySnapshot).toHaveBeenCalledWith(
      fakeDb,
      expect.objectContaining({ snapshot: fakeSnapshot })
    );
    expect(writeHourlySnapshotsFromObservations).toHaveBeenCalledWith(fakeDb, [fakeObservation]);
  });

  it('records a source_unavailable failure and rethrows when collection fails', async () => {
    jest
      .mocked(collectPythForwardOnlyFeedRegistrySnapshot)
      .mockRejectedValue(new Error('rpc unavailable'));

    await expect(publishReviewedFeedRegistry(fakeDb)).rejects.toThrow('rpc unavailable');
    expect(failFeedRegistryRun).toHaveBeenCalledWith(
      fakeDb,
      expect.objectContaining({ taskName: 'forward-only-feed-registry' }),
      'source_unavailable',
      expect.any(Number)
    );
    expect(publishForwardOnlyFeedRegistrySnapshot).not.toHaveBeenCalled();
    expect(writeHourlySnapshotsFromObservations).not.toHaveBeenCalled();
  });
});
