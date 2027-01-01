// Cost attribution (#57 item 1): the pure ledger in lib/run-cost.mjs, its place in the run record, `P cost` and the
// cost / guard-block lines of `P summary`. The CLI tests run the real CLI against the scripted gh fake (gate-env).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { cli, scenario, ghEntries, PR } from './helpers/gate-env.mjs';
import { assertExit } from './helpers/assert-exit.mjs';
import { createCommentsGh, REPO_VIEW } from './helpers/fakegh-env.mjs';
import { PLANTED, makeScanner, writeScanConfig } from './helpers/outbound-scan.mjs';
import { MARKERS } from '../pipeline/lib/render.mjs';
import { parseEvent, renderEvent } from '../pipeline/lib/run-events.mjs';
import { legacyBase, prCost } from '../pipeline/lib/cost-booking.mjs';
import {
  PHASES, costMoneyProblem, PRICE_TABLE_DATE, ROLES, addCostEntry, deductBookedTranscript, costShapeProblem, listPriceUsd, priceMessage, modelFamily, addRetries, addSessions, costLines, costReport, emptyCost, readGuardLog, setGuardBlocks, usageFromTranscript,
} from '../pipeline/lib/run-cost.mjs';
import {
  STEPS, applyCheckpoint, decodeRecord, emptyRecord, encodeRecord, recordForOutcome, renderStatusBlock,
} from '../pipeline/lib/run-record.mjs';
import { readSummaryComment, summaryFromComments, writeSummaryComment } from '../pipeline/lib/summary-comment.mjs';
import { transcriptUsage } from '../pipeline/commands/cost.mjs';
import { UsageError } from '../pipeline/lib/cli.mjs';
import { emptyState, saveState } from '../pipeline/lib/state.mjs';

const NOW = Date.parse('2026-10-14T10:00:00Z');
const rec = () => emptyRecord({ repo: 'acme/widgets', pr: PR, branch: 'agent/feature', baseRef: 'main' });
const entry = (o = {}) => ({ phase: 'build', role: 'implementer', input: 100, output: 50, cacheRead: 10, cacheWrite: 5, usd: 0.25, ...o });

// ---- the pure ledger -------------------------------------------------------------------------------------------------

test('PHASES is the record steps plus other (the lib cannot import STEPS: run-record imports it)', () => {
  assert.deepEqual([...PHASES], [...STEPS, 'other']);
});

test('addCostEntry: several entries are summed in the total, per phase and per role', () => {
  let c = addCostEntry(null, entry());
  c = addCostEntry(c, entry({ phase: 'review', role: 'judge', input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, usd: 1.5 }));
  c = addCostEntry(c, entry({ input: 1, output: 1, cacheRead: 1, cacheWrite: 1, usd: 0.1 }));
  assert.deepEqual(c.total, { input: 1101, output: 251, cacheRead: 11, cacheWrite: 6, usd: 1.85, calls: 3 });
  assert.deepEqual(c.byPhase.build, { input: 101, output: 51, cacheRead: 11, cacheWrite: 6, usd: 0.35, calls: 2 });
  assert.equal(c.byPhase.review.usd, 1.5);
  assert.equal(c.byRole.implementer.calls, 2);
  assert.equal(c.byRole.judge.input, 1000);
});

test('addCostEntry: an unknown role or phase is booked as other, and the input is not mutated', () => {
  const before = emptyCost();
  const c = addCostEntry(before, entry({ role: 'wizard', phase: 'lunch' }));
  assert.ok(c.byRole.other && !c.byRole.wizard);
  assert.ok(c.byPhase.other && !c.byPhase.lunch);
  assert.ok(ROLES.includes('other') && ROLES.includes('controller'));
  assert.deepEqual(before, emptyCost());
});

// Failure caught: the Opus arbiter's cost books as "other" (the per-role breakdown hides what the Opus later rounds cost).
test('addCostEntry: a booking with role arbiter-opus is kept as arbiter-opus, not other', () => {
  const c = addCostEntry(emptyCost(), entry({ role: 'arbiter-opus', phase: 'review' }));
  assert.ok(c.byRole['arbiter-opus'] && !c.byRole.other);
});

test('addCostEntry: a negative or non-numeric amount is refused', () => {
  assert.throws(() => addCostEntry(null, entry({ input: -1 })), /input tokens/);
  assert.throws(() => addCostEntry(null, entry({ usd: 'lots' })), /usd/);
  assert.throws(() => addCostEntry(null, entry({ output: 1.5 })), /whole number/);
});

test('retries, sessions and guard blocks: counted, de-duplicated, and null stays null', () => {
  let c = addRetries(null);
  c = addRetries(c, 2);
  assert.equal(c.retries, 3);
  c = addSessions(addSessions(c, ['s1', 's2']), ['s2']);
  assert.deepEqual(c.sessions, ['s1', 's2']);
  assert.throws(() => addSessions(c, ['has space']), /plain id/);
  assert.equal(emptyCost().guardBlocks, null);
  assert.equal(setGuardBlocks(c, 4).guardBlocks, 4);
});

// ---- the run record ---------------------------------------------------------------------------------------------------

test('a record from before cost attribution (no cost section) still decodes, renders and checkpoints', () => {
  const old = rec();
  assert.equal(old.cost, undefined);
  const decoded = decodeRecord(`${MARKERS.summary}\n\n${encodeRecord(old)}`);
  assert.equal(decoded.status, 'ok');
  assert.ok(!renderStatusBlock(old).includes('Cost'));
  assert.equal(applyCheckpoint(old, { step: 'verify' }, { host: 'h', now: NOW }).cost, undefined);
});

test('applyCheckpoint: cost patches add up across checkpoints and survive the comment round trip', () => {
  let r = applyCheckpoint(rec(), { cost: { entry: entry(), sessions: ['sess-1'] } }, { host: 'h', now: NOW });
  r = applyCheckpoint(r, { cost: { entry: entry({ role: 'verifier', phase: 'verify', usd: 0.05 }), retries: 1 } }, { host: 'h', now: NOW });
  const back = decodeRecord(`${MARKERS.summary}\n\n${encodeRecord(r)}`);
  assert.equal(back.status, 'ok');
  assert.equal(back.record.cost.total.usd, 0.3);
  assert.equal(back.record.cost.retries, 1);
  assert.deepEqual(back.record.cost.sessions, ['sess-1']);
  assert.throws(() => applyCheckpoint(rec(), { cost: 'free' }, { host: 'h', now: NOW }), /cost must be an object/);
});

test('a malformed cost section makes the record invalid instead of throwing in a reader', () => {
  const bad = { ...rec(), cost: 'free' };
  assert.equal(decodeRecord(`${MARKERS.summary}\n\n${encodeRecord(bad)}`).status, 'invalid');
});

test('status block: shows totals, retries, guard blocks and the per-phase / per-role breakdown', () => {
  let r = applyCheckpoint(rec(), { cost: { entry: entry({ usd: 1.234 }), retries: 2, guardBlocks: 3 } }, { host: 'h', now: NOW });
  r = applyCheckpoint(r, { cost: { entry: entry({ role: 'judge', phase: 'review', input: 900, usd: 2 }) } }, { host: 'h', now: NOW });
  const block = renderStatusBlock(r);
  assert.match(block, /\*\*Cost:\*\* \$3\.23 · in 1,000 · out 100 · cache read 20 · cache write 10 · 2 calls/);
  assert.match(block, /\*\*Retries:\*\* 2 · \*\*Guard blocks:\*\* 3/);
  assert.match(block, /\*\*By phase:\*\* build \$1\.23 \(150 tok\) · review \$2\.00 \(950 tok\)/);
  assert.match(block, /\*\*By role:\*\* implementer \$1\.23 \(150 tok\) · judge \$2\.00 \(950 tok\)/);
});

// Issue #501: a plan review's cost folded into `other` (no phase fit it) and never showed ahead of build, so risky PRs looked cheaper than they were.
test('plan phase: a plan-review / plan-codex entry is booked under plan (not other), shown ahead of build and counted in the total', () => {
  let r = applyCheckpoint(rec(), { cost: { entry: entry({ usd: 1 }) } }, { host: 'h', now: NOW });
  r = applyCheckpoint(r, { cost: { entry: entry({ phase: 'plan', role: 'plan-review', input: 400, output: 100, usd: 3 }) } }, { host: 'h', now: NOW });
  r = applyCheckpoint(r, { cost: { entry: entry({ phase: 'plan', role: 'plan-codex', input: 50, output: 5, cacheRead: 0, cacheWrite: 0, usd: 0 }) } }, { host: 'h', now: NOW });
  assert.equal(r.cost.byPhase.other, undefined);
  assert.equal(r.cost.byRole.other, undefined);
  assert.equal(r.cost.byPhase.plan.calls, 2);
  assert.equal(r.cost.byRole['plan-review'].usd, 3);
  assert.equal(r.cost.total.usd, 4);
  const block = renderStatusBlock(r);
  assert.match(block, /\*\*Cost:\*\* \$4\.00 .* 3 calls/);
  assert.match(block, /\*\*By phase:\*\* plan \$3\.00 \(555 tok\) · build \$1\.00 \(150 tok\)/);
  assert.match(block, /\*\*By role:\*\* implementer \$1\.00 \(150 tok\) · plan-review \$3\.00 \(500 tok\) · plan-codex \$0\.00 \(55 tok\)/);
});

test('costLines: an unknown guard count shows a dash; a cost section with nothing in it shows nothing', () => {
  assert.deepEqual(costLines(emptyCost()), []);
  assert.match(costLines(addRetries(null)).join('\n'), /Guard blocks:\*\* —/);
  assert.deepEqual(costLines(undefined), []);
});

test('recordForOutcome: the record\'s sessions and guard count are kept as they are (new ones are cost bookings now, never written into the record)', () => {
  const start = applyCheckpoint(rec(), { cost: { sessions: ['a'], guardBlocks: 1 } }, { host: 'h', now: NOW });
  const same = recordForOutcome(start, { repo: 'acme/widgets', pr: PR, branch: 'agent/feature', baseRef: 'main', outcome: 'merged', host: 'h', now: NOW });
  assert.deepEqual([same.record.cost.sessions, same.record.cost.guardBlocks], [['a'], 1]);
  const more = recordForOutcome(start, { repo: 'acme/widgets', pr: PR, branch: 'agent/feature', baseRef: 'main', outcome: 'merged', host: 'h', now: NOW, sessions: ['b'], guardBlocks: 5 });
  assert.deepEqual([more.record.cost.sessions, more.record.cost.guardBlocks], [['a'], 1], 'sessions / guardBlocks given are not applied: P summary books them');
});

// ---- guard log + transcripts ---------------------------------------------------------------------------------------

const tmp = () => mkdtempSync(join(tmpdir(), 'run-cost-'));
const logLine = (session, extra = {}) => JSON.stringify({ ts: '2026-10-14T01:00:00Z', session, hook: 'guard-git', reason_code: 'x', cmd_hash: 'abc', ...extra });

test('readGuardLog: absent file counts nothing and says so', () => {
  assert.deepEqual(readGuardLog(join(tmp(), 'nope.jsonl'), ['s1']), { present: false, blocks: 0, bySession: {}, skipped: 0 });
});

test('readGuardLog: counts only the named sessions, per session', () => {
  const file = join(tmp(), 'guard-log.jsonl');
  writeFileSync(file, [logLine('s1'), logLine('s2'), logLine('s1'), logLine('other')].join('\n') + '\n');
  const r = readGuardLog(file, ['s1', 's2']);
  assert.deepEqual([r.present, r.blocks, r.bySession, r.skipped], [true, 3, { s1: 2, s2: 1 }, 0]);
  assert.equal(readGuardLog(file, []).blocks, 0);
});

// Failure caught (#1037): a session id that is also an Object.prototype name (SESSION_RE allows them) read the inherited function, the count became a string, setGuardBlocks threw and every later summary write failed.
test('readGuardLog: a session named like an Object.prototype member counts as a number and setGuardBlocks takes it', () => {
  const file = join(tmp(), 'guard-log.jsonl');
  const ids = ['toString', 'constructor', '__proto__', 'hasOwnProperty'];
  writeFileSync(file, [...ids.map((id) => logLine(id)), logLine('toString')].join('\n') + '\n');
  const r = readGuardLog(file, [...ids, 'quiet']);
  assert.equal(r.blocks, 5);
  for (const [id, n] of [['toString', 2], ['constructor', 1], ['__proto__', 1], ['hasOwnProperty', 1], ['quiet', 0]]) {
    assert.equal(Object.getOwnPropertyDescriptor(r.bySession, id)?.value, n, id);
  }
  const cost = setGuardBlocks(emptyCost(), r.blocks, r.bySession);
  assert.equal(Object.getOwnPropertyDescriptor(cost.guardBySession, 'toString').value, 2);
  assert.equal(costShapeProblem(cost), null);
});

// Failure caught (#1037): the replay merge read `merged[id]` on a plain object, so a session named `__proto__` was never stored (the assignment set the prototype) and its denies fell out of the total.
test('setGuardBlocks merge: a session named like an Object.prototype member keeps its count and joins the total', () => {
  const base = setGuardBlocks(emptyCost(), 2, { toString: 2 });
  // (an object literal's `__proto__:` sets the prototype, so build the replayed map with own properties)
  const replay = Object.fromEntries([['toString', 1], ['__proto__', 4], ['constructor', 3]]);
  const merged = setGuardBlocks(base, 0, replay, { merge: true, full: {} });
  for (const [id, n] of [['toString', 2], ['__proto__', 4], ['constructor', 3]]) {
    assert.equal(Object.getOwnPropertyDescriptor(merged.guardBySession, id)?.value, n, id);
  }
  assert.equal(merged.guardBlocks, 9);
  assert.equal(costShapeProblem(merged), null);
});

test('readGuardLog: malformed lines are skipped and counted, never trusted or thrown', () => {
  const file = join(tmp(), 'guard-log.jsonl');
  writeFileSync(file, [logLine('s1'), '{not json', '', JSON.stringify({ session: 42 }), '[]', 'null', logLine('s1')].join('\n'));
  const r = readGuardLog(file, ['s1']);
  assert.deepEqual([r.blocks, r.skipped], [2, 4]);
});

// Failure caught: `P cost --from-transcript` run right after an agent returns exited 2 (cannot read ... ENOENT) because the transcript was not on disk yet; one more look a moment later finds it.
test('transcriptUsage: a transcript that is not on disk yet is read again a few times before the read fails, and the failure names the likely cause', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-transcript-'));
  const file = join(dir, 'agent.jsonl');
  const line = JSON.stringify({ message: { id: 'm1', model: 'claude-sonnet-5-5', usage: { input_tokens: 7, output_tokens: 3 } } });
  const sleeps = [];
  const late = transcriptUsage(file, dir, undefined, { sleep: (ms) => { sleeps.push(ms); if (sleeps.length === 2) writeFileSync(file, `${line}\n{"message":{"id":"m2","usa`); }, tries: 5, delayMs: 500 });
  assert.equal(sleeps.length, 2, 'two waits, then it was there');
  assert.deepEqual([late.input, late.output, late.messages], [7, 3, 1], 'a half-written last line is skipped, the rest counts');

  const never = [];
  assert.throws(
    () => transcriptUsage(join(dir, 'missing.jsonl'), dir, undefined, { sleep: (ms) => never.push(ms), tries: 4, delayMs: 500 }),
    (err) => err instanceof UsageError && /cannot read .*missing\.jsonl \(ENOENT\)/.test(err.message) && /not be on disk yet/.test(err.message) && /4 tries/.test(err.message),
  );
  assert.equal(never.length, 3, 'tries - 1 waits, never after the last look');
});

test('usageFromTranscript: sums message.usage, counting a streamed message id once', () => {
  const line = (id, u) => JSON.stringify({ type: 'assistant', message: { id, usage: u } });
  const text = [
    line('m1', { input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 10 }),
    line('m1', { input_tokens: 3, output_tokens: 9, cache_read_input_tokens: 100, cache_creation_input_tokens: 10 }),
    line('m2', { input_tokens: 1, output_tokens: 2 }),
    'garbage', JSON.stringify({ type: 'user', message: { content: 'hi' } }),
  ].join('\n');
  assert.deepEqual(usageFromTranscript(text), {
    input: 4, output: 11, cacheRead: 100, cacheWrite: 10, usd: 0, messages: 2, unpricedMessages: 2,
    byPrice: { 'unknown|std|std': { input: 4, output: 11, cacheRead: 100, cacheWrite5m: 10, cacheWrite1h: 0, messages: 2 } },
  });
});

test('list prices: each transcript message at its own model, unknown models add tokens and no USD', () => {
  const line = (id, model, u) => JSON.stringify({ type: 'assistant', message: { id, model, usage: u } });
  const text = [
    line('a', 'claude-sonnet-5-5', { input_tokens: 1e6 }), // $2
    line('b', 'claude-opus-5-5', { output_tokens: 1e6, cache_read_input_tokens: 1e6 }), // $20 + $0.2
    line('c', 'claude-haiku-5-5', { cache_creation_input_tokens: 1e6 }), // $0.625 (a prompt over 100K: the higher Haiku 5.5 row)
    line('d', 'some-other-model', { input_tokens: 1e6 }),
  ].join('\n');
  const u = usageFromTranscript(text);
  assert.equal(u.usd, 22.825);
  assert.equal(u.unpricedMessages, 1);
  assert.equal(u.input, 2e6);
  assert.equal(listPriceUsd('fable', { input: 1e6, output: 1e6 }), 48, 'a bare family name is its newest row (Fable 5.2: 8 + 40)');
  assert.equal(listPriceUsd('gpt-5', { input: 1 }), null);
  assert.equal(modelFamily('Claude-Sonnet-5-5[1m]'), 'sonnet');
});

