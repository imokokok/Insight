import {
  TELEGRAM_LENDING_CHAINS,
  TELEGRAM_PERP_VENUES,
} from '../../src/lib/telegram/scenario-capabilities.ts';
import {
  TELEGRAM_DEX_PROFILE_IDS,
  TELEGRAM_DEX_PROFILES,
  type TelegramDexProfileId,
} from '../../src/lib/telegram/scenario-profiles.ts';

import {
  parseScenarioCommand,
  textCapableLendingProtocols,
  type TextScenario,
} from './scenario-command.ts';

import type { TelegramLocale } from './navigation.ts';

/**
 * Button-driven market pickers derived from the same registries as the parser,
 * the Mini App forms, and /markets. A picker never writes state: clicking an
 * option simply yields a canonical text command that flows through the normal
 * quoted, confirmed, credited assessment path.
 */

export type PickerScope = 'catalog' | TextScenario;

const CALLBACK_PREFIX = 'pick:';
const CATALOG_PREFIX = 'catalog:';

type InlineButton = { text: string; callback_data?: string; web_app?: { url: string } };

function inlineKeyboard(rows: InlineButton[][]): Record<string, unknown> {
  return { inline_keyboard: rows };
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const rows: T[][] = [];
  for (let i = 0; i < items.length; i += size) rows.push(items.slice(i, i + size));
  return rows;
}

/** Canonical command text for a picker option, validated through the parser. */
export function marketPickerCommand(scenario: TextScenario, id: string): string | null {
  let args: string | null = null;
  if (scenario === 'base_lending') {
    const protocol = textCapableLendingProtocols().find((entry) => entry.id === id);
    if (!protocol) return null;
    args = `supply WETH USDC 10000 0 ${protocol.id}`;
  } else if (scenario === 'hyperliquid_perps') {
    const asset = TELEGRAM_PERP_VENUES.flatMap((venue) => venue.assets).find(
      (symbol) => symbol === id.toUpperCase()
    );
    if (!asset) return null;
    args = `long ${asset} 1000 500`;
  } else {
    if (!Object.hasOwn(TELEGRAM_DEX_PROFILES, id)) return null;
    args = `${id} forward 0.01`;
  }
  const command =
    scenario === 'base_lending' ? 'lending' : scenario === 'hyperliquid_perps' ? 'perp' : 'swap';
  const parsed = parseScenarioCommand(command, args);
  return parsed && parsed.scenario === scenario ? `/${command} ${args}` : null;
}

function lendingRows(): InlineButton[][] {
  const protocols = textCapableLendingProtocols();
  return TELEGRAM_LENDING_CHAINS.flatMap(([chainId]) => {
    const options: InlineButton[] = protocols
      .filter((protocol) => protocol.chainId === chainId)
      .map((protocol) => ({
        text: protocol.label,
        callback_data: `${CALLBACK_PREFIX}lending:${protocol.id}`,
      }));
    return chunk(options, 2);
  });
}

function perpRows(): InlineButton[][] {
  const options: InlineButton[] = TELEGRAM_PERP_VENUES.flatMap((venue) =>
    venue.assets.map((asset) => ({
      text: asset,
      callback_data: `${CALLBACK_PREFIX}perp:${asset}`,
    }))
  );
  return chunk(options, 4);
}

function swapRows(): InlineButton[][] {
  const byNetwork = new Map<string, InlineButton[]>();
  for (const id of TELEGRAM_DEX_PROFILE_IDS) {
    const profile = TELEGRAM_DEX_PROFILES[id as TelegramDexProfileId];
    const options = byNetwork.get(profile.network) ?? [];
    options.push({
      text: profile.label,
      callback_data: `${CALLBACK_PREFIX}swap:${id}`,
    });
    byNetwork.set(profile.network, options);
  }
  return Array.from(byNetwork.values()).flatMap((options) => chunk(options, 2));
}

/** Three-scene entry point shown with the full textual /markets directory. */
export function marketCatalogKeyboard(locale: TelegramLocale): Record<string, unknown> {
  return inlineKeyboard([
    [
      {
        text: locale === 'zh' ? '借贷市场' : 'Lending markets',
        callback_data: `${CATALOG_PREFIX}lending`,
      },
    ],
    [
      {
        text: locale === 'zh' ? '永续资产' : 'Perpetual assets',
        callback_data: `${CATALOG_PREFIX}perp`,
      },
    ],
    [
      {
        text: locale === 'zh' ? 'DEX 兑换池' : 'DEX pools',
        callback_data: `${CATALOG_PREFIX}swap`,
      },
    ],
    [{ text: locale === 'zh' ? '返回首页' : 'Home', callback_data: 'navigation:home' }],
  ]);
}

/** Grouped market buttons for one scene, plus an optional form shortcut. */
export function marketPickerKeyboard(
  scenario: TextScenario,
  locale: TelegramLocale,
  formUrl?: string | null
): Record<string, unknown> {
  const rows =
    scenario === 'base_lending'
      ? lendingRows()
      : scenario === 'hyperliquid_perps'
        ? perpRows()
        : swapRows();
  const footer: InlineButton[] = [
    {
      text: locale === 'zh' ? '市场目录' : 'Market catalog',
      callback_data: `${CATALOG_PREFIX}home`,
    },
  ];
  if (formUrl) {
    const url = new URL(formUrl);
    url.searchParams.set('tgLaunch', 'keyboard');
    footer.push({
      text: locale === 'zh' ? '打开表单' : 'Open form',
      web_app: { url: url.toString() },
    });
  }
  return inlineKeyboard([...rows, footer]);
}

export function marketPickerTitle(scenario: TextScenario, locale: TelegramLocale): string {
  if (scenario === 'base_lending')
    return locale === 'zh'
      ? '选择借贷协议，将生成可核对与手改的确认卡：'
      : 'Choose a lending protocol to open a reviewable, editable confirmation card:';
  if (scenario === 'hyperliquid_perps')
    return locale === 'zh'
      ? '选择永续资产，将生成可核对与手改的确认卡：'
      : 'Choose a perpetual asset to open a reviewable, editable confirmation card:';
  return locale === 'zh'
    ? '选择 DEX 兑换池，将生成可核对与手改的确认卡：'
    : 'Choose a DEX pool to open a reviewable, editable confirmation card:';
}
