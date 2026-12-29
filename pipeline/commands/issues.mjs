// `pipeline issues claim --issue N[,M]` (at the start of a build, #1230) and `--pr N` (once the draft PR exists, every issue it closes, its
// `Closes #N.` lines): puts the `in-progress` label on the issues, so a second terminal's pick skips an issue that is already being built.
// Only a mark: a parked (still open) PR keeps it, and `issues sweep` removes it once every PR that closes the issue closed unmerged (#1229),
// or a start claim no PR followed (the queue-sweep LaunchAgent runs the same sweep every 6 h per repo).
import { EXIT, UsageError, intOption, parseCommandArgs } from '../lib/cli.mjs';
import { createGitHub, commandCwd } from '../lib/github.mjs';
import { claimAtStart, claimIssues, sweepClaims } from '../lib/issue-claim.mjs';

export const meta = {
  summary: 'label the issues being built as in-progress, and release a mark nothing is building any more',
  usage: [
    'pipeline issues claim --issue N[,M...] [--repo DIR]   -> {ok, claimed:[issue numbers], warnings}',
    '  when a build starts (1 to 20 distinct issue numbers): adds in-progress to each, then one marker comment. Nothing is claimed, exit 1, when one already',
    '  carries the label ({error: "already-claimed", taken:[{issue, by, at}], free, message}) or is closed or no issue ({error: "not-open", issues:[{issue, why}], message});',
    '  a GitHub error is a warning, never an exit 3',
    'pipeline issues claim --pr N [--repo DIR]   -> {ok, claimed:[issue numbers], warnings}',
    '  adds the in-progress label to each issue GitHub lists as closed by the PR (closing references in the PR\'s own repository only);',
    '  a GitHub error is a warning, never an exit 3; a number the PR body says it closes that GitHub does not list is a warning too',
    'pipeline issues sweep [--repo DIR]   -> {ok, released:[issue numbers], kept:[{issue, why}], warnings}',
    '  removes in-progress from an OPEN issue only when no open PR closes it, at least one closed unmerged PR does, and the label was last added',
    '  BEFORE that PR closed (a hand claim with no PR, or a claim whose label was removed and added again after the close, stays; only a PR by the owner, a member or a collaborator counts).',
    '  With no closing PR at all it removes only a start claim (claim --issue) older than 24 h that no open PR mentions; a GitHub error is a warning, never an exit 3',
  ].join('\n'),
};

const USAGE = 'usage: pipeline issues claim (--issue N[,M...] | --pr N) [--repo DIR] | pipeline issues sweep [--repo DIR]';
const MAX_ISSUES = 20;

// "170,171": 1 to 20 distinct positive integers.
function issueList(text) {
  const numbers = /^[1-9]\d*(,[1-9]\d*)*$/.test(text) ? text.split(',').map(Number) : [];
  if (numbers.length === 0 || numbers.length > MAX_ISSUES || new Set(numbers).size !== numbers.length || !numbers.every(Number.isSafeInteger)) {
    throw new UsageError(`--issue takes 1 to ${MAX_ISSUES} distinct issue numbers separated by commas; got ${JSON.stringify(text)}`);
  }
  return numbers;
}

const hashes = (list) => list.map((x) => `#${x.issue}`).join(', ');

function claimStart(gh, numbers) {
  const { taken, notOpen, free, claimed, warnings } = claimAtStart(gh, numbers);
  if (taken.length > 0) {
    const message = `${hashes(taken)} already carries the in-progress label: another session is building it, unless this session (or the owner) added the label itself. Nothing was claimed.`;
    return { exitCode: EXIT.FAILED, output: { ok: false, error: 'already-claimed', taken, free, warnings, message } };
  }
  if (notOpen.length > 0) {
    const message = `${hashes(notOpen)} is not an open issue. Nothing was claimed: check the numbers.`;
    return { exitCode: EXIT.FAILED, output: { ok: false, error: 'not-open', issues: notOpen, warnings, message } };
  }
  return { exitCode: EXIT.OK, output: { ok: true, claimed, warnings } };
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
    return claimStart(open(), numbers);
  }
  const pr = intOption(values, 'pr', { required: true, min: 1 });
  const { issues, warnings } = claimIssues(open(), pr);
  return { exitCode: EXIT.OK, output: { ok: true, claimed: issues, warnings } };
}
