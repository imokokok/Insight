type MarketToken = { token_id: string; outcome: string };

export type PolymarketMarketChoice = {
  id: string;
  slug: string;
  question: string;
  outcomes: string[];
  tokens: MarketToken[];
};

export type PolymarketEventMarketChoice = {
  id: string;
  slug: string;
  question: string;
  label: string;
};

export type PolymarketEventChoice = {
  slug: string;
  title: string;
  markets: PolymarketEventMarketChoice[];
  negativeRisk: boolean;
  singleMarketChoice?: PolymarketMarketChoice;
};

export type MarketReference = { price: number; tickSize: number };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function arrayValue(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function tokensOf(market: Record<string, unknown>): MarketToken[] | null {
  const tokens = arrayValue(market.tokens);
  if (tokens) {
    const parsed = tokens.flatMap((item): MarketToken[] =>
      record(item) &&
      typeof item.token_id === 'string' &&
      item.token_id.length > 0 &&
      item.token_id.length <= 200 &&
      typeof item.outcome === 'string'
        ? [{ token_id: item.token_id, outcome: item.outcome }]
        : []
    );
    if (parsed.length >= 2) return parsed;
  }
  const ids = arrayValue(market.clobTokenIds);
  const outcomes = arrayValue(market.outcomes);
  if (ids && outcomes && ids.length === outcomes.length) {
    const parsed = ids.flatMap((id, index): MarketToken[] =>
      typeof id === 'string' &&
      id.length > 0 &&
      id.length <= 200 &&
      typeof outcomes[index] === 'string'
        ? [{ token_id: id, outcome: outcomes[index] as string }]
        : []
    );
    if (parsed.length >= 2) return parsed;
  }
  if (record(market.outcomes)) {
    const parsed = Object.entries(market.outcomes).flatMap(([outcome, value]): MarketToken[] => {
      if (!record(value)) return [];
      const tokenId =
        typeof value.tokenId === 'string'
          ? value.tokenId
          : typeof value.positionId === 'string'
            ? value.positionId
            : '';
      return tokenId.length > 0 && tokenId.length <= 200 && outcome.trim()
        ? [{ token_id: tokenId, outcome }]
        : [];
    });
    if (parsed.length >= 2) return parsed;
  }
  return null;
}

async function getJson(
  url: URL,
  service: 'GAMMA' | 'CLOB',
  maxBytes = 128 * 1024,
  fetcher: typeof fetch = fetch
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetcher(url, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    throw new Error(`POLYMARKET_${service}_UNAVAILABLE`);
  }
  if (!response.ok) throw new Error(`POLYMARKET_${service}_UNAVAILABLE`);
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > maxBytes)
    throw new Error(`POLYMARKET_${service}_INVALID_RESPONSE`);
  if (!response.body) throw new Error(`POLYMARKET_${service}_UNAVAILABLE`);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    let part: ReadableStreamReadResult<Uint8Array>;
    try {
      part = await reader.read();
    } catch {
      throw new Error(`POLYMARKET_${service}_UNAVAILABLE`);
    }
    if (part.done) break;
    size += part.value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error(`POLYMARKET_${service}_INVALID_RESPONSE`);
    }
    chunks.push(part.value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`POLYMARKET_${service}_INVALID_RESPONSE`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`POLYMARKET_${service}_INVALID_RESPONSE`);
  }
}

function marketChoiceFromRecord(market: Record<string, unknown>): PolymarketMarketChoice | null {
  const tokens = tokensOf(market);
  if (!tokens || tokens.length !== 2 || tokens.some((token) => !token.outcome.trim())) return null;
  const id =
    typeof market.id === 'string' || typeof market.id === 'number' ? String(market.id) : '';
  const slug = typeof market.slug === 'string' ? market.slug : '';
  const question = typeof market.question === 'string' ? market.question : '';
  if (
    !/^[0-9]{1,100}$/.test(id) ||
    !/^[a-z0-9][a-z0-9_-]{1,199}$/i.test(slug) ||
    !question.trim() ||
    question.length > 2_000
  )
    return null;
  return {
    id,
    slug,
    question,
    outcomes: tokens.map((token) => token.outcome.trim()),
    tokens: tokens.map((token) => ({ token_id: token.token_id, outcome: token.outcome.trim() })),
  };
}

async function fetchGammaMarket(reference: string): Promise<Record<string, unknown>> {
  if (!/^(?:[a-z0-9][a-z0-9_-]{1,199}|[0-9]{1,100})$/i.test(reference))
    throw new Error('POLYMARKET_MARKET_INVALID');
  const marketUrl = new URL('https://gamma-api.polymarket.com/markets');
  marketUrl.searchParams.set(/^[0-9]+$/.test(reference) ? 'id' : 'slug', reference);
  const rawMarkets = await getJson(marketUrl, 'GAMMA');
  if (!Array.isArray(rawMarkets) || rawMarkets.length !== 1 || !record(rawMarkets[0])) {
    throw new Error('POLYMARKET_MARKET_UNAVAILABLE');
  }
  const market = rawMarkets[0];
  if (market.active !== true || market.closed !== false)
    throw new Error('POLYMARKET_MARKET_CLOSED');
  return market;
}

