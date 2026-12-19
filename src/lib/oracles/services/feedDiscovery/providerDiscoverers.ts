import { resolveOracleFeedBlockchain } from '@/lib/oracles/utils/feedChain';
import { type OracleFeedInsert } from '@/lib/supabase/queries';
import { mapWithConcurrency } from '@/lib/utils/concurrency';
import { createLogger } from '@/lib/utils/logger';
import { Blockchain, type OracleProvider } from '@/types/oracle';

import {
  BAND_MAX_FUTURE_SKEW_SECONDS,
  BAND_PRICE_DECIMALS,
  BAND_V3_API_BASE_URL,
  parseBandSignalId,
} from '../../constants/bandConstants';
import { getAllCatalogFeeds } from '../../constants/chainlinkCatalogLoader';
import { BLOCKCHAIN_TO_CHAIN_ID } from '../../constants/chainMapping';
import { getAllSupportedSymbols } from '../../constants/supportedSymbols';
import { isUsdDenominatedFeedSymbol } from '../../utils/oracleDataUtils';
import {
  collectProviderSeedFeeds,
  type BandPageEvidence,
  type FeedSourceCompleteness,
  type ProviderSeedCollection,
  type SeedFeedProvider,
} from '../feedSyncService';
import {
  fetchRedStoneFeedCatalogue,
  fetchRedStoneFeedCatalogueWithPartition,
  REDSTONE_DATA_SERVICE_ID,
} from '../redstoneGateway';
import { getReflectorDataService } from '../reflectorDataService';
import { getSupraDataService } from '../supraDataService';
import { WINKLINK_PRICE_FEEDS } from '../winklinkRealDataService';

import {
  CHAINLINK_ADDRESSES_URL,
  CHAINLINK_RDD_BY_CHAIN,
  parseChainlinkAddressPage,
  parseChainlinkDirectory,
  parseSupraPairPage,
} from './catalogSources';
import { decodeFlareFeedId, inferCategory } from './discoveryHelpers';
import {
  collectReviewedSupportedProviderFeedCollectionWithAdapters,
  verifyReviewedSupportedManifest,
  type ProviderFeedManifestObservedSourceEvidence,
  type ReviewedSupportedProviderFeedManifest,
  type ReviewedSupportedProviderFeedCollectionResult,
} from './providerFeedManifest';

import type { DiscoveryResult } from './discoveryTypes';

export {
  buildReviewedSupportedManifest,
  REVIEWED_SUPPORTED_MANIFEST_SCOPE,
  verifyReviewedSupportedManifest,
} from './providerFeedManifest';
export type {
  ProviderFeedManifestEntry,
  ProviderFeedManifestObservedSourceEvidence,
  ProviderFeedManifestReviewProvenance,
  ProviderFeedManifestSnapshot,
  ProviderFeedManifestSource,
  ProviderFeedManifestUpstreamProof,
  ProviderManifestStatus,
  ReviewedProviderFeedCollectionSummary,
  ReviewedSupportedProviderFeedManifest,
  ReviewedSupportedProviderFeedManifestInput,
  ReviewedSupportedProviderFeedCollectionResult,
} from './providerFeedManifest';

const logger = createLogger('FeedDiscoveryService');

export const PROVIDER_FEED_COLLECTION_PLAN = [
  { provider: 'chainlink', mode: 'discover' },
  { provider: 'pyth', mode: 'seed' },
  { provider: 'stork', mode: 'seed' },
  { provider: 'supra', mode: 'seed' },
  { provider: 'dia', mode: 'discover' },
  { provider: 'redstone', mode: 'discover' },
  { provider: 'api3', mode: 'discover' },
  { provider: 'winklink', mode: 'discover' },
  { provider: 'twap', mode: 'seed' },
  { provider: 'twap-token', mode: 'seed' },
  { provider: 'reflector', mode: 'discover' },
  { provider: 'flare', mode: 'discover' },
  { provider: 'band', mode: 'discover' },
] as const;

export type ProviderFeedCollectionSummary = {
  provider: string;
  mode: 'discover' | 'seed';
  discovered: number;
  validated: number;
  liveVerified: number | null;
};

export type ProviderFeedCollectionResult =
  | {
      complete: true;
      feeds: OracleFeedInsert[];
      providers: ProviderFeedCollectionSummary[];
      errors: [];
    }
  | {
      complete: false;
      feeds: [];
      providers: ProviderFeedCollectionSummary[];
      errors: string[];
    };

export interface ProviderFeedVerificationResult {
  /** Feeds that passed the caller's real provider-specific live probe. */
  verified: OracleFeedInsert[];
  /** Number of candidates whose live verification failed. */
  failedCount: number;
}

export type ProviderSourceCompleteness = FeedSourceCompleteness;

export type ProviderDiscoveryResult = DiscoveryResult & {
  sourceCompleteness?: ProviderSourceCompleteness;
  upstreamSnapshotEvidence?: ProviderFeedManifestObservedSourceEvidence[];
};

function markDiscoverySourceUnverified(result: ProviderDiscoveryResult): ProviderDiscoveryResult {
  if (result.sourceCompleteness) return result;
  const candidateCount = Math.max(result.discovered, result.feeds.length);
  return {
    ...result,
    sourceCompleteness: {
      status: 'unverified',
      candidateCount,
      acceptedCount: result.feeds.length,
      rejectedCount: candidateCount - result.feeds.length,
      rejectionReasons: [],
      reason:
        'No documented upstream total or complete-pagination proof is available for this source',
    },
  };
}

export type ProviderFeedVerifier = (
  provider: string,
  feeds: readonly OracleFeedInsert[]
) => Promise<ProviderFeedVerificationResult>;

export interface CollectCompleteProviderFeedCollectionOptions {
  /** Override for deterministic tests; production defaults to live provider probes. */
  verifyDiscoveredFeeds?: ProviderFeedVerifier;
  /** Dependency seams keep the coordinator testable without network calls. */
  collectSeedFeeds?: (provider: SeedFeedProvider) => Promise<ProviderSeedCollection>;
  discoverFeeds?: (provider: string) => Promise<ProviderDiscoveryResult>;
}

export interface CollectReviewedSupportedProviderFeedCollectionOptions extends CollectCompleteProviderFeedCollectionOptions {
  reviewedManifest: unknown;
}

export type CanonicalProviderFeedValidation =
  | { complete: true; feeds: OracleFeedInsert[]; errors: [] }
  | { complete: false; feeds: []; errors: string[] };

export type ReviewedSupportedProviderFeedValidation =
  | {
      complete: true;
      feeds: OracleFeedInsert[];
      manifest: ReviewedSupportedProviderFeedManifest;
      canonicalManifestJson: string;
      errors: [];
    }
  | { complete: false; feeds: []; errors: string[] };

