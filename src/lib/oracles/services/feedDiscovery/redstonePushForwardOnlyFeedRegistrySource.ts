import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';

import type { FeedPriceObservation } from '@/lib/d1/feedCadence';
import {
  REVIEWED_REDSTONE_PUSH_FEEDS,
  redstonePushMaxAgeSeconds,
  redstonePushProjectedSymbol,
  type ReviewedRedstonePushFeed,
} from '@/lib/oracles/constants/reviewedRedstonePushFeedCatalog';
import {
  parseRedstonePushRawReading,
  REDSTONE_PUSH_AGGREGATOR_SELECTORS,
  redstonePushRpcEndpoints,
} from '@/lib/oracles/services/redstonePushOnChain';

import { EvidenceBundle, fetchBoundedJson } from './forwardOnlyEvidenceBundle';

import type {
  ForwardOnlyExcludedCandidate,
  ForwardOnlyFeedRow,
  ForwardOnlyFeedSourceResult,
} from './forwardOnlyFeedSourceContract';

const SOURCE_IDENTITY = 'redstone.push-evm-rpc/reviewed-reserve-plan-feedset/aggregator-v3';
const MAX_RPC_ENDPOINTS_PER_CHAIN = 4;

interface RpcBatchResponse {
  id?: unknown;
  result?: unknown;
  error?: unknown;
}

function isChainIdResult(result: unknown, chainId: number): boolean {
  if (typeof result !== 'string') return false;
  try {
    return BigInt(result) === BigInt(chainId);
  } catch {
    return false;
  }
}

function feedSource(feed: ReviewedRedstonePushFeed): string {
  return feed.quoteType === 'price'
    ? 'redstone-push-reviewed-aggregator'
    : 'redstone-push-reviewed-rate-aggregator';
}

function feedNetworkId(feed: ReviewedRedstonePushFeed): string {
  return `evm:${feed.chainId}`;
}

function feedNaturalKey(feed: ReviewedRedstonePushFeed): string {
  return feed.address.toLowerCase();
}

function hasCompleteReading(results: Map<string, RpcBatchResponse>, key: string): boolean {
  return (['description', 'decimals', 'latestRoundData'] as const).every((field) =>
    results.has(`${key}:${field}`)
  );
}

function excludedFor(
  feed: ReviewedRedstonePushFeed,
  reasonCode: 'source_unavailable' | 'stale_or_unusable'
): ForwardOnlyExcludedCandidate {
  return {
    providerId: 'redstone',
    networkId: feedNetworkId(feed),
    naturalKey: feedNaturalKey(feed),
    reasonCode,
  };
}

/**
 * Collect reviewed RedStone Push on-chain AggregatorV3 feeds. Every chain is
 * read with one bounded JSON-RPC batch (eth_chainId + description + decimals +
 * latestRoundData for each pinned aggregator); the exact response bytes are
 * retained as evidence and every active row is derived from those bytes.
 */
