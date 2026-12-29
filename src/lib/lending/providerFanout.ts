import type { PreTradeSafetyResult } from '../safety/preTrade/assess';

/**
 * Provider fan-out of one price leg.
 *
 * The evaluation plan asks for the actual usage per market: how many price
 * providers were consulted, how many answered, how many were unsupported and
 * how many failed. The numbers are observed from the price providers
 * themselves, never assumed from the requested configuration.
 */
export interface ProviderFanout {
  /** Providers consulted for this leg. */
  consulted: number;
  /** Providers that returned a usable price. */
  succeeded: number;
  /** Providers that do not cover this asset or chain. */
  unsupported: number;
  /** Providers that were called and failed. */
  failed: number;
  /** Providers that count toward the oracle quorum. */
  quorum: number;
  /** Bounded list of the consulted provider names. */
  sources: string[];
  /** Bounded list of distinct failure reasons. */
  failures: string[];
}

const MAX_SOURCES = 8;
const MAX_FAILURES = 4;
const MAX_FAILURE_LENGTH = 120;

function sanitize(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, MAX_FAILURE_LENGTH);
}

/** Summarize the price providers that were actually consulted for one leg. */
export function summarizeProviderFanout(result: PreTradeSafetyResult): ProviderFanout {
  const entries = Object.values(result.providerPrices ?? {});
  const sources: string[] = [];
  const failures: string[] = [];
  let succeeded = 0;
  let unsupported = 0;
  let failed = 0;
  let quorum = 0;
  for (const entry of entries) {
    const source =
      typeof entry.source === 'string' && entry.source.length > 0 ? entry.source : 'unknown';
    if (sources.length < MAX_SOURCES && !sources.includes(source)) sources.push(source);
    if (entry.countsTowardOracleQuorum) quorum += 1;
    if (entry.status === 'success') {
      succeeded += 1;
      continue;
    }
    if (entry.status === 'unsupported') {
      unsupported += 1;
      continue;
    }
    failed += 1;
    const reason = sanitize(
      typeof entry.errorMessage === 'string' && entry.errorMessage.length > 0
        ? entry.errorMessage
        : entry.status
    );
    if (reason && failures.length < MAX_FAILURES && !failures.includes(reason))
      failures.push(reason);
  }
  // A fan-out that never started has no provider rows, so the reason it never
  // started is the only failure signal the evaluation has.
  const coverageErrors = Array.isArray(result.providerCoverageErrors)
    ? result.providerCoverageErrors
    : [];
  for (const raw of coverageErrors) {
    if (typeof raw !== 'string') continue;
    const reason = sanitize(raw);
    if (reason && failures.length < MAX_FAILURES && !failures.includes(reason))
      failures.push(reason);
  }
  return {
    consulted: entries.length,
    succeeded,
    unsupported,
    failed,
    quorum,
    sources,
    failures,
  };
}
