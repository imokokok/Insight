import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  S6_ASSET_REQUESTS,
  S6_ASSETS,
  S6_BASE_CHAIN_ID,
  S6_ITEM_CAP_ATOMIC_USDC,
  S6_PAY_TO,
  S6_PAYMENT_NETWORK,
  S6_PLAN_ID,
  S6_POLICY_FINGERPRINT,
  S6_REQUEST_CHAIN_ID,
  S6_TOTAL_CAP_ATOMIC_USDC,
  S6_TRADE_ACTION,
  S6_TRADE_AMOUNT_USD,
  S6_USDC_ASSET,
} from '../../src/lib/turso/s6/plan.ts';
import {
  initializeS6BaseChecks,
  runS6BaseChecksForTesting,
  type S6AttemptLedgerSnapshot,
  type S6BaseReceiptEvidence,
  type S6ExternalAttemptLedger,
  type S6LedgerAttempt,
  type S6PaymentReply,
  type S6PaymentRequest,
  type S6QuoteReply,
  type S6QuoteRequest,
  S6RunnerError,
} from '../x402/s6-base-capped-runner.internal.mts';

const NOW = () => new Date('2026-12-09T00:00:00.000Z');
const PAYER = '0x1111111111111111111111111111111111111111';
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const RECIPIENT_TOPIC = `0x${S6_PAY_TO.slice(2).toLowerCase().padStart(64, '0')}`;
const PAYER_TOPIC = `0x${PAYER.slice(2).toLowerCase().padStart(64, '0')}`;

interface TestContext {
  readonly journalPath: string;
  readonly ledger: S6ExternalAttemptLedger;
  close(): Promise<void>;
}

