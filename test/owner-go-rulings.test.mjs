// The Rulings block in the owner's merge request (plan 2026-11-05-claude-rulings E5, E11, section 10.3): the hook binds it, `P merge --owner-go` compares it with the live state,
// the review-complete check keeps a PR whose review is not finished (or whose published state differs) from merging, and nothing merges under a decision that can still change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { approvalGap, holdBlock, ownerGoDir, presentedRequests, rulingsBlockDigest, shortRulingsLine } from '../pipeline/hooks/lib/owner-go.mjs';
import { OWNER_ENTRY, mergeRequest, ownerSays, runHook } from './helpers/owner-go.mjs';
import { mergeParts, world as clickWorld } from './helpers/click-world.mjs';
import { asksDir, readAsk } from '../pipeline/hooks/lib/owner-go-click.mjs';
import { withAsk } from '../pipeline/commands/merge.mjs';
import { LOCK_DIR, PR, bump, cli, ghEntries, scenario, ymlFor } from './helpers/gate-env.mjs';
import { createFakeCodex, createFakeGh } from './helpers/fakegh-env.mjs';
import { assertExit } from './helpers/assert-exit.mjs';
import { arbiterItem, claudeItem, comment, markerBody, publishedComments, rulingState } from './helpers/rulings-world.mjs';
import { loadConfig } from '../pipeline/lib/config.mjs';
import { evaluateOwnerGo, localContentHash, reviewCheck, reviewCompletionCheck } from '../pipeline/lib/finalgate.mjs';
import { rulingsBlock, rulingsDigest, rulingsRowDigest, rulingsRowDigests } from '../pipeline/lib/triage.mjs';
import { SUPPORTED_STATE_VERSION, addRound, decodeFromComment, emptyState, loadState, saveState } from '../pipeline/lib/state.mjs';
import { MARKERS, triageComment } from '../pipeline/lib/render.mjs';
import { canonicalJson, redactRound, sha256, withReviewLock } from '../pipeline/lib/review-context.mjs';
import { assertPublishedHistory, pastRoundHistoryProblem, readPublished, reviewContentHash } from '../pipeline/lib/review-publish.mjs';

// #1976: approvalGap reads every session's records in the account's real owner-go folder, so the identity (this head) is the process's own: a concurrent run's records never count here.
const HEAD = randomBytes(20).toString('hex');
const ITEMS = 'abcdef012345';
const REPO = 'acme/app';
const H = 'Rulings 0123456789ab';
const ROW1 = 'R1-B1 · REJECT · BLOCKING · security · by claude+codex · content 0123456789ab · "Missing check" · why: a false positive';
const ROW2 = 'R1-B2 · FOLLOW-UP · BLOCKING · bug · by arbiter · content 1123456789ab · "Unchecked input" · why: unreachable';
const HEADLINE = `Head ${HEAD.slice(0, 12)} · items ${ITEMS} · repo ${REPO}`;
const READY = '🔀 Ready to merge #58 — say "merge"';
const reply = (...lines) => `Here is the request.\n${[...lines, HEADLINE, READY].join('\n')}`;
const only = (text) => {
  const r = presentedRequests(text);
  assert.equal(r.requests.length, 1, JSON.stringify(r));
  return r.requests[0];
};
const BLOCK = [H, ROW1, ROW2].join('\n');

// ---- the hook: what binds ---------------------------------------------------------------------------------------------------------------

test('hook: a request ending with the block binds exactly the block (its normalized digest) and nothing else changes', () => {
  const q = only(reply(H, ROW1, ROW2));
  assert.equal(q.rulings, rulingsBlockDigest(BLOCK));
  assert.match(q.rulings, /^[0-9a-f]{64}$/);
  const { rulings, rulingRowCandidates, rulingsHead, ...rest } = q;
  assert.deepEqual(rest, { pr: 58, head: HEAD.slice(0, 12), items: ITEMS, repo: REPO });
  assert.equal(rulingRowCandidates.length, 2, 'cp #1556: one candidate list per shown row');
  assert.equal(rulingsHead, '0123456789ab', 'R1-B3: the shown header digits are recorded beside the rows');
  // white space is normalized, a changed row is a changed digest
  assert.equal(only(reply(`  ${H}  `, ROW1.replace(' · ', '  ·  '), ROW2)).rulings, q.rulings);
  assert.notEqual(only(reply(H, ROW1.replace('false positive', 'true positive'), ROW2)).rulings, q.rulings);
  assert.notEqual(only(reply(H, ROW1)).rulings, q.rulings);
});

test('hook: Rulings above Areas above Hold above Head all bind together; blank lines anywhere in the block are transparent', () => {
  const hold = { id: 'LE_x1', login: 'jamila', at: '2026-11-05T09:00:00Z' };
  const text = ['Intro.', H, '', ROW1, ROW2, '', 'Areas hard-stop', '', holdBlock(hold), `Head ${HEAD.slice(0, 12)} · items ${ITEMS} · hold ${hold.id} · repo ${REPO}`, '', '🔀 Ready to merge #58 and lift its needs-human hold — say "merge"'].join('\n');
  const q = only(text);
  assert.equal(q.rulings, rulingsBlockDigest(BLOCK));
  assert.equal(q.hold, hold.id);
  assert.equal(typeof q.areas, 'string');
});

test('hook: a reply with no block produces the record it always did (no rulings field)', () => {
  assert.deepEqual(presentedRequests(`Two items.\n${HEADLINE}\n${READY}`), { prs: [58], requests: [{ pr: 58, head: HEAD.slice(0, 12), items: ITEMS, repo: REPO }] });
});

test('hook: misplaced, non-contiguous, header-less, duplicate-header and header-only blocks bind no rulings', () => {
  const unbound = (text, why) => {
    const r = presentedRequests(text);
    assert.ok(r.requests.every((q) => q.rulings === undefined), `${why}: ${JSON.stringify(r)}`);
  };
  unbound(reply(ROW1, ROW2), 'rows with no header');
  unbound(reply(H), 'a header with no rows');
  unbound(reply(H, 'And some prose.', ROW1), 'prose between header and rows');
  unbound(reply(H, ROW1, 'Prose in the middle.', ROW2), 'rows split by prose');
  unbound(reply(H, ROW1, H, ROW2), 'a duplicate header');
  unbound(reply(H, ROW1, ROW2, H, ROW2), 'a second block stacked on the first');
  unbound(reply('Rulings 0123456789ab and more words', ROW1), 'a prose look-alike of the header');
  unbound(reply(`${H} extra`, ROW1), 'a header with trailing words');
  unbound(reply('Rulings: what I think', 'R1-B1 is fine'), 'prose that starts like the block');
  // a block BELOW the Areas line (wrong order) binds nothing, and the reply fails closed as a malformed Areas block
  assert.deepEqual(presentedRequests(`Areas hard-stop\n${H}\n${ROW1}\n${HEADLINE}\n${READY}`).requests, []);
  // a row redrawn by a lone carriage return is not a row
  unbound(`${H}\n${ROW1}\rredrawn\n${HEADLINE}\n${READY}`, 'a redrawn line');
  // the request itself still binds when the block is dropped
  assert.equal(only(reply(ROW1, ROW2)).rulings, undefined);
});

test('hook: a block with several PRs on the 🔀 line binds nothing for the whole reply', () => {
  const text = `${BLOCK}\n#58 ${HEADLINE}\n#59 Head ${'a'.repeat(12)} · items ${ITEMS} · repo ${REPO}\n🔀 Ready to merge #58, #59 — say "merge"`;
  assert.deepEqual(presentedRequests(text).requests, []);
  // the same reply without a block still binds both, as before
  assert.equal(presentedRequests(text.replace(BLOCK, 'Notes.')).requests.length, 2);
});

test('hook: the record keeps `rulings` through the real hook entry point, and a reply without a block records none', (t) => {
  const entries = (text) => [{ type: 'user', message: { content: 'ship it' }, promptId: `pid-${randomUUID()}`, ...OWNER_ENTRY }, { type: 'assistant', message: { content: [{ type: 'text', text }] } }];
  const withBlock = runHook(t, { entries: entries(reply(H, ROW1, ROW2)), prompt: 'merge' });
  assert.equal(withBlock.status, 0);
  assert.equal(withBlock.record.requests[0].rulings, rulingsBlockDigest(BLOCK));
  const plain = runHook(t, { entries: entries(`Two items.\n${HEADLINE}\n${READY}`), prompt: 'merge' });
  assert.deepEqual(plain.record.requests, [{ pr: 58, head: HEAD.slice(0, 12), items: ITEMS, repo: REPO }]);
});

