import { createClient, type Client } from '@libsql/client';

import {
  enrollTursoCoverageTarget,
  hasTursoCoverageSample,
  insertTursoCoverageSample,
  readTursoCoverageAlertHistory,
  readTursoCoverageCadenceStartSlot,
  readTursoCoverageSloMode,
  readTursoCoverageSummary,
  trimTursoCoverageSamples,
} from '@/lib/turso/ops/coverageSloRepository';
import { ensureTursoOpsSchema } from '@/lib/turso/ops/schema';

let client: Client;

function sample(overrides: Record<string, unknown> = {}) {
  return {
    targetId: 'ETH:1:cov-v2',
    slot: 1_794_300_000,
    status: 'PASS',
    signedReady: true,
    reasons: ['QUORUM_OK'],
    proof: {
      report: { status: 'PASS', evaluation: { providers: ['chainlink'] } },
      signature: '0xabc',
    },
    recordedAt: '2026-11-11T04:00:00.000Z',
    ...overrides,
  };
}

beforeAll(async () => {
  client = createClient({ url: 'file::memory:' });
  await ensureTursoOpsSchema(client);
  await client.execute(
    'UPDATE coverage_slo_cadence_rollout SET rollout_start_slot = 0, enabled = 1'
  );
});

describe('coverage cadence schema', () => {
  it('creates isolated samples, cadence gates, and retry-safe source identities', async () => {
    const schemaClient = createClient({ url: 'file::memory:' });
    try {
      await ensureTursoOpsSchema(schemaClient);
      const rollout = await schemaClient.execute(
        'SELECT cadence_seconds, rollout_start_slot, enabled FROM coverage_slo_cadence_rollout ORDER BY cadence_seconds'
      );
      expect(rollout.rows).toHaveLength(2);
      expect(Number(rollout.rows[0].cadence_seconds)).toBe(900);
      expect(Number(rollout.rows[0].enabled)).toBe(0);
      expect(Number(rollout.rows[0].rollout_start_slot) % 900).toBe(0);
      expect(Number(rollout.rows[1].cadence_seconds)).toBe(1800);
      expect(Number(rollout.rows[1].enabled)).toBe(1);
      expect(Number(rollout.rows[1].rollout_start_slot) % 1800).toBe(0);

      for (const table of ['feed_health_snapshots', 'reputation_history']) {
        const columns = await schemaClient.execute(`PRAGMA table_info(${table})`);
        expect(columns.rows.some((column) => String(column.name) === 'source_id')).toBe(true);
      }

      await schemaClient.execute(`
        INSERT INTO feed_health_snapshots (
          source_id, symbol, evaluated_at, verdict, recommendation, reason,
          agreement, participant_count, outlier_count, stale_count, created_at
        ) VALUES ('source-feed-1', 'ETH', '2026-12-13T00:00:00Z', 'PASS', 'USE', 'ok', 1, 1, 0, 0, '2026-12-13T00:00:00Z')
      `);
      await expect(
        schemaClient.execute(`
          INSERT INTO feed_health_snapshots (
            source_id, symbol, evaluated_at, verdict, recommendation, reason,
            agreement, participant_count, outlier_count, stale_count, created_at
          ) VALUES ('source-feed-1', 'ETH', '2026-12-13T00:30:00Z', 'PASS', 'USE', 'ok', 1, 1, 0, 0, '2026-12-13T00:30:00Z')
        `)
      ).rejects.toThrow();

      await schemaClient.execute(`
        INSERT INTO reputation_history (source_id, provider, symbol, snapshot_time)
        VALUES ('source-reputation-1', 'chainlink', 'ETH', '2026-12-13T00:00:00Z')
      `);
      await expect(
        schemaClient.execute(`
          INSERT INTO reputation_history (source_id, provider, symbol, snapshot_time)
          VALUES ('source-reputation-1', 'chainlink', 'ETH', '2026-12-13T00:30:00Z')
        `)
      ).rejects.toThrow();
    } finally {
      schemaClient.close();
    }
  });
});

