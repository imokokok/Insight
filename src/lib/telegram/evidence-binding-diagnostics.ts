import { decodeAbiParameters, type Hex } from 'viem';

import { krakenOhlcCandleByTime } from './kraken-benchmark.ts';
import { reviewedAaveBenchmarkFamily } from './reviewed-evidence-profiles.ts';

export interface EvidenceBindingDescriptorDiagnostic {
  provider: string;
  kind: string;
  verificationStatus: string;
  rawPayloadNull: boolean;
  rawPayloadBytes: number | null;
  observedAt: string | null;
  retrievedAt: string;
  observationAgeSeconds: number | null;
  candleCloseAt: string | null;
  candleAgeSeconds: number | null;
  benchmarkPriceUsd: number | null;
  aaveOraclePriceUsd: number | null;
  priceDeviationPct: number | null;
  maxDeviationPct: number | null;
}

export interface EvidenceBindingBenchmarkDiagnostic extends EvidenceBindingDescriptorDiagnostic {
  status: 'VERIFIED' | 'CONFLICT' | 'UNAVAILABLE' | 'UNVERIFIED';
}

export interface EvidenceBindingDiagnostics {
  descriptorCount: number;
  usedCount: number;
  marketParameterSource: string | null;
  sourceDiagnostics: string[];
  unmatched: EvidenceBindingDescriptorDiagnostic[];
  benchmarkRows: EvidenceBindingBenchmarkDiagnostic[];
}

type BindingEvidenceDescriptor = {
  kind: string;
  provider: string;
  retrievedAt: string;
  observedAt: string | null;
  rawPayload: string | null;
  verification: {
    status: string;
    reference: string | null;
  };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function roundDiagnosticMetric(value: number | null, digits: number): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  return Number(value.toFixed(digits));
}

function secondsBetween(laterIso: string | null, earlierIso: string | null): number | null {
  if (!laterIso || !earlierIso) return null;
  const later = Date.parse(laterIso);
  const earlier = Date.parse(earlierIso);
  if (!Number.isFinite(later) || !Number.isFinite(earlier)) return null;
  return (later - earlier) / 1_000;
}

