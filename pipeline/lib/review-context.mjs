// Plumbing shared by the review-loop commands (codex-review, triage, arbiter, state, review-complete, followups).
// Why one module: they all read and write the same .review/ tree and must agree on what "the content that was
// reviewed" means. In particular `currentContentHash` is the single definition of the hash that round coverage and
// the merge gate compare, so a command that hashed differently would let a stale review look current. (The formula itself lives in git.mjs.)
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { EXIT } from './cli.mjs';
import { Fail } from './cmd-common.mjs';
import { baseConfigAt } from './config.mjs';
import { GitError, NETWORK_TIMEOUT_MS, git, reviewBaseRef as gitReviewBaseRef, reviewContentHash } from './git.mjs';
import { LockTimeoutError, withLock } from './locks.mjs';
import { parseRemote } from './remote-url.mjs';
import { hashBranch, trustedDefaultBranch } from './risk.mjs';
import { loadState } from './state.mjs';
import { RULING_TEXT_KEY, SCOPE_CONTRADICTED_REASON, STAND_IN, fablePendingRounds, filedWhenReal, isStandIn, needsHumanCause, rulingTextStamp, standInFor } from './triage.mjs';
export { STAND_IN };

export const EXCERPT_RADIUS = 20;

export const sha256 = (text) => createHash('sha256').update(text).digest('hex');
export const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

// ---- content hash ---------------------------------------------------------------------------

// `origin/<branch>` is what the PR will be merged into (the default branch unless the PR names its own base); see
// git.mjs#reviewBaseRef for the fallback.
export const reviewBaseRef = (root, config, branch = hashBranch(root, config)) => gitReviewBaseRef(branch, { cwd: root });

