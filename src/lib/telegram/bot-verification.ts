import { hashTypedData, keccak256, toBytes, verifyTypedData } from 'viem';

import { verifyTelegramEvidenceReplay } from '@/lib/telegram/aave-ethereum-pilot';
import {
  evaluateTelegramEvidenceVerdictGate,
  hasVerifiedTelegramObservationProof,
  isValidInsightScenarioEvidenceContract,
  normalizeInsightScenarioRequest,
  summarizeTelegramAssessmentEvidence,
  TelegramAssessmentEvidenceContractSchema,
} from '@/lib/telegram/evidence-contract';
import { telegramSourceReportedCautionAllowed } from '@/lib/telegram/scenario-capabilities';
import { verifySolanaKaminoPilotEvidence } from '@/lib/telegram/solana-kamino-pilot';
import { verifySparkEthereumPilotEvidence } from '@/lib/telegram/spark-ethereum-pilot';
import {
  evaluateTelegramPreTradeCallerPolicy,
  TelegramPreTradeCallerPolicySchema,
} from '@/lib/telegram/telegramPreTradeSchema';
import { canonicalJsonString } from '@/lib/utils/canonicalJson';

type JsonRecord = Record<string, unknown>;
type KeyRegistry = JsonRecord;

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
const MAX_ATTESTATION_SECONDS = 30 * 86_400;
const MAX_CLOCK_SKEW_SECONDS = 30;
const MAX_DEX_QUOTE_AGE_SECONDS = 60;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function timestamp(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function trustedKey(
  registry: KeyRegistry,
  attester: string,
  issuedAtMs: number
): { keyId: string } | null {
  const keys = Array.isArray(registry.public_keys) ? registry.public_keys : registry.keys;
  const revoked = Array.isArray(registry.revoked_keys) ? registry.revoked_keys : registry.revoked;
  if (!Array.isArray(keys) || !Array.isArray(revoked)) return null;
  const matches = keys.filter(
    (item) =>
      isRecord(item) &&
      typeof item.public_key === 'string' &&
      item.public_key.toLowerCase() === attester.toLowerCase()
  );
  if (matches.length !== 1) return null;
  const key = matches[0];
  const validFrom =
    isRecord(key) && typeof key.validFrom === 'string' ? Date.parse(key.validFrom) : null;
  const validUntil =
    isRecord(key) && typeof key.validUntil === 'string' ? Date.parse(key.validUntil) : null;
  if (
    !isRecord(key) ||
    typeof key.key_id !== 'string' ||
    key.key_id.length < 1 ||
    key.key_id.length > 128 ||
    key.role === 'sample' ||
    key.role === 'trail-signer' ||
    key.revoked === true ||
    revoked.some((item) => isRecord(item) && item.key_id === key.key_id) ||
    (validFrom !== null && (!Number.isFinite(validFrom) || validFrom > issuedAtMs)) ||
    (validUntil !== null && (!Number.isFinite(validUntil) || validUntil < issuedAtMs))
  )
    return null;
  return { keyId: key.key_id };
}

function hasFreshDexQuote(assessment: JsonRecord, request: JsonRecord, nowMs: number): boolean {
  const input = isRecord(request.input) ? request.input : null;
  const evidence = TelegramAssessmentEvidenceContractSchema.safeParse(assessment.evidenceContract);
  const quote = isRecord(assessment.quote) ? assessment.quote : null;
  const market = isRecord(assessment.market) ? assessment.market : null;
  const scope = isRecord(assessment.scope) ? assessment.scope : null;
  if (!input || !evidence.success || !quote || !market || !scope) return false;
  if (evidence.data.schema !== 'insight.telegram-assessment-evidence.v3') return false;
  if (
    input.profileId !== market.profileId ||
    input.direction !== market.direction ||
    typeof input.deadlineUnixSeconds !== 'number' ||
    !Number.isSafeInteger(input.deadlineUnixSeconds) ||
    input.deadlineUnixSeconds <= Math.floor(nowMs / 1_000)
  )
    return false;
  const quoteRows = evidence.data.observations.filter((row) => row.kind === 'onchain_quote');
  if (quoteRows.length !== 1) return false;
  const row = quoteRows[0];
  const observedAt = timestamp(quote.observedAt);
  const evidenceObservedAt = timestamp(row.observedAt);
  const retrievedAt = timestamp(row.retrievedAt);
  if (
    row.status === 'UNAVAILABLE' ||
    row.status === 'STALE' ||
    row.status === 'CONFLICT' ||
    row.maxAgeSeconds !== MAX_DEX_QUOTE_AGE_SECONDS ||
    row.provider !== scope.venue ||
    observedAt === null ||
    evidenceObservedAt !== observedAt ||
    retrievedAt === null ||
    retrievedAt < observedAt ||
    retrievedAt > nowMs + MAX_CLOCK_SKEW_SECONDS * 1_000 ||
    nowMs - observedAt > MAX_DEX_QUOTE_AGE_SECONDS * 1_000 ||
    typeof row.freshnessSeconds !== 'number' ||
    row.freshnessSeconds < 0 ||
    row.freshnessSeconds > MAX_DEX_QUOTE_AGE_SECONDS ||
    typeof quote.sourceFreshnessSeconds !== 'number' ||
    Math.abs(quote.sourceFreshnessSeconds - row.freshnessSeconds) > 2
  )
    return false;
  return scope.transactionAuthority === 'none' && assessment.transactionIntent !== undefined;
}

/** Static, per-observation sourceType review; no single VERIFIED row can vouch for the rest. */
export function reviewTelegramVerifiedEvidence(value: unknown): {
  verifiedCount: number;
  failures: Array<{ provider: string; sourceType: string; reason: string }>;
} {
  const parsed = TelegramAssessmentEvidenceContractSchema.safeParse(value);
  if (!parsed.success || parsed.data.schema !== 'insight.telegram-assessment-evidence.v3')
    return {
      verifiedCount: 0,
      failures: [{ provider: 'contract', sourceType: 'unknown', reason: 'v3 contract required' }],
    };
  const rows = parsed.data.observations.filter((row) => row.status === 'VERIFIED');
  return {
    verifiedCount: rows.length,
    failures: rows.flatMap((row) =>
      hasVerifiedTelegramObservationProof(row)
        ? []
        : [
            {
              provider: row.provider,
              sourceType: row.source.sourceType,
              reason: `static ${row.source.sourceType} proof failed`,
            },
          ]
    ),
  };
}

/** Verify Insight's signed, read-only scenario result before displaying it in Telegram. */
// eslint-disable-next-line complexity -- Keep the signed decision's schema, freshness, request-binding, and trusted-key checks fail-closed together.
export async function verifyInsightTelegramScenarioAssessment(input: {
  request: unknown;
  decision: unknown;
  keyRegistry: unknown;
  now?: number;
  verifyEvidenceReplay?: (contract: unknown) => Promise<boolean>;
}): Promise<{ decision: JsonRecord; assessmentHash: string; attesterKeyId: string }> {
  const nowMs = input.now ?? Date.now();
  const request = normalizeInsightScenarioRequest(input.request);
  const decision = input.decision;
  if (
    !request ||
    !isRecord(decision) ||
    !isRecord(decision.assessment) ||
    !isRecord(decision.attestation) ||
    !isRecord(input.keyRegistry)
  ) {
    throw new TypeError('SCENARIO_RESPONSE_INVALID');
  }
  const assessment = decision.assessment;
  const attestation = decision.attestation;
  const data = isRecord(attestation.data) ? attestation.data : null;
  const expectedAssessmentSchema =
    request.scenario === 'base_lending'
      ? 'insight.telegram-lending-readonly-assessment.v1'
      : request.scenario === 'hyperliquid_perps'
        ? 'insight.telegram-perps-readonly-assessment.v2'
        : request.scenario === 'dex_swap'
          ? 'insight.telegram-dex-readonly-assessment.v1'
          : null;
  const evidence = TelegramAssessmentEvidenceContractSchema.safeParse(assessment.evidenceContract);
  const evidenceReview = summarizeTelegramAssessmentEvidence(assessment.evidenceContract);
  if (
    !data ||
    decision.schema !== 'insight.telegram-scenario-assessment.v2' ||
    decision.scenario !== request.scenario ||
    !expectedAssessmentSchema ||
    assessment.schema !== expectedAssessmentSchema ||
    !isRecord(assessment.scope) ||
    assessment.scope.transactionAuthority !== 'none' ||
    !isRecord(assessment.request) ||
    canonicalJsonString(assessment.request) !== canonicalJsonString(request) ||
    attestation.type !== 'TelegramScenarioAssessment' ||
    data.scenario !== decision.scenario ||
    data.schemaVersion !== 2 ||
    !evidence.success ||
    !isValidInsightScenarioEvidenceContract(assessment.evidenceContract, request, nowMs) ||
    canonicalJsonString(evidence.data.request) !== canonicalJsonString(request) ||
    evidence.data.requestHash.toLowerCase() !==
      keccak256(toBytes(canonicalJsonString(evidence.data.request))).toLowerCase() ||
    !Number.isSafeInteger(data.issuedAt) ||
    !Number.isSafeInteger(data.validUntil) ||
    Number(data.validUntil) <= Number(data.issuedAt) ||
    Number(data.validUntil) - Number(data.issuedAt) > MAX_ATTESTATION_SECONDS ||
    nowMs < Number(data.issuedAt) * 1_000 - MAX_CLOCK_SKEW_SECONDS * 1_000 ||
    nowMs >= Number(data.validUntil) * 1_000 ||
    !Number.isSafeInteger(data.verdict) ||
    !/^0x[\da-f]{64}$/i.test(String(data.assessmentHash)) ||
    typeof attestation.attester !== 'string' ||
    !/^0x[\da-f]{40}$/i.test(attestation.attester) ||
    typeof attestation.signature !== 'string' ||
    !/^0x[\da-f]{130}$/i.test(attestation.signature) ||
    typeof attestation.uid !== 'string' ||
    !/^0x[\da-f]{64}$/i.test(attestation.uid) ||
    evidence.data.schema !== 'insight.telegram-assessment-evidence.v3' ||
    !evidenceReview ||
    !isRecord(assessment.evidenceReview) ||
    canonicalJsonString(assessment.evidenceReview) !== canonicalJsonString(evidenceReview) ||
    (assessment.verdict === 'ALLOW' && !evidenceReview.allowEligible)
  )
    throw new TypeError('SCENARIO_ATTESTATION_INVALID');

  const staticReview = reviewTelegramVerifiedEvidence(assessment.evidenceContract);
  if (staticReview.failures.length > 0)
    throw new TypeError('SCENARIO_EVIDENCE_STATIC_REVIEW_FAILED');

  const gateRequestInput = isRecord(request.input) ? request.input : {};
  const gateMarketKey =
    request.scenario === 'dex_swap'
      ? (gateRequestInput.profileId as string | undefined)
      : (gateRequestInput.protocolId as string | undefined);
  const evidenceGate = evaluateTelegramEvidenceVerdictGate(
    assessment.verdict as 'ALLOW' | 'CAUTION' | 'BLOCK',
    evidenceReview,
    request.scenario as 'base_lending' | 'hyperliquid_perps' | 'dex_swap',
    {
      sourceReportedCautionAllowed: telegramSourceReportedCautionAllowed(
        request.scenario as 'base_lending' | 'hyperliquid_perps' | 'dex_swap',
        gateMarketKey
      ),
    }
  );
  if (
    assessment.verdict !== evidenceGate.verdict ||
    (evidenceGate.reason !== null &&
      (!Array.isArray(assessment.limitations) ||
        !assessment.limitations.includes(evidenceGate.reason)))
  )
    throw new TypeError('SCENARIO_ATTESTATION_INVALID');

  const requestInput = isRecord(request.input) ? request.input : {};
  const defaultEvidenceReplay =
    request.scenario === 'base_lending' && requestInput.protocolId === 'kamino-lend-main-usdc'
      ? verifySolanaKaminoPilotEvidence
      : request.scenario === 'base_lending' && requestInput.protocolId === 'spark-lend-ethereum'
        ? verifySparkEthereumPilotEvidence
        : verifyTelegramEvidenceReplay;
  if (
    evidence.data.schema === 'insight.telegram-assessment-evidence.v3' &&
    evidence.data.observations.some((row) => row.status === 'VERIFIED') &&
    !(await (input.verifyEvidenceReplay ?? defaultEvidenceReplay)(assessment.evidenceContract))
  )
    throw new TypeError('SCENARIO_EVIDENCE_REPLAY_FAILED');

  if (request.callerPolicy !== undefined) {
    const policy = TelegramPreTradeCallerPolicySchema.safeParse(request.callerPolicy);
    if (
      !policy.success ||
      policy.data.scenario !== request.scenario ||
      !['ALLOW', 'CAUTION', 'BLOCK'].includes(String(assessment.insightVerdict)) ||
      (!evidenceReview.allowEligible && assessment.insightVerdict === 'ALLOW') ||
      !isRecord(assessment.callerPolicyResult)
    )
      throw new TypeError('SCENARIO_CALLER_POLICY_INVALID');
    const expectedPolicyResult = evaluateTelegramPreTradeCallerPolicy(
      policy.data,
      policy.data.scenario,
      { ...assessment, verdict: assessment.insightVerdict }
    );
    if (
      canonicalJsonString(expectedPolicyResult) !==
        canonicalJsonString(assessment.callerPolicyResult) ||
      assessment.verdict !== expectedPolicyResult.combinedVerdict
    )
      throw new TypeError('SCENARIO_CALLER_POLICY_INVALID');
  } else if ('insightVerdict' in assessment || 'callerPolicyResult' in assessment) {
    if (
      'callerPolicyResult' in assessment ||
      assessment.insightVerdict !== assessment.verdict ||
      (!evidenceReview.allowEligible && assessment.insightVerdict === 'ALLOW')
    )
      throw new TypeError('SCENARIO_CALLER_POLICY_INVALID');
  }

  const assessmentHash = keccak256(
    toBytes(canonicalJsonString({ scenario: decision.scenario, assessment }))
  );
  if (assessmentHash.toLowerCase() !== String(data.assessmentHash).toLowerCase())
    throw new TypeError('SCENARIO_HASH_MISMATCH');
  const expectedVerdict =
    assessment.verdict === 'ALLOW'
      ? 0
      : assessment.verdict === 'CAUTION'
        ? 1
        : assessment.verdict === 'BLOCK'
          ? 2
          : -1;
  if (
    expectedVerdict < 0 ||
    data.verdict !== expectedVerdict ||
    attestation.signedAt !== new Date(Number(data.issuedAt) * 1_000).toISOString() ||
    attestation.validForSeconds !== Number(data.validUntil) - Number(data.issuedAt) ||
    canonicalJsonString(attestation.eip712) !==
      canonicalJsonString({
        domain: DOMAIN,
        types: TYPES,
        primaryType: 'TelegramScenarioAssessment',
      })
  )
    throw new TypeError('SCENARIO_ATTESTATION_INVALID');

  if (request.scenario === 'dex_swap' && !hasFreshDexQuote(assessment, request, nowMs))
    throw new TypeError('SCENARIO_QUOTE_INVALID_OR_STALE');

  const key = trustedKey(input.keyRegistry, attestation.attester, Number(data.issuedAt) * 1_000);
  if (!key) throw new TypeError('SCENARIO_ATTESTER_UNTRUSTED');
  const typedData = {
    domain: DOMAIN,
    types: TYPES,
    primaryType: 'TelegramScenarioAssessment' as const,
    message: {
      assessmentHash: String(data.assessmentHash) as `0x${string}`,
      scenario: String(data.scenario),
      verdict: Number(data.verdict),
      issuedAt: BigInt(Number(data.issuedAt)),
      validUntil: BigInt(Number(data.validUntil)),
      schemaVersion: 2n,
    },
  };
  if (
    hashTypedData(typedData).toLowerCase() !== attestation.uid.toLowerCase() ||
    !(await verifyTypedData({
      ...typedData,
      address: attestation.attester as `0x${string}`,
      signature: attestation.signature as `0x${string}`,
    }))
  )
    throw new TypeError('SCENARIO_SIGNATURE_INVALID');

  return { decision, assessmentHash, attesterKeyId: key.keyId };
}
