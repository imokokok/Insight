import { OracleProvider, type Blockchain, type PriceData } from '@/types/oracle';

import { getFeedHeartbeatFromCatalog } from './constants/chainlinkCatalogLoader';
import { FeedObservationCache } from './feedObservationCache';
import { FeedReadMetrics } from './feedReadMetrics';
import { extractFeedSourceTime } from './feedSourceTime';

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
      // Every provider must agree with the Registry row that authorised this
      // read. API-style verification records carry a display name in
      // contractAddress, so only on-chain EVM addresses are compared there;
      // the native source ID check covers all providers that expose one.
      const verification = value.verification;
      const strictAddressProvider =
        request.provider === OracleProvider.CHAINLINK || request.provider === OracleProvider.PYTH;
      if (
        verification &&
        (strictAddressProvider ||
          (verification.type === 'on-chain' &&
            isEvmAddress(verification.contractAddress) &&
            isEvmAddress(request.feedAddress))) &&
        (!sameFeedAddress(verification.contractAddress, request.feedAddress) ||
          verification.chainId !== request.chainId)
      ) {
        throw new Error('Feed identity does not match registry');
      }
      const sourceId =
        value.feedId ??
        value.priceId ??
        value.dapiName ??
        verification?.feedHash ??
        verification?.assetId;
      if (
        request.registeredSourceId &&
        sourceId &&
        normalizeFeedId(sourceId) !== normalizeFeedId(request.registeredSourceId)
      ) {
        throw new Error('Feed source ID does not match registry');
      }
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
          ? value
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
    throw error;
  } finally {
    reportIfEnabled();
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

function isEvmAddress(value: string): boolean {
  return /^0x[0-9a-fA-F]{40}$/.test(value);
}

function sameFeedAddress(left: string, right: string): boolean {
  return /^0x[0-9a-fA-F]+$/.test(left) && /^0x[0-9a-fA-F]+$/.test(right)
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function normalizeFeedId(value: string): string {
  return value.replace(/^0x/i, '').toLowerCase();
}
