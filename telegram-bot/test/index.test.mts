import assert from 'node:assert/strict';
import test from 'node:test';

import { commandOf, parseMultiOutcomeSearchArgs } from '../src/command-parser.ts';
import { privateBetaStartMessage } from '../src/start-access.ts';

test('Insight commands parse case-insensitively with optional bot suffixes', () => {
  assert.deepEqual(commandOf('/MeNu@InsightAssistant'), { command: 'menu', args: '' });
  assert.deepEqual(commandOf('/check market-slug'), { command: 'check', args: 'market-slug' });
  assert.deepEqual(commandOf('/multi@InsightAssistant kalshi US election'), {
    command: 'multi',
    args: 'kalshi US election',
  });
});

test('localized scenario keyboard back labels return to the scenario menu', () => {
  assert.deepEqual(commandOf('返回场景列表'), { command: 'menu', args: '' });
  assert.deepEqual(commandOf('Back to scenarios'), { command: 'menu', args: '' });
  assert.deepEqual(commandOf('  BACK TO SCENARIOS  '), { command: 'menu', args: '' });
  assert.equal(commandOf('back'), null);
});

test('multi-outcome search args normalize supported venues and constrain testnet to HIP-4', () => {
  assert.deepEqual(parseMultiOutcomeSearchArgs('polymarket US election'), {
    venue: 'polymarket',
    query: 'US election',
    network: 'mainnet',
  });
  assert.deepEqual(parseMultiOutcomeSearchArgs('kalshi fed rates'), {
    venue: 'kalshi',
    query: 'fed rates',
    network: 'mainnet',
  });
  assert.deepEqual(parseMultiOutcomeSearchArgs('hip4 --testnet BTC'), {
    venue: 'hyperliquid_hip4',
    query: 'BTC',
    network: 'testnet',
  });
  assert.equal(parseMultiOutcomeSearchArgs('kalshi --testnet election'), null);
  assert.equal(parseMultiOutcomeSearchArgs('unknown election'), null);
  assert.equal(parseMultiOutcomeSearchArgs('kalshi ' + 'x'.repeat(121)), null);
});

test('retired action commands are no longer registered', () => {
  assert.equal(commandOf('/authorize {"transaction":{"chainId":8453}}'), null);
});

test('unregistered commands do not enter bot command handling', () => {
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
