import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { open, lstat, mkdir, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createS6TursoAttemptLedger } from '../../src/lib/turso/s6/attemptLedgerRepository.ts';
import {
  S6_BASE_CHAIN_ID,
  S6_ITEM_CAP_ATOMIC_USDC,
  S6_PARTICIPANTS,
  S6_PAY_TO,
  S6_PLAN_ID,
  S6_PAYMENT_NETWORK,
  S6_REQUEST_CHAIN_ID,
  S6_TIMEOUT_MS,
  S6_TOTAL_CAP_ATOMIC_USDC,
  S6_USDC_ASSET,
  type S6AttemptLedgerSnapshot,
  type S6ExternalAttemptLedger,
  type S6LedgerAttemptStatus,
  type S6Participant,
} from '../../src/lib/turso/s6/plan.ts';

export {
  S6_ITEM_CAP_ATOMIC_USDC,
  S6_PARTICIPANTS,
  S6_PAY_TO,
  S6_PLAN_ID,
  S6_PAYMENT_NETWORK,
  S6_REQUEST_CHAIN_ID,
  S6_TIMEOUT_MS,
  S6_TOTAL_CAP_ATOMIC_USDC,
  S6_USDC_ASSET,
} from '../../src/lib/turso/s6/plan.ts';
export type {
  S6AttemptLedgerSnapshot,
  S6ExternalAttemptLedger,
  S6LedgerAttempt,
  S6LedgerAttemptStatus,
  S6Participant,
} from '../../src/lib/turso/s6/plan.ts';

const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

// These six fixed participant checks are the complete S6 plan. The historical
// BTC HTTP 500 is not a case here and must never be replayed by this runner.

export interface S6QuoteRequest {
  readonly participant: S6Participant;
  readonly requestChainId: typeof S6_REQUEST_CHAIN_ID;
  readonly paymentNetwork: typeof S6_PAYMENT_NETWORK;
}

export interface S6Quote {
  readonly network: string;
  readonly scheme: string;
  readonly asset: string;
  readonly amountAtomic: string;
  readonly payTo: string;
}

export interface S6QuoteReply {
  readonly httpStatus: number;
  readonly quote?: unknown;
}

export interface S6PaymentRequest {
  readonly participant: S6Participant;
  readonly paymentNetwork: typeof S6_PAYMENT_NETWORK;
  readonly amountAtomicUsdc: typeof S6_ITEM_CAP_ATOMIC_USDC;
  readonly quote: S6Quote;
  readonly expectedParticipants: readonly string[];
}

export interface S6PaymentReply {
  readonly httpStatus: number;
  readonly settlementStatus: 'confirmed' | 'not_settled' | 'unknown';
  readonly paymentNetwork: string;
  readonly amountAtomicUsdc: string;
  readonly transaction: string;
  readonly participants_after: unknown;
}

export interface S6BaseReceiptEvidence {
  readonly chainId: number;
  readonly transactionHash: string;
  readonly status: string;
  readonly logs: readonly unknown[];
}

/** Must read `eth_chainId` and the transaction receipt from an independent Base RPC. */
export type S6LookupBaseReceipt = (
  transactionHash: string,
  signal: AbortSignal
) => Promise<S6BaseReceiptEvidence>;

export type S6RequestQuote = (
  request: S6QuoteRequest,
  apiKey: string,
  signal: AbortSignal
) => Promise<S6QuoteReply>;

export type S6SubmitSinglePaymentAttempt = (
  request: S6PaymentRequest,
  apiKey: string,
  signal: AbortSignal
) => Promise<S6PaymentReply>;

type S6JournalStatus = 'reserved' | 'confirmed' | 'failed' | 'unknown' | 'preflight_failed';

interface S6JournalEntry {
  participant: S6Participant;
  amountAtomicUsdc: string;
  status: S6JournalStatus;
  startedAt: string;
  finishedAt?: string;
  failureCode?: string;
  transaction?: string;
}

interface S6Journal {
  schemaVersion: 1;
  generationId: string;
  policy: {
    paymentNetwork: typeof S6_PAYMENT_NETWORK;
    requestChainId: typeof S6_REQUEST_CHAIN_ID;
    paymentAsset: typeof S6_USDC_ASSET;
    payTo: typeof S6_PAY_TO;
    itemCapAtomicUsdc: typeof S6_ITEM_CAP_ATOMIC_USDC;
    totalCapAtomicUsdc: typeof S6_TOTAL_CAP_ATOMIC_USDC;
    participants: string[];
  };
  entries: S6JournalEntry[];
}

interface S6InitializationMarker {
  // This local digest detects drift; it is never the authoritative budget ledger.
  schemaVersion: 1;
  status: 'initializing' | 'ready';
  generationId: string;
  policyFingerprint: string;
  journalSha256: string | null;
  initializedAt: string;
}

export class S6RunnerError extends Error {
  readonly code: string;

  constructor(code: string) {
    super('S6 runner stopped: ' + code);
    this.name = 'S6RunnerError';
    this.code = code;
  }
}

export interface RunS6BaseChecksOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly journalPath: string;
  readonly attemptLedger: S6ExternalAttemptLedger;
  readonly lookupBaseReceipt: S6LookupBaseReceipt;
  readonly requestQuote: S6RequestQuote;
  readonly submitSinglePaymentAttempt: S6SubmitSinglePaymentAttempt;
  readonly timeoutMs?: number;
  readonly now?: () => Date;
}

