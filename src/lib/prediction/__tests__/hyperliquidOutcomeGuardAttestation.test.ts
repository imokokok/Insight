import { hashTypedData, verifyTypedData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  HYPERLIQUID_OUTCOME_ATTESTATION_DOMAIN,
  HYPERLIQUID_OUTCOME_ATTESTATION_TYPES,
  attestHyperliquidOutcomeGuardResult,
  hyperliquidOutcomeAssessmentHash,
  hyperliquidOutcomeAttestationTypedData,
} from '../hyperliquidOutcomeGuardAttestation';

import type { HyperliquidOutcomeGuardResult } from '../hyperliquidOutcomeGuard';

const account = privateKeyToAccount(
  '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
);
const assessedAt = Date.parse('2026-12-09T00:00:00.000Z');
const issuedAt = Math.floor(assessedAt / 1_000) + 1;

function guard(): HyperliquidOutcomeGuardResult {
  return {
    schema: 'insight.hyperliquid-hip4-outcome-guard.v1',
    verdict: 'CAUTION',
    protocolId: 'hyperliquid-hip4-outcomes-mainnet',
    action: 'buy_side_1',
    evaluatedAt: new Date(assessedAt).toISOString(),
    scope: {
      venue: 'hyperliquid',
      network: 'hyperliquid:mainnet',
      transactionAuthority: 'none',
      valuation: 'venue_implied_quote_not_true_probability',
    },
    market: {
      outcomeId: 77,
      name: 'template:eventOutcome',
      description: 'event:Final|winner:Team B',
      templateClass: 'eventOutcome',
      underlying: null,
      expiry: null,
      expiryAt: null,
      targetPrice: null,
      settlementRule: null,
      bucketIndex: null,
      priceThresholds: null,
      settlementSeconds: null,
      priceDescription: null,
      sideNames: ['Team A', 'Team B'],
      supportedSettlementProfile: false,
      yesAssetId: null,
      noAssetId: null,
    },
    quotes: {
      side0Bid: 0.39,
      side0Ask: 0.41,
      side0Mid: 0.4,
      side1Bid: 0.57,
      side1Ask: 0.59,
      side1Mid: 0.58,
      side0ObservedAt: new Date(assessedAt).toISOString(),
      side1ObservedAt: new Date(assessedAt).toISOString(),
      selectedSideIndex: 1,
      selectedSideName: 'Team B',
      yesBid: null,
      yesAsk: null,
      yesMid: null,
      noBid: null,
      noAsk: null,
      noMid: null,
      selectedSideAsk: 0.59,
      selectedSideBid: 0.57,
      selectedSideMid: 0.58,
      selectedSideAssetId: 100_000_771,
      yesObservedAt: null,
      noObservedAt: null,
      observedAt: new Date(assessedAt).toISOString(),
      source: 'hyperliquid-info-l2Book',
      selectedSideDepth: { bids: [], asks: [], truncated: { bids: false, asks: false } },
    },
    checks: [{ id: 'template-review', status: 'caution', detail: 'Review settlement rules.' }],
    reasons: ['Settlement template has not been reviewed.'],
    next: { execution: 'not_performed', priorSeal: 'Read-only.' },
  };
}

describe('Hyperliquid HIP-4 outcome attestation', () => {
  it('signs the exact outcome, actual side, network and read-only guard hash', async () => {
    const result = await attestHyperliquidOutcomeGuardResult(guard(), {
      signer: account as never,
      now: () => issuedAt,
      trustAttester: async (address, time) =>
        address.toLowerCase() === account.address.toLowerCase() && time === issuedAt,
    });
    expect(result?.decisionHash).toBe(hyperliquidOutcomeAssessmentHash(result!.guard));
    expect(result?.attestation.data).toMatchObject({
      protocolId: 'hyperliquid-hip4-outcomes-mainnet',
      outcomeId: 77,
      action: 'buy_side_1',
      verdict: 1,
      validUntil: issuedAt + 59,
    });
    const typedData = hyperliquidOutcomeAttestationTypedData(result!.attestation.data);
    expect(result?.attestation.uid).toBe(hashTypedData(typedData));
    expect(
      await verifyTypedData({
        ...typedData,
        address: account.address,
        signature: result!.attestation.signature,
      })
    ).toBe(true);
    expect(result?.attestation.eip712).toEqual({
      domain: HYPERLIQUID_OUTCOME_ATTESTATION_DOMAIN,
      types: HYPERLIQUID_OUTCOME_ATTESTATION_TYPES,
      primaryType: 'HyperliquidOutcomeDecision',
    });
  });

  it('does not sign with an untrusted key or an expired assessment window', async () => {
    await expect(
      attestHyperliquidOutcomeGuardResult(guard(), {
        signer: account as never,
        now: () => issuedAt,
        trustAttester: async () => false,
      })
    ).resolves.toBeNull();
    await expect(
      attestHyperliquidOutcomeGuardResult(guard(), {
        signer: account as never,
        now: () => issuedAt + 60,
        trustAttester: async () => true,
      })
    ).resolves.toBeNull();
  });
});
