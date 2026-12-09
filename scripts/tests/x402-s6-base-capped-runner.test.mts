import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  initializeS6BaseChecks,
  readS6ApiKey,
  runS6BaseChecks,
  S6_ITEM_CAP_ATOMIC_USDC,
  S6_PARTICIPANTS,
  S6_PAY_TO,
  S6_PAYMENT_NETWORK,
  S6_REQUEST_CHAIN_ID,
  S6_TOTAL_CAP_ATOMIC_USDC,
  S6_USDC_ASSET,
  S6RunnerError,
  type S6PaymentReply,
  type S6QuoteReply,
} from '../x402/s6-base-capped-runner.mts';

const TEST_KEY = 'mock-key-must-not-be-persisted';
const NOW = () => new Date('2026-12-09T00:00:00.000Z');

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
  try {
    await initializeS6BaseChecks({ journalPath, now: NOW });
    await run(journalPath, directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function runnerOptions(
  journalPath: string,
  overrides: Partial<Parameters<typeof runS6BaseChecks>[0]> = {}
): Parameters<typeof runS6BaseChecks>[0] {
  return {
    env: { INSIGHT_S6_API_KEY: TEST_KEY },
    journalPath,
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

    const summary = await runS6BaseChecks(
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

    const repeatedInitialization = await initializeS6BaseChecks({ journalPath, now: NOW });
    assert.equal(repeatedInitialization.initialized, false);
    const journal = await readFile(journalPath, 'utf8');
    assert.ok(!journal.includes(TEST_KEY));
    assert.ok(!journal.includes('X402_E2E_PRIVATE_KEY'));

    let replayCalls = 0;
    const replaySummary = await runS6BaseChecks(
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

test('payment mode never initializes a missing journal; explicit initialization is offline and idempotent', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'insight-s6-uninitialized-'));
  const journalPath = join(directory, 'journal.json');
  try {
    let externalCalls = 0;
    await expectRunnerError(
      runS6BaseChecks(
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

    const initialized = await initializeS6BaseChecks({ journalPath, now: NOW });
    assert.equal(initialized.initialized, true);
    assert.ok(initialized.generationId.length > 0);
    const repeated = await initializeS6BaseChecks({ journalPath, now: NOW });
    assert.deepEqual(repeated, { initialized: false, generationId: initialized.generationId });
    assert.equal(externalCalls, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a missing journal with a ready marker blocks payment and cannot be reinitialized', async () => {
  await withJournal(async (journalPath) => {
    let initialPaymentCalls = 0;
    await runS6BaseChecks(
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
      runS6BaseChecks(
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
      initializeS6BaseChecks({ journalPath, now: NOW }),
      'journal_state_incomplete'
    );
    assert.equal(externalCalls, 0);
  });
});

test('a valid but shortened journal fails its persisted integrity digest after restart', async () => {
  await withJournal(async (journalPath) => {
    let quoteCalls = 0;
    let paymentCalls = 0;
    await runS6BaseChecks(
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
      runS6BaseChecks(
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
    await expectRunnerError(
      initializeS6BaseChecks({ journalPath, now: NOW }),
      'journal_integrity_failure'
    );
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
      runS6BaseChecks(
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

    const recovered = await initializeS6BaseChecks({ journalPath, now: NOW });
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
      runS6BaseChecks(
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

test('rejects a quote on the wrong network or recipient before reserving or paying', async () => {
  await withJournal(async (journalPath) => {
    let paymentCalls = 0;
    await expectRunnerError(
      runS6BaseChecks(
        runnerOptions(journalPath, {
          requestQuote: async () => quoteReply({ network: 'eip155:1' }),
          submitSinglePaymentAttempt: async () => {
            paymentCalls += 1;
            return paymentReply();
          },
        })
      ),
      'quote_policy_mismatch'
    );
    assert.equal(paymentCalls, 0);

    const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
      entries: Array<{ amountAtomicUsdc: string; participant: string; status: string }>;
    };
    assert.deepEqual(journal.entries, [
      {
        participant: S6_PARTICIPANTS[0],
        amountAtomicUsdc: '0',
        status: 'preflight_failed',
        startedAt: '2026-12-09T00:00:00.000Z',
        finishedAt: '2026-12-09T00:00:00.000Z',
        failureCode: 'quote_preflight_failed',
      },
    ]);

    let replayQuotes = 0;
    await expectRunnerError(
      runS6BaseChecks(
        runnerOptions(journalPath, {
          requestQuote: async () => {
            replayQuotes += 1;
            return quoteReply({ payTo: '0x0000000000000000000000000000000000000001' });
          },
        })
      ),
      'journal_has_unresolved_attempt'
    );
    assert.equal(replayQuotes, 0);
  });
});

test('a payment HTTP 500 consumes the reserved item budget and cannot be retried after restart', async () => {
  await withJournal(async (journalPath) => {
    let quoteCalls = 0;
    let paymentCalls = 0;

    await expectRunnerError(
      runS6BaseChecks(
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
      runS6BaseChecks(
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
      runS6BaseChecks(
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
      runS6BaseChecks(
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
      runS6BaseChecks(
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
      runS6BaseChecks(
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
      runS6BaseChecks(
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
      runS6BaseChecks(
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
      runS6BaseChecks(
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
      runS6BaseChecks(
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
      runS6BaseChecks(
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
    marker.journalSha256 = createHash('sha256').update(journalText).digest('hex');
    await writeFile(journalPath, journalText, { mode: 0o600 });
    await writeFile(journalPath + '.init.json', JSON.stringify(marker) + '\n', {
      mode: 0o600,
    });

    let externalCalls = 0;
    await expectRunnerError(
      runS6BaseChecks(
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
