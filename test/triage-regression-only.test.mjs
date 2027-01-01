// #559 A2, the pure side: `scope: "same-on-base"` on a ruling or a Fable finding (review.regression_only_paths), the marker `final.sameOnBase`, the needsHuman waiver for a
// BLOCKING security FOLLOW-UP (only for a plain modification of a matched file, F4), the deterministic Rulings row + filing gate for EVERY arbiter dismissal on a matched file (F2),
// the inventory label and the owner-item rows (F3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyClaudeRuling, applyRulings, claudeRulingRows, fableFindingItems, reviewEligibilityProblems, roundOutcome, rulingRecommendationRefusal, rulingsBlock, SCOPE_CONTRADICTED_REASON, rulingsDigest, rulingsInventory, sameOnBaseRows, settleSecondReview, validateRulings,
  validateSecondReview,
} from '../pipeline/lib/triage.mjs';
import { requiredStateVersion, STATE_VERSION_SAME_ON_BASE, STATE_VERSION_SAME_ON_BASE_OPEN } from '../pipeline/lib/state.mjs';
import { rulingsBlockDigest } from '../pipeline/hooks/lib/owner-go.mjs';

const GLOBS = ['pipeline/hooks/**', 'docs/**'];
const entry = (path, over = {}) => ({ path, oldPath: path, newPath: path, status: 'M', binary: false, added: [], removed: [], ...over });
const FILES = [entry('pipeline/hooks/a.mjs'), entry('src/outside.mjs'), entry('docs/x.md')];
const REGRESSION = { globs: GLOBS, files: FILES };

let seq = 0;
const item = (over = {}) => {
  seq += 1;
  return {
    id: `R1-B${seq}`, round: 1, bucket: 'BLOCKING', category: 'security', title: `finding ${seq}`, file: 'pipeline/hooks/a.mjs', line: 4,
    detail: 'd', codexReasoning: 'c', testable: false, fingerprint: `fp-${seq}`, judge: null, test: { status: 'none', evidence: '' },
    arbiter: null, final: null, implemented: false, followupIssue: null, ...over,
  };
};
const rule = (it, over = {}) => ({ id: it.id, ruling: 'FOLLOW-UP', confidence: 'high', reasoning: 'the same code is on the base', scope: 'same-on-base', ...over });
const apply = (items, rulings, opts = {}) => applyRulings(items, { rulings }, { proofOk: true, transcript: 't', regression: REGRESSION, ...opts });
const stateOf = (items) => ({ version: 1, repo: 'a/b', pr: 7, branch: 'x', risk: 'high', lightLane: false, maxRounds: 3, currentContentHash: 'h', rounds: [{ n: 1, toHead: 'h', contentHashAtToHead: 'h', items }] });
const parked = (out) => [out.final.needsHuman, out.final.cause];
const HUMAN = [true, 'security-dismissal'];

// ---- validation ------------------------------------------------------------------------------------------------------------------------------------

test('validateRulings: scope same-on-base is accepted with FOLLOW-UP only, on a ruling and on a Fable finding; another value is still refused naming both', () => {
  const ok = { rulings: [{ id: 'R1-B1', ruling: 'FOLLOW-UP', confidence: 'high', reasoning: 'r', scope: 'same-on-base' }] };
  assert.equal(validateRulings(ok, ['R1-B1']).ok, true);
  for (const ruling of ['REJECT', 'ACCEPT']) {
    const r = validateRulings({ rulings: [{ ...ok.rulings[0], ruling }] }, ['R1-B1']);
    assert.match(r.errors.join(';'), /R1-B1: scope is only allowed with ruling FOLLOW-UP/, ruling);
  }
  const bad = validateRulings({ rulings: [{ ...ok.rulings[0], scope: 'same-as-base' }] }, ['R1-B1']);
  assert.match(bad.errors.join(';'), /R1-B1: scope must be "out-of-model", "same-on-base" or "display-only" when given/);
  const finding = { bucket: 'SUGGESTION', category: 'security', title: 't', file: 'a', line: 1, detail: 'd', ruling: 'FOLLOW-UP', confidence: 'high', reasoning: 'r', scope: 'same-on-base' };
  assert.equal(validateRulings({ rulings: [], findings: [finding] }, [], { review: true }).ok, true);
  assert.match(validateRulings({ rulings: [], findings: [{ ...finding, ruling: 'ACCEPT' }] }, [], { review: true }).errors.join(';'), /findings\[0\]\.scope is only allowed with ruling FOLLOW-UP/);
  assert.match(validateRulings({ rulings: [], findings: [{ ...finding, scope: 'nope' }] }, [], { review: true }).errors.join(';'), /findings\[0\]\.scope must be "out-of-model", "same-on-base" or "display-only"/);
});

// ---- the waiver ------------------------------------------------------------------------------------------------------------------------------------

test('applyRulings: a BLOCKING security FOLLOW-UP with scope same-on-base on a matched, plainly modified file is final, marked with the glob, no human', () => {
  const it = item();
  const [out] = apply([it], [rule(it)]);
  assert.deepEqual(out.final, { decision: 'FOLLOW-UP', by: 'arbiter', needsHuman: false, reason: 'the same code is on the base', sameOnBase: 'pipeline/hooks/**', scope: 'same-on-base' });
});

