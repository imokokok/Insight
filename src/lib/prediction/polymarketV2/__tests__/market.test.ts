import {
  assessPolymarketMarket,
  discoverPolymarketEvents,
  discoverPolymarketMarkets,
  normalizePolymarketMarket,
  normalizePolymarketSearchQuery,
} from '../market';

const NOW = Date.parse('2026-11-24T12:00:00.000Z');
const BOOK_HASH = 'ab'.repeat(32);
const mockResponse = (body: unknown) =>
  ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  }) as Response;

describe('Polymarket V1/V2 market normalization', () => {
  it('normalizes V1 token arrays and JSON-encoded outcome fields', () => {
    const market = normalizePolymarketMarket({
      id: '101',
      version: 'v1',
      conditionId: `0x${'11'.repeat(32)}`,
      slug: 'will-x-happen',
      question: 'Will X happen?',
      outcomes: '["Yes","No"]',
      clobTokenIds: '["12345","67890"]',
      outcomePrices: '["0.4","0.6"]',
    });

    expect(market?.protocolVersion).toBe('v1');
    expect(market?.outcomes).toEqual([
      { name: 'Yes', assetId: '12345', probability: 0.4 },
      { name: 'No', assetId: '67890', probability: 0.6 },
    ]);
  });

  it('normalizes V2 structured outcomes and position IDs', () => {
    const market = normalizePolymarketMarket({
      id: '202',
      version: 'v2',
      conditionId: `0x${'22'.repeat(32)}`,
      question: 'Will Team A win?',
      outcomes: {
        yes: { tokenId: null, positionId: '55555' },
        no: { tokenId: null, positionId: '66666' },
      },
      positionIds: ['55555', '66666'],
    });

    expect(market?.protocolVersion).toBe('v2');
    expect(market?.outcomes.map(({ name, assetId }) => [name, assetId])).toEqual([
      ['yes', '55555'],
      ['no', '66666'],
    ]);
  });

  it('keeps 24-hour volume separate from cumulative volume', () => {
    const market = normalizePolymarketMarket({
      id: '303',
      outcomes: '["Yes","No"]',
      clobTokenIds: '["123","456"]',
      volumeNum: 10_300_000,
      volume24hr: 370_000,
    });

    expect(market?.volume).toBe(10_300_000);
    expect(market?.volume24hr).toBe(370_000);
  });
});

