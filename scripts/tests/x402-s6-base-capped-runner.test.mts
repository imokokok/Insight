import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  initializeS6BaseChecks,
  readS6ApiKey,
  runS6BaseChecksForTesting,
  S6_ITEM_CAP_ATOMIC_USDC,
  S6_PARTICIPANTS,
  S6_PAY_TO,
  S6_PLAN_ID,
  S6_PAYMENT_NETWORK,
  S6_REQUEST_CHAIN_ID,
  S6_TOTAL_CAP_ATOMIC_USDC,
  S6_USDC_ASSET,
  S6RunnerError,
  type S6AttemptLedgerSnapshot,
  type S6ExternalAttemptLedger,
  type S6LedgerAttempt,
  type S6PaymentReply,
  type S6QuoteReply,
} from '../x402/s6-base-capped-runner.internal.mts';

const TEST_KEY = 'mock-key-must-not-be-persisted';
const NOW = () => new Date('2026-12-09T00:00:00.000Z');
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const testLedgers = new Map<string, S6ExternalAttemptLedger>();

function quoteReply(overrides: Record<string, unknown> = {}): S6QuoteReply {
  return {
    httpStatus: 402,
    quote: {
      network: S6_PAYMENT_NETWORK,
      scheme: 'exact',
      asset: S6_USDC_ASSET,
      amountAtomic: S6_ITEM_CAP_ATOMIC_USDC,
      payTo: S6_PAY_TO,
      ...overrides,
    },
  };
}

function paymentReply(overrides: Partial<S6PaymentReply> = {}): S6PaymentReply {
  return {
    httpStatus: 200,
    settlementStatus: 'confirmed',
    paymentNetwork: S6_PAYMENT_NETWORK,
    amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
    transaction: '0x' + 'a'.repeat(64),
    participants_after: [...S6_PARTICIPANTS],
    ...overrides,
  };
}

async function withJournal(
  run: (journalPath: string, directory: string) => Promise<void>
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'insight-s6-runner-'));
  const journalPath = join(directory, 'journal.json');
  const attemptLedger = createMockAttemptLedger();
  testLedgers.set(journalPath, attemptLedger);
  try {
    await initializeTestJournal(journalPath);
    await run(journalPath, directory);
  } finally {
    testLedgers.delete(journalPath);
    await rm(directory, { recursive: true, force: true });
  }
}

function ledgerFor(journalPath: string): S6ExternalAttemptLedger {
  const ledger = testLedgers.get(journalPath);
  assert.ok(ledger, 'test ledger must exist for this journal');
  return ledger;
}

async function initializeTestJournal(journalPath: string) {
  return initializeS6BaseChecks({ journalPath, attemptLedger: ledgerFor(journalPath), now: NOW });
}

