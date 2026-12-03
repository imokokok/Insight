#!/usr/bin/env node
/**
 * Run Prettier over the complete working tree in bounded batches. Prettier's
 * directory scan keeps enough parsed-file state alive to exhaust the heap in
 * this repository during the ML promotion workflow. The file list covers
 * tracked and non-ignored working files; each short-lived Prettier process
 * handles at most 32 files / 512 KiB.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';

const MAX_FILES_PER_BATCH = 32;
const MAX_SOURCE_BYTES_PER_BATCH = 512 * 1024;

const fileList = execFileSync(
  'git',
  ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
  { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }
);

const files = fileList
  .split('\0')
  .filter((file) => file.length > 0 && existsSync(file) && statSync(file).isFile());

if (files.length === 0) {
  console.error('format:check found no working-tree files to inspect.');
  process.exit(1);
}

const batches: string[][] = [];
let batch: string[] = [];
let batchBytes = 0;

for (const file of files) {
  const bytes = statSync(file).size;
  if (
    batch.length > 0 &&
    (batch.length >= MAX_FILES_PER_BATCH || batchBytes + bytes > MAX_SOURCE_BYTES_PER_BATCH)
  ) {
    batches.push(batch);
    batch = [];
    batchBytes = 0;
  }
  batch.push(file);
  batchBytes += bytes;
}
if (batch.length > 0) batches.push(batch);

let failed = false;
let checkedFiles = 0;

for (let index = 0; index < batches.length; index++) {
  const current = batches[index];
  const result = spawnSync(
    'prettier',
    ['--check', '--ignore-unknown', '--log-level', 'warn', '--', ...current],
    { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 }
  );

  checkedFiles += current.length;
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error || result.status !== 0) {
    failed = true;
    if (result.error) console.error(`Prettier batch ${index + 1} failed: ${result.error.message}`);
    else console.error(`Prettier batch ${index + 1} exited with status ${result.status}.`);
  }

  if ((index + 1) % 20 === 0 || index + 1 === batches.length) {
    console.log(`format:check processed ${checkedFiles}/${files.length} files`);
  }
}

if (failed) process.exit(1);
console.log(`format:check passed for ${files.length} working-tree files.`);
