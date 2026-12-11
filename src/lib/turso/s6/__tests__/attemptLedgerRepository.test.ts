import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createClient, type Client } from '@libsql/client';

import {
  createS6AttemptLedgerRepository,
  readS6TursoAttemptLedgerConfig,
  S6AttemptLedgerRepositoryError,
  S6_PRODUCTION_TURSO_HOST,
  S6_TURSO_PRODUCTION_ENABLE_ENV,
} from '../attemptLedgerRepository';
import {
  S6_ASSET_REQUESTS,
  S6_ATTEMPT_LEDGER_SCHEMA_VERSION,
  S6_BASE_CHAIN_ID,
  S6_ITEM_CAP_ATOMIC_USDC,
  S6_LEGACY_PARTICIPANTS,
  S6_LEGACY_PLAN_ID,
  S6_LEGACY_POLICY_FINGERPRINT,
  S6_PAY_TO,
  S6_PLAN_ID,
  S6_POLICY_FINGERPRINT,
  S6_REQUEST_CHAIN_ID,
  S6_TOTAL_CAP_ATOMIC_USDC,
  S6_USDC_ASSET,
  type S6Provider,
} from '../plan';

const MIGRATION_V1_PATH = join(
  process.cwd(),
  'src/lib/turso/s6/migrations/0001_attempt_ledger.sql'
);
const MIGRATION_V2_PATH = join(process.cwd(), 'src/lib/turso/s6/migrations/0002_asset_slots.sql');
const TEST_TIME = '2026-12-09T00:00:00.000Z';
const PRODUCTION_GATE = { [S6_TURSO_PRODUCTION_ENABLE_ENV]: 'true' };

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
  const [v1, v2] = await Promise.all([
    readFile(MIGRATION_V1_PATH, 'utf8'),
    readFile(MIGRATION_V2_PATH, 'utf8'),
  ]);
  const transaction = await target.transaction('write');
  try {
    await transaction.executeMultiple(v1);
    await transaction.executeMultiple(v2);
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

function reserveRequest(index: number) {
  const request = S6_ASSET_REQUESTS[index];
  if (!request) throw new Error('missing S6 asset request fixture');
  return {
    planId: S6_PLAN_ID,
    asset: request.asset,
    requestChainId: request.requestChainId,
    expectedParticipants: request.expectedParticipants,
    amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
    totalCapAtomicUsdc: S6_TOTAL_CAP_ATOMIC_USDC,
  } as const;
}

describe('S6 asset attempt ledger repository', () => {
  it('stores an immutable v2 plan with six Ethereum asset requests and the correct payment network', async () => {
    const first = await initializePlan();
    const second = await initializePlan();

    expect(first).toEqual(second);
    expect(first.planId).toBe(S6_PLAN_ID);
    expect(first.policyFingerprint).toBe(S6_POLICY_FINGERPRINT);
    expect(first.legacyReservedAtomicUsdc).toBe('0');
    expect(first.attempts).toEqual([]);
    expect(randomUUID()).not.toBe(first.generationId);
    expect(
      await client.execute('SELECT schema_version FROM s6_attempt_ledger_schema_v2')
    ).toMatchObject({ rows: [{ schema_version: S6_ATTEMPT_LEDGER_SCHEMA_VERSION }] });
  });

  it('reserves each of the six immutable assets with its own exact participant set', async () => {
    await initializePlan();

    for (const [index, request] of S6_ASSET_REQUESTS.entries()) {
      const snapshot = await ledger.reserveAttempt(reserveRequest(index));
      expect(snapshot.attempts).toHaveLength(index + 1);
      expect(snapshot.attempts.at(-1)).toEqual({
        asset: request.asset,
        requestChainId: S6_REQUEST_CHAIN_ID,
        expectedParticipants: request.expectedParticipants,
        amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
        status: 'reserved',
      });
    }

    const final = await ledger.readPlan(S6_PLAN_ID);
    expect(final?.attempts).toHaveLength(6);
    expect(final?.attempts.map((attempt) => attempt.asset)).toEqual([
      'BTC',
      'ETH',
      'USDC',
      'COMP',
      'UNI',
      'BNB',
    ]);
    expect(
      final?.attempts.reduce((sum, attempt) => sum + BigInt(attempt.amountAtomicUsdc), 0n)
    ).toBe(BigInt(S6_TOTAL_CAP_ATOMIC_USDC));
    await expect(ledger.reserveAttempt(reserveRequest(0))).rejects.toThrow(
      S6AttemptLedgerRepositoryError
    );
  });

  it.each([
    ['missing participant', ['api3', 'band', 'chainlink', 'dia', 'reflector']],
    ['extra participant', ['api3', 'band', 'chainlink', 'dia', 'reflector', 'twap', 'extra']],
    ['duplicate participant', ['api3', 'band', 'chainlink', 'dia', 'reflector', 'twap', 'twap']],
  ])('rejects a %s from the BTC reservation', async (_label, participants) => {
    await initializePlan();
    const request = reserveRequest(0);
    await expect(
      ledger.reserveAttempt({
        ...request,
        expectedParticipants: participants as readonly S6Provider[],
      })
    ).rejects.toThrow(S6AttemptLedgerRepositoryError);
    expect((await ledger.readPlan(S6_PLAN_ID))?.attempts).toEqual([]);
  });

  it('keeps failed and unknown reservations charged and rejects retries after restart', async () => {
    await initializePlan();
    await ledger.reserveAttempt(reserveRequest(0));
    const failed = await ledger.recordAttemptOutcome({
      planId: S6_PLAN_ID,
      asset: 'BTC',
      status: 'failed',
    });
    expect(failed.attempts[0]?.status).toBe('failed');

    const restarted = createS6AttemptLedgerRepository(client);
    expect(
      await restarted.initializePlan({
        planId: S6_PLAN_ID,
        policyFingerprint: S6_POLICY_FINGERPRINT,
      })
    ).toEqual(failed);
    await expect(restarted.reserveAttempt(reserveRequest(0))).rejects.toThrow(
      S6AttemptLedgerRepositoryError
    );
    const next = await restarted.reserveAttempt(reserveRequest(1));
    expect(next.attempts.map((attempt) => attempt.asset)).toEqual(['BTC', 'ETH']);
    const unknown = await restarted.recordAttemptOutcome({
      planId: S6_PLAN_ID,
      asset: 'ETH',
      status: 'unknown',
    });
    expect(unknown.attempts[1]?.status).toBe('unknown');
  });

  it('carries all v1 reservations into the immutable v2 budget and blocks additional spend', async () => {
    await client.execute({
      sql: `INSERT INTO s6_attempt_plans (
        plan_id, generation_id, policy_fingerprint, payment_network, request_chain_id,
        payment_chain_id, payment_asset, pay_to, item_cap_atomic_usdc,
        total_cap_atomic_usdc, participants_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        S6_LEGACY_PLAN_ID,
        randomUUID(),
        S6_LEGACY_POLICY_FINGERPRINT,
        'eip155:8453',
        1,
        S6_BASE_CHAIN_ID,
        S6_USDC_ASSET,
        S6_PAY_TO,
        20_000,
        120_000,
        JSON.stringify(S6_LEGACY_PARTICIPANTS),
        TEST_TIME,
      ],
    });
    await client.execute({
      sql: `INSERT INTO s6_attempt_reservations
        (plan_id, attempt_no, participant, amount_atomic_usdc, reserved_at)
        VALUES (?, 1, 'api3', 20000, ?)`,
      args: [S6_LEGACY_PLAN_ID, TEST_TIME],
    });

    const migrated = await initializePlan();
    expect(migrated.legacyReservedAtomicUsdc).toBe('20000');
    await expect(ledger.reserveAttempt(reserveRequest(0))).rejects.toThrow(
      S6AttemptLedgerRepositoryError
    );
    expect(await ledger.readPlan(S6_PLAN_ID)).toMatchObject({
      legacyReservedAtomicUsdc: '20000',
      attempts: [],
    });
  });

  it('rejects schema marker INSERT OR REPLACE and preserves the original v2 plan and rows', async () => {
    const plan = await initializePlan();
    const reserved = await ledger.reserveAttempt(reserveRequest(0));
    await expect(
      client.execute(
        'INSERT OR REPLACE INTO s6_attempt_ledger_schema_v2 (schema_version) VALUES (2)'
      )
    ).rejects.toThrow();
    await expect(
      client.execute({
        sql: `INSERT OR REPLACE INTO s6_asset_attempt_plans_v2 (
          plan_id, generation_id, policy_fingerprint, payment_network, request_chain_id,
          payment_chain_id, payment_asset, pay_to, item_cap_atomic_usdc,
          total_cap_atomic_usdc, trade_action, trade_amount_usd, asset_requests_json,
          legacy_reserved_atomic_usdc, created_at
        ) SELECT plan_id, ?, policy_fingerprint, payment_network, request_chain_id,
          payment_chain_id, payment_asset, pay_to, item_cap_atomic_usdc,
          total_cap_atomic_usdc, trade_action, trade_amount_usd, asset_requests_json,
          legacy_reserved_atomic_usdc, created_at
          FROM s6_asset_attempt_plans_v2 WHERE plan_id = ?`,
        args: [randomUUID(), S6_PLAN_ID],
      })
    ).rejects.toThrow();

    const current = await ledger.readPlan(S6_PLAN_ID);
    expect(current?.generationId).toBe(plan.generationId);
    expect(current?.attempts).toEqual(reserved.attempts);
  });

  it('rejects updates, deletes, bad asset slots, and payment-chain drift in SQL', async () => {
    await initializePlan();
    await expect(
      client.execute('UPDATE s6_attempt_ledger_schema_v2 SET schema_version = 2')
    ).rejects.toThrow();
    await expect(client.execute('DELETE FROM s6_attempt_ledger_schema_v2')).rejects.toThrow();
    await expect(
      client.execute({
        sql: `INSERT INTO s6_asset_attempt_reservations_v2 (
          plan_id, attempt_no, asset_symbol, request_chain_id,
          expected_participants_json, amount_atomic_usdc, reserved_at
        ) VALUES (?, 1, 'ETH', 1, ?, 20000, ?)`,
        args: [S6_PLAN_ID, JSON.stringify(S6_ASSET_REQUESTS[0]?.expectedParticipants), TEST_TIME],
      })
    ).rejects.toThrow();
    expect((await ledger.readPlan(S6_PLAN_ID))?.attempts).toEqual([]);
  });

  it('serializes two repository handles so the same asset cannot be reserved twice', async () => {
    await initializePlan();
    const second = createS6AttemptLedgerRepository(client);
    const results = await Promise.allSettled([
      ledger.reserveAttempt(reserveRequest(0)),
      second.reserveAttempt(reserveRequest(0)),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect((await ledger.readPlan(S6_PLAN_ID))?.attempts).toHaveLength(1);
  });
});

describe('S6 Production Turso configuration', () => {
  it('requires the default-off explicit production gate', () => {
    expect(() =>
      readS6TursoAttemptLedgerConfig({
        TURSO_OPS_DATABASE_URL: `libsql://${S6_PRODUCTION_TURSO_HOST}`,
        TURSO_S6_ATTEMPT_LEDGER_AUTH_TOKEN: 'test-placeholder',
      })
    ).toThrow('production_disabled');
  });

  it('accepts only the fixed Production Turso host after the explicit gate', () => {
    expect(
      readS6TursoAttemptLedgerConfig({
        ...PRODUCTION_GATE,
        TURSO_OPS_DATABASE_URL: `libsql://${S6_PRODUCTION_TURSO_HOST}`,
        TURSO_S6_ATTEMPT_LEDGER_AUTH_TOKEN: 'test-placeholder',
      })
    ).toEqual({
      url: `libsql://${S6_PRODUCTION_TURSO_HOST}`,
      authToken: 'test-placeholder',
    });

    expect(() =>
      readS6TursoAttemptLedgerConfig({
        ...PRODUCTION_GATE,
        TURSO_OPS_DATABASE_URL: 'libsql://replacement.turso.io',
        TURSO_S6_ATTEMPT_LEDGER_AUTH_TOKEN: 'test-placeholder',
      })
    ).toThrow('database_url_invalid');
  });
});
