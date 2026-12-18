import { env } from 'cloudflare:workers';

import { installFeedCadenceWorkerBindingResolver } from '@/lib/d1/feedCadence';
import { installFeedRegistryWorkerBindingResolver } from '@/lib/d1/feedRegistry';
import {
  beginFeedRegistryRun,
  failFeedRegistryRun,
  publishForwardOnlyFeedRegistrySnapshot,
} from '@/lib/d1/forwardOnlyFeedRegistryPublisher';
import type { ForwardOnlyD1Database } from '@/lib/d1/forwardOnlyFeedRegistryPublisher';
import { collectPythForwardOnlyFeedRegistrySnapshot } from '@/lib/oracles/services/feedDiscovery/pythForwardOnlyFeedRegistrySource';
import { createLogger } from '@/lib/utils/logger';

import type { ExecutionContext, ScheduledController } from '@cloudflare/workers-types';

const logger = createLogger('ForwardOnlyFeedRegistryPublisher');
// 0164 has no active-market/consumer binding table. Keep scheduled collection
// closed until a reviewed, complete binding list can be read and persisted.
const ACTIVE_MARKET_FEED_KEYS: readonly string[] = [];

installFeedRegistryWorkerBindingResolver(() => env.INSIGHT_TIMESERIES);
installFeedCadenceWorkerBindingResolver(() => env.INSIGHT_TIMESERIES);

export async function scheduled(
  controller: ScheduledController,
  runtimeEnv: { INSIGHT_TIMESERIES: ForwardOnlyD1Database },
  _context: ExecutionContext
): Promise<void> {
  if (ACTIVE_MARKET_FEED_KEYS.length === 0) {
    console.warn(
      JSON.stringify({
        event: 'forward_only_feed_registry_skipped',
        reason: 'active_market_consumer_bindings_unavailable',
      })
    );
    return;
  }

  const scheduledForUtc = new Date(controller.scheduledTime).toISOString();
  const run = {
    runId: `feed-registry-${controller.scheduledTime}`,
    taskName: 'forward-only-feed-registry',
    scheduledForUtc,
  };
  const database = runtimeEnv.INSIGHT_TIMESERIES;
  const startedAtMs = Date.now();
  await beginFeedRegistryRun(database, run, startedAtMs);

  let snapshot;
  try {
    snapshot = await collectPythForwardOnlyFeedRegistrySnapshot({
      activeMarketFeedKeys: ACTIVE_MARKET_FEED_KEYS,
    });
  } catch (error) {
    await failFeedRegistryRun(database, run, 'source_unavailable', Date.now());
    console.error(
      JSON.stringify({
        event: 'forward_only_feed_registry_source_failed',
        run_id: run.runId,
        scheduled_for_utc: scheduledForUtc,
      })
    );
    throw error;
  }

  const receipt = await publishForwardOnlyFeedRegistrySnapshot(database, {
    snapshot,
    run,
    publishedAtMs: Date.now(),
  });
  logger.info('forward_only_feed_registry_published', {
    run_id: receipt.runId,
    version: receipt.version,
    row_count: receipt.rowCount,
    excluded_count: receipt.excludedCount,
    provider_count: receipt.providerCount,
    source_snapshot_sha256: receipt.sourceSnapshotSha256,
    canonical_rows_sha256: receipt.canonicalRowsSha256,
    activated: receipt.activated,
  });
}

export { default } from 'vinext/server/fetch-handler';
export * from 'vinext/server/fetch-handler';
export { RateLimitDurableObject } from '@/lib/cloudflare/rateLimitDurableObject';
