// Always-on preload of scripts/test.mjs (#1978). Many tests spell a made-up home folder under /home/u. On macOS /home is an automount point, so
// every lookup below it asks the automounter (70-150 ms each, against 0.05 ms elsewhere); one guard check makes dozens, and on a busy Mac passes its
// 10 s limit. On darwin, while /home holds nothing, the lookups below answer ENOENT for a path strictly below it without touching the disk;
// every other argument reaches the real fs. On other platforms this does nothing.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { posix } from 'node:path';
import { getSystemErrorMap } from 'node:util';

// /home is a link to the second name (it is what realpath answers for /home), so both lead into the automounter.
const ROOTS = ['/home/', '/System/Volumes/Data/home/'];
const [errno, [code, text]] = [...getSystemErrorMap()].find(([, [name]]) => name === 'ENOENT');
// Each function with the syscall its real error names.
const LOOKUPS = { lstatSync: 'lstat', statSync: 'stat', readFileSync: 'open', readdirSync: 'scandir', openSync: 'open', accessSync: 'access', readlinkSync: 'readlink', realpathSync: 'lstat' };

const below = (p) => {
  if (typeof p !== 'string') return false; // a Buffer, a URL or a file descriptor passes through
  const n = posix.normalize(p);
  return ROOTS.some((root) => n.startsWith(root) && n.length > root.length);
};

const answerMissing = (real, syscall) => function lookup(p, ...rest) {
  if (!below(p)) return real.call(this, p, ...rest);
  if ((syscall === 'stat' || syscall === 'lstat') && rest[0]?.throwIfNoEntry === false) return undefined;
  throw Object.assign(new Error(`${code}: ${text}, ${syscall} '${p}'`), { errno, code, syscall, path: p });
};

// Wraps the lookup functions of `target` (node:fs) in place; returns whether it did.
export function shimHomeLookups(target, { platform = process.platform } = {}) {
  if (platform !== 'darwin') return false;
  try { if (target.readdirSync('/home').length > 0) return false; } catch { return false; } // a real /home, or one we cannot read: leave it alone
  const { existsSync, realpathSync } = target;
  for (const [name, syscall] of Object.entries(LOOKUPS)) target[name] = answerMissing(target[name], syscall);
  target.realpathSync.native = answerMissing(realpathSync.native, 'realpath');
  target.existsSync = (p) => !below(p) && existsSync(p);
  return true;
}

if (shimHomeLookups(fs)) syncBuiltinESMExports(); // so that `import { lstatSync } from 'node:fs'` gets the wrapper too
