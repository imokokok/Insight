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
  ForwardOnlyFeedSourceContractError,
  buildForwardOnlyFeedSnapshot,
  createOmittedForwardOnlyProviderEvidence,
  type ForwardOnlyFeedRow,
  type ForwardOnlyFeedSnapshot,
} from '@/lib/oracles/services/feedDiscovery/forwardOnlyFeedSourceContract';

class LocalD1Database {
  private readonly database = new DatabaseSync(':memory:');

  constructor() {
    this.database.exec(
      readFileSync(join(process.cwd(), 'migrations/0164_feed_registry.sql'), 'utf8')
    );
  }

  activeVersion(): string | null {
    const rows = this.database
      .prepare('SELECT active_version FROM feed_registry_state WHERE registry_key = ?')
      .all('active-oracle-feeds') as Array<{ active_version: string }>;
    return rows[0]?.active_version ?? null;
  }

  versionCount(): number {
    const rows = this.database
      .prepare('SELECT COUNT(*) AS c FROM feed_registry_versions')
      .all() as Array<{ c: number }>;
    return Number(rows[0]?.c ?? 0);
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
    const statement = this.database.prepare(this.sql);
    if (/^\s*(SELECT|WITH)\b/i.test(this.sql)) {
      return { success: true, results: statement.all(...this.params) as T[] };
    }
    const result = statement.run(...this.params);
    return { success: true, meta: { changes: Number(result.changes) } };
  }
}

const EVM = `0x${'a'.repeat(40)}`;
const PYTH_HEX = 'ab'.repeat(32);

function validRow(overrides: Partial<ForwardOnlyFeedRow> = {}): ForwardOnlyFeedRow {
  return {
    providerId: 'pyth',
    networkId: 'solana:mainnet-beta',
    naturalKey: PYTH_HEX,
    projection: {
      provider: 'pyth',
      symbol: 'ETH/USD',
      chain_id: 0,
      address: '11111111111111111111111111111111',
      name: 'Pyth ETH / USD',
      decimals: 8,
      category: 'crypto',
      is_active: true,
      source: 'pyth-solana-sponsored-registry',
      metadata: { feedId: `0x${PYTH_HEX}`, quoteType: 'price' },
    },
    ...overrides,
  };
}

async function buildSnapshot(rows: ForwardOnlyFeedRow[]): Promise<ForwardOnlyFeedSnapshot> {
  const nowMs = Date.now();
  const asOfUtc = new Date(nowMs - 5_000).toISOString();
  const sourceCutoffUtc = new Date(nowMs - 10_000).toISOString();
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.providerId, (counts.get(row.providerId) ?? 0) + 1);
  const providers = FORWARD_ONLY_FEED_PROVIDER_IDS.map((providerId) => {
    const includedCount = counts.get(providerId) ?? 0;
    if (includedCount === 0) {
      return createOmittedForwardOnlyProviderEvidence(providerId, 'source_not_verified');
    }
    return {
      providerId,
      state: 'complete' as const,
      sourceIdentity: `test:${providerId}`,
      sourceRevision: 'test-revision-1',
      observedAtUtc: asOfUtc,
      sourceCutoffUtc,
      candidateCount: includedCount,
      responseBytes: new Uint8Array([1, 2, 3]),
    };
  });
  return buildForwardOnlyFeedSnapshot({
    asOfUtc,
    providers,
    activeRows: rows,
    excludedCandidates: [],
    maxActiveRows: 10_000,
    maxExcludedCandidates: 10_000,
    maxEvidenceBytes: 32 * 1_024 * 1_024,
    maxCanonicalPayloadBytes: 16 * 1_024 * 1_024,
  });
}

