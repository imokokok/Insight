import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { decodeFunctionResult, encodeFunctionData } from 'viem';

import type { FeedPriceObservation } from '@/lib/d1/feedCadence';
import {
  PYTH_EVM_CORE_CHAINS,
  PYTH_EVM_CORE_REVIEWED_FEEDS,
  type PythEvmCoreChainConfig,
  type PythEvmCoreChainId,
  type PythEvmCoreFeed,
} from '@/lib/oracles/constants/pythEvmCore';
import {
  PYTH_HYPEREVM_CHAIN_ID,
  PYTH_HYPEREVM_CORE_ADDRESS,
  PYTH_HYPEREVM_SPONSORED_FEEDS,
} from '@/lib/oracles/constants/pythHyperEvm';
import {
  PYTH_SOLANA_CHAIN_ID,
  PYTH_SOLANA_PRICE_UPDATE_OWNER_PROGRAM_ID,
  PYTH_SOLANA_PUSH_ORACLE_PROGRAM_ID,
  PYTH_SOLANA_SPONSORED_FEEDS,
} from '@/lib/oracles/constants/pythSolana';
import {
  buildForwardOnlyFeedSnapshot,
  createOmittedForwardOnlyProviderEvidence,
  FORWARD_ONLY_FEED_PROVIDER_IDS,
} from '@/lib/oracles/services/feedDiscovery/forwardOnlyFeedSourceContract';
import type {
  ForwardOnlyFeedProviderId,
  ForwardOnlyFeedRow,
  ForwardOnlyExcludedCandidate,
  ForwardOnlyFeedSnapshot,
  ForwardOnlyFeedSourceResult,
  ForwardOnlyProviderEvidence,
} from '@/lib/oracles/services/feedDiscovery/forwardOnlyFeedSourceContract';
import { PythSolanaOnChainService } from '@/lib/oracles/services/pythSolanaOnChainService';
import type { PythSolanaPriceData } from '@/lib/oracles/services/pythSolanaOnChainService';
import { scalePythValue } from '@/lib/oracles/utils/pythScaling';

const SOLANA_MAINNET_RPC_URL = 'https://api.mainnet-beta.solana.com';
const HYPEREVM_MAINNET_RPC_URL = 'https://rpc.hyperliquid.xyz/evm';
const MAX_RPC_BYTES = 2 * 1_024 * 1_024;
const MAX_EVIDENCE_BYTES = 32 * 1_024 * 1_024;
const MAX_CONFIDENCE_RATIO = 0.2;
const REQUEST_TIMEOUT_MS = 10_000;
const SOURCE_IDENTITY =
  'pyth.chain-rpc/reviewed-active-market-feedset/solana-mainnet-beta/hyperevm-999/evm-core-1-10-42161';
const DOCUMENTED_PYTH_SOLANA_ALIASES = new Set([
  'SOL/USD',
  'MSOL/USD',
  'USDC/USD',
  'USDT/USD',
  'JLP/USD',
  'JUPSOL/SOL.RR',
  'LBTC/USD',
  'JITOSOL/USD',
  'JITOSOL/SOL.RR',
  'MSOL/SOL.RR',
  'EURC/USD',
  'XAU/USD',
]);
const DOCUMENTED_PYTH_HYPEREVM_ALIASES = new Set([
  'KHYPE/HYPE.RR',
  'KHYPE/USD',
  'USDT0/USD',
  'HYPE/USD',
]);
const PINNED_HYPEREVM_FEED_IDS: Partial<
  Record<(typeof PYTH_HYPEREVM_SPONSORED_FEEDS)[number]['alias'], `0x${string}`>
> = {
  'KHYPE/HYPE.RR': '0x983b7cabc6fab548e15a5b05500da9b99c1682107b3e2ff289344116c10ac02c',
  'KHYPE/USD': '0x2837a61ae8165c018b0e406ac32b1527270e57b81f0069260afbef71b9cf8ffe',
  'USDT0/USD': '0xcfc1303ea9f083b1b4f99e1369fb9d2611f3230d5ea33a6abf2f86071c089fdc',
};

