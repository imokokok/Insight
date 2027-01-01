import {
  TELEGRAM_LENDING_CHAINS,
  TELEGRAM_LENDING_PROTOCOLS,
  TELEGRAM_PERP_VENUES,
} from '../../src/lib/telegram/scenario-capabilities.ts';
import {
  TELEGRAM_DEX_PROFILE_IDS,
  TELEGRAM_DEX_PROFILES,
} from '../../src/lib/telegram/scenario-profiles.ts';

import type { TelegramLocale } from './navigation.ts';

/**
 * Read-only catalog of every reviewed market the Telegram bot can assess,
 * derived from the same registries the Mini App, parser, and assessment API
 * share. No allowlist logic lives here; it only formats the shared state.
 */
export function marketCatalogMessage(locale: TelegramLocale): string {
  if (locale === 'zh') {
    const lendingByChain = TELEGRAM_LENDING_CHAINS.map(([chainId, chainLabel]) => {
      const protocols = TELEGRAM_LENDING_PROTOCOLS.filter(
        (protocol) => protocol.chainId === chainId
      );
      if (protocols.length === 0) return null;
      const items = protocols
        .map((protocol) =>
          protocol.ref === undefined
            ? `${protocol.label}（${protocol.id}）`
            : `${protocol.label}（${protocol.id}*）`
        )
        .join('、');
      return `${chainLabel}：${items}`;
    }).filter((line): line is string => line !== null);
    const perps = TELEGRAM_PERP_VENUES.map(
      (venue) => `${venue.label}：${venue.assets.join('、')}`
    ).join('\n');
    const swaps = TELEGRAM_DEX_PROFILE_IDS.map((id) => {
      const profile = TELEGRAM_DEX_PROFILES[id];
      return `${profile.label}（${id}）`;
    }).join('\n');
    return [
      '已审核市场目录（评估命令与表单共用同一注册表）：',
      '',
      '借贷：',
      ...lendingByChain,
      '',
      '永续：',
      perps,
      '',
      'DEX 兑换池：',
      swaps,
      '',
      '* 需市场引用参数（Morpho、Euler、Fluid、Jupiter 等），请在场景表单内选择；文本命令支持其余协议，见 /lending、/perp、/swap 用法。',
    ].join('\n');
  }
  const lendingByChain = TELEGRAM_LENDING_CHAINS.map(([chainId, chainLabel]) => {
    const protocols = TELEGRAM_LENDING_PROTOCOLS.filter((protocol) => protocol.chainId === chainId);
    if (protocols.length === 0) return null;
    const items = protocols
      .map((protocol) =>
        protocol.ref === undefined
          ? `${protocol.label} (${protocol.id})`
          : `${protocol.label} (${protocol.id}*)`
      )
      .join(', ');
    return `${chainLabel}: ${items}`;
  }).filter((line): line is string => line !== null);
  const perps = TELEGRAM_PERP_VENUES.map(
    (venue) => `${venue.label}: ${venue.assets.join(', ')}`
  ).join('\n');
  const swaps = TELEGRAM_DEX_PROFILE_IDS.map((id) => {
    const profile = TELEGRAM_DEX_PROFILES[id];
    return `${profile.label} (${id})`;
  }).join('\n');
  return [
    'Reviewed market catalog (the assessment commands and the forms share one registry):',
    '',
    'Lending:',
    ...lendingByChain,
    '',
    'Perpetuals:',
    perps,
    '',
    'DEX pools:',
    swaps,
    '',
    '* Market reference required (Morpho, Euler, Fluid, Jupiter, and similar); select it inside the scenario forms. Text commands cover the remaining protocols. See /lending, /perp, and /swap for usage.',
  ].join('\n');
}
