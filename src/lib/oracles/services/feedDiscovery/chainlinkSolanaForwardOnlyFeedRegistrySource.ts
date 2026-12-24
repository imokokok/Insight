import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

import { ALCHEMY_RPC, HELIUS_RPC } from '@/lib/config/serverEnv';
import type { FeedPriceObservation } from '@/lib/d1/feedCadence';
import {
  CHAINLINK_SOLANA_HEADER_BYTES,
  CHAINLINK_SOLANA_MAINNET_GENESIS_HASH,
  CHAINLINK_SOLANA_TRANSMISSIONS_DISCRIMINATOR,
  CHAINLINK_SOLANA_TRANSMISSION_BYTES,
} from '@/lib/oracles/constants/chainlinkSolana';
import { PYTH_SOLANA_CHAIN_ID } from '@/lib/oracles/constants/pythSolana';
import {
  REVIEWED_CHAINLINK_SOLANA_FEEDS,
  REVIEWED_CHAINLINK_SOLANA_OWNER,
  type ReviewedChainlinkSolanaFeed,
} from '@/lib/oracles/constants/reviewedChainlinkSolanaFeedCatalog';

import { EvidenceBundle, fetchBoundedJson, priceE8FromInteger } from './forwardOnlyEvidenceBundle';

import type {
  ForwardOnlyExcludedCandidate,
  ForwardOnlyFeedRow,
  ForwardOnlyFeedSourceResult,
} from './forwardOnlyFeedSourceContract';

const NETWORK_ID = 'solana:mainnet-beta';
const SOURCE_IDENTITY = 'chainlink.solana-rpc/reviewed-reserve-plan-feedset/ocr2-transmissions';
const MAX_FUTURE_SKEW_SECONDS = 300;
const HEADER_OFFSET = 8;
const DESCRIPTION_OFFSET = HEADER_OFFSET + 98;
const DESCRIPTION_BYTES = 32;
const DECIMALS_OFFSET = HEADER_OFFSET + 130;
const LATEST_ROUND_ID_OFFSET = HEADER_OFFSET + 135;
const LIVE_LENGTH_OFFSET = HEADER_OFFSET + 140;
const TRANSMISSION_OFFSET = HEADER_OFFSET + CHAINLINK_SOLANA_HEADER_BYTES;
const TRANSMISSION_TIMESTAMP_OFFSET = TRANSMISSION_OFFSET + 8;
const TRANSMISSION_ANSWER_OFFSET = TRANSMISSION_OFFSET + 16;
const MIN_ACCOUNT_BYTES = TRANSMISSION_OFFSET + CHAINLINK_SOLANA_TRANSMISSION_BYTES;

interface SolanaAccount {
  owner?: unknown;
  data?: unknown;
}

interface SolanaReading {
  feed: ReviewedChainlinkSolanaFeed;
  description: string;
  decimals: number;
  roundId: string;
  timestamp: number;
  maxAgeSeconds: number;
  priceE8: string;
}

function endpoints(): readonly string[] {
  return [ALCHEMY_RPC.solana, HELIUS_RPC.solana, 'https://api.mainnet-beta.solana.com'].filter(
    (endpoint): endpoint is string => Boolean(endpoint)
  );
}

function decodeDescription(bytes: Buffer): string {
  const raw = bytes.subarray(DESCRIPTION_OFFSET, DESCRIPTION_OFFSET + DESCRIPTION_BYTES);
  const zeroIndex = raw.indexOf(0);
  const text = zeroIndex === -1 ? raw : raw.subarray(0, zeroIndex);
  const padding = zeroIndex === -1 ? Buffer.alloc(0) : raw.subarray(zeroIndex);
  if (padding.some((byte) => byte !== 0) || text.some((byte) => byte < 0x20 || byte > 0x7e)) {
    throw new Error('Chainlink Solana description is malformed');
  }
  const description = text.toString('ascii').trim();
  if (!description) throw new Error('Chainlink Solana description is empty');
  return description;
}

