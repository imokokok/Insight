import {
  assessKalshiMultiOutcomeRealtime,
  type KalshiMultiOutcomeRealtimeDependencies,
} from '../kalshiMultiOutcomeRealtime';

import type { KalshiRealtimeQuoteSnapshot } from '../kalshiRealtime';
import type { assessMultiOutcomeMarket } from '../multiOutcomeAssessment';

const NOW = Date.parse('2026-12-10T12:00:00.000Z');
type Assessment = Awaited<ReturnType<typeof assessMultiOutcomeMarket>>;

function baselineAssessment(): Assessment {
  const candidate = (id: string) => ({
    id,
    name: id,
    lifecycle: 'open' as const,
    yesBid: 0.45,
    yesAsk: 0.55,
    noBid: 0.45,
    noAsk: 0.55,
    yesPrice: 0.5,
    noPrice: 0.5,
    quoteSource: 'kalshi-event-market-snapshot',
    observedAt: null,
    volume24h: 100,
    rules: { primary: 'Resolution rules', secondary: null, sources: [] },
    rulesComplete: false,
    warnings: [],
  });
  return {
    schema: 'insight.multi-outcome-market-assessment.v1',
    verdict: 'CAUTION',
    evaluatedAt: new Date(NOW - 1_000).toISOString(),
    venue: 'kalshi',
    network: 'kalshi-mainnet',
    group: {
      id: 'KXTEST-26NOV18',
      title: 'Test event',
      category: null,
      semantics: 'mutually_exclusive_outcomes',
      expectedCandidates: 2,
      observedCandidates: 2,
      coverageComplete: true,
    },
    candidates: [candidate('KXTEST-26NOV18-T12'), candidate('KXTEST-26NOV18-T13')],
    marketPricing: {
      basis: 'venue_implied_contract_price',
      summedYesPrice: 1,
      interpretation: 'Quoted contract prices only.',
    },
    sources: ['https://external-api.kalshi.com/trade-api/v2/events/KXTEST-26NOV18'],
    checks: [
      { id: 'quote-freshness', status: 'caution', detail: 'missing timestamps' },
      { id: 'quote-integrity', status: 'pass', detail: 'prices are internally consistent' },
      { id: 'cross-outcome-pricing', status: 'pass', detail: 'sum is within range' },
      { id: 'rules-and-resolution-source', status: 'caution', detail: 'rule source missing' },
      { id: 'execution-authority', status: 'pass', detail: 'read-only assessment' },
    ],
    reasons: ['quote timestamps are unavailable for one or more candidates', 'rule source missing'],
    scope: {
      oracleConsensus: 'not_applicable_to_event_markets',
      outcomeForecast: 'not_provided',
      settlementDetermination: 'not_performed',
      transactionAuthority: 'none',
      execution: 'not_performed',
    },
    disclosure: 'Read-only structure and quote assessment.',
  };
}

function snapshot(
  marketTicker: string,
  yesBid: number,
  noBid: number,
  sourceTimestampMs = NOW - 1_000
): KalshiRealtimeQuoteSnapshot {
  return {
    marketTicker,
    sourceTimestampMs,
    receivedAtMs: NOW - 500,
    clock: 100,
    sequence: 2,
    subscriptionId: 1,
    orderbook: {
      yesBids: [{ price: yesBid, quantity: 10 }],
      noBids: [{ price: noBid, quantity: 10 }],
      depth: null,
    },
  };
}

describe('assessKalshiMultiOutcomeRealtime', () => {
  it('uses every fresh ticker-bound WebSocket book and recalculates quote checks', async () => {
    const baseline = baselineAssessment();
    const fetchQuoteSnapshots: NonNullable<
      KalshiMultiOutcomeRealtimeDependencies['fetchQuoteSnapshots']
    > = async () =>
      new Map([
        ['KXTEST-26NOV18-T12', snapshot('KXTEST-26NOV18-T12', 0.48, 0.47)],
        ['KXTEST-26NOV18-T13', snapshot('KXTEST-26NOV18-T13', 0.46, 0.51)],
      ]);

    const result = await assessKalshiMultiOutcomeRealtime(baseline, {
      fetchQuoteSnapshots,
      now: () => NOW,
    });

    expect(result.candidates[0]).toMatchObject({
      quoteSource: 'kalshi-orderbook-websocket-snapshot',
      observedAt: new Date(NOW - 1_000).toISOString(),
      yesBid: 0.48,
      yesAsk: 0.53,
      yesPrice: 0.505,
    });
    expect(result.checks).toContainEqual(
      expect.objectContaining({ id: 'quote-freshness', status: 'pass' })
    );
    expect(result.marketPricing.summedYesPrice).toBeCloseTo(0.98);
    expect(result.sources).toContain('https://external-api-ws.kalshi.com/trade-api/ws/v2');
    expect(result.verdict).toBe('CAUTION');
  });

  it('keeps REST fallback quotes and CAUTION when no complete fresh stream is available', async () => {
    const baseline = baselineAssessment();
    const result = await assessKalshiMultiOutcomeRealtime(baseline, {
      fetchQuoteSnapshots: async () => new Map(),
      now: () => NOW,
    });

    expect(result).toBe(baseline);
    expect(result.verdict).toBe('CAUTION');
    expect(result.candidates.every((candidate) => candidate.observedAt === null)).toBe(true);
  });

  it('does not replace REST quotes with a stale WebSocket snapshot', async () => {
    const baseline = baselineAssessment();
    const result = await assessKalshiMultiOutcomeRealtime(baseline, {
      fetchQuoteSnapshots: async () =>
        new Map([
          ['KXTEST-26NOV18-T12', snapshot('KXTEST-26NOV18-T12', 0.48, 0.47, NOW - 31_000)],
          ['KXTEST-26NOV18-T13', snapshot('KXTEST-26NOV18-T13', 0.46, 0.51, NOW - 31_000)],
        ]),
      now: () => NOW,
    });

    expect(result).toBe(baseline);
    expect(result.checks).toContainEqual(
      expect.objectContaining({ id: 'quote-freshness', status: 'caution' })
    );
  });

  it('does not call WebSocket for other venues', async () => {
    const baseline = { ...baselineAssessment(), venue: 'polymarket' } as Assessment;
    const fetchQuoteSnapshots = jest.fn(async () => new Map());

    const result = await assessKalshiMultiOutcomeRealtime(baseline, { fetchQuoteSnapshots });

    expect(result).toBe(baseline);
    expect(fetchQuoteSnapshots).not.toHaveBeenCalled();
  });
});
