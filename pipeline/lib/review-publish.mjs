// Publishing the review state (the triage comment) as a compare-and-swap on CONTENT (plan 2026-11-05-claude-rulings.md E1).
// Why: the triage comment is what survives the machine and what the owner-go / merge checks compare the local state with. Two checkouts of one
// PR can both reach "the same revision number" with different decisions, so a counter proves nothing; what is compared is the CONTENT of every round.
//   reviewContentHash(state)   sha256 of the canonical JSON of the whole `rounds` array.
//   .review/published-baseline.json {pr, hash}   (local only, not part of the state) what THIS copy last published or restored.
//   readPublished(gh, pr)      what the PR holds: the newest viewer-authored triage state, its hash, and the facts the merge check needs.
//   publishTriage(...)         under the review lock: publish only when the PR holds nothing, holds what this copy last saw (baseline), or already
//                              holds this very copy (a retry after a crash between the upsert and the baseline write). Otherwise refuse
//                              `stale-publication`: another checkout published since, and publishing would erase its work.
//                              On EVERY path it also refuses `history-loss` when the state would drop a published round or change a published owner grant
//                              (the baseline only lets DECISIONS be replaced; a forged or stale baseline must not shorten the history).
//   assertPublishedHistory(...)  codex-review's admission check: the local state must neither lack nor silently outrun what the PR holds.
// Residual (documented): locks are per machine, so two MACHINES publishing in the same second can still race; the merge check's equality still
// catches the loser.
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { EXIT } from './cli.mjs';
import { Fail } from './cmd-common.mjs';
import { MARKERS, triageComment } from './render.mjs';
import { SUPPORTED_STATE_VERSION, decodeFromComment, newerFormatInComment } from './state.mjs';
import { REVIEW_COMPLETE_MARKER, latestReviewComment } from './review-marker.mjs';
import { canonicalJson, compareHistory, decisionsDiff, historyDiff, historyPreserved, reviewDir, sha256, stateExtends, writeJson } from './review-context.mjs';

export const reviewContentHash = (state) => sha256(canonicalJson(state?.rounds ?? []));

const startsWithAny = (c, markers) => typeof c?.body === 'string' && markers.some((m) => c.body.startsWith(m));

/**
 * Reads the PR's comments once. -> {
 *   state: the newest VIEWER-authored triage comment's state for this PR, or null; hash: reviewContentHash(state) or null,
 *   targetId: that comment's id (what a write edits), or null when there is none,
 *   undecodable: such a comment exists but holds no readable state for this PR,
 *   newerFormat: { version } when that comment is a state FOR THIS PR written by a newer pipeline (version above SUPPORTED_STATE_VERSION), else null; undecodable stays true then,
 *   history: the viewer ever posted a triage or review-complete comment (the review skill has run for this PR),
 *   marker: latestReviewComment(...) over the viewer's comments ({found:false} | {found, comment, record, reason}) }
 * Only comments of ours count: a quoted or forged marker in someone else's comment (or in the middle of ours) must never become the state.
 */
export function readPublished(gh, pr) {
  const me = gh.viewer();
  const comments = gh.listComments(pr);
  const mine = comments.filter((c) => c.user?.login === me);
  const triage = mine
    .filter((c) => typeof c.body === 'string' && c.body.startsWith(MARKERS.triage))
    .sort((a, b) => Number(a.id) - Number(b.id));
  const newest = triage.at(-1);
  const decoded = newest ? decodeFromComment(newest.body) : null;
  const state = decoded && decoded.pr === pr ? decoded : null;
  const newerRaw = state === null && newest ? newerFormatInComment(newest.body) : null;
  const newerFormat = newerRaw !== null && newerRaw.pr === pr ? { version: newerRaw.version } : null;
  const meLower = String(me).toLowerCase();
  const marker = latestReviewComment(
    comments.map((c) => ({ id: c.id, by: c.user?.login, at: c.created_at, updated: c.updated_at, body: c.body })),
    (login) => login === meLower,
  );
  return {
    state,
    hash: state ? reviewContentHash(state) : null,
    undecodable: newest !== undefined && state === null,
    newerFormat,
    targetId: newest?.id ?? null,
    history: mine.some((c) => startsWithAny(c, [MARKERS.triage, REVIEW_COMPLETE_MARKER])),
    marker,
  };
}