export const S6_PRODUCTION_ENABLE_ENV = 'INSIGHT_S6_BASE_CAPPED_PRODUCTION_ENABLED';
export const S6_PRODUCTION_DISPATCH_ENV = 'INSIGHT_S6_BASE_CAPPED_DISPATCH_ENABLED';

/** Require explicit command-line and environment gates before production access. */
export function assertS6ProductionDispatchEnabled(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  mode: 'dispatch' | 'initialize' = 'dispatch'
): void {
  let target: string | undefined;
  let enableProduction = false;
  let enableDispatch = false;
  let enableInitialization = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--target') {
      if (target !== undefined || !argv[index + 1] || argv[index + 1]?.startsWith('--')) {
        throw new S6RunnerError('production_target_required');
      }
      target = argv[index + 1];
      index += 1;
    } else if (argument === '--enable-production') {
      if (enableProduction) throw new S6RunnerError('production_enable_flag_required');
      enableProduction = true;
    } else if (argument === '--enable-dispatch') {
      if (enableDispatch) throw new S6RunnerError('production_dispatch_flag_required');
      enableDispatch = true;
    } else if (argument === '--initialize-ledger') {
      if (enableInitialization) throw new S6RunnerError('production_initialization_flag_required');
      enableInitialization = true;
    } else {
      throw new S6RunnerError('production_argument_invalid');
    }
  }
  if (target !== 'production') throw new S6RunnerError('production_target_required');
  if (!enableProduction) throw new S6RunnerError('production_enable_flag_required');
  if (mode === 'dispatch' && enableInitialization) {
    throw new S6RunnerError('production_initialization_flag_invalid');
  }
  if (mode === 'initialize' && !enableInitialization) {
    throw new S6RunnerError('production_initialization_flag_required');
  }
  if (!enableDispatch) throw new S6RunnerError('production_dispatch_flag_required');
  if (env[S6_PRODUCTION_ENABLE_ENV] !== 'true') {
    throw new S6RunnerError('production_disabled');
  }
  if (env[S6_PRODUCTION_DISPATCH_ENV] !== 'true') {
    throw new S6RunnerError('production_dispatch_disabled');
  }
}

export interface S6RunSummary {
  readonly completed: true;
  readonly confirmedCount: number;
  readonly paidAttemptCount: number;
  readonly reservedAtomicUsdc: string;
}

export interface InitializeS6BaseChecksOptions {
  readonly journalPath: string;
  readonly attemptLedger: S6ExternalAttemptLedger;
  readonly now?: () => Date;
}

export interface S6JournalInitializationSummary {
  readonly initialized: boolean;
  readonly generationId: string;
}

const DEFAULT_JOURNAL_PATH = fileURLToPath(
  new URL('../../.local/s6-base-capped-runner.journal.json', import.meta.url)
);

export function readS6ApiKey(
  env: Readonly<Record<string, string | undefined>> = process.env
): string {
  const value = env.INSIGHT_S6_API_KEY;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new S6RunnerError('missing_runtime_api_key');
  }
  return value;
}

/**
 * Production environment entrypoint. It requires the runtime API key, the
 * independent Base RPC URL, and the dedicated table-scoped Turso ledger token
 * before any quote or payment callback can run.
 */
export type S6EnvironmentRunOptions = Omit<
  RunS6BaseChecksOptions,
  'journalPath' | 'attemptLedger' | 'lookupBaseReceipt' | 'env'
>;

/** Production entrypoint. It cannot receive caller-supplied environment or argv. */
export async function runS6BaseChecksFromEnvironment(
  options: S6EnvironmentRunOptions
): Promise<S6RunSummary> {
  return runS6BaseChecksFromRuntime(options, process.argv.slice(2), process.env);
}

/** Dependency-injected environment seam used only by offline tests. */
export async function runS6BaseChecksFromEnvironmentForTesting(
  options: S6EnvironmentRunOptions,
  runtime: {
    readonly argv: readonly string[];
    readonly env: Readonly<Record<string, string | undefined>>;
  }
): Promise<S6RunSummary> {
  return runS6BaseChecksFromRuntime(options, runtime.argv, runtime.env);
}

async function runS6BaseChecksFromRuntime(
  options: S6EnvironmentRunOptions,
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>
): Promise<S6RunSummary> {
  assertS6ProductionDispatchEnabled(argv, env);
  readS6ApiKey(env);
  const rpcUrl = env.INSIGHT_S6_BASE_RPC_URL?.trim();
  if (!rpcUrl) throw new S6RunnerError('missing_base_rpc_url');

  const ledgerHandle = createS6TursoAttemptLedger(env);
  try {
    const { createS6BaseReceiptLookup } = await import('./s6-base-receipt-verifier.mts');
    const lookupBaseReceipt = createS6BaseReceiptLookup({ rpcUrl });
    return await runS6BaseChecksCore({
      ...options,
      env,
      journalPath: DEFAULT_JOURNAL_PATH,
      attemptLedger: ledgerHandle.attemptLedger,
      lookupBaseReceipt,
    });
  } finally {
    ledgerHandle.close();
  }
}

export async function initializeS6BaseChecksFromEnvironment(
  options: {
    readonly argv?: readonly string[];
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly journalPath?: string;
    readonly now?: () => Date;
  } = {}
): Promise<S6JournalInitializationSummary> {
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv.slice(2);
  assertS6ProductionDispatchEnabled(argv, env, 'initialize');
  const ledgerHandle = createS6TursoAttemptLedger(env);
  try {
    return await initializeS6BaseChecks({
      journalPath: options.journalPath ?? DEFAULT_JOURNAL_PATH,
      attemptLedger: ledgerHandle.attemptLedger,
      now: options.now,
    });
  } finally {
    ledgerHandle.close();
  }
}

