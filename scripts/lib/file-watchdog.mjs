// The per-file hard time limit of scripts/test.mjs (#717). A test file that hangs (a wait nobody ends, a child that never exits) would hold a shared
// machine for hours, so the runner checks the files registered by scripts/lib/file-deadline-preload.mjs every few seconds and stops one that has
// run past the limit, together with everything it started.
import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename } from 'node:path';

export const DEFAULT_FILE_LIMIT_MS = 30 * 60 * 1000;
export const CHECK_INTERVAL_MS = 5000;
// A file registers a moment after its process starts: a process that started after the file registered (by more than the slack) is not that file. POSIX `ps etime` counts whole seconds, so it needs a few seconds of slack; Windows reports an absolute creation time, so it needs none.
export const START_SLACK_MS = 3000;
const startSlackMs = (platform) => (platform === 'win32' ? 0 : START_SLACK_MS);

// CP_TEST_FILE_LIMIT_MS: a positive whole number of milliseconds; anything else is the default.
export function fileLimitMs(value) {
  const n = Number(value);
  return value !== undefined && value !== '' && Number.isInteger(n) && n > 0 ? n : DEFAULT_FILE_LIMIT_MS;
}

export function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

// Files started and not ended, from the registry's lines (junk lines are skipped): [{ file, pid, startedAt }].
export function runningFiles(registryFile) {
  let text = '';
  try { text = readFileSync(registryFile, 'utf8'); } catch { return []; }
  const live = new Map();
  for (const line of text.split('\n')) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || !Number.isInteger(e.pid) || typeof e.file !== 'string') continue;
    if (Number.isFinite(e.startedAt)) live.set(e.pid, { file: e.file, pid: e.pid, startedAt: e.startedAt });
    else if (Number.isFinite(e.endedAt)) live.delete(e.pid);
  }
  return [...live.values()];
}

// Every descendant of pid, deepest first, from `ps -A -o pid=,ppid=` output.
export function descendantsOf(pid, psText) {
  const kids = new Map();
  for (const line of String(psText).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!m) continue;
    const [p, pp] = [Number(m[1]), Number(m[2])];
    if (!kids.has(pp)) kids.set(pp, []);
    kids.get(pp).push(p);
  }
  const order = [];
  const walk = (p) => { for (const c of kids.get(p) ?? []) { walk(c); order.push(c); } };
  walk(pid);
  return order;
}

// The process table from a Linux /proc folder, in `ps -A -o pid=,ppid=` form ('' when it cannot be read or is not this process's own: /proc/self must point at
// process.pid, since a procfs inherited from another PID namespace holds pids that mean other processes to process.kill). /proc/<pid>/stat is
// `pid (comm) state ppid ...` and comm may hold spaces and parentheses, so the fields are read after the LAST ')'. A process that exits mid-read (ENOENT, ESRCH)
// is skipped; a row that cannot be read for another reason (EACCES under hidepid, EIO) is written as `<pid> ?`: descendantsOf ignores it, and
// ancestryUnknown tells a pid whose parent chain runs through it from one the table shows outside the runner.
export function procTable(procRoot = '/proc') {
  let names;
  try {
    if (readlinkSync(`${procRoot}/self`) !== String(process.pid)) return '';
    names = readdirSync(procRoot);
  } catch { return ''; }
  const rows = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let stat;
    try { stat = readFileSync(`${procRoot}/${name}/stat`, 'utf8'); } catch (e) { if (e?.code !== 'ENOENT' && e?.code !== 'ESRCH') rows.push(`${name} ?`); continue; }
    const m = /^\s*\S+\s+(\d+)\b/.exec(stat.slice(stat.lastIndexOf(')') + 1));
    if (m) rows.push(`${name} ${m[1]}`);
  }
  return rows.join('\n');
}

// True when the table cannot say where a LIVE pid sits: walking up from pid through the parent links reaches a pid with no row (hidepid=2 hides the /proc entry) or a `<pid> ?` row (an unreadable /proc entry). The caller has just seen the pid alive, so a missing row is not an exit. A pid whose chain is listed and readable
// up to 0 or init is known, even when it ends outside the runner.
export function ancestryUnknown(pid, psText) {
  const parent = new Map();
  const unreadable = new Set();
  for (const line of String(psText).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+|\?)\s*$/.exec(line);
    if (!m) continue;
    if (m[2] === '?') unreadable.add(Number(m[1])); else parent.set(Number(m[1]), Number(m[2]));
  }
  for (let p = pid, hops = 0; hops < 4096; hops++) {
    if (unreadable.has(p)) return true;
    if (!parent.has(p)) return p > 1; // a parent with no row (hidden or unlisted) leaves the chain unknown; 0 and init (1) end a listed chain
    p = parent.get(p);
  }
  return false;
}

