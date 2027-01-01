// Turns the review's FOLLOW-UP decisions into GitHub issues (label `agent-suggestion`) so a good idea that is out of
// scope for this PR is not lost. Each issue is recorded in the state as soon as it exists, so a failure half-way (or a
// re-run) never files the same suggestion twice.
import { isStandIn, shownText } from '../lib/ruling-rows.mjs';
import { EXIT, OutboundScanBlocked, UsageError, intOption, parseCommandArgs } from '../lib/cli.mjs';
import { defuseMarkdown } from '../lib/codex.mjs';
import { guarded, resolveRepo } from '../lib/cmd-common.mjs';
import { baseConfigAt } from '../lib/config.mjs';
import path from 'node:path';
import { createGitHub, guardGh, openPrsTouching } from '../lib/github.mjs';
import { matchAny } from '../lib/glob.mjs';
import { GhError } from '../lib/proc.mjs';
import { saveState, updateItems } from '../lib/state.mjs';
import { filedWhenReal, isCapLowFinal, isOwnerDeferral, needsOpenIssue } from '../lib/triage.mjs';
import { createHash } from 'node:crypto';
import { allItems, findRound, followupsOnlyReal, oneLine, requireState, withStateLock } from '../lib/review-context.mjs';

export const meta = {
  summary: 'open an agent-suggestion issue for each FOLLOW-UP item of a round',
  usage: [
    'pipeline followups create --round R [--repo DIR]',
    '  -> {ok, round, created:[{id, number, url}], reused:[{id, number, url}], duplicates:[{id, canonical, others:[url]}],',
    '      skipped:[ids already filed], held:[ids waiting for a human][, notFiled:[ids]][, fold:[{id, prs:[n]}]][, reopened:[{id, number, url}]][, warnings]}',
    '  one issue per fingerprint across the whole review; a FOLLOW-UP that needs a human is held, not filed.',
    '  followups.file (all | real, default all; read only from the TRUSTED default-branch config pinned as round.trustedConfigSha): with real, an issue is filed only for a reason saying "Real case:" (or a redacted reason), a security, auth, permissions, data-integrity or data-loss item (not a wrong shown figure, final.displayOnly), every BLOCKING follow-up (a wrong shown figure too), an owner ruling or deferral, an accepted fix left out, and what a merge gate demands an issue for (a Claude-ruled, out-of-model, same-on-base or post-limit follow-up); the others are not filed (also when followups.collect matches them), are listed in notFiled, stay in the triage comment under "Not filed as an issue", and `state outcome` does not count them in followupsPending',
    '  fold (followups.file real only; else no open PR is read): a created or reused issue\'s file is also changed by these other OPEN PRs (the 20 newest are read, this PR left out); a new issue\'s body names them. A GitHub error or a longer list is a warning, and the issue is filed all the same',
    '  Each issue body starts with <!-- claude-pipeline:followup pr=N fp=FINGERPRINT -->; before creating, an issue of ours',
    '  (any state) with that marker is REUSED (several: lowest number is canonical, the rest are listed, never closed)',
    '  (the scan reads 100 per page under its own 180 s limit and, when the PR creation time is readable, only issues updated since 1 h before it)',
    '  When the repository\'s outbound scan refuses an issue\'s title or body (they quote the finding), that issue is filed once with a stand-in instead: the title "[agent-suggestion] PR #N follow-up ID", and a body that keeps the first-line marker and the PR link but points to `pipeline state show --round R` (the local review state) for the finding text; its entry in created gains findingsOmitted:true and warnings names it (a refusal that remains fails outbound-scan-blocked)',
    '  A finding raised again in a later round after its fix was deferred past the round limit is linked by codex-review to the issue already filed for it (item.followupIssue, item.reraisedDeferral), the triage comment lists it under "Raised again after a deferral", and no second issue is filed (when it is accepted again its fix is made in the PR, and the line says to close the issue when the PR merges)',
    '  followups.collect (config globs, default [] = off; read only from the TRUSTED default-branch config pinned as round.trustedConfigSha): the issue filed for a finding on a matching file also gets the label agent-collected and is closed at once as not planned (its created entry gains collected:true; a failed close leaves it open, with a warning)',
    '  It stays open for an owner ruling or deferral, an accepted fix left out, a reason saying "Real case:", and a finding with no file or a redacted one. While followups.collect is set for that round, an owner ruling or deferral, an accepted fix left out or a reason saying "Real case:" (not a missing or redacted file) also reopens the linked issue of this repository when it is closed and still labelled agent-collected, and removes the label (reopened)',
  ].join('\n'),
};

