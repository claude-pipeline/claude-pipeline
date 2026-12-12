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

const summaryGh = (existing = [], before = []) => createFakeGh([
  ...before,
  { match: '^pr view 12 --json title', stdoutJson: { title: 'Add widget' } },
  ME, REPO,
  { match: '^api repos/acme/widgets/issues/12/comments --paginate', stdoutJson: existing },
  { match: '^api -X POST repos/acme/widgets/issues/12/comments', stdoutJson: { id: 5, html_url: 'https://github.com/acme/widgets/pull/12#issuecomment-5' } },
  { match: '^api -X PATCH repos/acme/widgets/issues/comments/9', stdoutJson: { id: 9, html_url: 'https://github.com/acme/widgets/pull/12#issuecomment-9' } },
]);

const ref = (number, name = 'widgets') => ({ number, repository: { name, owner: { login: 'acme' } } });
const closingRefs = { match: '^pr view 12 --json closingIssuesReferences', stdoutJson: { closingIssuesReferences: [{ number: 170, repository: { name: 'widgets', owner: { login: 'acme' } } }] } };
// the issue's closing PRs as GitHub lists them: by default only this PR
const closedBy = (n, prs = [PR]) => ({ match: `^issue view ${n} --json closedByPullRequestsReferences`, stdoutJson: { closedByPullRequestsReferences: prs.map((number) => ({ number, repository: { name: 'widgets', owner: { login: 'acme' } } })) } });
function releaseRun(outcome, extra = [], comments = []) {
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', pipelineYml());
  repo.write('.gitignore', '.review/\n');
  repo.commit('init');
  saveState(repo.dir, summaryState());
  const fake = summaryGh(comments, [...extra, closingRefs, closedBy(170), { match: '^issue edit ', code: 0 }]);
  return { fake, r: cli(['summary', '--pr', String(PR), '--outcome', outcome], { dir: repo.dir, fake }), edits: () => fake.lines().filter((l) => l.startsWith('issue edit')) };
}

test('summary: a parked / stopped / closed outcome removes in-progress from the closed issues; awaiting-owner-merge does not', () => {
  // failure caught: a parked PR keeps the claim forever (picks skip an issue nobody builds), or a PR waiting for the owner loses it
  for (const outcome of ['needs-human', 'blocked', 'stopped', 'closed']) {
    const { r, edits } = releaseRun(outcome);
    assertExit(r, 0, `${outcome}: ${r.stderr}`);
    assert.deepEqual(edits(), ['issue edit 170 --remove-label in-progress'], outcome);
  }
  for (const outcome of ['awaiting-owner-merge', 'awaiting-review', 'merged']) {
    const { r, edits } = releaseRun(outcome);
    assertExit(r, 0, `${outcome}: ${r.stderr}`);
    assert.deepEqual(edits(), [], outcome);
  }
});

