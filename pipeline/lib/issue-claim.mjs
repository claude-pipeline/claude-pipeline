// The `in-progress` claim on the issues being built (#1160): two terminals sometimes build the same issue, and the owner's rule is that
// an issue being built carries the label so picks skip it. `P issues claim --issue N` adds it when the build starts (#1230), and
// `P issues claim --pr N` right after the draft PR exists (every issue the PR closes). It is only
// a mark: a merge closes the issue, and a PR parked still open keeps it. A PR closed UNMERGED strands it, so `sweepClaims` (`P issues sweep`,
// also run from the queue-sweep LaunchAgent at most every 6 h per repo, #1229) removes a mark whose only PRs closed unmerged after the label
// was last added by the author of such a closed PR, and only for closed PRs of THIS repository written by its OWNER, MEMBER or COLLABORATOR.
// An open PR of this repository that mentions the issue keeps the mark too: a replacement PR may have no closing reference (#1231).
// After a removal the issue is read once more; the removal stands only when that read is complete (every closing PR readable, none open) and shows no
// open PR of this repository that mentions the issue, else the label is put back (#1270). A put-back is itself a label event under the sweep's account, so it posts ONE comment that starts with RESTORE_MARKER;
// a later sweep drops a label event that such a comment (same login, within RESTORE_WINDOW_MS after it) marks as a restore and judges the issue by
// the claim made before it (#1271). The marker is posted only for a put-back caused by an open PR when NONE of the open closing PRs is the sweep's own
// (this repository, a trusted association, the sweep's login; a PR that only mentions the issue is not a closing PR), and only when the post-removal read shows the label off (else the put-back counts as a claim);
// the residual is a same-login hand claim inside the one round trip between that read and the add while only other people's replacement PRs are open,
// like the one before the removal. A mark added by hand before any PR
// exists is never touched. A start claim (its label event is followed by its own START_MARKER comment) is also released after 24 h when no open or
// merged PR closes the issue, closed ones in its history or not, and a complete read shows no open PR of this repository that mentions it (#1231).
// A hand re-claim after a close needs a NEW label event: GitHub records none when the label is already on the issue,
// so remove and add it again (or run `P issues sweep` first, then claim).
// Best effort by design: a GitHub error (a missing label, a rate limit, an unreadable PR) is a warning, never a failed step.
import { closingNumbers } from './closing-keywords.mjs';
import { openPrsTouching } from './github.mjs';
import { locationProblem } from './triage.mjs';

export const CLAIM_LABEL = 'in-progress';
// The hidden first line of the one comment a restore posts; the verdict trusts it only from the label event's own actor.
export const RESTORE_MARKER = '<!-- claude-pipeline:claim-restored -->';
// The hidden first line of the comment a start claim posts; without it (a label added by hand) no label is released by age.
export const START_MARKER = '<!-- claude-pipeline:claim-start -->';
const START_HOLD_MS = 24 * 60 * 60 * 1000;
const RESTORE_WINDOW_MS = 120_000;
const COMMENTS = 10;
const LABELS = 20;

const clip = (err) => String(err?.stderr || err?.message || err).trim().split('\n')[0].slice(0, 200);

// The issue numbers in the PR's own repository (a closing reference to another repository is never labelled).
function ownIssues(refs, slug) {
  const nums = (refs ?? [])
    .filter((r) => `${r?.repository?.owner?.login}/${r?.repository?.name}`.toLowerCase() === slug.toLowerCase() && Number.isInteger(r?.number) && r.number > 0)
    .map((r) => r.number);
  return [...new Set(nums)];
}

// -> true when the issue got the label; a failure is a warning.
function addClaim(gh, n, warnings) {
  try {
    gh.addIssueLabel(n, CLAIM_LABEL);
    return true;
  } catch (err) {
    warnings.push(`${CLAIM_LABEL}: could not add the label to issue #${n}: ${clip(err)}${/not found/i.test(String(err?.stderr)) ? ' (run `P labels ensure`)' : ''}`);
    return false;
  }
}

