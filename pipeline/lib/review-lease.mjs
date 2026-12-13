// Review leases and the admission lock (plan 2026-11-10, PR B1): how an unattended `pipeline update` knows that a review is in flight and
// how a review command learns an update is swapping the pipeline. This module only stores, judges and locks; wiring it into the review
// commands, the stop ritual and the installer is done by their own modules.
//
// LEASES. A lease says "a Claude Code session (or a command in a plain terminal) is working on this worktree's review". They live in
// <accountHome>/.claude/pipeline-state/owner-go/review-leases/, inside the folder the frozen guard protects (an agent cannot delete or forge
// one; the pipeline CLI, which it runs but cannot steer, writes them). The folder is created through owner-go's realDirChain: every level a
// real directory, never a symlink. accountHome() is the passwd home, never $HOME. One file per holder: <sessionId>--v3.json for a session / TTL-only holder (the only file this code ever writes for a session), <id>.json for the others:
//   { version: 3, sessionId, pid, pidStart, host, machineId, ttlOnly?, leases: { <worktree>: { repoId, pr | branch, generation, openedAt, renewedAt, command?, markersAt?, jobOnly? } } }
// (`command` = the leased command that last renewed it, ^[a-z][a-z0-9-]*$, <= 32; every version. `markersAt` = the `renewedAt` of a write by a writer that gives every
// running command its own process marker (below): set equal to `renewedAt` on every open / renew of a session or TTL-only holder, so a renew by an older writer, which
// bumps only `renewedAt`, leaves the two different. Optional, ignored by readers that predate it).
// VERSIONS. 1 = a session / TTL-only file written before #1240 (no host / machineId), named <sessionId>.json and judged by the local ps. This code READS and judges it as a holder of its
// own, but never writes, merges into or rewrites it, and an open / close of a session never touches it: the only thing it may do to one is the sweeper removing a version-1 file whose every
// lease is dead (what the sweeper did to it before #1240; a partly dead file is left as it is). A session therefore can have two independent files, <id>.json (version 1, an older
// CLI's) and <id>--v3.json (version 3, ours), each listed, judged (by its OWN pid / host) and reported on its own; a scan may show the same session id twice, once per file.
// 2 = a process or job file (below). 3 = a session / TTL-only file that carries host + machineId (#1240): a reader before 3 rejects it at `rec.version !== 1`, so the file
// is "unreadable" = live there and its sweeper never touches it (a version-1 file with host would be judged by that old reader's local ps on a shared home and swept). The name
// <sessionId>--v3.json (not <sessionId>.json) keeps an older CLI's close, which deletes a <sessionId>.json it cannot parse, away from it: it matches the older FILE_RE as a holder
// called <sessionId>--v3 (listed, unreadable, live) that no older close ever opens. SESSION_ID refuses a session id ending in --v3 for this code's own sessions. The file name
// <X>--v3.json is ambiguous only for an older CLI's session literally named <X>--v3 (it writes a version-1 record there): such a file is read and judged as that session's version-1
// holder, and this code fails closed for X (review-lease-unwritable) rather than overwrite or delete it. The reverse (an older CLI closing session <X>--v3 deletes X's version-3 file)
// cannot be prevented from here; real session ids are UUIDs or ttl-<hex>, so it cannot arise.
// A session edits only its own file, under a per-file lock (`lease-<sessionId>`), so two sessions on one PR hold two leases and one closing
// never removes the other. Writes are atomic (temp file + rename). Every open gets a new `generation`; closing may name it, so a late
// `ended` run cannot close a lease that was resumed since. A branch lease becomes a PR lease on the first call that knows the PR (same generation).
//
// HOLDER IDENTITY (Fable P2-5). The nearest Claude Code ancestor's pid (claude-ancestry.mjs) -> that session's own record
// <config>/sessions/<pid>.json (worktree-prune/live-sessions.mjs, every ~/.claude* config dir, so both accounts) -> sessionId; its start time
// is what `ps` reports for the pid (and must agree with the record's procStart). A lease is LIVE only while: its pid is running AND started when
// the lease says (pid reuse) AND the session record for that pid still carries the lease's sessionId (a `/clear` keeps the pid but changes the id
// -> dead) AND renewedAt is within LEASE_TTL_MS (6 h: an idle terminal stops blocking updates). A long Fable pass with no pipeline command in
// between stays "live" for every judge except the installer's (IN-FLIGHT ONLY, below): the session is alive and the TTL is long. Things that cannot be placed fail toward "live", never toward "dead":
//   - an unreadable or malformed lease file counts as LIVE (listed in `unreadable`; blocking() merges it with `live`);
//   - ps cannot be asked, or the session record is missing/unmatched while the pid runs: live until the TTL.
// A lease whose session is gone, or that is past the TTL, is still live while a detached `P job` runs in its worktree (jobLive: <worktree>/.review/jobs/*, jobs.mjs).
// IN-FLIGHT ONLY (owner decisions 2026-12-13; opts.inFlightOnly, passed by live-work-scan for the unattended installer and by `pipeline leases` to show what the installer
// waits for). A session sitting BETWEEN pipeline commands is not work in flight: a new install is picked up by the open review's next command (every command is a fresh
// process). What is in flight is a running command, and every leased command of a session or TTL-only holder is also a PROCESS holder for its own process (below; review-lease-wiring.mjs
// opens that marker before the session's lease and closes it when the command ends). So in this mode a session or TTL-only entry with `markersAt === renewedAt` does not block by
// itself (its running commands are their own proc- files, judged by pid evidence like any terminal command, uncertain = live + `unchecked`); a detached job in its worktree still
// blocks it (the job rule, jobOnly leases included). An entry without the stamp, or with a stamp that differs from `renewedAt` (an older writer renewed it, and its commands have no
// marker), is judged by the old rule: it blocks while its session lives or within the TTL. Every other judge (the sweep, closing, the default scan) and every other holder kind
// (process, job, unreadable files) judge as always in every mode.
// LEASED COMMANDS INSIDE A JOB (review round 1, R1-F1). codex-review, ci-wait, merge-hold --wait and merge run as `P job start NAME -- pipeline <cmd>`: no Claude
// ancestor, CLAUDECODE=1. `job start` (which runs in the session) puts holderHandoff() into the job's env (HOLDER_ENV = JSON { sessionId, pid, pidStart }); the
// job's command trusts it only when verifiedSession() agrees (that pid still runs, same ps start, its record still names that sessionId). Then its lease is the
// SESSION's, and the session's summary / ended closes it. Closing while a job still runs keeps the lease as `jobOnly: true` (live only while a job runs there,
// dead the moment it ends, whatever the session or the TTL); a job's own renewals keep it job-scoped, a command of the session itself clears the flag.
// The handed identity is only a public fact (any same-user process can read the three values), so a job holder can only STRENGTHEN: it renews, opens a jobOnly
// lease where the session has none, or reopens / closes one that is already jobOnly; it never reopens, re-aims, clears or closes a normal lease (R2-F1).
// A handed identity that does not check out (forged, the session gone or cleared) falls back to the TTL-only holder.
// CLAUDECODE=1 (or a Claude ancestor) but the session cannot be looked up (no record, no ps, Windows) -> a TTL-ONLY lease: pid and pidStart null,
// live for 6 h after the last renewal. Its holder id is `ttl-<hash of the worktree>`: stable across commands (each is a fresh process) and bounded
// in number; the cost is that two unidentifiable sessions on the same worktree share one lease.
//
// PROCESS HOLDERS (plan 2026-11-12, #249). A plain terminal (no Claude ancestor, no CLAUDECODE) is a PROCESS holder: resolveHolder gives it
// { kind: 'process', sessionId: 'proc-<pid>-<8 random hex>', pid, pidStart | null }, one id per process (memoised), so the close finds the file the open wrote and a reused
// pid never shares one. It goes through admission like any other holder. Its file is VERSION 2 so that every older reader fails closed by construction (they require
// version 1: the file is "unreadable" = live, and their sweeper never touches it): { version: 2, holder: 'process', sessionId, pid, pidStart, host, machineId, leases }.
// A process lease is judged by evidence, never by age (no TTL): dead only when ps lists no such pid, or the pid runs with another start (reused), or kill(pid, 0) says
// ESRCH (the second source needs no ps); live when ps shows the pid with the recorded start; anything else is UNCERTAIN (ps unavailable, our own pid missing from ps's
// answer = the canary, no start time recorded, a holder from another host / machine id): live with `unchecked: true` and a `hint` ("delete <file> if no pipeline
// command is running in a terminal or a session"). An uncertain lease blocks and is never swept; unchecked entries are what live-work-scan turns into a scan-error. An unreadable
// proc- / job- file is reported the same way. Only PIPELINE code that loads files from the install needs this protection: a child that outlives a killed command
// (a Codex run, a verify step) loads nothing from the install and its result is already orphaned, so it is deliberately not tracked; every child that does load the
// install is a pipeline CLI process that takes its own lease, and detached `P job` runs are covered by the job rule.
// PROCESS MARKERS OF SESSION COMMANDS (owner decision 2026-12-13). A leased command that runs under a session or TTL-only holder (a session's own, or one inside a `P job`) ALSO
// takes a process holder's lease for its own process (opts.asProcess), through the same open / close path, admission included, and closes it on exit like a terminal command
// (the exit / signal handlers of the wiring). The session's entry then only says "this review is open"; the installer's in-flight scan blocks on the markers. A plain terminal
// command is already a process holder and takes no second one.
// `kind: 'none'` exists only as an injected test seam (opts.processHolder === false); production never returns it, so { skipped: 'no-session' } is a seam answer.
// JOB-SCOPED LEASES OF A PROCESS. Closing a lease while a detached job still runs in the worktree must keep it. A process holder's file would then outlive its pid, so
// closeLease MOVES the lease into ONE shared file per worktree, job-<16 hex of the canonical worktree>.json ({ version: 2, holder: 'job', host, machineId, leases },
// jobOnly leases only, no pid), under that file's own per-file lock, and removes its own proc file. jobOnly leases and job files are judged by the job rule ONLY, first:
// live while a job runs there, dead the moment none does. closeLeaseSync (the exit / signal handler's close) takes no lock on its own file and moves only if it can
// take the job file's lock within a short spin; otherwise it keeps its own proc file, the lease marked jobOnly. sweepDeadLeases({ only: ['proc-', 'job-'] }) lets a
// command clean up dead terminal leases without judging session files.
// UNREADABLE JOBS FOLDER (#259). liveJobIn answers true | false | { unreadable: <code> } (ENOENT / ENOTDIR = no jobs); a jobLive that throws counts as { unreadable: 'error' }.
// The lease then stays live with a distinct reason and `unchecked: true`; closeLease keeps it job-scoped and returns `jobRunning: 'unknown'`.
//
// ADMISSION. A separate lock, `admission`, in the SAME protected folder, resolved from accountHome() only (never PIPELINE_LOCK_DIR, never
// CLAUDE_CONFIG_DIR: the two accounts share one). The installer holds it across the scan and the swap (acquireAdmission/releaseAdmission);
// opening or renewing a lease takes it briefly (withAdmission, bounded wait, then code 'update-in-progress'). Closing a lease never takes it:
// ending a review must not fail because an update is running, and a stale lease only makes the scan defer.
//   LOCK ORDER: installer lock -> admission -> (per-file lease lock); a review command: admission (brief, released) -> per-PR state lock -> model-floor.
//   Nothing the installer runs while it holds admission may open a lease (that would wait on itself).
//
// Tests: PIPELINE_REVIEW_LEASE_DIR redirects the folder; like PIPELINE_MODEL_FLOOR_DIR it is honoured ONLY by a repo checkout (an installed copy
// ignores it with one stderr warning) and is deliberately not in the guard's seam list. Every function takes the same injectable options:
// dir, home, env, root, warn (folder), now (epoch ms), ancestorPid (number | null | () => number | null), ancestry (claudeCodeAncestorPid opts),
// starts (pids -> Map<pid, start> | null; trusted as given, the real ps path adds the own-pid canary), psRun (psStarts' own run seam), sessionRecord (pid -> { sessionId,
// procStart } | null), jobLive (worktree -> true | false | { unreadable }), kill (pid, 0 probe), host / machineId (this machine), processHolder (false: kind none; or
// { sessionId, pid, pidStart } to stand in for this process), only (scanLeases, sweepDeadLeases: holder-id prefixes; other holders are neither read nor judged), jobLockWaitMs (closeLeaseSync), inFlightOnly (scanLeases: the installer's judge, see above),
// asProcess (open / close / closeLeaseSync: act as this process's own holder, the process marker of a command that runs inside a session; see PROCESS HOLDERS).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { accountHome, canonicalPath } from './paths.mjs';
import { LockTimeoutError, acquire, isPidAlive, readMachineId, release, tryAcquire, withLock } from './locks.mjs';
import { seamValue } from './seams.mjs';
import { claudeCodeAncestorPid } from './claude-ancestry.mjs';
import { claudeConfigDirs, psStarts } from './worktree-prune/live-sessions.mjs';
import { jobMayBeRunning } from './jobs.mjs';
import { OWNER_GO_REL, realDirChain } from '../hooks/lib/owner-go.mjs';

