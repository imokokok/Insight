import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { open, lstat, mkdir, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const S6_PAYMENT_NETWORK = 'eip155:8453' as const;
export const S6_REQUEST_CHAIN_ID = 1 as const;
export const S6_USDC_ASSET = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as const;
export const S6_PAY_TO = '0x5fbbbcbf2ade44f5c604e5e55f11945e1addd231' as const;
export const S6_ITEM_CAP_ATOMIC_USDC = '20000' as const;
export const S6_TOTAL_CAP_ATOMIC_USDC = '120000' as const;
export const S6_TIMEOUT_MS = 20_000;

export const S6_PARTICIPANTS = Object.freeze([
  'api3',
  'band',
  'chainlink',
  'dia',
  'reflector',
  'twap',
] as const);

// These six fixed participant checks are the complete S6 plan. The historical
// BTC HTTP 500 is not a case here and must never be replayed by this runner.
export type S6Participant = (typeof S6_PARTICIPANTS)[number];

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
  readonly requestQuote: S6RequestQuote;
  readonly submitSinglePaymentAttempt: S6SubmitSinglePaymentAttempt;
  readonly timeoutMs?: number;
  readonly now?: () => Date;
}

export interface S6RunSummary {
  readonly completed: true;
  readonly confirmedCount: number;
  readonly paidAttemptCount: number;
  readonly reservedAtomicUsdc: string;
}

export interface InitializeS6BaseChecksOptions {
  readonly journalPath: string;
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

export async function runS6BaseChecksFromEnvironment(
  options: Omit<RunS6BaseChecksOptions, 'journalPath' | 'env'>
): Promise<S6RunSummary> {
  return runS6BaseChecks({
    ...options,
    env: process.env,
    journalPath: DEFAULT_JOURNAL_PATH,
  });
}

export async function initializeS6BaseChecks(
  options: InitializeS6BaseChecksOptions
): Promise<S6JournalInitializationSummary> {
  const journalPath = resolve(options.journalPath);
  await mkdir(dirname(journalPath), { recursive: true, mode: 0o700 }).catch(() => {
    throw new S6RunnerError('journal_unavailable');
  });

  const releaseLock = await acquireJournalLock(journalPath);
  try {
    const markerPath = initializationMarkerPath(journalPath);
    let marker = await readInitializationMarker(markerPath);
    let journal = await readJournal(journalPath);

    if (marker === null && journal === null) {
      // This explicit offline step is separate from payment execution. Local
      // state and its digest can both be deleted, edited, or restored together;
      // this is not tamperproof or a cross-device spending ledger.
      marker = {
        schemaVersion: 1,
        status: 'initializing',
        generationId: randomUUID(),
        policyFingerprint: currentPolicyFingerprint(),
        journalSha256: null,
        initializedAt: timestamp(options.now),
      };
      await writeInitializationMarker(markerPath, marker);
      journal = createJournal(marker.generationId);
      await writeJournal(journalPath, journal);
      marker = {
        ...marker,
        status: 'ready',
        journalSha256: journalSha256(journal),
      };
      await writeInitializationMarker(markerPath, marker);
      return { initialized: true, generationId: marker.generationId };
    }

    if (marker?.status === 'initializing') {
      if (
        journal &&
        (journal.generationId !== marker.generationId || journal.entries.length !== 0)
      ) {
        throw new S6RunnerError('journal_initialization_recovery_unsafe');
      }
      if (!journal) {
        journal = createJournal(marker.generationId);
        await writeJournal(journalPath, journal);
      }
      marker = {
        ...marker,
        status: 'ready',
        journalSha256: journalSha256(journal),
      };
      await writeInitializationMarker(markerPath, marker);
      return { initialized: true, generationId: marker.generationId };
    }

    if (marker === null || journal === null) {
      throw new S6RunnerError('journal_state_incomplete');
    }
    validateJournal(journal);
    if (journal.generationId !== marker.generationId) {
      throw new S6RunnerError('journal_generation_mismatch');
    }
    if (marker.journalSha256 !== journalSha256(journal)) {
      throw new S6RunnerError('journal_integrity_failure');
    }
    return { initialized: false, generationId: marker.generationId };
  } finally {
    await releaseLock();
  }
}

export async function runS6BaseChecks(options: RunS6BaseChecksOptions): Promise<S6RunSummary> {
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
    if (marker.journalSha256 !== journalSha256(journal)) {
      throw new S6RunnerError('journal_integrity_failure');
    }

    const unresolved = journal.entries.find((entry) => entry.status !== 'confirmed');
    if (unresolved) throw new S6RunnerError('journal_has_unresolved_attempt');

    if (journal.entries.length === S6_PARTICIPANTS.length) {
      return summarize(journal);
    }

    for (let index = journal.entries.length; index < S6_PARTICIPANTS.length; index += 1) {
      const participant = S6_PARTICIPANTS[index];
      if (!participant) throw new S6RunnerError('invalid_plan');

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
        marker = await appendPreflightFailure(
          journalPath,
          initializationMarkerPath(journalPath),
          journal,
          marker,
          participant,
          options.now
        );
        throw new S6RunnerError('quote_request_failed');
      }

      if (!Number.isSafeInteger(quoteReply.httpStatus) || quoteReply.httpStatus !== 402) {
        marker = await appendPreflightFailure(
          journalPath,
          initializationMarkerPath(journalPath),
          journal,
          marker,
          participant,
          options.now
        );
        throw new S6RunnerError('quote_http_status');
      }

      const quote = normalizeAndValidateQuote(quoteReply.quote);
      if (!quote) {
        marker = await appendPreflightFailure(
          journalPath,
          initializationMarkerPath(journalPath),
          journal,
          marker,
          participant,
          options.now
        );
        throw new S6RunnerError('quote_policy_mismatch');
      }

      assertBudgetAvailable(journal);
      const startedAt = timestamp(options.now);
      const entry: S6JournalEntry = {
        participant,
        amountAtomicUsdc: S6_ITEM_CAP_ATOMIC_USDC,
        status: 'reserved',
        startedAt,
      };
      journal.entries.push(entry);

      // Persist the full item budget before invoking the payment adapter. A
      // crash or timeout after this point consumes the reservation permanently.
      marker = await persistJournalAndMarker(
        journalPath,
        initializationMarkerPath(journalPath),
        journal,
        marker
      );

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
        marker = await finishEntry(
          journalPath,
          initializationMarkerPath(journalPath),
          journal,
          marker,
          entry,
          'unknown',
          'payment_result_unknown',
          options.now
        );
        throw new S6RunnerError('payment_result_unknown');
      }

