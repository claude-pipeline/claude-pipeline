import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, symlinkSync, utimesSync, rmSync, statSync, lstatSync, linkSync, chmodSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { createTmpRepo } from './helpers/tmprepo.mjs';
import { tryAcquire, release } from '../pipeline/lib/locks.mjs';
import { archivePaths, archivePathsLocked, holdingLockName, listHolding, purgeHolding, purgeHoldingLocked, holdingRoot, removeWorktree as removeWorktreeReal, restoreLeftovers, QUARANTINE_DIR } from '../pipeline/lib/worktree-prune/act.mjs';

// removeWorktree scans the open Claude sessions of THIS machine unless told otherwise; these tests never read the real ones.
const noSessions = () => ({ available: false, reason: 'test' });
const removeWorktree = (opts) => removeWorktreeReal({ liveScan: noSessions, ...opts });

// Same fixture as test/worktree-prune-inspect.test.mjs: a repo with an origin, an ignore list and a .worktrees dir.
function world() {
  const repo = createTmpRepo();
  repo.write('a.txt', 'a\n'); repo.write('.gitignore', 'node_modules/\n.review/\n*.log\n.env*\nnotes.txt\n'); repo.commit('init');
  const origin = mkdtempSync(join(tmpdir(), 'origin-'));
  repo.git(['init', '--bare', '-q', origin]);
  repo.git(['remote', 'add', 'origin', origin]);
  repo.git(['push', '-q', 'origin', 'main']);
  mkdirSync(join(repo.dir, '.worktrees'));
  const add = (slug, branch) => { repo.git(['worktree', 'add', '-q', '-b', branch, join('.worktrees', slug), 'main']); return join(repo.dir, '.worktrees', slug); };
  return { repo, origin, add };
}
const noProcs = () => ({ platform: 'linux', procRoot: mkdtempSync(join(tmpdir(), 'p-')) });
const quarantineOf = (repo) => join(repo.dir, '.worktrees', QUARANTINE_DIR);

const day = 86400e3;
const T = Date.parse('2026-10-13T00:00:00Z');

test('holdingRoot sanitises the slug and honours the env override', () => {
  assert.equal(holdingRoot('acme/widgets', { PIPELINE_HOLDING_DIR: '/h' }), join('/h', 'acme_widgets'));
});

test('archive -> manifest -> list -> collision suffix', () => {
  const wt = mkdtempSync(join(tmpdir(), 'wt-')); const h = mkdtempSync(join(tmpdir(), 'hold-'));
  mkdirSync(join(wt, '.review')); writeFileSync(join(wt, '.review', 'state.json'), '{"a":1}');
  const r = archivePaths({ wtPath: wt, rels: ['.review/state.json'], holdingDir: h, slug: 'agent-x', pr: 9, nowMs: T });
  assert.equal(existsSync(join(wt, '.review', 'state.json')), false);
  const m = JSON.parse(readFileSync(join(r.batchDir, 'MANIFEST.json'), 'utf8'));
  assert.equal(m.items[0].original, join(wt, '.review', 'state.json'));
  assert.equal(m.items[0].archivedAt, '2026-10-13T00:00:00.000Z');
  assert.equal(readFileSync(m.items[0].stored, 'utf8'), '{"a":1}');
  mkdirSync(join(wt, '.review'), { recursive: true }); // archiving removed the emptied .review dir
  writeFileSync(join(wt, '.review', 'state.json'), '{"a":2}');
  const r2 = archivePaths({ wtPath: wt, rels: ['.review/state.json'], holdingDir: h, slug: 'agent-x', pr: 9, nowMs: T });
  assert.notEqual(r2.items[0].stored, m.items[0].stored);
  const l = listHolding(h);
  assert.equal(l.length, 1); assert.equal(l[0].items, 2); assert.match(l[0].restore[0], /^mkdir -p '.*' && mv '.*' '.*'$/);
});

test('purge: only batches whose every item is > 30 days old; bad/future timestamps keep', () => {
  const h = mkdtempSync(join(tmpdir(), 'hold-'));
  const mk = (name, archivedAt) => { mkdirSync(join(h, name)); writeFileSync(join(h, name, 'MANIFEST.json'), JSON.stringify({ version: 1, items: [{ original: '/x', stored: join(h, name, 'x'), size: 0, sha256: '', archivedAt }] })); };
  mk('2026-09-01', new Date(T - 40 * day).toISOString());
  mk('2026-10-01', new Date(T - 10 * day).toISOString());
  mk('bad', 'not a date');
  mk('future', new Date(T + day).toISOString());
  const r = purgeHolding(h, { nowMs: T });
  assert.deepEqual(r.purged, ['2026-09-01']);
  assert.deepEqual(r.kept.map((k) => k.batch).sort(), ['2026-10-01', 'bad', 'future']);
  assert.equal(existsSync(join(h, '2026-09-01')), false);
});

