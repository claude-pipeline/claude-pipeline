// `pipeline merge --pr N`: the ONLY sanctioned agent merge path. It trusts nothing it did not just re-read: the gate
// file only names the head and patch that were approved (and must still match, and be fresh); everything else is
// re-proved LIVE, by running the whole final gate again immediately before the merge command, because a gate file is
// just JSON on disk and anyone can write one. Only then does it run the project's merge command with the approved head
// SHA (so a head that moved can never merge). It then waits for GitHub to say MERGED, re-checking the blockers on every
// poll; anything else ends with auto-merge disabled, because an unattended queued merge could land later on a base nobody
// verified against.
import { EXIT, UnavailableError, UsageError, parseCommandArgs, intOption } from '../lib/cli.mjs';
import { fill } from '../lib/config.mjs';
import { Fail, guarded, requireConfig, resolveRepo } from '../lib/cmd-common.mjs';
import { withReviewLock } from '../lib/review-context.mjs';
import { createGitHub, guardGh } from '../lib/github.mjs';
import { headSha } from '../lib/git.mjs';
import { GhError, envWithGhDir, killTree, runShellAsync } from '../lib/proc.mjs';
import { postEvent } from '../lib/run-events.mjs';
import { proofLine } from '../lib/run-record.mjs';
import { createRunRecorder, inFlightSince, resumedRunState } from '../lib/run-progress.mjs';
import { bringUpToDate, updateTiming } from '../lib/updatebranch.mjs';
import { loadState } from '../lib/state.mjs';
import { capLowItems, substituteInventory } from '../lib/triage.mjs';
import { approvalConfigDirHint, approvalGap, areasBlock, holdBlock, holdDigest, queuedApprovalAt, readyLine, shortRulingsLine } from '../hooks/lib/owner-go.mjs';
import { ASK_TEXT_MAX, MERGE_DONE_PREFIX, MERGE_PICKS, MERGE_PICK_VARIANTS, MERGE_PICK_WORDS, clickNotes, mergeAsk, mergeManyAsk, questionLength } from '../hooks/lib/owner-go-click.mjs';
import { asciiLine } from '../lib/triage.mjs';
import { askFields, clickConfigRefusal, clickGate, cutAtWord } from '../lib/click-ask.mjs';
import { listWorktrees } from '../lib/local-branches.mjs';
import { RESTORE_NOTE, findOrphanedLift, holdTiming, mergeInProgress, parkNoteOf, readEligibleHold, recoverOrphanedLift, withHoldLifted, withMergeLock } from '../lib/hold.mjs';
import {
  GATE_FILE, PR_FIELDS, READABLE_MERGE_STATES, abandonMerge, baseMovedAfterMerge, disableAutoMerge, evaluateGate, evaluateOwnerGo, gateRefusals, localContentHash, mergeTiming, ownerGoBaseProblem, ownerItemsMoved, substituteRouteProblem, preMergeProblems, readReviewJson,
  waitBlockers, waitForMerge,
} from '../lib/finalgate.mjs';
import { classifyMergeCommand, cleanStatusRetry, commandTail, waitFailureNote } from '../lib/merge-cleanup.mjs';
import { hashBranch } from '../lib/risk.mjs';

// The default branch the gate resolved for its run (finalgate.mjs#evaluateGate's trustedBranch), recorded in the gate file; absent (an older gate file) -> undefined, so the hash helper works it out.
const trustedBranchOf = (gate) => (typeof gate?.trustedBranch === 'string' && gate.trustedBranch !== '' ? gate.trustedBranch : undefined);
import { QueueUnreadable, clearSessionHold, endRecord, guardLinks, guardQueuedCapMs, guardRerunGraceMs, holdOnSignal, predatesQueueMessage, queueCatchUpState, queueModeFor, readQueueRecord, recordOwnsHold, recordedHold, recoverQueuedLift, repeatedFailure, restoreHoldLabel, setHold, settleGuardStatuses, SAME_FAILURE_MESSAGE } from '../lib/merge-queue.mjs';
import { approvalGapSince, createQueueRoute, queueTiming, isDefaultMergeCommand, gateFreshSince, recheckGated, recheckOwnerGo, restoreHoldOnTerminal } from '../lib/queue-route.mjs';
import { bestEffortSweep, defaultNotify } from '../lib/queue-sweep.mjs';
import { withUpdateKick } from '../lib/update-schedule.mjs';
import { isUpstreamRepo } from '../lib/upstream.mjs';
import { checkHolds, holdBeforeUpdate, holdGate, holdGateFrom, holdsConfigured, queuedBehindFrom, queuedBehindRefusal, recordSuccessor, releaseHold, unreleasedWarning } from '../lib/merge-hold.mjs';

export const meta = {
  summary: 'merge the PR if (and only if) the final gate passes again, live; waits for MERGED',
  usage: 'pipeline merge --pr N [--owner-approved-head SHA --owner-approved-items DIGEST | --owner-go] [--repo DIR]   -> {ok, merged, mergeSha, updateKick? (a merged pipeline-repo PR on a Mac with the auto-update job: scheduled | skipped:<why> | failed), warning?, warnings?, holdLifted?, commandExitCode?, localCleanup?, commandOutput?, note?, retryable? (clean-status: a failed merge that is safe to run once more), next?} ; pipeline merge --pr N --dry-run [--owner-go] [--repo DIR]   -> {ok, dryRun:true, wouldMerge, ownerItems? (absent when a hard-stop or integrity scan could not run), blockers:[{kind, detail}], ownerStep (behindNote? when behind but accepted for the tip that was evaluated, behindRefusal? = why a behind PR is not accepted)} : the verdict without merging or writing anything (see --dry-run below) ; --owner-go (work that never ran the review skill: no final-gate.json) merges the local HEAD when the PR is open, not a draft, MERGEABLE, not behind its base, without a blocking label, every required check is green on that head, the scan of GitHub\'s own range merge-base(baseRefOid, HEAD)..HEAD passes (check scan-range: base commit present locally, no replace ref / grafts / shallow clone, GitHub\'s pulls/N/files list matches the local diff) and the diff has no blocking hard-stop or test-integrity violation, AND the owner-go hook recorded the owner\'s "merge" for this PR, that head, the LIVE items digest (items none when the diff has no owner item; a diff with chat-mode owner items needs a record for exactly their digest) and, for protected areas, the `Areas <ids>` line shown directly above the Head line (error live-check / owner-go / pre-merge otherwise, naming the lines to show; the last look re-reads baseRefOid and headRefOid and refuses when either moved and, outside the merge queue, the base branch\'s tip too (compare API, pre-merge: "<branch> moved since the check"; GitHub\'s baseRefOid does not follow the branch, so behind-ness is read from the compare\'s tip and the tip is held again on every poll of the merge wait: a queued merge is abandoned when it moves; a merge that landed anyway is kept and reported as baseMoved {from, to} (+ warning) read from the merge commit\'s first parent, or baseNote when that cannot be judged: a rebase merge, an unreadable commit; a non-queue repo without strict protection has no server-side "expected base", so a push to main between the last observation and GitHub\'s merge cannot be refused: the merge queue is the fix), and on both routes refuses a PR body that lists several issues after one closing keyword ("Closes #1, #2" closes only #1; the dry run lists it as a pre-merge blocker); output mode owner-go, nothing written); a needs-human hold the request named (Hold line, hold field, lift wording; see docs/cli.md Owner-go) is lifted by that same owner word and put back whenever nothing merged (output holdLifted on a merge; holdRestored + holdRestoredNote, holdKept + holdKeptNote, holdRestoreUnverified + holdRestoreNote or holdRemovedByOther otherwise; error hold | hold-recovery | hold-restore | merge-in-progress; hold-restore carries holdRestoreFailed: true and exit 1; hold-recovery disarms auto-merge first and adds autoMergeDisarmFailed: true when it could not (disable it by hand) or prMerged: true when the PR merged after all; merge-in-progress = another P merge for the same PR runs on this machine (per-PR lock; other machines are not seen), nothing changed); both routes first put right an earlier --owner-go run that lifted a hold and died (hold-recovery; the dry run lists it as blocker hold-lift-orphan, a lift that cannot be verified as hold-lift-unverified, a merge running now as merge-in-progress); when the review skill ran for the PR (a triage or review-complete comment of ours, or a local review state) the check review-complete also needs the review completed for exactly this content, the local state equal to the published one and every dismissal shown (rulings: the block the owner is shown, ownerStep.closing (say-merge only) = the closing lines to end the reply with, pasted verbatim: the Rulings block when present, Areas, Hold, Head, then the 🔀 line, joined by a newline (the behind / queue / park notes are not part of it); ownerStep.rulings = `Rulings <digest12>` and its rows, printed directly above the Areas / Hold / Head lines; ownerStep.rulingCount; absent for an ordinary PR); a dismissal Claude made counts as an owner item on the gated route (ownerMerge > 0); both routes run under the review lock of the PR (merge lock first, then review lock) from before the live read until MERGED or until nothing merged and auto-merge is disarmed, so a review writer waits and then fails lock-timeout; a merge that cannot take it refuses lock-timeout with nothing changed (the dry run takes no lock); exit 0 merged (mergeSha:null + warning when GitHub cannot name the merge commit), 1 not merged / refused (error: gate|behind-base|live-check|pre-merge|queued-behind|hold-unreadable; behind-base = the base moved: the branch was updated (or the update failed, see outcome), re-verify and run final-gate again), 3 GitHub unavailable. For a repo with merge.hold_command / hold_release_command / hold_check_command (a cooperative merge lock of its own) the repo\'s read-only hold check runs before anything is updated or merged: on --owner-go right after that recovery (hold-recovery), before the live check and the owner-go approval check; on the gated route after that recovery, the gate-file check (error gate) and the resumed-run / ownerMerge checks read from the gate file (error pre-merge), before the branch is brought up to date and the live gate: another PR\'s active hold that would block this one is error queued-behind {verdict: hold:queued-behind, blockedBy:[PR numbers], holds, doNotUpdate:true, reason} (nothing is updated or merged; do NOT run update-branch; wait, or the owner merges the PR ahead; a fresh "merge" is needed afterwards), an unreadable check is error hold-unreadable (retry later); the check runs again before every branch update, and a merge command whose output says hold:queued-behind is mapped to queued-behind too (cooperative: only a hold-aware merge command catches a hold taken after the check). The gated route\'s branch update (the behind-base step) is taken under this PR\'s own hold: the hold is TAKEN right before the update PUT once the check shows nothing ahead and the check runs again after the take (hold in the refusal output: {taken, tookThisCall, take}); the update\'s merge commit is recorded as the pipeline\'s own successor head (successors in the refusal) so a later `merge-hold --release --reason new-commits` keeps the hold. This call releases at once a hold its take may have written (every take that ran, whatever its exit code: exit 1 means refused OR not confirmed, and the provider can add the label before it fails to confirm; releasing a label that was never written is a harmless no-op), and the refusal carries holdRelease {reason, confirmed, code, lines} (a release that was not confirmed is also a warnings line), when an older hold turns up after the take (queued-behind; holdTaken), when the re-check cannot be read after an unconfirmed take (hold-unreadable; a CONFIRMED hold is kept, the refusal then says holdTaken: true) or when the update conflicts (behind-base / rebase-needed, reason update-conflict: a hand merge follows); every other failed update and an accepted one keep the hold. The dry run takes and releases nothing. While it runs the run record of the PR shows inFlight {kind: merge} and step merge; for a repo with verify.deferrable_steps the proofs of the live gate (where each deferrable step was proved: the Mac, or a GitHub run and attempt) are recorded in the run record and in an append-only ci-proof-used event comment before the merge command, and when either write fails nothing is merged (error pre-merge); warnings lists a run record write that failed (never fatal). A run record marked resumed (`P checkpoint --resumed`: a run taken over by ship resume) refuses with error pre-merge unless the owner approved it; so does a run record that cannot be checked (unreadable, invalid or unsupported: it may be a resumed one), and with owner_approval: chat a gate with ownerMerge > 0. Approved = --owner-approved-head names the full gate head, --owner-approved-items the gate\'s ownerItems, AND the owner-go hook recorded the owner\'s \"merge\" for exactly that PR, head and item set (the flags alone refuse); the live gate must still show those ownerItems. Behind its base (--owner-go only, real run and --dry-run; the gated route still updates the branch): refused as behind-base unless the BASE commit\'s .claude/pipeline.yml (never the PR\'s own copy) has merge.behind_base: disjoint AND mergeStateStatus is CLEAN|HAS_HOOKS|UNSTABLE|BLOCKED (never BEHIND / DIRTY / UNKNOWN) AND mergeable is MERGEABLE AND the paths main changed since the merge base (git diff -M, renames as both names, compared NFC and case-folded) share none with the PR\'s paths AND none matches .github/**, .claude/pipeline.yml, scripts/verify*, **/.gitattributes, **/.gitmodules, **/.nvmrc, **/.node-version, **/.tool-versions, the base\'s verify.ci_proof_inputs or its merge.behind_base_stale_paths AND main removed no directory the PR adds into; the output then carries behind {behindBy, mergeBase, baseRefOid, baseTip, mainFiles, rule: disjoint} (null when up to date; baseRefOid is GitHub\'s PR field, which does not follow the branch, baseTip is the base branch\'s tip from the compare API that the verdict is for), the dry run\'s say-merge ownerStep gains behindNote (show it above the Areas / Head lines) and, when a behind PR is not accepted, behindRefusal; the dry run holds its own compare against the evaluated tip, and a tip that changed since the check is a blocker. The owner\'s "merge" stays bound to head + items (+ Areas), not to main\'s commit: the real run re-checks all of this against the base it finds. Every --owner-go merge also pins GitHub\'s baseRefOid while it waits: a base that moved off the evaluated one disables auto-merge and the run exits 1 (not merged). --dry-run (an agent previewing the verdict; never run the repo\'s merge command for that; for a repo with the hold keys it DOES run the repo\'s read-only hold check, reports holds {readable, blockedBy} and names a blocking or unreadable hold as blocker merge-hold, and withdraws every "update the branch" advice from the blockers while a hold is ahead) runs the same checks as the real run (gate file, resumed-run guard, ownerMerge, behind base, the live gate, the --owner-go preconditions) and stops before anything that writes or merges: it never updates the branch (behind-ness is read from GitHub: mergeStateStatus BEHIND, or the compare API showing the head lacks the base tip; blocker behind-base; UNKNOWN / DIRTY or a compare error: behind-base-unverified), writes no run record, event, label, comment or file, and changes no git state (no fetch: for a repo with verify.deferrable_steps the base proof settings are read from the GitHub contents API at the PR\'s baseRefOid, which must exist locally, else blocker proof-settings-unverified). It collects every blocker it can find instead of stopping at the first, and names the owner step instead of refusing on it: ownerStep null (a low-risk review: P merges by itself; or a hardstops / integrity scan that could not run: fix that blocker first, nothing is handed off) | {kind: say-merge, line, areas?, areaIds?, hold?, holdInfo?, ready?, parkNote?} (the exact "Head … · items … · repo …" line; for --owner-go the items are the LIVE scan\'s digest, and for protected areas `areas` is the `Areas <ids>` line to print directly above it; with an eligible needs-human hold (--owner-go, owner_approval: chat, needs-human the only blocking label, a complete readable timeline) `line` carries `· hold <id>`, `hold` is the `Hold <id> by <login> at <ISO>` line to print between Areas and Head, `holdInfo` {id, login, at} the hold as the timeline event shows it (the account is shared: never call it the owner or the agent hold), `ready` the exact 🔀 line ending `and lift its needs-human hold` to close the reply with (without a hold there is no `ready`: print the plain 🔀 line), `parkNote` {label, text, updatedAt} the newest agent-written needs-human park comment as one line prefixed `quoted note: `, only when it was updated at or after the hold event) | {kind: owner-runs, command} (gated route: ownerMerge > 0; --owner-go: a blocking hard-stop / integrity violation, or any owner item under owner_approval: label; the repo\'s merge.command filled with PR and head, which the owner runs) | {kind: owner-approval-flags} (a resumed or unchecked run record); for a repo with the hold keys every non-null ownerStep also carries holdEligible: true only for a say-merge / owner-runs ending whose blockers are none, or only the owner-items check and the hardstops / integrity checks behind it when they are a real verdict (hits / violations; a scan that could not run, "could not evaluate" / "could not diff", leaves ownerStep null) (the hand-off may take the merge hold; any other blocker, a hold ahead or an unreadable hold check makes it false). It grants nothing: the real run re-checks the owner\'s record. Exit 0 wouldMerge (given the owner\'s word where ownerStep says so), 1 blockers, 2 --dry-run with --owner-approved-head / --owner-approved-items, 3 GitHub unavailable ; a PR a Claude stand-in reviewed while Codex was out of quota (a substitute round or second review in the review state) carries the owner item `review-substitute substitute <digest>` (area `substitute`, in the --owner-go Areas line): the gated route and the queue recheck refuse it (error substitute-owner-go-only: ask with `merge --pr N --dry-run --owner-go`, whose ownerStep.substitute lists the reviews), owner_approval: label refuses it on every route (error substitute-label-mode: the owner merges by hand), and a changed inventory (one more substitute round or second review) never rides on an older "merge"' + "; a PR holding a cap-low deferral (an accept `triage cap-defer` turned into a follow-up unapplied) is refused the same way on the gated route and the queue's gated recheck (error cap-low-owner-go-only: ask with `merge --pr N --dry-run --owner-go`, whose Rulings block lists the deferred rows; no approval flag clears it); click-to-approve (#261, owner_approval: chat, --dry-run --owner-go only): pipeline merge --pr N --dry-run --owner-go --ask [--repo DIR]   -> the same output plus ask: {askId, questions} when ownerStep is a say-merge with no blocker: a merge question whose text is EXACTLY ownerStep.closing (Rulings, Areas, Hold, Head, 🔀), written as an ask file (one-time use, expires after 24 h, superseded by a newer ask for the same PR), which the review skill passes to AskUserQuestion verbatim; when the dry run says wouldMerge (true), the PR carries no needs-human hold (ownerStep.hold unset) and the request carries no Rulings block (ownerStep.rulings, which also lists cap-low deferrals) and no substitute review (ownerStep.substitute) the dialog is merge-v2-recommended: `Merge (Recommended)` first, its description opening with the fixed why (the merge dry run found nothing blocking this head: the PR is open, the CI checks the pipeline requires are satisfied, it has no blocking label and no pipeline pause or rollback issue is open; the dry run does not by itself prove a review ran), then `Not yet`; otherwise (wouldMerge not true, a needs-human hold the closing lifts, which the why would contradict, or something for the owner's own judgement: Rulings or a substitute review, cp #1203) the neutral merge-v1 dialog (`Not yet`, `Merge`; also what an ask issued before the variants still is). The owner-go hook records a human click on Merge (either dialog) as the same \"merge\" a typed prompt records (the transcript must show a human answered it; typing still works). Claude's own pick (--ask --recommend merge|not-yet --why TEXT, only together, only with --ask and one PR; #1437) puts that option FIRST labelled (Recommended) (merge-v2-claude-merge: Merge (Recommended), Not yet; merge-v2-claude-not-yet: Not yet (Recommended), Merge; a pick of merge over a request that already gets merge-v2-recommended keeps that dialog) and adds ONE row, `Claude recommends <merge|not yet> because <why>.` (TEXT is one ASCII line of at most 300 characters; untrusted), above the closing block, which stays exactly as printed and last; the output then also carries claudeRecommend, claudeWhy and dialogVariant. A click on Merge (Recommended) records what Merge records, Not yet (Recommended) records nothing. Its first line, when the PR body has a `## In plain English` section, is `What was done: <that section, one ASCII line, at most 600 characters>` (above the recommendation row; none otherwise; with --prs each PR gets its own row `#N What was done: ...`, grouped above the Areas / Head lines); the closing stays last and unchanged. Exit 2 (nothing changed) for one of the two flags alone, without --ask, with --prs, an unknown value, or a blank or over-long --why. Otherwise ask: null and askSkipped: owner_approval is not chat | owner_go.click is off | Claude Code build unknown or not allowlisted for clicks | dialog hooks not approved (the owner runs `pipeline owner-go approve-dialog-hooks` once, see `pipeline owner-go`) | not-say-merge | blockers | the ask could not be issued. The plain --dry-run (no --ask) writes nothing, as above; --ask is the one exception: it writes the ask file in the owner-go state folder of the account, never anything in the repository or on GitHub ; pipeline merge --dry-run --owner-go --ask --prs a,b[,c,d] [--repo DIR]   -> {ok, dryRun:true, prs:[{pr, wouldMerge, blockers, ownerStep, included, excludedReason?}], ask | askSkipped}: 2-4 PRs of this repository (each is dry-run in the worktree that has its branch checked out; none found = excluded no-worktree; a PR whose own worktree config has owner_go.click off or is not owner_approval: chat = excluded click-off), mutually exclusive with --pr; a PR is included when its dry run is a say-merge with no blocker, no Rulings block and no Hold; the one question lists each included PR's Areas and Head lines prefixed with #N and ONE 🔀 Ready to merge #a, #b line, with a choice per PR (Merge #N); the owner ticks the PRs to merge (recorded as one \"merge #a #c\"); fewer than two included = askSkipped fewer-than-two-ready (ask per PR instead)",
};

