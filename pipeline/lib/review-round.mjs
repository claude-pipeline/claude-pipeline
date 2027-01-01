// The shared half of a review round: everything that decides whether a round may be recorded and then records it, with no
// reviewer in it. `P codex-review` runs a round as admitRound -> (build the prompt: roundPrompt) -> ask Codex -> recordRound; a
// second reviewer (the Claude substitute while Codex is out of quota) calls the same two functions, so round order, the base
// rule, the round cap, owner grants, the conflict-resolution proof and the state write cannot drift between the two paths.
//
//  admitRound   the pre-run admission, before the reviewer is asked anything: round order (round-order / state-pr-mismatch), the PR on
//               GitHub (exit 3 `github` when unreachable), the base rule (base-mismatch), risk / light lane / reviewer, the range that is
//               shown (merge base, previous head, merge-from-base left out, resolution-only), baseOnly, empty-range, the round cap and the
//               owner grant lookup (round-cap). Writes .review/round-R/diff.patch. Nothing about the round is saved yet.
//  recordRound  the final admission under the per-PR review lock once the reviewer has answered (the lock is not held while a reviewer
//               runs): the state is read again, round order / cap / base are re-checked, the head must not have moved, a
//               resolution-only waiver is proven again, the owner grant is claimed as the last step before the state is saved, prior
//               rulings are reused, addRound, codex.json / codex.md are written and the state is saved.
//
// Reviewer-specific facts go in `roundFields` (spread into the stored round after the range fields: today `codexModel` and
// `promptSha256`; a substitute passes `firstReviewer` / `substitute` and no codexModel). The module never reads them back.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { EXIT } from './cli.mjs';
import { assignIds, buildReviewPrompt, largeBinaryNote, renderFindingsMarkdown } from './codex.mjs';
import { Fail } from './cmd-common.mjs';
import {
  GitError, conflictReviewBase, diffFiles, effectiveReviewBase, git, hasOriginRemote, headSha, isAncestor, mergeBase, resolutionReviewBase, reviewPatch, showFile,
} from './git.mjs';
import { createGitHub } from './github.mjs';
import { assertPublishedHistory, decisionsArePublished, readPublished } from './review-publish.mjs';
import { isRateLimited } from './gh-retry.mjs';
import { GhError } from './proc.mjs';
import { displayOnlyFor, isSensitivePath, prBaseBranch, rateBranch, regressionOnlyFor, threatModelsFor, trustedBase, trustedDefaultBranch } from './risk.mjs';
import { matchAny } from './glob.mjs';
import { DEFAULTS, EFFORTS, EFFORT_LANES, baseConfigAt } from './config.mjs';
import { addRound, emptyState, higherRisk, loadState, lowerCapTo, maxRiskOf, saveState } from './state.mjs';
import { baseEffort, codexSpend, decideRoute, protectedKindsFor, wholePrOwed } from './review-route.mjs';
import { readWeeklyUsage } from './codex-usage.mjs';
import { pastApprovalFirst } from './owner-grants.mjs';
import { confirmedAfterMark, linkDeferredFollowups, reuseRuled, reviewedRoundCount, roundAdmission, roundOutcome, ruledCacheFrom } from './triage.mjs';
import { clickNotes } from '../hooks/lib/owner-go-click.mjs';
import { claimGrantMarkers, grantIdOf, ownerGrantConfigDirHint, ownerGrantedRounds, ownerGrantGap } from '../hooks/lib/owner-go.mjs';
import {
  allItems, currentContentHash, ensureRoundDir, excerptWindow, fetchOriginBranch, refreshTrustedDefault, reviewBaseRef, roundDir, setAsideRemedy, withReviewLock, withRouteLock, writeFileAtomic, writeJson,
} from './review-context.mjs';

// What the prompt and the stored round carry of a proven resolution. The lists are cut to 50 (dropped blocks first, so a cut never
// hides a drop); the totals are over ALL blocks and travel with them, so nothing downstream has to count a truncated list.
export const resolutionSummary = (r) => ({
  conflicted: r.conflicted.slice(0, 50),
  conflictedCount: r.conflictedCount,
  blocks: [...r.blocks.filter((b) => b.droppedTheirs > 0), ...r.blocks.filter((b) => b.droppedTheirs === 0)].slice(0, 50),
  blockCount: r.blockCount,
  blocksWithDrops: r.blocksWithDrops,
  droppedTheirsTotal: r.droppedTheirsTotal,
});

// Exit 3: the reviewer or GitHub could not deliver. Never "found nothing".
export const unavailable = (reason, extra = {}) => new Fail(EXIT.UNAVAILABLE, { ok: false, unavailable: true, reason, ...extra });

// A COUNTED round builds on the PUBLISHED history: refuse before the reviewer runs (and again under the final lock) when this copy lacks a published round
// or grant (stale-history), holds rounds the PR lacks (unpublished-history), or the triage comment cannot be read (history-unreadable). A PR with no triage
// comment passes; a base-only or resolution-only round (it does not count, and its waiver rests on the git history alone) is not checked. A catch-up round is: its waiver is read from the local state's accepted items, so it rests on the published history.
export const checkPublished = ({ gh, pr, state, flags }) => {
  if (flags.baseOnly || flags.resolutionOnly) return;
  try {
    assertPublishedHistory({ gh, pr, state });
  } catch (err) {
    // rateLimited: the caller (codex-review, #1564) may wait the limit out OUTSIDE every lock and run the round again; waiting here would hold the locks.
    if (err instanceof GhError) throw unavailable('github', { error: 'unavailable', message: err.message, ...(isRateLimited(err) ? { rateLimited: true } : {}) });
    throw err;
  }
};

// The catch-up and test-only waivers also rest on the local item decisions (no accepted or unruled item, no Fable pass owed); a copy whose decisions or proven passes are not the PR's published ones (another checkout ruled meanwhile,
// or a pass proven here is not published) cannot prove that, so its round counts (false). GhError is exit 3, as checkPublished.
export const decisionsPublished = ({ gh, pr, state }) => {
  try {
    return decisionsArePublished({ gh, pr, state });
  } catch (err) {
    if (err instanceof GhError) throw unavailable('github', { error: 'unavailable', message: err.message, ...(isRateLimited(err) ? { rateLimited: true } : {}) }); // (rateLimited: as checkPublished, #1564)
    throw err;
  }
};

// What admission would certainly answer for the next round, asked before the owner is (#716, #1646, #1708, #1750, #1751): -> 'catch-up' | 'test-only' (certainly free) | null (the ask stays). It THROWS admission's own Fail when admission would certainly refuse this head, so no click is asked for a round that cannot run:
// `empty-range` (every PR kind, whatever was predicted), then `history-unreadable` (a triage comment nothing can decode, whatever was predicted), then, for an otherwise free round only, `stale-history` / `unpublished-history` (each with its remedy), never a silent null that would send an ask from a stale checkout.
// `predicted` (the same free values) is what round-status.mjs#predictNextRound said: it models the PR as targeting the trusted default branch with no judge-to-Fable escalation and assumes, for a free test round only (admission's roundConfigs needs it, a catch-up reads no config), that the trusted default-branch config is readable and agrees with the working tree (rateBranch's baseConfig.ok) and reads only its own copy of the decisions;
// admission (admitRound) reads the PR's real base branch, the escalation and the published history. On a PR that targets the default branch a free prediction stands only when all of those agree, with the same inputs admission uses.
// On a PR that targets another branch (a stack) admission leaves nothing out of the range (classifyReview trusted: false) and admits the free test-only round only, so that range is measured here from git, whatever was predicted (a base-only or conflict prediction included). Anything unreadable or uncertain (GitHub, git, an unanchored default branch) is null: the ask then stays, worded as conditional.
// With nothing predicted, the trusted default branch (risk.mjs#trustedDefaultBranch, as admission reads it) as the PR's base and no sign of an empty range (reviewsNothing's cheap part) nothing is fetched or rated: only an unneeded prompt can follow from that shortcut, never an unneeded waiver. Reads git and GitHub, writes nothing.
export async function certainFreeRound({ root, config, gh, pr, state, head, predicted }) {
  let published = null; // (the triage comment, read once; null: GitHub could not be read, so nothing is said from it)
  try {
    published = readPublished(gh, pr);
  } catch { /* the ask stays */ }
  let free = predicted;
  let empty = false;
  try {
    const view = gh.prView(pr, ['baseRefName']);
    const wholePr = state.rounds.length > 0 && wholePrOwed(state);
    // (the cheap part: the base is the last round's head unless a whole-PR round is owed, which is never empty; escalation, base-only and an owed confirmation can only make it not empty. It only decides whether to fetch: a stale
    // origin default branch can hide an empty range, so the full check below runs on every path that fetched)
    const mayBeEmpty = reviewsNothing({ root, config, state, base: requiredBase(state, null), head, baseOnly: false, wholePr, escalated: false, baseMergeOwed: [] });
    if (predicted !== null || mayBeEmpty || view.baseRefName !== trustedDefaultBranch(root, config).branch) {
      const o = { cwd: root };
      const { prBase, forkPoint } = resolveForkPoint({ root, config, view, head });
      const rated = await rateBranch({ root, head, config, prBase, base: forkPoint });
      const stacked = prBase !== rated.defaultBranch;
      const escalated = state.rounds.length > 0 && state.reviewer === 'judge' && rated.reviewer === 'fable';
      const base = requiredBase(state, forkPoint);
      // (the proofs of a free resolution round are not run: they never make a range base-only)
      const range = classifyReview({ state, wholePr, base, forkPoint, trusted: !stacked && rated.untrusted === null, escalated, head, tryResolution: () => ({ ineligible: 'not tried' }) }, o);
      const { review, conflict, baseMergeOwed } = range;
      if (rated.untrusted !== null) free = null;
      else {
        empty = reviewsNothing({ root, config, state, base, head, baseOnly: isBaseOnly(range, reviewPatch(review.base, head, o)), wholePr, escalated, baseMergeOwed });
        if (escalated || ((stacked || predicted === 'test-only') && rated.baseConfig?.ok !== true)) free = null;
        else if (stacked) free = isFreeTestRound({ state, review, conflict, largeBinaries: reviewPatch(review.base, head, o).skipped, baseMergeOwed, head, configs: roundConfigs(config, rated, root) }, o) ? 'test-only' : null;
      }
    } else free = null;
  } catch {
    free = null;
    empty = false;
  }
  if (empty) throw emptyRangeFail(state); // (admission's order: an empty range is refused before the history is read)
  if (published === null || (free === null && !published.undecodable)) return null;
  assertPublishedHistory({ gh, pr, state, published });
  return decisionsArePublished({ gh, pr, state, published }) ? free : null;
}

