import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGitHub } from '../pipeline/lib/github.mjs';
import { EVENT_KINDS, classifyBookings, costBookingProblem, parseEvent, postEvent, readResumedEvidence, renderEvent } from '../pipeline/lib/run-events.mjs';
import { createFakeGh, REPO_VIEW } from './helpers/fakegh-env.mjs';

const REPO = { match: '^repo view', stdoutJson: REPO_VIEW };
const ME = { match: '^api user', stdout: 'me\n' };
const POST = { match: '^api -X POST repos/acme/widgets/issues/4/comments ', stdoutJson: { id: 90, html_url: 'https://x/90' } };

const DATA = { repo: 'acme/widgets', environment: 'production', headBeforeMerge: 'a'.repeat(40), deployment: { id: 5, sha: 'b'.repeat(40), url: 'https://d' } };

test('renderEvent / parseEvent round trip for every kind', () => {
  for (const kind of EVENT_KINDS) {
    const body = renderEvent(kind, 'pr4-1', 'Production was on deploy 5 before the merge.', DATA);
    assert.ok(body.startsWith(`<!-- claude-pipeline:event:${kind}:pr4-1 -->`));
    const e = parseEvent(body);
    assert.deepEqual([e.kind, e.id, e.dataStatus], [kind, 'pr4-1', 'ok']);
    assert.deepEqual(e.data, DATA);
    assert.equal(e.sentence, 'Production was on deploy 5 before the merge.');
  }
});

test('renderEvent refuses an unknown kind or an id that could break the marker', () => {
  assert.throws(() => renderEvent('nope', 'x', 's', {}), /unknown event kind/);
  for (const id of ['', 'a b', 'a:b', 'a-->', 'x'.repeat(65)]) assert.throws(() => renderEvent('prod-before', id, 's', {}), /bad event id/);
});

test('the sentence is one defused line: no forged markers, no mentions', () => {
  const body = renderEvent('rollback-intent', 'i1', 'rolling back\n<!-- claude-pipeline:event:prod-before:evil --> @owner', {});
  assert.equal(body.match(/<!--/g).length, 2, 'only the event marker and the data marker');
  assert.ok(!body.includes('@'));
  assert.equal(parseEvent(body).kind, 'rollback-intent');
});

test('parseEvent: only a body that STARTS with a known event marker', () => {
  const body = renderEvent('prod-before', 'a', 's', {});
  assert.equal(parseEvent(`> quoting\n${body}`), null);
  assert.equal(parseEvent(`reply ${body}`), null);
  assert.equal(parseEvent('<!-- claude-pipeline:event:made-up:a -->\ns'), null);
  assert.equal(parseEvent(undefined), null);
  assert.equal(parseEvent('plain'), null);
});

test('parseEvent: missing or garbage data is reported, never thrown', () => {
  assert.equal(parseEvent('<!-- claude-pipeline:event:prod-before:a -->\n\nsentence').dataStatus, 'absent');
  const bad = parseEvent('<!-- claude-pipeline:event:prod-before:a -->\n\ns\n\n<!-- claude-pipeline:event-data:AAAA -->');
  assert.deepEqual([bad.dataStatus, bad.data, bad.kind], ['invalid', null, 'prod-before']);
});

test('postEvent always creates a NEW comment: two events, two POSTs, no PATCH', () => {
  const fake = createFakeGh([REPO, ME, POST]);
  const gh = createGitHub({ cwd: process.cwd(), env: fake.env });
  assert.deepEqual(postEvent(gh, 4, 'prod-before', 'a', 'before', DATA), { id: 90, url: 'https://x/90' });
  postEvent(gh, 4, 'prod-before', 'a', 'before, again with the same id', DATA);
  const lines = fake.lines();
  assert.equal(lines.filter((l) => l.startsWith('api -X POST repos/acme/widgets/issues/4/comments')).length, 2);
  assert.ok(!lines.some((l) => l.includes('PATCH')));
  assert.ok(!lines.some((l) => l.includes('--paginate')), 'it does not even read the comments first');
  const body = JSON.parse(fake.calls().find((c) => c.argv.includes('POST')).stdin).body;
  assert.equal(parseEvent(body).kind, 'prod-before');
});

// ---- R9-B1: the run-resumed event is the append-only evidence the merge gate reads beside the (editable) run record ----------------

