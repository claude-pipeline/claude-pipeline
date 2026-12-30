// `pipeline round publish` (plan C §3) and the §4 lock check of the two side-by-side pairs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { roundWorld, findingsOf, low } from './helpers/round-world.mjs';
import { assertExit } from './helpers/assert-exit.mjs';
import { fenced } from './helpers/cli-review-world.mjs';
import { publishSteps } from '../pipeline/commands/round.mjs';
import { decodeFromComment, requiredStateVersion } from '../pipeline/lib/state.mjs';
import { reviewContentHash, sameAsPublished } from '../pipeline/lib/review-publish.mjs';
import { canonicalJson, comparableRounds, decisionsDiff, redactItem, redactRound, sha256, stateExtends } from '../pipeline/lib/review-context.mjs';
import { SCOPE_CONTRADICTED_REASON, applyClaudeRuling, applyOwnerRuling, needsHumanCause, ownerRulingRefusal, rulingsInventory, shownText, standInFor } from '../pipeline/lib/triage.mjs';
import { triageComment } from '../pipeline/lib/render.mjs';
import { REVIEW_COMPLETE_MARKER } from '../pipeline/lib/review-marker.mjs';
import { reviewCompletionCheck } from '../pipeline/lib/finalgate.mjs';
import { loadConfig } from '../pipeline/lib/config.mjs';
import { PLANTED, PLANTED_ESCAPED, makeScanner, writeScanConfig } from './helpers/outbound-scan.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const bin = join(here, '..', 'pipeline', 'bin', 'pipeline.mjs');
const pub = (w, round = '1') => w.cli(['round', 'publish', '--pr', '7', '--round', round]);
const issuePosts = (w) => w.fake.lines().filter((l) => /^api -X POST repos\/.*\/issues /.test(l)).length;

// Round 1 recorded: R1-S1 accepted, R1-S2 a follow-up.
function world(t) {
  const w = roundWorld(t, { max: 3 });
  assertExit(w.codex(1, findingsOf([], [low({ title: 'Fix me' }), low({ title: 'Later', line: 9 })])), 0);
  assertExit(w.judge(1, { 'R1-S1': ['ACCEPT'], 'R1-S2': ['FOLLOW-UP'] }), 0);
  // the judge leaves a follow-up unsettled until it is confirmed: record the decision as final
  w.edit((s) => { s.rounds[0].items.find((i) => i.id === 'R1-S2').final = { decision: 'FOLLOW-UP', by: 'judge', needsHuman: false, reason: 'later' }; });
  return w;
}
const postFollowupsFail = (w) => w.fake.setScript([
  { match: '^pr view 7', stdoutJson: { title: 'Add compute', body: 'b', headRefName: 'feat/x', baseRefName: 'main', headRefOid: w.head } },
  { match: '^repo view', stdoutJson: { nameWithOwner: w.slug, defaultBranchRef: { name: 'main' }, url: `https://github.com/${w.slug}` } },
  { match: `^api repos/${w.slug}/issues\\?creator=me&state=all&per_page=100 --paginate`, stdout: '[]' },
  { match: `^api -X POST repos/${w.slug}/issues `, code: 1, stderr: 'gh: boom' },
]);

const decided = (id, decision, over = {}) => ({ id, decision, confidence: 'high', reason: `judge: ${decision} ${id}`, disputedBug: false, settleTest: { possible: false, plan: '' }, ...over });
// The judge of round 1 as an agent with its own id, described for that round's codex.json.
const judgeAgent = (w, id, items, description = w.judgeTag(1)) => w.agent(id, { agentType: 'judge', description, text: fenced({ items }) });

// Failure caught: after a discarded and rerun round the ids are the same and the findings new, and the old judge's decisions are applied to them.
test('triage validate --agent-id: only the judge of this round\'s own codex.json rules it', (t) => {
  const w = roundWorld(t, { max: 3 });
  assertExit(w.codex(1, findingsOf([], [low()])), 0);
  judgeAgent(w, 'jold', [decided('R1-S1', 'ACCEPT')], 'pipeline-judge R1 00000000');
  judgeAgent(w, 'jnew', [decided('R1-S1', 'ACCEPT')]);
  // the judge's description on an agent that is no judge: its answer is not a ruling
  w.agent('jother', { agentType: 'general-purpose', description: w.judgeTag(1), text: fenced({ items: [decided('R1-S1', 'ACCEPT')] }) });
  const before = w.stateText();
  for (const id of ['jold', 'jother']) {
    const refused = w.cli(['triage', 'validate', '--round', '1', '--agent-id', id]);
    assertExit(refused, 2, refused.stdout);
    assert.equal(refused.json.error, 'not-this-round', id);
  }
  assert.equal(w.cli(['triage', 'validate', '--round', '1', '--agent-id', 'absent']).json.error, 'not-found');
  assert.equal(w.stateText(), before, 'nothing was saved');
  const ok = w.cli(['triage', 'validate', '--round', '1', '--agent-id', 'jnew']);
  assertExit(ok, 0, ok.stdout + ok.stderr);
  assert.equal(w.item('R1-S1').final.decision, 'ACCEPT');
});

const apply = (w, id, round = '1') => w.cli(['round', 'apply', '--pr', '7', '--round', round, '--agent-id', id]);
const reviewPosts = (w) => w.fake.comments().filter((c) => !c.body.includes('cost-booking'));
const bookings = (w) => w.fake.comments().filter((c) => c.body.includes('cost-booking'));
// The arbiter of round 1 as an agent with its own id; a model that is not the pinned one makes its pass unproven.
function arbiterAgent(w, id, needed, model) {
  const rulings = needed.items.map((item) => ({ id: item, ruling: 'REJECT', confidence: 'high', reasoning: 'r' }));
  w.agent(id, { agentType: needed.agent, description: needed.tag, prompt: needed.promptHeader, text: fenced({ rulings, ...(needed.mode === 'review' ? { findings: [] } : {}) }), model, effort: needed.effort });
}

// Failure caught: money and a ruling booked against another PR's state, another round's agent, or the judge of findings that are gone.
test('apply: another PR, another round, or a judge of an older codex.json: exit 2, nothing booked, nothing written', (t) => {
  const w = roundWorld(t, { max: 3 });
  assertExit(w.codex(1, findingsOf([], [low()])), 0);
  judgeAgent(w, 'jold', [decided('R1-S1', 'ACCEPT')], 'pipeline-judge R1 00000000');
  judgeAgent(w, 'jnew', [decided('R1-S1', 'ACCEPT')]);
  w.agent('jother', { agentType: 'general-purpose', description: w.judgeTag(1), text: fenced({ items: [decided('R1-S1', 'ACCEPT')] }) });
  const before = w.stateText();
  for (const [r, error] of [[apply(w, 'jold'), 'not-this-round'], [apply(w, 'jother'), 'not-this-round'], [apply(w, 'jnew', '2'), 'identity-mismatch'], [apply(w, 'absent'), 'not-found']]) {
    assertExit(r, 2, r.stdout);
    assert.equal(r.json.error, error);
  }
  assert.equal(w.stateText(), before);
  w.edit((s) => { s.pr = 8; });
  const another = w.stateText();
  assertExit(apply(w, 'jnew'), 2);
  assert.equal(w.stateText(), another);
  assert.equal(w.fake.comments().length, 0, 'nothing booked');
});

// Failure caught: the newest transcript with the judge's tag ruling instead of the one that was booked; a judge round that still needs the arbiter being published; an unproven ruling hidden.
test('apply: the named judge rules; a round that needs the arbiter is not published; an unproven ruling on it leaves `round publish`', (t) => {
  const w = roundWorld(t, { max: 3 });
  assertExit(w.codex(1, findingsOf([], [low()])), 0);
  judgeAgent(w, 'jfirst', [decided('R1-S1', 'REJECT', { confidence: 'low' })]);
  judgeAgent(w, 'jlater', [decided('R1-S1', 'ACCEPT')]);
  const judged = apply(w, 'jfirst');
  assertExit(judged, 0, judged.stdout + judged.stderr);
  assert.deepEqual([judged.json.next, judged.json.remaining, judged.json.applied.counts.REJECT, judged.json.cost.recorded], ['arbiter', [], 1, true]);
  assert.equal(reviewPosts(w).length, 0, 'not published');
  arbiterAgent(w, 'a9', judged.json.arbiter, 'claude-sonnet-5-5');
  const unproven = apply(w, 'a9');
  assertExit(unproven, 1, unproven.stdout + unproven.stderr);
  assert.deepEqual([unproven.json.step, unproven.json.ran, unproven.json.remaining], ['arbiter-apply', ['cost'], ['round publish --pr 7 --round 1']]);
  assert.equal(unproven.json.result.ok, false);
  assert.ok(unproven.json.result.errors.length > 0);
  assert.equal(bookings(w).length, 2, 'booked');
  assert.equal(reviewPosts(w).length, 0);
});

// Failure caught: a Fable round's unproven pass published as if it had reviewed.
test('apply: an unproven pass on a Fable round leaves nothing to run', (t) => {
  const w = roundWorld(t, { max: 3, review: '  arbiter_always_paths: ["src/**"]\n' });
  assertExit(w.codex(1, findingsOf([], [low()])), 0);
  const needed = w.cli(['arbiter', 'needed', '--round', '1']);
  assertExit(needed, 0, needed.stdout + needed.stderr);
  arbiterAgent(w, 'a9', needed.json, 'claude-sonnet-5-5');
  const r = apply(w, 'a9');
  assertExit(r, 1, r.stdout + r.stderr);
  assert.deepEqual([r.json.step, r.json.remaining], ['arbiter-apply', []]);
  assert.equal(reviewPosts(w).length, 0);
});

