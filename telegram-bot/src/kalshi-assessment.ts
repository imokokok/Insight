import { hashTypedData, keccak256, toBytes, verifyTypedData } from 'viem';

import type { KeyRegistry } from 'verify-insight-receipt';

export const KALSHI_GUARD_DECISION_SCHEMA = 'insight.kalshi-guard-decision.v1' as const;
export const KALSHI_GUARD_DOMAIN = {
  name: 'Insight Kalshi Guard',
  version: '1',
  chainId: 1,
} as const;
export const KALSHI_GUARD_TYPES = {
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

const HASH = /^0x[\da-f]{64}$/i;
const ADDRESS = /^0x[\da-f]{40}$/i;
const SIGNATURE = /^0x[\da-f]{130}$/i;
const PROTOCOL_ID = 'kalshi-prediction-mainnet';
const MAX_VALIDITY_SECONDS = 60;

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 64) throw new TypeError('Kalshi guard exceeds canonical JSON depth');
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${value.map((item) => canonicalJson(item, depth + 1)).join(',')}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    if (keys.some((key) => ['__proto__', 'constructor', 'prototype'].includes(key)))
      throw new TypeError('Unsafe Kalshi guard JSON');
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key], depth + 1)}`).join(',')}}`;
  }
  throw new TypeError('Kalshi guard is not canonical JSON');
}

function isTrustedAttester(registry: KeyRegistry, address: string, issuedAt: number): boolean {
  if (
    !isRecord(registry) ||
    (registry.public_keys && registry.keys) ||
    (registry.revoked_keys && registry.revoked)
  )
    return false;
  const keys = registry.public_keys ?? registry.keys;
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 100) return false;
  const matches = keys.filter(
    (item) =>
      isRecord(item) &&
      typeof item.public_key === 'string' &&
      item.public_key.toLowerCase() === address.toLowerCase()
  );
  if (matches.length !== 1) return false;
  const key = matches[0];
  if (
    !isRecord(key) ||
    key.revoked !== false ||
    (key.role !== undefined && key.role !== 'attester') ||
    typeof key.key_id !== 'string' ||
    typeof key.validFrom !== 'string' ||
    !Number.isFinite(Date.parse(key.validFrom)) ||
    (key.validUntil !== null &&
      (typeof key.validUntil !== 'string' || !Number.isFinite(Date.parse(key.validUntil))))
  )
    return false;
  if (
    issuedAt < Date.parse(key.validFrom) / 1000 ||
    (key.validUntil !== null && issuedAt >= Date.parse(key.validUntil) / 1000)
  )
    return false;
  const revoked = registry.revoked_keys ?? registry.revoked ?? [];
  return (
    Array.isArray(revoked) && !revoked.some((item) => isRecord(item) && item.key_id === key.key_id)
  );
}

