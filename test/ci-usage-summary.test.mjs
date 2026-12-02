// `pipeline summary`: the "pushed to a ready PR without redrafting" warning (lib/ci-usage-pr.mjs), only for a repository with ci.draft_while_iterating: true.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTmpRepo } from './helpers/tmprepo.mjs';
import { createFakeGh, pipelineYml } from './helpers/fakegh-env.mjs';
import { cli, PR, ME, REPO } from './helpers/gate-env.mjs';
import { MARKERS } from '../pipeline/lib/render.mjs';
import { assertExit } from './helpers/assert-exit.mjs';

const T = (hhmm, sec = 0) => `2026-11-10T${hhmm}:${String(sec).padStart(2, '0')}Z`;
const sha = (c) => c.repeat(40);
const ev = (event, at) => ({ event, created_at: at, actor: { login: 'me' } });
const run = (id, head, created, over = {}) => ({
  id, name: 'ci', event: 'pull_request', head_sha: head, run_attempt: 1, head_branch: 'agent/feat', pull_requests: [{ number: PR }],
  created_at: created, run_started_at: created, updated_at: created, ...over,
});
// PR 12 opened as a draft at 09:00, marked ready at 10:00
const TIMELINE = [ev('ready_for_review', T('10:00'))];
const commitOf = (c) => ({ sha: sha(c), parents: [{ sha: 'p' }], committer: { login: 'me' }, commit: { message: 'work' } });
const gh = ({ runs, runsReply, timelineReply, timelineFail = false, pullCommits, commits = [commitOf('a'), commitOf('b')], totalRuns, state, stateSeq, comments = [] } = {}) => {
  const pull = (st) => ({ number: PR, created_at: T('09:00'), draft: false, ...(st === undefined ? {} : { state: st }), ...(pullCommits === undefined ? {} : { commits: pullCommits }), head: { ref: 'agent/feat', repo: { full_name: 'acme/widgets' } } });
  return createFakeGh([
  { match: '^pr view 12 --json title', stdoutJson: { title: 'Add widget', headRefName: 'agent/feat', baseRefName: 'main', headRefOid: sha('b') } },
  ME, REPO,
  { match: '^api repos/acme/widgets/pulls/12/commits', stdoutJson: commits },
  { match: '^api repos/acme/widgets/pulls/12\\b', ...(stateSeq === undefined ? { stdoutJson: pull(state) } : { stdoutJsonSeq: stateSeq.map(pull) }) },
  timelineFail ? { match: '^api repos/acme/widgets/issues/12/timeline', code: 1, stderr: 'gh: HTTP 502' } : { match: '^api repos/acme/widgets/issues/12/timeline', stdoutJson: timelineReply ?? TIMELINE },
  { match: '^api repos/acme/widgets/actions/runs\\?event=pull_request&branch=agent%2Ffeat', stdoutJson: runsReply ?? { total_count: totalRuns ?? runs?.length ?? 0, workflow_runs: runs ?? [] } },
  { match: '^api repos/acme/widgets/issues/12/comments --paginate', stdoutJson: comments },
  { match: '^api -X PATCH repos/acme/widgets/issues/comments/', stdoutJson: { id: 5, html_url: 'https://github.com/acme/widgets/pull/12#issuecomment-5' } },
  { match: '^api -X POST repos/acme/widgets/issues/12/comments', stdoutJson: { id: 5, html_url: 'https://github.com/acme/widgets/pull/12#issuecomment-5' } },
]);
};
function summary(flag, fake, outcome = 'blocked') {
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', flag === null ? pipelineYml() : `${pipelineYml()}  draft_while_iterating: ${flag}\n`);
  repo.write('.gitignore', '.review/\n.verify/\n');
  repo.commit('init');
  return cli(['summary', '--pr', String(PR), '--outcome', outcome], { dir: repo.dir, fake });
}
const body = (fake) => JSON.parse(fake.calls().find((c) => c.argv.includes('POST') || c.argv.includes('PATCH')).stdin).body;
const pushedReady = [run(1, sha('a'), T('09:30')), run(2, sha('b'), T('10:30')), run(3, sha('b'), T('10:30', 3), { name: 'guards' })];

