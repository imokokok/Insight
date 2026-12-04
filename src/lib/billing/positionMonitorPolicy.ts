/**
 * Internal signal-monitoring limits embedded in a Position Lifecycle.
 *
 * These values constrain polls inside the lifecycle entitlement only. The
 * platform no longer sells or exposes standalone monitored windows.
 */
export const POSITION_MONITOR_POLICY = {
  /** Maximum monitor polls covered by one lifecycle. */
  pollCap: 48,
  /** Minimum seconds between polls for the same lifecycle. */
  minPollIntervalSeconds: 1800,
} as const;
