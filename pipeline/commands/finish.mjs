// `pipeline finish --pr N`: from a clean review to a ready PR with green CI, as one command run in the BACKGROUND. ONE SHOT per head: it chains the existing
// steps (review-complete, risk, hardstops, integrity, the e2e label, ready, ci-wait) and never merges, pushes, drafts, releases a merge hold or asks the owner.
// When it stops, `remaining` names the single commands still to run ([]: `result` alone says what to do); nobody runs it again.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { EXIT, intOption, parseCommandArgs } from '../lib/cli.mjs';
import { RUNNING_OTHER } from '../lib/ci-wait.mjs';
import { Fail, guarded, requireConfig, resolveRepo } from '../lib/cmd-common.mjs';
import { PROVENANCE_CHECKS, baseConfigAt } from '../lib/config.mjs';
import { hasOriginRemote, revParse } from '../lib/git.mjs';
import { createGitHub, encodePath } from '../lib/github.mjs';
import { APPROVAL_LABELS } from '../lib/guard-provenance.mjs';
import { GhError } from '../lib/proc.mjs';
import { refreshBaseRef, reviewBaseRef, writeFileAtomic } from '../lib/review-context.mjs';
import { parseReviewRecord } from '../lib/review-marker.mjs';
import { trustedDefaultBranch } from '../lib/risk.mjs';
import { bundle, readState, wrong } from './round.mjs';
import { shQuote } from './update.mjs';

export const meta = {
  summary: 'from a clean review to a ready PR with green CI as one command: review-complete, the diff checks, the e2e label, ready, ci-wait',
  usage: [
    'pipeline finish --pr N [--repo DIR]   ONE SHOT per head, RUN IT IN THE BACKGROUND (Bash run_in_background): it waits for CI',
    '  -> exit 0 {ok, pr, head, base, draft:false, ran, level, hardstops:{blocking, advisory, ownerMerge}, integrity:{violations, ownerMerge}, label?, ci:<the ci-wait JSON>, stillRunning?, recheckError?, warnings}',
    '  checks first, nothing written: exit 2 identity-mismatch (the review state is another PR\'s) · by-hand (there is no origin remote; gh resolves the repository on a host other than github.com; GitHub\'s default branch is not the local one (remedy: git remote set-head origin -a); origin, fetched first, does not have the default branch at the commit GitHub has (it does not serve it, or the branch moved this second: then run finish again); owner_approval is not chat, the PR\'s base is not the default branch, the checkout\'s owner_approval or ci.e2e_label differs from the config at that commit: by hand use the default branch\'s values, which the message names, or that config cannot be read) · protected-label (ci.e2e_label is an approval, guard or pipeline label, or holds a comma, a double quote or a line break); exit 1 pr-closed; exit 1 withdrawn (a draft whose review-complete marker for this head was already followed by a ready_for_review: never finish that head again; its `remaining` is only for a draft this session made itself with `redraft`; a PR that turns into a draft while finish runs stops the same way, with nothing to run); exit 3 github',
    '  steps, in order: review-complete (its review.head is the pinned head) · risk, hardstops (also written to .review/hardstops.json) and integrity, from the sha of origin/<default> to that head · the e2e label when risk is high · ready (skipped on a ready PR), then wait until GitHub shows it (every 2 s, at most 60 s) · ci-wait, run again a minute later while a guard check is flagged predatesReady (at most 5 runs in all, then guard-not-refreshed) and at most 3 more times while other checks still run (then ok with stillRunning)',
    '  the first failing step stops it: {ok:false, step, ran, error?, result:<that step\'s JSON>, remaining, draft:true|false|null (as last seen), recheckError?, warnings?} with that step\'s exit code. Do what `result` says, then run the single commands in `remaining` ([] = result alone says what to do); never finish again. A `remaining` that stops after the diff checks had no risk level yet: go on by hand (label, ready, ci-wait)',
  ].join('\n'),
};

