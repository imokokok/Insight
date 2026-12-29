/** @jest-environment node */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  recordFeedPriceObservation,
  recordFeedPriceObservations,
  refreshFeedCadencePage,
  type FeedPriceObservation,
} from '@/lib/d1/feedCadence';
import type { ForwardOnlyD1Database } from '@/lib/d1/forwardOnlyFeedRegistryPublisher';

const version = 'v1-1-' + 'a'.repeat(64);
const now = 1_800_000_000_000;
const observation: FeedPriceObservation = {
  providerId: 'chainlink',
  networkId: 'ethereum',
  naturalKey: 'feed1',
  registryVersion: version,
  symbol: 'ETH',
  source: 'chainlink-reviewed',
  priceE8: '12345678',
  sourceTimestampMs: now - 30_000,
  observedAtMs: now,
  ttlMs: 60_000,
  sourceTimestampIsOracleUpdate: true,
};

class Statement {
  constructor(
    readonly db: DatabaseSync,
    readonly sql: string,
    readonly values: (string | number | null)[] = []
  ) {}
  bind(...values: (string | number | null)[]) {
    return new Statement(this.db, this.sql, values);
  }
  async first<T>() {
    return (this.db.prepare(this.sql).get(...this.values) as T | undefined) ?? null;
  }
  async all<T>() {
    return { success: true, results: this.db.prepare(this.sql).all(...this.values) as T[] };
  }
  async run() {
    const result = this.db.prepare(this.sql).run(...this.values);
    return { success: true, meta: { changes: Number(result.changes) } };
  }
}

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`CREATE TABLE price_records (
    provider TEXT, symbol TEXT, chain TEXT, price_e8 TEXT, timestamp_ms INTEGER,
    confidence_e4 INTEGER, source TEXT, created_at_ms INTEGER, ttl_ms INTEGER,
    ingestion_timestamp_ms INTEGER
  );`);
  for (const file of ['0164_feed_registry.sql', '0165_feed_cadence.sql']) {
    sqlite.exec(readFileSync(join(process.cwd(), 'migrations', file), 'utf8'));
  }
  sqlite
    .prepare('INSERT INTO feed_registry_versions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(
      'active-oracle-feeds',
      version,
      1,
      1,
      2,
      1,
      '2026-01-01T00:00:00Z',
      1,
      '2026-01-01T00:00:00Z',
      13,
      1,
      0,
      'a'.repeat(64),
      'b'.repeat(64)
    );
  sqlite
    .prepare('INSERT INTO feed_registry_state VALUES (?, ?)')
    .run('active-oracle-feeds', version);
  sqlite
    .prepare('INSERT INTO feed_registry_rows VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(
      'active-oracle-feeds',
      version,
      0,
      'chainlink',
      'ethereum',
      'feed1',
      JSON.stringify({ symbol: 'ETH', source: 'chainlink-reviewed' })
    );
  const db = {
    prepare: (sql: string) => new Statement(sqlite, sql),
    batch: (statements: Statement[]) => Promise.all(statements.map((statement) => statement.run())),
  } as unknown as ForwardOnlyD1Database;
  return { sqlite, db };
}

describe('verified feed observations and cadence', () => {
  it('batches writes and verifies identical replays and conflicts', async () => {
    const { sqlite, db } = fixture();
    try {
      const inputs = Array.from({ length: 51 }, (_, i) => ({
        ...observation,
        observedAtMs: now + i,
        sourceTimestampMs: now + i - 30_000,
      }));
      await expect(recordFeedPriceObservations(db, inputs)).resolves.toEqual({
        inserted: 51,
        replayed: 0,
      });
      await expect(recordFeedPriceObservations(db, inputs)).resolves.toEqual({
        inserted: 0,
        replayed: 51,
      });
      await expect(
        recordFeedPriceObservation(db, { ...observation, priceE8: '999' })
      ).rejects.toThrow('conflicts');
      await expect(
        recordFeedPriceObservation(db, {
          ...observation,
          registryVersion: 'v1-2-' + 'b'.repeat(64),
        })
      ).rejects.toThrow('not active');
    } finally {
      sqlite.close();
    }
  });

  it('requires twelve verified age samples within the window', async () => {
    const { sqlite, db } = fixture();
    try {
      await recordFeedPriceObservations(
        db,
        Array.from({ length: 11 }, (_, i) => ({
          ...observation,
          observedAtMs: now - i * 1000,
          sourceTimestampMs: now - i * 1000 - 30_000,
        }))
      );
      await recordFeedPriceObservation(db, {
        ...observation,
        observedAtMs: now - 20_000,
        sourceTimestampIsOracleUpdate: false,
      });
      await expect(refreshFeedCadencePage(db, { nowMs: now })).resolves.toMatchObject({
        updated: 1,
        usable: 0,
      });
      await recordFeedPriceObservation(db, {
        ...observation,
        observedAtMs: now - 12_000,
        sourceTimestampMs: now - 42_000,
      });
      await expect(refreshFeedCadencePage(db, { nowMs: now })).resolves.toMatchObject({
        updated: 1,
        usable: 1,
      });
      expect(
        sqlite.prepare('SELECT p90_seconds, sample_count FROM feed_cadence_baselines').get()
      ).toMatchObject({
        p90_seconds: 30,
        sample_count: 12,
      });
    } finally {
      sqlite.close();
    }
  });
});
