import { createClient, type Client } from '@libsql/client/web';

import {
  S6_ATTEMPT_LEDGER_SCHEMA_VERSION,
  S6_ITEM_CAP_ATOMIC_USDC,
  S6_PARTICIPANTS,
  S6_PLAN_ID,
  S6_POLICY_FINGERPRINT,
  S6_PAYMENT_NETWORK,
  S6_REQUEST_CHAIN_ID,
  S6_TOTAL_CAP_ATOMIC_USDC,
  S6_USDC_ASSET,
  S6_BASE_CHAIN_ID,
  S6_PAY_TO,
  type S6AttemptLedgerSnapshot,
  type S6ExternalAttemptLedger,
  type S6LedgerAttempt,
  type S6LedgerAttemptStatus,
  type S6Participant,
} from './plan';

const SCHEMA_TABLE = 's6_attempt_ledger_schema';
const RESERVATION_TABLE = 's6_attempt_reservations';
const OUTCOME_TABLE = 's6_attempt_outcomes';
const PLAN_TABLE = 's6_attempt_plans';
const TRANSACTION_HASH = /^0x[0-9a-f]{64}$/i;
export const S6_PRODUCTION_TURSO_HOST = 'insight-imokokok.aws-ap-southeast-1.turso.io';

const SNAPSHOT_SQL = `
  SELECT
    schema.schema_version AS schema_version,
    plan.plan_id AS plan_id,
    plan.generation_id AS generation_id,
    plan.policy_fingerprint AS policy_fingerprint,
    plan.payment_network AS payment_network,
    plan.request_chain_id AS request_chain_id,
    plan.payment_chain_id AS payment_chain_id,
    plan.payment_asset AS payment_asset,
    plan.pay_to AS pay_to,
    plan.item_cap_atomic_usdc AS item_cap_atomic_usdc,
    plan.total_cap_atomic_usdc AS total_cap_atomic_usdc,
    plan.participants_json AS participants_json,
    reservation.attempt_no AS attempt_no,
    reservation.participant AS participant,
    reservation.amount_atomic_usdc AS amount_atomic_usdc,
    outcome.status AS outcome_status,
    outcome.transaction_hash AS transaction_hash
  FROM ${SCHEMA_TABLE} AS schema
  LEFT JOIN ${PLAN_TABLE} AS plan ON plan.plan_id = ?
  LEFT JOIN ${RESERVATION_TABLE} AS reservation ON reservation.plan_id = plan.plan_id
  LEFT JOIN ${OUTCOME_TABLE} AS outcome
    ON outcome.plan_id = reservation.plan_id
    AND outcome.participant = reservation.participant
  WHERE schema.schema_version = ?
  ORDER BY reservation.attempt_no
`;

export class S6AttemptLedgerRepositoryError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`S6 Turso attempt ledger failed: ${code}`);
    this.name = 'S6AttemptLedgerRepositoryError';
    this.code = code;
  }
}

export interface S6TursoAttemptLedgerConfig {
  readonly url: string;
  readonly authToken: string;
}

export interface S6TursoAttemptLedgerHandle {
  readonly attemptLedger: S6ExternalAttemptLedger;
  close(): void;
}

export function readS6TursoAttemptLedgerConfig(
  env: Readonly<Record<string, string | undefined>> = process.env
): S6TursoAttemptLedgerConfig {
  // Bind runtime use to the existing Production Turso database identity. A
  // restricted table-scoped token is required; this adapter never provisions
  // a DB or treats a different/empty endpoint as a fresh budget.
  const url = (env.TURSO_OPS_DATABASE_URL ?? env.TURSO_PRICE_DATABASE_URL)?.trim();
  const authToken = env.TURSO_S6_ATTEMPT_LEDGER_AUTH_TOKEN?.trim();
  if (!url || !authToken) throw new S6AttemptLedgerRepositoryError('configuration_missing');

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new S6AttemptLedgerRepositoryError('database_url_invalid');
  }
  if (
    !['libsql:', 'https:'].includes(parsed.protocol) ||
    parsed.hostname.toLowerCase() !== S6_PRODUCTION_TURSO_HOST ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    (parsed.pathname !== '' && parsed.pathname !== '/')
  ) {
    throw new S6AttemptLedgerRepositoryError('database_url_invalid');
  }
  return { url, authToken };
}

/** Creates a Turso adapter using a dedicated, table-scoped runtime token. */
export function createS6TursoAttemptLedger(
  env: Readonly<Record<string, string | undefined>> = process.env
): S6TursoAttemptLedgerHandle {
  const config = readS6TursoAttemptLedgerConfig(env);
  const client = createClient({ url: config.url, authToken: config.authToken, concurrency: 1 });
  return {
    attemptLedger: createRepositoryLedger(client),
    close: () => client.close(),
  };
}

/** Builds the repository against an injected client, primarily for local SQLite tests. */
export function createS6AttemptLedgerRepository(client: Client): S6ExternalAttemptLedger {
  return createRepositoryLedger(client);
}

