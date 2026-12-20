import {
  type parseHypercoreSpot,
  readHypercoreNamedSpot,
  type HypercoreSpotCandidate,
} from './hypercoreMarketData.ts';

type SpotSnapshot = ReturnType<typeof parseHypercoreSpot>;
export type SpotDepthSide = 'buy' | 'sell';

/**
 * Estimate the cost or proceeds of consuming the visible levels of a spot book.
 * Sizes are in base units and amounts in quote units. Fees, hidden liquidity,
 * price changes and execution are outside this snapshot estimate.
 */
export function estimateHypercoreSpotDepth(
  snapshot: SpotSnapshot,
  side: SpotDepthSide,
  baseSize: number
) {
  if (!Number.isFinite(baseSize) || baseSize <= 0 || (side !== 'buy' && side !== 'sell')) {
    throw new Error('HYPERCORE_DEPTH_INPUT_INVALID');
  }
  const levels = side === 'buy' ? snapshot.asks : snapshot.bids;
  if (!levels.length) throw new Error('HYPERCORE_DEPTH_EMPTY');

  let remaining = baseSize;
  let quoteAmount = 0;
  let previousPrice: number | null = null;
  let bestPrice: number | null = null;
  let visibleBase = 0;
  for (const level of levels) {
    const price = Number(level.px);
    const size = Number(level.sz);
    if (
      !Number.isFinite(price) ||
      !Number.isFinite(size) ||
      price <= 0 ||
      size <= 0 ||
      (previousPrice !== null && (side === 'buy' ? price < previousPrice : price > previousPrice))
    ) {
      throw new Error('HYPERCORE_DEPTH_LEVEL_INVALID');
    }
    bestPrice ??= price;
    previousPrice = price;
    visibleBase += size;
    const taken = Math.min(remaining, size);
    quoteAmount += taken * price;
    remaining = Math.max(0, remaining - taken);
  }
  if (!Number.isFinite(quoteAmount) || !Number.isFinite(visibleBase)) {
    throw new Error('HYPERCORE_DEPTH_RANGE_INVALID');
  }
  const filledBase = baseSize - remaining;
  const averagePrice = filledBase > 0 ? quoteAmount / filledBase : null;
  const impactBps =
    averagePrice === null || bestPrice === null
      ? null
      : ((side === 'buy' ? averagePrice - bestPrice : bestPrice - averagePrice) / bestPrice) *
        10_000;
  return {
    pairIndex: snapshot.pairIndex,
    coin: snapshot.coin,
    baseTokenIndex: snapshot.baseTokenIndex,
    quoteTokenIndex: snapshot.quoteTokenIndex,
    baseTokenName: snapshot.baseTokenName,
    quoteTokenName: snapshot.quoteTokenName,
    observedAt: snapshot.observedAt,
    side,
    requestedBase: baseSize,
    filledBase,
    unfilledBase: remaining,
    visibleBase,
    quoteAmount,
    averagePrice,
    bestPrice,
    impactBps,
    fullyCovered: remaining === 0,
  };
}

/** Read one public book and estimate visible depth without submitting an order. */
export async function previewHypercoreSpotDepth(
  asset: HypercoreSpotCandidate,
  side: SpotDepthSide,
  baseSize: number,
  fetcher: typeof fetch = fetch
) {
  if (!Number.isFinite(baseSize) || baseSize <= 0 || (side !== 'buy' && side !== 'sell')) {
    throw new Error('HYPERCORE_DEPTH_INPUT_INVALID');
  }
  const snapshot = await readHypercoreNamedSpot(asset, fetcher);
  return {
    ...estimateHypercoreSpotDepth(snapshot, side, baseSize),
    retrievedAt: snapshot.retrievedAt,
  };
}
