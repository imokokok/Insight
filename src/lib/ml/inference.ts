/**
 * Pure-TypeScript ML inference for the oracle-risk model.
 *
 * Loads the XGBoost model(s) exported by ml/train.py (JSON of flattened trees)
 * and scores a feature vector with NO Python runtime and NO native deps in the
 * app. The model is baked in at build time (static JSON import) and refreshes
 * on each deploy after the training cron commits a new one.
 *
 * MODEL VERSIONS:
 *  - v1 (legacy): a single 6h model — { trees, featureNames, baseScore, ... } at
 *    the top level. Read as one "6h" horizon.
 *  - v2 (current): dual-horizon — { horizons: { "1h": Horizon|null, "6h":
 *    Horizon } }. The 1h model is a near-term alarm; the 6h model is the
 *    strategic horizon. If 1h is null (too few positives to train), only 6h is
 *    scored. The combined score is max(1h, 6h) so EITHER horizon flagging risk
 *    raises manipulationRiskScore (errs toward caution — correct for a safety
 *    system).
 *
 * NAME-BASED FEATURE MAPPING: a horizon's `featureNames` tells the scorer which
 * feature goes in which slot. A v1 model (7 features) and a v2 model (11) both
 * score correctly from the same PreTradeFeatures map — missing names default to
 * 0. This is what lets train.py add features without breaking deployed models.
 *
 * Self-verifying: on first load, the scorer reproduces each horizon's
 * `verificationSamples` (XGBoost's own predict_proba). If the TS tree-walker
 * disagrees beyond tolerance — e.g. due to an XGBoost version quirk — that
 * horizon is disabled; if ALL horizons fail, inference returns null so the
 * pre-trade check falls back to rules-only rather than emitting wrong scores.
 *
 * Prediction math: base_score = 0.5 (set by the trainer) => logit bias = 0, so
 *   proba = sigmoid(Σ leaf_weight). A sample goes left ("yes") when
 *   feature[split] < threshold, else right ("no") — matching XGBoost's split
 *   direction.
 *
 * float32 fidelity: XGBoost stores split thresholds as float32 internally and
 * compares in float32, but `get_dump` emits those thresholds as float64-looking
 * decimals. Comparing a float64 feature against the dumped threshold diverges
 * from XGBoost exactly at boundary samples. We emulate XGBoost by rounding BOTH
 * the feature value and the threshold to the nearest float32 via Math.fround
 * before the `<` comparison. Without this, ~1/20 verification samples miss by
 * >tolerance and the model disables itself.
 */

import modelJson from '@/../ml/models/oracle_risk_model.json';

import { roundTo } from '@/lib/utils/format';
import { createLogger } from '@/lib/utils/logger';

const logger = createLogger('MlInference');

export interface MlModelNode {
  nodeid: number;
  // Internal node:
  split?: number;
  threshold?: number;
  yes?: number;
  no?: number;
  // Leaf:
  leaf?: number;
}

/** One trained horizon (1h or 6h). */
export interface MlHorizon {
  evalWindowHours: number;
  featureNames: string[];
  baseScore: number;
  /** Operating points for calibrated onset probabilities. */
  riskThresholds?: { medium: number; high: number };
  trees: MlModelNode[][];
  /** Per-feature fill for names missing from the caller's feature map. */
  neutralFill?: Record<string, number>;
  /** Reliability tables mapping raw probability -> realized positive rate. */
  calibration?: MlCalibration;
  metrics: Record<string, unknown>;
  verificationSamples?: Array<[FeatureVector, number]>;
  verificationTolerance?: number;
}

/**
 * Reliability calibration exported by train.py: equal-width bins over the RAW
 * probability; `calibrated[i]` is fitted using the earlier validation
 * calibration split. Class tables exist only when that class has enough
 * calibration rows — the scorer falls back to the default table, then raw.
 */
export interface MlCalibration {
  default?: CalibrationTable | null;
  stable?: CalibrationTable | null;
  volatile?: CalibrationTable | null;
}

