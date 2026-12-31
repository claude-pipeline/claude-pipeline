// R8-F4 / R9: replacing the run record must not drop the merge gate's fail-closed state. An unreadable (invalid) record is replaced by one
// marked `resumed` (so `P merge` still needs the owner's word), a record from a newer CLI that is seen is not overwritten, and a write whose re-read
// sees a `resumed` mark carries it over. The re-read is NOT atomic (GitHub has no conditional edit): the durable evidence is the append-only
// run-resumed event, which `resumedRunState` (what `P merge` reads) counts beside the record.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { createGitHub } from '../pipeline/lib/github.mjs';
import { MARKERS, carriedLine, readyLine, summarySections } from '../pipeline/lib/render.mjs';
import { addRound, emptyState } from '../pipeline/lib/state.mjs';
import { applyCheckpoint, emptyRecord, encodeRecord } from '../pipeline/lib/run-record.mjs';
import { readSummaryComment, sectionsOf, summaryBody, writeSummaryComment } from '../pipeline/lib/summary-comment.mjs';
import { DRIFT, baseRecordFor, createRunRecorder, resumedRunState, writeRunRecord } from '../pipeline/lib/run-progress.mjs';
import { parseEvent, renderEvent } from '../pipeline/lib/run-events.mjs';
import { postCostBooking } from '../pipeline/lib/cost-booking.mjs';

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

// merge.mjs refuses when recorder.update returns null: a cost booking nobody can read must show as a note in the block, never make the record write fail.
test('createRunRecorder.update: a corrupt cost booking on the PR leaves the write succeeding (the record is returned, the block says the cost is unavailable)', () => {
  const gh = memoryGh([{ id: 50, user: { login: 'me' }, body: '<!-- claude-pipeline:event:cost-booking:x -->\n\nx\n\n<!-- claude-pipeline:event-data:AAAA -->', html_url: 'https://x/50' }]);
  const recorder = recorderFor(gh);
  const record = recorder.update({ step: 'review', head: HEAD });
  assert.notEqual(record, null, recorder.warnings.join('; '));
  assert.match(mineBody(gh), /cost unavailable/);
});

// ---- #1035: a record that decodes but can never be written back --------------------------------------------------------------

// Hand-edited record marker whose JSON is built as text, so a depth the test cannot recurse into still gets in.
const handMarker = (json) => `<!-- claude-pipeline:record:${gzipSync(Buffer.from(json)).toString('base64')} -->`;
// 16 fields of ~4,000 chars plus a short one: the comment as hand-edited fits GitHub's 65,536, its bare rendering (with the status block) does not (the margin is 65,000).
const junkFields = () => ({ ...Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`junk${i}`, randomBytes(3010).toString('base64')])), junkX: randomBytes(150).toString('base64') });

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
  // What writeRunRecord below builds: `buildOn` (step 'gate') on the record read back from the comment. Gzip sizes jump unevenly, so a length where the empty checkpoint
  // tips over can still fit with this slightly different growth (#1269: seen once on CI): the bisection asks for both, so the write below always meets a record that is too big.
  const written = (record) => buildOn(readSummaryComment(memoryGh([{ id: 7, body: `${MARKERS.summary}\n\n${encodeRecord(record)}`, user: { login: 'me' } }]), PR));
  const tips = (n) => tooBig(grown(withLast(n))) && tooBig(written(withLast(n)));
  // A length at which both tip the record over and one character less does not (gzip sizes are not monotonic, so not necessarily the first): a bisection over the fixture's own length (the answer is found or the test fails, it cannot spin).
  assert.ok(tips(big.length), 'the longest fixture tips over with the empty checkpoint and with the write');
  assert.ok(!tips(0), 'the shortest fixture does not');
  let lo = 0;
  let hi = big.length;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (tips(mid)) hi = mid; else lo = mid;
  }
  const n = hi;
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

// ---- review round 1 of #1113 ----------------------------------------------------------------------------------------------------

const withId = (gh) => Object.assign(gh, { scanOutbound: (fn) => fn(), api: () => ({ node_id: 'PR_node_4', head: { ref: ID.branch }, base: { repo: { id: 1004 } }, html_url: 'https://github.com/acme/widgets/pull/4' }), createCommentOnNode: (node, body) => gh.createComment(4, body), prView: () => ({ headRefOid: HEAD, headRefName: ID.branch, baseRefName: ID.baseRef, id: 'PR_node_4' }) });
const storedBody = (extra) => `${MARKERS.summary}\n\n${encodeRecord({ ...plain(), ...extra })}`;

// Failure caught (R1-B1): with no stored record, an oversized first record (the caller's own tasks) was answered by a record with an empty task list and a resumed event, and the command said ok.
test('writeRunRecord: a first record that is too big on its own (no stored record) throws; nothing is posted, no event', () => {
  const gh = memoryGh();
  assert.throws(() => writeRunRecord(gh, PR, { record: { ...plain(), ...junkFields() }, host: 'pc-1', now: NOW }), (err) => err.code === 'record-unwritable');
  assert.deepEqual(gh.comments, [], 'no summary comment, no run-resumed event');
});