function createMockAttemptLedger(): S6ExternalAttemptLedger {
  let snapshot: {
    planId: typeof S6_PLAN_ID;
    generationId: string;
    policyFingerprint: string;
    attempts: S6LedgerAttempt[];
  } | null = null;
  const copy = (value: typeof snapshot): S6AttemptLedgerSnapshot | null =>
    value
      ? {
          ...value,
          attempts: value.attempts.map((attempt) => ({ ...attempt })),
        }
      : null;

  return {
    contract: 's6-append-only-attempt-ledger-v1',
    providerId: 'mock-external-ledger-test-only',
    async initializePlan(input) {
      if (input.planId !== S6_PLAN_ID) throw new Error('unexpected plan');
      if (snapshot && snapshot.policyFingerprint !== input.policyFingerprint) {
        throw new Error('plan policy cannot be changed');
      }
      snapshot ??= {
        planId: S6_PLAN_ID,
        generationId: randomUUID(),
        policyFingerprint: input.policyFingerprint,
        attempts: [],
      };
      return copy(snapshot)!;
    },
    async readPlan(planId) {
      if (planId !== S6_PLAN_ID) throw new Error('unexpected plan');
      return copy(snapshot);
    },
    async reserveAttempt(input) {
      if (!snapshot || input.planId !== S6_PLAN_ID) throw new Error('plan is not initialized');
      const expectedParticipant = S6_PARTICIPANTS[snapshot.attempts.length];
      const reserved = snapshot.attempts.reduce(
        (total, attempt) => total + BigInt(attempt.amountAtomicUsdc),
        0n
      );
      if (
        input.participant !== expectedParticipant ||
        input.amountAtomicUsdc !== S6_ITEM_CAP_ATOMIC_USDC ||
        reserved + BigInt(input.amountAtomicUsdc) > BigInt(input.totalCapAtomicUsdc)
      ) {
        throw new Error('atomic reservation rejected');
      }
      snapshot.attempts.push({
        participant: input.participant,
        amountAtomicUsdc: input.amountAtomicUsdc,
        status: 'reserved',
      });
      return copy(snapshot)!;
    },
    async recordAttemptOutcome(input) {
      if (!snapshot || input.planId !== S6_PLAN_ID) throw new Error('plan is not initialized');
      const index = snapshot.attempts.findIndex(
        (attempt) => attempt.participant === input.participant
      );
      const attempt = snapshot.attempts[index];
      if (!attempt || attempt.status !== 'reserved') throw new Error('attempt is not reserved');
      snapshot.attempts[index] = {
        ...attempt,
        status: input.status,
        ...(input.transaction ? { transaction: input.transaction } : {}),
      };
      return copy(snapshot)!;
    },
  };
}

function baseReceipt(transactionHash: string, overrides: Record<string, unknown> = {}) {
  const recipientTopic = '0x' + S6_PAY_TO.slice(2).toLowerCase().padStart(64, '0');
  return {
    chainId: 8453,
    transactionHash,
    status: '0x1',
    logs: [
      {
        address: S6_USDC_ASSET,
        topics: [TRANSFER_TOPIC, '0x' + '1'.padStart(64, '0'), recipientTopic],
        data: '0x' + BigInt(S6_ITEM_CAP_ATOMIC_USDC).toString(16).padStart(64, '0'),
      },
    ],
    ...overrides,
  };
}

function runnerOptions(
  journalPath: string,
  overrides: Partial<Parameters<typeof runS6BaseChecksForTesting>[0]> = {}
): Parameters<typeof runS6BaseChecksForTesting>[0] {
  return {
    env: { INSIGHT_S6_API_KEY: TEST_KEY },
    journalPath,
    attemptLedger: ledgerFor(journalPath),
    lookupBaseReceipt: async (transactionHash) => baseReceipt(transactionHash),
    requestQuote: async () => quoteReply(),
    submitSinglePaymentAttempt: async () => paymentReply(),
    now: NOW,
    ...overrides,
  };
}

async function expectRunnerError(operation: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(operation, (error: unknown) => {
    assert.ok(error instanceof S6RunnerError);
    assert.equal(error.code, code);
    assert.ok(!error.message.includes(TEST_KEY));
    return true;
  });
}