const APPROVAL_FLAGS = "--owner-approved-head <full head> --owner-approved-items <the gate's ownerItems>";
const OWNER_MERGE_REASON = `the final gate left items for the owner (owner_approval: chat): the owner must say "merge" for this exact head and item set (then pass ${APPROVAL_FLAGS})`;

const refuse = (error, reasons, extra = {}) => ({
  exitCode: EXIT.FAILED,
  output: { ok: false, merged: false, error, reasons, message: error === 'gate' ? 'run final-gate again' : reasons.join('; '), ...extra },
});

// `refuse` for a run whose queue precheck discharged another head's live record and put its needs-human label back: every refusal this run makes afterwards
// also carries `carried` (holdRestored + holdRestoredNote, or the failed-restore fields), filled in from the precheck's holdFields (R1-F1).
const refuseCarrying = (carried) => (error, reasons, extra = {}) => refuse(error, reasons, { ...carried, ...extra });

// Runs a merge flow with its `carried` object (filled from the precheck's holdFields as the flow goes). A GitHub read that throws after the precheck put the label back leaves
// through guardGh as an unavailable (exit 3) result; the carried fields go with it, since the old record is already terminal and no later run would report the restore (#238).
async function carryingGhFailure(body) {
  const carried = {};
  try {
    return await body(carried);
  } catch (err) {
    if (err instanceof GhError && Object.keys(carried).length > 0) throw new UnavailableError(err.message, { ...carried });
    throw err;
  }
}

// A merge-hold refusal (lib/merge-hold.mjs holdGate / queuedBehindRefusal, or a bringUpToDate outcome carrying one) as a merge refusal.
// holdTaken / holdRelease / hold (step 1b: this call took the hold before its update, and what became of it) are passed through.
const holdRefuse = (r, extra = {}) => refuse(r.error, [r.reason], {
  ...(r.verdict ? { verdict: r.verdict, blockedBy: r.blockedBy, doNotUpdate: true, ...(r.holds ? { holds: r.holds } : {}) } : {}),
  ...(r.holdTaken !== undefined ? { holdTaken: r.holdTaken } : {}), ...(r.holdRelease ? { holdRelease: r.holdRelease } : {}), ...(r.hold ? { hold: r.hold } : {}), ...extra,
});
const HOLD_OUTCOMES = new Set(['queued-behind', 'hold-unreadable']);
// A failed merge command whose full output says the PR is queued behind another's hold (repos with the hold keys only).
const queuedBehindOf = (config, ran) => (holdsConfigured(config) && ran.code !== 0 ? queuedBehindFrom(`${ran.stdout}\n${ran.stderr}`) : null);

// Queue mode, read live: { on: boolean, state } (state = the one GraphQL read, for a caller that needs the entry) or { refusal } (QueueUnreadable = queue-unreadable: refuse, never fall back to a direct merge).
function readQueueMode({ gh, pr }) {
  try {
    const { queue, state } = queueModeFor({ gh, pr });
    return { on: queue, state };
  } catch (err) {
    if (err instanceof QueueUnreadable) return { refusal: refuse('queue-unreadable', [err.message]) };
    throw err;
  }
}

// The needs-human hold in queue mode (the plan's three-state machine; lib/merge-queue.mjs settleRecord is the one place that decides). The QUEUE ENTRY, through the
// record, owns a hold the owner's "merge" lifted: it stays lifted while the PR waits and goes back once, at an unmerged terminal end.
// `getHold()` = the hold THIS process lifted (null on the gated route and on a restart: the record already has it).
function queueHoldSeams({ gh, root, pr, getHold }) {
  return {
    // After openRecord, before every attempt: the lifted hold is written to the record with its full binding, so a signal or a crash from here on knows about it.
    onBeforeAttempt: async ({ rec }) => {
      const hold = getHold();
      if (hold === null || rec?.hold) return;
      setHold(root, pr, { id: hold.id, login: hold.login, at: hold.at, holdBlock: holdDigest(hold), liftedAt: new Date().toISOString() });
    },
    // An unmerged end: the owned label goes back, once (a label that is on already is a new hold and is left). A failed restore keeps the record open.
    onTerminal: restoreHoldOnTerminal({ gh, pr }),
  };
}
// What lib/hold.mjs needs to stay out of the entry's way: recovery that asks GitHub first (F3) and the signal / ownership hooks of withHoldLifted.
const queueRecovery = ({ gh, root, pr }) => ({ recover: ({ orphan, lift }) => recoverQueuedLift({ gh, root, pr, orphan, lift }) });
const queueLiftHooks = ({ gh, root, pr }) => ({ onSignal: () => holdOnSignal({ gh, root, pr }), owns: () => recordOwnsHold(root, pr), restored: () => clearSessionHold(root, pr) });
// The lifted hold a LIVE record still owns (a restart after the first removal): null when none. (precheck has read the record already, so a bad file refused before this.)
const liveRecordHold = (root, pr) => {
  const rec = readQueueRecord(root, pr);
  return rec !== null && rec.terminal === null ? recordedHold(rec) : null;
};

// Progress for whoever is watching the terminal: stderr only (stdout stays the one JSON result), one line each.
// (The job's stderr is its log, and `job wait --until-done` reads a line of it as an event: text that came from GitHub (check names) is flattened to one line.)
const flat = (text) => String(text).replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, ' ');
const progress = (line) => process.stderr.write(`merge: ${flat(line)}\n`);
// The first-removal side channel (#487) for createQueueRoute: the notice (stderr, queue-removal-notices.log, a banner) and the `pipeline-event` line.
const removalSeams = (env) => ({ notify: defaultNotify({ env, event: 'queue-removal' }), emitEvent: (line) => process.stderr.write(`${line}\n`) });

// An entry already exists (a re-run, or a restarted job): watch it, with the run record showing it. Nothing is gated again and nothing is enqueued.
async function watchOnly({ route, gh, pr, head }) {
  const recorder = createRunRecorder({ gh, pr });
  recorder.update({ step: 'merge', outcome: null, head, inFlight: inFlightSince(recorder, 'merge', route.maxMinutes + 15) }, { initialStep: 'merge' });
  let result;
  try {
    result = await route.enqueueAndWatch({ watchOnly: true });
  } finally {
    const out = result?.output;
    recorder.update(out?.merged === true ? { step: 'merge', mergeSha: out.mergeSha ?? null, inFlight: null } : { step: 'gate', inFlight: null });
  }
  if (recorder.warnings.length > 0) result.output.warnings = [...recorder.warnings];
  return result;
}