test('archive: records size + sha256, handles nested rels, prunes emptied dirs but never the worktree root', () => {
  const wt = mkdtempSync(join(tmpdir(), 'wt-')); const h = mkdtempSync(join(tmpdir(), 'hold-'));
  mkdirSync(join(wt, 'a', 'b'), { recursive: true });
  writeFileSync(join(wt, 'a', 'b', 'one.txt'), 'hello'); writeFileSync(join(wt, 'a', 'keep.txt'), 'k');
  const r = archivePaths({ wtPath: wt, rels: ['a/b/one.txt'], holdingDir: h, slug: 's', pr: null, nowMs: T });
  assert.equal(r.items[0].size, 5);
  assert.equal(r.items[0].sha256, '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
  assert.equal(r.items[0].slug, 's'); assert.equal(r.items[0].pr, null);
  assert.equal(r.items[0].stored, join(r.batchDir, 's', 'a', 'b', 'one.txt'));
  assert.equal(existsSync(join(wt, 'a', 'b')), false, 'emptied dir removed');
  assert.equal(existsSync(join(wt, 'a', 'keep.txt')), true, 'non-empty parent stays');
  const only = mkdtempSync(join(tmpdir(), 'wt-'));
  writeFileSync(join(only, 'x.txt'), 'x');
  archivePaths({ wtPath: only, rels: ['x.txt'], holdingDir: h, slug: 's2', pr: 1, nowMs: T });
  assert.equal(existsSync(only), true, 'worktree root is never removed');
});

test('archive: a second archive the same day appends to the manifest; a rel escaping the worktree is refused', () => {
  const wt = mkdtempSync(join(tmpdir(), 'wt-')); const h = mkdtempSync(join(tmpdir(), 'hold-'));
  writeFileSync(join(wt, 'a.txt'), 'a'); writeFileSync(join(wt, 'b.txt'), 'b');
  const r1 = archivePaths({ wtPath: wt, rels: ['a.txt'], holdingDir: h, slug: 's1', pr: 1, nowMs: T });
  const r2 = archivePaths({ wtPath: wt, rels: ['b.txt'], holdingDir: h, slug: 's2', pr: 2, nowMs: T + 1000 });
  assert.equal(r1.batchDir, r2.batchDir);
  const m = JSON.parse(readFileSync(join(r1.batchDir, 'MANIFEST.json'), 'utf8'));
  assert.deepEqual(m.items.map((i) => i.slug), ['s1', 's2']);
  assert.deepEqual(readdirSync(r1.batchDir).sort(), ['MANIFEST.json', 's1', 's2'], 'no temp file left behind');
  assert.throws(() => archivePaths({ wtPath: wt, rels: ['../evil.txt'], holdingDir: h, slug: 's3', pr: 3, nowMs: T }), /outside/);
});

test('archive: an unparseable same-day manifest is set aside (first free .corrupt-<n>), never overwritten; purge keeps that batch', () => {
  const wt = mkdtempSync(join(tmpdir(), 'wt-')); const h = mkdtempSync(join(tmpdir(), 'hold-'));
  const batch = join(h, '2026-10-13'); mkdirSync(batch);
  writeFileSync(join(batch, 'MANIFEST.json'), '{nope');
  writeFileSync(join(wt, 'a.txt'), 'a'); writeFileSync(join(wt, 'b.txt'), 'b');
  archivePaths({ wtPath: wt, rels: ['a.txt'], holdingDir: h, slug: 's1', pr: 1, nowMs: T });
  assert.equal(readFileSync(join(batch, 'MANIFEST.json.corrupt-1'), 'utf8'), '{nope');
  assert.deepEqual(JSON.parse(readFileSync(join(batch, 'MANIFEST.json'), 'utf8')).items.map((i) => i.slug), ['s1']);
  writeFileSync(join(batch, 'MANIFEST.json'), '{"items": "not a list"}');
  archivePaths({ wtPath: wt, rels: ['b.txt'], holdingDir: h, slug: 's2', pr: 2, nowMs: T });
  assert.equal(readFileSync(join(batch, 'MANIFEST.json.corrupt-1'), 'utf8'), '{nope');
  assert.equal(readFileSync(join(batch, 'MANIFEST.json.corrupt-2'), 'utf8'), '{"items": "not a list"}');
  assert.deepEqual(JSON.parse(readFileSync(join(batch, 'MANIFEST.json'), 'utf8')).items.map((i) => i.slug), ['s2']);
  const r = purgeHolding(h, { nowMs: T + 90 * day });
  assert.deepEqual(r.purged, []);
  assert.match(r.kept.find((k) => k.batch === '2026-10-13').reason, /MANIFEST\.json\.corrupt-1/);
});

test('purgeHoldingLocked: holding lock held elsewhere => nothing deleted and reported busy; once released the old batch goes', async () => {
  const h = mkdtempSync(join(tmpdir(), 'hold-')); const lockDir = mkdtempSync(join(tmpdir(), 'locks-'));
  const batch = join(h, '2026-09-01'); mkdirSync(batch);
  writeFileSync(join(batch, 'MANIFEST.json'), JSON.stringify({ version: 1, items: [{ original: '/x', stored: join(batch, 'x'), size: 0, sha256: '', archivedAt: new Date(T - 40 * day).toISOString() }] }));
  const held = tryAcquire(holdingLockName(h), { dir: lockDir });
  assert.ok(held.acquired);
  try {
    const r = await purgeHoldingLocked(h, { nowMs: T, lockDir, lockWaitMs: 150 });
    assert.deepEqual(r.purged, []);
    assert.match(r.skipped, /holding folder.*busy|lock/i);
    assert.equal(existsSync(batch), true);
  } finally {
    release(held.lock);
  }
  const r2 = await purgeHoldingLocked(h, { nowMs: T, lockDir, lockWaitMs: 2000 });
  assert.deepEqual(r2.purged, ['2026-09-01']);
  assert.equal(r2.skipped, undefined);
  assert.equal(existsSync(batch), false);
});

test('list: restore commands quote paths with spaces; an unreadable manifest still lists', () => {
  const wt = mkdtempSync(join(tmpdir(), 'wt dir-')); const h = mkdtempSync(join(tmpdir(), 'hold-'));
  writeFileSync(join(wt, 'my file.txt'), 'abc');
  archivePaths({ wtPath: wt, rels: ['my file.txt'], holdingDir: h, slug: 's', pr: 4, nowMs: T });
  mkdirSync(join(h, 'broken')); writeFileSync(join(h, 'broken', 'MANIFEST.json'), '{nope');
  const l = listHolding(h);
  const good = l.find((b) => b.batch === '2026-10-13');
  assert.equal(good.bytes, 3); assert.equal(good.archivedAt, '2026-10-13T00:00:00.000Z');
  assert.match(good.restore[0], /^mkdir -p '.* dir-[^']*' && mv '.*my file\.txt' '.* dir-.*my file\.txt'$/);
  const bad = l.find((b) => b.batch === 'broken');
  assert.equal(bad.items, 0); assert.deepEqual(bad.restore, []);
  assert.deepEqual(listHolding(join(h, 'does-not-exist')), []);
});

test('purge: a batch with a missing or unparseable manifest is kept; one young item keeps the whole batch; nothing outside holdingDir is touched', () => {
  const base = mkdtempSync(join(tmpdir(), 'base-'));
  const h = join(base, 'hold'); mkdirSync(h);
  const outside = join(base, 'outside'); mkdirSync(outside); writeFileSync(join(outside, 'precious.txt'), 'p');
  mkdirSync(join(h, 'nomanifest')); writeFileSync(join(h, 'nomanifest', 'f'), 'f');
  mkdirSync(join(h, 'garbled')); writeFileSync(join(h, 'garbled', 'MANIFEST.json'), 'not json');
  mkdirSync(join(h, 'mixed'));
  writeFileSync(join(h, 'mixed', 'MANIFEST.json'), JSON.stringify({ version: 1, items: [
    { original: '/x', stored: join(outside, 'precious.txt'), archivedAt: new Date(T - 90 * day).toISOString() },
    { original: '/y', stored: '/y', archivedAt: new Date(T - 1 * day).toISOString() }] }));
  mkdirSync(join(h, 'old'));
  writeFileSync(join(h, 'old', 'MANIFEST.json'), JSON.stringify({ version: 1, items: [
    { original: '/x', stored: join(outside, 'precious.txt'), archivedAt: new Date(T - 90 * day).toISOString() }] }));
  writeFileSync(join(h, 'stray-file.txt'), 's');
  const r = purgeHolding(h, { nowMs: T });
  assert.deepEqual(r.purged, ['old']);
  assert.equal(r.kept.find((k) => k.batch === 'nomanifest').reason, 'no readable manifest');
  assert.equal(r.kept.find((k) => k.batch === 'garbled').reason, 'no readable manifest');
  assert.ok(r.kept.find((k) => k.batch === 'mixed'));
  assert.equal(readFileSync(join(outside, 'precious.txt'), 'utf8'), 'p');
  assert.equal(existsSync(join(h, 'stray-file.txt')), true);
  assert.deepEqual(purgeHolding(join(base, 'missing'), { nowMs: T }), { purged: [], kept: [] });
});

test('archive: a symlinked directory on the way to the file is refused and the outside file survives', { skip: process.platform === 'win32' && 'symlinks need privileges on Windows CI' }, () => {
  const wt = mkdtempSync(join(tmpdir(), 'wt-')); const h = mkdtempSync(join(tmpdir(), 'hold-'));
  const outside = mkdtempSync(join(tmpdir(), 'outside-')); writeFileSync(join(outside, 'x'), 'precious');
  symlinkSync(outside, join(wt, '.review'));
  assert.throws(() => archivePaths({ wtPath: wt, rels: ['.review/x'], holdingDir: h, slug: 's', pr: 1, nowMs: T }), /symlink in path/);
  assert.equal(readFileSync(join(outside, 'x'), 'utf8'), 'precious');
  assert.deepEqual(readdirSync(h), [], 'nothing was written to holding');
});

test('archive: a symlinked file, or a symlinked batch/slug dir on the holding side, is refused', { skip: process.platform === 'win32' && 'symlinks need privileges on Windows CI' }, () => {
  const wt = mkdtempSync(join(tmpdir(), 'wt-')); const h = mkdtempSync(join(tmpdir(), 'hold-'));
  const outside = mkdtempSync(join(tmpdir(), 'outside-')); writeFileSync(join(outside, 'secret'), 's');
  symlinkSync(join(outside, 'secret'), join(wt, 'x.log'));
  assert.throws(() => archivePaths({ wtPath: wt, rels: ['x.log'], holdingDir: h, slug: 's', pr: 1, nowMs: T }), /symlink in path/);
  writeFileSync(join(wt, 'y.log'), 'y');
  const elsewhere = mkdtempSync(join(tmpdir(), 'elsewhere-'));
  symlinkSync(elsewhere, join(h, '2026-10-13'));
  assert.throws(() => archivePaths({ wtPath: wt, rels: ['y.log'], holdingDir: h, slug: 's', pr: 1, nowMs: T }), /symlink in path/);
  assert.deepEqual(readdirSync(elsewhere), []);
  const h2 = mkdtempSync(join(tmpdir(), 'hold-'));
  mkdirSync(join(h2, '2026-10-13')); symlinkSync(elsewhere, join(h2, '2026-10-13', 's'));
  assert.throws(() => archivePaths({ wtPath: wt, rels: ['y.log'], holdingDir: h2, slug: 's', pr: 1, nowMs: T }), /symlink in path/);
  assert.deepEqual(readdirSync(elsewhere), []);
  assert.equal(readFileSync(join(wt, 'y.log'), 'utf8'), 'y', 'a refused archive leaves the file where it was');
});

test('removeWorktree: eligible tree is archived, cleaned and removed; branch kept', async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  mkdirSync(join(wt, 'node_modules', 'p', 'empty'), { recursive: true }); writeFileSync(join(wt, 'node_modules', 'i.js'), '');
  writeFileSync(join(wt, 'node_modules', 'p', 'j.js'), '');
  mkdirSync(join(wt, '.review')); writeFileSync(join(wt, '.review', 's.json'), '{}');
  const h = mkdtempSync(join(tmpdir(), 'hold-'));
  // runStartMs in the future: the files above were written "before the run" even if the clock has not ticked since
  const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: ['node_modules/'], archive: ['.review/'] }, pr: 9, holdingDir: h, runId: 'r1', runStartMs: Date.now() + 5000, settleMs: 0, procOpts: noProcs() });
  assert.equal(r.removed, true);
  assert.deepEqual(r.deleted.sort(), ['node_modules/i.js', 'node_modules/p/j.js']);
  assert.equal(r.archived.length, 1);
  assert.equal(existsSync(wt), false);
  assert.deepEqual(readdirSync(quarantineOf(repo)), [], 'nothing left in quarantine');
  assert.match(repo.git(['branch', '--list', 'agent/x']), /agent\/x/);
  assert.doesNotMatch(repo.git(['worktree', 'list', '--porcelain']), /agent-x/);
  assert.equal(listHolding(h)[0].items, 1);
});

