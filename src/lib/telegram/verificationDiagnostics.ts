import { keccak256, toBytes } from 'viem';

import {
  diagnoseInsightScenarioEvidenceContractFailure,
  evaluateTelegramEvidenceVerdictGate,
  isValidInsightScenarioEvidenceContract,
  normalizeInsightScenarioRequest,
  summarizeTelegramAssessmentEvidence,
  TelegramAssessmentEvidenceContractSchema,
} from '@/lib/telegram/evidence-contract';
import { telegramSourceReportedCautionAllowed } from '@/lib/telegram/scenario-capabilities';
import { canonicalJsonString } from '@/lib/utils/canonicalJson';

type JsonRecord = Record<string, unknown>;
const MAX_DEX_QUOTE_AGE_SECONDS = 60;
const MAX_CLOCK_SKEW_SECONDS = 30;
const MAX_ATTESTATION_SECONDS = 30 * 86_400;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function timestamp(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function checkDecisionShape(request: JsonRecord, decision: JsonRecord): string | null {
  const assessment = decision.assessment;
  const attestation = decision.attestation;
  if (!isRecord(assessment) || !isRecord(attestation) || !isRecord(attestation.data))
    return 'DECISION_SHAPE';
  const expectedSchema =
    request.scenario === 'base_lending'
      ? 'insight.telegram-lending-readonly-assessment.v1'
      : request.scenario === 'hyperliquid_perps'
        ? 'insight.telegram-perps-readonly-assessment.v2'
        : request.scenario === 'dex_swap'
          ? 'insight.telegram-dex-readonly-assessment.v1'
          : null;
  if (
    decision.schema !== 'insight.telegram-scenario-assessment.v2' ||
    decision.scenario !== request.scenario ||
    !expectedSchema ||
    assessment.schema !== expectedSchema
  )
    return 'DECISION_SCHEMA';
  if (!isRecord(assessment.scope) || assessment.scope.transactionAuthority !== 'none')
    return 'SCOPE_AUTHORITY';
  if (
    !isRecord(assessment.request) ||
    canonicalJsonString(assessment.request) !== canonicalJsonString(request)
  )
    return 'REQUEST_BINDING';
  return null;
}

function checkAttestationFields(
  request: JsonRecord,
  decision: JsonRecord,
  attestation: JsonRecord,
  data: JsonRecord,
  nowMs: number
): string | null {
  const assessment = decision.assessment as JsonRecord;
  const evidence = TelegramAssessmentEvidenceContractSchema.safeParse(assessment.evidenceContract);
  if (!evidence.success) return 'EVIDENCE_CONTRACT_SCHEMA';
  if (!isValidInsightScenarioEvidenceContract(assessment.evidenceContract, request, nowMs)) {
    const detail = diagnoseInsightScenarioEvidenceContractFailure(
      assessment.evidenceContract,
      request,
      nowMs
    );
    return detail ? `EVIDENCE_CONTRACT_${detail}` : 'EVIDENCE_CONTRACT_REPLAY';
  }
  if (canonicalJsonString(evidence.data.request) !== canonicalJsonString(request))
    return 'EVIDENCE_REQUEST_BINDING';
  if (
    evidence.data.requestHash.toLowerCase() !==
    keccak256(toBytes(canonicalJsonString(evidence.data.request))).toLowerCase()
  )
    return 'EVIDENCE_REQUEST_HASH';
  if (
    attestation.type !== 'TelegramScenarioAssessment' ||
    data.scenario !== decision.scenario ||
    data.schemaVersion !== 2
  )
    return 'ATTESTATION_TYPE';
  if (
    !Number.isSafeInteger(data.issuedAt) ||
    !Number.isSafeInteger(data.validUntil) ||
    Number(data.validUntil) <= Number(data.issuedAt) ||
    Number(data.validUntil) - Number(data.issuedAt) > MAX_ATTESTATION_SECONDS ||
    nowMs < Number(data.issuedAt) * 1_000 - MAX_CLOCK_SKEW_SECONDS * 1_000 ||
    nowMs >= Number(data.validUntil) * 1_000
  )
    return 'ATTESTATION_TIME';
  if (!Number.isSafeInteger(data.verdict) || !/^0x[\da-f]{64}$/i.test(String(data.assessmentHash)))
    return 'ATTESTATION_FIELDS';
  if (
    typeof attestation.attester !== 'string' ||
    !/^0x[\da-f]{40}$/i.test(attestation.attester) ||
    typeof attestation.signature !== 'string' ||
    !/^0x[\da-f]{130}$/i.test(attestation.signature) ||
    typeof attestation.uid !== 'string' ||
    !/^0x[\da-f]{64}$/i.test(attestation.uid)
  )
    return 'ATTESTATION_SIGNER_FIELDS';
  return null;
}

function checkEvidenceGate(
  request: JsonRecord,
  assessment: JsonRecord,
  attestation: JsonRecord,
  data: JsonRecord
): string | null {
  const evidence = TelegramAssessmentEvidenceContractSchema.safeParse(assessment.evidenceContract);
  if (!evidence.success) return 'EVIDENCE_CONTRACT_SCHEMA';
  const evidenceReview = summarizeTelegramAssessmentEvidence(assessment.evidenceContract);
  if (evidence.data.schema !== 'insight.telegram-assessment-evidence.v3' || !evidenceReview)
    return 'EVIDENCE_SCHEMA_V3';
  if (
    !isRecord(assessment.evidenceReview) ||
    canonicalJsonString(assessment.evidenceReview) !== canonicalJsonString(evidenceReview) ||
    (assessment.verdict === 'ALLOW' && !evidenceReview.allowEligible)
  )
    return 'EVIDENCE_REVIEW_MISMATCH';
  if (evidence.data.observations.some((row) => row.status === 'VERIFIED')) return 'EVIDENCE_REPLAY';
  const gateInput = isRecord(request.input) ? request.input : {};
  const gateKey =
    request.scenario === 'dex_swap'
      ? (gateInput.profileId as string | undefined)
      : (gateInput.protocolId as string | undefined);
  const evidenceGate = evaluateTelegramEvidenceVerdictGate(
    assessment.verdict as 'ALLOW' | 'CAUTION' | 'BLOCK',
    evidenceReview,
    request.scenario as 'base_lending' | 'hyperliquid_perps' | 'dex_swap',
    {
      sourceReportedCautionAllowed: telegramSourceReportedCautionAllowed(
        request.scenario as 'base_lending' | 'hyperliquid_perps' | 'dex_swap',
        gateKey
      ),
    }
  );
  if (
    assessment.verdict !== evidenceGate.verdict ||
    (evidenceGate.reason !== null &&
      (!Array.isArray(assessment.limitations) ||
        !assessment.limitations.includes(evidenceGate.reason)))
  )
    return 'EVIDENCE_GATE';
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
    attestation.validForSeconds !== Number(data.validUntil) - Number(data.issuedAt)
  )
    return 'ATTESTATION_ATTEST_FIELDS';
  return null;
}