// -> { issues: [issues that got the label], warnings }
export function claimIssues(gh, pr) {
  const issues = [];
  const warnings = [];
  let targets = [];
  try {
    const { slug } = gh.repo();
    const view = gh.prView(pr, ['closingIssuesReferences', 'body']);
    targets = ownIssues(view?.closingIssuesReferences, slug);
    // GitHub records no closing reference for a PR on a non-default base, or for the later numbers of "Closes #1, #2": say so, never guess (#1231).
    const unlisted = closingNumbers(view?.body, slug).filter((n) => !targets.includes(n));
    if (unlisted.length > 0) {
      warnings.push(`${CLAIM_LABEL}: the body of PR #${pr} says it closes ${unlisted.map((n) => `#${n}`).join(', ')}, but GitHub lists no closing reference for ${unlisted.length === 1 ? 'it' : 'them'}, so this command did not claim ${unlisted.length === 1 ? 'it' : 'them'}; unless the label is already on from the start of the build, run \`P issues claim --issue ${unlisted.join(',')}\``);
    }
  } catch (err) {
    warnings.push(`${CLAIM_LABEL}: could not read the issues PR #${pr} closes: ${clip(err)}`);
  }
  for (const n of targets) if (addClaim(gh, n, warnings)) issues.push(n);
  return { issues, warnings };
}

const EVENTS = 50; // newest label events (and cross-references) read per issue; a mark older than that is kept, never guessed at
const LABEL_EVENTS = `timelineItems(last:${EVENTS},itemTypes:[LABELED_EVENT]){pageInfo{hasPreviousPage}nodes{... on LabeledEvent{createdAt actor{login} label{name}}}}`;
// GitHub allows 100 labels on an issue, so this list is never partial.
const START_QUERY = `query ClaimStart($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issueOrPullRequest(number:$number){__typename ... on Issue{state labels(first:100){nodes{name}}${LABEL_EVENTS}}}}}`;
const NO_SUCH_NUMBER = /Could not resolve to an issue or pull request with the number/i;

const isClaim = (name) => String(name).toLowerCase() === CLAIM_LABEL;

// The start claim (`claim --issue`, #1230), before the build. All or nothing on the first read of every issue: any already labelled, closed or no
// issue means none is claimed. An issue that could not be read is skipped with a warning. Each issue is read again right before its add, and one
// no longer free stops the call there (the labels already added stay, in `claimed`). GitHub has no compare-and-set for a label, so a window of
// one round trip stays: two terminals that both read an issue unlabelled both claim it.
// -> { taken: [{issue, by, at}], notOpen: [{issue, why}], free: [issues read open and unlabelled, not claimed on a refusal], claimed: [issues], warnings }
export function claimAtStart(gh, numbers) {
  const taken = [];
  const notOpen = [];
  const free = [];
  const claimed = [];
  const warnings = [];
  const out = { taken, notOpen, free, claimed, warnings };
  let owner;
  let name;
  try {
    ({ owner, name } = gh.repo());
  } catch (err) {
    warnings.push(`${CLAIM_LABEL}: could not read the repository, nothing is claimed: ${clip(err)}`);
    return out;
  }
  // -> true when the issue reads open and unlabelled; else it went to `taken` or `notOpen`, or could not be read (a warning).
  const isFree = (n) => {
    try {
      const item = gh.graphql(START_QUERY, { owner, name, number: n })?.repository?.issueOrPullRequest;
      if (item?.__typename === 'PullRequest') {
        notOpen.push({ issue: n, why: 'a pull request, not an issue' });
        return false;
      }
      if (item?.__typename !== 'Issue' || !Array.isArray(item.labels?.nodes)) throw new Error('the reply holds no readable issue');
      if (item.state !== 'OPEN') notOpen.push({ issue: n, why: 'closed' });
      else if (item.labels.nodes.some((l) => isClaim(l?.name))) {
        const last = (item.timelineItems?.nodes ?? []).filter((e) => isClaim(e?.label?.name)).at(-1);
        taken.push({ issue: n, by: last?.actor?.login ?? null, at: last?.createdAt ?? null });
      } else return true;
    } catch (err) {
      if (NO_SUCH_NUMBER.test(String(err?.stderr))) notOpen.push({ issue: n, why: 'no issue or pull request has this number' });
      else warnings.push(`${CLAIM_LABEL}: could not read issue #${n}, so it is not claimed: ${clip(err)}`);
    }
    return false;
  };
  const refused = () => taken.length > 0 || notOpen.length > 0;
  for (const n of numbers) if (isFree(n)) free.push(n);
  if (refused()) return out;
  for (const n of free) {
    // The first read can be many calls old by now, and adding a label that is already on succeeds: read this issue again.
    if (!isFree(n)) {
      if (!refused()) continue;
      out.free = free.filter((f) => f !== n && !claimed.includes(f));
      return out;
    }
    if (!addClaim(gh, n, warnings)) continue;
    claimed.push(n);
    try {
      gh.createComment(n, `${START_MARKER}\nA pipeline session started building this issue, so picks skip it.`);
    } catch (err) {
      warnings.push(`${CLAIM_LABEL}: claimed issue #${n} but could not post the start comment, so it counts as a hand claim (the sweep never releases it): ${clip(err)}`);
    }
  }
  return out;
}

// ---- "already fixed?": what may already answer an issue just claimed -----------------------------------------------------------------
const FOUND_MAX = 5;
const HISTORY_QUERY = `query ClaimHistory($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){body createdAt timelineItems(last:${EVENTS},itemTypes:[CROSS_REFERENCED_EVENT]){nodes{... on CrossReferencedEvent{source{... on PullRequest{number merged mergedAt repository{nameWithOwner}}}}}}}}}`;

// The file of the body's `Location:` line, without its line number; null when there is none. The body is untrusted text: only a clean repository path is taken,
// never one that could read as an option or as pathspec magic. A filed body holds every `@` followed by a zero-width space (codex.mjs#defuseMarkdown), which no path has.
function locationFile(body) {
  const m = /^Location:[ \t]*(?:`([^`\r\n]+)`|([^\s`]+))[ \t]*\r?$/m.exec(String(body ?? ''));
  const file = (m?.[1] ?? m?.[2] ?? '').replace(/@\u200B/g, '@').replace(/:\d+(?:-\d+)?$/, '');
  return locationProblem(file) === null && !/^[-:]|[\x00-\x1f]/.test(file) ? file : null;
}

