import { AssessmentMetricsRecorder } from './assessment-metrics';
import { buildDataCatalog } from './data-catalog';
import { buildEvidenceUsage } from './evidence-usage';
import {
  assertMarketConfigIdentity,
  resolveMarketConfig,
  type MarketScenario,
} from './market-config';
import { buildMarketDataRequirementsReport } from './market-data-requirements';
import { buildScenarioDataExplanation } from './scenario-data-explanation';
import { buildThreeDimensionalResult } from './three-dimensional-result';

import type {
  TelegramAssessmentEvidenceReview,
  TelegramEvidenceGateResult,
} from './evidence-contract';

/**
 * Attach the data catalog, the versioned market configuration, the
 * three-dimensional result, and the per-market runtime metrics to a finished
 * assessment.
 *
 * The step is descriptive only: it never changes a verdict. A chain-scoped
 * parameter identity violation is additionally recorded as a limitation of the
 * signed assessment, because it is an integrity problem rather than a missing
 * configuration.
 */
export function enrichAssessmentWithDimensions(args: {
  scenario: MarketScenario;
  input: Record<string, unknown>;
  assessment: Record<string, unknown>;
  evidenceReview: TelegramAssessmentEvidenceReview;
  evidenceGate: TelegramEvidenceGateResult;
  startedAtMs?: number;
}): Record<string, unknown> {
  const { assessment } = args;
  const marketConfig = resolveMarketConfig(args.scenario, args.input);
  const metrics = new AssessmentMetricsRecorder({
    scenario: args.scenario,
    marketConfigId: marketConfig?.configId ?? null,
    startedAtMs: args.startedAtMs,
  });
  const marketIdentityCheck = assertMarketConfigIdentity({
    scenario: args.scenario,
    input: args.input,
    assessment,
  });
  const dataCatalog = buildDataCatalog(assessment.evidenceContract);
  metrics.observeEvidenceContract(assessment.evidenceContract, dataCatalog);
  metrics.observeOracleFanout(assessment);
  const marketDataRequirements = buildMarketDataRequirementsReport({
    scenario: args.scenario,
    input: args.input,
    assessment,
    evidenceContract: assessment.evidenceContract,
    marketConfig,
  });
  const scenarioDataExplanation = buildScenarioDataExplanation({
    scenario: args.scenario,
    assessment,
    marketConfig,
  });
  const threeDimensionalResult = buildThreeDimensionalResult({
    scenario: args.scenario,
    input: args.input,
    assessment,
    evidenceContract: assessment.evidenceContract,
    evidenceReview: args.evidenceReview,
    evidenceGate: args.evidenceGate,
    marketConfig,
    marketIdentityCheck,
    dataCatalog,
    marketDataRequirements,
  });
  const limitations =
    !marketIdentityCheck.ok && marketIdentityCheck.reasonCode === 'WRONG_CHAIN_PARAMETERS'
      ? [
          ...(Array.isArray(assessment.limitations) ? assessment.limitations : []),
          `${marketIdentityCheck.reasonCode}: ${marketIdentityCheck.reason}`,
        ]
      : null;
  const enriched = {
    ...assessment,
    ...(limitations ? { limitations } : {}),
    marketConfig,
    dataCatalog,
    marketDataRequirements,
    scenarioDataExplanation,
    threeDimensionalResult,
    runtimeMetrics: metrics.snapshot(),
  };
  return {
    ...enriched,
    evidenceUsage: buildEvidenceUsage({
      assessment: enriched,
      evidenceReview: args.evidenceReview,
      evidenceGate: args.evidenceGate,
    }),
  };
}