export async function initializeS6BaseChecks(
  options: InitializeS6BaseChecksOptions
): Promise<S6JournalInitializationSummary> {
  assertExternalAttemptLedger(options.attemptLedger);
  const journalPath = resolve(options.journalPath);
  await mkdir(dirname(journalPath), { recursive: true, mode: 0o700 }).catch(() => {
    throw new S6RunnerError('journal_unavailable');
  });

  const releaseLock = await acquireJournalLock(journalPath);
  try {
    const markerPath = initializationMarkerPath(journalPath);
    let marker = await readInitializationMarker(markerPath);
    let journal = await readJournal(journalPath);
    const ledger = await initializeExternalPlan(options.attemptLedger);

    if (marker === null && journal === null) {
      if (ledger.attempts.length > 0) {
        throw new S6RunnerError('external_ledger_history_present');
      }
      marker = {
        schemaVersion: 1,
        status: 'initializing',
        generationId: ledger.generationId,
        policyFingerprint: currentPolicyFingerprint(),
        journalSha256: null,
        initializedAt: timestamp(options.now),
      };
      await writeInitializationMarker(markerPath, marker);
      journal = createJournal(marker.generationId);
      await writeJournal(journalPath, journal);
      assertLedgerMatchesJournal(journal, ledger);
      marker = {
        ...marker,
        status: 'ready',
        journalSha256: journalSha256(journal),
      };
      await writeInitializationMarker(markerPath, marker);
      return { initialized: true, generationId: marker.generationId };
    }

    if (marker === null || (journal === null && marker.status !== 'initializing')) {
      if (ledger.attempts.length > 0) {
        throw new S6RunnerError('external_ledger_local_state_missing');
      }
      throw new S6RunnerError('journal_state_incomplete');
    }

    if (marker?.status === 'initializing') {
      if (
        ledger.attempts.length > 0 ||
        (journal && (journal.generationId !== marker.generationId || journal.entries.length !== 0))
      ) {
        throw new S6RunnerError('journal_initialization_recovery_unsafe');
      }
      if (!journal) {
        journal = createJournal(marker.generationId);
        await writeJournal(journalPath, journal);
      }
      validateJournal(journal);
      if (journal.generationId !== ledger.generationId) {
        throw new S6RunnerError('journal_generation_mismatch');
      }
      assertLedgerMatchesJournal(journal, ledger);
      marker = {
        ...marker,
        status: 'ready',
        journalSha256: journalSha256(journal),
      };
      await writeInitializationMarker(markerPath, marker);
      return { initialized: true, generationId: marker.generationId };
    }

    validateJournal(journal);
    if (journal.generationId !== marker.generationId) {
      throw new S6RunnerError('journal_generation_mismatch');
    }
    if (journal.generationId !== ledger.generationId) {
      throw new S6RunnerError('external_ledger_generation_mismatch');
    }
    if (marker.journalSha256 !== journalSha256(journal)) {
      throw new S6RunnerError('journal_integrity_failure');
    }
    assertLedgerMatchesJournal(journal, ledger);
    return { initialized: false, generationId: marker.generationId };
  } finally {
    await releaseLock();
  }
}

/**
 * Test-only seam for dependency-injected ledgers and callback mocks. Live use
 * must go through runS6BaseChecksFromEnvironment, which owns its Turso ledger
 * and Base receipt verifier.
 */
export async function runS6BaseChecksForTesting(
  options: RunS6BaseChecksOptions
): Promise<S6RunSummary> {
  return runS6BaseChecksCore(options);
}

