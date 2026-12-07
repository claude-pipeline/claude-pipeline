// The per-file hard time limit of scripts/test.mjs (#717). A test file that hangs (a wait nobody ends, a child that never exits) would hold a shared
// machine for hours, so the runner checks the files registered by scripts/lib/file-deadline-preload.mjs every few seconds and stops one that has
// run past the limit, together with everything it started.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename } from 'node:path';

export const DEFAULT_FILE_LIMIT_MS = 30 * 60 * 1000;
export const CHECK_INTERVAL_MS = 5000;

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

// Kill pid and everything it started. POSIX: children first, then the file's process (so nothing is re-parented to a live parent that restarts it).
// Windows: taskkill walks the tree itself.
export function killTree(pid, { platform = process.platform } = {}) {
  if (platform === 'win32') {
    spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore' });
    return;
  }
  const ps = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' });
  for (const p of [...descendantsOf(pid, ps.stdout ?? ''), pid]) {
    try { process.kill(p, 'SIGKILL'); } catch { /* already gone */ }
  }
}

// One check: stop every registered file that is alive and has run longer than limitMs. Returns the files it stopped: [{ file, pid, ranMs }].
// `skip` holds pids already stopped: a killed file can stay visible for a moment as a zombie until its parent reaps it.
export function stopOverdueFiles({ registryFile, limitMs, now = Date.now(), alive = pidAlive, kill = killTree, skip = new Set() }) {
  const stopped = [];
  for (const f of runningFiles(registryFile)) {
    const ranMs = now - f.startedAt;
    if (ranMs <= limitMs || skip.has(f.pid) || !alive(f.pid)) continue;
    skip.add(f.pid);
    kill(f.pid);
    stopped.push({ file: f.file, pid: f.pid, ranMs });
  }
  return stopped;
}

export function limitMessage(file, limitMs) {
  const min = limitMs / 60000;
  return `FAIL: ${basename(file)} passed the per-file limit of ${Number.isInteger(min) ? min : Number(min.toFixed(2))} min and was stopped`;
}

// The runner's timer: checks every intervalMs, calls onStopped([{ file, pid, ranMs }]) for what it stopped. stop() ends it.
export function startWatchdog({ registryFile, limitMs, intervalMs = CHECK_INTERVAL_MS, onStopped }) {
  const skip = new Set();
  const timer = setInterval(() => {
    const stopped = stopOverdueFiles({ registryFile, limitMs, skip });
    if (stopped.length > 0) onStopped(stopped);
  }, intervalMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