// The PR whose review filed this issue (the marker of `followups create`), else null: it left the finding open, so its own merge is no sign of a fix.
const originPr = (body) => Number(/^<!-- claude-pipeline:followup pr=(\d+) /.exec(String(body ?? ''))?.[1] ?? NaN) || null;

// Read AFTER the claim, and only a hint: every failure is a warning, never a refusal and never an undone claim.
// -> { maybeFixed: [{issue, prs:[n], commits:[{sha, subject}]}], fold: [{issue, prs:[n]}], warnings }
export function priorWork(gh, issues) {
  const maybeFixed = [];
  const fold = [];
  const warnings = [];
  const warn = (what, err) => warnings.push(`${CLAIM_LABEL}: ${what}: ${clip(err)}`);
  const read = [];
  for (const issue of issues) {
    try {
      const { owner, name, slug } = gh.repo();
      const item = gh.graphql(HISTORY_QUERY, { owner, name, number: issue })?.repository?.issue;
      if (!item) throw new Error('the reply holds no readable issue');
      const origin = originPr(item.body);
      const merged = (item.timelineItems?.nodes ?? []).map((e) => e?.source)
        .filter((p) => p?.merged === true && Number.isInteger(p.number) && p.number !== origin && String(p.repository?.nameWithOwner).toLowerCase() === slug.toLowerCase())
        .sort((a, b) => String(b.mergedAt).localeCompare(String(a.mergedAt)));
      read.push({ issue, slug, prs: [...new Set(merged.map((p) => p.number))].slice(0, FOUND_MAX), origin, file: locationFile(item.body), since: ms(item.createdAt) });
    } catch (err) {
      warn(`could not check whether issue #${issue} is already fixed`, err);
    }
  }
  const withFile = read.filter((r) => r.file !== null);
  for (const r of read) {
    let commits = [];
    if (r.file !== null && r.since !== null) {
      try {
        // The default branch of the repository the history was read from, never of a local remote: a fork's `origin` holds other commits.
        // One more than is shown: the squash commit of the PR that filed the issue ("… (#N)") is left out.
        const list = gh.api('GET', `repos/${r.slug}/commits?path=${encodeURIComponent(r.file)}&since=${encodeURIComponent(new Date(r.since).toISOString())}&per_page=${FOUND_MAX + 1}`);
        if (!Array.isArray(list)) throw new Error('the commit list reply was not a list');
        commits = list.map((c) => ({ sha: c?.sha, subject: String(c?.commit?.message ?? '').split(/\r?\n/)[0] }))
          .filter((c) => r.origin === null || !c.subject.endsWith(`(#${r.origin})`)).slice(0, FOUND_MAX)
          .map((c) => ({ ...c, subject: c.subject.slice(0, 200) })); // cut only now: the `(#N)` sits at the end of a long subject
      } catch (err) {
        warn(`could not read the commits that change the file of issue #${r.issue}`, err);
      }
    }
    if (r.prs.length > 0 || commits.length > 0) maybeFixed.push({ issue: r.issue, prs: r.prs, commits });
  }
  try {
    const open = openPrsTouching(gh, withFile.map((r) => r.file));
    warnings.push(...open.warnings);
    for (const r of withFile) if (open.byFile.has(r.file)) fold.push({ issue: r.issue, prs: open.byFile.get(r.file) });
  } catch (err) {
    warn('could not check which open PRs change the same files', err);
  }
  return { maybeFixed, fold, warnings };
}

