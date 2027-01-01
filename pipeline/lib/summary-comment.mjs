// The ONE writer of the PR's summary comment: marker + status block + summary sections + record marker.
// `P summary`, `P comment --kind summary` and `P checkpoint` all go through it, so whichever part the caller does not
// supply (the run record, or the summary sections) is kept from the comment already on the PR instead of being lost.
import { MARKERS } from './render.mjs';
import { prCost } from './cost-booking.mjs';
import { MAX_PROOFS, MAX_PROOF_STEP, STATUS_END, STATUS_START, decodeRecord, encodeRecord, renderStatusBlock } from './run-record.mjs';

// GitHub refuses a comment over 65,536 characters; a body over this is not posted (a margin for the count GitHub keeps).
const MAX_BODY = 65000;
// GitHub's real limit: a stored record that fits it was written by someone, so only one over THIS is proven unwritable (the margin above is for posting, not proof).
export const GITHUB_MAX_BODY = 65536;
// What a record-only write may add after the sections were fitted, worst case a config allows: MAX_PROOFS proofs, each a status line ("- <step> proof: GitHub run <id> attempt <n>": the step name + 45
// characters) and about 160 characters of the encoded record (measured ~100 with 64-character step names, plus margin), and 1,500 for the inFlight / mergeSha / history / heartbeat / cost lines (measured ~400).
const RECORD_GROWTH_RESERVE = MAX_PROOFS * (MAX_PROOF_STEP + 45 + 160) + 1500;
const RECORD_MARKER_ANY = /<!-- claude-pipeline:record:[A-Za-z0-9+/=]+ -->/g;

const unwritable = (message) => Object.assign(new Error(message), { code: 'record-unwritable' });

// What is left of a summary body once the marker, the status block and the record marker are cut out.
export function sectionsOf(body) {
  let rest = String(body).slice(MARKERS.summary.length).replace(RECORD_MARKER_ANY, '').trimStart();
  if (rest.startsWith(STATUS_START)) {
    const end = rest.indexOf(STATUS_END);
    if (end >= 0) rest = rest.slice(end + STATUS_END.length);
  }
  return rest.trim();
}

// The `prNode` every reader hands to `prCost`, read by the route the writer (cost-booking.mjs#postCostBooking) uses: the path names the repository, so GH_REPO (which `gh pr view` follows) has no say (#2017).
// The function reads until it has an id, then keeps it. undefined when the id cannot be read or the reply comes from another server than the repository's (GH_HOST). Never throws.
export function prNodeReader(gh, pr) {
  let node;
  return () => {
    if (node !== undefined) return node;
    try {
      const { slug, host } = gh.repo();
      const live = gh.api('GET', `repos/${slug}/pulls/${pr}`);
      const answered = /^https?:\/\/([^/]+)\//i.exec(String(live?.html_url ?? ''))?.[1];
      if (answered && host && answered.toLowerCase() === host.toLowerCase()) node = live.node_id;
    } catch { /* unreadable: no id */ }
    return node;
  };
}

// The newest summary comment the viewer wrote that STARTS with the marker: the same one upsertComment edits.
// -> {status: ok|absent|legacy|unsupported|invalid, record?, sections, url, id, cost}
// `summaryFromComments(comments, viewerLogin, pr, prNode)` works on a comment list the caller already holds.
// `cost` is the PR's cost (cost-booking.mjs#prCost: { mode: 'bookings', cost, contributions, warnings } | { mode: 'legacy', warnings } (no booking: show the record's own cost section) | { unavailable, warnings }),
// a SIBLING of `record`, computed LAZILY on first read (a getter) so a reader that never displays a cost never asks for the PR's node id (`prNode`: a string or a function returning it).
export function summaryFromComments(comments, viewerLogin, pr, prNode) {
  let memo;
  const withCost = (out) => Object.defineProperty(out, 'cost', { enumerable: false, configurable: true, get: () => (memo ??= prCost({ comments, viewer: viewerLogin, pr, prNode })) });
  const mine = comments
    .filter((c) => typeof c.body === 'string' && c.body.startsWith(MARKERS.summary) && c.user?.login === viewerLogin)
    .sort((a, b) => Number(a.id) - Number(b.id));
  const found = mine.at(-1);
  if (!found) return withCost({ status: 'absent', sections: '', url: null, id: null });
  const decoded = decodeRecord(found.body);
  return withCost({ ...decoded, sections: sectionsOf(found.body), url: found.html_url ?? null, id: found.id });
}

// `prNode`: the caller's prNodeReader when it reads the comment more than once, else one is made here; the id is read only if a cost is displayed and the PR has a booking comment.
export function readSummaryComment(gh, pr, { prNode } = {}) {
  const me = gh.viewer(); // asked first: without a viewer there is nothing to match, so the comments are not even read
  return summaryFromComments(gh.listComments(pr), me, pr, prNode ?? prNodeReader(gh, pr));
}

