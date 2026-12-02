// `P merge` in queue mode (GitHub requires a merge queue on the base): enqueue the approved head, watch it, re-queue once. Through the real
// CLI against a stateful fake gh (test/fixtures/fake-gh-queue.mjs: GitHub's queue as a list of phases between enqueues). The hold half
// of the route (a lifted needs-human label) is covered by owner-go-hold-queue.test.mjs. A repo WITHOUT a queue is covered by the existing
// merge tests, which stay unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OWNER_ENTRY, mergeRequest, ownerSays } from './helpers/owner-go.mjs';
import { BASE_SHA, MERGE_SHA, PR, QUEUE_AWARE_SHA, bump, cli, scenario, ymlFor } from './helpers/gate-env.mjs';
import { assertExit } from './helpers/assert-exit.mjs';
import { writeSummaryComment } from '../pipeline/lib/summary-comment.mjs';
import { holdFiles, holdYml, holdCalls } from './helpers/merge-hold-env.mjs';
import { beginAttempt, confirmAttempt, endRecord, noteRemoval, openRecord, readQueueRecord, setHold } from '../pipeline/lib/merge-queue.mjs';
import { preMergeProblems } from '../pipeline/lib/finalgate.mjs';
import { gateFreshSince, recheckGated } from '../pipeline/lib/queue-route.mjs';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-gh-queue.mjs');
const QUEUE_COMMIT = 'b'.repeat(40);
const QUEUE_COMMIT_2 = 'e'.repeat(40);
const STAMP = new Date().toISOString();

// ---- GitHub's side -----------------------------------------------------------------------------------------------------------

const node = (head, over = {}) => ({ id: 'PR_node12', state: 'OPEN', headRefOid: head, isMergeQueueEnabled: true, mergeCommit: null, mergeQueueEntry: null, ...over });
const queuedNode = (head, position = 1) => node(head, { mergeQueueEntry: { id: 'MQE_1', state: 'AWAITING_CHECKS', position, enqueuedAt: STAMP, headCommit: { oid: QUEUE_COMMIT } } });
const mergedNode = (head) => node(head, { state: 'MERGED', mergeCommit: { oid: MERGE_SHA } });
const added = () => ({ __typename: 'AddedToMergeQueueEvent', createdAt: STAMP, actor: { login: 'owner' } });
const removed = (reason, before = QUEUE_COMMIT) => ({ __typename: 'RemovedFromMergeQueueEvent', createdAt: STAMP, reason, actor: { login: 'github-merge-queue' }, beforeCommit: { oid: before } });
const reply = (pr, events = []) => ({ pr, events });
// What GitHub shows at one moment, as a function of the PR head (the test's head is only known once the repo exists).
const Q = (position = 1, events = [added()]) => (h) => reply(queuedNode(h, position), events); // queued
const M = () => (h) => reply(mergedNode(h)); // merged
const OUT = (events) => (h) => reply(node(h), events); // not queued (removed, per the events)

const extraGh = (head, more = []) => [
  { match: '^pr view 12 --json state,labels', stdoutJson: { state: 'OPEN', labels: [] } },
  { match: '^api repos/acme/widgets --jq \\.id$', stdout: '4242\n' },
  { match: `commits/${QUEUE_COMMIT}/check-runs`, stdoutJson: [{ name: 'ci', conclusion: 'failure' }, { name: 'lint', conclusion: 'success' }] },
  { match: `commits/${QUEUE_COMMIT}/statuses`, stdoutJson: [] },
  { match: `commits/${QUEUE_COMMIT_2}/check-runs`, stdoutJson: [{ name: 'e2e', conclusion: 'timed_out' }] },
  { match: `commits/${QUEUE_COMMIT_2}/statuses`, stdoutJson: [] },
  ...more,
];

// A PR with a queue: phase 0 is what GitHub shows before any enqueue (not queued); each enqueue moves to the next phase of `after`.
const stateFile = () => join(mkdtempSync(join(tmpdir(), 'cp-queue-state-')), 'queue.json');
const FAKE_ENQUEUE = [
  "import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
  "mkdirSync('.review', { recursive: true });",
  "appendFileSync('.review/merge-calls.log', `${process.argv.slice(2).join(' ')}\\n`);",
  "if (process.env.FAKE_ENQUEUE_FAIL) { process.stderr.write('boom: the queue refused this\\n'); process.exit(1); }",
  "const f = process.env.PIPELINE_FAKE_GH_QUEUE;",
  "const st = JSON.parse(readFileSync(f, 'utf8'));",
  "st.phase += 1; st.idx = 0; st.last = 0;",
  "writeFileSync(f, JSON.stringify(st));",
  '',
].join('\n');

function world({ route = 'gated', command = 'default', hold = false, after = [], gh = {}, enqueueFail, env: extraEnv = {} } = {}) {
  const file = stateFile();
  const timing = { PIPELINE_QUEUE_POLL_MS: '20', PIPELINE_QUEUE_CONFIRM_MS: '400', PIPELINE_QUEUE_CONFIRM_POLL_MS: '20', PIPELINE_QUEUE_WAIT_MS: '2500', ...extraEnv };
  const env = { PIPELINE_GH: `node "${FAKE}"`, PIPELINE_FAKE_GH_QUEUE: file, ...timing };
  const baseYml = hold ? holdYml() : ymlFor();
  let yml = baseYml;
  if (command === 'default') yml = baseYml.replace(/ {2}command: .*\n/, '');
  else if (command !== 'custom') yml = baseYml.replace('node scripts/fake-merge.mjs {pr} {sha}', command);
  const unique = (repo) => { bump(repo); repo.write('.salt', randomUUID()); };
  const owner = route === 'owner-go';
  const s = scenario({
    yml, baseFiles: { 'scripts/fake-enqueue.mjs': FAKE_ENQUEUE, ...(hold ? holdFiles : {}) }, env, change: unique, ...(owner ? { report: null, state: null } : {}),
    gh: { queue: true, ...gh, extra: [...extraGh(), ...(gh.extra ?? [])] },
  });
  const phases = [[OUT([])], ...after].map((p) => p.map((make) => make(s.head)));
  const q = {
    file,
    write: (st) => writeFileSync(file, JSON.stringify(st)),
    read: () => JSON.parse(readFileSync(file, 'utf8')),
    set(patch) { q.write({ ...q.read(), ...patch }); },
    // Replace what GitHub shows from now on (phase 0 = the first of `next`).
    show(...next) { q.set({ phase: 0, idx: 0, last: 0, phases: next.map((p) => p.map((make) => make(s.head))) }); },
  };
  q.write({ phase: 0, idx: 0, last: 0, enqueues: 0, phases, ...(enqueueFail ? { enqueueFail } : {}) });
  const calls = (needle) => s.fake.calls().filter((c) => c.argv.join(' ').includes(needle));
  const enqueueCalls = () => calls('mutation Enqueue');
  const dequeueCalls = () => calls('mutation Dequeue');
  const record = () => readQueueRecord(s.repo.dir, PR);
  const run = (extra = {}) => (owner
    ? cli(['merge', '--pr', String(PR), '--owner-go'], { dir: s.repo.dir, fake: s.fake, env: { ...s.env, ...extra } })
    : s.merge(extra));
  if (!owner) assertExit(s.gate(), 0);
  return { ...s, q, enqueueCalls, dequeueCalls, record, run, owner };
}
const approve = (t, s, head = s.head) => ownerSays(t, 'merge', mergeRequest(PR, head, 'none'));
const lines = (s) => s.fake.lines();
const never = (s, re, why) => assert.ok(!lines(s).some((l) => re.test(l)), why);

