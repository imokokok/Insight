import { createClient } from '@supabase/supabase-js';

import {
  S6_ITEM_CAP_ATOMIC_USDC,
  S6_PLAN_ID,
  S6_POLICY_FINGERPRINT,
  S6_REQUEST_CHAIN_ID,
  S6_TOTAL_CAP_ATOMIC_USDC,
  getS6AssetRequest,
  type S6AttemptLedgerSnapshot,
  type S6ExternalAttemptLedger,
  type S6LedgerAttemptStatus,
} from '../../turso/s6/plan.ts';

export const S6_SUPABASE_PRODUCTION_HOST = 'gwzrvltwlannxiqriegq.supabase.co';
const S6_PRODUCTION_ENABLE_ENV = 'INSIGHT_S6_BASE_CAPPED_PRODUCTION_ENABLED';
const S6_BOOTSTRAP_SOURCE_LEDGER_ID = 'insight-imokokok.aws-ap-southeast-1.turso.io';
const S6_BOOTSTRAP_SOURCE_MODE = 'schema_absent_verified' as const;

const RPC = Object.freeze({
  read: 's6_ledger_read_plan',
  reserve: 's6_ledger_reserve_attempt',
  outcome: 's6_ledger_record_outcome',
} as const);

interface S6BootstrapReceipt {
  readonly receiptId: string;
  readonly sourceLedgerId: typeof S6_BOOTSTRAP_SOURCE_LEDGER_ID;
  readonly sourceMode: typeof S6_BOOTSTRAP_SOURCE_MODE;
  readonly reservationCount: 0;
  readonly reservedAtomicUsdc: '0';
  readonly summarySha256: string;
}

export type S6SupabaseRpcName = (typeof RPC)[keyof typeof RPC];

export interface S6SupabaseRpcResponse {
  readonly data: unknown;
  readonly error: unknown | null;
}

/** The adapter is deliberately limited to the four database RPCs. */
export interface S6SupabaseRpcClient {
  rpc(
    name: S6SupabaseRpcName,
    args: Readonly<Record<string, unknown>>
  ): PromiseLike<S6SupabaseRpcResponse>;
}

export interface S6SupabaseAttemptLedgerConfig {
  readonly url: string;
  readonly serviceRoleKey: string;
}

export class S6SupabaseAttemptLedgerError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`S6 Supabase attempt ledger failed: ${code}`);
    this.name = 'S6SupabaseAttemptLedgerError';
    this.code = code;
  }
}

/**
 * Production is pinned to the active Supabase project and stays disabled
 * unless the existing explicit S6 production gate is enabled.
 */
export function readS6SupabaseAttemptLedgerConfig(
  env: Readonly<Record<string, string | undefined>> = process.env
): S6SupabaseAttemptLedgerConfig {
  if (env[S6_PRODUCTION_ENABLE_ENV] !== 'true') {
    throw new S6SupabaseAttemptLedgerError('production_disabled');
  }

  const rawUrl = (env.SUPABASE_URL ?? env.NEXT_PUBLIC_SUPABASE_URL)?.trim();
  const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!rawUrl || !serviceRoleKey) {
    throw new S6SupabaseAttemptLedgerError('configuration_missing');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new S6SupabaseAttemptLedgerError('database_url_invalid');
  }

  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname.toLowerCase() !== S6_SUPABASE_PRODUCTION_HOST ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    (parsed.pathname !== '' && parsed.pathname !== '/') ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new S6SupabaseAttemptLedgerError('production_project_mismatch');
  }

  return { url: parsed.origin, serviceRoleKey };
}

