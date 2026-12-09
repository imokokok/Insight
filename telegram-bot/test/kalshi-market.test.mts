import assert from 'node:assert/strict';
import test from 'node:test';

import { hashTypedData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  KALSHI_GUARD_DECISION_SCHEMA,
  KALSHI_GUARD_DOMAIN,
  KALSHI_GUARD_TYPES,
  kalshiGuardCanonicalHash,
  verifyInsightKalshiGuardDecision,
} from '../src/kalshi-assessment.ts';
import {
  fetchKalshiEventChoice,
  fetchKalshiMarketReference,
  kalshiTickerFromReference,
} from '../src/market-data.ts';

const privateKey = '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const account = privateKeyToAccount(privateKey);
const now = 1_800_000_000;

test('Kalshi input accepts an exact ticker or a market URL and normalizes case', () => {
  assert.equal(kalshiTickerFromReference('kxbtc-26jun30-b100000'), 'KXBTC-26JUN30-B100000');
  assert.equal(
    kalshiTickerFromReference('https://kalshi.com/markets/kxbtc/bitcoin/kxbtc-26jun30-b100000'),
    'KXBTC-26JUN30-B100000'
  );
  assert.throws(
    () => kalshiTickerFromReference('https://evil.example/markets/KXBTC-26JUN30-B100000'),
    /KALSHI_MARKET_INVALID/
  );
  assert.throws(
    () => kalshiTickerFromReference('https://kalshi.com/events/KXBTC-26JUN30-B100000'),
    /KALSHI_MARKET_INVALID/
  );
});

test('Kalshi quote lookup returns only an open binary market and the selected-side quote', async () => {
  const calls: string[] = [];
  const quote = await fetchKalshiMarketReference('KXBTC-26JUN30-B100000', 'yes', async (input) => {
    calls.push(String(input));
    return Response.json({
      market: {
        ticker: 'KXBTC-26JUN30-B100000',
        market_type: 'binary',
        status: 'active',
        yes_sub_title: 'Bitcoin above $100,000 on June 30?',
        no_sub_title: null,
        yes_bid: 41,
        yes_ask: 43,
        no_bid: 56,
        no_ask: 58,
        close_time: '2026-06-30T20:00:00Z',
      },
    });
  });
  assert.equal(
    calls[0],
    'https://external-api.kalshi.com/trade-api/v2/markets/KXBTC-26JUN30-B100000'
  );
  assert.equal(quote.chosenSidePrice, 0.43);
  assert.equal(quote.title, 'Bitcoin above $100,000 on June 30?');
  assert.equal(quote.yesBid, 0.41);
  assert.equal(quote.noAsk, 0.58);
  assert.equal(quote.tickSize, 0.01);
  await assert.rejects(
    fetchKalshiMarketReference('KXBTC-26JUN30-B100000', 'yes', async () =>
      Response.json({
        market: {
          ticker: 'KXBTC-26JUN30-B100000',
          market_type: 'scalar',
          status: 'active',
          title: 'Scalar',
        },
      })
    ),
    /KALSHI_MARKET_NOT_ASSESSABLE/
  );
  await assert.rejects(
    fetchKalshiMarketReference('KXBTC-26JUN30-B100000', 'yes', async () =>
      Response.json({
        market: {
          ticker: 'KXBTC-26JUN30-B100000',
          market_type: 'binary',
          status: 'initialized',
          yes_sub_title: 'Future market',
        },
      })
    ),
    /KALSHI_MARKET_NOT_ASSESSABLE/
  );
});

test('Kalshi event choice loads bounded active binary contracts and preserves exclusivity metadata', async () => {
  const calls: string[] = [];
  const event = await fetchKalshiEventChoice('KX-ELECTION-26', async (input) => {
    calls.push(String(input));
    return Response.json({
      event: {
        event_ticker: 'KX-ELECTION-26',
        title: 'Election winner',
        mutually_exclusive: false,
        markets: [
          {
            ticker: 'KX-ELECTION-26-A',
            market_type: 'binary',
            status: 'active',
            title: 'Candidate A?',
          },
          {
            ticker: 'KX-ELECTION-26-B',
            market_type: 'BINARY',
            status: 'ACTIVE',
            yes_sub_title: 'Candidate B?',
          },
          {
            ticker: 'KX-ELECTION-26-C',
            market_type: 'scalar',
            status: 'active',
            title: 'Unsupported scalar',
          },
          {
            ticker: 'KX-ELECTION-26-D',
            market_type: 'binary',
            status: 'closed',
            title: 'Closed outcome',
          },
        ],
      },
    });
  });

  assert.equal(
    calls[0],
    'https://external-api.kalshi.com/trade-api/v2/events/KX-ELECTION-26?with_nested_markets=true'
  );
  assert.equal(event.mutuallyExclusive, false);
  assert.deepEqual(event.markets, [
    { ticker: 'KX-ELECTION-26-A', title: 'Candidate A?' },
    { ticker: 'KX-ELECTION-26-B', title: 'Candidate B?' },
  ]);
  await assert.rejects(
    fetchKalshiEventChoice('KX-ELECTION-26', async () =>
      Response.json({
        event: {
          event_ticker: 'KX-ELECTION-26',
          title: 'Election winner',
          markets: [],
        },
      })
    ),
    /KALSHI_EVENT_NO_OPEN_MARKETS/
  );
});

