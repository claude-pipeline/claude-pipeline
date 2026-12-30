// Bundles that chain existing pipeline steps so the controller spends one turn where it spent two to ten. codex and publish chain repeat-safe steps
// and may be run again; apply and fixed are ONE SHOT (their steps are not all repeat-safe).
//
//   round codex   --pr N --round R [--base B] [--head H] [--max-minutes 60]   Codex's round, start to finish. Run it in the BACKGROUND
//                 (Bash run_in_background): it waits for the Codex job, so the controller is woken once. codex-review --plan, job start,
//                 the wait, the result, and (a Fable round with no arbiter record) `arbiter needed`.
//   round publish --pr N --round R                                              the publish half of a round: cap-low deferral, triage comment, follow-up
//                 issues, the comment again (issue links), the accepted items, state outcome.
//   round apply   --pr N --round R --agent-id ID                                the judge or the arbiter came back: its cost, its ruling, then publish.
//   round fixed   --pr N --round R --ids a,b --agent-id ID [--retry]            the fix is pushed: the implementer's cost, mark-implemented, state outcome.
//
// Each step is the existing command, run as its own CLI process, so it keeps its own admission, lock, lease and JSON; a failing step's JSON
// is handed back unchanged. Nothing here decides anything a step does not: codex and publish book and rule nothing, apply applies the ruling of
// the agent it is given, and no bundle discards a round, pushes, merges or asks the owner.
// Exit codes follow the step that stopped the bundle (0 ok, 1 refused / failed, 2 usage / environment, 3 dependency unavailable).
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { claudeCodeStatus } from '../lib/claude-code-version.mjs';
import { EXIT, UsageError, intOption, parseCommandArgs, requireOption } from '../lib/cli.mjs';
import { Fail, guarded, requireConfig, resolveRepo } from '../lib/cmd-common.mjs';
import { expectationOf } from '../lib/fix-verify.mjs';
import { findSubagentTranscript, firstPromptOf } from '../lib/transcript.mjs';
import { isAccepted } from './state.mjs';
import { judgeTag, settleRefusal } from './triage.mjs';
import { shQuote } from './update.mjs';
import { revParse } from '../lib/git.mjs';
import { readJob, waitJob } from '../lib/jobs.mjs';
import { defaultRoundRange } from '../lib/review-round.mjs';
import { seamValue } from '../lib/seams.mjs';
import { loadState } from '../lib/state.mjs';
import { ensureRoundDir, roundDir, setAsideRemedy, writeFileAtomic } from '../lib/review-context.mjs';

