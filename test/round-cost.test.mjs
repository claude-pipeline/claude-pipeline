// Per-round cost booking (follow-up to #279, plan 2026-11-12-round-cost-park-stats.md T1): `P cost --round R` books an entry into cost.byRound[R] as well,
// the shape check and the display lines know the section, and the extra-round ask names what the newest counted round cost. Display only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cli, scenario, ghEntries, PR } from './helpers/gate-env.mjs';
import { assertExit } from './helpers/assert-exit.mjs';
import { addCostEntry, costLines, costReport, costShapeProblem, emptyCost } from '../pipeline/lib/run-cost.mjs';
import { askSummary, costFrom, longReviewOf, openItems, processReviewSummary } from '../pipeline/lib/round-ask.mjs';
import { MARKERS } from '../pipeline/lib/render.mjs';
import { decodeRecord, emptyRecord, encodeRecord } from '../pipeline/lib/run-record.mjs';
import { roundWorld } from './helpers/round-world.mjs';
import { createCommentsGh } from './helpers/fakegh-env.mjs';
import { renderEvent } from '../pipeline/lib/run-events.mjs';

const entry = (o = {}) => ({ phase: 'review', role: 'judge', input: 100, output: 50, cacheRead: 10, cacheWrite: 5, usd: 0.25, ...o });
const totals = (usd, calls = 1) => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, usd, calls });

test('addCostEntry: --round entries are summed per round next to the total; an entry without a round leaves byRound alone', () => {
  let c = addCostEntry(null, entry({ round: 1, usd: 1.5 }));
  c = addCostEntry(c, entry({ round: 1, role: 'implementer', usd: 0.5 }));
  c = addCostEntry(c, entry({ round: 2, usd: 3 }));
  c = addCostEntry(c, entry({ phase: 'build', usd: 0.1 })); // a build-phase call: no round
  assert.deepEqual(c.byRound['1'], { input: 200, output: 100, cacheRead: 20, cacheWrite: 10, usd: 2, calls: 2 });
  assert.equal(c.byRound['2'].usd, 3);
  assert.equal(c.total.usd, 5.1);
  assert.equal(addCostEntry(null, entry()).byRound, undefined, 'old callers: no byRound key at all');
  assert.equal(emptyCost().byRound, undefined);
  assert.throws(() => addCostEntry(null, entry({ round: 0 })), /round/);
  assert.throws(() => addCostEntry(null, entry({ round: 1.5 })), /round/);
  assert.throws(() => addCostEntry(null, entry({ round: 'x' })), /round/);
});

test('costShapeProblem: byRound is optional, must be a plain object whose keys are positive integers', () => {
  const c = addCostEntry(null, entry({ round: 3 }));
  assert.equal(costShapeProblem(c), null);
  assert.equal(costShapeProblem(addCostEntry(null, entry())), null);
  assert.equal(costShapeProblem({ ...c, byRound: [] }), 'bad cost');
  assert.equal(costShapeProblem({ ...c, byRound: 'x' }), 'bad cost');
  assert.equal(costShapeProblem({ ...c, byRound: { x: totals(1) } }), 'bad cost');
  assert.equal(costShapeProblem({ ...c, byRound: { '0': totals(1) } }), 'bad cost');
  assert.equal(costShapeProblem({ ...c, byRound: { '1.5': totals(1) } }), 'bad cost');
  assert.equal(costShapeProblem({ ...c, byRound: { '2': 'x' } }), 'bad cost');
});

test('costReport / costLines: byRound is reported and shown as a "By round" row when present, absent otherwise', () => {
  const c = addCostEntry(addCostEntry(null, entry({ round: 1, usd: 1 })), entry({ round: 2, usd: 2 }));
  assert.deepEqual(Object.keys(costReport(c).byRound), ['1', '2']);
  assert.equal(costReport(c).byRound['2'].usd, 2);
  const row = costLines(c).find((l) => l.startsWith('- **By round:**'));
  assert.match(row, /round 1 \$1\.00 \(150 tok\) · round 2 \$2\.00 \(150 tok\)/);
  const old = addCostEntry(null, entry());
  assert.equal('byRound' in costReport(old), false);
  assert.ok(!costLines(old).some((l) => l.includes('By round')));
});

