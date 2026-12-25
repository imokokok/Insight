import { OracleProvider, type Blockchain, type PriceData } from '@/types/oracle';

import { getFeedHeartbeatFromCatalog } from './constants/chainlinkCatalogLoader';
import { FeedObservationCache } from './feedObservationCache';
import { FeedReadMetrics } from './feedReadMetrics';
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
  const sourceType =
    request.provider === OracleProvider.CHAINLINK
      ? 'push_oracle'
      : request.provider === OracleProvider.PYTH
        ? 'pull_oracle'
        : 'unknown';
  // Without a catalog heartbeat, use a conservative age bound and avoid reuse.
  const maxSourceAgeMs = heartbeat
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
      (sourceType === 'push_oracle' && !heartbeat) ||
      !request.registryVersionHash
    ) {
      const value = await load(request.signal);
      const result =
        sourceType === 'unknown'
          ? annotateUnknownObservation(value, Date.now(), request.targetBlockNumber)
          : annotateObservation(
              value,
              sourceType,
              Date.now(),
              maxSourceAgeMs,
              request.targetBlockNumber
            );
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
      maxSourceAgeMs,
      request.targetBlockNumber
    );
    metrics.recordRead(sourceType, result.cacheStatus);
    return value;
  } catch (error) {
    if (!deferred) metrics.recordRead(sourceType, 'error');
    throw error;
  } finally {
    reportIfEnabled();
  }
}

function assertTargetBlock(targetBlockNumber: number | undefined, value: PriceData): void {
  if (
    targetBlockNumber !== undefined &&
    value.blockNumber !== undefined &&
    value.blockNumber !== targetBlockNumber
  ) {
    throw new Error('Feed observation block does not match target block');
  }
}

function annotateObservation(
  value: PriceData,
  sourceType: 'push_oracle' | 'pull_oracle',
  observedAtMs: number,
  maxSourceAgeMs: number,
  targetBlockNumber?: number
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
    ...(targetBlockNumber !== undefined ? { blockNumber: targetBlockNumber } : {}),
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
function annotateUnknownObservation(
  value: PriceData,
  observedAtMs: number,
  targetBlockNumber?: number
): PriceData {
  return {
    ...value,
    ...(targetBlockNumber !== undefined ? { blockNumber: targetBlockNumber } : {}),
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
