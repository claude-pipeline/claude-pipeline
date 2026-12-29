// Cross-version test runner: Node 20 has no --test globbing and cmd.exe does not expand globs,
// so list the test files ourselves and hand them to node --test.
//   node scripts/test.mjs [--shard I/N] [--related] [--list] [name-substring | exact-file.test.mjs ...]
// A name ending in .test.mjs selects exactly that file (no substring match); any other name is a substring filter
// (scripts/lib/select-tests.mjs). A name of either kind that matches no file exits 2, so a rename cannot quietly shrink a check.
// --related ADDS the test files related to what the branch changed (scripts/lib/related-tests.mjs: changed test files, tests that
// import or mention a changed file, directly or through the modules they use) to the named ones, best first (changed, then
// strong relations by distance, then name-only mentions of a root file such as README.md, which have a 15000 ms cap of their
// own), while their estimated time fits CP_QUICK_RELATED_BUDGET_MS (default 90000; 0 = none; `all` = no cap). Changed test
// files go first, lightest first, within their own cap CP_QUICK_CHANGED_CAP_MS (default 600000; `all` = no cap): one over the cap
// is NOT run here, the summary says "deferred to CI" and names it (#686), and CI's full suite runs it.
// Names stay strict (exact .test.mjs, exit 2 when missing); related files are never "missing". It prints one summary line
// first (kept in .verify/logs/tests.log) and falls back to just the named files, saying why, when git cannot tell.
// CP_RELATED_CHANGED (test-only): a newline-separated list of repo-relative paths used INSTEAD OF git's changed files.
// --list prints the files that would run (and the summary) and exits 0 without running them.
// --shard I/N runs bin I of N (balanced by measured time, scripts/lib/test-weights.json, bytes for unmeasured files;
// scripts/lib/shard.mjs); the Windows CI job uses 7 shards, each Ubuntu Node job 2.
// With CP_TEST_TIMES it also writes <path>.manifest (buildManifest in scripts/lib/file-times.mjs): the files THIS run was given, the shard label
// and the size and hash of the full unsharded list; CI prints it next to the times so scripts/shard-weights.mjs can check a run's shards add up.
// CP_TEST_TIMES=<path> also records each file's wall-clock time into <path> as { file: { spanMs } }
// (scripts/lib/file-times-preload.mjs); CI prints it so scripts/shard-weights.mjs can refresh the weights.
// Per-file hard time limit (#717, scripts/lib/file-watchdog.mjs): a test file still running after 30 min (CP_TEST_FILE_LIMIT_MS overrides, in ms) is
// killed with everything it started, the run prints `FAIL: <file> passed the per-file limit of N min and was stopped` and exits non-zero. Every file
// registers itself through scripts/lib/file-deadline-preload.mjs; the runner checks every 5 s. When the runner cannot confirm that the overdue file's pid
// still belongs to that file (ps or PowerShell unavailable), it does not signal that pid (it may be an unrelated program); it prints a FAIL line saying so
// and stops the run through its own `node --test` child instead (without `ps` that is the root only: what it started stays in the runner's process group, so an
// outer group stop still reaches it).
// macOS only (#1978, scripts/lib/home-lookup-preload.mjs): in the test files, a lookup below the empty automount point /home (where many tests spell a
// made-up home, /home/u) answers ENOENT at once instead of asking the automounter.
// Run environment (scripts/lib/test-env.mjs): each run makes its own temp root (cp-test-XXXXXX under the real temp dir) and points TMPDIR, TMP
// and TEMP at it, so everything the test files leave in os.tmpdir() is removed when the run ends (also on SIGINT/SIGTERM); a root a killed run left
// behind is swept by the next run once it is a day old. PIPELINE_LEASE_HOLDER is dropped from the files' environment (a run started by `job start`
// inside a session must not hand that session's identity to the tests; CLAUDECODE is left alone, tests use test/helpers/no-claude-session.mjs).
// On macOS Homebrew's git (/opt/homebrew/bin) goes first on PATH when installed, and ONE warning is printed when the git the tests use is older than
// 2.48. The fixture trap behind it: since git 2.48 `git fetch` creates origin/HEAD, so a fixture that relies on "no origin/HEAD after a fetch" passes
// on an old git and fails on CI. Such a fixture must delete it with `git remote set-head origin -d` or `git update-ref --no-deref -d refs/remotes/origin/HEAD`:
// a plain `git update-ref -d refs/remotes/origin/HEAD` follows the symref and deletes origin/main.
// The test files never see CP_TEST_TIMES: they get a private per-run scratch path in CP_TEST_TIMES_LINES instead, so a test that runs its own
// scripts/test.mjs (test/test-runner.test.mjs does) cannot delete or overwrite the outer run's timing files.
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MAX_SHARDS, parseShard, shardFiles, weigh } from './lib/shard.mjs';
import { changedFiles, describeSelection, describeSelectionDetail, parseBudget, parseChangedCap, relatedTests } from './lib/related-tests.mjs';
import { selectTestFiles } from './lib/select-tests.mjs';
import { buildManifest, collectFileTimes } from './lib/file-times.mjs';
import { fileLimitMs, handleStopped, killTree, startWatchdog } from './lib/file-watchdog.mjs';
import { gitVersionWarning, makeRunRoot, removeRunRoot, sweepStaleRunRoots, testRunEnv } from './lib/test-env.mjs';
import { realRegistryFile, registryChange, snapshotRegistry } from './lib/registry-snapshot.mjs';

