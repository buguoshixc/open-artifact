/**
 * A folder copied file by file. `fs.cpSync`'s recursive form reads the whole tree through one native call, which on
 * Windows throws `EIO` ("Access is denied") when a path holds characters outside ASCII — a profile folder like
 * `C:\Users\<a name in Chinese>`, a common one — and on Node 24 it can end the process outright instead of throwing
 * (nodejs/node#61878; the fix, nodejs/node#61950, comes after it). Everything here copies a folder the slow way so that
 * every path goes through the ordinary file calls, which take such a path as it is.
 */

import { chmodSync, copyFileSync, lstatSync, mkdirSync, readdirSync, readlinkSync, statSync, symlinkSync, type Stats } from 'node:fs';
import { join } from 'node:path';

/** What a copy does with a symbolic link: copy the link, copy what it leads to, or leave both out. */
export type LinkCopy = 'copy' | 'follow' | 'skip';

export interface CopyTreeOptions {
  /** Whether to copy an entry (its absolute path and stat): false skips it, and a folder's contents with it. */
  keep?: (path: string, stats: Stats) => boolean;
  /** A symbolic link: copied as a link (the default, as `fs.cpSync` does), followed, or skipped. */
  links?: LinkCopy;
}

/**
 * Copies the folder `from` to `to`, making `to` (and the folders under it) as the source's own. Only files and folders
 * are copied, as an archive would carry them; a link is handled as {@link CopyTreeOptions.links} says.
 */
export function copyTree(from: string, to: string, options: CopyTreeOptions = {}): void {
  const links = options.links ?? 'copy';
  const walk = (source: string, target: string): void => {
    mkdirSync(target, { recursive: true, mode: lstatSync(source).mode & 0o777 });
    for (const entry of readdirSync(source)) {
      const full = join(source, entry);
      const link = lstatSync(full);
      if (link.isSymbolicLink() && links === 'skip') continue;
      const info = link.isSymbolicLink() && links === 'follow' ? statSync(full) : link;
      if (options.keep && !options.keep(full, info)) continue;
      const dest = join(target, entry);
      if (info.isDirectory()) walk(full, dest);
      else if (info.isFile()) {
        copyFileSync(full, dest);
        // As `fs.cpSync` does: a file keeps its mode (an executable stays one).
        chmodSync(dest, info.mode & 0o777);
      } else if (link.isSymbolicLink()) copyLink(full, dest);
    }
  };
  walk(from, to);
}

/** A link as a link; one this computer refuses to make (Windows without Developer Mode) is copied as what it leads to. */
function copyLink(link: string, dest: string): void {
  try {
    symlinkSync(readlinkSync(link), dest);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EPERM' && code !== 'EACCES') throw error;
    const target = statSync(link);
    if (target.isDirectory()) copyTree(link, dest, { links: 'follow' });
    else {
      copyFileSync(link, dest);
      chmodSync(dest, target.mode & 0o777);
    }
  }
}