function referenceMetric(reference: unknown, label: string): number | null {
  if (typeof reference !== 'string') return null;
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${escaped}=([0-9]+(?:\\.[0-9]+)?)%`).exec(reference);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

function readAaveOraclePrices(descriptors: readonly BindingEvidenceDescriptor[]): {
  collateral: number | null;
  loan: number | null;
} {
  const empty = { collateral: null, loan: null };
  const oracle = descriptors.find(
    (item) =>
      item.kind === 'oracle_assessment' &&
      (item.provider.startsWith('aave-v3-base-oracle:') ||
        item.provider.startsWith('aave-v3-ethereum-oracle:')) &&
      typeof item.rawPayload === 'string'
  );
  if (!oracle || oracle.rawPayload === null) return empty;
  try {
    const payload = JSON.parse(oracle.rawPayload) as {
      priceCall?: { result?: unknown };
      baseCurrencyUnitCall?: { result?: unknown };
    };
    const priceResult = payload.priceCall?.result;
    const unitResult = payload.baseCurrencyUnitCall?.result;
    if (typeof priceResult !== 'string' || typeof unitResult !== 'string') return empty;
    const [prices] = decodeAbiParameters([{ type: 'uint256[]' }] as const, priceResult as Hex);
    const [unit] = decodeAbiParameters([{ type: 'uint256' }] as const, unitResult as Hex);
    if (!Array.isArray(prices) || typeof unit !== 'bigint' || unit <= 0n) return empty;
    const toUsd = (price: unknown): number | null => {
      if (typeof price !== 'bigint' || price <= 0n) return null;
      const value = Number(price / unit) + Number(price % unit) / Number(unit);
      return Number.isFinite(value) && value > 0 ? value : null;
    };
    return { collateral: toUsd(prices[0]), loan: toUsd(prices[1]) };
  } catch {
    return empty;
  }
}

function readKrakenClose(
  item: BindingEvidenceDescriptor,
  observedAt: string | null
): { priceUsd: number | null; closeAt: string | null } {
  const empty = { priceUsd: null, closeAt: null };
  const match = /^kraken-ohlc-1m:(ETH-USD|USDC-USD)$/.exec(item.provider);
  if (!match || typeof item.rawPayload !== 'string' || observedAt === null) return empty;
  const observedMs = Date.parse(observedAt);
  if (!Number.isFinite(observedMs)) return empty;
  try {
    const candle = krakenOhlcCandleByTime(
      JSON.parse(item.rawPayload),
      match[1] as 'ETH-USD' | 'USDC-USD',
      Math.floor(observedMs / 1_000) - 60
    );
    if (!candle) return empty;
    const priceUsd = Number(candle[4]);
    return {
      priceUsd: Number.isFinite(priceUsd) && priceUsd > 0 ? priceUsd : null,
      closeAt: observedAt,
    };
  } catch {
    return empty;
  }
}

function benchmarkDescriptorStatus(
  item: BindingEvidenceDescriptor
): EvidenceBindingBenchmarkDiagnostic['status'] {
  if (item.rawPayload === null) return 'UNAVAILABLE';
  if (item.verification.status === 'failed') return 'CONFLICT';
  if (item.verification.status === 'passed') return 'VERIFIED';
  return 'UNVERIFIED';
}

function evidenceDescriptorDiagnostic(
  item: BindingEvidenceDescriptor,
  aavePrices: { collateral: number | null; loan: number | null }
): EvidenceBindingDescriptorDiagnostic {
  const verificationStatus = item.verification.status;
  const rawPayloadBytes =
    typeof item.rawPayload === 'string'
      ? new TextEncoder().encode(item.rawPayload).byteLength
      : null;
  const observationAgeSeconds = secondsBetween(item.retrievedAt, item.observedAt);
  const isBenchmark =
    item.kind === 'oracle_assessment' && reviewedAaveBenchmarkFamily(item.provider) !== null;
  const kraken = isBenchmark
    ? readKrakenClose(item, item.observedAt)
    : { priceUsd: null, closeAt: null };
  const product = /^kraken-ohlc-1m:(ETH-USD|USDC-USD)$/.exec(item.provider)?.[1];
  const aaveOraclePriceUsd =
    product === 'ETH-USD' ? aavePrices.collateral : product === 'USDC-USD' ? aavePrices.loan : null;
  const computedDeviation =
    kraken.priceUsd !== null && aaveOraclePriceUsd !== null && kraken.priceUsd > 0
      ? (Math.abs(aaveOraclePriceUsd - kraken.priceUsd) / kraken.priceUsd) * 100
      : null;
  const parsedDeviation = referenceMetric(item.verification.reference, 'price-deviation');
  return {
    provider: item.provider,
    kind: item.kind,
    verificationStatus,
    rawPayloadNull: item.rawPayload === null,
    rawPayloadBytes,
    observedAt: item.observedAt,
    retrievedAt: item.retrievedAt,
    observationAgeSeconds: roundDiagnosticMetric(observationAgeSeconds, 3),
    candleCloseAt: kraken.closeAt,
    candleAgeSeconds: isBenchmark ? roundDiagnosticMetric(observationAgeSeconds, 3) : null,
    benchmarkPriceUsd: roundDiagnosticMetric(kraken.priceUsd, 6),
    aaveOraclePriceUsd: roundDiagnosticMetric(aaveOraclePriceUsd, 6),
    priceDeviationPct: roundDiagnosticMetric(parsedDeviation ?? computedDeviation, 4),
    maxDeviationPct: roundDiagnosticMetric(
      referenceMetric(item.verification.reference, 'max-deviation'),
      4
    ),
  };
}

export function buildEvidenceBindingDiagnostics(
  descriptors: readonly BindingEvidenceDescriptor[],
  used: ReadonlySet<string>,
  assessment: unknown
): EvidenceBindingDiagnostics {
  const aavePrices = readAaveOraclePrices(descriptors);
  const assessmentRecord = isRecord(assessment) ? assessment : {};
  const market = isRecord(assessmentRecord.market) ? assessmentRecord.market : {};
  const sourceDiagnostics = Array.isArray(assessmentRecord.sourceDiagnostics)
    ? [
        ...new Set(
          assessmentRecord.sourceDiagnostics.filter(
            (code): code is string => typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code)
          )
        ),
      ].slice(0, 8)
    : [];
  const unmatched = descriptors.filter((item) => !used.has(`${item.kind}\u0000${item.provider}`));
  return {
    descriptorCount: descriptors.length,
    usedCount: used.size,
    marketParameterSource:
      typeof market.parameterSource === 'string' ? market.parameterSource : null,
    sourceDiagnostics,
    unmatched: unmatched.map((item) => evidenceDescriptorDiagnostic(item, aavePrices)),
    benchmarkRows: descriptors
      .filter(
        (item) =>
          item.kind === 'oracle_assessment' && reviewedAaveBenchmarkFamily(item.provider) !== null
      )
      .map((item) => ({
        ...evidenceDescriptorDiagnostic(item, aavePrices),
        status: benchmarkDescriptorStatus(item),
      })),
  };
}

export function evidenceBindingError(
  message: string,
  evidenceBinding: EvidenceBindingDiagnostics
): Error & { evidenceBinding: EvidenceBindingDiagnostics } {
  return Object.assign(new Error(message), { evidenceBinding });
}
