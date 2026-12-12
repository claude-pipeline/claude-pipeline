// Shows what the review-lease folder says is running: the open leases (live; `blocksUpdate` says whether the installer waits for one: a session sitting between
// commands is live but does not; each command it runs shows as its own `process` entry, with that command's name and start time), the files nobody can read (they count as live too), and with --all the dead leases the next sweep will remove. Read only: it takes no lease of its own (it is not a leased command), writes nothing and sweeps
// nothing. The judgement is scanLeases'; `blocksUpdate` and, for a lease that blocks, its `why`, `unchecked` and `hint` are the installer's own verdict (a second scan with
// inFlightOnly). A lease marked `unchecked` could not be proven alive or dead and carries a `hint` (the file to delete, and when that is safe). `--repo DIR` keeps only the leases inside that repository's worktrees (git worktree list); unreadable files stay,
// because their worktree is unknown. Exit 0 scanned, 1 the scan itself failed, 2 usage.
import path from 'node:path';
import { EXIT, parseCommandArgs } from '../lib/cli.mjs';
import { Fail, guarded, resolveRepo } from '../lib/cmd-common.mjs';
import { listWorktrees } from '../lib/local-branches.mjs';
import { canonicalPath, isInside } from '../lib/paths.mjs';
import { blocking, scanLeases } from '../lib/review-lease.mjs';

export const meta = {
  summary: 'show the review leases (live, with blocksUpdate saying which keep an update waiting; unreadable; --all adds the dead ones), read only',
  usage: 'pipeline leases [--all] [--repo DIR]   -> {ok, live:[{holder, sessionId, worktree, repoId, pr|branch, command?, pid?, openedAt, renewedAt, why, blocksUpdate, unchecked?, hint?}], unreadable:[{sessionId, file, why, unchecked?, hint?}], dead?:[...]}   read only; exit 1 {ok:false, error:"scan-failed", message} when the folder cannot be scanned',
};

// The public shape of one lease: the library's entry without its internal generation.
const shown = ({ generation, ...entry }) => entry;
const keyOf = (e) => `${e.sessionId}\0${e.worktree}`;

export const run = guarded(async (argv, ctx) => {
  const { values } = parseCommandArgs(argv, { all: { type: 'boolean' }, repo: { type: 'string' } }, { allowPositionals: false });
  let trees = null;
  if (values.repo !== undefined) {
    const root = resolveRepo(values, ctx);
    try { trees = listWorktrees(root).map((w) => canonicalPath(w.path)); } catch (err) {
      throw new Fail(EXIT.USAGE, { ok: false, error: 'git', message: `cannot list the worktrees of ${root}: ${err.message}` });
    }
  }
  let scan;
  const installer = new Map();
  try {
    scan = scanLeases({ env: ctx?.env ?? process.env, ...(ctx?.leaseOpts ?? {}) });
    // What the installer waits for: the same folder judged in-flight only (the installer's own judge).
    for (const e of blocking(scanLeases({ env: ctx?.env ?? process.env, ...(ctx?.leaseOpts ?? {}), inFlightOnly: true }))) installer.set(keyOf(e), e);
  } catch (err) {
    return { exitCode: EXIT.FAILED, output: { ok: false, error: 'scan-failed', message: `cannot scan the review lease folder: ${err?.message ?? err}` } };
  }
  const keep = (e) => trees === null || (typeof e.worktree === 'string' && trees.some((t) => isInside(canonicalPath(path.resolve(e.worktree)), t)));
  const output = { ok: true, live: scan.live.filter(keep).map((e) => shown(installer.has(keyOf(e)) ? { ...e, ...installer.get(keyOf(e)), blocksUpdate: true } : { ...e, blocksUpdate: false })), unreadable: scan.unreadable };
  if (values.all) output.dead = scan.dead.filter(keep).map(shown);
  return { exitCode: EXIT.OK, output };
});
