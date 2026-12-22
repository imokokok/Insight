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

export function dexSlippagePresentation(
  input: Record<string, unknown>,
  guarded: boolean,
  locale: 'en' | 'zh'
): string {
  const bps = input.maxSlippageBps;
  const hasBps = typeof bps === 'number' && Number.isFinite(bps);
  if (!guarded) {
    if (input.profileId === 'solana-jupiter-sol-usdc' && hasBps) {
      return locale === 'zh'
        ? `报价滑点参数：${bps} 基点（仅用于 Jupiter 报价）`
        : `Quote slippage: ${bps} bps (Jupiter quote only)`;
    }
    return locale === 'zh'
      ? '最大滑点：仅报价，不适用'
      : 'Maximum slippage: not applicable to quote-only mode';
  }
  if (!hasBps) return locale === 'zh' ? '最大滑点：未设置' : 'Maximum slippage: not set';
  return locale === 'zh' ? `最大滑点：${bps} 基点` : `Maximum slippage: ${bps} bps`;
}
