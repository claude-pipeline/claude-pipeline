// R8-F4 / R9: replacing the run record must not drop the merge gate's fail-closed state. An unreadable (invalid) record is replaced by one
// marked `resumed` (so `P merge` still needs the owner's word), a record from a newer CLI that is seen is not overwritten, and a write whose re-read
// sees a `resumed` mark carries it over. The re-read is NOT atomic (GitHub has no conditional edit): the durable evidence is the append-only
// run-resumed event, which `resumedRunState` (what `P merge` reads) counts beside the record.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { MARKERS } from '../pipeline/lib/render.mjs';
import { applyCheckpoint, emptyRecord, encodeRecord } from '../pipeline/lib/run-record.mjs';
import { readSummaryComment, summaryBody, writeSummaryComment } from '../pipeline/lib/summary-comment.mjs';
import { RESUMED_UNREADABLE, baseRecordFor, createRunRecorder, resumedRunState, writeRunRecord } from '../pipeline/lib/run-progress.mjs';
import { parseEvent, renderEvent } from '../pipeline/lib/run-events.mjs';
import { GhError } from '../pipeline/lib/proc.mjs';
import { makeRetrier } from '../pipeline/lib/gh-retry.mjs';

const PR = 4;
const HEAD = 'c'.repeat(40);
const ID = { repo: 'acme/widgets', pr: PR, branch: 'feat/x', baseRef: 'main' };
const NOW = Date.UTC(2026, 10, 13, 9, 0);
const RESUMED = { at: '2026-11-12T08:00:00.000Z', host: 'pc-2', head: 'a'.repeat(40) };

// A stateful stand-in for the github wrapper (viewer / listComments / upsertComment / createComment / prView / repo).
function memoryGh(initial = []) {
  const comments = [...initial];
  let next = 100;
  return {
    comments,
    viewer: () => 'me',
    listComments: () => comments.map((c) => ({ ...c })),
    upsertComment(pr, marker, body) {
      const found = comments.filter((c) => c.body.startsWith(marker) && c.user.login === 'me').sort((a, b) => a.id - b.id).at(-1);
      if (found) { found.body = body; return { id: found.id, url: `https://x/${found.id}`, action: 'updated' }; }
      next += 1;
      comments.push({ id: next, body, user: { login: 'me' }, html_url: `https://x/${next}` });
      return { id: next, url: `https://x/${next}`, action: 'created' };
    },
    createComment(pr, body) {
      next += 1;
      comments.push({ id: next, body, user: { login: 'me' }, html_url: `https://x/${next}` });
      return { id: next, url: `https://x/${next}` };
    },
    prView: () => ({ headRefOid: HEAD, headRefName: ID.branch, baseRefName: ID.baseRef }),
    repo: () => ({ slug: ID.repo, host: 'github.com' }),
  };
}

const mineBody = (gh) => gh.comments.find((c) => c.user.login === 'me' && c.body.startsWith(MARKERS.summary))?.body;
const recorderFor = (gh) => createRunRecorder({ gh, pr: PR, host: 'pc-1', now: () => NOW });
const plain = () => applyCheckpoint(emptyRecord(ID), { step: 'review', head: HEAD }, { host: 'pc-1', now: NOW });
const resumedRecord = () => applyCheckpoint(plain(), { resumed: RESUMED }, { host: 'pc-2', now: NOW });
const seed = (gh, record) => writeSummaryComment(gh, PR, { record });
const INVALID_BODY = `${MARKERS.summary}\n\nsome text\n\n<!-- claude-pipeline:record:bm90LWpzb24= -->`;
const NEWER_BODY = () => `${MARKERS.summary}\n\n${encodeRecord({ ...emptyRecord(ID), v: 999 })}`;

// ---- (a) invalid -> a fresh record that is still `resumed` ------------------------------------------------------------------------

test('baseRecordFor: an invalid record is replaced by a fresh one stamped resumed {at, host, head}, with the warning', () => {
  const { record, warnings } = baseRecordFor({ status: 'invalid' }, { ...ID, host: 'pc-1', now: NOW, head: HEAD });
  assert.deepEqual(record.resumed, { at: new Date(NOW).toISOString(), host: 'pc-1', head: HEAD });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /could not be read[\s\S]*resumed/);
  assert.equal(baseRecordFor({ status: 'invalid' }, { ...ID, host: 'pc-1', now: NOW }).record.resumed.head, '', 'no head known -> empty');
});

test('baseRecordFor: an absent or legacy comment and a record of another PR stay ordinary (no resumed mark)', () => {
  for (const existing of [{ status: 'absent' }, { status: 'legacy' }]) assert.equal(baseRecordFor(existing, ID).record.resumed, undefined);
  const other = { status: 'ok', record: { ...plain(), pr: 99 } };
  assert.equal(baseRecordFor(other, ID).record.resumed, undefined);
});

// #641: a repo rename / transfer is the ONLY mismatch -> the record (booked cost included) is kept, bound to the live slug.
test('baseRecordFor: a repo rename / transfer keeps the whole record (cost, step, resumed) and says so', () => {
  const entry = { phase: 'build', role: 'implementer', input: 10, output: 5, cacheRead: 0, cacheWrite: 0, usd: 1.25 };
  const old = applyCheckpoint({ ...resumedRecord(), repo: 'old/x' }, { cost: { entry }, round: 2 }, { host: 'pc-1', now: NOW });
  const { record, warnings } = baseRecordFor({ status: 'ok', record: old }, { ...ID, repo: 'new/x', step: 'build' });
  assert.deepEqual(record, { ...old, repo: 'new/x' });
  assert.ok(JSON.stringify(record.cost).includes('1.25'));
  assert.deepEqual(warnings, ['the repo moved (the run record said "old/x", the PR is in "new/x"): carried the run record over']);
  // the repo and the pr (or branch) both differ: another PR's record, replaced as before (cost dropped)
  for (const also of [{ pr: 99 }, { branch: 'feat/old-branch' }]) {
    const r = baseRecordFor({ status: 'ok', record: { ...old, ...also } }, { ...ID, repo: 'new/x' });
    assert.equal(r.record.cost, undefined, JSON.stringify(also));
    assert.match(r.warnings[0], /does not belong to this PR/);
  }
});

