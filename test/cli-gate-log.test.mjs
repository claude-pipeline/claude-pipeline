// summary and agent-log: the PR summary comment + log line, and the queue/publish flow for the agent log (the publish command itself is
// covered against a real origin in agent-log-publish.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTmpRepo } from './helpers/tmprepo.mjs';
import { createFakeGh, pipelineYml } from './helpers/fakegh-env.mjs';
import { cli, PR, AGENT_LOG, ME, REPO } from './helpers/gate-env.mjs';
import { addRound, emptyState, saveState } from '../pipeline/lib/state.mjs';
import { MARKERS } from '../pipeline/lib/render.mjs';
import { applyCheckpoint, decodeRecord, emptyRecord, encodeRecord } from '../pipeline/lib/run-record.mjs';
import { assertExit } from './helpers/assert-exit.mjs';
import { run as summaryRun } from '../pipeline/commands/summary.mjs';
import { UnavailableError } from '../pipeline/lib/cli.mjs';

// ---- summary --------------------------------------------------------------------------------------

function summaryState() {
  let s = emptyState({ repo: 'acme/widgets', pr: PR, branch: 'agent/feature', risk: 'medium' });
  s = addRound(s, {
    n: 1, fromHead: 'a', toHead: 'b', contentHashAtToHead: 'h1',
    items: [
      {
        id: 'F1', bucket: 'BLOCKING', category: 'bug', title: 'Null deref', file: 'src/a.js', line: 3, fingerprint: 'fp1', codexReasoning: 'can be null',
        judge: { decision: 'REJECT', confidence: 'low', reason: 'looks fine' }, arbiter: { ruling: 'ACCEPT', confidence: 'high', reasoning: 'it can be null' },
        final: { decision: 'ACCEPT', by: 'arbiter', needsHuman: false, reason: 'it can be null' }, implemented: true,
      },
      {
        id: 'F2', bucket: 'SUGGESTION', title: 'Rename x', fingerprint: 'fp2', judge: { decision: 'FOLLOW-UP', confidence: 'high', reason: 'later' },
        final: { decision: 'FOLLOW-UP', by: 'judge', needsHuman: false, reason: 'later' },
        followupIssue: { number: 99, url: 'https://github.com/acme/widgets/issues/99', title: 'Rename x' },
      },
    ],
  });
  return addRound(s, { n: 2, fromHead: 'b', toHead: 'c', contentHashAtToHead: 'h2', items: [] });
}

const summaryGh = (existing = [], extra = []) => createFakeGh([
  ...extra,
  { match: '^pr view 12 --json title', stdoutJson: { title: 'Add widget' } },
  ME, REPO,
  { match: '^api repos/acme/widgets/issues/12/comments --paginate', stdoutJson: existing },
  { match: '^api -X POST repos/acme/widgets/issues/12/comments', stdoutJson: { id: 5, html_url: 'https://github.com/acme/widgets/pull/12#issuecomment-5' } },
  { match: '^api -X PATCH repos/acme/widgets/issues/comments/9', stdoutJson: { id: 9, html_url: 'https://github.com/acme/widgets/pull/12#issuecomment-9' } },
]);

test('summary: upserts the marker comment from the state and prints the agent-log line', () => {
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', pipelineYml());
  repo.write('.gitignore', '.review/\n');
  repo.commit('init');
  saveState(repo.dir, summaryState());
  repo.write('.review/round-1/model-proof.json', JSON.stringify({ ok: true, transcript: '/t/agent-1.jsonl', models: { 'claude-fable-5-1': 4 }, efforts: { high: 4 } }));
  repo.write('.review/round-2/model-proof.json', JSON.stringify({ ok: false, transcript: '/t/bad.jsonl', models: { 'claude-opus': 1 } }));
  const fake = summaryGh();

  const r = cli(['summary', '--pr', String(PR), '--outcome', 'merged', '--built', 'A widget.'], { dir: repo.dir, fake });
  assertExit(r, 0);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.url, 'https://github.com/acme/widgets/pull/12#issuecomment-5');
  assert.match(r.json.agentLogLine, /^- \d{4}-\d{2}-\d{2} · #12 · Add widget · risk medium · rounds 2 · arbiter 1 · merged$/);
  assert.equal(r.json.agentLogLine.split(' · ')[0].slice(2), new Date().toISOString().slice(0, 10));
  assert.equal(r.json.pendingLogLine, r.json.agentLogLine.replace(/merged$/, 'merged — prod smoke pending'), 'a merged run also prints the line agent-log close resolves');

  const post = fake.calls().find((c) => c.argv.includes('POST'));
  const body = JSON.parse(post.stdin).body;
  assert.ok(body.startsWith(MARKERS.summary));
  assert.match(body, /Null deref/);
  assert.match(body, /A widget\./);
  assert.match(body, /Fable proof: \/t\/agent-1\.jsonl, models claude-fable-5-1×4, effort high/);
  assert.doesNotMatch(body, /bad\.jsonl/, 'a failed proof adds nothing');
  assert.match(body, /\[Rename x\]\(https:\/\/github\.com\/acme\/widgets\/issues\/99\)/);
  assert.match(body, /\*\*merged\*\*/);
});