export const LEASES_REL = `${OWNER_GO_REL}/review-leases`;
export const LEASE_DIR_ENV = 'PIPELINE_REVIEW_LEASE_DIR';
export const HOLDER_ENV = 'PIPELINE_LEASE_HOLDER';
export const ADMISSION_LOCK = 'admission';
export const LEASE_TTL_MS = 6 * 60 * 60 * 1000;
export const ADMISSION_WAIT_MS = 20_000;
export const FILE_LOCK_WAIT_MS = 5_000;
export const UPDATE_IN_PROGRESS = 'pipeline update in progress, retry in a minute';
const FILE_MAX_BYTES = 256 * 1024;
const TMP_STALE_MS = 10 * 60 * 1000;
const FILE_RE = /^([A-Za-z0-9][A-Za-z0-9_-]*)\.json$/;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*(?<!--v3)$/; // a real session id never ends in the v3 file suffix: <id>--v3.json is that session's file, not a holder named <id>--v3
const V3_SUFFIX = '--v3';
const BUSY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const PROC_ID = /^proc-([1-9][0-9]*)-[0-9a-f]{8}$/;
const JOB_ID = /^job-[0-9a-f]{16}$/;
const COMMAND_RE = /^[a-z][a-z0-9-]*$/;
const COMMAND_MAX = 32;
const JOB_LOCK_WAIT_MS = 500; // closeLeaseSync: how long the exit handler spins for the shared job file's lock before keeping its own file

const codeError = (code, message, extra) => Object.assign(new Error(message), { code }, extra);
const norm = (s) => String(s ?? '').trim().replace(/\s+/g, ' ');
const iso = (ms) => new Date(ms).toISOString();
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const isPosInt = (n) => Number.isSafeInteger(n) && n > 0;
const stateDirOf = (opts) => path.join(opts.home ?? accountHome(), '.claude', 'pipeline-state');
const nowOf = (opts) => (Number.isFinite(opts.now) ? opts.now : Date.now());

// ---- where the leases live ---------------------------------------------------------------------------------------------------------------
// `dir` (injected, in-process tests) wins; else $PIPELINE_REVIEW_LEASE_DIR (checkout only); else the account's folder (`home` injectable).
export function leasesDir({ dir, home, env, root, warn } = {}) {
  if (dir) return path.resolve(dir);
  const seamOpts = {};
  if (root !== undefined) seamOpts.root = root;
  if (warn !== undefined) seamOpts.warn = warn;
  const override = seamValue(LEASE_DIR_ENV, env, seamOpts);
  if (override) return path.resolve(override);
  return path.join(home ?? accountHome(), ...LEASES_REL.split('/'));
}

