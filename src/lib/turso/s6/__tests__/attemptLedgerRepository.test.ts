import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createClient, type Client } from '@libsql/client';

import {
  createS6AttemptLedgerRepository,
  readS6TursoAttemptLedgerConfig,
  S6AttemptLedgerRepositoryError,
  S6_PRODUCTION_TURSO_HOST,
} from '../attemptLedgerRepository';
import {
  S6_ATTEMPT_LEDGER_SCHEMA_VERSION,
  S6_BASE_CHAIN_ID,
  S6_ITEM_CAP_ATOMIC_USDC,
  S6_PARTICIPANTS,
  S6_PAY_TO,
  S6_PLAN_ID,
  S6_PAYMENT_NETWORK,
  S6_POLICY_FINGERPRINT,
  S6_REQUEST_CHAIN_ID,
  S6_TOTAL_CAP_ATOMIC_USDC,
  S6_USDC_ASSET,
} from '../plan';

const MIGRATION_SQL_PATH = join(
  process.cwd(),
  'src/lib/turso/s6/migrations/0001_attempt_ledger.sql'
);
const TEST_TIME = '2026-12-09T00:00:00.000Z';

let client: Client;
let ledger: ReturnType<typeof createS6AttemptLedgerRepository>;

beforeEach(async () => {
  client = createClient({ url: 'file::memory:' });
  await installLocalSchema(client);
  ledger = createS6AttemptLedgerRepository(client);
});

afterEach(() => {
  client.close();
});

async function installLocalSchema(target: Client): Promise<void> {
  const sql = await readFile(MIGRATION_SQL_PATH, 'utf8');
  const transaction = await target.transaction('write');
  try {
    await transaction.executeMultiple(sql);
    await transaction.commit();
  } catch (error) {
    await transaction.rollback().catch(() => undefined);
    throw error;
  } finally {
    transaction.close();
  }
}

async function initializePlan() {
  return ledger.initializePlan({
    planId: S6_PLAN_ID,
    policyFingerprint: S6_POLICY_FINGERPRINT,
  });
}

async function reserve(participant: (typeof S6_PARTICIPANTS)[number]) {
  return ledger.reserveAttempt({
    planId: S6_PLAN_ID,
    participant,
    amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
    totalCapAtomicUsdc: S6_TOTAL_CAP_ATOMIC_USDC,
  });
}

