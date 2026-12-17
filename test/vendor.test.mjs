import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, rmSync, existsSync, readdirSync, statSync, cpSync, mkdtempSync, realpathSync, symlinkSync, lstatSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createTmpRepo } from './helpers/tmprepo.mjs';
import { pipelineYml } from './helpers/fakegh-env.mjs';
import { noClaudeSession } from './helpers/no-claude-session.mjs';
import { run as vendor, meta, vendorDrift, isPipelineSource, PIPELINE_ROOT_COMMIT } from '../pipeline/commands/vendor.mjs';
import { MANIFEST_REL, sha256File, walkFiles } from '../pipeline/lib/installer.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const LIBS = ['proc', 'shell-words', 'seams', 'paths', 'yaml', 'codex-model-id', 'config', 'glob', 'diff', 'git', 'hardstops', 'risk', 'integrity', 'locks', 'guard-provenance', 'review-marker', 'resolution', 'doc-paths', 'queue-members', 'workflow-contexts'];
const ENTRIES = ['ci-guard', 'ci-guards-run', 'queue-guards-run', 'smoke', 'supabase-local', 'workflow-contexts'];

const vendorInto = (dir, extra = []) => vendor(['--repo', dir, ...extra], { cwd: dir, env: process.env });
const sp = (dir) => join(dir, 'scripts', 'pipeline');

test('meta describes the command', () => {
  assert.match(meta.usage, /pipeline vendor --repo DIR \[--check\]/);
});

test('vendor copies libs, js-yaml, entry scripts byte-for-byte and stamps VERSION', async () => {
  const repo = createTmpRepo();
  const r = await vendorInto(repo.dir);
  assert.equal(r.exitCode, 0);
  assert.equal(r.output.ok, true);
  const expected = [
    ...ENTRIES.map((n) => `scripts/pipeline/${n}.mjs`),
    ...LIBS.map((n) => `scripts/pipeline/lib/${n}.mjs`),
    'scripts/pipeline/vendor/js-yaml.mjs',
    'scripts/pipeline/VERSION',
  ];
  assert.deepEqual([...r.output.files].sort(), expected.sort());
  assert.ok(r.output.files.includes('scripts/pipeline/lib/review-marker.mjs'), 'the review-marker lib ships to projects (the guards workflow reads the review comment with it)');
  assert.ok(r.output.files.includes('scripts/pipeline/lib/resolution.mjs'), 'the resolution lib ships to projects (the vendored git.mjs imports it)');

  for (const n of LIBS) {
    assert.equal(readFileSync(join(sp(repo.dir), 'lib', `${n}.mjs`), 'utf8'), readFileSync(join(root, 'pipeline', 'lib', `${n}.mjs`), 'utf8'));
  }
  assert.equal(
    readFileSync(join(sp(repo.dir), 'vendor', 'js-yaml.mjs'), 'utf8'),
    readFileSync(join(root, 'pipeline', 'vendor', 'js-yaml.mjs'), 'utf8'),
  );
  for (const n of ENTRIES) {
    assert.equal(
      readFileSync(join(sp(repo.dir), `${n}.mjs`), 'utf8'),
      readFileSync(join(root, 'pipeline', 'templates', 'scripts', 'pipeline', `${n}.mjs`), 'utf8'),
    );
  }
  const base = readFileSync(join(root, 'VERSION'), 'utf8').trim();
  const stamp = readFileSync(join(sp(repo.dir), 'VERSION'), 'utf8').trim();
  assert.equal(stamp, r.output.version);
  assert.match(stamp, new RegExp(`^${base.replace(/\./g, '\\.')}\\+([0-9a-f]{7,}|unknown)(\\.[a-z]+)*$`));
});

// ---- the stop-verify entry is retired: a copy an earlier vendor left in a project is removed, and is drift for --check -----------------

const LEFTOVER = 'scripts/pipeline/stop-verify.mjs';

test('vendor no longer copies stop-verify and does not name it for a repo that never had it', async () => {
  const repo = createTmpRepo();
  const r = await vendorInto(repo.dir);
  assert.equal(r.exitCode, 0);
  assert.equal(r.output.files.includes(LEFTOVER), false);
  assert.equal(existsSync(join(repo.dir, LEFTOVER)), false);
  assert.deepEqual(r.output.removed, [], 'nothing to remove in a repo without it');
  assert.equal((await vendorInto(repo.dir, ['--check'])).exitCode, 0);
});

test('vendoring into a repo that has stop-verify.mjs from an earlier vendor removes that file and says so; --check on it reports drift first', async () => {
  const repo = createTmpRepo();
  await vendorInto(repo.dir);
  writeFileSync(join(repo.dir, LEFTOVER), '// vendored by an earlier release\n');
  const check = await vendorInto(repo.dir, ['--check']);
  assert.equal(check.exitCode, 1);
  assert.deepEqual(check.output.drift, [{ file: LEFTOVER, reason: 'retired' }]);
  assert.deepEqual(vendorDrift(repo.dir), [{ file: LEFTOVER, reason: 'retired' }]);

  const r = await vendorInto(repo.dir);
  assert.equal(r.exitCode, 0);
  assert.deepEqual(r.output.removed, [LEFTOVER]);
  assert.equal(existsSync(join(repo.dir, LEFTOVER)), false);
  assert.equal((await vendorInto(repo.dir, ['--check'])).exitCode, 0);
  assert.deepEqual((await vendorInto(repo.dir)).output.removed, [], 'a second vendor removes nothing');
});

