// #711: a PR stacked on the one being merged (its base is this PR's head branch) is pointed at the merged PR's base BEFORE the merge command
// runs, on both routes (gated and --owner-go): the squash merge plus the branch delete must not close it or leave it on a branch that is gone.
// A failed look or retarget refuses before the merge command (nothing merged; a fresh `P merge` retries); a PR with nothing stacked on it is unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mergeRequest, ownerSays } from './helpers/owner-go.mjs';
import { bump, cli, scenario, ymlFor, PR } from './helpers/gate-env.mjs';
import { assertExit } from './helpers/assert-exit.mjs';
import { undoStackedUnlessMerged } from '../pipeline/lib/merge-cleanup.mjs';

const unique = (repo) => { bump(repo); repo.write('.salt', randomUUID()); };
const LIST = '^pr list --base agent/feature --state open';
const stackedOn = (numbers, { listCode = 0, editCode = 0, bases = {}, later = {} } = {}) => [
  listCode === 0
    ? { match: LIST, stdoutJson: numbers.map((number) => ({ number, baseRefName: 'agent/feature' })) }
    : { match: LIST, code: listCode, stderr: 'gh: Server Error (HTTP 502)' },
  // each stacked PR's base as GitHub says right before its edit (default: still the parent's head branch)
  // (after this run's own edit the child reads back as moved to main, unless its base was somebody else's to begin with)
  ...numbers.map((n) => { const b = bases[n] ?? 'agent/feature'; return { match: `^pr view ${n} --json baseRefName`, stdoutJsonSeq: [{ baseRefName: b }, { baseRefName: b === 'agent/feature' ? (later[n] ?? 'main') : b }] }; }),
  ...numbers.map((n) => ({ match: `^pr edit ${n} --base main$`, code: editCode, ...(editCode ? { stderr: 'gh: Validation Failed (HTTP 422)' } : {}) })),
];
const FAIL = { code: 1, stderr: 'gh: Validation Failed (HTTP 422)' };
const OPEN = { mergeView: { state: 'OPEN', mergeCommit: null } };

const ROUTES = {
  gated: (t, gh, env = {}, yml) => {
    const s = scenario({ gh, ...(yml ? { yml } : {}) });
    assertExit(s.gate(), 0);
    return { s, r: s.merge(env) };
  },
  'owner-go': (t, gh, env = {}, yml = ymlFor()) => {
    const s = scenario({ yml, report: null, state: null, change: unique, gh });
    ownerSays(t, 'merge', mergeRequest(PR, s.head, 'none'));
    return { s, r: cli(['merge', '--pr', String(PR), '--owner-go'], { dir: s.repo.dir, fake: s.fake, env: { ...s.env, ...env } }) };
  },
};

