import { getDefaultFactory } from '@/lib/oracles/factory';
import type { OracleFeedInsert } from '@/lib/supabase/queries';

import { fetchRedStoneFeedCatalogueWithPartition } from '../../redstoneGateway';
import {
  collectCompleteProviderFeedCollection,
  collectReviewedSupportedProviderFeedCollection,
  discoverBandFeeds,
  discoverDIAFeeds,
  discoverRedStoneFeeds,
  PROVIDER_FEED_COLLECTION_PLAN,
  validateAndCanonicalizeProviderFeeds,
  validateProviderFeedsAgainstReviewedManifest,
  verifyDiscoveredProviderFeeds,
  type ProviderDiscoveryResult,
  type ProviderFeedCollectionResult,
} from '../providerDiscoverers';
import { buildReviewedSupportedManifest } from '../providerFeedManifest';

import type {
  FeedSourceCompleteness,
  ProviderSeedCollection,
  SeedFeedProvider,
} from '../../feedSyncService';

jest.mock('@/lib/oracles/factory', () => ({ getDefaultFactory: jest.fn() }));
jest.mock('../../redstoneGateway', () => ({
  fetchRedStoneFeedCatalogue: jest.fn(),
  fetchRedStoneFeedCatalogueWithPartition: jest.fn(),
  REDSTONE_DATA_SERVICE_ID: 'redstone-primary-prod',
}));

const mockedGetDefaultFactory = getDefaultFactory as jest.MockedFunction<typeof getDefaultFactory>;
const mockedFetchRedStoneCatalogue = jest.mocked(fetchRedStoneFeedCatalogueWithPartition);

const originalFetch = global.fetch;

function makeFeed(provider: string, symbol = 'USD'): OracleFeedInsert {
  return {
    provider,
    symbol,
    chain_id: provider === 'chainlink' ? 1 : 0,
    address: `${provider}-${symbol}`,
    name: `${symbol}/USD`,
    decimals: 8,
    category: 'crypto',
    is_active: true,
    source: 'test-fixture',
  };
}

function reviewedManifest() {
  return buildReviewedSupportedManifest({
    reviewProvenance: {
      reviewedBy: 'oracle-maintainers',
      reviewedAt: '2026-12-11T10:00:00Z',
      reviewReference: 'review://feed-set/test',
    },
    entries: ['BTC', 'ETH'].map((identity) => ({
      provider: 'chainlink',
      chainId: 1,
      identity,
      status: 'reviewed_subset',
      evidenceVersion: 'test-v1',
      evidenceSource: 'https://example.test/catalog',
    })),
    sources: [
      {
        provider: 'chainlink',
        chainId: 1,
        status: 'reviewed_subset',
        evidenceVersion: 'test-v1',
        evidenceSource: 'https://example.test/catalog',
      },
    ],
  });
}

function reviewedPlanManifest(unverifiedProvider?: string) {
  const entries = PROVIDER_FEED_COLLECTION_PLAN.flatMap((step) => {
    const providerRows =
      step.provider === 'twap'
        ? [makeFeed('twap', 'POOL'), makeFeed('twap-token', 'TOKEN')]
        : step.provider === 'twap-token'
          ? []
          : [makeFeed(step.provider)];
    return providerRows.map((feed) => ({
      provider: feed.provider,
      chainId: feed.chain_id,
      identity: feed.symbol.toUpperCase(),
      status:
        feed.provider === unverifiedProvider
          ? ('unverified' as const)
          : ('reviewed_subset' as const),
      evidenceVersion: 'reviewed-plan-v1',
      evidenceSource: 'review://feed-set/test',
    }));
  });
  const sources = [
    ...new Map(entries.map((entry) => [`${entry.provider}:${entry.chainId}`, entry])).values(),
  ].map(({ provider, chainId, status }) => ({
    provider,
    chainId,
    status,
    evidenceVersion: 'reviewed-plan-v1',
    evidenceSource: 'review://feed-set/test',
  }));
  return buildReviewedSupportedManifest({
    reviewProvenance: {
      reviewedBy: 'oracle-maintainers',
      reviewedAt: '2026-12-11T10:00:00Z',
      reviewReference: 'review://feed-set/test',
    },
    entries,
    sources,
  });
}