test('summary: release keeps in-progress on an issue another open PR still closes (a closed one does not count); an unreadable check keeps it too', () => {
  // failure caught: parking PR A takes the claim off an issue PR B is building, so a third terminal picks it
  const open = releaseRun('needs-human', [closedBy(170, [PR, 30]), { match: '^pr view 30 --json state', stdoutJson: { state: 'OPEN' } }]);
  assertExit(open.r, 0, open.r.stderr);
  assert.deepEqual(open.edits(), []);
  const closed = releaseRun('needs-human', [closedBy(170, [PR, 30]), { match: '^pr view 30 --json state', stdoutJson: { state: 'CLOSED' } }]);
  assert.deepEqual(closed.edits(), ['issue edit 170 --remove-label in-progress']);
  const unreadable = releaseRun('needs-human', [{ match: '^issue view 170 ', code: 1, stderr: 'HTTP 502' }]);
  assertExit(unreadable.r, 0, unreadable.r.stderr);
  assert.deepEqual(unreadable.edits(), []);
  assert.ok(unreadable.r.json.warnings.some((w) => /issue #170/.test(w)), unreadable.r.json.warnings.join('\n'));
});

test('summary: release also covers an issue the claim recorded but the PR body no longer references', () => {
  // failure caught: the body is edited from Closes #169 to Closes #170 after the claim, so #169 stays in-progress for good
  const rec = { ...emptyRecord({ repo: 'acme/widgets', pr: PR, branch: 'agent/feature', baseRef: 'main' }), claimed: [169, 170] };
  const comment = { id: 9, body: `${MARKERS.summary}\n\n${encodeRecord(rec)}`, user: { login: 'me' } };
  const view = { match: '^pr view 12 --json title', stdoutJson: { title: 'Add widget', headRefName: 'agent/feature', baseRefName: 'main', headRefOid: 'a'.repeat(40), id: 'PR_1' } };
  const { r, edits } = releaseRun('stopped', [view, closedBy(169)], [comment]);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.deepEqual(edits().sort(), ['issue edit 169 --remove-label in-progress', 'issue edit 170 --remove-label in-progress']);
});

// a summary comment holding a run record with `claimed`, as the claim wrote it (the record is the PR's own unless `pr` / `branch` say otherwise)
function recordedClaim(claimed, over = {}) {
  const rec = { ...emptyRecord({ repo: 'acme/widgets', pr: PR, branch: 'agent/feature', baseRef: 'main', ...over }), claimed };
  const comment = { id: 9, body: `${MARKERS.summary}\n\n${encodeRecord(rec)}`, user: { login: 'me' } };
  const view = { match: '^pr view 12 --json title', stdoutJson: { title: 'Add widget', headRefName: 'agent/feature', baseRefName: 'main', headRefOid: 'a'.repeat(40), id: 'PR_1' } };
  return { comment, view };
}
const postedClaimed = (fake) => decodeRecord(JSON.parse(fake.calls().find((c) => c.argv.includes('PATCH') || c.argv.includes('POST')).stdin).body).record.claimed;

test('summary: release removes only what the PR\'s own record claimed, never what a copied record or an edited body names', () => {
  // failure caught: a record copied from another PR (or `Closes #170` added to the body without a claim) takes the label off an issue some other terminal is building
  const { comment, view } = recordedClaim([169]);
  const own = releaseRun('stopped', [view, closedBy(169)], [comment]);
  assertExit(own.r, 0, own.r.stderr);
  assert.deepEqual(own.edits(), ['issue edit 169 --remove-label in-progress'], 'the body names #170, the record only #169');
  const other = recordedClaim([169], { pr: 11 });
  const copied = releaseRun('stopped', [other.view, closedBy(169)], [other.comment]);
  assertExit(copied.r, 0, copied.r.stderr);
  assert.deepEqual(copied.edits(), ['issue edit 170 --remove-label in-progress'], 'a record bound to another PR is not this PR\'s claim: the body is the fallback');
});

test('summary: release keeps the label when the other closing PR is a same-numbered PR of another repository', () => {
  // failure caught: acme/tools#12 closes the same issue as acme/widgets#12, and the number-only self check removes the label from under it
  const foreign = { match: '^issue view 170 --json closedByPullRequestsReferences', stdoutJson: { closedByPullRequestsReferences: [ref(PR), ref(PR, 'tools')] } };
  const { r, edits } = releaseRun('needs-human', [foreign]);
  assertExit(r, 0, r.stderr);
  assert.deepEqual(edits(), []);
});

test('summary: a claim that lands between the ownership check and the removal is put back', () => {
  // failure caught: PR B labels the issue after A's check found no other PR, and A's pending removal leaves B's issue open for a third terminal
  const seq = { match: '^issue view 170 --json closedByPullRequestsReferences', stdoutJsonSeq: [{ closedByPullRequestsReferences: [ref(PR)] }, { closedByPullRequestsReferences: [ref(PR), ref(30)] }] };
  const { r, edits } = releaseRun('needs-human', [seq, { match: '^pr view 30 --json state', stdoutJson: { state: 'OPEN' } }]);
  assertExit(r, 0, r.stderr);
  assert.deepEqual(edits(), ['issue edit 170 --remove-label in-progress', 'issue edit 170 --add-label in-progress']);
});

test('summary: a release empties the record\'s claim (a failed removal stays), and an emptied claim is not released again', () => {
  // failure caught: a second stop of the same PR removes the label from an issue another terminal claimed after the first release
  const { comment, view } = recordedClaim([169, 170]);
  const first = releaseRun('needs-human', [view, closedBy(169), { match: '^issue edit 170 ', code: 1, stderr: 'HTTP 502' }, { match: '^api -X PATCH repos/acme/widgets/issues/comments/9', stdoutJson: { id: 9, html_url: 'https://github.com/acme/widgets/pull/12#issuecomment-9' } }], [comment]);
  assertExit(first.r, 0, first.r.stderr);
  assert.deepEqual(postedClaimed(first.fake), [170], 'the issue whose removal failed stays recorded, so a retried summary tries again');
  const done = recordedClaim([]);
  const again = releaseRun('closed', [done.view], [done.comment]);
  assertExit(again.r, 0, again.r.stderr);
  assert.deepEqual(again.edits(), [], 'a present but empty claim holds nothing, whatever the body names');
});

test('summary: a release with no recorded claim records what the body fallback left (a failed removal, or an empty list)', () => {
  // failure caught: a half-failed fallback release saves an empty claim and never retries the failed issue; an empty fallback saves nothing, so a retry acts on a body edited since
  const body = { match: '^pr view 12 --json closingIssuesReferences', stdoutJson: { closingIssuesReferences: [ref(169), ref(170)] } };
  const half = releaseRun('needs-human', [body, closedBy(169), closedBy(170), { match: '^issue edit 170 ', code: 1, stderr: 'HTTP 502' }]);
  assertExit(half.r, 0, half.r.stderr);
  assert.deepEqual(postedClaimed(half.fake), [170]);
  const none = releaseRun('needs-human', [{ match: '^pr view 12 --json closingIssuesReferences', stdoutJson: { closingIssuesReferences: [] } }]);
  assertExit(none.r, 0, none.r.stderr);
  assert.deepEqual(postedClaimed(none.fake), []);
});

test('summary: a stop whose record write fails puts the removed labels back', () => {
  // failure caught: the comment PATCH is refused after the label came off, so the record still claims an issue that any terminal can now pick
  const { comment, view } = recordedClaim([170]);
  const { r, edits } = releaseRun('stopped', [view, closedBy(170), { match: '^api -X PATCH repos/acme/widgets/issues/comments/9', code: 1, stderr: 'HTTP 403' }], [comment]);
  assert.notEqual(r.status, 0);
  assert.deepEqual(edits(), ['issue edit 170 --remove-label in-progress', 'issue edit 170 --add-label in-progress']);
});

test('summary: a body-derived claim over 50 issues is capped at 50 with a warning (the record stays readable)', () => {
  // failure caught: 51 failed fallback releases write a 51-issue claim, the decoder refuses it, and the next writer replaces the whole run record
  const refs = Array.from({ length: 51 }, (_, i) => ref(100 + i));
  const { r, fake } = releaseRun('needs-human', [{ match: '^pr view 12 --json closingIssuesReferences', stdoutJson: { closingIssuesReferences: refs } }, { match: '^issue view ', code: 1, stderr: 'HTTP 502' }]);
  assertExit(r, 0, r.stderr);
  assert.equal(postedClaimed(fake).length, 50);
  assert.ok(r.json.warnings.some((w) => /#150/.test(w) && /50/.test(w)), r.json.warnings.join('\n'));
});

test('summary: a failed record write whose PATCH did land restores no label; one that did not land restores it', () => {
  // failure caught: the PATCH commits with the claim emptied but the response is lost; restoring the label then leaves it on an issue the record no longer claims, and a retry skips it
  const claimed = recordedClaim([170]);
  const emptied = recordedClaim([]);
  const patchLost = { match: '^api -X PATCH repos/acme/widgets/issues/comments/9', code: 1, stderr: 'connection reset' };
  const reads = (...comments) => ({ match: '^api repos/acme/widgets/issues/12/comments --paginate', stdoutJsonSeq: comments.map((c) => [c.comment]) });
  const landed = releaseRun('stopped', [claimed.view, closedBy(170), patchLost, reads(claimed, claimed, emptied)], [claimed.comment]);
  assert.notEqual(landed.r.status, 0);
  assert.deepEqual(landed.edits(), ['issue edit 170 --remove-label in-progress']);
  const notLanded = releaseRun('stopped', [claimed.view, closedBy(170), patchLost, reads(claimed)], [claimed.comment]);
  assert.deepEqual(notLanded.edits(), ['issue edit 170 --remove-label in-progress', 'issue edit 170 --add-label in-progress']);
});

test('summary: an issue the same PR claims again while the stop is writing keeps its claim', () => {
  // failure caught: a claim that re-adds the label between the stop's removal and its record write is filtered out of the record by number, so the label stays and later stops skip it
  const { comment, view } = recordedClaim([170]);
  const { r, fake } = releaseRun('stopped', [view, closedBy(170), { match: '^issue view 170 --json labels', stdoutJson: { labels: [{ name: 'in-progress' }] } }, { match: '^api -X PATCH repos/acme/widgets/issues/comments/9', stdoutJson: { id: 9, html_url: 'https://github.com/acme/widgets/pull/12#issuecomment-9' } }], [comment]);
  assertExit(r, 0, r.stderr);
  assert.deepEqual(postedClaimed(fake), [170]);
});

test('summary: a failed label removal is a warning, the summary is still written (exit 0)', () => {
  // failure caught: a GitHub error on the issue turns the stop ritual into exit 3 and the agent-log line is never printed
  const { r } = releaseRun('needs-human', [{ match: '^issue edit 170 ', code: 1, stderr: 'HTTP 502' }]);
  assertExit(r, 0, r.stderr);
  assert.equal(r.json.ok, true);
  assert.ok(r.json.warnings.some((w) => /could not remove the label from issue #170/.test(w)), r.json.warnings.join('\n'));
});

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

test('summary: keeps the run record a checkpoint wrote (tasks survive), records how the run ended, edits the one comment', () => {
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
