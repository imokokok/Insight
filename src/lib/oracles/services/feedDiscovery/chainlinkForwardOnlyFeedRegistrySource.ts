import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { decodeFunctionResult, encodeFunctionData } from 'viem';

import type { FeedPriceObservation } from '@/lib/d1/feedCadence';
import {
  REVIEWED_CHAINLINK_CHAIN_IDS,
  resolveReviewedChainlinkFeeds,
  type ReviewedChainlinkFeed,
} from '@/lib/oracles/constants/reviewedFeedCatalog';
import { CHAINLINK_RPC_CONFIG } from '@/lib/oracles/services/chainlinkDataSources/rpcConfig';
import { mapWithConcurrency } from '@/lib/utils/concurrency';

import type {
  ForwardOnlyExcludedCandidate,
  ForwardOnlyFeedRow,
  ForwardOnlyFeedSourceResult,
} from './forwardOnlyFeedSourceContract';

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RPC_BYTES = 512 * 1_024;
const MAX_EVIDENCE_BYTES = 32 * 1_024 * 1_024;
const FEED_CONCURRENCY = 3;
const MAX_429_RETRY_MS = 1_500;
/** Feeds without an official heartbeat still get a bounded 24h * 2 window. */
const DEFAULT_HEARTBEAT_SECONDS = 86_400;
const SOURCE_IDENTITY = 'chainlink.chain-rpc/reviewed-reserve-plan-feedset/aggregator-v3';

const AGGREGATOR_V3_ABI = [
  {
    type: 'function',
    name: 'description',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'string' }],
  },
  {
    type: 'function',
    name: 'decimals',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ type: 'uint8' }],
  },
  {
    type: 'function',
    name: 'latestRoundData',
    stateMutability: 'view',
    inputs: [],
    outputs: [
      { name: 'roundId', type: 'uint80' },
      { name: 'answer', type: 'int256' },
      { name: 'startedAt', type: 'uint256' },
      { name: 'updatedAt', type: 'uint256' },
      { name: 'answeredInRound', type: 'uint80' },
    ],
  },
] as const;

interface EvidenceArtifact {
  identity: string;
  status: number;
  bytes: Uint8Array;
}

class EvidenceBundle {
  private readonly artifacts: EvidenceArtifact[] = [];
  private totalBytes = 0;

  add(identity: string, status: number, bytes: Uint8Array): void {
    this.totalBytes += bytes.byteLength;
    if (!Number.isSafeInteger(this.totalBytes) || this.totalBytes > MAX_EVIDENCE_BYTES) {
      throw new Error('Chainlink evidence bundle exceeds its byte limit');
    }
    this.artifacts.push({ identity, status, bytes: Uint8Array.from(bytes) });
  }

  encode(): Uint8Array {
    const chunks: Uint8Array[] = [new TextEncoder().encode('insight-forward-only-evidence-v1\n')];
    let length = chunks[0].byteLength;
    for (const artifact of this.artifacts) {
      const header = new TextEncoder().encode(
        `${artifact.identity}\t${artifact.status}\t${artifact.bytes.byteLength}\n`
      );
      const terminator = new Uint8Array([0x0a]);
      chunks.push(header, artifact.bytes, terminator);
      length += header.byteLength + artifact.bytes.byteLength + terminator.byteLength;
    }
    if (length > MAX_EVIDENCE_BYTES) {
      throw new Error('Chainlink evidence bundle exceeds its byte limit');
    }
    const output = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      output.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return output;
  }
}

async function readBoundedBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Chainlink RPC returned an empty response body');
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    totalBytes += part.value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel();
      throw new Error('Chainlink RPC response exceeds its byte limit');
    }
    chunks.push(part.value);
  }
  const output = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function requestSignal(): AbortSignal {
  return AbortSignal.timeout(REQUEST_TIMEOUT_MS);
}

interface RpcEnvelope {
  id: string;
  result?: unknown;
  error?: unknown;
}

function parseEnvelope(parsed: unknown, expectedId: string): unknown {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Chainlink RPC returned an invalid JSON-RPC envelope');
  }
  const envelope = parsed as Record<string, unknown>;
  if (envelope.jsonrpc !== '2.0' || envelope.id !== expectedId || envelope.error != null) {
    throw new Error('Chainlink RPC rejected the feed query');
  }
  if (!Object.hasOwn(envelope, 'result')) throw new Error('Chainlink RPC result is missing');
  return envelope.result;
}