function bandCompleteness(candidateCount: number): FeedSourceCompleteness {
  const page = {
    requestedKey: null,
    reportedTotal: candidateCount,
    rowCount: candidateCount,
    nextKey: null,
  };
  return {
    status: 'verified',
    candidateCount,
    acceptedCount: candidateCount,
    rejectedCount: 0,
    rejectionReasons: [],
    evidence: {
      kind: 'band-v3-pagination',
      currentFeedsCount: candidateCount,
      allPricesPages: [page],
    },
  };
}

function completeDependencies() {
  const collectSeedFeeds = jest.fn(async (provider: SeedFeedProvider) => {
    const feeds =
      provider === 'twap'
        ? [makeFeed('twap', 'POOL'), makeFeed('twap-token', 'TOKEN')]
        : [makeFeed(provider)];
    return {
      complete: true,
      provider,
      discovered: feeds.length,
      feeds,
      errors: [],
      sourceCompleteness: {
        status: 'unverified',
        candidateCount: feeds.length,
        acceptedCount: feeds.length,
        rejectedCount: 0,
        rejectionReasons: [],
        reason: `${provider} fixture has no documented upstream completeness proof`,
      },
    } satisfies ProviderSeedCollection;
  });
  const discoverFeeds = jest.fn(async (provider: string) => {
    const feeds = [makeFeed(provider)];
    return {
      provider,
      discovered: feeds.length,
      feeds,
      errors: [],
      sourceCompleteness: {
        status: 'unverified',
        candidateCount: feeds.length,
        acceptedCount: feeds.length,
        rejectedCount: 0,
        rejectionReasons: [],
        reason: `${provider} fixture has no documented upstream completeness proof`,
      },
    } satisfies ProviderDiscoveryResult;
  });
  const verifyDiscoveredFeeds = jest.fn(async (_provider, feeds) => ({
    verified: [...feeds],
    failedCount: 0,
  }));
  return { collectSeedFeeds, discoverFeeds, verifyDiscoveredFeeds };
}