describe('Registry publish-side native identity fail-closed gate', () => {
  beforeAll(() => {
    Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true });
  });

  it('accepts rows from all 12 active provider shapes', async () => {
    const tron = `T${'L'.repeat(33)}`;
    const stellar = `C${'A'.repeat(55)}`;
    const feedId = `0x${'f'.repeat(40)}`;
    const rows: ForwardOnlyFeedRow[] = [
      {
        providerId: 'chainlink',
        networkId: 'evm:1',
        naturalKey: EVM,
        projection: { ...validRow().projection, provider: 'chainlink', address: EVM, metadata: {} },
      },
      validRow(),
      {
        providerId: 'supra',
        networkId: 'supra:mainnet-dora-2',
        naturalKey: 'pair:1',
        projection: {
          ...validRow().projection,
          provider: 'supra',
          address: 'pair:1',
          metadata: { pairIndex: 1 },
        },
      },
      {
        providerId: 'dia',
        networkId: 'dia:api',
        naturalKey: `ethereum/${EVM}`,
        projection: {
          ...validRow().projection,
          provider: 'dia',
          address: EVM,
          metadata: { blockchain: 'ethereum' },
        },
      },
      {
        providerId: 'redstone',
        networkId: 'evm:1',
        naturalKey: EVM,
        projection: {
          ...validRow().projection,
          provider: 'redstone',
          address: EVM,
          metadata: { contractAddress: EVM },
        },
      },
      {
        providerId: 'api3',
        networkId: 'evm:1',
        naturalKey: EVM,
        projection: {
          ...validRow().projection,
          provider: 'api3',
          address: EVM,
          metadata: { dapiName: 'ETH/USD' },
        },
      },
      {
        providerId: 'flare',
        networkId: 'flare:mainnet',
        naturalKey: feedId,
        projection: {
          ...validRow().projection,
          provider: 'flare',
          address: feedId,
          metadata: { feedId },
        },
      },
      {
        providerId: 'band',
        networkId: 'bandchain:laozi-1',
        naturalKey: 'CS:BTC-USD',
        projection: {
          ...validRow().projection,
          provider: 'band',
          address: 'CS:BTC-USD',
          metadata: { signalId: 'CS:BTC-USD' },
        },
      },
      {
        providerId: 'winklink',
        networkId: 'tron:mainnet',
        naturalKey: tron,
        projection: {
          ...validRow().projection,
          provider: 'winklink',
          address: tron,
          metadata: { aggregatorAddress: tron },
        },
      },
      {
        providerId: 'twap-token',
        networkId: 'evm:1',
        naturalKey: EVM,
        projection: {
          ...validRow().projection,
          provider: 'twap-token',
          address: EVM,
          metadata: { token0: EVM, token1: EVM, fee: 500 },
        },
      },
      {
        providerId: 'reflector',
        networkId: 'stellar:pubnet',
        naturalKey: `${stellar}:BTC`,
        projection: {
          ...validRow().projection,
          provider: 'reflector',
          address: stellar,
          metadata: { contractId: stellar },
        },
      },
    ];
    // Omitted providers use snapshot sourceCutoffUtc: compute consistent omitted cutoffs via single provider path.
    const nowMs = Date.now();
    const asOfUtc = new Date(nowMs - 5_000).toISOString();
    const sourceCutoffUtc = new Date(nowMs - 10_000).toISOString();
    const snapshot = await buildForwardOnlyFeedSnapshot({
      asOfUtc,
      providers: FORWARD_ONLY_FEED_PROVIDER_IDS.map((providerId) =>
        rows.some((row) => row.providerId === providerId)
          ? {
              providerId,
              state: 'complete' as const,
              sourceIdentity: `test:${providerId}`,
              sourceRevision: 'rev-1',
              observedAtUtc: asOfUtc,
              sourceCutoffUtc,
              candidateCount: 1,
              responseBytes: new Uint8Array([1, 2, 3]),
            }
          : createOmittedForwardOnlyProviderEvidence(providerId, 'source_not_verified')
      ),
      activeRows: rows,
      excludedCandidates: [],
      maxActiveRows: 10_000,
      maxExcludedCandidates: 10_000,
      maxEvidenceBytes: 32 * 1_024 * 1_024,
      maxCanonicalPayloadBytes: 16 * 1_024 * 1_024,
    });
    expect(snapshot.activeRows.length).toBe(rows.length);
  });

  it('accepts the Supra BNB S-Value push row shape and rejects mismatched metadata', async () => {
    const contract = '0xd02cc7a670047b6b012556a88e275c685d25e0c9';
    const pushRow: ForwardOnlyFeedRow = {
      providerId: 'supra',
      networkId: 'evm:56',
      naturalKey: `${contract}:19`,
      projection: {
        ...validRow().projection,
        provider: 'supra',
        symbol: 'ETH/USD',
        chain_id: 56,
        address: contract,
        source: 'supra-push-onchain',
        metadata: {
          base: 'ETH',
          quote: 'USD',
          quoteType: 'price',
          pairIndex: 19,
          contractAddress: contract,
          method: 'getSvalue(uint256)+freshness-gate',
          maxAgeSeconds: 3600,
        },
      },
    };
    const snapshot = await buildSnapshot([pushRow]);
    expect(snapshot.activeRows).toHaveLength(1);

    await expect(
      buildSnapshot([
        {
          ...pushRow,
          projection: {
            ...pushRow.projection,
            metadata: {
              ...(pushRow.projection.metadata as Record<string, unknown>),
              method: 'dora-rest',
            },
          },
        },
      ])
    ).rejects.toMatchObject({ code: 'invalid-native-identity' });

    await expect(
      buildSnapshot([
        {
          ...pushRow,
          projection: {
            ...pushRow.projection,
            metadata: {
              ...(pushRow.projection.metadata as Record<string, unknown>),
              contractAddress: `0x${'b'.repeat(40)}`,
            },
          },
        },
      ])
    ).rejects.toMatchObject({ code: 'invalid-native-identity' });
  });

  it('rejects empty address or missing native metadata at evidence bundle build', async () => {
    await expect(
      buildSnapshot([
        {
          ...validRow(),
          projection: { ...validRow().projection, address: '' },
        },
      ])
    ).rejects.toMatchObject({ code: 'invalid-native-identity' });

    await expect(
      buildSnapshot([
        {
          ...validRow(),
          projection: { ...validRow().projection, metadata: {} },
        },
      ])
    ).rejects.toMatchObject({ code: 'invalid-native-identity' });

    await expect(
      buildSnapshot([
        {
          ...validRow(),
          projection: {
            ...validRow().projection,
            metadata: { feedId: `0x${'cd'.repeat(32)}` },
          },
        },
      ])
    ).rejects.toBeInstanceOf(ForwardOnlyFeedSourceContractError);
  });

  it('publisher rejects corrupted rows before D1 write and preserves previous active version', async () => {
    const database = new LocalD1Database();
    const goodSnapshot = await buildSnapshot([validRow()]);
    const nowMs = Date.now();
    const first = await publishForwardOnlyFeedRegistrySnapshot(
      database as unknown as ForwardOnlyD1Database,
      {
        snapshot: goodSnapshot,
        run: {
          runId: 'run-good-1',
          taskName: 'forward-only-feed-registry',
          scheduledForUtc: new Date(nowMs - 60_000).toISOString(),
        },
        publishedAtMs: nowMs,
      }
    );
    expect(first.activated).toBe(true);

    const corruptedRow = validRow();
    const corruptedProjection = {
      ...corruptedRow.projection,
      address: '',
      metadata: {},
    };
    const corruptedSnapshot: ForwardOnlyFeedSnapshot = {
      ...goodSnapshot,
      activeRows: [{ ...corruptedRow, projection: corruptedProjection }],
    };

    await expect(
      publishForwardOnlyFeedRegistrySnapshot(database as unknown as ForwardOnlyD1Database, {
        snapshot: corruptedSnapshot,
        run: {
          runId: 'run-bad-1',
          taskName: 'forward-only-feed-registry',
          scheduledForUtc: new Date(nowMs - 30_000).toISOString(),
        },
        publishedAtMs: nowMs - 500,
      })
    ).rejects.toMatchObject({ code: 'invalid-native-identity' });

    expect(database.activeVersion()).toBe(first.version);
    expect(database.versionCount()).toBe(1);
  });
});
