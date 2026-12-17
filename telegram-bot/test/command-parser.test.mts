import assert from 'node:assert/strict';
import test from 'node:test';

import {
  commandOf,
  parseHip4OutcomeArgs,
  parseMultiOutcomeSearchArgs,
} from '../src/command-parser.ts';

test('/market is the unified venue-aware search command and accepts HIP-4 testnet', () => {
  assert.deepEqual(parseMultiOutcomeSearchArgs('polymarket US election'), {
    venue: 'polymarket',
    query: 'US election',
    network: 'mainnet',
  });
  assert.deepEqual(parseMultiOutcomeSearchArgs('hip4 --testnet BTC price'), {
    venue: 'hyperliquid_hip4',
    query: 'BTC price',
    network: 'testnet',
  });
  assert.equal(commandOf('/unsupported TEST-MARKET'), null);
  assert.equal(parseMultiOutcomeSearchArgs('unsupportedvenue US election'), null);
});

test('/multi remains accepted as a compatibility alias', () => {
  assert.deepEqual(commandOf('/multi polymarket US election'), {
    command: 'multi',
    args: 'polymarket US election',
  });
});

test('/hip4 selects a validated outcome and keeps mainnet/testnet explicit', () => {
  assert.deepEqual(commandOf('/hip4 12345 --testnet'), {
    command: 'hip4',
    args: '12345 --testnet',
  });
  assert.deepEqual(parseHip4OutcomeArgs('12345 --testnet --side 1'), {
    outcomeId: 12345,
    network: 'testnet',
    sideIndex: 1,
  });
  assert.equal(parseHip4OutcomeArgs('0'), null);
  assert.equal(parseHip4OutcomeArgs('12345 --side 2'), null);
  assert.equal(parseHip4OutcomeArgs('1000000001'), null);
});
