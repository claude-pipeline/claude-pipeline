// `pipeline finish --pr N`: from a clean review to a ready PR with green CI. The scripted fake gh and a simulated clock (nothing sleeps). Most tests script the
// steps' answers through the seam, to reach what finish itself decides; the last one runs every step as the real CLI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { run as finish } from '../pipeline/commands/finish.mjs';
import { reviewCompleteBody } from '../pipeline/commands/review-complete.mjs';
import { emptyState, saveState } from '../pipeline/lib/state.mjs';
import { createFakeGh, pipelineYml, REPO_VIEW } from './helpers/fakegh-env.mjs';
import { createTmpRepo } from './helpers/tmprepo.mjs';
import { findingsOf, roundWorld } from './helpers/round-world.mjs';
import { assertExit } from './helpers/assert-exit.mjs';
import { floorEnv } from './helpers/floor-env.mjs';

const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const OTHER = 'e'.repeat(40);
const event = (name, at) => ({ event: name, created_at: `2026-11-05T${at}:00Z` });
const MARKED_AT = '2026-11-05T10:00:00Z';
const marker = (head, at = MARKED_AT, id = 900) => ({
  id, user: { login: 'me' }, created_at: at, updated_at: at,
  body: reviewCompleteBody({ contentHash: 'c'.repeat(64), base: BASE, head, rounds: 1, codexModel: 'm', modelProofDigest: null }),
});
const view = (over = {}) => ({ state: 'OPEN', isDraft: true, headRefOid: HEAD, baseRefName: 'main', id: 'PR_7', ...over });
const LIVE = { node_id: 'PR_7', html_url: 'https://github.com/acme/widgets/pull/7' };
const readyAnswer = (over = {}) => ({ data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false, headRefOid: HEAD, baseRefName: 'main', ...over } } } });
const contents = (text) => ({ stdoutJson: ['file', 'base64', Buffer.from(text).toString('base64')] });
const withLabel = (label) => `${pipelineYml()}  e2e_label: ${JSON.stringify(label)}\n`;

function simClock(onSleep = () => {}) {
  let t = 0;
  const sleeps = [];
  return { sleeps, now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; onSleep(ms); } };
}

// A PR #7 on acme/widgets. The CHECKOUT's config has no e2e label; `label` is what the default branch on GitHub has (`file` replaces that whole answer).
// `views` / `timeline`: what GitHub answers on each read (the last answer repeats). `steps`: a step's answer ([exit code, JSON] or JSON); the rest are clean.
// `live`: the PR as `gh api` answers it (the route the marker and the ready mutation take; `pr view` can follow another variable to another server).
function world(t, { label = 'run-e2e', file, views = [view()], timeline = [[], [event('ready_for_review', '11:00')]], comments = [marker(HEAD)], answer = readyAnswer(), labelCode = 0, risk = 'high', steps = {}, live = LIVE } = {}) {
  const repo = createTmpRepo();
  t.after(() => repo.cleanup());
  repo.write('.claude/pipeline.yml', pipelineYml());
  repo.commit('init');
  const fake = createFakeGh([
    { match: '^repo view', stdoutJson: REPO_VIEW },
    { match: 'contents/\\.claude/pipeline\\.yml\\?ref=main', ...(file ?? contents(withLabel(label))) },
    { match: '^pr view 7 ', stdoutJsonSeq: views },
    { match: '^api repos/acme/widgets/pulls/7$', stdoutJson: live },
    { match: 'query=query PrNodeId', stdoutJson: { data: { repository: { pullRequest: { id: 'PR_7' } } } } },
    { match: 'query=mutation MarkReady', stdoutJson: answer },
    { match: 'issues/7/timeline', stdoutJsonSeq: timeline },
    { match: '^api user', stdout: 'me\n' },
    { match: 'issues/7/comments', stdoutJson: comments },
    { match: '^pr edit 7 --add-label', code: labelCode, stderr: labelCode ? 'gh: could not add label' : '' },
  ]);
  const clock = simClock();
  const clean = {
    'review-complete': { ok: true, review: { base: BASE, head: HEAD } },
    risk: { ok: true, level: risk },
    hardstops: { ok: true, hits: [], blocking: [], advisory: [], ownerMerge: [] },
    integrity: { ok: true, violations: [], ownerMerge: [] },
    'ci-wait': { ok: true, verdict: 'passed', head: HEAD, checks: [], others: [] },
  };
  const ran = [];
  const step = (args) => {
    ran.push({ args, timelineReads: fake.lines().filter((l) => l.includes('/timeline')).length });
    const given = steps[args[0]] ?? clean[args[0]];
    const [code, json] = Array.isArray(given) ? given : [0, given];
    return { code, json, stdout: '', stderr: '' };
  };
  return {
    repo, fake, clock, ran,
    names: () => ran.map((r) => r.args[0]),
    writes: () => fake.lines().filter((l) => /^pr (edit|ready) |mutation |-X (POST|PATCH|DELETE)/.test(l)).map((l) => (l.includes('mutation MarkReady') ? 'mark-ready' : l)),
    run: () => finish(['--pr', '7'], { cwd: repo.dir, env: { ...process.env, ...fake.env }, finish: { clock, step } }),
  };
}

