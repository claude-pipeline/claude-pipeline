// The judge side of the review loop. `validate` takes the judge's JSON (from its transcript, never the agent's own
// say-so about where it came from), refuses anything that is not exactly one decision per pending item, applies it,
// and settles whatever the deterministic rules allow without the arbiter. `settle` records a test result, which
// outranks every opinion. `light-lane` closes out the untriaged WORTH CONSIDERING items of a small low-risk PR.
// `owner-ruling` records what the owner decided in chat about an item that was waiting for a human; `ruling-request` prints the
// line that asks the owner (it carries a digest of the findings' text, which `owner-ruling` checks again). `claude-ruling` records
// Claude's own ruling on such an item, within the limits of triage.mjs#claudeRulingRefusal (a dismissal of a critical item needs the
// second review's verdict already on the item). `second-review` runs the blind Codex check that verdict comes from (see secondReview below).
// `round-request` also shows what one more round would cost and recommends, from triage.mjs#deferEligibility, whether the accepted fixes could instead be taken out and filed as
// follow-ups; `defer-fixes` does that (see deferFixes below). `cap-defer` (the first step of `round publish`) does the same at the LAST allowed round for accepts nobody built yet (see capDefer below).
import { shownText } from '../lib/ruling-rows.mjs';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { EXIT, UnavailableError, UsageError, intOption, parseCommandArgs, requireOption } from '../lib/cli.mjs';
import { Fail, guarded, requireConfig, resolveRepo, untrustedAnchorRefusal } from '../lib/cmd-common.mjs';
import { CATEGORIES, SECOND_REVIEW_SCHEMA_PATH, SECOND_REVIEW_SCOPED_SCHEMA_PATH, buildCodexArgs, buildSecondReviewPrompt } from '../lib/codex.mjs';
import { execCodex, readCodexAnswer } from '../lib/codex-exec.mjs';
import { GitError, diffFiles, git, headSha, isAncestor, isClean, mergeBase, revParse, reviewContentHash, showFile } from '../lib/git.mjs';
import { displayOnlyFor, hashBranch, regressionOnlyFor } from '../lib/risk.mjs';
import { matchAny } from '../lib/glob.mjs';
import { GhError, runShellAsync } from '../lib/proc.mjs';
import { findSubagentTranscript, proveModel, extractJsonBlock } from '../lib/transcript.mjs';
import { STATE_VERSION_CAP_LOW, STATE_VERSION_CLAUDE, STATE_VERSION_DEFERRAL, STATE_VERSION_SUBSTITUTE, lowerCapTo, maxRiskOf, saveState, updateItems, withStateVersion } from '../lib/state.mjs';
import { ROUND_PICKS, ROUND_WHY_MAX, askSummary, issuedRoundVariant, longReviewOf, processReviewSummary, recommendedWords, roundPickDialog, roundsFrom } from '../lib/round-ask.mjs';
import { postMaxApply, fixRoundFiles, fixRoundScope, mergeInIneligible } from '../lib/fix-verify.mjs';
import { baseConfigAt } from '../lib/config.mjs';
import { readReviewGate } from '../lib/model-floor.mjs';
import { gatherRoundStatus, predictNextRound, reviewedDiff, trustedBaseConfig } from '../lib/round-status.mjs';
import { createGitHub, guardGh } from '../lib/github.mjs';
import { askFields, clickGate, cutAtWord } from '../lib/click-ask.mjs';
import { ASK_TEXT_MAX, RULING_HEAD_BOUND_VARIANTS, RULING_VARIANT_LEGACY, RULING_WARNINGS, clickNotes, followUpClickState, readAsk, roundAsk, rulingAsk, rulingPickRow, rulingVariantFor, rulingWhyRow, questionLength } from '../hooks/lib/owner-go-click.mjs';
import { readRepoMoves } from '../hooks/lib/repo-moves.mjs';
import { grantIdOf, ownerGrantLookups, ownerGrantedRounds, ownerRulingGap, ownerRulingRecords, rulingConfigDirHint } from '../hooks/lib/owner-go.mjs';
import {
  applyClaudeRuling, applyJudge, BUCKETS, CONFIDENCES, capDeferItemsInState, capLowDeferral, capLowItems, capLowPolicy, applyOwnerRuling, applyTestResult, asciiLine, claudeRulingRefusal, DECISIONS, deferEligibility, deferItemsInState, finalizeWithoutArbiter, isOwnerRuled,
  countsTowardCap, isDeferrableAccept, isOwnerDeferral, isProtectedFinal, isSecondReviewForcedAccept, MALFUNCTION_CAUSES, markLightLane, needsHumanCause, ownerRulingRefusal, RERUN, RULING_WHY, rulingRecommendationVerdict, reviewedRoundCount, roundAdmission, roundOutcome, roundTripWire, rulingContentDigest, secondReviewAgentFor, secondReviewRefusal, settleSecondReview, validateSecondReview, validateTriage,
} from '../lib/triage.mjs';
import {
  currentContentHash, ensureRoundDir, findItem, findRound, readFileOrFail, refreshBaseRef, refreshTrustedDefault, requireState, reviewBaseRef, roundDir, setAsideRemedy, sha256, withRouteLock, withStateLock, writeFileAtomic, writeJson,
} from '../lib/review-context.mjs';
import { assertCurrentAttempt, finishAttempt, modelRefusalMessage, readRoute, startAttempt, substituteEligibility, superseded, writeFinalRoute } from '../lib/route-record.mjs';
import { certainFreeRound, headMoved, modelNoteFor, routeConfigFor } from '../lib/review-round.mjs';
import { noteCodexAnswered, noteQuotaStop, recordCodexRun } from '../lib/codex-usage.mjs';
import { floorOutput, judgeAndPublish } from '../lib/floor-proof.mjs';
import { effortRan, proofEfforts, proveSubstituteRun,refuseTestOnlyFlags } from '../lib/substitute-proof.mjs';
import {
  MAX_INVALID_SECOND_ATTEMPTS, SECOND_EVIDENCE_KINDS, TAG_RE, checkSecondInputOnDisk, countedSecondInvalid, firstPromptFor, inputPathOf, packetIdOf, prepareSecondAttempt, readSecondAttempts,
  routeFileFor, saveSecondAttempts,
} from '../lib/second-review-substitute.mjs';
import { establishBaseline, pastRoundHistoryProblem, publishTriage, readPublished } from '../lib/review-publish.mjs';
import { pastApprovalFirst, pastRoundsNeedingApproval } from '../lib/owner-grants.mjs';