// Fetch origin/<branch> now. -> null, or the first line of why git could not (offline, no remote, a slow one: GitError, timeouts included). Anything but a GitError is a bug and throws.
export function fetchOriginBranch(root, branch) {
  try {
    git(['fetch', '--no-tags', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { cwd: root, timeoutMs: NETWORK_TIMEOUT_MS });
    return null;
  } catch (err) {
    if (!(err instanceof GitError)) throw err;
    return String(err.message).split('\n')[0].slice(0, 200);
  }
}

// Best-effort refresh of origin/<trusted default branch> (GitHub's default), for the commands that hash the content WITHOUT having fetched (review-complete,
// state outcome, state mark-implemented; codex-review fetches on its own). The hash is the PR's diff against merge-base(origin/<branch>,
// HEAD): after `update-branch` + `git pull --ff-only` (which fetches the PR branch only) the local origin/<branch> is older than the
// main that was merged in, so the merge base is older, the diff includes main's new commits and the hash differs from the round's.
// Offline, no remote or a slow one (GitError, timeouts included) keeps the cached ref, as codex-review does: { refreshed: false, reason }.
// usesRemoteRef: the hash is measured from origin/<branch> (it exists, fetched now or left over), not from the local <branch>. A caller
// that must not trust a stale ref (mark-implemented) refuses when usesRemoteRef && !refreshed. Anything but a GitError is a bug and throws.
export function refreshBaseRef(root, config) {
  const branch = hashBranch(root, config); // the trusted default branch (risk.mjs#trustedDefaultBranch), the one the hash is measured from; `refreshed` says THAT fetch worked
  const reason = fetchOriginBranch(root, branch);
  const usesRemoteRef = reviewBaseRef(root, config, branch) === `refs/remotes/origin/${branch}`;
  return { refreshed: reason === null, ...(reason === null ? {} : { reason }), usesRemoteRef };
}

// Best-effort refresh of origin/<TRUSTED default branch> (risk.mjs#trustedDefaultBranch: what the remote calls its default, never the working-tree config's value), for the readers of the
// trusted fork point = mergeBase(origin/<that>, head), which picks the Codex model, the effort lanes and the substitute gates (admitRound, review-complete, triage second-review): a local
// ref behind the remote would name an older config. `except`: a branch the caller already fetched. A clone with no origin remote or an anchor only the working tree gives has nothing to
// fetch; a failed fetch is not an error (the cached ref is used). -> true when it was fetched now.
export function refreshTrustedDefault(root, config, { except } = {}) {
  const { branch, anchor, untrusted } = trustedDefaultBranch(root, config);
  if (anchor === 'config' || untrusted !== null || branch === except) return false;
  return fetchOriginBranch(root, branch) === null;
}

// What the branch changes relative to where it forked, minus the agent log. One definition, in git.mjs, shared with the
// final gate (finalgate.mjs#localContentHash).
export const currentContentHash = (root, config, branch = hashBranch(root, config)) =>
  reviewContentHash({ branch, agentLog: config.agent_log }, { cwd: root });

// ---- .review/ layout ------------------------------------------------------------------------

export const reviewDir = (root) => path.join(root, '.review');
export const roundDir = (root, n) => path.join(reviewDir(root), `round-${n}`);

export function ensureRoundDir(root, n) {
  const dir = roundDir(root, n);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// Write-then-rename so a reader (or a crash) never sees half a file.
export function writeFileAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

export const writeJson = (file, value) => writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);

export function readFileOrFail(file, what) {
  try {
    return readFileSync(file, 'utf8');
  } catch (err) {
    throw new Fail(EXIT.USAGE, { ok: false, error: 'read', message: `cannot read ${what} ${file}: ${err.code ?? err.message}` });
  }
}

// ---- locking --------------------------------------------------------------------------------

// Every command that reads-modifies-writes .review/state.json holds this lock for the whole read-modify-write, so two
// sessions (a review run and a person with a terminal, two review runs on one PR) cannot lose each other's update.
// One lock per repository and PR: every worktree and clone of one repo on this machine shares it (the key is the normalized origin remote, see
// repoLockKey), so a decision written in one checkout cannot interleave with a publication or a merge from another. The lock directory is ~/.claude/pipeline-state/locks unless
// PIPELINE_LOCK_DIR says otherwise (tests); PIPELINE_LOCK_WAIT_MS shortens the wait (tests).
export const LOCK_WAIT_MS = 2 * 60 * 1000;

// What identifies the repository, not the checkout: the origin remote as host/owner/name, lower-cased (https, ssh and scp forms of one
// remote agree); with no usable origin, the absolute git common dir (shared by the worktrees of one repo); outside a git repo, the root
// itself. Never throws. Memoized per root for the life of the process.
const lockKeys = new Map();
export function repoLockKey(root) {
  if (lockKeys.has(root)) return lockKeys.get(root);
  let key = root;
  try {
    let remote = null;
    try {
      remote = parseRemote(git(['config', '--get', 'remote.origin.url'], { cwd: root }).trim());
    } catch { /* no origin */ }
    if (remote) {
      key = `remote:${remote.host}/${remote.owner}/${remote.name}`.toLowerCase();
    } else {
      const common = path.resolve(root, git(['rev-parse', '--git-common-dir'], { cwd: root }).trim());
      try {
        key = `git:${realpathSync(common)}`;
      } catch {
        key = `git:${common}`;
      }
    }
  } catch { /* not a git repository: the root itself */ }
  lockKeys.set(root, key);
  return key;
}

export const reviewLockName = (root, pr) => `review-${sha256(repoLockKey(root)).slice(0, 12)}-pr${pr}`;

async function withNamedReviewLock(name, defaultWaitMs, ctx, fn) {
  const env = ctx?.env ?? process.env;
  const wait = Number(env.PIPELINE_LOCK_WAIT_MS);
  try {
    return await withLock(name, fn, { dir: env.PIPELINE_LOCK_DIR || undefined, waitMs: wait > 0 ? wait : defaultWaitMs });
  } catch (err) {
    if (err instanceof LockTimeoutError) throw new Fail(EXIT.USAGE, { ok: false, error: 'lock-timeout', message: err.message });
    throw err;
  }
}

export const withReviewLock = (root, pr, ctx, fn) => withNamedReviewLock(reviewLockName(root, pr), LOCK_WAIT_MS, ctx, fn);

// The route lock (per PR) guards route.json's compare-and-swap: a pending record is installed under it ALONE, so a held review lock (Codex's recording of another round,
// a substitute's apply) never stops a codex-review attempt from starting, and every final write of route.json (compare + write) holds it so a pending record cannot land
// between them (R1-B2). Lock order is always review -> route; the pending write takes no review lock, so the two cannot deadlock. Its sections are short: a short wait.
export const ROUTE_LOCK_WAIT_MS = 15 * 1000;
export const routeLockName = (root, pr) => `${reviewLockName(root, pr)}-route`;
export const withRouteLock = (root, pr, ctx, fn) => withNamedReviewLock(routeLockName(root, pr), ROUTE_LOCK_WAIT_MS, ctx, fn);

// For commands that do not know the PR up front: the state on disk names it. No readable state means the command
// fails on its own (requireState) before it changes anything, so it runs unlocked rather than under a made-up name.
export function withStateLock(root, ctx, fn, pr) {
  let n = pr;
  if (n === undefined) {
    try {
      n = loadState(root)?.pr;
    } catch {
      n = undefined;
    }
  }
  return n === undefined ? fn() : withReviewLock(root, n, ctx, fn);
}

// The remedy every state-pr-mismatch message ends with (#470): a worktree reused for a new PR still holds the review files of the merged one.
// A state value that is not a positive safe integer is never put into the command text (a hand-edited state could hold shell syntax).
export const setAsideRemedy = (statePr) => (Number.isSafeInteger(statePr) && statePr > 0
  ? ` If PR #${statePr} is merged or closed and this worktree now holds another PR, run \`pipeline state set-aside --pr ${statePr}\` to move its review files aside.`
  : ' If the PR this state belongs to is merged or closed and this worktree now holds another PR, run `pipeline state set-aside --pr <that PR number>` to move its review files aside.');

// ---- state access ---------------------------------------------------------------------------

// No state, or state that cannot be read, is an environment problem (exit 2), never "start fresh".
export function requireState(root) {
  let state;
  try {
    state = loadState(root);
  } catch (err) {
    throw new Fail(EXIT.USAGE, { ok: false, error: 'state', message: err.message });
  }
  if (!state) {
    throw new Fail(EXIT.USAGE, {
      ok: false, error: 'no-state', message: `no review state at ${path.join(reviewDir(root), 'state.json')}`,
    });
  }
  return state;
}

export function findRound(state, n) {
  const round = (state.rounds ?? []).find((r) => r.n === n);
  if (!round) throw new Fail(EXIT.USAGE, { ok: false, error: 'no-round', message: `round ${n} is not in the review state` });
  return round;
}

export const allItems = (state) => (state.rounds ?? []).flatMap((r) => r.items ?? []);

// Ids look like R<round>-<letter><k>, so they are unique across rounds; the round is read from the owning round.
export function findItem(state, id) {
  for (const round of state.rounds ?? []) {
    const item = (round.items ?? []).find((i) => i.id === id);
    if (item) return { round, item };
  }
  throw new Fail(EXIT.USAGE, { ok: false, error: 'no-item', message: `no item ${id} in the review state` });
}

// New state with `patch` merged into round n (state.mjs only offers updateItems).
export function patchRound(state, n, patch) {
  return { ...state, rounds: state.rounds.map((r) => (r.n === n ? { ...r, ...patch } : r)) };
}

// ---- code excerpts --------------------------------------------------------------------------

// The window of a file around `line` (1-based, +/- radius). Line 0 means "not line-specific": the whole file, or its
// first `maxLines` lines for display. Returns lines with their numbers, or null when the file is empty.
export function excerptWindow(content, line, { radius = EXCERPT_RADIUS, maxLines = Infinity } = {}) {
  if (typeof content !== 'string') return null;
  const all = content.split(/\r?\n/);
  if (all.length > 0 && all.at(-1) === '') all.pop(); // the newline that ends the file is not a line
  if (all.length === 0) return null;
  let start = 1;
  let end = all.length;
  if (Number.isInteger(line) && line > 0) {
    start = Math.max(1, line - radius);
    end = Math.min(all.length, line + radius);
  } else {
    end = Math.min(end, maxLines);
  }
  if (start > end) return null; // a line number past the end of the file
  return { start, end, lines: all.slice(start - 1, end) };
}

// ---- review replay (published vs local state) -----------------------------------------------

// followups.file of the round's pinned TRUSTED config, never the working tree (a PR cannot change how its own findings are filed). No pin or an unreadable config = `all`.
export const followupsOnlyReal = (round, root) => {
  const read = baseConfigAt(round.trustedConfigSha, root);
  return read.ok && read.config.followups.file === 'real';
};
// A follow-up that is ready to be filed (not waiting for a human) but has no issue yet.
const unfiled = (round) => (round.items ?? []).filter((i) => i.final?.decision === 'FOLLOW-UP' && i.final.needsHuman !== true && !i.followupIssue);

// Is an issue still owed? Resume replays `followups create` from the published items before the gate. An item `real` mode leaves unfiled on purpose is not owed.
export const followupsPending = (state, root) => (state.rounds ?? []).some((round) => {
  const waiting = unfiled(round);
  return waiting.length > 0 && (waiting.some(filedWhenReal) || !followupsOnlyReal(round, root));
});

// The ids left unfiled on purpose, for the triage comment. An item that shares its fingerprint with one that has, or gets, an issue is not one of them; one still waiting
// for a human gets none yet (followups create holds it).
export function leftUnfiled(state, root) {
  const served = new Set(allItems(state).filter((i) => i.followupIssue || (i.final?.decision === 'FOLLOW-UP' && i.final.needsHuman !== true && filedWhenReal(i))).map((i) => i.fingerprint).filter(Boolean));
  return (state.rounds ?? []).flatMap((round) => {
    const spare = unfiled(round).filter((i) => !filedWhenReal(i) && !served.has(i.fingerprint));
    return spare.length > 0 && followupsOnlyReal(round, root) ? spare.map((i) => i.id) : [];
  });
}

// JSON with sorted keys and no undefined, so two copies of the same decision compare equal whatever order a writer
// emitted the keys in.
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v ?? null)).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

