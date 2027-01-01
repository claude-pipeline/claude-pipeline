// `pipeline ci-usage` end to end against a scripted fake gh (the same way test/stats-rounds.test.mjs drives `stats rounds`), and the call budget in-process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTmpRepo } from './helpers/tmprepo.mjs';
import { createFakeGh, pipelineYml, REPO_VIEW } from './helpers/fakegh-env.mjs';
import { assertExit } from './helpers/assert-exit.mjs';
import { makeBudget } from '../pipeline/lib/ci-usage-read.mjs';
import { parseRates, parseSince } from '../pipeline/commands/ci-usage.mjs';
import { costOfJobs } from '../pipeline/lib/ci-usage.mjs';
import { pages, MAX_PAGES } from '../pipeline/lib/gh-pages.mjs';

const bin = join(dirname(fileURLToPath(import.meta.url)), '..', 'pipeline', 'bin', 'pipeline.mjs');
const T = (hhmm, sec = 0) => `2026-11-10T${hhmm}:${String(sec).padStart(2, '0')}Z`;
const sha = (c) => c.repeat(40);
const plus = (at, min) => new Date(Date.parse(at) + min * 60_000).toISOString();
const ev = (event, at, login = 'me') => ({ event, created_at: at, actor: { login } });
const b64 = (text) => ({ content: Buffer.from(text).toString('base64'), encoding: 'base64' });
const PIPELINE_YML = (flag) => `version: 1\nproject: demo\nenforcement: github\nverify:\n  full: npm run verify\n  quick: npm run verify:quick\nci:\n  required_checks: [ci]\n  draft_while_iterating: ${flag}\n`;

// one PR (#7): opened as a draft 09:00, ready 10:00, back to draft 11:00 (by me), ready again 12:00
const PR7 = { number: 7, created_at: T('09:00'), draft: false };
const TIMELINE7 = [ev('ready_for_review', T('10:00')), ev('convert_to_draft', T('11:00')), ev('ready_for_review', T('12:00'))];
const COMMITS7 = [
  { sha: sha('1'), parents: [{ sha: 'p' }], committer: { login: 'me' }, commit: { message: 'work' } },
  { sha: sha('3'), parents: [{ sha: 'p' }], committer: { login: 'me' }, commit: { message: 'work', committer: { date: T('10:25') } } }, // the head pushed while ready (dated inside the period)
  { sha: sha('c'), parents: [{ sha: 'p' }, { sha: 'q' }], committer: { login: 'web-flow' }, commit: { message: "Merge branch 'main' into agent/x" } },
];
const run = (id, over) => ({
  id, name: 'ci', path: '.github/workflows/ci.yml', event: 'pull_request', head_sha: sha('3'), run_attempt: 1, conclusion: 'success', head_branch: 'agent/x', head_repository: { full_name: 'acme/widgets' },
  pull_requests: [{ number: 7 }], created_at: T('10:30'), run_started_at: T('10:30'), updated_at: plus(T('10:30'), 10), ...over,
});
const job = (startedAt, minutes, labels = ['ubuntu-latest'], over = {}) => ({ run_attempt: 1, conclusion: 'success', labels, started_at: startedAt, completed_at: plus(startedAt, minutes), ...over });
const RUNS = [
  run(1001, { head_sha: sha('1'), created_at: T('09:30'), run_started_at: T('09:30'), updated_at: plus(T('09:30'), 0.5) }), // a draft-era push: light
  run(1002, { head_sha: sha('2'), created_at: T('12:00', 30), run_started_at: T('12:00', 30), updated_at: plus(T('12:00', 30), 12) }), // the ready_for_review suite
  run(1003, {}), // pushed while ready
  run(1004, { name: 'guards', path: '.github/workflows/guards.yml', created_at: T('10:30', 2), run_started_at: T('10:30', 2), updated_at: plus(T('10:30', 2), 2) }), // same push, second workflow
  run(1005, { head_sha: sha('c'), created_at: T('12:30'), run_started_at: T('12:30'), updated_at: plus(T('12:30'), 6) }), // a catch-up head
  run(1006, { event: 'schedule', pull_requests: [], head_sha: sha('m'), created_at: T('08:00'), run_started_at: T('08:00'), updated_at: plus(T('08:00'), 2) }),
];
const JOBS = {
  1002: [job(T('12:00', 30), 4), job(T('12:00', 30), 4), job(T('12:00', 30), 4), job(T('12:00', 30), 1)],
  1003: [job(T('10:30'), 6), job(T('10:30'), 3.5, ['macos-latest'])],
  1004: [job(T('10:30', 2), 2, ['windows-latest'])],
  1005: [job(T('12:30'), 6)],
  1006: [job(T('08:00'), 2, ['self-hosted', 'ubicloud-standard-2'])],
  1101: [job(T('10:30', 5), 5)],
  1201: [job(T('09:45'), 3)],
};
const rateLimit = (remaining) => ({ match: '^api rate_limit', stdoutJson: { resources: { core: { remaining, limit: 5000, reset: 1 } } } });
const world = ({ priv = true, flag = true, runs = RUNS, remaining = 4000, extra = [] } = {}) => [
  ...extra,
  { match: '^repo view', stdoutJson: REPO_VIEW },
  { match: '^api user', stdout: 'me\n' },
  rateLimit(remaining),
  { match: '^api repos/acme/widgets$', stdoutJson: { private: priv } },
  flag === null ? { match: '^api repos/acme/widgets/contents/', code: 1, stderr: 'gh: Not Found (HTTP 404)' } : { match: '^api repos/acme/widgets/contents/', stdoutJson: b64(PIPELINE_YML(flag)) },
  { match: '^api repos/acme/widgets/actions/runs\\?created', stdoutJson: { total_count: runs.length, workflow_runs: runs } },
  ...Object.entries(JOBS).map(([id, jobs]) => ({ match: `^api repos/acme/widgets/actions/runs/${id}/jobs`, stdoutJson: { total_count: jobs.length, jobs } })),
  { match: '^api repos/acme/widgets/pulls/7/commits', stdoutJson: COMMITS7 },
  { match: '^api repos/acme/widgets/pulls/7\\b', stdoutJson: PR7 },
  { match: '^api repos/acme/widgets/issues/7/timeline', stdoutJson: TIMELINE7 },
];

function usage(entries, args, extraEnv = {}) {
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', pipelineYml());
  repo.commit('init');
  const fake = createFakeGh(entries);
  const env = { ...process.env, ...fake.env, ...extraEnv };
  delete env.PIPELINE_OFF;
  const r = spawnSync(process.execPath, [bin, 'ci-usage', ...args], { cwd: repo.dir, env, encoding: 'utf8' });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* text mode */ }
  return { code: r.status, json, stdout: r.stdout, stderr: r.stderr, fake };
}
const round4 = (v) => Math.round(v * 1e4) / 1e4;