export const meta = {
  summary: 'apply the judge triage, settle disputed bugs with test results, close the light lane, ask for and record owner rulings made in chat, record Claude\'s own rulings, run the blind Codex second review',
  usage: [
    'pipeline triage validate --round R (--from-tag TAG | --file F | --agent-id ID) [--projects-dir DIR] [--max-age-ms N] [--repo DIR]',
    '  -> {ok, round, counts:{ACCEPT,FOLLOW-UP,REJECT}, settled, unsettled, judgeProof}; exit 1 + errors when the judge output is invalid (state untouched)',
    '  -> --agent-id ID: that agent\'s transcript, and only when its description is `pipeline-judge R<n> <d8>` (d8: the first 8 hex of the sha256 of .review/round-n/codex.json) and its agent type is `judge`: another one is exit 2 not-this-round, none (or no description yet) exit 2 not-found',
    'pipeline triage settle --id ID --result bug-confirmed|bug-disproved --test-cmd CMD --test-file FILE [--repo DIR]',
    '  -> the CLI runs CMD in the repo itself (free-text evidence is not accepted): bug-disproved needs exit 0, bug-confirmed needs a failing exit; FILE must be a committed, clean test file at HEAD named in CMD',
    '  -> only for a disputed bug with a possible settle test and no test result yet; exit 1 for an item that needs a human, was ruled by the arbiter or is implemented, or (error settle-head-moved, next `arbiter needed --pr N --round R --force`) when the tree differs from the round\'s reviewed head in a file that is not a test file, or a tracked file that is not a test file has uncommitted changes',
    '  -> a bug-disproved result on a security/auth/permissions/data item is still needsHuman',
    'pipeline triage light-lane --round R [--repo DIR]',
    'pipeline triage ruling-request --pr N --ids ID[,ID…] [--ask] [--recommend accept|follow-up|reject --why CODE] [--repo DIR]',
    '  -> {ok, line}: the LAST line of the reply that asks the owner to rule, `⚖️ Owner ruling needed #N: ID, ID · content <digest12> · repo owner/name`; the digest covers the text of exactly those items in the current review state (exit 1 for an unknown id, a --pr that is not the review state\'s, or a repository off github.com; exit 1 {ok:false, reason, unaskable:[{id, why}], askable:[ids]} when no owner ruling can be recorded for some asked id (settled or implemented): ask again with only `askable`, or ask nothing when it is empty)',
    '  -> --ask with a question over 1,900 characters: each item row\'s title is cut and its file left out; the output adds askShortened: true and itemRows (the full rows, which the reply must print). The recommendation rows and the last line are never cut. Still too long with the shortest titles: ask: null, askSkipped says to ask again in smaller batches of ids (line is still printed)',
    '  -> --ask (click-to-approve #261, owner_approval: chat): also {ask: {askId, questions}}: a choice question (Not now | Accept all | Follow-up all | Reject all; with an accepted --recommend the recommended one is first and labelled "(Recommended)", see below) whose text is the item summaries and then exactly that line, written as an ask file (one-time use, expires after 24 h, superseded by a newer ask for the same PR); the review skill passes it to AskUserQuestion verbatim and the owner-go hook records a human click as the same ruling a typed `ID: accept|follow-up|reject` per asked id records; otherwise ask: null and askSkipped (owner_approval is not chat | owner_go.click is off | Claude Code build unknown or not allowlisted for clicks | dialog hooks not approved: the owner runs `pipeline owner-go approve-dialog-hooks` once | the ask could not be issued)',
    '  -> --recommend accept|follow-up|reject --why CODE (only together; cp #771, #944): the controller\'s recommendation for ALL the asked ids, as researched. CODE is one of accept: real-problem | unclear-safe; follow-up: minor-later | fix-separately; reject: not-a-bug | already-handled | no-user-impact | owner-decided, the last for behaviour a dated owner decision or an earlier ruling chose on purpose (a code of another decision is a usage error; the code\'s text is fixed, never free prose). The CLI decides only whether it may be SHOWN (triage.mjs#rulingRecommendationRefusal): every id must be one `owner-ruling` could record for that decision; minor-later (the row says the pipeline rates it low) only when every item is low severity (itemSeverity, as round-request / defer-fixes judge it) and waits for a human on low confidence or is an open deferrable ACCEPT; fix-separately and reject (Claude\'s own rating, no severity claim, BLOCKING included) only for items waiting for a human (fix-separately also an open deferrable ACCEPT the owner raised the deferral of, but only when it is low severity, as for minor-later; a serious accepted fix still gets Claude\'s pick, with the not-low-severity warning), never an implemented one, a malfunction wait, an item whose second review says ACCEPT (unless its final is that second review\'s forced ACCEPT: then fix-separately and reject are shown, no severity check and the same-on-base scope check run on the final the second review overruled, with one extra row naming the second review\'s ACCEPT before the Claude recommends row, so both are visible), a round-cap deferral, or (fix-separately) one whose same-on-base scope the PR diff contradicted. Accepted: the dialog is ruling-v3-accept / ruling-v3-follow-up (minor-later) / ruling-v3-follow-up-any (fix-separately) / ruling-v3-reject (v 2 ask; the ruling-v2-* ones stay verifiable for asks already issued), the recommended option first as `Accept all (Recommended)` / `Follow-up all (Recommended)` / `Reject all (Recommended)` with the fixed text of CODE opening ITS description (cp #1453), and the question gains one row `Claude recommends <Accept|Follow-up|Reject> all (when asked): <the fixed text of CODE>` just before the closing line; each item row shows its category, why it waits and any second review. Probe first without --ask (recommendRefused reports a refusal and issues nothing), issue once with --ask, and pass ask.questions to AskUserQuestion unchanged: an edited dialog is refused and the owner has to type. When the items need different rulings, ask one id per dialog in sequence. Refused for an OPINION (cp #1453: the second review says ACCEPT, not low severity or severity unknown, not waiting for a human, scope contradicted or unknown, a waiting reason other than low confidence): the pick is still shown, first as `Follow-up all (Claude\'s pick)` / `Reject all (Claude\'s pick)` (ruling-v3-follow-up-warned / ruling-v3-follow-up-any-warned / ruling-v3-reject-warned), its description the fixed text of CODE plus the fixed warning of the cause (installed table, e.g. `Warning: the second review said ACCEPT.`), the question carrying the pick row and the same warning row; a click records what the plain label records; output adds recommendWarned (the cause) and recommendWarnedReason (the full reason, for you; say it in the reply) and no recommendRefused. Refused as UNRECORDABLE (a settled or implemented item, a malfunction wait, a round-cap deferral, or two different opinion causes in one batch: the one warning row cannot name both) or no --recommend: exit 0 with the legacy ruling-v1 dialog, recommend null and recommendRefused (the reason) when refused; an id no decision can be recorded for is the exit 1 `unaskable` refusal above, never a dialog: say in the reply that no bulk ruling can be recommended and per-item typed answers may be needed. Output adds {recommend, why, dialogVariant, recommendRefused?, recommendWarned?, recommendWarnedReason?} with and without --ask. A recommendation records nothing: only the owner\'s click or typed answer does',
    'pipeline triage round-request --pr N [--ask [--recommend yes|park|follow-up --why TEXT]] [--past] [--after-process-review] [--repo DIR]',
    '  -> the TRIP-WIRE (a prompt, not a gate; ON by default, review.trip_wire_extra_rounds / review.trip_wire_not_falling, the smaller of the working-tree and fork-point values): when the PR has reviewed max_rounds + extra counted rounds, or at least not_falling past-limit rounds',
    '     accepted (more than 0 and) at least as many new items as the round before, the ask does not print a line: exit 1 {ok:false, error:"trip-wire", tripWire: {tripped, reviewed, max, acceptsByRound, reasons}, processReview: {headline, summary}[, longReview][, nextRound], warnings}. With --ask the refusal ALSO issues the normal round dialog when a click can be asked: it then carries line, dialogVariant (the normal variants, never round-v2-chosen) and ask, so the owner answers with ONE click; when no ask is issued (click off, label mode, hook or build refused) it is the refusal above plus ask: null and askSkipped. Park the PR with the headline',
    '     (`pipeline comment --kind blocked --reason <headline>`, run-record outcome blocked, detail process-review), paste the summary and ask the owner. Without an issued ask, only after the owner chooses one more round, run it again with --after-process-review (the typed fallback): the usual answer and line, plus tripWire and processReview (with --ask, the dialog is round-v2-chosen: Yes first, no recommendation). The refusal records that the process review was issued for this head and round; the flag is refused (exit 1 error no-process-review, no line, no ask) unless that record exists for the CURRENT head and round, so run the refusal first and show it to the owner.',
    '     Not tripped: no tripWire field, the answer is unchanged.',
    '  -> {ok, line, k, n, head, rounds, cost, open, notClean, recommend, why, discard, summary, warnings[, nextRound][, longReview]}: the LAST line of the reply that asks the owner for ONE more review round past review.max_rounds, `🔁 Extra review round needed #N: round K · head <head12> · repo owner/name`',
    '     (k = the counted round it would be: reviewed rounds + 1, base-only and resolution-only rounds not counted; n = the round number to pass to codex-review --round; head = the checked-out HEAD)',
    '  -> everything but line, k, n and head is display only and decides nothing: rounds {reviewed, max, autoExtraUsed, ownerGranted, next}; cost {bookedUsd, reviewUsd, fableUsd, perRoundUsd, lastRound, lastRoundUsd} (the last two from cost.byRound, \`cost --round R\`: the newest counted round with a booking, else null) from the PR\'s run record (read-only; null with a warning when it cannot be read);',
    '     open [{id, round, bucket, category, severity: low|high, title, file, implemented}] = every item that keeps the review from clean; notClean = why, in plain words (its "changed since the last review" counts only the own changes of the PR, with the merges of the default branch left out, when the PR targets the trusted default branch with a trusted anchor and the history since is its own commits plus merges of that branch; any doubt gives the raw counts); recommend follow-up|extra-round, with why (follow-up exactly when `defer-fixes` would accept the',
    '     current state: every unreviewed accept is a low-severity judge/arbiter fix, nothing else is open, no owner grant is open); discard {anchor, count, commits} = the commits since the last reviewed head that deferring would take out; summary = the plain lines the reply',
    '     pastes ABOVE the line; warnings (a severity or config error shows the items as high and recommends extra-round, it never suppresses the line). Titles are untrusted text: one ASCII line each',
    '     nextRound {prediction: true, previousClean, sinceReviewed: {merges, ownCommits} (or {rewritten: true, commits} when the last reviewed head is not in the first-parent history of HEAD), kind: base-only|resolution|conflict|previous|synthetic|merge-base|whole-pr[, resolutionIneligible][, alternative][, contentRestored: true]} = what the next review round would be, from the classification codex-review makes (display only);',
    '     its "Prediction:" lines end the summary (and processReview.summary of the trip-wire refusal). When the content is already what the last reviewed round saw (no merge in the range, no whole-PR round owed) a "nothing new to review" line replaces the "would be" line and contentRestored is set with it. The free kinds (base-only, resolution) are worded as conditional: a judge-to-Fable escalation makes the real round a counted whole-PR one (conflict is already counted: after a conflicting default-branch merge the round is the changes of the PR itself plus the conflict resolutions, whole-PR where that evidence cannot be complete), and a PR that does not target the default branch gets a counted round on the range since the last reviewed head;',
    '     alternative (only after a clean previous round with own commits since, with no whole-PR round owed, when the last reviewed head is on the first-parent chain of HEAD) = reverting them; after a merge it only hints that a free base-only recording may follow (the same conditions as the free kinds, and only when every merge in the range is a clean, unedited, two-parent merge of the default branch): a hint, not a promise, to confirm by running round-request again after the revert.',
    '     longReview {k, rounds, blockingLoop, blockingLoopRounds, recommended} (counted round 6 or later) = the last rounds findings (the "Long review" and "Blocking loop" summary lines); recommended = follow up|one more round|stop and park or split (a blocking loop: summary and why say it too, as stop and park when every open fix is already built; recommend stays follow-up|extra-round); also on the trip-wire refusal',
    '  -> commit, push and quick-verify first: the grant is for that head. The owner answers `extra round` (or `grant round K`, optionally with #N); the owner-go hook records it, and',
    '     `codex-review --round n` then claims it (see its usage). Exit 1 for label mode (no grant exists), a --pr that is not the review state\'s, a repository off github.com,',
    '     or a round that is already allowed (within review.max_rounds, the automatic extra round, or an open grant for this head)',
    '  -> --ask (click-to-approve #261): also {ask: {askId, questions}}: a choice question (its first option is the recommended one, see `dialogVariant` below; the legacy dialog is No | Yes, one more round) whose text is exactly that line, written as an ask file (one-time use, expires after 24 h, superseded by a newer ask for the same PR); the review skill passes it to AskUserQuestion verbatim and the owner-go hook records a human click on Yes as the same grant a typed `extra round` records; otherwise ask: null and askSkipped (owner_go.click is off | Claude Code build unknown or not allowlisted for clicks | dialog hooks not approved: the owner runs `pipeline owner-go approve-dialog-hooks` once | the ask could not be issued)',
    '  -> `dialogVariant` = the dialog id the ask issued: the one whose first option is the recommendation the summary names (`round-v2-follow-up`, `round-v2-extra-round`, or `round-v2-park` for a blocking loop); `round-v2-chosen` (Yes, one more round (your choice) first, no recommendation label) when it follows a trip-wire process review run with --after-process-review, because the owner already chose the round; `round-v1` (the plain `No` | `Yes, one more round` dialog) when no recommendation could be computed or the lever `PIPELINE_ROUND_DIALOG=legacy` is set (see Click-to-approve).',
    '  -> --recommend yes|park|follow-up --why TEXT (only together, and only with --ask; #1437): Claude\'s own pick on the dialog: that option goes FIRST, labelled "(Recommended)", and the question carries one row, `Claude recommends <pick> because <why>` (TEXT is one ASCII line of at most 300 characters; untrusted), or, when the pick differs from the pipeline\'s own advice (the dialog it would have issued: follow up | one more round | stop and park or split), `Pipeline advises: <advice>; Claude recommends <pick> because <why>`. The dialog is still one of the fixed variants (`dialogVariant` names it; the output also carries claudeRecommend and claudeWhy) and a click on any label maps to the same answer as without --recommend. Exit 2 (nothing changed) for --recommend without --why or --ask, with --past, an unknown value, a pick the dialog does not offer (follow-up where there is no Follow up option), after --after-process-review (the owner already chose) or with PIPELINE_ROUND_DIALOG=legacy. Without --recommend the dialog is exactly as before.',
    '  -> --past: {ok, line, k, n, head, past: true, remaining}: the LAST line of the reply that asks the owner to approve a round that ALREADY ran (before owner grants were recorded, so it carries none and review-complete refuses it), `🔂 Approve past review round #N: round K · head <head12> · repo owner/name`',
    '     (n = the round to pass to `state past-round-grant`, head = its full head, remaining: [{n, k}] the other rounds that still need it). It picks the OLDEST published counted round past review.max_rounds + 1 that has a LATER counted round and no owner grant (or one whose',
    '     record is gone). Read-only: state, markers and the PR are untouched. The owner answers `approve round` (or `extra round`, `grant round K`, optionally with #N); the hook records it as kind past-round, which never admits a new round; then run `state past-round-grant --pr N --round n`',
    '     --past --ask (click-to-approve): a past round is approved by typing only, so the reply also carries ask: null and askSkipped: \'a past round is approved by typing\' (no ask is issued; type the closing line as before)',
    '     exit 1 {ok:false, error, reason} BEFORE the owner is asked: label-mode, no-max-rounds, state-pr-mismatch, host, history-unreadable | no-published-history | stale-history (run `pipeline state show --pr N`) | unpublished-history (run `pipeline comment --pr N --kind triage`), or nothing-to-approve',
    'pipeline triage defer-fixes --pr N --ids ID[,ID…] --fix-head SHA --reason TEXT [--typed-follow-up] [--repo DIR]',
    '  -> every answer, a refusal or a success, from the eligibility check on carries followUpClick {state, note[, override]}: what became of the owner\'s click on a "Follow up" button of the round dialog (state none|instructed|waiting|refused|unverified|recorded|declined; a refused or unreadable click on a Follow up button, also one refused at once by the click hook (an Enter under 2 s) and one on an ask a newer ask has replaced, stays `refused` / `unverified` across newer asks until a verified later answer; an unreadable clicked ask or spent marker also gives `unverified`; no click, or a newest ask without a Follow up button and no click in force, is none). A click that was received but could not be verified (refused) or read (unverified) REFUSES the deferral (state untouched): the owner clicked, and nothing here proves it. Ask for the round dialog again and have the owner click again or TYPE "follow up"; only after the owner typed it, pass --typed-follow-up, which lifts just that refusal (echoed as override: "typed"; every other refusal still applies). Run defer-fixes once BEFORE reverting anything after a click you cannot see the result of: it refuses "tree is not back" (expected) and prints followUpClick.state',
    '  -> {ok, deferred: [ids], rounds: [every round number holding a deferred item], published, next?}: closes the round limit without another round when the unreviewed fixes are all LOW severity. Each fix is taken out of the tree FIRST (the caller reverted',
    '     every commit since the last reviewed head, pushed and waited for CI); then those ACCEPTs become FOLLOW-UPs (final.by claude, cause round-cap, the overruled ACCEPT kept, the item-level roundCapDeferral {fixHead, reviewedHead, at}), published at once like claude-ruling.',
    '     Run `followups create --round R` for EACH returned round afterwards (a retry is safe: it de-duplicates by fingerprint). Every deferral is a labelled row of the merge Rulings block, so the owner\'s "merge" binds each one by name',
    '  -> only with owner_approval: chat; exit 1 (state untouched) unless ALL hold: the round limit is reached and nothing is pending, waiting for a human, open BLOCKING, unimplemented or owed a Fable pass, and no unspent owner grant exists for the next round at any head (the lookup is STRICT: a records folder or session file that cannot be read, a record file over the size limit or not a regular file, an unreadable repo-moves file, an unsafe consumed-grants folder, or a record whose provenance cannot be confirmed as the owner\'s, refuses too; a records folder that does not exist is no grant; round-request applies the same lookup to its follow-up recommendation);',
    '     --ids is exactly the set of accepts no round has reviewed, each low severity (non-BLOCKING; category performance, maintainability, testing, design, docs or other; its file in the reviewed diff, on no risk.high_risk_paths / review.arbiter_always_paths glob,',
    '     not the file of a BLOCKING or security ACCEPT) and each accepted by the judge or the arbiter (not the owner, Claude, a second review, a test or a cache copy; and no other accepted fix of ANY round is marked implemented unless it was marked before the last counted round began: `state mark-implemented` records the newest round number at the time as the item\'s implementedAfterRound, and a carried copy records the round before the one it sits in; a fix marked after that round, or a mark with no record, may be out of the reviewed head and refuses, so the round runs); the tree equals the last round\'s content (every commit since reverted; when the default branch was merged in and moved the content, record that update as a base-only round first: codex-review runs no Codex for it); --fix-head is an ancestor of HEAD, a descendant of the last REVIEWED head (the last round that is not a base-only one), and has other content than the reviewed one (it only points the follow-up issues at the removed fix); the reviewedHead the issues compare against is the comparison point whose merged-in default branch matches --fix-head\'s, so the compare shows just the fix: the NEWEST recorded round, base-only or not, whose head --fix-head descends from (the base-only round recorded before the fix was made, or the last reviewed head when the update is recorded only after the revert), or, when the default branch was merged in between the fix and the revert, the last round (the reverted tree carries that merge) or, when no round sits there, HEAD itself (only when its merge base with the default branch is --fix-head\'s and it is the head GitHub has for the PR; the compare may also show agent-log lines); with no match the first one and a `warnings` entry in the output;',
    '     and the state with the fixes deferred reads as a clean review. A severity or config error refuses. Claude cannot reopen a deferral (claude-ruling and second-review refuse it); it writes review state format version 3; the owner\'s owner-ruling can',
    '  -> exit 3 {ok:false, unavailable:true, reason:untrusted-anchor, error:untrusted-anchor, message} and nothing is deferred (state untouched) when the default branch cannot be anchored on the remote (the tree-back-at-the-reviewed-content check would hash from the PR-editable default_branch); the message names the fix `git remote set-head origin -a`',
    'pipeline triage cap-defer --pr N --round R [--repo DIR]',
    '  -> {ok, applied, ids, refusals, rounds}: the first step of `round publish`. At the LAST allowed counted round (review.max_rounds) it turns the accepts the round made into FOLLOW-UPs, unapplied, when EVERY one is low severity (the `defer-fixes` test: non-BLOCKING, a low-severity category, one file of the reviewed diff on no sensitive path of the working-tree OR the trusted default-branch config, no accepted BLOCKING / security item in that file),',
    '     each accepted by the judge or the arbiter and none built yet; nothing was published, so nothing needs undoing. All or nothing: one other accept, anything pending / waiting for a human / open BLOCKING / owed a Fable pass, or a settle test still possible, leaves everything as it was (the extra round runs as before).',
    '     Takes no ids, reason or policy: it is computed. review.cap_low_accepts (default defer) must be defer in the working-tree AND the trusted default-branch config; the PR\'s review.max_rounds must not be below the trusted one; an unspent owner grant for the next round (any head), an unreadable grant lookup or a record whose provenance cannot be confirmed refuses ("a typed extra round wins");',
    '     it also refuses on a dirty working tree, when the tree is not at the last round\'s reviewed content, with the default branch not anchored on the remote, and when the PR\'s published review state already holds round R (decided once, before anything is shown)',
    '  -> applied true: the accepts are FOLLOW-UPs (final.postMax {from: ACCEPT, by, ordinal: max, max, rule: cap-low, at}; the post-limit marker, so the filing gate, the Rulings row and "Claude may only tighten it back to ACCEPT" apply). Run `followups create --round R` for EACH round in `rounds` (every round holding a cap-low item without an issue; a retry is safe).',
    '     ids = every cap-low item of the state (also on a rerun, when applied is false because it was already done). A refusal is exit 0 with applied false + refusals (the step never stops a bundle); exit 1 for a --pr / --round that is not the review state\'s (identity-mismatch). Only with owner_approval: chat (label mode: applied false). Writes review state format version 10',
    'pipeline triage claude-ruling --round R --id ID --decision ACCEPT|FOLLOW-UP|REJECT --reason TEXT --pr N [--repo DIR]',
    '  -> {ok, round, id, final, published, next?}; records CLAUDE\'s decision (final.by claude, needsHuman false, the overruled final and the cause kept) for an item waiting for a human, or tightens a Claude dismissal',
    '  -> only with owner_approval: chat; exit 1 for label mode, a --pr that is not the review state\'s, an empty reason or one over 1000 characters, or a ruling the rules refuse (state untouched)',
    '  -> ACCEPT is always allowed (also for a judge/arbiter malfunction). FOLLOW-UP alone only for a non-BLOCKING, non-security item with a known cause; any REJECT, and any dismissal of a BLOCKING or security item,',
    '     needs a second review already on the item that also dismisses it at high confidence (the result is the stricter of the two). Refused: a dismissal through a model-proof / invalid-arbiter / invalid-judge',
    '     malfunction (re-run the judge/arbiter, or ACCEPT), a loosened ACCEPT (only the owner\'s typed ruling loosens), an implemented item, and anything settled by a test, the judge, the arbiter or the owner',
    '  -> the ruling is published at once, under the review lock (published: true): the triage comment is updated as a compare-and-swap on the state\'s content (lib/review-publish.mjs). When GitHub cannot be reached the ruling stands locally (published: false, next = the retry, `pipeline comment --kind triage`); when the PR holds a state this copy did not publish or restore it is published: false, publishError: \'stale-publication\' (run `pipeline state show --pr N`, then redo); when the PR\'s triage comment was written by a newer pipeline it is published: false, publishError: \'newer-format\' (run `pipeline update`, then `pipeline comment --kind triage`). It writes review state format version 2 (a state already at a higher version keeps it)',
    'pipeline triage second-review --round R --ids ID[,ID…] --pr N [--repo DIR]',
    '  -> {ok, round, verdicts:[{id, decision, answered?, confidence, reasoning, final}], forcedAccept:[ids], published, publishError?, next}; runs ONE Codex call (the trusted review.codex_model: the config at the fork point of the default branch, else the built-in default; effort high, read-only, fresh session) over a BLIND packet of the named items',
    '     and stores its verdict in each item (item.secondReview), for claude-ruling to read. The packet is built from the review state and git alone: the original finding (id, bucket, category, title, file, line, detail, the reviewer\'s reasoning),',
    '     the test evidence the CLI recorded, the pinned head, the PR title and risk, fenced as untrusted text; never the judge\'s, the arbiter\'s or Claude\'s reason or decision. Codex is told to verify the claims in the code, read-only',
    '  -> only with owner_approval: chat; each id must be an item of round R that waits for a human (final.needsHuman) with a cause that is not a judge/arbiter malfunction, is not implemented, is not a round-limit deferral and has no second review yet: anything else refuses the whole call naming the id (exit 1, state untouched)',
    '     (ONE second review per item: a second call refuses). Codex ACCEPT sets the final ACCEPT at once (final.forcedBy second-review; fix it); a dismissal leaves the final as it was: at high confidence claude-ruling may dismiss it (the stricter of the two stands), below high only ACCEPT (or the owner\'s typed ruling) is possible',
    '     One exception, Codex only (its packet with the regression-only bar also asks scope and effect; a substitute cannot read the merge base, so it is not asked and its answer may not hold them): the arbiter ruled FOLLOW-UP same-on-base at high confidence, only a change near the cited line contradicted it, the category is not security / data, and the second review says ACCEPT, high, same-on-base, false-refusal:',
    '     nothing is forced, the verdict is stored as FOLLOW-UP (answered: ACCEPT), the item still waits and claude-ruling may record FOLLOW-UP. Only when the checkout is clean at the round\'s reviewed head, both when asked and when recorded (run it before the round\'s fixes are built); else ACCEPT is forced',
    '  -> the check runs under the review lock, Codex runs outside it, then the state is read again under the lock: nothing is recorded (exit 1) when HEAD moved, an item\'s final or finding text changed, or a verdict appeared meanwhile',
    '  -> exit 1 {ok:false, reason} for an answer that is not exactly one valid verdict per requested id (or no usable answer after Codex exited 0): nothing is stored, so run it again. exit 3 {ok:false, unavailable:true, reason: quota|auth|unavailable|error|github} when Codex or GitHub could not deliver: state untouched, the PR waits (review-loop.md rule 2)',
    '  -> the prompt and the raw answer are kept as .review/round-R/second-review-<first id>.md and .json; the result is published like a Claude ruling (published / publishError / next as for claude-ruling); it writes review state format version 2 (a state already at a higher version keeps it); env PIPELINE_CODEX_TIMEOUT_MS as for codex-review',
    '  -> a Codex failure other than a quota stop is exit 3 {unavailable, reason, substitute: {eligible: false, why}}; Codex\'s own usage-limit stop (the quota proof of codex-review) with review.substitute.mode not off is exit 3 with substitute {eligible: true, agent, packetId, attempt, tag, promptHeader, inputPath, digest, reused, effort}:',
    '     agent = substitute-opus (the PR\'s highest risk, ever, is low or medium) or substitute-fable (it was ever high, or the Opus arbiter proved this round); tag `pipeline-substitute-2nd R<R> <packetId8>` (`... a<k>` for attempt k > 1; two counted invalid attempts: substitute {eligible: false, why: attempts-exhausted}, park);',
    '     packetId = sha256 of the sorted ids, the head, the digest of the asked findings\' text and their finals. Every run first writes .review/round-R/route-2nd-<packetId8>.json (the lifecycle of route.json: pending before Codex runs, final evidence by compare-and-swap under the lock,',
    '     a newer run for the same packet supersedes the older: exit 2), and a quota stop or a proven refused model (evidence model, the codex-review proof: session log plus a confirmation run; no reset time; the trusted model must still be the refused one, else route-mismatch; the output carries modelStop and the fix-review.codex_model message; the item records codexModelRefused) also writes the blind packet as .review/round-R/second-review-<packetId8>.md (header MODE: SECOND-REVIEW / ROUND: R / INPUT-DIGEST, then the exact Codex prompt and an evidence map; no earlier ruling)',
    '  -> start the substitute agent with promptHeader + "\\nRead <inputPath> and verify the findings it lists.\\n", pasted exactly, description = tag, the Agent tool\'s `effort` parameter = substitute.effort ("high": a second review is proven at high), no model argument; its answer is {"items":[{id, decision, confidence, reasoning}]} (second-review.schema.json), not the findings format',
    '     substitute also carries reused (as `substitute prepare`): true = the open attempt was handed back, or a transcript anywhere under the account\'s projects folder already carries the tag (a lost session), so an agent may already have run: run `--apply` FIRST (exit 2 not-found = none did: only then start the agent). Only `substitute.eligible: true` is a packet to run; a `substitute` without it is a refusal (`why`).',
    '     One unsettled packet per item (cp #256 R5-F1): `--ids` is the caller\'s, so a packet that shares an item with another packet of the round at the same head that is open (prepared), recorded invalid or exhausted gets no attempt: substitute {eligible: false, why: overlapping-packet, packet: <packetId8 of that one>}. Apply or park that packet first; the same ids again are the same packet and retry normally. Disjoint packets are independent.',
    '  -> review.substitute.mode and min_wait_minutes are read as the stricter of the working-tree config and the config committed at the fork point of the default branch (mode off when either says off or the base cannot be read); a mode-off refusal or verdict carries modeOffFrom, which config said off and why',
    '  -> review.substitute.min_wait_minutes and the readability limit apply to a second review as to a first: a quota reset within the wait is substitute {eligible: false, why: reset-near, waitUntil}; an input the agent cannot read in full (more than 15 Read calls, counted from its lines and its estimated tokens, or one line alone of more than 20000 estimated tokens, or a NUL byte) is substitute {eligible: false, why: packet-unreadable, pages, maxPages, files} (or longLine {rel, line, tokens} / unreadableFile {rel, reason}) (nothing written, no attempt opened). It also may carry `warnings` (output beside `substitute`): the machine-wide Codex record that the PR now waits for Codex could not be written (best effort: it never changes the exit code or the substitute verdict)',
    'pipeline triage second-review --apply --pr N --tag TAG [--repo DIR]   (--projects-dir DIR and --max-age-ms N: test suite only, exit 2 test-only-flag without PIPELINE_TEST_MODE)',
    '  -> proves the transcript tagged TAG exactly as `substitute apply` does (lib/substitute-proof.mjs: exactly ONE transcript, agent type, pinned model per turn, Fable floor, effort high for a second review by either agent (an Opus FIRST review: medium or higher), only Read/Grep/Glob, the first prompt EXACTLY the prepared one, successful Reads that cover EVERY line of the input (coverage is credited from the line numbers and the text each Read RETURNED, not from its offset / limit: a returned row counts only when its text equals the file\'s line, a row cut short ends the credit, and the pages together must leave no gap),',
    '     the input on disk is still what was written, route-2nd-<packetId8>.json holds evidence quota (model, budget and governor are accepted kinds; no record or none / pending: refused no-route / no-evidence), and the review state is still the one asked about (HEAD, each finding\'s text, each final, no second review yet on any id:',
    '     head-moved, finding-changed, final-changed, item-changed), then stores each verdict like a Codex one with secondReview.by substitute-opus|substitute-fable (+ evidence, models, proof), version 4; the stricter-of-two rule is unchanged. A first-review transcript proves nothing (tag, mode header, fixed prompt and input digest differ)',
    '  -> unproven or a wrong-schema answer: exit 1 {ok: false, errors, attempt, retry: second-review|park}, the attempt recorded invalid, nothing stored; no transcript with the tag: exit 2 not-found; --round / --ids are not accepted (the tag names them). The Rulings row says claude+codex, claude+substitute-opus or claude+substitute-fable',
    '  -> the Codex run is logged like a review round (kind second-review, <home>/.claude/pipeline-state/codex-usage.jsonl, see codex-review); a ledger that cannot be written adds warnings:[…] to the reply',
    'pipeline triage owner-ruling --round R --id ID --decision ACCEPT|FOLLOW-UP|REJECT --reason TEXT --owner-quote TEXT [--pr N] [--repo DIR]',
    '  -> {ok, round, id, final, published: false, next}; records the OWNER\'s decision (final.by owner, needsHuman false, the exact quote and time, the overruled final kept) for an item that needs a human',
    '  -> only with owner_approval: chat; exit 1 for label mode, an item that is not waiting for a human and has no unimplemented Claude ruling (settled items are not reopened), a missing item, an empty reason or quote, or a --pr that is not the review state\'s',
    '  -> an UNIMPLEMENTED ACCEPT of the arbiter, the judge or a cached copy of theirs (not a test result, not Claude\'s or a forced final, not already the owner\'s) may also be ruled on, with FOLLOW-UP only: the owner defers the accepted fix to an issue (a typed REJECT or ACCEPT of it is refused, exit 1). The final records ownerDeferral {accepted, ruledAt} and keeps the ACCEPT as overruled; the state is written at format version 7; the item is listed in the Rulings block (`by owner deferral (accepted by arbiter)`) and counted at the final gate (the owner\'s "merge" is still needed); `review-complete` refuses until `followups create` has filed its issue; `state show` keeps the local deferral over the published ACCEPT (local-ahead). The ruling request for such an item says it is ACCEPTED, NOT fixed (`notes` in the output, and the row of the --ask dialog); only ask when the OWNER raised the deferral, and it cannot be undone through the CLI',
    '  -> works on an already published round. ACCEPT still needs the fix and a later review round; FOLLOW-UP is filed by `followups create`; the quote is published in the triage comment and the final gate counts it as ownerMerge (the owner\'s "merge" is still needed)',
    '  -> the quote must be the WHOLE owner prompt that answered a reply ENDING with the line `triage ruling-request` printed (`⚖️ Owner ruling needed #N: ID[, ID…] · content <digest12> · repo owner/name`; the owner-go hook records it; any session, last 24 h; white space and case aside), and that answer must be nothing but decisions, `ID: accept|follow-up|reject` per asked id, the id always written (any other word decides nothing; over 1000 characters is not recorded); exit 1 otherwise, or when gh resolves the repository off github.com',
    '  -> the request is bound to the findings\' text: the digest is recomputed over ALL the ids of the request from the current review state and must equal the recorded one, so a rebuilt review that reuses an id for a changed finding (or a request in the old line shape, with no digest) cannot reuse the ruling; ask again with ruling-request',
    '  -> pass the owner\'s own words as --owner-quote, never a paraphrase; then re-post the triage comment NOW (`pipeline comment --pr N --kind triage`); until then the ruling is local only (`published: false`); `pipeline state show` restores the published state without it, except a ruling that overrules a published Claude / forced final or a published final waiting for a human, which it keeps (local-ahead) and warns about',
  ].join('\n'),
};