// R9-F1: a record bound to another branch / PR is replaced, but the mark the merge gate reads is not dropped with it.
test('baseRecordFor: a resumed record bound to another branch or PR is replaced by a fresh one that is still resumed', () => {
  for (const moved of [{ branch: 'feat/old-branch' }, { pr: 99 }]) {
    const { record, warnings } = baseRecordFor({ status: 'ok', record: { ...resumedRecord(), ...moved } }, ID);
    assert.deepEqual(record.resumed, RESUMED, JSON.stringify(moved));
    assert.deepEqual([record.repo, record.branch, record.pr], [ID.repo, ID.branch, PR], 'bound to this PR again');
    assert.match(warnings[0], /does not belong to this PR/);
  }
});

test('recorder: after a repo rename the next record write keeps the merge gate reading the run as resumed (and the record)', () => {
  const gh = memoryGh();
  seed(gh, { ...resumedRecord(), repo: 'acme/old-name', round: 4 });
  const rec = recorderFor(gh).update({ step: 'merge' });
  assert.deepEqual([rec.resumed, rec.round], [RESUMED, 4]);
  const after = readSummaryComment(gh, PR);
  assert.deepEqual([after.status, after.record.repo, after.record.resumed], ['ok', ID.repo, RESUMED]);
});

test('recorder: replacing an invalid record writes a record the merge gate still reads as resumed (owner word required)', () => {
  const gh = memoryGh([{ id: 7, body: INVALID_BODY, user: { login: 'me' } }]);
  assert.equal(readSummaryComment(gh, PR).status, 'invalid');
  const rec = recorderFor(gh).update({ step: 'merge' });
  assert.ok(rec, 'the write itself still happens');
  const after = readSummaryComment(gh, PR);
  // the exact predicate of pipeline/commands/merge.mjs wordRequired
  assert.equal(after.status === 'ok' && Boolean(after.record.resumed), true);
  assert.deepEqual(after.record.resumed, { at: new Date(NOW).toISOString(), host: 'pc-1', head: HEAD });
});

// R1-F3 (#407): the record is built on the writer's own read (R2-B1), so a comment another writer corrupted before that read is stamped resumed there and reported once.
test('recorder: a record that is unreadable when the writer reads it is reported in recorder.warnings, once', () => {
  const gh = memoryGh();
  seed(gh, plain());
  const real = gh.listComments;
  gh.listComments = () => real().map((c) => (c.body.startsWith(MARKERS.summary) ? { ...c, body: INVALID_BODY } : c));
  const recorder = recorderFor(gh);
  assert.ok(recorder.update({ step: 'merge' }), 'the write itself still happens');
  const marked = recorder.warnings.filter((w) => /could not be read; started a new one, marked resumed/.test(w));
  assert.equal(marked.length, 1, JSON.stringify(recorder.warnings));
});

// ---- (b) unsupported -> never overwritten --------------------------------------------------------------------------------------

test('baseRecordFor: an unsupported (newer) record throws instead of falling through to a fresh one', () => {
  assert.throws(() => baseRecordFor({ status: 'unsupported' }, ID), /newer pipeline version/);
});

test('recorder: a record from a newer CLI is not overwritten; update returns null with a warning', () => {
  const gh = memoryGh([{ id: 7, body: NEWER_BODY(), user: { login: 'me' } }]);
  const before = mineBody(gh);
  assert.equal(readSummaryComment(gh, PR).status, 'unsupported');
  const recorder = recorderFor(gh);
  assert.equal(recorder.update({ step: 'merge' }), null);
  assert.equal(mineBody(gh), before, 'the newer CLI\'s record is untouched');
  assert.match(recorder.warnings.join('\n'), /run record not updated: .*newer pipeline version/);
});

// ---- (c) stale write: a concurrent `resumed` is carried over ---------------------------------------------------------------------

test('recorder: a checkpoint --resumed that lands BEFORE the guarded writer\'s re-read (after the first read) is carried over; one landing after the re-read is the event\'s job (see resumedRunState)', () => {
  const gh = memoryGh();
  seed(gh, plain());
  // the first prView runs after the recorder's first read and before its write: a concurrent run marks the record resumed
  const view = gh.prView;
  gh.prView = (...a) => { writeSummaryComment(gh, PR, { record: resumedRecord() }); return view(...a); };
  const rec = recorderFor(gh).update({ step: 'merge' });
  assert.deepEqual(rec.resumed, RESUMED);
  const after = readSummaryComment(gh, PR);
  assert.deepEqual(after.record.resumed, RESUMED);
  assert.equal(after.record.step, 'merge', 'the recorder\'s own update is kept');
});

test('recorder: a record that was already resumed keeps its mark through an ordinary update; an ordinary record stays ordinary', () => {
  const gh = memoryGh();
  seed(gh, resumedRecord());
  assert.deepEqual(recorderFor(gh).update({ step: 'merge' }).resumed, RESUMED);
  const ok = memoryGh();
  seed(ok, plain());
  assert.equal(recorderFor(ok).update({ step: 'merge' }).resumed, undefined);
});

