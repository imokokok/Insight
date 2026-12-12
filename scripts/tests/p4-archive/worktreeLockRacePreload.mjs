import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';

const root = fs.realpathSync(process.env.INSIGHT_LOCK_TEST_ROOT);
const role = process.env.INSIGHT_LOCK_TEST_ROLE;
const mode = process.env.INSIGHT_LOCK_TEST_MODE;
const stalePathInput = resolve(process.env.INSIGHT_LOCK_TEST_STALE_PATH);
const stalePath = fs.existsSync(stalePathInput)
  ? fs.realpathSync(stalePathInput)
  : join(fs.realpathSync(dirname(stalePathInput)), basename(stalePathInput));
const gatePath = resolve(join(root, '.git', 'insight-wt.lock.acquire'));
const recoveryPath = resolve(join(gatePath, '.recovery'));
const claimPath = fs.realpathSync(process.env.INSIGHT_LOCK_TEST_CLAIM_PATH);
const originalExistsSync = fs.existsSync.bind(fs);
const originalLstatSync = fs.lstatSync.bind(fs);
const originalMkdirSync = fs.mkdirSync.bind(fs);
const originalRmSync = fs.rmSync.bind(fs);
const originalStatSync = fs.statSync.bind(fs);
const originalWriteFileSync = fs.writeFileSync.bind(fs);
const waitArray = new Int32Array(new SharedArrayBuffer(4));
let sawInitialLock = false;

function mark(name) {
  originalWriteFileSync(join(root, name), String(Date.now()));
}

function waitForAny(names) {
  const deadline = Date.now() + 10_000;
  while (!names.some((name) => originalExistsSync(join(root, name)))) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for lock-race barrier');
    Atomics.wait(waitArray, 0, 0, 10);
  }
}

fs.mkdirSync = (path, ...args) => {
  const resolvedPath = resolve(String(path));
  if (mode === 'target-stale' && resolvedPath === gatePath && role === 'a') {
    const result = originalMkdirSync(path, ...args);
    mark('a-gate-owned');
    return result;
  }
  if (mode === 'target-stale' && resolvedPath === gatePath && role === 'b') {
    mark('b-gate-attempt');
    waitForAny(['a-gate-owned']);
  }
  if (mode === 'gate-stale' && resolvedPath === recoveryPath && role === 'a') {
    const result = originalMkdirSync(path, ...args);
    mark('a-recovery-owned');
    return result;
  }
  if (mode === 'gate-stale' && resolvedPath === recoveryPath && role === 'b') {
    mark('b-recovery-attempt');
    waitForAny(['a-recovery-owned']);
  }
  if (mode === 'manual-recovery' && resolvedPath === gatePath && role === 'recovery') {
    const result = originalMkdirSync(path, ...args);
    mark('recovery-gate-owned');
    return result;
  }
  if (mode === 'manual-recovery' && resolvedPath === gatePath && role === 'manager') {
    mark('manager-gate-attempt');
    waitForAny(['recovery-removing-lock']);
  }
  return originalMkdirSync(path, ...args);
};

function observeLockStat(path) {
  if (resolve(String(path)) !== stalePath || sawInitialLock) return;
  sawInitialLock = true;
  if (role === 'a') {
    mark('a-saw-stale');
    waitForAny(mode === 'target-stale' ? ['b-saw-stale', 'b-gate-attempt'] : ['b-saw-stale']);
  } else if (role === 'b') {
    mark('b-saw-stale');
    waitForAny(mode === 'target-stale' ? ['a-entered'] : ['a-marker-ready']);
  }
}

fs.statSync = (path, ...args) => {
  const result = originalStatSync(path, ...args);
  observeLockStat(path);
  return result;
};

fs.lstatSync = (path, ...args) => {
  const result = originalLstatSync(path, ...args);
  observeLockStat(path);
  return result;
};

fs.writeFileSync = (path, data, ...args) => {
  const result = originalWriteFileSync(path, data, ...args);
  if (
    mode === 'normal-release-content' &&
    role === 'manager' &&
    resolve(String(path)) === resolve(join(stalePath, 'meta.json'))
  ) {
    originalWriteFileSync(join(stalePath, 'unexpected.txt'), 'preserve');
  }
  if (
    mode === 'normal-release-nested-metadata' &&
    role === 'manager' &&
    resolve(String(path)) === resolve(join(stalePath, 'meta.json'))
  ) {
    originalRmSync(join(stalePath, 'meta.json'));
    originalMkdirSync(join(stalePath, 'meta.json'));
    originalWriteFileSync(join(stalePath, 'meta.json', 'extra.txt'), 'preserve');
  }
  if (
    mode === 'manual-recovery' &&
    role === 'manager' &&
    resolve(String(path)) === resolve(join(stalePath, 'meta.json'))
  ) {
    mark('manager-lock-created');
  }
  if (
    mode === 'gate-stale' &&
    role === 'a' &&
    resolve(String(path)) === resolve(join(recoveryPath, 'meta.json'))
  ) {
    mark('a-marker-ready');
    waitForAny(['b-recovery-attempt']);
  }
  return result;
};

fs.rmSync = (path, ...args) => {
  if (mode === 'manual-recovery' && role === 'recovery' && resolve(String(path)) === stalePath) {
    mark('recovery-removing-lock');
    waitForAny(['manager-gate-attempt']);
    mark('recovery-entered');
    if (originalExistsSync(join(root, 'manager-lock-created'))) {
      mark('recovery-removed-replacement');
    }
    const result = originalRmSync(path, ...args);
    mark('recovery-exited');
    return result;
  }
  if (mode === 'manual-recovery' && role === 'manager' && resolve(String(path)) === claimPath) {
    mark('manager-entered');
    if (!originalExistsSync(join(root, 'recovery-exited'))) mark('overlap');
  }
  if (resolve(String(path)) === claimPath) {
    mark(role + '-entered');
    if (role === 'a') {
      Atomics.wait(waitArray, 0, 0, 500);
      mark('a-exited');
    } else if (role === 'b' && !originalExistsSync(join(root, 'a-exited'))) {
      mark('overlap');
    }
  }
  return originalRmSync(path, ...args);
};

syncBuiltinESMExports();
