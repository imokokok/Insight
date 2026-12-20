import { collectMarketReference } from '@/lib/marketReference/collector';
import { SOLANA_DEX_PRICE_MINTS } from '@/lib/marketReference/solanaDexSources';

const MOCK_NOW = 1_752_000_000_000;
const SOLANA_SYMBOLS = ['USDC', 'USDT'] as const;

function jsonResponse(body: unknown, ok = true, status = ok ? 200 : 500): Response {
  return { ok, status, json: async () => body } as Response;
}

function geckoBatchBody(prices: Partial<Record<(typeof SOLANA_SYMBOLS)[number], string>> = {}) {
  return {
    data: SOLANA_SYMBOLS.flatMap((symbol) => {
      const price = prices[symbol];
      if (price === undefined) return [];
      const mint = SOLANA_DEX_PRICE_MINTS[symbol];
      return [
        {
          id: `solana_${mint}`,
          type: 'token',
          attributes: {
            address: mint,
            symbol,
            price_usd: price,
            volume_usd: { h24: '240000' },
          },
        },
      ];
    }),
  };
}

function jupiterBatchBody(prices: Partial<Record<(typeof SOLANA_SYMBOLS)[number], string>> = {}) {
  return Object.fromEntries(
    SOLANA_SYMBOLS.flatMap((symbol) => {
      const price = prices[symbol];
      return price === undefined ? [] : [[SOLANA_DEX_PRICE_MINTS[symbol], { usdPrice: price }]];
    })
  );
}

function krakenResponse(url: string) {
  const pair = new URL(url).searchParams.get('pair') ?? 'UNKNOWN';
  return jsonResponse({
    error: [],
    result: { [pair]: { c: ['1'], b: ['0.99'], a: ['1.01'], v: ['1', '2'] } },
  });
}

describe('Solana market-reference sources', () => {
  it('collects registered stablecoins through one GeckoTerminal and one Jupiter Lite batch', async () => {
    const urls: string[] = [];
    const fetchImpl = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const value = String(url);
      urls.push(value);
      if (value.includes('api.kraken.com')) return krakenResponse(value);
      if (value.includes('api.geckoterminal.com')) {
        expect(value).toBe(
          `https://api.geckoterminal.com/api/v2/networks/solana/tokens/multi/${Object.values(SOLANA_DEX_PRICE_MINTS).join(',')}`
        );
        expect(new Headers(init?.headers).get('Accept')).toBe('application/json');
        return jsonResponse(geckoBatchBody({ USDC: '1.001', USDT: '0.999' }));
      }
      if (value.includes('lite-api.jup.ag')) {
        expect(value).toBe(
          `https://lite-api.jup.ag/price/v3?ids=${Object.values(SOLANA_DEX_PRICE_MINTS).join(',')}`
        );
        return jsonResponse(jupiterBatchBody({ USDC: '1.002', USDT: '0.998' }));
      }
      throw new Error(`unexpected market-reference URL: ${value}`);
    });

    const { rows, summary } = await collectMarketReference(new Date(MOCK_NOW), {
      purpose: 'customer-facing',
      fetchImpl,
      now: () => MOCK_NOW,
      symbols: [...SOLANA_SYMBOLS],
    });

    const dexRows = rows.filter(
      (row) => row.exchange === 'geckoterminal' || row.exchange === 'jupiter'
    );
    expect(summary.eligibleExchanges).toEqual(['kraken', 'geckoterminal', 'jupiter']);
    expect(urls.filter((url) => url.includes('api.geckoterminal.com'))).toHaveLength(1);
    expect(urls.filter((url) => url.includes('lite-api.jup.ag'))).toHaveLength(1);
    expect(
      urls.some((url) =>
        /dexscreener|coinbase|gemini|crypto\.com|bitstamp|bitfinex|binance/i.test(url)
      )
    ).toBe(false);
    expect(dexRows.map((row) => `${row.symbol}:${row.exchange}`).sort()).toEqual([
      'USDC:geckoterminal',
      'USDC:jupiter',
      'USDT:geckoterminal',
      'USDT:jupiter',
    ]);
    expect(dexRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          symbol: 'USDC',
          exchange: 'geckoterminal',
          ref_price: 1.001,
          volume: 240000,
          rights_scope: 'vendor-licensed',
          rights_reference: 'geckoterminal-public-api-terms-2026-10-derived-analytics',
          delivery_policy: 'derived-analytics-only',
          is_success: true,
        }),
        expect.objectContaining({
          symbol: 'USDT',
          exchange: 'jupiter',
          ref_price: 0.998,
          volume: null,
          rights_scope: 'vendor-licensed',
          rights_reference: 'jupiter-lite-api-terms-2026-10-derived-analytics',
          delivery_policy: 'derived-analytics-only',
          is_success: true,
        }),
      ])
    );
  });

  it('fails closed for missing or unusable batched Solana prices', async () => {
    const fetchImpl = jest.fn(async (url: RequestInfo | URL) => {
      const value = String(url);
      if (value.includes('api.kraken.com')) return krakenResponse(value);
      if (value.includes('api.geckoterminal.com')) {
        return jsonResponse(geckoBatchBody({ USDC: '0' }));
      }
      if (value.includes('lite-api.jup.ag')) {
        return jsonResponse(jupiterBatchBody({ USDC: 'NaN' }));
      }
      throw new Error(`unexpected market-reference URL: ${value}`);
    });

    const { rows } = await collectMarketReference(new Date(MOCK_NOW), {
      purpose: 'customer-facing',
      fetchImpl,
      now: () => MOCK_NOW,
      symbols: [...SOLANA_SYMBOLS],
    });

    expect(
      rows.find((row) => row.symbol === 'USDC' && row.exchange === 'geckoterminal')
    ).toMatchObject({
      is_success: false,
      ref_price: null,
      error_message: 'geckoterminal USDC/USD price is unusable',
    });
    expect(
      rows.find((row) => row.symbol === 'USDT' && row.exchange === 'geckoterminal')
    ).toMatchObject({
      is_success: false,
      ref_price: null,
      error_message: 'geckoterminal does not list USDT/USD (no indexed Solana pool)',
    });
    expect(rows.find((row) => row.symbol === 'USDC' && row.exchange === 'jupiter')).toMatchObject({
      is_success: false,
      ref_price: null,
      error_message: 'jupiter USDC/USD price is unusable',
    });
    expect(rows.find((row) => row.symbol === 'USDT' && row.exchange === 'jupiter')).toMatchObject({
      is_success: false,
      ref_price: null,
      error_message: 'jupiter does not list USDT/USD (no aggregated Solana route)',
    });
  });
});
