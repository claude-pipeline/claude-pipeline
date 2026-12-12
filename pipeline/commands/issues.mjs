// `pipeline issues claim --pr N`: puts the `in-progress` label on every issue the PR closes (its `Closes #N.` lines), so a second
// terminal's pick skips an issue that is already being built. The release is done by `pipeline summary` (park / close outcomes).
import { EXIT, UsageError, intOption, parseCommandArgs } from '../lib/cli.mjs';
import { createGitHub, commandCwd } from '../lib/github.mjs';
import { claimIssues } from '../lib/issue-claim.mjs';
import { hostname } from 'node:os';
import { applyCheckpoint } from '../lib/run-record.mjs';
import { VIEW_FIELDS, baseRecordFor, writeRunRecord } from '../lib/run-progress.mjs';
import { readSummaryComment } from '../lib/summary-comment.mjs';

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
  // The claimed numbers go into the PR's run record (the summary comment) so `pipeline summary` can release them even if the PR body changes; best effort, a warning at most.
  if (issues.length > 0) {
    try {
      const view = gh.prView(pr, [...VIEW_FIELDS]);
      const build = (fresh) => {
        const b = baseRecordFor(fresh, { repo: gh.repo().slug, pr, branch: view.headRefName, baseRef: view.baseRefName, head: view.headRefOid, repoName: (old) => gh.apiText(`repos/${old}`, '.full_name') });
        return applyCheckpoint(b.record, { claimed: issues }, { host: hostname(), now: Date.now() });
      };
      writeRunRecord(gh, pr, { record: build, firstRead: readSummaryComment(gh, pr, { prNode: view.id }), retry: true, prNode: view.id });
    } catch (err) {
      warnings.push(`in-progress: the claim was not recorded, so a later release covers only the issues the PR body names then: ${String(err?.stderr || err?.message || err).trim().split('\n')[0].slice(0, 200)}`);
    }
  }
  return { exitCode: EXIT.OK, output: { ok: true, claimed: issues, warnings } };
}