// Create the folder through owner-go's real-directory chain (the same rule as model-floor): from <home>/.claude down for the account's folder,
// only from its own name for an injected or overridden one. Throws 'review-lease-unwritable' when a level is missing, not a directory, or a symlink.
function ensureDir(opts) {
  const dir = leasesDir(opts);
  const standard = !opts.dir && dir === path.join(opts.home ?? accountHome(), ...LEASES_REL.split('/'));
  let ok;
  if (standard) ok = fs.existsSync(opts.home ?? accountHome()) && realDirChain(opts.home ?? accountHome(), LEASES_REL);
  else {
    try { fs.mkdirSync(path.dirname(dir), { recursive: true }); } catch { /* realDirChain reports it */ }
    ok = realDirChain(path.dirname(dir), path.basename(dir));
  }
  if (!ok) throw codeError('review-lease-unwritable', `cannot create the review lease folder ${dir}: a level of it is missing, not a directory, or a symlink`);
  return dir;
}

// ---- admission ---------------------------------------------------------------------------------------------------------------------------
// Takes the machine-wide admission lock, waiting up to waitMs, then throws code 'update-in-progress' (message `busyMessage`). Returns the lock handle
// for releaseAdmission. The installer holds it across scan + swap + its own verification.
export async function acquireAdmission({ waitMs = ADMISSION_WAIT_MS, pollMs = 100, busyMessage = UPDATE_IN_PROGRESS, ...opts } = {}) {
  const dir = ensureDir(opts);
  try {
    return await acquire(ADMISSION_LOCK, { dir, waitMs, pollMs, machineId: readMachineId({ stateDir: stateDirOf(opts) }) });
  } catch (err) {
    if (err instanceof LockTimeoutError) throw codeError('update-in-progress', busyMessage, { cause: err });
    throw err;
  }
}

// true when this call released the lock (false: it is gone or no longer ours).
export const releaseAdmission = (lock) => release(lock);

// fn(lock) runs holding admission; released afterwards whatever fn does. For review commands: keep fn short.
export async function withAdmission(fn, opts = {}) {
  const lock = await acquireAdmission(opts);
  try {
    return await fn(lock);
  } finally {
    try { release(lock); } catch { /* a release failure must not hide fn's own outcome */ }
  }
}

async function withFileLock(sessionId, dir, opts, fn) {
  const waitMs = opts.fileWaitMs ?? FILE_LOCK_WAIT_MS;
  try {
    return await withLock(`lease-${sessionId}`, () => fn(), { dir, waitMs, pollMs: 25, machineId: readMachineId({ stateDir: stateDirOf(opts) }) });
  } catch (err) {
    if (err instanceof LockTimeoutError) throw codeError('review-lease-busy', `the review lease file for ${sessionId} is busy (waited ${waitMs} ms): ${err.message.replace(/ To clear it by hand.*$/, '')}`, { cause: err });
    throw err;
  }
}

// ---- holder identity ---------------------------------------------------------------------------------------------------------------------
// <config>/sessions/<pid>.json in any ~/.claude* config dir (both accounts) or $CLAUDE_CONFIG_DIR -> { sessionId, procStart | null } or null.
export function readSessionRecord(pid, { home, env = process.env } = {}) {
  let configs;
  try { configs = claudeConfigDirs(home ?? accountHome(), env); } catch { return null; }
  for (const config of configs) {
    let rec;
    try { rec = JSON.parse(fs.readFileSync(path.join(config, 'sessions', `${pid}.json`), 'utf8')); } catch { continue; }
    if (rec && rec.pid === pid && typeof rec.sessionId === 'string' && SESSION_ID.test(rec.sessionId)) {
      return { sessionId: rec.sessionId, procStart: typeof rec.procStart === 'string' && rec.procStart ? norm(rec.procStart) : null };
    }
  }
  return null;
}

// The session that owns Claude Code process `pid`: ps start time + its own record must exist and agree. `expect` ({ sessionId, pidStart }, from an
// identity handed to a job) must match them too. -> { kind: 'session', sessionId, pid, pidStart } | null.
function verifiedSession(pid, opts, expect) {
  const start = askPs([pid], opts)?.get(pid);
  let rec = null;
  try { rec = (opts.sessionRecord ?? ((p) => readSessionRecord(p, opts)))(pid); } catch { rec = null; }
  if (!start || !rec || !SESSION_ID.test(rec.sessionId ?? '') || (rec.procStart && norm(rec.procStart) !== norm(start))) return null;
  if (expect && (rec.sessionId !== expect.sessionId || norm(start) !== norm(expect.pidStart))) return null;
  return { kind: 'session', sessionId: rec.sessionId, pid, pidStart: norm(start) };
}

