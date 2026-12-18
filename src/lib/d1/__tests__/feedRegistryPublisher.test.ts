import type { OracleFeed } from '@/lib/supabase/queries';

import {
  canonicalFeedRegistryProjectionHash,
  FeedRegistryPublishError,
  publishFeedRegistrySnapshot,
  type D1PublisherDatabase,
  type D1PublisherStatement,
} from '../feedRegistryPublisher';

const NOW = Date.UTC(2026, 11, 15, 2, 0, 0);
const CUTOFF = new Date(NOW - 60_000).toISOString();
const PUBLISHED_AT = NOW - 30_000;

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
    source: 'frozen-source-snapshot',
    metadata,
  };
}

function makeSnapshot(feeds: OracleFeed[], overrides: Record<string, unknown> = {}) {
  return {
    feeds,
    sourceCutoffUtc: CUTOFF,
    publishedAtMs: PUBLISHED_AT,
    nowMs: NOW,
    ...overrides,
  };
}

function makeDatabase(options: { failActivation?: boolean; tamperReadback?: boolean } = {}) {
  let failActivation = options.failActivation ?? false;
  let activeVersion: string | null = null;
  const versions = new Map<string, Record<string, unknown>>();
  const rows = new Map<string, Record<string, unknown>[]>();
  const events: string[] = [];
  let readbackCount = 0;

  function statement(sql: string, values: unknown[]): D1PublisherStatement {
    return {
      bind(...nextValues: unknown[]) {
        return statement(sql, nextValues);
      },
      values,
      async first<T>() {
        if (sql.includes('FROM feed_registry_state')) {
          events.push('read-pointer');
          if (!activeVersion) return null;
          const version = versions.get(activeVersion)!;
          return {
            active_version: activeVersion,
            source_cutoff_utc: version.source_cutoff_utc,
            published_at_ms: version.published_at_ms,
          } as T;
        }
        if (sql.includes('FROM feed_registry_versions')) {
          events.push('read-version');
          return (versions.get(String(values[1])) ?? null) as T | null;
        }
        throw new Error(`unexpected first query: ${sql}`);
      },
      async all<T>() {
        if (!sql.includes('FROM feed_registry_rows'))
          throw new Error(`unexpected all query: ${sql}`);
        events.push('read-rows');
        readbackCount += 1;
        const version = String(values[1]);
        const afterOrdinal = Number(values[2]);
        const limit = Number(values[3]);
        const stored = rows.get(version) ?? [];
        const result = stored
          .filter((row) => Number(row.row_ordinal) >= afterOrdinal)
          .slice(0, limit)
          .map((row) => ({ ...row }));
        if (options.tamperReadback && readbackCount === 1 && result[0]) {
          result[0].address = 'tampered-address';
        }
        return { success: true, results: result } as { success?: boolean; results?: T[] };
      },
      async run() {
        if (sql.includes('INSERT OR IGNORE INTO feed_registry_versions')) {
          events.push('insert-version');
          const [
            registryKey,
            version,
            formatVersion,
            targetSchemaVersion,
            publishedAt,
            rowCount,
            hash,
            cutoff,
          ] = values;
          if (!versions.has(String(version))) {
            versions.set(String(version), {
              registry_key: registryKey,
              version,
              format_version: formatVersion,
              target_schema_version: targetSchemaVersion,
              published_at_ms: publishedAt,
              row_count: rowCount,
              canonical_rows_sha256: hash,
              source_cutoff_utc: cutoff,
            });
          }
          return { success: true, meta: { changes: 1 } };
        }
        if (sql.includes('UPDATE feed_registry_state')) {
          events.push('activate-update');
          if (failActivation || activeVersion !== values[2]) {
            return { success: true, meta: { changes: 0 } };
          }
          activeVersion = String(values[0]);
          return { success: true, meta: { changes: 1 } };
        }
        if (sql.includes('INSERT INTO feed_registry_state')) {
          events.push('activate-insert');
          if (failActivation || activeVersion !== null) {
            return { success: true, meta: { changes: 0 } };
          }
          activeVersion = String(values[1]);
          return { success: true, meta: { changes: 1 } };
        }
        throw new Error(`unexpected run query: ${sql}`);
      },
    };
  }

  const database: D1PublisherDatabase = {
    prepare(sql: string) {
      return statement(sql, []);
    },
    async batch(statements) {
      events.push('insert-row-batch');
      return statements.map((item) => {
        const bound = item as unknown as { values?: unknown[] };
        // Test statements capture bound values on the custom property added below.
        const values = bound.values ?? [];
        const [
          registryKey,
          version,
          ordinal,
          provider,
          symbol,
          chainId,
          address,
          name,
          decimals,
          category,
          isActive,
          source,
          metadataJson,
        ] = values;
        const stored = rows.get(String(version)) ?? [];
        if (!stored.some((row) => row.row_ordinal === ordinal)) {
          stored.push({
            registry_key: registryKey,
            version,
            row_ordinal: ordinal,
            provider,
            symbol,
            chain_id: chainId,
            address,
            name,
            decimals,
            category,
            is_active: isActive,
            source,
            metadata_json: metadataJson,
          });
          rows.set(String(version), stored);
        }
        return { success: true, meta: { changes: 1 } };
      });
    },
    withSession(bookmark) {
      expect(bookmark).toBe('first-primary');
      return { prepare: (sql: string) => statement(sql, []) };
    },
  };

  return {
    database,
    events,
    get activeVersion() {
      return activeVersion;
    },
    versions,
    rows,
    setFailActivation(value: boolean) {
      failActivation = value;
    },
  };
}

