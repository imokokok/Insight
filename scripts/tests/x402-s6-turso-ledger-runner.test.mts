import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { createClient, type Client } from '@libsql/client';

import { createS6AttemptLedgerRepository } from '../../src/lib/turso/s6/attemptLedgerRepository.ts';
import {
  readS6AttemptLedgerMigrationConfig,
  runS6AttemptLedgerMigration,
} from '../turso/migrate-s6-attempt-ledger.mts';
import { runS6BaseCappedProduction } from '../x402/s6-base-capped-production.mts';
import {
  S6_ITEM_CAP_ATOMIC_USDC,
  S6_PARTICIPANTS,
  S6_PAY_TO,
  S6_PLAN_ID,
  S6_PAYMENT_NETWORK,
  S6_TOTAL_CAP_ATOMIC_USDC,
  S6_USDC_ASSET,
  type S6BaseReceiptEvidence,
  type S6ExternalAttemptLedger,
  type S6Participant,
  type S6PaymentReply,
  initializeS6BaseChecks,
  assertS6ProductionDispatchEnabled,
  runS6BaseChecksForTesting,
  runS6BaseChecksFromEnvironmentForTesting,
  S6_PRODUCTION_ENABLE_ENV,
  S6_PRODUCTION_DISPATCH_ENV,
  S6RunnerError,
} from '../x402/s6-base-capped-runner.internal.mts';
import { createS6BaseReceiptLookup } from '../x402/s6-base-receipt-verifier.mts';

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const RECIPIENT_TOPIC = `0x${S6_PAY_TO.slice(2).toLowerCase().padStart(64, '0')}`;
const MIGRATION_SQL_URL = new URL(
  '../../src/lib/turso/s6/migrations/0001_attempt_ledger.sql',
  import.meta.url
);
const NOW = () => new Date('2026-12-09T00:00:00.000Z');
const PRODUCTION_ARGS = [
  '--target',
  'production',
  '--enable-production',
  '--enable-dispatch',
] as const;

function productionGateEnv(): Record<string, string> {
  return {
    [S6_PRODUCTION_ENABLE_ENV]: 'true',
    [S6_PRODUCTION_DISPATCH_ENV]: 'true',
  };
}

interface LocalS6Context {
  readonly client: Client;
  readonly ledger: S6ExternalAttemptLedger;
  readonly directory: string;
  readonly journalPath: string;
  close(): Promise<void>;
}

