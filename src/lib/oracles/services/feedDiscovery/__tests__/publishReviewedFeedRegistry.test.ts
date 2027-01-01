import { webcrypto } from 'node:crypto';

import { recordFeedPriceObservations } from '@/lib/d1/feedCadence';
import {
  beginFeedRegistryRun,
  failFeedRegistryRun,
  publishForwardOnlyFeedRegistrySnapshot,
  type ForwardOnlyD1Database,
} from '@/lib/d1/forwardOnlyFeedRegistryPublisher';

import { collectApi3ForwardOnlyFeedRegistrySnapshot } from '../api3ForwardOnlyFeedRegistrySource';
import { collectBandForwardOnlyFeedRegistrySnapshot } from '../bandForwardOnlyFeedRegistrySource';
import { collectChainlinkForwardOnlyFeedRegistrySnapshot } from '../chainlinkForwardOnlyFeedRegistrySource';
import { collectChainlinkSolanaForwardOnlyFeedRegistrySnapshot } from '../chainlinkSolanaForwardOnlyFeedRegistrySource';
import { collectDiaForwardOnlyFeedRegistrySnapshot } from '../diaForwardOnlyFeedRegistrySource';
import { collectFlareForwardOnlyFeedRegistrySnapshot } from '../flareForwardOnlyFeedRegistrySource';
import { writeHourlySnapshotsFromObservations } from '../hourlySnapshotsFromObservations';
import { publishReviewedFeedRegistry } from '../publishReviewedFeedRegistry';
import { collectPythForwardOnlyFeedRegistryEvidence } from '../pythForwardOnlyFeedRegistrySource';
import { collectRedstonePushForwardOnlyFeedRegistrySnapshot } from '../redstonePushForwardOnlyFeedRegistrySource';
import { collectReflectorForwardOnlyFeedRegistrySnapshot } from '../reflectorForwardOnlyFeedRegistrySource';
import { collectSupraForwardOnlyFeedRegistrySnapshot } from '../supraForwardOnlyFeedRegistrySource';
import { collectTwapTokenForwardOnlyFeedRegistrySnapshot } from '../twapTokenForwardOnlyFeedRegistrySource';
import { collectWinklinkForwardOnlyFeedRegistrySnapshot } from '../winklinkForwardOnlyFeedRegistrySource';

jest.mock('@/lib/d1/feedCadence', () => ({ recordFeedPriceObservations: jest.fn() }));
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
jest.mock('../chainlinkSolanaForwardOnlyFeedRegistrySource', () => ({
  collectChainlinkSolanaForwardOnlyFeedRegistrySnapshot: jest.fn(),
}));
jest.mock('../pythForwardOnlyFeedRegistrySource', () => ({
  collectPythForwardOnlyFeedRegistryEvidence: jest.fn(),
  resolveReviewedPythActiveMarketFeedKeys: () => ['pyth:solana:mainnet-beta:' + 'a'.repeat(64)],
}));
jest.mock('../bandForwardOnlyFeedRegistrySource', () => ({
  collectBandForwardOnlyFeedRegistrySnapshot: jest.fn(),
}));
jest.mock('../diaForwardOnlyFeedRegistrySource', () => ({
  collectDiaForwardOnlyFeedRegistrySnapshot: jest.fn(),
}));
jest.mock('../supraForwardOnlyFeedRegistrySource', () => ({
  collectSupraForwardOnlyFeedRegistrySnapshot: jest.fn(),
}));
jest.mock('../redstonePushForwardOnlyFeedRegistrySource', () => ({
  collectRedstonePushForwardOnlyFeedRegistrySnapshot: jest.fn(),
}));
jest.mock('../flareForwardOnlyFeedRegistrySource', () => ({
  collectFlareForwardOnlyFeedRegistrySnapshot: jest.fn(),
}));
jest.mock('../api3ForwardOnlyFeedRegistrySource', () => ({
  collectApi3ForwardOnlyFeedRegistrySnapshot: jest.fn(),
}));
jest.mock('../twapTokenForwardOnlyFeedRegistrySource', () => ({
  ...jest.requireActual('../twapTokenForwardOnlyFeedRegistrySource'),
  collectTwapTokenForwardOnlyFeedRegistrySnapshot: jest.fn(),
}));
jest.mock('../winklinkForwardOnlyFeedRegistrySource', () => ({
  collectWinklinkForwardOnlyFeedRegistrySnapshot: jest.fn(),
}));
jest.mock('../reflectorForwardOnlyFeedRegistrySource', () => ({
  collectReflectorForwardOnlyFeedRegistrySnapshot: jest.fn(),
}));