test('removing the retired entry deletes that one file and nothing else in the project', async () => {
  const repo = createTmpRepo();
  repo.write('scripts/pipeline/stop-verify.mjs', '// old\n');
  repo.write('scripts/pipeline/mine.mjs', '// the project\'s own script next to the vendored ones\n');
  repo.write('scripts/pipeline/lib/notes.txt', 'the project\'s file inside lib/\n');
  repo.write('scripts/stop-verify.mjs', '// not under scripts/pipeline/\n');
  repo.write('src/stop-verify.mjs', '// the project\'s source\n');
  const before = (rel) => readFileSync(join(repo.dir, rel), 'utf8');
  const r = await vendorInto(repo.dir);
  assert.equal(r.exitCode, 0);
  assert.deepEqual(r.output.removed, [LEFTOVER]);
  assert.equal(before('scripts/pipeline/mine.mjs'), '// the project\'s own script next to the vendored ones\n');
  assert.equal(before('scripts/pipeline/lib/notes.txt'), 'the project\'s file inside lib/\n');
  assert.equal(before('scripts/stop-verify.mjs'), '// not under scripts/pipeline/\n');
  assert.equal(before('src/stop-verify.mjs'), '// the project\'s source\n');
});

test('a symlinked stop-verify.mjs is unlinked, and what it points at is left alone', { skip: process.platform === 'win32' }, async () => {
  const repo = createTmpRepo();
  repo.write('keep/target.mjs', '// the target\n');
  await vendorInto(repo.dir);
  symlinkSync(join(repo.dir, 'keep', 'target.mjs'), join(repo.dir, LEFTOVER));
  assert.deepEqual(vendorDrift(repo.dir), [{ file: LEFTOVER, reason: 'retired' }]);
  const r = await vendorInto(repo.dir);
  assert.deepEqual(r.output.removed, [LEFTOVER]);
  assert.equal(lstatSync(join(repo.dir, LEFTOVER), { throwIfNoEntry: false }), undefined);
  assert.equal(readFileSync(join(repo.dir, 'keep', 'target.mjs'), 'utf8'), '// the target\n');
});

// ---- a project whose settings still run the removed Stop hook is told to drop it (warn only; settings are never edited) ------------

const STOP_SETTINGS = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node "${CLAUDE_PROJECT_DIR:-.}/scripts/pipeline/stop-verify.mjs"', timeout: 900 }] }] } }, null, 2);
const stopWarnings = (res) => (res.output.warnings ?? []).filter((w) => w.includes('stop-verify'));

test('vendor and vendor --check warn when .claude/settings.json or settings.local.json still runs stop-verify; they never edit the settings', async () => {
  const repo = createTmpRepo();
  repo.write('.claude/settings.json', STOP_SETTINGS);
  repo.write('.claude/settings.local.json', STOP_SETTINGS);
  const run1 = await vendorInto(repo.dir);
  assert.equal(run1.exitCode, 0);
  const w = stopWarnings(run1);
  assert.equal(w.length, 2, JSON.stringify(run1.output.warnings));
  assert.match(w[0], /\.claude\/settings\.json/);
  assert.match(w[1], /\.claude\/settings\.local\.json/);
  assert.match(w[0], /remove that Stop hook entry/);
  const check = await vendorInto(repo.dir, ['--check']);
  assert.equal(check.exitCode, 0);
  assert.equal(stopWarnings(check).length, 2, 'a clean --check still carries the warning');
  assert.equal(readFileSync(join(repo.dir, '.claude', 'settings.json'), 'utf8'), STOP_SETTINGS);
  assert.equal(readFileSync(join(repo.dir, '.claude', 'settings.local.json'), 'utf8'), STOP_SETTINGS);
  // and on the drift path
  rmSync(join(sp(repo.dir), 'smoke.mjs'));
  const drifted = await vendorInto(repo.dir, ['--check']);
  assert.equal(drifted.exitCode, 1);
  assert.equal(stopWarnings(drifted).length, 2);
});

test('no stop-verify warning when the settings do not run it, are missing, unreadable or malformed', async () => {
  const repo = createTmpRepo();
  assert.deepEqual(stopWarnings(await vendorInto(repo.dir)), [], 'no .claude at all');
  repo.write('.claude/settings.json', JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }] }, permissions: { allow: ['Bash(node scripts/pipeline/smoke.mjs:*)'] } }));
  assert.deepEqual(stopWarnings(await vendorInto(repo.dir)), []);
  // the message says "Stop hook": a command that merely names the file under another event is not that
  repo.write('.claude/settings.json', JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node scripts/pipeline/stop-verify.mjs' }] }] } }));
  assert.deepEqual(stopWarnings(await vendorInto(repo.dir)), [], 'stop-verify under PreToolUse is not a Stop hook');
  repo.write('.claude/settings.json', '{ not json stop-verify');
  const bad = await vendorInto(repo.dir);
  assert.equal(bad.exitCode, 0);
  assert.deepEqual(stopWarnings(bad), [], 'malformed settings: no warning, no crash');
  rmSync(join(repo.dir, '.claude', 'settings.json'));
  mkdirSync(join(repo.dir, '.claude', 'settings.json'));
  const unreadable = await vendorInto(repo.dir, ['--check']);
  assert.equal(unreadable.exitCode, 0);
  assert.deepEqual(stopWarnings(unreadable), [], 'a settings.json that cannot be read as a file: no warning, no crash');
});

