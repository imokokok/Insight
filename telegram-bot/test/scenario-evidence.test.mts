import assert from 'node:assert/strict';
import test from 'node:test';

import { accountReadMatchesEvidence } from '../src/scenario-evidence.ts';

const addressHash = `0x${'a'.repeat(64)}`;

test('account read payload and signed evidence status must agree', () => {
  assert.equal(accountReadMatchesEvidence(null, null, { accountState: 'not_read' }), true);
  assert.equal(accountReadMatchesEvidence(null, null, { accountState: 'unavailable' }), false);
  assert.equal(
    accountReadMatchesEvidence(
      addressHash,
      {
        status: 'observed',
        addressHash,
      },
      { accountState: 'public_read' }
    ),
    true
  );
  assert.equal(
    accountReadMatchesEvidence(
      addressHash,
      {
        status: 'observed',
        addressHash,
      },
      { accountState: 'unavailable' }
    ),
    false
  );
  assert.equal(
    accountReadMatchesEvidence(
      addressHash,
      {
        status: 'unavailable',
        addressHash,
      },
      { accountState: 'unavailable' }
    ),
    true
  );
  assert.equal(
    accountReadMatchesEvidence(
      addressHash,
      {
        status: 'other',
        addressHash,
      },
      { accountState: 'public_read' }
    ),
    false
  );
  assert.equal(
    accountReadMatchesEvidence(
      addressHash,
      {
        status: 'observed',
        addressHash: `0x${'b'.repeat(64)}`,
      },
      { accountState: 'public_read' }
    ),
    false
  );
});

test('HIP-3 public account reads must match the DEX in the confirmed request', () => {
  assert.equal(
    accountReadMatchesEvidence(
      addressHash,
      { status: 'observed', addressHash, dex: 'xyz' },
      { accountState: 'public_read' },
      'xyz'
    ),
    true
  );
  assert.equal(
    accountReadMatchesEvidence(
      addressHash,
      { status: 'observed', addressHash, dex: 'para' },
      { accountState: 'public_read' },
      'xyz'
    ),
    false
  );
});

test('v3 account read status must agree with its evidence observation', () => {
  const evidence = {
    schema: 'insight.telegram-assessment-evidence.v3',
    version: 3,
    accountState: 'public_read',
    observations: [{ kind: 'account_state', status: 'SOURCE_REPORTED' }],
  };
  assert.equal(
    accountReadMatchesEvidence(addressHash, { status: 'observed', addressHash }, evidence),
    true
  );
  assert.equal(
    accountReadMatchesEvidence(
      addressHash,
      { status: 'observed', addressHash },
      {
        ...evidence,
        observations: [{ kind: 'account_state', status: 'UNAVAILABLE' }],
      }
    ),
    false
  );
  assert.equal(
    accountReadMatchesEvidence(
      addressHash,
      { status: 'unavailable', addressHash },
      {
        ...evidence,
        accountState: 'unavailable',
        observations: [{ kind: 'account_state', status: 'UNAVAILABLE' }],
      }
    ),
    true
  );
});