/** Verify the full signed Kalshi assessment, market/action binding, and key epoch. */
// eslint-disable-next-line complexity -- Fail closed on the complete signed protocol shape and key-epoch checks.
export async function verifyInsightKalshiGuardDecision(
  value: unknown,
  expected: { marketTicker: string; action: 'buy_yes' | 'buy_no' },
  registry: KeyRegistry,
  now = Math.floor(Date.now() / 1000)
): Promise<{ guard: Record<string, unknown>; validUntil: number }> {
  const root =
    isRecord(value) && value.success === true && isRecord(value.data) ? value.data : value;
  if (
    !isRecord(root) ||
    root.schema !== KALSHI_GUARD_DECISION_SCHEMA ||
    !isRecord(root.guard) ||
    !isRecord(root.attestation)
  ) {
    throw new Error('KALSHI_ATTESTATION_INVALID');
  }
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
  const ticker = expected.marketTicker;
  const action = expected.action;
  if (
    guard.schema !== 'insight.kalshi-guard.v2' ||
    guard.protocolId !== PROTOCOL_ID ||
    guard.action !== action ||
    !['ALLOW', 'CAUTION', 'BLOCK'].includes(String(guard.verdict)) ||
    !isRecord(guard.scope) ||
    guard.scope.venue !== 'kalshi' ||
    guard.scope.transactionAuthority !== 'none' ||
    guard.scope.valuation !== 'venue_quoted_probability' ||
    guard.scope.settlement !== 'official_api_declared' ||
    (guard.next !== undefined &&
      (!isRecord(guard.next) || guard.next.execution !== 'not_performed')) ||
    !isRecord(guard.market) ||
    guard.market.ticker !== ticker ||
    !isRecord(guard.timing) ||
    !Number.isSafeInteger(guard.timing.evaluatedAtMs) ||
    (guard.timing.evaluatedAtMs as number) < 0 ||
    !HASH.test(String(root.decisionHash)) ||
    attestation.type !== 'KalshiGuardDecision' ||
    attestation.schemaVersion !== 1 ||
    !HASH.test(String(attestation.uid)) ||
    !ADDRESS.test(String(attestation.attester)) ||
    !SIGNATURE.test(String(attestation.signature)) ||
    attestation.attesterLabel !== 'Insight Kalshi Guard attester' ||
    attestation.validForSeconds !== MAX_VALIDITY_SECONDS ||
    !data ||
    !HASH.test(String(data.assessmentHash)) ||
    data.protocolId !== PROTOCOL_ID ||
    data.marketTicker !== ticker ||
    data.action !== action ||
    data.verdict !== verdict ||
    data.schemaVersion !== 1 ||
    !Number.isSafeInteger(data.issuedAt) ||
    !Number.isSafeInteger(data.validUntil) ||
    (data.validUntil as number) <= (data.issuedAt as number) ||
    (data.validUntil as number) - (data.issuedAt as number) > MAX_VALIDITY_SECONDS ||
    attestation.signedAt !== new Date((data.issuedAt as number) * 1000).toISOString() ||
    canonicalJson(attestation.eip712) !==
      canonicalJson({
        domain: KALSHI_GUARD_DOMAIN,
        types: KALSHI_GUARD_TYPES,
        primaryType: 'KalshiGuardDecision',
      })
  ) {
    throw new Error('KALSHI_ATTESTATION_INVALID');
  }
  const digest = keccak256(toBytes(canonicalJson(guard)));
  if (
    digest.toLowerCase() !== String(root.decisionHash).toLowerCase() ||
    digest.toLowerCase() !== String(data.assessmentHash).toLowerCase()
  ) {
    throw new Error('KALSHI_ASSESSMENT_HASH_MISMATCH');
  }
  const assessedAt = Math.floor((guard.timing.evaluatedAtMs as number) / 1000);
  if (
    (data.issuedAt as number) < assessedAt ||
    (data.validUntil as number) > assessedAt + MAX_VALIDITY_SECONDS ||
    (data.validUntil as number) <= now ||
    (data.issuedAt as number) > now + 5
  )
    throw new Error('KALSHI_ASSESSMENT_EXPIRED');
  const typedData = {
    domain: KALSHI_GUARD_DOMAIN,
    types: KALSHI_GUARD_TYPES,
    primaryType: 'KalshiGuardDecision' as const,
    message: {
      assessmentHash: data.assessmentHash as `0x${string}`,
      protocolId: PROTOCOL_ID,
      marketTicker: ticker,
      action,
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
  ) {
    throw new Error('KALSHI_SIGNATURE_INVALID');
  }
  if (!isTrustedAttester(registry, String(attestation.attester), data.issuedAt as number))
    throw new Error('KALSHI_SIGNER_UNTRUSTED');
  return { guard, validUntil: data.validUntil as number };
}

export function kalshiGuardCanonicalHash(guard: Record<string, unknown>): `0x${string}` {
  return keccak256(toBytes(canonicalJson(guard)));
}
