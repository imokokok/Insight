import { discoverKalshiEvents } from '../kalshi';
import { classifyPredictionMarketRelationship } from '../multiOutcomeAssessment';

const kalshiEvents = [
  { event_ticker: 'KX-SINGLE', title: 'Basketball single', mutually_exclusive: false },
  { event_ticker: 'KX-RELATED', title: 'Basketball related', mutually_exclusive: false },
  { event_ticker: 'KX-EXCLUSIVE', title: 'Basketball winner', mutually_exclusive: true },
  { event_ticker: 'KX-UNKNOWN', title: 'Basketball unknown', mutually_exclusive: null },
];

function mockKalshiFetcher() {
  const requests: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const url = String(input);
    requests.push(url);
    if (url.includes('/events?'))
      return Response.json({ events: kalshiEvents, cursor: 'next-page' });
    const ticker = decodeURIComponent(new URL(url).pathname.split('/').at(-1) ?? '');
    const marketCount = ticker === 'KX-SINGLE' ? 1 : ticker === 'KX-EXCLUSIVE' ? 3 : 2;
    const markets = Array.from({ length: marketCount }, (_, index) => ({
      ticker: `${ticker}-M${index + 1}`,
      event_ticker: ticker,
      market_type: 'binary',
      title: `Outcome ${index + 1}`,
      status: 'active',
    }));
    const listEvent = kalshiEvents.find((event) => event.event_ticker === ticker);
    return Response.json({
      event: {
        event_ticker: ticker,
        title: ticker,
        mutually_exclusive: listEvent?.mutually_exclusive ?? null,
        markets,
      },
    });
  };
  return { fetcher, requests };
}

describe('prediction-market relationship classification', () => {
  it('uses venue declarations and candidate counts without inferring exclusivity', () => {
    expect(
      classifyPredictionMarketRelationship({
        venue: 'polymarket',
        marketCount: 1,
        explicitlyExclusive: true,
      })
    ).toBe('single_market');
    expect(
      classifyPredictionMarketRelationship({
        venue: 'kalshi',
        marketCount: 3,
        explicitlyExclusive: true,
      })
    ).toBe('mutually_exclusive');
    expect(
      classifyPredictionMarketRelationship({
        venue: 'kalshi',
        marketCount: 2,
        explicitlyExclusive: false,
      })
    ).toBe('related_markets');
    expect(
      classifyPredictionMarketRelationship({
        venue: 'polymarket',
        marketCount: 2,
        explicitlyExclusive: null,
      })
    ).toBe('unknown');
    expect(
      classifyPredictionMarketRelationship({
        venue: 'hyperliquid_hip4',
        marketCount: 4,
        explicitlyExclusive: null,
      })
    ).toBe('mutually_exclusive');
  });

  it('fetches nested structure only for bounded Kalshi search matches', async () => {
    const { fetcher, requests } = mockKalshiFetcher();
    const result = await discoverKalshiEvents({
      query: 'basketball',
      limit: 4,
      exclusiveOnly: false,
      options: { baseUrl: 'https://kalshi.test', fetcher },
    });

    expect(result.events.map((event) => [event.eventTicker, event.marketCount])).toEqual([
      ['KX-SINGLE', 1],
      ['KX-RELATED', 2],
      ['KX-EXCLUSIVE', 3],
      ['KX-UNKNOWN', 2],
    ]);
    expect(result.events.map((event) => event.mutuallyExclusive)).toEqual([
      false,
      false,
      true,
      null,
    ]);
    expect(result.nextCursor).toBe('next-page');
    expect(requests).toHaveLength(5);
    expect(requests[0]).toContain('limit=100');
    expect(requests.slice(1).every((url) => url.includes('with_nested_markets=true'))).toBe(true);
  });

  it('keeps the compatibility search limited to explicitly exclusive events', async () => {
    const { fetcher, requests } = mockKalshiFetcher();
    const result = await discoverKalshiEvents({
      query: 'basketball',
      limit: 4,
      exclusiveOnly: true,
      options: { baseUrl: 'https://kalshi.test', fetcher },
    });

    expect(result.events.map((event) => event.eventTicker)).toEqual(['KX-EXCLUSIVE']);
    expect(requests).toHaveLength(2);
  });
});
