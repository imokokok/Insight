import { SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID } from '../../src/lib/perps/synthetixMainnetConstants.ts';
import {
  TELEGRAM_LENDING_CHAINS,
  getTelegramLendingProtocol,
  getTelegramPerpVenue,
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

export function perpetualPresentation(input: Record<string, unknown>, locale: 'en' | 'zh') {
  const protocolId = String(input.protocolId ?? 'unknown');
  const symbol = String(input.assetSymbol ?? 'unknown').toUpperCase();
  if (protocolId === 'hyperliquid-hip3-perps-mainnet') {
    const dex = String(input.dex ?? 'unknown');
    return {
      venue: `Hyperliquid HIP-3 · ${dex.toUpperCase()}`,
      market: `${dex.toLowerCase()}:${symbol}-PERP`,
    };
  }
  if (protocolId === SYNTHETIX_MAINNET_PERPS_PROTOCOL_ID) {
    return {
      venue:
        locale === 'zh'
          ? 'Synthetix Exchange · Ethereum 主网'
          : 'Synthetix Exchange · Ethereum Mainnet',
      market: `${symbol}-USDT`,
    };
  }
  const label = getTelegramPerpVenue(protocolId)?.label ?? protocolId;
  return {
    venue: locale === 'zh' ? label.replace(' · Mainnet', ' · 主网') : label,
    market: locale === 'zh' ? `${symbol} 永续` : `${symbol} perpetual`,
  };
}