// Failure caught: a summary posted after the PR's commits are already inside the base ref (a merge-commit merge) replaced the real "Tests added" line with zeros.
test('summary: the Tests added line is left out when the diff against the base ref is empty, and present when a line changed', () => {
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', pipelineYml());
  repo.write('.gitignore', '.review/\n');
  repo.commit('init');
  saveState(repo.dir, summaryState());

  const empty = summaryGh();
  const none = cli(['summary', '--pr', String(PR), '--outcome', 'merged'], { dir: repo.dir, fake: empty });
  assertExit(none, 0, none.stderr + none.stdout);
  assert.equal(none.json.testsAdded, undefined, 'HEAD is the base ref: nothing changed, no line of zeros');
  assert.doesNotMatch(JSON.parse(empty.calls().find((c) => c.argv.includes('POST')).stdin).body, /Tests added/);

  repo.branch('feat/x');
  repo.write('src/a.js', 'export const a = 1;\n');
  repo.commit('add a');
  const changed = summaryGh();
  const some = cli(['summary', '--pr', String(PR), '--outcome', 'merged'], { dir: repo.dir, fake: changed });
  assertExit(some, 0, some.stderr + some.stdout);
  assert.match(some.json.testsAdded, /^Tests added: 0 files, 0 cases; changed source lines : test lines = 1 : 0$/);
  assert.match(JSON.parse(changed.calls().find((c) => c.argv.includes('POST')).stdin).body, /Tests added: 0 files, 0 cases; changed source lines : test lines = 1 : 0/);
});

// Failure caught: a PR stacked on another PR's branch reported the files and lines of both PRs in its Tests added line, because the diff was measured against the default branch, not the PR's own base.
test('summary: the Tests added line is measured against the PR base branch (a stacked PR), falling back to the default branch when that ref is missing', () => {
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', pipelineYml());
  repo.write('.gitignore', '.review/\n');
  repo.commit('init');
  saveState(repo.dir, summaryState());
  repo.branch('feat/parent');
  repo.write('src/parent.js', 'export const p = 1;\nexport const q = 2;\nexport const r = 3;\n');
  repo.commit('parent work');
  repo.branch('feat/child');
  repo.write('src/child.js', 'export const c = 1;\n');
  repo.commit('child work');
  const ghFor = (baseRefName) => createFakeGh([
    { match: '^pr view 12 --json title', stdoutJson: { title: 'Add widget', baseRefName } },
    ME, REPO,
    { match: '^api repos/acme/widgets/issues/12/comments --paginate', stdoutJson: [] },
    { match: '^api -X POST repos/acme/widgets/issues/12/comments', stdoutJson: { id: 5, html_url: 'https://github.com/acme/widgets/pull/12#issuecomment-5' } },
  ]);

  const stacked = cli(['summary', '--pr', String(PR), '--outcome', 'merged'], { dir: repo.dir, fake: ghFor('feat/parent') });
  assertExit(stacked, 0, stacked.stderr + stacked.stdout);
  assert.match(stacked.json.testsAdded, /source lines : test lines = 1 : 0$/, 'only the child PR own line');

  const missing = cli(['summary', '--pr', String(PR), '--outcome', 'merged'], { dir: repo.dir, fake: ghFor('gone/branch') });
  assertExit(missing, 0, missing.stderr + missing.stdout);
  assert.match(missing.json.testsAdded, /source lines : test lines = 4 : 0$/, 'no such base ref: the default branch');
});

