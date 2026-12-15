// #711: before `P merge` runs the merge command (or enqueues), every open PR stacked on this one (its base = this PR's head branch) is
// pointed at this PR's own base. A squash merge plus the head branch's delete would otherwise close the stacked PR or leave it on a branch
// that is gone. Fail closed: a list that cannot be read or a retarget GitHub refuses is a reason, and the caller refuses before merging
// (nothing merged; the PRs already retargeted stay on the base, which is where they belong once this one lands).
// A PR from a fork is skipped: its head branch lives in another repository, so no PR here is stacked on it.
//
// -> { retargeted: [numbers] } | { problem: '<reason>' }
export function retargetStacked({ gh, pr }) {
  let view;
  try {
    view = gh.prView(pr, ['headRefOid', 'headRefName', 'baseRefName', 'isCrossRepository']);
  } catch (err) {
    return { problem: `could not read the PR's branches to look for PRs stacked on it (${short(err)}): nothing was merged` };
  }
  if (view?.isCrossRepository === true) return { retargeted: [] };
  const head = view?.headRefName;
  const base = view?.baseRefName;
  if (typeof head !== 'string' || !head || typeof base !== 'string' || !base) {
    return { problem: `could not read the PR's branches to look for PRs stacked on it: nothing was merged` };
  }
  let stacked;
  try {
    stacked = gh.openPrsOnBase(head).filter((n) => n !== Number(pr));
  } catch (err) {
    return { problem: `could not list the open PRs stacked on ${head} (${short(err)}): nothing was merged` };
  }
  const retargeted = [];
  for (const n of stacked) {
    try {
      gh.retargetPr(n, base);
    } catch (err) {
      const done = retargeted.length > 0 ? ` (already moved to ${base}: ${retargeted.map((x) => `#${x}`).join(', ')})` : '';
      return { problem: `could not point stacked PR #${n} at ${base} before merging (${short(err)})${done}: nothing was merged; retarget it by hand or run this merge again` };
    }
    retargeted.push(n);
  }
  return { retargeted };
}

const short = (err) => String(err?.message ?? err).split('\n')[0].slice(0, 160);
