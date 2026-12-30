import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isMarketPreview,
  marketPreviewMessage,
  parseMarketPreview,
} from '../src/market-preview.ts';

test('parses only the supported informational preview requests', () => {
  assert.equal(isMarketPreview('xyz-catalog SP500'), true);
  assert.equal(isMarketPreview('polymarket test'), false);
  assert.deepEqual(parseMarketPreview('xyz-catalog sp500'), { kind: 'xyz', symbol: 'SP500' });
  assert.deepEqual(parseMarketPreview('robinhood-stock aapl'), {
    kind: 'robinhood',
    symbol: 'AAPL',
  });
  assert.equal(parseMarketPreview('xyz-catalog UNKNOWN'), null);
  assert.equal(parseMarketPreview('robinhood-stock AAPL extra'), null);
});

test('renders xyz venue data with its limitations', async () => {
  const fetcher: typeof fetch = async () =>
    ({
      ok: true,
      text: async () =>
        JSON.stringify([
          { universe: [{ name: 'xyz:SP500' }] },
          [{ markPx: '100', oraclePx: '101', dayNtlVlm: '1000', openInterest: '12' }],
        ]),
    }) as Response;
  const text = await marketPreviewMessage({ kind: 'xyz', symbol: 'SP500' }, 'en', fetcher);
  assert.match(text, /xyz SP500/);
  assert.match(text, /Venue-reported/);
  assert.match(text, /risk rating are unavailable/);
});

test('renders issuer-adjusted prices and halt flag', async () => {
  const deployment = {
    chainId: 4663,
    contractAddress: '0x1111111111111111111111111111111111111111',
  };
  const fetcher: typeof fetch = async (url) =>
    ({
      ok: true,
      text: async () =>
        JSON.stringify(
          String(url).endsWith('/assets')
            ? {
                assets: [
                  {
                    tokenSymbol: 'AAPL',
                    deployments: [deployment],
                    currentMultiplier: '1.25',
                    status: 'ASSET_STATUS_ACTIVE',
                  },
                ],
              }
            : {
                quotes: [
                  {
                    tokenSymbol: 'AAPL',
                    deployments: [deployment],
                    bid: '100',
                    ask: '102',
                    currency: 'USD',
                    isTradingHalt: true,
                    generatedAt: '2026-12-20T15:00:00Z',
                  },
                ],
              }
        ),
    }) as Response;
  const text = await marketPreviewMessage({ kind: 'robinhood', symbol: 'AAPL' }, 'zh', fetcher);
  assert.match(text, /125/);
  assert.match(text, /停牌标记：是/);
  assert.match(text, /尚未独立核验/);
});

test('renders a size-specific indicative Variational quote', async () => {
  assert.deepEqual(parseMarketPreview('variational BTC-PERP perpetual size_1k'), {
    kind: 'variational',
    symbol: 'BTC-PERP',
    contractType: 'perpetual',
    size: 'size_1k',
  });
  assert.deepEqual(parseMarketPreview('VARIATIONAL btc-perp PERPETUAL SIZE_1K'), {
    kind: 'variational',
    symbol: 'BTC-PERP',
    contractType: 'perpetual',
    size: 'size_1k',
  });
  assert.deepEqual(parseMarketPreview('variational ETH-PERP SWAP BASE'), {
    kind: 'variational',
    symbol: 'ETH-PERP',
    contractType: 'swap',
    size: 'base',
  });
  assert.equal(parseMarketPreview('variational BTC-PERP perpetual unknown'), null);
  const fetcher: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        listings: [
          {
            ticker: 'BTC-PERP',
            contract_type: 'perpetual',
            mark_price: '100',
            volume_24h: '500',
            open_interest: { long_open_interest: '20', short_open_interest: '10' },
            funding: null,
            quotes: { updated_at: new Date().toISOString(), size_1k: { bid: '99', ask: '101' } },
          },
        ],
      })
    );
  const text = await marketPreviewMessage(
    {
      kind: 'variational',
      symbol: 'BTC-PERP',
      contractType: 'perpetual',
      size: 'size_1k',
    },
    'en',
    fetcher
  );
  assert.match(text, /Indicative quote \(size_1k\): bid 99 \/ ask 101 USDC/);
  assert.match(text, /Execution and risk rating are unavailable/);
});
