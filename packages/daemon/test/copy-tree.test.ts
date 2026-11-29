/**
 * `copyTree`: a folder copied file by file, the way `fs.cpSync({ recursive: true })` does it, but through the ordinary
 * file calls — the native recursive one fails on a Windows path with characters outside ASCII (nodejs/node#61878).
 */

import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { tempDir } from './helpers.ts';
import { copyTree } from '../src/copy-tree.ts';

/** A folder with a nested one, a file in each, and a hidden one. */
function source(): string {
  const dir = tempDir('open-artifact-copy-');
  mkdirSync(join(dir, 'nested', 'deep'), { recursive: true });
  writeFileSync(join(dir, 'top.txt'), 'top');
  writeFileSync(join(dir, 'nested', 'deep', 'leaf.txt'), 'leaf');
  writeFileSync(join(dir, '.hidden'), 'hidden');
  return dir;
}

test('copies folders and files, and a kept list leaves out what it refuses', () => {
  const from = source();
  const to = join(tempDir('open-artifact-copy-to-'), 'grafted');
  copyTree(from, to, { keep: (path) => !path.slice(from.length + 1).startsWith('.') });
  assert.deepEqual(readdirSync(to).sort(), ['nested', 'top.txt']);
  assert.equal(readFileSync(join(to, 'nested', 'deep', 'leaf.txt'), 'utf8'), 'leaf');
  assert.equal(existsSync(join(to, '.hidden')), false);
  // The folder is made when it is not there, and a copy lands on top of one that is.
  writeFileSync(join(to, 'top.txt'), 'other');
  copyTree(from, to);
  assert.equal(readFileSync(join(to, 'top.txt'), 'utf8'), 'top');
});

test('a file keeps its mode; a link is copied, followed or skipped as asked', () => {
  const from = source();
  const script = join(from, 'run.sh');
  writeFileSync(script, '#!/bin/sh\n');
  chmodSync(script, 0o755);
  const to = join(tempDir('open-artifact-copy-mode-'), 'copy');
  copyTree(from, to);
  if (process.platform !== 'win32') assert.equal(lstatSync(join(to, 'run.sh')).mode & 0o777, 0o755);

  // A link to a folder: a junction is one every Windows user can make, a real link needs Developer Mode.
  const linked = join(from, 'linked');
  try {
    symlinkSync(join(from, 'nested'), linked, process.platform === 'win32' ? 'junction' : undefined);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return;
    throw error;
  }
  const skipped = join(tempDir('open-artifact-copy-link-'), 'copy');
  copyTree(from, skipped, { links: 'skip' });
  assert.equal(existsSync(join(skipped, 'linked')), false);
  const followed = join(tempDir('open-artifact-copy-deref-'), 'copy');
  copyTree(from, followed, { links: 'follow' });
  assert.equal(readFileSync(join(followed, 'linked', 'deep', 'leaf.txt'), 'utf8'), 'leaf');
  assert.equal(lstatSync(join(followed, 'linked')).isSymbolicLink(), false);
  // A link is copied as a link; Windows may refuse to make one, and the copy then holds what it led to.
  const asLink = join(tempDir('open-artifact-copy-aslink-'), 'copy');
  copyTree(from, asLink);
  assert.equal(readFileSync(join(asLink, 'linked', 'deep', 'leaf.txt'), 'utf8'), 'leaf');
  if (process.platform !== 'win32') assert.equal(lstatSync(join(asLink, 'linked')).isSymbolicLink(), true);
});
