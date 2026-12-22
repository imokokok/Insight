import {
  TELEGRAM_LENDING_CHAINS,
  getTelegramLendingProtocol,
} from '../../src/lib/telegram/scenario-capabilities.ts';

export function lendingPresentation(chainId: unknown, protocolId: unknown) {
  const protocol = typeof protocolId === 'string' ? getTelegramLendingProtocol(protocolId) : null;
  const chain =
    protocolId === 'hypercore-earn'
      ? 'Hyperliquid L1'
      : (TELEGRAM_LENDING_CHAINS.find(([id]) => id === chainId)?.[1] ??
        `Chain ${String(chainId ?? 'unknown')}`);
  return {
    chain,
    protocol: protocol?.label.split(' · ')[0] ?? `Protocol ${String(protocolId ?? 'unknown')}`,
  };
}

export function dexDirectionPresentation(
  profile: { token0: string; token1: string } | null,
  direction: unknown
): { source: string; destination: string } | null {
  if (!profile) return null;
  if (direction === 'token0-to-token1')
    return { source: profile.token0, destination: profile.token1 };
  if (direction === 'token1-to-token0')
    return { source: profile.token1, destination: profile.token0 };
  return null;
}