// ---- the CLI -------------------------------------------------------------------------------------------------------

// The fake gh REMEMBERS the PR's comments (what a post or an edit wrote is what the next listing shows): `P cost` posts a comment per booking and reads the PR back, so a test runs the
// real sequence of writers. `stateful` swaps the scenario's scripted gh for it (`comments`: what the PR already holds); `costCli` does so on first use.
// `repos`: what GitHub answers a read of another repository ({ 'old/name': 'acme/widgets' }; a slug left out fails the read): its name, and its id, which is this repository's (1012,
// the pull reply's) when the name is, else another one. [name, id] sets the two apart.
const stateful = (s, comments = [], repos = {}) => {
  const lookups = Object.entries(repos).flatMap(([slug, answer]) => {
    const [full, id] = Array.isArray(answer) ? answer : [answer, answer.toLowerCase() === 'acme/widgets' ? 1012 : 2000];
    return [['full_name', full], ['id', id]].map(([field, value]) => ({ match: `^api repos/${slug} --jq \\.${field}$`, stdout: `${value}\n` }));
  });
  s.fake = createCommentsGh(ghEntries({ prHead: s.head, extra: [{ match: '^pr view 12 --json title', stdoutJson: { title: 'T' } }, ...lookups] }), { comments });
  return s;
};
const ensureStateful = (s) => (typeof s.fake.comments === 'function' ? s : stateful(s));
function existing(record, sections = '') {
  let body = '';
  try {
    writeSummaryComment({ viewer: () => 'me', listComments: () => [], upsertComment: (n, m, b) => { body = b; return { id: 77, url: 'u', action: 'created' }; } }, PR, { record, sections });
  } catch (err) {
    // a fixture record whose comment is over the size limit (#1003's "too big to freeze" base): writeSummaryComment refuses it (#1035), the decoder needs only the marker and the record
    if (err.code !== 'record-unwritable') throw err;
    body = `${MARKERS.summary}\n\n${encodeRecord(record)}`;
  }
  return { id: 77, user: { login: 'me' }, body, html_url: 'https://github.com/acme/widgets/pull/12#issuecomment-77' };
}
// The PR already holds this summary comment (and nothing else): a fresh stateful gh.
const withComment = (s, comment, repos) => stateful(s, comment ? [comment] : [], repos);
// What the PR's comments say now: the summary read the way every reader reads it (the record's cost section plus the bookings, replayed) and the record itself.
const summaryNow = (s) => summaryFromComments(s.fake.comments(), 'me', PR, 'PR_node_12');
const written = (s) => {
  const sum = summaryNow(s);
  assert.equal(sum.cost.unavailable, undefined, 'the cost replays');
  return { cost: sum.cost.mode === 'bookings' ? sum.cost.cost : sum.record?.cost, record: sum.record };
};
// The posted bookings (the comments P cost wrote), oldest first.
const bookingComments = (s) => s.fake.comments().filter((c) => c.body.startsWith('<!-- claude-pipeline:event:cost-booking:'));
const costCli = (s, args, env = {}) => cli(['cost', '--pr', String(PR), ...args], { dir: ensureStateful(s).repo.dir, fake: s.fake, env: { ...s.env, ...env } });

// Issue #958: the run record is one editable comment and GitHub has no conditional edit, so a writer that read before another one wrote put its own total back and the other booking dropped out of the PR total.
test('P cost: a booking survives a record write that read the PR before it (interleaved writers, #958)', () => {
  const s = scenario();
  const book = (usd) => costCli(s, ['--phase', 'build', '--role', 'implementer', '--input', '10', '--usd', String(usd)]);
  const a = book(1);
  assertExit(a, 0);
  const stale = s.fake.comments();
  const b = book(2);
  assertExit(b, 0);
  // a checkpoint (any run-record writer) whose read predates booking B
  s.fake.freeze(stale);
  assertExit(cli(['checkpoint', '--pr', String(PR), '--step', 'review'], { dir: s.repo.dir, fake: s.fake, env: s.env }), 0);
  s.fake.unfreeze();
  const c = book(4);
  assertExit(c, 0);
  assert.deepEqual([a.json.call.usd, b.json.call.usd, c.json.call.usd], [1, 2, 4], 'each call reports its own figure');
  assert.deepEqual([written(s).cost.total.usd, written(s).cost.total.calls], [7, 3], 'all three bookings are in the total');
});

const book1 = (s, extra = []) => costCli(s, ['--phase', 'build', '--role', 'implementer', '--input', '10', '--usd', '2', ...extra]);
const checkpoint = (s) => cli(['checkpoint', '--pr', String(PR), '--step', 'review'], { dir: s.repo.dir, fake: s.fake, env: s.env });
const summaryBody = (s) => s.fake.comments().filter((c) => c.body.startsWith(MARKERS.summary)).at(-1).body;

// A record write that comes after a booking must show it once (the status block adds the bookings up) and must not copy it into the record it encodes (the next read would count it twice).
test('P cost: a booking after the summary comment shows once in the block after any number of record writes, and the encoded record stays the legacy base (#958)', () => {
  const s = scenario();
  withComment(s, existing({ ...rec(), cost: addCostEntry(emptyCost(), entry({ usd: 1 })) }));
  assertExit(book1(s), 0);
  for (let i = 0; i < 2; i++) {
    assertExit(checkpoint(s), 0);
    assert.match(summaryBody(s), /\*\*Cost:\*\* \$3\.00 · in 110 /, 'legacy $1 plus the booking $2, once');
    assert.equal(decodeRecord(summaryBody(s)).record.cost.total.usd, 1, 'the encoded record keeps only its own cost');
  }
  assert.equal(written(s).cost.total.usd, 3);
});

// merge.mjs refuses when recorder.update returns null: a booking nobody can read must show as a note, never fail the write.
test('a record write still succeeds, and says so in the block, when a booking of ours cannot be read (#958)', () => {
  const s = scenario();
  assertExit(book1(s), 0);
  s.fake.addComment({ body: '<!-- claude-pipeline:event:cost-booking:broken -->\n\nx\n\n<!-- claude-pipeline:event-data:AAAA -->' });
  assertExit(checkpoint(s), 0);
  assert.match(summaryBody(s), /cost unavailable: a cost booking could not be read/);
});

// ---- the one reader (prCost) and the first booking's decision (legacyBase) -----------------------------------------------------------------

const NODE = 'PR_node_12';
const sumC = (id, record, o = {}) => ({ ...existing(record), id, ...o });
const bk = (id, bid, data, o = {}) => ({ id, user: { login: o.login ?? 'me' }, body: renderEvent('cost-booking', bid, 'Cost booked.', { id: bid, pr: o.pr ?? PR, prNode: o.node ?? NODE, ...data }) });
const priced = (usd) => addCostEntry(emptyCost(), entry({ usd }));
const e2 = { entry: entry({ usd: 2 }) };
const base40 = { baseDecision: { kind: 'base', cost: priced(40) } };
const read = (comments, o = {}) => prCost({ comments, viewer: 'me', pr: PR, prNode: NODE, ...o });
const usdOf = (r) => r.cost?.total.usd;

// The replay keeps every transcript's ledger (evict: false): the record's 200-key window would forget transcript A and book it in full again.
test('prCost: a transcript unchanged since its first booking books 0 even after 200 other transcripts (no eviction in a replay)', () => {
  const usage = (n) => ({ input: n, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0, byPrice: {} });
  const one = (cid, id, key, n, extra = {}) => bk(cid, id, { entry: entry({ input: n, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0 }), transcript: { key, usage: usage(n) }, ...extra });
  const comments = [one(1, 'b-a1', 'a.jsonl', 10, { baseDecision: { kind: 'empty' } }), ...Array.from({ length: 200 }, (_, i) => one(2 + i, `b-${i}`, `k${i}.jsonl`, 1)), one(300, 'b-a2', 'a.jsonl', 10)];
  const r = read(comments);
  assert.equal(r.contributions.get('b-a2').input, 0);
  assert.equal(r.cost.total.input, 210);
});

// #1003: a booking made while the summary held the legacy $40 must keep $40 whatever copied summaries come later or earlier.
test('prCost: the first booking freezes the legacy $40; a newer OR older copied summary of another PR changes nothing (#1003)', () => {
  const own = sumC(1, { ...rec(), cost: priced(40) });
  const copy = (id) => sumC(id, { ...rec(), pr: 8, cost: priced(7) });
  const first = bk(3, 'b-1', { ...e2, ...base40 });
  assert.equal(usdOf(read([own, first])), 42);
  assert.equal(usdOf(read([own, first, copy(5)])), 42, 'a copy after the booking');
  assert.equal(usdOf(read([own, copy(2), first])), 42, 'a copy before the booking');
  assert.equal(legacyBase([own, copy(2)], 'me', PR).baseDecision.kind, 'base', 'a copy never suppresses the older own record at the first booking');
  assert.equal(legacyBase([copy(2)], 'me', PR).baseDecision.kind, 'empty');
});

test('legacyBase: a summary that cannot be trusted at the first booking makes the base unknown, never "no legacy cost" (#1003)', () => {
  const bodyWith = (extra) => ({ ...sumC(1, { ...rec(), cost: priced(40) }), body: `${sumC(1, { ...rec(), cost: priced(40) }).body}${extra}` });
  const kind = (...comments) => legacyBase(comments, 'me', PR).baseDecision.kind;
  assert.equal(kind(sumC(1, rec())), 'empty', 'a record without cost');
  assert.equal(kind({ id: 1, user: { login: 'me' }, body: `${MARKERS.summary}\n\nold summary, no record` }), 'empty', 'a marker-free legacy summary');
  assert.equal(kind({ id: 1, user: { login: 'me' }, body: `${MARKERS.summary}\n\n<!-- claude-pipeline:record:bm90LWpzb24= -->` }), 'unknown', 'invalid');
  assert.equal(kind({ id: 1, user: { login: 'me' }, body: `${MARKERS.summary}\n\n<!-- claude-pipeline:record:!!!! -->` }), 'unknown', 'text the decoder pattern does not match');
  assert.equal(kind(bodyWith('\n<!-- claude-pipeline:record:!!!! -->')), 'unknown', 'a valid marker followed by a damaged last one');
  assert.equal(kind(sumC(1, { ...rec(), cost: priced(40) }), sumC(2, { ...rec(), cost: priced(50) })), 'unknown', 'two own records, two costs');
  assert.equal(kind(sumC(1, { ...rec(), cost: { ...priced(40), total: { ...priced(40).total, usd: '40' } } })), 'unknown', 'a money string');
  assert.equal(kind(sumC(1, { ...rec(), cost: { ...priced(40), total: { ...priced(40).total, usd: null } } })), 'unknown', 'R1-B7: total.usd nulled while the breakdown still holds $40: frozen as $0 it would book $2 beside $42 of breakdown');
  assert.equal(kind(sumC(1, { ...rec(), cost: { ...priced(40), total: { ...priced(40).total, usd: 7 } } })), 'unknown', 'R1-B7: the phases add up to $40, the total says $7');
  const roleOnly = priced(40);
  assert.equal(kind(sumC(1, { ...rec(), cost: { ...roleOnly, total: { ...roleOnly.total, usd: 0 }, byPhase: {} } })), 'unknown', 'R2-B4: total.usd 0, no phases, byRole still $40');
  const roundOnly = { ...priced(40), total: { ...priced(40).total, usd: 0 }, byPhase: {}, byRole: {}, byRound: { 1: { usd: 40, calls: 1 } } };
  assert.equal(kind(sumC(1, { ...rec(), cost: roundOnly })), 'unknown', 'R3-B3: total.usd 0, no phases or roles, round 1 alone holds $40');
  assert.equal(kind(sumC(1, { ...rec(), cost: { ...priced(40), total: { ...priced(40).total, calls: 3 }, byPhase: { build: { usd: 40.005, calls: 3 } }, byRole: { implementer: { usd: 40, calls: 3 } } } })), 'unknown', 'R3-B4: a breakdown half a cent over the total is not rounding (3 calls round by a micro-dollar each)');
  assert.equal(kind(sumC(1, { ...rec(), cost: { ...priced(40), total: { ...priced(40).total, calls: 5 }, byPhase: { build: { usd: 40.000002, calls: 5 } }, byRole: { implementer: { usd: 40, calls: 5 } } } })), 'base', 'R3-B4: the rounding of 5 booked calls (2e-6) is not damage');
  assert.equal(kind(sumC(1, { ...rec(), cost: priced(40) }), sumC(2, rec())), 'base', 'a fresh own record without cost beside the $40 one (a copy turned into a record by a writer) is not ambiguous');
  assert.deepEqual(legacyBase([sumC(1, { ...rec(), cost: priced(40) })], 'me', PR).baseDecision.cost, priced(40), 'frozen byte-equal');
});

test('prCost: two first bookings that raced with unequal decisions: the earliest comment decides, the base counts at most once (Review Focus 1)', () => {
  const full = { ...e2, ...base40 };
  const empty = { ...e2, baseDecision: { kind: 'empty' } };
  const unknown = { ...e2, baseDecision: { kind: 'unknown', why: 'ambiguous' } };
  assert.equal(usdOf(read([bk(3, 'a', full), bk(4, 'b', empty)])), 44, 'base first: 40 + 2 + 2');
  assert.equal(usdOf(read([bk(3, 'b', empty), bk(4, 'a', full)])), 4, 'empty first: the later $40 snapshot is ignored');
  assert.equal(usdOf(read([bk(3, 'a', empty), bk(4, 'b', unknown)])), 4);
  assert.match(read([bk(3, 'b', unknown), bk(4, 'a', empty)]).unavailable, /ambiguous/, 'unknown first: unavailable, not the bookings alone');
});

test('prCost: a number that cannot be trusted is unavailable, never a smaller total (corrupt, no decision, cut list, node unreadable, copies)', () => {
  const good = bk(3, 'a', { ...e2, baseDecision: { kind: 'empty' } });
  const corrupt = { id: 9, user: { login: 'me' }, body: '<!-- claude-pipeline:event:cost-booking:x -->\n\nx\n\n<!-- claude-pipeline:event-data:AAAA -->' };
  assert.match(read([corrupt]).unavailable, /could not be read/, 'corrupt only');
  assert.match(read([good, corrupt]).unavailable, /could not be read/, 'corrupt among valid ones');
  assert.match(read([bk(3, 'a', e2)]).unavailable, /no base decision/);
  assert.match(read([good], { complete: false }).unavailable, /incomplete/);
  assert.match(read([good], { prNode: () => { throw new Error('502'); } }).unavailable, /node id/);
  assert.match(read([good], { prNode: '' }).unavailable, /node id/, 'a missing node is unavailable, not Mode L');
  const foreign = bk(3, 'f', { ...e2, baseDecision: { kind: 'empty' } }, { node: 'PR_other' });
  const only = read([foreign]);
  assert.deepEqual([only.mode, only.warnings.length], ['legacy', 1], 'foreign only: Mode L with a warning');
  let called = 0;
  assert.deepEqual(read([sumC(1, rec())], { prNode: () => { called += 1; return NODE; } }), { mode: 'legacy', warnings: [] });
  assert.equal(called, 0, 'no booking comment: the node is never read');
});

test('prCost: the run record\'s cost changing after the first booking (an older CLI booked here) is a warning, not part of the number', () => {
  const r = read([sumC(1, { ...rec(), cost: priced(40) }), bk(3, 'a', { ...e2, ...base40 }), sumC(4, { ...rec(), cost: priced(45) })]);
  assert.equal(usdOf(r), 42);
  assert.match(r.warnings.join('\n'), /run record's cost changed after the first booking/);
  assert.deepEqual(read([sumC(1, { ...rec(), cost: priced(40) }), bk(3, 'a', { ...e2, ...base40 })]).warnings, []);
});

test('costMoneyProblem: a genuine priced legacy record passes; a money string, NaN or Infinity does not', () => {
  const real = addCostEntry(emptyCost(), entry({ usd: 1.5, round: 2, byPrice: { 'claude-fable-5-2|std|std': { input: 1, output: 2, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, messages: 1 } }, priceTable: PRICE_TABLE_DATE }));
  const withLedger = deductBookedTranscript(addSessions(real, ['s1']), entry({ usd: 0 }), { key: 'a.jsonl-abc', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, usd: 0, byPrice: {} } }).cost;
  assert.equal(costMoneyProblem(withLedger), null);
  assert.equal(costMoneyProblem(undefined), null);
  for (const bad of ['40', Number.NaN, Infinity, -1]) assert.notEqual(costMoneyProblem({ ...real, total: { ...real.total, usd: bad } }), null, String(bad));
  assert.notEqual(costMoneyProblem({ ...real, byRole: { judge: { usd: '1' } } }), null);
  assert.notEqual(costMoneyProblem({ ...real, sessions: ['bad id'] }), null);
});

