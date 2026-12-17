// Merge queue ("queue mode"): the GraphQL reads and writes in github.mjs, and the pure helpers in merge-queue.mjs.
// The gh calls run against the scripted fake gh (the queue is only read live, never from config).
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { GhError } from '../pipeline/lib/proc.mjs';
import { createGitHub } from '../pipeline/lib/github.mjs';
import { QueueUnreadable, queueModeFor, queueRulesOf, queueWaitMs, beginAttempt, confirmAttempt, endRecord, liveRecords, mayRequeue, noteRemoval, openRecord, readQueueRecord, reconcile, recordIsFor, setHold, watchQueue, queueRecordPath, REASON_GROUP_CHECKS, REASON_MANUAL, REASON_MERGED, REQUEUE_REASONS, failureSignature, repeatedFailure } from '../pipeline/lib/merge-queue.mjs';
import { createFakeGh, REPO_VIEW } from './helpers/fakegh-env.mjs';

const REPO = { match: '^repo view', stdoutJson: REPO_VIEW };
const HEAD = 'a'.repeat(40);
const QUEUE_COMMIT = 'b'.repeat(40);
const MERGE_SHA = 'c'.repeat(40);
const mk = (entries) => {
  const fake = createFakeGh([REPO, ...entries]);
  return { fake, gh: createGitHub({ cwd: process.cwd(), env: fake.env }) };
};
const prData = (pr) => ({ stdoutJson: { data: { repository: { pullRequest: pr } } } });
const queued = {
  id: 'PR_node1', state: 'OPEN', headRefOid: HEAD, isMergeQueueEnabled: true, mergeCommit: null,
  mergeQueueEntry: { id: 'MQE_1', state: 'AWAITING_CHECKS', position: 2, enqueuedAt: '2026-11-09T08:00:00Z', headCommit: { oid: QUEUE_COMMIT } },
};

// ---- queueModeFor ------------------------------------------------------------------------------------------------------------------

test('queueModeFor: enabled => queue; disabled => direct; a throw => QueueUnreadable (never "direct")', () => {
  const state = { enabled: true, inQueue: false, state: 'OPEN', head: HEAD, mergeSha: null, entry: null };
  assert.deepEqual(queueModeFor({ gh: { queueState: () => state }, pr: 5 }), { queue: true, state });
  assert.deepEqual(queueModeFor({ gh: { queueState: () => ({ ...state, enabled: false }) }, pr: 5 }).queue, false);
  const boom = new GhError({ code: 1, stderr: 'rate limited', args: ['api', 'graphql'] });
  assert.throws(() => queueModeFor({ gh: { queueState: () => { throw boom; } }, pr: 5 }), (err) => err instanceof QueueUnreadable && /rate limited/.test(err.message) && err.cause === boom);
  assert.throws(() => queueModeFor({ gh: {}, pr: 5 }), QueueUnreadable);
});

// ---- queueRulesOf ------------------------------------------------------------------------------------------------------------------

test('queueRulesOf reads the merge_queue rule; none => null', () => {
  const rule = { type: 'merge_queue', parameters: { check_response_timeout_minutes: 60, grouping_strategy: 'ALLGREEN', max_entries_to_build: 5, max_entries_to_merge: 5, merge_method: 'SQUASH', min_entries_to_merge: 1, min_entries_to_merge_wait_minutes: 5 } };
  assert.deepEqual(queueRulesOf([{ type: 'pull_request', parameters: {} }, rule]), { minWaitMinutes: 5, timeoutMinutes: 60, maxBuild: 5, mergeMethod: 'SQUASH' });
  assert.equal(queueRulesOf([{ type: 'pull_request', parameters: {} }]), null);
  assert.equal(queueRulesOf([]), null);
  assert.equal(queueRulesOf(null), null);
  assert.equal(queueRulesOf(undefined), null);
  // A rule without parameters is still a queue; the unknown numbers are null (queueWaitMs then uses its default).
  assert.deepEqual(queueRulesOf([{ type: 'merge_queue' }]), { minWaitMinutes: null, timeoutMinutes: null, maxBuild: null, mergeMethod: null });
});

// ---- queueWaitMs -------------------------------------------------------------------------------------------------------------------

test('queueWaitMs', () => {
  assert.equal(queueWaitMs({ minWaitMinutes: 5, timeoutMinutes: 60 }), 215 * 60_000);
  assert.equal(queueWaitMs({ minWaitMinutes: 30, timeoutMinutes: 120 }), 360 * 60_000);
  assert.equal(queueWaitMs(null), 120 * 60_000);
  assert.equal(queueWaitMs({ minWaitMinutes: null, timeoutMinutes: null }), 120 * 60_000);
});

// ---- gh.queueState -----------------------------------------------------------------------------------------------------------------

test('gh.queueState: one query; a queued PR carries its entry, a merged one its merge commit', () => {
  const { fake, gh } = mk([{ match: 'QueueState', ...prData(queued) }]);
  assert.deepEqual(gh.queueState(5), {
    enabled: true, inQueue: true, state: 'OPEN', head: HEAD, mergeSha: null,
    entry: { id: 'MQE_1', state: 'AWAITING_CHECKS', position: 2, enqueuedAt: '2026-11-09T08:00:00Z', headCommit: QUEUE_COMMIT },
  });
  assert.equal(fake.lines().filter((l) => l.startsWith('api graphql')).length, 1, 'one GraphQL query');
  const argv = fake.calls().find((c) => c.argv[0] === 'api').argv;
  assert.ok(argv.includes('number=5') && argv.includes('owner=acme') && argv.includes('name=widgets'), argv.join(' '));
  assert.ok(argv.includes('-F'), 'the number goes as a number (-F), the names as strings (-f)');

  const merged = mk([{ match: 'QueueState', ...prData({ id: 'PR_node1', state: 'MERGED', headRefOid: HEAD, isMergeQueueEnabled: true, mergeCommit: { oid: MERGE_SHA }, mergeQueueEntry: null }) }]);
  assert.deepEqual(merged.gh.queueState(5), { enabled: true, inQueue: false, state: 'MERGED', head: HEAD, mergeSha: MERGE_SHA, entry: null });
  const waiting = mk([{ match: 'QueueState', ...prData({ ...queued, mergeQueueEntry: { ...queued.mergeQueueEntry, state: 'QUEUED', headCommit: null } }) }]);
  assert.equal(waiting.gh.queueState(5).entry.headCommit, null);
});

test('gh.queueState: a missing pull request, a malformed reply or a gh failure throws (never "queue off")', () => {
  assert.throws(() => mk([{ match: 'QueueState', ...prData(null) }]).gh.queueState(5), GhError);
  assert.throws(() => mk([{ match: 'QueueState', ...prData({ ...queued, isMergeQueueEnabled: undefined }) }]).gh.queueState(5), GhError);
  assert.throws(() => mk([{ match: 'QueueState', ...prData({ ...queued, state: 'WEIRD' }) }]).gh.queueState(5), GhError);
  assert.throws(() => mk([{ match: 'QueueState', ...prData({ ...queued, mergeQueueEntry: { id: 'x' } }) }]).gh.queueState(5), GhError);
  assert.throws(() => mk([{ match: 'QueueState', code: 1, stderr: 'HTTP 502' }]).gh.queueState(5), GhError);
  assert.throws(() => mk([{ match: 'QueueState', stdoutJson: { errors: [{ message: 'RATE_LIMITED' }] } }]).gh.queueState(5), /RATE_LIMITED/);
});

// ---- gh.queueEvents ----------------------------------------------------------------------------------------------------------------

test('gh.queueEvents: added / removed / merged in timeline order, removals carry reason, actor and beforeCommit', () => {
  const nodes = [
    { __typename: 'AddedToMergeQueueEvent', createdAt: '2026-11-09T08:00:00Z', actor: { login: 'owner' } },
    { __typename: 'RemovedFromMergeQueueEvent', createdAt: '2026-11-09T08:10:00Z', reason: 'failed_checks', actor: { login: 'github-merge-queue' }, beforeCommit: { oid: QUEUE_COMMIT } },
    { __typename: 'AddedToMergeQueueEvent', createdAt: '2026-11-09T08:11:00Z', actor: { login: 'owner' } },
    { __typename: 'RemovedFromMergeQueueEvent', createdAt: '2026-11-09T08:20:00Z', reason: 'manual', actor: null, beforeCommit: null },
    { __typename: 'MergedEvent', createdAt: '2026-11-09T08:30:00Z', actor: { login: 'owner' } },
  ];
  const { fake, gh } = mk([{ match: 'QueueEvents', ...prData({ timelineItems: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } }) }]);
  assert.deepEqual(gh.queueEvents(5), [
    { type: 'added', at: '2026-11-09T08:00:00Z', reason: null, actor: 'owner', beforeCommit: null },
    { type: 'removed', at: '2026-11-09T08:10:00Z', reason: 'failed_checks', actor: 'github-merge-queue', beforeCommit: QUEUE_COMMIT },
    { type: 'added', at: '2026-11-09T08:11:00Z', reason: null, actor: 'owner', beforeCommit: null },
    { type: 'removed', at: '2026-11-09T08:20:00Z', reason: 'manual', actor: null, beforeCommit: null },
    { type: 'merged', at: '2026-11-09T08:30:00Z', reason: null, actor: 'owner', beforeCommit: null },
  ]);
  const query = fake.calls().find((c) => c.argv[0] === 'api').argv.find((a) => a.startsWith('query='));
  assert.match(query, /itemTypes:\s*\[ADDED_TO_MERGE_QUEUE_EVENT,\s*REMOVED_FROM_MERGE_QUEUE_EVENT,\s*MERGED_EVENT\]/);
});

