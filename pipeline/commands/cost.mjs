// `pipeline cost --pr N --phase P --role R [--input N] [--output N] [--cache-read N] [--cache-write N] [--usd X]`: books
// one spend (an agent dispatch, a review call) as its OWN PR comment (a `cost-booking` event, never edited), so `P summary` can show tokens and USD
// by phase and role. The PR's cost is the replay of those comments on top of the run record's own cost section (run-cost.mjs#prCost): no
// writer can overwrite another's booking, because nothing is ever edited. `--retry` counts a retry; `--session ID` names a Claude session of this run
// (its guard denies are counted at `P summary`). Display only: a failure is a warning or an exit code, never a decision of the pipeline.
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { EXIT, UsageError, intOption, parseCommandArgs, requireOption } from '../lib/cli.mjs';
import { guarded, resolveRepo } from '../lib/cmd-common.mjs';
import { createGitHub, guardGh } from '../lib/github.mjs';
import { postCostBooking } from '../lib/cost-booking.mjs';
import { setAsideRemedy } from '../lib/review-context.mjs';
import { PRICE_TABLE_DATE, modelFamily, normalisePhase, normaliseRole, priceMessage, usageFromTranscript } from '../lib/run-cost.mjs';
import { loadState } from '../lib/state.mjs';

export const meta = {
  summary: 'book tokens / USD / retries of one agent call as its own PR comment (the PR cost shown by `P summary` is their sum)',
  usage: [
    'pipeline cost --pr N --phase plan|build|verify|pr|review|gate|merge|... --role implementer|judge|arbiter|arbiter-opus|substitute-opus|substitute-fable|plan-review|plan-codex|verifier|controller|other',
    '              [--input N] [--output N] [--cache-read N] [--cache-write N] [--usd X | --model M] [--from-transcript FILE] [--round R] [--retry] [--session ID]... [--repo DIR]',
    '  -> {ok, recorded, skipped?, confirmed, id, call, cost, warnings}; `call` = what THIS call added to the PR total ({usd, input, output, cacheRead, cacheWrite, phase, role, round?}, after the transcript dedupe: a transcript booked before books only what it gained since, unless --usd is given: then every call books the full tokens and USD); null when nothing was booked (an empty-transcript skip, a retry/session-only call, an unconfirmed booking). `cost` = the PR total so far (every call booked for the PR), never one call: read a call\'s own figure from `call`. Each booking is its OWN PR comment (a `cost-booking` event bound to the PR\'s node id, never edited); the first one freezes the run record\'s legacy cost and the PR total is that base plus every booking, so two bookings at the same moment cannot overwrite each other and a copied or damaged summary cannot change the total. A total that cannot be trusted is `cost: null` with a "cost unavailable" warning, never a smaller number; the summary comment\'s cost line is the total as of its last render (every record write re-renders it). `confirmed: false` (with `call` and `cost` null) = the booking was posted (`id`) but the total could not be read back: do NOT book that call again. Exit 1 when nothing was booked (the PR is not a PR, the outbound scan refused, the amounts are malformed) or when posting failed and the booking may or may not exist (`outcome: "unknown"` and the `id`: the PR\'s comments were read again a few times and the booking is not there; a booking made only from a transcript is safe to run again (its ledger adds no tokens or USD twice), a booking with hand amounts (--usd / --input … / --retry) only after you look for that id on the PR a minute later), 2 usage (a negative or non-numeric amount, a --round that is not a whole number >= 1 or comes without an amount, an empty --from-transcript), 3 GitHub unavailable',
    '  --pr must be the PR of this checkout\'s review record, when it has one: another number books nothing (exit 2, `state-pr-mismatch`), and so does the same number in another repository or host (`state-repo-mismatch`).',
  '  An unknown --role is booked as `other`, an unknown --phase as `other`. --from-transcript FILE: sum the message.usage of a Claude transcript (JSONL, at most 50 MB; a file that is not there yet is looked for 5 times over ~2 s, and a half-written last line is skipped; a transcript with no usable messages gives a warning, and when no --input/--output/--cache-*/--usd came with it NOTHING is booked for that call (no entry, no retry; `recorded` false, `skipped: "empty-transcript"`; `--session` is still recorded): run the same command again in a few seconds);',
    '  explicit --input/--output/--cache-* then add to it. --retry alone (no amounts) only counts a retry.',
    '  --phase plan books a plan review (before the PR exists, like build calls): --role plan-review (a Fable/Opus/Sonnet plan reviewer, priced from its transcript) or plan-codex (a hand-run Codex plan review: tokens only, no USD unless --usd); `P summary` shows plan ahead of build.',
  '  --round R: the review round the call served (judge or arbiter of round R, and the implementer that fixes round R\'s accepts); the entry is also added to cost.byRound[R],',
  '  which the extra-round ask uses to name what the last round cost. Build-phase calls pass none.',
  '  USD: --usd X as given; otherwise the list price of each transcript message\'s own model version (--model M prices the messages that carry none)',
  '  plus the explicit tokens at --model M. Tokens with no known model add no USD (a warning says so). Priced tokens are also booked in',
  '  cost.byPrice (keyed model|tier|speed) so a later price table can re-price them; output `bucketed` says whether this entry carries them.',
  ].join('\n'),
};

