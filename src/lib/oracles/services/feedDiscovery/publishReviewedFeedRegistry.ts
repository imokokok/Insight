import type { FeedPriceObservation } from '@/lib/d1/feedCadence';
import { recordFeedPriceObservations } from '@/lib/d1/feedCadence';
import {
  beginFeedRegistryRun,
  failFeedRegistryRun,
  publishForwardOnlyFeedRegistrySnapshot,
  type FeedRegistryRunIdentity,
  type ForwardOnlyD1Database,
  type ForwardOnlyPublishReceipt,
} from '@/lib/d1/forwardOnlyFeedRegistryPublisher';
import type { Database } from '@/lib/d1/insightTimeseriesD1';

import { collectApi3ForwardOnlyFeedRegistrySnapshot } from './api3ForwardOnlyFeedRegistrySource';
import { collectBandForwardOnlyFeedRegistrySnapshot } from './bandForwardOnlyFeedRegistrySource';
import { collectChainlinkForwardOnlyFeedRegistrySnapshot } from './chainlinkForwardOnlyFeedRegistrySource';
import { collectChainlinkSolanaForwardOnlyFeedRegistrySnapshot } from './chainlinkSolanaForwardOnlyFeedRegistrySource';
import { collectDiaForwardOnlyFeedRegistrySnapshot } from './diaForwardOnlyFeedRegistrySource';
import { collectFlareForwardOnlyFeedRegistrySnapshot } from './flareForwardOnlyFeedRegistrySource';
import { mergeProviderEvidence } from './forwardOnlyEvidenceBundle';
import {
  buildForwardOnlyFeedSnapshot,
  createOmittedForwardOnlyProviderEvidence,
  FORWARD_ONLY_FEED_PROVIDER_IDS,
  type ForwardOnlyProviderEvidence,
  type ForwardOnlyFeedSourceResult,
} from './forwardOnlyFeedSourceContract';
import { writeHourlySnapshotsFromObservations } from './hourlySnapshotsFromObservations';
import {
  collectPythForwardOnlyFeedRegistryEvidence,
  resolveReviewedPythActiveMarketFeedKeys,
} from './pythForwardOnlyFeedRegistrySource';
import { collectRedstonePushForwardOnlyFeedRegistrySnapshot } from './redstonePushForwardOnlyFeedRegistrySource';
import { collectReflectorForwardOnlyFeedRegistrySnapshot } from './reflectorForwardOnlyFeedRegistrySource';
import { collectSupraForwardOnlyFeedRegistrySnapshot } from './supraForwardOnlyFeedRegistrySource';
import {
  attachTwapUsdReferences,
  collectTwapTokenForwardOnlyFeedRegistrySnapshot,
} from './twapTokenForwardOnlyFeedRegistrySource';
import { collectWinklinkForwardOnlyFeedRegistrySnapshot } from './winklinkForwardOnlyFeedRegistrySource';

/**
 * Publish one forward-only D1 registry version from the reviewed reserve-plan
 * feed set. Every included provider verifies exact pinned feed identities and
 * retains the exact upstream response bytes that produced its active rows;
 * providers without a verified source remain explicitly omitted.
 */
export async function publishReviewedFeedRegistry(database: ForwardOnlyD1Database): Promise<
  ForwardOnlyPublishReceipt & {
    hourlyWritten: number;
    observationsInserted: number;
    observationsReplayed: number;
  }
