// The ONE writer of the PR's summary comment: marker + status block + summary sections + record marker.
// `P summary`, `P comment --kind summary` and `P checkpoint` all go through it, so whichever part the caller does not
// supply (the run record, or the summary sections) is kept from the comment already on the PR instead of being lost.
import { MARKERS } from './render.mjs';
import { STATUS_END, STATUS_START, decodeRecord, encodeRecord, renderStatusBlock } from './run-record.mjs';

// GitHub refuses a comment over 65,536 characters; a body over this is not posted (a margin for the count GitHub keeps).
const MAX_BODY = 65000;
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
// -> {status: ok|absent|legacy|unsupported|invalid, record?, sections, url, id}
// `summaryFromComments` works on a comment list the caller already holds.
export function summaryFromComments(comments, viewerLogin) {
  const mine = comments
    .filter((c) => typeof c.body === 'string' && c.body.startsWith(MARKERS.summary) && c.user?.login === viewerLogin)
    .sort((a, b) => Number(a.id) - Number(b.id));
  const found = mine.at(-1);
  if (!found) return { status: 'absent', sections: '', url: null, id: null };
  const decoded = decodeRecord(found.body);
  return { ...decoded, sections: sectionsOf(found.body), url: found.html_url ?? null, id: found.id };
}

const unwritable = (message) => Object.assign(new Error(message), { code: 'record-unwritable' });

export function readSummaryComment(gh, pr) {
  const me = gh.viewer(); // asked first: without a viewer there is nothing to match, so the comments are not even read
  return summaryFromComments(gh.listComments(pr), me);
}

// `record` / `sections` left undefined are kept from the existing comment; pass `existing` (a readSummaryComment result)
// to avoid reading it twice. An existing record this CLI cannot read (`unsupported`, newer version) is never dropped
// silently: omit `record` and the write is refused.
// A body that cannot be built (a record too deeply nested to serialise) or is over MAX_BODY is not posted: this throws an error with code 'record-unwritable'
// (writeRunRecord answers it with a fresh record).
// `retry`: wait out a rate limit on the write alone (the run recorder leaves it off). The read behind `existing` and the body are NOT redone, so the three commands that
// must not re-send a stale body go through writeRunRecord instead, which retries read, build and write as one (#276).
export function writeSummaryComment(gh, pr, { record, sections, existing, retry = false } = {}) {
  const current = existing ?? readSummaryComment(gh, pr);
  if (record === undefined && current.status === 'unsupported') {
    throw new Error('the summary comment carries a run record from a newer pipeline version: update the pipeline CLI before rewriting it');
  }
  const { body, useRecord } = summaryBody(current, { record, sections });
  // `current` is a fresh read of the newest own marker comment: edit that id instead of listing every comment again (#396); no comment yet (or a gh without updateComment): the upsert creates it.
  // `retry` reaches the write only (both are safe to re-run: the PATCH is idempotent, the upsert re-lists before it writes).
  const opts = retry ? [{ retry: true }] : [];
  const posted = current.id != null && typeof gh.updateComment === 'function'
    ? gh.updateComment(current.id, MARKERS.summary, body, ...opts)
    : gh.upsertComment(pr, MARKERS.summary, body, ...opts);
  return { ...posted, record: useRecord };
}

// The body writeSummaryComment would post (same defaults: an omitted record / sections are kept from `current`), without posting it: throws the
// 'record-unwritable' error when it cannot be built or is over the limit. writeRunRecord uses it to find out WHAT is too big before it replaces anything.
export function summaryBody(current, { record, sections } = {}) {
  const useRecord = record !== undefined ? record : (current.status === 'ok' ? current.record : null);
  const useSections = sections !== undefined ? sections : current.sections;
  const parts = [MARKERS.summary, ''];
  try {
    if (useRecord) parts.push(renderStatusBlock(useRecord), '');
    if (String(useSections).trim()) parts.push(String(useSections).trim(), '');
    if (useRecord) parts.push(encodeRecord(useRecord));
  } catch (err) {
    if (err instanceof RangeError || err instanceof TypeError) throw unwritable(`the summary comment cannot be built from this record (${err.message})`);
    throw err;
  }
  const body = parts.join('\n').trimEnd();
  if (body.length > MAX_BODY) throw unwritable(`the summary comment would be ${body.length} characters, over the ${MAX_BODY} limit`);
  return { body, useRecord };
}
