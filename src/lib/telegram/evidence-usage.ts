import { INDEPENDENCE_BASIS } from './data-catalog.ts';

import type {
  TelegramAssessmentEvidenceReview,
  TelegramEvidenceGateResult,
} from './evidence-contract';

/**
 * Evidence usage boundary (private signed report only).
 *
 * The signed assessment already records what was observed and the resulting
 * verdict. This descriptive layer makes the usage of those observations
 * explicit: which inputs can change the verdict, which layers are context
 * only, and whether the verdict was gated by unavailable evidence rather than
 * by a price deviation.
 *
 * It never computes or alters a verdict, never adds an observation row, and
 * never expands the public share receipt. The public receipt remains limited
 * to signed identifiers, verdict, assessment hash, validity window, signer,
 * and signature; it deliberately excludes reasons and the assessment body to
 * preserve the user's privacy boundary.
 */
export const EVIDENCE_USAGE_SCHEMA = 'insight.telegram-evidence-usage.v1';
const MAX_PATHS = 24;

export type EvidenceUsage = {
  schema: typeof EVIDENCE_USAGE_SCHEMA;
  version: 1;
  /** Which question this assessment answers. */
  track: 'protocol_input_and_evidence_gate' | 'external_reference_only';
  /** Bounded, fixed-vocabulary paths of reviewed verdict inputs present here. */
  verdictInputPaths: string[];
  /** Descriptive layers present here that never change the verdict. */
  contextOnlyPaths: string[];
  /** True when missing/unavailable evidence gated a non-ALLOW verdict. */
  unavailableEvidenceGated: boolean;
  /** Shared independence basis; upstream groups are not economic independence. */
  independenceBasis: typeof INDEPENDENCE_BASIS;
  /** Public receipt scope is fixed and excludes reasons and report body. */
  publicReceiptScope: 'signed_identifiers_verdict_hash_validity_signer_signature';
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Build the evidence usage boundary from an already-finished assessment.
 *
 * All emitted strings come from a fixed vocabulary gated by the presence of
 * known fields; no caller text or provider-supplied string is echoed here.
 */
export function buildEvidenceUsage(args: {
  assessment: Record<string, unknown>;
  evidenceReview: TelegramAssessmentEvidenceReview;
  evidenceGate: TelegramEvidenceGateResult;
}): EvidenceUsage {
  const { assessment, evidenceReview, evidenceGate } = args;
  const verdictInputPaths: string[] = [
    'evidenceReview.status',
    'evidenceReview.allowEligible',
    'evidenceGate.verdict',
    'assessment.verdict',
  ];

  const oracleChecks = isRecord(assessment.oracleChecks) ? assessment.oracleChecks : null;
  if (oracleChecks) {
    for (const [leg, check] of Object.entries(oracleChecks)) {
      if (!isRecord(check) || !/^(collateral|loan|base|quote|spot|mark|index)$/.test(leg)) continue;
      verdictInputPaths.push(`oracleChecks.${leg}.verdict`);
    }
  }
  const sameBlockOracle = isRecord(assessment.sameBlockOracle) ? assessment.sameBlockOracle : null;
  if (sameBlockOracle) {
    for (const leg of ['collateral', 'loan']) {
      if (isRecord(sameBlockOracle[leg])) verdictInputPaths.push(`sameBlockOracle.${leg}.aligned`);
    }
  }
  if (isRecord(assessment.callerPolicyResult)) {
    verdictInputPaths.push('callerPolicyResult.combinedVerdict');
  }
  if (typeof assessment.insightVerdict === 'string') {
    verdictInputPaths.push('insightVerdict');
  }

  const contextOnlyPaths: string[] = [];
  for (const field of [
    'marketConfig',
    'dataCatalog',
    'marketDataRequirements',
    'scenarioDataExplanation',
    'threeDimensionalResult',
    'runtimeMetrics',
    'providerFanout',
    'providerPrices',
  ]) {
    if (assessment[field] !== undefined) contextOnlyPaths.push(field);
  }

  const hasProtocolInput =
    sameBlockOracle !== null || evidenceReview.reasons.some((row) => row.provider === 'on-chain');
  const unavailableEvidenceGated =
    evidenceGate.verdict !== 'ALLOW' &&
    (evidenceReview.reasons.some((row) => row.status === 'UNAVAILABLE') ||
      /UNAVAILABLE|INSUFFICIENT_EVIDENCE_COVERAGE/i.test(evidenceGate.reason ?? ''));

  return {
    schema: EVIDENCE_USAGE_SCHEMA,
    version: 1,
    track: hasProtocolInput ? 'protocol_input_and_evidence_gate' : 'external_reference_only',
    verdictInputPaths: verdictInputPaths.slice(0, MAX_PATHS),
    contextOnlyPaths: contextOnlyPaths.slice(0, MAX_PATHS),
    unavailableEvidenceGated,
    independenceBasis: INDEPENDENCE_BASIS,
    publicReceiptScope: 'signed_identifiers_verdict_hash_validity_signer_signature',
  };
}
