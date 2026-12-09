import { hashTypedData, keccak256, toBytes } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { canonicalJsonString } from '@/lib/utils/canonicalJson';

import { verifyInsightTelegramScenarioAssessment } from './bot-verification';
import { normalizeInsightScenarioRequest } from './evidence-contract';

const DOMAIN = { name: 'Insight Telegram Read-only Assessment', version: '1' } as const;
const TYPES = {
  TelegramScenarioAssessment: [
    { name: 'assessmentHash', type: 'bytes32' },
    { name: 'scenario', type: 'string' },
    { name: 'verdict', type: 'uint8' },
    { name: 'issuedAt', type: 'uint256' },
    { name: 'validUntil', type: 'uint256' },
    { name: 'schemaVersion', type: 'uint256' },
  ],
} as const;
const signer = privateKeyToAccount(`0x${'47'.repeat(32)}` as `0x${string}`);
const now = Date.parse('2026-12-09T00:00:00.000Z');
const request = {
  scenario: 'base_lending',
  input: {
    protocolId: 'aave-v3-base',
    chainId: 8453,
    action: 'supply',
    collateralSymbol: 'WETH',
    loanSymbol: 'USDC',
    collateralValueUsd: '1000',
    debtValueUsd: '0',
  },
};

async function signedDecision() {
  const normalized = normalizeInsightScenarioRequest(request)!;
  const evaluatedAt = new Date(now).toISOString();
  const evidenceContract = {
    schema: 'insight.telegram-assessment-evidence.v2',
    version: 2,
    requestHash: keccak256(toBytes(canonicalJsonString(normalized))),
    request: normalized,
    evaluatedAt,
    inputSources: [{ path: '/input/protocolId', kind: 'reviewed_configuration' }],
    observations: [
      {
        kind: 'protocol_parameters',
        provider: 'aave-v3-base',
        status: 'observed',
        retrievedAt: evaluatedAt,
        observedAt: null,
        freshnessSeconds: null,
        chain: null,
        attestation: null,
      },
    ],
    accountState: 'not_read',
    transactionAuthority: 'none',
  };
  const assessment = {
    schema: 'insight.telegram-lending-readonly-assessment.v1',
    request: normalized,
    scope: { protocolId: 'aave-v3-base', chainId: 8453, transactionAuthority: 'none' },
    verdict: 'ALLOW',
    evidenceContract,
  };
  const assessmentHash = keccak256(
    toBytes(canonicalJsonString({ scenario: request.scenario, assessment }))
  );
  const issuedAt = Math.floor(now / 1_000) - 5;
  const validUntil = issuedAt + 300;
  const typedData = {
    domain: DOMAIN,
    types: TYPES,
    primaryType: 'TelegramScenarioAssessment' as const,
    message: {
      assessmentHash,
      scenario: request.scenario,
      verdict: 0,
      issuedAt: BigInt(issuedAt),
      validUntil: BigInt(validUntil),
      schemaVersion: 2n,
    },
  };
  const decision = {
    schema: 'insight.telegram-scenario-assessment.v2',
    scenario: request.scenario,
    assessment,
    attestation: {
      type: 'TelegramScenarioAssessment',
      data: {
        assessmentHash,
        scenario: request.scenario,
        verdict: 0,
        issuedAt,
        validUntil,
        schemaVersion: 2,
      },
      attester: signer.address,
      signature: await signer.signTypedData(typedData),
      uid: hashTypedData(typedData),
      signedAt: new Date(issuedAt * 1_000).toISOString(),
      validForSeconds: validUntil - issuedAt,
      eip712: { domain: DOMAIN, types: TYPES, primaryType: 'TelegramScenarioAssessment' },
    },
  };
  const keyRegistry = {
    keys: [
      {
        key_id: 'insight-telegram-test',
        public_key: signer.address,
        validFrom: new Date(0).toISOString(),
        validUntil: null,
        role: 'attester',
        revoked: false,
      },
    ],
    revoked: [],
  };
  return { decision, keyRegistry };
}

describe('Insight Telegram scenario verifier', () => {
  it('verifies the signed assessment, exact request, and trusted key', async () => {
    const { decision, keyRegistry } = await signedDecision();
    const result = await verifyInsightTelegramScenarioAssessment({
      request,
      decision,
      keyRegistry,
      now,
    });
    expect(result.attesterKeyId).toBe('insight-telegram-test');
    expect(result.assessmentHash).toBe(decision.attestation.data.assessmentHash);
  });

  it('rejects request substitution and an untrusted signer', async () => {
    const { decision, keyRegistry } = await signedDecision();
    await expect(
      verifyInsightTelegramScenarioAssessment({
        request: { ...request, input: { ...request.input, action: 'withdraw' } },
        decision,
        keyRegistry,
        now,
      })
    ).rejects.toThrow('SCENARIO_ATTESTATION_INVALID');

    await expect(
      verifyInsightTelegramScenarioAssessment({
        request,
        decision,
        keyRegistry: { keys: [], revoked: [] },
        now,
      })
    ).rejects.toThrow('SCENARIO_ATTESTER_UNTRUSTED');
  });

  it('rejects evidence outside its accepted freshness window', async () => {
    const { decision, keyRegistry } = await signedDecision();
    const assessment = decision.assessment as typeof decision.assessment & {
      evidenceContract: { evaluatedAt: string };
    };
    assessment.evidenceContract.evaluatedAt = new Date(now + 31_000).toISOString();
    await expect(
      verifyInsightTelegramScenarioAssessment({
        request,
        decision,
        keyRegistry,
        now,
      })
    ).rejects.toThrow('SCENARIO_ATTESTATION_INVALID');
  });
});
