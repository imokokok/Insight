import type { BotCommand } from './command-parser.ts';

export type TextScenario = 'base_lending' | 'hyperliquid_perps' | 'dex_swap';

export type TextScenarioCommand = {
  scenario: TextScenario;
  request: Record<string, unknown>;
};

/**
 * Parse the bilingual text-command fallback shown when the Mini App form
 * cannot be opened. The resulting request enters the same quoted,
 * confirmed, credited assessment path as Mini App submissions.
 */
export function parseScenarioCommand(command: BotCommand, raw: string): TextScenarioCommand | null {
  const parts = raw.trim().split(/\s+/).filter(Boolean);
  const number = (value: string | undefined) =>
    value && /^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,8})?$/.test(value) ? Number(value) : Number.NaN;
  if (command === 'lending' && parts.length === 5) {
    const [action, collateralSymbol, loanSymbol, collateralValue, debtValue] = parts;
    if (
      !['supply', 'borrow'].includes(action!.toLowerCase()) ||
      !['WETH', 'USDC'].includes(collateralSymbol!.toUpperCase()) ||
      !['WETH', 'USDC'].includes(loanSymbol!.toUpperCase())
    )
      return null;
    const collateral = number(collateralValue);
    const debt = number(debtValue);
    if (!Number.isFinite(collateral) || collateral <= 0 || !Number.isFinite(debt) || debt < 0)
      return null;
    return {
      scenario: 'base_lending',
      request: {
        scenario: 'base_lending',
        input: {
          chainId: 8453,
          protocolId: 'aave-v3-base',
          action: action!.toLowerCase(),
          collateralSymbol: collateralSymbol!.toUpperCase(),
          loanSymbol: loanSymbol!.toUpperCase(),
          collateralValueUsd: collateral,
          debtValueUsd: debt,
        },
      },
    };
  }
  if (command === 'perp' && parts.length === 4) {
    const [action, asset, size, margin] = parts;
    if (
      !['long', 'short'].includes(action!.toLowerCase()) ||
      !['BTC', 'ETH'].includes(asset!.toUpperCase())
    )
      return null;
    const sizeUsd = number(size);
    const marginValueUsd = number(margin);
    if (
      !Number.isFinite(sizeUsd) ||
      sizeUsd <= 0 ||
      !Number.isFinite(marginValueUsd) ||
      marginValueUsd <= 0
    )
      return null;
    return {
      scenario: 'hyperliquid_perps',
      request: {
        scenario: 'hyperliquid_perps',
        input: {
          protocolId: 'hyperliquid-perps-mainnet',
          action: action!.toLowerCase() === 'long' ? 'open_long' : 'open_short',
          assetSymbol: asset!.toUpperCase(),
          marginAssetSymbol: 'USDC',
          sizeUsd,
          marginValueUsd,
        },
      },
    };
  }
  if (command === 'swap' && parts.length === 3) {
    const [pair, direction, amountIn] = parts;
    const profileId =
      pair!.toLowerCase() === 'weth-usdc'
        ? 'base-aerodrome-slipstream-weth-usdc-cl100'
        : pair!.toLowerCase() === 'usdc-usdt'
          ? 'base-aerodrome-slipstream-usdc-usdt-cl1'
          : null;
    if (
      !profileId ||
      !['forward', 'reverse'].includes(direction!.toLowerCase()) ||
      !/^(?:0\.(?:0*[1-9][0-9]*)|[1-9][0-9]*(?:\.[0-9]+)?)$/.test(amountIn!)
    )
      return null;
    return {
      scenario: 'dex_swap',
      request: {
        scenario: 'dex_swap',
        input: {
          profileId,
          direction:
            direction!.toLowerCase() === 'forward' ? 'token0-to-token1' : 'token1-to-token0',
          amountIn,
          maxSlippageBps: 50,
          executionMode: 'quote_only',
          deadlineUnixSeconds: Math.floor(Date.now() / 1_000) + 10 * 60,
        },
      },
    };
  }
  return null;
}
