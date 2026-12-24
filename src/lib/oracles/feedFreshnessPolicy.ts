/** Time values are Unix milliseconds. A source timestamp must describe the
 * source observation, never the time at which the reader fetched it. */
export type FeedSourceType = 'push_oracle' | 'pull_oracle' | 'venue' | 'dex_spot' | 'dex_twap';
export type FeedValueType =
  | 'reference'
  | 'spot'
  | 'mark'
  | 'index'
  | 'predicted'
  | 'settled'
  | 'twap'
  | 'quote';

export interface FeedFreshnessInput {
  nowMs: number;
  observedAtMs: number;
  sourceUpdatedAtMs: number | null;
  ttlMs: number;
  /** null means the caller has no source-age bound for this use. */
  maxSourceAgeMs: number | null;
  sourceType: FeedSourceType;
  valueType: FeedValueType;
  /** An upstream quote or other validity deadline, independent of TTL. */
  validUntilMs?: number | null;
  /** Earliest permitted recheck after a successful unchanged read. */
  nextCheckAtMs?: number | null;
  /** Explicit display-only opt-in when source time is unavailable. */
  allowUnknownSourceTime?: boolean;
}

export interface FeedFreshnessDecision {
  status: 'fresh' | 'stale' | 'unknown';
  sourceAgeMs: number | null;
  reuseUntilMs: number;
  canReuse: boolean;
  shouldCheck: boolean;
}

function assertTime(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid ' + name);
}

/** Evaluate reuse independently of source-specific policy selection. A
 * recheck delay never extends either the TTL or the source/quote deadline. */
export function evaluateFeedFreshness(input: FeedFreshnessInput): FeedFreshnessDecision {
  const { nowMs, observedAtMs, sourceUpdatedAtMs, ttlMs, maxSourceAgeMs } = input;
  assertTime(nowMs, 'nowMs');
  assertTime(observedAtMs, 'observedAtMs');
  assertTime(ttlMs, 'ttlMs');
  if (maxSourceAgeMs !== null) assertTime(maxSourceAgeMs, 'maxSourceAgeMs');
  if (sourceUpdatedAtMs !== null) assertTime(sourceUpdatedAtMs, 'sourceUpdatedAtMs');
  if (input.validUntilMs != null) assertTime(input.validUntilMs, 'validUntilMs');
  if (input.nextCheckAtMs != null) assertTime(input.nextCheckAtMs, 'nextCheckAtMs');
  const ttlDeadline = observedAtMs + ttlMs;
  assertTime(ttlDeadline, 'TTL deadline');
  const sourceDeadline =
    sourceUpdatedAtMs !== null && maxSourceAgeMs !== null
      ? sourceUpdatedAtMs + maxSourceAgeMs
      : Infinity;
  if (sourceDeadline !== Infinity) assertTime(sourceDeadline, 'source deadline');
  const reuseUntilMs = Math.min(ttlDeadline, sourceDeadline, input.validUntilMs ?? Infinity);
  const validClock =
    observedAtMs <= nowMs && (sourceUpdatedAtMs === null || sourceUpdatedAtMs <= observedAtMs);
  const sourceAgeMs = validClock && sourceUpdatedAtMs !== null ? nowMs - sourceUpdatedAtMs : null;
  const status =
    !validClock || sourceAgeMs === null
      ? 'unknown'
      : (maxSourceAgeMs !== null && sourceAgeMs >= maxSourceAgeMs) ||
          (input.validUntilMs != null && nowMs >= input.validUntilMs)
        ? 'stale'
        : 'fresh';
  const canReuse =
    validClock &&
    nowMs < reuseUntilMs &&
    (status === 'fresh' ||
      (status === 'unknown' &&
        sourceUpdatedAtMs === null &&
        input.allowUnknownSourceTime === true));
  const shouldCheck = !canReuse && (input.nextCheckAtMs == null || nowMs >= input.nextCheckAtMs);
  return { status, sourceAgeMs, reuseUntilMs, canReuse, shouldCheck };
}