async function runS6BaseChecksCore(options: RunS6BaseChecksOptions): Promise<S6RunSummary> {
  assertExternalAttemptLedger(options.attemptLedger);
  assertBaseReceiptVerifier(options.lookupBaseReceipt);
  const apiKey = readS6ApiKey(options.env);
  const timeoutMs = options.timeoutMs ?? S6_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    throw new S6RunnerError('invalid_timeout');
  }

  const journalPath = resolve(options.journalPath);
  await mkdir(dirname(journalPath), { recursive: true, mode: 0o700 }).catch(() => {
    throw new S6RunnerError('journal_unavailable');
  });

  const releaseLock = await acquireJournalLock(journalPath);
  try {
    let marker = await readInitializationMarker(initializationMarkerPath(journalPath));
    const journal = await readJournal(journalPath);
    if (marker === null && journal === null) {
      throw new S6RunnerError('journal_not_initialized');
    }
    if (marker === null || journal === null || marker.status !== 'ready') {
      throw new S6RunnerError('journal_state_incomplete');
    }
    validateJournal(journal);
    if (journal.generationId !== marker.generationId) {
      throw new S6RunnerError('journal_generation_mismatch');
    }
    let ledger = await readExternalPlan(options.attemptLedger, timeoutMs);
    if (journal.generationId !== ledger.generationId) {
      throw new S6RunnerError('external_ledger_generation_mismatch');
    }
    if (marker.journalSha256 !== journalSha256(journal)) {
      throw new S6RunnerError('journal_integrity_failure');
    }
    assertLedgerMatchesJournal(journal, ledger);

    const unresolved = journal.entries.find((entry) => entry.status !== 'confirmed');
    if (unresolved) throw new S6RunnerError('journal_has_unresolved_attempt');

    if (journal.entries.length === S6_PARTICIPANTS.length) {
      return summarize(journal);
    }

    for (let index = journal.entries.length; index < S6_PARTICIPANTS.length; index += 1) {
      const participant = S6_PARTICIPANTS[index];
      if (!participant) throw new S6RunnerError('invalid_plan');

      assertBudgetAvailable(journal);
      // The external ledger reserves the full item cap before even requesting
      // a quote; preflight failures remain charged and cannot be replayed.
      let reservedLedger: S6AttemptLedgerSnapshot;
      try {
        reservedLedger = await callWithTimeout(
          () =>
            options.attemptLedger.reserveAttempt({
              planId: S6_PLAN_ID,
              participant,
              amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
              totalCapAtomicUsdc: S6_TOTAL_CAP_ATOMIC_USDC,
            }),
          timeoutMs
        );
      } catch {
        throw new S6RunnerError('external_ledger_reservation_unknown');
      }
      validateAttemptLedgerSnapshot(reservedLedger);
      assertLedgerReservationAdded(ledger, reservedLedger, participant);
      ledger = reservedLedger;

      const entry: S6JournalEntry = {
        participant,
        amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
        status: 'reserved',
        startedAt: timestamp(options.now),
      };
      journal.entries.push(entry);
      assertLedgerMatchesJournal(journal, ledger);
      marker = await persistJournalAndMarker(
        journalPath,
        initializationMarkerPath(journalPath),
        journal,
        marker
      );

      let quoteReply: S6QuoteReply;
      try {
        quoteReply = await callWithTimeout(
          (signal) =>
            options.requestQuote(
              {
                participant,
                requestChainId: S6_REQUEST_CHAIN_ID,
                paymentNetwork: S6_PAYMENT_NETWORK,
              },
              apiKey,
              signal
            ),
          timeoutMs
        );
      } catch {
        const finished = await finishEntry(
          journalPath,
          initializationMarkerPath(journalPath),
          journal,
          marker,
          entry,
          options.attemptLedger,
          'preflight_failed',
          'quote_request_failed',
          undefined,
          options.now,
          timeoutMs
        );
        marker = finished.marker;
        ledger = finished.ledger;
        throw new S6RunnerError('quote_request_failed');
      }

      if (
        !isRecord(quoteReply) ||
        !Number.isSafeInteger(quoteReply.httpStatus) ||
        quoteReply.httpStatus !== 402
      ) {
        const finished = await finishEntry(
          journalPath,
          initializationMarkerPath(journalPath),
          journal,
          marker,
          entry,
          options.attemptLedger,
          'preflight_failed',
          'quote_http_status',
          undefined,
          options.now,
          timeoutMs
        );
        marker = finished.marker;
        ledger = finished.ledger;
        throw new S6RunnerError('quote_http_status');
      }

      const quote = normalizeAndValidateQuote(quoteReply.quote);
      if (!quote) {
        const finished = await finishEntry(
          journalPath,
          initializationMarkerPath(journalPath),
          journal,
          marker,
          entry,
          options.attemptLedger,
          'preflight_failed',
          'quote_policy_mismatch',
          undefined,
          options.now,
          timeoutMs
        );
        marker = finished.marker;
        ledger = finished.ledger;
        throw new S6RunnerError('quote_policy_mismatch');
      }

      let reply: S6PaymentReply;
      try {
        reply = await callWithTimeout(
          (signal) =>
            options.submitSinglePaymentAttempt(
              Object.freeze({
                participant,
                paymentNetwork: S6_PAYMENT_NETWORK,
                amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
                quote,
                expectedParticipants: S6_PARTICIPANTS,
              }),
              apiKey,
              signal
            ),
          timeoutMs
        );
      } catch {
        const finished = await finishEntry(
          journalPath,
          initializationMarkerPath(journalPath),
          journal,
          marker,
          entry,
          options.attemptLedger,
          'unknown',
          'payment_result_unknown',
          undefined,
          options.now,
          timeoutMs
        );
        marker = finished.marker;
        ledger = finished.ledger;
        throw new S6RunnerError('payment_result_unknown');
      }

      const paymentFailure = validatePaymentReply(reply);
      if (paymentFailure) {
        const status =
          isRecord(reply) && reply.settlementStatus === 'not_settled' ? 'failed' : 'unknown';
        const transaction =
          isRecord(reply) && typeof reply.transaction === 'string' ? reply.transaction : undefined;
        const finished = await finishEntry(
          journalPath,
          initializationMarkerPath(journalPath),
          journal,
          marker,
          entry,
          options.attemptLedger,
          status,
          paymentFailure,
          transaction,
          options.now,
          timeoutMs
        );
        marker = finished.marker;
        ledger = finished.ledger;
        throw new S6RunnerError(paymentFailure);
      }

      if (!participantsMatch(reply.participants_after)) {
        const finished = await finishEntry(
          journalPath,
          initializationMarkerPath(journalPath),
          journal,
          marker,
          entry,
          options.attemptLedger,
          'failed',
          'participants_after_mismatch',
          reply.transaction,
          options.now,
          timeoutMs
        );
        marker = finished.marker;
        ledger = finished.ledger;
        throw new S6RunnerError('participants_after_mismatch');
      }

      let receipt: S6BaseReceiptEvidence;
      try {
        receipt = await callWithTimeout(
          (signal) => options.lookupBaseReceipt(reply.transaction, signal),
          timeoutMs
        );
      } catch {
        const finished = await finishEntry(
          journalPath,
          initializationMarkerPath(journalPath),
          journal,
          marker,
          entry,
          options.attemptLedger,
          'unknown',
          'base_receipt_unavailable',
          reply.transaction,
          options.now,
          timeoutMs
        );
        marker = finished.marker;
        ledger = finished.ledger;
        throw new S6RunnerError('base_receipt_unknown');
      }

      if (!validateBaseReceiptEvidence(receipt, reply.transaction)) {
        const finished = await finishEntry(
          journalPath,
          initializationMarkerPath(journalPath),
          journal,
          marker,
          entry,
          options.attemptLedger,
          'unknown',
          'base_receipt_mismatch',
          reply.transaction,
          options.now,
          timeoutMs
        );
        marker = finished.marker;
        ledger = finished.ledger;
        throw new S6RunnerError('base_receipt_mismatch');
      }

      const finished = await finishEntry(
        journalPath,
        initializationMarkerPath(journalPath),
        journal,
        marker,
        entry,
        options.attemptLedger,
        'confirmed',
        undefined,
        reply.transaction,
        options.now,
        timeoutMs
      );
      marker = finished.marker;
      ledger = finished.ledger;
    }

    return summarize(journal);
  } finally {
    await releaseLock();
  }
}

