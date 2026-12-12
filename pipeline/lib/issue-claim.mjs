// The `in-progress` claim on the issues a PR closes (#1160): two terminals sometimes build the same issue, and the owner's rule is that
// an issue being built carries the label so picks skip it. `P issues claim --pr N` adds it right after the draft PR exists; `P summary`
// removes it for the outcomes that stop the build without a merge. A merge closes the issue, so nothing is released there.
// Best effort by design: a GitHub error (a missing label, a rate limit, an unreadable PR) is a warning, never a failed step.

export const CLAIM_LABEL = 'in-progress';

// Outcomes where the build is parked, closed unmerged or abandoned. NOT awaiting-owner-merge (still the PR's issue, waiting for the
// owner), merged / merged-externally (the merge closes the issue), awaiting-review (the run resumes) or the prod-watch outcomes.
export const RELEASE_OUTCOMES = Object.freeze(['blocked', 'needs-human', 'stopped', 'closed']);

const clip = (err) => String(err?.stderr || err?.message || err).trim().split('\n')[0].slice(0, 200);

// The issue numbers in the PR's own repository (a closing reference to another repository is never labelled).
function ownIssues(gh, pr) {
  const slug = gh.repo().slug.toLowerCase();
  const nums = (gh.prClosingIssues(pr) ?? [])
    .filter((r) => `${r?.repository?.owner?.login}/${r?.repository?.name}`.toLowerCase() === slug && Number.isInteger(r?.number) && r.number > 0)
    .map((r) => r.number);
  return [...new Set(nums)];
}

// True when ANOTHER open PR still closes the issue (its claim is that PR's, not ours to remove). A closing PR in another repository cannot be
// read cheaply: it counts as open, so the label stays (even one with this PR's number).
function heldByOtherPr(gh, issue, pr) {
  const slug = gh.repo().slug.toLowerCase();
  return gh.issueClosingPrs(issue).some((r) => {
    if (`${r?.repository?.owner?.login}/${r?.repository?.name}`.toLowerCase() !== slug) return true;
    if (r?.number === pr) return false;
    return gh.prView(r.number, ['state']).state === 'OPEN';
  });
}

// `recorded`: the issues the claim labelled (the run record's `claimed`). A release takes exactly that list, even an empty one; only without a record
// (undefined) it falls back to the issues the PR body names now. A release skips an issue another open PR closes and keeps the label when that cannot be read.
// -> { issues: [labels changed], warnings, settled: [issues the release is finished with: changed or held by another PR; a failed one is not],
//      targets: the list worked on (undefined when the PR body could not be read) }
function relabel(gh, pr, verb, edit, { recorded, release = false, restore } = {}) {
  const done = [];
  const settled = [];
  const warnings = [];
  let targets = recorded;
  if (targets === undefined) {
    try {
      targets = ownIssues(gh, pr);
    } catch (err) {
      warnings.push(`${CLAIM_LABEL}: could not read the issues PR #${pr} closes: ${clip(err)}`);
    }
  }
  for (const n of new Set(targets ?? [])) {
    try {
      if (release && heldByOtherPr(gh, n, pr)) {
        settled.push(n);
        continue;
      }
      edit(n, CLAIM_LABEL);
      // A claim by another PR can land between the check above and the removal: look again and put the label back (best effort, GitHub has no conditional edit).
      if (release && heldByOtherPr(gh, n, pr)) {
        restore(n, CLAIM_LABEL);
        settled.push(n);
        continue;
      }
      done.push(n);
      settled.push(n);
    } catch (err) {
      warnings.push(`${CLAIM_LABEL}: could not ${verb} issue #${n}: ${clip(err)}${/not found/i.test(String(err?.stderr)) ? ' (run `P labels ensure`)' : ''}`);
    }
  }
  // restore(only): puts the label back on the issues this release took it from (only those in `only`, when given), for when the record write that was to say so fails (best effort, never throws).
  const restoreAll = (only) => {
    for (const n of done) {
      if (only !== undefined && !only.includes(n)) continue;
      try { restore?.(n, CLAIM_LABEL); } catch { /* best effort */ }
    }
  };
  // reclaimed(): the issues this release took the label from that carry it again (a claim of the same PR landed since); an unreadable issue counts as not reclaimed.
  const reclaimed = () => done.filter((n) => {
    try { return gh.issueLabels(n).includes(CLAIM_LABEL); } catch { return false; }
  });
  return { issues: done, warnings, settled, targets, restore: restoreAll, reclaimed };
}

export const claimIssues = (gh, pr) => relabel(gh, pr, 'add the label to', (n, l) => gh.addIssueLabel(n, l));
export const releaseIssues = (gh, pr, recorded) => relabel(gh, pr, 'remove the label from', (n, l) => gh.removeIssueLabel(n, l), { recorded, release: true, restore: (n, l) => gh.addIssueLabel(n, l) });
