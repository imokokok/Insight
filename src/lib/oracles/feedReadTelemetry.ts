/**
 * Instance-local observability for fail-closed rejections in the shared public
 * feed read layer (architecture §13: identity rotation, block mismatch, stale
 * observation and unknown-source-time bypass must be queryable and alertable,
 * not only countable).
 *
 * Cardinality is fixed: provider is bucketed to the 13 OracleProvider values
 * plus `other`, and reason is a closed union. A bounded ring buffer keeps the
 * latest 100 rejection events for operator inspection (never for business
 * logic). Critical identity/block rejections are also persisted cross-isolate
 * in D1 via feedCriticalEventSink (Workers Logs head sampling drops most warn
 * events, so logs alone are not a complete alert channel).
 */
import { OracleProvider } from '@/types/oracle';

import { scheduleFeedCriticalRejectionPersistence } from './feedCriticalEventSink';

export const FEED_READ_REJECTION_REASONS = [
  'identity_mismatch',
  'block_mismatch',
  'registry_expired',
  'stale_observation',
  'read_aborted',
  'upstream_error',
  'unknown_source_time_bypass',
] as const;
export type FeedReadRejectionReason = (typeof FEED_READ_REJECTION_REASONS)[number];

/** Reasons that represent an actual rejected read (not an uncached bypass). */
export type FeedReadFailureReason = Exclude<FeedReadRejectionReason, 'unknown_source_time_bypass'>;

const KNOWN_PROVIDERS = new Set<string>(Object.values(OracleProvider));
const HIGH_SEVERITY_REASONS = new Set<FeedReadRejectionReason>([
  'identity_mismatch',
  'block_mismatch',
]);
const WARN_INTERVAL_MS = 60_000;
const MAX_RECENT_REJECTIONS = 100;

export interface FeedReadRejectionEvent {
  atMs: number;
  atIso: string;
  provider: string;
  reason: FeedReadFailureReason;
  chainId?: number;
  feedSymbol?: string;
  feedAddress?: string;
  message: string;
}

export interface FeedReadTelemetrySnapshot {
  scope: 'instance-local';
  startedAtMs: number;
  totalRejections: number;
  rejectionsByReason: Record<FeedReadRejectionReason, number>;
  rejectionsByProvider: Record<string, Record<FeedReadRejectionReason, number>>;
  lastUnknownSourceTimeBypassAtMs: number | null;
  recentRejections: FeedReadRejectionEvent[];
}

const providerKeys = [...Object.values(OracleProvider), 'other'];

function emptyReasonCounts(): Record<FeedReadRejectionReason, number> {
  return {
    identity_mismatch: 0,
    block_mismatch: 0,
    registry_expired: 0,
    stale_observation: 0,
    read_aborted: 0,
    upstream_error: 0,
    unknown_source_time_bypass: 0,
  };
}

let startedAtMs = Date.now();
let byReason = emptyReasonCounts();
let byProvider = emptyByProvider();
let lastUnknownBypassAtMs: number | null = null;
let recentRejections: FeedReadRejectionEvent[] = [];
let lastWarnAtMs = new Map<string, number>();

function emptyByProvider(): Record<string, Record<FeedReadRejectionReason, number>> {
  const result: Record<string, Record<FeedReadRejectionReason, number>> = {};
  for (const provider of providerKeys) result[provider] = emptyReasonCounts();
  return result;
}

function providerBucket(provider: string): string {
  return KNOWN_PROVIDERS.has(provider) ? provider : 'other';
}

function increment(value: number): number {
  return Math.min(Number.MAX_SAFE_INTEGER, value + 1);
}

export function classifyFeedReadFailure(error: unknown): FeedReadFailureReason {
  const message = error instanceof Error ? error.message : String(error);
  if (
    message.includes('Feed source ID does not match registry') ||
    message.includes('Feed identity does not match registry')
  ) {
    return 'identity_mismatch';
  }
  if (message.includes('Feed observation block does not match target block')) {
    return 'block_mismatch';
  }
  if (message.includes('Feed registry snapshot expired')) return 'registry_expired';
  if (message.includes('Feed observation is stale')) return 'stale_observation';
  if (message.includes('Feed read aborted')) return 'read_aborted';
  return 'upstream_error';
}

