import { performance } from 'node:perf_hooks';

/** Shared request and transaction limits for encrypted archive targets. */
export const ARCHIVE_UPLOAD_LIMITS = Object.freeze({
  batchChunks: 16,
  transactionTimeoutMs: 10_000,
  maxAttempts: 4,
  retryDelaysMs: Object.freeze([50, 150, 400]),
  maxRunMs: 15 * 60_000,
});

export class TransientArchiveTargetError extends Error {
  readonly retryable = true;

  constructor() {
    super('Transient archive target failure');
    this.name = 'TransientArchiveTargetError';
  }
}

export class ArchiveTargetError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ArchiveTargetError';
  }
}

/**
 * Internal retry primitive shared by queue processing and the offline archive
 * test harness. Production archive uploads remain fail-closed until a trusted
 * provider capacity reader and independent evidence verifier are configured.
 */
export async function withBoundedRetry<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  onRetry: () => void,
  options: {
    maxAttempts?: number;
    retryDelaysMs?: readonly number[];
    timeoutMs?: number;
    sleep?: (milliseconds: number) => Promise<void>;
    deadlineAt?: number;
    now?: () => number;
  } = {}
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? ARCHIVE_UPLOAD_LIMITS.maxAttempts;
  const retryDelaysMs = options.retryDelaysMs ?? ARCHIVE_UPLOAD_LIMITS.retryDelaysMs;
  const timeoutMs = options.timeoutMs ?? ARCHIVE_UPLOAD_LIMITS.transactionTimeoutMs;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => performance.now());
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const remainingMs =
      options.deadlineAt === undefined ? Number.POSITIVE_INFINITY : options.deadlineAt - now();
    if (remainingMs <= 0) {
      lastError = timeoutError();
      break;
    }
    const signal = AbortSignal.timeout(Math.max(1, Math.ceil(Math.min(timeoutMs, remainingMs))));
    try {
      return await withAbortDeadline(operation(signal), signal);
    } catch (error) {
      lastError = error;
      if (!isRetryable(error) || attempt === maxAttempts) break;
      const delayMs = retryDelaysMs[attempt - 1] ?? retryDelaysMs.at(-1) ?? 0;
      const afterFailureMs =
        options.deadlineAt === undefined ? Number.POSITIVE_INFINITY : options.deadlineAt - now();
      if (afterFailureMs <= delayMs) {
        lastError = timeoutError();
        break;
      }
      onRetry();
      await sleep(delayMs);
    }
  }
  if (lastError instanceof Error) throw lastError;
  throw new ArchiveTargetError('Bounded target operation failed');
}

async function withAbortDeadline<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw timeoutError();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(timeoutError());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    // This bounds caller waiting only. The operation can remain in flight;
    // an SQL driver must hard-cancel and settle its transaction separately.
    return await Promise.race([operation, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function timeoutError(): Error {
  const error = new Error('Bounded operation exceeded its deadline');
  error.name = 'TimeoutError';
  return error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRetryable(error: unknown): boolean {
  if (error instanceof TransientArchiveTargetError) return true;
  if (!isRecord(error)) return false;
  return error.retryable === true || error.name === 'TimeoutError' || error.name === 'AbortError';
}

export function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
