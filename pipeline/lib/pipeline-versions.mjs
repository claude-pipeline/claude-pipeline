// Why (#1525): the versioned install layout. Each install puts the whole pipeline unit into <home>/pipeline-versions/<id>/ and <home>/pipeline is a link to the
// current one (a symlink; a directory junction on Windows). Node resolves the real path of a main module and of every import, so a process that started through the
// link keeps loading ITS version after the link moves, and an update no longer has to wait for running commands and detached jobs to end. This file knows the layout:
// which kind of thing <home>/pipeline is, the link switch, the retired-folder marker and the cleanup of old folders. It spawns nothing and imports only node: built-ins and
// paths.mjs, so installer.mjs, install.mjs and the scheduled run can all use it.
//   layout kinds: 'missing' (nothing there), 'dir' (the old layout: a real directory, what every install made before this), 'ours' (a link into pipeline-versions/<id>), 'foreign'
//   (any other link, or one that cannot be resolved: the owner's, never followed as ours).
import fs from 'node:fs';
import path from 'node:path';
import { canonicalPath, samePath } from './paths.mjs';
import { VERSIONS_DIR } from './seams.mjs';

export { VERSIONS_DIR };
export const RETIRED_MARK = '.retired';
export const RETIRED_QUIET_MS = 60 * 60 * 1000; // a retired folder goes after this when nothing is running ...
export const RETIRED_MAX_MS = 3 * 24 * 60 * 60 * 1000; // ... and after this whatever is running (a scan that cannot say counts as running)
const FOLDER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export const versionsRoot = (home) => path.join(home, VERSIONS_DIR);
export const pipelineLink = (home) => path.join(home, 'pipeline');
const MANIFEST = 'INSTALLED.json';

// { kind: 'missing' | 'dir' | 'ours' | 'foreign', dir? }; `dir` (ours only) = the real path of the current version folder.
export function pipelineLayout(home) {
  const link = pipelineLink(home);
  let st;
  try { st = fs.lstatSync(link); } catch { return { kind: 'missing' }; }
  if (!st.isSymbolicLink()) return { kind: 'dir' };
  let real;
  try { real = fs.realpathSync.native(link); } catch { return { kind: 'foreign' }; }
  const root = canonicalPath(versionsRoot(home));
  const parent = path.dirname(real);
  return samePath(parent, root) && FOLDER_NAME.test(path.basename(real)) ? { kind: 'ours', dir: real } : { kind: 'foreign' };
}

// Creates <home>/pipeline-versions/<name>'s link in place of <home>/pipeline: the switch. POSIX: a temp link beside it renamed over it (atomic: a reader sees the old
// or the new one, never neither). Windows: a directory junction (no privilege needed), which cannot be renamed over, so the old link is removed first (the same short
// gap the old swap had). The caller moves a real directory (or a foreign link) out of the way before; `rename` is the installer's retrying rename.
export function switchLink(home, versionDir, { rename = fs.renameSync, platform = process.platform } = {}) {
  const link = pipelineLink(home);
  const target = path.resolve(versionDir);
  if (platform === 'win32') {
    try { fs.unlinkSync(link); } catch (err) { if (err?.code !== 'ENOENT') { try { fs.rmdirSync(link); } catch { /* the symlink below reports it */ } } }
    fs.symlinkSync(target, link, 'junction');
    return;
  }
  const tmp = path.join(home, `.pipeline-link-${process.pid}`);
  fs.rmSync(tmp, { force: true });
  fs.symlinkSync(target, tmp, 'dir');
  try { rename(tmp, link); } catch (err) { fs.rmSync(tmp, { force: true }); throw err; }
}

// The folder the previous install ran from is retired now: a marker with the time, so the cleanup knows how long ago.
export function markRetired(dir, now = new Date()) {
  try { fs.writeFileSync(path.join(dir, RETIRED_MARK), `${now.toISOString()}\n`); } catch { /* the cleanup then judges it by its own age */ }
}

// Every version folder that is NOT the current one: [{ dir, name, retiredAt (ms), marked }]. Only a real directory with a manifest in it counts as one we made; the
// current target and anything else (a stray file, a link, a folder without INSTALLED.json) is never listed. A folder with no marker is judged by its own age.
export function retiredFolders(home) {
  const root = versionsRoot(home);
  let names;
  try { names = fs.readdirSync(root); } catch { return []; }
  const layout = pipelineLayout(home);
  const current = layout.kind === 'ours' ? layout.dir : null;
  const out = [];
  for (const name of names) {
    if (!FOLDER_NAME.test(name)) continue;
    const dir = path.join(root, name);
    try {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || !fs.statSync(path.join(dir, MANIFEST)).isFile()) continue;
      if (current && samePath(canonicalPath(dir), current)) continue;
      let retiredAt = NaN;
      try { retiredAt = Date.parse(fs.readFileSync(path.join(dir, RETIRED_MARK), 'utf8').trim()); } catch { /* no marker */ }
      const marked = Number.isFinite(retiredAt);
      if (!marked) retiredAt = st.mtimeMs;
      out.push({ dir, name, retiredAt, marked });
    } catch { /* not ours, or unreadable: left alone */ }
  }
  return out;
}

// Removes old version folders. `scan()` answers "is anything running?": it returns the live-work entries (any entry, a scan-error included, means yes) or throws (a deadline,
// anything: no answer). Retired >= 1 hour ago goes when the scan finds nothing; retired > 3 days ago goes whatever the scan says; a folder with no marker only by its own age
// (it may be one an install is still putting in). The scan is asked only when it can change an answer. A removal that fails is a warning. -> { removed, kept, warnings }.
export function cleanupVersions(home, { scan, now = Date.now(), remove = (d) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } = {}) {
  const result = { removed: [], kept: [], warnings: [] };
  const folders = retiredFolders(home);
  const age = (f) => now - f.retiredAt;
  let quiet = null;
  const isQuiet = () => {
    if (quiet === null) {
      try { quiet = scan ? scan().length === 0 : false; } catch { quiet = false; }
    }
    return quiet;
  };
  for (const f of folders) {
    const old = age(f) > RETIRED_MAX_MS;
    const gone = old || (f.marked && age(f) >= RETIRED_QUIET_MS && isQuiet());
    if (!gone) { result.kept.push(f.name); continue; }
    try {
      remove(f.dir);
      result.removed.push(f.name);
    } catch (err) {
      result.warnings.push(`could not remove the old pipeline version ${f.dir}: ${String(err?.message ?? err).split('\n')[0].slice(0, 200)}`);
    }
  }
  return result;
}
