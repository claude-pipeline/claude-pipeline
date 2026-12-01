import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { MARKERS } from '../pipeline/lib/render.mjs';
import {
  OUTCOMES, OUTCOME_NEXT, OUTCOME_STEP, STEPS, STATUS_END, STATUS_START, LIMITS,
  applyCheckpoint, bindRecord, decodeRecord, emptyRecord, encodeRecord, recordForOutcome, renderStatusBlock,
} from '../pipeline/lib/run-record.mjs';

const ID = { repo: 'acme/widgets', pr: 7, branch: 'feat/x', baseRef: 'main' };
const NOW = Date.UTC(2026, 9, 12, 8, 30, 0);
const CTX = { host: 'pc-1', now: NOW };
const withMarker = (rec) => `${MARKERS.summary}\n\nsections\n\n${encodeRecord(rec)}`;
const rawMarker = (value) => `<!-- claude-pipeline:record:${gzipSync(Buffer.from(JSON.stringify(value))).toString('base64')} -->`;

test('every outcome has a step, a next line, and a known step', () => {
  assert.deepEqual(Object.keys(OUTCOME_STEP).sort(), [...OUTCOMES].sort());
  assert.deepEqual(Object.keys(OUTCOME_NEXT).sort(), [...OUTCOMES].sort());
  for (const o of OUTCOMES) assert.ok(STEPS.includes(OUTCOME_STEP[o]), o);
  assert.equal(OUTCOME_STEP['awaiting-owner-merge'], 'awaiting-owner-merge');
  // prod-unknown: prod-watch never learned the result, so the merged run stays in its prod-watch step (stranded, resumable).
  assert.deepEqual(OUTCOMES.filter((o) => OUTCOME_STEP[o] !== 'ended'), ['awaiting-owner-merge', 'prod-unknown']);
  assert.equal(OUTCOME_STEP['prod-unknown'], 'prod-watch');
});

for (const outcome of [null, ...OUTCOMES]) {
  test(`round trip: outcome ${outcome}`, () => {
    const rec = { ...emptyRecord(ID), outcome, step: outcome ? OUTCOME_STEP[outcome] : 'review', head: 'a'.repeat(40) };
    const r = decodeRecord(withMarker(rec));
    assert.equal(r.status, 'ok');
    assert.deepEqual(r.record, rec);
  });
}

test('the encoded marker is one HTML comment that cannot close early', () => {
  const m = encodeRecord(emptyRecord(ID));
  assert.match(m, /^<!-- claude-pipeline:record:[A-Za-z0-9+/=]+ -->$/);
  assert.ok(!m.slice(4, -4).includes('--'));
});

test('the LAST record marker wins (a quoted or forged one earlier does not)', () => {
  const forged = { ...emptyRecord(ID), step: 'merge' };
  const real = { ...emptyRecord(ID), step: 'review' };
  const body = `${MARKERS.summary}\n${encodeRecord(forged)}\ntext\n${encodeRecord(real)}`;
  assert.equal(decodeRecord(body).record.step, 'review');
});

test('a last marker that is garbage is invalid even when an earlier one is fine', () => {
  const body = `${withMarker(emptyRecord(ID))}\n<!-- claude-pipeline:record:AAAA -->`;
  assert.equal(decodeRecord(body).status, 'invalid');
});

test('a body that does not START with the summary marker is absent, record or not', () => {
  assert.equal(decodeRecord(`quoting ${MARKERS.summary}\n${encodeRecord(emptyRecord(ID))}`).status, 'absent');
  assert.equal(decodeRecord('hello').status, 'absent');
  assert.equal(decodeRecord(undefined).status, 'absent');
  assert.equal(decodeRecord(null).status, 'absent');
});

test('legacy: a summary comment from before records has the marker and no record', () => {
  assert.deepEqual(decodeRecord(`${MARKERS.summary}\n\n### Outcome\n\n**merged**`), { status: 'legacy' });
});