test('recorder: a newer-CLI record that appears after the first read but before the guarded writer\'s re-read is not overwritten', () => {
  const gh = memoryGh();
  seed(gh, plain());
  const view = gh.prView;
  gh.prView = (...a) => { gh.comments[0].body = NEWER_BODY(); return view(...a); };
  const recorder = recorderFor(gh);
  assert.equal(recorder.update({ step: 'merge' }), null);
  assert.equal(mineBody(gh), NEWER_BODY());
});

// `P summary` / `P comment --kind summary` build their record from null when the comment is unreadable: the shared writer still marks it.
test('writeRunRecord: an unreadable (invalid) comment gets a record marked resumed even when the caller built a plain one', () => {
  const gh = memoryGh([{ id: 7, body: INVALID_BODY, user: { login: 'me' } }]);
  const posted = writeRunRecord(gh, PR, { record: plain(), repo: ID.repo, branch: ID.branch, host: 'pc-1', now: NOW });
  assert.deepEqual(posted.record.resumed, { at: new Date(NOW).toISOString(), host: 'pc-1', head: HEAD });
  assert.equal(readSummaryComment(gh, PR).record.resumed.host, 'pc-1');
});

// R9-F1: the comment is this PR's summary comment, the one the merge gate reads: a mark on a record bound to another repo / branch (a rename or
// transfer) is carried by the guarded writer's re-read.
test('writeRunRecord: a resumed mark on a record bound to another repo or branch (rename / transfer) is still carried over', () => {
  for (const moved of [{ repo: 'acme/old-name' }, { branch: 'feat/old-branch' }, { pr: 99 }]) {
    const gh = memoryGh();
    seed(gh, { ...resumedRecord(), ...moved });
    const posted = writeRunRecord(gh, PR, { record: plain() });
    assert.deepEqual(posted.record.resumed, RESUMED, JSON.stringify(moved));
    assert.deepEqual(readSummaryComment(gh, PR).record.resumed, RESUMED, JSON.stringify(moved));
  }
  const ordinary = memoryGh();
  seed(ordinary, { ...plain(), repo: 'acme/old-name' });
  assert.equal(writeRunRecord(ordinary, PR, { record: plain() }).record.resumed, undefined, 'a moved ordinary record stays ordinary');
});

// ---- R9-B1: the run-resumed event is the durable evidence; the record alone is not enough -------------------------------------------

const EVENT = () => ({ id: 50, user: { login: 'me' }, body: renderEvent('run-resumed', 'pr4-aaaaaaaaaaaa', 'taken over', RESUMED) });

test('resumedRunState: the record mark, OR a viewer-authored run-resumed event, makes the run resumed; neither leaves it ordinary', () => {
  const none = memoryGh();
  seed(none, plain());
  assert.deepEqual(resumedRunState(none, PR).resumed, false);
  const byRecord = memoryGh();
  seed(byRecord, resumedRecord());
  assert.deepEqual([resumedRunState(byRecord, PR).resumed, resumedRunState(byRecord, PR).unchecked], [true, null]);
  // the R9-B1 interleaving: the event exists, the record was then overwritten by a writer that had not seen the mark
  const byEvent = memoryGh([EVENT()]);
  seed(byEvent, plain());
  const state = resumedRunState(byEvent, PR);
  assert.deepEqual([state.existing.status, state.existing.record.resumed, state.resumed, state.unchecked], ['ok', undefined, true, null]);
  // another author's event does not count
  const forged = memoryGh([{ ...EVENT(), user: { login: 'mallory' } }]);
  seed(forged, plain());
  assert.equal(resumedRunState(forged, PR).resumed, false);
});

test('resumedRunState: a record that cannot be read, or events that cannot be read, fail closed (unchecked)', () => {
  const invalid = memoryGh([{ id: 7, body: INVALID_BODY, user: { login: 'me' } }]);
  assert.match(resumedRunState(invalid, PR).unchecked, /^the run record is invalid$/);
  // the record read succeeds, the events read (a second listing) fails
  const gh = memoryGh();
  seed(gh, plain());
  const list = gh.listComments;
  let calls = 0;
  gh.listComments = (...a) => { calls += 1; if (calls > 1) throw new Error('boom 502'); return list(...a); };
  const state = resumedRunState(gh, PR);
  assert.equal(state.existing.status, 'ok');
  assert.match(state.unchecked, /^the run-resumed events could not be read \(boom 502\)/);
  assert.equal(state.resumed, false);
});

test('writeRunRecord: an invalid comment replaced by a resumed-marked record also leaves a run-resumed event, posted before the record', () => {
  const gh = memoryGh([{ id: 7, body: INVALID_BODY, user: { login: 'me' } }]);
  gh.createComment = (pr, body) => { gh.comments.push({ id: 60, body, user: { login: 'me' } }); return { id: 60, url: 'u' }; };
  writeRunRecord(gh, PR, { record: plain(), repo: ID.repo, branch: ID.branch, host: 'pc-1', now: NOW });
  const events = gh.comments.map((c) => parseEvent(c.body)).filter((e) => e?.kind === 'run-resumed');
  assert.equal(events.length, 1);
  assert.deepEqual([events[0].data.host, events[0].data.head], ['pc-1', HEAD]);
});