// ---- the local baseline ---------------------------------------------------------------------------------------------------------------

const baselineFile = (root) => path.join(reviewDir(root), 'published-baseline.json');

// The hash this copy last published or restored for PR `pr`; null when there is no baseline file, it is unreadable, or it is for another PR.
export function readBaseline(root, pr) {
  try {
    const b = JSON.parse(readFileSync(baselineFile(root), 'utf8'));
    return b && b.pr === pr && typeof b.hash === 'string' && /^[0-9a-f]{64}$/.test(b.hash) ? b.hash : null;
  } catch {
    return null;
  }
}

export function writeBaseline(root, pr, hash) {
  mkdirSync(reviewDir(root), { recursive: true });
  writeJson(baselineFile(root), { pr, hash });
}

/**
 * A checkout with no baseline (it predates the file) whose state already IS what the PR holds: record that, BEFORE a decision changes the state. Without it the first
 * decision on a published item can never publish (publishTriage's no-baseline fallback needs the state to extend the published one, and a decided item does not),
 * and `state show` would quarantine it. Only when the two are equal; otherwise nothing is written and the rules stay as they are. -> true when a baseline was written.
 * `published` is an already-read readPublished() result, or omitted to read it here, only when there is no baseline (may throw GhError).
 */
export function establishBaseline({ gh, root, pr, state, published }) {
  if (readBaseline(root, pr) !== null) return false; // checked first: with a baseline there is nothing to establish, so no GitHub read
  published ??= readPublished(gh, pr);
  if (published.state === null || published.hash !== reviewContentHash(state)) return false;
  writeBaseline(root, pr, published.hash);
  return true;
}

// ---- the swap -------------------------------------------------------------------------------------------------------------------------

// What to do about a triage comment a newer pipeline wrote: never publish over it or restore from it, update this install.
export const newerFormatText = ({ version }) => `the PR's triage comment was written by a newer pipeline (state version ${version}; this install reads up to ${SUPPORTED_STATE_VERSION}): run \`pipeline update\` first, then try again; publishing from here would erase its review history`;

const RETRY_SHOW = (pr) => `run \`pipeline state show --pr ${pr}\` to restore the published state here, then redo this decision`;

const roundsText = (ns) => `round${ns.length === 1 ? '' : 's'} ${ns.join(', ')}`;
// What a publication would lose, in words: "round 2, 3 and the owner grant on round 5". Empty when nothing.
export const lossText = ({ lostRounds, lostGrants }) => [
  lostRounds.length > 0 ? roundsText(lostRounds) : null,
  lostGrants.length > 0 ? `the owner grant${lostGrants.length === 1 ? '' : 's'} on ${roundsText(lostGrants)}` : null,
].filter(Boolean).join(' and ');

/**
 * Publishes `state` as the PR's triage comment, under the caller's review lock. -> { action: 'created' | 'updated' | 'unchanged', id?, url? }.
 * Throws Fail(EXIT.FAILED, {ok:false, error:'newer-format', reason}) BEFORE any write when the PR's triage comment holds a state of a newer version than this install reads (history it cannot see).
 * Throws Fail(EXIT.FAILED, {ok:false, error:'stale-publication', reason}) when the PR holds a different state than this copy last published
 * (or, with no usable baseline for this PR, one this copy does not extend: a state from an older CLI is still allowed to move forward). Throws GhError
 * when GitHub fails (the caller decides: exit 3, or "local result stands").
 * `replaceGrants`: round numbers whose PUBLISHED owner grant may be replaced by this copy's (`state past-round-grant` re-approving a grant whose owner record is
 * gone, after it verified the new one and found the old one unverifiable); every other changed or dropped grant is still history-loss.
 * `restoredDeferrals`: [{ n, id }] of the built fixes whose implementation mark `triage owner-ruling` (the owner's deferral) or `triage defer-fixes` has just taken off and which publishes it itself (cp #1146); only those commands pass it. Any other
 * local item that defers a built fix (it carries a `restoredRound`) or loses the implementation mark the PR holds must already be on the PR exactly as it is here (except its `followupIssue` link),
 * else Fail `unpublished-split-deferral`: no other command publishes one; so does a published implemented item the local state lacks altogether.
 * `recordBaseline: false`: the caller saves `state` after the write and writes the baseline itself, LAST (only `triage owner-ruling` and `defer-fixes`, so that a kill after the GitHub write leaves the OLD copy with its OLD baseline, which `state show` restores from the PR).
 */
