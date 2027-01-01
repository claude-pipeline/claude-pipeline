// The PR's cost as the append-only `cost-booking` comments say it (#958, #1003), with ONE reader every display uses (`prCost`), the decision a PR's FIRST booking carries about its legacy cost
// (`legacyBase`) and the one writer of a booking (`postCostBooking`, shared by `P cost` and `P summary`).
// Two modes, decided by the comment list alone: Mode L (no local and no corrupt booking: the cost is what the run record's cost section says, as before bookings existed) and Mode B (at least one
// local booking: the earliest one froze the legacy cost, every local booking is replayed on top, the run record's cost section is never read for cost again). Display only: never decides anything.
import { randomUUID } from 'node:crypto';
import { EXIT } from './cli.mjs';
import { GhError } from './proc.mjs';
import { MARKERS } from './render.mjs';
import { applyCostPatch, costMoneyProblem, costReport, emptyCost, costShapeProblem } from './run-cost.mjs';
import { classifyBookings, costBookingProblem, isBookingComment, parseEvent, renderEvent } from './run-events.mjs';
import { decodeRecord } from './run-record.mjs';
import { DRIFT } from './run-progress.mjs';

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
// Key-sorted JSON: two cost sections are "the same" when this text is.
const canon = (v) => JSON.stringify(v, (k, x) => (isPlain(x) ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));
const sayErr = (err) => String(err?.message ?? err).slice(0, 200);

const RECORD_TEXT = 'claude-pipeline:record:';
const RECORD_MARKER = /<!-- claude-pipeline:record:([A-Za-z0-9+/=]+) -->/g;
const ownSummaries = (comments, viewer) => (Array.isArray(comments) ? comments : [])
  .filter((c) => c?.user?.login === viewer && typeof c.body === 'string' && c.body.startsWith(MARKERS.summary))
  .sort((a, b) => Number(a.id) - Number(b.id));
// The LAST record-marker text of a body is not one the decoder reads (`record:!!!!`, or a valid marker followed by a damaged one): decodeRecord alone would call such a body readable or "legacy".
const lastMarkerDamaged = (body) => {
  const at = body.lastIndexOf(RECORD_TEXT);
  if (at < 0) return false;
  const last = [...body.matchAll(RECORD_MARKER)].at(-1);
  return last === undefined || last.index + '<!-- '.length !== at;
};

