import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  assertD1ObservationWindow,
  EXPECTED_SCHEDULE_CRON,
} from '../maintenance/assert-d1-observation-window.mts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const workflow = readFileSync(
  resolve(root, '.github/workflows/d1-price-records-observation.yml'),
  'utf8'
);

function assertRejected(
  eventName: string,
  schedule: string | undefined,
  at: string,
  pattern: RegExp
) {
  assert.throws(() => assertD1ObservationWindow(eventName, schedule, new Date(at)), pattern);
}

test('admits the exact UTC slot start and +59:59, but rejects +60:00', () => {
  assert.match(
    assertD1ObservationWindow(
      'schedule',
      EXPECTED_SCHEDULE_CRON,
      new Date('2026-12-11T13:17:00.000Z')
    ),
    /admitted/
  );
  assert.match(
    assertD1ObservationWindow(
      'schedule',
      EXPECTED_SCHEDULE_CRON,
      new Date('2026-12-11T14:16:59.000Z')
    ),
    /admitted/
  );
  assertRejected(
    'schedule',
    EXPECTED_SCHEDULE_CRON,
    '2026-12-11T14:17:00.000Z',
    /actual 2026-12-11T14:17:00\.000Z; expected 2026-12-11T13:17:00\.000Z <= time < 2026-12-11T14:17:00\.000Z/
  );
});

test('rejects an early scheduled run and reports the actual time and expected UTC slot', () => {
  assertRejected(
    'schedule',
    EXPECTED_SCHEDULE_CRON,
    '2026-12-11T04:07:00.000Z',
    /actual 2026-12-11T04:07:00\.000Z; expected 2026-12-11T13:17:00\.000Z <= time < 2026-12-11T14:17:00\.000Z/
  );
});

test('rejects an unexpected schedule cron and an unsupported event', () => {
  assertRejected(
    'schedule',
    '0 0 * * *',
    '2026-12-11T13:20:00.000Z',
    /expected exactly "17 13 \* \* \*"/
  );
  assertRejected('push', undefined, '2026-12-11T13:20:00.000Z', /Unsupported GitHub event "push"/);
});

test('allows manual read-only dispatch and excludes it from scheduled continuity acceptance', () => {
  assert.match(
    assertD1ObservationWindow('workflow_dispatch', undefined, new Date('2026-12-11T04:07:00.000Z')),
    /workflow_dispatch read-only observation is allowed and is excluded from scheduled continuity acceptance/
  );
});

test('the guard runs before the query and keeps the manual dispatch path', () => {
  assert.match(workflow, /^  workflow_dispatch: \{\}$/m);
  const guardIndex = workflow.indexOf(
    'run: node scripts/maintenance/assert-d1-observation-window.mts'
  );
  const queryIndex = workflow.indexOf('run: node scripts/d1-price-records-observation.mts');
  assert.ok(guardIndex >= 0 && guardIndex < queryIndex, 'the guard must precede the D1 query');
  assert.match(workflow, /GITHUB_EVENT_NAME: \$\{\{ github\.event_name \}\}/);
  assert.match(
    workflow,
    /D1_OBSERVATION_EVENT_SCHEDULE: \$\{\{ github\.event\.schedule \|\| '' \}\}/
  );
});
