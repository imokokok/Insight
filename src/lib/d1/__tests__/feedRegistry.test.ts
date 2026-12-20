import type { OracleFeed } from '@/lib/supabase/queries';
import { canonicalRegistry } from '@/lib/turso/price/controlPlaneRepository';

import {
  canonicalFeedRegistryHash,
  FEED_REGISTRY_KEY,
  readActiveFeedRegistry,
  FeedRegistryUnavailableError,
} from '../feedRegistry';

const NOW = Date.UTC(2026, 11, 15, 0, 0, 0);
const PUBLISHED_AT = NOW - 60_000;
const VERSION = 'registry-v1';

interface RegistryVersionFixture {
  active_version: unknown;
  format_version: unknown;
  target_schema_version: unknown;
  published_at_ms: unknown;
  row_count: unknown;
  canonical_rows_sha256: unknown;
  source_cutoff_utc: unknown;
}

interface FeedRowFixture {
  row_ordinal: unknown;
  provider: unknown;
  symbol: unknown;
  chain_id: unknown;
  address: unknown;
  name: unknown;
  decimals: unknown;
  category: unknown;
  is_active: unknown;
  source: unknown;
  metadata_json: unknown;
}

function feed(
  provider: string,
  symbol: string,
  chain_id: number,
  metadata: Record<string, unknown> | null = null
): OracleFeed {
  return {
    provider,
    symbol,
    chain_id,
    address: `${symbol.toLowerCase()}-address`,
    name: `${symbol} token`,
    decimals: 8,
    category: 'crypto',
    is_active: true,
    source: 'registry-test',
    metadata,
  };
}

function toRow(value: OracleFeed, row_ordinal: number): FeedRowFixture {
  return {
    row_ordinal,
    provider: value.provider,
    symbol: value.symbol,
    chain_id: value.chain_id,
    address: value.address,
    name: value.name,
    decimals: value.decimals,
    category: value.category,
    is_active: 1,
    source: value.source,
    metadata_json: value.metadata === null ? null : JSON.stringify(value.metadata),
  };
}

function versionRow(
  feeds: readonly OracleFeed[],
  overrides: Partial<RegistryVersionFixture> = {}
): RegistryVersionFixture {
  return {
    active_version: VERSION,
    format_version: 1,
    target_schema_version: 1,
    published_at_ms: PUBLISHED_AT,
    row_count: feeds.length,
    canonical_rows_sha256: canonicalFeedRegistryHash(feeds),
    source_cutoff_utc: new Date(PUBLISHED_AT - 60_000).toISOString(),
    ...overrides,
  };
}

function mockDatabase(
  metadata: RegistryVersionFixture | null,
  rows: FeedRowFixture[],
  options: {
    throwMetadata?: Error;
    throwPage?: Error;
    pageSuccess?: boolean;
    omitPageSuccess?: boolean;
  } = {}
) {
  const sessions: Array<string | undefined> = [];
  const pageLimits: number[] = [];
  const pageAfterOrdinals: number[] = [];
  let pageReads = 0;
  return {
    database: {
      withSession(bookmark?: string) {
        sessions.push(bookmark);
        return {
          prepare(sql: string) {
            let values: unknown[] = [];
            return {
              bind(...bound: unknown[]) {
                values = bound;
                return this;
              },
              async first<T>() {
                expect(sql).toContain('feed_registry_state');
                expect(values).toEqual([FEED_REGISTRY_KEY]);
                if (options.throwMetadata) throw options.throwMetadata;
                return metadata as T | null;
              },
              async all<T>() {
                expect(sql).toContain('feed_registry_rows');
                pageReads += 1;
                if (options.throwPage) throw options.throwPage;
                const [, version, afterOrdinal, limit] = values as [string, string, number, number];
                expect(version).toBe(VERSION);
                pageLimits.push(limit);
                pageAfterOrdinals.push(afterOrdinal);
                const results = rows
                  .filter((row) => Number(row.row_ordinal) > afterOrdinal)
                  .sort((left, right) => Number(left.row_ordinal) - Number(right.row_ordinal))
                  .slice(0, limit) as T[];
                if (options.omitPageSuccess)
                  return { results } as { results: T[]; success: boolean };
                return { success: options.pageSuccess ?? true, results };
              },
            };
          },
        };
      },
    },
    sessions,
    pageLimits,
    pageAfterOrdinals,
    get pageReads() {
      return pageReads;
    },
  };
}

function expectUnavailable(promise: Promise<unknown>): Promise<void> {
  return expect(promise).rejects.toBeInstanceOf(FeedRegistryUnavailableError);
}

