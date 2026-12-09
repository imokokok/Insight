import { runS6BaseChecksFromEnvironment } from './s6-base-capped-runner.mts';

type EnvironmentRunOptions = Parameters<typeof runS6BaseChecksFromEnvironment>[0];

export type S6ManagedProductionRunOptions = EnvironmentRunOptions;

/**
 * Managed production library entrypoint. The caller supplies quote/payment
 * adapters; process argv/env are read internally and cannot be overridden here.
 * No workflow, scheduler, or concrete transport adapter is installed here, so
 * this is not a runnable or approved payment flow by itself.
 */
export function runS6BaseCappedProduction(
  options: S6ManagedProductionRunOptions
): ReturnType<typeof runS6BaseChecksFromEnvironment> {
  return runS6BaseChecksFromEnvironment(options);
}