const MAX_TRANSCRIPT_BYTES = 50 * 1024 * 1024;

const sleepSync = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

// Right after an agent returns its transcript file can lag a moment behind (not on disk yet): a missing file is looked for again a few times (5 looks, 0.5 s apart, ~2 s) before it fails.
// A last line still being written is skipped by usageFromTranscript (a half line is not JSON), never an error.
export function transcriptUsage(file, root, defaultModel, { sleep = sleepSync, tries = 5, delayMs = 500 } = {}) {
  const abs = resolve(root, file);
  let size;
  for (let attempt = 1; ; attempt++) {
    try {
      size = statSync(abs).size;
      break;
    } catch (err) {
      if (err.code === 'ENOENT' && attempt < tries) {
        sleep(delayMs);
        continue;
      }
      const cause = err.code === 'ENOENT' ? ` after ${attempt} tries over ~${Math.round(((attempt - 1) * delayMs) / 100) / 10} s: the agent's transcript may not be on disk yet (it can lag a moment behind the agent's return): run this again in a few seconds, or check the path` : '';
      throw new UsageError(`--from-transcript: cannot read ${file} (${err.code ?? err.message})${cause}`);
    }
  }
  if (size > MAX_TRANSCRIPT_BYTES) throw new UsageError(`--from-transcript: ${file} is ${size} bytes, at most ${MAX_TRANSCRIPT_BYTES} allowed`);
  return usageFromTranscript(readFileSync(abs, 'utf8'), { defaultModel });
}

