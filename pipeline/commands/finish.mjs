// `pipeline finish --pr N`: from a clean review to a ready PR with green CI as one command, run in the BACKGROUND. ONE SHOT per head: it chains the
// single steps (review-complete, risk, hardstops, integrity, the e2e label, ready, ci-wait) and never merges, pushes, drafts, releases a merge hold
// or asks the owner. A stop names the single commands still to run in `remaining` ([]: a fix, a look or the owner comes first).
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { EXIT, intOption, parseCommandArgs } from '../lib/cli.mjs';
import { Fail, guarded, resolveRepo } from '../lib/cmd-common.mjs';
import { configAtDefault } from '../lib/config.mjs';
import { createGitHub } from '../lib/github.mjs';
import { APPROVAL_LABELS } from '../lib/guard-provenance.mjs';
import { GhError } from '../lib/proc.mjs';
import { writeJson } from '../lib/review-context.mjs';
import { parseReviewRecord } from '../lib/review-marker.mjs';
import { bundle, readState, wrong } from './round.mjs';
import { shQuote } from './update.mjs';

export const meta = {
  summary: 'from a clean review to a ready PR with green CI as one command: review-complete, the diff checks, the e2e label, ready, ci-wait',
  usage: [
    'pipeline finish --pr N [--repo DIR]   ONE SHOT per head, RUN IT IN THE BACKGROUND (Bash run_in_background): it waits for CI',
    '  -> exit 0 {ok, pr, head, base, draft:false, ran, level, hardstops:{blocking, advisory, ownerMerge}, integrity:{violations, ownerMerge}, label?, ci:<the ci-wait JSON>, recheckError?, warnings}',
    '  checks first, nothing run: exit 2 identity-mismatch (the review state is another PR\'s) · base-not-default (the PR\'s base is not GitHub\'s default branch) · no-config (that branch has no valid .claude/pipeline.yml) · protected-label (ci.e2e_label there is an approval, guard or pipeline label, or holds a comma, a double quote or a line break); exit 3 github',
    '  steps, in order: review-complete (its review.base and review.head pin the next three) · risk, hardstops (also written to .review/hardstops.json) and integrity · one look at the PR (exit 1 pr-closed, head-moved, base-changed or withdrawn: a draft that was turned back into one after this head was reviewed) · the label of the default branch when risk is high · ready (skipped on a ready PR), then wait until GitHub shows it (every 2 s, at most 60 s) · ci-wait, once',
    '  the first failing step stops it: {ok:false, step, ran, error?, result:<that step\'s JSON>, remaining, draft (as last seen), recheckError?, warnings?} with that step\'s exit code. Do what `result` says, then run the single commands in `remaining` ([] = a fix, a look or the owner comes first); never finish that head again. The `remaining` of `withdrawn` is only for a draft this session made itself with `redraft`',
  ].join('\n'),
};

// The CLI would add an approval label although the guard refuses the same `gh pr edit` line; the rest belong to the pipeline's own gates.
const PROTECTED_LABELS = [...APPROVAL_LABELS, 'needs-human', 'pipeline-blocked', 'awaiting-review', 'pipeline-pause', 'pipeline-rollback'];
const VISIBLE_EVERY_MS = 2000;
const VISIBLE_MAX_MS = 60_000;

const realClock = () => ({ now: () => Date.now(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) });
const oneLine = (err) => String(err.message).split('\n')[0];
const ghOnly = (err) => { if (!(err instanceof GhError)) throw err; return oneLine(err); };

