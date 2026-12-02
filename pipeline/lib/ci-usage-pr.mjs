// The "pushed while ready" check of ONE PR, for `pipeline summary`: the same classifier `pipeline ci-usage` uses (lib/ci-usage.mjs#pushedWhileReady) over this PR's timeline,
// commits and pull_request runs. Only for a repository that iterates in draft (ci.draft_while_iterating: true), where a push to a ready PR means `pipeline redraft` was skipped
// (and the push starts the full CI suite). Only runs GitHub linked to this PR count; a head that also has an unlinked pull_request run (or one linked only to other PRs) is not judged (its first run may be that one), nor a head the PR's commit list does not hold, and a PR that is no longer open or a list that was cut is not judged at all (a warning says so). Report only: it never redrafts and never fails the caller; any read error becomes one warning. Bounded like `stats` (MAX_PAGES per list).
import { loadConfig } from './config.mjs';
import { MAX_PAGES, PAGE, pages } from './gh-pages.mjs';
import { headProvable, pushedWhileReady } from './ci-usage.mjs';
import { asciiLine } from './triage.mjs';

// The start of the summary comment's line about pushes to a ready PR: the note is built with it and an earlier line is found by it, so the two cannot drift.
export const PUSHED_READY_NOTE = 'Pushed to the ready PR without `pipeline redraft` first';
// The warning when a PR is no longer open and no earlier summary was rendered to carry the line over from.
export const CLOSED_PR_WARNING = 'pushed-while-ready check: the PR is no longer open (merged or closed), so GitHub no longer links its workflow runs to it: its pushes could not be checked';
// The line of the summary comment for these heads (sha12): the one place it is worded.
export function pushedNote(heads) {
  return `${PUSHED_READY_NOTE} ${heads.length === 1 ? 'once' : `${heads.length} times`}: ${heads.join(', ')} (a push to a ready PR starts the full CI suite).`;
}
// The line for the heads this check names, with the heads an earlier line named kept: a head the check could not reassess (a force push dropped it) is still a push that was found, so naming only the new ones would lower the count.
// An earlier line this module did not write (it cannot be parsed back) is not kept.
// `heads` is one sha12 per distinct commit (two commits sharing a prefix are two entries); each new head takes over at most ONE earlier entry with the same first 12 characters (the earlier entries keep their multiplicity).
export function carriedPushedNote(earlierNote, heads) {
  const parsed = typeof earlierNote === 'string' ? earlierNote.startsWith(`${PUSHED_READY_NOTE} `) && /: ((?:[0-9a-f]{12})(?:, [0-9a-f]{12})*) \(a push to a ready PR/.exec(earlierNote) : null;
  const rest = parsed ? parsed[1].split(', ') : [];
  for (const h of heads) { const at = rest.indexOf(h); if (at >= 0) rest.splice(at, 1); }
  return pushedNote(rest.concat(heads));
}
// -> { rendered, note }: whether an earlier summary comment's sections hold a rendered summary (an Outcome section; a comment a checkpoint wrote holds only the run record), and the line of it that this module wrote (undefined if none).
// The line is always the last of the Outcome section, so only the text under the LAST `### Outcome` heading is searched (the build text above it is free prose and may quote the line).
export function earlierPushedNote(sections) {
  const lines = String(sections ?? '').split(/\r?\n/);
  const at = lines.lastIndexOf('### Outcome');
  if (at < 0) return { rendered: false, note: undefined };
  return { rendered: true, note: lines.slice(at + 1).find((l) => l.startsWith(PUSHED_READY_NOTE)) };
}

// -> { warnings: [], field?: { count, heads: [sha12, ...] }, note?: string, closed?: true, noVerdict?: true }. Nothing is read from GitHub unless the config says true.
// `noVerdict: true`: the check reached no verdict (the PR is closed, GitHub could not be read, or a list was cut): an earlier line is still true (a push while ready, once found, stays true), so the caller carries it over from the summary comment.
// `closed: true` (with noVerdict): the PR is no longer open (GitHub unlinks its runs): no warning here, the caller warns when there is no earlier line to carry.
export async function pushedWhileReadyOf({ root, gh, pr }) {
  const none = { warnings: [] };
  try {
    const loaded = await loadConfig(root);
    if (!loaded.ok || loaded.config.ci?.draft_while_iterating !== true) return none;
  } catch {
    return none;
  }
  const warnings = [];
  try {
    const slug = gh.repo().slug;
    // a list that was cut or capped is missing events, commits or runs (the newest or the oldest): no head is named from it, the check says it could not be made
    let incomplete = false;
    const cut = (what) => () => { incomplete = true; warnings.push(`pushed-while-ready check: the ${what} were cut after ${MAX_PAGES} pages (${MAX_PAGES * PAGE}): the PR could not be checked, so no head is named`); };
    // a reply that is not the list GitHub documents (a proxy page, a cut body) ends a read as an empty list: that is no evidence, so no head is named
    const bad = (what) => () => { incomplete = true; warnings.push(`pushed-while-ready check: GitHub's ${what} reply was not a list: the PR could not be checked, so no head is named`); };
    const pull = gh.api('GET', `repos/${slug}/pulls/${pr}`);
    // GitHub fills a run's pull_requests only from the OPEN PRs when it is read: after a merge or a close every run of this PR is unlinked, so nothing can be judged again; the re-rendered comment would drop an earlier line, so the caller carries it over (`closed`)
    if (pull?.state === 'closed') return { warnings: [], closed: true, noVerdict: true };
    const branch = pull?.head?.ref;
    if (typeof branch !== 'string' || branch === '' || typeof pull?.created_at !== 'string') throw new Error('the PR has no branch or creation time');
    const created = Date.parse(pull.created_at);
    // the run list is read BEFORE the timeline and the commits: every run in it is then older than the phases read after it (a redraft and a push in between are not judged against the earlier phase)
    let totalRuns = null;
    const listing = pages(gh, `repos/${slug}/actions/runs?event=pull_request&branch=${encodeURIComponent(branch)}`, undefined, cut('workflow runs'), { key: 'workflow_runs', onBadPage: bad('workflow runs'), onPage: (r) => { totalRuns ??= Number.isFinite(r?.total_count) ? r.total_count : null; } });
    if (totalRuns === null && !incomplete) { incomplete = true; warnings.push('pushed-while-ready check: GitHub gave no count of the workflow runs for this branch: the PR could not be checked, so no head is named'); }
    if (totalRuns !== null && totalRuns > listing.length && listing.length < MAX_PAGES * PAGE) { incomplete = true; warnings.push(`pushed-while-ready check: GitHub lists ${totalRuns} workflow runs for this branch but returned ${listing.length} (it caps a search at 1000 results): the PR could not be checked, so no head is named`); }
    const timeline = pages(gh, `repos/${slug}/issues/${pr}/timeline`, undefined, cut('timeline events'), { onBadPage: bad('timeline') });
    const commits = pages(gh, `repos/${slug}/pulls/${pr}/commits`, undefined, cut('commits'), { onBadPage: bad('commits') });
    if (incomplete) return { warnings, noVerdict: true };
    // a merge between two run-list pages unlinks only the later page's runs, so the list can look whole yet miss runs of this PR (an older run of a head left linked to another PR only): the PR read again after listing, before ANY verdict, says whether it was still open; if not, nothing is judged
    if (gh.api('GET', `repos/${slug}/pulls/${pr}`)?.state === 'closed') return { warnings: [], closed: true, noVerdict: true };
    // GitHub returns the OLDEST 250 commits, so the heads it left out are the newest; with no commit record the classifier would call an update-branch merge there a push
    const capped = Number.isInteger(pull?.commits) && pull.commits > commits.length;
    if (capped) warnings.push(`pushed-while-ready check: GitHub lists ${pull.commits} commits for this PR but returned ${commits.length} (it caps the commits of a PR at 250): the heads of the commits it left out could not be checked`);
    // a branch name can have been used by an earlier PR, or by a PR from another fork: only the runs since this one was created count, and of those only the ones GitHub linked to this PR
    const sinceCreated = listing.filter((r) => Date.parse(r.created_at) >= created);
    const runs = sinceCreated.filter((r) => (r.pull_requests ?? []).some((p) => p?.number === pr));
    // an unlinked run on a head (or one linked only to OTHER PRs: a merge unlinked this PR from it) makes "the first run of that head came while the PR was ready" unprovable (that run may be the first): such heads are left out and counted
    const unlinkedHeads = new Set(sinceCreated.filter((r) => !(r.pull_requests ?? []).some((p) => p?.number === pr) && r.head_sha).map((r) => r.head_sha));
    const found = pushedWhileReady({ pr: { createdAt: pull.created_at, draft: pull.draft === true, baseRef: pull.base?.ref, baseRepo: pull.base?.repo?.full_name }, timeline, commits, runs });
    const judgeable = found.heads.filter((h) => !unlinkedHeads.has(h.sha));
    if (judgeable.length < found.heads.length) warnings.push(`pushed-while-ready check: ${found.heads.length - judgeable.length} head(s) pushed while the PR was ready also have a pull_request run GitHub did not link to this PR, so they could not be checked and are left out`);
    // a head with no commit record (past the cap, or dropped by a force push: an update-branch merge there would look like a push) is not named
    const checked = [...new Map(judgeable.filter((h) => headProvable(h.sha, commits)).map((h) => [h.sha, h])).values()]; // distinct by the full SHA
    if (checked.length < judgeable.length && !capped) warnings.push(`pushed-while-ready check: ${judgeable.length - checked.length} head(s) pushed while the PR was ready are not in its commit list (a force push dropped them), so they could not be checked and are left out`);
    // nothing named, but a head was left out (cap, force push, unlinked run) or no run is linked to this PR any more (a merge between the PR read and this listing unlinks them, or leaves them linked to another PR only): the check could not judge, so an earlier line is carried over, not erased
    if (checked.length === 0) {
      if (found.heads.length > 0 || unlinkedHeads.size > 0 || (sinceCreated.length > 0 && runs.length === 0)) return { warnings, noVerdict: true };
      return { warnings };
    }
    const count = checked.length;
    const heads = checked.map((h) => h.sha.slice(0, 12));
    warnings.push(`pushed to the ready PR without \`P redraft\` first ${count} time(s): ${heads.join(', ')}; a push to a ready PR starts the full CI suite`);
    return { warnings, field: { count, heads }, note: pushedNote(heads) };
  } catch (err) {
    warnings.push(`pushed-while-ready check skipped: GitHub could not be read (${asciiLine(err?.message, 120)})`);
    return { warnings, noVerdict: true };
  }
}
