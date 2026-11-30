/** Portable, short-lived signature for Insight's read-only Kalshi Guard. */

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

import { KALSHI_GUARD_SCHEMA_VERSION } from './kalshi';

import type { KalshiGuardResult } from './kalshiGuard';

const logger = createLogger('KalshiGuardAttestation');

export const KALSHI_GUARD_DECISION_SCHEMA = 'insight.kalshi-guard-decision.v1' as const;
export const KALSHI_GUARD_ATTESTATION_SCHEMA_VERSION = 1 as const;
export const KALSHI_GUARD_ATTESTATION_VALID_FOR_SECONDS = 60;
export const KALSHI_GUARD_ATTESTATION_PRIMARY_TYPE = 'KalshiGuardDecision' as const;
export const KALSHI_GUARD_ATTESTATION_DOMAIN = {
  name: 'Insight Kalshi Guard',
  version: '1',
  chainId: 1,
} as const;
export const KALSHI_GUARD_ATTESTATION_TYPES = {
  KalshiGuardDecision: [
    { name: 'assessmentHash', type: 'bytes32' },
    { name: 'protocolId', type: 'string' },
    { name: 'marketTicker', type: 'string' },
    { name: 'action', type: 'string' },
    { name: 'verdict', type: 'uint8' },
    { name: 'issuedAt', type: 'uint256' },
    { name: 'validUntil', type: 'uint256' },
    { name: 'schemaVersion', type: 'uint256' },
  ],
} as const;

export type KalshiGuardAttestationData = {
  assessmentHash: `0x${string}`;
  protocolId: 'kalshi-prediction-mainnet';
  marketTicker: string;
  action: 'buy_yes' | 'buy_no';
  verdict: 0 | 1 | 2;
  issuedAt: number;
  validUntil: number;
  schemaVersion: typeof KALSHI_GUARD_ATTESTATION_SCHEMA_VERSION;
};

export type KalshiGuardAttestation = {
  type: typeof KALSHI_GUARD_ATTESTATION_PRIMARY_TYPE;
  schemaVersion: typeof KALSHI_GUARD_ATTESTATION_SCHEMA_VERSION;
  uid: `0x${string}`;
  attester: `0x${string}`;
  attesterLabel: 'Insight Kalshi Guard attester';
  signedAt: string;
  validForSeconds: typeof KALSHI_GUARD_ATTESTATION_VALID_FOR_SECONDS;
  signature: `0x${string}`;
  data: KalshiGuardAttestationData;
  eip712: Record<string, unknown>;
};

export type KalshiGuardDecision = {
  schema: typeof KALSHI_GUARD_DECISION_SCHEMA;
  guard: KalshiGuardResult;
  decisionHash: `0x${string}`;
  attestation: KalshiGuardAttestation;
};

export type KalshiGuardAttestationDependencies = {
  signer?: Awaited<ReturnType<typeof getAttesterAccount>>;
  now?: () => number;
  trustAttester?: (address: string, issuedAt: number) => Promise<boolean>;
};

export function kalshiGuardAssessmentHash(guard: KalshiGuardResult): `0x${string}` {
  return keccak256(toBytes(canonicalJsonString(guard)));
}

export function kalshiGuardAttestationTypedData(data: KalshiGuardAttestationData) {
  return {
    domain: KALSHI_GUARD_ATTESTATION_DOMAIN,
    types: KALSHI_GUARD_ATTESTATION_TYPES,
    primaryType: KALSHI_GUARD_ATTESTATION_PRIMARY_TYPE,
    message: {
      ...data,
      issuedAt: BigInt(data.issuedAt),
      validUntil: BigInt(data.validUntil),
      schemaVersion: BigInt(data.schemaVersion),
    },
  } as const;
}

export async function attestKalshiGuardResult(
  guard: KalshiGuardResult,
  dependencies: KalshiGuardAttestationDependencies = {}
): Promise<KalshiGuardDecision | null> {
  if (
    guard.schema !== KALSHI_GUARD_SCHEMA_VERSION ||
    guard.protocolId !== 'kalshi-prediction-mainnet' ||
    guard.scope.venue !== 'kalshi' ||
    guard.scope.transactionAuthority !== 'none' ||
    guard.scope.valuation !== 'venue_quoted_probability' ||
    guard.scope.settlement !== 'official_api_declared' ||
    !guard.market.ticker ||
    !Number.isSafeInteger(guard.timing.evaluatedAtMs) ||
    guard.timing.evaluatedAtMs < 0
  ) {
    throw new TypeError('Kalshi guard result is outside the signed read-only schema');
  }

  const signer =
    dependencies.signer === undefined ? await getAttesterAccount() : dependencies.signer;
  if (!signer) return null;

  const issuedAt = (dependencies.now ?? nowInSeconds)();
  const assessedAt = Math.floor(guard.timing.evaluatedAtMs / 1000);
  const validUntil = Math.min(
    issuedAt + KALSHI_GUARD_ATTESTATION_VALID_FOR_SECONDS,
    assessedAt + KALSHI_GUARD_ATTESTATION_VALID_FOR_SECONDS
  );
  if (issuedAt < assessedAt || validUntil <= issuedAt) return null;

  const trustAttester = dependencies.trustAttester ?? isPublishedKalshiGuardAttester;
  if (!(await trustAttester(signer.address, issuedAt))) {
    logger.warn('Kalshi Guard signer is outside the published production key registry', {
      attester: signer.address,
    });
    return null;
  }

  const data: KalshiGuardAttestationData = {
    assessmentHash: kalshiGuardAssessmentHash(guard),
    protocolId: guard.protocolId,
    marketTicker: guard.market.ticker,
    action: guard.action,
    verdict: verdictCode(guard.verdict),
    issuedAt,
    validUntil,
    schemaVersion: KALSHI_GUARD_ATTESTATION_SCHEMA_VERSION,
  };
  const typedData = kalshiGuardAttestationTypedData(data);
  const signature = await signer.signTypedData(typedData);
  return {
    schema: KALSHI_GUARD_DECISION_SCHEMA,
    guard,
    decisionHash: data.assessmentHash,
    attestation: {
      type: KALSHI_GUARD_ATTESTATION_PRIMARY_TYPE,
      schemaVersion: KALSHI_GUARD_ATTESTATION_SCHEMA_VERSION,
      uid: hashTypedData(typedData),
      attester: signer.address.toLowerCase() as `0x${string}`,
      attesterLabel: 'Insight Kalshi Guard attester',
      signedAt: new Date(issuedAt * 1000).toISOString(),
      validForSeconds: KALSHI_GUARD_ATTESTATION_VALID_FOR_SECONDS,
      signature: signature as `0x${string}`,
      data,
      eip712: {
        domain: KALSHI_GUARD_ATTESTATION_DOMAIN,
        types: KALSHI_GUARD_ATTESTATION_TYPES,
        primaryType: KALSHI_GUARD_ATTESTATION_PRIMARY_TYPE,
      },
    },
  };
}

export async function isPublishedKalshiGuardAttester(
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

function verdictCode(verdict: KalshiGuardResult['verdict']): 0 | 1 | 2 {
  if (verdict === 'ALLOW') return 0;
  if (verdict === 'CAUTION') return 1;
  return 2;
}
