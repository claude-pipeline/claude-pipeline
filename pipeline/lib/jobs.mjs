// Detached jobs: Claude Code's Bash tool times out after 10 minutes and subagents cannot rely on
// background notifications, yet full verify, CI/merge waits and Codex reviews take 20-40. So a
// command is started detached (startJob), and callers poll in waits shorter than the limit (waitJob).
// Everything lives in files under <cwd>/<dir>/<name>/ so any process can read a job's state:
//   meta.json   what was started (name, command, cwd, tag, runId, startedAt) and the runner's pid
//   log         the command's stdout + stderr
//   child.json  the command's pid           exit.json   written by job-runner.mjs when it ends
//   stdout      the command's whole stdout (first 4 MiB; exit.json says outputTruncated), complete before exit.json exists
//               (jobs started by an older runner have none: readJob --full reports output: null)
// Each start gets a random runId. Callers pass a tag (the HEAD sha or tree fingerprint the job is
// about) and hand the runId back as expectRunId, so a result that belongs to a replaced run reads as
// 'replaced' instead of being mistaken for the current one.
// The command runs under /bin/sh (cmd.exe on Windows), which has no pipefail: a pipeline reports the
// status of its LAST command, so an earlier stage can fail unseen. Never pass a pipeline whose earlier
// stages matter; the pipeline only runs single scripts.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  mkdirSync, rmSync, writeFileSync, renameSync, readFileSync, statSync, lstatSync, readdirSync,
  openSync, readSync, closeSync,
} from 'node:fs';
import { constants as osConstants } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STDOUT_CAP_BYTES, STDOUT_FILE } from './job-output.mjs';

const RUNNER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'job-runner.mjs');
const NAME_RE = /^[A-Za-z0-9._-]+$/;
const TAIL_LINES = 40;
const TAIL_BYTES = 256 * 1024; // read only the end of the log: a verbose job can write gigabytes
// startJob writes meta.json before it knows the runner's pid; for this long that gap is not "lost".
const PID_GRACE_MS = 30_000;
const LOCK_STALE_MS = 60_000; // a <name>.starting lock this old was left by a starter that crashed

function checkName(name) {
  // '.', '..' and trailing dots would escape the jobs dir or collide on Windows (which drops them);
  // '<x>.starting' is the start lock of job <x>, so no job may be called that.
  if (typeof name !== 'string' || !NAME_RE.test(name) || /^\.+$/.test(name) || name.endsWith('.')
    || name.endsWith('.starting')) {
    throw new Error(`invalid job name ${JSON.stringify(name)}: use letters, digits, ".", "_" and "-" (no trailing ".")`);
  }
}

// jobDir is always a direct child of jobsDir (a name has no separator and is not all dots), and jobsDir
// must be cwd or below it, so nothing here can point startJob's delete at a directory outside the project.
function locate(name, { cwd, dir = '.review/jobs' } = {}) {
  checkName(name);
  const base = path.resolve(cwd ?? process.cwd());
  const jobsDir = path.resolve(base, dir);
  const rel = path.relative(base, jobsDir);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`job dir must be inside cwd: ${jobsDir} is outside ${base}`);
  }
  return { base, jobsDir, jobDir: path.join(jobsDir, name) };
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, file);
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM'; // exists, just not ours
  }
}

function runnerAlive(meta) {
  if (Number.isInteger(meta.runnerPid)) return isAlive(meta.runnerPid);
  const started = Date.parse(meta.startedAt);
  return Number.isFinite(started) && Date.now() - started < PID_GRACE_MS;
}

