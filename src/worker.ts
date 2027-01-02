import { env, waitUntil } from 'cloudflare:workers';
import vinextWorkerDefault from 'vinext/server/fetch-handler';

import { CRON_TRIGGER_HEADER, CRON_TRIGGER_VALUE } from '@/lib/api/cronAuth';
import { installCoverageSloWorkerBindingResolver } from '@/lib/d1/coverageSloRepository';
import {
  installFeedCadenceWorkerBindingResolver,
  recordFeedPriceObservation,
} from '@/lib/d1/feedCadence';
import type { FeedPriceObservation } from '@/lib/d1/feedCadence';
import { installFeedRegistryWorkerBindingResolver } from '@/lib/d1/feedRegistry';
import {
  beginFeedRegistryRun,
  failFeedRegistryRun,
  publishForwardOnlyFeedRegistrySnapshot,
} from '@/lib/d1/forwardOnlyFeedRegistryPublisher';
import type { ForwardOnlyD1Database } from '@/lib/d1/forwardOnlyFeedRegistryPublisher';
import { installInsightTimeseriesWorkerBindingResolver } from '@/lib/d1/insightTimeseriesD1';
import { installProtocolRiskWorkerBindingResolver } from '@/lib/d1/protocolRiskParamsRepository';
import { installReputationD1BindingResolver } from '@/lib/d1/reputationRepository';
import { installManipCostBindingResolver } from '@/lib/manipCost/baseline';
import { installMarketReferenceWorkerBindingResolver } from '@/lib/marketReference/client';
import {
  installFeedCriticalSinkRuntime,
  type FeedCriticalSinkD1Database,
} from '@/lib/oracles/feedCriticalEventSink';
import { collectPythForwardOnlyFeedRegistrySnapshot } from '@/lib/oracles/services/feedDiscovery/pythForwardOnlyFeedRegistrySource';
import { createLogger } from '@/lib/utils/logger';

import type { ExecutionContext, ScheduledController } from '@cloudflare/workers-types';

const logger = createLogger('ForwardOnlyFeedRegistryPublisher');
// 0164 has no active-market/consumer binding table. Keep scheduled collection
// closed until a reviewed, complete binding list can be read and persisted.
const ACTIVE_MARKET_FEED_KEYS: readonly string[] = [];

// Must match triggers.scheduled({ schedule }) in cloudflare.config.ts:
// Cloudflare sets controller.cron to the expression that fired.
const MIGRATED_CRON = '*/30 * * * *';
const MIGRATED_CRON_TASKS = ['coverage-slo', 'feed-operations-watch'] as const;
type MigratedCronTask = (typeof MIGRATED_CRON_TASKS)[number];

async function runMigratedCronTask(
  task: MigratedCronTask,
  cron: string,
  scheduledTime: number
): Promise<void> {
  const startedAtMs = Date.now();
  console.info(
    JSON.stringify({
      event: 'cf_cron_dispatch',
      task,
      cron,
      scheduled_time_utc: new Date(scheduledTime).toISOString(),
    })
  );

  const request = new Request(`https://www.oracleinsight.xyz/api/cron/${task}`, {
    headers: {
      Authorization: `Bearer ${env.CRON_SECRET ?? ''}`,
      [CRON_TRIGGER_HEADER]: CRON_TRIGGER_VALUE,
    },
  });
  const handler =
    task === 'coverage-slo'
      ? (await import('@/app/api/cron/coverage-slo/route')).GET
      : (await import('@/app/api/cron/feed-operations-watch/route')).GET;
  const response = await handler(request);
  const body = (await response.text()).slice(0, 1000);
  console.info(
    JSON.stringify({
      event: 'cf_cron_complete',
      task,
      cron,
      status: response.status,
      duration_ms: Date.now() - startedAtMs,
      body,
    })
  );
  if (!response.ok) {
    throw new Error(`cf_cron_failed:${task}:${response.status}`);
  }
}

