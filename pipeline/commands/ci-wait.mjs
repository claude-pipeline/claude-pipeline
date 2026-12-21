// `pipeline ci-wait --pr N`: wait until the PR's required CI is really done, so the hand-off after `gh pr ready` is never
// early. Replaces the review skill's "poll until checks exist, then `gh pr checks --watch --required`" loop, which passed on
// the draft-era SKIPPED run of a required check (Phase 6, EW #1631). The decisions live in lib/ci-wait.mjs (a pure state
// machine); this file wires GitHub, the clock and stderr progress into it. Run it through `P job start` (it can outlast a
// tool call).
import { existsSync } from 'node:fs';
import { EXIT, intOption, parseCommandArgs } from '../lib/cli.mjs';
import { Fail, guarded, resolveRepo } from '../lib/cmd-common.mjs';
import { loadConfig, requiredChecks, validateConfig } from '../lib/config.mjs';
import { parseYaml } from '../lib/yaml.mjs';
import { createGitHub, encodePath } from '../lib/github.mjs';
import { waitForCi } from '../lib/ci-wait.mjs';
import { readClassicRequired } from '../lib/protection.mjs';

export const meta = {
  summary: 'wait until the required CI of a ready PR is really done (ignores a draft-era skipped run), then report the verdict',
  usage: 'pipeline ci-wait --pr N [--repo DIR] [--appear-timeout SEC=300] [--timeout SEC=3600] [--interval SEC=15] [--wait-all] [--wait-others (kept for compatibility: waiting for running non-required checks is the default)]   -> {ok, verdict, head, readyAt, requiredSource, checks:[{name, appId, state, url, predatesReady? (true | null; true: a passing run or status dated before readyAt; null: the Actions run behind the status could not be read, unresolved; absent: not flagged; report only, the verdict is unchanged)}], message?, failures?, statusEvidence?, heldBy?, configChecks?, mergeState? (conflicting), others? (passed, every PR: [{name, status, url}] non-required checks still running or not green; a running one is waited for until --timeout, then reported: the message says to start ci-wait again up to the restart cap in the hand-off guide, then name it to the owner; a current failed or cancelled one ends the wait failed instead, so a red entry here is not current (predates ready and never re-run, or superseded by a newer run that is still running): name it to the owner), notOwed? (passed, or failed under --wait-all: ci.merge_checks names with no producer at all, not owed), advisory? (passed: [{name, state, url}] current red ci.advisory_checks of the default branch config, reported not failed on)}; checks entries of ci.merge_checks carry source merge_checks; a failures entry of a current failed or cancelled NON-required check (a check only the repository merge command requires; a cancelled one counts unless a newer run of the same check replaced it, state cancelled; a still-active other run of its workflow, or a later attempt of its own run, keeps the wait going; its own run in the same attempt, a sibling job still running, does not) carries source unrequired (a non-required failure that a later attempt of its workflow run superseded keeps the wait going while that attempt is still running, bounded by --timeout); verdict passed (exit 0) | failed | timeout | missing | stale-skipped | conflicting (the PR conflicts with its base: no workflow ran; mergeState {mergeable, state}) | unverified | no-required-checks | head-moved | base-changed | draft (exit 1; a draft at the start: exit 2) | github (exit 3, 5 GitHub reads in a row failed)',
};

export const DEFAULT_APPEAR_SECONDS = 300;
export const DEFAULT_TIMEOUT_SECONDS = 3600;
export const DEFAULT_INTERVAL_SECONDS = 15;

const realClock = () => ({ now: () => Date.now(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) });

// ci.advisory_checks as the repository's DEFAULT branch has them, read through the same GitHub client as every other read of the wait (never the
// working tree's copy, never a remote or a PR's unmerged base branch an author controls: a PR must not exempt its own red check; ci.merge_checks can
// come from the working tree because it only ever adds a wait). A PR whose base is not the default branch has no list. A file that is absent or an
// invalid config is no list (the check is then judged like any non-required one); a read that could not look THROWS, and the wait retries it.
function advisoryChecksAtDefault(gh, base) {
  const repo = gh.repo();
  const def = repo.defaultBranch;
  if (repo.defaultBranchReported !== true || typeof def !== 'string' || def === '' || base !== def) return []; // a fallback 'main' (no default branch reported) is no confirmation
  const file = gh.fileAt('.claude/pipeline.yml', def);
  if (file?.found !== true) return [];
  let parsed;
  try {
    parsed = validateConfig(parseYaml(file.text));
  } catch {
    return [];
  }
  return parsed.ok ? [...parsed.config.ci.advisory_checks] : [];
}