// R4-B2: total.calls only widens the rounding slack, so it must agree with the phase and role call counts (addCostEntry adds one call to all three) and the slack is capped.
test('R4-B2 costMoneyProblem: an inflated total.calls, or a call count that widens the slack past a cent, is not a genuine cost (#1003)', () => {
  const sized = (calls, { totalUsd, breakdownUsd }) => ({ ...priced(40), total: { ...priced(40).total, usd: totalUsd, calls }, byPhase: { build: { usd: breakdownUsd, calls } }, byRole: { implementer: { usd: breakdownUsd, calls } } });
  assert.equal(costMoneyProblem(sized(5, { totalUsd: 40, breakdownUsd: 40.000002 })), null, 'genuine rounding of 5 calls, calls equal everywhere');
  const inflated = { ...priced(40), total: { ...priced(40).total, usd: 39.99, calls: 1_000_000 }, byPhase: { build: { usd: 40, calls: 3 } }, byRole: { implementer: { usd: 40, calls: 3 } } };
  assert.notEqual(costMoneyProblem(inflated), null, 'total.calls 1,000,000 against 3 phase calls');
  const roleOff = { ...sized(3, { totalUsd: 40, breakdownUsd: 40 }), byRole: { implementer: { usd: 40, calls: 2 } } };
  assert.notEqual(costMoneyProblem(roleOff), null, 'the role calls must add up to total.calls too');
  assert.notEqual(costMoneyProblem(sized(2_000_000, { totalUsd: 39, breakdownUsd: 40 })), null, 'a $1 gap is not rounding whatever the call count (calls equal everywhere)');
});

test('P cost: when the answer to the booking is not confirmed, the call is not booked twice and the warning names the booking id (#958)', () => {
  const noList = scenario();
  stateful(noList).fake.setFail({ list: true });
  const a = book1(noList);
  assertExit(a, 1);
  assert.deepEqual([a.json.recorded, a.json.call, a.json.cost, bookingComments(noList).length], [false, null, null, 0], 'a failing pre-post read: nothing is posted');
  assert.match(a.json.warnings.join('\n'), /not booked/);
  const lost = scenario();
  stateful(lost).fake.setFail({ lostAnswer: true });
  const b = book1(lost);
  assertExit(b, 0);
  assert.deepEqual([b.json.confirmed, b.json.cost.total.usd], [true, 2], 'the POST answer was lost but the listing finds the id: booked, not an error');
  const notPosted = scenario();
  stateful(notPosted).fake.setFail({ write: true });
  const c = book1(notPosted);
  assertExit(c, 1);
  assert.equal(c.json.outcome, 'unknown');
  assert.match(c.json.warnings.join('\n'), new RegExp(`look for id ${c.json.id} on the PR before booking again`));
  const neither = scenario();
  stateful(neither).fake.setFail({ write: true, list: true });
  assert.equal(book1(neither).json.recorded, false);
});

// gh exits 0 with an empty answer to a POST that landed: the unusable answer is an unknown outcome (looked up by id), not "not booked" (a retry would book a hand-entered amount twice).
test('R1-B1 P cost: a POST whose answer is empty is looked up by its id, not reported as not booked (#958)', () => {
  const s = scenario();
  stateful(s).fake.setFail({ emptyAnswer: true });
  const r = book1(s);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.deepEqual([r.json.recorded, r.json.confirmed, r.json.cost.total.usd], [true, true, 2]);
  assert.equal(bookingComments(s).length, 1, 'booked once');
});

// A summary the viewer wrote on another PR (copied by hand) brings no cost: a record write rejects it, so the total shown before and after must agree.
test('R1-B2 summaryFromComments: a record bound to another PR is no cost base (#958)', () => {
  const other = sumC(1, { ...rec(), pr: PR - 1, cost: priced(7) });
  const own = sumC(2, { ...rec(), cost: priced(40) });
  const booking = bk(9, 'b-1', { ...e2, ...base40 });
  assert.equal(summaryFromComments([own, booking, other], 'me', PR, NODE).cost.cost.total.usd, 42, 'the frozen $40 + the booking; the copy\'s $7 never counts');
  assert.equal(summaryFromComments([booking], 'me', PR, NODE).cost.cost.total.usd, 42, 'and with no summary at all: the booking carries its own base');
});

// A sections-only write keeps the copied record (as before #958) but must show the reader's total: the status block would otherwise show another PR's cost.
test('R8-B1 writeSummaryComment: a sections-only write of a summary copied from another PR does not show its cost (#958)', () => {
  const other = sumC(1, { ...rec(), pr: PR - 1, cost: priced(40) });
  const booking = bk(9, 'b-1', { ...e2, baseDecision: { kind: 'empty' } });
  let body = '';
  const gh = { viewer: () => 'me', listComments: () => [other, booking], repo: () => ({ slug: 'acme/widgets', host: 'github.com' }), api: () => ({ node_id: NODE, html_url: 'https://github.com/acme/widgets/pull/12' }), updateComment: (id, m, b) => { body = b; return { id, url: 'u', action: 'updated' }; } };
  const r = writeSummaryComment(gh, PR, { sections: 'notes' });
  assert.equal(r.cost.cost.total.usd, 2, 'only this PR\'s booking');
  assert.doesNotMatch(body, /\$4[02]/, 'the status block does not show the other PR\'s $40');
});

// Failure caught (#2017): GH_REPO names another repository with the same PR number, `gh pr view` (which follows it) answers THAT PR's id, and every booking of this PR was read as a foreign copy:
// the legacy cost was shown as right, with a wrong warning. The id is read by the writer's route instead, and a reply from another server (GH_HOST) is no id: unavailable, never a smaller total.
test('#2017 readSummaryComment: bookings are compared with the REST id the writer used, not the `gh pr view` one; another server\'s reply is unavailable; a PR without bookings reads no id', () => {
  const own = sumC(2, { ...rec(), cost: priced(40) });
  const booking = bk(9, 'b-1', { ...e2, ...base40 });
  let reads = 0;
  const gh = (comments, html = 'https://github.com/acme/widgets/pull/12') => ({
    viewer: () => 'me', listComments: () => comments, prView: () => ({ id: 'PR_node_other' }), repo: () => ({ slug: 'acme/widgets', host: 'github.com' }),
    api: (method, path) => { reads += 1; assert.equal(`${method} ${path}`, `GET repos/acme/widgets/pulls/${PR}`); return { node_id: NODE, html_url: html }; },
  });
  const cost = readSummaryComment(gh([own, booking]), PR).cost;
  assert.deepEqual([cost.cost?.total.usd, cost.warnings], [42, []]);
  assert.match(readSummaryComment(gh([own, booking], 'https://ghe.example/acme/widgets/pull/12'), PR).cost.unavailable, /node id could not be read/);
  reads = 0;
  assert.equal(readSummaryComment(gh([own]), PR).cost.mode, 'legacy');
  assert.equal(reads, 0, 'no booking: no extra read');
});

// The replay is never written back, so it caps no session: whichever side (frozen base or bookings) holds 20, every session stays and the guard-deny read sees them all.
test('R1-B8 / R2-B1 prCost: 20 frozen-base sessions and 20 booked ones are all kept, in either order (#958)', () => {
  const ids = (p) => Array.from({ length: 20 }, (_, i) => `${p}-${i}`);
  const booked = (p, decision) => ids(p).map((id, i) => bk(i + 1, `b-${i}`, { sessions: [id], ...(i === 0 ? { baseDecision: decision } : {}) }));
  const r = read(booked('new', { kind: 'base', cost: addSessions(emptyCost(), ids('old')) }));
  assert.deepEqual([...r.cost.sessions].sort(), [...ids('old'), ...ids('new')].sort());
  assert.equal(read(booked('x', { kind: 'base', cost: addSessions(emptyCost(), ['new']) })).cost.sessions.length, 21);
});

// A legacy cost section with `n` transcripts of incompressible numbers: big enough to push a frozen base over GitHub's comment limit.
const bigLegacy = (n) => {
  let x = 12345;
  const rnd = () => (x = (x * 1103515245 + 12345) % 2147483648);
  const cost = priced(40);
  cost.transcripts = {};
  for (let i = 0; i < n; i++) {
    cost.transcripts[`k${i}-${rnd()}.jsonl`] = { input: rnd(), output: rnd(), cacheRead: rnd(), cacheWrite: rnd(), usd: rnd() / 1e6, byPrice: Object.fromEntries(Array.from({ length: 12 }, () => [`m${rnd()}|std|std`, { input: rnd(), output: rnd(), cacheRead: rnd(), cacheWrite5m: rnd(), cacheWrite1h: rnd(), messages: rnd() % 1000 }])) };
  }
  return cost;
};

// Failure: a first booking carrying a frozen base too big for one comment would be refused by GitHub, or (if cut) silently replaced by a smaller total.
test('P cost: a first booking whose frozen base is over the comment limit posts "unknown" (cost unavailable, still bookable); one just under the limit posts the base and round-trips (#1003)', () => {
  const over = withComment(scenario(), existing({ ...rec(), cost: bigLegacy(120) }));
  const a = costCli(over, ['--phase', 'build', '--role', 'implementer', '--input', '10', '--usd', '2']);
  assertExit(a, 0, a.stderr + a.stdout);
  const first = bookingComments(over)[0];
  assert.ok(renderEvent('cost-booking', 'x', 's', { id: 'x', pr: PR, prNode: NODE, baseDecision: { kind: 'base', cost: bigLegacy(120) }, ...e2 }).length > 65000, 'the fixture really crosses the limit with its base frozen');
  assert.equal(parseEvent(first.body).data.baseDecision.kind, 'unknown');
  assert.ok(first.body.length < 65000);
  assert.match(JSON.stringify(summaryFromComments(over.fake.comments(), 'me', PR, 'PR_node_12').cost), /too big to freeze/);
  assert.equal(a.json.cost, null, 'unavailable, never a smaller total');
  const under = withComment(scenario(), existing({ ...rec(), cost: bigLegacy(60) }));
  const b = costCli(under, ['--phase', 'build', '--role', 'implementer', '--input', '10', '--usd', '2']);
  assertExit(b, 0, b.stderr + b.stdout);
  assert.equal(b.json.cost.total.usd, 42);
  const underBody = bookingComments(under)[0].body;
  assert.ok(underBody.length > 20000 && underBody.length < 65000, `the base fits: ${underBody.length}`);
  assert.equal(parseEvent(underBody).data.baseDecision.kind, 'base');
});

// Failure (Codex P1): a newer copy of another PR's summary after the first booking, then a record write, must not turn the $40 legacy base into "just the bookings".
test('P cost: legacy $40 + booking $2, then a viewer-authored copy of PR 8\'s summary and a record write: the shown total stays $42 (#1003)', () => {
  const s = withComment(scenario(), existing({ ...rec(), cost: priced(40) }));
  assertExit(book1(s), 0);
  s.fake.addComment({ body: existing({ ...rec(), pr: 8, cost: priced(7) }).body });
  assertExit(checkpoint(s), 0);
  assert.match(summaryBody(s), /\*\*Cost:\*\* \$42\.00/);
  assert.equal(summaryNow(s).cost.cost.total.usd, 42);
});

// Failure: an own summary from a NEWER CLI is unreadable here; booking anyway would freeze a permanent "unknown" (or a wrong base).
test('P cost: an own summary from a newer CLI means nothing is posted ("update the pipeline CLI first")', () => {
  const newer = { id: 77, user: { login: 'me' }, body: `${MARKERS.summary}\n\n${encodeRecord({ ...rec(), v: 999 })}` };
  const s = withComment(scenario(), newer);
  const r = book1(s);
  assertExit(r, 1);
  assert.match(r.json.warnings.join('\n'), /update the pipeline CLI first/);
  assert.equal(bookingComments(s).length, 0);
});

// R1-B1: the first booking freezes the legacy cost for good, so a summary copied from ANOTHER repository's PR with the same number (other branch) must not become the base; a renamed repository (same branch) still is the PR's own.
test('R1-B1 P cost: a $40 summary copied from another repository\'s PR of the same number is no frozen base (a $2 first booking stays $2); a renamed repository still freezes its $40 (#1003)', () => {
  const copied = withComment(scenario(), existing({ ...rec(), repo: 'other/app', branch: 'agent/other', cost: priced(40) }));
  const a = book1(copied);
  assertExit(a, 0, a.stderr + a.stdout);
  assert.equal(a.json.cost.total.usd, 2, 'not $42');
  assert.equal(parseEvent(bookingComments(copied)[0].body).data.baseDecision.kind, 'empty');
  assert.match(a.json.warnings.join('\n'), /does not belong|another PR|copied/);
  const renamed = withComment(scenario(), existing({ ...rec(), repo: 'old/name', cost: priced(40) }), { 'old/name': 'acme/widgets' });
  const b = book1(renamed);
  assertExit(b, 0, b.stderr + b.stdout);
  assert.equal(b.json.cost.total.usd, 42, 'a repository rename keeps the PR\'s own record: its $40 is frozen');
});

// R2-B2: a record naming THIS repository and PR is the PR's own whatever its branch (an old record has none; a PR's branch can be renamed): the same rule as stats.
test('R2-B2 P cost: this repository\'s own $40 record with no branch, or with another branch than the PR\'s, is still frozen; a cost section with no repository is unknown (#1003)', () => {
  const noBranch = withComment(scenario(), existing({ ...rec(), branch: undefined, cost: priced(40) }));
  const a = book1(noBranch);
  assertExit(a, 0, a.stderr + a.stdout);
  assert.equal(a.json.cost.total.usd, 42, 'a record without a branch is not a copy');
  const renamedBranch = withComment(scenario(), existing({ ...rec(), repo: 'ACME/Widgets', branch: 'agent/old-name', cost: priced(40) }));
  const b = book1(renamedBranch);
  assertExit(b, 0, b.stderr + b.stdout);
  assert.equal(b.json.cost.total.usd, 42, 'a renamed head branch (and a slug that differs only in case) is not a copy');
  assert.equal(parseEvent(bookingComments(renamedBranch)[0].body).data.baseDecision.kind, 'base');
  const noRepo = legacyBase([sumC(1, { ...rec(), repo: undefined, cost: priced(40) })], 'me', PR, { repo: 'acme/widgets', branch: 'agent/feature' });
  assert.equal(noRepo.baseDecision.kind, 'unknown', 'a cost section that cannot be placed is never read as "no legacy cost"');
});

// R3-B2: a record of another slug with NO branch (an old record) is the PR's own only when GitHub says the old slug was renamed to this repository: the same lookup, not a silent drop of its $40.
test('R3-B2 P cost: a branch-less $40 record of another slug is frozen when GitHub says it was renamed to this repository, a copy (\$2) when it names another repository (#1003)', () => {
  // R4-B1: emptyRecord writes `branch: ''` (not a missing branch) for a record made without one: it is the same "no branch" case
  for (const branch of [undefined, '']) {
    const old = () => existing({ ...rec(), repo: 'old/name', branch, cost: priced(40) });
    const renamed = withComment(scenario(), old(), { 'old/name': 'acme/widgets' });
    const a = book1(renamed);
    assertExit(a, 0, a.stderr + a.stdout);
    assert.equal(a.json.cost.total.usd, 42, `the renamed repository's record with branch ${JSON.stringify(branch)} keeps its $40`);
    const copied = withComment(scenario(), old(), { 'old/name': 'other/app' });
    const b = book1(copied);
    assertExit(b, 0, b.stderr + b.stdout);
    assert.equal(b.json.cost.total.usd, 2, 'a copy from another repository: not $42');
    assert.match(b.json.warnings.join('\n'), /another PR|copied/);
    const unread = withComment(scenario(), old());
    assertExit(book1(unread), 1);
    assert.equal(bookingComments(unread).length, 0, 'nothing is posted on a guess');
  }
});

// #1043 (R3-B1): an outcome-only `P summary` (no booking) used to rewrite a copied record's slug to the live one, so the first booking later saw a matching slug and froze the copied $40.
test('#1043 P summary: a $40 summary copied from another repository (same PR number and branch), then an outcome-only summary, then a $2 booking is $2; a confirmed rename keeps its $40; a failed lookup adopts as before with a warning', () => {
  const old = () => existing({ ...rec(), repo: 'old/name', cost: priced(40) });
  const outcome = (s) => cli(['summary', '--pr', String(PR), '--outcome', 'merged'], { dir: s.repo.dir, fake: s.fake, env: s.env });
  const copied = withComment(scenario(), old(), { 'old/name': 'other/app' });
  const a = outcome(copied);
  assertExit(a, 0, a.stderr + a.stdout);
  assert.equal(decodeRecord(summaryBody(copied)).record.repo, 'acme/widgets');
  assert.equal(decodeRecord(summaryBody(copied)).record.cost, undefined, 'the copied $40 is not carried into this PR\'s record');
  const b = book1(copied);
  assertExit(b, 0, b.stderr + b.stdout);
  assert.equal(b.json.cost.total.usd, 2, 'a copy from another repository: not $42');
  const renamed = withComment(scenario(), old(), { 'old/name': 'acme/widgets' });
  assertExit(outcome(renamed), 0);
  const c = book1(renamed);
  assertExit(c, 0, c.stderr + c.stdout);
  assert.equal(c.json.cost.total.usd, 42, 'the renamed repository keeps its $40');
  const unread = withComment(scenario(), old());
  const d = outcome(unread);
  assertExit(d, 0, d.stderr + d.stdout);
  assert.match(d.json.warnings.join('\n'), /could not confirm/);
  assert.equal(decodeRecord(summaryBody(unread)).record.cost.total.usd, 40, 'a failed lookup keeps today\'s behaviour: the record is adopted');
});

