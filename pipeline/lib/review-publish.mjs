// Publishing the review state (the triage comment) as a compare-and-swap on CONTENT (plan 2026-11-05-claude-rulings.md E1).
// Why: the triage comment is what survives the machine and what the owner-go / merge checks compare the local state with. Two checkouts of one
// PR can both reach "the same revision number" with different decisions, so a counter proves nothing; what is compared is the CONTENT of every round.
//   reviewContentHash(state)   sha256 of the canonical JSON of the whole `rounds` array.
//   .review/published-baseline.json {pr, hash, key?}   (local only, not part of the state) what THIS copy last published or restored.
//   readPublished(gh, pr)      what the PR holds: the newest viewer-authored triage state, its hash, and the facts the merge check needs.
//   publishTriage(...)         under the review lock: publish only when the PR holds nothing, holds what this copy last saw (seenByThisCopy), or already
//                              holds this very copy (a retry after a crash between the upsert and the baseline write; a restored redacted copy whose
//                              own rounds the PR holds under another claim adopts that claim, #1469). Otherwise refuse
//                              `stale-publication`: another checkout published since, and publishing would erase its work.
//                              On EVERY path it also refuses `history-loss` when the state would drop a published round or change a published owner grant
//                              (the baseline only lets DECISIONS be replaced; a forged or stale baseline must not shorten the history).
//   assertPublishedHistory(...)  codex-review's admission check: the local state must neither lack nor silently outrun what the PR holds.
// Residual (documented): locks are per machine, so two MACHINES publishing in the same second can still race; the merge check's equality still
// catches the loser.
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { EXIT, OutboundScanBlocked } from './cli.mjs';
import { Fail } from './cmd-common.mjs';
import { fieldsOfJson } from './github.mjs';
import { MARKERS, triageComment } from './render.mjs';
import { SUPPORTED_STATE_VERSION, decodeFromComment, loadState, newerFormatInComment, saveState } from './state.mjs';
import { REVIEW_COMPLETE_MARKER, latestReviewComment } from './review-marker.mjs';
import { STAND_IN, canonicalJson, comparableRounds, compareHistory, decisionsDiff, historyDiff, historyPreserved, holdsStandIn, leftUnfiled, redactRound, reviewDir, sha256, stateExtends, writeJson } from './review-context.mjs';

const roundsHash = (state) => sha256(canonicalJson(state?.rounds ?? []));
const HEX64 = /^[0-9a-f]{64}$/;
// The hash of the whole review (every round). A REDACTED copy (`redacted: true`, #1424: the triage comment's embedded state without the reviewers' free text) hashes as the FULL state it was made from
// (`fullHash`) for as long as its own rounds are the ones it was published with (`redactedHash`): the compare-and-swap, the owner-go equality and the review-complete marker then see the same state as
// on the machine that holds the text. A copy restored from the PR and then changed here hashes by its own rounds, like any state.
export const reviewContentHash = (state) => {
  const own = roundsHash(state);
  return state?.redacted === true && HEX64.test(state.fullHash ?? '') && state.redactedHash === own ? state.fullHash : own;
};

// The same review as what the PR holds: equal hashes AND, when either side is a redacted copy (its hash is a self-declared `fullHash`), equal redacted projections of the rounds: the claim of a hand-edited state.json
// cannot make other rounds look equal (hash equality means round equality again).
// No stamps: the row digests only feed the rulings digest, which is compared on its own. A PLAIN path stand-in on the PR (published before fingerprints, #1460) matches any path only for a copy whose OWN rounds hash to
// what the PR stands for: that hash covers its paths. A copy that merely claims the hash must hold the very paths the PR shows.
const sameProjection = (published, state) => {
  const plainPaths = roundsHash(state) === published.hash;
  const [mine, theirs] = [state?.rounds ?? [], published.state.rounds ?? []];
  const bare = (r) => canonicalJson(redactRound(r, { stamp: false }));
  return mine.length === theirs.length && mine.every((r, i) => {
    const [a, b] = comparableRounds(r, theirs[i], { legacy: true, plainPaths });
    return bare(a) === bare(b);
  });
};
export const sameAsPublished = (published, state) => published?.state != null && published.hash === reviewContentHash(state)
  && ((published.state.redacted !== true && state?.redacted !== true) || sameProjection(published, state));

