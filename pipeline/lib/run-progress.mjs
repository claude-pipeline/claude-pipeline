// Writing the run record from the commands that own a stretch of the run (checkpoint, merge, update-branch). The record
// is display + routing hints (the one thing the merge gate reads from it is "resumed", below): a failure to read or write it is a WARNING the caller reports in its
// own JSON, and must never change what the command decides.
// One thing the run carries for the merge gate: "resumed" (a run taken over from an earlier session needs the owner's word, and an unreadable
// record needs it too). The DURABLE evidence is the append-only `run-resumed` event (run-events.mjs: its own never-edited comment, which no record
// write can erase); `record.resumed` is a convenience copy of it. The record is one editable comment and GitHub has no conditional edit, so a
// read-then-write here is NOT atomic: re-reading right before the write (writeRunRecord) only narrows the window in which a concurrent writer's
// mark could be overwritten, and the merge gate reads the events too (resumedRunState). A record from a newer CLI that the re-read sees is refused, not overwritten.
import { hostname } from 'node:os';
import { adoptRecord, applyCheckpoint, emptyRecord, encodeRecord } from './run-record.mjs';
import { parseEvent, postEvent, readResumedEvidence } from './run-events.mjs';
import { GITHUB_MAX_BODY, readSummaryComment, summaryBody, writeSummaryComment } from './summary-comment.mjs';

// (`id`, the PR's node id, is LAST so a scripted gh that matches the field list as a prefix still matches: it is what cost bookings are bound to)
// The warning prCost (cost-booking.mjs) gives when the run record's cost section no longer matches what the first booking froze; defined here so the writer can test for it without importing cost-booking.
export const DRIFT = 'the run record\'s cost changed after the first booking (an older CLI booked here?): that spend is not in this total';
export const VIEW_FIELDS = Object.freeze(['headRefOid', 'headRefName', 'baseRefName', 'id']);

