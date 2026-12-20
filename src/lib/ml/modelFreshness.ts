/** Shared freshness policy for the trained ML model used in advisory scores. */
export const ML_MODEL_REVIEW_AGE_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1_000;

export type MlModelFreshness = 'current' | 'stale' | 'unknown';

export interface MlModelFreshnessStatus {
  ageDays: number | null;
  freshness: MlModelFreshness;
  reviewAfterDays: number;
}

/**
 * Classify model age using the existing daily-report review window. A score
 * remains available when the model is stale; callers surface the status so
 * consumers can judge its freshness explicitly.
 */
export function assessMlModelFreshness(
  trainedAt: string | null,
  nowMs = Date.now()
): MlModelFreshnessStatus {
  const trainedAtMs = trainedAt ? Date.parse(trainedAt) : Number.NaN;
  const ageDays =
    Number.isFinite(trainedAtMs) && Number.isFinite(nowMs) && trainedAtMs <= nowMs
      ? Math.floor((nowMs - trainedAtMs) / DAY_MS)
      : null;

  return {
    ageDays,
    freshness:
      ageDays === null ? 'unknown' : ageDays > ML_MODEL_REVIEW_AGE_DAYS ? 'stale' : 'current',
    reviewAfterDays: ML_MODEL_REVIEW_AGE_DAYS,
  };
}