test('applyRulings: no regression list, a file outside the globs, or no scope: the same ruling parks for a human as security-dismissal; there is no category restriction when the scope is given', () => {
  const it = item();
  for (const opts of [{ regression: null }, { regression: undefined }, { regression: { globs: [], files: FILES } }, { regression: { globs: GLOBS, files: null } }]) {
    const [out] = apply([it], [rule(it)], opts);
    assert.deepEqual(parked(out), HUMAN, JSON.stringify(opts));
    // the parked final still names the glob when the file is on the list (no readable diff only refuses the waiver)
    assert.equal(out.final.sameOnBase, opts.regression?.files === null ? 'pipeline/hooks/**' : undefined, JSON.stringify(opts));
  }
  const elsewhere = item({ file: 'src/outside.mjs' });
  assert.deepEqual(parked(apply([elsewhere], [rule(elsewhere)])[0]), HUMAN);
  const noScope = item();
  assert.deepEqual(parked(apply([noScope], [rule(noScope, { scope: undefined })])[0]), HUMAN, 'without the explicit scope a dismissed BLOCKING security item still waits for a human');
  const outOfModelScope = item();
  assert.deepEqual(parked(apply([outOfModelScope], [rule(outOfModelScope, { scope: 'out-of-model' })])[0]), HUMAN, 'another scope does not waive on this ground');
  for (const category of ['auth', 'permissions', 'data-integrity', 'data-loss']) {
    const x = item({ category });
    assert.deepEqual([apply([x], [rule(x)])[0].final.needsHuman, apply([x], [rule(x)])[0].final.sameOnBase], [false, 'pipeline/hooks/**'], category);
  }
});

// F4: "same on base" compares the file with its merge-base version, which exists only for a plainly modified file. Failure caught: a file the PR adds or renames INTO a matched path
// (new code, or a move that hides what the base never held there) ruled "same as base" and merged without a human.
test('F4 applyRulings: an added file, a rename (into or inside the matched paths), a file under two entries, a binary or unclean path is never waived', () => {
  const cases = {
    'added file': [{ file: 'pipeline/hooks/new.mjs' }, [entry('pipeline/hooks/new.mjs', { oldPath: null, status: 'A' })]],
    'rename into a matched path': [{ file: 'pipeline/hooks/moved.mjs' }, [entry('pipeline/hooks/moved.mjs', { oldPath: 'src/old.mjs', newPath: 'pipeline/hooks/moved.mjs', status: 'R' })]],
    'rename inside the matched paths': [{ file: 'pipeline/hooks/new.mjs' }, [entry('pipeline/hooks/new.mjs', { oldPath: 'pipeline/hooks/old.mjs', newPath: 'pipeline/hooks/new.mjs', status: 'R' })]],
    'finding at the old name of a rename': [{ file: 'pipeline/hooks/old.mjs' }, [entry('pipeline/hooks/new.mjs', { oldPath: 'pipeline/hooks/old.mjs', newPath: 'pipeline/hooks/new.mjs', status: 'R' })]],
    'a file matching two entries': [{ file: 'pipeline/hooks/a.mjs' }, [...FILES, entry('pipeline/hooks/b.mjs', { oldPath: 'pipeline/hooks/a.mjs' })]],
    'file not in the diff': [{ file: 'pipeline/hooks/ghost.mjs' }, FILES],
    'binary entry': [{ file: 'pipeline/hooks/a.mjs' }, [entry('pipeline/hooks/a.mjs', { binary: true })]],
    // R1-B2: --text prints a binary file as text, so `binary` stays false; git's numstat verdict (`gitBinary`) and the entry kind decide
    'binary by git numstat (shown as text by --text)': [{ file: 'pipeline/hooks/a.mjs' }, [entry('pipeline/hooks/a.mjs', { gitBinary: true })]],
    'line the PR itself adds (R1-F1 backstop)': [{ file: 'pipeline/hooks/a.mjs', line: 4 }, [entry('pipeline/hooks/a.mjs', { added: [{ line: 4, text: 'x' }] })]],
    'symlink entry': [{ file: 'pipeline/hooks/a.mjs' }, [entry('pipeline/hooks/a.mjs', { symlink: true })]],
    'submodule entry': [{ file: 'pipeline/hooks/a.mjs' }, [entry('pipeline/hooks/a.mjs', { gitlink: true })]],
    'climbs out': [{ file: 'pipeline/hooks/../../etc/passwd' }, FILES],
    'absolute': [{ file: '/pipeline/hooks/a.mjs' }, FILES],
  };
  for (const [name, [over, files]] of Object.entries(cases)) {
    const it = item(over);
    const [out] = apply([it], [rule(it)], { regression: { globs: GLOBS, files } });
    assert.deepEqual(parked(out), HUMAN, name);
    assert.equal(out.final.scope, undefined, name);
    assert.equal(out.final.sameOnBase, name === 'absolute' ? undefined : 'pipeline/hooks/**', name);
  }
});

