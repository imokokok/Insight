/**
 * @fileoverview Position Lifecycle Bundle (24h) — the second non-per-call
 * product, and the first that bundles multiple capability classes.
 *
 * One purchase covers 24 h of lifecycle coverage for ONE (symbol, chain)
 * position subject: 4 bundled guard assessments across any of the position-
 * guard families and one bundled attested execution receipt.
 * This is the roadmap C2 answer to "four separate calls per position".
 *
 * Pricing rationale: four C3 guard assessments and one C4 receipt cost $0.12
 * at current per-call rates. The bundle is $0.10, a modest discount that keeps
 * one purchase and one usage cap for the full lifecycle.
 *
 * Scope note: bundled guard calls are assessment-only. Exact-call decision
 * binding (e.g. the Hyperliquid perp exact-order envelope) stays on the native
 * guard routes; the bundle sells the verdicts that gate entry, management and
 * exit, plus the receipt that records execution.
 */

import { usdToCredits } from './plans';

/** The guard families a bundled assessment may target, chosen per call. */
export const POSITION_LIFECYCLE_GUARD_FAMILIES = [
  'base_perp',
  'hyperliquid_perp',
  'bnb_perp',
  'base_lending',
  'monad_lending',
  'hyperevm_lending',
  'multichain_evm_lending',
  'solana_lending',
  'solana_perp',
] as const;

export type PositionLifecycleGuardFamily = (typeof POSITION_LIFECYCLE_GUARD_FAMILIES)[number];

export const POSITION_LIFECYCLE_PLAN = {
  /** Stable product id used in receipts and catalog copy. */
  id: 'position-lifecycle-24h',
  name: 'Position Lifecycle Bundle (24h)',
  /** Coverage duration per purchase. */
  durationHours: 24,
  /** x402 list price in USD for one lifecycle. */
  priceUsd: 0.1,
  /** Bundled guard assessments across any families (entry, recheck, exit, spare). */
  guardBudget: 4,
  /** Bundled attested execution receipt issuances. */
  receiptBudget: 1,
} as const;

/** Credit cost of one lifecycle for API-key (wallet) buyers. */
export const POSITION_LIFECYCLE_CREDIT_COST: number = usdToCredits(
  POSITION_LIFECYCLE_PLAN.priceUsd
);

/** Exact x402 route that sells the lifecycle (POST). */
export const POSITION_LIFECYCLE_BEGIN_PATH = '/api/v1/safety/position-lifecycle';
