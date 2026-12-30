import {
  INDEPENDENCE_BASIS,
  onchainUpstreamGroup,
  toDataCatalogEntry,
  UNKNOWN_UPSTREAM,
  type DataCatalogEntry,
} from './data-catalog.ts';

import type { TelegramAssessmentEvidenceStatus } from './evidence-contract';
import type {
  MarketConfig,
  MarketDataRequirementSpec,
  MarketScenario,
  RequirementCategory,
  RequirementLeg,
} from './market-config';

/**
 * Market data requirement reconciliation (phase 2 of the data architecture plan).
 *
 * A versioned market configuration declares, item by item, which data a
 * market needs: the protocol parameters, the price the protocol itself uses,
 * the independent reference price, the asset relationship, and the value the
 * caller declared. This module reconciles that declaration against what the
 * signed evidence contract actually carries and reports, for every item, the
 * real source, the source time, the retrieval time, the quote unit and the
 * applicability.
 *
 * The layer is descriptive only. It never adds or removes an observation row,
 * never changes a verdict, and never rewrites the signature, replay or
 * authorization semantics. A requirement that cannot be satisfied is reported
 * as such instead of being quietly dropped.
 */
export const MARKET_DATA_REQUIREMENTS_SCHEMA = 'insight.telegram-market-data-requirements.v1';
const MAX_CHECKS = 24;
const MAX_DETAIL_LENGTH = 240;

export type RequirementStatus =
  /** The declared data was obtained and its source, time and applicability are acceptable. */
  | 'SATISFIED'
  /** The declared data was not obtained, or the read failed. */
  | 'MISSING'
  /** The data exists but falls outside the applicable freshness window. */
  | 'STALE'
  /** A carrier exists but belongs to another chain, pool or asset. */
  | 'INAPPLICABLE'
  /** Two carriers disagree, or a reported deviation crosses the reviewed limit. */
  | 'CONFLICT'
  /** The value is present but its source identity is not bound to the signed evidence. */
  | 'UNBOUND';

/**
 * Source independence is reported on its own axis: a relayed channel of one
 * upstream is a derived reference, never a second independent source.
 */
export type RequirementIndependence = 'independent' | 'derived' | 'none';

export type RequirementReasonCode =
  | 'DATA_UNAVAILABLE'
  | 'DATA_STALE'
  | 'ASSET_OR_MARKET_UNMAPPED'
  | 'SOURCE_CONFLICT'
  | 'PRICE_DEVIATION'
  | 'WRONG_CHAIN_PARAMETERS'
  | 'SOURCE_NOT_BOUND';

export type RequirementActual = {
  provider: string | null;
  upstreamSource: string | null;
  upstreamGroup: string | null;
  sourceTime: string | null;
  retrievedTime: string | null;
  quoteUnit: string | null;
  assetId: string | null;
  marketId: string | null;
  chainScope: string | null;
  contractAddress: string | null;
  evidenceStatus: TelegramAssessmentEvidenceStatus | null;
  verificationMethod: string | null;
  verificationStatus: string | null;
  independence: RequirementIndependence;
  /** True when every carrier of this requirement comes from one upstream. */
  duplicateChannel: boolean;
  carrierCount: number;
};

export type MarketDataRequirementCheck = {
  requirementId: string;
  category: RequirementCategory;
  label: string;
  leg: RequirementLeg;
  assetSymbol: string | null;
  required: boolean;
  status: RequirementStatus;
  reasonCode: RequirementReasonCode | null;
  detail: string | null;
  actual: RequirementActual;
};

export type MarketDataRequirementsReport = {
  schema: typeof MARKET_DATA_REQUIREMENTS_SCHEMA;
  version: 1;
  scenario: MarketScenario;
  marketConfigId: string | null;
  marketConfigVersion: string | null;
  generatedAt: string;
  checks: MarketDataRequirementCheck[];
  summary: {
    total: number;
    satisfied: number;
    missing: number;
    stale: number;
    inapplicable: number;
    conflict: number;
    unbound: number;
    requiredTotal: number;
    requiredSatisfied: number;
    /** Number of distinct upstream groups, not the number of checks. */
    independentCount: number;
    independentGroups: string[];
    independenceBasis: typeof INDEPENDENCE_BASIS;
    derivedCount: number;
    duplicateChannelCount: number;
    status: 'SATISFIED' | 'PARTIAL' | 'UNSATISFIED';
  };
};