function boundedRetryDelayMs(response: Response): number {
  const retryAfter = Number(response.headers.get('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(Math.ceil(retryAfter * 1000), MAX_429_RETRY_MS);
  }
  return 400;
}

async function postJsonRpc(
  evidence: EvidenceBundle,
  identity: string,
  endpoint: string,
  body: unknown,
  expectedId: string
): Promise<unknown> {
  let response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: requestSignal(),
  });
  if (response.status === 429) {
    const delayMs = boundedRetryDelayMs(response);
    evidence.add(`${identity}:429`, response.status, new Uint8Array());
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: requestSignal(),
    });
  }
  const bytes = await readBoundedBody(response, MAX_RPC_BYTES);
  evidence.add(identity, response.status, bytes);
  if (!response.ok) throw new Error('Chainlink RPC returned a non-success response');
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error('Chainlink RPC returned invalid JSON');
  }
  return parseEnvelope(parsed, expectedId);
}

function endpointsForChain(chainId: number): readonly string[] {
  return CHAINLINK_RPC_CONFIG[chainId]?.endpoints ?? [];
}

async function callSingleWithFailover(
  evidence: EvidenceBundle,
  identity: string,
  chainId: number,
  method: string,
  params: unknown[]
): Promise<unknown> {
  const id = `insight-chainlink-${method}`;
  let lastError: unknown;
  for (const endpoint of endpointsForChain(chainId)) {
    try {
      return await postJsonRpc(
        evidence,
        identity,
        endpoint,
        { jsonrpc: '2.0', id, method, params },
        id
      );
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('All Chainlink RPCs failed');
}

/**
 * One HTTP request carries description, decimals and latestRoundData for a
 * single feed, reducing public-RPC burst pressure by 3x. Endpoints that reject
 * JSON-RPC batches fall through to individual calls on the next endpoint.
 */
async function readFeedCallsWithFailover(
  evidence: EvidenceBundle,
  identity: string,
  chainId: number,
  to: `0x${string}`
): Promise<{ description: unknown; decimals: unknown; round: unknown }> {
  const methods = ['description', 'decimals', 'latestRoundData'] as const;
  const calls = methods.map((functionName) => ({
    id: `${identity}:${functionName}`,
    jsonrpc: '2.0',
    method: 'eth_call',
    params: [{ to, data: encodeFunctionData({ abi: AGGREGATOR_V3_ABI, functionName }) }, 'latest'],
  }));
  let lastError: unknown;
  for (const endpoint of endpointsForChain(chainId)) {
    try {
      let response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(calls),
        signal: requestSignal(),
      });
      if (response.status === 429) {
        const delayMs = boundedRetryDelayMs(response);
        evidence.add(`${identity}:batch:429`, response.status, new Uint8Array());
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(calls),
          signal: requestSignal(),
        });
      }
      const bytes = await readBoundedBody(response, MAX_RPC_BYTES);
      evidence.add(`${identity}:batch`, response.status, bytes);
      if (!response.ok) throw new Error('Chainlink RPC batch returned a non-success response');
      const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (!Array.isArray(parsed) || parsed.length !== calls.length) {
        throw new Error('Chainlink RPC rejected the JSON-RPC batch');
      }
      const byId = new Map<string, unknown>();
      for (const item of parsed as RpcEnvelope[]) {
        byId.set(item.id, parseEnvelope(item, item.id));
      }
      return {
        description: byId.get(calls[0].id),
        decimals: byId.get(calls[1].id),
        round: byId.get(calls[2].id),
      };
    } catch (error) {
      lastError = error;
    }
  }
  const [description, decimals, round] = await Promise.all([
    callSingleWithFailover(
      evidence,
      `${identity}:description`,
      chainId,
      'eth_call',
      calls[0].params
    ),
    callSingleWithFailover(evidence, `${identity}:decimals`, chainId, 'eth_call', calls[1].params),
    callSingleWithFailover(
      evidence,
      `${identity}:latestRoundData`,
      chainId,
      'eth_call',
      calls[2].params
    ),
  ]);
  if (lastError) {
    // Individual fallback succeeded after batch rejection; keep going.
  }
  return { description, decimals, round };
}

function priceE8FromAnswer(answer: bigint, decimals: number): string | null {
  if (answer <= 0n || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) return null;
  const shift = decimals - 8;
  const scaled = shift >= 0 ? answer / 10n ** BigInt(shift) : answer * 10n ** BigInt(-shift);
  const text = scaled.toString();
  return /^[1-9][0-9]{0,77}$/.test(text) ? text : null;
}

interface FeedReadResult {
  feed: ReviewedChainlinkFeed;
  description: string;
  decimals: number;
  roundId: string;
  updatedAt: number;
  answeredInRound: string;
  maxAgeSeconds: number;
  priceE8: string;
}

