import type { PriceData } from '@/types/oracle';

export interface FeedSourceTime {
  sourceType: 'push_oracle' | 'pull_oracle';
  sourceUpdatedAtMs: number;
}

// Supported on-chain feeds postdate this epoch. Reject seconds mistakenly
// supplied as milliseconds rather than treating them as a valid old update.
const MIN_FEED_TIME_MS = Date.UTC(2000, 0, 1);

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function validTime(value: unknown, nowMs: number): value is number {
  return positiveInteger(value) && value >= MIN_FEED_TIME_MS && value <= nowMs;
}

function validRound(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9]{1,80}$/.test(value) && BigInt(value) > 0n;
}

/**
 * Extract only timestamps whose units and provenance match the native clients.
 * Chainlink timestamp is the round updatedAt in milliseconds. Pyth publishTime
 * is in seconds. Neither ingestionTimestamp nor dataAge is source evidence.
 */
export function extractFeedSourceTime(price: PriceData, nowMs = Date.now()): FeedSourceTime | null {
  if (
    !price ||
    !positiveInteger(nowMs) ||
    !Number.isFinite(price.price) ||
    price.price <= 0 ||
    (price.dataSource !== undefined && price.dataSource !== 'real') ||
    (price.failureMode !== undefined && price.failureMode !== 'none') ||
    price.metadataFallback === true ||
    price.verification?.type !== 'on-chain'
  )
    return null;

  if (price.provider === 'chainlink') {
    const method = price.verification.method;
    const nativeRound =
      method === 'latestRoundData' ||
      method === 'getMultipleAccounts(base64)+OCR2-Transmissions/owner/pair/heartbeat gates';
    if (
      !nativeRound ||
      !validRound(price.roundId) ||
      !validRound(price.answeredInRound) ||
      BigInt(price.answeredInRound) < BigInt(price.roundId) ||
      !validTime(price.timestamp, nowMs)
    ) {
      return null;
    }
    const sourceSeconds = price.verification.sourceTimestamp;
    if (
      sourceSeconds !== undefined &&
      (!positiveInteger(sourceSeconds) || sourceSeconds !== Math.floor(price.timestamp / 1000))
    ) {
      return null;
    }
    return { sourceType: 'push_oracle', sourceUpdatedAtMs: price.timestamp };
  }

  if (price.provider === 'pyth') {
    const method = price.verification.method;
    const nativePublish =
      method === 'getPriceUnsafe(bytes32)+freshness-and-confidence-gates' ||
      method === 'getMultipleAccounts(base64)+PriceUpdateV2+PDA/owner/feed/freshness gates';
    if (
      !nativePublish ||
      price.dataSource !== 'real' ||
      !price.feedId ||
      !positiveInteger(price.publishTime)
    )
      return null;
    const timestampMs = price.publishTime * 1000;
    if (
      !validTime(timestampMs, nowMs) ||
      price.timestamp !== timestampMs ||
      price.verification.sourceTimestamp !== price.publishTime
    )
      return null;
    return { sourceType: 'pull_oracle', sourceUpdatedAtMs: timestampMs };
  }

  // RedStone reviewed Push on-chain path only (never the unregistered gateway).
  // updatedAt is whole epoch seconds from AggregatorV3.latestRoundData at the
  // pinned aggregator contract verified by readRedstonePushAggregator.
  if (price.provider === 'redstone') {
    if (
      price.source !== 'redstone-push-onchain' ||
      price.verification.method !== 'aggregator-v3-latestRoundData' ||
      !validRound(price.roundId) ||
      !validRound(price.answeredInRound) ||
      BigInt(price.answeredInRound) < BigInt(price.roundId) ||
      !validTime(price.timestamp, nowMs) ||
      price.timestamp % 1000 !== 0
    ) {
      return null;
    }
    const sourceSeconds = price.verification.sourceTimestamp;
    if (sourceSeconds !== price.timestamp / 1000) return null;
    return { sourceType: 'push_oracle', sourceUpdatedAtMs: price.timestamp };
  }

  // API3 dAPI readDataFeed returns on-chain updatedAt (uint32 seconds) on the
  // registered proxy contract. Fallback decimals/metadata paths are already
  // rejected by the shared dataSource/metadataFallback/failureMode guards above.
  if (price.provider === 'api3') {
    if (
      price.verification.method !== 'readDataFeed' ||
      !validTime(price.timestamp, nowMs) ||
      price.timestamp % 1000 !== 0 ||
      typeof price.dapiName !== 'string' ||
      !price.dapiName
    ) {
      return null;
    }
    const sourceSeconds = price.verification.sourceTimestamp;
    if (sourceSeconds !== price.timestamp / 1000) return null;
    return { sourceType: 'push_oracle', sourceUpdatedAtMs: price.timestamp };
  }

  return null;
}