test('approvalGap: a record with a block never covers a PR whose live block differs, an absent field reads as none, null compares nothing', (t) => {
  const q = { repo: REPO, pr: 58, head: HEAD, items: ITEMS, areas: [], hold: undefined };
  ownerSays(t, 'merge', reply(H, ROW1, ROW2));
  assert.equal(approvalGap({ ...q, rulings: rulingsBlockDigest(BLOCK) }), 'ok');
  assert.equal(approvalGap({ ...q, rulings: 'none' }), 'none', 'a record with a block never approves a PR without one');
  assert.equal(approvalGap({ ...q, rulings: rulingsBlockDigest(`${BLOCK}\nR1-B3 · REJECT · x`) }), 'none');
  assert.equal(approvalGap({ ...q }), 'none', 'a caller that forgot the field compares as none');
  assert.equal(approvalGap({ ...q, rulings: null }), 'ok', 'the gated route binds no block');
});

// cp #1556: the dialog may have been rendered from a restored REDACTED copy (stamps, "(left out)") and the click verified against the full state of another checkout, or the other way round. Same
// rulings, different shown text. Catches: the owner's "merge" refused on one checkout for a click given on the other although no ruling changed.
const crossWorld = () => {
  const full = rulingState({ hash: 'h'.repeat(40), items: [claudeItem(), arbiterItem()] });
  return { full, restored: restoredOf(full) };
};
const crossQ = { repo: REPO, pr: 58, head: HEAD, items: ITEMS, areas: [], hold: undefined };
// `held`: the ids of the items the PR itself holds without text (finalgate passes them from the published state); only for those may the owner have been shown a shortened row.
const liveOf = (state, held) => ({ rulings: rulingsBlockDigest(rulingsBlock(state)), rulingRows: rulingsRowDigests(state, held), rulingsHead: rulingsRowDigest(state).slice(0, 12) });
const HELD = new Set(['R1-B1', 'R1-B2']);
const shownBlock = (state) => rulingsBlock(state).split('\n');
test('approvalGap: a click on a block shown from a restored redacted copy approves the full state, and the other way round (#1556)', (t) => {
  const { full, restored } = crossWorld();
  assert.notEqual(liveOf(full).rulings, liveOf(restored).rulings, 'the shown blocks differ (that is the bug)');
  assert.match(shownBlock(restored)[1], / · text [0-9a-f]{64} · /, 'a stamped row shows its stamp');
  ownerSays(t, 'merge', reply(...shownBlock(restored)));
  assert.equal(approvalGap({ ...crossQ, ...liveOf(restored) }), 'ok', 'same checkout still approves');
  assert.equal(approvalGap({ ...crossQ, ...liveOf(full, HELD) }), 'ok', 'restored dialog, full state whose PR copy holds no text');
});
// Catches (cp #1556 R1-B1): a reply that shows a stamp and "(left out)" for the title and reason of a ruling the PR publishes in full (a stamped row is only honest where the PR holds no text) approved by the owner's "merge".
test('approvalGap: a shortened (stamped) row is refused against a full state the PR publishes in full (#1556)', (t) => {
  const { full, restored } = crossWorld();
  ownerSays(t, 'merge', reply(...shownBlock(restored)));
  assert.equal(approvalGap({ ...crossQ, ...liveOf(full) }), 'none', 'the PR holds the text: no shortened row');
  assert.equal(approvalGap({ ...crossQ, ...liveOf(full, new Set(['R1-B1'])) }), 'none', 'one item held without text is not enough for two shortened rows');
  assert.equal(approvalGap({ ...crossQ, ...liveOf(full, HELD) }), 'ok');
});
// Catches (cp #1556 R1-B4): a valid empty arbiter reason ends the row with `why: `, which the hook trims; the whole block then lost its candidates and the owner's click was refused on the other checkout.
test('approvalGap: a ruling with an empty reason is approved across checkouts, both ways (#1556)', (t) => {
  const full = rulingState({ hash: 'h'.repeat(40), items: [claudeItem(), arbiterItem({ final: { decision: 'REJECT', by: 'arbiter', needsHuman: false, reason: '' } })] });
  const restored = restoredOf(full);
  assert.match(shownBlock(full)[2], /why:\s*$/);
  ownerSays(t, 'merge', reply(...shownBlock(full)));
  assert.equal(approvalGap({ ...crossQ, ...liveOf(restored, HELD) }), 'ok', 'full dialog, restored state');
  ownerSays(t, 'merge', reply(...shownBlock(restored)));
  assert.equal(approvalGap({ ...crossQ, ...liveOf(full, HELD) }), 'ok', 'restored dialog, full state');
});
// Catches (cp #1556 R2-B1): a stamped row hashes neither why form, so a reason the PR withholds ("(left out)") shown as empty, or an empty one shown as withheld, was approved by the owner's "merge".
test('approvalGap: a stamped row whose why form is swapped against the PR copy is refused, the genuine form approves (#1556 R2-B1)', (t) => {
  const mk = (reason) => rulingState({ hash: 'h'.repeat(40), items: [claudeItem(), arbiterItem({ final: { decision: 'REJECT', by: 'arbiter', needsHuman: false, reason } })] });
  for (const [name, reason, genuine, swapped] of [['withheld reason', 'a long reason', ' why: (left out)', ' why:'], ['empty reason', '', ' why:', ' why: (left out)']]) {
    const full = mk(reason);
    const restored = restoredOf(full);
    const [header, ...rows] = shownBlock(restored);
    const lastRow = rows[rows.length - 1];
    assert.match(lastRow, new RegExp(`${genuine.replace(/[()]/g, '\\$&')}\\s*$`), `the ${name} row is shown as ${genuine.trim()} in the restored copy`);
    const swap = [header, ...rows.slice(0, -1), lastRow.replace(/ why:( \(left out\))?\s*$/, swapped)];
    for (const live of [liveOf(restored, HELD), liveOf(full, HELD)]) {
      ownerSays(t, 'merge', reply(...swap));
      assert.equal(approvalGap({ ...crossQ, ...live }), 'none', `${name} shown with the other why form`);
    }
    for (const live of [liveOf(restored, HELD), liveOf(full, HELD)]) {
      ownerSays(t, 'merge', reply(...shownBlock(restored)));
      assert.equal(approvalGap({ ...crossQ, ...live }), 'ok', `${name} shown as the PR copy holds it`);
    }
  }
});
// Catches (cp #1556 R3-B1): the 5e2cdd32 hook gave a row shown with an empty why the same `stamped:` candidate as a withheld reason, and saved it under `rulingRows`. A saved record is never recomputed,
// so one minted by that hook would still approve a PR copy that withholds the reason. The field is now `rulingRowCandidates`: a record carrying only the old field fails closed on the row path.
test('approvalGap: a record minted by the earlier hook format (rulingRows, stamped candidate for an empty why) approves no PR copy on the row path (#1556 R3-B1)', (t) => {
  const full = rulingState({ hash: 'h'.repeat(40), items: [claudeItem(), arbiterItem({ final: { decision: 'REJECT', by: 'arbiter', needsHuman: false, reason: 'a long reason' } })] });
  const restored = restoredOf(full);
  const [header, ...rows] = shownBlock(restored);
  const lastRow = rows[rows.length - 1];
  assert.match(lastRow, / why: \(left out\)\s*$/, 'the PR copy withholds the reason');
  const shownEmpty = [header, ...rows.slice(0, -1), lastRow.replace(/ why: \(left out\)\s*$/, ' why:')];
  const record = ownerSays(t, 'merge', reply(...shownEmpty));
  const file = join(ownerGoDir(), `${record.session}.jsonl`);
  const [q] = record.requests;
  const current = q.rulingRowCandidates;
  assert.ok(current[current.length - 1].some((c) => c.startsWith('stamped-empty:')), 'a current-format record tells the empty why from a withheld one');
  // the 5e2cdd32 shape: the old field name, the empty-why row carrying the plain `stamped:` candidate a withheld reason also has
  const { rulingRowCandidates, ...rest } = q;
  const old = { ...rest, rulingRows: current.map((c) => c.map((d) => d.replace(/^stamped-empty:/, 'stamped:'))) };
  writeFileSync(file, `${JSON.stringify({ ...record, requests: [old] })}\n`);
  for (const live of [liveOf(restored, HELD), liveOf(full, HELD)]) assert.equal(approvalGap({ ...crossQ, ...live }), 'none', 'an old-format record never matches on the row path');
});
// Catches (cp #1556 R1-B3): the row path checked the header only for shape, so right rows under a header with wrong digits (a block whose digest never matched) were approved. The digits are now the row digest's
// (the same in a full state and its restored copy) and the row path binds them.
test('approvalGap: right rows under a header with other digits approve nothing, on the same checkout and across checkouts (#1556 R1-B3)', (t) => {
  const { full, restored } = crossWorld();
  assert.equal(shownBlock(full)[0], shownBlock(restored)[0], 'the header is the same in both kinds of checkout');
  for (const [name, dialog] of [['restored', restored], ['full', full]]) {
    const other = dialog === full ? restored : full;
    const [header, ...rows] = shownBlock(dialog);
    const wrong = header.replace(/[0-9a-f]{12}$/, (d) => (d === '0'.repeat(12) ? '1' : '0').repeat(12));
    ownerSays(t, 'merge', reply(wrong, ...rows));
    assert.equal(approvalGap({ ...crossQ, ...liveOf(dialog, HELD) }), 'none', `altered header, same checkout (${name})`);
    assert.equal(approvalGap({ ...crossQ, ...liveOf(other, HELD) }), 'none', `altered header, across checkouts (${name} dialog)`);
  }
  // (records accumulate in the log, so the genuine replies come after every refusal above)
  for (const [name, dialog] of [['restored', restored], ['full', full]]) {
    ownerSays(t, 'merge', reply(...shownBlock(dialog)));
    assert.equal(approvalGap({ ...crossQ, ...liveOf(dialog === full ? restored : full, HELD) }), 'ok', `the genuine header still approves across checkouts (${name} dialog)`);
  }
});
test('approvalGap: a click on a block shown from the full state approves the restored copy (#1556)', (t) => {
  const { full, restored } = crossWorld();
  ownerSays(t, 'merge', reply(...shownBlock(full)));
  assert.equal(approvalGap({ ...crossQ, ...liveOf(full) }), 'ok');
  assert.equal(approvalGap({ ...crossQ, ...liveOf(restored) }), 'ok', 'full dialog, restored state');
});
test('approvalGap: a changed id, decision, title, stamp, a missing or an extra row is still refused across checkouts (#1556)', (t) => {
  const { full, restored } = crossWorld();
  const [header, ...rows] = shownBlock(restored);
  const cells = (row) => row.split(' · ');
  const edit = (row, i, value) => cells(row).map((c, j) => (j === i ? value : c)).join(' · ');
  const variants = {
    id: [header, edit(rows[0], 0, 'R9-B9'), rows[1]],
    decision: [header, edit(rows[0], 1, 'FOLLOW-UP'), rows[1]],
    title: [header, edit(rows[0], 6, '"Another title"'), rows[1]],
    stamp: [header, edit(rows[0], 5, `text ${'e'.repeat(64)}`), rows[1]],
    missing: [header, rows[0]],
    extra: [header, ...rows, edit(rows[1], 0, 'R2-B9')],
  };
  for (const [what, block] of Object.entries(variants)) {
    ownerSays(t, 'merge', reply(...block));
    assert.equal(approvalGap({ ...crossQ, ...liveOf(full) }), 'none', `${what} against the full state`);
    assert.equal(approvalGap({ ...crossQ, ...liveOf(restored) }), 'none', `${what} against the restored copy`);
  }
  // a record with no candidate list (an older record), and a live side without row digests, never match on the rows
  assert.equal(approvalGap({ ...crossQ, rulings: liveOf(full).rulings }), 'none', 'no record of this block at all');
  ownerSays(t, 'merge', reply(...shownBlock(restored)));
  assert.equal(approvalGap({ ...crossQ, rulings: liveOf(full).rulings }), 'none', 'an absent live row list fails closed');
  assert.equal(approvalGap({ ...crossQ, rulings: liveOf(full).rulings, rulingRows: [] }), 'none');
});

