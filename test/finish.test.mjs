// `pipeline finish --pr N`: the one-shot bundle from a clean review to a ready PR with green CI. Real git, the scripted fake gh and a simulated clock (nothing
// sleeps). Most tests script the steps' answers through the seam, to reach what finish itself decides; one runs every step as the real CLI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { run as finish } from '../pipeline/commands/finish.mjs';
import { reviewCompleteBody } from '../pipeline/commands/review-complete.mjs';
import { createFakeGh, pipelineYml, REPO_VIEW } from './helpers/fakegh-env.mjs';
import { createTmpRepo } from './helpers/tmprepo.mjs';
import { findingsOf, roundWorld } from './helpers/round-world.mjs';
import { assertExit } from './helpers/assert-exit.mjs';
import { floorEnv } from './helpers/floor-env.mjs';

const BEFORE = '2026-11-05T09:00:00Z';
const MARKED = '2026-11-05T10:00:00Z';
const READY = '2026-11-05T11:00:00Z';
const readyEvent = (at) => ({ event: 'ready_for_review', created_at: at });
const marker = (head, login, at = MARKED, id = 900) => ({
  id, user: { login }, created_at: at, updated_at: at,
  body: reviewCompleteBody({ contentHash: 'a'.repeat(64), base: 'b'.repeat(40), head, rounds: 1, codexModel: 'm', modelProofDigest: null }),
});

function simClock(onSleep = () => {}) {
  let t = 0;
  const sleeps = [];
  return { sleeps, now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; onSleep(ms); } };
}

const view = (head, over = {}) => ({ state: 'OPEN', isDraft: true, headRefOid: head, baseRefName: 'main', ...over });
const readyAnswer = (head) => ({ data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false, headRefOid: head, baseRefName: 'main' } } } });

const yml = (over) => `${pipelineYml()}  e2e_label: ${JSON.stringify(over.label)}\nowner_approval: ${over.approval}\n`;

const originUrl = (slug) => `https://github.com/${slug}`;
// GitHub's answer to "what is the tip of the default branch".
const tipRead = (sha) => ({ match: '^api repos/\\S+/branches/main --jq', stdout: `${sha}\n` });
// `origin` names a GitHub repository and is served from this same directory.
function addOrigin(repo, slug) {
  repo.git(['remote', 'add', 'origin', originUrl(slug)]);
  repo.git(['config', `url.${repo.dir}.insteadOf`, originUrl(slug)]);
  repo.git(['fetch', '-q', 'origin']);
  repo.git(['remote', 'set-head', 'origin', 'main']);
}

