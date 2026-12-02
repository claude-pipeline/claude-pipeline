// The ONE writer of the PR's summary comment: marker + status block + summary sections + record marker.
// `P summary`, `P comment --kind summary` and `P checkpoint` all go through it, so whichever part the caller does not
// supply (the run record, or the summary sections) is kept from the comment already on the PR instead of being lost.
import { retrying } from './gh-retry.mjs';
import { MARKERS } from './render.mjs';
import { prCost } from './cost-booking.mjs';
import { STATUS_END, STATUS_START, decodeRecord, encodeRecord, renderStatusBlock } from './run-record.mjs';

const RECORD_MARKER_ANY = /<!-- claude-pipeline:record:[A-Za-z0-9+/=]+ -->/g;

// What is left of a summary body once the marker, the status block and the record marker are cut out.
export function sectionsOf(body) {
  let rest = String(body).slice(MARKERS.summary.length).replace(RECORD_MARKER_ANY, '').trimStart();
  if (rest.startsWith(STATUS_START)) {
    const end = rest.indexOf(STATUS_END);
    if (end >= 0) rest = rest.slice(end + STATUS_END.length);
  }
  return rest.trim();
}

// The newest summary comment the viewer wrote that STARTS with the marker: the same one upsertComment edits.
// -> {status: ok|absent|legacy|unsupported|invalid, record?, sections, url, id, cost}
// `summaryFromComments(comments, viewerLogin, pr, prNode)` works on a comment list the caller already holds.
// `olderSections` (not enumerable): the sections of the OLDER own summary comments, newest first. Two first writers can each create one; the newest is the one edited, but a line only an older one holds is still carried by the caller.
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
  const out = withCost({ ...decoded, sections: sectionsOf(found.body), url: found.html_url ?? null, id: found.id });
  return Object.defineProperty(out, 'olderSections', { enumerable: false, value: mine.slice(0, -1).reverse().map((c) => sectionsOf(c.body)) });
}

// `prNode`: the PR's node id when the caller holds it (a string), else read lazily (`gh pr view --json id`), only if a cost is displayed and the PR has a booking comment.
export function readSummaryComment(gh, pr, { prNode } = {}) {
  const me = gh.viewer(); // asked first: without a viewer there is nothing to match, so the comments are not even read
  return summaryFromComments(gh.listComments(pr), me, pr, prNode ?? (() => gh.prView(pr, ['id']).id));
}

// `record` / `sections` left undefined are kept from the existing comment; pass `existing` (a readSummaryComment result)
// to avoid reading it twice. `sections` may be a function of that comment (the read this write rests on): it returns the sections to write (the closed-PR summary carries a line from it). An existing record this CLI cannot read (`unsupported`, newer version) is never dropped
// silently: omit `record` and the write is refused.
// `retry`: wait out a rate limit (the run recorder leaves it off; the comment, summary and checkpoint commands opt in).
// The status block shows the cost as of THIS read (`current.cost`, a prCost result): the encoded record keeps only its own cost section, so a later write never counts a booking twice.
// Returns { id, url, action, record, cost } (`cost`: what the block showed, a prCost result; undefined without a record).
export function writeSummaryComment(gh, pr, { record, sections, existing, retry = false } = {}) {
  const once = (current, retryWrite, attempt = 1, relisted = false) => {
    // a read made after a wait (attempt > 1) is refused whatever `record` is: a newer CLI may have written during it
    if (current.status === 'unsupported' && (record === undefined || attempt > 1)) {
      throw new Error('the summary comment carries a run record from a newer pipeline version: update the pipeline CLI before rewriting it');
    }
    // The create path with sections rendered from the comment: upsertComment lists again and PATCHes a comment another summary made since this read, with a body rendered from `absent`
    // (its finding erased). So the comments are read once more first, and a comment found restarts the render from it; a run record on it that this write would replace is refused, as after a wait.
    if (current.id == null && typeof sections === 'function' && !relisted) {
      const newer = readSummaryComment(gh, pr);
      if (newer.id != null) {
        if (record !== undefined && newer.status === 'ok') throw new Error("the summary comment's run record changed while it was being written: run the command again");
        return once(newer, retryWrite, 2, true);
      }
    }
    const useRecord = record !== undefined ? record : (current.status === 'ok' ? current.record : null);
    const useSections = typeof sections === 'function' ? sections(current) : (sections !== undefined ? sections : current.sections);
    const parts = [MARKERS.summary, ''];
    const shownCost = useRecord ? current.cost : undefined;
    if (useRecord) parts.push(renderStatusBlock(useRecord, { cost: shownCost }), '');
    if (String(useSections).trim()) parts.push(String(useSections).trim(), '');
    if (useRecord) parts.push(encodeRecord(useRecord));
    const body = parts.join('\n').trimEnd();
    // `current` is a fresh read of the newest own marker comment: edit that id instead of listing every comment again (#396); no comment yet (or a gh without updateComment): the upsert creates it.
    // `retry` reaches the write only (both are safe to re-run: the PATCH is idempotent, the upsert re-lists before it writes).
    // A create rendered from sections that depend on the comment (the guarded path above) tells the upsert it expects none: one made since the second read is refused, not PATCHed.
    const expectNone = current.id == null && typeof sections === 'function';
    const opts = retryWrite || expectNone ? [{ ...(retryWrite ? { retry: true } : {}), ...(expectNone ? { expectNone: true } : {}) }] : [];
    const posted = current.id != null && typeof gh.updateComment === 'function'
      ? gh.updateComment(current.id, MARKERS.summary, body, ...opts)
      : gh.upsertComment(pr, MARKERS.summary, body, ...opts);
    return { ...posted, record: useRecord, cost: shownCost };
  };
  if (!(retry && typeof sections === 'function')) return once(existing ?? readSummaryComment(gh, pr), retry);
  // Sections that are a function of the comment (the closed-PR summary) must be rendered from what is on the PR when they are SENT: a wait out of a rate limit
  // can let another summary post a line, which the body rendered before the wait would erase. So the retry is of the whole step (re-read, re-render, write), not of the PATCH alone.
  const step = typeof gh.retrying === 'function' ? gh.retrying : retrying; // the gh's own retrier carries the env cap, the rate-limit probe and the shared budget
  // The record is the caller's, built before the wait: if another command changed the stored one meanwhile (`pipeline cost` added an entry), writing it would erase that change, so the write is refused.
  const recordKey = (c) => (c.status === 'ok' ? encodeRecord(c.record) : c.status);
  let baseline = null;
  return step((attempt) => {
    const current = attempt === 1 && existing ? existing : readSummaryComment(gh, pr);
    if (attempt === 1) baseline = recordKey(current);
    else if (current.status !== 'unsupported' && recordKey(current) !== baseline) { // an unsupported read is refused with its own error in once()
      throw new Error("the summary comment's run record changed while waiting out a rate limit: run the command again");
    }
    return once(current, false, attempt);
  });
}
