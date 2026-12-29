import type { DataAvailabilityStatus, DataCatalogSummary } from './data-catalog';
import type {
  TelegramAssessmentEvidenceStatus,
  TelegramEvidenceGateResult,
  TelegramAssessmentEvidenceReview,
} from './evidence-contract';
import type { MarketConfig, MarketIdentityCheck, MarketScenario } from './market-config';
import type { MarketDataRequirementsReport } from './market-data-requirements';

/**
 * Three-dimensional result presentation (phase 1 of the data architecture plan).
 *
 * Data availability (obtained / missing / stale), evidence coverage
 * (VERIFIED / SOURCE_REPORTED / UNMAPPED / ...), and risk conclusion
 * (ALLOW / CAUTION / BLOCK + machine-readable reasons) are separate dimensions.
 * A passing price check does not by itself imply 3/3 VERIFIED evidence, and
 * 0/3 VERIFIED does not imply that three price feeds were missing.
 */
export const THREE_DIMENSIONAL_RESULT_SCHEMA = 'insight.telegram-three-dimensional-result.v1';
const MAX_REASONS = 8;
const MAX_DIMENSION_SUMMARY_LENGTH = 420;

export type ReasonCode =
  | 'DATA_UNAVAILABLE'
  | 'ASSET_OR_MARKET_UNMAPPED'
  | 'DATA_STALE'
  | 'SOURCE_CONFLICT'
  | 'PRICE_DEVIATION'
  | 'SCOPE_QUOTE_ONLY'
  | 'WRONG_CHAIN_PARAMETERS'
  | 'INSUFFICIENT_EVIDENCE_COVERAGE';

export type DataAvailabilityRow = {
  provider: string;
  role: 'protocol_state' | 'market_reference_price' | 'asset_relationship';
  status: DataAvailabilityStatus;
  sourceTime: string | null;
  retrievedTime: string;
  applicability: string;
};

export type ReasonDetail = {
  code: ReasonCode;
  messageZh: string;
  messageEn: string;
  provider?: string;
  marketId?: string | null;
};