export function publishTriage({ gh, root, pr, state, replaceGrants = [], restoredDeferrals = [], recordBaseline = true }) {
  // A rate-limit retry re-runs the READ and the checks (what another checkout published during the wait is seen and judged, not overwritten, #276); the write below is not retried:
  // a rate-limited write may have landed, so it throws a GhError and the command is re-run, re-reading first. A gh without `retrying` (a test fake) runs the checks once.
  // When a write is needed the comments are read and judged AGAIN, last of all and inside the same retried unit: the write goes to what THAT read found (the viewer's own newest triage
  // comment, which still starts with the marker, or none), so a comment emptied of its marker or a triage comment another writer created meanwhile is seen, never patched over or doubled (#1138).
  const mine = reviewContentHash(state);
  const judge = (published) => {
    if (published.newerFormat) throw new Fail(EXIT.FAILED, { ok: false, error: 'newer-format', reason: newerFormatText(published.newerFormat), pr });
    const loose = unpublishedSplitDeferral({ state, published: published.state, allowed: restoredDeferrals });
    if (loose !== null) {
      throw new Fail(EXIT.FAILED, {
        ok: false, error: 'unpublished-split-deferral',
        reason: `${loose} is a built fix this copy defers, un-marks or no longer holds, and a split deferral is published only by \`pipeline triage owner-ruling\` (the PR's triage comment does not hold it as it is here): run \`pipeline state show --pr ${pr}\` to restore the published state here`,
        pr,
      });
    }
    checkPublication({ published, mine, root, pr, state, replaceGrants });
  };
  const check = () => {
    let published = readPublished(gh, pr);
    judge(published);
    if (!(published.state !== null && published.hash === mine)) {
      published = readPublished(gh, pr); // the lookup of the write's target, as close to the write as a read can be
      judge(published);
    }
    return published;
  };
  const published = typeof gh.retrying === 'function' ? gh.retrying(check) : check();
  let result;
  if (published.state !== null && published.hash === mine) {
    result = { action: 'unchanged' };
  } else {
    // One PATCH by the id the last read found, or one POST when it found none. A gh without updateComment / createComment (a test fake) falls back to the upsert, which lists again.
    const body = triageComment(state);
    let r;
    if (published.targetId != null && typeof gh.updateComment === 'function') r = gh.updateComment(published.targetId, MARKERS.triage, body);
    else if (published.targetId == null && typeof gh.createComment === 'function') r = { ...gh.createComment(pr, body), action: 'created' };
    else r = gh.upsertComment(pr, MARKERS.triage, body);
    result = { action: r.action, url: r.url, id: r.id };
  }
  if (recordBaseline) writeBaseline(root, pr, mine);
  return result;
}