// agents/judge.md pins the judge to Sonnet at effort medium (low-risk rounds only; a Fable round has no judge).
const JUDGE_MODEL_PREFIX = 'claude-sonnet-';
const JUDGE_EFFORT = 'medium';

const forceArbiter = (env) => (env ?? process.env).PIPELINE_TEST_FORCE_ARBITER === '1';

function nonEmpty(values, name) {
  if (values[name] === '') throw new UsageError(`--${name} must not be empty`);
  return values[name];
}

// The description the judge of round n is dispatched with (reference/judge-and-settle.md). The digest ties its transcript to the findings it read: after a round was
// discarded and run again the ids are the same while the findings are new. null: there is no codex.json to tie it to.
export function judgeTag(root, n) {
  let bytes;
  try {
    bytes = readFileSync(path.join(roundDir(root, n), 'codex.json'));
  } catch {
    return null;
  }
  return `pipeline-judge R${n} ${sha256(bytes).slice(0, 8)}`;
}

// --agent-id: the transcript of exactly that agent, and only when it is the judge of this round.
function judgeByAgentId(agentId, projectsDir, root, n) {
  const found = findSubagentTranscript({ agentId, projectsDir });
  if (!found || found.meta === null) {
    throw new Fail(EXIT.USAGE, { ok: false, error: 'not-found', message: `no subagent transcript (with its description) for agent id ${agentId}` });
  }
  const expected = judgeTag(root, n);
  if (expected === null || found.meta.description !== expected) {
    throw new Fail(EXIT.USAGE, {
      ok: false, error: 'not-this-round',
      message: expected === null
        ? `round ${n} has no codex.json to tie a judge to: nothing was saved`
        : `agent ${agentId} is not the judge of round ${n}: its description is not ${JSON.stringify(expected)}; nothing was saved`,
    });
  }
  if (found.meta.agentType !== 'judge') {
    throw new Fail(EXIT.USAGE, {
      ok: false, error: 'not-this-round', message: `agent ${agentId} is not a judge (agent type ${JSON.stringify(found.meta.agentType ?? null)}); nothing was saved`,
    });
  }
  return found;
}

// The judge's JSON comes from the transcript's final message. Proof failures are only recorded here (the judge's
// model is not a trust boundary: its decisions are re-checked by the rules and the arbiter); a transcript that cannot
// be found or read is exit 2 so the caller can retry once Claude Code has written it.
function judgeOutput(values, ctx, root, n) {
  if (values.file !== undefined) {
    return { text: readFileOrFail(path.resolve(ctx.cwd ?? process.cwd(), values.file), 'judge output'), judgeProof: null };
  }
  const projectsDir = nonEmpty(values, 'projects-dir');
  let found;
  if (values['agent-id'] !== undefined) {
    found = judgeByAgentId(nonEmpty(values, 'agent-id'), projectsDir, root, n);
  } else {
    const tag = nonEmpty(values, 'from-tag');
    const maxAgeMs = intOption(values, 'max-age-ms', { min: 0 });
    found = findSubagentTranscript({ tag, projectsDir, maxAgeMs });
    if (!found) {
      throw new Fail(EXIT.USAGE, { ok: false, error: 'not-found', message: `no recent subagent transcript tagged ${JSON.stringify(tag)}` });
    }
  }
  const jsonlText = readFileOrFail(found.jsonlPath, 'transcript');
  const metaText = found.metaPath === null ? undefined : readFileOrFail(found.metaPath, 'meta');
  const proof = proveModel({
    jsonlText, metaText, expectModelPrefix: JUDGE_MODEL_PREFIX, expectEffort: JUDGE_EFFORT, expectAgentType: 'judge',
  });
  return {
    text: proof.finalAssistantText,
    judgeProof: { ok: proof.ok, transcript: found.jsonlPath, models: proof.models, efforts: proof.efforts, stopReasonMissing: proof.stopReasonMissing, finalVia: proof.finalVia, errors: proof.errors },
  };
}

function validate(rest, ctx) {
  const { values } = parseCommandArgs(rest, {
    round: { type: 'string' }, 'from-tag': { type: 'string' }, file: { type: 'string' }, repo: { type: 'string' },
    'projects-dir': { type: 'string' }, 'max-age-ms': { type: 'string' }, 'agent-id': { type: 'string' },
  }, { allowPositionals: false });
  const n = intOption(values, 'round', { required: true, min: 1 });
  const sources = ['from-tag', 'file', 'agent-id'].filter((k) => values[k] !== undefined);
  if (sources.length !== 1) throw new UsageError('give exactly one of --from-tag, --file or --agent-id');
  const root = resolveRepo(values, ctx);
  return withStateLock(root, ctx, () => validateLocked(values, n, root, ctx));
}

async function validateLocked(values, n, root, ctx) {
  const state = requireState(root);
  const round = findRound(state, n);
  // One reviewer layer after Codex: a Fable round's items are ruled by the Fable pass alone (arbiter needed/apply).
  if (round.fableRequired === true) {
    throw new Fail(EXIT.USAGE, {
      ok: false, error: 'fable-round',
      message: `round ${n} is reviewed by the Fable pass, not the judge: run \`arbiter needed --round ${n}\``,
    });
  }

  const { text, judgeProof } = judgeOutput(values, ctx, root, n);
  const invalid = (errors) => ({
    exitCode: EXIT.FAILED, output: { ok: false, round: n, errors, ...(judgeProof ? { judgeProof } : {}) },
  });
  let json;
  try {
    json = extractJsonBlock(text);
  } catch {
    return invalid(['no JSON found in the judge output']);
  }
  // Items that already have a final (a cached ruling, a test, the light lane) are not the judge's to decide.
  const pending = round.items.filter((i) => !i.final).map((i) => i.id);
  const checked = validateTriage(json, pending);
  if (!checked.ok) return invalid(checked.errors);

  const env = ctx.env ?? process.env;
  // Past review.max_rounds + 1 (the first round past the limit is exempt; later owner-granted rounds are not) a low-severity ACCEPT becomes a FOLLOW-UP when review.post_max_suggestions says 'follow-up' in all three configs (working tree, fork point, trusted default branch) and the severity test passes (#374 PR B; off by default; see applyPostMaxDefault in lib/triage.mjs).
  const items = await postMaxApply(finalizeWithoutArbiter(applyJudge(round.items, json), { lightLane: state.lightLane, force: forceArbiter(env) }), { state, round, root });
  const next = updateItems(state, n, items);
  const dir = ensureRoundDir(root, n);
  writeJson(path.join(dir, 'triage.json'), { triage: json, judgeProof });
  saveState(root, next);

  const counts = { ACCEPT: 0, 'FOLLOW-UP': 0, REJECT: 0 };
  for (const e of json.items) counts[e.decision] += 1;
  const triaged = new Set(json.items.map((e) => e.id));
  const after = items.filter((i) => triaged.has(i.id));
  return {
    exitCode: EXIT.OK,
    output: {
      ok: true,
      round: n,
      counts,
      settled: after.filter((i) => i.final).map((i) => i.id),
      unsettled: after.filter((i) => !i.final).map((i) => i.id),
      judgeProof,
    },
  };
}

// How long the proving test may run before the CLI gives up on it.
const SETTLE_TEST_TIMEOUT_MS = 10 * 60 * 1000;
// Last chars of the test output kept as evidence (the state caps it again when it is posted).
const OUTPUT_TAIL = 300;

const tailOf = (s, n) => {
  const text = String(s ?? '').replace(/\s+/g, ' ').trim();
  return text.length > n ? `…${text.slice(-n)}` : text;
};

// Why a test result may not be recorded for this item, or null. A test settles a DISPUTE: the judge called the item a bug
// in dispute and said a test could decide it. It must not become a way to overrule a human's call, the arbiter, or
// something already built.
export function settleRefusal(item, id) {
  if (item.final?.needsHuman === true) return `${id} needs a human decision; a test result cannot settle it`;
  if (item.final?.by === 'arbiter') return `${id} was already ruled by the arbiter`;
  if (isOwnerRuled(item)) return `${id} was already ruled by the owner`;
  if (isProtectedFinal(item)) return `${id} was ruled by Claude (or forced by a second review); a test result cannot settle it`;
  if (item.implemented === true) return `${id} is already implemented`;
  if ((item.test?.status ?? 'none') !== 'none') return `${id} already has a test result`;
  if (!(item.judge?.disputedBug === true && item.judge.settleTest?.possible === true)) {
    return `${id} is not a disputed bug with a possible settle test`;
  }
  return null;
}

// A settle test runs in this checkout, so what it reads must be round R's reviewed code: refused (and the item goes to the arbiter, which rules on the recorded diff) when
// (1) HEAD is another commit than R's reviewed head and the two trees differ in anything but test files (a direct two-tree diff: a HEAD that is not a descendant of the
// reviewed head can lack its production change while the merge base shows only the test), or (2) a tracked file that is not a test file has staged or unstaged changes.
const changedPaths = (args, root) => git(['diff', '--name-only', '--no-renames', '-z', ...args], { cwd: root }).split('\0').filter((p) => p !== '');

function settleHeadMoved(root, config, round, id, pr) {
  const globs = config.integrity?.test_globs ?? [];
  const code = (args) => changedPaths(args, root).filter((p) => !matchAny(p, globs));
  try {
    if (typeof round.toHead === 'string' && headSha({ cwd: root }) !== round.toHead) {
      const moved = code(['--ignore-submodules=none', revParse(round.toHead, { cwd: root }), 'HEAD', '--']);
      if (moved.length > 0) return refusedSettle(id, round, pr, `production code changed after round ${round.n}'s reviewed head ${round.toHead.slice(0, 12)} (${moved.slice(0, 3).join(', ')})`);
    }
    const dirty = code(['HEAD', '--']);
    if (dirty.length > 0) return refusedSettle(id, round, pr, `uncommitted change to a file that is not a test file (${dirty.slice(0, 3).join(', ')})`);
  } catch (err) {
    if (!(err instanceof GitError)) throw err;
    return refusedSettle(id, round, pr, `the change from round ${round.n}'s reviewed head cannot be read`);
  }
  return null;
}

const refusedSettle = (id, round, pr, what) => ({ ok: false, error: 'settle-head-moved', id, round: round.n, reason: `${what}: a settle run cannot speak for round ${round.n}'s finding`, next: `arbiter needed --pr ${pr} --round ${round.n} --force` });

// The pipeline runs the proving test itself; nothing the agent types is evidence. Throws Fail (exit 1) when the test
// cannot be trusted as proof; otherwise returns what was run.
async function runProvingTest({ root, config, result, cmd, file, id, round, env }) {
  const o = { cwd: root };
  const refuse = (reason) => new Fail(EXIT.FAILED, { ok: false, id, round, reason });
  if (!matchAny(file, config.integrity?.test_globs ?? [])) throw refuse(`--test-file ${file} is not a test file (integrity.test_globs)`);
  if (!cmd.includes(file)) throw refuse(`--test-cmd must run --test-file: ${JSON.stringify(file)} does not appear in the command`);
  // The file the command runs must be the one in the PR head, not an uncommitted edit.
  if (showFile('HEAD', file, o) === null) throw refuse(`--test-file ${file} is not in the PR head (commit the test first)`);
  if (git(['status', '--porcelain=v1', '-uall', '--', file], o) !== '') throw refuse(`--test-file ${file} has uncommitted changes; commit it so the run proves the PR head`);
  const head = headSha(o);
  const r = await runShellAsync(cmd, { cwd: root, env, timeoutMs: SETTLE_TEST_TIMEOUT_MS });
  if (r.timedOut) throw refuse(`the test command timed out after ${SETTLE_TEST_TIMEOUT_MS / 1000}s`);
  if (r.code === 126 || r.code === 127) throw refuse(`the test command could not be run (exit ${r.code}): ${tailOf(r.stderr || r.stdout, 200)}`);
  const passed = r.code === 0;
  // bug-disproved: the test (asserting correct behaviour) passes. bug-confirmed: that test fails, which is the bug.
  if (result === 'bug-disproved' && !passed) throw refuse(`bug-disproved needs the test to pass, but it exited ${r.code}: ${tailOf(r.stderr || r.stdout, 200)}`);
  if (result === 'bug-confirmed' && passed) throw refuse('bug-confirmed needs the test to fail, but it exited 0');
  const output = tailOf(`${r.stdout}\n${r.stderr}`, OUTPUT_TAIL);
  return { cmd, file, exitCode: r.code, head, evidence: `${file} (exit ${r.code}): ${output}` };
}

async function settle(rest, ctx) {
  const { values } = parseCommandArgs(rest, {
    id: { type: 'string' }, result: { type: 'string' }, 'test-cmd': { type: 'string' }, 'test-file': { type: 'string' }, repo: { type: 'string' },
  }, { allowPositionals: false });
  const id = requireOption(values, 'id');
  const result = requireOption(values, 'result');
  if (result !== 'bug-confirmed' && result !== 'bug-disproved') throw new UsageError('--result must be bug-confirmed or bug-disproved');
  // A bare assertion is not evidence: the pipeline runs the test and records what it printed.
  const cmd = requireOption(values, 'test-cmd');
  const file = requireOption(values, 'test-file');
  if (cmd.trim() === '' || file.trim() === '') throw new UsageError('--test-cmd and --test-file must not be empty');
  const root = resolveRepo(values, ctx);
  const { config } = await requireConfig(root);
  const env = ctx.env ?? process.env;

  // Check, then run the test WITHOUT the lock (it may take minutes), then check again and record under the lock.
  const preflight = await withStateLock(root, ctx, () => {
    const state = requireState(root);
    const { round, item } = findItem(state, id);
    const reason = settleRefusal(item, id);
    if (reason) return { exitCode: EXIT.FAILED, output: { ok: false, id, round: round.n, reason } };
    const moved = settleHeadMoved(root, config, round, id, state.pr);
    return moved ? { exitCode: EXIT.FAILED, output: moved } : { round: round.n };
  });
  if (preflight.exitCode !== undefined) return preflight;

  const proof = await runProvingTest({ root, config, result, cmd, file, id, round: preflight.round, env });

  return withStateLock(root, ctx, () => {
    const state = requireState(root);
    const { round, item } = findItem(state, id);
    const reason = settleRefusal(item, id);
    if (reason) return { exitCode: EXIT.FAILED, output: { ok: false, id, round: round.n, reason } };
    // The test ran at proof.head: HEAD, or the files it read, may have changed during the run (it ran without the lock).
    if (headSha({ cwd: root }) !== proof.head) return { exitCode: EXIT.FAILED, output: { ok: false, id, round: round.n, reason: `HEAD moved while the test ran (it ran at ${proof.head.slice(0, 12)}): nothing was recorded` } };
    const moved = settleHeadMoved(root, config, round, id, state.pr);
    if (moved) return { exitCode: EXIT.FAILED, output: moved };
    const settled = applyTestResult(item, result, proof.evidence, proof);
    saveState(root, updateItems(state, round.n, [settled]));
    return { exitCode: EXIT.OK, output: { ok: true, id, round: round.n, test: settled.test, final: settled.final } };
  });
}

function lightLane(rest, ctx) {
  const { values } = parseCommandArgs(rest, { round: { type: 'string' }, repo: { type: 'string' } }, { allowPositionals: false });
  const n = intOption(values, 'round', { required: true, min: 1 });
  const root = resolveRepo(values, ctx);
  return withStateLock(root, ctx, () => lightLaneLocked(n, root));
}

function lightLaneLocked(n, root) {
  const state = requireState(root);
  const round = findRound(state, n);
  // The shortcut skips triage of the WORTH CONSIDERING items, which is only acceptable for a small low-risk change.
  if (state.lightLane !== true) {
    return { exitCode: EXIT.FAILED, output: { ok: false, round: n, reason: 'this review is not on the light lane' } };
  }
  const items = markLightLane(round.items);
  const before = new Set(round.items.filter((i) => i.final).map((i) => i.id));
  saveState(root, updateItems(state, n, items));
  return {
    exitCode: EXIT.OK,
    output: { ok: true, round: n, marked: items.filter((i) => i.final && !before.has(i.id)).map((i) => i.id) },
  };
}

// What the owner said is recorded as said (trimmed only), with a cap so a pasted wall of text cannot bloat the published state.
const OWNER_TEXT_MAX = 1000;