test('summary: flag true and one push while ready => a warning, the JSON field and one line in the comment', () => {
  const fake = gh({ runs: pushedReady });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.deepEqual(r.json.pushedWhileReady, { count: 1, heads: [sha('b').slice(0, 12)] });
  assert.ok(r.json.warnings.includes(`pushed to the ready PR without \`P redraft\` first 1 time(s): ${sha('b').slice(0, 12)}; a push to a ready PR starts the full CI suite`), r.json.warnings.join('\n'));
  const text = body(fake);
  assert.ok(text.startsWith(MARKERS.summary));
  assert.match(text, /Pushed to the ready PR without `pipeline redraft` first once: b{12} \(a push to a ready PR starts the full CI suite\)\./);
});

test('an unlinked run on this PR\'s branch is not counted as a push (only runs whose pull_requests link this PR count)', () => {
  // failure caught: a run GitHub did not link to this PR (a fork's or a sibling PR's, same branch name) published as this PR's push without redrafting
  const own = { head_repository: { full_name: 'acme/widgets' }, pull_requests: [] };
  const fake = gh({ runs: [run(1, sha('a'), T('09:30')), run(2, sha('b'), T('10:30'), own), run(3, sha('f'), T('10:40'), { head_repository: { full_name: 'someone/widgets' }, pull_requests: [] })] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.pushedWhileReady, undefined);
  assert.deepEqual(r.json.warnings, []);
  assert.doesNotMatch(body(fake), /Pushed to the ready PR/);
});

test('mixed-link same head: an unlinked run while draft and a linked run on the same head while ready => no accusation, one "could not be checked" warning', () => {
  // failure caught: a false "pushed without redraft" (the unlinked draft-era run was the head\'s first, so the linked ready-time run is only a second suite of it)
  const fake = gh({ runs: [run(1, sha('a'), T('09:30')), run(4, sha('b'), T('09:45'), { pull_requests: [] }), run(2, sha('b'), T('10:30')), run(3, sha('b'), T('10:30', 3), { name: 'guards' })] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.pushedWhileReady, undefined);
  const text = r.json.warnings.join('\n');
  assert.match(text, /1 head\(s\) pushed while the PR was ready also have a pull_request run GitHub did not link to this PR, so they could not be checked/);
  assert.doesNotMatch(text, /without `P redraft`/);
  assert.doesNotMatch(body(fake), /Pushed to the ready PR/);
});

test('R4-B4: past the 250-commit cap a head missing from the returned commits is not named as a push, and the warning says it could not be checked', () => {
  // failure caught: the omitted newest head (an update-branch merge, say) has no commit record, so it was published as a push made without redrafting
  const fake = gh({ runs: pushedReady, pullCommits: 251, commits: [commitOf('a')] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.pushedWhileReady, undefined);
  assert.match(r.json.warnings.join('\n'), /GitHub lists 251 commits for this PR but returned 1 .*could not be checked/);
  assert.doesNotMatch(r.json.warnings.join('\n'), /may be short|without `P redraft`/);
  assert.doesNotMatch(body(fake), /Pushed to the ready PR/);
});

test('summary: flag true but every push was made in draft => no warning, no field, no comment line', () => {
  const fake = gh({ runs: [run(1, sha('a'), T('09:30'))] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.pushedWhileReady, undefined);
  assert.deepEqual(r.json.warnings, []);
  assert.doesNotMatch(body(fake), /Pushed to the ready PR/);
});

test('summary: flag false (or absent) => not a single extra read', () => {
  for (const flag of [false, null]) {
    const fake = gh({ runs: pushedReady });
    const r = summary(flag, fake);
    assertExit(r, 0, r.stderr + r.stdout);
    assert.equal(r.json.pushedWhileReady, undefined);
    const lines = fake.lines();
    assert.ok(!lines.some((l) => /timeline|actions\/runs|pulls\/12|\/commits/.test(l)), lines.join('\n'));
  }
});

test('summary: a read error becomes a warning; the summary still succeeds', () => {
  const fake = gh({ runs: pushedReady, timelineFail: true });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.pushedWhileReady, undefined);
  assert.match(r.json.warnings.join('\n'), /pushed-while-ready check skipped: GitHub could not be read/);
  assert.ok(fake.lines().some((l) => l.includes('-X POST')), 'the comment was still posted');
});

test('PR #823 round 1 B1: the run list is read before the timeline and the commits, so no listed run is newer than the phases it is judged against', () => {
  // failure caught: a redraft and a push between the timeline read and the run-list read made the new draft-era run look like a push while ready
  const fake = gh({ runs: pushedReady });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  const at = (re) => fake.lines().findIndex((l) => re.test(l));
  assert.ok(at(/actions\/runs\?event=pull_request/) >= 0 && at(/actions\/runs\?event=pull_request/) < at(/issues\/12\/timeline/), fake.lines().join('\n'));
  assert.ok(at(/actions\/runs\?event=pull_request/) < at(/pulls\/12\/commits/));
});

test('PR #823 round 1 B2: a run list GitHub capped (more runs than returned) is not judged: a "could not be checked" warning, no head named', () => {
  // failure caught: with the oldest runs of a head missing, a later run looked like the head's first and was published as a push without redrafting
  const fake = gh({ runs: pushedReady, totalRuns: 1500 });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.pushedWhileReady, undefined);
  assert.match(r.json.warnings.join('\n'), /GitHub lists 1500 workflow runs for this branch but returned 3 .*could not be checked, so no head is named/);
  assert.doesNotMatch(body(fake), /Pushed to the ready PR/);
});

test('PR #823 round 1 B3: a head the commit list does not hold (a force push dropped a catch-up merge) is not named as a push', () => {
  // failure caught: the earlier update-branch merge, gone from the rebased branch but still linked to its run, published as a push without redrafting
  const fake = gh({ runs: pushedReady, commits: [commitOf('a')] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.pushedWhileReady, undefined);
  assert.match(r.json.warnings.join('\n'), /1 head\(s\) pushed while the PR was ready are not in its commit list .*could not be checked/);
  assert.doesNotMatch(body(fake), /Pushed to the ready PR/);
});

test('PR #823 round 1 B10: an unlinked run from before this PR existed does not hide a genuine push while ready', () => {
  // failure caught: a run on the same SHA from an earlier PR on a reused branch name made the head "ambiguous" and dropped the warning
  const fake = gh({ runs: [...pushedReady, run(9, sha('b'), T('08:00'), { pull_requests: [] })] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.deepEqual(r.json.pushedWhileReady, { count: 1, heads: [sha('b').slice(0, 12)] });
});

// the summary comment an earlier `summary` run left on the PR (the viewer is `me`); `line` is the pushed-while-ready line it held, or none
const earlierComment = (line) => ({ id: 5, user: { login: 'me' }, body: `${MARKERS.summary}\n\n### Outcome\n\n**awaiting-owner-merge**${line ? `\n\n${line}` : ''}` });
const EARLIER_LINE = 'Pushed to the ready PR without `pipeline redraft` first once: bbbbbbbbbbbb (a push to a ready PR starts the full CI suite).';
const closedRuns = pushedReady.map((x) => ({ ...x, pull_requests: [] }));

test('PR #823 round 1 F1 / #832 (a): the final summary of a merged PR keeps the pushed-while-ready line the earlier summary held, with no warning', () => {
  // failure caught: GitHub unlinks the runs of a merged PR, so the re-rendered comment lost the line the owner was meant to read after the merge
  const fake = gh({ runs: closedRuns, state: 'closed', comments: [earlierComment(EARLIER_LINE)] });
  const r = summary(true, fake, 'merged-externally');
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.pushedWhileReady, undefined);
  assert.deepEqual(r.json.warnings, []);
  const text = body(fake);
  assert.match(text, /### Outcome\n\n\*\*merged-externally\*\*\n\nPushed to the ready PR without `pipeline redraft` first once: b{12} \(a push to a ready PR starts the full CI suite\)\./);
  assert.equal(text.split('Pushed to the ready PR').length, 2, 'the line is there once');
});

test('#832 (b): a merged PR with no earlier summary comment in a draft_while_iterating repository says it could not check, and names no head', () => {
  // failure caught: with nothing to carry the line from, the final summary said nothing about a check it could not make
  const fake = gh({ runs: closedRuns, state: 'closed' });
  const r = summary(true, fake, 'merged-externally');
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.pushedWhileReady, undefined);
  assert.match(r.json.warnings.join('\n'), /the PR is no longer open \(merged or closed\).*could not be checked/);
  assert.doesNotMatch(body(fake), /Pushed to the ready PR/);
});

test('#832 (b2): a merged PR whose earlier comment is only a run record (a checkpoint wrote it, no summary yet) still warns it could not check', () => {
  // failure caught: a checkpoint creates the shared comment before any summary, so the carry branch found nothing and said nothing
  const fake = gh({ runs: closedRuns, state: 'closed', comments: [{ id: 5, user: { login: 'me' }, body: `${MARKERS.summary}\n\n(no summary yet)` }] });
  const r = summary(true, fake, 'merged-externally');
  assertExit(r, 0, r.stderr + r.stdout);
  assert.match(r.json.warnings.join('\n'), /the PR is no longer open \(merged or closed\).*could not be checked/);
});

test('#832 (d): a line quoted in the earlier --built text is not carried over as the CI finding', () => {
  // failure caught: the first line starting with the note prefix was taken, so build prose quoting it was published under Outcome
  const earlier = { id: 5, user: { login: 'me' }, body: `${MARKERS.summary}\n\n### What was built\n\n${EARLIER_LINE}\n\n### Outcome\n\n**awaiting-owner-merge**` };
  const fake = gh({ runs: closedRuns, state: 'closed', comments: [earlier] });
  const r = summary(true, fake, 'merged-externally');
  assertExit(r, 0, r.stderr + r.stdout);
  assert.deepEqual(r.json.warnings, []);
  assert.doesNotMatch(body(fake), /Pushed to the ready PR/);
});

test('#832 (c): a merged PR whose earlier summary had no such line gets no line and no warning (nothing was lost)', () => {
  // failure caught: every merged or closed PR of a draft_while_iterating repository got the "could not be checked" warning on its final summary, pushed or not
  const fake = gh({ runs: closedRuns, state: 'closed', comments: [earlierComment(null)] });
  const r = summary(true, fake, 'merged-externally');
  assertExit(r, 0, r.stderr + r.stdout);
  assert.deepEqual(r.json.warnings, []);
  assert.doesNotMatch(body(fake), /Pushed to the ready PR/);
});

test('#863: a check that reached no verdict on an open PR (GitHub read error) keeps the line the earlier summary held, not erases it', () => {
  // failure caught: the second summary on a still-open PR hit a read error, re-rendered the comment without the line, and the final summary of the merged PR then found nothing to carry and stayed silent
  const fake = gh({ runs: pushedReady, timelineFail: true, comments: [earlierComment(EARLIER_LINE)] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.pushedWhileReady, undefined);
  assert.match(r.json.warnings.join('\n'), /pushed-while-ready check skipped: GitHub could not be read/);
  const text = body(fake);
  assert.match(text, /### Outcome\n\n\*\*blocked\*\*\n\nPushed to the ready PR without `pipeline redraft` first once: b{12} \(a push to a ready PR starts the full CI suite\)\./);
  assert.equal(text.split('Pushed to the ready PR').length, 2, 'the line is there once');
});

test('#863: a cut run list on an open PR (no head named) keeps the line the earlier summary held', () => {
  // failure caught: the `incomplete` early return named no head and no note, so the cut check erased the line from the comment
  const fake = gh({ runs: pushedReady, totalRuns: 1500, comments: [earlierComment(EARLIER_LINE)] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.match(r.json.warnings.join('\n'), /could not be checked, so no head is named/);
  assert.match(body(fake), /### Outcome\n\n\*\*blocked\*\*\n\nPushed to the ready PR without `pipeline redraft` first once: b{12}/);
});

test('R5-B1: a head left out of the check (a force push dropped it from the commit list) keeps the line the earlier summary held', () => {
  // failure caught: the only head was left out, nothing was named, the check returned no noVerdict, and the re-rendered comment erased the earlier finding for good
  const fake = gh({ runs: pushedReady, commits: [commitOf('a')], comments: [earlierComment(EARLIER_LINE)] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.pushedWhileReady, undefined);
  assert.match(r.json.warnings.join('\n'), /are not in its commit list .*could not be checked/);
  const text = body(fake);
  assert.match(text, /### Outcome\n\n\*\*blocked\*\*\n\nPushed to the ready PR without `pipeline redraft` first once: b{12}/);
  assert.equal(text.split('Pushed to the ready PR').length, 2, 'the line is there once');
});

test('R5-B2: a PR merged between the PR read and the run listing (every run unlinked, PR read as open) keeps the line the earlier summary held', () => {
  // failure caught: the unlinked runs left no head to judge, the clean result carried no noVerdict, and the earlier finding was erased
  const fake = gh({ runs: closedRuns, comments: [earlierComment(EARLIER_LINE)] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.pushedWhileReady, undefined);
  assert.match(body(fake), /### Outcome\n\n\*\*blocked\*\*\n\nPushed to the ready PR without `pipeline redraft` first once: b{12}/);
});

test('R6-B3: a PR merged after the PR read, so every run now links only to another PR, keeps the line the earlier summary held', () => {
  // failure caught: runs linked [this PR, another] come back linked to the other PR only, none counts as this PR's, the clean result carried no noVerdict, and the earlier finding was erased
  const other = pushedReady.map((x) => ({ ...x, pull_requests: [{ number: PR + 1 }] }));
  const fake = gh({ runs: other, comments: [earlierComment(EARLIER_LINE)] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.pushedWhileReady, undefined);
  assert.match(body(fake), /### Outcome\n\n\*\*blocked\*\*\n\nPushed to the ready PR without `pipeline redraft` first once: b{12}/);
});

test('R7-B2: a PR merged between two run-list pages (some runs unlinked, the PR read as open before) keeps the line the earlier summary held', () => {
  // failure caught: the merge unlinked only the later page's runs, so some runs stayed linked, nothing was named, the clean result carried no noVerdict, and the earlier finding was erased
  const half = pushedReady.map((x, i) => (i === 0 ? x : { ...x, pull_requests: [{ number: PR + 1 }] }));
  const fake = gh({ runs: half, stateSeq: ['open', 'closed'], comments: [earlierComment(EARLIER_LINE)] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.pushedWhileReady, undefined);
  assert.match(body(fake), /### Outcome\n\n\*\*blocked\*\*\n\nPushed to the ready PR without `pipeline redraft` first once: b{12}/);
});

// R8-B3: head b's first run came in draft (09:45) but, after a merge, GitHub links it only to ANOTHER PR; the ready-time run (10:30) still links to this one
const draftRunOfB = run(4, sha('b'), T('09:45'), { pull_requests: [{ number: PR + 1 }] });
const mergeBetweenPages = [run(1, sha('a'), T('09:30')), run(2, sha('b'), T('10:30')), draftRunOfB];

test('R8-B3: a PR merged between two run-list pages, the older draft run of a head left linked to another PR only, is not named as a push while ready', () => {
  // failure caught: the draft-time run was in neither `runs` nor `unlinkedHeads`, the newer run looked like the head's first, so a false "pushed to the ready PR" finding was published and the state re-read was skipped
  const fake = gh({ runs: mergeBetweenPages, stateSeq: ['open', 'closed'], comments: [earlierComment(null)] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.pushedWhileReady, undefined);
  assert.doesNotMatch(body(fake), /Pushed to the ready PR/);
  assert.doesNotMatch((r.json.warnings ?? []).join('\n'), /pushed to the ready PR without/);
});

test('R8-B3: a head with a pull_request run linked only to other PRs is not judged, even when the PR still reads as open', () => {
  // failure caught: such a head was judged from this PR's runs alone, so its draft-time first run was missed and the head was named as a push while ready
  const fake = gh({ runs: mergeBetweenPages });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.pushedWhileReady, undefined);
  assert.match((r.json.warnings ?? []).join('\n'), /1 head\(s\) pushed while the PR was ready also have a pull_request run GitHub did not link to this PR, so they could not be checked/);
});

test('R1-B6: an earlier summary saved with CRLF line endings (a web-UI edit) still has its line carried over', () => {
  // failure caught: splitting on \n left the heading as `### Outcome\r`, the exact lookup failed, and the next no-verdict summary dropped the finding (and warned it could not check)
  const crlf = { ...earlierComment(EARLIER_LINE), body: earlierComment(EARLIER_LINE).body.replace(/\n/g, '\r\n') };
  const fake = gh({ runs: closedRuns, state: 'closed', comments: [crlf] });
  const r = summary(true, fake, 'merged-externally');
  assertExit(r, 0, r.stderr + r.stdout);
  assert.deepEqual(r.json.warnings, []);
  assert.match(body(fake), /Pushed to the ready PR without `pipeline redraft` first once: b{12}/);
});

// a 200 reply that is not the list GitHub documents (a proxy page, a truncated body): no evidence, so no verdict, and the earlier line stays
for (const [what, over] of [
  ['a workflow-runs reply of {}', { runsReply: {} }],
  ['a workflow-runs reply with runs but no total_count', { runsReply: { workflow_runs: pushedReady } }],
  ['a timeline reply that is not a list', { runs: pushedReady, timelineReply: {} }],
]) {
  test(`R1-B5: ${what} reaches no verdict and keeps the line the earlier summary held`, () => {
    // failure caught: the empty list read as "no runs" with the PR open, the clean result carried no noVerdict, and the re-rendered comment erased the earlier finding
    const fake = gh({ ...over, comments: [earlierComment(EARLIER_LINE)] });
    const r = summary(true, fake);
    assertExit(r, 0, r.stderr + r.stdout);
    assert.equal(r.json.pushedWhileReady, undefined);
    assert.match(body(fake), /### Outcome\n\n\*\*blocked\*\*\n\nPushed to the ready PR without `pipeline redraft` first once: b{12}/);
  });
}

test('R1-B3: a head the earlier summary named, that this check could not reassess (a force push dropped it), is kept next to the heads now named', () => {
  // failure caught: the check named only b (checked.length was 1), so the line was rewritten "once: b" over the earlier "2 times: c, b" and the count of confirmed pushes fell
  const earlier = 'Pushed to the ready PR without `pipeline redraft` first 2 times: cccccccccccc, bbbbbbbbbbbb (a push to a ready PR starts the full CI suite).';
  const fake = gh({ runs: pushedReady, comments: [earlierComment(earlier)] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.deepEqual(r.json.pushedWhileReady, { count: 1, heads: [sha('b').slice(0, 12)] });
  const text = body(fake);
  assert.match(text, /### Outcome\n\n\*\*blocked\*\*\n\nPushed to the ready PR without `pipeline redraft` first 2 times: c{12}, b{12} \(a push to a ready PR starts the full CI suite\)\./);
  assert.equal(text.split('Pushed to the ready PR').length, 2, 'the line is there once');
});

test('R2-B3: two distinct commits whose full SHAs share the first 12 characters are two pushes, in the count and in the comment line', () => {
  // failure caught: the heads were deduped by their 12-char prefix, so the JSON said 2 pushes and the comment said "once"
  const x = `${'d'.repeat(12)}${'1'.repeat(28)}`;
  const y = `${'d'.repeat(12)}${'2'.repeat(28)}`;
  const c = (s) => ({ sha: s, parents: [{ sha: 'p' }], committer: { login: 'me' }, commit: { message: 'work' } });
  const fake = gh({ runs: [run(1, sha('a'), T('09:30')), run(2, x, T('10:30')), run(3, y, T('10:40'))], commits: [commitOf('a'), c(x), c(y)] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.pushedWhileReady.count, 2);
  assert.match(body(fake), /Pushed to the ready PR without `pipeline redraft` first 2 times: d{12}, d{12} \(/);
});

test('R3-B1: an earlier line naming one sha12 twice (two commits sharing a prefix) keeps both when the next check confirms only one of them', () => {
  // failure caught: the earlier entries were de-duplicated and every entry a new head matched was dropped, so "2 times: d, d" plus one confirmed d was rewritten "once"
  const x = `${'d'.repeat(12)}${'1'.repeat(28)}`;
  const c = (s) => ({ sha: s, parents: [{ sha: 'p' }], committer: { login: 'me' }, commit: { message: 'work' } });
  const earlier = 'Pushed to the ready PR without `pipeline redraft` first 2 times: dddddddddddd, dddddddddddd (a push to a ready PR starts the full CI suite).';
  const fake = gh({ runs: [run(1, sha('a'), T('09:30')), run(2, x, T('10:30'))], commits: [commitOf('a'), c(x)], comments: [earlierComment(earlier)] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.match(body(fake), /Pushed to the ready PR without `pipeline redraft` first 2 times: d{12}, d{12} \(/);
});

test('R3-B2 (a): two own summary comments, the older holding the line and the newer none (two first writers both created one): the next summary carries the older one\'s line', () => {
  // failure caught: only the newest own comment was read for the earlier line, so the no-verdict writer's comment hid the found push and the next summary rendered without it
  const newer = { ...earlierComment(null), id: 6 };
  const fake = gh({ runs: closedRuns, state: 'closed', comments: [earlierComment(EARLIER_LINE), newer] });
  const r = summary(true, fake, 'merged-externally');
  assertExit(r, 0, r.stderr + r.stdout);
  assert.deepEqual(r.json.warnings, []);
  assert.match(body(fake), /\*\*merged-externally\*\*\n\nPushed to the ready PR without `pipeline redraft` first once: b{12} \(/);
  assert.ok(fake.lines().some((l) => l.includes('-X PATCH repos/acme/widgets/issues/comments/6 ')), 'the newest comment is the one edited');
});

test('R4-B1: two own summary comments naming different heads (two first writers, a force push between): the next summary names both', () => {
  // failure caught: only the newest comment's line was carried, so the head the older duplicate named (a) was dropped from the line
  const older = earlierComment('Pushed to the ready PR without `pipeline redraft` first once: aaaaaaaaaaaa (a push to a ready PR starts the full CI suite).');
  const newer = { ...earlierComment(EARLIER_LINE), id: 6 };
  const fake = gh({ runs: closedRuns, state: 'closed', comments: [older, newer] });
  const r = summary(true, fake, 'merged-externally');
  assertExit(r, 0, r.stderr + r.stdout);
  assert.deepEqual(r.json.warnings, []);
  assert.match(body(fake), /Pushed to the ready PR without `pipeline redraft` first 2 times: a{12}, b{12} \(/);
});

test('R5-B1: the newest own comment holds a recognised line the merge cannot parse (a full SHA) and two older ones hold parseable lines: the newest line stands, it is not overwritten', () => {
  // failure caught: only the parseable lines of the older comments were merged, so the newest comment's line (naming c) was replaced by "2 times: a, b"
  const line = (heads, n) => `Pushed to the ready PR without \`pipeline redraft\` first ${n}: ${heads} (a push to a ready PR starts the full CI suite).`;
  const a = earlierComment(line('aaaaaaaaaaaa', 'once'));
  const b = { ...earlierComment(line('bbbbbbbbbbbb', 'once')), id: 6 };
  const c = { ...earlierComment(line('c'.repeat(40), 'once')), id: 7 };
  const fake = gh({ runs: closedRuns, state: 'closed', comments: [a, b, c] });
  const r = summary(true, fake, 'merged-externally');
  assertExit(r, 0, r.stderr + r.stdout);
  const text = body(fake);
  assert.match(text, /Pushed to the ready PR without `pipeline redraft` first once: c{40} \(/);
  assert.doesNotMatch(text, /2 times/);
});

test('R6-B1: the same three comments (newest a full SHA) on an open-PR rerun that confirms a new head: the line names the older heads and the new one', () => {
  // failure caught: the unparsed newest line was returned for the positive path too, so heads a and b were dropped and only the new head d was rendered
  const line = (heads, n) => `Pushed to the ready PR without \`pipeline redraft\` first ${n}: ${heads} (a push to a ready PR starts the full CI suite).`;
  const a = earlierComment(line('aaaaaaaaaaaa', 'once'));
  const b = { ...earlierComment(line('bbbbbbbbbbbb', 'once')), id: 6 };
  const c = { ...earlierComment(line('c'.repeat(40), 'once')), id: 7 };
  const fake = gh({ runs: [run(1, sha('f'), T('09:30')), run(2, sha('d'), T('10:30'))], commits: [commitOf('f'), commitOf('d')], comments: [a, b, c] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.match(body(fake), /Pushed to the ready PR without `pipeline redraft` first 3 times: a{12}, b{12}, d{12} \(/);
});

test('R4-B4 (duplicate comments): an older own comment holding a rendered Outcome and a newer checkpoint-only one: a closed-PR rerun does not say there was no earlier summary', () => {
  // failure caught: the checkpoint-only newest comment\'s rendered:false won, so the "no earlier rendered summary" warning was emitted though an Outcome exists
  const newer = { id: 6, user: { login: 'me' }, body: `${MARKERS.summary}\n\n(no summary yet)` };
  const fake = gh({ runs: closedRuns, state: 'closed', comments: [earlierComment(null), newer] });
  const r = summary(true, fake, 'merged-externally');
  assertExit(r, 0, r.stderr + r.stdout);
  assert.deepEqual(r.json.warnings, []);
});
