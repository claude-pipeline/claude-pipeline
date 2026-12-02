// Writing the run record from the commands that own a stretch of the run (checkpoint, merge, update-branch). The record
// is display + routing hints (the one thing the merge gate reads from it is "resumed", below): a failure to read or write it is a WARNING the caller reports in its
// own JSON, and must never change what the command decides.
// One thing the run carries for the merge gate: "resumed" (a run taken over from an earlier session needs the owner's word, and an unreadable
// record needs it too). The DURABLE evidence is the append-only `run-resumed` event (run-events.mjs: its own never-edited comment, which no record
// write can erase); `record.resumed` is a convenience copy of it. The record is one editable comment and GitHub has no conditional edit, so a
// read-then-write here is NOT atomic: re-reading right before the write (writeRunRecord) only narrows the window in which a concurrent writer's
// mark could be overwritten, and the merge gate reads the events too (resumedRunState). A record from a newer CLI that the re-read sees is refused, not overwritten.
import { hostname } from 'node:os';
import { adoptRecord, applyCheckpoint, emptyRecord } from './run-record.mjs';
import { postEvent, readResumedEvidence } from './run-events.mjs';
import { readSummaryComment, summaryBody, writeSummaryComment } from './summary-comment.mjs';

export const VIEW_FIELDS = Object.freeze(['headRefOid', 'headRefName', 'baseRefName']);

// The record to build on: the one in the summary comment when it is readable and belongs to this PR, else a fresh one
// (with a warning when a record existed but was not usable). `existing` is a readSummaryComment result.
// A record whose ONLY mismatch is the repo (a rename / transfer) is kept whole, bound to the live slug, with a warning (adoptRecord, #641).
// A record bound to another branch / PR is replaced, but keeps its `resumed` mark.
// An INVALID record may have been a resumed one, so its replacement is stamped `resumed` {at, host, head} (head: the PR head the caller
// knows, else ''): `P merge` keeps asking for the owner's word. An UNSUPPORTED record (a newer CLI wrote it) is not replaced: this throws.
export function baseRecordFor(existing, { repo, pr, branch, baseRef, step = 'build', host = hostname(), now = Date.now(), head = '' }) {
  const warnings = [];
  let resumed;
  if (existing.status === 'unsupported') throw new Error(UNSUPPORTED);
  if (existing.status === 'ok') {
    const adopted = adoptRecord(existing.record, { repo, pr, branch });
    if (adopted.record) return adopted;
    warnings.push(...adopted.warnings);
    // (it is still THIS PR's summary comment, the one the merge gate reads: a branch rename must not clear a resumed mark)
    if (existing.record.resumed) resumed = existing.record.resumed;
  } else if (existing.status === 'invalid') {
    resumed = stampResumed({ host, now, head });
    warnings.push(RESUMED_UNREADABLE);
  }
  return { record: { ...emptyRecord({ repo, pr, branch, baseRef }), step, ...(resumed ? { resumed } : {}) }, warnings };
}

export const RESUMED_UNREADABLE = "the existing run record could not be read; started a new one, marked resumed (the merge then needs the owner's word)";
const UNSUPPORTED = 'the summary comment carries a run record from a newer pipeline version: update the pipeline CLI first';
const stampResumed = ({ host, now, head }) => ({ at: new Date(now).toISOString(), host: String(host ?? ''), head: String(head ?? '') });

// The ONE guarded writer of a run record (the recorder, `P checkpoint`, `P summary` and `P comment --kind summary` all use it). It
// re-reads the summary comment right before writing, because the record the caller built may rest on an older read. This narrows the window,
// it is not atomic (the PATCH below is unconditional): the durable evidence of a resumed run is the `run-resumed` event, not this copy.
//  - a record from a newer CLI appeared meanwhile (and this re-read sees it): refuse (throws) instead of overwriting it;
//  - the fresh record is ok and `resumed` and `record` lacks the mark: carry it over. Bound to this PR or not: the comment IS this PR's summary,
//    the one the merge gate reads, so a repo / branch rename must not clear the mark;
//  - the fresh record is unreadable (invalid): mark the replacement resumed (fail closed, same as baseRecordFor);
//  - the event is keyed on what THIS write does, not on the re-read status: whenever the record about to be written carries a `resumed` stamp that the
//    fresh record does not carry (stamped here, or by baseRecordFor on an earlier read that a stale writer has since replaced), the run-resumed event is
//    posted FIRST and REQUIRED: a failed post throws, nothing is written, the comment stays as it was (an invalid one stays invalid, which the gate reads as
//    unchecked) and the next write retries. `skipResumedEvent`: the caller posted it already. Residual, not closable here: a writer whose read PREDATES
//    the corruption can still PATCH an unmarked record over an invalid one (GitHub has no conditional edit).
//  - `firstRead`: the caller's OWN earlier read of the comment, for a caller that builds its record without baseRecordFor (`P summary`, `P comment --kind summary`):
//    when it was invalid the record is stamped here exactly as baseRecordFor would have, so a stale writer that PATCHed an ordinary record in between does not
//    leave the run unmarked and without an event.
// The fresh read also supplies the kept sections. `record` may be a function of that fresh read, returning the record to write: the recorder builds its record
// there, on the comment as it is NOW, so a booking that landed since the caller's first look is kept, not erased.
// `retry`: the WHOLE read-build-write waits out a rate limit (the comment, summary and checkpoint commands opt in; the run recorder never does, so merge,
// update-branch and cost never sleep). A retried attempt starts again at the read, so a `record` function is built on the comment as it is after the wait, and the
// kept sections and resumed mark come from that read (#276); a ready-made `record` object is re-sent as it is. The run-resumed event is posted once, not once per attempt.
export function writeRunRecord(gh, pr, { record, sections, host = hostname(), now = Date.now(), skipResumedEvent = false, firstRead = null, retry = false }) {
  const posted = { event: false, pending: null, invalid: false }; // outlives the attempts: the event is not idempotent, and an attempt's requirement to post it must not be forgotten
  const attempt = () => writeOnce(gh, pr, { record, sections, host, now, skipResumedEvent, firstRead, posted });
  return retry && typeof gh.retrying === 'function' ? gh.retrying(attempt) : attempt();
}