test('removeWorktree: a real run start (runStartMs = now) lets a clean tree with old files go', async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  mkdirSync(join(wt, 'node_modules')); writeFileSync(join(wt, 'node_modules', 'i.js'), '');
  const old = new Date(Date.now() - 86400e3);
  for (const f of ['a.txt', '.gitignore', join('node_modules', 'i.js')]) utimesSync(join(wt, f), old, old);
  const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: ['node_modules/'], archive: [] }, pr: 9, holdingDir: mkdtempSync(join(tmpdir(), 'h-')), runId: 'r1b', runStartMs: Date.now(), settleMs: 0, procOpts: noProcs() });
  assert.equal(r.removed, true, r.reason);
  assert.equal(existsSync(wt), false);
});

for (const [label, file, content] of [['untracked', 'new.ts', 'draft'], ['ignored', '.env.local', 'SECRET=1']]) {
  test(`removeWorktree: an ${label} file written after archive/delete, just before remove => moved back, archive reported`, async () => {
    const { repo, add } = world();
    const wt = add('agent-x', 'agent/x');
    mkdirSync(join(wt, '.review')); writeFileSync(join(wt, '.review', 's.json'), '{}');
    const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: ['.review/'] }, pr: 9, holdingDir: mkdtempSync(join(tmpdir(), 'h-')), runId: 'rb', runStartMs: Date.now() + 5000, settleMs: 0,
      procOpts: noProcs(), hooks: { beforeRemove: (q) => writeFileSync(join(q, file), content) } });
    assert.deepEqual([r.removed, r.restored], [false, true]);
    assert.equal(r.reason, `write detected during removal (${file})`);
    assert.equal(readFileSync(join(wt, file), 'utf8'), content);
    assert.equal(r.archived.length, 1, 'the report still says what went to holding');
  });
}