// Failure caught (R1-B3): the replacement dropped the stored cost section, so the first booking after it froze an empty base and the PR total read lower for good.
test('recorder: replacing a too-big record carries its cost section over', () => {
  const withCost = applyCheckpoint(plain(), { cost: { retries: 3 } }, { host: 'pc-1', now: NOW });
  assert.equal(withCost.cost.retries, 3);
  const gh = memoryGh([{ id: 7, body: storedBody({ ...withCost, ...junkFields() }), user: { login: 'me' } }]);
  assert.ok(mineBody(gh).length < 65536, 'the stored comment fits GitHub');
  assert.equal(readSummaryComment(gh, PR).status, 'ok');
  const recorder = recorderFor(gh);
  assert.ok(recorder.update({ step: 'gate' }), JSON.stringify(recorder.warnings));
  const after = readSummaryComment(gh, PR).record;
  assert.deepEqual([after.step, after.junk0, after.cost?.retries], ['gate', undefined, 3]);
  assert.deepEqual(after.cost, withCost.cost, 'the whole stored section is carried (R3-B4: a shrunk copy next to its full twin would make the opening balance read unknown)');
  assert.ok(after.resumed);
});

// A stored section-free record of about 'target' characters rendered bare (fits GitHub's real limit, or does not).
const nearLimit = (target) => {
  const junk = Object.fromEntries(Object.entries(junkFields()).slice(0, 15));
  const withLast = (last) => ({ ...plain(), ...junk, junk99: randomBytes(last).toString('base64') });
  const rendered = (record) => summaryBody({ status: 'none', sections: '' }, { record, sections: '', limit: 1e9 }).body.length;
  return withLast(10 + Math.floor(((target - rendered(withLast(10))) * 3) / 4));
};

// Failure caught (R1-B6): the 65,000 posting margin was used as proof that the stored record is unwritable, so a record GitHub still accepts (65,000 to 65,536 characters) was deleted by the fallback.
test('writeRunRecord: a stored record whose bare body is between the 65,000 margin and GitHub\'s 65,536 stays untouched (error goes up, no replacement, no event)', () => {
  const stored = nearLimit(65250);
  const bare = summaryBody({ status: 'none', sections: '' }, { record: stored, sections: '', limit: 1e9 }).body.length;
  assert.ok(bare > 65000 && bare < 65536, `the stored record sits between the margin and GitHub's limit (${bare})`);
  const gh = memoryGh([{ id: 7, body: storedBody(stored), user: { login: 'me' } }]);
  assert.equal(readSummaryComment(gh, PR).status, 'ok');
  const before = mineBody(gh);
  assert.throws(() => writeRunRecord(gh, PR, { record: buildOn, host: 'pc-1', now: NOW }), (err) => err.code === 'record-unwritable');
  assert.equal(mineBody(gh), before, 'the existing record is left untouched');
  assert.deepEqual(eventsOf(gh), []);
});

// Failure caught (R1-B5): the stored-record probe rendered the live booking cost (twenty 80-char session ids), so a healthy near-limit record looked unwritable and was replaced.
test('writeRunRecord: booked session ids that push the status block over the limit do not make a healthy stored record look unwritable', () => {
  const stored = nearLimit(64800);
  const gh = withId(memoryGh([{ id: 7, body: storedBody(stored), user: { login: 'me' } }]));
  const sessions = Array.from({ length: 20 }, (_, i) => `s${String(i).padStart(2, '0')}${'x'.repeat(77)}`);
  const booked = postCostBooking(gh, PR, { sessions, guardBlocks: 20, guardBySession: Object.fromEntries(sessions.map((id) => [id, 1])) }).output; assert.equal(booked.ok, true, JSON.stringify(booked.warnings));
  const shown = summaryBody(readSummaryComment(gh, PR, { prNode: 'PR_node_4' }), { sections: '', limit: 1e9 }).body.length;
  assert.ok(shown > 65536, `with the booking shown the stored record is over GitHub's limit (${shown})`);
  const before = mineBody(gh);
  assert.throws(() => writeRunRecord(gh, PR, { record: buildOn, host: 'pc-1', now: NOW, prNode: 'PR_node_4' }), (err) => err.code === 'record-unwritable');
  assert.equal(mineBody(gh), before, 'the existing record is left untouched');
  assert.deepEqual(eventsOf(gh), []);
});

// Failure caught (R1-B7): decode does not check the shape of `resumed`, and the replacement copied the whole stored stamp, so junk inside it made every replacement unwritable again.
test('recorder: junk inside a stored resumed stamp is not copied into the replacement', () => {
  const gh = memoryGh([{ id: 7, body: storedBody({ resumed: { ...RESUMED, ...junkFields() } }), user: { login: 'me' } }]);
  assert.equal(readSummaryComment(gh, PR).status, 'ok');
  const recorder = recorderFor(gh);
  assert.ok(recorder.update({ step: 'gate' }), JSON.stringify(recorder.warnings));
  assert.deepEqual(readSummaryComment(gh, PR).record.resumed, RESUMED);
});

