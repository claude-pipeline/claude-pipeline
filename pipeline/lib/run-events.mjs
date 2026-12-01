// Run events: append-only evidence that must outlive the editable run record (the rollback target, a rollback that
// began, the incident it opened, and that a run was taken over from an earlier session: `run-resumed`, which the merge gate reads beside the run record). Each event is its OWN PR comment, created once and never edited, so no later writer
// can erase it. Only comments the viewer wrote that START with an event marker count; a quoted marker is not an event.
import { line } from './render.mjs';
import { applyCostPatch, costMoneyProblem, costShapeProblem, emptyCost } from './run-cost.mjs';
import { packJson, unpackJson } from './run-record.mjs';

export const EVENT_KINDS = Object.freeze(['prod-before', 'rollback-intent', 'rollback-result', 'recovery-reported', 'ci-proof-used', 'hold-lifted', 'hold-lift-deleted', 'hold-lift-aborted', 'run-resumed', 'cost-booking']);

const EVENT_ID = /^[A-Za-z0-9._-]{1,64}$/;
const EVENT_START = /^<!-- claude-pipeline:event:([a-z-]+):([A-Za-z0-9._-]{1,64}) -->/;
const EVENT_DATA = /<!-- claude-pipeline:event-data:([A-Za-z0-9+/=]+) -->/g;

export function renderEvent(kind, id, sentence, data) {
  if (!EVENT_KINDS.includes(kind)) throw new Error(`unknown event kind ${JSON.stringify(kind)}`);
  if (!EVENT_ID.test(String(id))) throw new Error(`bad event id ${JSON.stringify(id)}: letters, digits, . _ - only`);
  return [
    `<!-- claude-pipeline:event:${kind}:${id} -->`,
    '',
    line(sentence, 300),
    '',
    `<!-- claude-pipeline:event-data:${packJson(data ?? {})} -->`,
  ].join('\n');
}

// null unless the body STARTS with an event marker of a known kind. dataStatus says whether the payload could be read.
export function parseEvent(body) {
  if (typeof body !== 'string') return null;
  const m = EVENT_START.exec(body);
  if (!m || !EVENT_KINDS.includes(m[1])) return null;
  const [kind, id] = [m[1], m[2]];
  const rest = body.slice(m[0].length);
  const cut = rest.indexOf('<!-- claude-pipeline:event-data:');
  const sentence = (cut < 0 ? rest : rest.slice(0, cut)).trim();
  const matches = [...body.matchAll(EVENT_DATA)];
  if (matches.length === 0) return { kind, id, sentence, data: null, dataStatus: 'absent' };
  try {
    return { kind, id, sentence, data: unpackJson(matches.at(-1)[1]), dataStatus: 'ok' };
  } catch {
    return { kind, id, sentence, data: null, dataStatus: 'invalid' };
  }
}

// ---- cost bookings (`P cost`, `P summary`): one never-edited comment per booking; the PR's cost is the replay of them (run-cost.mjs#prCost) ----------------------------------

const COST_BOOKING_START = '<!-- claude-pipeline:event:cost-booking:';
const PR_NODE_MAX = 100;
const isPr = (v) => Number.isInteger(v) && v > 0;
const isNode = (v) => typeof v === 'string' && v !== '' && v.length <= PR_NODE_MAX;
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// A comment of the viewer's whose body STARTS with the cost-booking marker text: a booking, or a damaged one. (Another author's comment and a quoted marker are neither.)
export const isBookingComment = (c, viewer) => c?.user?.login === viewer && typeof c.body === 'string' && c.body.startsWith(COST_BOOKING_START);