test('runs the six fixed participant cases sequentially and never exceeds the fixed budget', async () => {
  await withJournal(async (journalPath) => {
    const quoteRequests: Array<{
      participant: string;
      requestChainId: number;
      paymentNetwork: string;
    }> = [];
    const paymentRequests: Array<{
      participant: string;
      paymentNetwork: string;
      amountAtomicUsdc: string;
      quote: { payTo: string };
      expectedParticipants: readonly string[];
    }> = [];
    let paidAtomic = 0n;

    const summary = await runS6BaseChecksForTesting(
      runnerOptions(journalPath, {
        requestQuote: async (request, apiKey) => {
          assert.equal(apiKey, TEST_KEY);
          quoteRequests.push(request);
          return quoteReply();
        },
        submitSinglePaymentAttempt: async (request, apiKey) => {
          assert.equal(apiKey, TEST_KEY);
          paymentRequests.push(request);
          paidAtomic += BigInt(request.amountAtomicUsdc);
          return paymentReply();
        },
      })
    );

    assert.deepEqual(
      quoteRequests.map((request) => request.participant),
      S6_PARTICIPANTS
    );
    assert.deepEqual(
      paymentRequests.map((request) => request.participant),
      S6_PARTICIPANTS
    );
    assert.equal(quoteRequests.length, 6);
    assert.equal(paymentRequests.length, 6);
    assert.ok(quoteRequests.every((request) => request.requestChainId === S6_REQUEST_CHAIN_ID));
    assert.ok(quoteRequests.every((request) => request.paymentNetwork === S6_PAYMENT_NETWORK));
    assert.equal(paidAtomic.toString(), S6_TOTAL_CAP_ATOMIC_USDC);
    assert.ok(paidAtomic <= BigInt(S6_TOTAL_CAP_ATOMIC_USDC));
    assert.ok(paymentRequests.every((request) => request.amountAtomicUsdc === '20000'));
    assert.ok(paymentRequests.every((request) => request.paymentNetwork === 'eip155:8453'));
    assert.ok(paymentRequests.every((request) => !('requestChainId' in request)));
    assert.ok(paymentRequests.every((request) => request.quote.payTo === S6_PAY_TO));
    assert.ok(paymentRequests.every((request) => request.expectedParticipants.length === 6));
    assert.ok(paymentRequests.every((request) => !('recipients' in request)));
    assert.deepEqual(summary, {
      completed: true,
      confirmedCount: 6,
      paidAttemptCount: 6,
      reservedAtomicUsdc: '120000',
    });

    const repeatedInitialization = await initializeTestJournal(journalPath);
    assert.equal(repeatedInitialization.initialized, false);
    const journal = await readFile(journalPath, 'utf8');
    assert.ok(!journal.includes(TEST_KEY));
    assert.ok(!journal.includes('X402_E2E_PRIVATE_KEY'));

    let replayCalls = 0;
    const replaySummary = await runS6BaseChecksForTesting(
      runnerOptions(journalPath, {
        requestQuote: async () => {
          replayCalls += 1;
          return quoteReply();
        },
        submitSinglePaymentAttempt: async () => {
          replayCalls += 1;
          return paymentReply();
        },
      })
    );
    assert.equal(replayCalls, 0);
    assert.deepEqual(replaySummary, summary);
  });
});

test('payment mode never initializes a missing journal; explicit initialization is separate and idempotent', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'insight-s6-uninitialized-'));
  const journalPath = join(directory, 'journal.json');
  testLedgers.set(journalPath, createMockAttemptLedger());
  try {
    let externalCalls = 0;
    await expectRunnerError(
      runS6BaseChecksForTesting(
        runnerOptions(journalPath, {
          requestQuote: async () => {
            externalCalls += 1;
            return quoteReply();
          },
          submitSinglePaymentAttempt: async () => {
            externalCalls += 1;
            return paymentReply();
          },
        })
      ),
      'journal_not_initialized'
    );
    assert.equal(externalCalls, 0);

    const initialized = await initializeTestJournal(journalPath);
    assert.equal(initialized.initialized, true);
    assert.ok(initialized.generationId.length > 0);
    const repeated = await initializeTestJournal(journalPath);
    assert.deepEqual(repeated, { initialized: false, generationId: initialized.generationId });
    assert.equal(externalCalls, 0);
  } finally {
    testLedgers.delete(journalPath);
    await rm(directory, { recursive: true, force: true });
  }
});

test('a missing journal with a ready marker blocks payment and cannot be reinitialized', async () => {
  await withJournal(async (journalPath) => {
    let initialPaymentCalls = 0;
    await runS6BaseChecksForTesting(
      runnerOptions(journalPath, {
        submitSinglePaymentAttempt: async () => {
          initialPaymentCalls += 1;
          return paymentReply();
        },
      })
    );
    assert.equal(initialPaymentCalls, S6_PARTICIPANTS.length);
    await unlink(journalPath);
    let externalCalls = 0;

    await expectRunnerError(
      runS6BaseChecksForTesting(
        runnerOptions(journalPath, {
          requestQuote: async () => {
            externalCalls += 1;
            return quoteReply();
          },
          submitSinglePaymentAttempt: async () => {
            externalCalls += 1;
            return paymentReply();
          },
        })
      ),
      'journal_state_incomplete'
    );
    await expectRunnerError(
      initializeTestJournal(journalPath),
      'external_ledger_local_state_missing'
    );
    assert.equal(externalCalls, 0);
  });
});