test('gh.queueEvents: follows pages in order; an unknown event or a cursor that does not advance throws', () => {
  const page = (nodes, next) => prData({ timelineItems: { nodes, pageInfo: { hasNextPage: next !== null, endCursor: next } } });
  const added = { __typename: 'AddedToMergeQueueEvent', createdAt: '2026-11-09T08:00:00Z', actor: { login: 'owner' } };
  const merged = { __typename: 'MergedEvent', createdAt: '2026-11-09T08:30:00Z', actor: { login: 'owner' } };
  // The fake matches on argv: the second page is asked for with after=CUR1.
  const two = mk([{ match: 'after=CUR1', ...page([merged], null) }, { match: 'QueueEvents', ...page([added], 'CUR1') }]);
  assert.deepEqual(two.gh.queueEvents(5).map((e) => e.type), ['added', 'merged']);
  assert.throws(() => mk([{ match: 'QueueEvents', ...page([added], 'CUR1') }]).gh.queueEvents(5), /did not advance/);
  assert.throws(() => mk([{ match: 'QueueEvents', ...page([{ __typename: 'ClosedEvent', createdAt: 'x' }], null) }]).gh.queueEvents(5), GhError);
});

// ---- enqueue / dequeue -------------------------------------------------------------------------------------------------------------

test('gh.prNodeId reads the PR node id', () => {
  const { gh } = mk([{ match: 'PrNodeId', ...prData({ id: 'PR_node1' }) }]);
  assert.equal(gh.prNodeId(5), 'PR_node1');
  assert.throws(() => mk([{ match: 'PrNodeId', ...prData(null) }]).gh.prNodeId(5), GhError);
});

test('gh.enqueue sends expectedHeadOid; gh.dequeue names the PR node id', () => {
  const { fake, gh } = mk([
    { match: 'PrNodeId', ...prData({ id: 'PR_node1' }) },
    { match: 'enqueuePullRequest', stdoutJson: { data: { enqueuePullRequest: { mergeQueueEntry: { id: 'MQE_1', state: 'QUEUED', position: 3 } } } } },
    { match: 'dequeuePullRequest', stdoutJson: { data: { dequeuePullRequest: { mergeQueueEntry: { id: 'MQE_1' } } } } },
  ]);
  assert.deepEqual(gh.enqueue(5, HEAD), { id: 'MQE_1', state: 'QUEUED', position: 3 });
  const enq = fake.calls().find((c) => c.argv.join(' ').includes('enqueuePullRequest')).argv;
  assert.ok(enq.includes(`expectedHeadOid=${HEAD}`), enq.join(' '));
  assert.ok(enq.includes('pullRequestId=PR_node1'), enq.join(' '));
  assert.equal(gh.dequeue(5), undefined);
  const deq = fake.calls().find((c) => c.argv.join(' ').includes('dequeuePullRequest')).argv;
  assert.ok(deq.includes('id=PR_node1'), deq.join(' '));
});

test('gh.enqueue: a stale head or a reply without an entry throws; a bad sha is refused before any call', () => {
  const stale = mk([{ match: 'PrNodeId', ...prData({ id: 'PR_node1' }) }, { match: 'enqueuePullRequest', stdoutJson: { errors: [{ message: 'Head sha: expected head oid does not match the current head oid' }] } }]);
  assert.throws(() => stale.gh.enqueue(5, HEAD), /expected head oid/);
  const empty = mk([{ match: 'PrNodeId', ...prData({ id: 'PR_node1' }) }, { match: 'enqueuePullRequest', stdoutJson: { data: { enqueuePullRequest: { mergeQueueEntry: null } } } }]);
  assert.throws(() => empty.gh.enqueue(5, HEAD), GhError);
  const none = mk([]);
  assert.throws(() => none.gh.enqueue(5, 'abc'), TypeError);
  assert.deepEqual(none.fake.calls(), [], 'no gh call for a malformed sha');
});

// ---- the queue record, reconcile and the watcher (Task 2) -----------------------------------------------------------------------------
// These use a plain stub in place of the GitHub client: each read is a script (an Error in it is thrown; the last item repeats).

const repoDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-mqrec-'));
  execFileSync('git', ['init', '-q', dir]);
  return dir;
};
const APPROVAL = { items: 'abc123', areas: 'none', rulings: 'none' };
const IDENT = { repo: 'acme/widgets', repoId: 42 };
const script = (list) => {
  let i = 0;
  return () => {
    const item = list[Math.min(i, list.length - 1)];
    i += 1;
    if (item instanceof Error) throw item;
    return typeof item === 'function' ? item() : item;
  };
};
const st = (over = {}) => ({ enabled: true, inQueue: false, state: 'OPEN', head: HEAD, mergeSha: null, entry: null, ...over });
const inQ = (position = 2) => st({ inQueue: true, entry: { id: 'MQE_1', state: 'AWAITING_CHECKS', position, enqueuedAt: '2026-11-09T08:00:00Z', headCommit: null } });
const merged = st({ state: 'MERGED', mergeSha: MERGE_SHA });
const ev = (type, at, reason = null, beforeCommit = null) => ({ type, at: `2026-11-09T${at}Z`, reason, actor: type === 'removed' ? 'github-merge-queue' : 'owner', beforeCommit });
const added = (at = '08:00:00') => ev('added', at);
const removed = (reason, at = '08:30:00', before = QUEUE_COMMIT) => ev('removed', at, reason, before);
const clock = () => {
  const c = { t: Date.parse('2026-11-09T09:00:00Z'), slept: [] };
  c.now = () => c.t;
  c.sleep = async (ms) => { c.slept.push(ms); c.t += ms; };
  return c;
};
// states / events / views / issues are scripts; `calls` records the mutating calls.
// `issues`: label -> script of issue lists (any other label: none).
const stubGh = ({ states, events = [[]], views, issues = {}, dequeueThrows = false }) => {
  const calls = [];
  const nextState = script(states);
  const nextEvents = script(events);
  const nextView = script(views ?? [{ state: 'OPEN', labels: [], mergeCommit: null }]);
  const nextIssues = Object.fromEntries(Object.entries(issues).map(([k, v]) => [k, script(v)]));
  return {
    calls,
    queueState: () => nextState(),
    queueEvents: () => nextEvents(),
    prView: () => nextView(),
    listIssues: ({ label }) => (nextIssues[label] ? nextIssues[label]() : []),
    dequeue(n) { calls.push(`dequeue ${n}`); if (dequeueThrows) throw new Error('boom'); },
  };
};
const noBlockers = async () => [];

test('beginAttempt before enqueue: a crash after enqueue still counts the attempt', () => {
  const root = repoDir();
  const rec = beginAttempt(root, 7, HEAD, APPROVAL, IDENT);
  assert.equal(rec.attempts, 1);
  assert.deepEqual(Object.keys(rec.pending).sort(), ['at', 'head']);
  assert.equal(rec.pending.head, HEAD);
  // The process "dies" here. A new process reads the same record from disk: the attempt is counted, nothing is lost.
  const again = readQueueRecord(root, 7);
  assert.equal(again.attempts, 1);
  assert.equal(again.pending.head, HEAD);
  assert.deepEqual({ repo: again.repo, repoId: again.repoId, approval: again.approval, terminal: again.terminal, removals: again.removals, entryIds: again.entryIds }, { ...IDENT, approval: APPROVAL, terminal: null, removals: [], entryIds: [] });
  assert.ok(existsSync(queueRecordPath(root, 7)));
  assert.match(queueRecordPath(root, 7), /pipeline[\\/]merge-queue[\\/]pr-7\.json$/);
  assert.deepEqual(readdirSync(join(queueRecordPath(root, 7), '..')), ['pr-7.json'], 'atomic write leaves no temp file behind');
  assert.deepEqual(liveRecords(root).map((r) => r.pr), [7]);
  confirmAttempt(root, 7, 'MQE_1');
  const confirmed = readQueueRecord(root, 7);
  assert.equal(confirmed.pending, null);
  assert.deepEqual(confirmed.entryIds, ['MQE_1']);
  assert.equal(readQueueRecord(root, 8), null);
  assert.deepEqual(liveRecords(repoDir()), []);
});

