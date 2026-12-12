import { hashTypedData, verifyTypedData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  KALSHI_GUARD_ATTESTATION_DOMAIN,
  KALSHI_GUARD_ATTESTATION_TYPES,
  attestKalshiGuardResult,
  kalshiGuardAssessmentHash,
  kalshiGuardAttestationTypedData,
} from '../kalshiGuardAttestation';

import type { KalshiGuardResult } from '../kalshiGuard';

const PRIVATE_KEY = '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const ACCOUNT = privateKeyToAccount(PRIVATE_KEY);
const ASSESSED_AT = 1_800_000_000_000;
const ISSUED_AT = Math.floor(ASSESSED_AT / 1000) + 1;

function guard(overrides: Partial<KalshiGuardResult> = {}): KalshiGuardResult {
  return {
    schema: 'insight.kalshi-guard.v2',
    verdict: 'CAUTION',
    protocolId: 'kalshi-prediction-mainnet',
    action: 'buy_yes',
    evaluatedAt: new Date(ASSESSED_AT).toISOString(),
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
    timing: {
      evaluatedAtMs: ASSESSED_AT,
      quoteRetrievedAt: null,
      quoteSourceType: null,
      quoteSourceTimestamp: null,
      quoteSourceReceivedAt: null,
      quoteSourceAgeMs: null,
      quoteSourceClock: null,
      quoteSourceSequence: null,
      quoteSourceSubscriptionId: null,
      secondsToClose: null,
    },
    checks: [],
    reasons: [],
    metadataWarnings: [],
    disclosure: {
      oracleConsensus: 'not_applicable_to_event_markets',
      settlementEvidence: 'official_api_declared_not_independently_recomputable',
      execution: 'not_performed',
    },
    next: { execution: 'not_performed', priorSeal: 'Read-only assessment.' },
    ...overrides,
  };
}

describe('Kalshi Guard attestation', () => {
  it('signs the canonical read-only guard and binds its ticker, action and verdict', async () => {
    const result = await attestKalshiGuardResult(guard(), {
      signer: ACCOUNT as never,
      now: () => ISSUED_AT,
      trustAttester: async (address, issuedAt) =>
        address.toLowerCase() === ACCOUNT.address.toLowerCase() && issuedAt === ISSUED_AT,
    });

    expect(result).not.toBeNull();
    expect(result?.schema).toBe('insight.kalshi-guard-decision.v1');
    expect(result?.decisionHash).toBe(kalshiGuardAssessmentHash(result!.guard));
    expect(result?.attestation.data).toMatchObject({
      protocolId: 'kalshi-prediction-mainnet',
      marketTicker: 'KXBTC-26JUN30-B100000',
      action: 'buy_yes',
      verdict: 1,
      issuedAt: ISSUED_AT,
      validUntil: ISSUED_AT + 59,
    });
    expect(result?.attestation.uid).toBe(
      hashTypedData(kalshiGuardAttestationTypedData(result!.attestation.data) as never)
    );
    expect(
      await verifyTypedData({
        ...kalshiGuardAttestationTypedData(result!.attestation.data),
        address: ACCOUNT.address,
        signature: result!.attestation.signature,
      })
    ).toBe(true);
    expect(result?.attestation.eip712).toEqual({
      domain: KALSHI_GUARD_ATTESTATION_DOMAIN,
      types: KALSHI_GUARD_ATTESTATION_TYPES,
      primaryType: 'KalshiGuardDecision',
    });
  });

  it('fails closed when the signer is not in the published trust registry', async () => {
    await expect(
      attestKalshiGuardResult(guard(), {
        signer: ACCOUNT as never,
        now: () => ISSUED_AT,
        trustAttester: async () => false,
      })
    ).resolves.toBeNull();
  });

  it('can attest a read-only BLOCK result for a scalar market', async () => {
    const result = await attestKalshiGuardResult(
      guard({ verdict: 'BLOCK', market: { ...guard().market, marketType: 'scalar' } }),
      { signer: ACCOUNT as never, now: () => ISSUED_AT, trustAttester: async () => true }
    );

    expect(result?.guard.verdict).toBe('BLOCK');
    expect(result?.attestation.data.verdict).toBe(2);
  });

  it('does not sign stale assessments or malformed execution scopes', async () => {
    await expect(
      attestKalshiGuardResult(guard(), {
        signer: ACCOUNT as never,
        now: () => ISSUED_AT + 60,
        trustAttester: async () => true,
      })
    ).resolves.toBeNull();
    await expect(
      attestKalshiGuardResult(
        guard({ scope: { ...guard().scope, transactionAuthority: 'wallet' as never } }),
        { signer: ACCOUNT as never, now: () => ISSUED_AT, trustAttester: async () => true }
      )
    ).rejects.toThrow(/read-only schema/);
  });
});