test('a directory named stop-verify.mjs is not ours: not removed, not drift', async () => {
  const repo = createTmpRepo();
  repo.write('scripts/pipeline/stop-verify.mjs/keep.txt', 'x\n');
  const r = await vendorInto(repo.dir);
  assert.equal(r.exitCode, 0);
  assert.deepEqual(r.output.removed, []);
  assert.equal(existsSync(join(repo.dir, LEFTOVER, 'keep.txt')), true);
  assert.equal((await vendorInto(repo.dir, ['--check'])).exitCode, 0);
});

test('vendor resolves the repo root from a subdirectory', async () => {
  const repo = createTmpRepo();
  repo.write('app/src/x.txt', 'x');
  const r = await vendor(['--repo', join(repo.dir, 'app', 'src')], { cwd: repo.dir, env: process.env });
  assert.equal(r.exitCode, 0);
  assert.ok(existsSync(join(sp(repo.dir), 'ci-guard.mjs')));
  assert.ok(!existsSync(join(repo.dir, 'app', 'src', 'scripts')));
});

test('vendor --check passes right after vendoring', async () => {
  const repo = createTmpRepo();
  await vendorInto(repo.dir);
  const r = await vendorInto(repo.dir, ['--check']);
  assert.equal(r.exitCode, 0);
  assert.equal(r.output.ok, true);
});

test('vendor --check reports an edited file', async () => {
  const repo = createTmpRepo();
  await vendorInto(repo.dir);
  writeFileSync(join(sp(repo.dir), 'lib', 'hardstops.mjs'), '// tampered\n');
  const r = await vendorInto(repo.dir, ['--check']);
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.ok, false);
  assert.deepEqual(r.output.drift, [{ file: 'scripts/pipeline/lib/hardstops.mjs', reason: 'differs' }]);
});

test('vendor --check reports a missing file and a missing VERSION', async () => {
  const repo = createTmpRepo();
  await vendorInto(repo.dir);
  rmSync(join(sp(repo.dir), 'smoke.mjs'));
  rmSync(join(sp(repo.dir), 'VERSION'));
  const r = await vendorInto(repo.dir, ['--check']);
  assert.equal(r.exitCode, 1);
  const byFile = Object.fromEntries(r.output.drift.map((d) => [d.file, d.reason]));
  assert.equal(byFile['scripts/pipeline/smoke.mjs'], 'missing');
  assert.equal(byFile['scripts/pipeline/VERSION'], 'missing');
  assert.equal(r.output.drift.length, 2);
});

test('vendor --check on a never-vendored repo lists everything as missing', async () => {
  const repo = createTmpRepo();
  const r = await vendorInto(repo.dir, ['--check']);
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.drift.length, ENTRIES.length + LIBS.length + 2);
  assert.ok(r.output.drift.every((d) => d.reason === 'missing'));
});

