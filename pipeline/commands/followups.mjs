// Turns the review's FOLLOW-UP decisions into GitHub issues (label `agent-suggestion`) so a good idea that is out of
// scope for this PR is not lost. Each issue is recorded in the state as soon as it exists, so a failure half-way (or a
// re-run) never files the same suggestion twice. With `followups.collect` set, findings on chosen paths are listed in one comment on a collection issue.
import { EXIT, OutboundScanBlocked, UnavailableError, UsageError, intOption, parseCommandArgs } from '../lib/cli.mjs';
import { defuseMarkdown } from '../lib/codex.mjs';
import { guarded, resolveRepo } from '../lib/cmd-common.mjs';
import { baseConfigAt } from '../lib/config.mjs';
import { isRateLimited } from '../lib/gh-retry.mjs';
import { createGitHub, guardGh } from '../lib/github.mjs';
import { matchAny } from '../lib/glob.mjs';
import { GhError } from '../lib/proc.mjs';
import { saveState, updateItems } from '../lib/state.mjs';
import { isCapLowFinal, isOwnerDeferral, isOwnerRuled } from '../lib/triage.mjs';
import { createHash } from 'node:crypto';
import { STAND_IN, allItems, findRound, oneLine, requireState, withStateLock } from '../lib/review-context.mjs';

export const meta = {
  summary: 'open an agent-suggestion issue for each FOLLOW-UP item of a round',
  usage: [
    'pipeline followups create --round R [--repo DIR]',
    '  -> {ok, round, created:[{id, number, url}], reused:[{id, number, url}], duplicates:[{id, canonical, others:[url]}],',
    '      skipped:[ids already filed], held:[ids waiting for a human][, collected:[{id, issue, url}]][, warnings]}',
    '  one issue per fingerprint across the whole review; a FOLLOW-UP that needs a human is held, not filed.',
    '  Each issue body starts with <!-- claude-pipeline:followup pr=N fp=FINGERPRINT -->; before creating, an issue of ours',
    '  (any state) with that marker is REUSED (several: lowest number is canonical, the rest are listed, never closed)',
    '  (the scan reads 100 per page under its own 180 s limit and, when the PR creation time is readable, only issues updated since 1 h before it)',
    '  When the repository\'s outbound scan refuses an issue\'s title or body (they quote the finding), that issue is filed once with a stand-in instead: the title "[agent-suggestion] PR #N follow-up ID", and a body that keeps the first-line marker and the PR link but points to `pipeline state show --round R` (the local review state) for the finding text; its entry in created gains findingsOmitted:true and warnings names it (a refusal that remains fails outbound-scan-blocked)',
    '  A finding raised again in a later round after its fix was deferred past the round limit is linked by codex-review to the issue already filed for it (item.followupIssue, item.reraisedDeferral), the triage comment lists it under "Raised again after a deferral", and no second issue is filed (when it is accepted again its fix is made in the PR, and the line says to close the issue when the PR merges)',
    '  followups.collect (config, read only from the TRUSTED default-branch config pinned as round.trustedConfigSha; a round with none, or an unreadable one, is off): an item that would get an issue of its own and whose file matches an entry\'s paths (first match wins) is listed instead in one comment per round on that entry\'s issue; item.followupIssue is the comment\'s URL and the output has collected:[{id, issue, url}] (present only with the setting). Still an issue of its own: no file or no matching path, a file left out by a redacted copy of the state, an owner deferral or owner ruling, and a final, arbiter or judge reason containing "Real case:" (for an owner deferral, owner ruling or "Real case:" a link to a collection comment never counts as filed; a redacted finding keeps its own recorded link but never takes another finding\'s comment link)',
    '  The comment\'s first line is <!-- claude-pipeline:followup-collection pr=N round=R fps=FINGERPRINTS -->; a finding already listed for this PR in a comment of ours on that issue keeps that comment (an issue of its own with the finding\'s marker is looked for first). After a post the new comment is read by its id and counts as that read shows it: a finding it does not list (all of them when it is already deleted) gets an issue of its own and warnings says so; when it cannot be read, nothing is recorded or filed for its findings and the command exits 3 (a rerun finds the comment). A finding listed in several comments of ours takes the one with the lowest id, the others are listed in duplicates, never deleted. Findings that do not fit one comment (65,536 characters) go into further ones. When the comment cannot be posted (the issue is missing, not open, locked or a pull request, or GitHub answers any error but a rate limit) the items get issues of their own and warnings says why. A comment read back with no URL has the collection issue\'s URL plus #issuecomment-ID as its link. A rate limit, also while looking for a comment whose post failed, files nothing. A comment the outbound scan refuses is posted once with a stand-in per finding (their collected entries gain findingsOmitted:true)',
  ].join('\n'),
};