test('ci-usage --json: classes, pushes while ready, wasted redrafts, churn and the cost quantities of a private repository', () => {
  const r = usage(world(), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.classifierVersion, 4);
  assert.equal(r.json.since, '2026-11-05T00:00:00Z');
  const [repo] = r.json.repos;
  assert.deepEqual([repo.slug, repo.private, repo.billing, repo.draftWhileIterating, repo.partial], ['acme/widgets', true, 'estimate-private', true, false]);
  const t = repo.totals;
  // 1001 is light (30 s); 1002..1006 are heavy
  assert.equal(t.heavyRuns, 5);
  assert.equal(t.coverage, 100);
  assert.deepEqual([t.pushesWhileReady, t.missedRedrafts, t.wastedRedrafts], [1, 1, 1]);
  assert.deepEqual(Object.fromEntries(Object.entries(t.byClass).map(([k, v]) => [k, v.runs])), { 'push-while-draft': 1, 'ready-for-review': 1, 'push-while-ready': 2, 'catch-up': 1, other: 1 });
  assert.equal(t.byEvent.schedule.heavyRuns, 1);
  assert.equal(t.workflowElapsedMin, 12 + 10 + 2 + 6 + 2);
  assert.deepEqual(t.jobMinutes, { linux: 13 + 6 + 6, windows: 2, macos: 3.5, 'self-hosted': 2 });
  assert.equal(t.estimatedUsd, round4((13 * 0.006) + (6 * 0.006) + (2 * 0.010) + (4 * 0.062) + (6 * 0.006)), 'ceil per job: 4 min of macOS for the 3.5 min job');
  assert.deepEqual([t.churnRuns, t.churnMinutes, t.catchupsPerPr], [1, 6, 1]);
  const p = repo.prs.find((x) => x.pr === 7);
  assert.deepEqual([p.readyCycles, p.pushesWhileReady, p.pushedHeads, p.pushesWhileDraft, p.wastedRedrafts, p.catchups, p.heavyRuns], [2, 1, [sha('3').slice(0, 12)], 1, 1, 1, 4]);
  assert.match(repo.unexcludable.join('\n'), /convert-failed/);
  assert.equal(r.json.warnings.length, 0, r.json.warnings.join('\n'));
  // the runs list asks for runs created since the date
  assert.ok(r.fake.lines().some((l) => l.includes('actions/runs?created=%3E%3D2026-11-05T00%3A00%3A00Z')), r.fake.lines().join('\n'));
  assert.ok(r.fake.lines().some((l) => l.includes('actions/runs/1002/jobs?filter=all')));
});

// Failure caught (R2-B2): the viewer lookup resolved the checkout's repository and pinned the report's reads to ITS server.
test('ci-usage --repo-slug: every api call follows GH_HOST, not the checkout\'s server', () => {
  const r = usage(world(), ['--json', '--since', '2026-11-05', '--repo-slug', 'acme/widgets'], { GH_HOST: 'b.example' });
  assertExit(r, 0, r.stderr + r.stdout);
  const api = r.fake.calls().filter((c) => c.argv[0] === 'api');
  assert.ok(api.length > 1);
  assert.deepEqual([...new Set(api.map((c) => c.ghHost))], ['b.example']);
});