// R2-B1: a record of another repository with this PR's number AND branch could be a rename or a copy: only GitHub's answer for the old slug tells them apart.
test('R2-B1 P cost: a $40 summary of another repository with the same PR number and branch is frozen only when GitHub says that repository was renamed to this one; a failed lookup books nothing (#1003)', () => {
  const foreign = () => existing({ ...rec(), repo: 'other/app', cost: priced(40) });
  const copied = withComment(scenario(), foreign(), { 'other/app': 'other/app' });
  const a = book1(copied);
  assertExit(a, 0, a.stderr + a.stdout);
  assert.equal(a.json.cost.total.usd, 2, 'a copy of other/app#12 (same branch): not $42');
  assert.equal(parseEvent(bookingComments(copied)[0].body).data.baseDecision.kind, 'empty');
  const renamed = withComment(scenario(), foreign(), { 'other/app': 'Acme/Widgets' });
  const b = book1(renamed);
  assertExit(b, 0, b.stderr + b.stdout);
  assert.equal(b.json.cost.total.usd, 42, 'GitHub redirects the old slug to this repository: its $40 is frozen');
  // R6-B2: renamed BACK after the pull reply was read: the old slug answers its own name again, but it is this very repository (its id), so the $40 is not a copy
  const renamedBack = withComment(scenario(), foreign(), { 'other/app': ['other/app', 1012] });
  const d = book1(renamedBack);
  assertExit(d, 0, d.stderr + d.stdout);
  assert.equal(d.json.cost.total.usd, 42, 'same repository id: not frozen as empty');
  assert.equal(parseEvent(bookingComments(renamedBack)[0].body).data.baseDecision.kind, 'base');
  // an answer that is no id confirms nothing, either way
  const garbled = withComment(scenario(), foreign(), { 'other/app': ['Acme/Widgets', 'null'] });
  assertExit(book1(garbled), 1);
  assert.equal(bookingComments(garbled).length, 0, 'nothing is posted on a guess');
  const unread = withComment(scenario(), foreign());
  const c = book1(unread);
  assertExit(c, 1);
  assert.match(c.json.warnings.join('\n'), /not booked: could not confirm that other\/app is this repository renamed/);
  assert.equal(bookingComments(unread).length, 0, 'nothing is posted on a guess');
});

// R1-B2: the POST landed, its answer was lost and the first read-back did not show the comment yet: looked again, found by id: one booking, confirmed (a retry would have booked a hand amount twice).
test('R1-B2 P cost: a POST whose answer is lost and whose comment shows only on the second read-back is confirmed, once; one that never shows is unknown with the retry advice (#958)', () => {
  const late = scenario();
  stateful(late).fake.setFail({ lostAnswer: true, hideReads: 1 });
  const a = book1(late);
  assertExit(a, 0, a.stderr + a.stdout);
  assert.deepEqual([a.json.confirmed, a.json.cost.total.usd, bookingComments(late).length], [true, 2, 1]);
  const never = scenario();
  stateful(never).fake.setFail({ lostAnswer: true, hideReads: 99 });
  const b = book1(never);
  assertExit(b, 1);
  assert.equal(b.json.outcome, 'unknown');
  assert.match(b.json.warnings.join('\n'), /only from a transcript is safe to run again/);
  assert.match(b.json.warnings.join('\n'), /hand amounts \(--usd \/ --input … \/ --retry\)/);
});

// R1-B3: the booking's session ids and guard-count keys ride packed in the event data, which the outbound scan of the rendered body never sees: the logical payload is scanned before the POST.
test('R1-B3 P cost: a scanner that rejects a session id in the booking payload stops the booking before anything is posted (#958)', () => {
  const s = scenario();
  stateful(s);
  const scanner = makeScanner(join(tmp(), 'scan'), 'scan');
  writeScanConfig(s.fake.scanHome, { 'acme/widgets': { command: scanner.command } });
  const r = costCli(s, ['--phase', 'build', '--role', 'implementer', '--session', PLANTED]);
  assertExit(r, 1, r.stderr + r.stdout);
  assert.equal(r.json.recorded, false);
  assert.equal(bookingComments(s).length, 0, 'nothing posted');
  assert.match(r.json.warnings.join('\n'), /not booked: .*outbound scan/);
  const ok = costCli(s, ['--phase', 'build', '--role', 'implementer', '--session', 'clean-session']);
  assertExit(ok, 0, ok.stderr + ok.stdout);
  assert.equal(bookingComments(s).length, 1, 'a clean payload still goes through the scanner');
});

test('P cost --pr <an issue, not a PR>: refused before anything is posted (#958)', () => {
  const s = scenario({ state: null }); // (no review record: with one, another number is already refused before GitHub is asked)
  const r = cli(['cost', '--pr', '99', '--phase', 'build', '--role', 'judge', '--usd', '1'], { dir: ensureStateful(s).repo.dir, fake: s.fake, env: s.env });
  assertExit(r, 1);
  assert.equal(r.json.recorded, false);
  assert.equal(s.fake.comments().length, 0);
  assert.ok(!s.fake.lines().some((l) => /-X POST/.test(l)));
});

const reviewRecordOf = (pr) => emptyState({ repo: 'acme/widgets', pr, branch: 'agent/feature', risk: 'low' });

