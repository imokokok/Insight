import { createHash } from 'node:crypto';

const SHA_PATTERN = /^[a-f0-9]{40,64}$/;
const MAX_DIAGNOSTIC_PATHS = 10_000;

/**
 * Parse `git status --porcelain=v1 -uall -z` output without invoking Git or a
 * remote. Rename/copy entries contribute both paths to the dirty path set.
 */
export function parsePorcelainStatus(output) {
  if (!(output instanceof Uint8Array)) {
    throw new Error('Git status output must be bytes');
  }

  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(output);
  } catch {
    throw new Error('Git status paths are not valid UTF-8');
  }

  const entries = text.split('\0');
  const paths = new Set();
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry === '') continue;
    if (entry.length < 4 || entry[2] !== ' ') {
      throw new Error('Git status output contains an invalid porcelain entry');
    }
    const status = entry.slice(0, 2);
    const path = entry.slice(3);
    if (path.length === 0 || status === '  ') {
      throw new Error('Git status output contains an empty path or status');
    }
    paths.add(validateRelativePath(path, 'Git status path'));
    if (status.includes('R') || status.includes('C')) {
      const originalPath = entries[index + 1];
      if (!originalPath) throw new Error('Git rename/copy entry has no original path');
      paths.add(validateRelativePath(originalPath, 'Git rename/copy source path'));
      index += 1;
    }
    if (paths.size > MAX_DIAGNOSTIC_PATHS) {
      throw new Error(`Git status exceeds the ${MAX_DIAGNOSTIC_PATHS}-path diagnostic limit`);
    }
  }
  return Object.freeze([...paths].sort(compareStrings));
}

/** Build an immutable claim-vs-dirty-path snapshot from caller-supplied local metadata. */
export function buildLocalClaimDiagnostic({
  claim,
  worktree,
  head,
  branch,
  dirtyPaths,
  observedAt,
}) {
  if (!claim || typeof claim !== 'object' || Array.isArray(claim)) {
    throw new Error('Local task claim must be an object');
  }
  if (typeof claim.slug !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,39}$/.test(claim.slug)) {
    throw new Error('Local task claim slug is invalid');
  }
  if (!Array.isArray(claim.paths) || claim.paths.length === 0) {
    throw new Error('Local task claim must contain declared paths');
  }
  const claimedPaths = normalizePathSet(claim.paths, 'Declared claim paths');
  const dirtyPathSet = normalizePathSet(dirtyPaths, 'Dirty paths');
  if (typeof worktree !== 'string' || !worktree.startsWith('/')) {
    throw new Error('Local worktree path must be absolute');
  }
  if (typeof branch !== 'string' || branch.length === 0 || branch.startsWith('-')) {
    throw new Error('Local worktree branch is invalid');
  }
  if (typeof head !== 'string' || !SHA_PATTERN.test(head)) {
    throw new Error('Local worktree HEAD must be a hexadecimal commit SHA');
  }
  if (
    typeof observedAt !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(observedAt) ||
    new Date(observedAt).toISOString() !== observedAt
  ) {
    throw new Error('Observation time must be a canonical UTC timestamp');
  }

  const claimed = new Set(claimedPaths);
  const dirty = new Set(dirtyPathSet);
  const claimedDirtyPaths = claimedPaths.filter((path) => dirty.has(path));
  const claimedCleanPaths = claimedPaths.filter((path) => !dirty.has(path));
  const dirtyUnclaimedPaths = dirtyPathSet.filter((path) => !claimed.has(path));
  const dirtyPathSetSha256 = createHash('sha256')
    .update(dirtyPathSet.join('\0'), 'utf8')
    .digest('hex');

  return Object.freeze({
    version: 1,
    mode: 'local-only',
    observedAt,
    task: Object.freeze({
      slug: claim.slug,
      branch,
      worktree,
      head,
      claimCreatedAt: typeof claim.createdAt === 'string' ? claim.createdAt : null,
      claimUpdatedAt: typeof claim.updatedAt === 'string' ? claim.updatedAt : null,
    }),
    declaredPathCount: claimedPaths.length,
    dirtyPathCount: dirtyPathSet.length,
    claimedDirtyCount: claimedDirtyPaths.length,
    claimedCleanCount: claimedCleanPaths.length,
    dirtyUnclaimedCount: dirtyUnclaimedPaths.length,
    dirtyPathSetSha256,
    dirtyPathSetSha256Scope: 'sorted relative pathnames only; file contents are not hashed',
    claimedDirtyPaths: Object.freeze(claimedDirtyPaths),
    claimedCleanPaths: Object.freeze(claimedCleanPaths),
    dirtyUnclaimedPaths: Object.freeze(dirtyUnclaimedPaths),
    historicalProvenance: 'not available from this current-state diagnostic',
  });
}

function normalizePathSet(paths, label) {
  if (!Array.isArray(paths) || paths.length > MAX_DIAGNOSTIC_PATHS) {
    throw new Error(`${label} must be an array of at most ${MAX_DIAGNOSTIC_PATHS} paths`);
  }
  const normalized = [];
  for (let index = 0; index < paths.length; index += 1) {
    if (!Object.hasOwn(paths, index)) throw new Error(`${label} must not be sparse`);
    normalized.push(validateRelativePath(paths[index], label));
  }
  if (new Set(normalized).size !== normalized.length) {
    throw new Error(`${label} contains duplicate paths`);
  }
  return Object.freeze([...normalized].sort(compareStrings));
}

function validateRelativePath(path, label) {
  if (
    typeof path !== 'string' ||
    path.length === 0 ||
    path.startsWith('/') ||
    path.includes('\0') ||
    path.includes('\\') ||
    path.split('/').some((part) => part === '' || part === '.' || part === '..')
  ) {
    throw new Error(`${label} contains an invalid relative path`);
  }
  return path;
}

function compareStrings(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}
