import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

import type { FeedPriceObservation } from '@/lib/d1/feedCadence';
import {
  BAND_MAX_FUTURE_SKEW_SECONDS,
  BAND_PRICE_DECIMALS,
  BAND_V3_API_BASE_URL,
  bandSymbols,
  getBandSignalId,
} from '@/lib/oracles/constants/bandConstants';
import { REVIEWED_CHAINLINK_BASE_SYMBOLS } from '@/lib/oracles/constants/reviewedFeedCatalog';
import { mapWithConcurrency } from '@/lib/utils/concurrency';

import { EvidenceBundle, fetchBoundedJson, priceE8FromInteger } from './forwardOnlyEvidenceBundle';

import type {
  ForwardOnlyExcludedCandidate,
  ForwardOnlyFeedRow,
  ForwardOnlyFeedSourceResult,
} from './forwardOnlyFeedSourceContract';

const NETWORK_ID = 'bandchain:laozi-1';
const SOURCE_IDENTITY = 'band.v3-rest/laozi1/reviewed-reserve-plan-signals';
const MAX_AGE_SECONDS = 300;
const FEED_CONCURRENCY = 4;
const SIGNAL_BATCH_SIZE = 25;

interface ReviewedBandSignal {
  symbol: string;
  signalId: string;
}

function resolveReviewedSignals(): readonly ReviewedBandSignal[] {
  const bandSet = new Set<string>(bandSymbols);
  const signals: ReviewedBandSignal[] = [];
  for (const symbol of REVIEWED_CHAINLINK_BASE_SYMBOLS) {
    if (!bandSet.has(symbol)) continue;
    const signalId = getBandSignalId(symbol);
    if (signalId) signals.push({ symbol, signalId });
  }
  return signals.sort((left, right) => left.symbol.localeCompare(right.symbol));
}

interface BandReading {
  symbol: string;
  signalId: string;
  priceE8: string;
  timestamp: number;
  maxAgeSeconds: number;
}

interface BandPricePayload {
  status?: unknown;
  signal_id?: unknown;
  price?: unknown;
  timestamp?: unknown;
}

function parseSignalReading(
  reading: BandPricePayload | undefined,
  signal: ReviewedBandSignal,
  nowSeconds: number
): BandReading | null {
  if (
    !reading ||
    reading.status !== 'PRICE_STATUS_AVAILABLE' ||
    reading.signal_id !== signal.signalId ||
    typeof reading.price !== 'string' ||
    !/^\d+$/.test(reading.price) ||
    typeof reading.timestamp !== 'string' ||
    !/^\d+$/.test(reading.timestamp)
  ) {
    return null;
  }
  const timestamp = Number(reading.timestamp);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) return null;
  const ageSeconds = nowSeconds - timestamp;
  const priceE8 = priceE8FromInteger(BigInt(reading.price), BAND_PRICE_DECIMALS);
  if (!priceE8 || ageSeconds < -BAND_MAX_FUTURE_SKEW_SECONDS || ageSeconds > MAX_AGE_SECONDS) {
    return null;
  }
  return {
    symbol: signal.symbol,
    signalId: signal.signalId,
    priceE8,
    timestamp,
    maxAgeSeconds: MAX_AGE_SECONDS,
  };
}

async function readSignal(
  evidence: EvidenceBundle,
  signal: ReviewedBandSignal,
  nowSeconds: number
): Promise<BandReading | null> {
  try {
    const url = `${BAND_V3_API_BASE_URL}/feeds/v1beta1/prices/${encodeURIComponent(signal.signalId)}`;
    const parsed = (await fetchBoundedJson(evidence, {
      identity: `band:${signal.signalId}`,
      endpoint: url,
    })) as { price?: BandPricePayload };
    return parseSignalReading(parsed.price, signal, nowSeconds);
  } catch {
    return null;
  }
}

async function readSignalBatch(
  evidence: EvidenceBundle,
  signals: readonly ReviewedBandSignal[],
  nowSeconds: number,
  batchIndex: number
): Promise<Map<string, BandReading> | null> {
  const params = new URLSearchParams();
  for (const signal of signals) params.append('signal_ids', signal.signalId);
  const url = `${BAND_V3_API_BASE_URL}/feeds/v1beta1/prices?${params.toString()}`;
  try {
    const parsed = (await fetchBoundedJson(evidence, {
      identity: `band:batch:${batchIndex}`,
      endpoint: url,
    })) as { prices?: unknown };
    if (!Array.isArray(parsed.prices)) return null;
    const signalsById = new Map(signals.map((signal) => [signal.signalId, signal]));
    const readings = new Map<string, BandReading>();
    for (const item of parsed.prices) {
      if (!item || typeof item !== 'object') continue;
      const payload = item as BandPricePayload;
      if (typeof payload.signal_id !== 'string') continue;
      const signal = signalsById.get(payload.signal_id);
      if (!signal) continue;
      const reading = parseSignalReading(payload, signal, nowSeconds);
      if (reading) readings.set(signal.signalId, reading);
    }
    return readings;
  } catch {
    return null;
  }
}

