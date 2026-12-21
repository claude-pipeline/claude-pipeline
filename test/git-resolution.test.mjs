// resolutionReviewBase / ensureReviewBase / mergeTreeDetailed (pipeline/lib/git.mjs) and the line logic in
// pipeline/lib/resolution.mjs, against real temp repos. Kept apart from git.test.mjs, which takes minutes to run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, appendFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  git, mergeBase, mergeTree, mergeTreeDetailed, effectiveReviewBase, resolutionReviewBase, conflictReviewBase, ensureReviewBase, reviewPatch, revParse, ReviewBaseUnavailable,
} from '../pipeline/lib/git.mjs';
import { splitLines, interleave, parseConflictBlocks, checkSelection, makeBudget, SearchCap, MAX_BLOCKS } from '../pipeline/lib/resolution.mjs';
import { renderConflictSides } from '../pipeline/lib/conflict-sides.mjs';
import { run } from '../pipeline/lib/proc.mjs';
import { createTmpRepo } from './helpers/tmprepo.mjs';

// labels matching the 'a' / 'b' markers most parseConflictBlocks fixtures use (the fast path needs labels, #1598)
const AB = { ours: 'a', theirs: 'b' };

const T = (...lines) => lines.map((l) => `${l}\n`).join('');

// main holds `base`; feat is branched from it and holds `ours` (the last reviewed head, `from`); main then gets `theirs`.
// Each of ours / theirs is { path: content | null (delete) }. The repo is left on feat.
function conflictRepo({ base, ours, theirs }) {
  const repo = createTmpRepo();
  for (const [p, c] of Object.entries(base)) repo.write(p, c);
  repo.commit('base');
  repo.branch('feat');
  for (const [p, c] of Object.entries(ours)) (c === null ? repo.rm(p) : repo.write(p, c));
  const from = repo.commit('reviewed');
  repo.checkout('main');
  for (const [p, c] of Object.entries(theirs)) (c === null ? repo.rm(p) : repo.write(p, c));
  const tip = repo.commit('main moves on');
  repo.checkout('feat');
  return { repo, from, tip, o: { cwd: repo.dir } };
}

// Merges main into the current branch (a conflict is expected and left), then writes `resolved` and commits the merge.
function resolveMerge(repo, resolved = {}, { expectConflict = true } = {}) {
  let conflicted = false;
  try { repo.git(['merge', '--no-ff', '-q', '-m', 'merge main', 'main']); } catch { conflicted = true; }
  assert.equal(conflicted, expectConflict, 'merge conflict state');
  for (const [p, c] of Object.entries(resolved)) (c === null ? repo.rm(p) : repo.write(p, c));
  return repo.commit('merge main, resolved');
}

const decide = ({ repo, from, o }, head, baseRef = 'main') => (
  resolutionReviewBase({ from, forkPoint: mergeBase('main', head, o), head, baseRef }, o)
);
const isOk = (r) => assert.ok(!r.ineligible && r.base, `expected eligible, got ${JSON.stringify(r)}`);
const isNo = (r, code) => assert.ok(typeof r.ineligible === 'string' && r.ineligible.startsWith(code), `expected ${code}, got ${JSON.stringify(r)}`);

// One file, one block: ours and theirs (line text) replace the middle line.
const oneBlock = (ours, theirs, resolved, path = 'f.txt') => {
  const around = (mid) => T('top') + mid + T('bottom');
  const s = conflictRepo({ base: { [path]: T('top', 'x', 'bottom') }, ours: { [path]: around(ours) }, theirs: { [path]: around(theirs) } });
  const head = resolveMerge(s.repo, { [path]: resolved });
  return { s, head, r: decide(s, head) };
};

// ---------- mergeTreeDetailed ----------

test('mergeTreeDetailed: a content conflict lists its three stages and the literal CONFLICT (contents) type', () => {
  const s = conflictRepo({ base: { 'a b.txt': T('x') }, ours: { 'a b.txt': T('o') }, theirs: { 'a b.txt': T('t') } });
  const full = (rev) => revParse(rev, s.o);
  const d = mergeTreeDetailed(s.from, full('main'), s.o);
  assert.equal(d.clean, false);
  assert.equal(d.conflicts.length, 1);
  const [c] = d.conflicts;
  assert.equal(c.path, 'a b.txt');
  assert.deepEqual(Object.keys(c.stages), ['1', '2', '3']);
  assert.ok(c.types.includes('CONFLICT (contents)'), `git's literal changed: ${JSON.stringify(c.types)}`);
  assert.equal(git(['cat-file', 'blob', c.stages[2].oid], s.o), T('o'));
  assert.equal(git(['cat-file', 'blob', c.stages[3].oid], s.o), T('t'));
  assert.match(git(['cat-file', 'blob', `${d.tree}:a b.txt`], s.o), /^<{7} /m);
});

test('mergeTreeDetailed: several files, paths with spaces and newlines, a clean merge, and the old mergeTree keeps working', () => {
  // Windows file names cannot contain a newline; the -z parsing of one is covered on the other platforms.
  const names = ['dir/one.txt', 'sp ace.txt', ...(process.platform === 'win32' ? [] : ['new\nline.txt'])];
  const files = (v) => Object.fromEntries(names.map((n) => [n, T(v)]));
  const s = conflictRepo({ base: files('x'), ours: files('o'), theirs: files('t') });
  const d = mergeTreeDetailed(s.from, 'main', s.o);
  assert.deepEqual(d.conflicts.map((c) => c.path).sort(), [...names].sort());
  assert.ok(d.conflicts.every((c) => c.types.includes('CONFLICT (contents)')));
  assert.equal(mergeTree(s.from, 'main', s.o).clean, false);
  assert.equal(mergeTree(s.from, 'main', s.o).tree, d.tree);

  const clean = conflictRepo({ base: { 'a.txt': T('x') }, ours: { 'b.txt': T('y') }, theirs: { 'c.txt': T('z') } });
  const dc = mergeTreeDetailed(clean.from, 'main', clean.o);
  assert.equal(dc.clean, true);
  assert.deepEqual(dc.conflicts, []);
  assert.equal(dc.tree, mergeTree(clean.from, 'main', clean.o).tree);
});

