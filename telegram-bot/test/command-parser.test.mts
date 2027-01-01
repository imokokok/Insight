import assert from 'node:assert/strict';
import test from 'node:test';

import { commandOf, isUnknownBotCommand } from '../src/command-parser.ts';

test('scenario commands and market previews are recognized', () => {
  for (const command of ['lending', 'perp', 'swap', 'market', 'markets'] as const) {
    assert.deepEqual(commandOf('/' + command + '@InsightAssistant'), { command, args: '' });
  }
});

test('localized navigation and unknown commands', () => {
  assert.deepEqual(commandOf('返回场景列表'), { command: 'menu', args: '' });
  assert.deepEqual(commandOf('Back to scenarios'), { command: 'menu', args: '' });
  assert.equal(commandOf('/not-a-command'), null);
});

test('recognizes unknown commands without responding to ordinary text', () => {
  for (const text of ['/helpp', '/HELPP@InsightMarketCheckBot extra', '  /marketss  ']) {
    assert.equal(isUnknownBotCommand(text), true);
  }
  for (const text of [
    'hello',
    'https://example.com',
    '/',
    '/help',
    '/markets',
    '/market xyz-catalog SP500',
    '返回场景列表',
  ]) {
    assert.equal(isUnknownBotCommand(text), false);
  }
});

test('history can be opened directly in either locale', () => {
  for (const input of ['/history', '/HISTORY@InsightMarketCheckBot']) {
    assert.deepEqual(commandOf(input), { command: 'history', args: '' });
    assert.equal(isUnknownBotCommand(input), false);
  }
});
