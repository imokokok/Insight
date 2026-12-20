import { hashTypedData, keccak256, toBytes, verifyTypedData, type Address, type Hex } from 'viem';

import { canonicalJsonString } from '../../src/lib/utils/canonicalJson.ts';

import { isTrustedInsightAttester } from './key-registry.ts';

const DECISION_SCHEMA = 'insight.base-agent-swap-guard-decision.v1';
const GUARD_SCHEMA = 'insight.base-agent-swap-guard.v1';
export const BASE_AGENT_SWAP_GUARD_WORKER_DOMAIN = {
  name: 'Insight Base Agent Swap Guard',
  version: '1',
  chainId: 1,
} as const;
export const BASE_AGENT_SWAP_GUARD_WORKER_TYPES = {
  BaseAgentSwapGuardDecision: [
    { name: 'decisionHash', type: 'bytes32' },
    { name: 'approvalCalldataHash', type: 'bytes32' },
    { name: 'swapCalldataHash', type: 'bytes32' },
    { name: 'recipient', type: 'address' },
    { name: 'chainId', type: 'uint256' },
    { name: 'verdict', type: 'uint8' },
    { name: 'issuedAt', type: 'uint256' },
    { name: 'validUntil', type: 'uint256' },
    { name: 'schemaVersion', type: 'uint256' },
  ],
} as const;
const HASH = /^0x[\da-f]{64}$/i;
const ADDRESS = /^0x[\da-f]{40}$/i;
const SIGNATURE = /^0x[\da-f]{130}$/i;
const CALLDATA = /^0x(?:[\da-f]{2}){1,65536}$/i;
const MAX_VALIDITY_SECONDS = 120;
const PROFILES = new Set([
  'base-aerodrome-slipstream-weth-usdc-cl100',
  'base-aerodrome-slipstream-usdc-usdt-cl1',
  'base-pancakeswap-v3-usdc-usdt-100',
  'bnb-pancakeswap-v3-usdt-usdc-100',
  'bnb-pancakeswap-v3-usdt-wbnb-100',
]);
const CHAINS = new Set([8453, 56]);

type Verification = {
  valid: boolean;
  decisionHash: string | null;
  attester: string | null;
  expired: boolean;
  reason:
    | 'verified'
    | 'missing_attestation'
    | 'malformed'
    | 'decision_hash_mismatch'
    | 'call_binding_mismatch'
    | 'uid_mismatch'
    | 'signature_invalid'
    | 'untrusted_attester'
    | 'expired'
    | 'verification_error';
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  );
}

function sameHash(left: unknown, right: unknown): boolean {
  return (
    typeof left === 'string' &&
    typeof right === 'string' &&
    HASH.test(left) &&
    HASH.test(right) &&
    left.toLowerCase() === right.toLowerCase()
  );
}

function sameAddress(left: unknown, right: unknown): boolean {
  return (
    typeof left === 'string' &&
    typeof right === 'string' &&
    ADDRESS.test(left) &&
    ADDRESS.test(right) &&
    left.toLowerCase() === right.toLowerCase()
  );
}

function validCallBinding(guard: Record<string, unknown>): boolean {
  const scope = isRecord(guard.scope) ? guard.scope : null;
  const binding = isRecord(guard.binding) ? guard.binding : null;
  const approvalBinding = binding && isRecord(binding.approval) ? binding.approval : null;
  const swapBinding = binding && isRecord(binding.swap) ? binding.swap : null;
  const calls = isRecord(guard.transactionsToSign) ? guard.transactionsToSign : null;
  const approvalCall = calls && isRecord(calls.approval) ? calls.approval : null;
  const swapCall = calls && isRecord(calls.swap) ? calls.swap : null;
  const market = isRecord(guard.market) ? guard.market : null;
  const exactInput = market && isRecord(market.exactInput) ? market.exactInput : null;
  if (
    guard.schema !== GUARD_SCHEMA ||
    guard.verdict !== 'ALLOW' ||
    !scope ||
    !CHAINS.has(Number(scope.chainId)) ||
    typeof scope.profileId !== 'string' ||
    !PROFILES.has(scope.profileId) ||
    !Number.isSafeInteger(guard.validUntil) ||
    (guard.validUntil as number) <= 0 ||
    !binding ||
    !approvalBinding ||
    !swapBinding ||
    !calls ||
    !approvalCall ||
    !swapCall ||
    binding.chainId !== scope.chainId ||
    typeof binding.recipient !== 'string' ||
    !ADDRESS.test(binding.recipient) ||
    !sameAddress(approvalBinding.token, approvalCall.to) ||
    approvalCall.value !== '0x0' ||
    typeof approvalCall.data !== 'string' ||
    !CALLDATA.test(approvalCall.data) ||
    !sameHash(keccak256(approvalCall.data as Hex), approvalBinding.calldataHash) ||
    !sameAddress(swapBinding.to, swapCall.to) ||
    !sameAddress(approvalBinding.spender, swapCall.to) ||
    swapCall.value !== '0x0' ||
    typeof swapCall.data !== 'string' ||
    !CALLDATA.test(swapCall.data) ||
    !sameHash(keccak256(swapCall.data as Hex), swapBinding.calldataHash) ||
    typeof approvalBinding.amountRaw !== 'string' ||
    !exactInput ||
    approvalBinding.amountRaw !== exactInput.amountInRaw
  ) {
    return false;
  }
  return true;
}

function fail(
  reason: Verification['reason'],
  decisionHash: string | null = null,
  attester: string | null = null
): Verification {
  return { valid: false, decisionHash, attester, expired: reason === 'expired', reason };
}