// What a PR's first booking says about its legacy cost (the run record's cost section), read from EVERY viewer-authored summary comment, not only the newest:
//   { kind: 'base', cost }  one distinct own cost section that passes the strict money check (a frozen deep copy)
//   { kind: 'empty' }       nothing to carry over
//   { kind: 'unknown', why } the legacy cost cannot be trusted (a damaged or newer record, two different own sections, an unusable section)
// -> { baseDecision, warnings }. A copy of another PR's summary is ignored (with a warning): it never suppresses an older own record. A record with NO cost section beside the own one is ignored too: the
// writers turn a copied summary into a fresh own record without cost, and two racing first upserts can leave a duplicate.
// `live` = { repo, branch, repoId, repoIdOf } of the PR: a record of this number naming THIS repository (case-insensitively) is the PR's own whatever its branch (an old record has none, a PR's branch can be renamed: as `stats rounds` binds);
// one naming ANOTHER repository counts only with this PR's branch (or none: an old record has no branch) AND when `repoIdOf(slug)` (the id GitHub answers for the old slug, which redirects a renamed repository) is this repository's `repoId`: else it is a copy. The ids, never
// the names: a name read now can differ from `repo`, read earlier (renamed back in between). A cost section with no repo to decide
// with makes the base unknown. -> { refused } (nothing is decided) when that lookup fails or answers no id: a guess would freeze a copied balance.
export function legacyBase(comments, viewer, pr, live = {}) {
  const warnings = [];
  const unknown = (why) => ({ baseDecision: { kind: 'unknown', why: String(why).slice(0, 200) }, warnings });
  const sections = [];
  let copies = 0;
  let owned = 0;
  for (const c of ownSummaries(comments, viewer)) {
    if (!c.body.includes(RECORD_TEXT)) continue; // a marker-free legacy summary holds no cost
    const d = decodeRecord(c.body);
    if (d.status !== 'ok' || lastMarkerDamaged(c.body)) return unknown(`comment ${c.id}: the run record cannot be read (${d.status === 'ok' ? 'its last record marker is damaged' : d.status})`);
    const hasCost = d.record.cost !== undefined && d.record.cost !== null;
    const copy = () => {
      copies += 1;
      warnings.push(`comment ${c.id}: a run record of another PR (copied?) is ignored`);
    };
    if (d.record.pr !== pr) { copy(); continue; }
    const recRepo = typeof d.record.repo === 'string' ? d.record.repo : '';
    if (recRepo === '' && live.repo !== undefined) {
      if (hasCost) return unknown(`comment ${c.id}: the run record names no repository, so it cannot be told from a copy`);
      copy();
      continue;
    }
    if (live.repo !== undefined && recRepo.toLowerCase() !== String(live.repo).toLowerCase()) {
      // another repository: a rename keeps the PR number (and the branch, when the record has one); GitHub then answers the old slug with the same repository
      if (live.branch !== undefined && d.record.branch !== undefined && d.record.branch !== '' && d.record.branch !== live.branch) { copy(); continue; }
      if (hasCost) {
        let id;
        try {
          if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(recRepo) || typeof live.repoIdOf !== 'function') throw new Error('no lookup');
          id = Number(String(live.repoIdOf(recRepo)).trim());
          if (!Number.isSafeInteger(id) || id < 1) throw new Error('no id');
        } catch {
          return { refused: `could not confirm that ${recRepo} is this repository renamed`, warnings };
        }
        if (id !== live.repoId) { copy(); continue; }
      }
    }
    owned += 1;
    if (hasCost) sections.push(d.record.cost);
  }
  const distinct = [...new Set(sections.map(canon))];
  if (distinct.length > 1) return unknown('the run records of this PR hold different cost sections (ambiguous)');
  if (distinct.length === 0) {
    if (copies > 0 && owned === 0) warnings.push('only copies of other PRs\' run records were found: no legacy cost');
    return { baseDecision: { kind: 'empty' }, warnings };
  }
  const bad = costMoneyProblem(sections[0]);
  if (bad) return unknown(`the run record's cost section is not usable (${bad})`);
  return { baseDecision: { kind: 'base', cost: structuredClone(sections[0]) }, warnings };
}


// The `prNode` every reader hands to `prCost`, read by the route the writer (postCostBooking) uses: the path names the repository, so GH_REPO (which `gh pr view` follows) has no say (#2017).
// The function reads until it has an id, then keeps it. undefined when the id cannot be read or the reply comes from another server than the repository's (GH_HOST). Never throws.
export function prNodeReader(gh, pr) {
  let node;
  return () => {
    if (node !== undefined) return node;
    try {
      const { slug, host } = gh.repo();
      const live = gh.api('GET', `repos/${slug}/pulls/${pr}`);
      const answered = /^https?:\/\/([^/]+)\//i.exec(String(live?.html_url ?? ''))?.[1];
      if (answered && host && answered.toLowerCase() === host.toLowerCase()) node = live.node_id;
    } catch { /* unreadable: no id */ }
    return node;
  };
}

