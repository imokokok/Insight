import {
  buildReviewedSupportedManifest,
  verifyReviewedSupportedManifest,
  type ReviewedSupportedProviderFeedManifestInput,
  type ProviderFeedManifestSource,
} from '../providerFeedManifest';

function reviewedInput(): ReviewedSupportedProviderFeedManifestInput {
  return {
    reviewProvenance: {
      reviewedBy: 'oracle-maintainers',
      reviewedAt: '2026-12-11T10:00:00Z',
      reviewReference: 'review://provider-catalog/2026-12',
    },
    entries: [
      {
        provider: 'chainlink',
        chainId: 1,
        identity: 'ETH/USD',
        status: 'reviewed_subset',
        evidenceVersion: 'catalog-2026-12',
        evidenceSource: 'https://data.chain.link/feeds/ethereum/mainnet',
      },
      {
        provider: 'chainlink',
        chainId: 1,
        identity: 'BTC/USD',
        status: 'reviewed_subset',
        evidenceVersion: 'catalog-2026-12',
        evidenceSource: 'https://data.chain.link/feeds/ethereum/mainnet',
      },
    ],
    sources: [
      {
        provider: 'chainlink',
        chainId: 1,
        status: 'reviewed_subset',
        evidenceVersion: 'catalog-2026-12',
        evidenceSource: 'https://data.chain.link/feeds/ethereum/mainnet',
      },
    ],
  };
}

function upstreamSource(
  provider: 'band' | 'flare' | 'reflector',
  chainId: number,
  identities: string[]
): ProviderFeedManifestSource {
  const proof = {
    band: {
      kind: 'band-v3-current-feeds-and-all-prices',
      snapshot: { kind: 'cosmos-block', height: 123, hash: 'band-block-123' },
    },
    flare: {
      kind: 'flare-get-supported-feed-ids',
      snapshot: { kind: 'evm-block', height: 456, hash: '0xflare456' },
    },
    reflector: {
      kind: 'reflector-sep40-assets',
      snapshot: { kind: 'stellar-ledger', height: 789, hash: 'stellar-ledger-789' },
    },
  }[provider];
  return {
    provider,
    chainId,
    status: 'upstream_complete',
    evidenceVersion: 'api-v1',
    evidenceSource: `https://docs.example.test/${provider}`,
    upstreamProof: {
      ...proof,
      expectedIdentities: identities,
      observedIdentities: identities,
    } as ProviderFeedManifestSource['upstreamProof'],
  };
}

const invalidInputCases: Array<
  [string, (input: ReviewedSupportedProviderFeedManifestInput) => unknown]
> = [
  [
    'reviewer',
    (input) => ({ ...input, reviewProvenance: { ...input.reviewProvenance, reviewedBy: '' } }),
  ],
  [
    'entry evidence source',
    (input) => ({ ...input, entries: [{ ...input.entries[0], evidenceSource: '' }] }),
  ],
  [
    'source evidence version',
    (input) => ({ ...input, sources: [{ ...input.sources[0], evidenceVersion: '' }] }),
  ],
  [
    'review timestamp',
    (input) => ({
      ...input,
      reviewProvenance: { ...input.reviewProvenance, reviewedAt: 'yesterday' },
    }),
  ],
];