// Failure caught: a mistyped or stale --pr books this run's spend on another PR (a never-edited comment: nothing takes it back).
test('P cost: a --pr other than the review record\'s PR posts nothing (exit 2), for amounts, --retry and --session alike; the right record books', () => {
  const s = scenario();
  stateful(s);
  saveState(s.repo.dir, reviewRecordOf(PR - 1));
  // (the transcript does not exist: the refusal comes before it is read)
  for (const args of [['--input', '10', '--usd', '2'], ['--retry'], ['--session', 'sess-1'], ['--from-transcript', '.review/missing.jsonl']]) {
    const r = costCli(s, ['--phase', 'review', '--role', 'judge', ...args]);
    assertExit(r, 2, r.stderr + r.stdout);
    assert.deepEqual([r.json.ok, r.json.recorded, r.json.error], [false, false, 'state-pr-mismatch'], args[0]);
    assert.match(r.json.message, /belongs to PR #11, not #12\..*state set-aside --pr 11/);
  }
  assert.equal(s.fake.comments().length, 0, 'nothing posted');
  saveState(s.repo.dir, reviewRecordOf(PR));
  const ok = book1(s);
  assertExit(ok, 0, ok.stderr + ok.stdout);
  assert.equal(bookingComments(s).length, 1);
});

// Failure caught: a damaged review record, or one with no PR number (loadState takes any object), loses the booking (cost is display only: it must not block on the check).
test('P cost: a review record that cannot be read, or names no PR, still books, with a warning that the PR was not checked', () => {
  for (const record of ['{', '{}']) {
    const s = scenario();
    s.repo.write('.review/state.json', record);
    const r = book1(s);
    assertExit(r, 0, r.stderr + r.stdout);
    assert.equal(r.json.recorded, true, record);
    assert.equal(bookingComments(s).length, 1, record);
    assert.match(r.json.warnings.join('\n'), /could not be checked against the review record/, record);
  }
  // Failure caught: a record with no PR number still names its server, and a live PR on another server is not its own.
  const elsewhere = stateful(scenario());
  elsewhere.repo.write('.review/state.json', '{"host":"ghe.example"}');
  const r = book1(elsewhere);
  assertExit(r, 2, r.stderr + r.stdout);
  assert.deepEqual([r.json.recorded, r.json.error, elsewhere.fake.comments().length], [false, 'state-pr-mismatch', 0]);
  assert.match(r.json.message, /names another server/);
  const same = stateful(scenario());
  same.repo.write('.review/state.json', '{"host":"github.com"}');
  const ok = book1(same);
  assertExit(ok, 0, ok.stderr + ok.stdout);
  assert.equal(bookingComments(same).length, 1);
  assert.match(ok.json.warnings.join('\n'), /could not be checked against the review record/);
  // Failure caught: a record with a PR node id but no PR number still names its PR, and a live PR with another id is not its own.
  const other = stateful(scenario());
  other.repo.write('.review/state.json', '{"host":"github.com","prNode":"PR_node_other"}');
  const o = book1(other);
  assertExit(o, 2, o.stderr + o.stdout);
  assert.deepEqual([o.json.recorded, o.json.error, other.fake.comments().length], [false, 'state-pr-mismatch', 0]);
  const own = stateful(scenario());
  own.repo.write('.review/state.json', '{"prNode":"PR_node_12"}');
  const w = book1(own);
  assertExit(w, 0, w.stderr + w.stdout);
  assert.equal(bookingComments(own).length, 1);
  assert.match(w.json.warnings.join('\n'), /could not be checked against the review record: it names no PR number/);
});

// Failure caught: the same PR number can be another PR (another repository or host, a renamed or reused name), and a booking on it is there for good. The record's PR node id tells them apart, the names do not.
test('P cost: a review record of another PR with the same number posts nothing (exit 2); the same PR books whatever its repository was called; a record with no PR id books with a warning', () => {
  const under = (fields) => {
    const s = stateful(scenario());
    saveState(s.repo.dir, { ...reviewRecordOf(PR), ...fields });
    return [s, book1(s)];
  };
  // the very same repository name, host and number: only the id differs
  const [other, a] = under({ prNode: 'PR_node_other', host: 'github.com' });
  assertExit(a, 2, a.stderr + a.stdout);
  assert.deepEqual([a.json.ok, a.json.recorded, a.json.error], [false, false, 'state-pr-mismatch']);
  assert.match(a.json.message, /another PR with the same number #12: nothing was booked\. .*gh repo set-default/);
  assert.equal(other.fake.comments().length, 0, 'nothing posted');
  const [renamed, b] = under({ prNode: 'PR_node_12', repo: 'old/name' });
  assertExit(b, 0, b.stderr + b.stdout);
  assert.deepEqual([bookingComments(renamed).length, b.json.warnings], [1, []]);
  const [older, c] = under({});
  assertExit(c, 0, c.stderr + c.stdout);
  assert.equal(bookingComments(older).length, 1);
  assert.match(c.json.warnings.join('\n'), /could not be checked against the review record: it holds no PR id/);
  // Failure caught: a record with no id but made on another server is proof enough that the live PR is not its own; the host alone, in any case, is not.
  const [elsewhere, d] = under({ host: 'ghe.example' });
  assertExit(d, 2, d.stderr + d.stdout);
  assert.deepEqual([d.json.recorded, d.json.error, elsewhere.fake.comments().length], [false, 'state-pr-mismatch', 0]);
  const [same, e] = under({ host: 'GitHub.com' });
  assertExit(e, 0, e.stderr + e.stdout);
  assert.equal(bookingComments(same).length, 1);
  // Failure caught: a node id is unique only within one server, so another server's PR with the record's very id still books.
  const [sameId, f] = under({ prNode: 'PR_node_12', host: 'ghe.example' });
  assertExit(f, 2, f.stderr + f.stdout);
  assert.deepEqual([f.json.recorded, f.json.error, sameId.fake.comments().length], [false, 'state-pr-mismatch', 0]);
});

// Failure caught: the name is taken over (even for a moment) between the PR read and the comment list: a first booking would freeze the other PR's comments as this PR's opening balance, for good.
test('P cost: the comments are listed by the repository id of the PR reply, so a first booking keeps this PR\'s opening balance whatever the name answers', () => {
  const s = scenario();
  withComment(s, existing({ ...rec(), cost: priced(40) }));
  s.fake.setFail({ renamed: true }); // by name the listing is now another PR's (empty)
  const r = book1(s);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.deepEqual([r.json.confirmed, r.json.cost?.total.usd], [true, 42]);
  const listings = s.fake.lines().filter((l) => l.includes('comments --paginate'));
  assert.ok(listings.length >= 2 && listings.every((l) => l.startsWith('api repositories/1012/issues/12/comments ')), listings.join('\n'));
  // no repository id in the PR reply: nothing to list by, nothing posted
  for (const base of [undefined, { repo: { id: '1012' } }]) {
    const none = scenario();
    none.fake = createCommentsGh(ghEntries({ prHead: none.head, extra: [{ match: '^api repos/acme/widgets/pulls/12$', stdoutJson: { node_id: 'PR_node_12', base, html_url: 'https://github.com/acme/widgets/pull/12' } }] }));
    const n = book1(none);
    assertExit(n, 1, n.stderr + n.stdout);
    assert.equal(n.json.recorded, false);
    assert.match(n.json.warnings.join('\n'), /not booked: .*repository id/);
    assert.equal(none.fake.comments().length, 0, 'nothing posted');
  }
});

// Failure caught: GH_HOST points `gh api` at another server than the checkout's, which holds the same owner/name and number: the comment would land there. A host that cannot be read on either side is no match.
test('P cost: a `gh api` that answers from another host than the checkout\'s, or a host unknown on either side, posts nothing', () => {
  const pull = (more) => ({ match: '^api repos/acme/widgets/pulls/12$', stdoutJson: { node_id: 'PR_node_12', head: { ref: 'agent/feature' }, base: { repo: { id: 1012 } }, ...more } });
  for (const [reply, why] of [
    [pull({ html_url: 'https://ghe.example/acme/widgets/pull/12' }), /not booked: .*ghe\.example.*github\.com/],
    [pull({}), /not booked: .*unknown.*github\.com/],
    [{ match: '^repo view', stdoutJson: { ...REPO_VIEW, url: undefined } }, /not booked: .*github\.com.*unknown/],
  ]) {
    const s = scenario();
    s.fake = createCommentsGh(ghEntries({ prHead: s.head, extra: [reply] }));
    const r = book1(s);
    assertExit(r, 1, r.stderr + r.stdout);
    assert.equal(r.json.recorded, false);
    assert.match(r.json.warnings.join('\n'), why);
    assert.equal(s.fake.comments().length, 0, 'nothing posted');
  }
});

// Failure caught: a comment addressed by repository name and number lands on another PR when the name is taken over between the read and the write.
test('P cost: the booking is written to the node id of the PR that was read, never by repository name and number', () => {
  const s = scenario();
  const r = book1(s);
  assertExit(r, 0, r.stderr + r.stdout);
  const writes = s.fake.calls().filter((c) => c.argv.includes('POST'));
  assert.deepEqual(writes.map((c) => c.argv.join(' ')), ['api -X POST graphql --input -']);
  assert.equal(JSON.parse(writes[0].stdin).variables.subjectId, 'PR_node_12');
  assert.equal(bookingComments(s).length, 1);
});

// Failure caught: with GH_REPO set, `gh pr view` reads another repository's PR while the comment is posted to this one: the booking carries that PR's node id and never counts in the total.
test('P cost: the booking carries the node id of the PR the comment goes to, whatever `gh pr view` answers under GH_REPO', () => {
  const s = scenario();
  s.fake = createCommentsGh(ghEntries({ prHead: s.head, extra: [{ match: '^pr view 12 --json ', stdoutJson: { headRefName: 'agent/feature', id: 'PR_node_other' } }] }));
  const r = book1(s);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(parseEvent(bookingComments(s)[0].body).data.prNode, 'PR_node_12');
  assert.equal(written(s).cost.total.usd, 2, 'the booking counts');
});

test('P cost: books an entry into a fresh record, then adds to it', () => {
  const s = scenario();
  const r = costCli(s, ['--phase', 'build', '--role', 'implementer', '--input', '100', '--output', '50', '--cache-read', '7', '--cache-write', '3', '--usd', '0.4', '--session', 'sess-1']);
  assertExit(r, 0);
  assert.equal(r.json.recorded, true);
  assert.equal(r.json.cost.total.usd, 0.4);
  assert.deepEqual(r.json.cost.sessions, ['sess-1']);
  const r2 = costCli(s, ['--phase', 'review', '--role', 'wizard', '--input', '1', '--usd', '0.1', '--retry']);
  assertExit(r2, 0);
  assert.deepEqual([r2.json.cost.total.input, r2.json.cost.total.usd, r2.json.cost.retries], [101, 0.5, 1]);
  assert.ok(r2.json.cost.byRole.other, 'unknown role -> other');
  // `cost` is the PR total, `call` only this call: a reader of the second booking must not take 0.5 for its cost
  assert.deepEqual(r.json.call, { usd: 0.4, input: 100, output: 50, cacheRead: 7, cacheWrite: 3, phase: 'build', role: 'implementer' });
  assert.deepEqual(r2.json.call, { usd: 0.1, input: 1, output: 0, cacheRead: 0, cacheWrite: 0, phase: 'review', role: 'other' });
  assert.equal(written(s).cost.byPhase.review.input, 1);
});

test('P cost: refuses nothing-to-record and bad amounts with exit 2 and writes no comment', () => {
  const s = scenario();
  const before = s.fake.calls().length;
  assertExit(costCli(s, ['--phase', 'build', '--role', 'judge']), 2);
  assertExit(costCli(s, ['--phase', 'build', '--role', 'judge', '--input', '-5']), 2);
  assertExit(costCli(s, ['--phase', 'build', '--role', 'judge', '--usd', 'abc']), 2);
  // an unset shell variable (#821 through the amount flags): an empty or blank amount is not 0
  for (const flag of ['--usd', '--input', '--output', '--cache-read', '--cache-write']) for (const blank of ['', '  ']) assertExit(costCli(s, ['--phase', 'build', '--role', 'judge', flag, blank]), 2);
  assertExit(costCli(s, ['--phase', 'build', '--role', 'judge', '--input', '5', '--usd', '']), 2);
  assert.equal(s.fake.calls().length, before);
});

test('P cost --from-transcript: the transcript usage is booked, explicit amounts add on top', () => {
  const s = scenario();
  s.repo.write('.review/t.jsonl', `${JSON.stringify({ message: { id: 'm', usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40 } } })}\n`);
  const r = costCli(s, ['--phase', 'build', '--role', 'implementer', '--from-transcript', '.review/t.jsonl', '--output', '5']);
  assertExit(r, 0);
  assert.deepEqual([r.json.cost.total.input, r.json.cost.total.output, r.json.cost.total.cacheRead, r.json.cost.total.cacheWrite], [10, 25, 30, 40]);
  assertExit(costCli(s, ['--phase', 'build', '--role', 'implementer', '--from-transcript', '.review/missing.jsonl']), 2);
});

// A transcript read while still empty (size 0, no usage lines, or only a half-written line) booked zeros with ok:true and no warning, so nobody noticed the call went unbooked.
test('P cost --from-transcript: a transcript with no messages with usage warns (with or without --usd); a normal one does not', () => {
  const warns = (content, extra = []) => {
    const s = scenario();
    s.repo.write('.review/t.jsonl', content);
    const r = costCli(s, ['--phase', 'build', '--role', 'implementer', '--from-transcript', '.review/t.jsonl', ...extra]);
    assertExit(r, 0);
    assert.equal(r.json.ok, true);
    return r.json.warnings.filter((w) => /no messages with usage found/.test(w));
  };
  assert.equal(warns('').length, 1, 'empty file');
  assert.equal(warns('{"message":{"id":"m","usage":{"input_tok').length, 1, 'only a half-written line');
  assert.equal(warns(`${JSON.stringify({ type: 'user', message: { content: 'hi' } })}\n`).length, 1, 'lines without usage');
  assert.equal(warns('', ['--usd', '1']).length, 1, 'still warns with --usd');
  assert.deepEqual(warns(`${JSON.stringify({ message: { id: 'm', usage: { input_tokens: 1, output_tokens: 1 } } })}\n`), [], 'a normal transcript');
});

// Issue #501: a plan review books under plan / plan-review|plan-codex instead of falling into `other`.
test('P cost --phase plan --role plan-review --from-transcript: books and prices under plan / plan-review, not other', () => {
  const s = scenario();
  s.repo.write('.review/plan.jsonl', `${JSON.stringify({ message: { id: 'm', model: 'claude-sonnet-5-5', usage: { input_tokens: 1000000, output_tokens: 1000000 } } })}\n`);
  const r = costCli(s, ['--phase', 'plan', '--role', 'plan-review', '--from-transcript', '.review/plan.jsonl']);
  assertExit(r, 0);
  assert.equal(r.json.cost.byPhase.plan.usd, 12);
  assert.equal(r.json.cost.byRole['plan-review'].calls, 1);
  assert.equal(r.json.cost.byPhase.other, undefined);
  assert.equal(r.json.cost.byRole.other, undefined);
  const hand = costCli(scenario(), ['--phase', 'plan', '--role', 'plan-codex', '--input', '5000']);
  assertExit(hand, 0);
  assert.deepEqual([hand.json.cost.byRole['plan-codex'].input, hand.json.cost.byRole['plan-codex'].usd], [5000, 0]);
});

// Issue #820: the empty-transcript booking still wrote a zero entry (calls +1) and a retry, so the re-run the warning invites showed one agent call as 2 calls and 2 retries.
test('P cost --from-transcript: an empty transcript with no hand amounts books nothing (no call, no retry, no write); the re-run then books exactly 1 call and 1 retry', () => {
  const s = scenario();
  s.repo.write('.review/t.jsonl', '');
  const args = ['--phase', 'review', '--role', 'judge', '--round', '1', '--retry', '--from-transcript', '.review/t.jsonl'];
  const before = s.fake.calls().length;
  const first = costCli(s, args);
  assertExit(first, 0);
  assert.equal(first.json.ok, true);
  assert.equal(first.json.recorded, false);
  assert.equal(first.json.skipped, 'empty-transcript');
  assert.equal(first.json.call, null, 'nothing booked: no call figure');
  assert.match(first.json.warnings.join('\n'), /nothing was booked; run this same command again in a few seconds/);
  assert.equal(s.fake.calls().length, before, 'no GitHub read or write when there is nothing to book');
  s.repo.write('.review/t.jsonl', `${JSON.stringify({ message: { id: 'm', usage: { input_tokens: 10, output_tokens: 20 } } })}\n`);
  const second = costCli(s, args);
  assertExit(second, 0);
  assert.equal(second.json.recorded, true);
  assert.equal(second.json.skipped, undefined);
  assert.deepEqual([second.json.call.input, second.json.call.output, second.json.call.round], [10, 20, 1]);
  assert.deepEqual([second.json.cost.total.calls, second.json.cost.retries, second.json.cost.byRound['1'].calls], [1, 1, 1]);
  assert.ok(written(s).cost.transcripts, 'the transcript key is booked only by the real booking');
});

test('P cost --from-transcript: an empty transcript with --session still records the session only; with a hand amount it still books it', () => {
  const s = scenario();
  s.repo.write('.review/t.jsonl', '');
  const withSession = costCli(s, ['--phase', 'review', '--role', 'judge', '--retry', '--from-transcript', '.review/t.jsonl', '--session', 'sess-9']);
  assertExit(withSession, 0);
  assert.equal(withSession.json.recorded, false);
  assert.equal(withSession.json.skipped, 'empty-transcript');
  assert.deepEqual(withSession.json.cost.sessions, ['sess-9']);
  assert.deepEqual([withSession.json.cost.total.calls, withSession.json.cost.retries], [0, 0]);
  const hand = scenario();
  hand.repo.write('.review/t.jsonl', '');
  const r = costCli(hand, ['--phase', 'build', '--role', 'implementer', '--from-transcript', '.review/t.jsonl', '--input', '10']);
  assertExit(r, 0);
  assert.equal(r.json.skipped, undefined);
  assert.deepEqual([r.json.cost.total.calls, r.json.cost.total.input], [1, 10]);
  assert.ok(r.json.warnings.some((w) => /no messages with usage found/.test(w)));
});

// Issue #821: an unset shell variable (--from-transcript "") counted as spent (!== undefined) but read no file (falsy), so a zero entry was booked with ok:true and exit 0.
test('P cost --from-transcript: an empty or blank value is refused with exit 2 and nothing is booked (#821)', () => {
  const s = scenario();
  const before = s.fake.calls().length;
  for (const blank of ['', '   ']) {
    const r = costCli(s, ['--phase', 'build', '--role', 'implementer', '--from-transcript', blank]);
    assertExit(r, 2);
    assert.match(r.stderr + JSON.stringify(r.json ?? {}), /--from-transcript is empty/);
  }
  assertExit(costCli(s, ['--phase', 'build', '--role', 'implementer', '--input', '5', '--from-transcript', '']), 2); // a hand amount does not make the empty path acceptable
  assert.equal(s.fake.calls().length, before, 'no GitHub read or write');
});

// A continued implementer (SendMessage) is booked after its first leg and again after its last: the second booking re-counted leg 1 (about $0.92 on EagleWatch #2366).
test('P cost --from-transcript: booking a continued agent\'s transcript again books only the new usage (total = the whole transcript once)', () => {
  const s = scenario();
  const msg = (id, n) => `${JSON.stringify({ message: { id, model: 'claude-sonnet-4-5', usage: { input_tokens: n, output_tokens: 2 * n, cache_read_input_tokens: 3 * n, cache_creation_input_tokens: 4 * n } } })}\n`;
  s.repo.write('.review/agent-a1.jsonl', msg('m1', 10));
  const first = costCli(s, ['--phase', 'build', '--role', 'implementer', '--from-transcript', '.review/agent-a1.jsonl']);
  assertExit(first, 0);
  s.repo.write('.review/agent-a1.jsonl', msg('m1', 10) + msg('m2', 5));
  const second = costCli(s, ['--phase', 'build', '--role', 'implementer', '--from-transcript', '.review/agent-a1.jsonl', '--output', '1']);
  assertExit(second, 0);
  assert.deepEqual([first.json.call.input, first.json.call.output], [10, 20]);
  assert.deepEqual([second.json.call.input, second.json.call.output, second.json.call.cacheRead, second.json.call.cacheWrite], [5, 11, 15, 20], 'call = what the transcript gained since (plus the hand output), not the whole transcript');
  assert.ok(second.json.call.usd > 0 && second.json.call.usd < second.json.cost.total.usd, 'call usd is the gained part, the PR total is larger');
  const t = second.json.cost.total;
  assert.deepEqual([t.input, t.output, t.cacheRead, t.cacheWrite, t.calls], [15, 31, 45, 60, 2], 'the whole transcript once, plus the hand output');
  assert.equal(t.usd, (() => { const sc = scenario(); sc.repo.write('.review/agent-a1.jsonl', msg('m1', 10) + msg('m2', 5)); return costCli(sc, ['--phase', 'build', '--role', 'implementer', '--from-transcript', '.review/agent-a1.jsonl']).json.cost.total.usd; })(), 'USD too');
  // a third booking with nothing new adds no tokens
  const third = costCli(s, ['--phase', 'build', '--role', 'implementer', '--from-transcript', '.review/agent-a1.jsonl']);
  assert.deepEqual([third.json.cost.total.input, third.json.cost.total.output], [15, 31]);
});

// R1-B1 / R2-B1 (#939, #958): a booking next to another one used to be erased by the other's write (A $2 under B $3 left $2) while the report said the total was right.
// Each booking is its own comment now, so the total keeps both and `call` is this call's own amount. Two DIFFERENT amounts: identical ones hide an overwrite.
test('P cost: a booking that landed before this call\'s write stays in the total, and call is this call\'s own amount', () => {
  const s = scenario();
  const other = costCli(s, ['--phase', 'build', '--role', 'implementer', '--input', '20', '--usd', '2']); // the booking the other run made
  assertExit(other, 0);
  const mine = costCli(s, ['--phase', 'review', '--role', 'judge', '--input', '30', '--usd', '3']);
  assertExit(mine, 0);
  assert.equal(mine.json.recorded, true);
  assert.deepEqual([mine.json.cost.total.usd, mine.json.cost.total.input, mine.json.cost.total.calls], [5, 50, 2], 'the PR total keeps both bookings');
  assert.deepEqual([mine.json.call.usd, mine.json.call.input], [3, 30], 'call is this call\'s own amount, not the total');
  assert.deepEqual([written(s).cost.total.usd, written(s).cost.total.calls], [5, 2], 'and so does the written comment');
  assert.deepEqual(mine.json.warnings, []);
});

// #707: after the repo moved (ianjamila/claude-pipeline -> claude-pipeline/claude-pipeline) a round's bookings seemed to REPLACE the round's usd instead of adding (R11 showed $3.09 for 3 calls,
// true about $8.22) and the pre-move total stayed under the old slug. #664 (#641) keeps a record whose only mismatch is the repo; this pins it end to end through the real CLI: the old record
// was written by another host, holds a round with cost and a booked transcript, and four bookings under the live slug (two --usd, a new transcript, the pre-move transcript again) all ADD, and the pre-move transcript is not counted twice.
test('P cost: a round\'s cost is added to, not replaced, by bookings made under a new repo slug (#707, #641)', () => {
  const s = scenario();
  const oldKey = `agent-old.jsonl-${createHash('sha256').update(resolve(s.repo.dir, '.review/agent-old.jsonl')).digest('hex').slice(0, 12)}`;
  const old = (() => {
    let r = { ...rec(), repo: 'ianjamila/claude-pipeline' };
    r = applyCheckpoint(r, { step: 'review', head: s.head }, { host: 'old-mac', now: NOW });
    const transcript = { key: oldKey, usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, usd: 0.3, byPrice: {} } };
    r = applyCheckpoint(r, { cost: { entry: entry({ phase: 'review', role: 'judge', round: 11, input: 10, output: 20, cacheRead: 0, cacheWrite: 0, usd: 0.3 }), transcript } }, { host: 'old-mac', now: NOW });
    r = applyCheckpoint(r, { cost: { entry: entry({ phase: 'build', role: 'implementer', usd: 29.26 - 0.3 }) } }, { host: 'old-mac', now: NOW });
    r = applyCheckpoint(r, { cost: { entry: entry({ phase: 'review', role: 'judge', round: 11, usd: 1.84 }) } }, { host: 'old-mac', now: NOW });
    return r;
  })();
  assert.equal(old.repo, 'ianjamila/claude-pipeline');
  assert.deepEqual([old.cost.total.usd, old.cost.byRound['11'].usd, old.cost.byRound['11'].calls], [31.1, 2.14, 2]);
  withComment(s, existing(old), { 'ianjamila/claude-pipeline': 'acme/widgets' }); // GitHub answers the old slug with the renamed repository
  s.repo.write('.review/agent-old.jsonl', `${JSON.stringify({ message: { id: 'm1', usage: { input_tokens: 10, output_tokens: 20 } } })}\n`);
  s.repo.write('.review/agent-new.jsonl', `${JSON.stringify({ message: { id: 'n1', usage: { input_tokens: 7, output_tokens: 9 } } })}\n`);
  // [args, usd the call adds]: the new transcript has no price (no model), the pre-move one is already in the ledger, so both add 0 USD but each is still a call
  const bookings = [
    [['--usd', '1', '--input', '100'], 1],
    [['--usd', '2.5', '--input', '100'], 2.5],
    [['--from-transcript', '.review/agent-new.jsonl'], 0],
    [['--from-transcript', '.review/agent-old.jsonl'], 0],
  ];
  let calls = 2;
  let usd = 2.14;
  let total = 31.1;
  for (const [i, [extra, add]] of bookings.entries()) {
    const r = costCli(s, ['--phase', 'review', '--role', 'judge', '--round', '11', ...extra]);
    assertExit(r, 0);
    assert.equal(r.json.recorded, true);
    calls += 1;
    usd = Math.round((usd + add) * 100) / 100;
    total = Math.round((total + add) * 100) / 100;
    assert.deepEqual([r.json.cost.byRound['11'].calls, r.json.cost.byRound['11'].usd, r.json.cost.total.usd], [calls, usd, total], `booking ${i + 1}: round and PR total grew by this call`);
    if (i === 3) assert.deepEqual([r.json.call.input, r.json.call.output], [0, 0], 'the pre-move transcript ledger survived the move: its 10 / 20 tokens are not booked again');
  }
  // A booking is its own comment and never rewrites the run record (#958): the record keeps the pre-move slug until the next record write moves it (adoptRecord), and its cost still counts as the base.
  const final = written(s);
  assert.equal(final.record.repo, 'ianjamila/claude-pipeline');
  assert.deepEqual([final.cost.byRound['11'].calls, final.cost.byRound['11'].usd, final.cost.total.usd, final.cost.total.calls], [6, 5.64, 34.6, 7]);
  assert.deepEqual(Object.keys(final.cost.transcripts).sort().map((k) => k.slice(0, 9)), ['agent-new', 'agent-old'], 'the pre-move transcript key still matches under the new slug');
});

// R2-B1: the transcript dedupe runs on the base the patch is applied to, so a transcript the other booking already took books nothing again.
test('P cost: a transcript another booking took in the meantime books nothing again (call is zero, total is the transcript once)', () => {
  const s = scenario();
  s.repo.write('.review/agent-r1.jsonl', `${JSON.stringify({ message: { id: 'm1', model: 'claude-sonnet-4-5', usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } })}\n`);
  const args = ['--phase', 'build', '--role', 'implementer', '--from-transcript', '.review/agent-r1.jsonl'];
  const first = costCli(s, args);
  assertExit(first, 0);
  const again = costCli(s, args);
  assertExit(again, 0);
  assert.equal(first.json.call.input, 10);
  assert.deepEqual([again.json.call.input, again.json.call.usd], [0, 0]);
  assert.equal(again.json.cost.total.input, 10, 'the PR total is the transcript once');
});

// R4-B1: two overlapping bookings of one growing transcript: the one that read the smaller snapshot finished last and lowered the ledger, so the next booking of the larger transcript re-booked the difference.
test('deductBookedTranscript: a stale smaller snapshot does not lower the ledger, so the larger one booked again adds nothing', () => {
  const snap = (n) => ({ input: n, output: 2 * n, cacheRead: 3 * n, cacheWrite: 4 * n, usd: n / 100, byPrice: { p1: { input: n, output: 2 * n, cacheRead: 3 * n, cacheWrite5m: 4 * n, cacheWrite1h: 0, messages: n } } });
  const book = (cost, n) => deductBookedTranscript(cost, { ...snap(n) }, { key: 'agent-a1.jsonl', usage: snap(n) });
  const big = book(emptyCost(), 200);
  const stale = book(big.cost, 100);
  assert.deepEqual([stale.entry.input, stale.entry.usd], [0, 0], 'the stale snapshot adds nothing');
  const again = book(stale.cost, 200);
  assert.deepEqual([again.entry.input, again.entry.output, again.entry.cacheRead, again.entry.cacheWrite, again.entry.usd], [0, 0, 0, 0, 0], 'the larger snapshot again adds nothing');
  assert.equal(again.entry.byPrice.p1, undefined, 'price buckets add nothing either');
});

// #980: the ledger was deducted from the COMBINED entry (transcript + hand amounts), so a hand amount smaller than the ledger's lead over the snapshot was swallowed.
test('deductBookedTranscript: a hand amount booked with an already-booked transcript still books; a plain re-booking books only the growth', () => {
  const snap = (n) => ({ input: n, output: 0, cacheRead: 0, cacheWrite: 0, usd: n / 100, byPrice: { p1: { input: n, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, messages: 1 } } });
  const first = deductBookedTranscript(emptyCost(), snap(150), { key: 'agent-a1.jsonl', usage: snap(150) });
  // a later booking: transcript snapshot 100 (behind the ledger's 150), plus --input 10 hand tokens priced into the same bucket
  const hand = { ...snap(100), input: 110, usd: 1.1, byPrice: { p1: { input: 110, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, messages: 2 } } };
  const r = deductBookedTranscript(first.cost, hand, { key: 'agent-a1.jsonl', usage: snap(100) });
  assert.equal(r.entry.input, 10, 'the hand tokens are booked, not swallowed by the ledger');
  assert.equal(r.entry.usd, 0.1, 'the hand USD is booked');
  assert.deepEqual([r.entry.byPrice.p1.input, r.entry.byPrice.p1.messages], [10, 1], 'the hand bucket share is booked');
  const grown = deductBookedTranscript(first.cost, snap(200), { key: 'agent-a1.jsonl', usage: snap(200) });
  assert.deepEqual([grown.entry.input, grown.entry.usd, grown.entry.byPrice.p1.input], [50, 0.5, 50], 'a re-booking with no hand amount books only the growth');
});

// #980 R1-B1: plan-codex is tokens only (entry.usd 0) but its priced transcript is still the booking usage, so the growth formula charged the transcript's USD growth on a re-booking.
test('P cost --role plan-codex --from-transcript: re-booking a grown transcript without --usd books the new tokens and still $0', () => {
  const s = scenario();
  const line = (id) => JSON.stringify({ message: { id, model: 'claude-sonnet-5-5', usage: { input_tokens: 1000000, output_tokens: 0 } } });
  const args = ['--phase', 'plan', '--role', 'plan-codex', '--from-transcript', '.review/pc.jsonl'];
  s.repo.write('.review/pc.jsonl', `${line('m1')}\n`);
  assertExit(costCli(s, args), 0);
  s.repo.write('.review/pc.jsonl', `${line('m1')}\n${line('m2')}\n`);
  const r = costCli(s, args);
  assertExit(r, 0);
  assert.deepEqual([r.json.cost.byRole['plan-codex'].input, r.json.cost.byRole['plan-codex'].usd, r.json.cost.total.usd], [2000000, 0, 0]);
});

// R1-B1 / R1-F2: the ledger key was the bare file name, so two different transcripts both called transcript.jsonl shared one entry (the second under-booked), and a name with a space or bracket made the booking fail.
test('P cost --from-transcript: same-named transcripts from different folders both book; an odd file name still books', () => {
  const s = scenario();
  const one = (n) => `${JSON.stringify({ message: { id: `m${n}`, model: 'claude-sonnet-4-5', usage: { input_tokens: n, output_tokens: 1 } } })}\n`;
  s.repo.write('.review/a/transcript.jsonl', one(100));
  s.repo.write('.review/b/transcript.jsonl', one(50));
  const first = costCli(s, ['--phase', 'build', '--role', 'implementer', '--from-transcript', '.review/a/transcript.jsonl']);
  assertExit(first, 0);
  const second = costCli(s, ['--phase', 'build', '--role', 'implementer', '--from-transcript', '.review/b/transcript.jsonl']);
  assertExit(second, 0);
  assert.equal(second.json.cost.total.input, 150, 'both transcripts booked in full');
  const again = costCli(s, ['--phase', 'build', '--role', 'implementer', '--from-transcript', '.review/b/transcript.jsonl']);
  assert.equal(again.json.cost.total.input, 150, 'the same file again books nothing new');
  assert.doesNotMatch(JSON.stringify(written(s).cost.transcripts), /\.review|\/Users|\/tmp/, 'no folder path in the ledger');
  const odd = scenario();
  odd.repo.write('.review/agent copy (1) \u00e9.jsonl', one(7));
  const r = costCli(odd, ['--phase', 'build', '--role', 'implementer', '--from-transcript', '.review/agent copy (1) \u00e9.jsonl']);
  assertExit(r, 0);
  assert.equal(r.json.cost.total.input, 7);
  odd.repo.write(`.review/${'x'.repeat(200)}.jsonl`, one(3));
  assertExit(costCli(odd, ['--phase', 'build', '--role', 'implementer', '--from-transcript', `.review/${'x'.repeat(200)}.jsonl`]), 0);
});

test('P cost: USD from list prices (--model, transcript models); --usd wins; tokens with no price warn', () => {
  const s = scenario();
  const r = costCli(s, ['--phase', 'review', '--role', 'judge', '--input', '1000000', '--model', 'sonnet']);
  assertExit(r, 0);
  assert.equal(r.json.cost.total.usd, 2);
  assert.deepEqual(r.json.warnings, []);
  s.repo.write('.review/t.jsonl', `${JSON.stringify({ message: { id: 'm', model: 'claude-opus-5-5', usage: { output_tokens: 1000000 } } })}\n`);
  const t = costCli(scenario(), ['--phase', 'build', '--role', 'implementer', '--input', '10']);
  assertExit(t, 0);
  assert.equal(t.json.cost.total.usd, 0);
  assert.match(t.json.warnings.join('\n'), /without --model or --usd/);
  const s3 = scenario();
  s3.repo.write('.review/t.jsonl', `${JSON.stringify({ message: { id: 'm', model: 'claude-opus-5-5', usage: { output_tokens: 1000000 } } })}\n`);
  const w = costCli(s3, ['--phase', 'build', '--role', 'implementer', '--from-transcript', '.review/t.jsonl']);
  assertExit(w, 0);
  assert.equal(w.json.cost.total.usd, 20);
  const x = costCli(scenario(), ['--phase', 'build', '--role', 'judge', '--input', '1000000', '--model', 'sonnet', '--usd', '0.5']);
  assert.equal(x.json.cost.total.usd, 0.5);
  assertExit(costCli(scenario(), ['--phase', 'build', '--role', 'judge', '--input', '1', '--model', 'gpt']), 2);
});

const summary = (s, args, env = {}) => cli(['summary', '--pr', String(PR), '--outcome', 'merged', ...args], { dir: s.repo.dir, fake: s.fake, env: { ...s.env, ...env } });
const withCost = (patch) => applyCheckpoint(rec(), { cost: patch }, { host: 'h', now: NOW });

// Failure caught (#2017): the commands handed `gh pr view`'s id (another repository's PR under GH_REPO) to the cost reader; and a reply from another server must not stop the command.
// (R1-B1) An unpinned `gh pr view` also answered that PR's branch and head: the target's record no longer bound and was replaced by an empty one (tasks, history).
test('#2017 P summary / comment / checkpoint: a booked PR keeps its booked cost when `gh pr view` answers another PR\'s id; a REST reply from another server leaves the cost unavailable and the command succeeds', () => {
  const s = scenario();
  const saved = applyCheckpoint(rec(), { tasks: [{ id: 'T1', title: 'saved task' }] }, { host: 'h', now: NOW });
  withComment(s, existing({ ...saved, cost: priced(1) }));
  assertExit(book1(s), 0);
  // `gh pr view` answers the target only when --repo names the repository the comment is written to; else GH_REPO's PR, on its own branch and head.
  const view = (match, headRefName, headRefOid) => ({ match, stdoutJson: { title: 'T', headRefOid, headRefName, baseRefName: 'main', id: 'PR_node_other' } });
  const pinned = view('^pr view 12 --json (title|headRefOid|headRefName)\\S* --repo github\\.com/acme/widgets$', 'agent/feature', s.head);
  const otherPr = view('^pr view 12 --json (title|headRefOid|headRefName|id)', 'agent/other', 'b'.repeat(40));
  const swap = (...extra) => { s.fake = createCommentsGh(ghEntries({ prHead: s.head, extra }), { comments: s.fake.comments() }); };
  const kept = (what) => assert.deepEqual(summaryNow(s).record.tasks.map((t) => t.title), ['saved task'], `${what}: the saved task survives`);
  swap(pinned, otherPr);
  const r = summary(s, []);
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.cost?.total.usd, 3, JSON.stringify(r.json.warnings));
  assert.doesNotMatch(r.json.warnings.join('\n'), /another PR|unavailable/);
  kept('summary');
  for (const args of [['checkpoint', '--pr', String(PR), '--step', 'review'], ['comment', '--pr', String(PR), '--kind', 'summary', '--outcome', 'merged', '--built', 'A widget.']]) {
    const c = cli(args, { dir: s.repo.dir, fake: s.fake, env: s.env });
    assertExit(c, 0, c.stderr + c.stdout);
    assert.match(summaryBody(s), /\*\*Cost:\*\* \$3\.00/, args[0]);
    kept(args[0]);
  }
  swap(pinned, otherPr, { match: '^api repos/acme/widgets/pulls/12$', stdoutJson: { node_id: 'PR_node_12', html_url: 'https://ghe.example/acme/widgets/pull/12' } });
  const u = summary(s, []);
  assertExit(u, 0, u.stderr + u.stdout);
  assert.equal(u.json.cost, null);
  assert.match(u.json.warnings.join('\n'), /booked cost is unavailable: the PR's node id could not be read/);
});

test('P summary: an old record with no cost section works; the output cost is null and no cost line is written', () => {
  const s = scenario();
  withComment(s, existing(rec()));
  const r = summary(s, []);
  assertExit(r, 0);
  assert.equal(r.json.cost, null);
  assert.ok(!JSON.stringify(s.fake.calls()).includes('Cost:'));
  assert.equal(written(s).cost, undefined);
});

test('P summary: shows the totals and the breakdown in the output and in the comment', () => {
  const s = scenario();
  const record = withCost({ entry: entry({ usd: 2 }), retries: 1 });
  withComment(s, existing(record));
  const r = summary(s, []);
  assertExit(r, 0);
  assert.equal(r.json.cost.total.usd, 2);
  assert.equal(r.json.cost.byPhase.build.calls, 1);
  assert.equal(r.json.cost.byRole.implementer.output, 50);
  const w = s.fake.calls().filter((c) => c.argv.includes('PATCH')).at(-1);
  const body = JSON.parse(w.stdin).body;
  assert.match(body, /\*\*Cost:\*\* \$2\.00/);
  assert.match(body, /\*\*By role:\*\* implementer \$2\.00/);
});

test('P summary: guard log absent -> no failure, the count stays unknown', () => {
  const s = scenario();
  withComment(s, existing(withCost({ entry: entry(), sessions: ['s1'] })));
  const r = summary(s, [], { PIPELINE_GUARD_LOG_FILE: join(tmp(), 'nope.jsonl') });
  assertExit(r, 0);
  assert.equal(r.json.cost.guardBlocks, null);
  assert.deepEqual(r.json.warnings, []);
});

test('P summary: guard log present -> counts the denies of the recorded sessions plus --session; malformed lines only warn', () => {
  const s = scenario();
  const file = join(tmp(), 'guard-log.jsonl');
  writeFileSync(file, [logLine('s1'), logLine('s1'), logLine('s2'), logLine('stranger'), 'oops{'].join('\n') + '\n');
  withComment(s, existing(withCost({ entry: entry(), sessions: ['s1'] })));
  const r = summary(s, ['--session', 's2'], { PIPELINE_GUARD_LOG_FILE: file });
  assertExit(r, 0);
  assert.equal(r.json.cost.guardBlocks, 3);
  assert.deepEqual(r.json.cost.sessions, ['s1', 's2']);
  assert.ok(r.json.warnings.some((w) => /1 unreadable line/.test(w)));
  assert.equal(written(s).cost.guardBlocks, 3);
});

test('P summary: with no session known the guard log is not read at all', () => {
  const s = scenario();
  const file = join(tmp(), 'guard-log.jsonl');
  writeFileSync(file, `${logLine('s1')}\n`);
  withComment(s, existing(withCost({ entry: entry() })));
  const r = summary(s, [], { PIPELINE_GUARD_LOG_FILE: file });
  assertExit(r, 0);
  assert.equal(r.json.cost.guardBlocks, null);
});

// Codex review (#57) finding 6: --model is the default for transcript messages that carry no model
test('usageFromTranscript: a message with no model is priced at the default model; its own model still wins', () => {
  const line = (id, model, u) => JSON.stringify({ type: 'assistant', message: { id, ...(model ? { model } : {}), usage: u } });
  const text = [line('a', undefined, { input_tokens: 1e6 }), line('b', 'claude-opus-5-5', { output_tokens: 1e6 }), line('c', 'some-other-model', { input_tokens: 1e6 })].join('\n');
  const none = usageFromTranscript(text);
  assert.deepEqual([none.usd, none.unpricedMessages], [20, 2]);
  const dflt = usageFromTranscript(text, { defaultModel: 'sonnet' });
  assert.deepEqual([dflt.usd, dflt.unpricedMessages], [22, 1], 'a: $2 at sonnet; b: $20 at its own opus; c: an unknown model of its own stays unpriced');
});

test('P cost --from-transcript --model: transcript messages without model metadata are priced at --model; --usd still overrides', () => {
  const s = scenario();
  s.repo.write('.review/t.jsonl', `${JSON.stringify({ message: { id: 'm', usage: { input_tokens: 1000000 } } })}\n${JSON.stringify({ message: { id: 'n', model: 'claude-opus-5-5', usage: { output_tokens: 1000000 } } })}\n`);
  const r = costCli(s, ['--phase', 'build', '--role', 'implementer', '--from-transcript', '.review/t.jsonl', '--model', 'sonnet']);
  assertExit(r, 0);
  assert.equal(r.json.cost.total.usd, 22);
  assert.deepEqual(r.json.warnings, []);
  const u = costCli(scenario(), ['--phase', 'build', '--role', 'implementer', '--input', '10', '--usd', '0.5', '--model', 'sonnet']);
  assert.equal(u.json.cost.total.usd, 0.5);
  const s2 = scenario();
  s2.repo.write('.review/t.jsonl', `${JSON.stringify({ message: { id: 'm', usage: { input_tokens: 1000000 } } })}\n`);
  assert.equal(costCli(s2, ['--phase', 'build', '--role', 'implementer', '--from-transcript', '.review/t.jsonl', '--usd', '0.5', '--model', 'sonnet']).json.cost.total.usd, 0.5);
  const noModel = costCli(scenario(), ['--phase', 'build', '--role', 'implementer', '--input', '10']);
  assert.match(noModel.json.warnings.join('\n'), /without --model or --usd/);
});

// Codex review (#57) finding 7: the per-session guard counts are kept, not just their total
test('guard blocks by session: stored with the total, replaced on the next count, shown in the lines and the report, null on old records', () => {
  assert.equal(emptyCost().guardBySession ?? null, null);
  const c = setGuardBlocks(addRetries(null), 3, { s1: 2, s2: 1 });
  assert.deepEqual(c.guardBySession, { s1: 2, s2: 1 });
  assert.deepEqual(setGuardBlocks(c, 4, { s1: 4 }).guardBySession, { s1: 4 }, 'the new count replaces the old');
  assert.equal(setGuardBlocks(c, 3).guardBySession.s1, 2, 'a total alone leaves the per-session counts');
  assert.throws(() => setGuardBlocks(c, 1, { 'has space': 1 }), /plain id/);
  assert.throws(() => setGuardBlocks(c, 1, { s1: -1 }), /non-negative/);
  assert.match(costLines(c).join('\n'), /\*\*Guard blocks:\*\* 3 \(s1 2 · s2 1\)/);
  assert.deepEqual(costReport(c).guardBySession, { s1: 2, s2: 1 });
  assert.equal(costReport(addRetries(null)).guardBySession, null);
  const r = applyCheckpoint(rec(), { cost: { sessions: ['s1', 's2'], guardBlocks: 3, guardBySession: { s1: 2, s2: 1 } } }, { host: 'h', now: NOW });
  assert.deepEqual(r.cost.guardBySession, { s1: 2, s2: 1 });
  const kept = recordForOutcome(r, { repo: 'acme/widgets', pr: PR, branch: 'agent/feature', baseRef: 'main', outcome: 'merged', host: 'h', now: NOW });
  assert.deepEqual(kept.record.cost.guardBySession, { s1: 2, s2: 1 });
  // the run's sessions and guard counts are cost bookings now: recordForOutcome leaves the record's cost section alone, whatever it is given
  const next = recordForOutcome(r, { repo: 'acme/widgets', pr: PR, branch: 'agent/feature', baseRef: 'main', outcome: 'merged', host: 'h', now: NOW, guardBlocks: 1, guardBySession: { s1: 1, s2: 0 }, sessions: ['s9'] });
  assert.deepEqual(next.record.cost, r.cost);
});

test('P summary: the per-session guard denies are recorded and reported', () => {
  const s = scenario();
  const file = join(tmp(), 'guard-log.jsonl');
  writeFileSync(file, [logLine('s1'), logLine('s1'), logLine('s2'), logLine('stranger')].join('\n') + '\n');
  withComment(s, existing(withCost({ entry: entry(), sessions: ['s1', 's3'] })));
  const r = summary(s, ['--session', 's2'], { PIPELINE_GUARD_LOG_FILE: file });
  assertExit(r, 0);
  assert.deepEqual(r.json.cost.guardBySession, { s1: 2, s3: 0, s2: 1 });
  assert.deepEqual(written(s).cost.guardBySession, { s1: 2, s3: 0, s2: 1 });
  assert.match(JSON.parse(s.fake.calls().filter((c) => c.argv.includes('PATCH')).at(-1).stdin).body, /Guard blocks:\*\* 3 \(s1 2 · s2 1 · s3 0\)/);
  const absent = scenario();
  withComment(absent, existing(withCost({ entry: entry(), sessions: ['s1'] })));
  assert.equal(summary(absent, [], { PIPELINE_GUARD_LOG_FILE: join(tmp(), 'nope.jsonl') }).json.cost.guardBySession, null);
});

// Review Focus 5: the guard counts of a Mode B PR show through a booking; the record's own cost section is never written; an outcome-only summary posts nothing.
test('P summary --session with a guard log on a PR with legacy $40 + one booking: the shown cost holds the guard counts and $42, the record\'s cost section is byte-equal, an outcome-only summary posts no booking (Review Focus 5)', () => {
  const s = withComment(scenario(), existing({ ...rec(), cost: priced(40) }));
  assertExit(book1(s), 0);
  const before = JSON.stringify(decodeRecord(summaryBody(s)).record.cost);
  const file = join(tmp(), 'guard-log.jsonl');
  writeFileSync(file, [logLine('s2'), logLine('s2')].join('\n') + '\n');
  const n = bookingComments(s).length;
  const r = summary(s, ['--session', 's2'], { PIPELINE_GUARD_LOG_FILE: file });
  assertExit(r, 0, r.stderr + r.stdout);
  assert.deepEqual([r.json.cost.guardBlocks, r.json.cost.guardBySession, r.json.cost.total.usd], [2, { s2: 2 }, 42]);
  assert.equal(bookingComments(s).length, n + 1);
  assert.equal(JSON.stringify(decodeRecord(summaryBody(s)).record.cost), before, 'the record\'s cost section is untouched');
  const none = summary(s, [], { PIPELINE_GUARD_LOG_FILE: join(tmp(), 'nope.jsonl') });
  assertExit(none, 0, none.stderr + none.stdout);
  assert.equal(bookingComments(s).length, n + 1, 'no session and no log: nothing booked');
  assert.equal(none.json.cost.total.usd, 42);
});

// A booking that cannot be made must not fail the summary; and a PR whose cost is unavailable books the sessions only (a guard count from a partial list would win over a fuller one).
test('P summary: a refused booking is a warning (exit 0, summary written); with the cost unavailable only the sessions are booked, no guard count', () => {
  const refused = withComment(scenario(), existing({ ...rec(), cost: priced(40) }));
  const a = summary(refused, ['--session', 'bad id'], { PIPELINE_GUARD_LOG_FILE: join(tmp(), 'nope.jsonl') });
  assertExit(a, 0, a.stderr + a.stdout);
  assert.match(a.json.warnings.join('\n'), /sessions \/ guard counts were not booked/);
  assert.equal(bookingComments(refused).length, 0);
  assert.ok(summaryBody(refused).includes('record:'), 'the summary was still written');
  const file = join(tmp(), 'guard-log.jsonl');
  writeFileSync(file, [logLine('s2')].join('\n') + '\n');
  const un = withComment(scenario(), existing(withCost({ entry: entry(), sessions: ['s1'] })));
  un.fake.addComment({ body: '<!-- claude-pipeline:event:cost-booking:broken -->\n\nx\n\n<!-- claude-pipeline:event-data:AAAA -->' });
  const b = summary(un, ['--session', 's2'], { PIPELINE_GUARD_LOG_FILE: file });
  assertExit(b, 0, b.stderr + b.stdout);
  const posted = parseEvent(bookingComments(un).at(-1).body).data;
  assert.deepEqual([posted.sessions, 'guardBlocks' in posted], [['s2'], false]);
});

// R1-B4: two summaries that read the same session list each book an absolute count for their own session; the replay must keep both.
test('R1-B4 prCost: two summaries that raced with different sessions keep both sessions\' guard counts (2 + 3 = 5), in either posting order; a later count of the same session wins (#958)', () => {
  const first = bk(1, 'f', { ...e2, baseDecision: { kind: 'empty' } });
  const a = (cid) => bk(cid, 'ga', { sessions: ['sA'], guardBlocks: 2, guardBySession: { sA: 2 } });
  const b = (cid) => bk(cid, 'gb', { sessions: ['sB'], guardBlocks: 3, guardBySession: { sB: 3 } });
  for (const order of [[a(2), b(3)], [b(2), a(3)]]) {
    const r = read([first, ...order]);
    assert.deepEqual([r.cost.guardBlocks, r.cost.guardBySession], [5, { sA: 2, sB: 3 }]);
  }
  const again = read([first, a(2), b(3), bk(4, 'gc', { guardBlocks: 4, guardBySession: { sA: 4 } })]);
  assert.deepEqual([again.cost.guardBlocks, again.cost.guardBySession], [7, { sA: 4, sB: 3 }]);
  const totalOnly = read([first, a(2), bk(3, 'gd', { guardBlocks: 9 })]);
  assert.equal(totalOnly.cost.guardBlocks, 9, 'a count with no per-session map still replaces the total');
});

// R2-B5: a summary of a workspace whose guard log lacks a session reports that session as 0; that must not take back a count another workspace booked.
test('R2-B5 prCost: a later booking that reports a known session as 0 does not erase its earlier count (2 + 3 = 5), in either order (#958)', () => {
  const first = bk(1, 'f', { ...e2, baseDecision: { kind: 'empty' } });
  const a = bk(2, 'ga', { sessions: ['sA'], guardBlocks: 2, guardBySession: { sA: 2 } });
  const bWithoutA = bk(3, 'gb', { sessions: ['sA', 'sB'], guardBlocks: 3, guardBySession: { sA: 0, sB: 3 } });
  const swap = (x, id) => ({ ...x, id });
  for (const order of [[a, bWithoutA], [swap(bWithoutA, 2), swap(a, 3)]]) {
    const r = read([first, ...order]);
    assert.deepEqual([r.cost.guardBlocks, r.cost.guardBySession], [5, { sA: 2, sB: 3 }]);
  }
});

// R5-1036: main's costShapeProblem refuses a guardBySession of more than MAX_SESSIONS ids, and setGuardBlocks keeps the full count in guardBlocks with only the last MAX_SESSIONS in the map: the replay stores the same shape, while an evicted session still merges.
test('R5 prCost: bookings of 25 sessions replay to the full guardBlocks sum with only the last 20 sessions in the map, and a later count of an evicted session still counts', () => {
  const sess = (from, to, v = 1) => Object.fromEntries(Array.from({ length: to - from }, (_, i) => [`s${from + i}`, v]));
  const first = bk(1, 'f', { ...e2, baseDecision: { kind: 'empty' } });
  const a = bk(2, 'ga', { sessions: Object.keys(sess(0, 15)), guardBlocks: 15, guardBySession: sess(0, 15) });
  const b = bk(3, 'gb', { sessions: Object.keys(sess(15, 25)), guardBlocks: 10, guardBySession: sess(15, 25) });
  const r = read([first, a, b]);
  assert.equal(r.cost.guardBlocks, 25, 'the total is the sum of all 25 sessions');
  assert.deepEqual(Object.keys(r.cost.guardBySession), Object.keys(sess(5, 25)), 'only the last 20 sessions are stored');
  assert.equal(costShapeProblem(r.cost), null);
  const later = read([first, a, b, bk(4, 'gc', { guardBlocks: 5, guardBySession: { s0: 5 } })]);
  assert.equal(later.cost.guardBlocks, 29, 'the evicted session s0 went from 1 to 5: the replay still holds its count');
  assert.equal(Object.keys(later.cost.guardBySession).length, 20);
  assert.equal(costShapeProblem(later.cost), null);
});

// R1-B6: a booking that does nothing (identity only, or a transcript with no entry) replays as zero: it must read corrupt, never as a confirmed total.
test('R1-B6 prCost: an identity-only booking and a transcript without an entry are corrupt, so the cost is unavailable (#958)', () => {
  const good = bk(3, 'a', { ...e2, baseDecision: { kind: 'empty' } });
  assert.equal(usdOf(read([good])), 2);
  assert.match(read([good, bk(4, 'b', {})]).unavailable, /could not be read/, 'identity only');
  const transcript = { key: 'a.jsonl', usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0, byPrice: {} } };
  assert.match(read([good, bk(4, 'c', { transcript })]).unavailable, /could not be read/, 'a transcript without its entry');
  assert.equal(usdOf(read([good, bk(4, 'd', { retries: 1 })])), 2, 'a retry alone is a booking');
  // R2-B3: every first booking carries a base decision, so it cannot be what proves the booking did something
  assert.match(read([bk(3, 'e', { baseDecision: { kind: 'empty' } })]).unavailable, /could not be read/, 'a first booking whose entry was lost');
  assert.match(read([bk(3, 'f', { baseDecision: { kind: 'empty' }, guardBySession: { sA: 1 } })]).unavailable, /could not be read/, 'per-session counts without the guard total');
});

