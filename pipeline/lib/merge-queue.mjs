// Merge queue ("queue mode"): when GitHub says a PR's base requires a merge queue, the pipeline enqueues the approved head and GitHub
// merges it after testing it on top of the base. Queue mode is never configured: it is read live from GitHub on every call, so turning
// the queue off restores the direct-merge path by itself, and an unreadable queue refuses (never falls back to a direct merge).
// This file holds the live detection and the pure helpers, the durable per-PR record, reconciliation with GitHub and the watcher.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readRepoMoves, sameRepo } from '../hooks/lib/repo-moves.mjs';
import { GUARD_CHECKS, PROVENANCE_CHECKS, REVIEW_CHECK } from './config.mjs';
import { GUARD_WORKFLOW_PATH } from './guard-provenance.mjs';
import { listAll } from './ci-proof.mjs';
import { forgedGuards, labelNames, readMergeSha, validLabels, waitBlockers } from './finalgate.mjs';
import { HOLD_LABEL, RESTORE_NOTE } from './hold.mjs';
import { gitCommonDir } from './repo.mjs';
import { holdDigest } from '../hooks/lib/owner-go.mjs';

// The queue state could not be read. Callers refuse (final-gate / owner-go: a failing check; merge: `queue-unreadable`).
export class QueueUnreadable extends Error {
  constructor(message, { cause } = {}) {
    super(message);
    this.name = 'QueueUnreadable';
    if (cause !== undefined) this.cause = cause;
  }
}

// Is `pr` in queue mode right now? One GraphQL read. -> { queue: boolean, state } where `state` is gh.queueState's answer
// (so a caller that needs the entry does not read twice). Any failure, including a gh without the queue reads, throws
// QueueUnreadable: "cannot tell" must never look like "no queue".
export function queueModeFor({ gh, pr }) {
  let state;
  try {
    if (typeof gh?.queueState !== 'function') throw new Error('this GitHub client cannot read the merge queue');
    state = gh.queueState(pr);
  } catch (err) {
    throw new QueueUnreadable(`could not read the merge queue state of PR #${pr}: ${String(err?.message ?? err).split('\n')[0]}`, { cause: err });
  }
  return { queue: state.enabled === true, state };
}

// ---- a branch that does not hold the commit that taught the merge script the queue --------------------------------------------------------
// A repo's own merge command (merge.command, run from the PR's worktree) is the PR BRANCH's code. A branch whose script does not know the queue
// "merges" directly, GitHub queues the PR instead, the old script reads that as merged and runs its after-merge cleanup (it deleted the head
// branch of eaglewatch #1735, and GitHub closed the PR). The repo's own config on the branch cannot guard this, because an old branch also carries
// the old config. So the question is not WHEN the queue was switched on but whether the PR's branch contains the commit that made the merge script
// queue-aware, and the BASE branch is what says which commit that is: the plain file `.claude/merge-queue-aware` (first line that is not a `#`
// comment = the full 40-hex sha), read from the base branch through GitHub (never from the branch itself or the local checkout). Then GitHub's
// compare answers whether that sha is an ancestor of the PR head (status ahead | identical = contained; behind | diverged = not). It is a file of its
// own, not a pipeline.yml key, because the config rejects keys it does not know: a new key would break every installed pipeline on rollout.
//
// -> { needed, kind: 'current' | 'predates' | 'unknown', why, queueAwareSha, unreadable }. Never throws. `unknown` = the base declares no usable commit
// (no file, not a sha, a sha GitHub does not know or one the base itself does not contain) or a read failed; a head GitHub does not have (an unpushed local head: a 404 on the compare while the base has the sha) is unreadable with `headUnknown: true` (push it first, never a marker fix); `unreadable: true` is the second kind only: a read that THREW (a GitHub blip) may well succeed next time, a
// missing or malformed marker will not. merge and the sweep answer queue-unreadable on an unreadable read (any record is kept) and refuse on every other `needed`; update-branch catches up only for `predates`.
export const QUEUE_AWARE_FILE = '.claude/merge-queue-aware';

// The sha a marker file declares: the first line that is neither empty nor a `#` comment, which must be a full sha. -> string | null.
export function parseQueueAwareMarker(text) {
  for (const raw of String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    return /^[0-9a-f]{40}$/i.test(line) ? line.toLowerCase() : null;
  }
  return null;
}

export function queueCatchUpState({ gh, branch, head }) {
  const reply = (kind, why, extra = {}) => ({ needed: kind !== 'current', kind, why, queueAwareSha: null, unreadable: false, ...extra });
  const oneLine = (err) => String(err?.message ?? err).split('\n')[0].slice(0, 200);
  const notFound = (err) => /HTTP 404/.test(String(err?.stderr ?? err?.message ?? err));
  let marker;
  try {
    if (typeof gh?.fileAt !== 'function') throw new Error('this GitHub client cannot read a file of the base branch');
    marker = gh.fileAt(QUEUE_AWARE_FILE, branch);
  } catch (err) {
    return reply('unknown', `${QUEUE_AWARE_FILE} on ${branch} could not be read (${oneLine(err)})`, { unreadable: true });
  }
  if (marker?.found !== true) return reply('unknown', `${branch} declares no commit that taught the merge script about the queue (${QUEUE_AWARE_FILE} is missing on ${branch})`);
  const sha = parseQueueAwareMarker(marker.text);
  if (sha === null) return reply('unknown', `${QUEUE_AWARE_FILE} on ${branch} does not start with a full commit sha`);
  let rel;
  try {
    if (typeof gh?.compare !== 'function') throw new Error('this GitHub client cannot compare commits');
    rel = gh.compare(sha, head);
  } catch (err) {
    if (notFound(err)) {
      // GitHub answers 404 for a compare when EITHER side is unknown to it, so the marker is not necessarily the culprit: an unpushed local head (update-branch and the
      // dry run pass the worktree's own HEAD) 404s just the same. One more read tells them apart: if the base has the marker commit, the HEAD is the unknown side.
      let onBase;
      try {
        onBase = gh.compare(sha, branch);
      } catch (err2) {
        if (notFound(err2)) return reply('unknown', `${QUEUE_AWARE_FILE} on ${branch} names ${sha.slice(0, 12)}, which GitHub does not know`, { queueAwareSha: sha });
        return reply('unknown', `the commit ${sha.slice(0, 12)} could not be compared with ${branch} on GitHub (${oneLine(err2)})`, { queueAwareSha: sha, unreadable: true });
      }
      if (onBase?.status === 'ahead' || onBase?.status === 'identical') {
        // Fail closed, and not the base's to fix: push the head (or correct --expect-head) and ask again, so it is unreadable-style (retry), never a catch-up.
        return reply('unknown', `head ${String(head).slice(0, 12)} is not on GitHub: push it first`, { queueAwareSha: sha, unreadable: true, headUnknown: true });
      }
      if (onBase?.status === 'behind' || onBase?.status === 'diverged') return reply('unknown', `${QUEUE_AWARE_FILE} on ${branch} names ${sha.slice(0, 12)}, which is not on ${branch}: fix the marker`, { queueAwareSha: sha });
      return reply('unknown', `GitHub's comparison of ${sha.slice(0, 12)} with ${branch} answered ${JSON.stringify(onBase?.status ?? null)}`, { queueAwareSha: sha, unreadable: true });
    }
    return reply('unknown', `the commit ${sha.slice(0, 12)} could not be compared with ${String(head).slice(0, 12)} on GitHub (${oneLine(err)})`, { queueAwareSha: sha, unreadable: true });
  }
  if (rel?.status === 'ahead' || rel?.status === 'identical') return reply('current', `the branch contains ${sha.slice(0, 12)}, the commit that taught the merge script about the queue`, { queueAwareSha: sha });
  if (rel?.status === 'behind' || rel?.status === 'diverged') {
    // GitHub's compare resolves ANY commit of the repository, a PR-branch commit that was squashed or rebased when it landed included, so a sha the BASE does not
    // contain passes "GitHub knows it" and then every branch would read as predating, with a catch-up that can never clear it. One more read tells the two apart:
    // the base lacking its own marker commit is the base's mistake (structural, no catch-up), a branch lacking a commit the base has is the branch's.
    let onBase;
    try {
      onBase = gh.compare(sha, branch);
    } catch (err) {
      return reply('unknown', `the commit ${sha.slice(0, 12)} could not be compared with ${branch} on GitHub (${oneLine(err)})`, { queueAwareSha: sha, unreadable: true });
    }
    if (onBase?.status === 'behind' || onBase?.status === 'diverged') return reply('unknown', `${QUEUE_AWARE_FILE} on ${branch} names ${sha.slice(0, 12)}, which is not on ${branch}: fix the marker`, { queueAwareSha: sha });
    if (onBase?.status !== 'ahead' && onBase?.status !== 'identical') return reply('unknown', `GitHub's comparison of ${sha.slice(0, 12)} with ${branch} answered ${JSON.stringify(onBase?.status ?? null)}`, { queueAwareSha: sha, unreadable: true });
    return reply('predates', `the branch does not contain ${sha.slice(0, 12)}, the commit that taught the merge script about the queue (compare: ${rel.status})`, { queueAwareSha: sha });
  }
  return reply('unknown', `GitHub's comparison of ${sha.slice(0, 12)} with the branch answered ${JSON.stringify(rel?.status ?? null)}`, { queueAwareSha: sha, unreadable: true });
}

