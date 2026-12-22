import assert from 'node:assert/strict';
import test from 'node:test';

import {
  accountKeyboard,
  commandMenu,
  homeKeyboard,
  homeText,
  isResolvedNavigationCallback,
  navigationPage,
  scenarioFailureKeyboard,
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

test('home exposes four equally prominent scenario entries and keeps account controls separate', () => {
  const text = homeText('en');
  assertNoDashPunctuation(text);
  assertNoDashPunctuation(homeText('zh'));
  assert.match(text, /Insight Market Assistant/);
  assert.match(homeText('zh'), /Insight 市场助手/);
  assert.match(text, /credits/);
  assert.match(text, /Choose an assessment/);
  assert.doesNotMatch(text, /authorize|authorization/i);
  const home = homeKeyboard('en');
  const homeRows = home.inline_keyboard as Array<Array<Record<string, unknown>>>;
  assert.deepEqual(callbackDataRows(home), [
    'scene:base_lending',
    'scene:hyperliquid_perps',
    'scene:dex_swap',
    'scenario:prediction',
    'product:account',
    'language:zh',
  ]);
  assert.deepEqual(
    homeRows.slice(0, 2).map((row) => row.length),
    [2, 2]
  );
  assert.deepEqual(
    homeRows
      .slice(0, 2)
      .flat()
      .map((button) => button.text),
    ['Lending risk', 'Perpetuals', 'DEX swaps', 'Prediction markets · Beta']
  );
  const localizedHome = homeKeyboard('zh');
  assert.deepEqual(callbackDataRows(localizedHome), [
    'scene:base_lending',
    'scene:hyperliquid_perps',
    'scene:dex_swap',
    'scenario:prediction',
    'product:account',
    'language:en',
  ]);
  assert.equal(
    (localizedHome.inline_keyboard as Array<Array<Record<string, unknown>>>)[0]?.[0]?.text,
    '借贷风险'
  );
});

test('each direct home scenario opens its own scope-led entry', () => {
  const urls = {
    base_lending: 'https://www.oracleinsight.xyz/telegram?scenario=base_lending',
    hyperliquid_perps: 'https://www.oracleinsight.xyz/telegram?scenario=hyperliquid_perps',
    dex_swap: 'https://www.oracleinsight.xyz/telegram?scenario=dex_swap',
  };
  for (const [scenario, callback] of [
    ['base_lending', 'scene:base_lending'],
    ['hyperliquid_perps', 'scene:hyperliquid_perps'],
    ['dex_swap', 'scene:dex_swap'],
  ] as const) {
    const page = navigationPage(callback, 'en', { scenarioUrls: urls })!;
    assert.match(page.text, /assessment|check/i);
    assert.match(page.text, /form button below the input/i);
    const rows = page.replyMarkup.keyboard as Array<Array<Record<string, unknown>>>;
    const webApp = rows[0]?.[0]?.web_app as { url?: string } | undefined;
    assert.ok(webApp?.url);
    const formUrl = new URL(webApp.url);
    assert.equal(formUrl.searchParams.get('scenario'), scenario);
    assert.equal(formUrl.searchParams.get('tgLaunch'), 'keyboard');
    assert.equal(rows.length, 2);
    assert.equal(rows[0]?.length, 1);
    assert.equal(rows[1]?.[0]?.text, 'Back to scenarios');
    assert.equal(page.replyMarkup.one_time_keyboard, true);
    assert.equal('inline_keyboard' in page.replyMarkup, false);
  }
  const prediction = navigationPage('scenario:prediction', 'zh')!;
  assert.match(prediction.text, /市场结构与报价检查/);
  assert.match(prediction.text, /Limited Beta/);
  assert.equal(callbackDataRows(prediction.replyMarkup).at(-1), 'navigation:home');
  const unavailable = navigationPage('scene:dex_swap', 'zh')!;
  assert.match(unavailable.text, /暂不可用/);
  assert.deepEqual(callbackDataRows(unavailable.replyMarkup), ['navigation:home']);
});

test('account settings expose assessment history and optional reminder controls', () => {
  const keyboard = accountKeyboard('zh');
  const callbacks = callbackDataRows(keyboard);
  assert.ok(callbacks.includes('account:history'));
  assert.ok(callbacks.includes('account:reminders'));
  assert.equal(
    (keyboard.inline_keyboard as Array<Array<Record<string, unknown>>>)[2]?.[0]?.text,
    '评估历史'
  );
});

test('scenario failures offer a retry only after billing is confirmed safe', () => {
  const retry = scenarioFailureKeyboard('dex_swap', 'zh', true);
  assert.deepEqual(callbackDataRows(retry), [
    'scene:dex_swap',
    'account:status',
    'navigation:home',
  ]);
  const retryRows = retry.inline_keyboard as Array<Array<Record<string, unknown>>>;
  assert.equal(retryRows[0]?.[0]?.text, '重新打开 DEX 表单');
  assert.ok(
    retryRows
      .flat()
      .some((button) => button.url === 'https://www.oracleinsight.xyz/contact?source=telegram')
  );

  const billingUnclear = scenarioFailureKeyboard('dex_swap', 'en', false);
  assert.deepEqual(callbackDataRows(billingUnclear), ['account:status', 'navigation:home']);
  assert.equal(
    (billingUnclear.inline_keyboard as Array<Array<Record<string, unknown>>>)[0]?.[0]?.text,
    'Account & credits'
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
    'scene-unavailable:hyperliquid_perps',
    'scene-unavailable:dex_swap',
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
  const localizedPrediction = navigationPage('scenario:prediction', 'zh')!;
  assertNoDashPunctuation(prediction.text);
  assert.match(prediction.text, /structure and quote checks/i);
  assert.match(
    prediction.text,
    /not oracle-risk assessments, outcome forecasts, or settlement determinations/i
  );
  assert.deepEqual(callbackDataRows(prediction.replyMarkup), [
    'market-venue:polymarket',
    'market-venue:hyperliquid_hip4',
    'navigation:home',
  ]);
  const predictionLinks = (
    prediction.replyMarkup.inline_keyboard as Array<Array<Record<string, unknown>>>
  )
    .flat()
    .filter((button) => typeof button.url === 'string');
  assert.deepEqual(predictionLinks, [
    {
      text: 'Learn about market checks',
      url: 'https://www.oracleinsight.xyz/solutions/prediction-markets',
    },
  ]);
  const localizedPredictionLinks = (
    localizedPrediction.replyMarkup.inline_keyboard as Array<Array<Record<string, unknown>>>
  )
    .flat()
    .filter((button) => typeof button.url === 'string');
  assert.deepEqual(localizedPredictionLinks, [
    {
      text: '了解市场检查范围',
      url: 'https://www.oracleinsight.xyz/solutions/prediction-markets',
    },
  ]);
  assert.match(prediction.text, /venue-declared exclusive groups/);
  assertNoDashPunctuation(localizedPrediction.text);
  assert.match(localizedPrediction.text, /市场结构与报价检查/);
  assert.match(localizedPrediction.text, /不构成预言机风险评估、不预测事件结果，也不判定最终结算/);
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
    'https://www.oracleinsight.xyz/telegram?scenario=hyperliquid_perps',
    'zh'
  );
  const rows = keyboard.keyboard as Array<Array<Record<string, unknown>>>;

  assert.equal(rows[0]?.[0]?.text, '填写永续表单');
  const webAppUrl = new URL((rows[0]?.[0]?.web_app as { url: string }).url);
  assert.equal(webAppUrl.origin, 'https://www.oracleinsight.xyz');
  assert.equal(webAppUrl.pathname, '/telegram');
  assert.equal(webAppUrl.searchParams.get('scenario'), 'hyperliquid_perps');
  assert.equal(webAppUrl.searchParams.get('tgLaunch'), 'keyboard');
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.length, 1);
  assert.equal(rows[1]?.[0]?.text, '返回场景列表');
  assert.equal(keyboard.resize_keyboard, true);
  assert.equal(keyboard.one_time_keyboard, true);
  assert.equal('inline_keyboard' in keyboard, false);
  assert.ok(commandMenu('zh').some(({ command }) => command === 'menu'));
});