type Candidate = {
  entry: DataCatalogEntry;
  kind: string;
  provider: string;
  status: TelegramAssessmentEvidenceStatus;
  contractAddress: string | null;
  verificationMethod: string | null;
  verificationStatus: string | null;
  freshnessSeconds: number | null;
  rawPayload: string | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function emptyActual(): RequirementActual {
  return {
    provider: null,
    upstreamSource: null,
    upstreamGroup: null,
    sourceTime: null,
    retrievedTime: null,
    quoteUnit: null,
    assetId: null,
    marketId: null,
    chainScope: null,
    contractAddress: null,
    evidenceStatus: null,
    verificationMethod: null,
    verificationStatus: null,
    independence: 'none',
    duplicateChannel: false,
    carrierCount: 0,
  };
}

function boundedDetail(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, MAX_DETAIL_LENGTH);
}

function buildCandidates(evidenceContract: unknown): Candidate[] {
  if (!isRecord(evidenceContract) || !Array.isArray(evidenceContract.observations)) return [];
  const candidates: Candidate[] = [];
  for (const row of evidenceContract.observations) {
    if (!isRecord(row)) continue;
    const entry = toDataCatalogEntry(row);
    const source = isRecord(row.source) ? row.source : {};
    const verification = isRecord(row.verification) ? row.verification : {};
    const rawEvidence = isRecord(row.rawEvidence) ? row.rawEvidence : {};
    candidates.push({
      entry,
      kind: String(row.kind ?? ''),
      provider: String(row.provider ?? ''),
      status: entry.evidenceStatus,
      contractAddress:
        typeof source.contractAddress === 'string' ? source.contractAddress.toLowerCase() : null,
      verificationMethod: typeof verification.method === 'string' ? verification.method : null,
      verificationStatus: typeof verification.status === 'string' ? verification.status : null,
      freshnessSeconds:
        typeof row.freshnessSeconds === 'number' && Number.isFinite(row.freshnessSeconds)
          ? row.freshnessSeconds
          : null,
      rawPayload: typeof rawEvidence.payload === 'string' ? rawEvidence.payload : null,
    });
  }
  return candidates;
}

/** Symbol of the reviewed asset behind one leg of the request. */
function legSymbol(
  scenario: MarketScenario,
  input: Record<string, unknown>,
  leg: RequirementLeg
): string | null {
  const upper = (value: unknown): string | null =>
    typeof value === 'string' && value.trim().length > 0 ? value.trim().toUpperCase() : null;
  if (scenario === 'hyperliquid_perps') return upper(input.assetSymbol);
  if (scenario === 'dex_swap') return null;
  if (leg === 'collateral') return upper(input.collateralSymbol);
  if (leg === 'loan') return upper(input.loanSymbol);
  return null;
}

function providerMatches(candidate: Candidate, spec: MarketDataRequirementSpec): boolean {
  if (spec.carrierProviders.length === 0) return true;
  const provider = candidate.provider.toLowerCase();
  return spec.carrierProviders.some((pattern) => {
    const expected = pattern.toLowerCase();
    return provider === expected || provider.startsWith(expected);
  });
}

function kindMatches(candidate: Candidate, spec: MarketDataRequirementSpec): boolean {
  if (spec.carrierKinds.length === 0) return false;
  return (spec.carrierKinds as string[]).includes(candidate.kind);
}

function assetMatches(
  candidate: Candidate,
  expectedAssetId: string | null,
  leg: RequirementLeg
): boolean {
  if (!expectedAssetId) return true;
  if (candidate.entry.assetIds.length === 0) {
    // A carrier without an asset binding cannot prove the asset identity, so it
    // is accepted only when the provider itself names the leg.
    if (leg === 'collateral' || leg === 'loan') {
      return candidate.provider.toLowerCase().endsWith(`:${leg}`);
    }
    return true;
  }
  return candidate.entry.assetIds.includes(expectedAssetId);
}

function chainMatches(candidate: Candidate, expectedChainScope: string | null): boolean {
  if (!expectedChainScope) return true;
  if (!candidate.entry.chainScope) return true;
  return candidate.entry.chainScope === expectedChainScope;
}

function contractMatches(candidate: Candidate, expectedContract: string | null): boolean {
  if (!expectedContract) return true;
  if (!candidate.contractAddress) return true;
  return candidate.contractAddress === expectedContract.toLowerCase();
}

