/**
 * Jupiter route split-weight parsing.
 *
 * `instructionVersion=V2` quotes report route split weights as integer basis
 * points with `percent: null` (for example `{ percent: null, bps: 8754 }`),
 * while legacy quotes report an integer `percent` and omit `bps`. Downstream
 * guard checks need exact integer weights so split routes sum to exactly
 * 10,000 bps without floating-point drift.
 */

const MAX_ROUTE_BPS = 10_000;

export interface JupiterRouteStepWeight {
  /** Exact split weight in basis points (1..10,000). */
  bps: number;
  /** Display percent derived from `bps`; fractional for non-whole splits. */
  percent: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Returns the exact weight for one Jupiter route step, or `null` when the
 * weight is missing, malformed, or inconsistent between `percent` and `bps`.
 * Callers must fail closed on `null`.
 */
export function parseJupiterRouteStepWeight(value: unknown): JupiterRouteStepWeight | null {
  if (!isPlainRecord(value)) return null;
  const rawPercent = value.percent;
  const rawBps = value.bps;
  const hasPercent = rawPercent !== undefined && rawPercent !== null;
  const hasBps = rawBps !== undefined && rawBps !== null;
  if (!hasPercent && !hasBps) return null;

  let bps: number | null = null;
  if (hasBps) {
    if (
      typeof rawBps !== 'number' ||
      !Number.isSafeInteger(rawBps) ||
      rawBps < 1 ||
      rawBps > MAX_ROUTE_BPS
    ) {
      return null;
    }
    bps = rawBps;
  }

  if (hasPercent) {
    if (
      typeof rawPercent !== 'number' ||
      !Number.isFinite(rawPercent) ||
      rawPercent <= 0 ||
      rawPercent > 100
    ) {
      return null;
    }
    // Legacy quotes only carried whole percents. Keep that contract exact so a
    // malformed fractional percent can never round into a passing total.
    if (!Number.isInteger(rawPercent)) return null;
    const percentBps = rawPercent * 100;
    if (bps !== null && percentBps !== bps) return null;
    bps = percentBps;
  }

  if (bps === null) return null;
  return { bps, percent: bps / 100 };
}