// #550: the pipeline's own source repo (ci.guard_checks: false, no scripts/pipeline/, and its history contains the pipeline's root commit) is not a consumer: --check has nothing to compare there.
// R2-B1 / R3-B1: guard_checks: false with scripts/pipeline/ merely absent is not enough (a consumer that deleted the folder must still see every file missing), and neither are placeholder files at the source paths: only the history identifies the source.
const ROOT_COMMIT = PIPELINE_ROOT_COMMIT;
// Skip only on a genuinely shallow checkout (CI depth 1), never on the predicate the code under test uses: a wrong PIPELINE_ROOT_COMMIT must fail these tests on a full clone, not skip them (#599).
const isShallow = () => spawnSync('git', ['-C', root, 'rev-parse', '--is-shallow-repository'], { encoding: 'utf8' }).stdout.trim() === 'true';
const SHALLOW_SKIP = 'this checkout is shallow: it lacks the pipeline root commit';
test('PIPELINE_ROOT_COMMIT is a root commit (no parents) of this repo history (#550 must not regress silently)', (t) => {
  if (isShallow()) return t.skip(SHALLOW_SKIP);
  const roots = spawnSync('git', ['-C', root, 'rev-list', '--max-parents=0', 'HEAD'], { encoding: 'utf8' }).stdout.split('\n');
  assert.ok(roots.includes(ROOT_COMMIT), 'PIPELINE_ROOT_COMMIT is one of the repo root commits');
});
test('vendor --check skips (exit 0, skipped says so) for the pipeline source repo: guard_checks false, no scripts/pipeline/, HEAD descending from the root commit', async (t) => {
  // (CI checks out at depth 1, where this checkout lacks the root commit: the unit tests of isPipelineSource below cover the rule there.)
  if (isShallow()) return t.skip(SHALLOW_SKIP);
  const dir = mkdtempSync(join(tmpdir(), 'cp-vendor-src-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cloned = spawnSync('git', ['clone', '-q', '--no-checkout', '--bare', root, join(dir, 'bare.git')], { encoding: 'utf8' });
  assert.equal(cloned.status, 0, cloned.stderr);
  const src = join(dir, 'src');
  const made = spawnSync('git', ['clone', '-q', '--no-checkout', join(dir, 'bare.git'), src], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  assert.equal(spawnSync('git', ['-C', src, 'merge-base', '--is-ancestor', ROOT_COMMIT, 'HEAD']).status, 0, 'the clone descends from the pipeline root commit');
  mkdirSync(join(src, '.claude'), { recursive: true });
  writeFileSync(join(src, '.claude', 'pipeline.yml'), pipelineYml('github', ['ci'], { guardChecks: false }));
  const r = await vendorInto(src, ['--check']);
  assert.equal(r.exitCode, 0);
  assert.equal(r.output.ok, true);
  assert.match(r.output.skipped, /pipeline source repo/);
  assert.equal(r.output.drift, undefined);
});

// isPipelineSource(root, rootCommit): the commit is a parameter so these run on a fixture repo whatever the depth of the checkout.
test('isPipelineSource: true for a repo whose HEAD descends from the given root commit; false for a commit only in an unrelated ref and for a non-git folder', () => {
  const repo = createTmpRepo();
  repo.write('a.txt', 'a\n');
  const first = repo.commit('first');
  repo.write('b.txt', 'b\n');
  repo.commit('second');
  assert.equal(isPipelineSource(repo.dir, first), true);
  const main = repo.git(['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  repo.git(['checkout', '-q', '--orphan', 'unrelated']);
  repo.write('c.txt', 'c\n');
  const stray = repo.commit('stray');
  repo.git(['checkout', '-q', main]);
  assert.equal(repo.git(['cat-file', '-t', stray]).trim(), 'commit');
  assert.equal(isPipelineSource(repo.dir, stray), false, 'the object is there but is not an ancestor of HEAD');
  const bare = realpathSync.native(mkdtempSync(join(tmpdir(), 'cp-vendor-nogit-')));
  try {
    assert.equal(isPipelineSource(bare, first), false);
  } finally {
    rmSync(bare, { recursive: true, force: true });
  }
});

// R4-B1: holding the root commit's object is not sharing the history: a consumer that fetched the pipeline repo into some ref must still get the drift check.
test('vendor --check with ci.guard_checks: false in a consumer that only fetched the pipeline root commit into an unrelated ref is still drift (R4-B1)', async (t) => {
  if (isShallow()) return t.skip(SHALLOW_SKIP);
  assert.equal(spawnSync('git', ['-C', root, 'merge-base', '--is-ancestor', ROOT_COMMIT, 'HEAD']).status, 0, 'PIPELINE_ROOT_COMMIT is an ancestor of HEAD');
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', pipelineYml('github', ['ci'], { guardChecks: false }));
  repo.git(['fetch', '-q', root, `${ROOT_COMMIT}:refs/heads/unrelated`]);
  assert.equal(repo.git(['cat-file', '-t', ROOT_COMMIT]).trim(), 'commit', 'the object is present');
  const r = await vendorInto(repo.dir, ['--check']);
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.skipped, undefined);
});

test('vendor --check with ci.guard_checks: false and empty placeholder files at every source path is not the source repo: still drift (R3-B1)', async () => {
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', pipelineYml('github', ['ci'], { guardChecks: false }));
  repo.write('pipeline/commands/vendor.mjs', '');
  for (const f of ['ci-guard', 'ci-guards-run', 'queue-guards-run', 'smoke', 'supabase-local', 'workflow-contexts']) repo.write(`pipeline/templates/scripts/pipeline/${f}.mjs`, '');
  for (const n of LIBS) repo.write(`pipeline/lib/${n}.mjs`, '');
  repo.write('pipeline/vendor/js-yaml.mjs', '');
  const r = await vendorInto(repo.dir, ['--check']);
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.skipped, undefined);
  assert.ok(r.output.drift.every((d) => d.reason === 'missing'));
});

test('vendor --check with ci.guard_checks: false in a consumer repo whose scripts/pipeline/ was deleted still reports every file missing (R2-B1)', async () => {
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', pipelineYml('github', ['ci'], { guardChecks: false }));
  await vendorInto(repo.dir);
  rmSync(sp(repo.dir), { recursive: true });
  const r = await vendorInto(repo.dir, ['--check']);
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.skipped, undefined);
  assert.equal(r.output.drift.length, ENTRIES.length + LIBS.length + 2);
  assert.ok(r.output.drift.every((d) => d.reason === 'missing'));
});

test('vendor --check with ci.guard_checks: false in a consumer repo that was never vendored into is still drift (only the pipeline source repo skips)', async () => {
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', pipelineYml('github', ['ci'], { guardChecks: false }));
  const r = await vendorInto(repo.dir, ['--check']);
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.skipped, undefined);
});

test('vendor --check with ci.guard_checks: false still compares a repo that has scripts/pipeline/ (R1-B1: the flag does not govern the other vendored scripts)', async () => {
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', pipelineYml('github', ['ci'], { guardChecks: false }));
  await vendorInto(repo.dir);
  assert.equal((await vendorInto(repo.dir, ['--check'])).exitCode, 0);
  writeFileSync(join(sp(repo.dir), 'workflow-contexts.mjs'), 'process.exit(0);\n');
  const r = await vendorInto(repo.dir, ['--check']);
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.skipped, undefined);
  assert.deepEqual(r.output.drift, [{ file: 'scripts/pipeline/workflow-contexts.mjs', reason: 'differs' }]);
});

test('vendor --check with ci.guard_checks: true still reports a never-vendored repo as drift (only an explicit false skips)', async () => {
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', pipelineYml('github', ['ci'], { guardChecks: true }));
  const r = await vendorInto(repo.dir, ['--check']);
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.skipped, undefined);
  assert.ok(r.output.drift.every((d) => d.reason === 'missing'));
});

test('vendor --check ignores the +sha suffix but not a different base version', async () => {
  const repo = createTmpRepo();
  await vendorInto(repo.dir);
  const base = readFileSync(join(root, 'VERSION'), 'utf8').trim();
  writeFileSync(join(sp(repo.dir), 'VERSION'), `${base}+deadbee\n`);
  assert.equal((await vendorInto(repo.dir, ['--check'])).exitCode, 0);
  writeFileSync(join(sp(repo.dir), 'VERSION'), '0.0.1+deadbee\n');
  const r = await vendorInto(repo.dir, ['--check']);
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.drift[0].file, 'scripts/pipeline/VERSION');
});

