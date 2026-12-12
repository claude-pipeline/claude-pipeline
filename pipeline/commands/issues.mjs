// `pipeline issues claim --pr N`: puts the `in-progress` label on every issue the PR closes (its `Closes #N.` lines), so a second
// terminal's pick skips an issue that is already being built. Only a mark: a parked (still open) PR keeps it, and `issues sweep` removes it
// once every PR that closes the issue closed unmerged (#1229; the queue-sweep LaunchAgent runs the same sweep every 6 h per repo).
import { EXIT, UsageError, intOption, parseCommandArgs } from '../lib/cli.mjs';
import { createGitHub, commandCwd } from '../lib/github.mjs';
import { claimIssues, sweepClaims } from '../lib/issue-claim.mjs';

export const meta = {
  summary: 'label the issues a PR closes as in-progress, and release a mark a closed unmerged PR stranded',
  usage: [
    'pipeline issues claim --pr N [--repo DIR]   -> {ok, claimed:[issue numbers], warnings}',
    '  adds the in-progress label to each issue GitHub lists as closed by the PR (closing references in the PR\'s own repository only);',
    '  a GitHub error is a warning, never an exit 3',
    'pipeline issues sweep [--repo DIR]   -> {ok, released:[issue numbers], kept:[{issue, why}], warnings}',
    '  removes in-progress from an OPEN issue only when no open PR closes it, at least one closed unmerged PR does, and the label was last added',
    '  BEFORE that PR closed (a hand claim with no PR, or a claim whose label was removed and added again after the close, stays; only a PR by the owner, a member or a collaborator counts); a GitHub error is a warning, never an exit 3',
  ].join('\n'),
};

export async function run(argv, ctx) {
  const { values, positionals } = parseCommandArgs(argv, { pr: { type: 'string' }, repo: { type: 'string' } });
  const sub = positionals.length === 1 ? positionals[0] : null;
  if (sub !== 'claim' && sub !== 'sweep') throw new UsageError('usage: pipeline issues claim --pr N [--repo DIR] | pipeline issues sweep [--repo DIR]');
  if (sub === 'sweep') {
    if (values.pr !== undefined) throw new UsageError('usage: pipeline issues sweep [--repo DIR] (no --pr)');
    const gh = createGitHub({ cwd: commandCwd(values, ctx), env: ctx.env });
    return { exitCode: EXIT.OK, output: { ok: true, ...sweepClaims(gh) } };
  }
  const pr = intOption(values, 'pr', { required: true, min: 1 });
  const gh = createGitHub({ cwd: commandCwd(values, ctx), env: ctx.env });
  const { issues, warnings } = claimIssues(gh, pr);
  return { exitCode: EXIT.OK, output: { ok: true, claimed: issues, warnings } };
}