// ---- the plan's tests ---------------------------------------------------------------------------------------------------------

test('queue on, behind base, green: enqueued (pinned to the approved head), merged; no update-branch PUT, no hold command', () => {
  const s = world({ command: 'default', hold: true, gh: { behindBy: 2, mergeStateStatus: 'BEHIND' }, after: [[Q(), M()]] });
  const r = s.run();
  assertExit(r, 0);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.merged, true);
  assert.equal(r.json.mergeSha, MERGE_SHA);
  assert.equal(r.json.queue, true);
  assert.equal(r.json.requeued, 0);
  assert.equal(s.enqueueCalls().length, 1);
  assert.ok(s.enqueueCalls()[0].argv.includes(`expectedHeadOid=${s.head}`), 'the enqueue is pinned to the approved head');
  never(s, /-X PUT|update-branch/, 'no catch-up');
  assert.deepEqual(holdCalls(s), [], 'no merge-hold command');
  never(s, /--disable-auto/, 'auto-merge is never touched');
  assert.deepEqual(s.mergeCalls(), [], 'the built-in merge command never ran');
  const rec = s.record();
  assert.equal(rec.attempts, 1);
  assert.equal(rec.terminal, 'merged');
  assert.equal(rec.repoId, 4242);
  assert.equal(rec.head, s.head);
});

test('#229: the record carries the route that opened it (gated / owner-go), for the sweep\'s recheck', (t) => {
  const gated = world({ after: [[Q(), M()]] });
  assertExit(gated.run(), 0);
  assert.equal(gated.record().route, 'gated');
  const ownerGo = world({ route: 'owner-go', command: 'default', after: [[Q(), M()]] });
  approve(t, ownerGo);
  assertExit(ownerGo.run(), 0);
  assert.equal(ownerGo.record().route, 'owner-go');
});

test('queue on, head moved since approval (--owner-go): head-moved, nothing enqueued', (t) => {
  const s = world({ route: 'owner-go' });
  approve(t, s);
  s.q.show([() => reply(node('d'.repeat(40)))]); // GitHub's head is not the one the owner approved
  const r = s.run();
  assertExit(r, 1);
  assert.equal(r.json.error, 'head-moved');
  assert.equal(r.json.merged, false);
  assert.equal(s.enqueueCalls().length, 0);
});

// #487: a deterministic failure used to be reported only after the SECOND removal (the re-queue was watched for ~25 min first). The one automatic re-queue is kept, but the
// run reports the first removal as soon as the re-queue is confirmed; the merged phase of the fake is never read by that run, a relaunch (which only watches) reaches it.
test('#487 removed once (group checks): the same head is re-queued once and reported at once (stillQueued, removal.failing) without watching it; a relaunch watches and merges', () => {
  const first = [added(), removed('failed_checks')];
  const s = world({ after: [[Q(), OUT(first)], [Q(1, [...first, added()]), Q(1, [...first, added()]), M()]] }); // (the confirm reads the entry, then the one stop-condition pass: M is for the relaunch)
  const r = s.run();
  assertExit(r, 0);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.merged, false, 'the re-queue was not watched to the end');
  assert.equal(r.json.stillQueued, true);
  assert.equal(r.json.queued, true);
  assert.equal(r.json.requeued, 1);
  assert.equal(r.json.removal.reason, 'failed_checks');
  assert.equal(r.json.removal.beforeCommit, QUEUE_COMMIT);
  assert.deepEqual(r.json.removal.failing, ['ci: failure']);
  assert.match(r.json.note, /was removed from the merge queue \(reason failed_checks; failing: ci: failure\) and re-queued once at [0-9a-f]{12}: .*fix it now.*relaunch P merge/);
  assert.equal(s.record().terminal, null, 'the record stays live for the relaunch');
  assert.equal(s.dequeueCalls().length, 0);
  assert.equal(s.enqueueCalls().length, 2);
  const relaunch = s.run();
  assertExit(relaunch, 0);
  assert.equal(relaunch.json.merged, true);
  assert.equal(relaunch.json.requeued, 1, 'a relaunch reports the re-queue the record remembers');
  assert.equal(s.enqueueCalls().length, 2, 'the relaunch only watches: no third enqueue');
  assert.deepEqual(s.enqueueCalls().map((c) => c.argv.find((a) => a.startsWith('expectedHeadOid='))), [`expectedHeadOid=${s.head}`, `expectedHeadOid=${s.head}`], 'the SAME head both times');
  const rec = s.record();
  assert.equal(rec.attempts, 2);
  assert.equal(rec.removals.length, 1);
  assert.equal(rec.terminal, 'merged');
  never(s, /--disable-auto/, 'auto-merge is never touched');
});