// `record` / `sections` left undefined are kept from the existing comment; pass `existing` (a readSummaryComment result)
// to avoid reading it twice. An existing record this CLI cannot read (`unsupported`, newer version) is never dropped
// silently: omit `record` and the write is refused.
// A body that cannot be built (a record too deeply nested to serialise) or is over MAX_BODY is not posted: this throws an error with code 'record-unwritable'
// (writeRunRecord answers it with a fresh record, #1035).
// `retry`: the caller opted in to waiting out a rate limit, which here is the last lookup before the write only (a read: nothing has been written yet). The write itself is never retried (it may have landed: the command fails and is re-run, re-reading first, #276); the run recorder never passes it, so merge, update-branch and cost never sleep.
// A summary comment that appeared after the caller's read (`existing`) throws a 'summary-changed' error (carrying what the last lookup found, `found`) instead of being written over: the body was built from the older read (writeRunRecord re-reads and rebuilds).
// The status block shows the cost as of THIS read (`current.cost`, a prCost result): the encoded record keeps only its own cost section, so a later write never counts a booking twice.
// Returns { id, url, action, record, cost } (`cost`: what the block showed, a prCost result; undefined without a record).
export function writeSummaryComment(gh, pr, { record, sections, existing, retry = false } = {}) {
  const current = existing ?? readSummaryComment(gh, pr);
  if (record === undefined && current.status === 'unsupported') {
    throw new Error('the summary comment carries a run record from a newer pipeline version: update the pipeline CLI before rewriting it');
  }
  const { body, useRecord, shownCost } = summaryBody(current, { record, sections });
  // `current` is a fresh read of the newest own marker comment: edit that id instead of listing every comment again (#396). The read found no comment: look once more, last of all
  // (waited out when `retry`, nothing has been written yet), then send ONE write: a POST when that lookup still finds none (#1138). A comment it does find was written meanwhile, after the
  // body above was built from the absent read: writing over it would erase its record and sections, so this is a conflict (the caller re-reads and rebuilds).
  // A gh without updateComment / createComment uses the upsert, which lists again inside its own write.
  let posted;
  if (current.id != null && typeof gh.updateComment === 'function') {
    posted = gh.updateComment(current.id, MARKERS.summary, body);
  } else if (current.id == null && typeof gh.createComment === 'function' && typeof gh.updateComment === 'function') {
    const lookup = () => readSummaryComment(gh, pr); // (the lazy cost is never read here)
    const last = retry && typeof gh.retrying === 'function' ? gh.retrying(lookup) : lookup();
    if (last.id != null) throw Object.assign(new Error('the summary comment was created by another writer while this one was being built'), { code: 'summary-changed', found: last });
    posted = { ...gh.createComment(pr, body), action: 'created' };
  } else {
    posted = gh.upsertComment(pr, MARKERS.summary, body);
  }
  return { ...posted, record: useRecord, cost: shownCost };
}

// The body writeSummaryComment would post (same defaults: an omitted record / sections are kept from `current`), without posting it: throws the
// 'record-unwritable' error when it cannot be built or is over the limit. writeRunRecord uses it to find out WHAT is too big before it replaces anything.
// `sections` may be a function `(room) => string`: it is called once with the characters left for the sections beside the marker, the status block and the record (it may be <= 0), so the
// generated lists can shrink to fit (#1202). A string is used as given.
export function summaryBody(current, { record, sections, limit = MAX_BODY } = {}) {
  const useRecord = record !== undefined ? record : (current.status === 'ok' ? current.record : null);
  const shownCost = useRecord ? current.cost : undefined;
  const head = [MARKERS.summary, ''];
  let encoded = null;
  try {
    if (useRecord) head.push(renderStatusBlock(useRecord, { cost: shownCost }), '');
    if (useRecord) encoded = encodeRecord(useRecord);
  } catch (err) {
    if (err instanceof RangeError || err instanceof TypeError) throw unwritable(`the summary comment cannot be built from this record (${err.message})`);
    throw err;
  }
  let useSections = sections !== undefined ? sections : current.sections;
  // Fitted sections leave RECORD_GROWTH_RESERVE for the record's later growth (a record-only write keeps them as a fixed string); the limit check below stays at `limit`.
  // The sections add their text plus two separators ('\n' before and after the empty line that follows them) to the body without them.
  if (typeof useSections === 'function') useSections = useSections(limit - [...head, ...(encoded ? [encoded] : [])].join('\n').trimEnd().length - 2 - RECORD_GROWTH_RESERVE);
  const parts = [...head];
  if (String(useSections).trim()) parts.push(String(useSections).trim(), '');
  if (encoded) parts.push(encoded);
  const body = parts.join('\n').trimEnd();
  if (body.length > limit) throw unwritable(`the summary comment would be ${body.length} characters, over the ${limit} limit`);
  return { body, useRecord, shownCost };
}
