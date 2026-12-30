import assert from 'node:assert/strict';
import test from 'node:test';

import { commandOf } from '../src/command-parser.ts';
import { parseScenarioCommand } from '../src/scenario-command.ts';
import { privateBetaStartMessage } from '../src/start-access.ts';
import { parseTelegramAccountStatus } from '../src/telegram-account-status.ts';

test('scenario commands and market previews are recognized', () => {
  for (const command of ['lending', 'perp', 'swap', 'market'] as const) {
    assert.deepEqual(commandOf('/' + command + '@InsightAssistant'), { command, args: '' });
  }
});

test('/swap quote command omits slippage so quote-only assessment accepts it', () => {
  const parsed = parseScenarioCommand('swap', 'weth-usdc forward 0.01');
  assert.equal(parsed?.scenario, 'dex_swap');
  const input = parsed?.request.input as Record<string, unknown>;
  assert.equal(input.executionMode, 'quote_only');
  assert.equal('maxSlippageBps' in input, false);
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

test('account status accepts the current /api/telegram/account response without retired price fields', () => {
  assert.deepEqual(
    parseTelegramAccountStatus({
      success: true,
      linked: false,
      scenarioAssessmentCostCredits: 20,
    }),
    { linked: false, scenarioAssessmentCostCredits: 20 }
  );
  assert.deepEqual(
    parseTelegramAccountStatus({
      success: true,
      linked: true,
      ready: true,
      balance: 2400,
      frozen: 0,
      scenarioAssessmentCostCredits: 20,
    }),
    { linked: true, ready: true, balance: 2400, frozen: 0, scenarioAssessmentCostCredits: 20 }
  );
  assert.throws(() =>
    parseTelegramAccountStatus({
      success: true,
      linked: true,
      ready: true,
      balance: 2400,
      frozen: 0,
    })
  );
  assert.throws(() =>
    parseTelegramAccountStatus({
      success: true,
      linked: true,
      ready: true,
      balance: 2400,
      frozen: 2401,
      scenarioAssessmentCostCredits: 20,
    })
  );
});
