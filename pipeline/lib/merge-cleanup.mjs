// What a non-zero exit of the merge command means once GitHub says the PR is MERGED (used by both routes of commands/merge.mjs).
//
// `pipeline merge` runs the project's merge command with cwd = the PR's worktree, where the PR branch is checked out. gh
// `pr merge --delete-branch` merges, then tries to check out the base branch there: git refuses because the base is checked out in
// another worktree, and gh exits 1 AFTER the merge without deleting the local branch. gh returns on that error BEFORE it deletes the
// remote branch, so the remote branch is left too unless the repository deletes branches on merge (delete_branch_on_merge). That one case
// is named (localCleanup); anything else keeps the old note and now carries the command's output so the next unknown cause has evidence.
//
// This never decides merged / not merged: GitHub's state does. It only words a merge that already happened.
import { tailLines } from './cmd-io.mjs';

export const OLD_NOTE = 'the merge command exited non-zero but the PR is MERGED';
export const WORKTREE_NOTE = 'merged; gh could not switch away from or delete the local branch because a worktree holds it, and it returns there before deleting the remote branch, so that is left too unless the repository deletes branches on merge (delete_branch_on_merge); remove the worktree as usual and delete the remote branch if it is still there';

// git's own messages (C locale; a translated one falls to the unknown-cause path).
const GIT_DIAGNOSTIC = "(?:fatal: '[^']+' is already (?:checked out at|used by worktree at) '[^']+'|error: Cannot delete branch '[^']+' (?:checked out|used by worktree) at '[^']+')\\.?";
// A whole line that is one such diagnostic, optionally wrapped by gh on the same line.
const DIAGNOSTIC_LINE = new RegExp(`^\\s*(?:(?:failed to run git|failed to delete local branch \\S+):\\s*)*${GIT_DIAGNOSTIC}\\s*$`);
const ERROR_LIKE = /\b(?:error|fatal|failed|denied|cannot|could not|unable)\b/i;

export const commandTail = (ran) => tailLines(`${ran.stdout}${ran.stderr ? `\n${ran.stderr}` : ''}`, 30);

// The worktree case needs ALL of: exit code exactly 1, not timed out, no signal, at least one git worktree diagnostic, and every
// error-looking line of the FULL output (not the 30-line tail) is such a diagnostic.
function isWorktreeCase(ran) {
  if (ran.code !== 1 || ran.timedOut || ran.signal) return false;
  const lines = `${ran.stdout ?? ''}\n${ran.stderr ?? ''}`.split(/\r?\n/);
  let found = false;
  for (const line of lines) {
    if (DIAGNOSTIC_LINE.test(line)) { found = true; continue; }
    if (ERROR_LIKE.test(line)) return false;
  }
  return found;
}

// #567: gh's auto-merge request sometimes refuses an already-green PR with this GraphQL error, nothing merged and auto-merge off; a plain re-run works. The matcher accepts EXACTLY two whole lines
// (the doubled "Pull request" is what gh printed in a real capture), needs at least one, ignores blank lines, and any other line (a second diagnostic, a prefix or suffix, a wrapper's banner) means false:
// a command wrapped by another tool (an npm banner) never matches, a false negative by design. Exit code exactly 1, no timeout, no signal.
const CLEAN_STATUS_LINES = new Set([
  'GraphQL: Pull request Pull request is in clean status (enablePullRequestAutoMerge)',
  'GraphQL: Pull request is in clean status (enablePullRequestAutoMerge)',
]);
export function isCleanStatusRefusal(ran) {
  if (ran.code !== 1 || ran.timedOut || ran.signal) return false;
  let found = false;
  for (const raw of `${ran.stdout ?? ''}\n${ran.stderr ?? ''}`.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '') continue;
    if (!CLEAN_STATUS_LINES.has(line)) return false;
    found = true;
  }
  return found;
}

// The fields a NOT-merged failure gets when that refusal is the whole story AND the state is proven clean: auto-merge confirmed disabled (absence of a flag is not proof), the PR state after the disable
// was read and is still OPEN (a PR closed meanwhile is a real reason, not a retry), and the wait itself read the PR. A zero wait (every non-zero exit) that fails its one read ends as a 'timeout', not an 'error', so the proof is the outcome's `readOk`: ONLY a 'timeout' with `readOk: true` is proof (a 'timeout' without it, an 'error', a 'blocked' or a 'closed' outcome is not: those are real reasons the merge was refused, see waitFailureNote). Then a fresh run of the merge command (every gate, hold and recovery step again) is safe; this never retries anything itself.
export function cleanStatusRetry(ran, outcome, abandoned) {
  if (!isCleanStatusRefusal(ran) || !(outcome?.state === 'timeout' && outcome.readOk === true) || abandoned?.autoMergeDisabled !== true || abandoned.readError || abandoned.state !== 'OPEN') return {};
  return {
    retryable: 'clean-status',
    next: "GitHub refused to arm auto-merge on a PR it already sees as mergeable; run this same merge once more (a fresh run re-checks everything); the owner's approval still applies when the dry run shows the same closing lines",
  };
}

// What a zero-wait read found when the merge command failed: a 'blocked' outcome's problems or a 'closed' PR, as a sentence for the failure reason (null for any other outcome). `abandoned` is the read after auto-merge was disabled: a PR closed between the two reads (a zero-wait 'timeout' above) is named too.
export function waitFailureNote(outcome, abandoned) {
  if (outcome?.state === 'blocked') return `a blocker appeared while waiting: ${(outcome.problems ?? []).join('; ')}`;
  if (outcome?.state === 'closed' || (outcome?.state === 'timeout' && !abandoned?.readError && abandoned?.state === 'CLOSED')) return 'the PR was closed without merging';
  return null;
}

