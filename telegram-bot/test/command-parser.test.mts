import assert from 'node:assert/strict';
import test from 'node:test';

import { commandOf } from '../src/command-parser.ts';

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
