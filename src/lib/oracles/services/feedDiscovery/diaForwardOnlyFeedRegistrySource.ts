import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

import type { FeedPriceObservation } from '@/lib/d1/feedCadence';
import { DIA_ASSET_MAPPING, type DIAAssetConfig } from '@/lib/oracles/constants/diaConstants';
import { REVIEWED_CHAINLINK_BASE_SYMBOLS } from '@/lib/oracles/constants/reviewedFeedCatalog';
import { DIA_API_BASE_URL } from '@/lib/oracles/diaUtils';
import { mapWithConcurrency } from '@/lib/utils/concurrency';

import {
  EvidenceBundle,
  fetchBoundedJson,
  priceE8FromDecimalString,
} from './forwardOnlyEvidenceBundle';

import type {
  ForwardOnlyExcludedCandidate,
  ForwardOnlyFeedRow,
  ForwardOnlyFeedSourceResult,
} from './forwardOnlyFeedSourceContract';

const NETWORK_ID = 'dia:api';
const SOURCE_IDENTITY = 'dia.api/v1/assetQuotation/reviewed-pinned-assets';
const MAX_AGE_SECONDS = 900;
const MAX_FUTURE_SKEW_SECONDS = 300;
const FEED_CONCURRENCY = 4;

/** Chain IDs used by Insight for DIA's pinned quotation blockchains. */
const DIA_BLOCKCHAIN_CHAIN_ID: Record<string, number> = {
  Ethereum: 1,
  BinanceSmartChain: 56,
  Polygon: 137,
  Base: 8453,
  Bitcoin: 0,
  Solana: 0,
  Hyperliquid: 999,
};

interface ReviewedDiaAsset {
  symbol: string;
  config: DIAAssetConfig;
}

function resolveReviewedAssets(): readonly ReviewedDiaAsset[] {
  const reviewedSymbols = new Set<string>(REVIEWED_CHAINLINK_BASE_SYMBOLS);
  return Object.entries(DIA_ASSET_MAPPING)
    .filter(([symbol]) => reviewedSymbols.has(symbol.toUpperCase()))
    .map(([symbol, config]) => ({ symbol, config }))
    .sort((left, right) => left.symbol.localeCompare(right.symbol));
}

interface DiaReading {
  symbol: string;
  config: DIAAssetConfig;
  reportedSymbol: string;
  priceE8: string;
  timestampMs: number;
  maxAgeSeconds: number;
}

async function readAsset(
  evidence: EvidenceBundle,
  asset: ReviewedDiaAsset,
  nowMs: number
): Promise<DiaReading | null> {
  const { symbol, config } = asset;
  try {
    const url = `${DIA_API_BASE_URL}/assetQuotation/${encodeURIComponent(config.blockchain)}/${encodeURIComponent(config.address)}`;
    const parsed = (await fetchBoundedJson(evidence, {
      identity: `dia:${symbol}:${config.blockchain}:${config.address.toLowerCase()}`,
      endpoint: url,
    })) as {
      Symbol?: unknown;
      Address?: unknown;
      Blockchain?: unknown;
      Price?: unknown;
      Time?: unknown;
      Signature?: unknown;
    };
    if (
      typeof parsed.Symbol !== 'string' ||
      typeof parsed.Address !== 'string' ||
      typeof parsed.Blockchain !== 'string' ||
      typeof parsed.Price !== 'number' ||
      typeof parsed.Time !== 'string' ||
      typeof parsed.Signature !== 'string' ||
      parsed.Blockchain !== config.blockchain ||
      parsed.Address.toLowerCase() !== config.address.toLowerCase()
    ) {
      return null;
    }
    const reportedSymbol = parsed.Symbol.toUpperCase();
    // DIA reports the post-migration POL ticker for the pinned MATIC contract.
    const matchesIdentity =
      reportedSymbol === symbol.toUpperCase() || (symbol === 'MATIC' && reportedSymbol === 'POL');
    if (!matchesIdentity || !Number.isFinite(parsed.Price) || parsed.Price <= 0) return null;
    const timestampMs = Date.parse(parsed.Time);
    if (!Number.isFinite(timestampMs)) return null;
    const ageSeconds = (nowMs - timestampMs) / 1000;
    const priceE8 = priceE8FromDecimalString(parsed.Price.toFixed(8));
    if (!priceE8 || ageSeconds < -MAX_FUTURE_SKEW_SECONDS || ageSeconds > MAX_AGE_SECONDS) {
      return null;
    }
    return {
      symbol,
      config,
      reportedSymbol,
      priceE8,
      timestampMs,
      maxAgeSeconds: MAX_AGE_SECONDS,
    };
  } catch {
    return null;
  }
}