test('one-time address forms keep their token and use the sendData-capable launch keyboard', () => {
  const keyboard = scenarioFormKeyboard(
    'base_lending',
    'https://www.oracleinsight.xyz/telegram?scenario=base_lending&lang=zh&accountReadToken=aaaaaaaaaaaaaaaaaaaaaaaa',
    'zh'
  );
  const rows = keyboard.keyboard as Array<Array<Record<string, unknown>>>;
  const formUrl = new URL((rows[0]?.[0]?.web_app as { url: string }).url);

  assert.equal(rows[0]?.[0]?.text, '填写借贷表单');
  assert.equal(formUrl.searchParams.get('scenario'), 'base_lending');
  assert.equal(formUrl.searchParams.get('lang'), 'zh');
  assert.equal(formUrl.searchParams.get('accountReadToken'), 'a'.repeat(24));
  assert.equal(formUrl.searchParams.get('tgLaunch'), 'keyboard');
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.length, 1);
  assert.equal(rows[1]?.[0]?.text, '返回场景列表');
  assert.equal(keyboard.one_time_keyboard, true);
  assert.equal('inline_keyboard' in keyboard, false);
});

test('resolved account and market callbacks continue to command handling', () => {
  const token = 'abcdef0123456789abcdef01';
  for (const data of [
    'account:usage',
    'account:privacy',
    `market:event:${token}:select:2:7`,
    `market:select:${token}:1`,
  ]) {
    assert.equal(isResolvedNavigationCallback(data), true, data);
  }
  for (const data of [
    'account:unknown',
    `market:event:${token}:page:1`,
    `market:event:${token}:select:2:8`,
    `market:select:${token}:2`,
  ]) {
    assert.equal(isResolvedNavigationCallback(data), false, data);
  }
});
