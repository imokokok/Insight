import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import test from 'node:test';

const workflow = await readFile(
  new URL('../../.github/workflows/reputation-cron.yml', import.meta.url),
  'utf8'
);
// esbuild splitting keeps runner-specific code in the reputation entry while
// shared library code (including the Turso insert SQL) lands in chunks the
// entry imports at runtime, so the executed program spans both.
const workflowBundleDir = new URL('../../.github/cron-dist/', import.meta.url);
const workflowBundle = [
  await readFile(new URL('reputation.mjs', workflowBundleDir), 'utf8'),
  ...(await Promise.all(
    (await readdir(new URL('chunks/', workflowBundleDir))).map((name) =>
      readFile(new URL(`chunks/${name}`, workflowBundleDir), 'utf8')
    )
  )),
].join('\n');
const runner = await readFile(
  new URL('../../src/app/api/cron/reputation/runner.ts', import.meta.url),
  'utf8'
);
const script = await readFile(new URL('../reputation.ts', import.meta.url), 'utf8');
const service = await readFile(
  new URL('../../src/lib/oracles/services/reputationService.ts', import.meta.url),
  'utf8'
);
const repository = await readFile(
  new URL('../../src/lib/d1/reputationRepository.ts', import.meta.url),
  'utf8'
);

test('reputation cron uses forward-only D1 as its data plane', () => {
  assert.doesNotMatch(workflow, /REPUTATION_STORAGE:/);
  assert.doesNotMatch(workflow, /TURSO_REPUTATION_MODE:/);
  assert.doesNotMatch(service, /turso\/ops\/reputationRepository/);
  assert.doesNotMatch(service, /createServiceRoleClient/);
  assert.match(workflow, /environment:\s*Production/);
  assert.match(
    workflow,
    /CLOUDFLARE_API_TOKEN:\s*\$\{\{\s*secrets\.CLOUDFLARE_D1_API_TOKEN\s*\}\}/
  );
  assert.match(workflow, /CLOUDFLARE_ACCOUNT_ID:\s*\$\{\{\s*vars\.CLOUDFLARE_ACCOUNT_ID\s*\}\}/);
});

test('reputation cron passes the dispatch slot through the real runner to history persistence', () => {
  assert.match(workflow, /scheduled_for:\s*\n\s*description:.*\n\s*required: true/);
  assert.match(workflow, /CRON_SCHEDULED_FOR:\s*\$\{\{\s*inputs\.scheduled_for\s*\|\|\s*''\s*\}\}/);
  assert.doesNotMatch(workflow, /github\.run_started_at/);
  assert.match(workflow, /permissions:\s*\n\s*actions:\s*read\s*\n\s*contents:\s*read/);
  assert.match(workflow, /GITHUB_API_URL:\s*\$\{\{\s*github\.api_url\s*\}\}/);
  assert.match(workflow, /GITHUB_REPOSITORY:\s*\$\{\{\s*github\.repository\s*\}\}/);
  assert.match(workflow, /GITHUB_RUN_ID:\s*\$\{\{\s*github\.run_id\s*\}\}/);
  assert.match(workflow, /GITHUB_TOKEN:\s*\$\{\{\s*github\.token\s*\}\}/);
  assert.match(script, /scheduledFor: process\.env\.CRON_SCHEDULED_FOR,\s*eventName,\s*githubRun/);
  assert.match(runner, /resolveGithubRunScheduledFor/);
  assert.match(runner, /reputationService\.calculateAndStore\(\{ snapshotTime \}\)/);
  assert.match(
    service,
    /entries\.map\(\(entry\) => this\.buildHistoryInsertRow\(entry, snapshotTime\)\)/
  );
  assert.match(repository, /ON CONFLICT\(snapshot_time, provider, symbol\) DO NOTHING/);
});

test('workflow-executed bundle includes stable scheduled slots and idempotent history writes', () => {
  assert.match(workflow, /node \.github\/cron-dist\/reputation\.mjs/);
  for (const marker of [
    'CRON_SCHEDULED_FOR',
    'GITHUB_RUN_ID',
    'actions/runs/',
    'created_at',
    'GitHub workflow run metadata does not match the scheduled run',
    'reputation_d1_history',
    'ON CONFLICT(snapshot_time, provider, symbol) DO NOTHING',
  ]) {
    assert.ok(workflowBundle.includes(marker), `workflow bundle is missing ${marker}`);
  }
});
