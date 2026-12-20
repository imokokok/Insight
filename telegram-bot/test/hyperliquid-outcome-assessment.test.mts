import assert from 'node:assert/strict';
import test from 'node:test';

import { hashTypedData, keccak256, toBytes } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { canonicalJsonString } from '../../src/lib/utils/canonicalJson.ts';
import {
  HYPERLIQUID_OUTCOME_DECISION_SCHEMA,
  HYPERLIQUID_OUTCOME_DOMAIN,
  HYPERLIQUID_OUTCOME_TYPES,
  verifyInsightHyperliquidOutcomeDecision,
} from '../src/hyperliquid-outcome-assessment.ts';

const account = privateKeyToAccount(
  '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
);
const now = 1_900_000_010;
const input = {
  outcomeId: 77,
  protocolId: 'hyperliquid-hip4-outcomes-mainnet' as const,
  action: 'buy_side_1' as const,
};

function guard() {
  return {
    schema: 'insight.hyperliquid-hip4-outcome-guard.v1',
    verdict: 'CAUTION',
    protocolId: input.protocolId,
    action: input.action,
    evaluatedAt: new Date((now - 1) * 1_000).toISOString(),
    scope: {
      venue: 'hyperliquid',
      network: 'hyperliquid:mainnet',
      transactionAuthority: 'none',
      valuation: 'venue_implied_quote_not_true_probability',
    },
    market: {
      outcomeId: input.outcomeId,
      name: 'template:eventOutcome',
      sideNames: ['Team A', 'Team B'],
    },
    quotes: {
      selectedSideIndex: 1,
      selectedSideName: 'Team B',
      selectedSideAssetId: 100_000_771,
    },
    checks: [{ id: 'template-review', status: 'caution', detail: 'Review rules.' }],
    reasons: ['Settlement template needs review.'],
    next: { execution: 'not_performed' },
  };
}

async function signedDecision() {
  const assessment = guard();
  const assessmentHash = keccak256(toBytes(canonicalJsonString(assessment)));
  const issuedAt = now - 1;
  const validUntil = issuedAt + 60;
  const data = {
    assessmentHash,
    protocolId: input.protocolId,
    outcomeId: input.outcomeId,
    action: input.action,
    verdict: 1,
    issuedAt,
    validUntil,
    schemaVersion: 1,
  };
  const typedData = {
    domain: HYPERLIQUID_OUTCOME_DOMAIN,
    types: HYPERLIQUID_OUTCOME_TYPES,
    primaryType: 'HyperliquidOutcomeDecision' as const,
    message: {
      assessmentHash,
      protocolId: input.protocolId,
      outcomeId: BigInt(input.outcomeId),
      action: input.action,
      verdict: 1 as const,
      issuedAt: BigInt(issuedAt),
      validUntil: BigInt(validUntil),
      schemaVersion: 1n,
    },
  };
  return {
    schema: HYPERLIQUID_OUTCOME_DECISION_SCHEMA,
    guard: assessment,
    decisionHash: assessmentHash,
    attestation: {
      type: 'HyperliquidOutcomeDecision',
      schemaVersion: 1,
      uid: hashTypedData(typedData),
      attester: account.address,
      attesterLabel: 'Insight HIP-4 outcome attester',
      signedAt: new Date(issuedAt * 1_000).toISOString(),
      validForSeconds: 60,
      signature: await account.signTypedData(typedData),
      data,
      eip712: {
        domain: HYPERLIQUID_OUTCOME_DOMAIN,
        types: HYPERLIQUID_OUTCOME_TYPES,
        primaryType: 'HyperliquidOutcomeDecision',
      },
    },
  };
}

function registry() {
  return {
    public_keys: [
      {
        key_id: 'hip4-test-attester',
        public_key: account.address,
        revoked: false,
        role: 'attester',
        validFrom: new Date((now - 100) * 1_000).toISOString(),
        validUntil: null,
      },
    ],
    revoked_keys: [],
  };
}

test('HIP-4 attestation verifies the exact selected outcome side and trusted signer', async () => {
  const result = await verifyInsightHyperliquidOutcomeDecision(
    await signedDecision(),
    input,
    registry(),
    now
  );
  assert.equal(
    result.guard.market && (result.guard.market as Record<string, unknown>).outcomeId,
    77
  );
  assert.equal(result.validUntil, now + 59);
});

test('HIP-4 verifier rejects a mismatched side and a modified signed quote payload', async () => {
  const decision = await signedDecision();
  await assert.rejects(
    verifyInsightHyperliquidOutcomeDecision(
      decision,
      { ...input, action: 'buy_side_0' },
      registry(),
      now
    ),
    /HIP4_ATTESTATION_INVALID/
  );
  const tampered = {
    ...decision,
    guard: { ...decision.guard, market: { ...decision.guard.market, outcomeId: 78 } },
  };
  await assert.rejects(
    verifyInsightHyperliquidOutcomeDecision(tampered, input, registry(), now),
    /HIP4_ATTESTATION_INVALID|HIP4_ASSESSMENT_HASH_MISMATCH/
  );
});