// ---- the sweep: release a mark stranded by a PR that closed unmerged (#1229) ---------------------------------------------------------
const PAGE = 50;
const MAX_PAGES = 4; // 200 open claimed issues per run; more is a warning, the rest waits for a later run
const REFS = 20;

const ISSUE_FIELDS = `closedByPullRequestsReferences(first:${REFS},includeClosedPrs:true){totalCount nodes{number state merged closedAt authorAssociation repository{nameWithOwner} author{login}}}${LABEL_EVENTS}mentions:timelineItems(last:${EVENTS},itemTypes:[CROSS_REFERENCED_EVENT]){pageInfo{hasPreviousPage}nodes{... on CrossReferencedEvent{source{__typename ... on PullRequest{state repository{nameWithOwner}}}}}}labels(first:${LABELS}){totalCount nodes{name}}comments(last:${COMMENTS}){nodes{createdAt author{login} body}}`;
const SWEEP_QUERY = `query ClaimSweep($owner:String!,$name:String!,$label:String!,$first:Int!,$after:String){repository(owner:$owner,name:$name){issues(first:$first,after:$after,states:OPEN,labels:[$label]){pageInfo{hasNextPage endCursor}nodes{number ${ISSUE_FIELDS}}}}}`;
// The single-issue read right before a removal.
const ISSUE_QUERY = `query ClaimIssue($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){number state ${ISSUE_FIELDS}}}}`;
// A closed PR counts toward a release only when it is THIS repository's and its author belongs to the repository (`authorAssociation` describes the author's
// role in the PR's own repository): on a public repo anyone can open a PR with `Closes #N` and close it.
const TRUSTED_AUTHORS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const PR_STATES = new Set(['OPEN', 'CLOSED', 'MERGED']);

const ms = (t) => { const v = Date.parse(t); return Number.isFinite(v) ? v : null; };

// true: an open PR of the repository `slug` mentions the issue (any base or keyword); false: a complete read shows none; null: it cannot be told.
// A PR of another repository never holds: anyone can open one and leave it open.
function openMention(node, slug) {
  const m = node?.mentions;
  if (!m || !Array.isArray(m.nodes)) return null;
  const sources = m.nodes.map((e) => e?.source);
  const repoOf = (s) => (typeof s?.repository?.nameWithOwner === 'string' ? s.repository.nameWithOwner.toLowerCase() : null);
  if (sources.some((s) => s?.__typename === 'PullRequest' && s.state === 'OPEN' && repoOf(s) === slug.toLowerCase())) return true;
  const readable = (s) => s?.__typename === 'Issue' || (s?.__typename === 'PullRequest' && PR_STATES.has(s.state) && repoOf(s) !== null);
  return m.pageInfo?.hasPreviousPage === false && sources.every(readable) ? false : null;
}

