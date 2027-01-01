// `pipeline stats rounds`: what the review rounds past the limit (review.max_rounds) found and cost, read from the merged PRs' own comments (the triage state and the
// run record). Pure: the command fetches and decodes, this module only counts. Display only: nothing here decides anything. The audit scripts of 2026-11-11 were the
// first version of this (their SEC regex is the fallback security heuristic below).
import { CAP_LOW_RULE, ROUND_CAP_CAUSE, SECURITY_CATEGORIES, asciiLine, countsTowardCap, isRoundCapDeferral } from './triage.mjs';

// itemSeverity needs the reviewed diff, which a PR comment does not carry, so the audit's rule judges an item: BLOCKING or security is not low.
const SEC = /secur|auth|permission|rls|grant|policy|privilege|role|token|secret|injection|xss|csrf|leak|pii|tenant|access|escalat|sanitiz|credential|session|data loss|corrupt|migration|idempot|race|integrity/i;
export const isSecurityItem = (item) => SECURITY_CATEGORIES.includes(item?.category) || SEC.test(`${item?.title ?? ''} ${item?.category ?? ''} ${item?.file ?? ''} ${item?.codexReasoning || item?.detail || ''}`);

const decisionOf = (item) => item?.final?.decision ?? null;
// The rule roundOutcome uses for a NEW accept (triage.mjs isNewAccept): a ruling copied from the cache is an already-accepted, already-fixed finding raised again, not something this round found.
const isNewAccept = (item) => decisionOf(item) === 'ACCEPT' && item.final.by !== 'cache';
// An accept that `triage defer-fixes` turned into a FOLLOW-UP (applyRoundCapDefer keeps the original ACCEPT in final.claude.overruled). The round still FOUND it; its fix is out of
// the tree, so the next round had nothing to re-check for it (decisionOf already reads it as a FOLLOW-UP, so `previous` leaves it out).
const isDeferredAccept = (item) => isRoundCapDeferral(item) || (item?.final?.claude?.cause === ROUND_CAP_CAUSE && item.final.claude.overruled?.decision === 'ACCEPT');
// what a round newly accepted (the fixes the round after it had to re-check): the same isNewAccept rule `found` uses, so a cached accept carried as implemented is no fix.
const newAccepts = (round) => (round?.items ?? []).filter(isNewAccept);
// The accepts `triage cap-defer` turned into follow-ups unapplied at the last allowed round (final.postMax.rule cap-low), over EVERY round of the state: an uncounted (resolution-only) round recorded after the cap round
// can hold them, and analysePr skips those rounds before building rows. One per id; a cached copy (by 'cache', its own id, final spread from the original) is the same finding carried, not a second deferral.
const capLowOf = (state) => {
  const byId = new Map();
  for (const r of state.rounds) for (const i of r?.items ?? []) if (decisionOf(i) === 'FOLLOW-UP' && i.final.by !== 'cache' && i.final.postMax?.rule === CAP_LOW_RULE) byId.set(i.id, i);
  return [...byId.values()];
};
// Cap-low deferrals Claude tightened back to ACCEPT (final.claude.overruled keeps the deferral): the signal that the floor was wrong for that item.
const capLowReopenedOf = (state) => {
  const ids = new Set();
  for (const r of state.rounds) for (const i of r?.items ?? []) if (i?.final?.by === 'claude' && i.final.claude?.overruled?.postMax?.rule === CAP_LOW_RULE) ids.add(i.id);
  return ids.size;
};
// The kind of a stored Fable reason, its file names and error text dropped. `sensitive path` before the risk levels: a file name can hold those words.
const WHY_KINDS = ['trusted base config unreadable', 'sensitive path', 'high risk', 'medium risk', 'reviewed by Fable in an earlier round'];
const whyKind = (reason) => WHY_KINDS.find((k) => String(reason).includes(k)) ?? 'other';
const money = (v)=> (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
const share = (n, d) => (d > 0 ? Math.round((n / d) * 1000) / 1000 : null);

// How a past-limit round was let in: 'owner-granted', 'auto-extra' (recorded, or the first round past the limit with no record), else 'unknown'.
function admissionOf(round, k, max) {
  if (round.ownerGrant !== undefined || round.admission === 'owner') return 'owner-granted';
  if (round.admission === 'auto-extra') return 'auto-extra';
  if (round.admission === undefined && k === max + 1) return 'auto-extra';
  return 'unknown';
}

// What the round actually reviewed (reviewBaseKind) and why the free resolution-only round was refused (the short code on the round, state.mjs#addRound). A round recorded before
// either field existed reads as 'unknown' (missing telemetry); a whole-PR round with no recorded code is 'unknown' too, never "no failure"; any other kind has no proof to fail (null).
const kindOf = (r) => (typeof r.reviewBaseKind === 'string' && r.reviewBaseKind !== '' ? r.reviewBaseKind : 'unknown');
// A judge-to-Fable escalation (round.escalated) reviews the whole PR with no proof tried, so it is no refusal either; `unknown` stays for rounds recorded without the field.
const ineligibleOf = (r) => (typeof r.resolutionIneligible === 'string' && r.resolutionIneligible !== '' ? r.resolutionIneligible : r.escalated === true ? null : kindOf(r) === 'whole-pr' || kindOf(r) === 'unknown' ? 'unknown' : null);

// A decoded triage state that belongs to PR `pr` and whose rounds are numbered (a comment is untrusted text: a round `n` that is not an integer would be printed as it is).
export const isReadableState = (state, pr) => !!state && state.pr === pr && Array.isArray(state.rounds) && state.rounds.every((r) => Number.isInteger(r?.n));

// One PR: { repo, pr, id, maxRounds, countedRounds, pastCapRounds, usd, blockingLoop, rounds: [one row per counted round] }, or null when it has no review state.
// `cost`: the PR's booked cost (the record's cost section plus the append-only bookings: summary-comment.mjs#summaryFromComments), null when there is none or it is unavailable (no usd then); left out, the record's own.
export function analysePr({ repo, pr, state, record, cost = record?.cost }) {
  if (!state || !Array.isArray(state.rounds)) return null;
  const max = Number.isFinite(state.maxRounds) ? state.maxRounds : null;
  const byRound = cost?.byRound && typeof cost.byRound === 'object' ? cost.byRound : {};
  const capDeferred = capLowOf(state).length;
  const rows = [];
  let k = 0;
  let prev = null;
  for (const r of state.rounds) {
    if (!countsTowardCap(r)) {
      if (r.baseOnly !== true && r.fableRefresh !== true) prev = r;
      continue;
    }
    k += 1;
    const items = r.items ?? [];
    const row = { n: r.n, k, pastCap: max !== null && k > max, reviewKind: kindOf(r), resolutionIneligible: ineligibleOf(r), usd: money(byRound[String(r.n)]?.usd), acceptedBlocking: items.some((i) => i.bucket === 'BLOCKING' && isNewAccept(i)) };
    // A round without `hardStopRules` was stored by an older version: what it cannot say is `unknown`, never "nothing".
    const stored = Array.isArray(r.hardStopRules);
    // `fableRequired` only marks the lane: Fable RAN when the arbiter pass is proven and was not the Opus one.
    const fableRan = r.fableRequired === true && r.arbiter?.proofOk === true && r.arbiter.reviewer !== 'opus';
    const reasons = fableRan && Array.isArray(r.fableReasons) ? r.fableReasons : [];
    row.fableWhy = reasons.length > 0 ? [...new Set(reasons.map(whyKind))] : stored ? [] : ['unknown'];
    row.hardStopRules = stored ? [...new Set(r.hardStopRules)] : ['unknown'];
    if (row.pastCap) {
      const prevAccepts = newAccepts(prev);
      row.admission = admissionOf(r, k, max);
      // what the round before it had to re-check: nothing, only fixes of non-BLOCKING non-security items ("low"), or something heavier
      row.previous = prevAccepts.length === 0 ? 'no-accepts' : prevAccepts.every((i) => i.bucket !== 'BLOCKING' && !isSecurityItem(i)) ? 'only-low-fixes' : 'blocking-or-security';
      row.found = row.acceptedBlocking ? 'new-blocking' : items.some(isNewAccept) ? 'accepts' : items.some(isDeferredAccept) ? 'deferred' : 'nothing-accepted';
    }
    if (max !== null && k === max) row.capDeferred = capDeferred;
    rows.push(row);
    prev = r;
  }
  const blockingLoop = rows.some((row, i) => i > 0 && row.acceptedBlocking && rows[i - 1].acceptedBlocking);
  const usd = Number.isFinite(cost?.total?.usd) ? money(cost.total.usd) : null;
  // The cap round's new accepts were all low (the stats' own rule: no BLOCKING, no security item), nothing was deferred, and an automatic extra round followed: what `review.cap_low_accepts` would have saved.
  const capLowNotDeferred = capDeferred === 0 && rows.some((r) => r.pastCap && r.k === max + 1 && r.admission === 'auto-extra' && r.previous === 'only-low-fixes');
  return { repo, pr, id: `${String(repo).split('/').pop()}#${pr}`, maxRounds: max, countedRounds: rows.length, pastCapRounds: rows.filter((r) => r.pastCap).length, usd, blockingLoop, capDeferredItems: capDeferred, capDeferReopened: capLowReopenedOf(state), capLowNotDeferred, rounds: rows };
}

const bump = (o, key) => { o[key] = (o[key] ?? 0) + 1; };

// { prs, prsPastCap, countedRounds, pastCapRounds, pastCapShare, admission, previous, found, blockingLoopPrs, usd, pastCapUsd } over analysed PRs (nulls dropped).
export function aggregate(analysed) {
  const prs = analysed.filter(Boolean);
  const t = { prs: prs.length, prsPastCap: 0, countedRounds: 0, pastCapRounds: 0, pastCapShare: null, admission: {}, previous: {}, found: {}, kind: {}, ineligible: {}, fableWhy: {}, hardStopRules: {},blockingLoopPrs: 0, capDeferredPrs: 0, capDeferredItems: 0, capDeferReopened: 0, capLowNotDeferred: 0, usd: 0, pastCapUsd: null };
  let pastUsd = 0;
  let pastKnown = 0;
  for (const p of prs) {
    t.countedRounds += p.countedRounds;
    t.pastCapRounds += p.pastCapRounds;
    if (p.pastCapRounds > 0) t.prsPastCap += 1;
    if (p.blockingLoop) t.blockingLoopPrs += 1;
    if (p.capDeferredItems > 0) t.capDeferredPrs += 1;
    t.capDeferredItems += p.capDeferredItems ?? 0;
    t.capDeferReopened += p.capDeferReopened ?? 0;
    if (p.capLowNotDeferred) t.capLowNotDeferred += 1;
    t.usd += p.usd ?? 0;
    for (const r of p.rounds) {
      bump(t.kind, r.reviewKind);
      for (const why of r.fableWhy) bump(t.fableWhy, why);
      for (const rule of r.hardStopRules) bump(t.hardStopRules, rule);
      if (r.resolutionIneligible !== null) bump(t.ineligible, r.resolutionIneligible);
    }
    for (const r of p.rounds.filter((x) => x.pastCap)) {
      bump(t.admission, r.admission);
      bump(t.previous, r.previous);
      bump(t.found, r.found);
      if (r.usd !== null) { pastUsd += r.usd; pastKnown += 1; }
    }
  }
  t.pastCapShare = share(t.pastCapRounds, t.countedRounds);
  t.usd = money(t.usd);
  t.pastCapUsd = pastKnown > 0 ? { usd: money(pastUsd), rounds: pastKnown } : null;
  return t;
}

// Every printed value goes through asciiLine: one line, printable ASCII, whatever a comment or a state carried.
const pad = (s, n) => asciiLine(s, 200).padEnd(n);
const cell = (s) => asciiLine(s, 200);
const usdText = (v) => (v === null || v === undefined ? '-' : `$${v.toFixed(2)}`);

// The plain-text table: one line per PR, then the totals.
export function renderTable({ since, repos, totals, prs, withoutState, warnings = [] }) {
  const leftOut = warnings.filter((w) => /the booked cost is unavailable, so it is left out/.test(String(w))).length;
  const out = [cell(`Review rounds of PRs merged since ${since} in ${repos.join(', ')}`), ''];
  out.push(`${pad('PR', 28)}${pad('limit', 7)}${pad('rounds', 8)}${pad('past', 6)}${pad('cost', 10)}${pad('loop', 6)}past-limit rounds (admission, previous round, found)`);
  for (const p of prs) {
    const past = p.rounds.filter((r) => r.pastCap).map((r) => cell(`r${r.n}(${r.admission}; ${r.previous}; ${r.found}${r.usd === null ? '' : `; ${usdText(r.usd)}`})`)).join(' ');
    out.push(`${pad(p.id, 28)}${pad(p.maxRounds ?? '-', 7)}${pad(p.countedRounds, 8)}${pad(p.pastCapRounds, 6)}${pad(usdText(p.usd), 10)}${pad(p.blockingLoop ? 'yes' : '', 6)}${past}`);
  }
  const list = (o) => Object.entries(o).map(([k, v]) => cell(`${k} ${v}`)).join(', ') || 'none';
  out.push('', `PRs ${totals.prs} (${totals.prsPastCap} went past the limit) · counted rounds ${totals.countedRounds} · past the limit ${totals.pastCapRounds}${totals.pastCapShare === null ? '' : ` (${(totals.pastCapShare * 100).toFixed(1)}%)`} · booked ${leftOut > 0 ? `(known) ${usdText(totals.usd)}; ${leftOut} PR${leftOut === 1 ? '' : 's'} left out` : usdText(totals.usd)}`);
  out.push(`Past-limit admission: ${list(totals.admission)}`, `Round before them: ${list(totals.previous)}`, `What they found: ${list(totals.found)}`);
  out.push(`Round kinds (counted rounds): ${list(totals.kind)}`, `Why a conflict resolution was not reviewed alone: ${list(totals.ineligible)}`);
  out.push(`Why Fable ran (counted rounds): ${list(totals.fableWhy)}`, `Hard-stop rules that raised the risk (counted rounds): ${list(totals.hardStopRules)}`);
  out.push(`Cap-low deferral (review.cap_low_accepts): PRs ${totals.capDeferredPrs} · items ${totals.capDeferredItems} · tightened back to ACCEPT ${totals.capDeferReopened} · PRs whose last-round accepts were all low but ran an extra round ${totals.capLowNotDeferred}`);
  out.push(`PRs without a review state: ${Number.isFinite(withoutState) ? withoutState : 0}`);
  out.push(`PRs with a BLOCKING loop (BLOCKING accepted in 2+ consecutive rounds): ${totals.blockingLoopPrs}${totals.pastCapUsd ? ` · past-limit rounds with a booking: ${totals.pastCapUsd.rounds}, ${usdText(totals.pastCapUsd.usd)}` : ''}`);
  return out.join('\n');
}

// Round pile-up stats for `P state outcome` (plan 2026-11-11-codex-substitute-reviewer, "also worth considering"): how many items each round raised, by bucket,
// and how often a finding that was already ruled came back in a later round (the same fingerprint). Display only: nothing here decides a review.
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function roundStats(state) {
  const rounds = Array.isArray(state?.rounds) ? state.rounds : [];
  const seen = new Map(); // fingerprint -> { ruled }
  let reRaised = 0;
  let ruledReRaised = 0;
  const perRound = rounds.map((r) => {
    const byBucket = {};
    const items = (Array.isArray(r?.items) ? r.items : []).filter(isObject);
    for (const item of items) {
      const bucket = typeof item.bucket === 'string' && item.bucket !== '' ? item.bucket : 'UNKNOWN';
      byBucket[bucket] = (byBucket[bucket] ?? 0) + 1;
      const fp = typeof item.fingerprint === 'string' && item.fingerprint !== '' ? item.fingerprint : null;
      if (fp === null) continue;
      const before = seen.get(fp);
      if (before) {
        reRaised += 1;
        if (before.ruled) ruledReRaised += 1;
      }
      seen.set(fp, { ruled: Boolean(before?.ruled) || isObject(item.final) });
    }
    return { n: r?.n ?? null, items: items.length, byBucket };
  });
  return { rounds: perRound, reRaised, ruledReRaised };
}
