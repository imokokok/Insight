import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { decodeAbiParameters } from 'viem';

import type { FeedPriceObservation } from '@/lib/d1/feedCadence';
import {
  REVIEWED_SUPRA_PRICE_PAIRS,
  REVIEWED_SUPRA_RATE_PAIRS,
  SUPRA_DORA_REST_URL,
} from '@/lib/oracles/constants/supraConstants';

import { EvidenceBundle, fetchBoundedJson, priceE8FromInteger } from './forwardOnlyEvidenceBundle';

import type {
  ForwardOnlyExcludedCandidate,
  ForwardOnlyFeedRow,
  ForwardOnlyFeedSourceResult,
} from './forwardOnlyFeedSourceContract';

const NETWORK_ID = 'supra:mainnet-dora-2';
const SOURCE_IDENTITY = 'supra.dora-rest/get_proof/reviewed-pair-indexes';
const MAX_AGE_SECONDS = 600;
const MAX_FUTURE_SKEW_SECONDS = 300;

// Mirrors supra-oracle-sdk/src/abi/oracleProof.json's OracleProofV2 tuple.
export const SUPRA_PROOF_PARAMETER = {
  type: 'tuple',
  name: 'OracleProofV2',
  components: [
    {
      type: 'tuple[]',
      name: 'data',
      components: [
        { type: 'uint64', name: 'committee_id' },
        { type: 'bytes32', name: 'root' },
        { type: 'uint256[2]', name: 'sigs' },
        {
          type: 'tuple',
          name: 'committee_data',
          components: [
            {
              type: 'tuple[]',
              name: 'committee_feed',
              components: [
                { type: 'uint32', name: 'pair' },
                { type: 'uint128', name: 'price' },
                { type: 'uint64', name: 'timestamp' },
                { type: 'uint16', name: 'decimals' },
                { type: 'uint64', name: 'round' },
              ],
            },
            { type: 'bytes32[]', name: 'proof' },
            { type: 'bool[]', name: 'flags' },
          ],
        },
      ],
    },
  ],
} as const;

interface ReviewedSupraPair {
  base: string;
  quote: string;
  pair: string;
  pairIndex: number;
  /** Actual quote carried by the provider pair name (`USD`, `USDT`, or `USDC`). */
  pairQuote: string;
  symbol: string;
  quoteType: 'price' | 'reference-rate';
  category: 'crypto' | 'reference-rate';
  source: 'supra-dora-reviewed-pair' | 'supra-dora-reviewed-rate-pair';
}

interface SupraReading {
  feed: ReviewedSupraPair;
  priceE8: string;
  timestampMs: number;
  maxAgeSeconds: number;
}

function resolveReviewedPairs(): readonly ReviewedSupraPair[] {
  const pricePairs: ReviewedSupraPair[] = REVIEWED_SUPRA_PRICE_PAIRS.map((pair) => ({
    base: pair.symbol,
    quote: 'USD',
    pair: pair.pair,
    pairIndex: pair.pairIndex,
    pairQuote: pair.pairQuote,
    symbol: `${pair.symbol}/USD`,
    quoteType: 'price',
    category: 'crypto',
    source: 'supra-dora-reviewed-pair',
  }));
  const ratePairs: ReviewedSupraPair[] = REVIEWED_SUPRA_RATE_PAIRS.map((pair) => ({
    base: pair.base,
    quote: pair.quote,
    pair: pair.pair,
    pairIndex: pair.pairIndex,
    pairQuote: pair.quote,
    symbol: `${pair.base}/${pair.quote}`,
    quoteType: 'reference-rate',
    category: 'reference-rate',
    source: 'supra-dora-reviewed-rate-pair',
  }));
  return [...pricePairs, ...ratePairs].sort((left, right) => left.pairIndex - right.pairIndex);
}

function decodeProofFeeds(
  proofHex: string
): Map<number, { price: bigint; decimals: number; timestamp: number }> {
  if (!/^0x[0-9a-f]+$/i.test(proofHex)) {
    throw new Error('Supra returned a malformed proof');
  }
  const [proof] = decodeAbiParameters([SUPRA_PROOF_PARAMETER], proofHex as `0x${string}`);
  const feeds = new Map<number, { price: bigint; decimals: number; timestamp: number }>();
  for (const committee of proof!.data) {
    for (const feed of committee.committee_data.committee_feed) {
      const pair = Number(feed.pair);
      const decimals = Number(feed.decimals);
      const timestamp = Number(feed.timestamp);
      if (
        Number.isSafeInteger(pair) &&
        Number.isSafeInteger(decimals) &&
        Number.isSafeInteger(timestamp)
      ) {
        feeds.set(pair, { price: feed.price, decimals, timestamp });
      }
    }
  }
  return feeds;
}