function writeOnce(gh, pr, { record, sections, host, now, skipResumedEvent, firstRead, posted }) {
  const fresh = readSummaryComment(gh, pr);
  if (fresh.status === 'unsupported') throw new Error(UNSUPPORTED);
  if (fresh.status === 'ok' && fresh.record.resumed) posted.pending = fresh.record.resumed; // saved BEFORE the builder runs: a builder that throws (a rate-limited look of its own) must not lose a mark this read saw
  if (fresh.status === 'invalid') posted.invalid = true; // likewise: a builder that throws before baseRecordFor stamps must not lose that this call saw an unreadable record
  let out = typeof record === 'function' ? record(fresh) : record;
  const warnings = [];
  if (!out.resumed) {
    if (fresh.status === 'ok' && fresh.record.resumed) out = { ...out, resumed: fresh.record.resumed };
    else if (posted.pending) { // an earlier attempt of this call held the stamp (owed or posted its event, or took it from its fresh read): it outlives a stale writer's ordinary record until a write succeeds
      out = { ...out, resumed: posted.pending };
      if (fresh.status === 'invalid' || firstRead?.status === 'invalid') warnings.push(RESUMED_UNREADABLE); // a carried stamp is silent: only an invalid read is "unreadable"
    } else if (firstRead?.status === 'ok' && firstRead.record.resumed) out = { ...out, resumed: firstRead.record.resumed }; // the caller's own read held the mark; a stale writer has since restored a record without it
    else if (posted.invalid || firstRead?.status === 'invalid') { // (posted.invalid covers this attempt's own fresh read too)
      out = { ...out, resumed: stampResumed({ host, now, head: out.head }) };
      warnings.push(RESUMED_UNREADABLE); // the callers that build their record without baseRecordFor (P summary, P comment --kind summary) report it (#407)
    }
  }
  if (out.resumed) posted.pending = out.resumed; // `out` is final: whatever mark it carries (fresh read, caller's build, stamp) rides every later attempt, whether or not this call posts the event
  const postEventFor = (record) => {
    if (record.resumed && !skipResumedEvent && !posted.event && !(fresh.status === 'ok' && fresh.record.resumed)) {
      posted.pending = record.resumed; // remembered BEFORE the post (which may be rate limited and retried) and kept until the write succeeds
      postResumedEvent(gh, pr, record.resumed);
      posted.event = true; // (posted.pending keeps the stamp: a rate-limited write after this post is retried and must still carry it)
    }
  };
  postEventFor(out);
  try {
    return { ...writeSummaryComment(gh, pr, { record: out, sections, existing: fresh }), warnings, fresh };
  } catch (err) {
    if (err?.code !== 'record-unwritable') throw err;
    // The fallback is only for a record that is the cause: it is still unwritable with the sections taken away (too big, or too deep to serialise). When the SECTIONS
    // are what is too big (a large --built, or large kept sections) the healthy record stays and the error goes up.
    let recordIsCause = false;
    try {
      summaryBody(fresh, { record: out, sections: '' });
    } catch (probe) {
      recordIsCause = probe?.code === 'record-unwritable';
    }
    if (!recordIsCause) throw err;
    // `out` includes the caller's own patch (and every write also adds a heartbeat and a history entry): a stored record whose own body, as stored, still fits is healthy and
    // only tips over with that growth (a large --detail, --request-file, tasks), so it stays and the error goes up: a loud failure, not the loss of its tasks, cost and history.
    // Only a stored record that is unwritable even as stored (or cannot be serialised) is replaced.
    if (fresh.status === 'ok') {
      let storedIsCause = true; // a record that cannot even be cloned or serialised counts as the cause
      try {
        summaryBody(fresh, { record: fresh.record, sections: '' });
        storedIsCause = false;
      } catch { /* the stored record cannot take a write of its own */ }
      if (!storedIsCause) throw err;
    }
    // A record that decodes but cannot be written back would fail every later write too: replace it exactly as an invalid one, a fresh record stamped resumed
    // (fail closed), the event posted first. A function `record` is built again on an invalid read, so the caller's own patch is kept; a ready-made record keeps only
    // its printed fields. The replacement is checked against the limit BEFORE the event is posted (the event is append-only): still too big with the fresh one
    // (huge sections) throws with nothing posted, no second fallback.
    const base = typeof record === 'function'
      ? record({ status: 'invalid' })
      : { ...emptyRecord(out), ...Object.fromEntries(['step', 'outcome', 'next', 'detail', 'head'].filter((k) => k in out).map((k) => [k, out[k]])) };
    const replacement = { ...base, resumed: out.resumed || base.resumed || stampResumed({ host, now, head: base.head }) }; // truthiness: a stored `resumed: false` must not defeat the stamp
    summaryBody(fresh, { record: replacement, sections });
    postEventFor(replacement);
    warnings.push(RESUMED_UNREADABLE);
    return { ...writeSummaryComment(gh, pr, { record: replacement, sections, existing: fresh }), warnings, fresh };
  }
}

