import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('worktree manager serializes concurrent stale-lock recovery in an isolated repository', async () => {
  const root = await mkdtemp(join(tmpdir(), 'insight-p4-stale-lock-race-test-'));
  const lockDirectory = join(root, '.git', 'insight-wt.lock');
  const taskDirectory = join(root, '.git', 'insight-tasks');
  const claimPath = join(taskDirectory, 'p4-lock-race.json');
  const preloadPath = fileURLToPath(new URL('./worktreeLockRacePreload.mjs', import.meta.url));

  try {
    execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'ignore', timeout: 5_000 });
    await mkdir(lockDirectory);
    await mkdir(taskDirectory);
    await writeFile(claimPath, '{}\n');
    const staleTime = new Date(Date.now() - 24 * 60 * 60 * 1_000);
    await writeFile(
      join(lockDirectory, 'meta.json'),
      JSON.stringify({
        pid: Number.MAX_SAFE_INTEGER,
        command: 'dead stale target owner',
        startedAt: Date.now() - 24 * 60 * 60 * 1_000,
      })
    );
    await utimes(join(lockDirectory, 'meta.json'), staleTime, staleTime);
    await utimes(lockDirectory, staleTime, staleTime);

    const results = await runLockRace({
      root,
      preloadPath,
      stalePath: lockDirectory,
      claimPath,
      mode: 'target-stale',
    });
    await assertLockRaceSerialized(results, root, lockDirectory);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('manual target-lock recovery holds the acquisition gate until removal completes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'insight-p4-manual-recovery-race-test-'));
  const lockDirectory = join(root, '.git', 'insight-wt.lock');
  const taskDirectory = join(root, '.git', 'insight-tasks');
  const claimPath = join(taskDirectory, 'p4-lock-race.json');
  const managerPath = fileURLToPath(new URL('../../worktree.mjs', import.meta.url));
  const preloadPath = fileURLToPath(new URL('./worktreeLockRacePreload.mjs', import.meta.url));
  const children: ChildProcess[] = [];

  try {
    execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'ignore', timeout: 5_000 });
    await mkdir(lockDirectory);
    await mkdir(taskDirectory);
    await writeFile(claimPath, '{}\n');
    const staleTime = new Date(Date.now() - 24 * 60 * 60 * 1_000);
    await writeFile(
      join(lockDirectory, 'meta.json'),
      JSON.stringify({
        pid: Number.MAX_SAFE_INTEGER,
        command: 'dead stale target owner',
        startedAt: Date.now() - 24 * 60 * 60 * 1_000,
      })
    );
    await utimes(join(lockDirectory, 'meta.json'), staleTime, staleTime);
    await utimes(lockDirectory, staleTime, staleTime);

    const shown = runCli(root, managerPath, ['lock-recover', 'show', 'repo']);
    assert.equal(shown.status, 0, shown.stderr);
    const state = JSON.parse(shown.stdout);
    assert.equal(state.lock.stale, true);

    const recovery = startManualRecoveryRaceCommand({
      root,
      managerPath,
      preloadPath,
      stalePath: lockDirectory,
      claimPath,
      role: 'recovery',
      args: [
        'lock-recover',
        'apply',
        'repo',
        '--lock-id',
        state.lock.identity,
        '--confirm-quiesced',
      ],
    });
    children.push(recovery.child);
    await waitForTestMarker(root, 'recovery-gate-owned');

    const manager = startManualRecoveryRaceCommand({
      root,
      managerPath,
      preloadPath,
      stalePath: lockDirectory,
      claimPath,
      role: 'manager',
      args: ['release', 'p4-lock-race'],
    });
    children.push(manager.child);
    await waitForTestMarker(root, 'manager-gate-attempt');

    const [recoveryResult, managerResult] = await Promise.all([recovery.result, manager.result]);
    assert.deepEqual([recoveryResult.code, managerResult.code], [0, 0]);
    assert.equal(recoveryResult.timedOut || managerResult.timedOut, false);
    assert.equal(await pathExists(join(root, 'recovery-entered')), true);
    assert.equal(await pathExists(join(root, 'recovery-exited')), true);
    assert.equal(await pathExists(join(root, 'manager-entered')), true);
    assert.equal(await pathExists(join(root, 'overlap')), false);
    assert.equal(await pathExists(join(root, 'recovery-removed-replacement')), false);
    await assert.rejects(stat(lockDirectory), { code: 'ENOENT' });
    await assert.rejects(stat(lockDirectory + '.acquire'), { code: 'ENOENT' });
    await assert.rejects(stat(claimPath), { code: 'ENOENT' });
  } finally {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    }
    await Promise.all(children.map(waitForClose));
    await rm(root, { recursive: true, force: true });
  }
});