describe('reviewed supported provider-feed manifest', () => {
  it('creates deterministic canonical JSON, entry count, and SHA-256 independent of input order', () => {
    const input = reviewedInput();
    const first = buildReviewedSupportedManifest(input);
    const second = buildReviewedSupportedManifest({
      ...input,
      entries: [...input.entries].reverse(),
      sources: [...input.sources].reverse(),
    });

    expect(first.complete).toBe(true);
    expect(second.complete).toBe(true);
    if (!first.complete || !second.complete) return;
    expect(first.canonicalJson).toBe(second.canonicalJson);
    expect(first.manifest.canonicalCount).toBe(2);
    expect(first.manifest.canonicalSha256).toBe(
      '65d26b3bcb423ce9684d426beccf9c718a5fa31553fb5357e851e4bc95cade42'
    );
    expect(first.manifest.canonicalSha256).toBe(second.manifest.canonicalSha256);
    expect(first.manifest.entries.map((entry) => entry.identity)).toEqual(['BTC/USD', 'ETH/USD']);
  });

  it.each(invalidInputCases)('fails closed when %s is missing or invalid', (_name, mutate) => {
    const result = buildReviewedSupportedManifest(mutate(reviewedInput()));
    expect(result.complete).toBe(false);
  });

  it('rejects duplicate identities and entry/source status disagreements', () => {
    const input = reviewedInput();
    const duplicate = buildReviewedSupportedManifest({
      ...input,
      entries: [...input.entries, input.entries[0]],
    });
    const mismatch = buildReviewedSupportedManifest({
      ...input,
      entries: input.entries.map((entry) => ({ ...entry, status: 'unverified' as const })),
    });

    expect(duplicate).toMatchObject({ complete: false });
    if (!duplicate.complete) expect(duplicate.errors.join(' ')).toContain('duplicate identity');
    expect(mismatch).toMatchObject({ complete: false });
  });

  it.each([
    ['band', 0, 'BTC/USD'],
    ['flare', 14, 'ETH/USD'],
    ['reflector', 0, 'XLM/USD'],
  ] as const)(
    'allows %s upstream_complete only with a fixed snapshot and exact set evidence',
    (provider, chainId, identity) => {
      const source = upstreamSource(provider, chainId, [identity]);
      const result = buildReviewedSupportedManifest({
        ...reviewedInput(),
        entries: [
          {
            provider,
            chainId,
            identity,
            status: 'upstream_complete',
            evidenceVersion: 'catalog-at-snapshot',
            evidenceSource: `https://docs.example.test/${provider}`,
          },
        ],
        sources: [source],
      });

      expect(result.complete).toBe(true);
    }
  );

  it('rejects a provider outside the reviewed upstream-complete allowlist', () => {
    const input = reviewedInput();
    const entry = {
      ...input.entries[0],
      provider: 'api3',
      status: 'upstream_complete' as const,
    };
    const source: ProviderFeedManifestSource = {
      provider: 'api3',
      chainId: 1,
      status: 'upstream_complete',
      evidenceVersion: 'api-v1',
      evidenceSource: 'https://docs.example.test/api3',
      upstreamProof: {
        kind: 'flare-get-supported-feed-ids',
        snapshot: { kind: 'evm-block', height: 10, hash: '0x10' },
        expectedIdentities: [entry.identity],
        observedIdentities: [entry.identity],
      },
    };

    const result = buildReviewedSupportedManifest({
      ...input,
      entries: [entry],
      sources: [source],
    });
    expect(result.complete).toBe(false);
    if (!result.complete)
      expect(result.errors.join(' ')).toContain('api3 cannot be marked upstream_complete');
  });

  it('rejects missing fixed-snapshot fields, partial sets, and duplicate source identities', () => {
    const input = reviewedInput();
    const bandSource = upstreamSource('band', 0, ['BTC/USD', 'ETH/USD']);
    const badSnapshot = {
      ...bandSource,
      upstreamProof: {
        ...bandSource.upstreamProof!,
        snapshot: { kind: 'cosmos-block', height: -1, hash: '' },
      },
    };
    const partialSet = {
      ...bandSource,
      upstreamProof: {
        ...bandSource.upstreamProof!,
        observedIdentities: ['BTC/USD'],
      },
    };
    const duplicateProof = {
      ...bandSource,
      upstreamProof: {
        ...bandSource.upstreamProof!,
        expectedIdentities: ['BTC/USD', 'BTC/USD'],
      },
    };
    const entries = ['BTC/USD', 'ETH/USD'].map((identity) => ({
      provider: 'band',
      chainId: 0,
      identity,
      status: 'upstream_complete' as const,
      evidenceVersion: 'snapshot-v1',
      evidenceSource: 'https://docs.example.test/band',
    }));

    for (const source of [badSnapshot, partialSet, duplicateProof]) {
      const result = buildReviewedSupportedManifest({ ...input, entries, sources: [source] });
      expect(result.complete).toBe(false);
    }
  });

  it('permits a reviewed subset while keeping unverified separate from upstream completeness', () => {
    const input = reviewedInput();
    const result = buildReviewedSupportedManifest({
      ...input,
      entries: input.entries.map((entry) => ({ ...entry, status: 'reviewed_subset' as const })),
      sources: [
        {
          ...input.sources[0],
          status: 'reviewed_subset',
        },
      ],
    });

    expect(result.complete).toBe(true);
    if (result.complete) expect(result.manifest.scope).toBe('reviewed_supported_manifest');
  });

  it('recomputes count and digest and rejects tampered manifests or unknown fields', () => {
    const built = buildReviewedSupportedManifest(reviewedInput());
    expect(built.complete).toBe(true);
    if (!built.complete) return;

    expect(verifyReviewedSupportedManifest(built.manifest)).toMatchObject({ complete: true });
    expect(
      verifyReviewedSupportedManifest({
        ...built.manifest,
        canonicalSha256: '0'.repeat(64),
      })
    ).toMatchObject({ complete: false });
    expect(
      verifyReviewedSupportedManifest({
        ...built.manifest,
        canonicalCount: built.manifest.canonicalCount + 1,
      })
    ).toMatchObject({ complete: false });
    expect(verifyReviewedSupportedManifest({ ...built.manifest, ignoredField: true })).toEqual({
      complete: false,
      errors: ['Manifest contains unsupported fields'],
    });
  });
});