// The identity `job start` handed to its job (HOLDER_ENV: JSON { sessionId, pid, pidStart }) -> that, or null when absent or malformed.
function handedIdentity(env) {
  const raw = env?.[HOLDER_ENV];
  if (typeof raw !== 'string' || raw === '' || raw.length > 1024) return null;
  let v;
  try { v = JSON.parse(raw); } catch { return null; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  if (!isPosInt(v.pid) || typeof v.sessionId !== 'string' || !SESSION_ID.test(v.sessionId) || typeof v.pidStart !== 'string' || v.pidStart === '') return null;
  return { sessionId: v.sessionId, pid: v.pid, pidStart: v.pidStart };
}

// ps for the judge and the holder, ONE source of truth: Map<pid, start> or null when ps cannot answer. The default asks the real ps with OUR OWN pid in
// the query as a canary (R4-5): a ps that rejects `-o lstart=` exits 1 with no output, which psStarts reads as "none of them runs", so an answer that does
// not list our own (running) pid is no answer. An injected `starts` (tests) is trusted as it is; `psRun` is psStarts' own seam.
function askPs(pids, opts) {
  try {
    if (opts.starts) return opts.starts(pids) ?? null;
    const asked = [...new Set([process.pid, ...pids])];
    const answer = psStarts(asked, opts.psRun);
    return answer && answer.has(process.pid) ? answer : null;
  } catch { return null; }
}

// This process's own holder (a plain terminal command): one random id per process, so two commands never share a file even if a pid is reused, and the
// close of a command finds the file its open wrote. pidStart (ps's start time for our own pid) is memoised too, unless ps is injected.
let memo = null; // { pid, sessionId, pidStart?: string | null }
export function _resetProcessHolderForTests() { memo = null; }
function processHolder(opts) {
  if (opts.processHolder === false) return { kind: 'none' }; // test seam; production never passes it
  if (opts.processHolder && typeof opts.processHolder === 'object') return { kind: 'process', ...opts.processHolder };
  if (!memo || memo.pid !== process.pid) memo = { pid: process.pid, sessionId: `proc-${process.pid}-${randomBytes(4).toString('hex')}` };
  let pidStart = memo.pidStart;
  if (pidStart === undefined || opts.starts || opts.psRun) {
    const start = askPs([process.pid], opts)?.get(process.pid);
    pidStart = typeof start === 'string' && start ? norm(start) : null;
    if (!opts.starts && !opts.psRun) memo.pidStart = pidStart;
  }
  return { kind: 'process', sessionId: memo.sessionId, pid: process.pid, pidStart };
}

// Who is asking? -> { kind: 'session', sessionId, pid, pidStart, viaJob? } | { kind: 'ttl', sessionId, pid: null, pidStart: null }
// | { kind: 'process', sessionId: 'proc-<pid>-<8 hex>', pid, pidStart | null } (a plain terminal command; { kind: 'none' } only through the test seam).
// `worktree` only seeds the id of a TTL-only holder. A command inside a detached `P job` has no Claude ancestor but CLAUDECODE=1: when `job start` handed
// it the session's identity (HOLDER_ENV) and that session is still the real one (same ps start, same record: the checks a direct holder gets), it
// is that session's holder (viaJob), so its lease lands in the session's own file and the session's summary / ended closes it. Anything that does
// not check out (forged, stale, the session gone or cleared) is NOT trusted: the TTL-only holder below.
function ancestorOf(opts) {
  let ancestor = null;
  try {
    const given = opts.ancestorPid;
    ancestor = given !== undefined ? (typeof given === 'function' ? given() : given) : claudeCodeAncestorPid(opts.ancestry ?? {});
  } catch { ancestor = null; }
  return isPosInt(ancestor) ? ancestor : null;
}

// Would resolveHolder answer with this process's own holder (a plain terminal)? Cheap for a session (CLAUDECODE=1 decides without asking ps), so the wiring can
// register its exit / signal close BEFORE the lease file is written (a signal between the write and the registration would leave the file behind).
export function isProcessHolderCase(opts = {}) {
  if (opts.asProcess === true) return true;
  if ((opts.env ?? process.env).CLAUDECODE === '1') return false;
  return ancestorOf(opts) === null;
}

export function resolveHolder({ worktree, ...opts } = {}) {
  const env = opts.env ?? process.env;
  if (opts.asProcess === true) return processHolder(opts); // the process marker of a session's command: this process's own holder, whoever its session is
  const ancestor = ancestorOf(opts);
  if (ancestor === null && env.CLAUDECODE !== '1') return processHolder(opts);
  if (ancestor !== null) {
    const direct = verifiedSession(ancestor, opts);
    if (direct) return direct;
  } else {
    const handed = handedIdentity(env);
    const viaJob = handed && verifiedSession(handed.pid, opts, handed);
    if (viaJob) return { ...viaJob, viaJob: true };
  }
  const seed = canonicalPath(String(worktree ?? ''));
  return { kind: 'ttl', sessionId: `ttl-${createHash('sha256').update(seed).digest('hex').slice(0, 16)}`, pid: null, pidStart: null };
}

// The env `job start` gives its job so a leased command run inside it (codex-review, ci-wait, merge-hold --wait, merge) joins the SESSION's lease:
// { [HOLDER_ENV]: JSON } for a verified session holder (a direct one, or one already handed down), {} otherwise (a plain terminal; a TTL-only holder is
// derived the same way inside the job, so there is nothing to hand over).
export function holderHandoff({ worktree, ...opts } = {}) {
  let holder;
  try { holder = resolveHolder({ worktree, ...opts }); } catch { return {}; }
  if (holder.kind !== 'session') return {};
  return { [HOLDER_ENV]: JSON.stringify({ sessionId: holder.sessionId, pid: holder.pid, pidStart: holder.pidStart }) };
}

// ---- reading and writing one holder's file ----------------------------------------------------------------------------------------------
// A holder FILE is <stem>.json. A session / TTL-only holder's own file is <id>--v3.json (version 3); a process / job file is <id>.json. Any other <stem>.json is a version-1 holder
// (an older CLI's session file, or a session literally named <X>--v3 in <X>--v3.json), read by its stem and never written by this code.
const isTerminalId = (id) => PROC_ID.test(id) || JOB_ID.test(id);
const stemFile = (dir, stem) => path.join(dir, `${stem}.json`);
const fileOf = (dir, sessionId) => stemFile(dir, isTerminalId(sessionId) ? sessionId : `${sessionId}${V3_SUFFIX}`);
const jobIdOf = (key) => `job-${createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
const deleteHint = (file) => `delete ${file} if no pipeline command is running in a terminal or a session`;
const validCommand = (c) => typeof c === 'string' && c.length <= COMMAND_MAX && COMMAND_RE.test(c);
const hostOf = (opts) => opts.host ?? os.hostname();
const machineOf = (opts) => (opts.machineId !== undefined ? opts.machineId : readMachineId({ stateDir: stateDirOf(opts) })) ?? null;

function validLease(l) {
  return l && typeof l === 'object' && !Array.isArray(l)
    && typeof l.repoId === 'string' && l.repoId !== ''
    && typeof l.generation === 'string' && l.generation !== ''
    && Number.isFinite(Date.parse(l.openedAt)) && Number.isFinite(Date.parse(l.renewedAt))
    && (l.pr === undefined || isPosInt(l.pr)) && (l.branch === undefined || (typeof l.branch === 'string' && l.branch !== ''))
    && (l.pr !== undefined || l.branch !== undefined)
    && (l.jobOnly === undefined || l.jobOnly === true)
    && (l.command === undefined || validCommand(l.command))
    && (l.markersAt === undefined || Number.isFinite(Date.parse(l.markersAt)));
}

// -> { ok: true, rec } | { ok: false, absent: true } | { ok: false, why }. Anything but a plain regular file with a valid body is `why`.
// Version 3 (session / TTL-only holders, host + machineId required) and the older version 1 (the same without host, from before #1240). Version 2 only as a process file (proc-<pid>-<8 hex>, holder 'process', the pid of its name) or the shared job
// file of a worktree (job-<16 hex>, holder 'job', job-scoped leases only, no pid); a job file's rec is returned with sessionId = its name and pid / pidStart null.
// Every reader before version 2 rejects it at `rec.version !== 1`: unreadable = live, and its sweeper never touches an unreadable file.
// readStem reads ONE file by its name and nothing else (two files are never merged): <X>--v3.json holds X's version-3 record, or a version-1 record of the session <X>--v3.
function readStem(dir, stem) {
  const file = stemFile(dir, stem);
  if (isTerminalId(stem)) return readHolderFile(file, stem, 2);
  const v3Of = stem.endsWith(V3_SUFFIX) ? stem.slice(0, -V3_SUFFIX.length) : undefined;
  return readHolderFile(file, stem, 1, v3Of !== undefined && v3Of !== '' && !isTerminalId(v3Of) ? v3Of : undefined);
}

// This session's OWN file (the version-3 file; a process / job id its own). A version-1 record found at <id>--v3.json belongs to the older session <id>--v3: `foreign`, which the
// callers refuse to write, close or delete.
function readHolder(dir, sessionId) {
  const read = readStem(dir, isTerminalId(sessionId) ? sessionId : `${sessionId}${V3_SUFFIX}`);
  if (read.ok && read.rec.sessionId !== sessionId) return { ok: false, foreign: true, file: fileOf(dir, sessionId), why: `holds the version 1 lease of the older session ${read.rec.sessionId}` };
  return read;
}

function readHolderFile(file, sessionId, want, v3Of) {
  let st;
  try { st = fs.lstatSync(file); } catch (err) { return err?.code === 'ENOENT' ? { ok: false, absent: true } : { ok: false, file, why: `cannot stat (${err?.code ?? err?.message})` }; }
  if (!st.isFile()) return { ok: false, file, why: 'not a regular file (a symlink or a directory)' };
  if (st.size > FILE_MAX_BYTES) return { ok: false, file, why: `larger than ${FILE_MAX_BYTES} bytes` };
  let rec;
  try { rec = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) { return { ok: false, file, why: err instanceof SyntaxError ? 'not JSON' : `cannot read (${err?.code ?? err?.message})` }; }
  const bad = (why) => ({ ok: false, file, why });
  if (v3Of !== undefined && rec && rec.version === 3) { sessionId = v3Of; want = 3; } // <X>--v3.json holding a version-3 record: session X's own file
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return bad('unexpected shape (version / sessionId)');
  const proc = PROC_ID.exec(sessionId);
  const job = JOB_ID.test(sessionId);
  const hostOk = typeof rec.host === 'string' && rec.host !== '' && (rec.machineId === null || typeof rec.machineId === 'string');
  if (want !== 2 && rec.version === want) {
    if (rec.sessionId !== sessionId) return bad('unexpected shape (version / sessionId)');
    if (!(rec.pid === null || isPosInt(rec.pid)) || !(rec.pidStart === null || typeof rec.pidStart === 'string')) return bad('bad pid / pidStart');
    // host / machineId are optional on version 1 (files written before #1240 have neither) and required on 3; when present they must be well formed.
    if (rec.version === 3 && !hostOk) return bad('bad host / machineId');
    if (rec.host !== undefined && !hostOk) return bad('bad host / machineId');
    if (rec.host === undefined && rec.machineId !== undefined) return bad('bad host / machineId');
  } else if (rec.version === 2 && proc) {
    if (rec.holder !== 'process' || rec.sessionId !== sessionId) return bad('unexpected shape (version / holder / sessionId)');
    if (rec.pid !== Number(proc[1]) || !isPosInt(rec.pid) || !(rec.pidStart === null || typeof rec.pidStart === 'string') || !hostOk) return bad('bad pid / pidStart / host');
  } else if (rec.version === 2 && job) {
    if (rec.holder !== 'job' || rec.sessionId !== undefined || rec.pid !== undefined || rec.pidStart !== undefined) return bad('unexpected shape (version / holder)');
    if (!hostOk) return bad('bad host / machineId');
  } else return bad('unexpected shape (version / sessionId)');
  if (!rec.leases || typeof rec.leases !== 'object' || Array.isArray(rec.leases)) return bad('no leases object');
  for (const [wt, l] of Object.entries(rec.leases)) {
    if (!path.isAbsolute(wt) || !validLease(l) || (job && l.jobOnly !== true)) return bad(`malformed lease for ${JSON.stringify(wt)}`);
  }
  return { ok: true, rec: job ? { ...rec, sessionId, pid: null, pidStart: null } : rec };
}

// The record to store for `holder` (a process holder: a version-2 process file; anyone else: the version-3 file, which names host + machineId).
function recordFor(holder, leases, opts) {
  if (holder.kind === 'process') return { version: 2, holder: 'process', sessionId: holder.sessionId, pid: holder.pid, pidStart: holder.pidStart ?? null, host: hostOf(opts), machineId: machineOf(opts), leases };
  // host / machineId (#1240): with a shared account home another machine reads this file, and its own ps says nothing about our pid (judged in makeJudge).
  // Version 3, not 1: an older reader accepts version 1 without looking at host and would judge (and sweep) a foreign lease by its own ps.
  return { version: 3, sessionId: holder.sessionId, pid: holder.pid, pidStart: holder.pidStart, host: hostOf(opts), machineId: machineOf(opts), ...(holder.kind === 'ttl' ? { ttlOnly: true } : {}), leases };
}

// A job file carries neither a pid nor a session id on disk (its name says which worktree it is for).
const toDisk = (rec) => {
  if (rec.holder !== 'job') return rec;
  const out = { ...rec };
  delete out.sessionId;
  delete out.pid;
  delete out.pidStart;
  return out;
};

// Atomic: a temp file in the same folder, then rename over the target (rename replaces a symlink at the target rather than following it).
// Windows refuses a rename while another process has the file open: retry briefly.
// A session / TTL-only holder's record is version 3 (recordFor) and goes to <id>--v3.json; a legacy <id>.json is never touched here.
function writeHolder(dir, rec) {
  const file = fileOf(dir, rec.sessionId);
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(toDisk(rec), null, 2)}
`, { flag: 'wx', mode: 0o600 });
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(tmp, file); break; } catch (err) {
      if (attempt < 40 && BUSY_CODES.has(err?.code)) { sleepSync(25); continue; }
      try { fs.rmSync(tmp, { force: true }); } catch { /* leave it: sweep removes stale temp files */ }
      throw err;
    }
  }
}

