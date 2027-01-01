// `pipeline ci-usage`: what CI cost per PR and per class of run, and how often an agent pushed to a READY PR without `pipeline redraft` first. Reads the workflow runs, their jobs and the
// PRs' timelines and commits; read-only, display only. The classifier is lib/ci-usage.mjs (shared with the `pushedWhileReady` warning of `pipeline summary`), the reading and its budget
// lib/ci-usage-read.mjs.
import { EXIT, UsageError, intOption, parseCommandArgs } from '../lib/cli.mjs';
import { guarded, resolveRepo } from '../lib/cmd-common.mjs';
import { createGitHub, guardGh } from '../lib/github.mjs';
import { readRepoUsage } from '../lib/ci-usage-read.mjs';
import { DEFAULT_RATES, classifierVersion, renderUsageTable } from '../lib/ci-usage.mjs';
import { asciiLine } from '../lib/triage.mjs';

export const meta = {
  summary: 'CI cost per PR and class of run, and pushes to a ready PR that skipped `pipeline redraft`',
  usage: [
    'pipeline ci-usage [--repo-slug owner/name]... [--since YYYY-MM-DD|Nd] [--workflow NAME]... [--max-calls 400] [--rate key=usd]... [--json] [--repo DIR]',
    '  -> {ok, classifierVersion, since, repos: [{slug, private, billing (free-public | estimate-private), draftWhileIterating (true | false | "unknown"), since, partial, calls, rateLimit, skipped {prs, jobs}, totals, assumptions, prs, unexcludable}], warnings}:',
    '     the workflow runs created since the date (default 7d: `Nd` = now minus N x 24 h, or a UTC midnight YYYY-MM-DD; anything else exits 2) in each --repo-slug (default: the repository gh resolves from the current directory),',
    '     optionally only the --workflow NAME(s) (a name, a path or a file name). Every PR with a run of a minute or more has its timeline and commits read, and every such run its jobs (`actions/runs/{id}/jobs?filter=all`, every attempt).',
    '     totals {prs, heavyRuns (jobs add up to >= 1 min; with the jobs unread, the run lasted >= 1 min or was re-run), workflowElapsedMin (measured: run updated_at - run_started_at), jobMinutes {linux, windows, macos, self-hosted} (the sum of the job durations),',
    '     estimatedUsd (ESTIMATE: each job rounded up to a whole minute x the rate of its OS, provider / self-hosted runners 0 unless a --rate prices them; a public repository is free-public and 0), coverage (% of the heavy runs whose jobs were read), byClass, byEvent, pushesWhileReady,',
    '     missedRedrafts (= pushesWhileReady when the repository\'s .claude/pipeline.yml has ci.draft_while_iterating: true, 0 when false, null when it could not be read), wastedRedrafts (null when the viewer login could not be read: whose redraft it was cannot be told), catchupsPerPr, churnRuns, churnMinutes, uncheckedHeads (heads pushed while ready that were left out: the head also has an unlinked run, or a run no single PR owns (linked to several PRs, or to a PR that was not read), is not in the PR\'s commit list, or its commit may predate the period), attribution {unlinkedRuns, linkedHeavyRuns, linkedHeavyElapsedMin, unlinkedHeavyRuns, unlinkedHeavyElapsedMin}};',
    '     class of a run: ready-for-review | opening (the head the PR was opened with) | push-while-ready | push-while-draft | converted-cancel | catch-up | rerun | other (not a pull_request run, by event in byEvent; or a pull_request run GitHub did not link to a PR (a PR from a fork, or a PR merged or closed: GitHub unlinks the runs of a PR that is no longer open, so the per-PR rows and the pushed-while-ready and missed-redraft counts cover the PRs still open when the command runs), counted once under event pull_request and in attribution.unlinkedRuns) | unclassified (its PR was not read, or no single PR owns the run: it is linked to several PRs that existed when it started, or every PR it is linked to was opened after it, or it is linked to a PR that was not read);',
    '     prs [{pr, readyCycles, pushesWhileReady, pushedHeads, pushesWhileDraft, wastedRedrafts, catchups, heavyRuns, workflowElapsedMin, jobMinutes, estimatedUsd, churnRuns, churnMinutes, uncheckedHeads}];',
    '     unexcludable: what the numbers cannot tell apart. Rates (USD per minute, default linux 0.006, windows 0.010, macos 0.062) are overridden with --rate key=usd, key: linux | windows | macos (the OS rate), self-hosted (every provider / self-hosted job no label rate prices; default 0) or a runner label, matched whole (letters, digits, - _ . / =; the rate follows the LAST =: e.g. --rate ubicloud-standard-2=0.0008, --rate runner=2cpu-linux-x64=0.01; a label rate beats the other two and also prices a GitHub larger runner such as ubuntu-latest-4-cores).',
    '     Budget: --max-calls GitHub calls (one per page; the PRs\' reads stop at 60% of it so the biggest runs get their jobs read) and a stop when fewer than 1000 rate-limit calls are left (checked at the start and every 50 calls): `partial: true`',
    '     with `skipped` counts and a warning (also `partial`: a list GitHub cut or capped); coverage then says how much of the cost is measured. Without --json the same numbers print as a plain-text table. Read-only; no billing endpoint, nothing is cached.',
  ].join('\n'),
};

const SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DAY_MS = 86_400_000;
const RATE_OS = ['linux', 'windows', 'macos'];
const RATE_LABEL = /^[A-Za-z0-9][A-Za-z0-9._/=-]*$/; // tested on the raw key: lowercasing first turns the Kelvin sign U+212A into ASCII k
const RATE_USD = /^\d+(?:\.\d+)?$/;

// `YYYY-MM-DD` (UTC midnight) | `Nd` (now - N x 24 h) -> ms. Anything else is a usage error.
export function parseSince(raw, now) {
  const text = raw ?? '7d';
  let m = /^(\d+)d$/.exec(text);
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= 3650) return now - Number(m[1]) * DAY_MS;
  m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (m) {
    const t = Date.parse(`${text}T00:00:00Z`);
    if (Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === text) return t;
  }
  throw new UsageError(`--since must be YYYY-MM-DD or Nd (N days back, e.g. 7d), not ${asciiLine(text, 40)}`);
}

// --rate key=usd, key: linux | windows | macos (OS rate), self-hosted (the rate of every provider / self-hosted job no label rate prices), or a runner label (lowercased). -> DEFAULT_RATES with the
// OS keys overridden, plus 'self-hosted' and `labels` { label: usd } only when given.
export function parseRates(list) {
  const rates = {};
  const labels = {};
  for (const item of list ?? []) {
    const at = item.lastIndexOf('='); // a label may hold `=` itself (runner=2cpu-linux-x64=0.01): the usd is what follows the LAST one
    const raw = item.slice(0, at);
    const usd = item.slice(at + 1);
    if (at < 1 || !RATE_LABEL.test(raw) || !RATE_USD.test(usd)) throw new UsageError(`--rate ${asciiLine(item, 40)}: expected key=usd (split at the last =) with key one of ${RATE_OS.join(', ')}, self-hosted, or a runner label of letters, digits, - _ . / = (e.g. linux=0.006, ubicloud-standard-2=0.0008, runner=2cpu-linux-x64=0.01)`);
    const key = raw.toLowerCase();
    if (RATE_OS.includes(key) || key === 'self-hosted') rates[key] = Number(usd);
    else labels[key] = Number(usd);
  }
  return { ...DEFAULT_RATES, ...rates, ...(Object.keys(labels).length > 0 ? { labels } : {}) };
}

export const run = guarded(async (argv, ctx) => {
  const { values } = parseCommandArgs(argv, {
    'repo-slug': { type: 'string', multiple: true }, since: { type: 'string' }, workflow: { type: 'string', multiple: true }, 'max-calls': { type: 'string' },
    rate: { type: 'string', multiple: true }, json: { type: 'boolean' }, repo: { type: 'string' },
  }, { allowPositionals: false });
  const now = ctx.now ?? Date.now();
  const sinceMs = parseSince(values.since, now);
  const maxCalls = intOption(values, 'max-calls', { min: 1, max: 100_000 }) ?? 400;
  const rates = parseRates(values.rate);
  for (const s of values['repo-slug'] ?? []) if (!SLUG_RE.test(s)) throw new UsageError(`--repo-slug ${asciiLine(s, 60)}: expected owner/name`);
  const root = resolveRepo(values, ctx);
  const gh = createGitHub({ cwd: root, env: ctx.env });
  return guardGh(() => {
    const warnings = [];
    let viewer = null;
    try {
      viewer = gh.viewer({ anyHost: values['repo-slug'] !== undefined }); // the convert_to_draft events of the pipeline are the viewer's: wasted redrafts count only those (without it they are null)
    } catch (err) {
      warnings.push(`the viewer login could not be read (${asciiLine(err?.message, 100)}): wasted redrafts are not counted (null), whose redraft it was cannot be told`);
    }
    const slugs = (values['repo-slug'] ?? []).length > 0 ? [...new Set(values['repo-slug'])] : [gh.repo().slug];
    const repos = slugs.map((slug) => readRepoUsage({ gh, slug, sinceMs, workflows: values.workflow ?? [], maxCalls, rates, viewer, warnings }));
    const since = `${new Date(sinceMs).toISOString().slice(0, 19)}Z`;
    const result = { ok: true, classifierVersion, since, repos, warnings };
    if (values.json) return { exitCode: EXIT.OK, output: result };
    (ctx.stdout ?? process.stdout).write(`${renderUsageTable(result)}${warnings.length ? `\n\nWarnings:\n${warnings.map((w) => `- ${asciiLine(w, 300)}`).join('\n')}` : ''}\n`);
    return { exitCode: EXIT.OK, output: {}, silent: true };
  });
});
