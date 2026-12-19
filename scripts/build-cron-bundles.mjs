/* eslint-disable no-console */
/**
 * Build dependency-free Node.js bundles for scheduled GitHub workflows.
 *
 * High-frequency workflows used to run `npm ci` on every invocation. The
 * install normally cost ~40 seconds and occasionally stalled for seven
 * minutes. These checked-in bundles share common chunks and run immediately
 * after checkout, while the TypeScript sources remain the source of truth.
 */
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { build } from 'esbuild';

import { assertWorktreeDependencies } from './worktree-deps-guard.mjs';

const canonicalNodeVersion = (await readFile('.node-version', 'utf8')).trim();
if (
  process.platform !== 'linux' ||
  process.arch !== 'x64' ||
  process.versions.node !== canonicalNodeVersion
) {
  console.error(
    `[build-cron-bundles] canonical output requires ubuntu-24.04 x64 with Node ${canonicalNodeVersion}; ` +
      `current host is ${process.platform}/${process.arch} with Node ${process.versions.node}. ` +
      'Use the "Rebuild cron bundles" GitHub Actions artifact, then commit through npm run wt -- ship.'
  );
  process.exit(1);
}

// A managed worktree must not bundle with node_modules borrowed from another
// branch: the output differs and the committed-bundle comparison reports a
// false "stale" result. Fail with the remedy before esbuild even loads a
// platform binary that may be missing.
try {
  assertWorktreeDependencies();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

const committedOutdir = '.github/cron-dist';
const check = process.argv.includes('--check');
const outdir = check ? await mkdtemp(join(tmpdir(), 'insight-cron-bundles-')) : committedOutdir;

const entryPoints = {
  'backfill-market-reference': 'scripts/backfill-market-reference.ts',
  billing: 'scripts/billing.ts',
  'collect-market-reference': 'scripts/collect-market-reference.ts',
  'collect-market-reference-d1': 'scripts/collect-market-reference-d1.mts',
  'collect-manip-cost': 'scripts/collect-manip-cost.ts',
  'check-collect-continuity': 'scripts/check-collect-continuity.mts',
  'collect-feed-health': 'scripts/collect-feed-health.mts',
  'collect-snapshot': 'scripts/collect-snapshot.ts',
  'collect-settlement-evidence': 'scripts/collect-settlement-evidence.ts',
  'coverage-slo': 'scripts/coverage-slo.mts',
  'project-turso-price': 'scripts/project-turso-price.ts',
  'daily-report-publish': 'scripts/daily-report-publish.ts',
  'erc8004-anchor': 'scripts/anchor-erc8004-reputation.ts',
  'feed-cadence': 'scripts/feed-cadence.ts',
  'protocol-metrics': 'scripts/protocol-metrics.ts',
  reputation: 'scripts/reputation.ts',
  'safety-outcome': 'scripts/safety-outcome.ts',
};

const esmCompatibilityBanner = [
  "import { createRequire as __createRequire } from 'node:module';",
  "import { fileURLToPath as __fileURLToPath } from 'node:url';",
  "import { dirname as __pathDirname } from 'node:path';",
  'const require = __createRequire(import.meta.url);',
  'const __filename = __fileURLToPath(import.meta.url);',
  'const __dirname = __pathDirname(__filename);',
].join(' ');

if (!check) await rm(outdir, { recursive: true, force: true });

const result = await build({
  entryPoints,
  outdir,
  bundle: true,
  splitting: true,
  platform: 'node',
  // Worker-only bindings are loaded dynamically by shared application code.
  // Keep the native module external so these Node.js cron bundles can still
  // build; their runtime falls back to Supabase when the Cloudflare binding is
  // unavailable.
  external: ['cloudflare:workers'],
  format: 'esm',
  // Keep module keys as `node_modules/...` even when dependencies are reached
  // through a symlink (per-task worktrees symlink the primary checkout's
  // node_modules). Without this, esbuild embeds absolute paths in the bundle and
  // `--check` reports every chunk as changed on worktrees while CI stays green.
  preserveSymlinks: true,
  // GitHub-hosted Ubuntu runners currently expose Node 20 to shell steps.
  target: 'node20',
  tsconfig: 'tsconfig.json',
  entryNames: '[name]',
  chunkNames: 'chunks/[name]-[hash]',
  outExtension: { '.js': '.mjs' },
  banner: { js: esmCompatibilityBanner },
  minifySyntax: true,
  minifyWhitespace: true,
  // Keep identifiers readable so production stack traces remain useful.
  minifyIdentifiers: false,
  legalComments: 'eof',
  metafile: true,
  logLevel: 'warning',
});

const totalBytes = Object.values(result.metafile.outputs).reduce(
  (total, output) => total + output.bytes,
  0
);
console.log(
  `[build-cron-bundles] ${Object.keys(entryPoints).length} entries, ${(
    totalBytes /
    1024 /
    1024
  ).toFixed(1)} MiB total`
);

const nativeLibsqlBundleReferences = [];
for (const output of Object.keys(result.metafile.outputs).filter((path) => path.endsWith('.mjs'))) {
  const source = await readFile(output, 'utf8');
  if (/@libsql\/(?:darwin|linux|win32)|\brequireNative\b/.test(source)) {
    nativeLibsqlBundleReferences.push(output);
  }
}
if (nativeLibsqlBundleReferences.length) {
  throw new Error(
    `Cron bundles must not load platform-specific libSQL bindings: ${nativeLibsqlBundleReferences.join(', ')}. ` +
      "Use '@libsql/client/web' for code that runs from committed bundles."
  );
}

if (check) {
  async function files(root, directory = root) {
    const entries = await readdir(directory, { withFileTypes: true });
    const nested = await Promise.all(
      entries.map(async (entry) => {
        const path = join(directory, entry.name);
        return entry.isDirectory() ? files(root, path) : [relative(root, path)];
      })
    );
    return nested.flat().sort();
  }

  try {
    const generated = await files(outdir);
    const committed = await files(committedOutdir);
    const missing = generated.filter((path) => !committed.includes(path));
    const obsolete = committed.filter((path) => !generated.includes(path));
    const changed = [];
    for (const path of generated.filter((entry) => committed.includes(entry))) {
      const [actual, expected] = await Promise.all([
        readFile(join(outdir, path)),
        readFile(join(committedOutdir, path)),
      ]);
      if (!actual.equals(expected)) changed.push(path);
    }
    if (missing.length || obsolete.length || changed.length) {
      throw new Error(
        `Committed cron bundles are stale. Run npm run build:cron.\n` +
          [
            ...missing.map((path) => `missing: ${path}`),
            ...obsolete.map((path) => `obsolete: ${path}`),
            ...changed.map((path) => `changed: ${path}`),
          ].join('\n')
      );
    }
    console.log('[build-cron-bundles] committed bundles match source');
  } finally {
    await rm(outdir, { recursive: true, force: true });
  }
}
