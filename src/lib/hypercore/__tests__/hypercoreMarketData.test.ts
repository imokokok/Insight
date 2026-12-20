import {
  parseHypercoreReserve,
  parseHypercoreSpot,
  readHypercoreNamedReserve,
  readHypercoreNamedSpot,
  resolveHypercoreCandidateIndices,
  resolveHypercoreLendingIndex,
} from '../hypercoreMarketData';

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

test('resolves current indices from names and rejects ambiguous catalogs', () => {
  expect(resolveHypercoreCandidateIndices(meta, 'HYPE')).toEqual({
    tokenIndex: 150,
    pairIndex: 107,
  });
  expect(resolveHypercoreLendingIndex(meta, 'HYPE')).toBe(150);
  expect(() =>
    resolveHypercoreLendingIndex(
      { ...meta, tokens: [...meta.tokens, { index: 151, name: 'HYPE' }] },
      'HYPE'
    )
  ).toThrow('TOKEN_NAME_AMBIGUOUS');
  expect(() =>
    resolveHypercoreCandidateIndices(
      { ...meta, universe: [...meta.universe, { index: 108, name: '@108', tokens: [150, 0] }] },
      'HYPE'
    )
  ).toThrow('PAIR_NOT_FOUND');
});

test('reads named markets with the resolved lending token and spot coin', async () => {
  const requests: unknown[] = [];
  const fetcher: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { type: string };
    requests.push(body);
    const result = body.type === 'spotMeta' ? meta : body.type === 'l2Book' ? book : reserve;
    return {
      ok: true,
      text: async () => JSON.stringify(result),
    } as unknown as Response;
  };
  await expect(readHypercoreNamedReserve('HYPE', fetcher)).resolves.toMatchObject({
    tokenIndex: 150,
    tokenName: 'HYPE',
  });
  await expect(readHypercoreNamedSpot('HYPE', fetcher)).resolves.toMatchObject({
    pairIndex: 107,
    baseTokenName: 'HYPE',
    quoteTokenName: 'USDC',
  });
  expect(requests).toEqual([
    { type: 'spotMeta' },
    { type: 'borrowLendReserveState', token: 150 },
    { type: 'spotMeta' },
    { type: 'l2Book', coin: '@107' },
  ]);
});

test('maps HyperCore Info HTTP failures to a bounded reason', async () => {
  const fetcher: typeof fetch = async () =>
    ({ ok: false, status: 502, text: async () => '' }) as unknown as Response;

  await expect(readHypercoreNamedReserve('HYPE', fetcher)).rejects.toThrow(
    'HYPERCORE_INFO_HTTP_502'
  );
});