// Failure caught: an owner's ruling offered to a settle test that could overrule it.
test('apply: only items a test can still decide are offered for a settle run, and nothing is published first', (t) => {
  const w = roundWorld(t, { max: 3 });
  assertExit(w.codex(1, findingsOf([], [low({ title: 'One' }), low({ title: 'Two', line: 9 })])), 0);
  const disputed = { disputedBug: true, settleTest: { possible: true, plan: 'run it' } };
  w.edit((s) => { Object.assign(s.rounds[0].items[1], { judge: decided('R1-S2', 'REJECT', disputed), final: { decision: 'REJECT', by: 'owner', needsHuman: false, reason: 'no', ownerQuote: 'R1-S2: reject' } }); });
  judgeAgent(w, 'j1', [decided('R1-S1', 'REJECT', disputed)]);
  const r = apply(w, 'j1');
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.next, r.json.settle], ['settle', ['R1-S1']]);
  assert.deepEqual(r.json.remaining, ['arbiter needed --pr 7 --round 1', 'round publish --pr 7 --round 1']);
  assert.equal(reviewPosts(w).length, 0);
});

// Failure caught: a booking that fails holding the round up, or losing the id of a comment that may be on the PR.
test('apply: a failed booking does not stop the publish, and its answer with the id is kept', (t) => {
  const w = roundWorld(t, { max: 3 });
  assertExit(w.codex(1, findingsOf([], [low()])), 0);
  judgeAgent(w, 'j1', [decided('R1-S1', 'ACCEPT')]);
  w.fake.setFail({ writeMatch: 'cost-booking' });
  const r = apply(w, 'j1');
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.cost.ok, r.json.cost.outcome, r.json.cost.exitCode], [false, 'unknown', 1]);
  assert.ok(r.json.cost.id);
  assert.deepEqual(r.json.accepted.ids, ['R1-S1']);
  assert.equal(reviewPosts(w).length, 1);
});

// Failure caught: a controller that reruns the bundle after a failed publish (the ruling is already applied) instead of the one command left.
test('apply: a failed publish leaves `round publish`, which finishes the round without ruling again', (t) => {
  const w = roundWorld(t, { max: 3 });
  assertExit(w.codex(1, findingsOf([], [low()])), 0);
  judgeAgent(w, 'j1', [decided('R1-S1', 'ACCEPT')]);
  w.fake.setFail({ writeAfter: 1 }); // the booking goes through, the triage comment does not
  const r = apply(w, 'j1');
  assert.notEqual(r.code, 0);
  assert.deepEqual([r.json.step, r.json.ran, r.json.remaining], ['round-publish', ['cost', 'triage-validate', 'arbiter-needed'], ['round publish --pr 7 --round 1']]);
  assert.equal(r.json.applied.ok, true);
  w.fake.setFail({});
  const rest = pub(w);
  assertExit(rest, 0, rest.stdout + rest.stderr);
  assert.deepEqual(rest.json.accepted.ids, ['R1-S1']);
});

const fixed = (w, ids, agent = 'i1', round = '1') => w.cli(['round', 'fixed', '--pr', '7', '--round', round, '--ids', ids, '--agent-id', agent]);
const implementer = (w, id, agentType = 'implementer', prompt = `Fix round 1. Worktree: ${w.repo.dir}, branch feat/x.`) => w.agent(id, { agentType, description: 'fix round 1', prompt });

// Failure caught: a cost booked and items marked for an id, a round or an agent that is not the fix's.
test('fixed: an id that is no accepted item of round R, or an agent that is no implementer of this checkout: exit 2, nothing booked, nothing written', (t) => {
  const w = world(t);
  implementer(w, 'i1');
  implementer(w, 'j1', 'judge');
  implementer(w, 'other', 'implementer', `Fix round 1. Worktree: ${w.repo.dir}-2, branch feat/y.`); // another PR's worktree, a longer name
  implementer(w, 'below', 'implementer', `Fix round 1. Worktree: ${w.repo.dir}/.worktrees/y, branch feat/y.`); // one below this checkout
  w.edit((s) => { s.rounds.push({ ...s.rounds[0], n: 2, items: [] }); }); // R1-S1 is accepted, but not in round 2
  const before = w.stateText();
  for (const [r, error] of [[fixed(w, 'R1-S2'), 'not-accepted'], [fixed(w, 'R1-S1,R1-S9'), 'not-accepted'], [fixed(w, 'R1-S1', 'i1', '2'), 'not-accepted'], [fixed(w, 'R1-S1', 'j1'), 'not-implementer'], [fixed(w, 'R1-S1', 'other'), 'other-checkout'], [fixed(w, 'R1-S1', 'below'), 'other-checkout']]) {
    assertExit(r, 2, r.stdout);
    assert.equal(r.json.error, error);
  }
  assert.equal(w.stateText(), before);
  assert.equal(w.fake.comments().length, 0, 'nothing booked');
});

// Failure caught: an empty fix reported as done; then a transcript that is not on disk yet keeping a real fix from being marked.
test('fixed: no-code-change keeps its JSON and exit code; a missing transcript is only a warning', (t) => {
  const w = world(t);
  implementer(w, 'i1');
  const empty = fixed(w, 'R1-S1');
  assertExit(empty, 2, empty.stdout + empty.stderr);
  assert.deepEqual([empty.json.step, empty.json.ran, empty.json.error, empty.json.remaining], ['mark-implemented', ['cost'], 'no-code-change', []]);
  assert.equal(empty.json.result.error, 'no-code-change');
  assert.equal(empty.json.cost.recorded, true);
  w.repo.write('src/fix.js', 'export const fix = 1;\n');
  w.repo.commit('fix');
  const late = fixed(w, 'R1-S1', 'absent');
  assertExit(late, 0, late.stdout + late.stderr);
  assert.deepEqual([late.json.cost, late.json.marked, late.json.next], [{ skipped: 'no-transcript' }, ['R1-S1'], 'round 2']);
  assert.match(late.json.warnings.join(' '), /was not booked/);
  assert.equal(w.item('R1-S1').implemented, true);
});

// Failure caught: two calls for one fix at once both pass the unmarked check, and the retry is counted twice.
test('fixed: of two calls at once for the same ids only one books the retry', async (t) => {
  const w = world(t);
  // the dispatch may name only the accepted items' file under this checkout
  implementer(w, 'i1', 'implementer', `Fix the items in ${join(w.repo.dir, '.review', 'round-1', 'accepted.json')}`);
  w.repo.write('src/fix.js', 'export const fix = 1;\n');
  w.repo.commit('fix');
  const home = join(w.scratch, 'home');
  const env = { ...process.env, ...w.fake.env, PIPELINE_LOCK_DIR: join(w.scratch, 'locks'), HOME: home, USERPROFILE: home };
  const args = ['round', 'fixed', '--pr', '7', '--round', '1', '--ids', 'R1-S1', '--agent-id', 'i1', '--retry'];
  const both = await Promise.all([run(w, args, env), run(w, args, env)]);
  for (const r of both) assert.equal(r.code, 0, r.out);
  assert.equal(bookings(w).length, 1, 'booked once');
  assert.deepEqual(both.map((r) => r.json.cost.skipped ?? 'booked').sort(), ['already-marked', 'booked']);
});

test('publish: identity is checked before anything runs (no state, another PR, an unrecorded round)', (t) => {
  const w = roundWorld(t, { max: 3 });
  assert.equal(pub(w).json.error, 'identity-mismatch');
  assertExit(w.codex(1, findingsOf([], [low()])), 0);
  assertExit(pub(w, '2'), 1);
  w.edit((s) => { s.pr = 8; });
  const r = pub(w);
  assertExit(r, 1, r.stdout);
  assert.equal(r.json.error, 'identity-mismatch');
  assert.equal(w.fake.comments().length, 0, 'nothing was posted');
  assert.equal(issuePosts(w), 0);
});

test('publish: order and success shape: one comment (with the issue link), one issue, accepted ids and path, outcome verbatim', (t) => {
  const w = world(t);
  const r = pub(w);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json.accepted.ids, ['R1-S1']);
  assert.equal(r.json.accepted.count, 1);
  assert.ok(existsSync(r.json.accepted.path));
  assert.deepEqual(r.json.followups, [{ id: 'R1-S2', issue: w.issueUrl(31) }]);
  assert.deepEqual(r.json.held, []);
  assert.ok(Array.isArray(r.json.warnings));
  assert.deepEqual(r.json.outcome, w.cli(['state', 'outcome']).json, 'state outcome JSON verbatim');
  assert.deepEqual(r.json.capDeferral, { applied: false, ids: [], refusals: ['round 1 is not the last allowed counted round (1 of 3)'], rounds: [] }, 'round 1 of 3: cap-defer refuses at once, before any git or GitHub read');
  assert.equal(w.fake.comments().length, 1, 'comment upserts: one triage comment');
  assert.equal(w.item('R1-S2').followupIssue, w.issueUrl(31), 'the issue link is in the state the second comment pass publishes');
  assert.equal(issuePosts(w), 1);
});

test('publish: the exact child flags; state show carries no --pr; publish first, outcome last', () => {
  assert.deepEqual(publishSteps(7, 2).map(([id, args]) => [id, args.join(' ')]), [
    ['cap-defer', 'triage cap-defer --pr 7 --round 2'],
    ['comment', 'comment --pr 7 --kind triage'],
    ['followups', 'followups create --round 2'],
    ['comment-links', 'comment --pr 7 --kind triage'],
    ['accepted', 'state show --round 2 --accepted'],
    ['outcome', 'state outcome'],
  ]);
  assert.equal(publishSteps(7, 2).some(([id, args]) => id === 'accepted' && args.includes('--pr')), false);
});