test('a valid but shortened journal fails its persisted integrity digest after restart', async () => {
  await withJournal(async (journalPath) => {
    let quoteCalls = 0;
    let paymentCalls = 0;
    await runS6BaseChecksForTesting(
      runnerOptions(journalPath, {
        requestQuote: async () => {
          quoteCalls += 1;
          return quoteReply();
        },
        submitSinglePaymentAttempt: async () => {
          paymentCalls += 1;
          return paymentReply();
        },
      })
    );
    assert.equal(quoteCalls, S6_PARTICIPANTS.length);
    assert.equal(paymentCalls, S6_PARTICIPANTS.length);

    const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
      entries: unknown[];
    };
    assert.equal(journal.entries.length, S6_PARTICIPANTS.length);
    journal.entries = [];
    await writeFile(journalPath, JSON.stringify(journal) + '\n', { mode: 0o600 });

    quoteCalls = 0;
    paymentCalls = 0;
    await expectRunnerError(
      runS6BaseChecksForTesting(
        runnerOptions(journalPath, {
          requestQuote: async () => {
            quoteCalls += 1;
            return quoteReply();
          },
          submitSinglePaymentAttempt: async () => {
            paymentCalls += 1;
            return paymentReply();
          },
        })
      ),
      'journal_integrity_failure'
    );
    await expectRunnerError(initializeTestJournal(journalPath), 'journal_integrity_failure');
    assert.equal(quoteCalls, 0);
    assert.equal(paymentCalls, 0);
  });
});

test('losing both local state files still blocks payment mode', async () => {
  await withJournal(async (journalPath) => {
    await unlink(journalPath);
    await unlink(journalPath + '.init.json');
    let externalCalls = 0;
    await expectRunnerError(
      runS6BaseChecksForTesting(
        runnerOptions(journalPath, {
          requestQuote: async () => {
            externalCalls += 1;
            return quoteReply();
          },
          submitSinglePaymentAttempt: async () => {
            externalCalls += 1;
            return paymentReply();
          },
        })
      ),
      'journal_not_initialized'
    );
    assert.equal(externalCalls, 0);
  });
});

test('deleting both local files after a completed run cannot reset the external plan', async () => {
  await withJournal(async (journalPath) => {
    await runS6BaseChecksForTesting(runnerOptions(journalPath));
    await unlink(journalPath);
    await unlink(journalPath + '.init.json');

    await expectRunnerError(initializeTestJournal(journalPath), 'external_ledger_history_present');

    let externalCalls = 0;
    await expectRunnerError(
      runS6BaseChecksForTesting(
        runnerOptions(journalPath, {
          requestQuote: async () => {
            externalCalls += 1;
            return quoteReply();
          },
          submitSinglePaymentAttempt: async () => {
            externalCalls += 1;
            return paymentReply();
          },
        })
      ),
      'journal_not_initialized'
    );
    assert.equal(externalCalls, 0);
  });
});

test('external attempt ledger and Base receipt verifier are mandatory before callbacks', async () => {
  await withJournal(async (journalPath) => {
    let externalCalls = 0;
    await expectRunnerError(
      runS6BaseChecksForTesting(
        runnerOptions(journalPath, {
          attemptLedger: undefined as never,
          requestQuote: async () => {
            externalCalls += 1;
            return quoteReply();
          },
          submitSinglePaymentAttempt: async () => {
            externalCalls += 1;
            return paymentReply();
          },
        })
      ),
      'external_attempt_ledger_required'
    );
    await expectRunnerError(
      runS6BaseChecksForTesting(
        runnerOptions(journalPath, {
          lookupBaseReceipt: undefined as never,
          requestQuote: async () => {
            externalCalls += 1;
            return quoteReply();
          },
          submitSinglePaymentAttempt: async () => {
            externalCalls += 1;
            return paymentReply();
          },
        })
      ),
      'base_receipt_verifier_required'
    );
    assert.equal(externalCalls, 0);
  });
});