// R1-B5: an outcome-only summary posts no booking, so the drift warning of the replay must come from the summary's own read.
test('R1-B5 P summary: an outcome-only summary still warns that spend an older CLI added after the first booking is not in the total (#1003)', () => {
  const s = withComment(scenario(), existing({ ...rec(), cost: priced(40) }));
  assertExit(book1(s), 0);
  s.fake.addComment({ body: existing({ ...rec(), cost: priced(45) }).body });
  const r = summary(s, [], { PIPELINE_GUARD_LOG_FILE: join(tmp(), 'nope.jsonl') });
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.cost.total.usd, 42);
  assert.match(r.json.warnings.join('\n'), /run record's cost changed after the first booking/);
});

// R1-B9: the booking is on the PR when only its read-back is missing: the summary must not say it was not booked.
test('R1-B9 P summary: a booking whose read-back does not show it yet is reported as booked but not confirmed, not as not booked (#958)', () => {
  const s = withComment(scenario(), existing({ ...rec(), cost: priced(40) }));
  s.fake.setFail({ hideReads: 1 });
  const r = summary(s, ['--session', 's2'], { PIPELINE_GUARD_LOG_FILE: join(tmp(), 'nope.jsonl') });
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(bookingComments(s).length, 1);
  const w = r.json.warnings.join('\n');
  assert.match(w, /booked, but not confirmed/);
  assert.doesNotMatch(w, /were not booked/);
});

