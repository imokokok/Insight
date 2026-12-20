/** Immutable policy for the capped S6 Base asset-request plan. */
export const S6_PAYMENT_NETWORK = 'eip155:8453' as const;
export const S6_PLAN_ID = 'insight-s6-base-assets-v2' as const;
export const S6_REQUEST_CHAIN_ID = 1 as const;
export const S6_BASE_CHAIN_ID = 8453 as const;
export const S6_USDC_ASSET = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' as const;
export const S6_PAY_TO = '0x5fbbbcbf2ade44f5c604e5e55f11945e1addd231' as const;
export const S6_ITEM_CAP_ATOMIC_USDC = '20000' as const;
export const S6_TOTAL_CAP_ATOMIC_USDC = '120000' as const;
export const S6_TRADE_ACTION = 'swap' as const;
export const S6_TRADE_AMOUNT_USD = 1000 as const;
export const S6_TIMEOUT_MS = 20_000;
export const S6_ATTEMPT_LEDGER_SCHEMA_VERSION = 2 as const;
export const S6_LEGACY_SCHEMA_VERSION = 1 as const;
export const S6_LEGACY_PLAN_ID = 'insight-s6-base-capped-v1' as const;
export const S6_LEGACY_POLICY_FINGERPRINT =
  '14bd21792ff8995dc157b72274cd8f2e21a42b2bdd5d1fc1d5eaf2462d7a6120' as const;
/** Version-1 slot names, consulted only to preserve pre-existing budget use. */
export const S6_LEGACY_PARTICIPANTS = Object.freeze([
  'api3',
  'band',
  'chainlink',
  'dia',
  'reflector',
  'twap',
] as const);

export const S6_ASSETS = Object.freeze(['BTC', 'ETH', 'USDC', 'COMP', 'UNI', 'BNB'] as const);

export const S6_ASSET_REQUESTS = Object.freeze([
  Object.freeze({
    asset: 'BTC',
    requestChainId: S6_REQUEST_CHAIN_ID,
    action: S6_TRADE_ACTION,
    tradeAmountUsd: S6_TRADE_AMOUNT_USD,
    expectedParticipants: Object.freeze([
      'api3',
      'band',
      'chainlink',
      'dia',
      'reflector',
      'twap',
    ] as const),
  }),
  Object.freeze({
    asset: 'ETH',
    requestChainId: S6_REQUEST_CHAIN_ID,
    action: S6_TRADE_ACTION,
    tradeAmountUsd: S6_TRADE_AMOUNT_USD,
    expectedParticipants: Object.freeze([
      'api3',
      'band',
      'chainlink',
      'dia',
      'reflector',
      'twap',
    ] as const),
  }),
  Object.freeze({
    asset: 'USDC',
    requestChainId: S6_REQUEST_CHAIN_ID,
    action: S6_TRADE_ACTION,
    tradeAmountUsd: S6_TRADE_AMOUNT_USD,
    expectedParticipants: Object.freeze([
      'api3',
      'band',
      'chainlink',
      'dia',
      'reflector',
      'twap',
    ] as const),
  }),
  Object.freeze({
    asset: 'COMP',
    requestChainId: S6_REQUEST_CHAIN_ID,
    action: S6_TRADE_ACTION,
    tradeAmountUsd: S6_TRADE_AMOUNT_USD,
    expectedParticipants: Object.freeze(['api3', 'chainlink', 'dia', 'twap'] as const),
  }),
  Object.freeze({
    asset: 'UNI',
    requestChainId: S6_REQUEST_CHAIN_ID,
    action: S6_TRADE_ACTION,
    tradeAmountUsd: S6_TRADE_AMOUNT_USD,
    expectedParticipants: Object.freeze([
      'api3',
      'band',
      'chainlink',
      'dia',
      'reflector',
      'twap',
    ] as const),
  }),
  Object.freeze({
    asset: 'BNB',
    requestChainId: S6_REQUEST_CHAIN_ID,
    action: S6_TRADE_ACTION,
    tradeAmountUsd: S6_TRADE_AMOUNT_USD,
    expectedParticipants: Object.freeze(['band', 'chainlink', 'dia'] as const),
  }),
] as const);

export type S6Asset = (typeof S6_ASSETS)[number];
export type S6Provider = 'api3' | 'band' | 'chainlink' | 'dia' | 'reflector' | 'twap';
export type S6AssetRequest = (typeof S6_ASSET_REQUESTS)[number];
export type S6LedgerAttemptStatus = 'reserved' | 'confirmed' | 'failed' | 'unknown';

export function getS6AssetRequest(asset: string): S6AssetRequest | undefined {
  return S6_ASSET_REQUESTS.find((request) => request.asset === asset);
}

/** Must stay in sync with S6_ASSET_REQUESTS and the immutable SQL constraints. */
export const S6_POLICY_FINGERPRINT =
  'de6cfd27a57dbc033908e1615afa74a7e8a0e453646bb8f1b658205551f08519' as const;

export interface S6LedgerAttempt {
  readonly asset: S6Asset;
  readonly requestChainId: typeof S6_REQUEST_CHAIN_ID;
  readonly expectedParticipants: readonly S6Provider[];
  readonly amountAtomicUsdc: typeof S6_ITEM_CAP_ATOMIC_USDC;
  readonly status: S6LedgerAttemptStatus;
  readonly transaction?: string;
}

export interface S6AttemptLedgerSnapshot {
  readonly planId: typeof S6_PLAN_ID;
  readonly generationId: string;
  readonly policyFingerprint: string;
  /** Immutable aggregate carried forward from any version-1 reservations. */
  readonly legacyReservedAtomicUsdc: string;
  readonly attempts: readonly S6LedgerAttempt[];
}

/**
 * This contract describes append-only reservations for a limited runtime token.
 * It does not protect against a database administrator deleting the database,
 * restoring an older backup, or retargeting the configured endpoint.
 */
export interface S6ExternalAttemptLedger {
  readonly contract: 's6-append-only-asset-attempt-ledger-v2';
  readonly providerId: string;
  initializePlan(input: {
    readonly planId: typeof S6_PLAN_ID;
    readonly policyFingerprint: string;
  }): Promise<S6AttemptLedgerSnapshot>;
  readPlan(planId: typeof S6_PLAN_ID): Promise<S6AttemptLedgerSnapshot | null>;
  reserveAttempt(input: {
    readonly planId: typeof S6_PLAN_ID;
    readonly asset: S6Asset;
    readonly requestChainId: typeof S6_REQUEST_CHAIN_ID;
    readonly expectedParticipants: readonly S6Provider[];
    readonly amountAtomicUsdc: typeof S6_ITEM_CAP_ATOMIC_USDC;
    readonly totalCapAtomicUsdc: typeof S6_TOTAL_CAP_ATOMIC_USDC;
  }): Promise<S6AttemptLedgerSnapshot>;
  recordAttemptOutcome(input: {
    readonly planId: typeof S6_PLAN_ID;
    readonly asset: S6Asset;
    readonly status: Exclude<S6LedgerAttemptStatus, 'reserved'>;
    readonly transaction?: string;
  }): Promise<S6AttemptLedgerSnapshot>;
}
