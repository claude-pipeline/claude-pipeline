// `pipeline triage defer-fixes`: at the round limit, low-severity accepted fixes are taken out of the PR (the caller reverts them first) and become follow-up
// issues instead of another review round (plan 2026-11-11-round-discipline-one-implementer.md, Item 1b). Every refusal leaves the state byte-identical; a success leaves a
// review that reads as clean, whose Rulings rows carry each deferral for the owner's "merge" to bind. Real CLI, real git, fake gh and codex (test/helpers/round-world.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { grantIdOf, markerPath } from '../pipeline/hooks/lib/owner-go.mjs';
import { assertExit } from './helpers/assert-exit.mjs';
import { cleanupAtExit, OWNER_ENTRY, ownerGrants, ownerRules, roundRequest, rulingRequest } from './helpers/owner-go.mjs';
import { aFile, findingsOf, low, roundWorld } from './helpers/round-world.mjs';
import { floorEnv } from './helpers/floor-env.mjs';
import { REPO_VIEW, fakeGhPath } from './helpers/fakegh-env.mjs';
import { addOrigin } from './helpers/origin.mjs';
import { MARKERS } from '../pipeline/lib/render.mjs';
import { reviewContentHash } from '../pipeline/lib/git.mjs';
import { run as triageRun } from '../pipeline/commands/triage.mjs';
import { rulingContentDigest, staleFableRounds } from '../pipeline/lib/triage.mjs';
import { asksDir, issueAsk, roundAsk } from '../pipeline/hooks/lib/owner-go-click.mjs';

const defer = (w, ids, fixHead, { reason = 'minor, file it', extra = [] } = {}) =>
  w.cli(['triage', 'defer-fixes', '--pr', '7', '--ids', ids, '--fix-head', fixHead, '--reason', reason, ...extra]);
// At the limit with the round-2 fix taken out, as the skill leaves it: -> { h1 (the reviewed head), h2 (the fix head), h3 (HEAD after the revert) }.
function reverted(w, round2) {
  const { h1, h2 } = w.atCap(round2);
  return { h1, h2, h3: w.revert(h2) };
}
// `run` is a function: the state is read BEFORE the command runs, so "untouched" compares against what the command was given.
const refused = (w, run, re, label = '') => {
  const before = w.stateText();
  const r = run();
  assert.equal(r.code, 1, `${label} exit ${r.code}: ${r.stdout}${r.stderr}`);
  assert.equal(r.json.ok, false, label);
  assert.match(r.json.reason, re, label);
  assert.equal(w.stateText(), before, `${label}: state untouched`);
};

test('defer-fixes: the reverted fixes become FOLLOW-UPs, the review reads clean, the issue names the removed fix, and review-complete passes', (t) => {
  const w = roundWorld(t);
  const { h1, h2, h3 } = reverted(w);
  assert.equal(w.cli(['state', 'outcome']).json.clean, false, 'before: the fix is unreviewed');
  const r = defer(w, 'R2-S1', h2);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.deepEqual([r.json.ok, r.json.deferred, r.json.rounds, r.json.published], [true, ['R2-S1'], [2], true]);
  const item = w.item('R2-S1');
  assert.deepEqual([item.final.decision, item.final.by, item.final.needsHuman, item.final.reason, item.final.claude.cause, item.final.claude.critical], ['FOLLOW-UP', 'claude', false, 'minor, file it', 'round-cap', false]);
  assert.equal(item.final.claude.overruled.decision, 'ACCEPT');
  assert.deepEqual([item.final.claude.fixHead, item.final.claude.reviewedHead], [h2, h1]);
  assert.deepEqual([item.implemented, 'implementedVia' in item], [false, false]);
  assert.deepEqual([item.roundCapDeferral.fixHead, item.roundCapDeferral.reviewedHead, typeof item.roundCapDeferral.at], [h2, h1, 'string']);
  assert.equal(w.state().version, 3, 'a deferral writes format version 3: a pre-deferral pipeline would drop its Rulings row');
  assert.equal(w.cli(['state', 'outcome']).json.clean, true, 'after: nothing owed');

  // the issue says where the removed fix is
  const filed = w.cli(['followups', 'create', '--round', '2']);
  assertExit(filed, 0, filed.stderr + filed.stdout);
  assert.deepEqual(filed.json.created.map((c) => c.id), ['R2-S1']);
  const post = w.fake.calls().find((c) => c.argv.join(' ').startsWith(`api -X POST repos/${w.slug}/issues `));
  const body = JSON.parse(post.stdin).body;
  assert.ok(body.includes(`A fix was written on PR #7 at ${h2} and taken out before merge to keep the review closed; compare it with the reviewed code: git diff ${h1} ${h2}`), body);

  // review-complete (the marker carries the rulings digest of this state)
  w.prHead(h3);
  const done = w.cli(['review-complete', '--pr', '7']);
  assertExit(done, 0, done.stderr + done.stdout);
  const marker = w.fake.comments().map((c) => c.body).find((b) => b.includes('claude-pipeline:review-complete'));
  assert.ok(marker, 'the review-complete marker was posted');
  assert.equal(done.json.ok, true);
});