/**
 * Collect exact Supra DORA proof price feeds bound to the reviewed reserve-plan
 * asset set by pinned pair index. The single proof response is retained as
 * evidence bytes; every row is decoded from that same proof.
 */
export async function collectSupraForwardOnlyFeedRegistrySnapshot(
  options: { nowMs?: number } = {}
): Promise<ForwardOnlyFeedSourceResult> {
  const pairs = resolveReviewedPairs();
  if (pairs.length === 0) {
    throw new Error('No reviewed Supra pair is bound to the reserve plan');
  }
  const startedAtMs = options.nowMs ?? Date.now();
  if (!Number.isSafeInteger(startedAtMs) || startedAtMs < 0) {
    throw new Error('Supra collection clock is invalid');
  }
  const evidence = new EvidenceBundle();
  const parsed = (await fetchBoundedJson(evidence, {
    identity: 'supra:get_proof',
    endpoint: `${SUPRA_DORA_REST_URL}/get_proof`,
    body: { pair_indexes: pairs.map((pair) => pair.pairIndex), chain_type: 'evm' },
  })) as { proof_bytes?: unknown };
  if (typeof parsed.proof_bytes !== 'string') {
    throw new Error('Supra DORA returned no proof bytes');
  }
  const proofFeeds = decodeProofFeeds(
    parsed.proof_bytes.startsWith('0x') ? parsed.proof_bytes : `0x${parsed.proof_bytes}`
  );

  const activeRows: ForwardOnlyFeedRow[] = [];
  const excludedCandidates: ForwardOnlyExcludedCandidate[] = [];
  const observations: Array<Omit<FeedPriceObservation, 'registryVersion'>> = [];
  const readings: SupraReading[] = [];

  for (const pair of pairs) {
    const feed = proofFeeds.get(pair.pairIndex);
    let reading: SupraReading | null = null;
    if (feed && feed.timestamp > 0) {
      const ageSeconds = (startedAtMs - feed.timestamp) / 1000;
      const priceE8 = priceE8FromInteger(feed.price, feed.decimals);
      if (priceE8 && ageSeconds >= -MAX_FUTURE_SKEW_SECONDS && ageSeconds <= MAX_AGE_SECONDS) {
        reading = {
          feed: pair,
          priceE8,
          timestampMs: feed.timestamp,
          maxAgeSeconds: MAX_AGE_SECONDS,
        };
      }
    }
    const naturalKey = `pair:${pair.pairIndex}`;
    if (!reading) {
      excludedCandidates.push({
        providerId: 'supra',
        networkId: NETWORK_ID,
        naturalKey,
        reasonCode: 'stale_or_unusable',
      });
      continue;
    }
    readings.push(reading);
    activeRows.push({
      providerId: 'supra',
      networkId: NETWORK_ID,
      naturalKey,
      projection: {
        provider: 'supra',
        symbol: reading.feed.symbol,
        chain_id: 0,
        address: naturalKey,
        name: `Supra ${reading.feed.pair} (pair ${reading.feed.pairIndex})`,
        decimals: 8,
        category: reading.feed.category,
        is_active: true,
        source: reading.feed.source,
        metadata: {
          base: reading.feed.base,
          quote: reading.feed.quote,
          quoteType: reading.feed.quoteType,
          pair: reading.feed.pair,
          pairQuote: reading.feed.pairQuote,
          pairIndex: reading.feed.pairIndex,
          maxAgeSeconds: reading.maxAgeSeconds,
          updatedAtUtc: new Date(reading.timestampMs).toISOString(),
          observedAtUtc: new Date(startedAtMs).toISOString(),
        },
      },
    });
    observations.push({
      providerId: 'supra',
      networkId: NETWORK_ID,
      naturalKey,
      symbol: reading.feed.symbol,
      source: reading.feed.source,
      priceE8: reading.priceE8,
      sourceTimestampMs: reading.timestampMs,
      observedAtMs: startedAtMs,
      ttlMs: reading.maxAgeSeconds * 1000,
      sourceTimestampIsOracleUpdate: true,
    });
  }
  if (activeRows.length === 0) {
    throw new Error('No verifiable Supra feed; refusing an empty source projection');
  }
  const asOfUtc = new Date(startedAtMs).toISOString();
  const sourceRevision = `feedset-${bytesToHex(
    sha256(new TextEncoder().encode(pairs.map((pair) => pair.pairIndex).join('|')))
  )}`;
  return {
    providerId: 'supra',
    evidence: {
      providerId: 'supra',
      state: 'complete',
      sourceIdentity: SOURCE_IDENTITY,
      sourceRevision,
      observedAtUtc: asOfUtc,
      sourceCutoffUtc: asOfUtc,
      candidateCount: pairs.length,
      responseBytes: evidence.encode(),
    },
    activeRows,
    excludedCandidates,
    observations,
  };
}
