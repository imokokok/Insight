import {
  fetchKalshiRealtimeQuoteSnapshots,
  isKalshiRealtimeQuoteFresh,
  type KalshiRealtimeQuoteSnapshot,
} from './kalshiRealtime';

import type { assessMultiOutcomeMarket } from './multiOutcomeAssessment';

type Assessment = Awaited<ReturnType<typeof assessMultiOutcomeMarket>>;
type AssessmentWithRealtimeEvidence = Assessment & {
  kalshiRestRetrievedAt?: string;
  kalshiWebSocketRetrievedAt?: string;
};
type Candidate = Record<string, unknown>;
type Check = { id: string; status: 'pass' | 'caution' | 'block'; detail: string };

export type KalshiMultiOutcomeRealtimeDependencies = {
  fetchQuoteSnapshots?: (tickers: string[]) => Promise<Map<string, KalshiRealtimeQuoteSnapshot>>;
  now?: () => number;
};

const MAX_GROUP_QUOTE_AGE_MS = 30_000;
const REALTIME_QUOTE_SOURCE = 'kalshi-orderbook-websocket-snapshot';
const QUOTE_REASONS = new Set([
  'one or more outcome quotes are stale',
  'quote timestamps are unavailable for one or more candidates',
  'one or more candidate quotes are missing or inconsistent',
  'one or more candidate spreads are wide',
  'candidate prices do not reconcile to an approximately exhaustive outcome group',
  'cross-outcome price reconciliation is unavailable',
]);

function bestBid(levels: Array<{ price: number }>): number | null {
  return levels.reduce<number | null>(
    (best, level) => (best === null || level.price > best ? level.price : best),
    null
  );
}

function midpoint(bid: number | null, ask: number | null): number | null {
  if (bid !== null && ask !== null) return (bid + ask) / 2;
  return bid ?? ask;
}

function quoteCheck(id: string, status: Check['status'], detail: string): Check {
  return { id, status, detail };
}

function withRealtimeChecks(
  assessment: Assessment,
  candidates: Candidate[],
  evaluatedAtMs: number
): AssessmentWithRealtimeEvidence {
  const candidateRows = candidates.map((candidate) => {
    const bid = typeof candidate.yesBid === 'number' ? candidate.yesBid : null;
    const ask = typeof candidate.yesAsk === 'number' ? candidate.yesAsk : null;
    const yesPrice = typeof candidate.yesPrice === 'number' ? candidate.yesPrice : null;
    const noPrice = typeof candidate.noPrice === 'number' ? candidate.noPrice : null;
    const observedAt =
      candidate.quoteSource === REALTIME_QUOTE_SOURCE && typeof candidate.observedAt === 'string'
        ? candidate.observedAt
        : null;
    return { candidate, bid, ask, yesPrice, noPrice, observedAt };
  });

  const quoteComplete =
    candidateRows.length > 0 && candidateRows.every((row) => row.yesPrice !== null);
  const timestamped =
    quoteComplete &&
    candidateRows.every(
      (row) => row.observedAt !== null && Number.isFinite(Date.parse(row.observedAt))
    );
  const stale =
    timestamped &&
    candidateRows.some((row) => {
      const age = evaluatedAtMs - Date.parse(row.observedAt!);
      return age < -60_000 || age > MAX_GROUP_QUOTE_AGE_MS;
    });
  const quoteFreshness = quoteCheck(
    'quote-freshness',
    stale ? 'block' : timestamped ? 'pass' : 'caution',
    stale
      ? 'At least one quote is older than the 30-second freshness window.'
      : timestamped
        ? 'Every candidate quote has a Kalshi WebSocket source timestamp within the 30-second freshness window.'
        : 'The venue response does not expose a verifiable timestamp for every candidate quote.'
  );

  const quoteIntegrity = candidateRows.every((row) => {
    if (row.yesPrice === null || row.yesPrice < 0 || row.yesPrice > 1) return false;
    if (row.bid !== null && row.ask !== null && row.bid > row.ask) return false;
    if (row.noPrice !== null && Math.abs(row.yesPrice + row.noPrice - 1) > 0.1) return false;
    return true;
  });
  const wideSpread = candidateRows.some(
    (row) => row.bid !== null && row.ask !== null && row.ask - row.bid > 0.15
  );
  const quoteIntegrityCheck = quoteCheck(
    'quote-integrity',
    !quoteComplete || !quoteIntegrity ? 'block' : wideSpread ? 'caution' : 'pass',
    !quoteComplete || !quoteIntegrity
      ? 'One or more candidates lack a valid price or contain inconsistent Yes/No quotes.'
      : wideSpread
        ? 'At least one candidate has a Yes spread wider than 15 percentage points.'
        : 'Candidate prices are within the venue contract bounds and Yes/No pairs are consistent.'
  );

  const sum = quoteComplete ? candidateRows.reduce((total, row) => total + row.yesPrice!, 0) : null;
  const sumValid = sum !== null && sum >= 0.9 && sum <= 1.1;
  const crossOutcomeCheck = quoteCheck(
    'cross-outcome-pricing',
    sum === null || !sumValid ? 'caution' : 'pass',
    sum === null
      ? 'The sum of candidate prices cannot be checked because one or more quotes are missing.'
      : sumValid
        ? `The sum of venue-implied candidate prices is ${sum.toFixed(4)}, within the 0.90–1.10 screening band.`
        : `The sum of venue-implied candidate prices is ${sum.toFixed(4)}, outside the 0.90–1.10 screening band.`
  );

  const checks = assessment.checks.map((check) => {
    if (check.id === 'quote-freshness') return quoteFreshness;
    if (check.id === 'quote-integrity') return quoteIntegrityCheck;
    if (check.id === 'cross-outcome-pricing') return crossOutcomeCheck;
    return check;
  });
  const reasons = assessment.reasons.filter((reason) => !QUOTE_REASONS.has(reason));
  if (stale) reasons.push('one or more outcome quotes are stale');
  else if (!timestamped)
    reasons.push('quote timestamps are unavailable for one or more candidates');
  if (!quoteComplete || !quoteIntegrity)
    reasons.push('one or more candidate quotes are missing or inconsistent');
  else if (wideSpread) reasons.push('one or more candidate spreads are wide');
  if (sum !== null && !sumValid)
    reasons.push('candidate prices do not reconcile to an approximately exhaustive outcome group');
  if (sum === null) reasons.push('cross-outcome price reconciliation is unavailable');

  const verdict = checks.some((check) => check.status === 'block')
    ? 'BLOCK'
    : checks.some((check) => check.status === 'caution')
      ? 'CAUTION'
      : 'ALLOW';
  const sources = [...assessment.sources];
  const websocketUrl = 'https://external-api-ws.kalshi.com/trade-api/ws/v2';
  if (candidateRows.some((row) => row.observedAt !== null) && !sources.includes(websocketUrl))
    sources.push(websocketUrl);

  return {
    ...assessment,
    evaluatedAt: new Date(evaluatedAtMs).toISOString(),
    kalshiRestRetrievedAt: assessment.evaluatedAt,
    kalshiWebSocketRetrievedAt: new Date(
      Math.max(
        ...candidates.flatMap((candidate) =>
          typeof candidate.quoteReceivedAt === 'string' &&
          Number.isFinite(Date.parse(candidate.quoteReceivedAt))
            ? [Date.parse(candidate.quoteReceivedAt)]
            : []
        )
      )
    ).toISOString(),
    verdict,
    candidates: candidates as unknown as typeof assessment.candidates,
    marketPricing: { ...assessment.marketPricing, summedYesPrice: sum },
    sources,
    checks,
    reasons: [...new Set(reasons)],
  };
}

