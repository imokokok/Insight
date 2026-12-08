import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveStagingScheduleSlot } from '../p1-staging-scheduler.mts';

const activeWindow = {
  startAt: '2026-12-08T07:00:00.000Z',
  endAt: '2026-12-09T07:00:00.000Z',
};

function resolve(overrides: Partial<Parameters<typeof resolveStagingScheduleSlot>[0]> = {}) {
  return resolveStagingScheduleSlot({
    eventName: 'schedule',
    eventSchedule: '7 * * * *',
    runCreatedAt: '2026-12-08T07:07:30.000Z',
    runStartedAt: '2026-12-08T07:07:30.000Z',
    refName: 'main',
    now: new Date('2026-12-08T07:07:30.000Z'),
    ...activeWindow,
    ...overrides,
  });
}

test('maps the :07 schedule to the preceding :00 half-hour slot', () => {
  assert.deepEqual(resolve(), {
    capture: true,
    reason: 'inside-window',
    scheduledFor: '2026-12-08T07:00:00.000Z',
  });
});

test('maps the :37 schedule to the preceding :30 half-hour slot', () => {
  assert.deepEqual(
    resolve({
      eventSchedule: '37 * * * *',
      runCreatedAt: '2026-12-08T07:37:30.000Z',
      runStartedAt: '2026-12-08T07:37:30.000Z',
      now: new Date('2026-12-08T07:37:30.000Z'),
    }),
    {
      capture: true,
      reason: 'inside-window',
      scheduledFor: '2026-12-08T07:30:00.000Z',
    }
  );
});

test('skips the pre-window slot and the end boundary', () => {
  assert.deepEqual(
    resolve({
      runCreatedAt: '2026-12-08T06:07:30.000Z',
      runStartedAt: '2026-12-08T06:07:30.000Z',
      now: new Date('2026-12-08T06:07:30.000Z'),
      startAt: '2026-12-08T06:30:00.000Z',
      endAt: '2026-12-09T06:30:00.000Z',
    }),
    { capture: false, reason: 'outside-window', scheduledFor: null }
  );
  assert.deepEqual(
    resolve({
      eventSchedule: '37 * * * *',
      runCreatedAt: '2026-12-09T07:37:30.000Z',
      runStartedAt: '2026-12-09T07:37:30.000Z',
      now: new Date('2026-12-09T07:37:30.000Z'),
    }),
    { capture: false, reason: 'outside-window', scheduledFor: null }
  );
});

test('does not dispatch when no W2 window is configured', () => {
  assert.deepEqual(resolve({ startAt: '', endAt: '' }), {
    capture: false,
    reason: 'outside-window',
    scheduledFor: null,
  });
});

test('rejects partial, malformed, or non-24-hour windows', () => {
  assert.throws(() => resolve({ endAt: '' }), /Both P1_STAGING_W2_START_AT/);
  assert.throws(() => resolve({ startAt: '2026-12-08T07:15:00Z' }), /:00 or :30 boundary/);
  assert.throws(() => resolve({ endAt: '2026-12-09T06:30:00Z' }), /exactly 24 hours/);
});

test('fails closed for unsupported events, refs, schedules, and delayed starts', () => {
  assert.throws(() => resolve({ eventName: 'workflow_dispatch' }), /scheduled events only/);
  assert.throws(() => resolve({ refName: 'feature-branch' }), /main branch/);
  assert.throws(() => resolve({ eventSchedule: '0 * * * *' }), /Unexpected scheduled event/);
  assert.throws(
    () =>
      resolve({
        runCreatedAt: '2026-12-08T07:17:00.001Z',
        runStartedAt: '2026-12-08T07:17:00.001Z',
        now: new Date('2026-12-08T07:17:00.001Z'),
      }),
    /created more than 10 minutes late/
  );
  assert.throws(
    () =>
      resolve({
        runStartedAt: '2026-12-08T07:17:30.001Z',
        now: new Date('2026-12-08T07:17:30.001Z'),
      }),
    /runner started more than 10 minutes/
  );
});

test('accepts a run that starts exactly 10 minutes after the schedule tick', () => {
  assert.equal(
    resolve({
      runCreatedAt: '2026-12-08T07:07:00.000Z',
      runStartedAt: '2026-12-08T07:17:00.000Z',
      now: new Date('2026-12-08T07:17:00.000Z'),
    }).scheduledFor,
    '2026-12-08T07:00:00.000Z'
  );
});

test('rejects a scheduler resolution after the 10-minute slot boundary', () => {
  assert.throws(
    () =>
      resolve({
        runCreatedAt: '2026-12-08T07:07:00.000Z',
        runStartedAt: '2026-12-08T07:16:30.000Z',
        now: new Date('2026-12-08T07:17:00.001Z'),
      }),
    /scheduler exceeded the 10-minute slot window/
  );
});