// ---- the redacted copy of a state (#1424) ----------------------------------------------------------------------------------

// What stands in for reviewer- or model-written free text in a REDACTED copy of the review state: the copy the triage comment embeds when the repository's outbound scan refused the full state.
// Every string under one of these keys, anywhere inside an item (its judge / arbiter / final (and final.claude.overruled) / secondReview / test / settle records), is free text. Kept: ids, rounds, buckets,
// categories, decisions, confidences, fingerprints, booleans, numbers, heads, hashes, models, the transcript path, the owner's own words (ownerQuote, grant quotes) and issue links.
// Left alone on purpose (a refusal there still fails closed): modelProof.transcript and arbiter.transcript (the review-complete marker publishes the first and the gates read it) and substitute.resetText (clock words matched by a pattern,
// never a path). The ROUND's own file paths are kept too, unless the scan refuses the copy that keeps them (redactRound's `omitPaths`, #1460).
// `evidence` is not in the list: under final / secondReview it is a code (test, quota, model, budget, governor) the rules read, so it stays; it is free text only inside the item's `test` record.
const FREE_TEXT_KEYS = new Set(['title', 'detail', 'file', 'codexReasoning', 'reason', 'reasoning', 'plan', 'advice', 'cmd']);
// A final (or the final it overruled) whose REASON is what the rules read, not its text, keeps that meaning before the reason is replaced: a cached test ACCEPT of the legacy form (reason 'test confirmed: ...',
// isTestAccept in triage.mjs) keeps its test marker as `evidence: 'test'`, the fixed scope-contradicted reason becomes the `scopeContradicted` flag, and a legacy malfunction reason (no `cause` yet, LEGACY_CAUSES in
// triage.mjs) becomes the `cause` needsHumanCause reads from it.
function readByRules(final) {
  if (typeof final.reason !== 'string') return {};
  const kept = {};
  if (final.by === 'cache' && final.evidence === undefined && final.reason.startsWith('test confirmed: ')) kept.evidence = 'test';
  if (final.reason === SCOPE_CONTRADICTED_REASON && final.scopeContradicted !== true) kept.scopeContradicted = true;
  if (final.cause === undefined && final.claude?.cause === undefined) {
    const cause = needsHumanCause({ final });
    if (cause !== 'unknown') kept.cause = cause;
  }
  return kept;
}
// The stand-in of one hidden text. A redaction is made to be COMPARED unless it says `publish`: with no usable key it is then fingerprinted with a random key of this process, so two readable texts never become
// equal by losing their content. What is PUBLISHED (or recorded in the baseline) asks for `publish`: with no usable key the plain form, never anything made with the process key.
let processKey;
const hidden = (text, publish) => standInFor(text, publish ? null : (processKey ??= randomBytes(32)));
function redactDeep(value, parent, publish) {
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, parent, publish));
  if (value === null || typeof value !== 'object') return value;
  const kept = parent === 'final' || parent === 'overruled' ? readByRules(value) : {};
  return { ...Object.fromEntries(Object.entries(value).map(([k, v]) => [k, typeof v === 'string' && v !== '' && (FREE_TEXT_KEYS.has(k) || (k === 'evidence' && parent === 'test')) ? hidden(v, publish) : redactDeep(v, k, publish)])), ...kept };
}
export const redactItem = (item, { publish = false } = {}) => redactDeep(item, '', publish);
// A round without its free text: the items as above, and the arbiter failure's cause and advice (written from the arbiter's own output). Idempotent: a redacted round redacts to itself.
// `stamp` (default): each ruling item also carries `rulingText`, the digest of the text its Rulings row is built from, computed BEFORE the text is replaced (a restored copy then recomputes the
// rulings digest of the full state, #1458; an item already redacted keeps its stamp, any other stamp is recomputed or dropped). `stamp: false` is the projection the comparisons use: no stamp at all, so a copy
// published without stamps and one with them compare as the same decisions.
// `omitPaths` (#1460, the second fallback): the round-level file paths are replaced too (withoutPaths below). `publish`: the form that leaves this process (see `hidden`).
export function redactRound(round, { stamp = true, omitPaths = false, publish = false } = {}) {
  const item = (i) => {
    const { [RULING_TEXT_KEY]: _old, ...rest } = i;
    const text = stamp ? rulingTextStamp(i) : undefined;
    return { ...redactItem(rest, { publish }), ...(text === undefined ? {} : { [RULING_TEXT_KEY]: text }) };
  };
  const out = { ...round, ...(Array.isArray(round.items) ? { items: round.items.map(item) } : {}) };
  const f = round.arbiter?.failure;
  if (f !== null && typeof f === 'object') out.arbiter = { ...round.arbiter, failure: { ...f, ...(typeof f.cause === 'string' && f.cause !== '' ? { cause: hidden(f.cause, publish) } : {}), ...(typeof f.advice === 'string' && f.advice !== '' ? { advice: hidden(f.advice, publish) } : {}) } };
  return omitPaths ? withoutPaths(out, publish) : out;
}