// cp #1146: the id of the first local item that defers a built fix without the PR already holding it as it is here (`followupIssue`, the link filed afterwards, aside), else null. `allowed`: [{ n, id }].
function unpublishedSplitDeferral({ state, published, allowed }) {
  const key = (n, id) => `${n}:${id}`;
  const exempt = new Set(allowed.map((a) => key(a.n, a.id)));
  const theirs = new Map();
  for (const r of published?.rounds ?? []) for (const i of r.items ?? []) theirs.set(key(r.n, i.id), i);
  const seen = new Set();
  const same = (a, b) => canonicalJson({ ...a, followupIssue: undefined }) === canonicalJson({ ...b, followupIssue: undefined });
  for (const r of state?.rounds ?? []) {
    for (const i of r.items ?? []) {
      seen.add(key(r.n, i.id));
      if (exempt.has(key(r.n, i.id))) continue;
      const was = theirs.get(key(r.n, i.id));
      // Only the command that rules on a built fix (owner-ruling, defer-fixes) takes a published implementation mark off: a hand edit that clears one is refused, so a later plain FOLLOW-UP cannot ride on it.
      if (was?.implemented === true && i.implemented !== true) return i.id;
      const d = i?.final?.ownerDeferral;
      if (d === undefined || d === null) continue;
      if ((d.restoredRound !== undefined || was?.implemented === true) && (was === undefined || !same(i, was))) return i.id;
    }
  }
  // A published built blocker this copy lacks altogether: publishing would drop it from the PR, and a later plain FOLLOW-UP added back would ride on no mark.
  for (const [k, was] of theirs) if (was?.implemented === true && !seen.has(k) && !exempt.has(k)) return was.id;
  return null;
}

// The history-loss and stale-publication checks of publishTriage (they throw Fail).
function checkPublication({ published, mine, root, pr, state, replaceGrants }) {
  if (published.state !== null && published.hash !== mine) {
    // Before the baseline question, and on both paths: a baseline equal to the PR's hash proves only that this copy saw it, not that it kept it.
    const kept = historyPreserved(state, published.state);
    kept.lostGrants = kept.lostGrants.filter((n) => !replaceGrants.includes(n));
    kept.ok = kept.lostRounds.length === 0 && kept.lostGrants.length === 0;
    if (!kept.ok) {
      throw new Fail(EXIT.FAILED, {
        ok: false, error: 'history-loss',
        reason: `publishing would remove published review history from the PR's triage comment: ${lossText(kept)}; this copy is behind or on another history: run \`pipeline state show --pr ${pr}\` to restore the published state here (decisions can still change, history cannot shrink)`,
        pr,
      });
    }
    const baseline = readBaseline(root, pr);
    const allowed = baseline !== null ? published.hash === baseline : stateExtends(state, published.state);
    if (!allowed) {
      throw new Fail(EXIT.FAILED, {
        ok: false, error: 'stale-publication',
        reason: `the PR's triage comment holds a review state this copy did not publish or restore (another checkout or machine published since): publishing now would erase it; ${RETRY_SHOW(pr)}`,
        pr,
      });
    }
  }
}

/**
 * codex-review's check before it admits a COUNTED round: the local state and the PR's triage comment must agree on history. Under the review lock or
 * not (it only reads). Throws Fail(EXIT.USAGE, {error: 'stale-history' | 'unpublished-history' | 'history-unreadable'}); a PR with no triage comment passes
 * (a new PR); GhError is the caller's. Why: a stale or fresh checkout would otherwise count round 1 again, or build on a history the PR no longer
 * holds, and its publication would then be refused (or, before the baseline was protected, would have erased rounds and owner grants).
 */
export function assertPublishedHistory({ gh, pr, state }) {
  const published = readPublished(gh, pr);
  if (published.undecodable) {
    if (published.newerFormat) throw new Fail(EXIT.USAGE, { ok: false, error: 'history-unreadable', newerFormat: true, message: newerFormatText(published.newerFormat) });
    throw new Fail(EXIT.USAGE, {
      ok: false, error: 'history-unreadable',
      message: `the PR's triage comment holds no readable review state, so the published history cannot be compared with this copy: look at the triage comment on PR #${pr}; if it is damaged, publish this copy's state with \`pipeline comment --pr ${pr} --kind triage\``,
    });
  }
  if (published.state === null) return;
  const relation = compareHistory(state, published.state);
  if (relation === 'in-sync') return;
  if (relation === 'local-ahead') {
    throw new Fail(EXIT.USAGE, {
      ok: false, error: 'unpublished-history',
      message: `the local review state holds history the PR's triage comment lacks (an earlier publish failed): publish it first with \`pipeline comment --pr ${pr} --kind triage\`, then run the round again`,
    });
  }
  const kept = historyPreserved(state ?? { rounds: [] }, published.state);
  throw new Fail(EXIT.USAGE, {
    ok: false, error: 'stale-history',
    message: `this copy's review history is not the published one${kept.ok ? '' : ` (the PR holds ${lossText(kept)} that this copy lacks or holds differently)`}: run \`pipeline state show --pr ${pr}\` to restore the published state here, then run the round again`,
  });
}