export const meta = {
  summary: 'one command for Codex\'s review round (codex), the publish half of a round (publish), a returned judge or arbiter (apply) or a pushed fix (fixed)',
  usage: [
    'pipeline round codex --pr N --round R [--base B] [--head H] [--max-minutes M] [--repo DIR]   (M default 60, max 120)   RUN IT IN THE BACKGROUND (Bash run_in_background): it waits for Codex',
    '  -> exit 0 {ok, codex:{counts, codexPath, baseOnly?, resolutionOnly?, catchUp?, testOnly?, reviewKind?, resolutionIneligible?, fromState?}, reviewer, arbiter?}   reviewKind = what the round reviewed (merge-base | previous | synthetic | resolution | conflict (a round on the changes of the PR itself plus how each conflict with the default branch was resolved; counted unless catchUp or testOnly is true: reviewed in full, not counted, no owner grant) | whole-pr; synthetic with no change of its own is baseOnly), resolutionIneligible = why the free resolution-only round was refused (the short code, e.g. history-nonmerge), display only   arbiter: the JSON of `arbiter needed --pr N --round R` verbatim, run once when reviewer is fable and the round has no arbiter record',
    '     (with an arbiter record: arbiterState:{recorded, proofOk}; `arbiter needed` is not a read, so it is not called again)',
    '  -> exit 1 {ok:false, error:"stale-terminal", restartRequired:true, claudeCode, advice, started:false}, no step: a Fable round in a terminal whose Claude Code is older than the installed one stops before Codex runs; nothing was started or recorded. A finished or running job is still picked up',
    '  -> a failed `arbiter needed` (non-zero exit or no JSON): {ok:false, step:"arbiter-needed", error, result:<its JSON>, codex, reviewer} with the step\'s exit code (error copied from the child; same shape as round publish), e.g. stale-terminal with restartRequired',
    '  -> exit 0 {ok, state:"running", next:"rerun round codex"}: still running after M minutes; the same command adopts the same job',
    '  -> exit 1 {ok:false, error:"parent-gone", next:"rerun round codex"}: the process that started the command (read when it began) was gone before the job was started: nothing was started; gone later: the same with state:"running", the job keeps running',
    '  -> a refusal or failure of a step is that step\'s JSON, unchanged, with its exit code (codex-review --plan, job start, codex-review: empty-range, base-mismatch, head-moved, round-cap, exit 3 unavailable / substitute …);',
    '     update-in-progress adds next:"rerun in a minute"; a job that was replaced by a newer run: {state:"replaced", next:"reconcile"} (never discard-round on its own); lost / missing: the job JSON',
    '  identity (before anything runs, and again before the result and the arbiter call): no .review/state.json is fine for round 1; else its pr must be N and R the next round, else exit 1 identity-mismatch',
    '  --base / --head default to what codex-review admits: the head is the checked-out HEAD, the base the previous round\'s toHead (round 1 or a whole-PR round: the merge base with the PR\'s real base branch, read from GitHub)',
    '  the Codex run is the job codex-rR tagged <pr>:<R>:<base>:<head>: the same tag running is adopted (no second start), another tag running is exit 1 job-conflict',
    '  the result is read from the job\'s whole stdout; when that is missing (an older runner) or was cut, and the state records round R, the report is built from the state, else {next:"job read"}',
    '  a round already recorded picks up a job codex-rR only when its tag\'s base:head are the recorded round\'s fromHead:toHead (a job left by a discarded round is never used: exit 1 identity-mismatch);',
    '  a round that is ALREADY recorded in the state is only picked up from its finished or running job (no Codex run in this call): every JSON of that call carries pickedUp:true; the checked-out HEAD must still be the recorded toHead (an explicit --head is compared with the job\'s instead), else exit 1 head-moved-since-round: do not rerun round R; next is `round codex --pr N --round R+1` only when round R is finished, else its finish step (`arbiter needed --pr N --round R` for a Fable round without a proven arbiter pass, or for judged items without a ruling; `triage light-lane --round R` on the light lane, else a judge-step pointer that is not a command, for items the judge has not seen; the arbiter reads the recorded range, not HEAD); a round no longer recorded at the job\'s range is exit 1 identity-mismatch',
    '     a job that ended non-zero while the state already records round R at the job tag base:head (round recorded another way, e.g. substitute apply) reports from the state ({codex:{fromState:true}}), not the failure JSON; a round recorded at another base:head (another writer, during the wait) leaves the job failure JSON as it is: never ok:true, never `arbiter needed`',
    '     a job that exited 0 while the state records round R at another base:head (round discarded and recorded again during the wait) is exit 1 identity-mismatch with next `state show --pr N`: nothing reported, never `arbiter needed`',
    '  the command exits early when the process that started it is gone (the job keeps running; rerun it)',
    'pipeline round publish --pr N --round R [--repo DIR]',
    '  -> exit 0 {ok, capDeferral:{applied, ids, refusals, rounds}, accepted:{ids, path, count}, followups:[{id, issue}], held:[ids], warnings, findingsOmitted?, outcome}; outcome is `state outcome` verbatim, needsHuman included (published first, then read); findingsOmitted:true when the outbound scan refused review-finding text and a step left it out (#1424)',
    '  steps, in order: triage cap-defer --pr N --round R · comment --pr N --kind triage · followups create --round R (and once more for each other round capDeferral.rounds names) · comment --pr N --kind triage · state show --round R --accepted · state outcome',
    '  capDeferral = `triage cap-defer` verbatim: at the last allowed round, accepts that are ALL low severity are turned into follow-up issues UNAPPLIED (review.cap_low_accepts): applied true when it did so now, ids = every deferred item of the state (also on a rerun, when applied is false), rounds = the rounds still to file; accepted.ids then excludes them: no implementer for them. A refusal is applied false and never stops the bundle',
    '  identity: .review/state.json is for PR N and records round R, else exit 1 identity-mismatch before anything runs',
    '  the first failing step stops it: {ok:false, step, ran:[steps done], error, result:<that step\'s JSON>} with that step\'s exit code; every step is repeat-safe, so the recovery is to run it again',
    'pipeline round apply --pr N --round R --agent-id ID [--repo DIR]   ONE SHOT: run it once per agent call (the judge or the arbiter), never again for the same id',
    '  -> exit 0 {ok, applied, cost, warnings, ...the answer of round publish}; applied = the JSON of the ruling; cost = the whole `cost` JSON plus its exitCode (a failed booking never stops the bundle)',
    '  -> judge only, nothing published: {ok, next:"settle", settle:[ids], remaining} (a test can still decide them) or {ok, next:"arbiter", arbiter:<`arbiter needed` JSON>, remaining:[]} (run it, then `round apply` with its id)',
    '  checks first, read only (exit 2, nothing booked or written): identity-mismatch (PR N, round R recorded) · not-found (no transcript of ID yet: the one stop where the same line is run again) · not-this-round (its description is neither the round\'s arbiter tag nor `pipeline-judge R<R> <d8>`, or it has the judge\'s description and is no `judge` agent) · fable-round',
    '  steps, in order: cost · arbiter apply --agent-id, or triage validate --agent-id (judge) · arbiter needed (judge) · round publish',
    '  the first failing step stops it: {ok:false, step, ran, error?, result:<that step\'s JSON>, remaining, cost, warnings?} with that step\'s exit code. Do what `result` says, then run the single commands in `remaining` ([] = result alone says what to do); never the bundle again',
    'pipeline round fixed --pr N --round R --ids a,b --agent-id ID [--retry] [--repo DIR]   ONE SHOT, run after the fix push: never again for the same id',
    '  -> exit 0 {ok, cost, warnings, marked:[ids], outcome, next}; outcome is `state outcome` verbatim; next says in words what comes (round N, rulings, extra round, clean) and starts nothing',
    '  checks first, read only (exit 2, nothing booked or written): identity-mismatch · not-accepted (every id is an accepted, unimplemented item of round R, as `state show --round R --accepted` lists them) · not-implementer (the agent type of ID) · other-checkout (the first prompt of ID names neither this checkout\'s absolute path nor a file under its .review/). No transcript of ID yet is only a warning: cost is {skipped:"no-transcript"}',
    '  steps, in order: state mark-implemented --ids a,b --pr N · cost (role implementer; --retry is passed to it; booked also when the mark is refused, not when another `round fixed` marked every id during this one: {skipped:"already-marked"}) · state outcome',
    '  the first failing step stops it as in round apply (a failed `cost` never does); remaining is [] when mark-implemented refused (fix that first) and the two state commands when it could not look (exit 3)',
  ].join('\n'),
};

// The doc a `next` that is not an action points at (path under skills/review/): printed as `doc`. test/docs-facts.test.mjs checks every one exists.
export const ROUND_DOCS = Object.freeze(['reference/special-rounds.md']);
const SPECIAL = ROUND_DOCS[0];
export const DEFAULT_MAX_MINUTES = 60;
export const MAX_MAX_MINUTES = 120;
const POLL_MS = 1000;
const BIN = fileURLToPath(new URL('../bin/pipeline.mjs', import.meta.url));