async function readFeed(
  evidence: EvidenceBundle,
  feed: ReviewedChainlinkFeed,
  nowSeconds: number,
  maxAgeSeconds: number
): Promise<FeedReadResult | null> {
  const identity = `chainlink:${feed.chainId}:${feed.proxyAddress.toLowerCase()}`;
  try {
    const {
      description: descriptionHex,
      decimals: decimalsHex,
      round: roundHex,
    } = await readFeedCallsWithFailover(evidence, identity, feed.chainId, feed.proxyAddress);
    if (
      typeof descriptionHex !== 'string' ||
      !/^0x[0-9a-f]+$/i.test(descriptionHex) ||
      typeof decimalsHex !== 'string' ||
      !/^0x[0-9a-f]+$/i.test(decimalsHex) ||
      typeof roundHex !== 'string' ||
      !/^0x[0-9a-f]+$/i.test(roundHex)
    ) {
      throw new Error('Malformed Chainlink aggregator response bytes');
    }
    const description = decodeFunctionResult({
      abi: AGGREGATOR_V3_ABI,
      functionName: 'description',
      data: descriptionHex as `0x${string}`,
    });
    // On-chain descriptions preserve canonical casing (e.g. `cbBTC / USD`,
    // `USDe / USD`) while the catalog uppercases base symbols for indexing.
    if (description.toUpperCase() !== `${feed.symbol} / ${feed.quote}`.toUpperCase()) {
      throw new Error('Chainlink description does not match reviewed catalog identity');
    }
    const decimals = Number(
      decodeFunctionResult({
        abi: AGGREGATOR_V3_ABI,
        functionName: 'decimals',
        data: decimalsHex as `0x${string}`,
      })
    );
    if (decimals !== feed.decimals) {
      throw new Error('Chainlink decimals do not match reviewed catalog identity');
    }
    const [roundId, answer, , updatedAtBig, answeredInRound] = decodeFunctionResult({
      abi: AGGREGATOR_V3_ABI,
      functionName: 'latestRoundData',
      data: roundHex as `0x${string}`,
    });
    if (answer <= 0n || updatedAtBig <= 0n || updatedAtBig > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('Chainlink answer or update time is invalid');
    }
    const updatedAt = Number(updatedAtBig);
    const ageSeconds = nowSeconds - updatedAt;
    const priceE8 = priceE8FromAnswer(answer, decimals);
    if (!priceE8 || ageSeconds < 0 || ageSeconds > maxAgeSeconds) return null;
    return {
      feed,
      description,
      decimals,
      roundId: roundId.toString(),
      updatedAt,
      answeredInRound: answeredInRound.toString(),
      maxAgeSeconds,
      priceE8,
    };
  } catch {
    return null;
  }
}

function chainlinkRow(reading: FeedReadResult, observedAtMs: number): ForwardOnlyFeedRow {
  const { feed } = reading;
  return {
    providerId: 'chainlink',
    networkId: `evm:${feed.chainId}`,
    naturalKey: feed.proxyAddress.toLowerCase(),
    projection: {
      provider: 'chainlink',
      symbol: `${feed.symbol}/USD`,
      chain_id: feed.chainId,
      address: feed.proxyAddress,
      name: `Chainlink ${feed.symbol} / ${feed.quote} (EVM ${feed.chainId})`,
      decimals: reading.decimals,
      category: feed.category,
      is_active: true,
      source: 'chainlink-reviewed-aggregator',
      metadata: {
        base: feed.symbol,
        quote: feed.quote,
        description: reading.description,
        heartbeatSeconds: feed.heartbeat,
        maxAgeSeconds: reading.maxAgeSeconds,
        roundId: reading.roundId,
        answeredInRound: reading.answeredInRound,
        updatedAtUtc: new Date(reading.updatedAt * 1000).toISOString(),
        observedAtUtc: new Date(observedAtMs).toISOString(),
      },
    },
  };
}

function exclusion(
  chainId: number,
  naturalKey: string,
  reasonCode: string
): ForwardOnlyExcludedCandidate {
  return { providerId: 'chainlink', networkId: `evm:${chainId}`, naturalKey, reasonCode };
}

export interface CollectChainlinkForwardOnlyFeedRegistryOptions {
  nowMs?: number;
  signal?: AbortSignal;
}

/**
 * Collect exact on-chain Chainlink AggregatorV3 observations for the reviewed
 * reserve-plan feed set. Every active row is pinned by chainId + proxy address
 * plus verified description, decimals, and fresh round timestamp; every read
 * response is retained as evidence bytes for the forward-only snapshot digest.
 */