test('costFrom: lastRoundUsd is the cost booked to the newest COUNTED round with an entry; base-only rounds are skipped; none is null', () => {
  const state = { rounds: [{ n: 1 }, { n: 2 }, { n: 3, baseOnly: true }] };
  const record = (byRound) => ({ cost: { total: totals(10), byPhase: { review: totals(8) }, byRole: {}, byRound } });
  // round 3 is base-only: its booking is not a counted round's cost, so round 2 is the answer
  const c = costFrom(record({ '1': totals(1.234), '2': totals(2.345), '3': totals(9) }), 2, state);
  assert.deepEqual([c.lastRound, c.lastRoundUsd], [2, 2.35]);
  assert.deepEqual([c.bookedUsd, c.reviewUsd, c.perRoundUsd], [10, 8, 4]);
  // the newest counted round has no entry: fall back to the newest counted round that has one
  const d = costFrom(record({ '1': totals(1) }), 2, state);
  assert.deepEqual([d.lastRound, d.lastRoundUsd], [1, 1]);
  for (const r of [record(undefined), record({}), record({ '3': totals(1) })]) {
    const x = costFrom(r, 2, state);
    assert.deepEqual([x.lastRound, x.lastRoundUsd], [null, null]);
  }
  assert.deepEqual([costFrom(record({ '1': totals(1) }), 2).lastRound, costFrom(record({ '1': totals(1) }), 2).lastRoundUsd], [null, null], 'no state given: nothing to match against');
});

test('askSummary: names the last round\'s cost when known, keeps the per-round average as the fallback', () => {
  const base = { rounds: { reviewed: 2, max: 1, autoExtraUsed: true, ownerGranted: 0, next: 3 }, open: [], notClean: [], follow: { eligible: false, refusals: ['x'] }, discard: { count: 0 } };
  const known = askSummary({ ...base, cost: { bookedUsd: 20, reviewUsd: 12, fableUsd: 4, perRoundUsd: 6, lastRound: 2, lastRoundUsd: 7.5 } }).summary;
  assert.match(known, /Booked agent cost so far: \$20\.00, review \$12\.00 \(the last round \(2\) cost \$7\.50; about \$6\.00 per round\)\./);
  const avg = askSummary({ ...base, cost: { bookedUsd: 20, reviewUsd: 12, fableUsd: 4, perRoundUsd: 6, lastRound: null, lastRoundUsd: null } }).summary;
  assert.match(avg, /Booked agent cost so far: \$20\.00, review \$12\.00 \(about \$6\.00 per round\)\./);
  assert.doesNotMatch(avg, /the last round/);
});

