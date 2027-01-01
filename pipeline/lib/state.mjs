// Review state: one JSON document that survives restarts (.review/state.json) and can be rebuilt
// from the PR's triage comment when the local copy is gone. The only IO in this module is
// loadState/saveState; everything else is pure.
import {
  closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';

const STATE_MARKER = /<!-- claude-pipeline:state:([A-Za-z0-9+/=]+) -->/g;
// A PR comment is at most 64 KiB, so real state is tiny; cap decompression so a hostile comment
// cannot make resume allocate gigabytes.
const MAX_DECODED_BYTES = 8 * 1024 * 1024;
// Windows (AV scanners, indexers) can briefly hold the target open, and rename then fails with a
// transient error. 20 retries x 50 ms is ~1 s of patience before giving up.
const RENAME_RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RENAME_RETRIES = 20;
const RENAME_WAIT_MS = 50;
const STRAY_TMP = /^state\.json\..+\.tmp$/;
const STRAY_TMP_MAX_AGE_MS = 60 * 60 * 1000;

// The newest state format this code understands. A state with a higher `version` was written by a newer pipeline: loadState refuses it and
// decodeFromComment reads it as no state, so an older reader never rules from a state it cannot fully see. Version 2: a Claude ruling or a
// second review wrote it. Version 3: `triage defer-fixes` wrote it (a deferral is a Claude dismissal an installation from before this change
// would leave out of the Rulings block and let Claude reopen). Version 4: the state holds a substitute-reviewed round or second review (a Claude stand-in for
// Codex while its quota was spent) or a budget / governor decision: a pipeline from before the substitute would read it as an ordinary Codex review.
// Every other state stays 1. (The plan 2026-11-11-codex-substitute-reviewer called this "3"; main had already used 3 for the deferral.)
// Version 5: an arbiter ruling or Fable finding carries `final.outOfModel` (a FOLLOW-UP ruled outside a review.threat_models model: an older installation would not hold the
// review back until its issue is filed). Version 6: a final carries `postMax` (an ACCEPT turned into a FOLLOW-UP past review.max_rounds, #374 PR B): a pipeline of version 5 has no filing gate for it.
// Version 7: a final carries `ownerDeferral` (an arbiter / judge ACCEPT the owner deferred to a follow-up, #559): a pipeline of version 6 would not hold the review back until its issue is filed,
// and would quarantine the owner's step on `state show`.
// Version 8 (round discipline 2, PR B): a round's `ownerGrant` carries `askVariant` (the owner's grant came from a click on a new-variant round dialog): an older pipeline cannot re-verify such a grant (it does
// not know the variant), so it must refuse the state loudly instead of misreading it.
// Version 9: a final carries `sameOnBase` (an arbiter dismissal on a review.regression_only_paths file, #559 A2): a pipeline of version 8 would not hold the review back until its FOLLOW-UP is filed,
// and would leave it out of the owner's bound items.
// Version 10: a final carries `postMax.rule === 'cap-low'` (an unbuilt low-severity ACCEPT deferred at the round cap, the owner-approval route): a pipeline of version 9 reads it as an ordinary post-limit follow-up and would merge it
// with no owner "merge" and no Rulings block shown.
// Version 11: a round's `reviewBaseKind` is 'conflict' (#423): its Fable / Codex input depends on the conflict records and the sides file, which a pipeline of version 10 does not write, so an older reader would diff the cached marker tree and certify the round with a kept modify/delete or binary choice unseen.
// Version 12: the state carries `capLoweredFrom` (review.max_rounds was lowered after the state was created, #923): a pipeline of version 11 reads the lowered `maxRounds` as the cap the rounds ran under and
// would accept a legacy round (no admission field) at max + 1 as the automatic extra round, although it ran as an ordinary round under the higher cap.
// Version 13: a round's `arbiter.reviewer` is 'opus' (the later-rounds Opus arbiter, review.later_rounds_reviewer): a pipeline of version 12 would complete that review under the Fable-only rules and read an Opus proof as a Fable one.
// Version 14: a round carries `catchUp` (#716: a conflict round with no own commit that is not counted): a pipeline of version 13 counts it, so its ordinal k is one higher, a grant it consumes is stored with that k and fails verification
// here, and a normal round at the cap reads there as an unadmitted past-cap round.
// Version 15: an item carries `implementedVia: 'base-merge'` (#1155: marked fixed by a clean merge of the default branch, to be confirmed by the next round): a pipeline of version 14 filters confirmations on 'other-files' only, so it reads the item as implemented with nothing to confirm and
// could complete the review after any ordinary round without ever asking about the merge fix.
// Version 16: the state is REDACTED (`redacted: true`, #1424: the triage comment's embedded state with the reviewers' free text replaced by a stand-in, hashing as the full state through `fullHash`): a pipeline of version 15 reads the stand-ins as the findings' text, hashes the redacted rounds directly
// and would quarantine a full local copy on `state show`.
// Version 17: a round carries `testOnly` (#728: the one free small test-only round of a PR, not counted): a pipeline of version 16 counts it, so its ordinal k is one higher, a grant it consumes is stored with that k and
// fails verification here, and a normal round at the cap reads there as an unadmitted past-cap round.
// Version 18: a final carries `sameOnBase` and Claude may still rule it (#1842: it waits for a human, or Claude ruled it): a pipeline of version 17 drops the mark when its claude-ruling rewrites the final, so the dismissal leaves the owner's bound items.
// Version 19: a redacted copy's stand-ins carry a fingerprint of the text they hide (#1459): a pipeline of version 18 would redact them again to the plain form, read every hidden text as changed and quarantine good copies.
// A writer picks the HIGHEST version any feature of the state needs (requiredStateVersion).
export const SUPPORTED_STATE_VERSION = 19;
export const STATE_VERSION_TEXT_FINGERPRINT = 19;
// Is the state a redacted copy whose rounds hold a fingerprinted stand-in? Then the writer lifts the state to STATE_VERSION_TEXT_FINGERPRINT (and only then: plain stand-ins stay readable at 16).
export const stateNeedsFingerprintVersion = (state) => state?.redacted === true && /\(left out #[a-p]{16}\)/.test(JSON.stringify(state.rounds ?? []));
export const STATE_VERSION_CLAUDE = 2;
export const STATE_VERSION_DEFERRAL = 3;
export const STATE_VERSION_SUBSTITUTE = 4;
export const STATE_VERSION_OUT_OF_MODEL = 5;
export const STATE_VERSION_POST_MAX = 6;
export const STATE_VERSION_OWNER_DEFERRAL = 7;
export const STATE_VERSION_SAME_ON_BASE = 9;
export const STATE_VERSION_CAP_LOW = 10;
export const STATE_VERSION_CONFLICT = 11;
export const STATE_VERSION_CAP_LOWERED = 12;
export const STATE_VERSION_OPUS_REVIEWER = 13;
// Does any round store an Opus arbiter pass (arbiter.reviewer 'opus', pending, proven or restored)? Then the writer lifts the state to STATE_VERSION_OPUS_REVIEWER (and only then: a Fable-only state stays readable by old CLIs).
export const stateNeedsOpusVersion = (state) => (Array.isArray(state?.rounds) ? state.rounds : []).some((r) => r?.arbiter?.reviewer === 'opus');
export const STATE_VERSION_BASE_MERGE = 15;
export const STATE_VERSION_REDACTED = 16;
// Is the state a redacted copy (redacted: true)? Then the writer lifts the state to STATE_VERSION_REDACTED (and only then).
export const stateNeedsRedactedVersion = (state) => state?.redacted === true;
// Does any item of the state carry implementedVia 'base-merge'? Then the writer lifts the state to STATE_VERSION_BASE_MERGE (and only then).
export const stateNeedsBaseMergeVersion = (state) => (Array.isArray(state?.rounds) ? state.rounds : []).some((r) => (Array.isArray(r?.items) ? r.items : []).some((i) => i?.implementedVia === 'base-merge'));
export const STATE_VERSION_CATCH_UP = 14;
export const STATE_VERSION_TEST_ONLY = 17;
// Does any round of the state hold the free test-only round (testOnly: true)? Then the writer lifts the state to STATE_VERSION_TEST_ONLY (and only then).
export const stateNeedsTestOnlyVersion = (state) => (Array.isArray(state?.rounds) ? state.rounds : []).some((r) => r?.testOnly === true);
export const STATE_VERSION_SAME_ON_BASE_OPEN = 18;
// Does any final carry the same-on-base mark AND wait for a human or hold a Claude ruling (a cached copy too)? Then the writer lifts the state to STATE_VERSION_SAME_ON_BASE_OPEN (and only then: a settled arbiter mark stays at 9).
export const stateNeedsSameOnBaseOpenVersion = (state) => (Array.isArray(state?.rounds) ? state.rounds : []).some((r) => (Array.isArray(r?.items) ? r.items : []).some((i) => typeof i?.final?.sameOnBase === 'string' && i.final.sameOnBase !== '' && (i.final.needsHuman === true || i.final.by === 'claude' || isPlainObject(i.final.claude))));
// Does any round of the state hold a catch-up round (catchUp: true)? Then the writer lifts the state to STATE_VERSION_CATCH_UP (and only then).
export const stateNeedsCatchUpVersion = (state) => (Array.isArray(state?.rounds) ? state.rounds : []).some((r) => r?.catchUp === true);
// Did review.max_rounds get lowered under this state (lowerCapTo recorded the higher cap it ran under)? Then the writer lifts the state to STATE_VERSION_CAP_LOWERED (and only then).
export const stateNeedsCapLoweredVersion = (state) => state?.capLoweredFrom !== undefined;
// Does any round of the state hold a 'conflict' review base? Then the writer lifts the state to STATE_VERSION_CONFLICT (and only then).
export const stateNeedsConflictVersion = (state) => (Array.isArray(state?.rounds) ? state.rounds : []).some((r) => r?.reviewBaseKind === 'conflict');
// Does any final of the state carry the cap-low rule on its post-max marker (a cached copy too)? Then the writer lifts the state to STATE_VERSION_CAP_LOW (and only then). The rule's name is triage.mjs CAP_LOW_RULE (not imported: that module imports this one).
export const stateNeedsCapLowVersion = (state) => (Array.isArray(state?.rounds) ? state.rounds : []).some((r) => (Array.isArray(r?.items) ? r.items : []).some((i) => i?.final?.postMax?.rule === 'cap-low'));
// Does any final of the state carry the same-on-base mark (a cached copy too)? Then the writer lifts the state to STATE_VERSION_SAME_ON_BASE (and only then).
export const stateNeedsSameOnBaseVersion = (state) => (Array.isArray(state?.rounds) ? state.rounds : []).some((r) => (Array.isArray(r?.items) ? r.items : []).some((i) => typeof i?.final?.sameOnBase === 'string' && i.final.sameOnBase !== ''));
// Does any final of the state carry the owner-deferral mark (the original and a cached copy alike)? Then the writer lifts the state to STATE_VERSION_OWNER_DEFERRAL (and only then).
export const stateNeedsOwnerDeferralVersion = (state) => (Array.isArray(state?.rounds) ? state.rounds : []).some((r) => (Array.isArray(r?.items) ? r.items : []).some((i) => isPlainObject(i?.final?.ownerDeferral)));
export const STATE_VERSION_CLICK_DIALOG = 8;
// Does any round's owner grant carry the click-dialog variant marker? Then the writer lifts the state to STATE_VERSION_CLICK_DIALOG (and only then: legacy-click and typed grants keep their version).
export const stateNeedsClickDialogVersion = (state) => (Array.isArray(state?.rounds) ? state.rounds : []).some((r) => typeof r?.ownerGrant?.askVariant === 'string');
// Does any final of the state carry the post-max marker? Then the writer lifts the state to STATE_VERSION_POST_MAX (and only then: a plain state keeps its version and round-trips unchanged).
export const stateNeedsPostMaxVersion = (state) => (Array.isArray(state?.rounds) ? state.rounds : []).some((r) => (Array.isArray(r?.items) ? r.items : []).some((i) => isPlainObject(i?.final?.postMax)));
// Does any final of the state carry the out-of-model marker? Then the writer lifts the state to STATE_VERSION_OUT_OF_MODEL (and only then: ordinary PRs stay readable by old CLIs).
export const stateNeedsOutOfModelVersion = (state) => (Array.isArray(state?.rounds) ? state.rounds : []).some((r) => (Array.isArray(r?.items) ? r.items : []).some((i) => typeof i?.final?.outOfModel === 'string' && i.final.outOfModel !== ''));
// The state at (at least) `version`: a writer never lowers the version a state already carries.
export const withStateVersion = (state, version) => ({ ...state, version: Math.max(Number.isFinite(state?.version) ? state.version : 1, version) });
const newerThanSupported = (state) => Number.isFinite(state.version) && state.version > SUPPORTED_STATE_VERSION;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// ---- substitute rounds and the sticky risk --------------------------------------------------------------------------------------------------
// A round reviewed first by the substitute (Claude) instead of Codex.
export const isSubstituteRound = (round) => round?.firstReviewer === 'substitute' || isPlainObject(round?.substitute);
// Who gave a second review: 'codex' (no `by`, the first kind), or the pinned Claude substitute that did (R5-5). Anything else that starts with `substitute` reads as plain `substitute`.
export const secondReviewerOf = (sr) => (typeof sr?.by !== 'string' || !sr.by.startsWith('substitute') ? 'codex' : sr.by === 'substitute-opus' || sr.by === 'substitute-fable' ? sr.by : 'substitute');
const isSubstituteSecondReview = (item) => typeof item?.secondReview?.by === 'string' && item.secondReview.by.startsWith('substitute');
// The lowest version that may hold this state, the HIGHEST any feature in it needs: 18 when a same-on-base final waits for a human or is Claude-ruled (stateNeedsSameOnBaseOpenVersion), 16 when the state is a redacted copy (stateNeedsRedactedVersion), 15 when an item is marked fixed by a base merge (stateNeedsBaseMergeVersion), 14 when a round is a catch-up round (stateNeedsCatchUpVersion), 13 when an arbiter round is an Opus one (stateNeedsOpusVersion), 12 when the cap was lowered after the state was created (stateNeedsCapLoweredVersion), 11 when a round's review base is 'conflict' (stateNeedsConflictVersion), 10 when a final carries the cap-low rule (stateNeedsCapLowVersion), 9 when a final carries the same-on-base mark, 8 when a round's owner grant carries the click-dialog variant (stateNeedsClickDialogVersion), 7 when a final carries the owner-deferral mark, 6 when a final carries the post-max marker, 5 when a final carries the out-of-model marker (stateNeedsOutOfModelVersion), else
// 4 when it holds a substitute round / second review or a governor / budget decision, else 1.
export function requiredStateVersion(state) {
  if (stateNeedsFingerprintVersion(state)) return STATE_VERSION_TEXT_FINGERPRINT;
  if (stateNeedsSameOnBaseOpenVersion(state)) return STATE_VERSION_SAME_ON_BASE_OPEN;
  if (stateNeedsTestOnlyVersion(state)) return STATE_VERSION_TEST_ONLY;
  if (stateNeedsRedactedVersion(state)) return STATE_VERSION_REDACTED;
  if (stateNeedsBaseMergeVersion(state)) return STATE_VERSION_BASE_MERGE;
  if (stateNeedsCatchUpVersion(state)) return STATE_VERSION_CATCH_UP;
  if (stateNeedsOpusVersion(state)) return STATE_VERSION_OPUS_REVIEWER;
  if (stateNeedsCapLoweredVersion(state)) return STATE_VERSION_CAP_LOWERED;
  if (stateNeedsConflictVersion(state)) return STATE_VERSION_CONFLICT;
  if (stateNeedsCapLowVersion(state)) return STATE_VERSION_CAP_LOW;
  if (stateNeedsSameOnBaseVersion(state)) return STATE_VERSION_SAME_ON_BASE;
  if (stateNeedsClickDialogVersion(state)) return STATE_VERSION_CLICK_DIALOG;
  if (stateNeedsOwnerDeferralVersion(state)) return STATE_VERSION_OWNER_DEFERRAL;
  if (stateNeedsPostMaxVersion(state)) return STATE_VERSION_POST_MAX;
  if (stateNeedsOutOfModelVersion(state)) return STATE_VERSION_OUT_OF_MODEL;
  const rounds = Array.isArray(state?.rounds) ? state.rounds : [];
  const needs = rounds.some((r) => isSubstituteRound(r) || isPlainObject(r?.governor) || isPlainObject(r?.budget) || (Array.isArray(r?.items) && r.items.some(isSubstituteSecondReview)));
  return needs ? STATE_VERSION_SUBSTITUTE : 1;
}
const withRequiredVersion = (state) => {
  const need = requiredStateVersion(state);
  return need > 1 ? withStateVersion(state, need) : state;
};

export const RISK_LEVELS = Object.freeze(['low', 'medium', 'high']);
const isRisk = (v) => RISK_LEVELS.includes(v);
export const higherRisk = (a, b) => (RISK_LEVELS.indexOf(b) > RISK_LEVELS.indexOf(a) ? b : a);
// The highest risk the PR ever had (it only goes up, so a shrinking diff never brings the cheaper reviewer back). `state.risk` is overwritten each round
// and shown as-is; agent choice and every gate use this. A state from before `maxRisk` existed starts it from state.risk and every round's recorded
// risk, and from 'high' when none of them is readable (fail toward the stronger reviewer).
export function maxRiskOf(state) {
  const known = [state?.maxRisk, state?.risk, ...(Array.isArray(state?.rounds) ? state.rounds.map((r) => r?.risk) : [])].filter(isRisk);
  return known.length === 0 ? 'high' : known.reduce(higherRisk);
}
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// The review.max_rounds in the config may be LOWERED after a state was created (the state copies it once, at creation): a stored cap above
// the configured one is lowered to it, so admission and outcome use the new limit. Never raised; anything else is returned unchanged (#923).
// The cap the rounds ran under is kept as `capLoweredFrom` (the highest one seen, never removed): once the lowered cap is saved, the stored cap alone no longer says an old round ran under a higher one.
export function lowerCapTo(state, configuredMax) {
  const stored = state?.maxRounds;
  if (!Number.isInteger(configuredMax) || configuredMax < 1) return state;
  if (!Number.isInteger(stored) || stored <= configuredMax) return state;
  const from = state.capLoweredFrom;
  // A recorded capLoweredFrom that is present but not an integer in 1..5 is corrupt: it stays as it is, so verifyOwnerGrants refuses it instead of it being replaced by a valid-looking value.
  if (from !== undefined && !(Number.isInteger(from) && from >= 1 && from <= 5)) return { ...state, maxRounds: configuredMax };
  return { ...state, maxRounds: configuredMax, capLoweredFrom: Math.max(stored, from ?? 0) };
}

export function emptyState({ repo, host, pr, prNode, branch, risk, lightLane = false, maxRounds = 3 }) {
  return {
    version: 1,
    repo,
    ...(typeof host === 'string' && host !== '' ? { host } : {}), // the GitHub server `repo` is on (owner/name alone is another repository on another server); older states have none
    pr,
    ...(typeof prNode === 'string' && prNode !== '' ? { prNode } : {}), // GitHub's permanent id of the PR (names can be reused or renamed): what `P cost` compares; older states have none
    branch,
    risk: risk ?? null,
    lightLane: lightLane === true,
    maxRounds,
    currentContentHash: '',
    rounds: [],
  };
}

const stateFile = (dir) => join(dir, '.review', 'state.json');

// A crashed save can leave state.json.<pid>.<id>.tmp behind. One that is over an hour old cannot be
// a write in progress, so it is safe to delete. Best effort: failing to clean never fails a load.
function removeStrayTmpFiles(reviewDir) {
  let names;
  try {
    names = readdirSync(reviewDir);
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of names.filter((n) => STRAY_TMP.test(n))) {
    try {
      if (now - statSync(join(reviewDir, name)).mtimeMs > STRAY_TMP_MAX_AGE_MS) rmSync(join(reviewDir, name), { force: true });
    } catch {
      /* raced with another process, or not ours to remove */
    }
  }
}

// cleanup: false (P merge --dry-run) reads without deleting stray tmp files: a dry run writes and removes nothing.
export function loadState(dir, { cleanup = true } = {}) {
  const file = stateFile(dir);
  if (cleanup) removeStrayTmpFiles(join(dir, '.review'));
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  // Not null: a caller that treats "no state" as "start fresh" would silently overwrite real history.
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`corrupt review state at ${file}: ${err.message}`);
  }
  if (!isPlainObject(parsed)) throw new Error(`corrupt review state at ${file}: expected a JSON object`);
  if (newerThanSupported(parsed)) {
    throw new Error(`corrupt review state at ${file}: it is format version ${parsed.version}, this pipeline supports up to ${SUPPORTED_STATE_VERSION} (a newer pipeline wrote it): update the pipeline`);
  }
  return parsed;
}