function candidateAgeSeconds(candidate: Candidate): number | null {
  if (candidate.freshnessSeconds !== null) return candidate.freshnessSeconds;
  const observed = candidate.entry.sourceTime;
  const retrieved = candidate.entry.retrievedTime;
  if (!observed || !retrieved) return null;
  const seconds = (Date.parse(retrieved) - Date.parse(observed)) / 1000;
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

function isStale(candidate: Candidate, maxAgeSeconds: number | null): boolean {
  if (candidate.status === 'STALE') return true;
  if (maxAgeSeconds === null) return false;
  const age = candidateAgeSeconds(candidate);
  return age !== null && age > maxAgeSeconds;
}

function independenceOf(candidates: Candidate[]): {
  independence: RequirementIndependence;
  duplicateChannel: boolean;
} {
  if (candidates.length === 0) return { independence: 'none', duplicateChannel: false };
  const groups = new Set(candidates.map((row) => row.entry.upstreamGroup));
  const duplicateChannel = candidates.length > 1 && groups.size === 1;
  if (candidates.some((row) => row.entry.countableAsIndependent)) {
    return { independence: 'independent', duplicateChannel };
  }
  if (
    candidates.some(
      (row) => row.entry.upstreamSource !== 'UNKNOWN' && row.entry.upstreamSource !== null
    )
  ) {
    return { independence: 'derived', duplicateChannel };
  }
  return { independence: 'none', duplicateChannel };
}

function actualFrom(
  candidates: Candidate[],
  fallback: { provider?: string | null; sourceTime?: string | null } = {}
): RequirementActual {
  const actual = emptyActual();
  const best = bestCarrier(candidates);
  actual.carrierCount = candidates.length;
  const { independence, duplicateChannel } = independenceOf(candidates);
  actual.independence = independence;
  actual.duplicateChannel = duplicateChannel;
  if (!best) {
    actual.provider = fallback.provider ?? null;
    actual.sourceTime = fallback.sourceTime ?? null;
    return actual;
  }
  actual.provider = best.provider;
  actual.upstreamSource = best.entry.upstreamSource;
  actual.upstreamGroup = best.entry.upstreamGroup;
  actual.sourceTime = best.entry.sourceTime;
  actual.retrievedTime = best.entry.retrievedTime;
  actual.quoteUnit = best.entry.quoteUnit;
  actual.assetId = best.entry.assetId;
  actual.marketId = best.entry.marketId;
  actual.chainScope = best.entry.chainScope;
  actual.contractAddress = best.contractAddress;
  actual.evidenceStatus = best.status;
  actual.verificationMethod = best.verificationMethod;
  actual.verificationStatus = best.verificationStatus;
  return actual;
}

const STATUS_PRECEDENCE: TelegramAssessmentEvidenceStatus[] = [
  'VERIFIED',
  'SOURCE_REPORTED',
  'STALE',
  'CONFLICT',
  'UNAVAILABLE',
  'UNMAPPED',
];

function bestCarrier(candidates: Candidate[]): Candidate | null {
  if (candidates.length === 0) return null;
  return [...candidates].sort((left, right) => {
    const leftRank = STATUS_PRECEDENCE.indexOf(left.status);
    const rightRank = STATUS_PRECEDENCE.indexOf(right.status);
    return (leftRank < 0 ? 99 : leftRank) - (rightRank < 0 ? 99 : rightRank);
  })[0];
}

function declaredInput(
  evidenceContract: unknown,
  path: string
): { present: boolean; kind: string | null } {
  if (!isRecord(evidenceContract) || !Array.isArray(evidenceContract.inputSources)) {
    return { present: false, kind: null };
  }
  for (const source of evidenceContract.inputSources) {
    if (!isRecord(source)) continue;
    if (typeof source.path === 'string' && source.path === path) {
      return { present: true, kind: typeof source.kind === 'string' ? source.kind : null };
    }
  }
  return { present: false, kind: null };
}

type ProtocolPriceBinding = {
  value: number;
  aligned: boolean;
  sourceTime: string | null;
  sourceProvider: string | null;
  contractAddress: string | null;
  method: string | null;
  chainId: number | null;
};

const EVM_ADDRESS = /^0x[\da-fA-F]{40}$/;

/**
 * The protocol price the guard actually used, plus the source identity bound
 * into the signed same-block oracle summary when available.
 *
 * Base lending now carries `SameBlockOraclePriceSummary` objects in
 * `assessment.sameBlockOracle`; older fixtures carry bare numbers. Both shapes
 * are read, but only a bound feed contract plus aligned source time can turn
 * the requirement from UNBOUND into SATISFIED.
 */
function protocolPriceBinding(
  scenario: MarketScenario,
  assessment: Record<string, unknown>,
  leg: RequirementLeg
): ProtocolPriceBinding | null {
  const finite = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;
  const plain = (value: number): ProtocolPriceBinding => ({
    value,
    aligned: true,
    sourceTime: null,
    sourceProvider: null,
    contractAddress: null,
    method: null,
    chainId: null,
  });
  if (scenario === 'base_lending') {
    const sameBlock = isRecord(assessment.sameBlockOracle) ? assessment.sameBlockOracle : null;
    if (!sameBlock) return null;
    const entry = sameBlock[leg];
    if (!isRecord(entry)) {
      const value = finite(entry);
      return value === null ? null : plain(value);
    }
    const value = finite(entry.price);
    if (value === null || value <= 0) return null;
    const aligned =
      entry.aligned !== false && entry.observedBlockNumber === entry.targetBlockNumber;
    const ms = entry.sourceUpdatedAtMs;
    const sourceTime =
      typeof ms === 'number' && Number.isFinite(ms) && ms > 0 && ms < 8.64e15
        ? new Date(ms).toISOString()
        : null;
    const source = isRecord(entry.source) ? entry.source : null;
    const address =
      typeof source?.contractAddress === 'string' ? source.contractAddress.trim() : '';
    return {
      value,
      aligned,
      sourceTime,
      sourceProvider:
        typeof source?.provider === 'string' && source.provider.length > 0
          ? source.provider.trim().slice(0, 40)
          : null,
      contractAddress: EVM_ADDRESS.test(address) ? address.toLowerCase() : null,
      method:
        typeof source?.method === 'string' && source.method.length > 0
          ? source.method.trim().slice(0, 60)
          : null,
      chainId:
        typeof source?.chainId === 'number' && Number.isSafeInteger(source.chainId)
          ? source.chainId
          : null,
    };
  }
  if (scenario === 'hyperliquid_perps') {
    const venue = isRecord(assessment.venue) ? assessment.venue : null;
    const value = venue ? finite(venue.markPrice) : null;
    return value === null ? null : plain(value);
  }
  const quote = isRecord(assessment.quote) ? assessment.quote : null;
  if (!quote) return null;
  for (const key of ['priceUsd', 'priceOutUsd', 'amountOutUsd']) {
    const value = finite(quote[key]);
    if (value !== null) return plain(value);
  }
  return null;
}

type CarrierScope = {
  relevant: Candidate[];
  assetScoped: Candidate[];
  chainScoped: Candidate[];
};

/**
 * A requirement scoped to a reviewed asset can only be satisfied when the
 * reviewed relation is known and consistent with the declaration.
 */
function applyAssetRelationship(
  check: MarketDataRequirementCheck,
  spec: MarketDataRequirementSpec,
  symbol: string | null,
  relation: { relation: string } | undefined
): boolean {
  if (!symbol || !relation) {
    check.status = 'INAPPLICABLE';
    check.reasonCode = 'ASSET_OR_MARKET_UNMAPPED';
    check.detail = boundedDetail(
      `资产 ${symbol ?? '未知'} 未映射到该市场的已审资产身份，无法核对资产关系。`
    );
    return false;
  }
  if (spec.expectedRelation && relation.relation !== spec.expectedRelation) {
    check.status = 'CONFLICT';
    check.reasonCode = 'SOURCE_CONFLICT';
    check.detail = boundedDetail(
      `已审资产关系为 ${relation.relation}，与本项声明的 ${spec.expectedRelation} 不一致。`
    );
    return false;
  }
  return true;
}

/**
 * A caller-declared value only counts when the signed evidence registers the
 * input path as a user declaration.
 */
function applyUserDeclaredValue(
  check: MarketDataRequirementCheck,
  spec: MarketDataRequirementSpec,
  input: Record<string, unknown>,
  evidenceContract: unknown
): boolean {
  const path = spec.inputPath;
  const key = path?.startsWith('/input/') ? path.slice('/input/'.length) : null;
  const value = key ? input[key] : undefined;
  const declared = path ? declaredInput(evidenceContract, path) : { present: false, kind: null };
  const numeric = typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
  if (numeric === null) {
    check.status = 'MISSING';
    check.reasonCode = 'DATA_UNAVAILABLE';
    check.detail = boundedDetail(`调用方未提供 ${path ?? '申报值'} 的有效数值。`);
    return false;
  }
  if (!declared.present) {
    check.status = 'UNBOUND';
    check.reasonCode = 'SOURCE_NOT_BOUND';
    check.detail = boundedDetail(
      `数值已取得，但 ${path ?? '输入'} 未在签名证据的输入来源中登记为调用方申报。`
    );
    check.actual = actualFrom([], { provider: 'caller-declared' });
    return false;
  }
  if (declared.kind !== 'user_declared') {
    check.status = 'INAPPLICABLE';
    check.reasonCode = 'ASSET_OR_MARKET_UNMAPPED';
    check.detail = boundedDetail(
      `${path ?? '输入'} 在签名证据中登记为 ${declared.kind ?? '未知'}，不是调用方申报值。`
    );
    return false;
  }
  check.status = 'SATISFIED';
  check.actual = actualFrom([], { provider: 'caller-declared' });
  check.actual.sourceTime = check.actual.retrievedTime = null;
  return true;
}

/**
 * Distinguish "no carrier at all" from "a carrier of another chain or
 * asset": the second is an applicability problem, not a data outage.
 */
function applyMissingCarrier(
  check: MarketDataRequirementCheck,
  scope: CarrierScope,
  expected: { expectedChainScope: string | null; expectedContract: string | null }
): void {
  const otherChain = scope.assetScoped.find(
    (candidate) => !chainMatches(candidate, expected.expectedChainScope)
  );
  const otherContract = scope.assetScoped.find(
    (candidate) =>
      chainMatches(candidate, expected.expectedChainScope) &&
      !contractMatches(candidate, expected.expectedContract)
  );
  if (otherChain) {
    check.status = 'INAPPLICABLE';
    check.reasonCode = 'WRONG_CHAIN_PARAMETERS';
    check.detail = boundedDetail(
      `同名数据来自 ${otherChain.entry.chainScope ?? '未知链'}，不适用于 ${expected.expectedChainScope ?? '本市场'}。`
    );
    check.actual = actualFrom([otherChain]);
    return;
  }
  if (otherContract) {
    check.status = 'INAPPLICABLE';
    check.reasonCode = 'ASSET_OR_MARKET_UNMAPPED';
    check.detail = boundedDetail(
      `数据来自另一个池或储备（${otherContract.contractAddress ?? '未知合约'}），不适用于本市场。`
    );
    check.actual = actualFrom([otherContract]);
    return;
  }
  if (scope.assetScoped.length > 0) {
    check.status = 'INAPPLICABLE';
    check.reasonCode = 'ASSET_OR_MARKET_UNMAPPED';
    check.detail = boundedDetail(
      `已取得的数据绑定的是其他资产（${scope.assetScoped[0].entry.assetIds.join(', ') || '未绑定'}）。`
    );
    check.actual = actualFrom(scope.assetScoped);
    return;
  }
  if (scope.relevant.length > 0) {
    check.status = 'INAPPLICABLE';
    check.reasonCode = 'ASSET_OR_MARKET_UNMAPPED';
    check.detail = boundedDetail('已取得的数据不属于本项要求的资产或腿。');
    check.actual = actualFrom(scope.relevant);
    return;
  }
  check.status = 'MISSING';
  check.reasonCode = 'DATA_UNAVAILABLE';
  check.detail = boundedDetail('签名证据中没有本项要求的来源。');
}

/** Status of a requirement whose carrier is present in the signed evidence. */
function applyCarrierStatus(
  check: MarketDataRequirementCheck,
  chainScoped: Candidate[],
  maxAgeSeconds: number | null
): void {
  const available = chainScoped.filter(
    (candidate) => candidate.status === 'VERIFIED' || candidate.status === 'SOURCE_REPORTED'
  );
  const conflicted = chainScoped.find((candidate) => candidate.status === 'CONFLICT');
  const staleCarrier = chainScoped.find((candidate) => isStale(candidate, maxAgeSeconds));
  if (conflicted) {
    check.status = 'CONFLICT';
    check.reasonCode = 'SOURCE_CONFLICT';
    check.detail = boundedDetail('来源之间存在冲突，冲突未解决。');
    check.actual = actualFrom([conflicted]);
    return;
  }
  if (available.length > 0) {
    const staleAvailable = available.find((candidate) => isStale(candidate, maxAgeSeconds));
    if (staleAvailable) {
      check.status = 'STALE';
      check.reasonCode = 'DATA_STALE';
      check.detail = boundedDetail(`数据超过适用时效（${maxAgeSeconds ?? '未配置'} 秒窗口）。`);
      check.actual = actualFrom([staleAvailable]);
      return;
    }
    check.status = 'SATISFIED';
    check.actual = actualFrom(available);
    return;
  }
  if (staleCarrier) {
    check.status = 'STALE';
    check.reasonCode = 'DATA_STALE';
    check.detail = boundedDetail('数据已取得但超过适用时效。');
    check.actual = actualFrom([staleCarrier]);
    return;
  }
  check.status = 'MISSING';
  check.reasonCode = 'DATA_UNAVAILABLE';
  check.detail = boundedDetail('来源存在但读取失败或未映射。');
  check.actual = actualFrom(chainScoped);
}

/**
 * Reconcile every declared requirement of one market configuration against
 * the signed evidence contract.
 */
export function buildMarketDataRequirementsReport(args: {
  scenario: MarketScenario;
  input: Record<string, unknown>;
  assessment: Record<string, unknown>;
  evidenceContract: unknown;
  marketConfig?: MarketConfig | null;
}): MarketDataRequirementsReport {
  const { assessment, evidenceContract, marketConfig } = args;
  const candidates = buildCandidates(evidenceContract);
  const checks: MarketDataRequirementCheck[] = [];
  const expectedChainScope =
    marketConfig && marketConfig.chainId !== null ? `eip155:${marketConfig.chainId}` : null;
  const expectedContract =
    marketConfig?.poolOrReserveIdentity.kind === 'pool' ||
    marketConfig?.poolOrReserveIdentity.kind === 'reserve'
      ? marketConfig.poolOrReserveIdentity.id
      : null;

  for (const spec of (marketConfig?.dataRequirements ?? []).slice(0, MAX_CHECKS)) {
    const symbol = spec.assetSymbol ?? legSymbol(args.scenario, args.input, spec.leg);
    const relation = symbol
      ? (marketConfig?.assetRelations ?? []).find((row) => row.symbol.toUpperCase() === symbol)
      : undefined;
    const expectedAssetId = relation?.assetId ?? null;
    const maxAgeSeconds = spec.maxAgeSeconds ?? marketConfig?.freshnessRules.maxAgeSeconds ?? null;

    const check: MarketDataRequirementCheck = {
      requirementId: spec.requirementId,
      category: spec.category,
      label: spec.label,
      leg: spec.leg,
      assetSymbol: symbol,
      required: spec.required,
      status: 'MISSING',
      reasonCode: null,
      detail: null,
      actual: emptyActual(),
    };

    // Asset identity: a requirement scoped to a reviewed asset can only be
    // satisfied by a carrier that binds that exact asset.
    if (
      spec.category === 'asset_relationship' &&
      !applyAssetRelationship(check, spec, symbol, relation)
    ) {
      checks.push(check);
      continue;
    }

    if (spec.category === 'user_declared_value') {
      applyUserDeclaredValue(check, spec, args.input, evidenceContract);
      checks.push(check);
      continue;
    }

    const relevant = candidates.filter(
      (candidate) => kindMatches(candidate, spec) && providerMatches(candidate, spec)
    );
    const assetScoped = relevant.filter((candidate) =>
      assetMatches(candidate, expectedAssetId, spec.leg)
    );
    const chainScoped = assetScoped.filter(
      (candidate) =>
        chainMatches(candidate, expectedChainScope) && contractMatches(candidate, expectedContract)
    );
    const scope: CarrierScope = { relevant, assetScoped, chainScoped };

    if (chainScoped.length === 0) {
      applyMissingCarrier(check, scope, { expectedChainScope, expectedContract });
      applyUnboundFallback(check, spec, args.scenario, assessment);
      checks.push(check);
      continue;
    }

    applyCarrierStatus(check, chainScoped, maxAgeSeconds);

    // A protocol price that only exists as a number in the assessment is
    // reported as unbound: the value is real, but its source identity is not
    // part of the signed evidence.
    applyUnboundFallback(check, spec, args.scenario, assessment);

    // A price leg that the source itself reported as failed is not satisfied
    // by the mere existence of an observation row: the row says "source
    // reported", the source says "no usable price".
    if (spec.category === 'reference_price') {
      const limit =
        symbol !== null
          ? (marketConfig?.deviationRules.perAssetMaxDeviationPct ?? {})[symbol]
          : undefined;
      applyPriceLegOutcome(check, legOutcome(assessment, spec.leg, chainScoped), limit);
    }

    checks.push(check);
  }

  // Count distinct upstream groups rather than checks: one verified feed can
  // satisfy several requirements (for example protocol price and reference
  // price) without becoming multiple independent sources.
  const independentGroups = [
    ...new Set(
      checks
        .filter((row) => row.actual.independence === 'independent')
        .map((row) => row.actual.upstreamGroup)
        .filter((group): group is string => group !== null && group !== UNKNOWN_UPSTREAM)
    ),
  ].sort();
  const summary = {
    total: checks.length,
    satisfied: checks.filter((row) => row.status === 'SATISFIED').length,
    missing: checks.filter((row) => row.status === 'MISSING').length,
    stale: checks.filter((row) => row.status === 'STALE').length,
    inapplicable: checks.filter((row) => row.status === 'INAPPLICABLE').length,
    conflict: checks.filter((row) => row.status === 'CONFLICT').length,
    unbound: checks.filter((row) => row.status === 'UNBOUND').length,
    requiredTotal: checks.filter((row) => row.required).length,
    requiredSatisfied: checks.filter((row) => row.required && row.status === 'SATISFIED').length,
    independentCount: independentGroups.length,
    independentGroups,
    independenceBasis: INDEPENDENCE_BASIS,
    derivedCount: checks.filter((row) => row.actual.independence === 'derived').length,
    duplicateChannelCount: checks.filter((row) => row.actual.duplicateChannel).length,
    status:
      checks.length === 0
        ? 'UNSATISFIED'
        : checks.every((row) => row.status === 'SATISFIED')
          ? 'SATISFIED'
          : checks.some((row) => row.status === 'SATISFIED')
            ? 'PARTIAL'
            : 'UNSATISFIED',
  } as const;

  return {
    schema: MARKET_DATA_REQUIREMENTS_SCHEMA,
    version: 1,
    scenario: args.scenario,
    marketConfigId: marketConfig?.configId ?? null,
    marketConfigVersion: marketConfig?.version ?? null,
    generatedAt: new Date().toISOString(),
    checks,
    summary,
  };
}

/**
 * The outcome a price source reported for one leg: whether a usable price was
 * established, and how far it moved.
 */
type LegOutcome = {
  verdict: string | null;
  maxDeviationPct: number | null;
  participantCount: number | null;
  staleDataRisk: boolean | null;
};

function readOutcomeFields(value: Record<string, unknown>): LegOutcome | null {
  const verdict = typeof value.verdict === 'string' ? value.verdict : null;
  const deviation = value.maxDeviationPct;
  const participants = value.participantCount;
  if (verdict === null && (typeof deviation !== 'number' || typeof participants !== 'number')) {
    return null;
  }
  return {
    verdict,
    maxDeviationPct: typeof deviation === 'number' && Number.isFinite(deviation) ? deviation : null,
    participantCount:
      typeof participants === 'number' && Number.isFinite(participants) ? participants : null,
    staleDataRisk: value.staleDataRisk === true,
  };
}

/**
 * Read the outcome the price source itself reported. The in-memory assessment
 * is preferred; the signed payload of the carrier is the fallback, so a
 * contract read on its own still shows the failed price.
 */
function legOutcome(
  assessment: Record<string, unknown>,
  leg: RequirementLeg,
  carriers: Candidate[]
): LegOutcome | null {
  const checks = isRecord(assessment.oracleChecks) ? assessment.oracleChecks : null;
  if (checks) {
    const entry = leg === 'market' ? (checks.collateral ?? checks.loan) : checks[leg];
    if (isRecord(entry)) {
      const outcome = readOutcomeFields(entry);
      if (outcome) return outcome;
    }
  }
  for (const carrier of carriers) {
    if (!carrier.rawPayload) continue;
    try {
      const parsed: unknown = JSON.parse(carrier.rawPayload);
      if (!isRecord(parsed)) continue;
      const outcome = readOutcomeFields(parsed);
      if (outcome) return outcome;
    } catch {
      // A payload that is not JSON simply carries no outcome.
    }
  }
  return null;
}

/**
 * Apply the reported price outcome to a reference price requirement. A leg
 * that failed to produce a usable price is a data problem, not a deviation
 * problem, and the two are reported with different reason codes.
 */
function applyPriceLegOutcome(
  check: MarketDataRequirementCheck,
  outcome: LegOutcome | null,
  limit: number | undefined
): void {
  if (!outcome) return;
  const verdict = (outcome.verdict ?? '').toUpperCase();
  const deviation = outcome.maxDeviationPct;
  const failed =
    verdict === 'BLOCK' ||
    verdict === 'DANGER' ||
    verdict === 'FAIL' ||
    verdict === 'UNAVAILABLE' ||
    (outcome.verdict === null && outcome.participantCount === 0);
  if (failed) {
    if (deviation !== null && deviation > 0) {
      check.status = 'CONFLICT';
      check.reasonCode = 'PRICE_DEVIATION';
      check.detail = boundedDetail(`来源报告价格偏差 ${deviation.toFixed(4)}%，该腿价格不可采信。`);
      return;
    }
    if (outcome.staleDataRisk === true) {
      check.status = 'STALE';
      check.reasonCode = 'DATA_STALE';
      check.detail = boundedDetail('来源报告该腿价格存在过期风险。');
      return;
    }
    check.status = 'MISSING';
    check.reasonCode = 'DATA_UNAVAILABLE';
    check.detail = boundedDetail('来源未取得可用价格（价格输入失败，不是偏差问题）。');
    return;
  }
  if (typeof limit === 'number' && deviation !== null && deviation > limit) {
    check.status = 'CONFLICT';
    check.reasonCode = 'PRICE_DEVIATION';
    check.detail = boundedDetail(
      `参考价格偏差 ${deviation.toFixed(4)}% 超过该资产的阈值 ${limit}%。`
    );
  }
}

/**
 * A protocol price is satisfied only when the assessment binds both a usable
 * value and a verified feed identity with aligned source time. A bare numeric
 * value stays UNBOUND: it is real, but its provenance is not part of the
 * signed evidence.
 */
function applyUnboundFallback(
  check: MarketDataRequirementCheck,
  spec: MarketDataRequirementSpec,
  scenario: MarketScenario,
  assessment: Record<string, unknown>
): void {
  if (check.status !== 'MISSING' || spec.category !== 'protocol_used_price') return;
  const binding = protocolPriceBinding(scenario, assessment, spec.leg);
  if (!binding) return;
  if (binding.aligned && binding.sourceTime && binding.contractAddress) {
    const provider = binding.sourceProvider ?? 'chainlink';
    const chainScope = binding.chainId !== null ? `eip155:${binding.chainId}` : null;
    const upstreamGroup = onchainUpstreamGroup(chainScope, binding.contractAddress);
    check.status = 'SATISFIED';
    check.reasonCode = null;
    check.detail = boundedDetail(
      `协议价格已取得，来源 ${provider} 合约 ${binding.contractAddress} 已绑定并同块对齐。`
    );
    check.actual = {
      ...check.actual,
      provider,
      upstreamSource: provider,
      upstreamGroup: upstreamGroup ?? UNKNOWN_UPSTREAM,
      sourceTime: binding.sourceTime,
      quoteUnit: 'USD',
      chainScope: chainScope ?? check.actual.chainScope,
      contractAddress: binding.contractAddress,
      verificationMethod: binding.method,
      independence: upstreamGroup !== null ? 'independent' : 'none',
    };
    return;
  }
  check.status = 'UNBOUND';
  check.reasonCode = 'SOURCE_NOT_BOUND';
  check.detail = boundedDetail(
    '协议价格数值已取得，但其来源身份（feed 合约或读取方法）未绑定到签名证据。'
  );
}

/**
 * Compact, single-line, bounded rendering of the requirement reconciliation.
 */
export function formatMarketDataRequirements(value: unknown, locale: 'en' | 'zh'): string | null {
  if (!isRecord(value) || value.schema !== MARKET_DATA_REQUIREMENTS_SCHEMA) return null;
  const summary = isRecord(value.summary) ? value.summary : null;
  if (!summary) return null;
  const zh = locale === 'zh';
  const total = Number(summary.total ?? 0);
  const satisfied = Number(summary.satisfied ?? 0);
  const missing = Number(summary.missing ?? 0);
  const stale = Number(summary.stale ?? 0);
  const conflict = Number(summary.conflict ?? 0);
  const inapplicable = Number(summary.inapplicable ?? 0);
  const unbound = Number(summary.unbound ?? 0);
  const parts = zh
    ? [
        `逐项核对：满足 ${satisfied}/${total}`,
        `缺失 ${missing}`,
        `过期 ${stale}`,
        `冲突 ${conflict}`,
        `不适用 ${inapplicable}`,
        `未绑定来源 ${unbound}`,
      ]
    : [
        `Requirement check: satisfied ${satisfied}/${total}`,
        `missing ${missing}`,
        `stale ${stale}`,
        `conflict ${conflict}`,
        `inapplicable ${inapplicable}`,
        `unbound ${unbound}`,
      ];
  return parts.join(' · ').slice(0, 300);
}