function isProviderSnapshotEvidence(
  value: unknown
): value is ProviderFeedManifestObservedSourceEvidence {
  if (!value || typeof value !== 'object') return false;
  const evidence = value as Record<string, unknown>;
  const proof = evidence.proof;
  if (!proof || typeof proof !== 'object') return false;
  const snapshot = (proof as Record<string, unknown>).snapshot;
  if (!snapshot || typeof snapshot !== 'object') return false;
  const proofRecord = proof as Record<string, unknown>;
  const snapshotRecord = snapshot as Record<string, unknown>;
  return (
    typeof evidence.provider === 'string' &&
    Number.isSafeInteger(evidence.chainId) &&
    typeof proofRecord.kind === 'string' &&
    typeof snapshotRecord.kind === 'string' &&
    Number.isSafeInteger(snapshotRecord.height) &&
    typeof snapshotRecord.hash === 'string' &&
    Array.isArray(proofRecord.expectedIdentities) &&
    proofRecord.expectedIdentities.every((identity) => typeof identity === 'string') &&
    Array.isArray(proofRecord.observedIdentities) &&
    proofRecord.observedIdentities.every((identity) => typeof identity === 'string')
  );
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function canonicalizeJson(value: unknown, path: string, ancestors: WeakSet<object>): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${path} contains a non-finite number`);
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value !== 'object') throw new Error(`${path} is not JSON-canonicalizable`);
  if (ancestors.has(value)) throw new Error(`${path} contains a circular value`);
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((entry, index) => canonicalizeJson(entry, `${path}[${index}]`, ancestors));
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error(`${path} contains a non-plain object`);
    }
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort(compareText)
        .map((key) => [key, canonicalizeJson(record[key], `${path}.${key}`, ancestors)])
    );
  } finally {
    ancestors.delete(value);
  }
}

function normalizeProviderFeed(feed: OracleFeedInsert, index: number): OracleFeedInsert {
  const label = `feeds[${index}]`;
  for (const [key, value] of Object.entries({
    provider: feed.provider,
    symbol: feed.symbol,
    address: feed.address,
    name: feed.name,
    category: feed.category,
  })) {
    if (typeof value !== 'string' || !value || value.trim() !== value) {
      throw new Error(`${label}.${key} must be a non-empty canonical string`);
    }
  }
  if (feed.provider !== feed.provider.toLowerCase()) {
    throw new Error(`${label}.provider must use its canonical lowercase spelling`);
  }
  if (!Number.isSafeInteger(feed.chain_id) || feed.chain_id < 0) {
    throw new Error(`${label}.chain_id must be a non-negative safe integer`);
  }
  if (!Number.isSafeInteger(feed.decimals) || feed.decimals < 0 || feed.decimals > 255) {
    throw new Error(`${label}.decimals must be an integer from 0 through 255`);
  }
  if (feed.is_active !== undefined && typeof feed.is_active !== 'boolean') {
    throw new Error(`${label}.is_active must be boolean when present`);
  }
  if (feed.source !== undefined && (!feed.source || feed.source.trim() !== feed.source)) {
    throw new Error(`${label}.source must be a non-empty canonical string when present`);
  }

  const normalized: OracleFeedInsert = {
    provider: feed.provider,
    symbol: feed.symbol,
    chain_id: feed.chain_id,
    address: feed.address,
    name: feed.name,
    decimals: feed.decimals,
    category: feed.category,
  };
  if (feed.is_active !== undefined) normalized.is_active = feed.is_active;
  if (feed.source !== undefined) normalized.source = feed.source;
  if (feed.metadata === null) normalized.metadata = null;
  else if (feed.metadata !== undefined) {
    normalized.metadata = canonicalizeJson(
      feed.metadata,
      `${label}.metadata`,
      new WeakSet()
    ) as Record<string, unknown>;
  }
  return normalized;
}

function compareFeeds(left: OracleFeedInsert, right: OracleFeedInsert): number {
  return (
    compareText(left.provider, right.provider) ||
    left.chain_id - right.chain_id ||
    compareText(left.symbol.toUpperCase(), right.symbol.toUpperCase()) ||
    compareText(left.symbol, right.symbol)
  );
}

function feedIdentity(feed: OracleFeedInsert): string {
  return JSON.stringify([feed.provider, feed.symbol.toUpperCase(), feed.chain_id]);
}

function canonicalizeFeedRows(
  provider: string,
  feeds: readonly OracleFeedInsert[],
  discovered: number
): CanonicalProviderFeedValidation {
  const errors: string[] = [];
  if (!Number.isSafeInteger(discovered) || discovered < 0) {
    errors.push(`${provider} discovery count is invalid`);
  }
  if (discovered !== feeds.length) {
    errors.push(`${provider} source count does not match its feed rows`);
  }

  let normalized: OracleFeedInsert[] = [];
  try {
    normalized = feeds.map(normalizeProviderFeed);
    for (const feed of normalized) {
      if (feed.provider !== provider) {
        errors.push(`${provider} source returned a ${feed.provider} feed`);
      }
    }
    const identities = new Set<string>();
    for (const feed of normalized) {
      const identity = feedIdentity(feed);
      if (identities.has(identity))
        errors.push(`${provider} source returned duplicate feed identities`);
      identities.add(identity);
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  if (errors.length > 0) return { complete: false, feeds: [], errors };
  normalized.sort(compareFeeds);
  return { complete: true, feeds: normalized, errors: [] };
}

function hasCompleteBandPaginationProof(completeness: FeedSourceCompleteness): boolean {
  if (
    completeness.status !== 'verified' ||
    !completeness.evidence ||
    typeof completeness.evidence !== 'object' ||
    completeness.evidence.kind !== 'band-v3-pagination' ||
    !Number.isSafeInteger(completeness.evidence.currentFeedsCount) ||
    completeness.evidence.currentFeedsCount < completeness.candidateCount ||
    !Array.isArray(completeness.evidence.allPricesPages)
  ) {
    return false;
  }
  const isCompletePageChain = (pages: readonly BandPageEvidence[]): boolean => {
    if (
      pages.length === 0 ||
      pages.length > BAND_MAX_PAGES ||
      !pages[0] ||
      typeof pages[0] !== 'object' ||
      pages[0].requestedKey !== null
    ) {
      return false;
    }
    const total = pages[0].reportedTotal;
    if (!Number.isSafeInteger(total) || total < 0) return false;
    let read = 0;
    const seenKeys = new Set<string>();
    for (let index = 0; index < pages.length; index += 1) {
      const page = pages[index];
      if (
        !page ||
        typeof page !== 'object' ||
        page.reportedTotal !== total ||
        !Number.isSafeInteger(page.rowCount) ||
        page.rowCount < 0 ||
        page.rowCount > BAND_PAGE_SIZE
      ) {
        return false;
      }
      read += page.rowCount;
      const isLastPage = index === pages.length - 1;
      if (isLastPage) {
        if (page.nextKey !== null) return false;
      } else {
        const nextPage = pages[index + 1];
        if (
          typeof page.nextKey !== 'string' ||
          page.nextKey.length === 0 ||
          seenKeys.has(page.nextKey) ||
          !nextPage ||
          typeof nextPage !== 'object' ||
          nextPage.requestedKey !== page.nextKey
        ) {
          return false;
        }
        seenKeys.add(page.nextKey);
      }
    }
    return read === total;
  };
  return isCompletePageChain(completeness.evidence.allPricesPages);
}

function hasRecognizedSourceCompleteness(
  provider: string,
  completeness: FeedSourceCompleteness
): boolean {
  return (
    completeness.status === 'verified' &&
    provider === 'band' &&
    hasCompleteBandPaginationProof(completeness)
  );
}

function getSourceCompletenessFailure(
  provider: string,
  completeness: FeedSourceCompleteness | undefined
): string | null {
  if (!completeness || typeof completeness !== 'object') {
    return `${provider} source completeness is unverified: no upstream total or complete-page evidence was provided`;
  }
  if (completeness.status === 'unverified') {
    return `${provider} source completeness is unverified: ${completeness.reason}`;
  }
  return hasRecognizedSourceCompleteness(provider, completeness)
    ? null
    : `${provider} supplied no recognized upstream completeness proof`;
}

function getSeedCollectionErrors(provider: string, seed: ProviderSeedCollection): string[] {
  const errors = [...seed.errors];
  const completenessFailure = getSourceCompletenessFailure(provider, seed.sourceCompleteness);
  if (completenessFailure) errors.push(completenessFailure);
  if (!seed.complete || seed.discovered !== seed.feeds.length) {
    errors.push(`${provider} seed source did not return a complete collection`);
  }
  return errors;
}

/** Validate and deterministically order one provider's discovered source result. */
export function validateAndCanonicalizeProviderFeeds(
  result: ProviderDiscoveryResult
): CanonicalProviderFeedValidation {
  if (!result || typeof result.provider !== 'string' || !result.provider) {
    return { complete: false, feeds: [], errors: ['Provider result has no provider name'] };
  }
  const sourceFeeds = Array.isArray(result.feeds) ? result.feeds : [];
  const sourceErrors = Array.isArray(result.errors)
    ? result.errors.filter((error): error is string => typeof error === 'string')
    : ['Provider result errors must be an array'];
  const checked = canonicalizeFeedRows(result.provider, sourceFeeds, result.discovered);
  const errors = [...sourceErrors, ...checked.errors];
  const completeness = result.sourceCompleteness;
  if (!completeness || typeof completeness !== 'object') {
    errors.push(
      `${result.provider} source completeness is unverified: no upstream total or complete-page evidence was provided`
    );
  } else {
    if (
      !Number.isSafeInteger(completeness.candidateCount) ||
      completeness.candidateCount < 0 ||
      !Number.isSafeInteger(completeness.acceptedCount) ||
      completeness.acceptedCount < 0 ||
      !Number.isSafeInteger(completeness.rejectedCount) ||
      completeness.rejectedCount < 0 ||
      !Array.isArray(completeness.rejectionReasons) ||
      completeness.rejectionReasons.some((reason) => typeof reason !== 'string')
    ) {
      errors.push(`${result.provider} source completeness metadata is invalid`);
    } else {
      if (
        completeness.candidateCount !== completeness.acceptedCount + completeness.rejectedCount ||
        completeness.acceptedCount !== sourceFeeds.length
      ) {
        errors.push(
          `${result.provider} source candidate accounting does not match accepted and rejected rows`
        );
      }
      if (completeness.rejectedCount > 0) {
        errors.push(
          ...completeness.rejectionReasons.map(
            (reason) => `${result.provider} source rejected a candidate: ${reason}`
          )
        );
        if (completeness.rejectionReasons.length === 0) {
          errors.push(
            `${result.provider} source rejected ${completeness.rejectedCount} candidate(s)`
          );
        }
      }
      if (completeness.status === 'verified' && completeness.rejectionReasons.length > 0) {
        errors.push(`${result.provider} verified source includes candidate rejection reasons`);
      }
      const completenessFailure = getSourceCompletenessFailure(result.provider, completeness);
      if (completenessFailure) errors.push(completenessFailure);
    }
  }
  if (errors.length > 0 || !checked.complete) {
    return {
      complete: false,
      feeds: [],
      errors: errors.length > 0 ? errors : ['Invalid provider result'],
    };
  }
  return checked;
}

/**
 * Validate a finite reviewed feed set independently of provider-wide coverage.
 * `reviewed_subset` makes no upstream-fullness claim; `unverified` rows fail
 * closed. The published rows must exactly match the manifest identities.
 */
export function validateProviderFeedsAgainstReviewedManifest(
  feeds: readonly OracleFeedInsert[],
  rawManifest: unknown,
  upstreamSnapshotEvidence: readonly ProviderFeedManifestObservedSourceEvidence[] = []
): ReviewedSupportedProviderFeedValidation {
  const verified = verifyReviewedSupportedManifest(rawManifest);
  if (!verified.complete) return { complete: false, feeds: [], errors: verified.errors };
  const errors: string[] = [];
  if (!Array.isArray(feeds)) {
    return { complete: false, feeds: [], errors: ['Provider feeds must be an array'] };
  }
  if (!Array.isArray(upstreamSnapshotEvidence)) {
    return { complete: false, feeds: [], errors: ['Upstream snapshot evidence must be an array'] };
  }
  const validSnapshotEvidence = upstreamSnapshotEvidence.filter(isProviderSnapshotEvidence);
  if (validSnapshotEvidence.length !== upstreamSnapshotEvidence.length) {
    errors.push('Upstream snapshot evidence contains an invalid record');
  }

  const unverifiedSources = verified.manifest.sources.filter(
    (source) => source.status === 'unverified'
  );
  if (unverifiedSources.length > 0) {
    errors.push(
      ...unverifiedSources.map(
        ({ provider, chainId }) =>
          `${provider} chain ${chainId} is unverified and cannot enter the supported collection`
      )
    );
  }
  for (const source of verified.manifest.sources) {
    if (source.status !== 'upstream_complete') continue;
    const matchingEvidence = validSnapshotEvidence.filter(
      (item) => item.provider === source.provider && item.chainId === source.chainId
    );
    const proof = source.upstreamProof;
    const observed = matchingEvidence[0]?.proof;
    const proofMatches =
      matchingEvidence.length === 1 &&
      !!proof &&
      !!observed &&
      proof.kind === observed.kind &&
      proof.snapshot.kind === observed.snapshot.kind &&
      proof.snapshot.height === observed.snapshot.height &&
      proof.snapshot.hash === observed.snapshot.hash &&
      proof.expectedIdentities.length === observed.expectedIdentities.length &&
      proof.expectedIdentities.every((identity) =>
        observed.expectedIdentities.includes(identity)
      ) &&
      proof.observedIdentities.length === observed.observedIdentities.length &&
      proof.observedIdentities.every((identity) => observed.observedIdentities.includes(identity));
    if (!proofMatches) {
      errors.push(
        `${source.provider} chain ${source.chainId} did not return the reviewed fixed-snapshot evidence`
      );
    }
  }
  if (
    validSnapshotEvidence.some(
      (evidence) =>
        !verified.manifest.sources.some(
          (source) =>
            source.provider === evidence.provider &&
            source.chainId === evidence.chainId &&
            source.status === 'upstream_complete'
        )
    )
  ) {
    errors.push(
      'Upstream snapshot evidence contains a source outside the upstream-complete manifest'
    );
  }

  let normalized: OracleFeedInsert[] = [];
  try {
    normalized = feeds.map(normalizeProviderFeed);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  const actual = new Set<string>();
  for (const feed of normalized) {
    const key = feedIdentity(feed);
    if (actual.has(key)) errors.push(`Provider feeds contain duplicate identity ${key}`);
    actual.add(key);
  }
  const expected = new Set(
    verified.manifest.entries.map((entry) =>
      feedIdentity({
        provider: entry.provider,
        symbol: entry.identity,
        chain_id: entry.chainId,
      } as OracleFeedInsert)
    )
  );
  for (const identity of expected) {
    if (!actual.has(identity))
      errors.push(`Provider collection is missing reviewed identity ${identity}`);
  }
  for (const identity of actual) {
    if (!expected.has(identity))
      errors.push(`Provider collection has unreviewed identity ${identity}`);
  }
  if (normalized.length !== verified.manifest.canonicalCount) {
    errors.push('Provider collection row count does not match reviewed manifest count');
  }

  if (errors.length > 0) return { complete: false, feeds: [], errors };
  normalized.sort(compareFeeds);
  return {
    complete: true,
    feeds: normalized,
    manifest: verified.manifest,
    canonicalManifestJson: verified.canonicalJson,
    errors: [],
  };
}

const LIVE_VERIFY_TIMEOUT_MS = 10_000;

async function runLiveProbeWithTimeout(
  execute: (signal: AbortSignal) => Promise<boolean>,
  timeoutMs: number
): Promise<boolean> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(false);
      }, timeoutMs);
    });
    return await Promise.race([execute(controller.signal), timeout]);
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Perform the same live checks used by feed sync without its Supabase fallback.
 * Sources marked preverified are checked against their observation timestamp;
 * other providers use the shared direct strategy or their direct provider
 * client. A missing client, timeout, stale value, or failed read is a failure.
 */
export async function verifyDiscoveredProviderFeeds(
  provider: string,
  feeds: readonly OracleFeedInsert[]
): Promise<ProviderFeedVerificationResult> {
  const { isFreshTimestamp, resolveSharedProbeStrategy } =
    await import('@/app/api/cron/sync-feeds/feedProbeRegistry');
  const concurrency =
    provider === 'winklink' ? 1 : provider === 'chainlink' ? 4 : provider === 'pyth' ? 4 : 8;
  const results = await mapWithConcurrency([...feeds], concurrency, async (feed, index) => {
    if (feed.provider !== provider) return { feed, ok: false };
    if (provider === 'winklink' && index > 0) {
      // Keep the current TronGrid burst limit: each feed performs three reads.
      await new Promise((resolve) => setTimeout(resolve, 6_500));
    }
    const metadata = (feed.metadata ?? {}) as Record<string, unknown>;
    if (metadata.preverified === true) {
      return {
        feed,
        ok:
          typeof metadata.discoveredValue === 'number' &&
          Number.isFinite(metadata.discoveredValue) &&
          metadata.discoveredValue > 0 &&
          isFreshTimestamp(feed, metadata.discoveredTimestamp),
      };
    }

    const timeoutMs = provider === 'chainlink' ? 4_000 : LIVE_VERIFY_TIMEOUT_MS;
    const ok = await runLiveProbeWithTimeout(async (signal) => {
      const chain = resolveOracleFeedBlockchain(feed);
      const strategy = resolveSharedProbeStrategy(feed);
      if (strategy) return strategy.probe(feed, chain, signal);

      const { getDefaultFactory } = await import('@/lib/oracles/factory');
      const price = await getDefaultFactory()
        .getClient(provider as OracleProvider)
        .getPrice(feed.symbol, chain, { signal });
      return (
        typeof price?.price === 'number' &&
        Number.isFinite(price.price) &&
        price.price > 0 &&
        isFreshTimestamp(feed, price.timestamp)
      );
    }, timeoutMs);
    return { feed, ok };
  });

  return {
    verified: results.flatMap(({ feed, ok }) => (ok ? [feed] : [])),
    failedCount: results.filter(({ ok }) => !ok).length,
  };
}

// ─── Chainlink ────────────────────────────────────────────────────

export async function discoverChainlinkFeeds(): Promise<DiscoveryResult> {
  const result: DiscoveryResult = { provider: 'chainlink', discovered: 0, feeds: [], errors: [] };

  try {
    const liveFailures: string[] = [];
    const liveResults = await Promise.all(
      Object.entries(CHAINLINK_RDD_BY_CHAIN).map(async ([chainId, url]) => {
        try {
          const response = await fetch(url, {
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(20_000),
          });
          if (!response.ok) {
            liveFailures.push(`Chainlink RDD ${chainId} returned ${response.status}`);
            return [];
          }
          return parseChainlinkDirectory(await response.json(), Number(chainId), 'chainlink-rdd');
        } catch (error) {
          liveFailures.push(
            `Chainlink RDD ${chainId} failed: ${error instanceof Error ? error.message : String(error)}`
          );
          return [];
        }
      })
    );

    let liveFeeds = liveResults.flat();
    if (liveFeeds.length === 0) {
      try {
        const page = await fetch(CHAINLINK_ADDRESSES_URL, {
          headers: { Accept: 'text/html' },
          signal: AbortSignal.timeout(30_000),
        });
        if (page.ok) liveFeeds = parseChainlinkAddressPage(await page.text());
      } catch {
        // The committed catalog below is the final availability fallback.
      }
    }

    // Always retain the last-known-good committed catalog. Live candidates win
    // after verification; committed rows keep discovery safe during a directory outage.
    const catalogFeeds = getAllCatalogFeeds();
    const fallbackFeeds: OracleFeedInsert[] = catalogFeeds.map(({ symbol, chainId, entry }) => ({
      provider: 'chainlink',
      symbol,
      chain_id: chainId,
      address: entry.proxyAddress,
      name: `${entry.base} / ${entry.quote}`,
      decimals: entry.decimals,
      category: entry.category,
      is_active: true,
      source: 'catalog',
      metadata: {
        candidatePriority: 99,
        heartbeat: entry.heartbeat,
        path: entry.path,
        feedCategory: entry.feedCategory,
        feedType: entry.feedType,
      },
    }));
    result.feeds = liveFeeds.length > 0 ? liveFeeds : fallbackFeeds;
    result.discovered = result.feeds.length;
    if (liveFeeds.length > 0 && liveFailures.length > 0) {
      result.errors.push(...liveFailures);
    }
    logger.info(
      liveFeeds.length > 0
        ? `Chainlink: discovered ${liveFeeds.length} live directory candidates`
        : `Chainlink: live directory unavailable; using ${fallbackFeeds.length} committed candidates`
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    result.errors.push(msg);
    logger.error(
      'Chainlink catalog discovery failed',
      error instanceof Error ? error : new Error(msg)
    );
  }

  return result;
}

// ─── Band Protocol v3 ─────────────────────────────────────────────

interface BandFeedConfig {
  signal_id?: string;
  interval?: string;
  deviation_basis_point?: string;
}

interface BandDiscoveredPrice {
  status?: string;
  signal_id?: string;
  price?: string;
  timestamp?: string;
}

interface BandPaginationMetadata {
  next_key?: unknown;
  total?: unknown;
}

interface BandPageCollection<T> {
  rows: T[];
  complete: boolean;
  pageEvidence: BandPageEvidence[];
  reason?: string;
}

interface BandCurrentFeedCollection {
  rows: BandFeedConfig[];
  complete: boolean;
  reason?: string;
}

const BAND_PAGE_SIZE = 500;
const BAND_MAX_PAGES = 100;

async function collectBandPages<T>(args: {
  endpoint: 'all_prices';
  getRows: (payload: unknown) => T[];
  getPagination: (payload: unknown) => BandPaginationMetadata | undefined;
}): Promise<BandPageCollection<T>> {
  const rows: T[] = [];
  const pageEvidence: BandPageEvidence[] = [];
  const seenPageKeys = new Set<string>();
  let expectedTotal: number | undefined;
  let requestedKey: string | null = null;
  const finish = (complete: boolean, reason?: string): BandPageCollection<T> => ({
    rows,
    complete,
    pageEvidence,
    ...(reason ? { reason } : {}),
  });

  for (let pageNumber = 0; pageNumber < BAND_MAX_PAGES; pageNumber += 1) {
    const url = new URL(`${BAND_V3_API_BASE_URL}/feeds/v1beta1/${args.endpoint}`);
    url.searchParams.set('pagination.limit', String(BAND_PAGE_SIZE));
    url.searchParams.set('pagination.count_total', 'true');
    if (requestedKey !== null) url.searchParams.set('pagination.key', requestedKey);

    const response = await fetch(url.toString(), {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) {
      throw new Error(`Band API returned prices=${response.status}`);
    }
    const payload = (await response.json()) as unknown;
    const pageRows = args.getRows(payload);
    const pagination = args.getPagination(payload);
    if (!pagination || !Object.hasOwn(pagination, 'total')) {
      rows.push(...pageRows);
      return finish(false, `${args.endpoint} response omitted pagination totals`);
    }

    const totalText =
      typeof pagination.total === 'number'
        ? String(pagination.total)
        : typeof pagination.total === 'string'
          ? pagination.total
          : '';
    if (!/^\d+$/.test(totalText) || !Number.isSafeInteger(Number(totalText))) {
      rows.push(...pageRows);
      return finish(false, `${args.endpoint} pagination total was invalid`);
    }
    const pageTotal = Number(totalText);
    if (expectedTotal === undefined) expectedTotal = pageTotal;
    else if (expectedTotal !== pageTotal) {
      rows.push(...pageRows);
      return finish(false, `${args.endpoint} pagination total changed between pages`);
    }
    if (pageRows.length > BAND_PAGE_SIZE) {
      rows.push(...pageRows);
      return finish(false, `${args.endpoint} exceeded the requested page size`);
    }

    const nextKey = pagination.next_key;
    // Cosmos PageResponse may omit its default empty bytes field in JSON.
    if (nextKey === undefined || nextKey === null || nextKey === '') {
      pageEvidence.push({
        requestedKey,
        reportedTotal: pageTotal,
        rowCount: pageRows.length,
        nextKey: null,
      });
      rows.push(...pageRows);
      if (rows.length !== expectedTotal) {
        return finish(
          false,
          `${args.endpoint} terminated after ${rows.length} rows but reported ${expectedTotal}`
        );
      }
      return finish(true);
    }
    if (typeof nextKey !== 'string' || seenPageKeys.has(nextKey)) {
      rows.push(...pageRows);
      return finish(false, `${args.endpoint} pagination key was invalid or repeated`);
    }
    pageEvidence.push({
      requestedKey,
      reportedTotal: pageTotal,
      rowCount: pageRows.length,
      nextKey,
    });
    rows.push(...pageRows);
    seenPageKeys.add(nextKey);
    requestedKey = nextKey;
  }

  return finish(false, `${args.endpoint} exceeded ${BAND_MAX_PAGES} pages`);
}

async function collectBandCurrentFeeds(): Promise<BandCurrentFeedCollection> {
  // Band's generated QueryCurrentFeedsResponse carries the full current-feeds
  // list without pagination fields. AllPrices has PageResponse and is paged
  // below, where its returned total and cursor chain are checked.
  const response = await fetch(`${BAND_V3_API_BASE_URL}/feeds/v1beta1/current_feeds`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`Band API returned feeds=${response.status}`);

  const payload = (await response.json()) as unknown;
  const record = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};
  const currentFeeds = record.current_feeds;
  const rows = Array.isArray(currentFeeds)
    ? (currentFeeds as BandFeedConfig[])
    : currentFeeds &&
        typeof currentFeeds === 'object' &&
        Array.isArray((currentFeeds as Record<string, unknown>).feeds)
      ? ((currentFeeds as Record<string, unknown>).feeds as BandFeedConfig[])
      : null;

  if (!rows) {
    return {
      rows: [],
      complete: false,
      reason: 'current_feeds response did not contain its complete feeds list',
    };
  }
  return { rows, complete: true };
}

function readBandRows<T>(payload: unknown, key: string): T[] {
  if (!payload || typeof payload !== 'object') return [];
  const value = (payload as Record<string, unknown>)[key];
  if (Array.isArray(value)) return value as T[];
  if (value && typeof value === 'object') {
    const nested = (value as Record<string, unknown>)[key === 'current_feeds' ? 'feeds' : 'prices'];
    return Array.isArray(nested) ? (nested as T[]) : [];
  }
  return [];
}

function readBandPagination(payload: unknown, key: string): BandPaginationMetadata | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const record = payload as Record<string, unknown>;
  const nested = record[key];
  const nestedPagination =
    nested && typeof nested === 'object'
      ? (nested as Record<string, unknown>).pagination
      : undefined;
  const pagination = nestedPagination ?? record.pagination;
  return pagination && typeof pagination === 'object'
    ? (pagination as BandPaginationMetadata)
    : undefined;
}

export async function discoverBandFeeds(): Promise<ProviderDiscoveryResult> {
  const result: ProviderDiscoveryResult = {
    provider: 'band',
    discovered: 0,
    feeds: [],
    errors: [],
    sourceCompleteness: {
      status: 'unverified',
      candidateCount: 0,
      acceptedCount: 0,
      rejectedCount: 0,
      rejectionReasons: [],
      reason: 'Band current_feeds list and all_prices pagination evidence have not been read',
    },
  };

  try {
    const [currentFeeds, pricePages] = await Promise.all([
      collectBandCurrentFeeds(),
      collectBandPages<BandDiscoveredPrice>({
        endpoint: 'all_prices',
        getRows: (payload) => readBandRows<BandDiscoveredPrice>(payload, 'prices'),
        getPagination: (payload) => readBandPagination(payload, 'prices'),
      }),
    ]);
    const prices = new Map<string, BandDiscoveredPrice>();
    const duplicatePriceIds = new Set<string>();
    for (const price of pricePages.rows) {
      if (typeof price.signal_id !== 'string') continue;
      if (prices.has(price.signal_id)) duplicatePriceIds.add(price.signal_id);
      else prices.set(price.signal_id, price);
    }
    const rejectionReasons: string[] = [];
    let candidateCount = 0;
    let rejectedCount = 0;
    for (const issue of [currentFeeds.reason, pricePages.reason]) {
      if (issue) rejectionReasons.push(issue);
    }
    const nowSeconds = Math.floor(Date.now() / 1000);
    const seenCandidateIds = new Set<string>();

    for (const feed of currentFeeds.rows) {
      if (typeof feed.signal_id !== 'string') {
        candidateCount += 1;
        rejectedCount += 1;
        rejectionReasons.push('current_feeds row had no signal_id');
        continue;
      }
      const pair = parseBandSignalId(feed.signal_id);
      if (!pair) {
        candidateCount += 1;
        rejectedCount += 1;
        rejectionReasons.push(`current_feeds contained invalid signal ${feed.signal_id}`);
        continue;
      }
      if (pair.quote !== 'USD') continue;
      candidateCount += 1;
      if (seenCandidateIds.has(feed.signal_id)) {
        rejectedCount += 1;
        rejectionReasons.push(`duplicate candidate ${feed.signal_id}`);
        continue;
      }
      seenCandidateIds.add(feed.signal_id);
      const reading = prices.get(feed.signal_id);
      if (duplicatePriceIds.has(feed.signal_id)) {
        rejectedCount += 1;
        rejectionReasons.push(`duplicate live readings for ${feed.signal_id}`);
        continue;
      }
      if (!reading) {
        rejectedCount += 1;
        rejectionReasons.push(`missing live reading for ${feed.signal_id}`);
        continue;
      }
      if (reading.status !== 'PRICE_STATUS_AVAILABLE') {
        rejectedCount += 1;
        rejectionReasons.push(`live reading unavailable for ${feed.signal_id}`);
        continue;
      }
      if (!/^\d+$/.test(reading.price ?? '') || !/^\d+$/.test(reading.timestamp ?? '')) {
        rejectedCount += 1;
        rejectionReasons.push(`live reading malformed for ${feed.signal_id}`);
        continue;
      }
      const rawPrice = Number(reading.price);
      const timestamp = Number(reading.timestamp);
      const age = nowSeconds - timestamp;
      if (
        !Number.isFinite(rawPrice) ||
        rawPrice <= 0 ||
        !Number.isSafeInteger(timestamp) ||
        age < -BAND_MAX_FUTURE_SKEW_SECONDS
      ) {
        rejectedCount += 1;
        rejectionReasons.push(`live reading invalid for ${feed.signal_id}`);
        continue;
      }

      result.feeds.push({
        provider: 'band',
        symbol: `${pair.symbol}/USD`,
        chain_id: 0,
        address: feed.signal_id,
        name: `${pair.symbol} / USD`,
        decimals: BAND_PRICE_DECIMALS,
        category: inferCategory(pair.symbol),
        is_active: true,
        source: 'bandchain-v3-current-feeds',
        metadata: {
          signalId: feed.signal_id,
          intervalSeconds: Number(feed.interval),
          deviationBasisPoints: Number(feed.deviation_basis_point),
          preverified: true,
          discoveredValue: rawPrice / 10 ** BAND_PRICE_DECIMALS,
          discoveredTimestamp: timestamp,
        },
      });
    }

    const acceptedCount = result.feeds.length;
    const candidateAccountingMatches = candidateCount === acceptedCount + rejectedCount;
    if (!candidateAccountingMatches)
      rejectionReasons.push('Band candidate accounting did not reconcile');

    if (currentFeeds.complete && pricePages.complete && candidateAccountingMatches) {
      result.sourceCompleteness = {
        status: 'verified',
        candidateCount,
        acceptedCount,
        rejectedCount,
        rejectionReasons,
        evidence: {
          kind: 'band-v3-pagination',
          currentFeedsCount: currentFeeds.rows.length,
          allPricesPages: pricePages.pageEvidence,
        },
      };
    } else {
      result.sourceCompleteness = {
        status: 'unverified',
        candidateCount,
        acceptedCount,
        rejectedCount,
        rejectionReasons,
        reason:
          currentFeeds.reason ||
          pricePages.reason ||
          'Band page chain or candidate accounting could not be verified',
      };
    }

    result.discovered = result.feeds.length;
    logger.info(`Band: discovered ${result.discovered} fresh v3 feeds`);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    result.errors.push(msg);
    logger.error('Band discovery failed', error instanceof Error ? error : new Error(msg));
  }

  return result;
}

// ─── Supra ────────────────────────────────────────────────────────

export async function discoverSupraFeeds(): Promise<DiscoveryResult> {
  const result: DiscoveryResult = { provider: 'supra', discovered: 0, feeds: [], errors: [] };

  try {
    const response = await fetch('https://docs.supra.com/oracles/data-feeds/data-feeds-index', {
      headers: { Accept: 'text/html' },
      signal: AbortSignal.timeout(30000),
    });

    if (!response.ok) {
      throw new Error(`Supra API returned ${response.status}`);
    }

    const priceList = parseSupraPairPage(await response.text());
    const chunks: (typeof priceList)[] = [];
    for (let index = 0; index < priceList.length; index += 25) {
      chunks.push(priceList.slice(index, index + 25));
    }
    const fetchSupraChunk = async (
      chunk: typeof priceList
    ): Promise<Array<{ pairIndex: number; price: number; timestamp: number }>> => {
      try {
        return await getSupraDataService().fetchLatestPrices(chunk.map((item) => item.pairIndex));
      } catch {
        // DORA rejects an entire request when one pair index is unavailable.
        // Bisect so a single retired index cannot hide 24 healthy feeds.
        if (chunk.length <= 1) return [];
        const middle = Math.ceil(chunk.length / 2);
        const [left, right] = await Promise.all([
          fetchSupraChunk(chunk.slice(0, middle)),
          fetchSupraChunk(chunk.slice(middle)),
        ]);
        return [...left, ...right];
      }
    };
    const liveBatches = await mapWithConcurrency(chunks, 2, fetchSupraChunk);
    const liveByIndex = new Map(liveBatches.flat().map((price) => [price.pairIndex, price]));
    for (const item of priceList) {
      const live = liveByIndex.get(item.pairIndex);
      if (!live) continue;
      result.feeds.push({
        provider: 'supra',
        symbol: item.symbol,
        chain_id: 0,
        address: String(item.pairIndex),
        name: item.pair,
        decimals: 8,
        category: inferCategory(item.symbol),
        is_active: true,
        source: 'supra-directory',
        metadata: {
          pairIndex: item.pairIndex,
          quote: item.quote,
          catalogCategory: item.category,
          preverified: true,
          discoveredValue: live.price,
          discoveredTimestamp: live.timestamp,
        },
      });
    }

    result.discovered = result.feeds.length;
    logger.info(`Supra: discovered ${result.discovered} feeds`);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    result.errors.push(msg);
    logger.error('Supra discovery failed', error instanceof Error ? error : new Error(msg));
  }

  return result;
}

// ─── DIA ──────────────────────────────────────────────────────────

function getDIASymbolCandidates(payload: unknown): unknown[] | null {
  if (Array.isArray(payload)) return payload; // Keep compatibility with older responses.
  if (!payload || typeof payload !== 'object') return null;
  const symbols = (payload as Record<string, unknown>).Symbols;
  return Array.isArray(symbols) ? symbols : null;
}

export async function discoverDIAFeeds(): Promise<ProviderDiscoveryResult> {
  const result: ProviderDiscoveryResult = {
    provider: 'dia',
    discovered: 0,
    feeds: [],
    errors: [],
    sourceCompleteness: {
      status: 'unverified',
      candidateCount: 0,
      acceptedCount: 0,
      rejectedCount: 0,
      rejectionReasons: [],
      reason: 'DIA /symbols has no documented upstream total or complete-pagination proof',
    },
  };

  try {
    const directory = await fetch('https://api.diadata.org/v1/symbols', {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(30_000),
    });
    if (!directory.ok) throw new Error(`DIA symbols API returned ${directory.status}`);
    const rawDirectory = (await directory.json()) as unknown;
    const rawSymbols = getDIASymbolCandidates(rawDirectory);
    const completeness = result.sourceCompleteness!;
    if (!rawSymbols) {
      const message = 'DIA symbols directory did not match the documented Symbols array shape';
      completeness.rejectionReasons.push(message);
      result.errors.push(message);
      return result;
    }
    if (rawSymbols.length === 0) {
      const message = 'DIA symbols directory was empty';
      completeness.rejectionReasons.push(message);
      result.errors.push(message);
      return result;
    }
    const symbols: string[] = [];
    const seenSymbols = new Set<string>();
    for (const rawSymbol of rawSymbols) {
      if (typeof rawSymbol !== 'string') {
        completeness.candidateCount += 1;
        completeness.rejectedCount += 1;
        completeness.rejectionReasons.push(
          'DIA symbols directory contained a non-string candidate'
        );
        continue;
      }
      const symbol = rawSymbol.trim();
      const key = symbol.toUpperCase();
      if (!symbol) {
        completeness.candidateCount += 1;
        completeness.rejectedCount += 1;
        completeness.rejectionReasons.push('DIA symbols directory contained an empty candidate');
        continue;
      }
      if (seenSymbols.has(key)) {
        completeness.candidateCount += 1;
        completeness.rejectedCount += 1;
        completeness.rejectionReasons.push(`duplicate DIA symbol candidate ${symbol}`);
        continue;
      }
      seenSymbols.add(key);
      symbols.push(symbol);
    }
    completeness.candidateCount += symbols.length;

    const verified = await mapWithConcurrency(
      symbols,
      10,
      async (
        symbol
      ): Promise<{ feed: OracleFeedInsert | null; error?: string; rejectionReason?: string }> => {
        try {
          const response = await fetch(
            `https://api.diadata.org/v1/quotation/${encodeURIComponent(symbol)}`,
            {
              headers: { Accept: 'application/json' },
              signal: AbortSignal.timeout(10_000),
            }
          );
          if (!response.ok) {
            return {
              feed: null,
              error: `DIA quotation for ${symbol} returned ${response.status}`,
              rejectionReason: `quotation request failed for ${symbol}`,
            };
          }
          const data = (await response.json()) as {
            Symbol?: string;
            Name?: string;
            Address?: string;
            Blockchain?: string;
            Price?: number;
            Time?: string;
          };
          const timestamp = Date.parse(data.Time || '');
          if (!data.Symbol || data.Symbol.toUpperCase() !== symbol.toUpperCase()) {
            return { feed: null, rejectionReason: `quotation symbol did not match ${symbol}` };
          }
          if (typeof data.Price !== 'number' || !Number.isFinite(data.Price) || data.Price <= 0)
            return { feed: null, rejectionReason: `quotation price was invalid for ${symbol}` };
          if (!Number.isFinite(timestamp) || Date.now() - timestamp > 72 * 60 * 60 * 1000)
            return {
              feed: null,
              rejectionReason: `quotation timestamp was invalid or stale for ${symbol}`,
            };
          return {
            feed: {
              provider: 'dia',
              symbol: data.Symbol,
              chain_id: 0,
              address: data.Address || data.Symbol,
              name: data.Name ? `${data.Name} (${data.Symbol}) / USD` : `${data.Symbol}/USD`,
              decimals: 8,
              category: inferCategory(data.Symbol),
              is_active: true,
              source: 'dia-api',
              metadata: {
                blockchain: data.Blockchain,
                preverified: true,
                discoveredValue: data.Price,
                discoveredTimestamp: timestamp,
              },
            },
          } satisfies { feed: OracleFeedInsert };
        } catch (error) {
          return {
            feed: null,
            error: `DIA quotation for ${symbol} failed: ${error instanceof Error ? error.message : String(error)}`,
            rejectionReason: `quotation request failed for ${symbol}`,
          };
        }
      }
    );
    result.feeds = verified
      .map(({ feed }) => feed)
      .filter((feed): feed is OracleFeedInsert => feed !== null);
    result.errors.push(...verified.flatMap((item) => (item.error ? [item.error] : [])));
    const rejected = verified.filter(({ feed }) => feed === null);
    completeness.rejectedCount += rejected.length;
    completeness.rejectionReasons.push(
      ...rejected.map(({ rejectionReason }) => rejectionReason || 'DIA quotation was rejected')
    );
    completeness.acceptedCount = result.feeds.length;

    result.discovered = result.feeds.length;
    logger.info(`DIA: discovered ${result.discovered} feeds`);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    result.errors.push(msg);
    logger.error('DIA discovery failed', error instanceof Error ? error : new Error(msg));
  }

  return result;
}

