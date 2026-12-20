import { normalizeRobinhoodStockQuote, previewRobinhoodStockQuote } from '../stockQuotePreview';

const deployment = { chainId: 4663, contractAddress: '0x1111111111111111111111111111111111111111' };
const assets = {
  assets: [
    {
      tokenSymbol: 'AAPL',
      deployments: [deployment],
      currentMultiplier: '1.25',
      status: 'ASSET_STATUS_ACTIVE',
    },
  ],
};
const quotes = {
  quotes: [
    {
      tokenSymbol: 'AAPL',
      deployments: [deployment],
      bid: '100',
      ask: '102',
      currency: 'USD',
      isTradingHalt: false,
      generatedAt: '2026-12-20T15:00:00Z',
    },
  ],
};

test('normalizes underlying quotes using the current token multiplier', () => {
  expect(normalizeRobinhoodStockQuote('AAPL', assets, quotes)).toMatchObject({
    source: 'robinhood-issuer',
    tokenBidUsd: 125,
    tokenAskUsd: 127.5,
    multiplier: '1.25',
    isTradingHalt: false,
  });
});

test('rejects mismatched deployments, inactive assets and crossed quotes', () => {
  expect(() =>
    normalizeRobinhoodStockQuote('AAPL', assets, {
      quotes: [{ ...quotes.quotes[0], deployments: [{ ...deployment, chainId: 1 }] }],
    })
  ).toThrow('QUOTE_UNAVAILABLE');
  expect(() =>
    normalizeRobinhoodStockQuote(
      'AAPL',
      {
        assets: [{ ...assets.assets[0], status: 'ASSET_STATUS_INACTIVE' }],
      },
      quotes
    )
  ).toThrow('ASSET_UNAVAILABLE');
  expect(() =>
    normalizeRobinhoodStockQuote('AAPL', assets, {
      quotes: [{ ...quotes.quotes[0], bid: '103' }],
    })
  ).toThrow('QUOTE_CROSSED');
});

test('preserves issuer halt and server timestamp in the read-only preview', async () => {
  const fetcher: typeof fetch = async (url) =>
    ({
      ok: true,
      text: async () =>
        JSON.stringify(
          String(url).endsWith('/assets')
            ? assets
            : {
                quotes: [{ ...quotes.quotes[0], isTradingHalt: true }],
              }
        ),
    }) as unknown as Response;
  await expect(previewRobinhoodStockQuote('AAPL', fetcher)).resolves.toMatchObject({
    isTradingHalt: true,
    generatedAt: '2026-12-20T15:00:00Z',
    retrievedAt: expect.any(String),
  });
});