function createJournal(generationId: string): S6Journal {
  return {
    schemaVersion: 1,
    generationId,
    policy: currentPolicy(),
    entries: [],
  };
}

function currentPolicy(): S6Journal['policy'] {
  return {
    paymentNetwork: S6_PAYMENT_NETWORK,
    requestChainId: S6_REQUEST_CHAIN_ID,
    paymentAsset: S6_USDC_ASSET,
    payTo: S6_PAY_TO,
    itemCapAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
    totalCapAtomicUsdc: S6_TOTAL_CAP_ATOMIC_USDC,
    participants: [...S6_PARTICIPANTS],
  };
}

function currentPolicyFingerprint(): string {
  return createHash('sha256').update(JSON.stringify(currentPolicy())).digest('hex');
}

function assertExternalAttemptLedger(value: unknown): asserts value is S6ExternalAttemptLedger {
  if (
    !isRecord(value) ||
    value.contract !== 's6-append-only-attempt-ledger-v1' ||
    typeof value.providerId !== 'string' ||
    value.providerId.trim().length === 0 ||
    typeof value.initializePlan !== 'function' ||
    typeof value.readPlan !== 'function' ||
    typeof value.reserveAttempt !== 'function' ||
    typeof value.recordAttemptOutcome !== 'function'
  ) {
    throw new S6RunnerError('external_attempt_ledger_required');
  }
}

function assertBaseReceiptVerifier(value: unknown): asserts value is S6LookupBaseReceipt {
  if (typeof value !== 'function') {
    throw new S6RunnerError('base_receipt_verifier_required');
  }
}

async function initializeExternalPlan(
  ledger: S6ExternalAttemptLedger
): Promise<S6AttemptLedgerSnapshot> {
  let snapshot: S6AttemptLedgerSnapshot;
  try {
    snapshot = await callWithTimeout(
      () =>
        ledger.initializePlan({
          planId: S6_PLAN_ID,
          policyFingerprint: currentPolicyFingerprint(),
        }),
      S6_TIMEOUT_MS
    );
  } catch {
    throw new S6RunnerError('external_attempt_ledger_unavailable');
  }
  validateAttemptLedgerSnapshot(snapshot);
  return snapshot;
}

async function readExternalPlan(
  ledger: S6ExternalAttemptLedger,
  timeoutMs: number
): Promise<S6AttemptLedgerSnapshot> {
  let snapshot: S6AttemptLedgerSnapshot | null;
  try {
    snapshot = await callWithTimeout(() => ledger.readPlan(S6_PLAN_ID), timeoutMs);
  } catch {
    throw new S6RunnerError('external_attempt_ledger_unavailable');
  }
  if (snapshot === null) throw new S6RunnerError('external_attempt_ledger_uninitialized');
  validateAttemptLedgerSnapshot(snapshot);
  return snapshot;
}

function validateAttemptLedgerSnapshot(value: unknown): asserts value is S6AttemptLedgerSnapshot {
  if (
    !isRecord(value) ||
    value.planId !== S6_PLAN_ID ||
    typeof value.generationId !== 'string' ||
    !isUuid(value.generationId) ||
    value.policyFingerprint !== currentPolicyFingerprint() ||
    !Array.isArray(value.attempts) ||
    value.attempts.length > S6_PARTICIPANTS.length
  ) {
    throw new S6RunnerError('external_attempt_ledger_invalid');
  }

  let reserved = 0n;
  for (const [index, rawAttempt] of value.attempts.entries()) {
    const participant = S6_PARTICIPANTS[index];
    if (
      !participant ||
      !isRecord(rawAttempt) ||
      rawAttempt.participant !== participant ||
      rawAttempt.amountAtomicUsdc !== S6_ITEM_CAP_ATOMIC_USDC ||
      !['reserved', 'confirmed', 'failed', 'unknown'].includes(String(rawAttempt.status))
    ) {
      throw new S6RunnerError('external_attempt_ledger_invalid');
    }
    reserved += BigInt(S6_ITEM_CAP_ATOMIC_USDC);
    if (
      rawAttempt.status === 'confirmed' &&
      (typeof rawAttempt.transaction !== 'string' || !isTransactionHash(rawAttempt.transaction))
    ) {
      throw new S6RunnerError('external_attempt_ledger_invalid');
    }
    if (
      rawAttempt.transaction !== undefined &&
      (typeof rawAttempt.transaction !== 'string' || !isTransactionHash(rawAttempt.transaction))
    ) {
      throw new S6RunnerError('external_attempt_ledger_invalid');
    }
  }
  if (reserved > BigInt(S6_TOTAL_CAP_ATOMIC_USDC)) {
    throw new S6RunnerError('external_ledger_budget_exceeded');
  }
}