test('re-vendoring repairs drift', async () => {
  const repo = createTmpRepo();
  await vendorInto(repo.dir);
  writeFileSync(join(sp(repo.dir), 'lib', 'glob.mjs'), '// tampered\n');
  assert.equal((await vendorInto(repo.dir, ['--check'])).exitCode, 1);
  await vendorInto(repo.dir);
  assert.equal((await vendorInto(repo.dir, ['--check'])).exitCode, 0);
});

test('missing --repo and a non-git directory are usage errors', async () => {
  await assert.rejects(() => vendor([], { cwd: root, env: process.env }), /missing --repo/);
  const { mkdtempSync, realpathSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const plain = realpathSync.native(mkdtempSync(join(tmpdir(), 'cp-plain-')));
  try {
    await assert.rejects(() => vendor(['--repo', plain], { cwd: plain, env: process.env }), /not a git repository/);
  } finally {
    rmSync(plain, { recursive: true, force: true });
  }
});

// Every relative import in every vendored file must land on a file that was vendored: the project has no
// pipeline/ directory, so an import that escapes the set would crash CI only after onboarding.
test('every relative import of every vendored file resolves inside the vendored set', async () => {
  const repo = createTmpRepo();
  await vendorInto(repo.dir);
  const files = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(d, e.name));
      else if (e.name.endsWith('.mjs')) files.push(join(d, e.name));
    }
  };
  walk(sp(repo.dir));
  assert.equal(files.length, ENTRIES.length + LIBS.length + 1);
  const spec = /(?:^|\n)\s*(?:import|export)\b[^'"\n]*?\bfrom\s+['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)|(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g;
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(spec)) {
      const target = m[1] ?? m[2] ?? m[3];
      if (target.startsWith('node:')) continue;
      assert.ok(target.startsWith('.'), `${file}: non-relative, non-node import "${target}"`);
      const abs = resolve(dirname(file), target);
      assert.ok(abs.startsWith(sp(repo.dir)), `${file}: import "${target}" escapes scripts/pipeline`);
      assert.ok(existsSync(abs), `${file}: import "${target}" does not exist in the vendored set`);
    }
  }
});

test('every vendored module actually loads from the project layout', async () => {
  const repo = createTmpRepo();
  await vendorInto(repo.dir);
  for (const n of LIBS) {
    const mod = await import(pathToFileURL(join(sp(repo.dir), 'lib', `${n}.mjs`)).href);
    assert.ok(Object.keys(mod).length > 0, `${n} exports something`);
  }
  for (const n of ENTRIES) {
    // Entry scripts only run when invoked directly, so importing them must be side-effect free.
    const mod = await import(pathToFileURL(join(sp(repo.dir), `${n}.mjs`)).href);
    assert.ok(Object.keys(mod).length > 0, `${n} exports something`);
  }
});

test('vendor lists the workflow-context lib and entry, copies them byte-for-byte, and --check is clean right after', async () => {
  const repo = createTmpRepo();
  const r = await vendorInto(repo.dir);
  assert.ok(r.output.files.includes('scripts/pipeline/lib/workflow-contexts.mjs'), 'the rule set ships to projects');
  assert.ok(r.output.files.includes('scripts/pipeline/workflow-contexts.mjs'), 'the CLI entry ships to projects');
  assert.equal(readFileSync(join(sp(repo.dir), 'lib', 'workflow-contexts.mjs'), 'utf8'), readFileSync(join(root, 'pipeline', 'lib', 'workflow-contexts.mjs'), 'utf8'));
  assert.equal(readFileSync(join(sp(repo.dir), 'workflow-contexts.mjs'), 'utf8'), readFileSync(join(root, 'pipeline', 'templates', 'scripts', 'pipeline', 'workflow-contexts.mjs'), 'utf8'));
  const check = await vendorInto(repo.dir, ['--check']);
  assert.equal(check.exitCode, 0);
  assert.deepEqual(vendorDrift(repo.dir), []);
  rmSync(join(sp(repo.dir), 'workflow-contexts.mjs'));
  assert.deepEqual(vendorDrift(repo.dir), [{ file: 'scripts/pipeline/workflow-contexts.mjs', reason: 'missing' }]);
});

test('vendor lists queue-members and queue-guards-run', async () => {
  const repo = createTmpRepo();
  const r = await vendorInto(repo.dir);
  assert.ok(r.output.files.includes('scripts/pipeline/lib/queue-members.mjs'), 'the queue manifest lib ships to projects');
  assert.ok(r.output.files.includes('scripts/pipeline/queue-guards-run.mjs'), 'the queue poster ships to projects');
  assert.equal(readFileSync(join(sp(repo.dir), 'lib', 'queue-members.mjs'), 'utf8'), readFileSync(join(root, 'pipeline', 'lib', 'queue-members.mjs'), 'utf8'));
  assert.equal(readFileSync(join(sp(repo.dir), 'queue-guards-run.mjs'), 'utf8'), readFileSync(join(root, 'pipeline', 'templates', 'scripts', 'pipeline', 'queue-guards-run.mjs'), 'utf8'));
});

