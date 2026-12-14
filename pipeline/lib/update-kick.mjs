// Why: the scheduled auto-update (LaunchAgent com.claude-pipeline.auto-update, lib/update-schedule.mjs) runs every 15 minutes, so a PR of the pipeline's
// own repo that has just merged would wait up to 15 minutes to reach this Mac. This starts that same job right after the merge instead.
//  - only for a merged PR of UPSTREAM_REPO, on macOS, when the owner already installed the LaunchAgent (its plist exists); anything else does nothing.
//    Linux/WSL (cron) and native Windows have no job to start on demand: out of scope, they wait for their next scheduled run as before.
//  - it only STARTS the owner-installed job (`launchctl kickstart`, without -k, so a run in progress is never killed). It never runs `pipeline update`
//    itself, and `update schedule --install` stays owner-only.
//  - the race: the merge command (and the `pipeline job` wrapper that usually runs it) holds a process lease, and the auto-update defers while any
//    pipeline command runs, so kicking at once would just defer. One detached waiter waits until this process has exited (poll `kill -0` every 2 s,
//    give up after 10 minutes), then 15 s more for a job wrapper to record "done", then kicks. pid / uid / label are positional arguments of the
//    script, never part of its text.
//  - it never blocks or fails the caller: nothing is awaited and every failure is the answer 'failed'.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import { UPSTREAM_REPO } from './upstream.mjs';
import { AUTO_UPDATE_LABEL, autoUpdatePlistPath } from './update-schedule.mjs';

export const KICK_POLL_SECONDS = 2;
export const KICK_GIVE_UP_POLLS = 300; // 300 x 2 s = 10 minutes
export const KICK_GRACE_SECONDS = 15;

// $1 pid, $2 uid, $3 label (see the header: never interpolated).
export const WAITER_SCRIPT = [
  'i=0',
  'while kill -0 "$1" 2>/dev/null; do',
  '  i=$((i + 1))',
  `  [ "$i" -gt ${KICK_GIVE_UP_POLLS} ] && exit 0`,
  `  /bin/sleep ${KICK_POLL_SECONDS}`,
  'done',
  `/bin/sleep ${KICK_GRACE_SECONDS}`,
  'exec /bin/launchctl kickstart "gui/$2/$3"',
].join('\n');

export const isUpstreamRepo = (slug) => typeof slug === 'string' && slug.toLowerCase() === UPSTREAM_REPO.toLowerCase();

const detachedSpawn = (file, args) => {
  const child = spawn(file, args, { detached: true, stdio: 'ignore' });
  child.on('error', () => {}); // a missing /bin/sh must not become an unhandled 'error' event
  child.unref();
  return child;
};

// -> 'scheduled' | 'skipped:not-upstream' | 'skipped:not-darwin' | 'skipped:not-installed' | 'failed'. Never throws.
export function kickAutoUpdate({
  repo, pid = process.pid, platform = process.platform, uid = process.getuid?.(), userHome = os.homedir(), existsFn = existsSync, spawnFn = detachedSpawn,
}) {
  try {
    if (!isUpstreamRepo(repo)) return 'skipped:not-upstream';
    if (platform !== 'darwin') return 'skipped:not-darwin';
    if (!existsFn(autoUpdatePlistPath(userHome))) return 'skipped:not-installed';
    if (!Number.isInteger(pid) || pid < 1 || !Number.isInteger(uid) || uid < 0) return 'failed';
    spawnFn('/bin/sh', ['-c', WAITER_SCRIPT, 'sh', String(pid), String(uid), AUTO_UPDATE_LABEL]);
    return 'scheduled';
  } catch {
    return 'failed';
  }
}

// A command result ({ exitCode, output }) that says the PR merged gets ONE added field, `updateKick`; any other result is returned as it is. `repo` is the PR's
// repository slug (a function is read inside the try, so a failing gh lookup cannot touch the result). Never throws; the exit code and every other field stay.
export function withUpdateKick(result, { repo, ...seams } = {}) {
  try {
    if (result?.output?.merged !== true || result.output.dryRun === true) return result; // (a dry run never merges, so never kicks)
    const slug = typeof repo === 'function' ? repo() : repo;
    return { ...result, output: { ...result.output, updateKick: kickAutoUpdate({ repo: slug, ...seams }) } };
  } catch {
    return result?.output?.merged === true ? { ...result, output: { ...result.output, updateKick: 'failed' } } : result;
  }
}