// Every property name of a (decoded) JSON value: the names a reader of the marker recovers, which the scan of the values alone does not see.
const namesOf = (v, out = []) => {
  if (Array.isArray(v)) v.forEach((x) => namesOf(x, out));
  else if (v !== null && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.push(k); namesOf(x, out); }
  return out;
};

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

// What a review says apart from the grant metadata: every round redacted (hidden text by its fingerprint, paths too), so a full copy and a copy restored from it give the same key. null when a PLAIN stand-in is in
// it: that text is unknown, so only the hash can say two such reviews are the same.
export const contentKey = (state) => {
  const rounds = (state?.rounds ?? []).map((r) => {
    const { ownerGrant: _g, admission: _a, ...rest } = redactRound(r, { stamp: false, omitPaths: true, publish: true });
    return rest;
  });
  return holdsStandIn(rounds, (v) => v === STAND_IN) ? null : sha256(canonicalJson(rounds));
};

const baselineFile = (root) => path.join(reviewDir(root), 'published-baseline.json');

// { hash, key? } of what this copy last published or restored for PR `pr`; null when there is no baseline file, it is unreadable, or it is for another PR.
function baselineRecord(root, pr) {
  try {
    const b = JSON.parse(readFileSync(baselineFile(root), 'utf8'));
    return b && b.pr === pr && typeof b.hash === 'string' && HEX64.test(b.hash) ? b : null;
  } catch {
    return null;
  }
}
export const readBaseline = (root, pr) => baselineRecord(root, pr)?.hash ?? null;

// `state`: what the PR holds under `hash`; its content key is recorded beside the hash.
export function writeBaseline(root, pr, hash, state) {
  mkdirSync(reviewDir(root), { recursive: true });
  const key = state === undefined ? null : contentKey(state);
  writeJson(baselineFile(root), { pr, hash, ...(key === null ? {} : { key }) });
}

// The admission of a round with no owner grant is not in the content key and no grant decides it: this copy must hold the PR's.
export const sameAdmissions = (published, state) => {
  const mine = new Map((state?.rounds ?? []).map((r) => [r.n, r]));
  return (published.rounds ?? []).every((p) => (p.ownerGrant ?? mine.get(p.n)?.ownerGrant ?? null) !== null || (mine.get(p.n)?.admission ?? null) === (p.admission ?? null));
};

/**
 * Has the PR NOT moved off what this copy last saw? `published` is a readPublished() result. It holds the hash the baseline recorded, or (another checkout changed only grant metadata, or the hash claim) the same
 * content key with the same admissions on the rounds that carry no grant. False with no baseline.
 */
export function seenByThisCopy(root, pr, published, state) {
  const base = baselineRecord(root, pr);
  if (base === null || published?.state == null) return false;
  if (published.hash === base.hash) return true;
  return typeof base.key === 'string' && contentKey(published.state) === base.key && sameAdmissions(published.state, state);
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
  if (!sameAsPublished(published, state)) return false;
  writeBaseline(root, pr, published.hash, published.state);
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
 * The repository's outbound scan reads the rendered comment AND the state its marker embeds (the logical payload: the marker is only gzip+base64). When it refuses either, the comment is published REDACTED instead (#1424): no
 * reviewer- or model-written free text in the rows or in the embedded state (`redactRound`), `redacted: true`, `fullHash` = the hash of the full state, so every comparison against the PR still sees the full state's hash. The decision
 * is made BEFORE the last read of the PR's comments, so a state another machine publishes meanwhile is seen by the stale-publication check. Still refused after that (the owner's own words), or any other scan failure (config unreadable,
 * scanner missing, timeout), throws OutboundScanBlocked as before, with nothing posted. -> {..., findingsOmitted: true} when it published the redacted copy.
 * When the scan refuses that copy too, a second one also leaves out the rounds' own file paths (#1460; `pathsOmitted` on each such round) before giving up.
 * `replaceGrants`: round numbers whose PUBLISHED owner grant may be replaced by this copy's (`state past-round-grant` re-approving a grant whose owner record is
 * gone, after it verified the new one and found the old one unverifiable); every other changed or dropped grant is still history-loss.
 */
