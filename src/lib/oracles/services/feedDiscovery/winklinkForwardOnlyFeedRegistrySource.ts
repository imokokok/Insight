import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

import { TRON_CONFIG } from '@/lib/config/serverEnv';
import type { FeedPriceObservation } from '@/lib/d1/feedCadence';
import { REVIEWED_CHAINLINK_BASE_SYMBOLS } from '@/lib/oracles/constants/reviewedFeedCatalog';
import { mapWithConcurrency } from '@/lib/utils/concurrency';

import { EvidenceBundle, fetchBoundedJson, priceE8FromInteger } from './forwardOnlyEvidenceBundle';

import type {
  ForwardOnlyExcludedCandidate,
  ForwardOnlyFeedRow,
  ForwardOnlyFeedSourceResult,
} from './forwardOnlyFeedSourceContract';

const NETWORK_ID = 'tron:mainnet';
const SOURCE_IDENTITY = 'winklink.tron-grid/mainnet/reviewed-reserve-plan-aggregators';
/**
 * WINkLink aggregators are Chainlink-compatible but do not publish heartbeats;
 * the legacy integration already observes feeds going quiet for hours, so pin
 * the same bounded 48h window the Chainlink collector uses for unknown beats.
 */
const MAX_AGE_SECONDS = 172_800;
const MAX_FUTURE_SKEW_SECONDS = 300;
const REQUEST_TIMEOUT_MS = 10_000;
/** Trongrid suspends a client for a few seconds on credit bursts; stay sequential. */
const FEED_CONCURRENCY = 1;
const INTER_CALL_PACE_MS = 700;
const MAX_429_RETRIES = 2;
const RETRY_BASE_MS = 1_500;
/** Throwaway owner address required by `triggerconstantcontract`; value reads only. */
const OWNER_ADDRESS = 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb';
const TRON_RPC_ENDPOINTS = [TRON_CONFIG.rpcUrl, 'https://api.trongrid.io'].filter(
  (url, index, self) => url && self.indexOf(url) === index
);

interface ReviewedWinklinkFeed {
  symbol: string;
  contractAddress: string;
}

function resolveReviewedFeeds(): readonly ReviewedWinklinkFeed[] {
  // Imported lazily as a literal to keep this collector free of the legacy
  // service's dynamic-resolver dependencies; addresses are the same official
  // mainnet aggregator contracts.
  const feeds: Record<string, string> = {
    'BTC-USD': 'TQoijQ1iZKRgJsAAWNPMu6amgtCJ3WMUV7',
    'ETH-USD': 'TR2yWYWovJaSM7TfZq7L7sT7ZRugdJJQmL',
    'WBTC-USD': 'TCYS6aj9shB6rZNpTCqSkN1aTwkSnz1wHq',
    'USDT-USD': 'TKePc46n5CiUCR8LL788TFeKA4kjvNnuem',
    'USDC-USD': 'TNu3zS55MP4KnBBP6Maw1nHSzRpc3CXAxm',
  };
  const reviewed = new Set<string>(REVIEWED_CHAINLINK_BASE_SYMBOLS);
  const resolved: ReviewedWinklinkFeed[] = [];
  for (const [pair, contractAddress] of Object.entries(feeds)) {
    const base = pair.replace(/-USD$/, '');
    if (!reviewed.has(base)) continue;
    resolved.push({ symbol: base, contractAddress });
  }
  return resolved.sort((left, right) => left.symbol.localeCompare(right.symbol));
}

interface WinklinkReading {
  symbol: string;
  contractAddress: string;
  priceE8: string;
  timestamp: number;
  roundId: bigint;
  decimals: number;
  maxAgeSeconds: number;
}

interface TronConstantResult {
  constant_result?: string[];
  energy_used?: unknown;
  error?: unknown;
  result?: { message?: string };
}

