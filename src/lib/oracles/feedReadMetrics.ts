/** Fixed dimensions keep per-instance metrics independent of feed/user count. */
export const FEED_METRIC_SOURCE_TYPES = [
  'push_oracle',
  'pull_oracle',
  'venue',
  'dex_spot',
  'dex_twap',
  'unknown',
] as const;
export type FeedMetricSourceType = (typeof FEED_METRIC_SOURCE_TYPES)[number];

export const FEED_READ_OUTCOMES = [
  'hit',
  'loaded',
  'coalesced',
  'deferred',
  'bypassed',
  'error',
] as const;
export type FeedReadOutcome = (typeof FEED_READ_OUTCOMES)[number];

export interface FeedSourceMetrics {
  reads: Record<FeedReadOutcome, number>;
  adapterLoads: number;
  adapterErrors: number;
  durationSamples: number;
  totalDurationMs: number;
  maxDurationMs: number;
}

export type FeedReadMetricsSnapshot = Record<FeedMetricSourceType, FeedSourceMetrics>;

function emptyMetrics(): FeedSourceMetrics {
  return {
    reads: { hit: 0, loaded: 0, coalesced: 0, deferred: 0, bypassed: 0, error: 0 },
    adapterLoads: 0,
    adapterErrors: 0,
    durationSamples: 0,
    totalDurationMs: 0,
    maxDurationMs: 0,
  };
}

function emptySnapshot(): FeedReadMetricsSnapshot {
  return {
    push_oracle: emptyMetrics(),
    pull_oracle: emptyMetrics(),
    venue: emptyMetrics(),
    dex_spot: emptyMetrics(),
    dex_twap: emptyMetrics(),
    unknown: emptyMetrics(),
  };
}

function sourceBucket(sourceType: string): FeedMetricSourceType {
  return (FEED_METRIC_SOURCE_TYPES as readonly string[]).includes(sourceType)
    ? (sourceType as FeedMetricSourceType)
    : 'unknown';
}

function increment(value: number): number {
  return Math.min(Number.MAX_SAFE_INTEGER, value + 1);
}

/**
 * Instance-local aggregates only. Call recordAdapterLoad once per actual adapter loader
 * execution, including failures, and recordRead once per completed consumer
 * read. No identifiers, payloads, storage or network are retained.
 */
export class FeedReadMetrics {
  private counters = emptySnapshot();

  recordRead(sourceType: string, outcome: FeedReadOutcome): void {
    if (!(FEED_READ_OUTCOMES as readonly string[]).includes(outcome)) return;
    const reads = this.counters[sourceBucket(sourceType)].reads;
    reads[outcome] = increment(reads[outcome]);
  }

  recordAdapterLoad(sourceType: string, durationMs: number, success: boolean): void {
    const bucket = this.counters[sourceBucket(sourceType)];
    bucket.adapterLoads = increment(bucket.adapterLoads);
    if (!success) bucket.adapterErrors = increment(bucket.adapterErrors);
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    bucket.durationSamples = increment(bucket.durationSamples);
    bucket.totalDurationMs = Math.min(Number.MAX_SAFE_INTEGER, bucket.totalDurationMs + durationMs);
    bucket.maxDurationMs = Math.max(
      bucket.maxDurationMs,
      Math.min(Number.MAX_SAFE_INTEGER, durationMs)
    );
  }

  snapshot(): FeedReadMetricsSnapshot {
    const result = emptySnapshot();
    for (const source of FEED_METRIC_SOURCE_TYPES) {
      result[source] = { ...this.counters[source], reads: { ...this.counters[source].reads } };
    }
    return result;
  }

  /** Return a detached snapshot and start a new interval synchronously. */
  drain(): FeedReadMetricsSnapshot {
    const result = this.counters;
    this.counters = emptySnapshot();
    return result;
  }
}