// The verdict for one issue node of the repository `slug` (owner/name): { release: true, start? } or { release: false, why }.
// `start`: released as an abandoned start claim, so the read after the removal must also be able to read all the mentions.
export function claimVerdict(node, slug, { now = Date.now() } = {}) {
  const refs = node?.closedByPullRequestsReferences;
  const prs = refs?.nodes ?? [];
  if (!refs || (refs.totalCount ?? prs.length) > prs.length) return { release: false, why: 'too many closing pull requests to read' };
  // A comment of the pipeline's own, by the label event's actor, right after that event.
  const followedBy = (marker) => {
    const found = (Array.isArray(node?.comments?.nodes) ? node.comments.nodes : [])
      .filter((c) => c !== null && typeof c === 'object' && typeof c.body === 'string' && c.body.startsWith(marker) && c.author?.login)
      .map((c) => ({ at: ms(c.createdAt), by: String(c.author.login).toLowerCase() }));
    return (e) => e.at !== null && e.actor !== null && found.some((m) => m.by === e.actor && m.at !== null && m.at >= e.at && m.at - e.at <= RESTORE_WINDOW_MS);
  };
  // A label event the sweep itself made by putting the label back is not a claim (#1271).
  const isRestore = followedBy(RESTORE_MARKER);
  const events = (node?.timelineItems?.nodes ?? [])
    .filter((e) => isClaim(e?.label?.name))
    .map((e) => ({ at: ms(e.createdAt), actor: e?.actor?.login ? String(e.actor.login).toLowerCase() : null }))
    .filter((e) => !isRestore(e));
  const newest = events.length === 0 || events.some((e) => e.at === null) ? null : events.reduce((a, b) => (b.at > a.at ? b : a));
  // An abandoned start claim: the newest claim carries the start marker, is over 24 h old, and no open PR of this repository mentions the issue (a complete read).
  const abandoned = () => newest !== null && followedBy(START_MARKER)(newest) && now - newest.at > START_HOLD_MS && openMention(node, slug) === false;
  const startRelease = { release: true, start: true };
  if (prs.length === 0) return abandoned() ? startRelease : { release: false, why: 'no pull request closes it (a hand claim)' };
  if (prs.some((p) => p === null || typeof p !== 'object' || !PR_STATES.has(p.state))) return { release: false, why: 'a closing pull request cannot be read' };
  if (prs.some((p) => p.state === 'OPEN')) return { release: false, why: 'an open pull request closes it' };
  if (prs.some((p) => p.state === 'MERGED' || p.merged === true)) return { release: false, why: 'a merged pull request closes it' };
  // Every closing PR closed unmerged. Where the closed-PR rule keeps the label, an abandoned start claim is still released: a retried issue has such a history.
  const keep = (why) => (abandoned() ? startRelease : { release: false, why });
  const own = String(slug).toLowerCase();
  const counted = prs.filter((p) => String(p.repository?.nameWithOwner).toLowerCase() === own && TRUSTED_AUTHORS.has(p.authorAssociation));
  if (counted.length === 0) return keep('no closed unmerged pull request of this repository by the owner, a member or a collaborator');
  const closed = counted.map((p) => ms(p.closedAt));
  if (closed.includes(null)) return keep('a closed pull request has no readable close time');
  if (newest === null) {
    return { release: false, why: node?.timelineItems?.pageInfo?.hasPreviousPage ? `the ${CLAIM_LABEL} label event is older than the last ${EVENTS} label events` : `no ${CLAIM_LABEL} label event found` };
  }
  if (newest.at >= Math.max(...closed)) return keep('the label was added after the last pull request closed (a fresh claim)');
  // The claim must be the closed PR's own: ONE counted PR must be written by the label's actor AND have closed after the label event. A label someone else added
  // by hand (another person, even a collaborator) before an unrelated PR closed stays, and so does the author's own re-claim after her PR closed while another person's PR closed later.
  const authored = counted.some((p) => newest.actor !== null && p.author?.login && String(p.author.login).toLowerCase() === newest.actor && ms(p.closedAt) > newest.at);
  if (!authored) return keep('the label was added by someone other than the author of a pull request that closed after it');
  // A replacement PR with no closing reference (non-default base, unread keyword) still holds the claim.
  if (openMention(node, slug) === true) return { release: false, why: 'an open pull request mentions it' };
  return { release: true };
}

