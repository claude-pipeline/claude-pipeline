// The per-row digest of one Rulings row (#1458 rulingsRowDigest, cp #1556), and the way a READER of the shown row rebuilds it. Light on purpose (node built-ins and locks.mjs, which needs only those): the owner-go hook loads it, and
// lib/triage.mjs builds its own row digests with the same helpers, so the two cannot drift.
//
// A row is `id · decision · bucket · category · by X · <content cell> · "title" · why: W` (cells joined by U+00B7, which asciiLine never lets into a cell). Its digest hashes the five head cells and a
// text digest of the rest: `removedText` (the content, title and, when the why is the final's own reason, why cells) and, when the why is words the CLI wrote, those words. A full state computes
// `removedText` from the cells; a restored REDACTED copy carries it as a stamp, shown in the row as `text <stamp>` in place of the `content <digest>` cell, so a reader of the shown row has what
// the live digest hashes either way: a click recorded on a full checkout matches a restored copy and the other way round.
import { createHash, createHmac } from 'node:crypto';
import { textKey } from './locks.mjs'; // the key is read only when a text is fingerprinted

export const ROW_SEP = ' · ';
export const STAMPED = 'stamped:'; // tags the candidates of a SHORTENED row (cp #1556 R1-B1): a live row lists the tagged digest too only where the PR itself holds the item without text
export const STAMPED_EMPTY = 'stamped-empty:'; // the tag of a stamped row whose own-reason why cell is EMPTY (cp #1556 R2-B1): a withheld reason shown as empty, or the reverse, is a different candidate
export const STAND_IN = '(left out)'; // what review-context.mjs#redactRound puts where a reviewer's free text was, as a reader sees it (lib/triage.mjs re-exports it)
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
// A redacted copy stores the stand-in WITH a fingerprint of the text it hides (#1459), so two placeholders say whether they hide the same text, wherever a writer moves them. Letters only (the digits of the
// hex are written g-p): a run of digits could read as a phone or ID number to the outbound scan, and a refused placeholder would make the comment unpublishable. The plain form (copies published before) stays valid.
const FINGERPRINTED = /^\(left out #[a-p]{16}\)$/;
export const isStandIn = (v) => v === STAND_IN || (typeof v === 'string' && FINGERPRINTED.test(v));
// KEYED (HMAC with locks.mjs#textKey): the comment is public, and a plain hash of a short text (a path, a name) could be confirmed by hashing guesses. No key: the plain form, never an unkeyed hash.
// `fallbackKey` is for a comparison only (review-context.mjs): what it gives is never stored or published.
export const standInFor = (text, fallbackKey = null) => {
  if (isStandIn(text)) return text;
  const key = textKey() ?? fallbackKey;
  return key === null ? STAND_IN : `(left out #${createHmac('sha256', key).update(text).digest('hex').slice(0, 16).replace(/[0-9]/g, (d) => 'ghijklmnop'[d])})`;
};
export const shownText = (v) => (isStandIn(v) ? STAND_IN : v); // for DISPLAY: the fingerprint is never shown

// The digest of the text a redacted copy removes from a row: its content cell, title cell and why cell (null when the why is CLI-written, not the final's own reason).
export const removedTextDigest = (contentCell, titleCell, whyCell) => sha256(JSON.stringify([contentCell, titleCell, whyCell]));
// The text part of a row digest: `removed` (removedTextDigest, or the stamp) and the CLI-written why cell's text (null when the why is the final's own reason, which `removed` already holds).
export const rowTextOf = (removed, cliWhy) => sha256(JSON.stringify([removed, cliWhy]));
// The row digest: the five head cells and the text part.
export const rowDigestOf = (head, textDigest) => sha256([...head, textDigest].join(ROW_SEP));

// The row digests a shown row can stand for, or null when it does not have the shape of a row. A reader cannot tell whether the why cell is the final's own reason or CLI-written, so the digest is
// returned for both readings; each is computed from the shown text alone, so a match against the live row digest means the shown text hashes to the live row (a changed id, decision, bucket, category,
// author, title, content, stamp or why gives a digest no live row has). A stamped row (`text <stamp>`) uses the shown stamp as the removed text, and only when its title cell is the stand-in (and, for the own-reason reading, its why cell too).
// A stamped row is a SHORTENED presentation, honest only where the PR holds the item without text, so its candidates carry the STAMPED tag and match only a live row that lists the tagged digest (rowsCover).
// A why cell that is empty (a valid empty reason, trimmed by the hook to `why:`) reads as the empty reason `why: `.
export function rowDigestCandidates(rowText) {
  const cells = String(rowText ?? '').split(ROW_SEP);
  if (cells.length !== 8) return null;
  const [head, [contentCell, titleCell, whyCell]] = [cells.slice(0, 5), cells.slice(5)];
  if (head.some((c) => c === '') || !/^"[^"]*"$/.test(titleCell) || !(whyCell === 'why:' || whyCell.startsWith('why: '))) return null;
  const stamp = /^text ([0-9a-f]{64})$/.exec(contentCell)?.[1];
  if (stamp === undefined && !/^content [0-9a-f]{12}$/.test(contentCell)) return null;
  // A stamp stands for the title and (when it is the final's own reason) the why text, so a stamped row may show nothing there but the stand-in: free text next to a stamp would be shown to the owner
  // without being bound to anything.
  if (stamp !== undefined && titleCell !== `"${STAND_IN}"`) return null;
  const why = whyCell === 'why:' ? 'why: ' : whyCell;
  const cliWhy = why.slice('why: '.length);
  const asReason = stamp ?? removedTextDigest(contentCell, titleCell, why);
  const asCli = stamp ?? removedTextDigest(contentCell, titleCell, null);
  const tag = (d) => (stamp === undefined ? d : STAMPED + d);
  const out = [];
  // A stamp hashes neither why form, so the own-reason candidate of a stamped row carries which one was shown: a withheld reason cannot be shown as empty, nor an empty one as withheld (cp #1556 R2-B1).
  if (stamp === undefined) out.push(rowDigestOf(head, rowTextOf(asReason, null)));
  else if (cliWhy === STAND_IN) out.push(STAMPED + rowDigestOf(head, rowTextOf(asReason, null)));
  else if (cliWhy === '') out.push(STAMPED_EMPTY + rowDigestOf(head, rowTextOf(asReason, null)));
  out.push(tag(rowDigestOf(head, rowTextOf(asCli, cliWhy))));
  return out;
}

// The live entry of a row the PR holds without text: its digest and the same digest tagged STAMPED (a stamped shown row may stand for it), or STAMPED_EMPTY when the row's why is the final's own reason and the PR copy
// holds that reason empty (`emptyWhy`): only that why form may be shown. Any other live row is the plain digest string.
export const heldRowEntry = (digest, emptyWhy = false) => [digest, (emptyWhy ? STAMPED_EMPTY : STAMPED) + digest];
// Does a record's shown rows (`rulingRowCandidates`: one array of candidate digests per shown row, in order) cover the LIVE rows (in order; each a digest string, or heldRowEntry's pair)? Same count, and
// each live row has one of its digests among that row's candidates. False for anything else, and for no live rows: an absent live value fails closed.
export function rowsCover(shown, live) {
  const ok = (d) => typeof d === 'string' && /^(stamped:|stamped-empty:)?[0-9a-f]{64}$/.test(d);
  return Array.isArray(shown) && Array.isArray(live) && live.length > 0 && shown.length === live.length
    && live.every((d, i) => [d].flat().every(ok) && Array.isArray(shown[i]) && [d].flat().some((x) => shown[i].includes(x)));
}
