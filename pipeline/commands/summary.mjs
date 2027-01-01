// `pipeline summary --pr N --outcome O [--built TEXT]`: upserts the PR's single summary
// comment (rendered from the review state, the Fable model proofs and the follow-up issues, with the run record riding in
// it) and prints the agent-log line for this run.
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { EXIT, OutboundScanBlocked, UsageError, intOption, parseCommandArgs, requireOption } from '../lib/cli.mjs';
import { Fail, guarded, resolveRepo } from '../lib/cmd-common.mjs';
import { createGitHub, guardGh } from '../lib/github.mjs';
import { publishQueued } from './agent-log.mjs';
import { emptyState, loadState } from '../lib/state.mjs';
import { loadConfig } from '../lib/config.mjs';
import { carriedLine, headsOfLine, readyLine, summarySections } from '../lib/render.mjs';
import { recordForOutcome } from '../lib/run-record.mjs';
import { postCostBooking } from '../lib/cost-booking.mjs';
import { costReport, guardLogFile, readGuardLog } from '../lib/run-cost.mjs';
import { writeRunRecord } from '../lib/run-progress.mjs';
import { prNodeReader, readSummaryComment } from '../lib/summary-comment.mjs';
import { DEFAULT_OUTCOME, buildAgentLogLine } from '../lib/agentlog.mjs';
import { codexUsage, codexUsageSuffix } from '../lib/codex-usage.mjs';
import { inlineOptionValues } from '../lib/cmd-io.mjs';
import { readModelProofs, reviewBaseRef } from '../lib/review-context.mjs';
import { testsAdded } from '../lib/diff.mjs';
import { diffFiles, refExists } from '../lib/git.mjs';
import { pushedWhileReadyOf } from '../lib/ci-usage-pr.mjs';

export const meta = {
  summary: 'upsert the PR summary comment and print the agent-log line',
  usage: 'pipeline summary --pr N --outcome O [--built TEXT] [--session ID]... [--no-publish] [--repo DIR]   -> {ok, url, agentLogLine, agentLog?, pendingLogLine?, cost, codexUsage, testsAdded?}   (testsAdded: "Tests added: N files, M cases; changed source lines : test lines = a : b" from the PR diff and integrity.test_globs; a soft signal, left out when it cannot be computed or the diff has no changed line)   (pendingLogLine: only for --outcome merged, the same line with outcome "merged — prod smoke pending"; both lines end with " · Codex 7d: N runs (H high[, X xhigh])" when the pipeline ran Codex in the last 7 days, any repo: codexUsage {runs, high, xhigh, failed}, from <home>/.claude/pipeline-state/codex-usage.jsonl)'
    + '   agentLog: after the comment is posted, summary publishes its own agentLogLine as `agent-log publish --line` does (no second command): {published:true, commit?, lines, remaining}, or {published:false, held, commit?, lines, remaining} when an entry already queued for the same line keeps it held until its PR merges, or {published:false, discarded, commit?, lines, remaining} when such an entry was dropped because its PR closed without merging (the line did not reach the log), or {published:false, error, message} plus a warning when it could not (the line stays queued unless the config or the queue lock stopped it first; the exit code does not change), or {published:false, skipped} when config.agent_log is empty. Not published, and no agentLog: --no-publish, and --outcome merged (that run chooses between agentLogLine and pendingLogLine and publishes it itself)',
};

