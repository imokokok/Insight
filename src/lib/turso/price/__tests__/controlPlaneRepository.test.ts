import { createHash } from 'node:crypto';

import { createClient, type Client } from '@libsql/client';

import {
  backfillTursoFeedRegistryFromSnapshot,
  canonicalRegistry,
  publishTursoFeedRegistry,
  readTursoFeedRegistry,
  reserveTursoFeedRegistryPublication,
} from '../controlPlaneRepository';
import { ensureTursoPriceSchema } from '../schema';

function feed(overrides: Record<string, unknown> = {}) {
  return {
    id: 'feed-1',
    provider: 'chainlink',
    symbol: 'BTC',
    chain_id: 1,
    address: '0xabc',
    name: 'Bitcoin / USD',
    decimals: 8,
    category: 'crypto',
    is_active: true as const,
    source: 'test',
    metadata: { description: 'primary', symbols: ['BTC', 'USD'] },
    consecutive_failures: 0,
    last_success_at: '2026-12-06T12:00:00.000Z',
    last_failure_at: null,
    deactivated_reason: null,
    deactivated_at: null,
    absent_discovery_runs: 0,
    last_discovery_at: null,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-06T12:00:00.000Z',
    ...overrides,
  };
}

function legacyCanonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(legacyCanonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, legacyCanonicalize(child)])
    );
  }
  return value;
}

function legacySnapshotPayload(feeds: ReturnType<typeof feed>[]): {
  canonicalPayload: string;
  versionHash: string;
} {
  const sorted = [...feeds].sort((left, right) =>
    `${left.provider}\u0000${left.symbol}\u0000${left.chain_id}`.localeCompare(
      `${right.provider}\u0000${right.symbol}\u0000${right.chain_id}`
    )
  );
  const canonicalPayload = JSON.stringify(legacyCanonicalize({ feeds: sorted }));
  return {
    canonicalPayload,
    versionHash: createHash('sha256').update(canonicalPayload).digest('hex'),
  };
}

async function publishRegistry(
  client: Client,
  feeds: ReturnType<typeof feed>[],
  publishedAtMs: number
) {
  const publication = await reserveTursoFeedRegistryPublication(client);
  return publishTursoFeedRegistry(client, feeds, publication, publishedAtMs);
}