      const paymentFailure = validatePaymentReply(reply);
      if (paymentFailure) {
        const status = reply.settlementStatus === 'unknown' ? 'unknown' : 'failed';
        marker = await finishEntry(
          journalPath,
          initializationMarkerPath(journalPath),
          journal,
          marker,
          entry,
          status,
          paymentFailure,
          options.now
        );
        throw new S6RunnerError(paymentFailure);
      }

      if (!participantsMatch(reply.participants_after)) {
        marker = await finishEntry(
          journalPath,
          initializationMarkerPath(journalPath),
          journal,
          marker,
          entry,
          'failed',
          'participants_after_mismatch',
          options.now
        );
        throw new S6RunnerError('participants_after_mismatch');
      }

      entry.status = 'confirmed';
      entry.finishedAt = timestamp(options.now);
      entry.transaction = reply.transaction;
      marker = await persistJournalAndMarker(
        journalPath,
        initializationMarkerPath(journalPath),
        journal,
        marker
      );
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

    const paymentAttempt = rawEntry.status !== 'preflight_failed';
    const expectedAmount = paymentAttempt ? S6_ITEM_CAP_ATOMIC_USDC : '0';
    if (rawEntry.amountAtomicUsdc !== expectedAmount) {
      throw new S6RunnerError('journal_invalid');
    }
    if (paymentAttempt) reserved += BigInt(S6_ITEM_CAP_ATOMIC_USDC);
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

async function appendPreflightFailure(
  path: string,
  markerPath: string,
  journal: S6Journal,
  marker: S6InitializationMarker,
  participant: S6Participant,
  now?: () => Date
): Promise<S6InitializationMarker> {
  journal.entries.push({
    participant,
    amountAtomicUsdc: '0',
    status: 'preflight_failed',
    startedAt: timestamp(now),
    finishedAt: timestamp(now),
    failureCode: 'quote_preflight_failed',
  });
  return persistJournalAndMarker(path, markerPath, journal, marker);
}

async function finishEntry(
  path: string,
  markerPath: string,
  journal: S6Journal,
  marker: S6InitializationMarker,
  entry: S6JournalEntry,
  status: 'failed' | 'unknown',
  failureCode: string,
  now?: () => Date
): Promise<S6InitializationMarker> {
  entry.status = status;
  entry.finishedAt = timestamp(now);
  entry.failureCode = failureCode;
  return persistJournalAndMarker(path, markerPath, journal, marker);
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

function assertBudgetAvailable(journal: S6Journal): void {
  const attempted = journal.entries
    .filter((entry) => entry.status !== 'preflight_failed')
    .reduce((total, entry) => total + BigInt(entry.amountAtomicUsdc), 0n);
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
  const reservedAtomicUsdc = journal.entries
    .filter((entry) => entry.status !== 'preflight_failed')
    .reduce((total, entry) => total + BigInt(entry.amountAtomicUsdc), 0n);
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