test('record: hold owner goes session -> pending -> entry; a different head or a terminal record starts over', () => {
  const root = repoDir();
  openRecord(root, 7, HEAD, APPROVAL, IDENT);
  setHold(root, 7, { id: 11, login: 'owner', at: '2026-11-09T07:00:00Z', holdBlock: 'digest', liftedAt: '2026-11-09T08:00:00Z' });
  assert.equal(readQueueRecord(root, 7).hold.owner, 'session');
  beginAttempt(root, 7, HEAD, APPROVAL, IDENT);
  assert.equal(readQueueRecord(root, 7).hold.owner, 'pending');
  confirmAttempt(root, 7, 'MQE_1');
  assert.equal(readQueueRecord(root, 7).hold.owner, 'entry');
  assert.equal(readQueueRecord(root, 7).hold.holdBlock, 'digest');
  setHold(root, 7, null);
  assert.equal(readQueueRecord(root, 7).hold, null);
  endRecord(root, 7, 'removed', { now: () => Date.parse('2026-11-09T10:00:00Z') });
  const ended = readQueueRecord(root, 7);
  assert.equal(ended.terminal, 'removed');
  assert.equal(ended.terminalAt, '2026-11-09T10:00:00.000Z');
  assert.deepEqual(liveRecords(root), []);
  // A terminal record for the same head: a new attempt starts a fresh record and a fresh budget.
  noteRemoval(root, 7, { entryId: 'MQE_1', reason: REASON_GROUP_CHECKS, beforeCommit: QUEUE_COMMIT, at: '2026-11-09T08:30:00Z' });
  const fresh = beginAttempt(root, 7, HEAD, APPROVAL, IDENT);
  assert.equal(fresh.terminal, null);
  assert.equal(fresh.attempts, 1);
  assert.deepEqual(fresh.removals, []);
  // Another head resets too.
  const other = beginAttempt(root, 7, 'd'.repeat(40), APPROVAL, IDENT);
  assert.equal(other.head, 'd'.repeat(40));
  assert.equal(other.attempts, 1);
});

test('reconcile: in queue at the approved head => queued (no new attempt)', async () => {
  const root = repoDir();
  beginAttempt(root, 7, HEAD, APPROVAL, IDENT);
  const gh = stubGh({ states: [inQ(3)] });
  const r = await reconcile({ gh, root, pr: 7, head: HEAD });
  assert.equal(r.kind, 'queued');
  assert.equal(r.entry.position, 3);
  assert.equal(readQueueRecord(root, 7).attempts, 1);
});

test('reconcile: MERGED => merged with sha (a late merge commit is looked up again)', async () => {
  const root = repoDir();
  const r = await reconcile({ gh: stubGh({ states: [merged] }), root, pr: 7, head: HEAD });
  assert.deepEqual(r, { kind: 'merged', mergeSha: MERGE_SHA });
  const late = stubGh({ states: [st({ state: 'MERGED', mergeSha: null })], views: [{ state: 'MERGED', mergeCommit: { oid: MERGE_SHA } }] });
  const c = clock();
  assert.deepEqual(await reconcile({ gh: late, root, pr: 7, head: HEAD, sleep: c.sleep, pollMs: 10 }), { kind: 'merged', mergeSha: MERGE_SHA });
});

test('reconcile: closed, and a head that is not the approved one => head-moved / closed', async () => {
  const root = repoDir();
  assert.deepEqual(await reconcile({ gh: stubGh({ states: [st({ state: 'CLOSED' })] }), root, pr: 7, head: HEAD }), { kind: 'closed' });
  const other = 'd'.repeat(40);
  assert.deepEqual(await reconcile({ gh: stubGh({ states: [st({ head: other })] }), root, pr: 7, head: HEAD }), { kind: 'head-moved', head: other });
  assert.deepEqual(await reconcile({ gh: stubGh({ states: [inQ()].map((s) => ({ ...s, head: other })) }), root, pr: 7, head: HEAD }), { kind: 'head-moved', head: other });
});

test('reconcile: removal before our latest added event is ignored; one after it counts (timeline order, not timestamps)', async () => {
  const root = repoDir();
  beginAttempt(root, 7, HEAD, APPROVAL, IDENT);
  confirmAttempt(root, 7, 'MQE_1');
  // Same timestamp on every event: only the order decides.
  const same = (type, reason = null) => ({ type, at: '2026-11-09T08:00:00Z', reason, actor: 'x', beforeCommit: type === 'removed' ? QUEUE_COMMIT : null });
  const ignored = stubGh({ states: [st()], events: [[same('added'), same('removed', REASON_GROUP_CHECKS), same('added')]] });
  assert.deepEqual(await reconcile({ gh: ignored, root, pr: 7, head: HEAD }), { kind: 'not-queued' });
  const counts = stubGh({ states: [st()], events: [[same('added'), same('removed', REASON_GROUP_CHECKS)]] });
  const r = await reconcile({ gh: counts, root, pr: 7, head: HEAD });
  assert.equal(r.kind, 'removed');
  assert.equal(r.removal.reason, REASON_GROUP_CHECKS);
  assert.equal(r.removal.beforeCommit, QUEUE_COMMIT);
});

// #227: which events belong to a PENDING attempt is decided by the timeline, never by comparing this machine's clock with GitHub's.
test('beginAttempt stores the count of added events seen; reconcile attributes only events after it, whatever the clocks say (#227)', async () => {
  const before = [added('06:00:00'), removed(REASON_GROUP_CHECKS, '06:30:00')];
  const ours = [...before, added('08:00:00'), removed(REASON_GROUP_CHECKS, '08:10:00')];
  // The machine clock runs 10 minutes AHEAD of GitHub: the old wall-clock test read the genuine removal as "not ours" and dropped the attempt.
  const ahead = repoDir();
  const rec = beginAttempt(ahead, 7, HEAD, APPROVAL, { ...IDENT, gh: { queueEvents: () => before }, now: () => Date.parse('2026-11-09T08:20:00Z') });
  assert.equal(rec.pending.addedSeen, 1);
  const r = await reconcile({ gh: stubGh({ states: [st()], events: [ours] }), root: ahead, pr: 7, head: HEAD });
  assert.equal(r.kind, 'removed');
  assert.equal(r.removal.at, '2026-11-09T08:10:00Z');
  assert.equal(readQueueRecord(ahead, 7).attempts, 1, 'the attempt stays counted');
  // The machine clock runs far BEHIND GitHub's: the old removal (already on the timeline when the attempt began) was read as this attempt's.
  const behind = repoDir();
  beginAttempt(behind, 7, HEAD, APPROVAL, { ...IDENT, gh: { queueEvents: () => before }, now: () => Date.parse('2026-11-01T00:00:00Z') });
  const logged = [];
  assert.deepEqual(await reconcile({ gh: stubGh({ states: [st()], events: [before] }), root: behind, pr: 7, head: HEAD, log: (m) => logged.push(m) }), { kind: 'not-queued' });
  assert.equal(readQueueRecord(behind, 7).attempts, 0, 'an enqueue that never landed is not counted');
  assert.equal(logged.length, 1);
});

test('beginAttempt without a readable timeline stores no anchor; a pending record without one keeps the wall-clock reading (#227 back-compat)', async () => {
  const root = repoDir();
  const rec = beginAttempt(root, 7, HEAD, APPROVAL, { ...IDENT, gh: { queueEvents: () => { throw new Error('rate limited'); } } });
  assert.deepEqual(Object.keys(rec.pending).sort(), ['at', 'head']);
  assert.equal(beginAttempt(repoDir(), 7, HEAD, APPROVAL, IDENT).pending.addedSeen, undefined, 'no gh given: no anchor');
  // A record written before the anchor existed: a removal newer than the attempt counts, an older one does not.
  const mark = (dir, atMs) => beginAttempt(dir, 7, HEAD, APPROVAL, { ...IDENT, now: () => atMs });
  const fresh = repoDir();
  mark(fresh, Date.parse('2026-11-09T08:00:00Z'));
  assert.equal((await reconcile({ gh: stubGh({ states: [st()], events: [[added('08:05:00'), removed(REASON_GROUP_CHECKS, '08:10:00')]] }), root: fresh, pr: 7, head: HEAD })).kind, 'removed');
  const old = repoDir();
  mark(old, Date.parse('2026-11-09T09:00:00Z'));
  assert.deepEqual(await reconcile({ gh: stubGh({ states: [st()], events: [[added('06:00:00'), removed(REASON_GROUP_CHECKS, '06:30:00')]] }), root: old, pr: 7, head: HEAD }), { kind: 'not-queued' });
});