// The dialogs that recommended a dismissal, by variant: the decision a click on the recommended option records, and the recommendation the click-time recheck asks again (rule 4 does not depend on which reject code).
const SECOND_REVIEW_ROW = 'Second review said ACCEPT for '; // the row the ruling dialog adds for a forced second-review ACCEPT (read back by the click recheck)
const CLAIMS = Object.freeze({
  'ruling-v2-follow-up': { decision: 'FOLLOW-UP', recommend: 'follow-up', code: 'minor-later' },
  'ruling-v2-follow-up-any': { decision: 'FOLLOW-UP', recommend: 'follow-up', code: 'fix-separately' },
  'ruling-v2-reject': { decision: 'REJECT', recommend: 'reject', code: 'not-a-bug' },
  // cp #1453: the v3 twins. A warned dialog (the safety rule refused its pick on an opinion, and the dialog said so) made no claim the recheck could find stale: only the head check below still applies to it.
  'ruling-v3-follow-up': { decision: 'FOLLOW-UP', recommend: 'follow-up', code: 'minor-later' },
  'ruling-v3-follow-up-any': { decision: 'FOLLOW-UP', recommend: 'follow-up', code: 'fix-separately' },
  'ruling-v3-reject': { decision: 'REJECT', recommend: 'reject', code: 'not-a-bug' },
  'ruling-v3-follow-up-warned': { decision: 'FOLLOW-UP', recommend: 'follow-up', code: 'minor-later', warned: true },
  'ruling-v3-follow-up-any-warned': { decision: 'FOLLOW-UP', recommend: 'follow-up', code: 'fix-separately', warned: true },
  'ruling-v3-reject-warned': { decision: 'REJECT', recommend: 'reject', code: 'not-a-bug', warned: true },
});
async function ownerRuling(rest, ctx) {
  const { values } = parseCommandArgs(rest, {
    round: { type: 'string' }, id: { type: 'string' }, decision: { type: 'string' }, reason: { type: 'string' },
    'owner-quote': { type: 'string' }, pr: { type: 'string' }, repo: { type: 'string' },
  }, { allowPositionals: false });
  const n = intOption(values, 'round', { required: true, min: 1 });
  const pr = intOption(values, 'pr', { min: 1 });
  const id = requireOption(values, 'id');
  const decision = requireOption(values, 'decision');
  if (!DECISIONS.includes(decision)) throw new UsageError(`--decision must be ${DECISIONS.join('|')}`);
  if (values.reason === undefined) throw new UsageError('missing --reason');
  if (values['owner-quote'] === undefined) throw new UsageError('missing --owner-quote');
  const root = resolveRepo(values, ctx);
  const { config } = await requireConfig(root);
  const refuse = (reason) => ({ exitCode: EXIT.FAILED, output: { ok: false, round: n, id, reason } });
  if (config.owner_approval !== 'chat') {
    return refuse('an owner ruling is recorded only with owner_approval: chat in pipeline.yml; in label mode the owner clears needs-human by label');
  }
  const reason = values.reason.trim();
  const ownerQuote = values['owner-quote'].trim();
  if (reason === '' || ownerQuote === '') return refuse('--reason and --owner-quote must not be empty: record the owner\'s own words');
  if (reason.length > OWNER_TEXT_MAX || ownerQuote.length > OWNER_TEXT_MAX) {
    return refuse(`--reason and --owner-quote are at most ${OWNER_TEXT_MAX} characters`);
  }

  const gh = createGitHub({ cwd: root, env: ctx.env });
  return guardGh(() => withStateLock(root, ctx, () => {
    const state = requireState(root);
    if (pr !== undefined && state.pr !== pr) return refuse(`the review state is for PR #${state.pr}, not #${pr}`);
    const item = findRound(state, n).items.find((i) => i.id === id);
    const why = ownerRulingRefusal(item, id, n, decision);
    if (why) return refuse(why);
    // Phase 3b: the quote must be the owner's words, as the owner-go recorder wrote them down after a reply that asked for this ruling
    // (hooks/lib/owner-go.mjs presentedRuling): before, --owner-quote was the agent's own word. The repository is the one gh resolves on
    // github.com, as for "merge".
    const { slug, host } = gh.repo();
    const prNum = state.pr ?? pr;
    if (host !== 'github.com') return refuse(`gh resolves this repository on ${host ?? 'an unknown host'}, not github.com, and the owner's recorded ruling names a repository on github.com`);
    const asked = { repo: slug, pr: prNum, id, quote: ownerQuote, decision, ...(ctx.home ? { home: ctx.home } : {}) }; // (ctx.home: the test seam the other triage commands have)
    const answers = ownerRulingRecords({ ...asked, contentOf: contentOfState(state) });
    if (answers.length === 0) {
      const again = `ask again: end the reply with the line \`pipeline triage ruling-request --pr ${prNum} --ids ${id}\` prints (Owner rules in chat, review-loop.md), wait for the owner's answer, and pass all of it as --owner-quote`;
      // #110: the owner's answer exists but is bound to other text (or to none): say which.
      const gap = ownerRulingGap(asked);
      if (gap === 'provenance') return refuse(`an answer is recorded for ${slug} #${prNum} ${id}, but it cannot be confirmed as typed by the owner (its prompt is not in the transcript as the owner's, or came from a notice, another session or a scheduled turn, or was typed while the agent was still working${rulingConfigDirHint(asked) ? `; or ${rulingConfigDirHint(asked)}` : ''}), so it approves nothing; ${again}, and ask the owner to answer again (an answer typed while the agent was still working never counts: show the FRESH closing line \`ruling-request\` prints and ask once more after the reply ends)`);
      if (gap === 'no-content') return refuse(`the owner's ruling for ${slug} #${prNum} ${id} was asked with the old ruling line, which has no content digest, so it approves nothing; ${again}`);
      if (gap === 'changed') return refuse(`the finding text of ${id} (or of another item asked in the same request, or an item is gone) changed since the owner was asked, so the recorded ruling no longer applies; ${again}`);
      return refuse(`no owner ruling is recorded for ${slug} #${prNum} ${id} whose whole answer is --owner-quote and says ${decision.toLowerCase()} (an answer naming several decisions must also name ${id}): ${again}${clickNotesText(slug, prNum)}`);
    }
    // R1-B1/B2 (cp #771, #944): an answer on a dialog that recommended a DISMISSAL (the click or "Other" with the recommended decision) rested on a claim checked only when the dialog was issued: the pipeline rates it low
    // (ruling-v2-follow-up), or the item is one only Claude's own rating dismisses (ruling-v2-follow-up-any, ruling-v2-reject). Check it again now (the item, a sensitive path or the severity config may have changed since).
    // A typed answer, an answer on a neutral dialog, and an answer choosing another option than the recommended one (the non-recommended Accept, other words typed into "Other") said no such thing and are never rechecked.
    const claimOf = (r) => CLAIMS[r.ask?.variant]?.decision === decision ? CLAIMS[r.ask.variant] : null;
    if (answers.every((r) => claimOf(r) !== null)) {
      // R2-B1: the dialog's claim covered the WHOLE batch it was asked for, so recheck every sibling still waiting (not just this id): else this id's ruling is saved on a batch claim that no longer holds.
      // R3-B1/B2: each matching record is its own dialog: resolve its ids across ALL rounds (as the request and the digest do) and recheck it alone; the answer stands when one record's own batch still qualifies.
      const checks = answers.map((r) => {
        const claim = claimOf(r);
        // R1-B3 (#954): every asked sibling is rechecked except those this same answer already ruled; one in any other state (a built ACCEPT, a settled ruling) no longer qualifies the batch
        // R2-B3: "this same answer" is judged as the owner-go record lookup judges it (white space collapsed, case ignored): an equivalent spelling of the answer, stored by an earlier call, is the same answer
        const same = (q) => String(q ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
        const waiting = itemsFor(state, r.ids).filter((i) => i.id === id || !(i.final?.by === 'owner' && same(i.final?.ownerQuote) === same(ownerQuote)));
        // R1-B2 (#954): a recommended Reject / fix-separately was Claude's reading of the code at the head the ask was issued at; a click is stale once the head moved (R1-B1, #977: an ask file that exists but cannot be read now is refused too; one that is absent is not judged here).
        // R2-B2: a readable head-bound ask that recorded no head, or no PR head on GitHub, cannot be compared at all: refused, not skipped. R2-B1: the PR head on GitHub is compared too (a push from another checkout
        // leaves this checkout's HEAD where it was), and one that cannot be read is refused; local commits not pushed yet do not matter, only a change since the ask.
        const issuedAt = RULING_HEAD_BOUND_VARIANTS.includes(r.ask.variant) ? readAsk(r.ask.askId, { home: ctx.home }) : null;
        let moved = null;
        // R1-B1 (#977): a file that exists but no longer reads is refused, never skipped. R2-B1: so is one that vanished after a click validated it ('none' stays unjudged only for a record that is not a click: typed fixtures record a variant with no file)
        if (issuedAt?.ok === false && (issuedAt.reason !== 'none' || r.via === 'ask')) moved = 'the ask file could not be read, so the code Claude checked cannot be told apart from the code now';
        else if (issuedAt?.ok === true) {
          const { head: askedHead, prHead: askedPrHead } = issuedAt.ask;
          if (typeof askedHead !== 'string' || typeof askedPrHead !== 'string') moved = 'the ask recorded no PR head to compare with, so the code Claude checked cannot be told apart from the code now';
          // #977: the heads alone cannot tell an ask issued from a dirty checkout (an earlier build did not check) from a good one; only the marker the clean-checkout check writes can
          else if (issuedAt.ask.headClean !== true) moved = 'the ask was issued by a build that did not check that the working tree was clean, so the code Claude checked may not be the PR\'s code';
          // R5-B1: an ask issued by an earlier build that accepted an ancestor PR head recorded two heads that differ from each other; both can be unchanged since, yet the code Claude checked was never the PR's
          else if (askedHead !== askedPrHead) moved = 'the ask recorded different PR heads (this checkout and GitHub), so the code Claude checked was not the PR\'s code';
          else {
            const nowHead = headSha({ cwd: root });
            let nowPrHead = null;
            try { nowPrHead = gh.prView(prNum, ['headRefOid']).headRefOid; } catch { /* unreadable: refused below */ }
            if (nowHead !== askedHead) moved = `the PR head moved from ${askedHead.slice(0, 12)} to ${nowHead.slice(0, 12)} since Claude recommended this, so the code it checked may have changed`;
            else if (typeof nowPrHead !== 'string') moved = 'the PR head on GitHub could not be read, so it cannot be confirmed that the code Claude checked is still the PR';
            else if (nowPrHead !== askedPrHead) moved = `the PR head on GitHub moved from ${askedPrHead.slice(0, 12)} to ${nowPrHead.slice(0, 12)} since Claude recommended this, so the code it checked may have changed`;
          }
        }
        // cp #1413: a forced second-review ACCEPT the dialog did not name (the second review ran after it was issued, or the item is a cached copy of one) was not part of the question the owner answered
        const disclosed = issuedAt?.ok === true ? String(issuedAt.ask.dialog?.question ?? '').split('\n').filter((l) => l.startsWith(SECOND_REVIEW_ROW)).flatMap((l) => l.slice(SECOND_REVIEW_ROW.length).split(';')[0].split(', ')) : null;
        const undisclosed = disclosed === null ? [] : waiting.filter((i) => isSecondReviewForcedAccept(i) && !disclosed.includes(i.id)).map((i) => i.id);
        if (moved === null && undisclosed.length > 0) moved = `a second review has since forced ACCEPT for ${undisclosed.join(', ')} and the dialog did not say so`;
        // R1-B2: a warned dialog (the pick shown WITH one fixed warning) is rechecked too, and waives only a `warn` of the cause its warning row named: an unrecordable state that came later (implemented, a malfunction, a round-cap
        // deferral, a settled sibling) or another opinion cause is something the owner was not shown. The row is read from the ask file; a record with no ask file at all (a typed fixture) names none, so any `warn` is waived then.
        let disclosedCause = null;
        if (moved === null && claim.warned === true) {
          const asked = readAsk(r.ask.askId, { home: ctx.home });
          if (asked.ok === true) {
            const row = String(asked.ask.dialog?.question ?? '').split('\n').find((l) => Object.values(RULING_WARNINGS).includes(l));
            disclosedCause = Object.keys(RULING_WARNINGS).find((c) => RULING_WARNINGS[c] === row) ?? null;
            if (disclosedCause === null) moved = 'the ask does not carry the warning the owner was shown, so it cannot be told what was disclosed';
          } else if (asked.reason !== 'none' || r.via === 'ask') moved = 'the ask file could not be read, so what the warning told the owner cannot be told apart from the code now';
        }
        const recheck = moved !== null ? null : recommendationVerdict({ root, config, state, items: waiting, recommend: claim.recommend, code: claim.code });
        const waived = claim.warned === true && recheck?.kind === 'warn' && (disclosedCause === null || recheck.cause === disclosedCause);
        return { variant: r.ask.variant, waiting, stale: moved ?? (waived ? null : recheck?.reason ?? null) };
      });
      if (checks.every((c) => c.stale !== null)) {
        const { variant, waiting, stale } = checks[0];
        const names = waiting.map((i) => i.id).join(', ');
        // R2-F1: only the items an owner ruling could still record are offered again (the id being ruled always); the full list stays in the explanation above
        const askable = waiting.filter((i) => i.id === id || ownerRulingRefusal(i, i.id, n, decision) === null).map((i) => i.id);
        const again = `ask again on the neutral dialog: \`pipeline triage ruling-request --pr ${prNum} --ids ${askable.join(',')} --ask\` with no --recommend`;
        if (CLAIMS[variant].code === 'minor-later') return refuse(`the owner answered on the dialog that recommended Follow-up all, which said the pipeline rates ${names} low severity, but that no longer holds (${stale}), so the answer approves nothing; ${again}`);
        return refuse(`the owner answered on the dialog that recommended ${CLAIMS[variant].decision === 'REJECT' ? 'Reject all' : 'Follow-up all'} for ${names}, which rested on Claude's check of those items, but that no longer holds (${stale}), so the answer approves nothing; ${again}`);
      }
    }
    seedBaseline({ ctx, root, pr: prNum, state }); // the `comment --kind triage` that publishes this ruling needs the baseline too
    const ruled = applyOwnerRuling(item, { decision, reason, ownerQuote, ruledAt: new Date().toISOString() });
    saveState(root, updateItems(state, n, [ruled]));
    const deferred = isOwnerDeferral(ruled);
    const next = `run \`pipeline comment --pr ${state.pr ?? pr ?? '<N>'} --kind triage\` now: until the triage comment is re-posted the ruling is only local, and \`pipeline state show\` restores the published state without it unless it overrules a published Claude or forced final, a published final waiting for a human, or a published unimplemented arbiter/judge ACCEPT it defers (then it is kept as local-ahead)${deferred ? `; the deferred fix is NOT in this merge: file its issue now with \`pipeline followups create --round ${n}\` (the review cannot complete until it is filed)` : ''}`;
    return { exitCode: EXIT.OK, output: { ok: true, round: n, id, final: ruled.final, published: false, next } };
  }, pr));
}

// Claude's own ruling (plan 2026-11-05-claude-rulings.md section 10). The rules are all in triage.mjs#claudeRulingRefusal / applyClaudeRuling; this
// checks what only the command can (mode, PR, the text), writes the state under the lock, and says what is left to publish.
// Publication (claude-ruling and second-review both end here), still under the review lock: the compare-and-swap of review-publish.mjs. The local
// result always stands. -> { published: true } when GitHub took it; { published: false, next } when GitHub could not be reached (`next` is the retry);
// { published: false, publishError: 'stale-publication', next } when the PR holds a state this copy neither published nor restored (run state show);
// { published: false, publishError: 'newer-format', next } when the PR's triage comment was written by a newer pipeline (`pipeline update`).
function publishRuling({ ctx, root, pr, state }) {
  try {
    publishTriage({ gh: createGitHub({ cwd: root, env: ctx.env }), root, pr, state });
    return { published: true };
  } catch (err) {
    if (err instanceof Fail && (err.output?.error === 'stale-publication' || err.output?.error === 'newer-format')) {
      const retry = err.output.error === 'newer-format' ? `; after \`pipeline update\`, run \`pipeline comment --pr ${pr} --kind triage\` to publish it (repeating this command is refused: the decision is already recorded)` : '';
      return { published: false, publishError: err.output.error, next: `NOT published: ${err.output.reason}. The decision is saved here only${retry}` };
    }
    if (err instanceof GhError || err instanceof UnavailableError) {
      return { published: false, next: `GitHub could not be reached, so the result is only local: run \`pipeline comment --pr ${pr} --kind triage\` when it is back (until then \`pipeline state show\` keeps a ruling that continues the published state, with a warning, and replaces one the PR has moved on from)` };
    }
    throw err;
  }
}

// Before a decision changes the state: a copy with no baseline whose state equals the published one gets its baseline (review-publish.mjs#establishBaseline), so the
// decision can publish. GitHub being unreachable leaves things as they are (the result is local and publishRuling says how to retry).
function seedBaseline({ ctx, root, pr, state }) {
  try {
    establishBaseline({ gh: createGitHub({ cwd: root, env: ctx.env }), root, pr, state });
  } catch (err) {
    if (!(err instanceof GhError || err instanceof UnavailableError)) throw err;
  }
}

async function claudeRuling(rest, ctx) {
  const { values } = parseCommandArgs(rest, {
    round: { type: 'string' }, id: { type: 'string' }, decision: { type: 'string' }, reason: { type: 'string' }, pr: { type: 'string' }, repo: { type: 'string' },
  }, { allowPositionals: false });
  const n = intOption(values, 'round', { required: true, min: 1 });
  const pr = intOption(values, 'pr', { required: true, min: 1 });
  const id = requireOption(values, 'id');
  const decision = requireOption(values, 'decision');
  if (!DECISIONS.includes(decision)) throw new UsageError(`--decision must be ${DECISIONS.join('|')}`);
  if (values.reason === undefined) throw new UsageError('missing --reason');
  const root = resolveRepo(values, ctx);
  const { config } = await requireConfig(root);
  const refuse = (reason) => ({ exitCode: EXIT.FAILED, output: { ok: false, round: n, id, reason } });
  if (config.owner_approval !== 'chat') {
    return refuse('a Claude ruling is recorded only with owner_approval: chat in pipeline.yml; in label mode the owner clears needs-human by label');
  }
  const reason = values.reason.trim();
  if (reason === '') return refuse('--reason must not be empty: say why');
  if (reason.length > OWNER_TEXT_MAX) return refuse(`--reason is at most ${OWNER_TEXT_MAX} characters`);

  return withStateLock(root, ctx, () => {
    const state = requireState(root);
    if (state.pr !== pr) return refuse(`the review state is for PR #${state.pr}, not #${pr}`);
    const item = findRound(state, n).items.find((i) => i.id === id);
    const why = item === undefined ? `no item ${id} in round ${n}` : claudeRulingRefusal(item, decision);
    if (why) return refuse(why);
    seedBaseline({ ctx, root, pr, state });
    const ruled = applyClaudeRuling(item, { decision, reason, ruledAt: new Date().toISOString() });
    // Format version 2 at least: an older pipeline must not read a state that holds a Claude ruling (state.mjs SUPPORTED_STATE_VERSION); a higher version stays.
    const next = withStateVersion(updateItems(state, n, [ruled]), STATE_VERSION_CLAUDE);
    saveState(root, next);
    return { exitCode: EXIT.OK, output: { ok: true, round: n, id, final: ruled.final, ...publishRuling({ ctx, root, pr, state: next }) } };
  }, pr);
}

// ---- second review (plan section 10.2) -------------------------------------------------------------------------------------------------

const SECOND_REVIEW_EFFORT = 'high';
const REASONING_MAX = OWNER_TEXT_MAX;
const clip = (text, n) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

// Why this item may not be second-reviewed, or null: the library's rules (not implemented, no verdict yet, not a malfunction) plus the CLI's own:
// the item must still be waiting for a human, which is what the second review is for.
function secondReviewCheck(item, id, n) {
  if (item === undefined) return `no item ${id} in round ${n}`;
  const why = secondReviewRefusal(item);
  if (why) return why;
  if (item.final?.needsHuman !== true) return `${id} is not waiting for a human decision (a second review is for an item that needs one)`;
  return null;
}

// What the packet may carry of an item, picked field by field: the finding as raised and the test the CLI itself ran. Never item.judge, item.arbiter,
// item.final or anything Claude wrote.
const packetItem = (i) => ({
  id: i.id, bucket: i.bucket, category: i.category, title: i.title, file: i.file, line: i.line, detail: i.detail,
  ...(typeof i.codexReasoning === 'string' ? { codexReasoning: i.codexReasoning } : {}),
  ...(i.test ? { test: i.test } : {}),
});

// What must be the same when the verdict is recorded as when the question was asked: the head, every asked item's finding text (rulingContentDigest)
// and its final, and no verdict yet (secondReviewCheck again).
const askedSnapshot = (items) => ({ digest: rulingContentDigest(items), finals: JSON.stringify(items.map((i) => [i.id, i.final ?? null])) });

// The next step a refused-model second review gives once its packet is prepared (R2-F1). A reused attempt (handed back, or its tag already in a transcript) may already have run, so
// the proof (--apply) comes FIRST and a new agent only on exit 2 not-found; a fresh one is one agent call and then --apply. Both name the call protocol (see the help text above).
function substituteNextStep({ substitute, pr }) {
  const apply = `\`pipeline triage second-review --apply --pr ${pr} --tag "${substitute.tag}"\``;
  const call = `The call: description = \`${substitute.tag}\`, effort = \`${substitute.effort}\` (the Agent tool's effort parameter), no model argument; prompt = the \`substitute.promptHeader\` text verbatim, then a new line \`Read ${substitute.inputPath} and verify the findings it lists.\``;
  return substitute.reused === true
    ? `run ${apply} FIRST (an agent may already have run under this tag; exit 2 not-found = none did), and only then call ${substitute.agent} once on the prepared packet (${substitute.inputPath}) and run ${apply} again. ${call}`
    : `call ${substitute.agent} once on the prepared packet (${substitute.inputPath}), then ${apply}. ${call}`;
}

// The two structured fields of a scoped answer, as far as they were given (settleSecondReview reads them).
const scopeFields = (e) => ({ ...(e.scope === undefined ? {} : { scope: e.scope }), ...(e.effect === undefined ? {} : { effect: e.effect }) });

function secondReviewNext(verdicts) {
  const forced = verdicts.filter((v) => v.decision === 'ACCEPT').map((v) => v.id);
  const sameOnBase = verdicts.filter((v) => v.answered === 'ACCEPT').map((v) => v.id);
  const dismissed = verdicts.filter((v) => v.decision !== 'ACCEPT' && v.answered === undefined);
  const high = dismissed.filter((v) => v.confidence === 'high').map((v) => v.id);
  const low = dismissed.filter((v) => v.confidence !== 'high').map((v) => v.id);
  return [
    forced.length > 0 ? `${forced.join(', ')}: Codex says ACCEPT, so it is ACCEPT now (Claude cannot loosen it): fix it` : null,
    sameOnBase.length > 0 ? `${sameOnBase.join(', ')}: Codex says it is real but the same on base and only a false refusal, so it is not forced: claude-ruling may now record FOLLOW-UP` : null,
    high.length > 0 ? `${high.join(', ')}: Codex dismisses it at high confidence, so claude-ruling may now dismiss it (the stricter of the two decisions stands)` : null,
    low.length > 0 ? `${low.join(', ')}: Codex dismisses it only below high confidence, so claude-ruling can only ACCEPT it (or the owner's typed ruling decides)` : null,
  ].filter(Boolean).join('; ');
}

// What a second review's verdict adds when a Claude substitute gave it instead of Codex: who, on what evidence, and the proof (substituteInventory reads by / evidence / models).
const substituteVerdictFields = ({ agent, route, proof, transcript }) => ({
  by: agent, evidence: route.evidence, models: proof.models, proof: { transcript, models: proof.models, effort: effortRan(proof) },
  // the refused Codex model (the trusted review.codex_model the evidence was recorded for), distinct from `models` (the substitute's own): the published comment names it (render.mjs)
  ...(route.evidence === 'model' && typeof route.model === 'string' ? { codexModelRefused: route.model } : {}),
});

// The output of a recorded second review, the same for Codex and for a substitute.
// `withheld`: ids whose same-on-base relief was lost because the checkout was not the reviewed one (one second review per item, so it is said, not retried).
function secondReviewOutput({ n, settled, published, publishNext, withheld = [], extra = {} }) {
  const verdicts = settled.map((i) => ({ id: i.id, decision: i.secondReview.decision, ...(i.secondReview.answered === undefined ? {} : { answered: i.secondReview.answered }), confidence: i.secondReview.confidence, reasoning: i.secondReview.reasoning, final: i.final }));
  return {
    exitCode: EXIT.OK,
    output: {
      ok: true, round: n, verdicts, forcedAccept: verdicts.filter((v) => v.decision === 'ACCEPT').map((v) => v.id), ...extra, ...published,
      next: [
        secondReviewNext(verdicts),
        withheld.length > 0 ? `${withheld.join(', ')}: the same-on-base relief was withheld because the checkout was not clean at the round's reviewed head (when asked or when recorded), so the ACCEPT is forced and must be fixed` : null,
        publishNext,
      ].filter(Boolean).join('. '),
    },
  };
}

async function secondReview(rest, ctx) {
  const { values } = parseCommandArgs(rest, {
    round: { type: 'string' }, ids: { type: 'string' }, pr: { type: 'string' }, repo: { type: 'string' },
    apply: { type: 'boolean' }, tag: { type: 'string' }, 'projects-dir': { type: 'string' }, 'max-age-ms': { type: 'string' },
  }, { allowPositionals: false });
  if (values.apply) return secondReviewApply(values, ctx);
  for (const k of ['tag', 'projects-dir', 'max-age-ms']) if (values[k] !== undefined) throw new UsageError(`--${k} goes with --apply`);
  const n = intOption(values, 'round', { required: true, min: 1 });
  const pr = intOption(values, 'pr', { required: true, min: 1 });
  // Sorted once, here: the snapshot, the packet id, the prompt and the file names all use this order, and `--apply` rebuilds the items from the sorted ids the route stores (R1-B4).
  const ids = [...new Set(requireOption(values, 'ids').split(/[\s,]+/).filter(Boolean))].sort();
  if (ids.length === 0) throw new UsageError('--ids must name at least one item');
  const root = resolveRepo(values, ctx);
  const { config, path: configPath } = await requireConfig(root);
  const refuse = (reason, extra = {}) => ({ exitCode: EXIT.FAILED, output: { ok: false, round: n, reason, ...extra } });
  if (config.owner_approval !== 'chat') {
    return refuse('a second review is run only with owner_approval: chat in pipeline.yml; in label mode the owner clears needs-human by label');
  }
  const o = { cwd: root };
  // #1815: the relief takes "same on base" from what the second reviewer read, so it counts only when that is the reviewed content: a clean checkout at the round's reviewed head, when the question
  // is asked AND when the verdict is recorded. Otherwise (a git failure too) the verdict is recorded without `scope` / `effect`: an ACCEPT is forced. Nothing else about the second review changes.
  const atReviewedHead = (round) => {
    try {
      return typeof round.toHead === 'string' && isClean(o, round.toHead);
    } catch {
      return false;
    }
  };
  refreshTrustedDefault(root, config); // the trusted model is read at the fork point from origin/<the remote's default branch>: best effort, a failed fetch keeps the cached ref
  const sub = routeConfigFor(root, config); // the stricter of the working tree's and the trusted base config's review.substitute
  const model = sub.codexModel; // the trusted model (the base config's, else the built-in default), never the working tree's (#389)
  const dflt = hashBranch(root, config); // the trusted default branch, named in the notes and messages below, never the working-tree value a PR can edit
  const modelNote = modelNoteFor({ config, configPath, trustedModel: model, codexModelFrom: sub.codexModelFrom, defaultBranch: dflt }); // #445: the working tree names another model than the one that runs

  // Check under the lock; the packet is built from the state and git right here.
  const asked = await withStateLock(root, ctx, () => {
    const state = requireState(root);
    if (state.pr !== pr) return refuse(`the review state is for PR #${state.pr}, not #${pr}`);
    const round = findRound(state, n);
    const items = [];
    for (const id of ids) {
      const item = round.items.find((i) => i.id === id);
      const why = secondReviewCheck(item, id, n);
      if (why) return refuse(why);
      items.push(item);
    }
    const maxRisk = maxRiskOf(state);
    return {
      head: headSha(o), repo: state.repo, risk: state.risk, maxRisk, agent: secondReviewAgentFor(state, round), items: items.map(packetItem), snapshot: askedSnapshot(items),
      fableRound: round.fableRequired === true && round.baseOnly !== true, trustedConfigSha: round.trustedConfigSha, forkPoint: round.forkPoint, askedReviewed: atReviewedHead(round),
    };
  }, pr);
  if (asked.exitCode !== undefined) return asked;

  const gh = createGitHub({ cwd: root, env: ctx.env });
  let title;
  try {
    title = gh.prView(pr, ['title']).title;
  } catch (err) {
    if (err instanceof GhError) throw new Fail(EXIT.UNAVAILABLE, { ok: false, unavailable: true, reason: 'github', message: err.message });
    throw err;
  }
  // review.regression_only_paths of the round's pinned TRUSTED config (a Fable-lane round only), for the files the findings name: the second reviewer is told to say "same on base" or "regression"
  // in its reasoning and in two fields, `scope` and `effect` (its decision is unchanged). Anything unreadable: no section, the packet is byte-identical.
  // review.display_only comes from the same config and lane; it is text only (no new answer field), so the substitute's packet carries it too.
  let regressionOnly = null;
  let displayOnly = [];
  if (asked.fableRound && typeof asked.trustedConfigSha === 'string') {
    try {
      const read = baseConfigAt(asked.trustedConfigSha, root);
      const files = asked.items.filter((i) => typeof i.file === 'string' && i.file !== '').map((i) => ({ path: i.file }));
      if (read.ok) displayOnly = displayOnlyFor(files, read.config);
      const globs = read.ok && typeof asked.forkPoint === 'string' ? regressionOnlyFor(files, read.config) : [];
      if (globs.length > 0) regressionOnly = { globs, forkPoint: asked.forkPoint };
    } catch { /* no section */ }
  }
  const packet = { pr, title, risk: asked.risk, head: asked.head, items: asked.items, displayOnly };
  const prompt = buildSecondReviewPrompt({ ...packet, regressionOnly });
  const promptBytes = Buffer.from(prompt, 'utf8');
  const inputDigest = createHash('sha256').update(promptBytes).digest('hex');
  const dir = ensureRoundDir(root, n);
  const outPath = path.join(dir, `second-review-${ids[0]}.json`);
  let args;
  try {
    args = buildCodexArgs({ cwd: root, model, effort: SECOND_REVIEW_EFFORT, schemaPath: regressionOnly === null ? SECOND_REVIEW_SCHEMA_PATH : SECOND_REVIEW_SCOPED_SCHEMA_PATH, outPath });
  } catch (err) {
    throw new UsageError(`${err.message}; the model comes from review.codex_model of the pipeline.yml at ${dflt}'s fork point: fix it on ${dflt}, then bring that fix into this branch`);
  }

  // The attempt (route-2nd-<packetId8>.json, the lifecycle of route.json): pending before Codex runs, so evidence of an earlier attempt for this packet is gone; the final evidence
  // is written by compare-and-swap under the lock, and only while the record still holds this attempt (else exit 2 `superseded`, nothing written).
  const packetId = packetIdOf({ ids, head: asked.head, findings: asked.snapshot.digest, finals: asked.snapshot.finals });
  const routeFile = routeFileFor(packetId);
  const attempt = await startAttempt({
    root, pr, ctx, round: n, head: asked.head, risk: asked.maxRisk, agent: asked.agent, file: routeFile,
    extra: { kind: 'second-review', ids, packetId, findingsDigest: asked.snapshot.digest, finalsSha256: sha256(asked.snapshot.finals) },
  });
  const failAttempt = (final) => finishAttempt({ root, pr, ctx, round: n, attempt, final, files: [], file: routeFile });
  // The repository's slug for the machine-wide Codex record (best effort: null when GitHub cannot say), as codex-review does.
  const repoSlug = () => {
    try {
      return gh.repo().slug;
    } catch {
      return null;
    }
  };

  // Codex runs WITHOUT the lock (it can take minutes). The prompt is kept before it starts, so a crashed run still leaves what it was asked.
  writeFileAtomic(path.join(dir, `second-review-${ids[0]}.md`), promptBytes);
  const ran = await execCodex({ root, env: ctx.env, args, promptBytes, outPath, requestedModel: model });
  // The weekly Codex figure (codex-usage.mjs): one ledger line per real run; a ledger that cannot be written is only a warning.
  const logged = recordCodexRun({
    kind: 'second-review', repo: asked.repo || repoSlug(), pr, round: n, effort: SECOND_REVIEW_EFFORT, model, ok: ran.ok,
  }, { env: ctx.env, ...(ctx.home ? { home: ctx.home } : {}) });
  const usageWarnings = logged.ok ? [] : [logged.warning];
  if (!ran.ok) {
    const verdict = substituteEligibility({
      reason: ran.reason, timedOut: ran.timedOut === true, quota: ran.quota, modelStop: ran.modelStop, mode: sub.mode, modeOffFrom: sub.modeOffFrom, minWaitMinutes: sub.minWaitMinutes, agent: asked.agent,
    });
    const quotaStop = ran.reason === 'quota' && ran.quota?.eligible === true;
    // A refused model (cp #431), proven by the session log and a confirmation run: the evidence names the TRUSTED model string, never one from the provider's message.
    const modelStopProven = ran.reason === 'model' && ran.modelStop?.eligible === true;
    await failAttempt(modelStopProven
      ? {
        evidence: 'model', outcome: 'failed', reason: 'model', model, provider: ran.modelStop.provider,
        errorEvent: { type: 'turn.failed', message: ran.modelStop.message }, threadId: ran.modelStop.threadId ?? null, promptSha256: inputDigest, proof: ran.modelStop.proof, confirm: ran.modelStop.confirm,
      }
      : quotaStop
      ? {
        evidence: 'quota', outcome: 'failed', reason: 'quota', resetAt: ran.quota.resetAt, resetText: ran.quota.resetText,
        errorEvent: { type: 'turn.failed', message: ran.quota.message }, threadId: ran.quota.threadId ?? null, promptSha256: inputDigest, proof: ran.quota.proof,
      }
      : { evidence: 'none', outcome: 'failed', reason: ran.reason, ...(ran.timedOut ? { timedOut: true } : {}), ...(ran.detail === undefined ? {} : { detail: ran.detail }) });
    // The PR now waits for Codex, like a first review that hit the quota (best effort: a failure is a warning).
    const warnings = quotaStop
      ? await noteQuotaStop({ at: new Date(), resetAt: ran.quota.resetAt, resetText: ran.quota.resetText, repo: repoSlug(), pr, round: n, worktree: root, env: ctx.env })
      : [];
    // A real quota stop: the same blind packet, for the risk's substitute agent (opened under the lock: the attempts file is shared by later runs).
    let substitute = verdict;
    if (verdict.eligible) {
      const prepared = await withStateLock(root, ctx, () => prepareSecondAttempt({
        // (no Regression-only bar: the substitute cannot read the merge base, so it is asked for no comparison and its route never gets that relief, #1815)
        root, round: n, packetId, ids, agent: asked.agent, prompt: buildSecondReviewPrompt(packet), head: asked.head, minWaitMinutes: sub.minWaitMinutes, env: ctx.env ?? process.env,
        ...(modelStopProven ? { evidence: 'model', model } : { evidence: 'quota', resetText: ran.quota.resetText, resetAt: ran.quota.resetAt }),
      }), pr);
      substitute = prepared.ok
        ? { ...verdict, packetId, attempt: prepared.k, tag: prepared.tag, promptHeader: prepared.header, inputPath: prepared.inputPath, digest: prepared.digest, reused: prepared.reused, effort: proofEfforts(asked.agent, 'second')[0] }
        : { ...verdict, eligible: false, why: prepared.why, ...(prepared.packet === undefined ? {} : { packet: prepared.packet }), ...(prepared.waitUntil === undefined ? {} : { waitUntil: prepared.waitUntil }), ...(prepared.detail ?? {}) };
    }
    // The facts of the run are forwarded as codex-review does (a timeout was retried once; a quota stop carries its proof and reset time).
    throw new Fail(EXIT.UNAVAILABLE, {
      ok: false, unavailable: true, reason: ran.reason, code: ran.code, timedOut: ran.timedOut, detail: ran.detail,
      ...(ran.retried ? { retried: ran.retried } : {}),
      ...(modelNote === undefined ? {} : { modelNote }),
      ...(ran.reason === 'quota' && ran.quota ? { quota: { proof: ran.quota.proof, resetAt: ran.quota.resetAt, resetText: ran.quota.resetText } } : {}),
      ...(ran.reason === 'model' ? { modelStop: { proven: modelStopProven, proof: ran.modelStop?.proof ?? null, model, ...(ran.modelStop?.unproven ? { unproven: ran.modelStop.unproven } : {}) }, message: modelRefusalMessage({ model, verdict: substitute, defaultBranch: dflt, next: substituteNextStep({ substitute, pr }) }) } : {}),
      substitute,
      ...(warnings.length + usageWarnings.length > 0 ? { warnings: [...warnings, ...usageWarnings] } : {}),
    });
  }
  // From here on a bad answer stores nothing, so the call can simply be run again.
  let answer;
  try {
    answer = readCodexAnswer(outPath, ran.startedAt);
  } catch (err) {
    await failAttempt({ evidence: 'none', outcome: 'failed', reason: 'malformed', detail: err.message });
    return refuse(`no usable Codex answer: ${err.message}; nothing was recorded, run second-review again`);
  }
  const checked = validateSecondReview(answer, ids, { scoped: regressionOnly !== null });
  if (!checked.ok) {
    await failAttempt({ evidence: 'none', outcome: 'failed', reason: 'malformed', detail: checked.errors.join('; ') });
    return refuse(`the Codex answer is not one valid verdict per item: ${checked.errors.join('; ')}; nothing was recorded, run second-review again`, { errors: checked.errors });
  }

  const recorded = await withStateLock(root, ctx, async () => {
    const state = requireState(root);
    if (state.pr !== pr) return refuse(`the review state is for PR #${state.pr}, not #${pr}`);
    if (headSha(o) !== asked.head) return refuse('HEAD moved while Codex was reviewing; nothing was recorded, run second-review again');
    const round = findRound(state, n);
    const items = [];
    for (const id of ids) {
      const item = round.items.find((i) => i.id === id);
      const why = secondReviewCheck(item, id, n);
      if (why) return refuse(`${why} (it changed while Codex was reviewing); nothing was recorded`);
      items.push(item);
    }
    const now = askedSnapshot(items);
    if (now.digest !== asked.snapshot.digest) return refuse('a finding changed while Codex was reviewing; nothing was recorded, run second-review again');
    if (now.finals !== asked.snapshot.finals) return refuse('an item\'s final changed while Codex was reviewing; nothing was recorded, run second-review again');
    // Still this attempt (a newer one for the same packet replaced it: exit 2, nothing written)? The compare and the final write hold the route lock together (review, then route; R1-B2).
    const withheld = [];
    const { saved, settled } = await withRouteLock(root, pr, ctx, () => {
      const pending = assertCurrentAttempt(root, n, attempt.attemptId, routeFile);
      seedBaseline({ ctx, root, pr, state });
      const ranAt = new Date().toISOString();
      const byId = new Map(answer.items.map((e) => [e.id, e]));
      const readReviewed = asked.head === round.toHead && asked.askedReviewed && atReviewedHead(round); // (asked.head: the commit the prompt pinned, so the comparison was about the reviewed one whatever HEAD did meanwhile)
      const settled = items.map((item) => {
        const e = byId.get(item.id);
        const settle = (scope) => settleSecondReview(item, { decision: e.decision, confidence: e.confidence, reasoning: clip(e.reasoning.trim(), REASONING_MAX), ...scope, model, effort: SECOND_REVIEW_EFFORT, inputDigest, ranAt });
        const relieved = settle(scopeFields(e));
        if (readReviewed) return relieved;
        if (relieved.secondReview.answered === 'ACCEPT') withheld.push(item.id);
        return settle({});
      });
      // Format version 2 at least: an older pipeline must not read a state that holds a second-review verdict (state.mjs SUPPORTED_STATE_VERSION); a higher version stays.
      const saved = withStateVersion(updateItems(state, n, settled), STATE_VERSION_CLAUDE);
      saveState(root, saved);
      writeFinalRoute(root, n, pending, { evidence: 'none', outcome: 'recorded' }, Date.now(), routeFile);
      return { saved, settled };
    });
    const { next: publishNext, ...published } = publishRuling({ ctx, root, pr, state: saved });
    return secondReviewOutput({ n, settled, published, publishNext, withheld, ...(modelNote === undefined ? {} : { extra: { modelNote } }) });
  }, pr);
  // Codex answered: the PR is no longer waiting for it and its last outage is over (best effort, as after a first review).
  if (recorded.exitCode !== EXIT.OK) return recorded;
  const warnings = [...(await noteCodexAnswered({ pr, repo: repoSlug, env: ctx.env })), ...usageWarnings];
  return warnings.length === 0 ? recorded : { ...recorded, output: { ...recorded.output, warnings } };
}

// `triage second-review --apply --tag TAG`: the substitute's answer to a second review Codex could not give. The proof is `substitute apply`'s (lib/substitute-proof.mjs); the
// question is the one `second-review` asked (route-2nd-<packetId8>.json + the packet on disk), and the state must still be the one it was asked about.
async function secondReviewApply(values, ctx) {
  const pr = intOption(values, 'pr', { required: true, min: 1 });
  const tag = requireOption(values, 'tag');
  refuseTestOnlyFlags(values, ctx.env);
  for (const k of ['round', 'ids']) if (values[k] !== undefined) throw new UsageError(`--${k} is not used with --apply: the tag names the round and the packet`);
  if (values['projects-dir'] === '') throw new UsageError('--projects-dir must not be empty');
  const maxAgeMs = intOption(values, 'max-age-ms', { min: 0 });
  const root = resolveRepo(values, ctx);
  const { config } = await requireConfig(root);
  const fail = (code, error, message, extra = {}) => new Fail(code, { ok: false, error, message, ...extra });
  const m = TAG_RE.exec(tag);
  if (m === null) throw fail(EXIT.USAGE, 'bad-tag', `--tag ${JSON.stringify(tag)} is not a second-review tag (pipeline-substitute-2nd R<R> <packetId8>)`);
  const n = Number(m[1]);
  const id8 = m[2];
  if (config.owner_approval !== 'chat') throw fail(EXIT.FAILED, 'label-mode', 'a second review is run only with owner_approval: chat in pipeline.yml');
  refreshTrustedDefault(root, config);
  const gates = routeConfigFor(root, config);
  if (gates.mode === 'off') throw fail(EXIT.FAILED, 'mode-off', `review.substitute.mode is off: no substitute reviewer (${gates.modeOffFrom})`, { modeOffFrom: gates.modeOffFrom });
  const env = ctx.env ?? process.env;
  const o = { cwd: root };

  return withStateLock(root, ctx, async () => {
    const file = `route-2nd-${id8}.json`;
    const route = readRoute(root, n, file);
    if (route === null) throw fail(EXIT.FAILED, 'no-route', `round ${n} has no .review/round-${n}/${file}: run \`pipeline triage second-review\` for these items first`);
    if (route.kind !== 'second-review' || route.round !== n || typeof route.packetId !== 'string' || !route.packetId.startsWith(id8) || !Array.isArray(route.ids)) {
      throw fail(EXIT.FAILED, 'route-mismatch', `${file} does not describe a second review of round ${n}`);
    }
    if (!SECOND_EVIDENCE_KINDS.includes(route.evidence)) {
      throw fail(EXIT.FAILED, 'no-evidence', `${file} holds evidence ${JSON.stringify(route.evidence ?? null)}, not quota | model | budget | governor: Codex was not refused (or is still being asked): run \`pipeline triage second-review\` again`, { evidence: route.evidence ?? null });
    }
    // A refused model is evidence about the trusted review.codex_model it was recorded for: when the fork point has moved on (the owner fixed it, or changed it again) it says nothing about the model now trusted (R3-2).
    if (route.evidence === 'model' && route.model !== gates.codexModel) {
      throw fail(EXIT.FAILED, 'route-mismatch', `the trusted Codex model is now ${gates.codexModel}, not the refused ${route.model}: run \`pipeline triage second-review\` again`);
    }
    const record = readSecondAttempts(root, n, route.packetId);
    const open = record.attempts.find((a) => a.status === 'prepared');
    if (open === undefined) throw fail(EXIT.USAGE, 'no-prepare', `second review ${id8} has no open substitute attempt: run \`pipeline triage second-review\` again`);
    if (tag !== open.tag) throw fail(EXIT.USAGE, 'tag-mismatch', `--tag ${JSON.stringify(tag)} is not the open attempt's tag ${JSON.stringify(open.tag)} (an attempt recorded invalid cannot be proven again)`);
    if (headSha(o) !== route.head) throw headMoved();

    // The locked snapshot checks of the Codex path, against the state as it is NOW: a changed final, finding, head or an item that has a second review by now refuses.
    const state = requireState(root);
    if (state.pr !== pr) throw fail(EXIT.FAILED, 'state-pr-mismatch', `the review state is for PR #${state.pr}, not #${pr}.${setAsideRemedy(state.pr)}`);
    const round = findRound(state, n);
    const items = [];
    for (const id of route.ids) {
      const item = round.items.find((i) => i.id === id);
      const why = secondReviewCheck(item, id, n);
      if (why) throw fail(EXIT.FAILED, 'item-changed', `${why} (it changed since the second review was asked); nothing was recorded`);
      items.push(item);
    }
    const now = askedSnapshot(items);
    if (now.digest !== route.findingsDigest) throw fail(EXIT.FAILED, 'finding-changed', 'a finding changed since the second review was asked; nothing was recorded, run second-review again');
    if (sha256(now.finals) !== route.finalsSha256) throw fail(EXIT.FAILED, 'final-changed', 'an item\'s final changed since the second review was asked; nothing was recorded, run second-review again');
    if (packetIdOf({ ids: route.ids, head: route.head, findings: now.digest, finals: now.finals }) !== route.packetId) throw fail(EXIT.FAILED, 'route-mismatch', `${file} does not match the review state`);
    const agent = secondReviewAgentFor(state, round);
    if (route.agent !== agent) throw fail(EXIT.FAILED, 'agent-changed', `${file} names ${route.agent} but the PR's highest risk needs ${agent}: run \`pipeline triage second-review\` again`);

    const errors = [];
    if (agent !== open.agent) errors.push(`the open attempt was prepared for ${open.agent} but the PR needs ${agent}`);
    const inputPath = inputPathOf(root, n, route.packetId);
    errors.push(...checkSecondInputOnDisk(inputPath, open));
    const proven = proveSubstituteRun({
      tag, projectsDir: values['projects-dir'], maxAgeMs, agent: open.agent, use: 'second', errors, env, expectedPrompt: firstPromptFor(n, open.digest, inputPath), requiredReads: [inputPath],
    });
    if (proven === null) throw fail(EXIT.USAGE, 'not-found', `no recent subagent transcript tagged ${JSON.stringify(tag)}`);
    const { found, proof, claudeCodeVersions } = proven;

    // The answer is the SECOND-REVIEW schema (items: one verdict per id): a findings-shaped answer fails here.
    let answer = null;
    try {
      const json = extractJsonBlock(proof.finalAssistantText);
      const checked = validateSecondReview(json, route.ids);
      if (checked.ok) answer = json;
      else errors.push(...checked.errors.map((e) => `second review: ${e}`));
    } catch {
      errors.push('second review: no JSON found in the substitute\'s final message');
    }

    const baseOk = errors.length === 0 && answer !== null;
    const settleAttempt = (status, extra = {}) => {
      const entry = { ...open, status, endedAt: new Date().toISOString(), ...extra };
      saveSecondAttempts(root, n, { ...record, attempts: record.attempts.map((a) => (a.k === open.k ? entry : a)) });
    };
    const publish = async (judged) => {
      const proofOk = errors.length === 0 && answer !== null;
      writeJson(path.join(roundDir(root, n), `second-review-proof-${id8}.json`), {
        ok: proofOk, transcript: found.jsonlPath, models: proof.models, efforts: proof.efforts, stopReasonMissing: proof.stopReasonMissing, finalVia: proof.finalVia,
        claudeCodeVersions, errors, tag, round: n, attempt: open.k, agent: open.agent,
      });
      if (!proofOk) {
        const floorOnly = baseOk && judged.applies === true && judged.restartRequired === true && judged.unparseable?.length === 0 && judged.unreadable !== true;
        settleAttempt('invalid', { reason: errors[0] ?? 'unproven', ...(floorOnly ? { restartRequired: true } : {}) });
        const counted = countedSecondInvalid({ attempts: record.attempts.map((a) => (a.k === open.k ? { ...a, status: 'invalid', ...(floorOnly ? { restartRequired: true } : {}) } : a)) });
        return {
          exitCode: EXIT.FAILED,
          output: { ok: false, round: n, tag, attempt: open.k, transcript: found.jsonlPath, errors, ...floorOutput(judged), retry: counted >= MAX_INVALID_SECOND_ATTEMPTS ? 'park' : 'second-review' },
        };
      }
      // The compare and the final write of route.json hold the route lock together (review, then route; R1-B2).
      const { saved, settled } = await withRouteLock(root, pr, ctx, () => {
        // Still this evidence (a newer Codex attempt for the packet replaced the record: nothing is written; resetAt is NOT judged here, as for a first review).
        const current = readRoute(root, n, file);
        if (current === null || current.attemptId !== route.attemptId || current.evidence !== route.evidence || current.packetId !== route.packetId || current.head !== route.head) throw superseded();
        seedBaseline({ ctx, root, pr, state });
        const ranAt = new Date().toISOString();
        const byId = new Map(answer.items.map((e) => [e.id, e]));
        const fields = substituteVerdictFields({ agent: open.agent, route, proof, transcript: found.jsonlPath });
        const settled = items.map((item) => {
          const e = byId.get(item.id);
          return settleSecondReview(item, {
            decision: e.decision, confidence: e.confidence, reasoning: clip(e.reasoning.trim(), REASONING_MAX), model: Object.keys(proof.models ?? {}).join(', '),
            effort: effortRan(proof), inputDigest: open.digest, ranAt, ...fields,
          });
        });
        // Version 4: an older pipeline must not read a substitute second review (state.mjs#stateVersionFor).
        const saved = withStateVersion(updateItems(state, n, settled), STATE_VERSION_SUBSTITUTE);
        saveState(root, saved);
        writeFinalRoute(root, n, current, { evidence: 'none', outcome: 'recorded', via: 'substitute', substituteEvidence: route.evidence }, Date.now(), file);
        return { saved, settled };
      });
      settleAttempt('applied');
      const { next: publishNext, ...published } = publishRuling({ ctx, root, pr, state: saved });
      return secondReviewOutput({ n, settled, published, publishNext, extra: { tag, attempt: open.k, transcript: found.jsonlPath, agent: open.agent, evidence: route.evidence, ...floorOutput(judged) } });
    };
    const failFloor = (code, message, advice, extra = {}) => {
      throw new Fail(EXIT.FAILED, { ok: false, error: code, message, advice, ...extra });
    };
    return judgeAndPublish({ command: 'triage second-review --apply', proof, claudeCodeVersions, env, errors, baseOk, transcript: found.jsonlPath, projectsDirGiven: values['projects-dir'] !== undefined, publish, failFloor });
  }, pr);
}

// #110: the digest of the findings the owner is asked about, for the items of the current review state (case-insensitive ids), or null when
// any is missing. owner-ruling hands it to ownerRuled, which calls it with the recorded request's FULL id list.
function itemsFor(state, ids) {
  const all = (state.rounds ?? []).flatMap((r) => r.items ?? []);
  const found = ids.map((id) => all.find((i) => String(i.id).toUpperCase() === String(id).toUpperCase()));
  return found.every(Boolean) ? found : null;
}
// Why (#472): an owner click on the ruling dialog that is waiting, refused or declined is said in the "no owner ruling is recorded" refusal, so the agent does not ask again for a click that is only
// waiting to be verified. '' when there is nothing to say; never throws.
const clickNotesText = (repo, pr) => {
  const notes = clickNotes({ repo, prs: [pr], kinds: ['ruling'] });
  return notes.length > 0 ? `; ${notes.join('; ')}` : '';
};
const contentOfState = (state) => (ids) => {
  const items = itemsFor(state, ids);
  return items ? rulingContentDigest(items) : null;
};

// One item's row in the ruling question (unverified text: the hook reads only the last line and the one recommendation row). The waiting cause is fixed text (needsHumanCause is one of a fixed list), never
// final.reason (a test-security wait carries test output, which could pose as a second-review verdict in a dialog that may recommend Reject); bucket, category and a second review's verdict show only a known value.
// The rest goes through oneLine: a newline in a stored field would break the question's line structure.
// `titleMax` (#1936, a question over the limit): the title cut to that length and the file left out.
const known = (list, x, fallback) => (list.includes(x) ? x : fallback);
function summaryRow(i, titleMax = null) {
  const waits = i.final?.needsHuman === true ? ` · waits: ${needsHumanCause(i)}` : '';
  // (#1815: an ACCEPT counted as a deferral says so: a plain FOLLOW-UP would contradict the dialog's "the second review said ACCEPT" warning)
  const said = (sr) => (sr.answered === 'ACCEPT' ? 'ACCEPT, same on base, counted as FOLLOW-UP' : known(DECISIONS, sr.decision, 'unknown'));
  const second = i.secondReview !== null && typeof i.secondReview === 'object' ? ` · second review: ${said(i.secondReview)} (${known(CONFIDENCES, i.secondReview.confidence, 'unknown')})` : '';
  const title = titleMax === null ? oneLine(i.title) : cutAtWord(oneLine(i.title), titleMax);
  const file = i.file && titleMax === null ? ` · ${oneLine(i.file)}${i.line ? `:${i.line}` : ''}` : '';
  return `${i.id} · ${known(BUCKETS, i.bucket, 'other')} · ${known(CATEGORIES, i.category, 'other')} · ${title}${file}${isDeferrableAccept(i) || isOwnerDeferral(i) ? ` · ${deferNote(i, { id: false })}` : ''}${waits}${second}`;
}
const TITLE_MAX = 120; // what oneLine keeps of a stored field
const TITLE_MIN = 20; // a title cut shorter than this says nothing
const oneLine = (x) => String(shownText(x) ?? '').replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX);
// #1936: the ruling dialog `build(itemRows)` makes, with full rows when that fits under ASK_TEXT_MAX; else with the longest titles that do; undefined when even the shortest do not (no ask then: a question
// that named no item would let a click rule on findings nobody was shown, since the click binds the last line alone). The forced, recommendation and last lines are always whole.
function fitRulingAsk(build, items) {
  const fits = (parts) => parts === null || questionLength(parts) <= ASK_TEXT_MAX;
  const full = build(items.map((i) => summaryRow(i)));
  if (fits(full)) return full;
  for (let max = TITLE_MAX; max >= TITLE_MIN; max--) {
    const parts = build(items.map((i) => summaryRow(i, max)));
    if (fits(parts)) return parts;
  }
  return undefined;
}
const deferNote = (item, { id = true } = {}) => `${id ? `${item.id}: ` : ''}ACCEPTED by ${item.final?.ownerDeferral?.accepted ?? item.final?.by}, NOT fixed; follow-up = defer the fix to an issue; only when it is not a regression vs the default branch`;