export const run = guarded(async (argv, ctx) => {
  const { values } = parseCommandArgs(argv, {
    pr: { type: 'string' }, repo: { type: 'string' }, 'appear-timeout': { type: 'string' }, timeout: { type: 'string' },
    interval: { type: 'string' }, 'wait-all': { type: 'boolean' }, 'wait-others': { type: 'boolean' },
  }, { allowPositionals: false });
  const pr = intOption(values, 'pr', { required: true, min: 1 });
  const appear = intOption(values, 'appear-timeout', { min: 0, max: 86_400 }) ?? DEFAULT_APPEAR_SECONDS;
  const timeout = intOption(values, 'timeout', { min: 1, max: 86_400 }) ?? DEFAULT_TIMEOUT_SECONDS;
  const interval = intOption(values, 'interval', { min: 1, max: 600 }) ?? DEFAULT_INTERVAL_SECONDS;
  const root = resolveRepo(values, ctx);

  // The check names the pipeline itself requires (config + the implicit guard / review contexts): diagnostics only, for a
  // verdict `unverified`. A missing pipeline.yml is allowed (nothing configured); one that exists but does not load is an error: the
  // config decides what is waited on (ci.merge_checks), so a typo must not silently switch those waits off.
  const loaded = await loadConfig(root);
  if (!loaded.ok && existsSync(loaded.path)) throw new Fail(EXIT.USAGE, { ok: false, error: 'config', errors: loaded.errors, path: loaded.path });
  const configChecks = loaded.ok ? [...new Set([...requiredChecks(loaded.config.ci), ...loaded.config.ci.merge_checks])] : [];
  // ci.merge_checks: judged like required checks once they report; one with no producer is notOwed (not part of
  // branch protection). Non-required checks that are still running or red are reported as `others` on every PR (#743), no label needed.
  const mergeChecks = loaded.ok ? loaded.config.ci.merge_checks : [];

  // `ctx.ciWait` is the test seam: a scripted gh and a simulated clock.
  const seam = ctx.ciWait ?? {};
  const gh = seam.gh ?? createGitHub({ cwd: root, env: ctx.env });
  const readers = {
    async pr() {
      const v = gh.prView(pr, ['headRefOid', 'isDraft', 'createdAt', 'baseRefName']);
      return { head: v.headRefOid, isDraft: v.isDraft === true, createdAt: v.createdAt, base: v.baseRefName };
    },
    mergeable: async () => gh.prView(pr, ['mergeable', 'mergeStateStatus']), // only read when a required check never appeared: a conflicting PR runs no workflow (#471)
    advisoryChecks: async (base) => advisoryChecksAtDefault(gh, base),
    classic: async (base) => readClassicRequired(gh, base),
    rules: async (base) => gh.branchRules(base),
    checkRuns: async (head) => gh.checkRunsOf(head),
    statuses: async (head) => gh.statusesOf(head),
    timeline: async () => gh.timelineOf(pr),
    reviewMarkers: async () => gh.listComments(pr), // the PR's issue comments (paginated); only read to date a `Cross-model review` failure
    workflowRun: async (id) => gh.workflowRunOf(id), // one Actions run (run_started_at); read to date a `Cross-model review` failure and a passing status posted at/after ready (an unreadable run reports predatesReady: null)
    suiteRuns: async (suiteId) => gh.workflowRunsOfSuite(suiteId),
    workflowDefinition: async (path, sha) => { const f = gh.fileAt(path, sha); return f?.found === true ? f.text : null; }, // a workflow file at a commit sha (#1594); absent = null, a read that could not look throws (the wait then keeps the run)
    // Where the head forked from the base branch, and whether the base branch changed the workflow file since (#1594): the newest base commit touching the path must be the merge-base or one of its ancestors. A read that fails throws.
    workflowForkPoint: async (path, head, base) => {
      const slug = gh.repo().slug;
      const mergeBase = String(gh.apiText(`repos/${slug}/compare/${encodePath(base)}...${encodeURIComponent(head)}?per_page=1`, '.merge_base_commit.sha')).trim();
      if (!/^[0-9a-f]{40}$/.test(mergeBase)) throw new Error('compare reply has no merge base');
      const newest = JSON.parse(gh.apiText(`repos/${slug}/commits?sha=${encodeURIComponent(base)}&path=${encodeURIComponent(path)}&per_page=1`, '[.[].sha]'));
      if (!Array.isArray(newest) || !newest.every((x) => typeof x === 'string' && /^[0-9a-f]{40}$/.test(x))) throw new Error('commits reply is not a sha list');
      return { mergeBase, baseUntouched: newest.length === 0 || gh.compare(newest[0], mergeBase).behindBy === 0 };
    },
    headRuns: async (head) => gh.workflowRunsOfHead(head), // no fallback: a gh without it must fail the read, not silently end the late-aggregate hold
  };
  const result = await waitForCi({
    readers,
    options: { appearTimeoutMs: appear * 1000, timeoutMs: timeout * 1000, intervalMs: interval * 1000, waitAll: values['wait-all'] === true, configChecks, mergeChecks },
    clock: seam.clock ?? realClock(),
    onProgress: seam.onProgress ?? ((line) => process.stderr.write(`ci-wait: ${line}\n`)),
  });
  return result;
});