export const FOLLOWUP_LABEL = 'agent-suggestion';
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
const fingerprintOf = (item) => {
  const raw = String(item.fingerprint || item.id);
  return SAFE_FP.test(raw) ? raw : createHash('sha256').update(raw).digest('hex');
};
export function followupMarker(pr, item) {
  return `<!-- claude-pipeline:followup pr=${pr} fp=${fingerprintOf(item)} -->`;
}

// The same for a collection comment (followups.collect): its first line lists what it holds.
const collectionMarker = (pr, round, items) => `<!-- claude-pipeline:followup-collection pr=${pr} round=${round} fps=${items.map(fingerprintOf).join(',')} -->`;
const COLLECTION_MARKER_LINE = /^<!-- claude-pipeline:followup-collection pr=(\d+) round=\d+ fps=([A-Za-z0-9._:,-]+) -->\s*$/;
const COMMENT_MAX = 65_536; // GitHub's limit for a comment body

// Everything in the issue came from a model that has read untrusted PR text: defuse hidden comments and @mentions
// (the marker is ours and goes in first, after the defusing). findingLines is what an issue and a collection comment both say about one finding.
function findingLines(item, pr) {
  const where = item.file ? (item.line > 0 ? `${item.file}:${item.line}` : item.file) : null;
  const deferral = item.roundCapDeferral;
  const decidedBy = item.final?.by === 'owner' || isOwnerDeferral(item) ? 'Owner' : deferral ? 'Claude (round limit)' : item.arbiter && item.final?.by === 'arbiter' ? 'Arbiter' : 'Judge';
  const lines = [
    String(item.detail ?? '').trim(),
    '',
    item.source === 'fable'
      ? `**Raised by the ${item.arbiter?.reviewer === 'opus' ? 'Opus' : 'Fable'} review:** ${String(item.arbiter?.reasoning ?? '').trim()}`
      : `**Codex reasoning:** ${String(item.codexReasoning ?? '').trim()}`,
    '',
    `**${decidedBy} (why this is a follow-up, not part of the PR):** ${String(item.final?.reason ?? item.judge?.reason ?? '').trim()}`,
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
  // A fix deferred past the round limit (triage defer-fixes) was written and taken out again: say where it is. No cherry-pick claim: the fix head may hold other work.
  if (deferral && typeof deferral.fixHead === 'string' && typeof deferral.reviewedHead === 'string') {
    lines.push(`A fix was written on PR #${pr} at ${deferral.fixHead} and taken out before merge to keep the review closed; compare it with the reviewed code: git diff ${deferral.reviewedHead} ${deferral.fixHead}`, '');
  }
  lines.push(`From PR #${pr}, item ${item.id}.`);
  return lines;
}

export function issueBody(item, pr) {
  const lines = [...findingLines(item, pr), '', 'Promote this by relabelling `agent-suggestion` to `agent-build`.'];
  return `${followupMarker(pr, item)}\n${defuseMarkdown(lines.join('\n'))}`;
}

const leftOut = (id, round) => `The repository's outbound scan refused the review-finding text of this follow-up, so it is left out here (the PR's triage comment shows stand-ins too). Read it from the review state of the machine that ran the review: \`pipeline state show --round ${round}\` (item ${id}).`;

// The same issue without the quoted finding text (#1424): the marker (a re-run and the reuse scan find the issue by it) and the PR link stay.
export function standInIssue(item, pr, round) {
  const id = oneLine(item.id);
  return {
    title: clip(`${TITLE_PREFIX}PR #${pr} follow-up ${id}`, TITLE_MAX),
    body: `${followupMarker(pr, item)}\n${defuseMarkdown([
      leftOut(id, round),
      '',
      `From PR #${pr}, item ${id}.`,
      '',
      'Promote this by relabelling `agent-suggestion` to `agent-build`.',
    ].join('\n'))}`,
  };
}

// One finding of a collection comment, and the same without its text when the outbound scan refuses it.
const commentSection = (item, pr) => defuseMarkdown([`### ${oneLine(item.title)}`, '', ...findingLines(item, pr)].join('\n'));
const standInSection = (item, pr, round) => {
  const id = oneLine(item.id);
  return defuseMarkdown([`### PR #${pr} follow-up ${id}`, '', leftOut(id, round), '', `From PR #${pr}, item ${id}.`].join('\n'));
};
// entries: [{items (same fingerprint), section}]
const commentBody = (pr, round, entries) => [
  collectionMarker(pr, round, entries.map((e) => e.items[0])),
  `Findings the review of PR #${pr} (round ${round}) set aside, collected here instead of one issue each. File an issue for one when it really happens.`,
  ...entries.map((e) => e.section),
].join('\n\n');
// As few comments as fit GitHub's limit; a finding is never cut, it moves to the next one.
function splitForComments(entries, bodyOf) {
  const parts = [];
  for (const entry of entries) {
    const last = parts.at(-1);
    if (last && bodyOf([...last, entry]).length <= COMMENT_MAX) last.push(entry);
    else parts.push([entry]);
  }
  return parts;
}