// The two approval labels would be added by the CLI although the guard refuses the same `gh pr edit` line; the rest belong to the pipeline's own gates.
const PROTECTED_LABELS = [...APPROVAL_LABELS, 'needs-human', 'pipeline-blocked', 'awaiting-review', 'pipeline-pause', 'pipeline-rollback'];
const VISIBLE_EVERY_MS = 2000;
const VISIBLE_MAX_MS = 60_000;
const GUARD_RUNS = 5;
const GUARD_WAIT_MS = 60_000;
const OTHER_RESTARTS = 3;

const realClock = () => ({ now: () => Date.now(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) });
const oneLine = (err) => String(err.message).split('\n')[0];

// ms of the newest ready_for_review event, or null.
function newestReady(events) {
  const times = events.filter((e) => e?.event === 'ready_for_review').map((e) => Date.parse(e.created_at)).filter(Number.isFinite);
  return times.length > 0 ? Math.max(...times) : null;
}

export const run = guarded(async (argv, ctx) => {
  const { values } = parseCommandArgs(argv, { pr: { type: 'string' }, repo: { type: 'string' } }, { allowPositionals: false });
  const pr = intOption(values, 'pr', { required: true, min: 1 });
  const root = resolveRepo(values, ctx);
  const { config } = await requireConfig(root);
  // `ctx.finish` is the test seam: a simulated clock and, per step, a scripted answer instead of the child process.
  const clock = ctx?.finish?.clock ?? realClock();
  const b = bundle(root, ctx, values.repo, ctx?.finish?.step);
  const gh = createGitHub({ cwd: root, env: ctx?.env });
  const read = () => gh.prView(pr, ['state', 'isDraft', 'headRefOid', 'baseRefName']);
  const ciLine = b.command(`ci-wait --pr ${pr}`);

  // 0. Who and what, before anything is written.
  const state = readState(root);
  if (state && state.pr !== pr) throw wrong('identity-mismatch', `.review/state.json belongs to PR #${state.pr}, not #${pr}: nothing was run`);
  // Both settings decide whether and how this runs, and the checkout's copy is the PR's to edit: they must be the ones at the default branch's tip NOW.
  const { branch, untrusted } = trustedDefaultBranch(root, config);
  const refused = (why) => wrong('by-hand', `the default branch's config cannot be trusted (${why}): hand off by the single commands; nothing was run`);
  if (untrusted !== null) throw refused(untrusted);
  const unreadable = (err) => {
    if (!(err instanceof GhError)) return err;
    return new Fail(EXIT.UNAVAILABLE, { ok: false, pr, error: 'github', message: `${oneLine(err)}: nothing was run` });
  };
  // They are read from origin, and the PR lives in the repository gh resolves (a fork checkout, GH_REPO, `gh repo set-default`).
  if (!hasOriginRemote({ cwd: root })) throw wrong('by-hand', 'there is no origin remote to read the settings from: hand off by the single commands; nothing was run');
  let repo;
  try {
    repo = gh.repo();
  } catch (err) {
    throw unreadable(err);
  }
  // As `P merge`: on another server this owner/name is another repository.
  if (repo.host !== 'github.com') throw wrong('by-hand', `gh resolves this repository on ${repo.host ?? 'an unknown host'}, not github.com: hand off by the single commands; nothing was run`);
  // As the final gate: a cached origin/HEAD outlives a switch of GitHub's default branch.
  if (!repo.defaultBranchReported || repo.defaultBranch !== branch) {
    throw wrong('by-hand', `GitHub's default branch is ${repo.defaultBranchReported ? JSON.stringify(repo.defaultBranch) : 'not reported'}, the local one ${JSON.stringify(branch)}: fix with \`git remote set-head origin -a\`; hand off by the single commands; nothing was run`);
  }
  const refresh = refreshBaseRef(root, config);
  if (!refresh.refreshed) throw new Fail(EXIT.UNAVAILABLE, { ok: false, pr, error: 'github', message: `origin/${branch} could not be refreshed (${refresh.reason}): nothing was run` });
  // origin is whatever this checkout's git config makes it (a fork, a mirror, a url rewrite): it is good exactly when it serves GitHub's own tip, and THAT commit is read.
  let tip;
  try {
    tip = gh.apiText(`repos/${repo.slug}/branches/${encodePath(branch)}`, '.commit.sha').trim();
  } catch (err) {
    throw unreadable(err);
  }
  if (tip !== revParse(`refs/remotes/origin/${branch}`, { cwd: root })) {
    throw wrong('by-hand', `origin does not serve GitHub's ${branch} of ${repo.slug}, or ${branch} moved this second (then run finish again): otherwise hand off by the single commands with ${repo.slug}'s default-branch values; nothing was run`);
  }
  const trusted = baseConfigAt(tip, root);
  if (!trusted.ok) throw refused(trusted.reason.replaceAll('the fork point', 'the default branch'));
  const { owner_approval: approval, ci: { e2e_label: e2eLabel } } = trusted.config;
  if (config.owner_approval !== approval || config.ci.e2e_label !== e2eLabel) {
    throw wrong('by-hand', `owner_approval or ci.e2e_label here differs from the default branch's config: hand off by the single commands with the default branch's values (owner_approval ${JSON.stringify(approval)}, ci.e2e_label ${JSON.stringify(e2eLabel)}), not this checkout's; nothing was run`);
  }
  if (config.owner_approval !== 'chat') throw wrong('by-hand', 'owner_approval is not chat: hand off by the single commands (ready-and-handoff.md); nothing was run');
  const label = config.ci.e2e_label;
  // `--add-label` reads its value as CSV: quotes, commas and line breaks make gh apply another name than the one written.
  if (label && (/[",\r\n]/.test(label) || PROTECTED_LABELS.includes(label.trim().toLowerCase()))) {
    throw wrong('protected-label', `ci.e2e_label ${JSON.stringify(label)} is a protected label, or holds a comma, a quote or a line break: hand off by the single commands; nothing was run`);
  }
  let view;
  let readyBefore;
  let marker;
  try {
    view = read();
    if (view.state !== 'OPEN') throw new Fail(EXIT.FAILED, { ok: false, pr, error: 'pr-closed', message: `PR #${pr} is ${String(view.state).toLowerCase()}: nothing was run` });
    if (view.baseRefName !== branch) throw wrong('by-hand', `PR #${pr} targets ${view.baseRefName}, not ${branch}: hand off by the single commands; nothing was run`);
    readyBefore = newestReady(gh.timelineOf(pr));
    if (view.isDraft === true) {
      marker = gh.listComments(pr).filter((c) => parseReviewRecord(c.body)?.head === view.headRefOid).sort((x, y) => Number(x.id) - Number(y.id)).at(0); // the oldest: a later marker of this head erases nothing
    }
  } catch (err) {
    throw unreadable(err);
  }
  // These lines are typed wherever the controller stands, so they name the repository.
  const readyLine = `gh pr ready ${pr} --repo ${repo.slug}`;
  // Somebody took this same reviewed head back to draft after it was ready: it is not made ready again.
  if (marker !== undefined && readyBefore !== null && readyBefore >= Date.parse(marker.created_at)) {
    throw new Fail(EXIT.FAILED, {
      ok: false, pr, error: 'withdrawn',
      message: `PR #${pr} was ready for this head and is a draft again: nothing was written, and finish is never run again for it. Run \`remaining\` only when this session drafted it itself (\`redraft\`); otherwise follow the \`draft\` rule of ready-and-handoff.md`,
      remaining: [readyLine, ciLine],
    });
  }

  let draft = view.isDraft === true;
  let recheckError;
  const halt = (id, s, remaining) => b.stop(id, s, remaining, { draft, ...(recheckError ? { recheckError } : {}) });
  const fail = (id, exitCode, error, message, remaining = [], extra = {}) => halt(id, { exitCode, result: { ok: false, error, message, ...extra } }, remaining);
  // Only a step that could not look is worth the same command again; a refusal needs a fix or the owner first.
  const retriable = (s) => s.exitCode === EXIT.UNAVAILABLE || s.result.error === 'no-json';

  const baseSha = () => revParse(reviewBaseRef(root, config, branch), { cwd: root });
  const hardstopsFile = path.join(root, '.review', 'hardstops.json');
  const checkLines = (base, head) => [
    b.command(`risk --base ${base} --head ${head}`),
    `${b.command(`hardstops --base ${base} --head ${head}`)} > ${values.repo === undefined ? '.review/hardstops.json' : shQuote(hardstopsFile)}`,
    b.command(`integrity --base ${base} --head ${head}`),
  ];
  const labelArg = label && !/^[\w.:/-]+$/.test(label) ? shQuote(label) : label;
  const labelLines = (level) => (level === 'high' && label ? [`gh pr edit ${pr} --repo ${repo.slug} --add-label ${labelArg}`] : []);
  // After the checks. With a label configured and no risk level yet the next line is not known: the list ends there.
  const handOff = (level) => (label && level === undefined ? [] : [...labelLines(level), ...(draft ? [readyLine] : []), ciLine]);

  // 1. The review stands for the head on the PR: that head is pinned for everything below.
  const reviewed = b.run('review-complete', ['review-complete', '--pr', String(pr)]);
  if (!reviewed.passed) {
    return halt('review-complete', reviewed, retriable(reviewed) ? [b.command(`review-complete --pr ${pr}`), ...checkLines(baseSha(), view.headRefOid), ...handOff()] : []);
  }
  const head = reviewed.result.review.head;
  recheckError = reviewed.result.recheckError;

  // 2. The diff checks, on immutable shas.
  const base = baseSha();
  const lines = checkLines(base, head);
  const checks = {};
  for (const [i, id] of ['risk', 'hardstops', 'integrity'].entries()) {
    const s = b.run(id, [id, '--base', base, '--head', head]);
    if (id === 'hardstops' && Array.isArray(s.result.hits)) {
      mkdirSync(path.dirname(hardstopsFile), { recursive: true });
      writeFileAtomic(hardstopsFile, `${JSON.stringify(s.result, null, 2)}\n`);
    }
    if (!s.passed) return halt(id, s, retriable(s) ? [...lines.slice(i), ...handOff(checks.risk?.level)] : []);
    checks[id] = s.result;
  }
  const { level } = checks.risk;

  // 3. The PR is still the one that was reviewed.
  const moved = (v) => {
    if (v.state !== 'OPEN') return ['pr-closed', `PR #${pr} is ${String(v.state).toLowerCase()}`];
    if (v.headRefOid !== head) return ['head-moved', `the head of PR #${pr} is ${v.headRefOid}, not the reviewed ${head}`];
    if (v.baseRefName !== branch) return ['base-changed', `PR #${pr} now targets ${v.baseRefName}, not ${branch}`];
    return null;
  };
  let seen;
  try {
    seen = read();
  } catch (err) {
    if (!(err instanceof GhError)) throw err;
    return fail('pr-read', EXIT.UNAVAILABLE, 'github', oneLine(err), handOff(level));
  }
  draft = seen.isDraft === true;
  // Ready at the first read and a draft now: somebody took it back during the checks, so it is not made ready again.
  const gone = moved(seen) ?? (draft && view.isDraft !== true ? ['withdrawn', `PR #${pr} was taken back to draft while finish ran: it is not made ready again`] : null);
  if (gone) return fail('pr-read', EXIT.FAILED, ...gone);

  // 4. The label first (it must be there when the ready event starts CI), then ready.
  if (labelLines(level).length > 0) {
    try {
      gh.addLabels(pr, [label], { retry: true });
    } catch (err) {
      if (!(err instanceof GhError)) throw err;
      return fail('label', EXIT.UNAVAILABLE, 'label-failed', oneLine(err), handOff(level));
    }
    b.ran.push('label');
  }
  let readySeen = readyBefore;
  if (draft) {
    let answer;
    try {
      answer = gh.markPullRequestReadyForReview(pr);
    } catch (err) {
      if (!(err instanceof GhError)) throw err;
      try {
        draft = read().isDraft === true;
      } catch {
        draft = null;
      }
      return fail('ready', EXIT.UNAVAILABLE, 'ready-failed', oneLine(err), draft === false ? [ciLine] : [readyLine, ciLine]);
    }
    b.ran.push('ready');
    draft = answer.isDraft;
    // GitHub takes no expected head here, so a push that landed in between can only be seen, not prevented.
    if (answer.headRefOid !== head || answer.baseRefName !== branch) {
      const code = answer.headRefOid !== head ? 'head-moved' : 'base-changed';
      return fail('ready', EXIT.FAILED, code, `PR #${pr} was made ready at another ${code === 'head-moved' ? 'head' : 'base'} than the reviewed one: take it back to draft`, [b.command(`redraft --pr ${pr}`)]);
    }
    // ci-wait dates the checks by the newest ready event: started before GitHub shows this one it could accept a draft-era skipped run.
    const deadline = clock.now() + VISIBLE_MAX_MS;
    for (;;) {
      try {
        draft = read().isDraft === true;
        const event = newestReady(gh.timelineOf(pr));
        if (!draft && event !== null && (readyBefore === null || event > readyBefore)) {
          readySeen = event;
          break;
        }
      } catch (err) {
        if (!(err instanceof GhError)) throw err;
      }
      if (clock.now() >= deadline) return fail('ready-visible', EXIT.UNAVAILABLE, 'ready-not-visible', `GitHub did not show PR #${pr} as ready within ${VISIBLE_MAX_MS / 1000} s`, [ciLine]);
      await clock.sleep(VISIBLE_EVERY_MS);
    }
  }

  // 5. CI. Fixing, redraft and hold releases stay with the controller.
  let guardRuns = 0;
  let restarts = 0;
  let ci;
  let stillRunning;
  for (;;) {
    const s = b.run('ci-wait', ['ci-wait', '--pr', String(pr)]);
    if (!s.passed) {
      if (s.result.verdict === 'draft') draft = true;
      return halt('ci-wait', s, retriable(s) ? [ciLine] : []);
    }
    ci = s.result;
    if (ci.head !== head) return fail('ci-wait', EXIT.FAILED, 'head-moved', `CI passed on ${ci.head}, not the reviewed ${head}`, [], { ci });
    const stale = readySeen !== null && !(Date.parse(ci.readyAt) >= readySeen);
    const flagged = (ci.checks ?? []).filter((c) => PROVENANCE_CHECKS.includes(c.name) && (c.predatesReady === true || c.predatesReady === null));
    if (stale || flagged.length > 0) {
      guardRuns += 1;
      if (guardRuns >= GUARD_RUNS) {
        if (stale) return fail('ci-wait', EXIT.UNAVAILABLE, 'ready-not-visible', `ci-wait still dates the checks before this ready event`, [ciLine], { ci });
        const named = flagged.map((c) => `${c.name} (predatesReady: ${c.predatesReady})`).join(', ');
        return fail('ci-wait', EXIT.FAILED, 'guard-not-refreshed', `not a clean hand-off: ${named} did not report again after ready; tell the owner`, [], { ci });
      }
      await clock.sleep(GUARD_WAIT_MS);
      continue;
    }
    stillRunning = (ci.others ?? []).filter((o) => RUNNING_OTHER.has(o.status)).map((o) => o.name);
    if (stillRunning.length === 0 || restarts >= OTHER_RESTARTS) break;
    restarts += 1;
  }

  // ci-wait does not report the base branch, so one last look before saying ok.
  let last;
  try {
    last = read();
  } catch (err) {
    if (!(err instanceof GhError)) throw err;
    return fail('pr-read', EXIT.UNAVAILABLE, 'github', oneLine(err), [ciLine]);
  }
  draft = last.isDraft === true;
  const changed = moved(last) ?? (draft ? ['draft', `PR #${pr} went back to draft`] : null);
  if (changed) return fail('pr-read', EXIT.FAILED, ...changed);

  const { blocking, advisory, ownerMerge } = checks.hardstops;
  return {
    exitCode: EXIT.OK,
    output: {
      ok: true, pr, head, base, draft, ran: b.ran, level, hardstops: { blocking, advisory, ownerMerge },
      integrity: { violations: checks.integrity.violations, ownerMerge: checks.integrity.ownerMerge },
      ...(labelLines(level).length > 0 ? { label } : {}), ci, ...(stillRunning.length > 0 ? { stillRunning } : {}),
      ...(recheckError ? { recheckError } : {}), warnings: b.warnings,
    },
  };
});