test('publish: a failing step stops the bundle with that step\'s full JSON, its exit code and ran[]', (t) => {
  const w = world(t);
  w.fake.setFail({ write: true });
  const one = pub(w);
  assert.notEqual(one.code, 0);
  assert.deepEqual([one.json.ok, one.json.step, one.json.ran], [false, 'comment', ['cap-defer']]);
  assert.equal(typeof one.json.result, 'object');
  assert.equal(issuePosts(w), 0, 'followups did not run');
  w.fake.setFail({});
  postFollowupsFail(w);
  const two = pub(w);
  assert.notEqual(two.code, 0);
  assert.deepEqual([two.json.step, two.json.ran], ['followups', ['cap-defer', 'comment']]);
  assert.equal(typeof two.json.result, 'object');
  w.prHead(w.head);
  w.fake.setFail({ writeAfter: 1 });
  const three = pub(w);
  assert.notEqual(three.code, 0);
  assert.deepEqual([three.json.step, three.json.ran], ['comment-links', ['cap-defer', 'comment', 'followups']]);
});

for (const [name, setup, newIssues] of [
  ['the first comment', (w) => w.fake.setFail({ write: true }), 1],
  ['the follow-up issue call', (w) => postFollowupsFail(w), 1],
  ['the second comment', (w) => w.fake.setFail({ writeAfter: 1 }), 0], // the issue was filed before the comment failed: the rerun files none
]) {
  test(`publish: rerun after a failure at ${name}: one triage comment, no duplicate issue, the same result as another run`, (t) => {
    const w = world(t);
    setup(w);
    assert.notEqual(pub(w).code, 0);
    const attempted = issuePosts(w); // a failed POST is a call too: count the ones made after the fault is gone
    w.fake.setFail({});
    w.prHead(w.head);
    const rerun = pub(w);
    assertExit(rerun, 0, rerun.stdout + rerun.stderr);
    assert.equal(w.fake.comments().length, 1);
    assert.equal(issuePosts(w) - attempted, newIssues);
    assert.equal(rerun.json.followups.length, 1);
    const again = pub(w);
    assertExit(again, 0);
    assert.deepEqual(again.json, rerun.json);
    assert.equal(w.fake.comments().length, 1);
    assert.equal(issuePosts(w) - attempted, newIssues, 'no second issue');
  });
}

test('publish: needsHuman is returned after publishing, as today (held follow-ups are listed, no issue is filed for them)', (t) => {
  const w = world(t);
  w.edit((s) => { s.rounds[0].items.find((i) => i.id === 'R1-S2').final.needsHuman = true; });
  const r = pub(w);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual(r.json.held, ['R1-S2']);
  assert.equal(w.fake.comments().length, 1, 'published before the controller reads needsHuman');
  assert.ok(JSON.stringify(r.json.outcome.needsHuman ?? []).includes('R1-S2'));
  assert.equal(issuePosts(w), 0);
});

// ---- #1424: a refused finding text must not stop the round from being published ----------------------------------------------------------

// Round 1 whose two findings carry a title the repository's outbound scan refuses (reviewer text the author cannot reword); the repository is listed for the scan.
function scannedWorld(t, { cleanTitles = false } = {}) {
  const w = roundWorld(t, { max: 3 });
  const tag = cleanTitles ? '' : ` ${PLANTED}`;
  assertExit(w.codex(1, findingsOf([], [low({ title: `Fix me${tag}` }), low({ title: `Later${tag}`, line: 9 })])), 0);
  assertExit(w.judge(1, { 'R1-S1': ['ACCEPT'], 'R1-S2': ['FOLLOW-UP'] }), 0);
  w.edit((s) => { s.rounds[0].items.find((i) => i.id === 'R1-S2').final = { decision: 'FOLLOW-UP', by: 'judge', needsHuman: false, reason: 'later' }; });
  writeScanConfig(w.fake.scanHome, { [w.slug]: { command: makeScanner(join(w.scratch, 'scan'), 'scan').command } });
  return w;
}
const issueBodies = (w) => w.fake.calls().filter((c) => /^api -X POST repos\/.*\/issues /.test(c.argv.join(' '))).map((c) => JSON.parse(c.stdin));

test('publish: a refused finding title in the triage comment and the follow-up issue publishes with stand-ins, state intact (#1424)', (t) => {
  const w = scannedWorld(t);
  const r = pub(w);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.equal(r.json.findingsOmitted, true);
  assert.match(r.json.warnings.join('\n'), /outbound scan refused the review-finding text of the triage comment/);
  assert.match(r.json.warnings.join('\n'), /outbound scan refused the text of the follow-up issue R1-S2/);
  assert.equal(w.fake.comments().length, 1);
  const [comment] = w.fake.comments();
  assert.ok(!comment.body.includes(PLANTED), 'no finding text in the comment');
  assert.match(comment.body, /\| R1-S1 \|/, 'the ids stay');
  // the marker is only gzip+base64: the embedded state is redacted too, and carries the hash of the full one
  const decoded = decodeFromComment(comment.body);
  assert.ok(!JSON.stringify(decoded).includes(PLANTED), 'no planted value anywhere in the decoded marker');
  assert.equal(decoded.redacted, true);
  assert.equal(decoded.fullHash, reviewContentHash(w.state()), 'fullHash is the hash of the full local state');
  assert.equal(reviewContentHash(decoded), reviewContentHash(w.state()), 'the redacted copy hashes as the full state');
  assert.deepEqual(decoded.rounds[0].items.map((i) => [i.id, i.bucket, i.final.decision]), w.state().rounds[0].items.map((i) => [i.id, i.bucket, i.final.decision]), 'ids, buckets and decisions stay');
  assert.deepEqual(decisionsDiff(w.state(), decoded), { same: true, differing: [] });
  const again = w.cli(['comment', '--pr', '7', '--kind', 'triage']);
  assertExit(again, 0, again.stdout + again.stderr);
  assert.equal(again.json.action, 'unchanged', 'the unchanged state is not stale against its redacted copy');
  assert.equal(w.fake.comments().length, 1);
  const issues = issueBodies(w);
  assert.equal(issues.length, 1, 'filed once: the refused first try was never posted');
  assert.equal(issues[0].title, '[agent-suggestion] PR #7 follow-up R1-S2');
  assert.match(issues[0].body, /^<!-- claude-pipeline:followup pr=7 fp=\S+ -->\n/);
  assert.ok(!issues[0].body.includes(PLANTED));
  assert.deepEqual(r.json.followups, [{ id: 'R1-S2', issue: w.issueUrl(31) }]);
});

test('publish: a refused value only in a hidden detail (the rendered body is clean) still publishes redacted (#1444)', (t) => {
  const w = roundWorld(t, { max: 3 });
  assertExit(w.codex(1, findingsOf([], [low({ title: 'Fix me', detail: `hidden ${PLANTED}` })])), 0);
  assertExit(w.judge(1, { 'R1-S1': ['ACCEPT'] }), 0);
  writeScanConfig(w.fake.scanHome, { [w.slug]: { command: makeScanner(join(w.scratch, 'scan'), 'scan').command } });
  const r = w.cli(['comment', '--pr', '7', '--kind', 'triage']);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.equal(r.json.findingsOmitted, true);
  const [comment] = w.fake.comments();
  assert.ok(!JSON.stringify(decodeFromComment(comment.body)).includes(PLANTED));
  assert.match(comment.body, /\(left out\)/, 'the rows say (left out)');
});

test('publish: after a redacted publish a real decision change still differs from what the PR holds (owner-go equality) and is not read as unchanged (#1424)', (t) => {
  const w = scannedWorld(t);
  assertExit(pub(w), 0);
  const decoded = decodeFromComment(w.fake.comments()[0].body);
  assert.equal(reviewContentHash(decoded), reviewContentHash(w.state()));
  w.edit((s) => { s.rounds[0].items.find((i) => i.id === 'R1-S1').final.decision = 'REJECT'; });
  assert.notEqual(reviewContentHash(decoded), reviewContentHash(w.state()), 'the hash the merge check compares moves with a decision');
  assert.equal(decisionsDiff(w.state(), decoded).same, false);
  const r = w.cli(['comment', '--pr', '7', '--kind', 'triage']);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.equal(r.json.action, 'updated', 'the changed decision is published (a redacted copy), not skipped as unchanged');
  assert.equal(decodeFromComment(w.fake.comments()[0].body).rounds[0].items.find((i) => i.id === 'R1-S1').final.decision, 'REJECT');
});

test('publish: a refusal the stand-in does not cure, or a scan that cannot run, still fails outbound-scan-blocked and posts nothing (#1424)', (t) => {
  const granted = scannedWorld(t, { cleanTitles: true });
  granted.edit((s) => { s.rounds[0].ownerGrant = { k: 2, quote: `go ahead ${PLANTED}` }; });
  const one = pub(granted);
  assertExit(one, 1, one.stdout);
  assert.deepEqual([one.json.step, one.json.error, one.json.result.findingsOmitted], ['comment', 'outbound-scan-blocked', undefined], 'the owner\'s own words are not left out');
  assert.equal(granted.fake.comments().length, 0);
  const broken = scannedWorld(t);
  writeScanConfig(broken.fake.scanHome, '{ not json');
  const two = pub(broken);
  assertExit(two, 1, two.stdout);
  assert.deepEqual([two.json.step, two.json.error, two.json.result.findingsOmitted], ['comment', 'outbound-scan-blocked', undefined]);
  assert.equal(broken.fake.comments().length, 0);
});

test('publish: a refused value that JSON escaping hides (a quote and a newline in a hidden detail) is found in the decoded state and left out (#1424)', (t) => {
  const w = roundWorld(t, { max: 3 });
  assertExit(w.codex(1, findingsOf([], [low({ title: 'Fix me', detail: `hidden ${PLANTED_ESCAPED} tail` })])), 0);
  assertExit(w.judge(1, { 'R1-S1': ['ACCEPT'] }), 0);
  writeScanConfig(w.fake.scanHome, { [w.slug]: { command: makeScanner(join(w.scratch, 'scan'), 'literal').command } });
  const r = w.cli(['comment', '--pr', '7', '--kind', 'triage']);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.equal(r.json.findingsOmitted, true, 'the decoded value was scanned, not only its escaped JSON text');
  assert.ok(!JSON.stringify(decodeFromComment(w.fake.comments()[0].body)).includes('SECOND-LINE'), 'the escaped value is not in the posted marker');
});