/**
 * Collect exact BandChain v3 price signals bound to the reviewed reserve-plan
 * asset set. Every active row is derived from the retained REST response bytes
 * and pinned by its exact `CS:`/`FS:<SYMBOL>-USD` signal ID.
 */
export async function collectBandForwardOnlyFeedRegistrySnapshot(
  options: { nowMs?: number } = {}
): Promise<ForwardOnlyFeedSourceResult> {
  const signals = resolveReviewedSignals();
  if (signals.length === 0) {
    throw new Error('No reviewed Band signal is bound to the reserve plan');
  }
  const startedAtMs = options.nowMs ?? Date.now();
  if (!Number.isSafeInteger(startedAtMs) || startedAtMs < 0) {
    throw new Error('Band collection clock is invalid');
  }
  const nowSeconds = Math.floor(startedAtMs / 1000);
  const evidence = new EvidenceBundle();
  const activeRows: ForwardOnlyFeedRow[] = [];
  const excludedCandidates: ForwardOnlyExcludedCandidate[] = [];
  const observations: Array<Omit<FeedPriceObservation, 'registryVersion'>> = [];

  const readingsBySignal = new Map<string, BandReading>();
  let batchIndex = 0;
  for (let start = 0; start < signals.length; start += SIGNAL_BATCH_SIZE) {
    const chunk = signals.slice(start, start + SIGNAL_BATCH_SIZE);
    const batch = await readSignalBatch(evidence, chunk, nowSeconds, batchIndex++);
    if (batch) {
      for (const [signalId, reading] of batch) readingsBySignal.set(signalId, reading);
      continue;
    }
    const fallback = await mapWithConcurrency(chunk, FEED_CONCURRENCY, (signal) =>
      readSignal(evidence, signal, nowSeconds)
    );
    for (let index = 0; index < chunk.length; index += 1) {
      const reading = fallback[index];
      if (reading) readingsBySignal.set(chunk[index]!.signalId, reading);
    }
  }
  for (let i = 0; i < signals.length; i++) {
    const signal = signals[i]!;
    const reading = readingsBySignal.get(signal.signalId);
    if (!reading) {
      excludedCandidates.push({
        providerId: 'band',
        networkId: NETWORK_ID,
        naturalKey: signal.signalId,
        reasonCode: 'stale_or_unusable',
      });
      continue;
    }
    activeRows.push({
      providerId: 'band',
      networkId: NETWORK_ID,
      naturalKey: signal.signalId,
      projection: {
        provider: 'band',
        symbol: `${reading.symbol}/USD`,
        chain_id: 0,
        address: signal.signalId,
        name: `BandChain ${signal.signalId} (laozi-1)`,
        decimals: 8,
        category: signal.signalId.startsWith('FS:') ? 'forex' : 'crypto',
        is_active: true,
        source: 'band-v3-reviewed-signal',
        metadata: {
          base: reading.symbol,
          quote: 'USD',
          signalId: signal.signalId,
          priceDecimals: BAND_PRICE_DECIMALS,
          maxAgeSeconds: reading.maxAgeSeconds,
          updatedAtUtc: new Date(reading.timestamp * 1000).toISOString(),
          observedAtUtc: new Date(startedAtMs).toISOString(),
        },
      },
    });
    observations.push({
      providerId: 'band',
      networkId: NETWORK_ID,
      naturalKey: signal.signalId,
      symbol: `${reading.symbol}/USD`,
      source: 'band-v3-reviewed-signal',
      priceE8: reading.priceE8,
      sourceTimestampMs: reading.timestamp * 1000,
      observedAtMs: startedAtMs,
      ttlMs: reading.maxAgeSeconds * 1000,
      sourceTimestampIsOracleUpdate: true,
    });
  }
  if (activeRows.length === 0) {
    throw new Error('No verifiable Band signal; refusing an empty source projection');
  }
  const asOfUtc = new Date(startedAtMs).toISOString();
  const sourceRevision = `feedset-${bytesToHex(
    sha256(new TextEncoder().encode(signals.map((signal) => signal.signalId).join('|')))
  )}`;
  return {
    providerId: 'band',
    evidence: {
      providerId: 'band',
      state: 'complete',
      sourceIdentity: SOURCE_IDENTITY,
      sourceRevision,
      observedAtUtc: asOfUtc,
      sourceCutoffUtc: asOfUtc,
      candidateCount: signals.length,
      responseBytes: evidence.encode(),
    },
    activeRows,
    excludedCandidates,
    observations,
  };
}