function renameWithRetry(from, to, rename, sleep) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      rename(from, to);
      return;
    } catch (err) {
      if (!RENAME_RETRYABLE.has(err.code) || attempt >= RENAME_RETRIES) throw err;
      sleep(RENAME_WAIT_MS);
    }
  }
}

// Write a sibling tmp file, fsync it, then rename over the target: readers see the old or the
// new state, never half of one, and a crash mid-write leaves the old state intact.
export function saveState(dir, state, { rename = renameSync, sleep = sleepSync } = {}) {
  const reviewDir = join(dir, '.review');
  mkdirSync(reviewDir, { recursive: true });
  const file = stateFile(dir);
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    const data = `${JSON.stringify(withRequiredVersion(state), null, 2)}\n`;
    const fd = openSync(tmp, 'w');
    try {
      writeSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameWithRetry(tmp, file, rename, sleep);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

// base64 never contains "--", so the payload cannot terminate the HTML comment early.
export function encodeForComment(state) {
  return `<!-- claude-pipeline:state:${gzipSync(Buffer.from(JSON.stringify(withRequiredVersion(state)))).toString('base64')} -->`;
}

// The state in the comment's LAST marker, or null for bad data of any kind (never an exception): resume must fall back to a fresh review,
// not crash on someone's edited comment. The LAST marker wins so that quoted or forged markers earlier in a body cannot override the real one
// the pipeline writes at the end. Its version is NOT judged here (decodeFromComment / newerFormatInComment do).
function decodeLastMarker(body) {
  if (typeof body !== 'string') return null;
  const matches = [...body.matchAll(STATE_MARKER)];
  if (matches.length === 0) return null;
  try {
    const raw = gunzipSync(Buffer.from(matches.at(-1)[1], 'base64'), { maxOutputLength: MAX_DECODED_BYTES });
    const state = JSON.parse(raw.toString('utf8'));
    // Anything that is not recognisably a review state (an array of rounds, a real PR number) is
    // treated as garbage, so a hand-edited comment cannot feed resume a half-made state.
    return isPlainObject(state) && Array.isArray(state.rounds) && Number.isInteger(state.pr) && state.pr > 0 ? state : null;
  } catch {
    return null;
  }
}

// A state of a version this installation does not read is null here, like any other bad data (newerFormatInComment tells the two apart).
export function decodeFromComment(body) {
  const state = decodeLastMarker(body);
  return state !== null && !newerThanSupported(state) ? state : null;
}

// The comment's last marker holds a real review state written by a NEWER pipeline: { version, pr }; null for anything else (damaged, readable, no marker).
// Publishing over it would erase history this install cannot read, so callers refuse and say "update the pipeline", never "restore" or "publish".
export function newerFormatInComment(body) {
  const state = decodeLastMarker(body);
  return state !== null && newerThanSupported(state) ? { version: state.version, pr: state.pr } : null;
}

// reviewBase / reviewBaseKind: what the round was actually diffed against (see git.mjs#effectiveReviewBase); baseOnly: the
// round only merged the base branch in, so Codex did not run. Each is recorded only when given.
// resolutionOnly: the round is only how a conflict with the base branch was resolved (git.mjs#resolutionReviewBase); it is a
// real review but does not count toward the round cap. reviewBaseKind 'conflict' (git.mjs#conflictReviewBase): a COUNTED round on the PR's own changes plus the evidence of how each
// conflict was resolved; it keeps conflicted / conflictedCount and records (the conflicts that are not plain text) the same way and has no resolutionOnly. conflicted (at most 50 paths) / conflictedCount / blocks (at most 50:
// { path, block, droppedTheirs }, dropped blocks first) describe that resolution, with blockCount / blocksWithDrops /
// droppedTheirsTotal counted over ALL blocks (the stored list may be cut); ensureReviewBase needs conflicted to rebuild the base elsewhere.
// fableRefresh: the round only re-runs the Fable pass on a head whose Fable proof is below MIN_FABLE (commands/state.mjs fable-refresh): no Codex, no items of its own
// until Fable raises findings, and it never counts toward the round cap. Its Fable pass reviews the whole PR (arbiter.mjs#writeFableDiff).
// catchUp (#716): a fully reviewed 'conflict' round that only caught the PR up with the base branch (no own commit since the last reviewed head); like resolutionOnly it never counts toward the cap.
// Unlike fableRefresh it lifts the state to STATE_VERSION_CATCH_UP: an older installation that ignored the key would count the round, and its ordinal k (owner grants, the gate) would then disagree with this one's.
// testOnly (#728): the PR's ONE free small test-only round (review-round.mjs#isFreeTestRound: its own changes touch integrity.test_globs files only, at most review.effort.small_fix_lines lines): reviewed in full, never counted, lifts the state to STATE_VERSION_TEST_ONLY.
// fableRequired: the round's second reviewer is the Fable pass (triage.mjs#fablePendingRounds), with fableReasons and the
// sensitivePaths it was told to attack. forkPoint: the PR's merge base at this round (the whole-PR range starts there).
// codexModel: the model Codex was run with. promptSha256: sha256 (hex) of the exact prompt bytes sent to Codex (the round's prompt.md).
// admission: which rule let a COUNTED round start, 'normal' | 'auto-extra' | 'owner' (recorded on every new counted round, never on a
// baseOnly / resolutionOnly / fableRefresh one; an ownerGrant implies 'owner'). ownerGrant: { grantId, k, quote, ownerTs } of the owner's extra-round
// record that admitted it (hooks/lib/owner-go.mjs claimGrantMarkers; the final gate re-verifies it against the record and its marker).
// confirmFixed: the ids (a base-merge item as '<id>@<pinned merge sha>', so only the mark the prompt named is confirmed) of accepted items marked implemented through other files (item.implementedVia 'other-files', or 'base-merge') that this round's prompt
// asked Codex to confirm; recorded only when there are some, so an ordinary round is unchanged. review-complete needs every such item to appear
// in the confirmFixed of a round later than the item's implementedAfterRound (triage.mjs#reviewEligibilityProblems).
// firstReviewer: 'substitute' when the Claude stand-in reviewed the round instead of Codex; substitute: { agent, models, reason, resetAt, outageAt, proof ... }
// (no codexModel then). wholePr: the round reviewed the whole PR (reviewBase is its merge base), patchSha256: sha256 of the patch it reviewed. risk: this round's
// risk assessment (the state's maxRisk is the highest of them). governor / budget: the Codex-spend decision that sent the round to the substitute, or (governor)
// that lowered a Codex round's effort. effort: the effort a Codex round ran at.
// Any of substitute / governor / budget makes the saved state version 4 (STATE_VERSION_SUBSTITUTE).
// resolutionIneligible: the short code (history-nonmerge, extra-files, ...) of why a conflict resolution was tried and refused, so the round reviewed the whole PR (a counted
// round); telemetry for `stats rounds` only. An older installation ignores an unknown round key (no per-round validation, rounds are copied as they are), so no version bump.
// A round recorded before this field existed has none: stats reads a whole-PR round without it as `unknown`, never as "no failure".
// escalated: true on a round that reviewed the whole PR because the judge lane now needs Fable (not because a conflict resolution was refused); stats then reads a whole-PR round with no
// resolutionIneligible as no refusal. Telemetry only, no version bump (same reason as resolutionIneligible).
// trustedConfigSha: the commit whose committed .claude/pipeline.yml is the TRUSTED config of this round (the default branch's fork point, risk.mjs#trustedBase), which
// review.threat_models are read from; null = pinned as unavailable (no model applies). Absent only on a round written before it existed (arbiter needed then pins it once).
export function addRound(state, {
  n, fromHead, toHead, contentHashAtToHead, items, reviewBase, reviewBaseKind, baseOnly, resolutionOnly, conflicted, conflictedCount, records, blocks, blockCount, blocksWithDrops, droppedTheirsTotal, forkPoint, codexModel, promptSha256, fableRequired, fableReasons, sensitivePaths, admission, ownerGrant, confirmFixed, fableRefresh, catchUp, testOnly,
  firstReviewer, substitute, wholePr, patchSha256, risk, governor, budget, effort, trustedConfigSha, resolutionIneligible, escalated, hardStopRules,
}) {
  if (!Array.isArray(items)) throw new Error(`round ${n}: items must be an array`);
  if (state.rounds.some((r) => r.n === n)) throw new Error(`round ${n} already exists in the review state`);
  const counted = baseOnly !== true && resolutionOnly !== true && fableRefresh !== true && catchUp !== true && testOnly !== true;
  const how = ownerGrant === undefined ? admission : 'owner';
  // maxRisk: what the state knew (legacy states: maxRiskOf, fail toward high) raised by this round; a brand-new state with no risk anywhere records none.
  const seen = state.rounds.length > 0 || isRisk(state.maxRisk) || isRisk(state.risk) ? maxRiskOf(state) : undefined;
  const maxRisk = [seen, risk].filter(isRisk).reduce((a, b) => higherRisk(a, b), undefined) ?? undefined;
  return withRequiredVersion({
    ...state,
    ...(maxRisk === undefined ? {} : { maxRisk }),
    rounds: [...state.rounds, {
      n, fromHead, toHead, ...(reviewBase === undefined ? {} : { reviewBase, reviewBaseKind }), contentHashAtToHead,
      ...(forkPoint === undefined ? {} : { forkPoint }), ...(codexModel === undefined ? {} : { codexModel }),
      ...(promptSha256 === undefined ? {} : { promptSha256 }),
      ...(isRisk(risk) ? { risk } : {}),
      ...(firstReviewer === undefined ? {} : { firstReviewer }),
      ...(substitute === undefined ? {} : { substitute: structuredClone(substitute) }),
      ...(wholePr === true ? { wholePr: true } : {}),
      ...(patchSha256 === undefined ? {} : { patchSha256 }),
      ...(typeof effort === 'string' ? { effort } : {}),
      ...(governor === undefined ? {} : { governor: structuredClone(governor) }),
      ...(budget === undefined ? {} : { budget: structuredClone(budget) }),
      ...(trustedConfigSha === undefined ? {} : { trustedConfigSha }),
      ...(typeof resolutionIneligible === 'string' && resolutionIneligible !== '' ? { resolutionIneligible } : {}),
      ...(escalated === true ? { escalated: true } : {}),
      ...(Array.isArray(hardStopRules) ? { hardStopRules: [...hardStopRules] } : {}),
      ...(baseOnly === true ? { baseOnly: true } : {}),
      ...(fableRefresh === true ? { fableRefresh: true } : {}),
      ...(catchUp === true ? { catchUp: true } : {}),
      ...(testOnly === true ? { testOnly: true } : {}),
      ...(Array.isArray(confirmFixed) && confirmFixed.length > 0 ? { confirmFixed: [...confirmFixed] } : {}),
      ...(counted && how !== undefined ? { admission: how } : {}),
      ...(counted && ownerGrant !== undefined ? { ownerGrant: structuredClone(ownerGrant) } : {}),
      ...(resolutionOnly === true
        ? {
          resolutionOnly: true, conflicted: structuredClone(conflicted ?? []), conflictedCount: conflictedCount ?? (conflicted ?? []).length,
          blocks: structuredClone(blocks ?? []),
          ...(Number.isInteger(blockCount) ? { blockCount, blocksWithDrops, droppedTheirsTotal } : {}),
        }
        : {}),
      // A 'conflict' round (git.mjs#conflictReviewBase): the conflicted paths (at most 50), their count and the records of the conflicts that are not plain text; ensureReviewBase re-runs the full admission from the round's commits, not from these.
      ...(reviewBaseKind === 'conflict' && reviewBase !== undefined
        ? { conflicted: structuredClone(conflicted ?? []), conflictedCount: conflictedCount ?? (conflicted ?? []).length, records: structuredClone(records ?? []) }
        : {}),
      ...(fableRequired === true ? { fableRequired: true, fableReasons: [...(fableReasons ?? [])], sensitivePaths: [...(sensitivePaths ?? [])] } : {}),
      items: structuredClone(items),
    }],
  });
}

// Replace items of round n by id and keep the rest, so a caller can pass either the whole
// updated list or just the items it changed. Unknown ids are appended.
export function updateItems(state, n, items) {
  const at = state.rounds.findIndex((r) => r.n === n);
  if (at < 0) throw new Error(`round ${n} not found in the review state`);
  const merged = state.rounds[at].items.map((existing) => {
    const update = items.find((i) => i.id === existing.id);
    return update ? structuredClone(update) : existing;
  });
  const known = new Set(merged.map((i) => i.id));
  for (const item of items) {
    if (!known.has(item.id)) {
      known.add(item.id);
      merged.push(structuredClone(item));
    }
  }
  const rounds = state.rounds.map((r, i) => (i === at ? { ...r, items: merged } : r));
  return withRequiredVersion({ ...state, rounds });
}