// ─── RedStone ─────────────────────────────────────────────────────

export async function discoverRedStoneFeeds(): Promise<ProviderDiscoveryResult> {
  const result: ProviderDiscoveryResult = {
    provider: 'redstone',
    discovered: 0,
    feeds: [],
    errors: [],
    sourceCompleteness: {
      status: 'unverified',
      candidateCount: 0,
      acceptedCount: 0,
      rejectedCount: 0,
      rejectionReasons: [],
      reason:
        'RedStone returnAllPackages classifies the returned response only; no upstream total or cursor proves catalogue completeness',
    },
  };

  try {
    // Older callers and tests may inject only the historical array API. Such
    // rows remain usable by the legacy writer, while the collection validator
    // fails closed because the filtered candidate set cannot be proven.
    const catalogue =
      typeof fetchRedStoneFeedCatalogueWithPartition === 'function'
        ? await fetchRedStoneFeedCatalogueWithPartition()
        : await fetchRedStoneFeedCatalogue().then((snapshots) => ({
            partitionReconciles: false,
            candidateCount: snapshots.length,
            candidateFeedIds: snapshots.map(({ dataFeedId }) => dataFeedId),
            acceptedCount: snapshots.length,
            acceptedFeedIds: snapshots.map(({ dataFeedId }) => dataFeedId),
            snapshots,
            rejectedCount: 0,
            rejectedFeeds: [],
          }));
    const snapshotsById = new Map(
      catalogue.snapshots.map((snapshot) => [snapshot.dataFeedId, snapshot])
    );
    const rejectionsById = new Map(
      catalogue.rejectedFeeds.map(({ dataFeedId, reason }) => [dataFeedId, reason])
    );
    const candidateFeedIds = catalogue.candidateFeedIds.filter(isUsdDenominatedFeedSymbol);
    const rejectedCandidateIds = candidateFeedIds.filter(
      (dataFeedId) => !snapshotsById.has(dataFeedId)
    );
    result.sourceCompleteness = {
      status: 'unverified',
      candidateCount: candidateFeedIds.length,
      acceptedCount: 0,
      rejectedCount: rejectedCandidateIds.length,
      rejectionReasons: rejectedCandidateIds.map(
        (dataFeedId) =>
          `${dataFeedId}: ${rejectionsById.get(dataFeedId) || 'candidate was omitted'}`
      ),
      reason:
        'RedStone returnAllPackages classifies the returned response only; no upstream total or cursor proves catalogue completeness',
    };

    for (const dataFeedId of candidateFeedIds) {
      const snapshot = snapshotsById.get(dataFeedId);
      if (!snapshot) continue;
      const { value, timestampMilliseconds } = snapshot;
      // Insight's price and consensus APIs expose BASE/USD prices. The full
      // RedStone catalogue also contains ratios such as WBTC/BTC and USDC/BRL;
      // admitting those rows lets a base-symbol query accidentally treat a
      // cross-rate as USD and causes duplicate votes for one provider.

      result.feeds.push({
        provider: 'redstone',
        symbol: dataFeedId,
        chain_id: 0,
        address: dataFeedId,
        name: `${dataFeedId}/USD`,
        decimals: 8,
        category: inferCategory(dataFeedId),
        is_active: true,
        source: 'redstone-authenticated-gateway',
        // The official SDK verifies the signature, signer allowlist, quorum,
        // positive price, and five-minute freshness before this is preverified.
        metadata: {
          preverified: true,
          discoveredValue: value,
          discoveredTimestamp: timestampMilliseconds,
          dataServiceId: REDSTONE_DATA_SERVICE_ID,
        },
      });
    }

    result.sourceCompleteness.acceptedCount = result.feeds.length;
    result.discovered = result.feeds.length;
    logger.info(`RedStone: discovered ${result.discovered} feeds`);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    result.errors.push(msg);
    logger.error('RedStone discovery failed', error instanceof Error ? error : new Error(msg));
  }

  return result;
}

