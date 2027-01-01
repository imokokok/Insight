import { isCrossRequestPromiseError } from '@/lib/utils/inFlightPromise';

import {
  evaluateFeedFreshness,
  type FeedFreshnessDecision,
  type FeedSourceType,
  type FeedValueType,
} from './feedFreshnessPolicy';

export interface FeedObservationCacheOptions {
  maxEntries?: number;
  maxPending?: number;
  now?: () => number;
}

export interface FeedObservationRequest<T> {
  /** Complete source/network/identity/semantics/parameter key, supplied by caller. */
  key: string;
  sourceType: FeedSourceType;
  valueType: FeedValueType;
  ttlMs: number;
  maxSourceAgeMs: number | null;
  unchangedRecheckMs?: number;
  bypass?: boolean;
  signal?: AbortSignal;
  load: (signal?: AbortSignal) => Promise<T>;
  /** Return null unless this is a verified source observation timestamp. */
  sourceUpdatedAtMs: (value: T) => number | null;
  validUntilMs?: (value: T) => number | null;
}

export interface FeedObservationResult<T> {
  value: T;
  decision: FeedFreshnessDecision;
  observedAtMs: number;
  lastCheckedAtMs: number;
  nextCheckAtMs: number | null;
  cacheStatus: 'hit' | 'loaded' | 'coalesced' | 'bypassed' | 'deferred';
}

interface Entry<T> {
  value: T;
  sourceUpdatedAtMs: number | null;
  validUntilMs: number | null;
  observedAtMs: number;
  nextCheckAtMs: number | null;
}

function positiveLimit(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('Invalid ' + name);
  return value;
}

/**
 * Instance-local, bounded cache of public observations. A deferred result is
 * diagnostic only and must not be used as a fresh read when canReuse is false.
 * Signals and explicit bypasses never share a pending request or stored value.
 */
export class FeedObservationCache<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private readonly pending = new Map<string, Promise<FeedObservationResult<T>>>();
  private activeLoads = 0;
  private readonly maxEntries: number;
  private readonly maxPending: number;
  private readonly now: () => number;

  constructor(options: FeedObservationCacheOptions = {}) {
    this.maxEntries = positiveLimit(options.maxEntries ?? 128, 'maxEntries');
    this.maxPending = positiveLimit(options.maxPending ?? 64, 'maxPending');
    this.now = options.now ?? (() => Date.now());
  }

  private decision(entry: Entry<T>, request: FeedObservationRequest<T>, nowMs: number) {
    return evaluateFeedFreshness({
      nowMs,
      observedAtMs: entry.observedAtMs,
      sourceUpdatedAtMs: entry.sourceUpdatedAtMs,
      validUntilMs: entry.validUntilMs,
      nextCheckAtMs: entry.nextCheckAtMs,
      ttlMs: request.ttlMs,
      maxSourceAgeMs: request.maxSourceAgeMs,
      sourceType: request.sourceType,
      valueType: request.valueType,
    });
  }

  private result(
    entry: Entry<T>,
    request: FeedObservationRequest<T>,
    nowMs: number,
    cacheStatus: FeedObservationResult<T>['cacheStatus']
  ): FeedObservationResult<T> {
    return {
      value: entry.value,
      decision: this.decision(entry, request, nowMs),
      observedAtMs: entry.observedAtMs,
      lastCheckedAtMs: entry.observedAtMs,
      nextCheckAtMs: entry.nextCheckAtMs,
      cacheStatus,
    };
  }

  async read(request: FeedObservationRequest<T>): Promise<FeedObservationResult<T>> {
    if (!request.key || request.key.length > 2048) throw new Error('Invalid feed cache key');
    if (request.unchangedRecheckMs != null) {
      if (!Number.isSafeInteger(request.unchangedRecheckMs) || request.unchangedRecheckMs < 0)
        throw new Error('Invalid unchangedRecheckMs');
    }
    if (request.signal?.aborted) throw new Error('Feed read aborted');
    const key = JSON.stringify([request.sourceType, request.valueType, request.key]);
    const bypass = request.bypass === true || request.signal != null;
    const previous = bypass ? undefined : this.entries.get(key);
    if (previous) {
      const nowMs = this.now();
      const decision = this.decision(previous, request, nowMs);
      // Refresh LRU order on access.
      this.entries.delete(key);
      this.entries.set(key, previous);
      if (decision.canReuse) return this.result(previous, request, nowMs, 'hit');
      if (!decision.shouldCheck) return this.result(previous, request, nowMs, 'deferred');
    }
    if (!bypass) {
      const inflight = this.pending.get(key);
      if (inflight) {
        try {
          const result = await inflight;
          // Each caller can have different age and TTL requirements.
          const entry: Entry<T> = {
            value: result.value,
            sourceUpdatedAtMs: request.sourceUpdatedAtMs(result.value),
            validUntilMs: request.validUntilMs?.(result.value) ?? null,
            observedAtMs: result.observedAtMs,
            nextCheckAtMs: result.nextCheckAtMs,
          };
          return this.result(entry, request, this.now(), 'coalesced');
        } catch (error) {
          // A promise stranded by an ended Worker request can never settle, so
          // its finally never released the load slot; release it here and
          // continue with a fresh load in this request.
          if (!isCrossRequestPromiseError(error)) throw error;
          if (this.pending.get(key) === inflight) this.pending.delete(key);
          this.activeLoads = Math.max(0, this.activeLoads - 1);
        }
      }
    }
    if (this.activeLoads >= this.maxPending) throw new Error('Feed observation capacity exceeded');
    this.activeLoads++;
    const load = Promise.resolve()
      .then(() => request.load(request.signal))
      .then((value) => {
        const observedAtMs = this.now();
        const sourceUpdatedAtMs = request.sourceUpdatedAtMs(value);
        const unchanged =
          previous?.sourceUpdatedAtMs != null && previous.sourceUpdatedAtMs === sourceUpdatedAtMs;
        const nextCheckAtMs =
          !bypass &&
          sourceUpdatedAtMs !== null &&
          request.unchangedRecheckMs &&
          (unchanged ||
            (request.maxSourceAgeMs !== null &&
              observedAtMs - sourceUpdatedAtMs >= request.maxSourceAgeMs))
            ? observedAtMs + request.unchangedRecheckMs
            : null;
        const entry: Entry<T> = {
          value,
          sourceUpdatedAtMs,
          observedAtMs,
          nextCheckAtMs,
          validUntilMs: request.validUntilMs?.(value) ?? null,
        };
        const result = this.result(entry, request, observedAtMs, bypass ? 'bypassed' : 'loaded');
        // Unknown or implausible source timestamps never populate the cache.
        if (!bypass && result.decision.sourceAgeMs !== null) {
          this.entries.delete(key);
          this.entries.set(key, entry);
          while (this.entries.size > this.maxEntries) {
            const oldest = this.entries.keys().next().value;
            if (oldest === undefined) break;
            this.entries.delete(oldest);
          }
        }
        return result;
      })
      .finally(() => {
        this.activeLoads--;
        if (!bypass) this.pending.delete(key);
      });
    if (!bypass) this.pending.set(key, load);
    return load;
  }
}