// This holder's OWN file only (never a legacy sibling).
const removeHolder = (dir, sessionId) => fs.rmSync(fileOf(dir, sessionId), { force: true });

// ---- judging -----------------------------------------------------------------------------------------------------------------------------
// The default jobLive: a detached `P job` still running in the worktree (jobs.mjs keeps its record under <worktree>/.review/jobs/<name>/).
// -> true | false | { unreadable: <code> }. Only "no such folder" (ENOENT) or "a parent is not a folder" (ENOTDIR: a job needs .review/jobs/<name>/, which cannot exist under
// a file) means no jobs; an unreadable folder (EACCES, EIO ...) may hide a running job, so it fails closed and carries its code (live-work-scan does the same).
export function liveJobIn(worktree) {
  let names;
  try { names = fs.readdirSync(path.join(worktree, '.review', 'jobs')); } catch (err) {
    return err?.code === 'ENOENT' || err?.code === 'ENOTDIR' ? false : { unreadable: err?.code ?? 'error' };
  }
  for (const name of names) {
    try { if (jobMayBeRunning(name, { cwd: worktree }).running) return true; } catch { /* not a job name */ }
  }
  return false;
}

// A jobLive answer in one shape: true | false | { unreadable }. A THROWING jobLive is not "no job": it is { unreadable: 'error' } (fail closed).
function jobStateOf(jobLive, worktree) {
  try {
    const r = jobLive(worktree);
    if (r === true) return true;
    if (r && typeof r === 'object' && r.unreadable !== undefined) return { unreadable: String(r.unreadable || 'error') };
    return false;
  } catch { return { unreadable: 'error' }; }
}

// One shared view of the machine for a scan: ps answers (asked once for every holder pid) and session records, both memoised.
function makeJudge(opts) {
  const now = nowOf(opts);
  const ttlMs = opts.ttlMs ?? LEASE_TTL_MS;
  const jobLive = opts.jobLive ?? liveJobIn;
  const dir = leasesDir(opts);
  const records = new Map();
  let starts;
  let localMachine;
  const recordOf = (pid) => {
    if (!records.has(pid)) {
      let rec = null;
      try { rec = (opts.sessionRecord ?? ((p) => readSessionRecord(p, opts)))(pid); } catch { rec = null; }
      records.set(pid, rec);
    }
    return records.get(pid);
  };
  const prime = (pids) => {
    if (starts !== undefined || pids.length === 0) return;
    starts = askPs([...new Set(pids)], opts);
  };
  // Same host name, or the same machine id (a renamed machine): the holder's pid can be asked about here (locks.mjs isLocalOwner).
  const sameMachine = (rec) => {
    if (rec.host === hostOf(opts)) return true;
    if (localMachine === undefined) localMachine = machineOf(opts);
    return Boolean(localMachine) && rec.machineId === localMachine;
  };
  // Both machine ids known (non-empty) and different.
  const differentMachine = (rec) => {
    if (localMachine === undefined) localMachine = machineOf(opts);
    return typeof rec.machineId === 'string' && rec.machineId !== '' && Boolean(localMachine) && rec.machineId !== localMachine;
  };
  // A terminal process's lease (R4-2, R4-5). Evidence of death is positive only: ps lists no such pid, or the pid runs with another start (reused), or kill(pid, 0) says
  // ESRCH. A process that ps shows running with the recorded start is live at ANY age (no TTL). Everything else is UNCERTAIN: live and `unchecked`, never dead by age.
  const processVerdict = (rec, lease) => {
    const label = `terminal process ${rec.pid}`;
    const what = `pipeline ${lease.command ?? '(unknown command)'}`;
    const uncertain = (why) => ({ live: true, unchecked: true, why: `cannot confirm that ${label} (${what}) has ended: ${why}`, hint: deleteHint(fileOf(dir, rec.sessionId)) });
    if (!sameMachine(rec)) return uncertain(`it was started on ${rec.host}, which is not this machine, so its pid cannot be checked here`);
    prime([rec.pid]);
    if (starts) {
      const start = starts.get(rec.pid);
      if (!start) return { live: false, why: `${label} is gone` };
      if (rec.pidStart && norm(start) !== norm(rec.pidStart)) return { live: false, why: `pid ${rec.pid} was reused (it started "${norm(start)}", the lease says "${norm(rec.pidStart)}")` };
      if (rec.pidStart) return { live: true, why: `${label} running ${what} since ${lease.openedAt}` };
    }
    if (!isPidAlive(rec.pid, opts.kill ?? process.kill.bind(process))) return { live: false, why: `${label} no longer exists` };
    return uncertain(starts ? 'no start time was recorded for it, so pid reuse cannot be ruled out' : 'ps unavailable');
  };
  return {
    prime,
    // -> { live, why, unchecked?, hint? } for one lease of the holder `rec`.
    lease(rec, worktree, lease) {
      const ageMs = Math.max(0, now - Date.parse(lease.renewedAt)); // a clock set back counts as just renewed
      const minutes = Math.round(ageMs / 60000);
      let holder;
      // jobOnly leases and the shared job file go to the job rule ONLY, first (R4-4): no process rule, no TTL, applies to every holder kind.
      // The job check below runs for EVERY dead verdict, the TTL one included: a job that outlives the limit is still a review in flight.
      if (rec.holder === 'job') holder = { live: false, why: 'job-scoped lease; live only while a detached job runs in the worktree' };
      else if (lease.jobOnly === true) holder = { live: false, why: 'closed by its session; live only while a detached job runs in the worktree' };
      else if (rec.holder === 'process') holder = processVerdict(rec, lease);
      else if (opts.inFlightOnly === true && lease.markersAt === lease.renewedAt) holder = { live: false, why: 'session between commands: each command it runs holds its own process lease while it runs' };
      else if (ageMs > ttlMs) holder = { live: false, why: `idle ${(ageMs / 3600000).toFixed(1)} h (limit ${ttlMs / 3600000} h)` };
      else if (rec.pid === null) holder = { live: true, why: `no session record, TTL-only: renewed ${minutes} min ago` };
      // Recorded on another machine (#1240): its pid cannot be looked up in OUR process table, so absence here proves nothing; the TTL rule above is all there is.
      // Only a record that NAMES a host is judged this way: version-1 files written before the field existed have none and keep the local-ps judgment (they cannot
      // be placed, and treating them as foreign would keep a dead session live for the whole TTL on its own machine).
      // Foreign = another host name, OR two known machine ids that differ (two hosts can report the same name). Never "same machine id" alone: the id can come from the
      // account state folder the hosts share, so it matches on every host that mounts it.
      else if (typeof rec.host === 'string' && (rec.host !== hostOf(opts) || differentMachine(rec))) holder = { live: true, why: `session ${rec.sessionId} was recorded on ${rec.host}, which is not this machine, so its pid cannot be checked here: renewed ${minutes} min ago` };
      else if (starts === null || starts === undefined) holder = { live: true, why: `ps unavailable, treated as live: renewed ${minutes} min ago` };
      else {
        const start = starts.get(rec.pid);
        const cur = recordOf(rec.pid);
        if (!start) holder = { live: false, why: `session process ${rec.pid} is gone` };
        else if (norm(start) !== norm(rec.pidStart)) holder = { live: false, why: `pid ${rec.pid} was reused (it started "${norm(start)}", the lease says "${norm(rec.pidStart)}")` };
        else if (!cur) holder = { live: true, why: `session ${rec.sessionId} running (its record is missing, treated as live): renewed ${minutes} min ago` };
        else if (cur.procStart && norm(cur.procStart) !== norm(start)) holder = { live: true, why: `session record for pid ${rec.pid} does not match the process, treated as live: renewed ${minutes} min ago` };
        else if (cur.sessionId !== rec.sessionId) holder = { live: false, why: `pid ${rec.pid} now runs session ${cur.sessionId} (a /clear or resume changed the id)` };
        else holder = { live: true, why: `session ${rec.sessionId} running: renewed ${minutes} min ago` };
      }
      if (!holder.live) {
        const job = jobStateOf(jobLive, worktree);
        if (job === true) return { live: true, why: `${holder.why}; a detached job is still running in the worktree` };
        if (job !== false) return { live: true, unchecked: true, why: `${holder.why}; the jobs folder ${path.join(worktree, '.review', 'jobs')} cannot be read (${job.unreadable}), treated as a running job` };
      }
      return holder;
    },
  };
}

