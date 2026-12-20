import { rm } from 'node:fs/promises';

export type ArchiveCleanupFailure = Readonly<{
  path: string;
  error: unknown;
  mayContainResidualData: boolean;
}>;

export type ArchivePathRemover = (path: string) => Promise<void>;

export class ArchiveCleanupError extends Error {
  readonly cleanupFailures: readonly ArchiveCleanupFailure[];
  readonly operationError: unknown;
  readonly residualPaths: readonly string[];

  constructor(
    operation: string,
    operationError: unknown,
    cleanupFailures: readonly ArchiveCleanupFailure[]
  ) {
    const localResiduals = cleanupFailures
      .filter((failure) => failure.mayContainResidualData)
      .map((failure) => failure.path);
    const priorResiduals =
      operationError instanceof ArchiveCleanupError ? operationError.residualPaths : [];
    const residualPaths = [...new Set([...priorResiduals, ...localResiduals])];
    const primaryMessage = operationError instanceof Error ? operationError.message : undefined;
    const residueMessage =
      residualPaths.length > 0 ? `; possible residual data at ${residualPaths.join(', ')}` : '';
    const primaryMessageSuffix = primaryMessage ? `; operation error: ${primaryMessage}` : '';
    super(`${operation} cleanup failed${residueMessage}${primaryMessageSuffix}`, {
      cause: operationError ?? cleanupFailures[0]?.error,
    });
    this.name = 'ArchiveCleanupError';
    this.cleanupFailures = Object.freeze([...cleanupFailures]);
    this.operationError = operationError;
    this.residualPaths = Object.freeze(residualPaths);
  }
}

/** Collect removal failures instead of hiding them behind the primary failure. */
export async function collectArchiveCleanupFailures(
  paths: readonly string[],
  removePath: ArchivePathRemover = defaultRemovePath
): Promise<readonly ArchiveCleanupFailure[]> {
  const failures: ArchiveCleanupFailure[] = [];
  for (const path of [...new Set(paths)]) {
    try {
      await removePath(path);
    } catch (error) {
      failures.push(Object.freeze({ path, error, mayContainResidualData: true }));
    }
  }
  return Object.freeze(failures);
}

export function throwForArchiveCleanupFailures(
  operation: string,
  operationError: unknown,
  cleanupFailures: readonly ArchiveCleanupFailure[]
): void {
  if (cleanupFailures.length > 0) {
    throw new ArchiveCleanupError(operation, operationError, cleanupFailures);
  }
}

async function defaultRemovePath(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
}
