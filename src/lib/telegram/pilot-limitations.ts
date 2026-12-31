/**
 * Pure-text limitation copy for the pinned lending pilots. Kept dependency-free
 * so the wording can be tested and reviewed without touching the collectors.
 */

import type { PerpEvidenceStatus } from '@/lib/perps/perpEvidence';

export type PerpCandidateSelection =
  | { kind: 'lighter'; marketId: number; expectedAsset: 'BTC' | 'ETH' }
  | { kind: 'hyperliquid'; asset: string }
  | { kind: 'aster'; asset: string }
  | { kind: 'xyz'; asset: string };

export function aavePilotLimitations(
  protocolId: string,
  pilotState: 'unavailable' | 'replay_incomplete' | 'verified'
): string[] {
  if (protocolId !== 'aave-v3-ethereum' && protocolId !== 'aave-v3-base') return [];
  if (pilotState === 'unavailable') {
    return [
      'The pinned Aave WETH/USDC pilot read or replay was unavailable for this assessment; only the regular guard fallback was used. No pinned pilot source evidence is included, so the ALLOW evidence gate remains unmet. The entered USD position values remain user-declared and are not read from a wallet.',
    ];
  }
  if (pilotState === 'replay_incomplete') {
    return [
      'The pinned Aave WETH/USDC source reads were collected, but one or more reserve/oracle replays or independent benchmark price checks did not pass. Those pilot values were excluded from the guard risk inputs; the regular guard fallback was used, and the ALLOW evidence gate remains unmet. The entered USD position values remain user-declared and are not read from a wallet.',
    ];
  }
  if (protocolId === 'aave-v3-base') {
    return [
      'This pilot is limited to Aave V3 Base WETH collateral and USDC debt. Reserve settings, Aave oracle source identities, feed descriptions, update times, feed decimals, and USD base-unit prices are replayed at a pinned block. Each price is checked against a fresh independent benchmark: the RedStone primary-production median backed by at least three distinct authorized signatures, or, when that family is unavailable, the reviewed Coinbase Exchange ticker fallback bound to the same chain and asset identity. Deviations above the 0.5% WETH or 0.25% USDC thresholds block ALLOW. Those thresholds match the Aave reserve-overview snapshot dated 2026-12-18 and are not separately read from chain state. The entered USD position values remain user-declared and are not read from a wallet.',
    ];
  }
  return [
    'This pilot is limited to Aave V3 Ethereum WETH collateral and USDC debt. Reserve settings, Aave oracle source identities, feed descriptions, update times, feed decimals, and USD base-unit prices are replayed at a pinned block. Each price is checked against a fresh independent benchmark: the RedStone primary-production median backed by at least three distinct authorized signatures, or, when that family is unavailable, the reviewed Coinbase Exchange ticker fallback bound to the same chain and asset identity. Deviations above the 0.5% WETH or 0.25% USDC thresholds block ALLOW. Those thresholds match the Aave reserve-overview snapshot dated 2026-12-18 and are not separately read from chain state. The entered USD position values remain user-declared and are not read from a wallet.',
  ];
}

export function sparkPilotLimitations(
  protocolId: string,
  pilotState: 'unavailable' | 'replay_incomplete' | 'verified'
): string[] {
  if (protocolId !== 'spark-lend-ethereum') return [];
  if (pilotState === 'unavailable') {
    return [
      'The pinned SparkLend WETH/USDC read or replay was unavailable; the standard guard fallback was used and the ALLOW evidence gate remains unmet. Spark USDC uses a fixed 1.00 source without an update timestamp, so a fresh independent Coinbase USDC-USD check is required. USD scenario values remain user-declared.',
    ];
  }
  if (pilotState === 'replay_incomplete') {
    return [
      'SparkLend chain reads were collected, but one or more reserve/oracle replays or fresh independent Coinbase benchmark checks did not pass. Those pilot values were excluded from guard risk inputs; the standard guard fallback was used and the ALLOW evidence gate remains unmet. USD scenario values remain user-declared.',
    ];
  }
  return [
    'This SparkLend adapter is limited to Ethereum WETH collateral and USDC debt. WETH Aggor answers, source quorum, and on-chain age threshold are replayed at a pinned block with a stricter one-hour Insight freshness cap. USDC uses a fixed 1.00 source with no feed timestamp, so a fresh Coinbase USDC-USD trade window is mandatory. WETH is benchmarked against Coinbase ETH-USD through the canonical WETH9 1:1 wrapper. The 0.5% WETH and 0.25% USDC deviation bounds are Insight policy, not Spark reserve parameters. Entered USD position values remain user-declared.',
  ];
}

export function candidateLimitations(
  selection: PerpCandidateSelection,
  status: PerpEvidenceStatus
): string[] {
  const hypeNote =
    selection.kind !== 'lighter' && selection.asset === 'HYPE'
      ? 'HYPE opens only with a fresh independent CoinGecko HYPE-USD reference; a missing, stale or venue-circular reference cannot support ALLOW. '
      : '';
  const xyzNote =
    selection.kind === 'xyz'
      ? 'xyz HIP-3 macro markets open only with a fresh independent public benchmark (CNBC index bar or front-month futures quote) and, for commodities, an exchange holiday calendar covering the local date; missing, stale, closed-session or conflicting references fail closed. '
      : '';
  const failureNote =
    status === 'VERIFIED'
      ? ''
      : `The perps adapter reported ${status}; critical inputs failed closed and ALLOW is withheld. `;
  return [
    `${hypeNote}${xyzNote}${failureNote}These candidate observations pass the evidence gate only when every verified row maps to a registered identity-bound replay adapter that replays successfully; unregistered families remain evidence-v3 SOURCE_REPORTED and the Telegram evidence gate downgrades ALLOW to CAUTION and escalates unavailable/stale/conflicting sources.`,
    'Variational, THORChain and HyperCore remain outside this perp allowlist.',
    'Size and margin are caller-declared, and this assessment does not construct, authorize or submit an order.',
  ];
}