// ─── API3 ─────────────────────────────────────────────────────────
//
// API3 dAPIs are cross-chain: a single dAPI name (e.g. "BTC/USD") maps to a
// dataFeedId that can be deployed on every supported chain. The official
// catalog (`@api3/dapi-management` npm package, mirrored on unpkg/jsDelivr)
// lists every dAPI with a global `stage` (active | deprecated | retired).
//
// Whether a dAPI is actually *activated* (paid for) on a specific chain can
// only be determined by reading its communal proxy contract on that chain —
// which is exactly what `probeFeed` does after discovery. So discovery
// produces the (active dAPI × supported chain) candidate set and the probe
// filters it down to feeds that return real prices.

const API3_DAPI_CATALOG_URLS = [
  'https://unpkg.com/@api3/dapi-management@latest/dist/data/dapis.json',
  'https://cdn.jsdelivr.net/npm/@api3/dapi-management@latest/dist/data/dapis.json',
];

// Chains API3 deploys on. Kept in sync with API3Client.supportedChains.
const API3_DISCOVERY_CHAINS: Blockchain[] = [
  Blockchain.ETHEREUM,
  Blockchain.ARBITRUM,
  Blockchain.POLYGON,
  Blockchain.AVALANCHE,
  Blockchain.BNB_CHAIN,
  Blockchain.BASE,
  Blockchain.OPTIMISM,
];