export interface CalibrationTable {
  bins: number;
  /** Calibration-split row counts by raw-probability bin, not test counts. */
  counts: number[];
  /** Validation-fitted probabilities applied to each raw-probability bin. */
  calibrated: number[];
}

/** v2 model: dual-horizon. */
export interface MlModelV2 {
  version: 2;
  active: boolean;
  inactiveReason?: string;
  trainedAt: string | null;
  featureSchemaVersion?: number;
  labelSpecVersion?: number;
  labelDefinition?: string;
  featureNames: string[];
  horizons: Record<string, MlHorizon | null>;
  metrics: Record<string, unknown>;
}

/** v1 model (legacy): single 6h model at top level. */
export interface MlModelV1 {
  version?: 1;
  active: boolean;
  inactiveReason?: string;
  trainedAt: string | null;
  featureNames: string[];
  baseScore: number;
  trees: MlModelNode[][];
  metrics: Record<string, unknown>;
  verificationSamples?: Array<[FeatureVector, number]>;
  verificationTolerance?: number;
}

/** Ordered feature vector matching a horizon's featureNames. */
export type FeatureVector = number[];
/** Name → value feature map (order-agnostic; scorer builds the vector). */
export type FeatureMap = Record<string, number>;

export interface PreTradeFeatures {
  maxDeviationPct: number;
  spreadPct: number;
  participantCount: number;
  staleDataRisk: boolean;
  /** Mean |deviation_pct| across providers — robust overall disagreement. */
  meanDeviationPct: number;
  /** Fraction of providers that are stale (data_age_seconds >= 60). */
  staleRatio: number;
  /** 1h change in max deviation (live now minus most-recent hourly snapshot). */
  deviationVelocity1h: number;
  // --- v2 enriched features (0 when history unavailable, matches training's
  // fillna(0) for early rows) ---
  /** Rolling std of 1h consensus returns over 6h, as %. Volatility regime. */
  rollingVolatility6h: number;
  /** max_dev(T) - max_dev(T-3h). Longer-term deviation trend slope. */
  deviationVelocity3h: number;
  /** participant_count(T) - participant_count(T-1). Drops = provider outage. */
  participantCountDelta1h: number;
  /** (current max_dev - mean24) / std24. How anomalous is NOW vs baseline. */
  maxDeviationZscore24h: number;
  // --- v3 governance/trust features (from the shared feed-health spine.
  // OPTIONAL so pre-trade safety, which has no 30-min context, keeps passing
  // exactly its 11 features unchanged — featuresFromPreTrade applies neutral
  // defaults below, matching training's neutral fill. A richer model scores
  // pre-trade on the neutral prior rather than crashing on missing keys.) ---
  /** Cross-provider agreement (0-1, low is bad) from the 30-min spine. */
  agreement?: number;
  /** Provider count flagged as outlier in the 30-min spine. */
  outlierCount?: number;
  /** Provider count deemed stale (data_age >= 60s) in the 30-min spine. */
  staleCount?: number;
  /** Average provider reputation (0-1 normalized) in the 30-min spine. */
  avgReputation?: number;
  /** Worst provider reputation (0-1 normalized) in the 30-min spine. */
  minReputation?: number;
  /** |consensus - CEX market reference| / ref * 100 (external truth layer).
   * Optional like the v3 features: pre-trade neutral-fills 0 (no divergence
   * signal) when the reference layer is absent — matching training's neutral
   * fill, so a retrained 17-feature model scores pre-trade consistently. */
  oracleVsMarketDeviationPct?: number;
  /** 1 when a fresh independent market reference exists, else 0. */
  marketReferenceAvailable?: number;
  /** Number of successful independent exchanges in the reference rollup. */
  marketExchangeCount?: number;
  /** Dispersion among the independent exchanges, in percent. */
  marketCrossExchangeSpreadPct?: number;
  /** Median public top-of-book bid/ask spread, in percent. */
  marketBidAskSpreadPct?: number;
  /** log(1 + median 24h base volume), keeping the tree input bounded. */
  marketLogVolume?: number;
}