// One step: the pipeline CLI as a child process (its own lease, lock and JSON). -> { code, json, stdout, stderr }.
function step(root, args, ctx) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: root, env: ctx?.env ?? process.env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  return { code: r.status ?? EXIT.FAILED, ...parseJson(r.stdout), stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function parseJson(text) {
  try {
    const json = JSON.parse(text);
    return { json: json !== null && typeof json === 'object' ? json : null };
  } catch {
    return { json: null };
  }
}

const identityMismatch = (message, extra = {}) => new Fail(EXIT.FAILED, { ok: false, error: 'identity-mismatch', message, ...extra });

// The review state on disk, or null; one that cannot be read is exit 2 `state`, never "none".
export function readState(root) {
  try {
    return loadState(root, { cleanup: false });
  } catch (err) {
    throw new Fail(EXIT.USAGE, { ok: false, error: 'state', message: err.message });
  }
}

// The same admission review-round.mjs#checkRound applies, with the answer shaped for the controller. `mayBeRecorded`: round R may already be in the
// state (a finished job being picked up); otherwise R must be the next round. -> { state, recorded }.
function checkIdentity(root, pr, round, { mayBeRecorded = false } = {}) {
  const state = readState(root);
  if (state && state.pr !== pr) {
    throw identityMismatch(`.review/state.json belongs to PR #${state.pr}, not #${pr}: nothing was run.${setAsideRemedy(state.pr)}`);
  }
  const recorded = state?.rounds.some((r) => r.n === round) === true;
  if (recorded && !mayBeRecorded) {
    throw identityMismatch(`round ${round} is already recorded in the review state: nothing was run`);
  }
  const expected = (state?.rounds.length ?? 0) + 1;
  if (!recorded && round !== expected) {
    throw identityMismatch(`the next round is ${expected}, not ${round}: nothing was run`);
  }
  return { state, recorded };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// round codex
// ---------------------------------------------------------------------------------------------------------------------------------------------

// Is the process that started this command still there? (ppid changes when a parent dies and the process is adopted.)
function parentWatcher() {
  const ppid = process.ppid;
  return () => {
    if (process.ppid !== ppid) return true;
    try {
      process.kill(ppid, 0);
      return false;
    } catch (err) {
      return err.code !== 'EPERM';
    }
  };
}

const countsFromState = (round) => {
  const own = round.items.filter((i) => i.source !== 'fable');
  const n = (bucket) => own.filter((i) => i.bucket === bucket).length;
  return { blocking: n('BLOCKING'), suggestions: n('SUGGESTION'), worth_considering: n('WORTH_CONSIDERING') };
};

// What the controller reads of a recorded round when the job's own output cannot be used.
function reportFromState(root, state, round) {
  const r = state.rounds.find((x) => x.n === round);
  return {
    ok: true,
    codex: {
      counts: countsFromState(r), codexPath: roundDir(root, round), fromState: true,
      ...(r.baseOnly ? { baseOnly: true } : {}), ...(r.resolutionOnly ? { resolutionOnly: true } : {}), ...(r.catchUp ? { catchUp: true } : {}), ...(r.testOnly ? { testOnly: true } : {}),
      ...(typeof r.reviewBaseKind === 'string' ? { reviewKind: r.reviewBaseKind } : {}), ...(typeof r.resolutionIneligible === 'string' ? { resolutionIneligible: r.resolutionIneligible } : {}),
    },
    reviewer: state.reviewer,
  };
}

// resolutionIneligible: codex-review prints the proof's refusal as code plus detail; the report carries the short code only, as the recorded round does (reportFromState).
function reportFromOutput(json) {
  return {
    ok: true,
    codex: {
      counts: json.counts, codexPath: json.path,
      ...(json.baseOnly ? { baseOnly: true } : {}), ...(json.resolutionOnly ? { resolutionOnly: true } : {}), ...(json.catchUp ? { catchUp: true } : {}), ...(json.testOnly ? { testOnly: true } : {}),
      ...(typeof json.reviewKind === 'string' ? { reviewKind: json.reviewKind } : {}), ...(typeof json.resolutionIneligible === 'string' ? { resolutionIneligible: json.resolutionIneligible.split(':')[0] } : {}),
    },
    reviewer: json.reviewer,
    ...(Array.isArray(json.warnings) && json.warnings.length > 0 ? { warnings: json.warnings } : {}),
  };
}

// PIPELINE_ROUND_HOLD_AFTER_PLAN=<file>: test seam (checkout only, lib/seams.mjs). After the plan step the command writes <file>.reached, then waits (60 s at most)
// until <file> exists, so a test can end the parent process at a known point of the command.
// PIPELINE_ROUND_HOLD_BEFORE_WAIT=<file>: the same, at the start of the wait (the job is started or adopted).
async function holdAt(varName, ctx) {
  const file = seamValue(varName, ctx?.env ?? process.env);
  if (file === undefined) return;
  writeFileAtomic(`${file}.reached`, 'reached\n');
  const end = Date.now() + 60_000;
  while (!existsSync(file) && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 50));
}

// Round R of the state when it is recorded at the range of the job tag (pr:round:base:head): "of this job" is the recorded base:head. A round that was
// discarded and recorded again (or recorded another way) carries another range, and then the job's output and result are not about it. -> the round record or undefined.
function roundOfJob(tag, state, pr, round) {
  const recorded = state?.pr === pr ? state.rounds.find((r) => r.n === round) : undefined;
  const parts = String(tag ?? '').split(':');
  return recorded !== undefined && parts.length === 4 && parts[2] === recorded.fromHead && parts[3] === recorded.toHead ? recorded : undefined;
}

const fullSha = (ref, root) => revParse(`${ref}^{commit}`, { cwd: root });

// A refusal that is thrown after the round is known to be recorded carries pickedUp:true too (every JSON of that call does).
async function roundCodex(rest, ctx) {
  const seen = { pickedUp: false };
  try {
    return await roundCodexRun(rest, ctx, seen);
  } catch (err) {
    if (seen.pickedUp && err instanceof Fail && err.output !== null && typeof err.output === 'object') err.output = { ...err.output, pickedUp: true };
    throw err;
  }
}

async function roundCodexRun(rest, ctx, seen) {
  const { values } = parseCommandArgs(rest, {
    pr: { type: 'string' }, round: { type: 'string' }, base: { type: 'string' }, head: { type: 'string' },
    'max-minutes': { type: 'string' }, repo: { type: 'string' },
  }, { allowPositionals: false });
  const pr = intOption(values, 'pr', { required: true, min: 1 });
  const round = intOption(values, 'round', { required: true, min: 1 });
  const maxMinutes = intOption(values, 'max-minutes', { min: 1, max: MAX_MAX_MINUTES }) ?? DEFAULT_MAX_MINUTES;
  // The parent is captured HERE, before any step runs: under load the steps below can outlast it, and a parent read later is the adoptive one.
  const gone = parentWatcher();
  const root = resolveRepo(values, ctx);
  const { config } = await requireConfig(root);
  const name = `codex-r${round}`;
  const prefix = `${pr}:${round}:`;

  // Phase 1: may this round be run (or picked up) at all?
  const { state: before, recorded } = checkIdentity(root, pr, round, { mayBeRecorded: true });
  const existing = readJob(name, { cwd: root });
  let runId;
  // The recorded round is the one reviewed at its toHead: a checked-out HEAD past it holds a commit no review has seen (an explicit --head is compared with the job's instead).
  // Checked before the wait and again after it: HEAD can move while the job runs.
  const checkHeadAtRecorded = () => {
    const recordedTo = existing.tag.split(':')[3];
    if (values.head === undefined && fullSha('HEAD', root) !== recordedTo) {
      // The state is read again here (the wait may have changed it): the round must still be recorded at this job's range, as finish() requires.
      const { state } = checkIdentity(root, pr, round, { mayBeRecorded: true });
      const rec = roundOfJob(existing.tag, state, pr, round);
      if (rec === undefined) {
        throw identityMismatch(`round ${round} is no longer recorded in the review state at the range of job ${name} (tag ${existing.tag}): nothing was reported`, { next: `state show --pr ${pr}` });
      }
      // An unfinished round is finished first: round R+1 would be admitted with R untriaged. A Fable round is the round's own record (a base-only round has no Fable pass, as fablePendingRounds reads it).
      const fable = rec.fableRequired === true && rec.baseOnly !== true;
      const unjudged = rec.items.filter((i) => !i.judge && !i.final);
      let next = `round codex --pr ${pr} --round ${round + 1}`;
      if (fable) {
        if (rec.arbiter?.proofOk !== true || rec.items.some((i) => !i.final)) next = `arbiter needed --pr ${pr} --round ${round}`;
      } else if (unjudged.length > 0) {
        // Not a command: the judge's transcript tag carries a digest of the codex.json, so there is nothing to type here (review skill step 3).
        next = state.lightLane === true && unjudged.every((i) => i.bucket === 'WORTH_CONSIDERING') ? `triage light-lane --round ${round}` : `judge step for round ${round}: review skill step 3, reference/judge-and-settle.md (not a command)`;
      } else if (rec.items.some((i) => !i.final)) {
        next = `arbiter needed --pr ${pr} --round ${round}`;
      }
      throw new Fail(EXIT.FAILED, { ok: false, error: 'head-moved-since-round', message: `round ${round} was recorded at ${recordedTo} but HEAD is another commit: that result is not a review of HEAD; do not rerun it: finish round ${round} first if its judge/arbiter pass has not run (arbiter needed --round ${round} reads the recorded range), then run round ${round + 1}`, next, recordedHead: recordedTo, tag: existing.tag, runId: existing.runId });
    }
  };
  // A round that was already recorded: no Codex run happened in this call, and the output says so.
  const pickedUp = recorded;
  seen.pickedUp = pickedUp;
  const marked = (r) => (pickedUp ? { ...r, output: { ...r.output, pickedUp: true } } : r);

  if (recorded) {
    // The round is in the state: only a finished or running job of THIS round is picked up (a rerun after the waiter was lost); nothing is started.
    // "Of this round" is the recorded range: a job left by a round that was discarded and run again (or recorded another way) carries another base:head.
    if (!['running', 'done'].includes(existing.state) || !String(existing.tag ?? '').startsWith(prefix) || roundOfJob(existing.tag, before, pr, round) === undefined) {
      throw identityMismatch(`round ${round} is already recorded in the review state and no job ${name} of this round (base:head as recorded) is there to pick up: nothing was run`);
    }
    for (const [flag, at] of [['base', 2], ['head', 3]]) {
      if (values[flag] !== undefined && fullSha(values[flag], root) !== existing.tag.split(':')[at]) {
        throw new Fail(EXIT.FAILED, { ok: false, error: 'job-conflict', message: `job ${name} ran with another --${flag} (tag ${existing.tag})`, tag: existing.tag, runId: existing.runId });
      }
    }
    checkHeadAtRecorded();
    runId = existing.runId;
  } else {
    let base = values.base;
    let head = values.head;
    if (base === undefined || head === undefined) {
      const dflt = defaultRoundRange({ root, config, ctx, pr, state: before });
      base ??= dflt.base;
      head ??= dflt.head;
    }
    base = fullSha(base, root);
    head = fullSha(head, root);
    const tag = `${prefix}${base}:${head}`;

    if (existing.state === 'running') {
      if (existing.tag !== tag) {
        throw new Fail(EXIT.FAILED, {
          ok: false, error: 'job-conflict', tag: existing.tag, runId: existing.runId,
          message: `job ${name} is already running with another tag (${existing.tag}), this call is for ${tag}: wait for it with \`job wait ${name} --run-id ${existing.runId}\` or let it finish; nothing was started`,
        });
      }
      runId = existing.runId; // a lost response of an earlier call: the job is ours
    } else {
      const common = ['--pr', String(pr), '--round', String(round), '--base', base, '--head', head];
      const plan = step(root, ['codex-review', ...common, '--plan'], ctx);
      if (plan.code !== EXIT.OK) return passThrough(plan);
      await holdAt('PIPELINE_ROUND_HOLD_AFTER_PLAN', ctx);
      // The process that started this command is already gone: start nothing (a job started now would have no waiter; the rerun starts it).
      if (gone()) return { exitCode: EXIT.FAILED, output: { ok: false, error: 'parent-gone', next: 'rerun round codex', message: 'the process that started this command is gone: no job was started' } };
      const stale = staleTerminalStop(plan.json?.plan, ctx);
      if (stale) return stale;
      const effort = plan.json?.expectedEffort;
      if (typeof effort !== 'string') {
        return { exitCode: EXIT.FAILED, output: { ok: false, error: 'plan-unreadable', message: 'codex-review --plan printed no expectedEffort', stdout: plan.stdout.slice(0, 2000) } };
      }
      const started = step(root, ['job', 'start', '--tag', tag, name, '--', 'node', BIN, 'codex-review', ...common, '--effort', effort], ctx);
      if (started.code !== EXIT.OK || typeof started.json?.runId !== 'string') {
        // Lost a race with another start of the same job: it is ours when the tag is.
        const again = readJob(name, { cwd: root });
        if (!(started.json?.error === 'already-running' && again.state === 'running' && again.tag === tag)) return passThrough(started);
        runId = again.runId;
      } else {
        runId = started.json.runId;
      }
    }
  }

  // Phase 2: wait. Only this call's own parent ending (or the limit) ends it early; the job keeps running either way.
  // PIPELINE_ROUND_WAIT_MS / PIPELINE_ROUND_POLL_MS: test seams (checkout only, lib/seams.mjs): a wait limit and a poll interval in milliseconds.
  const seamMs = (varName) => {
    const n = Number(seamValue(varName, ctx?.env ?? process.env));
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  await holdAt('PIPELINE_ROUND_HOLD_BEFORE_WAIT', ctx);
  const snap = await waitJob(name, {
    cwd: root, timeoutMs: seamMs('PIPELINE_ROUND_WAIT_MS') ?? maxMinutes * 60_000, pollMs: seamMs('PIPELINE_ROUND_POLL_MS') ?? POLL_MS, expectRunId: runId, full: true, shouldStop: gone,
  });
  const jobInfo = { name, runId, ...(snap.tag === undefined ? {} : { tag: snap.tag }) };
  if (snap.state === 'running') {
    if (snap.stopped) {
      return marked({ exitCode: EXIT.FAILED, output: { ok: false, error: 'parent-gone', state: 'running', ...jobInfo, next: 'rerun round codex' } });
    }
    return marked({ exitCode: EXIT.OK, output: { ok: true, state: 'running', ...jobInfo, elapsedMs: snap.elapsedMs, next: 'rerun round codex' } });
  }
  if (snap.state === 'replaced') {
    return marked({ exitCode: EXIT.FAILED, output: { ok: false, state: 'replaced', ...jobInfo, next: 'reconcile', doc: SPECIAL, message: `job ${name} now belongs to another run: another session may own this round; reconcile, never discard the round on this alone` } });
  }
  if (snap.state === 'lost' || snap.state === 'missing') {
    return marked({ exitCode: snap.state === 'missing' ? EXIT.USAGE : EXIT.FAILED, output: { ok: false, ...jobInfo, ...snap, doc: SPECIAL } });
  }
  if (recorded) checkHeadAtRecorded(); // a HEAD that moved during the wait: the finished job is not a review of it
  return marked(await finish({ root, ctx, pr, round, snap, jobInfo }));
}

// A Fable round needs `arbiter needed`, which refuses an outdated terminal: asked before Codex is spent. An unknown version never stops; a base-only round has no Fable pass.
function staleTerminalStop(plan, ctx) {
  if (plan?.reviewer !== 'fable' || plan.baseOnly === true) return null;
  let claudeCode = null;
  try { claudeCode = claudeCodeStatus(ctx?.env ?? process.env); } catch { /* unreadable: unknown, no stop */ }
  if (claudeCode?.stale !== true) return null;
  const advice = `this terminal runs Claude Code ${claudeCode.running} but ${claudeCode.installed} is installed: restart this terminal, then run \`round codex\` again`;
  return { exitCode: EXIT.FAILED, output: { ok: false, error: 'stale-terminal', restartRequired: true, claudeCode, advice, started: false } };
}

// A step that did not succeed: its own JSON and exit code, unchanged (what the controller's table of exits keys on). No JSON at all is said so.
function passThrough(r) {
  if (r.json !== null) return { exitCode: r.code, output: r.json };
  return { exitCode: r.code === EXIT.OK ? EXIT.FAILED : r.code, output: { ok: false, error: 'no-json', exitCode: r.code, message: 'the step printed no JSON', stdout: r.stdout.slice(0, 2000), stderr: r.stderr.slice(0, 2000) } };
}

// The job is done: what it printed decides, keyed on the JSON's `error`, not on the exit number alone (exit 2 is also usage, a crash, a lease that
// could not be taken).
async function finish({ root, ctx, pr, round, snap, jobInfo }) {
  const usable = typeof snap.output === 'string' && snap.outputTruncated !== true;
  const json = usable ? parseJson(snap.output).json : null;

  if (snap.exitCode !== 0) {
    // A failed job does not record a round: a recorded round R was recorded another way (the substitute path), so the state answers, not the failure.
    const recordedState = readState(root);
    // Only when it is recorded at THIS job's range (the tag's base:head): a round another writer recorded at another head meanwhile is not this job's result.
    if (roundOfJob(snap.tag, recordedState, pr, round) !== undefined) {
      return finishFromState({ root, ctx, pr, round, state: recordedState, report: reportFromState(root, recordedState, round) });
    }
    if (json === null) {
      return {
        exitCode: snap.exitCode === EXIT.USAGE || snap.exitCode === EXIT.UNAVAILABLE ? snap.exitCode : EXIT.FAILED,
        output: { ok: false, error: 'codex-no-json', ...jobInfo, exitCode: snap.exitCode, next: 'job read', doc: SPECIAL, tail: snap.tail },
      };
    }
    return { exitCode: snap.exitCode, output: json.error === 'update-in-progress' ? { ...json, next: 'rerun in a minute' } : json };
  }

  // Exit 0. Phase 3: the round must be in this PR's state (fail closed); then report from the job's output, else from the state.
  const { state } = checkIdentity(root, pr, round, { mayBeRecorded: true });
  const inState = state?.rounds.some((r) => r.n === round) === true;
  // The state may have changed during the wait: round R discarded and recorded again at another range is not this job's round.
  if (inState && roundOfJob(snap.tag, state, pr, round) === undefined) {
    throw identityMismatch(`round ${round} is recorded in the review state at another base:head than job ${jobInfo.name} (tag ${snap.tag}): its output and the recorded round are not the same round; nothing was reported`, { job: jobInfo, next: `state show --pr ${pr}` });
  }
  let report;
  if (json !== null && json.ok === true && json.counts !== undefined) {
    if (!inState) throw identityMismatch(`the job reports round ${round} recorded, but the review state does not hold it: run \`state show --pr ${pr}\``, { job: jobInfo });
    report = reportFromOutput(json);
  } else if (inState) {
    report = reportFromState(root, state, round);
  } else {
    return { exitCode: EXIT.FAILED, output: { ok: false, error: 'result-unavailable', ...jobInfo, next: 'job read', doc: SPECIAL, message: `job ${jobInfo.name} finished with exit 0 but its output is missing or cut, and the review state does not hold round ${round}`, tail: snap.tail } };
  }

  return finishFromState({ root, ctx, pr, round, state, report });
}

// The report is built; a Fable round with no arbiter record also gets `arbiter needed`.
function finishFromState({ root, ctx, pr, round, state, report }) {
  if (report.reviewer !== 'fable') return { exitCode: EXIT.OK, output: report };
  const roundRecord = state.rounds.find((r) => r.n === round);
  if (roundRecord.arbiter !== undefined && roundRecord.arbiter !== null) {
    // `arbiter needed` is not a read: it clears unproven / malfunction finals. With a record the controller follows the skill.
    return { exitCode: EXIT.OK, output: { ...report, arbiterState: { recorded: true, proofOk: roundRecord.arbiter.proofOk ?? null } } };
  }
  const needed = step(root, ['arbiter', 'needed', '--pr', String(pr), '--round', String(round)], ctx);
  if (needed.code !== EXIT.OK || needed.json === null) {
    // Same shape as round publish: the step that failed, its error, its JSON; the exit code is the step's.
    const result = needed.json ?? { ok: false, error: 'no-json', stdout: needed.stdout.slice(0, 2000), stderr: needed.stderr.slice(0, 2000) };
    return { exitCode: needed.code === EXIT.OK ? EXIT.FAILED : needed.code, output: { ...report, ok: false, step: 'arbiter-needed', ...(typeof result.error === 'string' ? { error: result.error } : {}), result } };
  }
  return { exitCode: EXIT.OK, output: { ...report, arbiter: needed.json } };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// round publish
// ---------------------------------------------------------------------------------------------------------------------------------------------

// The publish steps, in the skill's order (publish first, outcome after). `state show` takes NO --pr: with it the command reaches GitHub and can quarantine .review/.
export const publishSteps = (pr, round) => [
  ['cap-defer', ['triage', 'cap-defer', '--pr', String(pr), '--round', String(round)]],
  ['comment', ['comment', '--pr', String(pr), '--kind', 'triage']],
  ['followups', ['followups', 'create', '--round', String(round)]],
  ['comment-links', ['comment', '--pr', String(pr), '--kind', 'triage']],
  ['accepted', ['state', 'show', '--round', String(round), '--accepted']],
  ['outcome', ['state', 'outcome']],
];

async function roundPublish(rest, ctx) {
  const { values } = parseCommandArgs(rest, { pr: { type: 'string' }, round: { type: 'string' }, repo: { type: 'string' } }, { allowPositionals: false });
  const pr = intOption(values, 'pr', { required: true, min: 1 });
  const round = intOption(values, 'round', { required: true, min: 1 });
  const root = resolveRepo(values, ctx);

  const state = readState(root);
  if (!state) throw identityMismatch(`there is no review state here, so round ${round} of PR #${pr} cannot be published: nothing was run`);
  checkIdentity(root, pr, round, { mayBeRecorded: true });
  if (!state.rounds.some((r) => r.n === round)) throw identityMismatch(`round ${round} is not recorded in the review state: nothing was run`);

  const steps = publishSteps(pr, round);
  const ran = [];
  const results = {};
  // The cap-low deferral may sit in a round other than R (a resolution-only round recorded after the cap round, whose own accepts count too): its issues are filed in that round, once, right after R's.
  for (let i = 0; i < steps.length; i += 1) {
    const [id, args] = steps[i];
    const r = step(root, args, ctx);
    if (r.code !== EXIT.OK) {
      const result = r.json ?? { ok: false, error: 'no-json', stdout: r.stdout.slice(0, 2000), stderr: r.stderr.slice(0, 2000) };
      return { exitCode: r.code === EXIT.OK ? EXIT.FAILED : r.code, output: { ok: false, step: id, ran, ...(typeof result.error === 'string' ? { error: result.error } : {}), result } };
    }
    if (r.json === null) {
      return { exitCode: EXIT.FAILED, output: { ok: false, step: id, ran, error: 'no-json', result: { ok: false, error: 'no-json', stdout: r.stdout.slice(0, 2000) } } };
    }
    results[id] = r.json;
    ran.push(id);
    if (id === 'cap-defer') {
      const more = (Array.isArray(r.json.rounds) ? r.json.rounds : []).filter((n) => Number.isInteger(n) && n !== round);
      const at = steps.findIndex(([name]) => name === 'followups') + 1;
      steps.splice(at, 0, ...more.map((n) => [`followups-${n}`, ['followups', 'create', '--round', String(n)]]));
    }
  }

  const items = Array.isArray(results.accepted.items) ? results.accepted.items : [];
  ensureRoundDir(root, round);
  const file = path.join(roundDir(root, round), 'accepted.json');
  writeFileAtomic(file, `${JSON.stringify(results.accepted, null, 2)}\n`);

  // The issue links come from the state the follow-up step just wrote (created, reused and skipped alike).
  const after = readState(root);
  const filedRounds = new Set(ran.filter((id) => id.startsWith('followups')).map((id) => (id === 'followups' ? round : Number(id.slice('followups-'.length)))));
  const followups = (after?.rounds.filter((r) => filedRounds.has(r.n)).flatMap((r) => r.items ?? []) ?? [])
    .filter((i) => i.final?.decision === 'FOLLOW-UP' && typeof i.followupIssue === 'string')
    .map((i) => ({ id: i.id, issue: i.followupIssue }));
  const stepIds = ['cap-defer', 'comment', ...ran.filter((id) => id.startsWith('followups')), 'comment-links', 'accepted'];
  const warnings = [...new Set(stepIds.flatMap((id) => (Array.isArray(results[id].warnings) ? results[id].warnings : [])))]; // the two triage comment passes warn alike
  // The outbound scan refused review-finding text that a step then left out (#1424): one flag for the bundle, the warnings say where.
  const findingsOmitted = stepIds.some((id) => results[id].findingsOmitted === true || (Array.isArray(results[id].created) && results[id].created.some((c) => c.findingsOmitted === true)));
  return {
    exitCode: EXIT.OK,
    output: {
      ok: true,
      capDeferral: { applied: results['cap-defer'].applied === true, ids: results['cap-defer'].ids ?? [], refusals: results['cap-defer'].refusals ?? [], rounds: results['cap-defer'].rounds ?? [] },
      accepted: { ids: items.map((i) => i.id), path: file, count: results.accepted.count ?? items.length },
      followups,
      held: Array.isArray(results.followups.held) ? results.followups.held : [],
      warnings,
      ...(findingsOmitted ? { findingsOmitted: true } : {}),
      outcome: results.outcome,
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// round apply: a ONE-SHOT bundle. Its steps are not all repeat-safe, so it runs them once: when it stops, `result` is the failing step's JSON and
// `remaining` the single commands still to run ([]: a blocked stop, or a new agent, the owner or a fix comes first). Nobody reruns the bundle.
// ---------------------------------------------------------------------------------------------------------------------------------------------

export const wrong = (error, message) => new Fail(EXIT.USAGE, { ok: false, error, message });

// Who and what, read only: a mismatch is exit 2 before the first write. -> the record of round R.
function recordedRound(root, pr, round) {
  const state = readState(root);
  if (state?.pr !== pr) throw wrong('identity-mismatch', state ? `.review/state.json belongs to PR #${state.pr}, not #${pr}: nothing was run` : 'there is no review state here: nothing was run');
  const rec = state.rounds.find((r) => r.n === round);
  if (!rec) throw wrong('identity-mismatch', `round ${round} is not recorded in the review state: nothing was run`);
  return rec;
}

// The steps of one bundle call: ran[] and the warnings of the steps that passed. `command` is a `remaining` line as the controller types it.
// Also `finish` (commands/finish.mjs), which runs one step more than once and, in tests, scripts a step's answer (`scripted`).
export function bundle(root, ctx, repo, scripted) {
  const call = (args) => scripted?.(args) ?? step(root, args, ctx);
  const ran = [];
  const warnings = [];
  const note = (json) => { for (const w of Array.isArray(json?.warnings) ? json.warnings : []) if (!warnings.includes(w)) warnings.push(w); };
  const noJson = (r) => ({ ok: false, error: 'no-json', stdout: r.stdout.slice(0, 2000), stderr: r.stderr.slice(0, 2000) });
  return {
    ran,
    warnings,
    command: (line) => (repo === undefined ? line : `${line} --repo=${shQuote(root)}`),
    run(id, args) {
      const r = call(args);
      const passed = r.code === EXIT.OK && r.json !== null;
      if (passed) { if (!ran.includes(id)) ran.push(id); note(r.json); }
      return { passed, result: r.json ?? noJson(r), exitCode: r.code === EXIT.OK && r.json === null ? EXIT.FAILED : r.code };
    },
    stop(id, s, remaining, extra = {}) {
      return {
        exitCode: s.exitCode,
        output: { ok: false, step: id, ran, ...(typeof s.result.error === 'string' ? { error: s.result.error } : {}), result: s.result, remaining, ...extra, ...(warnings.length > 0 ? { warnings } : {}) },
      };
    },
    // A failed booking never stops a bundle: its whole JSON and exit code stay at `cost`, so an `id` posted but not confirmed is not lost.
    cost(args) {
      const r = step(root, args, ctx);
      ran.push('cost');
      if (r.code === EXIT.OK) note(r.json);
      return { ...(r.json ?? noJson(r)), exitCode: r.code };
    },
  };
}

const costArgs = (pr, round, role, transcript) => ['cost', '--pr', String(pr), '--phase', 'review', '--role', role, '--round', String(round), '--from-transcript', transcript];

async function roundApply(rest, ctx) {
  const { values } = parseCommandArgs(rest, { pr: { type: 'string' }, round: { type: 'string' }, 'agent-id': { type: 'string' }, repo: { type: 'string' } }, { allowPositionals: false });
  const pr = intOption(values, 'pr', { required: true, min: 1 });
  const round = intOption(values, 'round', { required: true, min: 1 });
  const agentId = requireOption(values, 'agent-id');
  const root = resolveRepo(values, ctx);
  const rec = recordedRound(root, pr, round);

  const found = findSubagentTranscript({ agentId });
  if (!found || found.meta === null) throw wrong('not-found', `no subagent transcript (with its description) for agent id ${agentId}: nothing was done; wait a moment and run the same line again`);
  // The description says which agent this is, and it must be this round's own.
  const { description } = found.meta;
  const arbiterTag = rec.arbiter?.tag;
  let role;
  if (typeof arbiterTag === 'string' && description === arbiterTag) {
    role = expectationOf(rec.arbiter).agent.startsWith('arbiter-opus') ? 'arbiter-opus' : 'arbiter';
  } else {
    const judge = judgeTag(root, round);
    if (judge === null || description !== judge) {
      const expected = [arbiterTag, rec.fableRequired === true ? null : judge].filter((t) => typeof t === 'string').map((t) => JSON.stringify(t));
      throw wrong('not-this-round', `agent ${agentId} is not an agent of round ${round}: expected the description ${expected.join(' or ') || '(none yet: run `arbiter needed`)'}; nothing was run`);
    }
    if (found.meta.agentType !== 'judge') throw wrong('not-this-round', `agent ${agentId} is not a judge (agent type ${JSON.stringify(found.meta.agentType ?? null)}): nothing was run`);
    if (rec.fableRequired === true) throw wrong('fable-round', `round ${round} is reviewed by the Fable pass, not the judge: nothing was run`);
    role = 'judge';
  }

  const b = bundle(root, ctx, values.repo);
  const byJudge = role === 'judge';
  const at = ['--pr', String(pr), '--round', String(round)];
  const publishLine = b.command(`round publish ${at.join(' ')}`);
  const neededLine = b.command(`arbiter needed ${at.join(' ')}`);
  const cost = b.cost(costArgs(pr, round, role, found.jsonlPath));

  const rulingStep = byJudge ? 'triage-validate' : 'arbiter-apply';
  const ruling = b.run(rulingStep, byJudge ? ['triage', 'validate', '--round', String(round), '--agent-id', agentId] : ['arbiter', 'apply', ...at, '--agent-id', agentId]);
  if (!ruling.passed) {
    const r = ruling.result;
    let remaining = [];
    if (r.error === 'model-floor-busy') remaining = [b.command(`arbiter apply ${at.join(' ')} --agent-id ${agentId}`), publishLine];
    // An unproven pass saved its items as needsHuman: a judge round publishes them; a Fable round needs `needed` and the arbiter once more first.
    else if (Array.isArray(r.items) && r.error === undefined && r.restartRequired !== true && !(rec.fableRequired === true && rec.baseOnly !== true)) remaining = [publishLine];
    return b.stop(rulingStep, ruling, remaining, { cost });
  }
  const applied = ruling.result;
  const next = (more) => ({ exitCode: EXIT.OK, output: { ok: true, ...more, applied, cost, warnings: b.warnings } });

  if (byJudge) {
    const settle = readState(root).rounds.find((r) => r.n === round).items.filter((i) => settleRefusal(i, i.id) === null).map((i) => i.id);
    if (settle.length > 0) return next({ next: 'settle', settle, remaining: [neededLine, publishLine] });
    const needed = b.run('arbiter-needed', ['arbiter', 'needed', ...at]);
    if (!needed.passed) return b.stop('arbiter-needed', needed, [neededLine, publishLine], { applied, cost });
    if (needed.result.needed === true) return next({ next: 'arbiter', arbiter: needed.result, remaining: [] });
  }

  const published = b.run('round-publish', ['round', 'publish', ...at]);
  if (!published.passed) return b.stop('round-publish', published, [publishLine], { applied, cost });
  return { exitCode: EXIT.OK, output: { ...published.result, applied, cost, warnings: b.warnings } };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// round fixed: a ONE-SHOT bundle, run after the fix push.
// ---------------------------------------------------------------------------------------------------------------------------------------------

// `state outcome` in words. It starts nothing: the next round, a ruling and the extra-round ask are the controller's.
function nextAfterFix(o) {
  if (o.clean) return 'clean: leave the review loop';
  if (o.needsHuman.length > 0) return `rulings needed: ${o.needsHuman.join(', ')}`;
  const open = [...new Set([...o.pending, ...o.unimplemented])];
  if (open.length > 0) return `still open before the next round (not ruled or not fixed): ${open.join(', ')}`;
  if (o.fablePending.length > 0) return `a Fable pass is owed for round ${o.fablePending.join(', ')}`;
  if (o.reachedMax) return 'no round left: ask for an extra round (owner_approval: chat) or park';
  return o.extraRound ? `round ${o.nextRound.round}, the one extra round` : `round ${o.nextRound.round}`;
}

// The dispatch names the checkout it is for: the path itself or a file under its .review/, never a longer name or another checkout below it.
function dispatchedFor(jsonlPath, root) {
  const dir = root.replaceAll('\\', '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const named = new RegExp(`${dir}(?:/\\.review/|(?!/?\\.?[\\w-]))`, process.platform === 'win32' ? 'i' : '');
  return named.test(firstPromptOf(jsonlPath)?.replaceAll('\\', '/') ?? '');
}

async function roundFixed(rest, ctx) {
  const { values } = parseCommandArgs(rest, {
    pr: { type: 'string' }, round: { type: 'string' }, ids: { type: 'string' }, 'agent-id': { type: 'string' }, retry: { type: 'boolean' }, repo: { type: 'string' },
  }, { allowPositionals: false });
  const pr = intOption(values, 'pr', { required: true, min: 1 });
  const round = intOption(values, 'round', { required: true, min: 1 });
  const ids = [...new Set(requireOption(values, 'ids').split(',').map((s) => s.trim()).filter(Boolean))];
  if (ids.length === 0) throw new UsageError('--ids must list at least one item id');
  const agentId = requireOption(values, 'agent-id');
  const root = resolveRepo(values, ctx);
  const accepted = new Set(recordedRound(root, pr, round).items.filter(isAccepted).map((i) => i.id));
  const others = ids.filter((id) => !accepted.has(id));
  if (others.length > 0) {
    throw wrong('not-accepted', `not an accepted, unimplemented item of round ${round}: ${others.join(', ')} (an item of an older round goes by \`state mark-implemented\`); nothing was run`);
  }
  const found = findSubagentTranscript({ agentId });
  const meta = found?.meta ?? null;
  if (meta !== null && meta.agentType !== 'implementer') throw wrong('not-implementer', `agent ${agentId} is not an implementer (agent type ${JSON.stringify(meta.agentType ?? null)}): nothing was run`);
  if (meta !== null && !dispatchedFor(found.jsonlPath, root)) {
    throw wrong('other-checkout', `the first prompt of agent ${agentId} does not name this checkout (${root}): nothing was run; if it is this fix's implementer, run \`cost\` and \`state mark-implemented\` themselves`);
  }

  const b = bundle(root, ctx, values.repo);
  const markArgs = ['state', 'mark-implemented', '--ids', ids.join(','), '--pr', String(pr)];
  const outcomeArgs = ['state', 'outcome'];
  const outcomeLine = b.command(outcomeArgs.join(' '));
  // The mark comes first: it holds the state lock, so of two calls at once only one sees the ids unmarked, and only that one books the retry.
  const marked = b.run('mark-implemented', markArgs);
  let cost;
  if (marked.passed && marked.result.already?.length === ids.length) {
    cost = { skipped: 'already-marked' };
    b.warnings.push(`another \`round fixed\` marked these ids while this one ran: the implementer call of agent ${agentId} was not booked here`);
  } else if (meta === null) {
    cost = { skipped: 'no-transcript' };
    b.warnings.push(`no transcript (with its description) for agent id ${agentId} yet: the implementer call was not booked; book it with \`cost\` (role implementer, --round ${round}) once it is on disk`);
  } else {
    cost = b.cost([...costArgs(pr, round, 'implementer', found.jsonlPath), ...(values.retry === true ? ['--retry'] : [])]);
  }

  // Only a dependency that could not be read is worth the same command again; a refusal needs a fix or a look first.
  if (!marked.passed) return b.stop('mark-implemented', marked, marked.exitCode === EXIT.UNAVAILABLE ? [b.command(markArgs.join(' ')), outcomeLine] : [], { cost });
  const outcome = b.run('outcome', outcomeArgs);
  if (!outcome.passed) return b.stop('outcome', outcome, [outcomeLine], { cost, marked: ids });
  return { exitCode: EXIT.OK, output: { ok: true, cost, warnings: b.warnings, marked: ids, outcome: outcome.result, next: nextAfterFix(outcome.result) } };
}

export const run = guarded(async (argv, ctx) => {
  const [sub, ...rest] = argv;
  if (sub === 'codex') return roundCodex(rest, ctx);
  if (sub === 'publish') return roundPublish(rest, ctx);
  if (sub === 'apply') return roundApply(rest, ctx);
  if (sub === 'fixed') return roundFixed(rest, ctx);
  throw new UsageError('usage: pipeline round (codex --pr N --round R [--base B] [--head H] [--max-minutes M] | publish --pr N --round R | apply --pr N --round R --agent-id ID | fixed --pr N --round R --ids a,b --agent-id ID [--retry])');
});