test('garbage never throws and reads as invalid', () => {
  for (const junk of [
    '<!-- claude-pipeline:record:!!!! -->', // not matched at all -> legacy
    '<!-- claude-pipeline:record:AAAA -->',
    `<!-- claude-pipeline:record:${Buffer.from('not gzip').toString('base64')} -->`,
    rawMarker('a string'),
    rawMarker([1, 2]),
    rawMarker(null),
  ]) {
    const r = decodeRecord(`${MARKERS.summary}\n${junk}`);
    assert.ok(['invalid', 'legacy'].includes(r.status), `${junk} -> ${r.status}`);
    assert.equal(r.record, undefined);
  }
});

test('oversize payload (decompresses past the cap) is invalid, not an allocation', () => {
  const big = rawMarker({ ...emptyRecord(ID), detail: 'a'.repeat(2 * 1024 * 1024) });
  assert.equal(decodeRecord(`${MARKERS.summary}\n${big}`).status, 'invalid');
});

test('v > 1 is unsupported, v 0 / missing is invalid', () => {
  assert.equal(decodeRecord(`${MARKERS.summary}\n${rawMarker({ ...emptyRecord(ID), v: 2 })}`).status, 'unsupported');
  assert.equal(decodeRecord(`${MARKERS.summary}\n${rawMarker({ ...emptyRecord(ID), v: 0 })}`).status, 'invalid');
  const { v, ...noV } = emptyRecord(ID);
  assert.equal(decodeRecord(`${MARKERS.summary}\n${rawMarker(noV)}`).status, 'invalid');
});

test('shape validation: pr, step, outcome, lists', () => {
  for (const bad of [
    { pr: 0 }, { pr: 1.5 }, { pr: '7' }, { step: 'dancing' }, { outcome: 'great' }, { outcome: undefined },
    { tasks: 'x' }, { history: {} }, { inFlight: 'now' },
  ]) {
    const rec = { ...emptyRecord(ID), ...bad };
    if ('outcome' in bad && bad.outcome === undefined) delete rec.outcome;
    assert.equal(decodeRecord(`${MARKERS.summary}\n${rawMarker(rec)}`).status, 'invalid', JSON.stringify(bad));
  }
});

// #1002: a forged repo/branch that is not text was trusted as ok, and the first reader that printed it (String(record.repo), a template literal) threw.
test('shape validation: a repo or branch that is present but not a string (null included) makes the record invalid; absent ones stay ok', () => {
  for (const bad of [{ repo: { toString: null } }, { branch: 42 }, { repo: 7 }, { branch: ['x'] }, { repo: null }, { branch: null }]) {
    const rec = { ...emptyRecord(ID), ...bad };
    assert.equal(decodeRecord(`${MARKERS.summary}\n${rawMarker(rec)}`).status, 'invalid', JSON.stringify(bad));
  }
  const old = emptyRecord(ID);
  delete old.repo;
  delete old.branch;
  assert.equal(decodeRecord(`${MARKERS.summary}\n${rawMarker(old)}`).status, 'ok');
});

