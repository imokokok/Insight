import { webcrypto } from 'node:crypto';

import {
  beginFeedRegistryRun,
  failFeedRegistryRun,
  publishForwardOnlyFeedRegistrySnapshot,
  type ForwardOnlyD1Database,
} from '@/lib/d1/forwardOnlyFeedRegistryPublisher';

import { collectChainlinkForwardOnlyFeedRegistrySnapshot } from '../chainlinkForwardOnlyFeedRegistrySource';
import { writeHourlySnapshotsFromObservations } from '../hourlySnapshotsFromObservations';
import { publishReviewedFeedRegistry } from '../publishReviewedFeedRegistry';
import { collectPythForwardOnlyFeedRegistryEvidence } from '../pythForwardOnlyFeedRegistrySource';

jest.mock('@/lib/d1/forwardOnlyFeedRegistryPublisher', () => ({
  beginFeedRegistryRun: jest.fn(),
  failFeedRegistryRun: jest.fn(),
  publishForwardOnlyFeedRegistrySnapshot: jest.fn(),
}));
jest.mock('../hourlySnapshotsFromObservations', () => ({
  writeHourlySnapshotsFromObservations: jest.fn(),
}));
jest.mock('../chainlinkForwardOnlyFeedRegistrySource', () => ({
  collectChainlinkForwardOnlyFeedRegistrySnapshot: jest.fn(),
}));
jest.mock('../pythForwardOnlyFeedRegistrySource', () => ({
  collectPythForwardOnlyFeedRegistryEvidence: jest.fn(),
  resolveReviewedPythActiveMarketFeedKeys: () => ['pyth:solana:mainnet-beta:' + 'a'.repeat(64)],
}));

const fakeDb = { prepare: jest.fn() } as unknown as ForwardOnlyD1Database;
const fakeReceipt = { version: 'v1-1-' + 'b'.repeat(64), activated: true };

function sourceFixture(provider: 'chainlink' | 'pyth') {
  const observedAtMs = Date.now() - 2_000;
  const observedAtUtc = new Date(observedAtMs).toISOString();
  const sourceCutoffUtc = new Date(observedAtMs - 10_000).toISOString();
  const naturalKey = provider === 'chainlink' ? '0x' + 'c'.repeat(40) : 'a'.repeat(64);
  const networkId = provider === 'chainlink' ? 'evm:1' : 'solana:mainnet-beta';
  const symbol = provider === 'chainlink' ? 'ETH/USD' : 'SOL/USD';
  return {
    providerId: provider,
    evidence: {
      providerId: provider,
      state: 'complete',
      sourceIdentity: `${provider}.chain-rpc/reviewed-test`,
      sourceRevision: 'feedset-test',
      observedAtUtc,
      sourceCutoffUtc,
      candidateCount: 1,
      responseBytes: new Uint8Array([1, 2, 3, 4]),
    },
    activeRows: [
      {
        providerId: provider,
        networkId,
        naturalKey,
        projection: {
          provider,
          symbol,
          chain_id: provider === 'chainlink' ? 1 : 0,
          address: naturalKey,
          name: `${provider} ${symbol}`,
          decimals: 8,
          category: 'crypto',
          is_active: true,
          source: `${provider}-reviewed`,
          metadata: { publishedAtUtc: sourceCutoffUtc },
        },
      },
    ],
    excludedCandidates: [],
    observations: [
      {
        providerId: provider,
        networkId,
        naturalKey,
        symbol,
        source: `${provider}-reviewed`,
        priceE8: '15000000000',
        sourceTimestampMs: observedAtMs - 10_000,
        observedAtMs,
        ttlMs: 60_000,
        sourceTimestampIsOracleUpdate: true,
      },
    ],
  };
}

describe('publishReviewedFeedRegistry', () => {
  beforeAll(() => {
    Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
  });

  beforeEach(() => {
    jest.mocked(beginFeedRegistryRun).mockResolvedValue(undefined);
    jest.mocked(failFeedRegistryRun).mockResolvedValue(undefined);
    jest
      .mocked(collectChainlinkForwardOnlyFeedRegistrySnapshot)
      .mockImplementation(async () => sourceFixture('chainlink') as never);
    jest
      .mocked(collectPythForwardOnlyFeedRegistryEvidence)
      .mockImplementation(async () => sourceFixture('pyth') as never);
    jest.mocked(publishForwardOnlyFeedRegistrySnapshot).mockResolvedValue(fakeReceipt as never);
    jest.mocked(writeHourlySnapshotsFromObservations).mockResolvedValue(2);
  });

  it('publishes Chainlink + Pyth and writes both verified observation sets', async () => {
    const receipt = await publishReviewedFeedRegistry(fakeDb);

    expect(receipt).toMatchObject({ ...fakeReceipt, hourlyWritten: 2 });
    expect(beginFeedRegistryRun).toHaveBeenCalledWith(
      fakeDb,
      expect.objectContaining({ taskName: 'forward-only-feed-registry' }),
      expect.any(Number)
    );
    expect(collectChainlinkForwardOnlyFeedRegistrySnapshot).toHaveBeenCalledWith({
      nowMs: expect.any(Number),
    });
    expect(collectPythForwardOnlyFeedRegistryEvidence).toHaveBeenCalledWith({
      activeMarketFeedKeys: ['pyth:solana:mainnet-beta:' + 'a'.repeat(64)],
      nowMs: expect.any(Number),
    });
    const published = jest.mocked(publishForwardOnlyFeedRegistrySnapshot).mock.calls[0][1];
    expect(published.snapshot.rowCount).toBe(2);
    expect(
      published.snapshot.providerManifest
        .filter((entry) => entry.includedCount > 0)
        .map((entry) => entry.providerId)
    ).toEqual(['chainlink', 'pyth']);
    expect(
      published.snapshot.providerManifest.filter(
        (entry) => entry.sourceIdentity === 'omitted:source_not_verified'
      )
    ).toHaveLength(11);
    expect(writeHourlySnapshotsFromObservations).toHaveBeenCalledWith(fakeDb, [
      expect.objectContaining({ providerId: 'chainlink' }),
      expect.objectContaining({ providerId: 'pyth' }),
    ]);
  });

  it('records a source_unavailable failure and rethrows when either collection fails', async () => {
    jest
      .mocked(collectChainlinkForwardOnlyFeedRegistrySnapshot)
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