// Failure caught (R1-B8): the depth limit was enforced on decode only, so a verify report whose mode nested 70 levels deep wrote a record that the next read called invalid.
test('writeRunRecord: a record nested deeper than decode accepts is refused before posting (it would read back invalid)', () => {
  let mode = 1;
  for (let i = 0; i < 70; i += 1) mode = { a: mode };
  const gh = memoryGh();
  assert.throws(() => writeRunRecord(gh, PR, { record: { ...plain(), verify: { mode } }, host: 'pc-1', now: NOW }), (err) => err.code === 'record-unwritable');
  assert.deepEqual(gh.comments, []);
});

// ---- review round 2 of #1113 ----------------------------------------------------------------------------------------------------

// Failure caught (R2-B4): decode does not check the shape of `resumed`, and cleanStamp ran String() on every field, so `{host: {toString: null}}` threw a TypeError before the
// replacement was checked and the oversized record was never replaced.
test('recorder: a stored resumed stamp whose fields are not text is replaced by empty text, not a crash', () => {
  const gh = memoryGh([{ id: 7, body: storedBody({ ...junkFields(), resumed: { at: RESUMED.at, host: { toString: null }, head: 7 } }), user: { login: 'me' } }]);
  assert.equal(readSummaryComment(gh, PR).status, 'ok');
  const recorder = recorderFor(gh);
  assert.ok(recorder.update({ step: 'gate' }), JSON.stringify(recorder.warnings));
  assert.deepEqual(readSummaryComment(gh, PR).record.resumed, { at: RESUMED.at, host: '', head: '' });
});

// A section-free stored record of about `target` characters as written with a cost that reads as unavailable (a damaged booking on the PR), whose own legacy cost section lists twenty long session ids.
const legacyCost = () => {
  const sessions = Array.from({ length: 20 }, (_, i) => `s${String(i).padStart(2, '0')}${'x'.repeat(77)}`);
  return { total: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0, usd: 12.5, calls: 4 }, byPhase: {}, byRole: {}, retries: 2, guardBlocks: 20, guardBySession: Object.fromEntries(sessions.map((id) => [id, 1])), sessions };
};
const DAMAGED_BOOKING = { id: 50, user: { login: 'me' }, body: '<!-- claude-pipeline:event:cost-booking:x -->\n\nx\n\n<!-- claude-pipeline:event-data:AAAA -->', html_url: 'https://x/50' };

// Failure caught (R2-B2): the stored-record probe dropped the cost getter, so it rendered the record's own long legacy cost section while the real write showed one "cost unavailable"
// line; a record that fits as written was judged unwritable and replaced (tasks, history gone) as soon as the caller's patch tipped the body over the posting margin.
test('writeRunRecord: a stored record that fits with the cost display the writer shows, but not with its own cost section, stays untouched when the patch tips it over', () => {
  const stored = { ...nearLimit(64300), cost: legacyCost() };
  const gh = withId(memoryGh([{ id: 7, body: storedBody(stored), user: { login: 'me' }, html_url: 'https://x/7' }, DAMAGED_BOOKING]));
  const read = readSummaryComment(gh, PR, { prNode: 'PR_node_4' });
  assert.equal(read.status, 'ok');
  assert.ok(read.cost.unavailable, 'the damaged booking makes the cost unavailable');
  const shown = summaryBody(read, { sections: '', limit: 1e9 }).body.length;
  const own = summaryBody({ ...read }, { sections: '', limit: 1e9 }).body.length;
  assert.ok(shown < 65000 && own > 65536, `fits as shown (${shown}), over GitHub's limit with its own cost section (${own})`);
  const before = mineBody(gh);
  const build = (fresh) => applyCheckpoint(fresh.status === 'ok' ? fresh.record : emptyRecord(ID), { step: 'gate', detail: randomBytes(375).toString('base64') }, { host: 'pc-1', now: NOW });
  assert.throws(() => writeRunRecord(gh, PR, { record: build, host: 'pc-1', now: NOW, prNode: 'PR_node_4' }), (err) => err.code === 'record-unwritable');
  assert.equal(mineBody(gh), before, 'the existing record is left untouched');
  assert.deepEqual(eventsOf(gh), []);
});

// Failure caught (R2-B3, R3-B1 B2 B3): a stored cost section too big for the replacement was dropped or shrunk (totals only), so the legacy spend was lost, a transcript already in
// the total was booked again, or an inconsistent section was frozen as a smaller total. The section is carried whole or the write is refused: nothing replaced, no resumed event.
test('writeRunRecord: a stored cost section too big for the replacement refuses the write (record-unwritable); no replacement, no event, the stored comment unchanged', () => {
  const legacy = legacyCost();
  const gh = withId(memoryGh([{ id: 7, body: storedBody({ ...Object.fromEntries(Object.entries(junkFields()).slice(0, 15)), junk99: randomBytes(2800).toString('base64'), cost: legacy }), user: { login: 'me' }, html_url: 'https://x/7' }]));
  assert.ok(mineBody(gh).length < 65536, `the stored comment fits GitHub (${mineBody(gh).length})`);
  assert.equal(readSummaryComment(gh, PR, { prNode: 'PR_node_4' }).status, 'ok');
  const sized = (cost) => summaryBody({ status: 'none', sections: '' }, { record: { ...buildOn({ status: 'none' }), resumed: RESUMED, ...(cost ? { cost } : {}) }, sections: '', limit: 1e9 }).body.length;
  const sections = 'x'.repeat(64400 - sized(null));
  assert.ok(sized(null) + sections.length < 64500 && sized(legacy) + sections.length > 65000, 'the replacement fits without the cost section and not with all of it');
  const before = mineBody(gh);
  assert.throws(() => writeRunRecord(gh, PR, { record: buildOn, sections, host: 'pc-1', now: NOW, prNode: 'PR_node_4' }), (err) => err.code === 'record-unwritable');
  assert.equal(mineBody(gh), before, 'the stored comment is unchanged');
  assert.deepEqual(eventsOf(gh), [], 'no run-resumed event was posted');
});

