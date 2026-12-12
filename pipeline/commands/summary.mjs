// `pipeline summary --pr N --outcome O [--built TEXT]`: upserts the PR's single summary
// comment (rendered from the review state, the Fable model proofs and the follow-up issues, with the run record riding in
// it) and prints the agent-log line for this run.
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { EXIT, UsageError, intOption, parseCommandArgs, requireOption } from '../lib/cli.mjs';
import { guarded, resolveRepo } from '../lib/cmd-common.mjs';
import { createGitHub, guardGh } from '../lib/github.mjs';
import { emptyState, loadState } from '../lib/state.mjs';
import { loadConfig } from '../lib/config.mjs';
import { summarySections } from '../lib/render.mjs';
import { recordForOutcome } from '../lib/run-record.mjs';
import { postCostBooking } from '../lib/cost-booking.mjs';
import { costReport, guardLogFile, readGuardLog } from '../lib/run-cost.mjs';
import { writeRunRecord } from '../lib/run-progress.mjs';
import { readSummaryComment } from '../lib/summary-comment.mjs';
import { DEFAULT_OUTCOME, buildAgentLogLine } from '../lib/agentlog.mjs';
import { codexUsage, codexUsageSuffix } from '../lib/codex-usage.mjs';
import { inlineOptionValues } from '../lib/cmd-io.mjs';
import { readModelProofs, reviewBaseRef } from '../lib/review-context.mjs';
import { testsAdded } from '../lib/diff.mjs';
import { diffFiles, refExists } from '../lib/git.mjs';
import { pushedWhileReadyOf } from '../lib/ci-usage-pr.mjs';
import { RELEASE_OUTCOMES, releaseIssues } from '../lib/issue-claim.mjs';

export const meta = {
  summary: 'upsert the PR summary comment and print the agent-log line',
  usage: 'pipeline summary --pr N --outcome O [--built TEXT] [--session ID]... [--repo DIR]   -> {ok, url, agentLogLine, pendingLogLine?, cost, codexUsage, testsAdded?}   (testsAdded: "Tests added: N files, M cases; changed source lines : test lines = a : b" from the PR diff and integrity.test_globs; a soft signal, left out when it cannot be computed or the diff has no changed line)   (pendingLogLine: only for --outcome merged, the same line with outcome "merged — prod smoke pending"; both lines end with " · Codex 7d: N runs (H high[, X xhigh])" when the pipeline ran Codex in the last 7 days, any repo: codexUsage {runs, high, xhigh, failed}, from <home>/.claude/pipeline-state/codex-usage.jsonl)',
};

// These stops never reach a review round (verify red three times, Codex out in round 1) or happen after the run's state
// is no longer the point (a stop on a gate, the owner closing the PR, an outside merge), so there may be no state.json to
// render from. They still get a comment and a log line: rounds are empty, the verify report (if any) names where it stopped.
const NO_STATE_OUTCOMES = new Set(['blocked', 'awaiting-review', 'stopped', 'closed', 'merged-externally']);

async function verifyDetail(root) {
  let file = join(root, '.verify', 'report.json');
  try {
    const loaded = await loadConfig(root);
    if (loaded.ok) file = join(root, loaded.config.verify.report);
  } catch { /* the default location will do */ }
  try {
    const report = JSON.parse(readFileSync(file, 'utf8'));
    const failed = (report?.steps ?? []).find((s) => s?.status === 'fail');
    if (failed?.name) return `verify failed at step ${String(failed.name).slice(0, 60)}${report.mode ? ` (${String(report.mode).slice(0, 20)})` : ''}`;
  } catch { /* no usable report */ }
  return null;
}

// FOLLOW-UP items that have an issue filed, once per finding (the same fingerprint can come back in a later round).
function followupsOf(state) {
  const seen = new Set();
  const out = [];
  for (const round of state.rounds ?? []) {
    for (const item of round.items ?? []) {
      if (item.final?.decision !== 'FOLLOW-UP' || !item.followupIssue) continue;
      const key = item.fingerprint || item.id;
      if (seen.has(key)) continue;
      seen.add(key);
      const issue = typeof item.followupIssue === 'object' ? item.followupIssue : { url: item.followupIssue };
      out.push({ id: item.id, title: item.title, ...issue });
    }
  }
  return out;
}

// Where the guard hooks' deny log is (tests and odd installs point PIPELINE_GUARD_LOG_FILE at another file).
const guardLogPath = (ctx) => ctx.guardLogFile ?? ctx.env?.PIPELINE_GUARD_LOG_FILE ?? guardLogFile();