describe('readTursoCoverageSloMode', () => {
  it('defaults to supabase and rejects unknown values', () => {
    expect(readTursoCoverageSloMode(undefined)).toBe('supabase');
    expect(readTursoCoverageSloMode('turso')).toBe('turso');
    expect(() => readTursoCoverageSloMode('shadow')).toThrow(
      'TURSO_COVERAGE_SLO_MODE must be supabase or turso'
    );
  });
});

describe('coverage enrollment and samples', () => {
  it('enrolls a target idempotently with enrollment time', async () => {
    const target = {
      id: 'ETH:1:cov-v2',
      asset: 'ETH',
      chainId: 1,
      policyId: 'cov-v2',
      objectiveBps: 9900,
    };
    await enrollTursoCoverageTarget(client, target, '2026-11-10T00:00:00.000Z');
    await enrollTursoCoverageTarget(client, target, '2026-11-11T00:00:00.000Z');
    const targets = await client.execute(
      'SELECT count(*) AS n, enrolled_at FROM coverage_slo_targets'
    );
    expect(Number(targets.rows[0].n)).toBe(1);
    expect(String(targets.rows[0].enrolled_at)).toBe('2026-11-10T00:00:00.000Z');
  });

  it('detects existing slots and inserts samples duplicate-tolerantly', async () => {
    expect(await hasTursoCoverageSample(client, 'ETH:1:cov-v2', 1_794_300_000)).toBe(false);
    expect(await insertTursoCoverageSample(client, sample())).toBe(true);
    expect(await hasTursoCoverageSample(client, 'ETH:1:cov-v2', 1_794_300_000)).toBe(true);

    // A duplicate insert must not create a second row (immutable first attempt).
    expect(await insertTursoCoverageSample(client, sample({ status: 'DEGRADED' }))).toBe(false);
    const rows = await client.execute(
      `SELECT status, signed_ready, reasons, proof FROM coverage_slo_samples
       WHERE target_id = 'ETH:1:cov-v2' AND slot = 1794300000`
    );
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].status).toBe('PASS');
    expect(Number(rows.rows[0].signed_ready)).toBe(1);
    expect(JSON.parse(String(rows.rows[0].reasons))).toEqual(['QUORUM_OK']);
    expect(JSON.parse(String(rows.rows[0].proof)).signature).toBe('0xabc');
  });

  it('keeps old 900-second rows out of the 1800-second namespace despite identical slots', async () => {
    const targetId = 'CADENCE:1:cov-v2';
    const slot = 1_794_301_200;
    await client.execute({
      sql: 'UPDATE coverage_slo_cadence_rollout SET rollout_start_slot = ?',
      args: [slot],
    });
    await enrollTursoCoverageTarget(
      client,
      {
        id: targetId,
        asset: 'CADENCE',
        chainId: 1,
        policyId: 'cov-v2',
        objectiveBps: 9900,
      },
      new Date((slot - 86_400) * 1000).toISOString()
    );
    const legacyRows = Array.from({ length: 96 }, (_, index) => ({
      sql: `INSERT INTO coverage_slo_samples
            (target_id, slot, status, signed_ready, reasons, proof, recorded_at)
            VALUES (?, ?, 'PASS', 1, '[]', NULL, ?)`,
      args: [targetId, slot + index * 900, new Date((slot + index * 900) * 1000).toISOString()],
    }));
    await client.batch(legacyRows, 'write');

    expect(
      await insertTursoCoverageSample(
        client,
        sample({ targetId, slot, status: 'UNAVAILABLE', signedReady: false, proof: null }),
        1800
      )
    ).toBe(true);
    expect(
      await insertTursoCoverageSample(
        client,
        sample({ targetId, slot: slot + 1800, status: 'PASS' }),
        1800
      )
    ).toBe(true);
    expect(await hasTursoCoverageSample(client, targetId, slot, 900)).toBe(true);
    expect(await hasTursoCoverageSample(client, targetId, slot, 1800)).toBe(true);

    const now = new Date((slot + 86_400) * 1000);
    const as900 = await readTursoCoverageSummary(client, 24, now, 900);
    const as1800 = await readTursoCoverageSummary(client, 24, now, 1800);
    expect(as900.find((row) => row.id === targetId)).toMatchObject({
      expected: 96,
      observed: 96,
    });
    expect(as1800.find((row) => row.id === targetId)).toMatchObject({
      expected: 48,
      observed: 2,
      latest: { slot: slot + 1800, status: 'PASS' },
    });
    await client.execute('UPDATE coverage_slo_cadence_rollout SET rollout_start_slot = 0');
  });

  it('fails closed when a cadence marker is disabled or its 30-minute table is absent', async () => {
    await client.execute(
      'UPDATE coverage_slo_cadence_rollout SET enabled = 0 WHERE cadence_seconds = 1800'
    );
    await expect(readTursoCoverageCadenceStartSlot(client, 1800)).rejects.toThrow(
      'COVERAGE_SLO_30M_SCHEMA_UNAVAILABLE'
    );
    await client.execute(
      'UPDATE coverage_slo_cadence_rollout SET enabled = 0 WHERE cadence_seconds = 900'
    );
    await expect(readTursoCoverageCadenceStartSlot(client, 900)).rejects.toThrow(
      'COVERAGE_SLO_900_SCHEMA_UNAVAILABLE'
    );
    await client.execute('UPDATE coverage_slo_cadence_rollout SET enabled = 1');

    await client.execute('DROP TABLE coverage_slo_samples_30m');
    await expect(readTursoCoverageCadenceStartSlot(client, 1800)).rejects.toThrow(
      'COVERAGE_SLO_30M_SCHEMA_UNAVAILABLE'
    );
    await client.execute(`CREATE TABLE coverage_slo_samples_30m (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target_id TEXT NOT NULL,
      slot INTEGER NOT NULL,
      status TEXT NOT NULL,
      signed_ready INTEGER NOT NULL CHECK (signed_ready IN (0, 1)),
      reasons TEXT NOT NULL,
      proof TEXT,
      recorded_at TEXT NOT NULL,
      CONSTRAINT coverage_slo_samples_30m_unique UNIQUE (target_id, slot)
    )`);
  });

  it('persists unavailable samples without proof', async () => {
    await insertTursoCoverageSample(
      client,
      sample({
        targetId: 'HYPE:999:cov-v2',
        slot: 1_794_300_000,
        status: 'UNAVAILABLE',
        signedReady: false,
        reasons: ['PROBE_UNAVAILABLE', 'SIGNER_UNAVAILABLE'],
        proof: null,
      })
    );
    const rows = await client.execute(
      `SELECT status, proof FROM coverage_slo_samples WHERE target_id = 'HYPE:999:cov-v2'`
    );
    expect(rows.rows[0].status).toBe('UNAVAILABLE');
    expect(rows.rows[0].proof).toBeNull();
  });
});