// R10-B1: the event is REQUIRED. A write that stamps a resumed mark the re-read does not carry must have posted the event first; when the post fails nothing is
// written (the comment stays invalid, which the gate reads as unchecked, and the next write retries). Residual, stated honestly: a writer whose read
// PREDATES the corruption can still PATCH an unmarked record over an invalid one (GitHub has no conditional edit), whatever this path does.
test('writeRunRecord: when the run-resumed event cannot be posted nothing is written and the call fails; the invalid comment stays invalid (a stale pre-corruption PATCH remains the residual)', () => {
  const broken = memoryGh([{ id: 7, body: INVALID_BODY, user: { login: 'me' } }]);
  broken.createComment = () => { throw new Error('boom 502'); };
  assert.throws(() => writeRunRecord(broken, PR, { record: plain(), repo: ID.repo, branch: ID.branch, host: 'pc-1', now: NOW }), /boom 502/);
  assert.equal(broken.comments.find((c) => c.id === 7).body, INVALID_BODY, 'the comment was not touched');
  assert.equal(readSummaryComment(broken, PR).status, 'invalid');
  assert.equal(resumedRunState(broken, PR).unchecked, 'the run record is invalid', 'the gate still fails closed');
  // the recorder turns the throw into a warning and a null record, and the next write retries
  const rec = recorderFor(broken);
  assert.equal(rec.update({ step: 'review' }), null);
  assert.match(rec.warnings.join('\n'), /run record not updated: boom 502/);
  broken.createComment = (pr, body) => { broken.comments.push({ id: 61, body, user: { login: 'me' } }); return { id: 61, url: 'u' }; };
  assert.ok(recorderFor(broken).update({ step: 'review' }).resumed);
  assert.equal(resumedRunState(broken, PR).resumed, true);
});

test('writeRunRecord: a resumed stamp made on an earlier read still gets its event when the re-read is no longer invalid (ok, unmarked)', () => {
  const gh = memoryGh();
  seed(gh, plain());
  gh.createComment = (pr, body) => { gh.comments.push({ id: 62, body, user: { login: 'me' } }); return { id: 62, url: 'u' }; };
  // baseRecordFor saw an invalid record and stamped; a stale writer then replaced it with an ordinary one before the re-read
  const stamped = { ...plain(), resumed: RESUMED };
  const posted = writeRunRecord(gh, PR, { record: stamped, host: 'pc-1', now: NOW });
  assert.deepEqual(posted.record.resumed, RESUMED);
  const events = gh.comments.map((c) => parseEvent(c.body)).filter((e) => e?.kind === 'run-resumed');
  assert.deepEqual(events.map((e) => e.data), [RESUMED]);
  // the caller that already posted its own event (skipResumedEvent), or a re-read that already carries the mark, posts none
  const again = memoryGh();
  seed(again, resumedRecord());
  again.createComment = () => { throw new Error('must not post'); };
  assert.deepEqual(writeRunRecord(again, PR, { record: stamped }).record.resumed, RESUMED);
  const skipped = memoryGh();
  seed(skipped, plain());
  skipped.createComment = () => { throw new Error('must not post'); };
  assert.deepEqual(writeRunRecord(skipped, PR, { record: stamped, skipResumedEvent: true }).record.resumed, RESUMED);
});

// R11-F1: `P summary` and `P comment --kind summary` build their record without baseRecordFor, so they hand the writer the status of THEIR first read
// (`firstRead`): an invalid one is stamped and its event posted exactly as baseRecordFor's callers do, even when a stale writer has since PATCHed an ordinary record.
test('writeRunRecord: a first read that was invalid stamps resumed and posts the event although the re-read is ok and unmarked (stale writer in between)', () => {
  const gh = memoryGh();
  seed(gh, plain()); // what the stale writer PATCHed over the corrupted comment
  gh.createComment = (pr, body) => { gh.comments.push({ id: 64, body, user: { login: 'me' } }); return { id: 64, url: 'u' }; };
  const posted = writeRunRecord(gh, PR, { record: plain(), firstRead: { status: 'invalid' }, host: 'pc-1', now: NOW });
  assert.deepEqual(posted.record.resumed, { at: new Date(NOW).toISOString(), host: 'pc-1', head: HEAD });
  const events = gh.comments.map((c) => parseEvent(c.body)).filter((e) => e?.kind === 'run-resumed');
  assert.deepEqual(events.map((e) => e.data), [posted.record.resumed], 'the run-resumed event was posted');
  assert.equal(resumedRunState(gh, PR).resumed, true);
  // a failed post still writes nothing (the event is required)
  const broken = memoryGh();
  seed(broken, plain());
  const before = mineBody(broken);
  broken.createComment = () => { throw new Error('boom 502'); };
  assert.throws(() => writeRunRecord(broken, PR, { record: plain(), firstRead: { status: 'invalid' }, host: 'pc-1', now: NOW }), /boom 502/);
  assert.equal(mineBody(broken), before);
  // an ordinary first read (ok, absent) changes nothing
  for (const firstRead of [{ status: 'ok', record: plain() }, { status: 'absent' }, undefined]) {
    const ordinary = memoryGh();
    seed(ordinary, plain());
    ordinary.createComment = () => { throw new Error('must not post'); };
    assert.equal(writeRunRecord(ordinary, PR, { record: plain(), firstRead }).record.resumed, undefined);
  }
});

test('writeRunRecord: a malformed resumed.head (not shape-checked on decode) cannot block the mandatory event', () => {
  for (const head of ['bad head/with*chars', 'x'.repeat(200), '\n<!--', '\u00e9\u00e9']) {
    const gh = memoryGh([{ id: 7, body: INVALID_BODY, user: { login: 'me' } }]);
    gh.createComment = (pr, body) => { gh.comments.push({ id: 63, body, user: { login: 'me' } }); return { id: 63, url: 'u' }; };
    const record = { ...plain(), head, resumed: { at: new Date(NOW).toISOString(), host: 'pc-1', head } };
    writeRunRecord(gh, PR, { record, host: 'pc-1', now: NOW });
    const events = gh.comments.map((c) => parseEvent(c.body)).filter((e) => e?.kind === 'run-resumed');
    assert.equal(events.length, 1, JSON.stringify(head));
    assert.equal(resumedRunState(gh, PR).resumed, true, JSON.stringify(head));
  }
});