test('reconcile: a removal with reason merged (the PR not yet shown as merged) reads as merged', async () => {
  const root = repoDir();
  const gh = stubGh({ states: [st()], events: [[added(), removed(REASON_MERGED, '08:40:00', MERGE_SHA)]] });
  assert.deepEqual(await reconcile({ gh, root, pr: 7, head: HEAD }), { kind: 'merged', mergeSha: MERGE_SHA });
  const viaEvent = stubGh({ states: [st()], events: [[added(), ev('merged', '08:40:00')]], views: [{ state: 'OPEN', mergeCommit: { oid: MERGE_SHA } }] });
  assert.equal((await reconcile({ gh: viaEvent, root, pr: 7, head: HEAD })).kind, 'merged');
});

test('pending attempt reconciled not-queued => attempt dropped; a later failed_checks still re-queues once', async () => {
  const root = repoDir();
  beginAttempt(root, 7, HEAD, APPROVAL, IDENT);
  const logged = [];
  // The enqueue never landed: no entry, and the only event is an OLD removal from before this attempt.
  const gh = stubGh({ states: [st()], events: [[ev('added', '06:00:00'), removed(REASON_GROUP_CHECKS, '06:30:00')]] });
  assert.deepEqual(await reconcile({ gh, root, pr: 7, head: HEAD, log: (m) => logged.push(m) }), { kind: 'not-queued' });
  const dropped = readQueueRecord(root, 7);
  assert.equal(dropped.attempts, 0);
  assert.equal(dropped.pending, null);
  assert.equal(logged.length, 1);
  // The retry: enqueue lands, then the group fails once.
  beginAttempt(root, 7, HEAD, APPROVAL, IDENT);
  confirmAttempt(root, 7, 'MQE_2');
  noteRemoval(root, 7, { entryId: 'MQE_2', reason: REASON_GROUP_CHECKS, beforeCommit: QUEUE_COMMIT, at: '2026-11-09T09:30:00Z' });
  assert.equal(mayRequeue(readQueueRecord(root, 7), HEAD, REASON_GROUP_CHECKS), true);
});

test('mayRequeue: once per head, across restarts (record on disk); a repeated note of the same removal is one', () => {
  const root = repoDir();
  beginAttempt(root, 7, HEAD, APPROVAL, IDENT);
  confirmAttempt(root, 7, 'MQE_1');
  const first = { entryId: 'MQE_1', reason: REASON_GROUP_CHECKS, beforeCommit: QUEUE_COMMIT, at: '2026-11-09T08:30:00Z' };
  noteRemoval(root, 7, first);
  noteRemoval(root, 7, first);
  assert.equal(readQueueRecord(root, 7).removals.length, 1, 'the same removal noted twice counts once');
  assert.equal(mayRequeue(readQueueRecord(root, 7), HEAD, REASON_GROUP_CHECKS), true);
  assert.equal(mayRequeue(readQueueRecord(root, 7), 'd'.repeat(40), REASON_GROUP_CHECKS), false, 'another head is another approval');
  beginAttempt(root, 7, HEAD, APPROVAL, IDENT);
  confirmAttempt(root, 7, 'MQE_2');
  assert.equal(readQueueRecord(root, 7).attempts, 2);
  assert.equal(mayRequeue(readQueueRecord(root, 7), HEAD, REASON_GROUP_CHECKS), true, 'still one confirmed removal: the re-queue itself does not spend it');
  noteRemoval(root, 7, { entryId: 'MQE_2', reason: REASON_GROUP_CHECKS, beforeCommit: 'e'.repeat(40), at: '2026-11-09T09:30:00Z' });
  assert.equal(mayRequeue(readQueueRecord(root, 7), HEAD, REASON_GROUP_CHECKS), false, 'a second confirmed removal ends the budget');
});

// #1148 review round 1. R1-B1: the removals of a head carry into the head's next record, each counted once by its identity: GitHub still shows the previous record's
// last removal as the newest one, and noting it again on the new record (a retry after enqueue-failed) must not read as a second failure of the same kind.
test('#1148 R1-B1: a removal the new record notes again (GitHub still shows it) is the SAME removal: no repeated failure, the one re-queue stays', () => {
  const root = repoDir();
  const rem = (id, at, signature) => ({ entryId: id, reason: REASON_GROUP_CHECKS, beforeCommit: QUEUE_COMMIT, at, signature });
  beginAttempt(root, 7, HEAD, APPROVAL, IDENT);
  noteRemoval(root, 7, rem('MQE_1', '2026-11-09T08:30:00Z', 'ci :: unit'));
  noteRemoval(root, 7, rem('MQE_2', '2026-11-09T09:30:00Z', 'ci :: pgTAP'));
  endRecord(root, 7, 'removed');
  openRecord(root, 7, HEAD, APPROVAL, IDENT); // the owner's fresh word
  assert.deepEqual(readQueueRecord(root, 7).failures.map((f) => f.signature), ['ci :: unit', 'ci :: pgTAP']);
  noteRemoval(root, 7, rem('MQE_2', '2026-11-09T09:30:00Z', 'ci :: pgTAP')); // read again from GitHub's timeline
  assert.equal(repeatedFailure(readQueueRecord(root, 7)), null, 'one real failure of each kind so far');
  assert.equal(mayRequeue(readQueueRecord(root, 7), HEAD, REASON_GROUP_CHECKS), true);
  noteRemoval(root, 7, rem('MQE_3', '2026-11-09T10:30:00Z', 'ci :: unit')); // a real new one that repeats the first
  assert.equal(repeatedFailure(readQueueRecord(root, 7)), 'ci :: unit');
  noteRemoval(root, 7, rem('MQE_4', '2026-11-09T11:30:00Z', null));
  assert.equal(readQueueRecord(root, 7).removals.length, 3);
});

// R2-B2: revision 50c32570 wrote `failures` as bare signature strings; such a record must still count them (and keep them when the head's record is reopened).
test('#1148 R2-B2: a record whose `failures` holds a bare signature string counts it: a matching new removal is a repeated failure, and the string survives a reopen', () => {
  const root = repoDir();
  openRecord(root, 7, HEAD, APPROVAL, IDENT);
  const file = queueRecordPath(root, 7);
  const rec = { ...readQueueRecord(root, 7), failures: ['ci :: unit'] };
  writeFileSync(file, JSON.stringify(rec));
  noteRemoval(root, 7, { entryId: 'MQE_1', reason: REASON_GROUP_CHECKS, beforeCommit: QUEUE_COMMIT, at: '2026-11-09T08:30:00Z', signature: 'ci :: unit' });
  assert.equal(repeatedFailure(readQueueRecord(root, 7)), 'ci :: unit');
  assert.equal(mayRequeue(readQueueRecord(root, 7), HEAD, REASON_GROUP_CHECKS), false);
  endRecord(root, 7, 'removed');
  openRecord(root, 7, HEAD, APPROVAL, IDENT);
  assert.equal(repeatedFailure(readQueueRecord(root, 7)), 'ci :: unit', 'the history is carried into the reopened record');
});

// R1-B2: an ended record of another head keeps its own history: a watch of a head queued elsewhere does not write that head's removal onto it.
test('#1148 R1-B2: watching an externally queued head J never notes its removal on the ended record of head H', async () => {
  const OTHER = 'd'.repeat(40);
  const c = clock();
  const root = repoDir();
  beginAttempt(root, 7, HEAD, APPROVAL, IDENT);
  noteRemoval(root, 7, { entryId: 'MQE_1', reason: REASON_GROUP_CHECKS, beforeCommit: QUEUE_COMMIT, at: '2026-11-09T07:30:00Z', signature: 'ci :: unit' });
  endRecord(root, 7, 'removed');
  const gh = stubGh({ states: [{ ...inQ(), head: OTHER }, st({ head: OTHER })], events: [[added(), removed(REASON_GROUP_CHECKS)]] });
  const r = await watchQueue({ gh, root, pr: 7, head: OTHER, budgetMs: 3_600_000, blockers: noBlockers, now: c.now, sleep: c.sleep });
  assert.equal(r.state, 'removed');
  assert.equal(readQueueRecord(root, 7).removals.length, 1, "H's record is untouched");
});

