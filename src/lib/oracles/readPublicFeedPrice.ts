import { OracleProvider, type Blockchain, type PriceData } from '@/types/oracle';

import { API3_MAX_DATA_AGE_SECONDS } from './constants/api3Health';
import { getFeedHeartbeatFromCatalog } from './constants/chainlinkCatalogLoader';
import {
  findReviewedRedstonePushFeedBySymbol,
  redstonePushMaxAgeSeconds,
} from './constants/reviewedRedstonePushFeedCatalog';
import {
  findReviewedSupraPushFeed,
  isSupraPushMetadata,
} from './constants/reviewedSupraPushFeedCatalog';
import { FeedObservationCache } from './feedObservationCache';
import { FeedReadMetrics } from './feedReadMetrics';
import { recordFeedReadFailure, recordUnknownSourceTimeBypass } from './feedReadTelemetry';
import { extractFeedSourceTime } from './feedSourceTime';
import {
  type RegisteredFeedIdentity,
  verifyRegisteredPriceIdentity,
} from './utils/feedIdentityVerification';

const observations = new FeedObservationCache<PriceData>();
const metrics = new FeedReadMetrics();
let lastReportAtMs = 0;

export interface PublicFeedPriceRequest {
  provider: OracleProvider;
  chain: Blockchain;
  chainId: number;
  feedSymbol: string;
  feedAddress: string;
  feedDecimals: number;
  registeredSourceId?: string;
  /** Registry row metadata used to verify native identity across all providers. */
  registeredMetadata?: Record<string, unknown> | null;
  /** Target chain block for same-block lending reads (architecture §88). */
  targetBlockNumber?: number;
  registryVersionHash: string | null;
  freshnessDeadlineMs: number | null;
  bypass?: boolean;
  signal?: AbortSignal;
  load: (signal?: AbortSignal) => Promise<PriceData>;
}

/** Instance-local counts; consumers can export these to their existing telemetry. */
export function getFeedReadMetricsSnapshot() {
  return metrics.snapshot();
}

function reportIfEnabled(): void {
  const now = Date.now();
  if (process.env.FEED_READ_METRICS_LOGGING !== 'true' || now - lastReportAtMs < 60_000) return;
  lastReportAtMs = now;
  // Emit a bounded structured event even when the production logger suppresses info.
  // The first read in a new isolate is included so short-lived isolates are observable.
  // eslint-disable-next-line no-console
  console.info(
    JSON.stringify({
      event: 'feed_read_interval',
      at: new Date(now).toISOString(),
      metrics: metrics.drain(),
    })
  );
}