export const ML_FEATURE_SCHEMA_VERSION = 5;
export const ML_LABEL_SPEC_VERSION = 2;
export type MlRiskLevel = 'low' | 'medium' | 'high';

/** Map a feature map onto a horizon's featureNames order. Missing names are
 * filled from the horizon's (or model-level) neutralFill map when present —
 * e.g. agreement's neutral is 1.0, NOT 0 — and fall back to 0 otherwise.
 * Exported for the contract tests (trainer ↔ scorer fill semantics). */
export function buildFeatureVector(
  features: FeatureMap,
  featureNames: string[],
  neutralFill?: Record<string, number>
): FeatureVector {
  return featureNames.map((name) => {
    const v = features[name];
    if (Number.isFinite(v)) return v as number;
    const neutral = neutralFill?.[name];
    return typeof neutral === 'number' && Number.isFinite(neutral) ? neutral : 0;
  });
}

/** 'stable' or 'volatile' — MUST mirror STABLE_ASSETS in ml/train.py. */
export function assetClassFor(asset: string): 'stable' | 'volatile' {
  const STABLE_ASSETS = new Set(['USDC', 'USDT', 'DAI', 'USDS', 'FDUSD', 'TUSD', 'PYUSD', 'USD1']);
  return STABLE_ASSETS.has(asset.toUpperCase()) ? 'stable' : 'volatile';
}

/**
 * Map a raw probability through the horizon's reliability table for the given
 * asset class. Falls back: class table -> default table -> raw (clamped).
 * Piecewise-constant by design — the calibrated value is the realized positive
 * rate observed in that probability bin on the out-of-time test split.
 */
export function applyCalibration(
  raw: number,
  calibration: MlCalibration | undefined,
  assetClass: 'stable' | 'volatile'
): number {
  const p = Math.min(Math.max(raw, 0), 1);
  const table = calibration?.[assetClass] ?? calibration?.default ?? null;
  if (!table || !Array.isArray(table.calibrated) || table.calibrated.length === 0) return p;
  const bins = table.calibrated.length;
  const idx = Math.min(Math.floor(p * bins), bins - 1);
  const calibrated = table.calibrated[idx];
  return typeof calibrated === 'number' && Number.isFinite(calibrated)
    ? Math.min(Math.max(calibrated, 0), 1)
    : p;
}

let cachedModel: {
  horizons: Record<string, { model: MlHorizon; verified: boolean }>;
  trainedAt: string | null;
  metrics: Record<string, unknown>;
} | null = null;
// The model JSON is baked in at build time, so an "unavailable" outcome
// (inactive model / all horizons failed verification) is deterministic.
// Cache it — otherwise every scorePreTrade call re-runs the (expensive)
// tree-walking verification before concluding there is nothing to score.
let modelUnavailable = false;

function sigmoid(x: number): number {
  if (x >= 0) {
    const z = Math.exp(-x);
    return 1 / (1 + z);
  }
  const z = Math.exp(x);
  return z / (1 + z);
}

/** Walk one tree to its leaf and return the leaf weight. */
function scoreTree(nodes: MlModelNode[], features: FeatureVector): number {
  const byId = new Map<number, MlModelNode>();
  for (const n of nodes) byId.set(n.nodeid, n);

  let node = byId.get(0);
  while (node && node.leaf === undefined) {
    const idx = node.split!;
    // Emulate XGBoost's float32 comparison (see float32 fidelity note above).
    const value = Math.fround(features[idx] ?? 0);
    const threshold = Math.fround(node.threshold!);
    const next = value < threshold ? node.yes! : node.no!;
    node = byId.get(next);
  }
  return node?.leaf ?? 0;
}

function scoreRaw(features: FeatureVector, trees: MlModelNode[][]): number {
  let sum = 0;
  for (const tree of trees) sum += scoreTree(tree, features);
  return sum;
}

