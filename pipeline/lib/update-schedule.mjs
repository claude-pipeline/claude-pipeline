// `pipeline update schedule (--install [--every N] | --remove | --status)`: the recurring job that runs `pipeline update --scheduled --json`
// (lib/auto-update.mjs decides what each run does). macOS: the LaunchAgent `com.claude-pipeline.auto-update`, built with lib/schedule.mjs
// schedulePlist({interval}) + applyLaunchd, like the queue sweep's (it runs at load too, so a Mac waking from sleep catches up; launchd never
// overlaps two runs of one job, and the installer takes its own lock). Linux/WSL: one crontab line through the same cron helpers (scheduleLine /
// applySchedule), found again by its marker comment. Native Windows: unsupported-platform.
// The job runs the INSTALLED pipeline (<home>/.claude/pipeline/bin/pipeline.mjs), never the checkout this command ran from, so the update that
// replaces that folder is what the job runs next time.
// --install arranges for the guard hooks to be replaced unattended: owner only, once per machine, so it refuses inside Claude Code exactly like
// `pipeline update`. --status and --remove (which only take the job away) run anywhere.
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXIT, UsageError, parseCommandArgs } from './cli.mjs';
import { guarded } from './cmd-common.mjs';
import { insideClaudeCode } from './owner-only.mjs';
import { canonicalPath, samePath } from './paths.mjs';
import {
  DARWIN_TZ_SOURCES, applyLaunchd, applySchedule, detectTimezone, findOnPath, scheduleLabel, scheduleLine, scheduleMarker, schedulePlist,
  systemCrontab, systemLaunchctl,
} from './schedule.mjs';
import { pruneLogDir } from './worktree-prune/run.mjs';

export const AUTO_UPDATE_NAME = 'auto-update';
export const AUTO_UPDATE_LABEL = scheduleLabel(AUTO_UPDATE_NAME); // com.claude-pipeline.auto-update
export const AUTO_UPDATE_ARGS = Object.freeze(['update', '--scheduled', '--json']);
export const EVERY_CHOICES = Object.freeze([5, 10, 15, 20, 30, 60]);
export const DEFAULT_EVERY = 15;
const ONCE_AN_HOUR_MINUTE = 17; // `--every 60` fires at a fixed minute past the hour (not the top of it, when everything else runs)

// Divisors of 60 that cron writes as */N; anything else would not fire at even intervals.
export function parseEvery(raw) {
  if (raw === undefined) return DEFAULT_EVERY;
  const n = /^\d+$/.test(String(raw).trim()) ? Number(raw) : NaN;
  if (!EVERY_CHOICES.includes(n)) throw new UsageError(`--every must be one of ${EVERY_CHOICES.join(', ')} (minutes; each divides 60 evenly), got ${JSON.stringify(raw)}`);
  return n;
}

export const cronExpression = (every) => (every === 60 ? `${ONCE_AN_HOUR_MINUTE} * * * *` : `*/${every} * * * *`);

const NOTE = (every) => `runs every ${every} minutes: installs main when this machine is behind it and no pipeline command or job is running at that moment (a session between steps does not hold it back), does nothing when current, and tells you only when it needs you. Check with \`pipeline update schedule --status\`; remove with \`--remove\`.`;

// Every path built here is for cron or launchd (Linux/macOS), so it is POSIX-joined whatever host runs it.
export const installedBin = (userHome = os.homedir()) => path.posix.join(userHome, '.claude', 'pipeline', 'bin', 'pipeline.mjs');

export const autoUpdatePlistPath = (userHome = os.homedir()) => path.join(userHome, 'Library', 'LaunchAgents', `${AUTO_UPDATE_LABEL}.plist`);

// The one place the job is installed, removed or asked about: launchd on macOS, one marker-found crontab line otherwise. Throws what applyLaunchd /
// applySchedule throw; `wrote` says whether the crontab was rewritten.
function applyJob({ action, darwin, userHome, plist, line, ctx }) {
  if (darwin) {
    const result = applyLaunchd({
      action, plist, plistPath: autoUpdatePlistPath(userHome), label: AUTO_UPDATE_LABEL, launchctlFn: ctx.launchctlFn ?? systemLaunchctl,
      tzFn: ctx.tzFn ?? (() => detectTimezone(DARWIN_TZ_SOURCES)), uid: ctx.uid ?? process.getuid(),
    });
    return { result, wrote: false };
  }
  const crontab = ctx.crontabFn ?? systemCrontab;
  let wrote = false;
  const crontabFn = (op, text) => { if (op === 'write') wrote = true; return crontab(op, text); };
  const marker = scheduleMarker(AUTO_UPDATE_NAME, 'update');
  const result = applySchedule({ action, line, marker, crontabFn, tzFn: ctx.tzFn ?? detectTimezone });
  delete result.warning; // applySchedule's warning is about a fixed HH:MM; an every-N-minutes job has none
  return { result, wrote };
}

