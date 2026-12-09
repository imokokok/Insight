import assert from 'node:assert/strict';
import test from 'node:test';

import { commandOf, parseMultiOutcomeSearchArgs } from '../src/command-parser.ts';

test('/market is the unified venue-aware search command and accepts HIP-4 testnet', () => {
  assert.deepEqual(commandOf('/market kalshi US election'), {
    command: 'market',
    args: 'kalshi US election',
  });
  assert.deepEqual(parseMultiOutcomeSearchArgs('kalshi US election'), {
    venue: 'kalshi',
    query: 'US election',
    network: 'mainnet',
  });
  assert.deepEqual(parseMultiOutcomeSearchArgs('hip4 --testnet BTC price'), {
    venue: 'hyperliquid_hip4',
    query: 'BTC price',
    network: 'testnet',
  });
});

test('/multi remains accepted as a compatibility alias', () => {
  assert.deepEqual(commandOf('/multi polymarket US election'), {
    command: 'multi',
    args: 'polymarket US election',
  });
});