// #1010: the status block prints these fields; one that is not text (or a number) passed decode as ok and renderStatusBlock threw, so the summary comment could never be rewritten.
test('shape validation: a printed field that is not text/number makes the record invalid; every shape the writers produce stays ok', () => {
  const evil = { toString: null };
  const cost = (o) => ({ total: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, usd: 1, calls: 1 }, byPhase: {}, byRole: {}, retries: 0, guardBlocks: null, sessions: [], ...o });
  const inFlight = (o) => ({ kind: 'merge', host: 'pc-1', startedAt: '2026-10-12T08:30:00.000Z', maxMinutes: 30, ...o });
  for (const bad of [
    { detail: evil }, { detail: [evil] }, { detail: 5 }, { next: evil }, { next: [evil] }, { head: evil }, { head: [evil] }, { head: 5 },
    { round: evil }, { round: [evil] }, { round: true },
    { inFlight: inFlight({ kind: evil }) }, { inFlight: inFlight({ kind: [evil] }) }, { inFlight: inFlight({ host: evil }) }, { inFlight: inFlight({ host: [evil] }) },
    { inFlight: inFlight({ startedAt: evil }) }, { inFlight: inFlight({ startedAt: 5 }) }, { inFlight: inFlight({ maxMinutes: evil }) }, { inFlight: inFlight({ maxMinutes: '30' }) },
    { heartbeat: { host: evil, at: 'x' } }, { heartbeat: { host: [evil], at: 'x' } }, { heartbeat: { host: 'h', at: evil } }, { heartbeat: { host: 'h', at: 5 } },
    // the cost lines of the same block (costLines Number()s / formats these: an object or an array holding one throws)
    { cost: cost({ retries: evil }) }, { cost: cost({ retries: [evil] }) }, { cost: cost({ total: { ...cost().total, usd: evil } }) }, { cost: cost({ total: { ...cost().total, calls: [evil] } }) },
    { cost: cost({ byPhase: { build: { usd: evil, input: 1, output: 1 } } }) }, { cost: cost({ byRole: { judge: { usd: 1, input: [evil], output: 1 } } }) },
    { cost: cost({ byRound: { 1: { usd: [evil], input: 1, output: 1 } } }) }, { cost: cost({ guardBlocks: 1, guardBySession: { s1: evil } }) },
    { cost: cost({ priceTables: { '2026-10-01': evil } }) }, { cost: cost({ priceTables: { '2026-10-01': [evil] } }) },
    // #1027: the unprinted cost fields the writers read back (addSessions / readGuardLog / mergeByPrice / deductBookedTranscript threw on every booking)
    { cost: cost({ sessions: 5 }) }, { cost: cost({ sessions: {} }) }, { cost: cost({ sessions: [evil] }) }, { cost: cost({ sessions: null }) },
    { cost: cost({ byPrice: { 'm|std|std': { input: evil } } }) }, { cost: cost({ byPrice: { 'm|std|std': { messages: [evil] } } }) },
    { cost: cost({ transcripts: 5 }) }, { cost: cost({ transcripts: { 'a.jsonl': { input: evil, usd: 1 } } }) },
    { cost: cost({ transcripts: { 'a.jsonl': { input: 1, byPrice: { 'm|std|std': { output: [evil] } } } } }) },
    // #1024: one oversized text field made the comment body too big for GitHub, so no write was ever accepted again
    { round: 'x'.repeat(100000) }, { request: 'x'.repeat(100000) }, { inFlight: inFlight({ host: 'x'.repeat(100000) }) }, { history: [{ step: 'build', host: 'x'.repeat(100000) }] },
    { history: Array.from({ length: 21 }, () => ({ step: 'build' })) }, { tasks: Array.from({ length: 51 }, (_, i) => ({ id: `T${i}` })) },
    // review round 1: a record the writers' own rules refuse is refused at decode too, so no writer throws on it and no printed map can outgrow the comment
    { cost: cost({ sessions: ['bad id'] }) }, // setGuardBlocks threw on the id on every `P summary`
    { cost: cost({ transcripts: { 'a.jsonl': { input: 0.5, usd: 1 } } }) }, // a fractional ledger count made every re-booking throw
    { cost: cost({ transcripts: { 'a.jsonl': { input: null, usd: 1 } } }) }, { cost: cost({ transcripts: { 'a.jsonl': { input: 1, usd: null } } }) }, // null read as zero: the same transcript booked again in full
    { cost: cost({ transcripts: { 'a.jsonl': { input: 1, byPrice: { 'm|std|std': [1] } } } }) }, // a non-object bucket read as an empty prior one
    { cost: cost({ transcripts: { 'a.jsonl': { input: 1, byPrice: [] } } }) }, { cost: cost({ transcripts: { 'a.jsonl': { input: 1, byPrice: null } } }) }, // a non-object map read as "nothing booked per price": every bucket added again
    { cost: cost({ transcripts: { 'a.jsonl': { input: 1, byPrice: { 'm|std|std': { input: null } } } } }) }, { cost: cost({ byPrice: { 'm|std|std': { messages: null } } }) }, // null read as zero
    { cost: cost({ transcripts: { 'a.jsonl': [1, 2] } }) }, { cost: cost({ transcripts: { 'a.jsonl': 5 } }) }, // read as a first booking: tokens counted twice
    { cost: cost({ transcripts: { 'a.jsonl': { input: 1, usd: -1 } } }) }, { cost: cost({ byPrice: { 'm|std|std': { input: 0.5 } } }) },
    { cost: cost({ guardBlocks: 0, guardBySession: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`${i}`.padEnd(3500, 'x'), 0])) }) }, // 70,000 printed characters
    { cost: cost({ guardBlocks: 0, guardBySession: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`s${i}`, 0])) }) },
    { cost: cost({ priceTables: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`${i}`.padEnd(3500, 'x'), 1])) }) }, { cost: cost({ priceTables: { '2026-10-01\n@owner': 1 } }) },
    { cost: cost({ byRound: Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [String(1000 + i), {}])) }) }, // ~81,000 printed characters
  ]) {
    const rec = { ...emptyRecord(ID), ...bad };
    assert.equal(decodeRecord(`${MARKERS.summary}\n${rawMarker(rec)}`).status, 'invalid', JSON.stringify(bad));
  }
  // JSON cannot hold an infinity, but a hand-edited `-1e999` parses to one and made the booking delta Infinity
  const inf = JSON.stringify({ ...emptyRecord(ID), cost: cost({ transcripts: { 'a.jsonl': { input: 7, usd: 1 } } }) }).replace('"input":7', '"input":-1e999');
  const infMarker = `<!-- claude-pipeline:record:${gzipSync(Buffer.from(inf)).toString('base64')} -->`;
  assert.equal(decodeRecord(`${MARKERS.summary}\n${infMarker}`).status, 'invalid');
  // What the writers produce: round is a number (0 by default, `--round R` through intOption); a string round is tolerated input; head / maxMinutes / inFlight / heartbeat / guardBlocks may be null.
  const booked = applyCheckpoint(emptyRecord(ID), { cost: { entry: { phase: 'review', role: 'judge', round: 1, input: 10, output: 5, usd: 0.5, priceTable: '2026-10-01' }, retries: 1, guardBlocks: 2, guardBySession: { s1: 2 } } }, CTX).cost;
  for (const good of [
    { round: '2' }, { round: 3 }, { round: null }, { head: null }, { head: 'abc1234' }, { inFlight: inFlight({ maxMinutes: null }) }, { inFlight: inFlight() },
    { heartbeat: { host: '', at: '2026-10-12T08:30:00.000Z' } }, { heartbeat: null }, { next: 'go', detail: 'd' }, { cost: booked }, { cost: cost() },
    // every text field at the size the writers clip it to (LIMITS), lists at their caps
    {
      request: 'x'.repeat(LIMITS.request), next: 'x'.repeat(LIMITS.text), detail: 'x'.repeat(LIMITS.text),
      tasks: Array.from({ length: LIMITS.tasks }, (_, i) => ({ id: `T${i}`, title: 'x'.repeat(LIMITS.title), spec: 'x'.repeat(LIMITS.spec), done: false })),
      history: Array.from({ length: LIMITS.history }, () => ({ step: 'build', head: 'abc1234', host: 'h', at: '2026-10-12T08:30:00.000Z' })),
      cost: cost({ sessions: ['s1', 's2'], byPrice: { 'm|std|std': { input: 1, messages: 2 } }, transcripts: { 'a.jsonl': { input: 1, usd: 0.5, byPrice: { 'm|std|std': { output: 3 } } } } }),
    },
  ]) {
    const decoded = decodeRecord(`${MARKERS.summary}\n${rawMarker({ ...emptyRecord(ID), ...good })}`);
    assert.equal(decoded.status, 'ok', JSON.stringify(good));
    assert.doesNotThrow(() => renderStatusBlock(decoded.record), JSON.stringify(good));
  }
});