const safeSame = (a, b) => { try { return samePath(canonicalPath(a), canonicalPath(b)); } catch { return false; } };

// What the installer's --uninstall does about the job, the same way it removes the queue sweep's: the job belongs to the machine, not to a claude-home,
// so it goes only when this home IS the user's own ~/.claude and no isolated stacks root is set (a scratch home never removes the real job). Native
// Windows has no job. Nothing installed means nothing done (no launchctl call, no crontab write). Never throws: a failure is `error`.
// -> { applicable: false, why } | { applicable: true, removed } | { applicable: true, error }
export function autoUpdateRemove({ home, env = process.env, platform = process.platform, userHome = os.homedir(), uid = process.getuid?.(), launchctlFn = systemLaunchctl, crontabFn = systemCrontab }) {
  if (platform !== 'darwin' && platform !== 'linux') return { applicable: false, why: 'the automatic-update job is only managed on macOS and Linux/WSL' };
  if (env.PIPELINE_STACKS_HOME) return { applicable: false, why: 'an isolated run (PIPELINE_STACKS_HOME is set) never touches the machine schedule' };
  if (!safeSame(home, path.join(userHome, '.claude'))) return { applicable: false, why: `${home} is not the user's own ~/.claude: the machine schedule is left alone` };
  const darwin = platform === 'darwin';
  try {
    if (darwin && !existsSync(autoUpdatePlistPath(userHome))) return { applicable: true, removed: false };
    const { result } = applyJob({ action: 'remove', darwin, userHome, ctx: { launchctlFn, crontabFn, uid } });
    return { applicable: true, removed: result.removed === true };
  } catch (err) {
    return { applicable: true, error: err?.output?.message ?? err?.message ?? String(err) };
  }
}

const fail = (error, message) => ({ exitCode: EXIT.USAGE, output: { ok: false, error, message } });

export const runSchedule = guarded(async (rest, ctx = {}) => {
  const env = ctx.env ?? process.env;
  const { values, positionals } = parseCommandArgs(rest, {
    install: { type: 'boolean' }, remove: { type: 'boolean' }, status: { type: 'boolean' }, every: { type: 'string' },
  });
  if (positionals.length) throw new UsageError('update schedule takes no arguments besides --install / --remove / --status [--every N]');
  const actions = ['install', 'remove', 'status'].filter((a) => values[a]);
  if (actions.length !== 1) throw new UsageError('update schedule needs exactly one of --install, --remove, --status');
  const [action] = actions;
  if (values.every !== undefined && action !== 'install') throw new UsageError('update schedule: --every only goes with --install');
  const every = parseEvery(values.every);

  if (action === 'install') {
    const inside = insideClaudeCode(env, ctx);
    if (inside) {
      return fail('refused', `pipeline update schedule --install refuses to run inside a Claude Code session (${inside}): it arranges for the guard hooks to be replaced unattended. Run it in your own terminal; --status and --remove are allowed anywhere.`);
    }
  }
  const platform = ctx.platform ?? process.platform;
  if (platform !== 'linux' && platform !== 'darwin') return fail('unsupported-platform', 'update schedule is only supported on Linux/WSL (cron) and macOS (launchd)');

  const darwin = platform === 'darwin';
  const userHome = ctx.home ?? os.homedir();
  const label = AUTO_UPDATE_LABEL;
  let line;
  let plist;
  if (action === 'install') {
    const binPath = ctx.binPath ?? installedBin(userHome);
    if (!(ctx.existsFn ?? existsSync)(binPath)) return fail('not-installed', `cannot install the schedule: the pipeline is not installed at ${binPath} (the job runs the installed copy)`);
    const which = ctx.whichFn ?? ((cmd) => findOnPath(cmd, env.PATH));
    const nodePath = ctx.nodePath ?? process.execPath;
    // git and gh must be found at install time: the job's own PATH is minimal.
    for (const cmd of ['git', 'gh']) {
      if (!which(cmd)) return fail('tool-missing', `cannot install the schedule: ${cmd} was not found on PATH (${darwin ? "launchd's own PATH is minimal" : "cron's own PATH is only /usr/bin:/bin"}, so the job needs to know where it is)`);
    }
    const logDir = pruneLogDir(env);
    (ctx.mkdirFn ?? ((d) => mkdirSync(d, { recursive: true })))(logDir);
    const args = {
      nodePath, binPath, root: userHome, args: [...AUTO_UPDATE_ARGS],
      pathDirs: [...new Set([nodePath, which('git'), which('gh')].map((p) => path.dirname(p)))],
      logFile: path.join(logDir, `cron-${AUTO_UPDATE_NAME}.log`),
    };
    if (darwin) plist = schedulePlist({ ...args, label, interval: every * 60 });
    else line = scheduleLine({ ...args, cron: cronExpression(every), lockName: AUTO_UPDATE_NAME, kind: 'update' });
  }

  const applied = applyJob({ action, darwin, userHome, plist, line, ctx });
  const result = action === 'install' ? { ...applied.result, ...(darwin ? {} : { changed: applied.wrote }), every, note: NOTE(every) } : applied.result;
  return { exitCode: EXIT.OK, output: { ok: true, ...result } };
});