test('removeWorktree: an evidence file written just before remove => moved back with it intact (never deleted unarchived)', async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  mkdirSync(join(wt, '.review')); writeFileSync(join(wt, '.review', 's.json'), '{}');
  const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: ['.review/'] }, pr: 9, holdingDir: mkdtempSync(join(tmpdir(), 'h-')), runId: 'rl', runStartMs: Date.now() + 5000, settleMs: 0,
    procOpts: noProcs(), hooks: { beforeRemove: (q) => { mkdirSync(join(q, '.review'), { recursive: true }); writeFileSync(join(q, '.review', 'late.json'), '{"late":1}'); } } });
  assert.deepEqual([r.removed, r.restored], [false, true]);
  assert.equal(r.reason, 'write detected during removal (.review/late.json)');
  assert.equal(readFileSync(join(wt, '.review', 'late.json'), 'utf8'), '{"late":1}');
});

test('removeWorktree: the manifest records each file at its original worktree path, not in the quarantine', async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  mkdirSync(join(wt, '.review')); writeFileSync(join(wt, '.review', 's.json'), '{"s":1}');
  const h = mkdtempSync(join(tmpdir(), 'hold-'));
  const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: ['.review/'] }, pr: 9, holdingDir: h, runId: 'ro', runStartMs: Date.now() + 5000, settleMs: 0, procOpts: noProcs() });
  assert.equal(r.removed, true, r.reason);
  assert.equal(r.archived[0].original, join(wt, '.review', 's.json'));
  assert.doesNotMatch(r.archived[0].original, /\.prune-quarantine/);
  const [batch] = listHolding(h);
  assert.equal(batch.restore[0], `mkdir -p '${join(wt, '.review')}' && mv '${r.archived[0].stored}' '${join(wt, '.review', 's.json')}'`);
});

test('removeWorktree: git refusing the remove => moved back intact (restored), archive reported', async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  mkdirSync(join(wt, '.review')); writeFileSync(join(wt, '.review', 's.json'), '{}');
  const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: ['.review/'] }, pr: 9, holdingDir: mkdtempSync(join(tmpdir(), 'h-')), runId: 'rg', runStartMs: Date.now() + 5000, settleMs: 0,
    procOpts: noProcs(), hooks: { beforeGitRemove: (q) => writeFileSync(join(q, 'late.ts'), 'late') } }); // after the last look: only git sees it
  assert.deepEqual([r.removed, r.restored], [false, true]);
  assert.match(r.reason, /^git refused removal: /);
  assert.equal(readFileSync(join(wt, 'late.ts'), 'utf8'), 'late');
  assert.equal(r.archived.length, 1);
});

test('removeWorktree: git refusing the remove AND the move back => left in quarantine, reason says where', async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  let q;
  const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: [] }, pr: 9, holdingDir: mkdtempSync(join(tmpdir(), 'h-')), runId: 'rl', runStartMs: Date.now() + 5000, settleMs: 0,
    procOpts: noProcs(), hooks: { beforeGitRemove: (p) => { q = p; repo.git(['worktree', 'lock', '--reason', 'owner', p]); } } }); // a lock blocks remove and move
  assert.deepEqual([r.removed, r.restored], [false, false]);
  assert.match(r.reason, /^git refused removal: .*; it is at /);
  assert.ok(r.reason.endsWith(`it is at ${q}`));
  assert.equal(existsSync(join(q, 'a.txt')), true);
  assert.deepEqual(r.archived, []);
});

test('removeWorktree: a file written after the move => moved back intact, kept', async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: [] }, pr: 9, holdingDir: mkdtempSync(join(tmpdir(), 'h-')), runId: 'r2', runStartMs: Date.now(), settleMs: 0,
    procOpts: noProcs(),
    hooks: { afterMove: (q) => writeFileSync(join(q, '.env.local'), 'SECRET=1') } });
  assert.deepEqual([r.removed, r.restored], [false, true]);
  assert.match(r.reason, /write detected during removal \(\.env\.local\)/);
  assert.equal(readFileSync(join(wt, '.env.local'), 'utf8'), 'SECRET=1');
  assert.match(repo.git(['worktree', 'list', '--porcelain']), /agent-x\n/);
});

test('removeWorktree: a recent write that matches no pattern (but is not a blocker kind) still moves it back', async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  mkdirSync(join(wt, 'node_modules'));
  const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: ['node_modules/'], archive: ['*.log'] }, pr: 9, holdingDir: mkdtempSync(join(tmpdir(), 'h-')), runId: 'r2b', runStartMs: Date.now() + 5000, settleMs: 0,
    procOpts: noProcs(),
    // same content, so git status may see no change; the mtime (pinned after runStartMs, no clock-granularity race) does
    hooks: { afterMove: (q) => { writeFileSync(join(q, 'a.txt'), 'a\n'); const later = new Date(Date.now() + 60e3); utimesSync(join(q, 'a.txt'), later, later); } } });
  assert.deepEqual([r.removed, r.restored], [false, true]);
  assert.match(r.reason, /write detected during removal \(a\.txt\)/);
  assert.equal(existsSync(wt), true);
});

test('removeWorktree: an absolute-path write after the move fails loudly (ENOENT)', async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  let err;
  await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: [] }, pr: 9, holdingDir: mkdtempSync(join(tmpdir(), 'h-')), runId: 'r3', runStartMs: Date.now(), settleMs: 0,
    procOpts: noProcs(),
    hooks: { afterMove: () => { try { writeFileSync(join(wt, 'HANDOFF.md'), 'x'); } catch (e) { err = e; } } } });
  assert.equal(err?.code, 'ENOENT');
});

test('removeWorktree: a git refusal to move changes nothing', async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  repo.git(['worktree', 'lock', '--reason', 'owner', wt]);
  const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: [] }, pr: 9, holdingDir: mkdtempSync(join(tmpdir(), 'h-')), runId: 'r4', runStartMs: Date.now() + 5000, settleMs: 0, procOpts: noProcs() });
  assert.deepEqual([r.removed, r.restored], [false, false]);
  assert.match(r.reason, /^move refused: /);
  assert.equal(existsSync(join(wt, 'a.txt')), true);
});

test('removeWorktree: process inspection unavailable => moved back, kept', async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: [] }, pr: 9, holdingDir: mkdtempSync(join(tmpdir(), 'h-')), runId: 'r5', runStartMs: Date.now() + 5000, settleMs: 0, procOpts: { platform: 'win32' } });
  assert.deepEqual([r.removed, r.restored, r.reason], [false, true, 'in use during removal']);
  assert.equal(existsSync(join(wt, 'a.txt')), true);
});

test('removeWorktree: a process whose cwd is inside the quarantine => moved back, kept', { skip: process.platform === 'win32' && 'symlinks need privileges on Windows CI' }, async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  const proc = mkdtempSync(join(tmpdir(), 'proc-'));
  const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: [] }, pr: 9, holdingDir: mkdtempSync(join(tmpdir(), 'h-')), runId: 'r6', runStartMs: Date.now() + 5000, settleMs: 0,
    procOpts: { platform: 'linux', procRoot: proc },
    hooks: { afterMove: (q) => { mkdirSync(join(proc, '4242', 'fd'), { recursive: true }); symlinkSync(q, join(proc, '4242', 'cwd')); } } });
  assert.deepEqual([r.removed, r.restored, r.reason], [false, true, 'in use during removal']);
  assert.equal(existsSync(join(wt, 'a.txt')), true);
});