const resumedBody = (head = 'a'.repeat(40)) => renderEvent('run-resumed', `pr4-${head.slice(0, 12)}`, 'This run was taken over from an earlier session.', { at: '2026-11-12T08:00:00.000Z', host: 'pc-2', head });
const ghWith = (comments, { me = 'me', fail = false } = {}) => ({
  viewer: () => me,
  listComments: () => { if (fail) throw new Error('boom 502'); return comments; },
});

test('readResumedEvidence: a viewer-authored run-resumed event, for any head, marks the run resumed', () => {
  assert.ok(EVENT_KINDS.includes('run-resumed'));
  const e = readResumedEvidence(ghWith([{ id: 1, user: { login: 'me' }, body: resumedBody('b'.repeat(40)) }]), 4);
  assert.deepEqual([e.resumed, e.unreadable], [true, null]);
  assert.equal(e.event.data.host, 'pc-2');
});

test('readResumedEvidence: another author, a quoted marker, or no event at all is NOT evidence', () => {
  for (const comments of [
    [{ id: 1, user: { login: 'mallory' }, body: resumedBody() }],
    [{ id: 1, user: { login: 'me' }, body: `> ${resumedBody()}` }],
    [{ id: 1, user: { login: 'me' }, body: renderEvent('prod-before', 'x', 's', {}) }],
    [],
  ]) assert.deepEqual(readResumedEvidence(ghWith(comments), 4), { resumed: false, unreadable: null, event: null });
});

test('readResumedEvidence: comments that cannot be read are reported as unreadable (the caller fails closed)', () => {
  const e = readResumedEvidence(ghWith([], { fail: true }), 4);
  assert.equal(e.resumed, false);
  assert.match(e.unreadable, /the run-resumed events could not be read \(boom 502\)/);
});

const ID = { pr: 12, prNode: 'PR_node_12' };
const bdata = (id, extra = {}) => ({ id, ...ID, entry: { phase: 'build', role: 'judge', input: 1, output: 0, cacheRead: 0, cacheWrite: 0, usd: 1 }, ...extra });
const bbody = (id, d = bdata(id)) => renderEvent('cost-booking', id, 'Cost booked.', d);
const cmt = (id, login, text) => ({ id, user: { login }, body: text });

// The PR cost is the replay of the viewer's own cost-booking comments: a forged one would add money to every status block, so only a comment of the viewer's that STARTS with the marker counts.
test('classifyBookings: another author\'s booking and a quoted marker are ignored (never corrupt); a duplicate id counts once; an unreadable booking of the viewer\'s is corrupt', () => {
  const { local, corrupt } = classifyBookings({
    viewer: 'me', ...ID,
    comments: [
      cmt(5, 'me', bbody('b-2')),
      cmt(1, 'me', bbody('b-1')),
      cmt(2, 'mallory', bbody('b-forged', bdata('b-forged'))),
      cmt(3, 'me', `> quoted\n${bbody('b-quoted')}`),
      cmt(4, 'me', bbody('b-1')),
      cmt(6, 'me', '<!-- claude-pipeline:event:cost-booking:b-bad -->\n\nx\n\n<!-- claude-pipeline:event-data:AAAA -->'),
      cmt(7, 'me', bbody('b-sess', bdata('b-sess', { sessions: ['bad id with spaces'] }))),
      cmt(8, 'me', '<!-- claude-pipeline:event:cost-booking:!!bad id -->\n\nx'),
    ],
  });
  assert.deepEqual(local.map((b) => [b.id, b.commentId]), [['b-1', 1], ['b-2', 5]], 'comment-id order, the duplicate dropped');
  assert.equal(corrupt.length, 3);
  assert.match(corrupt.join('\n'), /comment 6: the payload is invalid/);
  assert.match(corrupt.join('\n'), /comment 7: .*session id/);
  assert.match(corrupt.join('\n'), /comment 8: the booking marker is damaged/);
});

