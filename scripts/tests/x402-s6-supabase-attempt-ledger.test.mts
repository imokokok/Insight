import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  createS6SupabaseAttemptLedgerRepository,
  readS6SupabaseAttemptLedgerConfig,
  S6SupabaseAttemptLedgerError,
  S6_SUPABASE_PRODUCTION_HOST,
  type S6SupabaseRpcClient,
  type S6SupabaseRpcName,
  type S6SupabaseRpcResponse,
} from '../../src/lib/supabase/s6/attemptLedgerRepository.ts';
import {
  S6_ASSET_REQUESTS,
  S6_ITEM_CAP_ATOMIC_USDC,
  S6_PLAN_ID,
  S6_POLICY_FINGERPRINT,
  S6_TOTAL_CAP_ATOMIC_USDC,
  type S6AttemptLedgerSnapshot,
  type S6LedgerAttempt,
} from '../../src/lib/turso/s6/plan.ts';
import {
  initializeS6BaseChecks,
  runS6BaseChecksForTesting,
  S6RunnerError,
} from '../x402/s6-base-capped-runner.internal.mts';

const ENABLED_ENV = {
  INSIGHT_S6_BASE_CAPPED_PRODUCTION_ENABLED: 'true',
  SUPABASE_URL: `https://${S6_SUPABASE_PRODUCTION_HOST}`,
  SUPABASE_SERVICE_ROLE_KEY: 'test-placeholder',
};

class FakeAtomicRpc implements S6SupabaseRpcClient {
  readonly calls: Array<{ name: S6SupabaseRpcName; args: Readonly<Record<string, unknown>> }> = [];
  failNextReservation = false;
  private initialized: boolean;
  private includeBootstrapReceipt: boolean;
  private readRpcAvailable: boolean;
  private readonly generationId = randomUUID();
  private attempts: S6LedgerAttempt[] = [];

  constructor(
    options: {
      initialized?: boolean;
      includeBootstrapReceipt?: boolean;
      readRpcAvailable?: boolean;
      sourceMode?: string;
      summarySha256?: unknown;
    } = {}
  ) {
    this.initialized = options.initialized ?? true;
    this.includeBootstrapReceipt = options.includeBootstrapReceipt ?? true;
    this.readRpcAvailable = options.readRpcAvailable ?? true;
    this.sourceMode = options.sourceMode ?? 'schema_absent_verified';
    this.summarySha256 = options.summarySha256 ?? 'a'.repeat(64);
  }

  private readonly sourceMode: string;
  private readonly summarySha256: unknown;

  setPlanAvailable(available: boolean): void {
    this.initialized = available;
  }