// Failure caught (R4-B1): once a first booking existed, the stored cost section was still carried whole, so a section too big for the replacement refused the write for good (#1035) although
// prCost rebuilds the total from the booking's frozen base plus later bookings and never reads that section. The replacement is written without it and the total does not move.
for (const drifted of [false, true]) test(`writeRunRecord: in bookings mode a stored cost section too big for the replacement is ${drifted ? 'kept (refused) when it drifted from the first booking\'s base' : 'left out, and the PR total is unchanged'}`, () => {
  const sessions = Array.from({ length: 20 }, () => randomBytes(40).toString('hex')); // random ids: the encoded record compresses, so repeated text would make the section small
  const legacy = { ...legacyCost(), sessions, guardBySession: Object.fromEntries(sessions.map((id) => [id, 1])) };
  const gh = withId(memoryGh([{ id: 7, body: storedBody({ cost: legacy }), user: { login: 'me' }, html_url: 'https://x/7' }]));
  const stored = drifted ? { ...legacy, total: { ...legacy.total, usd: 15 } } : legacy; // R5-B1: an older CLI booked $2.50 more into the record after the first booking froze its base
  const booked = postCostBooking(gh, PR, { retries: 1 }).output;
  assert.equal(booked.ok, true, JSON.stringify(booked.warnings));
  gh.comments.find((c) => c.id === 7).body = storedBody({ ...Object.fromEntries(Object.entries(junkFields()).slice(0, 15)), junk99: randomBytes(1300).toString('base64'), cost: stored }); // the record grew after the booking
  assert.ok(mineBody(gh).length < 65536, `the stored comment fits GitHub (${mineBody(gh).length})`);
  const readFresh = () => readSummaryComment(gh, PR, { prNode: 'PR_node_4' });
  const before = readFresh();
  assert.equal(before.cost.mode, 'bookings', JSON.stringify(before.cost));
  assert.equal(before.cost.warnings.includes(DRIFT), drifted, JSON.stringify(before.cost.warnings));
  const sized = (cost) => summaryBody(before, { record: { ...buildOn({ status: 'none' }), resumed: RESUMED, ...(cost ? { cost } : {}) }, sections: '', limit: 1e9 }).body.length;
  const sections = 'x'.repeat(64400 - sized(null));
  assert.ok(sized(null) + sections.length < 64500 && sized(stored) + sections.length > 65000, 'the replacement fits without the cost section and not with all of it');
  if (drifted) {
    // Failure caught (R5-B1): the drifted section is the only copy of the older CLI's spend; dropping it lost that spend and silenced the drift warning.
    const stays = mineBody(gh);
    assert.throws(() => writeRunRecord(gh, PR, { record: buildOn, sections, host: 'pc-1', now: NOW, prNode: 'PR_node_4' }), (err) => err.code === 'record-unwritable');
    assert.equal(mineBody(gh), stays, 'the stored comment is unchanged');
    assert.deepEqual(eventsOf(gh), [], 'no run-resumed event was posted');
    return;
  }
  const total = JSON.stringify(before.cost.cost.total);
  const written = writeRunRecord(gh, PR, { record: buildOn, sections, host: 'pc-1', now: NOW, prNode: 'PR_node_4' });
  assert.ok(written.record.resumed && written.record.cost === undefined, 'the replacement was written without the cost section');
  assert.equal(eventsOf(gh).length, 1, 'the run-resumed event was posted once');
  const after = readFresh();
  assert.equal(after.status, 'ok');
  assert.equal(after.record.cost, undefined);
  assert.equal(after.cost.mode, 'bookings');
  assert.equal(JSON.stringify(after.cost.cost.total), total, 'the PR total is the frozen base plus the bookings, as before');
});

// ---- #276: a rate-limit retry re-runs the read and the build; a rate-limited write is never retried (it may have landed) ------------------------------------