test('approvalGap: a record with no rulings field approves a PR without rulings and refuses one with them', (t) => {
  const q = { repo: REPO, pr: 58, head: HEAD, items: ITEMS, areas: [], hold: undefined };
  ownerSays(t, 'merge', `Two items.\n${HEADLINE}\n${READY}`);
  assert.equal(approvalGap({ ...q, rulings: 'none' }), 'ok');
  assert.equal(approvalGap({ ...q, rulings: rulingsBlockDigest(BLOCK) }), 'none');
  assert.equal(approvalGap({ ...q, rulings: null }), 'ok');
});

// ---- the world: a PR whose review ended, run through the real CLI ---------------------------------------------------------------------

const goYml = () => `${ymlFor().replace('{pr} {sha}', '{pr} --match-head-commit {sha}')}owner_approval: chat\n`;
const unique = (repo) => { bump(repo); repo.write('.salt', randomUUID()); };
function world({ items = [claudeItem()], yml = goYml(), baseFiles = {} } = {}) {
  const s = scenario({ yml, report: null, state: null, change: unique, baseFiles });
  // (re)writes the local state and what the PR holds, consistently: the triage comment with it and the marker for it
  s.set = (next, { marker = {}, state = rulingState({ hash: s.hash, items: next }) } = {}) => {
    s.items = next;
    s.state = state;
    saveState(s.repo.dir, state);
    s.fake = createFakeGh(ghEntries({ prHead: s.head, baseOid: s.baseTip, prFiles: s.prFiles, mergeStateStatus: 'CLEAN', comments: publishedComments(state, { hash: s.hash, head: s.head, base: s.baseTip, marker }) }));
  };
  s.set(items);
  s.go = (env = {}) => cli(['merge', '--pr', String(PR), '--owner-go'], { dir: s.repo.dir, fake: s.fake, env: { ...s.env, ...env } });
  s.dry = () => cli(['merge', '--pr', String(PR), '--dry-run', '--owner-go'], { dir: s.repo.dir, fake: s.fake, env: s.env });
  s.writes = () => s.fake.lines().filter((l) => /-X (POST|DELETE|PUT|PATCH)|^pr edit|--disable-auto/.test(l));
  return s;
}
const entriesFor = (text) => [{ type: 'user', message: { content: 'ship it' }, promptId: `pid-${randomUUID()}`, ...OWNER_ENTRY }, { type: 'assistant', message: { content: [{ type: 'text', text }] } }];
// The reply the owner answers, exactly as the dry run prints it (nothing retyped), through the REAL hook.
const approveViaHook = (t, s) => {
  const d = s.dry();
  assertExit(d, 0, `${d.stderr}${d.stdout}`);
  const step = d.json.ownerStep;
  const text = ['Here is the request.', step.rulings, step.areas, step.hold, step.line, step.ready ?? `🔀 Ready to merge #${PR} — say "merge"`].filter(Boolean).join('\n');
  const h = runHook(t, { entries: entriesFor(text), prompt: 'merge' });
  assert.equal(h.status, 0);
  return { step, record: h.record };
};
const refusedGo = (r, s, pattern, error = 'owner-go') => {
  assertExit(r, 1);
  assert.equal(r.json.error, error, r.stdout);
  assert.match(JSON.stringify(r.json), pattern);
  assert.deepEqual(s.mergeCalls(), [], 'no merge command may run');
};

test('END TO END: the dry run prints the block, the real hook records it, `P merge --owner-go` merges; an ordinary PR prints no block', (t) => {
  const s = world({ items: [claudeItem(), arbiterItem()] });
  const { step, record } = approveViaHook(t, s);
  assert.equal(step.kind, 'say-merge');
  assert.equal(step.rulingCount, 2);
  assert.match(step.rulings, /^Rulings [0-9a-f]{12}\nR1-B1 · REJECT · BLOCKING · security · by claude · content [0-9a-f]{12} · "Missing check" · why: .+\nR1-B2 · REJECT · BLOCKING · security · by arbiter · /);
  assert.equal(record.requests[0].rulings, rulingsBlockDigest(step.rulings), 'the hook bound the block the dry run printed');
  const r = s.go();
  assertExit(r, 0, `${r.stderr}${r.stdout}`);
  assert.equal(r.json.merged, true);
  assert.deepEqual(s.mergeCalls(), [`${PR} --match-head-commit ${s.head}`]);
  // no dismissals: no block in the output, and a record with no block merges
  const plain = world({ items: [] });
  const d = plain.dry();
  assert.equal('rulings' in d.json.ownerStep, false);
  assert.equal('rulingCount' in d.json.ownerStep, false);
  ownerSays(t, 'merge', mergeRequest(PR, plain.head, 'none'));
  assertExit(plain.go(), 0);
});