  async rpc(
    name: S6SupabaseRpcName,
    args: Readonly<Record<string, unknown>>
  ): Promise<S6SupabaseRpcResponse> {
    this.calls.push({ name, args });

    if (name === 's6_ledger_read_plan') {
      if (!this.readRpcAvailable) return { data: null, error: { code: '42883' } };
      return {
        data: this.initialized ? this.snapshot() : null,
        error: null,
      };
    }

    if (name === 's6_ledger_reserve_attempt') {
      // Model two independent RPC callers reaching the database before either
      // response returns. The fake enforces the unique-asset constraint.
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (this.failNextReservation) {
        this.failNextReservation = false;
        return { data: null, error: { code: '40001' } };
      }
      if (!this.initialized) return { data: null, error: { code: 'P0002' } };
      const asset = String(args.p_asset_symbol);
      const request = S6_ASSET_REQUESTS.find((item) => item.asset === asset);
      if (
        !request ||
        args.p_plan_id !== S6_PLAN_ID ||
        args.p_policy_fingerprint !== S6_POLICY_FINGERPRINT ||
        args.p_amount_atomic_usdc !== S6_ITEM_CAP_ATOMIC_USDC ||
        args.p_total_cap_atomic_usdc !== S6_TOTAL_CAP_ATOMIC_USDC ||
        this.attempts.length >= S6_ASSET_REQUESTS.length
      ) {
        return { data: null, error: { code: '23514' } };
      }
      if (this.attempts.some((attempt) => attempt.asset === asset)) {
        return { data: null, error: { code: '23505' } };
      }
      this.attempts.push({
        asset: request.asset,
        requestChainId: request.requestChainId,
        expectedParticipants: [...request.expectedParticipants],
        amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
        status: 'reserved',
      });
      return { data: this.snapshot(), error: null };
    }

    if (name === 's6_ledger_record_outcome') {
      const attempt = this.attempts.find((item) => item.asset === args.p_asset_symbol);
      const status = args.p_status;
      if (!attempt || attempt.status !== 'reserved') {
        return { data: null, error: { code: '23514' } };
      }
      if (status !== 'confirmed' && status !== 'failed' && status !== 'unknown') {
        return { data: null, error: { code: '22023' } };
      }
      this.attempts = this.attempts.map((item) =>
        item.asset === attempt.asset
          ? {
              ...item,
              status,
              ...(typeof args.p_transaction_hash === 'string'
                ? { transaction: args.p_transaction_hash }
                : {}),
            }
          : item
      );
      return { data: this.snapshot(), error: null };
    }

    return { data: null, error: { code: '42883' } };
  }

  private snapshot(): S6AttemptLedgerSnapshot & { bootstrapReceipt?: Record<string, unknown> } {
    const snapshot = {
      planId: S6_PLAN_ID,
      generationId: this.generationId,
      policyFingerprint: S6_POLICY_FINGERPRINT,
      legacyReservedAtomicUsdc: '0',
      bootstrapReceipt: {
        receiptId: 'test-bootstrap-receipt',
        sourceLedgerId: 'insight-imokokok.aws-ap-southeast-1.turso.io',
        sourceMode: this.sourceMode,
        reservationCount: 0,
        reservedAtomicUsdc: '0',
        summarySha256: this.summarySha256,
      },
      attempts: this.attempts.map((attempt) => ({
        ...attempt,
        expectedParticipants: [...attempt.expectedParticipants],
      })),
    };
    if (!this.includeBootstrapReceipt) {
      const { bootstrapReceipt: _bootstrapReceipt, ...withoutReceipt } = snapshot;
      return withoutReceipt;
    }
    return snapshot;
  }
}

function reserveRequest(asset: (typeof S6_ASSET_REQUESTS)[number]['asset']) {
  const request = S6_ASSET_REQUESTS.find((item) => item.asset === asset)!;
  return {
    planId: S6_PLAN_ID,
    asset: request.asset,
    requestChainId: request.requestChainId,
    expectedParticipants: [...request.expectedParticipants],
    amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
    totalCapAtomicUsdc: S6_TOTAL_CAP_ATOMIC_USDC,
  };
}

test('production config is default-off and pinned to the current Production Supabase project', () => {
  assert.throws(
    () => readS6SupabaseAttemptLedgerConfig({}),
    (error: unknown) =>
      error instanceof S6SupabaseAttemptLedgerError && error.code === 'production_disabled'
  );
  assert.throws(
    () =>
      readS6SupabaseAttemptLedgerConfig({
        ...ENABLED_ENV,
        SUPABASE_URL: 'https://xrcgknyremzuaibvmkoz.supabase.co',
      }),
    (error: unknown) =>
      error instanceof S6SupabaseAttemptLedgerError && error.code === 'production_project_mismatch'
  );
  assert.equal(
    readS6SupabaseAttemptLedgerConfig(ENABLED_ENV).url,
    `https://${S6_SUPABASE_PRODUCTION_HOST}`
  );
});