test('removeWorktree: an archive-matched symlink is a blocker (symlink in path); nothing outside is touched', { skip: process.platform === 'win32' && 'symlinks need privileges on Windows CI' }, async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  const outside = mkdtempSync(join(tmpdir(), 'outside-')); writeFileSync(join(outside, 'secret'), 'keep me');
  symlinkSync(join(outside, 'secret'), join(wt, 'x.log'));
  const h = mkdtempSync(join(tmpdir(), 'h-'));
  const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: ['*.log'] }, pr: 9, holdingDir: h, runId: 'r7', runStartMs: Date.now() + 5000, settleMs: 0, procOpts: noProcs() });
  assert.deepEqual([r.removed, r.restored], [false, true]);
  assert.match(r.reason, /^symlink in path \(x\.log\)/);
  assert.equal(readFileSync(join(outside, 'secret'), 'utf8'), 'keep me');
  assert.deepEqual(readdirSync(h), []);
});

test('removeWorktree: a runId with a dot is refused before anything moves', async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  await assert.rejects(removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: [] }, pr: 9, holdingDir: mkdtempSync(join(tmpdir(), 'h-')), runId: 'a.b', runStartMs: Date.now(), settleMs: 0, procOpts: noProcs() }), /runId/);
  assert.equal(existsSync(wt), true);
});

test('restoreLeftovers: a quarantine left by a killed run goes back to its original path', () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  const q = join(quarantineOf(repo), 'agent-x.dead');
  mkdirSync(quarantineOf(repo));
  repo.git(['worktree', 'move', wt, q]);
  const r = restoreLeftovers(repo.dir, '.worktrees');
  assert.deepEqual(r.map((x) => x.restored), [true]);
  assert.deepEqual([r[0].from, r[0].to], [q, wt]);
  assert.equal(existsSync(wt), true);
});

// A run killed while an env file sat under its parked name must not hand the tree back without the env file's name.
test('restoreLeftovers: an env file left under its parked name gets its name back, and never replaces a file that is there', () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  const q = join(quarantineOf(repo), 'agent-x.dead1');
  mkdirSync(quarantineOf(repo));
  repo.git(['worktree', 'move', wt, q]);
  writeFileSync(join(q, '.prune-held-dead1-.env.local'), 'SECRET=1\n');
  writeFileSync(join(q, '.env'), 'NEW\n'); writeFileSync(join(q, '.prune-held-dead1-.env'), 'OLD\n');
  assert.deepEqual(restoreLeftovers(repo.dir, '.worktrees').map((x) => x.restored), [true]);
  assert.equal(readFileSync(join(wt, '.env.local'), 'utf8'), 'SECRET=1\n');
  assert.equal(readFileSync(join(wt, '.env'), 'utf8'), 'NEW\n');
  assert.equal(readFileSync(join(wt, '.prune-held-dead1-.env'), 'utf8'), 'OLD\n', 'kept next to the new file');
});

test('restoreLeftovers: dotted slug splits on the last dot; taken target and plain dirs are reported, not touched', () => {
  const { repo, add } = world();
  const dotted = add('ops.v2', 'ops/v2');
  const taken = add('agent-y', 'agent/y');
  mkdirSync(quarantineOf(repo));
  repo.git(['worktree', 'move', dotted, join(quarantineOf(repo), 'ops.v2.run1')]);
  repo.git(['worktree', 'add', '-q', '-b', 'agent/y2', join(quarantineOf(repo), 'agent-y.run2'), 'main']); // its slug's path is occupied
  mkdirSync(join(quarantineOf(repo), 'gone.run3')); writeFileSync(join(quarantineOf(repo), 'gone.run3', 'left.txt'), 'l');
  mkdirSync(join(quarantineOf(repo), 'nodot'));
  const r = Object.fromEntries(restoreLeftovers(repo.dir, '.worktrees').map((x) => [x.from.slice(x.from.lastIndexOf(QUARANTINE_DIR) + QUARANTINE_DIR.length + 1), x]));
  assert.equal(r['ops.v2.run1'].restored, true);
  assert.equal(existsSync(join(dotted, 'a.txt')), true);
  assert.deepEqual([r['agent-y.run2'].restored, r['agent-y.run2'].reason], [false, 'original path is taken']);
  assert.equal(existsSync(join(taken, 'a.txt')), true);
  assert.deepEqual([r['gone.run3'].restored, r['gone.run3'].reason], [false, 'not a worktree any more — inspect by hand']);
  assert.equal(existsSync(join(quarantineOf(repo), 'gone.run3', 'left.txt')), true);
  assert.equal(r.nodot.restored, false);
  assert.deepEqual(restoreLeftovers(mkdtempSync(join(tmpdir(), 'empty-')), '.worktrees'), [], 'no quarantine dir => nothing to do');
});