// R1-B3: the status list is every status ever posted: only the newest of a context counts, or two different failures could share a signature.
test('#1148 R1-B3: a status that failed and then recovered is not part of the failure signature', () => {
  const run = (statuses) => ({ checkRunsOf: () => [], statusesOf: () => statuses });
  const lintFailing = run([{ context: 'unit', state: 'failure' }, { context: 'lint', state: 'success' }, { context: 'lint', state: 'failure' }]); // newest first
  const unitFailing = run([{ context: 'lint', state: 'failure' }, { context: 'unit', state: 'success' }, { context: 'unit', state: 'failure' }]);
  assert.equal(failureSignature(lintFailing, QUEUE_COMMIT), 'unit');
  assert.equal(failureSignature(unitFailing, QUEUE_COMMIT), 'lint');
});

test('manual removal never re-queues; unknown reasons never re-queue', () => {
  const root = repoDir();
  beginAttempt(root, 7, HEAD, APPROVAL, IDENT);
  noteRemoval(root, 7, { entryId: 'MQE_1', reason: REASON_MANUAL, beforeCommit: null, at: '2026-11-09T08:30:00Z' });
  const rec = readQueueRecord(root, 7);
  assert.equal(mayRequeue(rec, HEAD, REASON_MANUAL), false);
  assert.equal(mayRequeue(rec, HEAD, 'timeout'), false);
  assert.equal(mayRequeue(rec, HEAD, null), false);
  assert.equal(mayRequeue(null, HEAD, REASON_GROUP_CHECKS), false);
  assert.deepEqual([...REQUEUE_REASONS], [REASON_GROUP_CHECKS]);
  assert.deepEqual([REASON_GROUP_CHECKS, REASON_MANUAL, REASON_MERGED], ['failed_checks', 'manual', 'merged']);
});

test('record written under the old repo name matches after a move (sameRepo / repoId)', () => {
  const root = repoDir();
  const rec = beginAttempt(root, 7, HEAD, APPROVAL, { repo: 'acme/old-name', repoId: 42 });
  const move = { from: 'acme/old-name', to: 'acme/widgets', at: new Date(Date.parse(rec.createdAt) + 60_000).toISOString(), repoId: 42 };
  assert.equal(recordIsFor(rec, { repo: 'acme/widgets', repoId: 42, moves: [move] }), true, 'same repository id');
  assert.equal(recordIsFor(rec, { repo: 'acme/widgets', repoId: 42 }), true, 'the numeric id alone is enough');
  assert.equal(recordIsFor(rec, { repo: 'acme/widgets', repoId: 43, moves: [move] }), false, 'another repository that took the name');
  assert.equal(recordIsFor(rec, { repo: 'ACME/Old-Name', repoId: null }), true, 'same name, case-insensitive');
  assert.equal(recordIsFor({ ...rec, repoId: null }, { repo: 'acme/widgets', repoId: null, moves: [move] }), true, 'no ids: the recorded move links the names');
  assert.equal(recordIsFor({ ...rec, repoId: null }, { repo: 'acme/widgets', repoId: null, moves: [] }), false, 'no ids, no move: not the same');
  assert.deepEqual(liveRecords(root, { repo: 'acme/widgets', repoId: 42 }).map((r) => r.pr), [7]);
  assert.deepEqual(liveRecords(root, { repo: 'acme/other', repoId: 99 }), []);
});

// ---- watchQueue --------------------------------------------------------------------------------------------------------------------

test('watchQueue: inQ, inQ, MERGED => merged (record ends merged)', async () => {
  const root = repoDir();
  beginAttempt(root, 7, HEAD, APPROVAL, IDENT);
  confirmAttempt(root, 7, 'MQE_1');
  const c = clock();
  const gh = stubGh({ states: [inQ(2), inQ(1), merged] });
  const r = await watchQueue({ gh, root, pr: 7, head: HEAD, budgetMs: 3_600_000, pollMs: 90_000, blockers: noBlockers, now: c.now, sleep: c.sleep });
  assert.deepEqual(r, { state: 'merged', mergeSha: MERGE_SHA });
  assert.deepEqual(c.slept, [90_000, 90_000]);
  assert.equal(readQueueRecord(root, 7).terminal, 'merged');
});

test('watchQueue: removed for failed_checks => removed with the removal, noted once on disk', async () => {
  const root = repoDir();
  beginAttempt(root, 7, HEAD, APPROVAL, IDENT);
  confirmAttempt(root, 7, 'MQE_1');
  const c = clock();
  const gh = stubGh({ states: [inQ(), st()], events: [[added(), removed(REASON_GROUP_CHECKS)]] });
  const r = await watchQueue({ gh, root, pr: 7, head: HEAD, budgetMs: 3_600_000, blockers: noBlockers, now: c.now, sleep: c.sleep });
  assert.equal(r.state, 'removed');
  assert.equal(r.removal.reason, REASON_GROUP_CHECKS);
  assert.equal(readQueueRecord(root, 7).removals.length, 1);
  assert.equal(readQueueRecord(root, 7).terminal, null, 'the caller decides: re-queue or end');
  assert.equal(gh.calls.length, 0, 'a removal is never answered with a dequeue');
});

// #230: a watch started from a worktree at another head (OTHER) than the live record's (HEAD) follows the record's head.
test('watchQueue: a live record\'s head is the one watched; a worktree at another head still sees a removal / confirmed dequeue of the entry (#230)', async () => {
  const OTHER = 'd'.repeat(40);
  const c = clock();
  const removedRoot = repoDir();
  beginAttempt(removedRoot, 7, HEAD, APPROVAL, IDENT);
  confirmAttempt(removedRoot, 7, 'MQE_1');
  const gone = stubGh({ states: [inQ(), st()], events: [[added(), removed(REASON_GROUP_CHECKS)]] });
  const r = await watchQueue({ gh: gone, root: removedRoot, pr: 7, head: OTHER, budgetMs: 3_600_000, blockers: noBlockers, now: c.now, sleep: c.sleep });
  assert.equal(r.state, 'removed', 'not head-moved');
  assert.equal(r.removal.reason, REASON_GROUP_CHECKS);
  assert.equal(readQueueRecord(removedRoot, 7).removals.length, 1);
  assert.equal(mayRequeue(readQueueRecord(removedRoot, 7), OTHER, REASON_GROUP_CHECKS), false, 'the record is not re-queued for the other head');

  const stoppedRoot = repoDir();
  beginAttempt(stoppedRoot, 7, HEAD, APPROVAL, IDENT);
  confirmAttempt(stoppedRoot, 7, 'MQE_1');
  const stopped = stubGh({
    states: [inQ(), inQ(), st()], events: [[added(), removed(REASON_MANUAL, '08:20:00', null)]],
    views: [{ state: 'OPEN', labels: [], mergeCommit: null }, { state: 'OPEN', labels: [{ name: 'needs-human' }], mergeCommit: null }],
  });
  const b = await watchQueue({ gh: stopped, root: stoppedRoot, pr: 7, head: OTHER, budgetMs: 3_600_000, now: c.now, sleep: c.sleep });
  assert.equal(b.state, 'blocked', 'not head-moved');
  assert.equal(b.dequeued, true);
  assert.equal(readQueueRecord(stoppedRoot, 7).terminal, 'blocked');

  // No live record (or one that ended): the head the caller names is the one compared, as before.
  const bare = repoDir();
  const moved = stubGh({ states: [st()] });
  assert.equal((await watchQueue({ gh: moved, root: bare, pr: 7, head: OTHER, budgetMs: 3_600_000, blockers: noBlockers, now: c.now, sleep: c.sleep })).state, 'head-moved');
});

test('watchQueue: needs-human added while queued => dequeue called, blocked', async () => {
  const c = clock();
  const root = repoDir();
  const gh = stubGh({
    states: [inQ(), inQ(), st()], // the 3rd read is the confirm after the dequeue
    events: [[added(), removed(REASON_MANUAL, '08:20:00', null)]],
    views: [{ state: 'OPEN', labels: [], mergeCommit: null }, { state: 'OPEN', labels: [{ name: 'needs-human' }], mergeCommit: null }],
  });
  // No `blockers` given: the default is the real waitBlockers(gh, { base: null }) rule.
  const r = await watchQueue({ gh, root, pr: 7, head: HEAD, budgetMs: 3_600_000, now: c.now, sleep: c.sleep });
  assert.equal(r.state, 'blocked');
  assert.equal(r.dequeued, true);
  assert.match(r.problems.join(' '), /needs-human/);
  assert.deepEqual(gh.calls, ['dequeue 7']);
});