describe('D1 active feed registry reader', () => {
  it('pins an immutable version in one first-primary session and reads bounded ordinal pages', async () => {
    const feeds = Array.from({ length: 5 }, (_, index) =>
      feed(index % 2 ? 'chainlink' : 'dia', `ASSET${index}`, index + 1, { b: 2, a: { y: 1, x: 0 } })
    );
    const fixture = mockDatabase(versionRow(feeds), feeds.map(toRow));

    const snapshot = await readActiveFeedRegistry(fixture.database, {
      nowMs: NOW,
      pageSize: 2,
    });

    expect(snapshot.feeds).toEqual(feeds);
    expect(snapshot.version).toBe(VERSION);
    expect(snapshot.versionHash).toBe(canonicalFeedRegistryHash(feeds));
    expect(snapshot.freshnessDeadlineMs).toBe(PUBLISHED_AT - 60_000 + 24 * 60 * 60 * 1_000);
    expect(fixture.sessions).toEqual(['first-primary']);
    expect(fixture.pageLimits).toEqual([2, 2, 2]);
    expect(fixture.pageAfterOrdinals).toEqual([-1, 1, 3]);
  });

  it('uses stable canonical hash independent of page order and JSON object key order', () => {
    const left = [feed('dia', 'ETH', 1, { nested: { a: 1, b: 2 } }), feed('chainlink', 'BTC', 1)];
    const right = [feed('chainlink', 'BTC', 1), feed('dia', 'ETH', 1, { nested: { b: 2, a: 1 } })];
    expect(canonicalFeedRegistryHash(left)).toBe(canonicalFeedRegistryHash(right));
    // Since the Turso v11 registry extension, the Turso canonical payload
    // also carries the registry-state columns, so the two planes hash
    // different projections by design; only each plane's own determinism is
    // asserted here.
    expect(canonicalRegistry(left).versionHash).toBe(canonicalRegistry(right).versionHash);
  });

  it('matches the independent canonical feed registry golden vector', () => {
    const vector = feed('dia', 'ETH', 1, {
      confidence: 0.99,
      nested: { b: 2, a: 1 },
    });
    expect(canonicalFeedRegistryHash([vector])).toBe(
      'd599c94dc2960198d7a712364a3d18c949be3e44f3c5f90aa4318e639abdacb8'
    );
  });

  it('accepts a valid authoritative empty registry and probes that no rows exist', async () => {
    const fixture = mockDatabase(versionRow([]), []);

    await expect(readActiveFeedRegistry(fixture.database, { nowMs: NOW })).resolves.toMatchObject({
      feeds: [],
      version: VERSION,
      versionHash: canonicalFeedRegistryHash([]),
    });
    expect(fixture.pageLimits).toEqual([1]);
    expect(fixture.pageReads).toBe(1);
  });

  it('rejects a missing pointer or version metadata', async () => {
    const missing = mockDatabase(null, []);
    await expectUnavailable(readActiveFeedRegistry(missing.database, { nowMs: NOW }));
  });

  it('rejects stale publication or source cutoffs, future dates, and malformed metadata', async () => {
    const feeds: OracleFeed[] = [];
    const maxAgeMs = 24 * 60 * 60 * 1_000;
    const stale = mockDatabase(versionRow(feeds, { published_at_ms: NOW - maxAgeMs - 1 }), []);
    await expectUnavailable(readActiveFeedRegistry(stale.database, { nowMs: NOW }));

    const staleSource = mockDatabase(
      versionRow(feeds, { source_cutoff_utc: new Date(NOW - maxAgeMs - 1).toISOString() }),
      []
    );
    await expectUnavailable(readActiveFeedRegistry(staleSource.database, { nowMs: NOW }));

    const exactSourceBoundary = mockDatabase(
      versionRow(feeds, { source_cutoff_utc: new Date(NOW - maxAgeMs).toISOString() }),
      []
    );
    await expect(
      readActiveFeedRegistry(exactSourceBoundary.database, { nowMs: NOW })
    ).resolves.toMatchObject({ freshnessDeadlineMs: NOW });

    const exactPublicationBoundary = mockDatabase(
      versionRow(feeds, {
        published_at_ms: NOW - maxAgeMs,
        source_cutoff_utc: new Date(NOW - maxAgeMs).toISOString(),
      }),
      []
    );
    await expect(
      readActiveFeedRegistry(exactPublicationBoundary.database, { nowMs: NOW })
    ).resolves.toMatchObject({ freshnessDeadlineMs: NOW });

    const future = mockDatabase(versionRow(feeds, { published_at_ms: NOW + 1 }), []);
    await expectUnavailable(readActiveFeedRegistry(future.database, { nowMs: NOW }));

    const futureSource = mockDatabase(
      versionRow(feeds, { source_cutoff_utc: new Date(NOW + 1).toISOString() }),
      []
    );
    await expectUnavailable(readActiveFeedRegistry(futureSource.database, { nowMs: NOW }));

    for (const source_cutoff_utc of [
      'tomorrow',
      '2026-02-30T00:00:00.000Z',
      '2026-12-15T00:00:00Z',
      '2026-12-15T00:00:00.1Z',
    ]) {
      const invalidCutoff = mockDatabase(versionRow(feeds, { source_cutoff_utc }), []);
      await expectUnavailable(readActiveFeedRegistry(invalidCutoff.database, { nowMs: NOW }));
    }

    const unsupportedSchema = mockDatabase(versionRow(feeds, { target_schema_version: 2 }), []);
    await expectUnavailable(readActiveFeedRegistry(unsupportedSchema.database, { nowMs: NOW }));
  });

  it('rejects missing pages, non-contiguous ordinals, duplicate keys, and extra rows', async () => {
    const feeds = [feed('dia', 'ETH', 1), feed('dia', 'BTC', 1)];
    const missingPage = mockDatabase(versionRow(feeds), [toRow(feeds[0], 0)]);
    await expectUnavailable(readActiveFeedRegistry(missingPage.database, { nowMs: NOW }));

    const gap = mockDatabase(versionRow(feeds), [toRow(feeds[0], 0), toRow(feeds[1], 2)]);
    await expectUnavailable(readActiveFeedRegistry(gap.database, { nowMs: NOW }));

    const duplicates = [feed('dia', 'ETH', 1), feed('dia', 'ETH', 1)];
    const duplicateKeys = mockDatabase(versionRow(duplicates), duplicates.map(toRow));
    await expectUnavailable(readActiveFeedRegistry(duplicateKeys.database, { nowMs: NOW }));

    const extraRows = mockDatabase(versionRow(feeds.slice(0, 1)), feeds.map(toRow));
    await expectUnavailable(readActiveFeedRegistry(extraRows.database, { nowMs: NOW }));

    const exactPageFeeds = Array.from({ length: 4 }, (_, index) =>
      feed('dia', `PAGE${index}`, index + 1)
    );
    const extraOnPageMultiple = mockDatabase(
      versionRow(exactPageFeeds),
      [...exactPageFeeds, feed('dia', 'EXTRA', 99)].map(toRow)
    );
    await expectUnavailable(
      readActiveFeedRegistry(extraOnPageMultiple.database, { nowMs: NOW, pageSize: 2 })
    );
  });

  it('rejects inactive rows, malformed metadata JSON, and hash mismatch', async () => {
    const feeds = [feed('redstone', 'XAUt', 0, { quality: 'verified' })];
    const inactive = mockDatabase(versionRow(feeds), [{ ...toRow(feeds[0], 0), is_active: 0 }]);
    await expectUnavailable(readActiveFeedRegistry(inactive.database, { nowMs: NOW }));

    const malformed = mockDatabase(versionRow(feeds), [
      { ...toRow(feeds[0], 0), metadata_json: '{' },
    ]);
    await expectUnavailable(readActiveFeedRegistry(malformed.database, { nowMs: NOW }));

    const nonFiniteMetadata = mockDatabase(
      versionRow([feed('redstone', 'XAUt', 0, { value: null })]),
      [
        {
          ...toRow(feed('redstone', 'XAUt', 0, { value: null }), 0),
          metadata_json: '{"value":1e999}',
        },
      ]
    );
    await expectUnavailable(readActiveFeedRegistry(nonFiniteMetadata.database, { nowMs: NOW }));

    const oversizedMetadata = mockDatabase(versionRow(feeds), [
      { ...toRow(feeds[0], 0), metadata_json: JSON.stringify({ blob: 'x'.repeat(40_000) }) },
    ]);
    await expectUnavailable(readActiveFeedRegistry(oversizedMetadata.database, { nowMs: NOW }));

    const wrongHash = mockDatabase(
      versionRow(feeds, { canonical_rows_sha256: '0'.repeat(64) }),
      feeds.map(toRow)
    );
    await expectUnavailable(readActiveFeedRegistry(wrongHash.database, { nowMs: NOW }));
  });

  it('fails closed on D1 query errors and invalid page results', async () => {
    const feeds = [feed('chainlink', 'BTC', 1)];
    const metadataRejected = mockDatabase(versionRow(feeds), feeds.map(toRow), {
      throwMetadata: new Error('D1 unavailable'),
    });
    await expectUnavailable(readActiveFeedRegistry(metadataRejected.database, { nowMs: NOW }));

    const rejected = mockDatabase(versionRow(feeds), feeds.map(toRow), {
      throwPage: new Error('D1 unavailable'),
    });
    await expectUnavailable(readActiveFeedRegistry(rejected.database, { nowMs: NOW }));

    const failedResult = mockDatabase(versionRow(feeds), feeds.map(toRow), { pageSuccess: false });
    await expectUnavailable(readActiveFeedRegistry(failedResult.database, { nowMs: NOW }));

    const missingSuccess = mockDatabase(versionRow(feeds), feeds.map(toRow), {
      omitPageSuccess: true,
    });
    await expectUnavailable(readActiveFeedRegistry(missingSuccess.database, { nowMs: NOW }));

    const invalidRow = mockDatabase(versionRow(feeds), [null] as unknown as FeedRowFixture[]);
    await expectUnavailable(readActiveFeedRegistry(invalidRow.database, { nowMs: NOW }));
  });
});