/**
 * Convert a pre-trade result's metrics into the feature MAP (order-agnostic).
 *
 * Keys mirror FEATURE_NAMES in ml/train.py. The scorer maps by name per-horizon,
 * so adding features in train.py doesn't break a deployed model with fewer.
 */
export function featuresFromPreTrade(f: PreTradeFeatures): FeatureMap {
  return {
    max_deviation_pct: f.maxDeviationPct,
    cross_provider_spread_pct: f.spreadPct,
    participant_count: f.participantCount,
    stale: f.staleDataRisk ? 1 : 0,
    mean_deviation_pct: f.meanDeviationPct,
    stale_ratio: f.staleRatio,
    deviation_velocity_1h: f.deviationVelocity1h,
    rolling_volatility_6h: f.rollingVolatility6h,
    deviation_velocity_3h: f.deviationVelocity3h,
    participant_count_delta_1h: f.participantCountDelta1h,
    max_deviation_zscore_24h: f.maxDeviationZscore24h,
    // --- v3 governance features. Neutral defaults mirror train.py's neutral
    // fill for rows without a 30-min spine, so a retrained richer model sees
    // the same "no 30-min context" prior whether scoring pre-trade or
    // shared feed-health history. Conventions: agreement=1 (perfect agreement ⇒ no signal),
    // outlier/stale=0 (none flagged), reputation=0.5 (unknown/neutral). ---
    agreement: f.agreement ?? 1,
    outlier_count: f.outlierCount ?? 0,
    stale_count: f.staleCount ?? 0,
    avg_reputation: f.avgReputation ?? 0.5,
    min_reputation: f.minReputation ?? 0.5,
    // --- v4 external-truth feature. Neutral 0 = no divergence signal when the
    // market-reference layer has no row (matches training's neutral fill). ---
    oracle_vs_market_deviation_pct: f.oracleVsMarketDeviationPct ?? 0,
    market_reference_available: f.marketReferenceAvailable ?? 0,
    market_exchange_count: f.marketExchangeCount ?? 0,
    market_cross_exchange_spread_pct: f.marketCrossExchangeSpreadPct ?? 0,
    market_bid_ask_spread_pct: f.marketBidAskSpreadPct ?? 0,
    market_log_volume: f.marketLogVolume ?? 0,
  };
}

export function classifyMlRisk(
  score: number,
  mediumThreshold: number,
  highThreshold: number
): MlRiskLevel {
  return score >= highThreshold ? 'high' : score >= mediumThreshold ? 'medium' : 'low';
}

/** A combined alert is as severe as the worst horizon against its own cutoffs. */
export function classifyMultiHorizonRisk(
  horizons: Array<{ score: number; mediumThreshold: number; highThreshold: number }>
): MlRiskLevel {
  let level: MlRiskLevel = 'low';
  for (const horizon of horizons) {
    const current = classifyMlRisk(horizon.score, horizon.mediumThreshold, horizon.highThreshold);
    if (current === 'high') return 'high';
    if (current === 'medium') level = 'medium';
  }
  return level;
}

/**
 * Verify the TS scorer against a horizon's embedded samples. Returns false (and
 * logs) if the math doesn't match XGBoost within tolerance.
 */
function verifyHorizon(horizon: MlHorizon): boolean {
  if (!horizon.verificationSamples || horizon.verificationSamples.length === 0) return true;
  const tol = horizon.verificationTolerance ?? 0.01;
  for (const [features, expected] of horizon.verificationSamples) {
    const raw = scoreRaw(features, horizon.trees);
    const proba = sigmoid(raw + Math.log(horizon.baseScore / (1 - horizon.baseScore)));
    if (Math.abs(proba - expected) > tol) {
      logger.warn('ML horizon self-verification failed; disabling this horizon', {
        evalWindowHours: horizon.evalWindowHours,
        expected,
        got: roundTo(proba, 4),
        tolerance: tol,
      });
      return false;
    }
  }
  return true;
}

/**
 * Load + verify the model. Returns a map of horizon-name → {model, verified}.
 * Handles both v2 (horizons) and v1 (single model read as "6h") transparently.
 */