function decodeAccount(
  feed: ReviewedChainlinkSolanaFeed,
  account: SolanaAccount,
  nowSeconds: number
): SolanaReading {
  if (account.owner !== REVIEWED_CHAINLINK_SOLANA_OWNER) {
    throw new Error('Chainlink Solana account has an unexpected owner');
  }
  const encoded = account.data;
  if (
    !Array.isArray(encoded) ||
    encoded.length !== 2 ||
    encoded[1] !== 'base64' ||
    typeof encoded[0] !== 'string' ||
    encoded[0].length === 0 ||
    encoded[0].length > 16_384
  ) {
    throw new Error('Chainlink Solana account data is not canonical base64');
  }
  const bytes = Buffer.from(encoded[0], 'base64');
  if (bytes.toString('base64') !== encoded[0] || bytes.length < MIN_ACCOUNT_BYTES) {
    throw new Error('Chainlink Solana account data is invalid or truncated');
  }
  if (!bytes.subarray(0, 8).equals(CHAINLINK_SOLANA_TRANSMISSIONS_DISCRIMINATOR)) {
    throw new Error('Chainlink Solana account discriminator is invalid');
  }
  if (bytes.readUInt32LE(LIVE_LENGTH_OFFSET) !== 1) {
    throw new Error('Chainlink Solana account has no single live transmission');
  }
  const roundId = bytes.readUInt32LE(LATEST_ROUND_ID_OFFSET);
  const decimals = bytes[DECIMALS_OFFSET]!;
  const description = decodeDescription(bytes);
  if (description.replace(/\s+/g, '') !== feed.alias || decimals > 18) {
    throw new Error('Chainlink Solana account identity does not match the pinned feed');
  }
  const timestamp = bytes.readUInt32LE(TRANSMISSION_TIMESTAMP_OFFSET);
  const low = bytes.readBigUInt64LE(TRANSMISSION_ANSWER_OFFSET);
  const high = bytes.readBigInt64LE(TRANSMISSION_ANSWER_OFFSET + 8);
  const answer = (high << 64n) + low;
  const maxAgeSeconds = Math.max(feed.heartbeatSeconds * 2, 120);
  const ageSeconds = nowSeconds - timestamp;
  const priceE8 = priceE8FromInteger(answer, decimals);
  if (
    roundId === 0 ||
    !priceE8 ||
    timestamp === 0 ||
    ageSeconds < -MAX_FUTURE_SKEW_SECONDS ||
    ageSeconds > maxAgeSeconds
  ) {
    throw new Error('Chainlink Solana transmission is stale, future-dated, or unusable');
  }
  return {
    feed,
    description,
    decimals,
    roundId: roundId.toString(),
    timestamp,
    maxAgeSeconds,
    priceE8,
  };
}

function rowFromReading(reading: SolanaReading, observedAtMs: number): ForwardOnlyFeedRow {
  const { feed } = reading;
  return {
    providerId: 'chainlink',
    networkId: NETWORK_ID,
    naturalKey: feed.accountAddress,
    projection: {
      provider: 'chainlink',
      symbol: feed.alias,
      chain_id: PYTH_SOLANA_CHAIN_ID,
      address: feed.accountAddress,
      name: `Chainlink ${feed.base} / ${feed.quote} (Solana mainnet-beta)`,
      decimals: reading.decimals,
      category: feed.category,
      is_active: true,
      source: 'chainlink-reviewed-ocr2-transmissions',
      metadata: {
        base: feed.base,
        quote: feed.quote,
        description: reading.description,
        heartbeatSeconds: feed.heartbeatSeconds,
        maxAgeSeconds: reading.maxAgeSeconds,
        roundId: reading.roundId,
        accountOwner: REVIEWED_CHAINLINK_SOLANA_OWNER,
        updatedAtUtc: new Date(reading.timestamp * 1000).toISOString(),
        observedAtUtc: new Date(observedAtMs).toISOString(),
      },
    },
  };
}

export interface CollectChainlinkSolanaForwardOnlyFeedRegistryOptions {
  nowMs?: number;
}

/**
 * Collect exact Chainlink OCR2 Transmissions on Solana mainnet-beta for the
 * reviewed reserve-plan USD assets. A single bounded `getMultipleAccounts`
 * response is retained as evidence bytes; every row is verified against its
 * pinned program owner, discriminator, description, decimals and freshness.
 */