async function withContext(run: (context: TestContext) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'insight-s6-runner-v2-'));
  const journalPath = join(directory, 'journal.json');
  const ledger = createMockAttemptLedger();
  try {
    // The runner only reads an already bootstrapped plan. Seed this in-memory
    // fixture explicitly so tests do not rely on runtime initialization writes.
    await ledger.initializePlan({ planId: S6_PLAN_ID, policyFingerprint: S6_POLICY_FINGERPRINT });
    await initializeS6BaseChecks({ journalPath, attemptLedger: ledger, now: NOW });
    await run({
      journalPath,
      ledger,
      close: () => rm(directory, { recursive: true, force: true }),
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function createMockAttemptLedger(): S6ExternalAttemptLedger {
  let snapshot:
    | (Omit<S6AttemptLedgerSnapshot, 'attempts'> & { attempts: S6LedgerAttempt[] })
    | null = null;
  const clone = (value: typeof snapshot): S6AttemptLedgerSnapshot | null =>
    value
      ? {
          ...value,
          attempts: value.attempts.map((attempt) => ({
            ...attempt,
            expectedParticipants: [...attempt.expectedParticipants],
          })),
        }
      : null;

  return {
    contract: 's6-append-only-asset-attempt-ledger-v2',
    providerId: 'offline-test-ledger',
    async initializePlan(input) {
      if (input.planId !== S6_PLAN_ID || input.policyFingerprint !== S6_POLICY_FINGERPRINT) {
        throw new Error('test plan mismatch');
      }
      snapshot ??= {
        planId: S6_PLAN_ID,
        generationId: randomUUID(),
        policyFingerprint: S6_POLICY_FINGERPRINT,
        legacyReservedAtomicUsdc: '0',
        attempts: [],
      };
      return clone(snapshot)!;
    },
    async readPlan(planId) {
      if (planId !== S6_PLAN_ID) throw new Error('test plan mismatch');
      return clone(snapshot);
    },
    async reserveAttempt(input) {
      if (!snapshot || input.planId !== S6_PLAN_ID) throw new Error('test plan not initialized');
      const expected = S6_ASSET_REQUESTS[snapshot.attempts.length];
      const total =
        BigInt(snapshot.legacyReservedAtomicUsdc) +
        snapshot.attempts.reduce((sum, attempt) => sum + BigInt(attempt.amountAtomicUsdc), 0n);
      if (
        !expected ||
        input.asset !== expected.asset ||
        input.requestChainId !== S6_REQUEST_CHAIN_ID ||
        !sameOrdered(input.expectedParticipants, expected.expectedParticipants) ||
        input.amountAtomicUsdc !== S6_ITEM_CAP_ATOMIC_USDC ||
        input.totalCapAtomicUsdc !== S6_TOTAL_CAP_ATOMIC_USDC ||
        total + BigInt(input.amountAtomicUsdc) > BigInt(S6_TOTAL_CAP_ATOMIC_USDC)
      ) {
        throw new Error('test atomic reservation rejected');
      }
      const attempt: S6LedgerAttempt = {
        asset: expected.asset,
        requestChainId: S6_REQUEST_CHAIN_ID,
        expectedParticipants: expected.expectedParticipants,
        amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
        status: 'reserved',
      };
      snapshot.attempts.push(attempt);
      return clone(snapshot)!;
    },
    async recordAttemptOutcome(input) {
      if (!snapshot || input.planId !== S6_PLAN_ID) throw new Error('test plan not initialized');
      const index = snapshot.attempts.findIndex((attempt) => attempt.asset === input.asset);
      const attempt = snapshot.attempts[index];
      if (!attempt || attempt.status !== 'reserved') throw new Error('test slot not reserved');
      snapshot.attempts[index] = {
        ...attempt,
        status: input.status,
        ...(input.transaction ? { transaction: input.transaction } : {}),
      };
      return clone(snapshot)!;
    },
  };
}

function sameOrdered(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

function requestUrl(request: S6QuoteRequest | S6PaymentRequest): string {
  const url = new URL('https://www.oracleinsight.xyz/api/v1/safety/pre-trade');
  url.searchParams.set('asset', request.asset);
  url.searchParams.set('chainId', String(request.requestChainId));
  url.searchParams.set('action', request.action);
  url.searchParams.set('tradeAmountUsd', String(request.tradeAmountUsd));
  return url.toString();
}

function paymentRequired(
  request: S6QuoteRequest | S6PaymentRequest,
  patch: Record<string, unknown> = {}
) {
  return {
    x402Version: 2,
    resource: { url: requestUrl(request) },
    accepts: [
      {
        scheme: 'exact',
        network: S6_PAYMENT_NETWORK,
        asset: S6_USDC_ASSET,
        amount: S6_ITEM_CAP_ATOMIC_USDC,
        payTo: S6_PAY_TO,
        maxTimeoutSeconds: 60,
        extra: { name: 'USD Coin', version: '2' },
        ...patch,
      },
    ],
  };
}

function quoteReply(
  request: S6QuoteRequest,
  requirementPatch: Record<string, unknown> = {},
  resourceUrl = requestUrl(request)
): S6QuoteReply {
  const required = paymentRequired(request, requirementPatch);
  required.resource.url = resourceUrl;
  return {
    httpStatus: 402,
    quote: {
      paymentRequired: required,
      network: S6_PAYMENT_NETWORK,
      scheme: 'exact',
      asset: S6_USDC_ASSET,
      amountAtomic: S6_ITEM_CAP_ATOMIC_USDC,
      payTo: S6_PAY_TO,
    },
  };
}

function paymentReply(
  participantsAfter: readonly string[],
  overrides: Partial<S6PaymentReply> = {}
): S6PaymentReply {
  return {
    httpStatus: 200,
    settlementStatus: 'confirmed',
    paymentNetwork: S6_PAYMENT_NETWORK,
    payer: PAYER,
    transaction: `0x${'a'.repeat(64)}`,
    amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
    participantsAfter,
    ...overrides,
  };
}

function receiptEvidence(
  transactionHash: string,
  overrides: Partial<S6BaseReceiptEvidence> = {}
): S6BaseReceiptEvidence {
  return {
    chainId: S6_BASE_CHAIN_ID,
    transactionHash,
    status: '0x1',
    logs: [
      {
        address: S6_USDC_ASSET,
        topics: [TRANSFER_TOPIC, PAYER_TOPIC, RECIPIENT_TOPIC],
        data: `0x${BigInt(S6_ITEM_CAP_ATOMIC_USDC).toString(16).padStart(64, '0')}`,
      },
    ],
    ...overrides,
  };
}

function runnerOptions(
  context: TestContext,
  overrides: Partial<Parameters<typeof runS6BaseChecksForTesting>[0]> = {}
): Parameters<typeof runS6BaseChecksForTesting>[0] {
  return {
    journalPath: context.journalPath,
    attemptLedger: context.ledger,
    expectedPayerAddress: PAYER,
    lookupBaseReceipt: async (hash) => receiptEvidence(hash),
    requestQuote: async (request) => quoteReply(request),
    submitSinglePaymentAttempt: async (request) => paymentReply(request.expectedParticipants),
    now: NOW,
    ...overrides,
  };
}

async function expectRunnerCode(run: Promise<unknown>, expectedCode: string): Promise<void> {
  await assert.rejects(run, (error: unknown) => {
    assert.ok(error instanceof S6RunnerError);
    assert.equal(error.code, expectedCode);
    return true;
  });
}

test('the fixed plan contains six asset requests, chain 1 analytics, swap $1,000 and Base USDC caps', () => {
  assert.deepEqual(S6_ASSETS, ['BTC', 'ETH', 'USDC', 'COMP', 'UNI', 'BNB']);
  assert.deepEqual(
    S6_ASSET_REQUESTS.map((request) => request.expectedParticipants),
    [
      ['api3', 'band', 'chainlink', 'dia', 'reflector', 'twap'],
      ['api3', 'band', 'chainlink', 'dia', 'reflector', 'twap'],
      ['api3', 'band', 'chainlink', 'dia', 'reflector', 'twap'],
      ['api3', 'chainlink', 'dia', 'twap'],
      ['api3', 'band', 'chainlink', 'dia', 'reflector', 'twap'],
      ['band', 'chainlink', 'dia'],
    ] satisfies readonly (readonly string[])[]
  );
  for (const request of S6_ASSET_REQUESTS) {
    assert.equal(request.requestChainId, 1);
    assert.equal(request.action, S6_TRADE_ACTION);
    assert.equal(request.tradeAmountUsd, S6_TRADE_AMOUNT_USD);
  }
});

test('runs exactly six asset-keyed requests and checks each asset-specific participant set before continuing', async () => {
  await withContext(async (context) => {
    const requested: S6QuoteRequest[] = [];
    const paid: S6PaymentRequest[] = [];
    const summary = await runS6BaseChecksForTesting(
      runnerOptions(context, {
        requestQuote: async (request) => {
          requested.push(request);
          assert.equal(
            (await context.ledger.readPlan(S6_PLAN_ID))?.attempts.length,
            requested.length
          );
          return quoteReply(request);
        },
        submitSinglePaymentAttempt: async (request) => {
          paid.push(request);
          assert.equal(requested.length, paid.length);
          return paymentReply(request.expectedParticipants);
        },
      })
    );

    assert.deepEqual(
      requested.map((request) => request.asset),
      [...S6_ASSETS]
    );
    assert.deepEqual(
      paid.map((request) => request.asset),
      [...S6_ASSETS]
    );
    for (let index = 0; index < S6_ASSET_REQUESTS.length; index += 1) {
      const expected = S6_ASSET_REQUESTS[index];
      const request = requested[index];
      const payment = paid[index];
      assert.ok(expected && request && payment);
      assert.equal(request.requestChainId, 1);
      assert.equal(request.paymentNetwork, 'eip155:8453');
      assert.equal(request.action, 'swap');
      assert.equal(request.tradeAmountUsd, 1000);
      assert.deepEqual(payment.expectedParticipants, expected.expectedParticipants);
      assert.equal(payment.amountAtomicUsdc, '20000');
      assert.equal(payment.quote.payTo.toLowerCase(), S6_PAY_TO.toLowerCase());
    }
    assert.deepEqual(summary, {
      completed: true,
      confirmedCount: 6,
      paidAttemptCount: 6,
      reservedAtomicUsdc: '120000',
    });
    assert.equal((await context.ledger.readPlan(S6_PLAN_ID))?.attempts.length, 6);
  });
});

test('normalizes mixed-case transaction hashes across receipt lookup, ledger outcome and journal readback', async () => {
  await withContext(async (context) => {
    const mixedCaseHash = `0x${'aB'.repeat(32)}`;
    const normalizedHash = mixedCaseHash.toLowerCase();
    const recordedTransactions: string[] = [];
    let receiptLookupHash: string | undefined;
    const ledger: S6ExternalAttemptLedger = {
      contract: context.ledger.contract,
      providerId: context.ledger.providerId,
      initializePlan: (input) => context.ledger.initializePlan(input),
      readPlan: (planId) => context.ledger.readPlan(planId),
      reserveAttempt: (input) => context.ledger.reserveAttempt(input),
      recordAttemptOutcome: async (input) => {
        if (input.transaction) recordedTransactions.push(input.transaction);
        return context.ledger.recordAttemptOutcome(input);
      },
    };

    await expectRunnerCode(
      runS6BaseChecksForTesting(
        runnerOptions(context, {
          attemptLedger: ledger,
          requestQuote: async (request) =>
            request.asset === 'BTC' ? quoteReply(request) : { httpStatus: 500 },
          submitSinglePaymentAttempt: async (request) =>
            paymentReply(request.expectedParticipants, { transaction: mixedCaseHash }),
          lookupBaseReceipt: async (hash) => {
            receiptLookupHash = hash;
            return receiptEvidence(mixedCaseHash);
          },
        })
      ),
      'quote_http_status'
    );

    assert.equal(receiptLookupHash, normalizedHash);
    assert.deepEqual(recordedTransactions, [normalizedHash]);

    const ledgerSnapshot = await context.ledger.readPlan(S6_PLAN_ID);
    assert.equal(ledgerSnapshot?.attempts[0]?.status, 'confirmed');
    assert.equal(ledgerSnapshot?.attempts[0]?.transaction, normalizedHash);

    const journal = JSON.parse(await readFile(context.journalPath, 'utf8')) as {
      entries: Array<{ status: string; transaction?: string }>;
    };
    assert.equal(journal.entries[0]?.status, 'confirmed');
    assert.equal(journal.entries[0]?.transaction, normalizedHash);
  });
});

test('matches a legacy mixed-case journal to lowercase ledger readback without replaying completed requests', async () => {
  await withContext(async (context) => {
    for (const [index, request] of S6_ASSET_REQUESTS.entries()) {
      const suffix = String.fromCharCode(97 + index);
      const transaction = `0x${suffix.repeat(64)}`;
      await context.ledger.reserveAttempt({
        planId: S6_PLAN_ID,
        asset: request.asset,
        requestChainId: request.requestChainId,
        expectedParticipants: request.expectedParticipants,
        amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
        totalCapAtomicUsdc: S6_TOTAL_CAP_ATOMIC_USDC,
      });
      await context.ledger.recordAttemptOutcome({
        planId: S6_PLAN_ID,
        asset: request.asset,
        status: 'confirmed',
        transaction,
      });
    }

    const journal = JSON.parse(await readFile(context.journalPath, 'utf8')) as {
      entries: Array<Record<string, unknown>>;
      [key: string]: unknown;
    };
    journal.entries = S6_ASSET_REQUESTS.map((request, index) => {
      const suffix = String.fromCharCode(97 + index);
      const normalizedHash = `0x${suffix.repeat(64)}`;
      return {
        asset: request.asset,
        requestChainId: request.requestChainId,
        action: request.action,
        tradeAmountUsd: request.tradeAmountUsd,
        expectedParticipants: [...request.expectedParticipants],
        amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
        status: 'confirmed',
        startedAt: NOW().toISOString(),
        finishedAt: NOW().toISOString(),
        transaction: index === 0 ? `0x${'A' + 'a'.repeat(62) + 'A'}` : normalizedHash,
      };
    });
    await writeFile(context.journalPath, `${JSON.stringify(journal, null, 2)}\n`);

    const markerPath = `${context.journalPath}.init.json`;
    const marker = JSON.parse(await readFile(markerPath, 'utf8')) as {
      journalSha256: string;
      [key: string]: unknown;
    };
    marker.journalSha256 = createHash('sha256')
      .update(`${JSON.stringify(journal)}\n`)
      .digest('hex');
    await writeFile(markerPath, `${JSON.stringify(marker, null, 2)}\n`);

    let quoteCalls = 0;
    let paymentCalls = 0;
    let receiptLookupCalls = 0;
    const summary = await runS6BaseChecksForTesting(
      runnerOptions(context, {
        requestQuote: async () => {
          quoteCalls += 1;
          return { httpStatus: 500 };
        },
        submitSinglePaymentAttempt: async () => {
          paymentCalls += 1;
          throw new Error('completed attempts must not be paid again');
        },
        lookupBaseReceipt: async () => {
          receiptLookupCalls += 1;
          throw new Error('completed attempts must not be rechecked for payment');
        },
      })
    );

    assert.deepEqual(summary, {
      completed: true,
      confirmedCount: 6,
      paidAttemptCount: 6,
      reservedAtomicUsdc: '120000',
    });
    assert.equal(quoteCalls, 0);
    assert.equal(paymentCalls, 0);
    assert.equal(receiptLookupCalls, 0);
    assert.equal(
      (await context.ledger.readPlan(S6_PLAN_ID))?.attempts[0]?.transaction,
      `0x${'a'.repeat(64)}`
    );
  });
});

test('missing, extra and duplicate participants fail closed after one paid slot', async (t) => {
  const expected = S6_ASSET_REQUESTS[0]?.expectedParticipants ?? [];
  const cases: [string, readonly string[]][] = [
    ['missing', expected.slice(1)],
    ['extra', [...expected, 'extra']],
    ['duplicate', [...expected, expected[0] ?? 'api3']],
  ];
  for (const [label, participants] of cases) {
    await t.test(label, async () => {
      await withContext(async (context) => {
        let quoteCalls = 0;
        let paymentCalls = 0;
        await expectRunnerCode(
          runS6BaseChecksForTesting(
            runnerOptions(context, {
              requestQuote: async (request) => {
                quoteCalls += 1;
                return quoteReply(request);
              },
              submitSinglePaymentAttempt: async () => {
                paymentCalls += 1;
                return paymentReply(participants);
              },
            })
          ),
          'quorum_participants_mismatch'
        );
        assert.equal(quoteCalls, 1);
        assert.equal(paymentCalls, 1);
        assert.equal((await context.ledger.readPlan(S6_PLAN_ID))?.attempts.length, 1);
      });
    });
  }
});

test('rejects wrong quote network, token, payee or amount before creating a payment payload', async (t) => {
  const cases: [string, Record<string, unknown>][] = [
    ['network', { network: 'eip155:1' }],
    ['token', { asset: '0x0000000000000000000000000000000000000001' }],
    ['payee', { payTo: '0x0000000000000000000000000000000000000001' }],
    ['amount', { amount: '20001' }],
  ];
  for (const [label, patch] of cases) {
    await t.test(label, async () => {
      await withContext(async (context) => {
        let payments = 0;
        await expectRunnerCode(
          runS6BaseChecksForTesting(
            runnerOptions(context, {
              requestQuote: async (request) => quoteReply(request, patch),
              submitSinglePaymentAttempt: async () => {
                payments += 1;
                return paymentReply(S6_ASSET_REQUESTS[0]?.expectedParticipants ?? []);
              },
            })
          ),
          'quote_policy_mismatch'
        );
        assert.equal(payments, 0);
        assert.equal((await context.ledger.readPlan(S6_PLAN_ID))?.attempts[0]?.status, 'failed');
      });
    });
  }
});

test('uses the quote resource for the requested asset and rejects a chainId or notional mismatch', async (t) => {
  const cases: [string, (request: S6QuoteRequest) => string][] = [
    ['wrong request chain', (request) => requestUrl({ ...request, requestChainId: 8453 } as never)],
    ['wrong request notional', (request) => requestUrl({ ...request, tradeAmountUsd: 1 } as never)],
  ];
  for (const [label, makeUrl] of cases) {
    await t.test(label, async () => {
      await withContext(async (context) => {
        await expectRunnerCode(
          runS6BaseChecksForTesting(
            runnerOptions(context, {
              requestQuote: async (request) => quoteReply(request, {}, makeUrl(request)),
            })
          ),
          'quote_policy_mismatch'
        );
      });
    });
  }
});

test('rejects bad settlement status, network, payer, transaction and amount', async (t) => {
  const cases: [string, Partial<S6PaymentReply>][] = [
    ['network', { paymentNetwork: 'eip155:1' }],
    ['payer', { payer: '0x2222222222222222222222222222222222222222' }],
    ['transaction', { transaction: '0x1234' }],
    ['amount', { amountAtomicUsdc: '20001' }],
    ['settlement status', { settlementStatus: 'unknown' }],
  ];
  for (const [label, patch] of cases) {
    await t.test(label, async () => {
      await withContext(async (context) => {
        await expectRunnerCode(
          runS6BaseChecksForTesting(
            runnerOptions(context, {
              submitSinglePaymentAttempt: async (request) =>
                paymentReply(request.expectedParticipants, patch),
            })
          ),
          label === 'network'
            ? 'settlement_network_mismatch'
            : label === 'payer'
              ? 'settlement_payer_mismatch'
              : label === 'transaction'
                ? 'settlement_receipt_invalid'
                : label === 'amount'
                  ? 'settlement_amount_mismatch'
                  : 'settlement_unknown'
        );
      });
    });
  }
});

test('independent Base receipt verification binds chain, token, payer, payee and exact amount', async (t) => {
  const badCases: [string, (hash: string) => S6BaseReceiptEvidence][] = [
    ['wrong chain', (hash) => receiptEvidence(hash, { chainId: 1 })],
    ['wrong transaction', () => receiptEvidence(`0x${'b'.repeat(64)}`)],
    ['failed receipt', (hash) => receiptEvidence(hash, { status: '0x0' })],
    [
      'wrong token',
      (hash) =>
        receiptEvidence(hash, {
          logs: [
            {
              address: '0x0000000000000000000000000000000000000001',
              topics: [TRANSFER_TOPIC, PAYER_TOPIC, RECIPIENT_TOPIC],
              data: `0x${BigInt(S6_ITEM_CAP_ATOMIC_USDC).toString(16).padStart(64, '0')}`,
            },
          ],
        }),
    ],
    [
      'wrong payer',
      (hash) =>
        receiptEvidence(hash, {
          logs: [
            {
              address: S6_USDC_ASSET,
              topics: [TRANSFER_TOPIC, `0x${'2'.padStart(64, '0')}`, RECIPIENT_TOPIC],
              data: `0x${BigInt(S6_ITEM_CAP_ATOMIC_USDC).toString(16).padStart(64, '0')}`,
            },
          ],
        }),
    ],
    [
      'wrong payee',
      (hash) =>
        receiptEvidence(hash, {
          logs: [
            {
              address: S6_USDC_ASSET,
              topics: [TRANSFER_TOPIC, PAYER_TOPIC, `0x${'2'.padStart(64, '0')}`],
              data: `0x${BigInt(S6_ITEM_CAP_ATOMIC_USDC).toString(16).padStart(64, '0')}`,
            },
          ],
        }),
    ],
    [
      'wrong amount',
      (hash) =>
        receiptEvidence(hash, {
          logs: [
            {
              address: S6_USDC_ASSET,
              topics: [TRANSFER_TOPIC, PAYER_TOPIC, RECIPIENT_TOPIC],
              data: `0x${'1'.padStart(64, '0')}`,
            },
          ],
        }),
    ],
  ];
  for (const [label, makeReceipt] of badCases) {
    await t.test(label, async () => {
      await withContext(async (context) => {
        await expectRunnerCode(
          runS6BaseChecksForTesting(
            runnerOptions(context, {
              lookupBaseReceipt: async (hash) => makeReceipt(hash),
            })
          ),
          'base_receipt_mismatch'
        );
      });
    });
  }
});

test('a quote timeout consumes the reserved asset slot and cannot be retried', async () => {
  await withContext(async (context) => {
    let quoteCalls = 0;
    let paymentCalls = 0;
    await expectRunnerCode(
      runS6BaseChecksForTesting(
        runnerOptions(context, {
          timeoutMs: 10,
          requestQuote: async () => {
            quoteCalls += 1;
            return new Promise(() => undefined);
          },
          submitSinglePaymentAttempt: async () => {
            paymentCalls += 1;
            return paymentReply(S6_ASSET_REQUESTS[0]?.expectedParticipants ?? []);
          },
        })
      ),
      'quote_request_failed'
    );
    await expectRunnerCode(
      runS6BaseChecksForTesting(runnerOptions(context)),
      'journal_has_unresolved_attempt'
    );
    assert.equal(quoteCalls, 1);
    assert.equal(paymentCalls, 0);
    assert.equal((await context.ledger.readPlan(S6_PLAN_ID))?.attempts[0]?.status, 'failed');
  });
});

test('a paid request timeout stays unknown and a restart never pays again', async () => {
  await withContext(async (context) => {
    let quoteCalls = 0;
    let paymentCalls = 0;
    await expectRunnerCode(
      runS6BaseChecksForTesting(
        runnerOptions(context, {
          timeoutMs: 10,
          requestQuote: async (request) => {
            quoteCalls += 1;
            return quoteReply(request);
          },
          submitSinglePaymentAttempt: async () => {
            paymentCalls += 1;
            return new Promise(() => undefined);
          },
        })
      ),
      'payment_result_unknown'
    );
    await expectRunnerCode(
      runS6BaseChecksForTesting(runnerOptions(context)),
      'journal_has_unresolved_attempt'
    );
    assert.equal(quoteCalls, 1);
    assert.equal(paymentCalls, 1);
    assert.equal((await context.ledger.readPlan(S6_PLAN_ID))?.attempts[0]?.status, 'unknown');
  });
});

test('malformed callback replies fail closed and hold the full reservation', async () => {
  await withContext(async (context) => {
    await expectRunnerCode(
      runS6BaseChecksForTesting(
        runnerOptions(context, {
          submitSinglePaymentAttempt: async () =>
            ({
              httpStatus: 200,
              settlementStatus: 'confirmed',
            }) as S6PaymentReply,
        })
      ),
      'payment_reply_invalid'
    );
    assert.equal((await context.ledger.readPlan(S6_PLAN_ID))?.attempts[0]?.status, 'unknown');
  });
});

test('rejects provider names as slots and rejects duplicate reservation after a failed result', async () => {
  await withContext(async (context) => {
    let calls = 0;
    await expectRunnerCode(
      runS6BaseChecksForTesting(
        runnerOptions(context, {
          requestQuote: async (request) => {
            calls += 1;
            return quoteReply(request);
          },
          submitSinglePaymentAttempt: async (request) =>
            paymentReply([...request.expectedParticipants, 'extra']),
        })
      ),
      'quorum_participants_mismatch'
    );
    await expectRunnerCode(
      runS6BaseChecksForTesting(runnerOptions(context)),
      'journal_has_unresolved_attempt'
    );
    assert.equal(calls, 1);
    assert.deepEqual(
      (await context.ledger.readPlan(S6_PLAN_ID))?.attempts.map((attempt) => attempt.asset),
      ['BTC']
    );
  });
});
