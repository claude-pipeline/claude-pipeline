// The run environment of scripts/test.mjs, kept here as small functions so the tests can call them directly.
//  - one private temp root per run (#197): TMPDIR, TMP and TEMP of every test file point into it, so what the tests leave in os.tmpdir() is
//    removed with it when the run ends; roots that a killed run left behind are swept by the next run once they are a day old, and only if
//    they carry the marker makeRunRoot writes (the runner's pid) and that runner is gone.
//  - PIPELINE_LEASE_HOLDER is dropped (#421): a run started by `job start` inside a session carries that session's identity, and a test of the
//    plain-terminal case would read it as handed to it. CLAUDECODE is NOT touched (guard-protected installer marker); tests that need a plain
//    terminal use test/helpers/no-claude-session.mjs.
//  - git (#502): Apple's git on macOS is older than CI's. Since git 2.48 `git fetch` creates origin/HEAD, so a fixture that relies on
//    "no origin/HEAD after a fetch" passes on an old git and fails on CI. When Homebrew's git is installed, a `bin` folder in the run root holding only a link to it goes first on PATH (not
//    Homebrew's whole bin folder: that would also swap node, npm and python3), and an old git is warned about.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pidAlive } from './file-watchdog.mjs';

export const RUN_ROOT_PREFIX = 'cp-test-';
export const STALE_ROOT_MS = 24 * 60 * 60 * 1000;
export const RUN_MARKER = '.cp-test-run.json';
export const HOMEBREW_BIN = '/opt/homebrew/bin';
export const MIN_GIT = [2, 48];

export function homebrewGitPresent(platform = process.platform, exists = existsSync) {
  return platform === 'darwin' && exists(`${HOMEBREW_BIN}/git`);
}

// The child environment: private temp root, no inherited lease holder, Homebrew's git (alone) first when it exists.
export function testRunEnv(baseEnv, { tempRoot, platform = process.platform, homebrewGit = homebrewGitPresent(platform) } = {}) {
  const env = { ...baseEnv };
  delete env.PIPELINE_LEASE_HOLDER;
  if (tempRoot) { env.TMPDIR = tempRoot; env.TMP = tempRoot; env.TEMP = tempRoot; }
  if (homebrewGit && tempRoot) {
    const bin = join(tempRoot, 'bin');
    mkdirSync(bin, { recursive: true });
    symlinkSync(`${HOMEBREW_BIN}/git`, join(bin, 'git'));
    const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
    env[key] = [bin, ...String(env[key] ?? '').split(delimiter).filter(Boolean)].join(delimiter);
  }
  return env;
}

// The one warning to print for the output of `git --version`; null when it is current, or when the text cannot be read (never fail a run for this).
export function gitVersionWarning(versionText) {
  const m = /(\d+)\.(\d+)/.exec(String(versionText ?? ''));
  if (!m) return null;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  if (major > MIN_GIT[0] || (major === MIN_GIT[0] && minor >= MIN_GIT[1])) return null;
  return `warning: git ${major}.${minor} is older than ${MIN_GIT.join('.')}: tests may pass here and fail on CI (since git 2.48 \`git fetch\` creates origin/HEAD); install a current git`;
}

// A new run root, marked with the runner's pid: the proof, for a later run's sweep, that this folder is a runner's and that the runner is gone.
export function makeRunRoot(parent = tmpdir()) {
  const root = mkdtempSync(join(parent, RUN_ROOT_PREFIX));
  writeFileSync(join(root, RUN_MARKER), JSON.stringify({ pid: process.pid }));
  return root;
}

// Remove run roots older than maxAgeMs (killed runs never cleaned up). Only `cp-test-` + 6 characters, only directories, only those carrying
// makeRunRoot's marker whose runner pid is no longer alive (a folder that merely looks like a run root, or a suspended run's, stays). Never throws; returns the removed names.
export function sweepStaleRunRoots(parent = tmpdir(), { now = Date.now(), maxAgeMs = STALE_ROOT_MS } = {}) {
  const removed = [];
  let names = [];
  try { names = readdirSync(parent); } catch { return removed; }
  for (const name of names) {
    if (!name.startsWith(RUN_ROOT_PREFIX) || name.length !== RUN_ROOT_PREFIX.length + 6) continue;
    const p = join(parent, name);
    try {
      const st = statSync(p);
      if (!st.isDirectory() || now - st.mtimeMs <= maxAgeMs) continue;
      const owner = JSON.parse(readFileSync(join(p, RUN_MARKER), 'utf8')).pid;
      if (!Number.isInteger(owner) || pidAlive(owner)) continue;
      rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      removed.push(name);
    } catch { /* best effort: no readable marker means not ours; another run may be removing it */ }
  }
  return removed;
}

export function removeRunRoot(root) {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* best effort */ }
}
