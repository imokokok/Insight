import assert from 'node:assert/strict';
import test from 'node:test';

import { commandOf } from '../src/command-parser.ts';
import { privateBetaStartMessage } from '../src/start-access.ts';

test('scenario commands and market previews are recognized', () => {
  for (const command of ['lending', 'perp', 'swap', 'market'] as const) {
    assert.deepEqual(commandOf('/' + command + '@InsightAssistant'), { command, args: '' });
  }
});

test('localized navigation and unknown commands', () => {
  assert.deepEqual(commandOf('返回场景列表'), { command: 'menu', args: '' });
  assert.deepEqual(commandOf('Back to scenarios'), { command: 'menu', args: '' });
  assert.equal(commandOf('/not-a-command'), null);
});

test('private beta /start denial text is localized and includes the chat ID', () => {
  assert.equal(
    privateBetaStartMessage('en', 222),
    "This chat isn't enabled for the Insight Bot beta yet. Contact the bot team and share this chat ID: 222."
  );
  assert.equal(
    privateBetaStartMessage('zh', 222),
    '此聊天尚未获准使用 Insight Bot 测试版。请联系 Bot 团队并提供此 Chat ID：222。'
  );
});
