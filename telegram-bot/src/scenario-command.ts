import {
  getTelegramPerpVenue,
  TELEGRAM_LENDING_PROTOCOLS,
  type TelegramLendingProtocol,
} from '../../src/lib/telegram/scenario-capabilities.ts';
import {
  TELEGRAM_DEX_PROFILES,
  type TelegramDexProfileId,
} from '../../src/lib/telegram/scenario-profiles.ts';

import type { BotCommand } from './command-parser.ts';

export type TextScenario = 'base_lending' | 'hyperliquid_perps' | 'dex_swap';

export type TextScenarioCommand = {
  scenario: TextScenario;
  request: Record<string, unknown>;
};

/** Historical shorthand pairs kept for backward compatibility. */
const SWAP_PAIR_SHORTCUTS: Record<string, TelegramDexProfileId> = {
  'weth-usdc': 'base-aerodrome-slipstream-weth-usdc-cl100',
  'usdc-usdt': 'base-aerodrome-slipstream-usdc-usdt-cl1',
};

/**
 * Text commands cannot express per-market reference payloads (Morpho market
 * IDs, Euler vault addresses, Solana/HyperL1 asset mints). Those stay in the
 * Mini App form; the plain vault-style protocols are text-admissible.
 */
function isTextCapableLendingProtocol(protocol: TelegramLendingProtocol): boolean {
  return protocol.ref === undefined && protocol.collateralVaultRequiredForBorrow !== true;
}

export function textCapableLendingProtocols(): readonly TelegramLendingProtocol[] {
  return TELEGRAM_LENDING_PROTOCOLS.filter(isTextCapableLendingProtocol);
}

function textCapableLendingProtocol(id: string): TelegramLendingProtocol | null {
  const protocol = TELEGRAM_LENDING_PROTOCOLS.find((entry) => entry.id === id) ?? null;
  return protocol !== null && isTextCapableLendingProtocol(protocol) ? protocol : null;
}

const TEXT_PERP_ASSETS: readonly string[] = getTelegramPerpVenue('hyperliquid-perps-mainnet')
  ?.assets ?? ['BTC', 'ETH'];

/** Bilingual usage block shared by the parser-failure reply and /help. */
export function scenarioCommandUsage(
  command: 'lending' | 'perp' | 'swap',
  locale: 'en' | 'zh'
): string {
  if (command === 'lending') {
    const protocols = textCapableLendingProtocols()
      .map((protocol) => protocol.id)
      .join(', ');
    return locale === 'zh'
      ? `用法：/lending supply|borrow 抵押币 借出币 抵押USD 借出USD [协议id]。协议缺省为 aave-v3-base；可选协议：${protocols}。币种当前支持 WETH/USDC。`
      : `Usage: /lending supply|borrow <collateral> <loan> <collateralUsd> <debtUsd> [protocolId]. Defaults to aave-v3-base; supported protocols: ${protocols}. Symbols support WETH/USDC.`;
  }
  if (command === 'perp') {
    return locale === 'zh'
      ? `用法：/perp long|short 资产 仓位USD 保证金USD。当前支持 Hyperliquid 主网资产：${TEXT_PERP_ASSETS.join(', ')}。`
      : `Usage: /perp long|short <asset> <sizeUsd> <marginUsd>. Hyperliquid mainnet assets: ${TEXT_PERP_ASSETS.join(', ')}.`;
  }
  return locale === 'zh'
    ? '用法：/swap 池 forward|reverse 数量。池可用 Aerodrome 简写 weth-usdc、usdc-usdt，或 /markets 列出的任意池 id；forward 为 token0 换 token1。'
    : 'Usage: /swap <pool> forward|reverse <amount>. Use the Aerodrome shortcuts weth-usdc or usdc-usdt, or any pool id listed by /markets; forward swaps token0 for token1.';
}

/**
 * Parse the bilingual text-command fallback shown when the Mini App form
 * cannot be opened. The resulting request enters the same quoted,
 * confirmed, credited assessment path as Mini App submissions.
 */