// review round 2: decode refuses more than 100 round / price-table keys and a key over 9 digits, so the writer must stop at the same line instead of writing a record the next read drops.
test('addCostEntry stops at what decode reads back: 100 rounds / price tables, rounds up to 999999999', () => {
  const book = (rec, e) => applyCheckpoint(rec, { cost: { entry: { phase: 'review', role: 'judge', input: 1, ...e } } }, CTX);
  const day = (i) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
  let rec = emptyRecord(ID);
  for (let i = 1; i <= 100; i++) rec = book(rec, { round: i, priceTable: day(i) });
  const decoded = decodeRecord(withMarker(rec));
  assert.equal(decoded.status, 'ok'); // the 100th key of each map is what the writer produces and decode reads
  assert.doesNotThrow(() => book(rec, { round: 100, priceTable: day(100) })); // an existing key is not a new one
  assert.throws(() => book(rec, { round: 101 }), /at most 100 different rounds/);
  assert.throws(() => book(rec, { round: 1, priceTable: day(101) }), /at most 100 different price tables/);
  assert.throws(() => book(emptyRecord(ID), { round: 1000000000 }), /round must be/);
  assert.equal(decodeRecord(withMarker(book(emptyRecord(ID), { round: 999999999 }))).status, 'ok');
});

// review round 1: `P summary --outcome` is free text and each pipe becomes 6 characters in the agent-log line; the stored line must stay a record the next checkpoint reads.
test('a long agentLogLine written by the writer still decodes (the next checkpoint does not start a fresh record)', () => {
  const written = applyCheckpoint(emptyRecord(ID), { agentLogLine: '|'.repeat(700).replaceAll('|', '&#124;') }, CTX);
  const decoded = decodeRecord(withMarker(written));
  assert.equal(decoded.status, 'ok');
  assert.ok(decoded.record.agentLogLine.length <= LIMITS.request);
});