// The round's file paths as stand-ins: sensitivePaths, the 'sensitive path: ...' Fable reason (its prefix stays: arbiter.mjs#reviewSection reads it), conflicted, blocks[].path and, in records, every
// `path` and `messages` line. Lengths, counts, block numbers, modes, object ids, types and shas stay. A round where something was replaced says so (`pathsOmitted`), which tells the comparisons to
// project the other side the same way; an older installation ignores the key. Idempotent. ensureReviewBase uses `conflicted` for an attribute check only and accepts only the recorded tree id.
const SENSITIVE_REASON = /^(?:[a-z ]+: )*?sensitive path: /; // after its evaluation labels, if any ('default branch range: ', 'base config: ', risk.mjs#rateBranch), which stay
function withoutPaths(round, publish) {
  let replaced = false;
  const hide = (v, lead = '') => {
    if (typeof v !== 'string' || v === '') return v;
    const to = lead + hidden(v.slice(lead.length), publish);
    if (v === to) return v;
    replaced = true;
    return to;
  };
  const each = (v, f) => (Array.isArray(v) ? v.map((x) => f(x)) : v);
  const deep = (v) => {
    if (Array.isArray(v)) return v.map(deep);
    if (v === null || typeof v !== 'object') return v;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'path' ? hide(x) : k === 'messages' ? each(x, (m) => hide(m)) : deep(x)]));
  };
  const out = { ...round };
  for (const k of ['sensitivePaths', 'conflicted']) if (out[k] !== undefined) out[k] = each(out[k], (v) => hide(v));
  if (out.fableReasons !== undefined) out.fableReasons = each(out.fableReasons, (r) => { const lead = SENSITIVE_REASON.exec(r)?.[0]; return lead === undefined ? r : hide(r, lead); });
  for (const k of ['blocks', 'records']) if (out[k] !== undefined) out[k] = deep(out[k]);
  return replaced ? { ...out, pathsOmitted: true } : out;
}