test('mergeTreeDetailed: modify/delete, rename/delete and binary conflicts carry their own types', () => {
  const md = conflictRepo({ base: { 'f.txt': T('x') }, ours: { 'f.txt': null }, theirs: { 'f.txt': T('t') } });
  const dmd = mergeTreeDetailed(md.from, 'main', md.o);
  assert.ok(dmd.messages.some((m) => m.type === 'CONFLICT (modify/delete)'), JSON.stringify(dmd.messages));

  const body = Array.from({ length: 20 }, (_, i) => `line ${i}`);
  const rd = conflictRepo({ base: { 'old.txt': T(...body) }, ours: { 'old.txt': null, 'new.txt': T(...body) }, theirs: { 'old.txt': null } });
  const drd = mergeTreeDetailed(rd.from, 'main', rd.o);
  assert.ok(drd.messages.some((m) => /^CONFLICT \(rename\//.test(m.type)), JSON.stringify(drd.messages));

  const bin = conflictRepo({ base: { 'b.dat': Buffer.from('a\0x\n') }, ours: { 'b.dat': Buffer.from('a\0o\n') }, theirs: { 'b.dat': Buffer.from('a\0t\n') } });
  const dbin = mergeTreeDetailed(bin.from, 'main', bin.o);
  assert.ok(dbin.messages.some((m) => m.type === 'CONFLICT (binary)' || /Cannot merge binary files/.test(m.text)), JSON.stringify(dbin.messages));
});

test('mergeTree (and so the synthetic base of effectiveReviewBase) runs with the forced merge config', () => {
  const s = conflictRepo({ base: { 'a.txt': T('x') }, ours: { 'b.txt': T('y') }, theirs: { 'c.txt': T('z') } });
  const calls = [];
  const spy = { ...s.o, run: (cmd, args, opts) => { calls.push(args); return run(cmd, args, opts); } };
  const got = effectiveReviewBase({ from: s.from, forkPoint: revParse('main', s.o) }, spy);
  assert.equal(got.kind, 'synthetic');
  const mt = calls.filter((a) => a.includes('merge-tree'));
  assert.equal(mt.length, 1);
  const cfg = mt[0].filter((a, i) => mt[0][i - 1] === '-c');
  for (const want of ['merge.conflictStyle=merge', 'merge.renormalize=false', 'merge.renames=true', 'merge.directoryRenames=conflict', 'merge.renameLimit=7000']) assert.ok(cfg.includes(want), `${want} in ${JSON.stringify(cfg)}`);
});

test('mergeTree: the user\'s rename settings (merge.directoryRenames, merge.renames, rename limits) do not change the trial merge tree', () => {
  // ours renames the directory d to e; main adds d/new.txt and edits d/f2.txt. With directory renames on (conflict) that is a
  // conflict; a user's merge.directoryRenames=false would leave new.txt in d and merge cleanly, so the tree id would differ.
  const f = (i, last) => T('l1', 'l2', 'l3', 'l4', 'l5', 'l6', last ?? `l7 ${i}`);
  const s = conflictRepo({
    base: { 'd/f1.txt': f(1), 'd/f2.txt': f(2), 'd/f3.txt': f(3) },
    ours: { 'd/f1.txt': null, 'd/f2.txt': null, 'd/f3.txt': null, 'e/f1.txt': f(1, 'l7 changed'), 'e/f2.txt': f(2), 'e/f3.txt': f(3) },
    theirs: { 'd/new.txt': T('n'), 'd/f2.txt': f(2, 'l7 2 MAIN') },
  });
  const plain = mergeTree(s.from, 'main', s.o);
  assert.equal(plain.clean, false, 'directoryRenames=conflict reports new.txt');
  for (const [k, v] of [['merge.directoryRenames', 'false'], ['merge.directoryRenames', 'true'], ['merge.renames', 'false'], ['diff.renames', 'false'], ['merge.renameLimit', '1'], ['diff.renameLimit', '1']]) {
    s.repo.git(['config', k, v]);
    assert.deepEqual(mergeTree(s.from, 'main', s.o), plain, `${k}=${v}`);
    assert.equal(mergeTreeDetailed(s.from, 'main', s.o).tree, plain.tree, `${k}=${v}`);
  }
});

// ---------- resolutionReviewBase: eligible ----------

test('resolutionReviewBase: the #1574 shape (ours deleted an import, theirs added one next to it, the resolution keeps theirs\' new line) is eligible', () => {
  const base = T('import a', 'import b', 'code');
  const s = conflictRepo({ base: { 'src/x.js': base }, ours: { 'src/x.js': T('import a', 'code') }, theirs: { 'src/x.js': T('import a', 'import b', 'import c', 'code') } });
  const head = resolveMerge(s.repo, { 'src/x.js': T('import a', 'import c', 'code') });
  const r = decide(s, head);
  isOk(r);
  assert.deepEqual(r.conflicted, ['src/x.js']);
  assert.equal(r.conflictedCount, 1);
  assert.deepEqual(r.blocks, [{ path: 'src/x.js', block: 1, droppedTheirs: 1 }]);
  assert.equal(git(['cat-file', '-t', r.base], s.o).trim(), 'tree');
  // The diff from the base to head is the resolution and nothing else: marker lines out, the dropped import out.
  assert.deepEqual(git(['diff', '--name-only', r.base, head], s.o).trim().split('\n'), ['src/x.js']);
  const patch = reviewPatch(r.base, head, s.o).patch;
  assert.match(patch, /^-<{7} /m);
  assert.match(patch, /^-import b$/m);
  assert.doesNotMatch(patch, /^\+(?!\+\+ )/m); // no added line: nothing was typed
});

const ours2 = T('o1', 'o2');
const theirs2 = T('t1', 't2');
for (const [name, resolved, dropped] of [
  ['keeps all of ours', T('top', 'o1', 'o2', 'bottom'), 2],
  ['keeps all of theirs', T('top', 't1', 't2', 'bottom'), 0],
  ['keeps parts of both, interleaved', T('top', 'o1', 't2', 'bottom'), 1],
  ['keeps parts of both in the other order', T('top', 't1', 'o1', 'bottom'), 1],
  ['resolves to nothing', T('top', 'bottom'), 2],
]) {
  test(`resolutionReviewBase: a block that ${name} is eligible`, () => {
    const { r } = oneBlock(ours2, theirs2, resolved);
    isOk(r);
    assert.deepEqual(r.blocks.map((b) => b.droppedTheirs), [dropped]);
  });
}

test('resolutionReviewBase: ours [a,b], theirs [b,a], resolution [b,a,b] is eligible (a greedy matcher would refuse it)', () => {
  const { r } = oneBlock(T('a', 'b'), T('b', 'a'), T('top', 'b', 'a', 'b', 'bottom'));
  isOk(r);
  assert.deepEqual(r.blocks.map((b) => b.droppedTheirs), [1]); // b from theirs, a and b from ours
});

test('resolutionReviewBase: a line that is "=======" inside a side is settled by reconstruction; keeping it is a marker line', () => {
  const ours = T('title', '=======', 'body');
  const okRes = oneBlock(ours, T('z'), T('top', 'body', 'bottom'));
  isOk(okRes.r);
  const kept = oneBlock(ours, T('z'), T('top', 'title', '=======', 'body', 'bottom'));
  isNo(kept.r, 'marker-line');
});

test('resolutionReviewBase: an outside line equal to a side line does not confuse the placement', () => {
  const s = conflictRepo({
    base: { 'f.txt': T('top', 'x', 'k') },
    ours: { 'f.txt': T('top', 'k', 'k') },
    theirs: { 'f.txt': T('top', 'z', 'k') },
  });
  const head = resolveMerge(s.repo, { 'f.txt': T('top', 'k', 'k') });
  isOk(decide(s, head));
});

test('resolutionReviewBase: CRLF files are eligible when the resolution keeps the CRLF line endings, not when an editor turned them into LF', () => {
  const crlf = (...lines) => lines.map((l) => `${l}\r\n`).join('');
  const mk = (resolved) => {
    const s = conflictRepo({ base: { 'f.txt': crlf('top', 'x', 'bottom') }, ours: { 'f.txt': crlf('top', 'o', 'bottom') }, theirs: { 'f.txt': crlf('top', 't', 'bottom') } });
    return decide(s, resolveMerge(s.repo, { 'f.txt': resolved }));
  };
  isOk(mk(crlf('top', 'o', 'bottom')));
  isNo(mk(T('top', 'o', 'bottom')), 'outside-edit');
});

test('resolutionReviewBase: a side whose file has no final newline (either side) is handled', () => {
  const noEol = (ours, theirs, resolved) => {
    const s = conflictRepo({ base: { 'f.txt': 'x' }, ours: { 'f.txt': ours }, theirs: { 'f.txt': theirs } });
    return decide(s, resolveMerge(s.repo, { 'f.txt': resolved }));
  };
  isOk(noEol('o', 't\n', 'o'));
  isOk(noEol('o', 't\n', 't\n'));
  isOk(noEol('o\n', 't', 't'));
  isOk(noEol('o\n', 't', 'o\n'));
  isOk(noEol('o', 't\n', 'o\n')); // a line ending the editor added to a selected line is forgiven inside a block (#728; it was not-selection before)
  isNo(noEol('o', 't\n', ' o\n'), 'not-selection'); // an indentation is text nobody reviewed
});

test('resolutionReviewBase: a later CLEAN merge of main after the conflict merge keeps the round eligible', () => {
  const s = conflictRepo({ base: { 'f.txt': T('top', 'x', 'bottom'), 'g.txt': T('g') }, ours: { 'f.txt': T('top', 'o', 'bottom') }, theirs: { 'f.txt': T('top', 't', 'bottom') } });
  resolveMerge(s.repo, { 'f.txt': T('top', 'o', 'bottom') });
  s.repo.checkout('main');
  s.repo.write('g.txt', T('g2'));
  s.repo.commit('main moves again');
  s.repo.checkout('feat');
  s.repo.git(['merge', '--no-ff', '-q', '-m', 'merge main again', 'main']);
  isOk(decide(s, revParse('HEAD', s.o)));
});

// ---------- resolutionReviewBase: 2a history ----------

test('resolutionReviewBase: ineligible when a non-merge commit sits before or after the resolving merge, or the merge is not of the default branch', () => {
  const mk = () => conflictRepo({ base: { 'f.txt': T('top', 'x', 'bottom') }, ours: { 'f.txt': T('top', 'o', 'bottom') }, theirs: { 'f.txt': T('top', 't', 'bottom') } });
  const before = mk();
  before.repo.write('fix.txt', T('a fix for an accepted item'));
  before.repo.commit('fix');
  isNo(decide(before, resolveMerge(before.repo, { 'f.txt': T('top', 'o', 'bottom') })), 'history-nonmerge');

  const after = mk();
  resolveMerge(after.repo, { 'f.txt': T('top', 'o', 'bottom') });
  after.repo.write('fix.txt', T('fix'));
  isNo(decide(after, after.repo.commit('fix after')), 'history-nonmerge');

  const foreign = mk();
  foreign.repo.git(['branch', 'other', mergeBase('main', 'HEAD', foreign.o)]);
  foreign.repo.checkout('other');
  foreign.repo.write('other.txt', T('other'));
  foreign.repo.commit('other work');
  foreign.repo.checkout('feat');
  foreign.repo.git(['merge', '--no-ff', '-q', '-m', 'merge other', 'other']);
  isNo(decide(foreign, resolveMerge(foreign.repo, { 'f.txt': T('top', 'o', 'bottom') })), 'history-foreign-merge');
});

test('resolutionReviewBase: ineligible when the last reviewed head is not on the first-parent chain of head', () => {
  const s = conflictRepo({ base: { 'f.txt': T('top', 'x', 'bottom') }, ours: { 'f.txt': T('top', 'o1', 'bottom') }, theirs: { 'f.txt': T('top', 't', 'bottom') } });
  const earlier = s.from;
  s.repo.write('g.txt', T('second reviewed commit'));
  const from = s.repo.commit('reviewed again');
  s.repo.git(['checkout', '-q', '-b', 'alt', earlier]);
  const head = resolveMerge(s.repo, { 'f.txt': T('top', 'o1', 'bottom') });
  isNo(decide({ ...s, from }, head), 'history-not-first-parent');
});

test('resolutionReviewBase: an octopus merge is ineligible', () => {
  const s = conflictRepo({ base: { 'f.txt': T('x') }, ours: { 'f.txt': T('o') }, theirs: { 'g.txt': T('g') } });
  s.repo.git(['branch', 'other2', mergeBase('main', 'HEAD', s.o)]);
  s.repo.checkout('other2');
  s.repo.write('h.txt', T('h'));
  s.repo.commit('h');
  s.repo.checkout('feat');
  s.repo.git(['merge', '-q', '-m', 'octopus', 'main', 'other2']);
  isNo(decide(s, revParse('HEAD', s.o)), 'history-octopus');
});

// ---------- resolutionReviewBase: 2b conflict kinds ----------

test('resolutionReviewBase: modify/delete, rename/delete, add/add and binary conflicts are ineligible', () => {
  const md = conflictRepo({ base: { 'f.txt': T('x') }, ours: { 'f.txt': null }, theirs: { 'f.txt': T('t') } });
  isNo(decide(md, resolveMerge(md.repo, { 'f.txt': T('t') })), 'conflict-type');

  const body = Array.from({ length: 20 }, (_, i) => `line ${i}`);
  const rd = conflictRepo({ base: { 'old.txt': T(...body) }, ours: { 'old.txt': null, 'new.txt': T(...body) }, theirs: { 'old.txt': null } });
  isNo(decide(rd, resolveMerge(rd.repo, { 'new.txt': T(...body) })), 'conflict-type');

  const aa = conflictRepo({ base: { 'k.txt': T('k') }, ours: { 'n.txt': T('o') }, theirs: { 'n.txt': T('t') } });
  isNo(decide(aa, resolveMerge(aa.repo, { 'n.txt': T('o') })), 'conflict-stages');

  const bin = conflictRepo({ base: { 'b.dat': Buffer.from('a\0x\n') }, ours: { 'b.dat': Buffer.from('a\0o\n') }, theirs: { 'b.dat': Buffer.from('a\0t\n') } });
  isNo(decide(bin, resolveMerge(bin.repo, { 'b.dat': Buffer.from('a\0o\n') })), 'conflict-binary');
});

test('resolutionReviewBase: a symlink conflict, and a resolution that chmods the file, are ineligible', () => {
  const sl = createTmpRepo();
  symlinkSync('x-target', join(sl.dir, 'l'));
  sl.commit('base');
  sl.branch('feat');
  rmSync(join(sl.dir, 'l'));
  symlinkSync('o-target', join(sl.dir, 'l'));
  const from = sl.commit('reviewed');
  sl.checkout('main');
  rmSync(join(sl.dir, 'l'));
  symlinkSync('t-target', join(sl.dir, 'l'));
  sl.commit('main moves');
  sl.checkout('feat');
  try { sl.git(['merge', '--no-ff', '-q', '-m', 'merge main', 'main']); } catch { /* conflict */ }
  rmSync(join(sl.dir, 'l'));
  symlinkSync('o-target', join(sl.dir, 'l'));
  const head = sl.commit('resolved');
  const r = decide({ repo: sl, from, o: { cwd: sl.dir } }, head);
  assert.ok(r.ineligible && /^conflict-/.test(r.ineligible), JSON.stringify(r));

  const s = conflictRepo({ base: { 'f.txt': T('top', 'x', 'bottom') }, ours: { 'f.txt': T('top', 'o', 'bottom') }, theirs: { 'f.txt': T('top', 't', 'bottom') } });
  try { s.repo.git(['merge', '--no-ff', '-q', '-m', 'merge main', 'main']); } catch { /* conflict */ }
  s.repo.write('f.txt', T('top', 'o', 'bottom'));
  s.repo.git(['add', 'f.txt']);
  s.repo.git(['update-index', '--chmod=+x', 'f.txt']);
  s.repo.git(['commit', '-q', '-m', 'resolved and chmod']);
  isNo(decide(s, revParse('HEAD', s.o)), 'conflict-mode');
});

for (const [attr, code] of [['-merge', /^(attributes|conflict-binary)/], ['merge=binary', /^(attributes|conflict-binary)/], ['merge=union', /^(attributes|not-conflicted)/], ['conflict-marker-size=9', /^attributes/]]) {
  test(`resolutionReviewBase: a ${attr} attribute on the conflicted path is ineligible`, () => {
    const s = conflictRepo({ base: { 'f.txt': T('top', 'x', 'bottom') }, ours: { 'f.txt': T('top', 'o', 'bottom') }, theirs: { 'f.txt': T('top', 't', 'bottom') } });
    const head = resolveMerge(s.repo, { 'f.txt': T('top', 'o', 'bottom') });
    mkdirSync(join(s.repo.dir, '.git', 'info'), { recursive: true });
    appendFileSync(join(s.repo.dir, '.git', 'info', 'attributes'), `f.txt ${attr}\n`);
    const r = decide(s, head);
    assert.ok(typeof r.ineligible === 'string' && code.test(r.ineligible), JSON.stringify(r));
  });
}

// ---------- resolutionReviewBase: 2c / 2d ----------

test('resolutionReviewBase: a changed file that is not conflicted, or a conflicted file left with its markers, is ineligible', () => {
  const two = () => conflictRepo({
    base: { 'a.txt': T('top', 'x', 'bottom'), 'b.txt': T('top', 'x', 'bottom') },
    ours: { 'a.txt': T('top', 'o', 'bottom'), 'b.txt': T('top', 'o', 'bottom') },
    theirs: { 'a.txt': T('top', 't', 'bottom'), 'b.txt': T('top', 't', 'bottom') },
  });
  const extra = two();
  isNo(decide(extra, resolveMerge(extra.repo, { 'a.txt': T('top', 'o', 'bottom'), 'b.txt': T('top', 'o', 'bottom'), 'c.txt': T('new file') })), 'extra-files');

  const across = two();
  isNo(decide(across, resolveMerge(across.repo, { 'a.txt': T('top', 'o', 'bottom') })), 'marker-line'); // b.txt keeps the merge's own markers
  const both = two();
  isOk(decide(both, resolveMerge(both.repo, { 'a.txt': T('top', 'o', 'bottom'), 'b.txt': T('top', 't', 'bottom') })));
});

test('resolutionReviewBase: each 2d violation is ineligible (outside edit, partial file, kept marker, new text, base text, dropped / duplicated outside line)', () => {
  const gapLines = ['mid1', 'mid2', 'mid3', 'mid4', 'mid5', 'mid6', 'mid7', 'mid8'];
  const twoBlocks = (resolved) => {
    const gap = ['mid1', 'mid2', 'mid3', 'mid4', 'mid5', 'mid6', 'mid7', 'mid8'];
    const base = T('top', 'x1', ...gap, 'x2', 'bottom');
    const s = conflictRepo({
      base: { 'f.txt': base },
      ours: { 'f.txt': T('top', 'o1', ...gap, 'o2', 'bottom') },
      theirs: { 'f.txt': T('top', 't1', ...gap, 't2', 'bottom') },
    });
    return decide(s, resolveMerge(s.repo, { 'f.txt': resolved }));
  };
  const good = T('top', 'o1', ...gapLines, 't2', 'bottom');
  isOk(twoBlocks(good));
  isNo(twoBlocks(good.replace('mid2', 'MID2')), 'outside-edit');
  isNo(twoBlocks(good.replace('mid2\n', '')), 'outside-edit');
  isNo(twoBlocks(good.replace('mid2\n', 'mid2\nmid2\n')), 'outside-edit');
  isNo(twoBlocks(good.replace('top\n', '')), 'outside-edit');
  isNo(twoBlocks(good.replace('t2', 'typed by the resolver')), 'not-selection');
  isNo(twoBlocks(good.replace('t2', 'x2')), 'not-selection'); // a line of the base section is not selectable
  // One block left with its markers.
  isNo(twoBlocks(T('top', 'o1', ...gapLines, '<<<<<<< a', 'o2', '=======', 't2', '>>>>>>> b', 'bottom')), 'marker-line');
  isNo(twoBlocks(good.replace('t2', '=======')), 'marker-line');
});

test('resolutionReviewBase: a resolution that types a new line next to the sides\' lines is ineligible; one that only deletes is not', () => {
  isNo(oneBlock(T('o1'), T('t1'), T('top', 'o1', 'plus one more', 'bottom')).r, 'not-selection');
  isOk(oneBlock(T('o1', 'o2'), T('t1'), T('top', 'o2', 'bottom')).r);
});

test('resolutionReviewBase: M1 conflict merge then M2 clean merge that carries a fix typed inside the block is ineligible; without the fix it is eligible', () => {
  const mk = (typedFix) => {
    const s = conflictRepo({
      base: { 'f.txt': T('top', 'x', 'bottom'), 'g.txt': T('g') },
      ours: { 'f.txt': T('top', 'o', 'bottom') },
      theirs: { 'f.txt': T('top', 't', 'bottom') },
    });
    resolveMerge(s.repo, { 'f.txt': T('top', 'o', 'bottom') });
    s.repo.checkout('main');
    s.repo.write('g.txt', T('g2'));
    s.repo.commit('main moves again');
    s.repo.checkout('feat');
    s.repo.git(['merge', '--no-ff', '--no-commit', 'main']);
    if (typedFix) s.repo.write('f.txt', T('top', 'o', 'a fix an accepted item asked for', 'bottom'));
    return decide(s, s.repo.commit('merge main again'));
  };
  isNo(mk(true), 'not-selection');
  isOk(mk(false));
});

// A conflicted file that ALSO holds clean hunks git auto-merged from one side each (the #1574 shape): a changes line 4 on both
// sides (the conflict), main alone changes line 15, the PR alone changes line 25.
const cleanHunks = (l4, l15, l25) => T(...Array.from({ length: 30 }, (_, i) => (i === 3 ? l4 : i === 14 ? l15 : i === 24 ? l25 : `line${i + 1}`)));
const withCleanHunks = (resolved4) => {
  const s = conflictRepo({
    base: { 'f.txt': cleanHunks('x', 'line15', 'line25') },
    ours: { 'f.txt': cleanHunks('o4', 'line15', 'pr25') },
    theirs: { 'f.txt': cleanHunks('t4', 'main15', 'line25') },
  });
  const head = resolveMerge(s.repo, { 'f.txt': cleanHunks(resolved4, 'main15', 'pr25') });
  return decide(s, head);
};

test('resolutionReviewBase: clean hunks auto-merged elsewhere in a conflicted file (from main and from the PR) keep a selection eligible', () => {
  const r = withCleanHunks('o4');
  isOk(r);
  assert.deepEqual(r.blocks, [{ path: 'f.txt', block: 1, droppedTheirs: 1 }]);
  isOk(withCleanHunks('t4'));
});

test('resolutionReviewBase: with clean hunks elsewhere, a typed line inside the block is still not-selection', () => {
  isNo(withCleanHunks('typed by hand'), 'not-selection');
});

test('resolutionReviewBase: a "=======" content line inside a side, next to clean hunks elsewhere, skips the fast path and is ineligible, never eligible', () => {
  const lines = (l4a, l4b, l15, l25) => T('top', 'l2', 'l3', ...l4a, ...l4b, 'l5', 'l6', 'l7', 'l8', 'l9', 'l10', 'l11', 'l12', 'l13', 'l14', l15, 'l16', 'l17', 'l18', 'l19', 'l20', 'l21', 'l22', 'l23', 'l24', l25, 'bottom');
  const mk = (resolved) => {
    const s = conflictRepo({
      base: { 'f.txt': lines(['x'], [], 'l15', 'l25') },
      ours: { 'f.txt': lines(['o', '=======', 'o2'], [], 'l15', 'pr25') },
      theirs: { 'f.txt': lines(['t'], [], 'main15', 'l25') },
    });
    return decide(s, resolveMerge(s.repo, { 'f.txt': resolved }));
  };
  // The marker blob holds an extra "=======" line, so the fast path is skipped; the exact reconstruction parser cannot rebuild the
  // stage blobs around the clean hunks, so the answer is "no parse" (a counted round, today's behaviour), never a wrong "eligible".
  isNo(mk(lines(['o', 'o2'], [], 'main15', 'pr25')), 'parse');
  isNo(mk(lines(['o', '=======', 'o2'], [], 'main15', 'pr25')), 'parse');
});

test('resolutionReviewBase: a marker-shaped trio already in the file as content is never taken for a block (deleting it is not a selection)', () => {
  // The trio sits in a clean region (the same in base, ours and theirs), far from the real conflict and the clean hunks. Its labels
  // are not the trial merge's commit ids, so the fast path skips the file instead of reading the trio as a conflict block whose
  // "resolution" could drop it; the exact parser then finds no parse (clean hunks), a counted round.
  const lines = (l4, l15, l25, trio) => T('top', 'l2', 'l3', l4, 'l5', 'l6', 'l7', 'l8', 'l9', 'l10', 'l11', 'l12', 'l13', 'l14', l15, 'l16', 'l17', 'l18', 'l19', 'l20', 'l21', 'l22', 'l23', 'l24', l25, 'l26', 'l27', 'l28', 'l29', ...trio, 'bottom');
  const TRIO = ['<<<<<<< fixture-ours', 'kept content', '=======', 'other content', '>>>>>>> fixture-theirs'];
  const s = conflictRepo({
    base: { 'f.txt': lines('x', 'l15', 'l25', TRIO) },
    ours: { 'f.txt': lines('o', 'l15', 'pr25', TRIO) },
    theirs: { 'f.txt': lines('t', 'main15', 'l25', TRIO) },
  });
  const deleted = decide(s, resolveMerge(s.repo, { 'f.txt': lines('o', 'main15', 'pr25', ['kept content']) }));
  assert.ok(deleted.ineligible, `deleting the content trio must not be eligible: ${JSON.stringify(deleted)}`);
});

test('parseConflictBlocks fast path (R2-B1): a side ending the blob without a newline is the blob\'s own last line, not an identical earlier line', () => {
  const l = (...x) => x.map((s) => `${s}\n`);
  // Common prefix "o a b c d", then ours ends the file with "o" (no newline), theirs with "t\n". git's marker blob shows ours as "o\n",
  // which also matches the FIRST line of the blob. The block's ours line must be the blob's own "o" (no newline).
  const M = l('o', 'a', 'b', 'c', 'd', '<<<<<<< x', 'o', '=======', 't', '>>>>>>> y');
  const S2 = [...l('o', 'a', 'b', 'c', 'd'), 'o'];
  const S3 = l('o', 'a', 'b', 'c', 'd', 't');
  // (labels { x, y } match the markers; run()'s ambiguous-eof rule hands this file to the exact parser, so what is proved here is
  // the exact parser's newline handling)
  const p = parseConflictBlocks(M, S2, S3, makeBudget(), { ours: 'x', theirs: 'y' });
  assert.deepEqual(p.blocks, [{ ours: ['o'], theirs: l('t') }]);
  // picking ours unchanged is a selection; adding a newline to it is not
  assert.equal(checkSelection(p, S2).ok, true);
  assert.equal(checkSelection(p, l('o', 'a', 'b', 'c', 'd', ' o')).ok, false, 'indentation is still an edit (a missing final newline alone is forgiven inside a block, #728)');
});

test('parseConflictBlocks fast path with labels: only markers carrying the trial merge labels (alone or with ":<path>") open and close a block', () => {
  const l = (...x) => x.map((s) => `${s}\n`);
  const labels = { ours: 'aaa', theirs: 'bbb' };
  const M = (open, close) => l('top', 'm1', open, 'o1', '=======', 't1', close, 'bottom');
  const S2 = l('top', 'o1', 'bottom');
  const S3 = l('top', 't1', 'bottom');
  assert.deepEqual(parseConflictBlocks(M('<<<<<<< aaa', '>>>>>>> bbb'), S2, S3, makeBudget(), labels).blocks, [{ ours: l('o1'), theirs: l('t1') }]);
  assert.deepEqual(parseConflictBlocks(M('<<<<<<< aaa:f.txt', '>>>>>>> bbb:g.txt'), S2, S3, makeBudget(), labels).blocks.length, 1);
  // another label (or one that only starts with the id) is content-shaped, not this merge's marker: the fast path is skipped
  assert.deepEqual(parseConflictBlocks(M('<<<<<<< aaax', '>>>>>>> bbb'), S2, S3, makeBudget(), labels), { reason: 'no-parse' });
  assert.deepEqual(parseConflictBlocks(M('<<<<<<< aaa', '>>>>>>> other'), S2, S3, makeBudget(), labels), { reason: 'no-parse' });
  // without labels the fast path is skipped: M holds the clean hunk m1, which the exact parser cannot place
  assert.deepEqual(parseConflictBlocks(M('<<<<<<< x', '>>>>>>> y'), S2, S3), { reason: 'no-parse' });
});

test('parseConflictBlocks fast path refuses without labels (#1598): a marker-shaped trio already in a reviewed file is content, not a block', () => {
  const l = (...x) => x.map((s) => `${s}\n`);
  // The trio is plain content of a reviewed file (S2 = S3 = M), so nothing about it can carry the two commit ids of a merge.
  const M = l('top', '<<<<<<< x', 'o1', '=======', 't1', '>>>>>>> y', 'bottom');
  const content = { outsides: [M], blocks: [] };
  assert.deepEqual(parseConflictBlocks(M, M, M), content);
  assert.deepEqual(parseConflictBlocks(M, M, M, makeBudget(), null), content);
  assert.deepEqual(parseConflictBlocks(M, M, M, makeBudget(), {}), content);
  assert.deepEqual(parseConflictBlocks(M, M, M, makeBudget(), { ours: '', theirs: '' }), content);
  assert.deepEqual(parseConflictBlocks(M, M, M, makeBudget(), { ours: 'q', theirs: 'q' }), content);
  // the labels the trial merge wrote are what licence the split
  assert.equal(parseConflictBlocks(M, l('top', 'o1', 'bottom'), l('top', 't1', 'bottom'), makeBudget(), { ours: 'x', theirs: 'y' }).blocks.length, 1);

  // clean hunks in the file: no labels is the exact parser's no-parse; with labels the fast path parses
  const CM = l('top', 'm1', '<<<<<<< a', 'o1', '=======', 't1', '>>>>>>> b', 'bottom');
  const S2 = l('top', 'o1', 'bottom');
  const S3 = l('top', 't1', 'bottom');
  assert.deepEqual(parseConflictBlocks(CM, S2, S3), { reason: 'no-parse' });
  assert.equal(parseConflictBlocks(CM, S2, S3, makeBudget(), { ours: 'a', theirs: 'b' }).blocks.length, 1);
});

// Two conflicts separated only by lines with no letter or digit in them (blank lines, closing braces; four or more of them, or git
// folds the pair into one block anyway): merge-tree keeps TWO blocks, `git merge-file` folds them into ONE, so a check that
// replayed the merge with merge-file would call the file a mismatch. The check reads merge-tree's own blob.
for (const sep of [['', '', '', ''], ['}', '}', '}', '}'], ['', '}', '', '}', '']]) {
  test(`resolutionReviewBase: two conflicts separated only by ${JSON.stringify(sep)} stay two blocks and a per-block selection is eligible`, () => {
    const file = (a, b) => T('a', a, ...sep, b, 'b');
    const mk = (resolved) => {
      const s = conflictRepo({ base: { 'f.txt': file('x1', 'x2') }, ours: { 'f.txt': file('o1', 'o2') }, theirs: { 'f.txt': file('t1', 't2') } });
      return decide(s, resolveMerge(s.repo, { 'f.txt': resolved }));
    };
    const r = mk(file('o1', 't2'));
    isOk(r);
    assert.equal(r.blockCount, 2);
    isOk(mk(file('t1', 'o2')));
    isNo(mk(file('typed', 'o2')), 'not-selection');
  });
}

// Property test: random three-way merges over a small vocabulary with many repeated lines (the case that makes diff algorithms
// disagree). Whenever merge-tree conflicts, head = the marker blob with every block replaced by its ours lines (and, in a second
// run, by its theirs lines) must be a selection of the parsed blocks; every fifth conflicted case also goes through the whole
// resolutionReviewBase. A deterministic generator keeps a failure reproducible. One repo, every commit written by two
// `git fast-import` runs: spawning git is what costs time here.
test('resolutionReviewBase: random conflicts over repeated lines are eligible when every block is resolved to ours / to theirs', () => {
  let seed = 20261030;
  const rnd = (n) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 4294967296) * n);
  };
  const vocab = ['{', '}', '', 'return x;', 'if (a) {', 'foo();', 'bar();', 'x = 1;', '} else {', 'break;', 'i++;'];
  const pick = () => vocab[rnd(vocab.length)];
  const edit = (lines) => {
    const out = lines.slice();
    for (let n = 3 + rnd(6); n > 0; n--) {
      const at = rnd(out.length);
      const op = rnd(3);
      if (op === 0) out.splice(at, 0, pick());
      else if (op === 1 && out.length > 5) out.splice(at, 1);
      else out[at] = pick();
    }
    return out;
  };
  const OPEN_RE = /^<{7} /; const SEP_RE = /^={7}$/; const CLOSE_RE = /^>{7} /;
  const replaceBlocks = (marker, side) => {
    const out = []; let part = 'out';
    for (const line of marker.split('\n').slice(0, -1)) {
      if (OPEN_RE.test(line)) part = 'ours';
      else if (part === 'ours' && SEP_RE.test(line)) part = 'theirs';
      else if (part === 'theirs' && CLOSE_RE.test(line)) part = 'out';
      else if (part === 'out' || part === side) out.push(line);
    }
    return T(...out);
  };
  // one commit of a fast-import stream: ref, optional parents (a mark or a full sha), the content of f.txt
  const stream = [];
  const addCommit = (ref, parents, text) => {
    stream.push(`commit ${ref}\ncommitter T <t@example.invalid> 1000000000 +0000\ndata 1\nx\n`);
    parents.forEach((p, i) => stream.push(`${i === 0 ? 'from' : 'merge'} ${p}\n`));
    stream.push(`M 100644 inline f.txt\ndata ${Buffer.byteLength(text)}\n${text}\n`);
  };
  const repo = createTmpRepo();
  const o = { cwd: repo.dir };
  const N = 60;
  for (let i = 0; i < N; i++) {
    const base = Array.from({ length: 20 + rnd(21) }, pick);
    addCommit(`refs/cases/${i}/base`, [], T(...base));
    addCommit(`refs/cases/${i}/ours`, [`refs/cases/${i}/base`], T(...edit(base)));
    addCommit(`refs/cases/${i}/theirs`, [`refs/cases/${i}/base`], T(...edit(base)));
  }
  repo.git(['fast-import', '--quiet'], { input: stream.join('') });
  const sha = Object.fromEntries(repo.git(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/cases']).trim().split('\n').map((l) => l.split(' ')));

  const cases = [];
  for (let i = 0; i < N; i++) {
    const [from, tip] = [sha[`refs/cases/${i}/ours`], sha[`refs/cases/${i}/theirs`]];
    const merged = mergeTreeDetailed(from, tip, o);
    if (merged.clean) continue;
    const [c] = merged.conflicts;
    const [marker, s2, s3] = [`${merged.tree}:f.txt`, c.stages[2].oid, c.stages[3].oid].map((ref) => git(['cat-file', 'blob', ref], o));
    cases.push({ i, from, tip, marker, s2, s3 });
  }
  assert.ok(cases.length >= 20, `only ${cases.length} of ${N} random merges conflicted`);

  stream.length = 0;
  for (const k of cases) for (const side of ['ours', 'theirs']) addCommit(`refs/heads/head-${k.i}-${side}`, [k.from, k.tip], replaceBlocks(k.marker, side));
  repo.git(['fast-import', '--quiet'], { input: stream.join('') });
  const heads = Object.fromEntries(repo.git(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads']).trim().split('\n').map((l) => l.split(' ')));
  for (const k of cases) {
    for (const side of ['ours', 'theirs']) {
      const head = heads[`refs/heads/head-${k.i}-${side}`];
      const resolved = replaceBlocks(k.marker, side);
      const parsed = parseConflictBlocks(splitLines(k.marker), splitLines(k.s2), splitLines(k.s3), makeBudget(), { ours: k.from, theirs: k.tip });
      assert.ok(!parsed.reason && parsed.blocks.length > 0, `case ${k.i}: ${JSON.stringify(parsed.reason)}\n${k.marker}`);
      const sel = checkSelection(parsed, splitLines(resolved));
      assert.ok(sel.ok, `case ${k.i} (${side}): ${JSON.stringify(sel)}\n${k.marker}`);
      if (k.i % 5 === 0) {
        repo.git(['update-ref', 'refs/heads/main', k.tip]);
        const r = decide({ from: k.from, o }, head);
        assert.ok(!r.ineligible, `case ${k.i} (${side}): ${JSON.stringify(r)}\n${k.marker}`);
        assert.equal(r.blockCount, parsed.blocks.length);
      }
    }
  }
});

test('resolutionReviewBase: the step budget turns into ineligible, never a throw', () => {
  const s = conflictRepo({ base: { 'f.txt': T('top', 'x', 'bottom') }, ours: { 'f.txt': T('top', 'o', 'bottom') }, theirs: { 'f.txt': T('top', 't', 'bottom') } });
  const head = resolveMerge(s.repo, { 'f.txt': T('top', 'o', 'bottom') });
  isNo(decide({ ...s, o: { ...s.o, resolutionSearchBudget: 2 } }, head), 'search-cap');
});

// n conflict blocks, five unchanged lines apart (closer ones are merged into one block by git). Line i*5 is changed on both sides.
const manyLines = (name, n) => Array.from({ length: n * 5 }, (_, i) => (i % 5 === 0 ? `${name}${i}` : `keep${i}`));
const manyText = (name, n) => manyLines(name, n).join('\n') + '\n';

test('resolutionReviewBase: the totals are over every block (a drop in block 55 of 60 shows), not over a prefix', () => {
  const s = conflictRepo({ base: { 'f.txt': manyText('base', 60) }, ours: { 'f.txt': manyText('ours', 60) }, theirs: { 'f.txt': manyText('theirs', 60) } });
  const resolved = manyLines('theirs', 60);
  resolved[54 * 5] = 'ours270'; // keeps ours in block 55, so one line of theirs is dropped
  const head = resolveMerge(s.repo, { 'f.txt': resolved.join('\n') + '\n' });
  const r = decide(s, head);
  isOk(r);
  assert.deepEqual([r.blockCount, r.blocksWithDrops, r.droppedTheirsTotal], [60, 1, 1]);
  assert.deepEqual(r.blocks.filter((b) => b.droppedTheirs > 0), [{ path: 'f.txt', block: 55, droppedTheirs: 1 }]);
});

test('resolutionReviewBase: more than MAX_BLOCKS conflict blocks in a file is ineligible too-many-blocks, never a stack overflow', () => {
  const n = MAX_BLOCKS + 200;
  const s = conflictRepo({ base: { 'f.txt': manyText('base', n) }, ours: { 'f.txt': manyText('ours', n) }, theirs: { 'f.txt': manyText('theirs', n) } });
  const head = resolveMerge(s.repo, { 'f.txt': manyText('theirs', n) });
  isNo(decide(s, head), 'too-many-blocks');
});

test('resolutionReviewBase: more than MAX_BLOCKS conflict blocks in all (spread over files) is ineligible too-many-blocks', () => {
  const per = 300;
  const files = (name) => Object.fromEntries([1, 2, 3, 4].map((k) => [`f${k}.txt`, manyText(name, per)]));
  const s = conflictRepo({ base: { ...files('base') }, ours: { ...files('ours') }, theirs: { ...files('theirs') } });
  const head = resolveMerge(s.repo, files('theirs'));
  isNo(decide(s, head), 'too-many-blocks');
});

test('resolutionReviewBase: a RangeError from the block check is ineligible, not a crash', () => {
  // Cannot be provoked from a real repo any more (the block cap), so reach for the last line of defence directly: a head whose
  // blob read throws a RangeError is what an overflow looks like to the caller.
  const s = conflictRepo({ base: { 'f.txt': T('top', 'x', 'bottom') }, ours: { 'f.txt': T('top', 'o', 'bottom') }, theirs: { 'f.txt': T('top', 't', 'bottom') } });
  const head = resolveMerge(s.repo, { 'f.txt': T('top', 'o', 'bottom') });
  const o = { ...s.o, get resolutionSearchBudget() { throw new RangeError('Maximum call stack size exceeded'); } };
  isNo(decide({ ...s, o }, head), 'too-many-blocks');
});

test('resolutionReviewBase: a git error (unknown commit) is ineligible, not a throw', () => {
  const s = conflictRepo({ base: { 'f.txt': T('top', 'x', 'bottom') }, ours: { 'f.txt': T('top', 'o', 'bottom') }, theirs: { 'f.txt': T('top', 't', 'bottom') } });
  const r = resolutionReviewBase({ from: s.from, forkPoint: s.tip, head: 'f'.repeat(40), baseRef: 'main' }, s.o);
  isNo(r, 'git-error');
});

test('resolutionReviewBase: the user\'s merge.conflictStyle does not change the marker tree', () => {
  const s = conflictRepo({ base: { 'f.txt': T('top', 'x', 'bottom') }, ours: { 'f.txt': T('top', 'o', 'bottom') }, theirs: { 'f.txt': T('top', 't', 'bottom') } });
  const head = resolveMerge(s.repo, { 'f.txt': T('top', 'o', 'bottom') });
  const plain = decide(s, head);
  isOk(plain);
  s.repo.git(['config', 'merge.conflictStyle', 'zdiff3']);
  s.repo.git(['config', 'merge.renormalize', 'true']);
  assert.deepEqual(decide(s, head), plain);
});

// ---------- the line logic ----------

test('splitLines keeps terminators, a missing final one, and does not split on U+2028', () => {
  assert.deepEqual(splitLines('a\r\nb\n c'), ['a\r\n', 'b\n', ' c']);
  assert.deepEqual(splitLines(''), []);
  assert.deepEqual(splitLines('a\n'), ['a\n']);
});

test('interleave: subsequence interleavings, order preserved, dropped count is the most lines of theirs that can be dropped', () => {
  const l = (...x) => x.map((s) => `${s}\n`);
  assert.deepEqual(interleave(l('b', 'a', 'b'), l('a', 'b'), l('b', 'a')), { ok: true, droppedTheirs: 1 });
  assert.equal(interleave(l('b', 'a'), l('a', 'b'), l('c')).ok, false);
  assert.equal(interleave(l('x'), l('a'), l('b')).ok, false);
  assert.deepEqual(interleave([], l('a'), l('b', 'c')), { ok: true, droppedTheirs: 2 });
  assert.deepEqual(interleave(l('a'), l('a'), l('a')), { ok: true, droppedTheirs: 1 });
});

test('checkSelection / interleave: the budget is charged per line of work, so a block of ~20k lines is a verdict or a SearchCap within seconds', () => {
  const l = (x) => `${x}\n`;
  const n = 20_000;
  const run1 = (fn) => {
    const t0 = Date.now();
    let out;
    try { out = fn(); } catch (err) { if (!(err instanceof SearchCap)) throw err; out = 'cap'; }
    assert.ok(Date.now() - t0 < 10_000, `took ${Date.now() - t0} ms`);
    return out;
  };
  const same = Array.from({ length: n }, () => l('s'));
  const uniq = (name) => Array.from({ length: n }, (_, i) => l(`${name}${i}`));
  // identical lines everywhere: many placements, long position lists
  assert.equal(run1(() => interleave(same, same, same)), 'cap');
  assert.equal(run1(() => interleave(Array.from({ length: 5 * n }, () => l('s')), Array.from({ length: 6 * n }, () => l('s')), [l('s'), l('s'), l('s')])), 'cap');
  // a long outside that matches for thousands of candidate ends before it fails
  const O = [...Array.from({ length: 5000 }, () => l('mid')), l('x')];
  const mids = same.map(() => l('mid'));
  const parsed = { outsides: [[l('top')], O, [l('bottom')]], blocks: [{ ours: mids, theirs: mids }, { ours: [l('z')], theirs: [l('y')] }] };
  assert.equal(run1(() => checkSelection(parsed, [l('top'), ...mids, ...mids, l('bottom')])), 'cap');
  // a block that is just big and unique is still decided (eligible), well inside the default budget
  const ours = uniq('o');
  const big = { outsides: [[l('top')], [l('bottom')]], blocks: [{ ours, theirs: uniq('t') }] };
  assert.deepEqual(run1(() => checkSelection(big, [l('top'), ...ours, l('bottom')])), { ok: true, droppedTheirs: [n] });
});

test('checkSelection: a candidate end costs steps for the lines it compares and copies, and a marker scan is not repeated per end', () => {
  const l = (x) => `${x}\n`;
  let spent = 0;
  const counting = (k = 1) => { spent += k; };
  const O = [...Array.from({ length: 2000 }, () => l('mid')), l('x')];
  const mids = Array.from({ length: 3000 }, () => l('mid'));
  const parsed = { outsides: [[l('top')], O, [l('bottom')]], blocks: [{ ours: mids, theirs: mids }, { ours: [l('z')], theirs: [l('y')] }] };
  checkSelection(parsed, [l('top'), ...mids, ...mids, l('bottom')], counting);
  assert.ok(spent > 2000 * 1000, `only ${spent} steps charged for millions of line comparisons`);
});

test('checkSelection: the position maps of a block are built once and charged once, not rebuilt for every candidate end', () => {
  const l = (x) => `${x}\n`;
  let spent = 0;
  const counting = (k = 1) => { spent += k; };
  const N = 2000;
  const K = 200;
  const ours = Array.from({ length: N }, (_, i) => l(`u${i}`));
  const theirs = Array.from({ length: N }, (_, i) => l(`v${i}`));
  // every 'm' is a candidate end (outside = one 'm'), each cut by interleave after a few lines
  const parsed = { outsides: [[l('top')], [l('m')], [l('bottom')]], blocks: [{ ours, theirs }, { ours: [l('z')], theirs: [l('y')] }] };
  const head = [l('top'), l('u0'), ...Array.from({ length: K }, () => l('m')), l('bottom')];
  checkSelection(parsed, head, counting);
  assert.ok(spent >= 2 * N, `the maps over ${2 * N} lines were never charged (${spent} steps)`);
  assert.ok(spent < 40 * N, `${spent} steps: the maps look rebuilt (and charged) per candidate end`);
  spent = 0;
  interleave([l('u0')], ours, theirs, counting);
  assert.ok(spent >= 2 * N, `interleave on its own must charge its map build (${spent})`);
});

test('parseConflictBlocks: 5000 blocks is "too-many-blocks" at once (no recursion, no throw); the limit itself still parses', () => {
  const l = (...x) => x.map((s) => `${s}\n`);
  const build = (n) => {
    const marker = []; const s2 = []; const s3 = [];
    for (let i = 0; i < n; i++) {
      marker.push(...l('<<<<<<< a', `o${i}`, '=======', `t${i}`, '>>>>>>> b', 'sep'));
      s2.push(...l(`o${i}`, 'sep'));
      s3.push(...l(`t${i}`, 'sep'));
    }
    return [marker, s2, s3];
  };
  assert.deepEqual(parseConflictBlocks(...build(5000), makeBudget(), AB), { reason: 'too-many-blocks' });
  assert.equal(parseConflictBlocks(...build(MAX_BLOCKS), makeBudget(), AB).blocks.length, MAX_BLOCKS);
});

test('parseConflictBlocks fast path: clean hunks outside the blocks parse against the raw stage blobs; sides must be in-order runs of their blob', () => {
  const l = (...x) => x.map((s) => `${s}\n`);
  // M holds clean hunks (m1 from main, p1 from the PR) that are in neither stage blob as they are; both blocks are runs of S2 / S3.
  const M = l('top', 'm1', '<<<<<<< a', 'o1', 'o2', '=======', 't1', '>>>>>>> b', 'mid', '<<<<<<< a', 'o3', '=======', '>>>>>>> b', 'p1', 'bottom');
  const S2 = l('top', 'o0', 'o1', 'o2', 'mid', 'o3', 'bottom');
  const S3 = l('top', 'm0', 't1', 'mid', 'bottom');
  const p = parseConflictBlocks(M, S2, S3, makeBudget(), AB);
  assert.deepEqual(p.blocks, [{ ours: l('o1', 'o2'), theirs: l('t1') }, { ours: l('o3'), theirs: [] }]);
  assert.deepEqual(p.outsides, [l('top', 'm1'), l('mid'), l('p1', 'bottom')]);
  // a side line that is not in its blob (or only out of order) is not a fast-path parse: it falls back to the exact parser, which fails here
  assert.deepEqual(parseConflictBlocks(M, l('top', 'o0', 'o1', 'mid', 'o3', 'bottom'), S3, makeBudget(), AB), { reason: 'no-parse' });
  assert.deepEqual(parseConflictBlocks(M, l('top', 'o3', 'o1', 'o2', 'mid', 'bottom'), S3, makeBudget(), AB), { reason: 'no-parse' });
  // any other marker-shaped line anywhere skips the fast path
  const extra = l('top', 'm1', '<<<<<<< a', 'o1', '=======', '=======', 't1', '>>>>>>> b', 'bottom');
  assert.deepEqual(parseConflictBlocks(extra, l('top', 'o1', '=======', 'bottom'), l('top', 't1', 'bottom'), makeBudget(), AB), { reason: 'no-parse' });
  assert.deepEqual(parseConflictBlocks(l('<<<<<<< a', 'o', '||||||| base', 'x', '=======', 't', '>>>>>>> b'), l('o'), l('t'), makeBudget(), AB), { reason: 'no-parse' });
  // git's added newline: a side blob without a final newline; the block's own line is the blob's bytes
  const e = parseConflictBlocks(l('top', '<<<<<<< a', 'o', '=======', 't', '>>>>>>> b', 'm9'), [...l('top', 'x'), 'o'], l('top', 't', 'z'), makeBudget(), AB);
  assert.deepEqual(e.blocks, [{ ours: ['o'], theirs: l('t') }]);
});

test('parseConflictBlocks: no markers is zero blocks (a conflicted file without a block is ineligible upstream); a stage mismatch is no parse', () => {
  const l = (...x) => x.map((s) => `${s}\n`);
  const same = l('a', 'b');
  assert.deepEqual(parseConflictBlocks(same, same, same, makeBudget(), AB).blocks, []);
  assert.deepEqual(parseConflictBlocks(l('a', 'q'), same, same, makeBudget(), AB), { reason: 'no-parse' });
  const marker = l('top', '<<<<<<< aaa', 'o', '=======', 't', '>>>>>>> bbb', 'bottom');
  const p = parseConflictBlocks(marker, l('top', 'o', 'bottom'), l('top', 't', 'bottom'), makeBudget(), { ours: 'aaa', theirs: 'bbb' });
  assert.deepEqual(p.blocks, [{ ours: l('o'), theirs: l('t') }]);
  assert.deepEqual(p.outsides, [l('top'), l('bottom')]);
  assert.equal(checkSelection(p, l('top', 't', 'bottom')).ok, true);
  assert.equal(checkSelection(p, l('top', 'q', 'bottom')).ok, false);
  assert.throws(() => makeBudget(1)(2), /budget/);
});

// ---------- reviewPatch ----------

test('reviewPatch: a textconv attribute does not blank the patch', () => {
  const repo = createTmpRepo();
  repo.write('f.txt', T('one'));
  const a = repo.commit('one');
  repo.write('f.txt', T('two'));
  const b = repo.commit('two');
  mkdirSync(join(repo.dir, '.git', 'info'), { recursive: true });
  writeFileSync(join(repo.dir, '.git', 'info', 'attributes'), 'f.txt diff=blank\n');
  repo.git(['config', 'diff.blank.textconv', 'echo same #']);
  assert.match(reviewPatch(a, b, { cwd: repo.dir }).patch, /^\+two$/m);
});

// ---------- ensureReviewBase ----------

// A clone has the commits but not the trial-merge trees, which were never reachable from a ref.
function cloneOf(repo) {
  const dir = mkdtempSync(join(tmpdir(), 'cp-clone-'));
  const r = run('git', ['clone', '-q', '--no-local', repo.dir, join(dir, 'c')], { cwd: dir });
  assert.equal(r.code, 0, r.stderr);
  return { dir: join(dir, 'c'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
const roundOf = (s, r, head) => ({
  reviewBase: r.base, reviewBaseKind: 'resolution', fromHead: s.from, forkPoint: mergeBase('main', head, s.o), conflicted: r.conflicted,
});

test('ensureReviewBase: an existing base is returned untouched; a missing resolution base is rebuilt on a fresh clone with the same id', () => {
  const s = conflictRepo({ base: { 'f.txt': T('top', 'x', 'bottom') }, ours: { 'f.txt': T('top', 'o', 'bottom') }, theirs: { 'f.txt': T('top', 't', 'bottom') } });
  const head = resolveMerge(s.repo, { 'f.txt': T('top', 'o', 'bottom') });
  const r = decide(s, head);
  isOk(r);
  const round = roundOf(s, r, head);
  assert.equal(ensureReviewBase(round, s.o), r.base);
  const clone = cloneOf(s.repo);
  try {
    const co = { cwd: clone.dir };
    assert.notEqual(run('git', ['cat-file', '-e', r.base], { cwd: clone.dir }).code, 0, 'the clone must lack the marker tree');
    assert.equal(ensureReviewBase(round, co), r.base);
    assert.equal(run('git', ['cat-file', '-e', r.base], { cwd: clone.dir }).code, 0);
    // A clone whose user config says zdiff3 / renormalize rebuilds the same tree (forced config).
    const clone2 = cloneOf(s.repo);
    try {
      run('git', ['config', 'merge.conflictStyle', 'zdiff3'], { cwd: clone2.dir });
      run('git', ['config', 'merge.renormalize', 'true'], { cwd: clone2.dir });
      assert.equal(ensureReviewBase(round, { cwd: clone2.dir }), r.base);
    } finally { clone2.cleanup(); }
  } finally { clone.cleanup(); }
});

test('ensureReviewBase: a rebuild that gives another tree id is review-base-unavailable (never a silent fallback)', () => {
  const s = conflictRepo({ base: { 'f.txt': T('top', 'x', 'bottom') }, ours: { 'f.txt': T('top', 'o', 'bottom') }, theirs: { 'f.txt': T('top', 't', 'bottom') } });
  const head = resolveMerge(s.repo, { 'f.txt': T('top', 'o', 'bottom') });
  const r = decide(s, head);
  const round = { ...roundOf(s, r, head), reviewBase: 'a'.repeat(40) };
  assert.throws(() => ensureReviewBase(round, s.o), (e) => e instanceof ReviewBaseUnavailable && e.code === 'review-base-unavailable' && /conflictStyle|attributes/.test(e.message));
});

test('ensureReviewBase: an attribute on a conflicted path in this clone makes the rebuild unavailable', () => {
  const s = conflictRepo({ base: { 'f.txt': T('top', 'x', 'bottom') }, ours: { 'f.txt': T('top', 'o', 'bottom') }, theirs: { 'f.txt': T('top', 't', 'bottom') } });
  const head = resolveMerge(s.repo, { 'f.txt': T('top', 'o', 'bottom') });
  const r = decide(s, head);
  const clone = cloneOf(s.repo);
  try {
    mkdirSync(join(clone.dir, '.git', 'info'), { recursive: true });
    writeFileSync(join(clone.dir, '.git', 'info', 'attributes'), 'f.txt merge=union\n');
    assert.throws(() => ensureReviewBase(roundOf(s, r, head), { cwd: clone.dir }), (e) => e.code === 'review-base-unavailable' && /merge=union/.test(e.message));
  } finally { clone.cleanup(); }
});

test('ensureReviewBase: a missing synthetic base is rebuilt (same id); other kinds are returned as they are', () => {
  const s = conflictRepo({ base: { 'a.txt': T('x') }, ours: { 'b.txt': T('y') }, theirs: { 'c.txt': T('z') } });
  const synthetic = mergeTree(s.from, 'main', s.o);
  assert.equal(synthetic.clean, true);
  const round = { reviewBase: synthetic.tree, reviewBaseKind: 'synthetic', fromHead: s.from, forkPoint: revParse('main', s.o) };
  const clone = cloneOf(s.repo);
  try {
    assert.equal(ensureReviewBase(round, { cwd: clone.dir }), synthetic.tree);
    assert.throws(() => ensureReviewBase({ ...round, reviewBase: 'b'.repeat(40) }, { cwd: clone.dir }), (e) => e.code === 'review-base-unavailable');
  } finally { clone.cleanup(); }
  assert.equal(ensureReviewBase({ reviewBase: 'c'.repeat(40), reviewBaseKind: 'whole-pr', fromHead: s.from }, s.o), 'c'.repeat(40));
  assert.equal(ensureReviewBase({ fromHead: s.from }, s.o), s.from);
});

// ---------- #188: output past the buffer limit is never a conflict ----------

test('mergeTree / mergeTreeDetailed: an overBuffer run throws, never reports conflicts (exit 1) or a clean merge (a raced exit 0)', () => {
  const tree = 'a'.repeat(40);
  for (const [label, result] of [
    ['exit 1', { code: 1, stdout: `${tree}\n`, stderr: '', timedOut: false, signal: null, overBuffer: true }],
    ['raced exit 0', { code: 0, stdout: `${tree}\n`, stderr: '', timedOut: false, signal: null, overBuffer: true }],
    ['killed child, exit 1', { code: 1, stdout: `${tree}\n`, stderr: '', timedOut: false, signal: 'SIGKILL', overBuffer: false }],
  ]) {
    const seam = { run: () => result };
    assert.throws(() => mergeTree('main', 'feat', seam), (e) => e.name === 'GitError' && e.abnormal === true, `mergeTree ${label}`);
    assert.throws(() => mergeTreeDetailed('main', 'feat', seam), (e) => e.name === 'GitError' && e.abnormal === true, `mergeTreeDetailed ${label}`);
  }
  // sanity: the same stdout without the flag still reads as conflicts, so the throw above is the flag's doing
  assert.equal(mergeTree('main', 'feat', { run: () => ({ code: 1, stdout: `${'a'.repeat(40)}\n`, stderr: '', timedOut: false, signal: null }) }).clean, false);
});

// ---------- text / eol attributes do not make a resolution round ineligible ----------

const infoAttributes = (dir, lines) => {
  mkdirSync(join(dir, '.git', 'info'), { recursive: true });
  writeFileSync(join(dir, '.git', 'info', 'attributes'), lines === null ? '' : `${lines}\n`);
};
const fileOf = (s, name) => ({
  base: { [name]: T('top', 'x', 'bottom') }, ours: { [name]: T('top', 'o', 'bottom') }, theirs: { [name]: T('top', 't', 'bottom') },
});
const oneConflict = () => conflictRepo(fileOf(null, 'f.txt'));
const catBlobs = (repo, rev, path) => repo.git(['cat-file', 'blob', `${rev}:${path}`]);

test('mergeTreeDetailed: text / eol attributes and core.autocrlf do not change the trial merge (tree id and conflict list), for LF, CRLF and mixed blobs', () => {
  const lf = (...ls) => ls.map((l) => `${l}\n`).join('');
  const crlf = (...ls) => ls.map((l) => `${l}\r\n`).join('');
  const mixed = (a, b, c) => `${a}\r\n${b}\n${c}\r\n`;
  const inputs = {
    lf: [lf('top', 'x', 'bottom'), lf('top', 'o', 'bottom'), lf('top', 't', 'bottom')],
    crlf: [crlf('top', 'x', 'bottom'), crlf('top', 'o', 'bottom'), crlf('top', 't', 'bottom')],
    mixed: [mixed('top', 'x', 'bottom'), mixed('top', 'o', 'bottom'), mixed('top', 't', 'bottom')],
  };
  const attrLines = ['* text', '* text eol=lf', '* text eol=crlf', '* eol=crlf', '* text=auto', '* -text'];
  for (const [kind, [base, ours, theirs]] of Object.entries(inputs)) {
    // The commits come first (repo.commit is `git add -A`, which would normalise at check-in), attributes / autocrlf after.
    const s = conflictRepo({ base: { 'f.txt': base }, ours: { 'f.txt': ours }, theirs: { 'f.txt': theirs } });
    const fromFull = revParse(s.from, s.o);
    const tipFull = revParse('main', s.o);
    for (const [rev, expected] of [[fromFull, ours], [tipFull, theirs]]) {
      const blob = catBlobs(s.repo, rev, 'f.txt');
      assert.equal(blob, expected, `${kind}: committed blob bytes`);
      assert.equal(blob.includes('\r\n'), kind !== 'lf', `${kind}: CRLF presence in the committed blob`);
    }
    const baseline = mergeTreeDetailed(fromFull, tipFull, s.o);
    assert.equal(baseline.clean, false);
    assert.equal(baseline.conflicts.length, 1);
    assert.equal(baseline.conflicts[0].path, 'f.txt');
    // Positive control: merge-tree really reads .git/info/attributes here, so the equivalence assertions below are not vacuous.
    infoAttributes(s.repo.dir, 'f.txt merge=union');
    const withUnion = mergeTreeDetailed(fromFull, tipFull, s.o);
    assert.equal(withUnion.clean, true, `${kind}: merge=union in info/attributes resolves the conflict`);
    assert.notEqual(withUnion.tree, baseline.tree, `${kind}: the union attribute changes the trial tree`);
    infoAttributes(s.repo.dir, null);
    assert.equal(mergeTreeDetailed(fromFull, tipFull, s.o).tree, baseline.tree, `${kind}: emptying info/attributes brings the baseline back`);
    const shape = (m) => JSON.stringify({ tree: m.tree, clean: m.clean, conflicts: m.conflicts, messages: m.messages });
    for (const autocrlf of ['false', 'true', 'input']) {
      s.repo.git(['config', 'core.autocrlf', autocrlf]);
      for (const line of attrLines) {
        infoAttributes(s.repo.dir, line);
        assert.equal(shape(mergeTreeDetailed(fromFull, tipFull, s.o)), shape(baseline), `${kind}, autocrlf=${autocrlf}, attributes "${line}"`);
        assert.equal(mergeTree(fromFull, tipFull, s.o).tree, baseline.tree, `${kind} mergeTree, autocrlf=${autocrlf}, attributes "${line}"`);
      }
      infoAttributes(s.repo.dir, null);
    }
    s.repo.git(['config', 'core.autocrlf', 'false']);
  }
});

test('mergeTreeDetailed: the user\'s merge.default does not change the trial merge (pinned to text)', () => {
  const s = oneConflict();
  const fromFull = revParse(s.from, s.o);
  const tipFull = revParse('main', s.o);
  const baseline = mergeTreeDetailed(fromFull, tipFull, s.o);
  assert.equal(baseline.clean, false);
  for (const driver of ['union', 'binary']) {
    s.repo.git(['config', 'merge.default', driver]);
    const m = mergeTreeDetailed(fromFull, tipFull, s.o);
    assert.equal(m.tree, baseline.tree, `merge.default=${driver}`);
    assert.equal(m.clean, false, `merge.default=${driver}`);
  }
});

for (const line of ['* text eol=lf', '* text', '* -text', '* text=auto', '* eol=crlf']) {
  test(`resolutionReviewBase: a conflicted file under "${line}" resolved by choosing lines is eligible`, () => {
    const s = oneConflict();
    infoAttributes(s.repo.dir, line);
    const head = resolveMerge(s.repo, { 'f.txt': T('top', 'o', 'bottom') });
    isOk(decide(s, head));
  });
}

test('resolutionReviewBase: under "* text eol=lf", a resolution whose head blob has CRLF line endings (no check-in conversion) is ineligible', () => {
  const s = oneConflict();
  infoAttributes(s.repo.dir, '* text eol=lf');
  try { s.repo.git(['merge', '--no-ff', '-q', '-m', 'merge main', 'main']); } catch { /* conflict */ }
  const crlfText = 'top\r\no\r\nbottom\r\n';
  const oid = s.repo.git(['hash-object', '-w', '--no-filters', '--stdin'], { input: crlfText }).trim();
  s.repo.git(['update-index', '--add', '--cacheinfo', `100644,${oid},f.txt`]);
  s.repo.git(['commit', '-q', '-m', 'merge main, resolved with CRLF']);
  const head = revParse('HEAD', s.o);
  const blob = catBlobs(s.repo, head, 'f.txt');
  assert.equal(blob, crlfText);
  assert.ok(blob.includes('\r\n'), 'the committed head blob must hold CRLF bytes');
  const r = decide(s, head);
  assert.ok(typeof r.ineligible === 'string' && !r.ineligible.startsWith('attributes'), JSON.stringify(r));
  isNo(r, 'outside-edit');
});

for (const [attr, shown] of [['merge=text', 'merge=text'], ['conflict-marker-size=10', 'conflict-marker-size=10'], ['diff=foo', 'diff=foo']]) {
  test(`resolutionReviewBase: ${attr} on an otherwise eligible conflict is ineligible with the attribute named`, () => {
    const s = oneConflict();
    const head = resolveMerge(s.repo, { 'f.txt': T('top', 'o', 'bottom') });
    isOk(decide(s, head)); // the same conflict is eligible without the attribute
    infoAttributes(s.repo.dir, `f.txt ${attr}`);
    const r = decide(s, head);
    isNo(r, 'attributes');
    assert.ok(r.ineligible.includes(`f.txt has attribute ${shown}`), JSON.stringify(r));
  });
}

test('resolutionReviewBase: a strict attribute stays ineligible even next to tolerated text / eol ones', () => {
  const s = oneConflict();
  const head = resolveMerge(s.repo, { 'f.txt': T('top', 'o', 'bottom') });
  infoAttributes(s.repo.dir, '* text eol=lf\nf.txt merge=text');
  isNo(decide(s, head), 'attributes');
});

test('ensureReviewBase: a resolution base is rebuilt on a clone whose info/attributes say "* text eol=lf" (same tree id)', () => {
  const s = oneConflict();
  const head = resolveMerge(s.repo, { 'f.txt': T('top', 'o', 'bottom') });
  const r = decide(s, head);
  isOk(r);
  const clone = cloneOf(s.repo);
  try {
    infoAttributes(clone.dir, '* text eol=lf');
    run('git', ['config', 'core.autocrlf', 'true'], { cwd: clone.dir });
    assert.equal(ensureReviewBase(roundOf(s, r, head), { cwd: clone.dir }), r.base);
  } finally { clone.cleanup(); }
});

test('ensureReviewBase: merge=text on a conflicted path is unavailable, and the message names the pins and the strict attribute list', () => {
  const s = oneConflict();
  const head = resolveMerge(s.repo, { 'f.txt': T('top', 'o', 'bottom') });
  const r = decide(s, head);
  const clone = cloneOf(s.repo);
  try {
    infoAttributes(clone.dir, 'f.txt merge=text');
    assert.throws(() => ensureReviewBase(roundOf(s, r, head), { cwd: clone.dir }), (e) => {
      assert.equal(e.code, 'review-base-unavailable');
      assert.match(e.message, /f\.txt has attribute merge=text/);
      assert.match(e.message, /core\.autocrlf/);
      assert.match(e.message, /merge\.default/);
      assert.match(e.message, /merge, conflict-marker-size, diff attributes/);
      assert.doesNotMatch(e.message, /text, eol/);
      return true;
    });
  } finally { clone.cleanup(); }
});

// ---------- conflictReviewBase (the counted 'conflict' round, #423) ----------

const cdecide = ({ from, o }, head, baseRef = 'main') => conflictReviewBase({ from, forkPoint: mergeBase('main', head, o), head, baseRef }, o);
const cOk = (r) => assert.ok(!r.unavailable && r.base, `expected admitted, got ${JSON.stringify(r)}`);
const cNo = (r, code, mention) => {
  assert.ok(typeof r.unavailable === 'string' && r.unavailable.startsWith(code), `expected ${code}, got ${JSON.stringify(r)}`);
  if (mention) assert.ok(r.unavailable.includes(mention), `expected the reason to name ${mention}: ${r.unavailable}`);
};
const patchOf = (s, r, head) => git(['diff', r.base, head], s.o);
const mergeLeavingMarkers = (repo) => { try { repo.git(['merge', '--no-ff', '-q', '-m', 'merge main', 'main']); } catch { /* the conflict is the point */ } };
const readWork = (repo, p) => readFileSync(join(repo.dir, p), 'utf8');
const twelve = (tag, k) => T(...Array.from({ length: 12 }, (_, i) => (i === k ? `${tag} edited` : `line ${i}`)));
const GAP = ['mid1', 'mid2', 'mid3', 'mid4', 'mid5', 'mid6', 'mid7', 'mid8'];
const twoBlockRepo = () => conflictRepo({
  base: { 'f.txt': T('top', 'x1', ...GAP, 'x2', 'bottom') },
  ours: { 'f.txt': T('top', 'o1', ...GAP, 'o2', 'bottom') },
  theirs: { 'f.txt': T('top', 't1', ...GAP, 't2', 'bottom') },
});
const firstBlock = /<{7} [^\n]*\n[\s\S]*?>{7} [^\n]*\n/;
const markerBlob = (s, p) => {
  const d = mergeTreeDetailed(revParse(s.from, s.o), revParse('main', s.o), s.o);
  return git(['cat-file', 'blob', `${d.tree}:${p}`], s.o);
};

test('conflictReviewBase: a content conflict resolved with a typed line plus an own commit after the merge: the base is the marker tree, the patch shows both, and main-only changes stay out', () => {
  // Prevents: the next round reviewing the whole PR (or main's own commits) after a conflicting merge, or hiding the typed line.
  const s = conflictRepo({
    base: { 'f.txt': T('top', 'x', 'bottom'), 'main-only.txt': T('m') },
    ours: { 'f.txt': T('top', 'o', 'bottom') },
    theirs: { 'f.txt': T('top', 't', 'bottom'), 'main-only.txt': T('m2') },
  });
  resolveMerge(s.repo, { 'f.txt': T('top', 'typed by the resolver', 'bottom') });
  s.repo.write('own.txt', T('an own commit after the merge'));
  const head = s.repo.commit('own commit');
  const r = cdecide(s, head);
  cOk(r);
  assert.deepEqual(r.conflicted, ['f.txt']);
  assert.equal(r.conflictedCount, 1);
  assert.deepEqual(r.records, []);
  const patch = patchOf(s, r, head);
  assert.match(patch, /^\+typed by the resolver$/m);
  assert.match(patch, /^\+\+\+ b\/own\.txt$/m);
  assert.doesNotMatch(patch, /main-only/);
  assert.equal(git(['cat-file', 'blob', `${r.base}:main-only.txt`], s.o), T('m2'));
});

test('conflictReviewBase: the #2395 shape with no own commit: the content resolution is in the patch and the moved file has a file-location record naming where head put it', () => {
  // Prevents: an (almost) empty patch that hides a file a directory rename moved under the PR's feet.
  const s = conflictRepo({
    base: { 'dir/y': twelve('y', -1), 'f.txt': T('top', 'x', 'bottom') },
    ours: { 'dir/x': twelve('x', -1), 'f.txt': T('top', 'o', 'bottom') },
    theirs: { 'dir/y': null, 'new/y': twelve('y', -1), 'f.txt': T('top', 't', 'bottom') },
  });
  const head = resolveMerge(s.repo, { 'f.txt': T('top', 'o', 'bottom') });
  const r = cdecide(s, head);
  cOk(r);
  assert.deepEqual(r.conflicted.sort(), ['f.txt', 'new/x']);
  assert.match(patchOf(s, r, head), /^ f\.txt|^\+\+\+ b\/f\.txt$/m);
  assert.equal(r.records.length, 1);
  const [rec] = r.records;
  assert.equal(rec.path, 'new/x');
  assert.ok(rec.types.includes('CONFLICT (directory rename suggested)'), JSON.stringify(rec.types));
  assert.ok(rec.messages.length > 0 && rec.messages.every((m) => !m.includes('\n') && m.length <= 300), JSON.stringify(rec.messages));
  assert.deepEqual(Object.keys(rec.stages), ['2']);
  const ours = git(['rev-parse', `${s.from}:dir/x`], s.o).trim();
  assert.equal(rec.stages[2].oid, ours);
  assert.deepEqual(rec.head, { mode: '100644', oid: ours });
  assert.equal(rec.headEquals, 'ours');
  assert.deepEqual(rec.heads, [{ path: 'new/x', mode: '100644', oid: ours }, { path: 'dir/x', absent: true }]);
});

test('conflictReviewBase: modify/delete where head keeps the PR\'s file, and a binary conflict keeping ours, each get a record (they are not in the patch)', () => {
  // Prevents: a deleted-on-main file or a kept binary choice that no reviewer can see because git already wrote it into the marker tree.
  const s = conflictRepo({
    base: { 'f.txt': T('top', 'x', 'bottom'), 'del.txt': T('d'), 'b.dat': Buffer.from('a\0x\n') },
    ours: { 'f.txt': T('top', 'o', 'bottom'), 'del.txt': T('d modified by the PR'), 'b.dat': Buffer.from('a\0o\n') },
    theirs: { 'f.txt': T('top', 't', 'bottom'), 'del.txt': null, 'b.dat': Buffer.from('a\0t\n') },
  });
  const head = resolveMerge(s.repo, { 'f.txt': T('top', 'o', 'bottom') });
  const r = cdecide(s, head);
  cOk(r);
  const del = r.records.find((x) => x.path === 'del.txt');
  const bin = r.records.find((x) => x.path === 'b.dat');
  assert.ok(del && bin, JSON.stringify(r.records));
  assert.ok(del.types.includes('CONFLICT (modify/delete)'));
  assert.deepEqual(Object.keys(del.stages).sort(), ['1', '2']);
  assert.equal(del.headEquals, 'ours');
  assert.ok(bin.types.includes('CONFLICT (binary)'));
  assert.equal(bin.headEquals, 'ours');
  assert.ok(!r.records.some((x) => x.path === 'f.txt'), 'a plain text conflict is shown by the patch, not a record');
});

test('conflictReviewBase: head keeps the markers of a text conflict (a real merge\'s or a pasted trial blob\'s) -> evidence', () => {
  // Prevents: a conflict "resolved" by committing its markers hiding behind a patch that only shows the other file's resolution.
  const mk = () => conflictRepo({
    base: { 'a.txt': T('top', 'x', 'bottom'), 'b.txt': T('top', 'x', 'bottom') },
    ours: { 'a.txt': T('top', 'o', 'bottom'), 'b.txt': T('top', 'o', 'bottom') },
    theirs: { 'a.txt': T('top', 't', 'bottom'), 'b.txt': T('top', 't', 'bottom') },
  });
  const real = mk();
  mergeLeavingMarkers(real.repo);
  assert.match(readWork(real.repo, 'b.txt'), /^<{7} HEAD$/m, 'a real merge labels its markers HEAD / main');
  real.repo.write('a.txt', T('top', 'o', 'bottom'));
  cNo(cdecide(real, real.repo.commit('merge main, b.txt keeps its markers')), 'evidence', 'b.txt');

  const pasted = mk();
  const blob = markerBlob(pasted, 'b.txt');
  assert.match(blob, /^<{7} [0-9a-f]{40}/m, 'the trial tree labels its markers with full commit ids');
  const head = resolveMerge(pasted.repo, { 'a.txt': T('top', 'o', 'bottom'), 'b.txt': blob });
  cNo(cdecide(pasted, head), 'evidence', 'b.txt');
});

test('conflictReviewBase: one file with two separated blocks: the first resolved and the second committed with its markers -> evidence; both resolved -> admitted', () => {
  // Prevents: one resolved block hiding another left as committed markers (the patch is non-empty either way).
  const probe = twoBlockRepo();
  const d = mergeTreeDetailed(revParse(probe.from, probe.o), revParse('main', probe.o), probe.o);
  assert.ok(d.conflicts[0].types.includes('Auto-merging') && d.conflicts[0].types.includes('CONFLICT (contents)'), JSON.stringify(d.conflicts[0].types));

  const half = twoBlockRepo();
  mergeLeavingMarkers(half.repo);
  half.repo.write('f.txt', readWork(half.repo, 'f.txt').replace(firstBlock, T('o1')));
  cNo(cdecide(half, half.repo.commit('first block resolved only')), 'evidence', 'f.txt');

  const both = twoBlockRepo();
  mergeLeavingMarkers(both.repo);
  both.repo.write('f.txt', readWork(both.repo, 'f.txt').replace(firstBlock, T('o1')).replace(firstBlock, T('t2')));
  cOk(cdecide(both, both.repo.commit('both blocks resolved')));
});

test('conflictReviewBase: an add/add text conflict is a record, and one left as its trial-tree markers is evidence', () => {
  // Prevents: an add/add file (no base stage) treated as a plain text conflict, or its unresolved markers passing because it has a record.
  const mk = () => conflictRepo({
    base: { 'f.txt': T('top', 'x', 'bottom') },
    ours: { 'n.txt': T('o'), 'f.txt': T('top', 'o', 'bottom') },
    theirs: { 'n.txt': T('t'), 'f.txt': T('top', 't', 'bottom') },
  });
  const ok = mk();
  const head = resolveMerge(ok.repo, { 'n.txt': T('o', 'typed'), 'f.txt': T('top', 'o', 'bottom') });
  const r = cdecide(ok, head);
  cOk(r);
  const rec = r.records.find((x) => x.path === 'n.txt');
  assert.ok(rec, JSON.stringify(r.records));
  assert.deepEqual(Object.keys(rec.stages).sort(), ['2', '3']);
  assert.equal(rec.headEquals, 'none');

  const bad = mk();
  const blob = markerBlob(bad, 'n.txt');
  cNo(cdecide(bad, resolveMerge(bad.repo, { 'n.txt': blob, 'f.txt': T('top', 'o', 'bottom') })), 'evidence', 'n.txt');
});

test('conflictReviewBase: a path both sides changed that a merge driver resolves silently -> attribute naming it', () => {
  // Prevents: a union driver quietly merging a file the conflict list never names, so no review shows how it came out.
  const s = conflictRepo({
    base: { 'a.txt': T('top', 'x', 'bottom'), 'b.txt': T('top', 'x', 'bottom') },
    ours: { 'a.txt': T('top', 'o', 'bottom'), 'b.txt': T('top', 'o', 'bottom') },
    theirs: { 'a.txt': T('top', 't', 'bottom'), 'b.txt': T('top', 't', 'bottom') },
  });
  const head = resolveMerge(s.repo, { 'a.txt': T('top', 'o', 'bottom'), 'b.txt': T('top', 'o', 'bottom') });
  cOk(cdecide(s, head)); // the same conflict is admitted without the driver
  infoAttributes(s.repo.dir, 'b.txt merge=union');
  const r = cdecide(s, head);
  cNo(r, 'attribute', 'b.txt');
});

test('conflictReviewBase: the PR renames old->new and edits it, main edits old, merge=union on new, another file conflicts -> attribute naming new', () => {
  // Prevents: a driver on a rename destination escaping the check because the conflict list and main's side only name the old path.
  const s = conflictRepo({
    base: { 'old.txt': twelve('base', -1), 'f.txt': T('top', 'x', 'bottom') },
    ours: { 'old.txt': null, 'new.txt': twelve('pr', 3), 'f.txt': T('top', 'o', 'bottom') },
    theirs: { 'old.txt': twelve('main', 9), 'f.txt': T('top', 't', 'bottom') },
  });
  const head = resolveMerge(s.repo, { 'f.txt': T('top', 'o', 'bottom') });
  cOk(cdecide(s, head));
  infoAttributes(s.repo.dir, 'new.txt merge=union');
  cNo(cdecide(s, head), 'attribute', 'new.txt');
});

test('conflictReviewBase: a clean trial merge -> no-conflict; more than 50 conflicted paths -> too-many-conflicts', () => {
  // Prevents: a 'conflict' round with nothing to show, and an evidence list cut at 50 entries.
  const clean = conflictRepo({ base: { 'a.txt': T('x') }, ours: { 'b.txt': T('y') }, theirs: { 'c.txt': T('z') } });
  clean.repo.git(['merge', '--no-ff', '-q', '-m', 'merge main', 'main']);
  cNo(cdecide(clean, revParse('HEAD', clean.o)), 'no-conflict');

  const names = Array.from({ length: 51 }, (_, i) => `f${i}.txt`);
  const files = (v) => Object.fromEntries(names.map((n) => [n, T('top', v, 'bottom')]));
  const many = conflictRepo({ base: files('x'), ours: files('o'), theirs: files('t') });
  cNo(cdecide(many, resolveMerge(many.repo, files('o'))), 'too-many-conflicts');
});

test('conflictReviewBase: history: a foreign-branch merge then an ordinary commit, a rewritten branch whose old head still resolves, and an octopus merge are all refused', () => {
  // Prevents: a merge of some other branch (or a rewrite) anywhere in the chain hiding its changes inside the "own changes" slice.
  const base = () => conflictRepo({ base: { 'f.txt': T('top', 'x', 'bottom') }, ours: { 'f.txt': T('top', 'o', 'bottom') }, theirs: { 'f.txt': T('top', 't', 'bottom') } });
  const foreign = base();
  const baseSha = mergeBase('main', 'HEAD', foreign.o);
  foreign.repo.git(['branch', 'topic', baseSha]);
  foreign.repo.checkout('topic');
  foreign.repo.write('topic.txt', T('topic'));
  foreign.repo.commit('topic work');
  foreign.repo.checkout('feat');
  foreign.repo.git(['merge', '--no-ff', '-q', '-m', 'merge topic', 'topic']);
  foreign.repo.write('own.txt', T('own'));
  foreign.repo.commit('own commit after the foreign merge');
  cNo(cdecide(foreign, resolveMerge(foreign.repo, { 'f.txt': T('top', 'o', 'bottom') })), 'history');

  const rewritten = base();
  rewritten.repo.git(['checkout', '-q', '-b', 'alt', mergeBase('main', 'HEAD', rewritten.o)]);
  rewritten.repo.write('f.txt', T('top', 'o2', 'bottom'));
  rewritten.repo.commit('the branch, rewritten');
  cNo(cdecide(rewritten, resolveMerge(rewritten.repo, { 'f.txt': T('top', 'o2', 'bottom') })), 'history');

  const octopus = conflictRepo({ base: { 'f.txt': T('x') }, ours: { 'f.txt': T('o') }, theirs: { 'g.txt': T('g') } });
  octopus.repo.git(['branch', 'other2', mergeBase('main', 'HEAD', octopus.o)]);
  octopus.repo.checkout('other2');
  octopus.repo.write('h.txt', T('h'));
  octopus.repo.commit('h');
  octopus.repo.checkout('feat');
  octopus.repo.git(['merge', '-q', '-m', 'octopus', 'main', 'other2']);
  cNo(cdecide(octopus, revParse('HEAD', octopus.o)), 'history');
});

test('conflictReviewBase: a symlink conflict, and a file/directory conflict, are evidence failures', () => {
  // Prevents: a link target or a directory swap judged by a text diff of a path that is not a regular file.
  const sl = createTmpRepo();
  symlinkSync('x-target', join(sl.dir, 'l'));
  sl.commit('base');
  sl.branch('feat');
  rmSync(join(sl.dir, 'l'));
  symlinkSync('o-target', join(sl.dir, 'l'));
  const from = sl.commit('reviewed');
  sl.checkout('main');
  rmSync(join(sl.dir, 'l'));
  symlinkSync('t-target', join(sl.dir, 'l'));
  sl.commit('main moves');
  sl.checkout('feat');
  try { sl.git(['merge', '--no-ff', '-q', '-m', 'merge main', 'main']); } catch { /* conflict */ }
  rmSync(join(sl.dir, 'l'));
  symlinkSync('o-target', join(sl.dir, 'l'));
  const head = sl.commit('resolved');
  cNo(cdecide({ from, o: { cwd: sl.dir } }, head), 'evidence');

  const fd = conflictRepo({
    base: { 'f.txt': T('top', 'x', 'bottom') },
    ours: { n: T('a file'), 'f.txt': T('top', 'o', 'bottom') },
    theirs: { 'n/m': T('a directory'), 'f.txt': T('top', 't', 'bottom') },
  });
  cNo(cdecide(fd, resolveMerge(fd.repo, { 'f.txt': T('top', 'o', 'bottom') })), 'evidence');
});

// What git 2.39's ort stages for the directory cases (observed on real repos, not assumed): a PR-added file inside a directory main
// RENAMED becomes a staged entry at its new path with the type 'CONFLICT (directory rename suggested)' (stage 2 only). A directory
// SPLIT (main moves lib/ into a/ and b/) stages nothing for the PR's file: only a message of type 'CONFLICT(directory rename unclear
// split)' (no space) that names the directory; an existing file in the way of an implicit rename is the same: a
// 'CONFLICT (file in way of directory rename)' message naming two clean, unstaged paths. Those messages must fail E, not pass as info.
test('conflictReviewBase: a directory split and a file in the way of a directory rename (messages that stage no conflicted path) -> evidence; a rename colliding with an add/add file is a record', () => {
  // Prevents: an ort message about a path the conflict list does not stage being read as informational, hiding a moved or blocked file.
  const split = conflictRepo({
    base: { 'lib/a.js': twelve('a', -1), 'lib/b.js': twelve('b', -1), 'f.txt': T('top', 'x', 'bottom') },
    ours: { 'lib/new.js': twelve('new', -1), 'f.txt': T('top', 'o', 'bottom') },
    theirs: { 'lib/a.js': null, 'a/a.js': twelve('a', -1), 'lib/b.js': null, 'b/b.js': twelve('b', -1), 'f.txt': T('top', 't', 'bottom') },
  });
  const d = mergeTreeDetailed(revParse(split.from, split.o), revParse('main', split.o), split.o);
  assert.ok(d.messages.some((m) => m.type === 'CONFLICT(directory rename unclear split)'), JSON.stringify(d.messages.map((m) => m.type)));
  cNo(cdecide(split, resolveMerge(split.repo, { 'f.txt': T('top', 'o', 'bottom') })), 'evidence', 'lib');

  const way = conflictRepo({
    base: { 'dir/y': twelve('y', -1), 'f.txt': T('top', 'x', 'bottom') },
    ours: { 'dir/x': twelve('x1', -1), 'new/x': twelve('x3', -1), 'f.txt': T('top', 'o', 'bottom') },
    theirs: { 'dir/y': null, 'new/y': twelve('y', -1), 'f.txt': T('top', 't', 'bottom') },
  });
  cNo(cdecide(way, resolveMerge(way.repo, { 'f.txt': T('top', 'o', 'bottom') })), 'evidence', 'new/x');

  const collide = conflictRepo({
    base: { 'dir/y': twelve('y', -1), 'f.txt': T('top', 'x', 'bottom') },
    ours: { 'dir/x': twelve('x1', -1), 'f.txt': T('top', 'o', 'bottom') },
    theirs: { 'dir/y': null, 'new/y': twelve('y', -1), 'new/x': twelve('x2', -1), 'f.txt': T('top', 't', 'bottom') },
  });
  const head = resolveMerge(collide.repo, { 'new/x': T('typed collision resolution'), 'f.txt': T('top', 'o', 'bottom') });
  const r = cdecide(collide, head);
  cOk(r);
  const rec = r.records.find((x) => x.path === 'new/x');
  assert.ok(rec && rec.types.includes('CONFLICT (directory rename suggested)') && rec.heads.some((h) => h.path === 'new/x'), JSON.stringify(r.records));
});

test('conflictReviewBase: records-only with an empty patch (a lone modify/delete where head keeps ours) -> evidence: records-only', () => {
  // Prevents: a counted conflict round whose patch is empty, i.e. nothing for the reviewer to read.
  const s = conflictRepo({ base: { 'del.txt': T('d') }, ours: { 'del.txt': T('d modified by the PR') }, theirs: { 'del.txt': null } });
  const head = resolveMerge(s.repo, {});
  assert.equal(patchOf(s, { base: mergeTreeDetailed(revParse(s.from, s.o), revParse('main', s.o), s.o).tree }, head), '');
  cNo(cdecide(s, head), 'evidence: records-only');
});

// ---------- ensureReviewBase for a 'conflict' round ----------

const conflictRoundFixture = () => {
  const s = conflictRepo({
    base: { 'f.txt': T('top', 'x', 'bottom'), 'z.txt': T(...Array.from({ length: 30 }, (_, i) => `z${i}`)) },
    ours: { 'f.txt': T('top', 'o', 'bottom'), 'z.txt': T(...Array.from({ length: 30 }, (_, i) => (i === 4 ? 'z4 by the PR' : `z${i}`))) },
    theirs: { 'f.txt': T('top', 't', 'bottom'), 'z.txt': T(...Array.from({ length: 30 }, (_, i) => (i === 25 ? 'z25 by main' : `z${i}`))) },
  });
  const head = resolveMerge(s.repo, { 'f.txt': T('top', 'o', 'bottom') });
  const r = cdecide(s, head);
  cOk(r);
  const round = { reviewBase: r.base, reviewBaseKind: 'conflict', fromHead: s.from, toHead: head, forkPoint: mergeBase('main', head, s.o), conflicted: r.conflicted };
  return { s, r, head, round };
};

test('ensureReviewBase (conflict): a fresh clone rebuilds the same tree id; another id, a missing fromHead, or an attribute on a both-sides path outside the stored list is review-base-unavailable', () => {
  // Prevents: reviewing against a different tree on another machine, or a driver on a path the stored 50-path display list does not hold.
  const { s, r, round } = conflictRoundFixture();
  assert.equal(ensureReviewBase(round, s.o), r.base);
  const unavailable = (e) => e instanceof ReviewBaseUnavailable && e.code === 'review-base-unavailable';

  const clone = cloneOf(s.repo);
  try {
    assert.notEqual(run('git', ['cat-file', '-e', r.base], { cwd: clone.dir }).code, 0, 'the clone must lack the marker tree');
    assert.equal(ensureReviewBase(round, { cwd: clone.dir }), r.base);
  } finally { clone.cleanup(); }

  const other = cloneOf(s.repo);
  try {
    assert.throws(() => ensureReviewBase({ ...round, reviewBase: 'a'.repeat(40) }, { cwd: other.dir }), unavailable);
  } finally { other.cleanup(); }

  const missing = cloneOf(s.repo);
  try {
    assert.throws(() => ensureReviewBase({ ...round, fromHead: 'f'.repeat(40) }, { cwd: missing.dir }), unavailable);
  } finally { missing.cleanup(); }

  const attr = cloneOf(s.repo);
  try {
    mkdirSync(join(attr.dir, '.git', 'info'), { recursive: true });
    writeFileSync(join(attr.dir, '.git', 'info', 'attributes'), 'z.txt conflict-marker-size=9\n');
    assert.throws(() => ensureReviewBase(round, { cwd: attr.dir }), (e) => unavailable(e) && /z\.txt/.test(e.message));
  } finally { attr.cleanup(); }
});

// ---------- conflictReviewBase: round-1 review fixes (R1-B2, B3, B6, F1) and the sides file (R1-B4, B7) ----------

for (const style of ['diff3', 'zdiff3']) {
  test(`conflictReviewBase (R1-B3): a block committed untouched with merge.conflictStyle=${style} markers -> evidence`, () => {
    // Prevents: a developer whose git writes ${style} markers committing an untouched conflict and still getting the narrow round, because the
    // block check expected `=======` right after the ours body (the ancestor section sits there) and the tree-equality guard cannot see it.
    const s = conflictRepo({ base: { 'f.txt': T('top', 'x', 'bottom') }, ours: { 'f.txt': T('top', 'o', 'bottom') }, theirs: { 'f.txt': T('top', 't', 'bottom') } });
    try { s.repo.git(['-c', `merge.conflictStyle=${style}`, 'merge', '--no-ff', '-q', '-m', 'merge main', 'main']); } catch { /* the conflict is the point */ }
    assert.match(readWork(s.repo, 'f.txt'), /^\|{7} /m, `${style} writes an ancestor section`);
    cNo(cdecide(s, s.repo.commit('merge main, f.txt untouched')), 'evidence', 'f.txt');
  });
}

test('conflictReviewBase (R2-B3): an untouched conflict block plus a NUL byte elsewhere in head\'s file -> evidence, not a skipped check', () => {
  // Prevents: a NUL in head's blob skipping the block check, so a committed unresolved block rides into a narrow round as a binary patch nobody can read.
  const s = conflictRepo({ base: { 'f.txt': T('top', 'x', 'bottom') }, ours: { 'f.txt': T('top', 'o', 'bottom') }, theirs: { 'f.txt': T('top', 't', 'bottom') } });
  try { s.repo.git(['merge', '--no-ff', '-q', '-m', 'merge main', 'main']); } catch { /* the conflict is the point */ }
  writeFileSync(join(s.repo.dir, 'f.txt'), readFileSync(join(s.repo.dir, 'f.txt'), 'utf8') + 'tail\0nul\n');
  cNo(cdecide(s, s.repo.commit('merge main, f.txt untouched with a NUL')), 'evidence', 'f.txt');
});

test('conflictReviewBase (R1-B6): a conflicted file whose name starts with ":" is looked up as a literal path, so a kept modify/delete is recorded as kept', () => {
  // Prevents: `ls-tree -- :notes.txt` reading the name as a pathspec, so head looked absent at the path and the record said the file was deleted.
  if (process.platform === 'win32') return; // ':' cannot be in a Windows file name
  const s = conflictRepo({
    base: { 'f.txt': T('top', 'x', 'bottom'), ':notes.txt': T('d') },
    ours: { 'f.txt': T('top', 'o', 'bottom'), ':notes.txt': T('d modified by the PR') },
    theirs: { 'f.txt': T('top', 't', 'bottom'), ':notes.txt': null },
  });
  const r = cdecide(s, resolveMerge(s.repo, { 'f.txt': T('top', 'o', 'bottom') }));
  cOk(r);
  const rec = r.records.find((x) => x.path === ':notes.txt');
  assert.ok(rec, JSON.stringify(r.records));
  assert.equal(rec.head.absent, undefined, `head keeps the file: ${JSON.stringify(rec.head)}`);
  assert.equal(rec.headEquals, 'ours');
});

test('conflictReviewBase (R1-F1): a conflicted text file moved by the resolver and committed with its markers -> evidence', () => {
  // Prevents: the marker check being skipped because head has no file at the conflicted path, so a renamed file full of markers was admitted as a narrow round.
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i}`);
  const s = conflictRepo({
    base: { 'a.js': T(...lines.slice(0, 5), 'x', ...lines.slice(5)) },
    ours: { 'a.js': T(...lines.slice(0, 5), 'o', ...lines.slice(5)) },
    theirs: { 'a.js': T(...lines.slice(0, 5), 't', ...lines.slice(5)) },
  });
  mergeLeavingMarkers(s.repo);
  const marked = readWork(s.repo, 'a.js');
  assert.match(marked, /^<{7} HEAD$/m);
  s.repo.rm('a.js');
  s.repo.write('b.js', marked);
  cNo(cdecide(s, s.repo.commit('merge main, moved with its markers')), 'evidence');
});

test('conflictReviewBase (R1-B2): an own commit before the merge makes a second file conflict; it is committed with its markers -> evidence, not a narrow round', () => {
  // Prevents: b conflicting only in the real merge (an own commit edited it first), so the trial merge of the reviewed head never lists it and no check or record covers its markers.
  const s = conflictRepo({
    base: { 'a.txt': T('top', 'x', 'bottom'), 'b.txt': T('top', 'x', 'bottom') },
    ours: { 'a.txt': T('top', 'o', 'bottom') },
    theirs: { 'a.txt': T('top', 't', 'bottom'), 'b.txt': T('top', 't', 'bottom') },
  });
  s.repo.write('b.txt', T('top', 'o', 'bottom'));
  s.repo.commit('own commit edits b.txt');
  mergeLeavingMarkers(s.repo);
  assert.match(readWork(s.repo, 'b.txt'), /^<{7} HEAD$/m, 'the real merge conflicts in b.txt too');
  s.repo.write('a.txt', T('top', 'o', 'bottom'));
  cNo(cdecide(s, s.repo.commit('merge main, b.txt keeps its markers')), 'evidence', 'b.txt');
});

test('conflictReviewBase (R2-B1): an own commit edits a conflicted file before the merge and the resolver restores the reviewed blob -> evidence, not a narrow round', () => {
  // Prevents: the discarded own edit of f.txt vanishing from every review (its stage 2 no longer equals the trial merge's), while g.txt keeps the patch non-empty.
  const s = conflictRepo({
    base: { 'f.txt': T('top', 'x', 'bottom'), 'g.txt': T('top', 'x', 'bottom') },
    ours: { 'f.txt': T('top', 'o', 'bottom'), 'g.txt': T('top', 'o', 'bottom') },
    theirs: { 'f.txt': T('top', 't', 'bottom'), 'g.txt': T('top', 't', 'bottom') },
  });
  s.repo.write('f.txt', T('top', 'o2', 'bottom'));
  s.repo.commit('own commit edits f.txt');
  const head = resolveMerge(s.repo, { 'f.txt': T('top', 'o', 'bottom'), 'g.txt': T('top', 'o', 'bottom') });
  cNo(cdecide(s, head), 'evidence', 'f.txt');
});

test('conflictReviewBase (R3-B3): a clean merge of an unrelated main commit before the conflicting merge keeps the round narrow', () => {
  // Prevents: any chain with a clean merge in it being refused as "an own commit changed f.txt" and the whole PR re-reviewed.
  const s = conflictRepo({
    base: { 'f.txt': T('top', 'x', 'bottom'), 'README': T('r') },
    ours: { 'f.txt': T('top', 'o', 'bottom') },
    theirs: { 'README': T('r2') },
  });
  s.repo.git(['merge', '--no-ff', '-q', '-m', 'merge main cleanly', 'main']);
  s.repo.checkout('main');
  s.repo.write('f.txt', T('top', 't', 'bottom'));
  s.repo.commit('main edits f.txt');
  s.repo.checkout('feat');
  const head = resolveMerge(s.repo, { 'f.txt': T('top', 'o', 'bottom') });
  cOk(cdecide(s, head));
});

test('conflictReviewBase (R3-F1): a conflicting merge resolved to text nobody reviewed, then a later clean merge of main, stays narrow', () => {
  // Prevents: the common update-branch flow (conflict merge, then a clean merge) being refused because f.txt is no longer the reviewed blob after the first merge.
  const s = conflictRepo({
    base: { 'f.txt': T('top', 'x', 'bottom'), 'g.txt': T('g') },
    ours: { 'f.txt': T('top', 'o', 'bottom') },
    theirs: { 'f.txt': T('top', 't', 'bottom') },
  });
  resolveMerge(s.repo, { 'f.txt': T('top', 'o', 'typed', 't', 'bottom') });
  s.repo.checkout('main');
  s.repo.write('g.txt', T('g2'));
  s.repo.commit('main moves again');
  s.repo.checkout('feat');
  s.repo.git(['merge', '--no-ff', '-q', '-m', 'merge main cleanly', 'main']);
  cOk(cdecide(s, revParse('HEAD', s.o)));
});

test('conflictReviewBase (R3-B1): the PR deleted a file main modified, an own commit restores it with main\'s text, and the merge has no conflict for it -> evidence', () => {
  // Prevents: a missing actual conflict counting as equal to a trial conflict with no stage 2, hiding the own commit whose text the resolver then discards.
  const s = conflictRepo({
    base: { 'f.txt': T('x'), 'g.txt': T('top', 'x', 'bottom') },
    ours: { 'f.txt': null, 'g.txt': T('top', 'o', 'bottom') },
    theirs: { 'f.txt': T('t'), 'g.txt': T('top', 't', 'bottom') },
  });
  s.repo.write('f.txt', T('t'));
  s.repo.commit('own commit restores f.txt');
  const head = resolveMerge(s.repo, { 'f.txt': null, 'g.txt': T('top', 'o', 'bottom') });
  cNo(cdecide(s, head), 'evidence', 'f.txt');
});

test('conflictReviewBase (R3-B2): two merges of the chain both conflict on f.txt and both keep ours -> evidence, the first main commit\'s side is in no record', () => {
  // Prevents: main-1's version of f.txt (the first merge's theirs) never reaching a reviewer, because the single trial merge only shows the last main commit's side.
  const s = conflictRepo({
    base: { 'f.txt': T('top', 'x', 'bottom') },
    ours: { 'f.txt': T('top', 'o', 'bottom') },
    theirs: { 'f.txt': T('top', 't1', 'bottom') },
  });
  resolveMerge(s.repo, { 'f.txt': T('top', 'o', 'bottom') });
  s.repo.checkout('main');
  s.repo.write('f.txt', T('top', 't2', 'bottom'));
  s.repo.commit('main edits f.txt again');
  s.repo.checkout('feat');
  const head = resolveMerge(s.repo, { 'f.txt': T('top', 'o', 'bottom') });
  cNo(cdecide(s, head), 'evidence', 'f.txt');
});

test('conflictReviewBase (R4-B1): a conflicting merge accepted main-1\'s text, then main-2 changes it again and the later merge is clean -> evidence, the accepted incoming text is in no record', () => {
  // Prevents: t1, the incoming side the first resolver actually took, never reaching a reviewer: the trial merge shows o against t2 and the clean second merge hides the difference.
  const s = conflictRepo({
    base: { 'f.txt': T('top', 'x', 'bottom') },
    ours: { 'f.txt': T('top', 'o', 'bottom') },
    theirs: { 'f.txt': T('top', 't1', 'bottom') },
  });
  resolveMerge(s.repo, { 'f.txt': T('top', 't1', 'bottom') });
  s.repo.checkout('main');
  s.repo.write('f.txt', T('top', 't2', 'bottom'));
  s.repo.commit('main edits f.txt again');
  s.repo.checkout('feat');
  s.repo.git(['merge', '--no-ff', '-q', '-m', 'merge main cleanly', 'main']);
  cNo(cdecide(s, revParse('HEAD', s.o)), 'evidence', 'f.txt');
});

test('conflictReviewBase (R4-B2): an own commit edits f.txt after the conflict merge and a later clean merge of main restores the earlier resolution -> evidence', () => {
  // Prevents: a clean merge silently discarding an own edit made after the first conflict, which the narrow patch shows as a plain keep-ours.
  const s = conflictRepo({
    base: { 'f.txt': T('top', 'x', 'bottom'), 'g.txt': T('g') },
    ours: { 'f.txt': T('top', 'o', 'bottom') },
    theirs: { 'f.txt': T('top', 't', 'bottom') },
  });
  resolveMerge(s.repo, { 'f.txt': T('top', 'o', 'bottom') });
  s.repo.write('f.txt', T('top', 'o', 'a check', 'bottom'));
  s.repo.commit('own commit adds a check to f.txt');
  s.repo.checkout('main');
  s.repo.write('g.txt', T('g2'));
  s.repo.commit('main moves g.txt');
  s.repo.checkout('feat');
  s.repo.git(['merge', '--no-ff', '--no-commit', '-q', 'main']);
  s.repo.write('f.txt', T('top', 'o', 'bottom'));
  cNo(cdecide(s, s.repo.commit('merge main cleanly, f.txt back to the first resolution')), 'evidence', 'f.txt');
});

test('conflictReviewBase (R5-B1): main moved between the merges, so the real conflict merge has a different base than the trial -> evidence, the PR\'s revert of main-1\'s change is in no record', () => {
  // Prevents: a resolver taking main-2's text at the second setting (the real merge conflicted there, the trial did not), so the narrow patch omits it and the PR's revert of main-1's change goes unseen.
  const file = (s1, s2) => T('top', s1, ...GAP, s2, 'bottom');
  const s = conflictRepo({
    base: { 'f.txt': file('x', 'A') },
    ours: { 'f.txt': file('o', 'A') },
    theirs: { 'f.txt': file('x', 'B') },
  });
  s.repo.git(['merge', '--no-ff', '-q', '-m', 'merge main cleanly', 'main']);
  s.repo.write('f.txt', file('o', 'A'));
  s.repo.commit('own commit restores the second setting');
  s.repo.checkout('main');
  s.repo.write('f.txt', file('t', 'C'));
  s.repo.commit('main changes both settings');
  s.repo.checkout('feat');
  const head = resolveMerge(s.repo, { 'f.txt': file('o', 'C') });
  cNo(cdecide(s, head), 'evidence', 'f.txt');
});

test('renderConflictSides (R1-B4, R1-B7): a recorded conflict that no longer conflicts, or a blob with hundreds of thousands of lines, is unavailable (whole PR), never an incomplete file or a throw', () => {
  // Prevents: a file missing one conflict's sides being pinned as the Fable evidence, and `arbiter needed` crashing on a RangeError (a spread of every line into one call) instead of falling back.
  const s = conflictRepo({
    base: { 'f.txt': T('top', 'x', 'bottom'), 'big.txt': 'l\n'.repeat(300_000) },
    ours: { 'f.txt': T('top', 'o', 'bottom'), 'big.txt': `${'l\n'.repeat(299_999)}changed\n` },
    theirs: { 'f.txt': T('top', 't', 'bottom'), 'big.txt': null },
  });
  const round = { n: 1, from: s.from, forkPoint: revParse('main', s.o), records: [] };
  const small = renderConflictSides({ ...round, conflicted: ['f.txt', 'gone.txt'] }, s.o);
  assert.match(small.unavailable ?? '', /no longer conflicts at gone\.txt/, JSON.stringify(small).slice(0, 200));
  const ok = renderConflictSides({ ...round, conflicted: ['f.txt'] }, s.o);
  assert.ok(ok.text?.includes('ours:2| o'), JSON.stringify(ok).slice(0, 200));
  const huge = renderConflictSides({ ...round, conflicted: ['big.txt'] }, s.o);
  assert.match(huge.unavailable ?? '', /byte cap/, JSON.stringify(huge).slice(0, 200));
});

// ---- whitespace-only selection (#728) -----------------------------------------------------------------------------------------------------------------------------------------
// Failure caught: an editor that strips trailing spaces or rewrites CRLF on the lines of a resolved conflict made the whole resolution "not a selection", so a PR at its cap paid a counted round for a resolution that chose lines.
const wsBlock = (oursLines, theirsLines) => parseConflictBlocks(
  ['top\n', '<<<<<<< x\n', ...oursLines, '=======\n', ...theirsLines, '>>>>>>> y\n', 'bottom\n'], ['top\n', ...oursLines, 'bottom\n'], ['top\n', ...theirsLines, 'bottom\n'], makeBudget(), { ours: 'x', theirs: 'y' },
);
test('checkSelection (#728): a selected line may differ by trailing spaces / tabs, CRLF or a missing final newline, and nothing else', () => {
  const p = wsBlock(['  keep(a);\n', 'b = 1;\n'], ['other\n']);
  const pick = (...lines) => checkSelection(p, ['top\n', ...lines, 'bottom\n']);
  assert.deepEqual(pick('  keep(a);\n', 'b = 1;\n'), { ok: true, droppedTheirs: [1] }, 'exact');
  assert.equal(pick('  keep(a);   \n', 'b = 1;\t\n').ok, true, 'trailing spaces and a tab');
  assert.equal(pick('  keep(a);\r\n', 'b = 1;\r\n').ok, true, 'CRLF for LF');
  assert.equal(pick('  keep(a);  \r\n', 'b = 1;\n').ok, true, 'trailing spaces before CRLF');
  assert.equal(checkSelection(p, ['top\n', '  keep(a);\n', 'b = 1;', 'bottom\n']).ok, true, 'a missing line ending on a selected line');
  assert.equal(checkSelection(wsBlock(['ours\n'], ['t\n']), ['top\n', 'ours  \n', 'bottom\n']).ok, true, 'trailing space ADDED to the selected line');
  assert.equal(checkSelection(wsBlock(['ours  \n'], ['t\n']), ['top\n', 'ours\n', 'bottom\n']).ok, true, 'trailing space REMOVED from the selected line');
  assert.equal(checkSelection(wsBlock(['ours\r\n'], ['t\n']), ['top\n', 'ours\n', 'bottom\n']).ok, true, 'CRLF side, LF resolution');
  // each of these is a real edit of a selected line
  assert.equal(pick('keep(a);\n', 'b = 1;\n').ok, false, 'indentation removed');
  assert.equal(pick('    keep(a);\n', 'b = 1;\n').ok, false, 'indentation added');
  assert.equal(pick('  keep(a);\n', 'b  = 1;\n').ok, false, 'internal whitespace');
  assert.equal(pick('  keep( a);\n', 'b = 1;\n').ok, false, 'internal whitespace (2)');
  assert.equal(pick('  keep(a);\r', 'b = 1;\n').ok, false, 'a lone CR is no line ending');
  assert.equal(pick('  keep(a);;\n', 'b = 1;\n').ok, false, 'any other change');
});
// Failure caught: the tolerance leaked outside the conflict blocks, so a PR could edit (re-indent, strip) the agreed-on lines around a block in a free resolution round.
test('checkSelection (#728): trailing whitespace OUTSIDE a conflict block is still an outside-edit', () => {
  const p = wsBlock(['ours\n'], ['t\n']);
  assert.deepEqual(checkSelection(p, ['top  \n', 'ours\n', 'bottom\n']), { ok: false, reason: 'outside-edit' }, 'before the block');
  assert.deepEqual(checkSelection(p, ['top\n', 'ours\n', 'bottom  \n']), { ok: false, reason: 'outside-edit' }, 'after the block');
  assert.deepEqual(checkSelection(p, ['top\r\n', 'ours\n', 'bottom\n']), { ok: false, reason: 'outside-edit' }, 'a CRLF before the block');
});
// Failure caught: normalising each line in a loop of its own, or with a backtracking regex, made a long run of spaces inside a line cost quadratic time.
test('checkSelection (#728): a line of 200k inner spaces is trimmed in linear time and the step budget is unchanged', () => {
  const wide = `a${' '.repeat(200000)}b\n`;
  const p = wsBlock([wide], ['t\n']);
  const started = Date.now();
  assert.equal(checkSelection(p, ['top\n', wide, 'bottom\n']).ok, true);
  assert.ok(Date.now() - started < 2000);
});