/** Read registered public reference prices. User positions and quotes do not use this cache. */
export async function readPublicFeedPrice(request: PublicFeedPriceRequest): Promise<PriceData> {
  const heartbeat =
    request.provider === OracleProvider.CHAINLINK
      ? getFeedHeartbeatFromCatalog(request.feedSymbol.split('/')[0], request.chainId)
      : null;
  const redstonePushFeed =
    request.provider === OracleProvider.REDSTONE
      ? findReviewedRedstonePushFeedBySymbol(request.feedSymbol)
      : null;
  const supraPushFeed =
    request.provider === OracleProvider.SUPRA
      ? findReviewedSupraPushFeed(request.feedSymbol, request.chainId)
      : null;
  const isSupraPush = supraPushFeed !== null && isSupraPushMetadata(request.registeredMetadata);
  const sourceType =
    request.provider === OracleProvider.CHAINLINK ||
    request.provider === OracleProvider.API3 ||
    isSupraPush ||
    (request.provider === OracleProvider.REDSTONE && redstonePushFeed !== null)
      ? 'push_oracle'
      : request.provider === OracleProvider.PYTH
        ? 'pull_oracle'
        : 'unknown';
  const metadataMaxAgeSeconds = request.registeredMetadata?.maxAgeSeconds;
  const configuredMaxAgeMs =
    typeof metadataMaxAgeSeconds === 'number' &&
    Number.isSafeInteger(metadataMaxAgeSeconds) &&
    metadataMaxAgeSeconds > 0
      ? metadataMaxAgeSeconds * 1000
      : null;
  // Source-age bounds come from each source's verified update/heartbeat policy;
  // cache TTL never extends them (evaluateFeedFreshness enforces min(TTL, age)).
  const maxSourceAgeMs =
    request.provider === OracleProvider.REDSTONE && redstonePushFeed
      ? (configuredMaxAgeMs ?? redstonePushMaxAgeSeconds(redstonePushFeed) * 1000)
      : isSupraPush && supraPushFeed
        ? (configuredMaxAgeMs ?? supraPushFeed.maxAgeSeconds * 1000)
        : request.provider === OracleProvider.API3
          ? (configuredMaxAgeMs ?? API3_MAX_DATA_AGE_SECONDS * 1000)
          : heartbeat
            ? Math.max(300, heartbeat * 2) * 1000
            : sourceType === 'push_oracle'
              ? 300_000
              : 15_000;
  const load = async (signal?: AbortSignal) => {
    const started = performance.now();
    try {
      const value = await request.load(signal);
      if (request.freshnessDeadlineMs !== null && Date.now() >= request.freshnessDeadlineMs) {
        throw new Error('Feed registry snapshot expired');
      }
      // Every provider must prove the exact identity of the active Registry
      // row that authorised this read. No provider-specific bypass and no
      // silent pass when an adapter omits its native source ID.
      verifyRegisteredPriceIdentity(
        {
          provider: request.provider,
          chainId: request.chainId,
          feedSymbol: request.feedSymbol,
          feedAddress: request.feedAddress,
          feedDecimals: request.feedDecimals,
          registeredSourceId: request.registeredSourceId,
          metadata: request.registeredMetadata,
        } satisfies RegisteredFeedIdentity,
        value
      );
      assertTargetBlock(request.targetBlockNumber, value);
      metrics.recordAdapterLoad(sourceType, performance.now() - started, true);
      return value;
    } catch (error) {
      metrics.recordAdapterLoad(sourceType, performance.now() - started, false);
      throw error;
    }
  };
  let deferred = false;
  try {
    if (request.signal?.aborted) throw new Error('Feed read aborted');
    if (request.freshnessDeadlineMs !== null && Date.now() >= request.freshnessDeadlineMs) {
      throw new Error('Feed registry snapshot expired');
    }
    if (
      request.bypass ||
      sourceType === 'unknown' ||
      (request.provider === OracleProvider.CHAINLINK &&
        sourceType === 'push_oracle' &&
        !heartbeat) ||
      !request.registryVersionHash
    ) {
      if (sourceType === 'unknown') recordUnknownSourceTimeBypass(request.provider);
      const value = await load(request.signal);
      const result =
        sourceType === 'unknown'
          ? annotateUnknownObservation(value, Date.now())
          : annotateObservation(value, sourceType, Date.now(), maxSourceAgeMs);
      metrics.recordRead(sourceType, 'bypassed');
      return result;
    }
    const promise = observations.read({
      key: JSON.stringify([
        request.provider,
        request.chain,
        request.chainId,
        request.feedSymbol,
        request.feedAddress,
        request.registeredSourceId ?? null,
        request.feedDecimals,
        request.targetBlockNumber ?? null,
        request.registryVersionHash,
      ]),
      sourceType,
      valueType: 'reference',
      ttlMs: sourceType === 'push_oracle' ? 15_000 : 5_000,
      maxSourceAgeMs,
      unchangedRecheckMs: 5_000,
      validUntilMs: () => request.freshnessDeadlineMs,
      sourceUpdatedAtMs: (price) => {
        const time = extractFeedSourceTime(price);
        return time?.sourceType === sourceType ? time.sourceUpdatedAtMs : null;
      },
      // The shared load has its own deadline. One caller's cancellation only
      // stops that caller waiting; it cannot cancel another caller's read.
      // Chainlink's client budgets 30s to iterate all RPC fallback endpoints;
      // a shorter shared deadline would abort before a secondary endpoint is
      // ever tried when the first one hangs.
      load: () => load(AbortSignal.timeout(30_000)),
    });
    const result = request.signal ? await waitForRead(promise, request.signal) : await promise;
    if (result.cacheStatus === 'deferred' || result.decision.status === 'stale') {
      deferred = true;
      metrics.recordRead(sourceType, 'deferred');
      throw new Error('Feed observation is stale');
    }
    if (request.freshnessDeadlineMs !== null && Date.now() >= request.freshnessDeadlineMs) {
      throw new Error('Feed registry snapshot expired');
    }
    const value = annotateObservation(
      result.value,
      sourceType,
      result.observedAtMs,
      maxSourceAgeMs
    );
    metrics.recordRead(sourceType, result.cacheStatus);
    return value;
  } catch (error) {
    if (!deferred) metrics.recordRead(sourceType, 'error');
    recordFeedReadFailure({
      provider: request.provider,
      error,
      chainId: request.chainId,
      feedSymbol: request.feedSymbol,
      feedAddress: request.feedAddress,
    });
    throw error;
  } finally {
    reportIfEnabled();
  }
}

function assertTargetBlock(targetBlockNumber: number | undefined, value: PriceData): void {
  if (targetBlockNumber === undefined) return;
  // A same-block read (architecture §88) must be attested by the adapter's
  // actual RPC block, never stamped from the requested block. Otherwise an
  // adapter that ignores `blockTag` would manufacture a false same-block proof.
  if (value.blockNumber !== targetBlockNumber) {
    throw new Error('Feed observation block does not match target block');
  }
}

function annotateObservation(
  value: PriceData,
  sourceType: 'push_oracle' | 'pull_oracle',
  observedAtMs: number,
  maxSourceAgeMs: number
): PriceData {
  const nowMs = Date.now();
  const sourceTime = extractFeedSourceTime(value, nowMs);
  const sourceUpdatedAtMs =
    sourceTime?.sourceType === sourceType && sourceTime.sourceUpdatedAtMs <= observedAtMs
      ? sourceTime.sourceUpdatedAtMs
      : null;
  if (sourceUpdatedAtMs !== null && nowMs - sourceUpdatedAtMs >= maxSourceAgeMs) {
    throw new Error('Feed observation is stale');
  }
  return {
    ...value,
    feedObservation: {
      sourceType,
      sourceUpdatedAtMs,
      observedAtMs,
      status: sourceUpdatedAtMs === null ? 'unknown' : 'fresh',
    },
  };
}

/**
 * Providers without a verified source-time contract still receive the unified
 * observation envelope (architecture §89), marked unknown so downstream
 * consumers can never mistake ingestion time for source update time.
 */
function annotateUnknownObservation(value: PriceData, observedAtMs: number): PriceData {
  return {
    ...value,
    feedObservation: {
      sourceType: 'unknown',
      sourceUpdatedAtMs: null,
      observedAtMs,
      status: 'unknown',
    },
  };
}

function waitForRead<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('Feed read aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      reject(new Error('Feed read aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}