test('vendor pins the vendored files in .gitattributes (-text, shim eol=lf): appended once, idempotent, keeps existing lines', async () => {
  const repo = createTmpRepo();
  repo.write('.gitattributes', '*.png binary');
  const r = await vendorInto(repo.dir);
  assert.deepEqual(r.output.gitattributes, ['scripts/pipeline/** -text', 'scripts/verify text eol=lf']);
  const text = readFileSync(join(repo.dir, '.gitattributes'), 'utf8');
  assert.match(text, /^\*\.png binary\n/);
  assert.equal(text.split('\n').filter((l) => l === 'scripts/pipeline/** -text').length, 1);
  const again = await vendorInto(repo.dir);
  assert.deepEqual(again.output.gitattributes, []);
  assert.equal(readFileSync(join(repo.dir, '.gitattributes'), 'utf8'), text);
  // --check: no warning once pinned; a warning (not drift) when the entry is missing
  // (the stamp warning depends on the checkout running the tests, so only the .gitattributes warnings are counted here)
  const attributeWarnings = (res) => (res.output.warnings ?? []).filter((w) => w.startsWith('.gitattributes lacks'));
  assert.deepEqual(attributeWarnings(await vendorInto(repo.dir, ['--check'])), []);
  writeFileSync(join(repo.dir, '.gitattributes'), '*.png binary\n');
  const c = await vendorInto(repo.dir, ['--check']);
  assert.equal(c.exitCode, 0);
  assert.match(attributeWarnings(c)[0], /scripts\/pipeline\/\*\* -text/);
});