// Why the controller's recommendation may not be shown, or null (cp #771, #944). `code` is the RULING_WHY code. Only minor-later judges severity, so only it reads the reviewed diff and the trusted base config
// (a PR must not shrink its own sensitive-path list; a diff or config that cannot be read refuses it): an unreadable diff never refuses an accept or a reject. fix-separately judges severity (#956) only
// for an open deferrable ACCEPT (it must be low), so only then does it read the diff too; items waiting for a human are not judged.
// cp #1453: -> { kind: 'warn' | 'unrecordable', cause, reason } or null (lib/triage.mjs#rulingRecommendationVerdict). An unreadable diff or config is an opinion refusal (cause severity-unknown): the pick is shown with its warning.
function recommendationVerdict({ root, config, state, items, recommend, code }) {
  const decision = recommend === 'accept' ? 'ACCEPT' : recommend === 'reject' ? 'REJECT' : 'FOLLOW-UP';
  const judgesSeverity = decision === 'FOLLOW-UP' && (code === 'minor-later' || (code === 'fix-separately' && Array.isArray(items) && items.some(isDeferrableAccept)));
  if (!judgesSeverity) return rulingRecommendationVerdict(items, decision, {}, code);
  // a batch holding an item no click could rule is judged without the diff first (it needs none): no pick for it, whatever the diff says
  const settled = rulingRecommendationVerdict(items, decision, {}, code);
  if (settled?.kind === 'unrecordable' && settled.cause !== 'multiple-causes') return settled; // (multiple-causes: the unread diff may be what adds one of the causes, so it is judged again below)
  // R1-F1: the one warning row names ONE cause. An unreadable diff or config is judged by the same scan (ctx.unreadable): it adds severity-unknown to the causes the batch already has, so two or more distinct
  // causes still give no pick, and only a batch with no other cause gets the single severity-unknown warning.
  const diff = reviewedDiff(root, config, state);
  if (diff.files === null) return rulingRecommendationVerdict(items, decision, { unreadable: `the reviewed diff could not be read (${diff.problem}), so no item can be judged low severity` }, code);
  const trusted = trustedBaseConfig(root, config);
  if (trusted.problem) return rulingRecommendationVerdict(items, decision, { unreadable: `severity could not be judged: the trusted base config is unreadable (${asciiLine(trusted.problem, 160)})` }, code);
  return rulingRecommendationVerdict(items, decision, { state, config, files: diff.files, baseConfig: trusted.config }, code);
}
const recommendationRefusal = (args) => recommendationVerdict(args)?.reason ?? null;

