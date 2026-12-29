import {
  buildThreeDimensionalResult,
  formatThreeDimensionalResult,
  type ReasonCode,
} from '../three-dimensional-result';

import { makeObservation, makeV3Contract } from './evidence-fixtures';

import type { TelegramAssessmentEvidenceReview } from '../evidence-contract';

const REVIEW_ALL_VERIFIED: TelegramAssessmentEvidenceReview = {
  status: 'VERIFIED',
  allowEligible: true,
  required: 3,
  verified: 3,
  reasons: [],
};

const REVIEW_UNVERIFIED: TelegramAssessmentEvidenceReview = {
  status: 'SOURCE_REPORTED',
  allowEligible: false,
  required: 3,
  verified: 0,
  reasons: [],
};

const GATE = {
  verdict: 'BLOCK' as const,
  reason: null,
  evidenceStatus: 'SOURCE_REPORTED' as const,
};

function build(args: {
  observations?: Array<Record<string, unknown>>;
  assessment?: Record<string, unknown>;
  review?: TelegramAssessmentEvidenceReview;
  scenario?: 'base_lending' | 'hyperliquid_perps' | 'dex_swap';
  input?: Record<string, unknown>;
  marketIdentityCheck?: Parameters<typeof buildThreeDimensionalResult>[0]['marketIdentityCheck'];
}) {
  const contract = makeV3Contract(args.observations ?? []);
  return buildThreeDimensionalResult({
    scenario: args.scenario ?? 'base_lending',
    input: args.input ?? { chainId: 8453, protocolId: 'aave-v3-base' },
    assessment: args.assessment ?? { verdict: 'BLOCK' },
    evidenceContract: contract,
    evidenceReview: args.review ?? REVIEW_UNVERIFIED,
    evidenceGate: GATE,
    marketConfig: null,
    marketIdentityCheck: args.marketIdentityCheck ?? null,
    dataCatalog: null,
  });
}

function reasonCodes(result: ReturnType<typeof build>): ReasonCode[] {
  return result.riskConclusion.reasonCodes;
}