// R1-B1 (#487): before the early report the watch's first poll (stop conditions + confirmed dequeue) used to run on the re-queued entry. A pause issue that opens while the re-queue is sent must still dequeue it.
test('R1-B1 #487: a pipeline-pause issue opened while the re-queue was sent dequeues it before the run reports it: blocked, dequeued, no stillQueued', () => {
  const first = [added(), removed('failed_checks')];
  const again = [...first, added()];
  const s = world({ after: [[Q(), OUT(first)], [Q(1, again), Q(1, again), OUT(again)]] });
  s.q.set({ pauseFromEnqueue: 2 });
  const r = s.run();
  assertExit(r, 1);
  assert.equal(r.json.error, 'blocked');
  assert.equal(r.json.dequeued, true);
  assert.equal(r.json.stillQueued, undefined);
  assert.match(r.json.reasons.join(' '), /pipeline-pause issue #9/);
  assert.equal(s.dequeueCalls().length, 1);
  assert.equal(s.enqueueCalls().length, 2);
  assert.equal(s.record().terminal, 'blocked');
});

// R1-B2 (#487): after the re-queue the relaunch can see no entry yet and no removal event after the second added one (two separate reads). The first removal must not read as a new one.
test('R1-B2 #487: a relaunch that finds the re-queued entry gone with no outcome on the timeline yet refuses (queue-unreadable) without a third enqueue; the record stays live', () => {
  const first = [added(), removed('failed_checks')];
  const again = [...first, added()];
  const s = world({ after: [[Q(), OUT(first)], [Q(1, again), Q(1, again), M()]] });
  const run1 = s.run();
  assertExit(run1, 0);
  assert.equal(run1.json.stillQueued, true);
  s.q.show([OUT(again)]);
  const r = s.run();
  assertExit(r, 1);
  assert.equal(r.json.error, 'queue-unreadable');
  assert.equal(r.json.merged, false);
  assert.equal(r.json.requeued, 1);
  assert.match(r.json.reasons[0], /re-queue of PR #12 .* confirmed but GitHub shows no queue entry and no removal/);
  assert.equal(s.enqueueCalls().length, 2, 'no third enqueue');
  const rec = s.record();
  assert.equal(rec.terminal, null);
  assert.equal(rec.attempts, 2);
});

// R2-B2 (#487): a stop-condition read that threw (or a pass that saw no entry) is not a check: the pass is repeated before the re-queue is reported as still queued and clean.
test('R2-B2 #487: the one stop-condition pass after the re-queue whose PR read fails once is repeated, and only the pass that read it is reported', () => {
  const first = [added(), removed('failed_checks')];
  const again = [...first, added()];
  const s = world({ after: [[Q(), OUT(first)], [Q(1, again), Q(1, again), Q(1, again), M()]] });
  s.q.set({ failPrViewFromEnqueue: 2 });
  const r = s.run();
  assertExit(r, 0);
  assert.equal(r.json.stillQueued, true);
  assert.equal(r.json.removal.reason, 'failed_checks');
  assert.equal(s.q.read().prViewReadsAfter, 2, 'the failed stop-condition read was repeated before the re-queue was reported');
  assert.equal(s.enqueueCalls().length, 2);
});

// R2-B1 (#487): the timeline can still end at the FIRST attempt's added + removed pair when the relaunch reads it (the re-queue's own added event is not visible yet): that removal is already on the record, not a new outcome.
test('R2-B1 #487: a relaunch whose timeline still ends at the first removed(failed_checks) pair refuses (queue-unreadable) without a third enqueue; the record keeps one removal', () => {
  const first = [added(), removed('failed_checks')];
  const s = world({ after: [[Q(), OUT(first)], [Q(1, [...first, added()]), Q(1, [...first, added()]), M()]] });
  assertExit(s.run(), 0);
  s.q.show([OUT(first)]);
  const r = s.run();
  assertExit(r, 1);
  assert.equal(r.json.error, 'queue-unreadable');
  assert.equal(s.enqueueCalls().length, 2, 'no third enqueue');
  const rec = s.record();
  assert.equal(rec.terminal, null);
  assert.equal(rec.attempts, 2);
  assert.equal(rec.removals.length, 1);
});

// R3-B1 (#487): a confirm poll that lags (GitHub shows no entry yet) makes reconcile drop the pending attempt; the entry seen on the next poll must count that attempt again, or the
// record reads "attempts 1, removals 1" and the old removal authorises a third enqueue. Both on the re-queue's confirm and on the FIRST enqueue's.
test('R3-B1 #487: the re-queue\'s first confirm poll lags (no entry yet), the second sees it: a relaunch with the timeline still at the first removal refuses, no third enqueue', () => {
  const first = [added(), removed('failed_checks')];
  const again = [...first, added()];
  const s = world({ env: { PIPELINE_QUEUE_CONFIRM_MS: '30000' }, after: [[Q(), OUT(first)], [OUT(first), Q(1, again), Q(1, again), M()]] }); // (the lagging poll must not depend on the confirm window: each poll is a process)
  const run1 = s.run();
  assertExit(run1, 0);
  assert.equal(run1.json.stillQueued, true);
  assert.equal(s.record().attempts, 2, 'the confirmed re-queue is counted');
  s.q.show([OUT(first)]);
  const r = s.run();
  assertExit(r, 1);
  assert.equal(r.json.error, 'queue-unreadable');
  assert.equal(s.enqueueCalls().length, 2, 'no third enqueue');
  assert.equal(s.record().terminal, null);
  assert.equal(s.record().removals.length, 1);
});

test('R3-B1 #487: the FIRST enqueue\'s confirm poll lags: the re-queue after its removal is still counted, and a relaunch at the first removal makes no third enqueue', () => {
  const first = [added(), removed('failed_checks')];
  const again = [...first, added()];
  const s = world({ env: { PIPELINE_QUEUE_CONFIRM_MS: '30000' }, after: [[OUT([]), Q(), OUT(first)], [Q(1, again), Q(1, again), M()]] });
  const run1 = s.run();
  assertExit(run1, 0);
  assert.equal(run1.json.stillQueued, true);
  assert.equal(s.record().attempts, 2);
  s.q.show([OUT(first)]);
  const r = s.run();
  assertExit(r, 1);
  assert.equal(r.json.error, 'queue-unreadable');
  assert.equal(s.enqueueCalls().length, 2, 'no third enqueue');
  assert.equal(s.record().removals.length, 1);
});

// R3-B2 (#487): after the stop-condition passes that could not read are used up, the normal watch takes over; once ITS poll checks the stop conditions the first removal is reported (not a plain stillQueued).
test('R3-B2 #487: stop-condition reads that keep failing after the re-queue, then a watch whose poll reads them: stillQueued still carries the first removal and its failing check', () => {
  const first = [added(), removed('failed_checks')];
  const again = [...first, added()];
  const s = world({ env: { PIPELINE_QUEUE_WAIT_MS: '150' }, after: [[Q(), OUT(first)], [Q(1, again)]] });
  s.q.set({ failPrViewFromEnqueue: 2, failPrViewTimes: 3 });
  const r = s.run();
  assertExit(r, 0);
  assert.equal(r.json.stillQueued, true);
  assert.equal(r.json.removal?.reason, 'failed_checks');
  assert.deepEqual(r.json.removal?.failing, ['ci: failure']);
  assert.equal(s.enqueueCalls().length, 2);
  assert.equal((r.stderr.match(/still queued after/g) ?? []).length, 1, 'R5-S1: the "re-run P merge" line is printed once, not for every unread pass');
});

// R4-B1 (#487): the lag is not one poll: ANY number of confirm polls can still show the timeline at the first removal. The pending attempt must survive them all (a second stale read used to
// find it dropped and take the old removal for the re-queue's own: confirm said "removed again", the watch queue-removed, while the retry was live).
test('R4-B1 #487: three lagging confirm polls after the re-queue (no entry, timeline at the first removal), then the entry: stillQueued with the first removal, never queue-removed, no third enqueue', () => {
  const first = [added(), removed('failed_checks')];
  const again = [...first, added()];
  const s = world({ env: { PIPELINE_QUEUE_CONFIRM_MS: '30000' }, after: [[Q(), OUT(first)], [OUT(first), OUT(first), OUT(first), Q(1, again), Q(1, again), M()]] });
  const r = s.run();
  assertExit(r, 0);
  assert.equal(r.json.stillQueued, true);
  assert.equal(r.json.requeued, 1);
  assert.equal(r.json.removal?.reason, 'failed_checks');
  assert.notEqual(r.json.error, 'queue-removed');
  assert.equal(s.enqueueCalls().length, 2, 'no third enqueue');
  const rec = s.record();
  assert.equal(rec.terminal, null, 'the record stays live');
  assert.equal(rec.attempts, 2);
  assert.equal(rec.removals.length, 1);
  assert.equal(rec.pending, null);
});

// R4-B1, the other end of the window: a retry GitHub never shows is still dropped (not counted) when the confirm window ends with stale reads only.
test('R4-B1 #487: confirm polls that keep showing nothing until the window ends: enqueue-failed, and the attempt is not counted', () => {
  const first = [added(), removed('failed_checks')];
  const s = world({ env: { PIPELINE_QUEUE_CONFIRM_MS: '150' }, after: [[Q(), OUT(first)], [OUT(first)]] });
  const r = s.run();
  assertExit(r, 1);
  assert.equal(r.json.error, 'enqueue-failed');
  const rec = s.record();
  assert.equal(rec.attempts, 1, 'only the first attempt counts');
  assert.equal(rec.pending, null);
});

// R5-B1 (#487): the retry's `added` event is on the timeline (it landed) but its removal is not visible yet and no entry is shown when the confirm window ends. The attempt is NOT dropped
// (it would read as "attempts 1, removals 1" and a relaunch would enqueue a third time under the one approval).
test('R5-B1 #487: the retry\'s added event is visible, nothing else, when the confirm window ends: the attempt stays counted and a relaunch makes no third enqueue', () => {
  const first = [added(), removed('failed_checks')];
  const again = [...first, added()];
  const s = world({ env: { PIPELINE_QUEUE_CONFIRM_MS: '150' }, after: [[Q(), OUT(first)], [OUT(again)]] });
  const run1 = s.run();
  assertExit(run1, 1);
  assert.notEqual(run1.json.error, 'enqueue-failed', 'the retry landed: it did not fail');
  const rec = s.record();
  assert.equal(rec.attempts, 2, 'the retry that landed is counted');
  assert.equal(rec.pending, null);
  assert.equal(rec.terminal, null);
  s.q.show([OUT(again)]);
  const r = s.run();
  assertExit(r, 1);
  assert.equal(r.json.error, 'queue-unreadable');
  assert.equal(s.enqueueCalls().length, 2, 'no third enqueue');
  assert.equal(s.record().removals.length, 1);
});

// R5-B2 (#487): the retry is already merged when the confirm polls: the merge result still names the first removal (docs/cli.md).
test('R5-B2 #487: the re-queue is already merged when the confirm polls: merged, and the first removal is named', () => {
  const first = [added(), removed('failed_checks')];
  const s = world({ after: [[Q(), OUT(first)], [M()]] });
  const r = s.run();
  assertExit(r, 0);
  assert.equal(r.json.merged, true);
  assert.equal(r.json.firstRemoval?.reason, 'failed_checks');
});

// R4-B2 (#487): once the unread passes are used up, the first removal is reported at the first poll that checked the stop conditions, not after a long watch (a merge in between lost it).
test('R4-B2 #487: stop-condition reads fail three times after the re-queue, the next poll reads them and the entry then merges: the first removal is reported at that poll (stillQueued), not merged', () => {
  const first = [added(), removed('failed_checks')];
  const again = [...first, added()];
  const s = world({ after: [[Q(), OUT(first)], [Q(1, again), Q(1, again), Q(1, again), Q(1, again), Q(1, again), M()]] });
  s.q.set({ failPrViewFromEnqueue: 2, failPrViewTimes: 3 });
  const r = s.run();
  assertExit(r, 0);
  assert.equal(r.json.merged, false, 'the poll after the first checked one was never needed');
  assert.equal(r.json.stillQueued, true);
  assert.equal(r.json.removal?.reason, 'failed_checks');
  assert.equal(s.enqueueCalls().length, 2);
});

// R4-B2: a merge reached while the passes are still unread carries the first removal.
test('R4-B2 #487: the re-queued entry merges while the stop-condition reads still fail: merged, and the first removal is named', () => {
  const first = [added(), removed('failed_checks')];
  const again = [...first, added()];
  const s = world({ after: [[Q(), OUT(first)], [Q(1, again), Q(1, again), M()]] });
  s.q.set({ failPrViewFromEnqueue: 2, failPrViewTimes: 9 });
  const r = s.run();
  assertExit(r, 0);
  assert.equal(r.json.merged, true);
  assert.equal(r.json.firstRemoval?.reason, 'failed_checks');
});

// #244: the wait used to print nothing. Progress goes to stderr, one "merge: " line each; stdout stays the ONE JSON result a script parses.
test('P merge in queue mode narrates the wait on stderr (heartbeat, removal, re-queue, merge) and stdout is still exactly one JSON object (#244)', () => {
  const first = [added(), removed('failed_checks')];
  const s = world({ env: { PIPELINE_QUEUE_HEARTBEAT_MS: '1' }, after: [[Q(), Q(), OUT(first)], [Q(1, [...first, added()]), Q(1, [...first, added()]), Q(1, [...first, added()]), Q(1, [...first, added()]), M()]] });
  const run1 = s.run(); // (#487: the re-queue is reported at once; the relaunch below watches it to the merge)
  assertExit(run1, 0);
  assert.match(run1.stderr, /merge: PR #12 was removed from the merge queue \(reason failed_checks; failing: ci: failure\) and re-queued once/);
  const r = s.run();
  assertExit(r, 0);
  assert.deepEqual(JSON.parse(r.stdout), r.json, 'stdout is one JSON document and nothing else');
  const err = r.stderr.split('\n').filter((l) => l.startsWith('merge: '));
  assert.ok(run1.stderr.split('\n').some((l) => /^merge: PR #12 queued \d+ min: AWAITING_CHECKS, position 1, group commit b{12}: checks 1 passed \/ 0 pending \/ 1 failed \(failed: ci\)$/.test(l)), run1.stderr);
  assert.ok(run1.stderr.split('\n').includes('merge: PR #12 was removed from the merge queue (reason failed_checks)'), run1.stderr);
  assert.ok(run1.stderr.split('\n').includes("merge: PR #12: re-queuing it once (the group's checks removed it)"), run1.stderr);
  assert.ok(err.includes(`merge: PR #12 merged as ${MERGE_SHA.slice(0, 12)}`), r.stderr);
});

// #230: a resumed watch from a worktree at another head than the live entry's. While the entry lives it is simply queued; when it leaves, the
// removal belongs on the record (with its reason), not under a "head-moved" that says nothing was queued.
test('resumed watch at another head (--owner-go): the live entry\'s removal is noted on the record, not head-moved; no re-queue from that worktree (#230)', (t) => {
  const OLD = 'd'.repeat(40);
  const setup = (phases) => {
    const s = world({ route: 'owner-go', command: 'default', after: [] });
    approve(t, s);
    const approval = { items: 'none', areas: [], rulings: null };
    beginAttempt(s.repo.dir, PR, OLD, approval, { repo: 'acme/widgets', repoId: 4242 });
    confirmAttempt(s.repo.dir, PR, 'MQE_1');
    s.q.show(...phases);
    return s;
  };
  const entryAtOld = () => reply(queuedNode(OLD), [added()]);

  // a removal that is NOT re-queueable for the record's head (not a group failure): the record's own head is done, so it ends removed
  const removedOut = setup([[entryAtOld, entryAtOld, () => reply(node(OLD), [added(), removed('manual')])]]);
  const r = removedOut.run();
  assertExit(r, 1);
  assert.equal(r.json.error, 'queue-removed');
  assert.equal(r.json.removal.reason, 'manual');
  assert.deepEqual(r.json.removal.failing, ['ci: failure']);
  assert.equal(removedOut.enqueueCalls().length, 0, 'a worktree at another head never re-queues');
  const rec = removedOut.record();
  assert.equal(rec.head, OLD);
  assert.equal(rec.removals.length, 1, 'the removal is on the record');
  assert.equal(rec.terminal, 'removed');
});

// #232: the removal IS re-queueable for the record's head (the first group failure). The worktree that queued it owns that one re-queue, and the sweep delivers it
// from there; this run (at another head) must not end the record or put the hold back, or the re-queue is lost.
test('resumed watch at another head (--owner-go): a first group failure of the live entry is requeue-due; the record stays live and nothing is re-queued or restored from here (#232)', (t) => {
  const s = world({ route: 'owner-go', command: 'default', after: [] });
  approve(t, s);
  // the worktree that queued OLD is a real second worktree of this clone, still at OLD: only then can the sweep re-queue from it (R1-F2)
  const queuer = join(mkdtempSync(join(tmpdir(), 'cp-queuer-')), 'w1');
  s.repo.git(['worktree', 'add', '-q', '--detach', queuer]);
  execFileSync('git', ['-C', queuer, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'queued head'], { encoding: 'utf8' });
  const OLD = execFileSync('git', ['-C', queuer, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  beginAttempt(queuer, PR, OLD, { items: 'none', areas: [], rulings: null }, { repo: 'acme/widgets', repoId: 4242 });
  confirmAttempt(s.repo.dir, PR, 'MQE_1');
  const entryAtOld = () => reply(queuedNode(OLD), [added()]);
  s.q.show([entryAtOld, entryAtOld, () => reply(node(OLD), [added(), removed('failed_checks')])]);
  const r = s.run();
  assertExit(r, 1);
  assert.equal(r.json.error, 'requeue-due');
  assert.equal(r.json.queued, false);
  assert.equal(r.json.queuedHead, OLD);
  assert.equal(r.json.recordRoot, queuer);
  assert.equal(r.json.removal.reason, 'failed_checks');
  assert.deepEqual(r.json.removal.failing, ['ci: failure']);
  assert.equal(s.enqueueCalls().length, 0, 'a worktree at another head never re-queues');
  assert.equal(s.dequeueCalls().length, 0);
  never(s, /--add-label/, 'no label is put back');
  const rec = s.record();
  assert.equal(rec.head, OLD);
  assert.equal(rec.removals.length, 1);
  assert.equal(rec.terminal, null, 'the record stays live for the sweep');
});

// R1-F2: the worktree that queued OLD is THIS one (it moved on to a new head without pushing): the sweep could never re-queue OLD from here, so the removal ends the record now.
test('resumed watch at another head (--owner-go) from the SAME worktree that queued the record: queue-removed with the reason, the record ends removed (R1-F2)', (t) => {
  const OLD = 'd'.repeat(40);
  const s = world({ route: 'owner-go', command: 'default', after: [] });
  approve(t, s);
  beginAttempt(s.repo.dir, PR, OLD, { items: 'none', areas: [], rulings: null }, { repo: 'acme/widgets', repoId: 4242 });
  confirmAttempt(s.repo.dir, PR, 'MQE_1');
  const entryAtOld = () => reply(queuedNode(OLD), [added()]);
  s.q.show([entryAtOld, entryAtOld, () => reply(node(OLD), [added(), removed('failed_checks')])]);
  const r = s.run();
  assertExit(r, 1);
  assert.equal(r.json.error, 'queue-removed');
  assert.match(r.json.reasons[0], /not re-queued: the worktree that queued it is this one/);
  assert.equal(s.enqueueCalls().length, 0);
  assert.equal(s.record().terminal, 'removed');
});

test('removed twice: queue-removed naming the failing check; no third enqueue', () => {
  const first = [added(), removed('failed_checks')];
  const second = [...first, added(), removed('failed_checks', QUEUE_COMMIT_2)];
  const s = world({ after: [[Q(), OUT(first)], [Q(1, [...first, added()]), Q(1, [...first, added()]), OUT(second)]] });
  assertExit(s.run(), 0); // (#487: the first removal is reported at once with the re-queue running; the relaunch below finds the second)
  const r = s.run();
  assertExit(r, 1);
  assert.equal(r.json.error, 'queue-removed');
  assert.equal(r.json.merged, false);
  assert.equal(r.json.requeued, 1, 'the relaunch reads the spent re-queue from the record');
  assert.equal(r.json.removal.reason, 'failed_checks');
  assert.equal(r.json.removal.beforeCommit, QUEUE_COMMIT_2);
  assert.deepEqual(r.json.removal.failing, ['e2e: timed_out']);
  assert.match(r.json.reasons[0], /removed from the merge queue \(reason failed_checks\) after one automatic re-queue; failing: e2e: timed_out/);
  assert.equal(s.enqueueCalls().length, 2);
  assert.equal(s.record().terminal, 'removed');
});

test('removed by hand: queue-removed at once, no re-queue', () => {
  const s = world({ after: [[Q(), OUT([added(), removed('manual')])]] });
  const r = s.run();
  assertExit(r, 1);
  assert.equal(r.json.error, 'queue-removed');
  assert.equal(r.json.requeued, 0);
  assert.equal(r.json.removal.reason, 'manual');
  assert.equal(s.enqueueCalls().length, 1);
  assert.equal(s.record().terminal, 'removed');
});

test('budget runs out: ok, merged false, stillQueued with the position; no disable-auto, no dequeue, the record stays open', () => {
  const s = world({ after: [[Q(3)]], env: { PIPELINE_QUEUE_WAIT_MS: '300' } });
  const r = s.run();
  assertExit(r, 0);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.merged, false);
  assert.equal(r.json.stillQueued, true);
  assert.equal(r.json.queued, true);
  assert.equal(r.json.position, 3);
  never(s, /--disable-auto|auto-merge/, 'auto-merge is never touched');
  assert.equal(s.dequeueCalls().length, 0, 'never dequeues');
  const rec = s.record();
  assert.equal(rec.terminal, null);
  assert.equal(rec.attempts, 1);
});

test('queue unreadable: queue-unreadable, nothing enqueued (both routes)', (t) => {
  for (const route of ['gated', 'owner-go']) {
    const s = world({ route });
    if (route === 'owner-go') approve(t, s);
    s.q.set({ failQueueState: true });
    const r = s.run();
    assertExit(r, 1);
    assert.equal(r.json.error, 'queue-unreadable', route);
    assert.equal(r.json.merged, false);
    assert.equal(s.enqueueCalls().length, 0, route);
    assert.equal(s.dequeueCalls().length, 0, route);
    assert.equal(existsSync(join(s.repo.dir, '.git', 'pipeline', 'merge-queue', `pr-${PR}.json`)), false, 'no record');
  }
});

test('re-run while queued: watches the entry, no second enqueue, attempts stays 1', () => {
  const s = world({ after: [[Q()]], env: { PIPELINE_QUEUE_WAIT_MS: '200' } });
  const first = s.run();
  assertExit(first, 0);
  assert.equal(first.json.stillQueued, true);
  s.q.show([Q(), M()]);
  const r = s.run();
  assertExit(r, 0);
  assert.equal(r.json.merged, true);
  assert.equal(s.enqueueCalls().length, 1, 'one enqueue in total');
  const rec = s.record();
  assert.equal(rec.attempts, 1);
  assert.equal(rec.terminal, 'merged');
});

test('re-run after merged: reports merged, enqueues nothing, needs no record', () => {
  const s = world();
  s.q.show([M()]);
  const r = s.run();
  assertExit(r, 0);
  assert.equal(r.json.merged, true);
  assert.equal(r.json.mergeSha, MERGE_SHA);
  assert.equal(s.enqueueCalls().length, 0);
  assert.equal(s.record(), null);
});

test('the confirm step sees MERGED: success, not enqueue-failed', () => {
  const s = world({ after: [[M()]] });
  const r = s.run();
  assertExit(r, 0);
  assert.equal(r.json.merged, true);
  assert.equal(r.json.requeued, 0);
  assert.equal(s.record().terminal, 'merged');
});

test('crash window: an attempt on the record whose enqueue never reached GitHub is dropped from the count, then the PR is enqueued', () => {
  const s = world({ command: 'default', after: [[Q(), M()]] });
  // (a run that died after writing the attempt, before the mutation)
  beginAttempt(s.repo.dir, PR, s.head, { items: 'none', areas: [], rulings: null }, { repo: 'acme/widgets', repoId: 4242 });
  assert.equal(s.record().attempts, 1);
  const r = s.run();
  assertExit(r, 0);
  assert.equal(r.json.merged, true);
  assert.equal(s.enqueueCalls().length, 1);
  assert.equal(s.record().attempts, 1, 'the lost attempt was not double counted');
});

test('default merge.command is replaced by the pinned enqueue; a custom command runs as written (and must enqueue)', () => {
  const custom = world({ command: 'node scripts/fake-enqueue.mjs {pr} {sha}', gh: { queueAware: QUEUE_AWARE_SHA }, after: [[Q(), M()]] });
  const r = custom.run();
  assertExit(r, 0);
  assert.equal(r.json.merged, true);
  assert.deepEqual(custom.mergeCalls(), [`${PR} ${custom.head}`], 'the repo\'s command ran with the approved head');
  assert.equal(custom.enqueueCalls().length, 0, 'the pipeline did not enqueue itself');
  assert.equal(custom.record().attempts, 1);

  const def = world({ command: 'default', after: [[Q(), M()]] });
  assert.doesNotMatch(readFileSync(join(def.repo.dir, '.claude', 'pipeline.yml'), 'utf8'), /^ {2}command:/m, 'the fixture leaves merge.command at the built-in default');
  assertExit(def.run(), 0);
  assert.equal(def.enqueueCalls().length, 1);
  assert.deepEqual(def.mergeCalls(), []);
});
test('enqueue-failed: the repo command exits 1 and nothing is queued; the built-in enqueue refused (stale head): the last output lines are reported, the attempt is not counted', () => {
  const bad = world({ command: 'node scripts/fake-enqueue.mjs {pr} {sha}', gh: { queueAware: QUEUE_AWARE_SHA }, after: [], env: { FAKE_ENQUEUE_FAIL: '1' } });
  const r = bad.run();
  assertExit(r, 1);
  assert.equal(r.json.error, 'enqueue-failed');
  assert.equal(r.json.commandExitCode, 1);
  assert.match(r.json.enqueueOutput.join('\n'), /boom: the queue refused this/);
  assert.equal(bad.record().attempts, 0, 'a dropped attempt is not counted');

  const stale = world({ command: 'default', enqueueFail: { 1: 'gh: expected head oid does not match the current head oid' } });
  const r2 = stale.run();
  assertExit(r2, 1);
  assert.equal(r2.json.error, 'enqueue-failed');
  assert.match(r2.json.enqueueOutput.join('\n'), /expected head oid does not match/);
  assert.equal(stale.record().attempts, 0);
  assert.equal(stale.record().terminal, null);
});

test('owner-go: a record for head H enqueues H; a record for an older head is refused as today', (t) => {
  const ok = world({ route: 'owner-go', command: 'default', after: [[Q(), M()]] });
  approve(t, ok);
  const r = ok.run();
  assertExit(r, 0);
  assert.equal(r.json.merged, true);
  assert.equal(r.json.mode, 'owner-go');
  assert.equal(r.json.head, ok.head);
  assert.equal(r.json.queue, true);
  assert.ok(ok.enqueueCalls()[0].argv.includes(`expectedHeadOid=${ok.head}`));
  never(ok, /-X PUT|--disable-auto/, 'no catch-up, no auto-merge');

  const old = world({ route: 'owner-go', command: 'default', after: [[Q(), M()]] });
  approve(t, old, 'a'.repeat(40));
  const refused = old.run();
  assertExit(refused, 1);
  assert.equal(refused.json.error, 'owner-go');
  assert.equal(old.enqueueCalls().length, 0);
});

test('terminal record for head H: P merge again without a newer owner-go is queue-removed; with a newer one it starts a new record and enqueues (F10)', (t) => {
  const ended = (s, terminalAtMs) => {
    const approval = { items: 'none', areas: [], rulings: null };
    beginAttempt(s.repo.dir, PR, s.head, approval, { repo: 'acme/widgets', repoId: 4242, now: () => terminalAtMs - 5000 });
    noteRemoval(s.repo.dir, PR, { reason: 'failed_checks', beforeCommit: QUEUE_COMMIT, at: STAMP });
    noteRemoval(s.repo.dir, PR, { reason: 'failed_checks', beforeCommit: QUEUE_COMMIT_2, at: STAMP });
    endRecord(s.repo.dir, PR, 'removed', { now: () => terminalAtMs });
  };

  const stale = world({ route: 'owner-go', command: 'default', after: [[Q(), M()]] });
  approve(t, stale);
  ended(stale, Date.now() + 3_600_000); // the record ended AFTER the owner's word
  const refused = stale.run();
  assertExit(refused, 1);
  assert.equal(refused.json.error, 'queue-removed');
  assert.match(refused.json.reasons[0], /say "merge" again/);
  assert.equal(refused.json.recordTerminal, 'removed');
  assert.equal(stale.enqueueCalls().length, 0);
  assert.equal(stale.record().terminal, 'removed');

  const fresh = world({ route: 'owner-go', command: 'default', after: [[Q(), M()]] });
  approve(t, fresh);
  ended(fresh, Date.now() - 60_000); // the record ended BEFORE the owner's word
  const r = fresh.run();
  assertExit(r, 0);
  assert.equal(r.json.merged, true);
  assert.equal(fresh.enqueueCalls().length, 1);
  const rec = fresh.record();
  assert.equal(rec.attempts, 1, 'a new record with a new budget');
  assert.equal(rec.removals.length, 0);
  assert.equal(rec.terminal, 'merged');
});

// #740: the owner's "merge" newer than the record's end was typed while the agent was working (queued): still refused (#191 B2), but the reason says so, not "already left the merge queue".
test('terminal record for head H, a "merge" newer than the end whose entry is queued: refused as owner-go naming the queued word; an older queued word keeps queue-removed (#740)', (t) => {
  const ended = (s, terminalAtMs) => {
    const approval = { items: 'none', areas: [], rulings: null };
    beginAttempt(s.repo.dir, PR, s.head, approval, { repo: 'acme/widgets', repoId: 4242, now: () => terminalAtMs - 5000 });
    noteRemoval(s.repo.dir, PR, { reason: 'failed_checks', beforeCommit: QUEUE_COMMIT, at: STAMP });
    noteRemoval(s.repo.dir, PR, { reason: 'failed_checks', beforeCommit: QUEUE_COMMIT_2, at: STAMP });
    endRecord(s.repo.dir, PR, 'removed', { now: () => terminalAtMs });
  };
  const queuedWord = (s) => ownerSays(t, 'merge', mergeRequest(PR, s.head, 'none'), undefined, { ...OWNER_ENTRY, promptSource: 'queued' });

  const fresh = world({ route: 'owner-go', command: 'default', after: [[Q(), M()]] });
  queuedWord(fresh);
  ended(fresh, Date.now() - 60_000); // the record ended BEFORE the queued word
  const refused = fresh.run();
  assertExit(refused, 1);
  assert.equal(refused.json.error, 'owner-go');
  assert.match(refused.json.reasons[0], /typed while the agent was still working[\s\S]*FRESH closing lines/);
  assert.doesNotMatch(refused.json.reasons[0], /already left the merge queue/);
  assert.equal(fresh.enqueueCalls().length, 0);
  assert.equal(fresh.record().terminal, 'removed');

  const older = world({ route: 'owner-go', command: 'default', after: [[Q(), M()]] });
  queuedWord(older);
  ended(older, Date.now() + 3_600_000); // the record ended AFTER the queued word: it is not what is missing
  const stale = older.run();
  assertExit(stale, 1);
  assert.equal(stale.json.error, 'queue-removed');
  assert.match(stale.json.reasons[0], /already left the merge queue/);
});

// ---- preMergeProblems, queue variant ----------------------------------------------------------------------------------------------

test('preMergeProblems: queueMode ignores a moved base, a moved head still refuses; without queueMode the base is checked as before', async () => {
  const HEAD = '1'.repeat(40);
  const gh = (head, baseRefOid) => ({
    prView: () => ({ state: 'OPEN', headRefOid: head, labels: [], isDraft: false, baseRefOid, body: '' }),
    listIssues: () => [],
  });
  assert.deepEqual(await preMergeProblems({ gh: gh(HEAD, BASE_SHA), pr: PR, head: HEAD, base: '2'.repeat(40), queueMode: true }), []);
  const moved = await preMergeProblems({ gh: gh('3'.repeat(40), BASE_SHA), pr: PR, head: HEAD, base: '2'.repeat(40), queueMode: true });
  assert.equal(moved.length, 1);
  assert.match(moved[0], /PR head is now/);
  const direct = await preMergeProblems({ gh: gh(HEAD, BASE_SHA), pr: PR, head: HEAD, base: '2'.repeat(40) });
  assert.equal(direct.length, 1);
  assert.match(direct[0], /PR base is now/);
});

// ---- #228: the gated route's fresh decision after a terminal record ------------------------------------------------------------------

// A record for the current head that ended at `terminalAtMs` after two group-check removals.
const endedRecord = (s, terminalAtMs) => {
  const approval = { items: 'none', areas: [], rulings: null };
  beginAttempt(s.repo.dir, PR, s.head, approval, { repo: 'acme/widgets', repoId: 4242, now: () => terminalAtMs - 5000, route: 'gated' });
  noteRemoval(s.repo.dir, PR, { reason: 'failed_checks', beforeCommit: QUEUE_COMMIT, at: STAMP });
  noteRemoval(s.repo.dir, PR, { reason: 'failed_checks', beforeCommit: QUEUE_COMMIT_2, at: STAMP });
  endRecord(s.repo.dir, PR, 'removed', { now: () => terminalAtMs });
};

test('gated route, record for head H ended: a final-gate run that passed BEFORE it ended is refused; one that passed AFTER re-queues H with a new budget (#228)', () => {
  const stale = world({ after: [[Q(), M()]] });
  endedRecord(stale, Date.now() + 3_600_000); // the record ended AFTER the gate on file was written
  const refused = stale.run();
  assertExit(refused, 1);
  assert.equal(refused.json.error, 'queue-removed');
  assert.match(refused.json.reasons[0], /run `P final-gate` again/);
  assert.equal(refused.json.recordTerminal, 'removed');
  assert.equal(stale.enqueueCalls().length, 0);
  assert.equal(stale.record().terminal, 'removed');

  const fresh = world({ after: [[Q(), M()]] });
  endedRecord(fresh, Date.now() - 60_000); // the gate on file was written after the record ended
  const r = fresh.run();
  assertExit(r, 0);
  assert.equal(r.json.merged, true);
  assert.equal(fresh.enqueueCalls().length, 1);
  const rec = fresh.record();
  assert.equal(rec.attempts, 1, 'a new record with a new budget');
  assert.equal(rec.removals.length, 0);
  assert.equal(rec.route, 'gated');
  assert.equal(rec.terminal, 'merged');
});

test('gateFreshSince: a passing gate with no owner items, written after the record ended, is a fresh decision; anything else is not (#228)', () => {
  const since = Date.parse('2026-11-09T10:00:00Z');
  const gate = (over = {}) => ({ ok: true, ownerMerge: 0, at: '2026-11-09T10:00:01Z', ...over });
  assert.equal(gateFreshSince(gate(), since), true);
  assert.equal(gateFreshSince(gate({ ownerMerge: undefined }), since), true);
  assert.equal(gateFreshSince(gate({ at: '2026-11-09T10:00:00Z' }), since), false, 'not newer than the end');
  assert.equal(gateFreshSince(gate({ at: '2026-11-09T09:00:00Z' }), since), false);
  assert.equal(gateFreshSince(gate({ at: 'not a time' }), since), false);
  assert.equal(gateFreshSince(gate({ ok: false }), since), false);
  assert.equal(gateFreshSince(gate({ ownerMerge: 2 }), since), false, 'items for the owner need the owner\'s fresh word, not a gate run');
  assert.equal(gateFreshSince(gate(), Infinity), false, 'an end time that cannot be read never lets a gate through');
  assert.equal(gateFreshSince(null, since), false);
});

// ---- review round 1 ---------------------------------------------------------------------------------------------------------------------

// R1-B1: recheckGated (P merge's own watch and the sweep) refuses whenever the live owner-item digest is not the one the gate was written with,
// whether or not the owner's word is in play: the owner approved (or was shown) THAT set.
test('recheckGated: the live owner-item digest differing from the gate\'s refuses, with the same head and patch (R1-B1)', async () => {
  const gate = { head: 'a'.repeat(40), contentHash: 'h1', ownerItems: 'abc123', ownerMerge: 0 };
  const live = (over = {}) => ({ head: gate.head, contentHash: 'h1', ownerItems: 'abc123', checks: [{ name: 'ci', ok: true }], ...over });
  const ask = (fresh, ownerApproved) => recheckGated({
    root: '/x', config: {}, pr: PR, gh: { repo: () => ({ slug: 'acme/widgets' }) }, env: {}, gate, ownerApproved, ownerMergeReason: 'owner first',
    evaluate: async () => fresh, problemsOf: async () => [],
  });
  assert.deepEqual(await ask(live(), false), { ok: true }, 'the same set re-queues');
  for (const ownerApproved of [false, true]) {
    const r = await ask(live({ ownerItems: 'def456' }), ownerApproved);
    assert.equal(r.ok, false, `ownerApproved ${ownerApproved}`);
    assert.equal(r.error, 'pre-merge');
    assert.match(r.reasons[0], /owner items changed/);
    assert.match(r.reasons[0], /def456/);
  }
});

// R1-F1: a fresh final-gate run revives an ended head only where the owner's word is NOT required. A resumed run (or an unchecked run record,
// or items for the owner) needs a "merge" newer than the record's end, whatever the gate's age.
test('gated route, resumed run, record for head H ended: a final-gate run after the end does not revive the owner\'s OLD "merge"; a newer word does (R1-F1)', (t) => {
  const resumedRecord = {
    v: 1, repo: 'acme/widgets', pr: PR, branch: 'agent/feature', baseRef: 'main', step: 'gate', outcome: null, next: '', detail: '', head: null,
    request: '', tasks: [], verify: null, round: 0, mergeSha: null, inFlight: null, heartbeat: null, agentLogLine: null, cliVersion: null, history: [],
    resumed: { at: '2026-10-12T08:00:00.000Z', host: 'pc-2', head: 'a'.repeat(40) },
  };
  let body = '';
  writeSummaryComment({ viewer: () => 'me', listComments: () => [], upsertComment: (n, m, b) => { body = b; return { id: 77, url: 'u', action: 'created' }; } }, PR, { record: resumedRecord });
  const resumedWorld = () => world({
    after: [[Q(), M()]],
    gh: { comments: [{ id: 77, user: { login: 'me' }, body }], extra: [{ match: '-X PATCH repos/acme/widgets/issues/comments/77', stdoutJson: { id: 77, html_url: 'u' } }] },
  });
  const mergeFlags = (s) => cli(['merge', '--pr', String(PR), '--owner-approved-head', s.head, '--owner-approved-items', 'none'], { dir: s.repo.dir, fake: s.fake, env: s.env });

  const stale = resumedWorld();
  approve(t, stale); // the owner's word (T1) ...
  endedRecord(stale, Date.now()); // ... the record ended (T2) ...
  assertExit(stale.gate(), 0); // ... and the agent re-ran the final gate (T3): passing, no items for the owner
  const refused = mergeFlags(stale);
  assertExit(refused, 1);
  assert.equal(refused.json.error, 'queue-removed');
  assert.match(refused.json.reasons[0], /already left the merge queue/);
  // (R2-F3: the advice must not send a resumed run back to the final gate, which cannot re-queue it)
  assert.match(refused.json.reasons[0], /resumed run/);
  assert.match(refused.json.reasons[0], /the owner must say "merge" again for this exact head/);
  assert.doesNotMatch(refused.json.reasons[0], /run `P final-gate` again/);
  assert.equal(stale.enqueueCalls().length, 0);
  assert.equal(stale.record().terminal, 'removed');

  const fresh = resumedWorld();
  endedRecord(fresh, Date.now() - 1000);
  approve(t, fresh); // a word newer than the record's end
  assertExit(fresh.gate(), 0);
  const r = mergeFlags(fresh);
  assertExit(r, 0);
  assert.equal(r.json.merged, true);
  assert.equal(fresh.enqueueCalls().length, 1);
  assert.equal(fresh.record().attempts, 1, 'a new record with a new budget');
  assert.equal(fresh.record().approval.ownerRequired, true, 'the record keeps that the enqueue stood on the owner\'s word (the sweep re-checks it: R1-F2)');
});

test('gated route, ordinary run: the record says the owner\'s word was not required (R1-F2)', () => {
  const s = world({ after: [[Q(), M()]] });
  assertExit(s.run(), 0);
  assert.notEqual(s.record().approval.ownerRequired, true);
});

// ---- review round 2 ---------------------------------------------------------------------------------------------------------------------

// R2-F1: a watch-only resume (`P merge` again, no approval flags, while the entry is queued) re-checks a group-check removal with the same rule as the sweep:
// a record whose enqueue stood on the owner's word is re-queued only while that word is on record.
test('R2-F1: a watch-only resume of a record that stood on the owner\'s word does not re-queue when that word is not on record', () => {
  const first = [added(), removed('failed_checks')];
  const s = world({ after: [[Q(), Q(), Q(), OUT(first)], [Q(1, [...first, added()]), M()]] });
  const approval = { items: 'none', areas: [], rulings: null, ownerRequired: true };
  beginAttempt(s.repo.dir, PR, s.head, approval, { repo: 'acme/widgets', repoId: 4242, route: 'gated' });
  confirmAttempt(s.repo.dir, PR, 'MQE_1');
  s.q.set({ phase: 1 }); // the entry is already queued and leaves in the watch
  const r = s.run(); // (no --owner-approved-head: nothing proves the word)
  assertExit(r, 1);
  assert.equal(r.json.error, 'queue-removed');
  assert.match(r.json.reasons.join(' '), /not re-queued: .*no longer on record/);
  assert.equal(s.enqueueCalls().length, 0, 'no second enqueue');
  assert.equal(s.record().terminal, 'removed');
});

// R1-F1, gated route: a live record of another head owns a lifted hold; GitHub is at this worktree's head with no entry. The record is discharged (label back once)
// and this run goes on from a clean slate; whatever refuses it afterwards still tells the owner the label went back.
test('gated: a live record of another head is discharged by the precheck (label back once) and a later refusal of this run carries holdRestored (R1-F1)', () => {
  const OLD = 'd'.repeat(40);
  const s = world({ after: [], hold: true, gh: { extra: [{ match: '^pr edit 12 --add-label needs-human$', stdout: '' }] } });
  const approval = { items: 'none', areas: [], rulings: null };
  openRecord(s.repo.dir, PR, OLD, approval, { repo: 'acme/widgets', repoId: 4242, route: 'owner-go' });
  setHold(s.repo.dir, PR, { id: 'LE_hold1', login: 'jamila', at: '2026-11-05T09:00:00Z', holdBlock: 'digest', liftedAt: '2026-11-09T07:59:00Z' });
  beginAttempt(s.repo.dir, PR, OLD, approval, { repo: 'acme/widgets', repoId: 4242 });
  confirmAttempt(s.repo.dir, PR, 'MQE_1');
  const entryAtOld = () => reply(queuedNode(OLD), [added()]);
  s.editGate((g) => { g.ownerMerge = 1; }); // the gate left an item for the owner: this run refuses pre-merge on its own, after the precheck
  s.q.show([entryAtOld, OUT([])]); // the mode read; then the precheck sees the PR at this head with no entry
  const r = s.run();
  assert.equal(r.json.error, 'pre-merge', r.stdout);
  assert.equal(s.record().terminal, 'head-moved', 'the old record was discharged');
  assert.equal(r.json.holdRestored, true, r.stdout);
  assert.match(r.json.holdRestoredNote, /owner must say "merge" again/);
});

// R2-F1 / #238: the same precheck discharge, then a GitHub read of the live gate throws: exit 3 (unavailable), and the owner still hears the label went back.
test('gated: the precheck put needs-human back, then the live gate read fails: the unavailable output (exit 3) still carries holdRestored + holdRestoredNote (#238)', () => {
  const OLD = 'd'.repeat(40);
  const s = world({ after: [], hold: true, gh: { extra: [{ match: '^pr edit 12 --add-label needs-human$', stdout: '' }] } });
  const approval = { items: 'none', areas: [], rulings: null };
  openRecord(s.repo.dir, PR, OLD, approval, { repo: 'acme/widgets', repoId: 4242, route: 'owner-go' });
  setHold(s.repo.dir, PR, { id: 'LE_hold1', login: 'jamila', at: '2026-11-05T09:00:00Z', holdBlock: 'digest', liftedAt: '2026-11-09T07:59:00Z' });
  beginAttempt(s.repo.dir, PR, OLD, approval, { repo: 'acme/widgets', repoId: 4242 });
  confirmAttempt(s.repo.dir, PR, 'MQE_1');
  const entryAtOld = () => reply(queuedNode(OLD), [added()]);
  s.q.show([entryAtOld, OUT([])]);
  // GitHub blips on the live gate's first read of the PR, once the label is back (a wrapper over the fake: the fake alone cannot tell the call before the restore from the one after).
  const wrapper = join(mkdtempSync(join(tmpdir(), 'cp-blip-')), 'gh.mjs');
  writeFileSync(wrapper, [
    "import { spawnSync } from 'node:child_process';",
    "import { existsSync, readFileSync } from 'node:fs';",
    "const log = process.env.PIPELINE_FAKE_GH_LOG;",
    "const restored = existsSync(log) && readFileSync(log, 'utf8').includes('--add-label');",
    "const argv = process.argv.slice(2);",
    "if (restored && argv.join(' ').startsWith('pr view 12 --json state,headRefOid,baseRefName')) { process.stderr.write('gh: Server Error (HTTP 502)'); process.exit(1); }",
    "const r = spawnSync(process.execPath, [process.env.WRAPPED_FAKE, ...argv], { stdio: 'inherit' });",
    "process.exit(r.status ?? 1);",
  ].join('\n'));
  const r = s.run({ PIPELINE_GH: `node "${wrapper}"`, WRAPPED_FAKE: FAKE });
  assertExit(r, 3, `${r.stderr}${r.stdout}`);
  assert.equal(r.json.error, 'unavailable');
  assert.equal(r.json.holdRestored, true, r.stdout);
  assert.match(r.json.holdRestoredNote, /owner must say "merge" again/);
  assert.equal(s.record().terminal, 'head-moved', 'the old record was discharged by the precheck');
});