// Categories we actually cross-reference for free on-chain price feeds.
// Admitting these lets discovery consider every sponsored dAPI instead of the
// old arbitrary tracked-symbol gate; Equities/Commodities are excluded because
// API3 carries essentially none of them as live /USD feeds.
const API3_DISCOVERY_CATEGORIES = new Set(['Cryptocurrency', 'Stablecoin', 'Forex']);

interface Api3DapiCatalogEntry {
  name: string;
  stage?: string;
  metadata?: { category?: string };
  providers?: string[];
}

async function fetchApi3DapiCatalog(): Promise<Api3DapiCatalogEntry[]> {
  for (const url of API3_DAPI_CATALOG_URLS) {
    try {
      const response = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) continue;
      const json = await response.json();
      // Catalog is a top-level array; tolerate { data: [...] } / { dapis: [...] }.
      const entries = Array.isArray(json)
        ? (json as Api3DapiCatalogEntry[])
        : Array.isArray((json as Record<string, unknown>)?.data)
          ? ((json as Record<string, unknown>).data as Api3DapiCatalogEntry[])
          : Array.isArray((json as Record<string, unknown>)?.dapis)
            ? ((json as Record<string, unknown>).dapis as Api3DapiCatalogEntry[])
            : [];
      if (entries.length > 0) return entries;
    } catch {
      // try next mirror
    }
  }
  throw new Error('All API3 dAPI catalog mirrors returned no data');
}