test('adapter makes only the fixed S6 ledger RPC calls and transmits the immutable cap', async () => {
  const rpc = new FakeAtomicRpc();
  const ledger = createS6SupabaseAttemptLedgerRepository(rpc);

  await ledger.initializePlan({ planId: S6_PLAN_ID, policyFingerprint: S6_POLICY_FINGERPRINT });
  await ledger.readPlan(S6_PLAN_ID);
  await ledger.reserveAttempt(reserveRequest('BTC'));
  await ledger.recordAttemptOutcome({ planId: S6_PLAN_ID, asset: 'BTC', status: 'unknown' });

  assert.deepEqual(
    rpc.calls.map((call) => call.name),
    [
      's6_ledger_read_plan',
      's6_ledger_read_plan',
      's6_ledger_reserve_attempt',
      's6_ledger_record_outcome',
    ]
  );
  const reservationCall = rpc.calls.find((call) => call.name === 's6_ledger_reserve_attempt')!;
  assert.equal(reservationCall.args.p_amount_atomic_usdc, '20000');
  assert.equal(reservationCall.args.p_total_cap_atomic_usdc, '120000');
});

test('adapter rejects legacy-imported bootstrap receipts until an import contract exists', async () => {
  const rpc = new FakeAtomicRpc({ sourceMode: 'legacy_imported' });
  const ledger = createS6SupabaseAttemptLedgerRepository(rpc);

  await assert.rejects(
    ledger.readPlan(S6_PLAN_ID),
    (error: unknown) =>
      error instanceof S6SupabaseAttemptLedgerError && error.code === 'bootstrap_receipt_invalid'
  );
  assert.deepEqual(
    rpc.calls.map((call) => call.name),
    ['s6_ledger_read_plan']
  );
});

test('adapter rejects non-string bootstrap summary digests that stringify to valid hex', async () => {
  const rpc = new FakeAtomicRpc({ summarySha256: ['a'.repeat(64)] });
  const ledger = createS6SupabaseAttemptLedgerRepository(rpc);

  await assert.rejects(
    ledger.readPlan(S6_PLAN_ID),
    (error: unknown) =>
      error instanceof S6SupabaseAttemptLedgerError && error.code === 'bootstrap_receipt_invalid'
  );
  assert.deepEqual(
    rpc.calls.map((call) => call.name),
    ['s6_ledger_read_plan']
  );
});