// The fields to add to a MERGED result. Exit 0 adds nothing.
export function classifyMergeCommand(ran) {
  if (ran.code === 0) return {};
  const commandOutput = commandTail(ran);
  if (isWorktreeCase(ran)) return { commandExitCode: ran.code, localCleanup: { skipped: true, reason: 'worktree' }, commandOutput, note: WORKTREE_NOTE };
  return { commandExitCode: ran.code, commandOutput, note: OLD_NOTE };
}

// #711: before `P merge` runs the merge command (or enqueues), every open PR stacked on this one (its base = this PR's head branch) is
// pointed at this PR's own base. A squash merge plus the head branch's delete would otherwise close the stacked PR or leave it on a branch
// that is gone. Fail closed: a view of this PR that cannot be read or is incomplete, a list that cannot be read or a retarget GitHub refuses is a reason, and the caller
// refuses before merging (nothing merged). Each stacked PR's base is read again right before its edit, and one that is no longer on this PR's head branch is left alone.
// A failed edit puts the PRs already moved back on this PR's head branch, and `restore()` does the same for a merge that then fails (undoStackedUnlessMerged).
// A PR from a fork is skipped: its head branch lives in another repository, so no PR here is stacked on it.
//
// -> { retargeted: [numbers], restore: () => [numbers that could not be put back] } | { problem: '<reason>' }
export function retargetStacked({ gh, pr }) {
  let view;
  try {
    view = gh.prView(pr, ['headRefOid', 'headRefName', 'baseRefName', 'isCrossRepository']);
  } catch (err) {
    return { problem: `could not read the PR's branches to look for PRs stacked on it (${shortError(err)}): nothing was merged` };
  }
  const head = view?.headRefName;
  const base = view?.baseRefName;
  if (typeof view?.isCrossRepository !== 'boolean' || typeof head !== 'string' || !head || typeof base !== 'string' || !base) {
    return { problem: `could not read the PR's branches to look for PRs stacked on it: nothing was merged` };
  }
  if (view.isCrossRepository) return { retargeted: [], restore: () => [] };
  let stacked;
  try {
    stacked = gh.openPrsOnBase(head).filter((n) => n !== Number(pr));
  } catch (err) {
    return { problem: `could not list the open PRs stacked on ${head} (${shortError(err)}): nothing was merged` };
  }
  const moved = [];
  const restore = () => {
    const failed = [];
    for (const n of moved.splice(0)) {
      try {
        const current = gh.prView(n, ['baseRefName'])?.baseRefName;
        if (typeof current !== 'string' || !current) throw new Error('its current base could not be read');
        if (current !== base) continue; // a maintainer moved it since this run did: not ours to overwrite
        // The read above and this edit are back to back, with no call between. A base change landing inside that window is still overwritten: GitHub's PR edit
        // takes no expected-current-base (no compare-and-swap), so the window can be shortened but not closed through the API.
        gh.retargetPr(n, head);
      } catch { failed.push(n); }
    }
    return failed;
  };
  for (const n of stacked) {
    try {
      const current = gh.prView(n, ['baseRefName'])?.baseRefName;
      if (typeof current !== 'string' || !current) throw new Error('its current base could not be read');
      if (current !== head) continue; // moved by someone else since the list: not ours to overwrite
      // The read above and this edit are back to back, with no call between. A base change landing inside that window is still overwritten: GitHub's PR edit
      // takes no expected-current-base (no compare-and-swap), so the window can be shortened but not closed through the API.
      gh.retargetPr(n, base);
    } catch (err) {
      const before = moved.length;
      const failed = restore();
      const done = before === 0 ? '' : failed.length === 0 ? ` (the PRs already moved were put back on ${head})` : ` (could not put back on ${head}: ${failed.map((x) => `#${x}`).join(', ')}; move them back by hand)`;
      return { problem: `could not point stacked PR #${n} at ${base} before merging (${shortError(err)})${done}: nothing was merged; retarget it by hand, close it, or run this merge again` };
    }
    moved.push(n);
  }
  return { retargeted: [...moved], restore };
}

// After the merge step: stacked PRs go back ONLY when the PR provably cannot merge later. Anything that may still merge (merged, queued, an adopted queue entry, a re-queue that is
// due, auto-merge not confirmed off, a PR state that could not be read) leaves them on the PR's base: a merge that lands later deletes the head branch they would be on.
// A merge command that never ran (a refusal before it) carries none of these fields and rolls back. Best effort: the numbers that could not be put back stay in
// `retargeted` and are named in `stackedRestoreFailed`. `restore` is the one retargetStacked returned (absent: nothing moved).
function cannotMergeLater(output) {
  if (output.merged === true) return false;
  if (output.queued !== undefined && output.queued !== false) return false; // queued, or unknown (null)
  if (output.adopted || output.error === 'requeue-due') return false;
  if (output.holdRestoreFailed === true) return false; // the merge result's own fields (auto-merge state, PR state) are not carried through that refusal: assume it may still merge // an entry at a new head / the sweep's re-queue is still going to merge it
  if (Object.hasOwn(output, 'autoMergeDisabled')) { // the merge command ran: auto-merge confirmed off and the last read of the PR names an unmerged state
    if (output.autoMergeDisabled !== true || output.readError || (output.prState !== 'OPEN' && output.prState !== 'CLOSED')) return false;
  }
  return true;
}

export function undoStackedUnlessMerged(output, restore) {
  if (typeof restore !== 'function' || !output || !cannotMergeLater(output)) return;
  const failed = restore();
  if (failed.length > 0) { output.retargeted = failed; output.stackedRestoreFailed = failed; } else delete output.retargeted;
}

const shortError = (err) => String(err?.message ?? err).split('\n')[0].slice(0, 160);
