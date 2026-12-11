import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  initializeS6BaseChecksFromEnvironment,
  runS6BaseChecksFromEnvironment,
  S6RunnerError,
  type S6RunSummary,
  type S6JournalInitializationSummary,
} from './s6-base-capped-runner.internal.mts';

/** Managed production dispatch entrypoint; flags and environment come from process state. */
export function runS6BaseCappedProduction(): Promise<S6RunSummary> {
  return runS6BaseChecksFromEnvironment();
}

/** Managed initializer entrypoint; production gates are enforced by the runner. */
export function initializeS6BaseCappedProduction(): Promise<S6JournalInitializationSummary> {
  return initializeS6BaseChecksFromEnvironment();
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return pathToFileURL(resolve(entry)).href === import.meta.url;
}

function errorCode(error: unknown): string {
  if (error instanceof S6RunnerError) return error.code;
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    /^[a-z0-9_]{1,80}$/.test(error.code)
  ) {
    return error.code;
  }
  return 'unexpected_failure';
}

if (isMainModule()) {
  const initialize = process.argv.includes('--initialize-ledger');
  const command = initialize ? initializeS6BaseCappedProduction() : runS6BaseCappedProduction();
  command
    .then((summary) => {
      process.stdout.write(JSON.stringify(summary) + '\n');
    })
    .catch((error: unknown) => {
      process.stderr.write(`S6 production command stopped: ${errorCode(error)}\n`);
      process.exitCode = 1;
    });
}