// Failure caught (#1146): the dialog offered "split the PR" when every open accepted fix was already built, a path no command can take (built fixes stay with their code).
test('process review and askSummary: split is offered only while an open item is not built yet', () => {
  const item = (id, implemented) => ({ id, round: 1, bucket: 'BLOCKING', category: 'x', severity: 'high', title: 't', file: 'a.mjs', implemented });
  const wire = { reviewed: 3, max: 1, reasons: ['too many'], acceptsByRound: [2, 1, 1] };
  const base = { rounds: { reviewed: 3, max: 1, autoExtraUsed: true, ownerGranted: 0, next: 4 }, cost: null, notClean: [], nextRound: 4, wire, fixScope: null, recommend: 'extra-round' };
  const built = processReviewSummary({ ...base, open: [item('R1-B1', true), item('R2-B1', true)] }).summary;
  assert.doesNotMatch(built, /split the PR/);
  assert.match(built, /park the PR \(a split cannot move these fixes: they are already built/);
  const mixed = processReviewSummary({ ...base, open: [item('R1-B1', true), item('R2-B1', false)] }).summary;
  assert.match(mixed, /split the PR \(a new PR can take only a part whose accepted fixes are not built yet\)/);
  assert.doesNotMatch(mixed, /park the PR/);

  const loop = { k: 6, rounds: [], blockingLoop: true, blockingLoopRounds: [{ round: 4, ids: ['R4-B1'] }, { round: 5, ids: ['R5-B1'] }] };
  const ask = { rounds: base.rounds, cost: null, notClean: [], follow: { eligible: false, refusals: ['x'] }, discard: { count: 0 }, longReview: loop };
  const a = askSummary({ ...ask, open: [item('R1-B1', true)] });
  assert.equal(a.recommended, 'stop and park or split', 'the machine value is unchanged');
  assert.match(a.summary, /^Recommended: stop and park \(a split cannot move the open fixes: they are already built/m);
  assert.match(a.why, /stop and park \(a split cannot move the open fixes/);
  assert.doesNotMatch(a.why, /or split the PR/);
  const b = askSummary({ ...ask, open: [item('R1-B1', false)] });
  assert.match(b.why, /stop and park, or split the PR with a dependency-aware plan/);
  assert.match(b.summary, /^Recommended: stop and park or split \(a dependency-aware split plan, never a carve-out of files\): the last two/m);
  assert.doesNotMatch(b.summary, /cannot move/);
});

// Failure caught (#1462): an owner-ruled (or test-confirmed) ACCEPT that is not built yet is no `implemented` fix, yet `owner-ruling` refuses to move it to FOLLOW-UP, so the dialog offered a split that the split steps then failed on.
test('process review and askSummary: split is not offered while the only unbuilt open fix is an owner-ruled ACCEPT that cannot be deferred', () => {
  const mk = (id, final) => ({ id, round: 1, bucket: 'BLOCKING', category: 'bug', file: 'a.mjs', title: 't', implemented: false, final });
  const ruled = mk('R1-B1', { decision: 'ACCEPT', by: 'owner', needsHuman: false, ownerQuote: 'yes, fix it', reason: 'owner ruled' });
  const arbiter = mk('R1-B2', { decision: 'ACCEPT', by: 'arbiter', needsHuman: false, reason: 'worth fixing' });
  const outcome = (ids) => ({ newAccepted: [], unimplemented: ids, openBlocking: [], pending: [], needsHuman: [] });
  const openOf = (items) => openItems({ rounds: [{ n: 1, items }] }, outcome(items.map((i) => i.id)), { config: {}, files: [] }, []);
  const wire = { reviewed: 3, max: 1, reasons: ['too many'], acceptsByRound: [2, 1, 1] };
  const base = { rounds: { reviewed: 3, max: 1, autoExtraUsed: true, ownerGranted: 0, next: 4 }, cost: null, notClean: [], nextRound: 4, wire, fixScope: null, recommend: 'extra-round' };
  const only = processReviewSummary({ ...base, open: openOf([ruled]) }).summary;
  assert.doesNotMatch(only, /split the PR/);
  assert.match(only, /park the PR \(a split cannot move these fixes: they are already built or settled by a ruling that keeps them in this PR\)/);
  const mixed = processReviewSummary({ ...base, open: openOf([ruled, arbiter]) }).summary;
  assert.match(mixed, /split the PR/, 'an arbiter ACCEPT that is not built can still be deferred, so a split has something to move');
  const loop = { k: 6, rounds: [], blockingLoop: true, blockingLoopRounds: [{ round: 4, ids: ['R4-B1'] }, { round: 5, ids: ['R5-B1'] }] };
  const ask = askSummary({ rounds: base.rounds, cost: null, notClean: [], follow: { eligible: false, refusals: ['x'] }, discard: { count: 0 }, longReview: loop, open: openOf([ruled]) });
  assert.match(ask.summary, /^Recommended: stop and park \(a split cannot move the open fixes: they are already built or settled by a ruling that keeps them in this PR\)/m);
  assert.match(ask.why, /stop and park \(a split cannot move the open fixes: they are already built or settled by a ruling that keeps them in this PR\)\./, 'the why says what the Recommended line says');
});

// ---- the CLI -------------------------------------------------------------------------------------------------------

// The fake gh remembers the PR's comments: `P cost` posts one comment per booking and reads the PR back.
const costCli = (s, args) => {
  if (typeof s.fake.comments !== 'function') s.fake = createCommentsGh(ghEntries({ prHead: s.head, extra: [{ match: '^pr view 12 --json title', stdoutJson: { title: 'T' } }] }));
  return cli(['cost', '--pr', String(PR), ...args], { dir: s.repo.dir, fake: s.fake, env: s.env });
};

test('P cost --round R: the entry also lands in byRound[R] and adds up; without --round byRound does not appear', () => {
  const s = scenario();
  const r = costCli(s, ['--phase', 'review', '--role', 'judge', '--input', '10', '--usd', '1.5', '--round', '2']);
  assertExit(r, 0);
  assert.equal(r.json.cost.byRound['2'].usd, 1.5);
  assert.equal(r.json.cost.total.usd, 1.5);
  const r2 = costCli(s, ['--phase', 'review', '--role', 'implementer', '--usd', '0.5', '--round', '2']);
  assertExit(r2, 0);
  assert.deepEqual([r2.json.cost.byRound['2'].usd, r2.json.cost.byRound['2'].calls], [2, 2]);
  const r3 = costCli(s, ['--phase', 'build', '--role', 'implementer', '--usd', '0.25']);
  assertExit(r3, 0);
  assert.deepEqual(Object.keys(r3.json.cost.byRound), ['2']);
  assert.equal(r3.json.cost.total.usd, 2.25);
  const fresh = scenario();
  assert.equal(costCli(fresh, ['--phase', 'build', '--role', 'implementer', '--usd', '1']).json.cost.byRound, undefined);
});

test('P cost --round: a bad round, or a round with nothing to book, is a usage error (exit 2) and writes nothing', () => {
  const s = scenario();
  const before = s.fake.calls().length;
  for (const bad of ['0', '-1', '1.5', 'abc']) assertExit(costCli(s, ['--phase', 'review', '--role', 'judge', '--usd', '1', '--round', bad]), 2);
  assertExit(costCli(s, ['--phase', 'review', '--role', 'judge', '--retry', '--round', '1']), 2);
  assert.equal(s.fake.calls().length, before);
});

// ---- the ask, end to end ---------------------------------------------------------------------------------------------

test('round-request: with per-round bookings the summary names the last round\'s cost; the closing line is unchanged', (t) => {
  const cost = { total: totals(23.4, 40), byPhase: { review: totals(18.1, 20) }, byRole: { arbiter: totals(6.2, 5) }, byRound: { '1': totals(8), '2': totals(9.5) }, retries: 0, guardBlocks: null, sessions: [] };
  const body = `${MARKERS.summary}\n\n${encodeRecord({ ...emptyRecord({ repo: 'acme/widgets', pr: 7, branch: 'feat/x', baseRef: 'main' }), cost })}`;
  const w = roundWorld(t, { comments: [{ id: 77, user: { login: 'me' }, body }] });
  const { h2 } = w.atCap();
  const r = w.cli(['triage', 'round-request', '--pr', '7']);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.deepEqual([r.json.cost.lastRound, r.json.cost.lastRoundUsd], [2, 9.5]);
  assert.match(r.json.summary, /Booked agent cost so far: \$23\.40, review \$18\.10 \(the last round \(2\) cost \$9\.50; about \$9\.05 per round\)\./);
  assert.equal(r.json.line, `🔁 Extra review round needed #7: round 3 · head ${h2.slice(0, 12)} · repo ${w.slug}`);
});

// The ask shows what the run cost: the record's own cost section (an older CLI's bookings) plus the booking comments of `P cost`, replayed, through the command entry.
test('round-request: the booked cost is the record\'s legacy cost plus the cost-booking comments, and an unreadable booking says so instead of a wrong figure', (t) => {
  const cost = { total: totals(23.4, 40), byPhase: { review: totals(18.1, 40) }, byRole: { arbiter: totals(6.2, 40) }, byRound: { '1': totals(8), '2': totals(9.5) }, retries: 0, guardBlocks: null, sessions: [] };
  const body = `${MARKERS.summary}\n\n${encodeRecord({ ...emptyRecord({ repo: 'acme/widgets', pr: 7, branch: 'feat/x', baseRef: 'main' }), cost })}`;
  const booking = { id: 78, user: { login: 'me' }, body: renderEvent('cost-booking', 'b-1', 'Cost booked.', { id: 'b-1', pr: 7, prNode: 'PR_node_7', baseDecision: { kind: 'base', cost }, entry: { phase: 'review', role: 'judge', input: 0, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0.5, round: 2 } }) };
  const w = roundWorld(t, { comments: [{ id: 77, user: { login: 'me' }, body }, booking] });
  w.atCap();
  const r = w.cli(['triage', 'round-request', '--pr', '7']);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.deepEqual([r.json.cost.bookedUsd, r.json.cost.lastRound, r.json.cost.lastRoundUsd], [23.9, 2, 10]);
  const broken = roundWorld(t, { comments: [{ id: 77, user: { login: 'me' }, body }, { id: 78, user: { login: 'me' }, body: '<!-- claude-pipeline:event:cost-booking:x -->\n\nx\n\n<!-- claude-pipeline:event-data:AAAA -->' }] });
  broken.atCap();
  const r2 = broken.cli(['triage', 'round-request', '--pr', '7']);
  assertExit(r2, 0, r2.stderr + r2.stdout);
  assert.equal(r2.json.cost, null);
  assert.match(r2.json.warnings.join('\n'), /booked cost is unavailable/);
});

test('round dialog: a restored copy shows no fingerprint in the titles and files it asks the owner about (#1459)', () => {
  // Catches: the owner reading the stored fingerprint in the round question.
  const hidden = '(left out #abcdefghabcdefgh)';
  const item = { id: 'R1-B1', bucket: 'BLOCKING', category: 'security', title: hidden, file: hidden, final: { decision: 'ACCEPT', by: 'judge', needsHuman: false, reason: hidden } };
  const state = { rounds: [1, 2, 3, 4, 5, 6].map((n) => ({ n, items: n === 6 ? [item] : [] })) };
  const [open] = openItems(state, { newAccepted: ['R1-B1'], unimplemented: [], openBlocking: [], pending: [], needsHuman: [] }, { baseProblem: 'unreadable' }, []);
  assert.deepEqual([open.title, open.file], ['(left out)', '(left out)']);
  assert.equal(longReviewOf(state, 7).rounds.at(-1).items[0].title, '(left out)');
});
