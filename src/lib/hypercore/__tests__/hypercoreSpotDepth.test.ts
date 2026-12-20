import { parseHypercoreSpot } from '../hypercoreMarketData';
import { estimateHypercoreSpotDepth, previewHypercoreSpotDepth } from '../hypercoreSpotDepth';

const meta = {
  tokens: [
    { index: 0, name: 'USDC' },
    { index: 150, name: 'HYPE' },
  ],
  universe: [{ index: 107, name: '@107', tokens: [150, 0] }],
};
const book = {
  coin: '@107',
  time: 1754450974231,
  levels: [
    [
      { px: '9', sz: '2', n: 1 },
      { px: '8', sz: '3', n: 1 },
    ],
    [
      { px: '10', sz: '2', n: 1 },
      { px: '12', sz: '3', n: 1 },
    ],
  ],
};
const snapshot = parseHypercoreSpot(meta, book, 107);

test('estimates buys and sells across visible levels', () => {
  expect(estimateHypercoreSpotDepth(snapshot, 'buy', 3)).toMatchObject({
    filledBase: 3,
    unfilledBase: 0,
    quoteAmount: 32,
    averagePrice: 32 / 3,
    bestPrice: 10,
    fullyCovered: true,
  });
  expect(estimateHypercoreSpotDepth(snapshot, 'sell', 3)).toMatchObject({
    filledBase: 3,
    quoteAmount: 26,
    averagePrice: 26 / 3,
    bestPrice: 9,
  });
});

test('reports partial coverage without extrapolating liquidity', () => {
  expect(estimateHypercoreSpotDepth(snapshot, 'buy', 8)).toMatchObject({
    filledBase: 5,
    unfilledBase: 3,
    quoteAmount: 56,
    fullyCovered: false,
  });
});

test('rejects invalid sizes and incorrectly ordered levels', () => {
  for (const size of [0, -1, Infinity, NaN]) {
    expect(() => estimateHypercoreSpotDepth(snapshot, 'buy', size)).toThrow('INPUT_INVALID');
  }
  expect(() =>
    estimateHypercoreSpotDepth({ ...snapshot, asks: [...snapshot.asks].reverse() }, 'buy', 1)
  ).toThrow('LEVEL_INVALID');
});

test('reads a named market and retains the source timestamp', async () => {
  const fetcher: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { type: string; coin?: string };
    if (body.type === 'l2Book') expect(body.coin).toBe('@107');
    return {
      ok: true,
      text: async () => JSON.stringify(body.type === 'spotMeta' ? meta : book),
    } as unknown as Response;
  };
  await expect(previewHypercoreSpotDepth('HYPE', 'buy', 3, fetcher)).resolves.toMatchObject({
    coin: '@107',
    quoteAmount: 32,
    observedAt: new Date(book.time).toISOString(),
    retrievedAt: expect.any(String),
  });
});
