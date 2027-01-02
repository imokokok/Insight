import assert from 'node:assert/strict';
import test from 'node:test';

import {
  TELEGRAM_DEX_PROFILE_IDS,
  TELEGRAM_DEX_PROFILES,
} from '../../src/lib/telegram/scenario-profiles.ts';
import {
  marketCatalogKeyboard,
  marketPickerCommand,
  marketPickerKeyboard,
  marketPickerTitle,
} from '../src/market-pickers.ts';
import { parseScenarioCommand, textCapableLendingProtocols } from '../src/scenario-command.ts';

type Button = { text: string; callback_data?: string; web_app?: { url: string } };

function rows(keyboard: Record<string, unknown>): Button[][] {
  return keyboard.inline_keyboard as Button[][];
}

function buttons(keyboard: Record<string, unknown>): Button[] {
  return rows(keyboard).flat();
}

test('every picker option yields a canonical command that re-parses cleanly', () => {
  const lendingIds = textCapableLendingProtocols().map((protocol) => protocol.id);
  const swapIds = [...TELEGRAM_DEX_PROFILE_IDS];
  const perpIds = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'PEPE', 'HYPE'];

  for (const id of lendingIds) {
    const text = marketPickerCommand('base_lending', id);
    assert.ok(text, `lending picker missing for ${id}`);
    const parsed = parseScenarioCommand('lending', text.slice('/lending '.length));
    assert.equal(parsed?.scenario, 'base_lending');
    assert.equal(parsed?.request.input?.protocolId, id);
    assert.equal(parsed?.request.input?.action, 'supply');
  }
  for (const id of perpIds) {
    const text = marketPickerCommand('hyperliquid_perps', id);
    assert.ok(text, `perp picker missing for ${id}`);
    const parsed = parseScenarioCommand('perp', text.slice('/perp '.length));
    assert.equal(parsed?.request.input?.assetSymbol, id);
    assert.equal(parsed?.request.input?.protocolId, 'hyperliquid-perps-mainnet');
  }
  for (const id of swapIds) {
    const text = marketPickerCommand('dex_swap', id);
    assert.ok(text, `swap picker missing for ${id}`);
    const parsed = parseScenarioCommand('swap', text.slice('/swap '.length));
    assert.equal(parsed?.request.input?.profileId, id);
    assert.equal(parsed?.request.input?.executionMode, 'quote_only');
  }
});

test('picker keyboards stay within the Telegram 64-byte callback limit in both locales', () => {
  for (const locale of ['zh', 'en'] as const) {
    const catalog = marketCatalogKeyboard(locale);
    assert.equal(buttons(catalog).filter((b) => b.callback_data?.startsWith('catalog:')).length, 3);

    for (const scenario of ['base_lending', 'hyperliquid_perps', 'dex_swap'] as const) {
      const keyboard = marketPickerKeyboard(
        scenario,
        locale,
        'https://insight.example/assess?scenario=base_lending'
      );
      assert.ok(marketPickerTitle(scenario, locale).length > 0);
      const pickButtons = buttons(keyboard).filter((b) => b.callback_data?.startsWith('pick:'));
      assert.ok(pickButtons.length > 0);
      for (const button of buttons(keyboard)) {
        if (button.callback_data)
          assert.ok(
            new TextEncoder().encode(button.callback_data).byteLength <= 64,
            `callback_data over 64 bytes: ${button.callback_data}`
          );
      }
      assert.equal(buttons(keyboard).filter((b) => b.web_app).length, 1);
    }
  }
});

test('lending and swap buttons are grouped by chain and network respectively', () => {
  const lending = rows(marketPickerKeyboard('base_lending', 'zh'));
  const protocols = textCapableLendingProtocols();
  for (const row of lending) {
    const chainIds = row
      .map((button) => button.callback_data?.slice('pick:lending:'.length))
      .filter((id): id is string => typeof id === 'string')
      .map((id) => protocols.find((p) => p.id === id)?.chainId);
    assert.equal(new Set(chainIds).size, 1, 'one chain per lending row');
  }

  const swap = rows(marketPickerKeyboard('dex_swap', 'en'));
  for (const row of swap) {
    const networks = row
      .map((button) => button.callback_data?.slice('pick:swap:'.length))
      .filter((id): id is string => typeof id === 'string')
      .map((id) => TELEGRAM_DEX_PROFILES[id as keyof typeof TELEGRAM_DEX_PROFILES]?.network);
    assert.equal(new Set(networks).size, 1, 'one network per swap row');
  }
});

test('picker rejects market-reference protocols and unknown identifiers', () => {
  assert.equal(marketPickerCommand('base_lending', 'morpho-blue-base'), null);
  assert.equal(marketPickerCommand('base_lending', 'nonexistent'), null);
  assert.equal(marketPickerCommand('hyperliquid_perps', 'BONK'), null);
  assert.equal(marketPickerCommand('dex_swap', 'not-a-pool'), null);
});
