// `pipeline ci-wait`: decide WHEN a PR's required CI is done, so the hand-off after `gh pr ready` is not early. A pure state
// machine: everything external (GitHub reads, the clock, sleeping, progress output) is injected, so the Phase 6 race can be
// replayed in tests with a simulated clock.
//
// The bug it fixes (Phase 6, EW #1631): right after `gh pr ready` the head's only run of `Typecheck + Vitest` is the
// draft-era SKIPPED one until the `ready_for_review` run exists. Counting that skip as done released the hand-off ~14 min early.
//
// Role: ci-wait is not the merge authority. Producer provenance (guard statuses posted by the pipeline-guards workflow,
// required rows) is re-proved by `pipeline merge`'s live gate (finalgate.mjs ciCheck) and by GitHub branch protection before
// any merge. ci-wait never reports success on evidence it knows to be incomplete: an unreadable policy source is `unverified`.
//
// Freshness is judged for SKIPPED and for FAILED / CANCELLED results. A skip or a failure that predates the ready event is
// draft-era (`stale-skip` / `stale-fail`): the check keeps waiting for its ready-era result, up to --appear-timeout. A stale
// failure never re-posted then stands as `failed` (marked "result predates ready"); a fresh failure ends the wait at once. This
// matters on EW, where the `Cross-model review` status is a draft-era FAILURE until it is re-posted after `gh pr ready`.
// A ready-era failure of an attempt the suite has already superseded (a re-run of the workflow run started after it) is
// `superseded`: the wait goes on for the newer attempt's own result (#195). If that attempt never reports, the same deadlines
// as for a stale failure apply (--appear-timeout, or --timeout while a ready-era run holds the wait) and the old failure stands.
// The same holds for a failed commit STATUS whose target_url is an Actions run that a newer run of the same workflow (same workflow_id,
// higher run id) on the head has superseded while that newer run is still active: the cancelled guards run's fail-closed `error`
// is waited on, not reported (#1158). Unreadable run data leaves it `fail`; if the newer run never posts, the same deadlines apply.
// The `Cross-model review` status has a second freshness rule. On an already-READY PR a new head makes the guards run post it as
// a FAILURE until `pipeline review-complete` posts the marker comment for that head; the recheck then re-posts it. That failure
// postdates the ready event, so the ready rule alone calls it fresh and ends the wait before the re-post. With the optional reader
// `readers.reviewMarkers()` (the PR's issue comments), a FAILED status of that context created strictly before
// max(ready event, T_marker) is `stale-fail` too, T_marker = created_at of the newest comment that parses as a review-complete
// record (parseReviewRecord) for the head being waited on. Equal instants are not stale. The comment's author and edit state are NOT
// checked: this is freshness only, it can only turn a fail into a longer wait (the failure still stands at --appear-timeout) and
// never makes a check pass. The reader is called lazily, only when such a failure needs dating, once per poll (and again in the
// pre-report re-read, so a marker posted mid-wait is seen); absent, throwing, or a marker with an unreadable created_at: ignored,
// the status is dated by the ready event alone, as before.
// A run that started BEFORE the marker can still publish its failure a few seconds AFTER it (the label changes that follow the
// marker start the recheck run, which cancels the old one only then). So such a failure is ALSO stale when its target_url is a
// GitHub Actions run (`.../actions/runs/<id>`, job suffix ignored) whose run_started_at (else created_at) is strictly before
// T_marker. The run is read lazily through the optional `readers.workflowRun(id)`, once per run per poll; an absent reader, an
// unreadable run, an unreadable time or a url that is not an Actions run falls back to the created_at rule alone (never a pass).
// A PR that CONFLICTS with its base gets no pull_request workflow run at all, so its required checks stay absent and the
// wait would end `missing` / `stale-skipped` and send the session looking for a CI problem that is not there (#471). At that
// terminal point (and only there: a pass or a failure never reads it) the optional reader `readers.mergeable()` (gh's
// {mergeable, mergeStateStatus}) is asked: CONFLICTING / DIRTY => verdict `conflicting` (merge the base, then the resolution round).
// UNKNOWN (GitHub still computing it) is re-read once after one interval inside the wait loop, then the old verdict stands; an
// absent or throwing reader leaves the old verdict as well (never a guess, never a pass).
// `options.mergeChecks` (config ci.merge_checks): names the repo's own merge command requires although branch protection does not
// (EagleWatch "Replay from zero"). Each is one more unpinned identity (listed in `checks` with source: 'merge_checks'); a name that is
// already required is not doubled. One that reports is judged like a required one (pending waits, a failure fails). One with no
// producer at all (a path-filtered workflow that did not run) is notOwed: once the appear window is over and nothing on the head could
// still produce it, it is listed in `notOwed` (and left out of `checks`) instead of ending the wait `missing`, and a failed required check still ends
// `failed` (a --wait-all `failed` carries `notOwed` too).
// They never decide `unverified` / `no-required-checks`: those speak about the policy sources alone.
// `readers.advisoryChecks(base)` (config ci.advisory_checks of the repository's DEFAULT branch, never the PR's own copy or an unmerged base; an absent
// reader = none; a throwing one is retried by the poll loop; read only when a non-required check is red or running): names of NON-required checks the repo's own merge command deliberately ignores (EagleWatch `claude-review`). A current red or
// cancelled one does not end the wait `failed` and is not waited on (a still-running one is not held on, not listed in `others`); a `passed`
// verdict lists the red ones as `advisory: [{name, state, url}]` so the session can name them to the owner. Every other non-required failure
// is judged exactly as before. A name that is required (an identity) is never advisory: the config validator refuses the overlap, and a
// required identity is judged as a required check whatever this list says.
// A `passed` result on EVERY PR (no label needed; `options.e2eLabel` / config ci.e2e_label is no longer read) also reports
// `others: [{name, status, url}]`, the head's NON-required check runs / statuses that are still running or not green (path-triggered
// suites such as EW's SQL arms / Playwright), so a green required set never hides a pending one (#743); an unfinished workflow run of the
// head (`readers.headRuns`) counts as a running entry too (a `needs:`-gated job has no check run yet). An active run whose visible check runs are all advisory is dropped only when its workflow file provably cannot differ from the head's copy in the merge the run executed AND the head's copy shows every `needs:`-gated job advisory (`readers.workflowDefinition(path, sha)` and `readers.workflowForkPoint(path, head, base)`); unreadable or uncertain keeps it waiting (#1594). A running entry keeps the wait open
// until --timeout (then `passed` with the entry in `others`: start ci-wait again within the restart cap, see the hand-off guide). `options.waitOthers` (--wait-others) is no longer read: waiting is the default.
// A CURRENT failed one never reaches `others` (see the next paragraph), so a red entry there is a failure that is not current (it predates
// the ready event and was never re-run, or a newer run that is still running superseded it): it does not change the verdict and is named to the owner in the hand-off.
// A check nobody requires can still be required by the repo's own merge script (EW's path-gated `Embed probe`, #1186). So before
// `passed`, a CURRENT failed non-required check run or status of the head (same bad set as a required one, judged by the same era
// helpers: the latest non-skipped run per name; a failure that predates ready or was superseded by a run still active is not current;
// one superseded by an attempt that has finished without re-running it stands; while that attempt still runs the wait goes on, bounded by --timeout) ends the wait `failed`, its `failures` entry marked
// source: 'unrequired'. A pinned required identity covers only its own app's producers: another app's failure of that name counts.
// A CANCELLED latest result of a non-required check counts too (#1210; the merge gate blocks on it), marked state 'cancelled', unless a
// newer run of the same check replaced it (the latest non-skipped run per name is judged): a guards workflow is cancelled by design on
// every label change, so while a workflow run of the same workflow_id (any run id: a re-run keeps its id) is still active on the head the wait goes
// on (bounded by --timeout), like for a failed status (#1158). A newer run that has ended without a check run of that name (a no-op
// run whose jobs skip, a run cancelled before its first job) dismisses nothing; an unreadable run relationship leaves the cancellation
// standing. A cancelled run of an earlier attempt of its workflow run is held (attempt active) or counted (attempt finished) like a failure.
// Pending, skipped and neutral ones never change the verdict.
// Freshness of a check run = its workflow run's created_at (else the run's own completed_at / started_at); of a status = its
// created_at. Freshness that cannot be read counts as fresh (fail fast).
// A needs:-gated aggregate (EW "Typecheck + Vitest") is only created when its shard jobs finish, ~8-12 min after ready, so a
// required identity that is still absent at --appear-timeout does not end the wait while a check run or workflow run of the
// head is still queued / in progress (reported as `heldBy`, with `predatesReady`); only --timeout bounds that. Which runs hold
// depends on what is absent (findHolder): a run created or (re-)started at or after the ready event always holds; while an
// identity is `missing` (no producer at all) a run that started before ready holds too, if it could produce that identity (PR #196:
// the draft-era push already ran the tests and its aggregate appeared 20 min after ready); stale-skip / stale-fail / superseded alone need a
// ready-era run, since a draft-era run's result would be stale as well.
// A failure read from a commit status, and an absence verdict past --appear-timeout, are each confirmed by one more read of the
// head's check runs and statuses before they are reported (#159, #168).
// RESIDUAL (documented, not closed): a draft-era SUCCESS is not second-guessed. A draft-era success of a name whose ready-event
// run is not created yet (seconds after `gh pr ready`) counts as pass. The window is narrow: the skipped job of the same workflow
// keeps the wait open until that workflow's ready run exists, and the live gate re-reads CI before any merge. Requiring a
// ready-era run for every identity would hang on checks whose workflows do not trigger on `ready_for_review`.
// The residual is REPORTED instead: a `checks[]` entry that passed on a run (or status) dated before `readyAt` carries
// `predatesReady: true` (absent otherwise; an unreadable time never sets it). A passing status dated after ready also counts when the
// Actions run it links to started before ready (read lazily, only on the pass path); a run whose read threw reports `predatesReady: null`
// (unresolved, flagged for the hand-off). The verdict is unchanged.
import { EXIT } from './cli.mjs';
import { requiredFromRules } from './protection.mjs';
import { REVIEW_CONTEXT, parseReviewRecord } from './review-marker.mjs';
import { parseYaml } from './yaml.mjs';