// The real github wrapper over a scripted gh that REMEMBERS the comments. The FIRST call of `limited` ('list' = the comment listing, 'PATCH', 'POST' = the event) answers a
// secondary rate limit; with `stored` GitHub kept that write and still answered the limit. `duringWait` runs inside the (faked) wait, the moment another writer gets in.
function limitedGh(initial, limited, { duringWait = () => {}, stored = false } = {}) {
  const comments = initial.map((c) => ({ ...c }));
  const calls = { list: 0, PATCH: 0, POST: 0 };
  const LIMIT = { code: 1, stdout: '', stderr: 'gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. (HTTP 403)' };
  const reply = (v) => ({ code: 0, stdout: JSON.stringify(v), stderr: '' });
  const ghFn = (args, opts) => {
    const line = args.join(' ');
    if (args[0] === 'repo') return reply({ nameWithOwner: ID.repo, defaultBranchRef: { name: 'main' }, url: 'https://github.com/acme/widgets' });
    if (line === 'api user -q .login') return { code: 0, stdout: 'me\n', stderr: '' };
    const verb = line.includes('comments --paginate') ? 'list' : line.startsWith('api -X PATCH') ? 'PATCH' : line.startsWith('api -X POST') ? 'POST' : null;
    if (!verb) throw new Error(`unexpected ${line}`);
    calls[verb] += 1;
    const limit = limited === verb && calls[verb] === 1;
    if (verb === 'list') return limit ? LIMIT : reply(comments);
    if (limit && !stored) return LIMIT;
    const body = JSON.parse(opts.input).body;
    let target = verb === 'PATCH' ? comments.find((c) => `repos/${ID.repo}/issues/comments/${c.id}` === args[3]) : null;
    if (target) target.body = body;
    else comments.push(target = { id: 200 + comments.length, user: { login: 'me' }, body });
    return limit ? LIMIT : reply({ id: target.id, html_url: `https://x/${target.id}` });
  };
  const gh = createGitHub({ cwd: process.cwd(), env: {}, ghFn, retry: { sleep: () => duringWait(comments), log: () => {}, now: () => 0 } });
  return { gh, comments, calls };
}
const storedRecord = (comments) => readSummaryComment({ viewer: () => 'me', listComments: () => comments }, PR).record;
const seededPlain = () => ({ id: 7, user: { login: 'me' }, body: `${MARKERS.summary}\n\n${encodeRecord(plain())}` });
const rateLimited = (e) => e?.name === 'GhError' && /rate limit/.test(e.message);

test('writeRunRecord { retry: true }: a rate-limited first READ is re-run after the wait, so the single write carries what another writer put on the record meanwhile', () => {
  const other = applyCheckpoint(plain(), { detail: 'from the other writer' }, { host: 'pc-2', now: NOW });
  const { gh, comments, calls } = limitedGh([seededPlain()], 'list', { duringWait: (list) => { list[0].body = `${MARKERS.summary}\n\n${encodeRecord(other)}`; } });
  const build = (fresh) => applyCheckpoint(fresh.record, { step: 'review' }, { host: 'pc-1', now: NOW });
  writeRunRecord(gh, PR, { record: build, retry: true, host: 'pc-1', now: NOW });
  assert.equal(calls.PATCH, 1, 'one write');
  assert.equal(storedRecord(comments).detail, 'from the other writer', 'built on the read after the wait, so the other writer\'s change survives');
  assert.equal(storedRecord(comments).step, 'review', 'and this writer\'s own change is on it');
});

test('writeRunRecord { retry: true }: a rate-limited PATCH (stored by GitHub) is sent once and thrown: no second PATCH, one history entry', () => {
  const { gh, comments, calls } = limitedGh([seededPlain()], 'PATCH', { stored: true });
  const before = storedRecord(comments).history.length;
  const build = (fresh) => applyCheckpoint(fresh.record, { step: 'review' }, { host: 'pc-1', now: NOW });
  assert.throws(() => writeRunRecord(gh, PR, { record: build, retry: true, host: 'pc-1', now: NOW }), rateLimited);
  assert.equal(calls.PATCH, 1, 'the write is not retried: it may have landed');
  assert.equal(storedRecord(comments).history.length, before + 1, 'the checkpoint is on the history once, not twice');
});

test('writeRunRecord { retry: true }: a rate-limited run-resumed event POST is posted once and thrown, and no record is written', () => {
  const { gh, comments, calls } = limitedGh([{ id: 7, user: { login: 'me' }, body: INVALID_BODY }], 'POST');
  assert.throws(() => writeRunRecord(gh, PR, { record: plain(), retry: true, host: 'pc-1', now: NOW }), rateLimited);
  assert.equal(calls.POST, 1, 'the event is not posted a second time');
  assert.equal(calls.PATCH, 0, 'the record was not written without its event');
  assert.equal(comments[0].body, INVALID_BODY, 'the unreadable comment stays unreadable, which the merge gate reads as unchecked');
});

// Failure caught (#1202): the lists were capped by a fixed budget that ignored the room left beside the status block and the record, so a Rejected ideas list of 8,000 characters passed its own
// cap, the assembled body went over 65,000 and `P summary` failed with record-unwritable. The sections are now a function of the room the writer leaves, and the lists shrink to it.
// A record that decodes (every field under the 4,096-character limit) whose status block + record take about `target` characters of the comment.
function bigRecord(target) {
  const withJunk = (n) => {
    const chunks = Array.from({ length: Math.ceil(n / 2200) }, (_, i) => randomBytes(Math.min(2200, n - i * 2200)).toString('base64'));
    return { ...plain(), ...Object.fromEntries(chunks.map((c, i) => [`junk${i}`, c])) };
  };
  const bare = (record) => summaryBody({ status: 'absent', sections: '' }, { record, sections: '', limit: 1e9 }).body.length;
  const n = 30000 + Math.round((target - bare(withJunk(30000))) / ((bare(withJunk(31000)) - bare(withJunk(30000))) / 1000));
  return withJunk(n);
}
const bareLength = (record) => summaryBody({ status: 'absent', sections: '' }, { record, sections: '', limit: 1e9 }).body.length;
const rejectedState = (lastReason) => addRound(emptyState({ repo: 'o/r', pr: 123, branch: 'agent/x', risk: 'low', lightLane: false, maxRounds: 3 }), {
  n: 1, fromHead: 'f', toHead: 't', contentHashAtToHead: 'h', items: Array.from({ length: 60 }, (_, i) => ({
    id: `R1-B${i + 1}`, round: 1, bucket: 'BLOCKING', category: 'logic', title: `finding ${i + 1}`, file: 'src/a.js', line: 10, detail: 'd', codexReasoning: 'c', testable: false, fingerprint: `fp-${i}`,
    judge: null, test: { status: 'none', evidence: '' }, arbiter: null, final: { decision: 'REJECT', by: 'judge', needsHuman: false, reason: i === 59 && lastReason !== undefined ? lastReason : `not a bug ${'x'.repeat(100)}` }, implemented: false, followupIssue: null,
  })),
});