// #631. Failure caught: a file-level (line 0) BLOCKING security finding never equals a line the PR adds, so it was waived with no mechanical check, even when the weakness sits in lines an earlier round added.
test('#631 applyRulings / fableFindingItems: a same-on-base finding with no line (0) is never waived; the same finding on a real unchanged line still is', () => {
  const files = [entry('pipeline/hooks/a.mjs', { added: [{ line: 9, text: 'x' }] })];
  const it = item({ line: 0 });
  const [out] = apply([it], [rule(it)], { regression: { globs: GLOBS, files } });
  assert.deepEqual(parked(out), HUMAN, 'line 0: a human still decides');
  const [f0] = findingItems([finding({ line: 0 })], { regression: { globs: GLOBS, files } });
  assert.deepEqual(parked(f0), HUMAN, 'a Fable finding at line 0');
  const real = item({ line: 4 });
  const [ok] = apply([real], [rule(real)], { regression: { globs: GLOBS, files } });
  assert.deepEqual([ok.final.needsHuman, ok.final.sameOnBase], [false, 'pipeline/hooks/**'], 'a real unchanged line is waived');
});

// #669. Failure caught: a PR that DELETES the guard line next to the cited line (a removal is no added line) still got a BLOCKING security FOLLOW-UP waived as "same on the base", though the code the reviewer
// flagged is exactly what the PR changed. Any change (added or removed, a pure deletion mapped to the two new lines around the gap) at or within 3 lines of the cited line parks for a human; an entry with no
// readable removed lines never waives.
test('#669 applyRulings: a same-on-base finding next to a line the PR removed (or changed) is never waived; 4+ lines away, and across earlier hunks that shifted the numbers, it still is', () => {
  const del = (...lines) => lines.map((line) => ({ line, text: 'x' }));
  const waivedAt = (line, over) => {
    const it = item({ line });
    const [out] = apply([it], [rule(it)], { regression: { globs: GLOBS, files: [entry('pipeline/hooks/a.mjs', over)] } });
    return out.final.needsHuman === false;
  };
  // Old line 5 deleted: the gap sits between new lines 4 and 5.
  assert.equal(waivedAt(4, { removed: del(5) }), false, 'the deleted line is the one right after the cited line');
  assert.equal(waivedAt(7, { removed: del(5) }), false, 'three lines after the gap');
  assert.equal(waivedAt(9, { removed: del(5) }), true, 'four lines after the gap is far enough');
  assert.equal(waivedAt(1, { removed: del(5) }), false, 'three lines before the gap');
  assert.equal(waivedAt(4, { removed: del(2, 3), added: del(2) }), false, 'a replaced line is a change at the cited spot');
  // Five lines were added at the top (new 1-5), so old line 10 is gone from between new lines 14 and 15.
  assert.equal(waivedAt(12, { added: del(1, 2, 3, 4, 5), removed: del(10) }), false, 'the shift of an earlier hunk is applied to the deletion');
  assert.equal(waivedAt(10, { added: del(1, 2, 3, 4, 5), removed: del(10) }), true, 'unshifted it would wrongly look near; shifted it is 4 lines away');
  assert.equal(waivedAt(4, { removed: undefined }), false, 'an entry with no removed-line data fails closed');
  assert.equal(waivedAt(4, {}), true, 'a file the PR changes nowhere near the cited line is still waived');
});

// R6-F1. Failure caught: a SUGGESTION (or a non-security BLOCKING) Codex item ruled FOLLOW-UP "same on base" on a file the PR adds, stored as same-on-base with no human.
test('R6-F1 applyRulings: a SUGGESTION or non-security BLOCKING FOLLOW-UP with the scope on an added file or a PR-added line parks for a human with no scope; a plain modification is unchanged', () => {
  const added = { globs: GLOBS, files: [entry('pipeline/hooks/new.mjs', { oldPath: null, status: 'A' }), entry('pipeline/hooks/a.mjs', { added: [{ line: 4, text: 'x' }] })] };
  for (const over of [{ bucket: 'SUGGESTION', file: 'pipeline/hooks/new.mjs' }, { bucket: 'BLOCKING', category: 'bug', file: 'pipeline/hooks/new.mjs' }, { bucket: 'SUGGESTION', category: 'design', file: 'pipeline/hooks/a.mjs', line: 4 }]) {
    const it = item(over);
    const [out] = apply([it], [rule(it)], { regression: added });
    assert.equal(out.final.needsHuman, true, JSON.stringify(over));
    assert.equal(out.final.scope, undefined, JSON.stringify(over));
  }
  const plain = item({ bucket: 'SUGGESTION' });
  assert.deepEqual([apply([plain], [rule(plain)])[0].final.needsHuman, apply([plain], [rule(plain)])[0].final.scope], [false, 'same-on-base']);
});

test('applyRulings: low confidence and an unproven answer still park for a human; a REJECT of a BLOCKING security item is never waived', () => {
  const low = item();
  assert.equal(apply([low], [rule(low, { confidence: 'low' })])[0].final.needsHuman, true);
  const unproven = item();
  const [u] = apply([unproven], [rule(unproven)], { proofOk: false });
  assert.deepEqual([u.final.needsHuman, u.final.cause, u.final.sameOnBase], [true, 'model-proof', undefined]);
  const rejected = item();
  assert.deepEqual(parked(apply([rejected], [rule(rejected, { ruling: 'REJECT', scope: undefined })])[0]), HUMAN);
});

