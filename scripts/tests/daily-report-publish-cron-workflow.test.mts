import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const workflow = await readFile(
  new URL('../../.github/workflows/daily-report-publish-cron.yml', import.meta.url),
  'utf8'
);

test('daily report publish uses forward-only D1 for artifacts and hourly evidence', () => {
  assert.match(workflow, /DAILY_REPORTS_STORAGE:\s*d1/);
  assert.match(workflow, /HOURLY_SNAPSHOTS_STORAGE:\s*d1/);
  assert.doesNotMatch(workflow, /TURSO_PRICE_PROJECTION_MODE:/);
  assert.doesNotMatch(workflow, /TURSO_DAILY_REPORTS_MODE:/);
  assert.doesNotMatch(workflow, /TURSO_OPS_DATABASE_URL:/);
  assert.equal((workflow.match(/environment:\s*Production/g) ?? []).length, 2);
  assert.match(
    workflow,
    /CLOUDFLARE_API_TOKEN:\s*\$\{\{\s*secrets\.CLOUDFLARE_D1_API_TOKEN\s*\}\}/
  );
  assert.match(workflow, /CLOUDFLARE_ACCOUNT_ID:\s*\$\{\{\s*vars\.CLOUDFLARE_ACCOUNT_ID\s*\}\}/);
});