export async function collectChainlinkForwardOnlyFeedRegistrySnapshot(
  options: CollectChainlinkForwardOnlyFeedRegistryOptions = {}
): Promise<ForwardOnlyFeedSourceResult> {
  const feeds = resolveReviewedChainlinkFeeds();
  if (feeds.length === 0) {
    throw new Error('No reviewed Chainlink feed is bound to the reserve plan');
  }
  const startedAtMs = options.nowMs ?? Date.now();
  if (!Number.isSafeInteger(startedAtMs) || startedAtMs < 0) {
    throw new Error('Chainlink collection clock is invalid');
  }
  const nowSeconds = Math.floor(startedAtMs / 1000);
  const evidence = new EvidenceBundle();
  const activeRows: ForwardOnlyFeedRow[] = [];
  const excludedCandidates: ForwardOnlyExcludedCandidate[] = [];
  const observations: Array<Omit<FeedPriceObservation, 'registryVersion'>> = [];

  const byChain = new Map<number, ReviewedChainlinkFeed[]>();
  for (const feed of feeds) {
    const list = byChain.get(feed.chainId) ?? [];
    list.push(feed);
    byChain.set(feed.chainId, list);
  }

  for (const chainId of REVIEWED_CHAINLINK_CHAIN_IDS) {
    if (options.signal?.aborted) throw new Error('Chainlink collection aborted');
    const chainFeeds = byChain.get(chainId) ?? [];
    if (chainFeeds.length === 0) continue;

    let chainAvailable = false;
    try {
      const chainIdHex = await callSingleWithFailover(
        evidence,
        `chainlink:${chainId}:chainId`,
        chainId,
        'eth_chainId',
        []
      );
      chainAvailable = typeof chainIdHex === 'string' && BigInt(chainIdHex) === BigInt(chainId);
    } catch {
      chainAvailable = false;
    }
    if (!chainAvailable) {
      for (const feed of chainFeeds) {
        excludedCandidates.push(
          exclusion(chainId, feed.proxyAddress.toLowerCase(), 'source_unavailable')
        );
      }
      continue;
    }

    const readings = await mapWithConcurrency(chainFeeds, FEED_CONCURRENCY, (feed) => {
      const heartbeat = feed.heartbeat ?? DEFAULT_HEARTBEAT_SECONDS;
      const maxAgeSeconds = Math.max(heartbeat * 2, 120);
      return readFeed(evidence, feed, nowSeconds, maxAgeSeconds);
    });

    for (let i = 0; i < chainFeeds.length; i++) {
      const feed = chainFeeds[i];
      const reading = readings[i];
      if (!reading) {
        excludedCandidates.push(
          exclusion(chainId, feed.proxyAddress.toLowerCase(), 'stale_or_unusable')
        );
        continue;
      }
      const row = chainlinkRow(reading, startedAtMs);
      activeRows.push(row);
      observations.push({
        providerId: 'chainlink',
        networkId: row.networkId,
        naturalKey: row.naturalKey,
        symbol: `${feed.symbol}/USD`,
        source: 'chainlink-reviewed-aggregator',
        priceE8: reading.priceE8,
        sourceTimestampMs: reading.updatedAt * 1000,
        observedAtMs: startedAtMs,
        ttlMs: reading.maxAgeSeconds * 1000,
        sourceTimestampIsOracleUpdate: true,
      });
    }
  }

  if (activeRows.length + excludedCandidates.length !== feeds.length) {
    throw new Error('Chainlink candidate accounting does not match the reviewed feed list');
  }
  if (activeRows.length === 0) {
    throw new Error('No currently verifiable Chainlink feed; refusing an empty source projection');
  }

  const asOfUtc = new Date(startedAtMs).toISOString();
  // The provider source-data watermark is the instant the on-chain aggregator
  // state was read, not the oldest individual round timestamp (some reviewed
  // feeds legitimately have a 24h heartbeat). Each row keeps its own
  // `updatedAtUtc` and `maxAgeSeconds` metadata for per-feed freshness gating.
  const sourceCutoffUtc = asOfUtc;
  const reviewedFeedSet = feeds.map(
    (feed) => `evm:${feed.chainId}:${feed.proxyAddress.toLowerCase()}`
  );
  const sourceRevision = `feedset-${bytesToHex(
    sha256(new TextEncoder().encode(JSON.stringify(reviewedFeedSet)))
  )}`;

  return {
    providerId: 'chainlink',
    evidence: {
      providerId: 'chainlink',
      state: 'complete',
      sourceIdentity: SOURCE_IDENTITY,
      sourceRevision,
      observedAtUtc: asOfUtc,
      sourceCutoffUtc,
      candidateCount: feeds.length,
      responseBytes: evidence.encode(),
    },
    activeRows,
    excludedCandidates,
    observations,
  };
}