function assertLedgerMatchesJournal(journal: S6Journal, ledger: S6AttemptLedgerSnapshot): void {
  if (
    journal.generationId !== ledger.generationId ||
    journal.entries.length !== ledger.attempts.length
  ) {
    throw new S6RunnerError('external_ledger_journal_mismatch');
  }

  for (const [index, entry] of journal.entries.entries()) {
    const attempt = ledger.attempts[index];
    const expectedStatus =
      entry.status === 'preflight_failed' || entry.status === 'failed' ? 'failed' : entry.status;
    if (
      !attempt ||
      entry.participant !== attempt.participant ||
      entry.amountAtomicUsdc !== attempt.amountAtomicUsdc ||
      expectedStatus !== attempt.status ||
      entry.transaction !== attempt.transaction
    ) {
      throw new S6RunnerError('external_ledger_journal_mismatch');
    }
  }
}

function assertLedgerReservationAdded(
  previous: S6AttemptLedgerSnapshot,
  next: S6AttemptLedgerSnapshot,
  participant: S6Participant
): void {
  validateAttemptLedgerSnapshot(next);
  if (
    previous.planId !== next.planId ||
    previous.generationId !== next.generationId ||
    previous.policyFingerprint !== next.policyFingerprint ||
    next.attempts.length !== previous.attempts.length + 1
  ) {
    throw new S6RunnerError('external_ledger_reservation_invalid');
  }
  for (const [index, attempt] of previous.attempts.entries()) {
    const nextAttempt = next.attempts[index];
    if (
      !nextAttempt ||
      attempt.participant !== nextAttempt.participant ||
      attempt.amountAtomicUsdc !== nextAttempt.amountAtomicUsdc ||
      attempt.status !== nextAttempt.status ||
      attempt.transaction !== nextAttempt.transaction
    ) {
      throw new S6RunnerError('external_ledger_reservation_invalid');
    }
  }
  const added = next.attempts.at(-1);
  if (
    !added ||
    added.participant !== participant ||
    added.amountAtomicUsdc !== S6_ITEM_CAP_ATOMIC_USDC ||
    added.status !== 'reserved'
  ) {
    throw new S6RunnerError('external_ledger_reservation_invalid');
  }
}

async function recordExternalAttemptOutcome(
  ledger: S6ExternalAttemptLedger,
  participant: S6Participant,
  status: Exclude<S6LedgerAttemptStatus, 'reserved'>,
  transaction: string | undefined,
  timeoutMs: number
): Promise<S6AttemptLedgerSnapshot> {
  let snapshot: S6AttemptLedgerSnapshot;
  try {
    snapshot = await callWithTimeout(
      () =>
        ledger.recordAttemptOutcome({
          planId: S6_PLAN_ID,
          participant,
          status,
          ...(transaction ? { transaction } : {}),
        }),
      timeoutMs
    );
  } catch {
    throw new S6RunnerError('external_ledger_outcome_unknown');
  }
  validateAttemptLedgerSnapshot(snapshot);
  const attempt = snapshot.attempts.find((item) => item.participant === participant);
  if (!attempt || attempt.status !== status) {
    throw new S6RunnerError('external_ledger_outcome_invalid');
  }
  return snapshot;
}

function journalSha256(journal: S6Journal): string {
  return createHash('sha256')
    .update(JSON.stringify(journal) + '\n')
    .digest('hex');
}

function initializationMarkerPath(journalPath: string): string {
  return journalPath + '.init.json';
}

function validateInitializationMarker(value: unknown): asserts value is S6InitializationMarker {
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    (value.status !== 'initializing' && value.status !== 'ready') ||
    typeof value.generationId !== 'string' ||
    !isUuid(value.generationId) ||
    value.policyFingerprint !== currentPolicyFingerprint() ||
    (value.status === 'ready' && !isSha256(value.journalSha256)) ||
    (value.status === 'initializing' &&
      value.journalSha256 !== null &&
      !isSha256(value.journalSha256)) ||
    typeof value.initializedAt !== 'string'
  ) {
    throw new S6RunnerError('journal_marker_invalid');
  }
}