test('publish: a hand-edited state that claims a redacted copy\'s hashes does not read as what the PR holds (#1424)', (t) => {
  const w = scannedWorld(t);
  assertExit(pub(w), 0);
  const decoded = decodeFromComment(w.fake.comments()[0].body);
  w.edit((s) => {
    s.rounds[0].items.find((i) => i.id === 'R1-S1').final.decision = 'REJECT';
    s.redacted = true; s.fullHash = decoded.fullHash; s.redactedHash = sha256(canonicalJson(s.rounds));
  });
  const r = w.cli(['comment', '--pr', '7', '--kind', 'triage']);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.equal(r.json.action, 'updated', 'three self-declared fields do not make other rounds equal');
  assert.equal(decoded.version, 19, 'a redacted marker needs a reader that knows it');
});

test('redaction: the codes the rules read survive (final.evidence test, the legacy test-confirmed reason, secondReview.evidence, the scope reason); free text does not (#1424)', () => {
  const item = (final, extra = {}) => ({ id: 'R1-B1', bucket: 'BLOCKING', category: 'security', title: `t ${PLANTED}`, final: { decision: 'ACCEPT', needsHuman: false, ...final }, implemented: false, ...extra });
  const cached = redactItem(item({ by: 'cache', evidence: 'test', reason: `test confirmed: ${PLANTED}` }, { test: { status: 'confirmed', evidence: `ran ${PLANTED}`, cmd: 'x' } }));
  const legacy = redactItem(item({ by: 'cache', reason: `test confirmed: ${PLANTED}` }));
  for (const copy of [cached, legacy]) {
    assert.equal(copy.final.evidence, 'test');
    assert.ok(!JSON.stringify(copy).includes(PLANTED));
    assert.notEqual(ownerRulingRefusal(copy, 'R1-B1', 1, 'FOLLOW-UP'), null, 'a restored copy still refuses the owner deferral of a test-confirmed ACCEPT');
  }
  assert.equal(shownText(cached.test.evidence), '(left out)');
  const scope = redactItem(item({ by: 'arbiter', decision: 'FOLLOW-UP', needsHuman: true, reason: SCOPE_CONTRADICTED_REASON }));
  assert.equal(scope.final.scopeContradicted, true);
  const model = redactItem(item({ by: 'arbiter', reason: 'r' }, { secondReview: { by: 'substitute-opus', evidence: 'model', codexModelRefused: 'gpt-x', reason: `why ${PLANTED}` } }));
  assert.equal(model.secondReview.evidence, 'model');
  assert.match(triageComment({ pr: 7, rounds: [{ n: 1, items: [model] }] }, { omitFindings: true }), /Codex refused the configured model gpt-x/);
  assert.equal(requiredStateVersion({ rounds: [] }), 1, 'a state that is not redacted keeps its version');
});

test('publish: a restored redacted copy that publishes a new round in full is still the published state (state show does not quarantine it) (#1424)', (t) => {
  const w = scannedWorld(t);
  assertExit(pub(w), 0);
  const published = decodeFromComment(w.fake.comments()[0].body);
  w.edit((s) => { // a fresh checkout: the redacted copy restored from the PR, plus a clean round 2 with its reasons in full
    for (const k of Object.keys(s)) delete s[k];
    Object.assign(s, structuredClone(published));
    const r2 = structuredClone(s.rounds[0]);
    Object.assign(r2, { n: 2, toHead: 'b'.repeat(40), contentHashAtToHead: 'c'.repeat(64) });
    r2.items = [{ ...structuredClone(s.rounds[0].items[0]), id: 'R2-S1', title: 'Clean', judge: { ...s.rounds[0].items[0].judge, reason: 'a clean judge reason' }, final: { ...s.rounds[0].items[0].final, reason: 'a clean final reason' } }];
    s.rounds.push(r2);
  });
  const again = w.cli(['comment', '--pr', '7', '--kind', 'triage']);
  assertExit(again, 0, again.stdout + again.stderr);
  assert.equal(again.json.findingsOmitted, undefined, 'round 2 passes the scan: published in full');
  const now = decodeFromComment(w.fake.comments()[0].body);
  assert.ok(stateExtends(w.state(), now), 'the local copy extends what it just published');
  w.edit((s) => { s.rounds[1].items[0].implemented = true; });
  const shown = w.cli(['state', 'show', '--pr', '7']);
  assertExit(shown, 0, shown.stdout + shown.stderr);
  assert.equal(shown.json.source, 'local-ahead', 'the mark is kept, not quarantined');
});

test('publish: a refused value in a decoded property NAME of the state is found by the scan (nothing is posted) (#1424)', (t) => {
  const w = roundWorld(t, { max: 3 });
  assertExit(w.codex(1, findingsOf([], [low({ title: 'Fix me' })])), 0);
  w.edit((s) => { s[PLANTED_ESCAPED] = true; });
  writeScanConfig(w.fake.scanHome, { [w.slug]: { command: makeScanner(join(w.scratch, 'scan'), 'literal').command } });
  const r = w.cli(['comment', '--pr', '7', '--kind', 'triage']);
  assert.equal(r.json.error, 'outbound-scan-blocked', 'the name is refused (the redacted copy keeps it): fails closed');
  assert.equal(w.fake.comments().length, 0, 'nothing posted');
});

test('publish: a full publish of a hand-edited redacted claim embeds no hash claim, so the PR does not hash as the old review (#1424)', (t) => {
  const w = scannedWorld(t, { cleanTitles: true });
  assertExit(pub(w), 0);
  const oldHash = reviewContentHash(decodeFromComment(w.fake.comments()[0].body));
  w.edit((s) => {
    s.rounds[0].items.find((i) => i.id === 'R1-S1').final.decision = 'REJECT';
    s.redacted = true; s.fullHash = oldHash; s.redactedHash = sha256(canonicalJson(s.rounds));
  });
  const r = w.cli(['comment', '--pr', '7', '--kind', 'triage']);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.equal(r.json.action, 'updated');
  assert.equal(r.json.findingsOmitted, undefined, 'the full path');
  const decoded = decodeFromComment(w.fake.comments()[0].body);
  assert.notEqual(reviewContentHash(decoded), oldHash, 'the published rounds hash as themselves');
  assert.equal(sameAsPublished({ state: decoded, hash: reviewContentHash(decoded) }, w.state()), false, 'the finalgate equality does not pass for the claim');
});

test('publish: a restored redacted copy whose PR comment is gone republishes its unchanged rounds and is then the published state (the final gate equality passes) (#1424)', (t) => {
  const w = scannedWorld(t);
  assertExit(pub(w), 0);
  const published = decodeFromComment(w.fake.comments()[0].body);
  w.edit((s) => { // a fresh checkout: the redacted copy restored from the PR
    for (const k of Object.keys(s)) delete s[k];
    Object.assign(s, structuredClone(published));
  });
  const gh = JSON.parse(readFileSync(w.fake.env.PIPELINE_FAKE_GH_STATE, 'utf8'));
  gh.comments = []; // the PR comment is deleted
  writeFileSync(w.fake.env.PIPELINE_FAKE_GH_STATE, JSON.stringify(gh));
  const r = w.cli(['comment', '--pr', '7', '--kind', 'triage']);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.equal(r.json.action, 'created');
  const now = decodeFromComment(w.fake.comments()[0].body);
  assert.equal(sameAsPublished({ state: now, hash: reviewContentHash(now) }, w.state()), true, 'the local copy hashes as what was written');
  const again = w.cli(['comment', '--pr', '7', '--kind', 'triage']);
  assertExit(again, 0, again.stdout + again.stderr);
  assert.equal(again.json.action, 'unchanged', 'a retry is not a second write');
  const shown = w.cli(['state', 'show', '--pr', '7']);
  assertExit(shown, 0, shown.stdout + shown.stderr);
  assert.equal(shown.json.source, 'local', 'in sync, not quarantined');
});

// Restores the local redacted copy (claims = the old full hash) and its baseline as they were before a republish whose write landed but whose claim adoption never ran.
function republishCrashWorld(t) {
  const w = scannedWorld(t);
  assertExit(pub(w), 0);
  const published = decodeFromComment(w.fake.comments()[0].body);
  w.edit((s) => { for (const k of Object.keys(s)) delete s[k]; Object.assign(s, structuredClone(published)); });
  const stateFile = join(w.repo.dir, '.review', 'state.json');
  const baselineFile = join(w.repo.dir, '.review', 'published-baseline.json');
  const before = { state: readFileSync(stateFile, 'utf8'), baseline: JSON.stringify({ pr: 7, hash: reviewContentHash(published) }) };
  writeFileSync(baselineFile, before.baseline);
  const readGh = () => JSON.parse(readFileSync(w.fake.env.PIPELINE_FAKE_GH_STATE, 'utf8'));
  const gh = readGh();
  gh.comments = []; // the PR comment is deleted
  writeFileSync(w.fake.env.PIPELINE_FAKE_GH_STATE, JSON.stringify(gh));
  const r = w.cli(['comment', '--pr', '7', '--kind', 'triage']);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.equal(r.json.action, 'created');
  writeFileSync(stateFile, before.state); // the process died after the POST: no claim adopted ...
  writeFileSync(baselineFile, before.baseline); // ... and no baseline written
  return { w, readGh };
}

test('publish: a retry after a republish whose write landed but whose claim was not adopted recognises its own comment and does not fail stale-publication (#1469)', (t) => {
  // Catches: the retry of a restored redacted copy throws stale-publication on the comment it itself just wrote (its hash is not the old baseline), needing `state show` by hand.
  const { w } = republishCrashWorld(t);
  const again = w.cli(['comment', '--pr', '7', '--kind', 'triage']);
  assertExit(again, 0, again.stdout + again.stderr);
  assert.equal(again.json.action, 'unchanged', 'identical rounds: nothing is written again');
  assert.equal(w.fake.comments().length, 1, 'no second triage comment');
  const baseline = JSON.parse(readFileSync(join(w.repo.dir, '.review', 'published-baseline.json'), 'utf8'));
  assert.equal(baseline.hash, reviewContentHash(w.state()), 'the baseline written is the adopted local copy\'s hash, not the old claim');
  const now = decodeFromComment(w.fake.comments()[0].body);
  assert.equal(sameAsPublished({ state: now, hash: reviewContentHash(now) }, w.state()), true, 'the local claim now matches the PR');
  const shown = w.cli(['state', 'show', '--pr', '7']);
  assertExit(shown, 0, shown.stdout + shown.stderr);
  assert.equal(shown.json.source, 'local', 'in sync, baseline written');
});