// The run's own log line goes out with the comment (one command per stop, not two). The comment is already written, so nothing here changes the exit code.
async function publishOwnLine({ root, ctx, gh, line, warnings }) {
  try {
    const loaded = await loadConfig(root);
    if (!loaded.ok) throw new Fail(EXIT.USAGE, { ok: false, error: 'config', message: loaded.errors.join('; ') });
    const { config } = loaded;
    if (typeof config.agent_log !== 'string' || config.agent_log.trim() === '') return { published: false, skipped: 'config.agent_log is empty' };
    const { output, unpublished } = await publishQueued({ root, ctx, config, gh, explicit: line });
    // An entry that already held this same line for a PR keeps its hold, or is dropped with its PR: the publish succeeds without it.
    const why = {
      held: { held: 'an entry already queued for this line holds it until its PR merges' },
      discarded: { discarded: 'the entry queued for this line was dropped because its PR closed without merging' },
    }[unpublished];
    return { published: !why, ...why, ...(output.commit ? { commit: output.commit } : {}), lines: output.lines, remaining: output.remaining };
  } catch (err) {
    const error = (err instanceof Fail ? err.output?.error : undefined) ?? 'publish-failed';
    const message = String((err instanceof Fail ? err.output?.message : undefined) ?? err?.message ?? err).slice(0, 600);
    warnings.push(`the agent-log line was not published (${error}): ${message}`.slice(0, 400));
    return { published: false, error, message };
  }
}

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
    session: { type: 'string', multiple: true }, 'no-publish': { type: 'boolean' },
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
    // Pinned to the repository the comment is written to: GH_REPO's PR of the same number has another branch, and the saved record would not bind to it.
    const { slug, host } = gh.repo();
    const view = gh.prView(pr, ['title', 'headRefName', 'baseRefName', 'headRefOid'], { repo: host ? `${host}/${slug}` : slug });
    const { title } = view;
    const testsAddedLine = await testsAddedFor(view.baseRefName);
    // The weekly Codex spend rides at the end of the line (agent-log close's pending-line match tolerates it).
    const usage = codexUsage({ env: ctx.env, ...(ctx.home ? { home: ctx.home } : {}) });
    const usageText = codexUsageSuffix(usage);
    const agentLogLine = buildAgentLogLine({ state, pr, title, outcome }) + usageText;
    // The run record rides in the same comment: keep the one a checkpoint wrote, set how the run ended.
    const prNode = prNodeReader(gh, pr);
    const existing = readSummaryComment(gh, pr, { prNode });
    if (existing.status === 'unsupported') throw new UsageError('the summary comment carries a run record from a newer pipeline version: update the pipeline CLI first');
    const known = knownSessions(existing);
    const guard = known === null ? { blocks: undefined, bySession: undefined, warnings: [] } : guardBlocksFor(known, values.session ?? [], ctx);
    const outcomeOpts = {
      repo: gh.repo().slug, pr, branch: view.headRefName, baseRef: view.baseRefName, head: view.headRefOid,
      outcome, detail, agentLogLine, host: hostname(), now: Date.now(), repoName: (old) => gh.apiText(`repos/${old}`, '.full_name'),
    };
    const { warnings } = recordForOutcome(existing.status === 'ok' ? existing.record : null, outcomeOpts);
    // (the writer builds again on the comment it re-reads, and on a replacement record: the outcome and the agent log line are not lost with the old record)
    const record = (fresh) => recordForOutcome(fresh.status === 'ok' ? fresh.record : null, outcomeOpts).record;
    warnings.push(...guard.warnings);
    // The run's sessions and guard-deny counts are a cost booking (never the record's cost section), posted only when this run really updates them: --session given, or the guard log yields a count (a measured 0
    // counts). An outcome-only summary posts nothing. A booking that cannot be made is a warning here, never the exit code: the summary is written anyway.
    const bookingPatch = { ...(values.session?.length ? { sessions: values.session } : {}), ...(guard.blocks !== undefined ? { guardBlocks: guard.blocks, guardBySession: guard.bySession } : {}) };
    if (Object.keys(bookingPatch).length > 0) {
      const b = postCostBooking(gh, pr, bookingPatch).output;
      const prefix = b.ok === true ? 'the sessions / guard counts were booked, but not confirmed' : 'the sessions / guard counts were not booked';
      const ws = (b.ok && b.confirmed === true ? b.warnings : [`${prefix}: ${b.warnings.join('; ')}`]).map((w) => w.slice(0, 400));
      for (const w of ws) if (!warnings.includes(w)) warnings.push(w);
    }
    // A push found while the PR was ready stays true (never dropped): the line names every head the summary comment already holds (read from the writer's FRESH read of it) plus the heads this check found,
    // earlier first. A check that finds fewer heads, none, or reaches no verdict (PR closed, read error, cut list) therefore never erases a head; with no earlier line the check's own line is used.
    // `carried` is set when only the earlier line is kept for a check with no verdict: the check's warnings are then dropped; with no earlier line it warns as before.
    let carried;
    const modelProofs = readModelProofs(root, state);
    let omitFindings = false;
    const sections = (fresh) => {
      const earlierLine = carriedLine(fresh.sections);
      // an earlier sha12 and a found head are the same head only when the found whole sha starts with it, each earlier entry matching at most one found head (two heads that share a prefix stay two)
      const foundNew = [...(ciUsage.heads ?? [])];
      const earlierHeads = earlierLine === undefined ? [] : headsOfLine(earlierLine);
      for (const e of earlierHeads) { const i = foundNew.findIndex((f) => f.startsWith(e)); if (i >= 0) foundNew.splice(i, 1); }
      const heads = [...earlierHeads, ...foundNew.map((f) => f.slice(0, 12))];
      carried = earlierLine !== undefined && ciUsage.noVerdict === true ? earlierLine : undefined;
      const ciNote = heads.length > 0 ? readyLine(heads) : undefined;
      // a function of the room the writer leaves beside the status block and the record: the lists shrink to fit it (#1202)
      return (room) => summarySections(state, { outcome: detail ? `${outcome} — ${detail}` : outcome, built: values.built, followups: followupsOf(state), modelProofs, testsAdded: testsAddedLine, ciNote, room, omitFindings });
    };
    // The review-finding lists are rendered by the pipeline from the reviewers' text (file paths included), which the author cannot reword: when the outbound scan refuses them, they are left out (#1396).
    // Decided BEFORE the single write, from the lists alone (not the author's --built text, not the outcome detail), so a refusal of the run-resumed event or of the author's text fails exactly as it always did.
    // The PR title rides in the agent-log line inside the run record, which the body scan cannot read: scan the line itself, and a refusal fails like a refused body (nothing is posted, no retry).
    gh.scanOutbound(() => [{ kind: 'agent-log line', text: agentLogLine }]);
    try {
      gh.scanOutbound(() => [{ kind: 'body', text: summarySections(state, { outcome, modelProofs, followups: followupsOf(state) }) }]);
    } catch (err) {
      if (!(err instanceof OutboundScanBlocked) || typeof err.extra?.exited !== 'number' || !err.extra.kinds?.split(', ').includes('body')) throw err;
      omitFindings = true;
      warnings.push('the outbound scan refused the review-finding lists of the summary comment: they were left out (Outliers, Suggestions implemented, Follow-up issues, Rejected ideas)');
    }
    const posted = writeRunRecord(gh, pr, { record, sections, firstRead: existing, retry: true, prNode });
    if (carried === undefined) warnings.push(...ciUsage.warnings);
    for (const w of posted.warnings) if (!warnings.includes(w)) warnings.push(w);
    for (const w of posted.cost?.warnings ?? []) if (!warnings.includes(w)) warnings.push(w);
    if (posted.cost?.unavailable !== undefined) warnings.push(`the booked cost is unavailable: ${posted.cost.unavailable}`);
    const shown = posted.cost?.mode === 'bookings' ? posted.cost.cost : posted.cost?.unavailable !== undefined ? null : posted.record.cost;
    const output = { ok: true, url: posted.url, action: posted.action, agentLogLine, step: posted.record.step, cost: shown === null ? null : costReport(shown), codexUsage: usage, ...(testsAddedLine === undefined ? {} : { testsAdded: testsAddedLine }), warnings };
    if (omitFindings) output.outliersOmitted = true;
    if (ciUsage.field) output.pushedWhileReady = ciUsage.field;
    // A merged run under `production.watch: workflow` logs the line `agent-log close` later resolves from the CI smoke result.
    if (outcome === 'merged') output.pendingLogLine = buildAgentLogLine({ state, pr, title, outcome: DEFAULT_OUTCOME }) + usageText;
    else if (values['no-publish'] !== true) output.agentLog = await publishOwnLine({ root, ctx, gh, line: agentLogLine, warnings });
    return { exitCode: EXIT.OK, output };
  });
});