// #407: P summary / P comment --kind summary build their record from null, so baseRecordFor's warning never reaches them: the shared writer reports the mark it stamps.
test('writeRunRecord: stamping resumed on an unreadable record returns baseRecordFor\'s warning (and an ordinary write returns none)', () => {
  const gh = memoryGh([{ id: 7, body: INVALID_BODY, user: { login: 'me' } }]);
  const posted = writeRunRecord(gh, PR, { record: plain(), firstRead: { status: 'invalid' }, host: 'pc-1', now: NOW });
  assert.equal(posted.warnings.length, 1);
  assert.match(posted.warnings[0], /could not be read; started a new one, marked resumed/);
  assert.equal(baseRecordFor({ status: 'invalid' }, { ...ID, host: 'pc-1', now: NOW }).warnings[0], posted.warnings[0], 'the same wording');
  assert.deepEqual(writeRunRecord(memoryGh(), PR, { record: plain() }).warnings, []);
});

// ---- #1035: a record that decodes but can never be written back --------------------------------------------------------------

// Hand-edited record marker whose JSON is built as text, so a depth the test cannot recurse into still gets in.
const handMarker = (json) => `<!-- claude-pipeline:record:${gzipSync(Buffer.from(json)).toString('base64')} -->`;
const junkFields = () => Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`junk${i}`, randomBytes(3010).toString('base64')]));

// Failure caught: 16 unknown fields of ~4,000 chars decode fine but the next write is over GitHub's 65,536-char limit, so every write failed for good.
test('recorder: a record that decodes but is too big to write back is replaced by a fresh one marked resumed, with the event and a warning', () => {
  const hostile = `${MARKERS.summary}\n\n${encodeRecord({ ...plain(), ...junkFields() })}`;
  assert.ok(hostile.length < 65536, `the hand-edited comment itself fits (${hostile.length})`);
  const gh = memoryGh([{ id: 7, body: hostile, user: { login: 'me' } }]);
  assert.equal(readSummaryComment(gh, PR).status, 'ok', 'it decodes');
  const recorder = recorderFor(gh);
  const rec = recorder.update({ step: 'gate' });
  assert.ok(rec, JSON.stringify(recorder.warnings));
  assert.ok(mineBody(gh).length <= 65000, `posted ${mineBody(gh).length} chars`);
  const after = readSummaryComment(gh, PR);
  assert.deepEqual([after.status, after.record.step, after.record.junk0], ['ok', 'gate', undefined]);
  assert.deepEqual([after.record.repo, after.record.pr, after.record.branch, after.record.baseRef], [ID.repo, PR, ID.branch, ID.baseRef]);
  assert.deepEqual(after.record.resumed, { at: new Date(NOW).toISOString(), host: 'pc-1', head: HEAD });
  assert.ok(recorder.warnings.some((w) => /could not be read; started a new one, marked resumed/.test(w)), JSON.stringify(recorder.warnings));
  assert.equal(gh.comments.map((c) => parseEvent(c.body)).filter((e) => e?.kind === 'run-resumed').length, 1);
});

// Failure caught: an unknown field nested tens of thousands of levels deep passes JSON.parse and the decode checks, then structuredClone / JSON.stringify
// throw RangeError on every write: the run record could never be updated again.
test('recorder: a record with an unknown field nested far deeper than any writer makes reads as invalid and is replaced (marked resumed)', () => {
  const depth = 30000;
  const deep = `{"a":`.repeat(depth) + '1' + '}'.repeat(depth);
  const body = `${MARKERS.summary}\n\n${handMarker(`${JSON.stringify(plain()).slice(0, -1)},"deep":${deep}}`)}`;
  const gh = memoryGh([{ id: 7, body, user: { login: 'me' } }]);
  assert.equal(readSummaryComment(gh, PR).status, 'invalid');
  const recorder = recorderFor(gh);
  assert.ok(recorder.update({ step: 'gate' }), JSON.stringify(recorder.warnings));
  const after = readSummaryComment(gh, PR);
  assert.deepEqual([after.status, after.record.step, after.record.deep], ['ok', 'gate', undefined]);
  assert.ok(after.record.resumed);
});

const eventsOf = (gh) => gh.comments.map((c) => parseEvent(c.body)).filter((e) => e?.kind === 'run-resumed');
const buildOn = (fresh) => applyCheckpoint(fresh.status === 'ok' ? fresh.record : emptyRecord(ID), { step: 'gate' }, { host: 'pc-1', now: NOW });
const hostileBody = (extra = {}) => `${MARKERS.summary}\n\n${encodeRecord({ ...plain(), ...junkFields(), ...extra })}`;

// Failure caught (R1-B5): the fallback posted the append-only run-resumed event BEFORE it found the replacement body is over the limit too, so a failed command
// left an ordinary PR needing the owner's word for good.
test('writeRunRecord: a record too big to write back whose replacement is still too big (huge sections) throws, writes nothing and posts no run-resumed event', () => {
  const gh = memoryGh([{ id: 7, body: hostileBody(), user: { login: 'me' } }]);
  const before = mineBody(gh);
  assert.throws(
    () => writeRunRecord(gh, PR, { record: buildOn, sections: 'x'.repeat(66000), host: 'pc-1', now: NOW }),
    (err) => err.code === 'record-unwritable' && /65000/.test(err.message),
  );
  assert.equal(mineBody(gh), before, 'the comment is untouched');
  assert.deepEqual(eventsOf(gh), [], 'no run-resumed event was posted');
});