// ---- F2: every arbiter dismissal on a matched file is marked, whatever its scope or bucket -----------------------------------------------------------------
// Failure caught: a SUGGESTION FOLLOW-UP the arbiter rules without the scope, on a file the owner wants watched, would be neither in the Rulings block nor held by the filing gate.

test('F2 applyRulings: a SUGGESTION FOLLOW-UP without scope on a matched file is marked, listed in the Rulings block and held by the filing gate; so is a REJECT (listed, no filing owed)', () => {
  const sug = item({ id: 'R1-S1', bucket: 'SUGGESTION', category: 'maintainability' });
  const rej = item({ id: 'R1-S2', bucket: 'WORTH_CONSIDERING', category: 'design' });
  const out = apply([sug, rej], [rule(sug, { scope: undefined }), rule(rej, { ruling: 'REJECT', scope: undefined })]);
  assert.deepEqual(out.map((i) => [i.final.decision, i.final.needsHuman, i.final.sameOnBase]), [['FOLLOW-UP', false, 'pipeline/hooks/**'], ['REJECT', false, 'pipeline/hooks/**']]);
  const s = stateOf(out);
  assert.deepEqual(rulingsInventory(s).rows.map((r) => r.split(' · ').slice(0, 5)), [
    ['R1-S1', 'FOLLOW-UP', 'SUGGESTION', 'maintainability', 'by arbiter (regression-only path)'],
    ['R1-S2', 'REJECT', 'WORTH_CONSIDERING', 'design', 'by arbiter (regression-only path)'],
  ]);
  assert.match(reviewEligibilityProblems(s).join(';'), /same-on-base follow-up\(s\) without a filed issue: R1-S1 \(run followups create\)/);
  assert.doesNotMatch(reviewEligibilityProblems(s).join(';'), /R1-S2/, 'a REJECT owes no issue');
  assert.deepEqual(reviewEligibilityProblems(stateOf([{ ...out[0], followupIssue: 'https://github.com/a/b/issues/9' }])), []);
});

test('F2 applyRulings: nothing is marked for an ACCEPT, a file outside the globs or when the list is empty: an ordinary arbiter ruling is unchanged; a needs-human FOLLOW-UP on a listed file is marked', () => {
  const acc = item({ bucket: 'SUGGESTION', category: 'design' });
  const other = item({ bucket: 'SUGGESTION', category: 'design', file: 'src/outside.mjs' });
  const plain = item({ bucket: 'SUGGESTION', category: 'design' });
  const low = item({ bucket: 'SUGGESTION', category: 'design' });
  const out = apply([acc, other, plain, low], [rule(acc, { ruling: 'ACCEPT', scope: undefined }), rule(other, { scope: undefined }), rule(plain, { scope: undefined }), rule(low, { scope: undefined, confidence: 'low' })],
    {});
  assert.deepEqual(out.map((i) => i.final.sameOnBase), [undefined, undefined, 'pipeline/hooks/**', 'pipeline/hooks/**']);
  const [none] = apply([plain], [rule(plain, { scope: undefined })], { regression: null });
  assert.deepEqual(none.final, { decision: 'FOLLOW-UP', by: 'arbiter', needsHuman: false, reason: 'the same code is on the base' });
  assert.deepEqual(reviewEligibilityProblems(stateOf([none])), []);
});

test('the first glob (config order) that matches names the marker; the mark makes the item a Rulings row and moves the digest; the stored glob text can never add a column', () => {
  const it = item({ bucket: 'SUGGESTION', category: 'design' });
  const [a] = apply([it], [rule(it, { scope: undefined })], { regression: { globs: ['pipeline/**', ...GLOBS], files: FILES } });
  assert.equal(a.final.sameOnBase, 'pipeline/**');
  const [plain] = apply([it], [rule(it, { scope: undefined })], { regression: null });
  assert.equal(rulingsInventory(stateOf([plain])).count, 0, 'an ordinary non-critical arbiter FOLLOW-UP is not a Rulings row');
  assert.equal(rulingsInventory(stateOf([a])).count, 1, 'the marked one is');
  assert.notEqual(rulingsDigest(stateOf([a])), rulingsDigest(stateOf([plain])), 'the mark moves the digest the owner merge is bound to');
  assert.equal(rulingsInventory(stateOf([{ ...a, final: { ...a.final, sameOnBase: 'a · b\n"x"' } }])).rows[0].split(' · ').length, 8);
});

// ---- Fable's own findings ------------------------------------------------------------------------------------------------------------------------------

const finding = (over = {}) => ({
  bucket: 'BLOCKING', category: 'security', title: 'unchecked path', file: 'pipeline/hooks/a.mjs', line: 3, detail: 'd', ruling: 'FOLLOW-UP', confidence: 'high', reasoning: 'same on the base', scope: 'same-on-base', ...over,
});
const findingItems = (list, opts = {}) => fableFindingItems(list, 1, { regression: REGRESSION, ...opts });