test('shape validation: a bad task or history entry makes the record invalid, never a throw downstream', () => {
  const ok = { id: 'T1', title: 't', spec: 's', done: false };
  for (const bad of [
    { tasks: [null] }, { tasks: ['x'] }, { tasks: [[]] }, { tasks: [{ title: 'no id' }] }, { tasks: [{ ...ok, id: 7 }] },
    { tasks: [{ ...ok, id: 'x'.repeat(65) }] }, { tasks: [{ ...ok, id: '' }] }, { tasks: [{ ...ok, done: 'yes' }] },
    { tasks: [ok, null] }, { history: ['x'] }, { history: [null] }, { history: [[]] },
  ]) {
    const rec = { ...emptyRecord(ID), ...bad };
    const decoded = decodeRecord(`${MARKERS.summary}\n${rawMarker(rec)}`);
    assert.equal(decoded.status, 'invalid', JSON.stringify(bad));
    assert.equal(decoded.record, undefined);
  }
  // good ones: `done` may be absent, ids may be exactly 64 characters
  const good = { ...emptyRecord(ID), tasks: [{ id: 'x'.repeat(64), title: 't', spec: 's' }, ok], history: [{ step: 'build', head: null, host: 'h', at: 'now' }] };
  assert.equal(decodeRecord(`${MARKERS.summary}\n${rawMarker(good)}`).status, 'ok');
  // a task id the codec would later refuse is refused up front
  assert.throws(() => applyCheckpoint(emptyRecord(ID), { tasks: [{ id: 'x'.repeat(65), title: 't' }] }, CTX), /task id/);
});