test('an external reservation from another process blocks an unrecorded local run', async () => {
  await withJournal(async (journalPath) => {
    await ledgerFor(journalPath).reserveAttempt({
      planId: S6_PLAN_ID,
      participant: S6_PARTICIPANTS[0],
      amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
      totalCapAtomicUsdc: S6_TOTAL_CAP_ATOMIC_USDC,
    });
    let externalCalls = 0;
    await expectRunnerError(
      runS6BaseChecksForTesting(
        runnerOptions(journalPath, {
          requestQuote: async () => {
            externalCalls += 1;
            return quoteReply();
          },
          submitSinglePaymentAttempt: async () => {
            externalCalls += 1;
            return paymentReply();
          },
        })
      ),
      'external_ledger_journal_mismatch'
    );
    assert.equal(externalCalls, 0);
  });
});

test('payment confirmation requires matching Base success receipt and exact USDC Transfer log', async () => {
  const invalidReceiptVariants: Array<(receipt: ReturnType<typeof baseReceipt>) => unknown> = [
    (receipt) => ({ ...receipt, chainId: 1 }),
    (receipt) => ({ ...receipt, transactionHash: '0x' + 'b'.repeat(64) }),
    (receipt) => ({
      ...receipt,
      logs: [{ ...receipt.logs[0], address: '0x0000000000000000000000000000000000000001' }],
    }),
    (receipt) => ({
      ...receipt,
      logs: [
        {
          ...receipt.logs[0],
          topics: [
            TRANSFER_TOPIC,
            receipt.logs[0]?.topics[1],
            '0x' + '0'.repeat(24) + '1'.repeat(40),
          ],
        },
      ],
    }),
    (receipt) => ({
      ...receipt,
      logs: [{ ...receipt.logs[0], data: '0x' + '1'.padStart(64, '0') }],
    }),
  ];

  for (const invalidate of invalidReceiptVariants) {
    await withJournal(async (journalPath) => {
      let quoteCalls = 0;
      let paymentCalls = 0;
      let receiptCalls = 0;
      await expectRunnerError(
        runS6BaseChecksForTesting(
          runnerOptions(journalPath, {
            requestQuote: async () => {
              quoteCalls += 1;
              return quoteReply();
            },
            submitSinglePaymentAttempt: async () => {
              paymentCalls += 1;
              return paymentReply();
            },
            lookupBaseReceipt: async (transactionHash) => {
              receiptCalls += 1;
              return invalidate(baseReceipt(transactionHash)) as never;
            },
          })
        ),
        'base_receipt_mismatch'
      );
      assert.equal(quoteCalls, 1);
      assert.equal(paymentCalls, 1);
      assert.equal(receiptCalls, 1);
    });
  }
});

test('an interrupted empty initialization can be recovered without creating a payment attempt', async () => {
  await withJournal(async (journalPath) => {
    const markerPath = journalPath + '.init.json';
    const marker = JSON.parse(await readFile(markerPath, 'utf8')) as {
      status: string;
      generationId: string;
    };
    marker.status = 'initializing';
    await writeFile(markerPath, JSON.stringify(marker) + '\n', { mode: 0o600 });
    await unlink(journalPath);

    const recovered = await initializeTestJournal(journalPath);
    assert.equal(recovered.initialized, true);
    assert.equal(recovered.generationId, marker.generationId);
    const readyMarker = JSON.parse(await readFile(markerPath, 'utf8')) as { status: string };
    assert.equal(readyMarker.status, 'ready');
    const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
      entries: unknown[];
    };
    assert.deepEqual(journal.entries, []);
  });
});

test('requires the runtime API key before quote or payment callbacks', async () => {
  await withJournal(async (journalPath) => {
    let externalCalls = 0;
    assert.throws(
      () => readS6ApiKey({}),
      (error: unknown) => {
        assert.ok(error instanceof S6RunnerError);
        assert.equal(error.code, 'missing_runtime_api_key');
        return true;
      }
    );
    await expectRunnerError(
      runS6BaseChecksForTesting(
        runnerOptions(journalPath, {
          env: {},
          requestQuote: async () => {
            externalCalls += 1;
            return quoteReply();
          },
          submitSinglePaymentAttempt: async () => {
            externalCalls += 1;
            return paymentReply();
          },
        })
      ),
      'missing_runtime_api_key'
    );
    assert.equal(externalCalls, 0);
  });
});