export const run = guarded(async (argv, ctx) => {
  const { values } = parseCommandArgs(argv, {
    pr: { type: 'string' }, phase: { type: 'string' }, role: { type: 'string' },
    input: { type: 'string' }, output: { type: 'string' }, 'cache-read': { type: 'string' }, 'cache-write': { type: 'string' },
    usd: { type: 'string' }, model: { type: 'string' }, 'from-transcript': { type: 'string' }, retry: { type: 'boolean' }, session: { type: 'string', multiple: true },
    round: { type: 'string' }, repo: { type: 'string' },
  }, { allowPositionals: false });
  const pr = intOption(values, 'pr', { required: true, min: 1 });
  const phase = requireOption(values, 'phase');
  const role = requireOption(values, 'role');
  const round = intOption(values, 'round', { min: 1 });
  const root = resolveRepo(values, ctx);

  if (values['from-transcript'] !== undefined && values['from-transcript'].trim() === '') throw new UsageError('--from-transcript is empty (an unset shell variable?): pass the transcript path');
  const spent = ['input', 'output', 'cache-read', 'cache-write', 'usd', 'from-transcript'].some((k) => values[k] !== undefined);
  if (!spent && !values.retry && !values.session?.length) throw new UsageError('nothing to record: pass amounts (--input … --usd), --retry or --session');

  if (round !== undefined && !spent) throw new UsageError('--round books an amount: pass amounts (--input … --usd) with it');
  if (values.model !== undefined && modelFamily(values.model) === null) throw new UsageError(`--model ${values.model}: not one of opus, sonnet, haiku, fable`);
  const notes = [];
  // A booking is never edited or removed, so a --pr that is not the one this checkout reviews books nothing. No review record yet (build calls before round 1) is allowed, and one that cannot
  // be read does not lose the booking: cost is display only.
  const unchecked = (why) => notes.push(`--pr ${pr} could not be checked against the review record: ${why}`);
  let record = null; // the review record, when its number is --pr: its repository is compared below, once gh is asked
  try {
    const state = loadState(root, { cleanup: false });
    if (state) {
      if (!Number.isSafeInteger(state.pr) || state.pr < 1) unchecked('it names no PR number');
      else if (state.pr === pr) record = state;
      else return { exitCode: EXIT.USAGE, output: { ok: false, recorded: false, error: 'state-pr-mismatch', message: `.review/state.json belongs to PR #${state.pr}, not #${pr}.${setAsideRemedy(state.pr)}` } };
    }
  } catch (err) {
    unchecked(String(err.message).split('\n')[0].slice(0, 200));
  }
  const fromFile = values['from-transcript'] ? transcriptUsage(values['from-transcript'], root, values.model) : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0, unpricedMessages: 0, byPrice: {} };
  const num = (flag) => {
    if (values[flag] === undefined) return 0;
    if (values[flag].trim() === '') throw new UsageError(`--${flag} is empty (an unset shell variable?): pass a number`);
    const n = Number(values[flag]);
    if (!Number.isFinite(n) || n < 0) throw new UsageError(`--${flag} must be a non-negative number`);
    return n;
  };
  const patch = { cost: {} };
  let bucketed = false;
  // A transcript with no usable message and no hand amount books NOTHING for this call (no entry, no transcript key, no retry): the re-run the warning asks for must be the one booking, or the call counts twice (#820).
  const handAmounts = ['input', 'output', 'cache-read', 'cache-write', 'usd'].some((k) => values[k] !== undefined);
  const emptyTranscript = values['from-transcript'] !== undefined && fromFile.messages === 0 && !handAmounts;
  if (values['from-transcript'] && fromFile.messages === 0) notes.push(`--from-transcript ${values['from-transcript']}: no messages with usage found in it (empty, or not fully written yet): no tokens or USD were taken from it${emptyTranscript ? '; nothing was booked; run this same command again in a few seconds' : ''}`);
  if (spent && !emptyTranscript) {
    const own = { input: num('input'), output: num('output'), cacheRead: num('cache-read'), cacheWrite: num('cache-write') };
    const ownTokens = own.input + own.output + own.cacheRead + own.cacheWrite > 0;
    let usd = num('usd');
    let byPrice = {};
    let complete = false;
    // plan-codex is tokens only: its USD is never derived from --model or a transcript, only an explicit --usd sets it.
    const tokensOnly = normaliseRole(role) === 'plan-codex';
    if (values.usd === undefined && tokensOnly) {
      usd = 0;
    } else if (values.usd === undefined) {
      const ownPriced = ownTokens && values.model !== undefined ? priceMessage(values.model, own) : null;
      usd = fromFile.usd + (ownPriced?.usd ?? 0);
      // Buckets hold the tokens the table priced (a transcript's, and hand tokens given with --model); hand tokens without a model
      // stay out of them, and a --usd override is a hand figure that is not bucketed at all.
      byPrice = { ...fromFile.byPrice };
      if (ownPriced) {
        const key = `${values.model.replaceAll('|', '_')}|${ownPriced.tier}|${ownPriced.speed}`;
        const b = byPrice[key] ?? { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, messages: 0 };
        byPrice[key] = { input: b.input + own.input, output: b.output + own.output, cacheRead: b.cacheRead + own.cacheRead, cacheWrite5m: b.cacheWrite5m + own.cacheWrite, cacheWrite1h: b.cacheWrite1h, messages: b.messages + 1 };
      }
      complete = !ownTokens || ownPriced !== null;
      if (ownTokens && values.model === undefined) notes.push('tokens booked without --model or --usd: no USD added for them');
      if (fromFile.unpricedMessages > 0) notes.push(`${fromFile.unpricedMessages} transcript message(s) of a model with no list price: no USD added for them`);
    }
    patch.cost.entry = {
      phase: normalisePhase(phase), role: normaliseRole(role),
      input: fromFile.input + num('input'), output: fromFile.output + num('output'),
      cacheRead: fromFile.cacheRead + num('cache-read'), cacheWrite: fromFile.cacheWrite + num('cache-write'),
      usd: Math.round(usd * 1e6) / 1e6,
      ...(round !== undefined ? { round } : {}),
      ...(Object.keys(byPrice).length ? { byPrice, priceTable: PRICE_TABLE_DATE } : {}),
    };
    bucketed = complete && Object.keys(byPrice).length > 0;
    // A transcript booked before for this PR (an agent continued by SendMessage) books only what it gained since: the run record keeps what was booked per transcript. The key is a sanitised, clipped
    // file name plus a short hash of the resolved path (two different files of one name stay apart; never the raw path, which would put the home folder into the PR comment) and always passes run-cost's shape check.
    if (values['from-transcript'] && values.usd === undefined) {
      const file = resolve(root, values['from-transcript']);
      const hash = createHash('sha256').update(file).digest('hex').slice(0, 12);
      patch.cost.transcript = { key: `${basename(file).replace(/[^\w.-]/g, '_').slice(0, 100)}-${hash}`, usage: fromFile };
    }
  }
  if (values.retry && !emptyTranscript) patch.cost.retries = 1;
  if (values.session?.length) patch.cost.sessions = values.session;

  if (emptyTranscript && !values.session?.length) {
    return { exitCode: EXIT.OK, output: { ok: true, recorded: false, skipped: 'empty-transcript', bucketed: false, call: null, cost: null, warnings: notes } };
  }
  const gh = createGitHub({ cwd: root, env: ctx.env });
  return guardGh(() => {
    // The same number in another repository is another PR. A record without a usable repository (owner/name) books as before.
    if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(record?.repo ?? '')) {
      const { slug, host } = gh.repo();
      const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
      const refuse = (why) => ({ exitCode: EXIT.USAGE, output: { ok: false, recorded: false, error: 'state-repo-mismatch', message: `${why}: nothing was booked (check GH_REPO and gh's default repository, \`gh repo set-default\`)` } });
      if (record.host && host && !same(record.host, host)) return refuse(`.review/state.json belongs to PR #${pr} of ${record.repo} on ${record.host}, but gh resolves ${slug} on ${host}`);
      if (!same(record.repo, slug)) {
        let name; // what GitHub calls the recorded repository now (it answers a renamed one's old name), as cost-booking.mjs#legacyBase asks
        try {
          name = gh.apiText(`repos/${record.repo}`, '.full_name').trim();
        } catch {
          return refuse(`could not confirm that ${record.repo} is ${slug} renamed`);
        }
        if (!same(name, slug)) return refuse(`.review/state.json belongs to PR #${pr} of ${record.repo}, but gh resolves ${slug}`);
      }
    }
    const { exitCode, output } = postCostBooking(gh, pr, patch.cost);
    const posted = output.recorded === true;
    return {
      exitCode,
      output: { ...output, recorded: posted && !emptyTranscript, ...(emptyTranscript ? { skipped: 'empty-transcript' } : {}), bucketed: output.ok === true && bucketed, warnings: [...notes, ...output.warnings] },
    };
  });
});