export async function fetchPolymarketMarketChoice(
  reference: string
): Promise<PolymarketMarketChoice> {
  const market = await fetchGammaMarket(reference);
  const choice = marketChoiceFromRecord(market);
  if (!choice) throw new Error('POLYMARKET_MARKET_INVALID');
  return choice;
}

export async function fetchPolymarketEventChoice(
  reference: string
): Promise<PolymarketEventChoice> {
  if (!/^(?:[a-z0-9][a-z0-9_-]{1,199}|[0-9]{1,100})$/i.test(reference))
    throw new Error('POLYMARKET_EVENT_INVALID');
  const eventUrl = /^[0-9]+$/.test(reference)
    ? new URL(`https://gamma-api.polymarket.com/events/${reference}`)
    : new URL(`https://gamma-api.polymarket.com/events/slug/${encodeURIComponent(reference)}`);
  const rawEvent = await getJson(eventUrl, 'GAMMA', 512 * 1024);
  if (!record(rawEvent)) throw new Error('POLYMARKET_EVENT_UNAVAILABLE');
  if (rawEvent.active !== true || rawEvent.closed !== false)
    throw new Error('POLYMARKET_EVENT_CLOSED');
  const eventSlug = typeof rawEvent.slug === 'string' ? rawEvent.slug : '';
  const title = typeof rawEvent.title === 'string' ? rawEvent.title : '';
  if (
    !/^[a-z0-9][a-z0-9_-]{1,199}$/i.test(eventSlug) ||
    !title.trim() ||
    title.length > 2_000 ||
    !Array.isArray(rawEvent.markets)
  ) {
    throw new Error('POLYMARKET_EVENT_INVALID');
  }
  const unique = new Map<string, PolymarketEventMarketChoice>();
  let singleMarketChoice: PolymarketMarketChoice | undefined;
  for (const value of rawEvent.markets) {
    if (
      !record(value) ||
      value.active !== true ||
      value.closed !== false ||
      value.acceptingOrders === false
    )
      continue;
    const market = marketChoiceFromRecord(value);
    if (!market || unique.has(market.id)) continue;
    const groupTitle = typeof value.groupItemTitle === 'string' ? value.groupItemTitle.trim() : '';
    unique.set(market.id, {
      id: market.id,
      slug: market.slug,
      question: market.question,
      label: (groupTitle || market.question).slice(0, 240),
    });
    singleMarketChoice = unique.size === 1 ? market : undefined;
    if (unique.size > 500) throw new Error('POLYMARKET_EVENT_TOO_MANY_MARKETS');
  }
  const markets = [...unique.values()];
  if (markets.length === 0) throw new Error('POLYMARKET_EVENT_NO_OPEN_MARKETS');
  return {
    slug: eventSlug,
    title,
    markets,
    negativeRisk: rawEvent.negRisk === true || rawEvent.neg_risk === true,
    ...(markets.length === 1 && singleMarketChoice ? { singleMarketChoice } : {}),
  };
}

export async function fetchMarketReference(
  reference: string,
  outcome: string,
  marketChoice?: PolymarketMarketChoice | null
): Promise<MarketReference> {
  if (typeof outcome !== 'string' || !outcome.trim() || outcome.length > 100)
    throw new Error('POLYMARKET_MARKET_INVALID');
  if (marketChoice && reference !== marketChoice.id && reference !== marketChoice.slug)
    throw new Error('POLYMARKET_MARKET_INVALID');
  const tokens = marketChoice?.tokens ?? tokensOf(await fetchGammaMarket(reference));
  const token = tokens?.find(
    (item) => item.outcome.trim().toLowerCase() === outcome.trim().toLowerCase()
  );
  if (!token) throw new Error('POLYMARKET_OUTCOME_INVALID');

  const midpointUrl = new URL('https://clob.polymarket.com/midpoint');
  midpointUrl.searchParams.set('token_id', token.token_id);
  const tickUrl = new URL('https://clob.polymarket.com/tick-size');
  tickUrl.searchParams.set('token_id', token.token_id);
  const [midpointRaw, tickRaw] = await Promise.all([
    getJson(midpointUrl, 'CLOB'),
    getJson(tickUrl, 'CLOB'),
  ]);
  const priceValue = record(midpointRaw) ? Number(midpointRaw.mid) : Number.NaN;
  const tickValue = record(tickRaw) ? Number(tickRaw.minimum_tick_size) : Number.NaN;
  if (
    !Number.isFinite(priceValue) ||
    priceValue < 0 ||
    priceValue > 1 ||
    !Number.isFinite(tickValue) ||
    tickValue <= 0 ||
    tickValue > 1
  ) {
    throw new Error('POLYMARKET_MARKET_INVALID');
  }
  return { price: priceValue, tickSize: tickValue };
}