describe('readTursoCoverageAlertHistory', () => {
  it('excludes legacy samples before the selected cadence rollout marker', async () => {
    const targetId = 'ALERT-ROLLOUT:1:cov-v2';
    const rolloutStartSlot = 1_794_300_300;
    await client.execute({
      sql: 'UPDATE coverage_slo_cadence_rollout SET rollout_start_slot = ? WHERE cadence_seconds = 900',
      args: [rolloutStartSlot],
    });
    await insertTursoCoverageSample(
      client,
      sample({ targetId, slot: rolloutStartSlot - 900, status: 'UNAVAILABLE' }),
      900
    );
    await insertTursoCoverageSample(
      client,
      sample({ targetId, slot: rolloutStartSlot, status: 'PASS' }),
      900
    );
    await insertTursoCoverageSample(
      client,
      sample({ targetId, slot: rolloutStartSlot + 900, status: 'UNAVAILABLE' }),
      900
    );

    const history = await readTursoCoverageAlertHistory(
      client,
      [targetId],
      rolloutStartSlot - 3 * 900,
      rolloutStartSlot + 1800,
      900
    );

    expect(history.map((row) => row.slot)).toEqual([rolloutStartSlot, rolloutStartSlot + 900]);
    await client.execute(
      'UPDATE coverage_slo_cadence_rollout SET rollout_start_slot = 0 WHERE cadence_seconds = 900'
    );
  });
});