// Would this round review nothing (admission's `empty-range`; the why is at its use in admitRound)? Shared with certainFreeRound, so no round is promised or asked for on a range admission refuses.
function reviewsNothing({ root, config, state, base, head, baseOnly, wholePr, escalated, baseMergeOwed }) {
  if (!state || !allItems(state).some((i) => i.final?.decision === 'ACCEPT')) return false;
  if (baseOnly || wholePr || (escalated && roundOutcome(state).newAccepted.length === 0) || baseMergeOwed.length > 0) return false;
  return base === head || currentContentHash(root, config) === state.rounds.at(-1)?.contentHashAtToHead;
}

// Admission's `empty-range` refusal of the next round, shared with certainFreeRound so round-request answers in the very same words.
function emptyRangeFail(state) {
  const round = state.rounds.length + 1;
  const waiting = roundOutcome(state).newAccepted;
  const last = state.rounds.at(-1).n;
  return new Fail(EXIT.USAGE, {
    ok: false, error: 'empty-range',
    message: waiting.length > 0
      ? `round ${round} would review nothing: the branch content has not changed since round ${last}, and these accepted items still need a fix: commit the fix for ${waiting.join(', ')} first`
      : `round ${round} would review nothing: nothing new to review: the content is what round ${last} reviewed; if that round was clean, review-complete uses it`,
  });
}

// Only the base branch was merged in since the last round: there is nothing of the PR's own to review (classifyReview's answer and its reviewPatch).
const isBaseOnly = ({ review, baseMergeOwed }, { patch, skipped }) => baseMergeOwed.length === 0 && review.kind === 'synthetic' && patch === '' && skipped.length === 0;

export const headMoved = () => new Fail(EXIT.USAGE, { ok: false, error: 'head-moved', message: 'HEAD moved while Codex was reviewing; run the round again' });

// The review state on disk (null when there is none); a state that cannot be read is exit 2, never "start fresh".
export const readReviewState = (root) => {
  try {
    return loadState(root);
  } catch (err) {
    throw new Fail(EXIT.USAGE, { ok: false, error: 'state', message: err.message });
  }
};

// Is this the next round of this PR's review? Run before the reviewer and again under the lock afterwards (the cap: see checkCap).
export const checkRound = (st, { pr, round }) => {
  if (st && st.pr !== pr) {
    throw new Fail(EXIT.USAGE, {
      ok: false, error: 'state-pr-mismatch', message: `.review/state.json belongs to PR #${st.pr}, not #${pr}.${setAsideRemedy(st.pr)}`,
    });
  }
  const expected = (st?.rounds.length ?? 0) + 1;
  if (round !== expected) {
    const exists = st?.rounds.some((r) => r.n === round);
    throw new Fail(EXIT.USAGE, {
      ok: false, error: 'round-order',
      message: exists ? `round ${round} already exists in the review state` : `next round is ${expected}, not ${round}`,
    });
  }
};

// Round 1 starts at the PR's merge base; every later round starts where the previous one ended.
// When a whole-PR round is owed (review-route.mjs#wholePrOwed: an Opus substitute round came before the PR's risk rose to high) it starts at the merge base too.
// The base a round must use: the single rule checkBase enforces and `pipeline round codex` defaults to.
export const requiredBase = (st, forkPoint) => {
  const last = st?.rounds.at(-1);
  return last && !wholePrOwed(st) ? last.toHead : forkPoint;
};
// What `codex-review --plan` prints: `base` is the base the NEXT admitted round must use (requiredBase, the one rule checkBase enforces, so `--base <plan.base>` is admitted); `reviewBase` / `reviewBaseKind` are the
// start and kind of the range the round actually REVIEWS (a merge from main can make that the fork point or a synthetic merge-tree id: never a value `--base` takes).
export const planRange = (adm) => ({ base: requiredBase(adm.state, adm.forkPoint), reviewBase: adm.review.base, reviewBaseKind: adm.review.kind });
export const checkBase = (st, { round, base, forkPoint }) => {
  const last = st?.rounds.at(-1);
  const owed = last !== undefined && wholePrOwed(st);
  const required = requiredBase(st, forkPoint);
  if (base !== required) {
    throw new Fail(EXIT.USAGE, {
      ok: false, error: 'base-mismatch',
      message: owed
        ? `round ${round} must review the whole PR (an Opus substitute reviewed an earlier round, then the PR's risk rose to high): --base must be its merge base ${required}, not ${base}`
        : last
        ? `round ${round} must start at the previous round's toHead ${required}, not ${base}`
        : `round 1 must review the whole PR: --base must be its merge base ${required}, not ${base}`,
    });
  }
};

// The round cap counts reviewed rounds only, so it waits until baseOnly / resolutionOnly are known (before anything is written for the round).
// An owner grant is looked up only when ordinary admission does not cover the round, and only in chat mode (label mode never grants).
// The lookup is the owner's records for this PR on github.com (the gh repo), any head: roundAdmission compares the head itself.
// The gh repo is resolved eagerly in admitRound, in chat mode, before any admission check: roundAdmission swallows what the lookup throws
// (no grant), so a GitHub failure here would otherwise read as a round-cap refusal instead of exit 3.
const ownerRecords = (c, k) => {
  if (c.config.owner_approval !== 'chat') return [];
  if (c.ghRepo.host !== 'github.com') return [];
  return ownerGrantedRounds({ repo: c.ghRepo.slug, pr: c.pr, k, anyHead: true }).map((r) => ({ grantId: grantIdOf(r), head: r.head, quote: r.prompt }));
};
const reviewedAdmission = ({ baseOnly, resolutionOnly, catchUp, testOnly }) => (baseOnly || resolutionOnly || catchUp || testOnly ? 'uncounted' : 'normal');
const admit = (c, st, flags) => (st
  ? roundAdmission(lowerCapTo(st, c.config.review.max_rounds), c.round, { ...flags, head: c.head, grants: (k) => ownerRecords(c, k) })
  : { admission: reviewedAdmission(flags), problem: null });
// Why (#472): the round-cap refusal also says what became of an owner click on the extra-round dialog (waiting for its transcript entry, refused, or recorded for a round already used), so the agent
// neither asks again for a click that is only waiting nor reads "no grant" over it. '' when there is nothing to say; never throws.
const pendingClickNotes = (c) => {
  try {
    if (c.config.owner_approval !== 'chat' || c.ghRepo?.host !== 'github.com') return '';
    const notes = clickNotes({ repo: c.ghRepo.slug, prs: [c.pr], kinds: ['round'] });
    return notes.length > 0 ? `; ${notes.join('; ')}` : '';
  } catch {
    return '';
  }
};
// #128: an extra round recorded for this PR whose prompt cannot be confirmed as the owner's grants nothing; the refusal says so (and, R2-F3, says the config dir must be a .claude* folder under the home when that may be the reason).
const unconfirmedGrant = (c, st) => {
  try {
    if (c.config.owner_approval !== 'chat' || c.ghRepo?.host !== 'github.com') return '';
    const q = { repo: c.ghRepo.slug, pr: c.pr, k: reviewedRoundCount(st) + 1, anyHead: true };
    if (ownerGrantGap(q) !== 'provenance') return '';
    const hint = ownerGrantConfigDirHint(q);
    return `; an extra round is recorded for this PR, but it cannot be confirmed as typed by the owner (it may have been typed while the agent was still working)${hint ? ` (${hint})` : ''}: run \`P triage round-request\` again, show its FRESH closing lines, and ask the owner to type "extra round" again after the reply ends`;
  } catch {
    return '';
  }
};
// Returns the admission ('normal' | 'uncounted' | 'extraRound' | 'owner'); a refused round is exit 2 round-cap.
export const checkCap = (c, st, flags, { already = false } = {}) => {
  const { admission, problem } = admit(c, st, flags);
  // An owner's extra round is not admitted (and its grant not consumed) while an earlier round that ran under a higher cap still needs the owner's approval: that history would keep failing the gate (#923).
  if (st && c.config.owner_approval === 'chat' && (problem || admission === 'owner')) {
    const first = pastApprovalFirst(st, { maxRounds: c.config.review.max_rounds, repo: c.ghRepo?.slug, pr: c.pr, round: c.round });
    if (first !== null) throw new Fail(EXIT.USAGE, { ok: false, error: 'round-cap', message: first });
  }
  // resolutionIneligible: why the free (resolution-only) round was refused, when one was tried (it is computed before the cap).
  if (problem) {
    throw new Fail(EXIT.USAGE, {
      ok: false, error: 'round-cap',
      message: (already ? `the owner's extra round was already used (grant already used): ${problem}` : problem) + unconfirmedGrant(c, st) + pendingClickNotes(c),
      ...(c.resolutionIneligible === undefined ? {} : { resolutionIneligible: c.resolutionIneligible }),
    });
  }
  return admission;
};