/** Verify a Base Agent Swap Guard attestation without importing server-only signing modules. */
// eslint-disable-next-line complexity -- All signed fields, calldata bindings, validity, and trust checks fail closed before a Guard result is accepted.
export async function verifyInsightBaseAgentSwapGuardDecision(
  value: unknown,
  keyRegistry: unknown,
  now = Math.floor(Date.now() / 1_000)
): Promise<Verification> {
  try {
    if (!isRecord(value) || value.schema !== DECISION_SCHEMA || !isRecord(value.guard)) {
      return fail('malformed');
    }
    if (typeof value.decisionHash !== 'string' || !HASH.test(value.decisionHash)) {
      return fail('malformed');
    }
    if (!isRecord(value.attestation)) {
      return fail(
        value.attestation === null ? 'missing_attestation' : 'malformed',
        value.decisionHash
      );
    }
    const guard = value.guard;
    const { decisionHash: _ignored, ...unsignedGuard } = guard;
    const expectedHash = keccak256(toBytes(canonicalJsonString(unsignedGuard)));
    const attestation = value.attestation;
    const data = isRecord(attestation.data) ? attestation.data : null;
    const attester = typeof attestation.attester === 'string' ? attestation.attester : null;
    if (!data || !attester || !ADDRESS.test(attester)) return fail('malformed');
    if (
      !sameHash(expectedHash, guard.decisionHash) ||
      !sameHash(expectedHash, value.decisionHash) ||
      !sameHash(expectedHash, data.decisionHash)
    ) {
      return fail('decision_hash_mismatch', expectedHash, attester);
    }
    const scope = isRecord(guard.scope) ? guard.scope : null;
    const binding = isRecord(guard.binding) ? guard.binding : null;
    const calls = isRecord(guard.transactionsToSign) ? guard.transactionsToSign : null;
    const approvalCall = calls && isRecord(calls.approval) ? calls.approval : null;
    const swapCall = calls && isRecord(calls.swap) ? calls.swap : null;
    const approvalBinding = binding && isRecord(binding.approval) ? binding.approval : null;
    const swapBinding = binding && isRecord(binding.swap) ? binding.swap : null;
    if (
      !validCallBinding(guard) ||
      !scope ||
      !binding ||
      !approvalBinding ||
      !swapBinding ||
      !approvalCall ||
      !swapCall ||
      !sameHash(data.approvalCalldataHash, approvalBinding.calldataHash) ||
      !sameHash(data.swapCalldataHash, swapBinding.calldataHash) ||
      !sameAddress(data.recipient, binding.recipient) ||
      data.chainId !== scope.chainId ||
      data.verdict !== 0 ||
      data.schemaVersion !== 1 ||
      data.validUntil !== guard.validUntil ||
      !Number.isSafeInteger(data.issuedAt) ||
      !Number.isSafeInteger(data.validUntil) ||
      (data.validUntil as number) <= (data.issuedAt as number) ||
      (data.validUntil as number) - (data.issuedAt as number) > MAX_VALIDITY_SECONDS
    ) {
      return fail('call_binding_mismatch', expectedHash, attester);
    }
    if (
      attestation.type !== 'BaseAgentSwapGuardDecision' ||
      attestation.schemaVersion !== 1 ||
      attestation.attesterLabel !== 'Insight Base Agent Swap Guard attester' ||
      !HASH.test(String(attestation.uid)) ||
      !SIGNATURE.test(String(attestation.signature)) ||
      attestation.signedAt !== new Date((data.issuedAt as number) * 1_000).toISOString() ||
      attestation.validForSeconds !== (data.validUntil as number) - (data.issuedAt as number) ||
      attestation.validForSeconds < 1 ||
      attestation.validForSeconds > MAX_VALIDITY_SECONDS ||
      canonicalJsonString(attestation.eip712) !==
        canonicalJsonString({
          domain: BASE_AGENT_SWAP_GUARD_WORKER_DOMAIN,
          types: BASE_AGENT_SWAP_GUARD_WORKER_TYPES,
          primaryType: 'BaseAgentSwapGuardDecision',
        })
    ) {
      return fail('malformed', expectedHash, attester);
    }
    const typedData = {
      domain: BASE_AGENT_SWAP_GUARD_WORKER_DOMAIN,
      types: BASE_AGENT_SWAP_GUARD_WORKER_TYPES,
      primaryType: 'BaseAgentSwapGuardDecision' as const,
      message: {
        decisionHash: data.decisionHash as Hex,
        approvalCalldataHash: data.approvalCalldataHash as Hex,
        swapCalldataHash: data.swapCalldataHash as Hex,
        recipient: data.recipient as Address,
        chainId: BigInt(data.chainId as number),
        verdict: 0,
        issuedAt: BigInt(data.issuedAt as number),
        validUntil: BigInt(data.validUntil as number),
        schemaVersion: 1n,
      },
    };
    if (!sameHash(hashTypedData(typedData), attestation.uid))
      return fail('uid_mismatch', expectedHash, attester);
    if (
      !(await verifyTypedData({
        ...typedData,
        address: attester as Address,
        signature: attestation.signature as Hex,
      }))
    ) {
      return fail('signature_invalid', expectedHash, attester);
    }
    if (!isTrustedInsightAttester(keyRegistry, attester, data.issuedAt as number))
      return fail('untrusted_attester', expectedHash, attester);
    const expired = (data.validUntil as number) <= now;
    if ((data.issuedAt as number) > now + 5) return fail('malformed', expectedHash, attester);
    return {
      valid: !expired,
      decisionHash: expectedHash,
      attester,
      expired,
      reason: expired ? 'expired' : 'verified',
    };
  } catch {
    return fail('verification_error');
  }
}