test('bindRecord: names every mismatch, ignores head and an unspecified live value', () => {
  const rec = { ...emptyRecord(ID), head: 'old' };
  assert.deepEqual(bindRecord(rec, { repo: 'acme/widgets', pr: 7, branch: 'feat/x' }), []);
  assert.deepEqual(bindRecord(rec, { repo: 'acme/widgets', pr: 7 }), []);
  const reasons = bindRecord(rec, { repo: 'acme/other', pr: 8, branch: 'feat/y' });
  assert.equal(reasons.length, 3);
  assert.match(reasons[0], /^repo/);
  assert.match(reasons[1], /^pr/);
  assert.match(reasons[2], /^branch/);
});

test('applyCheckpoint: heartbeat, history, no mutation of the input', () => {
  const rec = emptyRecord(ID);
  const before = JSON.stringify(rec);
  const next = applyCheckpoint(rec, { step: 'verify', head: 'abc1234567', next: 'run verify', round: 1 }, CTX);
  assert.equal(JSON.stringify(rec), before);
  assert.deepEqual(next.heartbeat, { host: 'pc-1', at: '2026-10-12T08:30:00.000Z' });
  assert.deepEqual(next.history, [{ step: 'verify', head: 'abc1234567', host: 'pc-1', at: '2026-10-12T08:30:00.000Z' }]);
  assert.deepEqual([next.step, next.next, next.round], ['verify', 'run verify', 1]);
  assert.equal(applyCheckpoint(rec, {}, { host: 'h', now: new Date(NOW) }).heartbeat.at, '2026-10-12T08:30:00.000Z');
});

test('applyCheckpoint: resumed is stamped by a patch, normalised, and never cleared by a later one; it survives the codec', () => {
  const resumed = { at: '2026-10-12T08:00:00.000Z', host: 'pc-2', head: 'a'.repeat(40) };
  const a = applyCheckpoint(emptyRecord(ID), { step: 'review', resumed }, CTX);
  assert.deepEqual(a.resumed, resumed);
  const b = applyCheckpoint(a, { step: 'gate' }, CTX);
  assert.deepEqual(b.resumed, resumed);
  assert.deepEqual(applyCheckpoint(a, { resumed: null }, CTX).resumed, resumed, 'null cannot clear it');
  assert.throws(() => applyCheckpoint(emptyRecord(ID), { resumed: 'yes' }, CTX), /resumed/);
  const body = `${MARKERS.summary}\n\n${encodeRecord(b)}`;
  assert.deepEqual(decodeRecord(body).record.resumed, resumed);
});

test('applyCheckpoint: history keeps the newest 20', () => {
  let rec = emptyRecord(ID);
  for (let i = 0; i < 25; i += 1) rec = applyCheckpoint(rec, { head: `h${i}` }, { host: 'x', now: NOW + i });
  assert.equal(rec.history.length, LIMITS.history);
  assert.equal(rec.history[0].head, 'h5');
  assert.equal(rec.history.at(-1).head, 'h24');
});

test('applyCheckpoint: request <= 2048 chars, task spec <= 1024, by code point', () => {
  const long = applyCheckpoint(emptyRecord(ID), {
    request: 'r'.repeat(5000),
    tasks: [{ id: 'T1', title: 'one', spec: '😀'.repeat(3000) }],
  }, CTX);
  assert.ok(Array.from(long.request).length <= 2048);
  assert.ok(Array.from(long.tasks[0].spec).length <= 1024);
  assert.ok(!long.tasks[0].spec.includes('�'));
});