function mapApi3Category(catalogCategory: string | undefined, symbol: string): string {
  switch (catalogCategory) {
    case 'Stablecoin':
      return 'stablecoin';
    case 'Forex':
      return 'forex';
    case 'Commodities':
      return 'commodity';
    case 'Equities':
      return 'equity';
    default:
      return inferCategory(symbol);
  }
}

export async function discoverAPI3Feeds(): Promise<DiscoveryResult> {
  const result: DiscoveryResult = { provider: 'api3', discovered: 0, feeds: [], errors: [] };

  try {
    const catalog = await fetchApi3DapiCatalog();

    // Previously this gate was `trackedSymbols.has(base)` — a dAPI was only
    // discovered if its base symbol already appeared in *some other* oracle's
    // tracked list. That silently dropped ~half of API3's active /USD dAPIs
    // (stETH, tBTC, cbBTC, USDe, GHO, POL, BERA, ...) that are genuinely
    // sponsored/serving but simply not tracked elsewhere. Verified against the
    // live catalog on 2026-08-16: 108 active /USD dAPIs, 55 of them excluded
    // by the old gate.
    //
    // The real correctness gate is the on-chain `probeFeed` (it rejects
    // unsponsored / stale dAPIs via the 48h freshness check), so we no longer
    // need a tracked-symbol pre-filter. Instead we admit every active /USD dAPI
    // in a category we actually cross-reference, and only fall back to the
    // tracked set for dAPIs the catalogue left uncategorised — so we never lose
    // a feed we already serve. Equities/Commodities are dropped (see
    // API3_DISCOVERY_CATEGORIES above).
    const trackedSymbols = new Set(getAllSupportedSymbols().map((s) => s.toUpperCase()));

    const activeUsdDapis: Api3DapiCatalogEntry[] = [];
    for (const dapi of catalog) {
      const name = dapi.name;
      if (!name || !name.endsWith('/USD')) continue;
      // `stage` is the dAPI's global lifecycle state. Skip retired/deprecated
      // dAPIs — their proxies return no data on any chain.
      if (dapi.stage && dapi.stage !== 'active') continue;
      const base = name.replace(/\/USD$/, '').toUpperCase();
      const category = dapi.metadata?.category;
      if (category) {
        if (!API3_DISCOVERY_CATEGORIES.has(category)) continue;
      } else if (!trackedSymbols.has(base)) {
        continue;
      }
      activeUsdDapis.push(dapi);
    }

    const chains = API3_DISCOVERY_CHAINS.map((chain) => ({
      chain,
      chainId: BLOCKCHAIN_TO_CHAIN_ID[chain],
    })).filter((c): c is { chain: Blockchain; chainId: number } => c.chainId > 0);

    for (const dapi of activeUsdDapis) {
      const symbol = dapi.name.replace(/\/USD$/, '');
      const category = mapApi3Category(dapi.metadata?.category, symbol);

      for (const { chainId } of chains) {
        result.feeds.push({
          provider: 'api3',
          symbol,
          chain_id: chainId,
          // The dAPI name IS the on-chain identifier used to compute the
          // communal reader proxy address — store it as `address` so the
          // price fetcher resolves the feed directly.
          address: dapi.name,
          name: dapi.name,
          decimals: 8,
          category,
          is_active: true,
          source: 'api3-catalog',
          metadata: {
            dapiName: dapi.name,
            stage: dapi.stage || 'active',
            providers: dapi.providers || [],
          },
        });
      }
    }

    result.discovered = result.feeds.length;
    logger.info(
      `API3: discovered ${activeUsdDapis.length} active dAPIs × ${chains.length} chains = ${result.discovered} candidate feeds`
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    result.errors.push(msg);
    logger.error('API3 discovery failed', error instanceof Error ? error : new Error(msg));
  }

  return result;
}

// ─── Flare ────────────────────────────────────────────────────────

export async function discoverFlareFeeds(): Promise<DiscoveryResult> {
  const result: DiscoveryResult = { provider: 'flare', discovered: 0, feeds: [], errors: [] };

  // Try on-chain discovery first
  try {
    const onChainFeeds = await discoverFlareFeedsOnChain();
    if (onChainFeeds.length > 0) {
      result.feeds = onChainFeeds;
      result.discovered = onChainFeeds.length;
      logger.info(`Flare: discovered ${result.discovered} feeds on-chain`);
      return result;
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    result.errors.push(`On-chain discovery failed: ${msg}`);
    logger.warn(
      'Flare on-chain discovery failed, trying API fallback',
      error instanceof Error ? error : new Error(msg)
    );
  }

  // Fallback: try Flare API
  try {
    const response = await fetch('https://ftso-api.flare.network/api/v1/feeds', {
      signal: AbortSignal.timeout(30000),
    });

    if (!response.ok) {
      throw new Error(`Flare API returned ${response.status}`);
    }

    const data = (await response.json()) as {
      feeds?: Array<{ name: string; feedId: string; active: boolean }>;
    };
    const feeds = data.feeds || [];

    for (const feed of feeds) {
      const symbol = feed.name?.replace(/\/USD.*$/, '') || '';
      if (!symbol) continue;

      result.feeds.push({
        provider: 'flare',
        symbol,
        chain_id: 14, // Flare mainnet
        address: feed.feedId,
        name: feed.name || `${symbol}/USD`,
        decimals: 8,
        category: inferCategory(symbol),
        is_active: feed.active !== false,
        source: 'flare-api',
        metadata: { feedId: feed.feedId, network: 'flare' },
      });
    }

    result.discovered = result.feeds.length;
    logger.info(`Flare: discovered ${result.discovered} feeds via API`);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    result.errors.push(`API discovery failed: ${msg}`);
    logger.error(
      'Flare API discovery also failed',
      error instanceof Error ? error : new Error(msg)
    );
  }

  return result;
}

async function discoverFlareFeedsOnChain(): Promise<OracleFeedInsert[]> {
  const { encodeFunctionData, decodeFunctionResult } = await import('viem');
  const { FLARE_RPC_ENDPOINTS, FTSOV2_ADDRESS, FLARE_CONTRACT_REGISTRY, REGISTRY_ABI } =
    await import('@/lib/oracles/constants/flareConstants');

  const GET_SUPPORTED_FEED_IDS_ABI = [
    {
      inputs: [],
      name: 'getSupportedFeedIds',
      outputs: [{ internalType: 'bytes21[]', name: '', type: 'bytes21[]' }],
      stateMutability: 'view',
      type: 'function',
    },
  ] as const;

  const endpoints = FLARE_RPC_ENDPOINTS.flare;
  let ftsoV2Address = FTSOV2_ADDRESS.flare;

  // Resolve FTSO V2 address from registry
  try {
    const registryData = encodeFunctionData({
      abi: REGISTRY_ABI,
      functionName: 'getContractAddressByName',
      args: ['FtsoV2'],
    });
    for (const rpcUrl of endpoints) {
      try {
        const rpcResponse = await fetch(rpcUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'eth_call',
            params: [{ to: FLARE_CONTRACT_REGISTRY, data: registryData }, 'latest'],
          }),
          signal: AbortSignal.timeout(15000),
        });
        if (!rpcResponse.ok) continue;
        const rpcJson = (await rpcResponse.json()) as { result?: string };
        if (rpcJson.result && rpcJson.result.length >= 26) {
          const resolved = `0x${rpcJson.result.slice(26)}` as `0x${string}`;
          if (resolved.length === 42) {
            ftsoV2Address = resolved;
            break;
          }
        }
      } catch {
        continue;
      }
    }
  } catch {
    // Use hardcoded address
  }

  // Call getSupportedFeedIds
  const callData = encodeFunctionData({
    abi: GET_SUPPORTED_FEED_IDS_ABI,
    functionName: 'getSupportedFeedIds',
  });

  let feedIds: string[] = [];
  for (const rpcUrl of endpoints) {
    try {
      const rpcResponse = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'eth_call',
          params: [{ to: ftsoV2Address, data: callData }, 'latest'],
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!rpcResponse.ok) continue;
      const rpcJson = (await rpcResponse.json()) as { result?: string };
      if (!rpcJson.result) continue;

      const decoded = decodeFunctionResult({
        abi: GET_SUPPORTED_FEED_IDS_ABI,
        functionName: 'getSupportedFeedIds',
        data: rpcJson.result as `0x${string}`,
      });
      feedIds = (decoded as string[]).filter(
        (id) => id !== '0x0000000000000000000000000000000000000000'
      );
      break;
    } catch (error) {
      logger.warn(
        `Failed to get feed IDs from ${rpcUrl}`,
        error instanceof Error ? error : undefined
      );
      continue;
    }
  }

  if (feedIds.length === 0) {
    return [];
  }

  // Decode feed IDs to symbol names
  const feeds: OracleFeedInsert[] = [];
  for (const feedId of feedIds) {
    const decoded = decodeFlareFeedId(feedId);
    if (!decoded) continue;

    const { symbol, category } = decoded;

    // Only include USD-denominated feeds
    if (!symbol.includes('/USD')) continue;

    // Extract base symbol (e.g., "BTC" from "BTC/USD")
    const baseSymbol = symbol.replace('/USD', '');

    feeds.push({
      provider: 'flare',
      symbol: baseSymbol,
      chain_id: 14,
      address: feedId,
      name: symbol,
      decimals: 8,
      category,
      is_active: true,
      source: 'flare-on-chain',
      metadata: { feedId, network: 'flare' },
    });
  }

  return feeds;
}