test('rejects a quote on the wrong network or recipient after consuming the fixed reservation', async () => {
  const invalidQuotes = [
    { network: 'eip155:1' },
    { payTo: '0x0000000000000000000000000000000000000001' },
  ];
  for (const invalidQuote of invalidQuotes) {
    await withJournal(async (journalPath) => {
      let quoteCalls = 0;
      let paymentCalls = 0;
      await expectRunnerError(
        runS6BaseChecksForTesting(
          runnerOptions(journalPath, {
            requestQuote: async () => {
              quoteCalls += 1;
              return quoteReply(invalidQuote);
            },
            submitSinglePaymentAttempt: async () => {
              paymentCalls += 1;
              return paymentReply();
            },
          })
        ),
        'quote_policy_mismatch'
      );
      assert.equal(quoteCalls, 1);
      assert.equal(paymentCalls, 0);

      const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
        entries: Array<{ amountAtomicUsdc: string; status: string; failureCode: string }>;
      };
      assert.equal(journal.entries[0]?.amountAtomicUsdc, S6_ITEM_CAP_ATOMIC_USDC);
      assert.equal(journal.entries[0]?.status, 'preflight_failed');
      assert.equal(journal.entries[0]?.failureCode, 'quote_policy_mismatch');

      let replayQuotes = 0;
      await expectRunnerError(
        runS6BaseChecksForTesting(
          runnerOptions(journalPath, {
            requestQuote: async () => {
              replayQuotes += 1;
              return quoteReply();
            },
          })
        ),
        'journal_has_unresolved_attempt'
      );
      assert.equal(replayQuotes, 0);
    });
  }
});

test('a payment HTTP 500 consumes the reserved item budget and cannot be retried after restart', async () => {
  await withJournal(async (journalPath) => {
    let quoteCalls = 0;
    let paymentCalls = 0;

    await expectRunnerError(
      runS6BaseChecksForTesting(
        runnerOptions(journalPath, {
          requestQuote: async () => {
            quoteCalls += 1;
            return quoteReply();
          },
          submitSinglePaymentAttempt: async (request) => {
            paymentCalls += 1;
            if (request.participant === S6_PARTICIPANTS[0]) return paymentReply();
            return paymentReply({
              httpStatus: 500,
              settlementStatus: 'unknown',
              transaction: '',
              participants_after: null,
            });
          },
        })
      ),
      'http_500'
    );

    assert.equal(quoteCalls, 2);
    assert.equal(paymentCalls, 2);
    const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
      entries: Array<{
        amountAtomicUsdc: string;
        status: string;
        failureCode?: string;
      }>;
    };
    assert.equal(journal.entries[0]?.amountAtomicUsdc, S6_ITEM_CAP_ATOMIC_USDC);
    assert.equal(journal.entries[0]?.status, 'confirmed');
    assert.equal(journal.entries[1]?.amountAtomicUsdc, S6_ITEM_CAP_ATOMIC_USDC);
    assert.equal(journal.entries[1]?.status, 'unknown');
    assert.equal(journal.entries[1]?.failureCode, 'http_500');
    assert.equal(
      journal.entries
        .reduce((total, entry) => total + BigInt(entry.amountAtomicUsdc), 0n)
        .toString(),
      '40000'
    );

    await expectRunnerError(
      runS6BaseChecksForTesting(
        runnerOptions(journalPath, {
          requestQuote: async () => {
            quoteCalls += 1;
            return quoteReply();
          },
          submitSinglePaymentAttempt: async () => {
            paymentCalls += 1;
            return paymentReply();
          },
        })
      ),
      'journal_has_unresolved_attempt'
    );
    assert.equal(quoteCalls, 2);
    assert.equal(paymentCalls, 2);
  });
});

