// The run record: where a review run stands, kept in the PR's summary comment so another session (or machine) can pick
// it up. It is display + routing hints, editable by anyone with comment rights and last-writer-wins; nothing that
// must not be lost lives only here (see run-events.mjs for the append-only evidence). Pure: no IO, no clock (callers
// pass `now` and `host`).
import { gunzipSync, gzipSync } from 'node:zlib';
import { MARKERS, clip, line } from './render.mjs';
import { MAX_PROOFS, MAX_PROOF_STEP } from './config.mjs';
import { applyCostPatch, costLines, costShapeProblem } from './run-cost.mjs';

export const RECORD_VERSION = 1;

export const STEPS = Object.freeze(['build', 'verify', 'pr', 'review', 'gate', 'awaiting-owner-merge', 'merge', 'prod-watch', 'ended']);

// null while the run is going; otherwise how it ended: every `P summary` outcome, then every prod-watch outcome.
export const OUTCOMES = Object.freeze([
  'merged', 'blocked', 'needs-human', 'awaiting-review', 'awaiting-owner-merge',
  'stopped', 'closed', 'merged-externally', 'prod-unknown',
  'superseded', 'recovered', 'rollback-failed', 'changed-during-recovery', 'rollback-skipped',
  'not-live', 'deploy-failed', 'deploy-not-observed', 'no-production', 'needs-owner',
]);

// Exhaustive: an outcome the run stopped at. `awaiting-owner-merge` is a place the run waits; `prod-unknown` (the removed
// prod-watch exited with no outcome) leaves an old merged run in its prod-watch step; every other outcome ends it.
export const OUTCOME_STEP = Object.freeze({
  merged: 'ended',
  blocked: 'ended',
  'needs-human': 'ended',
  'awaiting-review': 'ended',
  'awaiting-owner-merge': 'awaiting-owner-merge',
  stopped: 'ended',
  closed: 'ended',
  'merged-externally': 'ended',
  'prod-unknown': 'prod-watch',
  superseded: 'ended',
  recovered: 'ended',
  'rollback-failed': 'ended',
  'changed-during-recovery': 'ended',
  'rollback-skipped': 'ended',
  'not-live': 'ended',
  'deploy-failed': 'ended',
  'deploy-not-observed': 'ended',
  'no-production': 'ended',
  'needs-owner': 'ended',
});

// What a reader should do once the run stopped at this outcome (shown as "Next" in the status block).
export const OUTCOME_NEXT = Object.freeze({
  merged: 'nothing: merged',
  blocked: 'fix the verification failure, then resume',
  'needs-human': 'owner review: add `human-approved`, then merge',
  'awaiting-review': 'resume the cross-model review',
  'awaiting-owner-merge': 'owner says "merge" for this head',
  stopped: 'clear what stopped the run (see the action), then resume',
  closed: 'nothing: the PR was closed',
  'merged-externally': 'nothing: merged outside the pipeline',
  'prod-unknown': 'resume: observe production for this merge (never rolls back)',
  superseded: 'nothing: a newer deploy replaced this one',
  recovered: 'review the incident issue and the revert PR',
  'rollback-failed': 'owner: production may be down, check the incident issue',
  'changed-during-recovery': 'owner: production moved during the rollback, check it',
  'rollback-skipped': 'owner: no rollback was done, check production',
  'not-live': 'check why production did not go live',
  'deploy-failed': 'check the failed deployment',
  'deploy-not-observed': 'check production by hand',
  'no-production': 'nothing: no production environment',
  'needs-owner': 'owner: production fails the smoke and was left alone, check it and the rollback target',
});

// A merged run whose production result is still unknown: no outcome yet, or `prod-unknown`.
export const prodStillOpen = (record) => record?.outcome == null || record.outcome === 'prod-unknown';

export const STATUS_START = '<!-- claude-pipeline:status:start -->';
export const STATUS_END = '<!-- claude-pipeline:status:end -->';

const RECORD_MARKER = /<!-- claude-pipeline:record:([A-Za-z0-9+/=]+) -->/g;
// A record is a few KB; cap decompression so a hostile comment cannot make a reader allocate gigabytes.
const MAX_DECODED_BYTES = 1024 * 1024;

export const LIMITS = Object.freeze({ request: 2048, spec: 1024, title: 200, text: 500, history: 20, tasks: 50 });