const PYTH_CORE_ABI = [
  {
    type: 'function',
    name: 'getPriceUnsafe',
    stateMutability: 'view',
    inputs: [{ name: 'id', type: 'bytes32' }],
    outputs: [
      {
        name: 'price',
        type: 'tuple',
        components: [
          { name: 'price', type: 'int64' },
          { name: 'conf', type: 'uint64' },
          { name: 'expo', type: 'int32' },
          { name: 'publishTime', type: 'uint256' },
        ],
      },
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
      throw new Error('Pyth evidence bundle exceeds its byte limit');
    }
    this.artifacts.push({ identity, status, bytes: Uint8Array.from(bytes) });
  }

  addLocalResult(identity: string, reasonCode: string): void {
    const bytes = new TextEncoder().encode(
      JSON.stringify({ kind: 'local-probe-result', reasonCode, schemaVersion: 1 })
    );
    this.add(identity, 0, bytes);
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
    if (length > MAX_EVIDENCE_BYTES) throw new Error('Pyth evidence bundle exceeds its byte limit');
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
  if (!reader) throw new Error('Pyth source returned an empty response body');
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  for (;;) {
    const part = await reader.read();
    if (part.done) break;
    totalBytes += part.value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel();
      throw new Error('Pyth source response exceeds its byte limit');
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

function requestSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function createCapturedSolanaFetcher(evidence: EvidenceBundle): typeof fetch {
  return async (input, init) => {
    const response = await fetch(input, init);
    const bytes = await readBoundedBody(response.clone(), MAX_RPC_BYTES);
    evidence.add('solana-mainnet-rpc', response.status, bytes);
    return response;
  };
}

function sha256Hex(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

function pinnedHyperEvmFeedId(feed: (typeof PYTH_HYPEREVM_SPONSORED_FEEDS)[number]): string {
  const feedId = feed.feedId ?? PINNED_HYPEREVM_FEED_IDS[feed.alias];
  if (typeof feedId !== 'string' || !/^0x[0-9a-f]{64}$/i.test(feedId)) {
    throw new Error(`Pyth HyperEVM feed ID is not pinned for ${feed.alias}`);
  }
  return feedId.slice(2).toLowerCase();
}

function pythFeedSetRevision(
  solanaFeeds: readonly (typeof PYTH_SOLANA_SPONSORED_FEEDS)[number][],
  hyperEvmFeeds: readonly (typeof PYTH_HYPEREVM_SPONSORED_FEEDS)[number][],
  evmCoreFeeds: readonly PythEvmCoreFeed[]
): string {
  const reviewedFeedSet = [
    ...solanaFeeds.map((feed) => `solana:${feed.id.toLowerCase()}`),
    ...hyperEvmFeeds.map((feed) => `hyperevm:${pinnedHyperEvmFeedId(feed)}`),
    ...evmCoreFeeds.map((feed) => {
      const chain = PYTH_EVM_CORE_CHAINS[feed.chainId];
      return `${chain.networkId}:${feed.feedId.slice(2).toLowerCase()}`;
    }),
  ].sort();
  return `feedset-${sha256Hex(new TextEncoder().encode(JSON.stringify(reviewedFeedSet)))}`;
}

function evmCoreFeedId(feed: PythEvmCoreFeed): string {
  return feed.feedId.slice(2).toLowerCase();
}

function evmCoreFeedKey(feed: PythEvmCoreFeed): string {
  const chain = PYTH_EVM_CORE_CHAINS[feed.chainId];
  return `pyth:${chain.networkId}:${evmCoreFeedId(feed)}`;
}

function exclusion(
  providerId: ForwardOnlyFeedProviderId,
  networkId: string,
  naturalKey: string,
  reasonCode: string
): ForwardOnlyExcludedCandidate {
  return { providerId, networkId, naturalKey, reasonCode };
}

function quoteCategory(alias: string): string {
  if (alias.startsWith('Equity.')) return 'equity';
  return alias.endsWith('.RR') ? 'reference-rate' : 'crypto';
}

function priceObservation(
  row: ForwardOnlyFeedRow,
  rawPrice: string | undefined,
  exponent: number,
  publishTime: number,
  maxAgeSeconds: number
): Omit<FeedPriceObservation, 'registryVersion'> {
  if (
    !rawPrice ||
    !/^[1-9][0-9]*$/.test(rawPrice) ||
    !Number.isInteger(exponent) ||
    exponent < -30 ||
    exponent > 30 ||
    typeof row.projection.symbol !== 'string' ||
    typeof row.projection.source !== 'string'
  ) {
    throw new Error('Pyth observation cannot be represented');
  }
  const shift = exponent + 8;
  const mantissa = BigInt(rawPrice);
  const scaled = shift >= 0 ? mantissa * 10n ** BigInt(shift) : mantissa / 10n ** BigInt(-shift);
  const priceE8 = scaled.toString();
  const observedAtMs = Date.now();
  const sourceTimestampMs = publishTime * 1000;
  if (
    !/^[1-9][0-9]{0,77}$/.test(priceE8) ||
    !Number.isSafeInteger(sourceTimestampMs) ||
    sourceTimestampMs > observedAtMs
  ) {
    throw new Error('Pyth observation cannot be represented');
  }
  return {
    providerId: row.providerId,
    networkId: row.networkId,
    naturalKey: row.naturalKey,
    symbol: row.projection.symbol,
    source: row.projection.source,
    priceE8,
    sourceTimestampMs,
    observedAtMs,
    ttlMs: maxAgeSeconds * 1000,
    sourceTimestampIsOracleUpdate: false,
  };
}

function solanaRow(
  feed: (typeof PYTH_SOLANA_SPONSORED_FEEDS)[number],
  price: PythSolanaPriceData
): ForwardOnlyFeedRow {
  return {
    providerId: 'pyth',
    networkId: 'solana:mainnet-beta',
    naturalKey: feed.id.toLowerCase(),
    projection: {
      provider: 'pyth',
      symbol: feed.alias,
      chain_id: PYTH_SOLANA_CHAIN_ID,
      address: price.accountAddress,
      name: `Pyth Solana ${feed.alias}`,
      decimals: Math.max(0, -price.exponent),
      category: quoteCategory(feed.alias),
      is_active: true,
      source: 'pyth-solana-sponsored-registry',
      metadata: {
        accountDataHash: price.accountDataHash,
        accountOwner: PYTH_SOLANA_PRICE_UPDATE_OWNER_PROGRAM_ID,
        accountAddress: price.accountAddress,
        feedId: price.feedId,
        observationSlot: price.observationSlot,
        postedSlot: price.postedSlot,
        pdaDerivationProgram: PYTH_SOLANA_PUSH_ORACLE_PROGRAM_ID,
        publishTimeUtc: new Date(price.publishTime * 1000).toISOString(),
        quoteType: feed.alias.endsWith('.RR') ? 'reference-rate' : 'price',
        shardId: 0,
        solanaNetwork: 'solana:mainnet-beta',
        timeDifferenceSeconds: feed.timeDifferenceSeconds,
      },
    },
  };
}

function hyperevmRow(
  feed: (typeof PYTH_HYPEREVM_SPONSORED_FEEDS)[number],
  feedId: string,
  price: { exponent: number; publishTime: number; confidenceRatio: number }
): ForwardOnlyFeedRow {
  return {
    providerId: 'pyth',
    networkId: `hyperevm:${PYTH_HYPEREVM_CHAIN_ID}`,
    naturalKey: feedId,
    projection: {
      provider: 'pyth',
      symbol: feed.alias,
      chain_id: PYTH_HYPEREVM_CHAIN_ID,
      address: PYTH_HYPEREVM_CORE_ADDRESS,
      name: `Pyth HyperEVM ${feed.alias}`,
      decimals: Math.max(0, -price.exponent),
      category: quoteCategory(feed.alias),
      is_active: true,
      source: 'pyth-hyperevm-sponsored-registry',
      metadata: {
        confidenceRatio: price.confidenceRatio,
        feedId: `0x${feedId}`,
        pythContract: PYTH_HYPEREVM_CORE_ADDRESS,
        publishTimeUtc: new Date(price.publishTime * 1000).toISOString(),
        quoteType: feed.quoteType,
        timeDifferenceSeconds: feed.timeDifferenceSeconds,
      },
    },
  };
}

function evmCoreRow(
  chain: PythEvmCoreChainConfig,
  feed: PythEvmCoreFeed,
  feedId: string,
  price: { exponent: number; publishTime: number; confidenceRatio: number }
): ForwardOnlyFeedRow {
  return {
    providerId: 'pyth',
    networkId: chain.networkId,
    naturalKey: feedId,
    projection: {
      provider: 'pyth',
      symbol: feed.alias,
      chain_id: chain.chainId,
      address: chain.coreAddress,
      name: `Pyth EVM ${chain.networkId} ${feed.alias}`,
      decimals: Math.max(0, -price.exponent),
      category: quoteCategory(feed.alias),
      is_active: true,
      source: 'pyth-evm-core-reviewed-registry',
      metadata: {
        confidenceRatio: price.confidenceRatio,
        feedId: `0x${feedId}`,
        networkId: chain.networkId,
        pythContract: chain.coreAddress,
        publishTimeUtc: new Date(price.publishTime * 1000).toISOString(),
        quoteType: feed.quoteType,
        timeDifferenceSeconds: feed.timeDifferenceSeconds,
      },
    },
  };
}

async function fetchJsonRpc(
  evidence: EvidenceBundle,
  rpcUrl: string,
  rpcLabel: string,
  method: string,
  params: unknown[],
  signal?: AbortSignal
): Promise<unknown> {
  const id = `insight-feed-${method}`;
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    signal: requestSignal(signal),
  });
  const bytes = await readBoundedBody(response, MAX_RPC_BYTES);
  evidence.add(rpcLabel, response.status, bytes);
  if (!response.ok) throw new Error(`${rpcLabel} returned a non-success response`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error(`${rpcLabel} returned invalid JSON`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${rpcLabel} returned an invalid JSON-RPC envelope`);
  }
  const envelope = parsed as Record<string, unknown>;
  if (envelope.jsonrpc !== '2.0' || envelope.id !== id || envelope.error != null) {
    throw new Error(`${rpcLabel} rejected the feed query`);
  }
  if (!Object.hasOwn(envelope, 'result')) throw new Error(`${rpcLabel} result is missing`);
  return envelope.result;
}

async function readPythCorePrice(
  evidence: EvidenceBundle,
  rpcUrl: string,
  rpcLabel: string,
  coreAddress: `0x${string}`,
  alias: string,
  feedId: string,
  nowSeconds: number,
  maxAgeSeconds: number,
  signal?: AbortSignal
): Promise<{
  exponent: number;
  publishTime: number;
  confidenceRatio: number;
  rawPrice: string;
} | null> {
  try {
    const raw = await fetchJsonRpc(
      evidence,
      rpcUrl,
      rpcLabel,
      'eth_call',
      [
        {
          to: coreAddress,
          data: encodeFunctionData({
            abi: PYTH_CORE_ABI,
            functionName: 'getPriceUnsafe',
            args: [`0x${feedId}` as `0x${string}`],
          }),
        },
        'latest',
      ],
      signal
    );
    if (typeof raw !== 'string' || !/^0x[0-9a-f]+$/i.test(raw)) {
      throw new Error(`${rpcLabel} returned malformed Pyth Core bytes`);
    }
    const decoded = decodeFunctionResult({
      abi: PYTH_CORE_ABI,
      functionName: 'getPriceUnsafe',
      data: raw as `0x${string}`,
    });
    if (
      decoded.price <= 0n ||
      decoded.publishTime <= 0n ||
      decoded.publishTime > BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      throw new Error(`Pyth ${rpcLabel} price or publish time is invalid`);
    }
    const price = scalePythValue(decoded.price, decoded.expo);
    const confidence = scalePythValue(decoded.conf, decoded.expo);
    const confidenceRatio = confidence / price;
    const publishTime = Number(decoded.publishTime);
    const ageSeconds = nowSeconds - publishTime;
    if (
      !Number.isFinite(price) ||
      price <= 0 ||
      !Number.isFinite(confidence) ||
      confidence < 0 ||
      !Number.isFinite(confidenceRatio) ||
      confidenceRatio > MAX_CONFIDENCE_RATIO ||
      ageSeconds < 0 ||
      ageSeconds > maxAgeSeconds
    ) {
      return null;
    }
    return {
      exponent: decoded.expo,
      publishTime,
      confidenceRatio,
      rawPrice: decoded.price.toString(),
    };
  } catch {
    evidence.addLocalResult(`${rpcLabel}-${alias}-unavailable`, 'source_unavailable');
    return null;
  }
}

export interface CollectPythForwardOnlyFeedRegistryOptions {
  /** Exact feed identities bound to reviewed active markets and consumers. */
  activeMarketFeedKeys: readonly string[];
  nowMs?: number;
  signal?: AbortSignal;
  onObservations?: (observations: readonly Omit<FeedPriceObservation, 'registryVersion'>[]) => void;
}

/** Collect exact Pyth evidence only for documented feeds bound to active markets. */
export async function collectPythForwardOnlyFeedRegistryEvidence(
  options: CollectPythForwardOnlyFeedRegistryOptions
): Promise<ForwardOnlyFeedSourceResult> {
  if (!options || !Array.isArray(options.activeMarketFeedKeys)) {
    throw new Error('Pyth collection requires an active-market feed-key list');
  }
  const activeMarketFeedKeys = new Set<string>();
  for (const key of options.activeMarketFeedKeys) {
    if (typeof key !== 'string' || key.trim().length === 0 || key.length > 512) {
      throw new Error('Pyth active-market feed key is invalid');
    }
    activeMarketFeedKeys.add(key);
  }
  if (activeMarketFeedKeys.size === 0) {
    throw new Error('Pyth collection is deferred until active-market and consumer bindings exist');
  }

  const solanaNetworkId = 'solana:mainnet-beta';
  const hyperNetworkId = `hyperevm:${PYTH_HYPEREVM_CHAIN_ID}`;
  const solanaFeeds = PYTH_SOLANA_SPONSORED_FEEDS.filter(
    (feed) =>
      DOCUMENTED_PYTH_SOLANA_ALIASES.has(feed.alias.toUpperCase()) &&
      activeMarketFeedKeys.has(`pyth:${solanaNetworkId}:${feed.id.toLowerCase()}`)
  );
  const hyperEvmFeeds = PYTH_HYPEREVM_SPONSORED_FEEDS.filter(
    (feed) =>
      DOCUMENTED_PYTH_HYPEREVM_ALIASES.has(feed.alias.toUpperCase()) &&
      activeMarketFeedKeys.has(`pyth:${hyperNetworkId}:${pinnedHyperEvmFeedId(feed)}`)
  );
  const evmCoreFeeds = PYTH_EVM_CORE_REVIEWED_FEEDS.filter((feed) =>
    activeMarketFeedKeys.has(evmCoreFeedKey(feed))
  );
  const pythCandidateCount = solanaFeeds.length + hyperEvmFeeds.length + evmCoreFeeds.length;
  if (pythCandidateCount === 0) {
    throw new Error('No documented Pyth feed is bound to an active market and consumer');
  }

  const collectionStartedAtMs = options.nowMs ?? Date.now();
  if (!Number.isSafeInteger(collectionStartedAtMs) || collectionStartedAtMs < 0) {
    throw new Error('Pyth collection clock is invalid');
  }
  const evidence = new EvidenceBundle();
  const activeRows: ForwardOnlyFeedRow[] = [];
  const observations: Omit<FeedPriceObservation, 'registryVersion'>[] = [];
  const excludedCandidates: ForwardOnlyExcludedCandidate[] = [];

  const solanaService = new PythSolanaOnChainService({
    endpoints: () => [SOLANA_MAINNET_RPC_URL],
    fetcher: createCapturedSolanaFetcher(evidence),
    now: () => collectionStartedAtMs,
  });
  let solanaReadings: PythSolanaPriceData[] = [];
  let solanaUnavailable = false;
  if (solanaFeeds.length > 0) {
    try {
      solanaReadings = await solanaService.getPrices(solanaFeeds, options.signal);
    } catch {
      solanaUnavailable = true;
      evidence.addLocalResult('solana-mainnet-rpc-unavailable', 'source_unavailable');
    }
  }
  const solanaById = new Map(
    solanaReadings.map((reading) => [reading.feedId.slice(2).toLowerCase(), reading])
  );
  for (const feed of solanaFeeds) {
    const networkId = solanaNetworkId;
    const feedId = feed.id.toLowerCase();
    if (solanaUnavailable) {
      excludedCandidates.push(exclusion('pyth', networkId, feedId, 'source_unavailable'));
      continue;
    }
    const reading = solanaById.get(feedId);
    const ageSeconds = reading ? Math.floor(Date.now() / 1000) - reading.publishTime : Infinity;
    if (!reading || ageSeconds < 0 || ageSeconds > reading.maxAgeSeconds) {
      excludedCandidates.push(exclusion('pyth', networkId, feedId, 'stale_or_unusable'));
      continue;
    }
    const row = solanaRow(feed, reading);
    activeRows.push(row);
    if (options.onObservations) {
      observations.push(
        priceObservation(
          row,
          reading.rawPrice,
          reading.exponent,
          reading.publishTime,
          reading.maxAgeSeconds
        )
      );
    }
  }

  let hyperEvmAvailable = false;
  if (hyperEvmFeeds.length > 0) {
    try {
      const chainId = await fetchJsonRpc(
        evidence,
        HYPEREVM_MAINNET_RPC_URL,
        'hyperevm-mainnet-rpc',
        'eth_chainId',
        [],
        options.signal
      );
      hyperEvmAvailable =
        typeof chainId === 'string' && BigInt(chainId) === BigInt(PYTH_HYPEREVM_CHAIN_ID);
      if (!hyperEvmAvailable) evidence.addLocalResult('hyperevm-wrong-chain', 'source_unavailable');
    } catch {
      evidence.addLocalResult('hyperevm-mainnet-rpc-unavailable', 'source_unavailable');
    }
  }
  for (const feed of hyperEvmFeeds) {
    const feedId = pinnedHyperEvmFeedId(feed);
    if (!hyperEvmAvailable) {
      excludedCandidates.push(exclusion('pyth', hyperNetworkId, feedId, 'source_unavailable'));
      continue;
    }
    const reading = await readPythCorePrice(
      evidence,
      HYPEREVM_MAINNET_RPC_URL,
      'hyperevm-mainnet-rpc',
      PYTH_HYPEREVM_CORE_ADDRESS,
      feed.alias,
      feedId,
      Math.floor(Date.now() / 1000),
      feed.timeDifferenceSeconds * 2,
      options.signal
    );
    if (!reading) {
      excludedCandidates.push(exclusion('pyth', hyperNetworkId, feedId, 'stale_or_unusable'));
      continue;
    }
    const row = hyperevmRow(feed, feedId, reading);
    activeRows.push(row);
    if (options.onObservations) {
      observations.push(
        priceObservation(
          row,
          reading.rawPrice,
          reading.exponent,
          reading.publishTime,
          feed.timeDifferenceSeconds * 2
        )
      );
    }
  }

  for (const chainId of Object.keys(PYTH_EVM_CORE_CHAINS).map(Number) as PythEvmCoreChainId[]) {
    const chain = PYTH_EVM_CORE_CHAINS[chainId];
    const chainFeeds = evmCoreFeeds.filter((feed) => feed.chainId === chainId);
    if (chainFeeds.length === 0) continue;
    let chainAvailable = false;
    try {
      const reportedChainId = await fetchJsonRpc(
        evidence,
        chain.rpcUrl,
        chain.rpcLabel,
        'eth_chainId',
        [],
        options.signal
      );
      chainAvailable =
        typeof reportedChainId === 'string' && BigInt(reportedChainId) === BigInt(chain.chainId);
      if (!chainAvailable) {
        evidence.addLocalResult(`${chain.rpcLabel}-wrong-chain`, 'source_unavailable');
      }
    } catch {
      evidence.addLocalResult(`${chain.rpcLabel}-unavailable`, 'source_unavailable');
    }
    for (const feed of chainFeeds) {
      const feedId = evmCoreFeedId(feed);
      if (!chainAvailable) {
        excludedCandidates.push(exclusion('pyth', chain.networkId, feedId, 'source_unavailable'));
        continue;
      }
      const reading = await readPythCorePrice(
        evidence,
        chain.rpcUrl,
        chain.rpcLabel,
        chain.coreAddress,
        feed.alias,
        feedId,
        Math.floor(Date.now() / 1000),
        feed.timeDifferenceSeconds * 2,
        options.signal
      );
      if (!reading) {
        excludedCandidates.push(exclusion('pyth', chain.networkId, feedId, 'stale_or_unusable'));
        continue;
      }
      const row = evmCoreRow(chain, feed, feedId, reading);
      activeRows.push(row);
      if (options.onObservations) {
        observations.push(
          priceObservation(
            row,
            reading.rawPrice,
            reading.exponent,
            reading.publishTime,
            feed.timeDifferenceSeconds * 2
          )
        );
      }
    }
  }

  if (excludedCandidates.length + activeRows.length !== pythCandidateCount) {
    throw new Error('Pyth candidate accounting does not match the reviewed feed list');
  }
  if (activeRows.length === 0) {
    throw new Error('No currently verifiable Pyth feeds; refusing an empty registry snapshot');
  }
  const asOfUtc = new Date(Date.now()).toISOString();
  const sourceCutoffUtc = new Date(
    Math.min(
      ...activeRows.map((row) => {
        const publishTimeUtc = row.projection.metadata as Record<string, unknown>;
        return Date.parse(String(publishTimeUtc.publishTimeUtc));
      })
    )
  ).toISOString();
  const evidenceBytes = evidence.encode();
  const pythEvidence: ForwardOnlyProviderEvidence = {
    providerId: 'pyth',
    state: 'complete',
    sourceIdentity: SOURCE_IDENTITY,
    sourceRevision: pythFeedSetRevision(solanaFeeds, hyperEvmFeeds, evmCoreFeeds),
    observedAtUtc: asOfUtc,
    sourceCutoffUtc,
    candidateCount: pythCandidateCount,
    responseBytes: evidenceBytes,
  };
  options.onObservations?.(observations);
  return {
    providerId: 'pyth',
    evidence: pythEvidence,
    activeRows,
    excludedCandidates,
    observations,
  };
}

/** Build a single-provider Pyth snapshot (kept for direct source consumers). */
export async function collectPythForwardOnlyFeedRegistrySnapshot(
  options: CollectPythForwardOnlyFeedRegistryOptions
): Promise<ForwardOnlyFeedSnapshot> {
  const result = await collectPythForwardOnlyFeedRegistryEvidence(options);
  const providerEvidence = FORWARD_ONLY_FEED_PROVIDER_IDS.map((providerId) =>
    providerId === 'pyth'
      ? result.evidence
      : createOmittedForwardOnlyProviderEvidence(providerId, 'source_not_verified')
  );
  return buildForwardOnlyFeedSnapshot({
    asOfUtc: result.evidence.observedAtUtc as string,
    providers: providerEvidence,
    activeRows: result.activeRows,
    excludedCandidates: result.excludedCandidates,
    maxActiveRows: 10_000,
    maxExcludedCandidates: 10_000,
    maxEvidenceBytes: MAX_EVIDENCE_BYTES,
    maxCanonicalPayloadBytes: 16 * 1_024 * 1_024,
  });
}

/**
 * Resolve exact active-market feed keys from the reviewed Pyth sponsored
 * catalogue. Every key carries a canonical Pyth Core feed ID, so no ticker is
 * ever inferred into an active-market binding. The alias allowlists are limited
 * to assets in the three supported scenarios (lending, perps, DEX swap) and
 * their documented reference benchmarks.
 */
export function resolveReviewedPythActiveMarketFeedKeys(): readonly string[] {
  const keys: string[] = [];
  for (const feed of PYTH_SOLANA_SPONSORED_FEEDS) {
    if (!DOCUMENTED_PYTH_SOLANA_ALIASES.has(feed.alias.toUpperCase())) continue;
    keys.push(`pyth:solana:mainnet-beta:${feed.id.toLowerCase()}`);
  }
  const hyperNetworkId = `hyperevm:${PYTH_HYPEREVM_CHAIN_ID}`;
  for (const feed of PYTH_HYPEREVM_SPONSORED_FEEDS) {
    if (!DOCUMENTED_PYTH_HYPEREVM_ALIASES.has(feed.alias.toUpperCase())) continue;
    keys.push(`pyth:${hyperNetworkId}:${pinnedHyperEvmFeedId(feed)}`);
  }
  for (const feed of PYTH_EVM_CORE_REVIEWED_FEEDS) {
    keys.push(evmCoreFeedKey(feed));
  }
  return keys;
}
