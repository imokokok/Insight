import { hashTypedData, keccak256, toBytes, verifyTypedData } from 'viem';

import { canonicalJsonString } from '../../src/lib/utils/canonicalJson.ts';

import { isTrustedInsightAttester } from './key-registry.ts';

import type { KeyRegistry } from 'verify-insight-receipt';

export const HYPERLIQUID_OUTCOME_DECISION_SCHEMA =
  'insight.hyperliquid-hip4-outcome-decision.v1' as const;
export const HYPERLIQUID_OUTCOME_DOMAIN = {
  name: 'Insight Hyperliquid HIP-4 Outcome Guard',
  version: '1',
  chainId: 1,
} as const;
export const HYPERLIQUID_OUTCOME_TYPES = {
  HyperliquidOutcomeDecision: [
    { name: 'assessmentHash', type: 'bytes32' },
    { name: 'protocolId', type: 'string' },
    { name: 'outcomeId', type: 'uint256' },
    { name: 'action', type: 'string' },
    { name: 'verdict', type: 'uint8' },
    { name: 'issuedAt', type: 'uint256' },
    { name: 'validUntil', type: 'uint256' },
    { name: 'schemaVersion', type: 'uint256' },
  ],
} as const;

const HASH = /^0x[\da-f]{64}$/i;
const ADDRESS = /^0x[\da-f]{40}$/i;
const SIGNATURE = /^0x[\da-f]{130}$/i;
const MAX_VALIDITY_SECONDS = 60;
type HyperliquidOutcomeProtocol =
  | 'hyperliquid-hip4-outcomes-mainnet'
  | 'hyperliquid-hip4-outcomes-testnet';
type HyperliquidOutcomeAction = 'buy_side_0' | 'buy_side_1' | 'sell_side_0' | 'sell_side_1';

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

type ExpectedHip4Decision = {
  outcomeId: number;
  action: HyperliquidOutcomeAction;
  protocolId: HyperliquidOutcomeProtocol;
};

function validGuardIdentity(
  guard: Record<string, unknown>,
  expected: ExpectedHip4Decision,
  sideIndex: 0 | 1,
  expectedNetwork: string
): boolean {
  const market = isRecord(guard.market) ? guard.market : null;
  const scope = isRecord(guard.scope) ? guard.scope : null;
  const quotes = isRecord(guard.quotes) ? guard.quotes : null;
  if (!market || !scope || !quotes || !Array.isArray(market.sideNames)) return false;
  return (
    guard.schema === 'insight.hyperliquid-hip4-outcome-guard.v1' &&
    guard.protocolId === expected.protocolId &&
    guard.action === expected.action &&
    ['ALLOW', 'CAUTION', 'BLOCK'].includes(String(guard.verdict)) &&
    scope.venue === 'hyperliquid' &&
    scope.network === expectedNetwork &&
    scope.transactionAuthority === 'none' &&
    scope.valuation === 'venue_implied_quote_not_true_probability' &&
    market.outcomeId === expected.outcomeId &&
    market.sideNames.length === 2 &&
    quotes.selectedSideIndex === sideIndex &&
    quotes.selectedSideName === market.sideNames[sideIndex] &&
    quotes.selectedSideAssetId === 100_000_000 + 10 * expected.outcomeId + sideIndex
  );
}

function validGuardEvidence(guard: Record<string, unknown>, decisionHash: unknown): boolean {
  return (
    Number.isSafeInteger(Date.parse(String(guard.evaluatedAt))) &&
    Array.isArray(guard.checks) &&
    guard.checks.length >= 1 &&
    guard.checks.length <= 32 &&
    Array.isArray(guard.reasons) &&
    guard.reasons.length <= 32 &&
    HASH.test(String(decisionHash))
  );
}

function validAttestationEnvelope(
  attestation: Record<string, unknown>,
  data: Record<string, unknown>,
  expected: ExpectedHip4Decision,
  verdict: number,
  decisionHash: unknown
): boolean {
  return (
    attestation.type === 'HyperliquidOutcomeDecision' &&
    attestation.schemaVersion === 1 &&
    HASH.test(String(attestation.uid)) &&
    ADDRESS.test(String(attestation.attester)) &&
    SIGNATURE.test(String(attestation.signature)) &&
    attestation.attesterLabel === 'Insight HIP-4 outcome attester' &&
    attestation.validForSeconds === MAX_VALIDITY_SECONDS &&
    HASH.test(String(data.assessmentHash)) &&
    data.protocolId === expected.protocolId &&
    data.outcomeId === expected.outcomeId &&
    data.action === expected.action &&
    data.verdict === verdict &&
    data.schemaVersion === 1 &&
    Number.isSafeInteger(data.issuedAt) &&
    Number.isSafeInteger(data.validUntil) &&
    String(data.assessmentHash).toLowerCase() === String(decisionHash).toLowerCase() &&
    canonicalJsonString(attestation.eip712) ===
      canonicalJsonString({
        domain: HYPERLIQUID_OUTCOME_DOMAIN,
        types: HYPERLIQUID_OUTCOME_TYPES,
        primaryType: 'HyperliquidOutcomeDecision',
      })
  );
}

