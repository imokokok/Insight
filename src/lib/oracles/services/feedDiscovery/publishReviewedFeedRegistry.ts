import {
  beginFeedRegistryRun,
  failFeedRegistryRun,
  publishForwardOnlyFeedRegistrySnapshot,
  type FeedRegistryRunIdentity,
  type ForwardOnlyD1Database,
  type ForwardOnlyPublishReceipt,
} from '@/lib/d1/forwardOnlyFeedRegistryPublisher';

import {
  collectPythForwardOnlyFeedRegistrySnapshot,
  resolveReviewedPythActiveMarketFeedKeys,
} from './pythForwardOnlyFeedRegistrySource';

/**
 * Publish one forward-only D1 registry version backed by the reviewed Pyth
 * sponsored feed set. Unverified providers are explicitly marked omitted in
 * the snapshot, so no fake feed or inferred market binding is ever activated.
 */
export async function publishReviewedFeedRegistry(
  database: ForwardOnlyD1Database
): Promise<ForwardOnlyPublishReceipt> {
  const startedAtMs = Date.now();
  const scheduledForUtc = new Date(startedAtMs).toISOString();
  const run: FeedRegistryRunIdentity = {
    runId: `feed-registry-${startedAtMs}`,
    taskName: 'forward-only-feed-registry',
    scheduledForUtc,
  };
  const activeMarketFeedKeys = resolveReviewedPythActiveMarketFeedKeys();
  await beginFeedRegistryRun(database, run, startedAtMs);

  let snapshot;
  try {
    snapshot = await collectPythForwardOnlyFeedRegistrySnapshot({
      activeMarketFeedKeys,
    });
  } catch (error) {
    await failFeedRegistryRun(database, run, 'source_unavailable', Date.now()).catch(() => {});
    throw error;
  }

  return publishForwardOnlyFeedRegistrySnapshot(database, {
    snapshot,
    run,
    publishedAtMs: Date.now(),
  });
}
