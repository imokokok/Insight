import assert from 'node:assert/strict';
import test from 'node:test';

import { hashTypedData, keccak256, toBytes } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { canonicalJsonString } from '../../src/lib/utils/canonicalJson.ts';
import {
  BASE_AGENT_SWAP_GUARD_WORKER_DOMAIN,
  BASE_AGENT_SWAP_GUARD_WORKER_TYPES,
  verifyInsightBaseAgentSwapGuardDecision,
} from '../src/base-agent-swap-guard-assessment.ts';

const account = privateKeyToAccount(
  '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
);
const now = 1_900_000_000;
const recipient = account.address;
const token = '0x1111111111111111111111111111111111111111';
const router = '0x2222222222222222222222222222222222222222';
const approvalData = '0x095ea7b3' + router.slice(2).padStart(64, '0') + 'f'.repeat(64);
const swapData = '0x12345678abcdef12';

async function signedDecision() {
  const approvalCalldataHash = keccak256(approvalData);
  const swapCalldataHash = keccak256(swapData);
  const baseGuard = {
    schema: 'insight.base-agent-swap-guard.v1',
    verdict: 'ALLOW',
    scope: {
      chainId: 8453,
      profileId: 'base-aerodrome-slipstream-weth-usdc-cl100',
    },
    validUntil: now + 60,
    binding: {
      chainId: 8453,
      recipient,
      approval: {
        token,
        spender: router,
        amountRaw: '1000',
        calldataHash: approvalCalldataHash,
      },
      swap: { to: router, calldataHash: swapCalldataHash },
    },
    transactionsToSign: {
      approval: { to: token, value: '0x0', data: approvalData },
      swap: { to: router, value: '0x0', data: swapData },
    },
    market: { exactInput: { amountInRaw: '1000' } },
  };
  const decisionHash = keccak256(toBytes(canonicalJsonString(baseGuard)));
  const guard = { ...baseGuard, decisionHash };
  const data = {
    decisionHash,
    approvalCalldataHash,
    swapCalldataHash,
    recipient,
    chainId: 8453,
    verdict: 0,
    issuedAt: now,
    validUntil: now + 60,
    schemaVersion: 1,
  };
  const typedData = {
    domain: BASE_AGENT_SWAP_GUARD_WORKER_DOMAIN,
    types: BASE_AGENT_SWAP_GUARD_WORKER_TYPES,
    primaryType: 'BaseAgentSwapGuardDecision' as const,
    message: {
      ...data,
      chainId: 8453n,
      issuedAt: BigInt(now),
      validUntil: BigInt(now + 60),
      schemaVersion: 1n,
    },
  };
  const signature = await account.signTypedData(typedData);
  return {
    schema: 'insight.base-agent-swap-guard-decision.v1',
    guard,
    decisionHash,
    attestation: {
      type: 'BaseAgentSwapGuardDecision',
      schemaVersion: 1,
      uid: hashTypedData(typedData),
      attester: account.address,
      attesterLabel: 'Insight Base Agent Swap Guard attester',
      signedAt: new Date(now * 1_000).toISOString(),
      validForSeconds: 60,
      signature,
      verifyUrl: 'https://www.oracleinsight.xyz/api/v1/safety/base-agent-swap-guard/verify',
      data,
      eip712: {
        domain: BASE_AGENT_SWAP_GUARD_WORKER_DOMAIN,
        types: BASE_AGENT_SWAP_GUARD_WORKER_TYPES,
        primaryType: 'BaseAgentSwapGuardDecision',
      },
    },
  };
}

function registry() {
  return {
    public_keys: [
      {
        key_id: 'test-attester',
        public_key: account.address,
        revoked: false,
        role: 'attester',
        validFrom: new Date((now - 60) * 1_000).toISOString(),
        validUntil: null,
      },
    ],
    revoked_keys: [],
  };
}

test('Worker-safe Base Guard verifier checks signature, call binding, and trusted key epoch', async () => {
  const result = await verifyInsightBaseAgentSwapGuardDecision(
    await signedDecision(),
    registry(),
    now + 1
  );
  assert.equal(result.valid, true);
  assert.equal(result.reason, 'verified');
});

test('Worker-safe Base Guard verifier rejects altered calls, untrusted signers, and expired evidence', async () => {
  const altered = await signedDecision();
  altered.guard.transactionsToSign.swap.data = '0x12345678abcdef99';
  const callMismatch = await verifyInsightBaseAgentSwapGuardDecision(altered, registry(), now + 1);
  assert.equal(callMismatch.valid, false);
  assert.equal(callMismatch.reason, 'decision_hash_mismatch');

  const decision = await signedDecision();
  const untrusted = await verifyInsightBaseAgentSwapGuardDecision(
    decision,
    { public_keys: [], revoked_keys: [] },
    now + 1
  );
  assert.equal(untrusted.valid, false);
  assert.equal(untrusted.reason, 'untrusted_attester');

  const expired = await verifyInsightBaseAgentSwapGuardDecision(decision, registry(), now + 61);
  assert.equal(expired.valid, false);
  assert.equal(expired.reason, 'expired');
});