test('a ruling added, removed or changed, a why or title edited, or finding text changed after the owner said "merge" is refused', (t) => {
  const cases = {
    added: (items) => [...items, arbiterItem({ id: 'R1-B3', fingerprint: 'fp-3' })],
    removed: (items) => items.slice(0, 1),
    'decision changed': (items) => [items[0], arbiterItem({ final: { decision: 'FOLLOW-UP', by: 'arbiter', needsHuman: false, reason: 'the arbiter found it unreachable' }, followupIssue: 5 })],
    'why edited': (items) => [items[0], arbiterItem({ final: { decision: 'REJECT', by: 'arbiter', needsHuman: false, reason: 'another reason entirely' } })],
    'title edited': (items) => [items[0], arbiterItem({ title: 'A different title' })],
    'finding text changed': (items) => [items[0], arbiterItem({ detail: 'the finding now says something else' })],
    'who decided changed': (items) => [items[0], arbiterItem({ final: { decision: 'REJECT', by: 'test', needsHuman: false, reason: 'the arbiter found it unreachable' } })],
  };
  for (const [name, change] of Object.entries(cases)) {
    const s = world({ items: [claudeItem(), arbiterItem()] });
    approveViaHook(t, s);
    s.set(change(s.items)); // same head; state and published copy kept consistent: only the rulings moved
    refusedGo(s.go(), s, /ulings/, 'owner-go');
    assert.deepEqual(s.writes(), [], name);
  }
});

test('a record with no rulings field refuses a PR with rulings and approves one without', (t) => {
  const s = world({ items: [claudeItem()] });
  ownerSays(t, 'merge', mergeRequest(PR, s.head, 'none')); // the shape before this change: no block
  const r = s.go();
  refusedGo(r, s, /Rulings [0-9a-f]{12}/);
  assert.match(r.json.reason, /R1-B1 · REJECT · BLOCKING/, 'the refusal prints the block to show');
  s.set([]);
  assertExit(s.go(), 0);
});

// ---- the review-complete check (E5) -----------------------------------------------------------------------------------------------------

const gh = (comments) => ({ viewer: () => 'me', listComments: () => comments });
async function checkWorld({ items = [], marker = {}, local = 'state', state, yml = goYml(), later = null, baseFiles = {} } = {}) {
  const s = scenario({ yml, report: null, state: null, change: unique, baseFiles });
  const { config } = await loadConfig(s.repo.dir);
  const st = state ?? rulingState({ hash: s.hash, items, rounds: later ? later(s.hash) : [] });
  if (local === 'state') saveState(s.repo.dir, st);
  s.config = config;
  s.st = st;
  s.published = (over = {}) => publishedComments(over.state ?? st, { hash: s.hash, head: s.head, base: s.baseTip, marker, ...over });
  s.check = (g = gh(s.published()), extra = {}) => reviewCompletionCheck({ root: s.repo.dir, config, pr: PR, gh: g, sleep: async () => {}, env: {}, ...extra });
  return s;
}
const refusal = (r, pattern) => {
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.name, 'review-complete');
  assert.match(r.detail, pattern);
  return r;
};

// Failure caught: the owner-go path (which re-runs the review-complete check) accepts an Opus round no Fable whole-PR round precedes.
test('review-complete (owner-go site): a proven Opus round with no earlier Fable whole-PR round is refused', async () => {
  const w = await checkWorld();
  Object.assign(w.st.rounds[0], { fableRequired: true, arbiter: { proofOk: true, reviewer: 'opus', scope: 'round' }, modelProof: { models: { 'claude-opus-5-5': 1 } } });
  saveState(w.repo.dir, w.st);
  refusal(await w.check(), /Opus review before any Fable whole-PR review/);
});

