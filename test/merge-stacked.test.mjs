// #711: a PR stacked on the one being merged (its base is this PR's head branch) is pointed at the merged PR's base BEFORE the merge command
// runs, on both routes (gated and --owner-go): the squash merge plus the branch delete must not close it or leave it on a branch that is gone.
// A failed look or retarget refuses before the merge command (nothing merged; a fresh `P merge` retries); a PR with nothing stacked on it is unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mergeRequest, ownerSays } from './helpers/owner-go.mjs';
import { bump, cli, scenario, ymlFor, PR } from './helpers/gate-env.mjs';
import { assertExit } from './helpers/assert-exit.mjs';

const unique = (repo) => { bump(repo); repo.write('.salt', randomUUID()); };
const LIST = '^pr list --base agent/feature --state open';
const stackedOn = (numbers, { listCode = 0, editCode = 0 } = {}) => [
  listCode === 0
    ? { match: LIST, stdoutJson: numbers.map((number) => ({ number, baseRefName: 'agent/feature' })) }
    : { match: LIST, code: listCode, stderr: 'gh: Server Error (HTTP 502)' },
  ...numbers.map((n) => ({ match: `^pr edit ${n} --base main$`, code: editCode, ...(editCode ? { stderr: 'gh: Validation Failed (HTTP 422)' } : {}) })),
];

const ROUTES = {
  gated: (t, gh) => {
    const s = scenario({ gh });
    assertExit(s.gate(), 0);
    return { s, r: s.merge() };
  },
  'owner-go': (t, gh) => {
    const s = scenario({ yml: ymlFor(), report: null, state: null, change: unique, gh });
    ownerSays(t, 'merge', mergeRequest(PR, s.head, 'none'));
    return { s, r: cli(['merge', '--pr', String(PR), '--owner-go'], { dir: s.repo.dir, fake: s.fake, env: s.env }) };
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

  test(`${route}: nothing stacked: no edit, no retargeted field`, (t) => {
    const { s, r } = go(t, {});
    assertExit(r, 0);
    assert.equal(r.json.retargeted, undefined);
    assert.ok(!s.fake.lines().some((l) => l.startsWith('pr edit')));
  });
}