describe('readTursoCoverageSummary', () => {
  it('aggregates window counts and the newest sample', async () => {
    const enrolled = '2026-11-10T00:00:00.000Z';
    await enrollTursoCoverageTarget(
      client,
      { id: 'SOL:1:cov-v2', asset: 'SOL', chainId: 1, policyId: 'cov-v2', objectiveBps: 9900 },
      enrolled
    );
    const base = 1_794_300_000;
    await insertTursoCoverageSample(
      client,
      sample({ targetId: 'SOL:1:cov-v2', slot: base, status: 'PASS', signedReady: true })
    );
    await insertTursoCoverageSample(
      client,
      sample({
        targetId: 'SOL:1:cov-v2',
        slot: base + 1800,
        status: 'UNAVAILABLE',
        signedReady: false,
        reasons: ['PROBE_UNAVAILABLE'],
        proof: null,
      })
    );
    const rows = await readTursoCoverageSummary(client, 24, new Date(1_794_310_000 * 1000), 900);
    const row = rows.find((r) => r.id === 'SOL:1:cov-v2');
    expect(row).toBeDefined();
    expect(row!.observed).toBe(2);
    expect(row!.data_ready).toBe(1);
    expect(row!.signed_ready).toBe(1);
    expect(row!.unavailable).toBe(1);
    expect(row!.expected).toBeGreaterThan(2);
    expect(row!.missing).toBe(row!.expected - 2);
    expect(row!.latest).toMatchObject({ slot: base + 1800, status: 'UNAVAILABLE' });
    expect(row!.latest!.reasons).toEqual(['PROBE_UNAVAILABLE']);
  });

  it('rejects unsupported windows', async () => {
    await expect(readTursoCoverageSummary(client, 48 as 24)).rejects.toThrow(
      'Unsupported SLO window'
    );
  });
});

describe('trimTursoCoverageSamples', () => {
  it('trims only the selected cadence namespace', async () => {
    const legacyTarget = 'RETENTION-900:1:cov-v2';
    const newTarget = 'RETENTION-1800:1:cov-v2';
    const old = '2025-08-01T00:00:00.000Z';
    await insertTursoCoverageSample(
      client,
      sample({ targetId: legacyTarget, slot: 1, recordedAt: old })
    );
    await insertTursoCoverageSample(
      client,
      sample({ targetId: newTarget, slot: 1, recordedAt: old }),
      1800
    );

    await trimTursoCoverageSamples(client, 90, new Date('2026-11-11T04:00:00Z'), 1800);
    const legacyAfter30mTrim = await client.execute({
      sql: 'SELECT count(*) AS n FROM coverage_slo_samples WHERE target_id = ?',
      args: [legacyTarget],
    });
    const newAfter30mTrim = await client.execute({
      sql: 'SELECT count(*) AS n FROM coverage_slo_samples_30m WHERE target_id = ?',
      args: [newTarget],
    });
    expect(Number(legacyAfter30mTrim.rows[0].n)).toBe(1);
    expect(Number(newAfter30mTrim.rows[0].n)).toBe(0);

    await trimTursoCoverageSamples(client, 90, new Date('2026-11-11T04:00:00Z'), 900);
    const legacyAfter900Trim = await client.execute({
      sql: 'SELECT count(*) AS n FROM coverage_slo_samples WHERE target_id = ?',
      args: [legacyTarget],
    });
    expect(Number(legacyAfter900Trim.rows[0].n)).toBe(0);
  });

  it('deletes samples older than the retention window', async () => {
    await insertTursoCoverageSample(
      client,
      sample({
        targetId: 'USDC:1:cov-v2',
        slot: 1,
        recordedAt: '2025-08-01T00:00:00.000Z',
      })
    );
    const removed = await trimTursoCoverageSamples(client, 90, new Date('2026-11-11T04:00:00Z'));
    expect(removed).toBeGreaterThanOrEqual(1);
  });

  it('rejects a non-positive retention window', async () => {
    await expect(trimTursoCoverageSamples(client, 0)).rejects.toThrow('positive integer');
  });

  it('fails when the database does not report the deletion count', async () => {
    const noCountClient = {
      execute: jest.fn().mockResolvedValue({ rows: [] }),
    } as unknown as Client;
    await expect(trimTursoCoverageSamples(noCountClient, 90)).rejects.toThrow(
      'COVERAGE_SLO_RETENTION_DELETE_COUNT_UNAVAILABLE'
    );
  });
});
