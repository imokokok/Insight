/** Immutable policy for the capped S6 Base attempt plan. */
export const S6_PAYMENT_NETWORK = 'eip155:8453' as const;
export const S6_PLAN_ID = 'insight-s6-base-capped-v1' as const;
export const S6_REQUEST_CHAIN_ID = 1 as const;
export const S6_BASE_CHAIN_ID = 8453 as const;
export const S6_USDC_ASSET = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as const;
export const S6_PAY_TO = '0x5fbbbcbf2ade44f5c604e5e55f11945e1addd231' as const;
export const S6_ITEM_CAP_ATOMIC_USDC = '20000' as const;
export const S6_TOTAL_CAP_ATOMIC_USDC = '120000' as const;
export const S6_TIMEOUT_MS = 20_000;
export const S6_ATTEMPT_LEDGER_SCHEMA_VERSION = 1 as const;
export const S6_POLICY_FINGERPRINT =
  '14bd21792ff8995dc157b72274cd8f2e21a42b2bdd5d1fc1d5eaf2462d7a6120' as const;

export const S6_PARTICIPANTS = Object.freeze([
  'api3',
  'band',
  'chainlink',
  'dia',
  'reflector',
  'twap',
] as const);

export type S6Participant = (typeof S6_PARTICIPANTS)[number];
export type S6LedgerAttemptStatus = 'reserved' | 'confirmed' | 'failed' | 'unknown';

export interface S6LedgerAttempt {
  readonly participant: S6Participant;
  readonly amountAtomicUsdc: typeof S6_ITEM_CAP_ATOMIC_USDC;
  readonly status: S6LedgerAttemptStatus;
  readonly transaction?: string;
}

export interface S6AttemptLedgerSnapshot {
  readonly planId: typeof S6_PLAN_ID;
  readonly generationId: string;
  readonly policyFingerprint: string;
  readonly attempts: readonly S6LedgerAttempt[];
}

/**
 * This contract describes append-only reservations for a limited runtime token.
 * It does not protect against a database administrator deleting the database,
 * restoring an older backup, or retargeting the configured endpoint.
 */
export interface S6ExternalAttemptLedger {
  readonly contract: 's6-append-only-attempt-ledger-v1';
  readonly providerId: string;
  initializePlan(input: {
    readonly planId: typeof S6_PLAN_ID;
    readonly policyFingerprint: string;
  }): Promise<S6AttemptLedgerSnapshot>;
  readPlan(planId: typeof S6_PLAN_ID): Promise<S6AttemptLedgerSnapshot | null>;
  reserveAttempt(input: {
    readonly planId: typeof S6_PLAN_ID;
    readonly participant: S6Participant;
    readonly amountAtomicUsdc: typeof S6_ITEM_CAP_ATOMIC_USDC;
    readonly totalCapAtomicUsdc: typeof S6_TOTAL_CAP_ATOMIC_USDC;
  }): Promise<S6AttemptLedgerSnapshot>;
  recordAttemptOutcome(input: {
    readonly planId: typeof S6_PLAN_ID;
    readonly participant: S6Participant;
    readonly status: Exclude<S6LedgerAttemptStatus, 'reserved'>;
    readonly transaction?: string;
  }): Promise<S6AttemptLedgerSnapshot>;
}
