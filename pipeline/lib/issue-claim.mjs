// The `in-progress` claim on the issues a PR closes (#1160): two terminals sometimes build the same issue, and the owner's rule is that
// an issue being built carries the label so picks skip it. `P issues claim --pr N` adds it right after the draft PR exists. It is only
// a mark: a merge closes the issue, and a PR parked still open keeps it. A PR closed UNMERGED strands it, so `sweepClaims` (`P issues sweep`,
// also run from the queue-sweep LaunchAgent at most every 6 h per repo, #1229) removes a mark whose only PRs closed unmerged after the label
// was last added by the author of such a closed PR, and only for closed PRs of THIS repository written by its OWNER, MEMBER or COLLABORATOR. After a removal the issue is read once more and the label put back if an open PR showed up meanwhile. A mark added by hand before any PR
// exists is never touched. A hand re-claim after a close needs a NEW label event: GitHub records none when the label is already on the issue,
// so remove and add it again (or run `P issues sweep` first, then claim).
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

// ---- the sweep: release a mark stranded by a PR that closed unmerged (#1229) ---------------------------------------------------------
const PAGE = 50;
const MAX_PAGES = 4; // 200 open claimed issues per run; more is a warning, the rest waits for a later run
const EVENTS = 50; // newest label events read per issue; a mark older than that is kept, never guessed at
const REFS = 20;

const ISSUE_FIELDS = `closedByPullRequestsReferences(first:${REFS},includeClosedPrs:true){totalCount nodes{number state merged closedAt authorAssociation repository{nameWithOwner} author{login}}}timelineItems(last:${EVENTS},itemTypes:[LABELED_EVENT]){pageInfo{hasPreviousPage}nodes{... on LabeledEvent{createdAt actor{login} label{name}}}}`;
const SWEEP_QUERY = `query ClaimSweep($owner:String!,$name:String!,$label:String!,$first:Int!,$after:String){repository(owner:$owner,name:$name){issues(first:$first,after:$after,states:OPEN,labels:[$label]){pageInfo{hasNextPage endCursor}nodes{number ${ISSUE_FIELDS}}}}}`;
// The single-issue read right before a removal.
const ISSUE_QUERY = `query ClaimIssue($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){number state ${ISSUE_FIELDS}}}}`;
// A closed PR counts toward a release only when it is THIS repository's and its author belongs to the repository (`authorAssociation` describes the author's
// role in the PR's own repository): on a public repo anyone can open a PR with `Closes #N` and close it.
const TRUSTED_AUTHORS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const PR_STATES = new Set(['OPEN', 'CLOSED', 'MERGED']);

const ms = (t) => { const v = Date.parse(t); return Number.isFinite(v) ? v : null; };

// The verdict for one issue node of the repository `slug` (owner/name): { release: true } or { release: false, why }.
export function claimVerdict(node, slug) {
  const refs = node?.closedByPullRequestsReferences;
  const prs = refs?.nodes ?? [];
  if (!refs || (refs.totalCount ?? prs.length) > prs.length) return { release: false, why: 'too many closing pull requests to read' };
  if (prs.length === 0) return { release: false, why: 'no pull request closes it (a hand claim)' };
  if (prs.some((p) => p === null || typeof p !== 'object' || !PR_STATES.has(p.state))) return { release: false, why: 'a closing pull request cannot be read' };
  if (prs.some((p) => p.state === 'OPEN')) return { release: false, why: 'an open pull request closes it' };
  if (prs.some((p) => p.state === 'MERGED' || p.merged === true)) return { release: false, why: 'a merged pull request closes it' };
  const own = String(slug).toLowerCase();
  const counted = prs.filter((p) => String(p.repository?.nameWithOwner).toLowerCase() === own && TRUSTED_AUTHORS.has(p.authorAssociation));
  if (counted.length === 0) return { release: false, why: 'no closed unmerged pull request of this repository by the owner, a member or a collaborator' };
  const closed = counted.map((p) => ms(p.closedAt));
  if (closed.includes(null)) return { release: false, why: 'a closed pull request has no readable close time' };
  const events = (node?.timelineItems?.nodes ?? [])
    .filter((e) => String(e?.label?.name).toLowerCase() === CLAIM_LABEL)
    .map((e) => ({ at: ms(e.createdAt), actor: e?.actor?.login ? String(e.actor.login).toLowerCase() : null }));
  if (events.length === 0 || events.some((e) => e.at === null)) {
    return { release: false, why: node?.timelineItems?.pageInfo?.hasPreviousPage ? `the ${CLAIM_LABEL} label event is older than the last ${EVENTS} label events` : `no ${CLAIM_LABEL} label event found` };
  }
  const newest = events.reduce((a, b) => (b.at > a.at ? b : a));
  if (newest.at >= Math.max(...closed)) return { release: false, why: 'the label was added after the last pull request closed (a fresh claim)' };
  // The claim must be the closed PR's own: ONE counted PR must be written by the label's actor AND have closed after the label event. A label someone else added
  // by hand (another person, even a collaborator) before an unrelated PR closed stays, and so does the author's own re-claim after her PR closed while another person's PR closed later.
  const authored = counted.some((p) => newest.actor !== null && p.author?.login && String(p.author.login).toLowerCase() === newest.actor && ms(p.closedAt) > newest.at);
  if (!authored) return { release: false, why: 'the label was added by someone other than the author of a pull request that closed after it' };
  return { release: true };
}

