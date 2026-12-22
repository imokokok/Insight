import {
  beginFeedRegistryRun,
  failFeedRegistryRun,
  publishForwardOnlyFeedRegistrySnapshot,
  type ForwardOnlyD1Database,
} from '@/lib/d1/forwardOnlyFeedRegistryPublisher';

import { publishReviewedFeedRegistry } from '../publishReviewedFeedRegistry';
import { collectPythForwardOnlyFeedRegistrySnapshot } from '../pythForwardOnlyFeedRegistrySource';

jest.mock('@/lib/d1/forwardOnlyFeedRegistryPublisher', () => ({
  beginFeedRegistryRun: jest.fn(),
  failFeedRegistryRun: jest.fn(),
  publishForwardOnlyFeedRegistrySnapshot: jest.fn(),
}));
jest.mock('../pythForwardOnlyFeedRegistrySource', () => ({
  collectPythForwardOnlyFeedRegistrySnapshot: jest.fn(),
  resolveReviewedPythActiveMarketFeedKeys: () => ['pyth:solana:mainnet-beta:' + 'a'.repeat(64)],
}));

const fakeDb = { prepare: jest.fn() } as unknown as ForwardOnlyD1Database;
const fakeSnapshot = { schemaVersion: 1, activeRows: [{ symbol: 'SOL/USD' }] };
const fakeReceipt = { version: 'v1-1-' + 'b'.repeat(64), activated: true };

describe('publishReviewedFeedRegistry', () => {
  beforeEach(() => {
    jest.mocked(beginFeedRegistryRun).mockResolvedValue(undefined);
    jest.mocked(failFeedRegistryRun).mockResolvedValue(undefined);
    jest
      .mocked(collectPythForwardOnlyFeedRegistrySnapshot)
      .mockResolvedValue(fakeSnapshot as never);
    jest.mocked(publishForwardOnlyFeedRegistrySnapshot).mockResolvedValue(fakeReceipt as never);
  });

  it('passes reviewed active keys to collection and publishes the resulting snapshot', async () => {
    const receipt = await publishReviewedFeedRegistry(fakeDb);

    expect(receipt).toBe(fakeReceipt);
    expect(beginFeedRegistryRun).toHaveBeenCalledWith(
      fakeDb,
      expect.objectContaining({ taskName: 'forward-only-feed-registry' }),
      expect.any(Number)
    );
    expect(collectPythForwardOnlyFeedRegistrySnapshot).toHaveBeenCalledWith({
      activeMarketFeedKeys: ['pyth:solana:mainnet-beta:' + 'a'.repeat(64)],
    });
    expect(publishForwardOnlyFeedRegistrySnapshot).toHaveBeenCalledWith(
      fakeDb,
      expect.objectContaining({ snapshot: fakeSnapshot })
    );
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
  });
});
