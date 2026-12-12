// `pipeline issues claim --pr N`: puts the `in-progress` label on every issue the PR closes (its `Closes #N.` lines), so a second
// terminal's pick skips an issue that is already being built. The release is done by `pipeline summary` (park / close outcomes).
import { EXIT, UsageError, intOption, parseCommandArgs } from '../lib/cli.mjs';
import { createGitHub, commandCwd } from '../lib/github.mjs';
import { claimIssues } from '../lib/issue-claim.mjs';

export const meta = {
  summary: 'label the issues a PR closes as in-progress',
  usage: [
    'pipeline issues claim --pr N [--repo DIR]   -> {ok, claimed:[issue numbers], warnings}',
    '  adds the in-progress label to each issue GitHub lists as closed by the PR (closing references in the PR\'s own repository only);',
    '  a GitHub error is a warning, never an exit 3 (`pipeline summary` removes the label again when the run parks, stops or the PR is closed unmerged)',
  ].join('\n'),
};

export async function run(argv, ctx) {
  const { values, positionals } = parseCommandArgs(argv, { pr: { type: 'string' }, repo: { type: 'string' } });
  if (positionals.length !== 1 || positionals[0] !== 'claim') throw new UsageError('usage: pipeline issues claim --pr N [--repo DIR]');
  const pr = intOption(values, 'pr', { required: true, min: 1 });
  const gh = createGitHub({ cwd: commandCwd(values, ctx), env: ctx.env });
  const { issues, warnings } = claimIssues(gh, pr);
  return { exitCode: EXIT.OK, output: { ok: true, claimed: issues, warnings } };
}