// Why `data` (a cost-booking event's payload: a cost patch {entry?, transcript?, retries?, sessions?, guardBlocks?, guardBySession?} plus the booking's own `id`, the PR's number `pr` and node id
// `prNode`, and on a PR's first booking `baseDecision`) is no booking, or null when it is one. Beyond the identity and the decision's shape, the check is a dry run through the replay's own
// arithmetic, so a payload that passes here can never fail later in a replay. Never carries a top-level `hold` (hold.mjs reads any event with a string `hold`).
// `baseDecision`: { kind: 'base', cost } (a frozen copy of the PR's legacy cost, which must pass the strict money check), { kind: 'empty' } or { kind: 'unknown', why }.
export function costBookingProblem(data, id) {
  if (!isPlain(data)) return 'the payload is not an object';
  if (typeof data.id !== 'string' || !EVENT_ID.test(data.id)) return 'the payload has no usable id';
  if (id !== undefined && data.id !== id) return 'the payload id is not the comment id';
  if (!isPr(data.pr)) return 'the payload has no usable PR number';
  if (!isNode(data.prNode)) return 'the payload has no usable PR node id';
  if ('hold' in data) return 'the payload carries a hold';
  if (data.entry !== undefined && !isPlain(data.entry)) return 'the entry is not an object';
  const d = data.baseDecision;
  if (d !== undefined) {
    if (!isPlain(d)) return 'the base decision is not an object';
    if (d.kind === 'base') {
      if (!isPlain(d.cost)) return 'the base decision carries no cost';
      const bad = costMoneyProblem(d.cost);
      if (bad) return `the frozen base is not usable (${bad})`;
    } else if (d.kind === 'unknown') {
      if (typeof d.why !== 'string' || d.why.length > 200) return 'the base decision has no usable reason';
    } else if (d.kind !== 'empty') return 'the base decision has an unknown kind';
  }
  // a booking does something: an entry (with its transcript, which only means anything beside it), a retry, sessions or guard denies; a base decision only starts the replay (every first booking has one), so it proves nothing; anything else would replay as a silent zero
  if (data.transcript !== undefined && data.entry === undefined) return 'the booking has a transcript but no entry';
  if (data.guardBySession !== undefined && typeof data.guardBlocks !== 'number') return 'the booking has per-session guard counts but no guardBlocks total';
  // P summary books guardBlocks as the sum of the full per-session map, so a map that does not add up to the total was edited (the replay would show the map's sum)
  if (isPlain(data.guardBySession) && typeof data.guardBlocks === 'number' && Object.values(data.guardBySession).reduce((a, v) => a + (Number(v) || 0), 0) !== data.guardBlocks) return 'the per-session guard counts do not add up to guardBlocks';
  if (['entry', 'retries', 'sessions', 'guardBlocks'].every((k) => data[k] === undefined)) return 'the booking does nothing';
  try {
    const bad = costShapeProblem(applyCostPatch(emptyCost(), data, { evict: false, mergeGuard: true }));
    if (bad) return `the booking makes a cost section nothing can read (${bad})`;
  } catch (err) {
    return String(err?.message ?? err).slice(0, 120);
  }
  return null;
}

// ONE classification for the poster and every reader. Walks the comments in comment-id order:
//  - not the viewer's, or not starting with the cost-booking marker: ignored (never corrupt);
//  - the viewer's, its payload decodes and carries a well-formed `pr` and `prNode` of which either differs from this PR's: FOREIGN (a copy of another PR's booking), skipped with a warning. This is
//    decided before the duplicate check and before the rest of the shape check: a damaged copy of another PR's booking is not this PR's problem;
//  - the viewer's, and the payload does not decode, or lacks a well-formed pr / prNode, or fails costBookingProblem (a damaged marker too): CORRUPT;
//  - the rest: LOCAL, deduplicated by booking id (the lowest comment id wins).
// -> { local: [{ id, commentId, data }], foreign: [commentId], corrupt: [reason], warnings }. `prNode` is this PR's live node id (a string). Never throws.
export function classifyBookings({ comments, viewer, pr, prNode }) {
  const out = { local: [], foreign: [], corrupt: [], warnings: [] };
  const seen = new Set();
  const mine = (Array.isArray(comments) ? comments : []).filter((c) => isBookingComment(c, viewer)).sort((a, b) => Number(a.id) - Number(b.id));
  for (const c of mine) {
    const ev = parseEvent(c.body);
    if (ev?.kind !== 'cost-booking') {
      out.corrupt.push(`comment ${c.id}: the booking marker is damaged`);
      continue;
    }
    const d = ev.dataStatus === 'ok' ? ev.data : null;
    if (isPlain(d) && isPr(d.pr) && isNode(d.prNode) && (d.pr !== pr || d.prNode !== prNode)) {
      out.foreign.push(c.id);
      out.warnings.push(`comment ${c.id}: a cost booking of another PR (copied?)`);
      continue;
    }
    if (seen.has(ev.id)) continue;
    const problem = ev.dataStatus === 'ok' ? costBookingProblem(ev.data, ev.id) : `the payload is ${ev.dataStatus}`;
    if (problem !== null) {
      out.corrupt.push(`comment ${c.id}: ${problem}`);
      continue;
    }
    seen.add(ev.id);
    out.local.push({ id: ev.id, commentId: c.id, data: ev.data });
  }
  return out;
}

// Always a new comment: this never calls upsertComment, so a second event can never rewrite a first one.
export function postEvent(gh, pr, kind, id, sentence, data) {
  return gh.createComment(pr, renderEvent(kind, id, sentence, data));
}

// The merge gate's read of "this run was resumed" from the append-only side: a run-resumed event THE VIEWER wrote (any head: a resumed run stays
// resumed) counts; another author's comment, or a quoted marker, does not (parseEvent wants the marker at the very start). Never throws:
// { resumed, event, unreadable }. `unreadable` (a reason) means the answer is unknown and the caller must fail CLOSED, like an unreadable run record.
export function readResumedEvidence(gh, pr) {
  try {
    const me = gh.viewer();
    const found = gh.listComments(pr).map((c) => ({ c, ev: parseEvent(c.body) })).find(({ c, ev }) => ev?.kind === 'run-resumed' && c.user?.login === me);
    return { resumed: found !== undefined, event: found?.ev ?? null, unreadable: null };
  } catch (err) {
    return { resumed: false, event: null, unreadable: `the run-resumed events could not be read (${String(err?.message ?? err).slice(0, 200)})` };
  }
}