/**
 * Does the PR's triage comment hold the same item decisions as `state` (review-context.mjs#decisionsDiff)? A PR with no triage comment holds none to differ from (true); a comment that cannot be read does not
 * confirm anything (false). Read only; GhError is the caller's. Why: assertPublishedHistory passes a copy whose round identities and grants match whatever decisions it holds.
 */
export function decisionsArePublished({ gh, pr, state }) {
  const published = readPublished(gh, pr);
  if (published.undecodable) return false;
  if (published.state === null) return true;
  return decisionsDiff(state, published.state).same;
}

/**
 * The read-only history check of the past-round commands (`triage round-request --past`, `state past-round-grant`): the owner approves a round of the PUBLISHED
 * history, so this copy and the PR's triage comment must agree on it before the owner is asked or anything is claimed. `published` is a readPublished() result.
 * -> { problem: null | { error, message }, diff } (diff: historyDiff of local against the PR's state, or null when there is none to compare). Errors:
 *   history-unreadable    the comment holds no readable state
 *   no-published-history  the PR has no triage comment (nothing is published history yet)
 *   stale-history         this copy lacks published rounds or grants, or both sides hold what the other lacks (`pipeline state show --pr N`)
 *   unpublished-history   this copy holds rounds the PR lacks, or grants it lacks while `tolerateGrants` is false (`pipeline comment --pr N --kind triage`)
 * `tolerateGrants` (the grant command, which publishes): a copy that is ahead ONLY by owner-grant metadata on rounds the PR holds (a grant the PR lacks, or another
 * one) passes with no problem; the caller verifies each grant in `diff.grantsAhead` / `diff.grantsDiffer`.
 */
export function pastRoundHistoryProblem({ local, published, pr, tolerateGrants = false }) {
  if (published.undecodable) {
    if (published.newerFormat) return { diff: null, problem: { error: 'history-unreadable', message: newerFormatText(published.newerFormat) } };
    return { diff: null, problem: { error: 'history-unreadable', message: `the PR's triage comment holds no readable review state, so the published history cannot be compared with this copy: look at the triage comment on PR #${pr}` } };
  }
  if (published.state === null) {
    return { diff: null, problem: { error: 'no-published-history', message: `PR #${pr} has no triage comment, so none of its rounds is published history yet: publish this state first with \`pipeline comment --pr ${pr} --kind triage\`` } };
  }
  const diff = historyDiff(local, published.state);
  const relation = compareHistory(local, published.state);
  if (relation === 'in-sync') return { diff, problem: null };
  if (tolerateGrants && diff.missing.length === 0 && diff.changed.length === 0 && diff.grantsBehind.length === 0 && diff.extra.length === 0) return { diff, problem: null };
  if (relation === 'local-ahead') {
    return { diff, problem: { error: 'unpublished-history', message: `the local review state holds history the PR's triage comment lacks (an earlier publish failed): publish it first with \`pipeline comment --pr ${pr} --kind triage\`, then try again` } };
  }
  const kept = historyPreserved(local ?? { rounds: [] }, published.state);
  return { diff, problem: { error: 'stale-history', message: `this copy's review history is not the published one${kept.ok ? '' : ` (the PR holds ${lossText(kept)} that this copy lacks or holds differently)`}: run \`pipeline state show --pr ${pr}\` to restore the published state here, then try again` } };
}
