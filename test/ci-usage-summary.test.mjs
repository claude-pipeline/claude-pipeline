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
const gh = ({ runs, timelineFail = false, pullCommits, commits = [commitOf('a'), commitOf('b')], totalRuns, state, comments = [], commentsSeq, runsReply, pullSeq } = {}) => createFakeGh([
  { match: '^pr view 12 --json title', stdoutJson: { title: 'Add widget', headRefName: 'agent/feat', baseRefName: 'main', headRefOid: sha('b') } },
  ME, REPO,
  { match: '^api repos/acme/widgets/pulls/12/commits', stdoutJson: commits },
  { match: '^api repos/acme/widgets/pulls/12\\b', ...(pullSeq === undefined ? {} : { stdoutJsonSeq: pullSeq.map((st) => ({ number: PR, created_at: T('09:00'), draft: false, state: st, head: { ref: 'agent/feat', repo: { full_name: 'acme/widgets' } } })) }), stdoutJson: { number: PR, created_at: T('09:00'), draft: false, state: state ?? 'open', ...(pullCommits === undefined ? {} : { commits: pullCommits }), head: { ref: 'agent/feat', repo: { full_name: 'acme/widgets' } } } },
  timelineFail ? { match: '^api repos/acme/widgets/issues/12/timeline', code: 1, stderr: 'gh: HTTP 502' } : { match: '^api repos/acme/widgets/issues/12/timeline', stdoutJson: TIMELINE },
  { match: '^api repos/acme/widgets/actions/runs\\?event=pull_request&branch=agent%2Ffeat', stdoutJson: runsReply ?? { total_count: totalRuns ?? runs?.length ?? 0, workflow_runs: runs ?? [] } },
  { match: '^api repos/acme/widgets/issues/12/comments --paginate', ...(commentsSeq === undefined ? { stdoutJson: comments } : { stdoutJsonSeq: commentsSeq }) },
  { match: '^api -X PATCH repos/acme/widgets/issues/comments/9', stdoutJson: { id: 9, html_url: 'https://github.com/acme/widgets/pull/12#issuecomment-9' } },
  { match: '^api -X POST repos/acme/widgets/issues/12/comments', stdoutJson: { id: 5, html_url: 'https://github.com/acme/widgets/pull/12#issuecomment-5' } },
]);
function summary(flag, fake, outcome = 'blocked') {
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', flag === null ? pipelineYml() : `${pipelineYml()}  draft_while_iterating: ${flag}\n`);
  repo.write('.gitignore', '.review/\n.verify/\n');
  repo.commit('init');
  return cli(['summary', '--pr', String(PR), '--outcome', outcome, '--no-publish'], { dir: repo.dir, fake }); // these pin the CI-usage warnings; publishing the log line has its own test (cli-gate-log)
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
  // head b is in the commit list and every run of it came back unlinked: it is never named, and the check says it could not look at it (head f is not in the commit list: not counted)
  assert.match(r.json.warnings.join('\n'), /1 head \(b{12}\) only has pull_request runs GitHub did not link to a PR, so it could not be checked/);
  assert.equal(r.json.warnings.length, 1, r.json.warnings.join('\n'));
  assert.doesNotMatch(body(fake), /Pushed to the ready PR/);
});