test('publish: the same retry still fails stale-publication when the PR holds DIFFERENT rounds than the restored redacted copy (#1469)', (t) => {
  // Catches: the adoption widened to any published copy, so a retry would overwrite another checkout's rounds.
  const { w, readGh } = republishCrashWorld(t);
  const other = decodeFromComment(w.fake.comments()[0].body);
  other.rounds[0].items.find((i) => i.id === 'R1-S1').final.decision = 'REJECT'; // another checkout ruled differently and published
  const g = readGh();
  g.comments[0].body = triageComment(other, { omitFindings: true });
  writeFileSync(w.fake.env.PIPELINE_FAKE_GH_STATE, JSON.stringify(g));
  const again = w.cli(['comment', '--pr', '7', '--kind', 'triage']);
  assert.equal(again.json.error, 'stale-publication');
  assert.equal(decodeFromComment(w.fake.comments()[0].body).rounds[0].items.find((i) => i.id === 'R1-S1').final.decision, 'REJECT', 'the other checkout\'s comment is untouched');
});

test('publish: the same retry still fails stale-publication when the PR holds the same redacted rounds under ANOTHER checkout\'s claim (#1469)', (t) => {
  // Catches: adopting any claim on equal redacted rounds, so a copy takes another checkout's publication (changed free text, same stand-ins) as its own and advances its baseline past it.
  const { w, readGh } = republishCrashWorld(t);
  const other = decodeFromComment(w.fake.comments()[0].body);
  other.fullHash = 'f'.repeat(64); // the other checkout's full review differs only in text the stand-ins hide
  other.redactedHash = sha256(canonicalJson(other.rounds)); // a consistent claim, so the comment hashes as its fullHash
  const g = readGh();
  g.comments[0].body = triageComment(other, { omitFindings: true });
  writeFileSync(w.fake.env.PIPELINE_FAKE_GH_STATE, JSON.stringify(g));
  const again = w.cli(['comment', '--pr', '7', '--kind', 'triage']);
  assert.equal(again.json.error, 'stale-publication');
  assert.equal(decodeFromComment(w.fake.comments()[0].body).fullHash, 'f'.repeat(64), 'the other checkout\'s comment is untouched');
});

test('review-complete: a rerun on a restored redacted copy reuses the full checkout\'s marker; another row digest posts a new one (#1535)', async (t) => {
  // Catches: the restored copy posting a newer marker with a rulingsDigest of its stand-in rows, which the full checkout's completion check then refuses.
  const w = scannedWorld(t);
  // a dismissed security item, so the marker carries rulings digests
  w.edit((s) => { Object.assign(s.rounds[0].items.find((i) => i.id === 'R1-S1'), { category: 'security', final: { decision: 'REJECT', by: 'arbiter', needsHuman: false, reason: 'unreachable' } }); });
  assertExit(pub(w), 0);
  const complete = () => {
    const r = w.cli(['review-complete', '--pr', '7']);
    assertExit(r, 0, r.stdout + r.stderr);
    return r.json;
  };
  const markers = () => w.fake.comments().filter((c) => c.body.startsWith(REVIEW_COMPLETE_MARKER));
  const { config } = await loadConfig(w.repo.dir);
  const passes = async (where) => {
    const r = await reviewCompletionCheck({ root: w.repo.dir, config, pr: 7, gh: { viewer: () => 'me', listComments: () => w.fake.comments() }, sleep: async () => {}, env: {} });
    assert.equal(r.ok, true, `${where}: ${r.detail}`);
  };
  const first = complete();
  const full = w.stateText();
  const stateFile = join(w.repo.dir, '.review', 'state.json');
  rmSync(stateFile); // another checkout: it has only the PR
  rmSync(join(w.repo.dir, '.review', 'published-baseline.json'));
  assertExit(w.cli(['state', 'show', '--pr', '7']), 0);
  assert.equal(w.state().redacted, true);
  const restored = w.stateText();

  const again = complete();
  assert.equal(again.reused, true);
  assert.equal(markers().length, 1, 'no new marker');
  assert.deepEqual(again.review, first.review, 'the record reported is the reused comment\'s');
  await passes('restored copy');
  writeFileSync(stateFile, full);
  await passes('full copy');

  const gh = JSON.parse(readFileSync(w.fake.env.PIPELINE_FAKE_GH_STATE, 'utf8'));
  const marker = gh.comments.find((c) => c.body.startsWith(REVIEW_COMPLETE_MARKER));
  marker.body = marker.body.replace(first.review.rulingsRowDigest, 'e'.repeat(64));
  writeFileSync(w.fake.env.PIPELINE_FAKE_GH_STATE, JSON.stringify(gh));
  writeFileSync(stateFile, restored);
  assert.equal(complete().posted, true);
  assert.equal(markers().length, 2, 'a marker over other rows is not reused');

  // Catches: the full checkout reusing that restored copy's marker, whose rulingsDigest its own completion check then refuses on every rerun.
  writeFileSync(stateFile, full);
  const own = complete();
  assert.equal(own.posted, true, 'the full copy never reuses a marker with another rulings digest');
  assert.equal(own.review.rulingsDigest, first.review.rulingsDigest);
  await passes('full copy over a restored copy\'s marker');
});