test('finish: the steps run in order on the reviewed shas, and the label the default branch names goes on before ready', async (t) => {
  const w = world(t);
  const r = await w.run();
  assertExit({ code: r.exitCode, stdout: JSON.stringify(r.output) }, 0);
  const shas = ['--base', BASE, '--head', HEAD];
  assert.deepEqual(w.ran.map((x) => x.args), [['review-complete', '--pr', '7'], ['risk', ...shas], ['hardstops', ...shas], ['integrity', ...shas], ['ci-wait', '--pr', '7']]);
  assert.deepEqual(r.output.ran, ['review-complete', 'risk', 'hardstops', 'integrity', 'label', 'ready', 'ci-wait']);
  assert.deepEqual(w.writes(), ['pr edit 7 --add-label run-e2e', 'mark-ready']);
  assert.deepEqual([r.output.head, r.output.base, r.output.draft, r.output.label, r.output.level, r.output.ci.verdict], [HEAD, BASE, false, 'run-e2e', 'high', 'passed']);
  assert.ok(existsSync(join(w.repo.dir, '.review', 'hardstops.json')));
});

test('finish: a ready PR is not marked ready again, and low risk gets no label', async (t) => {
  const w = world(t, { risk: 'low', views: [view({ isDraft: false })], timeline: [[event('ready_for_review', '09:00'), event('convert_to_draft', '11:00'), event('ready_for_review', '12:00')]] });
  const r = await w.run();
  assert.deepEqual([r.exitCode, r.output.ran.at(-1), w.writes(), w.clock.sleeps], [0, 'ci-wait', [], []]);
});

test('finish: another PR\'s review state, an unknown PR, a stacked PR, no readable config on the default branch or a protected label run nothing', async (t) => {
  const cases = [
    [{ views: [view({ baseRefName: 'feature-a' })] }, 2, 'base-not-default'],
    [{ file: { code: 1, stderr: 'gh: Not Found (HTTP 404)' } }, 2, 'no-config'],
    [{ file: contents('version: [') }, 2, 'no-config'],
    [{ file: { code: 1, stderr: 'gh: Bad Gateway (HTTP 502)' } }, 3, 'github'],
    ...['human-approved', ' Test-Change-Approved ', 'needs-human', 'pipeline-blocked', 'awaiting-review', 'pipeline-pause', 'pipeline-rollback', 'run-e2e,human-approved', '"human-approved"']
      .map((label) => [{ label }, 2, 'protected-label']),
  ];
  for (const [over, code, error] of cases) {
    const w = world(t, over);
    const r = await w.run();
    assert.deepEqual([r.exitCode, r.output.error, w.ran, w.writes()], [code, error, [], []], JSON.stringify(over));
  }
  const unknown = world(t);
  unknown.fake.setScript([{ match: '^pr view 7 ', code: 1, stderr: 'GraphQL: Could not resolve to a PullRequest with the number of 7.' }]);
  let r = await unknown.run();
  assert.deepEqual([r.exitCode, r.output.error, unknown.ran], [3, 'github', []]);
  const other = world(t);
  saveState(other.repo.dir, emptyState({ repo: 'acme/widgets', host: 'github.com', pr: 3, prNode: 'PR_3', branch: 'feat/x', risk: 'low' }));
  r = await other.run();
  assert.deepEqual([r.exitCode, r.output.error, other.ran, other.fake.lines()], [2, 'identity-mismatch', [], []]);
  // `gh pr view` follows GH_REPO, `gh api` (the marker, the ready mutation) follows GH_HOST: both must reach one PR on the repository's own server
  for (const live of [{ ...LIVE, html_url: 'https://github.example.com/acme/widgets/pull/7' }, { ...LIVE, node_id: 'PR_OTHER' }, { node_id: 'PR_7' }]) {
    const w = world(t, { live });
    r = await w.run();
    assert.deepEqual([r.exitCode, r.output.error, w.ran, w.writes()], [2, 'identity-mismatch', [], []], JSON.stringify(live));
  }
  // the same number at the same head in another repository (a fork and its upstream): the PR's permanent id where recorded, else the repository and host
  const mine = { repo: 'acme/widgets', host: 'github.com', pr: 7, branch: 'feat/x', risk: 'low' };
  for (const [over, code] of [[{ repo: 'acme/upstream' }, 2], [{ host: 'github.example.com' }, 2], [{ prNode: 'PR_OTHER' }, 2], [{ prNode: 'PR_7', repo: 'acme/old-name' }, 0], [{ prNode: 'PR_7', host: 'github.example.com' }, 2], [{ host: undefined }, 0]]) {
    const w = world(t);
    saveState(w.repo.dir, emptyState({ ...mine, ...over }));
    r = await w.run();
    assert.deepEqual([r.exitCode, r.output.error, w.ran.length > 0], [code, code ? 'identity-mismatch' : undefined, code === 0], JSON.stringify(over));
  }
});