const fakeDb = { prepare: jest.fn() } as unknown as ForwardOnlyD1Database;
const fakeReceipt = { version: 'v1-1-' + 'b'.repeat(64), activated: true };

type ProviderId =
  | 'chainlink'
  | 'pyth'
  | 'band'
  | 'dia'
  | 'supra'
  | 'redstone'
  | 'flare'
  | 'api3'
  | 'winklink'
  | 'reflector';

function nativeFixtureFields(provider: string, suffix: string) {
  const evm = '0x' + (suffix ? 'b' : 'a').repeat(40);
  if (provider === 'chainlink' && suffix.includes('solana')) {
    const account = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
    return { naturalKey: account, address: account, metadata: {} };
  }
  if (provider === 'pyth') {
    const hex = 'ab'.repeat(32);
    return {
      naturalKey: hex,
      address: '11111111111111111111111111111111',
      metadata: { feedId: `0x${hex}` },
    };
  }
  if (provider === 'band') {
    return {
      naturalKey: 'CS:BTC-USD',
      address: 'CS:BTC-USD',
      metadata: { signalId: 'CS:BTC-USD' },
    };
  }
  if (provider === 'dia') {
    const address = evm;
    return {
      naturalKey: `ethereum/${address}`,
      address,
      metadata: { blockchain: 'ethereum' },
    };
  }
  if (provider === 'supra') {
    return { naturalKey: 'pair:42', address: 'pair:42', metadata: { pairIndex: 42 } };
  }
  if (provider === 'flare') {
    const feedId = `0x${'f'.repeat(40)}`;
    return { naturalKey: feedId, address: feedId, metadata: { feedId } };
  }
  if (provider === 'winklink') {
    const contractAddress = `T${'L'.repeat(33)}`;
    return {
      naturalKey: contractAddress,
      address: contractAddress,
      metadata: { aggregatorAddress: contractAddress },
    };
  }
  if (provider === 'reflector') {
    const contractId = `C${'A'.repeat(55)}`;
    return {
      naturalKey: `${contractId}:BTC`,
      address: contractId,
      metadata: { contractId },
    };
  }
  if (provider === 'api3') {
    return { naturalKey: evm, address: evm, metadata: { dapiName: 'BTC/USD' } };
  }
  if (provider === 'redstone') {
    return { naturalKey: evm, address: evm, metadata: { contractAddress: evm } };
  }
  return { naturalKey: evm, address: evm, metadata: {} };
}