for (const [route, go] of Object.entries(ROUTES)) {
  test(`${route}: a PR stacked on this one is retargeted to main before the merge command, and the output names it`, (t) => {
    const { s, r } = go(t, { extra: stackedOn([31, 32]) });
    assertExit(r, 0);
    assert.equal(r.json.merged, true);
    assert.deepEqual(r.json.retargeted, [31, 32]);
    const lines = s.fake.lines();
    assert.ok(lines.includes('pr edit 31 --base main') && lines.includes('pr edit 32 --base main'), lines.join('\n'));
    assert.equal(s.mergeCalls().length, 1);
  });

  test(`${route}: a failed retarget refuses before the merge command: nothing merged`, (t) => {
    const { s, r } = go(t, { extra: stackedOn([31], { editCode: 1 }) });
    assertExit(r, 1);
    assert.notEqual(r.json.merged, true);
    assert.match(JSON.stringify(r.json), /#31/);
    assert.equal(s.mergeCalls().length, 0, 'the merge command never ran');
  });

  test(`${route}: an unreadable list of stacked PRs refuses before the merge command`, (t) => {
    const { s, r } = go(t, { extra: stackedOn([], { listCode: 1 }) });
    assertExit(r, 1);
    assert.match(JSON.stringify(r.json), /stacked/);
    assert.equal(s.mergeCalls().length, 0);
  });

  test(`${route}: a full page of stacked PRs (more than 100) refuses before the merge command, never merges past a missing one`, (t) => {
    const { s, r } = go(t, { extra: stackedOn(Array.from({ length: 101 }, (_, i) => 100 + i)) });
    assertExit(r, 1);
    assert.match(JSON.stringify(r.json), /stacked/);
    assert.equal(s.mergeCalls().length, 0);
  });

  test(`${route}: a stacked PR whose base moved since the list is left alone, never overwritten`, (t) => {
    const { s, r } = go(t, { extra: stackedOn([31, 32], { bases: { 31: 'release/other' } }) });
    assertExit(r, 0);
    assert.deepEqual(r.json.retargeted, [32]);
    const lines = s.fake.lines();
    assert.ok(!lines.some((l) => l.startsWith('pr edit 31')), lines.join('\n'));
    assert.ok(lines.includes('pr edit 32 --base main'));
  });

  test(`${route}: a later stacked PR refused: the ones already moved are put back on the parent's branch, nothing merged`, (t) => {
    const { s, r } = go(t, { extra: [{ match: '^pr edit 32 --base main$', ...FAIL }, { match: '^pr edit 31 --base agent/feature$' }, ...stackedOn([31, 32])] });
    assertExit(r, 1);
    assert.notEqual(r.json.merged, true);
    assert.match(JSON.stringify(r.json), /put back on agent\/feature/);
    assert.ok(s.fake.lines().includes('pr edit 31 --base agent/feature'), 'PR 31 was restored');
    assert.equal(s.mergeCalls().length, 0);
  });

  test(`${route}: every move succeeds but the merge fails: the moved PRs are put back; one that cannot be is named`, (t) => {
    const { s, r } = go(t, { extra: [{ match: '^pr edit 32 --base agent/feature$', ...FAIL }, { match: '^pr edit 31 --base agent/feature$' }, ...stackedOn([31, 32])], ...OPEN }, { FAKE_MERGE_EXIT: '1' });
    assertExit(r, 1);
    assert.equal(r.json.merged, false);
    const lines = s.fake.lines();
    assert.ok(lines.includes('pr edit 31 --base agent/feature'), lines.join('\n'));
    assert.deepEqual(r.json.stackedRestoreFailed, [32]);
    assert.deepEqual(r.json.retargeted, [32]);
  });

  test(`${route}: a PR view without a boolean isCrossRepository refuses before any retarget`, (t) => {
    const view = { headRefOid: 'x', headRefName: 'agent/feature', baseRefName: 'main', id: 'PR_node_12' };
    const { s, r } = go(t, { extra: [{ match: '^pr view 12 --json headRefOid,headRefName,baseRefName', stdoutJson: view }, ...stackedOn([31])] });
    assertExit(r, 1);
    assert.match(JSON.stringify(r.json), /stacked/);
    assert.ok(!s.fake.lines().some((l) => l.startsWith('pr edit 31')));
    assert.equal(s.mergeCalls().length, 0);
  });

  test(`${route}: nothing stacked: no edit, no retargeted field`, (t) => {
    const { s, r } = go(t, {});
    assertExit(r, 0);
    assert.equal(r.json.retargeted, undefined);
    assert.ok(!s.fake.lines().some((l) => l.startsWith('pr edit')));
  });

  test(`${route}: a stacked PR a maintainer moved to another base while the merge ran is not put back when the merge fails`, (t) => {
    const { s, r } = go(t, { extra: [{ match: '^pr edit 31 --base agent/feature$' }, ...stackedOn([31], { later: { 31: 'release/other' } })], ...OPEN }, { FAKE_MERGE_EXIT: '1' });
    assertExit(r, 1);
    assert.equal(r.json.merged, false);
    assert.ok(!s.fake.lines().includes('pr edit 31 --base agent/feature'), s.fake.lines().join('\n'));
    assert.equal(r.json.stackedRestoreFailed, undefined);
  });

  test(`${route}: a failed auto-merge cancellation leaves the children on main: the parent may still merge and delete its branch`, (t) => {
    const { s, r } = go(t, { extra: [{ match: '^pr edit 31 --base agent/feature$' }, ...stackedOn([31])], ...OPEN, disableAutoCode: 1 }, { FAKE_MERGE_EXIT: '1' });
    assertExit(r, 1);
    assert.equal(r.json.autoMergeDisabled, false);
    assert.ok(!s.fake.lines().includes('pr edit 31 --base agent/feature'), s.fake.lines().join('\n'));
    assert.deepEqual(r.json.retargeted, [31]);
  });

  test(`${route}: a PR state that could not be read after the failed merge leaves the children on main`, (t) => {
    const { s, r } = go(t, { extra: [{ match: '^pr view 12 --json state,mergeCommit', code: 1, stderr: 'gh: Server Error (HTTP 502)' }, { match: '^pr edit 31 --base agent/feature$' }, ...stackedOn([31])] }, { FAKE_MERGE_EXIT: '1' });
    assertExit(r, 1);
    assert.equal(r.json.merged, false);
    assert.ok(!s.fake.lines().includes('pr edit 31 --base agent/feature'), s.fake.lines().join('\n'));
    assert.deepEqual(r.json.retargeted, [31]);
  });

  test(`${route}: a merge command that cannot be built (unknown placeholder) throws before any stacked PR moves`, (t) => {
    const yml = ymlFor().replace('{pr} {sha}', '{pr} {sha} {target}');
    const { s, r } = go(t, { extra: stackedOn([31]) }, {}, yml);
    assert.notEqual(r.json?.merged, true);
    assert.ok(!s.fake.lines().some((l) => l.startsWith('pr edit')), s.fake.lines().join('\n'));
    assert.equal(s.mergeCalls().length, 0);
  });
}

// The queue route's refusals: `queued: false` alone does not mean the PR can never merge (queue-route.mjs hands an adopted entry and a due re-queue to queue-sweep).
for (const [name, output, rolledBack] of [
  ['a plain queue refusal (removed, not re-queued)', { ok: false, merged: false, queue: true, queued: false, error: 'queue-removed' }, true],
  ['an adopted queue entry at the new head', { ok: false, merged: false, queue: true, queued: false, error: 'head-moved', adopted: { head: 'abc', entryId: 'e1' } }, false],
  ['a re-queue that is due (queue-sweep re-queues it)', { ok: false, merged: false, queue: true, queued: false, error: 'requeue-due' }, false],
  ['a live entry at the new head whose record could not be taken over (queued unknown)', { ok: false, merged: false, queue: true, queued: null, error: 'head-moved', holdRestoreFailed: true }, false],
  ['a failed hold restore after the merge command (its auto-merge and PR-state fields are not carried)', { ok: false, merged: false, error: 'hold-restore', holdRestored: false, holdRestoreFailed: true }, false],
  ['an unreadable queue state', { ok: false, merged: false, queue: true, queued: null, error: 'queue-unreadable' }, false],
]) {
  test(`undoStackedUnlessMerged: ${name}: ${rolledBack ? 'children go back' : 'children stay on the base'}`, () => {
    let called = 0;
    undoStackedUnlessMerged({ ...output, retargeted: [31] }, () => { called += 1; return []; });
    assert.equal(called, rolledBack ? 1 : 0);
  });
}