// #1458: a fresh checkout restores the REDACTED copy of the review (the outbound scan refused the findings' text). Its rows are stand-ins, so only the row digest review-complete records beside
// rulingsDigest can show the marker covers it. Catches: the owner's merge refused on such a checkout although nothing changed; and, the other way, a full state passing on the new field.
// `plain`: as a pipeline from before fingerprints published it (`(left out)` with nothing about the text, #1459).
const restoredOf = (full, { plain = false } = {}) => {
  const redacted = full.rounds.map((r) => redactRound(r));
  const rounds = plain ? JSON.parse(JSON.stringify(redacted).replace(/\(left out #[a-p]{16}\)/g, '(left out)')) : redacted;
  return { ...full, redacted: true, fullHash: reviewContentHash(full), redactedHash: sha256(canonicalJson(rounds)), rounds };
};
const covers = (w, over = {}) => w.published({ state: over.state ?? w.st, marker: { digest: rulingsDigest(w.st), rowDigest: rulingsRowDigest(w.st), ...over.marker } });
test('review-complete: a full state passes on rulingsDigest, with or without the row digest in the marker; the row digest never lets a mismatching full state pass', async () => {
  const w = await checkWorld({ items: [claudeItem()] });
  const ok = await w.check(gh(covers(w, { marker: { rowDigest: 'none' } })));
  assert.equal(ok.ok, true, ok.detail);
  assert.equal((await w.check(gh(covers(w)))).ok, true, 'a marker that carries both');
  refusal(await w.check(gh(covers(w, { marker: { digest: 'f'.repeat(64) } }))), /does not carry the current rulings/);
});

// Catches (cp #1556 R1-B1): the scan listing a shortened row as acceptable for a ruling the PR publishes in full, which lets a reply hide the title and reason the PR shows.
test('review-complete: the live rows allow a shortened row only for items the PR holds without text', async () => {
  const w = await checkWorld({ items: [claudeItem()] });
  const inFull = await w.check(gh(covers(w)));
  assert.equal(inFull.ok, true, inFull.detail);
  assert.deepEqual(inFull.rulings.rowDigests, rulingsRowDigests(w.st), 'published in full: the plain digests');
  const gone = await w.check(gh(covers(w, { state: restoredOf(w.st), marker: { stateHash: reviewContentHash(w.st) } })));
  assert.equal(gone.ok, true, gone.detail);
  assert.deepEqual(gone.rulings.rowDigests, rulingsRowDigests(w.st, new Set(['R1-B1'])), 'published without text: the shortened row is allowed too');
});
test('review-complete: a restored redacted copy passes on the row digest of a new marker, and is refused as before by a marker without it or with another one', async () => {
  const w = await checkWorld({ items: [claudeItem()] });
  const restored = restoredOf(w.st);
  saveState(w.repo.dir, restored);
  const ok = await w.check(gh(covers(w, { state: restored })));
  assert.equal(ok.ok, true, ok.detail);
  refusal(await w.check(gh(covers(w, { state: restored, marker: { rowDigest: 'none' } }))), /does not carry the current rulings/);
  refusal(await w.check(gh(covers(w, { state: restored, marker: { rowDigest: 'e'.repeat(64) } }))), /does not carry the current rulings/);
});

// Catches: a checkout that shortens a dismissed item by hand (stand-ins, claimed fullHash) against a PR that holds it in full passing with a Rulings block that shows "(left out)" for text the PR holds,
// whether the marker is the original one (row digest) or one re-issued from the shortened copy (review-complete then finds the copy "unchanged").
test('review-complete: a local copy shortened against a state the PR holds in full is refused, on the row digest and on a re-issued marker alike', async () => {
  const w = await checkWorld({ items: [claudeItem()] });
  const shortened = restoredOf(w.st);
  saveState(w.repo.dir, shortened);
  const bound = { stateHash: reviewContentHash(shortened) };
  refusal(await w.check(gh(w.published({ state: w.st, marker: { digest: rulingsDigest(w.st), rowDigest: rulingsRowDigest(w.st), ...bound } }))), /holds a different text or stamp than the PR for R1-B1/);
  refusal(await w.check(gh(w.published({ state: w.st, marker: { digest: rulingsDigest(shortened), rowDigest: rulingsRowDigest(shortened), ...bound } }))), /holds a different text or stamp than the PR for R1-B1/);
});

test('review-complete: a restored copy whose stamp differs from the one the PR holds is refused', async () => {
  const w = await checkWorld({ items: [claudeItem()] });
  const restored = restoredOf(w.st);
  const other = structuredClone(restored);
  other.rounds[0].items[0].rulingText = 'e'.repeat(64);
  other.redactedHash = sha256(canonicalJson(other.rounds));
  saveState(w.repo.dir, other);
  refusal(await w.check(gh(covers(w, { state: restored, marker: { stateHash: reviewContentHash(other) } }))), /holds a different text or stamp than the PR for R1-B1/);
});

// Catches: `file` is a free-text key, so a copy that keeps the file path but replaces the title and reason projects like the published item, and a re-issued marker then shows rows the PR does not hold.
test('review-complete: a local item that keeps its file path but has another title and reason than the PR holds is refused', async () => {
  const w = await checkWorld({ items: [claudeItem()] });
  const edited = structuredClone(w.st);
  Object.assign(edited.rounds[0].items[0], { title: '(left out)' });
  edited.rounds[0].items[0].final.reason = '(left out)';
  Object.assign(edited, { redacted: true, fullHash: reviewContentHash(w.st), redactedHash: sha256(canonicalJson(edited.rounds)) });
  saveState(w.repo.dir, edited);
  assert.notEqual(edited.rounds[0].items[0].file, '(left out)', 'the file path is kept');
  refusal(await w.check(gh(w.published({ state: w.st, marker: { digest: rulingsDigest(edited), rowDigest: rulingsRowDigest(edited), stateHash: reviewContentHash(edited) } }))), /differs from the one published on the PR/);
});

// Catches: a restored stamped copy whose stand-in title was rewritten (redactedHash recomputed, fullHash kept) passing with a re-issued marker that shows the rewritten rows; the genuine full-text checkout must still pass.
test('review-complete: a local item with text that does not hash to the stamp the PR holds is refused; the genuine full checkout passes', async () => {
  const w = await checkWorld({ items: [claudeItem()] });
  // With a fingerprint the two reviews already differ; a plain stand-in says nothing about the text, so there the stamp is what refuses it.
  for (const [plain, reason] of [[false, /differs from the one published on the PR/], [true, /holds a different text or stamp than the PR for R1-B1/]]) {
    const restored = restoredOf(w.st, { plain });
    const rewritten = structuredClone(restored);
    rewritten.rounds[0].items[0].title = 'a rewritten title';
    rewritten.redactedHash = sha256(canonicalJson(rewritten.rounds));
    saveState(w.repo.dir, rewritten);
    refusal(await w.check(gh(covers(w, { state: restored, marker: { digest: rulingsDigest(rewritten), rowDigest: rulingsRowDigest(rewritten), stateHash: reviewContentHash(rewritten) } }))), reason);
    saveState(w.repo.dir, w.st);
    const ok = await w.check(gh(covers(w, { state: restored })));
    assert.equal(ok.ok, true, ok.detail);
  }
});

// Catches: a copy published before stamps existed (stand-ins, no stamp) whose stand-in title was rewritten locally (redactedHash recomputed, fullHash kept) passing with a re-issued marker; the genuine full checkout passes.
test('review-complete: a local item with text against an unstamped redacted copy passes only when the local rounds are the full state it was made from', async () => {
  const w = await checkWorld({ items: [claudeItem()] });
  const legacy = restoredOf(w.st, { plain: true });
  delete legacy.rounds[0].items[0].rulingText;
  legacy.redactedHash = sha256(canonicalJson(legacy.rounds));
  const rewritten = structuredClone(legacy);
  rewritten.rounds[0].items[0].title = 'a rewritten title';
  rewritten.redactedHash = sha256(canonicalJson(rewritten.rounds));
  saveState(w.repo.dir, rewritten);
  refusal(await w.check(gh(covers(w, { state: legacy, marker: { digest: rulingsDigest(rewritten), rowDigest: rulingsRowDigest(rewritten), stateHash: reviewContentHash(rewritten) } }))), /holds a different text or stamp than the PR for R1-B1/);
  saveState(w.repo.dir, w.st);
  const ok = await w.check(gh(covers(w, { state: legacy })));
  assert.equal(ok.ok, true, ok.detail);
});

test('review-complete: no history and no local state (or the state of another PR) passes with no rulings; local state with no history refuses', async () => {
  const none = await checkWorld({ local: 'none' });
  const r = await none.check(gh([]));
  assert.equal(r.ok, true, r.detail);
  assert.deepEqual(r.rulings, { block: '', digest: 'none', blockDigest: 'none', count: 0 });
  const other = await checkWorld({ state: rulingState({ hash: 'a'.repeat(64), pr: 99 }) });
  assert.equal((await other.check(gh([]))).ok, true);
  const orphan = await checkWorld();
  refusal(await orphan.check(gh([])), /review-complete --pr 12/);
  // someone else's triage comment is no history of ours
  const theirs = await checkWorld({ local: 'none' });
  assert.equal((await theirs.check(gh([comment(1, triageComment(rulingState({ hash: 'a'.repeat(64) })), { login: 'stranger' })]))).ok, true);
});

test('review-complete: history but no local state (a fresh worktree), an undecodable triage comment, an edited or malformed marker all refuse with their remedy', async () => {
  const fresh = await checkWorld({ local: 'none' });
  refusal(await fresh.check(), /state show --pr 12/);
  const w = await checkWorld();
  refusal(await w.check(gh([comment(1, `${MARKERS.triage}\nnot a state`)])), /no readable review state/);
  const published = w.published();
  refusal(await w.check(gh([published[0], { ...published[1], updated_at: '2026-11-05T12:00:00Z' }])), /edited/);
  refusal(await w.check(gh([published[0], comment(2, '<!-- claude-pipeline:review-complete v1 -->\nno record', { at: '2026-11-05T10:05:00Z' })])), /valid review record/);
  refusal(await w.check(gh([published[0]])), /review-complete --pr 12/);
});

test('review-complete: a complete review passes (block fields returned); a main-only update (head moved, hash same) passes; a marker for other content refuses; a baseOnly round after a clean one passes', async () => {
  const w = await checkWorld({ items: [claudeItem()] });
  const ok = await w.check();
  assert.equal(ok.ok, true, ok.detail);
  assert.equal(ok.rulings.count, 1);
  assert.equal(ok.rulings.blockDigest, rulingsBlockDigest(rulingsBlock(w.st)));
  assert.equal((await w.check(gh(w.published({ marker: { head: 'e'.repeat(40) } })))).ok, true, 'marker.head is not compared');
  refusal(await w.check(gh(w.published({ hash: 'b'.repeat(64) }))), /other content/);
  const based = await checkWorld({ later: (hash) => [{ n: 2, fromHead: 'b', toHead: 'c', contentHashAtToHead: hash, items: [], baseOnly: true }] });
  assert.equal(based.st.rounds.length, 2);
  const r = await based.check();
  assert.equal(r.ok, true, r.detail);
});

test('review-complete: a legacy marker (no rulingsDigest) passes with no rulings and is refused with an arbiter dismissal until review-complete writes the digest', async () => {
  const none = await checkWorld({ items: [] });
  assert.equal((await none.check()).ok, true);
  const arb = await checkWorld({ items: [arbiterItem()] });
  const legacy = arb.published();
  legacy[1] = comment(2, markerBody({ contentHash: arb.hash, head: arb.head, base: arb.baseTip, digest: 'none', stateHash: reviewContentHash(arb.st) }), { at: '2026-11-05T10:05:00Z' });
  refusal(await arb.check(gh(legacy)), /rulings.*review-complete --pr 12/);
  assert.equal((await arb.check(gh(arb.published()))).ok, true, 'cured by the marker review-complete writes');
});

test('review-complete: the local state must equal the published one (a late local change refuses), with one bounded re-read for list lag', async () => {
  const w = await checkWorld({ items: [claudeItem()] });
  const later = rulingState({ hash: w.hash, items: [claudeItem({ final: { ...claudeItem().final, reason: 'edited later' } })] });
  refusal(await w.check(gh(w.published({ state: later }))), /differs from the one published.*review-complete --pr 12/);
  const full = w.published();
  let calls = 0;
  let slept = 0;
  const lagging = { viewer: () => 'me', listComments: () => { calls += 1; return calls === 1 ? [full[0]] : full; } };
  const r = await w.check(lagging, { sleep: async () => { slept += 1; } });
  assert.equal(r.ok, true, r.detail);
  assert.equal(slept, 1);
  assert.equal(calls, 2, 'exactly one re-read');
  let always = 0;
  refusal(await w.check({ viewer: () => 'me', listComments: () => { always += 1; return [full[0]]; } }), /review-complete --pr 12/);
  assert.equal(always, 2, 'never more than one re-read');
});

test('review-complete (R5-B1): the marker is bound to the state it was issued for: a state republished after it refuses, as does a marker with no state hash or another round count', async () => {
  const w = await checkWorld({ items: [claudeItem()] });
  const ok = await w.check();
  assert.equal(ok.ok, true, ok.detail);
  // a state republished after the marker (comment --kind triage): local and published agree, but the marker was issued for the old one
  const later = rulingState({ hash: w.hash, items: [claudeItem({ final: { ...claudeItem().final, reason: 'republished after the marker' } })] });
  saveState(w.repo.dir, later);
  const marker = { stateHash: reviewContentHash(w.st) };
  refusal(await w.check(gh(w.published({ state: later, marker }))), /issued for another review state.*review-complete --pr 12/);
  assert.equal((await w.check(gh(w.published({ state: later })))).ok, true, 'a marker issued for that very state passes');
  // a marker from before the field cannot prove it
  refusal(await w.check(gh(w.published({ state: later, marker: { stateHash: 'none' } }))), /no review-state hash.*review-complete --pr 12/);
  // the round count is bound too
  refusal(await w.check(gh(w.published({ state: later, marker: { rounds: 2 } }))), /2 round\(s\).*review-complete --pr 12/);
});

test('review-complete: an unimplemented ACCEPT, a forced ACCEPT not implemented and a Claude FOLLOW-UP without an issue refuse; the issue cures the last', async () => {
  const accept = claudeItem({ id: 'R1-B1', final: { decision: 'ACCEPT', by: 'judge', needsHuman: false, reason: 'real' } });
  const forced = claudeItem({ id: 'R1-B2', fingerprint: 'fp-f', final: { decision: 'ACCEPT', by: 'claude', forcedBy: 'second-review', needsHuman: false, reason: 'codex says accept', claude: { ruledAt: 'x', cause: 'low-confidence', critical: true, overruled: null } } });
  for (const it of [accept, forced]) {
    const w = await checkWorld({ items: [it] });
    refusal(await w.check(), /findings are unresolved/);
  }
  const followup = (issue) => claudeItem({ final: { decision: 'FOLLOW-UP', by: 'claude', needsHuman: false, reason: 'tracked', claude: { ruledAt: 'x', cause: 'low-confidence', critical: false, overruled: null } }, followupIssue: issue });
  refusal(await (await checkWorld({ items: [followup(null)] })).check(), /without a filed issue: R1-B1/);
  assert.equal((await (await checkWorld({ items: [followup(5)] })).check()).ok, true);
});

test('review-complete: corrupt local state fails the check (no throw); evaluateOwnerGo reports it and returns the block fields', async () => {
  const w = await checkWorld();
  writeFileSync(join(w.repo.dir, '.review', 'state.json'), '{ not json');
  refusal(await w.check(), /unreadable/);
  const g = { ...gh([]), prView: () => ({}), repo: () => ({ slug: 'acme/widgets', host: 'github.com' }), checks: () => [], pullFiles: () => [] };
  const live = await evaluateOwnerGo({ root: w.repo.dir, config: w.config, pr: PR, gh: g, env: {} });
  assert.ok(live.failed.includes('review-complete'));
  assert.equal(live.rulingsDigest, 'none');
  assert.equal(live.rulingCount, 0);
  assert.equal(live.rulings, '');
});

test('review-complete: evaluateOwnerGo measures from GitHub\'s base, so a stale local base after update-branch + pull does not refuse', async () => {
  const w = await checkWorld({ items: [claudeItem()] });
  const published = w.published();
  const stale = w.baseTip;
  w.repo.git(['checkout', 'main']);
  w.repo.write('src/other.js', 'export const other = 1;\n');
  const tip = w.repo.commit('main moved');
  w.repo.git(['checkout', 'agent/feature']);
  w.repo.git(['merge', '--no-ff', '--no-edit', 'main']);
  w.repo.git(['update-ref', 'refs/heads/main', stale]); // the cached base the PR's own pull leaves behind
  const g = { ...gh(published), prView: () => ({ baseRefOid: tip, baseRefName: 'main' }), repo: () => ({ slug: 'acme/widgets', host: 'github.com' }), checks: () => [], pullFiles: () => [] };
  const live = await evaluateOwnerGo({ root: w.repo.dir, config: w.config, pr: PR, gh: g, sleep: async () => {}, env: {} });
  const completion = live.checks.find((c) => c.name === 'review-complete');
  assert.equal(completion.ok, true, completion.detail);
  assert.equal(live.rulingCount, 1);
  // The same check measured from the stale base sees main's commit as part of the PR: this is what the base from GitHub avoids.
  refusal(await w.check(gh(published)), /no clean review round/);
});

test('review-complete: the docs-only exemption keeps a PR whose only newer commit adds lines to a listed document', async () => {
  // The exemption takes only strict ledger rows (the row's migration must exist at the reviewed head): the listed document is a ledger.
  const yml = `${goYml()}review:\n  docs_exempt_paths: ["docs/ledger.md"]\n`;
  const ledger = '# Ledger\n\n| Num | Name | Date | PR | Note |\n|---|---|---|---|---|\n| 0001 | `m1` | 2026-11-05 | #101 | |\n';
  const baseFiles = { 'docs/ledger.md': ledger, 'supabase/migrations/0001_m1.sql': 'select 1;\n', 'supabase/migrations/0002_m2.sql': 'select 1;\n' };
  const e = await checkWorld({ yml, items: [], local: 'none', baseFiles });
  const st = addRound(emptyState({ repo: 'acme/widgets', pr: PR, branch: 'agent/feature', risk: 'low', maxRounds: 2 }), { n: 1, fromHead: e.baseTip, toHead: e.head, contentHashAtToHead: e.hash, items: [] });
  st.currentContentHash = e.hash;
  e.repo.write('docs/ledger.md', `${ledger}| 0002 | \`m2\` | 2026-11-05 | #102 | |\n`);
  e.repo.commit('docs');
  const hash2 = localContentHash(e.repo.dir, e.config);
  assert.notEqual(hash2, e.hash);
  saveState(e.repo.dir, st);
  const r = await e.check(gh(publishedComments(st, { hash: hash2, head: e.head, base: e.baseTip })));
  assert.equal(r.ok, true, r.detail);
});

// ---- the gated route (E3) ---------------------------------------------------------------------------------------------------------------

async function reviewOf(items) {
  const s = scenario({ report: null, state: null, change: unique });
  const { config } = await loadConfig(s.repo.dir);
  saveState(s.repo.dir, rulingState({ hash: s.hash, items }));
  return reviewCheck({ root: s.repo.dir, config, pr: PR, repo: 'acme/widgets', diff: () => ({ ok: true, files: ['src/app.js'] }), hash: s.hash, ownerGo: {} });
}

test('gated route: a Claude dismissal is an owner item (ownerMerge, review-ruling line); arbiter dismissals add nothing; a changed ruling changes the item', async () => {
  const claude = await reviewOf([claudeItem()]);
  assert.equal(claude.ok, true, claude.detail);
  assert.equal(claude.ownerMerge, 1);
  assert.match(claude.ownerItems[0], /^review-ruling R1-B1 [0-9a-f]{12}$/);
  assert.match(claude.detail, /Claude-made dismissal/);
  const arbiter = await reviewOf([arbiterItem()]);
  assert.equal(arbiter.ok, true, arbiter.detail);
  assert.equal(arbiter.ownerMerge, undefined);
  assert.equal(arbiter.ownerItems, undefined);
  const changed = await reviewOf([claudeItem({ final: { ...claudeItem().final, reason: 'a different reason' } })]);
  assert.notEqual(changed.ownerItems[0], claude.ownerItems[0]);
  const row = rulingsBlock(rulingState({ hash: 'h', items: [claudeItem()] })).split('\n')[1];
  assert.equal(claude.ownerItems[0].split(' ')[2], createHash('sha256').update(row).digest('hex').slice(0, 12));
  const noIssue = await reviewOf([claudeItem({ final: { decision: 'FOLLOW-UP', by: 'claude', needsHuman: false, reason: 'later', claude: { ruledAt: 'x', cause: 'low-confidence', critical: true, overruled: null } } })]);
  assert.equal(noIssue.ok, false);
  assert.match(noIssue.detail, /without a filed issue/);
});

// F3 (#559 A2). Failure caught: a BLOCKING security finding the arbiter waived as "same as the merge base" (no human, no Claude) rides along on the owner's merge unseen, because only
// Claude-made dismissals counted as owner items at the gated route.
test('gated route: an arbiter dismissal marked sameOnBase (a waived BLOCKING security FOLLOW-UP, or a plain REJECT) is an owner item with its own review-ruling line; an unmarked one adds nothing; a changed ruling changes the item', async () => {
  const waived = arbiterItem({ id: 'R1-B3', fingerprint: 'fp-3', bucket: 'BLOCKING', category: 'security', title: 'Unchecked path', followupIssue: 'https://github.com/acme/widgets/issues/9',
    final: { decision: 'FOLLOW-UP', by: 'arbiter', needsHuman: false, reason: 'same code on the base', sameOnBase: 'src/**' } });
  const got = await reviewOf([waived]);
  assert.equal(got.ok, true, got.detail);
  assert.equal(got.ownerMerge, 1);
  assert.match(got.ownerItems[0], /^review-ruling R1-B3 [0-9a-f]{12}$/);
  assert.match(got.detail, /1 same-as-merge-base ruling\(s\).*owner-merge: R1-B3/);
  const row = rulingsBlock(rulingState({ hash: 'h', items: [waived] })).split('\n')[1];
  assert.equal(got.ownerItems[0].split(' ')[2], createHash('sha256').update(row).digest('hex').slice(0, 12), 'bound to the Rulings row');
  const both = await reviewOf([claudeItem(), waived]);
  assert.equal(both.ownerMerge, 2);
  assert.deepEqual(both.ownerItems.map((l) => l.split(' ')[1]), ['R1-B1', 'R1-B3']);
  const unmarked = await reviewOf([arbiterItem({ id: 'R1-B3', fingerprint: 'fp-3', final: { decision: 'FOLLOW-UP', by: 'arbiter', needsHuman: false, reason: 'same code on the base' }, followupIssue: 'https://github.com/acme/widgets/issues/9' })]);
  assert.equal(unmarked.ownerMerge, undefined);
  const changed = await reviewOf([{ ...waived, final: { ...waived.final, reason: 'another reason' } }]);
  assert.notEqual(changed.ownerItems[0], got.ownerItems[0], 'a changed reason is a changed row');
  const moved = await reviewOf([{ ...waived, final: { ...waived.final, decision: 'REJECT' } }]);
  assert.notEqual(moved.ownerItems[0], got.ownerItems[0]);
  const unfiled = await reviewOf([{ ...waived, followupIssue: null }]);
  assert.equal(unfiled.ok, false);
  assert.match(unfiled.detail, /same-on-base follow-up\(s\) without a filed issue: R1-B3/);
});

test('gated route: the final gate counts the Claude dismissal; a changed ruling after the owner said "merge" is refused by the owner-item compare; the record needs no Rulings block', async (t) => {
  const s = scenario({ state: null });
  saveState(s.repo.dir, rulingState({ hash: s.hash, items: [claudeItem()] }));
  const g = s.gate();
  assertExit(g, 0, `${g.stderr}${g.stdout}`);
  const gate = s.gateFile();
  assert.equal(gate.ownerMerge, 1);
  // the owner approves the item set exactly as final-gate printed it; the shown request has NO Rulings block (this route does not bind it)
  ownerSays(t, 'merge', mergeRequest(PR, s.head, gate.ownerItems));
  saveState(s.repo.dir, rulingState({ hash: s.hash, items: [claudeItem({ final: { ...claudeItem().final, reason: 'changed after the owner approved' } })] }));
  const flags = cli(['merge', '--pr', String(PR), '--owner-approved-head', s.head, '--owner-approved-items', gate.ownerItems], { dir: s.repo.dir, fake: s.fake, env: s.env });
  assert.equal(flags.code, 1, flags.stdout);
  assert.match(JSON.stringify(flags.json), /owner items changed since the owner said/);
  assert.deepEqual(s.mergeCalls(), []);
});

// ---- E2: the review lock for the whole merge --------------------------------------------------------------------------------------------

const SLOW = [
  "import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';",
  "mkdirSync('.review', { recursive: true });",
  "appendFileSync('.review/merge-calls.log', `${process.argv.slice(2).join(' ')}\\n`);",
  "writeFileSync('.review/merge-started', '1');",
  'await new Promise((resolve) => setTimeout(resolve, 3500));',
  '',
].join('\n');
const bin = join(dirname(fileURLToPath(import.meta.url)), '..', 'pipeline', 'bin', 'pipeline.mjs');

test('E2: while a merge command runs, a concurrent claude-ruling fails lock-timeout and changes nothing', async (t) => {
  const s = world({ items: [claudeItem()], yml: goYml().replace('scripts/fake-merge.mjs', 'scripts/slow-merge.mjs'), baseFiles: { 'scripts/slow-merge.mjs': SLOW } });
  approveViaHook(t, s);
  const env = { ...process.env, PIPELINE_MERGEABLE_PAUSE_MS: '1', PIPELINE_LOCK_DIR: LOCK_DIR, PIPELINE_MACHINE_ID: 'gate-env-test-machine', ...s.fake.env, ...createFakeCodex().env, ...s.env };
  const child = spawn(process.execPath, [bin, 'merge', '--pr', String(PR), '--owner-go'], { cwd: s.repo.dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const done = new Promise((resolve) => child.on('close', resolve));
  const started = join(s.repo.dir, '.review', 'merge-started');
  for (let i = 0; i < 200 && !existsSync(started); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(existsSync(started), 'the merge command started');
  const before = readFileSync(join(s.repo.dir, '.review', 'state.json'), 'utf8');
  const w = cli(['triage', 'claude-ruling', '--round', '1', '--id', 'R1-B1', '--decision', 'REJECT', '--reason', 'changed my mind', '--pr', String(PR)], { dir: s.repo.dir, fake: s.fake, env: { ...s.env, PIPELINE_LOCK_WAIT_MS: '300' } });
  assertExit(w, 2, `${w.stderr}${w.stdout}`);
  assert.equal(w.json.error, 'lock-timeout');
  assert.equal(readFileSync(join(s.repo.dir, '.review', 'state.json'), 'utf8'), before, 'the state is unchanged');
  await done;
  assert.equal(JSON.parse(out).merged, true, out);
});

test('E2: a writer holding the review lock first makes `P merge --owner-go` refuse cleanly: nothing merged, nothing written; free again afterwards', async (t) => {
  const s = world({ items: [claudeItem()] });
  approveViaHook(t, s);
  let r;
  await withReviewLock(s.repo.dir, PR, { env: { PIPELINE_LOCK_DIR: LOCK_DIR } }, async () => {
    r = s.go({ PIPELINE_LOCK_WAIT_MS: '200' });
  });
  refusedGo(r, s, /review lock/, 'lock-timeout');
  assert.match(r.json.reasons.join(' '), /nothing was changed/);
  assert.deepEqual(s.writes(), []);
  assertExit(s.go(), 0);
});

// ---- a state from a NEWER pipeline (version above SUPPORTED_STATE_VERSION): every reader and gate refuses, none hands the state on ---------------------------------

test('state version SUPPORTED + 1: loadState, the published reader, both history checks, the final gate and `merge --dry-run` each refuse; none returns a state', async () => {
  // failure caught: an install older than the writer reading a version-8 state (a round whose grant came from a click variant it cannot re-verify) as if it were its own, and merging or republishing over it
  const newer = (st) => ({ ...st, version: SUPPORTED_STATE_VERSION + 1 });
  const w = await checkWorld();
  const bad = newer(w.st);
  const theirs = gh([comment(1, triageComment(bad))]);
  assert.equal(decodeFromComment(triageComment(bad)), null, 'a published newer state decodes to nothing');
  const p = readPublished(theirs, PR);
  assert.deepEqual([p.state, p.undecodable], [null, true]);
  assert.throws(() => assertPublishedHistory({ gh: theirs, pr: PR, state: w.st }), (e) => e.output?.error === 'history-unreadable');
  const past = pastRoundHistoryProblem({ local: w.st, published: p, pr: PR });
  assert.deepEqual([past.problem?.error, past.diff], ['history-unreadable', null]);
  // the final gate: a newer PUBLISHED state with a good local one, and a newer LOCAL state
  refusal(await w.check(theirs), /newer pipeline[^]*pipeline update/);
  const dir = w.repo.dir;
  saveState(dir, bad);
  assert.throws(() => loadState(dir), new RegExp(`version ${SUPPORTED_STATE_VERSION + 1}.*supports.*${SUPPORTED_STATE_VERSION}`));
  refusal(await w.check(), /local review state is unreadable/);
  // merge --dry-run: the same newer state on both sides is a blocker, not a mergeable PR
  const s = world({ items: [claudeItem()] });
  s.set(s.items, { state: newer(s.state) });
  const d = s.dry();
  assert.deepEqual([d.code, d.json.wouldMerge], [1, false], d.stdout);
  assert.match(d.json.blockers.map((b) => b.detail).join(' '), new RegExp(`review-complete: the local review state is unreadable.*format version ${SUPPORTED_STATE_VERSION + 1}`));
  assert.deepEqual(s.mergeCalls(), []);
});

// ---- #1936: a merge question too long for Claude Code's dialog names the list in one line; the list itself is in the reply above it -----------------------------------------------------

// 20 dismissed findings: a Rulings block far over what one question can show.
const manyRulings = (first = {}) => rulingState({ hash: 'h'.repeat(40), items: Array.from({ length: 20 }, (_, i) => arbiterItem({ id: `R1-B${i + 1}`, title: `Unchecked input number ${i + 1} in the roster import screen`, ...(i === 0 ? first : {}) })) });
const askedClosing = (state) => [rulingsBlock(state), HEADLINE, READY].join('\n');
// The ask `merge --ask` issues for that state (the real withAsk), and a world whose transcript answers it.
function shortWorld(t, state) {
  const home = mkdtempSync(join(tmpdir(), 'owner-go-short-'));
  const ownerStep = { kind: 'say-merge', line: HEADLINE, rulings: rulingsBlock(state), rulingCount: 20, closing: askedClosing(state) };
  const out = withAsk({ exitCode: 0, output: { ownerStep, blockers: [] } }, { root: tmpdir(), config: { owner_approval: 'chat' }, pr: 58, slug: REPO, ctx: { home, env: { AI_AGENT: 'claude-code_2-1-323_agent' }, managedPaths: [] } }).output;
  assert.ok(out.ask, out.askSkipped);
  const { question } = out.ask.questions[0];
  assert.ok(question.length <= 1900, `the question is ${question.length} characters`);
  assert.equal(out.askShortened, true);
  const w = clickWorld(t, { parts: mergeParts(), answer: 'Merge', issuedAsk: { home, ...out.ask } });
  const { hookLayersSha256 } = readAsk(w.askId, { home }).ask;
  w.answer = () => w.click({ hookCheck: () => ({ ok: true, hookLayersSha256 }) });
  w.live = (s) => w.gap({ head: HEAD, items: ITEMS, ...liveOf(s) });
  return { w, question, closing: ownerStep.closing };
}

test('a shortened merge question: a click approves the list it was built from, and the same click is refused (approvalGap none) once one ruling row changed', async (t) => {
  // failure caught: the owner's click on a question that no longer prints the rows approving whatever the rulings are at merge time (a dismissal added or rewritten after the click), or approving nothing at all
  const state = manyRulings();
  const { w, question, closing } = shortWorld(t, state);
  assert.ok(!question.includes('R1-B1 ·'), 'the rows are not in the question');
  w.reply(`Here is the request.\n\n${closing}`);
  const r = await w.answer();
  assert.equal(r.recorded?.kind, undefined, JSON.stringify(r));
  assert.equal(r.kind, 'merge', JSON.stringify(r));
  assert.equal(w.live(state), 'ok');
  assert.equal(w.live(manyRulings({ title: 'A different finding' })), 'none', 'one changed row');
  assert.equal(w.live(rulingState({ hash: 'h'.repeat(40), items: [] })), 'none', 'a record with a list never approves a PR without rulings');
});

test('the one-line form binds no rulings on the typed path: a typed "merge" after a reply that ends with it approves no PR with rulings', (t) => {
  // failure caught: the owner typing "merge" under a reply that only NAMED the list (no rows on screen) approving the dismissals anyway
  const short = shortRulingsLine(BLOCK);
  const live = { rulings: rulingsBlockDigest(BLOCK), rulingRows: ['a', 'b'], rulingsHead: '0123456789ab' };
  assert.equal(only(reply(short)).rulingsList, undefined);
  ownerSays(t, 'merge', reply(short));
  assert.equal(approvalGap({ repo: REPO, pr: 58, head: HEAD, items: ITEMS, areas: [], hold: undefined, ...live }), 'none');
  // the click path reads it, only as exactly one line: stacked on a block or on another one it binds nothing
  const clicked = (...lines) => presentedRequests(reply(...lines), { shortRulings: true }).requests[0];
  assert.deepEqual([clicked(short).rulingsHead, clicked(short).rulingsCount, clicked(short).rulingsList, clicked(short).rulings], ['0123456789ab', 2, rulingsBlockDigest(BLOCK).slice(0, 12), undefined]);
  for (const stacked of [[H, ROW1, short], [short, short], [short, H, ROW1]]) {
    const q = clicked(...stacked);
    assert.deepEqual([q.rulings, q.rulingsList], [undefined, undefined], stacked.join(' | '));
  }
});

test('a shortened question is approved only when the list was in the reply above the dialog: without it the click is refused rulings-not-shown and consumes nothing, also when only a progress note was recorded there', async (t) => {
  // failure caught: a click approving dismissals the owner was never shown (the short question and a progress note name no finding); or a refusal that burns the ask (the owner could then only type)
  const state = manyRulings();
  const { w, closing } = shortWorld(t, state);
  const spent = () => existsSync(join(asksDir(w.home), `${w.askId}.spent`));
  const refused = async (why) => {
    assert.deepEqual(await w.answer(), { refused: 'rulings-not-shown' }, why);
    assert.equal(spent(), false, why);
    assert.equal(w.records().length, 0, why);
  };
  await refused('the dialog\'s turn cannot be traced to a prompt');
  w.reply('Please answer the dialog.');
  await refused('no list in the reply');
  w.reply(closing.replace('roster import screen', 'another screen'));
  await refused('another list');
  w.reply(closing);
  assert.equal((await w.answer()).kind, 'merge');
  assert.equal(w.live(state), 'ok');
  const note = shortWorld(t, state);
  note.w.reply('', { note: true });
  assert.deepEqual(await note.w.answer(), { refused: 'rulings-not-shown' });
  assert.equal(note.w.records().length, 0);
});

test('a shortened question takes the list from the closing block the reply ENDS with: the live list earlier in a reply that ends with another request is refused', async (t) => {
  // failure caught: the reply shows the live list, then corrects itself with another closing block, and the click still approves the earlier one (not what the owner was last shown); or the reply's last line
  // sets a condition on the merge, which the parser drops, and the click approves unconditionally
  const state = manyRulings();
  const { w, closing } = shortWorld(t, state);
  const endings = {
    'another list': closing.replace('roster import screen', 'another screen'),
    'no rulings': [HEADLINE, READY].join('\n'),
    'another head': closing.replace(HEADLINE, HEADLINE.replace(/head [0-9a-f]+/i, `Head ${'b'.repeat(12)}`)),
    'an added areas line': closing.replace(HEADLINE, `Areas auth\n${HEADLINE}`),
    'a line after the request': `${closing}\nOne more thing.`,
    'a condition on the ready line': closing.replace(READY, READY.replace(/—.*$/, '— only after the dismissed findings above are fixed')),
  };
  for (const [why, ending] of Object.entries(endings)) {
    assert.notEqual(ending, closing, why);
    w.reply(`${closing}\n\nCorrection, the request is:\n\n${ending}`);
    assert.deepEqual(await w.answer(), { refused: 'rulings-not-shown' }, why);
    assert.equal(w.records().length, 0, why);
  }
  w.reply(`${endings['another list']}\n\nCorrection, the request is:\n\n${closing}`);
  assert.equal((await w.answer()).kind, 'merge');
  assert.equal(w.live(state), 'ok');
});