function createRepositoryLedger(client: Client): S6ExternalAttemptLedger {
  return {
    contract: 's6-append-only-attempt-ledger-v1',
    providerId: 'turso-s6-attempt-ledger-v1',
    initializePlan: async (input) => {
      assertRequestedPlan(input.planId, input.policyFingerprint);
      const transaction = await beginWriteTransaction(client);
      try {
        const current = await readSnapshot(transaction, input.planId);
        if (!current) {
          await transaction.execute({
            sql: `
              INSERT INTO ${PLAN_TABLE} (
                plan_id,
                generation_id,
                policy_fingerprint,
                payment_network,
                request_chain_id,
                payment_chain_id,
                payment_asset,
                pay_to,
                item_cap_atomic_usdc,
                total_cap_atomic_usdc,
                participants_json,
                created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `,
            args: [
              S6_PLAN_ID,
              globalThis.crypto.randomUUID(),
              S6_POLICY_FINGERPRINT,
              S6_PAYMENT_NETWORK,
              S6_REQUEST_CHAIN_ID,
              S6_BASE_CHAIN_ID,
              S6_USDC_ASSET,
              S6_PAY_TO,
              Number(S6_ITEM_CAP_ATOMIC_USDC),
              Number(S6_TOTAL_CAP_ATOMIC_USDC),
              JSON.stringify(S6_PARTICIPANTS),
              new Date().toISOString(),
            ],
          });
        }
        const snapshot = await readSnapshot(transaction, input.planId);
        if (!snapshot) throw new S6AttemptLedgerRepositoryError('plan_initialization_missing');
        await transaction.commit();
        return snapshot;
      } catch {
        await rollbackQuietly(transaction);
        throw new S6AttemptLedgerRepositoryError('plan_initialization_failed');
      } finally {
        transaction.close();
      }
    },
    readPlan: async (planId) => {
      if (planId !== S6_PLAN_ID) throw new S6AttemptLedgerRepositoryError('plan_id_mismatch');
      return readSnapshot(client, planId);
    },
    reserveAttempt: async (input) => {
      assertReservationRequest(input);
      const transaction = await beginWriteTransaction(client);
      try {
        const current = await readSnapshot(transaction, input.planId);
        if (!current) throw new S6AttemptLedgerRepositoryError('plan_not_initialized');
        const expectedParticipant = S6_PARTICIPANTS[current.attempts.length];
        if (input.participant !== expectedParticipant) {
          throw new S6AttemptLedgerRepositoryError('reservation_order_mismatch');
        }
        await transaction.execute({
          sql: `
            INSERT INTO ${RESERVATION_TABLE} (
              plan_id,
              attempt_no,
              participant,
              amount_atomic_usdc,
              reserved_at
            ) VALUES (?, ?, ?, ?, ?)
          `,
          args: [
            S6_PLAN_ID,
            current.attempts.length + 1,
            input.participant,
            Number(S6_ITEM_CAP_ATOMIC_USDC),
            new Date().toISOString(),
          ],
        });
        const snapshot = await readSnapshot(transaction, input.planId);
        if (!snapshot || snapshot.attempts.length !== current.attempts.length + 1) {
          throw new S6AttemptLedgerRepositoryError('reservation_not_recorded');
        }
        await transaction.commit();
        return snapshot;
      } catch {
        await rollbackQuietly(transaction);
        throw new S6AttemptLedgerRepositoryError('reservation_failed');
      } finally {
        transaction.close();
      }
    },
    recordAttemptOutcome: async (input) => {
      assertOutcomeRequest(input);
      const transaction = await beginWriteTransaction(client);
      try {
        const current = await readSnapshot(transaction, input.planId);
        const attempt = current?.attempts.find((item) => item.participant === input.participant);
        if (!attempt || attempt.status !== 'reserved') {
          throw new S6AttemptLedgerRepositoryError('attempt_not_reserved');
        }
        await transaction.execute({
          sql: `
            INSERT INTO ${OUTCOME_TABLE} (
              plan_id,
              participant,
              status,
              transaction_hash,
              recorded_at
            ) VALUES (?, ?, ?, ?, ?)
          `,
          args: [
            S6_PLAN_ID,
            input.participant,
            input.status,
            input.transaction ?? null,
            new Date().toISOString(),
          ],
        });
        const snapshot = await readSnapshot(transaction, input.planId);
        const recorded = snapshot?.attempts.find((item) => item.participant === input.participant);
        if (!snapshot || !recorded || recorded.status !== input.status) {
          throw new S6AttemptLedgerRepositoryError('outcome_not_recorded');
        }
        await transaction.commit();
        return snapshot;
      } catch {
        await rollbackQuietly(transaction);
        throw new S6AttemptLedgerRepositoryError('outcome_recording_failed');
      } finally {
        transaction.close();
      }
    },
  };
}

async function beginWriteTransaction(client: Client) {
  try {
    return await client.transaction('write');
  } catch {
    throw new S6AttemptLedgerRepositoryError('database_unavailable');
  }
}

