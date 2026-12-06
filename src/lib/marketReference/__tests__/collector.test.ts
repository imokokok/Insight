import {
  MARKET_REFERENCE_VENUES,
  type MarketReferenceSourceRights,
  type MarketReferenceVenue,
} from '@/lib/dataRights/evidenceRights';
import { collectMarketReference, MARKET_REFERENCE_SYMBOLS } from '@/lib/marketReference/collector';
import { SOLANA_DEX_PRICE_MINTS } from '@/lib/marketReference/solanaDexSources';

const MOCK_NOW = 1_752_000_000_000;
const REQUIRED_SYMBOLS = ['BTC', 'ETH', 'WBTC', 'USDC', 'USDT', 'SOL', 'ADA', 'XRP', 'HYPE'];
const SOLANA_STABLECOINS = ['USDC', 'USDT'] as const;
const RETIRED_SOURCE_URL = /coinbase|gemini|crypto\.com|bitstamp|bitfinex|binance|dexscreener/i;

function jsonResponse(body: unknown, ok = true, status = ok ? 200 : 500): Response {
  return { ok, status, json: async () => body } as Response;
}

function geckoBatchBody(price = '1.001') {
  return {
    data: SOLANA_STABLECOINS.map((symbol) => ({
      id: `solana_${SOLANA_DEX_PRICE_MINTS[symbol]}`,
      type: 'token',
      attributes: {
        address: SOLANA_DEX_PRICE_MINTS[symbol],
        symbol,
        price_usd: price,
        volume_usd: { h24: '250000' },
      },
    })),
  };
}

function jupiterBatchBody(price = '1.002') {
  return Object.fromEntries(
    SOLANA_STABLECOINS.map((symbol) => [SOLANA_DEX_PRICE_MINTS[symbol], { usdPrice: price }])
  );
}

function krakenResponse(url: string) {
  const pair = new URL(url).searchParams.get('pair') ?? 'UNKNOWN';
  return jsonResponse({
    error: [],
    result: { [pair]: { c: ['100'], b: ['99'], a: ['101'], v: ['1', '2'] } },
  });
}

function quarantinedRights(): Record<MarketReferenceVenue, MarketReferenceSourceRights> {
  return Object.fromEntries(
    MARKET_REFERENCE_VENUES.map((venue) => [
      venue,
      {
        sourceId: venue,
        rightsScope: 'research-quarantined',
        agreementReference: null,
        deliveryPolicy: 'not-authorized',
      },
    ])
  ) as Record<MarketReferenceVenue, MarketReferenceSourceRights>;
}

describe('collectMarketReference', () => {
  it('uses the exact nine-symbol universe and only the three authorized sources', async () => {
    const urls: string[] = [];
    const fetchImpl = jest.fn(async (url: RequestInfo | URL) => {
      const value = String(url);
      urls.push(value);
      if (value.includes('api.kraken.com')) return krakenResponse(value);
      if (value.includes('api.geckoterminal.com')) return jsonResponse(geckoBatchBody());
      if (value.includes('lite-api.jup.ag')) return jsonResponse(jupiterBatchBody());
      throw new Error(`unexpected market-reference URL: ${value}`);
    });

    const { rows, summary } = await collectMarketReference(new Date(MOCK_NOW), {
      purpose: 'customer-facing',
      fetchImpl,
      now: () => MOCK_NOW,
    });

    expect(MARKET_REFERENCE_VENUES).toEqual(['kraken', 'geckoterminal', 'jupiter']);
    expect(MARKET_REFERENCE_SYMBOLS).toEqual(REQUIRED_SYMBOLS);
    expect(summary.symbols).toEqual(REQUIRED_SYMBOLS);
    expect(summary.eligibleExchanges).toEqual(['kraken', 'geckoterminal', 'jupiter']);
    expect(urls).toHaveLength(11);
    expect(urls.filter((url) => url.includes('api.kraken.com'))).toHaveLength(9);
    expect(urls.filter((url) => url.includes('api.geckoterminal.com'))).toHaveLength(1);
    expect(urls.filter((url) => url.includes('lite-api.jup.ag'))).toHaveLength(1);
    expect(urls.some((url) => RETIRED_SOURCE_URL.test(url))).toBe(false);

    const krakenRows = rows.filter((row) => row.exchange === 'kraken');
    const solanaRows = rows.filter(
      (row) => row.exchange === 'geckoterminal' || row.exchange === 'jupiter'
    );
    expect(krakenRows.map((row) => row.symbol)).toEqual(REQUIRED_SYMBOLS);
    expect(solanaRows.map((row) => `${row.symbol}:${row.exchange}`).sort()).toEqual([
      'USDC:geckoterminal',
      'USDC:jupiter',
      'USDT:geckoterminal',
      'USDT:jupiter',
    ]);
    expect(
      solanaRows.every((row) => row.is_success && row.rights_scope === 'vendor-licensed')
    ).toBe(true);
    expect(rows).toHaveLength(13);
  });

  it('uses Kraken for native SOL and reserves the DEX feeds for registered SPL symbols', async () => {
    const urls: string[] = [];
    const fetchImpl = jest.fn(async (url: RequestInfo | URL) => {
      const value = String(url);
      urls.push(value);
      return krakenResponse(value);
    });

    const { rows } = await collectMarketReference(new Date(MOCK_NOW), {
      purpose: 'customer-facing',
      fetchImpl,
      now: () => MOCK_NOW,
      symbols: ['SOL'],
    });

    expect(SOLANA_DEX_PRICE_MINTS).not.toHaveProperty('SOL');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ symbol: 'SOL', exchange: 'kraken', is_success: true });
    expect(urls).toEqual(['https://api.kraken.com/0/public/Ticker?pair=SOLUSD']);
  });

  it('does not make vendor requests when no source has reviewed rights', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({}));
    const { rows, summary } = await collectMarketReference(new Date(MOCK_NOW), {
      purpose: 'customer-facing',
      fetchImpl,
      now: () => MOCK_NOW,
      symbols: ['USDC'],
      sourceRights: quarantinedRights(),
    });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(rows).toEqual([]);
    expect(summary).toMatchObject({
      eligibleExchanges: [],
      covered: [],
      uncovered: ['USDC'],
    });
  });
});