describe('provider feed collection contract', () => {
  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('declares the full ordered 13-provider bootstrap plan', () => {
    expect(PROVIDER_FEED_COLLECTION_PLAN).toHaveLength(13);
    expect(PROVIDER_FEED_COLLECTION_PLAN.map(({ provider }) => provider)).toEqual([
      'chainlink',
      'pyth',
      'stork',
      'supra',
      'dia',
      'redstone',
      'api3',
      'winklink',
      'twap',
      'twap-token',
      'reflector',
      'flare',
      'band',
    ]);
  });

  it('canonicalizes metadata and row order without mutating the source rows', () => {
    const source = [
      {
        ...makeFeed('band', 'ZED'),
        metadata: { z: 1, a: { z: 2, a: 3 }, omitted: undefined, negativeZero: -0 },
      },
      makeFeed('band', 'ALPHA'),
    ] as unknown as OracleFeedInsert[];

    const result = validateAndCanonicalizeProviderFeeds({
      provider: 'band',
      discovered: 2,
      feeds: source,
      errors: [],
      sourceCompleteness: bandCompleteness(2),
    });

    expect(result.complete).toBe(true);
    expect(result.feeds.map((feed) => feed.symbol)).toEqual(['ALPHA', 'ZED']);
    expect(JSON.stringify(result.feeds[1].metadata)).toBe(
      '{"a":{"a":3,"z":2},"negativeZero":0,"z":1}'
    );
    expect(source[0].metadata).toHaveProperty('omitted');
  });

  it('returns the same canonical rows for permutations of source rows and metadata keys', () => {
    const first = validateAndCanonicalizeProviderFeeds({
      provider: 'band',
      discovered: 2,
      feeds: [
        { ...makeFeed('band', 'BETA'), metadata: { z: 2, a: 1 } },
        { ...makeFeed('band', 'ALPHA'), metadata: { nested: { z: 4, a: 3 } } },
      ],
      errors: [],
      sourceCompleteness: bandCompleteness(2),
    });
    const second = validateAndCanonicalizeProviderFeeds({
      provider: 'band',
      discovered: 2,
      feeds: [
        { ...makeFeed('band', 'ALPHA'), metadata: { nested: { a: 3, z: 4 } } },
        { ...makeFeed('band', 'BETA'), metadata: { a: 1, z: 2 } },
      ],
      errors: [],
      sourceCompleteness: bandCompleteness(2),
    });

    expect(first.complete).toBe(true);
    expect(second).toEqual(first);
  });

  it('rejects incomplete, errored, malformed, and duplicate provider sources without rows', () => {
    const row = makeFeed('band');
    const incomplete = validateAndCanonicalizeProviderFeeds({
      provider: 'band',
      discovered: 2,
      feeds: [row],
      errors: [],
    });
    const errored = validateAndCanonicalizeProviderFeeds({
      provider: 'band',
      discovered: 1,
      feeds: [row],
      errors: ['quote source unavailable'],
    });
    const duplicated = validateAndCanonicalizeProviderFeeds({
      provider: 'band',
      discovered: 2,
      feeds: [row, row],
      errors: [],
      sourceCompleteness: bandCompleteness(2),
    });
    const malformed = validateAndCanonicalizeProviderFeeds({
      provider: 'band',
      discovered: 1,
      feeds: [{ ...row, metadata: { notJson: Number.NaN } } as OracleFeedInsert],
      errors: [],
      sourceCompleteness: bandCompleteness(1),
    });

    for (const result of [incomplete, errored, duplicated, malformed]) {
      expect(result.complete).toBe(false);
      expect(result.feeds).toEqual([]);
      expect(result.errors.length).toBeGreaterThan(0);
    }
    expect(incomplete.errors.join(' ')).toContain('no upstream total or complete-page evidence');
    expect(duplicated.errors.join(' ')).toContain('duplicate feed identities');
  });

  it.each(['api3', 'flare'])(
    'fails closed when %s returns rows without documented upstream completeness proof',
    (provider) => {
      const result = validateAndCanonicalizeProviderFeeds({
        provider,
        discovered: 1,
        feeds: [makeFeed(provider)],
        errors: [],
        sourceCompleteness: {
          status: 'unverified',
          candidateCount: 1,
          acceptedCount: 1,
          rejectedCount: 0,
          rejectionReasons: [],
          reason: `${provider} response has no documented upstream total or full-page proof`,
        },
      });

      expect(result.complete).toBe(false);
      expect(result.feeds).toEqual([]);
      expect(result.errors.join(' ')).toContain('source completeness is unverified');
    }
  );

  it('does not treat matching source counts as completeness proof without pagination evidence', () => {
    const result = validateAndCanonicalizeProviderFeeds({
      provider: 'band',
      discovered: 1,
      feeds: [makeFeed('band')],
      errors: [],
      sourceCompleteness: {
        status: 'verified',
        candidateCount: 1,
        acceptedCount: 1,
        rejectedCount: 0,
        rejectionReasons: [],
        evidence: {
          kind: 'band-v3-pagination',
          currentFeedsCount: 1,
          allPricesPages: [],
        },
      },
    });

    expect(result.complete).toBe(false);
    expect(result.feeds).toEqual([]);
    expect(result.errors).toContain('band supplied no recognized upstream completeness proof');
  });

  it('marks DIA discovery incomplete when any catalog quote request fails', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ Symbols: ['BTC', 'ETH'] }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          Symbol: 'BTC',
          Name: 'Bitcoin',
          Price: 90_000,
          Time: new Date().toISOString(),
        }),
      })
      .mockResolvedValueOnce({ ok: false, status: 502 }) as never;

    const discovery = await discoverDIAFeeds();
    const validation = validateAndCanonicalizeProviderFeeds(discovery);

    expect(discovery.feeds).toHaveLength(1);
    expect(discovery.errors).toContainEqual(expect.stringContaining('DIA quotation for ETH'));
    expect(validation.complete).toBe(false);
    expect(validation.feeds).toEqual([]);
  });

  it.each([
    [
      'symbol mismatch',
      { Symbol: 'BCH', Price: 90_000, Time: new Date().toISOString() },
      'quotation symbol did not match BTC',
    ],
    [
      'non-positive quote',
      { Symbol: 'BTC', Price: 0, Time: new Date().toISOString() },
      'quotation price was invalid for BTC',
    ],
    [
      'stale quote',
      {
        Symbol: 'BTC',
        Price: 90_000,
        Time: new Date(Date.now() - 73 * 60 * 60 * 1000).toISOString(),
      },
      'quotation timestamp was invalid or stale for BTC',
    ],
  ])(
    'rejects a DIA directory candidate with a %s quote',
    async (_reason, rejectedQuote, expectedRejectionReason) => {
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ Symbols: ['BTC', 'ETH'] }),
        })
        .mockResolvedValueOnce({ ok: true, json: async () => rejectedQuote })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ Symbol: 'ETH', Price: 3_000, Time: new Date().toISOString() }),
        }) as never;

      const discovery = await discoverDIAFeeds();
      const validation = validateAndCanonicalizeProviderFeeds(discovery);

      expect(discovery.discovered).toBe(1);
      expect(discovery.sourceCompleteness).toMatchObject({ candidateCount: 2, rejectedCount: 1 });
      expect(discovery.sourceCompleteness?.rejectionReasons).toEqual([expectedRejectionReason]);
      expect(validation.complete).toBe(false);
      expect(validation.feeds).toEqual([]);
    }
  );

  it('counts and rejects a duplicate DIA directory symbol instead of dropping it', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ Symbols: ['BTC', 'BTC'] }) })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ Symbol: 'BTC', Price: 90_000, Time: new Date().toISOString() }),
      }) as never;

    const discovery = await discoverDIAFeeds();
    const validation = validateAndCanonicalizeProviderFeeds(discovery);

    expect(discovery.discovered).toBe(1);
    expect(discovery.sourceCompleteness).toMatchObject({
      candidateCount: 2,
      acceptedCount: 1,
      rejectedCount: 1,
      status: 'unverified',
    });
    expect(discovery.sourceCompleteness?.rejectionReasons).toEqual([
      'duplicate DIA symbol candidate BTC',
    ]);
    expect(validation.complete).toBe(false);
    expect(validation.feeds).toEqual([]);
  });

  it('parses the documented DIA Symbols object and fails closed on an unknown directory shape', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ Symbols: ['BTC'] }) })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ Symbol: 'BTC', Price: 90_000, Time: new Date().toISOString() }),
      }) as never;

    const documentedShape = await discoverDIAFeeds();
    expect(documentedShape.feeds).toHaveLength(1);
    expect(documentedShape.sourceCompleteness).toMatchObject({
      candidateCount: 1,
      acceptedCount: 1,
    });

    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ symbols: ['BTC'] }),
    }) as never;
    const malformedShape = await discoverDIAFeeds();
    expect(malformedShape.feeds).toEqual([]);
    expect(malformedShape.errors).toContain(
      'DIA symbols directory did not match the documented Symbols array shape'
    );
  });
});

