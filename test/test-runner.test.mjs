// scripts/test.mjs --shard I/N: the Windows CI job runs the suite in N shards. The assignment is a pure function
// (scripts/lib/shard.mjs) so these tests need no child suite: bins must be disjoint, cover every file, and be the
// same on every call (each CI shard computes its own bin independently).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { accessSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { shardFiles } from '../scripts/lib/shard.mjs';
import { shimHomeLookups } from '../scripts/lib/home-lookup-preload.mjs';
import { descendantsOf, fileLimitMs, handleStopped, killTree, limitMessage, pidAlive, procTable, psTable, startWatchdog, stopOverdueFiles } from '../scripts/lib/file-watchdog.mjs';
import { RUN_MARKER, gitVersionWarning, makeRunRoot, sweepStaleRunRoots, testRunEnv } from '../scripts/lib/test-env.mjs';
import { buildManifest, collectFileTimes, extractManifest, extractTimes, fileListHash, medianWeights, validateRun, MANIFEST_BEGIN, MANIFEST_END, MARK_BEGIN, MARK_END } from '../scripts/lib/file-times.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const runner = join(root, 'scripts', 'test.mjs');
// A nested `node --test` inside a test must not think it is a child of the outer run (it would speak the child protocol).
// It also must not inherit the timing variables of a CI shard (a nested scripts/test.mjs would overwrite the shard's times file): a test that wants them passes its own in `extra`.
const nestedEnv = (extra = {}) => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.CP_TEST_TIMES;
  delete env.CP_TEST_TIMES_LINES;
  delete env.CP_TEST_DEADLINE_LINES; // an outer runner's watchdog registry: a nested spawn must not write into it
  return { ...env, ...extra };
};
const preload = join(root, 'scripts', 'lib', 'file-times-preload.mjs');

const sample = () => [
  { name: 'a.test.mjs', size: 900 }, { name: 'b.test.mjs', size: 100 }, { name: 'c.test.mjs', size: 500 },
  { name: 'd.test.mjs', size: 500 }, { name: 'e.test.mjs', size: 40 }, { name: 'f.test.mjs', size: 4000 },
  { name: 'g.test.mjs', size: 4000 }, { name: 'h.test.mjs', size: 7 }, { name: 'i.test.mjs', size: 300 },
  { name: 'j.test.mjs', size: 300 },
];

test('shardFiles: for N in 1..4 the bins are disjoint, cover every file, and are identical across calls', () => {
  const files = sample();
  for (let n = 1; n <= 4; n++) {
    const bins = [];
    for (let i = 1; i <= n; i++) bins.push(shardFiles(files, i, n));
    const all = bins.flat();
    assert.equal(new Set(all).size, all.length, `n=${n}: no file in two bins`);
    assert.deepEqual([...all].sort(), files.map((f) => f.name).sort(), `n=${n}: every file in some bin`);
    for (let i = 1; i <= n; i++) assert.deepEqual(shardFiles(files, i, n), bins[i - 1], `n=${n} i=${i}: stable`);
    for (const bin of bins) assert.ok(bin.length > 0, `n=${n}: no empty bin when files >= n`);
  }
});

test('shardFiles: the input order does not change the assignment (the runner lists files in directory order)', () => {
  const files = sample();
  const shuffled = [...files].reverse();
  for (let i = 1; i <= 3; i++) assert.deepEqual(shardFiles(shuffled, i, 3), shardFiles(files, i, 3));
});

test('shardFiles: longest-first greedy balances the bins by bytes, ties broken by name', () => {
  const files = [
    { name: 'big1', size: 100 }, { name: 'big2', size: 100 }, { name: 'mid', size: 60 },
    { name: 'small1', size: 50 }, { name: 'small2', size: 50 },
  ];
  // 100 -> bin1, 100 -> bin2, 60 -> bin1 (100/100 tie goes to the lowest bin), 50 -> bin2 (100 < 160), 50 -> bin2 (150 < 160)
  assert.deepEqual(shardFiles(files, 1, 2), ['big1', 'mid']);
  assert.deepEqual(shardFiles(files, 2, 2), ['big2', 'small1', 'small2']);
});

test('shardFiles: a bin is returned in sorted name order', () => {
  const bin = shardFiles(sample(), 1, 2);
  assert.deepEqual(bin, [...bin].sort());
});

test('shardFiles: fewer files than shards leaves the extra bins empty, never throws', () => {
  const files = [{ name: 'only.test.mjs', size: 1 }];
  assert.deepEqual(shardFiles(files, 1, 3), ['only.test.mjs']);
  assert.deepEqual(shardFiles(files, 2, 3), []);
  assert.deepEqual(shardFiles(files, 3, 3), []);
});

test('scripts/test.mjs --shard: an invalid spec is exit 2 with a message on stderr, before any test runs', () => {
  for (const spec of ['0/3', '4/3', '1/9', 'x/3', '1/x', '1.5/3', '2', '', '1/0', '-1/3', '1/3/4']) {
    const r = spawnSync(process.execPath, [runner, '--shard', spec, 'test-runner'], { encoding: 'utf8' });
    assert.equal(r.status, 2, `--shard ${JSON.stringify(spec)}: exit ${r.status}, stderr ${r.stderr}`);
    assert.match(r.stderr, /shard/i, spec);
  }
  const missing = spawnSync(process.execPath, [runner, '--shard'], { encoding: 'utf8' });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /shard/i);
});

// ---- time-weighted shards -------------------------------------------------------------------------------------------

test('shardFiles: a measured weight overrides the size in bytes', () => {
  const files = [{ name: 'a', size: 1000 }, { name: 'b', size: 10 }, { name: 'c', size: 10 }];
  // By bytes a is alone; with b measured as the slow one the bins swap.
  assert.deepEqual(shardFiles(files, 1, 2), ['a']);
  const weights = { a: 5, b: 900, c: 800 };
  assert.deepEqual(shardFiles(files, 1, 2, weights), ['b']);
  assert.deepEqual(shardFiles(files, 2, 2, weights), ['a', 'c']);
});

test('shardFiles: a file with no measured weight is estimated as bytes x the median ms/byte of the measured files', () => {
  // measured: x 10 ms/B, y 30 ms/B, z 20 ms/B -> median 20 ms/B -> u (5 B) weighs 100, v (1 B) weighs 20
  const files = [
    { name: 'x', size: 100 }, { name: 'y', size: 100 }, { name: 'z', size: 100 }, { name: 'u', size: 5 }, { name: 'v', size: 1 },
  ];
  const weights = { x: 1000, y: 3000, z: 2000 };
  // y 3000 -> bin1, z 2000 -> bin2, x 1000 -> bin2, u 100 -> bin2 (3000 vs 3000 ties to the lowest bin: bin1)
  assert.deepEqual(shardFiles(files, 1, 2, weights), ['u', 'y']);
  assert.deepEqual(shardFiles(files, 2, 2, weights), ['v', 'x', 'z']);
  // with NO measured file the estimate is the plain size (the bytes fallback)
  assert.deepEqual(shardFiles(files, 1, 2, {}), shardFiles(files, 1, 2));
  // weights for files that no longer exist, and junk values, are ignored
  assert.deepEqual(shardFiles(files, 1, 2, { gone: 99999, x: -4, y: 'slow', z: NaN }), shardFiles(files, 1, 2));
});

test('shardFiles with weights: bins partition the files, are deterministic and ignore input order', () => {
  const files = sample();
  const weights = { 'a.test.mjs': 700, 'f.test.mjs': 90, 'c.test.mjs': 400, 'j.test.mjs': 1200 };
  for (let n = 1; n <= 4; n++) {
    const seen = [];
    for (let i = 1; i <= n; i++) {
      const bin = shardFiles(files, i, n, weights);
      assert.deepEqual(shardFiles([...files].reverse(), i, n, weights), bin, `n=${n} i=${i}: input order`);
      assert.deepEqual(shardFiles(files, i, n, weights), bin, `n=${n} i=${i}: stable`);
      seen.push(...bin);
    }
    assert.deepEqual([...seen].sort(), files.map((f) => f.name).sort(), `n=${n}: disjoint and complete`);
  }
});

test('the committed scripts/lib/test-weights.json is a plain { file: ms } object', () => {
  const w = JSON.parse(readFileSync(join(root, 'scripts', 'lib', 'test-weights.json'), 'utf8'));
  assert.ok(w && typeof w === 'object' && !Array.isArray(w));
  for (const [k, v] of Object.entries(w)) {
    assert.match(k, /\.test\.mjs$/, k);
    assert.ok(Number.isFinite(v) && v > 0, `${k}: ${v}`);
  }
});