/**
 * Collect exact DIA asset quotations for reserve-plan assets that have a pinned
 * blockchain + contract/native address in `DIA_ASSET_MAPPING`. Symbol-only
 * fallback quotations are never used because they cannot prove feed identity.
 */
export async function collectDiaForwardOnlyFeedRegistrySnapshot(
  options: { nowMs?: number } = {}
): Promise<ForwardOnlyFeedSourceResult> {
  const assets = resolveReviewedAssets();
  if (assets.length === 0) {
    throw new Error('No reviewed DIA asset is bound to the reserve plan');
  }
  const startedAtMs = options.nowMs ?? Date.now();
  if (!Number.isSafeInteger(startedAtMs) || startedAtMs < 0) {
    throw new Error('DIA collection clock is invalid');
  }
  const evidence = new EvidenceBundle();
  const activeRows: ForwardOnlyFeedRow[] = [];
  const excludedCandidates: ForwardOnlyExcludedCandidate[] = [];
  const observations: Array<Omit<FeedPriceObservation, 'registryVersion'>> = [];

  const readings = await mapWithConcurrency(assets, FEED_CONCURRENCY, (asset) =>
    readAsset(evidence, asset, startedAtMs)
  );
  for (let i = 0; i < assets.length; i++) {
    const asset = assets[i]!;
    const reading = readings[i];
    if (!reading) {
      excludedCandidates.push({
        providerId: 'dia',
        networkId: NETWORK_ID,
        naturalKey: `${asset.config.blockchain}/${asset.config.address.toLowerCase()}`,
        reasonCode: 'stale_or_unusable',
      });
      continue;
    }
    const chainId = DIA_BLOCKCHAIN_CHAIN_ID[asset.config.blockchain] ?? 0;
    const naturalKey = `${reading.config.blockchain}/${reading.config.address.toLowerCase()}`;
    activeRows.push({
      providerId: 'dia',
      networkId: NETWORK_ID,
      naturalKey,
      projection: {
        provider: 'dia',
        symbol: `${reading.symbol}/USD`,
        chain_id: chainId,
        address: reading.config.address,
        name: `DIA ${reading.reportedSymbol}/USD (${reading.config.blockchain})`,
        decimals: 8,
        category: 'crypto',
        is_active: true,
        source: 'dia-reviewed-asset-quotation',
        metadata: {
          base: reading.symbol,
          quote: 'USD',
          reportedSymbol: reading.reportedSymbol,
          blockchain: reading.config.blockchain,
          maxAgeSeconds: reading.maxAgeSeconds,
          updatedAtUtc: new Date(reading.timestampMs).toISOString(),
          observedAtUtc: new Date(startedAtMs).toISOString(),
        },
      },
    });
    observations.push({
      providerId: 'dia',
      networkId: NETWORK_ID,
      naturalKey,
      symbol: `${reading.symbol}/USD`,
      source: 'dia-reviewed-asset-quotation',
      priceE8: reading.priceE8,
      sourceTimestampMs: reading.timestampMs,
      observedAtMs: startedAtMs,
      ttlMs: reading.maxAgeSeconds * 1000,
      sourceTimestampIsOracleUpdate: true,
    });
  }
  if (activeRows.length === 0) {
    throw new Error('No verifiable DIA quotation; refusing an empty source projection');
  }
  const asOfUtc = new Date(startedAtMs).toISOString();
  const sourceRevision = `feedset-${bytesToHex(
    sha256(
      new TextEncoder().encode(
        assets
          .map((asset) => `${asset.config.blockchain}/${asset.config.address.toLowerCase()}`)
          .join('|')
      )
    )
  )}`;
  return {
    providerId: 'dia',
    evidence: {
      providerId: 'dia',
      state: 'complete',
      sourceIdentity: SOURCE_IDENTITY,
      sourceRevision,
      observedAtUtc: asOfUtc,
      sourceCutoffUtc: asOfUtc,
      candidateCount: assets.length,
      responseBytes: evidence.encode(),
    },
    activeRows,
    excludedCandidates,
    observations,
  };
}