export type ThreeDimensionalResult = {
  schema: typeof THREE_DIMENSIONAL_RESULT_SCHEMA;
  version: 1;
  marketConfigId: string | null;
  marketConfigVersion: string | null;
  dataAvailability: {
    total: number;
    available: number;
    missing: number;
    stale: number;
    rows: DataAvailabilityRow[];
  };
  evidenceCoverage: {
    status: TelegramAssessmentEvidenceStatus;
    verified: number;
    required: number;
    allowEligible: boolean;
    /** True when a price check passed but the critical evidence gate did not reach VERIFIED. */
    priceCheckPassedButCoverageIncomplete: boolean;
    noteZh: string;
    noteEn: string;
  };
  riskConclusion: {
    verdict: 'ALLOW' | 'CAUTION' | 'BLOCK';
    reasonCodes: ReasonCode[];
    reasons: ReasonDetail[];
  };
  sameSourceDuplicateCount: number;
  /** Item-by-item market data reconciliation, when a market configuration is registered. */
  requirements: {
    status: string;
    satisfied: number;
    total: number;
    missing: number;
    stale: number;
    conflict: number;
    inapplicable: number;
    unbound: number;
    requiredTotal: number;
    requiredSatisfied: number;
  } | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validDate(value: unknown): string | null {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return null;
  return new Date(value).toISOString();
}

function roleForKind(kind: unknown): DataAvailabilityRow['role'] {
  if (kind === 'protocol_parameters') return 'protocol_state';
  if (kind === 'account_state') return 'protocol_state';
  if (kind === 'oracle_assessment' || kind === 'venue_market' || kind === 'onchain_quote')
    return 'market_reference_price';
  return 'asset_relationship';
}

function availabilityFor(status: TelegramAssessmentEvidenceStatus): DataAvailabilityStatus {
  if (status === 'UNAVAILABLE' || status === 'UNMAPPED') return 'MISSING';
  if (status === 'STALE') return 'STALE';
  return 'AVAILABLE';
}

function priceChecksPassed(assessment: Record<string, unknown>): boolean {
  const checks = isRecord(assessment.oracleChecks) ? assessment.oracleChecks : null;
  if (!checks) return false;
  const legs = Object.values(checks).filter(isRecord);
  return (
    legs.length > 0 &&
    legs.every((leg) => leg.verdict === 'ALLOW' || leg.verdict === 'PASS' || leg.verdict === 'SAFE')
  );
}

const REASON_TEXT: Record<ReasonCode, [string, string]> = {
  DATA_UNAVAILABLE: [
    '所需数据未取得或读取失败',
    'Required data was not obtained or the read failed',
  ],
  ASSET_OR_MARKET_UNMAPPED: [
    '资产或市场未映射到已审身份',
    'Asset or market is not mapped to a reviewed identity',
  ],
  DATA_STALE: ['数据超过适用时效', 'Data exceeded its applicable freshness window'],
  SOURCE_CONFLICT: ['来源之间存在冲突', 'Sources conflict with each other'],
  PRICE_DEVIATION: [
    '协议价格与参考价格偏差超过阈值',
    'Protocol and reference price deviation exceeds the limit',
  ],
  SCOPE_QUOTE_ONLY: [
    '仅报价模式：报价比较通过不等于交易已获许可',
    'Quote-only scope: a passing price comparison does not authorize a trade',
  ],
  WRONG_CHAIN_PARAMETERS: [
    '链参数身份不匹配，例如用 Ethereum Aave 参数替代 Base 参数',
    'Chain-scoped parameter mismatch, such as Ethereum Aave parameters for Base',
  ],
  INSUFFICIENT_EVIDENCE_COVERAGE: [
    '关键证据覆盖未达到 VERIFIED 门槛，不返回 ALLOW',
    'Critical evidence coverage did not reach the VERIFIED gate; ALLOW is withheld',
  ],
};

/**
 * Structural price-deviation detection.
 *
 * The deviation magnitude and the oracle leg verdict are read from the
 * assessment itself instead of matched from free text, so a restricted result
 * can be explained by "deviation crossed the threshold" rather than by a
 * generic oracle failure. The free-text fallback only covers guards that do
 * not publish a deviation number.
 */
function hasPriceDeviation(assessment: Record<string, unknown>, evidence: unknown): boolean {
  const checks = isRecord(assessment.oracleChecks) ? assessment.oracleChecks : null;
  if (checks) {
    for (const leg of Object.values(checks)) {
      if (!isRecord(leg)) continue;
      const deviation =
        typeof leg.maxDeviationPct === 'number' && Number.isFinite(leg.maxDeviationPct)
          ? leg.maxDeviationPct
          : null;
      const verdict = typeof leg.verdict === 'string' ? leg.verdict : '';
      if (deviation === null || deviation <= 0) continue;
      if (verdict === 'PASS' || verdict === 'ALLOW' || verdict === 'SAFE') continue;
      return true;
    }
  }
  const venue = isRecord(assessment.venue) ? assessment.venue : null;
  if (venue) {
    const consensusDeviation =
      typeof venue.consensusVenueDeviationPct === 'number' &&
      Number.isFinite(venue.consensusVenueDeviationPct)
        ? venue.consensusVenueDeviationPct
        : null;
    if (consensusDeviation !== null && consensusDeviation > 0) return true;
  }
  const text = JSON.stringify({
    limitations: Array.isArray(assessment.limitations) ? assessment.limitations.slice(0, 12) : [],
    reasons: Array.isArray(assessment.reasons) ? assessment.reasons.slice(0, 12) : [],
  }).toLowerCase();
  if (/price.deviation|deviation.*exceeds|max_deviation|price_deviation|价格偏差/.test(text))
    return true;
  if (isRecord(evidence) && Array.isArray(evidence.observations)) {
    for (const row of evidence.observations) {
      if (!isRecord(row) || !isRecord(row.verification)) continue;
      const reference = String(row.verification.reference ?? '');
      if (/price-deviation=/i.test(reference)) return true;
    }
  }
  return false;
}

/**
 * A price check that failed without a deviation is a data problem, not a
 * deviation problem: the price input was unavailable or unusable. It is
 * reported separately so a user can tell "the price moved too much" from "the
 * price could not be established".
 */
function priceInputFailureReason(
  assessment: Record<string, unknown>
): 'DATA_UNAVAILABLE' | 'DATA_STALE' | null {
  const checks = isRecord(assessment.oracleChecks) ? assessment.oracleChecks : null;
  if (!checks) return null;
  for (const leg of Object.values(checks)) {
    if (!isRecord(leg)) continue;
    const verdict = typeof leg.verdict === 'string' ? leg.verdict : '';
    if (verdict !== 'DANGER' && verdict !== 'BLOCK') continue;
    const deviation =
      typeof leg.maxDeviationPct === 'number' && Number.isFinite(leg.maxDeviationPct)
        ? leg.maxDeviationPct
        : 0;
    if (deviation > 0) continue;
    return leg.staleDataRisk === true ? 'DATA_STALE' : 'DATA_UNAVAILABLE';
  }
  return null;
}

function quoteOnlyScope(args: {
  scenario: MarketScenario;
  input: Record<string, unknown>;
  assessment: Record<string, unknown>;
  marketConfig?: MarketConfig | null | undefined;
}): boolean {
  if (args.marketConfig?.productScope === 'quote_only') return true;
  if (args.scenario !== 'dex_swap') return false;
  const scope = isRecord(args.assessment.scope) ? args.assessment.scope : null;
  const mode =
    typeof args.input.executionMode === 'string'
      ? args.input.executionMode
      : typeof scope?.valuation === 'string'
        ? scope.valuation
        : 'quote_only';
  return mode === 'quote_only' || mode === 'on_chain_quote_only';
}

function availabilityRows(args: {
  evidence: Record<string, unknown>[];
  dataCatalog: DataCatalogSummary | null | undefined;
}): DataAvailabilityRow[] {
  if (args.dataCatalog) {
    return args.dataCatalog.entries.slice(0, 24).map((entry) => ({
      provider: entry.provider,
      role: entry.role,
      status: entry.availability,
      sourceTime: entry.sourceTime,
      retrievedTime: entry.retrievedTime,
      applicability: entry.applicability,
    }));
  }
  return args.evidence.slice(0, 24).map((row) => {
    const status = row.status as TelegramAssessmentEvidenceStatus;
    const source = isRecord(row.source) ? row.source : {};
    return {
      provider: String(row.provider ?? 'unknown'),
      role: roleForKind(row.kind),
      status: availabilityFor(status),
      sourceTime: validDate(row.observedAt),
      retrievedTime: validDate(row.retrievedAt) ?? new Date().toISOString(),
      applicability:
        typeof source.method === 'string' && /configuration|pool|reserve/i.test(source.method)
          ? 'protocol_authoritative'
          : 'reference_only',
    };
  });
}

/** Build the three-dimensional evaluation result from the signed assessment and evidence contract. */
export function buildThreeDimensionalResult(args: {
  scenario: MarketScenario;
  input: Record<string, unknown>;
  assessment: Record<string, unknown>;
  evidenceContract: unknown;
  evidenceReview: TelegramAssessmentEvidenceReview;
  evidenceGate: TelegramEvidenceGateResult;
  marketConfig?: MarketConfig | null;
  marketIdentityCheck?: MarketIdentityCheck | null;
  dataCatalog?: DataCatalogSummary | null;
  marketDataRequirements?: MarketDataRequirementsReport | null;
}): ThreeDimensionalResult {
  const { assessment, evidenceContract, evidenceReview } = args;
  const evidence =
    isRecord(evidenceContract) && Array.isArray(evidenceContract.observations)
      ? evidenceContract.observations.filter(isRecord)
      : [];
  const required = evidence.filter((row) => row.requiredForAllow === true);
  const targetRows = required.length > 0 ? required : evidence;
  const rows = availabilityRows({ evidence, dataCatalog: args.dataCatalog });
  const availability = {
    total: rows.length,
    available: rows.filter((row) => row.status === 'AVAILABLE').length,
    missing: rows.filter((row) => row.status === 'MISSING').length,
    stale: rows.filter((row) => row.status === 'STALE').length,
    rows,
  };

  const codes = new Set<ReasonCode>();
  const reasons: ReasonDetail[] = [];
  const pushReason = (code: ReasonCode, provider?: string, marketId?: string | null) => {
    if (codes.has(code) || reasons.length >= MAX_REASONS) return;
    codes.add(code);
    reasons.push({
      code,
      messageZh: REASON_TEXT[code][0],
      messageEn: REASON_TEXT[code][1],
      ...(provider ? { provider } : {}),
      ...(marketId ? { marketId } : {}),
    });
  };

  if (args.marketIdentityCheck && !args.marketIdentityCheck.ok) {
    pushReason(
      args.marketIdentityCheck.reasonCode === 'WRONG_CHAIN_PARAMETERS'
        ? 'WRONG_CHAIN_PARAMETERS'
        : 'ASSET_OR_MARKET_UNMAPPED'
    );
  }
  const priceInputReason = priceInputFailureReason(assessment);
  if (priceInputReason) pushReason(priceInputReason);
  for (const row of targetRows) {
    const status = row.status as TelegramAssessmentEvidenceStatus;
    const provider = String(row.provider ?? 'unknown');
    const source = isRecord(row.source) ? row.source : null;
    const marketId = source && typeof source.marketId === 'string' ? source.marketId : null;
    if (status === 'UNMAPPED') pushReason('ASSET_OR_MARKET_UNMAPPED', provider, marketId);
    if (status === 'UNAVAILABLE') pushReason('DATA_UNAVAILABLE', provider, marketId);
    if (status === 'STALE') pushReason('DATA_STALE', provider, marketId);
    if (status === 'CONFLICT') pushReason('SOURCE_CONFLICT', provider, marketId);
  }
  if (hasPriceDeviation(assessment, evidenceContract)) pushReason('PRICE_DEVIATION');
  if (quoteOnlyScope(args)) pushReason('SCOPE_QUOTE_ONLY');
  if (!evidenceReview.allowEligible) pushReason('INSUFFICIENT_EVIDENCE_COVERAGE');

  // Item-by-item reconciliation failures are surfaced as reason codes too, so
  // a missing requirement is never only visible in the nested report.
  const requirementReport = args.marketDataRequirements ?? null;
  if (requirementReport) {
    for (const check of requirementReport.checks) {
      if (!check.required) continue;
      const provider = check.actual.provider ?? undefined;
      if (check.status === 'MISSING') pushReason('DATA_UNAVAILABLE', provider);
      if (check.status === 'STALE') pushReason('DATA_STALE', provider);
      if (check.status === 'CONFLICT') {
        pushReason(
          check.reasonCode === 'PRICE_DEVIATION' ? 'PRICE_DEVIATION' : 'SOURCE_CONFLICT',
          provider
        );
      }
      if (check.status === 'INAPPLICABLE') {
        pushReason(
          check.reasonCode === 'WRONG_CHAIN_PARAMETERS'
            ? 'WRONG_CHAIN_PARAMETERS'
            : 'ASSET_OR_MARKET_UNMAPPED',
          provider
        );
      }
    }
  }

  const priceCheckPassedButCoverageIncomplete =
    priceChecksPassed(assessment) && !evidenceReview.allowEligible;
  const noteZh = priceCheckPassedButCoverageIncomplete
    ? '价格检查通过不等于 3/3 VERIFIED；0/3 VERIFIED 表示关键证据尚未独立核验，不代表缺少三个价格 feed。'
    : '证据覆盖与数据可用性、风险结论分别展示；受限结论可由缺失、过期、偏差或范围限制产生。';
  const noteEn = priceCheckPassedButCoverageIncomplete
    ? 'A passing price check is not 3/3 VERIFIED; 0/3 VERIFIED means critical evidence is not independently verified, not that three price feeds are missing.'
    : 'Evidence coverage, data availability, and risk conclusion are reported separately; a restricted result can follow from missing, stale, deviating, or out-of-scope data.';

  const verdict =
    assessment.verdict === 'ALLOW' ||
    assessment.verdict === 'CAUTION' ||
    assessment.verdict === 'BLOCK'
      ? assessment.verdict
      : 'BLOCK';

  return {
    schema: THREE_DIMENSIONAL_RESULT_SCHEMA,
    version: 1,
    marketConfigId: args.marketConfig?.configId ?? null,
    marketConfigVersion: args.marketConfig?.version ?? null,
    dataAvailability: availability,
    evidenceCoverage: {
      status: evidenceReview.status,
      verified: evidenceReview.verified,
      required: evidenceReview.required,
      allowEligible: evidenceReview.allowEligible,
      priceCheckPassedButCoverageIncomplete,
      noteZh,
      noteEn,
    },
    riskConclusion: {
      verdict,
      reasonCodes: reasons.map((row) => row.code),
      reasons,
    },
    sameSourceDuplicateCount: args.dataCatalog?.independentSources.duplicateChannelCount ?? 0,
    requirements: requirementReport
      ? {
          status: requirementReport.summary.status,
          satisfied: requirementReport.summary.satisfied,
          total: requirementReport.summary.total,
          missing: requirementReport.summary.missing,
          stale: requirementReport.summary.stale,
          conflict: requirementReport.summary.conflict,
          inapplicable: requirementReport.summary.inapplicable,
          unbound: requirementReport.summary.unbound,
          requiredTotal: requirementReport.summary.requiredTotal,
          requiredSatisfied: requirementReport.summary.requiredSatisfied,
        }
      : null,
  };
}

/**
 * Compact, single-line, bounded Telegram-ready rendering of the three
 * dimensions. One line keeps the block droppable when a message would
 * otherwise exceed the Telegram character limit.
 */
export function formatThreeDimensionalResult(value: unknown, locale: 'en' | 'zh'): string | null {
  if (!isRecord(value) || value.schema !== THREE_DIMENSIONAL_RESULT_SCHEMA) return null;
  const availability = isRecord(value.dataAvailability) ? value.dataAvailability : null;
  const coverage = isRecord(value.evidenceCoverage) ? value.evidenceCoverage : null;
  const conclusion = isRecord(value.riskConclusion) ? value.riskConclusion : null;
  if (!availability || !coverage || !conclusion) return null;
  const codes = Array.isArray(conclusion.reasonCodes)
    ? conclusion.reasonCodes.filter((code): code is string => typeof code === 'string').slice(0, 6)
    : [];
  const zh = locale === 'zh';
  const availabilityText = zh
    ? `数据可用性：已获取 ${availability.available} / 缺失 ${availability.missing} / 过期 ${availability.stale}`
    : `Data availability: available ${availability.available} / missing ${availability.missing} / stale ${availability.stale}`;
  const coverageText = zh
    ? `证据覆盖：${coverage.verified}/${coverage.required} VERIFIED（${String(coverage.status)}）`
    : `Evidence coverage: ${coverage.verified}/${coverage.required} VERIFIED (${String(coverage.status)})`;
  const conclusionText = zh
    ? `风险结论：${String(conclusion.verdict)}${codes.length ? `（原因码：${codes.join('、')}）` : ''}`
    : `Risk conclusion: ${String(conclusion.verdict)}${codes.length ? ` (reason codes: ${codes.join(', ')})` : ''}`;
  const note = zh ? String(coverage.noteZh ?? '') : String(coverage.noteEn ?? '');
  return [availabilityText, coverageText, conclusionText, note]
    .filter(Boolean)
    .join(' · ')
    .slice(0, MAX_DIMENSION_SUMMARY_LENGTH);
}