function getModel(): {
  horizons: Record<string, { model: MlHorizon; verified: boolean }>;
  trainedAt: string | null;
  metrics: Record<string, unknown>;
} | null {
  if (cachedModel) return cachedModel;
  if (modelUnavailable) return null;

  const raw = modelJson as unknown as MlModelV2 | MlModelV1;
  const horizons: Record<string, { model: MlHorizon; verified: boolean }> = {};

  if (raw.version === 2) {
    const m = raw;
    if (!m.active) {
      modelUnavailable = true;
      return null;
    }
    for (const [name, h] of Object.entries(m.horizons ?? {})) {
      if (!h || !h.trees || h.trees.length === 0) continue;
      horizons[name] = { model: h, verified: verifyHorizon(h) };
    }
  } else {
    // v1 legacy: single model at top level, treated as the 6h horizon.
    const m = raw;
    if (!m.active || !m.trees || m.trees.length === 0) {
      modelUnavailable = true;
      return null;
    }
    const h: MlHorizon = {
      evalWindowHours: 6,
      featureNames: m.featureNames,
      baseScore: m.baseScore ?? 0.5,
      trees: m.trees,
      metrics: m.metrics ?? {},
      verificationSamples: m.verificationSamples,
      verificationTolerance: m.verificationTolerance,
    };
    horizons['6h'] = { model: h, verified: verifyHorizon(h) };
  }

  const verifiedAny = Object.values(horizons).some((h) => h.verified);
  if (!verifiedAny) {
    logger.warn('ML model unavailable: no horizon passed self-verification');
    modelUnavailable = true;
    return null;
  }

  cachedModel = {
    horizons,
    trainedAt: raw.trainedAt ?? null,
    metrics: raw.metrics ?? {},
  };
  return cachedModel;
}

/** Per-horizon calibrated scores plus their combined advisory risk score. */
export interface MultiHorizonScore {
  /**
   * Maximum of the available per-horizon scores after calibration where
   * available. This composite advisory score drives manipulationRiskScore and
   * is not a probability for one specific horizon.
   */
  combined: number;
  score1h: number | null;
  score6h: number | null;
  /** Worst severity after applying each horizon's own operating points. */
  riskLevel?: MlRiskLevel;
  /** Operating points for the horizon that produced the maximum score. */
  mediumThreshold?: number;
  highThreshold?: number;
}

/**
 * Score pre-trade features across all horizons. Returns per-horizon scores plus
 * a combined (max) advisory score, or null if no verified model is available
 * (rules-only fallback). The combined score is not a probability for one
 * specific horizon and feeds manipulationRiskScore.
 *
 * `opts.assetClass` (a raw symbol like "USDC" is accepted) routes the raw
 * probability through the horizon's reliability calibration table for that
 * class when the model exports one. Each horizon retains its own probability
 * score; taking their maximum creates a composite risk score. Without a
 * class/default table the raw score is returned unchanged (backward compatible
 * with models that predate calibration).
 */
export function scorePreTradeMultiHorizon(
  features: PreTradeFeatures,
  opts?: { assetClass?: string }
): MultiHorizonScore | null {
  const cached = getModel();
  if (!cached) return null;
  const map = featuresFromPreTrade(features);
  const assetClass = opts?.assetClass ? assetClassFor(opts.assetClass) : null;

  let combined = 0;
  let score1h: number | null = null;
  let score6h: number | null = null;
  let anyScored = false;
  let mediumThreshold = 0.3;
  let highThreshold = 0.6;
  const horizonRisks: Array<{ score: number; mediumThreshold: number; highThreshold: number }> = [];

  for (const [name, { model, verified }] of Object.entries(cached.horizons)) {
    if (!verified) continue;
    const vec = buildFeatureVector(map, model.featureNames, model.neutralFill);
    const bias = Math.log(model.baseScore / (1 - model.baseScore));
    const raw = sigmoid(scoreRaw(vec, model.trees) + bias);
    const proba = roundTo(
      assetClass ? applyCalibration(raw, model.calibration, assetClass) : raw,
      4
    );
    const thresholds = model.riskThresholds ?? { medium: 0.3, high: 0.6 };
    horizonRisks.push({
      score: proba,
      mediumThreshold: thresholds.medium,
      highThreshold: thresholds.high,
    });
    if (!anyScored || proba > combined) {
      combined = proba;
      mediumThreshold = thresholds.medium;
      highThreshold = thresholds.high;
    }
    anyScored = true;
    if (name === '1h') score1h = proba;
    if (name === '6h') score6h = proba;
  }

  if (!anyScored) return null;
  return {
    combined: roundTo(combined, 4),
    score1h,
    score6h,
    riskLevel: classifyMultiHorizonRisk(horizonRisks),
    mediumThreshold,
    highThreshold,
  };
}