// --- #63: two clones of one repo share one holding folder under different run locks ---------------------------------
const childScript = join(dirname(fileURLToPath(import.meta.url)), 'helpers', 'prune-archive-child.mjs');
const runChild = (args) => {
  const p = spawn(process.execPath, [childScript, JSON.stringify(args)], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  const done = new Promise((resolve) => p.on('exit', (code) => resolve({ code, err })));
  return { done, exited: () => p.exitCode !== null };
};
const waitFor = async (cond, ms = 10_000) => {
  const until = Date.now() + ms;
  while (!cond() && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
  assert.ok(cond(), 'timed out waiting');
};

test('archive: two clones archiving the same name into one holding folder at once keep both archives and both manifest entries', async () => {
  const h = mkdtempSync(join(tmpdir(), 'hold-')); const lockDir = mkdtempSync(join(tmpdir(), 'locks-')); const sync = mkdtempSync(join(tmpdir(), 'sync-'));
  const mk = (content) => { const wt = mkdtempSync(join(tmpdir(), 'wt-')); mkdirSync(join(wt, '.review')); writeFileSync(join(wt, '.review', 'state.json'), content); return wt; };
  const common = { rels: ['.review/state.json'], holdingDir: h, slug: 'agent-x', nowMs: T, lockDir, lockWaitMs: 20_000 };
  const a = runChild({ ...common, wtPath: mk('from-A'), readyFile: join(sync, 'ready'), goFile: join(sync, 'go') });
  await waitFor(() => existsSync(join(sync, 'ready'))); // A has picked its name and not yet moved the file
  const b = runChild({ ...common, wtPath: mk('from-B') });
  await waitFor(() => b.exited(), 1500).catch(() => {}); // unlocked, B finishes at once; locked, B must wait for A
  writeFileSync(join(sync, 'go'), 'go');
  const [ra, rb] = await Promise.all([a.done, b.done]);
  assert.equal(ra.code, 0, ra.err); assert.equal(rb.code, 0, rb.err);
  const l = listHolding(h);
  assert.equal(l.length, 1); assert.equal(l[0].items, 2, 'both manifest entries survive');
  const m = JSON.parse(readFileSync(join(h, l[0].batch, 'MANIFEST.json'), 'utf8'));
  assert.deepEqual(m.items.map((i) => readFileSync(i.stored, 'utf8')).sort(), ['from-A', 'from-B']);
  assert.equal(new Set(m.items.map((i) => i.stored)).size, 2);
});

test('archive: a destination that appears after the name was picked is never overwritten', () => {
  const wt = mkdtempSync(join(tmpdir(), 'wt-')); const h = mkdtempSync(join(tmpdir(), 'hold-'));
  writeFileSync(join(wt, 'a.txt'), 'new');
  let planted = false;
  const r = archivePaths({
    wtPath: wt, rels: ['a.txt'], holdingDir: h, slug: 's', pr: 1, nowMs: T,
    hooks: { afterPick: (stored) => { if (!planted) { planted = true; writeFileSync(stored, 'someone else got here first'); } } },
  });
  const first = r.items[0].stored.replace(/\.\d+$/, '');
  assert.equal(readFileSync(first, 'utf8'), 'someone else got here first');
  assert.notEqual(r.items[0].stored, first);
  assert.equal(readFileSync(r.items[0].stored, 'utf8'), 'new');
});

test('removeWorktree: the holding folder lock cannot be had in time => nothing archived, moved back intact, kept with a reason', async () => {
  const { repo, add } = world(); const wt = add('agent-x', 'agent/x');
  mkdirSync(join(wt, '.review')); writeFileSync(join(wt, '.review', 'state.json'), '{"keep":1}');
  const h = mkdtempSync(join(tmpdir(), 'h-')); const lockDir = mkdtempSync(join(tmpdir(), 'locks-'));
  const held = tryAcquire(holdingLockName(h), { dir: lockDir });
  assert.ok(held.acquired);
  try {
    const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: ['.review/'] }, pr: 9, holdingDir: h, lockDir, lockWaitMs: 150, runId: 'rlock', runStartMs: Date.now() + 5000, settleMs: 0, procOpts: noProcs() });
    assert.equal(r.removed, false);
    assert.equal(r.restored, true);
    assert.match(r.reason, /holding folder.*lock/i);
    assert.equal(readFileSync(join(wt, '.review', 'state.json'), 'utf8'), '{"keep":1}');
    assert.deepEqual(listHolding(h), []);
  } finally {
    release(held.lock);
  }
});

test('removeWorktree: the holding folder lock is released afterwards (a second removal into the same folder works)', async () => {
  const { repo, add } = world(); const h = mkdtempSync(join(tmpdir(), 'h-')); const lockDir = mkdtempSync(join(tmpdir(), 'locks-'));
  for (const [i, slug] of ['agent-x', 'agent-y'].entries()) {
    const wt = add(slug, `agent/${slug}`);
    mkdirSync(join(wt, '.review')); writeFileSync(join(wt, '.review', 'state.json'), `{"n":${i}}`);
    const r = await removeWorktree({ root: repo.dir, wt: { slug, path: wt }, cfg: { delete: [], archive: ['.review/'] }, pr: 9, holdingDir: h, lockDir, lockWaitMs: 2000, runId: `rr${i}`, runStartMs: Date.now() + 5000, settleMs: 0, procOpts: noProcs() });
    assert.equal(r.removed, true, r.reason);
  }
  assert.equal(listHolding(h)[0].items, 2);
});

test('holdingLockName: a symlink alias of the holding folder names the same lock', { skip: process.platform === 'win32' }, () => {
  const base = mkdtempSync(join(tmpdir(), 'hl-'));
  const real = join(base, 'holding'); mkdirSync(real);
  const alias = join(base, 'alias'); symlinkSync(real, alias);
  assert.equal(holdingLockName(alias), holdingLockName(real));
});

test('holdingLockName: a holding folder not created yet, under a symlinked parent, names the same lock as under the real parent', { skip: process.platform === 'win32' }, () => {
  const base = mkdtempSync(join(tmpdir(), 'hl-'));
  const realParent = join(base, 'parent'); mkdirSync(realParent);
  const aliasParent = join(base, 'parent-alias'); symlinkSync(realParent, aliasParent);
  assert.equal(holdingLockName(join(aliasParent, 'not', 'yet')), holdingLockName(join(realParent, 'not', 'yet')));
  assert.notEqual(holdingLockName(join(realParent, 'a')), holdingLockName(join(realParent, 'b')));
});

// An env copy goes with the worktree (never to holding); an env file changed after the check must come back untouched.
test('removeWorktree: an identical root env copy is deleted with the worktree and never archived', async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  writeFileSync(join(wt, '.env.local'), 'SECRET=1\n'); writeFileSync(join(repo.dir, '.env.local'), 'SECRET=1\n');
  const h = mkdtempSync(join(tmpdir(), 'hold-'));
  const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: ['.review/'] }, pr: 9, holdingDir: h, runId: 'e1', runStartMs: Date.now() + 5000, settleMs: 0, procOpts: noProcs(), envDirs: [repo.dir] });
  assert.equal(r.removed, true, r.reason);
  assert.deepEqual(r.deleted, ['.env.local']);
  assert.equal(existsSync(wt), false);
  assert.deepEqual(listHolding(h), [], 'a secret copy is not archived');
});

test('removeWorktree: an env file changed after the copy check (same mtime window) => moved back with the new content intact', async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  writeFileSync(join(wt, '.env.local'), 'SECRET=1\n'); writeFileSync(join(repo.dir, '.env.local'), 'SECRET=1\n');
  const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: [] }, pr: 9, holdingDir: mkdtempSync(join(tmpdir(), 'h-')), runId: 'e2', runStartMs: Date.now() + 5000, settleMs: 0,
    procOpts: noProcs(), envDirs: [repo.dir], hooks: { afterMove: (q) => writeFileSync(join(q, '.env.local'), 'SECRET=2 (new)\n') } }); // mtime stays before runStartMs: only the byte compare can see it
  assert.deepEqual([r.removed, r.restored], [false, true]);
  assert.match(r.reason, /write detected during removal \(\.env\.local\)/);
  assert.equal(readFileSync(join(wt, '.env.local'), 'utf8'), 'SECRET=2 (new)\n');
});

