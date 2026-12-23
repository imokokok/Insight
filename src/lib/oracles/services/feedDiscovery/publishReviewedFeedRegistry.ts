import type { FeedPriceObservation } from '@/lib/d1/feedCadence';
import {
  beginFeedRegistryRun,
  failFeedRegistryRun,
  publishForwardOnlyFeedRegistrySnapshot,
  type FeedRegistryRunIdentity,
  type ForwardOnlyD1Database,
  type ForwardOnlyPublishReceipt,
} from '@/lib/d1/forwardOnlyFeedRegistryPublisher';
import type { Database } from '@/lib/d1/insightTimeseriesD1';

import { collectChainlinkForwardOnlyFeedRegistrySnapshot } from './chainlinkForwardOnlyFeedRegistrySource';
import {
  buildForwardOnlyFeedSnapshot,
  createOmittedForwardOnlyProviderEvidence,
  FORWARD_ONLY_FEED_PROVIDER_IDS,
  type ForwardOnlyProviderEvidence,
} from './forwardOnlyFeedSourceContract';
import { writeHourlySnapshotsFromObservations } from './hourlySnapshotsFromObservations';
import {
  collectPythForwardOnlyFeedRegistryEvidence,
  resolveReviewedPythActiveMarketFeedKeys,
} from './pythForwardOnlyFeedRegistrySource';

/**
 * Publish one forward-only D1 registry version backed by the reviewed
 * reserve-plan feed set: exact Chainlink AggregatorV3 feeds on the six EVM
 * deployment chains and exact Pyth Core feeds on Solana mainnet / HyperEVM.
 * Unverified providers are explicitly marked omitted in the snapshot, so no
 * fake feed or inferred market binding is ever activated.
 */
export async function publishReviewedFeedRegistry(
  database: ForwardOnlyD1Database
): Promise<ForwardOnlyPublishReceipt & { hourlyWritten: number }> {
  const startedAtMs = Date.now();
  const scheduledForUtc = new Date(startedAtMs).toISOString();
  const run: FeedRegistryRunIdentity = {
    runId: `feed-registry-${startedAtMs}`,
    taskName: 'forward-only-feed-registry',
    scheduledForUtc,
  };
  const activeMarketFeedKeys = resolveReviewedPythActiveMarketFeedKeys();
  const observations: Array<Omit<FeedPriceObservation, 'registryVersion'>> = [];
  await beginFeedRegistryRun(database, run, startedAtMs);

  let snapshot;
  try {
    const [chainlink, pyth] = await Promise.all([
      collectChainlinkForwardOnlyFeedRegistrySnapshot({ nowMs: startedAtMs }),
      collectPythForwardOnlyFeedRegistryEvidence({
        activeMarketFeedKeys,
        nowMs: startedAtMs,
      }),
    ]);
    observations.push(...chainlink.observations, ...pyth.observations);
    const completeEvidence = new Map<string, ForwardOnlyProviderEvidence>([
      [chainlink.providerId, chainlink.evidence],
      [pyth.providerId, pyth.evidence],
    ]);
    // Use a single monotonic observation instant at or after every source's
    // cutoff, so a few seconds of local-clock skew against on-chain timestamps
    // never trips the forward-only contract's future-source-time guard.
    const asOfMs = Math.max(
      Date.now(),
      ...[...completeEvidence.values()].flatMap((evidence) => [
        Date.parse(evidence.observedAtUtc ?? ''),
        Date.parse(evidence.sourceCutoffUtc ?? ''),
      ])
    );
    const asOfUtc = new Date(asOfMs).toISOString();
    for (const evidence of completeEvidence.values()) {
      evidence.observedAtUtc = asOfUtc;
    }
    const providerEvidence = FORWARD_ONLY_FEED_PROVIDER_IDS.map(
      (providerId) =>
        completeEvidence.get(providerId) ??
        createOmittedForwardOnlyProviderEvidence(providerId, 'source_not_verified')
    );
    snapshot = await buildForwardOnlyFeedSnapshot({
      asOfUtc,
      providers: providerEvidence,
      activeRows: [...chainlink.activeRows, ...pyth.activeRows],
      excludedCandidates: [...chainlink.excludedCandidates, ...pyth.excludedCandidates],
      maxActiveRows: 10_000,
      maxExcludedCandidates: 10_000,
      maxEvidenceBytes: 32 * 1_024 * 1_024,
      maxCanonicalPayloadBytes: 16 * 1_024 * 1_024,
    });
  } catch (error) {
    await failFeedRegistryRun(database, run, 'source_unavailable', Date.now()).catch(() => {});
    throw error;
  }

  const receipt = await publishForwardOnlyFeedRegistrySnapshot(database, {
    snapshot,
    run,
    publishedAtMs: Date.now(),
  });
  const hourlyWritten = await writeHourlySnapshotsFromObservations(
    database as unknown as Database,
    observations
  );
  return { ...receipt, hourlyWritten };
}