function validAttestationTimeWindow(
  guard: Record<string, unknown>,
  attestation: Record<string, unknown>,
  data: Record<string, unknown>,
  now: number
): boolean {
  const issuedAt = data.issuedAt as number;
  const validUntil = data.validUntil as number;
  const assessedAt = Math.floor(Date.parse(String(guard.evaluatedAt)) / 1_000);
  return (
    validUntil > issuedAt &&
    validUntil - issuedAt <= MAX_VALIDITY_SECONDS &&
    attestation.signedAt === new Date(issuedAt * 1_000).toISOString() &&
    issuedAt >= assessedAt &&
    validUntil <= assessedAt + MAX_VALIDITY_SECONDS &&
    validUntil > now &&
    issuedAt <= now + 5
  );
}

/** Verify signed quote evidence is bound to the selected HIP-4 outcome, side, and network. */
export async function verifyInsightHyperliquidOutcomeDecision(
  value: unknown,
  expected: ExpectedHip4Decision,
  registry: KeyRegistry,
  now = Math.floor(Date.now() / 1_000)
): Promise<{ guard: Record<string, unknown>; validUntil: number }> {
  const root =
    isRecord(value) && value.success === true && isRecord(value.data) ? value.data : value;
  if (
    !isRecord(root) ||
    root.schema !== HYPERLIQUID_OUTCOME_DECISION_SCHEMA ||
    !isRecord(root.guard) ||
    !isRecord(root.attestation)
  )
    throw new Error('HIP4_ATTESTATION_INVALID');

  const guard = root.guard;
  const attestation = root.attestation;
  const data = isRecord(attestation.data) ? attestation.data : null;
  const verdict =
    guard.verdict === 'ALLOW'
      ? 0
      : guard.verdict === 'CAUTION'
        ? 1
        : guard.verdict === 'BLOCK'
          ? 2
          : -1;
  const sideIndex = expected.action.endsWith('_0') ? 0 : 1;
  const expectedNetwork =
    expected.protocolId === 'hyperliquid-hip4-outcomes-mainnet'
      ? 'hyperliquid:mainnet'
      : 'hyperliquid:testnet';

  if (
    !validGuardIdentity(guard, expected, sideIndex, expectedNetwork) ||
    !validGuardEvidence(guard, root.decisionHash) ||
    !data ||
    !validAttestationEnvelope(attestation, data, expected, verdict, root.decisionHash) ||
    !validAttestationTimeWindow(guard, attestation, data, now)
  )
    throw new Error('HIP4_ATTESTATION_INVALID');

  const digest = keccak256(toBytes(canonicalJsonString(guard)));
  if (
    digest.toLowerCase() !== String(root.decisionHash).toLowerCase() ||
    digest.toLowerCase() !== String(data.assessmentHash).toLowerCase()
  )
    throw new Error('HIP4_ASSESSMENT_HASH_MISMATCH');

  const typedData = {
    domain: HYPERLIQUID_OUTCOME_DOMAIN,
    types: HYPERLIQUID_OUTCOME_TYPES,
    primaryType: 'HyperliquidOutcomeDecision' as const,
    message: {
      assessmentHash: data.assessmentHash as `0x${string}`,
      protocolId: expected.protocolId,
      outcomeId: BigInt(expected.outcomeId),
      action: expected.action,
      verdict: verdict as 0 | 1 | 2,
      issuedAt: BigInt(data.issuedAt as number),
      validUntil: BigInt(data.validUntil as number),
      schemaVersion: 1n,
    },
  };
  if (
    hashTypedData(typedData).toLowerCase() !== String(attestation.uid).toLowerCase() ||
    !(await verifyTypedData({
      ...typedData,
      address: attestation.attester as `0x${string}`,
      signature: attestation.signature as `0x${string}`,
    }))
  )
    throw new Error('HIP4_SIGNATURE_INVALID');
  if (!isTrustedInsightAttester(registry, String(attestation.attester), data.issuedAt as number))
    throw new Error('HIP4_SIGNER_UNTRUSTED');
  return { guard, validUntil: data.validUntil as number };
}