const MAX_TASK_ID = 64;
// Decode refuses a record with any string (key or value) above this: 2x the longest text a writer clips to (#1024). One such field pushes the comment past GitHub's size limit and no write is accepted again.
const MAX_FIELD_CHARS = 2 * Math.max(...Object.values(LIMITS));
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string';
// An optional printed field: absent, null or text (the writers: text() / String() / null).
const isStrOrNull = (v) => v == null || isStr(v);

// base64 never contains "--", so the payload cannot terminate the HTML comment early.
export const packJson = (value) => gzipSync(Buffer.from(JSON.stringify(value))).toString('base64');

// Throws on anything that is not gzip + base64 of JSON within the cap; callers turn that into "invalid".
export function unpackJson(b64) {
  return JSON.parse(gunzipSync(Buffer.from(b64, 'base64'), { maxOutputLength: MAX_DECODED_BYTES }).toString('utf8'));
}

export function emptyRecord({ repo, pr, branch, baseRef }) {
  return {
    v: RECORD_VERSION,
    repo: repo ?? '',
    pr,
    branch: branch ?? '',
    baseRef: baseRef ?? '',
    step: 'build',
    outcome: null,
    next: '',
    detail: '',
    head: null,
    request: '',
    tasks: [],
    verify: null,
    round: 0,
    mergeSha: null,
    inFlight: null,
    heartbeat: null,
    agentLogLine: null,
    cliVersion: null,
    history: [],
  };
}


// A record nests about 7 levels deep (cost.byPrice[key].input ...). A hand-edited one nested tens of thousands of levels deep is parsed by JSON.parse, but
// structuredClone / JSON.stringify then throw RangeError on every write (#1035): decode refuses anything deeper than this.
const MAX_DEPTH = 64;

// True for a string (key or value) over MAX_FIELD_CHARS, or a value nested deeper than MAX_DEPTH. An explicit stack, not recursion: a hostile record can nest as deep as the 1 MB cap allows.
function oversizedText(root) {
  const stack = [[root, 0]];
  while (stack.length) {
    const [v, depth] = stack.pop();
    if (isStr(v)) {
      if (v.length > MAX_FIELD_CHARS) return true;
    } else if (v !== null && typeof v === 'object') {
      if (depth >= MAX_DEPTH) return true;
      for (const [k, x] of Object.entries(v)) {
        if (k.length > MAX_FIELD_CHARS) return true;
        stack.push([x, depth + 1]);
      }
    }
  }
  return false;
}

// The write side of the depth limit: a record nested deeper than decode accepts would be written and then read back as invalid. Throws RangeError (summaryBody reports it as unwritable).
function assertShallow(root) {
  const stack = [[root, 0]];
  while (stack.length) {
    const [v, depth] = stack.pop();
    if (v === null || typeof v !== 'object') continue;
    if (depth >= MAX_DEPTH) throw new RangeError(`the record is nested deeper than ${MAX_DEPTH} levels`);
    for (const x of Object.values(v)) stack.push([x, depth + 1]);
  }
}

export const encodeRecord = (record) => {
  assertShallow(record);
  return `<!-- claude-pipeline:record:${packJson(record)} -->`;
};

