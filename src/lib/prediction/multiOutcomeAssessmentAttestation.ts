import { hashTypedData, keccak256, toBytes } from 'viem';

import { getAttesterAccount } from '@/lib/attestations/attesterAccount';
import { canonicalJsonString } from '@/lib/utils/canonicalJson';

export const MULTI_OUTCOME_ASSESSMENT_ATTESTATION_SCHEMA =
  'insight.multi-outcome-market-assessment-attestation.v1' as const;
export const MULTI_OUTCOME_ASSESSMENT_ATTESTATION_VALID_FOR_SECONDS = 60;
export const MULTI_OUTCOME_ASSESSMENT_DOMAIN = {
  name: 'Insight Multi-Outcome Market Assessment',
  version: '1',
  chainId: 1,
} as const;
export const MULTI_OUTCOME_ASSESSMENT_TYPES = {
  MultiOutcomeMarketAssessment: [
    { name: 'assessmentHash', type: 'bytes32' },
    { name: 'venue', type: 'string' },
    { name: 'network', type: 'string' },
    { name: 'groupId', type: 'string' },
    { name: 'verdict', type: 'uint8' },
    { name: 'issuedAt', type: 'uint256' },
    { name: 'validUntil', type: 'uint256' },
    { name: 'schemaVersion', type: 'uint256' },
  ],
} as const;

/** Short-lived signature over a complete read-only outcome-group assessment. */
export async function attestMultiOutcomeAssessment(assessment: Record<string, unknown>) {
  const group = assessment.group as Record<string, unknown> | undefined;
  const scope = assessment.scope as Record<string, unknown> | undefined;
  if (
    assessment.schema !== 'insight.multi-outcome-market-assessment.v1' ||
    !['polymarket', 'kalshi', 'hyperliquid_hip4'].includes(String(assessment.venue)) ||
    typeof assessment.network !== 'string' ||
    typeof group?.id !== 'string' ||
    !['ALLOW', 'CAUTION', 'BLOCK'].includes(String(assessment.verdict)) ||
    !Array.isArray(assessment.candidates) ||
    assessment.candidates.length < 2 ||
    assessment.candidates.length > 101 ||
    scope?.transactionAuthority !== 'none' ||
    scope?.outcomeForecast !== 'not_provided' ||
    scope?.execution !== 'not_performed'
  ) {
    throw new TypeError('Malformed read-only multi-outcome assessment for attestation');
  }
  const account = await getAttesterAccount();
  if (!account) return null;
  const assessmentHash = keccak256(toBytes(canonicalJsonString(assessment)));
  const issuedAt = Math.floor(Date.now() / 1000);
  const validUntil = issuedAt + MULTI_OUTCOME_ASSESSMENT_ATTESTATION_VALID_FOR_SECONDS;
  const verdict = assessment.verdict === 'ALLOW' ? 0 : assessment.verdict === 'CAUTION' ? 1 : 2;
  const message = {
    assessmentHash,
    venue: String(assessment.venue),
    network: assessment.network,
    groupId: group.id,
    verdict,
    issuedAt: BigInt(issuedAt),
    validUntil: BigInt(validUntil),
    schemaVersion: 1n,
  };
  const typedData = {
    domain: MULTI_OUTCOME_ASSESSMENT_DOMAIN,
    types: MULTI_OUTCOME_ASSESSMENT_TYPES,
    primaryType: 'MultiOutcomeMarketAssessment' as const,
    message,
  };
  const signature = await account.signTypedData(typedData);
  return {
    schema: MULTI_OUTCOME_ASSESSMENT_ATTESTATION_SCHEMA,
    decisionHash: assessmentHash,
    attestation: {
      type: 'MultiOutcomeMarketAssessment' as const,
      schemaVersion: 1 as const,
      uid: hashTypedData(typedData),
      attester: account.address,
      signedAt: new Date(issuedAt * 1000).toISOString(),
      validForSeconds: MULTI_OUTCOME_ASSESSMENT_ATTESTATION_VALID_FOR_SECONDS,
      signature,
      data: {
        assessmentHash,
        venue: assessment.venue,
        network: assessment.network,
        groupId: group.id,
        verdict,
        issuedAt,
        validUntil,
        schemaVersion: 1,
      },
      eip712: {
        domain: MULTI_OUTCOME_ASSESSMENT_DOMAIN,
        types: MULTI_OUTCOME_ASSESSMENT_TYPES,
        primaryType: 'MultiOutcomeMarketAssessment',
      },
    },
  };
}
