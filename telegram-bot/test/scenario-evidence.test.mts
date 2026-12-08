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