// A PR on feat/x. `views` / `timeline`: what GitHub answers on each read (functions of the head; the last answer repeats). `steps`: per command, the
// step's answer by call number (from 0); every step is scripted, clean by default. `checkout`: what the PR's own commit changes in the config;
// `untrusted`: the default branch has no config at all. `github`: what GitHub's repo view says, over REPO_VIEW; `tip`: its default branch's sha (main's here).
function world(t, { label = 'run-e2e', approval = 'chat', views, timeline = [[], [readyEvent(READY)]], comments = () => [], answer, addLabel = 0, steps = {}, checkout, untrusted = false, github = {}, tip, origin = true } = {}) {
  const repo = createTmpRepo();
  t.after(() => repo.cleanup());
  if (!untrusted) repo.write('.claude/pipeline.yml', yml({ label, approval }));
  repo.write('.gitignore', '.review/\n');
  const init = repo.commit('init');
  if (origin) addOrigin(repo, 'acme/widgets');
  repo.branch('feat/x');
  if (checkout || untrusted) repo.write('.claude/pipeline.yml', yml({ label, approval, ...checkout }));
  repo.write('a.js', 'export const a = 1;\n');
  const head = repo.commit('feature');
  const script = (sha) => [
    { match: '^repo view', stdoutJson: { ...REPO_VIEW, ...github } },
    tipRead(sha),
    { match: '^pr view 7 --json state,isDraft', stdoutJsonSeq: views ? views(head) : [view(head), view(head), view(head, { isDraft: false })] },
    { match: 'query=query PrNodeId', stdoutJson: { data: { repository: { pullRequest: { id: 'PR_7' } } } } },
    { match: 'query=mutation MarkReady', stdoutJson: answer ? answer(head) : readyAnswer(head) },
    { match: 'issues/7/timeline', stdoutJsonSeq: timeline },
    { match: 'issues/7/comments', stdoutJson: comments(head) },
    { match: '^pr edit 7 --add-label', code: addLabel, stderr: addLabel ? 'gh: could not add label' : '' },
  ];
  const fake = createFakeGh(script(tip ?? init));
  const clock = simClock();
  const clean = {
    'review-complete': () => ({ ok: true, review: { head } }),
    risk: () => ({ ok: true, level: 'low' }),
    hardstops: () => ({ ok: true, hits: [], blocking: [], advisory: [], ownerMerge: [] }),
    integrity: () => ({ ok: true, violations: [] }),
    'ci-wait': () => ({ ok: true, verdict: 'passed', head, readyAt: READY, checks: [], others: [] }),
  };
  const ran = [];
  const step = (args) => {
    const [name] = args;
    const n = ran.filter((a) => a[0] === name).length;
    ran.push(args);
    const given = (steps[name] ?? clean[name])(n, { head, fake });
    const [code, json] = Array.isArray(given) ? given : [0, given];
    return { code, json, stdout: '', stderr: '' };
  };
  return {
    repo, head, fake, clock, ran,
    serveTip: (sha) => fake.setScript(script(sha)),
    calls: (name) => ran.filter((a) => a[0] === name).length,
    writes: () => fake.lines().filter((l) => /^pr (edit|ready) |mutation |-X (POST|PATCH|DELETE)/.test(l)),
    // every gh call about the PR: not the two reads of the repository itself, which come first
    asked: () => fake.lines().filter((l) => !/^(repo view |api repos\/\S+\/branches\/main )/.test(l)),
    run: () => finish(['--pr', '7'], { cwd: repo.dir, env: { ...process.env, ...fake.env }, finish: { clock, step } }),
  };
}

test('finish: a protected e2e label, a label-mode repo or settings only the PR changed write nothing', async (t) => {
  const cases = [
    { label: 'human-approved' }, { label: ' Human-Approved ' }, { label: 'run-e2e,test-change-approved' }, { label: 'needs-human' },
    // gh reads the value as CSV: quotes come off, and only the first line counts
    { label: '"human-approved"' }, { label: 'run-e2e\r\ntest-change-approved' }, { label: 'human-approved\nx' },
    { approval: 'label', error: 'by-hand' },
    // the PR's own copy loosens the approval mode or drops the label; or the default branch has no config to hold it against
    { approval: 'label', checkout: { approval: 'chat' }, error: 'by-hand' }, { checkout: { label: '' }, error: 'by-hand' }, { untrusted: true, error: 'by-hand' },
  ];
  for (const { error = 'protected-label', ...over } of cases) {
    const w = world(t, { ...over, steps: { risk: () => ({ ok: true, level: 'high' }) } });
    const r = await w.run();
    assert.equal(r.exitCode, 2, JSON.stringify(over));
    assert.equal(r.output.error, error, JSON.stringify(over));
    assert.deepEqual([w.ran, w.asked()], [[], []], JSON.stringify(over));
  }
});

// Failure caught: the PR is handed off under settings that are not GitHub's: another server's, a branch that is no longer the default, or a fork's or rewritten origin's copy.
test('finish: a repository on another host, another default branch, an origin that serves another commit, or no origin writes nothing', async (t) => {
  for (const [over, named] of [
    [{ github: { url: 'https://ghe.example/acme/widgets' } }, 'ghe.example'],
    [{ github: { defaultBranchRef: { name: 'trunk' } } }, 'git remote set-head origin -a'],
    [{ tip: 'f'.repeat(40) }, 'origin does not serve'],
    [{ origin: false }, 'no origin remote'],
  ]) {
    const w = world(t, over);
    const r = await w.run();
    assert.deepEqual([r.exitCode, r.output.error], [2, 'by-hand'], named);
    assert.ok(r.output.message.includes(named), r.output.message);
    assert.deepEqual([w.ran, w.asked()], [[], []], named);
  }
});