test('a payment timeout aborts once, reserves the full amount, and blocks replay', async () => {
  await withJournal(async (journalPath) => {
    let paymentCalls = 0;
    let observedAbort = false;

    await expectRunnerError(
      runS6BaseChecksForTesting(
        runnerOptions(journalPath, {
          timeoutMs: 10,
          submitSinglePaymentAttempt: async (_request, _apiKey, signal) => {
            paymentCalls += 1;
            return new Promise((_resolve, reject) => {
              signal.addEventListener(
                'abort',
                () => {
                  observedAbort = true;
                  reject(new Error('simulated timeout'));
                },
                { once: true }
              );
            });
          },
        })
      ),
      'payment_result_unknown'
    );

    assert.equal(paymentCalls, 1);
    assert.equal(observedAbort, true);
    const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
      entries: Array<{ amountAtomicUsdc: string; status: string }>;
    };
    assert.equal(journal.entries[0]?.amountAtomicUsdc, S6_ITEM_CAP_ATOMIC_USDC);
    assert.equal(journal.entries[0]?.status, 'unknown');

    await expectRunnerError(
      runS6BaseChecksForTesting(
        runnerOptions(journalPath, {
          timeoutMs: 10,
          submitSinglePaymentAttempt: async () => {
            paymentCalls += 1;
            return paymentReply();
          },
        })
      ),
      'journal_has_unresolved_attempt'
    );
    assert.equal(paymentCalls, 1);
  });
});

test('unknown settlement and participants_after mismatch both stop before the next participant', async () => {
  await withJournal(async (journalPath) => {
    let paymentCalls = 0;
    await expectRunnerError(
      runS6BaseChecksForTesting(
        runnerOptions(journalPath, {
          submitSinglePaymentAttempt: async () => {
            paymentCalls += 1;
            return paymentReply({ settlementStatus: 'unknown' });
          },
        })
      ),
      'settlement_unknown'
    );
    assert.equal(paymentCalls, 1);
  });

  await withJournal(async (journalPath) => {
    let paymentCalls = 0;
    await expectRunnerError(
      runS6BaseChecksForTesting(
        runnerOptions(journalPath, {
          submitSinglePaymentAttempt: async (request) => {
            paymentCalls += 1;
            if (request.participant === S6_PARTICIPANTS[0]) return paymentReply();
            return paymentReply({
              participants_after: ['api3', 'band', 'chainlink', 'dia', 'reflector', 'unexpected'],
            });
          },
        })
      ),
      'participants_after_mismatch'
    );
    assert.equal(paymentCalls, 2);
    const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
      entries: Array<{ amountAtomicUsdc: string; status: string; failureCode?: string }>;
    };
    assert.equal(journal.entries[0]?.amountAtomicUsdc, S6_ITEM_CAP_ATOMIC_USDC);
    assert.equal(journal.entries[0]?.status, 'confirmed');
    assert.equal(journal.entries[1]?.amountAtomicUsdc, S6_ITEM_CAP_ATOMIC_USDC);
    assert.equal(journal.entries[1]?.status, 'failed');
    assert.equal(journal.entries[1]?.failureCode, 'participants_after_mismatch');
  });
});

test('a quote timeout stops before payment and is not repeated after restart', async () => {
  await withJournal(async (journalPath) => {
    let quoteCalls = 0;
    let paymentCalls = 0;
    await expectRunnerError(
      runS6BaseChecksForTesting(
        runnerOptions(journalPath, {
          timeoutMs: 10,
          requestQuote: async (_request, _apiKey, signal) => {
            quoteCalls += 1;
            return new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(new Error('simulated timeout')), {
                once: true,
              });
            });
          },
          submitSinglePaymentAttempt: async () => {
            paymentCalls += 1;
            return paymentReply();
          },
        })
      ),
      'quote_request_failed'
    );
    assert.equal(quoteCalls, 1);
    assert.equal(paymentCalls, 0);

    await expectRunnerError(
      runS6BaseChecksForTesting(
        runnerOptions(journalPath, {
          requestQuote: async () => {
            quoteCalls += 1;
            return quoteReply();
          },
          submitSinglePaymentAttempt: async () => {
            paymentCalls += 1;
            return paymentReply();
          },
        })
      ),
      'journal_has_unresolved_attempt'
    );
    assert.equal(quoteCalls, 1);
    assert.equal(paymentCalls, 0);
  });
});