const RESTORE_OPEN = 're-added: an open PR appeared during removal';
const RESTORE_UNREAD = 're-added: the closing pull requests could not be fully read after removal';
// null = the removal stands; else the why of the put-back. Only a complete read with no open closing PR and no open mention (openMention) lets
// it stand; for a released start claim (`start`) the mentions must be readable whole too.
function restoreReason(issue, start, slug) {
  const refs = issue?.closedByPullRequestsReferences;
  const nodes = refs?.nodes;
  if (!refs || !Array.isArray(nodes)) return RESTORE_UNREAD;
  if (nodes.some((p) => p?.state === 'OPEN')) return RESTORE_OPEN;
  if ((refs.totalCount ?? nodes.length) > nodes.length || nodes.some((p) => p === null || typeof p !== 'object' || !PR_STATES.has(p.state))) return RESTORE_UNREAD;
  const mention = openMention(issue, slug);
  if (mention === true) return RESTORE_OPEN;
  return start && mention === null ? RESTORE_UNREAD : null;
}

// True only when the read shows the label is NOT on the issue (a missing or partial label list shows nothing).
function labelIsOff(issue) {
  const labels = issue?.labels;
  if (!labels || !Array.isArray(labels.nodes) || (labels.totalCount ?? labels.nodes.length) > labels.nodes.length) return false;
  return !labels.nodes.some((l) => String(l?.name).toLowerCase() === CLAIM_LABEL);
}