const entryOf = (rec, worktree, lease, verdict) => ({
  sessionId: rec.sessionId, worktree, repoId: lease.repoId, ...(lease.pr !== undefined ? { pr: lease.pr } : {}),
  ...(lease.branch !== undefined ? { branch: lease.branch } : {}), generation: lease.generation, openedAt: lease.openedAt, renewedAt: lease.renewedAt, why: verdict.why,
  holder: rec.holder ?? (rec.ttlOnly ? 'ttl' : 'session'), ...(rec.holder === 'process' ? { pid: rec.pid } : {}),
  ...(lease.command !== undefined ? { command: lease.command } : {}),
  ...(verdict.unchecked ? { unchecked: true } : {}), ...(verdict.hint !== undefined ? { hint: verdict.hint } : {}),
});

// The stems of the holder files (<stem>.json), each one an independent holder: <id>.json and <id>--v3.json of one session are two.
function listHolders(dir) {
  let names;
  try { names = fs.readdirSync(dir); } catch (err) { if (err?.code === 'ENOENT') return []; throw err; }
  return [...new Set(names.map((n) => FILE_RE.exec(n)?.[1]).filter(Boolean))].sort();
}

// Reads and judges every wanted holder file once, each on its own -> [{ stem, read, judged: [{ worktree, lease, verdict }] }] (judged only for a readable file).
function judgeFiles(dir, opts) {
  const wanted = (id) => !Array.isArray(opts.only) || opts.only.some((p) => id.startsWith(p));
  const holders = listHolders(dir).filter(wanted).map((stem) => ({ stem, read: readStem(dir, stem) }));
  const judge = makeJudge(opts);
  judge.prime(holders.flatMap((h) => (h.read.ok && h.read.rec.pid !== null && Object.keys(h.read.rec.leases).length ? [h.read.rec.pid] : [])));
  for (const h of holders) {
    h.judged = h.read.ok ? Object.entries(h.read.rec.leases).map(([worktree, lease]) => ({ worktree, lease, verdict: judge.lease(h.read.rec, worktree, lease) })) : [];
  }
  return holders;
}

// What is live? -> { live: [entry], dead: [entry], unreadable: [{ sessionId, file, why, unchecked?, hint? }] }; entry = { sessionId, worktree, repoId, pr?, branch?,
// generation, openedAt, renewedAt, why, holder: 'session' | 'ttl' | 'process' | 'job', pid? (process), command?, unchecked?, hint? }. An unreadable file COUNTS AS LIVE:
// use blocking(scan) to get both. An unreadable proc- / job- file is `unchecked` with the delete hint (it cannot be a session's). Reads only; sweepDeadLeases removes.
// Every file is its own holder (a session's <id>.json and <id>--v3.json are listed and judged separately, so one session id can appear twice, once per file, with its own leases); an unreadable file's `sessionId` is its name.
// `only` (['proc-', 'job-']): look at just the holders whose id starts with one of these; any other holder file is not read, primed or judged.
export function scanLeases(opts = {}) {
  const dir = leasesDir(opts);
  const out = { live: [], dead: [], unreadable: [] };
  for (const { stem, read, judged } of judgeFiles(dir, opts)) {
    if (read.absent) continue; // removed since the listing
    if (!read.ok) {
      out.unreadable.push({ sessionId: stem, file: read.file ?? stemFile(dir, stem), why: read.why, ...(isTerminalId(stem) ? { unchecked: true, hint: deleteHint(read.file ?? stemFile(dir, stem)) } : {}) });
      continue;
    }
    for (const { worktree, lease, verdict } of judged) (verdict.live ? out.live : out.dead).push(entryOf(read.rec, worktree, lease, verdict));
  }
  return out;
}

// Everything that must hold off an update: live leases plus unreadable files (as entries with worktree null).
export const blocking = (scan) => [
  ...scan.live,
  ...scan.unreadable.map((u) => ({ sessionId: u.sessionId, worktree: null, why: `unreadable lease file (${u.why})`, ...(u.unchecked ? { unchecked: true, hint: u.hint } : {}) })),
];

