import { createClient, type Client } from '@libsql/client';

import { ensureTursoPriceSchema } from '../schema';
import { captureTursoPriceSlot, pruneExpiredTursoPriceEvents } from '../slotRepository';

import type { TursoPriceInput } from '../types';

function input(overrides: Partial<TursoPriceInput> = {}): TursoPriceInput {
  return {
    provider: 'dia',
    symbol: 'UNI',
    chainId: 1,
    price: 10,
    consensusPrice: 10,
    deviationPct: 0,
    latencyMs: 20,
    dataAgeSeconds: 1,
    confidence: 0.9,
    isSuccess: true,
    errorMessage: null,
    snapshotHourMs: 3_600_000,
    ...overrides,
  };
}

describe('Turso price retention policy', () => {
  let client: Client;

  beforeEach(async () => {
    client = createClient({ url: 'file::memory:' });
    await ensureTursoPriceSchema(client, 1);
  });

  afterEach(() => {
    client.close();
  });

  it('compacts ACKed payloads with the shorter window while keeping raw rows', async () => {
    const day = 24 * 60 * 60 * 1000;
    const now = 100 * day;
    const rows = [
      { slot: now - 40 * day, label: 'raw-expired' },
      { slot: now - 10 * day, label: 'acked-old' },
      { slot: now - 3 * day, label: 'acked-recent' },
    ];
    for (const row of rows) {
      await client.execute({
        sql: `INSERT INTO snapshot_slots(
          slot_ms,input_hash,raw_digest,canonical_payload,policy_version,
          received_count,candidate_count,persisted_count,summary_json,
          supabase_acknowledged_at_ms,created_at_ms
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        args: [
          row.slot,
          `hash-${row.label}`,
          `digest-${row.label}`,
          `{"slotMs":${row.slot},"inputs":[{"provider":"dia"}]}`,
          1,
          1,
          1,
          1,
          '{}',
          now - day,
          row.slot,
        ],
      });
    }

    await expect(
      pruneExpiredTursoPriceEvents(client, now, { ackedPayloadRetentionDays: 7 })
    ).resolves.toEqual({
      rawEventsPruned: 0,
      acknowledgedPayloadsCompacted: 2,
      rawEventsEligible: 0,
      acknowledgedPayloadsEligible: 2,
      skippedReason: null,
      nextRunAtMs: now + day,
    });

    const stored = await client.execute(
      'SELECT slot_ms, canonical_payload FROM snapshot_slots ORDER BY slot_ms'
    );
    const payloads = new Map(
      stored.rows.map((row) => [Number(row.slot_ms), String(row.canonical_payload)])
    );
    expect(payloads.get(now - 40 * day)).toBe(`{"slotMs":${now - 40 * day},"inputs":[]}`);
    expect(payloads.get(now - 10 * day)).toBe(`{"slotMs":${now - 10 * day},"inputs":[]}`);
    expect(payloads.get(now - 3 * day)).toContain('"provider":"dia"');
  });

  it('applies a new retention policy immediately and reports the next daily skip', async () => {
    const previousRawRetention = process.env.TURSO_PRICE_RAW_RETENTION_DAYS;
    const previousAckedPayloadRetention = process.env.TURSO_PRICE_ACKED_PAYLOAD_RETENTION_DAYS;
    const day = 24 * 60 * 60 * 1000;
    const now = 100 * day;
    const expiredSlotMs = now - 8 * day;
    process.env.TURSO_PRICE_RAW_RETENTION_DAYS = '7';
    process.env.TURSO_PRICE_ACKED_PAYLOAD_RETENTION_DAYS = '30';
    try {
      const expired = await captureTursoPriceSlot(
        client,
        [input({ snapshotHourMs: expiredSlotMs })],
        expiredSlotMs,
        1
      );
      await client.execute({
        sql: 'INSERT INTO price_maintenance(task_key,last_run_ms) VALUES(?,?)',
        args: ['raw-event-retention', now - 60 * 60 * 1000],
      });

      await expect(pruneExpiredTursoPriceEvents(client, now)).resolves.toEqual({
        rawEventsPruned: 1,
        acknowledgedPayloadsCompacted: 0,
        rawEventsEligible: 1,
        acknowledgedPayloadsEligible: 0,
        skippedReason: null,
        nextRunAtMs: now + day,
      });
      await expect(pruneExpiredTursoPriceEvents(client, now + 60 * 60 * 1000)).resolves.toEqual({
        rawEventsPruned: 0,
        acknowledgedPayloadsCompacted: 0,
        rawEventsEligible: null,
        acknowledgedPayloadsEligible: null,
        skippedReason: 'maintenance_interval',
        nextRunAtMs: now + day,
      });

      await expect(
        client.execute({
          sql: 'SELECT count(*) AS count FROM price_snapshots WHERE slot_ms=?',
          args: [expired.slotMs],
        })
      ).resolves.toMatchObject({ rows: [expect.objectContaining({ count: 0 })] });
    } finally {
      if (previousRawRetention === undefined) delete process.env.TURSO_PRICE_RAW_RETENTION_DAYS;
      else process.env.TURSO_PRICE_RAW_RETENTION_DAYS = previousRawRetention;
      if (previousAckedPayloadRetention === undefined) {
        delete process.env.TURSO_PRICE_ACKED_PAYLOAD_RETENTION_DAYS;
      } else {
        process.env.TURSO_PRICE_ACKED_PAYLOAD_RETENTION_DAYS = previousAckedPayloadRetention;
      }
    }
  });
});