// The span method of the plan (parent clock at the first/last event of data.file) was checked against this fixture and does NOT
// hold: Node replays the events of a later file only after the earlier file finished, so a quick file behind a slow one gets the
// slow one's end time, and a file waiting for a free slot looks started. The preload times the child process itself instead.
test('file-times preload: each file of a two-file run gets its own wall-clock span, covering setup, tests and the after-hook', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-times-'));
  try {
    const out = join(dir, 'times.json');
    const fx = (n) => join(root, 'test', 'fixtures', 'file-times', n);
    const r = spawnSync(process.execPath, ['--test', '--import', pathToFileURL(preload).href, fx('slow.mjs'), fx('quick.mjs')], {
      encoding: 'utf8', env: nestedEnv({ CP_TEST_TIMES_LINES: out }),
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const lines = readFileSync(out, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const times = collectFileTimes(lines);
    assert.deepEqual(Object.keys(times).sort(), ['quick.mjs', 'slow.mjs']);
    // 300 setup + 200 + 100 + 50 after-hook = 650 ms of work in slow.mjs; the quick file is not given the slow file's time
    assert.ok(times['slow.mjs'].spanMs >= 600, `slow.mjs span ${times['slow.mjs'].spanMs}`);
    assert.ok(times['quick.mjs'].spanMs >= 140, `quick.mjs span ${times['quick.mjs'].spanMs}`);
    assert.ok(times['quick.mjs'].spanMs < times['slow.mjs'].spanMs, 'two files are two entries, not one overwritten');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('file-times preload does nothing unless CP_TEST_TIMES_LINES is set', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-times-'));
  try {
    const env = nestedEnv({ CP_TEST_TIMES: join(dir, 'times.json') }); // the caller's CP_TEST_TIMES alone is not enough
    const r = spawnSync(process.execPath, ['--test', '--import', pathToFileURL(preload).href, join(root, 'test', 'fixtures', 'file-times', 'quick.mjs')], { encoding: 'utf8', env, cwd: dir });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(readdirSync(dir), [], 'no file written');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('collectFileTimes: one entry per file by base name (Windows and POSIX paths), the longest span wins, junk lines are skipped', () => {
  const t = collectFileTimes([
    { file: 'D:\\a\\p\\test\\one.test.mjs', ms: 1234.4 }, { file: '/x/test/two.test.mjs', ms: 90 },
    { file: '/x/test/two.test.mjs', ms: 70 }, { file: '', ms: 5 }, { file: 'bad.mjs', ms: 'x' }, null, { file: 'neg.mjs', ms: -1 },
  ]);
  assert.deepEqual(t, { 'one.test.mjs': { spanMs: 1234 }, 'two.test.mjs': { spanMs: 90 } });
});

test('scripts/test.mjs with CP_TEST_TIMES writes { file: { spanMs } } and a manifest for the files it ran, then removes its scratch file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-times-'));
  try {
    const out = join(dir, 'times.json');
    const r = spawnSync(process.execPath, [runner, 'glob.test'], { encoding: 'utf8', env: nestedEnv({ CP_TEST_TIMES: out }) });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const t = JSON.parse(readFileSync(out, 'utf8'));
    assert.deepEqual(Object.keys(t), ['glob.test.mjs']);
    assert.ok(t['glob.test.mjs'].spanMs > 0);
    assert.deepEqual(readdirSync(dir).sort(), ['times.json', 'times.json.manifest'], 'the lines scratch file is gone');
    // the manifest names this run's files, no shard, and the full list (here the same single file)
    assert.deepEqual(JSON.parse(readFileSync(`${out}.manifest`, 'utf8')), { shard: null, files: ['glob.test.mjs'], fullCount: 1, fullHash: fileListHash(['glob.test.mjs']) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A test file that runs its own scripts/test.mjs (this very file does) inherits what the outer runner gave it. If that included the shard's
// CP_TEST_TIMES, the nested runner deleted and overwrote the shard's timing files and the weights refresh saw a handful of entries.
test('a nested runner probe wipes the shard\'s timing file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-times-'));
  try {
    const out = join(dir, 'times.json');
    const r = spawnSync(process.execPath, [runner, 'glob.test.mjs', 'runner-env-probe.test.mjs'], {
      encoding: 'utf8', env: nestedEnv({ CP_TEST_TIMES: out, CP_PROBE_NEST: '1' }),
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    // glob.test.mjs finished long before the probe started its nested runner; its entry must survive that
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(out, 'utf8'))), ['glob.test.mjs', 'runner-env-probe.test.mjs']);
    // ...and so must the manifest: the nested runner would otherwise rewrite it with its own one-file list
    const both = ['glob.test.mjs', 'runner-env-probe.test.mjs'];
    assert.deepEqual(JSON.parse(readFileSync(`${out}.manifest`, 'utf8')), { shard: null, files: both, fullCount: 2, fullHash: fileListHash(both) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- scripts/shard-weights.mjs -------------------------------------------------------------------------------------------

const logOf = (json, job = 'test (windows 1/3)') => [
  `${job}\tUNKNOWN STEP\t2026-11-04T10:16:42.4516937Z ✔ something (12.5ms)`,
  `${job}\tUNKNOWN STEP\t2026-11-04T10:36:07.0000000Z ${MARK_BEGIN}`,
  `${job}\tUNKNOWN STEP\t2026-11-04T10:36:07.0000001Z ${json}`,
  `${job}\tUNKNOWN STEP\t2026-11-04T10:36:07.0000002Z ${MARK_END}`,
  `${job}\tUNKNOWN STEP\t2026-11-04T10:36:08.1946673Z ℹ pass 2005`,
].join('\r\n');

test('extractTimes: reads the JSON between the marker lines of a Windows job log (CRLF, step prefix and timestamp stripped)', () => {
  const t = extractTimes(logOf(JSON.stringify({ 'a.test.mjs': { spanMs: 1500 }, 'b.test.mjs': { spanMs: 20 } })));
  assert.deepEqual(t, { 'a.test.mjs': { spanMs: 1500 }, 'b.test.mjs': { spanMs: 20 } });
});

test('extractTimes: no markers, an unterminated block or invalid JSON is null, never a throw', () => {
  assert.equal(extractTimes('just a log\nwith lines'), null);
  assert.equal(extractTimes(`2026-11-04T10:36:07Z ${MARK_BEGIN}\n2026-11-04T10:36:08Z {"a":`), null);
  assert.equal(extractTimes(logOf('{not json')), null);
});

test('medianWeights: median ms per file over the runs that measured it, rounded, sorted by name', () => {
  const w = medianWeights([
    { 'b.test.mjs': { spanMs: 100 }, 'a.test.mjs': { spanMs: 10 } },
    { 'b.test.mjs': { spanMs: 300 } },
    { 'b.test.mjs': { spanMs: 200 }, 'a.test.mjs': { spanMs: 31 } },
    { 'junk.test.mjs': { spanMs: 0 }, 'worse.test.mjs': null },
  ]);
  assert.deepEqual(w, { 'a.test.mjs': 21, 'b.test.mjs': 200 });
  assert.deepEqual(Object.keys(w), ['a.test.mjs', 'b.test.mjs']);
});

test('scripts/shard-weights.mjs: no run id, or a non-numeric one, is a usage error (exit 2) and leaves the weights file alone', () => {
  const file = join(root, 'scripts', 'lib', 'test-weights.json');
  const before = readFileSync(file, 'utf8');
  for (const argv of [[], ['abc'], ['123', '--x']]) {
    const r = spawnSync(process.execPath, [join(root, 'scripts', 'shard-weights.mjs'), ...argv], { encoding: 'utf8' });
    assert.equal(r.status, 2, `${JSON.stringify(argv)}: ${r.stderr}`);
    assert.match(r.stderr, /usage/);
  }
  assert.equal(readFileSync(file, 'utf8'), before);
});

// One CI run of three Windows shards over six files, as shard-weights.mjs hands it to validateRun (times and manifest as parsed from each job log).
const fullList = ['a.test.mjs', 'b.test.mjs', 'c.test.mjs', 'd.test.mjs', 'e.test.mjs', 'f.test.mjs'];
const wjob = (i, files, over = {}) => ({
  name: `test (windows ${i}/3)`, conclusion: 'success',
  times: Object.fromEntries(files.map((f) => [f, { spanMs: 1000 }])),
  manifest: buildManifest({ shard: `${i}/3`, files, full: fullList }),
  ...over,
});
const wholeRun = () => [wjob(1, ['a.test.mjs', 'd.test.mjs']), wjob(2, ['b.test.mjs', 'e.test.mjs']), wjob(3, ['c.test.mjs', 'f.test.mjs'])];

test('extractManifest: reads the manifest block of a job log, and the times block is not mistaken for it', () => {
  const m = buildManifest({ shard: '2/3', files: ['b.test.mjs', 'a.test.mjs'], full: fullList });
  const log = [`2026-11-04T10:00:00.0Z ${MARK_BEGIN}`, '2026-11-04T10:00:00.1Z {"a.test.mjs":{"spanMs":5}}', `2026-11-04T10:00:00.2Z ${MARK_END}`,
    `2026-11-04T10:00:00.3Z ${MANIFEST_BEGIN}`, `2026-11-04T10:00:00.4Z ${JSON.stringify(m)}`, `2026-11-04T10:00:00.5Z ${MANIFEST_END}`].join('\r\n');
  assert.deepEqual(extractManifest(log), { shard: '2/3', files: ['a.test.mjs', 'b.test.mjs'], fullCount: 6, fullHash: fileListHash(fullList) });
  assert.deepEqual(extractTimes(log), { 'a.test.mjs': { spanMs: 5 } });
  assert.equal(extractManifest('no markers here'), null);
});

// The failure: scripts/shard-weights.mjs merged whatever blocks it found, so a run with a missing, failed or half-measured shard
// overwrote test-weights.json with a handful of entries and every later shard was balanced by (almost) bytes again.
test('a partial timing sample overwrites weights: validateRun takes a whole run and rejects every partial one', () => {
  const ok = validateRun(wholeRun());
  assert.equal(ok.ok, true);
  assert.deepEqual(Object.keys(ok.times), ['a.test.mjs', 'd.test.mjs', 'b.test.mjs', 'e.test.mjs', 'c.test.mjs', 'f.test.mjs']);

  const reject = (jobs, why) => {
    const v = validateRun(jobs);
    assert.equal(v.ok, false, why);
    assert.match(v.reason, new RegExp(why), JSON.stringify(v));
  };
  reject(wholeRun().slice(0, 2), 'shard 3/3 is missing'); // a whole job absent
  reject([...wholeRun(), wjob(2, ['b.test.mjs', 'e.test.mjs'])], 'shard 2/3 appears more than once'); // duplicate shard index
  reject(wholeRun().map((j, k) => (k === 1 ? { ...j, conclusion: 'failure' } : j)), 'concluded "failure"'); // failed job
  reject(wholeRun().map((j, k) => (k === 2 ? { ...j, conclusion: null } : j)), 'concluded null');
  for (const bad of [0, NaN, -5, undefined]) { // invalid span for a listed file
    const jobs = wholeRun();
    jobs[0].times['d.test.mjs'] = bad === undefined ? {} : { spanMs: bad };
    reject(jobs, 'd.test.mjs has no valid spanMs');
  }
  const noTimes = wholeRun();
  noTimes[1].times = null;
  reject(noTimes, 'b.test.mjs has no valid spanMs');
  const noManifest = wholeRun();
  noManifest[2].manifest = null;
  reject(noManifest, 'has no manifest');
  reject([wjob(1, []), wjob(2, []), { ...wjob(3, []), name: 'test (windows 3/4)' }], 'disagree on the shard count');
  reject([], 'no Windows shard jobs');
  // manifests of different lists, overlapping shards, a shard that lost files
  const other = wholeRun();
  other[1].manifest = buildManifest({ shard: '2/3', files: ['b.test.mjs', 'e.test.mjs'], full: [...fullList, 'g.test.mjs'] });
  reject(other, 'disagree on the full file list');
  const overlap = wholeRun();
  overlap[1] = wjob(2, ['b.test.mjs', 'a.test.mjs']);
  reject(overlap, 'a.test.mjs is listed by more than one shard');
  const short = wholeRun();
  short[2] = wjob(3, ['c.test.mjs']);
  reject(short, 'the shards list 5 files, the full list has 6');
  // the right count of the wrong files: shard 3 ran g.test.mjs instead of f.test.mjs, so f.test.mjs would drop out of the weights
  const swapped = wholeRun();
  swapped[2] = wjob(3, ['c.test.mjs', 'g.test.mjs']);
  reject(swapped, 'not the full file list');
  // manifests that all declare an empty list pass every count check but measured nothing
  reject([1, 2, 3].map((i) => wjob(i, [], { manifest: buildManifest({ shard: `${i}/3`, files: [], full: [] }) })), 'list no files');
  const wrongLabel = wholeRun();
  wrongLabel[0].manifest = buildManifest({ shard: '3/3', files: ['a.test.mjs', 'd.test.mjs'], full: fullList });
  reject(wrongLabel, 'manifest says shard "3/3"');
});

// ---- name selection ------------------------------------------------------------------------------------------------
// The quick check lists `cli.test.mjs`: an argument ending in .test.mjs names exactly one file (a substring `cli` would
// also pick every *-cli test), other arguments stay substring filters.

const pool = ['cli.test.mjs', 'ci-wait-cli.test.mjs', 'cli-review.test.mjs', 'config.test.mjs', 'docs-facts.test.mjs'];

test('selectTestFiles: an argument ending in .test.mjs selects exactly that file, not the files that contain it', async () => {
  const { selectTestFiles } = await import('../scripts/lib/select-tests.mjs');
  assert.deepEqual(selectTestFiles(pool, ['cli.test.mjs']), { names: ['cli.test.mjs'], missing: [] });
  assert.deepEqual(selectTestFiles(pool, ['ci-wait-cli.test.mjs']).names, ['ci-wait-cli.test.mjs']);
});

test('selectTestFiles: other arguments keep the substring match, and exact and substring arguments combine', async () => {
  const { selectTestFiles } = await import('../scripts/lib/select-tests.mjs');
  assert.deepEqual(selectTestFiles(pool, ['cli']).names, ['cli.test.mjs', 'ci-wait-cli.test.mjs', 'cli-review.test.mjs']);
  assert.deepEqual(selectTestFiles(pool, ['config', 'cli.test.mjs']).names, ['cli.test.mjs', 'config.test.mjs']);
  assert.deepEqual(selectTestFiles(pool, []).names, pool);
});

test('selectTestFiles: an exact .test.mjs argument that names no file is reported as missing', async () => {
  const { selectTestFiles } = await import('../scripts/lib/select-tests.mjs');
  assert.deepEqual(selectTestFiles(pool, ['config', 'clii.test.mjs']), { names: ['config.test.mjs'], missing: ['clii.test.mjs'] });
  // a .test.mjs argument is never a substring: `ci.test.mjs` does not match ci-wait-cli.test.mjs
  assert.deepEqual(selectTestFiles(pool, ['ci.test.mjs']), { names: [], missing: ['ci.test.mjs'] });
});

test('selectTestFiles: a substring argument that matches no file is reported as missing; a matching one is not', async () => {
  const { selectTestFiles } = await import('../scripts/lib/select-tests.mjs');
  assert.deepEqual(selectTestFiles(pool, ['config', 'no-such-substring']), { names: ['config.test.mjs'], missing: ['no-such-substring'] });
  assert.deepEqual(selectTestFiles(pool, ['config', 'docs']), { names: ['config.test.mjs', 'docs-facts.test.mjs'], missing: [] });
  // both kinds at once, in argument order
  assert.deepEqual(selectTestFiles(pool, ['nope', 'clii.test.mjs']).missing, ['nope', 'clii.test.mjs']);
});

test('scripts/test.mjs: an unknown exact .test.mjs name is exit 2 naming it, even when other arguments match', () => {
  for (const argv of [['no-such-file.test.mjs'], ['test-runner', 'no-such-file.test.mjs']]) {
    const r = spawnSync(process.execPath, [runner, ...argv], { encoding: 'utf8', env: nestedEnv() });
    assert.equal(r.status, 2, `${argv}: exit ${r.status}, stderr ${r.stderr}`);
    assert.match(r.stderr, /no-such-file\.test\.mjs \(exact file name\)/);
    assert.doesNotMatch(r.stdout, /^# tests/m, 'no test ran');
  }
});

test('scripts/test.mjs: a substring that matches nothing is exit 2 naming it, even when other arguments match', () => {
  for (const [argv, label] of [
    [['zzz-no-such-substring'], /zzz-no-such-substring \(substring filter\)/],
    [['config.test.mjs', 'no-such-substring-xyz'], /no-such-substring-xyz \(substring filter\)/],
  ]) {
    const r = spawnSync(process.execPath, [runner, ...argv], { encoding: 'utf8', env: nestedEnv() });
    assert.equal(r.status, 2, `${argv}: exit ${r.status}, stderr ${r.stderr}`);
    assert.match(r.stderr, label);
    assert.doesNotMatch(r.stdout, /^# tests/m, 'no test ran');
  }
});

test('verify --quick lists exact .test.mjs files only, each present in test/ (a renamed file must not quietly drop out)', () => {
  const src = readFileSync(join(root, 'scripts', 'verify.mjs'), 'utf8');
  const quick = /quickCmd: '([^']*)'/.exec(src)?.[1] ?? '';
  const all = quick.split(/\s+/).slice(quick.split(/\s+/).indexOf('scripts/test.mjs') + 1).filter(Boolean);
  assert.ok(all.includes('--related'), 'quick also runs the tests related to the branch changes');
  const args = all.filter((a) => a !== '--related'); // the flag; every other argument is a named file
  assert.ok(args.length > 0, `no arguments after scripts/test.mjs in "${quick}"`);
  for (const a of args) {
    assert.ok(a.endsWith('.test.mjs'), `${a} must be an exact .test.mjs name, not a substring`);
    assert.ok(existsSync(join(root, 'test', a)), `test/${a} does not exist`);
  }
  assert.ok(args.includes('cli.test.mjs'), 'a bare `cli` would also run every *-cli test');
  assert.ok(args.includes('test-runner.test.mjs'), 'the quick check must test its own file selection');
  assert.ok(!args.includes('worktree-prune-config-fallback.test.mjs'), 'the slow prune fallback test is not a quick check');
});

// ---- #472 Task 1: pending clicks are settled by the readers, so a test must never settle the owner's real ones ------------------------------
// Already recorded clicks still count; PIPELINE_CLICK_SETTLE=off only stops pending clicks from becoming records through the readers. Strict lookups still see unresolved round clicks,
// so setting it never widens what is approved.

test('the test runner gives every test file PIPELINE_CLICK_SETTLE=off, whatever the caller had set', () => {
  for (const before of [undefined, 'on', '']) {
    const env = nestedEnv();
    if (before === undefined) delete env.PIPELINE_CLICK_SETTLE; else env.PIPELINE_CLICK_SETTLE = before;
    const r = spawnSync(process.execPath, [runner, 'runner-env-probe.test.mjs'], { encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /PROBE PIPELINE_CLICK_SETTLE=off\b/, `caller had ${JSON.stringify(before)}`);
  }
});

// Catches: tests that run a guard hook entry point writing their denies into the owner's real guard log (#1615), which made `pipeline guard-log` counts mostly test noise.
// A value the caller chose is kept: the few tests of the log itself rely on that.
test('the test runner gives every test file PIPELINE_GUARD_LOG=0 when the caller set none, and keeps one the caller set (#1615)', () => {
  for (const [before, want] of [[undefined, '0'], ['1', '1']]) {
    const env = nestedEnv();
    if (before === undefined) delete env.PIPELINE_GUARD_LOG; else env.PIPELINE_GUARD_LOG = before;
    const r = spawnSync(process.execPath, [runner, 'runner-env-probe.test.mjs'], { encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, new RegExp(`PROBE PIPELINE_GUARD_LOG=${want}\\b`), `caller had ${JSON.stringify(before)}`);
  }
});

test('test/helpers/owner-go.mjs sets PIPELINE_CLICK_SETTLE=off when it is imported', () => {
  const helper = join(root, 'test', 'helpers', 'owner-go.mjs');
  const child = join(root, 'test', 'helpers', 'print-settle-env.mjs');
  for (const before of [undefined, 'on']) {
    const env = nestedEnv();
    if (before === undefined) delete env.PIPELINE_CLICK_SETTLE; else env.PIPELINE_CLICK_SETTLE = before;
    const r = spawnSync(process.execPath, [child, helper], { encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.stdout.trim(), 'SETTLE=off', `caller had ${JSON.stringify(before)}`);
  }
  const control = spawnSync(process.execPath, [child, join(root, 'pipeline', 'hooks', 'lib', 'owner-go.mjs')], { encoding: 'utf8', env: (() => { const e = nestedEnv(); delete e.PIPELINE_CLICK_SETTLE; return e; })() });
  assert.equal(control.stdout.trim(), 'SETTLE=(unset)', 'the library itself never sets it: only tests do');
});

// ---- #421 / #197 / #502: the environment scripts/test.mjs hands every test file ----------------------------------------------------------------

test('testRunEnv drops PIPELINE_LEASE_HOLDER: a suite started by `job start` inside a session must not hand the session identity to every test (#421)', () => {
  const holder = JSON.stringify({ sessionId: 'x', pid: 1, pidStart: 'y' });
  const env = testRunEnv({ PIPELINE_LEASE_HOLDER: holder, KEEP: 'me' }, { tempRoot: join(tmpdir(), 'cp-test-abc123'), platform: 'linux', homebrewGit: false });
  assert.equal(env.PIPELINE_LEASE_HOLDER, undefined, 'review-lease-jobs.test.mjs "plain terminal passes nothing" would read the inherited holder');
  assert.equal(env.KEEP, 'me');
});

test('testRunEnv points TMPDIR, TMP and TEMP at the run root: otherwise every test run leaks folders into the real temp dir (#197)', () => {
  const tempRoot = join(tmpdir(), 'cp-test-abc123');
  const env = testRunEnv({ TMPDIR: '/real', TMP: '/real', TEMP: '/real' }, { tempRoot, platform: 'linux', homebrewGit: false });
  assert.deepEqual([env.TMPDIR, env.TMP, env.TEMP], [tempRoot, tempRoot, tempRoot]);
});

test('testRunEnv puts Homebrew git, and only git, first on PATH when it is installed, and leaves PATH alone otherwise (#502)', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-pathenv-'));
  try {
    const base = { PATH: ['/usr/bin', '/opt/homebrew/bin', '/bin'].join(delimiter) };
    const withBrew = testRunEnv(base, { tempRoot: dir, platform: 'darwin', homebrewGit: true });
    // not /opt/homebrew/bin itself: that would also put Homebrew's node, npm and python3 ahead of the ones the suite was started with
    assert.deepEqual(withBrew.PATH.split(delimiter), [join(dir, 'bin'), '/usr/bin', '/opt/homebrew/bin', '/bin']);
    assert.deepEqual(readdirSync(join(dir, 'bin')), ['git']);
    assert.equal(readlinkSync(join(dir, 'bin', 'git')), '/opt/homebrew/bin/git');
    assert.equal(testRunEnv(base, { tempRoot: dir, platform: 'darwin', homebrewGit: false }).PATH, base.PATH);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gitVersionWarning: warns below 2.48 (a fixture can pass on old git and fail on CI), stays quiet at or above it and on unreadable output (#502)', () => {
  assert.match(gitVersionWarning('git version 2.39.5 (Apple Git-154)'), /2\.39.*older than 2\.48.*CI/);
  assert.match(gitVersionWarning('git version 2.47.9'), /older than 2\.48/);
  assert.equal(gitVersionWarning('git version 2.48.0'), null);
  assert.equal(gitVersionWarning('git version 2.56.1'), null);
  assert.equal(gitVersionWarning('git version 3.0.0'), null);
  assert.equal(gitVersionWarning(''), null);
  assert.equal(gitVersionWarning(undefined), null);
});

test('sweepStaleRunRoots removes only old run roots this runner made whose runner is gone: a live run\'s, a lookalike\'s and unrelated folders are not (#197)', () => {
  const parent = mkdtempSync(join(tmpdir(), 'cp-sweep-'));
  try {
    const old = new Date(Date.now() - 3 * 24 * 3600 * 1000);
    const mk = (name, { when = old, pid } = {}) => {
      const p = join(parent, name);
      mkdirSync(p);
      if (pid !== undefined) writeFileSync(join(p, RUN_MARKER), JSON.stringify({ pid }));
      if (when) utimesSync(p, when, when);
      return p;
    };
    const gone = spawnSync(process.execPath, ['-e', '']).pid; // a pid that has exited
    const stale = mk('cp-test-abc123', { pid: gone });
    const fresh = mk('cp-test-def456', { when: null, pid: gone });
    const liveRunner = mk('cp-test-ghi789', { pid: process.pid });
    const lookalike = mk('cp-test-jkl012'); // a folder of someone else's that happens to match the name: no marker, so not ours
    const brokenMarker = mk('cp-test-mno345');
    writeFileSync(join(brokenMarker, RUN_MARKER), 'not json');
    const otherOld = mk('cp-other-abc123', { pid: gone });
    const longName = mk('cp-test-abc123-keep', { pid: gone });
    const removed = sweepStaleRunRoots(parent);
    assert.deepEqual(removed, ['cp-test-abc123']);
    assert.equal(existsSync(stale), false);
    for (const p of [fresh, liveRunner, lookalike, brokenMarker, otherOld, longName]) assert.equal(existsSync(p), true, p);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('makeRunRoot marks the root with the runner pid: that mark is what lets a later run sweep it (#197)', () => {
  const parent = mkdtempSync(join(tmpdir(), 'cp-mark-'));
  try {
    const root = makeRunRoot(parent);
    assert.equal(JSON.parse(readFileSync(join(root, RUN_MARKER), 'utf8')).pid, process.pid);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('scripts/test.mjs: what a test file leaves in os.tmpdir() lands in a per-run root that is gone when the run ends (#197)', () => {
  const parent = mkdtempSync(join(tmpdir(), 'cp-runroot-'));
  try {
    const env = nestedEnv({ TMPDIR: parent, TMP: parent, TEMP: parent, CP_PROBE_LEAK: '1' });
    const r = spawnSync(process.execPath, [runner, 'runner-env-probe.test.mjs'], { encoding: 'utf8', env });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const seen = /PROBE tmpdir=(.+)/.exec(r.stdout)?.[1]?.trim();
    assert.ok(seen && dirname(seen) === parent && /^cp-test-/.test(basename(seen)), `the test file saw ${seen}, expected a cp-test- folder in ${parent}`);
    assert.deepEqual(readdirSync(parent), [], 'the run root and the folder the probe made in it are removed');
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

// ---- #717: the per-file hard time limit ---------------------------------------------------------------------------------------------------------
const deadlinePreload = join(root, 'scripts', 'lib', 'file-deadline-preload.mjs');
const waitFor = async (what, ok, ms = 10000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
};

test('file-deadline preload registers each file as it starts and as it ends: without it the limit never sees a file and a hung one runs forever (#717)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-deadline-'));
  try {
    const lines = join(dir, 'deadlines.jsonl');
    const quick = join(root, 'test', 'fixtures', 'file-times', 'quick.mjs');
    const r = spawnSync(process.execPath, ['--test', '--import', pathToFileURL(deadlinePreload).href, quick], { encoding: 'utf8', env: nestedEnv({ CP_TEST_DEADLINE_LINES: lines }), cwd: dir });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const entries = readFileSync(lines, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(entries.length, 2, JSON.stringify(entries));
    assert.equal(entries[0].file, quick);
    assert.ok(Number.isFinite(entries[0].startedAt) && Number.isInteger(entries[0].pid));
    assert.deepEqual([entries[1].file, entries[1].pid], [quick, entries[0].pid]);
    assert.ok(entries[1].endedAt >= entries[0].startedAt);
    // and does nothing without the variable
    const quiet = spawnSync(process.execPath, ['--test', '--import', pathToFileURL(deadlinePreload).href, quick], { encoding: 'utf8', env: nestedEnv(), cwd: dir });
    assert.equal(quiet.status, 0, quiet.stdout + quiet.stderr);
    assert.deepEqual(readdirSync(dir), ['deadlines.jsonl']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stopOverdueFiles stops a file past the limit together with the child it started: a stuck file must not keep a shared machine busy (#717)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-deadline-'));
  // cleanup's private way to end the child (a pid signal could hit an unrelated program that was handed the pid after the tree stop): the child runs only while this file exists
  const aliveFile = join(dir, 'alive');
  let parent;
  try {
    writeFileSync(aliveFile, '');
    const childPidFile = join(dir, 'child.pid');
    const script = join(dir, 'stuck.mjs');
    writeFileSync(script, [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      `const childCode = ${JSON.stringify(`const fs = require('node:fs'); setInterval(() => { if (!fs.existsSync(${JSON.stringify(aliveFile)})) process.exit(0); }, 100);`)};`,
      "const c = spawn(process.execPath, ['-e', childCode], { stdio: 'ignore' });",
      `writeFileSync(${JSON.stringify(childPidFile)}, String(c.pid));`,
      'setInterval(() => {}, 1000);',
    ].join('\n'));
    parent = spawn(process.execPath, [script], { stdio: 'ignore' });
    const parentGone = new Promise((resolve) => parent.on('exit', resolve));
    await waitFor('the stuck file to start its child', () => existsSync(childPidFile) && readFileSync(childPidFile, 'utf8') !== '');
    const childPid = Number(readFileSync(childPidFile, 'utf8'));
    assert.ok(pidAlive(parent.pid) && pidAlive(childPid));
    const registry = join(dir, 'deadlines.jsonl');
    const startedAt = Date.now();
    writeFileSync(registry, `${JSON.stringify({ file: 'stuck.test.mjs', pid: parent.pid, startedAt })}\n`);
    // startMs is injected: this test is about the tree stop, so it must not depend on how fast PowerShell answers on Windows (a null start time returns the file `unverified`, not stopped, and the wait below never ends); identity confirmation has its own tests
    const stopped = stopOverdueFiles({ registryFile: registry, limitMs: 1000, now: startedAt + 5000, startMs: () => startedAt });
    assert.deepEqual(stopped.map((s) => [s.file, s.pid, s.unverified === true]), [['stuck.test.mjs', parent.pid, false]]);
    let timer;
    try {
      await Promise.race([parentGone, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out waiting for the stuck file to exit after the stop')), 15000); })]); // reaped: the file's own process is gone
    } finally {
      clearTimeout(timer);
    }
    await waitFor('the file\'s child to be gone', () => !pidAlive(childPid));
  } finally {
    if (parent?.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL');
    rmSync(aliveFile, { force: true }); // ends the child if the tree stop did not: it sees the file missing within ~100 ms, and the removal persists
    // Windows keeps a folder busy while a process runs from it: it is gone (waited for above) before the folder is removed
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('stopOverdueFiles leaves a file inside its limit and a file that already ended alone (a finished file\'s pid may belong to another program by now)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-deadline-'));
  try {
    const registry = join(dir, 'deadlines.jsonl');
    const now = 1_000_000;
    writeFileSync(registry, [
      { file: 'young.test.mjs', pid: 101, startedAt: now - 500 },
      { file: 'done.test.mjs', pid: 102, startedAt: now - 5000 },
      { file: 'done.test.mjs', pid: 102, endedAt: now - 4000 },
      { file: 'old.test.mjs', pid: 103, startedAt: now - 5000 },
    ].map((e) => JSON.stringify(e)).join('\n') + '\nnot json\n');
    const killed = [];
    const stopped = stopOverdueFiles({ registryFile: registry, limitMs: 1000, now, alive: () => true, kill: (pid) => killed.push(pid), startMs: () => now - 6000 });
    assert.deepEqual(killed, [103]);
    assert.deepEqual(stopped.map((s) => s.file), ['old.test.mjs']);
    // the next check does not stop (or report) it twice
    const skip = new Set(killed);
    assert.deepEqual(stopOverdueFiles({ registryFile: registry, limitMs: 1000, now, alive: () => true, kill: (pid) => killed.push(pid), skip }), []);
    assert.deepEqual(killed, [103]);
    assert.deepEqual(stopOverdueFiles({ registryFile: join(dir, 'missing.jsonl'), limitMs: 1, now }), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stopOverdueFiles never signals a pid it saw gone: a crashed file writes no end record, and its pid may be another program\'s by the time the deadline passes (#717)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-deadline-'));
  try {
    const registry = join(dir, 'deadlines.jsonl');
    writeFileSync(registry, `${JSON.stringify({ file: 'crashed.test.mjs', pid: 4242, startedAt: 1000 })}\n`);
    const killed = [];
    const gone = new Set();
    const kill = (pid) => killed.push(pid);
    // first poll: inside its limit, but the process is already dead (it crashed)
    assert.deepEqual(stopOverdueFiles({ registryFile: registry, limitMs: 10000, now: 2000, alive: () => false, kill, gone }), []);
    // after the deadline the same pid is alive again: the OS gave it to someone else
    assert.deepEqual(stopOverdueFiles({ registryFile: registry, limitMs: 10000, now: 20000, alive: () => true, kill, gone }), []);
    assert.deepEqual(killed, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stopOverdueFiles does not stop a live pid that started after the registered file did: the pid was reused, on any platform (#717)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-deadline-'));
  try {
    const registry = join(dir, 'deadlines.jsonl');
    writeFileSync(registry, `${JSON.stringify({ file: 'crashed.test.mjs', pid: 4242, startedAt: 1000 })}\n`);
    for (const platform of ['linux', 'win32']) {
      const run = (startMs, gone = new Set()) => {
        const killed = [];
        const stopped = stopOverdueFiles({ registryFile: registry, limitMs: 1000, now: 60000, alive: () => true, kill: (pid) => killed.push(pid), platform, startMs, gone });
        return { killed, stopped };
      };
      assert.deepEqual(run(() => 30000).killed, [], `${platform}: a process that started long after the file registered is not the file`);
      assert.deepEqual(run(() => 3000).killed, platform === 'win32' ? [] : [4242], `${platform}: a start 2 s after registering is a reused pid on Windows (absolute creation time) but within the whole-second rounding of POSIX etime`);
      assert.deepEqual(run(() => 900).killed, [4242], `${platform}: the file itself (started just before it registered) is stopped`);
      assert.deepEqual(run(() => null).killed, [], `${platform}: a start time that cannot be read is not a confirmed identity: the pid is left alone (#1162)`);
      const gone = new Set();
      run(() => 30000, gone);
      assert.deepEqual(run(() => 900, gone).killed, [], `${platform}: once seen to be someone else's it stays unsignalled`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Catches: an unrelated program that was handed a dead test file's pid being killed by the deadline when ps is missing or denied (#1162).
test('stopOverdueFiles does not signal an overdue file whose identity cannot be confirmed (ps unreadable): it is returned as unverified, once (#1162)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-deadline-'));
  try {
    const registry = join(dir, 'deadlines.jsonl');
    writeFileSync(registry, `${JSON.stringify({ file: 'hung.test.mjs', pid: 4242, startedAt: 1000 })}\n`);
    const killed = [];
    const skip = new Set();
    const check = () => stopOverdueFiles({ registryFile: registry, limitMs: 1000, now: 60000, alive: () => true, kill: (pid) => killed.push(pid), rootPid: 1, platform: 'linux', ps: () => '', startMs: () => null, skip });
    assert.deepEqual(check(), [{ file: 'hung.test.mjs', pid: 4242, ranMs: 59000, unverified: true }]);
    assert.deepEqual(killed, []);
    assert.deepEqual(check(), [], 'reported once: the second check says nothing');
    assert.deepEqual(killed, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Catches: Windows killing a reused pid when PowerShell cannot read its start time (there is no ancestry check there).
test('stopOverdueFiles on Windows does not signal an overdue file whose start time cannot be read: returned as unverified (#1162)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-deadline-'));
  try {
    const registry = join(dir, 'deadlines.jsonl');
    writeFileSync(registry, `${JSON.stringify({ file: 'hung.test.mjs', pid: 4242, startedAt: 1000 })}\n`);
    const killed = [];
    const stopped = stopOverdueFiles({ registryFile: registry, limitMs: 1000, now: 60000, alive: () => true, kill: (pid) => killed.push(pid), platform: 'win32', startMs: () => null });
    assert.deepEqual(killed, []);
    assert.deepEqual(stopped.map((s) => [s.file, s.unverified]), [['hung.test.mjs', true]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Catches: the fix over-reaching, so that a real hung file escapes the limit whenever the start time is unreadable but the process table proves the file descends from the runner.
test('stopOverdueFiles still stops an overdue file that the process table shows under the runner, even when its start time cannot be read (#1162)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-deadline-'));
  try {
    const registry = join(dir, 'deadlines.jsonl');
    writeFileSync(registry, `${JSON.stringify({ file: 'hung.test.mjs', pid: 4242, startedAt: 1000 })}\n`);
    const killed = [];
    const stopped = stopOverdueFiles({ registryFile: registry, limitMs: 1000, now: 60000, alive: () => true, kill: (pid) => killed.push(pid), rootPid: 100, platform: 'linux', ps: () => '  100     1\n  4242   100\n', startMs: () => null });
    assert.deepEqual(killed, [4242]);
    assert.deepEqual(stopped, [{ file: 'hung.test.mjs', pid: 4242, ranMs: 59000 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Catches: the runner dropping its run-wide stop for an unverified file (the helper tests above stay green), so a hung file whose pid cannot be confirmed holds the run forever (#1162).
test('handleStopped prints the unverified FAIL line and stops the whole run once; a confirmed file gets the plain line and no run-wide stop (#1162)', () => {
  const run = (stopped) => {
    const lines = [];
    const stops = [];
    const overdue = [];
    handleStopped(stopped, { limitMs: 60000, rootPid: 321, overdue, stopRun: (pid) => stops.push(pid), log: (l) => lines.push(l) });
    return { lines, stops, overdue };
  };
  const bad = run([{ file: 'a/hung.test.mjs', pid: 9, ranMs: 70000, unverified: true }, { file: 'b/other.test.mjs', pid: 10, ranMs: 70000, unverified: true }]);
  assert.deepEqual(bad.lines, [limitMessage('hung.test.mjs', 60000, { unverified: true }), limitMessage('other.test.mjs', 60000, { unverified: true })]);
  assert.match(bad.lines[0], /could not be identified safely, so the whole run was stopped/);
  assert.deepEqual(bad.stops, [321]);
  assert.equal(bad.overdue.length, 2);
  const ok = run([{ file: 'a/hung.test.mjs', pid: 9, ranMs: 70000 }]);
  assert.deepEqual(ok.lines, ['FAIL: hung.test.mjs passed the per-file limit of 1 min and was stopped']);
  assert.deepEqual(ok.stops, []);
  assert.equal(ok.overdue.length, 1);
});

// Catches: a missing or failing taskkill on Windows leaving the runner waiting forever on its own `node --test` child after it printed that it stopped the run (#1189).
test('killTree on win32: a failed or missing taskkill, or a root still alive after it, falls back to ending the runner-owned child (#1189)', () => {
  const run = (result, alive) => {
    const calls = [];
    let fallbacks = 0;
    killTree(4321, { platform: 'win32', spawn: (cmd, args) => { calls.push([cmd, ...args]); return result; }, alive: () => alive, fallback: () => { fallbacks += 1; } });
    return { calls, fallbacks };
  };
  const failed = run({ status: 128 }, true);
  assert.deepEqual(failed.calls, [['taskkill', '/T', '/F', '/PID', '4321']]);
  assert.equal(failed.fallbacks, 1, 'non-zero taskkill status');
  assert.equal(run({ status: null, error: Object.assign(new Error('spawn taskkill ENOENT'), { code: 'ENOENT' }) }, false).fallbacks, 1, 'taskkill missing');
  assert.equal(run({ status: 0 }, true).fallbacks, 1, 'taskkill reported success but the root is still alive');
});

// Catches: the fallback firing after a good taskkill (a double or needless kill of the runner's child, or POSIX taking the Windows path).
test('killTree on win32: a taskkill that succeeds and leaves the root dead does not call the fallback; POSIX never spawns taskkill (#1189)', () => {
  let fallbacks = 0;
  let spawned = 0;
  killTree(4321, { platform: 'win32', spawn: () => { spawned += 1; return { status: 0 }; }, alive: () => false, fallback: () => { fallbacks += 1; } });
  assert.equal(spawned, 1);
  assert.equal(fallbacks, 0);
  killTree(2147483646, { platform: 'linux', spawn: () => { spawned += 1; return { status: 1 }; }, alive: () => true, fallback: () => { fallbacks += 1; } });
  assert.equal(spawned, 1, 'POSIX does not run taskkill');
  assert.equal(fallbacks, 0, 'POSIX does not use the fallback');
});

// Catches: a failed taskkill on a CONFIRMED overdue file (start time readable) leaving the run waiting on the hung file: the file's stop must reach the runner-owned fallback too (#1189).
test('stopOverdueFiles: a failed stop of a confirmed overdue file calls the runner-owned fallback; a good stop does not (#1189)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-deadline-'));
  try {
    const registry = join(dir, 'deadlines.jsonl');
    writeFileSync(registry, JSON.stringify({ file: 'hung.test.mjs', pid: 4242, startedAt: 1000 }) + '\n');
    const run = (taskkill) => {
      let fallbacks = 0;
      const stopped = stopOverdueFiles({
        registryFile: registry, limitMs: 1000, now: 61000, platform: 'win32', alive: () => true, startMs: () => 1000, skip: new Set(),
        fallback: () => { fallbacks += 1; },
        kill: (pid, opts) => killTree(pid, { ...opts, platform: 'win32', spawn: () => taskkill, alive: () => taskkill.status !== 0 }),
      });
      assert.deepEqual(stopped.map((x) => x.pid), [4242]);
      return fallbacks;
    };
    assert.equal(run({ status: 1 }), 1, 'taskkill failed');
    assert.equal(run({ status: 0 }), 0, 'taskkill succeeded');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Catches: startWatchdog (what scripts/test.mjs really calls) not handing its fallback on to stopOverdueFiles: the unit test above stays green while a failed taskkill of a confirmed file still hangs the run (#1189).
test('startWatchdog hands its fallback to the stop of a confirmed overdue file (#1189)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-deadline-'));
  let dog;
  let guard;
  try {
    const registry = join(dir, 'deadlines.jsonl');
    writeFileSync(registry, JSON.stringify({ file: 'hung.test.mjs', pid: 4242, startedAt: 1000 }) + '\n');
    let fallbacks = 0;
    const stopped = await new Promise((resolve, reject) => {
      guard = setTimeout(() => reject(new Error('the watchdog never reported the file')), 10000); // the watchdog's own timer is unref'd: a referenced one keeps the loop (and this test) alive until it reports
      dog = startWatchdog({
        registryFile: registry, limitMs: 1000, intervalMs: 5, rootPid: 1, fallback: () => { fallbacks += 1; }, onStopped: resolve,
        now: 61000, platform: 'win32', alive: () => true, startMs: () => 1000,
        kill: (pid, opts) => killTree(pid, { ...opts, platform: 'win32', spawn: () => ({ status: 1 }), alive: () => true }),
      });
    });
    assert.deepEqual(stopped.map((x) => x.pid), [4242]);
    assert.equal(fallbacks, 1);
  } finally {
    clearTimeout(guard);
    dog?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stopOverdueFiles with a root pid stops only files that descend from it: an unrelated live process holding a registered pid is left alone (#717)', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-deadline-'));
  const sleeper = () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const ours = sleeper();
  try {
    const registry = join(dir, 'deadlines.jsonl');
    const registeredAt = Date.now(); // after the sleeper started, as a real file registers
    const entry = (file, pid) => JSON.stringify({ file, pid, startedAt: registeredAt });
    writeFileSync(registry, [entry('ours.test.mjs', ours.pid), entry('stranger.test.mjs', process.ppid)].join('\n') + '\n');
    const killed = [];
    const stopped = stopOverdueFiles({ registryFile: registry, limitMs: 1000, now: registeredAt + 5000, rootPid: process.pid, kill: (pid) => killed.push(pid) });
    assert.deepEqual(killed, [ours.pid]);
    assert.deepEqual(stopped.map((x) => x.file), ['ours.test.mjs']);
  } finally {
    if (ours.exitCode === null && ours.signalCode === null) { const gone = new Promise((r) => ours.on('exit', r)); ours.kill('SIGKILL'); await gone; }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// Catches: scripts/test.mjs losing its watchdog wiring (the preload import, the registry path, the exit code): the unit tests above call the pieces directly and would stay green while a hung file runs forever.
test('scripts/test.mjs stops a hung test file past CP_TEST_FILE_LIMIT_MS: non-zero exit and a FAIL line naming the file, and nothing is left running (#717)', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'cp-hang-'));
  let pid;
  try {
    const env = nestedEnv({ TMPDIR: parent, TMP: parent, TEMP: parent, CP_PROBE_HANG: '1', CP_TEST_FILE_LIMIT_MS: '1000' });
    const r = spawnSync(process.execPath, [runner, 'runner-env-probe.test.mjs'], { encoding: 'utf8', env, timeout: 90000 });
    pid = Number(/PROBE hang pid=(\d+)/.exec(r.stdout)?.[1]);
    assert.ok(Number.isInteger(pid), r.stdout + r.stderr);
    assert.notEqual(r.status, 0, r.stdout + r.stderr);
    // Both wordings are correct guard outcomes. On a loaded Windows runner the PowerShell start-time lookup can miss its own timeout, the file's identity is then unconfirmed, and the runner stops the whole run instead of the one file (#1613).
    // POSIX confirms identity by ps / the process tree, so the whole-run wording there means the per-file wiring regressed: only Windows may fall back.
    const outcome = process.platform === 'win32' ? /(?: and was stopped|; its process could not be identified safely, so the whole run was stopped)/ : / and was stopped/;
    assert.match(r.stderr, new RegExp(`FAIL: runner-env-probe\\.test\\.mjs passed the per-file limit of 0\\.02 min${outcome.source}`));
    await waitFor('the hung file to be gone', () => !pidAlive(pid));
  } finally {
    // the hung file is gone (waited for above) before the folder is removed: Windows keeps a folder busy while a process runs from it. The probe ends by itself after 30 s, so no raw-pid kill here (the pid may be another program's by now)
    rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// Catches: with ps missing the process table was empty, so killTree stopped only the `node --test` root and left the test workers and their children running (#1195). The /proc reader must survive a comm with spaces and ')' in it.
test('procTable and psTable build the pid/ppid table from /proc when ps cannot run, so descendantsOf still finds the tree (#1195)', { skip: process.platform === 'win32' }, () => {
  const procRoot = mkdtempSync(join(tmpdir(), 'cp-fakeproc-'));
  try {
    const put = (pid, comm, ppid) => { mkdirSync(join(procRoot, String(pid))); writeFileSync(join(procRoot, String(pid), 'stat'), `${pid} (${comm}) S ${ppid} ${pid} ${pid} 0 -1 4194560 100 0 0 0\n`); };
    put(100, 'node', 1);
    put(200, 'node (worker) x', 100); // spaces and parentheses in comm
    put(300, 'a) S 999 b', 200); // a comm that imitates the state and ppid fields
    put(400, 'sh', 1);
    symlinkSync(String(process.pid), join(procRoot, 'self')); // this process's own /proc, as a real one has it; also not a pid entry
    mkdirSync(join(procRoot, '500')); // exited while being read: no stat file
    assert.deepEqual(descendantsOf(100, procTable(procRoot)), [300, 200]);
    assert.equal(procTable(join(procRoot, 'missing')), '');
    const noPs = () => ({ error: new Error('spawn ps ENOENT'), stdout: null });
    assert.deepEqual(descendantsOf(100, psTable({ spawn: noPs, platform: 'linux', procRoot })), [300, 200]);
    const throwing = () => { throw new Error('boom'); };
    assert.deepEqual(descendantsOf(100, psTable({ spawn: throwing, platform: 'linux', procRoot })), [300, 200]);
    assert.equal(psTable({ spawn: noPs, platform: 'darwin', procRoot }), '', 'no /proc fallback off Linux: the table stays unreadable');
    assert.equal(psTable({ spawn: () => ({ stdout: '  7  1\n' }), platform: 'linux', procRoot }), '  7  1\n', 'a working ps wins');
  } finally {
    rmSync(procRoot, { recursive: true, force: true });
  }
});

// Catches: a /proc inherited from another PID namespace (a container that kept the host's procfs) being trusted: its pids mean other processes to process.kill, so the tree walk could kill an unrelated program or miss the hung file (#1195).
test('procTable returns an empty table when /proc/self is not this process: the /proc of another PID namespace is not trusted (#1195)', { skip: process.platform === 'win32' }, () => {
  const procRoot = mkdtempSync(join(tmpdir(), 'cp-fakeproc-'));
  try {
    mkdirSync(join(procRoot, '100'));
    writeFileSync(join(procRoot, '100', 'stat'), '100 (node) S 1 100 100 0 -1 0\n');
    symlinkSync(String(process.pid + 1), join(procRoot, 'self'));
    assert.equal(procTable(procRoot), '');
    rmSync(join(procRoot, 'self'));
    assert.equal(procTable(procRoot), '', 'no self link at all: not a procfs we can vouch for');
  } finally {
    rmSync(procRoot, { recursive: true, force: true });
  }
});

// Catches: a live overdue test file whose /proc row (or its ancestor's) cannot be read (EACCES under hidepid, EIO) being skipped on every check: the table is non-empty so it counted as "not under the runner" and the hard limit never fired (#1195).
// The unreadable row is marked `<pid> ?`; a pid confirmed outside the runner by a table that shows its whole ancestry is still skipped (pid reuse).
test('stopOverdueFiles reports an overdue file unverified when its ancestry has an unreadable /proc row, and still skips a pid the table shows outside the runner (#1195)', { skip: process.platform === 'win32' }, () => {
  const procRoot = mkdtempSync(join(tmpdir(), 'cp-fakeproc-'));
  try {
    symlinkSync(String(process.pid), join(procRoot, 'self'));
    const put = (pid, ppid) => { mkdirSync(join(procRoot, String(pid))); writeFileSync(join(procRoot, String(pid), 'stat'), `${pid} (node) S ${ppid} ${pid} ${pid} 0 -1 0\n`); };
    put(100, 1); // the runner's node --test
    put(200, 100); // the hung file's parent... unreadable below
    put(500, 1); // an unrelated program: fully readable, not under the runner
    put(300, 200); // the hung file
    rmSync(join(procRoot, '200', 'stat'));
    mkdirSync(join(procRoot, '200', 'stat')); // a read error that is not ENOENT/ESRCH (EISDIR)
    const table = procTable(procRoot);
    assert.match(table, /^200 \?$/m);
    const dir = mkdtempSync(join(tmpdir(), 'cp-deadline-'));
    try {
      const registry = join(dir, 'deadlines.jsonl');
      writeFileSync(registry, [{ file: 'hung.test.mjs', pid: 300, startedAt: 0 }, { file: 'other.test.mjs', pid: 500, startedAt: 0 }].map((e) => JSON.stringify(e)).join('\n') + '\n');
      const killed = [];
      const stopped = stopOverdueFiles({ registryFile: registry, limitMs: 1000, now: 60000, alive: () => true, kill: (pid) => killed.push(pid), rootPid: 100, platform: 'linux', ps: () => table, startMs: () => null });
      assert.deepEqual(stopped, [{ file: 'hung.test.mjs', pid: 300, ranMs: 60000, unverified: true }]);
      assert.deepEqual(killed, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    rmSync(procRoot, { recursive: true, force: true });
  }
});

// Catches: a live overdue test file that a non-empty table does not list at all (hidepid=2 hides the /proc entry instead of denying the read) being skipped on every check, so the hard limit never fires (#1195).
test('stopOverdueFiles reports a live overdue file unverified when the process table does not list it, and still skips a listed pid outside the runner (#1195)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-deadline-'));
  try {
    const registry = join(dir, 'deadlines.jsonl');
    writeFileSync(registry, [{ file: 'hidden.test.mjs', pid: 300, startedAt: 0 }, { file: 'other.test.mjs', pid: 500, startedAt: 0 }].map((e) => JSON.stringify(e)).join('\n') + '\n');
    const killed = [];
    const stopped = stopOverdueFiles({ registryFile: registry, limitMs: 1000, now: 60000, alive: () => true, kill: (pid) => killed.push(pid), rootPid: 100, platform: 'linux', ps: () => '100 1\n500 1\n', startMs: () => null });
    assert.deepEqual(stopped, [{ file: 'hidden.test.mjs', pid: 300, ranMs: 60000, unverified: true }]);
    assert.deepEqual(killed, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Catches: a live overdue test file whose parent chain runs through a process the table does not list (hidepid=2 hides a middle process between the runner and the worker) being skipped as "outside the runner" on every check (#1195).
test('stopOverdueFiles reports an overdue file unverified when a parent in its chain has no row, and still skips a fully listed chain that ends at init (#1195)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-deadline-'));
  try {
    const registry = join(dir, 'deadlines.jsonl');
    writeFileSync(registry, [{ file: 'worker.test.mjs', pid: 300, startedAt: 0 }, { file: 'other.test.mjs', pid: 500, startedAt: 0 }].map((e) => JSON.stringify(e)).join('\n') + '\n');
    const killed = [];
    const stopped = stopOverdueFiles({ registryFile: registry, limitMs: 1000, now: 60000, alive: () => true, kill: (pid) => killed.push(pid), rootPid: 100, platform: 'linux', ps: () => '1 0\n100 1\n300 200\n400 1\n500 400\n', startMs: () => null });
    assert.deepEqual(stopped, [{ file: 'worker.test.mjs', pid: 300, ranMs: 60000, unverified: true }]);
    assert.deepEqual(killed, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Catches: scripts/test.mjs losing the run stop for an unverified file (no rootPid, or no handleStopped call): every other test stays green while, with ps missing, the run waits for the hung file to end by itself (#1162).
// On Windows the empty PATH makes powershell and taskkill unresolvable, so the run can only end through the runner-owned child fallback (#1189): dropping `fallback` in scripts/test.mjs restores the hang.
// Where /proc exists (Linux) the tree is read from it instead of ps (#1195): the file is then confirmed and stopped with its child, and a root-only stop (the hung file and its child still running after the run says it stopped) fails this test.
// /proc counts only when it is this process's own (an inherited procfs from another PID namespace is not trusted, so the run prints the unverified line there)
const hasProc = process.platform === 'linux' && (() => { try { return readlinkSync('/proc/self') === String(process.pid); } catch { return false; } })();
test('scripts/test.mjs with no ps on PATH still ends the hung file: it fails the run well before the file ends by itself, and on Linux nothing is left running (#1162, #1189, #1195)', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'cp-hang-'));
  const emptyBin = mkdtempSync(join(tmpdir(), 'cp-nops-'));
  let pid;
  let childPid;
  try {
    const env = nestedEnv({ TMPDIR: parent, TMP: parent, TEMP: parent, CP_PROBE_HANG: '1', CP_PROBE_HANG_CHILD: '1', CP_TEST_FILE_LIMIT_MS: '1000' });
    for (const k of Object.keys(env)) if (k.toLowerCase() === 'path') delete env[k]; // Windows names it `Path`: a second key must not win over the override
    env.PATH = emptyBin;
    const t0 = Date.now();
    const r = spawnSync(process.execPath, [runner, 'runner-env-probe.test.mjs'], { encoding: 'utf8', env, timeout: 90000 });
    const took = Date.now() - t0;
    pid = Number(/PROBE hang pid=(\d+)/.exec(r.stdout)?.[1]);
    childPid = Number(/PROBE hang child=(\d+)/.exec(r.stdout)?.[1]);
    assert.ok(Number.isInteger(pid) && Number.isInteger(childPid), r.stdout + r.stderr);
    assert.notEqual(r.status, 0, r.stdout + r.stderr);
    // with /proc the file is identified by the tree and stopped as an ordinary overdue file; without it the run is stopped through the runner's own child
    assert.ok(r.stderr.includes(limitMessage('runner-env-probe.test.mjs', 1000, { unverified: !hasProc })), r.stderr);
    assert.ok(took < 25000, `the run took ${took} ms: it waited for the probe's own 30 s end`);
    if (hasProc) {
      // the hung file and its child are gone shortly after the runner exits (a SIGKILLed process stays visible until its parent reaps it)
      await waitFor('the hung file and its child to be gone', () => !pidAlive(pid) && !pidAlive(childPid), 5000);
    }
  } finally {
    // without ps and /proc there is no tree walk (and on Windows the fallback ends only the node --test root), so the probe may outlive the run: end it here. It was read from this run's own output and has only been dead for the moment since, so reuse of its pid is not a practical risk
    for (const p of [pid, childPid]) if (Number.isInteger(p) && pidAlive(p)) { try { process.kill(p, 'SIGKILL'); await waitFor('the hung file to be gone', () => !pidAlive(p)); } catch { /* already gone */ } }
    rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    rmSync(emptyBin, { recursive: true, force: true });
  }
});

// Catches: the test tree being spawned outside the runner's process group (detached): a group stop of the runner (verify's step timeout, a closed terminal) then kills the runner and leaves the hung test files running (#1162).
test('a group kill of scripts/test.mjs also ends the test files it started: the tree stays in the runner\'s process group (#1162)', { skip: process.platform === 'win32' }, async () => {
  const parent = mkdtempSync(join(tmpdir(), 'cp-hang-'));
  let out = '';
  let runnerPid;
  let pid;
  try {
    const env = nestedEnv({ TMPDIR: parent, TMP: parent, TEMP: parent, CP_PROBE_HANG: '1', CP_TEST_FILE_LIMIT_MS: '600000' });
    const runnerChild = spawn(process.execPath, [runner, 'runner-env-probe.test.mjs'], { env, detached: true, stdio: ['ignore', 'pipe', 'ignore'] }); // detached: the runner leads its own group, as under verify's step runner
    runnerPid = runnerChild.pid;
    runnerChild.stdout.on('data', (d) => { out += d; });
    await waitFor('the probe to print its pid', () => /PROBE hang pid=\d+/.test(out), 30000);
    pid = Number(/PROBE hang pid=(\d+)/.exec(out)[1]);
    process.kill(-runnerPid, 'SIGKILL');
    await waitFor('the hung file to be gone after the group kill', () => !pidAlive(pid), 5000);
  } finally {
    if (runnerPid) { try { process.kill(-runnerPid, 'SIGKILL'); } catch { /* already gone */ } }
    rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('the per-file limit: CP_TEST_FILE_LIMIT_MS overrides the 30 min default, anything but a positive whole number is ignored, and the message names the file and the minutes', () => {
  assert.equal(fileLimitMs(undefined), 30 * 60 * 1000);
  assert.equal(fileLimitMs('120000'), 120000);
  for (const bad of ['', '0', '-5', 'abc', '1.5', 'Infinity']) assert.equal(fileLimitMs(bad), 30 * 60 * 1000, bad);
  assert.equal(limitMessage('/x/test/slow.test.mjs', 30 * 60 * 1000), 'FAIL: slow.test.mjs passed the per-file limit of 30 min and was stopped');
  assert.equal(limitMessage('/x/y/slow.test.mjs', 90000), 'FAIL: slow.test.mjs passed the per-file limit of 1.5 min and was stopped');
});

// ---- #1978: lookups below the made-up home /home/u must not ask the macOS automounter ------------------------------------------------------------
test('home-lookup preload: below /home a lookup answers like a missing path and never reaches the real fs, else the guard tests pass the 10 s limit on a busy Mac (#1978)', () => {
  const calls = [];
  const fake = {};
  for (const name of ['lstatSync', 'statSync', 'existsSync', 'realpathSync', 'readFileSync', 'readdirSync', 'openSync', 'accessSync', 'readlinkSync']) fake[name] = (p) => { calls.push(p); return name === 'readdirSync' ? [] : 'real'; };
  fake.realpathSync.native = (p) => { calls.push(p); return 'real'; };
  const untouched = fake.lstatSync;
  assert.equal(shimHomeLookups(fake, { platform: 'linux' }), false);
  assert.equal(shimHomeLookups({ ...fake, readdirSync: () => ['someone'] }, { platform: 'darwin' }), false, 'a machine with a real /home is left alone');
  assert.equal(fake.lstatSync, untouched);
  assert.equal(shimHomeLookups(fake, { platform: 'darwin' }), true);
  calls.length = 0;

  const dir = mkdtempSync(join(tmpdir(), 'cp-home-'));
  try {
    const gone = join(dir, 'gone');
    const thrown = (fn) => { try { fn(); } catch (e) { return e; } return assert.fail('did not throw'); };
    const real = { lstatSync, statSync, readFileSync, readdirSync, openSync, accessSync, readlinkSync, realpathSync, 'realpathSync.native': realpathSync.native };
    for (const [name, fn] of Object.entries(real)) {
      const shimmed = name === 'realpathSync.native' ? fake.realpathSync.native : fake[name];
      for (const p of ['/home/u/x', '/System/Volumes/Data/home/u']) {
        const want = thrown(() => fn(gone));
        const got = thrown(() => shimmed(p));
        assert.deepEqual([got.code, got.errno, got.syscall, got.path], [want.code, want.errno, want.syscall, p], name);
      }
    }
    assert.equal(fake.existsSync('/home/u'), false);
    assert.equal(fake.statSync('/home/u', { throwIfNoEntry: false }), undefined);
    assert.equal(fake.lstatSync('/home/u', { throwIfNoEntry: false }), undefined);
    assert.deepEqual(calls, [], 'nothing below /home reached the real fs');
    const others = ['/home', '/home/', '/homes/u', '/home/u/..', join(dir, 'x'), Buffer.from('/home/u'), pathToFileURL(dir), 3];
    for (const p of others) assert.equal(fake.readFileSync(p), 'real');
    assert.deepEqual(calls, others, 'everything else passes through as given');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