test('finish: a failed step makes nothing ready, and only a step that could not look leaves its line to run', async (t) => {
  for (const name of ['review-complete', 'risk', 'hardstops', 'integrity']) {
    const bad = { ok: false, reason: 'refused', ...(name === 'hardstops' ? { hits: [{ rule: 'x' }] } : {}) };
    const w = world(t, { steps: { [name]: [1, bad] } });
    const r = await w.run();
    assert.deepEqual([r.exitCode, r.output.step, r.output.result, r.output.remaining, r.output.draft], [1, name, bad, [], true], name);
    assert.deepEqual([w.names().at(-1), w.writes()], [name, []], name);
    assert.equal(existsSync(join(w.repo.dir, '.review', 'hardstops.json')), name === 'hardstops' || name === 'integrity', name);
  }
  const down = world(t, { steps: { 'review-complete': [3, { ok: false, error: 'github' }] } });
  const r = await down.run();
  assert.deepEqual([r.exitCode, r.output.remaining, down.writes()], [3, ['review-complete --pr 7'], []]);
});

test('finish: a label that cannot be added stops before ready', async (t) => {
  const w = world(t, { labelCode: 1 });
  const r = await w.run();
  assert.deepEqual([r.exitCode, r.output.error, r.output.draft, r.output.head, r.output.base], [3, 'label-failed', true, HEAD, BASE]);
  assert.deepEqual(r.output.remaining, ['gh pr edit 7 --repo github.com/acme/widgets --add-label run-e2e', 'gh pr ready 7 --repo github.com/acme/widgets', 'ci-wait --pr 7']);
  assert.ok(!w.writes().includes('mark-ready'));
  assert.ok(!w.names().includes('ci-wait'));
});

test('finish: a PR that is closed, pushed or retargeted since the review is neither labelled nor made ready', async (t) => {
  for (const [over, error] of [[{ state: 'CLOSED' }, 'pr-closed'], [{ headRefOid: OTHER }, 'head-moved'], [{ baseRefName: 'feature-a' }, 'base-changed']]) {
    const w = world(t, { views: [view(), view(over)] });
    const r = await w.run();
    assert.deepEqual([r.exitCode, r.output.error, r.output.remaining, w.writes()], [1, error, [], []], error);
  }
});

// #2013
test('finish: a reviewed head somebody took back to draft stays a draft; a redraft from before the review does not count', async (t) => {
  const back = event('convert_to_draft', '11:00');
  // a second marker of the head, posted after the redraft, does not hide that the first one was followed by it
  for (const comments of [[marker(HEAD)], [marker(HEAD, '2026-11-05T12:00:00Z', 901), marker(HEAD)]]) {
    const w = world(t, { comments, timeline: [[event('ready_for_review', '10:30'), back]] });
    const r = await w.run();
    assert.deepEqual([r.exitCode, r.output.error, r.output.draft, w.writes()], [1, 'withdrawn', true, []]);
    assert.deepEqual(r.output.remaining, ['gh pr edit 7 --repo github.com/acme/widgets --add-label run-e2e', 'gh pr ready 7 --repo github.com/acme/widgets', 'ci-wait --pr 7']);
  }
  // redrafted for a fix: the marker of the new head is newer than that event, and the older head's marker is not this head's
  const fixed = world(t, { comments: [marker(OTHER, '2026-11-05T09:00:00Z', 899), marker(HEAD, '2026-11-05T11:30:00Z')], timeline: [[back], [back, event('ready_for_review', '12:00')]] });
  assert.equal((await fixed.run()).exitCode, 0);
});