test('writeRunRecord: sections given as a function of the room shrink the lists to fit beside a ~58,000-character record (#1202)', () => {
  const record = bigRecord(58000);
  const recordLength = bareLength(record);
  assert.ok(recordLength > 57500 && recordLength < 58500, `status block + record take about 58,000 characters (${recordLength})`);
  const state = rejectedState();
  const opts = { outcome: 'merged', built: 'x' };
  const list = summarySections(state, opts).split('### Rejected ideas')[1].split('### Outcome')[0];
  assert.ok(list.length > 7500 && list.length < 9500, `the list is about 8,000 characters and passes its own cap (${list.length})`);
  // pre-rendered, as \`P summary\` did before: over the limit
  assert.throws(() => writeRunRecord(memoryGh(), PR, { record, sections: summarySections(state, opts), host: 'pc-1', now: NOW }), (err) => err.code === 'record-unwritable');
  const gh = memoryGh();
  writeRunRecord(gh, PR, { record, sections: () => (room) => summarySections(state, { ...opts, room }), host: 'pc-1', now: NOW });
  assert.ok(mineBody(gh).length <= 65000, `posted ${mineBody(gh).length} chars`);
  assert.match(mineBody(gh).split('### Rejected ideas')[1].split('### Outcome')[0], /(left out|shortened), to fit GitHub's comment size limit/);
});

// Failure caught (#1202 review, R1-F1): the fitted summary filled the comment to the limit, so the next record-only write (a checkpoint, or `P merge` setting inFlight / mergeSha / proofs, each adding a
// history entry and a heartbeat) pushed the body over 65,000: record-unwritable, and a merge that must store proofs was refused (R2-B1: 20 proofs of 64-character steps, the most a config may name, outgrew a flat reserve of 2,000).
test('summary fitted beside a ~58,000-character record leaves room for the next record-only update (#1202)', () => {
  const record = bigRecord(58000);
  const state = rejectedState();
  const gh = memoryGh();
  writeRunRecord(gh, PR, { record, sections: () => (room) => summarySections(state, { outcome: 'merged', built: 'x', room }), host: 'pc-1', now: NOW });
  assert.equal(readSummaryComment(gh, PR).status, 'ok', 'the posted record decodes');
  const recorder = recorderFor(gh);
  // `P merge` first sets inFlight (and the merge step), then stores the proofs: the most a supported config allows is 20 steps of 64 characters (MAX_PROOFS / MAX_PROOF_STEP)
  const stepName = (i) => `${randomBytes(48).toString('base64').replace(/[+/=]/g, 'x').slice(0, 60)}-${String(i).padStart(3, '0')}`;
  const proofs = Array.from({ length: 20 }, (_, i) => ({ step: stepName(i), source: 'ci', run: { id: 1234567890 + i * 7, attempt: 1 + (i % 3), jobId: 9876543210 + i * 13, workflow: 'ci.yml', job: `e2e-${i}`, url: `https://github.com/acme/widgets/actions/runs/${1234567890 + i * 7}/job/${9876543210 + i * 13}` } }));
  assert.ok(proofs.every((p) => p.step.length === 64));
  assert.notEqual(recorder.update({ step: 'merge', mergeSha: 'a1b2c3d4'.repeat(5), inFlight: { kind: 'merge', host: 'pc-1', startedAt: '2026-11-13T09:00:00.000Z', maxMinutes: 30 } }), null, recorder.warnings.join('; '));
  const updated = recorder.update({ proofs });
  assert.notEqual(updated, null, recorder.warnings.join('; '));
  assert.ok(mineBody(gh).length <= 65000, `posted ${mineBody(gh).length} chars`);
});

// Failure caught (#1202 review, R3-B1): the reserve is a fixed number, but a proof keeps a workflow / job of up to 200 characters and config caps neither, so 20 proofs with long distinct names outgrew it.
// The record-only write that stores them then went over the limit only because of the KEPT lists and was refused, so `P merge` stopped. It now writes with the kept lists replaced by a one-line note.
test('a record-only write that only the kept lists push over the limit replaces just the list bodies with a note, keeps the rest, and warns (#1202 R3-B1, R4-B1, R4-F1)', () => {
  const record = bigRecord(49000);
  const state = rejectedState();
  const gh = memoryGh();
  const built = 'A distinctive hand-written paragraph that a later `P summary` would not bring back.';
  writeRunRecord(gh, PR, { record, sections: () => (room) => summarySections(state, { outcome: 'merged', built, room }), host: 'pc-1', now: NOW });
  assert.match(mineBody(gh), /not a bug/, 'the lists were written first');
  const recorder = recorderFor(gh);
  const word = (n) => randomBytes(Math.ceil(n * 0.75)).toString('base64').replace(/[+/=]/g, 'x').slice(0, n);
  const proofs = Array.from({ length: 20 }, (_, i) => ({
    step: `${word(60)}-${String(i).padStart(3, '0')}`, source: 'ci',
    run: { id: 1234567890 + i * 7, attempt: 1 + (i % 3), jobId: 9876543210 + i * 13, workflow: `.github/workflows/${word(175)}-${i}.yml`.slice(0, 200), job: word(200), url: `https://github.com/acme/widgets/actions/runs/${1234567890 + i * 7}/job/${9876543210 + i * 13}` },
  }));
  const updated = recorder.update({ proofs });
  assert.notEqual(updated, null, recorder.warnings.join('; '));
  const after = readSummaryComment(gh, PR);
  assert.equal(after.status, 'ok');
  assert.equal(after.record.proofs.length, 20, 'the record is complete');
  assert.ok(mineBody(gh).length <= 65000, `posted ${mineBody(gh).length} chars`);
  assert.doesNotMatch(mineBody(gh), /not a bug/, 'the kept list was replaced');
  assert.match(sectionsOf(mineBody(gh)), /### Rejected ideas\n\n_\(Lists removed to make room for the run record; the next `P summary` re-renders them/);
  assert.match(mineBody(gh), /### What was built\n\nA distinctive hand-written paragraph/, 'the --built text survives');
  assert.match(mineBody(gh), /### Outcome\n\n\*\*merged\*\*/, 'the outcome survives');
  assert.ok(recorder.warnings.some((w) => /lists of the summary comment were replaced/.test(w)), recorder.warnings.join('; '));
});

// Failure caught (#1202 review, R4-B2): a record that fits with empty sections but not beside the ~100-character note was still refused, so `P merge` stopped. Scanning record sizes up to the limit,
// every write whose record fits must succeed, and the sizes where even the note does not fit must end with the summary removed and a warning.
test('a record-only write whose record fits only with empty sections writes them empty and warns, never refuses (#1202 R4-B2)', () => {
  const state = rejectedState();
  let emptied = 0;
  for (let target = 64880; target <= 65000; target += 2) {
    const gh = memoryGh();
    writeRunRecord(gh, PR, { record: plain(), sections: () => (room) => summarySections(state, { outcome: 'merged', built: 'x', room: Math.min(room, 3000) }), host: 'pc-1', now: NOW });
    const big = bigRecord(target);
    if (bareLength(big) > 64980) continue; // the record alone (plus the heartbeat and history entry this write adds) would not fit: the refusal stands
    const { warnings } = writeRunRecord(gh, PR, { record: big, host: 'pc-1', now: NOW });
    assert.ok(mineBody(gh).length <= 65000, `target ${target}: posted ${mineBody(gh).length} chars`);
    if (warnings.some((w) => /was removed to make room/.test(w))) { emptied += 1; assert.equal(sectionsOf(mineBody(gh)), ''); }
  }
  assert.ok(emptied > 0, 'some record size leaves room for the record but not for the note');
});

// Failure caught (#1202 review, R5-B1): the list replacement matched every "### Rejected ideas" heading, so one the author typed inside the --built text lost its prose (which no later `P summary` brings back) to the note.
// R5-B2: a body shorter than the note (the 6-character `_None_`) was swapped for the note too, so tier 1 came out larger than needed and the write fell through to dropping the whole summary.
test('tier 1 replaces only the generated list sections, and only bodies longer than the note (#1202 R5-B1 R5-B2)', () => {
  const state = rejectedState();
  const built = 'Intro.\n\n### Rejected ideas\n\nWe kept the old API for compatibility.';
  let kept = 0;
  for (let target = 64600; target <= 64900; target += 2) {
    const gh = memoryGh();
    writeRunRecord(gh, PR, { record: plain(), sections: () => (room) => summarySections(state, { outcome: 'merged', built, room: Math.min(room, 3000) }), host: 'pc-1', now: NOW });
    const big = bigRecord(target);
    if (bareLength(big) > 64980) continue;
    const { warnings } = writeRunRecord(gh, PR, { record: big, host: 'pc-1', now: NOW });
    if (!warnings.some((w) => /lists of the summary comment were replaced/.test(w))) continue;
    kept += 1;
    assert.match(mineBody(gh), /### Rejected ideas\n\nWe kept the old API for compatibility\./, 'the author text under a list heading survives');
    assert.match(mineBody(gh), /### Suggestions implemented\n\n_None_\n/, 'a body shorter than the note stays');
    assert.doesNotMatch(mineBody(gh), /not a bug/, 'the generated Rejected ideas list was replaced');
  }
  assert.ok(kept > 0, 'some record size is fitted by replacing the lists only');
});

// Failure caught (#1244): a rejected finding whose reason quotes the heading put the tier-1 lookup inside that reason (it sits after the real heading), so the list bodies were not replaced,
// tier 1 did not fit and the write fell to the whole-summary tier, deleting `--built` prose that would have fit.
test('tier 1 finds the real "### Suggestions implemented" heading when a rejected reason quotes it (#1244)', () => {
  const state = rejectedState('Keep the ### Suggestions implemented section');
  const built = 'A distinctive hand-written paragraph that a later `P summary` would not bring back.';
  let kept = 0;
  for (let target = 64600; target <= 64900; target += 2) {
    const gh = memoryGh();
    writeRunRecord(gh, PR, { record: plain(), sections: () => (room) => summarySections(state, { outcome: 'merged', built, room: Math.min(room, 3000) }), host: 'pc-1', now: NOW });
    assert.match(mineBody(gh), /Keep the ### Suggestions implemented section/, 'the reason is in the first write');
    const big = bigRecord(target);
    if (bareLength(big) > 64980) continue;
    const { warnings } = writeRunRecord(gh, PR, { record: big, host: 'pc-1', now: NOW });
    if (!warnings.some((w) => /lists of the summary comment were replaced/.test(w))) continue;
    kept += 1;
    assert.match(mineBody(gh), /### What was built\n\nA distinctive hand-written paragraph/, 'the --built text survives');
    assert.doesNotMatch(mineBody(gh), /not a bug/, 'the generated lists were replaced');
  }
  assert.ok(kept > 0, 'some record size is fitted by replacing the lists only');
});
// Failure caught (R1-B1 of #1244): after an author removes Outliers and What was built, the kept sections start with the heading at offset 0; a lookup that needs a preceding newline skipped tier 1
// and the write fell to the whole-summary tier, deleting the Outcome.
test('tier 1 still replaces the lists when the kept sections start with the "### Suggestions implemented" heading (#1244)', () => {
  const state = rejectedState();
  let kept = 0;
  for (let target = 64600; target <= 64900; target += 2) {
    const gh = memoryGh();
    const trimmed = (room) => {
      const all = summarySections(state, { outcome: 'merged', built: 'x', room: Math.min(room, 3000) });
      return all.slice(all.indexOf('### Suggestions implemented'));
    };
    writeRunRecord(gh, PR, { record: plain(), sections: () => trimmed, host: 'pc-1', now: NOW });
    assert.match(sectionsOf(mineBody(gh)), /^### Suggestions implemented/, 'the first write starts with the heading');
    const big = bigRecord(target);
    if (bareLength(big) > 64980) continue;
    const { warnings } = writeRunRecord(gh, PR, { record: big, host: 'pc-1', now: NOW });
    if (!warnings.some((w) => /lists of the summary comment were replaced/.test(w))) continue;
    kept += 1;
    assert.match(mineBody(gh), /### Outcome\n\n\*\*merged\*\*/, 'the Outcome survives');
    assert.doesNotMatch(mineBody(gh), /not a bug/, 'the generated lists were replaced');
  }
  assert.ok(kept > 0, 'some record size is fitted by replacing the lists only');
});
// Failure caught (#1245): tiers 2 and 3 replaced the kept summary with a note or nothing, which erased the generated ready-PR push line `P summary` writes last and reads back from the end of the sections:
// a later check that found fewer heads (or none) lost the heads this one had recorded.
test('the record-only fallback keeps a valid ready-PR push line as the last line in the note and line-only tiers (#1245)', () => {
  const state = rejectedState();
  const ciNote = readyLine(['0123456789ab', 'fedcba987654']);
  const built = 'Hand-written paragraph. '.repeat(25);
  const seen = { note: 0, lineOnly: 0, empty: 0 };
  for (let target = 64300; target <= 65000; target += 2) {
    const gh = memoryGh();
    writeRunRecord(gh, PR, { record: plain(), sections: () => (room) => summarySections(state, { outcome: 'merged', built, ciNote, room: Math.min(room, 3000) }), host: 'pc-1', now: NOW });
    assert.equal(carriedLine(sectionsOf(mineBody(gh))), ciNote, 'the first write ends with the line');
    const big = bigRecord(target);
    if (bareLength(big) > 64980) continue;
    const { warnings } = writeRunRecord(gh, PR, { record: big, host: 'pc-1', now: NOW });
    const sections = sectionsOf(mineBody(gh));
    if (warnings.some((w) => /replaced by a note \(its push line was kept\)/.test(w))) {
      seen.note += 1;
      assert.match(sections, /^_\(Summary removed to make room/);
      assert.ok(sections.endsWith(`\n\n${ciNote}`), 'the note is followed by a blank line and the push line');
    } else if (warnings.some((w) => /removed, except its push line/.test(w))) {
      seen.lineOnly += 1;
      assert.equal(sections, ciNote);
    } else if (warnings.some((w) => /was removed to make room/.test(w))) {
      seen.empty += 1;
      assert.equal(sections, '');
    } else continue;
    if (sections !== '') assert.equal(carriedLine(sections), ciNote, 'a later `P summary` reads the line back');
  }
  assert.ok(seen.note > 0 && seen.lineOnly > 0 && seen.empty > 0, JSON.stringify(seen));
});