// Failure caught (R1-B4): a healthy record plus a large --built made the whole body too big, and the fallback answered by replacing the healthy record
// (tasks, cost, history) with an empty one, marked resumed, and reported success.
test('writeRunRecord: when only the SECTIONS make the body too big, the error goes up and the healthy record stays (no replacement, no event)', () => {
  const healthy = `${MARKERS.summary}\n\n${encodeRecord({ ...plain(), junk0: randomBytes(3010).toString('base64') })}`;
  const gh = memoryGh([{ id: 7, body: healthy, user: { login: 'me' } }]);
  const before = mineBody(gh);
  const sections = 'x'.repeat(63800);
  assert.doesNotThrow(() => writeSummaryComment(memoryGh(), PR, { record: emptyRecord(ID), sections }), 'the sections fit beside an empty record');
  assert.throws(() => writeRunRecord(gh, PR, { record: buildOn, sections, host: 'pc-1', now: NOW }), (err) => err.code === 'record-unwritable');
  assert.equal(mineBody(gh), before, 'the existing record is left untouched');
  assert.deepEqual(eventsOf(gh), []);
});

// Failure caught (R2-B1): the "is the record the cause?" probe measured the stored record PLUS the caller's patch, so a writable record that only tips over the
// limit with a new --detail was replaced (tasks, cost, history gone) and the run-resumed event posted, for a patch that merely did not fit.
test('writeRunRecord: a writable stored record that only tips over the limit with the caller\'s patch stays untouched (error goes up, no replacement, no event)', () => {
  const junk = Object.fromEntries(Object.entries(junkFields()).slice(0, 15)); // ~4,000 chars each: a single field much bigger than that does not decode
  const withLast = (last) => ({ ...plain(), ...junk, junk99: randomBytes(last).toString('base64') });
  const rendered = (record) => summaryBody({ status: 'none', sections: '' }, { record, sections: '' }).body.length;
  const last = 10 + Math.floor(((64300 - rendered(withLast(10))) * 3) / 4);
  const stored = withLast(last);
  assert.ok(rendered(stored) > 64000 && rendered(stored) < 64600, `the stored record sits just under the limit (${rendered(stored)})`);
  const gh = memoryGh([{ id: 7, body: `${MARKERS.summary}\n\n${encodeRecord(stored)}`, user: { login: 'me' } }]);
  assert.equal(readSummaryComment(gh, PR).status, 'ok');
  const before = mineBody(gh);
  const patch = { step: 'gate', detail: randomBytes(375).toString('base64') };
  const build = (fresh) => applyCheckpoint(fresh.status === 'ok' ? fresh.record : emptyRecord(ID), patch, { host: 'pc-1', now: NOW });
  assert.throws(() => rendered(build({ status: 'ok', record: readSummaryComment(gh, PR).record })), (err) => err.code === 'record-unwritable', 'stored + patch is over the limit');
  assert.throws(() => writeRunRecord(gh, PR, { record: build, host: 'pc-1', now: NOW }), (err) => err.code === 'record-unwritable');
  assert.equal(mineBody(gh), before, 'the existing record is left untouched');
  assert.deepEqual(eventsOf(gh), []);
});

// Failure caught (R3-B3): the probe measured the stored record WITH an empty checkpoint (heartbeat + history entry), so a valid record whose bare body fits but that crosses the limit
// only through that growth was replaced (tasks, cost, history gone) and the run-resumed event posted; data loss is worse than the loud failure.
test('writeRunRecord: a stored record whose bare body fits but whose empty checkpoint does not stays untouched (error goes up, no replacement, no event)', () => {
  const junk = Object.fromEntries(Object.entries(junkFields()).slice(0, 15));
  const big = randomBytes(3000).toString('base64'); // one fixed string, so a length maps to one rendered size
  const withLast = (n) => ({ ...plain(), ...junk, junk99: big.slice(0, n) });
  const rendered = (record) => summaryBody({ status: 'none', sections: '' }, { record, sections: '' }).body.length;
  const tooBig = (record) => { try { rendered(record); return false; } catch (err) { if (err.code === 'record-unwritable') return true; throw err; } };
  const grown = (record) => applyCheckpoint(record, {}, { host: 'pc-1', now: NOW });
  assert.ok(tooBig(grown(withLast(big.length))), 'the longest fixture string tips the record over with the empty checkpoint (the fixture is too small to cross the limit)');
  let [lo, hi] = [0, big.length]; // bisection (the size only grows with n): the first length at which the empty checkpoint tips the record over
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (tooBig(grown(withLast(mid)))) hi = mid;
    else lo = mid + 1;
  }
  const n = lo;
  const stored = withLast(n);
  assert.ok(!tooBig(stored), 'the stored record fits bare');
  assert.ok(tooBig(grown(stored)), 'but not with the heartbeat and history entry');
  const gh = memoryGh([{ id: 7, body: `${MARKERS.summary}\n\n${encodeRecord(stored)}`, user: { login: 'me' } }]);
  assert.equal(readSummaryComment(gh, PR).status, 'ok');
  const before = mineBody(gh);
  assert.throws(() => writeRunRecord(gh, PR, { record: buildOn, host: 'pc-1', now: NOW }), (err) => err.code === 'record-unwritable');
  assert.equal(mineBody(gh), before, 'the existing record is left untouched');
  assert.deepEqual(eventsOf(gh), []);
});

// Failure caught (R1-B6): a stored `resumed: false` beat the fresh stamp in the fallback (nullish coalescing), so the replacement was written unmarked and eventless.
test('recorder: a too-big record that stores resumed:false is still replaced marked resumed, with the event', () => {
  const gh = memoryGh([{ id: 7, body: hostileBody({ resumed: false }), user: { login: 'me' } }]);
  assert.equal(readSummaryComment(gh, PR).status, 'ok');
  const recorder = recorderFor(gh);
  assert.ok(recorder.update({ step: 'gate' }), JSON.stringify(recorder.warnings));
  assert.ok(readSummaryComment(gh, PR).record.resumed, 'the replacement carries a resumed stamp');
  assert.equal(eventsOf(gh).length, 1);
});