async function readSnapshot(
  executor: Pick<Client, 'execute'>,
  planId: typeof S6_PLAN_ID
): Promise<S6AttemptLedgerSnapshot | null> {
  let result;
  try {
    result = await executor.execute({
      sql: SNAPSHOT_SQL,
      args: [planId, S6_ATTEMPT_LEDGER_SCHEMA_VERSION],
    });
  } catch {
    throw new S6AttemptLedgerRepositoryError('schema_unavailable');
  }
  if (
    result.rows.length === 0 ||
    Number(result.rows[0]?.schema_version) !== S6_ATTEMPT_LEDGER_SCHEMA_VERSION
  ) {
    throw new S6AttemptLedgerRepositoryError('schema_version_mismatch');
  }

  const first = result.rows[0];
  if (first?.plan_id == null) return null;
  assertPlanRow(first);

  const attempts: S6LedgerAttempt[] = [];
  for (const [index, row] of result.rows.entries()) {
    if (row.attempt_no == null) continue;
    const participant = S6_PARTICIPANTS[index];
    if (
      !participant ||
      Number(row.attempt_no) !== index + 1 ||
      row.participant !== participant ||
      Number(row.amount_atomic_usdc) !== Number(S6_ITEM_CAP_ATOMIC_USDC)
    ) {
      throw new S6AttemptLedgerRepositoryError('attempt_history_invalid');
    }
    const rawStatus = row.outcome_status;
    const status = rawStatus == null ? 'reserved' : String(rawStatus);
    if (
      status !== 'reserved' &&
      status !== 'confirmed' &&
      status !== 'failed' &&
      status !== 'unknown'
    ) {
      throw new S6AttemptLedgerRepositoryError('attempt_outcome_invalid');
    }
    const transaction = row.transaction_hash == null ? undefined : String(row.transaction_hash);
    if (transaction !== undefined && !TRANSACTION_HASH.test(transaction)) {
      throw new S6AttemptLedgerRepositoryError('transaction_hash_invalid');
    }
    attempts.push({
      participant,
      amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
      status,
      ...(transaction ? { transaction } : {}),
    });
  }

  if (attempts.length > S6_PARTICIPANTS.length) {
    throw new S6AttemptLedgerRepositoryError('attempt_history_over_cap');
  }
  return {
    planId: S6_PLAN_ID,
    generationId: String(first.generation_id),
    policyFingerprint: String(first.policy_fingerprint),
    attempts,
  };
}

function assertPlanRow(row: Record<string, unknown>): void {
  if (
    row.plan_id !== S6_PLAN_ID ||
    typeof row.generation_id !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      row.generation_id
    ) ||
    row.policy_fingerprint !== S6_POLICY_FINGERPRINT ||
    row.payment_network !== S6_PAYMENT_NETWORK ||
    Number(row.request_chain_id) !== S6_REQUEST_CHAIN_ID ||
    Number(row.payment_chain_id) !== S6_BASE_CHAIN_ID ||
    row.payment_asset !== S6_USDC_ASSET ||
    row.pay_to !== S6_PAY_TO ||
    Number(row.item_cap_atomic_usdc) !== Number(S6_ITEM_CAP_ATOMIC_USDC) ||
    Number(row.total_cap_atomic_usdc) !== Number(S6_TOTAL_CAP_ATOMIC_USDC) ||
    row.participants_json !== JSON.stringify(S6_PARTICIPANTS)
  ) {
    throw new S6AttemptLedgerRepositoryError('plan_policy_mismatch');
  }
}

function assertRequestedPlan(planId: string, policyFingerprint: string): void {
  if (planId !== S6_PLAN_ID) throw new S6AttemptLedgerRepositoryError('plan_id_mismatch');
  if (policyFingerprint !== S6_POLICY_FINGERPRINT) {
    throw new S6AttemptLedgerRepositoryError('policy_fingerprint_mismatch');
  }
}

function assertReservationRequest(input: {
  planId: string;
  participant: S6Participant;
  amountAtomicUsdc: string;
  totalCapAtomicUsdc: string;
}): void {
  if (
    input.planId !== S6_PLAN_ID ||
    input.amountAtomicUsdc !== S6_ITEM_CAP_ATOMIC_USDC ||
    input.totalCapAtomicUsdc !== S6_TOTAL_CAP_ATOMIC_USDC
  ) {
    throw new S6AttemptLedgerRepositoryError('reservation_policy_mismatch');
  }
}

function assertOutcomeRequest(input: {
  planId: string;
  participant: S6Participant;
  status: Exclude<S6LedgerAttemptStatus, 'reserved'>;
  transaction?: string;
}): void {
  if (input.planId !== S6_PLAN_ID) throw new S6AttemptLedgerRepositoryError('plan_id_mismatch');
  if (input.status !== 'confirmed' && input.status !== 'failed' && input.status !== 'unknown') {
    throw new S6AttemptLedgerRepositoryError('outcome_status_invalid');
  }
  if (input.transaction !== undefined && !TRANSACTION_HASH.test(input.transaction)) {
    throw new S6AttemptLedgerRepositoryError('transaction_hash_invalid');
  }
}

async function rollbackQuietly(
  transaction: Awaited<ReturnType<Client['transaction']>>
): Promise<void> {
  await transaction.rollback().catch(() => undefined);
}