// The env copy is the only copy of nothing while it is identical, but it must not be unlinked before the last point the tree can
// still be moved back (a worktree reported as kept must keep it), and it is compared again there (the main one may have rotated).
test('removeWorktree: a worktree moved back at the last check keeps its identical env copy; a main-checkout env that changed by then keeps the tree too', async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  writeFileSync(join(wt, '.env.local'), 'SECRET=1\n'); writeFileSync(join(repo.dir, '.env.local'), 'SECRET=1\n');
  const args = (runId, hooks) => ({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: [] }, pr: 9, holdingDir: mkdtempSync(join(tmpdir(), 'h-')), runId, runStartMs: Date.now() + 5000, settleMs: 0, procOpts: noProcs(), envDirs: [repo.dir], hooks });
  const late = await removeWorktree(args('e3', { beforeRemove: (q) => writeFileSync(join(q, 'new.txt'), 'x') })); // a new untracked file after the cache cleanup
  assert.deepEqual([late.removed, late.restored], [false, true]);
  assert.equal(readFileSync(join(wt, '.env.local'), 'utf8'), 'SECRET=1\n', 'the kept worktree still has its env file');
  rmSync(join(wt, 'new.txt'));
  const rotated = await removeWorktree(args('e4', { beforeRemove: () => writeFileSync(join(repo.dir, '.env.local'), 'SECRET=2\n') })); // the main copy rotates while cleanup waits
  assert.deepEqual([rotated.removed, rotated.restored], [false, true]);
  assert.match(rotated.reason, /write detected during removal \(\.env\.local\)/);
  assert.equal(readFileSync(join(wt, '.env.local'), 'utf8'), 'SECRET=1\n', 'the old settings are still in the kept worktree');
});

// The main file can rotate in the gap between the last compare and `git worktree remove`: the tree's copy is then the last one
// of the old value, so it is parked in holding before git deletes the tree, and kept there when the main file no longer matches.
test('removeWorktree: the main env rotating just before git removes the tree => the old copy survives in holding and is named in keptEnv', async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  writeFileSync(join(wt, '.env.local'), 'SECRET=1\n'); writeFileSync(join(repo.dir, '.env.local'), 'SECRET=1\n');
  const h = mkdtempSync(join(tmpdir(), 'h-'));
  const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: [] }, pr: 9, holdingDir: h, runId: 'e6', runStartMs: Date.now() + 5000, settleMs: 0,
    procOpts: noProcs(), envDirs: [repo.dir], hooks: { beforeGitRemove: () => writeFileSync(join(repo.dir, '.env.local'), 'SECRET=2\n') } });
  assert.equal(r.removed, true, r.reason);
  assert.equal(existsSync(wt), false);
  assert.deepEqual(r.deleted, [], 'the old copy was not deleted');
  assert.equal(r.keptEnv?.length, 1);
  assert.equal(readFileSync(r.keptEnv[0], 'utf8'), 'SECRET=1\n');
  assert.ok(r.keptEnv[0].startsWith(h), 'it is in the holding folder');
  if (process.platform !== 'win32') assert.equal(statSync(r.keptEnv[0]).mode & 0o777, 0o600);
  // the kept copy is listed in its batch manifest: restorable, and an ordinary archive aging out in the same day folder cannot purge it
  const [batch] = listHolding(h);
  assert.equal(batch.items, 1);
  assert.ok(batch.restore[0].includes(r.keptEnv[0]) && batch.restore[0].includes(join(wt, '.env.local')));
  assert.deepEqual(purgeHolding(h, { nowMs: Date.now() + 40 * 86400e3, days: 30 }).purged, [], 'past the 30 days, the last copy of the old value still stays');
  assert.equal(readFileSync(r.keptEnv[0], 'utf8'), 'SECRET=1\n');
});

// A run that dies while the env copy is parked must leave a record that lists it (and where it came from), or the next run
// restores the tree without its env file and nothing points at the parked copy.
test('removeWorktree: an env copy parked in holding is already listed in the manifest (what a crash right then leaves)', async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  writeFileSync(join(wt, '.env.local'), 'SECRET=1\n'); writeFileSync(join(repo.dir, '.env.local'), 'SECRET=1\n');
  const h = mkdtempSync(join(tmpdir(), 'h-'));
  let seen;
  const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: [] }, pr: 9, holdingDir: h, runId: 'e7', runStartMs: Date.now() + 5000, settleMs: 0,
    procOpts: noProcs(), envDirs: [repo.dir], hooks: { afterHold: () => { seen = listHolding(h); } } });
  assert.equal(r.removed, true, r.reason);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].incomplete, 1);
  assert.ok(seen[0].restore[0].includes(join(wt, '.env.local')));
  assert.deepEqual(listHolding(h), [], 'a deleted copy leaves no entry behind');
});

// A settings writer replacing the env file while it is being parked must not lose the new bytes: the replacement stays in the tree.
test('removeWorktree: an env file replaced while it is being parked => the replacement is kept in the tree, the old copy stays in holding', async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  writeFileSync(join(wt, '.env.local'), 'SECRET=1\n'); writeFileSync(join(repo.dir, '.env.local'), 'SECRET=1\n');
  const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: [] }, pr: 9, holdingDir: mkdtempSync(join(tmpdir(), 'h-')), runId: 'e10', runStartMs: Date.now() + 5000, settleMs: 0,
    procOpts: noProcs(), envDirs: [repo.dir], hooks: { afterPark: (abs) => writeFileSync(abs, 'SECRET=NEW\n') } });
  assert.deepEqual([r.removed, r.restored], [false, true]);
  assert.equal(readFileSync(join(wt, '.env.local'), 'utf8'), 'SECRET=NEW\n');
  assert.equal(r.keptEnv?.length, 1);
  assert.equal(readFileSync(r.keptEnv[0], 'utf8'), 'SECRET=1\n');
});

// A link swapped in for the env file during the lock wait must not be followed (it would be read, then unlinked).
test('removeWorktree: an env file turned into a symlink before it is parked => refused, the tree goes back with the link untouched', { skip: process.platform === 'win32' && 'symlinks' }, async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  writeFileSync(join(wt, '.env.local'), 'SECRET=1\n'); writeFileSync(join(repo.dir, '.env.local'), 'SECRET=1\n');
  const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: [] }, pr: 9, holdingDir: mkdtempSync(join(tmpdir(), 'h-')), runId: 'e11', runStartMs: Date.now() + 5000, settleMs: 0,
    procOpts: noProcs(), envDirs: [repo.dir], hooks: { beforeGitRemove: (q) => { rmSync(join(q, '.env.local')); symlinkSync(join(repo.dir, '.env.local'), join(q, '.env.local')); } } });
  assert.deepEqual([r.removed, r.restored], [false, true]);
  assert.match(r.reason, /could not hold env copy/);
  assert.ok(lstatSync(join(wt, '.env.local')).isSymbolicLink());
  assert.equal(readFileSync(join(repo.dir, '.env.local'), 'utf8'), 'SECRET=1\n');
});