// The cost of a PR, the ONE reader every display uses. `prNode`: the PR's live node id, or a function returning it (called at most once, only when the viewer wrote at least one booking comment: a PR
// without one costs no read). -> { mode: 'legacy', warnings } (no booking: the caller shows the run record's own cost section, as main does) | { mode: 'bookings', cost, contributions: Map<id, totals>, warnings }
// | { unavailable: <why>, warnings }. A number that cannot be trusted is never a smaller total. Never throws.
export function prCost({ comments, viewer, pr, prNode, complete = true }) {
  const warnings = [];
  const unavailable = (why) => ({ unavailable: why, warnings });
  try {
    if (complete === false) return unavailable('the comment list is incomplete (cut by a page limit)');
    const list = Array.isArray(comments) ? comments : [];
    let node;
    if (list.some((c) => isBookingComment(c, viewer))) {
      try {
        node = typeof prNode === 'function' ? prNode() : prNode;
      } catch { node = undefined; }
      if (typeof node !== 'string' || node === '') return unavailable('the PR\'s node id could not be read, so its cost bookings cannot be told from copies');
    }
    const cls = classifyBookings({ comments: list, viewer, pr, prNode: node });
    warnings.push(...cls.warnings);
    if (cls.corrupt.length > 0) return unavailable(`a cost booking could not be read (${cls.corrupt[0]}); deleting a damaged booking takes its spend out of the total (book it again by hand if the amount is known); if it was the PR's FIRST booking, the cost stays unavailable for good`);
    if (cls.local.length === 0) return { mode: 'legacy', warnings };
    const first = cls.local[0].data.baseDecision;
    if (first === undefined) return unavailable('the first booking carries no base decision');
    if (first.kind === 'unknown') return unavailable(`the legacy cost was not trustworthy when the first booking was made (${first.why})`);
    let cost = first.kind === 'base' ? structuredClone(first.cost) : emptyCost();
    const contributions = new Map();
    const guardFull = {}; // the full per-session guard map of the replay (the stored one keeps the last 20 only, as main's setGuardBlocks does)
    for (const { id, data } of cls.local) {
      const was = cost.total;
      cost = applyCostPatch(cost, data, { evict: false, mergeGuard: true, guardFull });
      const d = (k) => (Number(cost.total[k]) || 0) - (Number(was?.[k]) || 0);
      contributions.set(id, { usd: Math.round(d('usd') * 1e6) / 1e6, input: d('input'), output: d('output'), cacheRead: d('cacheRead'), cacheWrite: d('cacheWrite') });
    }
    const bad = costShapeProblem(cost);
    if (bad) return unavailable(`the cost bookings could not be added up (${bad})`);
    // Old-CLI drift (a warning, never part of the number): the newest own record that holds a cost section no longer matches what the first booking froze.
    const newest = ownSummaries(list, viewer).map((c) => decodeRecord(c.body)).filter((d) => d.status === 'ok' && d.record.pr === pr && d.record.cost != null).at(-1);
    if (newest && (first.kind === 'empty' || canon(newest.record.cost) !== canon(first.cost))) warnings.push(DRIFT);
    return { mode: 'bookings', cost, contributions, warnings };
  } catch (err) {
    return unavailable(`the cost could not be added up (${sayErr(err).slice(0, 120)})`);
  }
}

// ---- posting a booking ---------------------------------------------------------------------------------------------

