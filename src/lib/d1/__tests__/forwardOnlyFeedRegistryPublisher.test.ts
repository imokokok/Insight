/** @jest-environment node */
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  publishForwardOnlyFeedRegistrySnapshot,
  type ForwardOnlyD1Database,
  type ForwardOnlyD1Statement,
} from '@/lib/d1/forwardOnlyFeedRegistryPublisher';
import {
  FORWARD_ONLY_FEED_PROVIDER_IDS,
  buildForwardOnlyFeedSnapshot,
  createOmittedForwardOnlyProviderEvidence,
} from '@/lib/oracles/services/feedDiscovery/forwardOnlyFeedSourceContract';

const MAX_BOUND_PARAM_BYTES = 262_144;

class LocalD1Database {
  private readonly database = new DatabaseSync(':memory:');

  constructor() {
    this.database.exec(
      readFileSync(join(process.cwd(), 'migrations/0164_feed_registry.sql'), 'utf8')
    );
  }

  prepare(sql: string) {
    return new LocalD1Statement(this.database, sql, []);
  }

  withSession() {
    return this;
  }

  async batch(statements: LocalD1Statement[]) {
    return Promise.all(statements.map((statement) => statement.execute()));
  }
}

class LocalD1Statement implements ForwardOnlyD1Statement {
  constructor(
    private readonly database: DatabaseSync,
    private readonly sql: string,
    private readonly params: Array<string | number | null>
  ) {}

  bind(...values: Array<string | number | null>): ForwardOnlyD1Statement {
    return new LocalD1Statement(this.database, this.sql, values);
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const rows = await this.all<T>();
    return rows.results?.[0] ?? null;
  }

  async all<T = Record<string, unknown>>() {
    return this.execute<T>();
  }

  async run() {
    return this.execute<never>();
  }

  execute<T = Record<string, unknown>>() {
    for (const value of this.params) {
      if (
        typeof value === 'string' &&
        new TextEncoder().encode(value).byteLength > MAX_BOUND_PARAM_BYTES
      ) {
        throw new Error('INSIGHT_TIMESERIES_D1_HTTP_QUERY_INVALID');
      }
    }
    const statement = this.database.prepare(this.sql);
    if (/^\s*(SELECT|WITH)\b/i.test(this.sql)) {
      return { success: true, results: statement.all(...this.params) as T[] };
    }
    const result = statement.run(...this.params);
    return { success: true, meta: { changes: Number(result.changes) } };
  }
}

describe('forward-only feed registry publisher insert chunking', () => {
  beforeAll(() => {
    Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
  });

  it('splits a large active row set below the D1 HTTP parameter cap', async () => {
    const nowMs = Date.now();
    const asOfUtc = new Date(nowMs).toISOString();
    const activeRows = Array.from({ length: 700 }, (_, index) => {
      const feedHex = index.toString(16).padStart(64, '0');
      return {
        providerId: 'pyth' as const,
        networkId: 'solana:mainnet-beta',
        naturalKey: feedHex,
        projection: {
          provider: 'pyth',
          symbol: `SYMBOL${index}/USD`,
          chain_id: 0,
          address: '11111111111111111111111111111111',
          name: `Pyth SYMBOL${index} / USD (Solana mainnet-beta)`,
          decimals: 8,
          category: 'crypto',
          is_active: true,
          source: 'pyth-solana-sponsored-push-oracle',
          metadata: {
            base: `SYMBOL${index}`,
            quote: 'USD',
            feedId: '0x' + feedHex,
            priceDecimals: 8,
            maxAgeSeconds: 120,
            updatedAtUtc: asOfUtc,
            observedAtUtc: asOfUtc,
          },
        },
      };
    });
    const providers = FORWARD_ONLY_FEED_PROVIDER_IDS.map((providerId) =>
      providerId === 'pyth'
        ? {
            providerId,
            state: 'complete' as const,
            sourceIdentity: 'test:pyth',
            sourceRevision: 'test-revision',
            observedAtUtc: asOfUtc,
            sourceCutoffUtc: asOfUtc,
            candidateCount: activeRows.length,
            responseBytes: new Uint8Array([1, 2, 3]),
          }
        : createOmittedForwardOnlyProviderEvidence(providerId, 'source_not_verified')
    );
    const snapshot = await buildForwardOnlyFeedSnapshot({
      asOfUtc,
      providers,
      activeRows,
      excludedCandidates: [],
      maxActiveRows: 10_000,
      maxExcludedCandidates: 10_000,
      maxEvidenceBytes: 32 * 1_024 * 1_024,
      maxCanonicalPayloadBytes: 16 * 1_024 * 1_024,
    });

    const database = new LocalD1Database();
    const receipt = await publishForwardOnlyFeedRegistrySnapshot(
      database as unknown as ForwardOnlyD1Database,
      {
        snapshot,
        run: {
          runId: 'local-run-1',
          taskName: 'forward-only-feed-registry',
          scheduledForUtc: asOfUtc,
        },
        publishedAtMs: nowMs + 1,
      }
    );

    expect(receipt.rowCount).toBe(700);
    expect(receipt.excludedCount).toBe(0);
    expect(receipt.activated).toBe(true);
  });
});