describe('Turso normalized feed registry', () => {
  let client: Client;

  beforeEach(async () => {
    client = createClient({ url: 'file::memory:' });
    await ensureTursoPriceSchema(client, 1);
  });

  afterEach(() => {
    client.close();
  });

  it('publishes and reads complete normalized rows without writing the legacy snapshot', async () => {
    const feeds = [feed(), feed({ symbol: 'ETH', address: '0xdef', name: 'Ether / USD' })];
    const published = await publishRegistry(client, feeds, 10_000);

    await expect(readTursoFeedRegistry(client)).resolves.toEqual(published);
    const [normalized, legacy] = await Promise.all([
      client.execute('SELECT count(*) AS count FROM feed_registry'),
      client.execute('SELECT count(*) AS count FROM feed_registry_snapshots'),
    ]);
    expect(Number(normalized.rows[0].count)).toBe(2);
    expect(Number(legacy.rows[0].count)).toBe(0);
  });

  it('refreshes an unchanged registry timestamp without changing its version', async () => {
    const first = await publishRegistry(client, [feed()], 10_000);
    const refreshed = await publishRegistry(client, [feed()], 20_000);

    expect(refreshed).toEqual({ ...first, publishedAtMs: 20_000 });
    await expect(readTursoFeedRegistry(client)).resolves.toEqual(refreshed);
  });

  it('rejects an older feed read that finishes after a newer publication', async () => {
    const earlierRead = await reserveTursoFeedRegistryPublication(client);
    const laterRead = await reserveTursoFeedRegistryPublication(client);
    const newest = await publishTursoFeedRegistry(client, [], laterRead, 20_000);

    await expect(publishTursoFeedRegistry(client, [feed()], earlierRead, 30_000)).rejects.toThrow(
      'publish was superseded'
    );
    await expect(readTursoFeedRegistry(client)).resolves.toEqual(newest);
  });

  it('backfill fences a reserved older source read before it can overwrite normalized rows', async () => {
    const oldFetch = await reserveTursoFeedRegistryPublication(client);
    const backfilledFeed = feed({ id: 'backfill-current', name: 'Backfill current value' });
    const legacy = legacySnapshotPayload([backfilledFeed]);
    await client.execute({
      sql: `INSERT INTO feed_registry_snapshots(
        registry_key,version_hash,canonical_payload,feed_count,published_at_ms
      ) VALUES(?,?,?,?,?)`,
      args: ['active-oracle-feeds', legacy.versionHash, legacy.canonicalPayload, 1, 5_000],
    });

    const backfill = await backfillTursoFeedRegistryFromSnapshot(client);
    const beforeOldPublish = await readTursoFeedRegistry(client);
    expect(backfill).toMatchObject({ status: 'migrated', feedCount: 1, publishedAtMs: 5_000 });
    expect(beforeOldPublish?.feeds[0]).toMatchObject({
      id: 'backfill-current',
      name: 'Backfill current value',
    });

    await expect(
      publishTursoFeedRegistry(
        client,
        [feed({ id: 'old-fetch', name: 'Stale source value' })],
        oldFetch,
        10_000
      )
    ).rejects.toThrow('publish was superseded');
    await expect(readTursoFeedRegistry(client)).resolves.toEqual(beforeOldPublish);
  });

  it('republishes an unchanged source when normalized rows no longer match its hash', async () => {
    const first = await publishRegistry(client, [feed()], 10_000);
    await client.execute("UPDATE feed_registry SET name='Corrupted name'");

    const republished = await publishRegistry(client, [feed()], 20_000);

    expect(republished).toEqual({ ...first, publishedAtMs: 20_000 });
    await expect(readTursoFeedRegistry(client)).resolves.toEqual(republished);
  });

  it('splits a large registry into Turso batches below the byte limit', async () => {
    const batch = jest.fn().mockResolvedValue([]);
    const execute = jest.fn(async (statement: string | { sql: string }) => {
      const sql = typeof statement === 'string' ? statement : statement.sql;
      return {
        rows: sql.startsWith('SELECT generation FROM feed_registry_publish_fences')
          ? [{ generation: 1 }]
          : [],
        rowsAffected: sql.startsWith('INSERT INTO feed_registry_state') ? 1 : 0,
      };
    });
    const commit = jest.fn().mockResolvedValue(undefined);
    const rollback = jest.fn().mockResolvedValue(undefined);
    const transaction = { execute, batch, commit, rollback };
    const transactionClient = {
      transaction: jest.fn().mockResolvedValue(transaction),
    } as unknown as Client;
    const metadata = { detail: 'x'.repeat(1_500 * 1024) };
    const feeds = [
      feed({ symbol: 'BTC', metadata }),
      feed({ symbol: 'ETH', metadata }),
      feed({ symbol: 'SOL', metadata }),
    ];

    await publishTursoFeedRegistry(transactionClient, feeds, { generation: 1 }, 10_000);

    expect(batch.mock.calls.map(([statements]) => statements.length)).toEqual([2, 1]);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it('rejects a single oversized feed statement before writing registry rows', async () => {
    const oversizedFeed = feed({ metadata: { detail: 'x'.repeat(5 * 1024 * 1024) } });

    await expect(publishRegistry(client, [oversizedFeed], 10_000)).rejects.toThrow(
      '4 MiB batch payload limit'
    );

    const [feeds, state] = await Promise.all([
      client.execute('SELECT count(*) AS count FROM feed_registry'),
      client.execute('SELECT count(*) AS count FROM feed_registry_state'),
    ]);
    expect(Number(feeds.rows[0].count)).toBe(0);
    expect(Number(state.rows[0].count)).toBe(0);
  });

  it('represents an authoritative empty registry with a state row', async () => {
    const published = await publishRegistry(client, [], 10_000);

    expect(published.feeds).toEqual([]);
    expect(published.versionHash).toBe(canonicalRegistry([]).versionHash);
    await expect(readTursoFeedRegistry(client)).resolves.toEqual(published);
  });

  it('reads a verified v10 snapshot after v11 schema upgrade without writing normalized rows', async () => {
    const legacyClient = createClient({ url: 'file::memory:' });
    const legacy = legacySnapshotPayload([feed()]);
    try {
      await legacyClient.execute(`CREATE TABLE _insight_schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at_ms INTEGER NOT NULL
      )`);
      await legacyClient.execute(
        'INSERT INTO _insight_schema_migrations(version,applied_at_ms) VALUES(10,1)'
      );
      await legacyClient.execute(`CREATE TABLE feed_registry_snapshots (
        registry_key TEXT PRIMARY KEY,
        version_hash TEXT NOT NULL,
        canonical_payload TEXT NOT NULL,
        feed_count INTEGER NOT NULL,
        published_at_ms INTEGER NOT NULL
      )`);
      await legacyClient.execute({
        sql: `INSERT INTO feed_registry_snapshots(
          registry_key,version_hash,canonical_payload,feed_count,published_at_ms
        ) VALUES(?,?,?,?,?)`,
        args: ['active-oracle-feeds', legacy.versionHash, legacy.canonicalPayload, 1, 5_000],
      });

      await ensureTursoPriceSchema(legacyClient, 6_000);

      const [version, registry, normalized, state, snapshots] = await Promise.all([
        legacyClient.execute('SELECT max(version) AS version FROM _insight_schema_migrations'),
        readTursoFeedRegistry(legacyClient),
        legacyClient.execute('SELECT count(*) AS count FROM feed_registry'),
        legacyClient.execute('SELECT count(*) AS count FROM feed_registry_state'),
        legacyClient.execute('SELECT count(*) AS count FROM feed_registry_snapshots'),
      ]);
      expect(Number(version.rows[0]?.version)).toBe(11);
      expect(registry).toEqual({
        feeds: [feed()],
        versionHash: legacy.versionHash,
        publishedAtMs: 5_000,
      });
      expect(Number(normalized.rows[0].count)).toBe(0);
      expect(Number(state.rows[0].count)).toBe(0);
      expect(Number(snapshots.rows[0].count)).toBe(1);
    } finally {
      legacyClient.close();
    }
  });

  it('ensures the publication fence on an existing v11 schema without a new version', async () => {
    const existingClient = createClient({ url: 'file::memory:' });
    try {
      await existingClient.execute(`CREATE TABLE _insight_schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at_ms INTEGER NOT NULL
      )`);
      await existingClient.execute(
        'INSERT INTO _insight_schema_migrations(version,applied_at_ms) VALUES(11,1)'
      );

      await ensureTursoPriceSchema(existingClient, 2);

      const [version, fence] = await Promise.all([
        existingClient.execute('SELECT max(version) AS version FROM _insight_schema_migrations'),
        existingClient.execute(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='feed_registry_publish_fences'"
        ),
      ]);
      expect(Number(version.rows[0]?.version)).toBe(11);
      expect(fence.rows).toHaveLength(1);
    } finally {
      existingClient.close();
    }
  });

  it('rejects legacy snapshots with a bad count or hash', async () => {
    const legacy = legacySnapshotPayload([feed()]);
    await client.execute({
      sql: `INSERT INTO feed_registry_snapshots(
        registry_key,version_hash,canonical_payload,feed_count,published_at_ms
      ) VALUES(?,?,?,?,?)`,
      args: ['active-oracle-feeds', legacy.versionHash, legacy.canonicalPayload, 2, 5_000],
    });
    await expect(readTursoFeedRegistry(client)).rejects.toThrow('count does not match its payload');

    await client.execute('DELETE FROM feed_registry_snapshots');
    await client.execute({
      sql: `INSERT INTO feed_registry_snapshots(
        registry_key,version_hash,canonical_payload,feed_count,published_at_ms
      ) VALUES(?,?,?,?,?)`,
      args: ['active-oracle-feeds', '0'.repeat(64), legacy.canonicalPayload, 1, 5_000],
    });
    await expect(readTursoFeedRegistry(client)).rejects.toThrow('does not match its hash');
  });

  it('fails closed when normalized rows exist without their state row and no legacy snapshot exists', async () => {
    await publishRegistry(client, [feed()], 10_000);
    await client.execute(
      "DELETE FROM feed_registry_state WHERE registry_key='active-oracle-feeds'"
    );
    await client.execute('DELETE FROM feed_registry_snapshots');

    await expect(readTursoFeedRegistry(client)).resolves.toBeNull();

    const normalized = await client.execute('SELECT count(*) AS count FROM feed_registry');
    expect(Number(normalized.rows[0].count)).toBe(1);
  });

  it('backfills a verified legacy snapshot once and leaves it intact for rollback', async () => {
    const legacyFeed = {
      id: 'legacy-1',
      provider: 'redstone',
      symbol: 'XAUt',
      chain_id: 0,
      address: 'XAUt',
      name: 'Tether Gold',
      decimals: 8,
      category: 'commodity',
      is_active: true as const,
      source: 'legacy',
      metadata: null,
      consecutive_failures: 2,
      last_success_at: '2026-12-01T00:00:00.000Z',
      last_failure_at: null,
    };
    const legacy = legacySnapshotPayload([legacyFeed]);
    await client.execute({
      sql: `INSERT INTO feed_registry_snapshots(
        registry_key,version_hash,canonical_payload,feed_count,published_at_ms
      ) VALUES(?,?,?,?,?)`,
      args: ['active-oracle-feeds', legacy.versionHash, legacy.canonicalPayload, 1, 5_000],
    });

    const migrated = await backfillTursoFeedRegistryFromSnapshot(client);
    const read = await readTursoFeedRegistry(client);

    expect(migrated).toMatchObject({ status: 'migrated', feedCount: 1, publishedAtMs: 5_000 });
    expect(read?.feeds[0]).toMatchObject({
      id: 'legacy-1',
      provider: 'redstone',
      symbol: 'XAUt',
      consecutive_failures: 2,
      deactivated_reason: null,
      absent_discovery_runs: 0,
    });
    expect(await backfillTursoFeedRegistryFromSnapshot(client)).toMatchObject({
      status: 'already_migrated',
      feedCount: 1,
    });
    const oldRow = await client.execute(
      "SELECT count(*) AS count FROM feed_registry_snapshots WHERE registry_key='active-oracle-feeds'"
    );
    expect(Number(oldRow.rows[0].count)).toBe(1);
  });

  it('rejects an already-migrated registry when normalized rows no longer match its state', async () => {
    const legacy = legacySnapshotPayload([feed()]);
    await client.execute({
      sql: `INSERT INTO feed_registry_snapshots(
        registry_key,version_hash,canonical_payload,feed_count,published_at_ms
      ) VALUES(?,?,?,?,?)`,
      args: ['active-oracle-feeds', legacy.versionHash, legacy.canonicalPayload, 1, 5_000],
    });
    await expect(backfillTursoFeedRegistryFromSnapshot(client)).resolves.toMatchObject({
      status: 'migrated',
      feedCount: 1,
    });

    await client.execute("UPDATE feed_registry SET name='Modified name'");

    await expect(backfillTursoFeedRegistryFromSnapshot(client)).rejects.toThrow(
      'content does not match its state hash'
    );

    await client.execute('DELETE FROM feed_registry');
    await expect(backfillTursoFeedRegistryFromSnapshot(client)).rejects.toThrow(
      'row count does not match its state'
    );
  });

  it('rejects a modified legacy payload without creating partial normalized rows', async () => {
    const legacy = legacySnapshotPayload([feed()]);
    await client.execute({
      sql: `INSERT INTO feed_registry_snapshots(
        registry_key,version_hash,canonical_payload,feed_count,published_at_ms
      ) VALUES(?,?,?,?,?)`,
      args: ['active-oracle-feeds', '0'.repeat(64), legacy.canonicalPayload, 1, 5_000],
    });

    await expect(backfillTursoFeedRegistryFromSnapshot(client)).rejects.toThrow(
      'does not match its hash'
    );
    const [normalized, state] = await Promise.all([
      client.execute('SELECT count(*) AS count FROM feed_registry'),
      client.execute('SELECT count(*) AS count FROM feed_registry_state'),
    ]);
    expect(Number(normalized.rows[0].count)).toBe(0);
    expect(Number(state.rows[0].count)).toBe(0);
  });
});