test('defer-fixes: the Rulings block lists the deferral after filing (CLI-written row), its digest moved, and an old digest no longer matches', async (t) => {
  const w = roundWorld(t);
  const { h2 } = reverted(w);
  const { rulingsBlock, rulingsDigest } = await import('../pipeline/lib/triage.mjs');
  const empty = rulingsDigest(w.state());
  assertExit(defer(w, 'R2-S1', h2), 0);
  const beforeFiling = rulingsDigest(w.state());
  assert.notEqual(empty, beforeFiling);
  assert.match(rulingsBlock(w.state()), /R2-S1 · FOLLOW-UP · SUGGESTION · maintainability · by claude \(round limit\) · content [0-9a-f]{12} · "Issue 2" · why: deferred past the round limit; accepted by judge; fix [0-9a-f]{12} removed, NOT in this merge; issue not filed yet/);
  assertExit(w.cli(['followups', 'create', '--round', '2']), 0);
  assert.notEqual(rulingsDigest(w.state()), beforeFiling, 'filing the issue changes the row, so an approval of the earlier block no longer binds');
  assert.match(rulingsBlock(w.state()), /NOT in this merge; issue #31$/m);
});

test('defer-fixes: refused while the fixes are still in the tree, or when the content moved since the reviewed head', (t) => {
  const w = roundWorld(t);
  const { h1, h2 } = w.atCap();
  refused(w, () => defer(w, 'R2-S1', h2), /tree is not back at the last reviewed content.*revert every commit/, 'fix still in the tree');
  w.revert(h2);
  w.repo.write('src/extra.js', 'export const extra = 1;\n');
  w.repo.commit('something else');
  refused(w, () => defer(w, 'R2-S1', h2), /tree is not back at the last reviewed content/, 'other work since the reviewed head');
  assert.ok(h1);
});

test('defer-fixes: --ids must be exactly the unreviewed accepts: no partial defer, no extra id, no unknown id', (t) => {
  const w = roundWorld(t);
  const { h2 } = reverted(w, [low({ title: 'First' }), low({ title: 'Second', line: 5 })]);
  refused(w, () => defer(w, 'R2-S1', h2), /exactly the accepted fixes no round has reviewed \(R2-S1, R2-S2\).*no partial defer/, 'partial');
  refused(w, () => defer(w, 'R2-S1,R2-S2,R1-S1', h2), /exactly the accepted fixes/, 'an id that is no unreviewed accept');
  refused(w, () => defer(w, 'R2-S1,R2-S9', h2), /exactly the accepted fixes/, 'unknown id');
  const ok = defer(w, 'R2-S2,R2-S1', h2);
  assertExit(ok, 0, ok.stdout);
  assert.deepEqual(ok.json.deferred, ['R2-S1', 'R2-S2']);
});

test('defer-fixes: refused for anything that is not low severity: a bug, an unknown, empty, absolute or ../ location, a sensitive path', (t) => {
  for (const [label, over] of [
    ['bug', { category: 'bug' }], ['unknown file', { file: 'src/nowhere.js' }], ['empty file', { file: '' }], ['absolute file', { file: '/etc/passwd' }], ['../ file', { file: '../src/big.js' }],
  ]) {
    const w = roundWorld(t);
    const { h2 } = reverted(w, [low(over)]);
    refused(w, () => defer(w, 'R2-S1', h2), /not low severity/, label);
  }
  const sens = roundWorld(t);
  const { h2 } = reverted(sens);
  sens.config({ yml: 'risk:\n  high_risk_paths: ["src/big.js"]\n' });
  refused(sens, () => defer(sens, 'R2-S1', h2), /not low severity \(.*sensitive path/, 'high_risk_paths');
  const cat = roundWorld(t);
  const { h2: c2 } = reverted(cat);
  cat.edit((s) => { s.rounds[1].items[0].category = 'novel'; });
  refused(cat, () => defer(cat, 'R2-S1', c2), /not low severity \(category novel/, 'unknown category');
  const bucket = roundWorld(t);
  const { h2: b2 } = reverted(bucket);
  bucket.edit((s) => { s.rounds[1].items[0].bucket = 'NITPICK'; });
  refused(bucket, () => defer(bucket, 'R2-S1', b2), /not low severity \(unknown bucket/, 'unknown bucket');
  // the file of a BLOCKING ACCEPT anywhere in the state is high
  const same = roundWorld(t);
  const { h2: s2 } = reverted(same);
  same.edit((s) => {
    s.rounds[0].items.push({ ...s.rounds[0].items[0], id: 'R1-B9', bucket: 'BLOCKING', category: 'bug', file: 'src/big.js', fingerprint: 'fp-b9' });
  });
  refused(same, () => defer(same, 'R2-S1', s2), /not low severity \(src\/big\.js also holds an accepted BLOCKING/, 'same file as a BLOCKING accept');
});

test('defer-fixes: refused for an ACCEPT a test, Claude, a second review or the owner made, and one fixed through other files', (t) => {
  const cases = {
    'a settle test': [{ decision: 'ACCEPT', by: 'test', needsHuman: false, reason: 'test confirmed' }, /accepted by test/],
    'Claude': [{ decision: 'ACCEPT', by: 'claude', needsHuman: false, reason: 'r', claude: { ruledAt: 'x', cause: 'low-confidence', critical: false, overruled: {} } }, /ruled by Claude/],
    'a second review': [{ decision: 'ACCEPT', by: 'claude', forcedBy: 'second-review', needsHuman: false, reason: 'r', claude: { ruledAt: 'x', cause: 'low-confidence', critical: false, overruled: {} } }, /Claude or forced/],
    'the owner': [{ decision: 'ACCEPT', by: 'owner', needsHuman: false, reason: 'r', ownerQuote: 'R2-S1: accept', ruledAt: 'x', overruled: {} }, /ruled by the owner/],
  };
  for (const [label, [final, re]] of Object.entries(cases)) {
    const w = roundWorld(t);
    const { h2 } = reverted(w);
    w.edit((s) => { s.rounds[1].items[0].final = final; });
    refused(w, () => defer(w, 'R2-S1', h2), re, label);
  }
  const via = roundWorld(t);
  const { h2 } = reverted(via);
  via.edit((s) => { s.rounds[1].items[0].implementedVia = 'other-files'; });
  refused(via, () => defer(via, 'R2-S1', h2), /not low severity \(its fix was made in other files/, 'implementedVia');
});

test('defer-fixes: refused when the round limit is not reached, the automatic extra round is available, or anything else is open', (t) => {
  const early = roundWorld(t, { max: 3 });
  const e1 = early.reviewAndFix(1, early.base, early.head, [low()]);
  const early2 = early.revert(e1);
  assert.ok(early2);
  refused(early, () => defer(early, 'R1-S1', e1), /round limit \(3\) is not reached/, 'limit not reached');

  const auto = roundWorld(t);
  const a1 = auto.reviewAndFix(1, auto.base, auto.head, [low()]);
  auto.revert(a1);
  refused(auto, () => defer(auto, 'R1-S1', a1), /automatic extra round is still available/, 'automatic extra round');

  const open = roundWorld(t);
  const { h2 } = reverted(open);
  open.edit((s) => { s.rounds[1].items.push({ ...s.rounds[1].items[0], id: 'R2-S2', fingerprint: 'fp-x', final: null, implemented: false }); });
  refused(open, () => defer(open, 'R2-S1', h2), /items still pending: R2-S2/, 'pending');
  open.edit((s) => { s.rounds[1].items[1].final = { decision: 'REJECT', by: 'arbiter', needsHuman: true, reason: 'x', cause: 'low-confidence' }; });
  refused(open, () => defer(open, 'R2-S1', h2), /wait for a human: R2-S2/, 'needs a human');
  open.edit((s) => { s.rounds[1].items[1] = { ...s.rounds[1].items[1], bucket: 'BLOCKING', category: 'bug', final: { decision: 'ACCEPT', by: 'judge', needsHuman: false, reason: 'r' }, implemented: false }; });
  refused(open, () => defer(open, 'R2-S1', h2), /not implemented: R2-S2/, 'unimplemented accept');
  open.edit((s) => { s.rounds[1].items.pop(); s.rounds[1].fableRequired = true; });
  refused(open, () => defer(open, 'R2-S1', h2), /Fable pass is owed/, 'Fable pass owed');
});

test('defer-fixes: refused in label mode, for another PR, an empty or over-long reason, and a missing flag', (t) => {
  const label = roundWorld(t, { mode: 'label' });
  const { h2: l2 } = reverted(label);
  refused(label, () => defer(label, 'R2-S1', l2), /owner_approval: chat/, 'label mode');

  const w = roundWorld(t);
  const { h2 } = reverted(w);
  refused(w, () => w.cli(['triage', 'defer-fixes', '--pr', '8', '--ids', 'R2-S1', '--fix-head', h2, '--reason', 'r']), /review state is for PR #7, not #8/, 'wrong PR');
  refused(w, () => defer(w, 'R2-S1', h2, { reason: '   ' }), /must not be empty/, 'empty reason');
  refused(w, () => defer(w, 'R2-S1', h2, { reason: 'x'.repeat(1001) }), /at most 1000/, 'long reason');
  assertExit(w.cli(['triage', 'defer-fixes', '--pr', '7', '--ids', 'R2-S1', '--reason', 'r']), 2);
  assertExit(w.cli(['triage', 'defer-fixes', '--pr', '7', '--fix-head', h2, '--reason', 'r']), 2);
});

test('defer-fixes: --fix-head must be a commit that is an ancestor of HEAD with content other than the reviewed one', (t) => {
  const w = roundWorld(t);
  const { h1, h2, h3 } = reverted(w);
  refused(w, () => defer(w, 'R2-S1', 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef'), /not a commit in this repository/, 'unknown commit');
  refused(w, () => w.cli(['triage', 'defer-fixes', '--pr', '7', '--ids', 'R2-S1', '--fix-head=--upload-pack=x', '--reason', 'r']), /not a commit in this repository/, 'an option-shaped value');
  refused(w, () => defer(w, 'R2-S1', h1), /has the reviewed content/, 'the reviewed head itself');
  refused(w, () => defer(w, 'R2-S1', h3), /has the reviewed content/, 'the reverted head');
  w.repo.git(['checkout', '-q', '-b', 'other', h1]);
  w.repo.write('src/side.js', 'export const side = 1;\n');
  const side = w.repo.commit('side branch');
  w.repo.git(['checkout', '-q', 'feat/x']);
  refused(w, () => defer(w, 'R2-S1', side), /not an ancestor of HEAD/, 'a commit on another branch');
  assertExit(defer(w, 'R2-S1', h2.slice(0, 10)), 0);
  assert.equal(w.item('R2-S1').roundCapDeferral.fixHead, h2, 'an abbreviated head is stored in full');
});

// #448 (Codex C5): the fix head's content hash is measured from the trusted default branch, like currentContentHash: a working-tree default_branch edit cannot change the outcome.
test('defer-fixes: a working-tree default_branch edit does not change the refusal outcome (the fix hash uses the trusted branch)', (t) => {
  // The config (committed AND working tree) names `evil` as default branch, which at first is the same commit as main, so the rounds are recorded as usual; the remote's default is main.
  const w = roundWorld(t, { yml: 'default_branch: evil\n' });
  w.repo.git(['branch', 'evil', 'main']);
  const { h3 } = reverted(w);
  const bare = realpathSync.native(mkdtempSync(join(tmpdir(), 'cp-origin-')));
  t.after(() => rmSync(bare, { recursive: true, force: true }));
  w.repo.git(['init', '-q', '--bare', '-b', 'main', bare]);
  w.repo.git(['remote', 'add', 'origin', bare]);
  w.repo.git(['push', '-q', 'origin', 'main']);
  w.repo.git(['fetch', '-q', 'origin']);
  w.repo.git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
  w.repo.git(['branch', '-f', 'evil', 'HEAD']); // the named branch moves onto the reverted head: measured from it, h3's hash would not equal the reviewed one
  refused(w, () => defer(w, 'R2-S1', h3), /has the reviewed content/, 'the reverted head, config naming another default branch');
});

test('defer-fixes: a typed "extra round" always wins: ask -> owner grants -> revert -> defer-fixes is refused (the grant is for the head before the revert)', (t) => {
  const w = roundWorld(t);
  const { h2 } = w.atCap();
  const asked = w.cli(['triage', 'round-request', '--pr', '7']);
  assertExit(asked, 0, asked.stderr + asked.stdout);
  assert.equal(asked.json.recommend, 'follow-up');
  const record = ownerGrants(t, 'extra round', roundRequest(7, 3, h2, w.slug));
  assert.ok(record, 'the recorder wrote the grant');
  cleanupAtExit(markerPath(grantIdOf(record)));
  t.after(() => rmSync(markerPath(grantIdOf(record)), { force: true }));
  w.revert(h2); // the head moved: only an any-head lookup still sees the grant
  refused(w, () => defer(w, 'R2-S1', h2), /owner granted extra round 3 \(unspent\)/, 'grant at the old head');
  // and the ask itself now stops recommending the follow-up path
  const again = w.cli(['triage', 'round-request', '--pr', '7']);
  assertExit(again, 0, again.stderr + again.stdout);
  assert.equal(again.json.recommend, 'extra-round');
});

test('defer-fixes: accepts carried across a resolution-only round are included; the issues are filed per round and a retry after an interruption files nothing twice', (t) => {
  const w = roundWorld(t);
  const { h1, h2 } = w.atCap();
  // a resolution-only round 3 reviewed the same code and accepted (and had fixed) one more low item
  w.edit((s) => {
    const r2 = s.rounds[1];
    const extra = { ...r2.items[0], id: 'R3-S1', round: 3, title: 'Other idea', fingerprint: 'fp-r3', line: 7, file: 'src/a.js' };
    s.rounds.push({ ...r2, n: 3, items: [extra], resolutionOnly: true, admission: undefined });
  });
  w.revert(h2);
  refused(w, () => defer(w, 'R2-S1', h2), /exactly the accepted fixes no round has reviewed \(R2-S1, R3-S1\)|\(R3-S1, R2-S1\)/, 'a partial set');
  const r = defer(w, 'R3-S1,R2-S1', h2);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.deepEqual([r.json.deferred, r.json.rounds], [['R2-S1', 'R3-S1'], [2, 3]]);
  assert.equal(w.cli(['state', 'outcome']).json.clean, true);
  // interrupted after the first round's issues: the retry skips what is filed and files the rest
  const first = w.cli(['followups', 'create', '--round', '2']);
  assert.deepEqual(first.json.created.map((c) => c.id), ['R2-S1']);
  const posts = () => w.fake.lines().filter((l) => l.startsWith(`api -X POST repos/${w.slug}/issues `)).length;
  assert.equal(posts(), 1);
  const retry2 = w.cli(['followups', 'create', '--round', '2']);
  assert.deepEqual([retry2.json.created, retry2.json.skipped], [[], ['R2-S1']]);
  const second = w.cli(['followups', 'create', '--round', '3']);
  assert.deepEqual(second.json.created.map((c) => c.id), ['R3-S1']);
  assert.equal(posts(), 2, 'one issue per item, none twice');
  assert.ok(h1);
});

test('defer-fixes: Claude cannot reopen a deferral (claude-ruling refuses, state untouched); the owner\'s typed ruling can, and the Rulings row stays', async (t) => {
  const w = roundWorld(t);
  const { h2 } = reverted(w);
  assertExit(defer(w, 'R2-S1', h2), 0);
  assertExit(w.cli(['followups', 'create', '--round', '2']), 0);
  for (const decision of ['ACCEPT', 'FOLLOW-UP', 'REJECT']) {
    refused(w, () => w.cli(['triage', 'claude-ruling', '--round', '2', '--id', 'R2-S1', '--decision', decision, '--reason', 'x', '--pr', '7']), /deferred past the round limit.*only the owner's typed ruling/, `claude ${decision}`);
  }
  const asked = w.cli(['triage', 'ruling-request', '--pr', '7', '--ids', 'R2-S1']);
  assertExit(asked, 0, asked.stderr + asked.stdout);
  const digest = /content ([0-9a-f]{12})/.exec(asked.json.line)[1];
  assert.ok(ownerRules(t, 'R2-S1: reject', rulingRequest(7, ['R2-S1'], w.slug, digest)), 'the owner answered');
  const ruled = w.cli(['triage', 'owner-ruling', '--round', '2', '--id', 'R2-S1', '--decision', 'REJECT', '--reason', 'owner says drop it', '--owner-quote', 'R2-S1: reject', '--pr', '7']);
  assertExit(ruled, 0, ruled.stderr + ruled.stdout);
  const { rulingsBlock } = await import('../pipeline/lib/triage.mjs');
  assert.match(rulingsBlock(w.state()), /R2-S1 · REJECT · SUGGESTION · maintainability · by owner · .*why: owner says drop it/, 'the row stays, with the owner\'s attribution');
  assert.equal(w.item('R2-S1').roundCapDeferral.fixHead, h2, 'the item-level mark survives the owner ruling');
});

test('defer-fixes: a second call finds nothing left to defer', (t) => {
  const w = roundWorld(t);
  const { h2 } = reverted(w);
  assertExit(defer(w, 'R2-S1', h2), 0);
  refused(w, () => defer(w, 'R2-S1', h2), /nothing to defer/, 'again');
});

test('defer-fixes: refused when main was merged in after the last reviewed head with no base-only round, and the merge moved the content hash', (t) => {
  const w = roundWorld(t);
  const { h2 } = reverted(w);
  // main edits a line two above the one the PR changed (src/a.js line 12): the merge is clean, and the PR's own patch now has other context lines, so its content hash moves
  w.repo.git(['checkout', '-q', 'main']);
  w.repo.write('src/a.js', aFile(false).replace('export const v10 = 10;', 'export const v10 = 1000;'));
  w.repo.commit('main edits near the PR');
  w.repo.git(['checkout', '-q', 'feat/x']);
  w.repo.git(['merge', '--no-edit', 'main']);
  refused(w, () => defer(w, 'R2-S1', h2), /tree is not back at the last reviewed content/, 'main merged in');
});

test('defer-fixes: a cached BLOCKING accept fixed after the last round (next to a low accept in another file) is refused, and round-request recommends the round (R1-F1)', (t) => {
  const w = roundWorld(t);
  const { h2 } = w.atCap();
  // round 2 also holds a copy of a BLOCKING ACCEPT that reuseRuled carried over unimplemented; the agent fixed it in the round-2 fix commit and marked it (the CLI records when)
  w.edit((s) => {
    const base = s.rounds[1].items[0];
    s.rounds[1].items.push({
      ...base, id: 'R2-B1', bucket: 'BLOCKING', category: 'bug', file: 'src/a.js', title: 'Cached bug', fingerprint: 'fp-cached-blocking',
      final: { decision: 'ACCEPT', by: 'cache', needsHuman: false, reason: 'accepted in round 1' }, implemented: false,
    });
  });
  assertExit(w.cli(['state', 'mark-implemented', '--ids', 'R2-B1']), 0);
  assert.equal(w.item('R2-B1').implementedAfterRound, 2, 'the mark records the newest round at the time');
  const asked = w.cli(['triage', 'round-request', '--pr', '7']);
  assertExit(asked, 0, asked.stderr + asked.stdout);
  assert.equal(asked.json.recommend, 'extra-round', 'the ask agrees with the command');
  w.revert(h2);
  refused(w, () => defer(w, 'R2-S1', h2), /R2-B1 is an accepted BLOCKING or security fix marked implemented that is not proven to be in the last reviewed head/, 'cached BLOCKING accept');
  assert.equal(w.item('R2-B1').implemented, true, 'the state still says it is in, and nothing was dropped');
});

test('defer-fixes: an extra round recorded for this PR whose provenance cannot be confirmed refuses (it may be the owner\'s), and so does the ask\'s recommendation (R1-F2)', (t) => {
  const w = roundWorld(t);
  const { h2 } = w.atCap();
  const record = ownerGrants(t, 'extra round', roundRequest(7, 3, h2, w.slug), OWNER_ENTRY, 'missing');
  assert.ok(record, 'the recorder wrote the grant');
  cleanupAtExit(markerPath(grantIdOf(record)));
  t.after(() => rmSync(markerPath(grantIdOf(record)), { force: true }));
  w.revert(h2);
  refused(w, () => defer(w, 'R2-S1', h2), /recorded for round 3 but cannot be confirmed as typed by the owner/, 'unconfirmed grant');
  const again = w.cli(['triage', 'round-request', '--pr', '7']);
  assertExit(again, 0, again.stderr + again.stdout);
  assert.equal(again.json.recommend, 'extra-round');
});

test('defer-fixes: --fix-head must descend from the last reviewed head: an older head (the original feature head, round 1\'s) is refused (R1-F3)', (t) => {
  const w = roundWorld(t);
  const { h1, h2 } = reverted(w);
  refused(w, () => defer(w, 'R2-S1', w.head), /older than the last reviewed head/, 'an older head with other content');
  assert.ok(h1);
  const ok = defer(w, 'R2-S1', h2);
  assertExit(ok, 0, ok.stderr + ok.stdout);
});

// A second item waiting for a human next to a deferral, to run the other writers of the state on it.
const withWaiting = (w) => w.edit((s) => {
  const { roundCapDeferral: _mark, ...rest } = s.rounds[1].items[0];
  s.rounds[1].items.push({ ...rest, id: 'R2-S2', title: 'Another idea', fingerprint: 'fp-waiting', line: 7, final: { decision: 'REJECT', by: 'arbiter', needsHuman: true, reason: 'unsure', cause: 'low-confidence' }, implemented: false });
});

test('defer-fixes: a later claude-ruling or second-review keeps the state at version 3, never back at 2 (R1-B1)', (t) => {
  const w = roundWorld(t);
  const { h2 } = reverted(w);
  assertExit(defer(w, 'R2-S1', h2), 0);
  assert.equal(w.state().version, 3);
  withWaiting(w);
  const ruled = w.cli(['triage', 'claude-ruling', '--round', '2', '--id', 'R2-S2', '--decision', 'FOLLOW-UP', '--reason', 'later', '--pr', '7']);
  assertExit(ruled, 0, ruled.stderr + ruled.stdout);
  assert.equal(w.state().version, 3, 'claude-ruling');
  // a second review on another waiting item
  w.edit((s) => {
    s.rounds[1].items.push({ ...s.rounds[1].items.find((i) => i.id === 'R2-S2'), id: 'R2-S3', title: 'A third idea', fingerprint: 'fp-third', line: 9, final: { decision: 'REJECT', by: 'arbiter', needsHuman: true, reason: 'unsure', cause: 'low-confidence' }, implemented: false });
  });
  const second = w.cli(['triage', 'second-review', '--round', '2', '--ids', 'R2-S3', '--pr', '7'], {
    FAKE_CODEX_OUTPUT: w.file('second.json', { items: [{ id: 'R2-S3', decision: 'REJECT', confidence: 'high', reasoning: 'not worth it' }] }),
  });
  assertExit(second, 0, second.stderr + second.stdout);
  assert.equal(w.state().version, 3, 'second-review');
});

test('defer-fixes: a second review is refused for a deferral without running Codex, state untouched (R1-F4)', (t) => {
  const w = roundWorld(t);
  const { h2 } = reverted(w);
  assertExit(defer(w, 'R2-S1', h2), 0);
  refused(w, () => w.cli(['triage', 'second-review', '--round', '2', '--ids', 'R2-S1', '--pr', '7']), /deferred past the round limit.*only the owner's typed ruling/, 'second-review of a deferral');
});

test('defer-fixes: a finding raised again in a later granted round links the follow-up issue already filed for it, and the triage comment says so (no second issue)', (t) => {
  const w = roundWorld(t);
  const { h1, h2 } = reverted(w);
  assertExit(defer(w, 'R2-S1', h2), 0);
  assertExit(w.cli(['followups', 'create', '--round', '2']), 0);
  w.repo.write('src/more.js', 'export const more = 1;\n'); // new work the granted round reviews
  const h4 = w.repo.commit('more work');
  const posts = () => w.fake.lines().filter((l) => l.startsWith(`api -X POST repos/${w.slug}/issues `)).length;
  assert.equal(posts(), 1);
  // the owner grants round 3 (for the head the ask named); Codex raises the deferred finding again
  const record = ownerGrants(t, 'extra round', roundRequest(7, 3, h4, w.slug));
  assert.ok(record, 'the recorder wrote the grant');
  cleanupAtExit(markerPath(grantIdOf(record)));
  t.after(() => rmSync(markerPath(grantIdOf(record)), { force: true }));
  const third = w.codex(3, { summary: 'Reviewed.', blocking: [], suggestions: [low({ title: 'Issue 2' })], worth_considering: [] }, { from: h1, to: h4 });
  assertExit(third, 0, third.stderr + third.stdout);
  const again = w.item('R3-S1');
  assert.equal(again.followupIssue, w.issueUrl(31), 'linked to the open follow-up');
  assert.deepEqual(again.reraisedDeferral, { id: 'R2-S1', issue: w.issueUrl(31) });
  // it is ruled a follow-up again: no second issue is filed
  w.edit((st) => { st.rounds[2].items[0].final = { decision: 'FOLLOW-UP', by: 'judge', needsHuman: false, reason: 'already filed' }; });
  const filed = w.cli(['followups', 'create', '--round', '3']);
  assertExit(filed, 0, filed.stderr + filed.stdout);
  assert.deepEqual([filed.json.created, filed.json.skipped], [[], ['R3-S1']]);
  assert.equal(posts(), 1, 'no duplicate issue');
  const published = w.cli(['comment', '--pr', '7', '--kind', 'triage']);
  assertExit(published, 0, published.stderr + published.stdout);
  const body = w.fake.comments().map((c) => c.body).find((b) => b.includes('Raised again after a deferral'));
  assert.ok(body, 'the triage comment has the section');
  assert.match(body, /- R3-S1: the same finding as R2-S1, whose fix was deferred past the round limit; follow-up issue https:\/\/github\.com\/[^ ]+\/issues\/31 is already filed, no new issue/);
  // R2-F3: raised again and accepted (its fix is in this PR now), the line must not say "no new issue" about a fix that merges: it says to close the issue
  w.edit((st) => { st.rounds[2].items[0].final = { decision: 'ACCEPT', by: 'judge', needsHuman: false, reason: 'still true' }; });
  const again2 = w.cli(['comment', '--pr', '7', '--kind', 'triage']);
  assertExit(again2, 0, again2.stderr + again2.stdout);
  const bodies = w.fake.comments().map((c) => c.body).filter((b) => b.includes('Raised again after a deferral'));
  const latest = bodies.at(-1);
  assert.match(latest, /- R3-S1: the same finding as R2-S1, whose fix was deferred past the round limit; it is accepted again and is being fixed in this PR: close follow-up issue https:\/\/github\.com\/[^ ]+\/issues\/31 when this PR merges/);
  assert.doesNotMatch(latest, /R3-S1: .*no new issue/);
});

test('defer-fixes: an EARLIER round\'s accept ruled and fixed after the last reviewed head is refused too, and round-request recommends the round (R2-F1)', (t) => {
  const w = roundWorld(t);
  const { h2 } = w.atCap();
  // round 1 holds a BLOCKING item that waited for a human; it was ruled ACCEPT after round 2, and fixed in the round-2 fix commit next to the low R2-S1
  w.edit((s) => {
    s.rounds[0].items.push({
      ...s.rounds[0].items[0], id: 'R1-B9', bucket: 'BLOCKING', category: 'bug', file: 'src/a.js', title: 'Late bug', fingerprint: 'fp-late',
      final: { decision: 'ACCEPT', by: 'claude', needsHuman: false, reason: 'ruled after round 2', claude: { ruledAt: 'x', cause: 'low-confidence', critical: true, overruled: {} } }, implemented: false,
    });
  });
  assertExit(w.cli(['state', 'mark-implemented', '--ids', 'R1-B9']), 0);
  assert.equal(w.item('R1-B9').implementedAfterRound, 2);
  const asked = w.cli(['triage', 'round-request', '--pr', '7']);
  assertExit(asked, 0, asked.stderr + asked.stdout);
  assert.equal(asked.json.recommend, 'extra-round');
  w.revert(h2);
  refused(w, () => defer(w, 'R2-S1', h2), /R1-B9 is an accepted BLOCKING or security fix marked implemented that is not proven/, 'earlier-round accept fixed after the last review');
  // a state from before the field (no record) falls back to the round as well
  w.edit((s) => { delete s.rounds[0].items.find((i) => i.id === 'R1-B9').implementedAfterRound; });
  refused(w, () => defer(w, 'R2-S1', h2), /R1-B9 is an accepted .*not proven/, 'no record of when it was marked');
});

test('defer-fixes: main merged in after the revert, then recorded as a base-only round: the deferral goes through anchored at the last REVIEWED head, and the refusal names the remedy (R2-F2)', (t) => {
  const w = roundWorld(t);
  const { h1, h2 } = reverted(w);
  w.repo.git(['checkout', '-q', 'main']);
  w.repo.write('src/a.js', aFile(false).replace('export const v10 = 10;', 'export const v10 = 1000;'));
  w.repo.commit('main edits near the PR');
  w.repo.git(['checkout', '-q', 'feat/x']);
  w.repo.git(['merge', '--no-edit', 'main']);
  const merged = w.repo.git(['rev-parse', 'HEAD']).trim();
  refused(w, () => defer(w, 'R2-S1', h2), /tree is not back at the last reviewed content.*merged in since that head.*base-only round first/, 'main merged in, no base-only round yet');
  // the update is recorded as a base-only round (Codex is not run): the anchor moves to the merged content
  w.prHead(merged);
  const base = w.codex(3, findingsOf(), { from: h1, to: merged });
  assertExit(base, 0, base.stderr + base.stdout);
  assert.equal(w.state().rounds.at(-1).baseOnly, true, 'the last round is a base-only one');
  const ok = defer(w, 'R2-S1', h2);
  assertExit(ok, 0, ok.stderr + ok.stdout);
  const item = w.item('R2-S1');
  assert.deepEqual([item.final.claude.reviewedHead, item.roundCapDeferral.reviewedHead], [h1, h1], 'the issue compares against the reviewed head, not the base-only one');
  assert.equal(item.roundCapDeferral.fixHead, h2);
  assert.equal(w.cli(['state', 'outcome']).json.clean, true);
});

test('defer-fixes: main merged in BEFORE the fix was made (a base-only round recorded before it): the anchor is that base-only round, so the issue compares just the fix (R3-F1)', (t) => {
  const w = roundWorld(t);
  const h1 = w.reviewAndFix(1, w.base, w.head, [low({ title: 'Issue 1' })]);
  // round 2 (the automatic extra round) reviews h1 and accepts a low-severity suggestion, but the fix is not made yet
  const found = w.codex(2, findingsOf([], [low({ title: 'Issue 2' })]), { from: w.head, to: h1 });
  assertExit(found, 0, found.stderr + found.stdout);
  assertExit(w.judge(2, { 'R2-S1': ['ACCEPT'] }), 0);
  // main moves and is merged in; that update is recorded as base-only round 3
  w.repo.git(['checkout', '-q', 'main']);
  w.repo.write('src/a.js', aFile(false).replace('export const v10 = 10;', 'export const v10 = 1000;'));
  w.repo.commit('main edits near the PR');
  w.repo.git(['checkout', '-q', 'feat/x']);
  w.repo.git(['merge', '--no-edit', 'main']);
  const merged = w.repo.git(['rev-parse', 'HEAD']).trim();
  w.prHead(merged);
  const base = w.codex(3, findingsOf(), { from: h1, to: merged });
  assertExit(base, 0, base.stderr + base.stdout);
  assert.equal(w.state().rounds.at(-1).baseOnly, true);
  // the fix is committed on top of the merge, then taken out
  w.repo.write('src/fix2.js', 'export const fix2 = 2;\n');
  const h2 = w.repo.commit('fix 2');
  assertExit(w.cli(['state', 'mark-implemented', '--ids', 'R2-S1']), 0);
  w.revert(h2);
  const ok = defer(w, 'R2-S1', h2);
  assertExit(ok, 0, ok.stderr + ok.stdout);
  const item = w.item('R2-S1');
  assert.deepEqual([item.final.claude.reviewedHead, item.roundCapDeferral.reviewedHead], [merged, merged], 'anchored at the base-only round the fix sits on, not the older reviewed head');
  assert.equal(item.roundCapDeferral.fixHead, h2);
  const filed = w.cli(['followups', 'create', '--round', '2']);
  assertExit(filed, 0, filed.stderr + filed.stdout);
  const post = w.fake.calls().find((c) => c.argv.join(' ').startsWith(`api -X POST repos/${w.slug}/issues `));
  assert.ok(JSON.parse(post.stdin).body.includes(`git diff ${merged} ${h2}`), 'the compare command shows just the fix');
  assert.equal(w.cli(['state', 'outcome']).json.clean, true);
});

test('defer-fixes: refused when the trusted base config cannot be read (the fork point has no .claude/pipeline.yml), state untouched (R1-F2)', (t) => {
  const w = roundWorld(t);
  const { h2 } = reverted(w);
  // main drops the config and is merged into the PR, which keeps its own copy: the fork point (main's tip) has no pipeline.yml, the working tree does
  w.repo.git(['checkout', '-q', 'main']);
  w.repo.git(['rm', '-q', '.claude/pipeline.yml']);
  w.repo.commit('main drops the config');
  w.repo.git(['checkout', '-q', 'feat/x']);
  w.repo.git(['merge', '--no-edit', '--no-commit', 'main']);
  w.repo.git(['checkout', 'HEAD', '--', '.claude/pipeline.yml']);
  w.repo.commit('merge main, keep the config');
  refused(w, () => defer(w, 'R2-S1', h2), /severity could not be judged: the trusted base config is unreadable/, 'no fork point config');
});

test('round-request: recommends the extra round, not the follow-up, when the trusted base config cannot be read, matching defer-fixes\' refusal (R2-F1)', (t) => {
  const w = roundWorld(t);
  const { h2 } = w.atCap();
  const before = w.cli(['triage', 'round-request', '--pr', '7']);
  assertExit(before, 0, before.stderr + before.stdout);
  assert.equal(before.json.recommend, 'follow-up', 'with a readable fork point config the follow-up is offered');
  // same setup as the defer-fixes R1-F2 test: main drops the config and is merged into the PR, which keeps its own copy
  w.repo.git(['checkout', '-q', 'main']);
  w.repo.git(['rm', '-q', '.claude/pipeline.yml']);
  w.repo.commit('main drops the config');
  w.repo.git(['checkout', '-q', 'feat/x']);
  w.repo.git(['merge', '--no-edit', '--no-commit', 'main']);
  w.repo.git(['checkout', 'HEAD', '--', '.claude/pipeline.yml']);
  w.repo.commit('merge main, keep the config');
  const r = w.cli(['triage', 'round-request', '--pr', '7']);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.recommend, 'extra-round');
  assert.match(r.json.why, /trusted base config is unreadable/);
  assert.doesNotMatch(r.json.summary, /say "follow up"/);
  assert.ok(r.json.head && r.json.line.includes('Extra review round needed #7'), 'the ask itself and its line are still produced');
  refused(w, () => defer(w, 'R2-S1', h2), /trusted base config is unreadable/, 'defer-fixes agrees');
});

// ---- the owner's click on a Follow up button (round-v2-follow-up): defer-fixes reads what became of it, in process with a temp account home (ctx.home) holding the click files ----
const homes = [];
process.on('exit', () => { for (const h of homes) rmSync(h, { recursive: true, force: true }); });
// A temp account home with a follow-up ask for PR 7 and the click state `plant` leaves: instructed (a spent marker), refused / settled-garbage (a settled pointer), unverified (an unreadable spent marker), none.
function clickHome(w, h2, state) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'defer-click-')));
  homes.push(home);
  if (state === 'none') return home;
  const issued = issueAsk({ ...roundAsk({ repo: w.slug, pr: 7, line: roundRequest(7, 3, h2, w.slug), variant: 'round-v2-follow-up' }), home });
  assert.ok(issued.askId, JSON.stringify(issued));
  const id = issued.askId;
  const at = new Date().toISOString();
  const marker = { v: 1, askId: id, clickId: 'c'.repeat(16), toolUseId: 'toolu_x', answeredAt: at, dialogSha256: 'd'.repeat(64) };
  const put = (name, body) => writeFileSync(join(asksDir(home), name), typeof body === 'string' ? body : `${JSON.stringify(body)}\n`);
  if (state === 'instructed') put(`${id}.spent`, { ...marker, declined: true, instruction: 'follow-up' });
  else if (state === 'unverified') put(`${id}.spent`, 'not json');
  else if (state === 'refused') { put(`${id}.${'c'.repeat(16)}.pending`, '{}'); put(`${id}.${'c'.repeat(16)}.settled`, { v: 1, askId: id, clickId: 'c'.repeat(16), outcome: 'refused', reason: 'not-a-human-answer', settledAt: at }); }
  else if (state === 'refused-at-once') put(`${id}.${'c'.repeat(16)}.settled`, { v: 1, askId: id, clickId: 'c'.repeat(16), outcome: 'refused', reason: 'too-fast', settledAt: at }); // #613: the hook's own refusal, no pointer
  else if (state === 'refused-then-newer-ask') { // #619: the refused click is on an ask a newer, unanswered one superseded
    put(`${id}.${'c'.repeat(16)}.settled`, { v: 1, askId: id, clickId: 'c'.repeat(16), outcome: 'refused', reason: 'too-fast', settledAt: at });
    const newer = issueAsk({ ...roundAsk({ repo: w.slug, pr: 7, line: roundRequest(7, 3, h2, w.slug), variant: 'round-v2-follow-up' }), home });
    assert.ok(newer.askId, JSON.stringify(newer));
  } else throw new Error(state);
  return home;
}
const deferIn = (w, home, ids, fixHead, extra = []) => {
  const env = { ...process.env, ...w.fake.env, PIPELINE_LOCK_DIR: join(w.scratch, 'locks'), ...floorEnv() };
  return triageRun(['defer-fixes', '--pr', '7', '--ids', ids, '--fix-head', fixHead, '--reason', 'minor, file it', ...extra], { cwd: w.repo.dir, env, home, managedPaths: [] });
};

test('defer-fixes: followUpClick is on every answer; a refused or unreadable Follow up click refuses (state untouched), --typed-follow-up lifts only that; instructed and none proceed', async (t) => {
  // failure caught: a deferral saved after an owner click on Follow up that was never verified (the click grants nothing, so no other rule stops it), or a refusal that hides what became of the click
  const w = roundWorld(t);
  const { h2 } = w.atCap(); // the fix is still in the tree: the probe shape
  const before = w.stateText();
  const probe = async (state, extra = []) => deferIn(w, clickHome(w, h2, state), 'R2-S1', h2, extra);
  const none = await probe('none');
  assert.equal(none.exitCode, 1);
  assert.match(none.output.reason, /tree is not back/);
  assert.equal(none.output.followUpClick.state, 'none', 'no click: the typed words are the owner\'s, as today');
  const inst = await probe('instructed');
  assert.match(inst.output.reason, /tree is not back/, 'the pre-revert probe: the expected refusal carries the state');
  assert.equal(inst.output.followUpClick.state, 'instructed');
  for (const bad of ['refused', 'unverified']) {
    const r = await probe(bad);
    assert.equal(r.exitCode, 1, bad);
    assert.match(r.output.reason, /click on the follow-up dialog could not be verified.*round-request --pr 7 --ask.*--typed-follow-up/s, bad);
    assert.equal(r.output.followUpClick.state, bad);
    const lifted = await probe(bad, ['--typed-follow-up']);
    assert.match(lifted.output.reason, /tree is not back/, `${bad}: only the click refusal is lifted, every other refusal still applies`);
    assert.deepEqual([lifted.output.followUpClick.state, lifted.output.followUpClick.override], [bad, 'typed']);
  }
  assert.equal(w.stateText(), before, 'nothing saved by any refusal');
  // reverted: an instructed click proceeds, with the state printed
  const h3 = w.revert(h2);
  assert.ok(h3);
  const done = await deferIn(w, clickHome(w, h2, 'instructed'), 'R2-S1', h2);
  assert.equal(done.exitCode, 0, JSON.stringify(done.output));
  assert.deepEqual([done.output.deferred, done.output.followUpClick.state], [['R2-S1'], 'instructed']);
});

test('defer-fixes: a refused Follow up click then the owner\'s typed "follow up": --typed-follow-up completes the deferral and echoes the override', async (t) => {
  // failure caught: a refused click that can never be recovered from (the owner typed the words, and the escape is missing), or an escape that is not recorded in the answer
  const w = roundWorld(t);
  const { h2 } = reverted(w);
  const stuck = await deferIn(w, clickHome(w, h2, 'refused'), 'R2-S1', h2);
  assert.equal(stuck.exitCode, 1);
  const ok = await deferIn(w, clickHome(w, h2, 'refused'), 'R2-S1', h2, ['--typed-follow-up']);
  assert.equal(ok.exitCode, 0, JSON.stringify(ok.output));
  assert.deepEqual([ok.output.followUpClick.state, ok.output.followUpClick.override], ['refused', 'typed']);
});

test('defer-fixes: after an instructed Follow up click a sensitive-path finding is still refused (the click grants nothing and lifts no severity rule), with the click state printed', async (t) => {
  // failure caught: a verified Follow up click read as permission, so an accepted fix on a high_risk path is filed away as a follow-up without the extra round the severity rule demands
  const w = roundWorld(t);
  const { h2 } = reverted(w);
  w.config({ yml: 'risk:\n  high_risk_paths: ["src/big.js"]\n' });
  const before = w.stateText();
  const r = await deferIn(w, clickHome(w, h2, 'instructed'), 'R2-S1', h2);
  assert.equal(r.exitCode, 1, JSON.stringify(r.output));
  assert.match(r.output.reason, /not low severity \(.*sensitive path/);
  assert.equal(r.output.followUpClick.state, 'instructed');
  assert.equal(w.stateText(), before, 'nothing saved');
});

test('defer-fixes: a Follow up click the hook refused at once (#613), or refused on an ask a newer unanswered one replaced (#619), refuses the deferral until --typed-follow-up', async (t) => {
  // failure caught: an Enter under 2 s (too-fast) is refused before anything is written, or the owner is asked again and the new ask has no click yet, so defer-fixes reads "no click" and files a deferral nobody verified
  const w = roundWorld(t);
  const { h2 } = reverted(w);
  const before = w.stateText();
  for (const state of ['refused-at-once', 'refused-then-newer-ask']) {
    const r = await deferIn(w, clickHome(w, h2, state), 'R2-S1', h2);
    assert.equal(r.exitCode, 1, state);
    assert.match(r.output.reason, /click on the follow-up dialog could not be verified.*--typed-follow-up/s, state);
    assert.equal(r.output.followUpClick.state, 'refused', state);
    assert.match(r.output.followUpClick.note, /too-fast/, state);
    assert.equal(w.stateText(), before, `${state}: nothing saved`);
  }
  const ok = await deferIn(w, clickHome(w, h2, 'refused-at-once'), 'R2-S1', h2, ['--typed-follow-up']);
  assert.equal(ok.exitCode, 0, JSON.stringify(ok.output));
  assert.equal(ok.output.followUpClick.override, 'typed');
});

// ---- cap-defer (review.cap_low_accepts): the first step of `round publish`, through the real CLI ---------------------------------------------------------------------------
// max_rounds 1: round 1 accepted one low fix nobody built.
function capWorld(t, opts = {}) {
  const w = roundWorld(t, opts);
  assertExit(w.codex(1, findingsOf([], [low({ title: 'Issue 1' })])), 0);
  assertExit(w.judge(1, { 'R1-S1': ['ACCEPT'] }), 0);
  return w;
}
const capDefer = (w, round = '1', pr = '7') => w.cli(['triage', 'cap-defer', '--pr', pr, '--round', round]);
const issuePosts = (w) => w.fake.lines().filter((l) => l.startsWith(`api -X POST repos/${w.slug}/issues `)).length;

test('cap-defer: round publish defers the unbuilt low accept, files its issue, reads clean; a rerun (applied false) still reports it and files nothing twice', (t) => {
  const w = capWorld(t);
  const r = w.cli(['round', 'publish', '--pr', '7', '--round', '1']);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.deepEqual([r.json.capDeferral.applied, r.json.capDeferral.ids, r.json.accepted.count, r.json.outcome.clean, r.json.outcome.capDeferred], [true, ['R1-S1'], 0, true, ['R1-S1']]);
  assert.deepEqual(r.json.followups.map((f) => f.id), ['R1-S1']);
  const item = w.item('R1-S1');
  assert.deepEqual([item.final.decision, item.final.postMax.rule, item.implemented === true, w.state().version], ['FOLLOW-UP', 'cap-low', false, 10]);
  assert.equal(issuePosts(w), 1);
  assert.ok(JSON.parse(w.fake.calls().find((c) => c.argv.join(' ').startsWith(`api -X POST repos/${w.slug}/issues `)).stdin).body.includes('deferred unapplied'));
  // the retry: the state already holds it, so nothing is applied, the skill still sees the ids (F6), and no second issue is filed
  const again = w.cli(['round', 'publish', '--pr', '7', '--round', '1']);
  assertExit(again, 0, again.stderr + again.stdout);
  assert.deepEqual([again.json.capDeferral.applied, again.json.capDeferral.ids, again.json.capDeferral.rounds, again.json.outcome.capDeferred, again.json.outcome.clean], [false, ['R1-S1'], [], ['R1-S1'], true]);
  assert.equal(issuePosts(w), 1);
});

test('cap-defer: every refusal is exit 0 applied:false with the state untouched (label mode, the working-tree switch, a dirty tree, an already published round); a wrong PR is exit 1', (t) => {
  const unchanged = (w, re, label, run = () => capDefer(w)) => {
    const before = w.stateText();
    const r = run();
    assertExit(r, 0, r.stderr + r.stdout);
    assert.equal(r.json.applied, false, label);
    assert.match(r.json.refusals.join(';'), re, label);
    assert.equal(w.stateText(), before, `${label}: state untouched`);
  };
  unchanged(capWorld(t, { mode: 'label' }), /only with owner_approval: chat/, 'label mode');
  const sw = capWorld(t);
  sw.config({ review: '  cap_low_accepts: extra-round\n' });
  unchanged(sw, /review.cap_low_accepts is extra-round/, 'a PR switching it off');
  const dirty = capWorld(t);
  writeFileSync(join(dirty.repo.dir, 'stray.txt'), 'x');
  unchanged(dirty, /uncommitted changes/, 'dirty tree');
  const published = capWorld(t);
  assertExit(published.cli(['comment', '--pr', '7', '--kind', 'triage']), 0);
  unchanged(published, /already published with its accepts/, 'decided once');
  const wrong = capWorld(t);
  const before = wrong.stateText();
  const r = capDefer(wrong, '1', '8');
  assertExit(r, 1);
  assert.equal(r.json.error, 'identity-mismatch');
  assert.equal(wrong.stateText(), before);
});

test('cap-defer: a round already published is never deferred through a later unpublished round, and a triage comment that cannot be decoded counts as published (R1-B3, R1-F1)', (t) => {
  // Failure caught: round 1's accept was shown on the PR, then an unpublished resolution-only round 2 lets cap-defer rewrite it to a FOLLOW-UP (the publish-sync rules cannot reconcile that); an edited, undecodable comment read as "not published".
  const w = capWorld(t);
  assertExit(w.cli(['comment', '--pr', '7', '--kind', 'triage']), 0);
  w.edit((s) => {
    const r1 = s.rounds[0];
    const extra = { ...r1.items[0], id: 'R2-S1', round: 2, title: 'Other idea', fingerprint: 'fp-r2', line: 7, file: 'src/a.js' };
    s.rounds.push({ ...r1, n: 2, items: [extra], resolutionOnly: true, admission: undefined });
  });
  const before = w.stateText();
  const r = capDefer(w, '2');
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.applied, false);
  assert.match(r.json.refusals.join(';'), /R1-S1 is already published with its accept/);
  assert.equal(w.stateText(), before, 'state untouched');
  const damaged = capWorld(t);
  damaged.fake.addComment({ body: `${MARKERS.triage}\nnot a state` });
  const damagedBefore = damaged.stateText();
  const d = capDefer(damaged);
  assertExit(d, 0, d.stderr + d.stdout);
  assert.equal(d.json.applied, false);
  assert.match(d.json.refusals.join(';'), /triage comment on the PR cannot be read/);
  assert.equal(damaged.stateText(), damagedBefore, 'state untouched');
});

test('cap-defer: the owner\'s extra round (any head) wins, and a record whose provenance cannot be confirmed refuses (the real strict lookups)', (t) => {
  for (const [provenance, re] of [[undefined, /owner granted extra round 2 \(unspent\)/], ['missing', /recorded for round 2 but cannot be confirmed as typed by the owner/]]) {
    const w = capWorld(t);
    const record = provenance === undefined ? ownerGrants(t, 'extra round', roundRequest(7, 2, w.head, w.slug)) : ownerGrants(t, 'extra round', roundRequest(7, 2, w.head, w.slug), OWNER_ENTRY, provenance);
    assert.ok(record, 'the recorder wrote the grant');
    cleanupAtExit(markerPath(grantIdOf(record)));
    t.after(() => rmSync(markerPath(grantIdOf(record)), { force: true }));
    const before = w.stateText();
    const r = capDefer(w);
    assertExit(r, 0, r.stderr + r.stdout);
    assert.equal(r.json.applied, false);
    assert.match(r.json.refusals.join(';'), re);
    assert.equal(w.stateText(), before);
  }
});

test('cap-defer: accepts carried by a later resolution-only round are deferred too, and the issues are filed per round (an interrupted publish files the rest, none twice)', (t) => {
  const w = capWorld(t);
  w.edit((s) => {
    const r1 = s.rounds[0];
    const extra = { ...r1.items[0], id: 'R2-S1', round: 2, title: 'Other idea', fingerprint: 'fp-r2', line: 7, file: 'src/a.js' };
    s.rounds.push({ ...r1, n: 2, items: [extra], resolutionOnly: true, admission: undefined });
  });
  const r = capDefer(w, '2');
  assertExit(r, 0, r.stderr + r.stdout);
  assert.deepEqual([r.json.applied, r.json.ids, r.json.rounds], [true, ['R1-S1', 'R2-S1'], [1, 2]]);
  // interrupted after round 1's issue only: the publish files the rest and skips what exists
  assertExit(w.cli(['followups', 'create', '--round', '1']), 0);
  assert.equal(issuePosts(w), 1);
  const pub = w.cli(['round', 'publish', '--pr', '7', '--round', '2']);
  assertExit(pub, 0, pub.stderr + pub.stdout);
  assert.deepEqual([pub.json.capDeferral.applied, pub.json.capDeferral.rounds, pub.json.outcome.clean, pub.json.outcome.capDeferred], [false, [2], true, ['R1-S1', 'R2-S1']]);
  assert.equal(issuePosts(w), 2, 'one issue per item, none twice');
});

test('cap-defer: a publish that fails AFTER the deferral was saved (GitHub write down) is retried by rerunning round publish: the deferral stands, one comment, one issue', (t) => {
  const w = capWorld(t);
  w.fake.setFail({ write: true });
  const first = w.cli(['round', 'publish', '--pr', '7', '--round', '1']);
  assert.notEqual(first.code, 0);
  assert.deepEqual([first.json.step, first.json.ran], ['comment', ['cap-defer']]);
  assert.equal(w.item('R1-S1').final.postMax.rule, 'cap-low', 'saved locally before the comment failed');
  w.fake.setFail({});
  w.prHead(w.head);
  const again = w.cli(['round', 'publish', '--pr', '7', '--round', '1']);
  assertExit(again, 0, again.stderr + again.stdout);
  assert.deepEqual([again.json.capDeferral.applied, again.json.capDeferral.ids, again.json.outcome.clean], [false, ['R1-S1'], true]);
  assert.equal(w.fake.comments().length, 1);
  assert.equal(issuePosts(w), 1);
});

// cp #1146: "split the PR" once the BLOCKING fixes are marked implemented. The blocking loop of eaglewatch #2970: round 1 finds R1-B1, its fix is built; round 2 (the automatic extra round) finds R2-B1 in that fix,
// its fix is built. The caller reverts both fix commits, so the branch holds exactly the tree round 1 reviewed. The proof is that tree identity and nothing else; the owner's typed / clicked follow-up is the only way out
// without a counted round.
const blocking = (title) => low({ title, category: 'bug' });
function blockingLoop(w) {
  const build = (n, from, to) => {
    assertExit(w.codex(n, findingsOf([blocking(`Blocker ${n}`)], []), { from, to }), 0);
    assertExit(w.judge(n, { [`R${n}-B1`]: ['ACCEPT'] }), 0);
    w.repo.write(`src/fix${n}.js`, `export const fix${n} = ${n};\n`);
    const fixed = w.repo.commit(`fix ${n}`);
    assertExit(w.cli(['state', 'mark-implemented', '--ids', `R${n}-B1`]), 0);
    return fixed;
  };
  const h1 = build(1, w.base, w.head);
  const h2 = build(2, w.head, h1);
  return { h1, h2, h3: w.revert(h2, h1) };
}
// What GitHub reports as the tip of the PR's base branch (the compare of the base with itself): the proof holds the refreshed origin/main against it.
// A compare naming any other revision is a 404, as for a commit made locally and not pushed yet: GitHub cannot resolve it.
const githubBaseTip = (w, sha) => {
  const script = JSON.parse(readFileSync(join(w.fake.dir, 'script.json'), 'utf8'));
  w.fake.setScript([
    { match: `repos/${w.slug}/compare/main\\.\\.\\.main\\?`, stdoutJson: { status: 'identical', behind_by: 0, ahead_by: 0, base: sha } },
    { match: `repos/${w.slug}/compare/`, code: 1, stderr: 'gh: Not Found (HTTP 404)' },
    ...script]);
};
// An origin that is the PR's repository and at the base tip GitHub reports.
const withOrigin = (t, w) => {
  const bare = addOrigin(t, w.repo, { slug: w.slug });
  githubBaseTip(w, w.repo.git(['rev-parse', 'refs/remotes/origin/main']).trim());
  return bare;
};
const ownerWord = (t, w, ids, word = 'follow-up') => {
  const asked = w.cli(['triage', 'ruling-request', '--pr', '7', '--ids', ids.join(',')]);
  assertExit(asked, 0, asked.stderr + asked.stdout);
  const digest = /content ([0-9a-f]{12})/.exec(asked.json.line)[1];
  const quote = ids.map((id) => `${id}: ${word}`).join(', ');
  assert.ok(ownerRules(t, quote, rulingRequest(7, ids, w.slug, digest)), 'the owner answered');
  return quote;
};
const ruleOne = (w, round, id, quote) => w.cli(['triage', 'owner-ruling', '--round', String(round), '--id', id, '--decision', 'FOLLOW-UP', '--reason', 'owner splits it out', '--owner-quote', quote, '--pr', '7']);
// Both the request and the ruling are refused, and the state is not touched.
const splitRefused = (w, round, id, re, label) => {
  const before = w.stateText();
  const asked = w.cli(['triage', 'ruling-request', '--pr', '7', '--ids', id]);
  assert.equal(asked.code, 1, `${label}: the request is not offered: ${asked.stdout}${asked.stderr}`);
  assert.match(asked.json.reason, /no owner ruling can be recorded/, label);
  const ruled = ruleOne(w, round, id, `${id}: follow-up`);
  assert.equal(ruled.code, 1, `${label}: ${ruled.stdout}${ruled.stderr}`);
  assert.match(ruled.json.reason, re, label);
  assert.equal(w.stateText(), before, `${label}: state untouched`);
};

test('owner-ruling (#1146): implemented BLOCKING fixes reverted to an earlier reviewed head\'s exact tree are deferred by the owner\'s word: un-marked, no counted round, the review reads clean', (t) => {
  // Failure caught: with the fixes marked implemented, "split the PR" has no path, and the owner pays a counted round for a tree a round already reviewed.
  const w = roundWorld(t);
  blockingLoop(w);
  withOrigin(t, w); // (the proof refreshes the base from the PR's own repository)
  const counted = (r) => !r.baseOnly && !r.resolutionOnly && !r.fableRefresh && !r.catchUp;
  assert.equal(w.cli(['state', 'outcome']).json.clean, false, 'before: the last round reviewed the fixes');
  assertExit(w.cli(['comment', '--pr', '7', '--kind', 'triage']), 0); // the PR holds the state before the rulings
  const quote = ownerWord(t, w, ['R1-B1', 'R2-B1']);
  for (const [round, id] of [[2, 'R2-B1'], [1, 'R1-B1']]) {
    const ruled = ruleOne(w, round, id, quote);
    assertExit(ruled, 0, ruled.stderr + ruled.stdout);
    assert.equal(ruled.json.final.decision, 'FOLLOW-UP');
    assert.equal(ruled.json.published, true, 'published at once, nothing left to post');
    assert.doesNotMatch(ruled.json.next, /pipeline comment/, 'no "run pipeline comment" step');
    const item = w.item(id);
    assert.deepEqual([item.implemented, 'implementedAfterRound' in item, item.final.by, item.final.ownerDeferral.restoredRound], [false, false, 'owner', 1], id);
    assert.equal(item.final.overruled.decision, 'ACCEPT');
  }
  const rounds = w.state().rounds;
  assert.equal(rounds.filter(counted).length, 2, 'no counted round was spent');
  assert.deepEqual([rounds.length, rounds.at(-1).baseOnly, rounds.at(-1).restoredFrom, rounds.at(-1).items.length], [3, true, 1, 0], 'one uncounted round records the restored content');
  assert.equal(w.cli(['state', 'outcome']).json.clean, true, 'after: covered and nothing owed');
  // the rulings are on the PR already (the command published them before it saved anything): `state show` restores the PUBLISHED state and still holds the deferrals, from the PR, not as local-ahead work
  const show = w.cli(['state', 'show', '--pr', '7']);
  assertExit(show, 0);
  assert.equal(show.json.source, 'local', 'in sync with the PR (not local-ahead): nothing is left to publish');
  assert.deepEqual([w.item('R1-B1').final.decision, w.item('R2-B1').final.decision, w.item('R1-B1').implemented], ['FOLLOW-UP', 'FOLLOW-UP', false], 'state show kept the deferrals');
  const filed = w.cli(['followups', 'create', '--round', '1']);
  assertExit(filed, 0, filed.stderr + filed.stdout);
  assert.deepEqual(filed.json.created.map((c) => c.id), ['R1-B1']);
  // the issue link filed afterwards is not an unpublished deferral: the ordinary re-post still goes through
  assertExit(w.cli(['comment', '--pr', '7', '--kind', 'triage']), 0);
});

test('owner-ruling (#1146): one byte different anywhere (the agent-log path included) is not the reviewed tree: nothing is offered, nothing is deferred', (t) => {
  // Failure caught: a proof that leaves a path out (the agent log, coverage) lets an unreviewed edit ride along with the "restored" content.
  for (const file of ['src/extra.js', 'docs/agent-log.md']) {
    const w = roundWorld(t);
    blockingLoop(w);
    w.repo.write(file, 'x\n');
    w.repo.commit('one more file');
    splitRefused(w, 2, 'R2-B1', /R2-B1 does not need a human decision/, file);
  }
});

test('owner-ruling (#1146): the default branch merged in after the reviewed round changes the tree: refused, the owner pays a counted round as before', (t) => {
  // Failure caught: a proof that tolerates main moving underneath records a head that no round reviewed as covered.
  const w = roundWorld(t);
  blockingLoop(w);
  w.repo.git(['checkout', '-q', 'main']);
  w.repo.write('src/main-news.js', 'export const news = 1;\n');
  w.repo.commit('main moves on');
  w.repo.git(['checkout', '-q', 'feat/x']);
  w.repo.git(['merge', '--no-edit', 'main']);
  splitRefused(w, 2, 'R2-B1', /R2-B1 does not need a human decision/, 'main merged in');
});

test('owner-ruling (#1146): without the owner\'s recorded word nothing is deferred, even with the exact tree', (t) => {
  // Failure caught: the agent (not the owner) splits the PR by calling owner-ruling with a quote of its own.
  const w = roundWorld(t);
  blockingLoop(w);
  withOrigin(t, w); // (the proof refreshes the base from the PR's own repository)
  const before = w.stateText();
  const noWord = ruleOne(w, 2, 'R2-B1', 'R2-B1: follow-up');
  assert.equal(noWord.code, 1, noWord.stdout);
  assert.match(noWord.json.reason, /no owner ruling is recorded/);
  assert.equal(w.stateText(), before, 'untouched');
});

test('owner-ruling (#1146): a marked-implemented item of the reverted range left out of the request is refused (named by the owner, or taken out by no ruling)', (t) => {
  // Failure caught: R1-B1 stays `implemented: true` while its fix is gone; the review then reads clean and the blocker merges unfixed, recorded as fixed.
  const w = roundWorld(t);
  blockingLoop(w);
  withOrigin(t, w); // (the proof refreshes the base from the PR's own repository)
  const before = w.stateText();
  const asked = w.cli(['triage', 'ruling-request', '--pr', '7', '--ids', 'R2-B1']);
  assert.equal(asked.code, 1, asked.stdout);
  assert.match(asked.json.reason, /no owner ruling can be recorded for R2-B1.*R1-B1/);
  // the owner answered a request that named R2-B1 only (digest taken from the item itself): the ruling is refused as well
  const quote = 'R2-B1: follow-up';
  assert.ok(ownerRules(t, quote, rulingRequest(7, ['R2-B1'], w.slug, rulingContentDigest([w.item('R2-B1')], { n: 1, tree: w.repo.git(['rev-parse', 'HEAD^{tree}']).trim() }))), 'the owner answered');
  const ruled = ruleOne(w, 2, 'R2-B1', quote);
  assert.equal(ruled.code, 1, ruled.stdout);
  assert.match(ruled.json.reason, /R2-B1 is already implemented.*R1-B1/);
  assert.equal(w.stateText(), before, 'untouched');
  // an item no owner ruling can take out (a test result) in the range blocks the split as well
  w.edit((s) => { s.rounds[0].items[0].final = { decision: 'ACCEPT', by: 'test', evidence: 'test', needsHuman: false, reason: 'test confirmed: it fails' }; });
  splitRefused(w, 2, 'R2-B1', /R2-B1 is already implemented.*R1-B1/, 'a test accept in the range');
});

test('owner-ruling (#1146): a deferral whose built mark was only ever local survives `state show --pr`', (t) => {
  // Failure caught: the ACCEPT was published before its fix was built; the mark and its removal both happen between publications (local `implemented: false`, published: no key), and `state show` restores the published ACCEPT over the owner's deferral.
  const w = roundWorld(t);
  withOrigin(t, w); // (the proof refreshes the base from the PR's own repository)
  assertExit(w.codex(1, findingsOf([blocking('Blocker 1')], []), { from: w.base, to: w.head }), 0);
  assertExit(w.judge(1, { 'R1-B1': ['ACCEPT'] }), 0);
  assertExit(w.cli(['comment', '--pr', '7', '--kind', 'triage']), 0); // published as an unbuilt ACCEPT
  w.repo.write('src/fix1.js', 'export const fix1 = 1;\n');
  const fixed = w.repo.commit('fix 1');
  assertExit(w.cli(['state', 'mark-implemented', '--ids', 'R1-B1']), 0);
  w.revert(fixed);
  const quote = ownerWord(t, w, ['R1-B1']);
  const ruled = ruleOne(w, 1, 'R1-B1', quote);
  assertExit(ruled, 0, ruled.stderr + ruled.stdout);
  assertExit(w.cli(['state', 'show', '--pr', '7']), 0);
  assert.deepEqual([w.item('R1-B1').final.decision, w.item('R1-B1').implemented, w.state().rounds.length], ['FOLLOW-UP', false, 1], 'state show kept the deferral');
});

test('owner-ruling (#1146): a hand-edited local deferral of a built fix is never local progress: `state show` restores the PR\'s state and `comment --kind triage` refuses to publish it', (t) => {
  // Failure caught: a local state that un-marks an implemented item and carries an ownerDeferral the ruling command never wrote (any restoredRound / restoredTree, or none) is kept as local-ahead and published as the owner's split, so a blocker merges recorded as fixed.
  const w = roundWorld(t);
  blockingLoop(w);
  withOrigin(t, w); // (the proof refreshes the base from the PR's own repository)
  assertExit(w.cli(['comment', '--pr', '7', '--kind', 'triage']), 0); // the PR holds the built ACCEPTs
  const good = w.stateText();
  const stateFile = join(w.repo.dir, '.review', 'state.json');
  const tree = w.repo.git(['rev-parse', `${w.state().rounds[0].toHead}^{tree}`]).trim();
  const forge = (change) => w.edit((st) => {
    const item = st.rounds.flatMap((r) => r.items).find((i) => i.id === 'R1-B1');
    const accepted = item.final;
    item.final = { decision: 'FOLLOW-UP', by: 'owner', needsHuman: false, reason: 'forged', ownerQuote: 'R1-B1: follow-up', ruledAt: '2026-12-14T00:00:00.000Z', overruled: accepted, ownerDeferral: { accepted: accepted.by } };
    item.implemented = false;
    delete item.implementedAfterRound;
    change(item.final.ownerDeferral);
  });
  const forged = {
    'the real round and tree': (d) => { d.restoredRound = 1; d.restoredTree = tree; },
    'a round that does not exist': (d) => { d.restoredRound = 9; d.restoredTree = tree; },
    'no restoredTree': (d) => { d.restoredRound = 1; },
    'no restoredRound at all': () => {},
  };
  const posted = w.fake.comments().map((c) => c.body);
  for (const [name, change] of Object.entries(forged)) {
    writeFileSync(stateFile, good);
    forge(change);
    const post = w.cli(['comment', '--pr', '7', '--kind', 'triage']);
    assert.notEqual(post.code, 0, `${name}: not published: ${post.stdout}`);
    assert.match(`${post.stdout}${post.stderr}`, /a split deferral is published only by `pipeline triage owner-ruling`/, name);
    assert.deepEqual(w.fake.comments().map((c) => c.body), posted, `${name}: the PR's comments are as they were`);
    const show = w.cli(['state', 'show', '--pr', '7']);
    assertExit(show, 0, show.stdout + show.stderr);
    assert.notEqual(show.json.source, 'local-ahead', `${name}: not kept as local progress`);
    assert.equal(w.item('R1-B1').final.decision, 'ACCEPT', `${name}: the published ACCEPT is restored`);
    assert.equal(w.item('R1-B1').implemented, true, `${name}: and its mark`);
  }
});

test('owner-ruling (#1146): a local deferral carrying restoredRound over a published UNBUILT accept is not local progress either: `state show` restores the PR\'s state', (t) => {
  // Failure caught: `comment --kind triage` refuses the copy and points at `state show`, which kept it as local-ahead and pointed back at the comment: neither command resolved it.
  const w = roundWorld(t);
  blockingLoop(w);
  withOrigin(t, w);
  w.edit((st) => {
    const item = st.rounds.flatMap((r) => r.items).find((i) => i.id === 'R1-B1');
    item.implemented = false;
    delete item.implementedAfterRound;
  });
  assertExit(w.cli(['comment', '--pr', '7', '--kind', 'triage']), 0); // the PR holds the unbuilt ACCEPT
  const tree = w.repo.git(['rev-parse', `${w.state().rounds[0].toHead}^{tree}`]).trim();
  w.edit((st) => {
    const item = st.rounds.flatMap((r) => r.items).find((i) => i.id === 'R1-B1');
    const accepted = item.final;
    item.final = { decision: 'FOLLOW-UP', by: 'owner', needsHuman: false, reason: 'forged', ownerQuote: 'R1-B1: follow-up', ruledAt: '2026-12-14T00:00:00.000Z', overruled: accepted, ownerDeferral: { accepted: accepted.by, restoredRound: 1, restoredTree: tree } };
  });
  const show = w.cli(['state', 'show', '--pr', '7']);
  assertExit(show, 0, show.stdout + show.stderr);
  assert.notEqual(show.json.source, 'local-ahead', 'not kept as local progress');
  assert.equal(w.item('R1-B1').final.decision, 'ACCEPT', 'the published ACCEPT is restored');
});

test('owner-ruling (#1146): clearing a published implemented mark by hand is refused by `comment --kind triage`: only owner-ruling (and defer-fixes) removes one', (t) => {
  // Failure caught: a hand edit that only clears `implemented` publishes, and a second edit adding a plain owner FOLLOW-UP then publishes as an ordinary unbuilt deferral: a blocker merges recorded as deferred with no owner-ruling and no tree check.
  const w = roundWorld(t);
  blockingLoop(w);
  withOrigin(t, w);
  assertExit(w.cli(['comment', '--pr', '7', '--kind', 'triage']), 0); // the PR holds the built ACCEPTs
  w.edit((st) => {
    const item = st.rounds.flatMap((r) => r.items).find((i) => i.id === 'R1-B1');
    item.implemented = false;
    delete item.implementedAfterRound;
  });
  const posted = w.fake.comments().map((c) => c.body);
  const post = w.cli(['comment', '--pr', '7', '--kind', 'triage']);
  assert.notEqual(post.code, 0, `not published: ${post.stdout}`);
  assert.match(`${post.stdout}${post.stderr}`, /R1-B1/);
  assert.deepEqual(w.fake.comments().map((c) => c.body), posted, 'the PR\'s comment is as it was');
});

test('owner-ruling (#1146): the ruling is saved only AFTER the PR is written, so a kill between the two ends in a restore from the PR, never an old copy overwriting the published ruling', (t) => {
  // Failure caught: the state is saved (or the baseline written) before the PR holds the ruling; a kill in between leaves a local deferral the PR does not hold (unpublishable: owner-ruling then finds the item decided), or an old ACCEPT whose baseline equals the PR's hash.
  const w = roundWorld(t);
  blockingLoop(w);
  withOrigin(t, w);
  assertExit(w.cli(['comment', '--pr', '7', '--kind', 'triage']), 0);
  const quote = ownerWord(t, w, ['R1-B1', 'R2-B1']);
  const wrapper = join(w.scratch, 'snapshot-gh.mjs');
  const real = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-gh-comments.mjs');
  const snapState = join(w.scratch, 'state-at-write.json');
  const snapBase = join(w.scratch, 'baseline-at-write.json');
  const reviewDir = join(w.repo.dir, '.review');
  writeFileSync(wrapper, [
    "import { spawnSync } from 'node:child_process';",
    "import { copyFileSync } from 'node:fs';",
    'const args = process.argv.slice(2);',
    "if (/^api -X (POST|PATCH) /.test(args.join(' '))) { copyFileSync(process.env.SNAP_DIR + '/state.json', process.env.SNAP_STATE); copyFileSync(process.env.SNAP_DIR + '/published-baseline.json', process.env.SNAP_BASE); }",
    `const r = spawnSync(process.execPath, [${JSON.stringify(real)}, ...args], { stdio: 'inherit' });`,
    'process.exit(r.status ?? 1);',
  ].join('\n'));
  const ruled = w.cli(['triage', 'owner-ruling', '--round', '2', '--id', 'R2-B1', '--decision', 'FOLLOW-UP', '--reason', 'owner splits it out', '--owner-quote', quote, '--pr', '7'],
    { PIPELINE_GH: `node "${wrapper}"`, SNAP_DIR: reviewDir, SNAP_STATE: snapState, SNAP_BASE: snapBase });
  assertExit(ruled, 0, ruled.stderr + ruled.stdout);
  const atWrite = JSON.parse(readFileSync(snapState, 'utf8')).rounds.flatMap((r) => r.items).find((i) => i.id === 'R2-B1');
  assert.equal(atWrite.final.decision, 'ACCEPT', 'the state on disk is still the old one when the PR is written');
  // the kill: the disk is as it was at the moment of the write
  writeFileSync(join(reviewDir, 'state.json'), readFileSync(snapState, 'utf8'));
  writeFileSync(join(reviewDir, 'published-baseline.json'), readFileSync(snapBase, 'utf8'));
  const show = w.cli(['state', 'show', '--pr', '7']);
  assertExit(show, 0, show.stdout + show.stderr);
  assert.equal(w.item('R2-B1').final.decision, 'FOLLOW-UP', 'restored from the PR, which holds the ruling');
  assert.equal(w.item('R2-B1').implemented, false);
});

test('defer-fixes (#1146): GitHub down while the deferral is published: refused, nothing saved, and the same command goes through when run again', (t) => {
  // Failure caught: the deferral is saved before the post and the post fails: the advertised retry (`comment --kind triage`) refuses the unpublished split, and defer-fixes finds nothing left to defer.
  const w = roundWorld(t);
  const { h2 } = w.atCap();
  assertExit(w.cli(['comment', '--pr', '7', '--kind', 'triage']), 0); // the PR holds the built fix as implemented
  w.revert(h2);
  const before = w.stateText();
  w.fake.setFail({ write: true });
  const down = defer(w, 'R2-S1', h2);
  assert.equal(down.code, 1, down.stdout + down.stderr);
  assert.match(down.json.reason, /not published, nothing saved/);
  assert.doesNotMatch(down.json.reason, /comment --pr/);
  assert.equal(w.stateText(), before, 'local state unchanged');
  w.fake.setFail({});
  const again = defer(w, 'R2-S1', h2);
  assertExit(again, 0, again.stderr + again.stdout);
  assert.equal(again.json.published, true);
  assert.equal(w.item('R2-S1').final.decision, 'FOLLOW-UP');
});

test('comment --kind triage (#1146): a published implemented item the local copy no longer holds at all is refused, not dropped from the PR', (t) => {
  // Failure caught: the mark-loss check visits only local items; a copy that omits a published built blocker publishes, and a later plain owner FOLLOW-UP added back then rides on no mark.
  const w = roundWorld(t);
  blockingLoop(w);
  withOrigin(t, w);
  assertExit(w.cli(['comment', '--pr', '7', '--kind', 'triage']), 0);
  w.edit((st) => { st.rounds.find((r) => r.n === 2).items = []; });
  const posted = w.fake.comments().map((c) => c.body);
  const post = w.cli(['comment', '--pr', '7', '--kind', 'triage']);
  assert.notEqual(post.code, 0, `not published: ${post.stdout}`);
  assert.match(`${post.stdout}${post.stderr}`, /R2-B1/);
  assert.deepEqual(w.fake.comments().map((c) => c.body), posted, 'the PR\'s comment is as it was');
});

test('state show (#1146): a pending local item (final null) over a published ACCEPT is restored from the PR, not a crash', (t) => {
  // Failure caught: `mine.final.ownerDeferral` is read through a null final and `state show --pr` throws instead of restoring the published decision.
  const w = roundWorld(t);
  blockingLoop(w);
  withOrigin(t, w);
  assertExit(w.cli(['comment', '--pr', '7', '--kind', 'triage']), 0);
  w.edit((st) => { st.rounds.flatMap((r) => r.items).find((i) => i.id === 'R1-B1').final = null; });
  const show = w.cli(['state', 'show', '--pr', '7']);
  assertExit(show, 0, show.stdout + show.stderr);
  assert.equal(w.item('R1-B1').final.decision, 'ACCEPT', 'the published ACCEPT is restored');
});

test('owner-ruling (#1146): GitHub unreachable while the ruling is published: refused, nothing saved, and it goes through when run again', (t) => {
  // Failure caught: the deferral of a built fix is saved only locally while the post fails, and an unpublished local record is then the only trace of the owner's split (or `state show` silently throws it away).
  const w = roundWorld(t);
  blockingLoop(w);
  withOrigin(t, w); // (the proof refreshes the base from the PR's own repository)
  assertExit(w.cli(['comment', '--pr', '7', '--kind', 'triage']), 0);
  const quote = ownerWord(t, w, ['R1-B1', 'R2-B1']);
  const before = w.stateText();
  const posted = w.fake.comments().map((c) => c.body);
  w.fake.setFail({ write: true });
  const down = ruleOne(w, 2, 'R2-B1', quote);
  assert.equal(down.code, 1, down.stdout + down.stderr);
  assert.match(down.json.reason, /not published, nothing saved/);
  assert.equal(w.stateText(), before, 'local state unchanged');
  assert.deepEqual(w.fake.comments().map((c) => c.body), posted, 'nothing reached the PR');
  w.fake.setFail({});
  const again = ruleOne(w, 2, 'R2-B1', quote);
  assertExit(again, 0, again.stderr + again.stdout);
  assert.equal(again.json.published, true);
});

// cp #1146 round 1 (R1-B1, R1-B2, R1-B4, R1-B5): what the tree identity alone does not prove.
// Both fixes named, as the owner must name them: the request is not offered and the ruling is refused as an item that needs no decision (no restored round), the state untouched.
const splitNotOffered = (w, label) => {
  const before = w.stateText();
  const asked = w.cli(['triage', 'ruling-request', '--pr', '7', '--ids', 'R1-B1,R2-B1']);
  assert.equal(asked.code, 1, `${label}: the request is not offered: ${asked.stdout}${asked.stderr}`);
  assert.match(asked.json.reason, /no owner ruling can be recorded/, label);
  const ruled = ruleOne(w, 2, 'R2-B1', 'R1-B1: follow-up, R2-B1: follow-up');
  assert.equal(ruled.code, 1, `${label}: ${ruled.stdout}${ruled.stderr}`);
  assert.match(ruled.json.reason, /R2-B1 does not need a human decision/, label);
  assert.equal(w.stateText(), before, `${label}: state untouched`);
};
test('owner-ruling (#1146): a branch put back to a reviewed tree AFTER merging main in (so the PR now removes main\'s newer work) is refused', (t) => {
  // Failure caught: the tree equals round 1's, but the PR diff is measured from the newer merge base and now deletes a file no round saw; the split would record that never-reviewed diff as covered.
  const w = roundWorld(t);
  blockingLoop(w);
  w.repo.git(['checkout', '-q', 'main']);
  w.repo.write('src/main-news.js', 'export const news = 1;\n');
  w.repo.commit('main moves on');
  w.repo.git(['checkout', '-q', 'feat/x']);
  w.repo.git(['merge', '--no-edit', 'main']);
  w.repo.rm('src/main-news.js');
  w.repo.commit('put the branch back to the reviewed tree');
  splitNotOffered(w, 'restored after a merge of main');
});

test('owner-ruling (#1146): the shared origin/main moved back to the reviewed fork point while GitHub is asked is not the base the split is measured against', (t) => {
  // Failure caught: the tip check reads origin/main, then the content hash and merge base read it again; another worktree's fetch can put it back at round 1's fork point in between, so a branch restored to the reviewed tree after merging newer main passes both proofs although the PR now removes main's work.
  const w = roundWorld(t);
  blockingLoop(w);
  w.repo.git(['checkout', '-q', 'main']);
  w.repo.write('src/main-news.js', 'export const news = 1;\n');
  w.repo.commit('main moves on');
  w.repo.git(['checkout', '-q', 'feat/x']);
  w.repo.git(['merge', '--no-edit', 'main']);
  w.repo.rm('src/main-news.js');
  w.repo.commit('put the branch back to the reviewed tree');
  withOrigin(t, w); // (origin/main and GitHub's tip: the newer main)
  // GitHub's reply is preceded by the shared ref going back to the fork point, as another worktree's forced fetch would do it.
  const wrapper = join(w.scratch, 'gh-moves-ref.mjs');
  writeFileSync(wrapper, `import { spawnSync } from 'node:child_process';\nif (process.argv.slice(2).join(' ').includes('/compare/')) spawnSync('git', ['update-ref', 'refs/remotes/origin/main', ${JSON.stringify(w.base)}], { cwd: ${JSON.stringify(w.repo.dir)} });\nconst r = spawnSync(process.execPath, [${JSON.stringify(fakeGhPath)}, ...process.argv.slice(2)], { stdio: 'inherit' });\nprocess.exit(r.status ?? 1);\n`);
  const before = w.stateText();
  const asked = w.cli(['triage', 'ruling-request', '--pr', '7', '--ids', 'R1-B1,R2-B1'], { PIPELINE_GH: `node "${wrapper}"` });
  assert.equal(asked.code, 1, `the request is not offered: ${asked.stdout}${asked.stderr}`);
  assert.match(asked.json.reason, /no owner ruling can be recorded/);
  assert.equal(w.stateText(), before, 'state untouched');
});

test('owner-ruling (#1146): a commit that lands while the base ref is refreshed is not recorded as covered by the restored round', (t) => {
  // Failure caught: the coverage round pairs the verified head with the content hash of whatever HEAD is after the network fetch, so a commit made during the fetch is covered without a review.
  const w = roundWorld(t);
  blockingLoop(w);
  const bare = withOrigin(t, w);
  const quote = ownerWord(t, w, ['R1-B1', 'R2-B1']);
  assertExit(ruleOne(w, 2, 'R2-B1', quote), 0); // (the last ruling is the one that records the coverage)
  // main gets one more commit on the remote only; the fetch of the last ruling brings it in and a hook commits on the branch at that moment
  w.repo.git(['checkout', '-q', 'main']);
  w.repo.write('src/main-news.js', 'export const news = 1;\n');
  w.repo.commit('main moves on');
  w.repo.git(['push', '-q', 'origin', 'main']);
  githubBaseTip(w, w.repo.git(['rev-parse', 'main']).trim()); // (GitHub's main is the pushed one: the fetch of the ruling brings it in)
  w.repo.git(['update-ref', 'refs/remotes/origin/main', w.base]);
  w.repo.git(['checkout', '-q', 'feat/x']);
  const arm = join(bare, 'armed');
  writeFileSync(arm, '');
  mkdirSync(join(w.repo.dir, '.git', 'no-hooks'), { recursive: true }); // (tmprepo points core.hooksPath there)
  const hook = join(w.repo.dir, '.git', 'no-hooks', 'reference-transaction');
  writeFileSync(hook, `#!/bin/sh\n[ "$1" = committed ] || exit 0\nwhile read old new ref; do\n  if [ "$ref" = refs/remotes/origin/main ] && [ -f "${arm}" ]; then\n    rm -f "${arm}"\n    echo 'export const raced = 1;' > src/raced.js\n    git add src/raced.js\n    git commit -q -m raced\n  fi\ndone\n`, { mode: 0o755 });
  const before = w.stateText();
  const ruled = ruleOne(w, 1, 'R1-B1', quote);
  assert.equal(w.repo.git(['log', '-1', '--format=%s']).trim(), 'raced', 'the commit landed during the fetch');
  assert.equal(ruled.code, 1, `${ruled.stdout}${ruled.stderr}`);
  assert.match(ruled.json.reason, /HEAD moved/);
  assert.equal(w.stateText(), before, 'nothing was saved');
});

test('owner-ruling (#1146): one answer for both fixes at round 1\'s tree does not also defer the second fix once the branch is at round 2\'s tree', (t) => {
  // Failure caught: the batch approval carries no restoration target, so after R1-B1 is deferred at round 1's tree the same answer defers R2-B1 at round 2's tree and leaves fix 1 in the PR with its blocker deferred.
  const w = roundWorld(t);
  blockingLoop(w);
  withOrigin(t, w); // (the proof refreshes the base from the PR's own repository)
  const quote = ownerWord(t, w, ['R1-B1', 'R2-B1']);
  const first = ruleOne(w, 1, 'R1-B1', quote);
  assertExit(first, 0, first.stderr + first.stdout);
  w.repo.git(['revert', '--no-edit', 'HEAD']); // fix 1 is back: the tree is round 2's reviewed tree
  const before = w.stateText();
  const second = ruleOne(w, 2, 'R2-B1', quote);
  assert.equal(second.code, 1, `${second.stdout}${second.stderr}`);
  assert.match(second.json.reason, /changed since the owner was asked/);
  assert.equal(w.stateText(), before, 'untouched');
});

test('owner-ruling (#1146): a restored round whose Fable proof is below the floor, replaced only by a later pass that read a tree without the restored code, is refused', (t) => {
  // Failure caught: the later whole-PR Fable pass supersedes round 1's old proof, though it read a tree without the code the split brings back, so that code ends up certified by the below-floor proof alone.
  const w = roundWorld(t);
  blockingLoop(w);
  w.edit((s) => {
    Object.assign(s.rounds[0], { fableRequired: true, arbiter: { proofOk: true }, modelProof: { models: { 'claude-fable-5-1': 1 } } });
    Object.assign(s.rounds[1], { fableRequired: true, arbiter: { proofOk: true, scope: 'whole-pr' }, modelProof: { models: { 'claude-fable-5-2': 1 } } });
  });
  splitNotOffered(w, 'below-floor proof of the restored round');
});

test('owner-ruling (#1146): a failed base fetch does not let a stale origin/main authorize the split', (t) => {
  // Failure caught: the branch already holds newer main work but the cached origin/main is round 1's base, so the content-hash proof passes against the stale base and the irrevocable deferral is recorded.
  const w = roundWorld(t);
  blockingLoop(w);
  const bare = withOrigin(t, w);
  const control = w.cli(['triage', 'ruling-request', '--pr', '7', '--ids', 'R1-B1,R2-B1']);
  assertExit(control, 0, 'with the origin reachable the same request is offered: ' + control.stdout + control.stderr);
  w.repo.git(['--git-dir', bare, 'update-ref', '-d', 'refs/heads/main']); // (the origin is still the PR's repository; only its fetch of main fails, the cached refs/remotes/origin/main stays)
  splitNotOffered(w, 'base ref not refreshed');
});

// cp #1146 round 3 (R3-B1, R3-B2, R3-B3): the proof counts only against the PR's own base, freshly read, and the history's high-risk rise point.
test('owner-ruling (#1146): a failed fetch with no origin/main ref left does not let a local main authorize the split', (t) => {
  // Failure caught: with no refs/remotes/origin/main the hash and fork-point proofs fall back to a local main that is still at round 1's base while the PR merged newer main in, so the failed fetch is treated as "nothing to refresh" and the split is recorded.
  const w = roundWorld(t);
  blockingLoop(w);
  const bare = withOrigin(t, w);
  w.repo.git(['--git-dir', bare, 'update-ref', '-d', 'refs/heads/main']); // (the origin is the PR's repository and its fetch of main fails)
  w.repo.git(['update-ref', '-d', 'refs/remotes/origin/main']);
  splitNotOffered(w, 'origin/main missing and the fetch failing');
});

test('owner-ruling (#1146): an origin that is not the repository the PR targets does not authorize the split', (t) => {
  // Failure caught: in a fork checkout origin is the contributor's fork, whose main stays at the old fork point, so the fetch succeeds and both proofs measure against a base the upstream PR does not have.
  const w = roundWorld(t);
  blockingLoop(w);
  addOrigin(t, w.repo, { slug: 'someone-else/fork' });
  splitNotOffered(w, 'origin is another repository than the one gh reports');
});

test('owner-ruling (#1146): an origin that carries the PR repository\'s name but is behind the base tip GitHub reports does not authorize the split', (t) => {
  // Failure caught: a mirror (another host, or a local copy) named like the PR's repository passes the owner/name check; its main lags at round 1's fork point while the PR merged newer main in and restored the old tree, so the split is recorded against a stale base.
  const w = roundWorld(t);
  blockingLoop(w);
  withOrigin(t, w);
  const control = w.cli(['triage', 'ruling-request', '--pr', '7', '--ids', 'R1-B1,R2-B1']);
  assertExit(control, 0, 'at the tip GitHub reports the request is offered: ' + control.stdout + control.stderr);
  githubBaseTip(w, 'a'.repeat(40)); // (GitHub's main is newer than the mirror's)
  splitNotOffered(w, 'origin/main is not the base tip GitHub reports');
});

test('owner-ruling (#1146): a PR repository gh cannot report does not authorize the split', (t) => {
  // Failure caught: the origin/target comparison treats an unreadable `repo view` as "no difference" and the split goes through unchecked.
  const w = roundWorld(t);
  blockingLoop(w);
  addOrigin(t, w.repo, { slug: w.slug });
  w.fake.setScript([{ match: '^pr view 7', stdoutJson: { title: 'Add compute', body: 'Adds compute()', headRefName: 'feat/x', baseRefName: 'main', headRefOid: w.repo.git(['rev-parse', 'HEAD']).trim(), id: 'PR_node_7' } }]);
  splitNotOffered(w, 'repo view unreadable');
});

test('owner-ruling (#1146): a high-risk rise recorded after the restored round keeps the whole-PR passes before it from satisfying the escalation', (t) => {
  // Failure caught: the prefix up to the restored round drops the round that recorded the rise to high, so wholePrOwed sees no rise and round 2's medium-risk whole-PR pass (after round 1's Opus substitute) clears the escalation; the later whole-PR round then satisfies the full-history gate for a tree it did not read.
  const w = roundWorld(t, { max: 2 });
  const build = (n, from, to) => {
    assertExit(w.codex(n, findingsOf([blocking(`Blocker ${n}`)], []), { from, to }), 0);
    assertExit(w.judge(n, { [`R${n}-B1`]: ['ACCEPT'] }), 0);
    w.repo.write(`src/fix${n}.js`, `export const fix${n} = ${n};\n`);
    const fixed = w.repo.commit(`fix ${n}`);
    assertExit(w.cli(['state', 'mark-implemented', '--ids', `R${n}-B1`]), 0);
    return fixed;
  };
  const h1 = build(1, w.base, w.head);
  const h2 = build(2, w.head, h1);
  const h3 = build(3, h1, h2);
  w.revert(h3, h2); // (round 2's reviewed tree: the fixes of rounds 2 and 3 are out)
  withOrigin(t, w); // (the proof refreshes the base from the PR's own repository)
  const control = w.cli(['triage', 'ruling-request', '--pr', '7', '--ids', 'R2-B1,R3-B1']);
  assertExit(control, 0, 'before the rise is recorded the same tree is eligible: ' + control.stdout + control.stderr);
  w.edit((s) => {
    s.maxRisk = 'high';
    Object.assign(s.rounds[0], { risk: 'medium', substitute: { agent: 'substitute-opus' } });
    Object.assign(s.rounds[1], { risk: 'medium', wholePr: true });
    Object.assign(s.rounds[2], { risk: 'high' });
  });
  const before = w.stateText();
  const asked = w.cli(['triage', 'ruling-request', '--pr', '7', '--ids', 'R2-B1,R3-B1']);
  assert.equal(asked.code, 1, `the request is not offered: ${asked.stdout}${asked.stderr}`);
  assert.match(asked.json.reason, /no owner ruling can be recorded/);
  assert.equal(w.stateText(), before, 'state untouched');
});

test('owner-ruling (#1146): a restored round is not covered by a pass that read another tree once the floor rises past its proof', (t) => {
  // Failure caught: after the split, a raised Fable floor finds round 1's proof stale but round 2's whole-PR pass (which read a tree without the restored code) clears it at the gate, so the restored code goes out on a below-floor proof.
  const w = roundWorld(t);
  blockingLoop(w);
  withOrigin(t, w); // (the proof refreshes the base from the PR's own repository)
  w.edit((s) => {
    Object.assign(s.rounds[0], { fableRequired: true, arbiter: { proofOk: true }, modelProof: { models: { 'claude-fable-5-2': 1 } } });
    Object.assign(s.rounds[1], { fableRequired: true, arbiter: { proofOk: true, scope: 'whole-pr' }, modelProof: { models: { 'claude-fable-5-3': 1 } } });
  });
  const quote = ownerWord(t, w, ['R1-B1', 'R2-B1']);
  for (const [round, id] of [[2, 'R2-B1'], [1, 'R1-B1']]) assertExit(ruleOne(w, round, id, quote), 0);
  const state = w.state();
  assert.equal(state.rounds.at(-1).restoredFrom, 1, 'the coverage round was recorded');
  const raised = { threshold: 'claude-fable-5-3', allow: [] };
  assert.deepEqual(staleFableRounds(state, raised).map((s) => s.round), [1], 'round 1 stays stale: round 2 did not read the restored tree');
  assert.deepEqual(staleFableRounds({ ...state, rounds: state.rounds.slice(0, 2) }, raised), [], 'without the coverage round the later pass clears it, as before');
});

test('owner-ruling (#1146): a restored round that only an Opus substitute read is not offered once the PR is high risk', (t) => {
  // Failure caught: the later whole-PR round satisfies the high-risk gate for the full history, so a tree that only an Opus substitute read comes back with no whole-PR review of it.
  const w = roundWorld(t);
  blockingLoop(w);
  w.edit((s) => {
    s.maxRisk = 'high';
    Object.assign(s.rounds[0], { risk: 'medium', substitute: { agent: 'substitute-opus' } });
    Object.assign(s.rounds[1], { risk: 'high', wholePr: true });
  });
  splitNotOffered(w, 'Opus-only review of the restored tree at high risk');
});

// cp #1146 round 2 (R2-B1, R2-B3, R2-B4): the base the PR targets, the agent-log path, and what the answer's digest names.
test('owner-ruling (#1146): a PR whose GitHub base is not the default branch is not offered the split', (t) => {
  // Failure caught: a stacked PR (base `release`) can merge that branch in and restore round 1's tree; its diff against `release` then deletes the new file, yet the proof hashes against the default branch and offers the split.
  const w = roundWorld(t);
  blockingLoop(w);
  w.fake.setScript([
    { match: '^pr view 7', stdoutJson: { title: 'Add compute', body: 'Adds compute()', headRefName: 'feat/x', baseRefName: 'release', headRefOid: w.repo.git(['rev-parse', 'HEAD']).trim(), id: 'PR_node_7' } },
    { match: '^repo view', stdoutJson: { ...REPO_VIEW, nameWithOwner: w.slug, url: `https://github.com/${w.slug}` } },
  ]);
  splitNotOffered(w, 'PR based on release');
});

test('owner-ruling (#1146): an agent log the restored tree lacks, though the round\'s tree held it, is not the reviewed tree', (t) => {
  // Failure caught: the content hash leaves the agent-log path out, so deleting that file after the revert leaves hash and fixes matching while the tree is no longer the one a round reviewed.
  const w = roundWorld(t);
  w.repo.write('docs/agent-log.md', 'log\n');
  const hA = w.repo.commit('agent log');
  const build = (n, from, to) => {
    assertExit(w.codex(n, findingsOf([blocking(`Blocker ${n}`)], []), { from, to }), 0);
    assertExit(w.judge(n, { [`R${n}-B1`]: ['ACCEPT'] }), 0);
    w.repo.write(`src/fix${n}.js`, `export const fix${n} = ${n};\n`);
    const fixed = w.repo.commit(`fix ${n}`);
    assertExit(w.cli(['state', 'mark-implemented', '--ids', `R${n}-B1`]), 0);
    return fixed;
  };
  const h1 = build(1, w.base, hA);
  const h2 = build(2, hA, h1);
  w.revert(h2, h1);
  w.repo.rm('docs/agent-log.md');
  w.repo.commit('drop the agent log');
  splitNotOffered(w, 'agent log removed');
});

test('owner-ruling (#1146): an answer given at round 1\'s tree does not apply once round 1 is rebuilt at another tree under the same number', (t) => {
  // Failure caught: the digest names only the restored round's number, so a rebuilt round 1 with the same finding text but a different verified tree reuses the old answer.
  const w = roundWorld(t);
  blockingLoop(w);
  withOrigin(t, w); // (the proof refreshes the base from the PR's own repository)
  const quote = ownerWord(t, w, ['R1-B1', 'R2-B1']);
  w.repo.git(['reset', '-q', '--hard', w.head]);
  w.repo.write('src/rebuilt.js', 'export const rebuilt = 1;\n');
  const rebuilt = w.repo.commit('round 1 rebuilt');
  const hash = reviewContentHash({ branch: 'main', agentLog: 'docs/agent-log.md', head: rebuilt }, { cwd: w.repo.dir });
  w.edit((s) => Object.assign(s.rounds[0], { toHead: rebuilt, contentHashAtToHead: hash }));
  const before = w.stateText();
  const ruled = ruleOne(w, 2, 'R2-B1', quote);
  assert.equal(ruled.code, 1, `${ruled.stdout}${ruled.stderr}`);
  assert.match(ruled.json.reason, /changed since the owner was asked/);
  assert.equal(w.stateText(), before, 'untouched');
});

test('owner-ruling (#1146): main\'s agent-log entry merged in and then stripped by a wholesale restore is not the reviewed tree', (t) => {
  // Failure caught: the content hash leaves the agent log out and the tree equals round 1's, so a branch that merged main (which added a log entry) and was then restored to round 1's tree deletes main's entry against the new merge base unseen, and the split is offered.
  const w = roundWorld(t);
  blockingLoop(w);
  w.repo.git(['checkout', '-q', 'main']);
  w.repo.write('docs/agent-log.md', 'main entry\n');
  w.repo.commit('main logs');
  w.repo.git(['checkout', '-q', 'feat/x']);
  w.repo.git(['merge', '--no-edit', 'main']);
  w.repo.git(['checkout', w.head, '--', '.']);
  w.repo.rm('docs/agent-log.md');
  w.repo.commit('put the branch back to the reviewed tree');
  assert.equal(w.repo.git(['rev-parse', 'HEAD^{tree}']).trim(), w.repo.git(['rev-parse', `${w.head}^{tree}`]).trim(), 'the tree is round 1\'s');
  splitNotOffered(w, 'main\'s agent-log entry stripped');
});