// ---- the kick: a merged pipeline-repo PR starts the installed job right away (called by commands/merge.mjs and lib/queue-sweep.mjs) ----
// The scheduled auto-update (the LaunchAgent above) runs every 15 minutes, so a PR of the pipeline's
// own repo that has just merged would wait up to 15 minutes to reach this Mac. This starts that same job right after the merge instead.
//  - only for a merged PR of UPSTREAM_REPO (the CALLER decides, `upstream`: lib/upstream.mjs isUpstreamRepo; this module must not import upstream.mjs, because
//    the installer's import graph reaches it and an older installer is run against a newer checkout by `update`), on macOS, when the owner already installed the LaunchAgent (its plist exists); anything else does nothing.
//    Linux/WSL (cron) has no job to start on demand: out of scope, it waits for its next scheduled run as before. Native Windows has no scheduled job at all
//    (`update schedule --install` is unsupported-platform there): its update stays a manual `pipeline update`.
//  - it only STARTS the owner-installed job (`launchctl kickstart`, without -k, so a run in progress is never killed). It never runs `pipeline update`
//    itself, and `update schedule --install` stays owner-only.
//  - the race: the merge command (and the `pipeline job` wrapper that usually runs it) holds a process lease, and the auto-update defers while any
//    pipeline command runs, so kicking at once would just defer. One detached waiter waits until this process has exited (poll `kill -0` every 2 s,
//    give up after 10 minutes), then 15 s more for a job wrapper to record "done", then kicks. pid / uid / label / log file are positional arguments
//    of the script, never part of its text.
//  - the waiter outlives this process with no terminal, so it appends one line to the job's own log (<log dir>/cron-auto-update.log, the plist's
//    StandardOutPath, read back from the installed plist): when it kicked, the pid it waited for, launchctl's exit status and stderr. A refused kick is visible there, not silent.
//  - it never blocks or fails the caller: nothing is awaited and every failure is the answer 'failed'.

export const KICK_POLL_SECONDS = 2;
export const KICK_GIVE_UP_POLLS = 300; // 300 x 2 s = 10 minutes
export const KICK_GRACE_SECONDS = 15;

// $1 pid, $2 uid, $3 label, $4 log file (see the header: never interpolated).
export const WAITER_SCRIPT = [
  'i=0',
  'while kill -0 "$1" 2>/dev/null; do',
  '  i=$((i + 1))',
  `  [ "$i" -gt ${KICK_GIVE_UP_POLLS} ] && exit 0`,
  `  /bin/sleep ${KICK_POLL_SECONDS}`,
  'done',
  `/bin/sleep ${KICK_GRACE_SECONDS}`,
  'err=$(/bin/launchctl kickstart "gui/$2/$3" 2>&1)',
  'st=$?',
  `err=$(printf '%s' "$err" | /usr/bin/tr '\\n' ' ')`,
  `printf '%s update-kick: waited for pid %s; launchctl kickstart exit %s%s\\n' "$(/bin/date '+%Y-%m-%dT%H:%M:%S%z')" "$1" "$st" "\${err:+: $err}" >> "$4" 2>/dev/null`,
  'exit "$st"',
].join('\n');

const detachedSpawn = (file, args) => {
  const child = spawn(file, args, { detached: true, stdio: 'ignore' });
  child.on('error', () => {}); // a missing /bin/sh must not become an unhandled 'error' event
  child.unref();
  return child;
};