function validateJournal(value: unknown): asserts value is S6Journal {
  if (
    !isRecord(value) ||
    value.schemaVersion !== 1 ||
    typeof value.generationId !== 'string' ||
    !isUuid(value.generationId) ||
    !isRecord(value.policy)
  ) {
    throw new S6RunnerError('journal_invalid');
  }

  const policy = value.policy;
  if (
    policy.paymentNetwork !== S6_PAYMENT_NETWORK ||
    policy.requestChainId !== S6_REQUEST_CHAIN_ID ||
    policy.paymentAsset !== S6_USDC_ASSET ||
    policy.payTo !== S6_PAY_TO ||
    policy.itemCapAtomicUsdc !== S6_ITEM_CAP_ATOMIC_USDC ||
    policy.totalCapAtomicUsdc !== S6_TOTAL_CAP_ATOMIC_USDC ||
    !sameStrings(policy.participants, S6_PARTICIPANTS) ||
    !Array.isArray(value.entries) ||
    value.entries.length > S6_PARTICIPANTS.length
  ) {
    throw new S6RunnerError('journal_policy_mismatch');
  }

  let reserved = 0n;
  for (const [index, rawEntry] of value.entries.entries()) {
    const participant = S6_PARTICIPANTS[index];
    if (
      !participant ||
      !isRecord(rawEntry) ||
      rawEntry.participant !== participant ||
      !['reserved', 'confirmed', 'failed', 'unknown', 'preflight_failed'].includes(
        String(rawEntry.status)
      ) ||
      typeof rawEntry.startedAt !== 'string'
    ) {
      throw new S6RunnerError('journal_invalid');
    }

    if (rawEntry.amountAtomicUsdc !== S6_ITEM_CAP_ATOMIC_USDC) {
      throw new S6RunnerError('journal_invalid');
    }
    reserved += BigInt(S6_ITEM_CAP_ATOMIC_USDC);
    if (rawEntry.status === 'confirmed') {
      if (
        typeof rawEntry.finishedAt !== 'string' ||
        typeof rawEntry.transaction !== 'string' ||
        !isTransactionHash(rawEntry.transaction)
      ) {
        throw new S6RunnerError('journal_invalid');
      }
    }
    if (
      rawEntry.status === 'failed' ||
      rawEntry.status === 'unknown' ||
      rawEntry.status === 'preflight_failed'
    ) {
      if (typeof rawEntry.failureCode !== 'string') {
        throw new S6RunnerError('journal_invalid');
      }
    }
  }

  if (reserved > BigInt(S6_TOTAL_CAP_ATOMIC_USDC)) {
    throw new S6RunnerError('journal_budget_exceeded');
  }
}

async function readJournal(path: string): Promise<S6Journal | null> {
  const value = await readPrivateJson(path, 'journal_invalid');
  if (value === null) return null;
  validateJournal(value);
  return value;
}

async function readInitializationMarker(path: string): Promise<S6InitializationMarker | null> {
  const value = await readPrivateJson(path, 'journal_marker_invalid');
  if (value === null) return null;
  validateInitializationMarker(value);
  return value;
}

async function readPrivateJson(path: string, invalidCode: string): Promise<unknown | null> {
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return null;
    throw new S6RunnerError('journal_unavailable');
  }
  if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) {
    throw new S6RunnerError('journal_permissions');
  }
  try {
    return JSON.parse(await readFile(path, 'utf8')) as unknown;
  } catch {
    throw new S6RunnerError(invalidCode);
  }
}

async function writeJournal(path: string, journal: S6Journal): Promise<void> {
  await writePrivateJson(path, journal, 'journal_write_failed');
}

async function writeInitializationMarker(
  path: string,
  marker: S6InitializationMarker
): Promise<void> {
  await writePrivateJson(path, marker, 'journal_marker_write_failed');
}

async function writePrivateJson(path: string, value: unknown, failureCode: string): Promise<void> {
  const temporaryPath = path + '.' + randomUUID() + '.tmp';
  let handle;
  try {
    handle = await open(
      temporaryPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      0o600
    );
    await handle.writeFile(JSON.stringify(value) + '\n', 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporaryPath, path);
    const directoryHandle = await open(dirname(path), 'r');
    try {
      await directoryHandle.sync();
    } finally {
      await directoryHandle.close();
    }
  } catch {
    if (handle) await handle.close().catch(() => undefined);
    await unlink(temporaryPath).catch(() => undefined);
    throw new S6RunnerError(failureCode);
  }
}

async function acquireJournalLock(path: string): Promise<() => Promise<void>> {
  const lockPath = path + '.lock';
  let handle;
  try {
    handle = await open(
      lockPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      0o600
    );
    await handle.writeFile(String(process.pid) + '\n', 'utf8');
    await handle.sync();
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => undefined);
      await unlink(lockPath).catch(() => undefined);
    }
    if (isNodeError(error) && error.code === 'EEXIST') {
      throw new S6RunnerError('journal_locked');
    }
    throw new S6RunnerError('journal_unavailable');
  }

  return async () => {
    await handle.close().catch(() => undefined);
    await unlink(lockPath).catch(() => {
      // A leftover lock blocks later runs, which is safer than risking replay.
    });
  };
}

async function finishEntry(
  path: string,
  markerPath: string,
  journal: S6Journal,
  marker: S6InitializationMarker,
  entry: S6JournalEntry,
  ledger: S6ExternalAttemptLedger,
  status: Exclude<S6JournalStatus, 'reserved'>,
  failureCode: string | undefined,
  transaction: string | undefined,
  now: (() => Date) | undefined,
  timeoutMs: number
): Promise<{ marker: S6InitializationMarker; ledger: S6AttemptLedgerSnapshot }> {
  entry.status = status;
  entry.finishedAt = timestamp(now);
  if (failureCode) entry.failureCode = failureCode;
  if (transaction && isTransactionHash(transaction)) entry.transaction = transaction;

  const ledgerStatus = status === 'preflight_failed' ? 'failed' : status;
  const updatedLedger = await recordExternalAttemptOutcome(
    ledger,
    entry.participant,
    ledgerStatus,
    transaction && isTransactionHash(transaction) ? transaction : undefined,
    timeoutMs
  );
  assertLedgerMatchesJournal(journal, updatedLedger);
  const updatedMarker = await persistJournalAndMarker(path, markerPath, journal, marker);
  return { marker: updatedMarker, ledger: updatedLedger };
}

async function persistJournalAndMarker(
  journalPath: string,
  markerPath: string,
  journal: S6Journal,
  marker: S6InitializationMarker
): Promise<S6InitializationMarker> {
  await writeJournal(journalPath, journal);
  const updatedMarker: S6InitializationMarker = {
    ...marker,
    journalSha256: journalSha256(journal),
  };
  await writeInitializationMarker(markerPath, updatedMarker);
  return updatedMarker;
}