function isRunning(jobDir, name) {
  const meta = readJson(path.join(jobDir, 'meta.json'));
  if (!meta || meta.name !== name || readJson(path.join(jobDir, 'exit.json'))) return false;
  return runnerAlive(meta);
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// On Windows a lock the previous starter just removed is "delete pending" while another process still holds a handle on it, and
// mkdir of that name fails with EPERM (sometimes EACCES / EBUSY), not EEXIST, until the handle closes (CI run 42191794419).
// That is contention, not a fault: wait it out briefly, then surface the original error so a real permission problem is not hidden.
const LOCK_PENDING_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const LOCK_PENDING_TRIES = 50;
const LOCK_PENDING_WAIT_MS = 20;
const lockOps = { mkdir: (p) => mkdirSync(p), stat: (p) => statSync(p), rm: (p) => rmSync(p, { recursive: true, force: true }), sleep: sleepSync };

// mkdir is atomic, so whoever creates <name>.starting is the only starter of that job right now.
export function acquireStartLock(lock, ops = lockOps) {
  let pending = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      ops.mkdir(lock);
      return;
    } catch (err) {
      if (LOCK_PENDING_CODES.has(err.code)) {
        if (pending++ >= LOCK_PENDING_TRIES) throw err;
        ops.sleep(LOCK_PENDING_WAIT_MS);
        attempt--; // not a lost round: the lock is still being removed
        continue;
      }
      if (err.code !== 'EEXIST') throw err;
    }
    let age;
    try {
      age = Date.now() - ops.stat(lock).mtimeMs;
    } catch {
      continue; // released between our mkdir and our stat: try again
    }
    if (age <= LOCK_STALE_MS) break;
    ops.rm(lock); // a crashed starter's leftover
  }
  throw new Error('job already starting');
}

const META_FILE = 'meta.json';
const META_TOMBSTONE = 'meta.cleared.json';

