import { CLOSED_PERP_CANDIDATES } from '../closedPerpCandidates';
import { parseVariationalMarket } from '../variationalMarketData';

const now = Date.parse('2026-12-18T00:00:30Z');
const perpetual = {
  ticker: 'BTC-PERP',
  contract_type: 'perpetual',
  mark_price: '100',
  volume_24h: '500',
  open_interest: { long_open_interest: '20', short_open_interest: '10' },
  funding: {
    last: { annualized_rate: '-0.01', interval_rate: '-0.001' },
    next: null,
    interval_seconds: 28800,
    next_timestamp: 1797552000,
  },
  quotes: { updated_at: '2026-12-18T00:00:00Z', size_1k: { bid: '99', ask: '101' } },
};
const payload = { listings: [perpetual] };

test('returns the exact indicative size and preserves funding units', () => {
  const result = parseVariationalMarket(payload, 'BTC-PERP', 'perpetual', 'size_1k', 60, now);
  expect(result.quote).toMatchObject({ kind: 'indicative', size: 'size_1k', ageSeconds: 30 });
  expect(result.funding).toMatchObject({ last: { interval_rate: '-0.001' } });
  expect(result.telegramEligibility).toMatchObject({
    status: 'SOURCE_REPORTED',
    allowEligible: false,
    decision: 'BLOCK',
  });
});
test('keeps THORChain cross-chain swap explicitly out of scope', () => {
  expect(CLOSED_PERP_CANDIDATES.thorchainSwap).toMatchObject({
    status: 'UNMAPPED',
    allowEligible: false,
  });
});

test('rejects unavailable size, stale quotes and wrong contract', () => {
  expect(() =>
    parseVariationalMarket(payload, 'BTC-PERP', 'perpetual', 'size_1m', 60, now)
  ).toThrow('QUOTE_UNAVAILABLE');
  expect(() =>
    parseVariationalMarket(payload, 'BTC-PERP', 'perpetual', 'size_1k', 20, now)
  ).toThrow('QUOTE_STALE');
  expect(() => parseVariationalMarket(payload, 'BTC-PERP', 'swap', 'size_1k', 60, now)).toThrow(
    'MARKET_NOT_FOUND'
  );
});
test('parses swap funding separately and does not invent missing quotes', () => {
  const swap = { ...perpetual, ticker: 'XAU-SWAP', contract_type: 'swap', funding: null };
  expect(
    parseVariationalMarket({ listings: [swap] }, 'XAU-SWAP', 'swap', 'size_1k', 60, now).funding
  ).toBeNull();
  expect(() =>
    parseVariationalMarket(
      { listings: [{ ...swap, quotes: undefined }] },
      'XAU-SWAP',
      'swap',
      'size_1k',
      60,
      now
    )
  ).toThrow('QUOTE_UNAVAILABLE');
});