test('R1-F2 P summary: an unreadable cost booking is a warning, not a silent cost: null (#958)', () => {
  const s = scenario();
  withComment(s, existing(withCost({ entry: entry(), sessions: ['s1'] })));
  s.fake.addComment({ body: '<!-- claude-pipeline:event:cost-booking:broken -->\n\nx\n\n<!-- claude-pipeline:event-data:AAAA -->' });
  const r = summary(s, [], { PIPELINE_GUARD_LOG_FILE: join(tmp(), 'nope.jsonl') });
  assertExit(r, 0, r.stderr + r.stdout);
  assert.equal(r.json.cost, null);
  assert.match(r.json.warnings.join('\n'), /the booked cost is unavailable: a cost booking could not be read/);
});

// ---- per-version prices (fable floor + prices, A5) -----------------------------------------------------------------

const MTOK = (id, t, o) => listPriceUsd(id, t, o);
const PRICE_ROWS = [
  ['claude-fable-5-2', [8, 40, 0.2, 10, 16]], ['claude-fable-5-1', [10, 50, 0.25, 12.5, 20]], ['claude-fable-5', [10, 50, 1, 12.5, 20]],
  ['claude-opus-5-5', [4, 20, 0.2, 5, 8]], ['claude-opus-5', [5, 25, 0.5, 6.25, 10]], ['claude-opus-4-8', [5, 25, 0.5, 6.25, 10]],
  ['claude-opus-4-7', [5, 25, 0.5, 6.25, 10]], ['claude-opus-4-6', [5, 25, 0.5, 6.25, 10]],
  ['claude-sonnet-5-5', [2, 10, 0.1, 2.5, 4]], ['claude-sonnet-5', [2, 10, 0.2, 2.5, 4]], ['claude-sonnet-4-6', [3, 15, 0.3, 3.75, 6]],
  ['claude-haiku-5-5', [0.1, 0.5, 0.01, 0.125, 0.2]], ['claude-haiku-4-5', [1, 5, 0.1, 1.25, 2]],
];
const FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h'];

test('price table: every row prices each of the five token kinds (1 MTok of one kind = the table figure)', () => {
  assert.equal(PRICE_TABLE_DATE, '2026-11-03');
  for (const [id, row] of PRICE_ROWS) {
    FIELDS.forEach((f, i) => {
      // (a Haiku 5.5 prompt of exactly 1 MTok of one kind is over 100K, so its std row is checked with 100K tokens instead)
      const std = id === 'claude-haiku-5-5';
      const n = std ? 1e5 : 1e6;
      const usd = MTOK(id, { [f]: n });
      assert.equal(usd, Math.round(((row[i] * n) / 1e6) * 1e6) / 1e6, `${id} ${f}`);
    });
  }
  // dated ids price as the undated row
  assert.equal(MTOK('claude-opus-4-8-20260101', { input: 1e6 }), 5);
  assert.equal(MTOK('claude-sonnet-5-5[1m]', { input: 1e6 }), 2);
});

test('price table: Haiku 5.5 above 100K prompt tokens uses the higher row; exactly 100,000 is standard', () => {
  assert.equal(MTOK('claude-haiku-5-5', { input: 100000 }), 0.01);
  assert.equal(MTOK('claude-haiku-5-5', { input: 100001 }), 0.050001);
  assert.equal(priceMessage('claude-haiku-5-5', { input: 100000 }).tier, 'std');
  assert.equal(priceMessage('claude-haiku-5-5', { input: 100001 }).tier, '>100k');
  // the prompt counts input + cache read + cache write (5 m + 1 h), not output
  assert.equal(priceMessage('claude-haiku-5-5', { input: 50000, cacheRead: 30000, cacheWrite5m: 10000, cacheWrite1h: 10000 }).tier, 'std');
  assert.equal(priceMessage('claude-haiku-5-5', { input: 50000, cacheRead: 30000, cacheWrite5m: 10000, cacheWrite1h: 10001 }).tier, '>100k');
  assert.equal(priceMessage('claude-haiku-5-5', { input: 100000, output: 1e6 }).tier, 'std');
  assert.equal(priceMessage('claude-haiku-4-5', { input: 500000 }).tier, 'std', 'only Haiku 5.5 is tiered');
});

test('price table: an unknown newer id prices as its family newest row; an unknown family is unpriced', () => {
  assert.equal(MTOK('claude-fable-5-3', { input: 1e6, output: 1e6 }), 48);
  assert.equal(MTOK('claude-opus-5-6', { input: 1e6 }), 4);
  assert.equal(MTOK('claude-sonnet-5-9', { input: 1e6 }), 2);
  assert.equal(MTOK('claude-haiku-5-6', { input: 1e6 }), 0.5, 'a newer Haiku keeps the 100K tiering of the newest row');
  assert.equal(MTOK('claude-mystery-1', { input: 1e6 }), null);
  assert.equal(MTOK('', { input: 1e6 }), null);
  assert.equal(MTOK(undefined, { input: 1e6 }), null);
});

test('usageFromTranscript: cache writes are split by cache_creation ephemeral_1h / ephemeral_5m; no split means all 5 m', () => {
  const line = (id, usage) => JSON.stringify({ type: 'assistant', message: { id, model: 'claude-fable-5-2', usage } });
  const split = usageFromTranscript(line('a', { cache_creation_input_tokens: 3e6, cache_creation: { ephemeral_5m_input_tokens: 1e6, ephemeral_1h_input_tokens: 2e6 } }));
  assert.equal(split.usd, 10 + 32);
  assert.equal(split.cacheWrite, 3e6, 'cacheWrite stays the 5 m + 1 h total');
  assert.deepEqual(split.byPrice['claude-fable-5-2|std|std'], { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 1e6, cacheWrite1h: 2e6, messages: 1 });
  const flat = usageFromTranscript(line('a', { cache_creation_input_tokens: 3e6 }));
  assert.equal(flat.usd, 30);
  assert.equal(flat.byPrice['claude-fable-5-2|std|std'].cacheWrite5m, 3e6);
  // a total larger than its two parts: the rest is 5 m
  const over = usageFromTranscript(line('a', { cache_creation_input_tokens: 4e6, cache_creation: { ephemeral_5m_input_tokens: 1e6, ephemeral_1h_input_tokens: 2e6 } }));
  assert.deepEqual([over.byPrice['claude-fable-5-2|std|std'].cacheWrite5m, over.byPrice['claude-fable-5-2|std|std'].cacheWrite1h, over.cacheWrite], [2e6, 2e6, 4e6]);
});

test('usageFromTranscript: Haiku 5.5 tier boundary is per message and lands in its own byPrice bucket', () => {
  const line = (id, usage) => JSON.stringify({ type: 'assistant', message: { id, model: 'claude-haiku-5-5', usage } });
  const u = usageFromTranscript([line('a', { input_tokens: 100000 }), line('b', { input_tokens: 100001 }), line('c', { input_tokens: 1 })].join('\n'));
  assert.deepEqual(Object.keys(u.byPrice).sort(), ['claude-haiku-5-5|>100k|std', 'claude-haiku-5-5|std|std']);
  assert.equal(u.byPrice['claude-haiku-5-5|std|std'].messages, 2);
  assert.equal(u.byPrice['claude-haiku-5-5|>100k|std'].input, 100001);
  assert.equal(u.usd, 0.060001, "0.01 + 0.050001 + 1e-7, rounded to 6 places");
});