test('applyCheckpoint: tasks replace the list, keep done for omitted flags, done marks ids', () => {
  let rec = applyCheckpoint(emptyRecord(ID), { tasks: [{ id: 'T1', title: 'a', spec: 's1' }, { id: 'T2', title: 'b', spec: 's2' }] }, CTX);
  assert.deepEqual(rec.tasks.map((t) => t.done), [false, false]);
  rec = applyCheckpoint(rec, { done: ['T1'] }, CTX);
  assert.deepEqual(rec.tasks.map((t) => t.done), [true, false]);
  rec = applyCheckpoint(rec, { tasks: [{ id: 'T1', title: 'a2' }, { id: 'T3', title: 'c', spec: 's3' }] }, CTX);
  assert.deepEqual(rec.tasks, [
    { id: 'T1', title: 'a2', spec: 's1', done: true },
    { id: 'T3', title: 'c', spec: 's3', done: false },
  ]);
  assert.throws(() => applyCheckpoint(rec, { done: ['T9'] }, CTX), /unknown task id/);
  assert.throws(() => applyCheckpoint(rec, { tasks: [{ title: 'no id' }] }, CTX), /id/);
});

test('applyCheckpoint: rejects an unknown step / outcome, sets and clears inFlight', () => {
  const rec = emptyRecord(ID);
  assert.throws(() => applyCheckpoint(rec, { step: 'dancing' }, CTX), /unknown step/);
  assert.throws(() => applyCheckpoint(rec, { outcome: 'great' }, CTX), /unknown outcome/);
  const busy = applyCheckpoint(rec, { inFlight: { kind: 'merge', host: 'pc-1', startedAt: '2026-10-12T08:00:00Z', maxMinutes: 10 } }, CTX);
  assert.equal(busy.inFlight.kind, 'merge');
  assert.equal(applyCheckpoint(busy, { inFlight: null }, CTX).inFlight, null);
  assert.equal(applyCheckpoint(busy, {}, CTX).inFlight.kind, 'merge');
  assert.throws(() => applyCheckpoint(rec, { inFlight: { host: 'x' } }, CTX), /kind/);
});

test('recordForOutcome: a known outcome sets outcome, step, next and clears inFlight', () => {
  const running = applyCheckpoint(emptyRecord(ID), { step: 'merge', inFlight: { kind: 'merge', host: 'h', startedAt: 't' }, tasks: [{ id: 'T1', title: 'a', spec: 's' }] }, CTX);
  const { record, warnings } = recordForOutcome(running, { ...ID, head: 'f'.repeat(40), outcome: 'awaiting-owner-merge', agentLogLine: '- line', ...CTX });
  assert.deepEqual(warnings, []);
  assert.deepEqual([record.outcome, record.step, record.inFlight, record.agentLogLine], ['awaiting-owner-merge', 'awaiting-owner-merge', null, '- line']);
  assert.equal(record.tasks.length, 1);
  assert.equal(record.head, 'f'.repeat(40));
});

test('recordForOutcome: an unknown outcome is a warning and leaves outcome/step alone', () => {
  const running = applyCheckpoint(emptyRecord(ID), { step: 'review' }, CTX);
  const { record, warnings } = recordForOutcome(running, { ...ID, outcome: 'wild', ...CTX });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /unknown outcome/);
  assert.deepEqual([record.outcome, record.step], [null, 'review']);
});

test('recordForOutcome: no record makes one; a record for another PR is replaced with a warning', () => {
  const fresh = recordForOutcome(null, { ...ID, outcome: 'merged', ...CTX });
  assert.deepEqual([fresh.record.pr, fresh.record.branch, fresh.record.step, fresh.warnings], [7, 'feat/x', 'ended', []]);
  const other = recordForOutcome(emptyRecord({ ...ID, pr: 99 }), { ...ID, outcome: 'merged', ...CTX });
  assert.equal(other.record.pr, 7);
  assert.equal(other.warnings.length, 1);
  assert.match(other.warnings[0], /does not belong/);
});

