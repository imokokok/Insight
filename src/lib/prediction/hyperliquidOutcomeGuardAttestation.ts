/** Short-lived EIP-712 attestation for a read-only HIP-4 selected-side guard. */

import { hashTypedData, keccak256, toBytes } from 'viem';

import {
  getAttesterAccount,
  getAttesterAddress,
  getSampleAttesterAddress,
} from '@/lib/attestations/attesterAccount';
import { buildKeyRegistryConfig, trustedAttesterEntry } from '@/lib/attestations/keyRegistryConfig';
import { canonicalJsonString } from '@/lib/utils/canonicalJson';
import { createLogger } from '@/lib/utils/logger';
import { nowInSeconds } from '@/lib/utils/time';

import type { HyperliquidOutcomeGuardResult } from './hyperliquidOutcomeGuard';

const logger = createLogger('HyperliquidHip4OutcomeAttestation');

export const HYPERLIQUID_OUTCOME_DECISION_SCHEMA =
  'insight.hyperliquid-hip4-outcome-decision.v1' as const;
export const HYPERLIQUID_OUTCOME_ATTESTATION_SCHEMA_VERSION = 1 as const;
export const HYPERLIQUID_OUTCOME_ATTESTATION_VALID_FOR_SECONDS = 60;
export const HYPERLIQUID_OUTCOME_ATTESTATION_PRIMARY_TYPE = 'HyperliquidOutcomeDecision' as const;
export const HYPERLIQUID_OUTCOME_ATTESTATION_DOMAIN = {
  name: 'Insight Hyperliquid HIP-4 Outcome Guard',
  version: '1',
  chainId: 1,
} as const;
export const HYPERLIQUID_OUTCOME_ATTESTATION_TYPES = {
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

export type HyperliquidOutcomeGuardAttestationData = {
  assessmentHash: `0x${string}`;
  protocolId: 'hyperliquid-hip4-outcomes-testnet' | 'hyperliquid-hip4-outcomes-mainnet';
  outcomeId: number;
  action: HyperliquidOutcomeGuardResult['action'];
  verdict: 0 | 1 | 2;
  issuedAt: number;
  validUntil: number;
  schemaVersion: typeof HYPERLIQUID_OUTCOME_ATTESTATION_SCHEMA_VERSION;
};

export function hyperliquidOutcomeAssessmentHash(
  guard: HyperliquidOutcomeGuardResult
): `0x${string}` {
  return keccak256(toBytes(canonicalJsonString(guard)));
}

export function hyperliquidOutcomeAttestationTypedData(
  data: HyperliquidOutcomeGuardAttestationData
) {
  return {
    domain: HYPERLIQUID_OUTCOME_ATTESTATION_DOMAIN,
    types: HYPERLIQUID_OUTCOME_ATTESTATION_TYPES,
    primaryType: HYPERLIQUID_OUTCOME_ATTESTATION_PRIMARY_TYPE,
    message: {
      ...data,
      outcomeId: BigInt(data.outcomeId),
      issuedAt: BigInt(data.issuedAt),
      validUntil: BigInt(data.validUntil),
      schemaVersion: BigInt(data.schemaVersion),
    },
  } as const;
}

export async function attestHyperliquidOutcomeGuardResult(
  guard: HyperliquidOutcomeGuardResult,
  dependencies: {
    signer?: Awaited<ReturnType<typeof getAttesterAccount>>;
    now?: () => number;
    trustAttester?: (address: string, issuedAt: number) => Promise<boolean>;
  } = {}
) {
  if (
    guard.schema !== 'insight.hyperliquid-hip4-outcome-guard.v1' ||
    !['hyperliquid-hip4-outcomes-testnet', 'hyperliquid-hip4-outcomes-mainnet'].includes(
      guard.protocolId
    ) ||
    guard.scope.venue !== 'hyperliquid' ||
    guard.scope.transactionAuthority !== 'none' ||
    guard.scope.valuation !== 'venue_implied_quote_not_true_probability' ||
    guard.market.outcomeId <= 0 ||
    !Number.isSafeInteger(Date.parse(guard.evaluatedAt))
  ) {
    throw new TypeError('HIP-4 outcome guard is outside the signed read-only schema');
  }
  const signer =
    dependencies.signer === undefined ? await getAttesterAccount() : dependencies.signer;
  if (!signer) return null;
  const issuedAt = (dependencies.now ?? nowInSeconds)();
  const assessedAt = Math.floor(Date.parse(guard.evaluatedAt) / 1_000);
  const validUntil = Math.min(
    issuedAt + HYPERLIQUID_OUTCOME_ATTESTATION_VALID_FOR_SECONDS,
    assessedAt + HYPERLIQUID_OUTCOME_ATTESTATION_VALID_FOR_SECONDS
  );
  if (!Number.isSafeInteger(issuedAt) || issuedAt < assessedAt || validUntil <= issuedAt)
    return null;
  const trustAttester = dependencies.trustAttester ?? isPublishedHyperliquidOutcomeAttester;
  if (!(await trustAttester(signer.address, issuedAt))) {
    logger.warn('HIP-4 guard signer is outside the published production key registry', {
      attester: signer.address,
    });
    return null;
  }
  const verdict = guard.verdict === 'ALLOW' ? 0 : guard.verdict === 'CAUTION' ? 1 : 2;
  const data: HyperliquidOutcomeGuardAttestationData = {
    assessmentHash: hyperliquidOutcomeAssessmentHash(guard),
    protocolId: guard.protocolId,
    outcomeId: guard.market.outcomeId,
    action: guard.action,
    verdict,
    issuedAt,
    validUntil,
    schemaVersion: HYPERLIQUID_OUTCOME_ATTESTATION_SCHEMA_VERSION,
  };
  const typedData = hyperliquidOutcomeAttestationTypedData(data);
  const signature = await signer.signTypedData(typedData);
  return {
    schema: HYPERLIQUID_OUTCOME_DECISION_SCHEMA,
    guard,
    decisionHash: data.assessmentHash,
    attestation: {
      type: HYPERLIQUID_OUTCOME_ATTESTATION_PRIMARY_TYPE,
      schemaVersion: HYPERLIQUID_OUTCOME_ATTESTATION_SCHEMA_VERSION,
      uid: hashTypedData(typedData),
      attester: signer.address.toLowerCase() as `0x${string}`,
      attesterLabel: 'Insight HIP-4 outcome attester',
      signedAt: new Date(issuedAt * 1_000).toISOString(),
      validForSeconds: HYPERLIQUID_OUTCOME_ATTESTATION_VALID_FOR_SECONDS,
      signature: signature as `0x${string}`,
      data,
      eip712: {
        domain: HYPERLIQUID_OUTCOME_ATTESTATION_DOMAIN,
        types: HYPERLIQUID_OUTCOME_ATTESTATION_TYPES,
        primaryType: HYPERLIQUID_OUTCOME_ATTESTATION_PRIMARY_TYPE,
      },
    },
  };
}

export async function isPublishedHyperliquidOutcomeAttester(
  address: string,
  issuedAt: number
): Promise<boolean> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return false;
  const config = buildKeyRegistryConfig(
    await getAttesterAddress(),
    await getSampleAttesterAddress()
  );
  return trustedAttesterEntry(address, issuedAt, config) !== null;
}