// Remove dead leases (a holder file with none left is deleted; a file with live leases keeps them). Also removes stale temp files. Never touches an
// unreadable file. Takes only the per-file lock, NOT admission: the installer calls it while holding admission. Each file is re-judged under its lock.
// Each file is swept on its own. A legacy version-1 <id>.json is never rewritten: it is removed when every lease in it is dead, otherwise left as it is.
// `only` (['proc-', 'job-']): sweep just the holders whose id starts with one of these (a terminal command's own cleanup must not judge session files).
// -> { removed: [entry], skipped: [{ sessionId, why }] }.
export async function sweepDeadLeases(opts = {}) {
  const dir = leasesDir(opts);
  const removed = [];
  const skipped = [];
  if (!fs.existsSync(dir)) return { removed, skipped };
  const now = nowOf(opts);
  const wanted = (id) => !Array.isArray(opts.only) || opts.only.some((p) => id.startsWith(p));
  try {
    for (const n of fs.readdirSync(dir)) {
      if (!n.endsWith('.tmp') || !wanted(n)) continue;
      try { if (now - fs.lstatSync(path.join(dir, n)).mtimeMs > TMP_STALE_MS) fs.rmSync(path.join(dir, n), { force: true }); } catch { /* next scan */ }
    }
  } catch { /* the folder vanished */ }
  const candidates = judgeFiles(dir, opts).filter((h) => h.read.ok && (h.judged.length === 0 || h.judged.some((j) => !j.verdict.live)));
  for (const { stem, read: first } of candidates) {
    const lockId = first.rec.sessionId; // the id its writers lock under (an older CLI's <id>.json: <id>; <X>--v3.json of a version-1 session <X>--v3: that id)
    try {
      await withFileLock(lockId, dir, { ...opts, fileWaitMs: opts.fileWaitMs ?? 1000 }, () => {
        const read = readStem(dir, stem);
        if (!read.ok || read.rec.sessionId !== lockId) return; // gone, or unreadable / another holder's now: leave it
        const judge = makeJudge(opts);
        if (read.rec.pid !== null) judge.prime([read.rec.pid]);
        const keep = {};
        const gone = [];
        for (const [worktree, lease] of Object.entries(read.rec.leases)) {
          const verdict = judge.lease(read.rec, worktree, lease);
          if (verdict.live) keep[worktree] = lease; else gone.push(entryOf(read.rec, worktree, lease, verdict));
        }
        if (Object.keys(keep).length === 0) fs.rmSync(stemFile(dir, stem), { force: true });
        else if (read.rec.version === 1) return; // a legacy file is only ever removed whole
        else if (gone.length > 0) writeHolder(dir, { ...read.rec, leases: keep });
        removed.push(...gone);
      });
    } catch (err) {
      if (err?.code === 'review-lease-busy') skipped.push({ sessionId: lockId, why: 'its file is locked by a running command' });
      else throw err;
    }
  }
  return { removed, skipped };
}

// ---- open / renew / close ----------------------------------------------------------------------------------------------------------------
const canon = (worktree) => canonicalPath(worktree);

// Open this session's lease on `worktree`, or renew it (renew opens when absent, so a review begun on an older install gets one at its next command).
// Pass `pr` and/or `branch` (at least one) plus `repoId`; `command` (the leased command's name, ^[a-z][a-z0-9-]*$, <= 32) is recorded on the lease (the last command that
// renewed it). Rules for an existing lease on the worktree:
//   same repo, and the PR matches or one side has none  -> renewed (generation kept); a first-known `pr` turns a branch lease into a PR lease (action 'migrated');
//   another PR, another branch (no PR on either side), or another repo -> a new generation (action 'reopened': the worktree moved on to other work).
// Takes admission briefly (code 'update-in-progress' when an update holds it past waitMs), then the per-file lock (code 'review-lease-busy').
// A holder handed down to a job (viaJob; its identity is a public fact any same-user process can present) may only STRENGTHEN: renew a lease, or open a
// jobOnly one where the session has none, or reopen one that is already jobOnly. Over a normal lease it only renews: it never reopens it (another PR / repo /
// branch is left alone, action 'unchanged'; the worktree stays covered by the session's lease) and never rewrites its PR or branch.
// A session or TTL-only holder's open / renew stamps `markersAt` = the new `renewedAt` (see IN-FLIGHT ONLY); a process holder's lease never carries it.
// -> { skipped: 'no-session' } | { ok: true, action: 'opened' | 'renewed' | 'migrated' | 'reopened' | 'unchanged', generation, sessionId, ttlOnly }.
export async function openOrRenewLease({ worktree, repoId, pr, branch, command, ...opts } = {}) {
  if (typeof worktree !== 'string' || !worktree) throw codeError('review-lease-args', 'openOrRenewLease needs a worktree path');
  if (typeof repoId !== 'string' || !repoId) throw codeError('review-lease-args', 'openOrRenewLease needs a repoId');
  if (pr !== undefined && pr !== null && !isPosInt(pr)) throw codeError('review-lease-args', `pr must be a positive integer (got ${JSON.stringify(pr)})`);
  if (command !== undefined && command !== null && !validCommand(command)) throw codeError('review-lease-args', `command must match ${COMMAND_RE} and be at most ${COMMAND_MAX} characters (got ${JSON.stringify(command)})`);
  const commandName = command ?? undefined;
  const prNum = pr ?? undefined;
  const branchName = typeof branch === 'string' && branch ? branch : undefined;
  if (prNum === undefined && branchName === undefined) throw codeError('review-lease-args', 'openOrRenewLease needs a pr or a branch');
  const key = canon(worktree);
  const holder = resolveHolder({ worktree: key, ...opts });
  if (holder.kind === 'none') return { skipped: 'no-session' };
  const dir = ensureDir(opts);
  return withAdmission(() => withFileLock(holder.sessionId, dir, opts, () => {
    const now = nowOf(opts); // stamped once admission is held: a command that waited for an update must not carry a time from before the swap
    const read = readHolder(dir, holder.sessionId);
    if (!read.ok && !read.absent && (read.foreign || /not a regular file/.test(read.why))) throw codeError('review-lease-unwritable', `${read.file ?? fileOf(dir, holder.sessionId)} ${read.foreign ? '' : 'is '}${read.why}: refusing to write it`);
    // A handed (job) identity may only strengthen: it never replaces a file the scan counts as live with a job-scoped lease (closeLease's rule).
    if (!read.ok && !read.absent && holder.viaJob) return { ok: true, action: 'unchanged', sessionId: holder.sessionId, ttlOnly: false };
    const leases = read.ok ? { ...read.rec.leases } : {}; // a corrupt file of OUR OWN session id has nothing worth keeping
    const cur = leases[key];
    const stamp = holder.kind === 'process' ? {} : { markersAt: iso(now) }; // renewedAt below is the same instant
    let action;
    let lease;
    if (!cur) {
      action = 'opened';
    } else if (cur.repoId !== repoId) {
      action = 'reopened';
    } else if (cur.pr !== undefined && prNum !== undefined && cur.pr !== prNum) {
      action = 'reopened';
    } else if (cur.pr === undefined && prNum === undefined && cur.branch !== undefined && branchName !== undefined && cur.branch !== branchName) {
      action = 'reopened';
    } else {
      action = cur.pr === undefined && prNum !== undefined ? 'migrated' : 'renewed';
    }
    if (holder.viaJob && cur && cur.jobOnly !== true) {
      // Never reopen, re-aim or clear a normal lease from a job: renewal is all it may do (the session's own next command does the rest).
      leases[key] = { ...cur, renewedAt: iso(now), ...(commandName !== undefined ? { command: commandName } : {}), ...stamp };
      writeHolder(dir, recordFor(holder, leases, opts));
      return { ok: true, action: action === 'renewed' || action === 'migrated' ? 'renewed' : 'unchanged', generation: cur.generation, sessionId: holder.sessionId, ttlOnly: false };
    }
    if (action === 'opened' || action === 'reopened') {
      // A lease a job's command opens (the session had closed its own) lives only while a job runs: the job must not leave a lease behind.
      lease = {
        repoId, ...(prNum !== undefined ? { pr: prNum } : { branch: branchName }), generation: randomUUID(), openedAt: iso(now), renewedAt: iso(now),
        ...(commandName !== undefined ? { command: commandName } : {}), ...stamp, ...(holder.viaJob ? { jobOnly: true } : {}),
      };
    } else {
      lease = { ...cur, renewedAt: iso(now) };
      if (commandName !== undefined) lease.command = commandName;
      Object.assign(lease, stamp);
      if (!holder.viaJob) delete lease.jobOnly; // a command of the session itself: it is working on this worktree again
      if (prNum !== undefined) { lease.pr = prNum; delete lease.branch; }
    }
    leases[key] = lease;
    writeHolder(dir, recordFor(holder, leases, opts));
    return { ok: true, action, generation: lease.generation, sessionId: holder.sessionId, ttlOnly: holder.kind === 'ttl' };
  }), opts);
}