function shapeProblem(r) {
  if (!isPlainObject(r)) return 'not an object';
  if (!Number.isInteger(r.v) || r.v < 1) return 'bad version';
  if (!Number.isInteger(r.pr) || r.pr <= 0) return 'bad pr';
  // repo / branch are optional (an old record omits them), but a present one, an explicit null included, must be text: readers print them.
  if (r.repo !== undefined && !isStr(r.repo)) return 'bad repo';
  if (r.branch !== undefined && !isStr(r.branch)) return 'bad branch';
  if (!STEPS.includes(r.step)) return 'unknown step';
  if (r.outcome !== null && !OUTCOMES.includes(r.outcome)) return 'unknown outcome';
  if (!Array.isArray(r.tasks) || !Array.isArray(r.history)) return 'tasks/history are not lists';
  if (r.tasks.length > LIMITS.tasks || r.history.length > LIMITS.history) return 'tasks/history are longer than the writers allow';
  if (oversizedText(r)) return 'a text field is far longer, or a value far deeper, than the writers allow';
  // Every reader (status block, checkpoint, resume plan) indexes these entries: one bad entry would throw in all of them.
  if (!r.tasks.every((t) => isPlainObject(t) && isStr(t.id) && t.id !== '' && t.id.length <= MAX_TASK_ID && (t.done === undefined || typeof t.done === 'boolean'))) return 'bad task';
  if (!r.history.every(isPlainObject)) return 'bad history entry';
  // The status block prints these: an object or array where text belongs would throw in renderStatusBlock (#1010). `round` is a number from every writer
  // (0 by default, `--round R` through intOption); a string is tolerated input; maxMinutes a number or null (normaliseInFlight); the rest text or null.
  if (!isStrOrNull(r.next) || !isStrOrNull(r.detail) || !isStrOrNull(r.head)) return 'bad next/detail/head';
  if (!(r.round == null || isStr(r.round) || typeof r.round === 'number')) return 'bad round';
  if (r.inFlight != null) {
    const f = r.inFlight;
    if (!isPlainObject(f)) return 'bad inFlight';
    if (!isStrOrNull(f.kind) || !isStrOrNull(f.host) || !isStrOrNull(f.startedAt) || !(f.maxMinutes == null || typeof f.maxMinutes === 'number')) return 'bad inFlight field';
  }
  if (r.heartbeat != null) {
    if (!isPlainObject(r.heartbeat)) return 'bad heartbeat';
    if (!isStrOrNull(r.heartbeat.host) || !isStrOrNull(r.heartbeat.at)) return 'bad heartbeat field';
  }
  if (r.claimed !== undefined && !(Array.isArray(r.claimed) && r.claimed.length <= 50 && r.claimed.every((n) => Number.isInteger(n) && n > 0))) return 'bad claimed';
  // `proofs` is optional too (only a merge of a repo with verify.deferrable_steps writes it).
  if (r.proofs !== undefined) {
    const why = proofsProblem(r.proofs);
    if (why) return `bad proofs: ${why}`;
  }
  // `cost` is optional: a record from before cost attribution has none.
  return costShapeProblem(r.cost);
}

// Never throws. `body` is a comment body the caller already knows is viewer-authored. Only a body that STARTS with the
// summary marker is a summary: a quoted marker (or a forged record) elsewhere is not. The LAST record marker wins.
export function decodeRecord(body) {
  if (typeof body !== 'string' || !body.startsWith(MARKERS.summary)) return { status: 'absent' };
  const matches = [...body.matchAll(RECORD_MARKER)];
  if (matches.length === 0) return { status: 'legacy' };
  let record;
  try {
    record = unpackJson(matches.at(-1)[1]);
  } catch {
    return { status: 'invalid' };
  }
  if (isPlainObject(record) && Number.isInteger(record.v) && record.v > RECORD_VERSION) return { status: 'unsupported' };
  return shapeProblem(record) ? { status: 'invalid' } : { status: 'ok', record };
}

// Why this record does not belong to the live PR (empty = it does). `head` is not compared: it only informs.
export function bindRecord(record, { repo, pr, branch }) {
  const reasons = [];
  const check = (what, recorded, live) => {
    if (live !== undefined && recorded !== live) reasons.push(`${what}: the record says ${JSON.stringify(recorded)}, the PR is ${JSON.stringify(live)}`);
  };
  check('repo', record.repo, repo);
  check('pr', record.pr, pr);
  check('branch', record.branch, branch);
  return reasons;
}

// The ONE decision both callers (baseRecordFor, recordForOutcome) share on a record that may not match the live PR:
//  - { record, warnings: [] }: it belongs to this PR;
//  - { record: <it, repo set to the live slug>, warnings: [moved] }: the repo is the ONLY mismatch (same pr and branch), so the repo was renamed or
//    transferred and this is still the PR's own summary comment: every field (booked cost, sessions, step, resumed ...) is carried over (#641);
//  - { record: null, warnings: [does not belong] }: another PR / branch (or no recorded repo to compare): the caller starts a fresh record.
// `live.repoName` (optional, a caller that has gh): slug -> the name GitHub answers for it (a renamed repository's old slug redirects). With it, a repo-only mismatch is a rename only when the answer is the
// live slug (a record copied from another repository's PR with the same number and branch is not: it is replaced, #1043); a lookup that fails adopts as before, with a warning.
export function adoptRecord(record, live) {
  const reasons = bindRecord(record, live);
  if (reasons.length === 0) return { record, warnings: [] };
  const repoOnly = reasons.length === 1 && reasons[0].startsWith('repo:') && typeof record.repo === 'string' && record.repo !== '';
  if (repoOnly) {
    const warnings = [];
    if (typeof live.repoName === 'function' && record.repo.toLowerCase() !== String(live.repo).toLowerCase()) {
      let name;
      try {
        if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(record.repo)) throw new Error('not a slug');
        name = String(live.repoName(record.repo)).trim();
      } catch {
        warnings.push(`could not confirm that ${JSON.stringify(record.repo)} is this repository renamed: carried the run record over unchecked`);
      }
      if (name !== undefined && name.toLowerCase() !== String(live.repo).toLowerCase()) {
        return { record: null, warnings: [`the existing run record does not belong to this PR (repo: the record says ${JSON.stringify(record.repo)}, which GitHub does not say was renamed to ${JSON.stringify(live.repo)}); started a new one`] };
      }
    }
    return { record: { ...record, repo: live.repo }, warnings: [...warnings, `the repo moved (the run record said ${JSON.stringify(record.repo)}, the PR is in ${JSON.stringify(live.repo)}): carried the run record over`] };
  }
  return { record: null, warnings: [`the existing run record does not belong to this PR (${reasons.join('; ')}); started a new one`] };
}