// The append-only evidence that this run was resumed: one new comment, never edited. Throws when it cannot be posted. The event id is built from
// the head text, which is not shape-checked on decode, so it is reduced to the id alphabet: a malformed head can never block the post.
export const postResumedEvent = (gh, pr, { at, host, head }) => postEvent(
  gh, pr, 'run-resumed', `pr${pr}-${String(head ?? '').replace(/[^A-Za-z0-9]/g, '').slice(0, 12) || 'unknown'}-${Date.parse(at) || 0}`,
  'This run was taken over from an earlier session: the owner must say "merge" for it.', { at, host, head },
);

// What the merge gate reads about "was this run resumed": { existing (the record read, or null), resumed, unchecked }.
// resumed: the record carries the mark OR a viewer-authored run-resumed event exists (any head; a resumed run stays resumed): the event survives a
// record overwritten by a writer that had not seen the mark. unchecked (a reason): the record or the events cannot be read, so the answer is
// unknown and the gate must fail CLOSED. No record (absent) or a legacy comment is an ordinary run.
export function resumedRunState(gh, pr) {
  let existing = null;
  let unchecked = null;
  try {
    existing = readSummaryComment(gh, pr);
    if (existing.status === 'invalid' || existing.status === 'unsupported') unchecked = `the run record is ${existing.status}`;
  } catch (err) {
    unchecked = `the run record could not be read (${String(err?.message ?? err).slice(0, 200)})`;
  }
  const events = readResumedEvidence(gh, pr);
  if (events.unreadable !== null) unchecked ??= events.unreadable;
  return { existing, resumed: (existing?.status === 'ok' && Boolean(existing.record.resumed)) || events.resumed, unchecked };
}

// One recorder per command run. update(patch) never throws: it returns the new record, or null with a warning.
// The record is built and the patch applied on the writer's fresh re-read (writeRunRecord), not on an earlier read: a booking that landed in between stays in the
// total, and `previous` (the record the patch was applied to) is exactly the base the new total grew from.
export function createRunRecorder({ gh, pr, host = hostname(), now = () => Date.now() }) {
  const warnings = [];
  const warn = (w) => { if (!warnings.includes(w)) warnings.push(w); };
  let view = null;
  let previous = null;
  return {
    warnings,
    host,
    // The record the last update() applied its patch to (before the patch); null until one ran. `P cost` diffs it against the new record to say what ITS call added.
    get previous() { return previous; },
    // `initialStep`: the step a brand-new record starts at (an existing record keeps its own unless the patch sets it).
    update(patch, { initialStep = 'build' } = {}) {
      try {
        view ??= gh.prView(pr, [...VIEW_FIELDS]);
        const repo = gh.repo().slug;
        const build = (fresh) => {
          const base = baseRecordFor(fresh, { repo, pr, branch: view.headRefName, baseRef: view.baseRefName, step: initialStep, host, now: now(), head: view.headRefOid });
          base.warnings.forEach(warn);
          previous = base.record;
          return applyCheckpoint(base.record, patch, { host, now: now() });
        };
        const posted = writeRunRecord(gh, pr, { record: build, host, now: now() });
        posted.warnings.forEach(warn);
        return posted.record;
      } catch (err) {
        warn(`run record not updated: ${String(err?.message ?? err).slice(0, 200)}`);
        return null;
      }
    },
  };
}

export const inFlightSince = (recorder, kind, maxMinutes, now = Date.now()) => ({
  kind, host: recorder.host, startedAt: new Date(now).toISOString(), maxMinutes,
});