// Failure caught: the default branch moved to label approval after this PR forked, and a ready PR is handed off under the old chat policy.
test('finish: the settings are read at the default branch\'s current tip, fetched first; an unreachable remote writes nothing', async (t) => {
  const w = world(t, { views: (head) => [view(head, { isDraft: false })] });
  const remote = createTmpRepo();
  t.after(() => remote.cleanup());
  remote.git(['config', 'receive.denyCurrentBranch', 'ignore']);
  const serve = (from, to) => {
    w.repo.git(['config', '--unset', `url.${from}.insteadOf`]);
    w.repo.git(['config', `url.${to}.insteadOf`, originUrl('acme/widgets')]);
  };
  serve(w.repo.dir, remote.dir); // the same origin, served by another directory from here on
  w.repo.git(['push', '-q', 'origin', 'main']);
  w.repo.checkout('main');
  w.repo.write('.claude/pipeline.yml', yml({ label: 'run-e2e', approval: 'label' }));
  w.serveTip(w.repo.commit('label approval'));
  w.repo.git(['push', '-q', 'origin', 'main']);
  w.repo.git(['update-ref', 'refs/remotes/origin/main', 'main~1']); // this clone has not seen it yet
  w.repo.checkout('feat/x');
  const r = await w.run();
  assert.deepEqual([r.exitCode, r.output.error], [2, 'by-hand']);
  assert.ok(r.output.message.includes('owner_approval "label", ci.e2e_label "run-e2e"'), r.output.message);

  serve(remote.dir, join(remote.dir, 'gone'));
  const offline = await w.run();
  assert.deepEqual([offline.exitCode, offline.output.error], [3, 'github']);
  assert.deepEqual([w.ran, w.asked()], [[], []]);
});

test('finish: a blocking hard-stop or an integrity failure stops before ready', async (t) => {
  for (const name of ['hardstops', 'integrity']) {
    const bad = name === 'hardstops' ? { ok: false, hits: [{ rule: 'x' }], blocking: [{ rule: 'x' }] } : { ok: false, violations: [{ rule: 'x' }] };
    const w = world(t, { steps: { [name]: () => [1, bad] } });
    const r = await w.run();
    assert.equal(r.exitCode, 1, name);
    assert.deepEqual([r.output.step, r.output.draft, r.output.remaining, r.output.result], [name, true, [], bad]);
    assert.deepEqual(w.writes(), [], name);
    assert.ok(existsSync(join(w.repo.dir, '.review', 'hardstops.json')), name);
  }
});

test('finish: a label that cannot be added stops before ready, and reports the draft state it saw', async (t) => {
  for (const isDraft of [true, false]) {
    const w = world(t, { addLabel: 1, views: (head) => [view(head, { isDraft })], steps: { risk: () => ({ ok: true, level: 'high' }) } });
    const r = await w.run();
    assert.equal(r.exitCode, 3);
    assert.deepEqual([r.output.step, r.output.error, r.output.draft], ['label', 'label-failed', isDraft]);
    assert.deepEqual(r.output.remaining, ['gh pr edit 7 --repo acme/widgets --add-label run-e2e', ...(isDraft ? ['gh pr ready 7 --repo acme/widgets'] : []), 'ci-wait --pr 7']);
    assert.ok(!w.fake.lines().some((l) => /mutation MarkReady/.test(l)));
    assert.equal(w.calls('ci-wait'), 0);
  }
});

test('finish: a head that moved is never handed off: before ready, in the ready answer, between two waits', async (t) => {
  const other = 'e'.repeat(40);
  const early = world(t, { views: (head) => [view(head), view(other)] });
  let r = await early.run();
  assert.deepEqual([r.exitCode, r.output.error, r.output.draft], [1, 'head-moved', true]);
  assert.deepEqual(early.writes(), []);

  const atReady = world(t, { answer: () => readyAnswer(other) });
  r = await atReady.run();
  assert.deepEqual([r.exitCode, r.output.error, r.output.draft, r.output.remaining], [1, 'head-moved', false, ['redraft --pr 7']]);
  assert.equal(atReady.calls('ci-wait'), 0);

  // The second wait passes on the pushed head: not the reviewed one.
  const flagged = { name: 'Cross-model review', predatesReady: true };
  const later = world(t, { steps: { 'ci-wait': (n, { head }) => ({ ok: true, verdict: 'passed', head: n === 0 ? head : other, readyAt: READY, checks: n === 0 ? [flagged] : [] }) } });
  r = await later.run();
  assert.deepEqual([r.exitCode, r.output.ok, r.output.error], [1, false, 'head-moved']);
});