// Before a re-queue (the group's checks failed once): the live gate, the owner's approval and the blockers, for the SAME head (lib/queue-route.mjs recheckGated,
// shared with the queue sweep).
const queueRecheckGated = ({ ctx, ...rest }) => recheckGated({ ...rest, env: ctx.env, ownerMergeReason: OWNER_MERGE_REASON });

export const run = guarded(async (argv, ctx) => {
  const { values } = parseCommandArgs(argv, {
    pr: { type: 'string' }, repo: { type: 'string' }, 'owner-approved-head': { type: 'string' }, 'owner-approved-items': { type: 'string' },
    'owner-go': { type: 'boolean' }, 'dry-run': { type: 'boolean' }, ask: { type: 'boolean' }, prs: { type: 'string' }, recommend: { type: 'string' }, why: { type: 'string' },
  }, { allowPositionals: false });
  const many = values.prs !== undefined;
  if (many && values.pr !== undefined) throw new UsageError('--prs and --pr are mutually exclusive');
  if ((values.ask === true || many) && (values['dry-run'] !== true || values['owner-go'] !== true)) throw new UsageError('--ask and --prs go with --dry-run --owner-go (the ask is the dry run\'s closing block as a choice dialog)');
  if (many && values.ask !== true) throw new UsageError('--prs needs --ask: it only exists to build ONE question over several PRs');
  const pick = mergePickFrom(values, many);
  const prs = many ? parsePrList(values.prs) : null;
  const pr = many ? null : intOption(values, 'pr', { required: true, min: 1 });
  const root = resolveRepo(values, ctx);
  const { config } = await requireConfig(root);
  const gh = createGitHub({ cwd: root, env: ctx.env });
  // A merged pipeline-repo PR starts this Mac's scheduled auto-update right away (lib/update-schedule.mjs, the kick section; adds the one `updateKick` field, never changes the outcome).
  const kicked = async (outcome) => withUpdateKick(await outcome, { upstream: () => { const r = gh.repo(); return isUpstreamRepo(r.slug, r.host); }, ...(ctx.updateKick ?? {}) });

  // Other queued PRs of this repo are carried on first (best effort: a failure is logged, never changes this merge). The dry run writes nothing, so it does not sweep;
  // this PR's own record is left to the merge below (its precheck reconciles it).
  if (values['dry-run'] !== true) await bestEffortSweep({ root, exceptPr: pr, requeue: true, env: ctx.env ?? process.env, ...(ctx.home ? { home: ctx.home } : {}), ...(ctx.notify ? { notify: ctx.notify } : {}) });

  if (values['dry-run'] === true) {
    if (values['owner-approved-head'] !== undefined || values['owner-approved-items'] !== undefined) {
      throw new UsageError('--dry-run takes no --owner-approved-head / --owner-approved-items: it grants nothing and only reports the owner step');
    }
    if (many) return guardGh(() => dryRunMany({ root, config, prs, ctx }));
    return guardGh(async () => {
      const result = await dryRunMerge({ root, config, pr, gh, ctx, ownerGo: values['owner-go'] === true });
      return values.ask === true ? withAsk(result, { root, config, pr, slug: gh.repo().slug, ctx, pick }) : result;
    });
  }

  if (values['owner-go'] === true) {
    if (values['owner-approved-head'] !== undefined || values['owner-approved-items'] !== undefined) {
      throw new UsageError('--owner-go takes no --owner-approved-head / --owner-approved-items: it is bound to the local HEAD and the owner-go record');
    }
    // One merge per PR at a time on this machine: recovery below must never run under a live merge (lib/hold.mjs withMergeLock).
    return kicked(guardGh(() => withMergeLock({ gh, pr, env: ctx.env ?? process.env, refuse, fn: (track) => underReviewLock({ root, pr, ctx, fn: () => ownerGoMerge({ root, config, pr, gh, ctx, track }) }) })));
  }

  return kicked(guardGh(() => withMergeLock({ gh, pr, env: ctx.env ?? process.env, refuse, fn: (track) => underReviewLock({ root, pr, ctx, fn: () => carryingGhFailure(async (carried) => {
    const refuse = refuseCarrying(carried);
    // Queue mode (GitHub requires a merge queue on the base) is read live, once, after the locks; unreadable = refused, never a direct merge.
    const queue = readQueueMode({ gh, pr });
    if (queue.refusal) return queue.refusal;
    // 0. A lift comment with no label and no merge (an `--owner-go` run that died after removing needs-human) is put right before anything else.
    const recovered = await recoverOrphanedLift({ gh, pr, refuse, strict: false, env: ctx.env ?? process.env, disableAuto: () => disableAutoMerge({ pr, cwd: root, env: ctx.env }), queue: queue.on ? queueRecovery({ gh, root, pr }) : null });
    if (recovered !== null) return recovered;
    // A PR a Claude stand-in reviewed never merges on this route (owner-go only; label mode: by hand), whatever approval flags are passed.
    const substituteRefusal = substituteRouteProblem({ root, config, pr, route: 'gated' });
    if (substituteRefusal !== null) return refuse(substituteRefusal.error, [substituteRefusal.reason], { reason: substituteRefusal.reason });
    // 1. The gate file must name this head and this patch, in this repo, and be fresh. It is only a binding: it proves nothing by itself.
    const gate = readReviewJson(root, GATE_FILE);
    const head = headSha({ cwd: root });
    let hash = '';
    try {
      hash = localContentHash(root, config, trustedBranchOf(gate)); // the branch the gate measured from, so both hashes agree
    } catch { /* gateRefusals reports the mismatch */ }
    const refusals = gateRefusals({
      gate, pr, head, prHead: gh.prView(pr, [...PR_FIELDS]).headRefOid, hash, repo: gh.repo().slug,
    });
    if (refusals.length > 0) return refuse('gate', refusals);
    // Queue mode: GitHub is asked first. A merged / queued PR is reported or watched without gating again (nothing here can enqueue),
    // a PR whose record already ended needs a fresh owner "merge" (pre.since), and a removed one is re-queued by the normal flow below.
    let route = null;
    let pre = null;
    const approval = { items: gate.ownerItems ?? null, areas: null, rulings: null, ownerRequired: false };
    if (queue.on) {
      route = createQueueRoute({
        gh, root, config, pr, head: gate.head, route: 'gated', env: ctx.env ?? process.env, refuse, track, log: progress,
        ...removalSeams(ctx.env ?? process.env),
        approval,
        // (a watch-only resume returns before the run record is read: the live record says whether the enqueue stood on the owner's word, and then the word must still be on record, as for the sweep: R2-F1)
        recheck: () => queueRecheckGated({ root, config, pr, gh, ctx, gate, ownerApproved: values['owner-approved-head'] !== undefined || readQueueRecord(root, pr)?.approval?.ownerRequired === true }),
        ...queueHoldSeams({ gh, root, pr, getHold: () => null }),
      });
      pre = await route.precheck();
      if (pre.done) return pre.done;
      Object.assign(carried, pre.holdFields);
      // (the record of this head already ended: the decision is judged below, once the run record says whether the owner's word is required: staleEnd)
      if (pre.watch) return watchOnly({ route, gh, pr, head: gate.head });
      // A branch whose merge script may not know the queue is refused here, before anything else is read or written (queue-branch-predates-switch).
      const predates = await route.checkBranch();
      if (predates !== null) return predates;
    }

    // 1a. A resumed run never merges on its own: the run record and the run-resumed events (both viewer-authored, so not forgeable by a commenter) say whether this
    // run was taken over from an earlier session (an older record from `ship resume` carries the flag; the event is the append-only copy a record overwrite cannot erase); if so the owner's approval of THIS exact head must come in as a flag. Read before
    // anything irreversible. A record or events that cannot be checked (unreadable comments, an invalid or newer record) fail CLOSED: it
    // may be a resumed one, so it needs the same approval. No record (absent) or a legacy comment, and no event, is an ordinary run.
    // Why (#58): the flags were the agent's own word. They now only name what the owner approved: the owner-go recorder (a
    // UserPromptSubmit hook that only the owner's typed prompt reaches) must hold a "merge" for exactly this PR, this full head
    // and this owner-item set, as shown to the owner in the reply right before it (Head and 🔀 lines). See hooks/lib/owner-go.mjs.
    let approvalProblem = null;
    if (values['owner-approved-head'] !== undefined) {
      if (values['owner-approved-head'] !== gate.head || !/^[0-9a-f]{40}$/.test(gate.head)) approvalProblem = '--owner-approved-head is not the gate head';
      else if (typeof gate.ownerItems !== 'string') approvalProblem = 'the gate file names no owner-item set (written by an older final-gate): run final-gate again';
      else if (values['owner-approved-items'] !== gate.ownerItems) approvalProblem = `--owner-approved-items is not the gate's owner-item set (${gate.ownerItems})`;
      else if (gh.repo().host !== 'github.com') approvalProblem = hostProblem(gh);
      else {
        const gap = approvalGap({ repo: gh.repo().slug, pr, head: gate.head, items: gate.ownerItems, areas: null, hold: null, rulings: null }); // the gated route binds items only (a Claude dismissal is one of them, E3)
        if (gap !== 'ok') approvalProblem = missingApproval(gap, `${gh.repo().slug} #${pr} head ${gate.head.slice(0, 12)} items ${gate.ownerItems}`, `show the request (Owner-merge approval in the review skill: \`${requestParts({ head: gate.head, items: gate.ownerItems, repo: gh.repo().slug }).line}\`) and wait for the owner to type "merge"`, { repo: gh.repo().slug, pr, head: gate.head, items: gate.ownerItems, areas: null, hold: null, rulings: null });
      }
    }
    const ownerApproved = values['owner-approved-head'] !== undefined && approvalProblem === null;
    const withProblem = (reason) => (approvalProblem ? `${reason} (${approvalProblem})` : reason);
    const { resumed, unchecked } = resumedRunState(gh, pr); // (the record's mark OR a viewer-authored run-resumed event; either unreadable => unchecked)
    // The record of this head already ended (pre.since): it re-queues only on a fresh decision newer than that end, and a new record starts with a new one-retry budget (unless the head already failed the same way twice: the queue precheck refuses it first).
    // Where the owner's word is required (a resumed run, a run record that cannot be checked, items for the owner) that decision is the owner's "merge" newer than the end:
    // a final-gate run after the end never revives an older word (R1-F1). Otherwise a final-gate run that passed after the end is enough, or a fresh word.
    const wordRequired = resumed || unchecked !== null || Number(gate.ownerMerge) > 0;
    const freshWord = () => approvalGapSince({ repo: gh.repo().slug, pr, head: gate.head, items: gate.ownerItems, areas: null, hold: null, rulings: null }, pre.since) === 'ok';
    approval.ownerRequired = wordRequired; // (stored on the queue record: the sweep re-queues it only while the word is still on record)
    const staleEnd = (liveItems) => pre?.since !== undefined && (wordRequired || liveItems ? !freshWord() : !freshWord() && !gateFreshSince(gate, pre.since));
    const wordWhy = resumed ? 'this is a resumed run' : unchecked !== null ? `${unchecked}, so the resumed-run guard cannot be checked` : 'the final gate left items for the owner';
    if (staleEnd(false)) return pre.staleTerminal(wordRequired ? wordWhy : null);
    if (!ownerApproved) {
      if (resumed) {
        const reason = withProblem(`resumed run: the owner must say "merge" for this exact head (then pass ${APPROVAL_FLAGS})`);
        return refuse('pre-merge', [reason], { reason });
      }
      if (unchecked) {
        const reason = withProblem(`${unchecked}, so the resumed-run guard cannot be checked: the owner must say "merge" for this exact head (then pass ${APPROVAL_FLAGS})`);
        return refuse('pre-merge', [reason], { reason });
      }
      // Why (#58): with owner_approval: chat a head the final gate left items for the owner on (ownerMerge > 0: hard-stop paths, test
      // changes) merged with no approval, or with one for an older head, because the flag was only read for resumed runs. Checked here
      // from the gate file (before anything touches GitHub) and again on the live gate below (the file is local and could be edited).
      if (Number(gate.ownerMerge) > 0) return refuse('pre-merge', [withProblem(OWNER_MERGE_REASON)], { reason: withProblem(OWNER_MERGE_REASON) });
    }
    const warnings = [];

    // 1b. Main may have moved since the gate ran: the gate, and the CI it waited on, then judged a tree that is NOT the one that
    // would land. Bring the branch up to date on GitHub (one update; expected_head_sha = the approved head), then refuse: the new
    // head needs its own verify + gate, so nothing merges on this attempt. Up to date already => carry on.
    // With a merge hold configured, a hold ahead of this PR is looked at BEFORE the branch is touched (a stale PR behind an older hold must
    // not be updated: that costs a CI round for nothing), and again before the update PUT itself.
    // (queue mode: no merge hold, no catch-up: GitHub's queue tests the PR on top of the base itself)
    const heldBefore = queue.on ? null : await holdGate({ config, pr, root, env: ctx.env });
    if (heldBefore) return holdRefuse(heldBefore);
    // The catch-up PUT runs under this PR's own hold (taken right before it, after the check; plan 2026-11-06-f1-lite-build), and the
    // update's merge commit is recorded as the pipeline's own successor head so the later new-commits release keeps the hold.
    const { beforeUpdate, info: holdInfo } = queue.on ? {} : holdBeforeUpdate({ config, pr, root, env: ctx.env });
    const synced = queue.on ? { ok: true, updated: false } : await bringUpToDate({
      gh, pr, expectHead: gate.head, maxCycles: 1, waitChecks: false, beforeUpdate, onSuccessor: (x) => recordSuccessor(root, pr, x), ...updateTiming(ctx.env),
    });
    warnings.push(...(synced.successorWarnings ?? []));
    // Gives back the hold THIS call may have written (holdInfo.mayHold = the take ran and started: exit 1 is "refused OR not confirmed" and may follow a written label, so any take that ran is released; a hold it did not take is never touched): { reason, confirmed, code, lines }; a release that is not confirmed is a warning.
    const releaseTaken = async (reason) => {
      if (!holdInfo?.mayHold) return undefined;
      const rel = await releaseHold({ config, pr, reason, root, env: ctx.env });
      const holdRelease = { reason, confirmed: rel.confirmed === true, code: rel.code ?? null, lines: rel.lines ?? [], ...(rel.notStarted ? { notStarted: true } : {}) };
      if (!holdRelease.confirmed) warnings.push(unreleasedWarning({ pr, reason, code: holdRelease.code, notStarted: holdRelease.notStarted === true, takeConfirmed: holdInfo.taken }));
      return holdRelease;
    };
    if (!synced.ok) {
      if (HOLD_OUTCOMES.has(synced.outcome)) {
        // This caller STOPS (a fresh owner "merge" is needed anyway), so a hold this call took is not kept while it waits for nothing:
        // an older hold won the race (queued-behind) or the re-check could not be read after an unconfirmed take (hold-unreadable; the take may
        // have written the label). A CONFIRMED hold stays when only the check was unreadable: the hold is real, a release would give away the turn.
        const holdRelease = synced.outcome === 'hold-unreadable' && holdInfo?.taken ? undefined : await releaseTaken(synced.outcome);
        return holdRefuse({ ...synced, error: synced.outcome, ...(holdRelease ? { holdRelease } : {}), ...(holdInfo ? { hold: holdInfo } : {}) }, {
          outcome: synced.outcome, updated: synced.updated, cycles: synced.cycles, head: synced.head ?? null, successors: synced.successors, ...(warnings.length > 0 ? { warnings } : {}),
        });
      }
      // A conflicting update needs a hand merge (PR-side work follows), so a hold this call took must not keep the merge line; every other
      // outcome (head-timeout, head-moved, cycle-cap, not-open) keeps it.
      const holdRelease = synced.outcome === 'rebase-needed' ? await releaseTaken('update-conflict') : undefined;
      return refuse('behind-base', [synced.message ?? `could not bring the branch up to date (${synced.outcome})`], {
        outcome: synced.outcome, updated: synced.updated, head: synced.head ?? null, successors: synced.successors, ...(holdInfo ? { hold: holdInfo } : {}), ...(holdRelease ? { holdRelease } : {}), ...(warnings.length > 0 ? { warnings } : {}),
      });
    }
    if (synced.updated) {
      return refuse('behind-base', [`the base moved: the branch was updated to ${synced.head}; pull it, re-verify and run final-gate on that head`], {
        outcome: 'updated', updated: true, head: synced.head, successors: synced.successors, ...(holdInfo ? { hold: holdInfo } : {}), ...(warnings.length > 0 ? { warnings } : {}),
      });
    }

    // 2. The live gate, immediately before the merge: every check re-evaluated against GitHub and the worktree as they are NOW.
    const fresh = await evaluateGate({ root, config, pr, gh, env: ctx.env, ...(queue.on ? { queueMode: true } : {}) });
    const failed = fresh.checks.filter((c) => !c.ok);
    if (failed.length > 0) return refuse('live-check', failed.map((c) => `${c.name}: ${c.detail}`));
    if (fresh.head !== gate.head || fresh.contentHash !== gate.contentHash) {
      return refuse('live-check', ['the live gate is for a different head or patch than final-gate.json approved']);
    }
    if (Number(fresh.ownerMerge) > 0 && !ownerApproved) return refuse('pre-merge', [withProblem(OWNER_MERGE_REASON)], { reason: withProblem(OWNER_MERGE_REASON) });
    if (Number(fresh.ownerMerge) > 0) approval.ownerRequired = true;
    if (Number(fresh.ownerMerge) > 0 && staleEnd(true)) return pre.staleTerminal('the live gate left items for the owner'); // (items for the owner the file did not show: the same fresh word is needed)
    // (an item added or swapped since the owner said "merge", same head: the owner never saw it)
    const moved = ownerItemsMoved(gate, fresh);
    if (ownerApproved && moved !== null) {
      const reason = `the owner items changed since the owner said "merge" (now ${moved.now}, approved ${moved.was}): show them and ask again`;
      return refuse('pre-merge', [reason], { reason });
    }

    // 3. From here a merge may happen: show it in the run record (inFlight, cleared on EVERY exit below).
    // The record is display, the checks are the safety: a failed write is a warning, never a refusal.
    const recorder = createRunRecorder({ gh, pr });
    recorder.update({
      step: 'merge', outcome: null, head: gate.head,
      inFlight: inFlightSince(recorder, 'merge', queue.on ? route.maxMinutes + 15 : 2 * config.merge.wait_minutes + 15),
    }, { initialStep: 'merge' });
    const attempt = async () => {
      // 3a. The live gate ran slow probes after it read the PR: look at GitHub once more, right before the merge command.
      const late = await preMergeProblems({ gh, pr, head: gate.head, ...(queue.on ? { queueMode: true } : {}) });
      if (late.length > 0) return refuse('pre-merge', late);

      // 3b. Which proof each deferrable verify step stood on (T2: the Mac, or a GitHub run), taken from THIS live evaluation, never the
      // saved gate (gate passed on run A, now run B: B is recorded). Fail CLOSED: the append-only event first, then the run
      // record, and when either cannot be written nothing is merged. A repo without verify.deferrable_steps has no proofs: no calls.
      const proofs = Array.isArray(fresh.proofs) ? fresh.proofs : [];
      if (proofs.length > 0) {
        const refuseProof = (why, detail) => {
          const reason = `could not record the verify proof on the PR (${why})`;
          return refuse('pre-merge', [reason], { reason, ...(detail ? { detail: String(detail).slice(0, 200) } : {}) });
        };
        try {
          postEvent(gh, pr, 'ci-proof-used', `pr${pr}-${gate.head.slice(0, 12)}`,
            `Verify proof used to merge #${pr} at ${gate.head.slice(0, 12)}: ${proofs.map(proofLine).join('; ')}.`, {
              repo: gh.repo().slug, pr, head: gate.head, proofs,
            });
        } catch (err) {
          return refuseProof('ci-proof-used event', err?.message ?? err);
        }
        if (recorder.update({ proofs }) === null) return refuseProof('run record', recorder.warnings.at(-1));
      }

      // 4q. Queue mode: enqueue the approved head (or run the repo's own enqueueing command), watch the entry, re-queue once.
      if (queue.on) return route.enqueueAndWatch({ requeue: pre.requeue === true, removal: pre.removal ?? null });

      // 4. Merge with the approved head (fill is strict: a missing {sha} throws instead of merging whatever head exists).
      const { waitMs, pollMs } = mergeTiming(config, ctx.env ?? process.env);
      const command = fill(config.merge.command, { pr: String(pr), sha: gate.head }, { strict: true });
      // The project command (eaglewatch: scripts/merge-pr.mjs) spawns gh itself: give it the dir gh() would have found.
      const ran = await runShellAsync(command, { cwd: root, env: envWithGhDir(ctx.env), timeoutMs: (config.merge.wait_minutes + 5) * 60_000, onStart: track.started });
      track.ended();
      const commandOutput = commandTail(ran);

      // MERGED is MERGED: a merge commit GitHub cannot name yet is a warning, not a refusal (exit 1 means "nothing merged", and
      // the caller resolves the SHA itself).
      const merged = (mergeSha, extra = {}) => ({
        exitCode: EXIT.OK,
        output: mergeSha
          ? { ok: true, merged: true, mergeSha, ...extra }
          : {
            ok: true, merged: true, mergeSha: null,
            warning: 'the PR is MERGED but GitHub did not report its merge commit after re-reading: resolve the merge SHA before anything depends on it',
            ...extra,
          },
      });

      // 5. Wait for MERGED, re-checking the blockers on every poll. If the command failed it may still have merged (a
      // branch-delete error after a merge exits non-zero), so look once before calling it a failure.
      const outcome = await waitForMerge({ gh, pr, waitMs: ran.code === 0 ? waitMs : 0, pollMs, blockers: waitBlockers(gh), log: progress, heartbeatMs: queueTiming(ctx.env ?? process.env).heartbeatMs });
      if (outcome.state === 'merged') {
        return merged(outcome.mergeSha, classifyMergeCommand(ran));
      }

      // Not merged: disarm auto-merge, then look again (it may have fired a moment before the disable).
      const abandoned = await abandonMerge({ gh, pr, cwd: root, env: ctx.env, pollMs });
      if (abandoned.merged) return merged(abandoned.mergeSha, { note: 'the PR merged while auto-merge was being disabled', autoMergeDisabled: abandoned.autoMergeDisabled });

      const { autoMergeDisabled } = abandoned;
      const failure = { merged: false, autoMergeDisabled, commandExitCode: ran.code, commandOutput };
      const behindHold = queuedBehindOf(config, ran);
      if (behindHold) return holdRefuse(queuedBehindRefusal(behindHold), failure);
      if (ran.code !== 0) {
        // #567: the exact clean-status refusal with a proven clean state says a fresh run is safe (informational on this route: the owner re-runs their own command)
        return { exitCode: EXIT.FAILED, output: { ok: false, reason: `merge command failed (exit ${ran.code}${ran.timedOut ? ', timed out' : ''}) and the PR is not merged${waitFailureNote(outcome, abandoned) ? `; ${waitFailureNote(outcome, abandoned)}` : ''}`, ...failure, ...cleanStatusRetry(ran, outcome, abandoned) } };
      }
      const base = {
        timeout: 'not merged in time',
        closed: 'the PR was closed without merging',
        error: `could not read the PR state while waiting (${outcome.error})`,
        blocked: `a blocker appeared while waiting: ${(outcome.problems ?? []).join('; ')}`,
      }[outcome.state];
      const tail = autoMergeDisabled ? 'auto-merge disabled' : 'could not confirm auto-merge is disabled: check the PR by hand';
      return { exitCode: EXIT.FAILED, output: { ok: false, reason: `${base} — ${tail}`, ...failure } };
    };

    let result;
    try {
      result = await attempt();
    } finally {
      const out = result?.output;
      recorder.update(out?.merged === true
        ? { step: 'merge', mergeSha: out.mergeSha ?? null, inFlight: null }
        : { step: 'gate', inFlight: null });
    }
    warnings.push(...recorder.warnings);
    if (warnings.length > 0) result.output.warnings = warnings;
    return result;
  }) }) })));
});