> {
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
    const results = await Promise.all([
      collectChainlinkForwardOnlyFeedRegistrySnapshot({ nowMs: startedAtMs }),
      collectChainlinkSolanaForwardOnlyFeedRegistrySnapshot({ nowMs: startedAtMs }),
      collectPythForwardOnlyFeedRegistryEvidence({
        activeMarketFeedKeys,
        nowMs: startedAtMs,
      }),
      collectBandForwardOnlyFeedRegistrySnapshot({ nowMs: startedAtMs }),
      collectDiaForwardOnlyFeedRegistrySnapshot({ nowMs: startedAtMs }),
      collectSupraForwardOnlyFeedRegistrySnapshot({ nowMs: startedAtMs }),
      collectRedstonePushForwardOnlyFeedRegistrySnapshot({ nowMs: startedAtMs }),
      collectFlareForwardOnlyFeedRegistrySnapshot({ nowMs: startedAtMs }),
      collectApi3ForwardOnlyFeedRegistrySnapshot({ nowMs: startedAtMs }),
      collectWinklinkForwardOnlyFeedRegistrySnapshot({ nowMs: startedAtMs }),
      collectReflectorForwardOnlyFeedRegistrySnapshot({ nowMs: startedAtMs }),
      collectTwapTokenForwardOnlyFeedRegistrySnapshot({ nowMs: startedAtMs }),
    ]);
    const activeRows = [];
    const excludedCandidates = [];
    const completeEvidence = new Map<string, ForwardOnlyProviderEvidence>();

    for (const result of results as readonly ForwardOnlyFeedSourceResult[]) {
      observations.push(...result.observations);
      activeRows.push(...result.activeRows);
      excludedCandidates.push(...result.excludedCandidates);
      const previous = completeEvidence.get(result.providerId);
      completeEvidence.set(
        result.providerId,
        previous ? mergeProviderEvidence([previous, result.evidence]) : result.evidence
      );
    }

    attachTwapUsdReferences(activeRows, observations, Date.now());

    // Use a single monotonic observation instant at or after every source's
    // cutoff AND every observation's source timestamp, so a few seconds of
    // local-clock skew against on-chain timestamps never trips the forward-only
    // contract's future-source-time guard.
    const asOfMs = Math.max(
      Date.now(),
      ...[...completeEvidence.values()].flatMap((evidence) => [
        Date.parse(evidence.observedAtUtc ?? ''),
        Date.parse(evidence.sourceCutoffUtc ?? ''),
      ]),
      ...observations.map((observation) => observation.sourceTimestampMs)
    );
    const asOfUtc = new Date(asOfMs).toISOString();
    for (const evidence of completeEvidence.values()) {
      evidence.observedAtUtc = asOfUtc;
      evidence.sourceCutoffUtc = asOfUtc;
    }
    // The same monotonic instant must back every observation that is persisted
    // to price_records / hourly snapshots. Sources stamped their rows with the
    // collection start (`startedAtMs`), but an on-chain update timestamp can be
    // a few seconds ahead of the local clock; the forward-only guard rejects a
    // source time later than the observation time. Rewriting only the evidence
    // bundle left the persisted observations on the stale start instant, which
    // made the hourly registry publish fail with "Invalid observation time
    // evidence" (issue #1258). Align every observation to `asOfMs` now.
    for (const observation of observations) {
      observation.observedAtMs = asOfMs;
    }
    const providerEvidence = FORWARD_ONLY_FEED_PROVIDER_IDS.map(
      (providerId) =>
        completeEvidence.get(providerId) ??
        createOmittedForwardOnlyProviderEvidence(providerId, 'source_not_verified')
    );
    snapshot = await buildForwardOnlyFeedSnapshot({
      asOfUtc,
      providers: providerEvidence,
      activeRows,
      excludedCandidates,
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
  // Only verified oracle-update timestamps can contribute to cadence baselines.
  const persisted = await recordFeedPriceObservations(
    database,
    observations
      .filter((observation) => observation.sourceTimestampIsOracleUpdate)
      .map((observation) => ({ ...observation, registryVersion: receipt.version }))
  );
  const hourlyWritten = await writeHourlySnapshotsFromObservations(
    database as unknown as Database,
    observations
  );
  return {
    ...receipt,
    hourlyWritten,
    observationsInserted: persisted.inserted,
    observationsReplayed: persisted.replayed,
  };
}