test('fableFindingItems: a same-on-base BLOCKING security finding is final with the marker; without the list, scope, a matched file or a plain modification it is security-dismissal', () => {
  const [a] = findingItems([finding()]);
  assert.deepEqual(a.final, { decision: 'FOLLOW-UP', by: 'arbiter', needsHuman: false, reason: 'same on the base', sameOnBase: 'pipeline/hooks/**', scope: 'same-on-base' });
  assert.deepEqual(parked(findingItems([finding()], { regression: null })[0]), HUMAN);
  assert.deepEqual(parked(findingItems([finding({ scope: undefined })])[0]), HUMAN);
  assert.deepEqual(parked(findingItems([finding({ file: 'src/outside.mjs' })])[0]), HUMAN);
  const added = { globs: GLOBS, files: [entry('pipeline/hooks/a.mjs', { oldPath: null, status: 'A' })] };
  assert.deepEqual(parked(findingItems([finding()], { regression: added })[0]), HUMAN, 'F4: an added file');
  assert.deepEqual(parked(findingItems([finding({ confidence: 'low' })])[0]), [true, 'low-confidence'], 'low confidence stays human');
});

test('R6-F1 fableFindingItems: a SUGGESTION same-on-base finding on an added file or a PR-added line parks for a human with no scope', () => {
  const added = { globs: GLOBS, files: [entry('pipeline/hooks/a.mjs', { added: [{ line: 3, text: 'x' }] }), entry('pipeline/hooks/new.mjs', { oldPath: null, status: 'A' })] };
  for (const over of [{}, { file: 'pipeline/hooks/new.mjs' }]) {
    const [out] = findingItems([finding({ bucket: 'SUGGESTION', ...over })], { regression: added });
    assert.deepEqual([out.final.needsHuman, out.final.scope], [true, undefined], JSON.stringify(over));
  }
});

test('F2 fableFindingItems: a SUGGESTION FOLLOW-UP without scope on a matched file is marked (Rulings row + filing gate); an ACCEPT or another file is not', () => {
  const items = findingItems([finding({ bucket: 'SUGGESTION', category: 'design', scope: undefined }), finding({ bucket: 'SUGGESTION', category: 'design', scope: undefined, ruling: 'ACCEPT' }), finding({ bucket: 'SUGGESTION', category: 'design', scope: undefined, file: 'src/outside.mjs' })]);
  assert.deepEqual(items.map((i) => i.final.sameOnBase), ['pipeline/hooks/**', undefined, undefined]);
  assert.match(reviewEligibilityProblems(stateOf(items)).join(';'), /same-on-base follow-up\(s\) without a filed issue: R1-F1 /);
});

// ---- the merge gate --------------------------------------------------------------------------------------------------------------------------------------

test('F3 sameOnBaseRows: every marked dismissal is one owner row (waived or not, a REJECT too); an unmarked arbiter ruling and a legacy state add none; the Rulings block digest follows the mark', () => {
  const waived = item({ id: 'R1-B1' });
  const sug = item({ id: 'R1-S1', bucket: 'SUGGESTION', category: 'design' });
  const out = apply([waived, sug], [rule(waived), rule(sug, { scope: undefined })]);
  const s = stateOf(out);
  assert.deepEqual(sameOnBaseRows(s).map((r) => r.id), ['R1-B1', 'R1-S1']);
  assert.match(sameOnBaseRows(s)[1].row, /by arbiter \(regression-only path\)/, 'a ruling without the scope never claims a merge-base comparison (R1-F2)');
  assert.match(sameOnBaseRows(s)[0].row, /^R1-B1 · FOLLOW-UP · BLOCKING · security · by arbiter \(same as merge-base\) · content [0-9a-f]{12} · /);
  assert.deepEqual(sameOnBaseRows(stateOf([item({ id: 'R1-B9', final: { decision: 'FOLLOW-UP', by: 'arbiter', needsHuman: false, reason: 'x' } })])), []);
  assert.deepEqual(sameOnBaseRows(stateOf([])), []);
  const block = rulingsBlock(s);
  assert.match(block, /by arbiter \(same as merge-base\)/);
  const unmarked = stateOf(out.map((i) => { const { sameOnBase, ...final } = i.final; return { ...i, final: { ...final, outOfModel: 'guards' } }; }));
  assert.notEqual(rulingsBlockDigest(block), rulingsBlockDigest(rulingsBlock(unmarked)), 'a changed attribution is a different block: a prior "merge" no longer binds');
});

test('roundOutcome is untouched by the filing: reachedMax / extraRound / newAccepted do not move', () => {
  const it = item({ bucket: 'SUGGESTION', category: 'design' });
  const [marked] = apply([it], [rule(it, { scope: undefined })]);
  assert.deepEqual(roundOutcome(stateOf([marked])), roundOutcome(stateOf([{ ...marked, followupIssue: 'https://github.com/a/b/issues/9' }])));
});

