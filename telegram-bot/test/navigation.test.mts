import assert from 'node:assert/strict';
import test from 'node:test';

import { commandMenu, homeKeyboard, homeText, navigationPage } from '../src/navigation.ts';

function callbackDataRows(markup: Record<string, unknown>): string[] {
  const rows = markup.inline_keyboard as Array<Array<Record<string, unknown>>>;
  return rows
    .flat()
    .flatMap((button) => (typeof button.callback_data === 'string' ? [button.callback_data] : []));
}

function assertNoDashPunctuation(value: string): void {
  assert.doesNotMatch(value, /[\u2012-\u2015\u2E3A\u2E3B]/u);
}

test('home exposes only Insight assessments, prediction markets, and account controls', () => {
  const text = homeText('en');
  assertNoDashPunctuation(text);
  assertNoDashPunctuation(homeText('zh'));
  assert.match(text, /Insight Market Assistant/);
  assert.match(homeText('zh'), /Insight 市场助手/);
  assert.match(text, /credits/);
  assert.doesNotMatch(text, /authorize|authorization/i);
  assert.deepEqual(callbackDataRows(homeKeyboard('en')), [
    'product:insight',
    'scenario:prediction',
    'product:account',
    'language:zh',
  ]);
});

test('Insight scenarios and prediction venues stay within the one product menu', () => {
  const insight = navigationPage('product:insight', 'en', {
    scenarioAvailability: { base_lending: false, dex_swap: false, hyperliquid_perps: false },
  })!;
  assertNoDashPunctuation(insight.text);
  assert.deepEqual(callbackDataRows(insight.replyMarkup), [
    'scene-unavailable:base_lending',
    'scene-unavailable:dex_swap',
    'scene-unavailable:hyperliquid_perps',
    'scenario:prediction',
    'navigation:home',
  ]);
  const prediction = navigationPage('scenario:prediction', 'en')!;
  assertNoDashPunctuation(prediction.text);
  assert.deepEqual(callbackDataRows(prediction.replyMarkup), [
    'venue:polymarket',
    'venue:kalshi',
    'product:insight',
  ]);
  const kalshi = navigationPage('venue:kalshi', 'en')!;
  assertNoDashPunctuation(kalshi.text);
  assert.match(kalshi.text, /Kalshi/);
  assert.match(kalshi.text, /\/kalshi <ticker>/);
  assert.deepEqual(callbackDataRows(kalshi.replyMarkup), [
    'scenario:prediction',
    'navigation:home',
  ]);
});

test('localized BotFather menus do not register action authorization commands', () => {
  for (const locale of ['en', 'zh'] as const) {
    const commands = commandMenu(locale);
    for (const { description } of commands) assertNoDashPunctuation(description);
    assert.deepEqual(
      commands.map(({ command }) => command),
      [
        'start',
        'menu',
        'help',
        'lending',
        'perp',
        'swap',
        'check',
        'kalshi',
        'evidence',
        'account',
        'link',
        'unlink',
        'usage',
        'language',
        'privacy',
        'cancel',
      ]
    );
    assert.ok(commands.every(({ description }) => description.length <= 80));
  }
});
