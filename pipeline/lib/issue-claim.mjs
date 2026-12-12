// The `in-progress` claim on the issues a PR closes (#1160): two terminals sometimes build the same issue, and the owner's rule is that
// an issue being built carries the label so picks skip it. `P issues claim --pr N` adds it right after the draft PR exists. It is only
// a mark: a merge closes the issue, and for a parked or closed PR the label is removed by hand (`gh issue edit N --remove-label in-progress`).
// Best effort by design: a GitHub error (a missing label, a rate limit, an unreadable PR) is a warning, never a failed step.

export const CLAIM_LABEL = 'in-progress';

const clip = (err) => String(err?.stderr || err?.message || err).trim().split('\n')[0].slice(0, 200);

// The issue numbers in the PR's own repository (a closing reference to another repository is never labelled).
function ownIssues(gh, pr) {
  const slug = gh.repo().slug.toLowerCase();
  const nums = (gh.prClosingIssues(pr) ?? [])
    .filter((r) => `${r?.repository?.owner?.login}/${r?.repository?.name}`.toLowerCase() === slug && Number.isInteger(r?.number) && r.number > 0)
    .map((r) => r.number);
  return [...new Set(nums)];
}

// -> { issues: [issues that got the label], warnings }
export function claimIssues(gh, pr) {
  const issues = [];
  const warnings = [];
  let targets = [];
  try {
    targets = ownIssues(gh, pr);
  } catch (err) {
    warnings.push(`${CLAIM_LABEL}: could not read the issues PR #${pr} closes: ${clip(err)}`);
  }
  for (const n of targets) {
    try {
      gh.addIssueLabel(n, CLAIM_LABEL);
      issues.push(n);
    } catch (err) {
      warnings.push(`${CLAIM_LABEL}: could not add the label to issue #${n}: ${clip(err)}${/not found/i.test(String(err?.stderr)) ? ' (run `P labels ensure`)' : ''}`);
    }
  }
  return { issues, warnings };
}