// A placeholder string as [lead, stand-in] (the lead is the 'sensitive path: ' of a Fable reason), or null.
const standInParts = (v) => {
  if (isStandIn(v)) return ['', v];
  const lead = typeof v === 'string' ? SENSITIVE_REASON.exec(v)?.[0] : undefined;
  return lead !== undefined && isStandIn(v.slice(lead.length)) ? [lead, v.slice(lead.length)] : null;
};
// Does the value hold a placeholder anywhere (one `match` accepts)?
export const holdsStandIn = (v, match = () => true) => {
  if (v !== null && typeof v === 'object') return Object.values(v).some((x) => holdsStandIn(x, match));
  const parts = standInParts(v);
  return parts !== null && match(parts[1]);
};
// LEGACY: where both leaves are stand-ins and the PUBLISHED one (`b`) is the plain form (published before fingerprints, or with no key: the hidden text is unknown), the local one is read as plain too, so an unknown
// text matches. One-sided on purpose: a plain LOCAL stand-in against a published fingerprint is DIFFERENT (another copy republished it; this copy does not know the text). Items are matched by id.
function forgetUnknown(a, b) {
  const [x, y] = [standInParts(a), standInParts(b)];
  if (x !== null && y !== null && x[0] === y[0] && y[1] === STAND_IN) return [b, b];
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return [a, b];
  const [left, right] = Array.isArray(a) ? [[...a], [...b]] : [{ ...a }, { ...b }];
  const at = Array.isArray(a) ? new Map(b.map((v, i) => [v?.id ?? i, i])) : null;
  for (const k of Object.keys(a)) {
    const j = at === null ? k : at.get(a[k]?.id ?? Number(k));
    if (j !== undefined && Object.hasOwn(b, j)) [left[k], right[j]] = forgetUnknown(a[k], b[j]);
  }
  return [left, right];
}

