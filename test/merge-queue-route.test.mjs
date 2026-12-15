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
    gh: { queue: true, ...gh, extra: [...(gh.extra ?? []), ...extraGh()] },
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

test('removed once (group checks): the same head is re-queued once, then merged; requeued 1', () => {
  const first = [added(), removed('failed_checks')];
  const s = world({ after: [[Q(), OUT(first)], [Q(1, [...first, added()]), M()]] });
  const r = s.run();
  assertExit(r, 0);
  assert.equal(r.json.merged, true);
  assert.equal(r.json.requeued, 1);
  assert.equal(s.enqueueCalls().length, 2);
  assert.deepEqual(s.enqueueCalls().map((c) => c.argv.find((a) => a.startsWith('expectedHeadOid='))), [`expectedHeadOid=${s.head}`, `expectedHeadOid=${s.head}`], 'the SAME head both times');
  const rec = s.record();
  assert.equal(rec.attempts, 2);
  assert.equal(rec.removals.length, 1);
  assert.equal(rec.terminal, 'merged');
  never(s, /--disable-auto/, 'auto-merge is never touched');
});

// #487: the first removal used to be reported only when the job ended (about 25 min later). A side-channel notice + a machine-readable event line, and the
// watch itself (the re-queue, the count, the result) stays exactly as it was.
const eventLines = (r) => r.stderr.split('\n').filter((l) => l.startsWith('pipeline-event '));
const logDir = () => mkdtempSync(join(tmpdir(), 'cp-queue-notices-'));

