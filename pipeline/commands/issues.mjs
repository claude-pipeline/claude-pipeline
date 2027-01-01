// `pipeline issues claim --issue N[,M]` (at the start of a build, #1230) and `--pr N` (once the draft PR exists, every issue it closes, its
// `Closes #N.` lines): puts the `in-progress` label on the issues, so a second terminal's pick skips an issue that is already being built.
// Only a mark: a parked (still open) PR keeps it, and `issues sweep` removes it once every PR that closes the issue closed unmerged (#1229),
// or a start claim older than 24 h with no open or merged PR (the queue-sweep LaunchAgent runs the same sweep every 6 h per repo).
import { EXIT, UsageError, intOption, parseCommandArgs } from '../lib/cli.mjs';
import { createGitHub, commandCwd } from '../lib/github.mjs';
import { claimAtStart, claimIssues, priorWork, sweepClaims } from '../lib/issue-claim.mjs';

export const meta = {
  summary: 'label the issues being built as in-progress, and release a mark nothing is building any more',
  usage: [
    'pipeline issues claim --issue N[,M...] [--repo DIR]   -> {ok, claimed:[issue numbers][, maybeFixed:[{issue, prs:[n], commits:[{sha, subject}]}]][, fold:[{issue, prs:[n]}]], warnings}',
    '  maybeFixed (only when found): merged PRs of this repository that cross-reference a claimed issue, and commits on origin\'s default branch (fetched first) since the',
    '  issue was created that change the file of its body\'s Location: line, at most 5 of each, newest first (not the PR whose review filed the issue); fold: open PRs (the 20 newest are read) that change that file.',
    '  Both are read after the claim and are hints only: a git or GitHub error is a warning, never a refusal, and the claim stands',
    '  when a build starts (1 to 20 distinct issue numbers): adds in-progress to each, then one marker comment. Exit 1, and nothing is claimed, when one already',
    '  carries the label ({error: "already-claimed", taken:[{issue, by, at}], notOpen, free, claimed, message}) or is closed or no issue',
    '  ({error: "not-open", issues:[{issue, why}], free, claimed, message}); each is read again right before its label, and a refusal found then keeps the',
    '  labels this call had already added (claimed);',
    '  a GitHub error is a warning, never an exit 3',
    'pipeline issues claim --pr N [--repo DIR]   -> {ok, claimed:[issue numbers], warnings}',
    '  adds the in-progress label to each issue GitHub lists as closed by the PR (closing references in the PR\'s own repository only);',
    '  a GitHub error is a warning, never an exit 3; a number the PR body says it closes that GitHub does not list is a warning too',
    'pipeline issues sweep [--repo DIR]   -> {ok, released:[issue numbers], kept:[{issue, why}], warnings}',
    '  removes in-progress from an OPEN issue only when no open PR closes it and no open PR of this repository mentions it, at least one closed unmerged PR closes it, and the label was last added',
    '  BEFORE that PR closed (a hand claim with no PR, or a hand claim whose label was removed and added again after the close, stays; only a PR by the owner, a member or a collaborator counts).',
    '  It also removes a start claim (claim --issue) older than 24 h when no open or merged PR closes the issue and no open PR of this repository mentions it; a GitHub error is a warning, never an exit 3',
  ].join('\n'),
};

const USAGE = 'usage: pipeline issues claim (--issue N[,M...] | --pr N) [--repo DIR] | pipeline issues sweep [--repo DIR]';
const MAX_ISSUES = 20;
const MAX_NUMBER = 2147483647; // GraphQL Int: a larger number fails the read and would only warn

// "170,171": 1 to 20 distinct positive integers.
function issueList(text) {
  const numbers = /^[1-9]\d*(,[1-9]\d*)*$/.test(text) ? text.split(',').map(Number) : [];
  if (numbers.length === 0 || numbers.length > MAX_ISSUES || new Set(numbers).size !== numbers.length || !numbers.every((n) => n <= MAX_NUMBER)) {
    throw new UsageError(`--issue takes 1 to ${MAX_ISSUES} distinct issue numbers separated by commas; got ${JSON.stringify(text)}`);
  }
  return numbers;
}

const hashes = (numbers) => numbers.map((n) => `#${n}`).join(', ');

function claimStart(gh, numbers, where) {
  const { taken, notOpen, free, claimed, warnings } = claimAtStart(gh, numbers);
  if (taken.length === 0 && notOpen.length === 0) {
    const prior = priorWork(gh, claimed, where);
    const found = { ...(prior.maybeFixed.length > 0 ? { maybeFixed: prior.maybeFixed } : {}), ...(prior.fold.length > 0 ? { fold: prior.fold } : {}) };
    return { exitCode: EXIT.OK, output: { ok: true, claimed, ...found, warnings: [...warnings, ...prior.warnings] } };
  }
  // Both reasons are always named: a controller may go on past its own claim, and must still see a wrong number and what was left unclaimed.
  const message = [
    taken.length > 0 && `${hashes(taken.map((x) => x.issue))} already carries the in-progress label: another session is building it, unless this session (or the owner) added the label itself.`,
    notOpen.length > 0 && `${hashes(notOpen.map((x) => x.issue))} is not an open issue: check the numbers.`,
    claimed.length > 0 ? `This call had already labelled ${hashes(claimed)}; nothing else was claimed.` : 'Nothing was claimed.',
    free.length > 0 && `${hashes(free)} was not claimed: run the command again for it if you carry on.`,
  ].filter(Boolean).join(' ');
  const output = taken.length > 0
    ? { ok: false, error: 'already-claimed', taken, notOpen, free, claimed, warnings, message }
    : { ok: false, error: 'not-open', issues: notOpen, free, claimed, warnings, message };
  return { exitCode: EXIT.FAILED, output };
}

export async function run(argv, ctx) {
  const { values, positionals } = parseCommandArgs(argv, { pr: { type: 'string' }, issue: { type: 'string' }, repo: { type: 'string' } });
  const sub = positionals.length === 1 ? positionals[0] : null;
  if (sub !== 'claim' && sub !== 'sweep') throw new UsageError(USAGE);
  const open = () => createGitHub({ cwd: commandCwd(values, ctx), env: ctx.env });
  if (sub === 'sweep') {
    if (values.pr !== undefined || values.issue !== undefined) throw new UsageError('usage: pipeline issues sweep [--repo DIR] (no --pr, no --issue)');
    return { exitCode: EXIT.OK, output: { ok: true, ...sweepClaims(open()) } };
  }
  if ((values.pr === undefined) === (values.issue === undefined)) throw new UsageError(USAGE);
  if (values.issue !== undefined) {
    const numbers = issueList(values.issue);
    return claimStart(open(), numbers, { cwd: commandCwd(values, ctx), env: ctx.env });
  }
  const pr = intOption(values, 'pr', { required: true, min: 1 });
  const { issues, warnings } = claimIssues(open(), pr);
  return { exitCode: EXIT.OK, output: { ok: true, claimed: issues, warnings } };
}