// The same value as a pipeline from before fingerprints published it.
const plain = (v) => JSON.parse(JSON.stringify(v).replace(/\(left out #[a-p]{16}\)/g, '(left out)'));

test('compare: the stand-in view applies only to published rounds that are themselves redacted (a round published in full keeps its text) (#1424)', () => {
  const round = (n, reason) => ({ n, toHead: String(n).repeat(40), contentHashAtToHead: String(n).repeat(64), items: [{ id: `R${n}-S1`, title: 't', final: { decision: 'ACCEPT', by: 'arbiter', needsHuman: false, reason } }] });
  const published = { redacted: true, rounds: [redactRound(round(1, 'old text')), round(2, 'newer text')] };
  assert.equal(stateExtends({ rounds: [round(1, 'old text'), round(2, 'newer text')] }, published), true, 'the hidden text is the same');
  assert.equal(stateExtends({ rounds: [round(1, 'any text'), round(2, 'newer text')] }, published), false, 'another hidden text is a real conflict (#1459)');
  assert.equal(stateExtends({ rounds: [round(1, 'any text'), round(2, 'newer text')] }, plain(published)), true, 'a plain stand-in (published before fingerprints) says nothing about the text');
  for (const p of [published, plain(published)]) assert.equal(stateExtends({ rounds: [round(1, 'old text'), round(2, 'an older reason')] }, p), false, 'a stale reason of a full round is a real conflict');
});

test('compare: a redacted copy published before the ruling stamp existed still compares as the same decisions against a full local round (#1458)', () => {
  // Catches: stamping the local view of a stamp-less published round, which would make every PR with such a copy read as "another review" (stale-publication, state show quarantine).
  const round = { n: 1, toHead: '1'.repeat(40), contentHashAtToHead: '1'.repeat(64), items: [{ id: 'R1-B1', bucket: 'BLOCKING', category: 'security', title: 't', final: { decision: 'REJECT', by: 'arbiter', needsHuman: false, reason: 'why' } }] };
  const old = { redacted: true, rounds: [redactRound(round, { stamp: false })] };
  assert.equal(old.rounds[0].items[0].rulingText, undefined);
  assert.equal(stateExtends({ rounds: [round] }, old), true);
  const current = { redacted: true, rounds: [redactRound(round)] };
  assert.match(current.rounds[0].items[0].rulingText, /^[0-9a-f]{64}$/);
  assert.equal(stateExtends({ rounds: [round] }, current), true);
});

test('compare: a published redacted round that gained one field in full still compares its hidden text as hidden (#1464)', () => {
  // Catches: one full-text field turning the whole round into a full-text comparison, so the unchanged reasons are compared with stand-ins.
  const round = { n: 1, toHead: '1'.repeat(40), contentHashAtToHead: '1'.repeat(64), items: [{ id: 'R1-S1', title: 't', final: { decision: 'ACCEPT', by: 'arbiter', needsHuman: false, reason: 'why' } }] };
  const gained = { arbiter: { failure: { cause: '', advice: 'written in full' } } };
  const published = { redacted: true, rounds: [{ ...redactRound(round), ...gained }] };
  assert.equal(stateExtends({ rounds: [{ ...round, ...gained }] }, published), true);
});

test('redaction: a legacy malfunction reason (no cause yet) keeps its cause, also on an overruled final (#1424)', () => {
  const final = { decision: 'FOLLOW-UP', by: 'arbiter', needsHuman: true, reason: 'invalid judge output' };
  assert.equal(needsHumanCause({ final }), 'invalid-judge');
  const copy = redactItem({ id: 'R1-S1', final });
  assert.equal(shownText(copy.final.reason), '(left out)');
  assert.equal(needsHumanCause(copy), 'invalid-judge');
  const ruled = redactItem({ id: 'R1-S2', final: { decision: 'ACCEPT', by: 'claude', needsHuman: false, reason: 'ok', claude: { overruled: { ...final } } } });
  assert.equal(ruled.final.claude.overruled.cause, 'invalid-judge', 'the overruled final keeps it too');
});

test('publish: a rerun after a stand-in follow-up issue reuses it by its marker and files no second one (#1424)', (t) => {
  const w = scannedWorld(t);
  assertExit(pub(w), 0);
  const [filed] = issueBodies(w);
  w.edit((s) => { delete s.rounds[0].items.find((i) => i.id === 'R1-S2').followupIssue; }); // the URL never reached the state
  w.fake.setScript([
    ...JSON.parse(readFileSync(w.fake.env.PIPELINE_FAKE_GH_SCRIPT, 'utf8')).filter((e) => !e.match.includes('creator=me')),
    { match: `^api repos/${w.slug}/issues\\?creator=me&state=all&per_page=100 --paginate`, stdoutJson: [{ number: 31, html_url: w.issueUrl(31), state: 'open', body: filed.body, user: { login: 'me' } }] },
  ]);
  const again = pub(w);
  assertExit(again, 0, again.stdout + again.stderr);
  assert.equal(issueBodies(w).length, 1, 'no second issue');
  assert.equal(w.item('R1-S2').followupIssue, w.issueUrl(31));
});

// ---- #1460: a refused file path at round level must not block publishing ----------------------------------------------------------------

const BAD_PATH = `src/${PLANTED}.js`;
const roundPaths = (file) => ({
  fableRequired: true, fableReasons: ['high risk', `sensitive path: ${file}`, `default branch range: base config: sensitive path: ${file}`], sensitivePaths: [file], conflicted: [file], conflictedCount: 1,
  records: [{ path: file, types: ['CONFLICT (contents)'], messages: [`merge conflict in ${file}`], stages: { 1: { mode: '100644', oid: 'a'.repeat(40) } }, heads: [{ path: file, absent: true }] }],
  blocks: [{ path: file, block: 1, droppedTheirs: 2 }],
});
const triage = (w) => w.cli(['comment', '--pr', '7', '--kind', 'triage']);
const published = (w) => decodeFromComment(w.fake.comments()[0].body);

test('publish: a refused file path at round level is left out by the second fallback, and the full copy is still the published review (#1460)', (t) => {
  // Catches: both copies refused, so nothing is published; or the full local copy read as another review (rewritten every time, quarantined by state show).
  const w = scannedWorld(t, { cleanTitles: true });
  w.edit((s) => { Object.assign(s.rounds[0], roundPaths(BAD_PATH)); });
  const r = triage(w);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.equal(r.json.findingsOmitted, true);
  const copy = published(w);
  assert.ok(!w.fake.comments()[0].body.includes(PLANTED) && !JSON.stringify(copy).includes(PLANTED));
  const [round] = copy.rounds;
  const seen = plain(round);
  assert.equal(round.pathsOmitted, true);
  assert.deepEqual(seen.fableReasons, ['high risk', 'sensitive path: (left out)', 'default branch range: base config: sensitive path: (left out)']);
  assert.deepEqual(seen.blocks, [{ path: '(left out)', block: 1, droppedTheirs: 2 }]);
  assert.deepEqual([seen.conflicted, seen.records[0].stages[1].oid, seen.records[0].heads], [['(left out)'], 'a'.repeat(40), [{ path: '(left out)', absent: true }]]);
  assert.deepEqual(redactRound(round, { omitPaths: true }), round, 'idempotent');
  assert.equal(...comparableRounds(w.state().rounds[0], round).map(canonicalJson), 'the comparison state uses');
  assert.equal(triage(w).json.action, 'unchanged');
  const shown = w.cli(['state', 'show', '--pr', '7']);
  assert.equal(shown.json.source, 'local', shown.stdout + shown.stderr);
  assert.deepEqual(w.state().rounds[0].sensitivePaths, [BAD_PATH], 'the full copy is kept');
  // Catches: a restored copy that names a path the PR does not show, under the published hash claim, passing as the published review (with or without the marker).
  const pr = { state: copy, hash: reviewContentHash(copy) };
  const claims = (change) => { const s = structuredClone(copy); change(s.rounds[0]); s.redactedHash = sha256(canonicalJson(s.rounds)); return s; };
  assert.equal(sameAsPublished(pr, claims(() => {})), true, 'a restored copy as it came');
  for (const change of [(x) => { x.sensitivePaths = ['src/other.js']; }, (x) => { x.sensitivePaths = ['src/other.js']; delete x.pathsOmitted; }]) {
    assert.equal(reviewContentHash(claims(change)), pr.hash);
    assert.equal(sameAsPublished(pr, claims(change)), false);
  }
  w.edit((s) => { s.rounds[0].items.find((i) => i.id === 'R1-S1').final.decision = 'REJECT'; });
  assert.equal(triage(w).json.action, 'updated');
  assert.equal(published(w).rounds[0].items.find((i) => i.id === 'R1-S1').final.decision, 'REJECT');
});

test('publish: the first fallback keeps the round paths and carries no marker (#1460)', (t) => {
  // Catches: paths dropped from a published review whose refused text was only the findings.
  const w = scannedWorld(t);
  w.edit((s) => { Object.assign(s.rounds[0], roundPaths('src/clean.js')); });
  assertExit(triage(w), 0);
  const [round] = published(w).rounds;
  assert.equal(round.pathsOmitted, undefined);
  assert.deepEqual([round.sensitivePaths, round.blocks[0].path], [['src/clean.js'], 'src/clean.js']);

  // Catches: a local copy that names another path but claims the marker and the published hash passing as the published review (the final gate's equality).
  const held = published(w);
  const edited = structuredClone(held);
  Object.assign(edited.rounds[0], { sensitivePaths: ['src/other.js'], pathsOmitted: true });
  edited.redactedHash = sha256(canonicalJson(edited.rounds));
  assert.equal(reviewContentHash(edited), reviewContentHash(held), 'the claim itself is taken');
  assert.equal(sameAsPublished({ state: held, hash: reviewContentHash(held) }, edited), false);
});

test('publish: a restored copy whose paths are now refused settles on what it wrote instead of rewriting it every time (#1460)', (t) => {
  // Catches: the restored copy keeps its old hash claim, so the PR and this copy never hash alike again (the final gate cannot pass).
  const w = scannedWorld(t);
  assertExit(pub(w), 0);
  const copy = published(w);
  w.edit((s) => {
    for (const k of Object.keys(s)) delete s[k];
    Object.assign(s, structuredClone(copy));
    s.rounds[0].sensitivePaths = [BAD_PATH];
    s.redactedHash = sha256(canonicalJson(s.rounds));
  });
  const gh = JSON.parse(readFileSync(w.fake.env.PIPELINE_FAKE_GH_STATE, 'utf8'));
  writeFileSync(w.fake.env.PIPELINE_FAKE_GH_STATE, JSON.stringify({ ...gh, comments: [] }));
  const files = ['state.json', 'published-baseline.json'].map((name) => join(w.repo.dir, '.review', name));
  const before = files.map((f) => readFileSync(f, 'utf8'));
  assert.equal(triage(w).json.action, 'created');
  assert.equal(triage(w).json.action, 'unchanged');
  files.forEach((f, i) => writeFileSync(f, before[i])); // a crash right after the write (#1469): the retry knows its own comment, no stale-publication
  assert.equal(triage(w).json.action, 'unchanged');
  assert.equal(reviewContentHash(w.state()), reviewContentHash(published(w)));
});

// ---- §4: the two side-by-side pairs serialise ------------------------------------------------------------------------------------------

const run = (w, args, env) => new Promise((resolveRun) => {
  const child = spawn(process.execPath, [bin, ...args], { cwd: w.repo.dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.on('close', (code) => { let json = null; try { json = JSON.parse(out); } catch { /* leave null */ } resolveRun({ code, json, out }); });
});

test('lock check: cost --from-transcript ∥ arbiter apply, and cost implementer ∥ state mark-implemented, run side by side as real CLI processes without admission errors', async (t) => {
  const w = world(t);
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cp-pairs-')));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(root, 'review-leases'), { recursive: true });
  const transcript = join(root, 'transcript.jsonl');
  writeFileSync(transcript, `${JSON.stringify({ message: { model: 'claude-sonnet-4-5', usage: { input_tokens: 10, output_tokens: 5 } } })}\n`);
  const env = {
    ...process.env, ...w.fake.env, PIPELINE_LOCK_DIR: join(w.scratch, 'locks'), HOME: home, USERPROFILE: home,
    PIPELINE_REVIEW_LEASE_DIR: join(root, 'review-leases'), PIPELINE_MACHINE_ID: 'machine-pairs', CLAUDECODE: '1',
  };
  const lease = /^(update-in-progress|review-lease|admission)/;
  const pairs = [
    [['cost', '--pr', '7', '--phase', 'review', '--role', 'judge', '--round', '1', '--from-transcript', transcript], ['arbiter', 'apply', '--round', '1', '--tag', 'no-such-tag']],
    [['cost', '--pr', '7', '--phase', 'review', '--role', 'implementer', '--round', '1', '--input', '10', '--output', '5', '--model', 'claude-sonnet-4-5'], ['state', 'mark-implemented', '--ids', 'R1-S1']],
  ];
  for (const [a, b] of pairs) {
    const [ra, rb] = await Promise.all([run(w, a, env), run(w, b, env)]);
    for (const r of [ra, rb]) {
      assert.ok(r.json, `printed JSON: ${r.out}`);
      assert.doesNotMatch(String(r.json.error ?? ''), lease, JSON.stringify(r.json).slice(0, 300));
      assert.doesNotMatch(String(r.json.message ?? ''), /admission|lock/i, r.out.slice(0, 300));
    }
  }
  assert.ok(readdirSync(join(root, 'review-leases')).length >= 1, 'leases were really on');
});

// ---- two checkouts over one redacted publication (#1459, #1924, #1464) ------------------------------------------------------------------
// One repository directory plays both checkouts: a "checkout" is its two review files, swapped in and out.
const reviewFiles = (w) => ['state.json', 'published-baseline.json'].map((name) => join(w.repo.dir, '.review', name));
const snapshot = (w) => reviewFiles(w).map((f) => readFileSync(f, 'utf8'));
const use = (w, files) => reviewFiles(w).forEach((f, i) => writeFileSync(f, files[i]));
const show = (w, ...more) => { const r = w.cli(['state', 'show', '--pr', '7', ...more]); assertExit(r, 0, r.stdout + r.stderr); return r.json; };
const publishes = (w) => { const r = triage(w); assertExit(r, 0, r.stdout + r.stderr); return r.json; };
const refusedStale = (w) => { const r = triage(w); assertExit(r, 1, r.stdout + r.stderr); assert.equal(r.json.error, 'stale-publication'); };
// Checkout A (holds the text) publishes redacted; -> A's review files.
function redactedPublication(t) {
  const w = scannedWorld(t);
  assert.equal(publishes(w).findingsOmitted, true);
  return { w, a: snapshot(w) };
}
// A fresh checkout restored from the PR (no local state); -> its review files.
const restoredCopy = (w) => { for (const f of reviewFiles(w)) rmSync(f); assert.equal(show(w).source, 'published'); return snapshot(w); };
const mark = (w) => w.edit((s) => { s.rounds[0].items.find((i) => i.id === 'R1-S1').implemented = true; });
const reword = (w, reason) => w.edit((s) => { s.rounds[0].items.find((i) => i.id === 'R1-S1').final.reason = reason; });
const GRANT = { grantId: 'a'.repeat(16), k: 2, quote: 'extra round', ownerTs: '2026-11-01T00:00:00.000Z' };
const marked = (w) => published(w).rounds[0].items.find((i) => i.id === 'R1-S1').implemented === true;
const first = (state) => state.rounds[0].items.find((i) => i.id === 'R1-S1');
// Puts `state` in the triage comment; legacyPublication: what the PR holds as a pipeline from before fingerprints wrote it (-> that state).
const post = (w, state) => {
  const gh = JSON.parse(readFileSync(w.fake.env.PIPELINE_FAKE_GH_STATE, 'utf8'));
  gh.comments[0].body = triageComment(state, { omitFindings: true });
  writeFileSync(w.fake.env.PIPELINE_FAKE_GH_STATE, JSON.stringify(gh));
};
const legacyPublication = (w) => {
  const old = plain(published(w));
  old.redactedHash = sha256(canonicalJson(old.rounds));
  post(w, old);
  return old;
};

for (const [who, other] of [['that holds the text', () => {}], ['restored from the PR', restoredCopy]]) {
  test(`publish: an unpublished mark survives another checkout ${who} publishing only an owner grant (#1459)`, (t) => {
    // Catches: the grant-only advance read as a changed decision (stand-ins hashed against full text), so state show quarantines the unpublished work.
    const { w, a } = redactedPublication(t);
    other(w);
    w.edit((s) => { s.rounds[0].ownerGrant = GRANT; s.rounds[0].admission = 'owner'; });
    publishes(w);
    use(w, a);
    mark(w);
    const shown = show(w);
    assert.deepEqual([shown.source, shown.grantsRestored, shown.quarantinedTo], ['local-ahead', [1], undefined]);
    publishes(w);
    assert.equal(marked(w), true);
    assert.equal(published(w).rounds[0].ownerGrant.grantId, GRANT.grantId);
  });
}

test('publish: a restored copy with a pending mark publishes after another copy republished the same rounds under another hash claim', (t) => {
  // Catches: the same hidden text read as another review because the hash claim differs, so the restored copy can never publish its work.
  const { w } = redactedPublication(t);
  const c = restoredCopy(w);
  const gh = JSON.parse(readFileSync(w.fake.env.PIPELINE_FAKE_GH_STATE, 'utf8'));
  gh.comments = []; // the comment is deleted, and another restored copy writes it again: the same rounds, claiming their own hash
  writeFileSync(w.fake.env.PIPELINE_FAKE_GH_STATE, JSON.stringify(gh));
  publishes(w);
  use(w, c);
  mark(w);
  publishes(w);
  assert.equal(marked(w), true);
});

test('publish: a restored copy does not publish over a changed hidden reason; state show restores it and the redone mark publishes', (t) => {
  // Catches: placeholders that look alike whatever they hide, so the pending mark replaces another checkout's reason (or the copy is never restored).
  const { w, a } = redactedPublication(t);
  const c = restoredCopy(w);
  use(w, a);
  reword(w, 'reworded');
  publishes(w);
  const now = w.fake.comments()[0].body;
  use(w, c);
  mark(w);
  refusedStale(w);
  assert.equal(w.fake.comments()[0].body, now, 'the PR is untouched');
  assert.equal(show(w).source, 'quarantined');
  mark(w);
  publishes(w);
  assert.equal(marked(w), true);
});

for (const [when, trailing] of [['nothing pending', () => {}], ['a trailing round', (w) => w.edit((s) => { s.rounds.push({ ...s.rounds[0], n: 2, toHead: 'b'.repeat(40), contentHashAtToHead: 'c'.repeat(64), items: [] }); })]]) {
  test(`state show: a full copy with ${when} is not left silently unable to publish after another copy changed a reason under the redaction (#1924)`, (t) => {
    // Catches: source local with no warning, then stale-publication for ever.
    const { w, a } = redactedPublication(t);
    reword(w, 'reworded');
    publishes(w);
    use(w, a);
    trailing(w);
    assert.equal(show(w).source, 'quarantined');
    mark(w);
    publishes(w);
    assert.equal(marked(w), true);
  });
}

test('state show: a full copy that differs only in a hidden text no decision compares is told it cannot publish, and the named remedy works (#1924)', (t) => {
  // Catches: the dead end left silent, or a remedy that does not lead to a copy that can publish.
  const { w, a } = redactedPublication(t);
  w.edit((s) => { s.rounds[0].items[0].detail = 'another detail'; });
  publishes(w);
  use(w, a);
  const shown = show(w);
  assert.equal(shown.source, 'local');
  assert.match(shown.warnings.join('\n'), /cannot publish.*git worktree add --detach <new folder> HEAD.*pipeline state show --pr 7 --repo <new folder>/s);
  refusedStale(w);
  const dir = join(w.scratch, 'clean');
  w.repo.git(['worktree', 'add', '--detach', dir, 'HEAD']);
  assert.equal(show(w, '--repo', dir).source, 'published');
  const r = w.cli(['comment', '--pr', '7', '--kind', 'triage', '--repo', dir]);
  assertExit(r, 0, r.stdout + r.stderr);
});

test('publish: a review published with plain stand-ins stays local for the full and the restored copy, both publish, and a changed one is still refused', (t) => {
  // Catches: copies published before fingerprints quarantined or locked out after the update, or two plain publications taken for the same review.
  const { w, a } = redactedPublication(t);
  const old = legacyPublication(w);
  use(w, [a[0], JSON.stringify({ pr: 7, hash: old.fullHash })]);
  const full = show(w);
  assert.deepEqual([full.source, full.warnings], ['local', undefined]);
  mark(w);
  publishes(w);
  post(w, old);
  const c = restoredCopy(w);
  assert.equal(show(w).source, 'local');
  mark(w);
  publishes(w);
  use(w, c);
  mark(w);
  post(w, { ...old, fullHash: 'd'.repeat(64) }); // another plain publication: its text is unknown
  refusedStale(w);
});

for (const [kind, baseline] of [['a baseline with a content key', (b) => b], ['a baseline without one', ({ key: _key, ...b }) => b]]) {
  test(`state show: an admission another checkout corrected on a round without a grant is not published back, with ${kind} (#1459)`, (t) => {
    // Catches: the baseline following the PR with nothing adopted, so this copy's next publication writes its old admission over the corrected one.
    const w = scannedWorld(t, { cleanTitles: true });
    w.edit((s) => { s.rounds[0].admission = 'auto-extra'; });
    publishes(w);
    const a = snapshot(w);
    assert.ok(JSON.parse(a[1]).key);
    restoredCopy(w);
    w.edit((s) => { s.rounds[0].admission = 'normal'; });
    publishes(w);
    use(w, [a[0], JSON.stringify(baseline(JSON.parse(a[1])))]);
    show(w);
    refusedStale(w);
    assert.equal(published(w).rounds[0].admission, 'normal');
  });
}

test('state show: a copy holding plain stand-ins does not take a reason another copy changed for the one it saw (#1459)', (t) => {
  // Catches: the old copy's baseline following the PR, so its next publication puts the plain stand-in over the new reason.
  const { w, a } = redactedPublication(t);
  const old = legacyPublication(w);
  const c = restoredCopy(w);
  use(w, [a[0], JSON.stringify({ pr: 7, hash: old.fullHash })]);
  reword(w, 'reworded');
  publishes(w);
  const reworded = first(published(w)).final.reason;
  use(w, c);
  show(w);
  mark(w);
  triage(w); // refused, or publishes the copy state show restored
  assert.equal(first(published(w)).final.reason, reworded);
});

const WAITS = { decision: 'REJECT', by: 'arbiter', needsHuman: true, reason: 'arbiter low confidence', cause: 'low-confidence' };
const ruledAt = '2026-11-01T00:00:00.000Z';
for (const [what, published0, rule, by] of [
  ['owner deferral', null, (i) => applyOwnerRuling(i, { decision: 'FOLLOW-UP', reason: 'not now', ownerQuote: 'R1-S1: follow-up', ruledAt }), 'owner'],
  ['Claude ruling', WAITS, (i) => applyClaudeRuling(i, { decision: 'ACCEPT', reason: 'real', ruledAt }), 'claude'],
]) {
  test(`publish: an interrupted ${what} over a publication with plain stand-ins stays local and publishes (#1459)`, (t) => {
    // Catches: the replaced final keeps its fingerprint inside 'overruled' while the published one is plain, so state show quarantines the unpublished ruling.
    const w = scannedWorld(t);
    if (published0) w.edit((s) => { first(s).final = published0; });
    publishes(w);
    const a = snapshot(w);
    const old = legacyPublication(w);
    use(w, [a[0], JSON.stringify({ pr: 7, hash: old.fullHash })]);
    w.edit((s) => { s.rounds[0].items = s.rounds[0].items.map((i) => (i.id === 'R1-S1' ? rule(i) : i)); });
    assert.equal(show(w).source, 'local-ahead');
    publishes(w);
    assert.equal(first(published(w)).final.by, by);
  });
}

test('state show: rounds held in another order than the PR\'s do not move the baseline (#1459)', (t) => {
  // Catches: the next publication writing the reversed order, which changes the counted ordinal an owner grant was approved for.
  const w = scannedWorld(t, { cleanTitles: true });
  w.edit((s) => { s.rounds.push({ ...s.rounds[0], n: 2, toHead: 'b'.repeat(40), contentHashAtToHead: 'c'.repeat(64), items: [] }); });
  publishes(w);
  w.edit((s) => { s.rounds.reverse(); });
  writeFileSync(reviewFiles(w)[1], JSON.stringify({ pr: 7, hash: 'd'.repeat(64) }));
  show(w);
  refusedStale(w);
  assert.deepEqual(published(w).rounds.map((r) => r.n), [1, 2]);
});

test('state show: a local round between published ones does not move the baseline; one after them does (#1459)', (t) => {
  // Catches: local [1,3,2] accepted, so the next publication moves round 2 from counted ordinal 2 to 3, the one an owner grant was approved for.
  const w = scannedWorld(t, { cleanTitles: true });
  const round = (s, n) => ({ ...s.rounds[0], n, toHead: String(n).repeat(40), contentHashAtToHead: String(n).repeat(64), items: [] });
  w.edit((s) => { s.rounds.push(round(s, 2)); });
  publishes(w);
  const [state] = snapshot(w);
  const staleBaseline = JSON.stringify({ pr: 7, hash: 'd'.repeat(64) });
  w.edit((s) => { s.rounds.splice(1, 0, round(s, 3)); });
  writeFileSync(reviewFiles(w)[1], staleBaseline);
  show(w);
  refusedStale(w);
  assert.deepEqual(published(w).rounds.map((r) => r.n), [1, 2]);
  use(w, [state, staleBaseline]);
  w.edit((s) => { s.rounds.push(round(s, 3)); });
  show(w);
  publishes(w);
  assert.deepEqual(published(w).rounds.map((r) => r.n), [1, 2, 3]);
});

test('state show: a local round that fills a gap in the published numbers is no trailing round: the baseline stays (#1459)', (t) => {
  // Catches: local [1,3,2] over published [1,3] taken for "equal plus a trailing round", so the next publication writes round 2 into a history that never held it.
  const w = scannedWorld(t, { cleanTitles: true });
  const round = (s, n) => ({ ...s.rounds[0], n, toHead: String(n).repeat(40), contentHashAtToHead: String(n).repeat(64), items: [] });
  w.edit((s) => { s.rounds.push(round(s, 3)); });
  publishes(w);
  w.edit((s) => { s.rounds.push(round(s, 2)); });
  writeFileSync(reviewFiles(w)[1], JSON.stringify({ pr: 7, hash: 'd'.repeat(64) }));
  show(w);
  refusedStale(w);
  assert.deepEqual(published(w).rounds.map((r) => r.n), [1, 3]);
});

// The environment of a machine with no usable fingerprint key: the named file is not a key.
const noKey = (w) => { const file = join(w.scratch, 'not-a-key'); writeFileSync(file, 'not a key'); return { PIPELINE_TEXT_KEY_FILE: file }; };
// A restored copy rules on R1-S1 and publishes it in full (its hidden title stays a fingerprint), then rewords and publishes again; -> the older checkout's review files.
function readableReasonPublications(t) {
  const { w } = redactedPublication(t);
  restoredCopy(w);
  reword(w, 'old');
  publishes(w);
  const stale = snapshot(w);
  reword(w, 'new');
  publishes(w);
  assert.match(first(published(w)).title, /^\(left out #[a-p]{16}\)$/);
  assert.equal(first(published(w)).final.reason, 'new');
  return { w, stale };
}

test('publish: with no usable key, a checkout with no baseline does not publish over a changed readable reason (#1459)', (t) => {
  // Catches: both reasons redacted to the same plain stand-in for the comparison, so the old reason reads as extending the new one and is written over it.
  const { w, stale } = readableReasonPublications(t);
  use(w, stale);
  rmSync(reviewFiles(w)[1]);
  const r = w.cli(['comment', '--pr', '7', '--kind', 'triage'], noKey(w));
  assert.equal(r.json.error, 'stale-publication', r.stdout + r.stderr);
  assert.equal(first(published(w)).final.reason, 'new');
});

test('state show: with no usable key, a stale baseline does not move over a changed readable reason (#1459)', (t) => {
  // Catches: `state show` advancing the stale baseline, after which the next publication writes the old reason over the new one.
  const { w, stale } = readableReasonPublications(t);
  use(w, stale);
  const env = noKey(w);
  assertExit(w.cli(['state', 'show', '--pr', '7'], env), 0);
  w.cli(['comment', '--pr', '7', '--kind', 'triage'], env);
  assert.equal(first(published(w)).final.reason, 'new');
});

test('compare: with no usable key, a hash claim over another readable text is not the published review (#1459)', (t) => {
  // Catches: free text ignored by the comparison, so a hand-set `fullHash` claim with other text passes the final gate's equality.
  const dir = mkdtempSync(join(tmpdir(), 'cp-nokey-'));
  const before = process.env.PIPELINE_TEXT_KEY_FILE;
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    if (before === undefined) delete process.env.PIPELINE_TEXT_KEY_FILE;
    else process.env.PIPELINE_TEXT_KEY_FILE = before;
  });
  writeFileSync(join(dir, 'bad'), 'not a key');
  process.env.PIPELINE_TEXT_KEY_FILE = join(dir, 'bad');
  const rounds = (reason) => [{ n: 1, toHead: '1'.repeat(40), contentHashAtToHead: '1'.repeat(64), items: [{ id: 'R1-S1', title: 't', final: { decision: 'ACCEPT', by: 'arbiter', needsHuman: false, reason } }] }];
  const held = { redacted: true, rounds: rounds('one') };
  const claim = { redacted: true, rounds: rounds('two'), fullHash: reviewContentHash(held), redactedHash: sha256(canonicalJson(rounds('two'))) };
  assert.equal(reviewContentHash(claim), reviewContentHash(held), 'the claim itself is taken');
  assert.equal(sameAsPublished({ state: held, hash: reviewContentHash(held) }, claim), false);
});

test('redaction: the fingerprint is keyed, so a reader cannot test a guess; with no usable key the stand-in is plain (#1459)', (t) => {
  // Catches: a short withheld text (a path, a name) confirmed from the public comment by hashing guesses, or the unkeyed hash as a fallback.
  const dir = mkdtempSync(join(tmpdir(), 'cp-key-'));
  const before = process.env.PIPELINE_TEXT_KEY_FILE;
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    if (before === undefined) delete process.env.PIPELINE_TEXT_KEY_FILE;
    else process.env.PIPELINE_TEXT_KEY_FILE = before;
  });
  const under = (...file) => { process.env.PIPELINE_TEXT_KEY_FILE = join(dir, ...file); return standInFor('src/pay.js'); };
  const unkeyed = `(left out #${sha256('src/pay.js').slice(0, 16).replace(/[0-9]/g, (d) => 'ghijklmnop'[d])})`;
  const [a, b] = [under('a'), under('b')];
  assert.match(a, /^\(left out #[a-p]{16}\)$/);
  assert.equal(new Set([a, b, unkeyed]).size, 3);
  assert.equal(under('a'), a);
  if (process.platform !== 'win32') assert.equal(statSync(join(dir, 'a')).mode & 0o777, 0o600);
  writeFileSync(join(dir, 'bad'), 'not a key');
  assert.deepEqual([under('bad'), under('bad', 'below-a-file')], ['(left out)', '(left out)']);
  assert.equal(readFileSync(join(dir, 'bad'), 'utf8'), 'not a key', 'a malformed file is not overwritten');
});

test('publish: the fingerprint key reaches neither the PR, the state nor the output (#1459)', (t) => {
  // Catches: the key published, which gives a reader the guess test back.
  const w = scannedWorld(t);
  const file = join(w.scratch, 'text-key');
  const r = w.cli(['comment', '--pr', '7', '--kind', 'triage'], { PIPELINE_TEXT_KEY_FILE: file });
  assertExit(r, 0, r.stdout + r.stderr);
  const key = readFileSync(file, 'utf8').trim();
  assert.match(key, /^[0-9a-f]{64}$/);
  const out = [w.fake.comments()[0].body, JSON.stringify(published(w)), w.stateText(), r.stdout, r.stderr].join('\n');
  assert.ok(!out.includes(key));
});

test('redaction: fingerprints lift the state to version 19 only in a redacted copy, and a Rulings row never shows one', () => {
  // Catches: an older install re-redacting fingerprints, or a restored copy's shown row no longer matching the one the owner clicked.
  const round = { n: 1, toHead: '1'.repeat(40), contentHashAtToHead: '1'.repeat(64), items: [{ id: 'R1-B1', bucket: 'BLOCKING', category: 'security', title: 't', final: { decision: 'REJECT', by: 'arbiter', needsHuman: false, reason: 'why' } }] };
  const redacted = redactRound(round);
  assert.match(redacted.items[0].title, /^\(left out #[a-p]{16}\)$/);
  assert.equal(requiredStateVersion({ redacted: true, rounds: [redacted] }), 19);
  assert.equal(requiredStateVersion({ rounds: [redacted] }), 1);
  assert.equal(requiredStateVersion({ redacted: true, rounds: [{ ...redacted, items: [{ ...redacted.items[0], title: '(left out)', final: { ...redacted.items[0].final, reason: '(left out)' } }] }] }), 16);
  const [row] = rulingsInventory({ redacted: true, rounds: [redacted] }).rows;
  assert.ok(row.endsWith('"(left out)" · why: (left out)'), row);
});