export const run = guarded(async (argv, ctx) => {
  const { values } = parseCommandArgs(argv, { pr: { type: 'string' }, repo: { type: 'string' } }, { allowPositionals: false });
  const pr = intOption(values, 'pr', { required: true, min: 1 });
  const root = resolveRepo(values, ctx);
  // `ctx.finish` is the test seam: a simulated clock and, per step, a scripted answer instead of the child process.
  const clock = ctx?.finish?.clock ?? realClock();
  const b = bundle(root, ctx, values.repo, ctx?.finish?.step);
  const gh = createGitHub({ cwd: root, env: ctx?.env });

  // Before anything is written: whose review this is, and the label as the DEFAULT branch has it (the checkout's copy is the PR's to edit).
  const state = readState(root);
  if (state && state.pr !== pr) throw wrong('identity-mismatch', `.review/state.json belongs to PR #${state.pr}, not #${pr}: nothing was run`);
  let first;
  let at;
  let slug;
  try {
    first = gh.prView(pr, ['isDraft', 'baseRefName']);
    at = configAtDefault(gh, first.baseRefName);
    slug = gh.repo().slug;
  } catch (err) {
    throw new Fail(EXIT.UNAVAILABLE, { ok: false, pr, error: 'github', message: `${ghOnly(err)}: nothing was run` });
  }
  if (!at.config) throw wrong(at.why, `${at.why === 'no-config' ? 'the default branch has no valid .claude/pipeline.yml' : `PR #${pr} targets ${first.baseRefName}, which is not GitHub's default branch`}: nothing was run`);
  const branch = first.baseRefName;
  const label = at.config.ci.e2e_label;
  // `gh --add-label` reads its value as CSV: quotes, commas and line breaks could apply a protected name too.
  if (label && (/[",\r\n]/.test(label) || PROTECTED_LABELS.includes(label.trim().toLowerCase()))) throw wrong('protected-label', `ci.e2e_label ${JSON.stringify(label)} is or hides a protected label: nothing was run`);

  // The gh lines are typed wherever the controller stands, so they name the repository.
  const readyLine = `gh pr ready ${pr} --repo ${slug}`;
  const ciLine = b.command(`ci-wait --pr ${pr}`);
  let draft = first.isDraft === true;
  let recheckError;
  const halt = (id, s, remaining) => b.stop(id, s, remaining, { draft, ...(recheckError ? { recheckError } : {}) });
  const fail = (id, exitCode, error, message, remaining = []) => halt(id, { exitCode, result: { ok: false, error, message } }, remaining);

  // 1. The review stands for the head on the PR; its answer pins base and head for everything below.
  const reviewed = b.run('review-complete', ['review-complete', '--pr', String(pr)]);
  if (!reviewed.passed) return halt('review-complete', reviewed, reviewed.exitCode === EXIT.UNAVAILABLE ? [b.command(`review-complete --pr ${pr}`)] : []);
  const { base, head } = reviewed.result.review;
  recheckError = reviewed.result.recheckError;

  // 2. The diff checks (they read local commits only, so a failure is never worth the same command again).
  const checks = {};
  for (const id of ['risk', 'hardstops', 'integrity']) {
    const s = b.run(id, [id, '--base', base, '--head', head]);
    if (id === 'hardstops' && Array.isArray(s.result.hits)) {
      mkdirSync(path.join(root, '.review'), { recursive: true });
      writeJson(path.join(root, '.review', 'hardstops.json'), s.result);
    }
    if (!s.passed) return halt(id, s, []);
    checks[id] = s.result;
  }
  const { level } = checks.risk;
  const labelled = level === 'high' && Boolean(label);

  // 3. One look before anything changes the PR.
  let view;
  let events;
  let marker;
  try {
    view = gh.prView(pr, ['state', 'isDraft', 'headRefOid', 'baseRefName']);
    events = gh.timelineOf(pr);
    marker = gh.listComments(pr).filter((c) => parseReviewRecord(c.body)?.head === head).sort((x, y) => Number(x.id) - Number(y.id)).at(0); // the oldest: a later marker of this head erases nothing
  } catch (err) {
    return fail('pr-read', EXIT.UNAVAILABLE, 'github', ghOnly(err));
  }
  draft = view.isDraft === true;
  if (view.state !== 'OPEN') return fail('pr-read', EXIT.FAILED, 'pr-closed', `PR #${pr} is ${String(view.state).toLowerCase()}`);
  if (view.headRefOid !== head) return fail('pr-read', EXIT.FAILED, 'head-moved', `the head of PR #${pr} is ${view.headRefOid}, not the reviewed ${head}`);
  if (view.baseRefName !== branch) return fail('pr-read', EXIT.FAILED, 'base-changed', `PR #${pr} now targets ${view.baseRefName}, not ${branch}`);
  // Somebody took this reviewed head back to draft: it stays one.
  if (draft && marker && events.some((e) => e?.event === 'convert_to_draft' && Date.parse(e.created_at) >= Date.parse(marker.created_at))) {
    return fail('pr-read', EXIT.FAILED, 'withdrawn', `PR #${pr} was turned back into a draft after this head was reviewed: run \`remaining\` only when this session drafted it itself (\`redraft\`); otherwise follow the \`draft\` rule of ready-and-handoff.md`, [readyLine, ciLine]);
  }

  // 4. The label first (it must be there when the ready event starts CI), then ready.
  if (labelled) {
    try {
      gh.addLabels(pr, [label], { retry: true });
    } catch (err) {
      const line = `gh pr edit ${pr} --repo ${slug} --add-label ${/^[\w.:/-]+$/.test(label) ? label : shQuote(label)}`;
      return fail('label', EXIT.UNAVAILABLE, 'label-failed', ghOnly(err), [line, ...(draft ? [readyLine] : []), ciLine]);
    }
    b.ran.push('label');
  }
  if (draft) {
    let answer;
    try {
      answer = gh.markPullRequestReadyForReview(pr);
    } catch (err) {
      draft = null;
      return fail('ready', EXIT.UNAVAILABLE, 'ready-failed', ghOnly(err), [readyLine, ciLine]);
    }
    b.ran.push('ready');
    draft = answer.isDraft;
    // GitHub takes no expected head here, so a push that landed in between can only be seen, not prevented.
    if (answer.headRefOid !== head || answer.baseRefName !== branch) {
      const code = answer.headRefOid !== head ? 'head-moved' : 'base-changed';
      return fail('ready', EXIT.FAILED, code, `PR #${pr} was made ready at another ${code === 'head-moved' ? 'head' : 'base'} than the reviewed one: take it back to draft`, [b.command(`redraft --pr ${pr}`)]);
    }
    // ci-wait dates the checks by the newest ready event: started before GitHub shows this one, it could accept a draft-era skipped run.
    const readies = (list) => list.filter((e) => e?.event === 'ready_for_review').length;
    const deadline = clock.now() + VISIBLE_MAX_MS;
    for (;;) {
      try {
        if (readies(gh.timelineOf(pr)) > readies(events)) break;
      } catch (err) {
        ghOnly(err);
      }
      if (clock.now() >= deadline) return fail('ready-visible', EXIT.UNAVAILABLE, 'ready-not-visible', `GitHub did not show PR #${pr} as ready within ${VISIBLE_MAX_MS / 1000} s`, [ciLine]);
      await clock.sleep(VISIBLE_EVERY_MS);
    }
  }

  // 5. CI, once. What a red, flagged or still-running check means is the controller's to judge.
  const waited = b.run('ci-wait', ['ci-wait', '--pr', String(pr)]);
  if (!waited.passed) return halt('ci-wait', waited, waited.exitCode === EXIT.UNAVAILABLE ? [ciLine] : []);
  const ci = waited.result;
  if (ci.head !== head) return fail('ci-wait', EXIT.FAILED, 'head-moved', `CI passed on ${ci.head}, not the reviewed ${head}`);

  const { blocking, advisory, ownerMerge } = checks.hardstops;
  return {
    exitCode: EXIT.OK,
    output: {
      ok: true, pr, head, base, draft, ran: b.ran, level, hardstops: { blocking, advisory, ownerMerge },
      integrity: { violations: checks.integrity.violations, ownerMerge: checks.integrity.ownerMerge },
      ...(labelled ? { label } : {}), ci, ...(recheckError ? { recheckError } : {}), warnings: b.warnings,
    },
  };
});
