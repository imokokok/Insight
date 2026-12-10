import assert from 'node:assert/strict';
import test from 'node:test';

import {
  commandMenu,
  homeKeyboard,
  homeText,
  navigationPage,
  scenarioFormKeyboard,
} from '../src/navigation.ts';

function callbackDataRows(markup: Record<string, unknown>): string[] {
  const rows = markup.inline_keyboard as Array<Array<Record<string, unknown>>>;
  return rows
    .flat()
    .flatMap((button) => (typeof button.callback_data === 'string' ? [button.callback_data] : []));
}

function assertNoDashPunctuation(value: string): void {
  assert.doesNotMatch(value, /[\u2012-\u2015\u2E3A\u2E3B]/u);
}

test('home groups Insight analysis under one entry and keeps account controls separate', () => {
  const text = homeText('en');
  assertNoDashPunctuation(text);
  assertNoDashPunctuation(homeText('zh'));
  assert.match(text, /Insight Market Assistant/);
  assert.match(homeText('zh'), /Insight 市场助手/);
  assert.match(text, /credits/);
  assert.match(text, /prediction-market structure and quotes/i);
  assert.match(homeText('zh'), /预测市场结构与报价/);
  assert.doesNotMatch(text, /authorize|authorization/i);
  const home = homeKeyboard('en');
  assert.deepEqual(callbackDataRows(home), ['product:insight', 'product:account', 'language:zh']);
  assert.deepEqual(
    (home.inline_keyboard as Array<Array<Record<string, unknown>>>)
      .flat()
      .map((button) => button.text),
    ['Start analysis', 'Account & settings', '🌐 中文']
  );
  const localizedHome = homeKeyboard('zh');
  assert.deepEqual(callbackDataRows(localizedHome), [
    'product:insight',
    'product:account',
    'language:en',
  ]);
  assert.equal(
    (localizedHome.inline_keyboard as Array<Array<Record<string, unknown>>>)[0]?.[0]?.text,
    '开始分析'
  );
});

test('analysis menu groups DeFi scenarios and prediction venues under one Insight entry', () => {
  const insight = navigationPage('product:insight', 'en', {
    scenarioAvailability: { base_lending: false, dex_swap: false, hyperliquid_perps: false },
  })!;
  assertNoDashPunctuation(insight.text);
  assert.match(insight.text, /Choose what you want to assess/);
  assert.deepEqual(callbackDataRows(insight.replyMarkup), [
    'scene-unavailable:base_lending',
    'scene-unavailable:dex_swap',
    'scene-unavailable:hyperliquid_perps',
    'scenario:prediction',
    'navigation:home',
  ]);
  const localizedInsight = navigationPage('product:insight', 'zh')!;
  const localizedLabels = (
    localizedInsight.replyMarkup.inline_keyboard as Array<Array<Record<string, unknown>>>
  )
    .flat()
    .map((button) => button.text);
  assert.ok(localizedLabels.includes('预测市场结构'));
  const prediction = navigationPage('scenario:prediction', 'en')!;
  assertNoDashPunctuation(prediction.text);
  assert.match(prediction.text, /structure and quote checks/i);
  assert.match(
    prediction.text,
    /not oracle-risk assessments, outcome forecasts, or settlement determinations/i
  );
  assert.deepEqual(callbackDataRows(prediction.replyMarkup), [
    'market-venue:polymarket',
    'market-venue:kalshi',
    'market-venue:hyperliquid_hip4',
    'product:insight',
  ]);
  assert.match(prediction.text, /venue-declared exclusive groups/);
  const localizedPrediction = navigationPage('scenario:prediction', 'zh')!;
  assertNoDashPunctuation(localizedPrediction.text);
  assert.match(localizedPrediction.text, /市场结构与报价检查/);
  assert.match(localizedPrediction.text, /不构成预言机风险评估、不预测事件结果，也不判定最终结算/);
  const kalshi = navigationPage('venue:kalshi', 'en')!;
  assertNoDashPunctuation(kalshi.text);
  assert.match(kalshi.text, /Kalshi/);
  assert.match(kalshi.text, /structure and quote check/i);
  assert.match(kalshi.text, /not event outcomes/i);
  assert.match(kalshi.text, /\/kalshi <ticker>/);
  assert.deepEqual(callbackDataRows(kalshi.replyMarkup), [
    'scenario:prediction',
    'navigation:home',
  ]);
  const polymarket = navigationPage('venue:polymarket', 'zh')!;
  assert.match(polymarket.text, /市场结构与报价检查/);
  assert.match(polymarket.text, /不预测事件结果/);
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
        'market',
        'hip4',
        'kalshi',
        'multi',
        'evidence',
        'account',
        'link',
        'unlink',
        'usage',
        'status',
        'support',
        'language',
        'privacy',
        'cancel',
      ]
    );
    assert.ok(commands.every(({ description }) => description.length <= 80));
  }
});

test('scenario form buttons open the selected structured form without hiding its URL', () => {
  const keyboard = scenarioFormKeyboard(
    'hyperliquid_perps',
    'https://www.oracleinsight.xyz/telegram/scenarios?scenario=hyperliquid_perps',
    'zh'
  );
  const rows = keyboard.inline_keyboard as Array<Array<Record<string, unknown>>>;

  assert.equal(rows[0]?.[0]?.text, '打开永续合约表单');
  assert.deepEqual(rows[0]?.[0]?.web_app, {
    url: 'https://www.oracleinsight.xyz/telegram/scenarios?scenario=hyperliquid_perps',
  });
  assert.equal(rows[1]?.[0]?.callback_data, 'product:insight');
});