// Is the local value `mine` the published `theirs`, a plain published stand-in matching any hidden text? For a value a writer MOVED (a final into `overruled`), which comparableRounds cannot pair by its place.
export const matchesPublished = (mine, theirs) => canonicalJson(forgetUnknown(mine, theirs)[0]) === canonicalJson(theirs);

// How a LOCAL round `r` is compared with PUBLISHED round `p`: -> [r', p'], to compare with each other. With no stand-in on either side both are unchanged. Otherwise both are redacted, so hidden text is compared by its
// fingerprint, field by field: a full copy, a copy restored from a redacted publication and the publication give the same rounds, and a changed hidden text a different one. No ruling stamp is compared, except that
// two DIFFERENT stamps (the published item carries one; the local item's is carried, or computed from its text) stay on both: a plain stand-in says nothing about the text, the stamp still does.
// `legacy`: whether a plain stand-in of the published round matches any hidden text (by default only for a published round that itself holds stand-ins: a round published in full keeps its text). `plainPaths`: whether that also holds for the round's own file paths.
export function comparableRounds(r, p, { legacy = holdsStandIn(p), plainPaths = true } = {}) {
  if (!holdsStandIn(r) && !holdsStandIn(p)) return [r, p];
  const omitPaths = r.pathsOmitted === true || p.pathsOmitted === true; // #1460
  const [a, b] = [r, p].map((round) => redactRound(round, { stamp: false, omitPaths }));
  if (legacy) {
    for (const k of Object.keys(a)) {
      if (Object.hasOwn(b, k) && (plainPaths || k === 'items' || k === 'arbiter')) [a[k], b[k]] = forgetUnknown(a[k], b[k]);
    }
  }
  const mine = new Map((r.items ?? []).map((i) => [i.id, i]));
  for (const item of p.items ?? []) {
    const theirs = item[RULING_TEXT_KEY];
    const ours = theirs === undefined || !mine.has(item.id) ? undefined : rulingTextStamp(mine.get(item.id));
    if (ours === undefined || ours === theirs) continue;
    for (const [round, stamp] of [[a, ours], [b, theirs]]) round.items = round.items.map((i) => (i.id === item.id ? { ...i, [RULING_TEXT_KEY]: stamp } : i));
  }
  return [a, b];
}

// The part of a round that records what was DECIDED: one definition, used to tell a local state that merely continues the
// published one from one that disagrees with it. Items are compared by id, in id order.
export function decidedItemsKey(round) {
  const items = (round.items ?? []).map((i) => canonicalJson({
    id: i.id, fingerprint: i.fingerprint, final: i.final, judge: i.judge, arbiter: i.arbiter, implemented: i.implemented, followupIssue: i.followupIssue,
    secondReview: i.secondReview, test: i.test,
  }));
  return items.sort().join('\n');
}

// True when `local` strictly extends `published`: every published round is present locally with the same n, toHead,
// contentHashAtToHead, testOnly flag and decided items. Extra local rounds (an unpublished, maybe incomplete, trailing one) are fine.
// A round the PR holds REDACTED is compared with the local one redacted the same way (comparableRounds): hidden text counts by its fingerprint.
export function stateExtends(local, published) {
  const mine = new Map((local.rounds ?? []).map((r) => [r.n, r]));
  return (published.rounds ?? []).every((p) => {
    const r0 = mine.get(p.n);
    if (r0 === undefined) return false;
    const [r, q] = comparableRounds(r0, p);
    return r.toHead === q.toHead && r.contentHashAtToHead === q.contentHashAtToHead && (r.testOnly === true) === (q.testOnly === true) && decidedItemsKey(r) === decidedItemsKey(q);
  });
}

// ---- published history (rounds and owner grants) ---------------------------------------------

// A round's identity: what makes it THE round n of this review (the decisions on its items may still change). Grant metadata on it
// (`ownerGrant`) is add-only history: a grant the PR already holds is never dropped or altered.
// (testOnly is part of it: a copy that counts the round and one that marks it free disagree on how many free rounds the PR has used, #728.)
const sameRound = (a, b) => a.toHead === b.toHead && a.contentHashAtToHead === b.contentHashAtToHead && (a.testOnly === true) === (b.testOnly === true);
const sameGrant = (a, b) => canonicalJson(a.ownerGrant ?? null) === canonicalJson(b.ownerGrant ?? null);