// The process table as `ps -A -o pid=,ppid=` prints it. When ps cannot run (missing, denied, empty output) Linux's /proc stands in for it; '' when neither can be read
// (macOS with no ps), and callers then treat the table as unreadable. `spawn`, `platform` and `procRoot` are test seams.
export function psTable({ spawn = spawnSync, platform = process.platform, procRoot = '/proc' } = {}) {
  let text = '';
  try { text = spawn('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).stdout ?? ''; } catch { /* no ps */ }
  if (String(text).trim() === '' && platform === 'linux') return procTable(procRoot);
  return text;
}

// When pid started, in epoch ms; null when the system cannot say (never throws). POSIX: `ps -o etime=` ([[dd-]hh:]mm:ss, second resolution). Windows: PowerShell's Get-Process.
export function processStartMs(pid, { platform = process.platform, now = Date.now() } = {}) {
  try {
    if (platform === 'win32') {
      const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${Number(pid)}).StartTime.ToUniversalTime().ToString('o')`], { encoding: 'utf8', timeout: 10000 });
      const t = Date.parse(String(r.stdout ?? '').trim());
      return Number.isFinite(t) ? t : null;
    }
    const m = /^\s*(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)\s*$/.exec(spawnSync('ps', ['-p', String(Number(pid)), '-o', 'etime='], { encoding: 'utf8' }).stdout ?? '');
    if (!m) return null;
    const [d, h, min, sec] = [m[1], m[2], m[3], m[4]].map((x) => Number(x ?? 0));
    return now - (((d * 24 + h) * 60 + min) * 60 + sec) * 1000;
  } catch { return null; }
}

// Kill pid and everything it started. POSIX: children first, then the file's process (so nothing is re-parented to a live parent that restarts it).
// Windows: taskkill walks the tree itself. When taskkill is missing or fails, or the root is still alive after it, `fallback` (the runner's own handle on that root,
// e.g. () => child.kill('SIGKILL')) ends the root instead, so a run is never left waiting on a root that was reported stopped (#1189).
export function killTree(pid, { platform = process.platform, spawn = spawnSync, alive = pidAlive, fallback, ps = () => psTable({ platform }) } = {}) {
  if (platform === 'win32') {
    const r = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore' });
    if (fallback && (r?.error || r?.status !== 0 || alive(pid))) fallback();
    return;
  }
  for (const p of [...descendantsOf(pid, ps()), pid]) {
    try { process.kill(p, 'SIGKILL'); } catch { /* already gone */ }
  }
}

// One check: stop every registered file that is alive and has run longer than limitMs. Returns what it found: [{ file, pid, ranMs }] for a file it stopped,
// [{ file, pid, ranMs, unverified: true }] for an overdue file it did NOT signal because it could not confirm the pid still belongs to that file.
// A file that crashes or is killed writes no end record, and the OS may give its pid to an unrelated program before the deadline passes, so:
//  - liveness is looked at on EVERY check, not only once a file is overdue: `gone` remembers each registered file seen dead (by pid + start time) and it is never signalled afterwards;
//  - an overdue file that is alive must not have started after it registered (startMs: the pid now belongs to another program), on every platform;
//  - with `rootPid` (the runner's `node --test` process; POSIX only) it must also descend from it, by the process table.
// A file is stopped only when its identity is confirmed: a readable start time that is not later than its registration, or (POSIX with rootPid) a readable
// process table (ps, or /proc on Linux when ps cannot run) that shows the pid under the runner; a pid the table shows outside the runner is skipped, unless the table does not list it or an unreadable /proc row sits in its parent chain (then it is unverified). When neither can be had (ps and /proc, or PowerShell, missing or denied) the pid is NOT signalled, since it may be an
// unrelated program that was handed a dead file's pid: the file is returned as `unverified` (once) and the runner fails the run through the `node --test`
// process it spawned itself (its pid cannot be reused while the runner has not reaped it), so the limit stays a hard limit. With ps unusable on POSIX that
// stops the root only (no tree walk); what the root started stays in the runner's process group, so an outer group stop (verify's step timeout, a closed
// terminal) still reaches it. That happens only where neither ps nor /proc can be read (e.g. macOS with no ps); on Linux /proc makes the tree walk work without ps. On Windows taskkill /T walks the tree from that root.
// `fallback` (the runner's own way to end its `node --test` root) is handed to `kill`: a failed Windows taskkill of a confirmed file then ends the run instead of leaving it waiting (#1189).
// `skip` holds pids already stopped: a killed file can stay visible for a moment as a zombie until its parent reaps it.
export function stopOverdueFiles({ registryFile, limitMs, now = Date.now(), alive = pidAlive, kill = killTree, skip = new Set(), gone = new Set(), rootPid, platform = process.platform, ps = () => psTable({ platform }), startMs = (pid) => processStartMs(pid, { platform }), fallback }) {
  const stopped = [];
  let tree; // the runner's descendants (null: the process table could not be read), read once per check and only when a file is overdue
  let tableText = '';
  let treeRead = false;
  for (const f of runningFiles(registryFile)) {
    const id = `${f.pid}:${f.startedAt}`;
    if (gone.has(id) || skip.has(f.pid)) continue;
    if (!alive(f.pid)) { gone.add(id); continue; }
    if (now - f.startedAt <= limitMs) continue;
    const started = startMs(f.pid);
    if (started !== null && started !== undefined && started > f.startedAt + startSlackMs(platform)) { gone.add(id); continue; }
    const startConfirmed = typeof started === 'number';
    let treeConfirmed = false;
    if (rootPid !== undefined && platform !== 'win32') {
      if (!treeRead) {
        const text = ps();
        tableText = String(text);
        tree = tableText.trim() === '' ? null : new Set(descendantsOf(rootPid, text));
        treeRead = true;
      }
      // not under the runner: another program holds the pid now. Unless the table does not list the pid or could not read a link of its parent chain: then it proves nothing either way (unverified below)
      if (tree && !tree.has(f.pid) && !ancestryUnknown(f.pid, tableText)) continue;
      treeConfirmed = Boolean(tree) && tree.has(f.pid);
    }
    const ranMs = now - f.startedAt;
    skip.add(f.pid);
    if (!startConfirmed && !treeConfirmed) { stopped.push({ file: f.file, pid: f.pid, ranMs, unverified: true }); continue; }
    kill(f.pid, { fallback });
    stopped.push({ file: f.file, pid: f.pid, ranMs });
  }
  return stopped;
}

export function limitMessage(file, limitMs, { unverified = false } = {}) {
  const min = limitMs / 60000;
  const what = `${basename(file)} passed the per-file limit of ${Number.isInteger(min) ? min : Number(min.toFixed(2))} min`;
  return unverified ? `FAIL: ${what}; its process could not be identified safely, so the whole run was stopped` : `FAIL: ${what} and was stopped`;
}

// What the runner does with a check's result: records each entry in `overdue`, prints its FAIL line, and, when any entry is unverified, stops the run
// through the runner's own child (rootPid), the one process it knows is its own.
export function handleStopped(stopped, { limitMs, rootPid, overdue, stopRun = killTree, log = console.error }) {
  for (const f of stopped) { overdue.push(f); log(limitMessage(f.file, limitMs, { unverified: f.unverified })); }
  if (stopped.some((f) => f.unverified)) stopRun(rootPid);
}

// The runner's timer (checkOptions: stopOverdueFiles' test seams, passed through; rootPid: the `node --test` process the test files descend from): checks every intervalMs, calls onStopped([{ file, pid, ranMs, unverified? }]) for what it stopped or could not safely identify. stop() ends it.
export function startWatchdog({ registryFile, limitMs, rootPid, intervalMs = CHECK_INTERVAL_MS, onStopped, fallback, ...checkOptions }) {
  const skip = new Set();
  const gone = new Set();
  const timer = setInterval(() => {
    const stopped = stopOverdueFiles({ ...checkOptions, registryFile, limitMs, rootPid, skip, gone, fallback });
    if (stopped.length > 0) onStopped(stopped);
  }, intervalMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