// R1-B1 (#954). Failure caught: a BLOCKING security finding on a line the PR adds, ruled "same on base", stores the generic blocking-security reason, so the dialog could recommend
// "fix separately" (it was there before) against the pipeline's own evidence, at issue and when the click is applied. The contradiction is its own marker on the final, whatever the reason says.
test('R1-B1 applyRulings / fableFindingItems: a contradicted same-on-base scope on a BLOCKING security item (both conditions true) refuses fix-separately, though not reject', () => {
  const added = { globs: GLOBS, files: [entry('pipeline/hooks/a.mjs', { added: [{ line: 4, text: 'x' }] })] };
  const it = item();
  const [viaRuling] = apply([it], [rule(it)], { regression: added });
  const [viaFinding] = findingItems([finding({ line: 4 })], { regression: added });
  for (const [what, built] of [['applyRulings', viaRuling], ['fableFindingItems', viaFinding]]) {
    assert.equal(built.final.reason.startsWith('would '), true, `${what}: the generic blocking-security reason is what the owner reads`);
    const items = [built];
    assert.match(rulingRecommendationRefusal(items, 'FOLLOW-UP', {}, 'fix-separately') ?? '', /contradicted its "same on base" scope/, `${what}: fix-separately refused`);
    assert.equal(rulingRecommendationRefusal(items, 'REJECT', {}, undefined), null, `${what}: reject has no scope rule`);
  }
  // the control: an item that waits for the same security reason with the scope never contradicted may be recommended fix-separately
  const plain = item();
  const [uncontradicted] = apply([plain], [rule(plain, { scope: undefined })]);
  assert.equal(rulingRecommendationRefusal([uncontradicted], 'FOLLOW-UP', {}, 'fix-separately'), null);
});

// Push security review (#954). Failure caught: a final written before the marker existed (installed old code, an in-flight PR) carries only the contradicted-scope reason text,
// so the marker-only check failed open and a click could record "fix separately" for an item the pipeline had evidence was this PR's change.
test('legacy final: the contradicted-scope reason with no scopeContradicted marker still refuses fix-separately', () => {
  const plain = item();
  const [uncontradicted] = apply([plain], [rule(plain, { scope: undefined })]);
  const { scopeContradicted, ...rest } = uncontradicted.final;
  const legacy = { ...uncontradicted, final: { ...rest, reason: SCOPE_CONTRADICTED_REASON } };
  assert.equal(legacy.final.scopeContradicted, undefined);
  assert.match(rulingRecommendationRefusal([legacy], 'FOLLOW-UP', {}, 'fix-separately') ?? '', /contradicted its "same on base" scope/);
});

// Round 2 (#954, R2-B4). Failure caught: the writer before the marker stored ONLY the generic security reason when a blocking security finding's same-on-base scope was also contradicted, so the reason-text
// fallback missed it and "fix separately" was recommended for a line the PR itself adds. An arbiter security-dismissal final without a boolean marker is now unknown, and refused.
test('old-writer final: a blocking-security arbiter final with the generic reason and no scopeContradicted marker refuses fix-separately; the writers\' own boolean false still passes', () => {
  const plain = item();
  const [written] = apply([plain], [rule(plain, { scope: undefined })]);
  assert.equal(written.final.scopeContradicted, false, 'the writer stores the boolean even when the scope held');
  const { scopeContradicted, ...rest } = written.final;
  const old = { ...written, final: { ...rest, reason: 'would dismiss a blocking security/data item' } };
  assert.match(rulingRecommendationRefusal([old], 'FOLLOW-UP', {}, 'fix-separately') ?? '', /before the scope check was recorded/);
  assert.equal(rulingRecommendationRefusal([old], 'REJECT', {}, undefined), null, 'reject has no scope rule');
  assert.equal(rulingRecommendationRefusal([written], 'FOLLOW-UP', {}, 'fix-separately'), null);
});

// Round 3 (#954, R3-F1). Failure caught: the released writer checked confidence first, so a low-confidence FOLLOW-UP whose same-on-base scope the diff contradicted was stored as plain
// 'arbiter low confidence' with no trace; still waiting after the upgrade, it was recommended "fix separately" for a line the PR itself adds.
test('old-writer final: a low-confidence arbiter final with no scopeContradicted marker refuses fix-separately; both current writers store the boolean', () => {
  const plain = item();
  const [written] = apply([plain], [rule(plain, { confidence: 'low' })]);
  assert.equal(written.final.cause, 'low-confidence');
  assert.equal(typeof written.final.scopeContradicted, 'boolean', 'applyRulings stores the boolean');
  assert.equal(typeof findingItems([finding({ confidence: 'low' })])[0].final.scopeContradicted, 'boolean', 'fableFindingItems stores the boolean');
  const { scopeContradicted, ...rest } = written.final;
  const old = { ...written, final: rest };
  assert.match(rulingRecommendationRefusal([old], 'FOLLOW-UP', {}, 'fix-separately') ?? '', /before the scope check was recorded/);
  assert.equal(rulingRecommendationRefusal([old], 'REJECT', {}, undefined), null, 'reject has no scope rule');
  const clean = { ...written, final: { ...rest, scopeContradicted: false } };
  assert.equal(rulingRecommendationRefusal([clean], 'FOLLOW-UP', {}, 'fix-separately'), null);
});

