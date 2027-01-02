import assert from 'node:assert/strict';
import test from 'node:test';

import {
  accountKeyboard,
  commandMenu,
  homeKeyboard,
  homeText,
  localizedAssessmentReceiptUrl,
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

test('home offers one assessment entry with a shared scenario form', () => {
  assertNoDashPunctuation(homeText('en'));
  assert.deepEqual(callbackDataRows(homeKeyboard('en')), [
    'product:insight',
    'product:account',
    'language:zh',
  ]);
  const page = navigationPage('product:insight', 'zh', {
    scenarioUrls: {
      base_lending: 'https://www.oracleinsight.xyz/telegram?scenario=base_lending&lang=zh',
    },
  })!;
  assertNoDashPunctuation(page.text);
  const rows = page.replyMarkup.keyboard as Array<Array<Record<string, unknown>>>;
  const app = rows[0]?.[0]?.web_app as { url: string };
  const url = new URL(app.url);
  assert.equal(url.searchParams.has('scenario'), false);
  assert.equal(url.searchParams.get('lang'), 'zh');
  assert.equal(url.searchParams.get('tgLaunch'), 'keyboard');
  assert.equal(page.replyMarkup.one_time_keyboard, true);
  assert.deepEqual(callbackDataRows(navigationPage('product:insight', 'en')!.replyMarkup), [
    'navigation:home',
  ]);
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

  const reassess = scenarioFailureKeyboard('base_lending', 'zh', false, true);
  assert.deepEqual(callbackDataRows(reassess), [
    'scenario-reassess:base_lending',
    'account:status',
    'navigation:home',
  ]);
  const reassessRows = reassess.inline_keyboard as Array<Array<Record<string, unknown>>>;
  assert.equal(reassessRows[0]?.[0]?.text, '再评估一次');
  for (const row of reassessRows)
    for (const button of row)
      if (typeof button.callback_data === 'string')
        assert.ok(
          new TextEncoder().encode(button.callback_data).byteLength <= 64,
          'callback_data must fit the Telegram 64-byte limit'
        );

  const billingUnclear = scenarioFailureKeyboard('dex_swap', 'en', false);
  assert.deepEqual(callbackDataRows(billingUnclear), ['account:status', 'navigation:home']);
  assert.equal(
    (billingUnclear.inline_keyboard as Array<Array<Record<string, unknown>>>)[0]?.[0]?.text,
    'Account & credits'
  );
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

test('localized command menus list supported commands', () => {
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
        'market',
        'markets',
        'account',
        'link',
        'unlink',
        'usage',
        'history',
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

test('history receipt and billing links follow the current language', () => {
  const reference = 'https://www.oracleinsight.xyz/verify?telegramReceipt=example&lang=zh';
  for (const locale of ['en', 'zh'] as const) {
    const receipt = new URL(localizedAssessmentReceiptUrl(reference, locale));
    assert.equal(receipt.searchParams.get('telegramReceipt'), 'example');
    assert.equal(receipt.searchParams.get('lang'), locale);
    const keyboard = accountKeyboard(locale).inline_keyboard as Array<Array<{ url?: string }>>;
    const billing = keyboard.flat().find((button) => button.url?.includes('tab=billing'));
    assert.ok(billing?.url);
    assert.equal(new URL(billing.url).searchParams.get('lang'), locale);
  }
});

test('risk assessment offers bilingual command alternatives when the form cannot open', () => {
  for (const locale of ['en', 'zh'] as const) {
    const page = navigationPage('product:insight', locale)!;
    assert.match(page.text, /\/lending borrow WETH USDC 10000 2500/);
    assert.match(page.text, /\/perp long BTC 1000 500/);
    assert.match(page.text, /\/swap weth-usdc forward 0\.01/);
    assert.match(page.text, locale === 'zh' ? /费用并确认/ : /cost and confirm/);
  }
});