export function parseScenarioCommand(command: BotCommand, raw: string): TextScenarioCommand | null {
  const parts = raw.trim().split(/\s+/).filter(Boolean);
  const number = (value: string | undefined) =>
    value && /^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,8})?$/.test(value) ? Number(value) : Number.NaN;
  if (command === 'lending' && (parts.length === 5 || parts.length === 6)) {
    const [action, collateralSymbol, loanSymbol, collateralValue, debtValue, protocolId] = parts;
    if (
      !['supply', 'borrow'].includes(action!.toLowerCase()) ||
      !['WETH', 'USDC'].includes(collateralSymbol!.toUpperCase()) ||
      !['WETH', 'USDC'].includes(loanSymbol!.toUpperCase())
    )
      return null;
    const protocol = protocolId ? textCapableLendingProtocol(protocolId.toLowerCase()) : null;
    if (protocolId && !protocol) return null;
    const resolved = protocol ?? textCapableLendingProtocol('aave-v3-base')!;
    if (resolved.supplyOnly === true && action!.toLowerCase() !== 'supply') return null;
    const collateral = number(collateralValue);
    const debt = number(debtValue);
    if (!Number.isFinite(collateral) || collateral <= 0 || !Number.isFinite(debt) || debt < 0)
      return null;
    return {
      scenario: 'base_lending',
      request: {
        scenario: 'base_lending',
        input: {
          chainId: resolved.chainId,
          protocolId: resolved.id,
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
      !TEXT_PERP_ASSETS.includes(asset!.toUpperCase())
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
    const normalizedPair = pair!.toLowerCase();
    const profileId =
      SWAP_PAIR_SHORTCUTS[normalizedPair] ??
      (Object.hasOwn(TELEGRAM_DEX_PROFILES, normalizedPair)
        ? (normalizedPair as TelegramDexProfileId)
        : null);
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
          executionMode: 'quote_only',
          deadlineUnixSeconds: Math.floor(Date.now() / 1_000) + 10 * 60,
        },
      },
    };
  }
  return null;
}

/**
 * Canonical text command for a previously assessed scenario request, used by
 * the bare-command replay (`/lending` with no args) and the "assess again"
 * result-card button. Returns null for requests that text commands cannot
 * express (market-reference protocols, non-text asset symbols, malformed
 * inputs). Every mapping is round-trip validated through parseScenarioCommand
 * before it is returned, so stored commands are always re-parseable against
 * the current registries.
 */
export function scenarioMemoryCommandText(
  scenario: TextScenario,
  request: Record<string, unknown>
): string | null {
  const input =
    request && typeof request === 'object' && (request as { input?: unknown }).input
      ? (request as { input: Record<string, unknown> }).input
      : null;
  if (!input) return null;
  const command =
    scenario === 'base_lending' ? 'lending' : scenario === 'hyperliquid_perps' ? 'perp' : 'swap';
  let args: string | null = null;
  if (scenario === 'base_lending') {
    if (typeof input.action !== 'string' || typeof input.protocolId !== 'string') return null;
    const { action, protocolId, collateralSymbol, loanSymbol, collateralValueUsd, debtValueUsd } =
      input as Record<string, unknown>;
    if (
      typeof collateralSymbol !== 'string' ||
      typeof loanSymbol !== 'string' ||
      typeof collateralValueUsd !== 'number' ||
      typeof debtValueUsd !== 'number'
    )
      return null;
    const protocolSuffix = protocolId === 'aave-v3-base' ? '' : ` ${protocolId}`;
    args = `${action} ${collateralSymbol} ${loanSymbol} ${collateralValueUsd} ${debtValueUsd}${protocolSuffix}`;
  } else if (scenario === 'hyperliquid_perps') {
    if (
      input.protocolId !== 'hyperliquid-perps-mainnet' ||
      typeof input.action !== 'string' ||
      typeof input.assetSymbol !== 'string' ||
      typeof input.sizeUsd !== 'number' ||
      typeof input.marginValueUsd !== 'number'
    )
      return null;
    const action =
      input.action === 'open_long' ? 'long' : input.action === 'open_short' ? 'short' : null;
    if (!action) return null;
    args = `${action} ${input.assetSymbol} ${input.sizeUsd} ${input.marginValueUsd}`;
  } else {
    if (
      typeof input.profileId !== 'string' ||
      typeof input.direction !== 'string' ||
      typeof input.amountIn !== 'string' ||
      input.executionMode !== 'quote_only'
    )
      return null;
    const direction =
      input.direction === 'token0-to-token1'
        ? 'forward'
        : input.direction === 'token1-to-token0'
          ? 'reverse'
          : null;
    if (!direction) return null;
    const pool =
      Object.entries(SWAP_PAIR_SHORTCUTS).find(([, id]) => id === input.profileId)?.[0] ??
      input.profileId;
    args = `${pool} ${direction} ${input.amountIn}`;
  }
  // Round-trip validation: the canonical text must re-parse to the same input
  // (deadlineUnixSeconds is regenerated by the parser and excluded).
  const reparsed = parseScenarioCommand(command, args);
  if (!reparsed || reparsed.scenario !== scenario) return null;
  const parsedInput = { ...(reparsed.request.input as Record<string, unknown>) };
  const expectedInput = { ...input };
  delete parsedInput.deadlineUnixSeconds;
  delete expectedInput.deadlineUnixSeconds;
  return JSON.stringify(parsedInput) === JSON.stringify(expectedInput)
    ? `/${command} ${args}`
    : null;
}