test('runner requires an existing plan with a valid bootstrap receipt before reserve or quote', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'insight-s6-supabase-read-only-init-'));
  const journalPath = join(directory, 'journal.json');
  try {
    const missingPlanRpc = new FakeAtomicRpc({ initialized: false });
    const missingPlanLedger = createS6SupabaseAttemptLedgerRepository(missingPlanRpc);
    await assert.rejects(
      initializeS6BaseChecks({ journalPath, attemptLedger: missingPlanLedger }),
      (error: unknown) =>
        error instanceof S6RunnerError && error.code === 'external_attempt_ledger_uninitialized'
    );
    assert.deepEqual(
      missingPlanRpc.calls.map((call) => call.name),
      ['s6_ledger_read_plan']
    );

    const missingReceiptRpc = new FakeAtomicRpc({ includeBootstrapReceipt: false });
    const missingReceiptLedger = createS6SupabaseAttemptLedgerRepository(missingReceiptRpc);
    await assert.rejects(
      initializeS6BaseChecks({ journalPath, attemptLedger: missingReceiptLedger }),
      (error: unknown) =>
        error instanceof S6RunnerError && error.code === 'external_attempt_ledger_unavailable'
    );
    assert.deepEqual(
      missingReceiptRpc.calls.map((call) => call.name),
      ['s6_ledger_read_plan']
    );

    const missingReadRpc = new FakeAtomicRpc({ readRpcAvailable: false });
    const missingReadLedger = createS6SupabaseAttemptLedgerRepository(missingReadRpc);
    await assert.rejects(
      initializeS6BaseChecks({ journalPath, attemptLedger: missingReadLedger }),
      (error: unknown) =>
        error instanceof S6RunnerError && error.code === 'external_attempt_ledger_unavailable'
    );
    assert.deepEqual(
      missingReadRpc.calls.map((call) => call.name),
      ['s6_ledger_read_plan']
    );

    const rpc = new FakeAtomicRpc();
    const ledger = createS6SupabaseAttemptLedgerRepository(rpc);
    const initialized = await initializeS6BaseChecks({ journalPath, attemptLedger: ledger });
    assert.equal(initialized.initialized, true);
    assert.deepEqual(
      rpc.calls.map((call) => call.name),
      ['s6_ledger_read_plan']
    );

    let quoteCalls = 0;
    let dispatchCalls = 0;
    rpc.setPlanAvailable(false);
    await assert.rejects(
      runS6BaseChecksForTesting({
        journalPath,
        attemptLedger: ledger,
        expectedPayerAddress: '0x1111111111111111111111111111111111111111',
        lookupBaseReceipt: async () => {
          throw new Error('receipt lookup must not run');
        },
        requestQuote: async () => {
          quoteCalls += 1;
          return { httpStatus: 500 };
        },
        submitSinglePaymentAttempt: async () => {
          dispatchCalls += 1;
          throw new Error('payment dispatch must not run');
        },
      }),
      (error: unknown) =>
        error instanceof S6RunnerError && error.code === 'external_attempt_ledger_uninitialized'
    );
    assert.equal(quoteCalls, 0);
    assert.equal(dispatchCalls, 0);
    assert.equal(rpc.calls.filter((call) => call.name === 's6_ledger_reserve_attempt').length, 0);

    rpc.setPlanAvailable(true);
    await assert.rejects(
      runS6BaseChecksForTesting({
        journalPath,
        attemptLedger: ledger,
        expectedPayerAddress: '0x1111111111111111111111111111111111111111',
        lookupBaseReceipt: async () => {
          throw new Error('receipt lookup must not run');
        },
        requestQuote: async () => {
          quoteCalls += 1;
          return { httpStatus: 500 };
        },
        submitSinglePaymentAttempt: async () => {
          dispatchCalls += 1;
          throw new Error('payment dispatch must not run');
        },
      }),
      (error: unknown) => error instanceof S6RunnerError && error.code === 'quote_http_status'
    );
    assert.equal(quoteCalls, 1);
    assert.equal(dispatchCalls, 0);
    assert.equal(rpc.calls.filter((call) => call.name === 's6_ledger_reserve_attempt').length, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('permission denial fails closed without falling back to direct table writes', async () => {
  const calls: string[] = [];
  let directTableWrites = 0;
  const rpcClient = {
    async rpc(name: S6SupabaseRpcName): Promise<S6SupabaseRpcResponse> {
      calls.push(name);
      return { data: null, error: { code: '42501' } };
    },
    from() {
      directTableWrites += 1;
      throw new Error('direct table access is outside the adapter contract');
    },
  };
  const ledger = createS6SupabaseAttemptLedgerRepository(rpcClient);

  await assert.rejects(
    ledger.reserveAttempt(reserveRequest('BTC')),
    (error: unknown) =>
      error instanceof S6SupabaseAttemptLedgerError && error.code === 'permission_denied'
  );
  assert.deepEqual(calls, ['s6_ledger_reserve_attempt']);
  assert.equal(directTableWrites, 0);
});

test('two adapters contending for one asset preserve the database unique-key contract', async () => {
  const rpc = new FakeAtomicRpc();
  const firstClient = createS6SupabaseAttemptLedgerRepository(rpc);
  const secondClient = createS6SupabaseAttemptLedgerRepository(rpc);
  await firstClient.initializePlan({
    planId: S6_PLAN_ID,
    policyFingerprint: S6_POLICY_FINGERPRINT,
  });

  const results = await Promise.allSettled([
    firstClient.reserveAttempt(reserveRequest('BTC')),
    secondClient.reserveAttempt(reserveRequest('BTC')),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  const rejected = results.find((result) => result.status === 'rejected');
  assert.equal(rejected?.status, 'rejected');
  assert.ok(
    rejected?.status === 'rejected' && rejected.reason instanceof S6SupabaseAttemptLedgerError
  );
  assert.ok(
    rejected?.status === 'rejected' &&
      rejected.reason instanceof S6SupabaseAttemptLedgerError &&
      rejected.reason.code === 'reservation_already_exists'
  );
  assert.equal((await firstClient.readPlan(S6_PLAN_ID))?.attempts.length, 1);
});

test('failed and unknown outcomes keep reservations consumed and duplicate attempts blocked', async () => {
  const rpc = new FakeAtomicRpc();
  const ledger = createS6SupabaseAttemptLedgerRepository(rpc);
  await ledger.initializePlan({ planId: S6_PLAN_ID, policyFingerprint: S6_POLICY_FINGERPRINT });
  await ledger.reserveAttempt(reserveRequest('ETH'));
  await ledger.recordAttemptOutcome({ planId: S6_PLAN_ID, asset: 'ETH', status: 'unknown' });
  await ledger.reserveAttempt(reserveRequest('UNI'));
  await ledger.recordAttemptOutcome({ planId: S6_PLAN_ID, asset: 'UNI', status: 'failed' });

  const snapshot = await ledger.readPlan(S6_PLAN_ID);
  assert.equal(snapshot?.attempts.length, 2);
  assert.deepEqual(
    snapshot?.attempts.map((attempt) => [attempt.asset, attempt.status]),
    [
      ['ETH', 'unknown'],
      ['UNI', 'failed'],
    ]
  );
  assert.equal(
    snapshot?.attempts.reduce((total, attempt) => total + BigInt(attempt.amountAtomicUsdc), 0n),
    40_000n
  );
  for (const asset of ['ETH', 'UNI'] as const) {
    await assert.rejects(
      ledger.reserveAttempt(reserveRequest(asset)),
      (error: unknown) =>
        error instanceof S6SupabaseAttemptLedgerError && error.code === 'reservation_already_exists'
    );
  }
});

test('rejected reservation RPC returns no local success and leaves the fake transaction unchanged', async () => {
  const rpc = new FakeAtomicRpc();
  const ledger = createS6SupabaseAttemptLedgerRepository(rpc);
  await ledger.initializePlan({ planId: S6_PLAN_ID, policyFingerprint: S6_POLICY_FINGERPRINT });
  rpc.failNextReservation = true;

  await assert.rejects(
    ledger.reserveAttempt(reserveRequest('USDC')),
    (error: unknown) =>
      error instanceof S6SupabaseAttemptLedgerError && error.code === 'rpc_rejected'
  );
  assert.equal((await ledger.readPlan(S6_PLAN_ID))?.attempts.length, 0);
  assert.equal((await ledger.reserveAttempt(reserveRequest('USDC'))).attempts.length, 1);
});

test('all six fixed asset slots reserve exactly the 120000 atomic USDC plan cap', async () => {
  const rpc = new FakeAtomicRpc();
  const ledger = createS6SupabaseAttemptLedgerRepository(rpc);
  await ledger.initializePlan({ planId: S6_PLAN_ID, policyFingerprint: S6_POLICY_FINGERPRINT });
  let snapshot: S6AttemptLedgerSnapshot | null = null;
  for (const request of S6_ASSET_REQUESTS) {
    snapshot = await ledger.reserveAttempt(reserveRequest(request.asset));
  }

  assert.equal(snapshot?.attempts.length, 6);
  assert.equal(
    snapshot?.attempts
      .reduce((total, attempt) => total + BigInt(attempt.amountAtomicUsdc), 0n)
      .toString(),
    S6_TOTAL_CAP_ATOMIC_USDC
  );
});
