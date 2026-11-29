/**
 * Preloaded by `npm test` (`node --import ./scripts/test-env.mjs --test …`): what every test process must have set
 * before it runs, whatever package it is in.
 *
 * A temp folder: `os.tmpdir()` is used wherever a suite copies a fixture or writes beside it. On Windows, Node's
 * recursive `fs.cpSync` throws `EIO` ("Access is denied") when the path holds characters outside ASCII, as a profile
 * folder like `C:\Users\<a name in Chinese>` does (nodejs/node#61878; the fix, nodejs/node#61950, is after Node 24).
 * When the platform's own temp folder cannot serve, the public one does for this run, and is removed at the end.
 *
 * `OPEN_ARTIFACT_HOME_WORKSPACE`: the person's Open Artifact folder (`homeWorkspace`), where a session's artifacts go
 * when nothing says otherwise. A test that starts a daemon without naming one would write into the real
 * `~/OpenArtifact`; here it is a temporary folder, removed when the run ends.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const NON_ASCII = /[^\x00-\x7f]/;

/** Removes a folder of this run when the process ends. A file still open (a database, a daemon's) is left behind. */
function forget(dir) {
  process.on('exit', () => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* the next run makes its own */
    }
  });
}

/** A temp folder `fs.cpSync` can copy into, when the platform's own cannot be: one for this process, as each test file
 *  has one of its own (a fixed name in it never meets another file's). */
function asciiTemp() {
  if (process.platform !== 'win32' || !NON_ASCII.test(tmpdir())) return;
  const publicDir = process.env.PUBLIC;
  if (!publicDir || NON_ASCII.test(publicDir)) return;
  const dir = mkdtempSync(join(publicDir, 'open-artifact-tests-'));
  forget(dir);
  for (const key of ['TEMP', 'TMP', 'TMPDIR']) process.env[key] = dir;
}
asciiTemp();

if (!process.env.OPEN_ARTIFACT_HOME_WORKSPACE) {
  const dir = mkdtempSync(join(tmpdir(), 'open-artifact-home-workspace-'));
  process.env.OPEN_ARTIFACT_HOME_WORKSPACE = dir;
  forget(dir);
}