// The bot a status of an app's check comes from. Statuses carry no app id, only creator.login, so a pinned identity accepts a
// status only from its app's known bot (15368 = GitHub Actions; 8329 = Vercel, seen as `vercel[bot]` on EW heads). An app
// not listed here never satisfies a pin by status: the identity stays `missing` (reported, never passed).
export const KNOWN_APP_BOTS = Object.freeze({ 15368: 'github-actions[bot]', 8329: 'vercel[bot]' });

export const MAX_READ_FAILURES = 5;

const GOOD = new Set(['success', 'neutral']);
// fail > cancelled > pending > missing / stale-skip / stale-fail / superseded > fresh-skip > pass: the worst producer decides the identity.
const RANK = { fail: 7, cancelled: 6, pending: 5, missing: 4, 'stale-skip': 4, 'stale-fail': 4, superseded: 4, 'fresh-skip': 2, pass: 1 };
const isGood = (s) => s === 'pass' || s === 'fresh-skip';
const isBad = (s) => s === 'fail' || s === 'cancelled';
// A workflow run / check run that has not finished (GitHub's statuses: queued, in_progress, waiting, pending, requested).
const ACTIVE_WORKFLOW_RUN = new Set(['queued', 'in_progress', 'waiting', 'pending', 'requested']);
const isWaiting = (s) => s === 'pending' || s === 'missing' || s === 'stale-skip' || s === 'stale-fail' || s === 'superseded';

// The check-run names a workflow definition's `needs:`-gated jobs will get, or null when the definition cannot be read with confidence (#1594).
// A gated job has no check run until its predecessor finishes, so the visible runs of a workflow's suite cannot prove the whole workflow advisory;
// the definition can, but only for a name known literally: `name:` (else the job id) without an expression, no matrix, no reusable-workflow call
// (its runs are named `caller / called`). Anything else (bad YAML, no `jobs` map, a YAML merge key, a job that is not a map) is null: unknown, never advisory.
export function gatedJobNames(text) {
  let doc;
  try {
    doc = parseYaml(text);
  } catch {
    return null;
  }
  const isMap = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!isMap(doc) || !isMap(doc.jobs) || Object.keys(doc.jobs).length === 0) return null;
  const names = [];
  for (const [id, job] of Object.entries(doc.jobs)) {
    if (id === '<<' || !isMap(job) || '<<' in job) return null;
    if (job.uses !== undefined) return null; // a reusable-workflow call, gated or not: the called workflow can hold `needs:`-gated jobs whose `caller / job` runs do not exist yet (R1-B2)
    if (job.needs === undefined || job.needs === null || (Array.isArray(job.needs) && job.needs.length === 0)) continue; // no needs: its check run is already visible
    if (job.strategy !== undefined) return null;
    const name = job.name === undefined ? id : job.name;
    if (typeof name !== 'string' || name === '' || name.includes('${{')) return null;
    names.push(name);
  }
  return names;
}
const WORKFLOW_FILE = /^\.github\/workflows\/[^@]+\.ya?ml$/;

const keyOf = (i) => `${i.name}\u0000${i.appId ?? ''}`;
const byIdDesc = (a, b) => Number(b.id) - Number(a.id);

// Latest result per producer: a check run's highest id per (name, app) -- a re-queued run gets a NEW, larger id (verified on
// real EW re-runs: PR 1599 `Typecheck + Vitest`, PR 1617 `Playwright suite`) -- never ordered by started_at, which a queued
// re-run has not got. A status list is reduced to the highest id per context.
function latestRuns(runs, name, appId) {
  const byApp = new Map();
  for (const r of runs) {
    if (r?.name !== name) continue;
    if (appId !== null && r.app?.id !== appId) continue;
    const key = r.app?.id ?? null;
    const have = byApp.get(key);
    if (!have || Number(r.id) > Number(have.id)) byApp.set(key, r);
  }
  return [...byApp.values()].sort(byIdDesc);
}

function latestStatus(statuses, context) {
  let best = null;
  for (const s of statuses) if (s?.context === context && (best === null || Number(s.id) > Number(best.id))) best = s;
  return best;
}

function statusState(s) {
  if (s.state === 'success') return 'pass';
  if (s.state === 'pending') return 'pending';
  return 'fail'; // failure, error, anything GitHub adds later
}

// The identities (name + optional app pin) the two policy sources require, de-duplicated.
function identitiesOf(sources) {
  const seen = new Map();
  for (const src of [sources.classic, sources.rules]) {
    if (src?.kind !== 'present') continue;
    for (const row of src.rows) {
      const id = { name: row.context, appId: row.appId ?? null };
      seen.set(keyOf(id), id);
    }
  }
  return [...seen.values()];
}

// The `status` an `others` entry carries while its check is not finished (a check run's status, or a commit status's pending).
export const RUNNING_OTHER = new Set(['queued', 'in_progress', 'pending', 'waiting', 'requested']);