test('finish: a PR taken back to draft after its hand-off is not made ready again, whoever posted the marker', async (t) => {
  for (const login of ['me', 'someone-else']) {
    const w = world(t, { timeline: [[readyEvent(READY)]], comments: (head) => [marker(head, login)] });
    const r = await w.run();
    assert.deepEqual([r.exitCode, r.output.error], [1, 'withdrawn'], login);
    assert.deepEqual(r.output.remaining, ['gh pr ready 7 --repo acme/widgets', 'ci-wait --pr 7']);
    assert.deepEqual([w.ran, w.writes()], [[], []], login);
  }
  // a second marker of the head, posted after the ready event, does not hide that the first one was followed by it
  const twice = world(t, { timeline: [[readyEvent(READY)]], comments: (head) => [marker(head, 'me'), marker(head, 'me', '2026-11-05T12:00:00Z', 901)] });
  const r = await twice.run();
  assert.deepEqual([r.exitCode, r.output.error, twice.ran], [1, 'withdrawn', []]);
});

test('finish: a PR drafted while it runs is not made ready again, and a closed one gets no write at all', async (t) => {
  const drafted = world(t, { views: (head) => [view(head, { isDraft: false }), view(head)], steps: { risk: () => ({ ok: true, level: 'high' }) } });
  let r = await drafted.run();
  assert.deepEqual([r.exitCode, r.output.step, r.output.error, r.output.draft, r.output.remaining], [1, 'pr-read', 'withdrawn', true, []]);
  assert.deepEqual(drafted.writes(), []);
  const closed = world(t, { views: (head) => [view(head, { state: 'CLOSED' })] });
  r = await closed.run();
  assert.deepEqual([r.exitCode, r.output.error, closed.ran, closed.writes()], [1, 'pr-closed', [], []]);
});

test('finish: red CI and an unreadable GitHub come back as ci-wait answered them', async (t) => {
  const failed = { ok: false, verdict: 'failed', head: null, failures: [{ name: 'ci', state: 'fail' }] };
  const unread = { ok: false, verdict: 'github', head: null, message: '10 GitHub reads in a row failed' };
  for (const [code, json, remaining] of [[1, failed, []], [3, unread, ['ci-wait --pr 7']]]) {
    const w = world(t, { steps: { 'ci-wait': () => [code, json] } });
    const r = await w.run();
    assert.equal(r.exitCode, code);
    assert.deepEqual([r.output.step, r.output.result, r.output.remaining, r.output.draft], ['ci-wait', json, remaining, false]);
    assert.notEqual(r.output.error, 'head-moved');
  }
});

test('finish: a guard still dated before ready after 5 waits is not a hand-off; other running checks are named after 3 more; another flagged check is only listed', async (t) => {
  const passed = (head, over) => ({ ok: true, verdict: 'passed', head, readyAt: READY, checks: [], others: [], ...over });
  const running = [{ name: 'Playwright', status: 'in_progress' }, { name: 'Old', status: 'failure' }];
  for (const predatesReady of [true, null]) {
    const w = world(t, { steps: { 'ci-wait': (n, { head }) => passed(head, { checks: [{ name: 'Cross-model review', predatesReady }], others: running }) } });
    const r = await w.run();
    assert.deepEqual([r.exitCode, r.output.ok, r.output.error], [1, false, 'guard-not-refreshed']);
    assert.ok(r.output.result.message.includes(`Cross-model review (predatesReady: ${predatesReady})`), r.output.result.message);
    assert.equal(w.calls('ci-wait'), 5);
    assert.deepEqual(w.clock.sleeps, [60_000, 60_000, 60_000, 60_000]);
  }

  const busy = world(t, { steps: { 'ci-wait': (n, { head }) => passed(head, { others: running }) } });
  let r = await busy.run();
  assert.deepEqual([r.exitCode, r.output.ok, r.output.stillRunning, busy.calls('ci-wait')], [0, true, ['Playwright'], 4]);

  const stale = [{ name: 'ci', predatesReady: true }];
  const listed = world(t, { steps: { 'ci-wait': (n, { head }) => passed(head, { checks: stale }) } });
  r = await listed.run();
  assert.deepEqual([r.exitCode, r.output.ok, r.output.ci.checks, listed.calls('ci-wait')], [0, true, stale, 1]);
});