// The sessions the run already knows: the replay's when the PR has bookings (Mode B), else the record's (Mode L, as before bookings existed); null when the PR's cost is unavailable: what it
// knows is then incomplete, so no guard count is made from it (a count from a partial session list would replace the sessions it names).
function knownSessions(summary) {
  const c = summary.cost;
  if (c.unavailable !== undefined) return null;
  if (c.mode === 'bookings') return c.cost.sessions ?? [];
  return summary.status === 'ok' ? (summary.record.cost?.sessions ?? []) : [];
}

// How many commands the guards denied to this run's sessions: the ones the run already knows plus --session.
// No session known, or no log file (the guards have not written one yet): nothing is counted and the old count stays.
function guardBlocksFor(known, extraSessions, ctx) {
  const sessions = [...new Set([...known, ...extraSessions])];
  if (!sessions.length) return { blocks: undefined, bySession: undefined, warnings: [] };
  const log = readGuardLog(guardLogPath(ctx), sessions);
  if (!log.present) return { blocks: undefined, bySession: undefined, warnings: [] };
  return { blocks: log.blocks, bySession: log.bySession, warnings: log.skipped ? [`guard log: ${log.skipped} unreadable line(s) skipped`] : [] };
}

export const run = guarded(async (argv, ctx) => {
  const { values } = parseCommandArgs(inlineOptionValues(argv, ['--outcome', '--built', '--session']), {
    pr: { type: 'string' }, outcome: { type: 'string' }, built: { type: 'string' }, repo: { type: 'string' },
    session: { type: 'string', multiple: true },
  }, { allowPositionals: false });
  const pr = intOption(values, 'pr', { required: true, min: 1 });
  const outcome = requireOption(values, 'outcome');
  const root = resolveRepo(values, ctx);

  let state;
  try {
    state = loadState(root);
  } catch (err) {
    throw new UsageError(err.message);
  }
  let detail = null;
  if (!state) {
    if (!NO_STATE_OUTCOMES.has(outcome)) {
      throw new UsageError(`no review state at ${join(root, '.review', 'state.json')}: the summary comment is rendered from it (only --outcome ${[...NO_STATE_OUTCOMES].join('|')} can be summarised without one)`);
    }
    state = emptyState({ repo: '', pr, branch: '', risk: null });
    detail = outcome === 'blocked' ? await verifyDetail(root) : null;
  }

  // A soft signal for the owner's report (never a gate): how many tests the PR adds against how much source it changes. Any failure, or a diff with no changed line, leaves the line out.
  // Measured against the PR's own base branch (a stacked PR is not charged for the PR below it); a base ref that is not there falls back to the default branch.
  const testsAddedFor = async (baseRefName) => {
    try {
      const loaded = await loadConfig(root);
      if (!loaded.ok) return undefined;
      const own = typeof baseRefName === 'string' && baseRefName !== '' ? reviewBaseRef(root, loaded.config, baseRefName) : null;
      const baseRef = own !== null && refExists(own, { cwd: root }) ? own : reviewBaseRef(root, loaded.config);
      const added = testsAdded(diffFiles(baseRef, 'HEAD', { cwd: root }), loaded.config.integrity.test_globs);
      // An empty diff (HEAD already inside the base ref, e.g. after a merge-commit merge) says nothing about the PR: no line rather than a line of zeros.
      return added.sourceLines + added.testLines > 0 ? added.line : undefined;
    } catch { return undefined; /* the line is left out */ }
  };
  const gh = createGitHub({ cwd: root, env: ctx.env });
  const ciUsage = await pushedWhileReadyOf({ root, gh, pr }); // ci.draft_while_iterating only; report only, never throws
  return guardGh(async () => {
    const view = gh.prView(pr, ['title', 'headRefName', 'baseRefName', 'headRefOid', 'id']);
    const { title } = view;
    const testsAddedLine = await testsAddedFor(view.baseRefName);
    const sections = summarySections(state, { outcome: detail ? `${outcome} — ${detail}` : outcome, built: values.built, followups: followupsOf(state), modelProofs: readModelProofs(root, state), testsAdded: testsAddedLine, ciNote: ciUsage.note });
    // The weekly Codex spend rides at the end of the line (agent-log close's pending-line match tolerates it).
    const usage = codexUsage({ env: ctx.env, ...(ctx.home ? { home: ctx.home } : {}) });
    const usageText = codexUsageSuffix(usage);
    const agentLogLine = buildAgentLogLine({ state, pr, title, outcome }) + usageText;
    // The run record rides in the same comment: keep the one a checkpoint wrote, set how the run ended.
    const existing = readSummaryComment(gh, pr, { prNode: view.id });
    if (existing.status === 'unsupported') throw new UsageError('the summary comment carries a run record from a newer pipeline version: update the pipeline CLI first');
    const known = knownSessions(existing);
    const guard = known === null ? { blocks: undefined, bySession: undefined, warnings: [] } : guardBlocksFor(known, values.session ?? [], ctx);
    const outcomeOpts = {
      repo: gh.repo().slug, pr, branch: view.headRefName, baseRef: view.baseRefName, head: view.headRefOid,
      outcome, detail, agentLogLine, host: hostname(), now: Date.now(), repoName: (old) => gh.apiText(`repos/${old}`, '.full_name'),
    };
    const first = recordForOutcome(existing.status === 'ok' ? existing.record : null, outcomeOpts);
    const { warnings } = first;
    warnings.push(...guard.warnings, ...ciUsage.warnings);
    // The run's sessions and guard-deny counts are a cost booking (never the record's cost section), posted only when this run really updates them: --session given, or the guard log yields a count (a measured 0
    // counts). An outcome-only summary posts nothing. A booking that cannot be made is a warning here, never the exit code: the summary is written anyway.
    const bookingPatch = { ...(values.session?.length ? { sessions: values.session } : {}), ...(guard.blocks !== undefined ? { guardBlocks: guard.blocks, guardBySession: guard.bySession } : {}) };
    if (Object.keys(bookingPatch).length > 0) {
      const b = postCostBooking(gh, pr, bookingPatch).output;
      const prefix = b.ok === true ? 'the sessions / guard counts were booked, but not confirmed' : 'the sessions / guard counts were not booked';
      const ws = (b.ok && b.confirmed === true ? b.warnings : [`${prefix}: ${b.warnings.join('; ')}`]).map((w) => w.slice(0, 400));
      for (const w of ws) if (!warnings.includes(w)) warnings.push(w);
    }
    // A run that stopped without a merge gives its issues back (the in-progress claim of `P issues claim`): exactly the claim of the record this summary writes (a record bound to another PR is not
    // used), the PR body's issues only when there is no claim at all. A failure is only a warning. The record then drops what was released, so a later summary never releases it again (a failed one stays);
    // a body-derived list is recorded too (even empty), so a retry never reads a body edited since. If the record write fails the removed labels go back: the record still claims them.
    const release = RELEASE_OUTCOMES.includes(outcome) ? releaseIssues(gh, pr, first.record.claimed) : null;
    if (release) warnings.push(...release.warnings);
    // (the writer builds again on the comment it re-reads, and on a replacement record: the outcome and the agent log line are not lost with the old record)
    const record = (fresh) => {
      const r = recordForOutcome(fresh.status === 'ok' ? fresh.record : null, outcomeOpts).record;
      const claim = r.claimed ?? release?.targets;
      if (release && claim !== undefined) {
        // an issue whose label is on again was claimed anew by this PR after the removal: it stays recorded
        const back = release.reclaimed();
        const left = claim.filter((n) => !release.settled.includes(n) || back.includes(n));
        r.claimed = left.slice(0, 50); // (the record decoder refuses a longer list)
        const dropped = left.slice(50);
        const w = `in-progress: ${dropped.length} issue(s) not recorded for a retry (the run record keeps 50: ${dropped.slice(0, 5).map((n) => `#${n}`).join(', ')}${dropped.length > 5 ? ', ...' : ''})`;
        if (dropped.length > 0 && !warnings.includes(w)) warnings.push(w);
      }
      return r;
    };
    let posted;
    try {
      posted = writeRunRecord(gh, pr, { record, sections, firstRead: existing, retry: true, prNode: view.id });
    } catch (err) {
      // The write may have landed before its answer was lost: restore only what the stored record still claims.
      let stored;
      try {
        const now = readSummaryComment(gh, pr, { prNode: view.id });
        if (now.status === 'ok') stored = now.record.claimed;
      } catch { /* unreadable: restore all */ }
      release?.restore(stored);
      throw err;
    }
    for (const w of posted.warnings) if (!warnings.includes(w)) warnings.push(w);
    for (const w of posted.cost?.warnings ?? []) if (!warnings.includes(w)) warnings.push(w);
    if (posted.cost?.unavailable !== undefined) warnings.push(`the booked cost is unavailable: ${posted.cost.unavailable}`);
    const shown = posted.cost?.mode === 'bookings' ? posted.cost.cost : posted.cost?.unavailable !== undefined ? null : posted.record.cost;
    const output = { ok: true, url: posted.url, action: posted.action, agentLogLine, step: posted.record.step, cost: shown === null ? null : costReport(shown), codexUsage: usage, ...(testsAddedLine === undefined ? {} : { testsAdded: testsAddedLine }), warnings };
    if (ciUsage.field) output.pushedWhileReady = ciUsage.field;
    // A merged run under `production.watch: workflow` logs the line `agent-log close` later resolves from the CI smoke result.
    if (outcome === 'merged') output.pendingLogLine = buildAgentLogLine({ state, pr, title, outcome: DEFAULT_OUTCOME }) + usageText;
    return { exitCode: EXIT.OK, output };
  });
});
