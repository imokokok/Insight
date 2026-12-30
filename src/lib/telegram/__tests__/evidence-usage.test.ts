import { enrichAssessmentWithDimensions } from '../assessment-dimensions';
import { EVIDENCE_USAGE_SCHEMA, buildEvidenceUsage } from '../evidence-usage';

import { makeV3Contract } from './evidence-fixtures';

import type {
  TelegramAssessmentEvidenceReview,
  TelegramEvidenceGateResult,
} from '../evidence-contract';

const REVIEW: TelegramAssessmentEvidenceReview = {
  status: 'SOURCE_REPORTED',
  allowEligible: false,
  required: 3,
  verified: 0,
  reasons: [
    { provider: 'insight-oracle:collateral', marketId: null, status: 'UNAVAILABLE' },
    { provider: 'insight-oracle:loan', marketId: null, status: 'UNAVAILABLE' },
  ],
};

const GATE: TelegramEvidenceGateResult = {
  verdict: 'CAUTION',
  reason: 'Evidence coverage insufficient',
  evidenceStatus: 'SOURCE_REPORTED',
};

describe('evidence usage boundary', () => {
  it('separates verdict inputs from context-only layers with fixed vocabulary', () => {
    const usage = buildEvidenceUsage({
      assessment: {
        verdict: 'CAUTION',
        oracleChecks: { collateral: { verdict: 'BLOCK' } },
        sameBlockOracle: { collateral: { aligned: true } },
        dataCatalog: { schema: 'insight.telegram-data-catalog.v1' },
        marketDataRequirements: { schema: 'insight.telegram-market-data-requirements.v1' },
        runtimeMetrics: { bounded: true },
        providerPrices: { 'custom-provider': 'USER-SUPPLIED-TEXT' },
      },
      evidenceReview: REVIEW,
      evidenceGate: GATE,
    });

    expect(usage.schema).toBe(EVIDENCE_USAGE_SCHEMA);
    expect(usage.version).toBe(1);
    expect(usage.track).toBe('protocol_input_and_evidence_gate');
    expect(usage.verdictInputPaths).toContain('oracleChecks.collateral.verdict');
    expect(usage.verdictInputPaths).toContain('sameBlockOracle.collateral.aligned');
    expect(usage.contextOnlyPaths).toEqual(
      expect.arrayContaining(['dataCatalog', 'marketDataRequirements', 'runtimeMetrics'])
    );
    expect(usage.verdictInputPaths).not.toContain('dataCatalog');
    expect(usage.contextOnlyPaths).not.toContain('sameBlockOracle.collateral.aligned');
    expect(JSON.stringify(usage)).not.toContain('USER-SUPPLIED-TEXT');
    expect(usage.publicReceiptScope).toBe(
      'signed_identifiers_verdict_hash_validity_signer_signature'
    );
    expect(usage.independenceBasis).toBe('upstream_group_only');
  });

  it('flags unavailable-evidence gating separately from price deviation', () => {
    const assessment = { verdict: 'BLOCK', oracleChecks: { collateral: { verdict: 'BLOCK' } } };
    const unavailable = buildEvidenceUsage({
      assessment,
      evidenceReview: REVIEW,
      evidenceGate: GATE,
    });
    expect(unavailable.unavailableEvidenceGated).toBe(true);
    expect(unavailable.track).toBe('external_reference_only');

    const deviation = buildEvidenceUsage({
      assessment,
      evidenceReview: {
        status: 'VERIFIED',
        allowEligible: true,
        required: 3,
        verified: 3,
        reasons: [],
      },
      evidenceGate: {
        verdict: 'BLOCK',
        reason: 'PRICE_DEVIATION',
        evidenceStatus: 'VERIFIED',
      },
    });
    expect(deviation.unavailableEvidenceGated).toBe(false);
  });

  it('attaches the boundary to the enriched signed assessment', () => {
    const enriched = enrichAssessmentWithDimensions({
      scenario: 'base_lending',
      input: { chainId: 8453, protocolId: 'aave-v3-base' },
      assessment: { verdict: 'CAUTION', evidenceContract: makeV3Contract([]) },
      evidenceReview: REVIEW,
      evidenceGate: GATE,
    });

    const usage = enriched.evidenceUsage as ReturnType<typeof buildEvidenceUsage>;
    expect(usage.schema).toBe(EVIDENCE_USAGE_SCHEMA);
    expect(usage.contextOnlyPaths).toEqual(
      expect.arrayContaining([
        'marketConfig',
        'dataCatalog',
        'marketDataRequirements',
        'scenarioDataExplanation',
        'threeDimensionalResult',
        'runtimeMetrics',
      ])
    );
    expect(usage.verdictInputPaths).toEqual(
      expect.arrayContaining([
        'evidenceReview.status',
        'evidenceGate.verdict',
        'assessment.verdict',
      ])
    );
  });
});