describe('reviewed supported collection validation', () => {
  it('accepts the exact reviewed subset and returns canonical rows plus manifest bytes', () => {
    const built = reviewedManifest();
    expect(built.complete).toBe(true);
    if (!built.complete) return;

    const result = validateProviderFeedsAgainstReviewedManifest(
      [makeFeed('chainlink', 'ETH'), makeFeed('chainlink', 'BTC')],
      built.manifest
    );
    expect(result.complete).toBe(true);
    if (result.complete) {
      expect(result.feeds.map((feed) => feed.symbol)).toEqual(['BTC', 'ETH']);
      expect(result.canonicalManifestJson).toBe(built.canonicalJson);
      expect(result.manifest.canonicalCount).toBe(2);
    }
  });

  it.each([
    ['missing row', [makeFeed('chainlink', 'BTC')]],
    [
      'unreviewed row',
      [makeFeed('chainlink', 'BTC'), makeFeed('chainlink', 'ETH'), makeFeed('chainlink', 'SOL')],
    ],
    [
      'duplicate row',
      [makeFeed('chainlink', 'BTC'), makeFeed('chainlink', 'BTC'), makeFeed('chainlink', 'ETH')],
    ],
  ])('fails closed on a %s', (_label, feeds) => {
    const built = reviewedManifest();
    expect(built.complete).toBe(true);
    if (!built.complete) return;

    const result = validateProviderFeedsAgainstReviewedManifest(feeds, built.manifest);
    expect(result.complete).toBe(false);
    expect(result.feeds).toEqual([]);
  });

  it('fails closed for manifest entries whose source status is unverified', () => {
    const built = buildReviewedSupportedManifest({
      reviewProvenance: {
        reviewedBy: 'oracle-maintainers',
        reviewedAt: '2026-12-11T10:00:00Z',
        reviewReference: 'review://feed-set/test',
      },
      entries: [
        {
          provider: 'twap',
          chainId: 0,
          identity: 'POOL/USD',
          status: 'unverified',
          evidenceVersion: 'seed-v1',
          evidenceSource: 'repository seed snapshot',
        },
      ],
      sources: [
        {
          provider: 'twap',
          chainId: 0,
          status: 'unverified',
          evidenceVersion: 'seed-v1',
          evidenceSource: 'repository seed snapshot',
        },
      ],
    });
    expect(built.complete).toBe(true);
    if (!built.complete) return;

    const result = validateProviderFeedsAgainstReviewedManifest(
      [makeFeed('twap', 'POOL/USD')],
      built.manifest
    );
    expect(result.complete).toBe(false);
    expect(result.errors.join(' ')).toContain('is unverified and cannot enter');
  });

  it('requires matching runtime snapshot evidence when validating upstream-complete rows', () => {
    const proof = {
      kind: 'flare-get-supported-feed-ids' as const,
      snapshot: { kind: 'evm-block' as const, height: 456, hash: '0xflare456' },
      expectedIdentities: ['BTC'],
      observedIdentities: ['BTC'],
    };
    const built = buildReviewedSupportedManifest({
      reviewProvenance: {
        reviewedBy: 'oracle-maintainers',
        reviewedAt: '2026-12-11T10:00:00Z',
        reviewReference: 'review://flare/snapshot-456',
      },
      entries: [
        {
          provider: 'flare',
          chainId: 14,
          identity: 'BTC',
          status: 'upstream_complete',
          evidenceVersion: 'flare-api-v1',
          evidenceSource: 'https://docs.example.test/flare',
        },
      ],
      sources: [
        {
          provider: 'flare',
          chainId: 14,
          status: 'upstream_complete',
          evidenceVersion: 'flare-api-v1',
          evidenceSource: 'https://docs.example.test/flare',
          upstreamProof: proof,
        },
      ],
    });
    expect(built.complete).toBe(true);
    if (!built.complete) return;
    const rows = [{ ...makeFeed('flare', 'BTC'), chain_id: 14 }];

    expect(validateProviderFeedsAgainstReviewedManifest(rows, built.manifest)).toMatchObject({
      complete: false,
    });
    expect(
      validateProviderFeedsAgainstReviewedManifest(rows, built.manifest, [
        { provider: 'flare', chainId: 14, proof },
      ])
    ).toMatchObject({ complete: true });
  });

  it('collects and live-verifies the reviewed 13-provider plan without requiring upstream-wide completeness', async () => {
    const built = reviewedPlanManifest();
    expect(built.complete).toBe(true);
    if (!built.complete) return;
    const dependencies = completeDependencies();

    const result = await collectReviewedSupportedProviderFeedCollection({
      reviewedManifest: built.manifest,
      ...dependencies,
    });

    expect(result.complete).toBe(true);
    if (result.complete) {
      expect(result.feeds).toHaveLength(13);
      expect(result.manifest.canonicalCount).toBe(13);
      expect(result.providers).toHaveLength(13);
      expect(result.canonicalManifestJson).toBe(built.canonicalJson);
    }
    expect(dependencies.collectSeedFeeds).toHaveBeenCalledTimes(4);
    expect(dependencies.discoverFeeds).toHaveBeenCalledTimes(8);
    expect(dependencies.verifyDiscoveredFeeds).toHaveBeenCalledTimes(8);
  });

  it('fails closed when a selected feed is missing from an otherwise successful discovery', async () => {
    const built = reviewedPlanManifest();
    expect(built.complete).toBe(true);
    if (!built.complete) return;
    const dependencies = completeDependencies();
    dependencies.discoverFeeds.mockImplementation(async (provider) => {
      const feeds = [makeFeed(provider, provider === 'dia' ? 'OTHER' : 'USD')];
      return { provider, discovered: feeds.length, feeds, errors: [] };
    });

    const result = await collectReviewedSupportedProviderFeedCollection({
      reviewedManifest: built.manifest,
      ...dependencies,
    });

    expect(result.complete).toBe(false);
    expect(result.feeds).toEqual([]);
    expect(result.errors.join(' ')).toContain('dia chain 0 omitted reviewed identity USD');
  });

  it('rejects unverified manifest sources before calling collection dependencies', async () => {
    const built = reviewedPlanManifest('pyth');
    expect(built.complete).toBe(true);
    if (!built.complete) return;
    const dependencies = completeDependencies();

    const result = await collectReviewedSupportedProviderFeedCollection({
      reviewedManifest: built.manifest,
      ...dependencies,
    });

    expect(result.complete).toBe(false);
    expect(result.feeds).toEqual([]);
    expect(result.errors.join(' ')).toContain('pyth chain 0 is unverified');
    expect(dependencies.collectSeedFeeds).not.toHaveBeenCalled();
    expect(dependencies.discoverFeeds).not.toHaveBeenCalled();
  });

  it('requires an upstream-complete provider response to match the pinned manifest identity set', async () => {
    const identities = ['BTC', 'ETH'];
    const upstreamProof = {
      kind: 'flare-get-supported-feed-ids' as const,
      snapshot: { kind: 'evm-block' as const, height: 456, hash: '0xflare456' },
      expectedIdentities: identities,
      observedIdentities: identities,
    };
    const built = buildReviewedSupportedManifest({
      reviewProvenance: {
        reviewedBy: 'oracle-maintainers',
        reviewedAt: '2026-12-11T10:00:00Z',
        reviewReference: 'review://flare/snapshot-456',
      },
      entries: identities.map((identity) => ({
        provider: 'flare',
        chainId: 14,
        identity,
        status: 'upstream_complete',
        evidenceVersion: 'flare-api-v1',
        evidenceSource: 'https://docs.example.test/flare',
      })),
      sources: [
        {
          provider: 'flare',
          chainId: 14,
          status: 'upstream_complete',
          evidenceVersion: 'flare-api-v1',
          evidenceSource: 'https://docs.example.test/flare',
          upstreamProof,
        },
      ],
    });
    expect(built.complete).toBe(true);
    if (!built.complete) return;
    const flareFeeds = identities.map((symbol) => ({ ...makeFeed('flare', symbol), chain_id: 14 }));
    const result = await collectReviewedSupportedProviderFeedCollection({
      reviewedManifest: built.manifest,
      discoverFeeds: async () => ({
        provider: 'flare',
        discovered: flareFeeds.length,
        feeds: flareFeeds,
        errors: [],
        upstreamSnapshotEvidence: [{ provider: 'flare', chainId: 14, proof: upstreamProof }],
      }),
      verifyDiscoveredFeeds: async (_provider, feeds) => ({ verified: [...feeds], failedCount: 0 }),
      collectSeedFeeds: jest.fn(),
    });

    expect(result.complete).toBe(true);
    if (result.complete) expect(result.feeds.map((feed) => feed.symbol)).toEqual(identities);

    const withUnexpectedIdentity = await collectReviewedSupportedProviderFeedCollection({
      reviewedManifest: built.manifest,
      discoverFeeds: async () => {
        const feeds = [...flareFeeds, { ...makeFeed('flare', 'SOL'), chain_id: 14 }];
        return {
          provider: 'flare',
          discovered: feeds.length,
          feeds,
          errors: [],
          upstreamSnapshotEvidence: [{ provider: 'flare', chainId: 14, proof: upstreamProof }],
        };
      },
      verifyDiscoveredFeeds: async (_provider, feeds) => ({ verified: [...feeds], failedCount: 0 }),
      collectSeedFeeds: jest.fn(),
    });
    expect(withUnexpectedIdentity.complete).toBe(false);
    expect(withUnexpectedIdentity.errors.join(' ')).toContain(
      'rows do not match its upstream-complete identity set'
    );
  });
});