test('finish: CI is not asked before GitHub shows the ready event, and a pass dated before it is not taken', async (t) => {
  let readsAtFirstWait;
  const w = world(t, {
    // one older ready event; the new one shows one read late
    timeline: [[readyEvent(BEFORE)], [readyEvent(BEFORE)], [readyEvent(BEFORE), readyEvent(READY)]],
    steps: {
      'ci-wait': (n, { head, fake }) => {
        readsAtFirstWait ??= fake.lines().filter((l) => l.includes('/timeline')).length;
        return { ok: true, verdict: 'passed', head, readyAt: n === 0 ? BEFORE : READY, checks: [] };
      },
    },
  });
  const r = await w.run();
  assertExit({ code: r.exitCode, stdout: JSON.stringify(r.output) }, 0);
  assert.equal(readsAtFirstWait, 3);
  assert.equal(w.calls('ci-wait'), 2);
  assert.deepEqual(w.clock.sleeps, [2000, 60_000]);

  const never = world(t, { timeline: [[]] });
  const gone = await never.run();
  assert.deepEqual([gone.exitCode, gone.output.error, gone.output.draft, gone.output.remaining], [3, 'ready-not-visible', false, ['ci-wait --pr 7']]);
  assert.equal(never.calls('ci-wait'), 0);
});

test('finish: a new head after a fix is made ready, every step run as the real CLI', async (t) => {
  const w = roundWorld(t);
  assertExit(w.codex(1, findingsOf()), 0);
  addOrigin(w.repo, w.slug);
  // The hand-off of an earlier head: its marker, then a ready event. The fix since then gave this head, so the PR is not withdrawn.
  w.fake.addComment(marker('c'.repeat(40), 'me'));
  const script = (isDraft, events) => [
    tipRead(w.base),
    { match: '^pr view 7', stdoutJson: { ...view(w.head, { isDraft }), title: 'Add compute', body: 'Adds compute()', headRefName: 'feat/x', createdAt: BEFORE, id: 'PR_7' } },
    { match: '^repo view', stdoutJson: { ...REPO_VIEW, nameWithOwner: w.slug, url: `https://github.com/${w.slug}` } },
    { match: '^pr edit 7 ', code: 0 },
    { match: 'query=query PrNodeId', stdoutJson: { data: { repository: { pullRequest: { id: 'PR_7' } } } } },
    { match: 'query=mutation MarkReady', stdoutJson: readyAnswer(w.head) },
    { match: 'issues/7/timeline', stdoutJson: events },
    { match: '/branches/main/protection$', stdoutJson: { required_status_checks: { contexts: ['ci'], checks: [{ context: 'ci', app_id: 15368 }] } } },
    { match: '/rules/branches/main', stdout: '[]\n' },
    { match: '/check-runs', stdout: `${JSON.stringify([{ id: 1, name: 'ci', status: 'completed', conclusion: 'success', app: { id: 15368 }, check_suite: { id: 7 }, started_at: '2026-11-05T12:00:00Z' }])}\n` },
    { match: '/statuses', stdout: '[]\n' },
    { match: '/actions/runs\\?', stdout: '[]\n' },
  ];
  w.fake.setScript(script(true, [readyEvent(MARKED)]));
  const clock = simClock(() => w.fake.setScript(script(false, [readyEvent(MARKED), readyEvent(READY)])));
  const env = { ...process.env, ...w.fake.env, PIPELINE_LOCK_DIR: join(w.scratch, 'locks'), PIPELINE_CODEX_USAGE_FILE: join(w.scratch, 'codex-usage.jsonl'), ...floorEnv() };
  const r = await finish(['--pr', '7'], { cwd: w.repo.dir, env, finish: { clock } });
  assertExit({ code: r.exitCode, stdout: JSON.stringify(r.output) }, 0);
  assert.deepEqual(r.output.ran, ['review-complete', 'risk', 'hardstops', 'integrity', 'ready', 'ci-wait']);
  assert.deepEqual([r.output.head, r.output.base, r.output.draft, r.output.ci.readyAt], [w.head, w.base, false, READY]);
  assert.equal(w.fake.lines().filter((l) => /mutation MarkReady/.test(l)).length, 1);
});