export function publishTriage({ gh, root, pr, state, replaceGrants = [] }) {
  // A rate-limit retry re-runs the READ and the checks (what another checkout published during the wait is seen and judged, not overwritten, #276); the write below is not retried:
  // a rate-limited write may have landed, so it throws a GhError and the command is re-run, re-reading first. A gh without `retrying` (a test fake) runs the checks once.
  // When a write is needed the comments are read and judged AGAIN, last of all and inside the same retried unit: the write goes to what THAT read found (the viewer's own newest triage
  // comment, which still starts with the marker, or none), so a comment emptied of its marker or a triage comment another writer created meanwhile is seen, never patched over or doubled (#1138).
  const mine = reviewContentHash(state);
  const judge = (published) => {
    if (published.newerFormat) throw new Fail(EXIT.FAILED, { ok: false, error: 'newer-format', reason: newerFormatText(published.newerFormat), pr });
    checkPublication({ published, root, pr, state, replaceGrants });
  };
  let candidate = null;
  // What is written never carries a hash claim of the local file: a hand-set `fullHash` / `redactedHash` would make the published copy hash as another review (hash equality means round equality); the redacted copy below
  // sets its own, computed from the rounds it was made from. `redacted` itself stays (the sticky mark and the state version).
  const { fullHash: _claimedFull, redactedHash: _claimedRedacted, ...bare } = state;
  const pickCandidate = () => {
    // The state is read twice: as JSON text (keys, and what the marker holds) and as its decoded string values (JSON escaping hides a quote, a newline or a backslash of a value from a literal pattern).
    const scanned = (s, body) => [{ kind: 'body', text: body }, { kind: 'state', text: JSON.stringify(s) }, ...fieldsOfJson(s, 'state').map((f) => ({ kind: 'state', text: f.text })), ...namesOf(s).map((text) => ({ kind: 'state', text }))];
    const notFiled = leftUnfiled(bare, root); // judged on the full state: a redacted copy hides the reasons it depends on
    const full = { state: bare, body: triageComment(bare, { notFiled }), omitted: false };
    if (typeof gh.scanOutbound !== 'function') return full;
    // True when the scan itself refuses the comment or the state; every other scan failure throws.
    const refused = (c) => {
      try {
        gh.scanOutbound(() => scanned(c.state, c.body));
        return false;
      } catch (err) {
        const kinds = err instanceof OutboundScanBlocked && typeof err.extra?.exited === 'number' ? String(err.extra.kinds).split(', ') : [];
        if (!kinds.includes('body') && !kinds.includes('state')) throw err;
        return true;
      }
    };
    if (!refused(full)) return full;
    const without = (omitPaths) => {
      const rounds = (bare.rounds ?? []).map((r) => redactRound(r, { omitPaths, publish: true }));
      const redacted = { ...bare, redacted: true, fullHash: roundsHash(bare), redactedHash: roundsHash({ rounds }), rounds };
      return { state: redacted, body: triageComment(redacted, { omitFindings: true, notFiled }), omitted: true };
    };
    const first = without(false);
    if (!refused(first)) return first;
    const out = without(true); // #1460: a refused file path at round level
    gh.scanOutbound(() => scanned(out.state, out.body)); // still refused (the owner's own words): fails as before, nothing posted
    return out;
  };
  const check = () => {
    let published = readPublished(gh, pr);
    judge(published);
    if (!sameAsPublished(published, state)) {
      candidate ??= pickCandidate(); // the scan decides what is written BEFORE the last read, so a ruling another machine published during it is judged below, not patched over
      published = readPublished(gh, pr); // the lookup of the write's target, as close to the write as a read can be
      judge(published);
    }
    return published;
  };
  const published = typeof gh.retrying === 'function' ? gh.retrying(check) : check();
  let result;
  let findingsOmitted = false;
  let baseline = mine;
  let held = published.state; // what the PR holds once this returns: the baseline records its content key
  if (sameAsPublished(published, state)) {
    result = { action: 'unchanged' };
    baseline = reviewContentHash(state); // a claim adopted by the check above changed what this copy hashes as
  } else {
    // One PATCH by the id the last read found, or one POST when it found none. A gh without updateComment / createComment (a test fake) falls back to the upsert, which lists again.
    const chosen = candidate ?? pickCandidate();
    const { body, omitted } = chosen;
    baseline = reviewContentHash(chosen.state);
    held = chosen.state;
    findingsOmitted = omitted;
    let r;
    if (published.targetId != null && typeof gh.updateComment === 'function') r = gh.updateComment(published.targetId, MARKERS.triage, body);
    else if (published.targetId == null && typeof gh.createComment === 'function') r = { ...gh.createComment(pr, body), action: 'created' };
    else r = gh.upsertComment(pr, MARKERS.triage, body);
    result = { action: r.action, url: r.url, id: r.id, ...(findingsOmitted ? { findingsOmitted: true } : {}) };
    if (published.state === null || roundsHash(published.state) === roundsHash(chosen.state)) adoptWrittenClaim(root, state, chosen.state);
  }
  writeBaseline(root, pr, baseline, held);
  return result;
}