// -> { released: [issue numbers], kept: [{ issue, why }], warnings }. Never throws.
export function sweepClaims(gh) {
  const released = [];
  const kept = [];
  const warnings = [];
  const nodes = [];
  let owner;
  let name;
  let slug;
  try {
    ({ owner, name } = gh.repo());
    slug = `${owner}/${name}`;
    let after = null;
    for (let page = 0; ; page += 1) {
      if (page >= MAX_PAGES) {
        warnings.push(`${CLAIM_LABEL}: more than ${MAX_PAGES * PAGE} claimed issues, the rest wait for a later sweep`);
        break;
      }
      const conn = gh.graphql(SWEEP_QUERY, { owner, name, label: CLAIM_LABEL, first: PAGE, after })?.repository?.issues;
      if (!conn || !Array.isArray(conn.nodes)) throw new Error('GraphQL reply has no issues connection');
      nodes.push(...conn.nodes);
      const next = conn.pageInfo?.endCursor;
      if (!conn.pageInfo?.hasNextPage) break;
      if (!next || next === after) throw new Error('GraphQL pagination did not advance');
      after = next;
    }
  } catch (err) {
    warnings.push(`${CLAIM_LABEL}: could not list the claimed issues: ${clip(err)}`);
    return { released, kept, warnings };
  }
  for (const node of nodes) {
    const n = node?.number;
    if (!Number.isInteger(n) || n <= 0) continue;
    const v = claimVerdict(node, slug);
    if (!v.release) {
      kept.push({ issue: n, why: v.why });
      continue;
    }
    // GitHub has no compare-and-remove for a label, so the page read above can be stale (a replacement PR opened, the label re-added): read THIS
    // issue again right before the edit and release only if the fresh read still says so. That narrows the window to one round trip; it cannot close it.
    try {
      const fresh = gh.graphql(ISSUE_QUERY, { owner, name, number: n })?.repository?.issue;
      const again = fresh?.state === 'OPEN' ? claimVerdict(fresh, slug) : { release: false, why: 'the issue changed since it was listed' };
      if (!again.release) {
        kept.push({ issue: n, why: `changed since it was listed: ${again.why}` });
        continue;
      }
      gh.removeIssueLabel(n, CLAIM_LABEL);
      // A claim made on an issue that still carries the label adds no event, so the removal may have erased a live one that the re-read above could not see.
      // Any replacement PR exists before its claim runs: read once more, and put the label back when an open closing PR shows.
      let back = false;
      try {
        const after = gh.graphql(ISSUE_QUERY, { owner, name, number: n })?.repository?.issue;
        back = (after?.closedByPullRequestsReferences?.nodes ?? []).some((p) => p?.state === 'OPEN');
        if (back) {
          gh.addIssueLabel(n, CLAIM_LABEL);
          kept.push({ issue: n, why: 're-added: an open PR appeared during removal' });
        }
      } catch (err) {
        warnings.push(`${CLAIM_LABEL}: removed the label from issue #${n} but could not check for, or restore after, a new pull request: ${clip(err)}`);
      }
      if (!back) released.push(n);
    } catch (err) {
      warnings.push(`${CLAIM_LABEL}: could not remove the label from issue #${n}: ${clip(err)}`);
    }
  }
  return { released, kept, warnings };
}