// ---- close -------------------------------------------------------------------------------------------------------------------------------
// Shared by closeLease and closeLeaseSync; runs inside the holder's file lock (or, for the sync close, without one). -> { done: result } | { read, cur }.
function closeRead(dir, holder, key, generation) {
  const read = readHolder(dir, holder.sessionId);
  if (!read.ok) {
    if (read.absent) return { done: { closed: false, why: 'absent' } };
    if (read.foreign || /not a regular file/.test(read.why)) throw codeError('review-lease-unwritable', `${read.file ?? fileOf(dir, holder.sessionId)} ${read.foreign ? '' : 'is '}${read.why}: refusing to touch it`);
    if (holder.viaJob) return { done: { closed: false, why: 'not-job-scoped' } };
    removeHolder(dir, holder.sessionId); // our own corrupt file (never a legacy sibling): nothing in it can be trusted to keep
    return { done: { closed: true, sessionId: holder.sessionId } };
  }
  const cur = read.rec.leases[key];
  if (!cur) return { done: { closed: false, why: 'absent' } };
  if (generation !== undefined && cur.generation !== generation) return { done: { closed: false, why: 'stale-generation' } };
  if (holder.viaJob && cur.jobOnly !== true) return { done: { closed: false, why: 'not-job-scoped' } };
  return { read, cur };
}

function dropOwnLease(dir, holder, read, key, opts) {
  const leases = { ...read.rec.leases };
  delete leases[key];
  if (Object.keys(leases).length === 0) removeHolder(dir, holder.sessionId);
  else writeHolder(dir, { ...read.rec, leases });
}

// A detached job (or a jobs folder that cannot be read) keeps the lease covered after its command ended: it stays in the holder's own file, job-scoped.
function keepOwnLeaseJobOnly(dir, holder, read, key, cur, opts) {
  if (cur.jobOnly === true) return;
  writeHolder(dir, { ...read.rec, leases: { ...read.rec.leases, [key]: { ...cur, jobOnly: true } } });
}

// A process holder's job-scoped lease moves to the worktree's ONE shared job file (version 2, holder 'job', job rule only), so any number of terminal commands
// leave a single file behind. Runs under that file's lock. A lease already there stays (newer renewedAt wins); an unreadable job file is replaced: it can only have
// held job-scoped leases of this very worktree, which this lease now covers. -> the job file's id.
function mergeIntoJobFile(dir, key, cur, opts) {
  const id = jobIdOf(key);
  const read = readHolder(dir, id);
  if (!read.ok && !read.absent && /not a regular file/.test(read.why)) throw codeError('review-lease-unwritable', `${fileOf(dir, id)} is ${read.why}: refusing to write it`);
  const leases = read.ok ? { ...read.rec.leases } : {};
  const have = leases[key];
  leases[key] = have ? { ...have, renewedAt: Date.parse(have.renewedAt) >= Date.parse(cur.renewedAt) ? have.renewedAt : cur.renewedAt } : { ...cur, jobOnly: true };
  writeHolder(dir, { version: 2, holder: 'job', sessionId: id, pid: null, pidStart: null, host: hostOf(opts), machineId: machineOf(opts), leases });
  return id;
}

// Close this session's lease on `worktree`. With `generation`, only that generation closes: a stale one (the lease was reopened since) is ignored.
// Does not take admission. A holder handed down to a job (viaJob) may close only a lease that is already jobOnly: a normal lease (or a corrupt file) is left
// as it is (why 'not-job-scoped'); the session's own summary / ended closes those.
// A job still running in the worktree (or a jobs folder that cannot be read: treated as running, `jobRunning: 'unknown'`) keeps the lease job-scoped. A process
// holder's job-scoped lease MOVES into the worktree's shared job file (under that file's lock; if that lock stays busy it keeps its own file, jobOnly).
// -> { skipped: 'no-session' } | { closed: true, sessionId, jobRunning?: true | 'unknown' } | { closed: false, why: 'absent' | 'stale-generation' | 'not-job-scoped' }.
export async function closeLease({ worktree, generation, ...opts } = {}) {
  if (typeof worktree !== 'string' || !worktree) throw codeError('review-lease-args', 'closeLease needs a worktree path');
  const key = canon(worktree);
  const holder = resolveHolder({ worktree: key, ...opts });
  if (holder.kind === 'none') return { skipped: 'no-session' };
  const probe = leasesDir(opts);
  if (!fs.existsSync(probe)) return { closed: false, why: 'absent' };
  const dir = ensureDir(opts);
  return withFileLock(holder.sessionId, dir, opts, async () => {
    const step = closeRead(dir, holder, key, generation);
    if (step.done) return step.done;
    const { read, cur } = step;
    const state = jobStateOf(opts.jobLive ?? liveJobIn, key);
    if (state === false) {
      dropOwnLease(dir, holder, read, key, opts);
      return { closed: true, sessionId: holder.sessionId };
    }
    const jobRunning = state === true ? true : 'unknown';
    if (holder.kind === 'process') {
      try {
        await withFileLock(jobIdOf(key), dir, opts, () => mergeIntoJobFile(dir, key, cur, opts));
        dropOwnLease(dir, holder, read, key, opts);
        return { closed: true, sessionId: holder.sessionId, jobRunning };
      } catch (err) {
        if (err?.code !== 'review-lease-busy') throw err; // the job file stays busy: fall through and keep our own file, job-scoped
      }
    }
    keepOwnLeaseJobOnly(dir, holder, read, key, cur, opts);
    return { closed: true, sessionId: holder.sessionId, jobRunning };
  });
}

// closeLease for the exit / signal handler of a terminal command: synchronous (an `exit` listener cannot await), so it takes NO lock on its own file: that file belongs to
// this process alone (the id is random per process); the only other writer is the installer's sweep, which re-judges under its lock and cannot drop a lease whose pid
// still runs. A job-scoped lease still moves to the shared job file, but only if that file's lock can be taken within a short synchronous spin (`jobLockWaitMs`, default
// 500 ms); otherwise the handler does NOT write the job file unlocked: it keeps its own proc file with the lease marked jobOnly, which the judge reads by the job rule
// only (it dies with the job, and the next sweep removes it). Process holders only: { skipped: 'not-process' } for anyone else, { skipped: 'no-session' } for none.
export function closeLeaseSync({ worktree, generation, ...opts } = {}) {
  if (typeof worktree !== 'string' || !worktree) throw codeError('review-lease-args', 'closeLeaseSync needs a worktree path');
  const key = canon(worktree);
  const holder = resolveHolder({ worktree: key, ...opts });
  if (holder.kind === 'none') return { skipped: 'no-session' };
  if (holder.kind !== 'process') return { skipped: 'not-process' };
  if (!fs.existsSync(leasesDir(opts))) return { closed: false, why: 'absent' };
  const dir = ensureDir(opts);
  const step = closeRead(dir, holder, key, generation);
  if (step.done) return step.done;
  const { read, cur } = step;
  const state = jobStateOf(opts.jobLive ?? liveJobIn, key);
  if (state === false) {
    dropOwnLease(dir, holder, read, key, opts);
    return { closed: true, sessionId: holder.sessionId };
  }
  const jobRunning = state === true ? true : 'unknown';
  const lock = takeLockSync(`lease-${jobIdOf(key)}`, dir, opts);
  if (lock) {
    try {
      mergeIntoJobFile(dir, key, cur, opts);
      dropOwnLease(dir, holder, read, key, opts);
    } finally {
      try { release(lock); } catch { /* the lock folder is stale-reclaimed by the next taker */ }
    }
    return { closed: true, sessionId: holder.sessionId, jobRunning };
  }
  keepOwnLeaseJobOnly(dir, holder, read, key, cur, opts);
  return { closed: true, sessionId: holder.sessionId, jobRunning };
}

// tryAcquire in a short synchronous spin -> the lock, or null when it stayed busy (or could not be tried) for opts.jobLockWaitMs.
function takeLockSync(name, dir, opts) {
  const waitMs = opts.jobLockWaitMs ?? JOB_LOCK_WAIT_MS;
  const machineId = machineOf(opts) ?? undefined;
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      const r = tryAcquire(name, { dir, ...(machineId ? { machineId } : {}) });
      if (r.acquired) return r.lock;
    } catch { return null; }
    if (Date.now() >= deadline) return null;
    sleepSync(10);
  }
}