// ---- #276: a rate-limit retry re-reads before it re-sends -----------------------------------------------------------------------

// The first summary write hits a secondary rate limit; `between` is what another session does during the wait. Real retrier, sleep stubbed.
function rateLimitedOnce(gh, between) {
  const waits = [];
  gh.retrying = makeRetrier({ exec: () => ({ code: 0, stdout: '', stderr: '' }), env: {}, retry: { sleep: (ms) => waits.push(ms), log: () => {} } });
  const upsert = gh.upsertComment;
  let limited = false;
  gh.upsertComment = (...args) => {
    if (!limited) {
      limited = true;
      between();
      throw new GhError({ code: 1, stderr: 'gh: You have exceeded a secondary rate limit. (HTTP 403)', args: ['api', 'x'] });
    }
    return upsert(...args);
  };
  return waits;
}
const BOOKED = { phase: 'build', role: 'implementer', input: 10, output: 5, cacheRead: 0, cacheWrite: 0, usd: 1.25 };

// Failure caught: the PATCH after the wait carried the record built from the pre-wait read, erasing a booking another session made during the wait.
test('writeRunRecord: after a rate-limit wait the record is built again on a fresh read, so a booking made during the wait survives', () => {
  const gh = memoryGh();
  seed(gh, plain());
  const waits = rateLimitedOnce(gh, () => seed(gh, applyCheckpoint(plain(), { cost: { entry: BOOKED } }, { host: 'pc-2', now: NOW })));
  const seen = [];
  const build = (fresh) => { seen.push(fresh.record.cost?.total?.usd ?? 0); return applyCheckpoint(fresh.record, { step: 'gate' }, { host: 'pc-1', now: NOW }); };
  const posted = writeRunRecord(gh, PR, { record: build, retry: true, host: 'pc-1', now: NOW });
  assert.deepEqual(waits, [60_000]);
  assert.deepEqual(seen, [0, 1.25], 'built on the old read, then on the new one');
  const after = readSummaryComment(gh, PR);
  assert.deepEqual([after.record.step, after.record.cost.total.usd, posted.record.cost.total.usd], ['gate', 1.25, 1.25]);
});

// Failure caught: an event post repeated on every retried attempt (gh.createComment is not idempotent) would leave two run-resumed events.
test('writeRunRecord: a retried attempt posts the run-resumed event once, and the recorder (retry off) never waits', () => {
  const gh = memoryGh([{ id: 7, body: INVALID_BODY, user: { login: 'me' } }]);
  const waits = rateLimitedOnce(gh, () => {});
  writeRunRecord(gh, PR, { record: plain(), firstRead: { status: 'invalid' }, retry: true, host: 'pc-1', now: NOW });
  assert.equal(waits.length, 1);
  assert.equal(gh.comments.map((c) => parseEvent(c.body)).filter((e) => e?.kind === 'run-resumed').length, 1);
  assert.equal(readSummaryComment(gh, PR).record.resumed.host, 'pc-1');
  // without retry the rate limit goes straight up and nothing sleeps
  const gh2 = memoryGh();
  const waits2 = rateLimitedOnce(gh2, () => {});
  assert.throws(() => writeRunRecord(gh2, PR, { record: plain(), host: 'pc-1', now: NOW }), GhError);
  assert.deepEqual(waits2, []);
});

// Failure caught (R1-B2): attempt 1 read an invalid record, its required event POST was rate limited, and a stale writer restored an ordinary record during the
// wait: attempt 2 saw an ordinary comment, forgot the requirement, and wrote an unmarked record without ever posting the event.
test('writeRunRecord: a rate-limited run-resumed event post is not forgotten when the retried attempt reads an ordinary record', () => {
  const gh = memoryGh([{ id: 7, body: INVALID_BODY, user: { login: 'me' } }]);
  gh.retrying = makeRetrier({ exec: () => ({ code: 0, stdout: '', stderr: '' }), env: {}, retry: { sleep: () => {}, log: () => {} } });
  const create = gh.createComment;
  let limited = false;
  gh.createComment = (...args) => {
    if (!limited) {
      limited = true;
      seed(gh, plain()); // the stale writer restores an ordinary record during the wait
      throw new GhError({ code: 1, stderr: 'gh: You have exceeded a secondary rate limit. (HTTP 403)', args: ['api', 'x'] });
    }
    return create(...args);
  };
  const posted = writeRunRecord(gh, PR, { record: buildOn, retry: true, host: 'pc-1', now: NOW });
  assert.ok(posted.record.resumed, 'the record written is marked resumed');
  assert.equal(eventsOf(gh).length, 1, 'the event was posted on the retry');
  assert.deepEqual(readSummaryComment(gh, PR).record.resumed, eventsOf(gh)[0].data);
});

// Failure caught (R2-B3): the first read held a record already marked resumed, a stale writer restored an ordinary one before the write, and only an INVALID first read was
// carried, so the record was written unmarked and no event was posted.
test('writeRunRecord: a resumed stamp the caller\'s first read held is restored when a stale writer erased it, and the event is posted', () => {
  const stamp = { at: new Date(NOW).toISOString(), host: 'pc-2', head: HEAD };
  const gh = memoryGh();
  seed(gh, plain()); // what the stale writer left
  const posted = writeRunRecord(gh, PR, { record: buildOn, firstRead: { status: 'ok', record: { ...plain(), resumed: stamp }, sections: '' }, host: 'pc-1', now: NOW });
  assert.deepEqual(posted.record.resumed, stamp);
  assert.deepEqual(readSummaryComment(gh, PR).record.resumed, stamp);
  assert.equal(eventsOf(gh).length, 1, 'the run-resumed event was posted');
});