// `P merge --pr N --owner-go` (owner decision 2026-10-28): the merge route for work that never ran the review skill (no
// final-gate.json, no verify report, no review state). It merges only when ALL of these hold, read live:
//   * evaluateOwnerGo: open, not a draft, MERGEABLE, not behind its base, at the local HEAD, no blocking label, every
//     required check green on that head (guard statuses and Cross-model review only with their provenance), the scan of GitHub's
//     base..head, and no BLOCKING hard-stop, no test-integrity violation (and, under owner_approval: label, no owner item);
//   * the owner-go recorder (hooks/lib/owner-go.mjs) holds the owner's "merge" for this PR, this exact head and the owner items
//     THAT SCAN found (the reply ended with the Head line carrying `items <live digest>` and the 🔀 line; `none` when the diff has
//     none) and, for a diff with protected areas, the Areas line shown right above it — the flag itself approves nothing. The agent
//     writes the request lines, so the digest and the areas are the live scan's, never the record's: a record for `items none` never
//     covers a diff with items, and one for digest X never covers items that now hash to Y;
//   * the last look right before the merge command (preMergeProblems: head, draft, labels, a "Closes #a, #b" body, pause / rollback issues).
// It merges with the project's merge command pinned to that head ({sha}: --match-head-commit for gh), never adds a label,
// writes no gate file and records no verify proof, then waits for MERGED like the gated path (auto-merge disabled otherwise).
// Phase 3b: the owner's "merge" names owner/name on github.com; gh may resolve that name on another server (GH_HOST, an ssh host
// alias, a sole logged-in enterprise host), where it is another repository — refused, as the guard does for a direct merge.
// Why no owner "merge" stands for `what` (approvalGap): none was recorded, or one was but the prompt behind it cannot be confirmed as typed by the owner (#128).
// R2-F3: when the likely cause is the environment, not the prompt (the transcript is in a config dir this process does not know), `q` (the approval asked for) lets the reason say so.
const missingApproval = (gap, what, again, q) => (gap === 'provenance'
  ? `a "merge" is recorded for ${what}, but it cannot be confirmed as typed by the owner (its prompt is not in the transcript as the owner's, or came from a notice, another session or a scheduled turn, or was typed while the agent was still working: re-run \`P merge --pr ${q?.pr ?? 'N'} --dry-run --owner-go\` and show its FRESH closing lines${approvalConfigDirHint(q) ? `; or ${approvalConfigDirHint(q)}` : ''}): ${again}, and ask the owner to type "merge" again`
  : `no owner "merge" is recorded for ${what}: ${again}`);
const hostProblem = (gh) => `gh resolves this repository on ${gh.repo().host ?? 'an unknown host'}, not github.com, and the owner's "merge" names a repository on github.com`;

// The lines the owner is shown for a merge request, rendered in this ONE place: the Rulings block (only when Claude or the arbiter dismissed a BLOCKING / security item; the header and its rows), the Areas line (only when the diff has protected areas), the Hold
// line (only when a needs-human hold is lifted by the merge; `hold` = {id, login, at}) and the Head line (carrying `· hold <id>` for that hold), in that order (Rulings, Areas, Hold, Head).
const requestParts = ({ head, items, repo, areas, hold, rulings = '' }) => ({
  rulings,
  areas: areasBlock(areas),
  hold: holdBlock(hold),
  line: `Head ${head.slice(0, 12)} · items ${items}${hold ? ` · hold ${hold.id}` : ''} · repo ${repo}`,
});
const requestLines = (q) => Object.values(requestParts(q)).filter(Boolean);

