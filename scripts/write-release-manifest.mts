import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstat, readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';

type Manifest = {
  schema: 'insight.production-release-manifest.v1';
  repository: string;
  commitSha: string;
  treeSha: string;
  workflowRun: string;
  buildCommand: 'npm run build:vinext';
  artifactPaths: string[];
  artifactFiles: number;
  artifactSha256: string;
  builtAt: string;
  verification?: {
    expectedCommitSha: string;
    domain: string;
    checks: string[];
    verifiedAt: string;
  };
};

const workspace = resolve(import.meta.dirname, '..');
const manifestPath = process.env.RELEASE_MANIFEST_PATH;
const mode = process.argv[2] ?? 'build';

function fail(message: string): never {
  console.error(`::error::${message}`);
  process.exit(1);
}

async function filesUnder(path: string): Promise<Array<{ absolute: string; relative: string }>> {
  const absolute = resolve(workspace, path);
  if (absolute !== workspace && !absolute.startsWith(`${workspace}${sep}`)) {
    fail(`Build artifact path escapes the checkout: ${path}`);
  }
  const info = await lstat(absolute).catch(() => null);
  if (!info) fail(`Missing build output: ${path}`);
  if (info.isSymbolicLink()) fail(`Refusing a symlink in the release build output: ${path}`);
  if (info.isFile()) return [{ absolute, relative: path }];
  if (!info.isDirectory()) fail(`Unsupported release build output: ${path}`);

  const entries = (await readdir(absolute, { withFileTypes: true })).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  );
  const files: Array<{ absolute: string; relative: string }> = [];
  for (const entry of entries) {
    const child = `${path}/${entry.name}`;
    if (entry.isSymbolicLink()) fail(`Refusing a symlink in the release build output: ${child}`);
    if (entry.isDirectory()) files.push(...(await filesUnder(child)));
    else if (entry.isFile())
      files.push({ absolute: resolve(absolute, entry.name), relative: child });
    else fail(`Unsupported release build output entry: ${child}`);
  }
  return files;
}

function appendSummary(markdown: string) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) return writeFile(summaryPath, markdown, { flag: 'a' });
  return Promise.resolve();
}

if (!manifestPath) fail('RELEASE_MANIFEST_PATH must point to a runner-temporary JSON file');

if (mode === 'build') {
  const commitSha = process.env.GITHUB_SHA ?? '';
  const repository = process.env.GITHUB_REPOSITORY ?? '';
  const workflowRun = process.env.GITHUB_RUN_ID ?? '';
  if (!/^[0-9a-f]{40}$/.test(commitSha)) fail('GITHUB_SHA must be a full commit SHA');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) fail('GITHUB_REPOSITORY is invalid');
  if (!/^\d+$/.test(workflowRun)) fail('GITHUB_RUN_ID is invalid');

  const checkedOutSha = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: workspace,
    encoding: 'utf8',
  }).trim();
  if (checkedOutSha !== commitSha)
    fail(`Checkout SHA ${checkedOutSha} differs from release SHA ${commitSha}`);
  const treeSha = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], {
    cwd: workspace,
    encoding: 'utf8',
  }).trim();
  if (!/^[0-9a-f]{40}$/.test(treeSha)) fail('Could not determine the source tree SHA');

  const artifactPaths = ['dist', '.cloudflare/output'];
  const files = (await Promise.all(artifactPaths.map(filesUnder)))
    .flat()
    .sort((a, b) => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0));
  if (files.length === 0) fail('The production build produced no files');
  const artifactHash = createHash('sha256');
  for (const file of files) {
    const fileHash = createHash('sha256')
      .update(await readFile(file.absolute))
      .digest('hex');
    artifactHash.update(`${file.relative}\0${fileHash}\n`);
  }

  const manifest: Manifest = {
    schema: 'insight.production-release-manifest.v1',
    repository,
    commitSha,
    treeSha,
    workflowRun,
    buildCommand: 'npm run build:vinext',
    artifactPaths,
    artifactFiles: files.length,
    artifactSha256: artifactHash.digest('hex'),
    builtAt: new Date().toISOString(),
  };
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  await appendSummary(
    `\n## Production build provenance\n\n` +
      `- Commit: \`${manifest.commitSha}\`\n` +
      `- Source tree: \`${manifest.treeSha}\`\n` +
      `- Build: \`${manifest.buildCommand}\`\n` +
      `- Artifact SHA-256: \`${manifest.artifactSha256}\` (${manifest.artifactFiles} files)\n`
  );
  console.log(`source-tree-sha=${manifest.treeSha}`);
  console.log(`build-artifact-sha256=${manifest.artifactSha256}`);
} else if (mode === 'verified') {
  const parsed: unknown = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('schema' in parsed) ||
    parsed.schema !== 'insight.production-release-manifest.v1' ||
    !('commitSha' in parsed) ||
    typeof parsed.commitSha !== 'string'
  )
    fail('The release manifest is invalid');
  const manifest = parsed as Manifest;
  const commitSha = process.env.GITHUB_SHA ?? '';
  if (manifest.commitSha !== commitSha)
    fail('Build manifest and verified deployment SHA do not match');
  manifest.verification = {
    expectedCommitSha: commitSha,
    domain: process.env.PRODUCTION_BASE_URL ?? 'https://www.oracleinsight.xyz',
    checks: ['production-domain-commit', 'live-payment-rail-smoke'],
    verifiedAt: new Date().toISOString(),
  };
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  await appendSummary(
    `\n## Production verification\n\n- Domain ${manifest.verification.domain} serves \`${commitSha}\`; live payment-rail smoke passed.\n`
  );
  console.log(`release-manifest-verified=${manifestPath}`);
} else {
  fail(`Unknown release-manifest mode: ${mode}`);
}