describe('provider source evidence and collection', () => {
  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('reads the full Band current feed list, paginates all_prices, and validates every reading', async () => {
    const feed = (signal_id: string) => ({
      signal_id,
      interval: '60',
      deviation_basis_point: '50',
    });
    const reading = (signal_id: string) => ({
      status: 'PRICE_STATUS_AVAILABLE',
      signal_id,
      price: '1000000000',
      timestamp: String(Math.floor(Date.now() / 1000)),
    });
    global.fetch = jest.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const pageKey = url.searchParams.get('pagination.key');
      if (url.pathname.endsWith('/current_feeds')) {
        return Promise.resolve({
          ok: true,
          json: async () =>
            pageKey
              ? {
                  current_feeds: {
                    feeds: [feed('CS:BTC-USD'), feed('CS:ETH-USD'), feed('CS:ADA-USD')],
                  },
                }
              : {
                  current_feeds: {
                    feeds: [feed('CS:BTC-USD'), feed('CS:ETH-USD'), feed('CS:ADA-USD')],
                  },
                },
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () =>
          pageKey
            ? { prices: [reading('CS:ADA-USD')], pagination: { next_key: '', total: '3' } }
            : {
                prices: [reading('CS:BTC-USD'), reading('CS:ETH-USD')],
                pagination: { next_key: 'price-page-2', total: '3' },
              },
      });
    }) as never;

    const discovery = await discoverBandFeeds();
    const validation = validateAndCanonicalizeProviderFeeds(discovery);

    expect(discovery.discovered).toBe(3);
    expect(discovery.sourceCompleteness).toMatchObject({
      candidateCount: 3,
      acceptedCount: 3,
      rejectedCount: 0,
      status: 'verified',
      evidence: { kind: 'band-v3-pagination' },
    });
    expect(validation.complete).toBe(true);
    expect(validation.feeds).toHaveLength(3);
    expect(global.fetch).toHaveBeenCalledTimes(3);
    for (const [input] of (global.fetch as jest.Mock).mock.calls) {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/all_prices')) {
        expect(url.searchParams.get('pagination.limit')).toBe('500');
        expect(url.searchParams.get('pagination.count_total')).toBe('true');
      } else {
        expect(url.pathname.endsWith('/current_feeds')).toBe(true);
        expect(url.searchParams.has('pagination.limit')).toBe(false);
      }
    }
  });

  it('fails closed when the Band current_feeds response omits its feed list', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          current_feeds: { status: 'OK' },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          prices: [
            {
              status: 'PRICE_STATUS_AVAILABLE',
              signal_id: 'CS:BTC-USD',
              price: '1000000000',
              timestamp: String(Math.floor(Date.now() / 1000)),
            },
            {
              status: 'PRICE_STATUS_AVAILABLE',
              signal_id: 'CS:ETH-USD',
              price: '1000000000',
              timestamp: String(Math.floor(Date.now() / 1000)),
            },
          ],
          pagination: { next_key: '', total: '2' },
        }),
      }) as never;

    const discovery = await discoverBandFeeds();
    const validation = validateAndCanonicalizeProviderFeeds(discovery);

    expect(discovery.sourceCompleteness?.status).toBe('unverified');
    expect(discovery.sourceCompleteness?.reason).toContain(
      'current_feeds response did not contain its complete feeds list'
    );
    expect(validation.complete).toBe(false);
    expect(validation.feeds).toEqual([]);
  });

  it('fails closed when a Band all_prices page chain omits rows from its reported total', async () => {
    global.fetch = jest.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/current_feeds')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            current_feeds: {
              feeds: [{ signal_id: 'CS:BTC-USD' }],
              pagination: { total: '1' },
            },
          }),
        });
      }
      if (!url.searchParams.has('pagination.key')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            prices: [
              {
                status: 'PRICE_STATUS_AVAILABLE',
                signal_id: 'CS:BTC-USD',
                price: '1000000000',
                timestamp: String(Math.floor(Date.now() / 1000)),
              },
            ],
            pagination: { next_key: 'prices-page-2', total: '2' },
          }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ prices: [], pagination: { total: '2' } }),
      });
    }) as never;

    const discovery = await discoverBandFeeds();
    const validation = validateAndCanonicalizeProviderFeeds(discovery);

    expect(discovery.sourceCompleteness?.status).toBe('unverified');
    expect(discovery.sourceCompleteness?.rejectionReasons).toContain(
      'all_prices terminated after 1 rows but reported 2'
    );
    expect(validation.complete).toBe(false);
    expect(validation.feeds).toEqual([]);
  });

  it('fails closed when a complete Band candidate page omits one live reading', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          current_feeds: {
            feeds: [{ signal_id: 'CS:BTC-USD' }, { signal_id: 'CS:ETH-USD' }],
            pagination: { next_key: '', total: '2' },
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          prices: [
            {
              status: 'PRICE_STATUS_AVAILABLE',
              signal_id: 'CS:BTC-USD',
              price: '1000000000',
              timestamp: String(Math.floor(Date.now() / 1000)),
            },
          ],
          pagination: { next_key: '', total: '1' },
        }),
      }) as never;

    const discovery = await discoverBandFeeds();
    const validation = validateAndCanonicalizeProviderFeeds(discovery);

    expect(discovery.discovered).toBe(1);
    expect(discovery.sourceCompleteness).toMatchObject({ candidateCount: 2, rejectedCount: 1 });
    expect(discovery.sourceCompleteness?.rejectionReasons).toContain(
      'missing live reading for CS:ETH-USD'
    );
    expect(validation.complete).toBe(false);
    expect(validation.feeds).toEqual([]);
  });

  it('uses direct provider clients for live verification without a database fallback', async () => {
    const getPrice = jest.fn().mockResolvedValue({ price: 12, timestamp: Date.now() });
    mockedGetDefaultFactory.mockReturnValue({
      getClient: () => ({ getPrice }),
    } as never);

    const result = await verifyDiscoveredProviderFeeds('flare', [makeFeed('flare')]);

    expect(result).toEqual({ verified: [makeFeed('flare')], failedCount: 0 });
    expect(getPrice).toHaveBeenCalledTimes(1);
  });

  it('fails preverified feeds whose positive observation is stale', async () => {
    const now = Date.now();
    const fresh = {
      ...makeFeed('redstone', 'FRESH'),
      metadata: { preverified: true, discoveredValue: 12, discoveredTimestamp: now },
    };
    const stale = {
      ...makeFeed('redstone', 'STALE'),
      metadata: {
        preverified: true,
        discoveredValue: 12,
        discoveredTimestamp: now - 2 * 60 * 60 * 1000,
      },
    };

    const result = await verifyDiscoveredProviderFeeds('redstone', [fresh, stale]);

    expect(result.verified).toEqual([fresh]);
    expect(result.failedCount).toBe(1);
  });

  it('preserves the ordered 13-provider plan but publishes no rows without source proof', async () => {
    const dependencies = completeDependencies();

    const result = await collectCompleteProviderFeedCollection(dependencies);

    expect(result.complete).toBe(false);
    expect(result.feeds).toEqual([]);
    expect(result.providers.map(({ provider }) => provider)).toEqual(['chainlink']);
    expect(result.errors.join(' ')).toContain('source completeness is unverified');
    expect(dependencies.collectSeedFeeds).not.toHaveBeenCalled();
    expect(dependencies.discoverFeeds).toHaveBeenCalledTimes(1);
    expect(dependencies.verifyDiscoveredFeeds).not.toHaveBeenCalled();
  });

  it('stops on an incomplete source and exposes no partial rows', async () => {
    const dependencies = completeDependencies();
    dependencies.discoverFeeds.mockImplementationOnce(async (provider) => ({
      provider,
      discovered: 2,
      feeds: [makeFeed(provider)],
      errors: [],
    }));

    const result: ProviderFeedCollectionResult =
      await collectCompleteProviderFeedCollection(dependencies);

    expect(result.complete).toBe(false);
    expect(result.feeds).toEqual([]);
    expect(result.providers.map(({ provider }) => provider)).toEqual(['chainlink']);
    expect(dependencies.verifyDiscoveredFeeds).not.toHaveBeenCalled();
  });

  it('does not run live verification before source completeness is established', async () => {
    const dependencies = completeDependencies();
    dependencies.verifyDiscoveredFeeds.mockResolvedValueOnce({
      verified: [],
      failedCount: 1,
    });

    const result = await collectCompleteProviderFeedCollection(dependencies);

    expect(result.complete).toBe(false);
    expect(result.feeds).toEqual([]);
    expect(result.errors.join(' ')).toContain('source completeness is unverified');
    expect(result.providers.map(({ provider }) => provider)).toEqual(['chainlink']);
    expect(dependencies.verifyDiscoveredFeeds).not.toHaveBeenCalled();
  });
});