// The reply's closing lines for a say-merge step, ready to paste as the LAST lines: Rulings block, Areas line, Hold line, Head line, then the 🔀 line (the lift form when a hold is lifted).
// Exactly the parts ownerStep prints, joined by a newline; the notes (behindNote, queueNote, parkNote) are prose above the block and never part of it.
export const closingBlock = (step, pr) => [step.rulings, step.areas, step.hold, step.line, step.ready ?? readyLine([pr])].filter(Boolean).join('\n');

// E2 (plan 2026-11-05-claude-rulings): the review lock is held for the WHOLE merge, inside the merge lock (always merge -> review): from before the live read until MERGED, or until nothing merged and
// auto-merge is confirmed disarmed (the hold put back included). Decisions are frozen while a merge is armed: a review writer waits LOCK_WAIT_MS, then fails lock-timeout. Live holders are never reclaimed.
// Taken before the hold is read or lifted, so a lock this merge cannot get is a clean refusal that changed nothing. Locks are not re-entrant: nothing under here may take the review lock again.
async function underReviewLock({ root, pr, ctx, fn }) {
  let entered = false;
  try {
    return await withReviewLock(root, pr, ctx, () => {
      entered = true;
      return fn();
    });
  } catch (err) {
    if (!entered && err instanceof Fail && err.output?.error === 'lock-timeout') {
      return refuse('lock-timeout', [`the review lock for #${pr} is held by another pipeline command: ${err.output.message ?? 'timed out'}; nothing was changed`], { reviewLockBusy: true });
    }
    throw err;
  }
}

async function ownerGoMerge(args) {
  return carryingGhFailure((carried) => ownerGoMergeCarrying({ ...args, carried }));
}

async function ownerGoMergeCarrying({ root, config, pr, gh, ctx, track, carried }) {
  const refuse = refuseCarrying(carried);
  const head = headSha({ cwd: root });
  const repo = gh.repo().slug;
  if (gh.repo().host !== 'github.com') {
    const reason = hostProblem(gh);
    return refuse('owner-go', [reason], { reason, head });
  }
  const substituteRefusal = substituteRouteProblem({ root, config, pr, route: 'owner-go' });
  if (substituteRefusal !== null) return refuse(substituteRefusal.error, [substituteRefusal.reason], { reason: substituteRefusal.reason, head });
  // Queue mode (GitHub requires a merge queue on the base): read live, once, after the locks; unreadable = refused, never a direct merge.
  const queue = readQueueMode({ gh, pr });
  if (queue.refusal) return queue.refusal;
  // Rev 4 item 4: an earlier run that lifted the hold and died is put right (label back, this run refused) before anything else.
  const recovered = await recoverOrphanedLift({ gh, pr, refuse, env: ctx.env ?? process.env, disableAuto: () => disableAutoMerge({ pr, cwd: root, env: ctx.env }), queue: queue.on ? queueRecovery({ gh, root, pr }) : null });
  if (recovered !== null) return recovered;
  // Queue mode: GitHub is asked first (see the gated route). `approval`, `extra.behind` and `rechecker` are filled in once the live scan below has run.
  let route = null;
  let pre = null;
  const approval = { items: null, areas: null, rulings: null };
  const extra = { mode: 'owner-go', head, behind: null };
  // The needs-human hold the owner's "merge" may lift; declared up here because the route's seam reads it (null on a watch-only restart, where the record carries it).
  let hold = null;
  // Before a re-queue (the group's checks failed once): the same scan, the same owner approval, the blockers, for the SAME head. Judged against the hold
  // this run lifted, else the one a live record still owns, so a resumed watch (which returns before the live scan) can re-queue too.
  const rechecker = () => queueRecheckOwnerGo({ root, config, pr, gh, ctx, head, repo, hold: hold ?? liveRecordHold(root, pr) });
  if (queue.on) {
    route = createQueueRoute({ gh, root, config, pr, head, route: 'owner-go', env: ctx.env ?? process.env, refuse, track, extra, approval, log: progress, ...removalSeams(ctx.env ?? process.env), recheck: () => rechecker(), ...queueHoldSeams({ gh, root, pr, getHold: () => hold }) });
    pre = await route.precheck();
    if (pre.done) return pre.done;
    Object.assign(carried, pre.holdFields);
    if (pre.watch) return watchOnly({ route, gh, pr, head });
    // A branch whose merge script may not know the queue is refused here, before the live scan, the hold lift and the guard wait (queue-branch-predates-switch).
    const predates = await route.checkBranch();
    if (predates !== null) return predates;
  }
  // A merge hold ahead of this PR is answered next, before the live check: a stale PR behind an older hold would otherwise fail it
  // with "behind-base ... update the branch", which is exactly what the hold says NOT to do.
  const held = queue.on ? null : await holdGate({ config, pr, root, env: ctx.env });
  if (held) return holdRefuse(held, { head });
  // The needs-human hold the owner's "merge" may lift (lib/hold.mjs; none = today's flow, the label stays a blocker). Only the labels check and the
  // look BEFORE the lift ignore it (Rev-4 8).
  ({ hold } = await readEligibleHold({ gh, pr, config }));
  // Queue mode, a restart: a LIVE record still owns the hold an earlier run lifted (the label is off), so a re-queue is judged against THAT hold. A needs-human on the PR
  // now is a NEW hold: nothing is re-queued and the record ends (the label is on already, so nothing is restored on top of it).
  const recHold = queue.on ? liveRecordHold(root, pr) : null;
  if (recHold !== null && hold !== null) {
    endRecord(root, pr, 'blocked');
    return refuse('blocked', [`a new needs-human hold (${hold.id}) is on #${pr} after the one the owner lifted (${recHold.id}): the PR was not re-queued. The owner must say "merge" for the new hold`], { head, queue: true, queued: false });
  }
  // The live scan first: the owner's record is bound to the owner items and areas IT found (read-only; nothing is written).
  // The queue decision is this run's one read: passed explicitly (false too), so the evaluation never reads the queue again and waives the behind rule on a second answer.
  const live = await evaluateOwnerGo({ root, config, pr, gh, env: ctx.env, exemptHold: hold !== null, queueMode: queue.on === true });
  if (live.head !== head) return refuse('live-check', [`the worktree moved from ${head.slice(0, 12)} to ${String(live.head).slice(0, 12)} while checking`], { head });
  if (!live.ok) return refuse('live-check', live.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`), { head });
  // A.4: never merge without the base re-read below, even if scan-range stops requiring a base sha.
  const noBase = ownerGoBaseProblem(live, { queueMode: queue.on === true });
  if (noBase !== null) return refuse('live-check', [noBase], { head });
  const asked = { repo, pr, head, items: live.ownerItems, areas: live.areas, hold: hold ?? recHold ?? undefined, rulings: live.rulingsBlockDigest, rulingRows: live.rulingRowDigests, rulingsHead: live.rulingsHead }; // (absent hold = none: a record that names a hold never approves a PR without one)
  const gap = queue.on ? approvalGapSince(asked, pre.since) : approvalGap(asked);
  // #740: a "merge" the owner typed while the agent was still working (Claude Code queued it, #191 B2) never approves, but that is what the refusal says, not a stale record or a generic provenance gap.
  // On the queue route only a word newer than the ended record's end counts (the same window approvalGapSince uses).
  const sinceAge = pre?.since !== undefined ? Date.now() - pre.since - 1 : undefined;
  const queuedAt = gap !== 'ok' && !(sinceAge !== undefined && sinceAge <= 0) ? queuedApprovalAt({ ...asked, ...(sinceAge !== undefined ? { maxAgeMs: sinceAge } : {}) }) : null;
  if (queuedAt !== null) {
    const reason = `the owner's "merge" at ${queuedAt} for ${repo} #${pr} head ${head.slice(0, 12)} was typed while the agent was still working (Claude Code queued it), so it does not count: re-run \`P merge --pr ${pr} --dry-run --owner-go\`, show the FRESH closing lines, and ask the owner once more after the reply ends`;
    const noted = [reason, ...clickNotes({ repo, prs: [pr], kinds: ['merge', 'merge-many'] })].join('; '); // (#472: a later click that is waiting, refused or declined is still said)
    return refuse('owner-go', [noted], { reason: noted, head });
  }
  if (gap !== 'ok' && pre?.since !== undefined) return pre.staleTerminal(); // (the record of this head already ended: only a fresh "merge" re-queues it)
  if (gap !== 'ok') {
    const lines = requestLines({ head, items: live.ownerItems, repo, areas: live.areas, hold, rulings: live.rulings });
    const reason = missingApproval(gap, `${repo} #${pr} head ${head.slice(0, 12)} items ${live.ownerItems}${live.areas.length > 0 ? ` areas ${live.areas.join(' ')}` : ''}${hold ? ` hold ${hold.id}` : ''}${live.rulingCount > 0 ? ` rulings ${live.rulingsHead}` : ''}`, `end the reply with ${lines.map((l) => `\`${l}\``).join(' and ')} (from \`P merge --pr ${pr} --dry-run --owner-go\`) and \`${readyLine([pr], { lift: hold !== null })}\`, and wait for the owner to type "merge"`, asked);
    const noted = [reason, ...clickNotes({ repo, prs: [pr], kinds: ['merge', 'merge-many'] })].join('; '); // (#472: a click that is waiting, refused or declined is said here, not hidden behind "no approval")
    return refuse('owner-go', [noted], { reason: noted, head });
  }

  // A.4: the scan was of GitHub's base and head as read by evaluateOwnerGo; the last look re-reads both and refuses if either moved since.
  // (outside queue mode the base branch's tip is held against the one the live check evaluated: `evaluated`)
  const late = await preMergeProblems({ gh, pr, head, base: live.baseRefOid, evaluated: live.evaluated, exemptHold: hold !== null, ...(queue.on ? { queueMode: true } : {}) });
  if (late.length > 0) return refuse('pre-merge', late, { head });

  if (queue.on) {
    // The record keeps what the owner approved (the items / areas / rulings of THIS scan) so a restart judges the same approval.
    Object.assign(approval, { items: live.ownerItems, areas: live.areas, rulings: live.rulingsBlockDigest ?? null });
    extra.behind = live.behind ?? null;
  }

  // `running.pid` (hold lift only) is the merge command's process id while it runs: a signal kills that group and disarms auto-merge before the label goes back.
  const mergeAndWait = async (running = {}) => {
    const { waitMs, pollMs } = mergeTiming(config, ctx.env ?? process.env);
    const command = fill(config.merge.command, { pr: String(pr), sha: head }, { strict: true });
    const ran = await runShellAsync(command, { cwd: root, env: envWithGhDir(ctx.env), timeoutMs: (config.merge.wait_minutes + 5) * 60_000, onStart: (pid) => { running.pid = pid; track.started(pid); } });
    running.pid = undefined; // (gone: its pid may be reused)
    track.ended();
    const commandOutput = commandTail(ran);
    // A merge that happened stays a success; where it landed is read from the merge commit (baseMovedAfterMerge): main moving after the last observation is reported, not hidden.
    const merged = async (mergeSha, extra = {}) => {
      const landed = await baseMovedAfterMerge({ gh, mergeSha, evaluated: live.evaluated, command });
      return {
        exitCode: EXIT.OK,
        output: mergeSha
          ? { ok: true, merged: true, mode: 'owner-go', head, behind: live.behind ?? null, mergeSha, ...landed, ...extra }
          : { ok: true, merged: true, mode: 'owner-go', head, behind: live.behind ?? null, mergeSha: null, warning: 'the PR is MERGED but GitHub did not report its merge commit after re-reading', ...landed, ...extra },
      };
    };
    // Every --owner-go merge (behind or not) waits with GitHub's baseRefOid pinned to the evaluated one AND the base branch's tip (compare API) held against the evaluated tip:
    // a queued merge (--auto) must not land on a base nobody checked.
    const outcome = await waitForMerge({ gh, pr, waitMs: ran.code === 0 ? waitMs : 0, pollMs, blockers: waitBlockers(gh, { base: live.baseRefOid, evaluated: live.evaluated, head }), log: progress, heartbeatMs: queueTiming(ctx.env ?? process.env).heartbeatMs });
    if (outcome.state === 'merged') return merged(outcome.mergeSha, classifyMergeCommand(ran));
    const abandoned = await abandonMerge({ gh, pr, cwd: root, env: ctx.env, pollMs });
    if (abandoned.merged) return merged(abandoned.mergeSha, { note: 'the PR merged while auto-merge was being disabled', autoMergeDisabled: abandoned.autoMergeDisabled });
    const failure = { merged: false, mode: 'owner-go', head, behind: live.behind ?? null, autoMergeDisabled: abandoned.autoMergeDisabled, commandExitCode: ran.code, commandOutput };
    const behindHold = queuedBehindOf(config, ran);
    if (behindHold) return holdRefuse(queuedBehindRefusal(behindHold), failure);
    // #567: set here, never after withHoldLifted (it spreads this output and adds the hold fields): a lifted or recovered hold means a fresh "merge" is needed, so no retryable.
    const retry = hold === null && recHold === null ? cleanStatusRetry(ran, outcome, abandoned) : {};
    if (ran.code !== 0) return { exitCode: EXIT.FAILED, output: { ok: false, reason: `merge command failed (exit ${ran.code}${ran.timedOut ? ', timed out' : ''}) and the PR is not merged${waitFailureNote(outcome, abandoned) ? `; ${waitFailureNote(outcome, abandoned)}` : ''}`, ...failure, ...retry } };
    const base = {
      timeout: 'not merged in time', closed: 'the PR was closed without merging', error: `could not read the PR state while waiting (${outcome.error})`,
      blocked: `a blocker appeared while waiting: ${(outcome.problems ?? []).join('; ')}`,
    }[outcome.state];
    const tail = abandoned.autoMergeDisabled ? 'auto-merge disabled' : 'could not confirm auto-merge is disabled: check the PR by hand';
    return { exitCode: EXIT.FAILED, output: { ok: false, reason: `${base} — ${tail}`, ...failure } };
  };

  // Both modes: lifting needs-human fires `unlabeled`, so the guards re-post `pending` on the head. Merging (direct: GitHub refuses "2 of 3 required status checks are
  // pending" and the owner's word is spent) or enqueueing (the poster would read `pending` and spend the one re-queue) before they have settled races them. So after the
  // lift (F7) wait for the re-run to show (the guard links read BEFORE the lift tell old rows from new ones) and settle green; refused as today when it does not
  // (withHoldLifted then puts the hold back). No wait, no snapshot when nothing was lifted just now (hold === null, incl. a restart re-queue).
  const reviewCheck = config.ci?.review_check === true && config.ci?.guard_checks !== false;
  let guardsBefore = null;
  if (hold !== null) {
    // An unreadable snapshot (a throw, or not a list) is read once more, then refused here: lifting without it would let the old green rows pass for the re-run. Nothing has been changed yet.
    for (let attempt = 0; attempt < 2 && guardsBefore === null; attempt += 1) {
      try { guardsBefore = guardLinks(gh.checks(pr), { review: reviewCheck }); } catch { guardsBefore = null; }
    }
    if (guardsBefore === null) return refuse('pre-merge', [`could not read the PR's checks before lifting the hold, so the guards' re-run could not be told from their old results: nothing was changed`], { head });
  }
  // The plain pre-merge look: withHoldLifted runs it right after the lift, the settle wait below runs it again right before the merge / enqueue (a blocker may appear during the wait).
  const check = () => preMergeProblems({ gh, pr, head, base: live.baseRefOid, evaluated: live.evaluated, ...(queue.on ? { queueMode: true } : {}) });
  const settleGuards = async () => {
    if (hold === null) return null;
    const { waitMs, pollMs } = mergeTiming(config, ctx.env ?? process.env);
    const problems = await settleGuardStatuses({ gh, pr, head, slug: gh.repo().slug, waitMs, pollMs, before: guardsBefore, graceMs: guardRerunGraceMs(waitMs, ctx.env ?? process.env), reviewCheck, queuedCapMs: guardQueuedCapMs(ctx.env ?? process.env) });
    if (problems.length > 0) return refuse('pre-merge', problems, { head });
    const late = await check();
    return late.length > 0 ? refuse('pre-merge', late, { head }) : null;
  };
  // Queue mode: the enqueue replaces the merge command; the lift / restore wrapper below is unchanged (the hold builder's seam: lib/queue-route.mjs onBeforeAttempt / onTerminal).
  const queueStep = async () => (await settleGuards()) ?? route.enqueueAndWatch({ requeue: pre.requeue === true, removal: pre.removal ?? null });
  const directStep = async (running) => (await settleGuards()) ?? mergeAndWait(running);
  const mergeStep = queue.on ? queueStep : directStep;
  if (hold === null) {
    const result = await mergeStep();
    if (recHold !== null && result.output?.merged === true) result.output.holdLifted = recHold.id;
    return result;
  }
  // The hold is lifted on the owner's word just before the merge command and put back whenever nothing merges (lib/hold.mjs withHoldLifted).
  return withHoldLifted({
    gh, pr, hold, head, items: live.ownerItems, repo, env: ctx.env ?? process.env, refuse,
    check,
    merge: mergeStep,
    kill: killTree,
    disableAuto: () => disableAutoMerge({ pr, cwd: root, env: ctx.env }),
    queue: queue.on ? queueLiftHooks({ gh, root, pr }) : null,
  });
}