test('summary: the agent-log line ends with the weekly Codex figure (7 days, every repo); codexUsage is in the JSON; the pending line carries it too', () => {
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', pipelineYml());
  repo.write('.gitignore', '.review/\n');
  repo.commit('init');
  saveState(repo.dir, summaryState());
  const ledger = join(mkdtempSync(join(tmpdir(), 'cp-usage-')), 'codex-usage.jsonl');
  const ago = (days) => new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();
  const entry = (days, effort, over = {}) => JSON.stringify({ v: 1, ts: ago(days), repo: 'acme/other', pr: 3, round: 1, effort, model: 'm', ok: true, ...over });
  const env = { PIPELINE_CODEX_USAGE_FILE: ledger };
  const run = () => cli(['summary', '--pr', String(PR), '--outcome', 'merged'], { dir: repo.dir, fake: summaryGh(), env });

  const none = run();
  assertExit(none, 0);
  assert.match(none.json.agentLogLine, /· merged$/, 'no ledger, no figure');
  assert.deepEqual(none.json.codexUsage, { runs: 0, high: 0, xhigh: 0, failed: 0 });

  writeFileSync(ledger, `${[entry(8, 'high'), entry(1, 'high'), entry(2, 'high', { ok: false }), entry(3, 'medium')].join('\n')}\nnot json\n`);
  const some = run();
  assertExit(some, 0);
  assert.match(some.json.agentLogLine, / · merged · Codex 7d: 3 runs \(2 high\)$/, 'the 8-day-old run and the bad line are not counted; no xhigh text when none');
  assert.deepEqual(some.json.codexUsage, { runs: 3, high: 2, xhigh: 0, failed: 1 });
  assert.equal(some.json.pendingLogLine, some.json.agentLogLine.replace(' · merged · Codex', ' · merged — prod smoke pending · Codex'));

  writeFileSync(ledger, `${[entry(1, 'high'), entry(1, 'xhigh'), entry(1, 'xhigh')].join('\n')}\n`);
  const x = run();
  assert.match(x.json.agentLogLine, / · merged · Codex 7d: 3 runs \(1 high, 2 xhigh\)$/);
  assert.deepEqual(x.json.codexUsage, { runs: 3, high: 1, xhigh: 2, failed: 0 });
  rmSync(join(ledger, '..'), { recursive: true, force: true });
});

test('summary: edits the existing summary comment in place (marker + same author) and needs a review state', () => {
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', pipelineYml());
  repo.write('.gitignore', '.review/\n');
  repo.commit('init');
  const fake = summaryGh([{ id: 9, body: `${MARKERS.summary}\nold`, user: { login: 'me' } }]);
  const none = cli(['summary', '--pr', String(PR), '--outcome', 'merged'], { dir: repo.dir, fake });
  assertExit(none, 2, 'no state to render from');
  assert.equal(fake.calls().length, 0, 'and nothing was posted');

  saveState(repo.dir, summaryState());
  const r = cli(['summary', '--pr', String(PR), '--outcome', 'merged'], { dir: repo.dir, fake });
  assertExit(r, 0);
  assert.equal(r.json.action, 'updated');
  assert.ok(fake.lines().some((l) => l.startsWith('api -X PATCH repos/acme/widgets/issues/comments/9')));
  assert.ok(!fake.lines().some((l) => l.includes('-X POST')));
  assertExit(cli(['summary', '--pr', String(PR)], { dir: repo.dir, fake }), 2, '--outcome is required');
});

