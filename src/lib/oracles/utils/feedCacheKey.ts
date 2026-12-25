import { type OracleProvider } from '@/types/oracle';

/**
 * Identity-scoped cache key for public oracle observations (architecture §11).
 *
 * Every key must pin the exact source identity, network, native feed/contract
 * ID, data type and any parameter that changes the value. Symbol-only keys
 * (`price:${symbol}`) are forbidden: a Registry row rotation, a move between
 * contracts or a different pool would otherwise reuse a stale observation
 * from the previous identity within the TTL.
 */
export interface FeedCacheIdentity {
  provider: OracleProvider | string;
  /** Network/chain identifier, including 0 for chain-agnostic sources. */
  networkId: string | number;
  /** Native feed ID, contract/pool address, signal ID or pair index. */
  nativeFeedId: string | number | null | undefined;
  valueType: string;
  /** Additional value-changing parameters (interval, direction, quote, ...). */
  params?: readonly (string | number | boolean | null | undefined)[];
}

export function feedCacheKey(identity: FeedCacheIdentity): string {
  if (!identity.provider || !identity.valueType) {
    throw new Error('Feed cache key requires provider and valueType');
  }
  if (
    identity.nativeFeedId === undefined ||
    identity.nativeFeedId === null ||
    identity.nativeFeedId === ''
  ) {
    throw new Error('Feed cache key requires a resolved native feed identity');
  }
  return JSON.stringify([
    identity.provider,
    String(identity.networkId),
    String(identity.nativeFeedId).toLowerCase(),
    identity.valueType,
    ...(identity.params ?? []),
  ]);
}

/**
 * True only when a timestamp is a verified source observation time, never an
 * ingestion time or an estimated fallback. Unknown-time observations must not
 * populate caches whose TTL starts at ingestion (architecture §13).
 */
export function hasCacheableSourceTime(timestampMs: unknown, nowMs = Date.now()): boolean {
  return (
    typeof timestampMs === 'number' &&
    Number.isSafeInteger(timestampMs) &&
    timestampMs >= Date.UTC(2000, 0, 1) &&
    timestampMs <= nowMs
  );
}