/**
 * Round-by-round difference between a LOCAL review state and the PUBLISHED one, read-only. Every field is a sorted list of round numbers:
 *   missing        published rounds the local state has no round n for
 *   changed        published rounds whose local round n has another toHead or contentHashAtToHead (another round wearing the number)
 *   grantsBehind   identity-equal rounds where the PR holds an `ownerGrant` the local round lacks
 *   grantsDiffer   identity-equal rounds where both hold an `ownerGrant` and they are not equal
 *   extra          local rounds the PR does not hold (an unpublished trailing round, or a gap)
 *   grantsAhead    identity-equal rounds where only the local round holds an `ownerGrant`
 */
export function historyDiff(local, published) {
  const mine = new Map((local?.rounds ?? []).map((r) => [r.n, r]));
  const theirs = new Map((published?.rounds ?? []).map((r) => [r.n, r]));
  const d = { missing: [], changed: [], grantsBehind: [], grantsDiffer: [], extra: [], grantsAhead: [] };
  for (const [n, p] of theirs) {
    const r = mine.get(n);
    if (r === undefined) d.missing.push(n);
    else if (!sameRound(r, p)) d.changed.push(n);
    else if (!sameGrant(r, p)) {
      if (p.ownerGrant === undefined) d.grantsAhead.push(n);
      else if (r.ownerGrant === undefined) d.grantsBehind.push(n);
      else d.grantsDiffer.push(n);
    }
  }
  for (const n of mine.keys()) if (!theirs.has(n)) d.extra.push(n);
  for (const list of Object.values(d)) list.sort((a, b) => a - b);
  return d;
}

/**
 * Do the item decisions of `local` match the PUBLISHED ones? The history comparison above ignores them on purpose (a publication is for changing them); a waiver that rests on the local decisions
 * (review-round.mjs#isCatchUp: no item waits for a ruling or a fix) must not rest on ones the PR's triage comment does not hold. Compared per (round, item id) over both sides: the final decision, who
 * must still look at it, whether it was implemented and whether an ACCEPT came from the cache (an ACCEPT from the cache is not a new accept: triage.mjs#isNewAccept; provenance of a dismissal does not matter). A round BOTH sides hold must also agree on whether it still owes its Fable pass
 * (triage.mjs#fablePendingRounds; a round only one side holds is the history check's business). -> { same, differing: ['R1-B1', 'R2', ...] } (an item only one side holds differs; 'R<n>' is such a round).
 */
export function decisionsDiff(local, published) {
  const key = (r, i) => `${r.n}:${i.id}`;
  const view = (i) => canonicalJson({ decision: i.final?.decision ?? null, needsHuman: i.final?.needsHuman === true, implemented: i.implemented === true, cached: i.final?.decision === 'ACCEPT' && i.final.by === 'cache' });
  const index = (st) => new Map((st?.rounds ?? []).flatMap((r) => (r.items ?? []).map((i) => [key(r, i), { id: i.id, view: view(i) }])));
  const mine = index(local);
  const theirs = index(published);
  const differing = [...new Set([...mine.keys(), ...theirs.keys()])].filter((k) => mine.get(k)?.view !== theirs.get(k)?.view).map((k) => (mine.get(k) ?? theirs.get(k)).id);
  // #1657: a pass proven in one copy only can still gain ACCEPTs from the other, although neither holds an item yet.
  const [owedHere, owedThere] = [local, published].map((st) => new Set(fablePendingRounds(st)));
  const held = new Set((published?.rounds ?? []).map((r) => r.n));
  differing.push(...(local?.rounds ?? []).filter((r) => held.has(r.n) && owedHere.has(r.n) !== owedThere.has(r.n)).map((r) => `R${r.n}`));
  return { same: differing.length === 0, differing };
}

/**
 * Would replacing the published state with `local` lose published history? -> { ok, lostRounds:[n], lostGrants:[n] } (always an object: test `.ok`).
 * ok when every published round is present locally with the same (n, toHead, contentHashAtToHead) and every published `ownerGrant` is equal
 * on the local round. Item decisions may differ (that is what a publication is for); extra local rounds and grants are fine.
 */
export function historyPreserved(local, published) {
  const d = historyDiff(local, published);
  const lostRounds = [...d.missing, ...d.changed].sort((a, b) => a - b);
  const lostGrants = [...d.grantsBehind, ...d.grantsDiffer].sort((a, b) => a - b);
  return { ok: lostRounds.length === 0 && lostGrants.length === 0, lostRounds, lostGrants };
}