// A local REDACTED copy (restored from the PR) whose rounds were just written under another hash claim (the full path writes none, the stand-in path computes its own) must hash as what the PR now holds, or the
// final-gate equality can never pass and every retry writes the same comment again. So its claim is made the written one, on disk and in the caller's object (the marker's `stateHash` is read from it).
// Only a copy that is already `redacted` (a full state has no claim to reconcile), and only when the PR held nothing or the very rounds written (a comment that was deleted, or one written without a claim): a PR that
// held OTHER rounds under the claimed hash is the hand-set claim of changed rounds, which stays as it is and never equals the PR (the written copy carries none of it).
function adoptWrittenClaim(root, state, written) {
  if (state?.redacted !== true) return;
  const keys = ['fullHash', 'redactedHash'];
  if (keys.every((k) => state[k] === written[k])) return;
  const apply = (target) => { for (const k of keys) { if (written[k] === undefined) delete target[k]; else target[k] = written[k]; } };
  const local = loadState(root, { cleanup: false });
  if (local?.redacted === true && roundsHash(local) === roundsHash(written)) { apply(local); saveState(root, local); }
  // #1460: the second fallback's rounds are not this copy's (paths left out) but its fullHash is: without the old claim this copy hashes by its own rounds, which is that.
  else if (local?.redacted === true && roundsHash(local) === written.fullHash) { for (const k of keys) delete local[k]; saveState(root, local); }
  apply(state);
}

// The history-loss and stale-publication checks of publishTriage (they throw Fail).
function checkPublication({ published, root, pr, state, replaceGrants }) {
  if (published.state !== null && !sameAsPublished(published, state)) {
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
    // A restored REDACTED copy whose own rounds the PR holds exactly, under the hash ITS OWN write produces (the writer strips inherited claims and derives its own from these rounds, so that is roundsHash(state)):
    // its republish landed but died before adoptWrittenClaim and the baseline (#1469). Another claim on the same redacted rounds is another checkout's publication and falls through, like any other rounds, to the baseline rule.
    // (sameProjection, not equal rounds: the second fallback wrote them without their paths, #1460.)
    if (state?.redacted === true && published.hash === roundsHash(state) && sameProjection(published, state)) {
      adoptWrittenClaim(root, state, published.state);
      if (sameAsPublished(published, state)) return;
    }
    const allowed = readBaseline(root, pr) !== null ? seenByThisCopy(root, pr, published, state) : stateExtends(state, published.state);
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
export function assertPublishedHistory({ gh, pr, state, published = readPublished(gh, pr) }) {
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
 * Does the PR's triage comment hold the same item decisions, and the same Fable passes owed, as `state` (review-context.mjs#decisionsDiff)? A PR with no triage comment holds none to differ from (true); a comment that cannot be read does not
 * confirm anything (false). Read only; GhError is the caller's. Why: assertPublishedHistory passes a copy whose round identities and grants match whatever decisions it holds.
 */
export function decisionsArePublished({ gh, pr, state, published = readPublished(gh, pr) }) {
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