// followups.collect of the round's pinned TRUSTED config (the default branch's, as review.regression_only_paths is read): a PR cannot reroute its own
// findings. A round with no pinned commit, or a config that cannot be read, is off.
function collectSettings(round, root) {
  if (typeof round.trustedConfigSha !== 'string' || round.trustedConfigSha === '') return [];
  const read = baseConfigAt(round.trustedConfigSha, root);
  return read.ok ? read.config.followups.collect : [];
}

// The reviewer's words for a command that was really refused or got past (agents/judge.md, agents/arbiter.md): such a finding keeps its own issue.
const REAL_CASE = /\breal case:/i;
// An issue of its own although the path matches.
const needsOwnIssue = (item) => isOwnerRuled(item) || isOwnerDeferral(item)
  || [item.final?.reason, item.arbiter?.reasoning, item.judge?.reason].some((text) => REAL_CASE.test(String(text ?? '')));
// May this link stand as the item's filing? A shared collection comment never does for one that needs an issue of its own.
const COMMENT_ANCHOR = /#issuecomment-\d+$/;
const servesAsFiled = (item, url) => Boolean(url) && !(COMMENT_ANCHOR.test(url) && needsOwnIssue(item));
// The same for a link taken from another finding with its fingerprint: a redacted copy has lost its reasons, so whether it needs an issue of
// its own cannot be told, and it never takes a comment link over (the link recorded on the item itself still counts).
const mayBorrow = (item, url) => servesAsFiled(item, url) && !(item.file === STAND_IN && COMMENT_ANCHOR.test(url));
// The collection issue for this item, or null when it gets an issue of its own (also a redacted copy: its file and reasons are gone).
function collectionIssueFor(item, collect) {
  if (!item.file || item.file === STAND_IN || needsOwnIssue(item)) return null;
  return collect.find((entry) => matchAny(item.file, entry.paths, { nocase: true }))?.issue ?? null;
}