const text = (v, max) => clip(String(v ?? '').trim(), max);

// ---- verify proofs (T2): where each deferrable verify step was proved when the PR merged -----------------------------------
// [{ step, source: 'local' }] (the Mac ran it) or [{ step, source: 'ci', run: { id, attempt, jobId, workflow, job, url } }] (GitHub's run
// vouched for it). Written by `P merge` from its live gate evaluation; display + audit (the append-only ci-proof-used event is the copy
// that survives a rewritten record).
// MAX_PROOFS / MAX_PROOF_STEP (defined in config.mjs, the vendored module) are the one source of the limits: config validation (verify.deferrable_steps, verify.ci_proof) enforces
// them too, so a config the validator accepts can never produce proofs this record refuses (merge would then refuse forever).
export { MAX_PROOFS, MAX_PROOF_STEP };
const PROOF_STEP = new RegExp(`^[A-Za-z0-9._:-]{1,${MAX_PROOF_STEP}}$`);
const RUN_COUNTERS = ['id', 'attempt', 'jobId'];

function proofProblem(p) {
  if (!isPlainObject(p) || !isStr(p.step) || !PROOF_STEP.test(p.step)) return 'bad step name';
  if (p.source === 'local') return p.run === undefined ? null : 'a local proof names no run';
  if (p.source !== 'ci') return 'unknown source';
  const r = p.run;
  if (!isPlainObject(r)) return 'a ci proof needs a run';
  if (!RUN_COUNTERS.every((k) => Number.isInteger(r[k]) && r[k] > 0)) return 'run id, attempt and jobId must be positive whole numbers';
  if (!['workflow', 'job', 'url'].every((k) => isStr(r[k]) && r[k] !== '')) return 'run workflow, job and url must be text';
  return null;
}

export function proofsProblem(proofs) {
  if (!Array.isArray(proofs)) return 'proofs is not a list';
  if (proofs.length > MAX_PROOFS) return `more than ${MAX_PROOFS} proofs`;
  for (const p of proofs) {
    const why = proofProblem(p);
    if (why) return why;
  }
  return null;
}

// A NEW, trimmed copy; throws (naming the problem) on anything malformed, so a bad proof can never be recorded half-way.
export function normaliseProofs(proofs) {
  const why = proofsProblem(proofs);
  if (why) throw new Error(`proofs: ${why}`);
  return proofs.map((p) => (p.source === 'local'
    ? { step: p.step, source: 'local' }
    : {
      step: p.step, source: 'ci',
      run: {
        id: p.run.id, attempt: p.run.attempt, jobId: p.run.jobId,
        workflow: clip(p.run.workflow, LIMITS.title), job: clip(p.run.job, LIMITS.title), url: clip(p.run.url, LIMITS.text),
      },
    }));
}

// "<step> proof: GitHub run <id> attempt <n>" or "<step> proof: Mac".
export const proofLine = (p) => `${line(p.step)} proof: ${p.source === 'ci' ? `GitHub run ${p.run.id} attempt ${p.run.attempt}` : 'Mac'}`;

function normaliseTask(t, previous) {
  if (!isPlainObject(t) || t.id === undefined || t.id === null || String(t.id) === '') throw new Error('a task needs an id');
  if (String(t.id).length > MAX_TASK_ID) throw new Error(`task id ${JSON.stringify(String(t.id).slice(0, 20))}… is longer than ${MAX_TASK_ID} characters`);
  return {
    id: String(t.id),
    title: text(t.title ?? previous?.title, LIMITS.title),
    spec: text(t.spec ?? previous?.spec, LIMITS.spec),
    done: t.done === undefined ? previous?.done === true : t.done === true,
  };
}

