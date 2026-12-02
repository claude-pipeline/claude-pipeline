// Cost attribution for a review run (issue #57 item 1): tokens and USD by phase and by role, plus how often the run
// retried and how many times the guards denied one of its commands. It rides in the run record (`record.cost`), so
// `P summary` can show it and old records simply lack it. Pure except `readGuardLog` (one file read). Display only:
// nothing here may change what a command decides.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Who spent the tokens. Anything not named here is booked as `other` (never dropped, never a new key).
export const ROLES = Object.freeze(['implementer', 'judge', 'arbiter', 'arbiter-opus', 'substitute-opus', 'substitute-fable', 'plan-review', 'plan-codex', 'verifier', 'controller', 'other']);
// The run's phases are the record steps (a test pins this list to run-record's STEPS: that module imports this one, so it
// cannot be imported back); a phase the caller invents is booked as `other`.
export const PHASES = Object.freeze(['build', 'verify', 'pr', 'review', 'gate', 'awaiting-owner-merge', 'merge', 'prod-watch', 'ended', 'other']);
// The phases a cost entry can be booked under and `P summary` lists, in display order: `plan` (a plan review, run before the PR exists) comes first, ahead of build. It is NOT a record step, so it stays out of PHASES.
export const COST_PHASES = Object.freeze(['plan', ...PHASES]);

export const MAX_SESSIONS = 20;
// Most keys of the printed byRound / priceTables maps a decoded record may hold (a run has a handful of review rounds and price tables).
const MAX_PRINTED_KEYS = 100;
const SESSION_RE = /^[A-Za-z0-9_.:-]{1,80}$/;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export const emptyTotals = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0, calls: 0 });
export const emptyCost = () => ({ total: emptyTotals(), byPhase: {}, byRole: {}, retries: 0, guardBlocks: null, sessions: [] });

export const normaliseRole = (role) => (ROLES.includes(role) ? role : 'other');
export const normalisePhase = (phase) => (COST_PHASES.includes(phase) ? phase : 'other');

