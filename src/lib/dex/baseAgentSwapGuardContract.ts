import { keccak256, toBytes, type Hex } from 'viem';

import { canonicalJsonString } from '@/lib/utils/canonicalJson';

import type { BaseAgentSwapGuardResult } from './baseAgentSwapGuard';

export const BASE_AGENT_SWAP_GUARD_SCHEMA = 'insight.base-agent-swap-guard.v1' as const;

/** Compute the portable integrity hash for a guard result without its hash field. */
export function baseAgentSwapGuardDecisionHash(
  value: Omit<BaseAgentSwapGuardResult, 'decisionHash'>
): Hex {
  return keccak256(toBytes(canonicalJsonString(value)));
}