// Only a directory that is demonstrably this job's (its meta.json or tombstone names it) or an empty leftover may
// be deleted; anything else (e.g. dir '.' with a project folder called like the job) is refused.
function clearOldJobDir(jobDir, name) {
  let st;
  try {
    st = lstatSync(jobDir);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  const isDir = st.isDirectory();
  // meta.cleared.json is the tombstone of an earlier, interrupted clear (see below): it names this job just as meta.json does, so the next start heals it.
  const ours = isDir && [META_FILE, META_TOMBSTONE].some((file) => readJson(path.join(jobDir, file))?.name === name);
  if (!ours && !(isDir && readdirSync(jobDir).length === 0)) {
    throw new Error(`refusing to replace ${jobDir}: it is not a job directory for "${name}"; remove it by hand if it is stale`);
  }
  // meta.json first: the run-id recheck of a reader of the old run (snapshot) reads it, so a directory that is half deleted can never pass it.
  // Renamed, not unlinked: a clear that is interrupted (or whose delete fails) leaves the tombstone, which still names the job, so the next start clears the rest.
  // The tombstone is deleted after every other entry (a recursive delete of the directory removes entries in directory order, tombstone possibly first), then the directory.
  if (ours) {
    try {
      renameSync(path.join(jobDir, META_FILE), path.join(jobDir, META_TOMBSTONE));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err; // already gone: only the tombstone is left
    }
  }
  for (const entry of readdirSync(jobDir)) {
    if (entry !== META_TOMBSTONE) rmSync(path.join(jobDir, entry), { recursive: true, force: true, maxRetries: 3 });
  }
  rmSync(path.join(jobDir, META_TOMBSTONE), { recursive: true, force: true, maxRetries: 3 }); // recursive: Node ignores maxRetries without it
  rmSync(jobDir, { recursive: true, force: true, maxRetries: 3 }); // a fresh log, never a mix of two runs
}

// policy is required: it is where the safety evaluators plug in, so a forgotten one must not mean
// "allow everything".
export function startJob(name, command, { cwd, dir, policy, env, tag } = {}) {
  if (typeof policy !== 'function') {
    throw new TypeError('startJob requires a policy(command) function; there is no allow-all default');
  }
  const { base, jobsDir, jobDir } = locate(name, { cwd, dir });
  if (typeof command !== 'string' || command === '') throw new TypeError('job command must be a non-empty string');
  if (tag !== undefined && tag !== null && typeof tag !== 'string') throw new TypeError('job tag must be a string');
  const verdict = policy(command);
  if (!verdict?.allow) throw new Error(`job refused: ${verdict?.reason ?? 'refused by policy'}`);
  try {
    if (!statSync(base).isDirectory()) throw new Error('not a directory');
  } catch {
    throw new Error(`job cwd does not exist: ${base}`);
  }

  mkdirSync(jobsDir, { recursive: true });
  const lock = path.join(jobsDir, `${name}.starting`);
  acquireStartLock(lock);
  try {
    if (isRunning(jobDir, name)) throw new Error('job already running');
    clearOldJobDir(jobDir, name);
    mkdirSync(jobDir);
    const runId = randomUUID();
    const meta = { name, command, cwd: base, tag: tag ?? null, runId, startedAt: new Date().toISOString(), runnerPid: null };
    writeJsonAtomic(path.join(jobDir, 'meta.json'), meta);

    const child = spawn(process.execPath, [RUNNER, jobDir, command], {
      cwd: base,
      env: env ? { ...process.env, ...env } : process.env,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => {}); // a failed spawn is reported through child.pid below, not as a crash
    if (!child.pid) {
      rmSync(jobDir, { recursive: true, force: true });
      throw new Error('could not start the job runner');
    }
    child.unref();
    writeJsonAtomic(path.join(jobDir, 'meta.json'), { ...meta, runnerPid: child.pid });
    return { name, jobDir, pid: child.pid, runId, tag: meta.tag };
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

// The last TAIL_BYTES of the log as { start (its byte offset in the log), buf }, null when there is none yet.
function readTail(jobDir) {
  let fd;
  try {
    fd = openSync(path.join(jobDir, 'log'), 'r');
    const size = statSync(path.join(jobDir, 'log')).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, start + got);
      if (n === 0) break;
      got += n;
    }
    return { start, buf: buf.subarray(0, got) };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// The lines of the last TAIL_BYTES of the log ([] when there is none yet).
function logLines(jobDir) {
  const tail = readTail(jobDir);
  if (tail === null) return [];
  const lines = tail.buf.toString('utf8').split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop(); // the final newline
  if (tail.start > 0 && lines.length > 1) lines.shift(); // we began mid-line
  return lines;
}

// Last TAIL_LINES lines of the log, '' when there is none yet.
const tailOf = (jobDir) => logLines(jobDir).slice(-TAIL_LINES).join('\n');

// A command announces something worth waking a waiter for with one log line: `pipeline-event <ISO time> <name> [<json>]` (the merge job's first queue removal).
// A wait of a run answers each such line once: EVENT_CURSOR in the job directory holds { end: the byte offset just past the last event line a wait returned, runId: the run that wait was of }, so an event printed before
// the wait began still wakes it, a later wait of the same run does not get it again, and a stamp in the far future hides nothing (the offset, not the time, decides). The next run
// of the job clears the directory, and the cursor with it; a cursor of another run (a stale waiter wrote it after the directory was recreated) counts as absent (a run whose meta.json has no runId is waited on as runId null, and its cursor matches it).
// `s`: the payload is the rest of a line already split on LF, and JSON.stringify leaves U+2028 / U+2029 raw in it.
const EVENT_LINE = /^pipeline-event (\S+) (\S+)(?: (.*))?$/s;
const EVENT_CURSOR = 'event-cursor.json';
// -> the first complete event line past the cursor as { name, time, data, end } (data: the parsed JSON, or null when the line has none or it is not JSON), else null.
function eventAfterCursor(jobDir, runId) {
  const tail = readTail(jobDir);
  if (tail === null) return null;
  const cursor = readJson(path.join(jobDir, EVENT_CURSOR));
  const after = (cursor?.runId ?? null) === runId && Number.isSafeInteger(cursor?.end) ? cursor.end : 0;
  let from = 0;
  if (tail.start > 0) { // we began mid-line: skip to the first line start
    const nl = tail.buf.indexOf(10);
    if (nl === -1) return null;
    from = nl + 1;
  }
  for (let nl = tail.buf.indexOf(10, from); nl !== -1; from = nl + 1, nl = tail.buf.indexOf(10, from)) {
    const end = tail.start + nl + 1;
    if (end <= after) continue;
    const m = EVENT_LINE.exec(tail.buf.toString('utf8', from, nl).replace(/\r$/, ''));
    if (m === null) continue;
    let data = null;
    try { data = m[3] === undefined ? null : JSON.parse(m[3]); } catch { /* the line carries no JSON */ }
    return { name: m[2], time: m[1], data, end };
  }
  return null;
}

function exitCodeOf({ code, signal }) {
  if (Number.isInteger(code)) return code;
  const num = osConstants.signals[signal];
  return num ? 128 + num : 1; // killed by a signal: report it the way a shell does
}

// The captured stdout of a finished job: { output: string, outputTruncated, drainTimedOut? } or { output: null } when this run has none (an older runner).
// drainTimedOut: a process the command left running still held stdout open when the runner's drain deadline passed, so later output is in the log only.
function fullOutput(jobDir, exit) {
  if (!Number.isInteger(exit.outputBytes)) return { output: null, outputTruncated: false };
  try {
    const buf = readFileSync(path.join(jobDir, STDOUT_FILE));
    return { output: buf.subarray(0, STDOUT_CAP_BYTES).toString('utf8'), outputTruncated: exit.outputTruncated === true, ...(exit.drainTimedOut === true ? { drainTimedOut: true } : {}) };
  } catch {
    return { output: null, outputTruncated: false };
  }
}

function takeSnapshot(jobDir, expectRunId, { full = false } = {}) {
  const meta = readJson(path.join(jobDir, 'meta.json'));
  if (!meta) return { state: 'missing' };
  if (expectRunId !== undefined && meta.runId !== expectRunId) return { state: 'replaced' };
  const identity = {
    name: meta.name ?? null, command: meta.command ?? null, cwd: meta.cwd ?? null,
    tag: meta.tag ?? null, runId: meta.runId ?? null,
  };
  const startedMs = Date.parse(meta.startedAt);
  let exit = readJson(path.join(jobDir, 'exit.json'));
  if (!exit && !runnerAlive(meta)) {
    exit = readJson(path.join(jobDir, 'exit.json')); // it may have finished between the two reads
    if (!exit) return { state: 'lost', ...identity, elapsedMs: Date.now() - startedMs, tail: tailOf(jobDir) };
  }
  if (!exit) return { state: 'running', ...identity, elapsedMs: Date.now() - startedMs, tail: tailOf(jobDir) };
  return {
    state: 'done',
    ...identity,
    exitCode: exitCodeOf(exit),
    ...(exit.signal ? { signal: exit.signal } : {}),
    startedAt: meta.startedAt,
    finishedAt: exit.finishedAt,
    elapsedMs: Date.parse(exit.finishedAt) - startedMs,
    tail: tailOf(jobDir),
    ...(full ? fullOutput(jobDir, exit) : {}),
  };
}

// A finished job's directory can be cleared and refilled by a new run (startJob) while we read it by pathname. takeSnapshot checks the run id once, up front, so after its
// exit / tail / stdout reads the meta.json is read again: another run id, or none, means those reads may belong to a different run. With expectRunId that answers 'replaced';
// without one the snapshot is retaken once, and a directory that changed again answers 'replaced' too.
function snapshot(jobDir, expectRunId, opts) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const s = takeSnapshot(jobDir, expectRunId, opts);
    if (s.runId === undefined) return s; // missing / replaced: nothing was read beyond meta.json
    const again = readJson(path.join(jobDir, 'meta.json'));
    if (again && (again.runId ?? null) === s.runId) return s;
    if (expectRunId !== undefined) return { state: 'replaced' };
  }
  return { state: 'replaced' };
}

export function readJob(name, opts = {}) {
  return snapshot(locate(name, opts).jobDir, opts.expectRunId, { full: opts.full === true });
}

// Could the job `name` still be running? For callers that must fail CLOSED (the installer's live-work scan, the lease judge). readJob answers
// 'missing' for a meta.json it cannot read or parse, and trusts any truthy record, which is right for a poller but would let a running job's lease be swept:
// here a record only counts when it has the SHAPE jobs.mjs writes (a plain object; meta.json with a positive 32-bit integer runnerPid, or a null / absent one and a parseable startedAt; exit.json
// with a parseable finishedAt). A usable exit.json says the job finished; otherwise a meta.json or exit.json that is PRESENT but unusable (unreadable,
// corrupt, or valid JSON that is not a record: {} / [] / 1) counts as running. A well-formed meta.json whose runner is dead is not running. Forged
// well-formed records are out of scope. A job folder with no meta.json at all (ENOENT / ENOTDIR: an empty leftover, a stray file) is not a job.
// Throws on an invalid name, like readJob. -> { running: boolean, why?: 'meta.json' | 'exit.json' } (why only when the answer rests on an unusable record).
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const parseable = (v) => typeof v === 'string' && Number.isFinite(Date.parse(v));
// runnerPid is usable only as a positive 32-bit integer (what process.kill can probe); null / absent is usable only with a parseable startedAt. A pid of any other
// type or range ("4242", 1.5, -7, 0, 2**40) is a record this code did not write.
const validPid = (p) => Number.isInteger(p) && p >= 1 && p <= 2147483647;
const metaUsable = (m) => isRecord(m) && (validPid(m.runnerPid) || ((m.runnerPid === null || m.runnerPid === undefined) && parseable(m.startedAt)));
const exitUsable = (e) => isRecord(e) && parseable(e.finishedAt);
function present(file) {
  try { statSync(file); return true; } catch (err) { return !(err?.code === 'ENOENT' || err?.code === 'ENOTDIR'); } // cannot even stat: treat as there
}

export function jobMayBeRunning(name, opts = {}) {
  const { jobDir } = locate(name, opts);
  const metaFile = path.join(jobDir, 'meta.json');
  const exitFile = path.join(jobDir, 'exit.json');
  if (!present(metaFile)) return { running: false };
  if (exitUsable(readJson(exitFile))) return { running: false };
  if (present(exitFile)) return { running: true, why: 'exit.json' };
  const meta = readJson(metaFile);
  if (!metaUsable(meta)) return { running: true, why: 'meta.json' };
  if (runnerAlive(meta)) return { running: true };
  // the runner is gone: it may have finished between the reads
  if (exitUsable(readJson(exitFile))) return { running: false };
  return present(exitFile) ? { running: true, why: 'exit.json' } : { running: false };
}

// Resolves with 'running' when the job is still going at timeoutMs, so callers loop on it; keep
// timeoutMs under the 10-minute tool limit (default 9 minutes). With expectRunId, a job directory that
// now belongs to another run (checked on every poll) resolves as 'replaced'.
// shouldStop() (optional) is polled with the snapshot: true ends the wait with the job still running (the caller's parent is gone).
// wakeOnEvent: a `pipeline-event` line in the log that no wait of this run has returned yet ends it with the job still running, as { ...snapshot, event }, even when the line
// was printed before this wait began; the line is then marked returned, so a caller that loops on waits is woken once per event. A wait without wakeOnEvent never marks one.
export async function waitJob(name, { cwd, dir, timeoutMs = 540_000, pollMs = 1000, expectRunId, full = false, shouldStop, wakeOnEvent = false } = {}) {
  const { jobDir } = locate(name, { cwd, dir });
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  for (;;) {
    const s = snapshot(jobDir, expectRunId, { full });
    if (s.state !== 'running') return s;
    if (shouldStop?.()) return { ...s, stopped: true };
    const found = wakeOnEvent ? eventAfterCursor(jobDir, s.runId) : null;
    if (found !== null) {
      // (the log was read by pathname: a run that replaced this one in between owns that event, not s.runId; a missing runId reads as null, like in snapshot)
      const again = readJson(path.join(jobDir, 'meta.json'));
      if (!again || (again.runId ?? null) !== s.runId) return { state: 'replaced' };
      const { end, ...event } = found;
      try { writeJsonAtomic(path.join(jobDir, EVENT_CURSOR), { end, runId: s.runId }); } catch { /* a cursor that cannot be kept: this wait still answers */ }
      return { ...s, event };
    }
    const left = deadline - Date.now();
    if (left <= 0) return s;
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, left)));
  }
}
