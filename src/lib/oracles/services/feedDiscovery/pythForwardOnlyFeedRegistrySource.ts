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

import { EvidenceBundle, fetchBoundedJson, readBoundedBody } from './forwardOnlyEvidenceBundle';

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

function addLocalResult(evidence: EvidenceBundle, identity: string, reasonCode: string): void {
  const bytes = new TextEncoder().encode(
    JSON.stringify({ kind: 'local-probe-result', reasonCode, schemaVersion: 1 })
  );
  evidence.add(identity, 0, bytes);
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
  maxAgeSeconds: number,
  observedAtMs: number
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

interface PythReferenceInput {
  networkId: string;
  symbol: string;
  feedId: string;
  rawPrice?: string;
  exponent: number;
  publishTime: number;
  maxAgeSeconds: number;
}

/** Combine a rate and its fresh, same-network USD base without creating a price vote. */
export function derivePythUsdReference(
  rate: PythReferenceInput,
  base: PythReferenceInput | undefined,
  nowMs: number
) {
  const pair = /^([A-Z0-9]+)\/([A-Z0-9]+)\.RR$/.exec(rate.symbol.toUpperCase());
  if (
    !pair ||
    !base ||
    rate.networkId !== base.networkId ||
    base.symbol.toUpperCase() !== `${pair[2]}/USD` ||
    !Number.isSafeInteger(nowMs) ||
    nowMs < 0 ||
    nowMs > 8_640_000_000_000_000
  )
    return undefined;

  for (const input of [rate, base]) {
    if (
      !input.rawPrice ||
      !/^[1-9][0-9]{0,19}$/.test(input.rawPrice) ||
      !Number.isInteger(input.exponent) ||
      input.exponent < -30 ||
      input.exponent > 30 ||
      !Number.isSafeInteger(input.publishTime) ||
      input.publishTime <= 0 ||
      !Number.isSafeInteger(input.maxAgeSeconds) ||
      input.maxAgeSeconds <= 0 ||
      input.publishTime + input.maxAgeSeconds > 8_640_000_000_000 ||
      !/^(0x)?[0-9a-f]{64}$/i.test(input.feedId)
    )
      return undefined;
    const ageMs = nowMs - input.publishTime * 1000;
    if (ageMs < 0 || ageMs > input.maxAgeSeconds * 1000) return undefined;
  }
  const mantissa = BigInt(rate.rawPrice!) * BigInt(base.rawPrice!);
  const shift = rate.exponent + base.exponent + 8;
  const priceE8 = shift >= 0 ? mantissa * 10n ** BigInt(shift) : mantissa / 10n ** BigInt(-shift);
  if (priceE8 <= 0n || priceE8.toString().length > 78) return undefined;
  return {
    kind: 'protocol-rate-derived',
    symbol: `${pair[1]}/USD`,
    priceE8: priceE8.toString(),
    countsAsIndependentPrice: false,
    baseFeedId: base.feedId,
    rateUpdatedAtUtc: new Date(rate.publishTime * 1000).toISOString(),
    baseUpdatedAtUtc: new Date(base.publishTime * 1000).toISOString(),
    validUntilUtc: new Date(
      Math.min(rate.publishTime + rate.maxAgeSeconds, base.publishTime + base.maxAgeSeconds) * 1000
    ).toISOString(),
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

interface PythCoreReading {
  exponent: number;
  publishTime: number;
  confidenceRatio: number;
  rawPrice: string;
}

interface PythCoreBatchFeed {
  feedId: string;
  maxAgeSeconds: number;
}

interface PythCoreChainTarget {
  chainId: number;
  rpcUrl: string;
  rpcLabel: string;
  coreAddress: `0x${string}`;
}

function decodePythCorePrice(
  raw: unknown,
  nowSeconds: number,
  maxAgeSeconds: number
): PythCoreReading | null {
  if (typeof raw !== 'string' || !/^0x[0-9a-f]+$/i.test(raw)) return null;
  try {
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
      return null;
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
    return null;
  }
}

function batchResultsById(parsed: unknown, expectedLength: number): Map<string, unknown> | null {
  if (!Array.isArray(parsed) || parsed.length !== expectedLength) return null;
  const byId = new Map<string, unknown>();
  for (const item of parsed) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    if (record.jsonrpc !== '2.0' || typeof record.id !== 'string') return null;
    if (record.error != null) continue;
    if (Object.hasOwn(record, 'result')) byId.set(record.id, record.result);
  }
  return byId;
}

/**
 * One JSON-RPC batch carries eth_chainId plus every reviewed getPriceUnsafe
 * call for a chain, cutting per-run EVM requests from N+1 to one per chain.
 */
async function readPythCoreChainBatch(
  evidence: EvidenceBundle,
  target: PythCoreChainTarget,
  feeds: readonly PythCoreBatchFeed[],
  nowSeconds: number,
  signal?: AbortSignal
): Promise<{ chainAvailable: boolean; readings: Map<string, PythCoreReading> }> {
  const chainIdCall = {
    jsonrpc: '2.0',
    id: `${target.rpcLabel}:chainId`,
    method: 'eth_chainId',
    params: [],
  };
  const priceCalls = feeds.map((feed, index) => ({
    jsonrpc: '2.0',
    id: `${target.rpcLabel}:price:${index}`,
    method: 'eth_call',
    params: [
      {
        to: target.coreAddress,
        data: encodeFunctionData({
          abi: PYTH_CORE_ABI,
          functionName: 'getPriceUnsafe',
          args: [`0x${feed.feedId}` as `0x${string}`],
        }),
      },
      'latest',
    ],
  }));
  const calls = [chainIdCall, ...priceCalls];
  let parsed: unknown;
  try {
    parsed = await fetchBoundedJson(evidence, {
      identity: `${target.rpcLabel}:batch`,
      endpoint: target.rpcUrl,
      body: calls,
      timeoutMs: REQUEST_TIMEOUT_MS,
      maxBytes: MAX_RPC_BYTES,
      retry429: false,
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    addLocalResult(evidence, `${target.rpcLabel}-unavailable`, 'source_unavailable');
    return { chainAvailable: false, readings: new Map() };
  }
  const byId = batchResultsById(parsed, calls.length);
  if (!byId) {
    addLocalResult(evidence, `${target.rpcLabel}-unavailable`, 'source_unavailable');
    return { chainAvailable: false, readings: new Map() };
  }
  const chainIdHex = byId.get(chainIdCall.id);
  const chainAvailable =
    typeof chainIdHex === 'string' &&
    /^0x[0-9a-f]+$/i.test(chainIdHex) &&
    BigInt(chainIdHex) === BigInt(target.chainId);
  if (!chainAvailable) {
    addLocalResult(
      evidence,
      `${target.rpcLabel}-${chainIdHex === undefined ? 'unavailable' : 'wrong-chain'}`,
      'source_unavailable'
    );
    return { chainAvailable: false, readings: new Map() };
  }
  const readings = new Map<string, PythCoreReading>();
  for (let index = 0; index < feeds.length; index += 1) {
    const feed = feeds[index]!;
    const reading = decodePythCorePrice(
      byId.get(priceCalls[index]!.id),
      nowSeconds,
      feed.maxAgeSeconds
    );
    if (reading) readings.set(feed.feedId, reading);
  }
  return { chainAvailable: true, readings };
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
  const nowSeconds = Math.floor(collectionStartedAtMs / 1000);
  const evidence = new EvidenceBundle({ maxEvidenceBytes: MAX_EVIDENCE_BYTES });
  const activeRows: ForwardOnlyFeedRow[] = [];
  const observations: Omit<FeedPriceObservation, 'registryVersion'>[] = [];
  const excludedCandidates: ForwardOnlyExcludedCandidate[] = [];
  const referenceInputs = new Map<string, PythReferenceInput>();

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
      addLocalResult(evidence, 'solana-mainnet-rpc-unavailable', 'source_unavailable');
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
    const ageSeconds = reading ? nowSeconds - reading.publishTime : Infinity;
    if (!reading || ageSeconds < 0 || ageSeconds > reading.maxAgeSeconds) {
      excludedCandidates.push(exclusion('pyth', networkId, feedId, 'stale_or_unusable'));
      continue;
    }
    const row = solanaRow(feed, reading);
    activeRows.push(row);
    referenceInputs.set(`${networkId}:${feed.alias.toUpperCase()}`, {
      networkId,
      symbol: feed.alias,
      feedId: reading.feedId,
      rawPrice: reading.rawPrice,
      exponent: reading.exponent,
      publishTime: reading.publishTime,
      maxAgeSeconds: reading.maxAgeSeconds,
    });
    if (options.onObservations) {
      observations.push(
        priceObservation(
          row,
          reading.rawPrice,
          reading.exponent,
          reading.publishTime,
          reading.maxAgeSeconds,
          collectionStartedAtMs
        )
      );
    }
  }

  if (hyperEvmFeeds.length > 0) {
    const batchFeeds: PythCoreBatchFeed[] = hyperEvmFeeds.map((feed) => ({
      feedId: pinnedHyperEvmFeedId(feed),
      maxAgeSeconds: feed.timeDifferenceSeconds * 2,
    }));
    const hyperBatch = await readPythCoreChainBatch(
      evidence,
      {
        chainId: PYTH_HYPEREVM_CHAIN_ID,
        rpcUrl: HYPEREVM_MAINNET_RPC_URL,
        rpcLabel: 'hyperevm-mainnet-rpc',
        coreAddress: PYTH_HYPEREVM_CORE_ADDRESS,
      },
      batchFeeds,
      nowSeconds,
      options.signal
    );
    for (const feed of hyperEvmFeeds) {
      const feedId = pinnedHyperEvmFeedId(feed);
      if (!hyperBatch.chainAvailable) {
        excludedCandidates.push(exclusion('pyth', hyperNetworkId, feedId, 'source_unavailable'));
        continue;
      }
      const reading = hyperBatch.readings.get(feedId);
      if (!reading) {
        excludedCandidates.push(exclusion('pyth', hyperNetworkId, feedId, 'stale_or_unusable'));
        continue;
      }
      const row = hyperevmRow(feed, feedId, reading);
      referenceInputs.set(`${hyperNetworkId}:${feed.alias.toUpperCase()}`, {
        networkId: hyperNetworkId,
        symbol: feed.alias,
        feedId: `0x${feedId}`,
        rawPrice: reading.rawPrice,
        exponent: reading.exponent,
        publishTime: reading.publishTime,
        maxAgeSeconds: feed.timeDifferenceSeconds * 2,
      });
      activeRows.push(row);
      if (options.onObservations) {
        observations.push(
          priceObservation(
            row,
            reading.rawPrice,
            reading.exponent,
            reading.publishTime,
            feed.timeDifferenceSeconds * 2,
            collectionStartedAtMs
          )
        );
      }
    }
  }

  for (const chainId of Object.keys(PYTH_EVM_CORE_CHAINS).map(Number) as PythEvmCoreChainId[]) {
    const chain = PYTH_EVM_CORE_CHAINS[chainId];
    const chainFeeds = evmCoreFeeds.filter((feed) => feed.chainId === chainId);
    if (chainFeeds.length === 0) continue;
    const batchFeeds: PythCoreBatchFeed[] = chainFeeds.map((feed) => ({
      feedId: evmCoreFeedId(feed),
      maxAgeSeconds: feed.timeDifferenceSeconds * 2,
    }));
    const chainBatch = await readPythCoreChainBatch(
      evidence,
      {
        chainId: chain.chainId,
        rpcUrl: chain.rpcUrl,
        rpcLabel: chain.rpcLabel,
        coreAddress: chain.coreAddress,
      },
      batchFeeds,
      nowSeconds,
      options.signal
    );
    for (const feed of chainFeeds) {
      const feedId = evmCoreFeedId(feed);
      if (!chainBatch.chainAvailable) {
        excludedCandidates.push(exclusion('pyth', chain.networkId, feedId, 'source_unavailable'));
        continue;
      }
      const reading = chainBatch.readings.get(feedId);
      if (!reading) {
        excludedCandidates.push(exclusion('pyth', chain.networkId, feedId, 'stale_or_unusable'));
        continue;
      }
      const row = evmCoreRow(chain, feed, feedId, reading);
      referenceInputs.set(`${chain.networkId}:${feed.alias.toUpperCase()}`, {
        networkId: chain.networkId,
        symbol: feed.alias,
        feedId: `0x${feedId}`,
        rawPrice: reading.rawPrice,
        exponent: reading.exponent,
        publishTime: reading.publishTime,
        maxAgeSeconds: feed.timeDifferenceSeconds * 2,
      });

      activeRows.push(row);
      if (options.onObservations) {
        observations.push(
          priceObservation(
            row,
            reading.rawPrice,
            reading.exponent,
            reading.publishTime,
            feed.timeDifferenceSeconds * 2,
            collectionStartedAtMs
          )
        );
      }
    }
  }

  // Reuse only readings already collected and accepted in this run.
  const referenceTimeMs = options.nowMs ?? Date.now();
  for (const row of activeRows) {
    const symbol = row.projection.symbol;
    if (typeof symbol !== 'string') continue;
    const rate = referenceInputs.get(`${row.networkId}:${symbol.toUpperCase()}`);
    const quote = /^([A-Z0-9]+)\/([A-Z0-9]+)\.RR$/i.exec(symbol)?.[2];
    if (!rate || !quote) continue;
    const base = referenceInputs.get(`${row.networkId}:${quote.toUpperCase()}/USD`);
    const derived = derivePythUsdReference(rate, base, referenceTimeMs);
    if (derived) {
      row.projection = {
        ...row.projection,
        metadata: {
          ...(row.projection.metadata as Record<string, unknown>),
          derivedUsdReference: derived,
        },
      };
    }
  }

  if (excludedCandidates.length + activeRows.length !== pythCandidateCount) {
    throw new Error('Pyth candidate accounting does not match the reviewed feed list');
  }
  if (activeRows.length === 0) {
    throw new Error('No currently verifiable Pyth feeds; refusing an empty registry snapshot');
  }
  const asOfUtc = new Date(collectionStartedAtMs).toISOString();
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