async function createLocalS6Context(): Promise<LocalS6Context> {
  const directory = await mkdtemp(join(tmpdir(), 'insight-s6-turso-ledger-'));
  const databaseUrl = pathToFileURL(join(directory, 'ledger.db')).href;
  const journalPath = join(directory, 'journal.json');
  const migrationSql = await readFile(MIGRATION_SQL_URL, 'utf8');
  await runS6AttemptLedgerMigration(['--target', 'staging', '--enable-staging-migration'], {
    env: stagingMigrationEnv(),
    createClient: () => createClient({ url: databaseUrl }),
    migrationSql,
    log: () => undefined,
  });
  const client = createClient({ url: databaseUrl });
  const ledger = createS6AttemptLedgerRepository(client);
  await initializeS6BaseChecks({ journalPath, attemptLedger: ledger, now: NOW });
  return {
    client,
    ledger,
    directory,
    journalPath,
    async close() {
      client.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

function createMockBaseReceiptLookup(
  calls: string[]
): (transactionHash: string, signal: AbortSignal) => Promise<S6BaseReceiptEvidence> {
  const lookup = createS6BaseReceiptLookup({
    rpcUrl: 'https://base-rpc.test.invalid',
    clientFactory: () => ({
      async getChainId() {
        calls.push('eth_chainId');
        return 8453;
      },
      async getTransactionReceipt({ hash }) {
        calls.push('eth_getTransactionReceipt');
        assert.match(hash, /^0x[0-9a-f]{64}$/i);
        return receipt(hash);
      },
    }),
  });
  return lookup;
}

function transactionHashFor(index: number): string {
  return `0x${index.toString(16).padStart(64, '0')}`;
}

function stagingMigrationEnv(): Record<string, string> {
  return {
    INSIGHT_S6_STAGING_TURSO_DATABASE_URL:
      'libsql://insight-staging-imokokok.aws-ap-southeast-1.turso.io',
    INSIGHT_S6_STAGING_TURSO_AUTH_TOKEN: 'test-only-placeholder',
  };
}

function receipt(transactionHash: string) {
  return {
    transactionHash,
    status: 'success',
    logs: [
      {
        address: S6_USDC_ASSET,
        topics: [TRANSFER_TOPIC, `0x${'1'.padStart(64, '0')}`, RECIPIENT_TOPIC],
        data: `0x${BigInt(S6_ITEM_CAP_ATOMIC_USDC).toString(16).padStart(64, '0')}`,
      },
    ],
  };
}

function paymentReply(
  transaction: string,
  overrides: Partial<S6PaymentReply> = {}
): S6PaymentReply {
  return {
    httpStatus: 200,
    settlementStatus: 'confirmed',
    paymentNetwork: S6_PAYMENT_NETWORK,
    amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
    transaction,
    participants_after: [...S6_PARTICIPANTS],
    ...overrides,
  };
}

function quoteReply() {
  return {
    httpStatus: 402,
    quote: {
      network: S6_PAYMENT_NETWORK,
      scheme: 'exact',
      asset: S6_USDC_ASSET,
      amountAtomic: S6_ITEM_CAP_ATOMIC_USDC,
      payTo: S6_PAY_TO,
    },
  };
}

test('Turso-backed S6 runner completes only the six fixed checks with Base receipt verification', async () => {
  const context = await createLocalS6Context();
  const quoteParticipants: S6Participant[] = [];
  const paymentParticipants: S6Participant[] = [];
  const rpcCalls: string[] = [];
  let paymentIndex = 0;
  try {
    const lookupBaseReceipt = createMockBaseReceiptLookup(rpcCalls);
    const summary = await runS6BaseChecksForTesting({
      env: { INSIGHT_S6_API_KEY: 'test-only-key' },
      journalPath: context.journalPath,
      attemptLedger: context.ledger,
      lookupBaseReceipt,
      now: NOW,
      requestQuote: async (request, apiKey) => {
        assert.equal(apiKey, 'test-only-key');
        assert.equal(request.requestChainId, 1);
        assert.equal(request.paymentNetwork, 'eip155:8453');
        quoteParticipants.push(request.participant);
        return quoteReply();
      },
      submitSinglePaymentAttempt: async (request, apiKey) => {
        assert.equal(apiKey, 'test-only-key');
        assert.equal(request.amountAtomicUsdc, '20000');
        assert.equal(request.paymentNetwork, 'eip155:8453');
        paymentParticipants.push(request.participant);
        paymentIndex += 1;
        return paymentReply(transactionHashFor(paymentIndex));
      },
    });

    assert.deepEqual(quoteParticipants, [...S6_PARTICIPANTS]);
    assert.deepEqual(paymentParticipants, [...S6_PARTICIPANTS]);
    assert.equal(summary.confirmedCount, 6);
    assert.equal(summary.paidAttemptCount, 6);
    assert.equal(summary.reservedAtomicUsdc, S6_TOTAL_CAP_ATOMIC_USDC);
    assert.equal(rpcCalls.filter((call) => call === 'eth_chainId').length, 6);
    assert.equal(rpcCalls.filter((call) => call === 'eth_getTransactionReceipt').length, 6);
    assert.equal((await context.ledger.readPlan(S6_PLAN_ID))?.attempts.length, 6);
  } finally {
    await context.close();
  }
});

test('HTTP 500 is charged once and a restart cannot retry or advance the attempt', async () => {
  const context = await createLocalS6Context();
  let quoteCalls = 0;
  let paymentCalls = 0;
  try {
    const runOnce = () =>
      runS6BaseChecksForTesting({
        env: { INSIGHT_S6_API_KEY: 'test-only-key' },
        journalPath: context.journalPath,
        attemptLedger: context.ledger,
        lookupBaseReceipt: async () => {
          throw new Error('must not reach receipt lookup');
        },
        now: NOW,
        requestQuote: async () => {
          quoteCalls += 1;
          return { httpStatus: 500 };
        },
        submitSinglePaymentAttempt: async () => {
          paymentCalls += 1;
          throw new Error('payment must not be called after HTTP 500');
        },
      });

    await assert.rejects(runOnce(), (error: unknown) => {
      assert.ok(error instanceof S6RunnerError);
      assert.equal(error.code, 'quote_http_status');
      return true;
    });
    await assert.rejects(runOnce(), (error: unknown) => {
      assert.ok(error instanceof S6RunnerError);
      assert.equal(error.code, 'journal_has_unresolved_attempt');
      return true;
    });

    assert.equal(quoteCalls, 1);
    assert.equal(paymentCalls, 0);
    const snapshot = await context.ledger.readPlan(S6_PLAN_ID);
    assert.equal(snapshot?.attempts.length, 1);
    assert.equal(snapshot?.attempts[0]?.status, 'failed');
  } finally {
    await context.close();
  }
});

test('participants_after mismatch stops after one paid attempt and remains charged', async () => {
  const context = await createLocalS6Context();
  let quoteCalls = 0;
  let paymentCalls = 0;
  try {
    await assert.rejects(
      runS6BaseChecksForTesting({
        env: { INSIGHT_S6_API_KEY: 'test-only-key' },
        journalPath: context.journalPath,
        attemptLedger: context.ledger,
        lookupBaseReceipt: async () => {
          throw new Error('receipt lookup must not run after participants mismatch');
        },
        now: NOW,
        requestQuote: async () => {
          quoteCalls += 1;
          return quoteReply();
        },
        submitSinglePaymentAttempt: async () => {
          paymentCalls += 1;
          return paymentReply(transactionHashFor(1), {
            participants_after: [...S6_PARTICIPANTS.slice(1), 'btc'],
          });
        },
      }),
      (error: unknown) => {
        assert.ok(error instanceof S6RunnerError);
        assert.equal(error.code, 'participants_after_mismatch');
        return true;
      }
    );

    assert.equal(quoteCalls, 1);
    assert.equal(paymentCalls, 1);
    assert.equal((await context.ledger.readPlan(S6_PLAN_ID))?.attempts[0]?.status, 'failed');
  } finally {
    await context.close();
  }
});

test('lost local journal with external history fails closed before quote or payment', async () => {
  const context = await createLocalS6Context();
  const emptyJournal = join(context.directory, 'deleted-journal.json');
  const calls = 0;
  try {
    await context.ledger.reserveAttempt({
      planId: S6_PLAN_ID,
      participant: 'api3',
      amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
      totalCapAtomicUsdc: S6_TOTAL_CAP_ATOMIC_USDC,
    });
    await assert.rejects(
      initializeS6BaseChecks({
        journalPath: emptyJournal,
        attemptLedger: context.ledger,
        now: NOW,
      }),
      (error: unknown) => {
        assert.ok(error instanceof S6RunnerError);
        assert.equal(error.code, 'external_ledger_history_present');
        return true;
      }
    );

    assert.equal(calls, 0);
    assert.equal((await context.ledger.readPlan(S6_PLAN_ID))?.attempts.length, 1);
  } finally {
    await context.close();
  }
});

test('environment entrypoint rejects absent credentials before any callbacks', async () => {
  let quoteCalls = 0;
  let paymentCalls = 0;
  await assert.rejects(
    runS6BaseChecksFromEnvironmentForTesting(
      {
        requestQuote: async () => {
          quoteCalls += 1;
          return quoteReply();
        },
        submitSinglePaymentAttempt: async () => {
          paymentCalls += 1;
          return paymentReply(transactionHashFor(1));
        },
      },
      { argv: PRODUCTION_ARGS, env: productionGateEnv() }
    ),
    (error: unknown) => {
      assert.ok(error instanceof S6RunnerError);
      assert.equal(error.code, 'missing_runtime_api_key');
      return true;
    }
  );
  assert.equal(quoteCalls, 0);
  assert.equal(paymentCalls, 0);
});

test('environment entrypoint rejects missing dedicated ledger configuration before callbacks', async () => {
  let quoteCalls = 0;
  let paymentCalls = 0;
  await assert.rejects(
    runS6BaseChecksFromEnvironmentForTesting(
      {
        requestQuote: async () => {
          quoteCalls += 1;
          return quoteReply();
        },
        submitSinglePaymentAttempt: async () => {
          paymentCalls += 1;
          return paymentReply(transactionHashFor(1));
        },
      },
      {
        argv: PRODUCTION_ARGS,
        env: {
          ...productionGateEnv(),
          INSIGHT_S6_API_KEY: 'test-only-key',
          INSIGHT_S6_BASE_RPC_URL: 'https://base-rpc.test.invalid',
        },
      }
    ),
    /configuration_missing/
  );
  assert.equal(quoteCalls, 0);
  assert.equal(paymentCalls, 0);
});

test('production gate defaults off and checks target before credentials or callbacks', async () => {
  for (const [argv, env, code] of [
    [[], {}, 'production_target_required'],
    [
      ['--target', 'staging', '--enable-production', '--enable-dispatch'],
      {},
      'production_target_required',
    ],
    [PRODUCTION_ARGS, {}, 'production_disabled'],
    [PRODUCTION_ARGS, { [S6_PRODUCTION_ENABLE_ENV]: 'true' }, 'production_dispatch_disabled'],
  ] as const) {
    assert.throws(
      () => assertS6ProductionDispatchEnabled(argv, env),
      (error: unknown) => error instanceof S6RunnerError && error.code === code
    );
  }
});

test('managed production entrypoint ignores caller-supplied argv and env overrides', async () => {
  let callbackCalls = 0;
  const options = {
    requestQuote: async () => {
      callbackCalls += 1;
      return quoteReply();
    },
    submitSinglePaymentAttempt: async () => {
      callbackCalls += 1;
      return paymentReply(transactionHashFor(1));
    },
  };
  const callerOverrides = {
    ...options,
    argv: PRODUCTION_ARGS,
    env: productionGateEnv(),
  };

  await assert.rejects(
    runS6BaseCappedProduction(callerOverrides),
    (error: unknown) => error instanceof S6RunnerError
  );
  assert.equal(callbackCalls, 0);
});

test('Production dispatch rejects a substituted Turso host before quote or payment', async () => {
  let callbackCalls = 0;
  await assert.rejects(
    runS6BaseChecksFromEnvironmentForTesting(
      {
        requestQuote: async () => {
          callbackCalls += 1;
          return quoteReply();
        },
        submitSinglePaymentAttempt: async () => {
          callbackCalls += 1;
          return paymentReply(transactionHashFor(1));
        },
      },
      {
        argv: PRODUCTION_ARGS,
        env: {
          ...productionGateEnv(),
          INSIGHT_S6_API_KEY: 'test-only-key',
          INSIGHT_S6_BASE_RPC_URL: 'https://base-rpc.test.invalid',
          TURSO_OPS_DATABASE_URL: 'libsql://insight-staging-imokokok.aws-ap-southeast-1.turso.io',
          TURSO_S6_ATTEMPT_LEDGER_AUTH_TOKEN: 'test-only-placeholder',
        },
      }
    ),
    /database_url_invalid/
  );
  assert.equal(callbackCalls, 0);
});

test('an empty replacement ledger cannot reset a ready local plan or start callbacks', async () => {
  const context = await createLocalS6Context();
  const directory = await mkdtemp(join(tmpdir(), 'insight-s6-empty-ledger-'));
  const databaseUrl = pathToFileURL(join(directory, 'empty.db')).href;
  const migrationSql = await readFile(MIGRATION_SQL_URL, 'utf8');
  await runS6AttemptLedgerMigration(['--target', 'staging', '--enable-staging-migration'], {
    env: stagingMigrationEnv(),
    createClient: () => createClient({ url: databaseUrl }),
    migrationSql,
    log: () => undefined,
  });
  const emptyClient = createClient({ url: databaseUrl });
  let callbackCalls = 0;
  try {
    await assert.rejects(
      runS6BaseChecksForTesting({
        env: { INSIGHT_S6_API_KEY: 'test-only-key' },
        journalPath: context.journalPath,
        attemptLedger: createS6AttemptLedgerRepository(emptyClient),
        lookupBaseReceipt: async () => {
          throw new Error('empty ledger must stop before Base receipt lookup');
        },
        now: NOW,
        requestQuote: async () => {
          callbackCalls += 1;
          return quoteReply();
        },
        submitSinglePaymentAttempt: async () => {
          callbackCalls += 1;
          return paymentReply(transactionHashFor(1));
        },
      }),
      (error: unknown) =>
        error instanceof S6RunnerError && error.code === 'external_attempt_ledger_uninitialized'
    );
    assert.equal(callbackCalls, 0);
  } finally {
    emptyClient.close();
    await rm(directory, { recursive: true, force: true });
    await context.close();
  }
});

test('Staging migration requires explicit target, explicit enablement, and exact approved host', () => {
  assert.throws(() => readS6AttemptLedgerMigrationConfig([], {}), /--target staging/);
  assert.throws(
    () =>
      readS6AttemptLedgerMigrationConfig(
        ['--target', 'production', '--enable-staging-migration'],
        {}
      ),
    /--target staging/
  );
  assert.throws(
    () => readS6AttemptLedgerMigrationConfig(['--target', 'staging'], {}),
    /--enable-staging-migration/
  );
  assert.throws(
    () =>
      readS6AttemptLedgerMigrationConfig(['--target', 'staging', '--enable-staging-migration'], {
        INSIGHT_S6_STAGING_TURSO_DATABASE_URL: 'https://attacker.example',
        INSIGHT_S6_STAGING_TURSO_AUTH_TOKEN: 'test-only-token',
      }),
    /approved Staging database/
  );
});

test('local migration is atomic and refuses to replace an installed schema', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'insight-s6-migration-'));
  const databaseUrl = pathToFileURL(join(directory, 'ledger.db')).href;
  const migrationSql = await readFile(MIGRATION_SQL_URL, 'utf8');
  try {
    await assert.rejects(
      runS6AttemptLedgerMigration(['--target', 'staging', '--enable-staging-migration'], {
        env: stagingMigrationEnv(),
        createClient: () => createClient({ url: databaseUrl }),
        migrationSql: 'CREATE TABLE s6_attempt_partial (id INTEGER); INVALID SQL;',
        log: () => undefined,
      })
    );
    const afterRollback = createClient({ url: databaseUrl });
    try {
      const rolledBack = await afterRollback.execute(
        "SELECT name FROM sqlite_schema WHERE name = 's6_attempt_partial'"
      );
      assert.equal(rolledBack.rows.length, 0);
    } finally {
      afterRollback.close();
    }

    const runMigration = () =>
      runS6AttemptLedgerMigration(['--target', 'staging', '--enable-staging-migration'], {
        env: stagingMigrationEnv(),
        createClient: () => createClient({ url: databaseUrl }),
        migrationSql,
        log: () => undefined,
      });
    await runMigration();
    await assert.rejects(runMigration());
    const verify = createClient({ url: databaseUrl });
    try {
      const tables = await verify.execute(
        "SELECT count(*) AS count FROM sqlite_schema WHERE type = 'table' AND name GLOB 's6_attempt_*'"
      );
      assert.equal(Number(tables.rows[0]?.count), 4);
    } finally {
      verify.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