export async function waitForCi({ readers, options, clock, onProgress = () => {} }) {
  const { appearTimeoutMs, timeoutMs, intervalMs, waitAll, configChecks = [], mergeChecks = [] } = options;
  const start = clock.now();
  const elapsed = () => clock.now() - start;

  let head = null;
  let base = null; // the base branch the cached policy sources were read for; a retarget (same head) invalidates them
  let last = { identities: [], states: [], readyAt: null };
  const sources = { classic: null, rules: null };
  const suiteCache = new Map();
  let lastSignature = null;
  let readFailures = 0;
  let lastError = null;
  let readyAtMemo;
  let markerAtMemo; // ms of the newest review-complete marker of the head, or null; per poll, like readyAtMemo
  let runStartMemo = new Map(); // Actions run id -> ms the run started (number) | null (no readable start time, no reader, or not an Actions run) | undefined (the read threw: never normalise it to null); per poll, like markerAtMemo
  let lastOthersSignature = null; // the running non-required checks last reported as progress
  let headRunsMemo = null; // the head's workflow runs read for a failed status's supersession check (#1158) and the running-others check (#743): an array, or undefined when unreadable; null until read; per poll
  const definitionMemo = new Map(); // `${sha}\0${path}` -> the text of a workflow file at an immutable commit (#1594), or null when absent there; a read that could not be made is never stored, so it is retried
  let forkMemo = new Map(); // `${path}` -> readers.workflowForkPoint's answer for this poll (it depends on the base branch's tip, so it is never kept across polls); a failed read is not stored
  let held = null; // the run that last kept an absent required check waiting past --appear-timeout
  let heldSignature = null;
  let mergeRetried = false; // the one extra read of a mergeability GitHub had not computed yet

  const getReadyAt = async (pr) => {
    if (readyAtMemo !== undefined) return readyAtMemo;
    const events = await readers.timeline();
    const ready = events.filter((e) => e?.event === 'ready_for_review' && Number.isFinite(Date.parse(e.created_at)));
    ready.sort((x, y) => Date.parse(y.created_at) - Date.parse(x.created_at));
    readyAtMemo = ready.length > 0 ? ready[0].created_at : pr.createdAt;
    return readyAtMemo;
  };

  // created_at (ms) of the newest comment holding a review-complete record for `head`, else null (no reader, an unreadable read, or
  // no such comment). Never throws: an unreadable marker only means the ready event alone dates the failure. Author not checked.
  const getMarkerAt = async (head) => {
    if (markerAtMemo !== undefined) return markerAtMemo;
    let at = null;
    if (readers.reviewMarkers) {
      try {
        for (const c of await readers.reviewMarkers()) {
          if (parseReviewRecord(c?.body)?.head !== head) continue;
          const t = Date.parse(c.created_at);
          if (Number.isFinite(t) && (at === null || t > at)) at = t;
        }
      } catch {
        at = null;
      }
    }
    markerAtMemo = at;
    return at;
  };

  // ms a GitHub Actions run started (run_started_at, else created_at) for a status's target_url, or null: no run reader, a url
  // that is not `.../actions/runs/<id>` (a job suffix is ignored), or an unreadable time. undefined: the read of a recognised run
  // threw (a 503 may be transient, a 404 permanent), told apart so a pass is never reported fresh on it. Never throws.
  const getRunStartedAt = async (targetUrl) => {
    const id = /\/actions\/runs\/(\d+)(?:[/?#]|$)/.exec(String(targetUrl ?? ''))?.[1];
    if (!id || !readers.workflowRun) return null;
    if (runStartMemo.has(id)) return runStartMemo.get(id);
    let at = null;
    try {
      const run = await readers.workflowRun(id);
      const t = Date.parse(run?.run_started_at ?? run?.created_at);
      at = Number.isFinite(t) ? t : null;
    } catch {
      at = undefined;
    }
    runStartMemo.set(id, at);
    return at;
  };

  // created_at (ms) of the workflow runs of a check run's suite: [] for a non-Actions check run. Cached per suite; an unreadable
  // lookup throws and is not cached, so the next poll asks again. A re-run keeps its suite but moves the workflow run's
  // run_started_at, and its new check runs have higher ids: seeing an id above the one the entry was read for re-reads the suite
  // (at most once per newer check run, never once per poll), so a re-run is not judged by a stale cached start. The run read can
  // lag a re-run's check runs (a new attempt's check run listed while the workflow run still shows the previous attempt), so the
  // entry also remembers whether its newest check run was still pending when read: that run being seen completed re-reads the
  // suite once more (#176). Each entry is refreshed at most twice per check run id.
  const suiteCreated = async (run) => {
    const suite = run.check_suite?.id;
    if (suite === undefined || suite === null) return [];
    let entry = suiteCache.get(suite);
    const id = Number(run.id);
    if (entry === undefined || id > entry.maxId || (id === entry.maxId && entry.pending && run.status === 'completed')) {
      const workflowRuns = await readers.suiteRuns(suite);
      const maxId = Math.max(id, entry?.maxId ?? -Infinity);
      entry = { workflowRuns, maxId, pending: id === maxId && run.status !== 'completed' };
      suiteCache.set(suite, entry);
    }
    const workflowRuns = entry.workflowRuns;
    return workflowRuns.map((w) => Date.parse(w?.created_at)).filter(Number.isFinite);
  };
  // Like suiteCreated, but a re-run keeps its run id and created_at and only moves run_started_at: both instants of each workflow
  // run are returned (the caller takes the maximum). Used to decide whether a run is still of the ready era (findHolder).
  // A RESULT is dated by suiteStarted (a failure) or suiteCreated (a skip), see below.
  const suiteActive = async (run) => {
    const suite = run.check_suite?.id;
    if (suite === undefined || suite === null) return [];
    await suiteCreated(run); // fills the cache
    return suiteCache.get(suite).workflowRuns.flatMap((w) => [Date.parse(w?.created_at), Date.parse(w?.run_started_at)]).filter(Number.isFinite);
  };

  // run_started_at (ms) of the workflow runs of a check run's suite, else created_at when a run has none: when this attempt of the
  // run began, with its run_attempt. A re-run keeps created_at and moves run_started_at, so this is what dates a re-run's FAILURE.
  const suiteStarted = async (run) => {
    const suite = run.check_suite?.id;
    if (suite === undefined || suite === null) return [];
    await suiteCreated(run); // fills the cache
    return suiteCache.get(suite).workflowRuns
      .map((w) => { const s = Date.parse(w?.run_started_at); return { at: Number.isFinite(s) ? s : Date.parse(w?.created_at), attempt: Number(w?.run_attempt) }; })
      .filter((d) => Number.isFinite(d.at));
  };

  // A skipped check run is only "done" when its workflow run was created at or after the ready event; a draft-era skip is not.
  // This stays on created_at, not run_started_at, on purpose (the asymmetry with a failure, see runPredatesReady): a re-run replays
  // the original run's (draft-era) event payload, so it skips again however late it starts, and a skip stays stale until a run
  // that was created after the ready event replaces it.
  const skipState = async (run, pr) => {
    let created;
    try {
      created = await suiteCreated(run);
    } catch {
      return 'stale-skip'; // unreadable: not proven fresh
    }
    if (created.length === 0) return 'stale-skip'; // a non-Actions skipped check run has no workflow run
    const readyAt = Date.parse(await getReadyAt(pr));
    return Math.max(...created) >= readyAt ? 'fresh-skip' : 'stale-skip';
  };

  // Which era is a failed / cancelled check run of: 'stale' (predates the ready event), 'superseded' or 'fresh'? By its workflow run's start (run_started_at, which a re-run moves;
  // else created_at), else by its own timestamps. A re-run started after ready that then failed is a fresh, real failure of the
  // ready-era code, unlike a re-run's skip (see skipState). The check runs are read before the workflow runs, so a re-run that began
  // in between moves run_started_at under a failure that belongs to the PREVIOUS attempt (#174): when the dating run is attempt 2
  // or later and the check run's own completed/started time is readable and earlier than that start, the failure is dated by its
  // own time (an old draft-era failure stays stale). A ready-era failure of such an earlier attempt is 'superseded' (#195): a newer
  // attempt of the same workflow run is in flight and will replace it (its check run has a higher id), so the wait goes on for the
  // newer attempt's own result instead of reporting the old failure. Anything else unreadable or unknown counts as fresh: a
  // failure is reported rather than waited on.
  const failureEra = async (run, pr) => {
    try {
      const readyAt = Date.parse(await getReadyAt(pr));
      const started = await suiteStarted(run);
      if (started.length > 0) {
        const latest = started.reduce((a, b) => (b.at > a.at ? b : a));
        const own = Date.parse(run.completed_at ?? run.started_at);
        if (latest.attempt > 1 && Number.isFinite(own) && own < latest.at) return own < readyAt ? 'stale' : 'superseded'; // an earlier attempt's failure
        return latest.at < readyAt ? 'stale' : 'fresh';
      }
      const at = Date.parse(run.completed_at ?? run.started_at);
      return Number.isFinite(at) && at < readyAt ? 'stale' : 'fresh';
    } catch {
      return 'fresh';
    }
  };
  // A failed commit status posted by an Actions run that a NEWER run of the same workflow on the head has superseded, while that newer
  // run is still active (#1158): a cancelled guards run's fail-closed step posts `error`, the newer run re-posts `pending` seconds later.
  // The run relationship is the evidence (the description text is never read). Any unreadable input (no reader, a throw, a url that is not
  // an Actions run, an unknown workflow, no newer active run) is false: the failure stands. It can only lengthen the wait, never pass.
  const getHeadRuns = async (pr) => {
    if (headRunsMemo === null) {
      try {
        const list = await readers.headRuns(pr.head);
        headRunsMemo = Array.isArray(list) ? list : undefined;
      } catch {
        headRunsMemo = undefined;
      }
    }
    return headRunsMemo;
  };
  const statusSuperseded = async (status, pr) => {
    const id = /\/actions\/runs\/(\d+)(?:[/?#]|$)/.exec(String(status.target_url ?? ''))?.[1];
    if (!id || !readers.headRuns) return false;
    try {
      if ((await getHeadRuns(pr)) === undefined) return false;
      const newer = headRunsMemo.filter((w) => w && ACTIVE_WORKFLOW_RUN.has(w.status) && Number(w.id) > Number(id));
      if (newer.length === 0) return false; // nothing newer is running: the run itself is not read
      let workflowId = headRunsMemo.find((w) => String(w?.id) === id)?.workflow_id;
      if (workflowId === undefined || workflowId === null) {
        // the single-run read is repository-wide: only a run of this head counts
        const run = readers.workflowRun ? await readers.workflowRun(id) : undefined;
        workflowId = run?.head_sha === pr.head ? run.workflow_id : undefined;
      }
      if (workflowId === undefined || workflowId === null) return false;
      return newer.some((w) => w.workflow_id === workflowId);
    } catch {
      return false;
    }
  };
  // A cancelled check run (a non-required one: see unrequiredFailures) whose workflow may be about to replace it (#1210): a guards workflow
  // is cancelled by design on every label change, and its cancelled check run is briefly the latest of its name. 'holding' = a workflow
  // run of the same workflow (same workflow_id) is active on the head (read fresh), so a replacement may yet appear (the wait goes on).
  // Judged by activity, not by run id: a re-run attempt keeps its run id, so the cancelled job's own run, or a lower-id run of the
  // workflow, can be the one that replaces it; 'stands' = anything else, also an unreadable input (no reader, a throw, a run of no Actions suite): the cancellation
  // counts. As for a failed status (statusSuperseded, #1158) a run only holds while it is active (and, #1253, only as a LATER
  // attempt / run than the cancelled job's own, see below): once it has ended, a check run of
  // that name it produced would be the latest of the name and be judged itself, and one it did not produce (a no-op run whose jobs
  // skip, a run cancelled before its first job) replaces nothing, so a finished run never dismisses the cancellation.
  const cancelledSupersession = async (run, pr) => {
    const suite = run.check_suite?.id;
    if (suite === undefined || suite === null || !readers.headRuns) return 'stands';
    try {
      const list = await getHeadRuns(pr);
      if (list === undefined) return 'stands';
      await suiteCreated(run); // fills the cache; the run ids and workflow ids it holds never change
      const own = [...(suiteCache.get(suite)?.workflowRuns ?? []), ...list.filter((w) => w?.check_suite_id === suite)].filter((w) => w && w.id !== undefined && w.workflow_id !== undefined);
      if (own.length === 0) return 'stands';
      const workflows = new Set(own.map((w) => w.workflow_id));
      // The cancelled job's own run(s) hold only as evidence of a LATER attempt (#1253): a sibling job keeping the same attempt busy
      // replaces nothing. Any other active run of the workflow (a higher OR lower run id) holds as before. An own run is later when it is
      // not attempt 1 and its run_started_at (never created_at, which a re-run keeps) is at or after the cancelled check run's end, or
      // when either cannot be read (fail closed).
      const ownIds = new Set(own.map((w) => String(w.id)));
      const endedAt = Date.parse(run.completed_at ?? run.started_at);
      const later = (w) => {
        if (!ownIds.has(String(w.id))) return true;
        if (Number(w.run_attempt) === 1) return false;
        const startedAt = Date.parse(w.run_started_at);
        return !Number.isFinite(endedAt) || !Number.isFinite(startedAt) || startedAt >= endedAt;
      };
      return list.some((w) => w && workflows.has(w.workflow_id) && ACTIVE_WORKFLOW_RUN.has(w.status) && later(w)) ? 'holding' : 'stands';
    } catch {
      return 'stands';
    }
  };
  // A failed status is stale when it predates the ready event, or (the review context only) the head's review-complete marker.
  const statusPredatesReady = async (status, pr) => {
    try {
      const at = Date.parse(status.created_at);
      if (!Number.isFinite(at)) return false;
      if (at < Date.parse(await getReadyAt(pr))) return true;
      if (status.context !== REVIEW_CONTEXT) return false;
      const marker = await getMarkerAt(pr.head);
      if (marker === null) return false;
      if (at < marker) return true;
      // A guards run that started before the marker can publish its failure after it (the recheck cancels it only later):
      // dated by when the run that posted it started, strictly before the marker.
      const started = await getRunStartedAt(status.target_url);
      return typeof started === 'number' && started < marker;
    } catch {
      return false;
    }
  };

  const runState = async (run, pr) => {
    if (run.status !== 'completed') return 'pending';
    if (GOOD.has(run.conclusion)) return 'pass';
    if (run.conclusion === 'skipped') return skipState(run, pr);
    // failure, timed_out, ... or a conclusion we do not know (never a pass); a draft-era one is stale and keeps waiting
    const bad = run.conclusion === 'cancelled' ? 'cancelled' : 'fail';
    const era = await failureEra(run, pr);
    return era === 'stale' ? 'stale-fail' : era === 'superseded' ? 'superseded' : bad;
  };

  // Report only (see RESIDUAL): did a PASSING check start before the ready event? Dated by its own started_at (a re-run is a new check
  // run with its own start), noted here per check and judged in result() against the same readyAt the report prints, so one failed
  // timeline read cannot leave a pass dated before readyAt unflagged.
  const passStarts = new WeakMap(); // evaluate() result -> ms each passing producer started (NaN when unreadable)
  const passStatuses = new WeakMap(); // evaluate() result -> its passing commit statuses (their Actions run is read lazily, see markStatusRuns)
  const passUnresolved = new WeakSet(); // evaluate() results with a passing status whose Actions run could not be read (predatesReady: null)
  const statusBasis = new WeakMap(); // evaluate() result -> the commit status it rests on (for the status re-read and its evidence)
  const runBasis = new WeakMap(); // evaluate() result -> the cancelled check run it rests on (for its supersession read, #1210)
  const evaluate = async (identity, obs, pr, promote = null) => {
    const producers = [];
    for (const run of latestRuns(obs.checkRuns, identity.name, identity.appId)) {
      let state = await runState(run, pr);
      if (state === 'superseded' && promote !== null) state = await promote(run); // before the worst producer is picked: a pending / cancelled one ranks above 'superseded'
      producers.push({ state, url: run.html_url ?? null, ...(state === 'cancelled' ? { run } : {}), ...(state === 'pass' ? { at: Date.parse(run.started_at) } : {}) });
    }
    const status = latestStatus(obs.statuses, identity.name);
    if (status) {
      const bot = identity.appId === null ? undefined : KNOWN_APP_BOTS[identity.appId];
      const counts = identity.appId === null || (bot !== undefined && status.creator?.login === bot);
      if (counts) {
        let state = statusState(status);
        if (state === 'fail' && (await statusPredatesReady(status, pr))) state = 'stale-fail';
        else if (state === 'fail' && (await statusSuperseded(status, pr))) state = 'superseded';
        producers.push({ state, url: status.target_url ?? null, status, ...(state === 'pass' ? { at: Date.parse(status.created_at) } : {}) });
      }
    }
    if (producers.length === 0) return { name: identity.name, appId: identity.appId, state: 'missing', url: null, ...(identity.source ? { source: identity.source } : {}) };
    const worst = producers.reduce((a, b) => (RANK[b.state] > RANK[a.state] ? b : a));
    const out = { name: identity.name, appId: identity.appId, state: worst.state, url: worst.url, ...(identity.source ? { source: identity.source } : {}) };
    if (worst.status) statusBasis.set(out, worst.status);
    if (worst.run) runBasis.set(out, worst.run);
    if (isGood(out.state)) {
      passStarts.set(out, producers.filter((p) => p.state === 'pass').map((p) => p.at));
      passStatuses.set(out, producers.filter((p) => p.state === 'pass' && p.status).map((p) => p.status));
    }
    return out;
  };

  // A guards run can evaluate before ready and post its success after it (see statusPredatesReady), so a passing status dated at or after
  // ready is also dated by the Actions run it links to: one that started before ready is a draft-era pass. Read only on the pass path,
  // and only for a status not already dated before ready. A run with no readable start time adds nothing (the status time alone
  // stands); a run whose read threw leaves the pass unresolved (predatesReady: null), like a timeline read that fails.
  const markStatusRuns = async (states, readyMs) => {
    if (!Number.isFinite(readyMs)) return;
    for (const s of states) {
      for (const status of passStatuses.get(s) ?? []) {
        if (Date.parse(status.created_at) < readyMs) continue;
        const started = await getRunStartedAt(status.target_url);
        if (started === undefined) passUnresolved.add(s);
        else if (started !== null) passStarts.get(s)?.push(started);
      }
    }
  };

  // The run (check run or workflow run of the head, not finished) that keeps an absent required check waiting past
  // --appear-timeout, else null. `missingIds` are the identities with no producer at all (may be empty).
  //  - A run created or (re-)started at or after the ready event always holds (#159): a check run is dated by its workflow run
  //    (else its own started_at); a workflow run by its created_at or, for a re-run, its run_started_at. predatesReady: false.
  //  - While at least one identity is `missing`, a run that started BEFORE ready holds too (PR #196: the draft-era push already ran
  //    the tests, and a needs:-gated aggregate is created only when its shards finish, long after ready), but only a run that could
  //    produce a missing identity: for one pinned to an app, a check run of that app or (15368) a workflow run; an unpinned one
  //    accepts any run. A run whose age cannot be read holds there as well (predatesReady: null). A ready-era run is preferred.
  //  - With no missing identity (only stale-skip / stale-fail / superseded), only the ready-era rule applies: a draft-era run's result is stale too.
  const ACTIONS_APP_ID = 15368;
  const findHolder = async (obs, pr, missingIds) => {
    const readyAt = Date.parse(await getReadyAt(pr));
    const couldProduce = (appId) => missingIds.some((i) => i.appId === null || i.appId === appId);
    const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString().replace('.000Z', 'Z') : null);
    let predating = null; // the first accepted run that did not start at or after ready
    for (const run of obs.checkRuns) {
      if (!run || run.status === 'completed') continue;
      const active = await suiteActive(run);
      const at = active.length > 0 ? Math.max(...active) : Date.parse(run.started_at);
      const found = { kind: 'check-run', id: run.id ?? null, name: run.name ?? null, status: run.status ?? null, createdAt: iso(at), url: run.html_url ?? null };
      if (Number.isFinite(at) && at >= readyAt) return { ...found, predatesReady: false };
      if (predating === null && couldProduce(run.app?.id ?? null)) predating = { ...found, predatesReady: Number.isFinite(at) ? true : null };
    }
    if (readers.headRuns) {
      for (const w of await readers.headRuns(pr.head)) {
        if (!w || !ACTIVE_WORKFLOW_RUN.has(w.status)) continue;
        const created = Date.parse(w.created_at);
        const restarted = Date.parse(w.run_started_at);
        const found = { kind: 'workflow-run', id: w.id ?? null, name: w.name ?? null, status: w.status, url: w.html_url ?? null };
        const when = Number.isFinite(created) && created >= readyAt ? w.created_at : Number.isFinite(restarted) && restarted >= readyAt ? w.run_started_at : null;
        if (when !== null) return { ...found, createdAt: when, predatesReady: false };
        if (predating === null && couldProduce(ACTIONS_APP_ID)) {
          const known = Number.isFinite(created) || Number.isFinite(restarted);
          predating = { ...found, createdAt: Number.isFinite(created) ? w.created_at : Number.isFinite(restarted) ? w.run_started_at : null, predatesReady: known ? true : null };
        }
      }
    }
    return predating;
  };

  // 'conflicting' | 'unknown' | 'clear', with the raw state for the output. Never throws: an unreadable one is 'clear' (no verdict change).
  const getMergeability = async () => {
    if (!readers.mergeable) return { kind: 'clear' };
    try {
      const v = await readers.mergeable();
      const mergeable = typeof v?.mergeable === 'string' ? v.mergeable.toUpperCase() : null;
      const state = typeof v?.mergeStateStatus === 'string' ? v.mergeStateStatus.toUpperCase() : null;
      const mergeState = { mergeable, state };
      if (mergeable === 'CONFLICTING' || state === 'DIRTY') return { kind: 'conflicting', mergeState };
      if (mergeable === null || mergeable === 'UNKNOWN') return { kind: 'unknown', mergeState };
      return { kind: 'clear', mergeState };
    } catch {
      return { kind: 'clear' };
    }
  };

  // ci.advisory_checks as the repository's default branch has them (readers.advisoryChecks(base)), read once per wait and only when a candidate
  // needs it. A read that could not look throws into the poll loop (retried, `github` after repeated failures) and is never memoized: it must not look
  // like an empty list, which would fail the wait on a check that has nothing to fix. An absent reader means no list.
  let advisoryMemo = null;
  const advisorySet = async () => {
    if (advisoryMemo === null) {
      const names = typeof readers.advisoryChecks === 'function' ? await readers.advisoryChecks(base) : [];
      advisoryMemo = new Set((Array.isArray(names) ? names : []).filter((n) => typeof n === 'string'));
    }
    return advisoryMemo;
  };

  // Is every job of this workflow run known to be advisory (#1594)? Its visible check runs are advisory already (the caller checked); what the suite cannot show is a `needs:`-gated job with no check run yet.
  // GitHub lists a pull_request run under the PR head sha but runs the three-way MERGE of the workflow file (pull_request_target: the base branch's), which neither the head's nor the base's copy alone shows, and the base moves.
  // So the run is dropped only when the merged file provably equals the head's: (1) the head's file text equals the file at the merge-base of head and base, (2) no commit on the base branch after the merge-base touched the path
  // (readers.workflowForkPoint: { mergeBase, baseUntouched }), and (3) the head's gated jobs are all advisory. A `push` run needs only (3); a pull_request / pull_request_target run also only when every PR it lists targets this PR's base; any other event, or none, is never known advisory. No reader, a read error, an absent file or any doubt is false: the run stays in the wait.
  // File reads are keyed by an immutable sha and memoized for the wait (a null = absent there); a read that threw is not stored, so it is retried.
  const fileTextAt = async (path, sha) => {
    const key = `${sha}\u0000${path}`;
    if (definitionMemo.has(key)) return definitionMemo.get(key);
    const text = await readers.workflowDefinition(path, sha);
    const value = typeof text === 'string' ? text : null;
    definitionMemo.set(key, value);
    return value;
  };
  const workflowKnownAdvisory = async (w, advisoryNames) => {
    if (typeof readers.workflowDefinition !== 'function' || typeof readers.workflowForkPoint !== 'function' || typeof w.path !== 'string' || !WORKFLOW_FILE.test(w.path) || typeof base !== 'string' || base === '') return false;
    try {
      const headText = await fileTextAt(w.path, head);
      const names = headText === null ? null : gatedJobNames(headText);
      if (names === null || !names.every((n) => advisoryNames.has(n))) return false;
      // An allowlist of events (R4-B1): any other event, or none, executes a file this proof does not cover.
      if (w.event === 'push') return true; // a push run executes the file at the pushed sha, which is the head: its own gated jobs are all there is (R3-B3)
      if (w.event !== 'pull_request' && w.event !== 'pull_request_target') return false;
      // readers.headRuns lists the runs of EVERY PR with this head sha, and the fork-point proof is made against THIS PR's base only: a pull_request run counts only when every PR it lists targets this base; none listed = cannot be shown (R3-B1)
      if (!Array.isArray(w.pull_requests) || w.pull_requests.length === 0 || !w.pull_requests.every((x) => x?.base?.ref === base)) return false;
      if (!forkMemo.has(w.path)) forkMemo.set(w.path, await readers.workflowForkPoint(w.path, head, base));
      const fork = forkMemo.get(w.path);
      if (fork?.baseUntouched !== true || typeof fork.mergeBase !== 'string' || !/^[0-9a-f]{40}$/.test(fork.mergeBase)) return false;
      return (await fileTextAt(w.path, fork.mergeBase)) === headText;
    } catch {
      return false;
    }
  };

  // The head's checks that nobody requires (not an identity) and that are still running or not green, on every PR (#743). A check run is judged by its latest NON-skipped
  // run per app (every other `labeled` event on the head starts a no-op run whose jobs skip, with a higher id than the real suite's;
  // a name whose only runs are skipped is not listed); a status by its latest per context. Check runs and commit statuses are
  // separate producers, so a name seen on one side never hides the other.
  const otherChecks = async (obs, identities) => {
    const known = new Set(identities.map((i) => i.name));
    const out = [];
    const seenRuns = new Set();
    const judged = obs.checkRuns.filter((r) => !(r?.status === 'completed' && r.conclusion === 'skipped'));
    for (const name of judged.map((r) => r?.name)) {
      if (typeof name !== 'string' || known.has(name) || seenRuns.has(name)) continue;
      seenRuns.add(name);
      for (const run of latestRuns(judged, name, null)) {
        if (run.status === 'completed' && GOOD.has(run.conclusion)) continue;
        out.push({ name, status: run.status === 'completed' ? run.conclusion : run.status ?? 'unknown', url: run.html_url ?? null });
      }
    }
    const seenStatuses = new Set();
    for (const context of obs.statuses.map((x) => x?.context)) {
      if (typeof context !== 'string' || known.has(context) || seenStatuses.has(context)) continue;
      seenStatuses.add(context);
      const status = latestStatus(obs.statuses, context);
      if (status.state !== 'success') out.push({ name: context, status: status.state, url: status.target_url ?? null });
    }
    if (out.length === 0) return out;
    const advisoryNames = await advisorySet(); // advisory checks are reported as `advisory`, not listed here and not waited on
    return out.filter((o) => !advisoryNames.has(o.name));
  };

  // The head's non-required checks whose latest result is a CURRENT failure, judged by evaluate() like a required one: state 'fail'
  // counts (stale-fail = predates ready, pending and skips do not). So does a CANCELLED latest result (state 'cancelled', #1210: the
  // merge gate of a consuming repo blocks on it too) unless a newer run of the same name replaced it (the latest run per name is judged), or another
  // run of its workflow, or a later attempt of its own run, is still active (cancelledSupersession), which keeps the wait going (`holding`) like a superseded failure's later
  // attempt; a newer run that has ended without a check run of that name never dismisses it. A cancelled run of an earlier attempt is
  // held or counted like a superseded failure. A check run's 'superseded' failure (a later attempt of its
  // workflow run began after it) counts once that attempt has finished without re-running it (turned into 'fail' before evaluate picks the
  // worst producer, so a pending status of the same name cannot hide it); while the attempt still runs it may yet replace it, so the name
  // is `holding` and the wait goes on (a status's supersession already requires an active newer run). The suite's workflow runs are read
  // fresh here, once per suite per call: the cached snapshot may predate the attempt finishing. Only producers an identity does not cover
  // are judged: an unpinned identity covers its name, a pin only that app's check runs and its known bot's statuses (as evaluate reads
  // them; the latest status per context is taken first, so a covered newer success still replaces another creator's older failure), so
  // another app's failure of a pinned name is unrequired. Skipped runs are left out before the latest run per name is taken, as in
  // otherChecks: a later no-op run must not hide a red one.
  const unrequiredFailures = async (obs, identities, pr) => {
    const covers = (name, appId, bot) => identities.some((i) => i.name === name && (i.appId === null || (appId !== undefined && i.appId === appId) || (bot !== undefined && KNOWN_APP_BOTS[i.appId] === bot)));
    const contexts = [...new Set(obs.statuses.map((x) => x?.context))].filter((c) => typeof c === 'string');
    const judged = {
      checkRuns: obs.checkRuns.filter((r) => !(r?.status === 'completed' && r.conclusion === 'skipped') && !covers(r?.name, r?.app?.id ?? null)),
      statuses: contexts.map((c) => latestStatus(obs.statuses, c)).filter((x) => !covers(x.context, undefined, x.creator?.login)),
    };
    const names = [...new Set([...judged.checkRuns.map((r) => r?.name), ...judged.statuses.map((x) => x?.context)])].filter((n) => typeof n === 'string');
    const fresh = new Map(); // suite id -> is any workflow run of it still active (read fresh)
    const holding = new Set();
    const promoted = new Set(); // names whose failure was turned from 'superseded' by the fresh suite read: confirmed by a re-read before it is reported
    const promote = async (run) => {
      const suite = run.check_suite?.id;
      if (suite === undefined || suite === null) return 'superseded';
      if (!fresh.has(suite)) {
        try {
          fresh.set(suite, (await readers.suiteRuns(suite)).some((w) => ACTIVE_WORKFLOW_RUN.has(w?.status)));
        } catch {
          fresh.set(suite, false); // unreadable: the failure is reported rather than waited on, as failureEra does
        }
      }
      if (!fresh.get(suite)) {
        promoted.add(run.name);
        return run.conclusion === 'cancelled' ? 'cancelled' : 'fail'; // a cancelled one stays a cancellation, judged by its workflow next (#1210)
      }
      holding.add(run.name);
      return 'superseded';
    };
    const failures = [];
    for (const name of names) {
      const s = await evaluate({ name, appId: null, source: 'unrequired' }, judged, pr, promote);
      if (s.state === 'fail') failures.push(s);
      else if (s.state === 'cancelled') {
        if ((await cancelledSupersession(runBasis.get(s), pr)) === 'holding') holding.add(name);
        else {
          failures.push(s);
          promoted.add(name); // confirmed by a re-read before it is reported: a replacement may have appeared since the snapshot
        }
      }
    }
    // ci.advisory_checks: a current red or cancelled one is reported, not failed on, and is not waited on either (never `holding`).
    if (failures.length === 0 && holding.size === 0) return { failures, advisory: [], promoted, holding: [] }; // nothing red: the list cannot matter
    const advisoryNames = await advisorySet();
    const advisory = failures.filter((f) => advisoryNames.has(f.name)).map((f) => ({ name: f.name, state: f.state, url: f.url ?? null }));
    const blocking = failures.filter((f) => !advisoryNames.has(f.name));
    return { failures: blocking, advisory, promoted, holding: [...holding].filter((n) => !failures.some((f) => f.name === n) && !advisoryNames.has(n)) };
  };

  const statusEvidenceOf = (failures) => failures.map((f) => statusBasis.get(f)).filter(Boolean).map((x) => ({ context: x.context, id: x.id ?? null, state: x.state, createdAt: x.created_at ?? null }));

  const describe = (states) => states.map((s) => `${s.name}=${s.state}`).join(', ');

  const result = async (exitCode, verdict, extra = {}) => {
    let readyAt = readyAtMemo ?? null;
    if (held !== null) extra = { heldBy: held, ...extra };
    if (readyAt === null && last.pr) {
      try { readyAt = await getReadyAt(last.pr); } catch { readyAt = null; }
    }
    const readyMs = readyAt === null ? NaN : Date.parse(readyAt);
    const checks = last.states.map((s) => {
      const starts = passStarts.get(s);
      if (!starts) return s;
      const { predatesReady: _drop, ...rest } = s;
      if (Number.isFinite(readyMs) && starts.some((at) => Number.isFinite(at) && at < readyMs)) return { ...rest, predatesReady: true };
      return passUnresolved.has(s) ? { ...rest, predatesReady: null } : rest;
    });
    return {
      exitCode,
      output: {
        ok: exitCode === EXIT.OK,
        verdict,
        head,
        readyAt,
        requiredSource: { classic: sources.classic?.kind ?? null, rules: sources.rules?.kind ?? null },
        checks,
        ...extra,
      },
    };
  };

  const baseChanged = (now) => result(EXIT.FAILED, 'base-changed', { message: `the base branch changed from ${base} to ${now}: the required checks are those of the new base, so the wait must restart`, newBase: now ?? null });

  const poll = async () => {
    readyAtMemo = undefined;
    markerAtMemo = undefined;
    runStartMemo = new Map();
    headRunsMemo = null;
    forkMemo = new Map();
    const pr = await readers.pr();
    last = { ...last, pr };
    if (head === null) {
      head = pr.head;
      base = pr.base ?? null;
      if (pr.isDraft) return result(EXIT.USAGE, 'draft', { message: 'the PR is a draft: run `gh pr ready` first' });
    } else {
      if (pr.head !== head) return result(EXIT.FAILED, 'head-moved', { message: `the head moved from ${head} to ${pr.head}`, newHead: pr.head });
      if (pr.isDraft) return result(EXIT.FAILED, 'draft', { message: 'the PR went back to draft' });
      if ((pr.base ?? null) !== base) return baseChanged(pr.base);
    }

    // The required set: two independent policy sources, each read until it answers present or absent.
    if (sources.classic === null || sources.classic.kind === 'unreadable') sources.classic = await readers.classic(pr.base);
    if (sources.rules === null || sources.rules.kind === 'unreadable') {
      try {
        sources.rules = requiredFromRules(await readers.rules(pr.base));
      } catch (err) {
        sources.rules = { kind: 'unreadable', reason: String(err?.message ?? err).split('\n')[0] };
      }
    }
    if (sources.classic.kind === 'absent' && sources.rules.kind === 'absent') {
      return result(EXIT.FAILED, 'no-required-checks', { message: 'neither branch protection nor a ruleset requires any status check on the base branch' });
    }
    const unverified = sources.classic.kind === 'unreadable' || sources.rules.kind === 'unreadable';
    const required = identitiesOf(sources);
    const mergeIdentities = [...new Set(mergeChecks)].filter((name) => !required.some((i) => i.name === name)).map((name) => ({ name, appId: null, source: 'merge_checks' }));
    const identities = [...required, ...mergeIdentities];

    // Everything from the evaluation to the verdict. `confirmed` is true on the second pass, which a failure read from a commit
    // status, or an absence verdict past --appear-timeout, triggers: the head's check runs and statuses are read again first, so a
    // failure a newer status already replaced, or an aggregate that appeared after the snapshot, is not reported. Never a third pass.
    const reread = async () => {
      markerAtMemo = undefined; // a review marker posted since the snapshot must be seen
      runStartMemo = new Map();
      headRunsMemo = null; // a newer run that started since the snapshot must be seen before a status failure is reported (#1158)
      return { checkRuns: await readers.checkRuns(pr.head), statuses: await readers.statuses(pr.head) };
    };
    const decide = async (obs, confirmed) => {
    const states = [];
    for (const identity of identities) states.push(await evaluate(identity, obs, pr));
    last = { ...last, identities, states };
    const confirmStatusFailures = async (failures) => (confirmed || !failures.some((f) => statusBasis.has(f)) ? undefined : decide(await reread(), true));
    const failedResult = (message, failures) => {
      const statusEvidence = statusEvidenceOf(failures);
      return result(EXIT.FAILED, 'failed', { message, failures, ...(notOwed.length > 0 ? { notOwed } : {}), ...(statusEvidence.length > 0 ? { statusEvidence } : {}) });
    };

    // Nothing known to wait for (both sources unreadable, or one unreadable and the other absent): report the config's list.
    const configStates = async () => {
      const out = [];
      for (const name of configChecks) out.push(await evaluate({ name, appId: null }, obs, pr));
      return out;
    };
    const unverifiedResult = async () => {
      const diagnostics = await configStates();
      const reasons = ['classic', 'rules'].filter((k) => sources[k].kind === 'unreadable').map((k) => `${k}: ${sources[k].reason}`);
      return result(EXIT.FAILED, 'unverified', {
        message: `the required checks could not be read from every source (${reasons.join('; ')}), so a green result cannot be trusted; ask the owner`,
        configChecks: diagnostics,
      });
    };
    if (required.length === 0) return unverifiedResult();

    // A merge check is judged only when it reports (pending waits, a failure fails, a draft-era skip is stale). One with no producer
    // at all is not owed (its workflow is path-filtered and did not run on this PR): it ends the wait neither as `missing` nor as a
    // pass-blocker, but only once the required set is final and the appear window is over with nothing on the head that could still produce it.
    const notOwedState = (s) => s.source === 'merge_checks' && s.state === 'missing';
    let notOwed = [];
    const bad = states.filter((s) => isBad(s.state));
    const waiting = states.filter((s) => isWaiting(s.state));
    const signature = waiting.map((s) => `${s.name}=${s.state}`).join(', ');
    if (signature !== lastSignature) {
      lastSignature = signature;
      onProgress(waiting.length > 0 ? `waiting for: ${signature}` : 'no check is waiting');
    }

    if (bad.length > 0 && (!waitAll || waiting.length === 0)) {
      const rechecked = await confirmStatusFailures(bad);
      if (rechecked !== undefined) return rechecked;
      return failedResult(`failed: ${bad.map((s) => `${s.name}=${s.state}${s.url ? ` (${s.url})` : ''}`).join('; ')}`, bad);
    }

    if (waiting.length > 0) {
      const absent = waiting.filter((s) => s.state === 'missing' || s.state === 'stale-skip' || s.state === 'stale-fail' || s.state === 'superseded');
      // Past --appear-timeout an absent identity is final only if nothing that could still produce it is running on the head: a
      // needs:-gated aggregate is created late by design (#159), also when the run started before ready (#196, see findHolder).
      // Until --timeout the wait goes on, naming what holds it.
      let holder = absent.length > 0 && elapsed() >= appearTimeoutMs ? await findHolder(obs, pr, absent.filter((s) => s.state === 'missing')) : null;
      // A required identity still `pending` as a commit status (Vercel, an external CI) has no run for findHolder to find, yet it is
      // exactly what the wait is for: it holds like a run does (#214), bounded by --timeout.
      if (holder === null && absent.length > 0 && elapsed() >= appearTimeoutMs) {
        const pending = waiting.find((s) => s.state === 'pending' && statusBasis.get(s)?.state === 'pending');
        if (pending !== undefined) {
          const basis = statusBasis.get(pending);
          holder = { kind: 'status', id: basis.id ?? null, name: pending.name, status: 'pending', createdAt: basis.created_at ?? null, url: pending.url ?? null, predatesReady: null };
        }
      }
      if (holder !== null) {
        held = holder;
        const note = `still running past the appear window: ${holder.kind} ${holder.name ?? holder.id} (${holder.status})${holder.predatesReady === true ? ', started before ready' : holder.predatesReady === null && holder.kind !== 'status' ? ', start time unknown' : ''}`;
        if (note !== heldSignature) {
          heldSignature = note;
          onProgress(note);
        }
      }
      const onlyNotOwed = waiting.every(notOwedState);
      if (absent.length > 0 && elapsed() >= appearTimeoutMs && holder === null && (onlyNotOwed || absent.some((s) => !notOwedState(s)))) {
        // The snapshot was taken before findHolder read the workflow runs: an aggregate created and finished in between (or a lagging
        // check-runs read) would otherwise be reported absent. Look once more before the terminal verdict.
        if (!confirmed) return decide(await reread(), true);
        const missing = absent.filter((s) => s.state === 'missing' && !notOwedState(s));
        const stale = absent.filter((s) => s.state === 'stale-skip');
        const staleFails = absent.filter((s) => s.state === 'stale-fail' || s.state === 'superseded');
        const skipNote = stale.length ? `only a draft-era skip for: ${stale.map((s) => s.name).join(', ')}` : '';
        if (missing.length === 0 && stale.length === 0 && staleFails.length === 0) {
          notOwed = absent.map((s) => s.name); // only merge checks with no producer remain: the required set is final
        }
        if (notOwed.length === 0) {
          if (missing.length > 0 || stale.length > 0 || staleFails.some((s) => s.state === 'stale-fail')) {
            // An absence verdict (missing / stale-skipped / a draft-era failure never replaced: a ready-era run never happened for it,
            // a `superseded` one did): is the PR conflicting with its base, so that no workflow ran at all?
            const m = await getMergeability();
            if (m.kind === 'unknown' && !mergeRetried && elapsed() < timeoutMs) {
              mergeRetried = true;
              return null;
            }
            if (m.kind === 'conflicting') {
              return result(EXIT.FAILED, 'conflicting', { message: `merge conflict with ${pr.base ?? 'the base branch'}: merge the base, then run the resolution round`, mergeState: m.mergeState });
            }
          }
          if (missing.length > 0) {
            const named = (state) => staleFails.filter((s) => s.state === state).map((s) => s.name).join(', ');
            const failNote = named('stale-fail') ? `a draft-era failure stands for: ${named('stale-fail')}` : '';
            const supersededNote = named('superseded') ? `a superseded failure stands for: ${named('superseded')}` : '';
            const notes = [skipNote, failNote, supersededNote].filter(Boolean);
            return result(EXIT.FAILED, 'missing', { message: `no result appeared for: ${missing.map((s) => s.name).join(', ')}${notes.length ? `; ${notes.join('; ')}` : ''}` });
          }
          if (staleFails.length > 0) {
            // The failure was never replaced by a ready-era result, so it stands (a draft-era skip, if any, is listed with it).
            const listed = staleFails.map((s) => `${s.name}=fail${s.url ? ` (${s.url})` : ''} (${s.state === 'superseded' ? 'superseded by a newer attempt that never reported' : 'result predates ready'})`).join('; ');
            const rechecked = await confirmStatusFailures(staleFails);
            if (rechecked !== undefined) return rechecked;
            return failedResult(`failed: ${listed}${skipNote ? `; ${skipNote}` : ''}`, staleFails);
          }
          return result(EXIT.FAILED, 'stale-skipped', { message: `only a draft-era skipped result exists for: ${stale.map((s) => s.name).join(', ')}: their workflow did not run on the ready event: re-run it or ask the owner` });
        }
      }
      if (notOwed.length === 0) {
        if (elapsed() >= timeoutMs) return result(EXIT.FAILED, 'timeout', { message: `still waiting after ${Math.round(elapsed() / 1000)}s: ${describe(waiting)}` });
        return null;
      }
      // reported in `notOwed`, not as a check that is missing (the failed result below and the pass path both use this)
      last = { ...last, states: states.filter((s) => !notOwedState(s)) };
      if (bad.length > 0) {
        // --wait-all skipped the failure branch above while a merge check was still waiting: now that it is notOwed, a failed required
        // check must still end the wait `failed`, never `passed`.
        const rechecked = await confirmStatusFailures(bad);
        if (rechecked !== undefined) return rechecked;
        return failedResult(`failed: ${bad.map((s) => `${s.name}=${s.state}${s.url ? ` (${s.url})` : ''}`).join('; ')}`, bad);
      }
    }

    // Everything is terminal-good. Re-read the PR once more: the head must not have moved, and it must not be a draft again.
    const again = await readers.pr();
    if (again.head !== head) return result(EXIT.FAILED, 'head-moved', { message: `the head moved from ${head} to ${again.head}`, newHead: again.head });
    if (again.isDraft) return result(EXIT.FAILED, 'draft', { message: 'the PR went back to draft' });
    if ((again.base ?? null) !== base) return baseChanged(again.base);
    if (unverified) return unverifiedResult();
    const { failures: unrequired, advisory, holding, promoted } = await unrequiredFailures(obs, identities, pr);
    if (unrequired.length > 0) {
      // a status failure, or a superseded check run failure promoted by a suite read newer than the snapshot, is confirmed by one more read first
      if (!confirmed && unrequired.some((f) => statusBasis.has(f) || promoted.has(f.name))) return decide(await reread(), true);
      return failedResult(`failed: ${unrequired.map((s) => `${s.name}=${s.state}${s.url ? ` (${s.url})` : ''}`).join('; ')} (not a required check on this branch: a check the repo's own merge command may require)`, unrequired);
    }
    // a superseded non-required failure whose later attempt still runs: it may yet be replaced, so keep waiting (bounded by --timeout like a required superseded state)
    if (holding.length > 0) {
      if (elapsed() >= timeoutMs) return result(EXIT.FAILED, 'timeout', { message: `still waiting after ${Math.round(elapsed() / 1000)}s: a later attempt of the workflow run is still running and the failed non-required check(s) it superseded may yet be replaced: ${holding.join(', ')}` });
      return null;
    }
    const others = await otherChecks(obs, identities);
    // A `needs:`-gated job has no check run until its predecessor finishes: an unfinished workflow run of the head still counts as a running other (R1-B2; the same headRuns read as findHolder).
    // The poll's memoized read is reused (the statusSuperseded / cancelledSupersession read); one that could not look (undefined) is read again here, so a failing reader still throws into the poll loop and is retried.
    let anyActiveRun = false;
    if (readers.headRuns) {
      for (const w of (await getHeadRuns(pr)) ?? (await readers.headRuns(head))) {
        if (w && ACTIVE_WORKFLOW_RUN.has(w.status)) {
          // an advisory job is not waited on: neither is its own workflow run when every check run of that run's suite is advisory (R5-B1; the workflow and job names differ, so the suite is the link)
          const suiteRuns = w.check_suite_id === undefined || w.check_suite_id === null ? [] : obs.checkRuns.filter((r) => r?.check_suite?.id === w.check_suite_id);
          if (suiteRuns.length > 0) {
            const advisoryNames = await advisorySet();
            // ...but only when the whole workflow is: a `needs:`-gated job of it has no check run yet and must not be passed over (#1594)
            if (suiteRuns.every((r) => advisoryNames.has(r?.name)) && (await workflowKnownAdvisory(w, advisoryNames))) continue;
          }
          anyActiveRun = true;
          others.push({ name: w.name ?? `workflow run ${w.id ?? '?'}`, status: w.status, url: w.html_url ?? null });
        }
      }
    }
    const owedNote = { ...(notOwed.length > 0 ? { notOwed } : {}), ...(advisory.length > 0 ? { advisory } : {}) };
    // The required checks are green but a non-required check of the head is still running: keep waiting for it until --timeout (a red or finished one ends the wait as `passed` with `others`).
    const running = others.filter((o) => RUNNING_OTHER.has(o.status));
    const runningSignature = running.map((o) => `${o.name}=${o.status}`).join(', ');
    if (runningSignature !== lastOthersSignature) {
      lastOthersSignature = runningSignature;
      if (running.length > 0) onProgress(`waiting for non-required: ${runningSignature}`);
    }
    if (running.length > 0 && elapsed() < timeoutMs) return null;
    // The check runs were read before the workflow runs: a gated job created and finished in between is in neither list. With no run active any more and the verdict about to be given, read the check runs once more (R2-B1; never a third pass, and not on a poll that keeps waiting, R3-F1).
    if (readers.headRuns && !anyActiveRun && !confirmed) return decide(await reread(), true);
    await markStatusRuns(states, Date.parse(await getReadyAt(pr))); // a failed timeline read throws into the poll loop and is retried: the pass is dated against ready, never reported without readyAt / predatesReady
    if (others.length > 0) {
      const list = (xs) => xs.map((o) => `${o.name}=${o.status}`).join(', ');
      const red = others.filter((o) => !RUNNING_OTHER.has(o.status));
      // Only a running entry is waited for (restarts are capped by the hand-off guide). A CURRENT failure never gets here (it ends the wait `failed`, see unrequiredFailures), so a red entry is one that is not current (it predates the ready event and was never re-run, or a newer run that is still running superseded it): the code does not tell which, so the message does not claim either; it is named to the owner.
      const advice = [...(running.length > 0 ? [`still running: ${list(running)}: start ci-wait again (up to the restart cap in the hand-off guide), then name the still-running check to the owner and hand off`] : []), ...(red.length > 0 ? [`red: ${list(red)}: not current (predates ready and never re-run, or superseded by a newer run that is still running): a current failure would have ended the wait failed; name it to the owner in the hand-off`] : [])].join('; ');
      return result(EXIT.OK, 'passed', { ...owedNote, others, message: `passed, but ${others.length} other check(s) on this PR are not green: ${list(others)}: ${advice}` });
    }
    return result(EXIT.OK, 'passed', { ...owedNote, others });
    };
    return decide({ checkRuns: await readers.checkRuns(pr.head), statuses: await readers.statuses(pr.head) }, false);
  };

  for (;;) {
    let outcome = null;
    try {
      outcome = await poll();
      readFailures = 0;
    } catch (err) {
      lastError = err;
      readFailures += 1;
      if (readFailures >= MAX_READ_FAILURES) {
        return result(EXIT.UNAVAILABLE, 'github', { message: `${readFailures} GitHub reads in a row failed: ${String(lastError?.message ?? lastError).split('\n')[0]}` });
      }
      if (elapsed() >= timeoutMs) return result(EXIT.FAILED, 'timeout', { message: `GitHub reads kept failing until the ${Math.round(timeoutMs / 1000)}s limit` });
    }
    if (outcome) return outcome;
    await clock.sleep(intervalMs);
  }
}