function bounded(value: string | undefined, maxLength: number): string | undefined {
  return typeof value === 'string' ? value.slice(0, maxLength) : undefined;
}

export function recordFeedReadFailure(input: {
  provider: string;
  error: unknown;
  chainId?: number;
  feedSymbol?: string;
  feedAddress?: string;
}): FeedReadFailureReason {
  const reason = classifyFeedReadFailure(input.error);
  const provider = providerBucket(input.provider);
  byReason[reason] = increment(byReason[reason]);
  byProvider[provider][reason] = increment(byProvider[provider][reason]);

  const now = Date.now();
  const event: FeedReadRejectionEvent = {
    atMs: now,
    atIso: new Date(now).toISOString(),
    provider,
    reason,
    ...(input.chainId !== undefined ? { chainId: input.chainId } : {}),
    ...(bounded(input.feedSymbol, 64) !== undefined
      ? { feedSymbol: bounded(input.feedSymbol, 64) }
      : {}),
    ...(bounded(input.feedAddress, 80) !== undefined
      ? { feedAddress: bounded(input.feedAddress, 80) }
      : {}),
    message: (input.error instanceof Error ? input.error.message : String(input.error)).slice(
      0,
      200
    ),
  };
  recentRejections = [...recentRejections, event].slice(-MAX_RECENT_REJECTIONS);

  if (HIGH_SEVERITY_REASONS.has(reason)) {
    scheduleFeedCriticalRejectionPersistence({
      provider,
      reason,
      atMs: now,
      ...(bounded(input.feedSymbol, 64) !== undefined
        ? { feedSymbol: bounded(input.feedSymbol, 64) }
        : {}),
      ...(bounded(input.feedAddress, 80) !== undefined
        ? { feedAddress: bounded(input.feedAddress, 80) }
        : {}),
    });
    const warnKey = `${provider}:${reason}`;
    const lastWarn = lastWarnAtMs.get(warnKey) ?? -Infinity;
    if (now - lastWarn >= WARN_INTERVAL_MS) {
      lastWarnAtMs.set(warnKey, now);
      // Best-effort local log signal (Workers Logs sampling may drop invocations);
      // durable cross-isolate evidence lives in feed_read_critical_events.
      console.warn(
        JSON.stringify({
          event: 'feed_read_rejection',
          severity: 'critical',
          alertable: true,
          ...event,
        })
      );
    }
  }
  return reason;
}

export function recordUnknownSourceTimeBypass(providerInput: string): void {
  const provider = providerBucket(providerInput);
  byReason.unknown_source_time_bypass = increment(byReason.unknown_source_time_bypass);
  byProvider[provider].unknown_source_time_bypass = increment(
    byProvider[provider].unknown_source_time_bypass
  );
  lastUnknownBypassAtMs = Date.now();
}

/** Non-destructive snapshot for ops endpoints (never drains counters). */
export function getFeedReadTelemetrySnapshot(): FeedReadTelemetrySnapshot {
  const copyProvider: Record<string, Record<FeedReadRejectionReason, number>> = {};
  for (const key of providerKeys) copyProvider[key] = { ...byProvider[key] };
  return {
    scope: 'instance-local',
    startedAtMs,
    totalRejections:
      byReason.identity_mismatch +
      byReason.block_mismatch +
      byReason.registry_expired +
      byReason.stale_observation +
      byReason.read_aborted +
      byReason.upstream_error,
    rejectionsByReason: { ...byReason },
    rejectionsByProvider: copyProvider,
    lastUnknownSourceTimeBypassAtMs: lastUnknownBypassAtMs,
    recentRejections: recentRejections.map((entry) => ({ ...entry })),
  };
}

/** Test-only reset of process-local state. */
export function resetFeedReadTelemetryForTests(): void {
  startedAtMs = Date.now();
  byReason = emptyReasonCounts();
  byProvider = emptyByProvider();
  lastUnknownBypassAtMs = null;
  recentRejections = [];
  lastWarnAtMs = new Map();
}