// Before a re-queue on the --owner-go route: the live scan again, the owner's approval for what it found, and the blockers (lib/queue-route.mjs, shared with the sweep).
const queueRecheckOwnerGo = ({ ctx, ...rest }) => recheckOwnerGo({ ...rest, env: ctx.env });

// `P merge --pr N --dry-run [--owner-go]`: the verdict of a real `P merge` without anything that writes or merges. Same checks, in the same
// spirit, but every independent one is collected (an agent wants the whole list at once) and the owner's step is reported instead of
// refused on. Read-only means: no bringUpToDate (the branch is not touched; behind-ness is read), no run record / inFlight / ci-proof-used
// event, no label or comment, no merge command, no file written, and no shared git state changed (evaluateGate readOnly: no `git fetch`).
// It grants nothing: the owner's recorded "merge" is checked by the real run.
// (READABLE_MERGE_STATES is finalgate's: the real --owner-go merge and this dry run accept exactly the same GitHub states.)

// Behind-ness without the update: GitHub's own mergeStateStatus, then the compare API. Never "not behind" by default.
// -> { list: [{ kind, detail }], why, accepted }. `why` = the reason the PR is not accepted as behind (also the owner's behindRefusal note), else null; `accepted` = it is behind and
// accepted for the very tip that was evaluated.
// --owner-go (`ownerGo`): GitHub's baseRefOid never follows the base branch, so the compare API's base tip is the observation. `evaluated` is what the live check recorded about the tip
// (evaluateOwnerGo: { branch, tip, behind, accepted, reason }): this ONE look (the dry run's final observation) is held against it. The same tip = the evaluated verdict (accepted: no
// blocker; refused: its reason). Another branch or tip = "was not evaluated", never the old verdict (an acceptance of A says nothing about B). `refusal` = the live result's behindRefusal.
// `queueMode`: being behind is no problem there (the queue builds on the current base), so only conflicts are asked, and nothing is compared.
const BEHIND_ADVICE = 'update the branch (P update-branch), re-verify and run final-gate again';
const GATED_NOT_EVALUATED = 'not evaluated: the gated route does not apply merge.behind_base';
function readBehind(gh, pr, opts = {}) {
  const view = gh.prView(pr, [...PR_FIELDS, 'baseRefOid', 'body']);
  return { ...behindFrom(view, gh, pr, opts), body: typeof view?.body === 'string' ? view.body : '' };
}
function behindFrom(view, gh, pr, { ownerGo = false, evaluated = null, refusal = null, queueMode = false } = {}) {
  const state = view?.mergeStateStatus;
  const reasoned = (what, why) => (why ? `${what}; ${why}; ${BEHIND_ADVICE}` : `${what}: ${BEHIND_ADVICE}`);
  const why = ownerGo ? refusal : GATED_NOT_EVALUATED;
  if (queueMode) return { list: state === 'DIRTY' ? [{ kind: 'conflicts', detail: 'GitHub reports merge conflicts (mergeStateStatus DIRTY)' }] : [], why: null, accepted: false };
  if (state === 'BEHIND') return { list: [{ kind: 'behind-base', detail: reasoned('GitHub reports the PR is BEHIND its base (mergeStateStatus BEHIND)', why) }], why: why ?? null, accepted: false };
  const out = [];
  if (state === 'DIRTY') out.push({ kind: 'conflicts', detail: 'GitHub reports merge conflicts (mergeStateStatus DIRTY)' });
  if (!READABLE_MERGE_STATES.has(state)) {
    out.push({ kind: 'behind-base-unverified', detail: `mergeStateStatus is ${JSON.stringify(state ?? null)}, so whether the PR is behind its base is not known` });
    return { list: out, why: null, accepted: false };
  }
  try {
    const cmp = gh.compare(view.baseRefName, view.headRefOid);
    const branch = view.baseRefName;
    const lack = `the PR head lacks ${cmp.behindBy} commit(s) of ${branch} (compare API; ${branch}'s tip is ${String(cmp.baseSha).slice(0, 8)})`;
    if (!ownerGo) {
      if (cmp.behindBy > 0) return { list: [{ kind: 'behind-base', detail: reasoned(lack, GATED_NOT_EVALUATED) }], why: GATED_NOT_EVALUATED, accepted: false };
      return { list: out, why: null, accepted: false };
    }
    if (evaluated === null) {
      return { list: [{ kind: 'behind-base-unverified', detail: "the live check recorded no tip of the base branch (its compare could not be read), so whether the PR is behind its base is not known" }], why: null, accepted: false };
    }
    if (view.baseRefName !== evaluated.branch || cmp.baseSha !== evaluated.tip) {
      const was = String(evaluated.tip).slice(0, 8);
      const now = String(cmp.baseSha).slice(0, 8);
      const moved = view.baseRefName === evaluated.branch
        ? `${branch}'s tip changed from ${was} to ${now} after the check: ${now} was not evaluated`
        : `the PR's base changed from ${evaluated.branch} at ${was} to ${branch} at ${now} after the check: ${now} was not evaluated`;
      return { list: [{ kind: 'behind-base', detail: `${moved}; ${BEHIND_ADVICE}` }], why: moved, accepted: false };
    }
    if (cmp.behindBy > 0 && evaluated.accepted === true) return { list: out, why: null, accepted: true };
    if (cmp.behindBy > 0) {
      const reason = evaluated.reason ?? 'the check found the PR up to date with it';
      return { list: [{ kind: 'behind-base', detail: reasoned(lack, reason) }], why: reason, accepted: false };
    }
  } catch (err) {
    return { list: [{ kind: 'behind-base-unverified', detail: `could not compare the head with its base (${String(err?.message ?? err).slice(0, 200)})` }], why: null, accepted: false };
  }
  return { list: out, why: null, accepted: false };
}

// ---- click-to-approve: --ask (#261, plan Rev 6 B6) -------------------------------------------------------------------------------------------------------------------------------

function parsePrList(raw) {
  const parts = String(raw).split(',').map((x) => x.trim());
  if (!parts.every((x) => /^[1-9]\d{0,5}$/.test(x))) throw new UsageError('--prs must be a comma-separated list of PR numbers, e.g. --prs 12,13');
  const list = parts.map(Number);
  if (new Set(list).size !== list.length) throw new UsageError('--prs names a PR twice');
  if (list.length < 2 || list.length > 4) throw new UsageError('--prs takes 2 to 4 PRs (for one PR use --pr N --ask)');
  return list;
}

// Whether an ownerStep carries something the owner must judge: a Rulings block (a dismissed BLOCKING or security finding; it also lists the cap-low deferrals, which have no field of their own) or a substitute review.
function ownerNeedsEye(ownerStep) {
  // ownerStep.substitute is a second, unlocked read that can come back null; the evaluated Areas (areaIds) are what the request shows, so they count too
  return Boolean(ownerStep?.rulings || ownerStep?.substitute || ownerStep?.areaIds?.includes('substitute'));
}

// One PR: the dry run's output plus the merge ask. The ask's question is EXACTLY ownerStep.closing (#1936: unless that is too long, fitMergeAsk), so what a click binds is what the typed closing lines would have bound. Nothing is issued while
// the dry run lists a blocker (the skill's rule: a request with blockers is not made; a merge on it would only be refused and the owner's word spent).
// #1437: Claude's own pick on the merge dialog, from `--recommend merge|not-yet --why TEXT`: null without one, else { pick, reason }. A usage error (exit 2, nothing changed) for one flag without the other, an unknown value, no --ask,
// several PRs (--prs: one question for all of them, no single pick) or a --why that is blank or over MERGE_WHY_MAX characters. `reason` is the sanitised ASCII line the row carries (untrusted text).
export const MERGE_WHY_MAX = 300;
function mergePickFrom(values, many) {
  if ((values.recommend === undefined) !== (values.why === undefined)) throw new UsageError('--recommend and --why go together');
  if (values.recommend === undefined) return null;
  if (!MERGE_PICKS.includes(values.recommend)) throw new UsageError(`--recommend must be ${MERGE_PICKS.join('|')}`);
  if (values.ask !== true) throw new UsageError('--recommend needs --ask (it changes the dialog the ask issues)');
  if (many) throw new UsageError('--recommend does not apply to --prs (one question for several PRs has no single pick)');
  if (values.why.trim() === '' || values.why.length > MERGE_WHY_MAX) throw new UsageError(`--why is one line of 1 to ${MERGE_WHY_MAX} characters`);
  const reason = asciiLine(values.why, MERGE_WHY_MAX).replace(/[.\s]+$/, '');
  if (reason === '') throw new UsageError('--why must say why in words');
  return { pick: values.recommend, reason };
}