test('mixed-link same head: an unlinked run while draft and a linked run on the same head while ready => no accusation, one "could not be checked" warning', () => {
  // failure caught: a false "pushed without redraft" (the unlinked draft-era run was the head\'s first, so the linked ready-time run is only a second suite of it)
  const fake = gh({ runs: [run(1, sha('a'), T('09:30')), run(4, sha('b'), T('09:45'), { pull_requests: [] }), run(2, sha('b'), T('10:30')), run(3, sha('b'), T('10:30', 3), { name: 'guards' })] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.pushedWhileReady, undefined);
  const text = r.json.warnings.join('\n');
  assert.match(text, /1 head\(s\) pushed while the PR was ready also have a pull_request run GitHub did not link to a PR, so they could not be checked/);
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

test('PR #823 round 1 F1: the final summary of a merged or closed PR (GitHub unlinks its runs) says it could not check, and names no head', () => {
  // failure caught: every run of a merged PR is unlinked, so the check found nothing and said nothing: the owner read a summary with no trace of the check
  const fake = gh({ runs: pushedReady.map((x) => ({ ...x, pull_requests: [] })), state: 'closed' });
  const r = summary(true, fake, 'merged-externally');
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.pushedWhileReady, undefined);
  assert.match(r.json.warnings.join('\n'), /the PR is no longer open \(merged or closed\).*could not be checked/);
});

// An earlier summary (the PR was pushed to while ready) already on the PR, written by the viewer
const EARLIER_LINE = `Pushed to the ready PR without \`pipeline redraft\` first once: ${sha('b').slice(0, 12)} (a push to a ready PR starts the full CI suite).`;
const earlier = { id: 9, user: { login: 'me' }, html_url: 'https://github.com/acme/widgets/pull/12#issuecomment-9', body: `${MARKERS.summary}\n\n### Outcome\n\n**awaiting-owner-merge**\n\n${EARLIER_LINE}` };
const unlinked = pushedReady.map((x) => ({ ...x, pull_requests: [] }));

test('#832: the final summary of a merged PR keeps the pushed-while-ready line the earlier summary wrote, with no new warning', () => {
  // failure caught: GitHub unlinks every run of a merged PR, so the check had no verdict and the re-rendered comment lost the line the owner reads after the merge
  const fake = gh({ runs: unlinked, state: 'closed', comments: [earlier] });
  const r = summary(true, fake, 'merged-externally');
  assertExit(r, 0, r.stderr + r.stdout);
  assert.ok(body(fake).includes(EARLIER_LINE), body(fake));
  assert.deepEqual(r.json.warnings, []);
});

test('#863: a summary whose check hit a read error keeps the earlier pushed-while-ready line', () => {
  // failure caught: a transient GitHub failure in a middle summary re-rendered the comment without a push the earlier summary had already found
  const fake = gh({ runs: pushedReady, timelineFail: true, comments: [earlier] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.ok(body(fake).includes(EARLIER_LINE), body(fake));
});

test('#863: a summary whose run list was cut keeps the earlier pushed-while-ready line', () => {
  // failure caught: a cut run list (no verdict) erased the earlier line
  const cut = gh({ runs: pushedReady, totalRuns: 1500, comments: [earlier] });
  const r = summary(true, cut);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.ok(body(cut).includes(EARLIER_LINE), body(cut));
});

test('R5 never-drop (c): a conclusive "none" (every push of the check was in draft) keeps the earlier line', () => {
  // failure caught: the check read a clean list (a rebase or unlinked runs hid the head the earlier line names), found nothing, and the summary erased a push it had already proven
  const clean = gh({ runs: [run(1, sha('a'), T('09:30')), run(2, sha('b'), T('09:40'))], comments: [earlier] });
  const r = summary(true, clean);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.ok(body(clean).includes(EARLIER_LINE), body(clean));
  assert.deepEqual(r.json.warnings, []);
});

test('#832: a merged PR with no earlier summary line still gets the one "could not be checked" warning', () => {
  // failure caught: with nothing to carry from, dropping the warning would leave no trace that the check could not be made
  const fake = gh({ runs: unlinked, state: 'closed', comments: [{ ...earlier, body: `${MARKERS.summary}\n\n### Outcome\n\n**awaiting-owner-merge**` }] });
  const r = summary(true, fake, 'merged-externally');
  assertExit(r, 0, r.stderr + r.stdout);
  assert.match(r.json.warnings.join('\n'), /the PR is no longer open/);
});

test('R1-B1: a "What was built" text that quotes the warning line is not carried into Outcome on a read error', () => {
  // failure caught: the unanchored line match took a line quoted from an earlier --built text and republished it as the PR's pushed-while-ready finding, silencing the read warning
  const quoted = EARLIER_LINE.replace(sha('b').slice(0, 12), sha('c').slice(0, 12));
  const fake = gh({ runs: pushedReady, timelineFail: true, comments: [{ ...earlier, body: `${MARKERS.summary}\n\n### What was built\n\n${quoted}\n\n### Outcome\n\n**awaiting-owner-merge**` }] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.doesNotMatch(body(fake), /Pushed to the ready PR/);
  assert.match(r.json.warnings.join('\n'), /pushed-while-ready check skipped/);
});

test('R1-B2: a PR that merges between the PR read and the run listing (every run comes back unlinked) keeps the earlier line', () => {
  // failure caught: the PR read said open, the merge then unlinked every run, the empty list was judged conclusive and the earlier line was erased for good
  const fake = gh({ runs: unlinked, pullSeq: ['open', 'closed'], comments: [earlier] });
  const r = summary(true, fake, 'merged-externally');
  assertExit(r, 0, r.stderr + r.stdout);
  assert.ok(body(fake).includes(EARLIER_LINE), body(fake));
});

test('R1-B3: a run-list reply that is not a list (no workflow_runs) is no verdict: the earlier line is kept', () => {
  // failure caught: pages() ended silently on the malformed reply, the empty list was judged conclusive and the earlier line was erased with no read warning
  const fake = gh({ runsReply: {}, comments: [earlier] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.ok(body(fake).includes(EARLIER_LINE), body(fake));
  const bare = gh({ runsReply: {}, comments: [] });
  const r2 = summary(true, bare);
  assertExit(r2, 0, r2.stderr + r2.stdout);
  assert.match(r2.json.warnings.join('\n'), /could not be read|could not be checked/);
});

test('R1-B4: the carried line comes from the writer\'s fresh read, so a line another summary added since the first read is not erased', () => {
  // failure caught: the sections were built from the first comment read (no line yet), so a read-error summary overwrote the proven line a concurrent summary wrote in between
  const plain = { ...earlier, body: `${MARKERS.summary}\n\n### Outcome\n\n**awaiting-owner-merge**` };
  const fake = gh({ runs: pushedReady, timelineFail: true, commentsSeq: [[plain], [earlier]] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.ok(body(fake).includes(EARLIER_LINE), body(fake));
});

test('R1-F2: a rebase that drops the pushed head from the commit list (only unprovable heads left) keeps the earlier line', () => {
  // failure caught: the heads found were all unprovable after a force push, the check said nothing conclusive, and the earlier line was erased after the rebase
  const fake = gh({ runs: pushedReady, commits: [commitOf('a')], comments: [earlier] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.ok(body(fake).includes(EARLIER_LINE), body(fake));
});

test('R2-B1: a PR re-read that answers no state (an empty reply) is no verdict: the earlier line is kept', () => {
  // failure caught: the re-read after the run listing passed on a null reply, the now-unlinked runs gave a clean empty result, and the earlier line was erased
  const fake = gh({ runs: unlinked, pullSeq: ['open', undefined], comments: [earlier] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.ok(body(fake).includes(EARLIER_LINE), body(fake));
});

test('R2-B2: runs since the PR was created that GitHub linked to no PR at all (closed and reopened during the reads) are no verdict: the earlier line is kept', () => {
  // failure caught: both state reads said open, but every listed run was unlinked (read while the PR was closed), so the clean empty result erased the earlier line
  const fake = gh({ runs: unlinked, pullSeq: ['open', 'open'], comments: [earlier] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.ok(body(fake).includes(EARLIER_LINE), body(fake));
});

test('R3-B1: runs unlinked by a close and reopen stay no verdict when the listing also holds a run linked to ANOTHER open PR on the branch name', () => {
  // failure caught: the guard accepted a link to any PR, so #13's run made the listing look conclusive, no run was this PR's, and the clean empty result erased the earlier line
  const other = run(7, sha('d'), T('10:35'), { pull_requests: [{ number: 13 }] });
  const fake = gh({ runs: [...unlinked, other], pullSeq: ['open', 'open'], comments: [earlier] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.ok(body(fake).includes(EARLIER_LINE), body(fake));
});

test('R3-S1/S2: a PR re-read that answers no state with an EMPTY run listing keeps the earlier line and says the state could not be read, not that the PR closed', () => {
  // failure caught: a revert of the re-read to `=== "closed"` erases the line when no run guard can fire; an unreadable state was reported as "merged or closed"
  const fake = gh({ runs: [], pullSeq: ['open', undefined], comments: [earlier] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.ok(body(fake).includes(EARLIER_LINE), body(fake));
  const bare = gh({ runs: [], pullSeq: ['open', undefined], comments: [] });
  const r2 = summary(true, bare);
  assertExit(r2, 0, r2.stderr + r2.stdout);
  assert.match(r2.json.warnings.join('\n'), /the PR state could not be read/);
  assert.doesNotMatch(r2.json.warnings.join('\n'), /no longer open/);
});

test('R4-B1: a head whose only runs came back unlinked keeps the earlier line even when another head\'s run is linked to this PR', () => {
  // failure caught: a close and reopen during the run paging unlinked head B's run but left head A's linked, the all-unlinked guard did not fire, B never reached the classifier and the earlier line for B was erased
  const a = run(1, sha('a'), T('09:30'));
  const b = run(2, sha('b'), T('10:30'), { pull_requests: [] });
  const fake = gh({ runs: [a, b], pullSeq: ['open', 'open'], comments: [earlier] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.ok(body(fake).includes(EARLIER_LINE), body(fake));
});

test('R5-B1 never-drop (a): a head a rebase dropped from the commit list, whose runs all came back unlinked, stays named in the line', () => {
  // failure caught: head b is not in the commit list and its run was unlinked, so the check found nothing and the summary erased the line naming b
  const a = run(1, sha('a'), T('09:30'));
  const b = run(2, sha('b'), T('10:30'), { pull_requests: [] });
  const fake = gh({ runs: [a, b], commits: [commitOf('a')], pullSeq: ['open', 'open'], comments: [earlier] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.ok(body(fake).includes(EARLIER_LINE), body(fake));
});

test('R5 never-drop (b): the line is the union of the heads an earlier summary named and the heads this check found, earlier first', () => {
  // failure caught: the new check found only head c (b was no longer proven) and the rewritten line named c alone, erasing b
  const c = sha('c').slice(0, 12);
  const fake = gh({ runs: [run(1, sha('a'), T('09:30')), run(2, sha('c'), T('10:30'))], commits: [commitOf('a'), commitOf('c')], comments: [earlier] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.deepEqual(r.json.pushedWhileReady, { count: 1, heads: [c] });
  assert.ok(body(fake).includes(`first 2 times: ${sha('b').slice(0, 12)}, ${c} (a push to a ready PR starts the full CI suite).`), body(fake));
  // a head already named is not counted twice
  const again = gh({ runs: pushedReady, comments: [earlier] });
  const r2 = summary(true, again);
  assertExit(r2, 0, r2.stderr + r2.stdout);
  assert.ok(body(again).includes(EARLIER_LINE), body(again));
});

test('R6-B1: with no earlier line, a head whose runs all came back unlinked is counted as unchecked in a warning (first 5 sha12s), while the other heads are still judged', () => {
  // failure caught: a close and reopen during the reads unlinked head d's only run, d never reached the classifier, and a first summary reported a clean check with no trace of d
  const c = sha('c').slice(0, 12);
  const d = sha('d');
  const fake = gh({ runs: [run(1, sha('a'), T('09:30')), run(2, sha('c'), T('10:30')), run(3, d, T('10:40'), { pull_requests: [] })], commits: [commitOf('a'), commitOf('c'), commitOf('d')], pullSeq: ['open', 'open'] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.deepEqual(r.json.pushedWhileReady, { count: 1, heads: [c] });
  assert.ok(r.json.warnings.includes(`pushed-while-ready check: 1 head (${d.slice(0, 12)}) only has pull_request runs GitHub did not link to a PR, so it could not be checked`), r.json.warnings.join('\n'));
  assert.match(body(fake), new RegExp(`first once: ${c} \\(a push`));
  // seven such heads: the count, and only the first five sha12s
  const many = ['1', '2', '3', '4', '5', '6', '7'].map((x) => sha(x));
  const fake2 = gh({ runs: many.map((h, i) => run(i + 1, h, T('10:30', i), { pull_requests: [] })), commits: many.map((h) => commitOf(h[0])), pullSeq: ['open', 'open'] });
  const r2 = summary(true, fake2);
  assertExit(r2, 0, r2.stderr + r2.stdout);
  const text = r2.json.warnings.join('\n');
  assert.match(text, /7 heads \(1{12}, 2{12}, 3{12}, 4{12}, 5{12}, \.\.\.\) only have pull_request runs GitHub did not link to a PR, so they could not be checked/);
  assert.doesNotMatch(text, /6{12}/);
});

test('R6-B2: two proven heads that share a 12-character prefix stay two in the rewritten line', () => {
  // failure caught: the union compared sha12 strings, so a second summary read the one earlier entry as both heads and wrote "once" while the JSON said two
  const h1 = `${'b'.repeat(12)}${'1'.repeat(28)}`;
  const h2 = `${'b'.repeat(12)}${'2'.repeat(28)}`;
  const fake = gh({ runs: [run(1, sha('a'), T('09:30')), run(2, h1, T('10:30')), run(3, h2, T('10:40'))], commits: [commitOf('a'), { ...commitOf('b'), sha: h1 }, { ...commitOf('b'), sha: h2 }], comments: [earlier] });
  const r = summary(true, fake);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.pushedWhileReady.count, 2);
  assert.ok(body(fake).includes(`first 2 times: ${'b'.repeat(12)}, ${'b'.repeat(12)} (a push`), body(fake));
});