/**
 * How the local review state relates to the published one, as history only (decisions are not compared). Read-only.
 *   'in-sync'      the same rounds and the same grant metadata
 *   'local-ahead'  local strictly extends the PR: whole trailing rounds the PR lacks and / or grants added on identity-equal rounds
 *   'local-behind' the PR holds rounds or grants the local state lacks
 *   'diverged'     both: each side has history the other lacks, or a round number or a grant is held by something different
 */
export function compareHistory(local, published) {
  const d = historyDiff(local, published);
  if (d.changed.length > 0 || d.grantsDiffer.length > 0) return 'diverged';
  const behind = d.missing.length > 0 || d.grantsBehind.length > 0;
  // A local round numbered below the newest published one is not a trailing round: the PR has a gap there, so neither side extends the other.
  const maxPublished = Math.max(0, ...(published?.rounds ?? []).map((r) => r.n));
  const ahead = d.grantsAhead.length > 0 || d.extra.length > 0;
  if (d.extra.some((n) => n < maxPublished)) return 'diverged';
  if (behind && ahead) return 'diverged';
  if (behind) return 'local-behind';
  return ahead ? 'local-ahead' : 'in-sync';
}

/**
 * The local state with the PR's owner grants copied onto the identity-equal rounds that lack them or hold another one (the grant and the admission that
 * goes with it). Nothing else changes: local decisions and local trailing rounds are kept. -> { state, restored:[n] } (state is the same object when
 * nothing was copied). Why: grants are add-only history, so a copy that is missing one takes it from the PR instead of being replaced by it.
 */
export function adoptPublishedGrants(local, published) {
  const theirs = new Map((published?.rounds ?? []).filter((p) => p.ownerGrant !== undefined).map((p) => [p.n, p]));
  const restored = [];
  const rounds = (local?.rounds ?? []).map((r) => {
    const p = theirs.get(r.n);
    if (p === undefined || !sameRound(r, p) || sameGrant(r, p)) return r;
    restored.push(r.n);
    return { ...r, ownerGrant: p.ownerGrant, ...(p.admission === undefined ? {} : { admission: p.admission }) };
  });
  return { state: restored.length === 0 ? local : { ...local, rounds }, restored: restored.sort((a, b) => a - b) };
}

// ---- stale quarantine -----------------------------------------------------------------------

// `.review/stale-<UTC timestamp>/`, never deleted: it holds whatever the published state replaced or a discarded round.
export function newStaleDir(root, now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  let dir = path.join(reviewDir(root), `stale-${stamp}`);
  for (let k = 2; existsSync(dir); k += 1) dir = path.join(reviewDir(root), `stale-${stamp}-${k}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// Move everything in .review/ except earlier stale dirs into a new stale dir. Returns its path.
export function quarantineReviewDir(root) {
  const dir = newStaleDir(root);
  for (const name of readdirSync(reviewDir(root))) {
    if (name.startsWith('stale-') || name === 'archive') continue; // both are keep-forever folders (archive: `pipeline state set-aside`)
    renameSync(path.join(reviewDir(root), name), path.join(dir, name));
  }
  return dir;
}

// ---- model proofs ---------------------------------------------------------------------------

// One entry per round whose Fable model proof passed. The round in the state carries the summary (`arbiter apply` stores
// it so it travels in the triage comment); the .review/round-*/model-proof.json file is the fallback for a round whose
// state predates that or whose state was not recovered.
export function readModelProofs(root, state = null) {
  const byRound = new Map();
  for (const r of state?.rounds ?? []) {
    const p = r?.modelProof;
    if (p && typeof p === 'object') byRound.set(r.n, { transcript: p.transcript, models: p.models, ...(p.effort ? { effort: p.effort } : {}) });
  }
  const dir = reviewDir(root);
  if (existsSync(dir)) {
    for (const name of readdirSync(dir).filter((n) => /^round-\d+$/.test(n))) {
      const n = Number(name.slice(6));
      if (byRound.has(n)) continue;
      try {
        const p = JSON.parse(readFileSync(path.join(dir, name, 'model-proof.json'), 'utf8'));
        if (p?.ok !== true) continue;
        const efforts = p.efforts && typeof p.efforts === 'object' ? Object.keys(p.efforts).join(', ') : '';
        byRound.set(n, { transcript: p.transcript, models: p.models, ...(efforts ? { effort: efforts } : {}) });
      } catch { /* no proof for this round */ }
    }
  }
  return [...byRound.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
}