// Failure caught (R2-B4): the stamp was dropped as soon as the event POST succeeded, so a rate-limited summary write retried on an ordinary record (restored by a stale writer
// during the wait) saved it unmarked, disagreeing with the event.
test('writeRunRecord: after the run-resumed event is posted, a rate-limited summary write keeps the stamp for the retry (event posted once)', () => {
  const gh = memoryGh([{ id: 7, body: INVALID_BODY, user: { login: 'me' } }]);
  const waits = rateLimitedOnce(gh, () => { // the summary write is limited; a stale writer restores an ordinary record meanwhile
    gh.comments.find((c) => c.id === 7).body = `${MARKERS.summary}\n\n${encodeRecord(plain())}`;
  });
  const posted = writeRunRecord(gh, PR, { record: buildOn, retry: true, host: 'pc-1', now: NOW });
  assert.equal(waits.length, 1);
  assert.ok(posted.record.resumed, 'the record returned is marked resumed');
  assert.deepEqual(readSummaryComment(gh, PR).record.resumed, eventsOf(gh)[0].data);
  assert.equal(eventsOf(gh).length, 1, 'the event was not posted a second time');
});

// Failure caught (R4-B2): the mark the fresh read carried was saved only after the builder returned, so a builder that threw on a rate-limited attempt (its own live-head look)
// lost it, and a stale writer's ordinary record on the retry was written unmarked.
test('writeRunRecord: a resumed mark seen on a fresh read survives a builder that throws a rate limit, silently', () => {
  const gh = memoryGh();
  seed(gh, resumedRecord()); // another session marked the run (a legacy mark: no event yet)
  gh.retrying = makeRetrier({ exec: () => ({ code: 0, stdout: '', stderr: '' }), env: {}, retry: { sleep: () => {}, log: () => {} } });
  let calls = 0;
  const build = (fresh) => {
    calls += 1;
    if (calls === 1) {
      seed(gh, plain()); // the stale writer restores an ordinary record during the wait
      throw new GhError({ code: 1, stderr: 'gh: You have exceeded a secondary rate limit. (HTTP 403)', args: ['api', 'x'] });
    }
    return buildOn(fresh);
  };
  const posted = writeRunRecord(gh, PR, { record: build, retry: true, host: 'pc-1', now: NOW });
  assert.equal(calls, 2);
  assert.deepEqual(posted.record.resumed, RESUMED, 'the record written is still marked resumed');
  assert.deepEqual(readSummaryComment(gh, PR).record.resumed, RESUMED);
  assert.equal(eventsOf(gh).length, 1, 'the event is posted once, on the attempt whose fresh read lacked the mark');
  assert.deepEqual(posted.warnings, [], 'a carried stamp is not an unreadable record');
});

// Failure caught (R3-B2 / R3-F1): attempt 1 got its resumed mark from the fresh read itself (another session marked the run after the caller's first look), so no event was
// posted and nothing was remembered; the PATCH was rate limited, a stale writer restored an ordinary record, and the retry wrote it unmarked. The carried stamp is also not
// an unreadable record: the retry must not report "could not be read".
test('writeRunRecord: a resumed mark seen only on the first attempt\'s fresh read survives a rate-limited retry on a restored ordinary record, silently', () => {
  const gh = memoryGh();
  seed(gh, resumedRecord()); // another session marked the run (a legacy mark: no event yet)
  const waits = rateLimitedOnce(gh, () => seed(gh, plain())); // the stale writer restores an ordinary record during the wait
  const posted = writeRunRecord(gh, PR, { record: buildOn, retry: true, host: 'pc-1', now: NOW });
  assert.equal(waits.length, 1);
  assert.deepEqual(posted.record.resumed, RESUMED, 'the record written is still marked resumed');
  assert.deepEqual(readSummaryComment(gh, PR).record.resumed, RESUMED);
  assert.equal(eventsOf(gh).length, 1, 'the event is posted once, on the attempt whose fresh read lacked the mark');
  assert.deepEqual(posted.warnings, [], 'a carried stamp is not an unreadable record');
});

// Failure caught (R5-B1): the fresh read was INVALID but the builder's own live-head look hit a rate limit before baseRecordFor stamped anything, so nothing was remembered; a stale
// writer's ordinary record on the retry was then written unmarked, with no run-resumed event.
test('writeRunRecord: an invalid fresh read survives a builder that throws a rate limit before stamping: the retry stamps resumed, posts the event once and warns', () => {
  const gh = memoryGh([{ id: 7, body: INVALID_BODY, user: { login: 'me' } }]);
  gh.retrying = makeRetrier({ exec: () => ({ code: 0, stdout: '', stderr: '' }), env: {}, retry: { sleep: () => {}, log: () => {} } });
  let calls = 0;
  const build = (fresh) => {
    calls += 1;
    if (calls === 1) {
      seed(gh, plain()); // the stale writer restores an ordinary record during the wait
      throw new GhError({ code: 1, stderr: 'gh: You have exceeded a secondary rate limit. (HTTP 403)', args: ['api', 'x'] });
    }
    return buildOn(fresh);
  };
  const posted = writeRunRecord(gh, PR, { record: build, retry: true, host: 'pc-1', now: NOW });
  assert.equal(calls, 2);
  assert.ok(posted.record.resumed, 'the record written is marked resumed');
  assert.deepEqual(readSummaryComment(gh, PR).record.resumed, posted.record.resumed);
  assert.equal(eventsOf(gh).length, 1, 'the event is posted exactly once');
  assert.deepEqual(posted.warnings, [RESUMED_UNREADABLE]);
});