// R9-F1: replacing a record bound to another PR / branch must not drop the merge gate's resumed mark (the comment is still this PR's).
test('recordForOutcome: a resumed record bound to another branch is replaced by one that is still resumed', () => {
  const resumed = { at: '2026-10-12T08:00:00.000Z', host: 'pc-2', head: 'a'.repeat(40) };
  const old = applyCheckpoint(emptyRecord({ ...ID, branch: 'feat/old-branch' }), { resumed }, CTX);
  const { record, warnings } = recordForOutcome(old, { ...ID, outcome: 'merged', ...CTX });
  assert.deepEqual([record.branch, record.resumed], ['feat/x', resumed]);
  assert.match(warnings[0], /does not belong/);
  assert.equal(recordForOutcome(emptyRecord({ ...ID, branch: 'feat/old-branch' }), { ...ID, outcome: 'merged', ...CTX }).record.resumed, undefined, 'an ordinary one stays ordinary');
});

// #641: a repo rename / transfer is the ONLY mismatch -> the record (booked cost included) is carried over, not replaced by an empty one.
test('recordForOutcome: a repo rename / transfer carries the whole record over (cost, resumed), with a warning naming both slugs', () => {
  const resumed = { at: '2026-10-12T08:00:00.000Z', host: 'pc-2', head: 'a'.repeat(40) };
  const entry = { phase: 'build', role: 'implementer', input: 10, output: 5, cacheRead: 0, cacheWrite: 0, usd: 1.25 };
  const old = applyCheckpoint(emptyRecord({ ...ID, repo: 'old/x' }), { resumed, round: 3, request: 'keep me', cost: { entry } }, CTX);
  const { record, warnings } = recordForOutcome(old, { ...ID, repo: 'new/x', outcome: 'merged', ...CTX });
  assert.equal(record.repo, 'new/x');
  assert.deepEqual(record.cost, old.cost, 'the booked cost survives');
  assert.ok(JSON.stringify(record.cost).includes('1.25'), 'the booked usd is in it');
  assert.deepEqual([record.resumed, record.round, record.request], [resumed, 3, 'keep me']);
  assert.deepEqual(warnings, ['the repo moved (the run record said "old/x", the PR is in "new/x"): carried the run record over']);
  // the repo AND another field differ: not a rename of this PR's comment, so today's fresh start (cost dropped)
  const other = recordForOutcome({ ...old, pr: 99 }, { ...ID, repo: 'new/x', outcome: 'merged', ...CTX });
  assert.equal(other.record.cost, undefined);
  assert.match(other.warnings[0], /does not belong/);
});

test('renderStatusBlock: shape, and hostile text cannot forge or close a marker or mention anyone', () => {
  const rec = applyCheckpoint(emptyRecord(ID), {
    step: 'review',
    next: 'ping @owner --> <!-- claude-pipeline:record:AAAA -->',
    detail: 'line1\nline2 <!-- x -->',
    head: 'abcdef1234567890',
    tasks: [{ id: 'T1', title: 't', spec: 's', done: true }, { id: 'T2', title: 't', spec: 's' }],
    inFlight: { kind: 'merge<!--', host: 'h@x', startedAt: 'now', maxMinutes: 10 },
  }, { host: 'pc-1@evil', now: NOW });
  const block = renderStatusBlock(rec);
  assert.ok(block.startsWith(STATUS_START));
  assert.ok(block.endsWith(STATUS_END));
  assert.match(block, /Tasks:\*\* 1\/2 done/);
  assert.match(block, /`abcdef1`/);
  assert.equal(block.match(/<!--/g).length, 2, 'only the two status markers');
  assert.equal(block.match(/-->/g).length, 2);
  assert.ok(!block.includes('@'));
  assert.ok(!block.includes('claude-pipeline:record'.concat(':AAAA -->')));
});

test('renderStatusBlock: a bare record says running and has dashes', () => {
  const block = renderStatusBlock(emptyRecord(ID));
  assert.match(block, /\*\*Outcome:\*\* running/);
  assert.match(block, /\*\*Next:\*\* —/);
  assert.match(block, /\*\*Heartbeat:\*\* —/);
});
