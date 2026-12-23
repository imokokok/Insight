import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { decodeFunctionResult, encodeFunctionData } from 'viem';

import type { FeedPriceObservation } from '@/lib/d1/feedCadence';
import {
  FLARE_RPC_ENDPOINTS,
  FLARE_STALE_DATA_THRESHOLD,
  FLARE_SYMBOL_TO_FEED_ID,
  FTSOV2_ABI,
  FTSOV2_ADDRESS,
} from '@/lib/oracles/constants/flareConstants';
import { REVIEWED_CHAINLINK_BASE_SYMBOLS } from '@/lib/oracles/constants/reviewedFeedCatalog';

import {
  EvidenceBundle,
  fetchBoundedJson,
  parseRpcEnvelope,
  priceE8FromInteger,
  type RpcEnvelope,
} from './forwardOnlyEvidenceBundle';

import type {
  ForwardOnlyExcludedCandidate,
  ForwardOnlyFeedRow,
  ForwardOnlyFeedSourceResult,
} from './forwardOnlyFeedSourceContract';

const NETWORK_ID = 'flare:mainnet';
const SOURCE_IDENTITY = 'flare.rpc/ftso-v2/reviewed-feed-ids';
const MAX_AGE_SECONDS = FLARE_STALE_DATA_THRESHOLD;
const MAX_FUTURE_SKEW_SECONDS = 300;

interface ReviewedFlareFeed {
  symbol: string;
  feedId: `0x${string}`;
}

interface FlareReading {
  symbol: string;
  feedId: `0x${string}`;
  ftsoDecimals: number;
  priceE8: string;
  timestamp: number;
  maxAgeSeconds: number;
}

function resolveReviewedFeeds(): readonly ReviewedFlareFeed[] {
  return REVIEWED_CHAINLINK_BASE_SYMBOLS.filter((symbol) =>
    Object.hasOwn(FLARE_SYMBOL_TO_FEED_ID, symbol)
  )
    .map((symbol) => ({ symbol, feedId: FLARE_SYMBOL_TO_FEED_ID[symbol]! }))
    .sort((left, right) => left.symbol.localeCompare(right.symbol));
}

function decodeFeedResult(data: unknown): { value: bigint; decimals: number; timestamp: number } {
  if (typeof data !== 'string' || !/^0x[0-9a-f]+$/i.test(data)) {
    throw new Error('Flare FTSOv2 returned malformed hex data');
  }
  const [value, decimalsRaw, timestampBig] = decodeFunctionResult({
    abi: FTSOV2_ABI,
    functionName: 'getFeedById',
    data: data as `0x${string}`,
  });
  const decimalsRawNumber = Number(decimalsRaw);
  const decimals = Math.abs(decimalsRawNumber > 127 ? decimalsRawNumber - 256 : decimalsRawNumber);
  const timestamp = Number(timestampBig);
  if (!Number.isSafeInteger(decimals) || !Number.isSafeInteger(timestamp) || timestamp <= 0) {
    throw new Error('Flare FTSOv2 returned invalid decimals or timestamp');
  }
  return { value, decimals, timestamp };
}

/**
 * Collect exact Flare FTSOv2 `getFeedById` prices for reserve-plan assets with
 * pinned bytes21 feed IDs. One bounded JSON-RPC batch response is retained as
 * evidence bytes and decoded to produce the active projection.
 */