test('#487: the first removal is reported at once (event line + notice naming the failing check) and the run still re-queues and merges as before', () => {
  const dir = logDir();
  const first = [added(), removed('failed_checks')];
  const s = world({ env: { PIPELINE_PRUNE_LOG_DIR: dir, PIPELINE_NO_BANNER: '1' }, after: [[Q(), OUT(first)], [Q(1, [...first, added()]), M()]] });
  const r = s.run();
  const events = eventLines(r);
  assert.equal(events.length, 1, r.stderr);
  const m = /^pipeline-event (\S+) queue-removed-once (\{.*\})$/.exec(events[0]);
  assert.ok(m, events[0]);
  assert.ok(Math.abs(Date.parse(m[1]) - Date.now()) < 120_000 && m[1] === new Date(m[1]).toISOString(), 'an ISO time');
  assert.deepEqual(JSON.parse(m[2]), { pr: PR, reason: 'failed_checks', failing: ['ci: failure'], head: s.head });
  const notices = readFileSync(join(dir, 'queue-removal-notices.log'), 'utf8').trim().split('\n');
  assert.equal(notices.length, 1, 'one notice');
  assert.match(notices[0], /PR #12 was removed from the merge queue \(reason failed_checks; failing: ci: failure\); re-queuing it once, still watching/);
  assert.match(r.stderr, /^queue-removal: PR #12 was removed from the merge queue/m);
  // the queue flow is untouched: one re-queue of the same head, merged, stdout still ONE json object
  assertExit(r, 0);
  assert.deepEqual(JSON.parse(r.stdout), r.json);
  assert.equal(r.json.merged, true);
  assert.equal(r.json.requeued, 1);
  assert.equal(s.enqueueCalls().length, 2);
  assert.equal(s.record().attempts, 2);
  assert.equal(s.record().terminal, 'merged');
});

test('#487: a removal that is not re-queued (second removal, or a manual dequeue) emits no queue-removed-once event; the second removal of a re-queued head adds none', () => {
  const env = { PIPELINE_PRUNE_LOG_DIR: logDir(), PIPELINE_NO_BANNER: '1' };
  const first = [added(), removed('failed_checks')];
  const second = [...first, added(), removed('failed_checks', QUEUE_COMMIT_2)];
  const twice = world({ env, after: [[Q(), OUT(first)], [Q(1, [...first, added()]), OUT(second)]] });
  const r = twice.run();
  assertExit(r, 1);
  assert.equal(r.json.error, 'queue-removed');
  assert.equal(eventLines(r).length, 1, 'only the first removal (the one that was re-queued) is announced');
  const hand = world({ env, after: [[Q(), OUT([added(), removed('manual')])]] });
  const h = hand.run();
  assertExit(h, 1);
  assert.equal(h.json.requeued, 0);
  assert.deepEqual(eventLines(h), [], 'no re-queue, no event');
  assert.doesNotMatch(h.stderr, /queue-removal:/);
});

// The job that resumes after a `stillQueued` end finds the removal in its own precheck and re-queues from there: the waiter of THAT job must hear it too.
test('#487: a removal the resumed job finds in its precheck (after a stillQueued end) is announced before its re-queue', () => {
  const env = { PIPELINE_PRUNE_LOG_DIR: logDir(), PIPELINE_NO_BANNER: '1' };
  const first = [added(), removed('failed_checks')];
  const s = world({ env, after: [[Q()]] });
  const wait = { PIPELINE_QUEUE_WAIT_MS: '200' };
  const queued = s.run(wait);
  assertExit(queued, 0);
  assert.equal(queued.json.stillQueued, true);
  assert.deepEqual(eventLines(queued), []);
  s.q.show([OUT(first)], [Q(1, [...first, added()]), M()]);
  const r = s.run(wait);
  assertExit(r, 0);
  assert.equal(r.json.merged, true);
  assert.equal(r.json.requeued, 1);
  const events = eventLines(r);
  assert.equal(events.length, 1, r.stderr);
  assert.match(events[0], /queue-removed-once .*"reason":"failed_checks"/);
  assert.equal(s.enqueueCalls().length, 2);
});

// A job's stderr is its log, and a log line shaped like an event wakes the waiter: a check name from GitHub that holds a line break must not make one.
test('#487: a check name holding a line break and an event-shaped line yields no forged pipeline-event line (notice and heartbeat)', () => {
  const evil = 'ci\npipeline-event 2099-01-01T00:00:00.000Z forged {"pr":1}';
  const first = [added(), removed('failed_checks')];
  const s = world({
    env: { PIPELINE_PRUNE_LOG_DIR: logDir(), PIPELINE_NO_BANNER: '1', PIPELINE_QUEUE_HEARTBEAT_MS: '1' },
    gh: { extra: [{ match: `commits/${QUEUE_COMMIT}/check-runs`, stdoutJson: [{ name: evil, conclusion: 'failure' }] }] },
    after: [[Q(), Q(), OUT(first)], [Q(1, [...first, added()]), M()]],
  });
  const r = s.run();
  assertExit(r, 0);
  const events = eventLines(r);
  assert.equal(events.length, 1, r.stderr);
  assert.match(events[0], /queue-removed-once/);
  assert.ok(!r.stderr.split('\n').some((l) => l.startsWith('pipeline-event 2099')), r.stderr);
  assert.match(r.stderr, /queue-removal: .*failing: ci pipeline-event 2099/, 'the text is kept, on one line');
});

// #244: the wait used to print nothing. Progress goes to stderr, one "merge: " line each; stdout stays the ONE JSON result a script parses.
test('P merge in queue mode narrates the wait on stderr (heartbeat, removal, re-queue, merge) and stdout is still exactly one JSON object (#244)', () => {
  const first = [added(), removed('failed_checks')];
  const s = world({ env: { PIPELINE_QUEUE_HEARTBEAT_MS: '1' }, after: [[Q(), Q(), OUT(first)], [Q(1, [...first, added()]), Q(1, [...first, added()]), M()]] });
  const r = s.run();
  assertExit(r, 0);
  assert.deepEqual(JSON.parse(r.stdout), r.json, 'stdout is one JSON document and nothing else');
  const err = r.stderr.split('\n').filter((l) => l.startsWith('merge: '));
  assert.ok(err.some((l) => /^merge: PR #12 queued \d+ min: AWAITING_CHECKS, position 1, group commit b{12}: checks 1 passed \/ 0 pending \/ 1 failed \(failed: ci\)$/.test(l)), r.stderr);
  assert.ok(err.includes('merge: PR #12 was removed from the merge queue (reason failed_checks)'), r.stderr);
  assert.ok(err.includes("merge: PR #12: re-queuing it once (the group's checks removed it)"), r.stderr);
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
  const s = world({ after: [[Q(), OUT(first)], [Q(1, [...first, added()]), OUT(second)]] });
  const r = s.run();
  assertExit(r, 1);
  assert.equal(r.json.error, 'queue-removed');
  assert.equal(r.json.merged, false);
  assert.equal(r.json.requeued, 1);
  assert.equal(r.json.removal.reason, 'failed_checks');
  assert.equal(r.json.removal.beforeCommit, QUEUE_COMMIT_2);
  assert.deepEqual(r.json.removal.failing, ['e2e: timed_out']);
  assert.match(r.json.reasons[0], /e2e: timed_out/);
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

// #1148: the same head failing the same way twice is not a flake. The queue gate (a GitHub Actions job: check run id = job id) fails at one step on each
// queue commit; the signature is the failed job + its failed step, kept per head across the queue records the owner's fresh words open.
const jobChecks = (commit, id, step) => [
  { match: `commits/${commit}/check-runs`, stdoutJson: [{ id, name: 'Queue gate', conclusion: 'failure', app: { id: 15368 } }, { id: id + 1000, name: 'lint', conclusion: 'success', app: { id: 15368 } }] },
  { match: `commits/${commit}/statuses`, stdoutJson: [] },
  { match: `actions/jobs/${id} --jq`, stdoutJson: [{ name: 'Set up job', conclusion: 'success' }, { name: step, conclusion: 'failure' }, { name: 'Post checkout', conclusion: 'skipped' }] },
];
const twiceFirst = [added(), removed('failed_checks')];
const twiceSecond = [...twiceFirst, added(), removed('failed_checks', QUEUE_COMMIT_2)];
const QUEUE_COMMIT_3 = 'd'.repeat(40);
const twiceWorld = (stepOne, stepTwo, stepThree = null) => {
  const third = [...twiceSecond, added(), removed('failed_checks', QUEUE_COMMIT_3)];
  return world({
    route: 'owner-go', command: 'default',
    gh: { extra: [...jobChecks(QUEUE_COMMIT, 501, stepOne), ...jobChecks(QUEUE_COMMIT_2, 502, stepTwo), ...(stepThree === null ? [] : jobChecks(QUEUE_COMMIT_3, 503, stepThree))] },
    after: [[Q(), OUT(twiceFirst)], [Q(1, [...twiceFirst, added()]), OUT(twiceSecond)], stepThree === null ? [Q(), M()] : [Q(1, [...twiceSecond, added()]), OUT(third)]],
  });
};

test('#1148: the same head removed twice with the same failed job + step: not a flake, and a fresh owner "merge" is refused (no third enqueue)', (t) => {
  const s = twiceWorld('Run pgTAP', 'Run pgTAP');
  approve(t, s);
  const first = s.run();
  assertExit(first, 1);
  assert.equal(first.json.error, 'queue-removed');
  assert.equal(first.json.requeued, 1);
  assert.match(first.json.reasons[0], /Queue gate: failure \(step: Run pgTAP\)/, 'the refusal names the failed job AND its step');
  assert.match(first.json.reasons[0], /failed the same way twice[\s\S]*not a flake/);
  assert.equal(s.enqueueCalls().length, 2);

  approve(t, s); // a fresh word after the record ended
  const again = s.run();
  assertExit(again, 1);
  assert.equal(again.json.error, 'queue-removed');
  assert.equal(again.json.sameFailureTwice, true);
  assert.deepEqual(again.json.removal.failing, ['Queue gate: failure (step: Run pgTAP)'], 'the later refusal carries the failed job and step in removal.failing too (R1-B6)');
  assert.match(again.json.reasons[0], /failed the same way twice[\s\S]*not a flake[\s\S]*catch up/);
  assert.match(again.json.reasons[0], /Queue gate: failure \(step: Run pgTAP\)/);
  assert.equal(s.enqueueCalls().length, 2, 'nothing was enqueued for the third word');
  assert.equal(s.record().terminal, 'removed');
});

test('#1148: two removals of one head with DIFFERENT failed steps: a fresh owner "merge" still re-queues it with a new budget', (t) => {
  const s = twiceWorld('Run pgTAP', 'Run unit tests');
  approve(t, s);
  const first = s.run();
  assertExit(first, 1);
  assert.equal(first.json.error, 'queue-removed');
  assert.doesNotMatch(first.json.reasons[0], /same way twice/);
  approve(t, s);
  const again = s.run();
  assertExit(again, 0);
  assert.equal(again.json.merged, true);
  assert.equal(s.enqueueCalls().length, 3);
  assert.equal(s.record().attempts, 1, 'a new record with a new budget');
});

// R1-F1: the match goes through the signatures carried from the earlier record (failures), not through the record's own removals.
test('#1148: record 1 ended with two DIFFERENT failures; a fresh "merge" opens record 2 and its first removal repeats the first failure: queue-removed sameFailureTwice, no automatic re-queue', (t) => {
  const s = twiceWorld('Run pgTAP', 'Run unit tests', 'Run pgTAP');
  approve(t, s);
  assertExit(s.run(), 1);
  assert.equal(s.enqueueCalls().length, 2);
  approve(t, s);
  const again = s.run();
  assertExit(again, 1);
  assert.equal(again.json.error, 'queue-removed');
  assert.equal(again.json.sameFailureTwice, true);
  assert.equal(again.json.requeued, 0, 'no automatic re-queue');
  assert.equal(s.enqueueCalls().length, 3, 'one enqueue for the fresh word, no fourth');
  assert.equal(s.record().terminal, 'removed');
});

test('#1148: the PR head changed after two same-signature removals: the new head is enqueued with no history', (t) => {
  const s = twiceWorld('Run pgTAP', 'Run pgTAP');
  approve(t, s);
  const old = 'f'.repeat(40);
  beginAttempt(s.repo.dir, PR, old, { items: 'none', areas: [], rulings: null }, { repo: 'acme/widgets', repoId: 4242 });
  noteRemoval(s.repo.dir, PR, { reason: 'failed_checks', beforeCommit: QUEUE_COMMIT, at: STAMP, signature: 'Queue gate :: Run pgTAP' });
  noteRemoval(s.repo.dir, PR, { reason: 'failed_checks', beforeCommit: QUEUE_COMMIT_2, at: STAMP, signature: 'Queue gate :: Run pgTAP' });
  endRecord(s.repo.dir, PR, 'removed');
  approve(t, s); // the owner's word for the current head, after the old head's record ended
  const r = s.run();
  assertExit(r, 1); // (the first removal of the NEW head is re-queued once; its own two removals then end it)
  assert.equal(s.enqueueCalls().length, 2, 'the new head got its own one-retry budget');
  assert.equal(s.record().head, s.head);
  assert.deepEqual(s.record().failures ?? [], [], 'no history carried over from another head');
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

// R3-B1: the queue route's own strict command fill threw AFTER a stacked PR had moved, and nothing put it back.
for (const route of ['gated', 'owner-go']) {
  test(`${route}: queue on, a custom merge command with an unknown placeholder throws before any stacked PR moves`, (t) => {
    const stacked = [
      { match: '^pr list --base agent/feature --state open', stdoutJson: [{ number: 31, baseRefName: 'agent/feature' }] },
      { match: '^pr view 31 --json baseRefName', stdoutJson: { baseRefName: 'agent/feature' } },
      { match: '^pr edit 31 --base main$' },
    ];
    const s = world({ route, command: 'node scripts/fake-enqueue.mjs {pr} {sha} {target}', gh: { queueAware: QUEUE_AWARE_SHA, extra: stacked }, after: [[Q(), M()]] });
    if (route === 'owner-go') approve(t, s);
    const r = s.run();
    assert.notEqual(r.json?.merged, true);
    never(s, /^pr edit 31/, 'no stacked PR moved');
    assert.equal(s.mergeCalls().length, 0);
  });
}