// ---- the second review of a contradicted scope (#1815) -----------------------------------------------------------------------------------------------------
// The arbiter's "same on base" parks when the cited line is near a change. The second review then says "real" (ACCEPT) and, in two fields, that the base has it too and that it only refuses something harmless.

const NEAR = { globs: GLOBS, files: [entry('pipeline/hooks/a.mjs', { added: [{ line: 6, text: 'x' }] })] };
const second = (over = {}) => ({ decision: 'ACCEPT', confidence: 'high', reasoning: 'the base refuses it too', ranAt: '2026-12-28T00:00:00.000Z', scope: 'same-on-base', effect: 'false-refusal', ...over });
// a parked item as each of the two writers leaves it
const parkedBy = (over = {}, ruled = {}, regression = NEAR) => {
  const it = item({ category: 'bug', ...over });
  return apply([it], [rule(it, ruled)], { regression })[0];
};
const parkedFinding = () => findingItems([finding({ category: 'bug', line: 4 })], { regression: NEAR })[0];

// Failure caught: a harmless refusal the base already has, forced to a must-fix in every round because the second review's "same on base" was only prose that nothing read.
test('#1815 settleSecondReview: ACCEPT + same-on-base + false-refusal at high on a near-line contradiction is not forced; claude-ruling records FOLLOW-UP, and a REJECT ends as FOLLOW-UP', () => {
  for (const [what, parkedItem] of [['applyRulings', parkedBy()], ['fableFindingItems', parkedFinding()]]) {
    const out = settleSecondReview(parkedItem, second());
    assert.deepEqual(out.final, parkedItem.final, `${what}: still waiting, nothing forced`);
    assert.deepEqual([out.secondReview.decision, out.secondReview.answered, out.secondReview.scope, out.secondReview.effect], ['FOLLOW-UP', 'ACCEPT', 'same-on-base', 'false-refusal'], what);
    for (const decision of ['FOLLOW-UP', 'REJECT']) {
      assert.equal(applyClaudeRuling(out, { decision, reason: 'r', ruledAt: 't' }).final.decision, 'FOLLOW-UP', `${what}: ${decision}`);
    }
    assert.equal(applyClaudeRuling(out, { decision: 'ACCEPT', reason: 'r', ruledAt: 't' }).final.decision, 'ACCEPT', what);
    assert.match(rulingRecommendationRefusal([out], 'REJECT', {}, undefined) ?? '', /the second review says ACCEPT/, `${what}: the second review called it real, so a Reject pick is warned`);
  }
});

// Failure caught: the relief widening into a way to dismiss a real problem: anything short of every condition must still force the ACCEPT.
test('#1815 settleSecondReview: every missing condition still forces ACCEPT', () => {
  const good = parkedBy();
  const without = (key) => { const v = second(); delete v[key]; return v; };
  const cases = {
    'second scope unsure': [good, second({ scope: 'unsure' })],
    'second scope regression': [good, second({ scope: 'regression' })],
    'second scope missing': [good, without('scope')],
    'effect newly-allowed': [good, second({ effect: 'newly-allowed' })],
    'effect other': [good, second({ effect: 'other' })],
    'effect missing': [good, without('effect')],
    'second confidence medium': [good, second({ confidence: 'medium' })],
    'arbiter confidence medium': [parkedBy({}, { confidence: 'medium' }), second()],
    ...Object.fromEntries(['security', 'auth', 'permissions', 'data-integrity', 'data-loss'].map((category) => [`category ${category}`, [parkedBy({ category }), second()]])),
    'file-level: added file': [parkedBy({}, {}, { globs: GLOBS, files: [entry('pipeline/hooks/a.mjs', { oldPath: null, status: 'A' })] }), second()],
    'file-level: no readable changed lines': [parkedBy({}, {}, { globs: GLOBS, files: [entry('pipeline/hooks/a.mjs', { removed: undefined })] }), second()],
    'file-level: no real line': [parkedBy({ line: 0 }), second()],
    'final not scopeContradicted': [{ ...good, final: { ...good.final, scopeContradicted: false } }, second()],
    'final written before the near-line marker': [{ ...good, final: (({ contradictedNearLine, ...rest }) => rest)(good.final) }, second()],
  };
  for (const [name, [parkedItem, verdict]] of Object.entries(cases)) {
    assert.equal(parkedItem.final.needsHuman, true, name);
    const out = settleSecondReview(parkedItem, verdict);
    assert.deepEqual([out.final.decision, out.final.forcedBy, out.secondReview.decision, out.secondReview.answered], ['ACCEPT', 'second-review', 'ACCEPT', undefined], name);
  }
});

// ---- Claude dismisses a parked finding on a matched file (#1842) -------------------------------------------------------------------------------------------
// Failure caught: the arbiter's own dismissal of a finding on a watched file is listed for the owner, but the same dismissal made by Claude after the arbiter PARKED it dropped off the merge inventory.

const filedIssue = 'https://github.com/a/b/issues/9';
const claudeRules = (it, decision) => applyClaudeRuling(it, { decision, reason: 'the base has it', ruledAt: 't' });
const listed = (it) => rulingsInventory(stateOf([it])).rows.map((r) => r.split(' · ')[4]);
const unfiled = (it) => reviewEligibilityProblems(stateOf([it])).join(';');