export async function collectRedstonePushForwardOnlyFeedRegistrySnapshot(
  options: { nowMs?: number } = {}
): Promise<ForwardOnlyFeedSourceResult> {
  const startedAtMs = options.nowMs ?? Date.now();
  if (!Number.isSafeInteger(startedAtMs) || startedAtMs < 0) {
    throw new Error('RedStone Push collection clock is invalid');
  }
  const nowSeconds = Math.floor(startedAtMs / 1000);
  const evidence = new EvidenceBundle();
  const byChain = new Map<number, ReviewedRedstonePushFeed[]>();
  for (const feed of REVIEWED_REDSTONE_PUSH_FEEDS) {
    const list = byChain.get(feed.chainId) ?? [];
    list.push(feed);
    byChain.set(feed.chainId, list);
  }

  const activeRows: ForwardOnlyFeedRow[] = [];
  const excludedCandidates: ForwardOnlyExcludedCandidate[] = [];
  const observations: Array<Omit<FeedPriceObservation, 'registryVersion'>> = [];

  for (const chainId of [...byChain.keys()].sort((left, right) => left - right)) {
    const chainFeeds = byChain.get(chainId) ?? [];
    if (chainFeeds.length === 0) continue;
    const calls = [
      { jsonrpc: '2.0', id: 'chainId', method: 'eth_chainId', params: [] },
      ...chainFeeds.flatMap((feed) => {
        const key = feedNaturalKey(feed);
        return [
          {
            jsonrpc: '2.0',
            id: `${key}:description`,
            method: 'eth_call',
            params: [
              { to: feed.address, data: REDSTONE_PUSH_AGGREGATOR_SELECTORS.description },
              'latest',
            ],
          },
          {
            jsonrpc: '2.0',
            id: `${key}:decimals`,
            method: 'eth_call',
            params: [
              { to: feed.address, data: REDSTONE_PUSH_AGGREGATOR_SELECTORS.decimals },
              'latest',
            ],
          },
          {
            jsonrpc: '2.0',
            id: `${key}:latestRoundData`,
            method: 'eth_call',
            params: [
              { to: feed.address, data: REDSTONE_PUSH_AGGREGATOR_SELECTORS.latestRoundData },
              'latest',
            ],
          },
        ];
      }),
    ];

    // Public endpoints can accept a batch's eth_chainId yet rate-limit
    // individual eth_call items (e.g. "25/second request limit reached").
    // Accumulate usable per-feed results across reviewed endpoints until every
    // feed has a complete identity + latestRoundData triple, so a partial
    // batch failure never turns a healthy feed into a false exclusion.
    const merged = new Map<string, RpcBatchResponse>();
    let chainVerified = false;
    const endpoints = redstonePushRpcEndpoints(chainId).slice(0, MAX_RPC_ENDPOINTS_PER_CHAIN);
    for (let attempt = 0; attempt < endpoints.length; attempt++) {
      try {
        const parsed = await fetchBoundedJson(evidence, {
          identity: `redstone:${chainId}:batch:${attempt}`,
          endpoint: endpoints[attempt]!,
          body: calls,
        });
        if (!Array.isArray(parsed)) continue;
        const map = new Map<string, RpcBatchResponse>();
        for (const item of parsed as RpcBatchResponse[]) {
          if (typeof item?.id === 'string') map.set(item.id, item);
        }
        const chainIdItem = map.get('chainId');
        if (!chainIdItem || chainIdItem.error != null) continue;
        if (!isChainIdResult(chainIdItem.result, chainId)) continue;
        chainVerified = true;
        for (const feed of chainFeeds) {
          const key = feedNaturalKey(feed);
          for (const field of ['description', 'decimals', 'latestRoundData'] as const) {
            const id = `${key}:${field}`;
            if (merged.has(id)) continue;
            const item = map.get(id);
            if (item && item.error == null && typeof item.result === 'string') {
              merged.set(id, item);
            }
          }
        }
        if (chainFeeds.every((feed) => hasCompleteReading(merged, feedNaturalKey(feed)))) break;
      } catch {
        // Try the next reviewed endpoint; per-feed exclusions are recorded if
        // every endpoint fails.
      }
    }

    if (!chainVerified) {
      for (const feed of chainFeeds) {
        excludedCandidates.push(excludedFor(feed, 'source_unavailable'));
      }
      continue;
    }

    for (const feed of chainFeeds) {
      const key = feedNaturalKey(feed);
      const description = merged.get(`${key}:description`);
      const decimals = merged.get(`${key}:decimals`);
      const latest = merged.get(`${key}:latestRoundData`);
      if (
        !description ||
        !decimals ||
        !latest ||
        description.error != null ||
        decimals.error != null ||
        latest.error != null ||
        typeof description.result !== 'string' ||
        typeof decimals.result !== 'string' ||
        typeof latest.result !== 'string'
      ) {
        excludedCandidates.push(excludedFor(feed, 'stale_or_unusable'));
        continue;
      }
      const reading = parseRedstonePushRawReading(
        feed,
        {
          descriptionResult: description.result,
          decimalsResult: decimals.result,
          latestRoundDataResult: latest.result,
        },
        nowSeconds
      );
      if (!reading) {
        excludedCandidates.push(excludedFor(feed, 'stale_or_unusable'));
        continue;
      }

      const symbol = redstonePushProjectedSymbol(feed);
      const source = feedSource(feed);
      const networkId = feedNetworkId(feed);
      const naturalKey = key;
      const maxAgeSeconds = redstonePushMaxAgeSeconds(feed);
      activeRows.push({
        providerId: 'redstone',
        networkId,
        naturalKey,
        projection: {
          provider: 'redstone',
          symbol,
          // RedStone Push prices are asset-level; deployment chain is kept in
          // metadata/networkId while the row matches the chain-agnostic rule.
          chain_id: 0,
          address: naturalKey,
          name: `RedStone Push ${feed.feedName} (EVM ${feed.chainId})`,
          decimals: 8,
          category: feed.category,
          is_active: true,
          source,
          metadata: {
            base: feed.base,
            quote: feed.quote,
            quoteType: feed.quoteType,
            feedName: feed.feedName,
            description: feed.expectedDescription,
            feedType: feed.feedName.includes('_FUNDAMENTAL') ? 'fundamental' : 'market',
            deploymentChainId: feed.chainId,
            contractAddress: naturalKey,
            heartbeatSeconds: feed.heartbeatSeconds,
            maxAgeSeconds,
            method: 'aggregator-v3-latestRoundData',
            updatedAtUtc: new Date(reading.timestampMs).toISOString(),
            observedAtUtc: new Date(startedAtMs).toISOString(),
          },
        },
      });
      observations.push({
        providerId: 'redstone',
        networkId,
        naturalKey,
        symbol,
        source,
        priceE8: reading.priceE8,
        sourceTimestampMs: reading.timestampMs,
        observedAtMs: startedAtMs,
        ttlMs: maxAgeSeconds * 1000,
        sourceTimestampIsOracleUpdate: true,
      });
    }
  }

  if (activeRows.length + excludedCandidates.length !== REVIEWED_REDSTONE_PUSH_FEEDS.length) {
    throw new Error('RedStone Push candidate accounting does not match the reviewed feed list');
  }
  if (activeRows.length === 0) {
    throw new Error(
      'No currently verifiable RedStone Push feed; refusing an empty source projection'
    );
  }

  const asOfUtc = new Date(startedAtMs).toISOString();
  const reviewedFeedSet = REVIEWED_REDSTONE_PUSH_FEEDS.map(
    (feed) => `evm:${feed.chainId}:${feedNaturalKey(feed)}`
  );
  const sourceRevision = `feedset-${bytesToHex(
    sha256(new TextEncoder().encode(JSON.stringify(reviewedFeedSet)))
  )}`;
  return {
    providerId: 'redstone',
    evidence: {
      providerId: 'redstone',
      state: 'complete',
      sourceIdentity: SOURCE_IDENTITY,
      sourceRevision,
      observedAtUtc: asOfUtc,
      sourceCutoffUtc: asOfUtc,
      candidateCount: REVIEWED_REDSTONE_PUSH_FEEDS.length,
      responseBytes: evidence.encode(),
    },
    activeRows,
    excludedCandidates,
    observations,
  };
}