// ─── WINkLink ─────────────────────────────────────────────────────

export async function discoverWINkLinkFeeds(): Promise<DiscoveryResult> {
  const feeds = Object.entries(WINKLINK_PRICE_FEEDS).map(([pair, address]) => {
    const symbol = pair.replace(/-USD$/, '');
    return {
      provider: 'winklink',
      symbol,
      chain_id: 0,
      address,
      name: pair.replace('-', '/'),
      decimals: 8,
      category: inferCategory(symbol),
      is_active: true,
      source: 'winklink-official',
      metadata: { network: 'tron-mainnet' },
    } satisfies OracleFeedInsert;
  });
  return { provider: 'winklink', discovered: feeds.length, feeds, errors: [] };
}

// ─── Reflector ────────────────────────────────────────────────────

export async function discoverReflectorFeeds(): Promise<DiscoveryResult> {
  const result: DiscoveryResult = { provider: 'reflector', discovered: 0, feeds: [], errors: [] };
  try {
    const assets = await getReflectorDataService().fetchSupportedAssets();
    result.feeds = assets.map(({ symbol, contractId }) => ({
      provider: 'reflector',
      symbol,
      chain_id: 0,
      address: contractId,
      name: `${symbol}/USD`,
      decimals: 14,
      category: inferCategory(symbol),
      is_active: true,
      source: 'reflector-on-chain',
      metadata: { contractId },
    }));
    result.discovered = result.feeds.length;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    result.errors.push(msg);
    logger.error('Reflector discovery failed', error instanceof Error ? error : new Error(msg));
  }
  return result;
}

// ─── Verify Existing ──────────────────────────────────────────────

export async function verifyExistingFeeds(provider: string): Promise<DiscoveryResult> {
  const result: DiscoveryResult = { provider, discovered: 0, feeds: [], errors: [] };

  try {
    const { createServiceRoleClient } = await import('@/lib/supabase/server');
    const supabase = createServiceRoleClient();
    const { data: feeds, error } = await supabase
      .from('oracle_feeds')
      .select('*')
      .eq('provider', provider)
      .eq('is_active', true);

    if (error || !feeds) {
      result.errors.push(error?.message || 'No feeds found');
      return result;
    }

    // Keep the registry's source identity intact. Solana-native feeds use the
    // source together with `metadata.solanaNetwork` to distinguish chain_id=0
    // from chain-agnostic feeds, and curated seeders reconcile by source.
    result.feeds = feeds.map((feed: Record<string, unknown>) => ({
      provider: feed.provider as string,
      symbol: feed.symbol as string,
      chain_id: feed.chain_id as number,
      address: feed.address as string,
      name: feed.name as string,
      decimals: feed.decimals as number,
      category: feed.category as string,
      is_active: true,
      source: typeof feed.source === 'string' ? feed.source : 'verified',
      metadata: (feed.metadata as Record<string, unknown>) || {},
    }));

    result.discovered = result.feeds.length;
    logger.info(`${provider}: verified ${result.discovered} existing feeds`);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    result.errors.push(msg);
    logger.error(
      `${provider} verification failed`,
      error instanceof Error ? error : new Error(msg)
    );
  }

  return result;
}