// The log file the installed LaunchAgent really writes to: the <string> after <key>StandardOutPath</key> in its plist (schedulePlist writes it, XML-escaped, from the
// installer's PIPELINE_PRUNE_LOG_DIR; the merging process's env may differ). null when the plist cannot be read or holds no usable absolute path.
export function plistLogFile(plistPath, readFn = (f) => readFileSync(f, 'utf8')) {
  try {
    const m = /<key>StandardOutPath<\/key>\s*<string>([^<]*)<\/string>/.exec(readFn(plistPath));
    if (!m) return null;
    const file = m[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
    return path.posix.isAbsolute(file) && !/[\x00-\x1f]/.test(file) ? file : null;
  } catch {
    return null;
  }
}

// The job's log only grows (launchd and cron append; nothing else trims it), so each `--scheduled` run moves a big one to
// <file>.1, replacing the previous .1. The next run reopens the file by name; this run's own output still lands in .1. On macOS
// the file is found as the kick finds it: the installed plist's StandardOutPath, else where `--install` points it. On Linux the
// crontab line fixes the path in its `>>` and passes no log folder on, so it is the file this run's own stdout goes to, and only
// when that has the job log's name: a terminal, a pipe or no answer rotates nothing. Only a regular file is moved.
// -> whether it was rotated. Never throws.
export const LOG_MAX_BYTES = 1024 * 1024;
export function rotateScheduledLog({
  env = process.env, platform = process.platform, userHome = os.homedir(), maxBytes = LOG_MAX_BYTES, stdoutTarget = () => readlinkSync('/proc/self/fd/1'),
} = {}) {
  try {
    const name = `cron-${AUTO_UPDATE_NAME}.log`;
    const file = platform === 'linux' ? stdoutTarget()
      : (platform === 'darwin' ? plistLogFile(autoUpdatePlistPath(userHome)) : null) ?? path.join(pruneLogDir(env), name);
    if (platform === 'linux' && path.basename(file) !== name) return false;
    const st = lstatSync(file);
    if (!st.isFile() || st.size <= maxBytes) return false;
    renameSync(file, `${file}.1`);
    return true;
  } catch {
    return false;
  }
}

// -> 'scheduled' | 'skipped:not-upstream' | 'skipped:not-darwin' | 'skipped:not-installed' | 'failed'. Never throws.
export function kickAutoUpdate({
  upstream, pid = process.pid, platform = process.platform, uid = process.getuid?.(), userHome = os.homedir(), env = process.env, existsFn = existsSync,
  spawnFn = detachedSpawn, readFn = undefined,
}) {
  try {
    if (upstream !== true) return 'skipped:not-upstream';
    if (platform !== 'darwin') return 'skipped:not-darwin';
    if (!existsFn(autoUpdatePlistPath(userHome))) return 'skipped:not-installed';
    if (!Number.isInteger(pid) || pid < 1 || !Number.isInteger(uid) || uid < 0) return 'failed';
    // The installed plist's own StandardOutPath wins (the installer's env may differ from this process's); else where `update schedule --install` would point it (POSIX: the waiter only runs on darwin).
    const logFile = plistLogFile(autoUpdatePlistPath(userHome), readFn) ?? path.posix.join(pruneLogDir(env), `cron-${AUTO_UPDATE_NAME}.log`);
    spawnFn('/bin/sh', ['-c', WAITER_SCRIPT, 'sh', String(pid), String(uid), AUTO_UPDATE_LABEL, logFile]);
    return 'scheduled';
  } catch {
    return 'failed';
  }
}

// A command result ({ exitCode, output }) that says the PR merged gets ONE added field, `updateKick`; any other result is returned as it is. `upstream` says whether the PR's
// repository is the pipeline's own (isUpstreamRepo of lib/upstream.mjs, true only for a boolean true), or is a function returning that (read inside the try so a failing gh lookup cannot touch the result). Never throws; the exit code and every other field stay.
export function withUpdateKick(result, { upstream, ...seams } = {}) {
  try {
    if (result?.output?.merged !== true || result.output.dryRun === true) return result; // (a dry run never merges, so never kicks)
    const isUpstream = typeof upstream === 'function' ? upstream() : upstream;
    return { ...result, output: { ...result.output, updateKick: kickAutoUpdate({ upstream: isUpstream, ...seams }) } };
  } catch {
    return result?.output?.merged === true ? { ...result, output: { ...result.output, updateKick: 'failed' } } : result;
  }
}