test('ci-usage: a public repository is free (usd 0, billing free-public) but the job minutes are still counted', () => {
  const r = usage(world({ priv: false }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  const [repo] = r.json.repos;
  assert.deepEqual([repo.billing, repo.totals.estimatedUsd, repo.totals.jobMinutes.linux], ['free-public', 0, 25]);
  assert.equal(repo.prs.every((p) => p.estimatedUsd === 0), true, 'R1-B8: the PR rows are free too');
});

test('ci-usage: ci.draft_while_iterating false => no missed redrafts; unreadable pipeline.yml => unknown (null), the pushes while ready are still counted', () => {
  const off = usage(world({ flag: false }), ['--json', '--since', '2026-11-05']).json.repos[0];
  assert.deepEqual([off.draftWhileIterating, off.totals.pushesWhileReady, off.totals.missedRedrafts], [false, 1, 0]);
  const r = usage(world({ flag: null }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  const unknown = r.json.repos[0];
  assert.deepEqual([unknown.draftWhileIterating, unknown.totals.pushesWhileReady, unknown.totals.missedRedrafts], ['unknown', 1, null]);
  assert.match(r.json.warnings.join('\n'), /acme\/widgets: \.claude\/pipeline\.yml could not be read/);
});

test('ci-usage: --rate overrides the estimate; a bad rate or os is a usage error', () => {
  const base = usage(world(), ['--json', '--since', '2026-11-05']).json.repos[0];
  const doubled = usage(world(), ['--json', '--since', '2026-11-05', '--rate', 'linux=0.012']).json.repos[0];
  assert.equal(doubled.assumptions.rates.linux, 0.012);
  assert.ok(doubled.totals.estimatedUsd > base.totals.estimatedUsd);
  assert.equal(doubled.assumptions.rates['self-hosted'], 0);
  for (const bad of ['linux', 'linux=abc', 'ubicloud=abc', '=0.1', 'linux=-1', 'bad label=1', '-x=1']) assertExit(usage(world(), ['--json', '--rate', bad]), 2, bad);
  assert.deepEqual(parseRates(['macos=0.1']), { linux: 0.006, windows: 0.010, macos: 0.1 });
});

test('ci-usage --rate: a runner label or self-hosted key prices provider jobs (#795: ubicloud cost 0 with no way to give a rate)', () => {
  assert.deepEqual(parseRates(['Ubicloud-Standard-2=0.0008', 'self-hosted=0.001', 'linux=0.01']), { linux: 0.01, windows: 0.010, macos: 0.062, 'self-hosted': 0.001, labels: { 'ubicloud-standard-2': 0.0008 } });
  assert.deepEqual(parseRates(['ubuntu-latest-4-cores=0.016', 'x.y_z=1']).labels, { 'ubuntu-latest-4-cores': 0.016, 'x.y_z': 1 });
  const base = usage(world(), ['--json', '--since', '2026-11-05']).json.repos[0];
  assert.equal(base.assumptions.rates['self-hosted'], 0);
  assert.equal(base.assumptions.rates.labels, undefined);
  assert.match(base.assumptions.note, /only when a rate is given with --rate/);
  const priced = usage(world(), ['--json', '--since', '2026-11-05', '--rate', 'self-hosted=0.01']).json.repos[0];
  assert.equal(priced.assumptions.rates['self-hosted'], 0.01);
  assert.ok(priced.totals.estimatedUsd > base.totals.estimatedUsd, 'the 2-minute self-hosted job is priced');
  const byLabel = usage(world(), ['--json', '--since', '2026-11-05', '--rate', 'ubicloud-standard-2=0.0008']).json.repos[0];
  assert.deepEqual(byLabel.assumptions.rates.labels, { 'ubicloud-standard-2': 0.0008 });
  assert.equal(byLabel.totals.estimatedUsd, round4(base.totals.estimatedUsd + 2 * 0.0008), 'the 2-minute job carrying the label is priced by it (ceil 2 min x rate)');
  const other = usage(world(), ['--json', '--since', '2026-11-05', '--rate', 'ubicloud-standard-4=0.5']).json.repos[0];
  assert.equal(other.totals.estimatedUsd, base.totals.estimatedUsd, 'a label no job carries changes nothing');
});

test('ci-usage --rate (#850): a runner label holding = or / is split at the last = and prices a job carrying that exact label', () => {
  // failure caught: `--rate runner=2cpu-linux-x64=0.01` exited 2, so a provider runner labelled like that could never be priced (its jobs stayed at 0)
  const rates = parseRates(['runner=2cpu-linux-x64=0.01', 'Org/Fast-Runner=0.02']);
  assert.deepEqual(rates.labels, { 'runner=2cpu-linux-x64': 0.01, 'org/fast-runner': 0.02 });
  const priced = (label) => costOfJobs([job(T('10:00'), 2, [label])], rates).usd;
  assert.equal(priced('runner=2cpu-linux-x64'), 0.02, 'the 2-minute job carrying the exact label is priced by it');
  assert.equal(priced('org/fast-runner'), 0.04);
  assert.equal(priced('runner=2cpu-linux-x64-big'), 0, 'whole-label match only: a longer label is not priced by a prefix');
  assert.equal(priced('runner'), 0);
  // the command accepts it end to end (exit 0, not the usage error)
  assertExit(usage(world(), ['--json', '--since', '2026-11-05', '--rate', 'runner=2cpu-linux-x64=0.01']), 0, 'label with =');
  // deny: genuinely bad input still exits 2
  for (const bad of ['runner=2cpu=', 'runner=2cpu=abc', 'a=b=-1', '=0.1', '/x=1', 'a/=', 'bad label=1', 'a=b', '\u212A=0.01']) assertExit(usage(world(), ['--json', '--rate', bad]), 2, bad);
  // failure caught: lowercasing before the charset test turned the Kelvin sign (U+212A) into ASCII k, so it priced runner label k
  assert.throws(() => parseRates(['\u212A=0.01']), /--rate/);
});

test('ci-usage --since: YYYY-MM-DD, Nd and invalid values (exit 2)', () => {
  const day = usage(world(), ['--json', '--since', '2026-11-05']);
  assert.equal(day.json.since, '2026-11-05T00:00:00Z');
  const thirty = usage(world(), ['--json', '--since', '30d']);
  assertExit(thirty, 0, thirty.stderr);
  const asked = Date.parse(thirty.json.since);
  assert.ok(Math.abs(Date.now() - 30 * 86_400_000 - asked) < 60_000, thirty.json.since);
  assertExit(usage(world(), ['--json']), 0, 'default 7d');
  for (const bad of ['yesterday', '2026-02-31', '2026-13-01', '0d', '-3d', '7', '7days', '']) assertExit(usage(world(), ['--json', '--since', bad]), 2, `--since ${bad}`);
  assert.equal(parseSince('2d', Date.UTC(2026, 10, 13)), Date.UTC(2026, 10, 11));
});

test('ci-usage: --max-calls reached => partial with skipped counts and a coverage below 100; the jobs of the biggest runs are read first', () => {
  const r = usage(world(), ['--json', '--since', '2026-11-05', '--max-calls', '10']);
  assertExit(r, 0, r.stderr + r.stdout);
  const repo = r.json.repos[0];
  assert.equal(repo.partial, true);
  assert.ok(repo.calls <= 10, `calls ${repo.calls}`);
  assert.ok(repo.skipped.jobs > 0, JSON.stringify(repo.skipped));
  assert.ok(repo.totals.coverage < 100 && repo.totals.coverage > 0, `coverage ${repo.totals.coverage}`);
  assert.match(r.json.warnings.join('\n'), /--max-calls 10 reached: the report is partial/);
  assert.match(r.json.warnings.join('\n'), /had their jobs unread/);
  // the biggest run (1002, 12 min) got its jobs; the smallest candidate (1004, 2 min) did not
  const lines = r.fake.lines();
  assert.ok(lines.some((l) => l.includes('runs/1002/jobs')));
  assert.equal(lines.filter((l) => /runs\/\d+\/jobs/.test(l)).length, 4, 'the budget allowed four job reads');
  assert.equal(repo.skipped.jobs, 1);
  // the estimate only prices the jobs that were read
  assert.ok(repo.totals.estimatedUsd > 0);
});

test('ci-usage: a low rate limit (< 1000 left) stops the reading after the first list: partial, skipped counts, exit 0', () => {
  const r = usage(world({ remaining: 500 }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  const repo = r.json.repos[0];
  assert.equal(repo.partial, true);
  assert.equal(repo.rateLimit.remaining, 500);
  assert.equal(repo.calls, 3, 'repository, pipeline.yml and the runs list only');
  assert.deepEqual([repo.skipped.prs, repo.skipped.jobs], [1, 5]);
  assert.equal(repo.totals.coverage, 100 * 0, 'no jobs read');
  assert.match(r.json.warnings.join('\n'), /the rate limit is low \(500 calls left/);
  assert.equal(repo.totals.byClass.unclassified.runs, 5, 'the PR runs of the unread PR');
});

test('ci-usage: the budget re-reads the rate limit every 50 calls and stops below 1000 (in-process)', () => {
  let reads = 0;
  const gh = { api: () => { reads += 1; return { resources: { core: { remaining: reads === 1 ? 5000 : 900 } } }; } };
  const warnings = [];
  const b = makeBudget(gh, { maxCalls: 400, warnings, label: 'x' });
  for (let i = 0; i < 49; i += 1) b.tick();
  assert.equal(reads, 1, 'only the first read so far');
  b.tick(); // the 50th call: the rate limit is read again
  assert.equal(reads, 2);
  assert.throws(() => b.tick(), b.stop);
  assert.equal(b.reason, 'rate-limit');
  assert.equal(b.calls, 50);
});

test('ci-usage: a run list cut by the page limit is a warning (and pages() reports the cut once)', () => {
  const light = Array.from({ length: 100 }, (_, i) => ({ id: 5000 + i, name: 'ci', event: 'push', head_sha: sha('a'), run_attempt: 1, created_at: T('10:00'), run_started_at: T('10:00'), updated_at: T('10:00', 5) }));
  const r = usage(world({ runs: light }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.match(r.json.warnings.join('\n'), new RegExp(`acme/widgets: the list of workflow runs was cut after ${MAX_PAGES} pages`));
  assert.equal(r.json.repos[0].partial, true, 'R1-B9: a cut list is not a complete report');
  let cuts = 0;
  const out = pages({ api: () => Array.from({ length: 100 }, () => ({})) }, 'repos/x/y/z', undefined, () => { cuts += 1; });
  assert.deepEqual([out.length, cuts], [MAX_PAGES * 100, 1]);
});

test('R1-B9: GitHub reporting more runs than it returned (the 1000-result cap) makes the report partial', () => {
  const capped = [{ match: '^api repos/acme/widgets/actions/runs\\?created', stdoutJson: { total_count: 1200, workflow_runs: RUNS } }];
  const r = usage(world({ extra: capped }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.match(r.json.warnings.join('\n'), /GitHub lists 1200 runs for this period but returned 6/);
  assert.equal(r.json.repos[0].partial, true);
});

test('ci-usage: --workflow keeps only the runs of that workflow (by name, path or file name)', () => {
  for (const name of ['guards', '.github/workflows/guards.yml', 'guards.yml']) {
    const r = usage(world(), ['--json', '--since', '2026-11-05', '--workflow', name]);
    assertExit(r, 0, r.stderr + r.stdout);
    assert.equal(r.json.repos[0].runsRead, 1, name);
  }
});

test('ci-usage: a pull_request run GitHub did not link to a PR is counted once as "other / pull_request", never given to a PR, and no PR-list or comments read happens', () => {
  // failure caught: an unlinked run dropped, double-counted, or given to PR #7 by its branch name, or the deferred pulls?state=all / comments reads creeping back
  const onBranch = { head_branch: 'agent/x', head_repository: { full_name: 'acme/widgets' }, pull_requests: [] };
  const runs = [
    RUNS.find((x) => x.id === 1005), // linked, heavy, on a catch-up head outside the ready_for_review window (it used to trigger the comments read)
    run(1101, { ...onBranch, head_sha: sha('u'), created_at: T('10:30', 5), run_started_at: T('10:30', 5), updated_at: plus(T('10:30', 5), 5) }), // unlinked, heavy
    run(1102, { ...onBranch, head_sha: sha('v'), created_at: T('10:40'), run_started_at: T('10:40'), updated_at: plus(T('10:40'), 0.5) }), // unlinked, 30 seconds
    RUNS.find((x) => x.id === 1006), // scheduled
  ];
  const r = usage(world({ runs }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  const [repo] = r.json.repos;
  const t = repo.totals;
  assert.equal(repo.partial, false);
  const count = (key) => Object.fromEntries(Object.entries(t[key]).map(([k, v]) => [k, [v.runs, v.heavyRuns]]));
  assert.deepEqual(count('byClass'), { 'catch-up': [1, 1], other: [3, 2] });
  assert.deepEqual(count('byEvent'), { pull_request: [2, 1], schedule: [1, 1] });
  assert.equal(t.workflowElapsedMin, 6 + 5 + 2);
  assert.deepEqual(t.jobMinutes, { linux: 6 + 5, windows: 0, macos: 0, 'self-hosted': 2 });
  assert.equal(t.estimatedUsd, round4(11 * 0.006));
  assert.deepEqual(repo.prs.map((p) => [p.pr, p.heavyRuns, p.workflowElapsedMin]), [[7, 1, 6]], 'the PR row holds only the linked run');
  assert.deepEqual(t.attribution, { unlinkedRuns: 2, linkedHeavyRuns: 1, linkedHeavyElapsedMin: 6, unlinkedHeavyRuns: 1, unlinkedHeavyElapsedMin: 5 });
  assert.match(r.json.warnings.join('\n'), /acme\/widgets: 2 pull_request run\(s\) were not linked to a PR/);
  const lines = r.fake.lines();
  assert.ok(!lines.some((l) => l.includes('pulls?state=all')), lines.join('\n'));
  assert.ok(!lines.some((l) => /issues\/\d+\/comments/.test(l)), lines.join('\n'));
});

test('ci-usage: an unlinked run on the same head as a linked push while ready leaves that head out of the count, with a warning, and both runs stay in the totals', () => {
  // failure caught: a false "pushed without redraft" (the unlinked run was the head's first, made while the PR was a draft)
  const early = run(1201, { pull_requests: [], created_at: T('09:45'), run_started_at: T('09:45'), updated_at: plus(T('09:45'), 3) }); // head sha('3'), as the linked run 1003 at 10:30
  const r = usage(world({ runs: [...RUNS, early] }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  const [repo] = r.json.repos;
  const p = repo.prs.find((x) => x.pr === 7);
  assert.deepEqual([p.pushesWhileReady, p.pushedHeads, p.uncheckedHeads], [0, [], 1]);
  assert.deepEqual([repo.totals.pushesWhileReady, repo.totals.missedRedrafts, repo.totals.uncheckedHeads], [0, 0, 1]);
  assert.match(r.json.warnings.join('\n'), /acme\/widgets: 1 head\(s\) pushed while the PR was ready also have a pull_request run GitHub did not link to a PR.* they could not be checked/);
  assert.equal(repo.totals.heavyRuns, 6, 'both runs of the head stay in the totals');
  assert.equal(repo.totals.jobMinutes.linux, 25 + 3);
  assert.equal(repo.totals.workflowElapsedMin, 12 + 10 + 2 + 6 + 2 + 3);
});

test('R3-B4: a PR with more commits than GitHub returned (it caps them at 250, with no cut page) makes the report partial and warns', () => {
  const capped = [{ match: '^api repos/acme/widgets/pulls/7$', stdoutJson: { ...PR7, commits: 251 } }];
  const r = usage(world({ extra: capped }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.repos[0].partial, true);
  assert.match(r.json.warnings.join('\n'), /acme\/widgets: #7: GitHub lists 251 commits for this PR but returned 3 /);
});

test('R1-B7: a run re-run in under a minute still has its jobs read (the first attempt\'s 20 minutes are not lost)', () => {
  const retried = run(2001, { run_attempt: 2, created_at: T('10:30'), run_started_at: T('10:50'), updated_at: plus(T('10:50'), 1 / 3) });
  const jobs = [{ match: '^api repos/acme/widgets/actions/runs/2001/jobs', stdoutJson: { total_count: 2, jobs: [job(T('10:30'), 20), job(T('10:50'), 1 / 3, ['ubuntu-latest'], { run_attempt: 2 })] } }];
  const r = usage(world({ runs: [retried], extra: jobs }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  const repo = r.json.repos[0];
  assert.ok(r.fake.lines().some((l) => l.includes('runs/2001/jobs')));
  assert.equal(Math.round(repo.totals.jobMinutes.linux * 10) / 10, 20.3);
  assert.deepEqual([repo.totals.byClass.rerun.heavyRuns, repo.totals.coverage], [1, 100]);
});

test('R2-B5: a short retry whose jobs could not be read is still a heavy run of unknown cost: coverage drops below 100', () => {
  const retried = run(2001, { run_attempt: 2, created_at: T('10:30'), run_started_at: T('10:50'), updated_at: plus(T('10:50'), 1 / 3) });
  const down = [{ match: '^api repos/acme/widgets/actions/runs/2001/jobs', code: 1, stderr: 'gh: HTTP 502' }];
  const r = usage(world({ runs: [retried], extra: down }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  const repo = r.json.repos[0];
  assert.deepEqual([repo.totals.heavyRuns, repo.totals.coverage, repo.partial], [1, 0, true]);
});

test('R2-B3: a jobs list cut by the page limit makes the report partial', () => {
  const many = Array.from({ length: 100 }, () => job(T('10:30'), 0.01));
  const cut = [{ match: '^api repos/acme/widgets/actions/runs/1003/jobs', stdoutJson: { total_count: 5000, jobs: many } }];
  const r = usage(world({ extra: cut }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.match(r.json.warnings.join('\n'), /run 1003: the jobs were cut after/);
  assert.equal(r.json.repos[0].partial, true);
});

test('R3-B3: one heavy run whose jobs list was cut is not fully read: coverage drops below 100 and the run counts in skipped.jobs', () => {
  const many = Array.from({ length: 100 }, () => job(T('10:30'), 0.01));
  const cut = [{ match: '^api repos/acme/widgets/actions/runs/1003/jobs', stdoutJson: { total_count: 5000, jobs: many } }];
  const r = usage(world({ extra: cut }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  const repo = r.json.repos[0];
  assert.deepEqual([repo.partial, repo.totals.heavyRuns, repo.totals.coverage, repo.skipped.jobs], [true, 5, 80, 1]);
});

test('ci-usage: without --json it prints a plain-text table with the warnings; GitHub unreachable for the first list is exit 3', () => {
  const r = usage(world({ flag: null }), ['--since', '2026-11-05']);
  assertExit(r, 0, r.stderr);
  assert.equal(r.json, null);
  assert.match(r.stdout, /CI usage since 2026-11-05T00:00:00Z in acme\/widgets \(private; classifier v4\)/);
  assert.match(r.stdout, /#7 +2 +1 +1 +1 +1 +4 /);
  assert.match(r.stdout, /Pushed while ready 1 · missed redrafts unknown/);
  assert.match(r.stdout, /Warnings:\n- acme\/widgets: \.claude\/pipeline\.yml could not be read/);
  assert.match(r.stdout, /convert-failed/);
  const down = usage(world().map((e) => (e.match.includes('actions/runs\\?created') ? { match: e.match, code: 1, stderr: 'gh: HTTP 502' } : e)), ['--json', '--since', '2026-11-05']);
  assertExit(down, 3, down.stderr + down.stdout);
});

test('ci-usage: a bad --repo-slug or --max-calls is a usage error', () => {
  assertExit(usage(world(), ['--json', '--repo-slug', 'nope']), 2);
  assertExit(usage(world(), ['--json', '--max-calls', '0']), 2);
  assertExit(usage(world(), ['--json', '--bogus']), 2);
});

test('PR #823 round 1 B3/F3/B5: a head missing from the PR commit list (a force push dropped a catch-up merge), or whose commit predates --since, is not counted as pushed while ready', () => {
  // failure caught: the report naming a head with no commit record (or one whose first run may lie before the period) as a missed redraft; the summary leaves the same heads out
  const without = COMMITS7.filter((c) => c.sha !== sha('3'));
  const dropped = usage(world({ extra: [{ match: '^api repos/acme/widgets/pulls/7/commits', stdoutJson: without }] }), ['--json', '--since', '2026-11-05']);
  const old = COMMITS7.map((c) => (c.sha === sha('3') ? { ...c, commit: { message: 'work', committer: { date: '2026-11-01T08:00:00Z' } } } : c));
  // the PR itself predates --since (a PR created inside the period has no earlier run, so its commit dates prove nothing: PR #823 round 3 B2)
  const olderPr = { match: '^api repos/acme/widgets/pulls/7$', stdoutJson: { ...PR7, created_at: '2026-11-01T07:00:00Z' } };
  const reopened = usage(world({ extra: [olderPr, { match: '^api repos/acme/widgets/pulls/7/commits', stdoutJson: old }] }), ['--json', '--since', '2026-11-05']);
  for (const r of [dropped, reopened]) {
    assertExit(r, 0, r.stderr + r.stdout);
    const [repo] = r.json.repos;
    const p = repo.prs.find((x) => x.pr === 7);
    assert.deepEqual([p.pushesWhileReady, p.pushedHeads, p.uncheckedHeads], [0, [], 1]);
    assert.deepEqual([repo.totals.pushesWhileReady, repo.totals.missedRedrafts, repo.totals.uncheckedHeads], [0, 0, 1]);
    assert.match(r.json.warnings.join('\n'), /1 head\(s\) pushed while the PR was ready .*commit list.*could not be checked/);
  }
});

test('PR #823 round 1 B5: --workflow does not hide an earlier run of another workflow: the head first ran in draft, so the filtered run is no push while ready', () => {
  // failure caught: with --workflow ci the draft-era guards run on the head is gone, the ci run at 10:30 looks like the head's first and is counted as a missed redraft
  const draftEra = run(1301, { name: 'guards', path: '.github/workflows/guards.yml', created_at: T('09:45'), run_started_at: T('09:45'), updated_at: T('09:45', 10) }); // head sha('3'), as the ci run 1003 at 10:30
  const r = usage(world({ runs: [...RUNS, draftEra] }), ['--json', '--since', '2026-11-05', '--workflow', 'ci']);
  assertExit(r, 0, r.stderr + r.stdout);
  const [repo] = r.json.repos;
  assert.deepEqual([repo.totals.pushesWhileReady, repo.totals.missedRedrafts, repo.prs.find((x) => x.pr === 7).pushedHeads], [0, 0, []]);
});

test('PR #823 round 1 B7: a run listed on two pages (a new run pushed it onto the next page) is charged once', () => {
  // failure caught: the same run's job minutes and cost added twice
  const heavy = { id: 5099, name: 'ci', path: '.github/workflows/ci.yml', event: 'push', head_sha: sha('a'), run_attempt: 1, created_at: T('10:00'), run_started_at: T('10:00'), updated_at: plus(T('10:00'), 10) };
  const filler = Array.from({ length: 99 }, (_, i) => ({ ...heavy, id: 5000 + i, updated_at: T('10:00', 5) }));
  const pagesOf = [
    { match: '^api repos/acme/widgets/actions/runs\\?created.*page=1$', stdoutJson: { total_count: 101, workflow_runs: [...filler, heavy] } },
    { match: '^api repos/acme/widgets/actions/runs\\?created.*page=2$', stdoutJson: { total_count: 101, workflow_runs: [heavy, { ...heavy, id: 5100, updated_at: T('10:00', 5) }] } },
    { match: '^api repos/acme/widgets/actions/runs/5099/jobs', stdoutJson: { total_count: 1, jobs: [job(T('10:00'), 10)] } },
  ];
  const r = usage(world({ extra: pagesOf }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  const [repo] = r.json.repos;
  assert.equal(repo.runsListed, 101);
  assert.equal(repo.totals.jobMinutes.linux, 10);
  assert.equal(repo.totals.estimatedUsd, round4(10 * 0.006));
});

test('PR #823 round 1 B9: when the viewer lookup fails, wasted redrafts are not counted (null), not attributed to everyone', () => {
  // failure caught: another person's draft-then-ready cycle reported as the viewer's wasted redraft, with partial false
  const r = usage(world({ extra: [{ match: '^api user', code: 1, stderr: 'gh: HTTP 401' }] }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  const [repo] = r.json.repos;
  assert.deepEqual([repo.totals.wastedRedrafts, repo.prs.find((x) => x.pr === 7).wastedRedrafts], [null, null]);
  assert.match(r.json.warnings.join('\n'), /the viewer login could not be read/);
});

test('PR #823 round 2 B3: an unlinked run from before the PR was created does not hide a push while ready in the report (as in the summary)', () => {
  // failure caught: an old PR's unlinked run on the same SHA, found repository-wide, left the head out of the count
  const before = run(1401, { pull_requests: [], created_at: T('08:30'), run_started_at: T('08:30'), updated_at: plus(T('08:30'), 3) }); // head sha('3'); PR 7 was created at 09:00
  const r = usage(world({ runs: [...RUNS, before] }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  const p = r.json.repos[0].prs.find((x) => x.pr === 7);
  assert.deepEqual([p.pushesWhileReady, p.pushedHeads, p.uncheckedHeads], [1, [sha('3').slice(0, 12)], 0]);
});

test('PR #823 round 2 B5: a failed viewer lookup makes the total wasted redrafts null even when no PR row was read', () => {
  // failure caught: with every PR read skipped (low rate limit) the total stayed 0 while the warning said it was unknown
  const r = usage(world({ remaining: 500, extra: [{ match: '^api user', code: 1, stderr: 'gh: HTTP 401' }] }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  const [repo] = r.json.repos;
  assert.deepEqual([repo.prs.length, repo.totals.wastedRedrafts], [0, null]);
});

test('PR #823 round 4 B1: a PR created in the same second as the oldest run kept from a capped list gets no commit-date proof waived: its later head is unchecked, not a push while ready', () => {
  // failure caught: a run sharing the cutoff second may lie beyond the cut, so the PR's opening run was not read and its head (here at 10:30, > 120 s after creation) was reported as a missed redraft
  const capped = { match: '^api repos/acme/widgets/actions/runs\\?created', stdoutJson: { total_count: 1200, workflow_runs: RUNS } }; // oldest run kept: 1006 at 08:00
  const createdAtCutoff = { match: '^api repos/acme/widgets/pulls/7$', stdoutJson: { ...PR7, created_at: T('08:00') } };
  const undated = COMMITS7.map((c) => (c.sha === sha('3') ? { ...c, commit: { message: 'work' } } : c));
  const r = usage(world({ extra: [capped, createdAtCutoff, { match: '^api repos/acme/widgets/pulls/7/commits', stdoutJson: undated }] }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  const p = r.json.repos[0].prs.find((x) => x.pr === 7);
  assert.deepEqual([p.pushesWhileReady, p.pushedHeads, p.uncheckedHeads], [0, [], 1]);
});

test('#794: runs of an earlier closed PR on a reused branch name, which GitHub now links to the newer PR, are not charged to it: they stay in the totals as unclassified', () => {
  // failure caught: PR #5 closed and PR #9 opened on the same branch, #5's runs carry pull_requests [#9]: #9's row showed the cost and pushes of runs older than #9 itself
  const PR9 = { number: 9, created_at: T('11:00'), draft: true };
  const earlier = run(2001, { head_sha: sha('5'), pull_requests: [{ number: 9 }], created_at: T('09:30'), run_started_at: T('09:30'), updated_at: plus(T('09:30'), 10) }); // an earlier PR #5's run
  const own = run(2002, { head_sha: sha('9'), pull_requests: [{ number: 9 }], created_at: T('11:05'), run_started_at: T('11:05'), updated_at: plus(T('11:05'), 10) });
  const extra = [
    { match: '^api repos/acme/widgets/actions/runs/2001/jobs', stdoutJson: { total_count: 1, jobs: [job(T('09:30'), 10)] } },
    { match: '^api repos/acme/widgets/actions/runs/2002/jobs', stdoutJson: { total_count: 1, jobs: [job(T('11:05'), 10)] } },
    { match: '^api repos/acme/widgets/pulls/9/commits', stdoutJson: [{ sha: sha('5'), parents: [{ sha: 'p' }], committer: { login: 'me' }, commit: { message: 'work' } }, { sha: sha('9'), parents: [{ sha: 'p' }], committer: { login: 'me' }, commit: { message: 'work' } }] },
    { match: '^api repos/acme/widgets/pulls/9$', stdoutJson: PR9 },
    { match: '^api repos/acme/widgets/issues/9/timeline', stdoutJson: [] },
  ];
  const r = usage(world({ runs: [earlier, own], extra }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  const [repo] = r.json.repos;
  const p = repo.prs.find((x) => x.pr === 9);
  assert.equal(p.heavyRuns, 1, 'only the run created after #9 is its own');
  assert.equal(repo.totals.byClass.unclassified.runs, 1, 'the earlier PR\'s run is left unclassified');
  assert.equal(repo.runsListed, 2);
  assert.equal(repo.totals.workflowElapsedMin, 20, 'both runs stay in the repository totals');
  assert.match(r.json.warnings.join('\n'), /1 pull_request run\(s\) were linked by GitHub to a PR opened after them \(a branch name reused by an earlier PR\): left unclassified, not given to that PR/);
});

test('#794 (shared head): the earlier PR\'s run on the same SHA is no evidence for the newer PR: its own run on that head is still the opening suite, not a push', () => {
  // failure caught: with the earlier PR's run kept in the evidence list it became the head's first run, so the newer PR's own run on that head was classed as a push, not its opening
  const PR9 = { number: 9, created_at: T('11:00'), draft: true };
  const earlier = run(2101, { head_sha: sha('9'), pull_requests: [{ number: 9 }], created_at: T('09:30'), run_started_at: T('09:30'), updated_at: plus(T('09:30'), 10) });
  const own = run(2102, { head_sha: sha('9'), pull_requests: [{ number: 9 }], created_at: T('11:01'), run_started_at: T('11:01'), updated_at: plus(T('11:01'), 10) });
  const extra = [
    { match: '^api repos/acme/widgets/actions/runs/2101/jobs', stdoutJson: { total_count: 1, jobs: [job(T('09:30'), 10)] } },
    { match: '^api repos/acme/widgets/actions/runs/2102/jobs', stdoutJson: { total_count: 1, jobs: [job(T('11:01'), 10)] } },
    { match: '^api repos/acme/widgets/pulls/9/commits', stdoutJson: [{ sha: sha('9'), parents: [{ sha: 'p' }], committer: { login: 'me' }, commit: { message: 'work' } }] },
    { match: '^api repos/acme/widgets/pulls/9$', stdoutJson: PR9 },
    { match: '^api repos/acme/widgets/issues/9/timeline', stdoutJson: [] },
  ];
  const r = usage(world({ runs: [earlier, own], extra }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  const byClass = Object.fromEntries(Object.entries(r.json.repos[0].totals.byClass).map(([k, v]) => [k, v.runs]));
  assert.deepEqual(byClass, { opening: 1, unclassified: 1 });
});

test('#794 (no own run left): a PR whose only heavy run predates it gets no row and changes no PR total; the run stays unclassified in the totals', () => {
  // failure caught: the rejected run still chose the PR for analysis, so an empty row was added (totals.prs, catchupsPerPr and wasted redrafts changed by a run that is not the PR's)
  const PR9 = { number: 9, created_at: T('11:00'), draft: false };
  const earlier = run(2201, { head_sha: sha('5'), pull_requests: [{ number: 9 }], created_at: T('09:30'), run_started_at: T('09:30'), updated_at: plus(T('09:30'), 10) });
  const extra = [
    { match: '^api repos/acme/widgets/actions/runs/2201/jobs', stdoutJson: { total_count: 1, jobs: [job(T('09:30'), 10)] } },
    { match: '^api repos/acme/widgets/pulls/9/commits', stdoutJson: [] },
    { match: '^api repos/acme/widgets/pulls/9$', stdoutJson: PR9 },
    { match: '^api repos/acme/widgets/issues/9/timeline', stdoutJson: [ev('convert_to_draft', T('11:10')), ev('ready_for_review', T('11:20'))] },
  ];
  const r = usage(world({ runs: [earlier], extra }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  const [repo] = r.json.repos;
  assert.deepEqual([repo.prs.length, repo.totals.prs, repo.totals.wastedRedrafts], [0, 0, 0]);
  assert.equal(repo.partial, false, 'a PR with no own heavy run is not an unread PR');
  assert.equal(repo.totals.byClass.unclassified.runs, 1);
  assert.equal(repo.totals.workflowElapsedMin, 10);
});

test('#793: a head pushed (and the PR readied) before --since, first seen in the window on a non-push run while the PR is ready, is no push while ready and no missed redraft', () => {
  // failure caught: a reopened/labeled run on an old head was its first run in the window, so the head was reported as pushed while ready and as a missed redraft
  const oldPr = { match: '^api repos/acme/widgets/pulls/7$', stdoutJson: { ...PR7, created_at: '2026-11-01T07:00:00Z' } };
  const timeline = { match: '^api repos/acme/widgets/issues/7/timeline', stdoutJson: [ev('ready_for_review', '2026-11-01T08:00:00Z')] };
  const commits = { match: '^api repos/acme/widgets/pulls/7/commits', stdoutJson: [{ sha: sha('3'), parents: [{ sha: 'p' }], committer: { login: 'me' }, commit: { message: 'work', committer: { date: '2026-11-01T08:30:00Z' } } }] };
  const reopened = run(1501, {}); // head sha('3'), in the window, nowhere near a ready event
  const r = usage(world({ runs: [reopened], extra: [oldPr, timeline, commits] }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  const [repo] = r.json.repos;
  const p = repo.prs.find((x) => x.pr === 7);
  assert.deepEqual([p.pushesWhileReady, p.pushedHeads, p.uncheckedHeads], [0, [], 1]);
  assert.deepEqual([repo.totals.pushesWhileReady, repo.totals.missedRedrafts, repo.totals.uncheckedHeads], [0, 0, 1]);
});

test('#794 (unreadable creation time): a PR whose created_at does not parse is not given any run (it cannot be proven they are its own): unclassified, in the totals, with a warning naming the PR', () => {
  // failure caught: a null created_at made every linked run pass the ownership check, so an earlier PR's cost was charged to the PR with no warning
  const earlier = run(2301, { head_sha: sha('5'), pull_requests: [{ number: 9 }], created_at: T('09:30'), run_started_at: T('09:30'), updated_at: plus(T('09:30'), 10) });
  const extra = [
    { match: '^api repos/acme/widgets/actions/runs/2301/jobs', stdoutJson: { total_count: 1, jobs: [job(T('09:30'), 10)] } },
    { match: '^api repos/acme/widgets/pulls/9/commits', stdoutJson: [] },
    { match: '^api repos/acme/widgets/pulls/9$', stdoutJson: { number: 9, created_at: null, draft: false } },
    { match: '^api repos/acme/widgets/issues/9/timeline', stdoutJson: [] },
  ];
  const r = usage(world({ runs: [earlier], extra }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  const [repo] = r.json.repos;
  assert.equal(repo.prs.length, 0);
  assert.equal(repo.partial, true, 'an unreadable PR makes the report partial');
  assert.match(r.json.warnings.join('\n'), /1 PR\(s\) with heavy runs were not read/);
  assert.equal(repo.totals.byClass.unclassified.runs, 1);
  assert.equal(repo.totals.workflowElapsedMin, 10);
  assert.match(r.json.warnings.join('\n'), /#9: its creation time could not be read: its runs are not given to it \(left unclassified\)/);
});

test('R5-B3: a run linked to two PRs [9, 5] that predates #9 but not #5 is charged to #5, not left unclassified, whatever the link order', () => {
  // failure caught: the run was grouped by its first link only, so with [9, 5] it was dropped as predating #9 and never tried against #5 (and with [5, 9] it was charged to #5): the result depended on link order
  const PR5 = { number: 5, created_at: T('08:00'), draft: false };
  const PR9 = { number: 9, created_at: T('11:00'), draft: false };
  const extra = [
    { match: '^api repos/acme/widgets/actions/runs/3001/jobs', stdoutJson: { total_count: 1, jobs: [job(T('09:30'), 10)] } },
    { match: '^api repos/acme/widgets/pulls/5/commits', stdoutJson: [{ sha: sha('5'), parents: [{ sha: 'p' }], committer: { login: 'me' }, commit: { message: 'work' } }] },
    { match: '^api repos/acme/widgets/pulls/5$', stdoutJson: PR5 },
    { match: '^api repos/acme/widgets/issues/5/timeline', stdoutJson: [] },
    { match: '^api repos/acme/widgets/pulls/9/commits', stdoutJson: [] },
    { match: '^api repos/acme/widgets/pulls/9$', stdoutJson: PR9 },
    { match: '^api repos/acme/widgets/issues/9/timeline', stdoutJson: [] },
  ];
  const seen = [];
  for (const links of [[9, 5], [5, 9]]) {
    const both = run(3001, { head_sha: sha('5'), pull_requests: links.map((number) => ({ number })), created_at: T('09:30'), run_started_at: T('09:30'), updated_at: plus(T('09:30'), 10) });
    const r = usage(world({ runs: [both], extra }), ['--json', '--since', '2026-11-05']);
    assertExit(r, 0, r.stderr + r.stdout);
    const [repo] = r.json.repos;
    assert.deepEqual(repo.prs.map((x) => [x.pr, x.heavyRuns]), [[5, 1]], `links ${links}: only #5 has the run`);
    assert.equal(repo.totals.byClass.unclassified, undefined, `links ${links}: the run is not unclassified`);
    assert.doesNotMatch(r.json.warnings.join('\n'), /opened after them/);
    seen.push(JSON.stringify(repo.totals));
  }
  assert.equal(seen[0], seen[1], 'the totals do not depend on the link order');
});

test('R6-B1: a run linked to [9, 5, 7] that predates #9 but not #5 or #7 is charged to neither (several open PRs on one head), whatever the link order', () => {
  // failure caught: the run went to whichever of #5 and #7 came first in its links, so swapping them changed the PR charged and the timeline it was classified against
  const prAt = (number, at) => ({ number, created_at: at, draft: false });
  const extra = [
    { match: '^api repos/acme/widgets/actions/runs/3101/jobs', stdoutJson: { total_count: 1, jobs: [job(T('09:30'), 10)] } },
    ...[[5, T('08:00')], [7, T('08:30')], [9, T('11:00')]].flatMap(([n, at]) => [
      { match: `^api repos/acme/widgets/pulls/${n}/commits`, stdoutJson: [] },
      { match: `^api repos/acme/widgets/pulls/${n}$`, stdoutJson: prAt(n, at) },
      { match: `^api repos/acme/widgets/issues/${n}/timeline`, stdoutJson: [] },
    ]),
  ];
  const seen = [];
  for (const links of [[9, 5, 7], [9, 7, 5]]) {
    const shared = run(3101, { head_sha: sha('5'), pull_requests: links.map((number) => ({ number })), created_at: T('09:30'), run_started_at: T('09:30'), updated_at: plus(T('09:30'), 10) });
    const r = usage(world({ runs: [shared], extra }), ['--json', '--since', '2026-11-05']);
    assertExit(r, 0, r.stderr + r.stdout);
    const [repo] = r.json.repos;
    assert.deepEqual(repo.prs, [], `links ${links}: no PR is charged the run`);
    assert.equal(repo.totals.byClass.unclassified.runs, 1, `links ${links}: the run is unclassified`);
    assert.match(r.json.warnings.join('\n'), /1 pull_request run\(s\) are linked by GitHub to several PRs that existed when they started \(several open PRs on one head\): left unclassified, not given to any PR/);
    assert.doesNotMatch(r.json.warnings.join('\n'), /opened after them/);
    seen.push(JSON.stringify(repo.totals));
  }
  assert.equal(seen[0], seen[1], 'the totals do not depend on the link order');
});

test('R7-B1: a run shared by #7 and another PR, earlier on the head than the ready-time run, leaves that head out of the count (not a push while ready)', () => {
  // failure caught: the shared run (charged to neither PR) was no first-run evidence, so the later ready-time run on the head looked like its first run and was reported as a push made without redrafting
  const shared = run(3201, { head_sha: sha('3'), pull_requests: [{ number: 7 }, { number: 8 }], created_at: T('09:45'), run_started_at: T('09:45'), updated_at: plus(T('09:45'), 10) });
  const extra = [
    { match: '^api repos/acme/widgets/actions/runs/3201/jobs', stdoutJson: { total_count: 1, jobs: [job(T('09:45'), 10)] } },
    { match: '^api repos/acme/widgets/pulls/8/commits', stdoutJson: [] },
    { match: '^api repos/acme/widgets/pulls/8$', stdoutJson: { number: 8, created_at: T('08:00'), draft: false } },
    { match: '^api repos/acme/widgets/issues/8/timeline', stdoutJson: [] },
  ];
  const r = usage(world({ runs: [...RUNS, shared], extra }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  const [repo] = r.json.repos;
  const p = repo.prs.find((x) => x.pr === 7);
  assert.deepEqual([p.pushesWhileReady, p.pushedHeads, p.uncheckedHeads], [0, [], 1]);
  assert.equal(repo.totals.pushesWhileReady, 0);
});

test('#1125: a run shared by #7 and #8 that started after #7\'s own run on the head does not hide the push that own run proves', () => {
  // failure caught: recording only the SHA of the shared run turned a confirmed push while ready (#7\'s own run on the head at 10:30) into an unchecked head because another workflow joined it at 10:40 linked to both PRs
  const shared = run(3501, { head_sha: sha('3'), pull_requests: [{ number: 7 }, { number: 8 }], created_at: T('10:40'), run_started_at: T('10:40'), updated_at: plus(T('10:40'), 10) });
  const extra = [
    { match: '^api repos/acme/widgets/actions/runs/3501/jobs', stdoutJson: { total_count: 1, jobs: [job(T('10:40'), 10)] } },
    { match: '^api repos/acme/widgets/pulls/8/commits', stdoutJson: [] },
    { match: '^api repos/acme/widgets/pulls/8$', stdoutJson: { number: 8, created_at: T('08:00'), draft: false } },
    { match: '^api repos/acme/widgets/issues/8/timeline', stdoutJson: [] },
  ];
  const r = usage(world({ runs: [...RUNS, shared], extra }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  const [repo] = r.json.repos;
  const p = repo.prs.find((x) => x.pr === 7);
  assert.deepEqual([p.pushesWhileReady, p.pushedHeads, p.uncheckedHeads], [1, [sha('3').slice(0, 12)], 0]);
});

test('R8-B1: a short draft-time run shared by #7 and #8, with #8 never read (no heavy run), still leaves its head out of the count', () => {
  // failure caught: a run linked to a PR that was never read (#8 has no heavy run) was skipped before its head was recorded for #7, so a later ready-time run on that head was reported as a push made without redrafting
  const shared = run(3301, { head_sha: sha('3'), pull_requests: [{ number: 7 }, { number: 8 }], created_at: T('09:45'), run_started_at: T('09:45'), updated_at: plus(T('09:45'), 0.5) });
  const r = usage(world({ runs: [...RUNS, shared] }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  const [repo] = r.json.repos;
  const p = repo.prs.find((x) => x.pr === 7);
  assert.deepEqual([p.pushesWhileReady, p.pushedHeads, p.uncheckedHeads], [0, [], 1]);
  assert.equal(repo.totals.pushesWhileReady, 0);
});

test('R1-B1: a head pushed during #7\'s draft interval whose only run is shared by #7 and #8 is evidence of work: the redraft is not wasted', () => {
  // failure caught: the shared run (charged to neither PR) was dropped from the run evidence of wastedRedrafts, so the 11:00-12:00 draft-to-ready cycle was reported as wasted though a new head ran in it
  const shared = run(3401, { head_sha: sha('d'), pull_requests: [{ number: 7 }, { number: 8 }], created_at: T('11:30'), run_started_at: T('11:30'), updated_at: plus(T('11:30'), 10) });
  const extra = [
    { match: '^api repos/acme/widgets/actions/runs/3401/jobs', stdoutJson: { total_count: 1, jobs: [job(T('11:30'), 10)] } },
    { match: '^api repos/acme/widgets/pulls/8/commits', stdoutJson: [] },
    { match: '^api repos/acme/widgets/pulls/8$', stdoutJson: { number: 8, created_at: T('08:00'), draft: false } },
    { match: '^api repos/acme/widgets/issues/8/timeline', stdoutJson: [] },
  ];
  const r = usage(world({ runs: [...RUNS, shared], extra }), ['--json', '--since', '2026-11-05']);
  assertExit(r, 0, r.stderr + r.stdout);
  const [repo] = r.json.repos;
  assert.equal(repo.prs.find((x) => x.pr === 7).wastedRedrafts, 0);
  assert.equal(repo.totals.wastedRedrafts, 0);
});