/** Enrich a Kalshi event assessment with one bounded, ticker-bound WSS read. */
export async function assessKalshiMultiOutcomeRealtime(
  assessment: Assessment,
  dependencies: KalshiMultiOutcomeRealtimeDependencies = {}
): Promise<AssessmentWithRealtimeEvidence> {
  if (assessment.venue !== 'kalshi' || assessment.candidates.length < 2) return assessment;

  const candidates = assessment.candidates as Candidate[];
  const tickers = candidates.map((candidate) =>
    typeof candidate.id === 'string' ? candidate.id : ''
  );
  if (tickers.some((ticker) => !ticker)) return assessment;

  try {
    const fetchQuoteSnapshots =
      dependencies.fetchQuoteSnapshots ?? ((values) => fetchKalshiRealtimeQuoteSnapshots(values));
    const snapshots = await fetchQuoteSnapshots(tickers);
    const evaluatedAtMs = (dependencies.now ?? Date.now)();
    let acceptedCount = 0;
    const updatedCandidates = candidates.map((candidate) => {
      const ticker = String(candidate.id);
      const snapshot = snapshots.get(ticker);
      if (
        !snapshot ||
        !isKalshiRealtimeQuoteFresh(snapshot, ticker, evaluatedAtMs, MAX_GROUP_QUOTE_AGE_MS)
      ) {
        return candidate;
      }
      const yesBid = bestBid(snapshot.orderbook.yesBids);
      const noBid = bestBid(snapshot.orderbook.noBids);
      const yesAsk = noBid === null ? null : 1 - noBid;
      const noAsk = yesBid === null ? null : 1 - yesBid;
      const yesPrice = midpoint(yesBid, yesAsk);
      acceptedCount += 1;
      return {
        ...candidate,
        yesBid,
        yesAsk,
        noBid,
        noAsk,
        yesPrice,
        noPrice: yesPrice === null ? null : 1 - yesPrice,
        quoteSource: REALTIME_QUOTE_SOURCE,
        observedAt: new Date(snapshot.sourceTimestampMs).toISOString(),
        quoteReceivedAt: new Date(snapshot.receivedAtMs).toISOString(),
      };
    });
    if (acceptedCount === 0) return assessment;
    return withRealtimeChecks(assessment, updatedCandidates, evaluatedAtMs);
  } catch {
    // REST remains the safe fallback and retains its existing CAUTION status.
    return assessment;
  }
}