test('a quote HTTP 500 stops before payment and is not repeated after restart', async () => {
  await withJournal(async (journalPath) => {
    let quoteCalls = 0;
    let paymentCalls = 0;
    await expectRunnerError(
      runS6BaseChecksForTesting(
        runnerOptions(journalPath, {
          requestQuote: async () => {
            quoteCalls += 1;
            return { httpStatus: 500 };
          },
          submitSinglePaymentAttempt: async () => {
            paymentCalls += 1;
            return paymentReply();
          },
        })
      ),
      'quote_http_status'
    );
    assert.equal(quoteCalls, 1);
    assert.equal(paymentCalls, 0);

    await expectRunnerError(
      runS6BaseChecksForTesting(
        runnerOptions(journalPath, {
          requestQuote: async () => {
            quoteCalls += 1;
            return quoteReply();
          },
          submitSinglePaymentAttempt: async () => {
            paymentCalls += 1;
            return paymentReply();
          },
        })
      ),
      'journal_has_unresolved_attempt'
    );
    assert.equal(quoteCalls, 1);
    assert.equal(paymentCalls, 0);
  });
});

test('a pre-existing lock blocks concurrent or stale replay without invoking adapters', async () => {
  await withJournal(async (journalPath) => {
    await writeFile(journalPath + '.lock', 'other process\n', { mode: 0o600 });
    let externalCalls = 0;
    await expectRunnerError(
      runS6BaseChecksForTesting(
        runnerOptions(journalPath, {
          requestQuote: async () => {
            externalCalls += 1;
            return quoteReply();
          },
          submitSinglePaymentAttempt: async () => {
            externalCalls += 1;
            return paymentReply();
          },
        })
      ),
      'journal_locked'
    );
    assert.equal(externalCalls, 0);
  });
});

test('a persisted reservation from a process crash blocks payment replay', async () => {
  await withJournal(async (journalPath) => {
    const marker = JSON.parse(await readFile(journalPath + '.init.json', 'utf8')) as {
      generationId: string;
      journalSha256: string | null;
    };
    const journal = {
      schemaVersion: 1,
      generationId: marker.generationId,
      policy: {
        paymentNetwork: S6_PAYMENT_NETWORK,
        requestChainId: S6_REQUEST_CHAIN_ID,
        paymentAsset: S6_USDC_ASSET,
        payTo: S6_PAY_TO,
        itemCapAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
        totalCapAtomicUsdc: S6_TOTAL_CAP_ATOMIC_USDC,
        participants: [...S6_PARTICIPANTS],
      },
      entries: [
        {
          participant: S6_PARTICIPANTS[0],
          amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
          status: 'reserved',
          startedAt: '2026-12-09T00:00:00.000Z',
        },
      ],
    };
    const journalText = JSON.stringify(journal) + '\n';
    await ledgerFor(journalPath).reserveAttempt({
      planId: S6_PLAN_ID,
      participant: S6_PARTICIPANTS[0],
      amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
      totalCapAtomicUsdc: S6_TOTAL_CAP_ATOMIC_USDC,
    });
    marker.journalSha256 = createHash('sha256').update(journalText).digest('hex');
    await writeFile(journalPath, journalText, { mode: 0o600 });
    await writeFile(journalPath + '.init.json', JSON.stringify(marker) + '\n', {
      mode: 0o600,
    });

    let externalCalls = 0;
    await expectRunnerError(
      runS6BaseChecksForTesting(
        runnerOptions(journalPath, {
          requestQuote: async () => {
            externalCalls += 1;
            return quoteReply();
          },
          submitSinglePaymentAttempt: async () => {
            externalCalls += 1;
            return paymentReply();
          },
        })
      ),
      'journal_has_unresolved_attempt'
    );
    assert.equal(externalCalls, 0);
  });
});