async function signedDecision() {
  const guard = {
    schema: 'insight.kalshi-guard.v2',
    verdict: 'CAUTION',
    protocolId: 'kalshi-prediction-mainnet',
    action: 'buy_yes',
    evaluatedAt: new Date(now * 1000).toISOString(),
    scope: {
      venue: 'kalshi',
      network: 'kalshi-mainnet',
      transactionAuthority: 'none',
      valuation: 'venue_quoted_probability',
      settlement: 'official_api_declared',
    },
    market: {
      ticker: 'KXBTC-26JUN30-B100000',
      eventTicker: 'KXBTC-26JUN30',
      seriesTicker: 'KXBTC',
      marketType: 'binary',
      title: 'Bitcoin above $100,000?',
      subtitle: null,
      status: 'active',
      closeTime: null,
      expirationTime: null,
      result: null,
      rulesPresent: true,
      settlementSources: [],
    },
    quotes: {
      yesBid: 0.41,
      yesAsk: 0.43,
      noBid: 0.56,
      noAsk: 0.58,
      yesProbability: 0.42,
      noProbability: 0.57,
      chosenSidePrice: 0.43,
      lastPrice: 0.42,
      volume: 12,
      volume24h: 2,
      openInterest: 4,
      liquidity: 3,
      orderbook: null,
    },
    fees: { feeType: 'quadratic', feeMultiplier: 0.07, makerFee: null },
    timing: { evaluatedAtMs: now * 1000, secondsToClose: 60_000 },
    checks: [],
    reasons: [],
    metadataWarnings: [],
    disclosure: {
      oracleConsensus: 'not_applicable_to_event_markets',
      settlementEvidence: 'official_api_declared_not_independently_recomputable',
      execution: 'not_performed',
    },
    next: { execution: 'not_performed', priorSeal: 'No transaction is created or submitted.' },
  };
  const assessmentHash = kalshiGuardCanonicalHash(guard);
  const data = {
    assessmentHash,
    protocolId: 'kalshi-prediction-mainnet',
    marketTicker: 'KXBTC-26JUN30-B100000',
    action: 'buy_yes',
    verdict: 1,
    issuedAt: now,
    validUntil: now + 60,
    schemaVersion: 1,
  };
  const typedData = {
    domain: KALSHI_GUARD_DOMAIN,
    types: KALSHI_GUARD_TYPES,
    primaryType: 'KalshiGuardDecision' as const,
    message: {
      ...data,
      verdict: 1 as const,
      issuedAt: BigInt(now),
      validUntil: BigInt(now + 60),
      schemaVersion: 1n,
    },
  };
  const signature = await account.signTypedData(typedData);
  return {
    value: {
      schema: KALSHI_GUARD_DECISION_SCHEMA,
      guard,
      decisionHash: assessmentHash,
      attestation: {
        type: 'KalshiGuardDecision',
        schemaVersion: 1,
        uid: hashTypedData(typedData),
        attester: account.address,
        attesterLabel: 'Insight Kalshi Guard attester',
        signedAt: new Date(now * 1000).toISOString(),
        validForSeconds: 60,
        signature,
        data,
        eip712: {
          domain: KALSHI_GUARD_DOMAIN,
          types: KALSHI_GUARD_TYPES,
          primaryType: 'KalshiGuardDecision',
        },
      },
    },
    guard,
  };
}

test('Kalshi attestation verifier binds the signed guard to the requested market and side', async () => {
  const signed = await signedDecision();
  const registry = {
    public_keys: [
      {
        key_id: 'test-key',
        public_key: account.address,
        revoked: false,
        role: 'attester',
        validFrom: new Date((now - 10) * 1000).toISOString(),
        validUntil: null,
      },
    ],
    revoked_keys: [],
  };
  const verified = await verifyInsightKalshiGuardDecision(
    signed.value,
    { marketTicker: 'KXBTC-26JUN30-B100000', action: 'buy_yes' },
    registry as never,
    now + 1
  );
  assert.equal(verified.guard.verdict, 'CAUTION');
  assert.equal(verified.validUntil, now + 60);
  await assert.rejects(
    verifyInsightKalshiGuardDecision(
      signed.value,
      { marketTicker: 'KXBTC-26JUN30-B100001', action: 'buy_yes' },
      registry as never,
      now + 1
    ),
    /KALSHI_ATTESTATION_INVALID/
  );
  await assert.rejects(
    verifyInsightKalshiGuardDecision(
      signed.value,
      { marketTicker: 'KXBTC-26JUN30-B100000', action: 'buy_no' },
      registry as never,
      now + 1
    ),
    /KALSHI_ATTESTATION_INVALID/
  );
});
