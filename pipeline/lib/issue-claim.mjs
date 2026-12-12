// The `in-progress` claim on the issues a PR closes (#1160): two terminals sometimes build the same issue, and the owner's rule is that
// an issue being built carries the label so picks skip it. `P issues claim --pr N` adds it right after the draft PR exists. It is only
// a mark: a merge closes the issue, and a PR parked still open keeps it. A PR closed UNMERGED strands it, so `sweepClaims` (`P issues sweep`,
// also run from the queue-sweep LaunchAgent at most every 6 h per repo, #1229) removes a mark whose only PRs closed unmerged after the label
// was last added; a mark added by hand before any PR exists, or re-added after the close, is never touched.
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

const SWEEP_QUERY = `query ClaimSweep($owner:String!,$name:String!,$label:String!,$first:Int!,$after:String){repository(owner:$owner,name:$name){issues(first:$first,after:$after,states:OPEN,labels:[$label]){pageInfo{hasNextPage endCursor}nodes{number closedByPullRequestsReferences(first:${REFS},includeClosedPrs:true){totalCount nodes{number state merged closedAt}}timelineItems(last:${EVENTS},itemTypes:[LABELED_EVENT]){pageInfo{hasPreviousPage}nodes{... on LabeledEvent{createdAt label{name}}}}}}}}`;

const ms = (t) => { const v = Date.parse(t); return Number.isFinite(v) ? v : null; };

// The verdict for one issue node: { release: true } or { release: false, why }.
export function claimVerdict(node) {
  const refs = node?.closedByPullRequestsReferences;
  const prs = refs?.nodes ?? [];
  if (!refs || (refs.totalCount ?? prs.length) > prs.length) return { release: false, why: 'too many closing pull requests to read' };
  if (prs.length === 0) return { release: false, why: 'no pull request closes it (a hand claim)' };
  if (prs.some((p) => p?.state === 'OPEN')) return { release: false, why: 'an open pull request closes it' };
  if (prs.some((p) => p?.state === 'MERGED' || p?.merged === true)) return { release: false, why: 'a merged pull request closes it' };
  const closed = prs.filter((p) => p?.state === 'CLOSED').map((p) => ms(p.closedAt));
  if (closed.length === 0 || closed.includes(null)) return { release: false, why: 'no readable closed unmerged pull request' };
  const events = node?.timelineItems?.nodes ?? [];
  const labelled = events.filter((e) => e?.label?.name === CLAIM_LABEL).map((e) => ms(e.createdAt));
  if (labelled.length === 0 || labelled.includes(null)) {
    return { release: false, why: node?.timelineItems?.pageInfo?.hasPreviousPage ? `the ${CLAIM_LABEL} label event is older than the last ${EVENTS} label events` : `no ${CLAIM_LABEL} label event found` };
  }
  if (Math.max(...labelled) >= Math.max(...closed)) return { release: false, why: 'the label was added after the last pull request closed (a fresh claim)' };
  return { release: true };
}

// -> { released: [issue numbers], kept: [{ issue, why }], warnings }. Never throws.
export function sweepClaims(gh) {
  const released = [];
  const kept = [];
  const warnings = [];
  const nodes = [];
  try {
    const { owner, name } = gh.repo();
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
    const v = claimVerdict(node);
    if (!v.release) {
      kept.push({ issue: n, why: v.why });
      continue;
    }
    try {
      gh.removeIssueLabel(n, CLAIM_LABEL);
      released.push(n);
    } catch (err) {
      warnings.push(`${CLAIM_LABEL}: could not remove the label from issue #${n}: ${clip(err)}`);
    }
  }
  return { released, kept, warnings };
}