/**
 * Backward-compatible single-score API. Returns the combined (max) horizon
 * score, or null if no verified model is available. Existing callers that don't
 * need the per-horizon breakdown keep working unchanged.
 */
export function scorePreTrade(features: PreTradeFeatures): number | null {
  const result = scorePreTradeMultiHorizon(features);
  return result?.combined ?? null;
}

/** Human-readable model status for diagnostics / the /ai page. */
export function getModelStatus(): {
  active: boolean;
  trainedAt: string | null;
  metrics: Record<string, unknown>;
  horizons: string[];
  featureSchemaVersion?: number | null;
  labelSpecVersion?: number | null;
  mediumThreshold?: number | null;
  highThreshold?: number | null;
  /** Per-horizon verification + out-of-time test metrics (Ops/health surfaces). */
  horizonDetails: Array<{
    name: string;
    verified: boolean;
    evalWindowHours: number;
    auc: number | null;
    precision: number | null;
    recall: number | null;
    mediumThreshold?: number | null;
    highThreshold?: number | null;
  }>;
} {
  const raw = modelJson as unknown as MlModelV2 | MlModelV1;
  const cached = getModel();
  const activeHorizons = cached
    ? Object.keys(cached.horizons).filter((k) => cached.horizons[k].verified)
    : [];
  const horizonDetails = cached
    ? Object.entries(cached.horizons).map(([name, { model, verified }]) => ({
        name,
        verified,
        evalWindowHours: model.evalWindowHours,
        auc: typeof model.metrics.auc === 'number' ? model.metrics.auc : null,
        precision:
          typeof model.metrics['precision_at_high_threshold'] === 'number'
            ? (model.metrics['precision_at_high_threshold'] as number)
            : typeof model.metrics['precision_at_0.5'] === 'number'
              ? (model.metrics['precision_at_0.5'] as number)
              : null,
        recall:
          typeof model.metrics['recall_at_high_threshold'] === 'number'
            ? (model.metrics['recall_at_high_threshold'] as number)
            : typeof model.metrics['recall_at_0.5'] === 'number'
              ? (model.metrics['recall_at_0.5'] as number)
              : null,
        mediumThreshold: model.riskThresholds?.medium ?? null,
        highThreshold: model.riskThresholds?.high ?? null,
      }))
    : [];
  const operating = horizonDetails.filter(
    (h) => h.verified && h.mediumThreshold != null && h.highThreshold != null
  );
  return {
    active: activeHorizons.length > 0,
    trainedAt: raw.trainedAt ?? null,
    metrics: raw.metrics ?? {},
    horizons: activeHorizons,
    featureSchemaVersion: raw.version === 2 ? (raw.featureSchemaVersion ?? null) : null,
    labelSpecVersion: raw.version === 2 ? (raw.labelSpecVersion ?? null) : null,
    mediumThreshold:
      operating.length > 0 ? Math.min(...operating.map((h) => h.mediumThreshold as number)) : null,
    highThreshold:
      operating.length > 0 ? Math.min(...operating.map((h) => h.highThreshold as number)) : null,
    horizonDetails,
  };
}