// The line that ends the reply asking the owner to rule: the CLI writes it, so the agent cannot state a digest of its own choosing.
async function rulingRequest(rest, ctx) {
  const { values } = parseCommandArgs(rest, { pr: { type: 'string' }, ids: { type: 'string' }, repo: { type: 'string' }, ask: { type: 'boolean' }, recommend: { type: 'string' }, why: { type: 'string' } }, { allowPositionals: false });
  const pr = intOption(values, 'pr', { required: true, min: 1 });
  const ids = [...new Set(requireOption(values, 'ids').split(/[\s,]+/).filter(Boolean).map((id) => id.toUpperCase()))]; // (R1-B1 and r1-b1 are one item)
  if (ids.length === 0) throw new UsageError('--ids must name at least one item');
  // cp #771, #944: the controller's recommendation. Both flags or neither; the code must be one the table has for THAT decision (its text is worded by installed code, never the controller's prose).
  if ((values.recommend === undefined) !== (values.why === undefined)) throw new UsageError('--recommend and --why go together');
  if (values.recommend !== undefined) {
    if (!Object.hasOwn(RULING_WHY, values.recommend)) throw new UsageError(`--recommend must be ${Object.keys(RULING_WHY).join('|')}`);
    if (!Object.hasOwn(RULING_WHY[values.recommend], values.why)) throw new UsageError(`--why for --recommend ${values.recommend} must be ${Object.keys(RULING_WHY[values.recommend]).join('|')}`);
  }
  const root = resolveRepo(values, ctx);
  const config = values.ask === true || values.recommend !== undefined ? (await requireConfig(root)).config : null;
  const refuse = (reason) => ({ exitCode: EXIT.FAILED, output: { ok: false, reason } });
  const gh = createGitHub({ cwd: root, env: ctx.env });
  return guardGh(() => withStateLock(root, ctx, () => {
    const state = requireState(root);
    if (state.pr !== pr) return refuse(`the review state is for PR #${state.pr}, not #${pr}`);
    const items = itemsFor(state, ids);
    if (items === null) {
      const missing = ids.filter((id) => itemsFor(state, [id]) === null);
      return refuse(`no item ${missing.join(', ')} in the review state`);
    }
    // cp #708: an id no decision could be recorded for (owner-ruling would refuse ACCEPT, FOLLOW-UP and REJECT alike: settled, or implemented) is not offered to the owner.
    const unaskable = items.flatMap((i) => {
      const round = (state.rounds ?? []).find((r) => (r.items ?? []).includes(i))?.n ?? null;
      const refusals = ['ACCEPT', 'FOLLOW-UP', 'REJECT'].map((d) => ownerRulingRefusal(i, i.id, round, d));
      return refusals.every((x) => x !== null) ? [{ id: i.id, why: refusals[0] }] : [];
    });
    if (unaskable.length > 0) {
      const askable = items.map((i) => i.id).filter((id) => !unaskable.some((u) => u.id === id));
      const next = askable.length > 0 ? `ask again with only the askable ids: ${askable.join(',')}` : 'nothing in this request needs a ruling';
      return { exitCode: EXIT.FAILED, output: { ok: false, reason: `no owner ruling can be recorded for ${unaskable.map((u) => `${u.id} (${u.why})`).join('; ')}; ${next}`, unaskable, askable } };
    }
    const { slug, host } = gh.repo();
    if (host !== 'github.com') return refuse(`gh resolves this repository on ${host ?? 'an unknown host'}, not github.com, and the owner's recorded ruling names a repository on github.com`);
    const line = `⚖️ Owner ruling needed #${pr}: ${items.map((i) => i.id).join(', ')} · content ${rulingContentDigest(items)} · repo ${slug}`;
    // F1: an item that is an ACCEPT (not fixed) is said so, in the CLI's own words, so the owner knows "follow-up" defers an accepted fix (the closing line keeps its fixed shape: the owner-go hook parses it).
    const notes = items.filter((i) => isDeferrableAccept(i) || isOwnerDeferral(i)).map((i) => deferNote(i));
    // May the recommendation be shown? cp #1453: an unrecordable refusal => the neutral legacy dialog and the reason, never a retry (exit 0); an opinion refusal (the second review says ACCEPT, not low severity ...)
    // still shows Claude's pick, labelled "(Claude's pick)" with the fixed warning of its cause (the warned v3 dialog).
    const verdict = values.recommend === undefined ? null : recommendationVerdict({ root, config, state, items, recommend: values.recommend, code: values.why });
    const refusedRaw = verdict?.reason ?? null;
    // minor-later claims "the pipeline rates it low": when that is what refused it, name the code that makes no such claim, but only when fix-separately would itself be shown for the whole batch (#956: a serious open accepted fix, a contrary second review or a contradicted scope refuse it too, so the neutral dialog is the way; an item waiting on a malfunction is re-run, not asked, so it is judged from the batch itself (the probe stops at the first refused item and may not reach it) and the advice is the re-run, never the neutral dialog).
    // R2-F1: only a warned (single-cause) verdict: a multiple-causes refusal also contains the severity text but gives the neutral dialog, which shows no warning
    const severityRefused = refusedRaw !== null && verdict?.kind === 'warn' && values.why === 'minor-later' && / is not low severity \(/.test(refusedRaw);
    // R1-B3: a minor-later batch holding a malfunction wait is refused as unrecordable BEFORE severity is judged: it gets the same re-run advice, without the severity text
    const malfunctionFirst = values.why === 'minor-later' && verdict?.cause === 'malfunction';
    const malfunctions = severityRefused || malfunctionFirst ? items.filter((i) => i.final?.needsHuman === true && MALFUNCTION_CAUSES.includes(needsHumanCause(i))) : [];
    const fixSeparately = severityRefused && malfunctions.length === 0 ? recommendationRefusal({ root, config, state, items, recommend: values.recommend, code: 'fix-separately' }) : null;
    const refused = !severityRefused && !malfunctionFirst ? refusedRaw : malfunctions.length > 0
      ? `${malfunctionFirst ? '' : `${refusedRaw}; `}${malfunctions.map((i) => `${i.id} (${needsHumanCause(i)})`).join(', ')} wait${malfunctions.length === 1 ? 's' : ''} because of a malfunction, so no recommendation is made for them; the advice is the re-run (the neutral question, when it is asked, still lets the owner rule): ${RERUN}`
      : fixSeparately === null
        ? `${refusedRaw}; if Claude's own research rates it worth fixing but not in this PR, recommend follow-up with --why fix-separately`
        : `${refusedRaw}; fix-separately is refused too (${fixSeparately}); the dialog shows your pick with that warning, so say it in the reply, and issue it only for a pick you hold (the neutral dialog is a call with no --recommend)`;
    // a malfunction wait found only now (behind a severity refusal) is an unrecordable one too: no pick
    const warned = verdict?.kind === 'warn' && malfunctions.length === 0;
    const shown = values.recommend !== undefined && (refused === null || warned);
    const dialogVariant = shown ? rulingVariantFor(values.recommend, values.why, { warned }) ?? RULING_VARIANT_LEGACY : RULING_VARIANT_LEGACY;
    const recommendFields = {
      recommend: shown ? values.recommend : null, why: shown ? values.why : null, dialogVariant,
      ...(warned ? { recommendWarned: verdict.cause, recommendWarnedReason: refused } : refused === null ? {} : { recommendRefused: refused }),
    };
    if (values.ask !== true) return { exitCode: EXIT.OK, output: { ok: true, line, ...(notes.length > 0 ? { notes } : {}), ...recommendFields } };
    // R3-B2: the click gate first: with clicks off (or an unlisted build) no dialog is issued, so no head is needed and a failing PR lookup must not turn the typed line into an error.
    const gate = clickGate({ config, root, ctx });
    // A recommended Reject / fix-separately rests on Claude's reading of the code: the ask records the head it was issued at (this checkout's HEAD and the PR's head on GitHub), and owner-ruling refuses the click once
    // either moved or cannot be compared. R4-B1: it is shown only when the PR head on GitHub IS this checkout's HEAD; a checkout that is ahead (unpushed commits, or a PR rewound
    // to an ancestor), behind or diverged (a push from another checkout, an update-branch) was not what the PR holds, so the neutral dialog is issued instead.
    let heads = null;
    let headRefusal = null;
    if (shown && gate.ok && RULING_HEAD_BOUND_VARIANTS.includes(dialogVariant)) {
      const head = headSha({ cwd: root });
      const prHead = gh.prView(pr, ['headRefOid']).headRefOid;
      // R5-B2: HEAD equal to the PR head says nothing about files edited since: a dirty working tree is code the PR does not hold
      // R2-B2: "clean" is judged against the saved HEAD (index and working tree both equal it), so a reset to another commit and back around the check cannot pass
      if (typeof prHead === 'string' && prHead === head && !isClean({ cwd: root }, head)) headRefusal = 'the checkout has uncommitted changes, so the code Claude checked may not be the PR\'s code: commit and push, then recommend again';
      // R1-B2 (#977): the marker is set only when HEAD is still the one saved (another process may have committed during the lookup, so the clean tree would be a different commit's); the marker says the clean-checkout check passed when this ask was issued (apply refuses an ask without it)
      else if (typeof prHead === 'string' && prHead === head) {
        if (headSha({ cwd: root }) === head) heads = { head, prHead, headClean: true };
        else headRefusal = `this checkout's HEAD moved while the PR head was read (it was ${head.slice(0, 12)}), so the code Claude checked may not be the PR's code: recommend again`;
      }
      else headRefusal = `the PR head on GitHub (${String(prHead).slice(0, 12)}) is not this checkout's HEAD (${head.slice(0, 12)}), so the code Claude checked may not be the PR's code: push or pull, then recommend again`;
    }
    const recommended = shown && headRefusal === null;
    const variantNow = recommended ? dialogVariant : RULING_VARIANT_LEGACY;
    const fieldsNow = headRefusal === null ? recommendFields : { recommend: null, why: null, dialogVariant: RULING_VARIANT_LEGACY, recommendRefused: headRefusal };
    const warningRow = warned ? RULING_WARNINGS[verdict.cause] : null;
    // The question: one summary row per item, then exactly the printed line (presentedRuling reads the LAST line, so the rows bind nothing and the owner sees what is asked).
    // cp #1413: a second review's forced ACCEPT is overruled by a differing recommendation, so the dialog says both (fixed text and ids only; the row must not start with the recommendation row's prefix, the installed check counts those).
    const forcedIds = recommended && values.recommend !== 'accept' ? items.filter(isSecondReviewForcedAccept).map((i) => i.id) : [];
    const forcedRow = forcedIds.length > 0 ? [`${SECOND_REVIEW_ROW}${forcedIds.join(', ')}; Claude's recommendation below differs, so both are shown for you to choose.`] : [];
    const after = [...forcedRow, ...(recommended ? (warned ? [rulingPickRow(values.recommend, values.why), warningRow] : [rulingWhyRow(values.recommend, values.why)]) : []), line];
    const build = (itemLines) => {
      const built = rulingAsk({ repo: slug, pr, ids: items.map((i) => i.id), line: [...itemLines, ...after].join('\n'), variant: variantNow, ...(recommended ? { code: values.why, ...(warned ? { warning: verdict.cause } : {}) } : {}) });
      return built !== null && heads !== null ? { ...built, ...heads } : built;
    };
    const itemRows = items.map((i) => summaryRow(i));
    const parts = fitRulingAsk(build, items);
    const asked = askFields({ gate, parts, ctx, ...(parts === undefined ? { unaskable: `the question is over ${ASK_TEXT_MAX} characters even with each title cut short: ask again in smaller batches of ids` } : {}) });
    // (#1936) a shortened question: the reply must print `itemRows` above the dialog, so the owner still sees what each item is
    const shortened = asked.ask && parts.block !== build(itemRows).block ? { askShortened: true, itemRows } : {};
    return { exitCode: EXIT.OK, output: { ok: true, line, ...(notes.length > 0 ? { notes } : {}), ...fieldsNow, ...asked, ...shortened } };
  }, pr));
}

// A lookup of the owner's extra-round records, shaped the way roundOutcome / deferEligibility take grants.
const asGrants = (lookup) => (ordinal) => lookup(ordinal).map((r) => ({ grantId: grantIdOf(r), head: r.head, quote: r.prompt }));

// `round-request --past`: the line that ends the reply asking the owner to approve a round that ALREADY ran (before owner grants were recorded, so it carries none): the CLI
// picks the OLDEST published round that needs it (owner-grants.mjs#pastRoundsNeedingApproval, decided on the PUBLISHED state) and writes the line, so the agent cannot name
// a round or head of its own. Read-only: the state, the markers and the PR are untouched. This copy and the PR must agree on history first (a refusal says how to fix it),
// BEFORE the owner is asked. `state past-round-grant` then records the owner's words.
function pastRoundRequest({ pr, root, config, ctx }) {
  const refuse = (reason, error) => ({ exitCode: EXIT.FAILED, output: { ok: false, error, reason } });
  if (config.owner_approval !== 'chat') return refuse('the owner\'s approval of a past round is recorded only with owner_approval: chat in pipeline.yml; in label mode the agent parks', 'label-mode');
  const max = config.review?.max_rounds;
  if (!Number.isInteger(max) || max < 1) return refuse('review.max_rounds is not configured in pipeline.yml, so no round is known to be past it', 'no-max-rounds');
  const gh = createGitHub({ cwd: root, env: ctx.env });
  return guardGh(() => withStateLock(root, ctx, () => {
    const state = requireState(root);
    if (state.pr !== pr) return refuse(`the review state is for PR #${state.pr}, not #${pr}.${setAsideRemedy(state.pr)}`, 'state-pr-mismatch');
    const { slug, host } = gh.repo();
    if (host !== 'github.com') return refuse(`gh resolves this repository on ${host ?? 'an unknown host'}, not github.com, and the owner's recorded approval names a repository on github.com`, 'host');
    const found = readPublished(gh, pr);
    const { problem } = pastRoundHistoryProblem({ local: state, published: found, pr });
    if (problem) return refuse(problem.message, problem.error);
    const [first, ...others] = pastRoundsNeedingApproval(found.state, found.state, { maxRounds: max, repo: slug, pr });
    if (first === undefined) {
      return refuse(`no published round of PR #${pr} needs the owner's approval of a past round: it needs a counted round past review.max_rounds (${max}) and its automatic extra round, held by the PR's triage comment with a LATER counted round after it, and carrying no owner grant (or one whose record is gone)`, 'nothing-to-approve');
    }
    const line = `🔂 Approve past review round #${pr}: round ${first.k} · head ${first.toHead.slice(0, 12)} · repo ${slug}`;
    return { exitCode: EXIT.OK, output: { ok: true, line, k: first.k, n: first.n, head: first.toHead, past: true, remaining: others.map(({ n, k }) => ({ n, k })) } };
  }, pr));
}

// The line that ends the reply asking the owner for one more review round: the CLI writes it (counted ordinal k, the checked-out head, the
// repository gh resolves on github.com), so the agent cannot ask for a round or a head of its own choosing. Chat mode only.
async function roundRequest(rest, ctx) {
  const { values } = parseCommandArgs(rest, { pr: { type: 'string' }, past: { type: 'boolean' }, repo: { type: 'string' }, ask: { type: 'boolean' }, 'after-process-review': { type: 'boolean' }, recommend: { type: 'string' }, why: { type: 'string' } }, { allowPositionals: false });
  const pr = intOption(values, 'pr', { required: true, min: 1 });
  // #1437: Claude's pick on the dialog. Everything that needs no state is checked first, so a usage error changes nothing (the pick against the dialog this PR would get is checked below, before the first write).
  if ((values.recommend === undefined) !== (values.why === undefined)) throw new UsageError('--recommend and --why go together');
  if (values.recommend !== undefined) {
    if (!ROUND_PICKS.includes(values.recommend)) throw new UsageError(`--recommend must be ${ROUND_PICKS.join('|')}`);
    if (values.ask !== true) throw new UsageError('--recommend needs --ask (it changes the dialog the ask issues)');
    if (values.past) throw new UsageError('--recommend does not apply to --past (a past round is approved by typing)');
    if (values.why.trim() === '' || values.why.length > ROUND_WHY_MAX) throw new UsageError(`--why is one line of 1 to ${ROUND_WHY_MAX} characters`);
  }
  const root = resolveRepo(values, ctx);
  const { config } = await requireConfig(root);
  if (values.past) {
    // A past round is approved by typing only (the click path has no past-round ask), so --ask still gets its contract: ask null and the reason.
    const past = await pastRoundRequest({ pr, root, config, ctx });
    return values.ask === true && past.output.ok === true ? { ...past, output: { ...past.output, ask: null, askSkipped: 'a past round is approved by typing' } } : past;
  }
  const refuse = (reason) => ({ exitCode: EXIT.FAILED, output: { ok: false, reason } });
  if (config.owner_approval !== 'chat') return refuse('an extra review round is granted only with owner_approval: chat in pipeline.yml; in label mode the agent parks');
  const gh = createGitHub({ cwd: root, env: ctx.env });
  return guardGh(() => withStateLock(root, ctx, async () => {
    const stored = requireState(root); // (saved back unlowered: the process-review record below must not persist the cap lowering)
    const state = lowerCapTo(stored, config.review?.max_rounds);
    if (state.pr !== pr) return refuse(`the review state is for PR #${state.pr}, not #${pr}`);
    const { slug, host } = gh.repo();
    if (host !== 'github.com') return refuse(`gh resolves this repository on ${host ?? 'an unknown host'}, not github.com, and the owner's recorded grant names a repository on github.com`);
    const head = headSha({ cwd: root });
    const n = state.rounds.length + 1;
    const k = reviewedRoundCount(state) + 1;
    const grants = (ordinal) => ownerGrantedRounds({ repo: slug, pr, k: ordinal, anyHead: true }).map((r) => ({ grantId: grantIdOf(r), head: r.head, quote: r.prompt }));
    const { admission } = roundAdmission(state, n, { head, grants });
    // The same prerequisite as codex-review's round-cap check (review-round.mjs#checkCap): no forward grant is asked for, or reported as ready, while a round that ran under a higher cap still needs the owner's past approval.
    if (admission === null || admission === 'owner') {
      const first = pastApprovalFirst(state, { maxRounds: config.review?.max_rounds, repo: slug, pr, round: n });
      if (first !== null) return refuse(first);
    }
    if (admission !== null) {
      return refuse(admission === 'owner'
        ? `round ${k} is already granted for this head: run codex-review --round ${n}`
        : `round ${k} is already allowed (${admission === 'auto-extra' ? 'the automatic extra round' : 'within review.max_rounds'}): run codex-review --round ${n}`);
    }
    // Display only: a failure here is a warning, never a refusal and never a missing line (Codex R2 P2-4). Predicted first (#716): a catch-up round is not counted and needs no owner grant, so no extra round is asked for it.
    const warnings = [];
    // Its lines go in the summary the reply pastes, on every path below, the trip-wire's too.
    let nextRound;
    let prediction = [];
    try {
      ({ nextRound, lines: prediction } = predictNextRound({ root, config, state, head }));
    } catch (err) {
      warnings.push(`the next-round prediction could not be computed (${asciiLine(err?.message, 160)})`);
    }
    // Only when admission would see it the same way (the real base branch, no escalation, the published decisions): otherwise the round may be a counted one, and the ask stays (its prediction line is worded as conditional).
    // Asked whatever was predicted, a failed prediction included (#1708): on a PR that targets another branch admission may give the free test-only round where the prediction saw none.
    // It also THROWS admission's own refusal of a head that cannot run (empty-range #1750, unreadable history #1751): nothing below (line, ask file, process-review record) then happens.
    const predicted = nextRound?.catchUp === true ? 'catch-up' : nextRound?.testOnly === true ? 'test-only' : null;
    const free = await certainFreeRound({ root, config, gh, pr, state, head, predicted });
    if (free !== null) return refuse(`round ${n} is a ${free === 'catch-up' ? 'catch-up' : 'free test-only'} round: reviewed in full, not counted, no owner grant: run codex-review --round ${n} (no extra round to ask for)`);
    const line = `🔁 Extra review round needed #${pr}: round ${k} · head ${head.slice(0, 12)} · repo ${slug}`;
    let shown = {};
    let longReview = null; // counted round 6 or later: the last rounds' findings and the blocking-loop flag (round-ask.mjs#longReviewOf)
    try {
      longReview = longReviewOf(state, k);
    } catch (err) {
      warnings.push(`the long-review view could not be built (${asciiLine(err?.message, 160)})`);
    }
    try {
      // The follow-up recommendation uses the STRICT lookups (an unreadable record refuses it, as defer-fixes does); the admission check above stays tolerant.
      const strict = ownerGrantLookups({ repo: slug, pr });
      shown = roundAskFields({ root, config, state, pr, gh, head, grants: asGrants(strict.grants), grantGap: strict.grantGap, warnings, longReview, gate: readReviewGate({ env: ctx.env ?? process.env }) });
    } catch (err) {
      warnings.push(`the ask could not be summarised (${asciiLine(err?.message, 160)}): the line above still stands`);
    }
    if (prediction.length > 0) shown = { ...shown, summary: [shown.summary, ...prediction].filter(Boolean).join('\n') };
    // The trip-wire (#374 PR B): a prompt before another round, never a refusal of the owner's own words. Tripped without --after-process-review: no line, no ask file, unless --ask issued the normal round dialog with the refusal (one click, not two).
    const tripped = tripWireOf({ state, config, root, head, k, shown, gh, longReview });
    const { wire } = tripped;
    // #1437: Claude's pick, against the dialog the pipeline would issue; refused (exit 2) before anything below is written (the process-review record, the ask file).
    const pickBase = issuedRoundVariant({ env: ctx.env ?? process.env, recommend: shown.recommend, longReview, afterProcessReview: values['after-process-review'] === true && wire.tripped });
    const pickDialog = values.recommend === undefined ? null : roundPickDialog({ pick: values.recommend, why: values.why, base: pickBase, env: ctx.env ?? process.env, open: shown.open });
    if (pickDialog?.error !== undefined) throw new UsageError(pickDialog.error);
    const pickFields = pickDialog === null ? {} : { claudeRecommend: values.recommend, claudeWhy: asciiLine(values.why, ROUND_WHY_MAX) };
    const issuedVariant = pickDialog?.variant ?? pickBase; // the dialog issued: Claude's pick when given, else the one whose first option is the pipeline's own recommendation
    const askParts = () => roundAsk({ repo: slug, pr, line: pickDialog === null ? line : `${pickDialog.row}\n${line}`, variant: issuedVariant });
    const withPrediction = (review) => (review === null || prediction.length === 0 ? review : { ...review, summary: [review.summary, ...prediction].join('\n') });
    let processReview = withPrediction(tripped.processReview);
    if (wire.tripped && values['after-process-review'] !== true) {
      // #855: the refusal IS the process review: record that it was issued for this head and round, so --after-process-review is honoured only after it (the dialog then says the owner chose).
      let recorded = true;
      try {
        saveState(root, { ...stored, processReviewIssued: { head, k, n } });
      } catch (err) {
        recorded = false;
        warnings.push(`the process-review record could not be saved (${asciiLine(err?.message, 160)}): --after-process-review will be refused until it is`);
      }
      // --ask: the refusal also issues the normal round dialog (the process review is pasted above it), so the owner answers with ONE click; the typed --after-process-review path stays.
      // Only once the record is saved: the typed --after-process-review path is refused without it, and a Yes click would grant the round without it.
      const tripAsk = values.ask !== true ? {} : !recorded ? { ask: null, askSkipped: 'the process-review record could not be saved, so no ask is issued (run the command again)' } : askFields({ gate: clickGate({ config, root, ctx }), parts: askParts(), ctx });
      if (tripAsk.ask && tripped.summarize) processReview = withPrediction(tripped.summarize(true)); // its wording names the click only when a dialog was issued
      return { exitCode: EXIT.FAILED, output: { ok: false, error: 'trip-wire', k, n, head, tripWire: wire, processReview, ...(tripAsk.ask ? { ...shown, line, dialogVariant: issuedVariant, ...pickFields } : {}), ...tripAsk, ...(longReview === null ? {} : { longReview: { ...longReview, recommended: recommendedWords(shown.recommend, longReview) } }), ...(nextRound === undefined ? {} : { nextRound }), warnings } };
    }
    // #855: the flag claims the owner chose one more round at the process review; it is honoured only when the trip-wire refusal above ran first at this head for this round.
    const issued = stored.processReviewIssued;
    if (wire.tripped && values['after-process-review'] === true && !(issued?.head === head && issued?.k === k && issued?.n === n)) {
      return { exitCode: EXIT.FAILED, output: { ok: false, error: 'no-process-review', k, n, head, reason: 'no process review was shown for this head and round: run `triage round-request --pr N` WITHOUT --after-process-review first, show its process review to the owner, and use the flag only after the owner chooses one more round', warnings } };
    }
    // (#261) click-to-approve: --ask also writes the dialog's ask file (the question text is exactly the line); it never changes the display fields above.
    const dialogVariant = issuedVariant; // the dialog whose first option is the summary's recommendation (after a real process review: round-v2-chosen, Yes first); the lever PIPELINE_ROUND_DIALOG=legacy narrows it to round-v1; the id issued is named in the output
    const asked = values.ask === true ? askFields({ gate: clickGate({ config, root, ctx }), parts: askParts(), ctx }) : {};
    if (wire.tripped && asked.ask && tripped.summarize) processReview = withPrediction(tripped.summarize(true)); // a dialog was issued: its wording names the click
    return { exitCode: EXIT.OK, output: { ok: true, line, k, n, head, dialogVariant, ...pickFields, ...shown, ...(nextRound === undefined ? {} : { nextRound }), warnings, ...asked, ...(wire.tripped ? { tripWire: wire, processReview } : {}) } };
  }, pr));
}

// The round trip-wire (lib/triage.mjs#roundTripWire) with the SMALLER of each setting in the working-tree and the fork-point config (a PR must not loosen its own wire; an unreadable
// fork-point config leaves the working-tree one). A wire that cannot be computed is not tripped: it is a prompt, and a broken one must never be what blocks the owner's own ask.
function tripWireOf({ state, config, root, head, k, shown, gh, longReview }) {
  try {
    const fork = state.rounds.findLast((r) => typeof r.forkPoint === 'string');
    const read = fork === undefined ? { ok: false } : baseConfigAt(fork.forkPoint, root);
    const configs = [config, ...(read.ok ? [read.config] : [])];
    const smallest = (key) => Math.min(...configs.map((c) => c.review[key]));
    const wire = roundTripWire(state, { extraRounds: smallest('trip_wire_extra_rounds'), notFalling: smallest('trip_wire_not_falling') });
    if (!wire.tripped) return { wire, processReview: null };
    let fixScope = null;
    let baseNote;
    try {
      const last = state.rounds.findLast(countsTowardCap);
      if (last !== undefined) {
        const ineligible = mergeInIneligible({ pr: state.pr, gh, root, config });
        const measured = fixRoundFiles({ from: last.toHead, head, baseRef: reviewBaseRef(root, config), ineligible }, { cwd: root });
        baseNote = measured.baseNote;
        fixScope = fixRoundScope({ files: measured.files, configs });
      }
    } catch { /* not measured: the line is left out */ }
    const summarize = (askIssued) => processReviewSummary({ rounds: shown.rounds ?? roundsFrom(state), cost: shown.cost ?? null, open: shown.open, notClean: shown.notClean, wire, fixScope, baseNote, nextRound: k, longReview, recommend: shown.recommend, askIssued });
    return { wire, processReview: summarize(false), summarize };
  } catch {
    return { wire: { tripped: false, reviewed: 0, max: null, acceptsByRound: [], reasons: [] }, processReview: null };
  }
}

// The display fields of the ask. `grants` is the same lookup the admission check used (any head); `grantGap` says why it found nothing ('provenance' = a record exists that cannot be
// confirmed as the owner's). A lookup that fails here degrades to a warning and the extra-round recommendation: it never loses the ask (`defer-fixes` itself refuses on it).
function roundAskFields({ root, config, state, pr, gh, head, grants, grantGap, warnings, longReview = null, gate }) {
  const { rounds, cost, diff, since, open, notClean, trusted } = gatherRoundStatus({ root, config, state, pr, gh, warnings });
  let follow;
  try {
    const readable = (lookup) => (ordinal) => {
      try {
        return lookup(ordinal);
      } catch (err) {
        const w = `the owner's extra-round records could not be read (${asciiLine(err?.message, 120)}): the follow-up path is not offered`;
        if (!warnings.includes(w)) warnings.push(w);
        throw err;
      }
    };
    if (trusted.problem) {
      // `defer-fixes` refuses on this (severity cannot be judged without the trusted lists), so the ask must not offer the path it would then refuse.
      const refusal = `severity could not be judged: the trusted base config is unreadable (${asciiLine(trusted.problem, 120)})`;
      if (!warnings.some((w) => w.startsWith(refusal))) warnings.push(refusal); // (gatherRoundStatus already said it when it showed the open items as high)
      follow = { eligible: false, refusals: [refusal], ids: [], severities: [] };
    } else {
      follow = deferEligibility(state, config, diff.files, { grants: readable(grants), grantGap: readable(grantGap), baseConfig: trusted.config, gate });
    }
  } catch (err) {
    follow = { eligible: false, refusals: [`severity could not be judged (${asciiLine(err?.message, 120)})`], ids: [], severities: [] };
    if (!warnings.some((w) => w.startsWith('severity could not be judged'))) warnings.push(follow.refusals[0]);
  }
  if (follow.eligible && since.anchor === null) follow = { ...follow, eligible: false, refusals: ['the commits since the last review could not be listed'] };
  const discard = { anchor: since.anchor, count: since.count, commits: since.commits };
  const { summary, why, recommended } = askSummary({ rounds, cost, open, notClean, follow, discard, longReview });
  return { rounds, cost, open, notClean, recommend: follow.eligible ? 'follow-up' : 'extra-round', why, discard, summary, ...(longReview === null ? {} : { longReview: { ...longReview, recommended } }) };
}

// `defer-fixes`: the safe alternative to an extra round when what is left is only low-severity accepted fixes (plan 2026-11-11-round-discipline-one-implementer.md, Item 1b).
// The rules are triage.mjs#deferEligibility (refusals 1, 2 and 5, on the state) plus the two that need git (3: the tree is back at the reviewed content, 4: --fix-head). Nothing is
// saved unless all pass. It is published at once, like a Claude ruling: the item changed from ACCEPT/implemented to FOLLOW-UP, which `state show` would not keep as unpublished work.
async function deferFixes(rest, ctx) {
  const { values } = parseCommandArgs(rest, { pr: { type: 'string' }, ids: { type: 'string' }, 'fix-head': { type: 'string' }, reason: { type: 'string' }, repo: { type: 'string' }, 'typed-follow-up': { type: 'boolean' } }, { allowPositionals: false });
  const pr = intOption(values, 'pr', { required: true, min: 1 });
  const ids = [...new Set(requireOption(values, 'ids').split(/[\s,]+/).filter(Boolean))];
  if (ids.length === 0) throw new UsageError('--ids must name at least one item');
  const fixHead = requireOption(values, 'fix-head').trim();
  if (values.reason === undefined) throw new UsageError('missing --reason');
  const root = resolveRepo(values, ctx);
  const { config } = await requireConfig(root);
  const refuse = (reason, extra = {}) => ({ exitCode: EXIT.FAILED, output: { ok: false, reason, ...extra } });
  if (config.owner_approval !== 'chat') return refuse('deferring accepted fixes is allowed only with owner_approval: chat in pipeline.yml; in label mode the agent parks');
  const reason = values.reason.trim();
  if (reason === '') return refuse('--reason must not be empty: say why these fixes are low severity');
  if (reason.length > OWNER_TEXT_MAX) return refuse(`--reason is at most ${OWNER_TEXT_MAX} characters`);

  const gh = createGitHub({ cwd: root, env: ctx.env });
  return guardGh(() => withStateLock(root, ctx, () => {
    const state = lowerCapTo(requireState(root), config.review?.max_rounds);
    if (state.pr !== pr) return refuse(`the review state is for PR #${state.pr}, not #${pr}`);
    // The deferral is recorded after comparing the content hash with the reviewed one: under an untrusted anchor that hash is measured from the PR-editable default_branch (#456).
    const noAnchor = untrustedAnchorRefusal(root, config, 'the tree cannot be proven back at the reviewed content: nothing was deferred');
    if (noAnchor !== null) throw noAnchor;
    const { slug, host } = gh.repo();
    if (host !== 'github.com') return refuse(`gh resolves this repository on ${host ?? 'an unknown host'}, not github.com, and the owner's recorded grants name a repository on github.com`);
    const last = state.rounds.at(-1);
    // The last round that REVIEWED something (a base-only round only carries that result to the merged-in content): the fallback anchor (see below).
    const lastReviewed = [...state.rounds].reverse().find((r) => r.baseOnly !== true) ?? last;
    const o = { cwd: root };
    // The owner's typed "extra round" always wins over a deferral, at whatever head it was typed for (the head moved when the fixes were reverted).
    // STRICT lookups (hooks/lib/owner-go.mjs#ownerGrantLookups): a record that cannot be read refuses, it never reads as "no grant".
    const movesRead = readRepoMoves({ home: ctx.home }); // read ONCE: the grant lookups and the click lookup below use this same read, so a rename recorded in between cannot split them; a read error makes the grant lookups refuse and the click lookup read again (fail closed)
    const strict = ownerGrantLookups({ repo: slug, pr, home: ctx.home, movesRead });
    const grants = asGrants(strict.grants);
    const grantGap = strict.grantGap;
    const diff = reviewedDiff(root, config, state);
    if (diff.files === null) return refuse(`the reviewed diff could not be read (${diff.problem}), so no item can be judged low severity`);
    // Without the trusted base config the union of the sensitive-path lists is just the working tree's, which the PR may have shrunk: rateBranch
    // treats that as untrusted too (Fable), so severity cannot be judged here either.
    const trusted = trustedBaseConfig(root, config);
    if (trusted.problem) return refuse(`severity could not be judged: the trusted base config is unreadable (${asciiLine(trusted.problem, 160)}): fix .claude/pipeline.yml at the default branch's fork point, or ask the owner for an extra round`);
    let eligible;
    let eligibleError = null;
    try {
      eligible = deferEligibility(state, config, diff.files, { grants, grantGap, baseConfig: trusted.config, gate: readReviewGate({ env: ctx.env ?? process.env }) });
    } catch (err) {
      eligibleError = err;
    }
    // What became of the owner's click on a Follow up button (round-v2-follow-up). Read AFTER the strict lookups above (deferEligibility called them, which settled any pending click) and BEFORE any
    // refusal below is returned, so every answer from here on carries it: a Follow up click grants nothing, so nothing else would stop a deferral whose click was refused or could not be read.
    const click = followUpClickState({ repo: slug, pr, home: ctx.home, ...(movesRead.error ? {} : { moves: movesRead.moves }) });
    const followUpClick = { state: click.state, note: click.note, ...(values['typed-follow-up'] === true ? { override: 'typed' } : {}) };
    const refuseWith = (reason, extra = {}) => refuse(reason, { ...extra, followUpClick });
    if (eligibleError !== null) return refuseWith(`severity could not be judged (${asciiLine(eligibleError?.message, 160)}): fix the pipeline.yml lists, or ask the owner for an extra round`);
    if (!eligible.eligible) return refuseWith(`the fixes cannot be deferred: ${eligible.refusals.join('; ')}`, { refusals: eligible.refusals });
    if ((click.state === 'refused' || click.state === 'unverified') && values['typed-follow-up'] !== true) {
      return refuseWith(`the owner's click on the follow-up dialog could not be verified (${click.reason ?? click.state}): nothing was deferred. Run P triage round-request --pr ${pr} --ask again and ask the owner to click again or to type "follow up"; after a typed "follow up", run defer-fixes again with --typed-follow-up`);
    }
    const want = [...eligible.ids].sort();
    const got = [...ids].sort();
    if (want.length !== got.length || want.some((id, i) => id !== got[i])) {
      return refuseWith(`--ids must be exactly the accepted fixes no round has reviewed (${want.join(', ')}), no more and no fewer (got ${got.join(', ')}); there is no partial defer`);
    }
    // Refusal 3: the tree is back at the reviewed content (the SAME anchor the coverage check uses).
    refreshBaseRef(root, config);
    const hash = currentContentHash(root, config);
    if (hash !== last.contentHashAtToHead) {
      let merged = false;
      try { merged = Number(git(['rev-list', '--merges', '--count', `${revParse(last.toHead, o)}..HEAD`], o)) > 0; } catch { /* the hint is optional */ }
      return refuseWith(`the tree is not back at the last reviewed content (head ${String(last.toHead).slice(0, 12)}): revert every commit made since then (fixes and anything else), push, run quick verify and wait for CI, then run defer-fixes again${merged ? '; the default branch was merged in since that head and moved the content: record that update as a base-only round first (codex-review for the new head, which runs no Codex), then run defer-fixes again' : ''}`);
    }
    // Refusal 4: --fix-head is a commit on this branch whose content is NOT the reviewed one (it points the follow-up issues at the removed fix; nothing else depends on it).
    let fixFull;
    try {
      fixFull = revParse(`${fixHead}^{commit}`, o);
    } catch {
      return refuseWith(`--fix-head ${asciiLine(fixHead, 60)} is not a commit in this repository`);
    }
    if (!isAncestor(fixFull, 'HEAD', o)) return refuseWith(`--fix-head ${fixFull.slice(0, 12)} is not an ancestor of HEAD`);
    // The fix descends from the last REVIEWED head: an older head would show the reviewed work in reverse in the issue's `git diff <anchor> <fix>` and the owner-bound Rulings row.
    if (!isAncestor(revParse(lastReviewed.toHead, o), fixFull, o)) return refuseWith(`--fix-head ${fixFull.slice(0, 12)} is older than the last reviewed head ${String(lastReviewed.toHead).slice(0, 12)}: pass the head that held the fixes (a descendant of the reviewed head)`);
    // The anchor (the reviewedHead the issue compares against): the NEWEST round, base-only or not, whose head the fix descends from, so the issue shows just the fix whether the default branch
    // was merged in before the fix (that base-only round) or only after the revert (a base-only round the fix does not descend from, so an older one). A head that no longer resolves is skipped.
    // When the default branch was merged in BETWEEN the fix and the revert, no round sits after that merge and above the fix, so that anchor lacks the merge and the issue's compare would show it (#287).
    // The right comparison point is the one with the same merged-in default branch as the fix head: compare each candidate's merge-base with the default branch against the fix head's.
    const descends = (r) => { try { return isAncestor(revParse(r.toHead, o), fixFull, o); } catch { return false; } };
    const ancestorAnchor = [...state.rounds].reverse().find(descends) ?? lastReviewed;
    const baseRef = reviewBaseRef(root, config);
    const baseOf = (rev) => { try { return mergeBase(baseRef, rev, o); } catch { return null; } };
    const fixBase = baseOf(fixFull);
    const warnings = [];
    let anchor = ancestorAnchor;
    // reviewedHead is what the issue compares the fix against; it is the anchor's head unless HEAD itself is the better point. Kept apart from the rounds the fixHash refusal below reads (no fake round).
    let reviewedHead = null;
    // HEAD (the revert, with the default branch merged in after the fix: no round sits there) is the comparison point when its merge base with the default branch is the fix head's AND it is the head
    // GitHub has for the PR. Refusal 3 above proved HEAD's content is the last reviewed content, so `git diff HEAD <fix>` is the fix; it can also show agent-log lines (the content hash excludes the agent log).
    const headIsPushedWithFixBase = () => {
      try {
        const head = revParse('HEAD', o);
        if (baseOf(head) !== fixBase) return false;
        const pushed = gh.prView(pr, ['headRefOid']).headRefOid;
        return typeof pushed === 'string' && pushed === head;
      } catch {
        return false; // the merge base or the PR head could not be read: no guess, the old anchor and its warning
      }
    };
    if (fixBase === null || baseOf(revParse(ancestorAnchor.toHead, o)) !== fixBase) {
      // the last round's own head (not HEAD: nothing says a round was recorded after the revert) carries the default branch merged in after the fix, and its content is the reviewed one
      let lastBase = null;
      try { lastBase = baseOf(revParse(last.toHead, o)); } catch { /* a head that no longer resolves is no comparison point */ }
      if (fixBase !== null && lastBase === fixBase) anchor = last;
      else if (fixBase !== null && headIsPushedWithFixBase()) reviewedHead = revParse('HEAD', o);
      else warnings.push(`the follow-up issues compare the removed fix with ${String(ancestorAnchor.toHead).slice(0, 12)}, but the default branch merged into the fix head is not the same one: the compare may show that merge too`);
    }
    const fixHash = reviewContentHash({ branch: hashBranch(root, config), agentLog: config.agent_log, head: fixFull }, o);
    if ([last, anchor, lastReviewed].some((r) => fixHash === r.contentHashAtToHead)) {
      return refuseWith(`--fix-head ${fixFull.slice(0, 12)} has the reviewed content, so it is not the head that held the fixes: pass the head the round-request line named`);
    }
    seedBaseline({ ctx, root, pr, state });
    // Format version 3: a pre-deferral pipeline reads version 2 and would drop the deferral rows from the Rulings block and let Claude reopen them (state.mjs SUPPORTED_STATE_VERSION).
    const next = withStateVersion(deferItemsInState(state, want, { reason, ruledAt: new Date().toISOString(), fixHead: fixFull, reviewedHead: reviewedHead ?? anchor.toHead }), STATE_VERSION_DEFERRAL);
    saveState(root, next);
    const wanted = new Set(want);
    const rounds = next.rounds.filter((r) => (r.items ?? []).some((i) => wanted.has(i.id))).map((r) => r.n).sort((a, b) => a - b);
    return { exitCode: EXIT.OK, output: { ok: true, deferred: want, rounds, followUpClick, ...publishRuling({ ctx, root, pr, state: next }), ...(warnings.length ? { warnings } : {}) } };
  }, pr));
}

// `cap-defer`: the last allowed round accepted only low fixes nobody built: they become follow-ups unapplied (triage.mjs#capLowDeferral decides, this command only reads what it needs). Run as the first step of
// `round publish`, so it must never stop the bundle: every refusal is `applied: false` with the reasons, exit 0. Nothing is deferred unless the PR's PUBLISHED review state does not hold round R yet (decided once, before
// anyone has seen the accepts), the working tree is clean and at the reviewed content, and every rule of capLowDeferral holds.
async function capDefer(rest, ctx) {
  const { values } = parseCommandArgs(rest, { pr: { type: 'string' }, round: { type: 'string' }, repo: { type: 'string' } }, { allowPositionals: false });
  const pr = intOption(values, 'pr', { required: true, min: 1 });
  const n = intOption(values, 'round', { required: true, min: 1 });
  const root = resolveRepo(values, ctx);
  const { config } = await requireConfig(root);
  const gh = createGitHub({ cwd: root, env: ctx.env });
  return guardGh(() => withStateLock(root, ctx, () => {
    const state = lowerCapTo(requireState(root), config.review?.max_rounds);
    if (state.pr !== pr) return { exitCode: EXIT.FAILED, output: { ok: false, error: 'identity-mismatch', message: `the review state is for PR #${state.pr}, not #${pr}` } };
    if (!state.rounds.some((r) => r.n === n)) return { exitCode: EXIT.FAILED, output: { ok: false, error: 'identity-mismatch', message: `round ${n} is not recorded in the review state` } };
    // What the state holds (also after a rerun, when the deferral was saved earlier): the ids, and the rounds whose issue is still to file.
    const report = (applied, refusals, current) => ({
      exitCode: EXIT.OK,
      output: { ok: true, applied, ids: capLowItems(current).map((c) => c.item.id), refusals, rounds: [...new Set(capLowItems(current).filter((c) => !c.item.followupIssue).map((c) => c.n))].sort((a, b) => a - b) },
    });
    const no = (...refusals) => report(false, refusals, state);
    if (config.owner_approval !== 'chat') return no('deferring accepts at the round limit is allowed only with owner_approval: chat in pipeline.yml');
    if (capLowPolicy([config]) !== 'defer') return no('review.cap_low_accepts is extra-round in pipeline.yml');
    const last = state.rounds.at(-1);
    if (last.n !== n) return no(`round ${n} is not the last recorded round (${last.n})`);
    // Cheap and pure: nothing newly accepted at the last allowed round means nothing to do, before any git or GitHub read.
    const reviewed = reviewedRoundCount(state);
    if (!Number.isFinite(state.maxRounds) || reviewed !== state.maxRounds) return no(`round ${n} is not the last allowed counted round (${reviewed} of ${state.maxRounds ?? 'no limit'})`);
    if (typeof last.contentHashAtToHead !== 'string' || last.contentHashAtToHead === '') return no('the last review round records no content hash');
    if (roundOutcome({ ...state, currentContentHash: last.contentHashAtToHead }).newAccepted.length === 0) return no('the round accepted nothing new');
    try {
      const noAnchor = untrustedAnchorRefusal(root, config, 'the tree cannot be proven at the reviewed content: nothing was deferred');
      if (noAnchor !== null) return no(noAnchor.output.message);
      if (!isClean({ cwd: root })) return no('the working tree has uncommitted changes: nothing was deferred');
      refreshBaseRef(root, config);
      if (currentContentHash(root, config) !== last.contentHashAtToHead) return no('the tree is not at the content the last round reviewed: nothing was deferred');
      const { slug, host } = gh.repo();
      if (host !== 'github.com') return no(`gh resolves this repository on ${host ?? 'an unknown host'}, not github.com, and the owner's recorded grants name a repository on github.com`);
      // Decide once: a round the PR already holds was shown (and may have been acted on) with these accepts. A comment of ours that cannot be decoded may hold any round: it refuses too.
      const published = readPublished(gh, pr);
      if (published.undecodable) return no('our newest triage comment on the PR cannot be read, so it is unknown which rounds were published: nothing was deferred');
      if (published.state?.rounds?.some((r) => r.n === n)) return no(`round ${n} is already published with its accepts: they are not deferred after the fact`);
      // The owner's typed "extra round" wins at any head. STRICT lookups: a record that cannot be read refuses, it never reads as "no grant".
      const strict = ownerGrantLookups({ repo: slug, pr, home: ctx.home });
      const diff = reviewedDiff(root, config, state);
      if (diff.files === null) return no(`the reviewed diff could not be read (${diff.problem}), so no item can be judged low severity`);
      const trusted = trustedBaseConfig(root, config);
      if (trusted.problem) return no(`severity could not be judged: the trusted base config is unreadable (${asciiLine(trusted.problem, 160)})`);
      const verdict = capLowDeferral(state, { config, baseConfig: trusted.config, files: diff.files, grants: asGrants(strict.grants), grantGap: strict.grantGap, policy: capLowPolicy([config, trusted.config]), gate: readReviewGate({ env: ctx.env ?? process.env }) });
      if (!verdict.apply) return no(...verdict.refusals);
      // The deferral rewrites every proposed accept, in whichever round it sits: one a published round already shows is not deferred after the fact (an unpublished later round does not change that).
      const shown = (published.state?.rounds ?? []).flatMap((r) => (r.items ?? []).map((i) => i?.id)).filter((id) => verdict.ids.includes(id));
      if (shown.length > 0) return no(`${shown.join(', ')} is already published with its accept: it is not deferred after the fact`);
      seedBaseline({ ctx, root, pr, state });
      const next = withStateVersion(capDeferItemsInState(state, verdict.ids, { max: state.maxRounds, at: new Date().toISOString() }), STATE_VERSION_CAP_LOW);
      saveState(root, next);
      return report(true, [], next);
    } catch (err) {
      // A GitHub, git or config problem is a refusal, never a stopped bundle: the extra round runs as before.
      if (err instanceof GhError || err instanceof UnavailableError || err instanceof Fail || err instanceof GitError || err instanceof TypeError) return no(`could not decide (${asciiLine(err?.message, 160)}): nothing was deferred`);
      throw err;
    }
  }, pr));
}

const SUBCOMMANDS = { 'defer-fixes': deferFixes, 'cap-defer': capDefer, validate, settle, 'light-lane': lightLane, 'owner-ruling': ownerRuling, 'claude-ruling': claudeRuling, 'second-review': secondReview, 'ruling-request': rulingRequest, 'round-request': roundRequest };

export const run = guarded(async (argv, ctx) => {
  const [sub, ...rest] = argv;
  if (!sub || !Object.hasOwn(SUBCOMMANDS, sub)) throw new UsageError(`usage: pipeline triage ${Object.keys(SUBCOMMANDS).join('|')} ...`);
  return SUBCOMMANDS[sub](rest, ctx);
});
