/**
 * The person's Open Artifact folder (`~/.agents/open-artifact`, or `$OPEN_ARTIFACT_HOME`): the daemon keeps its
 * settings, keys, logs and records there, and each type server it runs has a state folder under `servers/`.
 *
 * One resolver for all of them: a type's own command line reads the folder to find the server that serves the artifact
 * it was asked to work on, so the daemon that writes a server's record and the CLI that looks for it must not each
 * spell the folder out. Node only (this is not part of the wire contracts the index exports).
 */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/** Expands a leading `~` to the home folder. */
export function expandHome(path: string): string {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return join(homedir(), path.slice(2));
  return path;
}

/** `~/.agents/open-artifact`, or `$OPEN_ARTIFACT_HOME`. */
export function openArtifactHome(): string {
  return resolve(expandHome(process.env.OPEN_ARTIFACT_HOME || '~/.agents/open-artifact'));
}

/** A type server's state folder: `<home>/servers/<type>`, the one the daemon passes as `OPEN_ARTIFACT_STATE_DIR`. */
export function typeServerStateDir(type: string): string {
  return join(openArtifactHome(), 'servers', type);
}
