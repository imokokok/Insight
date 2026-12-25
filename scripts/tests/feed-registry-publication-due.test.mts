import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  MIN_PUBLICATION_AGE_MS,
  publicationDue,
  publicationTime,
} from '../feed-registry-publication-due.mts';

test('publishes only when the last successful snapshot is old enough', () => {
  const now = 10_000_000;
  assert.equal(publicationDue(now, null), true);
  assert.equal(publicationDue(now, now - MIN_PUBLICATION_AGE_MS + 1), false);
  assert.equal(publicationDue(now, now - MIN_PUBLICATION_AGE_MS), true);
  assert.throws(() => publicationDue(now, now + 1));
  assert.throws(() => publicationDue(now, NaN));
});

test('distinguishes an uninitialized registry from an invalid D1 response', () => {
  assert.equal(publicationTime({ success: true, result: [{ success: true, results: [] }] }), null);
  assert.equal(
    publicationTime({
      success: true,
      result: [{ success: true, results: [{ published_at_ms: 123 }] }],
    }),
    123
  );
  for (const response of [
    null,
    {},
    { success: false },
    { success: true, result: [] },
    { success: true, result: [{ success: false, results: [] }] },
    { success: true, result: [{ success: true, results: [{}] }] },
  ]) {
    assert.throws(() => publicationTime(response));
  }
});

test('writes the workflow output only after a successful D1 check', () => {
  const directory = mkdtempSync(join(tmpdir(), 'feed-publication-test-'));
  const output = join(directory, 'output');
  const script = fileURLToPath(new URL('../feed-registry-publication-due.mts', import.meta.url));
  const run = (body: string) => {
    const preload =
      'data:text/javascript,' + encodeURIComponent('globalThis.fetch = async () => ' + body);
    return spawnSync(
      process.execPath,
      ['--experimental-strip-types', '--import', preload, script],
      {
        env: {
          ...process.env,
          CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32),
          CLOUDFLARE_API_TOKEN: 'test',
          GITHUB_OUTPUT: output,
        },
        encoding: 'utf8',
        timeout: 5000,
      }
    );
  };
  try {
    const success = run(
      `new Response(JSON.stringify({ success: true, result: [{ success: true, results: [] }] }))`
    );
    assert.equal(success.status, 0);
    assert.equal(readFileSync(output, 'utf8'), 'publish=true\n');
    const failure = run('new Response(null, { status: 503 })');
    assert.equal(failure.status, 1);
    assert.equal(readFileSync(output, 'utf8'), 'publish=true\n');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
