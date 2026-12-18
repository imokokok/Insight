import { parseHypercoreReserve, parseHypercoreSpot } from '../hypercoreMarketData';

const meta = {
  tokens: [
    { index: 0, name: 'USDC' },
    { index: 150, name: 'HYPE' },
  ],
  universe: [{ index: 107, name: '@107', tokens: [150, 0] }],
};
const reserve = {
  borrowYearlyRate: '0.05',
  supplyYearlyRate: '0.01',
  balance: '100',
  utilization: '0.2',
  oraclePx: '23.99',
  ltv: '0.5',
  totalSupplied: '125',
  totalBorrowed: '25',
};
const book = {
  coin: '@107',
  time: 1754450974231,
  levels: [[{ px: '23', sz: '2', n: 1 }], [{ px: '24', sz: '3', n: 1 }]],
};

test('maps lending token index independently of spot pair index', () => {
  expect(parseHypercoreReserve(meta, reserve, 150)).toMatchObject({
    tokenIndex: 150,
    tokenName: 'HYPE',
    observedAt: null,
  });
  expect(() => parseHypercoreReserve(meta, reserve, 107)).toThrow('TOKEN_NOT_FOUND');
});
test('maps spot pair to token indices and preserves book timestamp', () => {
  expect(parseHypercoreSpot(meta, book, 107)).toMatchObject({
    coin: '@107',
    baseTokenIndex: 150,
    quoteTokenIndex: 0,
    observedAt: new Date(book.time).toISOString(),
  });
  expect(() => parseHypercoreSpot(meta, { ...book, coin: '@150' }, 107)).toThrow('BOOK_MISMATCH');
  expect(() => parseHypercoreSpot(meta, book, 150)).toThrow('PAIR_NOT_FOUND');
});
test('rejects crossed and empty books', () => {
  expect(() => parseHypercoreSpot(meta, { ...book, levels: [[], []] }, 107)).toThrow(
    'BOOK_INVALID'
  );
  expect(() =>
    parseHypercoreSpot(
      meta,
      {
        ...book,
        levels: [[{ px: '25', sz: '1', n: 1 }], book.levels[1]],
      },
      107
    )
  ).toThrow('BOOK_INVALID');
});