function normalizeAndValidateQuote(value: unknown): S6Quote | null {
  if (!isRecord(value)) return null;
  const { network, scheme, asset, amountAtomic, payTo } = value;
  if (
    network !== S6_PAYMENT_NETWORK ||
    scheme !== 'exact' ||
    typeof asset !== 'string' ||
    asset.toLowerCase() !== S6_USDC_ASSET.toLowerCase() ||
    amountAtomic !== S6_ITEM_CAP_ATOMIC_USDC ||
    typeof payTo !== 'string' ||
    payTo.toLowerCase() !== S6_PAY_TO.toLowerCase()
  ) {
    return null;
  }
  return Object.freeze({
    network: S6_PAYMENT_NETWORK,
    scheme: 'exact',
    asset: S6_USDC_ASSET,
    amountAtomic: S6_ITEM_CAP_ATOMIC_USDC,
    payTo: S6_PAY_TO,
  });
}

function validatePaymentReply(value: S6PaymentReply): string | null {
  if (!isRecord(value) || !Number.isSafeInteger(value.httpStatus)) return 'payment_reply_invalid';
  if (value.httpStatus !== 200) {
    return value.httpStatus === 500 ? 'http_500' : 'payment_http_status';
  }
  if (value.settlementStatus !== 'confirmed') {
    return value.settlementStatus === 'unknown' ? 'settlement_unknown' : 'settlement_not_confirmed';
  }
  if (value.paymentNetwork !== S6_PAYMENT_NETWORK) return 'settlement_network_mismatch';
  if (value.amountAtomicUsdc !== S6_ITEM_CAP_ATOMIC_USDC) return 'settlement_amount_mismatch';
  if (typeof value.transaction !== 'string' || !isTransactionHash(value.transaction)) {
    return 'settlement_receipt_invalid';
  }
  return null;
}

function validateBaseReceiptEvidence(value: unknown, transactionHash: string): boolean {
  if (
    !isRecord(value) ||
    value.chainId !== S6_BASE_CHAIN_ID ||
    typeof value.transactionHash !== 'string' ||
    value.transactionHash.toLowerCase() !== transactionHash.toLowerCase() ||
    value.status !== '0x1' ||
    !Array.isArray(value.logs)
  ) {
    return false;
  }

  const recipientTopic = '0x' + S6_PAY_TO.slice(2).toLowerCase().padStart(64, '0');
  const transfersToRecipient = value.logs.filter((rawLog) => {
    if (!isRecord(rawLog) || typeof rawLog.address !== 'string' || !Array.isArray(rawLog.topics)) {
      return false;
    }
    const topics = rawLog.topics;
    return (
      rawLog.address.toLowerCase() === S6_USDC_ASSET.toLowerCase() &&
      topics.length === 3 &&
      typeof topics[0] === 'string' &&
      topics[0].toLowerCase() === ERC20_TRANSFER_TOPIC &&
      typeof topics[2] === 'string' &&
      topics[2].toLowerCase() === recipientTopic
    );
  });

  if (transfersToRecipient.length !== 1) return false;
  const transfer = transfersToRecipient[0];
  if (
    !isRecord(transfer) ||
    typeof transfer.data !== 'string' ||
    !/^0x[0-9a-fA-F]{64}$/.test(transfer.data)
  ) {
    return false;
  }
  return BigInt(transfer.data) === BigInt(S6_ITEM_CAP_ATOMIC_USDC);
}

function assertBudgetAvailable(journal: S6Journal): void {
  const attempted = journal.entries.reduce(
    (total, entry) => total + BigInt(entry.amountAtomicUsdc),
    0n
  );
  if (
    journal.entries.length >= S6_PARTICIPANTS.length ||
    attempted + BigInt(S6_ITEM_CAP_ATOMIC_USDC) > BigInt(S6_TOTAL_CAP_ATOMIC_USDC)
  ) {
    throw new S6RunnerError('budget_exhausted');
  }
}

function participantsMatch(value: unknown): boolean {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) return false;
  return sameStrings(value, S6_PARTICIPANTS);
}

function sameStrings(left: unknown, right: readonly string[]): boolean {
  if (!Array.isArray(left) || !left.every((item) => typeof item === 'string')) return false;
  if (left.length !== right.length || new Set(left).size !== left.length) return false;
  const actual = [...left].sort();
  const expected = [...right].sort();
  return actual.every((item, index) => item === expected[index]);
}

function summarize(journal: S6Journal): S6RunSummary {
  const reservedAtomicUsdc = journal.entries.reduce(
    (total, entry) => total + BigInt(entry.amountAtomicUsdc),
    0n
  );
  return {
    completed: true,
    confirmedCount: journal.entries.filter((entry) => entry.status === 'confirmed').length,
    paidAttemptCount: journal.entries.filter((entry) => entry.status !== 'preflight_failed').length,
    reservedAtomicUsdc: reservedAtomicUsdc.toString(),
  };
}

function timestamp(now?: () => Date): string {
  const value = (now ?? (() => new Date()))();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new S6RunnerError('clock_invalid');
  }
  return value.toISOString();
}

async function callWithTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number
): Promise<T> {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(controller.signal),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          controller.abort();
          reject(new S6RunnerError('request_timeout'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function isTransactionHash(value: string): boolean {
  return /^0x[0-9a-fA-F]{64}$/.test(value);
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNodeError(value: unknown): value is NodeJS.ErrnoException {
  return value instanceof Error && 'code' in value && typeof value.code === 'string';
}