// The record to build on: the one in the summary comment when it is readable and belongs to this PR, else a fresh one
// (with a warning when a record existed but was not usable). `existing` is a readSummaryComment result.
// A record whose ONLY mismatch is the repo (a rename / transfer) is kept whole, bound to the live slug, with a warning (adoptRecord, #641).
// A record bound to another branch / PR is replaced, but keeps its `resumed` mark.
// An INVALID record may have been a resumed one, so its replacement is stamped `resumed` {at, host, head} (head: the PR head the caller
// knows, else ''): `P merge` keeps asking for the owner's word. An UNSUPPORTED record (a newer CLI wrote it) is not replaced: this throws.
export function baseRecordFor(existing, { repo, pr, branch, baseRef, step = 'build', host = hostname(), now = Date.now(), head = '', repoName }) {
  const warnings = [];
  let resumed;
  if (existing.status === 'unsupported') throw new Error(UNSUPPORTED);
  if (existing.status === 'ok') {
    const adopted = adoptRecord(existing.record, { repo, pr, branch, repoName });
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
// A stored stamp reduced to {at, host, head} strings (as applyCheckpoint does), or null when it is not a plain object.
// Only string fields are copied (decode does not check the shape: an object with a null toString would throw in String()); anything else becomes ''.
const cleanStamp = (r) => {
  if (r === null || typeof r !== 'object' || Array.isArray(r)) return null;
  const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  return { at: text(r.at, 64), host: text(r.host, 200), head: text(r.head, 200) };
};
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
//  - `firstRead`: the caller's OWN earlier read of the comment (`P summary`, `P comment --kind summary`, `P checkpoint`): when it was invalid the record is stamped here exactly as
//    baseRecordFor would have, and a `resumed` mark it carried is restored when the re-read lost it, so a stale writer that PATCHed an ordinary record in between does not
//    leave the run unmarked and without an event.
//  - a stored record that decodes but cannot be written back (too big, or too deep to serialise) is replaced like an invalid one, only when that record alone is the cause (#1035; see the catch below).
// The fresh read also supplies the kept sections. `record` may be a function of that fresh read, returning the record to write: the recorder builds its record
// there, on the comment as it is NOW, so a booking that landed since the caller's first look is kept, not erased.
// `retry`: a rate limit is waited out (the comment, summary and checkpoint commands opt in; the run recorder never does, so merge, update-branch and cost never sleep).
// The retry re-runs the WHOLE attempt below (fresh read -> build -> resumed stamp -> event -> write) inside one gh.retrying(): a body built before a wait of up to a
// minute would erase whatever another writer put on the comment meanwhile (#276). Only three facts are carried from one attempt to the next: (1) the run-resumed event
// (posted, or its POST attempted and threw: it is append-only, so a re-run must not post it twice; after a thrown POST the next attempt looks for the viewer's event with that id
// first, as GitHub may have stored it and still answered with the rate limit); (2) that an attempt read an unreadable record and so needed the resumed stamp (when its event post is
// rate limited the next attempt may read an ordinary record, and must still stamp and post, as for an invalid `firstRead`); (3) the record the last attempt SENT when its write threw
// (the same ambiguity: when the fresh read already holds exactly that record the write landed, and the retry returns it instead of building it again, which would add a second
// heartbeat and history entry). A gh without `retrying` (a test fake) runs the attempt once.
export function writeRunRecord(gh, pr, { record, sections, host = hostname(), now = Date.now(), skipResumedEvent = false, firstRead = null, retry = false, prNode }) {
  let eventPosted = false;
  let stampNeeded = false;
  let eventTried = false;
  let sent = null;
  const attempt = () => writeRunRecordOnce(gh, pr, { record, sections, host, now, skipResumedEvent, firstRead, prNode }, {
    eventAlreadyPosted: () => eventPosted, markEventPosted: () => { eventPosted = true; },
    stampWasNeeded: () => stampNeeded, markStampNeeded: () => { stampNeeded = true; },
    eventWasTried: () => eventTried, markEventTried: () => { eventTried = true; },
    sentRecord: () => sent, markSent: (r) => { sent = r; },
  });
  return retry && typeof gh.retrying === 'function' ? gh.retrying(attempt) : attempt();
}

// One read -> build -> write attempt of writeRunRecord. `event` is the only state that outlives an attempt (see the three facts above). The write inside never retries on its own.
function writeRunRecordOnce(gh, pr, { record, sections, host, now, skipResumedEvent, firstRead, prNode }, event) {
  const fresh = readSummaryComment(gh, pr, { prNode });
  if (fresh.status === 'unsupported') throw new Error(UNSUPPORTED);
  // an earlier attempt's write threw but may have landed: the fresh record is exactly what it sent, so the write is done
  if (event.sentRecord() && fresh.status === 'ok' && encodeRecord(fresh.record) === encodeRecord(event.sentRecord())) {
    return { id: fresh.id, url: fresh.url, action: 'updated', record: event.sentRecord(), cost: fresh.cost, warnings: [], fresh };
  }
  let out = typeof record === 'function' ? record(fresh) : record;
  const warnings = [];
  if (!out.resumed) {
    if (fresh.status === 'ok' && fresh.record.resumed) out = { ...out, resumed: fresh.record.resumed };
    else if (fresh.status === 'invalid' || firstRead?.status === 'invalid' || event.stampWasNeeded()) {
      event.markStampNeeded();
      out = { ...out, resumed: stampResumed({ host, now, head: out.head }) };
      warnings.push(RESUMED_UNREADABLE); // the callers that build their record without baseRecordFor (P summary, P comment --kind summary) report it (#407)
    } else if (firstRead?.status === 'ok' && firstRead.record?.resumed) {
      // the caller's first read carried the mark and a stale writer replaced it with an unmarked record before this re-read: restore it (the event below is posted for it)
      out = { ...out, resumed: cleanStamp(firstRead.record.resumed) ?? stampResumed({ host, now, head: out.head }) };
    }
  }
  const postEventFor = (r) => {
    if (r.resumed && !skipResumedEvent && !event.eventAlreadyPosted() && !(fresh.status === 'ok' && fresh.record.resumed)) {
      const id = resumedEventId(pr, r.resumed);
      const me = event.eventWasTried() ? gh.viewer() : null;
      const stored = me !== null && gh.listComments(pr).some((c) => c.user?.login === me && parseEvent(c.body)?.kind === 'run-resumed' && parseEvent(c.body).id === id);
      if (!stored) {
        event.markEventTried();
        postResumedEvent(gh, pr, r.resumed);
      }
      event.markEventPosted();
    }
  };
  postEventFor(out);
  try {
    event.markSent(out);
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
    // Only a stored record can be replaced: with no stored record (absent / legacy) or an unreadable one the caller's own input is what does not fit (a first checkpoint with huge
    // tasks), and a replacement would drop that input and still report success, so the error goes up.
    if (fresh.status !== 'ok') throw err;
    // `out` includes the caller's own patch (and every write also adds a heartbeat and a history entry): a stored record whose own body, as stored, still fits is healthy and
    // only tips over with that growth (a large --detail, --request-file, tasks), so it stays and the error goes up: a loud failure, not the loss of its tasks, cost and history.
    // Only a stored record that is unwritable even as stored (or cannot be serialised) is replaced. It is probed twice, with the live booking cost as the writer shows it and without it
    // (the spread leaves out that non-enumerable getter, so the record's own cost section is shown): the record is the cause only when it is over the limit BOTH ways, so neither a
    // booking list that grew nor a cost display that shrank can make a healthy one look unwritable.
    let storedIsCause = true; // a record that cannot even be cloned or serialised counts as the cause
    for (const shown of [fresh, { ...fresh }]) {
      try {
        summaryBody(shown, { record: fresh.record, sections: '', limit: GITHUB_MAX_BODY });
        storedIsCause = false;
        break;
      } catch { /* the stored record cannot take a write of its own this way */ }
    }
    if (!storedIsCause) throw err;
    // A record that decodes but cannot be written back would fail every later write too (#1035): replace it exactly as an invalid one, a fresh record stamped resumed
    // (fail closed), the event posted first. A function `record` is built again on an invalid read, so the caller's own patch is kept; a ready-made record keeps only
    // its printed fields. The stored `resumed` stamp is reduced to {at, host, head} (decode does not check its shape: junk inside it would make the replacement unwritable too),
    // and the stored cost section is carried whole (a legacy cost the first booking has not frozen yet must not vanish). The replacement is checked against the limit BEFORE the event
    // is posted (the event is append-only): still too big with the fresh one (huge sections) throws with nothing posted, no second fallback.
    const base = typeof record === 'function'
      ? record({ status: 'invalid' })
      : { ...emptyRecord(out), ...Object.fromEntries(['step', 'outcome', 'next', 'detail', 'head'].filter((k) => k in out).map((k) => [k, out[k]])) };
    const stamp = cleanStamp(out.resumed) ?? cleanStamp(base.resumed) ?? stampResumed({ host, now, head: base.head }); // a stored `resumed: false` must not defeat the stamp
    let replacement = { ...base, resumed: stamp };
    // The stored cost section is carried whole: it is the only copy of a legacy spend the first booking has not frozen yet. When it does not fit, the replacement is refused below (nothing written, no event), never shrunk.
    // Once a first booking exists (bookings mode) prCost rebuilds the total from that booking's frozen base plus the later bookings and the record's own section only feeds the old-CLI drift warning,
    // so there the replacement is checked again without the section and written that way (R4-B1), but only while the section still matches that frozen base: a drifted one (prCost warns
    // that the record's cost changed after the first booking) is the only copy of what an older CLI booked and keeps the strict rule (R5-B1), as do a legacy or unavailable spend.
    const carried = base.cost === undefined && fresh.record.cost !== undefined ? { ...replacement, cost: fresh.record.cost } : null;
    if (carried) {
      try {
        summaryBody(fresh, { record: carried, sections });
        replacement = carried;
      } catch (tooBig) {
        if (tooBig?.code !== 'record-unwritable' || fresh.cost?.mode !== 'bookings' || (fresh.cost.warnings ?? []).includes(DRIFT)) throw tooBig;
      }
    }
    summaryBody(fresh, { record: replacement, sections });
    postEventFor(replacement);
    warnings.push(RESUMED_UNREADABLE);
    event.markSent(replacement);
    return { ...writeSummaryComment(gh, pr, { record: replacement, sections, existing: fresh }), warnings, fresh };
  }
}

// The append-only evidence that this run was resumed: one new comment, never edited. Throws when it cannot be posted. The event id is built from
// the head text, which is not shape-checked on decode, so it is reduced to the id alphabet: a malformed head can never block the post.
const resumedEventId = (pr, { at, head }) => `pr${pr}-${String(head ?? '').replace(/[^A-Za-z0-9]/g, '').slice(0, 12) || 'unknown'}-${Date.parse(at) || 0}`;
export const postResumedEvent = (gh, pr, { at, host, head }) => postEvent(
  gh, pr, 'run-resumed', resumedEventId(pr, { at, head }),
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
          const base = baseRecordFor(fresh, { repo, pr, branch: view.headRefName, baseRef: view.baseRefName, step: initialStep, host, now: now(), head: view.headRefOid, repoName: (old) => gh.apiText(`repos/${old}`, '.full_name') });
          base.warnings.forEach(warn);
          previous = base.record;
          return applyCheckpoint(base.record, patch, { host, now: now() });
        };
        const posted = writeRunRecord(gh, pr, { record: build, host, now: now(), prNode: view.id });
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