function sourceFixture(provider: ProviderId, suffix = '') {
  const observedAtMs = Date.now() - 2_000;
  const observedAtUtc = new Date(observedAtMs).toISOString();
  const sourceCutoffUtc = new Date(observedAtMs - 10_000).toISOString();
  const networkId =
    provider === 'chainlink' && suffix === 'solana'
      ? 'solana:mainnet-beta'
      : provider === 'pyth'
        ? 'solana:mainnet-beta'
        : provider === 'band'
          ? 'bandchain:laozi-1'
          : provider === 'dia'
            ? 'dia:api'
            : provider === 'supra'
              ? 'supra:mainnet-dora-2'
              : provider === 'flare'
                ? 'flare:mainnet'
                : provider === 'winklink'
                  ? 'tron:mainnet'
                  : provider === 'reflector'
                    ? 'stellar:pubnet'
                    : 'evm:1';
  const { naturalKey, address, metadata } = nativeFixtureFields(provider, suffix);
  const symbol = `${provider.toUpperCase()}/USD`;
  return {
    providerId: provider,
    evidence: {
      providerId: provider,
      state: 'complete',
      sourceIdentity: `${provider}${suffix}.chain-rpc/reviewed-test`,
      sourceRevision: `feedset-test${suffix}`,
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
          chain_id: networkId.startsWith('evm:') ? 1 : 0,
          address,
          name: `${provider} ${symbol}`,
          decimals: 8,
          category: 'crypto',
          is_active: true,
          source: `${provider}-reviewed`,
          metadata: { publishedAtUtc: sourceCutoffUtc, ...metadata },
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
    jest.mocked(collectTwapTokenForwardOnlyFeedRegistrySnapshot).mockResolvedValue({
      providerId: 'twap-token',
      evidence: {
        providerId: 'twap-token',
        state: 'complete',
        sourceIdentity: 'dex.v3-twap/test',
        sourceRevision: 'test-v1',
        observedAtUtc: new Date().toISOString(),
        sourceCutoffUtc: new Date().toISOString(),
        candidateCount: 0,
        responseBytes: new Uint8Array([1]),
      },
      activeRows: [],
      excludedCandidates: [],
      observations: [],
    });
    jest.mocked(failFeedRegistryRun).mockResolvedValue(undefined);
    jest
      .mocked(collectChainlinkForwardOnlyFeedRegistrySnapshot)
      .mockImplementation(async () => sourceFixture('chainlink') as never);
    jest
      .mocked(collectChainlinkSolanaForwardOnlyFeedRegistrySnapshot)
      .mockImplementation(async () => sourceFixture('chainlink', '-solana') as never);
    jest
      .mocked(collectPythForwardOnlyFeedRegistryEvidence)
      .mockImplementation(async () => sourceFixture('pyth') as never);
    jest
      .mocked(collectBandForwardOnlyFeedRegistrySnapshot)
      .mockImplementation(async () => sourceFixture('band') as never);
    jest
      .mocked(collectDiaForwardOnlyFeedRegistrySnapshot)
      .mockImplementation(async () => sourceFixture('dia') as never);
    jest
      .mocked(collectSupraForwardOnlyFeedRegistrySnapshot)
      .mockImplementation(async () => sourceFixture('supra') as never);
    jest
      .mocked(collectRedstonePushForwardOnlyFeedRegistrySnapshot)
      .mockImplementation(async () => sourceFixture('redstone') as never);
    jest
      .mocked(collectFlareForwardOnlyFeedRegistrySnapshot)
      .mockImplementation(async () => sourceFixture('flare') as never);
    jest
      .mocked(collectApi3ForwardOnlyFeedRegistrySnapshot)
      .mockImplementation(async () => sourceFixture('api3') as never);
    jest
      .mocked(collectWinklinkForwardOnlyFeedRegistrySnapshot)
      .mockImplementation(async () => sourceFixture('winklink') as never);
    jest
      .mocked(collectReflectorForwardOnlyFeedRegistrySnapshot)
      .mockImplementation(async () => sourceFixture('reflector') as never);
    jest.mocked(publishForwardOnlyFeedRegistrySnapshot).mockResolvedValue(fakeReceipt as never);
    jest.mocked(writeHourlySnapshotsFromObservations).mockResolvedValue(8);
    jest.mocked(recordFeedPriceObservations).mockResolvedValue({ inserted: 11, replayed: 0 });
  });

  it('publishes all verified providers and writes their observation sets', async () => {
    const receipt = await publishReviewedFeedRegistry(fakeDb);

    expect(receipt).toMatchObject({
      ...fakeReceipt,
      hourlyWritten: 8,
      observationsInserted: 11,
      observationsReplayed: 0,
    });
    expect(recordFeedPriceObservations).toHaveBeenCalledWith(
      fakeDb,
      expect.arrayContaining([
        expect.objectContaining({
          registryVersion: fakeReceipt.version,
          sourceTimestampIsOracleUpdate: true,
        }),
      ])
    );
    expect(beginFeedRegistryRun).toHaveBeenCalledWith(
      fakeDb,
      expect.objectContaining({ taskName: 'forward-only-feed-registry' }),
      expect.any(Number)
    );
    expect(collectChainlinkForwardOnlyFeedRegistrySnapshot).toHaveBeenCalledWith({
      nowMs: expect.any(Number),
    });
    expect(collectChainlinkSolanaForwardOnlyFeedRegistrySnapshot).toHaveBeenCalledWith({
      nowMs: expect.any(Number),
    });
    expect(collectPythForwardOnlyFeedRegistryEvidence).toHaveBeenCalledWith({
      activeMarketFeedKeys: ['pyth:solana:mainnet-beta:' + 'a'.repeat(64)],
      nowMs: expect.any(Number),
    });
    const published = jest.mocked(publishForwardOnlyFeedRegistrySnapshot).mock.calls[0][1];
    expect(published.snapshot.rowCount).toBe(11);
    const includedProviders = published.snapshot.providerManifest
      .filter((entry) => entry.includedCount > 0)
      .map((entry) => entry.providerId);
    expect(includedProviders).toHaveLength(10);
    expect(includedProviders).toEqual(
      expect.arrayContaining([
        'chainlink',
        'pyth',
        'band',
        'dia',
        'supra',
        'redstone',
        'flare',
        'api3',
        'winklink',
        'reflector',
      ])
    );
    expect(collectTwapTokenForwardOnlyFeedRegistrySnapshot).toHaveBeenCalledWith({
      nowMs: expect.any(Number),
    });
    expect(
      published.snapshot.providerManifest.find((entry) => entry.providerId === 'twap-token')
    ).toMatchObject({ sourceIdentity: 'dex.v3-twap/test' });
    const chainlinkManifest = published.snapshot.providerManifest.find(
      (entry) => entry.providerId === 'chainlink'
    );
    expect(chainlinkManifest?.candidateCount).toBe(2);
    expect(chainlinkManifest?.includedCount).toBe(2);
    expect(chainlinkManifest?.sourceResponseSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(
      published.snapshot.providerManifest.filter(
        (entry) => entry.sourceIdentity === 'omitted:source_not_verified'
      )
    ).toHaveLength(2);
    expect(writeHourlySnapshotsFromObservations).toHaveBeenCalledWith(
      fakeDb,
      expect.arrayContaining([
        expect.objectContaining({ providerId: 'chainlink' }),
        expect.objectContaining({ providerId: 'pyth' }),
        expect.objectContaining({ providerId: 'band' }),
      ])
    );
  });

  it('aligns every observation observedAtMs to the monotonic asOfMs even when a source timestamp is ahead of collection start (issue #1258)', async () => {
    // Reproduce the forward-only regression: an on-chain update timestamp that
    // lands a few seconds after the collection start instant must not reject the
    // observation. The publisher must rebase every observation's observedAtMs
    // onto the single asOfMs used for the evidence bundle.
    const aheadMs = Date.now() + 5_000; // source timestamp in the "future" vs local clock
    jest.mocked(collectChainlinkForwardOnlyFeedRegistrySnapshot).mockImplementation(async () => {
      const base = sourceFixture('chainlink');
      base.observations[0].sourceTimestampMs = aheadMs;
      return base as never;
    });

    await publishReviewedFeedRegistry(fakeDb);

    const persisted = jest.mocked(recordFeedPriceObservations).mock.calls.at(-1)![1];
    const chainlink = (
      persisted as Array<{ providerId: string; observedAtMs: number; sourceTimestampMs: number }>
    ).find((observation) => observation.providerId === 'chainlink');
    expect(chainlink).toBeDefined();
    // The observation instant must be at or after the (ahead) source timestamp,
    // otherwise prepareFeedPriceObservation would throw "Invalid observation time
    // evidence".
    expect(chainlink!.observedAtMs).toBeGreaterThanOrEqual(chainlink!.sourceTimestampMs);
  });

  it('records a source_unavailable failure and rethrows when any collection fails', async () => {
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