const LOOKS = 4;
const LOOK_DELAY_MS = 1000;
const sleepSync = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const MAX_BODY = 65000; // GitHub refuses a comment over 65,536 characters
const sentenceOf = (patchCost) => (patchCost.entry
  ? `Cost booked: ${patchCost.entry.phase} / ${patchCost.entry.role}${patchCost.entry.round !== undefined ? `, round ${patchCost.entry.round}` : ''}, ${patchCost.transcript ? `transcript total so far $${patchCost.entry.usd} (the PR's cost adds only what it gained since its last booking)` : `$${patchCost.entry.usd}`}. Never edited: the PR's cost adds these comments up.`
  : patchCost.guardBlocks !== undefined ? "Cost booking: the guard-deny counts and sessions of this run. Never edited: the PR's cost adds these comments up."
    : "Cost booking: a retry or a session. Never edited: the PR's cost adds these comments up.");
const callOf = (entry, added) => (entry === undefined || added === undefined ? null : { ...added, phase: entry.phase, role: entry.role, ...(entry.round !== undefined ? { round: entry.round } : {}) });

// Books `patchCost` ({ entry?, transcript?, retries?, sessions?, guardBlocks?, guardBySession? }) for PR `pr` as its own never-edited comment. -> { exitCode, output: { ok, recorded, id?, confirmed?, outcome?, call, cost, warnings } }:
// nothing posted (exit 1, ok false) when a pre-post read fails, the PR's summary holds a record from a newer CLI, the booking is malformed or too big; posted (ok true) with `confirmed: false` when the total could not be
// read back (do NOT book again); `outcome: 'unknown'` + id (exit 1) when the POST failed in a way that may have landed and the read-back does not show it.
// `expectNode` (the PR node id the review record holds) and `expectHost` (the server it was made on), each when the record has it: another PR under this number posts nothing (exit 2, `error: 'state-pr-mismatch'`).
export function postCostBooking(gh, pr, patchCost, { expectNode, expectHost } = {}) {
  const refused = (why, extra = []) => ({ exitCode: EXIT.FAILED, output: { ok: false, recorded: false, call: null, cost: null, warnings: [...extra, `not booked: ${why}`] } });
  let repo;
  let slug;
  let me;
  let view;
  try {
    repo = gh.repo();
    slug = repo.slug;
    me = gh.viewer();
    // the path names the repository, so GH_REPO (which `gh pr view` follows) has no say; the comment is then written to this very PR by its node id
    view = gh.api('GET', `repos/${slug}/pulls/${pr}`);
  } catch (err) {
    return refused(sayErr(err));
  }
  const prNode = view?.node_id;
  if (typeof prNode !== 'string' || prNode === '') return refused('the PR\'s node id could not be read');
  // The comments are listed by the repository's permanent id from the same reply: a name taken over since then cannot answer with another PR's.
  const repoId = view.base?.repo?.id;
  if (!Number.isSafeInteger(repoId) || repoId < 1) return refused('the PR\'s repository id could not be read');
  // `gh api` can answer from another server than the checkout's (GH_HOST): the comment would land there. A host that cannot be read on either side is no match.
  const host = /^https?:\/\/([^/]+)\//i.exec(String(view.html_url ?? ''))?.[1];
  if (!host || !repo.host || host.toLowerCase() !== repo.host.toLowerCase()) return refused(`gh api answers from ${host ?? 'an unknown host'}, but this checkout's repository is on ${repo.host ?? 'an unknown host'} (check GH_HOST)`);
  if ((expectNode !== undefined && prNode !== expectNode) || (expectHost !== undefined && expectHost.toLowerCase() !== repo.host.toLowerCase())) return { exitCode: EXIT.USAGE, output: { ok: false, recorded: false, error: 'state-pr-mismatch', call: null, cost: null, warnings: [] } };
  let comments;
  try {
    comments = gh.listComments(pr, { repoId });
  } catch (err) {
    return refused(sayErr(err));
  }
  if (ownSummaries(comments, me).some((c) => decodeRecord(c.body).status === 'unsupported')) return refused('the summary comment carries a run record from a newer pipeline version: update the pipeline CLI first');
  const warnings = [];
  const cls = classifyBookings({ comments, viewer: me, pr, prNode });
  warnings.push(...cls.warnings);
  let baseDecision;
  if (cls.local.length === 0) {
    const lb = legacyBase(comments, me, pr, { repo: slug, branch: view.head?.ref, repoId, repoIdOf: (old) => gh.apiText(`repos/${old}`, '.id') });
    if (lb.refused !== undefined) return refused(lb.refused, [...warnings, ...lb.warnings]);
    baseDecision = lb.baseDecision;
    warnings.push(...lb.warnings);
  }
  const id = randomUUID();
  let data = { ...patchCost, id, pr, prNode, ...(baseDecision === undefined ? {} : { baseDecision }) };
  const problem = costBookingProblem(data);
  if (problem !== null) return refused(problem, warnings);
  const sentence = sentenceOf(patchCost);
  const renders = (d) => {
    const body = renderEvent('cost-booking', id, sentence, d);
    if (body.length > MAX_BODY) return { body, why: 'too big' };
    const back = parseEvent(body);
    return back?.dataStatus === 'ok' && canon(back.data) === canon(JSON.parse(JSON.stringify(d))) ? { body } : { body, why: 'it does not read back as written' };
  };
  let out = renders(data);
  if (out.why === 'too big' && data.baseDecision?.kind === 'base') {
    // only the frozen base overflows (a 200-transcript ledger can): freeze "unknown" instead, so the PR reads unavailable (never a silently smaller total) and stays bookable
    data = { ...data, baseDecision: { kind: 'unknown', why: 'the legacy cost is too big to freeze' } };
    out = renders(data);
  }
  if (out.why !== undefined) return refused(out.why, warnings);
  // The outbound scan sees the rendered body only, and the booking's session ids and guard-count keys ride packed inside it: scan the logical payload (keys included) too, before anything is sent.
  try {
    gh.scanOutbound(() => [{ kind: 'body', text: out.body }, { kind: 'booking data', text: JSON.stringify(data) }]);
  } catch (err) {
    return refused(sayErr(err), warnings);
  }

  let postError = null;
  try {
    gh.createCommentOnNode(prNode, out.body);
  } catch (err) {
    // an error that is not gh's (the outbound scan, a usage error) was thrown BEFORE anything was sent: definitely not booked; a gh error may be a lost answer to a POST that landed
    if (!(err instanceof GhError)) return refused(sayErr(err), warnings);
    postError = err;
  }
  let after = null;
  let listError = null;
  const readBack = () => {
    try {
      const viewer = gh.viewer();
      after = { viewer, comments: gh.listComments(pr, { repoId }) };
      listError = null;
    } catch (err) {
      after = null;
      listError = err;
    }
    return after !== null && classifyBookings({ ...after, pr, prNode }).local.some((b) => b.id === id);
  };
  let visible = readBack();
  // A failed POST may have landed with only its answer lost, and GitHub's listing can lag a moment behind: look again a few times (up to 4 reads over ~3 s) before calling the outcome unknown.
  for (let look = 1; postError !== null && !visible && look < LOOKS; look += 1) {
    sleepSync(LOOK_DELAY_MS);
    visible = readBack();
  }
  if (postError !== null && !visible) {
    return { exitCode: EXIT.FAILED, output: { ok: false, recorded: false, outcome: 'unknown', id, call: null, cost: null, warnings: [...warnings, `the booking may or may not exist (posting it failed: ${sayErr(postError)}${listError ? `; the PR's comments could not be read: ${sayErr(listError)}` : ''}): look for id ${id} on the PR before booking again. A booking made only from a transcript is safe to run again (its ledger adds no tokens or USD twice); a booking with hand amounts (--usd / --input … / --retry) should be run again only after checking the PR for id ${id} a minute later`] } };
  }
  if (!visible) {
    return { exitCode: EXIT.OK, output: { ok: true, recorded: true, id, confirmed: false, call: null, cost: null, warnings: [...warnings, `booked (id ${id}); total not confirmed${listError ? ` (the PR's comments could not be read: ${sayErr(listError)})` : ' (the booking is not in the PR comments yet)'}: do NOT book this call again`] } };
  }
  const total = prCost({ comments: after.comments, viewer: after.viewer, pr, prNode });
  for (const w of total.warnings) if (!warnings.includes(w)) warnings.push(w);
  if (postError !== null) warnings.push(`posting the booking reported an error (${sayErr(postError)}), but it is on the PR (id ${id})`);
  if (total.mode !== 'bookings') {
    warnings.push(`booked (id ${id}); cost unavailable: ${total.unavailable ?? 'the booking is not counted'}`);
    return { exitCode: EXIT.OK, output: { ok: true, recorded: true, id, confirmed: true, call: null, cost: null, warnings } };
  }
  return { exitCode: EXIT.OK, output: { ok: true, recorded: true, id, confirmed: true, call: callOf(patchCost.entry, total.contributions.get(id)), cost: costReport(total.cost), warnings } };
}