function checkDexQuote(request: JsonRecord, assessment: JsonRecord, nowMs: number): string | null {
  const input = isRecord(request.input) ? request.input : null;
  const quote = isRecord(assessment.quote) ? assessment.quote : null;
  const market = isRecord(assessment.market) ? assessment.market : null;
  const scope = isRecord(assessment.scope) ? assessment.scope : null;
  if (!input || !quote || !market || !scope) return 'QUOTE_MISSING';
  if (
    input.profileId !== market.profileId ||
    input.direction !== market.direction ||
    typeof input.deadlineUnixSeconds !== 'number' ||
    !Number.isSafeInteger(input.deadlineUnixSeconds) ||
    input.deadlineUnixSeconds <= Math.floor(nowMs / 1_000)
  )
    return 'QUOTE_REQUEST_BINDING';
  const evidence = TelegramAssessmentEvidenceContractSchema.safeParse(assessment.evidenceContract);
  if (!evidence.success) return 'EVIDENCE_CONTRACT_SCHEMA';
  const quoteRows = evidence.data.observations.filter((row) => row.kind === 'onchain_quote');
  if (quoteRows.length !== 1) return 'QUOTE_ROW_COUNT';
  const row = quoteRows[0]!;
  const observedAt = timestamp(quote.observedAt);
  const evidenceObservedAt = timestamp(row.observedAt);
  const retrievedAt = timestamp(row.retrievedAt);
  if (
    row.status !== 'VERIFIED' &&
    ['SOURCE_REPORTED', 'STALE', 'UNMAPPED', 'CONFLICT', 'UNAVAILABLE'].includes(row.status)
  )
    return `QUOTE_ROW_STATUS_${row.status}`;
  if (!('maxAgeSeconds' in row) || row.maxAgeSeconds !== MAX_DEX_QUOTE_AGE_SECONDS)
    return 'QUOTE_MAX_AGE';
  if (row.provider !== scope.venue) return 'QUOTE_PROVIDER';
  if (observedAt === null || evidenceObservedAt !== observedAt) return 'QUOTE_OBSERVED_AT';
  if (retrievedAt === null || retrievedAt < observedAt) return 'QUOTE_RETRIEVED_AT';
  if (retrievedAt > nowMs + MAX_CLOCK_SKEW_SECONDS * 1_000) return 'QUOTE_RETRIEVED_FUTURE';
  if (nowMs - observedAt > MAX_DEX_QUOTE_AGE_SECONDS * 1_000) return 'QUOTE_STALE';
  if (
    typeof row.freshnessSeconds !== 'number' ||
    row.freshnessSeconds < 0 ||
    row.freshnessSeconds > MAX_DEX_QUOTE_AGE_SECONDS
  )
    return 'QUOTE_ROW_FRESHNESS';
  if (
    typeof quote.sourceFreshnessSeconds !== 'number' ||
    Math.abs(quote.sourceFreshnessSeconds - row.freshnessSeconds) > 2
  )
    return 'QUOTE_FRESHNESS_MISMATCH';
  if (scope.transactionAuthority !== 'none' || assessment.transactionIntent === undefined)
    return 'QUOTE_TRANSACTION_INTENT';
  return null;
}

/**
 * Bounded, read-only check identifiers for the authenticated ops probe.
 * Mirrors the predicate order in `verifyInsightTelegramScenarioAssessment`
 * so production diagnostics can name the failing check without exposing
 * assessment contents, addresses, or raw error text.
 */
export function diagnoseScenarioVerificationFailure(input: {
  request: unknown;
  decision: unknown;
  nowMs: number;
}): string | null {
  const { nowMs } = input;
  const request = normalizeInsightScenarioRequest(input.request);
  if (!request || !isRecord(input.decision)) return 'DECISION_SHAPE';
  const decision = input.decision;
  const shape = checkDecisionShape(request, decision);
  if (shape) return shape;
  const assessment = decision.assessment as JsonRecord;
  const attestation = decision.attestation as JsonRecord;
  const data = attestation.data as JsonRecord;
  const checks = [
    checkAttestationFields(request, decision, attestation, data, nowMs),
    checkEvidenceGate(request, assessment, attestation, data),
    ...(request.scenario === 'dex_swap' ? [checkDexQuote(request, assessment, nowMs)] : []),
  ];
  return checks.find((check) => check !== null) ?? null;
}