// The `beforeUpdate` of the queue catch-up (bringUpToDate calls it with { head, cycles } before EVERY update PUT, and, with checkBeforeCap, also when a later
// cycle finds the branch still behind): the checks that let the first update through are repeated for every later one, because the state can change while an update's
// checks are waited for (another checkout can queue the head: queueing does not move the head, so expected_head_sha still matches, and an update then drops the entry).
//   - the branch now contains the marker commit: one accepted update cures "predates" (the new head is the base tip merged in), so the catch-up is DONE:
//     { error: 'up-to-date' } (success, no further update, even if the base moved again: in queue mode a moved base needs no catch-up)
//   - the PR has a live queue entry, or the queue state / the marker cannot be read: a refusal, no PUT ('queue-entry-live' | 'queue-unreadable')
//   - the queue was switched off meanwhile: null (no marker to honour, it is a plain behind PR again); a marker that no longer yields a verdict: 'queue-mode', ok, no PUT
// -> async ({ head }) => null | { error, ...extra }. Never throws.
export function queueCatchUpBeforeUpdate({ gh, pr, branch }) {
  return async ({ head } = {}) => {
    let q;
    try {
      q = queueModeFor({ gh, pr });
    } catch (err) {
      if (!(err instanceof QueueUnreadable)) throw err;
      return { error: 'queue-unreadable', message: `${err.message}: nothing more was updated` };
    }
    if (!q.queue) return null;
    const queued = q.state.inQueue === true || Boolean(q.state.entry);
    const old = queueCatchUpState({ gh, branch, head });
    if (old.kind === 'current') return { error: 'up-to-date', behindBy: null, message: `${old.why}: in queue mode that is all the catch-up needs, so the branch is not updated again` };
    if (queued) return { error: 'queue-entry-live', message: `PR #${pr} was queued while it was being caught up: another update would move the approved head and drop its queue entry, so nothing more was updated` };
    if (old.needed && old.unreadable) return { error: 'queue-unreadable', message: old.headUnknown === true ? `${old.why}; nothing more was updated` : `the merge-queue marker could not be checked (${old.why}): try again in a minute; nothing more was updated` };
    if (old.kind !== 'predates') return { error: 'queue-mode', ok: true, message: `the base branch has a merge queue and ${old.why}: no further catch-up; nothing more was updated` };
    return null;
  };
}

// The refusal text of P merge for a branch whose merge script may not know the queue (kind predates | unknown). Only 'predates' is remedied by a catch-up: an
// 'unknown' verdict is decided by the BASE's marker (or a failed read), so updating the branch cannot clear it, and the text must not send the agent to do that.
export function predatesQueueMessage({ pr, state }) {
  if (state.headUnknown === true) return `PR #${pr}'s branch could not be checked against the commit that taught the merge script about the merge queue: ${state.why} (GitHub does not have the head being checked; nothing was queued and the merge command was not run). Push the branch, then run \`P merge\` again; updating the branch or editing the marker does not help.`;
  const risk = 'it could take the queue\'s "queued" answer for "merged" and delete the branch. Nothing was queued and the merge command was not run.';
  if (state.kind === 'predates') {
    return `PR #${pr}'s branch does not contain ${state.queueAwareSha.slice(0, 12)}, the commit that taught the merge script about the merge queue (the base branch declares it in ${QUEUE_AWARE_FILE}), so the merge script on the branch may not know about the queue: ${risk} Catch the branch up first: \`P update-branch --pr ${pr}\` from the PR's own worktree, run a review round (base-only), \`P review-complete\`, then ask the owner again.`;
  }
  const lead = `PR #${pr}'s branch cannot be shown to contain the commit that taught the merge script about the merge queue (${state.why}; the base branch declares that commit, a full sha, in ${QUEUE_AWARE_FILE}), so the merge script on the branch may not know about the queue: ${risk}`;
  return state.unreadable
    ? `${lead} GitHub could not be read just now: try again in a minute (updating the branch does not help).`
    : `${lead} Updating the branch does not help, because the base decides this: add or fix the marker on the base branch (the plain file ${QUEUE_AWARE_FILE}, the full sha of the commit as it landed there), then run \`P merge\` again.`;
}

// ---- the queue's own settings ------------------------------------------------------------------------------------------------------

const numberOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// The merge_queue rule among the branch rules (gh.branchRules): what bounds how long an entry can take. None => null (no queue rule).
// An unknown number is null; queueWaitMs then falls back to its default rather than guessing a short wait.
export function queueRulesOf(rules) {
  const rule = Array.isArray(rules) ? rules.find((r) => r?.type === 'merge_queue') : undefined;
  if (!rule) return null;
  const p = rule.parameters ?? {};
  return {
    minWaitMinutes: numberOrNull(p.min_entries_to_merge_wait_minutes),
    timeoutMinutes: numberOrNull(p.check_response_timeout_minutes),
    maxBuild: numberOrNull(p.max_entries_to_build),
    mergeMethod: typeof p.merge_method === 'string' ? p.merge_method : null,
  };
}

const MINUTE = 60_000;
const DEFAULT_QUEUE_WAIT_MIN = 120;
export const MAX_QUEUE_WAIT_MIN = 360; // also watchQueue's hard ceiling for a queue that keeps moving past the budget

// The budget for one entry's own build before watchQueue reports "still queued": the fill wait, up to three check timeouts (a re-built
// group or two) and 30 minutes of slack, capped at 6 h. Unknown settings => 2 h. It is NOT a cap on the whole wait: an entry whose queue
// is still moving when the budget ends is watched on (up to MAX_QUEUE_WAIT_MIN), because it is waiting behind other entries.
export function queueWaitMs(q) {
  if (!q || q.minWaitMinutes === null || q.minWaitMinutes === undefined || q.timeoutMinutes === null || q.timeoutMinutes === undefined) return DEFAULT_QUEUE_WAIT_MIN * MINUTE;
  return Math.min(MAX_QUEUE_WAIT_MIN, q.minWaitMinutes + 3 * q.timeoutMinutes + 30) * MINUTE;
}

// ---- removal reasons (Phase 0 D4, GitHub's own strings) ---------------------------------------------------------------------------------

export const REASON_GROUP_CHECKS = 'failed_checks'; // the group's checks failed; seen twice in a row for the same head
export const REASON_MANUAL = 'manual'; // somebody dequeued it (the owner, or this pipeline's confirmed dequeue)
export const REASON_MERGED = 'merged'; // also emitted on EVERY successful merge: read as merged, never as a removal
// Only a group-check failure is retried on its own. Any other or unknown reason (a timeout was never observed) needs the owner.
export const REQUEUE_REASONS = Object.freeze(new Set([REASON_GROUP_CHECKS]));

// ---- the record ---------------------------------------------------------------------------------------------------------------------
// One JSON file per queued PR under the repo's common git dir, shared by every worktree of the clone. It is the pipeline's memory across
// restarts: how many attempts were spent, which entries existed, who owns a lifted needs-human hold. Callers hold the PR's merge lock
// while they change it, so a plain read-modify-write is enough; the write itself is atomic (a reader sees the old file or the whole new one).

const TERMINALS = new Set(['merged', 'removed', 'blocked', 'closed', 'head-moved']);
const HOLD_OWNERS = new Set(['session', 'pending', 'entry']);
export const ROUTES = new Set(['owner-go', 'gated']);

export class QueueRecordUnreadable extends Error {
  constructor(message) {
    super(message);
    this.name = 'QueueRecordUnreadable';
  }
}

export const queueRecordDir = (root) => join(gitCommonDir(root), 'pipeline', 'merge-queue');
export const queueRecordPath = (root, pr) => join(queueRecordDir(root), `pr-${Number(pr)}.json`);

const isoOf = (now) => new Date(now()).toISOString();

function checkRecord(rec, file) {
  const bad = (why) => new QueueRecordUnreadable(`${file}: ${why}`);
  if (rec === null || typeof rec !== 'object' || Array.isArray(rec)) throw bad('not a record');
  if (!Number.isInteger(rec.pr) || rec.pr <= 0) throw bad('no PR number');
  if (typeof rec.head !== 'string') throw bad('no head');
  if (!Number.isInteger(rec.attempts) || rec.attempts < 0) throw bad('attempts is not a count');
  if (!Array.isArray(rec.entryIds) || !Array.isArray(rec.removals)) throw bad('entryIds / removals are not lists');
  if (rec.pending !== null && (typeof rec.pending !== 'object' || typeof rec.pending?.head !== 'string')) throw bad('pending is malformed');
  if (rec.terminal !== null && !TERMINALS.has(rec.terminal)) throw bad(`unknown terminal ${JSON.stringify(rec.terminal)}`);
  if (rec.hold !== null && (typeof rec.hold !== 'object' || !HOLD_OWNERS.has(rec.hold?.owner))) throw bad('hold is malformed');
  return rec;
}

// null when there is no record; a malformed record throws (fail closed: a hold may hang on it).
export function readQueueRecord(root, pr) {
  const file = queueRecordPath(root, pr);
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw new QueueRecordUnreadable(`${file}: ${err?.code ?? err?.message}`);
  }
  let rec;
  try {
    rec = JSON.parse(text);
  } catch {
    throw new QueueRecordUnreadable(`${file}: not valid JSON`);
  }
  return checkRecord(rec, file);
}

function writeRecord(root, rec) {
  const file = queueRecordPath(root, rec.pr);
  mkdirSync(queueRecordDir(root), { recursive: true });
  const tmp = `${file}.${process.pid}-${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(rec, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(tmp, file);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw err;
  }
  return rec;
}

function mutate(root, pr, fn) {
  const rec = readQueueRecord(root, pr);
  if (rec === null) throw new QueueRecordUnreadable(`no merge-queue record for PR #${pr}`);
  return writeRecord(root, fn(rec) ?? rec);
}