export async function collectFlareForwardOnlyFeedRegistrySnapshot(
  options: { nowMs?: number } = {}
): Promise<ForwardOnlyFeedSourceResult> {
  const feeds = resolveReviewedFeeds();
  if (feeds.length === 0) {
    throw new Error('No reviewed Flare feed is bound to the reserve plan');
  }
  const startedAtMs = options.nowMs ?? Date.now();
  if (!Number.isSafeInteger(startedAtMs) || startedAtMs < 0) {
    throw new Error('Flare collection clock is invalid');
  }
  const nowSeconds = Math.floor(startedAtMs / 1000);
  const calls = feeds.map((feed, index) => ({
    id: `flare-${index}`,
    jsonrpc: '2.0',
    method: 'eth_call',
    params: [
      {
        to: FTSOV2_ADDRESS.flare,
        data: encodeFunctionData({
          abi: FTSOV2_ABI,
          functionName: 'getFeedById',
          args: [feed.feedId],
        }),
      },
      'latest',
    ],
  }));
  const evidence = new EvidenceBundle();
  let byId: Map<string, unknown>;
  let lastError: unknown;
  for (const endpoint of FLARE_RPC_ENDPOINTS.flare ?? []) {
    try {
      const parsed = await fetchBoundedJson(evidence, {
        identity: `flare:getFeedById:batch`,
        endpoint,
        body: calls,
      });
      if (!Array.isArray(parsed) || parsed.length !== calls.length) {
        throw new Error('Flare RPC rejected the JSON-RPC batch');
      }
      byId = new Map<string, unknown>();
      for (const item of parsed as RpcEnvelope[]) {
        byId.set(item.id, parseRpcEnvelope(item, item.id));
      }
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!byId!) {
    throw lastError instanceof Error ? lastError : new Error('All Flare RPC endpoints failed');
  }

  const activeRows: ForwardOnlyFeedRow[] = [];
  const excludedCandidates: ForwardOnlyExcludedCandidate[] = [];
  const observations: Array<Omit<FeedPriceObservation, 'registryVersion'>> = [];

  for (let i = 0; i < feeds.length; i++) {
    const feed = feeds[i]!;
    let reading: FlareReading | null = null;
    try {
      const decoded = decodeFeedResult(byId.get(calls[i]!.id));
      const ageSeconds = nowSeconds - decoded.timestamp;
      const priceE8 = priceE8FromInteger(decoded.value, decoded.decimals);
      if (priceE8 && ageSeconds >= -MAX_FUTURE_SKEW_SECONDS && ageSeconds <= MAX_AGE_SECONDS) {
        reading = {
          symbol: feed.symbol,
          feedId: feed.feedId,
          ftsoDecimals: decoded.decimals,
          priceE8,
          timestamp: decoded.timestamp,
          maxAgeSeconds: MAX_AGE_SECONDS,
        };
      }
    } catch {
      reading = null;
    }
    if (!reading) {
      excludedCandidates.push({
        providerId: 'flare',
        networkId: NETWORK_ID,
        naturalKey: feed.feedId,
        reasonCode: 'stale_or_unusable',
      });
      continue;
    }
    activeRows.push({
      providerId: 'flare',
      networkId: NETWORK_ID,
      naturalKey: reading.feedId,
      projection: {
        provider: 'flare',
        symbol: `${reading.symbol}/USD`,
        chain_id: 14,
        address: reading.feedId,
        name: `Flare FTSOv2 ${reading.symbol}/USD`,
        decimals: 8,
        category: 'crypto',
        is_active: true,
        source: 'flare-ftso-v2-reviewed-feed',
        metadata: {
          base: reading.symbol,
          quote: 'USD',
          feedId: reading.feedId,
          ftsoDecimals: reading.ftsoDecimals,
          maxAgeSeconds: reading.maxAgeSeconds,
          updatedAtUtc: new Date(reading.timestamp * 1000).toISOString(),
          observedAtUtc: new Date(startedAtMs).toISOString(),
        },
      },
    });
    observations.push({
      providerId: 'flare',
      networkId: NETWORK_ID,
      naturalKey: reading.feedId,
      symbol: `${reading.symbol}/USD`,
      source: 'flare-ftso-v2-reviewed-feed',
      priceE8: reading.priceE8,
      sourceTimestampMs: reading.timestamp * 1000,
      observedAtMs: startedAtMs,
      ttlMs: reading.maxAgeSeconds * 1000,
      sourceTimestampIsOracleUpdate: true,
    });
  }
  if (activeRows.length === 0) {
    throw new Error('No verifiable Flare feed; refusing an empty source projection');
  }
  const asOfUtc = new Date(startedAtMs).toISOString();
  const sourceRevision = `feedset-${bytesToHex(
    sha256(new TextEncoder().encode(feeds.map((feed) => feed.feedId).join('|')))
  )}`;
  return {
    providerId: 'flare',
    evidence: {
      providerId: 'flare',
      state: 'complete',
      sourceIdentity: SOURCE_IDENTITY,
      sourceRevision,
      observedAtUtc: asOfUtc,
      sourceCutoffUtc: asOfUtc,
      candidateCount: feeds.length,
      responseBytes: evidence.encode(),
    },
    activeRows,
    excludedCandidates,
    observations,
  };
}