// The two early-stop paths (verify red 3x, Codex out in round 1) have no state.json; they still need a comment and a log line.
test('summary: --outcome blocked / awaiting-review render without state.json (empty rounds, verify failure named) and print the agent-log line', () => {
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', pipelineYml());
  repo.write('.gitignore', '.review/\n.verify/\n');
  repo.commit('init');
  repo.write('.verify/report.json', JSON.stringify({ version: 1, mode: 'full', ok: false, steps: [{ name: 'install', status: 'pass' }, { name: 'lint', status: 'fail' }, { name: 'unit', status: 'not-run' }] }));

  const fake = summaryGh();
  const blocked = cli(['summary', '--pr', String(PR), '--outcome', 'blocked'], { dir: repo.dir, fake });
  assertExit(blocked, 0);
  assert.match(blocked.json.agentLogLine, /^- \d{4}-\d{2}-\d{2} · #12 · Add widget · risk unknown · rounds 0 · arbiter 0 · blocked$/);
  assert.equal('pendingLogLine' in blocked.json, false, 'only a merged run has a pending line');
  const body = JSON.parse(fake.calls().find((c) => c.argv.includes('POST')).stdin).body;
  assert.ok(body.startsWith(MARKERS.summary));
  assert.match(body, /\*\*blocked — verify failed at step lint \(full\)\*\*/);
  assert.match(body, /### Suggestions implemented\n\n_None_/);

  const fake2 = summaryGh();
  const awaiting = cli(['summary', '--pr', String(PR), '--outcome', 'awaiting-review', '--built', 'A widget.'], { dir: repo.dir, fake: fake2 });
  assertExit(awaiting, 0);
  assert.match(awaiting.json.agentLogLine, /· rounds 0 · arbiter 0 · awaiting-review$/);
  const body2 = JSON.parse(fake2.calls().find((c) => c.argv.includes('POST')).stdin).body;
  assert.match(body2, /\*\*awaiting-review\*\*/, 'only a blocked outcome gets the verify detail');
  assert.match(body2, /A widget\./);
});

test('summary: blocked without a verify report still renders; every other outcome without state stays exit 2', () => {
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', pipelineYml());
  repo.write('.gitignore', '.review/\n');
  repo.commit('init');
  const fake = summaryGh();
  const r = cli(['summary', '--pr', String(PR), '--outcome', 'blocked'], { dir: repo.dir, fake });
  assertExit(r, 0);
  assert.match(JSON.parse(fake.calls().find((c) => c.argv.includes('POST')).stdin).body, /\*\*blocked\*\*/);
  for (const outcome of ['merged', 'needs-human', 'reverted']) {
    const none = cli(['summary', '--pr', String(PR), '--outcome', outcome], { dir: repo.dir, fake: summaryGh() });
    assertExit(none, 2, outcome);
    assert.match(none.json.message, /only --outcome blocked\|awaiting-review/);
  }
});

test('summary: an unreachable GitHub is exit 3', () => {
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', pipelineYml());
  repo.write('.gitignore', '.review/\n');
  repo.commit('init');
  saveState(repo.dir, summaryState());
  const r = cli(['summary', '--pr', String(PR), '--outcome', 'merged'], { dir: repo.dir, fake: createFakeGh([{ match: '.', code: 1, stderr: 'HTTP 401' }]) });
  assertExit(r, 3);
});

// ---- summary: outcomes, options and exit codes ----------------------------------------------------
// In process. No owner push exists any more: the output has no `notify` field and nothing is sent anywhere.

function pushRepo(state = summaryState()) {
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', pipelineYml());
  repo.write('.gitignore', '.review/\n');
  repo.commit('init');
  if (state) saveState(repo.dir, state);
  return repo;
}

async function summaryIn(repo, args, { fake = summaryGh() } = {}) {
  const stderr = [];
  const orig = process.stderr.write;
  process.stderr.write = (c, ...rest) => { stderr.push(String(c)); return true; };
  try {
    const argv = ['--pr', String(PR), ...args];
    const ctx = { cwd: repo.dir, env: { ...process.env, ...fake.env } };
    let res;
    let error;
    try {
      res = await summaryRun(argv, ctx);
    } catch (err) {
      error = err;
    }
    return { res, error, fake, stderr: stderr.join('') };
  } finally {
    process.stderr.write = orig;
  }
}

test('summary: every outcome word posts the comment and logs a line, with no notify field and no stderr warning', async () => {
  const stateless = ['blocked', 'awaiting-review', 'stopped', 'closed', 'merged-externally'];
  for (const outcome of ['awaiting-owner-merge', 'needs-human', 'merged', 'progressing', ...stateless]) {
    const t = await summaryIn(pushRepo(stateless.includes(outcome) ? null : summaryState()), ['--outcome', outcome]);
    assert.equal(t.error, undefined, outcome);
    assert.equal(t.res.exitCode, 0, outcome);
    assert.equal(t.res.output.ok, true, outcome);
    assert.match(t.res.output.agentLogLine, new RegExp(`· ${outcome}$`), outcome);
    assert.equal('notify' in t.res.output, false, `${outcome}: no notify field`);
    assert.equal(t.stderr, '', `${outcome}: nothing on stderr`);
  }
});

test('summary: --action and --cause are gone (only the retired ship skill passed them): a usage error, nothing posted', async () => {
  const repo = pushRepo(null);
  assert.equal((await summaryIn(repo, ['--outcome', 'stopped'])).res.exitCode, 0, 'control: the same call without them works');
  for (const flag of [['--action', 'Close the pause issue'], ['--cause', 'final-gate:labels']]) {
    const t = await summaryIn(repo, ['--outcome', 'stopped', ...flag]);
    assert.equal(t.res, undefined, `${flag[0]} must not be accepted`);
    assert.match(t.error.message, new RegExp(flag[0]));
  }
});

test('summary: `stopped`, `closed` and `merged-externally` work with no review state', async () => {
  for (const outcome of ['stopped', 'closed', 'merged-externally']) {
    const t = await summaryIn(pushRepo(null), ['--outcome', outcome]);
    assert.equal(t.error, undefined, outcome);
    assert.equal(t.res.exitCode, 0, outcome);
    assert.match(t.res.output.agentLogLine, new RegExp(`· rounds 0 · arbiter 0 · ${outcome}$`));
  }
  // other outcomes without state are still a usage error
  const none = await summaryIn(pushRepo(null), ['--outcome', 'needs-human']);
  assert.match(none.error.message, /only --outcome blocked\|awaiting-review\|stopped\|closed\|merged-externally/);
});

test('summary: the PR lookup failing is the unavailable-GitHub error (exit 3)', async () => {
  const fake = createFakeGh([{ match: '^pr view 12 --json title', code: 1, stderr: 'HTTP 502' }]);
  const t = await summaryIn(pushRepo(), ['--outcome', 'awaiting-owner-merge'], { fake });
  assert.ok(t.error instanceof UnavailableError);
});

test('summary: the comment upsert failing is the unavailable-GitHub error (exit 3)', async () => {
  const fake = createFakeGh([
    { match: '^pr view 12 --json title', stdoutJson: { title: 'Add widget' } },
    ME, REPO,
    { match: '^api repos/acme/widgets/issues/12/comments --paginate', stdoutJson: [] },
    { match: '^api -X POST repos/acme/widgets/issues/12/comments', code: 1, stderr: 'HTTP 502' },
  ]);
  const t = await summaryIn(pushRepo(), ['--outcome', 'needs-human'], { fake });
  assert.ok(t.error instanceof UnavailableError);
});

// ---- agent-log ------------------------------------------------------------------------------------

function logRepo() {
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', pipelineYml());
  repo.write('.gitignore', '.review/\n');
  repo.write('README.md', '# demo\n');
  repo.commit('init');
  repo.branch('agent/feature');
  const fake = createFakeGh([]);
  const q = (line) => cli(['agent-log', 'queue', '--line', line], { dir: repo.dir, fake });
  const queueFile = () => join(repo.dir, '.git', 'claude-pipeline', 'agent-log-queue.jsonl');
  return { repo, fake, q, queueFile };
}

test('agent-log queue: appends {line, at} to the queue file under the git common dir', () => {
  const t = logRepo();
  const a = t.q('- 2026-09-30 · #10 · first · risk low · rounds 1 · arbiter 0 · merged');
  assertExit(a, 0);
  assert.equal(a.json.queued, 1);
  assert.equal(t.q('- second').json.queued, 2);
  const entries = readFileSync(t.queueFile(), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(entries.map((e) => e.line), ['- 2026-09-30 · #10 · first · risk low · rounds 1 · arbiter 0 · merged', '- second']);
  assert.ok(entries.every((e) => Number.isFinite(Date.parse(e.at))));
  assert.equal(a.json.file, t.queueFile());
});

test('agent-log queue: queueing the same line twice leaves one entry; an old entry marked "staged" is just a queued line', () => {
  const t = logRepo();
  assert.equal(t.q('- same line').json.queued, 1);
  assert.equal(t.q('- same line').json.queued, 1);
  assert.equal(t.q('- another').json.queued, 2);
  writeFileSync(t.queueFile(), `${JSON.stringify({ line: '- old staged', at: '2026-10-12T00:00:00.000Z', staged: { pr: 9, at: '2026-10-12T01:00:00.000Z' } })}\n`);
  assert.equal(t.q('- old staged').json.queued, 1, 'not added a second time');
  assert.equal(t.q('- next').json.queued, 2);
});

test('agent-log queue: a missing, empty or multi-line --line is a usage error and queues nothing', () => {
  const t = logRepo();
  assertExit(cli(['agent-log', 'queue'], { dir: t.repo.dir, fake: t.fake }), 2);
  assertExit(t.q(''), 2);
  assertExit(t.q('- a\n- forged'), 2);
  assertExit(cli(['agent-log'], { dir: t.repo.dir, fake: t.fake }), 2);
  assertExit(cli(['agent-log', 'flush'], { dir: t.repo.dir, fake: t.fake }), 2);
  assert.equal(existsSync(t.queueFile()), false);
});

// A real origin: lines leave the queue once the log branch (or main's legacy copy of the log) contains them.
function logRepoWithOrigin() {
  const t = logRepo();
  const bare = mkdtempSync(join(tmpdir(), 'cp-log-origin-'));
  t.repo.git(['init', '--bare', '-q', '-b', 'main', bare]);
  t.repo.git(['remote', 'add', 'origin', bare]);
  t.repo.git(['push', '-q', 'origin', 'main']);
  t.bare = bare;
  t.queued = () => (existsSync(t.queueFile()) ? readFileSync(t.queueFile(), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  t.publish = (...args) => cli(['agent-log', 'publish', ...args], { dir: t.repo.dir, fake: t.fake });
  return t;
}

test('agent-log: lines leave the queue only once the log branch or main\'s copy contains them (queue and publish both prune)', () => {
  const t = logRepoWithOrigin();
  try {
    t.q('- landed on main');
    t.q('- still waiting');
    assert.equal(t.queued().length, 2);
    // a legacy PR merged: main on origin gets the first line
    t.repo.git(['checkout', '-q', 'main']);
    t.repo.write(AGENT_LOG, '# Agent log\n\n- landed on main\n');
    t.repo.commit('log landed');
    t.repo.git(['push', '-q', 'origin', 'main']);
    t.repo.git(['checkout', '-q', 'agent/feature']);
    const q = t.q('- fresh');
    assertExit(q, 0);
    assert.deepEqual(t.queued().map((e) => e.line), ['- still waiting', '- fresh'], 'the landed line left the queue on the next queue call');
    assert.equal(q.json.queued, 2);
    // publish prunes too (it fetches origin first): land the second line on main, forget the cached ref, publish.
    t.repo.git(['checkout', '-q', 'main']);
    t.repo.write(AGENT_LOG, '# Agent log\n\n- landed on main\n- still waiting\n');
    t.repo.commit('more landed');
    t.repo.git(['push', '-q', 'origin', 'main']);
    t.repo.git(['update-ref', '-d', 'refs/remotes/origin/main']);
    t.repo.git(['checkout', '-q', 'agent/feature']);
    const p = t.publish('--line', '- pr12');
    assertExit(p, 0);
    assert.equal(p.json.dropped, 1);
    assert.deepEqual(p.json.lines, ['- fresh', '- pr12']);
    assert.deepEqual(t.queued(), []);
    // and a line on the log branch is dropped the same way when queued again
    assert.equal(t.q('- pr12').json.queued, 0);
  } finally {
    rmSync(t.bare, { recursive: true, force: true });
  }
});

test('agent-log publish: an agent_log path outside the repo is refused', () => {
  const t = logRepo();
  const escape = createTmpRepo();
  escape.write('.claude/pipeline.yml', `${pipelineYml()}agent_log: ../outside.md\n`);
  escape.commit('init');
  const r = cli(['agent-log', 'stage', '--pr', '12', '--line', '- x'], { dir: escape.dir, fake: t.fake });
  assertExit(r, 2);
  assert.match(r.json.message, /inside the repo/);
});

test('agent-log: the queue is shared across worktrees of one repo (lines queued in one are published from another)', () => {
  const t = logRepoWithOrigin();
  const other = mkdtempSync(join(tmpdir(), 'cp-wt-'));
  try {
    t.repo.git(['worktree', 'add', '-q', '-b', 'agent/second', join(other, 'wt')]);
    const wt = join(other, 'wt');
    assertExit(cli(['agent-log', 'queue', '--line', '- from the second worktree'], { dir: wt, fake: t.fake }), 0);
    const r = t.publish('--line', '- from the first');
    assertExit(r, 0);
    assert.deepEqual(r.json.lines, ['- from the second worktree', '- from the first']);
  } finally {
    rmSync(other, { recursive: true, force: true });
    rmSync(t.bare, { recursive: true, force: true });
  }
});

test('agent-log publish: needs no GitHub, no clean tree and no PR branch (default branch, detached HEAD and a dirty tree all work); stage only asks about its own PR', () => {
  const t = logRepoWithOrigin();
  try {
    t.fake.setScript([{ match: '.', code: 1, stderr: 'HTTP 401' }]); // any gh call would fail
    t.repo.write('README.md', '# dirty\n');
    t.repo.git(['checkout', '-q', 'main']);
    assertExit(t.publish('--line', '- on main'), 0);
    t.repo.git(['checkout', '-q', '--detach']);
    assert.deepEqual(t.fake.lines(), [], 'plain publish never called GitHub');
    // stage --pr N holds its line until PR 12 merges, so it asks GitHub about that PR (and only that)
    assertExit(cli(['agent-log', 'stage', '--pr', '12', '--line', '- detached'], { dir: t.repo.dir, fake: t.fake }), 0);
    assert.ok(t.fake.lines().every((l) => l.startsWith('pr view 12 ')), t.fake.lines().join('\n'));
    assert.equal(t.repo.git(['status', '--porcelain']).trim(), 'M README.md');
  } finally {
    rmSync(t.bare, { recursive: true, force: true });
  }
});

// ---- summary and the run record ---------------------------------------------------------------------

test('summary: keeps the run record a checkpoint wrote (tasks survive), records how the run ended, edits the one comment', (t) => {
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', pipelineYml());
  repo.write('.gitignore', '.review/\n');
  repo.commit('init');
  saveState(repo.dir, summaryState());
  const rec = applyCheckpoint(emptyRecord({ repo: 'acme/widgets', pr: PR, branch: 'agent/feature', baseRef: 'main' }), {
    step: 'gate', tasks: [{ id: 'T1', title: 'one', spec: 's', done: true }],
  }, { host: 'mac', now: 0 });
  const fake = createFakeGh([
    { match: '^pr view 12 --json', stdoutJson: { title: 'Add widget', headRefName: 'agent/feature', baseRefName: 'main', headRefOid: 'e'.repeat(40) } },
    ME, REPO,
    { match: '^api repos/acme/widgets/issues/12/comments --paginate', stdoutJson: [{ id: 9, user: { login: 'me' }, body: `${MARKERS.summary}\n\n${encodeRecord(rec)}` }] },
    { match: '^api -X PATCH repos/acme/widgets/issues/comments/9', stdoutJson: { id: 9, html_url: 'https://github.com/acme/widgets/pull/12#issuecomment-9' } },
  ]);
  withOrigin(t, repo); // the line is published with the comment: with nowhere to push, that would be a warning
  const r = cli(['summary', '--pr', String(PR), '--outcome', 'awaiting-owner-merge'], { dir: repo.dir, fake });
  assertExit(r, 0);
  assert.deepEqual([r.json.action, r.json.step, r.json.warnings], ['updated', 'awaiting-owner-merge', []]);
  assert.match(r.json.agentLogLine, /awaiting-owner-merge$/);
  const body = JSON.parse(fake.calls().find((c) => c.argv.includes('PATCH')).stdin).body;
  const decoded = decodeRecord(body);
  assert.equal(decoded.status, 'ok');
  assert.deepEqual(decoded.record.tasks, rec.tasks);
  assert.deepEqual([decoded.record.outcome, decoded.record.head, decoded.record.agentLogLine], ['awaiting-owner-merge', 'e'.repeat(40), r.json.agentLogLine]);
  assert.match(body, /### Outcome/);
  assert.ok(!fake.lines().some((l) => l.includes('-X POST')));
});

// A bare origin holding main, so the log branch has somewhere to go.
function withOrigin(t, repo) {
  const bare = mkdtempSync(join(tmpdir(), 'cp-summary-origin-'));
  t.after(() => rmSync(bare, { recursive: true, force: true, maxRetries: 3 }));
  repo.git(['init', '--bare', '-q', '-b', 'main', bare]);
  repo.git(['remote', 'add', 'origin', bare]);
  repo.git(['push', '-q', 'origin', 'main']);
  return bare;
}

// Failures caught: a stop needs a second command to log itself (or the line is doubled when that command is still run); a failed push turns a posted comment into a failed summary
// or loses the line; a merged run logs "merged" before its caller chose between that line and the pending one.
test('summary: publishes its own agent-log line once; a failed push keeps it queued and exit 0; merged and --no-publish publish nothing', (t) => {
  const repo = pushRepo();
  const bare = withOrigin(t, repo);
  const queueFile = join(repo.dir, '.git', 'claude-pipeline', 'agent-log-queue.jsonl');
  const fake = summaryGh();
  const summary = (...args) => cli(['summary', '--pr', String(PR), ...args], { dir: repo.dir, fake });
  const logged = () => repo.git(['--git-dir', bare, 'show', `pipeline-agent-log:${AGENT_LOG}`]);

  for (const args of [['--outcome', 'merged'], ['--outcome', 'needs-human', '--no-publish']]) {
    const none = summary(...args);
    assertExit(none, 0, none.stderr + none.stdout);
    assert.equal('agentLog' in none.json, false, args.join(' '));
    assert.equal(existsSync(queueFile), false, `${args.join(' ')}: nothing queued`);
  }

  const r = summary('--outcome', 'needs-human');
  assertExit(r, 0, r.stderr + r.stdout);
  assert.deepEqual([r.json.agentLog.published, r.json.agentLog.lines, r.json.agentLog.remaining], [true, [r.json.agentLogLine], 0]);
  assert.match(r.json.agentLog.commit, /^[0-9a-f]{40}$/);
  const again = cli(['agent-log', 'publish', '--line', r.json.agentLogLine], { dir: repo.dir, fake });
  assertExit(again, 0, again.stderr + again.stdout);
  assert.equal(logged().split(r.json.agentLogLine).length, 2, 'the line is in the log exactly once');

  // Failure caught: its line already queued, held for an open PR, was reported as published although it never reached the log.
  const line = summary('--outcome', 'blocked', '--no-publish').json.agentLogLine;
  assertExit(cli(['agent-log', 'stage', '--pr', String(PR), '--line', line], { dir: repo.dir, fake }), 0);
  const held = summary('--outcome', 'blocked');
  assertExit(held, 0, held.stderr + held.stdout);
  assert.deepEqual([held.json.agentLogLine, held.json.agentLog.published, typeof held.json.agentLog.held, 'error' in held.json.agentLog], [line, false, 'string', false]);
  assert.ok(!logged().includes(line) && readFileSync(queueFile, 'utf8').includes(line), 'still queued, not on the log branch');

  // Failure caught: that held entry's PR closed unmerged, so the publish dropped it, and the line was reported as published because it had left the queue.
  const closedGh = summaryGh([], [{ match: '^pr view 12 --json state', stdoutJson: { state: 'CLOSED' } }]);
  const dropped = cli(['summary', '--pr', String(PR), '--outcome', 'blocked'], { dir: repo.dir, fake: closedGh });
  assertExit(dropped, 0, dropped.stderr + dropped.stdout);
  assert.deepEqual([dropped.json.agentLogLine, dropped.json.agentLog.published, typeof dropped.json.agentLog.discarded, 'held' in dropped.json.agentLog], [line, false, 'string', false]);
  assert.ok(!logged().includes(line) && !existsSync(queueFile), 'neither queued (an empty queue has no file) nor on the log branch');

  repo.git(['remote', 'set-url', 'origin', join(bare, 'gone')]);
  const failed = summary('--outcome', 'awaiting-owner-merge');
  assertExit(failed, 0, failed.stderr + failed.stdout);
  assert.deepEqual([failed.json.ok, failed.json.agentLog.published, failed.json.agentLog.error], [true, false, 'publish-failed']);
  assert.ok(failed.json.warnings.some((w) => w.startsWith('the agent-log line was not published (publish-failed)')), failed.json.warnings.join('; '));
  assert.ok(readFileSync(queueFile, 'utf8').includes(failed.json.agentLogLine), 'the line stays queued');
});
