import { hashTypedData, keccak256, toBytes } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import { canonicalJsonString } from '@/lib/utils/canonicalJson';

import {
  reviewTelegramVerifiedEvidence,
  verifyInsightTelegramScenarioAssessment as verifyWithReplay,
} from './bot-verification';
import {
  evaluateTelegramEvidenceVerdictGate,
  normalizeInsightScenarioRequest,
  summarizeTelegramAssessmentEvidence,
} from './evidence-contract';
import { evaluateTelegramPreTradeCallerPolicy } from './telegramPreTradeSchema';

const verifyInsightTelegramScenarioAssessment: typeof verifyWithReplay = (input) =>
  verifyWithReplay({ ...input, verifyEvidenceReplay: async () => true });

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
    marketId: 'base:aave-v3:WETH-USDC',
    assetIds: [`eip155:8453/erc20:0x${'a'.repeat(40)}`, `eip155:8453/erc20:0x${'b'.repeat(40)}`],
  },
};

async function signedDecision(
  callerPolicy?: Record<string, unknown>,
  evidenceStatus: 'VERIFIED' | 'SOURCE_REPORTED' = 'SOURCE_REPORTED',
  verdictOverride?: 'ALLOW' | 'CAUTION'
) {
  const decisionRequest = callerPolicy ? { ...request, callerPolicy } : request;
  const normalized = normalizeInsightScenarioRequest(decisionRequest)!;
  const evaluatedAt = new Date(now).toISOString();
  const oracleEvidenceRows = (['collateral', 'loan'] as const).map((asset) => {
    const provider = `insight-oracle:${asset}`;
    const payload = JSON.stringify({ asset, priceUsd: asset === 'collateral' ? '3000' : '1' });
    return {
      kind: 'oracle_assessment',
      provider,
      status: evidenceStatus,
      retrievedAt: evaluatedAt,
      observedAt: evaluatedAt,
      freshnessSeconds: 0,
      chain: null,
      attestation: null,
      source: {
        sourceType: 'http_api',
        sourceId: provider,
        endpoint: `https://api.insight.example/oracle/${asset}`,
        contractAddress: null,
        method: 'getAssetPrice',
        schemaVersion: 'v1',
        marketId: 'base:aave-v3:WETH-USDC',
        assetIds: [
          `eip155:8453/erc20:0x${'a'.repeat(40)}`,
          `eip155:8453/erc20:0x${'b'.repeat(40)}`,
        ],
      },
      rawEvidence: {
        locator: null,
        payload,
        digestAlgorithm: 'keccak256',
        digest: keccak256(toBytes(payload)),
      },
      maxAgeSeconds: 60,
      verification: {
        method: 'api_payload_replay',
        status: 'passed',
        reference: `https://api.insight.example/oracle/${asset}`,
        independent: true,
      },
      requiredForAllow: true,
      consumers: [`/input/${asset === 'collateral' ? 'collateralSymbol' : 'loanSymbol'}`],
    };
  });
  const evidenceContract = {
    schema: 'insight.telegram-assessment-evidence.v3',
    version: 3,
    requestHash: keccak256(toBytes(canonicalJsonString(normalized))),
    request: normalized,
    evaluatedAt,
    inputSources: [
      { path: '/input/protocolId', kind: 'reviewed_configuration' },
      ...(callerPolicy ? [{ path: '/callerPolicy', kind: 'user_declared' }] : []),
    ],
    observations: [
      {
        kind: 'protocol_parameters',
        provider: 'aave-v3-base',
        status: evidenceStatus,
        retrievedAt: evaluatedAt,
        observedAt: evaluatedAt,
        freshnessSeconds: 0,
        chain: null,
        attestation: null,
        source: {
          sourceType: 'http_api',
          sourceId: 'aave-v3-base',
          endpoint: 'https://api.aave.com/v3/base/reserves',
          contractAddress: null,
          method: null,
          schemaVersion: 'v3',
          marketId: 'base:aave-v3:WETH-USDC',
          assetIds: [
            `eip155:8453/erc20:0x${'a'.repeat(40)}`,
            `eip155:8453/erc20:0x${'b'.repeat(40)}`,
          ],
        },
        rawEvidence: {
          locator: null,
          payload: '{"reserve":"WETH-USDC","ltv":0.8}',
          digestAlgorithm: 'keccak256',
          digest: keccak256(toBytes('{"reserve":"WETH-USDC","ltv":0.8}')),
        },
        maxAgeSeconds: 60,
        verification: {
          method: 'api_payload_replay',
          status: 'passed',
          reference: null,
          independent: false,
        },
        requiredForAllow: true,
        consumers: [
          '/input/protocolId',
          '/input/chainId',
          '/input/collateralSymbol',
          '/input/loanSymbol',
        ],
      },
      ...oracleEvidenceRows,
    ],
    accountState: 'not_read',
    transactionAuthority: 'none',
  };
  const evidenceReview = summarizeTelegramAssessmentEvidence(evidenceContract);
  const gate = evaluateTelegramEvidenceVerdictGate(
    verdictOverride ?? 'CAUTION',
    evidenceReview ?? { allowEligible: false },
    'base_lending',
    { sourceReportedCautionAllowed: true }
  );
  const baseAssessment = {
    schema: 'insight.telegram-lending-readonly-assessment.v1',
    request: normalized,
    scope: { protocolId: 'aave-v3-base', chainId: 8453, transactionAuthority: 'none' },
    verdict: verdictOverride ?? 'CAUTION',
    projected: { ltv: 0.8 },
    evidenceContract,
    evidenceReview,
    limitations: gate.reason ? [gate.reason] : [],
  };
  const callerPolicyResult = callerPolicy
    ? evaluateTelegramPreTradeCallerPolicy(callerPolicy, 'base_lending', baseAssessment)
    : null;
  const assessment = callerPolicyResult
    ? {
        ...baseAssessment,
        insightVerdict: verdictOverride ?? 'CAUTION',
        callerPolicyResult,
        verdict: callerPolicyResult.combinedVerdict,
      }
    : baseAssessment;
  const assessmentHash = keccak256(
    toBytes(canonicalJsonString({ scenario: decisionRequest.scenario, assessment }))
  );
  const issuedAt = Math.floor(now / 1_000) - 5;
  const validUntil = issuedAt + 300;
  const typedData = {
    domain: DOMAIN,
    types: TYPES,
    primaryType: 'TelegramScenarioAssessment' as const,
    message: {
      assessmentHash,
      scenario: decisionRequest.scenario,
      verdict: assessment.verdict === 'ALLOW' ? 0 : assessment.verdict === 'CAUTION' ? 1 : 2,
      issuedAt: BigInt(issuedAt),
      validUntil: BigInt(validUntil),
      schemaVersion: 2n,
    },
  };
  const decision = {
    schema: 'insight.telegram-scenario-assessment.v2',
    scenario: decisionRequest.scenario,
    assessment,
    attestation: {
      type: 'TelegramScenarioAssessment',
      data: {
        assessmentHash,
        scenario: decisionRequest.scenario,
        verdict: assessment.verdict === 'ALLOW' ? 0 : assessment.verdict === 'CAUTION' ? 1 : 2,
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

async function signedDexDecision(includeQuoteTimestamp = true) {
  const dexRequest = {
    scenario: 'dex_swap',
    input: {
      profileId: 'base-aerodrome-slipstream-weth-usdc-cl100',
      direction: 'token0-to-token1',
      amountIn: '0.1',
      maxSlippageBps: 50,
      executionMode: 'guarded',
      deadlineUnixSeconds: Math.floor(now / 1_000) + 600,
      recipient: `0x${'11'.repeat(20)}`,
      sourceDecisionPriceUsd: 3_000,
      destinationDecisionPriceUsd: 1,
    },
    callerPolicy: {
      scenario: 'dex_swap',
      owner: 'user',
      profileId: 'base-aerodrome-slipstream-weth-usdc-cl100',
      executionMode: 'guarded',
      maxPriceImpactBps: 100,
      maxTwapDeviationBps: 200,
      maxReferenceDeviationBps: 150,
      maxQuoteAgeSeconds: 60,
    },
  };
  const normalized = normalizeInsightScenarioRequest(dexRequest)!;
  const evaluatedAt = new Date(now).toISOString();
  const observedAt = new Date(now - 1_000).toISOString();
  const evidenceContract = {
    schema: 'insight.telegram-assessment-evidence.v3',
    version: 3,
    requestHash: keccak256(toBytes(canonicalJsonString(normalized))),
    request: normalized,
    evaluatedAt,
    inputSources: [
      { path: '/input/profileId', kind: 'reviewed_configuration' },
      { path: '/input/direction', kind: 'user_declared' },
      { path: '/input/amountIn', kind: 'user_declared' },
      { path: '/input/maxSlippageBps', kind: 'user_declared' },
      { path: '/input/deadlineUnixSeconds', kind: 'user_declared' },
      { path: '/callerPolicy', kind: 'user_declared' },
    ],
    observations: [
      {
        kind: 'onchain_quote',
        provider: 'aerodrome-slipstream',
        status: 'UNMAPPED',
        retrievedAt: evaluatedAt,
        observedAt: includeQuoteTimestamp ? observedAt : null,
        freshnessSeconds: includeQuoteTimestamp ? 1 : null,
        chain: {
          chainId: 8453,
          blockNumber: '100',
          blockHash: `0x${'2'.repeat(64)}`,
          readWindow: null,
        },
        attestation: null,
        source: {
          sourceType: 'evm_rpc',
          sourceId: 'aerodrome-slipstream',
          endpoint: null,
          contractAddress: `0x${'c'.repeat(40)}`,
          method: 'quoteExactInput',
          schemaVersion: '1',
          marketId: 'base:0xpool:100',
          assetIds: [
            `eip155:8453/erc20:0x${'a'.repeat(40)}`,
            `eip155:8453/erc20:0x${'b'.repeat(40)}`,
          ],
        },
        rawEvidence: {
          locator: null,
          payload: '{"amountIn":"0.1","blockNumber":"100"}',
          digestAlgorithm: 'keccak256',
          digest: keccak256(toBytes('{"amountIn":"0.1","blockNumber":"100"}')),
        },
        maxAgeSeconds: 60,
        verification: {
          method: 'chain_state_replay',
          status: 'passed',
          reference: 'https://archive.example.test/evm/8453/block/100',
          independent: true,
        },
        requiredForAllow: true,
        consumers: [
          '/input/profileId',
          '/input/direction',
          '/input/amountIn',
          '/input/deadlineUnixSeconds',
        ],
      },
    ],
    accountState: 'not_read',
    transactionAuthority: 'none',
  };
  const quote = {
    ...(includeQuoteTimestamp ? { observedAt } : {}),
    sourceFreshnessSeconds: 1,
  };
  const dexReview = summarizeTelegramAssessmentEvidence(evidenceContract);
  const dexGate = evaluateTelegramEvidenceVerdictGate(
    'CAUTION',
    dexReview ?? { allowEligible: false },
    'dex_swap',
    { sourceReportedCautionAllowed: true }
  );
  const baseAssessment = {
    schema: 'insight.telegram-dex-readonly-assessment.v1',
    request: normalized,
    scope: { chainId: 8453, venue: 'aerodrome-slipstream', transactionAuthority: 'none' },
    market: {
      profileId: 'base-aerodrome-slipstream-weth-usdc-cl100',
      direction: 'token0-to-token1',
    },
    quote,
    transactionIntent: { execution: 'not_performed' },
    verdict: 'CAUTION',
    policyMetrics: {
      slippageBps: 25,
      priceImpactBps: 40,
      twapDeviationBps: 100,
      referenceDeviationBps: 50,
      quoteAgeSeconds: 8,
      routeSteps: 2,
      enforced: {
        slippageBps: true,
        priceImpactBps: true,
        twapDeviationBps: true,
        referenceDeviationBps: true,
        quoteAgeSeconds: true,
        routeSteps: true,
      },
    },
    evidenceContract,
    evidenceReview: dexReview,
    limitations: dexGate.reason ? [dexGate.reason] : [],
  };
  const evidenceGatedVerdict = 'CAUTION';
  const callerPolicyResult = evaluateTelegramPreTradeCallerPolicy(
    dexRequest.callerPolicy,
    'dex_swap',
    { ...baseAssessment, verdict: evidenceGatedVerdict }
  );
  const assessment = {
    ...baseAssessment,
    insightVerdict: evidenceGatedVerdict,
    callerPolicyResult,
    verdict: callerPolicyResult.combinedVerdict,
  };
  const assessmentHash = keccak256(
    toBytes(canonicalJsonString({ scenario: dexRequest.scenario, assessment }))
  );
  const issuedAt = Math.floor(now / 1_000) - 5;
  const validUntil = issuedAt + 300;
  const verdict = assessment.verdict === 'ALLOW' ? 0 : assessment.verdict === 'CAUTION' ? 1 : 2;
  const typedData = {
    domain: DOMAIN,
    types: TYPES,
    primaryType: 'TelegramScenarioAssessment' as const,
    message: {
      assessmentHash,
      scenario: dexRequest.scenario,
      verdict,
      issuedAt: BigInt(issuedAt),
      validUntil: BigInt(validUntil),
      schemaVersion: 2n,
    },
  };
  const decision = {
    schema: 'insight.telegram-scenario-assessment.v2',
    scenario: dexRequest.scenario,
    assessment,
    attestation: {
      type: 'TelegramScenarioAssessment',
      data: {
        assessmentHash,
        scenario: dexRequest.scenario,
        verdict,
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
  return { dexRequest, decision, keyRegistry };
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

  it('verifies caller limits and the combined verdict inside the Insight signature', async () => {
    const callerPolicy = {
      scenario: 'base_lending',
      owner: 'user',
      maxProjectedLtvPct: 70,
    };
    const signed = await signedDecision(callerPolicy);
    const policyRequest = { ...request, callerPolicy };
    expect(signed.decision.assessment).toMatchObject({
      insightVerdict: 'CAUTION',
      verdict: 'BLOCK',
      callerPolicyResult: { combinedVerdict: 'BLOCK', status: 'LIMIT_EXCEEDED' },
    });
    await expect(
      verifyInsightTelegramScenarioAssessment({
        request: policyRequest,
        decision: signed.decision,
        keyRegistry: signed.keyRegistry,
        now,
      })
    ).resolves.toMatchObject({ attesterKeyId: 'insight-telegram-test' });

    const tampered = {
      ...signed.decision,
      assessment: { ...signed.decision.assessment, verdict: 'ALLOW' },
    };
    await expect(
      verifyInsightTelegramScenarioAssessment({
        request: policyRequest,
        decision: tampered,
        keyRegistry: signed.keyRegistry,
        now,
      })
    ).rejects.toThrow('SCENARIO_ATTESTATION_INVALID');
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

  it('rejects a signed ALLOW when critical evidence is only source-reported', async () => {
    const { decision, keyRegistry } = await signedDecision(undefined, 'SOURCE_REPORTED', 'ALLOW');

    await expect(
      verifyInsightTelegramScenarioAssessment({
        request,
        decision,
        keyRegistry,
        now,
      })
    ).rejects.toThrow('SCENARIO_ATTESTATION_INVALID');
  });

  it('rejects VERIFIED evidence from an adapter without a reviewed replay path', async () => {
    const { decision, keyRegistry } = await signedDecision(undefined, 'VERIFIED');
    await expect(
      verifyWithReplay({
        request,
        decision,
        keyRegistry,
        now,
        verifyEvidenceReplay: async () => false,
      })
    ).rejects.toThrow('SCENARIO_ATTESTATION_INVALID');
  });

  it('accepts a fresh signed DEX quote and rejects one without its quote timestamp', async () => {
    const fresh = await signedDexDecision();
    await expect(
      verifyInsightTelegramScenarioAssessment({
        request: fresh.dexRequest,
        decision: fresh.decision,
        keyRegistry: fresh.keyRegistry,
        now,
      })
    ).resolves.toMatchObject({ attesterKeyId: 'insight-telegram-test' });

    const missingTimestamp = await signedDexDecision(false);
    await expect(
      verifyInsightTelegramScenarioAssessment({
        request: missingTimestamp.dexRequest,
        decision: missingTimestamp.decision,
        keyRegistry: missingTimestamp.keyRegistry,
        now,
      })
    ).rejects.toThrow('SCENARIO_QUOTE_INVALID_OR_STALE');
  });

  it('statically reviews every VERIFIED observation by its sourceType', async () => {
    const { decision } = await signedDecision(undefined, 'VERIFIED');
    const contract = decision.assessment.evidenceContract;

    expect(reviewTelegramVerifiedEvidence(contract)).toMatchObject({
      verifiedCount: 3,
      failures: [],
    });
    const broken = {
      ...contract,
      observations: contract.observations.map((row) =>
        row.provider === 'insight-oracle:collateral'
          ? { ...row, source: { ...row.source, marketId: null } }
          : row
      ),
    };
    expect(reviewTelegramVerifiedEvidence(broken).failures).toContainEqual(
      expect.objectContaining({
        provider: 'insight-oracle:collateral',
        sourceType: 'http_api',
      })
    );
  });

  it('keeps rejecting v2 evidence contracts', async () => {
    const { decision, keyRegistry } = await signedDecision();
    const v2Decision = {
      ...decision,
      assessment: {
        ...decision.assessment,
        evidenceContract: {
          ...decision.assessment.evidenceContract,
          schema: 'insight.telegram-assessment-evidence.v2',
          version: 2,
        },
      },
    };

    await expect(
      verifyInsightTelegramScenarioAssessment({
        request,
        decision: v2Decision,
        keyRegistry,
        now,
      })
    ).rejects.toThrow('SCENARIO_ATTESTATION_INVALID');
  });
});