// Another clone appending to the same day batch while our copy is parked persists our entry as finished; deleting the copy must drop it.
test('removeWorktree: another archiver settling the parked env entry does not leave a restore command for the deleted copy', async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  writeFileSync(join(wt, '.env.local'), 'SECRET=1\n'); writeFileSync(join(repo.dir, '.env.local'), 'SECRET=1\n');
  const h = mkdtempSync(join(tmpdir(), 'h-'));
  const other = mkdtempSync(join(tmpdir(), 'o-')); writeFileSync(join(other, 'x.txt'), 'x');
  let purged;
  const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: [] }, pr: 9, holdingDir: h, runId: 'e12', runStartMs: Date.now() + 5000, settleMs: 0,
    procOpts: noProcs(), envDirs: [repo.dir], hooks: { afterHold: () => { archivePaths({ wtPath: other, rels: ['x.txt'], holdingDir: h, slug: 'other', pr: 1, nowMs: Date.now() }); purged = purgeHolding(h, { nowMs: Date.now() + 40 * 86400e3, days: 30 }).purged; } } });
  assert.equal(r.removed, true, r.reason);
  assert.deepEqual(purged, [], 'a parked env copy that another archiver settled is still not purged');
  const batches = listHolding(h);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].items, 1, 'only the other archive is listed');
});

// A writer that still has the env file open can add bytes after they were copied: the parked file is compared again before it goes.
test('removeWorktree: bytes added to the parked env file after it was copied => nothing is deleted, the tree goes back with them', async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  writeFileSync(join(wt, '.env.local'), 'SECRET=1\n'); writeFileSync(join(repo.dir, '.env.local'), 'SECRET=1\n');
  const h = mkdtempSync(join(tmpdir(), 'h-'));
  const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: [] }, pr: 9, holdingDir: h, runId: 'e13', runStartMs: Date.now() + 5000, settleMs: 0,
    procOpts: noProcs(), envDirs: [repo.dir], hooks: { afterCopy: (parked) => appendFileSync(parked, 'MORE=1\n') } });
  assert.deepEqual([r.removed, r.restored], [false, true]);
  assert.equal(readFileSync(join(wt, '.env.local'), 'utf8'), 'SECRET=1\nMORE=1\n');
  assert.deepEqual(listHolding(h), [], 'the copy and its entry are gone');
});

// The parked name is never written over: a file that is there is left alone and the env file stays in the tree.
test('removeWorktree: a file already at the parked name is not overwritten => tree kept whole', async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  writeFileSync(join(wt, '.env.local'), 'SECRET=1\n'); writeFileSync(join(repo.dir, '.env.local'), 'SECRET=1\n');
  const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: [] }, pr: 9, holdingDir: mkdtempSync(join(tmpdir(), 'h-')), runId: 'e14', runStartMs: Date.now() + 5000, settleMs: 0,
    procOpts: noProcs(), envDirs: [repo.dir], hooks: { beforeGitRemove: (q) => writeFileSync(join(q, '.prune-held-e14-.env.local'), 'OTHER\n') } });
  assert.deepEqual([r.removed, r.restored], [false, true]);
  assert.equal(readFileSync(join(wt, '.prune-held-e14-.env.local'), 'utf8'), 'OTHER\n');
  assert.equal(readFileSync(join(wt, '.env.local'), 'utf8'), 'SECRET=1\n');
});

// moveFileExclusive hard-links on one filesystem: a worktree env linked to the main file must not drag the main file's mode to 0600.
test('removeWorktree: an env copy hard-linked to the main file leaves the main file permissions alone', { skip: process.platform === 'win32' && 'modes' }, async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  writeFileSync(join(repo.dir, '.env.local'), 'SECRET=1\n'); chmodSync(join(repo.dir, '.env.local'), 0o640);
  linkSync(join(repo.dir, '.env.local'), join(wt, '.env.local'));
  const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: [] }, pr: 9, holdingDir: mkdtempSync(join(tmpdir(), 'h-')), runId: 'e8', runStartMs: Date.now() + 5000, settleMs: 0,
    procOpts: noProcs(), envDirs: [repo.dir] });
  assert.equal(r.removed, true, r.reason);
  assert.equal(statSync(join(repo.dir, '.env.local')).mode & 0o777, 0o640);
});

// The holding-lock wait and the moves leave a window: a file written into the tree meanwhile must send the tree back with its env.
test('removeWorktree: a file written after the env copy was parked => the tree goes back whole, env file included', async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  writeFileSync(join(wt, '.env.local'), 'SECRET=1\n'); writeFileSync(join(repo.dir, '.env.local'), 'SECRET=1\n');
  const h = mkdtempSync(join(tmpdir(), 'h-'));
  const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: [] }, pr: 9, holdingDir: h, runId: 'e9', runStartMs: Date.now() + 5000, settleMs: 0,
    procOpts: noProcs(), envDirs: [repo.dir], hooks: { afterHold: (q) => writeFileSync(join(q, 'late.txt'), 'x') } });
  assert.deepEqual([r.removed, r.restored], [false, true]);
  assert.match(r.reason, /write detected during removal \(late\.txt\)/);
  assert.equal(readFileSync(join(wt, '.env.local'), 'utf8'), 'SECRET=1\n');
  assert.ok(existsSync(join(wt, 'late.txt')));
  assert.deepEqual(listHolding(h), [], 'nothing is left parked');
});

// An env copy that first shows up at the last look (identical to the main one) is a new write: git would delete it unreported.
test('removeWorktree: an identical env copy written after the first check => moved back, not removed and left out of the deleted list', async () => {
  const { repo, add } = world();
  const wt = add('agent-x', 'agent/x');
  writeFileSync(join(repo.dir, '.env.local'), 'SECRET=1\n');
  const r = await removeWorktree({ root: repo.dir, wt: { slug: 'agent-x', path: wt }, cfg: { delete: [], archive: [] }, pr: 9, holdingDir: mkdtempSync(join(tmpdir(), 'h-')), runId: 'e5', runStartMs: Date.now() + 5000, settleMs: 0,
    procOpts: noProcs(), envDirs: [repo.dir], hooks: { beforeRemove: (q) => writeFileSync(join(q, '.env.local'), 'SECRET=1\n') } });
  assert.deepEqual([r.removed, r.restored], [false, true]);
  assert.match(r.reason, /write detected during removal \(\.env\.local\)/);
  assert.ok(existsSync(join(wt, '.env.local')));
});