async function discoverPlannedProvider(provider: string): Promise<ProviderDiscoveryResult> {
  let result: DiscoveryResult;
  switch (provider) {
    case 'chainlink':
      result = await discoverChainlinkFeeds();
      break;
    case 'dia':
      result = await discoverDIAFeeds();
      break;
    case 'redstone':
      result = await discoverRedStoneFeeds();
      break;
    case 'api3':
      result = await discoverAPI3Feeds();
      break;
    case 'winklink':
      result = await discoverWINkLinkFeeds();
      break;
    case 'reflector':
      result = await discoverReflectorFeeds();
      break;
    case 'flare':
      result = await discoverFlareFeeds();
      break;
    case 'band':
      result = await discoverBandFeeds();
      break;
    default:
      throw new Error(`Unsupported discovery provider in feed collection plan: ${provider}`);
  }
  return markDiscoverySourceUnverified(result);
}

/**
 * Collect the complete 13-provider registry in plan order. Seed collectors
 * substitute only an in-memory writer for the legacy Supabase upsert and skip
 * historical reconciliation; discovery collectors must pass an injected real
 * live verifier. Any source error, count mismatch, invalid row, duplicate
 * identity, or failed probe returns an empty feed list so callers cannot
 * accidentally publish a partial registry.
 */
export async function collectCompleteProviderFeedCollection(
  options: CollectCompleteProviderFeedCollectionOptions
): Promise<ProviderFeedCollectionResult> {
  const providers: ProviderFeedCollectionSummary[] = [];
  const feeds: OracleFeedInsert[] = [];
  const errors: string[] = [];
  const collectSeed = options.collectSeedFeeds ?? collectProviderSeedFeeds;
  const discover = options.discoverFeeds ?? discoverPlannedProvider;
  let twapSeed: ProviderSeedCollection | null = null;

  const incomplete = (): ProviderFeedCollectionResult => ({
    complete: false,
    feeds: [],
    providers,
    errors: errors.length > 0 ? errors : ['Provider feed collection was incomplete'],
  });

  for (const step of PROVIDER_FEED_COLLECTION_PLAN) {
    if (step.mode === 'seed') {
      let seed: ProviderSeedCollection;
      try {
        if (step.provider === 'twap-token') {
          if (!twapSeed) {
            errors.push('twap-token seed collection has no complete shared TWAP seed result');
            providers.push({
              provider: step.provider,
              mode: step.mode,
              discovered: 0,
              validated: 0,
              liveVerified: null,
            });
            return incomplete();
          }
          seed = twapSeed;
        } else {
          seed = await collectSeed(step.provider);
          if (step.provider === 'twap') twapSeed = seed;
        }
      } catch (error) {
        errors.push(
          `${step.provider} seed collection failed: ${error instanceof Error ? error.message : String(error)}`
        );
        providers.push({
          provider: step.provider,
          mode: step.mode,
          discovered: 0,
          validated: 0,
          liveVerified: null,
        });
        return incomplete();
      }

      const seedErrors = getSeedCollectionErrors(step.provider, seed);
      if (seedErrors.length > 0) {
        errors.push(...seedErrors);
        providers.push({
          provider: step.provider,
          mode: step.mode,
          discovered: seed.discovered,
          validated: 0,
          liveVerified: null,
        });
        return incomplete();
      }

      const expectedSeedProviders =
        step.provider === 'twap' || step.provider === 'twap-token'
          ? ['twap', 'twap-token']
          : [step.provider];
      if (seed.feeds.some((feed) => !expectedSeedProviders.includes(feed.provider))) {
        errors.push(`${step.provider} seed source returned an unexpected provider row`);
        providers.push({
          provider: step.provider,
          mode: step.mode,
          discovered: seed.discovered,
          validated: 0,
          liveVerified: null,
        });
        return incomplete();
      }

      const providerFeeds = seed.feeds.filter((feed) => feed.provider === step.provider);
      const canonical = canonicalizeFeedRows(step.provider, providerFeeds, providerFeeds.length);
      if (!canonical.complete || canonical.feeds.length === 0) {
        errors.push(
          ...(!canonical.complete
            ? canonical.errors
            : [`${step.provider} seed source returned no rows`])
        );
        providers.push({
          provider: step.provider,
          mode: step.mode,
          discovered: providerFeeds.length,
          validated: 0,
          liveVerified: null,
        });
        return incomplete();
      }

      feeds.push(...canonical.feeds);
      providers.push({
        provider: step.provider,
        mode: step.mode,
        discovered: providerFeeds.length,
        validated: canonical.feeds.length,
        liveVerified:
          step.provider === 'pyth' || step.provider === 'stork' || step.provider === 'supra'
            ? canonical.feeds.length
            : null,
      });
      continue;
    }

    let discovery: DiscoveryResult;
    try {
      discovery = await discover(step.provider);
    } catch (error) {
      errors.push(
        `${step.provider} discovery failed: ${error instanceof Error ? error.message : String(error)}`
      );
      providers.push({
        provider: step.provider,
        mode: step.mode,
        discovered: 0,
        validated: 0,
        liveVerified: 0,
      });
      return incomplete();
    }

    const candidates = validateAndCanonicalizeProviderFeeds(discovery);
    if (!candidates.complete || candidates.feeds.length === 0) {
      errors.push(
        ...(!candidates.complete
          ? candidates.errors
          : [`${step.provider} discovery returned no candidate feeds`])
      );
      providers.push({
        provider: step.provider,
        mode: step.mode,
        discovered: discovery.discovered,
        validated: 0,
        liveVerified: 0,
      });
      return incomplete();
    }

    let verification: ProviderFeedVerificationResult;
    try {
      verification = await (options.verifyDiscoveredFeeds ?? verifyDiscoveredProviderFeeds)(
        step.provider,
        candidates.feeds
      );
    } catch (error) {
      errors.push(
        `${step.provider} live verification failed: ${error instanceof Error ? error.message : String(error)}`
      );
      providers.push({
        provider: step.provider,
        mode: step.mode,
        discovered: discovery.discovered,
        validated: 0,
        liveVerified: 0,
      });
      return incomplete();
    }

    if (!verification || !Array.isArray(verification.verified)) {
      errors.push(`${step.provider} verifier returned an invalid result`);
      providers.push({
        provider: step.provider,
        mode: step.mode,
        discovered: discovery.discovered,
        validated: 0,
        liveVerified: 0,
      });
      return incomplete();
    }

    if (
      !Number.isSafeInteger(verification.failedCount) ||
      verification.failedCount < 0 ||
      verification.failedCount !== 0
    ) {
      errors.push(
        `${step.provider} live verification rejected ${Number.isSafeInteger(verification.failedCount) ? verification.failedCount : 'an invalid count'} candidate(s)`
      );
    }
    const verified = canonicalizeFeedRows(
      step.provider,
      verification.verified,
      verification.verified.length
    );
    if (!verified.complete) errors.push(...verified.errors);
    const candidateIdentities = new Set(candidates.feeds.map(feedIdentity));
    const verifiedIdentities = new Set(verified.complete ? verified.feeds.map(feedIdentity) : []);
    if (
      verified.complete &&
      (candidateIdentities.size !== verifiedIdentities.size ||
        [...candidateIdentities].some((identity) => !verifiedIdentities.has(identity)))
    ) {
      errors.push(
        `${step.provider} live verification did not account for every candidate identity`
      );
    }
    if (errors.length > 0) {
      providers.push({
        provider: step.provider,
        mode: step.mode,
        discovered: discovery.discovered,
        validated: verified.complete ? verified.feeds.length : 0,
        liveVerified: verified.complete ? verified.feeds.length : 0,
      });
      return incomplete();
    }

    feeds.push(...verified.feeds);
    providers.push({
      provider: step.provider,
      mode: step.mode,
      discovered: discovery.discovered,
      validated: verified.feeds.length,
      liveVerified: verified.feeds.length,
    });
  }

  const identities = new Set<string>();
  for (const feed of feeds) {
    const identity = feedIdentity(feed);
    if (identities.has(identity)) {
      errors.push('Provider plan contains duplicate feed identities');
      return incomplete();
    }
    identities.add(identity);
  }
  feeds.sort(compareFeeds);
  return { complete: true, feeds, providers, errors: [] };
}

/** Use the reviewed-set policy while preserving the existing provider adapters. */
export function collectReviewedSupportedProviderFeedCollection(
  options: CollectReviewedSupportedProviderFeedCollectionOptions
): Promise<ReviewedSupportedProviderFeedCollectionResult> {
  const collectSeed = options.collectSeedFeeds ?? collectProviderSeedFeeds;
  return collectReviewedSupportedProviderFeedCollectionWithAdapters({
    reviewedManifest: options.reviewedManifest,
    providerPlan: PROVIDER_FEED_COLLECTION_PLAN,
    collectSeedFeeds: (provider) => collectSeed(provider as SeedFeedProvider),
    discoverFeeds: options.discoverFeeds ?? discoverPlannedProvider,
    verifyDiscoveredFeeds: options.verifyDiscoveredFeeds ?? verifyDiscoveredProviderFeeds,
    canonicalizeProviderFeeds: canonicalizeFeedRows,
    normalizeProviderFeed,
    compareFeeds,
    feedIdentity,
  });
}