// The "What was done" row of the merge dialog: the PR body's `## In plain English` section (heading case-insensitive; up to the next heading of the same or a higher level, or the end; fenced code blocks and 4-space-indented code are never headings (a run of three or more backticks with another backtick later on the same line is an inline code span, not a fence, also after a list or quote marker); lone CR counts as a line ending), white space collapsed,
// common typographic punctuation mapped to ASCII, printable ASCII only, at most MERGE_DONE_MAX characters (cut at a word with "..."). Blunt fail-safes (a missing row is safe, a wrong one is not): no row when the body holds `<!--` anywhere, or any line starts with `<` (after spaces, quote or list markers; an HTML block may hold a literal heading); none when the heading appears more than once, or only indented, or an indented or list code block comes before it; a look-alike inside a fenced block is ignored only when every fence-like line is at column 0, the last fence is closed and there is no lone CR, otherwise any look-alike anywhere, even in examples, counts. null when the body has no such section or it is empty. Untrusted text: it only ever becomes the one row the click verifier re-checks.
export const MERGE_DONE_MAX = 600;
export function whatWasDoneOf(body) {
  const raw = String(body ?? '');
  // a comment hides text on GitHub and can change the fence structure; an HTML block (a <pre>, a <div>, ...) can hold a literal heading: either one anywhere in the body means no row
  if (raw.includes('<!--')) return null;
  const lines = raw.split(/\r\n|\r|\n/);
  if (lines.some((l) => /^(?:[ \t]|>|(?:[-*+]|\d{1,9}[.)])[ \t])*</.test(l))) return null;
  // each line's heading level (0 = not a heading): a fence opens at 3+ backticks or tildes (up to 3 spaces in) and closes at the same character, at least as long
  let fence = null;
  const inFence = [];
  const level = lines.map((l, i) => {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(l);
    inFence[i] = fence !== null;
    if (fence) { if (f && f[1][0] === fence[0] && f[1].length >= fence.length && /^ {0,3}(`+|~+)[ \t]*$/.test(l)) fence = null; return 0; }
    if (f && !(f[1][0] === '`' && l.slice(l.indexOf(f[1]) + f[1].length).includes('`'))) { fence = f[1]; return 0; } // a backtick fence's info string holds no backtick: "```x```" is inline code
    const h = /^ {0,3}(#{1,6})([ \t]|$)/.exec(l);
    return h ? h[1].length : 0;
  });
  // fail-safe: any line that looks like the heading (after spaces, blockquote markers, list markers; fences ignored) must be exactly one, at column 0 and seen as a heading above; otherwise no row
  const lookalike = /^(?:[ \t]|>|(?:[-*+]|\d{1,9}[.)])[ \t])*#{1,6}[ \t]+in plain english[ \t#]*$/i;
  // a look-alike inside a fence is ignored only when the scanner's fence tracking is certain: no fence-like line anywhere is indented or after a quote / list marker, no fence is left open at the end (it would swallow the rest), and no lone CR
  const nested = /^((?:[ \t]|>|(?:[-*+]|\d{1,9}[.)])[ \t])*)(`{3,}|~{3,})/;
  const nestedFence = (l) => {
    const m = nested.exec(l);
    return m !== null && m[1] !== '' && !(m[2][0] === '`' && l.slice(m[0].length).includes('`'));
  };
  const fencesCertain = fence === null && !lines.some(nestedFence) && !/\r(?!\n)/.test(raw);
  const looks = lines.flatMap((l, i) => (lookalike.test(l) && !(fencesCertain && inFence[i]) ? [i] : []));
  if (looks.length !== 1 || !/^#{1,6}[ \t]+in plain english[ \t#]*$/i.test(lines[looks[0]]) || level[looks[0]] === 0) return null;
  const start = looks[0];
  // and no fence-like line before it may sit indented or after a quote / list marker: only column-0 fences are certainly top-level, the scanner misreads the rest
  // (a backtick run with another backtick later on its line is inline code, as in the scanner above, so it is no fence; a tilde run has no such rule)
  if (lines.slice(0, start).some(nestedFence)) return null;
  const end = level.findIndex((n, i) => i > start && n > 0 && n <= level[start]);
  const flat = lines.slice(start + 1, end < 0 ? undefined : end).join(' ').replace(/[\u2013\u2014]/g, '-').replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/\u2026/g, '...').replace(/\u2192/g, '->');
  const text = asciiLine(flat, Number.MAX_SAFE_INTEGER);
  return text === '' ? null : cutAtWord(text, MERGE_DONE_MAX);
}
const doneRow = (text) => (typeof text === 'string' && text !== '' ? `${MERGE_DONE_PREFIX}${text}` : undefined);

// #1936: fitting a merge question under ASK_TEXT_MAX. Only the "What was done" rows are ever cut and only the Rulings block is ever replaced by its one-line form: the Areas, Hold, Head and 🔀 lines stay.
const DONE_KEEP = 200; // the least of the row that must stay while the whole Rulings block does
const DONE_MIN = 40; // a row cut shorter than this says nothing: it is dropped
const fitsAsk = (parts) => questionLength(parts) <= ASK_TEXT_MAX;
// The row cut at a word to `room` characters; undefined when there is none, or fewer than `min` characters of it would stay (a row that fits stays whole).
function cutDoneRow(row, room, min) {
  if (row === undefined || row.length <= room) return row;
  if (room < min) return undefined;
  const cut = `${MERGE_DONE_PREFIX}${cutAtWord(row.slice(MERGE_DONE_PREFIX.length), room - MERGE_DONE_PREFIX.length)}`;
  return cut.length >= min ? cut : undefined;
}
// The one-PR dialog `ask(closing, done)` builds, unchanged when it fits. Else, the first that does: the whole Rulings block with the row cut; the one-line form with the row whole; that form with the row cut or
// dropped. Still too long: issueAsk refuses it and the owner types.
function fitMergeAsk(ask, { closing, rulings, done }) {
  const full = ask(closing, done);
  if (full === null || fitsAsk(full)) return full;
  const roomBeside = (text) => ASK_TEXT_MAX - questionLength(ask(text, undefined)) - 1; // (what is left for the row and its newline)
  const line = rulings ? shortRulingsLine(rulings) : null;
  if (line === null) return ask(closing, cutDoneRow(done, roomBeside(closing), DONE_MIN));
  const kept = cutDoneRow(done, roomBeside(closing), Math.min(DONE_KEEP, done?.length ?? 0));
  if (kept !== undefined && fitsAsk(ask(closing, kept))) return ask(closing, kept);
  const short = closing.replace(rulings, () => line);
  const whole = ask(short, done);
  return fitsAsk(whole) ? whole : ask(short, cutDoneRow(done, roomBeside(short), DONE_MIN));
}
// The several-PR dialog: every row cut to one common length, the largest that fits; all dropped when that would be under DONE_MIN.
function fitManyAsk(ask, entries) {
  const full = ask(entries);
  if (full === null || fitsAsk(full)) return full;
  for (let max = Math.max(0, ...entries.map((e) => e.done?.length ?? 0)) - 1; max >= DONE_MIN; max--) {
    const parts = ask(entries.map((e) => (e.done === undefined ? e : { ...e, done: cutDoneRow(e.done, max, DONE_MIN) })));
    if (fitsAsk(parts)) return parts;
  }
  return ask(entries.map(({ done: _done, ...e }) => e));
}
// `askShortened` is said only for an ask that was issued: the reply must then print the whole closing block above the dialog.
const askOutput = (fields, shortened) => (shortened && fields.ask ? { ...fields, askShortened: true } : fields);

export function withAsk(result, { root, config, pr, slug, ctx, pick = null }) {
  const { ownerStep, blockers } = result.output;
  const gate = clickGate({ config, root, ctx });
  let unaskable = null;
  if (ownerStep?.kind !== 'say-merge') unaskable = 'not-say-merge';
  else if (blockers.length > 0) unaskable = 'blockers';
  // cp #1172: the recommended dialog only when the dry run itself says the merge would go through (wouldMerge true, and no blocker, which is the case here) and the PR carries no needs-human hold (the closing then lifts it, which the fixed why would contradict); anything else keeps the neutral one
  // cp #1203: and never when the request needs the owner's own judgement (ownerNeedsEye: Rulings or a substitute review): the pipeline must not recommend approving its own dismissals
  const base = result.output.wouldMerge === true && !ownerStep?.hold && !ownerNeedsEye(ownerStep) ? 'merge-v2-recommended' : 'merge-v1';
  // #1437: Claude's pick goes first as "(Recommended)" and ONE row above the closing block says why; the closing itself is unchanged and stays last (the hook binds the same text)
  const variant = pick === null ? (base === 'merge-v1' ? undefined : base) : MERGE_PICK_VARIANTS[base][pick.pick];
  const row = pick === null ? undefined : `Claude recommends ${MERGE_PICK_WORDS[pick.pick]} because ${pick.reason}.`;
  const done = doneRow(result.output.whatWasDone);
  const build = (closing, doneText) => mergeAsk({ repo: slug, pr, closing, ...(variant === undefined ? {} : { variant }), ...(row === undefined ? {} : { row }), ...(doneText === undefined ? {} : { done: doneText }) });
  const parts = unaskable === null ? fitMergeAsk(build, { closing: ownerStep.closing, rulings: ownerStep.rulings, done }) : null;
  const shortened = parts !== null && parts.block !== build(ownerStep.closing, done).block;
  const pickFields = pick === null ? {} : { claudeRecommend: pick.pick, claudeWhy: pick.reason, ...(parts === null ? {} : { dialogVariant: variant }) };
  return { ...result, output: { ...result.output, ...pickFields, ...askOutput(askFields({ gate, parts, unaskable, ctx }), shortened) } };
}

// The worktree of this repository that has the PR's branch checked out (the --owner-go dry run reads the LOCAL head, so it must run there), or null.
function worktreeOf(root, branch) {
  const found = listWorktrees(root).find((w) => !w.bare && w.branch === branch);
  return found ? found.path : null;
}

// Why a PR's dry run cannot be part of ONE question, or null: its own worktree's config refuses clicks (click-off: owner_go.click off or not chat mode, as the single-PR ask there would), or it is not a say-merge
// with no blocker, no Rulings block (a rulings block belongs to ONE PR) and no Hold (the lift wording is per request). The dialog hooks are the invoking session's, checked once by clickGate below.
function manyExclusion(r) {
  if (r.noWorktree) return 'no-worktree';
  if (r.config && clickConfigRefusal(r.config) !== null) return 'click-off';
  if (r.ownerStep?.kind !== 'say-merge') return 'not-say-merge';
  if (r.blockers.length > 0) return 'blockers';
  if (r.ownerStep.rulings) return 'rulings';
  if (r.ownerStep.hold) return 'hold';
  return null;
}

// merge-many: `dryRunOf(pr)` -> { pr, wouldMerge, blockers, ownerStep } (or { pr, noWorktree: true, ... }) is the seam; the default runs the real dry run in the PR's own worktree.
export async function dryRunMany({ root, config, prs, ctx, dryRunOf }) {
  const run = dryRunOf ?? (async (pr) => {
    const gh0 = createGitHub({ cwd: root, env: ctx.env });
    const dir = worktreeOf(root, gh0.prView(pr, ['headRefName']).headRefName);
    if (dir === null) return { pr, noWorktree: true, wouldMerge: false, blockers: [{ kind: 'no-worktree', detail: `no worktree of this repository has the branch of #${pr} checked out` }], ownerStep: null };
    try {
      const { config: prConfig } = await requireConfig(dir);
      const out = (await dryRunMerge({ root: dir, config: prConfig, pr, gh: createGitHub({ cwd: dir, env: ctx.env }), ctx, ownerGo: true })).output;
      return { pr, wouldMerge: out.wouldMerge, blockers: out.blockers, ownerStep: out.ownerStep, whatWasDone: out.whatWasDone, config: prConfig };
    } catch (err) {
      if (!(err instanceof Fail)) throw err;
      return { pr, wouldMerge: false, blockers: [{ kind: 'error', detail: String(err.output?.message ?? err.message ?? err.output?.error ?? 'the dry run failed').slice(0, 300) }], ownerStep: null };
    }
  });
  const results = [];
  for (const pr of prs) results.push(await run(pr));
  const rows = results.map((r) => {
    const excludedReason = manyExclusion(r);
    return { pr: r.pr, wouldMerge: r.wouldMerge, blockers: r.blockers, ownerStep: r.ownerStep, whatWasDone: r.whatWasDone, included: excludedReason === null, ...(excludedReason ? { excludedReason } : {}) };
  });
  const included = rows.filter((r) => r.included);
  const gate = clickGate({ config, root, ctx });
  // Each included PR's Areas / Head lines, `#N`-prefixed (presentedRequests' several-PR form), then the ONE 🔀 line.
  const entries = included.map((r) => ({ pr: r.pr, lines: [r.ownerStep.areas, r.ownerStep.line].filter(Boolean).map((l) => `#${r.pr} ${l}`), ...(doneRow(r.whatWasDone) === undefined ? {} : { done: doneRow(r.whatWasDone) }) }));
  const slug = createGitHub({ cwd: root, env: ctx.env }).repo().slug;
  const build = (list) => mergeManyAsk({ repo: slug, entries: list, ready: readyLine(included.map((r) => r.pr)) });
  const parts = included.length >= 2 ? fitManyAsk(build, entries) : null;
  const shortened = parts !== null && parts.block !== build(entries).block;
  return { exitCode: EXIT.OK, output: { ok: true, dryRun: true, mode: 'owner-go', prs: rows, ...askOutput(askFields({ gate, parts, unaskable: 'fewer-than-two-ready', ctx }), shortened) } };
}

async function dryRunMerge({ root, config, pr, gh, ctx, ownerGo }) {
  const blockers = [];
  const add = (kind, detail) => { const b = { kind, detail }; blockers.push(b); return b; };
  // The blockers that ARE the owner-runs hand-off (the failed owner-items check and the hardstops / integrity checks that fail it): they do
  // not stop the hand-off from taking the merge hold; any other blocker does (ownerStep.holdEligible).
  const handOffBlockers = new Set();
  const slug = gh.repo().slug;
  const head = headSha({ cwd: root });
  let gate = null;
  let live;
  let ownerRuns = false;
  let flags = null;
  // A hardstops / integrity scan that threw or could not diff (a failed check WITHOUT verdict: true) is no verdict at all: whatever else the
  // live gate says (owner-items fails behind it, or another check's ownerMerge count), nothing is handed to the owner and ownerStep stays null.
  const scanCrashed = (checks) => checks.some((c) => !c.ok && ['hardstops', 'integrity'].includes(c.name) && c.verdict !== true);
  let crashed = false;

  let hold = null; // --owner-go: the eligible needs-human hold the owner's "merge" would lift (lib/hold.mjs)

  // Queue mode, read live. Unreadable = a blocker (never an all-clear); the rest then runs as with the queue off. A PR already queued or merged is a blocker too.
  const queue = readQueueMode({ gh, pr });
  if (queue.refusal) add('queue-unreadable', queue.refusal.output.reasons?.[0] ?? 'the merge queue state could not be read');
  else if (queue.on) {
    if (queue.state.state === 'MERGED') add('queueState', `PR #${pr} is already merged`);
    else if (queue.state.entry) add('queueState', `PR #${pr} is already queued at position ${queue.state.entry.position}`);
    else {
      // The real run refuses a head whose record (ended, or still live with no entry) shows it failed the same way twice (queue-route precheck): no merge is asked for.
      try {
        const rec = readQueueRecord(root, pr);
        if (rec !== null && rec.terminal !== 'merged' && rec.head === head && repeatedFailure(rec) !== null) add('queue-removed', `PR #${pr} at ${head.slice(0, 12)} already failed the same way twice in the merge queue: ${SAME_FAILURE_MESSAGE}; no "merge" re-queues this exact head`);
      } catch (err) {
        add('queue-unreadable', `the merge-queue record could not be read (${String(err?.message ?? err).split('\n')[0]})`);
      }
    }
    // A repo's own merge command runs the branch's code: a branch older than the queue may carry a script that does not know it (the real run refuses; so no merge is asked for).
    if (!isDefaultMergeCommand(config)) {
      const old = queueCatchUpState({ gh, branch: hashBranch(root, config), head });
      // The same split as the real run (queue-route): a read that failed is queue-unreadable (try again; the branch may be current), every other verdict is the
      // branch refusal, carrying the branchState the skill reads to choose between a catch-up (predates) and a fix of the base's marker (unknown).
      if (old.needed && old.unreadable) add('queue-unreadable', predatesQueueMessage({ pr, state: old }));
      else if (old.needed) Object.assign(add('queue-branch-predates-switch', predatesQueueMessage({ pr, state: old })), { branchState: old.kind, queueAwareSha: old.queueAwareSha });
    }
  }
  const qm = queue.on ? { queueMode: true } : {};

  // Read-only: a lift comment with no label and no merge (an `--owner-go` run that died) is reported; the real run puts the label back first. A merge running right now
  // (the per-PR lock, this machine) is reported instead and the orphan judgement is skipped: it would be wrong under a live merge. The unverified cases are the real run's
  // refusals: --owner-go refuses when the comments stay unreadable, the gated route tolerates only that.
  let orphan = null;
  let busy = null;
  try {
    busy = mergeInProgress({ gh, pr, env: ctx.env ?? process.env });
  } catch (err) {
    add('merge-in-progress', `the merge lock for #${pr} could not be read (${String(err?.message ?? err).slice(0, 200)})`);
  }
  if (busy !== null) add('merge-in-progress', `${busy.why}: the real run refuses until it ends`);
  else {
    let found = findOrphanedLift({ gh, pr });
    if (ownerGo && found.commentsUnreadable) { // (the real --owner-go run reads the comments once more after one pause)
      await new Promise((resolve) => setTimeout(resolve, holdTiming(ctx.env ?? process.env).pauseMs));
      found = findOrphanedLift({ gh, pr });
    }
    ({ orphan } = found);
    if (found.unverified !== null && (ownerGo || !found.commentsUnreadable)) add('hold-lift-unverified', `could not check whether an earlier --owner-go run left a needs-human hold lifted (${found.unverified}): the real run refuses (hold-recovery)`);
  }
  if (orphan !== null) add('hold-lift-orphan', `an earlier \`P merge --owner-go\` lifted needs-human hold ${orphan.hold} and died before it merged; the real run puts the label back first and refuses (the owner then says "merge" again, for the new hold)`);

  if (ownerGo) {
    if (gh.repo().host !== 'github.com') add('owner-go', hostProblem(gh));
    ({ hold } = await readEligibleHold({ gh, pr, config }));
    // (the queue decision is the one read above, passed explicitly: an unreadable queue has no `on`, so it stays "not queue" and keeps its blocker)
    live = await evaluateOwnerGo({ root, config, pr, gh, env: ctx.env, exemptHold: hold !== null, queueMode: queue.on === true });
    if (live.head !== head) add('live-check', `the worktree moved from ${head.slice(0, 12)} to ${String(live.head).slice(0, 12)} while checking`);
    const failed = live.checks.filter((x) => !x.ok);
    crashed = scanCrashed(failed);
    // owner-items fails for a verdict (a hardstops / integrity check carrying verdict: true) or for its own label / area reasons; a crashed scan fails it too.
    ownerRuns = !crashed && failed.some((c) => c.name === 'owner-items');
    for (const c of failed) {
      const b = add('live-check', `${c.name}: ${c.detail}`);
      // hardstops / integrity only as a real verdict (c.verdict): a scan that threw ("could not evaluate") or could not diff is no hand-off.
      if (ownerRuns && (c.name === 'owner-items' || (['hardstops', 'integrity'].includes(c.name) && c.verdict === true))) handOffBlockers.add(b);
    }
    const noBase = ownerGoBaseProblem(live, { queueMode: queue.on === true });
    if (noBase !== null) add('live-check', noBase);
  } else {
    gate = readReviewJson(root, GATE_FILE);
    let hash = '';
    try {
      hash = localContentHash(root, config, trustedBranchOf(gate));
    } catch { /* gateRefusals reports the mismatch */ }
    const refusals = gateRefusals({ gate, pr, head, prHead: gh.prView(pr, [...PR_FIELDS]).headRefOid, hash, repo: slug });
    if (refusals.length > 0) add('gate', refusals.join('; '));

    // The resumed-run guard, as a real run reads it: a resumed record or event, or an unchecked one, needs the owner's flags.
    const guard = resumedRunState(gh, pr);
    if (guard.resumed) flags = 'resumed run';
    else if (guard.unchecked !== null) flags = guard.unchecked;

    live = await evaluateGate({ root, config, pr, gh, env: ctx.env, readOnly: true, ...qm });
    for (const c of live.checks.filter((x) => !x.ok)) {
      add(/proof-settings-unverified/.test(c.detail) ? 'proof-settings-unverified' : 'live-check', `${c.name}: ${c.detail}`);
    }
    if (gate !== null && (live.head !== gate.head || live.contentHash !== gate.contentHash)) add('live-check', 'the live gate is for a different head or patch than final-gate.json approved');
    // The real run refuses an owner-item set that is not the one final-gate.json recorded (after the owner's "merge"): so does the preview.
    const moved = ownerItemsMoved(gate, live);
    if (moved !== null) add('live-check', `the owner items changed since final-gate.json (now ${moved.now}, the gate recorded ${moved.was}): run final-gate again, then show the owner the new Head / items line`);
    // One scan crashing leaves the other check's ownerMerge count standing, so the live checks are asked, not the count alone.
    crashed = scanCrashed(live.checks);
    ownerRuns = !crashed && (Number(live.ownerMerge) > 0 || Number(gate?.ownerMerge) > 0);
  }

  // ONE final observation of the base branch's tip builds both the blocker and the owner's note (readBehind); the tip check of preMergeProblems is not asked here (no `evaluated`).
  const look = readBehind(gh, pr, { ownerGo, evaluated: ownerGo ? (live.evaluated ?? null) : null, refusal: ownerGo ? (live.behindRefusal ?? null) : null, queueMode: queue.on });
  for (const b of look.list) add(b.kind, b.detail);
  const behind = ownerGo && look.accepted ? (live.behind ?? null) : null; // (an acceptance is shown only for the tip that was evaluated)
  for (const reason of await preMergeProblems({ gh, pr, head, base: ownerGo ? live.baseRefOid : null, exemptHold: hold !== null, ...qm })) add('pre-merge', reason);

  // A repo with the hold keys: its read-only check (the only shell command a dry run runs). A hold ahead, or an answer that cannot be
  // read, is a blocker; a branch that is behind must then NOT be updated, so the update advice above is withdrawn.
  let holds = null;
  if (holdsConfigured(config) && !queue.on) { // (queue mode has no merge hold)
    const check = await checkHolds({ config, pr, root, env: ctx.env });
    holds = { readable: check.ok === true, blockedBy: check.ok ? check.blockedBy : [] };
    const held = holdGateFrom(check);
    if (held) {
      add('merge-hold', held.reason);
      if (held.error === 'queued-behind') {
        // A reason may embed an update instruction of its own ("push or update the branch (P update-branch)..."): none is shown while a hold is ahead.
        const noAdvice = (s) => s.replace(/: push or update the branch \(P update-branch\) so GitHub refreshes it/g, '');
        if (look.why) look.why = noAdvice(look.why);
        for (const b of blockers) {
          if (b.kind === 'behind-base') b.detail = `the PR is behind its base, but do NOT update the branch while another PR's merge hold is ahead (see the merge-hold blocker)${look.why ? `; ${look.why}` : ''}`;
          // The pr-open live check carries the same advice ("behind-base: ...; update the branch from <base> and re-verify before merging").
          else if (b.kind === 'live-check') b.detail = b.detail.replace(/; update the branch from \S+ and re-verify before merging/g, '; do NOT update the branch while another PR\'s merge hold is ahead (see the merge-hold blocker)').replace(/: push or update the branch \(P update-branch\) so GitHub refreshes it/g, '');
        }
      }
    }
  }

  // A PR a Claude stand-in reviewed (finalgate.mjs#substituteRouteProblem): the gated route cannot merge it (its blocker says to ask with --owner-go) and label mode never does; the
  // --owner-go request carries the `substitute` area and, below, a plain-language summary of the substitute reviews for the owner.
  const substituteProblem = substituteRouteProblem({ root, config, pr, route: ownerGo ? 'owner-go' : 'gated' });
  if (substituteProblem !== null) add(substituteProblem.error, substituteProblem.reason);
  let substituteNote = null;
  if (ownerGo) {
    try {
      const inventory = substituteInventory(loadState(root, { cleanup: false }) ?? {});
      if (inventory.length > 0) substituteNote = inventory;
    } catch { /* an unreadable review state fails the review-complete check on its own */ }
  }

  let ownerStep = null;
  if (crashed) {
    // No owner step: the crashed scan is a blocker to fix first, not a merge to hand over.
  } else if (substituteProblem !== null && !ownerGo) {
    // No owner step on the gated route: the blocker names the route that can ask for it.
  } else if (ownerRuns) {
    try {
      ownerStep = { kind: 'owner-runs', command: fill(config.merge.command, { pr: String(pr), sha: head }, { strict: true }) };
    } catch (err) {
      add('merge-command', String(err?.message ?? err).slice(0, 200));
    }
  } else if (flags !== null) {
    ownerStep = { kind: 'owner-approval-flags', reason: `${flags}: the owner must say "merge" for this exact head (then pass ${APPROVAL_FLAGS})` };
  } else {
    let lowRisk = false;
    try {
      // Belt and braces: a PR the gate lists any owner-merge item for is never the low-risk path, whatever risk the review state recorded.
      const noOwnerItems = Number(live?.ownerMerge ?? 0) === 0 && Number(gate?.ownerMerge ?? 0) === 0 && (live?.ownerItems ?? 'none') === 'none';
      const reviewState = loadState(root, { cleanup: false });
      // A PR holding an accept that review.cap_low_accepts deferred unapplied is never the low-risk path (owner 2026-11-19): the owner says "merge" and the Rulings block lists those rows.
      lowRisk = !ownerGo && noOwnerItems && reviewState?.risk === 'low' && capLowItems(reviewState).length === 0;
    } catch { /* an unreadable review state is not a low-risk one */ }
    // --owner-go: the live scan's digest, and for protected areas the Areas line to print right above the Head line (areas: that line, areaIds: the ids).
    if (!lowRisk) {
      const parts = requestParts({ head, items: live.ownerItems ?? 'none', repo: slug, areas: ownerGo ? live.areas : [], hold, rulings: ownerGo ? live.rulings : '' });
      ownerStep = { kind: 'say-merge', line: parts.line };
      // The block the owner must be shown above the Areas / Hold / Head lines (E11): only when something was dismissed, so an ordinary PR's output is unchanged.
      if (ownerGo && live.rulingCount > 0) ownerStep = { ...ownerStep, rulings: parts.rulings, rulingCount: live.rulingCount };
      if (ownerGo && live.areas.length > 0) ownerStep = { ...ownerStep, areas: parts.areas, areaIds: live.areas };
      // The substitute reviews behind the `substitute` area: [{ round | item, agent, evidence, models }], for the reply that explains them above the closing block (no Rulings row: the hook binds only R<n>-<x><n> rows).
      if (substituteNote !== null) ownerStep = { ...ownerStep, substitute: substituteNote };
      // The hold the merge would lift (Rev-4 1, 2, 6): from the timeline EVENT (its id, the login that placed it, when) — never described as the owner's or the agent's.
      // `hold` is the block to print right above the Head line, `ready` the 🔀 line to end with; `parkNote` the agent-written park comment, only when it is at least as new as the hold.
      if (hold !== null) {
        const parkNote = parkNoteOf({ gh, pr, hold });
        ownerStep = { ...ownerStep, hold: parts.hold, holdInfo: hold, ready: readyLine([pr], { lift: true }), ...(parkNote ? { parkNote } : {}) };
      }
      // Behind its base but accepted (merge.behind_base: disjoint): the owner is told so in the request, above the Areas / Head lines.
      if (queue.on) ownerStep = { ...ownerStep, queueNote: 'GitHub\'s merge queue tests it on top of main and everything ahead of it, then merges it — one "merge" is enough.' };
      if (look.why !== null) ownerStep = { ...ownerStep, behindRefusal: look.why }; // (prose above the block, like behindNote: never part of what the owner's "merge" binds)
      if (behind !== null) ownerStep = { ...ownerStep, behindNote: `behind ${hashBranch(root, config)} by ${behind.behindBy} commit(s); ${hashBranch(root, config)}'s ${behind.mainFiles} new file(s) touch none of this PR's files` };
      ownerStep = { ...ownerStep, closing: closingBlock(ownerStep, pr) };
    }
  }

  // For a repo with the hold keys: may this hand-off take the merge hold now? Only a say-merge / owner-runs ending whose blockers are none, or
  // only the ones that make it owner-runs (a hold ahead, an unreadable check or any other blocker disqualifies). The review skill reads this.
  if (holdsConfigured(config) && !queue.on && ownerStep !== null) {
    ownerStep = { ...ownerStep, holdEligible: ['say-merge', 'owner-runs'].includes(ownerStep.kind) && blockers.every((b) => handOffBlockers.has(b)) };
  }

  const wouldMerge = blockers.length === 0;
  const whatWasDone = ownerGo ? whatWasDoneOf(look.body) : null;
  return { exitCode: wouldMerge ? EXIT.OK : EXIT.FAILED, output: { ok: wouldMerge, dryRun: true, wouldMerge, mode: ownerGo ? 'owner-go' : 'gate', head, ...(whatWasDone === null ? {} : { whatWasDone }), ...(!crashed && typeof live?.ownerItems === 'string' ? { ownerItems: live.ownerItems } : {}), ...(ownerGo ? { behind } : {}), ...(queue.on ? { queue: true } : {}), blockers, ownerStep, ...(holds ? { holds } : {}) } };
}