// The merge base of the whole PR: where the PR forked from the branch it targets (origin/<base> when it exists). GitHub's answer wins; without one the PR is read as
// targeting the TRUSTED default branch (risk.mjs#prBaseBranch), never the working-tree config's default_branch, which the PR can edit (#398). When that fallback is needed and the
// default branch could not be anchored on the remote (an origin remote that did not answer), the working tree's value is the PR's to choose: exit 3 rather than let it set the range (S1).
// `view` is the PR as GitHub names it ({baseRefName}); `head` a full SHA. -> { prBase, forkPoint }. Shared by admitRound and `pipeline round codex` (the base it defaults to).
export function resolveForkPoint({ root, config, view, head }) {
  const o = { cwd: root };
  const { branch: prBase, untrusted: prBaseUntrusted } = prBaseBranch(view, root, config);
  if (prBaseUntrusted !== null) {
    throw unavailable('github', { error: 'unanchored-base', message: `GitHub did not name the PR's base branch, and ${prBaseUntrusted}` });
  }
  // Best effort: a fresh origin/<base> is what "merged in from the base branch" is measured against. Offline, no remote or a
  // slow one just means the cached ref is used.
  fetchOriginBranch(root, prBase);
  // The trusted fork point (rateBranch, the model, the lanes) is measured from origin/<default branch>, which is not the PR's base for a stack: refresh it too (R2-F1).
  refreshTrustedDefault(root, config, { except: prBase });
  return { prBase, forkPoint: mergeBase(reviewBaseRef(root, config, prBase), head, o) };
}

// The range a round uses when the caller names none: the base the admission would demand and the checked-out HEAD. Reads the PR from GitHub (exit 3 `github` when unreachable).
export function defaultRoundRange({ root, config, ctx, pr, state }) {
  let view;
  try {
    view = createGitHub({ cwd: root, env: ctx.env }).prView(pr, ['baseRefName']);
  } catch (err) {
    if (err instanceof GhError) throw unavailable('github', { error: 'unavailable', message: err.message });
    throw err;
  }
  const head = headSha({ cwd: root });
  const { forkPoint } = resolveForkPoint({ root, config, view, head });
  return { base: requiredBase(state, forkPoint), head };
}

// Which review base and kind a round would get (the classification admitRound makes; the cap and the written artifacts are not part of it, so the display paths
// - `codex-review --plan`'s siblings and `triage round-request`'s prediction - call it too). `trusted`: the PR targets the trusted default branch (only then are the base
// branch's commits are left out); `escalated`: a judge PR that now needs Fable (reviews the whole PR); `tryResolution`: the resolution-only proof, run only when the
// trial merge fell back to whole-PR; `tryConflict`: after that proof refused, the counted 'conflict' round (git.mjs#conflictReviewBase: the PR's own changes plus the evidence of each
// conflict's resolution), whose refusal leaves the whole-PR range. Reads git; writes at most the trial merge's objects, no ref and no state.
// -> { review: {base, kind}, resolution (the proven resolution | null), conflict ({ conflicted, conflictedCount, records } | null), resolutionIneligible (the proof's refusal, when it was tried and refused) }
export function classifyReview({ state, wholePr, base, forkPoint, trusted, escalated = false, head, tryResolution, tryConflict }, o) {
  let review = { base: forkPoint, kind: 'merge-base' };
  let resolution = null;
  let conflict = null;
  let resolutionIneligible;
  const baseMergeOwed = baseMergeConfirmItems(state, head, o);
  if (state?.rounds.length > 0 && !wholePr) {
    review = trusted ? effectiveReviewBase({ from: base, forkPoint }, o) : { base, kind: 'previous' };
    if (review.kind === 'whole-pr') {
      const found = tryResolution();
      // A pending base-merge confirmation makes this a counted confirm round, never the uncounted resolution-only one (#1155): the proof is set aside like a refused one.
      if (found.ineligible === undefined && baseMergeOwed.length > 0) found.ineligible = 'base-merge confirmation owed: a counted confirm round, not a resolution-only one';
      if (found.ineligible === undefined) {
        resolution = found;
        review = { base: found.base, kind: 'resolution' };
      } else {
        resolutionIneligible = found.ineligible;
        const proven = tryConflict ? tryConflict() : { unavailable: 'not tried' };
        if (proven.unavailable === undefined) {
          conflict = { conflicted: proven.conflicted, conflictedCount: proven.conflictedCount, records: proven.records, ownCommits: proven.ownCommits, spans: proven.spans };
          review = { base: proven.base, kind: 'conflict' };
        }
      }
    }
  }
  if (escalated) {
    review = { base: forkPoint, kind: 'whole-pr' };
    resolution = null;
    conflict = null;
  }
  return { review, resolution, conflict, resolutionIneligible, baseMergeOwed };
}

// Items marked fixed by a clean merge of the default branch (state mark-implemented --fixed-by-base-merge: implementedVia 'base-merge', the merge pinned as baseMergeSha) that no round has asked about since the
// mark, while the pinned merge is in `head`'s history (a rewritten head that lost it owes nothing and confirms nothing). A round with such an item is a counted confirm round: never base-only, catch-up or
// empty-range, whatever the classified range holds (the merge may already be behind the last round's head). The shared rule: admitRound and predictNextRound both read it from classifyReview (#1155).
// What round.confirmFixed records for an item the prompt asked about: its id, and for a base-merge mark also the merge the prompt named ("R1-B1@<sha>"), so a mark made while the round ran does not borrow the confirmation (triage.mjs#confirmedAfterMark).
export const confirmedEntry = (i) => (i.implementedVia === 'base-merge' && typeof i.baseMergeSha === 'string' ? `${i.id}@${i.baseMergeSha}` : i.id);

export function baseMergeConfirmItems(state, head, o) {
  if (!state || typeof head !== 'string') return [];
  const rounds = state.rounds ?? [];
  return allItems(state).filter((i) => {
    if (i.implementedVia !== 'base-merge' || typeof i.baseMergeSha !== 'string' || confirmedAfterMark(rounds, i)) return false;
    try {
      return isAncestor(i.baseMergeSha, head, o);
    } catch {
      return false;
    }
  });
}

// #716: a 'conflict' round that only catches the PR up with its base branch is reviewed in full but does not count: the history since the last reviewed head is merges of the base branch only (no own
// commit), no conflict is a non-text one (records), no large binary was left out of the patch, no item still waits for a ruling or for its fix (pending / needsHuman: a ruling made after the round would leave an accepted item beside
// a free round; newAccepted: the last counted round's accepts; unimplemented: any round's, a typed fix could ride along free) and the merge adds and removes at most CATCH_UP_MAX_LINES lines: the lines it adds, plus the lines it
// removes outside the conflict blocks of the conflicted files (resolving a conflict drops its markers and the side not kept, so the removals INSIDE a block are free; deleting or gutting anything else, in a conflicted file too, is PR
// work). A binary change counts as unbounded. A range git cannot measure is no catch-up.
export const CATCH_UP_MAX_LINES = 20;