describe('RedStone collection completeness', () => {
  afterEach(() => jest.restoreAllMocks());

  it('fails the full provider collection when RedStone filtered a USD candidate', async () => {
    mockedFetchRedStoneCatalogue.mockResolvedValue({
      partitionReconciles: true,
      candidateCount: 2,
      candidateFeedIds: ['BTC', 'OLD'],
      acceptedCount: 1,
      acceptedFeedIds: ['BTC'],
      snapshots: [{ dataFeedId: 'BTC', value: 90_000, timestampMilliseconds: Date.now() }],
      rejectedCount: 1,
      rejectedFeeds: [{ dataFeedId: 'OLD', reason: 'stale-timestamp' }],
    });

    const redstoneDiscovery = await discoverRedStoneFeeds();
    const validation = validateAndCanonicalizeProviderFeeds(redstoneDiscovery);

    expect(redstoneDiscovery.sourceCompleteness).toMatchObject({
      candidateCount: 2,
      acceptedCount: 1,
      rejectedCount: 1,
      status: 'unverified',
    });
    expect(redstoneDiscovery.sourceCompleteness?.rejectionReasons).toEqual([
      'OLD: stale-timestamp',
    ]);
    expect(redstoneDiscovery.sourceCompleteness?.reason).toContain('no upstream total or cursor');
    expect(validation.complete).toBe(false);
    expect(validation.feeds).toEqual([]);
  });
});