// -> { released: [issue numbers], kept: [{ issue, why }], warnings }. Never throws.
export function sweepClaims(gh, { now = Date.now() } = {}) {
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
  // The sweep's own login, read at most once and only when a restore needs it (a failure is remembered and throws again).
  let meLogin;
  let meError = null;
  const viewerLogin = () => {
    if (meError) throw meError;
    if (meLogin === undefined) {
      try {
        meLogin = String(gh.viewer()).toLowerCase();
      } catch (err) {
        meError = err;
        throw err;
      }
    }
    return meLogin;
  };
  for (const node of nodes) {
    const n = node?.number;
    if (!Number.isInteger(n) || n <= 0) continue;
    const v = claimVerdict(node, slug, { now });
    if (!v.release) {
      kept.push({ issue: n, why: v.why });
      continue;
    }
    // GitHub has no compare-and-remove for a label, so the page read above can be stale (a replacement PR opened, the label re-added): read THIS
    // issue again right before the edit and release only if the fresh read still says so. That narrows the window to one round trip; it cannot close it.
    try {
      const fresh = gh.graphql(ISSUE_QUERY, { owner, name, number: n })?.repository?.issue;
      const again = fresh?.state === 'OPEN' ? claimVerdict(fresh, slug, { now }) : { release: false, why: 'the issue changed since it was listed' };
      if (!again.release) {
        kept.push({ issue: n, why: `changed since it was listed: ${again.why}` });
        continue;
      }
      gh.removeIssueLabel(n, CLAIM_LABEL);
      // A claim made on an issue that still carries the label adds no event, so the removal may have erased a live one that the re-read above could not see.
      // Any replacement PR exists before its claim runs: read once more, and keep the removal only when that read is complete and shows no open closing PR (#1270);
      // an open PR (closing or mentioning), a partial list, an unreadable node or a failed read all put the label back (the safe side).
      // The marker exists for ONE case: the put-back is a label event under the sweep's login, and when the replacement PR is written by someone else the author rule
      // would never release it once that PR closes. So it is posted only when the read shows the label off AND the reason is an open PR AND no open closing
      // PR is the sweep's own (this repository, a trusted association, the sweep's login): if one is, the author rule releases the put-back after it closes. A no-op add
      // records no event, so GitHub cannot say whether the event is ours: an unread list, a label already on, a failed read or login all put the label back WITHOUT a
      // marker and the put-back counts as a claim later (the safe side) (#1271).
      let why = null;
      let noMarker = null; // null = post the marker; '' = none needed and nothing to warn about; else the warning cause
      try {
        const after = gh.graphql(ISSUE_QUERY, { owner, name, number: n })?.repository?.issue;
        why = restoreReason(after, again.start, slug);
        if (why === RESTORE_UNREAD) noMarker = 'the closing pull requests could not be fully read after the removal';
        else if (why === RESTORE_OPEN && !labelIsOff(after)) noMarker = 'the read after the removal did not show the label off';
        else if (why === RESTORE_OPEN) {
          let me = null;
          try {
            me = viewerLogin();
          } catch {
            noMarker = 'the sweep\'s own login could not be read';
          }
          if (me !== null) {
            // No marker when the author rule would count ANY open PR as the sweep's own (it releases the put-back once that PR closes) (claimVerdict's filter: this repository, a trusted association, the sweep's login).
            const own = (p) => String(p.repository?.nameWithOwner).toLowerCase() === slug.toLowerCase() && TRUSTED_AUTHORS.has(p.authorAssociation) && String(p.author?.login).toLowerCase() === me;
            const ownOpen = after.closedByPullRequestsReferences.nodes.some((p) => p?.state === 'OPEN' && own(p));
            noMarker = ownOpen ? '' : null;
          }
        }
      } catch {
        why = RESTORE_UNREAD;
        noMarker = 'the closing pull requests could not be fully read after the removal';
      }
      if (why === null) {
        released.push(n);
        continue;
      }
      const reason = why.replace(/^re-added: /, '');
      try {
        gh.addIssueLabel(n, CLAIM_LABEL);
        kept.push({ issue: n, why });
      } catch (err) {
        // A write that threw may still have landed (a timeout after GitHub applied it): read the label before deciding anything else.
        let state = 'unknown';
        try {
          const again2 = gh.graphql(ISSUE_QUERY, { owner, name, number: n })?.repository?.issue;
          if (Array.isArray(again2?.labels?.nodes)) {
            if (again2.labels.nodes.some((l) => String(l?.name).toLowerCase() === CLAIM_LABEL)) state = 'on';
            else if (labelIsOff(again2)) state = 'off';
          }
        } catch {
          // stays unknown
        }
        if (state === 'on') {
          // The label is there, but a write that landed late and a hand claim made meanwhile look the same: no marker (the put-back counts as a claim).
          kept.push({ issue: n, why });
          if (noMarker === null) noMarker = 'the label was found on after the add failed, so whose event it is cannot be told';
        } else if (state === 'off') {
          warnings.push(`${CLAIM_LABEL}: removed the label from issue #${n} and the restore (${reason}) failed, the label is off: ${clip(err)}`);
          released.push(n);
          continue;
        } else {
          warnings.push(`${CLAIM_LABEL}: removed the label from issue #${n} and the restore (${reason}) failed with an unknown outcome, check the label: ${clip(err)}`);
          continue;
        }
      }
      if (noMarker !== null) {
        if (noMarker !== '') warnings.push(`${CLAIM_LABEL}: put the label back on issue #${n} without a restore comment (${noMarker}), so later sweeps take it as a claim`);
        continue;
      }
      try {
        gh.createComment(n, `${RESTORE_MARKER}\nThe claim sweep put the \`${CLAIM_LABEL}\` label back (${reason}); later sweeps judge this issue by the claim made before this.`);
      } catch (err) {
        warnings.push(`${CLAIM_LABEL}: put the label back on issue #${n} but could not post the restore comment: ${clip(err)}`);
      }
    } catch (err) {
      warnings.push(`${CLAIM_LABEL}: could not remove the label from issue #${n}: ${clip(err)}`);
    }
  }
  return { released, kept, warnings };
}