// How many lines of file `file` the change from..to removes OUTSIDE the conflict blocks: the removals of the hunks (-U0), minus the lines that fall inside a block. `spans` are the [first, last] marker-blob lines of the blocks
// as the stage- and label-verified parse of the conflict admission found them (git.mjs#conflictReviewBase); with none (the parse failed or was not exact) nothing is free. The diff is read as LF-delimited records (git's own: a
// content line always has a prefix, so only a real header starts with @@) and a hunk that removes more lines than the file lost is no hunk of this change: everything is then charged.
function removedOutsideBlocks(from, to, file, removed, spans, o) {
  if (spans === undefined || spans.length === 0) return removed;
  let outside = 0;
  const diff = git(['diff', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=none', `${from}..${to}`, '--', `:(literal)${file}`], o);
  for (const rec of diff.split('\n')) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+/.exec(rec);
    if (m === null) continue;
    const first = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    if (!(count <= removed)) return removed;
    const inside = spans.reduce((n, [a, b]) => n + Math.max(0, Math.min(b, first + count - 1) - Math.max(a, first) + 1), 0);
    outside += count - inside;
  }
  return Math.min(outside, removed);
}
// `spans`: path -> its conflict block spans (a conflicted file with none charges all its removals).
export function catchUpLines(from, to, spans, o) {
  let lines = 0;
  for (const rec of git(['diff', '--numstat', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=none', '-z', `${from}..${to}`], o).split('\0').filter(Boolean)) {
    const [added, removed, ...rest] = rec.split('\t');
    if (added === '-' || removed === '-') return Number.POSITIVE_INFINITY;
    const file = rest.join('\t');
    lines += Number(added) + removedOutsideBlocks(from, to, file, Number(removed), spans.get(file), o);
  }
  return lines;
}
// #728: the PR's ONE free small test-only round. Its OWN changes since the last reviewed head (review.base..head: the previous head, or the previous head with the default branch merged in cleanly,
// so what that merge brought is out) touch only files every given config calls a test (integrity.test_globs; both paths of a deletion), at most the smallest review.effort.small_fix_lines changed lines,
// no binary. A 'conflict' range qualifies only when every conflict is plain text (its lines are counted as a catch-up's are: added lines plus removals outside the conflict blocks). Not for a resolution / whole-PR range, a large binary, a base-merge confirmation or when an earlier round of the state already was the free one (a second counts normally, so it cannot
// loop). Reviewed in full like any round; only the cap does not count it. A range git cannot measure, or no config to judge by, is no free round.
export const roundConfigs = (config, rated, root) => {
  if (rated?.baseConfig?.ok !== true || typeof rated.trustedFork !== 'string') return [];
  const trusted = baseConfigAt(rated.trustedFork, root);
  return trusted.ok ? [config, trusted.config] : [];
};
export function isFreeTestRound({ state, review, conflict, largeBinaries = [], baseMergeOwed = [], head, configs }, o) {
  if (!state || !['previous', 'synthetic', 'conflict'].includes(review.kind) || (review.kind === 'conflict') !== Boolean(conflict) || largeBinaries.length > 0 || baseMergeOwed.length > 0) return false;
  // A 'conflict' round (the default branch merged in WITH conflicts): its range is the PR's own changes plus the resolution of each conflict. The lines are counted as a catch-up's are (added lines, and removals outside
  // the conflict blocks), which is an UPPER bound of the own changes (a resolution line copied from a side is charged too), and a conflict that is not plain text, or blocks the parse could not locate, charge everything: unsure = counted.
  if (state.rounds.some((r) => r.testOnly === true) || !Array.isArray(configs) || configs.length === 0) return false;
  // An earlier accept that is not fixed yet (or a ruling still owed) would be hidden by this round, which ends the walk back to the accepts a round reviewed the fix of (triage.mjs#reviewedOwnChanges): its later fix would find no automatic extra round.
  // An implemented test fix waiting for its review is this round's use case, so newAccepted is not read.
  const outcome = roundOutcome(state);
  // A round still owing its Fable pass can gain accepts after this round, which would be hidden the same way.
  if (outcome.pending.length > 0 || outcome.needsHuman.length > 0 || outcome.unimplemented.length > 0 || outcome.fablePending.length > 0) return false;
  const limit = Math.min(...configs.map((c) => (Number.isInteger(c.review?.effort?.small_fix_lines) ? c.review.effort.small_fix_lines : DEFAULTS.review.effort.small_fix_lines)));
  try {
    const recs = git(['diff', '--numstat', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=none', '-z', `${review.base}..${head}`], o).split('\0').filter(Boolean);
    let lines = 0;
    if (conflict && conflict.records.length !== 0) return false;
    for (const rec of recs) {
      const [added, removed, ...rest] = rec.split('\t');
      if (added === '-' || removed === '-') return false;
      const file = rest.join('\t');
      if (!configs.every((c) => matchAny(file, c.integrity?.test_globs ?? DEFAULTS.integrity.test_globs))) return false;
      lines += Number(added) + (conflict ? removedOutsideBlocks(review.base, head, file, Number(removed), (conflict.spans ?? new Map()).get(file), o) : Number(removed));
    }
    return recs.length > 0 && lines <= limit;
  } catch (err) {
    if (err instanceof GitError) return false;
    throw err;
  }
}
export function isCatchUp({ state, review, conflict, largeBinaries = [], head, baseMergeOwed = [] }, o) {
  if (!state || review.kind !== 'conflict' || conflict?.ownCommits !== 0 || conflict.records.length !== 0 || largeBinaries.length !== 0 || baseMergeOwed.length > 0) return false;
  const outcome = roundOutcome(state);
  if (outcome.pending.length > 0 || outcome.needsHuman.length > 0 || outcome.newAccepted.length > 0 || outcome.unimplemented.length > 0) return false;
  try {
    return catchUpLines(review.base, head, conflict.spans ?? new Map(), o) <= CATCH_UP_MAX_LINES;
  } catch (err) {
    if (err instanceof GitError) return false;
    throw err;
  }
}

// Phase one. `base` and `head` are full SHAs (head is the checked-out HEAD). Returns the admitted round (opaque to the caller except
// for these fields): { state, view, slug, ghRepo, prBase, forkPoint, level, rated, lane, fable, lightLane, review: {base, kind}, resolution,
// resolutionOnly, resolutionView, conflict ({ conflicted, conflictedCount, records } of a 'conflict' round | null), resolutionIneligible, escalated, baseOnly, catchUp, patch, largeBinaries, preAdmission, priorRulings, confirmItems,
// hashAtHead, dir } plus the inputs it was given.
export async function admitRound({ root, config, ctx, pr, round, base, head }) {
  const o = { cwd: root };
  const dir = roundDir(root, round);
  const c = { root, config, ctx, pr, round, base, head, dir, ghRepo: undefined, resolutionIneligible: undefined };

  const state = readReviewState(root);
  checkRound(state, c);

  const gh = createGitHub({ cwd: root, env: ctx.env });
  let view;
  let slug;
  let host;
  let prNode;
  try {
    view = gh.prView(pr, ['title', 'body', 'headRefName', 'baseRefName']);
    if (config.owner_approval === 'chat') c.ghRepo = gh.repo();
    if (!state) {
      ({ slug, host } = gh.repo());
      // The PR's node id for `P cost`, read by the route it compares against (`gh pr view` follows GH_REPO). Display only: an id that cannot be read is left out, never a stopped round.
      try {
        const live = gh.api('GET', `repos/${slug}/pulls/${pr}`);
        // `gh api` can answer from another server than the repository's (GH_HOST): that server's id would make `P cost` refuse the right PR.
        const answered = /^https?:\/\/([^/]+)\//i.exec(String(live?.html_url ?? ''))?.[1];
        if (answered && host && answered.toLowerCase() === host.toLowerCase()) prNode = live.node_id;
      } catch (err) {
        if (!(err instanceof GhError)) throw err;
      }
    }
  } catch (err) {
    if (err instanceof GhError) throw unavailable('github', { error: 'unavailable', message: err.message });
    throw err;
  }

  // A clone that has an origin now, before anything is read from it, must re-read it at the save: with origin removed by then, the proof would fall back to the local branch.
  c.hadOrigin = hasOriginRemote(o);
  const { prBase, forkPoint } = resolveForkPoint({ root, config, view, head });
  c.prBase = prBase;
  c.forkPoint = forkPoint;
  checkBase(state, c);
  const wholePr = state !== null && state.rounds.length > 0 && wholePrOwed(state);
  c.wholePr = wholePr;

  // Risk and light lane describe the whole PR (merge base..head), whatever slice this round reviews. A later round can
  // only take a PR off the light lane, never put it on.
  // The rating is worked out under the working-tree config AND the one committed at the default branch's fork point, stricter wins (risk.mjs#rateBranch).
  const rated = await rateBranch({ root, head, config, prBase, base: forkPoint });
  const { level } = rated;
  const lane = { reviewer: rated.reviewer, reasons: rated.laneReasons, sensitivePaths: rated.sensitivePaths };
  // The reviewer after Codex: a PR that was ever reviewed by Fable stays with Fable (a later round can only escalate), and a
  // Fable PR is never on the light lane (that lane exists to skip the second reviewer).
  const fable = lane.reviewer === 'fable' || state?.reviewer === 'fable';
  const lightLane = !fable && (state ? state.lightLane === true : true) && rated.lightLane;

  // What the reviewer is shown (and what the fix commits are measured against) is exactly this range. Round 1 starts at the merge
  // base; a later round starts where the previous one ended, with the base branch's commits merged in since then taken out.
  // Only commits that came from the protected default branch are left out: the base side is origin/<trusted default branch> (GitHub's default; never a
  // branch the PR author chose), and a PR that targets any other branch leaves nothing out. "Targets the default branch" is the trusted one
  // (rated.defaultBranch: origin/HEAD), not config.default_branch: a PR that names its own base branch there would otherwise have that branch's commits left out (#398). An UNTRUSTED anchor
  // (rated.untrusted: an origin remote that answered neither origin/HEAD nor ls-remote, so the default branch is the working tree's, which the PR can edit) leaves nothing out either (S1).
  // A failed or stale fetch only leaves an older origin/<trusted default branch>, which can only make the range bigger.
  // The conflict case ('whole-pr' above): when the merge of the default branch conflicted and the resolution only chose lines the
  // two sides had, the range is the resolution alone and the round is free of the cap (resolutionReviewBase has every rule).
  // (looked up at each proof: the save-time fetch of recordRound can create origin/<base> where admission fell back to the local branch)
  const baseBranchRef = () => reviewBaseRef(root, config, prBase);
  c.tryResolution = () => resolutionReviewBase({ from: base, forkPoint, head, baseRef: baseBranchRef() }, o);
  // The conflict case when the resolution proof refused (typed text, an own commit after the merge, a conflict that is not plain text): a COUNTED round on the PR's own changes plus
  // the evidence of how each conflict was resolved, where conflictReviewBase can show it all; anywhere else the whole-PR range stays.
  c.tryConflict = () => conflictReviewBase({ from: base, forkPoint, head, baseRef: baseBranchRef() }, o);
  // What a 'synthetic' range leaves out is what forkPoint brought: still the base branch's only while that branch holds it (#1707).
  c.forkStillOnBase = () => isAncestor(forkPoint, baseBranchRef(), o);
  // A PR the judge has been reviewing that now needs Fable (it gained a hit or a sensitive path, or grew past risk.high_lines): this round reviews the
  // WHOLE PR, so the Fable pass sees everything the judge-only rounds covered (never a resolution-only round: that is a slice by definition).
  const escalated = state?.rounds.length > 0 && state.reviewer === 'judge' && lane.reviewer === 'fable';
  // baseMergeOwed: items marked fixed by a merge of the default branch that this round must ask about (#1155). The range stays the classified one (the PR's own changes); the merge is named in the prompt
  // by its sha, as default-branch code to check at HEAD. Such a round is counted: not base-only, not catch-up, and an empty range is no reason to refuse it.
  const { review, resolution, conflict, resolutionIneligible, baseMergeOwed } = classifyReview({
    state, wholePr, base, forkPoint, trusted: prBase === rated.defaultBranch && rated.untrusted === null, escalated, head, tryResolution: c.tryResolution, tryConflict: c.tryConflict,
  }, o);
  // Asked again after the proofs: an origin configured since the first look may have been fetched and proven against, so the save must re-read it too.
  c.hadOrigin ||= hasOriginRemote(o);
  c.resolutionIneligible = resolutionIneligible;
  const resolutionOnly = resolution !== null;
  // Large binary documents would overflow the buffer; they are named at the end of the patch and in the prompt instead.
  const shown = reviewPatch(review.base, head, o);
  const { patch, skipped: largeBinaries } = shown;
  const baseOnly = isBaseOnly({ review, baseMergeOwed }, shown);
  // A later round exists to review the fixes for what earlier rounds accepted. An empty range (or no change in the branch content
  // since the last round) reviews nothing, and would let an unfixed accepted item look resolved. It is judged HERE, once baseOnly
  // is known: a round that only merged the base branch in is never refused (it is recorded below, without Codex, and does not
  // count; an accepted, unfixed item stays unimplemented through it: roundOutcome / reviewValidFor skip baseOnly rounds). A clean
  // merge that leaves the content hash alone is exactly that case, so refusing it as empty-range (#1658) was wrong. Still before
  // checkCap and before anything is written. base == head is kind 'previous' with an empty patch, so never baseOnly.
  // An escalated round (judge to Fable) reviews the whole PR whatever changed since the last round, so with no accepted item waiting for its fix it is
  // never empty: review-complete needs that Fable round and nothing else can produce it (a config change merged in from main moves no content).
  if (reviewsNothing({ root, config, state, base, head, baseOnly, wholePr, escalated, baseMergeOwed })) throw emptyRangeFail(state); // (checkRound: `round` is rounds.length + 1)
  const catchUp = isCatchUp({ state, review, conflict, largeBinaries, head, baseMergeOwed }, o) && decisionsPublished({ gh, pr, state });
  // #728: the PR's one free small test-only round (never together with a catch-up, which has no own commit); measured here from git against the working-tree AND the fork-point config. Like the catch-up, it rests on the local item decisions, so they must be the published ones.
  const testOnly = !baseOnly && !resolutionOnly && !catchUp && isFreeTestRound({ state, review, conflict, largeBinaries, baseMergeOwed, head, configs: roundConfigs(config, rated, root) }, o) && decisionsPublished({ gh, pr, state });
  const preAdmission = checkCap(c, state, { baseOnly, resolutionOnly, catchUp, testOnly });
  checkPublished({ gh, pr, state, flags: { baseOnly, resolutionOnly, catchUp, testOnly } });
  const resolutionView = resolutionOnly ? resolutionSummary(resolution) : null;
  ensureRoundDir(root, round);
  const note = largeBinaryNote(largeBinaries);
  writeFileAtomic(path.join(dir, 'diff.patch'), note.length === 0 ? patch : `${patch}\nLarge binary files (content not shown):\n${note.join('\n')}\n`);

  const priorItems = allItems(state ?? { rounds: [] });
  const cache = ruledCacheFrom(priorItems);
  const latestByFingerprint = new Map();
  for (const item of priorItems) if (Object.hasOwn(cache, item.fingerprint ?? '')) latestByFingerprint.set(item.fingerprint, item);
  const priorRulings = [...latestByFingerprint].map(([fp, item]) => ({
    id: item.id, title: item.title, ruling: `${cache[fp].decision ?? 'unknown'}: ${cache[fp].reason ?? ''}`,
  }));
  // Accepted items a forced or Claude ruling marked fixed through OTHER files than the one they name (state mark-implemented, implementedVia
  // 'other-files'; or by a merge of the default branch, 'base-merge'), not yet asked about in an earlier round: this round's prompt asks whether they are really fixed, and the round records the ids
  // (round.confirmFixed) so review-complete can see they were asked. A base-only round asks nothing, so it consumes none.
  const owedIds = new Set(baseMergeOwed.map((i) => i.id));
  const confirmItems = baseOnly ? [] : priorItems.filter((i) => (i.implementedVia === 'other-files' && !confirmedAfterMark(state?.rounds ?? [], i)) || (i.implementedVia === 'base-merge' && owedIds.has(i.id)));
  // The trusted default-branch config this round is rated under (F7): pinned on the round (trustedConfigSha; null = unavailable) and the source of the threat models in the prompt.
  const trustedConfigSha = rated.baseConfig?.ok === true && typeof rated.trustedFork === 'string' ? rated.trustedFork : null;
  // Shown to Codex (and the substitute) only on a Fable round: a threat-model finding they downgrade to a SUGGESTION is routed to a filed issue or a human only by
  // the Fable review path, so a judge-lane or light-lane round would let it be dismissed with neither.
  // review.regression_only_paths comes from the same source in the same lane: the matching globs and the merge base the reviewer compares with. Unlike a threat model it does not move a bucket:
  // the reviewer keeps it and only SAYS "same on base"; the arbiter applies the bar.
  let threatModels = [];
  let displayOnly = [];
  let regressionOnly = null;
  if (trustedConfigSha !== null && !baseOnly && fable) {
    const trustedRead = baseConfigAt(trustedConfigSha, root);
    try {
      if (trustedRead.ok) {
        // A 'conflict' round's base is a tree: the files the models and the regression bar are read from are the whole PR's (fork point..head), as a whole-PR round's.
        const files = diffFiles(review.kind === 'conflict' ? c.forkPoint : review.base, head, o);
        threatModels = threatModelsFor(files, trustedRead.config);
        displayOnly = displayOnlyFor(files, trustedRead.config); // review.display_only, same source and lane as the threat models
        const globs = regressionOnlyFor(files, trustedRead.config);
        if (globs.length > 0) regressionOnly = { globs, forkPoint: c.forkPoint };
      }
    } catch { /* unreadable range: no model */ }
  }

  return {
    ...c, state, view, slug, host, prNode, level, rated, lane, fable, lightLane, review, resolution, resolutionOnly, resolutionView, conflict,
    baseOnly, catchUp, testOnly, patch, largeBinaries, preAdmission, priorRulings, confirmItems, trustedConfigSha, threatModels, displayOnly, regressionOnly, hashAtHead: currentContentHash(root, config), escalated,
  };
}

// The exact prompt of an admitted round (the reviewer's whole brief: range, risk, prior rulings, confirm-fixed list, resolution).
export const roundPrompt = (adm) => buildReviewPrompt({
  pr: adm.pr, title: adm.view.title, body: adm.view.body, base: adm.review.base, head: adm.head, risk: adm.level, round: adm.round,
  lightLane: adm.lightLane, priorRulings: adm.priorRulings, rulesRef: adm.forkPoint, largeBinaries: adm.largeBinaries, baseKind: adm.review.kind,
  sensitivePaths: adm.lane.sensitivePaths, threatModels: adm.threatModels, displayOnly: adm.displayOnly,
  ...(adm.regressionOnly ? { regressionOnly: adm.regressionOnly } : {}),
  ...(adm.confirmItems.length > 0 ? { confirmFixed: adm.confirmItems.map((i) => ({ id: i.id, title: i.title, file: i.file, detail: i.detail, via: i.implementedVia, merge: i.baseMergeSha })) } : {}),
  ...(adm.resolutionOnly ? { resolution: { from: adm.base, forkPoint: adm.forkPoint, ...adm.resolutionView } } : {}),
  ...(adm.conflict ? { conflict: { from: adm.base, forkPoint: adm.forkPoint, ...adm.conflict } } : {}),
});

// The facts of the reviewed range that decide "a small fix-check" (review-route.mjs): changed lines (binary = unbounded), whether it adds a file, whether it
// touches a sensitive path (under ANY of the configs: `config` may be one config or a list, a path is sensitive when one of them says so). A range git or the
// config cannot answer for is "not small" (fail toward the normal effort and Codex). Renames count as delete + add.
export function rangeFacts(from, to, config, o) {
  const configs = Array.isArray(config) ? config : [config];
  const flags = ['--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=none', '-z', `${from}..${to}`];
  try {
    const stat = git(['diff', '--numstat', ...flags], o).split('\0').filter(Boolean);
    const status = git(['diff', '--name-status', ...flags], o).split('\0').filter(Boolean);
    let changedLines = 0;
    const paths = [];
    for (const rec of stat) {
      const [added, deleted, ...rest] = rec.split('\t');
      paths.push(rest.join('\t'));
      changedLines += added === '-' || deleted === '-' ? Number.POSITIVE_INFINITY : Number(added) + Number(deleted);
    }
    const newFile = status.some((tok, i) => i % 2 === 0 && tok.startsWith('A'));
    const sensitive = paths.some((p) => configs.some((cfg) => isSensitivePath({ path: p, oldPath: p, newPath: p }, cfg)));
    return { changedLines, newFile, sensitive };
  } catch (err) {
    if (err instanceof GitError || err instanceof TypeError) return { changedLines: Number.POSITIVE_INFINITY, newFile: true, sensitive: true };
    throw err;
  }
}

// The protected kinds (review-route.mjs) the admitted round has NOW: planRound's, and what `substitute prepare|apply` asks again for budget / governor evidence (R5-F2).
export function protectedKindsOf(adm) {
  const { state, round } = adm;
  const risen = state ? higherRisk(maxRiskOf(state), adm.level) !== maxRiskOf(state) : false;
  return protectedKindsFor({ state, round, resolutionOnly: adm.resolutionOnly, conflictRound: adm.review.kind === 'conflict', confirmCount: adm.confirmItems.length, risen });
}

// The routing knobs planRound reads, as the STRICTER of the working-tree config and the trusted base config (the one committed at the PR's fork point): a PR
// must not loosen its own routing (R13-F1). Stricter = more Codex, less substitute: a LOWER review.effort.small_fix_lines (fewer rounds count as small), a HIGHER
// review.codex_round_budget (the per-PR Codex budget runs out later), a HIGHER review.codex_budget.soft / .hard (the weekly governor lowers effort / withholds
// Codex later) and review.substitute.mode 'off' when either says off (SUBSTITUTE_MODES is auto|off; off never withholds Codex for budget or governor).
// The substitute's own gates (review.substitute.*, read by codex-review's verdict, `substitute prepare|apply` and `triage second-review`) follow the same rule: a HIGHER
// min_wait_minutes (Codex is waited for longer) and a LOWER max_packet_mb (fewer packets may go to a substitute).
// An unreadable or invalid base config cannot be compared: the working tree is held against the built-in defaults instead (never looser than them), and the mode is off.
// A base config that is readable but names another default_branch than the working tree's, with a TRUSTED anchor (the remote named the default branch: trustedBaseOf's `anchoredConfig`),
// is the same unreadable base for everything above (mode off, every path sensitive, Fable, the lane reason); only the effort lanes and the model keep using it, because its fork
// point and committed config are the genuine ones and only the working tree moved default_branch (R1-B1): the lanes are the stricter of the working tree, that config AND the built-in lanes, and the model is its.
// An untrusted anchor (trustedBaseOf gives no anchoredConfig) leaves the built-in lanes as the floor and the built-in model.
// -> { smallFixLines, codexRoundBudget, soft, hard, mode, minWaitMinutes, maxPacketMb, effort, codexModel, modeOffFrom }; modeOffFrom says where an off came from (null when the mode is auto): the
// working-tree config, the base config at the fork point, or an unreadable base config (with trustedBaseOf's reason), for the refusals that name it.
// The effort lanes (review.effort.low|medium|high|followup|small_fix) are the stricter per lane too: the HIGHER effort (low < medium < high < xhigh) of the two, and an unreadable base
// holds the working tree against the built-in lanes, so a PR cannot lower the effort its own review runs at (#389) -> `effort`: { low, medium, high, followup, small_fix }.
// review.codex_model is not a stricter-of-two but the trusted one: the base config's when it is readable, else the built-in default, never the working tree's, which a PR can edit
// to point the review at a model of its choosing (#389) -> `codexModel`.
export function strictestRouteConfig(config, trusted) {
  const knobs = (c, mode) => ({
    smallFixLines: c.review.effort.small_fix_lines, codexRoundBudget: c.review.codex_round_budget, effort: c.review.effort, codexModel: c.review.codex_model,
    soft: c.review.codex_budget.soft, hard: c.review.codex_budget.hard, mode: mode ?? c.review.substitute.mode,
    minWaitMinutes: c.review.substitute.min_wait_minutes, maxPacketMb: c.review.substitute.max_packet_mb,
  });
  const wt = knobs(config);
  const other = trusted?.ok === true ? knobs(trusted.config) : knobs(DEFAULTS, 'off');
  const modeOffFrom = wt.mode === 'off' ? 'the working-tree pipeline.yml sets review.substitute.mode off'
    : other.mode !== 'off' ? null
      : trusted?.ok === true ? "the pipeline.yml at the default branch's fork point sets review.substitute.mode off (the stricter of it and the working-tree config applies, so the working tree cannot turn the substitute on)"
        : `the pipeline.yml at the default branch's fork point could not be read (${trusted?.reason ?? 'no reason given'}); an unreadable base config turns the substitute off`;
  const higher = (a, b) => (EFFORTS.indexOf(b) > EFFORTS.indexOf(a) ? b : a);
  const anchored = trusted?.ok !== true && trusted?.anchoredConfig ? knobs(trusted.anchoredConfig) : null;
  const effort = Object.fromEntries(EFFORT_LANES.map((lane) => [lane, higher(higher(wt.effort[lane], other.effort[lane]), anchored ? anchored.effort[lane] : other.effort[lane])]));
  // Where each choice came from (#445), for the notes that say why a lane or the model is not what the working tree's pipeline.yml says: the SAME selection as above, not a second guess.
  // A tie goes to the working tree (nothing to explain). -> codexModelFrom: 'fork-point' | 'anchored-fork-point' | 'built-in'; effortFrom[lane]: 'working-tree' | 'fork-point' | 'anchored-fork-point' | 'built-in'.
  const otherName = trusted?.ok === true ? 'fork-point' : 'built-in';
  const effortFrom = Object.fromEntries(EFFORT_LANES.map((lane) => [lane, wt.effort[lane] === effort[lane] ? 'working-tree' : anchored && anchored.effort[lane] === effort[lane] ? 'anchored-fork-point' : otherName]));
  return {
    modeOffFrom, effort, effortFrom, codexModel: (anchored ?? other).codexModel, codexModelFrom: anchored ? 'anchored-fork-point' : otherName,
    smallFixLines: Math.min(wt.smallFixLines, other.smallFixLines), codexRoundBudget: Math.max(wt.codexRoundBudget, other.codexRoundBudget),
    soft: Math.max(wt.soft, other.soft), hard: Math.max(wt.hard, other.hard), mode: wt.mode === 'off' || other.mode === 'off' ? 'off' : wt.mode,
    minWaitMinutes: Math.max(wt.minWaitMinutes, other.minWaitMinutes), maxPacketMb: Math.min(wt.maxPacketMb, other.maxPacketMb),
  };
}

// The config committed at the fork point of the DEFAULT branch, for the routing / substitute gates: the SAME trusted fork rateBranch and the status display use
// (risk.mjs#trustedBase: the remote's default branch, refs/remotes/origin/HEAD, never the working-tree config's default_branch; `forkPoint` when the caller already has
// it). As baseConfigAt answers: { ok, config } | { ok: false, reason }. A git failure is an unreadable base, never a throw. A readable committed config that names another
// default_branch than the working tree's is not trusted here either (the PR may have moved the anchor): it reads as unreadable, so the gates fall back to the built-in
// defaults and the substitute is off (the status display, round-status.mjs#trustedBaseConfig, keeps its lists for the severity union and reports the mismatch apart).
// When the anchor itself is trusted (origin/HEAD or ls-remote named the default branch: only the working tree's default_branch moved) the unreadable answer also carries
// `anchoredConfig`, the config committed at that genuine fork point, which strictestRouteConfig still uses for the effort lanes and the model (R1-B1). An untrusted anchor carries none.
export function trustedBaseOf(root, config, forkPoint) {
  try {
    const { trusted, mismatch, untrusted } = trustedBase({ root, head: 'HEAD', config, trustedFork: forkPoint });
    if (trusted.ok && mismatch !== null) return untrusted === null ? { ok: false, reason: mismatch, anchoredConfig: trusted.config } : { ok: false, reason: mismatch };
    return trusted;
  } catch (err) {
    return { ok: false, reason: String(err?.message ?? err).split('\n')[0].slice(0, 160) };
  }
}

// The stricter routing / substitute knobs for a command that decides whether a substitute may run (`forkPoint`: adm.rated.trustedFork where an admission exists).
export const routeConfigFor = (root, config, forkPoint) => strictestRouteConfig(config, trustedBaseOf(root, config, forkPoint));

// The reviewer after Codex, as the round records it (`codex-review --plan` prints the same answer). `state`: the one it is asked of (the fresh one at the save).
export const reviewerOf = (adm, state = adm.state) => (adm.fable || state?.reviewer === 'fable' ? 'fable' : 'judge');

// Who reviews this admitted round and at what effort (review-route.mjs has the table; this gathers its facts). A base-only round is never planned.
// -> { route, evidence, effort, why, protected, small, lowered?, round, base, wholePr, spend, budget, governor, facts }
export function planRound(adm, { env = process.env, now = Date.now() } = {}) {
  const { config, state, round, root } = adm;
  const kinds = protectedKindsOf(adm);
  // A PR must not loosen its own routing: the sensitive-path test and the knobs are read under the working-tree config AND the trusted base config, stricter wins
  // (R13-B1 / R13-F1); a base config that cannot be read counts every path as sensitive.
  const trusted = trustedBaseOf(root, config, adm.rated.trustedFork);
  const route = strictestRouteConfig(config, trusted);
  const effort = route.effort; // the stricter lanes (#389): a PR cannot lower its own review effort
  const facts = rangeFacts(adm.review.base, adm.head, trusted.ok ? [config, trusted.config] : [config], { cwd: root });
  if (!trusted.ok) facts.sensitive = true;
  const small = facts.changedLines <= route.smallFixLines && !facts.newFile && !facts.sensitive;
  const usage = readWeeklyUsage({ env, now });
  const readable = usage.source === 'codex-sessions' && Number.isFinite(usage.weeklyUsedPct);
  const { soft, hard } = route;
  const governor = readable ? { usedPct: usage.weeklyUsedPct, soft, hard, observedAt: usage.observedAt } : null;
  const budget = { used: codexSpend(state), budget: route.codexRoundBudget };
  const decision = decideRoute({
    mode: route.mode, protectedKinds: kinds, small, governor, budget,
    normal: baseEffort({ effort, firstOrWholePr: round === 1 || adm.wholePr === true, level: adm.level }), smallFix: effort.small_fix,
  });
  // #445: when the working tree's own lanes alone would have given another effort, say which source raised it (the lanes are the higher of the working tree's and the fork point's / built-in).
  // The SAME decision is made with the working tree's lanes, so a small fix-check or a governor-lowered round is compared on its own lane. None for a round a substitute takes.
  let effortNote;
  if (decision.route === 'codex') {
    const own = config.review.effort;
    const alone = decideRoute({
      mode: route.mode, protectedKinds: kinds, small, governor, budget,
      normal: baseEffort({ effort: own, firstOrWholePr: round === 1 || adm.wholePr === true, level: adm.level }), smallFix: own.small_fix,
    });
    if (alone.effort !== decision.effort) {
      const lane = decision.lowered ? 'small_fix' : (round === 1 || adm.wholePr === true) && effort[adm.level] !== undefined ? adm.level : (round === 1 || adm.wholePr === true) ? 'high' : 'followup';
      effortNote = { workingTree: alone.effort, configured: decision.effort, lane, from: route.effortFrom[lane] };
    }
  }
  return {
    ...decision, round, ...planRange(adm), wholePr: adm.wholePr === true, budget, governor, facts, modeOffFrom: route.modeOffFrom,
    ...(effortNote === undefined ? {} : { effortNote }), codexModel: route.codexModel, codexModelFrom: route.codexModelFrom,
  };
}

// A base-merge-only round has nothing to ask about: zero findings, and the round says why.
export const baseOnlyFindings = () => ({
  summary: 'Only the base branch was merged in since the previous round; Codex was not run.', blocking: [], suggestions: [], worth_considering: [],
});

// Phase two. `findings` are the reviewer's validated findings (validateFindings ok). `roundFields` are stored on the round as given.
// `gate()` runs inside the lock right after the round-order check, before anything is written (throw to abort: codex-review's compare-and-swap on route.json, exit 2 superseded);
// `afterSave()` runs inside the lock once the state is saved.
// `routeLock: true`: the body also holds the per-PR route lock (review, then route), for a caller whose gate / afterSave compare and write route.json (R1-B2).
// `locked: true`: the caller already holds the per-PR review lock (the substitute's apply holds it across its whole proof, so the lock order stays review -> floor);
// the body then runs as it is, everything else is the same.
// Returns { items (the round's items after reuse of prior rulings), state (the saved state), grantUsed: {grantId} | undefined }.
export async function recordRound({ adm, findings, roundFields = {}, gate, afterSave, locked = false, routeLock = false }) {
  const { root, ctx, pr, round, base, head, config, dir } = adm;
  const o = { cwd: root };
  const flags = { baseOnly: adm.baseOnly, resolutionOnly: adm.resolutionOnly, catchUp: adm.catchUp, testOnly: adm.testOnly };

  const fileCache = new Map();
  const excerptFor = (file, line) => {
    if (!file) return '';
    if (!fileCache.has(file)) {
      let text = null;
      try {
        text = showFile(head, file, o);
      } catch (err) {
        if (!(err instanceof GitError)) throw err; // an unreadable path is treated like a missing file
      }
      fileCache.set(file, text);
    }
    return excerptWindow(fileCache.get(file), line)?.lines.join('\n') ?? '';
  };
  let grantUsed;
  let saved;
  const underRouteLock = routeLock ? (fn) => withRouteLock(root, pr, ctx, fn) : (fn) => fn();
  const items = await (locked ? (fn) => fn() : (fn) => withReviewLock(root, pr, ctx, fn))(() => underRouteLock(async () => {
    // The reviewer took a while: whatever happened to the review meanwhile (another session recorded this round, the PR's
    // state was replaced) is read again, and what is there now wins.
    const fresh = readReviewState(root);
    checkRound(fresh, adm); // a round another writer recorded meanwhile wins first (exit 2 round-order), as before
    if (gate) await gate();
    // A grant that admitted the round before the reviewer ran but is gone now (another checkout claimed it meanwhile) says so.
    const admission = checkCap(adm, fresh, flags, { already: adm.preAdmission === 'owner' });
    checkBase(fresh, adm);
    checkPublished({ gh: createGitHub({ cwd: root, env: ctx.env }), pr, state: fresh, flags });
    if (headSha(o) !== head) throw headMoved();
    // The cap waiver rests on the proof above. from (checkBase), head and forkPoint are pinned, but origin/<default> may have moved
    // while the reviewer ran, and it is one of the proof's inputs: prove it again, and only accept the very range it was shown.
    // #1912: the free rounds whose proof reads the base branch fetch it first, since another checkout may have rewound it on the remote: unread is unproven. No origin remote at admission or now: nothing to fetch.
    const waiver = adm.baseOnly ? 'base-only-changed' : adm.resolutionOnly ? 'resolution-changed' : adm.catchUp ? 'catch-up-changed' : adm.testOnly && ['conflict', 'synthetic'].includes(adm.review.kind) ? 'test-only-changed' : null;
    if (waiver !== null && (adm.hadOrigin || hasOriginRemote(o)) && fetchOriginBranch(root, adm.prBase) !== null) {
      throw new Fail(EXIT.USAGE, { ok: false, error: waiver, message: `origin/${adm.prBase} could not be re-read from the remote, so the free round cannot be proven; run the round again` });
    }
    // A base-only round is a 'synthetic' range with nothing left in it, and no reviewer runs for it: what it leaves out must still be the base branch's.
    if (adm.baseOnly && !adm.forkStillOnBase()) {
      throw new Fail(EXIT.USAGE, { ok: false, error: waiver, message: `origin/${adm.prBase} no longer holds what was merged in from it, so there is something to review; run the round again` });
    }
    // An item marked fixed by a base merge while the reviewer ran is a confirmation the fresh state owes (classifyReview refuses the free proof for it): the free rounds below are re-judged with it.
    const baseMergeOwed = baseMergeConfirmItems(fresh, head, o);
    if (adm.resolutionOnly && (adm.tryResolution().base !== adm.review.base || baseMergeOwed.length > 0)) {
      throw new Fail(EXIT.USAGE, { ok: false, error: 'resolution-changed', message: 'the conflict resolution can no longer be proven while Codex was reviewing; run the round again' });
    }
    // The catch-up waiver rests on facts of the local state (no accepted item waits for its fix) and on the conflict proof: both are read again on the fresh state and the fresh base branch, and the very range it was shown must still qualify.
    if (adm.catchUp) {
      const proven = adm.tryConflict();
      const again = proven.unavailable === undefined && proven.base === adm.review.base
        && isCatchUp({ state: fresh, review: adm.review, conflict: proven, largeBinaries: adm.largeBinaries, head, baseMergeOwed }, o)
        && decisionsPublished({ gh: createGitHub({ cwd: root, env: ctx.env }), pr, state: fresh });
      if (!again) {
        throw new Fail(EXIT.USAGE, { ok: false, error: 'catch-up-changed', message: 'the round no longer qualifies as a catch-up round (a ruling or the base branch changed while Codex was reviewing); run the round again' });
      }
    }
    // The free test-only waiver rests on git (the round's own changes) and on the fresh state (at most one per PR): both are measured again here, on the very range it was shown. What a 'conflict' or 'synthetic'
    // range left out must still be on the base branch too (#1707: origin/<default> rewound while the reviewer ran): the conflict proof is made again, the synthetic fork point looked up again.
    if (adm.testOnly) {
      const proven = adm.review.kind === 'conflict' ? adm.tryConflict() : null;
      const onBase = proven ? proven.unavailable === undefined && proven.base === adm.review.base : adm.review.kind !== 'synthetic' || adm.forkStillOnBase();
      const again = onBase && isFreeTestRound({ state: fresh, review: adm.review, conflict: proven, largeBinaries: adm.largeBinaries, baseMergeOwed, head, configs: roundConfigs(config, adm.rated, root) }, o)
        && decisionsPublished({ gh: createGitHub({ cwd: root, env: ctx.env }), pr, state: fresh });
      if (!again) {
        throw new Fail(EXIT.USAGE, { ok: false, error: 'test-only-changed', message: 'the round no longer qualifies as the free test-only round (the state, the range or the base branch changed while Codex was reviewing); run the round again' });
      }
    }
    // The two waivers above read the triage comment again: the history is read LAST, as at admission, so a round another checkout published in between is refused (PR #1911 R1-B2).
    if (adm.catchUp || adm.testOnly) checkPublished({ gh: createGitHub({ cwd: root, env: ctx.env }), pr, state: fresh, flags });
    if (!fresh && adm.slug === undefined) {
      throw new Fail(EXIT.USAGE, { ok: false, error: 'state-changed', message: '.review/state.json disappeared while Codex was reviewing; run the round again' });
    }
    // The owner's grant is read here and claimed just before the state is saved (below), after everything else that can fail has run.
    let ownerGrant;
    let claimGrant = () => {};
    if (admission === 'owner') {
      const k = reviewedRoundCount(fresh) + 1;
      const records = ownerGrantedRounds({ repo: adm.ghRepo.slug, pr, k, head });
      const newest = records[0];
      if (newest !== undefined) ownerGrant = { grantId: grantIdOf(newest), k, quote: newest.prompt, ownerTs: newest.ts, ...(typeof newest.ask?.variant === 'string' ? { askVariant: newest.ask.variant } : {}) }; // askVariant: a click on a new-variant dialog (state version 8, lib/state.mjs); a compat marker, never evidence
      // Every record that covers this head is consumed together (a duplicate "extra round" must not admit a second run after
      // discard-round); the first claimer on the machine wins. A failed claim discards the reviewer's answer.
      claimGrant = () => {
        // #472: an extra-round claim takes a round ticket first, so claims of one round are totally ordered (owner-go.mjs claimGrantMarkers); `used` covers a grant a ticket already covers.
        const claim = claimGrantMarkers(records, { repo: adm.ghRepo.slug, pr, k, head, checkout: root }, { ticket: true });
        if (!claim.ok) {
          throw new Fail(EXIT.USAGE, {
            ok: false, error: 'round-cap',
            message: claim.reason === 'used' || claim.reason === 'none'
              ? "the owner's extra round was already used (grant already used): ask the owner again (triage round-request)"
              : `the owner's extra round could not be claimed (${claim.reason}) and is spent: ask the owner again (triage round-request)`,
          });
        }
      };
    }
    const base0 = fresh ? lowerCapTo(fresh, config.review.max_rounds) : emptyState({ repo: adm.slug, host: adm.host, pr, prNode: adm.prNode, branch: adm.view.headRefName ?? 'HEAD', risk: adm.level, lightLane: adm.lightLane, maxRounds: config.review.max_rounds });
    const ruled = linkDeferredFollowups(reuseRuled(assignIds(findings, round, excerptFor, { contentHash: adm.hashAtHead }), ruledCacheFrom(allItems(base0)), { round }), allItems(base0));
    const reviewer = reviewerOf(adm, fresh);
    const reasons = adm.lane.reasons.length > 0 ? adm.lane.reasons : ['reviewed by Fable in an earlier round'];
    // maxRisk is read from the state as it was BEFORE this round overwrites state.risk (a legacy state without maxRisk starts it from what it recorded).
    const next = addRound({ ...base0, ...(fresh ? { maxRisk: maxRiskOf(fresh) } : {}), risk: adm.level, lightLane: reviewer === 'fable' ? false : adm.lightLane, reviewer, currentContentHash: adm.hashAtHead }, {
      n: round, fromHead: base, toHead: head, contentHashAtToHead: adm.hashAtHead, items: ruled, risk: adm.level, hardStopRules: adm.rated.hardStopRules,
      reviewBase: adm.review.base, reviewBaseKind: adm.review.kind, ...(adm.resolutionIneligible === undefined ? {} : { resolutionIneligible: String(adm.resolutionIneligible).split(':')[0] }), forkPoint: adm.forkPoint, trustedConfigSha: adm.trustedConfigSha, ...roundFields, ...(adm.baseOnly ? { baseOnly: true } : {}),
      ...(admission === 'uncounted' ? {} : { admission }), ...(ownerGrant === undefined ? {} : { ownerGrant }),
      ...(adm.confirmItems.length > 0 ? { confirmFixed: adm.confirmItems.map(confirmedEntry) } : {}),
      ...(adm.wholePr ? { wholePr: true } : {}),
      ...(adm.escalated ? { escalated: true } : {}),
      ...(adm.resolutionOnly ? { resolutionOnly: true, ...adm.resolutionView } : {}),
      ...(adm.catchUp ? { catchUp: true } : {}),
      ...(adm.testOnly ? { testOnly: true } : {}),
      ...(adm.conflict ? { conflicted: adm.conflict.conflicted, conflictedCount: adm.conflict.conflictedCount, records: adm.conflict.records } : {}),
      ...(reviewer === 'fable' && !adm.baseOnly ? { fableRequired: true, fableReasons: reasons, sensitivePaths: adm.lane.sensitivePaths.slice(0, 50) } : {}),
    });
    // The fetch above can take NETWORK_TIMEOUT_MS and the review lock does not stop a commit: HEAD is read again before anything is written, claimed or saved.
    if (headSha(o) !== head) throw headMoved();
    writeJson(path.join(dir, 'codex.json'), { findings, items: ruled });
    writeFileAtomic(path.join(dir, 'codex.md'), renderFindingsMarkdown(findings, round, ruled));
    claimGrant();
    saveState(root, next);
    saved = next;
    if (afterSave) await afterSave();
    grantUsed = ownerGrant === undefined ? undefined : { grantId: ownerGrant.grantId };
    return ruled;
  }));
  return { items, state: saved, grantUsed };
}

// #445: the review runs the model of the pipeline.yml at the default branch's fork point, never the working tree's. When the working tree names another one, say so (the round still runs; nothing blocks).
// `configPath` is the working-tree file: a key it omits reads "unset (built-in default <m>)". `defaultBranch`: the trusted default branch the caller resolved (required).
// -> the note text, or undefined when the working tree agrees with the model that runs.
export function modelNoteFor({ config, configPath, trustedModel, codexModelFrom, defaultBranch }) {
  const wt = config.review.codex_model;
  if (wt === trustedModel) return undefined;
  let shown = wt;
  if (wt === DEFAULTS.review.codex_model) {
    let omitted = false;
    try { omitted = !/^\s*codex_model\s*:/m.test(readFileSync(configPath, 'utf8')); } catch { /* unreadable: show the value */ }
    if (omitted) shown = `unset (built-in default ${wt})`;
  }
  const dflt = defaultBranch; // the TRUSTED default branch (risk.mjs#hashBranch), required: never the working-tree value a PR can edit (anchor-default-branch.test.mjs pins every config read)
  const source = codexModelFrom === 'built-in' ? `the built-in default (the pipeline.yml at ${dflt}'s fork point could not be used)`
    : codexModelFrom === 'anchored-fork-point' ? `the value at ${dflt}'s genuine fork point (the working tree moved default_branch)`
      : `the value at ${dflt}'s fork point`;
  return `review.codex_model ${shown} in the working tree is not used: this round runs ${trustedModel}, ${source}; the edit applies once it is on ${dflt} and this branch includes it`;
}

// #445: why an effort lane is not the one the working tree's pipeline.yml gives. -> the clause codex-review's effort-mismatch message appends.
export function effortNoteText(note, defaultBranch) {
  const from = note.from === 'built-in' ? 'the built-in lane' : note.from === 'anchored-fork-point' ? `the lane at ${defaultBranch}'s genuine fork point` : `the lane in the pipeline.yml at ${defaultBranch}'s fork point`;
  return `the working tree's pipeline.yml alone gives ${note.workingTree}, but each review.effort lane is the higher of the working tree's and ${from} (here ${note.configured}), so a lower lane applies only once it is on ${defaultBranch}`;
}