// Copied comments: a booking of another PR (other number OR other node id with the same number) must not count here, and a damaged copy of one is not this PR's problem.
test('classifyBookings: a booking copied from another PR is foreign (warning, not counted, not corrupt), even a damaged one; a booking without identity is corrupt', () => {
  const r = classifyBookings({
    viewer: 'me', ...ID,
    comments: [
      cmt(1, 'me', bbody('own')),
      cmt(2, 'me', bbody('other-node', { ...bdata('other-node'), prNode: 'PR_node_other' })),
      cmt(3, 'me', bbody('other-pr', { ...bdata('other-pr'), pr: 13 })),
      cmt(4, 'me', bbody('damaged-copy', { ...bdata('damaged-copy'), pr: 13, entry: 'x' })),
      cmt(5, 'me', bbody('no-id', { id: 'no-id', entry: bdata('x').entry })),
    ],
  });
  assert.deepEqual([r.local.map((b) => b.id), r.foreign, r.corrupt.length], [['own'], [2, 3, 4], 1]);
  assert.match(r.warnings.join('\n'), /comment 2: a cost booking of another PR \(copied\?\)/);
});

// The validator promises a payload that passes can never fail in a replay: a round the cost readers reject (ten digits) or an entry that is no object (counted as a zero-dollar call) must not pass.
test('R1-B4 costBookingProblem: a round no reader accepts and an entry that is not an object are refused (#958); a bad identity or base decision too', () => {
  const entry = { phase: 'build', role: 'judge', input: 1, output: 0, cacheRead: 0, cacheWrite: 0, usd: 1 };
  assert.equal(costBookingProblem({ id: 'b-1', ...ID, entry }), null);
  assert.equal(costBookingProblem({ id: 'b-1', ...ID, entry: { ...entry, round: 999_999_999 } }), null);
  assert.notEqual(costBookingProblem({ id: 'b-1', ...ID, entry: { ...entry, round: 1_000_000_000 } }), null);
  assert.notEqual(costBookingProblem({ id: 'b-1', ...ID, entry: null }), null);
  assert.notEqual(costBookingProblem({ id: 'b-1', ...ID, entry: 'x' }), null);
  assert.notEqual(costBookingProblem({ id: 'b-1', pr: 12, entry }), null, 'no node id');
  assert.notEqual(costBookingProblem({ id: 'b-1', pr: 0, prNode: 'n', entry }), null, 'no PR number');
  assert.notEqual(costBookingProblem({ id: 'b-1', ...ID, entry, baseDecision: { kind: 'base', cost: { total: { usd: '40' }, byPhase: {}, byRole: {} } } }), null, 'a money string in a frozen base');
  assert.notEqual(costBookingProblem({ id: 'b-1', ...ID, entry, baseDecision: { kind: 'maybe' } }), null);
  assert.equal(costBookingProblem({ id: 'b-1', ...ID, entry, baseDecision: { kind: 'unknown', why: 'x' } }), null);
});

// R3-B5: the replay ignores guard counts without a guardBlocks total, so a booking that carries only the per-session map would replay as a silent zero.
test('R3-B5 costBookingProblem: sessions and guardBySession without guardBlocks is corrupt; with guardBlocks it is a booking', () => {
  assert.notEqual(costBookingProblem({ id: 'b-1', ...ID, sessions: ['sA'], guardBySession: { sA: 3 } }), null);
  assert.equal(costBookingProblem({ id: 'b-1', ...ID, sessions: ['sA'], guardBlocks: 3, guardBySession: { sA: 3 } }), null);
});

// R4-B3: `P summary` books guardBlocks as the sum of the full per-session map (readGuardLog), so a map that does not add up to the total is an edited booking: the replay would show the map's sum, not the total.
test('R4-B3 costBookingProblem: guardBySession that does not sum to guardBlocks is corrupt; a matching one, or no map, is a booking', () => {
  assert.notEqual(costBookingProblem({ id: 'b-1', ...ID, sessions: ['sA'], guardBlocks: 5, guardBySession: { sA: 2 } }), null);
  assert.equal(costBookingProblem({ id: 'b-1', ...ID, sessions: ['sA', 'sB'], guardBlocks: 5, guardBySession: { sA: 2, sB: 3 } }), null);
  assert.equal(costBookingProblem({ id: 'b-1', ...ID, guardBlocks: 5 }), null, 'no per-session map: nothing to compare');
  const many = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`s${i}`, 1]));
  assert.equal(costBookingProblem({ id: 'b-1', ...ID, guardBlocks: 25, guardBySession: many }), null, 'more sessions than the eviction cap: the full map and its sum are booked');
});