function normaliseInFlight(v) {
  if (v === null) return null;
  if (!isPlainObject(v) || !isStr(v.kind) || v.kind === '') throw new Error('inFlight needs a kind');
  return {
    kind: v.kind,
    host: String(v.host ?? ''),
    startedAt: String(v.startedAt ?? ''),
    maxMinutes: Number.isFinite(v.maxMinutes) ? v.maxMinutes : null,
  };
}

// Returns a NEW record. `patch` keys (all optional): step, outcome, next, detail, head, request, tasks (the full list,
// done kept for ids it omits `done` for), done (ids to mark done), verify, round, mergeSha, inFlight (object | null),
// agentLogLine, cliVersion, claimed ([issue numbers] the in-progress claim labelled, merged into the list), proofs ([{step, source: 'local'} | {step, source: 'ci', run: {id, attempt, jobId, workflow, job, url}}], replaces the list; set by `P merge`), cost ({entry: {phase, role, input, output, cacheRead, cacheWrite, usd, byPrice?, priceTable?}, retries: n to add, sessions: [ids], guardBlocks: n | null, guardBySession: {id: n}; see run-cost.mjs), resumed ({at, host, head}: a run taken over by `ship resume`; set once, never cleared). Every call stamps the heartbeat and appends a history entry (capped, oldest dropped).
export function applyCheckpoint(record, patch, { host, now }) {
  const next = structuredClone(record);
  if (patch.step !== undefined) {
    if (!STEPS.includes(patch.step)) throw new Error(`unknown step ${JSON.stringify(patch.step)}`);
    next.step = patch.step;
  }
  if (patch.outcome !== undefined) {
    if (patch.outcome !== null && !OUTCOMES.includes(patch.outcome)) throw new Error(`unknown outcome ${JSON.stringify(patch.outcome)}`);
    next.outcome = patch.outcome;
  }
  if (patch.next !== undefined) next.next = text(patch.next, LIMITS.text);
  if (patch.detail !== undefined) next.detail = text(patch.detail, LIMITS.text);
  if (patch.head !== undefined) next.head = patch.head === null ? null : String(patch.head);
  if (patch.request !== undefined) next.request = text(patch.request, LIMITS.request);
  if (patch.tasks !== undefined) {
    if (!Array.isArray(patch.tasks)) throw new Error('tasks must be a list');
    if (patch.tasks.length > LIMITS.tasks) throw new Error(`at most ${LIMITS.tasks} tasks`);
    const before = new Map(next.tasks.map((t) => [t.id, t]));
    next.tasks = patch.tasks.map((t) => normaliseTask(t, before.get(String(t?.id))));
  }
  if (patch.done !== undefined) {
    const ids = new Set(patch.done.map(String));
    for (const id of ids) if (!next.tasks.some((t) => t.id === id)) throw new Error(`unknown task id ${JSON.stringify(id)}`);
    next.tasks = next.tasks.map((t) => (ids.has(t.id) ? { ...t, done: true } : t));
  }
  if (patch.verify !== undefined) next.verify = patch.verify;
  if (patch.round !== undefined) next.round = patch.round;
  if (patch.mergeSha !== undefined) next.mergeSha = patch.mergeSha;
  if (patch.inFlight !== undefined) next.inFlight = normaliseInFlight(patch.inFlight);
  // clipped like the other free text: `P summary --outcome` pipes are escaped to 6 characters each, and decode refuses a field over MAX_FIELD_CHARS (#1024)
  if (patch.agentLogLine !== undefined) next.agentLogLine = patch.agentLogLine == null ? null : clip(String(patch.agentLogLine), LIMITS.request);
  if (patch.proofs !== undefined) next.proofs = normaliseProofs(patch.proofs);
  // the issues `P issues claim` labelled in-progress (a union, never shrinks): `P summary` removes the label from these even when the PR body no longer names them
  if (patch.claimed !== undefined) next.claimed = [...new Set([...(next.claimed ?? []), ...patch.claimed.filter((n) => Number.isInteger(n) && n > 0)])].sort((a, b) => a - b).slice(0, 50);
  if (patch.cliVersion !== undefined) next.cliVersion = patch.cliVersion;
  if (patch.cost != null) {
    if (!isPlainObject(patch.cost)) throw new Error('cost must be an object');
    next.cost = applyCostPatch(next.cost, patch.cost);
  }
  // A resumed record stays resumed: `null` / absent never clears it (only a record made fresh can lack it).
  if (patch.resumed != null) {
    if (!isPlainObject(patch.resumed)) throw new Error('resumed must be {at, host, head}');
    next.resumed = { at: String(patch.resumed.at ?? ''), host: String(patch.resumed.host ?? ''), head: String(patch.resumed.head ?? '') };
  }

  const at = new Date(now).toISOString();
  next.heartbeat = { host: String(host ?? ''), at };
  next.history = [...next.history, { step: next.step, head: next.head, host: next.heartbeat.host, at }].slice(-LIMITS.history);
  return next;
}