async function dispatchMigratedCron(controller: ScheduledController): Promise<boolean> {
  if (controller.cron !== MIGRATED_CRON) return false;

  // Run both tasks on the single free-tier trigger: isolate failures so a
  // coverage-slo outage never skips the feed-operations stale check.
  const failures: string[] = [];
  for (const task of MIGRATED_CRON_TASKS) {
    try {
      await runMigratedCronTask(task, controller.cron, controller.scheduledTime);
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (failures.length > 0) throw new Error(failures.join('; '));
  return true;
}

installFeedRegistryWorkerBindingResolver(() => env.INSIGHT_TIMESERIES);
installProtocolRiskWorkerBindingResolver(() => env.INSIGHT_TIMESERIES);
installFeedCadenceWorkerBindingResolver(() => env.INSIGHT_TIMESERIES);
installInsightTimeseriesWorkerBindingResolver(() => env.INSIGHT_TIMESERIES);
installManipCostBindingResolver(() => env.INSIGHT_TIMESERIES);
installMarketReferenceWorkerBindingResolver(() => env.INSIGHT_TIMESERIES);
installReputationD1BindingResolver(() => env.INSIGHT_TIMESERIES);
installCoverageSloWorkerBindingResolver(() => env.INSIGHT_TIMESERIES);
installFeedCriticalSinkRuntime({
  getDatabase: () =>
    (env as unknown as { INSIGHT_TIMESERIES?: FeedCriticalSinkD1Database }).INSIGHT_TIMESERIES,
  waitUntil: (promise) => waitUntil(promise),
});

export async function scheduled(
  controller: ScheduledController,
  runtimeEnv: { INSIGHT_TIMESERIES: ForwardOnlyD1Database },
  _context: ExecutionContext
): Promise<void> {
  if (await dispatchMigratedCron(controller)) return;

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
  let observations: readonly Omit<FeedPriceObservation, 'registryVersion'>[] = [];
  try {
    snapshot = await collectPythForwardOnlyFeedRegistrySnapshot({
      activeMarketFeedKeys: ACTIVE_MARKET_FEED_KEYS,
      onObservations: (values) => {
        observations = values;
      },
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
  let inserted = 0;
  let replayed = 0;
  for (const observation of observations) {
    const result = await recordFeedPriceObservation(database, {
      ...observation,
      registryVersion: receipt.version,
    });
    if (result === 'inserted') inserted++;
    else replayed++;
  }
  logger.info('forward_only_feed_registry_published', {
    run_id: receipt.runId,
    version: receipt.version,
    row_count: receipt.rowCount,
    excluded_count: receipt.excludedCount,
    provider_count: receipt.providerCount,
    source_snapshot_sha256: receipt.sourceSnapshotSha256,
    canonical_rows_sha256: receipt.canonicalRowsSha256,
    activated: receipt.activated,
    observations_inserted: inserted,
    observations_replayed: replayed,
  });
}

// The cf CLI metadata upload pipeline does not register a named `scheduled`
// function export as a cron handler: the deployed version reports
// handlers=['fetch'] and cron events fail with "Handler does not export a
// scheduled() function" (verified 2027-01-02 via minimal-worker A/B test).
// Cron events only invoke scheduled() when it is a method on the default
// export object. The vinext worker default is a plain object { fetch }, so we
// compose it with our scheduled() and export the combined handler object.
const vinextFetch = (
  vinextWorkerDefault as {
    fetch: (request: Request, env?: unknown, ctx?: unknown) => Promise<Response>;
  }
).fetch.bind(vinextWorkerDefault);

const insightWorkerHandler = {
  fetch: (request: Request, env: unknown, ctx: unknown): Promise<Response> =>
    vinextFetch(request, env, ctx),
  scheduled,
};

export default insightWorkerHandler;
export * from 'vinext/server/fetch-handler';
export { RateLimitDurableObject } from '@/lib/cloudflare/rateLimitDurableObject';