const libDir = join(dirname(fileURLToPath(import.meta.url)), 'lib');
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const testDir = join(root, 'test');
const args = process.argv.slice(2);
let shard = null;
let related = false;
let listOnly = false;
const only = [];
for (let k = 0; k < args.length; k++) {
  if (args[k] === '--related') { related = true; continue; }
  if (args[k] === '--list') { listOnly = true; continue; }
  if (args[k] !== '--shard') { only.push(args[k]); continue; }
  shard = parseShard(args[++k]);
  if (!shard) {
    console.error(`--shard needs I/N with whole numbers, 1 <= I <= N <= ${MAX_SHARDS} (got ${JSON.stringify(args[k] ?? null)})`);
    process.exit(2);
  }
}
function loadWeights() {
  try { return JSON.parse(readFileSync(join(libDir, 'test-weights.json'), 'utf8')); } catch { return {}; } // no weights: bytes
}

// The named files plus the related ones (see the header). Never throws and never exits non-zero: when the related set cannot
// be computed the named files run alone and the summary line says why.
function addRelated(named, allTests) {
  const { budgetMs, error: budgetError } = parseBudget(process.env.CP_QUICK_RELATED_BUDGET_MS);
  if (budgetError) console.log(budgetError);
  const { changedCapMs, error: capError } = parseChangedCap(process.env.CP_QUICK_CHANGED_CAP_MS);
  if (capError) console.log(capError);
  if (budgetMs === 0) {
    console.log('related tests: off (CP_QUICK_RELATED_BUDGET_MS=0); running only the named files');
    return named;
  }
  try {
    const git = (a) => {
      const r = spawnSync('git', a, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      return { ok: r.status === 0, stdout: r.stdout ?? '' };
    };
    const injected = process.env.CP_RELATED_CHANGED;
    const changed = injected === undefined
      ? changedFiles(git)
      : { files: injected.split('\n').map((l) => l.trim()).filter(Boolean), basis: 'CP_RELATED_CHANGED' };
    const listed = git(['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
    if (changed.error || !listed.ok) {
      console.log(`related tests: not computed (${changed.error ?? 'git ls-files failed'}); running only the named files`);
      return named;
    }
    const sizes = allTests.map((name) => ({ name, size: statSync(join(testDir, name)).size }));
    const read = (p) => { try { return readFileSync(join(root, p), 'utf8'); } catch { return null; } };
    const result = relatedTests({
      tests: allTests, testDir: 'test', changed: changed.files, files: listed.stdout.split('\0').filter(Boolean), read,
      weights: weigh(sizes, loadWeights()), budgetMs, changedCapMs, exclude: named,
    });
    console.log(describeSelection({ ...result, changedCount: changed.files.length, basis: changed.basis, budgetMs, changedCapMs }));
    for (const l of describeSelectionDetail({ ...result, changedCapMs })) console.log(l);
    const extra = new Set(result.selected.map((s) => s.name));
    return allTests.filter((f) => named.includes(f) || extra.has(f));
  } catch (e) {
    console.log(`related tests: not computed (${e?.message ?? e}); running only the named files`);
    return named;
  }
}

const selected = selectTestFiles(readdirSync(testDir), only);
if (selected.missing.length > 0) {
  const describe = (o) => (o.endsWith('.test.mjs') ? `${o} (exact file name)` : `${o} (substring filter)`);
  console.error(`no test file in test/ matches: ${selected.missing.map(describe).join(', ')}`);
  process.exit(2);
}
let names = selected.names;
if (related) names = addRelated(names, readdirSync(testDir).filter((f) => f.endsWith('.test.mjs')));
const fullNames = names; // the unsharded list, for the CP_TEST_TIMES manifest
if (shard) {
  names = shardFiles(names.map((name) => ({ name, size: statSync(join(testDir, name)).size })), shard.i, shard.n, loadWeights());
}
const files = names.map((f) => join(testDir, f));
if (listOnly) {
  console.log(names.join('\n'));
  process.exit(0);
}
if (files.length === 0) {
  console.error(shard ? `no test files in shard ${shard.i}/${shard.n}` : 'no test files matched');
  process.exit(2);
}
// A fixed machine id keeps lock tests from creating a machine-id file in the developer's own pipeline state folder; a scratch Codex usage
// ledger keeps every codex-review / second-review the suite runs out of the account's real weekly figure (and the real figure out of the tests' summary lines).
sweepStaleRunRoots();
const runRoot = makeRunRoot();
const usageDir = join(runRoot, 'usage');
mkdirSync(usageDir);
const env = testRunEnv({
  ...process.env,
  PIPELINE_MACHINE_ID: process.env.PIPELINE_MACHINE_ID || 'test-machine-id',
  PIPELINE_CODEX_USAGE_FILE: join(usageDir, 'codex-usage.jsonl'),
  // #1459: a redacted review copy fingerprints its hidden text with a secret key kept in the account's state folder. The run's own scratch key, the same for every test file and the commands it spawns: the real one is never read or created.
  PIPELINE_TEXT_KEY_FILE: join(usageDir, 'text-key'),
  // #472: the owner-go readers settle pending clicks (writes under the account's owner-go folder). A test must never settle the owner's real ones, so every test file runs with the switch off;
  // a test of settling asks for it with `settle: true`. Already recorded clicks still count: the switch only stops pending clicks becoming records through the readers.
  PIPELINE_CLICK_SETTLE: 'off',
  // The outbound text guard reads its machine-local scan config from the account home unless this seam names another: an empty scratch home keeps the owner's real config out of every test.
  PIPELINE_OUTBOUND_SCAN_HOME: join(usageDir, 'scan-home'),
  // #1615: the guard hooks log every deny to the account's real guard log (pipeline-state/guard-log.jsonl) unless this is '0'; tests that run a hook entry point would fill it with test noise. Off unless the caller chose (the few tests of the log itself set their own).
  PIPELINE_GUARD_LOG: process.env.PIPELINE_GUARD_LOG ?? '0',
}, { tempRoot: runRoot });
// Created before the tests start: the files run side by side, so none of them depends on winning the first use.
writeFileSync(env.PIPELINE_TEXT_KEY_FILE, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
const gitWarning = gitVersionWarning(spawnSync('git', ['--version'], { encoding: 'utf8', env }).stdout);
if (gitWarning) console.error(gitWarning);
const timesOut = process.env.CP_TEST_TIMES;
const nodeArgs = ['--import', pathToFileURL(join(libDir, 'file-deadline-preload.mjs')).href];
nodeArgs.push('--import', pathToFileURL(join(libDir, 'home-lookup-preload.mjs')).href);
if (timesOut) nodeArgs.push('--import', pathToFileURL(join(libDir, 'file-times-preload.mjs')).href);
// Children get the private lines path (or none): never CP_TEST_TIMES itself, and never a path inherited from an outer runner.
delete env.CP_TEST_TIMES;
delete env.CP_TEST_TIMES_LINES;
// The same for the deadline registry: this run's own file, never one an outer runner handed down.
const deadlineFile = join(runRoot, 'deadlines.jsonl');
env.CP_TEST_DEADLINE_LINES = deadlineFile;
const limitMs = fileLimitMs(process.env.CP_TEST_FILE_LIMIT_MS);
const timesDir = timesOut ? join(runRoot, 'times') : null;
if (timesDir) mkdirSync(timesDir);
const linesFile = timesDir ? join(timesDir, 'lines.jsonl') : null;
if (linesFile) env.CP_TEST_TIMES_LINES = linesFile;
if (timesOut) writeFileSync(`${timesOut}.manifest`, JSON.stringify(buildManifest({ shard: shard ? `${shard.i}/${shard.n}` : null, files: names, full: fullNames })));
// The suite must not touch the account's real Fable floor registry (tests use a scratch PIPELINE_MODEL_FLOOR_DIR): compare before and after.
const registryBefore = snapshotRegistry();
const child = spawn(process.execPath, [...nodeArgs, '--test', ...files], { stdio: 'inherit', env });
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    killTree(child.pid); // the node --test process and every test file it started
    removeRunRoot(runRoot);
    process.exit(sig === 'SIGINT' ? 130 : 143);
  });
}
const overdue = [];
const stopOwnChild = () => child.kill('SIGKILL'); // when taskkill cannot end a root (Windows), the runner ends its own `node --test` child (#1189)
const watchdog = startWatchdog({
  registryFile: deadlineFile,
  limitMs,
  rootPid: child.pid,
  fallback: stopOwnChild,
  onStopped: (stopped) => handleStopped(stopped, { limitMs, rootPid: child.pid, overdue, stopRun: (pid) => killTree(pid, { fallback: stopOwnChild }) }),
});
const r = await new Promise((resolve) => {
  child.on('error', () => resolve({ status: 1 }));
  child.on('exit', (status, signal) => resolve({ status: signal ? 1 : status }));
});
watchdog.stop();
const registryProblem = registryChange(registryBefore, snapshotRegistry(), realRegistryFile());
if (registryProblem) console.error(`FAIL: ${registryProblem}`);
if (timesOut) {
  let lines = [];
  try { lines = readFileSync(linesFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { /* none recorded */ }
  writeFileSync(timesOut, JSON.stringify(collectFileTimes(lines)));
}
removeRunRoot(runRoot);
process.exit(registryProblem || overdue.length > 0 ? 1 : (r.status ?? 1));