// The record to write when `P summary` / `P comment --kind summary` ends a run. An existing record is kept (and updated)
// when it belongs to this PR, or when only the repo differs (a rename / transfer: kept whole, bound to the live slug, adoptRecord);
// otherwise a fresh one is made from what the caller knows. An outcome that is not in
// OUTCOMES is still shown in the comment, but never enters the record: it only adds a warning.
export function recordForOutcome(existing, { repo, pr, branch, baseRef, head, outcome, detail, agentLogLine, host, now, repoName }) {
  const warnings = [];
  let base = existing;
  let carriedResumed = null;
  if (base) {
    const adopted = adoptRecord(base, { repo, pr, branch, repoName });
    warnings.push(...adopted.warnings);
    if (!adopted.record) carriedResumed = base.resumed ?? null; // (a branch rename must not clear the merge gate's resumed mark: it is still this PR's summary comment)
    base = adopted.record;
  }
  base ??= emptyRecord({ repo, pr, branch, baseRef });
  const patch = {};
  if (carriedResumed) patch.resumed = carriedResumed;
  if (head) patch.head = head;
  if (agentLogLine !== undefined) patch.agentLogLine = agentLogLine;
  // (the run's sessions and guard-deny counts are cost bookings, posted by `P summary`; the record's cost section is never written here)
  if (OUTCOMES.includes(outcome)) {
    patch.outcome = outcome;
    patch.step = OUTCOME_STEP[outcome];
    patch.next = OUTCOME_NEXT[outcome];
    patch.detail = detail ?? '';
    patch.inFlight = null;
  } else {
    warnings.push(`unknown outcome ${JSON.stringify(String(outcome).slice(0, 60))}: shown in the comment, not recorded`);
  }
  return { record: applyCheckpoint(base, patch, { host, now }), warnings };
}

// ---- the status block (what a person sees at the top of the summary comment) ------------------

// `cost` (a prCost result) is the cost to show: `bookings` shows the replay of the append-only bookings, `legacy` (or left out) the record's own cost section. An unavailable cost
// shows as one line saying so, never an error: a display must not make a write fail.
export function renderStatusBlock(record, { cost } = {}) {
  const r = record;
  const head = r.head ? `\`${line(String(r.head).slice(0, 7)).replace(/`/g, "'")}\`` : '—';
  const done = (r.tasks ?? []).filter((t) => t.done === true).length;
  const total = (r.tasks ?? []).length;
  const f = r.inFlight;
  const out = [
    STATUS_START,
    '### Pipeline run status',
    '',
    `- **Step:** ${line(r.step)} · **Outcome:** ${r.outcome ? line(r.outcome) : 'running'}`,
    `- **Next:** ${r.next ? line(r.next, LIMITS.text) : '—'}`,
    `- **Head:** ${head} · **Round:** ${line(r.round ?? 0, LIMITS.text)}${total ? ` · **Tasks:** ${done}/${total} done` : ''}`,
  ];
  if (f) out.push(`- **In flight:** ${line(f.kind, LIMITS.text)} on ${line(f.host, LIMITS.text)} since ${line(f.startedAt, LIMITS.text)}${f.maxMinutes ? ` (max ${line(f.maxMinutes, LIMITS.text)} min)` : ''}`);
  for (const p of Array.isArray(r.proofs) ? r.proofs : []) out.push(`- ${proofLine(p)}`);
  if (cost?.unavailable !== undefined) out.push(`- cost unavailable: ${line(cost.unavailable, 200)}`);
  else out.push(...costLines(cost?.mode === 'bookings' ? cost.cost : r.cost));
  if (r.detail) out.push(`- **Detail:** ${line(r.detail, LIMITS.text)}`);
  out.push(
    `- **Host:** ${r.heartbeat?.host ? line(r.heartbeat.host) : '—'} · **Heartbeat:** ${r.heartbeat?.at ? line(r.heartbeat.at) : '—'}`,
    STATUS_END,
  );
  return out.join('\n');
}