test('#1842 a contradicted scope the second review deferred: Claude\'s FOLLOW-UP has its Rulings row and owner item and is held until filed; re-ruling keeps the mark, an ACCEPT drops it', () => {
  const fromFinding = findingItems([finding({ bucket: 'SUGGESTION', category: 'bug', line: 4 })], { regression: NEAR })[0];
  for (const [what, parkedItem] of [['applyRulings', parkedBy({ bucket: 'SUGGESTION' })], ['fableFindingItems', fromFinding]]) {
    const deferred = settleSecondReview(parkedItem, second());
    const ruled = claudeRules(deferred, 'FOLLOW-UP');
    assert.deepEqual(listed(ruled), ['by claude+codex'], what);
    assert.deepEqual(sameOnBaseRows(stateOf([ruled])).map((r) => r.id), [ruled.id], what);
    assert.deepEqual(claudeRulingRows(stateOf([ruled])).map((r) => r.id), [ruled.id], `${what}: the owner item`);
    assert.match(unfiled(ruled), new RegExp(`same-on-base follow-up\\(s\\) without a filed issue: ${ruled.id} `), what);
    assert.deepEqual(reviewEligibilityProblems(stateOf([{ ...ruled, followupIssue: filedIssue }])), [], what);
    assert.equal(ruled.final.scope, undefined, `${what}: a contradicted claim never stores the scope`);
    assert.deepEqual(listed(claudeRules(ruled, 'REJECT')), ['by claude+codex'], `${what}: Claude re-rules its own dismissal`);
    assert.equal(claudeRules(deferred, 'ACCEPT').final.sameOnBase, undefined, what);
    assert.equal(claudeRules(ruled, 'ACCEPT').final.sameOnBase, undefined, what);
  }
});

test('#1842 parked on low confidence: not listed or held while it waits for a human; Claude\'s FOLLOW-UP is listed; a file outside the globs stays unlisted', () => {
  const low = (over = {}, ruled = {}) => {
    const it = item({ bucket: 'SUGGESTION', category: 'bug', ...over });
    return apply([it], [rule(it, { scope: undefined, confidence: 'low', ...ruled })])[0];
  };
  const fromFinding = findingItems([finding({ bucket: 'SUGGESTION', category: 'bug', scope: undefined, confidence: 'low' })])[0];
  const acceptFinding = findingItems([finding({ bucket: 'SUGGESTION', category: 'bug', scope: undefined, confidence: 'low', ruling: 'ACCEPT' })])[0];
  for (const [what, parkedItem] of [['applyRulings FOLLOW-UP', low()], ['applyRulings REJECT', low({}, { ruling: 'REJECT' })], ['fableFindingItems', fromFinding],
    ['applyRulings ACCEPT', low({}, { ruling: 'ACCEPT' })], ['fableFindingItems ACCEPT', acceptFinding]]) {
    assert.equal(parkedItem.final.needsHuman, true, what);
    assert.deepEqual(listed(parkedItem), [], `${what}: still waiting`);
    assert.doesNotMatch(unfiled(parkedItem), /without a filed issue/, what);
    assert.equal(requiredStateVersion(stateOf([parkedItem])), STATE_VERSION_SAME_ON_BASE_OPEN, `${what}: an older pipeline must not rule it and drop the mark`);
    const ruled = claudeRules(parkedItem, 'FOLLOW-UP');
    assert.deepEqual(listed(ruled), ['by claude'], what);
    assert.equal(requiredStateVersion(stateOf([ruled])), STATE_VERSION_SAME_ON_BASE_OPEN, `${what}: an older pipeline must not re-rule it and drop the mark`);
  }
  const outside = claudeRules(low({ file: 'src/outside.mjs' }), 'FOLLOW-UP');
  assert.equal(outside.final.sameOnBase, undefined);
  assert.deepEqual(listed(outside), []);
});

// Failure caught: a misspelt value from the second reviewer accepted and stored, or an answer without the two fields (every packet without the bar) refused.
test('#1815 validateSecondReview: scope and effect only in an answer to a scoped packet, optional there; a present value must be a listed one', () => {
  const answer = (over) => ({ items: [{ id: 'R1-B1', decision: 'ACCEPT', confidence: 'high', reasoning: 'r', ...over }] });
  const scoped = (over) => validateSecondReview(answer(over), ['R1-B1'], { scoped: true });
  assert.equal(validateSecondReview(answer({}), ['R1-B1']).ok, true);
  assert.equal(scoped({}).ok, true);
  assert.equal(scoped({ scope: 'same-on-base', effect: 'false-refusal' }).ok, true);
  assert.match(validateSecondReview(answer({ scope: 'same-on-base', effect: 'false-refusal' }), ['R1-B1']).errors.join(';'), /unexpected key "scope"[^]*unexpected key "effect"/);
  assert.match(scoped({ scope: 'same on base' }).errors.join(';'), /R1-B1: scope must be one of same-on-base\|regression\|unsure/);
  assert.match(scoped({ effect: 'harmless' }).errors.join(';'), /R1-B1: effect must be one of false-refusal\|newly-allowed\|other/);
});