export const FOLLOWUP_LABEL = 'agent-suggestion';
export const COLLECTED_LABEL = 'agent-collected';
// The last line of an issue body; the second is for one followups.collect closes at once.
const lastLine = (collected) => (collected
  ? 'Collected and closed on purpose (followups.collect). Reopen it if it really happens, then relabel `agent-suggestion` to `agent-build` to have it built.'
  : 'Promote this by relabelling `agent-suggestion` to `agent-build`.');

// The round's pinned TRUSTED config, so a PR cannot change how its own findings are filed. No pin or an unreadable config = off.
const collectGlobs = (round, root) => {
  const read = baseConfigAt(round.trustedConfigSha, root);
  return read.ok ? read.config.followups.collect : [];
};

const TITLE_PREFIX = '[agent-suggestion] ';
const TITLE_MAX = 120;

const clip = (s, max) => (Array.from(s).length > max ? `${Array.from(s).slice(0, max - 1).join('').trimEnd()}…` : s);

// The creator scan can skip the account's whole history before this PR: a follow-up issue for the PR is created after the PR
// exists, and an issue's updated_at never precedes its creation (a promoted or closed one is later still). One hour of margin
// absorbs clock skew. `readCreatedAt` is the PR lookup; anything but a clean, past ISO instant (a failed or malformed lookup, a
// date-only or future value) means NO bound, i.e. the full scan, and never fails the command.
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/;
const SCAN_MARGIN_MS = 60 * 60 * 1000;
export function scanSince(readCreatedAt, now = Date.now()) {
  let createdAt;
  try {
    createdAt = readCreatedAt();
  } catch {
    return undefined;
  }
  if (typeof createdAt !== 'string' || !ISO_INSTANT.test(createdAt)) return undefined;
  const ms = Date.parse(createdAt);
  if (!Number.isFinite(ms) || ms > now) return undefined;
  return new Date(ms - SCAN_MARGIN_MS).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// What a reader (a re-run, a resume on another machine) looks for to know this suggestion is already filed. Only the
// pipeline writes the first line of a body, and only ITS author's issues count, so quoted or forged markers are inert.
const SAFE_FP = /^[A-Za-z0-9._:-]{1,128}$/;
export function followupMarker(pr, item) {
  const raw = String(item.fingerprint || item.id);
  const fp = SAFE_FP.test(raw) ? raw : createHash('sha256').update(raw).digest('hex');
  return `<!-- claude-pipeline:followup pr=${pr} fp=${fp} -->`;
}

// Fold first: another open PR already has the file in hand.
const foldLine = (prs) => `Open PR(s) that change the same file (the fix may fold into one of them): ${prs.map((p) => `#${p}`).join(', ')}.`;
// The item's file as GitHub lists it; none for an item without a readable one.
const repoFile = (item) => (item.file && !isStandIn(item.file) ? path.posix.normalize(item.file) : null);

// Everything in the issue came from a model that has read untrusted PR text: defuse hidden comments and @mentions
// (the marker is ours and goes in first, after the defusing).
export function issueBody(item, pr, collected = false, foldPrs = []) {
  const where = item.file ? (item.line > 0 ? `${shownText(item.file)}:${item.line}` : shownText(item.file)) : null;
  const deferral = item.roundCapDeferral;
  const decidedBy = item.final?.by === 'owner' || isOwnerDeferral(item) ? 'Owner' : deferral ? 'Claude (round limit)' : item.arbiter && item.final?.by === 'arbiter' ? 'Arbiter' : 'Judge';
  const lines = [
    String(shownText(item.detail) ?? '').trim(),
    '',
    item.source === 'fable'
      ? `**Raised by the ${item.arbiter?.reviewer === 'opus' ? 'Opus' : 'Fable'} review:** ${String(shownText(item.arbiter?.reasoning) ?? '').trim()}`
      : `**Codex reasoning:** ${String(shownText(item.codexReasoning) ?? '').trim()}`,
    '',
    `**${decidedBy} (why this is a follow-up, not part of the PR):** ${String(shownText(item.final?.reason ?? item.judge?.reason) ?? '').trim()}`,
    '',
  ];
  // An ACCEPT the owner deferred (also a cached copy of it): a fix was accepted, and it is left out of this PR by the owner's typed ruling.
  if (isOwnerDeferral(item)) {
    lines.push(`The ${item.final.ownerDeferral.accepted === 'judge' ? 'judge' : item.final.ownerDeferral.accepted === 'cache' ? 'review' : 'arbiter'} ACCEPTED a fix for this finding and the owner deferred it to this issue (typed ruling); it is NOT in PR #${pr}.`, '');
  }
  // An ACCEPT deferred unapplied at the last allowed round (review.cap_low_accepts, final.postMax.rule cap-low): nothing was built.
  if (isCapLowFinal(item)) {
    lines.push(`The ${item.final.postMax.by === 'judge' ? 'judge' : 'arbiter'} ACCEPTED a fix at the round limit; it was deferred unapplied (review.cap_low_accepts); it is NOT in PR #${pr}.`, '');
  }
  if (where) lines.push(`Location: \`${oneLine(where)}\``, '');
  if (foldPrs.length > 0) lines.push(foldLine(foldPrs), '');
  // A fix deferred past the round limit (triage defer-fixes) was written and taken out again: say where it is. No cherry-pick claim: the fix head may hold other work.
  if (deferral && typeof deferral.fixHead === 'string' && typeof deferral.reviewedHead === 'string') {
    lines.push(`A fix was written on PR #${pr} at ${deferral.fixHead} and taken out before merge to keep the review closed; compare it with the reviewed code: git diff ${deferral.reviewedHead} ${deferral.fixHead}`, '');
  }
  lines.push(`From PR #${pr}, item ${item.id}.`, '', lastLine(collected));
  return `${followupMarker(pr, item)}\n${defuseMarkdown(lines.join('\n'))}`;
}

// The same issue without the quoted finding text (#1424): the marker (a re-run and the reuse scan find the issue by it) and the PR link stay.
export function standInIssue(item, pr, round, collected = false, foldPrs = []) {
  const id = oneLine(item.id);
  return {
    title: clip(`${TITLE_PREFIX}PR #${pr} follow-up ${id}`, TITLE_MAX),
    body: `${followupMarker(pr, item)}\n${defuseMarkdown([
      `The repository's outbound scan refused the review-finding text of this follow-up, so it is left out here (the PR's triage comment shows stand-ins too). Read it from the review state of the machine that ran the review: \`pipeline state show --round ${round}\` (item ${id}).`,
      '',
      ...(foldPrs.length > 0 ? [foldLine(foldPrs), ''] : []),
      `From PR #${pr}, item ${id}.`,
      '',
      lastLine(collected),
    ].join('\n'))}`,
  };
}

export const run = guarded(async (argv, ctx) => {
  const [sub, ...rest] = argv;
  if (sub !== 'create') throw new UsageError('usage: pipeline followups create --round R [--repo DIR]');
  const { values } = parseCommandArgs(rest, { round: { type: 'string' }, repo: { type: 'string' } }, { allowPositionals: false });
  const n = intOption(values, 'round', { required: true, min: 1 });
  const root = resolveRepo(values, ctx);
  return withStateLock(root, ctx, () => {
    let state = requireState(root);
    const round = findRound(state, n);

    // A follow-up a human still has to decide is not a suggestion yet; the decision may turn out to be "no".
    const followups = round.items.filter((i) => i.final?.decision === 'FOLLOW-UP');
    const held = followups.filter((i) => i.final.needsHuman === true).map((i) => i.id);
    const ready = followups.filter((i) => i.final.needsHuman !== true);
    // One issue per fingerprint across the WHOLE review, whichever round raised it and however its ruling was reached.
    const filed = new Map();
    for (const item of allItems(state)) if (item.fingerprint && item.followupIssue) filed.set(item.fingerprint, item.followupIssue);
    const skipped = [];
    const todo = [];
    for (const item of ready) {
      if (item.followupIssue) skipped.push(item.id);
      else if (item.fingerprint && filed.has(item.fingerprint)) {
        state = updateItems(state, n, [{ ...item, followupIssue: filed.get(item.fingerprint) }]);
        saveState(root, state);
        skipped.push(item.id);
      } else todo.push(item);
    }
    const globs = collectGlobs(round, root);
    // An issue one item needs open is not closed for another that shares its fingerprint.
    const openFingerprints = new Set(ready.filter(needsOpenIssue).map((i) => i.fingerprint).filter(Boolean));
    const isCollected = (item) => Boolean(item.file) && !isStandIn(item.file) && !needsOpenIssue(item) && !openFingerprints.has(item.fingerprint)
      && matchAny(item.file, globs, { nocase: true });
    // followups.file `real`: the rest is not filed; it stays in the triage comment, marked there.
    const real = followupsOnlyReal(round, root);
    const filing = real ? todo.filter(filedWhenReal) : todo;
    const spare = real ? todo.filter((i) => !filedWhenReal(i)) : [];

    return guardGh(() => {
      const gh = createGitHub({ cwd: root, env: ctx.env });
      const created = [];
      const reused = [];
      const duplicates = [];
      const warnings = [];
      // Issues of ours already carrying a marker for this PR: a previous run (or the other machine) may have filed one
      // whose URL never reached the state. Read once, and only when something is left to file; a rate-limit retry (below) reads it
      // again, because the POST that was rate limited may have been stored.
      let known = null;
      const findFiled = (item) => {
        if (known === null) {
          const me = gh.viewer();
          const since = scanSince(() => gh.prView(state.pr, ['createdAt']).createdAt);
          // By creator, not by label: promoting a suggestion (agent-suggestion -> agent-build) must not hide it from this lookup.
          known = gh.listIssuesByCreator({ creator: me, state: 'all', since }).filter((i) => i.author === me);
        }
        const marker = followupMarker(state.pr, item);
        return known.filter((i) => i.body.startsWith(marker)).sort((a, b) => a.number - b.number);
      };
      // The fold lookup is part of `real`: a repository that does not set the key makes no extra GitHub call.
      const open = openPrsTouching(gh, real ? filing.map(repoFile).filter(Boolean) : [], { except: state.pr });
      warnings.push(...open.warnings);
      const fold = [];
      const noteFold = (item) => { const prs = open.byFile.get(repoFile(item)); if (prs) fold.push({ id: item.id, prs }); };
      for (const item of filing) {
        // Two items of this round can share a fingerprint: the first one's issue serves both.
        const existing = item.fingerprint ? filed.get(item.fingerprint) : undefined;
        if (existing) {
          state = updateItems(state, n, [{ ...item, followupIssue: existing }]);
          saveState(root, state);
          skipped.push(item.id);
          continue;
        }
        // One idempotent unit, re-run whole on a GitHub rate limit: look up first, file only if nothing is there. Every retry drops
        // the cached lookup, so an issue that landed before the limit answer is found and reused, never filed twice.
        let issue = null;
        let omitted = false;
        const collect = isCollected(item);
        const labels = collect ? [FOLLOWUP_LABEL, COLLECTED_LABEL] : [FOLLOWUP_LABEL];
        const found = gh.retrying((attempt) => {
          if (attempt > 1) known = null;
          omitted = false;
          const have = findFiled(item);
          if (have.length === 0) {
            const prs = open.byFile.get(repoFile(item)) ?? [];
            const fields = { title: clip(`${TITLE_PREFIX}${oneLine(shownText(item.title))}`, TITLE_MAX), body: issueBody(item, state.pr, collect, prs) };
            try {
              issue = gh.issueCreate({ ...fields, labels });
            } catch (err) {
              // The scan runs before the POST, so a refused issue was never filed: retry it once with the stand-in text. Another refusal (the scanner could not run, the config) or a refusal of the stand-in itself fails as before.
              const kinds = err instanceof OutboundScanBlocked && typeof err.extra?.exited === 'number' ? String(err.extra.kinds).split(', ') : [];
              if (!kinds.includes('title') && !kinds.includes('body')) throw err;
              omitted = true;
              issue = gh.issueCreate({ ...standInIssue(item, state.pr, n, collect, prs), labels });
            }
          }
          return have;
        });
        if (found.length > 0) {
          const [canonical, ...others] = found;
          state = updateItems(state, n, [{ ...item, followupIssue: canonical.url }]);
          saveState(root, state);
          if (item.fingerprint) filed.set(item.fingerprint, canonical.url);
          reused.push({ id: item.id, number: canonical.number, url: canonical.url });
          noteFold(item);
          if (others.length > 0) duplicates.push({ id: item.id, canonical: canonical.url, others: others.map((o) => o.url) });
          continue;
        }
        state = updateItems(state, n, [{ ...item, followupIssue: issue.url }]);
        saveState(root, state); // record before the next call: a later failure must not lose this one
        if (item.fingerprint) filed.set(item.fingerprint, issue.url);
        const entry = { id: item.id, number: issue.number, url: issue.url, ...(omitted ? { findingsOmitted: true } : {}) };
        created.push(entry);
        noteFold(item);
        if (omitted) warnings.push(`the outbound scan refused the text of the follow-up issue ${item.id}: it was filed with a stand-in title and body (read the finding text with \`pipeline state show --round ${n}\` on the machine that ran the review)`);
        // Only an issue this run filed is closed (a found one may have been reopened by hand), and only after its URL is recorded.
        if (collect) {
          try {
            gh.retrying(() => gh.issueUpdate(issue.number, { state: 'closed', state_reason: 'not_planned' }));
            entry.collected = true;
          } catch (err) {
            if (!(err instanceof GhError)) throw err;
            warnings.push(`could not close the collected follow-up issue ${item.id} (${issue.url}), so it stays open: ${oneLine(err.message).slice(0, 200)}`);
          }
        }
      }

      // A left-out item that shares its fingerprint with a filed one links that issue; the others stay unfiled.
      const notFiled = [];
      for (const item of spare) {
        const url = item.fingerprint ? filed.get(item.fingerprint) : undefined;
        if (!url) {
          notFiled.push(item.id);
          continue;
        }
        state = updateItems(state, n, [{ ...item, followupIssue: url }]);
        saveState(root, state);
        skipped.push(item.id);
      }

      // An item that needs an open issue may link to one this command closed (an earlier run or round). Only a closed issue that
      // still carries the label counts; reopening it here takes the label off, so a later close by hand is left alone. Reopen first,
      // then remove only that label: a failure in between leaves the issue open, and labels changed meanwhile are not overwritten.
      const reopened = [];
      if (globs.length > 0) {
        const leftOpen = new Set(created.filter((c) => !c.collected).map((c) => c.url));
        const needing = new Set(ready.filter(needsOpenIssue).map((i) => i.id));
        const linked = new Map(); // issue URL -> one such item
        for (const item of findRound(state, n).items) if (needing.has(item.id) && !leftOpen.has(item.followupIssue)) linked.set(item.followupIssue, item.id);
        for (const [url, id] of linked) {
          const number = Number(/\/issues\/(\d+)$/.exec(url ?? '')?.[1]);
          if (!number) continue;
          try {
            const done = gh.retrying(() => {
              const issue = gh.api('GET', `repos/${gh.repo().slug}/issues/${number}`);
              // `state record-followup` accepts any URL: a link to another repository's issue of the same number is left alone.
              if (String(issue?.html_url).toLowerCase() !== url.toLowerCase()) return false;
              const labels = (issue?.labels ?? []).map((l) => l.name);
              if (issue?.state !== 'closed' || !labels.includes(COLLECTED_LABEL)) return false;
              gh.issueUpdate(number, { state: 'open' });
              return true;
            });
            if (!done) continue;
            reopened.push({ id, number, url });
          } catch (err) {
            if (!(err instanceof GhError) || !/HTTP 4(?:04|10)\b/.test(err.stderr)) throw err;
            warnings.push(`the follow-up issue of ${id} (${url}) no longer exists, so it could not be checked or reopened`); // gone for good: failing would block every rerun
            continue;
          }
          // Its own step: a retry of the reopen above would find the issue open and never get here.
          try {
            gh.retrying(() => gh.deleteLabel(number, COLLECTED_LABEL));
          } catch (err) {
            if (!(err instanceof GhError)) throw err;
            if (/HTTP 404\b/.test(err.stderr)) continue; // the label is already gone
            warnings.push(`the follow-up issue of ${id} (${url}) was reopened but still carries the label ${COLLECTED_LABEL}: ${oneLine(err.message).slice(0, 200)}`);
          }
        }
      }
      return { exitCode: EXIT.OK, output: { ok: true, round: n, created, reused, duplicates, skipped, held, ...(notFiled.length > 0 ? { notFiled } : {}), ...(fold.length > 0 ? { fold } : {}), ...(reopened.length > 0 ? { reopened } : {}), ...(warnings.length > 0 ? { warnings } : {}) } };
    });
  });
});