test('fast mode: input and output re-priced for Fable 5.2 and Opus 5.5; cache tokens make a fast message unpriced', () => {
  assert.equal(MTOK('claude-fable-5-2', { input: 1e6, output: 1e6 }, { speed: 'fast' }), 96);
  assert.equal(MTOK('claude-opus-5-5', { input: 1e6, output: 1e6 }, { speed: 'fast' }), 48);
  for (const t of [{ input: 1, cacheRead: 1 }, { input: 1, cacheWrite: 1 }, { input: 1, cacheWrite1h: 1 }]) assert.equal(MTOK('claude-fable-5-2', t, { speed: 'fast' }), null);
  assert.equal(MTOK('claude-sonnet-5-5', { input: 1e6 }, { speed: 'fast' }), null, 'no fast price known for this model');
  assert.equal(MTOK('claude-fable-5-3', { input: 1e6 }, { speed: 'fast' }), 16, 'a newer Fable uses the Fable 5.2 fast row');
  const line = (id, usage) => JSON.stringify({ type: 'assistant', message: { id, model: 'claude-fable-5-2', usage } });
  const u = usageFromTranscript([
    line('a', { input_tokens: 1e6, output_tokens: 1e6, speed: 'fast' }),
    line('b', { input_tokens: 1e6, cache_read_input_tokens: 5, speed: 'fast' }),
    line('c', { input_tokens: 1e6 }),
  ].join('\n'));
  assert.equal(u.usd, 96 + 8);
  assert.equal(u.unpricedMessages, 1);
  assert.deepEqual(Object.keys(u.byPrice).sort(), ['claude-fable-5-2|std|fast', 'claude-fable-5-2|std|std']);
  assert.equal(u.byPrice['claude-fable-5-2|std|fast'].messages, 2, 'the unpriced fast message is still bucketed, so a later table can price it');
});

test('byPrice: addCostEntry sums buckets per key and counts price tables; costShapeProblem tolerates old records and rejects a bad byPrice', () => {
  const b = (n) => ({ 'claude-fable-5-2|std|std': { input: n, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, messages: 1 } });
  let c = addCostEntry(null, entry({ byPrice: b(5), priceTable: '2026-11-03' }));
  c = addCostEntry(c, entry({ byPrice: { ...b(7), 'claude-haiku-5-5|>100k|std': { input: 1, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, messages: 1 } }, priceTable: '2026-11-03' }));
  c = addCostEntry(c, entry({ byPrice: b(1), priceTable: '2027-01-01' }));
  c = addCostEntry(c, entry()); // a hand entry: no byPrice, no table
  assert.equal(c.byPrice['claude-fable-5-2|std|std'].input, 13);
  assert.equal(c.byPrice['claude-fable-5-2|std|std'].messages, 3);
  assert.deepEqual(c.priceTables, { '2026-11-03': 2, '2027-01-01': 1 });
  assert.equal(costShapeProblem(c), null);
  assert.equal(costShapeProblem(addCostEntry(null, entry())), null);
  assert.equal(addCostEntry(null, entry()).byPrice, undefined);
  assert.equal(costShapeProblem({ ...c, byPrice: [] }), 'bad cost');
  assert.equal(costShapeProblem({ ...c, byPrice: 'x' }), 'bad cost');
  assert.equal(costShapeProblem({ ...c, priceTables: 3 }), 'bad cost');
  assert.throws(() => addCostEntry(null, entry({ byPrice: 'x' })), /byPrice/);
  assert.throws(() => addCostEntry(null, entry({ byPrice: { 'no-tier': {} } })), /byPrice key/);
  assert.throws(() => addCostEntry(null, entry({ byPrice: { 'm|std|std': { input: -1 } } })), /byPrice input/);
  assert.throws(() => addCostEntry(null, entry({ priceTable: 'yesterday' })), /priceTable/);
});

test('costReport / costLines: byPrice and priceTables are reported when present; an old cost is unchanged', () => {
  const old = addCostEntry(null, entry());
  assert.deepEqual(Object.keys(costReport(old)).sort(), ['byPhase', 'byRole', 'guardBlocks', 'guardBySession', 'retries', 'sessions', 'total']);
  assert.ok(!costLines(old).some((l) => /table/.test(l)));
  const priced = addCostEntry(old, entry({ byPrice: { 'claude-fable-5-2|std|std': { input: 1, output: 1, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, messages: 1 } }, priceTable: '2026-11-03' }));
  const report = costReport(priced);
  assert.equal(report.byPrice['claude-fable-5-2|std|std'].messages, 1);
  assert.deepEqual(report.priceTables, { '2026-11-03': 1 });
  assert.ok(costLines(priced).includes('- **Priced with table:** 2026-11-03 (1)'));
  assert.equal(costLines(old).length, costLines(priced).length - 1);
});

const transcriptLine = (id, model, usage) => JSON.stringify({ type: 'assistant', message: { id, model, usage } });

test('byPrice round trip: P cost --from-transcript -> run record comment -> P summary JSON', () => {
  const s = scenario();
  s.repo.write('.review/t.jsonl', `${[
    transcriptLine('a', 'claude-fable-5-2', { input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 300, cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 } }),
    transcriptLine('b', 'claude-haiku-5-5', { input_tokens: 200000 }),
  ].join('\n')}\n`);
  const r = costCli(s, ['--phase', 'build', '--role', 'implementer', '--from-transcript', '.review/t.jsonl']);
  assertExit(r, 0);
  assert.equal(r.json.bucketed, true);
  assert.deepEqual(r.json.cost.priceTables, { '2026-11-03': 1 });
  const stored = written(s).cost;
  assert.deepEqual(stored.byPrice['claude-fable-5-2|std|std'], { input: 1000, output: 200, cacheRead: 0, cacheWrite5m: 100, cacheWrite1h: 200, messages: 1 });
  assert.equal(stored.byPrice['claude-haiku-5-5|>100k|std'].input, 200000);
  const sum = summary(s, []);
  assertExit(sum, 0);
  assert.deepEqual(sum.json.cost.byPrice, stored.byPrice);
  assert.deepEqual(sum.json.cost.priceTables, { '2026-11-03': 1 });
  assert.equal(sum.json.cost.total.usd, 0.1202);
});

test('byPrice: a hand entry is not bucketed; --model hand tokens are; --usd overrides bucketing; a second entry adds to the buckets', () => {
  const hand = costCli(scenario(), ['--phase', 'build', '--role', 'judge', '--input', '10', '--usd', '0.5']);
  assertExit(hand, 0);
  assert.equal(hand.json.bucketed, false);
  assert.equal(hand.json.cost.byPrice, undefined);
  assert.equal(hand.json.cost.priceTables, undefined);
  const noModel = costCli(scenario(), ['--phase', 'build', '--role', 'judge', '--input', '10']);
  assert.equal(noModel.json.bucketed, false);
  const retry = costCli(scenario(), ['--phase', 'build', '--role', 'judge', '--retry']);
  assert.equal(retry.json.bucketed, false);
  const s = scenario();
  const m = costCli(s, ['--phase', 'build', '--role', 'judge', '--input', '1000000', '--cache-write', '10', '--model', 'sonnet']);
  assert.equal(m.json.bucketed, true);
  assert.deepEqual(m.json.cost.byPrice['sonnet|std|std'], { input: 1e6, output: 0, cacheRead: 0, cacheWrite5m: 10, cacheWrite1h: 0, messages: 1 });
  const m2 = costCli(s, ['--phase', 'review', '--role', 'judge', '--input', '5', '--model', 'sonnet']);
  assert.equal(m2.json.cost.byPrice['sonnet|std|std'].input, 1e6 + 5);
  assert.deepEqual(m2.json.cost.priceTables, { '2026-11-03': 2 });
  const withUsd = costCli(scenario(), ['--phase', 'build', '--role', 'judge', '--input', '10', '--model', 'sonnet', '--usd', '0.5']);
  assert.equal(withUsd.json.bucketed, false);
  assert.equal(withUsd.json.cost.byPrice, undefined);
});

test('priceTables provenance: entries priced under two table dates show both; an old record without byPrice still renders and reports unchanged', () => {
  const bucket = { 'claude-opus-5-5|std|std': { input: 1, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, messages: 1 } };
  let r = applyCheckpoint(rec(), { cost: { entry: entry({ byPrice: bucket, priceTable: '2026-11-03' }) } }, { host: 'h', now: NOW });
  r = applyCheckpoint(r, { cost: { entry: entry({ byPrice: bucket, priceTable: '2027-02-01' }) } }, { host: 'h', now: NOW });
  const back = decodeRecord(`${MARKERS.summary}\n\n${encodeRecord(r)}`).record;
  assert.deepEqual(back.cost.priceTables, { '2026-11-03': 1, '2027-02-01': 1 });
  assert.equal(back.cost.byPrice['claude-opus-5-5|std|std'].input, 2);
  assert.ok(renderStatusBlock(back).includes('Priced with table:** 2026-11-03 (1) · 2027-02-01 (1)'));
  // an old record (cost without byPrice / priceTables) survives encode / decode and renders its old lines only
  const oldRec = withCost({ entry: entry({ usd: 2 }), retries: 1 });
  const oldBack = decodeRecord(`${MARKERS.summary}\n\n${encodeRecord(oldRec)}`).record;
  assert.equal(oldBack.cost.byPrice, undefined);
  assert.deepEqual(costReport(oldBack.cost).total, { input: 100, output: 50, cacheRead: 10, cacheWrite: 5, usd: 2, calls: 1 });
  assert.ok(!renderStatusBlock(oldBack).includes('table'));
  // a record whose byPrice is not an object is refused by the shape check
  const bad = structuredClone(back);
  bad.cost.byPrice = [];
  assert.equal(decodeRecord(`${MARKERS.summary}\n\n${encodeRecord(bad)}`).status, 'invalid');
});

test('a trip-wire stop is the existing outcome blocked with detail process-review: the record is valid and carries it (no new outcome)', () => {
  const { record, warnings } = recordForOutcome(null, { repo: 'acme/widgets', pr: PR, branch: 'agent/feature', baseRef: 'main', outcome: 'blocked', detail: 'process-review: Process review before round 4: 2 past-limit round(s) accepted at least as many new items', host: 'h', now: NOW });
  assert.deepEqual(warnings, []);
  assert.equal(record.outcome, 'blocked');
  assert.match(record.detail, /^process-review: /);
  const decoded = decodeRecord(`${MARKERS.summary}\n\n${encodeRecord(record)}`);
  assert.equal(decoded.status, 'ok');
  assert.equal(decoded.record.outcome, 'blocked');
});

// Issue #820 (round 1): a message whose usage is `{}` counted as one usage-bearing message, so the first --retry booking of a not-yet-filled transcript wrote a transcript key + a retry and the real booking later made 2 calls and 2 retries.
test('P cost --from-transcript: a transcript whose only usage is {} is empty (skipped); so is an all-zero usage (also what 1e-400 parses to), a message with no real tokens is not a call', () => {
  const s = scenario();
  s.repo.write('.review/t.jsonl', `${JSON.stringify({ message: { id: 'm', usage: {} } })}\n`);
  const args = ['--phase', 'review', '--role', 'judge', '--retry', '--from-transcript', '.review/t.jsonl'];
  const first = costCli(s, args);
  assertExit(first, 0);
  assert.equal(first.json.skipped, 'empty-transcript');
  assert.equal(first.json.recorded, false);
  s.repo.write('.review/t.jsonl', `${JSON.stringify({ message: { id: 'm', usage: { input_tokens: 10, output_tokens: 20 } } })}\n`);
  const second = costCli(s, args);
  assertExit(second, 0);
  assert.deepEqual([second.json.cost.total.calls, second.json.cost.retries], [1, 1]);
  const zero = scenario();
  zero.repo.write('.review/t.jsonl', `${JSON.stringify({ message: { id: 'm', usage: { input_tokens: 0, output_tokens: 0 } } })}\n`);
  const z = costCli(zero, ['--phase', 'review', '--role', 'judge', '--retry', '--from-transcript', '.review/t.jsonl']);
  assertExit(z, 0);
  assert.equal(z.json.skipped, 'empty-transcript');
});

// Issue #501 (round 1): the CLI promises plan-codex is tokens only unless --usd is given, but --model priced the tokens and added a Sonnet charge to the PR total.
test('P cost --role plan-codex --model sonnet: tokens only, no USD and no price bucket; an explicit --usd still sets the amount', () => {
  const r = costCli(scenario(), ['--phase', 'plan', '--role', 'plan-codex', '--input', '1000000', '--output', '1000000', '--model', 'sonnet']);
  assertExit(r, 0);
  assert.deepEqual([r.json.cost.byRole['plan-codex'].input, r.json.cost.byRole['plan-codex'].usd, r.json.cost.total.usd], [1000000, 0, 0]);
  assert.equal(r.json.bucketed, false);
  const usd = costCli(scenario(), ['--phase', 'plan', '--role', 'plan-codex', '--input', '1000', '--model', 'sonnet', '--usd', '0.5']);
  assertExit(usd, 0);
  assert.equal(usd.json.cost.byRole['plan-codex'].usd, 0.5);
});

// Issue #820 (round 2): a negative-only usage (`input_tokens: -1`) counted as a usage-bearing message and was only clamped to 0 afterwards, so the first --retry booking wrote an entry + a retry and the real booking later made 2 calls and 2 retries.
test('P cost --from-transcript: a transcript whose only usage is negative counts as empty (skipped)', () => {
  const s = scenario();
  s.repo.write('.review/t.jsonl', `${JSON.stringify({ message: { id: 'm', usage: { input_tokens: -1 } } })}\n`);
  const args = ['--phase', 'review', '--role', 'judge', '--retry', '--from-transcript', '.review/t.jsonl'];
  const first = costCli(s, args);
  assertExit(first, 0);
  assert.equal(first.json.skipped, 'empty-transcript');
  s.repo.write('.review/t.jsonl', `${JSON.stringify({ message: { id: 'm', usage: { input_tokens: 10, output_tokens: 20 } } })}\n`);
  const second = costCli(s, args);
  assertExit(second, 0);
  assert.deepEqual([second.json.cost.total.calls, second.json.cost.retries], [1, 1]);
});

// Issue #820 (round 3): a fractional or otherwise non-integer count (`input_tokens: 0.5`) passed the has-usage check but was floored to 0 afterwards, so the first --retry booking wrote an entry + a retry and the real booking later made 2 calls and 2 retries.
test('P cost --from-transcript: a transcript whose only usage is a fraction, NaN-like or unsafe number counts as empty (skipped)', () => {
  for (const bad of [0.5, 1e300, 'abc', null]) {
    const s = scenario();
    s.repo.write('.review/t.jsonl', `${JSON.stringify({ message: { id: 'm', usage: { input_tokens: bad } } })}\n`);
    const r = costCli(s, ['--phase', 'review', '--role', 'judge', '--retry', '--from-transcript', '.review/t.jsonl']);
    assertExit(r, 0);
    assert.equal(r.json.skipped, 'empty-transcript', `input_tokens ${JSON.stringify(bad)}`);
  }
});

// Issue #820 (round 5): a later all-zero line of a streamed message id is its final snapshot, but it was skipped before it could replace an earlier 10-token line, so the id kept the stale 10 and counted as a call.
test('P cost --from-transcript: the last line of a message id is its snapshot: positive then all-zero is empty (skipped); zero then positive is one call with the positive totals', () => {
  const line = (usage) => `${JSON.stringify({ message: { id: 'm', usage } })}\n`;
  const args = ['--phase', 'review', '--role', 'judge', '--retry', '--from-transcript', '.review/t.jsonl'];
  const a = scenario();
  a.repo.write('.review/t.jsonl', line({ input_tokens: 10, output_tokens: 5 }) + line({ input_tokens: 0, output_tokens: 0 }));
  const first = costCli(a, args);
  assertExit(first, 0);
  assert.equal(first.json.skipped, 'empty-transcript');
  const b = scenario();
  b.repo.write('.review/t.jsonl', line({ input_tokens: 0, output_tokens: 0 }) + line({ input_tokens: 10, output_tokens: 5 }));
  const second = costCli(b, args);
  assertExit(second, 0);
  assert.equal(second.json.skipped, undefined);
  assert.deepEqual([second.json.cost.total.calls, second.json.cost.total.input, second.json.cost.total.output], [1, 10, 5]);
});

// Issue #820 (round 6): id-less messages were keyed `anon-N`, the same namespace as real ids, so an id-less line could overwrite (and, all-zero, delete) a real message whose id was `anon-0`.
test('P cost --from-transcript: an id-less line never replaces a message whose id looks like a generated key', () => {
  const s = scenario();
  s.repo.write('.review/t.jsonl', `${JSON.stringify({ message: { id: 'anon-0', usage: { input_tokens: 10, output_tokens: 5 } } })}\n${JSON.stringify({ message: { usage: { input_tokens: 0, output_tokens: 0 } } })}\n`);
  const r = costCli(s, ['--phase', 'review', '--role', 'judge', '--from-transcript', '.review/t.jsonl']);
  assertExit(r, 0);
  assert.equal(r.json.skipped, undefined);
  assert.deepEqual([r.json.cost.total.calls, r.json.cost.total.input, r.json.cost.total.output], [1, 10, 5]);
});