export async function collectChainlinkSolanaForwardOnlyFeedRegistrySnapshot(
  options: CollectChainlinkSolanaForwardOnlyFeedRegistryOptions = {}
): Promise<ForwardOnlyFeedSourceResult> {
  const feeds = REVIEWED_CHAINLINK_SOLANA_FEEDS;
  const startedAtMs = options.nowMs ?? Date.now();
  if (!Number.isSafeInteger(startedAtMs) || startedAtMs < 0) {
    throw new Error('Chainlink Solana collection clock is invalid');
  }
  const nowSeconds = Math.floor(startedAtMs / 1000);
  const evidence = new EvidenceBundle();
  const activeRows: ForwardOnlyFeedRow[] = [];
  const excludedCandidates: ForwardOnlyExcludedCandidate[] = [];
  const observations: Array<Omit<FeedPriceObservation, 'registryVersion'>> = [];

  let accounts: SolanaAccount[] | null = null;
  let lastError: unknown;
  const availableEndpoints = endpoints();
  for (let endpointIndex = 0; endpointIndex < availableEndpoints.length; endpointIndex += 1) {
    const endpoint = availableEndpoints[endpointIndex]!;
    try {
      const genesisParsed = await fetchBoundedJson(evidence, {
        identity: `chainlink-solana:getGenesisHash:${endpointIndex}`,
        endpoint,
        body: {
          jsonrpc: '2.0',
          id: 'insight-chainlink-solana-genesis',
          method: 'getGenesisHash',
          params: [],
        },
      });
      const genesisEnvelope = genesisParsed as { result?: unknown; error?: unknown };
      if (
        genesisEnvelope.error ||
        genesisEnvelope.result !== CHAINLINK_SOLANA_MAINNET_GENESIS_HASH
      ) {
        throw new Error('Chainlink Solana RPC endpoint is not connected to mainnet-beta');
      }
      const parsed = await fetchBoundedJson(evidence, {
        identity: `chainlink-solana:getMultipleAccounts:${endpointIndex}`,
        endpoint,
        body: {
          jsonrpc: '2.0',
          id: 'insight-chainlink-solana',
          method: 'getMultipleAccounts',
          params: [feeds.map((feed) => feed.accountAddress), { encoding: 'base64' }],
        },
      });
      const envelope = parsed as {
        result?: { value?: unknown };
        error?: unknown;
      };
      if (envelope.error || !Array.isArray(envelope.result?.value)) {
        throw new Error('Chainlink Solana RPC rejected getMultipleAccounts');
      }
      accounts = envelope.result.value as SolanaAccount[];
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!accounts || accounts.length !== feeds.length) {
    throw lastError instanceof Error
      ? lastError
      : new Error('All Chainlink Solana RPC endpoints failed');
  }

  for (let i = 0; i < feeds.length; i++) {
    const feed = feeds[i]!;
    const account = accounts[i]!;
    try {
      const reading = decodeAccount(feed, account, nowSeconds);
      const row = rowFromReading(reading, startedAtMs);
      activeRows.push(row);
      observations.push({
        providerId: 'chainlink',
        networkId: NETWORK_ID,
        naturalKey: row.naturalKey,
        symbol: feed.alias,
        source: 'chainlink-reviewed-ocr2-transmissions',
        priceE8: reading.priceE8,
        sourceTimestampMs: reading.timestamp * 1000,
        observedAtMs: startedAtMs,
        ttlMs: reading.maxAgeSeconds * 1000,
        sourceTimestampIsOracleUpdate: true,
      });
    } catch {
      excludedCandidates.push({
        providerId: 'chainlink',
        networkId: NETWORK_ID,
        naturalKey: feed.accountAddress,
        reasonCode: 'stale_or_unusable',
      });
    }
  }
  if (activeRows.length === 0) {
    throw new Error('No verifiable Chainlink Solana feed; refusing an empty source projection');
  }

  const asOfUtc = new Date(startedAtMs).toISOString();
  const sourceRevision = `feedset-${bytesToHex(
    sha256(new TextEncoder().encode(feeds.map((feed) => feed.accountAddress).join('|')))
  )}`;
  return {
    providerId: 'chainlink',
    evidence: {
      providerId: 'chainlink',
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