test('watchQueue: pause issue opened while queued => dequeue called, blocked', async () => {
  const c = clock();
  const root = repoDir();
  const gh = stubGh({
    states: [inQ(), inQ(), st()],
    events: [[added(), removed(REASON_MANUAL, '08:20:00', null)]],
    issues: { 'pipeline-pause': [[], [{ number: 9 }]] },
  });
  const r = await watchQueue({ gh, root, pr: 7, head: HEAD, budgetMs: 3_600_000, now: c.now, sleep: c.sleep });
  assert.equal(r.state, 'blocked');
  assert.match(r.problems.join(' '), /pipeline-pause issue #9/);
  assert.deepEqual(gh.calls, ['dequeue 7']);
});

test('watchQueue: dequeue races a merge => merged + warning', async () => {
  const c = clock();
  const root = repoDir();
  beginAttempt(root, 7, HEAD, APPROVAL, IDENT);
  confirmAttempt(root, 7, 'MQE_1');
  const gh = stubGh({ states: [inQ(), merged] });
  const r = await watchQueue({ gh, root, pr: 7, head: HEAD, budgetMs: 3_600_000, blockers: async () => ['blocking label(s): needs-human'], now: c.now, sleep: c.sleep });
  assert.equal(r.state, 'merged');
  assert.equal(r.mergeSha, MERGE_SHA);
  assert.match(r.warning, /merged/);
  assert.deepEqual(gh.calls, ['dequeue 7']);
  assert.equal(readQueueRecord(root, 7).terminal, 'merged');
});

test('watchQueue: a dequeue that does not take effect => blocked, dequeued false', async () => {
  const c = clock();
  const root = repoDir();
  const gh = stubGh({ states: [inQ()], dequeueThrows: true });
  const r = await watchQueue({ gh, root, pr: 7, head: HEAD, budgetMs: 3_600_000, blockers: async () => ['open pipeline-pause issue #9'], now: c.now, sleep: c.sleep });
  assert.equal(r.state, 'blocked');
  assert.equal(r.dequeued, false);
});

test('watchQueue: thrown poll retried; budget => still-queued, no dequeue', async () => {
  const c = clock();
  const root = repoDir();
  beginAttempt(root, 7, HEAD, APPROVAL, IDENT);
  confirmAttempt(root, 7, 'MQE_1');
  const gh = stubGh({ states: [new Error('rate limited'), inQ(4)] });
  const r = await watchQueue({ gh, root, pr: 7, head: HEAD, budgetMs: 360_000, pollMs: 90_000, blockers: noBlockers, now: c.now, sleep: c.sleep });
  assert.deepEqual(r, { state: 'still-queued', position: 4 });
  assert.deepEqual(gh.calls, [], 'budget expiry never dequeues');
  assert.equal(readQueueRecord(root, 7).terminal, null);
  assert.ok(c.t - Date.parse('2026-11-09T09:00:00Z') <= 360_000, 'never sleeps past the budget');
});

test('watchQueue: head-moved and closed end the watch without touching the queue', async () => {
  const c = clock();
  const root = repoDir();
  const other = 'd'.repeat(40);
  assert.deepEqual(await watchQueue({ gh: stubGh({ states: [st({ head: other })] }), root, pr: 7, head: HEAD, budgetMs: 1000, blockers: noBlockers, now: c.now, sleep: c.sleep }), { state: 'head-moved' });
  const gh = stubGh({ states: [st({ state: 'CLOSED' })] });
  assert.deepEqual(await watchQueue({ gh, root, pr: 7, head: HEAD, budgetMs: 1000, blockers: noBlockers, now: c.now, sleep: c.sleep }), { state: 'closed' });
  assert.deepEqual(gh.calls, []);
});

test('watchQueue: hold lifted, needs-human re-added while queued => dequeue, blocked, label left as set, record terminal', async () => {
  const c = clock();
  const root = repoDir();
  openRecord(root, 7, HEAD, APPROVAL, IDENT);
  setHold(root, 7, { id: 11, login: 'owner', at: '2026-11-09T07:00:00Z', holdBlock: 'digest', liftedAt: '2026-11-09T08:00:00Z' });
  beginAttempt(root, 7, HEAD, APPROVAL, IDENT);
  confirmAttempt(root, 7, 'MQE_1');
  // The lifted label is off; a needs-human on the PR NOW is a new hold, so it blocks (no exemption after the lift).
  const gh = stubGh({
    states: [inQ(), st()],
    events: [[added(), removed(REASON_MANUAL, '08:20:00', null)]],
    views: [{ state: 'OPEN', labels: [{ name: 'needs-human' }], mergeCommit: null }],
  });
  const r = await watchQueue({ gh, root, pr: 7, head: HEAD, budgetMs: 3_600_000, now: c.now, sleep: c.sleep });
  assert.equal(r.state, 'blocked');
  assert.deepEqual(gh.calls, ['dequeue 7'], 'no label call exists on the stub: nothing re-added or restored');
  assert.equal(readQueueRecord(root, 7).terminal, 'blocked');
});

test('watchQueue: blocked with a lifted hold and the label OFF leaves the record live for the hold restore', async () => {
  const c = clock();
  const root = repoDir();
  openRecord(root, 7, HEAD, APPROVAL, IDENT);
  setHold(root, 7, { id: 11, login: 'owner', at: '2026-11-09T07:00:00Z', holdBlock: 'digest', liftedAt: '2026-11-09T08:00:00Z' });
  beginAttempt(root, 7, HEAD, APPROVAL, IDENT);
  confirmAttempt(root, 7, 'MQE_1');
  const gh = stubGh({ states: [inQ(), st()], events: [[added(), removed(REASON_MANUAL, '08:20:00', null)]], issues: { 'pipeline-pause': [[{ number: 9 }]] } });
  const r = await watchQueue({ gh, root, pr: 7, head: HEAD, budgetMs: 3_600_000, now: c.now, sleep: c.sleep });
  assert.equal(r.state, 'blocked');
  const rec = readQueueRecord(root, 7);
  assert.equal(rec.terminal, null, 'the label has not been restored yet: settleRecord / the caller still owns that');
  assert.equal(rec.hold.owner, 'entry');
});

// ---- round-1 review fixes ----------------------------------------------------------------------------------------------------------

test('R1-B1 watchQueue: a stop condition whose dequeue is NOT confirmed leaves the record live (the next sweep retries), even with no hold', async () => {
  const c = clock();
  const root = repoDir();
  beginAttempt(root, 7, HEAD, APPROVAL, IDENT);
  confirmAttempt(root, 7, 'MQE_1');
  const gh = stubGh({ states: [inQ()], dequeueThrows: true });
  const r = await watchQueue({ gh, root, pr: 7, head: HEAD, budgetMs: 3_600_000, blockers: async () => ['open pipeline-pause issue #9'], now: c.now, sleep: c.sleep });
  assert.equal(r.state, 'blocked');
  assert.equal(r.dequeued, false);
  assert.equal(readQueueRecord(root, 7).terminal, null, 'the entry may still be live: settleRecord / final-gate must still find the record');
  assert.equal(liveRecords(root).length, 1);
  // the next settle retries the dequeue and, once confirmed, ends the record
  const again = await watchQueue({ gh: stubGh({ states: [inQ(), st()], events: [[added(), removed(REASON_MANUAL, '08:20:00', null)]] }), root, pr: 7, head: HEAD, budgetMs: 3_600_000, blockers: async () => ['open pipeline-pause issue #9'], now: c.now, sleep: c.sleep });
  assert.equal(again.dequeued, true);
  assert.equal(readQueueRecord(root, 7).terminal, 'blocked');
});

test('R1-F1 reconcile: queued at the recorded head while the local worktree is elsewhere => queued (a live entry is never head-moved)', async () => {
  const root = repoDir();
  const other = 'd'.repeat(40);
  beginAttempt(root, 7, HEAD, APPROVAL, IDENT);
  confirmAttempt(root, 7, 'MQE_1');
  const r = await reconcile({ gh: stubGh({ states: [inQ(3)] }), root, pr: 7, head: other });
  assert.equal(r.kind, 'queued');
  assert.equal(r.entry.position, 3);
  // not queued, or queued at some head the record does not know: still head-moved
  assert.deepEqual(await reconcile({ gh: stubGh({ states: [st()] }), root, pr: 7, head: other }), { kind: 'head-moved', head: HEAD });
  assert.deepEqual(await reconcile({ gh: stubGh({ states: [{ ...inQ(), head: 'f'.repeat(40) }] }), root, pr: 7, head: other }), { kind: 'head-moved', head: 'f'.repeat(40) });
});

// ---- review round 2 ---------------------------------------------------------------------------------------------------------------------

// R2-F4: a live record for the head keeps what it was opened with, except that the owner's word becomes required when a later enqueue of the same head stands on it
// (a first enqueue that never landed, then the run was taken over and the owner said "merge"). It is only ever upgraded: a later ordinary call never lowers it.
test('R2-F4: openRecord upgrades a live record\'s approval.ownerRequired to true and never downgrades it', () => {
  const root = repoDir();
  const first = openRecord(root, 7, HEAD, APPROVAL, IDENT);
  assert.notEqual(first.approval.ownerRequired, true);
  const upgraded = openRecord(root, 7, HEAD, { ...APPROVAL, ownerRequired: true }, IDENT);
  assert.equal(upgraded.approval.ownerRequired, true);
  assert.equal(readQueueRecord(root, 7).approval.ownerRequired, true, 'written to disk');
  assert.equal(upgraded.createdAt, first.createdAt, 'the same record, not a new one');
  for (const approval of [APPROVAL, { ...APPROVAL, ownerRequired: false }, undefined]) {
    openRecord(root, 7, HEAD, approval, IDENT);
    assert.equal(readQueueRecord(root, 7).approval.ownerRequired, true, 'never downgraded');
  }
  assert.equal(beginAttempt(root, 7, HEAD, { ...APPROVAL, ownerRequired: false }, IDENT).approval.ownerRequired, true, 'nor by beginAttempt');
});

// ---- watchQueue progress lines (#244) -------------------------------------------------------------------------------------------------
// `P merge` used to print nothing for the whole wait (a 100-minute queue ran silently). The watch now speaks every heartbeatMs, warns once per stall window and says
// how it ended. The clock starts at 09:00:00Z, so an entry enqueued at 09:00:00Z has been queued as long as the watch has run.

const T0 = '2026-11-09T09:00:00Z';
const GROUP = 'f'.repeat(40);
const queuedAt = (over = {}) => (position = 2) => st({ inQueue: true, entry: { id: 'MQE_1', state: 'AWAITING_CHECKS', position, enqueuedAt: T0, headCommit: GROUP, ...over } });
// A gh whose group commit has checks to read; `reads` counts every check read (runs + statuses).
const withChecks = (base, { runs = [], statuses = [], fail = false } = {}) => {
  const reads = { runs: 0, statuses: 0 };
  return Object.assign(base, {
    reads,
    checkRunsOf: () => { reads.runs += 1; if (fail) throw new Error('rate limited'); return runs; },
    statusesOf: () => { reads.statuses += 1; return statuses; },
  });
};
const logger = (c) => {
  const lines = [];
  return { lines, log: (l) => lines.push({ at: c.t - Date.parse(T0), l }) };
};
const MIN = 60_000;

test('watchQueue progress: a 100-minute wait prints a heartbeat every ~4 min (not silence), reads the checks once per beat, and nothing between beats', async () => {
  const c = clock();
  const { lines, log } = logger(c);
  const gh = withChecks(stubGh({ states: [() => queuedAt()(2)] }), { runs: [{ id: 1, name: 'ci', status: 'in_progress', conclusion: null }] });
  const r = await watchQueue({ gh, root: repoDir(), pr: 7, head: HEAD, budgetMs: 100 * MIN, pollMs: 90_000, blockers: noBlockers, now: c.now, sleep: c.sleep, log });
  assert.equal(r.state, 'still-queued');
  const beats = lines.filter((x) => /^PR #7 queued \d+ min:/.test(x.l));
  assert.ok(beats.length >= 20 && beats.length <= 25, `about 25 beats over 100 min, got ${beats.length}`);
  for (let i = 1; i < beats.length; i += 1) assert.ok(beats[i].at - beats[i - 1].at >= 240_000, 'no beat sooner than heartbeatMs after the last');
  assert.equal(gh.reads.runs, beats.length, 'the checks are read once per beat, never per poll (polls: ~67)');
  assert.match(beats[0].l, /^PR #7 queued 4 min: AWAITING_CHECKS, position 2, group commit f{12}: checks 0 passed \/ 1 pending \/ 0 failed \(pending: ci\)$/);
  assert.equal(lines.length, beats.length + lines.filter((x) => /not moved/.test(x.l)).length + 1, 'only beats, stall warnings and the one exit line');
});

test('watchQueue progress: before GitHub builds the group commit the line says "group not built yet" and reads no checks', async () => {
  const c = clock();
  const { lines, log } = logger(c);
  const gh = withChecks(stubGh({ states: [() => queuedAt({ headCommit: null, state: 'QUEUED' })(3)] }));
  await watchQueue({ gh, root: repoDir(), pr: 7, head: HEAD, budgetMs: 10 * MIN, blockers: noBlockers, now: c.now, sleep: c.sleep, log });
  assert.match(lines[0].l, /^PR #7 queued 4 min: QUEUED, position 3, group not built yet$/);
  assert.equal(gh.reads.runs + gh.reads.statuses, 0);
});

test('watchQueue progress: the check summary uses the latest run per name and the newest status per context, and names what is pending / failed', async () => {
  const c = clock();
  const { lines, log } = logger(c);
  const gh = withChecks(stubGh({ states: [() => queuedAt()(1)] }), {
    runs: [
      { id: 1, name: 'ci', status: 'completed', conclusion: 'failure' }, // rerun below passed: the latest counts
      { id: 2, name: 'ci', status: 'completed', conclusion: 'success' },
      { id: 3, name: 'e2e', status: 'queued', conclusion: null },
      { id: 4, name: 'lint', status: 'completed', conclusion: 'timed_out' },
    ],
    statuses: [{ context: 'Test integrity', state: 'success' }, { context: 'Hard-stop scan', state: 'pending' }, { context: 'Test integrity', state: 'failure' }],
  });
  await watchQueue({ gh, root: repoDir(), pr: 7, head: HEAD, budgetMs: 5 * MIN, blockers: noBlockers, now: c.now, sleep: c.sleep, log });
  assert.match(lines[0].l, /checks 2 passed \/ 2 pending \/ 1 failed \(pending: Hard-stop scan, e2e; failed: lint\)$/);
});

test('watchQueue progress: a failed check run is not hidden by a passing status of the same name', async () => {
  const c = clock();
  const { lines, log } = logger(c);
  const gh = withChecks(stubGh({ states: [() => queuedAt()(1)] }), {
    runs: [{ id: 1, name: 'ci', status: 'completed', conclusion: 'failure' }],
    statuses: [{ context: 'ci', state: 'success' }],
  });
  await watchQueue({ gh, root: repoDir(), pr: 7, head: HEAD, budgetMs: 5 * MIN, blockers: noBlockers, now: c.now, sleep: c.sleep, log });
  assert.match(lines[0].l, /checks 0 passed \/ 0 pending \/ 1 failed \(failed: ci\)$/);
});

test('watchQueue progress: once GitHub stops showing the entry the beat says so, not the old position', async () => {
  const c = clock();
  const { lines, log } = logger(c);
  const gh = withChecks(stubGh({ states: [() => queuedAt()(2), () => st()] }), { runs: [{ id: 1, name: 'ci', status: 'in_progress', conclusion: null }] });
  const r = await watchQueue({ gh, root: repoDir(), pr: 7, head: HEAD, budgetMs: 20 * MIN, pollMs: 90_000, blockers: noBlockers, now: c.now, sleep: c.sleep, log });
  assert.equal(r.position, null, 'the result does not carry the last position GitHub showed');
  const beats = lines.map((x) => x.l).filter((l) => /^PR #7 (queued|not visible)/.test(l));
  assert.ok(beats.length >= 2, beats.join('\n'));
  assert.ok(beats.every((l) => l === 'PR #7 not visible in the merge queue'), beats.join('\n'));
});

test('watchQueue progress: one stall warning per window while nothing moves, and a move resets the clock', async () => {
  const c = clock();
  const { lines, log } = logger(c);
  // position 2 for the first 45 min, then 1: without the reset the warnings would land at ~36, ~67 and ~99 min
  const gh = withChecks(stubGh({ states: [() => queuedAt()(c.t - Date.parse(T0) < 45 * MIN ? 2 : 1)] }), { runs: [{ id: 1, name: 'ci', status: 'in_progress' }] });
  await watchQueue({ gh, root: repoDir(), pr: 7, head: HEAD, budgetMs: 100 * MIN, blockers: noBlockers, now: c.now, sleep: c.sleep, log });
  const stalls = lines.filter((x) => /the queue has not moved in 30 min — group commit f{12}: checks 0 passed \/ 1 pending \/ 0 failed \(pending: ci\)$/.test(x.l));
  assert.equal(lines.filter((x) => /not moved/.test(x.l)).length, 2, 'every stall line has the 30-min text and the check summary');
  assert.equal(stalls.length, 2);
  assert.ok(stalls[0].at < 45 * MIN, 'the first warning comes before the position moved');
  assert.ok(stalls[1].at >= 45 * MIN + 30 * MIN, 'the second needs a whole new window after the move');
});

// #1154: the budget fits the entry's own build; an entry behind others is still waiting when it ends. eaglewatch #2993 sat at position 5, `P merge` returned
// `still-queued` after ~40 min and the PR merged by itself 2.5 h later with no wait running.
const movingQueue = (c, { everyMin = 10, stopMovingAtMin = Infinity, mergedAtMin = Infinity } = {}) => withChecks(stubGh({ states: [() => {
  const min = (c.t - Date.parse(T0)) / MIN;
  if (min >= mergedAtMin) return merged;
  return queuedAt()(100 - Math.floor(Math.min(min, stopMovingAtMin) / everyMin));
}] }), { runs: [{ id: 1, name: 'ci', status: 'in_progress' }] });

test('#1154 watchQueue: an entry whose position keeps changing past the budget is watched on and ends merged, not still-queued', async () => {
  const c = clock();
  const gh = movingQueue(c, { mergedAtMin: 150 });
  const r = await watchQueue({ gh, root: repoDir(), pr: 7, head: HEAD, budgetMs: 40 * MIN, blockers: noBlockers, now: c.now, sleep: c.sleep });
  assert.equal(r.state, 'merged');
  assert.deepEqual(gh.calls, [], 'watching on never dequeues');
});

test('#1154 watchQueue: past the budget with nothing changed for stallMs the watch stops still-queued, and says why', async () => {
  const c = clock();
  const { lines, log } = logger(c);
  const gh = movingQueue(c, { stopMovingAtMin: 45, mergedAtMin: 500 });
  const r = await watchQueue({ gh, root: repoDir(), pr: 7, head: HEAD, budgetMs: 40 * MIN, blockers: noBlockers, now: c.now, sleep: c.sleep, log });
  assert.equal(r.state, 'still-queued');
  const at = (c.t - Date.parse(T0)) / MIN;
  assert.ok(at >= 70 && at <= 85, `stops about 30 min after the last change (45 min), got ${at}`);
  assert.match(lines.at(-1).l, /^PR #7 still queued after \d+ min \(stopped waiting: the queue showed no change for \d+ min\) — re-run P merge to keep watching$/);
  assert.deepEqual(gh.calls, []);
});

test('#1154 watchQueue: an entry that keeps moving stops at the 6 h ceiling, still-queued and not dequeued', async () => {
  const c = clock();
  const { lines, log } = logger(c);
  const gh = movingQueue(c, { mergedAtMin: 10_000 });
  const r = await watchQueue({ gh, root: repoDir(), pr: 7, head: HEAD, budgetMs: 40 * MIN, blockers: noBlockers, now: c.now, sleep: c.sleep, log });
  assert.equal(r.state, 'still-queued');
  const at = (c.t - Date.parse(T0)) / MIN;
  assert.ok(at >= 360 && at <= 362, `stops at the ceiling, got ${at}`);
  assert.match(lines.at(-1).l, /\(stopped waiting: the 6 h ceiling\)/);
  assert.deepEqual(gh.calls, []);
});

test('#1154 R1-B1 watchQueue: a position change first seen by the deadline poll (between two heartbeats) keeps the watch going', async () => {
  const c = clock();
  // budget 42 min with 90 s polls and 4 min beats: the poll at minute 42 is not a heartbeat poll; it is the first to see position 4
  const gh = withChecks(stubGh({ states: [() => {
    const min = (c.t - Date.parse(T0)) / MIN;
    return min >= 60 ? merged : queuedAt()(min >= 42 ? 4 : 5);
  }] }), { runs: [{ id: 1, name: 'ci', status: 'in_progress' }] });
  const r = await watchQueue({ gh, root: repoDir(), pr: 7, head: HEAD, budgetMs: 42 * MIN, blockers: noBlockers, now: c.now, sleep: c.sleep });
  assert.equal(r.state, 'merged');
});

test('#1154 R1-B2 watchQueue: checks that are unreadable every other beat on a stationary entry do not count as movement', async () => {
  const c = clock();
  const gh = withChecks(stubGh({ states: [() => queuedAt()((c.t - Date.parse(T0)) / MIN < 35 ? 2 : 1)] }), { runs: [{ id: 1, name: 'ci', status: 'in_progress' }] });
  let reads = 0;
  gh.checkRunsOf = () => { reads += 1; if (reads % 2 === 0) throw new Error('rate limited'); return [{ id: 1, name: 'ci', status: 'in_progress' }]; };
  const r = await watchQueue({ gh, root: repoDir(), pr: 7, head: HEAD, budgetMs: 40 * MIN, blockers: noBlockers, now: c.now, sleep: c.sleep });
  assert.equal(r.state, 'still-queued');
  const at = (c.t - Date.parse(T0)) / MIN;
  assert.ok(at >= 60 && at <= 75, `stops about 30 min after the position change (35 min), got ${at}`);
});

test('#1154 R2-B1 watchQueue: check reads that fail until after the budget, then succeed unchanged on a stationary entry, are not a change', async () => {
  const c = clock();
  const gh = withChecks(stubGh({ states: [() => queuedAt()(2)] }), { runs: [{ id: 1, name: 'ci', status: 'in_progress' }] });
  gh.checkRunsOf = () => {
    if ((c.t - Date.parse(T0)) / MIN < 36) throw new Error('rate limited');
    return [{ id: 1, name: 'ci', status: 'in_progress' }];
  };
  const r = await watchQueue({ gh, root: repoDir(), pr: 7, head: HEAD, budgetMs: 40 * MIN, blockers: noBlockers, now: c.now, sleep: c.sleep });
  assert.equal(r.state, 'still-queued');
  assert.ok((c.t - Date.parse(T0)) / MIN <= 41, 'nothing moved, so the watch ends at the budget, not 30 min later');
});

test('#1154 R2-S1 watchQueue: the entry moves shortly before the budget and is then not visible: the stop reason says so', async () => {
  const c = clock();
  const { lines, log } = logger(c);
  const gh = withChecks(stubGh({ states: [() => {
    const min = (c.t - Date.parse(T0)) / MIN;
    return min >= 41 ? st() : queuedAt()(min >= 38 ? 4 : 5);
  }] }), { runs: [{ id: 1, name: 'ci', status: 'in_progress' }] });
  const r = await watchQueue({ gh, root: repoDir(), pr: 7, head: HEAD, budgetMs: 42 * MIN, blockers: noBlockers, now: c.now, sleep: c.sleep, log });
  assert.equal(r.state, 'still-queued');
  assert.match(lines.at(-1).l, /^PR #7 still queued after \d+ min \(stopped waiting: the entry is not visible in the merge queue\) — re-run P merge to keep watching$/);
});

test('watchQueue progress: a check read that fails says "checks unreadable", keeps the signature stable and the wait goes on to the merge', async () => {
  const c = clock();
  const { lines, log } = logger(c);
  const gh = withChecks(stubGh({ states: [() => queuedAt()(1), () => queuedAt()(1), () => queuedAt()(1), () => queuedAt()(1), merged] }), { fail: true });
  const r = await watchQueue({ gh, root: repoDir(), pr: 7, head: HEAD, budgetMs: 60 * MIN, pollMs: 90_000, blockers: noBlockers, now: c.now, sleep: c.sleep, log });
  assert.equal(r.state, 'merged', 'an unreadable summary never ends or throws out of the wait');
  assert.ok(lines.some((x) => /group commit f{12}: checks unreadable$/.test(x.l)), lines.map((x) => x.l).join('\n'));
});

test('watchQueue progress: each way the watch ends says so once', async () => {
  const run = async (states, opts = {}) => {
    const c = clock();
    const { lines, log } = logger(c);
    const events = opts.events ?? [[]];
    const gh = stubGh({ states, events, views: opts.views, dequeueThrows: false });
    const r = await watchQueue({ gh, root: repoDir(), pr: 7, head: HEAD, budgetMs: opts.budgetMs ?? 60 * MIN, blockers: opts.blockers ?? noBlockers, now: c.now, sleep: c.sleep, log });
    return { r, out: lines.map((x) => x.l) };
  };
  assert.deepEqual((await run([queuedAt()(1), merged])).out, [`PR #7 merged as ${MERGE_SHA.slice(0, 12)}`]);
  assert.deepEqual((await run([st()], { events: [[added(), removed(REASON_GROUP_CHECKS)]] })).out, ['PR #7 was removed from the merge queue (reason failed_checks)']);
  assert.deepEqual((await run([st({ state: 'CLOSED' })])).out, ['PR #7 was closed']);
  assert.deepEqual((await run([st({ head: 'd'.repeat(40) })])).out, ["PR #7: the head moved, so the queued commit is no longer the PR's"]);
  assert.deepEqual((await run([queuedAt()(2)], { budgetMs: 3 * MIN })).out, ['PR #7 still queued after 3 min — re-run P merge to keep watching']);
  const blocked = await run([queuedAt()(2), queuedAt()(2), st()], { blockers: async () => ['blocking label(s): needs-human'] });
  assert.deepEqual(blocked.out, ['PR #7 blocked (blocking label(s): needs-human), dequeued']);
});