/** Creates the production adapter after the caller has passed S6 CLI gates. */
export function createS6SupabaseAttemptLedger(
  env: Readonly<Record<string, string | undefined>> = process.env
): S6ExternalAttemptLedger {
  const config = readS6SupabaseAttemptLedgerConfig(env);
  const client = createClient(config.url, config.serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  return createS6SupabaseAttemptLedgerRepository({
    rpc: (name, args) =>
      client.rpc(name, args as never) as unknown as PromiseLike<S6SupabaseRpcResponse>,
  });
}

/** Builds against a narrow RPC-only client for deterministic local tests. */
export function createS6SupabaseAttemptLedgerRepository(
  client: S6SupabaseRpcClient
): S6ExternalAttemptLedger {
  return {
    contract: 's6-append-only-asset-attempt-ledger-v2',
    providerId: 'supabase-postgres-s6-budget-ledger-v1',
    // Compatibility with the shared ledger interface only. This is read-only:
    // the one-time owner bootstrap is deliberately absent from the runtime RPC set.
    initializePlan: async (input) => {
      assertPlan(input.planId, input.policyFingerprint);
      const data = await callRpc(client, RPC.read, { p_plan_id: input.planId });
      if (data === null) throw new S6SupabaseAttemptLedgerError('plan_not_initialized');
      return readSnapshot(data);
    },
    readPlan: async (planId) => {
      assertPlanId(planId);
      const data = await callRpc(client, RPC.read, { p_plan_id: planId });
      return data === null ? null : readSnapshot(data);
    },
    reserveAttempt: async (input) => {
      assertReservation(input);
      return readSnapshot(
        await callRpc(client, RPC.reserve, {
          p_plan_id: input.planId,
          p_policy_fingerprint: S6_POLICY_FINGERPRINT,
          p_asset_symbol: input.asset,
          p_request_chain_id: input.requestChainId,
          p_expected_participants: [...input.expectedParticipants],
          p_amount_atomic_usdc: input.amountAtomicUsdc,
          p_total_cap_atomic_usdc: input.totalCapAtomicUsdc,
        })
      );
    },
    recordAttemptOutcome: async (input) => {
      assertPlanId(input.planId);
      if (!getS6AssetRequest(input.asset) || !isOutcomeStatus(input.status)) {
        throw new S6SupabaseAttemptLedgerError('outcome_request_invalid');
      }
      if (input.transaction !== undefined && !/^0x[0-9a-f]{64}$/i.test(input.transaction)) {
        throw new S6SupabaseAttemptLedgerError('transaction_hash_invalid');
      }
      return readSnapshot(
        await callRpc(client, RPC.outcome, {
          p_plan_id: input.planId,
          p_asset_symbol: input.asset,
          p_status: input.status,
          p_transaction_hash: input.transaction ?? null,
        })
      );
    },
  };
}

function assertPlan(planId: string, policyFingerprint: string): void {
  assertPlanId(planId);
  if (policyFingerprint !== S6_POLICY_FINGERPRINT) {
    throw new S6SupabaseAttemptLedgerError('policy_fingerprint_mismatch');
  }
}

function assertPlanId(planId: string): void {
  if (planId !== S6_PLAN_ID) throw new S6SupabaseAttemptLedgerError('plan_id_mismatch');
}

function assertReservation(input: Parameters<S6ExternalAttemptLedger['reserveAttempt']>[0]): void {
  assertPlanId(input.planId);
  const request = getS6AssetRequest(input.asset);
  if (
    !request ||
    input.requestChainId !== S6_REQUEST_CHAIN_ID ||
    input.amountAtomicUsdc !== S6_ITEM_CAP_ATOMIC_USDC ||
    input.totalCapAtomicUsdc !== S6_TOTAL_CAP_ATOMIC_USDC ||
    !sameStrings(input.expectedParticipants, request.expectedParticipants)
  ) {
    throw new S6SupabaseAttemptLedgerError('reservation_policy_mismatch');
  }
}

async function callRpc(
  client: S6SupabaseRpcClient,
  name: S6SupabaseRpcName,
  args: Readonly<Record<string, unknown>>
): Promise<unknown> {
  let response: unknown;
  try {
    response = await client.rpc(name, args);
  } catch {
    throw new S6SupabaseAttemptLedgerError('rpc_unavailable');
  }

  if (!isRecord(response) || !('data' in response) || !('error' in response)) {
    throw new S6SupabaseAttemptLedgerError('rpc_response_invalid');
  }
  if (response.error !== null) {
    throw new S6SupabaseAttemptLedgerError(mapRpcError(response.error));
  }
  return response.data;
}

function readSnapshot(value: unknown): S6AttemptLedgerSnapshot {
  if (
    !isRecord(value) ||
    value.planId !== S6_PLAN_ID ||
    typeof value.generationId !== 'string' ||
    typeof value.policyFingerprint !== 'string' ||
    typeof value.legacyReservedAtomicUsdc !== 'string' ||
    !Array.isArray(value.attempts)
  ) {
    throw new S6SupabaseAttemptLedgerError('rpc_response_invalid');
  }
  if (!('bootstrapReceipt' in value)) {
    throw new S6SupabaseAttemptLedgerError('bootstrap_receipt_missing');
  }
  if (!isValidBootstrapReceipt(value.bootstrapReceipt, value.legacyReservedAtomicUsdc)) {
    throw new S6SupabaseAttemptLedgerError('bootstrap_receipt_invalid');
  }
  return value as unknown as S6AttemptLedgerSnapshot;
}

function isValidBootstrapReceipt(
  value: unknown,
  ledgerReserved: string
): value is S6BootstrapReceipt {
  if (
    !isRecord(value) ||
    typeof value.receiptId !== 'string' ||
    value.receiptId.trim().length === 0 ||
    value.receiptId.length > 200 ||
    typeof value.sourceLedgerId !== 'string' ||
    value.sourceLedgerId.trim().length === 0 ||
    value.sourceLedgerId.length > 200 ||
    value.sourceLedgerId !== S6_BOOTSTRAP_SOURCE_LEDGER_ID ||
    value.sourceMode !== S6_BOOTSTRAP_SOURCE_MODE ||
    value.reservationCount !== 0 ||
    value.reservedAtomicUsdc !== '0' ||
    typeof value.summarySha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(value.summarySha256)
  ) {
    return false;
  }

  return ledgerReserved === '0';
}

function mapRpcError(error: unknown): string {
  if (!isRecord(error) || typeof error.code !== 'string') return 'rpc_rejected';
  switch (error.code) {
    case '23505':
      return 'reservation_already_exists';
    case '42501':
      return 'permission_denied';
    case 'P0002':
      return 'plan_not_initialized';
    default:
      return 'rpc_rejected';
  }
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function isOutcomeStatus(value: string): value is Exclude<S6LedgerAttemptStatus, 'reserved'> {
  return value === 'confirmed' || value === 'failed' || value === 'unknown';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