describe('D1 immutable feed registry publisher', () => {
  it('matches the reader projection hash, ignores optional source fields, and activates only after readback', async () => {
    const feeds = [
      {
        ...feed('dia', 'ETH', 1, { nested: { b: 2, a: 1 } }),
        id: 'source-id',
        last_success_at: CUTOFF,
      },
      feed('chainlink', 'BTC', 1),
    ];
    const withoutOptional = [
      feed('dia', 'ETH', 1, { nested: { a: 1, b: 2 } }),
      feed('chainlink', 'BTC', 1),
    ];
    expect(canonicalFeedRegistryProjectionHash(feeds)).toBe(
      canonicalFeedRegistryProjectionHash(withoutOptional)
    );
    // Golden value independently calculated by the D1 consumer's
    // canonicalFeedRegistryHash implementation.
    expect(canonicalFeedRegistryProjectionHash(withoutOptional)).toBe(
      'aca81eaa58c6027909339a0e19f5e33dc0b6ce9ea359e17f084648b2e68f6fe5'
    );

    const fixture = makeDatabase();
    const receipt = await publishFeedRegistrySnapshot(fixture.database, makeSnapshot(feeds));

    expect(receipt.activated).toBe(true);
    expect(receipt.rowCount).toBe(2);
    expect(receipt.canonicalRowsSha256).toBe(canonicalFeedRegistryProjectionHash(withoutOptional));
    expect(fixture.activeVersion).toBe(receipt.version);
    expect(fixture.events.indexOf('read-rows')).toBeLessThan(
      fixture.events.indexOf('activate-insert')
    );
  });

  it('publishes an identical snapshot idempotently without duplicating rows or activating twice', async () => {
    const feeds = [feed('dia', 'ETH', 1), feed('chainlink', 'BTC', 1)];
    const fixture = makeDatabase();
    const first = await publishFeedRegistrySnapshot(fixture.database, makeSnapshot(feeds));
    const second = await publishFeedRegistrySnapshot(fixture.database, makeSnapshot(feeds));

    expect(second).toEqual({ ...first, activated: false });
    expect(fixture.rows.get(first.version)).toHaveLength(2);
    expect(fixture.events.filter((event) => event === 'activate-insert')).toHaveLength(1);
  });

  it('publishes an explicit authoritative empty registry with the canonical empty hash', async () => {
    const fixture = makeDatabase();

    const receipt = await publishFeedRegistrySnapshot(fixture.database, makeSnapshot([]));

    expect(receipt.rowCount).toBe(0);
    expect(receipt.canonicalRowsSha256).toBe(
      '365546cd7d6d8dc5a0591b645ffbc07fe2804bcfbc3b24d7624d8761d303d47c'
    );
    expect(fixture.activeVersion).toBe(receipt.version);
    expect(fixture.events.indexOf('read-rows')).toBeLessThan(
      fixture.events.indexOf('activate-insert')
    );
  });

  it('rejects duplicate natural keys before writing', async () => {
    const duplicate = [feed('dia', 'ETH', 1), feed('dia', 'ETH', 1)];
    const fixture = makeDatabase();

    await expect(
      publishFeedRegistrySnapshot(fixture.database, makeSnapshot(duplicate))
    ).rejects.toThrow(FeedRegistryPublishError);
    expect(fixture.events).toEqual([]);
  });

  it('rejects stale, future, and noncanonical source cutoff metadata before writing', async () => {
    const fixture = makeDatabase();
    const feeds = [feed('dia', 'ETH', 1)];
    await expect(
      publishFeedRegistrySnapshot(
        fixture.database,
        makeSnapshot(feeds, { sourceCutoffUtc: new Date(NOW - 25 * 60 * 60 * 1_000).toISOString() })
      )
    ).rejects.toThrow(/source snapshot is stale/);
    await expect(
      publishFeedRegistrySnapshot(
        fixture.database,
        makeSnapshot(feeds, { sourceCutoffUtc: 'tomorrow' })
      )
    ).rejects.toThrow(/canonical UTC timestamp/);
    await expect(
      publishFeedRegistrySnapshot(fixture.database, makeSnapshot(feeds, { publishedAtMs: NOW + 1 }))
    ).rejects.toThrow(/publication time is in the future/);
    expect(fixture.events).toEqual([]);
  });

  it('does not activate rows whose D1 readback hash differs', async () => {
    const fixture = makeDatabase({ tamperReadback: true });

    await expect(
      publishFeedRegistrySnapshot(fixture.database, makeSnapshot([feed('dia', 'ETH', 1)]))
    ).rejects.toThrow(/stored rows do not match/);
    expect(fixture.activeVersion).toBeNull();
    expect(fixture.events).not.toContain('activate-insert');
  });

  it('leaves the prior pointer active when compare-and-swap activation fails', async () => {
    const fixture = makeDatabase();
    const first = await publishFeedRegistrySnapshot(
      fixture.database,
      makeSnapshot([feed('dia', 'ETH', 1)])
    );
    const priorVersion = fixture.activeVersion;
    const db = makeDatabase();
    // Seed an independent mock with a valid active prior snapshot.
    const seeded = await publishFeedRegistrySnapshot(
      db.database,
      makeSnapshot([feed('dia', 'ETH', 1)])
    );
    expect(seeded.version).toBe(first.version);
    const activeBefore = db.activeVersion;
    db.setFailActivation(true);

    await expect(
      publishFeedRegistrySnapshot(
        db.database,
        makeSnapshot([feed('dia', 'ETH', 1), feed('chainlink', 'BTC', 1)], {
          publishedAtMs: PUBLISHED_AT + 1,
          sourceCutoffUtc: new Date(NOW - 30_000).toISOString(),
        })
      )
    ).rejects.toThrow(/compare-and-swap race/);
    expect(db.activeVersion).toBe(activeBefore);
    expect(db.activeVersion).toBe(priorVersion);
  });
});