describe('Polymarket discovery and read-only assessment', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    Reflect.deleteProperty(globalThis, 'fetch');
  });

  function replaceFetch(implementation: typeof fetch) {
    const fetchMock = jest.fn(implementation);
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock,
    });
    return fetchMock;
  }

  it('normalizes common Chinese search terms and reuses complete event records', async () => {
    const fetchMock = replaceFetch(async (input) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe('/public-search');
      expect(url.searchParams.get('q')).toBe('bitcoin');
      return mockResponse({
        events: [
          {
            id: '900',
            slug: 'bitcoin-example',
            title: 'Bitcoin example',
            active: true,
            closed: false,
            markets: [
              {
                id: '303',
                slug: 'bitcoin-example-market',
                question: 'Will BTC rise?',
                active: true,
                closed: false,
                outcomes: ['Yes', 'No'],
                clobTokenIds: ['123', '456'],
              },
            ],
          },
        ],
      });
    });
    const page = await discoverPolymarketEvents({ query: '比特币价格', limit: 8, offset: 0 });
    expect(page.events).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports unavailable event details instead of returning an empty search', async () => {
    replaceFetch(async (input) => {
      if (String(input).includes('/public-search?'))
        return mockResponse({ events: [{ id: '900' }] });
      throw new Error('upstream unavailable');
    });
    await expect(discoverPolymarketEvents({ query: 'BTC', limit: 8, offset: 0 })).rejects.toThrow(
      'Polymarket event details are temporarily unavailable'
    );
  });

  it('accepts an explicitly empty search response without treating it as an outage', async () => {
    replaceFetch(async () => mockResponse({ pagination: { totalResults: 0 } }));
    const page = await discoverPolymarketEvents({ query: 'unlikely', limit: 8, offset: 0 });
    expect(page.events).toEqual([]);
  });

  it('loads the default active event feed with Gamma’s supported sort and volume fields', async () => {
    const fetchMock = replaceFetch(async (input) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe('/events');
      expect(url.searchParams.get('order')).toBe('volume24hr');
      expect(url.searchParams.get('ascending')).toBe('false');
      return mockResponse([
        {
          id: '900',
          slug: 'event-example',
          title: 'Example event',
          active: true,
          closed: false,
          markets: [
            {
              id: '303',
              slug: 'market-example',
              question: 'Will X happen?',
              outcomes: '["Yes","No"]',
              clobTokenIds: '["123","456"]',
              volumeNum: 10_300_000,
              volume24hr: 370_000,
              active: true,
              closed: false,
            },
          ],
        },
      ]);
    });

    const page = await discoverPolymarketEvents({ limit: 8, offset: 0 });

    expect(page.events).toHaveLength(1);
    expect(page.events[0]?.markets[0]).toMatchObject({ volume: 10_300_000, volume24hr: 370_000 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries Gamma’s documented sort alias when the preferred event sort is rejected', async () => {
    const fetchMock = replaceFetch(async (input) => {
      const url = new URL(String(input));
      if (url.searchParams.get('order') === 'volume24hr') {
        return {
          ...mockResponse({ type: 'validation error' }),
          ok: false,
          status: 400,
        } as Response;
      }
      expect(url.searchParams.get('order')).toBe('volume_24hr');
      return mockResponse([]);
    });

    const page = await discoverPolymarketEvents({ limit: 8, offset: 0 });

    expect(page.events).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('searches Gamma events and retrieves full market outcome IDs', async () => {
    const fetchMock = replaceFetch(async (input) => {
      const url = String(input);
      if (url.startsWith('https://gamma-api.polymarket.com/public-search?')) {
        return mockResponse({ events: [{ id: '900' }] });
      }
      if (url.startsWith('https://gamma-api.polymarket.com/events/900?')) {
        return mockResponse({ markets: [{ id: '101', question: 'Will X happen?' }] });
      }
      if (url.startsWith('https://gamma-api.polymarket.com/markets?')) {
        return mockResponse([
          {
            id: '101',
            version: 'v1',
            question: 'Will X happen?',
            slug: 'will-x-happen',
            outcomes: '["Yes","No"]',
            clobTokenIds: '["12345","67890"]',
          },
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await discoverPolymarketMarkets({ query: 'X happen', limit: 5 });

    expect(result.markets).toHaveLength(1);
    expect(result.markets[0]?.outcomes[0]?.assetId).toBe('12345');
    expect(result.source).toContain('/public-search');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('preserves keyset cursor boundaries instead of skipping undisplayed markets', async () => {
    const fetchMock = replaceFetch(async (input) => {
      const url = String(input);
      if (url.startsWith('https://gamma-api.polymarket.com/markets/keyset?')) {
        expect(new URL(url).searchParams.get('limit')).toBe('1');
        return mockResponse({ markets: [{ id: '101' }], next_cursor: 'next-page' });
      }
      if (url.startsWith('https://gamma-api.polymarket.com/markets?')) {
        return mockResponse([
          {
            id: '101',
            question: 'Will X happen?',
            outcomes: '["Yes","No"]',
            clobTokenIds: '["12345","67890"]',
            active: true,
            closed: false,
          },
        ]);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await discoverPolymarketMarkets({ tagId: '123', limit: 1 });

    expect(result.markets).toHaveLength(1);
    expect(result.nextCursor).toBe('next-page');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('assesses V2 books, normalizes an unprefixed CLOB hash, and signs no trade authority', async () => {
    const fetchMock = replaceFetch(async (input) => {
      const url = String(input);
      if (url.startsWith('https://gamma-api.polymarket.com/markets?')) {
        return mockResponse([
          {
            id: '202',
            version: 'v2',
            conditionId: `0x${'22'.repeat(32)}`,
            slug: 'team-a-win',
            question: 'Will Team A win the final?',
            description: 'Resolves yes if Team A wins the final match.',
            resolutionSource: 'https://example.test/official-results',
            endDate: new Date(NOW + 3_600_000).toISOString(),
            active: true,
            closed: false,
            outcomes: {
              yes: { tokenId: null, positionId: '55555' },
              no: { tokenId: null, positionId: '66666' },
            },
            positionIds: ['55555', '66666'],
            outcomePrices: '["0.52","0.48"]',
            liquidityNum: 250,
            volumeNum: 1200,
          },
        ]);
      }
      if (url === 'https://clob.polymarket.com/book?token_id=55555') {
        return mockResponse({
          timestamp: String(NOW),
          hash: BOOK_HASH,
          bids: [{ price: '0.50', size: '20' }],
          asks: [{ price: '0.53', size: '30' }],
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    jest.spyOn(Date, 'now').mockReturnValue(NOW);

    const result = await assessPolymarketMarket({ marketId: '202', outcome: 'yes' });

    expect(fetchMock).toHaveBeenCalledWith(
      'https://clob.polymarket.com/book?token_id=55555',
      expect.any(Object)
    );
    expect(result.market.protocolVersion).toBe('v2');
    expect(result.quotes?.bestAsk).toBe(0.53);
    expect(result.quotes?.hash).toBe(`0x${BOOK_HASH}`);
    expect(result.scope).toEqual({
      transactionAuthority: 'none',
      forecast: 'not_provided',
      execution: 'not_performed',
      suitability: 'not_assessed',
    });
  });
});

describe('Polymarket search aliases', () => {
  it.each([
    ['比特币价格', 'bitcoin'],
    ['比特幣', 'bitcoin'],
    ['BTC', 'bitcoin'],
    ['Bitcoin', 'bitcoin'],
    ['以太坊价格', 'ethereum'],
    ['ETH', 'ethereum'],
    ['US election', 'US election'],
  ])('normalizes %s for the venue catalog', (query, expected) => {
    expect(normalizePolymarketSearchQuery(query)).toBe(expected);
  });
});