test('finish: only an unedited marker of yours or of an approver (`ci.approvers`, else the repository owner) dates a withdrawal, and a draft without one stays a draft', async (t) => {
  const back = event('convert_to_draft', '11:00');
  const timeline = [[back], [back, event('ready_for_review', '12:00')]];
  const by = (login, association) => ({ ...marker(HEAD, '2026-11-05T08:00:00Z', 10), user: { login }, author_association: association });
  const theirs = by('colleague', 'COLLABORATOR');
  const edited = { ...marker(HEAD, '2026-11-05T08:00:00Z', 11), updated_at: '2026-11-05T11:45:00Z' };
  // our own marker, posted after the PR was taken back (a login in another letter case is still ours)
  const ours = { ...marker(HEAD, '2026-11-05T11:30:00Z'), user: { login: 'Me' } };
  const listed = contents(`${withLabel('run-e2e')}  approvers: [Release-Lead]\n`);
  // another reviewer completed this head, it was taken back, then our review-complete posted a second marker: the first still dates the withdrawal
  const cases = [
    ['a listed approver, whatever the association', { file: listed, comments: [by('release-lead', 'CONTRIBUTOR'), ours] }, [1, 'withdrawn']],
    ['an unlisted member and the owner beside a list', { file: listed, comments: [by('colleague', 'MEMBER'), by('acme', 'OWNER'), ours] }, [0, undefined]],
    ['no list: the repository owner', { comments: [by('Acme', 'NONE'), ours] }, [1, 'withdrawn']],
    ['no list: a collaborator and an edited marker', { comments: [theirs, edited, ours] }, [0, undefined]],
  ];
  const seen = [];
  for (const [name, over] of cases) {
    const w = world(t, { ...over, timeline });
    const r = await w.run();
    seen.push([name, r.exitCode, r.output.error, w.writes().includes('mark-ready')]);
  }
  assert.deepEqual(seen, cases.map(([name, , [code, error]]) => [name, code, error, code === 0]));
  for (const comments of [[], [theirs], [edited]]) {
    const w = world(t, { comments, timeline });
    const stop = await w.run();
    assert.deepEqual([stop.exitCode, stop.output.error, stop.output.remaining, w.writes()], [3, 'no-marker', [], []], JSON.stringify(comments));
  }
  const ready = world(t, { comments: [], views: [view({ isDraft: false })] });
  assert.equal((await ready.run()).exitCode, 0);
});

// #2014
test('finish: a push or retarget that lands during ready stops with redraft, and CI is not waited for', async (t) => {
  for (const [over, error] of [[{ headRefOid: OTHER }, 'head-moved'], [{ baseRefName: 'feature-a' }, 'base-changed']]) {
    const w = world(t, { answer: readyAnswer(over) });
    const r = await w.run();
    assert.deepEqual([r.exitCode, r.output.error, r.output.draft, r.output.remaining], [1, error, false, ['redraft --pr 7']]);
    assert.ok(!w.names().includes('ci-wait'));
  }
});

test('finish: CI is not asked before GitHub shows the new ready event', async (t) => {
  const old = event('ready_for_review', '09:00');
  const late = world(t, { timeline: [[old], [old], [old], [old, event('ready_for_review', '11:00')]] });
  const r = await late.run();
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.equal(late.ran.at(-1).timelineReads, 4);
  assert.deepEqual(late.clock.sleeps, [2000, 2000]);

  const never = world(t, { timeline: [[old, event('ready_for_review', '08:00')]] });
  const gone = await never.run();
  assert.deepEqual([gone.exitCode, gone.output.error, gone.output.draft, gone.output.remaining], [3, 'ready-not-visible', false, ['ci-wait --pr 7']]);
  // ci-wait would date the checks by that earlier event: the stop says which `readyAt` is still the old one
  assert.equal(gone.output.priorReadyAt, old.created_at);
  assert.match(gone.output.result.message, /`readyAt` is not newer than 2026-11-05T09:00:00Z/);
  assert.equal((await world(t, { timeline: [[]] }).run()).output.priorReadyAt, null);
  assert.ok(!never.names().includes('ci-wait'));
  assert.equal(never.clock.now(), 60_000);
});

