import { hashTypedData, keccak256, toBytes, verifyTypedData } from 'viem';
import { z } from 'zod';

import type { PolymarketAssessmentPage } from './event-schema';

const DOMAIN = {
  name: 'Insight Polymarket Market Assessment',
  version: '1',
  chainId: 1,
} as const;
const TYPES = {
  PolymarketMarketAssessment: [
    { name: 'assessmentHash', type: 'bytes32' },
    { name: 'marketId', type: 'string' },
    { name: 'outcome', type: 'string' },
    { name: 'verdict', type: 'uint8' },
    { name: 'issuedAt', type: 'uint256' },
    { name: 'validUntil', type: 'uint256' },
    { name: 'schemaVersion', type: 'uint256' },
  ],
} as const;

const AttestationSchema = z.object({
  schema: z.literal('insight.polymarket-market-assessment-attestation.v1'),
  decisionHash: z.string().regex(/^0x[\da-f]{64}$/i),
  attestation: z.object({
    type: z.literal('PolymarketMarketAssessment'),
    schemaVersion: z.literal(1),
    uid: z.string().regex(/^0x[\da-f]{64}$/i),
    attester: z.string().regex(/^0x[\da-f]{40}$/i),
    signedAt: z.string().datetime(),
    validForSeconds: z.literal(60),
    signature: z.string().regex(/^0x[\da-f]{130}$/i),
    data: z.object({
      assessmentHash: z.string().regex(/^0x[\da-f]{64}$/i),
      marketId: z.string().min(1).max(100),
      outcome: z.string().min(1).max(100),
      verdict: z.number().int().min(0).max(2),
      issuedAt: z.number().int().positive(),
      validUntil: z.number().int().positive(),
      schemaVersion: z.literal(1),
    }),
  }),
});

const RegistrySchema = z.object({
  public_keys: z.array(
    z.object({
      key_id: z.string().min(1),
      public_key: z.string().regex(/^0x[\da-f]{40}$/i),
      validFrom: z
        .string()
        .datetime({ offset: true })
        .or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)),
      validUntil: z
        .string()
        .datetime({ offset: true })
        .or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/))
        .nullable(),
      revoked: z.boolean(),
      role: z.enum(['attester', 'sample', 'trail-signer']).optional(),
    })
  ),
  revoked_keys: z.array(z.object({ key_id: z.string() })).default([]),
});

export type AssessmentSignatureStatus = {
  valid: boolean;
  signer: string;
  keyId: string | null;
  validUntil: string;
};

function canonical(value: unknown, depth = 0): string {
  if (depth > 48) throw new TypeError('Assessment exceeds canonical JSON depth');
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item, depth + 1)).join(',')}]`;
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    const object = value as Record<string, unknown>;
    const keys = Object.keys(object).sort();
    if (keys.some((key) => ['__proto__', 'constructor', 'prototype'].includes(key)))
      throw new TypeError('Assessment has unsafe JSON property');
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(object[key], depth + 1)}`).join(',')}}`;
  }
  throw new TypeError('Assessment is not canonical JSON');
}

function verdictNumber(verdict: PolymarketAssessmentPage['verdict']): number {
  return verdict === 'ALLOW' ? 0 : verdict === 'CAUTION' ? 1 : 2;
}

/** Verify the exact signed assessment and its issuer against Insight's public key registry. */
export async function verifyPolymarketAssessmentAttestation(
  assessment: PolymarketAssessmentPage,
  rawAttestation: unknown
): Promise<AssessmentSignatureStatus> {
  const parsed = AttestationSchema.parse(rawAttestation);
  const { attestation } = parsed;
  const { data } = attestation;
  const assessmentHash = keccak256(toBytes(canonical(assessment)));
  const signedAt = Math.floor(Date.parse(attestation.signedAt) / 1000);
  const expectedValidUntil = signedAt + attestation.validForSeconds;
  if (
    assessmentHash.toLowerCase() !== data.assessmentHash.toLowerCase() ||
    parsed.decisionHash.toLowerCase() !== data.assessmentHash.toLowerCase() ||
    data.marketId !== assessment.market.id ||
    data.outcome !== assessment.outcome.name ||
    data.verdict !== verdictNumber(assessment.verdict) ||
    data.issuedAt !== signedAt ||
    data.validUntil !== expectedValidUntil ||
    data.schemaVersion !== 1
  ) {
    throw new Error('Signed assessment fields do not match the displayed assessment.');
  }

  const message = {
    assessmentHash: data.assessmentHash as `0x${string}`,
    marketId: data.marketId,
    outcome: data.outcome,
    verdict: data.verdict,
    issuedAt: BigInt(data.issuedAt),
    validUntil: BigInt(data.validUntil),
    schemaVersion: BigInt(data.schemaVersion),
  };
  const typedData = {
    domain: DOMAIN,
    types: TYPES,
    primaryType: 'PolymarketMarketAssessment' as const,
    message,
  };
  if (hashTypedData(typedData).toLowerCase() !== attestation.uid.toLowerCase())
    throw new Error('Signed assessment UID is invalid.');
  const signatureValid = await verifyTypedData({
    ...typedData,
    address: attestation.attester as `0x${string}`,
    signature: attestation.signature as `0x${string}`,
  });
  if (!signatureValid) throw new Error('Insight assessment signature is invalid.');

  const response = await fetch('/.well-known/oracle-keys.json', {
    cache: 'no-store',
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error('Insight signer registry is unavailable.');
  const registry = RegistrySchema.parse(await response.json());
  const key = registry.public_keys.find(
    (entry) => entry.public_key.toLowerCase() === attestation.attester.toLowerCase()
  );
  const signedAtMs = signedAt * 1000;
  if (
    !key ||
    key.revoked ||
    key.role === 'sample' ||
    key.role === 'trail-signer' ||
    registry.revoked_keys.some((entry) => entry.key_id === key.key_id) ||
    signedAtMs < Date.parse(key.validFrom) ||
    (key.validUntil !== null && signedAtMs >= Date.parse(key.validUntil))
  ) {
    throw new Error('Signer is not trusted by the current Insight key registry.');
  }
  if (Date.now() >= data.validUntil * 1000)
    throw new Error('The 60-second assessment signature has expired.');

  return {
    valid: true,
    signer: attestation.attester,
    keyId: key.key_id,
    validUntil: new Date(data.validUntil * 1000).toISOString(),
  };
}