test('vendor creates .gitattributes when the project has none', async () => {
  const repo = createTmpRepo();
  await vendorInto(repo.dir);
  assert.match(readFileSync(join(repo.dir, '.gitattributes'), 'utf8'), /^# claude-pipeline: .*\nscripts\/pipeline\/\*\* -text\nscripts\/verify text eol=lf\n$/);
});

test('the POSIX verify shim template is executable in git (mode 100755) and pinned to LF', { skip: process.platform === 'win32' }, () => {
  const r = spawnSync('git', ['ls-files', '-s', 'pipeline/templates/scripts/verify'], { cwd: root, encoding: 'utf8' });
  if (r.status !== 0 || !r.stdout) return; // not a git checkout (a packaged copy): nothing to assert
  assert.match(r.stdout, /^100755 /);
  assert.ok(statSync(join(root, 'pipeline', 'templates', 'scripts', 'verify')).mode & 0o111, 'executable on disk too');
  assert.match(readFileSync(join(root, '.gitattributes'), 'utf8'), /^pipeline\/templates\/scripts\/verify text eol=lf$/m);
});

// ---- identity of where vendor runs; --check stamp warnings; vendorDrift --------------------------------------------

const base = readFileSync(join(root, 'VERSION'), 'utf8').trim();
const vendorFrom = (pipelineDir, target, extra = []) => {
  // An installed copy (cp-vendor-home) honours no lease seam, so `vendor` takes a REAL review lease in the account's folder; inside a Claude Code session that is the SESSION's lease, which outlives the test and holds the Mac's auto-update back (#1326). A plain terminal's lease is momentary and closed at exit.
  const r = spawnSync(process.execPath, [join(pipelineDir, 'bin', 'pipeline.mjs'), 'vendor', '--repo', target, ...extra], { encoding: 'utf8', env: { ...process.env, ...noClaudeSession() } });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return JSON.parse(r.stdout);
};
const stampOf = (dir) => readFileSync(join(sp(dir), 'VERSION'), 'utf8').trim();

// A copy of this pipeline as its own git checkout, origin/main pointing at HEAD (so a clean one reads as published).
function pipelineCheckout() {
  const repo = createTmpRepo();
  cpSync(join(root, 'pipeline'), join(repo.dir, 'pipeline'), { recursive: true });
  cpSync(join(root, 'VERSION'), join(repo.dir, 'VERSION'));
  const sha = repo.commit('pipeline');
  repo.git(['update-ref', 'refs/remotes/origin/main', sha]);
  return { repo, sha };
}

test('vendor from a clean published checkout stamps base+sha7 with no flag', () => {
  const { repo, sha } = pipelineCheckout();
  const target = createTmpRepo();
  vendorFrom(join(repo.dir, 'pipeline'), target.dir);
  assert.equal(stampOf(target.dir), `${base}+${sha.slice(0, 7)}`);
});

test('vendor from a checkout stamps .unverified when a vendored source is edited, or HEAD is not on origin/main', () => {
  const { repo, sha } = pipelineCheckout();
  const target = createTmpRepo();
  writeFileSync(join(repo.dir, 'pipeline', 'lib', 'glob.mjs'), `${readFileSync(join(repo.dir, 'pipeline', 'lib', 'glob.mjs'), 'utf8')}\n// local edit\n`);
  vendorFrom(join(repo.dir, 'pipeline'), target.dir);
  assert.equal(stampOf(target.dir), `${base}+${sha.slice(0, 7)}.unverified`);

  const { repo: local } = pipelineCheckout();
  local.git(['update-ref', '-d', 'refs/remotes/origin/main']);
  const target2 = createTmpRepo();
  vendorFrom(join(local.dir, 'pipeline'), target2.dir);
  assert.match(stampOf(target2.dir), /\.unverified$/);
});

test('vendor from an installed copy stamps the installed identity (.modified when the install was edited)', () => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'cp-vendor-home-')));
  try {
    cpSync(join(root, 'pipeline'), join(home, 'pipeline'), { recursive: true });
    const files = {};
    for (const r of walkFiles(join(home, 'pipeline'))) files[`pipeline/${r}`] = sha256File(join(home, 'pipeline', ...r.split('/')));
    const sourceSha = 'abcdef0123456789abcdef0123456789abcdef01';
    writeFileSync(join(home, ...MANIFEST_REL.split('/')), JSON.stringify({ version: '7.7.7', sourceSha, complete: true, files }));
    const target = createTmpRepo();
    vendorFrom(join(home, 'pipeline'), target.dir);
    assert.equal(stampOf(target.dir), '7.7.7+abcdef0');

    writeFileSync(join(home, 'pipeline', 'lib', 'glob.mjs'), `${readFileSync(join(home, 'pipeline', 'lib', 'glob.mjs'), 'utf8')}\n// hand edit\n`);
    const target2 = createTmpRepo();
    vendorFrom(join(home, 'pipeline'), target2.dir);
    assert.equal(stampOf(target2.dir), '7.7.7+abcdef0.modified');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// #1525 R1-B8: failure caught = every clean versioned install vendoring `<base>+unknown.unverified`, because the identity was looked up one folder too high (pipeline-versions/ instead of the home).
test('vendor from a versioned install (<home>/pipeline links to pipeline-versions/<id>/) stamps the installed identity', () => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'cp-vendor-versioned-')));
  try {
    const dir = join(home, 'pipeline-versions', 'abcdef012345-20261215');
    cpSync(join(root, 'pipeline'), dir, { recursive: true });
    symlinkSync(dir, join(home, 'pipeline'), process.platform === 'win32' ? 'junction' : 'dir');
    const files = {};
    for (const r of walkFiles(join(home, 'pipeline'))) files[`pipeline/${r}`] = sha256File(join(home, 'pipeline', ...r.split('/')));
    writeFileSync(join(home, ...MANIFEST_REL.split('/')), JSON.stringify({ version: '7.7.7', sourceSha: 'abcdef0123456789abcdef0123456789abcdef01', complete: true, files }));
    const target = createTmpRepo();
    vendorFrom(join(home, 'pipeline'), target.dir);
    assert.equal(stampOf(target.dir), '7.7.7+abcdef0');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// R2-B6: failure caught = vendor, run from a retained older folder after an update moved the link, stamping the newer install's clean identity on the older folder's files.
test('vendor from a versioned install whose link has moved on does not stamp the newer install\'s identity', () => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'cp-vendor-moved-')));
  try {
    const install = (name, version, sourceSha) => {
      const dir = join(home, 'pipeline-versions', name);
      cpSync(join(root, 'pipeline'), dir, { recursive: true });
      const files = {};
      for (const r of walkFiles(dir)) files[`pipeline/${r}`] = sha256File(join(dir, ...r.split('/')));
      writeFileSync(join(dir, 'INSTALLED.json'), JSON.stringify({ version, sourceSha, complete: true, files }));
      return dir;
    };
    const a = install('aaa111-20261215', '7.7.7', 'abcdef0123456789abcdef0123456789abcdef01');
    const b = install('bbb222-20261215', '8.8.8', 'fedcba9876543210fedcba9876543210fedcba98');
    symlinkSync(b, join(home, 'pipeline'), process.platform === 'win32' ? 'junction' : 'dir');
    const target = createTmpRepo();
    vendorFrom(a, target.dir);
    assert.match(stampOf(target.dir), /\.unverified$/);
    assert.doesNotMatch(stampOf(target.dir), /fedcba9|8\.8\.8/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('vendor --check warns when the project stamp has no sha or carries .unverified/.modified/.incomplete; a clean stamp is quiet', async () => {
  const repo = createTmpRepo();
  await vendorInto(repo.dir);
  const stampWarnings = async (stamp) => {
    writeFileSync(join(sp(repo.dir), 'VERSION'), `${stamp}\n`);
    const r = await vendorInto(repo.dir, ['--check']);
    assert.equal(r.exitCode, 0, 'the warning never turns a byte-identical copy into drift');
    return (r.output.warnings ?? []).filter((w) => w.startsWith('scripts/pipeline/VERSION'));
  };
  assert.deepEqual(await stampWarnings(`${base}+abcdef0`), []);
  assert.match((await stampWarnings(`${base}+unknown`))[0], /no source sha/);
  assert.match((await stampWarnings(`${base}+abcdef0.unverified`))[0], /\.unverified/);
  assert.match((await stampWarnings(`${base}+abcdef0.modified`))[0], /\.modified/);
  assert.match((await stampWarnings(`${base}+abcdef0.incomplete`))[0], /\.incomplete/);
  assert.match((await stampWarnings(`${base}+unknown.unverified`))[0], /no source sha, \.unverified/);
});

test('vendor --check still compares bytes and the base version only: a different +sha is not drift', async () => {
  const repo = createTmpRepo();
  await vendorInto(repo.dir);
  writeFileSync(join(sp(repo.dir), 'VERSION'), `${base}+1234567.modified\n`);
  assert.equal((await vendorInto(repo.dir, ['--check'])).exitCode, 0);
  writeFileSync(join(sp(repo.dir), 'VERSION'), `0.0.0-other+1234567\n`);
  const r = await vendorInto(repo.dir, ['--check']);
  assert.equal(r.exitCode, 1);
  assert.match(r.output.drift[0].reason, /version 0\.0\.0-other != pipeline/);
});

test('vendorDrift(root): empty when identical, lists edited and missing files, ignores VERSION, needs no git', async () => {
  const repo = createTmpRepo();
  await vendorInto(repo.dir);
  assert.deepEqual(vendorDrift(repo.dir), []);
  writeFileSync(join(sp(repo.dir), 'VERSION'), `${base}+0000000.modified\n`);
  assert.deepEqual(vendorDrift(repo.dir), [], 'only the commit differs: no content drift');
  writeFileSync(join(sp(repo.dir), 'lib', 'glob.mjs'), '// drifted\n');
  rmSync(join(sp(repo.dir), 'lib', 'yaml.mjs'));
  assert.deepEqual(vendorDrift(repo.dir), [
    { file: 'scripts/pipeline/lib/yaml.mjs', reason: 'missing' },
    { file: 'scripts/pipeline/lib/glob.mjs', reason: 'differs' },
  ]);
  // a plain directory (no .git anywhere): every file is simply missing
  const plain = realpathSync.native(mkdtempSync(join(tmpdir(), 'cp-vendor-plain-')));
  try {
    const d = vendorDrift(plain);
    assert.equal(d.length, ENTRIES.length + LIBS.length + 1);
    assert.ok(d.every((x) => x.reason === 'missing'));
  } finally {
    rmSync(plain, { recursive: true, force: true });
  }
});

// ---- workflow-contexts-unwired: the vendored check only protects a project whose CI runs it (warn only; never drift) ------------------

const UNWIRED = 'workflow-contexts-unwired';
const unwired = (res) => (res.output.warnings ?? []).filter((w) => w.startsWith(UNWIRED));
const WIRED = 'name: Verify\non: pull_request\njobs:\n  verify:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node scripts/pipeline/workflow-contexts.mjs\n';

test('vendor and vendor --check warn workflow-contexts-unwired when no workflow runs the check; exit codes are unchanged', async () => {
  const repo = createTmpRepo();
  repo.write('.github/workflows/ci.yml', 'name: CI\non: push\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node scripts/verify.mjs\n');
  const plain = await vendorInto(repo.dir);
  assert.equal(plain.exitCode, 0);
  assert.equal(unwired(plain).length, 1, JSON.stringify(plain.output.warnings));
  assert.match(unwired(plain)[0], /scripts\/pipeline\/workflow-contexts\.mjs/);
  const check = await vendorInto(repo.dir, ['--check']);
  assert.equal(check.exitCode, 0);
  assert.equal(check.output.ok, true);
  assert.equal(unwired(check).length, 1, JSON.stringify(check.output.warnings));
  assert.equal(check.output.drift, undefined, 'a warning is not drift');
  // also on the drift path
  rmSync(join(sp(repo.dir), 'smoke.mjs'));
  const drifted = await vendorInto(repo.dir, ['--check']);
  assert.equal(drifted.exitCode, 1);
  assert.equal(unwired(drifted).length, 1);
});

test('the unwired warning disappears when any workflow file (.yml or .yaml) runs the vendored check', async () => {
  for (const name of ['verify.yml', 'ci.yaml']) {
    const repo = createTmpRepo();
    repo.write(`.github/workflows/${name}`, WIRED);
    repo.write('.github/workflows/other.yml', 'name: Other\non: push\njobs: {}\n');
    const plain = await vendorInto(repo.dir);
    assert.equal(unwired(plain).length, 0, `${name}: ${JSON.stringify(plain.output.warnings)}`);
    const check = await vendorInto(repo.dir, ['--check']);
    assert.equal(check.exitCode, 0);
    assert.equal(unwired(check).length, 0, name);
  }
});

test('a workflow that only mentions a similar path does not count as wiring', async () => {
  const repo = createTmpRepo();
  repo.write('.github/workflows/ci.yml', 'name: CI\non: push\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: node scripts/pipeline/ci-guard.mjs\n      - run: node scripts/workflow-contexts.mjs\n');
  assert.equal(unwired(await vendorInto(repo.dir)).length, 1);
});

test('a missing or unreadable .github/workflows warns instead of crashing', async () => {
  const none = createTmpRepo();
  const r1 = await vendorInto(none.dir);
  assert.equal(r1.exitCode, 0);
  assert.equal(unwired(r1).length, 1, 'no workflows directory at all');
  assert.equal((await vendorInto(none.dir, ['--check'])).exitCode, 0);
  const odd = createTmpRepo();
  odd.write('.github/workflows', 'a file where the directory should be');
  const r2 = await vendorInto(odd.dir);
  assert.equal(r2.exitCode, 0);
  assert.equal(unwired(r2).length, 1, 'workflows path is not a directory');
  const r3 = await vendorInto(odd.dir, ['--check']);
  assert.equal(r3.exitCode, 0);
  assert.equal(unwired(r3).length, 1);
});

test('#443: the vendored config.mjs resolves its codex-model-id import in the project layout and validates review.codex_model (the vendored guard entry loads too)', async () => {
  const repo = createTmpRepo();
  const r = await vendorInto(repo.dir);
  assert.ok(r.output.files.includes('scripts/pipeline/lib/codex-model-id.mjs'), 'the model id shape ships to projects (the vendored config.mjs imports it)');
  assert.equal(readFileSync(join(sp(repo.dir), 'lib', 'codex-model-id.mjs'), 'utf8'), readFileSync(join(root, 'pipeline', 'lib', 'codex-model-id.mjs'), 'utf8'));
  const vendored = await import(pathToFileURL(join(sp(repo.dir), 'lib', 'config.mjs')).href);
  await import(pathToFileURL(join(sp(repo.dir), 'ci-guard.mjs')).href);
  const base = { version: 1, project: 'p', verify: { full: 'f', quick: 'q' } };
  const bad = vendored.validateConfig({ ...base, review: { codex_model: 'gpt 5' } });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes('review.codex_model must be a model id')), bad.errors.join('; '));
  const good = vendored.validateConfig({ ...base, review: { codex_model: 'gpt-6-astra' } });
  assert.equal(good.ok, true, good.errors.join('; '));
});