describe('three-dimensional result', () => {
  it('separates data availability, evidence coverage, and the risk conclusion', () => {
    const result = build({
      observations: [
        makeObservation({ kind: 'protocol_parameters', provider: 'on-chain', chainId: 8453 }),
        makeObservation({
          kind: 'oracle_assessment',
          provider: 'insight-oracle:collateral',
          status: 'SOURCE_REPORTED',
        }),
        makeObservation({
          kind: 'oracle_assessment',
          provider: 'insight-oracle:loan',
          status: 'SOURCE_REPORTED',
        }),
      ],
      review: REVIEW_UNVERIFIED,
      assessment: { verdict: 'BLOCK' },
    });

    expect(result.schema).toBe('insight.telegram-three-dimensional-result.v1');
    expect(result.dataAvailability).toMatchObject({ total: 3, available: 3, missing: 0, stale: 0 });
    expect(result.evidenceCoverage).toMatchObject({
      verified: 0,
      required: 3,
      allowEligible: false,
    });
    expect(result.riskConclusion.verdict).toBe('BLOCK');
    expect(reasonCodes(result)).toContain('INSUFFICIENT_EVIDENCE_COVERAGE');
  });

  it('explains that 0/3 VERIFIED is not three missing price feeds', () => {
    const result = build({
      observations: [
        makeObservation({ kind: 'protocol_parameters', provider: 'on-chain', chainId: 8453 }),
      ],
      review: REVIEW_UNVERIFIED,
      assessment: {
        verdict: 'BLOCK',
        oracleChecks: {
          collateral: { verdict: 'PASS', maxDeviationPct: 0.1 },
          loan: { verdict: 'PASS', maxDeviationPct: 0.1 },
        },
      },
    });

    expect(result.evidenceCoverage.priceCheckPassedButCoverageIncomplete).toBe(true);
    expect(result.evidenceCoverage.noteZh).toContain('不代表缺少三个价格 feed');
    expect(result.evidenceCoverage.noteEn).toContain('not that three price feeds are missing');
  });

  it('reports missing, stale, conflicting, and unmapped data as distinct reasons', () => {
    const result = build({
      observations: [
        makeObservation({
          kind: 'oracle_assessment',
          provider: 'insight-oracle:collateral',
          status: 'UNAVAILABLE',
        }),
        makeObservation({
          kind: 'oracle_assessment',
          provider: 'insight-oracle:loan',
          status: 'STALE',
        }),
        makeObservation({
          kind: 'venue_market',
          provider: 'hyperliquid-perps-mainnet',
          status: 'CONFLICT',
        }),
        makeObservation({
          kind: 'onchain_quote',
          provider: 'aerodrome-slipstream',
          status: 'UNMAPPED',
        }),
      ],
      review: REVIEW_UNVERIFIED,
    });

    expect(reasonCodes(result)).toEqual(
      expect.arrayContaining([
        'DATA_UNAVAILABLE',
        'DATA_STALE',
        'SOURCE_CONFLICT',
        'ASSET_OR_MARKET_UNMAPPED',
      ])
    );
    // A conflicting source was still obtained, so it stays available and is
    // reported through the conflict reason instead of the availability axis.
    expect(result.dataAvailability).toMatchObject({ missing: 2, stale: 1 });
  });

  it('reports a price deviation from the assessment numbers, not from free text', () => {
    const result = build({
      observations: [
        makeObservation({ kind: 'protocol_parameters', provider: 'on-chain', chainId: 8453 }),
      ],
      review: REVIEW_ALL_VERIFIED,
      assessment: {
        verdict: 'BLOCK',
        oracleChecks: {
          collateral: { verdict: 'DANGER', maxDeviationPct: 1.4 },
          loan: { verdict: 'PASS', maxDeviationPct: 0.1 },
        },
      },
    });

    expect(reasonCodes(result)).toContain('PRICE_DEVIATION');
  });

  it('states the quote-only scope for reviewed DEX pools', () => {
    const result = build({
      scenario: 'dex_swap',
      input: { profileId: 'base-aerodrome-slipstream-weth-usdc-cl100' },
      observations: [
        makeObservation({ kind: 'onchain_quote', provider: 'aerodrome-slipstream', chainId: 8453 }),
      ],
      review: REVIEW_ALL_VERIFIED,
      assessment: { verdict: 'CAUTION' },
    });

    expect(reasonCodes(result)).toContain('SCOPE_QUOTE_ONLY');
    const detail = result.riskConclusion.reasons.find((row) => row.code === 'SCOPE_QUOTE_ONLY');
    expect(detail?.messageZh).toContain('报价比较通过不等于交易已获许可');
  });

  it('separates a failed price check without deviation from a deviation', () => {
    const result = build({
      observations: [
        makeObservation({ kind: 'protocol_parameters', provider: 'on-chain', chainId: 8453 }),
      ],
      review: REVIEW_ALL_VERIFIED,
      assessment: {
        verdict: 'BLOCK',
        oracleChecks: {
          collateral: { verdict: 'BLOCK', maxDeviationPct: 0, staleDataRisk: false },
          loan: { verdict: 'BLOCK', maxDeviationPct: 0, staleDataRisk: false },
        },
      },
    });

    expect(reasonCodes(result)).toContain('DATA_UNAVAILABLE');
    expect(reasonCodes(result)).not.toContain('PRICE_DEVIATION');
  });

  it('reports a stale price input as stale rather than unavailable', () => {
    const result = build({
      observations: [
        makeObservation({ kind: 'protocol_parameters', provider: 'on-chain', chainId: 8453 }),
      ],
      review: REVIEW_ALL_VERIFIED,
      assessment: {
        verdict: 'BLOCK',
        oracleChecks: {
          collateral: { verdict: 'BLOCK', maxDeviationPct: 0, staleDataRisk: true },
        },
      },
    });

    expect(reasonCodes(result)).toContain('DATA_STALE');
  });

  it('keeps a wrong-chain parameter identity visible', () => {
    const result = build({
      marketIdentityCheck: {
        ok: false,
        reasonCode: 'WRONG_CHAIN_PARAMETERS',
        reason: 'Ethereum Aave parameters cannot substitute for Base Aave V3 parameters.',
      },
    });

    expect(reasonCodes(result)).toContain('WRONG_CHAIN_PARAMETERS');
  });

  it('keeps several reasons at the same time', () => {
    const result = build({
      observations: [
        makeObservation({
          kind: 'oracle_assessment',
          provider: 'insight-oracle:collateral',
          status: 'UNAVAILABLE',
        }),
      ],
      review: REVIEW_UNVERIFIED,
      assessment: {
        verdict: 'BLOCK',
        oracleChecks: { collateral: { verdict: 'BLOCK', maxDeviationPct: 5 } },
      },
    });

    expect(reasonCodes(result)).toEqual(
      expect.arrayContaining([
        'DATA_UNAVAILABLE',
        'PRICE_DEVIATION',
        'INSUFFICIENT_EVIDENCE_COVERAGE',
      ])
    );
  });

  it('renders one bounded line for the Telegram summary', () => {
    const result = build({
      observations: [
        makeObservation({ kind: 'protocol_parameters', provider: 'on-chain', chainId: 8453 }),
      ],
      review: REVIEW_UNVERIFIED,
    });
    const line = formatThreeDimensionalResult(result, 'zh');
    expect(line).toBeTruthy();
    expect(line?.includes('\n')).toBe(false);
    expect(line?.length).toBeLessThanOrEqual(420);
    expect(line).toContain('数据可用性');
    expect(line).toContain('证据覆盖');
    expect(line).toContain('风险结论');
    const english = formatThreeDimensionalResult(result, 'en');
    expect(english).toContain('Data availability');
    expect(english).toContain('Evidence coverage');
    expect(english).toContain('Risk conclusion');
  });

  it('refuses to render a payload that is not a three-dimensional result', () => {
    expect(formatThreeDimensionalResult({ schema: 'other' }, 'zh')).toBeNull();
    expect(formatThreeDimensionalResult(null, 'en')).toBeNull();
  });
});