async function callConstant(
  evidence: EvidenceBundle,
  identity: string,
  contractAddress: string,
  functionSelector: string,
  endpoint: string
): Promise<string | null> {
  const body = {
    owner_address: OWNER_ADDRESS,
    contract_address: contractAddress,
    function_selector: functionSelector,
    parameter: '',
    visible: true,
  };
  let lastError: unknown;
  for (let attempt = 0; attempt <= MAX_429_RETRIES; attempt++) {
    try {
      await pace();
      const parsed = (await fetchBoundedJson(evidence, {
        identity,
        endpoint: `${endpoint.replace(/\/$/, '')}/wallet/triggerconstantcontract`,
        body,
        timeoutMs: REQUEST_TIMEOUT_MS,
        retry429: false,
      })) as TronConstantResult;
      const hex = parsed?.constant_result?.[0];
      return typeof hex === 'string' && /^[0-9a-fA-F]+$/.test(hex) ? hex : null;
    } catch (error) {
      lastError = error;
      // fetchBoundedJson surfaces non-success statuses (including the trongrid
      // 429 credit suspension) as a generic error; retry those with a bounded
      // backoff instead of failing the whole feed read.
      const message = error instanceof Error ? error.message : '';
      if (/non-success/.test(message)) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_BASE_MS * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Trongrid call failed');
}

let lastCallAtMs = 0;
async function pace(): Promise<void> {
  const now = Date.now();
  const waitMs = lastCallAtMs + INTER_CALL_PACE_MS - now;
  if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
  lastCallAtMs = Date.now();
}

function hexWordToBigInt(hex: string, offset: number, length = 64): bigint {
  return BigInt('0x' + hex.slice(offset, offset + length));
}

function signedWord(hex: string, offset: number, length = 64): bigint {
  const value = hexWordToBigInt(hex, offset, length);
  const bits = BigInt(length) * 4n;
  return value >= 1n << (bits - 1n) ? value - (1n << bits) : value;
}

async function readFeed(
  evidence: EvidenceBundle,
  feed: ReviewedWinklinkFeed,
  nowSeconds: number
): Promise<WinklinkReading | null> {
  for (const endpoint of TRON_RPC_ENDPOINTS) {
    try {
      const decimalsHex = await callConstant(
        evidence,
        `winklink:${feed.symbol}:decimals`,
        feed.contractAddress,
        'decimals()',
        endpoint
      );
      const roundHex = await callConstant(
        evidence,
        `winklink:${feed.symbol}:latestRoundData`,
        feed.contractAddress,
        'latestRoundData()',
        endpoint
      );
      if (!decimalsHex || !roundHex) return null;
      // latestRoundData: (uint80 roundId, int256 answer, uint256 startedAt,
      // uint256 updatedAt, uint80 answeredInRound) — all in word 0..4.
      const decimals = Number(hexWordToBigInt(decimalsHex, 0));
      const answer = signedWord(roundHex, 64);
      const updatedAt = hexWordToBigInt(roundHex, 192);
      const roundId = hexWordToBigInt(roundHex, 0) & 0xffffffffffffffffn;
      if (
        !Number.isInteger(decimals) ||
        decimals <= 0 ||
        decimals > 36 ||
        answer <= 0n ||
        updatedAt <= 0n
      ) {
        return null;
      }
      if (updatedAt > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      const timestamp = Number(updatedAt);
      const ageSeconds = nowSeconds - timestamp;
      const priceE8 = priceE8FromInteger(answer, decimals);
      if (!priceE8 || ageSeconds < -MAX_FUTURE_SKEW_SECONDS || ageSeconds > MAX_AGE_SECONDS) {
        return null;
      }
      return {
        symbol: feed.symbol,
        contractAddress: feed.contractAddress,
        priceE8,
        timestamp,
        roundId,
        decimals,
        maxAgeSeconds: MAX_AGE_SECONDS,
      };
    } catch {
      // try the next endpoint; a fully-failed read lands in excludedCandidates
    }
  }
  return null;
}

/**
 * Collect exact WINkLink Aggregator prices on TRON mainnet for the reviewed
 * reserve-plan asset set. Every active row is pinned by its official mainnet
 * aggregator contract address and the retained `triggerconstantcontract`
 * response bytes; TRON DAO's Chainlink migration does not change these reads.
 */
export async function collectWinklinkForwardOnlyFeedRegistrySnapshot(
  options: { nowMs?: number } = {}
): Promise<ForwardOnlyFeedSourceResult> {
  const feeds = resolveReviewedFeeds();
  if (feeds.length === 0) {
    throw new Error('No reviewed WINkLink feed is bound to the reserve plan');
  }
  const startedAtMs = options.nowMs ?? Date.now();
  if (!Number.isSafeInteger(startedAtMs) || startedAtMs < 0) {
    throw new Error('WINkLink collection clock is invalid');
  }
  const nowSeconds = Math.floor(startedAtMs / 1000);
  const evidence = new EvidenceBundle();
  const activeRows: ForwardOnlyFeedRow[] = [];
  const excludedCandidates: ForwardOnlyExcludedCandidate[] = [];
  const observations: Array<Omit<FeedPriceObservation, 'registryVersion'>> = [];

  const readings = await mapWithConcurrency(feeds, FEED_CONCURRENCY, (feed) =>
    readFeed(evidence, feed, nowSeconds)
  );
  for (let i = 0; i < feeds.length; i++) {
    const feed = feeds[i]!;
    const reading = readings[i];
    if (!reading) {
      excludedCandidates.push({
        providerId: 'winklink',
        networkId: NETWORK_ID,
        naturalKey: feed.contractAddress,
        reasonCode: 'stale_or_unusable',
      });
      continue;
    }
    const naturalKey = feed.contractAddress;
    activeRows.push({
      providerId: 'winklink',
      networkId: NETWORK_ID,
      naturalKey,
      projection: {
        provider: 'winklink',
        symbol: `${reading.symbol}/USD`,
        chain_id: 0,
        address: feed.contractAddress,
        name: `WINkLink ${reading.symbol} / USD (TRON mainnet)`,
        decimals: 8,
        category: 'crypto',
        is_active: true,
        source: 'winklink-reviewed-aggregator',
        metadata: {
          base: reading.symbol,
          quote: 'USD',
          aggregatorAddress: feed.contractAddress,
          aggregatorDecimals: reading.decimals,
          roundId: reading.roundId.toString(),
          maxAgeSeconds: reading.maxAgeSeconds,
          updatedAtUtc: new Date(reading.timestamp * 1000).toISOString(),
          observedAtUtc: new Date(startedAtMs).toISOString(),
        },
      },
    });
    observations.push({
      providerId: 'winklink',
      networkId: NETWORK_ID,
      naturalKey,
      symbol: `${reading.symbol}/USD`,
      source: 'winklink-reviewed-aggregator',
      priceE8: reading.priceE8,
      sourceTimestampMs: reading.timestamp * 1000,
      observedAtMs: startedAtMs,
      ttlMs: reading.maxAgeSeconds * 1000,
      sourceTimestampIsOracleUpdate: true,
    });
  }
  if (activeRows.length === 0) {
    throw new Error('No verifiable WINkLink feed; refusing an empty source projection');
  }
  const asOfUtc = new Date(startedAtMs).toISOString();
  const sourceRevision = `feedset-${bytesToHex(
    sha256(new TextEncoder().encode(feeds.map((feed) => feed.contractAddress).join('|')))
  )}`;
  return {
    providerId: 'winklink',
    evidence: {
      providerId: 'winklink',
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