// The outbound scan ran and refused one of these fields (not: it could not run, or the config is broken).
const scanRefused = (err, fields) => err instanceof OutboundScanBlocked && typeof err.extra?.exited === 'number'
  && String(err.extra.kinds).split(', ').some((kind) => fields.includes(kind));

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
      if (servesAsFiled(item, item.followupIssue)) skipped.push(item.id);
      else if (item.fingerprint && mayBorrow(item, filed.get(item.fingerprint))) {
        state = updateItems(state, n, [{ ...item, followupIssue: filed.get(item.fingerprint) }]);
        saveState(root, state);
        skipped.push(item.id);
      } else todo.push(item);
    }
    const collect = collectSettings(round, root);

    return guardGh(() => {
      const gh = createGitHub({ cwd: root, env: ctx.env });
      const created = [];
      const reused = [];
      const duplicates = [];
      const collected = [];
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
      const record = (items, url) => {
        state = updateItems(state, n, items.map((item) => ({ ...item, followupIssue: url })));
        saveState(root, state); // record before the next call: a later failure must not lose this one
        for (const item of items) if (item.fingerprint) filed.set(item.fingerprint, url);
      };
      // Two items of this round can share a fingerprint: the first one's record serves both.
      const takeFiled = (item) => {
        const url = item.fingerprint ? filed.get(item.fingerprint) : undefined;
        if (!mayBorrow(item, url)) return false;
        record([item], url);
        skipped.push(item.id);
        return true;
      };
      const reuse = (item, [canonical, ...others]) => {
        record([item], canonical.url);
        reused.push({ id: item.id, number: canonical.number, url: canonical.url });
        if (others.length > 0) duplicates.push({ id: item.id, canonical: canonical.url, others: others.map((o) => o.url) });
      };
      const fileIssue = (item) => {
        if (takeFiled(item)) return;
        // One idempotent unit, re-run whole on a GitHub rate limit: look up first, file only if nothing is there. Every retry drops
        // the cached lookup, so an issue that landed before the limit answer is found and reused, never filed twice.
        let issue = null;
        let omitted = false;
        const found = gh.retrying((attempt) => {
          if (attempt > 1) known = null;
          omitted = false;
          const have = findFiled(item);
          if (have.length === 0) {
            const fields = { title: clip(`${TITLE_PREFIX}${oneLine(item.title)}`, TITLE_MAX), body: issueBody(item, state.pr) };
            try {
              issue = gh.issueCreate({ ...fields, labels: [FOLLOWUP_LABEL] });
            } catch (err) {
              // The scan runs before the POST, so a refused issue was never filed: retry it once with the stand-in text. Another refusal (the scanner could not run, the config) or a refusal of the stand-in itself fails as before.
              if (!scanRefused(err, ['title', 'body'])) throw err;
              omitted = true;
              issue = gh.issueCreate({ ...standInIssue(item, state.pr, n), labels: [FOLLOWUP_LABEL] });
            }
          }
          return have;
        });
        if (found.length > 0) return reuse(item, found);
        record([item], issue.url);
        created.push({ id: item.id, number: issue.number, url: issue.url, ...(omitted ? { findingsOmitted: true } : {}) });
        if (omitted) warnings.push(`the outbound scan refused the text of the follow-up issue ${item.id}: it was filed with a stand-in title and body (read the finding text with \`pipeline state show --round ${n}\` on the machine that ran the review)`);
      };

      const recordCollected = (items, target, url, extra = {}) => {
        record(items, url);
        for (const item of items) collected.push({ id: item.id, issue: target, url, ...extra });
      };
      const ownComments = (target) => {
        const me = gh.viewer();
        return gh.listComments(target).filter((c) => c.user?.login === me);
      };
      // Records the items that `comments` (ours, on `target`) already list for this PR (a previous run, the other machine, or a POST just made
      // or whose answer was lost) and returns the rest. Only a marker on the first line counts: anyone can write on an issue. Listed more than
      // once: the lowest comment id is the link, the others are reported in duplicates, never deleted.
      const takeListed = (target, items, comments = ownComments(target), extra = {}) => {
        const listed = new Map();
        for (const c of [...comments].sort((a, b) => Number(a.id) - Number(b.id))) {
          const marker = COLLECTION_MARKER_LINE.exec(String(c.body ?? '').split('\n')[0]);
          if (!marker || Number(marker[1]) !== Number(state.pr) || !c.html_url) continue;
          for (const fp of marker[2].split(',')) listed.set(fp, [...(listed.get(fp) ?? []), c.html_url]);
        }
        return items.filter((item) => {
          const [url, ...others] = listed.get(fingerprintOf(item)) ?? [];
          if (!url) return true;
          recordCollected([item], target, url, extra);
          if (others.length > 0) duplicates.push({ id: item.id, canonical: url, others });
          return false;
        });
      };
      // One comment for the round's items of one collection issue; what cannot be listed there is filed as before, so nothing is lost.
      const collectOn = (target, items) => {
        let pending = [];
        for (const item of items) {
          if (takeFiled(item)) continue;
          const found = gh.retrying((attempt) => {
            if (attempt > 1) known = null;
            return findFiled(item);
          });
          if (found.length > 0) reuse(item, found);
          else pending.push(item);
        }
        if (pending.length === 0) return;
        const dropped = []; // posted, but the comment as GitHub shows it does not list them
        // Re-run whole on a rate limit: the listing is read again, so a comment that landed before the limit answer is not posted twice.
        // -> why the issue cannot take a comment, or null.
        const post = () => {
          pending = takeListed(target, pending);
          if (pending.length === 0) return null;
          const issue = gh.api('GET', `repos/${gh.repo().slug}/issues/${target}`);
          if (issue?.pull_request) return 'it is a pull request';
          if (issue?.locked === true) return 'it is locked';
          if (issue?.state !== 'open') return 'it is not open';
          const same = new Map();
          for (const item of pending) same.set(fingerprintOf(item), [...(same.get(fingerprintOf(item)) ?? []), item]);
          const entries = [...same.values()].map((list) => ({ items: list, section: commentSection(list[0], state.pr) }));
          const bodyOf = (part) => commentBody(state.pr, n, part);
          for (const part of splitForComments(entries, bodyOf)) {
            const done = part.flatMap((e) => e.items);
            let omitted = false;
            let comment;
            try {
              comment = gh.createComment(target, bodyOf(part));
            } catch (err) {
              if (!scanRefused(err, ['body'])) throw err;
              omitted = true;
              comment = gh.createComment(target, bodyOf(part.map((e) => ({ ...e, section: standInSection(e.items[0], state.pr, n) }))));
            }
            // The listing only adds our other comments (the lowest id wins, the rest are duplicates), so its failure is not fatal.
            let others = [];
            try {
              others = ownComments(target).filter((c) => Number(c.id) !== Number(comment.id));
            } catch (err) {
              if (!(err instanceof GhError)) throw err;
            }
            // What counts is the comment as GitHub shows it, read by its id (404: deleted, so it lists nothing). It is read last, after
            // the listing: it is then the newest view of the comment, so no other read can show an edit this one misses. Unreadable,
            // the outcome is unknown: nothing is recorded or filed for its findings, and a rerun finds the comment in the listing.
            let shown;
            try {
              shown = gh.retrying(() => gh.api('GET', `repos/${gh.repo().slug}/issues/comments/${comment.id}`));
            } catch (err) {
              if (!(err instanceof GhError)) throw err;
              shown = /HTTP 404/.test(err.stderr) ? { body: '' } : { error: err.message };
            }
            if (typeof shown?.body !== 'string') throw new UnavailableError(`the comment ${comment.url || comment.id} on issue #${target} was posted but could not be confirmed: run this command again to settle it (${shown?.error ?? 'the reply held no comment'})`);
            const confirmed = { id: comment.id, body: shown.body, html_url: shown.html_url || `${issue.html_url}#issuecomment-${comment.id}` };
            const unlisted = takeListed(target, done, [...others, confirmed], omitted ? { findingsOmitted: true } : {});
            dropped.push(...unlisted);
            pending = pending.filter((item) => !done.includes(item));
            const held = done.filter((item) => !unlisted.includes(item));
            if (omitted && held.length > 0) warnings.push(`the outbound scan refused the text of the follow-up(s) ${held.map((i) => i.id).join(', ')}: the comment on issue #${target} holds a stand-in for each (read the finding text with \`pipeline state show --round ${n}\` on the machine that ran the review)`);
          }
          return null;
        };
        let why;
        try {
          why = gh.retrying(post);
        } catch (err) {
          if (!(err instanceof GhError) || isRateLimited(err)) throw err;
          why = oneLine(err.message).slice(0, 300);
          // The POST may have been stored although its answer was lost (a timeout, a 5xx): what the issue lists now keeps its comment.
          try {
            pending = takeListed(target, pending);
          } catch (again) {
            // Rate limited: whether the comment landed is unknown, so no issue is filed; the rerun reads the listing again.
            if (!(again instanceof GhError) || isRateLimited(again)) throw again;
          }
        }
        known = null; // another machine may have filed an issue since the lookup made before the post
        if (dropped.length > 0) {
          warnings.push(`the comment posted on the collection issue #${target} no longer lists the follow-up(s) ${dropped.map((i) => i.id).join(', ')}: filed as issues of their own`);
          for (const item of dropped) fileIssue(item);
        }
        if (why === null || pending.length === 0) return;
        warnings.push(`could not list the follow-up(s) ${pending.map((i) => i.id).join(', ')} on the collection issue #${target} (${why}): filed as issues of their own`);
        for (const item of pending) fileIssue(item);
      };

      // Issues first, so a fingerprint shared with a collected item keeps the issue.
      const toCollect = new Map(); // collection issue number -> items
      for (const item of todo) {
        const target = collectionIssueFor(item, collect);
        if (target === null) fileIssue(item);
        else toCollect.set(target, [...(toCollect.get(target) ?? []), item]);
      }
      for (const [target, items] of toCollect) collectOn(target, items);
      return { exitCode: EXIT.OK, output: { ok: true, round: n, created, reused, duplicates, skipped, held, ...(collect.length > 0 ? { collected } : {}), ...(warnings.length > 0 ? { warnings } : {}) } };
    });
  });
});
