import assert from 'node:assert/strict';
import test from 'node:test';

import { TELEGRAM_LENDING_PROTOCOL_IDS } from '../../src/lib/telegram/scenario-capabilities.ts';
import { TELEGRAM_DEX_PROFILE_IDS } from '../../src/lib/telegram/scenario-profiles.ts';
import { marketCatalogMessage } from '../src/market-catalog.ts';

test('market catalog covers every shared registry entry in both locales', () => {
  for (const locale of ['zh', 'en'] as const) {
    const message = marketCatalogMessage(locale);
    assert.ok(message.length > 0);
    assert.ok(message.length <= 4096, `catalog for ${locale} must fit one Telegram message`);
    for (const protocolId of TELEGRAM_LENDING_PROTOCOL_IDS) {
      assert.ok(message.includes(protocolId), `${locale} catalog missing ${protocolId}`);
    }
    for (const profileId of TELEGRAM_DEX_PROFILE_IDS) {
      assert.ok(message.includes(profileId), `${locale} catalog missing ${profileId}`);
    }
  }
});

test('market catalog flags market-reference protocols in both locales', () => {
  assert.ok(marketCatalogMessage('zh').includes('*'));
  assert.ok(marketCatalogMessage('zh').includes('需市场引用参数'));
  assert.ok(marketCatalogMessage('en').includes('*'));
  assert.ok(marketCatalogMessage('en').includes('Market reference required'));
});