// A count or amount from a flag / a file: a non-negative finite number, else a thrown error that names the field.
function amount(v, what, { integer }) {
  if (v === undefined || v === null || v === '') return 0;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${what} must be a non-negative number`);
  if (integer && !Number.isInteger(n)) throw new Error(`${what} must be a whole number`);
  return n;
}

function addTotals(into, add) {
  const t = { ...emptyTotals(), ...(isPlainObject(into) ? into : {}) };
  for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'calls']) t[k] = (Number(t[k]) || 0) + add[k];
  t.usd = Math.round(((Number(t.usd) || 0) + add.usd) * 1e6) / 1e6;
  return t;
}

const BUCKET_KEY_RE = /^[^|]{1,100}\|(?:std|>100k)\|(?:std|fast)$/;
const BUCKET_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h', 'messages'];
const TABLE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Adds the entry's `byPrice` buckets into `into` (a plain object), summing per key.
function mergeByPrice(into, add) {
  if (!isPlainObject(add)) throw new Error('byPrice must be an object');
  const out = isPlainObject(into) ? into : {};
  for (const [key, v] of Object.entries(add)) {
    if (!BUCKET_KEY_RE.test(key)) throw new Error(`byPrice key ${JSON.stringify(key.slice(0, 40))} is not "<model>|<std|>100k>|<std|fast>"`);
    if (!isPlainObject(v)) throw new Error('byPrice entries must be objects');
    const b = isPlainObject(out[key]) ? out[key] : {};
    out[key] = Object.fromEntries(BUCKET_FIELDS.map((k) => [k, (Number(b[k]) || 0) + amount(v[k], `byPrice ${k}`, { integer: true })]));
  }
  return out;
}

// entry: {phase, role, input, output, cacheRead, cacheWrite, usd, round?, byPrice?, priceTable?}. `round` (a positive integer: the review round the call served) also
// adds the entry into cost.byRound[round]. `byPrice` (see usageFromTranscript) is summed
// into cost.byPrice; `priceTable` (a date) counts the entry in cost.priceTables. Returns a NEW cost object (input is not touched).
export function addCostEntry(cost, entry) {
  const next = structuredClone(isPlainObject(cost) ? { ...emptyCost(), ...cost } : emptyCost());
  const add = {
    input: amount(entry?.input, 'input tokens', { integer: true }),
    output: amount(entry?.output, 'output tokens', { integer: true }),
    cacheRead: amount(entry?.cacheRead, 'cache-read tokens', { integer: true }),
    cacheWrite: amount(entry?.cacheWrite, 'cache-write tokens', { integer: true }),
    usd: amount(entry?.usd, 'usd', { integer: false }),
    calls: 1,
  };
  const phase = normalisePhase(entry?.phase);
  const role = normaliseRole(entry?.role);
  next.total = addTotals(next.total, add);
  next.byPhase[phase] = addTotals(next.byPhase[phase], add);
  next.byRole[role] = addTotals(next.byRole[role], add);
  if (entry?.round !== undefined) {
    const round = entry.round;
    // at most 9 digits and MAX_PRINTED_KEYS rounds: what decode reads back (costShapeProblem), so a booking never writes a record the next read drops
    if (!Number.isInteger(round) || round < 1 || round > 999999999) throw new Error('round must be a whole number from 1 to 999999999');
    const byRound = isPlainObject(next.byRound) ? next.byRound : {};
    if (byRound[String(round)] === undefined && Object.keys(byRound).length >= MAX_PRINTED_KEYS) throw new Error(`a run books at most ${MAX_PRINTED_KEYS} different rounds`);
    byRound[String(round)] = addTotals(byRound[String(round)], add);
    next.byRound = byRound;
  }
  if (entry?.byPrice !== undefined) next.byPrice = mergeByPrice(next.byPrice, entry.byPrice);
  if (entry?.priceTable !== undefined) {
    if (typeof entry.priceTable !== 'string' || !TABLE_DATE_RE.test(entry.priceTable)) throw new Error('priceTable must be a date (YYYY-MM-DD)');
    const tables = isPlainObject(next.priceTables) ? next.priceTables : {};
    if (tables[entry.priceTable] === undefined && Object.keys(tables).length >= MAX_PRINTED_KEYS) throw new Error(`a run books at most ${MAX_PRINTED_KEYS} different price tables`);
    tables[entry.priceTable] = (Number(tables[entry.priceTable]) || 0) + 1;
    next.priceTables = tables;
  }
  return next;
}

// A transcript already booked for this PR (an agent continued by SendMessage is booked after each leg): only what it gained since the last booking is new. `booking` = { key, usage }, usage the
// transcript's WHOLE totals ({input, output, cacheRead, cacheWrite, usd, byPrice}); the ledger cost.transcripts[key] keeps what was booked. Returns { cost, entry } with the entry's amounts reduced by the
// booked ones and the ledger set to the whole totals. The ledger is deducted from the TRANSCRIPT part only (booking.usage); what the entry holds beyond it is the hand amounts the caller added on top
// (--input …), which always book in full (#980). The ledger keeps the last MAX_TRANSCRIPTS keys (`evict: false`: all of them; a replay of every booking of a PR holds them in memory only, it is
// never written back, so nothing may fall out of it).
const MAX_TRANSCRIPTS = 200;
export function deductBookedTranscript(cost, entry, booking, { evict = true } = {}) {
  const key = String(booking?.key ?? '');
  if (!/^[\w.-]{1,120}$/.test(key)) throw new Error('transcript key must be a plain file name');
  const next = structuredClone(isPlainObject(cost) ? { ...emptyCost(), ...cost } : emptyCost());
  const ledger = isPlainObject(next.transcripts) ? next.transcripts : {};
  const before = isPlainObject(ledger[key]) ? ledger[key] : null;
  const usage = booking.usage;
  const sub = (now, was) => Math.max(0, (Number(now) || 0) - (Number(was) || 0));
  // New amount = the transcript's growth over the ledger + the hand amount (entry beyond the transcript's own usage, never below 0).
  const grow = (now, was, whole) => sub(now, was) + sub(whole, now);
  const out = { ...entry };
  if (before) {
    for (const k of ['input', 'output', 'cacheRead', 'cacheWrite']) out[k] = grow(usage[k], before[k], entry[k]);
    // capped at the entry's own USD: plan-codex books tokens only (entry.usd 0) while its transcript is still priced, and that price must not be charged on a re-booking.
    out.usd = Math.round(Math.min(Number(entry.usd) || 0, grow(usage.usd, before.usd, entry.usd)) * 1e6) / 1e6;
    if (isPlainObject(entry.byPrice)) {
      out.byPrice = {};
      for (const [price, b] of Object.entries(entry.byPrice)) {
        const was = isPlainObject(before.byPrice?.[price]) ? before.byPrice[price] : {};
        const own = isPlainObject(usage.byPrice?.[price]) ? usage.byPrice[price] : {};
        const d = Object.fromEntries(['input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h', 'messages'].map((k) => [k, grow(own[k], was[k], b[k])]));
        if (d.messages > 0 || d.input + d.output + d.cacheRead + d.cacheWrite5m + d.cacheWrite1h > 0) out.byPrice[price] = d;
      }
    }
  }
  delete ledger[key];
  // The ledger is a high-water mark: a stale, smaller snapshot (a booking that read the transcript before another one grew it) must not lower it, or the next booking re-adds the difference.
  const hi = (a, b) => Math.max(Number(a) || 0, Number(b) || 0);
  const priceBefore = isPlainObject(before?.byPrice) ? before.byPrice : {};
  const priceNow = isPlainObject(usage.byPrice) ? usage.byPrice : {};
  const byPrice = {};
  for (const price of new Set([...Object.keys(priceBefore), ...Object.keys(priceNow)])) {
    const a = isPlainObject(priceBefore[price]) ? priceBefore[price] : {};
    const b = isPlainObject(priceNow[price]) ? priceNow[price] : {};
    byPrice[price] = Object.fromEntries(['input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h', 'messages'].map((k) => [k, hi(a[k], b[k])]));
  }
  ledger[key] = {
    input: hi(before?.input, usage.input), output: hi(before?.output, usage.output), cacheRead: hi(before?.cacheRead, usage.cacheRead), cacheWrite: hi(before?.cacheWrite, usage.cacheWrite),
    usd: hi(before?.usd, usage.usd), byPrice,
  };
  if (evict) for (const old of Object.keys(ledger).slice(0, Math.max(0, Object.keys(ledger).length - MAX_TRANSCRIPTS))) delete ledger[old];
  next.transcripts = ledger;
  return { cost: next, entry: out };
}

export function addSessions(cost, ids, { evict = true } = {}) {
  const next = structuredClone(isPlainObject(cost) ? { ...emptyCost(), ...cost } : emptyCost());
  if (!Array.isArray(next.sessions)) next.sessions = [];
  for (const id of ids ?? []) {
    if (!SESSION_RE.test(String(id))) throw new Error(`session id ${JSON.stringify(String(id).slice(0, 20))}… is not a plain id`);
    if (!next.sessions.includes(String(id))) next.sessions.push(String(id));
  }
  if (evict) next.sessions = next.sessions.slice(-MAX_SESSIONS);
  return next;
}

export function addRetries(cost, n = 1) {
  const next = structuredClone(isPlainObject(cost) ? { ...emptyCost(), ...cost } : emptyCost());
  next.retries = (Number(next.retries) || 0) + amount(n, 'retries', { integer: true });
  return next;
}

// The cost part of a run-record patch: { entry, transcript?, retries?, sessions?, guardBlocks?, guardBySession? } applied to `cost` in this order. Returns a NEW cost
// (the input is not touched; a patch with none of the parts returns `cost` as it is). The ONE place the arithmetic lives: the record path (applyCheckpoint) and the replay of
// the append-only cost bookings (cost-booking.mjs#prCost) both call it, so the two can never disagree. Throws, naming the field, on a malformed patch.
// `mergeGuard` (the replay of bookings only): a booking's per-session guard counts replace just the sessions it names, so two summaries that each counted their own session add up (see setGuardBlocks).
// `guardFull` (with it): `{}` the replay keeps beside the cost, so the full per-session map outlives the stored one (see setGuardBlocks).
export function applyCostPatch(cost, patchCost, { evict = true, mergeGuard = false, guardFull } = {}) {
  if (!isPlainObject(patchCost)) throw new Error('cost must be an object');
  let next = cost;
  if (patchCost.entry !== undefined) {
    let entry = patchCost.entry;
    if (patchCost.transcript !== undefined) ({ cost: next, entry } = deductBookedTranscript(next, entry, patchCost.transcript, { evict }));
    next = addCostEntry(next, entry);
  }
  if (patchCost.retries !== undefined) next = addRetries(next, patchCost.retries);
  if (patchCost.sessions !== undefined) next = addSessions(next, patchCost.sessions, { evict });
  if (patchCost.guardBlocks !== undefined) next = setGuardBlocks(next, patchCost.guardBlocks, patchCost.guardBySession, { merge: mergeGuard, full: guardFull });
  return next;
}

// `bySession` ({sessionId: denies}, at most MAX_SESSIONS of them, the last ones kept) replaces the per-session counts; left out, they stay.
// `merge` (a replay of bookings): `bySession` replaces only the sessions it names (the larger count wins per session, none is dropped) and the total is the sum of the merged map; with no map, or an empty merged one,
// the count replaces the total as before. The stored map is what main keeps (guardBlocks the full count, guardBySession only the last MAX_SESSIONS sessions): the replay merges into the FULL map, which a caller
// passes as `full` ({ map } it owns, never persisted) so a later booking for a session that fell out of the stored map still merges; without `full` the merge starts from the stored map.
export function setGuardBlocks(cost, n, bySession, { merge = false, full } = {}) {
  const next = structuredClone(isPlainObject(cost) ? { ...emptyCost(), ...cost } : emptyCost());
  next.guardBlocks = n === null ? null : amount(n, 'guard blocks', { integer: true });
  if (n === null) {
    next.guardBySession = null;
    if (full) full.map = null;
  } else if (merge && isPlainObject(bySession)) {
    // a Map: `merged[id]` on a plain object reads an inherited member for an id like `toString` and drops `__proto__` (#1037)
    const merged = new Map(Object.entries(isPlainObject(full?.map) ? full.map : isPlainObject(cost?.guardBySession) ? cost.guardBySession : {}));
    for (const [id, v] of Object.entries(bySession)) {
      if (!SESSION_RE.test(id)) throw new Error(`session id ${JSON.stringify(id.slice(0, 20))}… is not a plain id`);
      // the guard log only grows, so a session's count never falls: the larger one is the later reading, whichever booking is replayed first (a summary of a workspace whose log lacks the session says 0)
      merged.set(id, Math.max(amount(v, 'guard blocks', { integer: true }), Number(merged.get(id)) || 0));
    }
    if (full) full.map = Object.fromEntries(merged);
    next.guardBySession = Object.fromEntries([...merged].slice(-MAX_SESSIONS));
    if (merged.size > 0) next.guardBlocks = [...merged.values()].reduce((a, b) => a + (Number(b) || 0), 0);
  } else if (bySession !== undefined) {
    next.guardBySession = Object.fromEntries(Object.entries(bySession ?? {}).slice(-MAX_SESSIONS).map(([id, v]) => {
      if (!SESSION_RE.test(id)) throw new Error(`session id ${JSON.stringify(id.slice(0, 20))}… is not a plain id`);
      return [id, amount(v, 'guard blocks', { integer: true })];
    }));
  }
  return next;
}

// Fails the record shape check for a cost section no reader can index.
export function costShapeProblem(cost) {
  if (cost === undefined || cost === null) return null;
  if (!isPlainObject(cost)) return 'bad cost';
  if (!isPlainObject(cost.total) || !isPlainObject(cost.byPhase) || !isPlainObject(cost.byRole)) return 'bad cost';
  // byPrice / priceTables are optional (records from before per-version prices have neither) but must be indexable when present
  if (cost.byPrice !== undefined && !isPlainObject(cost.byPrice)) return 'bad cost';
  if (cost.priceTables !== undefined && !isPlainObject(cost.priceTables)) return 'bad cost';
  // byRound (cost booked per review round) is optional too: plain object, keys positive integer strings, values plain objects
  if (cost.byRound !== undefined) {
    if (!isPlainObject(cost.byRound)) return 'bad cost';
    for (const [k, v] of Object.entries(cost.byRound)) if (!/^[1-9]\d{0,8}$/.test(k) || !isPlainObject(v)) return 'bad cost';
    if (Object.keys(cost.byRound).length > MAX_PRINTED_KEYS) return 'bad cost';
  }
  // costLines prints these two maps' keys in full: only the keys the writers make (a date), and no more of them than a run books, keep the status block under GitHub's size limit (#1024).
  if (isPlainObject(cost.priceTables) && (Object.keys(cost.priceTables).length > MAX_PRINTED_KEYS || !Object.keys(cost.priceTables).every((d) => TABLE_DATE_RE.test(d)))) return 'bad cost';
  // costLines Number()s and formats every amount below: an object (or an array holding one) would throw in the status block (#1010). The writers
  // (amount / addTotals) store numbers only; null / absent stays allowed.
  const bad = (v) => v != null && typeof v !== 'number';
  const badTotals = (t) => ['input', 'output', 'cacheRead', 'cacheWrite', 'usd', 'calls'].some((k) => bad(t[k]));
  if (bad(cost.retries) || badTotals(cost.total)) return 'bad cost amount';
  for (const map of [cost.byPhase, cost.byRole, cost.byRound]) if (isPlainObject(map) && Object.values(map).some((e) => isPlainObject(e) && badTotals(e))) return 'bad cost amount';
  if (isPlainObject(cost.guardBySession)) {
    // printed key by key too: the writer's own rules (setGuardBlocks: a plain session id, at most MAX_SESSIONS of them)
    const ids = Object.keys(cost.guardBySession);
    if (ids.length > MAX_SESSIONS || !ids.every((id) => SESSION_RE.test(id))) return 'bad cost';
    if (Object.values(cost.guardBySession).some(bad)) return 'bad cost amount';
  }
  if (isPlainObject(cost.priceTables) && Object.values(cost.priceTables).some(bad)) return 'bad cost amount';
  // The unprinted fields the writers read back (#1027): addSessions / readGuardLog iterate `sessions`, mergeByPrice / deductBookedTranscript Number() every bucket and ledger amount; an object there throws on every booking.
  if (cost.sessions !== undefined && !(Array.isArray(cost.sessions) && cost.sessions.every((id) => typeof id === 'string' && SESSION_RE.test(id)))) return 'bad cost sessions';
  // Token counts are whole numbers (addCostEntry / mergeByPrice refuse a fractional delta, so a ledger or bucket with one could never be booked against again); USD may be fractional. All finite, none negative.
  const badCount = (v) => bad(v) || (typeof v === 'number' && !(Number.isInteger(v) && v >= 0));
  const badUsd = (v) => bad(v) || (typeof v === 'number' && !(Number.isFinite(v) && v >= 0));
  // a bucket that is not an object would read as an empty prior bucket, so a re-booking would add the whole of it again
  const badBuckets = (m) => isPlainObject(m) && Object.values(m).some((b) => !isPlainObject(b) || BUCKET_FIELDS.some((k) => b[k] === null || badCount(b[k])));
  if (badBuckets(cost.byPrice)) return 'bad cost amount';
  if (cost.transcripts !== undefined) {
    if (!isPlainObject(cost.transcripts)) return 'bad cost';
    for (const e of Object.values(cost.transcripts)) {
      if (!isPlainObject(e)) return 'bad cost'; // an array / number entry would read as "no booking yet" and the transcript's tokens would be counted twice
      // a ledger amount is a number or absent: a null reads as zero, so the same transcript would be booked again in full
      if (['input', 'output', 'cacheRead', 'cacheWrite', 'usd'].some((k) => e[k] === null) || ['input', 'output', 'cacheRead', 'cacheWrite'].some((k) => badCount(e[k])) || badUsd(e.usd) || (e.byPrice !== undefined && !isPlainObject(e.byPrice)) || badBuckets(e.byPrice)) return 'bad cost amount';
    }
  }
  return null;
}

// The strict check for the cost path (frozen bases and replays): everything the replay or `costLines` reads must be absent, null or a finite number >= 0, so a string ("40"), NaN or
// Infinity in a legacy cost section can never turn into a wrong total. null when usable, else why not. `costShapeProblem` is not changed (it is also the merge gate's resumed check).
const isAmount = (v) => v === undefined || v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0);
const TOTAL_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'usd', 'calls'];
const TRANSCRIPT_KEY_RE = /^[\w.-]{1,120}$/;
function amountsProblem(o, fields, what) {
  if (!isPlainObject(o)) return `${what} is not an object`;
  for (const k of fields) if (!isAmount(o[k])) return `${what}.${k} is not a number`;
  return null;
}
function byPriceProblem(by, what) {
  if (by === undefined || by === null) return null;
  if (!isPlainObject(by)) return `${what} is not an object`;
  for (const [key, b] of Object.entries(by)) {
    if (!BUCKET_KEY_RE.test(key)) return `${what} has a malformed key`;
    const bad = amountsProblem(b, BUCKET_FIELDS, `${what} bucket`);
    if (bad) return bad;
  }
  return null;
}
export function costMoneyProblem(cost) {
  const shape = costShapeProblem(cost);
  if (shape) return shape;
  if (cost === undefined || cost === null) return null;
  let bad = amountsProblem(cost.total, TOTAL_FIELDS, 'total');
  if (bad) return bad;
  for (const part of ['byPhase', 'byRole', 'byRound']) {
    if (cost[part] === undefined) continue;
    for (const [k, v] of Object.entries(cost[part])) {
      bad = amountsProblem(v, TOTAL_FIELDS, `${part}.${k.slice(0, 40)}`);
      if (bad) return bad;
    }
  }
  // The aggregate must agree with the breakdown it was added up from (every entry reaches total, byPhase and byRole alike, addCostEntry): a missing or smaller total.usd would freeze a smaller balance than the breakdown shows (a larger total can only show more, never less).
  const usdOf = (map) => (isPlainObject(map) ? Object.values(map).reduce((a, v) => a + (Number(v?.usd) || 0), 0) : 0);
  // byRound only holds the entries booked with --round, so it may be smaller than the total, never larger.
  const breakdownUsd = Math.max(usdOf(cost.byPhase), usdOf(cost.byRole), usdOf(cost.byRound));
  // Every booked call adds one call to the total, its phase and its role (addCostEntry): when the counts are there they must agree, so total.calls cannot be inflated to widen the slack below.
  const callsOf = (map) => (isPlainObject(map) ? Object.values(map).reduce((a, v) => a + (Number(v?.calls) || 0), 0) : 0);
  if (cost.total.calls !== undefined && cost.total.calls !== null) {
    if (isPlainObject(cost.byPhase) && Object.keys(cost.byPhase).length > 0 && callsOf(cost.byPhase) !== cost.total.calls) return 'total.calls is not the sum of the per-phase calls';
    if (isPlainObject(cost.byRole) && Object.keys(cost.byRole).length > 0 && callsOf(cost.byRole) !== cost.total.calls) return 'total.calls is not the sum of the per-role calls';
  }
  // addTotals rounds usd to 6 decimals on every add: a breakdown may exceed the total by about a micro-dollar per booked call, not more, and never by a cent whatever the count says.
  const slack = Math.min(Math.max(1e-6 * (Number(cost.total.calls) || 1), 1e-9), 0.01) + 1e-9;
  if (cost.total.usd === undefined || cost.total.usd === null) {
    if (breakdownUsd !== 0) return 'total.usd is missing but the breakdown holds money';
  } else if (breakdownUsd - cost.total.usd > slack) return 'the per-phase, per-role or per-round usd is more than total.usd';
  bad = byPriceProblem(cost.byPrice, 'byPrice');
  if (bad) return bad;
  if (cost.transcripts !== undefined && cost.transcripts !== null) {
    if (!isPlainObject(cost.transcripts)) return 'transcripts is not an object';
    for (const [key, v] of Object.entries(cost.transcripts)) {
      if (!TRANSCRIPT_KEY_RE.test(key)) return 'transcripts has a malformed key';
      bad = amountsProblem(v, ['input', 'output', 'cacheRead', 'cacheWrite', 'usd'], 'a transcript ledger entry') ?? byPriceProblem(v.byPrice, 'a transcript ledger byPrice');
      if (bad) return bad;
    }
  }
  if (!isAmount(cost.retries)) return 'retries is not a number';
  if (!isAmount(cost.guardBlocks)) return 'guardBlocks is not a number';
  if (cost.guardBySession !== undefined && cost.guardBySession !== null) {
    if (!isPlainObject(cost.guardBySession)) return 'guardBySession is not an object';
    for (const v of Object.values(cost.guardBySession)) if (!isAmount(v)) return 'guardBySession holds a non-number';
  }
  if (cost.priceTables !== undefined) for (const v of Object.values(cost.priceTables)) if (!isAmount(v)) return 'priceTables holds a non-number';
  if (cost.sessions !== undefined && !(Array.isArray(cost.sessions) && cost.sessions.every((s) => typeof s === 'string' && SESSION_RE.test(s)))) return 'sessions is not a list of session ids';
  return null;
}

// ---- guard denies ------------------------------------------------------------------------------------------------

export const guardLogFile = (home = homedir()) => join(home, '.claude', 'pipeline-state', 'guard-log.jsonl');

// Counts the deny lines whose session is one of `sessions`. The file is written by the guard hooks, one JSON line per
// deny: {ts, session, hook, reason_code, cmd_hash}. Absent file => {present: false, blocks: 0}; a line that is not JSON
// or has no string session is counted in `skipped` and never trusted.
export function readGuardLog(file, sessions) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return { present: false, blocks: 0, bySession: {}, skipped: 0 };
  }
  const wanted = new Set((sessions ?? []).map(String));
  // a Map, not a plain object: a session id like `toString` (SESSION_RE allows it) would read the inherited function (#1037)
  const counts = new Map();
  let skipped = 0;
  for (const raw of text.split('\n')) {
    if (!raw.trim()) continue;
    let e;
    try {
      e = JSON.parse(raw);
    } catch {
      skipped += 1;
      continue;
    }
    if (!isPlainObject(e) || typeof e.session !== 'string' || e.session === '') {
      skipped += 1;
      continue;
    }
    if (wanted.has(e.session)) counts.set(e.session, (counts.get(e.session) ?? 0) + 1);
  }
  for (const id of wanted) if (!counts.has(id)) counts.set(id, 0); // (a session with no denies is listed with 0)
  const bySession = Object.fromEntries(counts); // own data properties, even for `__proto__`
  return { present: true, blocks: Object.values(bySession).reduce((a, b) => a + b, 0), bySession, skipped };
}

// ---- list prices ---------------------------------------------------------------------------------------------------

// Why: an agent knows the tokens a subagent used but rarely its price, so USD was 0 unless passed by hand. List prices in
// USD per million tokens [input, output, cache read, cache write 5 min, cache write 1 h] per model VERSION (the claude-api
// skill table of PRICE_TABLE_DATE; a cache write costs 1.25x input for 5 min and 2x for 1 h). An estimate, not a bill
// (plans and discounts differ); a model this table does not know adds tokens and no USD. Display only.
export const PRICE_TABLE_DATE = '2026-11-03';
export const PRICES = Object.freeze({
  'claude-fable-5-2': [8, 40, 0.2, 10, 16],
  'claude-fable-5-1': [10, 50, 0.25, 12.5, 20],
  'claude-fable-5': [10, 50, 1, 12.5, 20],
  'claude-opus-5-5': [4, 20, 0.2, 5, 8],
  'claude-opus-5': [5, 25, 0.5, 6.25, 10],
  'claude-opus-4-8': [5, 25, 0.5, 6.25, 10],
  'claude-opus-4-7': [5, 25, 0.5, 6.25, 10],
  'claude-opus-4-6': [5, 25, 0.5, 6.25, 10],
  'claude-sonnet-5-5': [2, 10, 0.1, 2.5, 4],
  'claude-sonnet-5': [2, 10, 0.2, 2.5, 4],
  'claude-sonnet-4-6': [3, 15, 0.3, 3.75, 6],
  'claude-haiku-5-5': [0.1, 0.5, 0.01, 0.125, 0.2],
  'claude-haiku-4-5': [1, 5, 0.1, 1.25, 2],
});
// Haiku 5.5 prices a message by its own prompt size (input + cache read + cache write): above 100,000 tokens the higher row.
export const TIER_THRESHOLD_TOKENS = 100000;
export const PRICES_OVER_100K = Object.freeze({ 'claude-haiku-5-5': [0.5, 2.5, 0.05, 0.625, 1] });
// Fast mode (usage.speed 'fast') re-prices input and output only; its cache prices are not known, so a fast message with any
// cache tokens is left unpriced rather than guessed.
export const FAST_PRICES = Object.freeze({ 'claude-fable-5-2': [16, 80], 'claude-opus-5-5': [8, 40] });
// A family's newest row prices a version this table does not know yet (a newer Fable is priced like Fable 5.2).
const FAMILY_NEWEST = Object.freeze({ fable: 'claude-fable-5-2', opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5' });

export const modelFamily = (model) => {
  const m = String(model ?? '').toLowerCase();
  return /fable/.test(m) ? 'fable' : /sonnet/.test(m) ? 'sonnet' : /haiku/.test(m) ? 'haiku' : /opus/.test(m) ? 'opus' : null;
};
// The table row id a model is priced as: the id itself (a `[1m]`-style suffix and an 8-digit date suffix dropped), else its
// family's newest row, else null.
export function priceRowId(model) {
  const id = String(model ?? '').trim().toLowerCase().replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, '');
  if (Object.hasOwn(PRICES, id)) return id;
  const family = modelFamily(id);
  return family ? FAMILY_NEWEST[family] : null;
}

const tok = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
// {input, output, cacheRead, cacheWrite5m, cacheWrite1h} from a token object; a bare `cacheWrite` (no split given) is 5 min.
function splitTokens(t) {
  const split = t.cacheWrite5m !== undefined || t.cacheWrite1h !== undefined;
  return {
    input: tok(t.input), output: tok(t.output), cacheRead: tok(t.cacheRead),
    cacheWrite5m: split ? tok(t.cacheWrite5m) : tok(t.cacheWrite), cacheWrite1h: split ? tok(t.cacheWrite1h) : 0,
  };
}
const promptTokens = (x) => x.input + x.cacheRead + x.cacheWrite5m + x.cacheWrite1h;
const round6 = (v) => Math.round(v * 1e6) / 1e6;

// {tier: 'std' | '>100k', speed: 'std' | 'fast', usd: number | null} for one message's tokens. `usd` is null when the model is
// unknown, or the message is fast without a fast price (or with cache tokens).
export function priceMessage(model, t, { speed } = {}) {
  const x = splitTokens(t ?? {});
  const row = priceRowId(model);
  const fast = speed === 'fast' ? 'fast' : 'std';
  const tier = row !== null && PRICES_OVER_100K[row] && promptTokens(x) > TIER_THRESHOLD_TOKENS ? '>100k' : 'std';
  if (row === null) return { tier, speed: fast, usd: null };
  if (fast === 'fast') {
    const f = FAST_PRICES[row];
    if (!f || x.cacheRead + x.cacheWrite5m + x.cacheWrite1h > 0) return { tier, speed: fast, usd: null };
    return { tier, speed: fast, usd: round6((x.input * f[0] + x.output * f[1]) / 1e6) };
  }
  const p = tier === '>100k' ? PRICES_OVER_100K[row] : PRICES[row];
  return { tier, speed: fast, usd: round6((x.input * p[0] + x.output * p[1] + x.cacheRead * p[2] + x.cacheWrite5m * p[3] + x.cacheWrite1h * p[4]) / 1e6) };
}
// USD for a token count at a model's list price; null when the model is unknown.
export const listPriceUsd = (model, t, opts) => priceMessage(model, t, opts).usd;

// ---- token usage from a Claude transcript (JSONL) ------------------------------------------------------------------

// Sums message.usage over the assistant lines of one transcript. A streamed message may appear on several lines with
// the same message id; each id is counted once (last line wins, it carries the final totals). `defaultModel` prices the messages that carry
// no model of their own (a message's own model always wins). `byPrice` ("<model id>|<tier>|<speed>" -> token sums and a message count)
// holds every dimension the price depends on, so a later table can re-price the run exactly; `cacheWrite` stays the 5 m + 1 h total.
export function usageFromTranscript(text, { defaultModel } = {}) {
  // One notion of a usable token count for the has-usage check and the sums: a non-negative safe integer (a fraction, negative, NaN, Infinity, huge or non-number is missing).
  const isCount = (v) => Number.isSafeInteger(v) && v >= 0;
  const byId = new Map();
  for (const raw of String(text).split('\n')) {
    if (!raw.trim()) continue;
    let e;
    try {
      e = JSON.parse(raw);
    } catch {
      continue;
    }
    const u = e?.message?.usage;
    if (!isPlainObject(u)) continue;
    // Two questions. Which line is an id's snapshot: the last line with at least one token count (zero or more; `{}`, negative, fractional, NaN or huge fields are not counts), so a later all-zero line replaces an earlier snapshot.
    // Whether the id is a call: only if its final snapshot has some positive count (a real API call always has tokens; 1e-400 parses to 0), so a transcript of only all-zero ids is empty and its re-run is the one booking.
    const cc0 = isPlainObject(u.cache_creation) ? u.cache_creation : {};
    const counts = [u.input_tokens, u.output_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens, cc0.ephemeral_5m_input_tokens, cc0.ephemeral_1h_input_tokens].filter(isCount);
    if (counts.length === 0) continue;
    byId.set(e.message.id ?? Symbol('id-less'), { u, model: e.message.model, positive: counts.some((v) => v > 0) });
  }
  for (const [id, m] of byId) if (!m.positive) byId.delete(id);
  // usd: each message at its own model's list price; unpricedMessages: messages the price table cannot price
  const sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0, messages: byId.size, unpricedMessages: 0, byPrice: {} };
  const n = (v) => (isCount(v) ? v : 0);
  for (const { u, model } of byId.values()) {
    const cc = isPlainObject(u.cache_creation) ? u.cache_creation : {};
    const total = n(u.cache_creation_input_tokens);
    const split = cc.ephemeral_1h_input_tokens !== undefined || cc.ephemeral_5m_input_tokens !== undefined;
    const w1h = split ? n(cc.ephemeral_1h_input_tokens) : 0;
    // (a total larger than the two parts is booked as 5 min; no split at all means all 5 min)
    const w5m = split ? n(cc.ephemeral_5m_input_tokens) + Math.max(0, total - n(cc.ephemeral_5m_input_tokens) - w1h) : total;
    const t = { input: n(u.input_tokens), output: n(u.output_tokens), cacheRead: n(u.cache_read_input_tokens), cacheWrite5m: w5m, cacheWrite1h: w1h };
    sum.input += t.input;
    sum.output += t.output;
    sum.cacheRead += t.cacheRead;
    sum.cacheWrite += w5m + w1h;
    const id = (typeof model === 'string' && model !== '' ? model : typeof defaultModel === 'string' && defaultModel !== '' ? defaultModel : 'unknown').replaceAll('|', '_');
    const priced = priceMessage(id, t, { speed: u.speed });
    if (priced.usd === null) sum.unpricedMessages++;
    else sum.usd += priced.usd;
    const key = `${id}|${priced.tier}|${priced.speed}`;
    const b = (sum.byPrice[key] ??= { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, messages: 0 });
    for (const k of ['input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h']) b[k] += t[k];
    b.messages += 1;
  }
  sum.usd = round6(sum.usd);
  return sum;
}

// ---- display -------------------------------------------------------------------------------------------------------

const usd = (v) => `$${(Number(v) || 0).toFixed(2)}`;
const num = (v) => String(Math.round(Number(v) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const tokens = (t) => `in ${num(t.input)} · out ${num(t.output)} · cache read ${num(t.cacheRead)} · cache write ${num(t.cacheWrite)}`;

// Status-block lines for a record's cost section; [] for an old record that has none (or an empty one).
export function costLines(cost) {
  if (costShapeProblem(cost) || cost == null) return [];
  const total = { ...emptyTotals(), ...cost.total };
  const retries = Number(cost.retries) || 0;
  const hasGuard = Number.isInteger(cost.guardBlocks);
  if (!total.calls && !retries && !hasGuard) return [];
  const out = [`- **Cost:** ${usd(total.usd)} · ${tokens(total)} · ${num(total.calls)} call${total.calls === 1 ? '' : 's'}`];
  const per = hasGuard && isPlainObject(cost.guardBySession) ? Object.entries(cost.guardBySession) : [];
  out.push(`- **Retries:** ${num(retries)} · **Guard blocks:** ${hasGuard ? num(cost.guardBlocks) : '—'}${per.length ? ` (${per.map(([id, n]) => `${id} ${num(n)}`).join(' · ')})` : ''}`);
  const rows = (label, order, map) => {
    const keys = order.filter((k) => isPlainObject(map?.[k]));
    if (!keys.length) return;
    out.push(`- **${label}:** ${keys.map((k) => `${k} ${usd(map[k].usd)} (${num((Number(map[k].input) || 0) + (Number(map[k].output) || 0))} tok)`).join(' · ')}`);
  };
  rows('By phase', COST_PHASES, cost.byPhase);
  rows('By role', ROLES, cost.byRole);
  if (isPlainObject(cost.byRound)) {
    const keys = Object.keys(cost.byRound).filter((k) => isPlainObject(cost.byRound[k])).sort((a, b) => Number(a) - Number(b));
    if (keys.length) out.push(`- **By round:** ${keys.map((k) => `round ${k} ${usd(cost.byRound[k].usd)} (${num((Number(cost.byRound[k].input) || 0) + (Number(cost.byRound[k].output) || 0))} tok)`).join(' · ')}`);
  }
  const tables = isPlainObject(cost.priceTables) ? Object.entries(cost.priceTables) : [];
  if (tables.length) out.push(`- **Priced with table:** ${tables.map(([d, c]) => `${d} (${num(c)})`).join(' · ')}`);
  return out;
}

// What `P summary` reports in its JSON: the same numbers, plain.
export function costReport(cost) {
  if (costShapeProblem(cost) || cost == null) return null;
  return {
    total: { ...emptyTotals(), ...cost.total },
    byPhase: cost.byPhase,
    byRole: cost.byRole,
    retries: Number(cost.retries) || 0,
    guardBlocks: Number.isInteger(cost.guardBlocks) ? cost.guardBlocks : null,
    guardBySession: Number.isInteger(cost.guardBlocks) && isPlainObject(cost.guardBySession) ? cost.guardBySession : null,
    sessions: Array.isArray(cost.sessions) ? cost.sessions : [],
    ...(isPlainObject(cost.byRound) ? { byRound: cost.byRound } : {}),
    ...(isPlainObject(cost.byPrice) ? { byPrice: cost.byPrice } : {}),
    ...(isPlainObject(cost.priceTables) ? { priceTables: cost.priceTables } : {}),
  };
}