describe('S6 Turso attempt ledger repository', () => {
  it('stores the immutable Base plan and returns the same generation on restart', async () => {
    const first = await initializePlan();
    const second = await initializePlan();

    expect(first).toEqual(second);
    expect(first.planId).toBe(S6_PLAN_ID);
    expect(first.policyFingerprint).toBe(S6_POLICY_FINGERPRINT);
    expect(first.attempts).toEqual([]);
    expect(randomUUID()).not.toBe(first.generationId);
  });

  it('reserves the six fixed participants in order at 20,000 atomic USDC each', async () => {
    await initializePlan();

    for (const [index, participant] of S6_PARTICIPANTS.entries()) {
      const snapshot = await reserve(participant);
      expect(snapshot.attempts).toHaveLength(index + 1);
      expect(snapshot.attempts.at(-1)).toEqual({
        participant,
        amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
        status: 'reserved',
      });
    }

    const final = await ledger.readPlan(S6_PLAN_ID);
    expect(final?.attempts).toHaveLength(6);
    expect(
      final?.attempts.reduce((sum, attempt) => sum + BigInt(attempt.amountAtomicUsdc), 0n)
    ).toBe(BigInt(S6_TOTAL_CAP_ATOMIC_USDC));
    await expect(
      client.execute({
        sql: `INSERT INTO s6_attempt_reservations
          (plan_id, attempt_no, participant, amount_atomic_usdc, reserved_at)
          VALUES (?, 7, 'twap', 20000, ?)`,
        args: [S6_PLAN_ID, TEST_TIME],
      })
    ).rejects.toThrow();
  });

  it('keeps unknown and failed outcomes charged and refuses a participant replay', async () => {
    await initializePlan();
    await reserve('api3');
    const unknown = await ledger.recordAttemptOutcome({
      planId: S6_PLAN_ID,
      participant: 'api3',
      status: 'unknown',
    });
    expect(unknown.attempts[0]?.status).toBe('unknown');

    const next = await reserve('band');
    expect(next.attempts).toHaveLength(2);
    await expect(reserve('api3')).rejects.toThrow(S6AttemptLedgerRepositoryError);
    await expect(
      ledger.recordAttemptOutcome({
        planId: S6_PLAN_ID,
        participant: 'band',
        status: 'failed',
      })
    ).resolves.toMatchObject({ attempts: [{ status: 'unknown' }, { status: 'failed' }] });
  });

  it('rejects duplicate INSERT OR REPLACE while preserving all original rows', async () => {
    const plan = await initializePlan();
    await reserve('api3');
    await ledger.recordAttemptOutcome({
      planId: S6_PLAN_ID,
      participant: 'api3',
      status: 'failed',
    });

    await expect(
      client.execute({
        sql: 'INSERT OR REPLACE INTO s6_attempt_ledger_schema (schema_version) VALUES (1)',
      })
    ).rejects.toThrow();

    await expect(
      client.execute({
        sql: `INSERT OR REPLACE INTO s6_attempt_plans (
          plan_id, generation_id, policy_fingerprint, payment_network, request_chain_id,
          payment_chain_id, payment_asset, pay_to, item_cap_atomic_usdc,
          total_cap_atomic_usdc, participants_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          S6_PLAN_ID,
          randomUUID(),
          S6_POLICY_FINGERPRINT,
          S6_PAYMENT_NETWORK,
          S6_REQUEST_CHAIN_ID,
          S6_BASE_CHAIN_ID,
          S6_USDC_ASSET,
          S6_PAY_TO,
          20_000,
          120_000,
          JSON.stringify(S6_PARTICIPANTS),
          TEST_TIME,
        ],
      })
    ).rejects.toThrow();
    await expect(
      client.execute({
        sql: `INSERT OR REPLACE INTO s6_attempt_reservations
          (plan_id, attempt_no, participant, amount_atomic_usdc, reserved_at)
          VALUES (?, 1, 'api3', 20000, ?)`,
        args: [S6_PLAN_ID, TEST_TIME],
      })
    ).rejects.toThrow();
    await expect(
      client.execute({
        sql: `INSERT OR REPLACE INTO s6_attempt_outcomes
          (plan_id, participant, status, transaction_hash, recorded_at)
          VALUES (?, 'api3', 'unknown', NULL, ?)`,
        args: [S6_PLAN_ID, TEST_TIME],
      })
    ).rejects.toThrow();

    const current = await ledger.readPlan(S6_PLAN_ID);
    expect(current?.generationId).toBe(plan.generationId);
    expect(current?.attempts).toHaveLength(1);
    expect(current?.attempts[0]?.status).toBe('failed');
  });

  it('rejects UPDATE and DELETE on schema, policy, reservations, and outcomes', async () => {
    await initializePlan();
    await reserve('api3');
    await ledger.recordAttemptOutcome({
      planId: S6_PLAN_ID,
      participant: 'api3',
      status: 'unknown',
    });

    const immutableTables = [
      ['s6_attempt_ledger_schema', 'schema_version = schema_version'],
      ['s6_attempt_plans', 'generation_id = generation_id'],
      ['s6_attempt_reservations', 'amount_atomic_usdc = amount_atomic_usdc'],
      ['s6_attempt_outcomes', 'status = status'],
    ] as const;
    for (const [table, assignment] of immutableTables) {
      await expect(client.execute(`UPDATE ${table} SET ${assignment}`)).rejects.toThrow();
      await expect(client.execute(`DELETE FROM ${table}`)).rejects.toThrow();
    }

    expect((await ledger.readPlan(S6_PLAN_ID))?.attempts).toHaveLength(1);
  });

  it('rejects out-of-order, non-whitelisted, and over-cap direct insertions', async () => {
    await initializePlan();

    await expect(
      client.execute({
        sql: `INSERT INTO s6_attempt_reservations
          (plan_id, attempt_no, participant, amount_atomic_usdc, reserved_at)
          VALUES (?, 2, 'band', 20000, ?)`,
        args: [S6_PLAN_ID, TEST_TIME],
      })
    ).rejects.toThrow();
    await expect(
      client.execute({
        sql: `INSERT INTO s6_attempt_reservations
          (plan_id, attempt_no, participant, amount_atomic_usdc, reserved_at)
          VALUES (?, 1, 'btc', 20000, ?)`,
        args: [S6_PLAN_ID, TEST_TIME],
      })
    ).rejects.toThrow();
    await expect(
      client.execute({
        sql: `INSERT INTO s6_attempt_reservations
          (plan_id, attempt_no, participant, amount_atomic_usdc, reserved_at)
          VALUES (?, 1, 'api3', 20001, ?)`,
        args: [S6_PLAN_ID, TEST_TIME],
      })
    ).rejects.toThrow();
    expect((await ledger.readPlan(S6_PLAN_ID))?.attempts).toEqual([]);
  });

  it('serializes concurrent repositories so only one fixed reservation succeeds', async () => {
    await initializePlan();
    const second = createS6AttemptLedgerRepository(client);

    const results = await Promise.allSettled([
      reserve('api3'),
      second.reserveAttempt({
        planId: S6_PLAN_ID,
        participant: 'api3',
        amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
        totalCapAtomicUsdc: S6_TOTAL_CAP_ATOMIC_USDC,
      }),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect((await ledger.readPlan(S6_PLAN_ID))?.attempts).toHaveLength(1);
  });

  it('fails closed when the schema is missing or the policy fingerprint changes', async () => {
    const empty = createClient({ url: 'file::memory:' });
    try {
      await expect(createS6AttemptLedgerRepository(empty).readPlan(S6_PLAN_ID)).rejects.toThrow(
        S6AttemptLedgerRepositoryError
      );
    } finally {
      empty.close();
    }

    await expect(
      ledger.initializePlan({ planId: S6_PLAN_ID, policyFingerprint: '0'.repeat(64) })
    ).rejects.toThrow('policy_fingerprint_mismatch');
  });

  it('rejects missing, non-Production, or substituted runtime endpoints without exposing values', () => {
    expect(() => readS6TursoAttemptLedgerConfig({})).toThrow('configuration_missing');
    expect(() =>
      readS6TursoAttemptLedgerConfig({
        TURSO_OPS_DATABASE_URL: 'https://example.com',
        TURSO_S6_ATTEMPT_LEDGER_AUTH_TOKEN: 'test-token-value',
      })
    ).toThrow(S6AttemptLedgerRepositoryError);
    expect(() =>
      readS6TursoAttemptLedgerConfig({
        TURSO_OPS_DATABASE_URL: 'libsql://attacker.turso.io',
        TURSO_S6_ATTEMPT_LEDGER_AUTH_TOKEN: 'test-only-token',
      })
    ).toThrow('database_url_invalid');
    expect(
      readS6TursoAttemptLedgerConfig({
        TURSO_OPS_DATABASE_URL: `libsql://${S6_PRODUCTION_TURSO_HOST}`,
        TURSO_S6_ATTEMPT_LEDGER_AUTH_TOKEN: 'test-only-token',
      })
    ).toEqual({
      url: `libsql://${S6_PRODUCTION_TURSO_HOST}`,
      authToken: 'test-only-token',
    });
    try {
      readS6TursoAttemptLedgerConfig({
        TURSO_OPS_DATABASE_URL: 'https://example.com',
        TURSO_S6_ATTEMPT_LEDGER_AUTH_TOKEN: 'test-token-value',
      });
    } catch (error) {
      expect(String(error)).not.toContain('test-token-value');
    }
  });

  it('keeps the chain, recipient, and immutable policy fingerprint fixed', () => {
    const policy = {
      paymentNetwork: S6_PAYMENT_NETWORK,
      requestChainId: S6_REQUEST_CHAIN_ID,
      paymentAsset: S6_USDC_ASSET,
      payTo: S6_PAY_TO,
      itemCapAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
      totalCapAtomicUsdc: S6_TOTAL_CAP_ATOMIC_USDC,
      participants: [...S6_PARTICIPANTS],
    };
    const fingerprint = createHash('sha256').update(JSON.stringify(policy)).digest('hex');

    expect(fingerprint).toBe(S6_POLICY_FINGERPRINT);
    expect(S6_ATTEMPT_LEDGER_SCHEMA_VERSION).toBe(1);
    expect(S6_REQUEST_CHAIN_ID).toBe(1);
    expect(S6_BASE_CHAIN_ID).toBe(8453);
  });
});