// The records whose work is not over (terminal === null), read from the directory only: no GitHub call, so a sweep with nothing to do is
// free. With `filter` ({ repo, repoId, moves }) only the records that belong to that repository (recordIsFor). An unreadable file is
// skipped and reported to `onError`; one bad record must not stop the sweep from settling the others.
export function liveRecords(root, { repo, repoId, moves, onError } = {}) {
  let names;
  try {
    names = readdirSync(queueRecordDir(root));
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
  const out = [];
  for (const name of names) {
    const m = /^pr-([1-9][0-9]*)\.json$/.exec(name);
    if (!m) continue;
    let rec;
    try {
      rec = readQueueRecord(root, Number(m[1]));
    } catch (err) {
      if (typeof onError === 'function') onError(err);
      continue;
    }
    if (rec === null || rec.terminal !== null) continue;
    if (repo !== undefined && !recordIsFor(rec, { repo, repoId, moves })) continue;
    out.push(rec);
  }
  return out.sort((a, b) => a.pr - b.pr);
}

// Does `rec` belong to the repository `{ repo, repoId }` is now? The numeric repository id decides when both sides have one (a rename or
// transfer keeps it; a different repository that took the old name has another). Otherwise the owner's recorded repo moves (#221's
// sameRepo) may link the name written then to the name now. `moves` is read lazily, only when the ids cannot decide.
export function recordIsFor(rec, { repo, repoId = null, moves } = {}) {
  if (Number.isInteger(rec?.repoId) && Number.isInteger(repoId)) return rec.repoId === repoId;
  return sameRepo({ recorded: rec?.repo, recordedAt: rec?.createdAt, current: repo, moves: moves ?? readRepoMoves().moves });
}

// Starts a record for `head`, or returns the live one for that head. A different head, or a record that already ended, starts over
// (a fresh owner "merge" is a fresh budget). Nothing is queued yet: `attempts` stays 0 until beginAttempt.
// `route` ('owner-go' | 'gated') is the merge route that opened the record: the sweep re-checks a re-queue with that route's own recheck (#229).
// A record without one (written before this field) is read as owner-go by the sweep, which fails closed.
// `approval.ownerRequired`: the first enqueue stood on the owner's word (gated route: a resumed run, an unchecked run record, items for the owner); the sweep re-queues
// such a record only while that word is still on record (R1-F2). The field is only written when true; a record without it (written before, or for an enqueue that needed no word) keeps the sweep's earlier behaviour.
export function openRecord(root, pr, head, approval, { repo = null, repoId = null, now = Date.now, route = null } = {}) {
  const old = readQueueRecord(root, pr);
  if (old !== null && old.terminal === null && old.head === head) {
    // (a live record is kept, but an enqueue that stands on the owner's word upgrades it, and nothing lowers it: R2-F4)
    return approval?.ownerRequired === true && old.approval?.ownerRequired !== true ? writeRecord(root, { ...old, approval: { ...old.approval, ownerRequired: true } }) : old;
  }
  // This head's group-check removals (with their signatures) outlive the record that saw them (#1148): a new record for the SAME head carries them forward in
  // `failures`; any other head starts with none. A record written before the field reads as none.
  const failures = old !== null && old.head === head ? failureItems(old) : [];
  return writeRecord(root, {
    pr: Number(pr), repo, repoId, root, head,
    approval: { items: approval?.items ?? null, areas: approval?.areas ?? null, rulings: approval?.rulings ?? null, ...(approval?.ownerRequired === true ? { ownerRequired: true } : {}) },
    route: ROUTES.has(route) ? route : null, createdAt: isoOf(now), attempts: 0, pending: null, entryIds: [], removals: [], failures, hold: null, terminal: null, terminalAt: null,
  });
}

// How many `added` events GitHub's timeline of the PR already shows: the anchor reconcile uses to tell this attempt's events from older ones
// by timeline order, never by comparing this machine's clock with GitHub's (#227). null when the timeline cannot be read (or no `gh` was given).
function addedEventsSeen(gh, pr) {
  try {
    if (typeof gh?.queueEvents !== 'function') return null;
    const events = gh.queueEvents(pr);
    return Array.isArray(events) ? events.filter((e) => e?.type === 'added').length : null;
  } catch {
    return null;
  }
}

// Written BEFORE the enqueue mutation, so a crash between the mutation and the confirm still counts the attempt. With `opts.gh` the pending
// attempt carries `addedSeen` (the anchor above); without it (an unreadable timeline) reconcile falls back to the wall-clock reading.
export function beginAttempt(root, pr, head, approval, opts = {}) {
  const now = opts.now ?? Date.now;
  openRecord(root, pr, head, approval, opts);
  const addedSeen = addedEventsSeen(opts.gh, pr);
  return mutate(root, pr, (rec) => {
    rec.attempts += 1;
    rec.pending = { head, at: isoOf(now), ...(addedSeen === null ? {} : { addedSeen }) };
    if (rec.hold) rec.hold.owner = 'pending';
  });
}

// GitHub accepted the enqueue: the entry exists. From here only a terminal end may restore a lifted hold.
export function confirmAttempt(root, pr, entryId) {
  return mutate(root, pr, (rec) => {
    rec.pending = null;
    if (typeof entryId === 'string' && !rec.entryIds.includes(entryId)) rec.entryIds.push(entryId);
    if (rec.hold) rec.hold.owner = 'entry';
  });
}

// Records a removal once. The same removal read again (a restarted job, the sweep) is one removal: the key is its time + queue commit.
// A group-check removal also records HOW it failed (`signature`, failureSignature; null = unknown) when `gh` is given: read once, when the removal is
// first noted, so a later reader of the same removal never reads it again. `removal.signature` set by the caller is kept as is.
export function noteRemoval(root, pr, removal, { gh = null } = {}) {
  return mutate(root, pr, (rec) => {
    const entryId = removal.entryId ?? rec.entryIds[rec.entryIds.length - 1] ?? null;
    const item = { entryId, reason: removal.reason ?? null, beforeCommit: removal.beforeCommit ?? null, at: removal.at ?? null };
    if (rec.removals.some((r) => removalKey(r) === removalKey(item))) return;
    if (item.reason === REASON_GROUP_CHECKS) item.signature = typeof removal.signature === 'string' ? removal.signature : gh === null ? null : failureSignature(gh, item.beforeCommit);
    rec.removals.push(item);
  });
}

// The lifted needs-human hold, with the FULL binding the owner's approval names ({ id, login, at } + the Hold-block digest), so a later
// re-queue can prove the original approval covers it after the label is gone. null clears it. A new hold starts as `session`.
export function setHold(root, pr, hold) {
  return mutate(root, pr, (rec) => {
    rec.hold = hold === null ? null : { liftedAt: null, ...hold, owner: HOLD_OWNERS.has(hold.owner) ? hold.owner : 'session' };
  });
}

export function endRecord(root, pr, terminal, { now = Date.now } = {}) {
  if (!TERMINALS.has(terminal)) throw new TypeError(`unknown terminal ${JSON.stringify(terminal)}`);
  return mutate(root, pr, (rec) => {
    rec.terminal = terminal;
    rec.terminalAt = isoOf(now);
    rec.pending = null;
  });
}

// The PR head moved off a live record's head (H) to J while a live queue entry sits at J (#237). H's approval never covered J, so J is neither dequeued nor re-queued
// on H's authority; but it must not go untracked either. H's record is REPLACED, in one atomic write (so a crash leaves H's record or J's, never neither), by an orphan
// record for J with no approval, no hold (the label on the PR is the hold now: H's was put back first) and `adopted` set: the sweep keeps settling it, with the same
// stop conditions and confirmed dequeue as any entry, until J's departure is confirmed; mayRequeue never re-queues it. Same shape as recoverQueuedLift's record.
export function adoptHeadMoved(root, pr, { head, entryId, now = Date.now }) {
  const old = readQueueRecord(root, pr);
  if (old === null || old.terminal !== null) throw new QueueRecordUnreadable(`no live merge-queue record for PR #${pr}`);
  return writeRecord(root, {
    pr: Number(pr), repo: old.repo, repoId: old.repoId, root: old.root, head,
    approval: { items: null, areas: null, rulings: null },
    route: null, createdAt: isoOf(now), attempts: 1, pending: null, entryIds: typeof entryId === 'string' ? [entryId] : [], removals: [], hold: null, terminal: null, terminalAt: null,
    adopted: { from: old.head, at: isoOf(now) },
  });
}

// One removal's identity: the same removal read again (a restarted job, a re-read after a new record opened) has the same key.
const removalKey = (r) => (r.at ? `${r.at}|${r.beforeCommit}|${r.reason}` : `${r.entryId}|${r.beforeCommit}|${r.reason}`);

// Every group-check removal of this record's head: the ones carried from the earlier records of the head, then its own, each counted once by its key (a
// removal a new record notes again because GitHub still shows it as the last one is the SAME removal).
// A bare string in `failures` (the first form of the field: signatures only) is a carried failure with that signature and no removal key (`legacy`): it is never
// deduped against a removal, and it is kept as an item when the head's record is reopened.
function failureItems(rec) {
  const seen = new Set();
  return [...(Array.isArray(rec?.failures) ? rec.failures : []).map((f) => (typeof f === 'string' ? { reason: REASON_GROUP_CHECKS, signature: f, legacy: true } : f)), ...(rec?.removals ?? [])]
    .filter((r) => r !== null && typeof r === 'object' && r.reason === REASON_GROUP_CHECKS)
    .filter((r) => r.legacy === true || (!seen.has(removalKey(r)) && seen.add(removalKey(r))));
}
const failureHistory = (rec) => failureItems(rec).map((r) => r.signature ?? null);

// Did this head fail the same way twice (#1148)? Two group-check removals of it, across every record it has had, with one non-null signature: not a flake.
// A null (unknown) signature never matches anything, so an unreadable failure behaves as before.
export function repeatedFailure(rec) {
  const known = failureHistory(rec).filter((sig) => typeof sig === 'string');
  const repeated = known.find((sig, i) => known.indexOf(sig) !== i);
  return repeated === undefined ? null : repeated;
}

// What a refusal says about a head that failed the same way twice.
export const SAME_FAILURE_MESSAGE = 'it failed the same way twice, so this is not a flake and it is not re-queued: fix it, or catch up with the default branch first (a new head is queued afresh)';

// One automatic re-queue per head, and only after a CONFIRMED group-check failure: exactly one such removal on the record. The count
// is of removals, not attempts, so an enqueue that never landed (dropped by reconcile) spends nothing. Never after the same failure twice (#1148).
export function mayRequeue(rec, head, reason) {
  // (an adopted record, #237, is tracked for a head nobody approved: it is never re-queued)
  return rec != null && !rec.adopted && rec.head === head && REQUEUE_REASONS.has(reason) && rec.removals.filter((r) => r.reason === REASON_GROUP_CHECKS).length === 1 && repeatedFailure(rec) === null;
}

// ---- reconcile ---------------------------------------------------------------------------------------------------------------------

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FULL_SHA = /^[0-9a-f]{40}$/;
// Only for a pending attempt written before the `addedSeen` anchor existed (or one whose timeline could not be read when it began): its events
// are attributed by time, allowing for the clock difference with GitHub. Any newer attempt is attributed by timeline order alone (#227).
const LEGACY_CLOCK_SLACK_MS = 60_000;

// Where does GitHub say the PR is, compared with what the record expects?
//   merged / queued / removed / not-queued / head-moved / closed
// A removal counts only when it comes after the LAST `added` event, by timeline order (timestamps tie). A removal with reason `merged`
// (GitHub emits one on every successful merge) reads as merged. A `pending` attempt that GitHub shows as not queued never happened: it is
// dropped from the count (the enqueue failed, or died before it landed). Changes the record in that one case only.
export async function reconcile({ gh, root, pr, head, sleep = defaultSleep, pollMs = 2000, log = () => {} }) {
  const r = reconcileNow({ gh, root, pr, head, log });
  if (r.kind !== 'merged' || r.lookup === undefined) return r;
  return { kind: 'merged', mergeSha: await readMergeSha({ gh, pr, first: r.lookup.first, sleep, pollMs }) };
}

// Is the latest `added` event (index `lastAdded`, -1 = none) the pending attempt's enqueue? With the anchor: an `added` event came after the
// ones the timeline showed when the attempt began. Without it (back-compat): the event is not older than the attempt, within the legacy slack.
function attemptOwns(pending, events, lastAdded) {
  if (Number.isInteger(pending.addedSeen)) return events.filter((e) => e.type === 'added').length > pending.addedSeen;
  return Date.parse(events[lastAdded]?.at) >= Date.parse(pending.at) - LEGACY_CLOCK_SLACK_MS;
}

// reconcile's decision without any waiting, so a signal handler (which cannot await) can use it too. A merged answer whose merge commit
// is not known yet carries `lookup` (what reconcile then reads again); all else is final.
export function reconcileNow({ gh, root, pr, head, log = () => {} }) {
  const state = gh.queueState(pr);
  if (state.state === 'MERGED') return { kind: 'merged', lookup: { first: state.mergeSha } };
  if (state.state === 'CLOSED') return { kind: 'closed' };
  const rec = root === undefined ? null : readQueueRecord(root, pr);
  if (state.head !== head) {
    // A live entry at the head the record tracks is still queued, whichever commit this worktree is at now: ending the record would put the hold
    // back over a live entry. Only a PR that is not queued (or is queued at some other head) has moved.
    if (state.entry && rec !== null && rec.terminal === null && rec.head === state.head) return { kind: 'queued', entry: state.entry };
    return { kind: 'head-moved', head: state.head };
  }
  if (state.entry) return { kind: 'queued', entry: state.entry };
  const events = gh.queueEvents(pr);
  const lastAdded = events.map((e) => e.type).lastIndexOf('added');
  const after = lastAdded === -1 ? [] : events.slice(lastAdded + 1);
  const mergedAt = after.find((e) => e.type === 'merged' || (e.type === 'removed' && e.reason === REASON_MERGED));
  const ours = rec?.pending ? attemptOwns(rec.pending, events, lastAdded) : true;
  if (mergedAt && ours) {
    return mergedAt.beforeCommit && FULL_SHA.test(mergedAt.beforeCommit) ? { kind: 'merged', mergeSha: mergedAt.beforeCommit } : { kind: 'merged', lookup: { first: null } };
  }
  const removal = [...after].reverse().find((e) => e.type === 'removed');
  if (removal && ours) {
    return { kind: 'removed', removal: { entryId: rec?.entryIds[rec.entryIds.length - 1] ?? null, reason: removal.reason, beforeCommit: removal.beforeCommit, actor: removal.actor, at: removal.at } };
  }
  if (rec?.pending) {
    mutate(root, pr, (r) => {
      r.attempts = Math.max(0, r.attempts - 1);
      r.pending = null;
      if (r.hold?.owner === 'pending') r.hold.owner = 'session'; // no enqueue is in flight any more
    });
    log(`PR #${pr}: the enqueue at ${head.slice(0, 8)} never reached GitHub's queue; the attempt is not counted`);
  }
  return { kind: 'not-queued' };
}

// ---- watchQueue --------------------------------------------------------------------------------------------------------------------

export const HEARTBEAT_MS = 240_000; // one progress line this often while queued (the polls stay pollMs apart; the checks are read once per beat)
export const STALL_MS = 30 * 60_000; // one warning per this long while nothing about the entry changes
const CONFIRM_TRIES = 6; // after a dequeue: look this many times (pollMs apart, at most 5 s) for the entry to be gone

// Watches one queued entry until it ends or `budgetMs` runs out. Each poll = reconcile + `blockers(view)`; the default blockers is
// waitBlockers(gh, { base: null }) — today's stop conditions (needs-human / pipeline-blocked / awaiting-review labels, open pause or
// rollback issues). NEVER exemptHold: once the entry exists the lifted label is off, so a needs-human on the PR now is a NEW hold.
// A blocker => gh.dequeue, then confirm the entry left (a merge in that race is reported as merged, with a warning). A poll that throws
// is simply retried on the next tick. Running out of budget is `still-queued` and touches nothing: no dequeue, no hold restore, UNLESS the queue is still moving
// (#1154): the entry is visible and its picture changed within stallMs (state / position / group commit per poll, the check summary per beat; an unreadable check read is not a change), so the watch goes on, until the
// picture is stalled for stallMs or MAX_QUEUE_WAIT_MIN have passed since the start; then `still-queued`, with the reason in the log line.
// Ends the record only where nothing else is owed: merged, or blocked when no lifted label is left to restore. A removal is noted on the
// record (once); what to do about it (re-queue, restore) stays with the caller.
// The head compared with GitHub's is the LIVE record's head when there is one, else `head` (#230): a watch resumed from a worktree at another commit
// than the one queued still sees the entry's removal or its confirmed dequeue and notes it on the record, instead of ending as `head-moved`. Nothing
// is ever re-queued from the other head: mayRequeue compares the record's head with the caller's.
export async function watchQueue({ gh, root, pr, head, budgetMs, pollMs = 90_000, heartbeatMs = HEARTBEAT_MS, stallMs = STALL_MS, blockers = null, now = Date.now, sleep = defaultSleep, log = () => {} }) {
  const check = blockers ?? waitBlockers(gh, { base: null });
  const startedAt = now();
  const deadline = startedAt + budgetMs;
  let entry = null;
  let lastBeat = startedAt;
  let signature = null; // what the last beat saw; the stall clock runs while it stays the same
  let stallFrom = startedAt;
  let lastChange = null; // when the entry's picture last CHANGED (never reset by a stall warning); null until a change is seen
  let pollSig = null; // state | position | group commit as of the last poll: a change is seen on every poll, not only on a beat
  let checkSig = null; // the group commit's check signature as of the last beat
  let goodChecks = null; // the last check signature that was read, with its group commit: a failed read keeps it (a blip is not a change)
  let stopReason = null; // why the watch ran on past the budget and then stopped (log only)
  const ceiling = startedAt + MAX_QUEUE_WAIT_MIN * 60_000;
  const watched = () => {
    const rec = root === undefined ? null : readQueueRecord(root, pr);
    return rec !== null && rec.terminal === null ? rec.head : head;
  };
  let position = null;
  let seen = false; // an entry was seen at least once
  let pollFailed = false; // the latest poll threw, so `entry` is the last known state
  for (;;) {
    let outcome = null;
    pollFailed = false;
    try {
      outcome = await pollOnce();
    } catch (err) {
      pollFailed = true;
      log(`PR #${pr}: queue poll failed, retrying (${String(err?.message ?? err).split('\n')[0]})`);
    }
    if (outcome) return finish(outcome);
    heartbeat();
    let left = deadline - now();
    if (left <= 0) {
      // the budget fits the entry's own build, not a wait behind others: go on while the queue moves, up to the ceiling (#1154)
      const moved = entry !== null && lastChange !== null && now() - lastChange < stallMs;
      left = ceiling - now();
      if (!moved || left <= 0) {
        if (lastChange !== null) stopReason = moved ? `the ${MAX_QUEUE_WAIT_MIN / 60} h ceiling` : entry === null ? 'the entry is not visible in the merge queue' : `the queue showed no change for ${minutesSince(lastChange)} min`;
        return finish({ state: 'still-queued', position });
      }
    }
    await sleep(Math.min(pollMs, left));
  }

  function minutesSince(t) {
    return Math.max(0, Math.floor((now() - t) / 60_000));
  }

  // Every heartbeatMs of elapsed time: one line saying where the entry is and what its merge-group commit's checks say (read here and only here: once per
  // beat, never per poll). While the same picture holds for stallMs, one extra warning per window. A failed read says so and the wait goes on.
  function heartbeat() {
    if (!seen || now() - lastBeat < heartbeatMs) return;
    lastBeat = now();
    if (entry === null) { // it was queued once, but GitHub no longer shows an entry: say so rather than repeat the old position
      log(`PR #${pr} not visible in the merge queue${pollFailed ? ' (the latest poll failed)' : ''}`);
      return;
    }
    try {
      const since = Date.parse(entry.enqueuedAt);
      const mins = minutesSince(Number.isNaN(since) ? startedAt : since);
      let summary = { text: 'group not built yet', signature: '' };
      if (entry.headCommit) {
        let read;
        let readFailed = false;
        try {
          read = checkSummary(gh, entry.headCommit);
          goodChecks = { commit: entry.headCommit, signature: read.signature };
        } catch {
          read = { text: 'checks unreadable', signature: goodChecks?.commit === entry.headCommit ? goodChecks.signature : 'unreadable' };
          readFailed = true;
        }
        summary = { text: `group commit ${entry.headCommit.slice(0, 12)}: ${read.text}`, signature: read.signature };
      }
      if (checkSig !== null && summary.signature !== checkSig) lastChange = now(); // (state, position and group commit are compared per poll)
      checkSig = summary.signature;
      log(`PR #${pr} queued ${mins} min: ${entry.state}, position ${entry.position}, ${summary.text}${pollFailed ? ' (last known state: the latest poll failed)' : ''}`);
      const sig = [entry.state, entry.position, entry.headCommit ?? '', summary.signature].join('|');
      if (sig !== signature) {
        signature = sig;
        stallFrom = now();
      } else if (now() - stallFrom >= stallMs) {
        stallFrom = now();
        log(`PR #${pr}: the queue has not moved in ${Math.round(stallMs / 60_000)} min — ${summary.text}`);
      }
    } catch (err) {
      log(`PR #${pr}: queue progress could not be summarised (${String(err?.message ?? err).split('\n')[0]})`);
    }
  }

  // -> null (keep watching) or a result for finish()
  async function pollOnce() {
    const r = await reconcile({ gh, root, pr, head: watched(), sleep, pollMs: Math.min(pollMs, 2000), log });
    if (r.kind === 'merged') return { state: 'merged', mergeSha: r.mergeSha };
    if (r.kind === 'closed') return { state: 'closed' };
    if (r.kind === 'head-moved') return { state: 'head-moved' };
    if (r.kind === 'removed') return { state: 'removed', removal: r.removal };
    if (r.kind === 'not-queued') { // not visible (yet): keep looking until the budget ends
      entry = null;
      position = null;
      return null;
    }
    position = r.entry.position;
    entry = r.entry;
    seen = true;
    const sig = [entry.state, entry.position, entry.headCommit ?? ''].join('|');
    if (pollSig !== null && sig !== pollSig) lastChange = now(); // the first look is the baseline, not a change
    pollSig = sig;
    const view = gh.prView(pr, ['state', 'labels', ...(check.fields ?? [])]);
    const problems = await check(view);
    if (problems.length === 0) return null;
    return dequeueAndConfirm(problems, view);
  }

  async function dequeueAndConfirm(problems, view) {
    try {
      gh.dequeue(pr);
    } catch (err) {
      log(`PR #${pr}: dequeue failed (${String(err?.message ?? err).split('\n')[0]}); checking whether it left anyway`);
    }
    for (let i = 0; i < CONFIRM_TRIES; i += 1) {
      let r;
      try {
        r = await reconcile({ gh, root, pr, head: watched(), sleep, pollMs: Math.min(pollMs, 2000), log });
      } catch {
        r = { kind: 'queued' }; // cannot tell: treat as still there and look again
      }
      if (r.kind === 'merged') return { state: 'merged', mergeSha: r.mergeSha, warning: 'the PR merged while it was being dequeued for a stop condition' };
      if (r.kind === 'closed') return { state: 'closed' };
      if (r.kind === 'head-moved') return { state: 'head-moved' };
      if (r.kind !== 'queued') return { state: 'blocked', problems, dequeued: true, view };
      await sleep(Math.min(pollMs, 5000));
    }
    return { state: 'blocked', problems, dequeued: false, view };
  }

  function finish(out) {
    const rec = root === undefined ? null : readQueueRecord(root, pr);
    if (out.state === 'merged') {
      if (rec) endRecord(root, pr, 'merged');
      log(`PR #${pr} merged as ${String(out.mergeSha ?? 'an unreported commit').slice(0, 12)}`);
      return out;
    }
    if (out.state === 'removed') {
      if (rec && rec.head === watched()) noteRemoval(root, pr, out.removal, { gh }); // (an ended record of ANOTHER head is not this entry's: its history stays its own)
      log(`PR #${pr} was removed from the merge queue (reason ${out.removal?.reason ?? 'unknown'})`);
      return out;
    }
    if (out.state === 'closed') log(`PR #${pr} was closed`);
    if (out.state === 'head-moved') log(`PR #${pr}: the head moved, so the queued commit is no longer the PR's`);
    if (out.state === 'still-queued') log(`PR #${pr} still queued after ${minutesSince(startedAt)} min${stopReason === null ? '' : ` (stopped waiting: ${stopReason})`} — re-run P merge to keep watching`);
    if (out.state === 'blocked') {
      log(`PR #${pr} blocked (${(out.problems ?? []).join('; ')})${out.dequeued === true ? ', dequeued' : ', still queued: the dequeue is not confirmed'}`);
      const { view, ...result } = out;
      // The record ends here only when the dequeue is CONFIRMED (else the entry may be live and the sweep must find the record again) and no lifted
      // needs-human label is owed back: none was lifted, or it is on the PR again (a new hold).
      const labelOn = labelNames(view?.labels).some((n) => n.toLowerCase() === 'needs-human');
      if (out.dequeued === true && rec && rec.terminal === null && (rec.hold === null || labelOn)) endRecord(root, pr, 'blocked');
      return result;
    }
    return out;
  }
}

// ---- the needs-human hold the entry owns ---------------------------------------------------------------------------------------------
// In queue mode the owner's "merge" lifts a needs-human hold and the QUEUE ENTRY (through the record), not the `P merge` process, owns it from
// the confirmed enqueue on: it stays lifted while the PR waits, and goes back once, at an unmerged terminal end. settleRecord is the ONE function
// that decides this, for the next `P merge` (recoverOrphanedLift), `P queue-sweep` and `P final-gate`'s best-effort sweep.

const msgOf = (err) => String(err?.message ?? err).split('\n')[0].slice(0, 200);
const FAILING_CONCLUSIONS = ['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure', 'stale'];

const GITHUB_ACTIONS_APP_ID = 15368;

// The failed step of a failed GitHub Actions check run (its id is the Actions job id): the first step with a failing conclusion. null when the run is not
// an Actions job (no step to read); THROWS when the steps cannot be read or none of them failed (the caller decides what an unknown step means).
function failedStepOf(gh, run) {
  if (run?.app?.id !== GITHUB_ACTIONS_APP_ID) return null;
  if (!Number.isInteger(run.id) || typeof gh.jobStepsOf !== 'function') throw new Error(`the steps of ${run.name} cannot be read`);
  const step = gh.jobStepsOf(run.id).find((st) => FAILING_CONCLUSIONS.includes(st?.conclusion));
  if (!step) throw new Error(`no failed step in ${run.name}`);
  return step.name;
}

// What failed on the queue commit a removal ended: failed check runs and failed commit statuses (a status context counts once, newest first).
// A failed Actions job names its failed step too: `Queue gate: failure (step: Run pgTAP)` (left off when the job's steps cannot be read).
export function failingChecksOn(gh, sha) {
  if (typeof sha !== 'string' || sha === '') return [];
  const out = [];
  try {
    for (const c of gh.checkRunsOf(sha)) {
      if (!FAILING_CONCLUSIONS.includes(c?.conclusion)) continue;
      let step = null;
      try { step = failedStepOf(gh, c); } catch { /* no step to name */ }
      out.push(`${c.name}: ${c.conclusion}${step === null ? '' : ` (step: ${step})`}`);
    }
    const seen = new Set();
    for (const s of gh.statusesOf(sha)) {
      if (seen.has(s?.context)) continue;
      seen.add(s?.context);
      if (['failure', 'error'].includes(s?.state)) out.push(`${s.context}: ${s.state}`);
    }
  } catch (err) {
    out.push(`could not read the checks of ${sha.slice(0, 12)} (${msgOf(err)})`);
  }
  return [...new Set(out)];
}

// How a group-check removal failed, canonical: the failed check names, each failed Actions job with its failed step, each failed status by context,
// sorted and joined. null (unknown) when anything cannot be read or nothing is seen failing: a null signature never matches another (repeatedFailure).
export function failureSignature(gh, sha) {
  if (typeof sha !== 'string' || sha === '') return null;
  try {
    const parts = [];
    for (const c of gh.checkRunsOf(sha)) {
      if (!FAILING_CONCLUSIONS.includes(c?.conclusion)) continue;
      const step = failedStepOf(gh, c);
      parts.push(step === null ? String(c.name) : `${c.name} :: ${step}`);
    }
    const seen = new Set(); // (the status list is every status ever posted, newest first: only the newest of a context stands, as in failingChecksOn)
    for (const s of gh.statusesOf(sha)) {
      if (seen.has(s?.context)) continue;
      seen.add(s?.context);
      if (['failure', 'error'].includes(s?.state)) parts.push(String(s.context));
    }
    return parts.length === 0 ? null : [...new Set(parts)].sort().join(' ; ');
  } catch {
    return null;
  }
}

// Where the checks of a queue (merge-group) commit stand, for the progress lines: check runs and commit statuses (the queue posts Test integrity /
// Hard-stop scan / Cross-model review as statuses), the latest of each name. -> { text, signature }; throws when the checks cannot be read (the caller says so).
export function checkSummary(gh, sha) {
  const latest = new Map(); // name -> 'passed' | 'pending' | 'failed'
  const runs = new Map();
  for (const c of gh.checkRunsOf(sha)) {
    const prev = runs.get(c?.name);
    if (prev === undefined || Number(c?.id) > Number(prev.id)) runs.set(c?.name, c);
  }
  for (const [name, c] of runs) {
    if (c.conclusion === null || c.conclusion === undefined) latest.set(name, 'pending'); // (no conclusion yet: queued or running)
    else if (FAILING_CONCLUSIONS.includes(c.conclusion)) latest.set(name, 'failed');
    else latest.set(name, 'passed');
  }
  const seen = new Set();
  for (const s of gh.statusesOf(sha)) { // newest first
    if (seen.has(s?.context)) continue;
    seen.add(s?.context);
    const state = ['failure', 'error'].includes(s.state) ? 'failed' : s.state === 'success' ? 'passed' : 'pending';
    // a check run and a status of one name are separate results (failingChecksOn reports both): on a collision the worse one stands
    const worse = (a, b) => ['failed', 'pending', 'passed'].find((v) => v === a || v === b);
    latest.set(s.context, latest.has(s.context) ? worse(latest.get(s.context), state) : state);
  }
  const names = (want) => [...latest].filter(([, v]) => v === want).map(([k]) => k).sort();
  const [passed, pending, failed] = [names('passed'), names('pending'), names('failed')];
  const list = (a) => (a.length > 8 ? `${a.slice(0, 8).join(', ')} +${a.length - 8} more` : a.join(', '));
  const detail = [pending.length > 0 ? `pending: ${list(pending)}` : null, failed.length > 0 ? `failed: ${list(failed)}` : null].filter(Boolean).join('; ');
  return {
    text: `checks ${passed.length} passed / ${pending.length} pending / ${failed.length} failed${detail ? ` (${detail})` : ''}`,
    signature: [...latest].map(([k, v]) => `${k}=${v}`).sort().join(','),
  };
}

// The hold as a later re-queue must present it to the owner-go approval check ({ id, login, at }); null when the record owns none.
export const recordedHold = (rec) => (rec?.hold ? { id: rec.hold.id, login: rec.hold.login, at: rec.hold.at } : null);

// A record with nothing in it (no attempt, no entry, no hold) is dropped: there is nothing left to settle and a leftover "ended" one would
// make the next plain `P merge` of the same head ask for a fresh owner word (Fable F10).
export function removeRecord(root, pr) {
  rmSync(queueRecordPath(root, pr), { force: true });
}

// Puts needs-human back, once. -> { status: 'restored' | 'already-on' | 'merged' | 'failed', why? }. A label that is ON already is a NEW hold
// (the owner's lifted one is gone for good) and is left alone; a merged PR gets nothing.
export function restoreHoldLabel({ gh, pr }) {
  let view = null;
  try {
    view = gh.prView(pr, ['state', 'labels']);
  } catch { /* unreadable: try the add; it is idempotent on GitHub's side */ }
  if (view?.state === 'MERGED') return { status: 'merged' };
  if (view && validLabels(view.labels) && labelNames(view.labels).some((n) => n.toLowerCase() === HOLD_LABEL)) return { status: 'already-on' };
  try {
    gh.addLabels(pr, [HOLD_LABEL]);
    return { status: 'restored' };
  } catch (err) {
    return { status: 'failed', why: msgOf(err) };
  }
}

// Decides what happens to ONE live record, now. Under the PR's merge lock (callers take it). One reconcile with GitHub, then:
//   merged       -> record ends merged; the lifted label stays off.
//   queued       -> the entry is adopted (pending / session -> entry); a live stop condition (needs-human, pipeline-blocked, pause / rollback
//                   issue) dequeues with a confirmed look (watchQueue); otherwise nothing changes.
//   removed      -> noted once. A group-check removal with a re-queue left: no `requeue` given => { outcome: 'requeue-due' } and NOTHING changes
//                   (the hold stays lifted); `requeue` given => it runs (the caller's recheck + enqueue) and { outcome: 'requeued' } when it took.
//                   Anything else is terminal: the owned hold goes back and the record ends.
//   closed / head-moved / an attempt that never reached GitHub -> terminal as well.
//   unreadable   -> { outcome: 'unsettled' }: nothing restored, nothing ended (fail closed).
// Options: `requeue({ rec, removal })` -> { ok: true } | { ok: false, kind?: 'blocked', reasons } (4b: only from a live worktree; final-gate never passes it);
// `notify(text)` is called once per terminal outcome; `blockers` is the stop-condition check (default: today's waitBlockers).
// Returns { outcome, rec, ... }: outcome is one of none | idle | merged | queued | requeue-due | requeued | ended | restore-failed | unsettled.
export async function settleRecord({ gh, root, pr, now = Date.now, sleep = defaultSleep, pollMs = 2000, log = () => {}, requeue = null, notify = null, blockers = null, restore = restoreHoldLabel }) {
  let rec = readQueueRecord(root, pr);
  if (rec === null || rec.terminal !== null) return { outcome: 'none', rec };
  const say = (text) => {
    try { notify?.(text); } catch { /* a notification failure must not undo a settled record */ }
  };

  // An unmerged end: the owned hold goes back (not when a label is on already = a new hold), then the record ends. A restore that fails
  // keeps the record open, so the next settle tries again.
  // `adopt` ({ head, entryId }, #237): instead of ending, the record is replaced by the orphan record for the live entry at the new head (adoptHeadMoved).
  const finish = (kind, message, extra = {}, adopt = null) => {
    const cur = readQueueRecord(root, pr);
    let hold = 'none';
    if (cur.terminal === null && cur.hold !== null) {
      const res = restore({ gh, pr });
      if (res.status === 'failed') return { outcome: 'restore-failed', terminal: kind, why: res.why, rec: cur, ...extra };
      if (res.status === 'merged') {
        endRecord(root, pr, 'merged', { now });
        return { outcome: 'merged', mergeSha: null, rec: readQueueRecord(root, pr) };
      }
      hold = res.status;
    }
    if (cur.terminal === null) {
      if (adopt) adoptHeadMoved(root, pr, { ...adopt, now });
      else endRecord(root, pr, kind, { now });
    }
    const text = `PR #${pr} ${message}${hold === 'restored' ? `; needs-human is back on it (${RESTORE_NOTE})` : ''}`;
    say(text);
    return { outcome: 'ended', terminal: kind, hold, message: text, rec: readQueueRecord(root, pr), ...extra };
  };
  const mergedOut = (mergeSha, warning) => {
    endRecord(root, pr, 'merged', { now });
    say(`PR #${pr} merged through the merge queue`);
    return { outcome: 'merged', mergeSha: mergeSha ?? null, ...(warning ? { warning } : {}), rec: readQueueRecord(root, pr) };
  };

  const gone = async (removal) => {
    rec = readQueueRecord(root, pr);
    const last = removal ?? rec.removals[rec.removals.length - 1] ?? null;
    if (last !== null) {
      const failing = failingChecksOn(gh, last.beforeCommit);
      const what = `was removed from the merge queue (reason ${last.reason ?? 'unknown'})${failing.length > 0 ? `; failing: ${failing.join(', ')}` : ''}`;
      if (mayRequeue(rec, rec.head, last.reason)) {
        if (typeof requeue !== 'function') return { outcome: 'requeue-due', removal: last, rec };
        const out = await requeue({ rec, removal: last });
        if (out?.ok) return { outcome: 'requeued', removal: last, rec: readQueueRecord(root, pr) };
        // The enqueue went out but GitHub could not be read to confirm it: the entry may be live, so nothing is restored or ended.
        if (out?.unsettled) return { outcome: 'unsettled', removal: last, rec: readQueueRecord(root, pr), why: (out.reasons ?? ['the re-queue could not be confirmed']).join('; ') };
        return finish(out?.kind === 'blocked' ? 'blocked' : 'removed', `${what} once and was not re-queued: ${(out?.reasons ?? ['the re-queue was not allowed']).join('; ')}`, { removal: last, failing });
      }
      return finish('removed', `${what}${rec.removals.length > 1 ? ' after one automatic re-queue' : ''}${repeatedFailure(rec) !== null && last.reason === REASON_GROUP_CHECKS ? `; ${SAME_FAILURE_MESSAGE}` : ''}`, { removal: last, failing });
    }
    if (rec.attempts === 0 && rec.entryIds.length === 0) {
      if (rec.hold !== null) return finish('removed', 'never reached the merge queue');
      removeRecord(root, pr);
      return { outcome: 'idle', rec: null };
    }
    return { outcome: 'unsettled', rec, why: 'GitHub shows no queue entry and no removal for an attempt the record counts' };
  };

  // The PR head moved off the record's. A live entry at the new head is tracked from here on (never dequeued or re-queued on this record's approval): see adoptHeadMoved.
  // GitHub is asked once more for it (reconcile's answer names only the new head); an unreadable answer leaves the record live (ending it could lose the entry).
  const movedOff = () => {
    const base = `head moved off the approved ${rec.head.slice(0, 12)}`;
    let now1;
    try {
      now1 = gh.queueState(pr);
    } catch (err) {
      return { outcome: 'unsettled', rec: readQueueRecord(root, pr), why: `${base}, but the merge queue could not be read to see whether an entry sits at the new head (${msgOf(err)})` };
    }
    if (now1.state !== 'OPEN' || !now1.entry || typeof now1.head !== 'string' || now1.head === rec.head) return finish('head-moved', base);
    const adopt = { head: now1.head, entryId: now1.entry.id ?? null };
    return finish('head-moved', `${base} and the PR is in the merge queue at ${now1.head.slice(0, 12)}, which nobody approved: it is not dequeued or merged on the old approval, and \`queue-sweep\` keeps tracking that entry`, { adopted: adopt }, adopt);
  };

  const fromWatch = async (w) => {
    if (w.state === 'merged') return mergedOut(w.mergeSha, w.warning);
    if (w.state === 'closed') return finish('closed', 'was closed without merging');
    if (w.state === 'head-moved') return movedOff();
    if (w.state === 'removed') return gone(w.removal);
    if (w.state === 'blocked') {
      if (w.dequeued === false) return { outcome: 'unsettled', rec: readQueueRecord(root, pr), why: `a stop condition appeared (${(w.problems ?? []).join('; ')}) but the dequeue is not confirmed` };
      return finish('blocked', `was dequeued: ${(w.problems ?? []).join('; ')}`, { problems: w.problems ?? [] });
    }
    return { outcome: 'queued', rec: readQueueRecord(root, pr), position: w.position ?? null };
  };

  let r;
  try {
    r = await reconcile({ gh, root, pr, head: rec.head, sleep, pollMs, log });
  } catch (err) {
    return { outcome: 'unsettled', rec, why: `could not read the merge queue (${msgOf(err)})` };
  }
  rec = readQueueRecord(root, pr);
  switch (r.kind) {
    case 'merged': return mergedOut(r.mergeSha, r.mergeSha ? undefined : 'GitHub did not report the merge commit');
    case 'closed': return finish('closed', 'was closed without merging');
    case 'head-moved': return movedOff();
    case 'removed':
      noteRemoval(root, pr, r.removal, { gh });
      return gone(r.removal);
    case 'not-queued': return gone(null);
    default: break;
  }
  // queued: adopt the entry, then look at the stop conditions.
  if (rec.pending !== null || rec.hold?.owner === 'session' || rec.hold?.owner === 'pending' || !rec.entryIds.includes(r.entry.id)) confirmAttempt(root, pr, r.entry.id);
  const check = blockers ?? waitBlockers(gh, { base: null });
  let problems;
  try {
    problems = await check(gh.prView(pr, ['state', 'labels', ...(check.fields ?? [])]));
  } catch (err) {
    return { outcome: 'queued', rec: readQueueRecord(root, pr), position: r.entry.position ?? null, note: `the stop conditions could not be read (${msgOf(err)})` };
  }
  if (problems.length === 0) return { outcome: 'queued', rec: readQueueRecord(root, pr), position: r.entry.position ?? null };
  return fromWatch(await watchQueue({ gh, root, pr, head: rec.head, budgetMs: 0, pollMs, blockers: check, now, sleep, log }));
}

// A signal reached `P merge` while a lifted hold is on the record: may this process put the label back? Synchronous (a signal handler cannot
// wait). -> { restore: boolean, done?: () => void }. No record or hold, or `session` (no enqueue started): yes, as today. `entry`: no, the
// entry owns it. `pending` (the enqueue may or may not have landed): ONE bounded look (<= budgetMs): queued at the head => owner 'entry', no
// restore; confirmed not queued => restore (`done` then drops the unused hold); unreadable, out of time, or any other answer => nothing is
// restored and the record stays as it is, for the next `P merge` / the sweep.
export function holdOnSignal({ gh, root, pr, budgetMs = 10_000, retryMs = 1500, now = Date.now, sleepSync = defaultSleepSync }) {
  let rec;
  try {
    rec = readQueueRecord(root, pr);
  } catch {
    return { restore: false };
  }
  const dropHold = () => { try { clearSessionHold(root, pr); } catch { /* the sweep ends an idle record */ } };
  if (rec === null || rec.terminal !== null || rec.hold === null) return { restore: true };
  if (rec.hold.owner === 'session') return { restore: true, done: dropHold };
  if (rec.hold.owner === 'entry') return { restore: false };
  const deadline = now() + budgetMs;
  for (;;) {
    try {
      const r = reconcileNow({ gh, root, pr, head: rec.pending?.head ?? rec.head });
      if (r.kind === 'queued') {
        confirmAttempt(root, pr, r.entry.id);
        return { restore: false };
      }
      if (r.kind === 'not-queued') {
        const cur = readQueueRecord(root, pr);
        // reconcileNow dropped the pending attempt (nothing was queued). A record that still shows an attempt had an older entry: leave it to the sweep.
        return cur.attempts === 0 && cur.entryIds.length === 0 ? { restore: true, done: dropHold } : { restore: false };
      }
      return { restore: false }; // merged / removed / closed / head moved: the sweep settles it
    } catch { /* unreadable: look again while there is time */ }
    if (deadline - now() <= retryMs) return { restore: false };
    sleepSync(retryMs);
  }
}

function defaultSleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// The process put a lifted hold back itself, so the record no longer carries it (only a `session` hold: an `entry` / `pending` one is the record's).
export function clearSessionHold(root, pr) {
  const rec = readQueueRecord(root, pr);
  if (rec !== null && rec.terminal === null && rec.hold !== null && rec.hold.owner === 'session') setHold(root, pr, null);
}

// Does the record (not a running process) own a lifted hold right now? True for an `entry` or `pending` owner; `session` (no enqueue
// started) is the process's own to restore.
export function recordOwnsHold(root, pr) {
  const rec = readQueueRecord(root, pr);
  return rec !== null && rec.terminal === null && rec.hold !== null && rec.hold.owner !== 'session';
}

// ---- no record (Fable F3) ---------------------------------------------------------------------------------------------------------
// `recoverOrphanedLift` found a lift comment, the label gone and the PR open. In queue mode the answer comes from GitHub BEFORE anything is
// disabled or restored: -> { action: 'proceed' | 'refuse' | 'today', ... }.
//   proceed : this clone's record owns it and the run may go on (watch it, re-queue it, or report the merge).
//   refuse  : { error, reasons, extra } (an unmerged end whose hold is back, a restore that failed, an entry elsewhere, a queue that cannot be read).
//   today   : nothing is queued: the caller's own recovery (disarm auto-merge, put the label back) applies.
// A live entry at the lift comment's head with no usable record here (another clone, machine, or a pruned dir): a record is written from the
// comment (owner 'entry'), nothing is restored, auto-merge is never disabled, and the run is refused `queued-elsewhere` (the sweep owns it now).
export async function recoverQueuedLift({ gh, root, pr, orphan, lift, now = Date.now, sleep = defaultSleep, pollMs = 2000, log = () => {}, notify = null }) {
  const unreadable = (what, err) => ({ action: 'refuse', error: 'hold-recovery', reasons: [`#${pr}: ${what} (${msgOf(err)}): nothing was changed, and auto-merge was not touched`], extra: { queue: true, queued: null } });
  let rec;
  try {
    rec = readQueueRecord(root, pr);
  } catch (err) {
    return unreadable('the merge-queue record could not be read', err);
  }
  if (rec !== null && rec.terminal === null && rec.hold !== null) {
    let out;
    try {
      out = await settleRecord({ gh, root, pr, now, sleep, pollMs, log, notify });
    } catch (err) {
      return unreadable('the merge-queue record could not be settled', err);
    }
    switch (out.outcome) {
      case 'merged': case 'queued': case 'requeue-due': case 'requeued': return { action: 'proceed' };
      case 'ended':
        return { action: 'refuse', error: 'hold-recovery', reasons: [`#${pr}: an earlier \`P merge --owner-go\` lifted needs-human hold ${orphan.hold} and queued the PR; ${out.message}. Nothing was merged`], extra: { queue: true, queued: false, holdRestored: out.hold === 'restored', ...(out.hold === 'restored' ? { holdRestoredNote: RESTORE_NOTE } : {}) } };
      case 'restore-failed':
        return { action: 'refuse', error: 'hold-restore', reasons: [`COULD NOT put needs-human back on PR #${pr} (${out.why}): an earlier --owner-go run lifted hold ${orphan.hold} and the PR left the merge queue unmerged. Add the label by hand; nothing was merged`], extra: { queue: true, holdRestored: false, holdRestoreFailed: true } };
      default: return unreadable('the merge queue state could not be settled', out.why ?? out.outcome);
    }
  }
  const head = lift?.head;
  if (typeof head !== 'string' || !FULL_SHA.test(head)) return unreadable('the lift comment names no head, so the merge queue cannot be checked', 'no head');
  let r;
  try {
    r = await reconcile({ gh, root, pr, head, sleep, pollMs, log });
  } catch (err) {
    return unreadable('the merge queue state could not be read', err);
  }
  if (r.kind === 'merged') return { action: 'proceed' };
  if (r.kind !== 'queued') return { action: 'today' };
  try {
    const repo = gh.repo().slug;
    const repoId = typeof gh.repoId === 'function' ? gh.repoId() : null;
    openRecord(root, pr, head, { items: lift.items ?? null, areas: null, rulings: null }, { repo, repoId, now, route: 'owner-go' });
    setHold(root, pr, { id: orphan.hold, login: lift.login ?? null, at: lift.at ?? null, holdBlock: lift.login && lift.at ? holdDigest({ id: orphan.hold, login: lift.login, at: lift.at }) : null, liftedAt: isoOf(now) });
    beginAttempt(root, pr, head, { items: lift.items ?? null, areas: null, rulings: null }, { repo, repoId, now, gh });
    confirmAttempt(root, pr, r.entry.id);
  } catch (err) {
    return unreadable('the merge-queue record could not be written', err);
  }
  return { action: 'refuse', error: 'queued-elsewhere', reasons: [`PR #${pr} is already in the merge queue at ${head.slice(0, 12)}: an earlier \`P merge --owner-go\` (another checkout or machine) lifted needs-human hold ${orphan.hold} and queued it. A record is kept here now and \`P queue-sweep\` settles it (merge, or put the label back if it leaves unmerged); nothing was changed and auto-merge was not touched`], extra: { queue: true, queued: true } };
}

// ---- F7: the guards re-run after a hold lift ----------------------------------------------------------------------------------------
// Removing needs-human fires `pull_request_target: unlabeled`, so pipeline-guards.yml posts the guard statuses as `pending` again. Merging or enqueueing
// then would race them (direct mode: "2 of 3 required status checks are pending", the hold goes back and the owner's word is spent; queue mode: the poster
// reads `pending` and spends the one re-queue). Both modes call this after the lift. Waits (up to `waitMs`) until none of them is pending, then they must
// be green with the same provenance as before. -> [] when settled green, else the reasons to refuse (the caller puts the hold back).
// The re-run may not have posted `pending` yet when we first read, and the old green rows would look settled. `before` (guardLinks of a read taken BEFORE the
// lift) lets us tell: first wait (at most `graceMs`, inside the same `waitMs`) until a guard row is pending or carries a run link not in `before`; if none
// shows, a repo whose workflow does not re-run on needs-human is judged on its old rows exactly as without `before`.
// Once a re-run is seen, every status it posts (the guards, and the review status with `reviewCheck` = ci.review_check on) must carry a link not in `before`: the workflow posts them one
// after another and never sets the review status pending, so two new rows next to the old run's review row are not settled yet (`before` then needs the review link: guardLinks `review`).
// guardLinks: check rows -> { name: run link } (the guards; with `review` the review status too), null when the read is not a list.
export function guardLinks(rows, { review = false } = {}) {
  if (!Array.isArray(rows)) return null;
  const names = review ? PROVENANCE_CHECKS : GUARD_CHECKS;
  const links = {};
  for (const r of rows) if (names.includes(r?.name)) links[r.name] = r.link ?? null;
  return links;
}
// How long to look for the re-run before judging the old rows: 120 s, never more than the merge wait; the env seam (tests) may only shorten it.
export function guardRerunGraceMs(waitMs, env = {}) {
  const set = Number(env.PIPELINE_GUARD_RERUN_GRACE_MS);
  const grace = Math.min(120_000, waitMs);
  return Number.isInteger(set) && set >= 0 ? Math.min(set, grace) : grace;
}
// #866: pipeline-guards.yml posts `pending` only from its first step, so a re-run still QUEUED (no runner yet) is invisible in the statuses and the old green rows look
// settled. The runs list of the head says whether a guards run is still queued or running. It only ever EXTENDS the wait: every verdict still comes from a checks sample.
// -> { ok: true, runs: [{ id, status }] } (the not-completed runs of the guards workflow on this head, every page read), or { ok: false, error } on any read failure,
// unexpected shape or malformed row (the caller then judges the statuses as before).
export function guardRunsInFlight({ gh, slug, head }) {
  try {
    const file = GUARD_WORKFLOW_PATH.split('/').at(-1);
    const all = listAll(gh, `repos/${slug}/actions/workflows/${encodeURIComponent(file)}/runs?head_sha=${head}&event=pull_request_target`, 'workflow_runs', 'workflow run');
    const runs = [];
    for (const run of all) {
      const ok = run !== null && typeof run === 'object' && Number.isInteger(run.id) && run.id > 0 && typeof run.path === 'string' && run.path !== '' && typeof run.status === 'string' && run.status !== '';
      if (!ok) throw new Error('a listed workflow run has no usable id, path or status');
      if (run.path.split('@')[0] === GUARD_WORKFLOW_PATH && run.status !== 'completed') runs.push({ id: run.id, status: run.status });
    }
    return { ok: true, runs };
  } catch (err) {
    return { ok: false, error: msgOf(err) };
  }
}
// How long a run seen only `queued` (a runner backlog) may extend the wait: 5 min; the env seam (tests) may only shorten it.
export const QUEUED_EXTENSION_MS = 300_000;
export function guardQueuedCapMs(env = {}) {
  const set = Number(env.PIPELINE_GUARD_QUEUED_CAP_MS);
  return Number.isInteger(set) && set >= 0 ? Math.min(set, QUEUED_EXTENSION_MS) : QUEUED_EXTENSION_MS;
}
const runIdOfLink = (link) => { const id = /\/actions\/runs\/(\d+)(?:[/?#]|$)/.exec(String(link ?? ''))?.[1]; return id ? Number(id) : null; };
export async function settleGuardStatuses({ gh, pr, head, slug = null, waitMs, pollMs, before = null, graceMs = 0, reviewCheck = false, queuedCapMs = QUEUED_EXTENSION_MS, now = Date.now, sleep = defaultSleep, provenance = forgedGuards }) {
  let rerun = false; // (a re-run was seen: the statuses it posts are told from the old run's by their link)
  const started = now();
  const deadline = started + waitMs;
  const watching = before !== null && typeof before === 'object' && Object.keys(before).length > 0; // (no guard row before the lift: nothing to wait for)
  const seenRerun = (rows) => Array.isArray(rows) && rows.some((r) => GUARD_CHECKS.includes(r?.name) && (r.bucket === 'pending' || (r.link ?? null) !== (before[r.name] ?? null)));
  if (watching) {
    const graceEnd = started + Math.min(graceMs, waitMs);
    for (;;) {
      let rows = null;
      try { rows = gh.checks(pr); } catch { rows = null; } // (an unreadable read is reported by the loop below once the grace is over)
      const seen = seenRerun(rows);
      const left = graceEnd - now();
      if (seen) rerun = true;
      if (seen || left <= 0) break;
      await sleep(Math.min(pollMs, left));
    }
  }
  let why = 'the checks were not read';
  // #866 (with a `slug`, when watching): a verdict is returned only from a checks sample read AFTER a runs lookup that found nothing in flight.
  const gating = watching && typeof slug === 'string' && slug !== '';
  let lookups = 0; // (runs lookups so far; a sample is stamped with the count when it was read)
  let clearAt = 0; // (the number of the last lookup that found nothing in flight; 0 = none)
  const firstQueued = new Map(); // run id -> when a lookup first saw it queued
  const startedRuns = new Set(); // run ids seen in any status but queued
  // -> 'verdict' (judge the rows as they are), 'again' (read a fresh sample now), 'wait' (a guards run is in flight; `why` says which)
  const gate = (sampleAt, ownRun) => {
    lookups += 1;
    const found = guardRunsInFlight({ gh, slug, head });
    if (!found.ok) { clearAt = 0; return 'verdict'; }
    const at = now();
    const live = found.runs.filter((run) => {
      if (run.status === 'queued') { if (!firstQueued.has(run.id)) firstQueued.set(run.id, at); } else startedRuns.add(run.id);
      if (run.id === ownRun) return false; // (its Publish step was its last status write; its later steps only touch pending rows)
      return startedRuns.has(run.id) || (at < deadline && at - firstQueued.get(run.id) < queuedCapMs); // (at the deadline a queued-only run no longer holds the wait: the old rows are judged from a fresh sample)
    });
    if (live.length > 0) { clearAt = 0; why = `the guards' re-run has not finished: run ${live[0].id} is ${live[0].status}`; return 'wait'; }
    if (clearAt > 0 && sampleAt >= clearAt) return 'verdict';
    clearAt = lookups;
    return 'again';
  };
  for (;;) {
    let rows = null;
    const sampleAt = lookups;
    try {
      rows = gh.checks(pr);
      if (!Array.isArray(rows)) throw new Error('the checks reply is not a list');
    } catch (err) {
      why = `could not read the checks (${msgOf(err)})`;
      rows = null;
    }
    if (rows !== null) {
      if (watching && seenRerun(rows)) rerun = true; // (the grace may have ended on the old rows: the re-run can show itself here)
      const guards = rows.filter((r) => PROVENANCE_CHECKS.includes(r?.name));
      const pending = guards.filter((r) => r.bucket === 'pending');
      const stale = !rerun ? [] : [...GUARD_CHECKS, ...(reviewCheck ? [REVIEW_CHECK] : [])].filter((name) => { const row = guards.find((r) => r.name === name); return !row || (row.link ?? null) === (before[name] ?? null); });
      if (pending.length === 0) {
        const bad = guards.filter((r) => r.bucket !== 'pass' && !stale.includes(r.name));
        // Every status of one run carries that run's link: guards of two runs, or guards beside another run's review row, are not settled.
        const posted = stale.length > 0 || !rerun ? [] : guards.filter((r) => GUARD_CHECKS.includes(r.name) || (reviewCheck && r.name === REVIEW_CHECK));
        const mixed = new Set(posted.map((r) => r.link ?? null)).size > 1;
        const settled = stale.length === 0 && !mixed;
        // #866: both verdict points (the failing-guard refusal and the settled return) wait for a guards run still in flight on this head.
        const gated = gating && (bad.length > 0 || settled) ? gate(sampleAt, settled && posted.length > 0 ? runIdOfLink(posted[0].link) : null) : 'verdict';
        if (gated === 'again') continue;
        if (gated === 'verdict') {
          if (bad.length > 0) return [`guard check(s) not passing after the hold lift re-ran them: ${bad.map((r) => `${r.name}=${r.bucket ?? r.state}`).join(', ')}`];
          if (settled) {
            const forged = guards.length > 0 ? provenance({ gh, pr, head, names: guards.map((r) => r.name) }) : [];
            return forged.length > 0 ? [`guard status not posted by the pipeline-guards workflow: ${forged.join('; ')}`] : [];
          }
        }
        if (gated === 'verdict') why = mixed ? `the re-run's statuses are not all from one run yet: ${posted.map((r) => `${r.name}=${r.link ?? 'no link'}`).join(', ')}` : `the re-run has not posted yet: ${stale.join(', ')}`;
      } else {
        why = `guard check(s) still pending: ${pending.map((r) => r.name).join(', ')}`;
      }
    }
    const left = deadline - now();
    if (left <= 0) return [`${why} after ${Math.round(waitMs / 1000)} s: lifting the hold re-runs the guards; run again once they have finished`];
    clearAt = 0; // (a clear lookup only licenses the immediate no-sleep sample after it)
    await sleep(Math.min(pollMs, left));
  }
}