test('automatic stale main-lock cleanup refuses unexpected directory contents', async () => {
  const root = await mkdtemp(join(tmpdir(), 'insight-p4-stale-lock-contents-test-'));
  const lockDirectory = join(root, '.git', 'insight-wt.lock');
  const metadataPath = join(lockDirectory, 'meta.json');
  const unexpectedPath = join(lockDirectory, 'unexpected.txt');
  const managerPath = fileURLToPath(new URL('../../worktree.mjs', import.meta.url));

  try {
    execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'ignore', timeout: 5_000 });
    await mkdir(lockDirectory);
    const owner = {
      pid: Number.MAX_SAFE_INTEGER,
      command: 'dead stale owner',
      startedAt: Date.now() - 24 * 60 * 60 * 1_000,
    };
    await writeFile(metadataPath, JSON.stringify(owner));
    await writeFile(unexpectedPath, 'preserve unexpected lock data\n');
    const staleTime = new Date(Date.now() - 24 * 60 * 60 * 1_000);
    await utimes(metadataPath, staleTime, staleTime);
    await utimes(lockDirectory, staleTime, staleTime);

    const result = runCli(root, managerPath, ['release', 'stale-lock-with-extra-content']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /unexpected files in lock state/);
    assert.deepEqual(JSON.parse(await readFile(metadataPath, 'utf8')), owner);
    assert.equal(await readFile(unexpectedPath, 'utf8'), 'preserve unexpected lock data\n');
    assert.equal((await stat(lockDirectory)).isDirectory(), true);
    await assert.rejects(stat(lockDirectory + '.acquire'), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('worktree manager safely reclaims a killed acquisition-gate owner with concurrent cleaners', async () => {
  const root = await mkdtemp(join(tmpdir(), 'insight-p4-killed-gate-test-'));
  const lockDirectory = join(root, '.git', 'insight-wt.lock');
  const gateDirectory = lockDirectory + '.acquire';
  const taskDirectory = join(root, '.git', 'insight-tasks');
  const claimPath = join(taskDirectory, 'p4-lock-race.json');
  const preloadPath = fileURLToPath(new URL('./worktreeLockRacePreload.mjs', import.meta.url));
  let killedGateOwner;

  try {
    execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'ignore', timeout: 5_000 });
    await mkdir(taskDirectory);
    await writeFile(claimPath, '{}\n');
    killedGateOwner = await createKilledDirectory(root, gateDirectory, {
      command: 'killed gate owner',
      startedAt: Date.now(),
      token: 'killed-gate-token',
    });
    const staleTime = new Date(Date.now() - 24 * 60 * 60 * 1_000);
    await writeFile(
      join(gateDirectory, 'meta.json'),
      JSON.stringify({
        pid: killedGateOwner.pid,
        command: 'killed gate owner',
        startedAt: Date.now() - 24 * 60 * 60 * 1_000,
        token: 'killed-gate-token',
      })
    );
    await utimes(join(gateDirectory, 'meta.json'), staleTime, staleTime);
    await utimes(gateDirectory, staleTime, staleTime);

    const results = await runLockRace({
      root,
      preloadPath,
      stalePath: gateDirectory,
      claimPath,
      mode: 'gate-stale',
    });
    await assertLockRaceSerialized(results, root, lockDirectory);
    assert.match(
      results.map(({ stdout, stderr }) => stdout + stderr).join('\n'),
      /cleared abandoned acquisition gate/
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('worktree manager preserves a live lock with stale directory and metadata timestamps', async () => {
  const root = await mkdtemp(join(tmpdir(), 'insight-p4-live-lock-test-'));
  const lockDirectory = join(root, '.git', 'insight-wt.lock');
  const metadataPath = join(lockDirectory, 'meta.json');
  const managerPath = fileURLToPath(new URL('../../worktree.mjs', import.meta.url));

  try {
    execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'ignore', timeout: 5_000 });
    await mkdir(lockDirectory);
    const owner = {
      pid: process.pid,
      command: 'live-lock-test',
      startedAt: Date.now() - 86_400_000,
    };
    await writeFile(metadataPath, JSON.stringify(owner));
    const staleTime = new Date(Date.now() - 24 * 60 * 60 * 1_000);
    await utimes(metadataPath, staleTime, staleTime);
    await utimes(lockDirectory, staleTime, staleTime);

    const result = spawnSync(process.execPath, [managerPath, 'release', 'missing-live-lock-test'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 1_500,
    });
    assert.equal(
      (result.error as NodeJS.ErrnoException | undefined)?.code,
      'ETIMEDOUT',
      `${result.stdout ?? ''}\n${result.stderr ?? ''}`
    );
    assert.deepEqual(JSON.parse(await readFile(metadataPath, 'utf8')), owner);
    assert.equal((await stat(lockDirectory)).isDirectory(), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('worktree manager preserves fresh metadata for a dead owner in an isolated repository', async () => {
  const root = await mkdtemp(join(tmpdir(), 'insight-p4-fresh-lock-test-'));
  const lockDirectory = join(root, '.git', 'insight-wt.lock');
  const metadataPath = join(lockDirectory, 'meta.json');
  const managerPath = fileURLToPath(new URL('../../worktree.mjs', import.meta.url));

  try {
    execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'ignore', timeout: 5_000 });
    await mkdir(lockDirectory);
    const owner = {
      pid: Number.MAX_SAFE_INTEGER,
      command: 'fresh-lock-test',
      startedAt: Date.now(),
    };
    await writeFile(metadataPath, JSON.stringify(owner));
    const staleTime = new Date(Date.now() - 24 * 60 * 60 * 1_000);
    await utimes(lockDirectory, staleTime, staleTime);

    const result = spawnSync(
      process.execPath,
      [managerPath, 'release', 'missing-fresh-lock-test'],
      { cwd: root, encoding: 'utf8', timeout: 1_500 }
    );
    assert.equal(
      (result.error as NodeJS.ErrnoException | undefined)?.code,
      'ETIMEDOUT',
      `${result.stdout ?? ''}\n${result.stderr ?? ''}`
    );
    assert.deepEqual(JSON.parse(await readFile(metadataPath, 'utf8')), owner);
    assert.equal((await stat(lockDirectory)).isDirectory(), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('lock-recover refuses live owners and fresh gate metadata even with explicit confirmation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'insight-p4-protected-gate-test-'));
  const gateDirectory = join(root, '.git', 'insight-wt.lock.acquire');
  const metadataPath = join(gateDirectory, 'meta.json');
  const managerPath = fileURLToPath(new URL('../../worktree.mjs', import.meta.url));
  const token = 'protected-gate-token';

  try {
    execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'ignore', timeout: 5_000 });
    await mkdir(gateDirectory);
    const liveOwner = {
      pid: process.pid,
      command: 'live gate owner',
      startedAt: Date.now(),
      token,
    };
    await writeFile(metadataPath, JSON.stringify(liveOwner));
    const liveResult = runCli(root, managerPath, [
      'lock-recover',
      'apply',
      'repo',
      '--gate-token',
      token,
      '--confirm-quiesced',
    ]);
    assert.equal(liveResult.status, 1);
    assert.match(liveResult.stderr, /still alive/);
    assert.deepEqual(JSON.parse(await readFile(metadataPath, 'utf8')), liveOwner);

    const freshDeadOwner = {
      ...liveOwner,
      pid: Number.MAX_SAFE_INTEGER,
      command: 'fresh dead gate owner',
      startedAt: Date.now(),
    };
    await writeFile(metadataPath, JSON.stringify(freshDeadOwner));
    const freshResult = runCli(root, managerPath, [
      'lock-recover',
      'apply',
      'repo',
      '--gate-token',
      token,
      '--confirm-quiesced',
    ]);
    assert.equal(freshResult.status, 1);
    assert.match(freshResult.stderr, /fresh/);
    assert.deepEqual(JSON.parse(await readFile(metadataPath, 'utf8')), freshDeadOwner);
    assert.equal((await stat(gateDirectory)).isDirectory(), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('lock-recover requires quiescence and the exact identity for an incomplete gate', async () => {
  const root = await mkdtemp(join(tmpdir(), 'insight-p4-incomplete-gate-test-'));
  const lockDirectory = join(root, '.git', 'insight-wt.lock');
  const gateDirectory = lockDirectory + '.acquire';
  const managerPath = fileURLToPath(new URL('../../worktree.mjs', import.meta.url));

  try {
    execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'ignore', timeout: 5_000 });
    await createKilledDirectory(root, gateDirectory);
    const staleTime = new Date(Date.now() - 24 * 60 * 60 * 1_000);
    await utimes(gateDirectory, staleTime, staleTime);

    const shown = runCli(root, managerPath, ['lock-recover', 'show', 'repo']);
    assert.equal(shown.status, 0, shown.stderr);
    const state = JSON.parse(shown.stdout);
    assert.equal(state.gate.owner, null);
    assert.equal(state.marker.exists, false);

    const arbitraryPath = runCli(root, managerPath, [
      'lock-recover',
      'apply',
      '../../outside',
      '--gate-id',
      state.gate.identity,
      '--confirm-quiesced',
    ]);
    assert.equal(arbitraryPath.status, 1);
    assert.match(arbitraryPath.stderr, /repo.*named lock key/);
    assert.equal((await stat(gateDirectory)).isDirectory(), true);

    const noConfirmation = runCli(root, managerPath, [
      'lock-recover',
      'apply',
      'repo',
      '--gate-id',
      state.gate.identity,
    ]);
    assert.equal(noConfirmation.status, 1);
    assert.match(noConfirmation.stderr, /--confirm-quiesced/);
    assert.equal((await stat(gateDirectory)).isDirectory(), true);

    const wrongIdentity = runCli(root, managerPath, [
      'lock-recover',
      'apply',
      'repo',
      '--gate-id',
      'wrong-identity',
      '--confirm-quiesced',
    ]);
    assert.equal(wrongIdentity.status, 1);
    assert.match(wrongIdentity.stderr, /identity mismatch/);
    assert.equal((await stat(gateDirectory)).isDirectory(), true);

    const recovered = runCli(root, managerPath, [
      'lock-recover',
      'apply',
      'repo',
      '--gate-id',
      state.gate.identity,
      '--confirm-quiesced',
    ]);
    assert.equal(recovered.status, 0, recovered.stderr);
    await assert.rejects(stat(gateDirectory), { code: 'ENOENT' });
    assert.equal(runCli(root, managerPath, ['release', 'incomplete-gate-test']).status, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('lock-recover clears only a matching dead recovery-marker owner before automatic retry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'insight-p4-dead-recovery-marker-test-'));
  const lockDirectory = join(root, '.git', 'insight-wt.lock');
  const gateDirectory = lockDirectory + '.acquire';
  const recoveryDirectory = join(gateDirectory, '.recovery');
  const managerPath = fileURLToPath(new URL('../../worktree.mjs', import.meta.url));
  const gateToken = 'killed-gate-owner-token';
  const markerToken = 'killed-recovery-owner-token';

  try {
    execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'ignore', timeout: 5_000 });
    const gateOwner = await createKilledDirectory(root, gateDirectory, {
      command: 'killed gate owner',
      startedAt: Date.now(),
      token: gateToken,
    });
    const markerOwner = await createKilledDirectory(root, recoveryDirectory, {
      command: 'killed recovery owner',
      startedAt: Date.now(),
      token: markerToken,
      gateToken,
    });
    const staleTime = new Date(Date.now() - 24 * 60 * 60 * 1_000);
    await writeFile(
      join(gateDirectory, 'meta.json'),
      JSON.stringify({
        pid: gateOwner.pid,
        command: 'killed gate owner',
        startedAt: Date.now() - 24 * 60 * 60 * 1_000,
        token: gateToken,
      })
    );
    await writeFile(
      join(recoveryDirectory, 'meta.json'),
      JSON.stringify({
        pid: markerOwner.pid,
        command: 'killed recovery owner',
        startedAt: Date.now() - 24 * 60 * 60 * 1_000,
        token: markerToken,
        gateToken,
      })
    );
    await utimes(join(gateDirectory, 'meta.json'), staleTime, staleTime);
    await utimes(gateDirectory, staleTime, staleTime);
    await utimes(join(recoveryDirectory, 'meta.json'), staleTime, staleTime);
    await utimes(recoveryDirectory, staleTime, staleTime);

    const shown = runCli(root, managerPath, ['lock-recover', 'show', 'repo']);
    assert.equal(shown.status, 0, shown.stderr);
    const state = JSON.parse(shown.stdout);
    assert.equal(state.gate.owner.token, gateToken);
    assert.equal(state.marker.owner.token, markerToken);

    const noConfirmation = runCli(root, managerPath, [
      'lock-recover',
      'apply',
      'repo',
      '--gate-token',
      gateToken,
      '--marker-token',
      markerToken,
    ]);
    assert.equal(noConfirmation.status, 1);
    assert.equal((await stat(recoveryDirectory)).isDirectory(), true);

    const wrongToken = runCli(root, managerPath, [
      'lock-recover',
      'apply',
      'repo',
      '--gate-token',
      gateToken,
      '--marker-token',
      'wrong-token',
      '--confirm-quiesced',
    ]);
    assert.equal(wrongToken.status, 1);
    assert.match(wrongToken.stderr, /identity mismatch/);
    assert.equal((await stat(recoveryDirectory)).isDirectory(), true);

    const recoveredMarker = runCli(root, managerPath, [
      'lock-recover',
      'apply',
      'repo',
      '--gate-token',
      gateToken,
      '--marker-token',
      markerToken,
      '--confirm-quiesced',
    ]);
    assert.equal(recoveredMarker.status, 0, recoveredMarker.stderr);
    await assert.rejects(stat(recoveryDirectory), { code: 'ENOENT' });
    await assert.rejects(stat(gateDirectory), { code: 'ENOENT' });

    const retry = runCli(root, managerPath, ['release', 'dead-recovery-marker-test']);
    assert.equal(
      retry.status,
      0,
      retry.stdout +
        retry.stderr +
        '\n' +
        runCli(root, managerPath, ['lock-recover', 'show', 'repo']).stdout
    );
    await assert.rejects(stat(gateDirectory), { code: 'ENOENT' });
    await assert.rejects(stat(lockDirectory), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('lock-recover clears an incomplete recovery marker by inode after its owner crashes before metadata', async () => {
  const root = await mkdtemp(join(tmpdir(), 'insight-p4-incomplete-recovery-marker-test-'));
  const lockDirectory = join(root, '.git', 'insight-wt.lock');
  const gateDirectory = lockDirectory + '.acquire';
  const recoveryDirectory = join(gateDirectory, '.recovery');
  const managerPath = fileURLToPath(new URL('../../worktree.mjs', import.meta.url));
  const gateToken = 'dead-owner-before-recovery-token';

  try {
    execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'ignore', timeout: 5_000 });
    const gateOwner = await createKilledDirectory(root, gateDirectory, {
      command: 'killed gate owner',
      startedAt: Date.now(),
      token: gateToken,
    });
    await createKilledDirectory(root, recoveryDirectory);
    const staleTime = new Date(Date.now() - 24 * 60 * 60 * 1_000);
    await writeFile(
      join(gateDirectory, 'meta.json'),
      JSON.stringify({
        pid: gateOwner.pid,
        command: 'killed gate owner',
        startedAt: Date.now() - 24 * 60 * 60 * 1_000,
        token: gateToken,
      })
    );
    await utimes(join(gateDirectory, 'meta.json'), staleTime, staleTime);
    await utimes(gateDirectory, new Date(), new Date());
    await utimes(recoveryDirectory, staleTime, staleTime);

    const shown = runCli(root, managerPath, ['lock-recover', 'show', 'repo']);
    assert.equal(shown.status, 0, shown.stderr);
    const state = JSON.parse(shown.stdout);
    assert.equal(state.marker.owner, null);
    assert.equal(state.gate.stale, false);
    assert.equal(state.gate.manualStale, false);
    assert.equal(state.marker.manualStale, true);
    assert.ok(state.marker.identity);

    const freshGateRecovery = runCli(root, managerPath, [
      'lock-recover',
      'apply',
      'repo',
      '--gate-token',
      gateToken,
      '--marker-id',
      state.marker.identity,
      '--confirm-quiesced',
    ]);
    assert.equal(freshGateRecovery.status, 1);
    assert.match(freshGateRecovery.stderr, /fresh/);
    assert.equal((await stat(gateDirectory)).isDirectory(), true);
    assert.equal((await stat(recoveryDirectory)).isDirectory(), true);

    await utimes(gateDirectory, staleTime, staleTime);
    const staleShown = runCli(root, managerPath, ['lock-recover', 'show', 'repo']);
    assert.equal(staleShown.status, 0, staleShown.stderr);
    const staleState = JSON.parse(staleShown.stdout);
    assert.equal(staleState.gate.manualStale, true);
    assert.equal(staleState.marker.manualStale, true);
    const recoveredMarker = runCli(root, managerPath, [
      'lock-recover',
      'apply',
      'repo',
      '--gate-token',
      gateToken,
      '--marker-id',
      staleState.marker.identity,
      '--confirm-quiesced',
    ]);
    assert.equal(recoveredMarker.status, 0, recoveredMarker.stderr);
    await assert.rejects(stat(recoveryDirectory), { code: 'ENOENT' });
    await assert.rejects(stat(gateDirectory), { code: 'ENOENT' });

    const retry = runCli(root, managerPath, ['release', 'incomplete-recovery-marker-test']);
    assert.equal(
      retry.status,
      0,
      retry.stdout +
        retry.stderr +
        '\n' +
        runCli(root, managerPath, ['lock-recover', 'show', 'repo']).stdout
    );
    await assert.rejects(stat(gateDirectory), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('lock-recover refuses a fresh ownerless acquisition gate even with its exact identity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'insight-p4-fresh-ownerless-gate-test-'));
  const gateDirectory = join(root, '.git', 'insight-wt.lock.acquire');
  const managerPath = fileURLToPath(new URL('../../worktree.mjs', import.meta.url));

  try {
    execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'ignore', timeout: 5_000 });
    await mkdir(gateDirectory);
    const shown = runCli(root, managerPath, ['lock-recover', 'show', 'repo']);
    assert.equal(shown.status, 0, shown.stderr);
    const state = JSON.parse(shown.stdout);
    assert.equal(state.gate.owner, null);
    assert.equal(state.gate.manualStale, false);

    const result = runCli(root, managerPath, [
      'lock-recover',
      'apply',
      'repo',
      '--gate-id',
      state.gate.identity,
      '--confirm-quiesced',
    ]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /fresh/);
    assert.equal((await stat(gateDirectory)).isDirectory(), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('lock-recover refuses a fresh ownerless recovery marker and freshly touched gate with old metadata', async () => {
  const root = await mkdtemp(join(tmpdir(), 'insight-p4-fresh-ownerless-marker-test-'));
  const gateDirectory = join(root, '.git', 'insight-wt.lock.acquire');
  const recoveryDirectory = join(gateDirectory, '.recovery');
  const managerPath = fileURLToPath(new URL('../../worktree.mjs', import.meta.url));
  const gateToken = 'stale-gate-with-fresh-marker';

  try {
    execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'ignore', timeout: 5_000 });
    const owner = await createKilledDirectory(root, gateDirectory, {
      command: 'killed gate owner',
      startedAt: Date.now(),
      token: gateToken,
    });
    const staleTime = new Date(Date.now() - 24 * 60 * 60 * 1_000);
    await writeFile(
      join(gateDirectory, 'meta.json'),
      JSON.stringify({
        pid: owner.pid,
        command: 'killed gate owner',
        startedAt: Date.now() - 24 * 60 * 60 * 1_000,
        token: gateToken,
      })
    );
    await utimes(join(gateDirectory, 'meta.json'), staleTime, staleTime);
    await utimes(gateDirectory, staleTime, staleTime);
    await mkdir(recoveryDirectory);

    const shown = runCli(root, managerPath, ['lock-recover', 'show', 'repo']);
    assert.equal(shown.status, 0, shown.stderr);
    const state = JSON.parse(shown.stdout);
    assert.equal(state.gate.manualStale, false);
    assert.equal(state.marker.owner, null);
    assert.equal(state.marker.manualStale, false);

    const result = runCli(root, managerPath, [
      'lock-recover',
      'apply',
      'repo',
      '--gate-token',
      gateToken,
      '--marker-id',
      state.marker.identity,
      '--confirm-quiesced',
    ]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /fresh/);
    assert.equal((await stat(gateDirectory)).isDirectory(), true);
    assert.equal((await stat(recoveryDirectory)).isDirectory(), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('lock-recover protects fresh and live main locks, then clears a stale ownerless main lock', async () => {
  const root = await mkdtemp(join(tmpdir(), 'insight-p4-main-lock-recovery-test-'));
  const lockDirectory = join(root, '.git', 'insight-wt.lock');
  const metadataPath = join(lockDirectory, 'meta.json');
  const managerPath = fileURLToPath(new URL('../../worktree.mjs', import.meta.url));

  try {
    execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'ignore', timeout: 5_000 });
    await mkdir(lockDirectory);

    const freshShown = runCli(root, managerPath, ['lock-recover', 'show', 'repo']);
    assert.equal(freshShown.status, 0, freshShown.stderr);
    const freshState = JSON.parse(freshShown.stdout);
    assert.equal(freshState.lock.owner, null);
    assert.equal(freshState.lock.manualStale, false);
    assert.equal(typeof freshState.lock.directoryMtime, 'string');
    assert.ok(freshState.lock.directoryAgeMs >= 0);
    assert.equal(freshState.lock.metadataMtime, null);
    assert.equal(freshState.lock.metadataAgeMs, null);
    const help = runCli(root, managerPath, ['--help']);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /lock-recover show displays .* age/);
    assert.match(help.stdout, /--lock-token <token>/);
    assert.match(help.stdout, /stop all manager and affected task processes/);
    const runbook = await readFile(new URL('../../p4-archive/README.md', import.meta.url), 'utf8');
    assert.match(runbook, /npm run wt -- lock-recover show repo/);
    assert.match(runbook, /manualStale/);
    assert.match(runbook, /missing metadata file/);
    assert.match(runbook, /holds the normal `\.acquire` gate/);
    const freshResult = runCli(root, managerPath, [
      'lock-recover',
      'apply',
      'repo',
      '--lock-id',
      freshState.lock.identity,
      '--confirm-quiesced',
    ]);
    assert.equal(freshResult.status, 1);
    assert.match(freshResult.stderr, /fresh/);
    assert.equal((await stat(lockDirectory)).isDirectory(), true);

    const staleTime = new Date(Date.now() - 24 * 60 * 60 * 1_000);
    const liveOwner = {
      pid: process.pid,
      command: 'live main lock owner',
      startedAt: Date.now() - 24 * 60 * 60 * 1_000,
    };
    await writeFile(metadataPath, JSON.stringify(liveOwner));
    await utimes(metadataPath, staleTime, staleTime);
    await utimes(lockDirectory, staleTime, staleTime);
    const liveShown = runCli(root, managerPath, ['lock-recover', 'show', 'repo']);
    assert.equal(liveShown.status, 0, liveShown.stderr);
    const liveState = JSON.parse(liveShown.stdout);
    const liveResult = runCli(root, managerPath, [
      'lock-recover',
      'apply',
      'repo',
      '--lock-id',
      liveState.lock.identity,
      '--confirm-quiesced',
    ]);
    assert.equal(liveResult.status, 1);
    assert.match(liveResult.stderr, /still alive/);
    assert.deepEqual(JSON.parse(await readFile(metadataPath, 'utf8')), liveOwner);

    await rm(metadataPath);
    await utimes(lockDirectory, staleTime, staleTime);
    const staleShown = runCli(root, managerPath, ['lock-recover', 'show', 'repo']);
    assert.equal(staleShown.status, 0, staleShown.stderr);
    const staleState = JSON.parse(staleShown.stdout);
    assert.equal(staleState.lock.owner, null);
    assert.equal(staleState.lock.manualStale, true);
    const recovered = runCli(root, managerPath, [
      'lock-recover',
      'apply',
      'repo',
      '--lock-id',
      staleState.lock.identity,
      '--confirm-quiesced',
    ]);
    assert.equal(recovered.status, 0, recovered.stderr);
    await assert.rejects(stat(lockDirectory), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('lock-recover manually clears malformed stale main-lock metadata by exact directory identity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'insight-p4-malformed-main-lock-test-'));
  const lockDirectory = join(root, '.git', 'insight-wt.lock');
  const metadataPath = join(lockDirectory, 'meta.json');
  const managerPath = fileURLToPath(new URL('../../worktree.mjs', import.meta.url));

  try {
    execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'ignore', timeout: 5_000 });
    await mkdir(lockDirectory);
    await writeFile(metadataPath, '{"pid":');
    const staleTime = new Date(Date.now() - 24 * 60 * 60 * 1_000);
    await utimes(metadataPath, staleTime, staleTime);
    await utimes(lockDirectory, staleTime, staleTime);

    const shown = runCli(root, managerPath, ['lock-recover', 'show', 'repo']);
    assert.equal(shown.status, 0, shown.stderr);
    const state = JSON.parse(shown.stdout);
    assert.equal(state.lock.owner, null);
    assert.equal(state.lock.stale, false);
    assert.equal(state.lock.manualStale, true);

    const recovered = runCli(root, managerPath, [
      'lock-recover',
      'apply',
      'repo',
      '--lock-id',
      state.lock.identity,
      '--confirm-quiesced',
    ]);
    assert.equal(recovered.status, 0, recovered.stderr);
    await assert.rejects(stat(lockDirectory), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('lock recovery refuses recursive deletion when meta.json is not a regular file', async () => {
  const managerPath = fileURLToPath(new URL('../../worktree.mjs', import.meta.url));
  const staleTime = new Date(Date.now() - 24 * 60 * 60 * 1_000);
  const scenarios = ['main lock', 'acquisition gate', 'recovery marker'] as const;

  for (const scenario of scenarios) {
    const root = await mkdtemp(join(tmpdir(), 'insight-p4-nonfile-lock-metadata-test-'));
    const lockDirectory = join(root, '.git', 'insight-wt.lock');
    const gateDirectory = lockDirectory + '.acquire';
    const markerDirectory = join(gateDirectory, '.recovery');
    const gateToken = 'stale-gate-for-nonfile-metadata-test';
    let nestedPath: string;

    try {
      execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'ignore', timeout: 5_000 });
      if (scenario === 'main lock') {
        const metadataDirectory = join(lockDirectory, 'meta.json');
        nestedPath = join(metadataDirectory, 'extra.txt');
        await mkdir(metadataDirectory, { recursive: true });
        await writeFile(nestedPath, 'keep');
        await utimes(metadataDirectory, staleTime, staleTime);
        await utimes(lockDirectory, staleTime, staleTime);
      } else if (scenario === 'acquisition gate') {
        const metadataDirectory = join(gateDirectory, 'meta.json');
        nestedPath = join(metadataDirectory, 'extra.txt');
        await mkdir(metadataDirectory, { recursive: true });
        await writeFile(nestedPath, 'keep');
        await utimes(metadataDirectory, staleTime, staleTime);
        await utimes(gateDirectory, staleTime, staleTime);
      } else {
        const gateMetadataPath = join(gateDirectory, 'meta.json');
        const markerMetadataDirectory = join(markerDirectory, 'meta.json');
        nestedPath = join(markerMetadataDirectory, 'extra.txt');
        await mkdir(gateDirectory, { recursive: true });
        await writeFile(
          gateMetadataPath,
          JSON.stringify({
            pid: Number.MAX_SAFE_INTEGER,
            command: 'killed gate owner',
            startedAt: Date.now() - 24 * 60 * 60 * 1_000,
            token: gateToken,
          })
        );
        await mkdir(markerMetadataDirectory, { recursive: true });
        await writeFile(nestedPath, 'keep');
        await utimes(gateMetadataPath, staleTime, staleTime);
        await utimes(markerMetadataDirectory, staleTime, staleTime);
        await utimes(markerDirectory, staleTime, staleTime);
        await utimes(gateDirectory, staleTime, staleTime);
      }

      const shown = runCli(root, managerPath, ['lock-recover', 'show', 'repo']);
      assert.equal(shown.status, 0, shown.stderr);
      const state = JSON.parse(shown.stdout);
      const expectedStale =
        scenario === 'main lock'
          ? state.lock.manualStale
          : scenario === 'acquisition gate'
            ? state.gate.manualStale
            : state.marker.manualStale;
      assert.equal(expectedStale, true, scenario);

      const identityArgs =
        scenario === 'main lock'
          ? ['--lock-id', state.lock.identity]
          : scenario === 'acquisition gate'
            ? ['--gate-id', state.gate.identity]
            : ['--gate-token', gateToken, '--marker-id', state.marker.identity];
      const recovered = runCli(root, managerPath, [
        'lock-recover',
        'apply',
        'repo',
        ...identityArgs,
        '--confirm-quiesced',
      ]);
      assert.equal(recovered.status, 1, scenario + ': ' + recovered.stderr);
      assert.match(recovered.stderr, /unexpected file type/);
      assert.equal(await readFile(nestedPath, 'utf8'), 'keep');
      if (scenario === 'main lock') {
        assert.equal((await stat(lockDirectory)).isDirectory(), true);
      } else {
        assert.equal((await stat(gateDirectory)).isDirectory(), true);
      }
      if (scenario === 'recovery marker') {
        assert.equal((await stat(markerDirectory)).isDirectory(), true);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('normal lock release preserves unexpected entries and nested metadata instead of deleting them', async () => {
  const managerPath = fileURLToPath(new URL('../../worktree.mjs', import.meta.url));
  const preloadPath = fileURLToPath(new URL('./worktreeLockRacePreload.mjs', import.meta.url));

  for (const mode of ['normal-release-content', 'normal-release-nested-metadata'] as const) {
    const root = await mkdtemp(join(tmpdir(), 'insight-p4-normal-lock-release-content-test-'));
    const lockDirectory = join(root, '.git', 'insight-wt.lock');
    const gateDirectory = lockDirectory + '.acquire';
    const taskDirectory = join(root, '.git', 'insight-tasks');
    const claimPath = join(taskDirectory, 'p4-lock-release-content.json');
    const unexpectedPath =
      mode === 'normal-release-content'
        ? join(lockDirectory, 'unexpected.txt')
        : join(lockDirectory, 'meta.json', 'extra.txt');

    try {
      execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'ignore', timeout: 5_000 });
      await mkdir(taskDirectory);
      await mkdir(claimPath);
      await writeFile(join(claimPath, 'keep.txt'), 'claim');
      const result = spawnSync(
        process.execPath,
        ['--import', preloadPath, managerPath, 'release', 'p4-lock-release-content'],
        {
          cwd: root,
          env: {
            ...process.env,
            INSIGHT_LOCK_TEST_ROOT: root,
            INSIGHT_LOCK_TEST_ROLE: 'manager',
            INSIGHT_LOCK_TEST_MODE: mode,
            INSIGHT_LOCK_TEST_STALE_PATH: lockDirectory,
            INSIGHT_LOCK_TEST_CLAIM_PATH: claimPath,
          },
          encoding: 'utf8',
          timeout: 15_000,
        }
      );

      assert.notEqual(result.status, 0, result.stdout + result.stderr);
      if (mode === 'normal-release-content') {
        assert.match(result.stderr, /unexpected files in lock state/);
      } else {
        assert.match(result.stderr, /identity or owner changed/);
      }
      assert.equal(await readFile(unexpectedPath, 'utf8'), 'preserve');
      assert.equal((await stat(lockDirectory)).isDirectory(), true);
      assert.equal((await stat(claimPath)).isDirectory(), true);
      assert.equal(await readFile(join(claimPath, 'keep.txt'), 'utf8'), 'claim');
      await assert.rejects(stat(gateDirectory), { code: 'ENOENT' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('worktree manager serializes supabase-new timestamp migrations with existing migrations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'insight-p4-migration-category-test-'));
  const taskDirectory = join(root, '.git', 'insight-tasks');
  const fakeBin = join(root, 'fake-bin');
  const managerPath = fileURLToPath(new URL('../../worktree.mjs', import.meta.url));
  const existingClaimPath = join(taskDirectory, 'serial-owner.json');
  const attemptedClaimPath = join(taskDirectory, 'serial-claimant.json');
  const fakeGhPath = join(fakeBin, 'gh');
  const newMigration = 'supabase-new/migrations/20261212000100_p3_account_serial.sql';
  const updatedAt = new Date().toISOString();

  try {
    execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'ignore', timeout: 5_000 });
    await mkdir(taskDirectory, { recursive: true });
    await mkdir(fakeBin);
    await writeFile(
      existingClaimPath,
      JSON.stringify({
        slug: 'serial-owner',
        branch: 'p4-migration-serial-owner-branch-not-present',
        session: 'local',
        worktree: root,
        paths: ['supabase/migrations/0159_existing_global_migration.sql'],
        updatedAt,
      })
    );
    await writeFile(
      attemptedClaimPath,
      JSON.stringify({
        slug: 'serial-claimant',
        branch: 'p4-migration-serial-claimant-branch-not-present',
        session: 'local',
        worktree: root,
        paths: [],
        updatedAt,
      })
    );
    await writeFile(fakeGhPath, '#!/bin/sh\nprintf "[]\\n"\n');
    await chmod(fakeGhPath, 0o755);

    const result = spawnSync(
      process.execPath,
      [managerPath, 'claim', 'serial-claimant', '--paths', newMigration],
      {
        cwd: root,
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
          TMPDIR: tmpdir(),
        },
        encoding: 'utf8',
        timeout: 10_000,
      }
    );

    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /serial artifact owned by another task/);
    assert.match(result.stderr, /serial-owner/);
    assert.deepEqual(JSON.parse(await readFile(attemptedClaimPath, 'utf8')).paths, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function runLockRace({
  root,
  preloadPath,
  stalePath,
  claimPath,
  mode,
}: LockRaceOptions): Promise<LockRaceResult[]> {
  const managerPath = fileURLToPath(new URL('../../worktree.mjs', import.meta.url));
  const children: ChildProcess[] = [];
  const runCommand = (role: 'a' | 'b'): Promise<LockRaceResult> =>
    new Promise<LockRaceResult>((resolveResult) => {
      const child = spawn(
        process.execPath,
        ['--import', preloadPath, managerPath, 'release', 'p4-lock-race'],
        {
          cwd: root,
          env: {
            PATH: process.env.PATH,
            TMPDIR: tmpdir(),
            INSIGHT_LOCK_TEST_ROOT: root,
            INSIGHT_LOCK_TEST_ROLE: role,
            INSIGHT_LOCK_TEST_MODE: mode,
            INSIGHT_LOCK_TEST_STALE_PATH: stalePath,
            INSIGHT_LOCK_TEST_CLAIM_PATH: claimPath,
          } as unknown as NodeJS.ProcessEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      children.push(child);
      const childStdout = child.stdout;
      const childStderr = child.stderr;
      if (!childStdout || !childStderr) throw new Error('lock-race child streams were not piped');
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
      }, 15_000);
      childStdout.setEncoding('utf8');
      childStderr.setEncoding('utf8');
      childStdout.on('data', (chunk: string) => (stdout += chunk));
      childStderr.on('data', (chunk: string) => (stderr += chunk));
      child.once('error', (error) => {
        clearTimeout(timeout);
        resolveResult({
          code: null,
          signal: null,
          timedOut,
          stdout,
          stderr: stderr + error.message,
        });
      });
      child.once('close', (code, signal) => {
        clearTimeout(timeout);
        resolveResult({ code, signal, timedOut, stdout, stderr });
      });
    });

  try {
    return await Promise.all([runCommand('a'), runCommand('b')]);
  } finally {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    }
  }
}

type LockRaceResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
};

type LockRaceOptions = {
  root: string;
  preloadPath: string;
  stalePath: string;
  claimPath: string;
  mode: 'target-stale' | 'gate-stale';
};

type KilledOwnerMetadata = {
  command: string;
  startedAt: number;
  token?: string;
  gateToken?: string;
};

async function assertLockRaceSerialized(
  results: LockRaceResult[],
  root: string,
  lockDirectory: string
): Promise<void> {
  const output = results.map(({ stdout, stderr }) => stdout + '\n' + stderr).join('\n');
  assert.deepEqual(
    results.map(({ code }) => code),
    [0, 0],
    output
  );
  assert.equal(
    results.some(({ timedOut }) => timedOut),
    false,
    output
  );
  assert.equal(await pathExists(join(root, 'a-entered')), true);
  assert.equal(await pathExists(join(root, 'b-entered')), true);
  assert.equal(await pathExists(join(root, 'overlap')), false, output);
  await assert.rejects(stat(lockDirectory), { code: 'ENOENT' });
  await assert.rejects(stat(lockDirectory + '.acquire'), { code: 'ENOENT' });
}

function startManualRecoveryRaceCommand({
  root,
  managerPath,
  preloadPath,
  stalePath,
  claimPath,
  role,
  args,
}: {
  root: string;
  managerPath: string;
  preloadPath: string;
  stalePath: string;
  claimPath: string;
  role: 'recovery' | 'manager';
  args: string[];
}): { child: ChildProcess; result: Promise<LockRaceResult> } {
  const child = spawn(process.execPath, ['--import', preloadPath, managerPath, ...args], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      TMPDIR: tmpdir(),
      INSIGHT_LOCK_TEST_ROOT: root,
      INSIGHT_LOCK_TEST_ROLE: role,
      INSIGHT_LOCK_TEST_MODE: 'manual-recovery',
      INSIGHT_LOCK_TEST_STALE_PATH: stalePath,
      INSIGHT_LOCK_TEST_CLAIM_PATH: claimPath,
    } as unknown as NodeJS.ProcessEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const childStdout = child.stdout;
  const childStderr = child.stderr;
  if (!childStdout || !childStderr) throw new Error('manual-recovery child streams were not piped');
  childStdout.setEncoding('utf8');
  childStderr.setEncoding('utf8');
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill('SIGTERM');
  }, 15_000);
  childStdout.on('data', (chunk: string) => (stdout += chunk));
  childStderr.on('data', (chunk: string) => (stderr += chunk));
  const result = new Promise<LockRaceResult>((resolveResult) => {
    child.once('error', (error) => {
      clearTimeout(timeout);
      resolveResult({ code: null, signal: null, timedOut, stdout, stderr: stderr + error.message });
    });
    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      resolveResult({ code, signal, timedOut, stdout, stderr });
    });
  });
  return { child, result };
}

async function waitForTestMarker(root: string, name: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  const markerPath = join(root, name);
  while (!(await pathExists(markerPath))) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for test marker ' + name);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

async function createKilledDirectory(
  root: string,
  directory: string,
  metadata?: KilledOwnerMetadata
): Promise<{ pid: number }> {
  const childSource =
    "import { mkdirSync, writeFileSync } from 'node:fs';\n" +
    "import { join } from 'node:path';\n" +
    'const directory = process.env.INSIGHT_TEST_DIRECTORY;\n' +
    'const metadata = process.env.INSIGHT_TEST_METADATA;\n' +
    'mkdirSync(directory);\n' +
    "if (metadata) writeFileSync(join(directory, 'meta.json'), JSON.stringify({ pid: process.pid, ...JSON.parse(metadata) }));\n" +
    "process.stdout.write('ready\\\\n');\n" +
    'setInterval(() => {}, 1_000);\n';
  const child = spawn(process.execPath, ['--input-type=module', '-e', childSource], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      INSIGHT_TEST_DIRECTORY: directory,
      INSIGHT_TEST_METADATA: metadata ? JSON.stringify(metadata) : '',
    } as unknown as NodeJS.ProcessEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const pid = child.pid;
  if (!pid) throw new Error('failed to start temporary lock owner');
  let output = '';
  let readyTimer: NodeJS.Timeout | undefined;
  const childStdout = child.stdout;
  if (!childStdout) throw new Error('temporary lock owner stdout was not piped');
  try {
    await new Promise((resolveReady, rejectReady) => {
      readyTimer = setTimeout(
        () => rejectReady(new Error('temporary lock owner did not become ready')),
        5_000
      );
      childStdout.setEncoding('utf8');
      childStdout.on('data', (chunk: string) => {
        output += chunk;
        if (output.includes('ready')) resolveReady(undefined);
      });
      child.once('error', rejectReady);
      child.once('close', () => rejectReady(new Error('temporary lock owner exited before ready')));
    });
  } catch (error) {
    child.kill('SIGKILL');
    await waitForClose(child);
    throw error;
  } finally {
    if (readyTimer) clearTimeout(readyTimer);
  }

  const closed = waitForClose(child);
  child.kill('SIGKILL');
  const exit = await closed;
  assert.equal(exit.signal, 'SIGKILL');
  return { pid };
}

function waitForClose(
  child: ChildProcess
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveClose) =>
    child.once('close', (code, signal) => resolveClose({ code, signal }))
  );
}

function runCli(root: string, managerPath: string, args: string[]) {
  return spawnSync(process.execPath, [managerPath, ...args], {
    cwd: root,
    env: { PATH: process.env.PATH, TMPDIR: tmpdir() } as unknown as NodeJS.ProcessEnv,
    encoding: 'utf8',
    timeout: 5_000,
  });
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}
