import { UnsupportedSymbolError } from '@/lib/errors';

import type { ProviderPriceDetail } from './contracts';

/**
 * Provider coverage of a consensus read that aborted.
 *
 * A zero-coverage consensus read used to collapse into an empty provider map,
 * so "no provider was consulted" and "no provider could be consulted" were
 * indistinguishable in the runtime metrics. The abort carries the fan-out
 * detail; this module turns it back into the observed usage.
 *
 * Observability only: nothing here changes a verdict, a signature, or the
 * signed field set.
 */

/** Per-provider outcome carried on an aborted consensus read. */
export interface ProviderCoverageStatus {
  provider: string;
  status: 'unsupported' | 'error';
  errorMessage?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Read the per-provider outcomes carried on an aborted consensus read. */
export function providerStatusesFromAbort(error: unknown): ProviderCoverageStatus[] {
  if (!(error instanceof UnsupportedSymbolError)) return [];
  const details = error.details as { providerStatuses?: unknown } | undefined;
  const statuses = Array.isArray(details?.providerStatuses) ? details.providerStatuses : [];
  return statuses
    .filter(isRecord)
    .map((row) => ({
      provider: typeof row.provider === 'string' ? row.provider : '',
      status: row.status === 'error' ? ('error' as const) : ('unsupported' as const),
      ...(typeof row.errorMessage === 'string' && row.errorMessage.length > 0
        ? { errorMessage: row.errorMessage }
        : {}),
    }))
    .filter((row) => row.provider.length > 0);
}

/**
 * Why the fan-out never started, when the abort carries no per-provider detail.
 * Without it, "no provider was consulted" and "no provider could be consulted"
 * would look identical in the runtime metrics.
 */
export function providerCoverageErrorsFromAbort(error: unknown): string[] {
  if (!(error instanceof UnsupportedSymbolError)) return [];
  const details = error.details as { coverageReason?: unknown } | undefined;
  const reason = details?.coverageReason;
  if (typeof reason !== 'string') return [];
  const trimmed = reason.trim();
  return trimmed.length > 0 ? [trimmed] : [];
}

/**
 * Rebuild the provider detail map for a consensus read that aborted.
 *
 * The entries mirror what a normal read would have produced for these
 * providers: the same shape, with the failure recorded instead of a price.
 */
export function providerPricesFromAbort(error: unknown): Record<string, ProviderPriceDetail> {
  const out: Record<string, ProviderPriceDetail> = {};
  for (const entry of providerStatusesFromAbort(error)) {
    out[entry.provider] = {
      price: 0,
      deviationPct: null,
      isOutlier: false,
      dataAgeSeconds: null,
      isStale: false,
      confidence: null,
      reputationScore: null,
      status: entry.status,
      // An unsupported or failed provider never contributes to the quorum.
      countsTowardOracleQuorum: false,
      source: entry.provider,
      errorMessage:
        entry.errorMessage ??
        (entry.status === 'unsupported'
          ? 'Asset is unsupported by this provider.'
          : 'Provider fetch failed.'),
    };
  }
  return out;
}

/** Observed provider coverage of an aborted consensus read. */
export interface AbortedCoverage {
  /** Per-provider rows for the providers that were consulted. */
  providerPrices: Record<string, ProviderPriceDetail>;
  /** Why the fan-out never started, when it never started. */
  coverageErrors: string[];
}

/** Collect the whole observed coverage of an aborted consensus read. */
export function coverageFromAbort(error: unknown): AbortedCoverage {
  return {
    providerPrices: providerPricesFromAbort(error),
    coverageErrors: providerCoverageErrorsFromAbort(error),
  };
}