test('finish: red CI, and a pass on another head, are not a hand-off', async (t) => {
  const failed = { ok: false, verdict: 'failed', head: HEAD, failures: [{ name: 'ci', state: 'fail' }] };
  const unread = { ok: false, verdict: 'github' };
  const elsewhere = { ok: true, verdict: 'passed', head: OTHER, checks: [] };
  for (const [answer, code, error, remaining] of [[[1, failed], 1, undefined, []], [[3, unread], 3, undefined, ['ci-wait --pr 7']], [elsewhere, 1, 'head-moved', []]]) {
    const w = world(t, { steps: { 'ci-wait': answer } });
    const r = await w.run();
    assert.deepEqual([r.exitCode, r.output.ok, r.output.step, r.output.error, r.output.remaining, r.output.draft], [code, false, 'ci-wait', error, remaining, false]);
  }
});

// Failure caught: a step is called with a flag it does not take, or finish reads a field the real step does not print.
test('finish: every step run as the real CLI', async (t) => {
  const w = roundWorld(t);
  assertExit(w.codex(1, findingsOf()), 0);
  const ready = { event: 'ready_for_review', created_at: '2026-11-05T11:00:00Z' };
  const script = (isDraft, events) => [
    { match: '^pr view 7', stdoutJson: { ...view({ isDraft, headRefOid: w.head, id: 'PR_node_7' }), title: 'Add compute', body: 'Adds compute()', headRefName: 'feat/x', createdAt: '2026-11-05T09:00:00Z' } },
    { match: '^repo view', stdoutJson: { ...REPO_VIEW, nameWithOwner: w.slug, url: `https://github.com/${w.slug}` } },
    { match: 'contents/\\.claude/pipeline\\.yml', ...contents(readFileSync(join(w.repo.dir, '.claude', 'pipeline.yml'), 'utf8')) },
    { match: '^pr edit 7 ', code: 0 },
    { match: `^api repos/${w.slug}/pulls/7$`, stdoutJson: { node_id: 'PR_node_7', html_url: `https://github.com/${w.slug}/pull/7` } },
    { match: 'query=query PrNodeId', stdoutJson: { data: { repository: { pullRequest: { id: 'PR_7' } } } } },
    { match: 'query=mutation MarkReady', stdoutJson: readyAnswer({ headRefOid: w.head }) },
    { match: 'issues/7/timeline', stdoutJson: events },
    { match: '/branches/main/protection$', stdoutJson: { required_status_checks: { contexts: ['ci'], checks: [{ context: 'ci', app_id: 15368 }] } } },
    { match: '/rules/branches/main', stdout: '[]\n' },
    { match: '/check-runs', stdout: `${JSON.stringify([{ id: 1, name: 'ci', status: 'completed', conclusion: 'success', app: { id: 15368 }, check_suite: { id: 7 }, started_at: '2026-11-05T12:00:00Z' }])}\n` },
    { match: '/statuses', stdout: '[]\n' },
    { match: '/actions/runs\\?', stdout: '[]\n' },
  ];
  w.fake.setScript(script(true, []));
  const clock = simClock(() => w.fake.setScript(script(false, [ready])));
  const env = { ...process.env, ...w.fake.env, PIPELINE_LOCK_DIR: join(w.scratch, 'locks'), PIPELINE_CODEX_USAGE_FILE: join(w.scratch, 'codex-usage.jsonl'), ...floorEnv() };
  const r = await finish(['--pr', '7'], { cwd: w.repo.dir, env, finish: { clock } });
  assertExit({ code: r.exitCode, stdout: JSON.stringify(r.output) }, 0);
  assert.deepEqual(r.output.ran, ['review-complete', 'risk', 'hardstops', 'integrity', 'ready', 'ci-wait']);
  assert.deepEqual([r.output.head, r.output.base, r.output.draft, r.output.ci.verdict], [w.head, w.base, false, 'passed']);
});
