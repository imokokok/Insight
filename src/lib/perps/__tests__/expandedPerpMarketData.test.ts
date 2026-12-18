import {
  parseAsterCandidate,
  parseHyperliquidCandidate,
  readExpandedPerpMarket,
} from '../expandedPerpMarketData';

const now = 1700000000000;
const contexts = [{ universe: [{ name: 'SOL', szDecimals: 3, maxLeverage: 20 }] }],
  ctx = [
    { markPx: '100', oraclePx: '99', funding: '-0.01', openInterest: '100', dayNtlVlm: '1000' },
  ];
const snapshot = {
  coin: 'SOL',
  time: now - 1000,
  levels: [[{ px: '99', sz: '2', n: 1 }], [{ px: '101', sz: '2', n: 1 }]],
};

test('reads candidate Hyperliquid contexts with a fresh matching book', () => {
  expect(parseHyperliquidCandidate('SOL', [contexts[0], ctx], snapshot, now)).toMatchObject({
    asset: 'SOL',
    status: 'REVIEW_REQUIRED',
    bookAgeSeconds: 1,
  });
  expect(() =>
    parseHyperliquidCandidate('SOL', [contexts[0], ctx], { ...snapshot, coin: 'ETH' }, now)
  ).toThrow('BOOK_UNAVAILABLE');
  expect(() => parseHyperliquidCandidate('SOL', [contexts[0], ctx], snapshot, now + 31000)).toThrow(
    'BOOK_UNAVAILABLE'
  );
});
test('reads Aster candidate only with matching active perpetual', () => {
  const premium = {
    symbol: 'SOLUSDT',
    markPrice: '100',
    indexPrice: '99',
    lastFundingRate: '0.01',
    time: now,
  };
  const symbols = [
    { symbol: 'SOLUSDT', status: 'TRADING', contractType: 'PERPETUAL', requiredMarginPercent: '5' },
  ];
  expect(parseAsterCandidate('SOL', premium, { symbols }, now)).toMatchObject({
    status: 'REVIEW_REQUIRED',
  });
  expect(() =>
    parseAsterCandidate('SOL', { ...premium, symbol: 'ETHUSDT' }, { symbols }, now)
  ).toThrow('UNAVAILABLE');
});
test('rejects non-candidates before network access', async () => {
  await expect(
    readExpandedPerpMarket('xyz', 'UNKNOWN', (() => {
      throw new Error('unexpected fetch');
    }) as typeof fetch)
  ).rejects.toThrow('CANDIDATE_UNAVAILABLE');
});
test('maps xyz market names using the venue-qualified coin', () => {
  const xyzContexts = [{ universe: [{ name: 'xyz:XYZ100', szDecimals: 2, maxLeverage: 20 }] }, ctx];
  expect(
    parseHyperliquidCandidate(
      'XYZ100',
      xyzContexts,
      { ...snapshot, coin: 'xyz:XYZ100' },
      now,
      'xyz'
    )
  ).toMatchObject({ venue: 'xyz', asset: 'XYZ100', status: 'REVIEW_REQUIRED' });
});

test('includes the US cash reference session for xyz indices', () => {
  const at = Date.parse('2026-03-09T13:30:00Z');
  const result = parseHyperliquidCandidate(
    'XYZ100',
    [{ universe: [{ name: 'xyz:XYZ100', szDecimals: 2, maxLeverage: 20 }] }, ctx],
    { ...snapshot, coin: 'xyz:XYZ100', time: at },
    at,
    'xyz'
  );
  expect(result).toMatchObject({
    cashSession: { calendar: 'NYSE_CORE', status: 'open', opensAt: '2026-03-09T13:30:00.000Z' },
  });
});

test('includes commodity benchmark hours without assuming the holiday calendar', () => {
  const at = Date.parse('2026-03-09T15:00:00Z');
  const data = [{ universe: [{ name: 'xyz:GOLD', szDecimals: 2, maxLeverage: 20 }] }, ctx];
  const book = { ...snapshot, coin: 'xyz:GOLD', time: at };
  expect(parseHyperliquidCandidate('GOLD', data, book, at, 'xyz')).toMatchObject({
    benchmarkSession: { benchmark: 'COMEX GC', effectiveSession: 'unknown' },
  });
  expect(
    parseHyperliquidCandidate('GOLD', data, book, at, 'xyz', {
      source: 'dated exchange calendar',
      dates: { '2026-03-09': 'regular' },
    })
  ).toMatchObject({ benchmarkSession: { effectiveSession: 'open' } });
});
