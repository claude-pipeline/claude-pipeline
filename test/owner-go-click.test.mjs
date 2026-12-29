// #261 (click-to-approve, PR A, T1): the owner's click on a choice dialog as a recorded "merge" / "extra round" / ruling. The transcripts under test/fixtures/click/<build>/ are trimmed copies
// (prompt, AskUserQuestion tool_use, its tool_result; cwd and repo names neutral, every metadata field as that Claude Code build wrote it), one folder per build in CLICK_BUILDS, recorded by
// scripts/click-spike.mjs (2.1.322: the 2026-11-11 spikes by hand): genuine-click (a keystroke click), pretooluse-hook-answer, permissionrequest-hook-answer, model-prefilled-answers,
// preview-annotations, multiselect-click, and from 2.1.323 on pretooluse-ask-prefill and pretooluse-fill-no-decision (a hook that prefills the answers: on 2.1.323 the dialog stayed open about 60 s
// until the recording script cancelled it, so Claude Code waits for a person and the recording is a cancelled dialog: an error result, no answer, no permissionDecision). The fixture-driven cases run for EVERY build in CLICK_BUILDS, so a new build gets the whole matrix by adding its folder. A test rewrites the dialog text
// and answer inside a copy to bind a real closing block (and moves the result's time 30 s after the tool_use when the recording was answered sooner than MIN_ANSWER_MS, so the 2 s floor is
// never what a case proves); it never touches a metadata field unless the case IS that field.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  OWNER_GO_REL, approvalGap, approvedPr, claimGrantMarkers, grantIdOf, ownerGoDir, ownerGrantedRounds, ownerRuled, presentedRequests, readApprovals, verifyOwnerGrant,
} from '../pipeline/hooks/lib/owner-go.mjs';
import {
  ASKS_REL, CLICK_BUILDS, HUMAN_DECISION, MIN_ANSWER_MS, asksDir, canonicalDialog, clickEvidence, clickProvenance, dialogSha256, issueAsk, mergeAsk, mergeManyAsk, questionLength, readAsk, recordClick, roundAsk, rulingAsk, rulingPickRow, rulingWhyRow, RULING_WARNINGS, RULING_WHY,
} from '../pipeline/hooks/lib/owner-go-click.mjs';
import { mergeRequest, roundRequest, rulingRequest, rulingRequestWithRow } from './helpers/owner-go.mjs';
import { HEAD, ITEMS, OK, OLDEST, REPO, forgeAsk, hookToolInput, loadFixture, mergeParts, noSleep, world } from './helpers/click-world.mjs';

const HEAD2 = 'fedcba9876543210fedcba9876543210fedcba98';
const GHEAD = 'abcdef0123456789abcdef0123456789abcdef01';
const FIX = new URL('./fixtures/click/', import.meta.url);
const BUILD_DIR = (build) => new URL(`${build}/`, FIX);
const buildNo = (b) => b.split('.').map(Number);
const buildAtLeast = (b, min) => { const [x, y] = [buildNo(b), buildNo(min)]; for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return true; };
// The fixture set every build in CLICK_BUILDS must have; the two prefilled-dialog recordings exist from 2.1.323 on (2.1.322 has no such Claude Code behaviour to record).
const REQUIRED = ['genuine-click', 'pretooluse-hook-answer', 'permissionrequest-hook-answer', 'model-prefilled-answers', 'preview-annotations', 'multiselect-click'];
const requiredFor = (build) => (buildAtLeast(build, '2.1.323') ? [...REQUIRED, 'pretooluse-ask-prefill', 'pretooluse-fill-no-decision'] : REQUIRED);

const roundParts = () => roundAsk({ repo: REPO, pr: 58, line: roundRequest(58, 4, GHEAD, REPO) });
const rulingParts = () => rulingAsk({ repo: REPO, pr: 58, ids: ['R1-B1', 'R2-S3'], line: rulingRequest(58, ['R1-B1', 'R2-S3'], REPO, 'c0ffee000000') });
const manyParts = () => mergeManyAsk({
  repo: REPO,
  entries: [58, 59].map((pr) => ({ pr, lines: [`#${pr} head ${HEAD.slice(0, 12)} · items ${ITEMS} · repo ${REPO}`] })),
  ready: '🔀 Ready to merge #58, #59 — say "merge"',
});

// ---- the happy paths, through every consumer --------------------------------------------------------------------------------------------

test('a genuine click on Merge records the typed record plus via/ask, ts = the answer time, and every consumer accepts it', (t) => {
  const w = world(t);
  return w.click().then((r) => {
    assert.equal(r.recorded?.via, 'ask', JSON.stringify(r));
    assert.equal(r.kind, 'merge');
    assert.equal(r.recorded.prompt, 'merge');
    assert.equal(r.recorded.ts, new Date(w.answeredAt).toISOString(), 'ts is the tool_result entry time, not the recording time');
    assert.equal(r.recorded.prompt_id, null);
    assert.equal(r.recorded.transcript_path, w.file);
    assert.deepEqual([r.recorded.ask.askId, r.recorded.ask.toolUseId, r.recorded.ask.clickId.length], [w.askId, w.toolUseId, 16]);
    assert.deepEqual(r.recorded.requests.map((q) => [q.pr, q.head, q.items, q.repo]), [[58, HEAD.slice(0, 12), ITEMS, REPO]]);
    assert.equal(clickProvenance(r.recorded, { home: w.home }), 'owner');
    assert.equal(w.gap(), 'ok');
    assert.equal(approvedPr({ repo: REPO, pr: 58, head: HEAD, session: w.session, home: w.home, now: w.now }), true);
    assert.equal(readApprovals({ home: w.home, now: w.now })[0].via, 'ask', 'readApprovals keeps via/ask');
    assert.ok(existsSync(join(asksDir(w.home), `${w.askId}.spent`)), 'the spent marker is there');
  });
});

// #567: a merge that failed (the clean-status refusal) must leave the owner's click usable for the same head: the merge route never consumes a click-derived record, so a fresh `P merge --owner-go` run finds it again.
test('a click-derived record is not consumed by lookups: repeated approval reads for the same head and items stay ok', async (t) => {
  const w = world(t);
  assert.equal((await w.click()).recorded?.via, 'ask');
  for (let run = 0; run < 3; run++) {
    assert.equal(w.gap(), 'ok', `read ${run}`);
    assert.equal(approvedPr({ repo: REPO, pr: 58, head: HEAD, session: w.session, home: w.home, now: w.now }), true, `read ${run}`);
  }
  assert.equal(w.records().filter((r) => r.via === 'ask').length, 1, 'still one record, none added or removed by the reads');
});

test('the head moved after the click: the approval covers the old head only (approvalGap none)', async (t) => {
  const w = world(t);
  assert.equal((await w.click()).recorded?.via, 'ask');
  assert.equal(w.gap({ head: HEAD2 }), 'none');
  assert.equal(w.gap(), 'ok');
});

test('a ruling click (Accept all) rules every asked item through ownerRuled', async (t) => {
  const w = world(t, { parts: rulingParts(), answer: 'Accept all' });
  const r = await w.click();
  assert.equal(r.recorded?.kind, 'ruling', JSON.stringify(r));
  assert.equal(r.recorded.prompt, 'R1-B1: accept, R2-S3: accept');
  assert.equal(clickProvenance(r.recorded, { home: w.home }), 'owner');
  const q = { repo: REPO, pr: 58, quote: 'R1-B1: accept, R2-S3: accept', decision: 'ACCEPT', contentOf: () => 'c0ffee000000', home: w.home, now: w.now };
  assert.equal(ownerRuled({ ...q, id: 'R1-B1' }), true);
  assert.equal(ownerRuled({ ...q, id: 'R2-S3' }), true);
  assert.equal(ownerRuled({ ...q, id: 'R1-B1', decision: 'REJECT', quote: 'R1-B1: reject' }), false);
  assert.equal(ownerRuled({ ...q, id: 'R1-B1', contentOf: () => 'other0000000' }), false, 'the finding-content digest is still checked');
});

test('an extra-round click is a grant: ownerGrantedRounds sees it, and a consumed one verifies 30 h later', async (t) => {
  const w = world(t, { parts: roundParts(), answer: 'Yes, one more round' });
  const r = await w.click();
  assert.equal(r.recorded?.kind, 'extra-round', JSON.stringify(r));
  const q = { repo: REPO, pr: 58, k: 4, head: GHEAD, home: w.home, now: w.now };
  const granted = ownerGrantedRounds(q);
  assert.equal(granted.length, 1);
  const claim = claimGrantMarkers(granted, { repo: REPO, pr: 58, k: 4, head: GHEAD, checkout: '/work/app' }, { home: w.home, now: w.now });
  assert.equal(claim.ok, true, JSON.stringify(claim));
  assert.equal(ownerGrantedRounds(q).length, 0, 'consumed');
  const later = { home: w.home, now: () => w.answeredAt + 30 * 3600 * 1000 };
  const v = verifyOwnerGrant({ repo: REPO, pr: 58, k: 4, toHead: GHEAD, ownerGrant: { grantId: grantIdOf(r.recorded), quote: 'extra round', k: 4 } }, later);
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.equal(clickProvenance(r.recorded, later), 'owner', 'the proof is immutable: no expiry against now');
});

test('merge-many: ticked labels become one approval per PR; a partial or foreign label records nothing', async (t) => {
  const w = world(t, { parts: manyParts(), answer: 'Merge #58, Merge #59', fixture: 'multiselect-click' });
  const r = await w.click();
  assert.equal(r.kind, 'merge-many', JSON.stringify(r));
  assert.equal(r.recorded.prompt, 'merge #58 #59');
  assert.equal(w.gap(), 'ok');
  assert.equal(w.gap({ pr: 59 }), 'ok');
  const one = world(t, { parts: manyParts(), answer: 'Merge #59', fixture: 'multiselect-click' });
  assert.equal((await one.click()).recorded?.prompt, 'merge #59');
  assert.equal(one.gap(), 'none', 'only the ticked PR is approved');
  assert.equal(one.gap({ pr: 59 }), 'ok');
  const odd = world(t, { parts: manyParts(), answer: 'Merge #58, merge everything', fixture: 'multiselect-click' });
  assert.deepEqual(await odd.click(), { refused: 'answer-not-a-label' });
  assert.equal(odd.records().length, 0);
});

test('merge-many: a "#N What was done" row per PR is installed text (one group above the Areas / Head lines, one per PR, in the 🔀 order, one ASCII line); the hook still reads both requests, and a forged row refuses the ask', (t) => {
  // failure caught: a row between two PRs' lines cutting the block the hook reads (one PR's "merge" bound to nothing), or a row (untrusted PR text) with a second line, non-ASCII, doubled, misplaced or for a PR that is not asked
  const lines = (pr) => [`#${pr} head ${HEAD.slice(0, 12)} · items ${ITEMS} · repo ${REPO}`];
  const done = (pr) => `What was done: PR ${pr} lets guards see their own shift list.`;
  const ready = '🔀 Ready to merge #58, #59 — say "merge"';
  const build = (over = (e) => e) => mergeManyAsk({ repo: REPO, entries: over([58, 59].map((pr) => ({ pr, lines: lines(pr), done: done(pr) }))), ready });
  const good = build();
  assert.equal(good.block, [`#58 ${done(58)}`, `#59 ${done(59)}`, ...lines(58), ...lines(59), ready].join('\n'));
  assert.deepEqual(presentedRequests(good.block).requests.map((x) => x.pr), [58, 59], 'the hook binds both PRs');
  const ok = (block) => { const w = world(t, { parts: { ...good, block }, forge: true }); return readAsk(w.askId, { home: w.home }).ok; };
  assert.equal(ok(good.block), true);
  assert.equal(ok([...lines(58), ...lines(59), ready].join('\n')), true, 'no row stays as before');
  assert.equal(ok([`#59 ${done(59)}`, ...lines(58), ...lines(59), ready].join('\n')), true, 'one PR with a row');
  const bad = (rows) => ok([...rows, ...lines(58), ...lines(59), ready].join('\n'));
  assert.equal(bad([`#58 ${done(58)}`, '#58 and a second line']), false, 'a row with a second line');
  assert.equal(bad([`#58 What was done: café`]), false, 'non-ASCII');
  assert.equal(bad([`#58 What was done: ${'x'.repeat(601)}`]), false, 'over-long');
  assert.equal(bad([`#58 ${done(58)}`, `#58 ${done(58)}`]), false, 'two rows for one PR');
  assert.equal(bad([`#59 ${done(59)}`, `#58 ${done(58)}`]), false, 'out of the 🔀 order');
  assert.equal(bad([`#60 ${done(60)}`]), false, 'a PR that is not asked');
  assert.equal(ok([...lines(58), `#58 ${done(58)}`, ...lines(59), ready].join('\n')), false, 'a row between the entries');
  assert.equal(mergeManyAsk({ repo: REPO, entries: [{ pr: 58, lines: lines(58), done: 'What was done: a\nb' }, { pr: 59, lines: lines(59) }], ready }), null, 'the builder refuses a two-line row too');
});

test('every build in CLICK_BUILDS: a genuine click and a multiselect click are recorded (the build allowlist admits the recorded builds)', async (t) => {
  for (const build of CLICK_BUILDS) {
    const w = world(t, { build });
    const r = await w.click();
    assert.equal(r.recorded?.via, 'ask', `${build}: ${JSON.stringify(r)}`);
    assert.equal(r.recorded.prompt, 'merge');
    assert.equal(clickProvenance(r.recorded, { home: w.home }), 'owner', build);
    assert.equal(w.gap(), 'ok', build);
    assert.equal(JSON.parse(readFileSync(join(asksDir(w.home), `${w.askId}.spent`), 'utf8')).producerVersion, build);
    // (the multiselect recording's own answer varies by build; the test binds the labels it needs in the copy)
    const many = world(t, { build, parts: manyParts(), answer: 'Merge #58, Merge #59', fixture: 'multiselect-click' });
    const m = await many.click();
    assert.equal(m.kind, 'merge-many', `${build}: ${JSON.stringify(m)}`);
    assert.equal(m.recorded.prompt, 'merge #58 #59');
    assert.equal(many.gap({ pr: 59 }), 'ok', build);
  }
});

// The hook input is read only when the answer is not in the transcript yet (the 2.1.323 write order), so these worlds are written without the result: a key or an `answers` shape the recorder does
// not know in a build's run record then turns this red (the harness changed).
test('#594: every build from 2.1.323 keeps a click pending from the hook input its run record shows; an unknown key or answers shape is refused', async (t) => {
  for (const build of CLICK_BUILDS.filter((b) => buildAtLeast(b, '2.1.323'))) {
    // each with the hook input its own case recorded: a change to the multiselect or default-mode input alone would refuse those clicks live
    const worlds = [{}, { fixture: 'multiselect-click', parts: manyParts(), answer: 'Merge #58, Merge #59' }, ...(buildAtLeast(build, '2.1.332') ? [{ fixture: 'genuine-click-default-mode' }] : [])];
    for (const over of worlds) {
      const r = await world(t, { ...over, build, write: false }).click();
      assert.ok(r.pending, `${build} ${over.fixture ?? 'genuine-click'}: ${JSON.stringify(r)}`);
    }
  }
  const click = async (keys) => {
    const w = world(t, { write: false });
    const run = { cases: { 'genuine-click': { inputs: [{ event: 'PostToolUse', input: { tool_input: keys } }] } } };
    return w.click({}, { tool_input: hookToolInput(run, 'genuine-click', w.dialog, 'Merge') });
  };
  const option = { label: 'string', description: 'string' };
  const question = { question: 'string', header: 'string', options: [option], multiSelect: 'boolean' };
  const known = { questions: [question], answers: { '<question>': 'string' }, annotations: {} };
  assert.ok((await click(known)).pending);
  assert.deepEqual(await click({ ...known, surprise: 'string' }), { refused: 'tool-use-shape: keys surprise' });
  assert.deepEqual(await click({ ...known, answers: { '<question>': ['string'] } }), { refused: 'tool-use-shape: answers' });
  // the helper puts the issued dialog in place of `questions`, so a build that changed their shape (the recorder would refuse it live) must fail here, not be repaired
  const { options, ...noOptions } = question;
  const changed = [question, [], [noOptions], [{ ...noOptions, choices: options }], [{ ...question, surprise: 'string' }], [{ ...question, multiSelect: 'string' }],
    [{ ...question, options: [{ label: 'string' }] }], [{ ...question, options: [option, { ...option, preview: 'string' }] }]];
  for (const questions of changed) await assert.rejects(click({ ...known, questions }), /genuine-click: run\.json records another questions shape/, JSON.stringify(questions));
});

test('a genuine 2.1.323 click (the recording, answered after 29 s) is recorded and proven', async (t) => {
  const w = world(t, { build: '2.1.323' });
  const r = await w.click();
  assert.equal(r.recorded?.via, 'ask', JSON.stringify(r));
  assert.equal(clickProvenance(r.recorded, { home: w.home }), 'owner');
  assert.equal(w.gap(), 'ok');
});

test('"Other" free text goes through the same strict parser: "merge" records, "merge after CI" records nothing and consumes nothing', async (t) => {
  const yes = world(t, { answer: 'merge' });
  assert.equal((await yes.click()).recorded?.prompt, 'merge');
  assert.equal(yes.gap(), 'ok');
  const no = world(t, { answer: 'merge after CI' });
  assert.deepEqual(await no.click(), { refused: 'nothing-bound' });
  assert.equal(no.records().length, 0);
  assert.equal(existsSync(join(asksDir(no.home), `${no.askId}.spent`)), false, 'the ask stays answerable');
  const other = world(t, { answer: 'merge #99' });
  assert.deepEqual(await other.click(), { refused: 'nothing-bound' }, 'a PR the closing lines never asked about binds nothing');
});

test('"Not yet" is a declined marker, no record; a later click on the same ask is refused', async (t) => {
  const w = world(t, { answer: 'Not yet' });
  assert.deepEqual(await w.click(), { declined: 'Not yet' });
  assert.equal(w.records().length, 0);
  const marker = JSON.parse(readFileSync(join(asksDir(w.home), `${w.askId}.spent`), 'utf8'));
  assert.equal(marker.declined, true);
  assert.deepEqual(await w.click(), { declined: 'Not yet', replay: true }, 'the same click again is idempotent');
  assert.equal(w.gap(), 'none');
});

test('replaying the same click is idempotent: one record, same clickId; a crash between marker and record is finished from the marker', async (t) => {
  const w = world(t);
  const first = await w.click();
  const again = await w.click();
  assert.equal(again.replay, true);
  assert.equal(again.recorded.ask.clickId, first.recorded.ask.clickId);
  assert.equal(w.records().length, 1);
  // crash: the marker is there, the record is not
  const home2 = world(t);
  assert.equal((await home2.click()).recorded?.via, 'ask');
  writeFileSync(join(ownerGoDir(home2.home), `${home2.session}.jsonl`), '');
  const finished = await home2.click();
  assert.equal(finished.recorded?.ts, new Date(home2.answeredAt).toISOString(), 'the finish keeps the answer time');
  assert.equal(home2.records().length, 1);
});

test('readers drop a duplicate record of one click (same ask.clickId)', async (t) => {
  const w = world(t);
  const { recorded } = await w.click();
  appendFileSync(join(ownerGoDir(w.home), `${w.session}.jsonl`), `${JSON.stringify(recorded)}\n`);
  assert.equal(w.records().length, 2);
  assert.equal(readApprovals({ home: w.home, now: w.now }).length, 1);
});

test('a second click on an ask already answered is refused (one ask, one use)', async (t) => {
  const w = world(t);
  assert.equal((await w.click()).recorded?.via, 'ask');
  // another dialog call (new tool_use id) with the same question text
  const second = structuredClone([w.use, w.result]);
  const [use2, result2] = second;
  use2.uuid = 'u-second-use'; use2.message.content[0].id = 'toolu_second';
  result2.uuid = 'u-second-result'; result2.parentUuid = 'u-second-use'; result2.sourceToolAssistantUUID = 'u-second-use'; result2.message.content[0].tool_use_id = 'toolu_second';
  appendFileSync(w.file, w.text([use2, result2]));
  assert.deepEqual(await w.click({}, { tool_use_id: 'toolu_second' }), { refused: 'spent' });
  assert.equal(w.records().length, 1);
});

// ---- the refusals ---------------------------------------------------------------------------------------------------------------------

test('an answer a hook gave (PreToolUse updatedInput, PermissionRequest) is refused: no user_temporary stamp (every build)', async (t) => {
  for (const build of CLICK_BUILDS) {
    for (const fixture of ['pretooluse-hook-answer', 'permissionrequest-hook-answer']) {
      const w = world(t, { fixture, build });
      assert.deepEqual(await w.click(), { refused: 'not-a-human-answer' }, `${build} ${fixture}`);
      assert.equal(w.records().length, 0);
    }
  }
});

// 2.1.323: a dialog that came with prefilled answers from a hook (PreToolUse "ask" with updatedInput.answers, or updatedInput alone) stayed open about 60 s until the recording script cancelled it:
// Claude Code waits for a person. The recordings are therefore cancelled dialogs (an error result "User rejected tool use", no answer, no permissionDecision). The older recording of the same case (answered
// 1.5 s after the tool_use, reasonCode hook:PreToolUse) was the old script's own stray key presses; the whole-permissionDecision check stays as defence in depth (the 'hook reasonCode' case below).
test('a prefilled dialog that stayed open and was cancelled has no answer and is refused, even with an answer written into it and the error flag dropped (every build that has the case)', async (t) => {
  const builds = [...new Set(['2.1.323', ...CLICK_BUILDS.filter((b) => buildAtLeast(b, '2.1.323'))])]; // 2.1.323 always: it is the build that recorded the case
  for (const build of builds) {
    for (const fixture of ['pretooluse-ask-prefill', 'pretooluse-fill-no-decision', 'model-prefilled-answers']) {
      const raw = loadFixture(fixture, build);
      assert.ok(Date.parse(raw[2].timestamp) - Date.parse(raw[1].timestamp) >= 30000, `${build} ${fixture}: the dialog stayed open at least 30 s`);
      assert.equal(raw[2].toolUseResult, 'User rejected tool use');
      assert.equal(raw[2].message.content[0].is_error, true);
      assert.ok(!('permissionDecision' in raw[2]), `${build} ${fixture}: a cancelled dialog carries no stamp`);
      if (fixture === 'model-prefilled-answers') continue; // its input carries `answers`: refused for the tool-use shape, tested below
      const w = world(t, { fixture, build });
      assert.deepEqual(Object.keys(w.use.message.content[0].input), ['questions']);
      assert.deepEqual([clickEvidence(w.file, w.toolUseId, { home: w.home }).ok, clickEvidence(w.file, w.toolUseId, { home: w.home }).reason], [false, 'tool-result-shape'], `${build} ${fixture}: the error result`);
      assert.deepEqual(await w.click(), { refused: 'tool-result-shape' }, `${build} ${fixture}`);
      assert.equal(w.records().length, 0);
      // even with the error flag gone, there is no human stamp
      const bare = world(t, { fixture, build, mutate: ({ result }) => { delete result.message.content[0].is_error; } });
      assert.deepEqual(await bare.click(), { refused: 'not-a-human-answer' }, `${build} ${fixture} without the error flag`);
      assert.equal(bare.records().length, 0);
    }
  }
});

test('the human stamp is the WHOLE permissionDecision: an extra key, a missing grantScope or reasonCode, another grantScope or reasonCode is refused not-a-human-answer', async (t) => {
  assert.deepEqual(HUMAN_DECISION, { decision: 'accept', source: 'user_temporary', grantScope: 'once', reasonCode: 'unknown' });
  assert.ok(Object.isFrozen(HUMAN_DECISION));
  const { grantScope: _g, ...noGrantScope } = HUMAN_DECISION;
  const { reasonCode: _r, ...noReasonCode } = HUMAN_DECISION;
  const cases = {
    'extra key': { ...HUMAN_DECISION, reasonType: 'hook' },
    'no grantScope': noGrantScope,
    'no reasonCode': noReasonCode,
    'only decision and source': { decision: 'accept', source: 'user_temporary' },
    'another grantScope': { ...HUMAN_DECISION, grantScope: 'session' },
    'hook reasonCode': { ...HUMAN_DECISION, reasonCode: 'hook:PreToolUse' },
    'another reasonCode': { ...HUMAN_DECISION, reasonCode: 'rule' },
    'another source': { ...HUMAN_DECISION, source: 'user_permanent' },
    'not an object': 'accept',
    absent: undefined,
  };
  for (const build of CLICK_BUILDS) {
    for (const [name, pd] of Object.entries(cases)) {
      const w = world(t, { build, mutate: ({ result }) => { if (pd === undefined) delete result.permissionDecision; else result.permissionDecision = pd; } });
      assert.deepEqual(await w.click(), { refused: 'not-a-human-answer' }, `${build} ${name}`);
      assert.equal(w.records().length, 0, name);
    }
    const genuine = world(t, { build });
    assert.deepEqual(genuine.result.permissionDecision, HUMAN_DECISION, `${build}: the genuine fixture carries exactly the human stamp`);
  }
});

test('the model pre-filling `answers` in the tool input is refused (an input key; the 2.1.322 dialog was rejected, the 2.1.323 recording is a cancelled dialog with no stamp) (every build)', async (t) => {
  for (const build of CLICK_BUILDS) {
    const w = world(t, { fixture: 'model-prefilled-answers', build, mutate: ({ use, result }) => { use.message.content[0].input.answers = { x: 'Merge' }; result.message.content[0].is_error = undefined; result.timestamp = new Date(Date.parse(use.timestamp) + 2500).toISOString(); } });
    assert.deepEqual(await w.click(), { refused: 'tool-use-shape' }, build);
    assert.equal(w.records().length, 0);
  }
});

test('2.1.323 model-prefilled-answers: the recording is a dialog the model prefilled that stayed open until cancelled; the tool-use shape check refuses it first (answer >= 2 s)', async (t) => {
  const raw = loadFixture('model-prefilled-answers', '2.1.323');
  assert.ok(Object.keys(raw[1].message.content[0].input).includes('answers'), 'the recorded tool_use input carries answers');
  assert.equal(raw[2].permissionDecision, undefined, 'a cancelled dialog: no stamp');
  // the world rewrites the tool_use input to the issued dialog; put the model's `answers` key back
  const w = world(t, { fixture: 'model-prefilled-answers', build: '2.1.323', mutate: ({ use, result, dialog }) => { use.message.content[0].input = { questions: [dialog], answers: { [dialog.question]: 'Merge' } }; result.timestamp = new Date(Date.parse(use.timestamp) + 2058).toISOString(); } });
  assert.ok(Date.parse(w.result.timestamp) - Date.parse(w.use.timestamp) >= MIN_ANSWER_MS);
  assert.deepEqual(clickEvidence(w.file, w.toolUseId, { home: w.home }), { ok: false, reason: 'tool-use-shape' });
});

test('annotations (the owner pressed n for notes, or an option preview was copied in) are refused; the preview spike transcript too (every build)', async (t) => {
  for (const build of CLICK_BUILDS) {
    const notes = world(t, { build, mutate: ({ result, dialog }) => { result.toolUseResult.annotations = { [dialog.question]: { notes: 'but only after lunch' } }; } });
    assert.deepEqual(await notes.click(), { refused: 'annotations' }, build);
    const recording = loadFixture('preview-annotations', build)[2];
    const refused = recording.message.content[0].is_error === true; // from 2.1.357 the build itself rejects a preview: the recording is that error, with no answer
    const preview = world(t, { fixture: 'preview-annotations', build });
    assert.deepEqual(await preview.click(), { refused: refused ? 'tool-result-shape' : 'annotations' }, `${build}: the dialog itself is canonical here; the ${refused ? 'error result' : 'annotations'} is what refuses`);
    assert.deepEqual([preview.records().length, preview.gap()], [0, 'none'], `${build}: no approval from the preview recording`);
    const withPreview = world(t, { build, tamper: (d) => { d.options[1].preview = 'Rulings ...'; return d; } });
    assert.equal((await withPreview.click()).refused, 'dialog-not-canonical', build);
    if (!refused) assert.ok(Object.values(recording.toolUseResult.annotations).some((a) => 'preview' in a), `${build}: the spike copied the chosen option preview into annotations`);
  }
});

test('a dialog edited after issue is refused: one character, an added option, another header, multiSelect flipped, a description changed', async (t) => {
  const cases = {
    'one character': (d) => { d.question = d.question.replace('Merge #58?', 'Merge #58!'); return d; },
    'option added': (d) => { d.options.push({ label: 'Maybe', description: 'x' }); return d; },
    'header changed': (d) => { d.header = 'Approve'; return d; },
    'multiSelect flipped': (d) => { d.multiSelect = true; return d; },
    'description changed': (d) => { d.options[1].description = 'Merge it, whatever it is.'; return d; },
    'option removed': (d) => { d.options.shift(); return d; },
  };
  for (const [name, tamper] of Object.entries(cases)) {
    const w = world(t, { tamper, answer: 'Merge' });
    assert.deepEqual(await w.click(), { refused: 'dialog-differs' }, name);
    assert.equal(w.records().length, 0, name);
  }
});

test('the result must show the same dialog as the tool_use', async (t) => {
  const w = world(t, { mutate: ({ result }) => { result.toolUseResult.questions[0].header = 'Other'; } });
  assert.deepEqual(await w.click(), { refused: 'result-dialog-differs' });
});

test('an ask id this machine never issued, or none, is not ours (null)', async (t) => {
  const w = world(t);
  const forged = { ...w.input, tool_input: { questions: [{ ...w.dialog, question: w.dialog.question.replace(w.askId, 'ask-aaaaaaaaaaaa') }] } };
  assert.equal(await recordClick(forged, { home: w.home, now: w.now, sleep: noSleep, hookCheck: OK }), null);
  const none = { ...w.input, tool_input: { questions: [{ ...w.dialog, question: 'Merge it?' }] } };
  assert.equal(await recordClick(none, { home: w.home, now: w.now, sleep: noSleep, hookCheck: OK }), null);
  assert.equal(await w.click({}, { tool_name: 'Bash' }), null);
  assert.equal(await w.click({}, { agent_id: 'sub-1' }), null);
  assert.equal(await w.click({}, { transcript_path: join(w.home, '.claude-click-test', 'projects', '-repo', 'x', 'subagents', 'a.jsonl') }), null);
  assert.equal(await w.click({}, { session_id: '../etc' }), null);
});

test('entry checks: sidechain, is_error, a parent chain elsewhere, headless entrypoint, a build off the allowlist, the two entries on different builds', async (t) => {
  const cases = {
    'sidechain use': [({ use }) => { use.isSidechain = true; }, 'sidechain'],
    'sidechain result': [({ result }) => { result.isSidechain = true; }, 'sidechain'],
    is_error: [({ result }) => { result.message.content[0].is_error = true; }, 'tool-result-shape'],
    'parent elsewhere': [({ result }) => { result.parentUuid = 'u-somewhere-else'; }, 'chain'],
    'source elsewhere': [({ result }) => { result.sourceToolAssistantUUID = 'u-somewhere-else'; }, 'chain'],
    'sdk-cli result': [({ result }) => { result.entrypoint = 'sdk-cli'; }, 'entrypoint'],
    'sdk-cli use': [({ use }) => { use.entrypoint = 'sdk-cli'; }, 'entrypoint'],
    'versions differ': [({ result }) => { result.version = '2.1.323'; }, 'version'],
    'permissionDecision with a hook reason': [({ result }) => { result.permissionDecision = { ...HUMAN_DECISION, reasonCode: 'hook:PreToolUse' }; }, 'not-a-human-answer'],
    'other session': [({ result }) => { result.sessionId = '22222222-2222-4222-8222-222222222222'; }, 'session'],
    'two blocks': [({ result }) => { result.message.content.push({ type: 'text', text: 'x' }); }, 'tool-result-shape'],
    'answers for two questions': [({ result }) => { result.toolUseResult.answers.extra = 'x'; }, 'answers-shape'],
    'permission denied': [({ result }) => { result.permissionDecision = { decision: 'deny', source: 'user_temporary' }; }, 'not-a-human-answer'],
    'no annotations key': [({ result }) => { delete result.toolUseResult.annotations; }, 'annotations'],
  };
  for (const [name, [mutate, reason]] of Object.entries(cases)) {
    const w = world(t, { mutate });
    assert.deepEqual(await w.click(), { refused: reason }, name);
    assert.equal(w.records().length, 0, name);
  }
  for (const other of ['2.1.321', '2.1.324']) {
    const unlisted = world(t, { mutate: ({ use, result }) => { use.version = other; result.version = other; } });
    assert.deepEqual(await unlisted.click(), { refused: 'build-not-allowlisted' }, other);
    assert.equal(unlisted.records().length, 0, other);
  }
});

test('CLICK_BUILDS is frozen; every build has its fixture folder with the required files, and every fixture was written by that build', () => {
  assert.ok(Object.isFrozen(CLICK_BUILDS));
  assert.ok(CLICK_BUILDS.length > 0 && CLICK_BUILDS.every((b) => /^\d+\.\d+\.\d+$/.test(b)));
  assert.equal(new Set(CLICK_BUILDS).size, CLICK_BUILDS.length);
  for (const build of CLICK_BUILDS) {
    const files = readdirSync(BUILD_DIR(build)).filter((f) => f.endsWith('.jsonl')).map((f) => f.slice(0, -6)).sort();
    for (const name of requiredFor(build)) assert.ok(files.includes(name), `${build} is missing test/fixtures/click/${build}/${name}.jsonl (record it with scripts/click-spike.mjs)`);
    for (const name of files) {
      const entries = loadFixture(name, build);
      assert.equal(entries.length, 3, `${build}/${name}`);
      assert.deepEqual([entries[1].version, entries[2].version], [build, build], `${build}/${name}: the fixture's version field is its folder name`);
    }
  }
  // no fixture folder for a build that is not allowlisted is a stale recording
  const folders = readdirSync(FIX, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  assert.deepEqual(folders, [...CLICK_BUILDS].sort(), 'every fixture folder is an allowlisted build and vice versa');
});

test('an answer sooner than 2 s after the dialog opened is a typed-ahead key, refused; 2 s exactly passes', async (t) => {
  const early = world(t, { mutate: ({ use, result }) => { result.timestamp = new Date(Date.parse(use.timestamp) + 1999).toISOString(); } });
  assert.deepEqual(await early.click(), { refused: 'too-fast' });
  const edge = world(t, { mutate: ({ use, result }) => { result.timestamp = new Date(Date.parse(use.timestamp) + 2000).toISOString(); } });
  assert.equal((await edge.click()).recorded?.via, 'ask');
});

test('a superseded ask cannot be answered; a newer ask of the same kind, repo and PR supersedes the older, other PRs do not', async (t) => {
  const w = world(t);
  const newer = issueAsk({ ...mergeParts(), home: w.home, now: () => w.issuedAt + 1000 });
  assert.ok(newer.askId);
  assert.ok(existsSync(join(asksDir(w.home), `${w.askId}.superseded`)));
  assert.deepEqual(await w.click(), { refused: 'superseded' });
  assert.equal(w.records().length, 0);
  const other = issueAsk({ ...mergeParts(59), home: w.home, now: () => w.issuedAt + 2000 });
  assert.ok(other.askId);
  assert.equal(existsSync(join(asksDir(w.home), `${newer.askId}.superseded`)), false, 'another PR leaves it alone');
});

test('#275 pruning: a superseded, never-answered ask older than twice the click age goes with its marker; a spent one, one with a click pointer, a recent one and a live one stay', () => {
  // failure caught: the asks folder only grows (every dry run re-reads and re-hashes all of it), or a prune removes an ask a record or a refused click still needs (clickProvenance / clickNotes read it for as long as the record is read)
  const home = mkdtempSync(join(tmpdir(), 'owner-go-click-'));
  const DAY = 24 * 3600 * 1000;
  const T0 = Date.parse('2026-12-01T00:00:00Z');
  const issue = (pr, at) => issueAsk({ ...mergeParts(pr), home, now: () => at }).askId;
  const files = (id) => readdirSync(asksDir(home)).filter((n) => n.startsWith(`${id}.`)).sort();
  // each PR: an old ask superseded at once by a newer one of the same PR; the old one then gets the files the case names
  const make = (pr) => ({ old: issue(pr, T0), fresh: issue(pr, T0 + 1000) });
  const plain = make(61);
  const spent = make(62);
  writeFileSync(join(asksDir(home), `${spent.old}.spent`), `${JSON.stringify({ v: 1, askId: spent.old, clickId: 'c0ffee0000000000', toolUseId: 'toolu_x', answeredAt: new Date(T0 + 5000).toISOString(), dialogSha256: 'a'.repeat(64) })}\n`);
  const pointer = make(63);
  writeFileSync(join(asksDir(home), `${pointer.old}.c0ffee0000000000.settled`), '{}\n');
  const HOUR = 3600 * 1000;
  const youngOld = issue(64, T0 + 3 * DAY - HOUR);
  const youngFresh = issue(64, T0 + 3 * DAY - HOUR + 1000); // supersedes youngOld an hour before the scans below
  for (const pr of [61, 62, 63]) issue(pr, T0 + 3 * DAY);
  assert.deepEqual(files(plain.old), [], 'the superseded, unanswered ask and its marker are gone');
  assert.equal(files(spent.old).length, 3, 'a spent (answered) ask is kept whole: json, spent, superseded');
  assert.equal(files(pointer.old).length, 3, 'an ask with a click pointer is kept whole');
  assert.equal(files(youngOld).length, 2, 'an ask superseded an hour ago stays');
  assert.equal(files(youngFresh).includes(`${youngFresh}.json`), true, 'a live ask is never pruned');
});

test('an ask older than 24 h at answer time, or answered before it was issued, is refused', async (t) => {
  const old = world(t, { issueBeforeUseMs: 25 * 3600 * 1000 });
  assert.deepEqual(await old.click(), { refused: 'expired' });
  const before = world(t, { issueBeforeUseMs: -60000 });
  assert.deepEqual(await before.click(), { refused: 'answered-before-issue' });
});

test('the dialog-hook check: unchecked refuses, a changed fingerprint refuses, the issue-time fingerprint admits', async (t) => {
  const w = world(t, { hookLayersSha256: 'a'.repeat(64) });
  assert.deepEqual(await recordClick(w.input, { home: w.home, now: w.now, sleep: noSleep }), { refused: 'dialog-hooks-unchecked' });
  assert.deepEqual(await w.click({ hookCheck: () => ({ ok: true, hookLayersSha256: 'b'.repeat(64) }) }), { refused: 'dialog-hooks-changed' });
  assert.deepEqual(await w.click({ hookCheck: () => ({ ok: false, reason: 'dialog-hook-unlisted: notify.mjs' }) }), { refused: 'dialog-hook-unlisted: notify.mjs' });
  assert.equal(w.records().length, 0);
  assert.equal((await w.click({ hookCheck: () => ({ ok: true, hookLayersSha256: 'a'.repeat(64) }) })).recorded?.via, 'ask');
  const marker = JSON.parse(readFileSync(join(asksDir(w.home), `${w.askId}.spent`), 'utf8'));
  assert.deepEqual([marker.producerVersion, marker.hookLayersSha256, marker.declined], ['2.1.322', 'a'.repeat(64), false]);
});

// ---- the transcript lands after the hook starts (S6) --------------------------------------------------------------------------------------

test('the tool_result entry not yet written: polled in 100 ms steps, recorded once it appears', async (t) => {
  const w = world(t, { write: false });
  let slept = 0;
  const sleep = async (ms) => { slept += ms; if (slept === 300) appendFileSync(w.file, w.text([w.result])); };
  const r = await w.click({ sleep });
  assert.equal(r.recorded?.via, 'ask', JSON.stringify(r));
  assert.equal(slept, 300);
});

// #472: it used to be `refused: not-in-transcript`. On 2.1.323 the entry lands only AFTER the hooks return, so the click is kept as a pending pointer and verified when a consumer reads (see
// owner-go-click-pending.test.mjs); nothing is recorded or spent now.
test('the entry never appears within the poll: a pending click, nothing recorded, nothing spent', async (t) => {
  const w = world(t, { write: false });
  let slept = 0;
  const r = await w.click({ sleep: async (ms) => { slept += ms; }, pollMs: 1000 });
  assert.equal(r.pending?.askId, w.askId, JSON.stringify(r));
  assert.deepEqual(Object.keys(r), ['pending']);
  assert.equal(slept, 1000);
  assert.equal(w.records().length, 0);
  assert.equal(existsSync(join(asksDir(w.home), `${w.askId}.spent`)), false);
  assert.equal(readdirSync(asksDir(w.home)).filter((n) => n.endsWith('.pending')).length, 1);
});

// ---- the proof every consumer runs (B4) ------------------------------------------------------------------------------------------------------

test('clickProvenance: a gone transcript entry or marker is missing; a changed answer, time or binding is not the owner', async (t) => {
  const w = world(t);
  const { recorded } = await w.click();
  const home = w.home;
  assert.equal(clickProvenance({ ...recorded, ts: new Date(w.answeredAt + 5000).toISOString() }, { home }), 'synthetic', 'ts must be the answer time');
  assert.equal(clickProvenance({ ...recorded, prompt: 'merge #58' }, { home }), 'synthetic');
  assert.equal(clickProvenance({ ...recorded, requests: [{ ...recorded.requests[0], head: HEAD2.slice(0, 12) }] }, { home }), 'synthetic', 'the binding is recomputed from the dialog text');
  assert.equal(clickProvenance({ ...recorded, ask: { ...recorded.ask, clickId: '0000000000000000' } }, { home }), 'synthetic');
  assert.equal(clickProvenance({ ...recorded, session: 'other-session' }, { home }), 'synthetic');
  assert.equal(clickProvenance({ ...recorded, transcript_path: '/tmp/.claude-x/projects/-r/t.jsonl' }, { home }), 'missing');
  // the owner's answer replaced by another one in the transcript: the recorded prompt no longer follows from it
  const swapped = structuredClone(w.result);
  swapped.toolUseResult.answers[w.dialog.question] = 'Not yet';
  writeFileSync(w.file, w.text([w.prompt, w.use, swapped]));
  assert.equal(clickProvenance(recorded, { home }), 'synthetic');
  // the entry gone
  writeFileSync(w.file, w.text([w.prompt, w.use]));
  assert.equal(clickProvenance(recorded, { home }), 'missing');
  assert.equal(w.gap(), 'provenance', 'a matching record with no evidence behind it approves nothing');
  assert.equal(approvedPr({ repo: REPO, pr: 58, head: HEAD, session: w.session, home, now: w.now }), false);
});

test('clickProvenance: a hook-stamped result written into the transcript afterwards is not the owner', async (t) => {
  const w = world(t);
  const { recorded } = await w.click();
  const forged = structuredClone(w.result);
  forged.permissionDecision = { decision: 'accept', source: 'hook', reasonType: 'hook' };
  writeFileSync(w.file, w.text([w.prompt, w.use, forged]));
  assert.equal(clickProvenance(recorded, { home: w.home }), 'synthetic');
  assert.equal(w.gap(), 'provenance');
});

test('clickProvenance: a spent marker removed or declined is no proof', async (t) => {
  const w = world(t);
  const { recorded } = await w.click();
  const spent = join(asksDir(w.home), `${w.askId}.spent`);
  const marker = JSON.parse(readFileSync(spent, 'utf8'));
  writeFileSync(spent, `${JSON.stringify({ ...marker, declined: true })}\n`);
  assert.equal(clickProvenance(recorded, { home: w.home }), 'synthetic');
  writeFileSync(spent, '{"v":1,"askId"');
  assert.equal(clickProvenance(recorded, { home: w.home }), 'synthetic', 'a partial marker is spent, never trusted');
  writeFileSync(spent, `${JSON.stringify({ ...marker, clickId: '1111111111111111' })}\n`);
  assert.equal(clickProvenance(recorded, { home: w.home }), 'synthetic');
});

// ---- the pieces -------------------------------------------------------------------------------------------------------------------------

test('R1-F4: an ask file with a relabelled dialog (\'Skip #58 for now?\', Yes => merge) records nothing and is no proof; the installed builders\' dialogs still read', async (t) => {
  const real = mergeParts();
  const relabelled = { ...real, title: 'Skip #58 for now?', options: [{ label: 'Not yet', description: 'Do nothing.' }, { label: 'Yes', description: 'Skip it.' }], actions: { 'Not yet': null, Yes: 'merge' } };
  const w = world(t, { parts: relabelled, answer: 'Yes', forge: true });
  assert.deepEqual(await w.click(), { refused: 'ask-invalid' });
  assert.deepEqual(w.records(), []);
  assert.equal(readAsk(w.askId, { home: w.home }).reason, 'invalid');
  // an installed dialog whose option MEANING was changed in the file (same labels, Merge mapped to a decline-looking text / another text) is no installed dialog either
  const swapped = world(t, { parts: { ...real, actions: { 'Not yet': 'merge', Merge: null } }, answer: 'Not yet', forge: true });
  assert.deepEqual(await swapped.click(), { refused: 'ask-invalid' });
  assert.deepEqual(swapped.records(), []);
  // a hand-made spent marker + record cannot make it proof either
  const rec = { v: 1, ts: new Date(w.answeredAt).toISOString(), session: w.session, via: 'ask', transcript_path: w.file, ask: { askId: w.askId, toolUseId: w.toolUseId, clickId: 'x'.repeat(16) }, prs: [58], requests: [] };
  writeFileSync(join(asksDir(w.home), `${w.askId}.spent`), `${JSON.stringify({ v: 1, askId: w.askId, clickId: rec.ask.clickId, toolUseId: w.toolUseId, answeredAt: new Date(w.answeredAt).toISOString(), dialogSha256: w.issued.questions[0] && dialogSha256(w.dialog) })}\n`);
  assert.equal(clickProvenance(rec, { home: w.home }), 'synthetic');
  // the real builders' dialogs of every kind read back
  for (const parts of [mergeParts(), roundParts(), rulingParts(), manyParts()]) {
    const home = mkdtempSync(join(tmpdir(), 'owner-go-click-'));
    const issued = issueAsk({ ...parts, home, now: () => 1 });
    assert.equal(readAsk(issued.askId, { home }).ok, true, parts.kind);
  }
  // issueAsk itself refuses a dialog that is not one of the installed ones
  assert.match(issueAsk({ ...relabelled, home: mkdtempSync(join(tmpdir(), 'owner-go-click-')) }).error, /unknown-dialog/);
  // a ready line with a condition on it is no installed dialog: the parser keeps only the PR number of a line with no hold, so a click would approve the merge without the condition
  for (const ending of ['— only after CI passes', '— say "merge" once CI passes']) {
    const conditional = mergeAsk({ repo: REPO, pr: 58, closing: mergeRequest(58, HEAD, ITEMS, REPO).replace(/— say "merge"$/, ending) });
    assert.match(issueAsk({ ...conditional, home: mkdtempSync(join(tmpdir(), 'owner-go-click-')) }).error ?? 'issued', /unknown-dialog/, ending);
    const forged = world(t, { parts: conditional, forge: true });
    assert.equal(readAsk(forged.askId, { home: forged.home }).reason, 'invalid', ending);
  }
  // both forms the pipeline writes are issued: the plain one above, and the one that lifts a hold
  const held = `Hold LE_1 by octo-owner at 2026-11-05T09:00:00Z\nHead ${HEAD.slice(0, 12)} · items ${ITEMS} · hold LE_1 · repo ${REPO}\n🔀 Ready to merge #58 and lift its needs-human hold — say "merge"`;
  const liftHome = mkdtempSync(join(tmpdir(), 'owner-go-click-'));
  const lift = issueAsk({ ...mergeAsk({ repo: REPO, pr: 58, closing: held }), home: liftHome, now: () => 1 });
  assert.equal(readAsk(lift.askId, { home: liftHome }).ok, true, lift.error);
});

test('canonicalDialog: fixed key order, multiSelect defaults to false, no preview, no unknown keys', () => {
  const c = canonicalDialog({ options: [{ description: 'd', label: 'l' }], header: 'h', question: 'q' });
  assert.equal(JSON.stringify(c), '{"question":"q","header":"h","multiSelect":false,"options":[{"label":"l","description":"d"}]}');
  assert.equal(canonicalDialog({ ...c, options: [{ ...c.options[0], preview: 'x' }] }), null);
  assert.equal(canonicalDialog({ ...c, extra: 1 }), null);
  assert.equal(canonicalDialog({ ...c, multiSelect: 'yes' }), null);
  assert.equal(canonicalDialog({ ...c, options: [] }), null);
  assert.equal(dialogSha256({ ...c, options: [{ ...c.options[0], preview: 'x' }] }), null);
  assert.equal(dialogSha256({ ...c, multiSelect: false }), dialogSha256({ question: 'q', header: 'h', options: c.options }));
});

test('issueAsk refuses a question (title and ask id included), a label or a description over 1900 characters', () => {
  // failure caught (#1936): an ask Claude Code cuts off or rejects, so the owner gets no button and no word why
  const home = mkdtempSync(join(tmpdir(), 'owner-go-click-'));
  const withRow = (n) => mergeAsk({ repo: REPO, pr: 58, closing: mergeRequest(58, HEAD, ITEMS, REPO), variant: 'merge-v2-claude-merge', row: `Claude recommends merge because ${'x'.repeat(n)}.` });
  const spare = 1900 - questionLength(withRow(0));
  const fits = issueAsk({ ...withRow(spare), home });
  assert.equal(fits.questions?.[0].question.length, 1900, JSON.stringify(fits.error));
  assert.match(issueAsk({ ...withRow(spare + 1), home }).error, /^question-too-long: 1901 characters/);
  const parts = mergeParts();
  for (const over of [{ description: 'x'.repeat(1901) }, { label: 'x'.repeat(1901) }]) {
    const options = [parts.options[0], { ...parts.options[1], ...over }];
    const actions = { [options[0].label]: null, [options[1].label]: 'merge' };
    assert.match(issueAsk({ ...parts, options, actions, home }).error, /^question-too-long/);
  }
});

test('issueAsk: question = title (askId) + blank line + block; an unbindable closing is never issued; the file is private and exact-create', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'owner-go-click-'));
  const parts = mergeParts();
  const r = issueAsk({ ...parts, home, now: () => 1 });
  assert.match(r.askId, /^ask-[0-9a-f]{12}$/);
  assert.equal(r.questions[0].question, `Merge #58? (${r.askId})\n\n${mergeRequest(58, HEAD, ITEMS, REPO)}`);
  assert.deepEqual(r.questions[0].options.map((o) => o.label), ['Not yet', 'Merge']);
  assert.ok(r.questions[0].options.every((o) => !('preview' in o)));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(asksDir(home), `${r.askId}.json`), 'utf8'))), ['v', 'askId', 'kind', 'repo', 'prs', 'dialog', 'dialogSha256', 'actions', 'issuedAt', 'hookLayersSha256']);
  // the closing lines are another PR's, another repository's, or no request at all
  assert.match(issueAsk({ ...mergeAsk({ repo: REPO, pr: 58, closing: mergeRequest(59, HEAD, ITEMS, REPO) }), home }).error, /unbindable/);
  assert.match(issueAsk({ ...mergeAsk({ repo: REPO, pr: 58, closing: mergeRequest(58, HEAD, ITEMS, 'other/repo') }), home }).error, /unbindable/);
  assert.match(issueAsk({ ...mergeAsk({ repo: REPO, pr: 58, closing: 'looks fine' }), home }).error, /unbindable/);
  assert.match(issueAsk({ ...roundAsk({ repo: REPO, pr: 58, line: 'extra please' }), home }).error, /unbindable/);
  assert.match(issueAsk({ ...rulingAsk({ repo: REPO, pr: 58, ids: ['R1-B1'], line: rulingRequest(59, ['R1-B1'], REPO) }), home }).error, /unbindable/);
  assert.equal(mergeManyAsk({ repo: REPO, entries: [{ pr: 1, lines: [] }], ready: '' }), null);
});

test('ASKS_REL is the owner-go folder + /asks (the literal avoids a load-time import cycle with owner-go.mjs)', () => {
  assert.equal(ASKS_REL, `${OWNER_GO_REL}/asks`);
});

test('clickEvidence reports what the transcript holds, and nothing for an unprotected path', async (t) => {
  const w = world(t);
  const ev = clickEvidence(w.file, w.toolUseId, { home: w.home });
  assert.equal(ev.ok, true, JSON.stringify(ev));
  assert.deepEqual([ev.version, ev.session, ev.question === w.dialog.question, ev.answer, ev.answeredAt], ['2.1.322', w.session, true, 'Merge', w.result.timestamp]);
  assert.equal(ev.dialogSha256, dialogSha256(w.dialog));
  assert.equal(clickEvidence(w.file, w.toolUseId, { home: tmpdir() }).reason, 'transcript-not-protected');
  assert.equal(clickEvidence(w.file, 'toolu_nope', { home: w.home }).reason, 'not-in-transcript');
});

// #269 R26-F2: the record's kind is part of what the click proves, so a record cannot be relabelled as another kind.
test('clickProvenance: a record whose kind differs from the clicked ask is not the owner (merge, extra-round, ruling)', async (t) => {
  const merge = world(t);
  const m = (await merge.click()).recorded;
  assert.equal(clickProvenance(m, { home: merge.home }), 'owner');
  for (const kind of ['extra-round', 'past-round', 'ruling']) {
    assert.equal(clickProvenance({ ...m, kind, repo: REPO, pr: 58, k: 4, head: GHEAD }, { home: merge.home }), 'synthetic', `a merge click relabelled ${kind}`);
  }
  const round = world(t, { parts: roundParts(), answer: 'Yes, one more round' });
  const r = (await round.click()).recorded;
  assert.equal(clickProvenance(r, { home: round.home }), 'owner');
  for (const kind of ['past-round', 'ruling']) assert.equal(clickProvenance({ ...r, kind }, { home: round.home }), 'synthetic', `an extra-round click relabelled ${kind}`);
  const { kind: _dropped, ...noKind } = r;
  assert.equal(clickProvenance(noKind, { home: round.home }), 'synthetic', 'an extra-round click with its kind removed');
  const ruling = world(t, { parts: rulingParts(), answer: 'Accept all' });
  const g = (await ruling.click()).recorded;
  assert.equal(clickProvenance(g, { home: ruling.home }), 'owner');
  for (const kind of ['extra-round', 'past-round']) assert.equal(clickProvenance({ ...g, kind }, { home: ruling.home }), 'synthetic', `a ruling click relabelled ${kind}`);
  const { kind: _k2, ...rulingNoKind } = g;
  assert.equal(clickProvenance(rulingNoKind, { home: ruling.home }), 'synthetic', 'a ruling click with its kind removed');
});

// ---- cp #771: the ruling dialog's recommended variants -----------------------------------------------------------------------------------------
const RULING_IDS = ['R1-B1', 'R2-S3'];
const ROW_ACCEPT = rulingWhyRow('accept', 'real-problem');
const ROW_FOLLOW = rulingWhyRow('follow-up', 'minor-later');
const ROW_ANY = rulingWhyRow('follow-up', 'fix-separately');
const ROW_REJECT = rulingWhyRow('reject', 'not-a-bug');
const DEFAULT_ROW = { 'ruling-v2-accept': ROW_ACCEPT, 'ruling-v2-follow-up': ROW_FOLLOW, 'ruling-v2-follow-up-any': ROW_ANY, 'ruling-v2-reject': ROW_REJECT };
const rulingV2 = (variant, row = DEFAULT_ROW[variant]) => rulingAsk({ repo: REPO, pr: 58, ids: RULING_IDS, line: rulingRequestWithRow(row, 58, RULING_IDS, REPO, 'c0ffee000000'), variant });
const V2_LABELS = {
  'ruling-v2-accept': ['Accept all (Recommended)', 'Follow-up all', 'Reject all'], 'ruling-v2-follow-up': ['Follow-up all (Recommended)', 'Accept all', 'Reject all'],
  'ruling-v2-follow-up-any': ['Follow-up all (Recommended)', 'Accept all', 'Reject all'], 'ruling-v2-reject': ['Reject all (Recommended)', 'Accept all', 'Follow-up all'],
};
const legacyLabel = (l) => l.replace(' (Recommended)', '');

test('a click on each deciding label of a v2 ruling ask records the same ruling as the same choice in a v1 ask (the v2 record only adds ask.variant); Not now declines', async (t) => {
  // failure caught: a "(Recommended)" label that is not mapped, or mapped to another decision than its plain label (the owner clicks Accept all and Follow-up is recorded)
  for (const variant of Object.keys(V2_LABELS)) {
    for (const label of V2_LABELS[variant]) {
      const v1 = world(t, { parts: rulingParts(), answer: legacyLabel(label) });
      const want = (await v1.click()).recorded;
      const v2 = world(t, { parts: rulingV2(variant), answer: label });
      const got = (await v2.click()).recorded;
      assert.equal(got?.kind, 'ruling', `${variant} ${label}: ${JSON.stringify(got)}`);
      assert.equal(got.prompt, want.prompt, label);
      assert.deepEqual([got.repo, got.pr, got.ids, got.content], [want.repo, want.pr, want.ids, want.content], label);
      assert.deepEqual(Object.keys(got).sort(), Object.keys(want).sort(), 'the record has the same fields');
      assert.equal(clickProvenance(got, { home: v2.home }), 'owner');
      assert.equal(JSON.parse(readFileSync(join(asksDir(v2.home), `${v2.askId}.json`), 'utf8')).variant, variant);
      const q = { repo: REPO, pr: 58, quote: want.prompt, decision: legacyLabel(label).startsWith('Accept') ? 'ACCEPT' : legacyLabel(label).startsWith('Follow') ? 'FOLLOW-UP' : 'REJECT', contentOf: () => 'c0ffee000000', home: v2.home, now: v2.now };
      assert.equal(ownerRuled({ ...q, id: 'R1-B1' }), true, `${label} rules R1-B1`);
      assert.equal(ownerRuled({ ...q, id: 'R2-S3' }), true, `${label} rules R2-S3`);
    }
    const no = world(t, { parts: rulingV2(variant), answer: 'Not now' });
    const declined = await no.click();
    assert.equal(declined.recorded ?? null, null, JSON.stringify(declined));
    assert.deepEqual(no.records(), []);
  }
});

test('a forged v2 ruling ask is refused: a tampered action map, another variant\'s dialog, a ruling id on a round ask (and a round id on a ruling ask), a variant on a v1 file', async (t) => {
  // failure caught: the verifier trusting the file's own dialog / actions (a forged ask whose Accept all (Recommended) records a reject), or a variant id crossing kinds
  const acc = rulingV2('ruling-v2-accept');
  const asReject = { ...acc, actions: { ...acc.actions, 'Accept all (Recommended)': 'R1-B1: reject, R2-S3: reject' } };
  const w = world(t, { parts: asReject, answer: 'Accept all (Recommended)', forge: { v: 2, variant: 'ruling-v2-accept' } });
  assert.deepEqual(await w.click(), { refused: 'ask-invalid' });
  assert.deepEqual(w.records(), []);
  const invalid = (parts, forge) => { const x = world(t, { parts, forge }); return readAsk(x.askId, { home: x.home }); };
  assert.equal(invalid(acc, { v: 2, variant: 'ruling-v2-accept' }).ok, true, 'the plain v2 ask reads');
  assert.equal(invalid(acc, { v: 2, variant: 'ruling-v2-follow-up' }).ok, false, 'accept dialog under the follow-up id');
  assert.equal(invalid(rulingV2('ruling-v2-follow-up'), { v: 2, variant: 'ruling-v2-accept' }).ok, false, 'follow-up dialog under the accept id');
  assert.equal(invalid(acc, { v: 1 }).ok, false, 'a v2 dialog as a legacy ask');
  const rej = rulingV2('ruling-v2-reject');
  assert.equal(invalid(rej, { v: 2, variant: 'ruling-v2-reject' }).ok, true, 'the recommended-Reject ask reads');
  assert.equal(invalid(rej, { v: 2, variant: 'ruling-v2-accept' }).ok, false, 'a reject dialog under the accept id');
  assert.equal(invalid(rej, { v: 2, variant: 'ruling-v2-follow-up-any' }).ok, false, 'a reject dialog under the any-severity follow-up id');
  assert.equal(invalid(acc, { v: 2, variant: 'ruling-v2-reject' }).ok, false, 'an accept dialog under the reject id');
  assert.equal(invalid(rulingV2('ruling-v2-follow-up-any'), { v: 2, variant: 'ruling-v2-follow-up-any' }).ok, true, 'the any-severity follow-up ask reads');
  assert.equal(invalid(rulingV2('ruling-v2-follow-up-any'), { v: 2, variant: 'ruling-v2-follow-up' }).ok, false, 'a fix-separately dialog under the low-severity follow-up id');
  assert.equal(invalid(rulingV2('ruling-v2-follow-up'), { v: 2, variant: 'ruling-v2-follow-up-any' }).ok, false, 'a minor-later dialog under the any-severity follow-up id');
  assert.equal(invalid(rulingParts(), { v: 2, variant: 'ruling-v2-accept' }).ok, false, 'the legacy dialog under a v2 id');
  assert.equal(invalid(rulingParts(), { v: 1, variant: 'ruling-v2-accept' }).ok, false, 'v 1 carries no variant key');
  assert.equal(invalid(rulingParts(), { v: 2, variant: 'ruling-v1' }).ok, false, 'the legacy id is never written');
  assert.equal(invalid(roundParts(), { v: 2, variant: 'ruling-v2-accept' }).ok, false, 'a ruling id on a round ask');
  assert.equal(invalid(rulingParts(), { v: 2, variant: 'round-v2-extra-round' }).ok, false, 'a round id on a ruling ask');
  const home = mkdtempSync(join(tmpdir(), 'owner-go-click-'));
  assert.equal(issueAsk({ ...roundParts(), variant: 'ruling-v2-accept', home }).error, 'invalid');
  assert.equal(issueAsk({ ...rulingParts(), variant: 'round-v2-extra-round', home }).error, 'invalid');
  assert.equal(issueAsk({ ...acc, variant: 'ruling-v2-follow-up', home }).error, 'unknown-dialog');
  assert.ok(issueAsk({ ...acc, home }).askId, 'the real v2 parts issue');
});

test('a v2 ruling ask whose recommendation row is not installed text is invalid; a v1 ask carrying one is invalid too', async (t) => {
  // failure caught: a recommendation row that installed code did not write (free prose arguing for the other button) reaching the owner inside a verified dialog
  const invalid = (parts, variant) => { const x = world(t, { parts, forge: variant === undefined ? true : { v: 2, variant } }); return readAsk(x.askId, { home: x.home }).ok; };
  assert.equal(invalid(rulingV2('ruling-v2-accept'), 'ruling-v2-accept'), true);
  assert.equal(invalid(rulingV2('ruling-v2-accept', ROW_FOLLOW), 'ruling-v2-accept'), false, 'the other decision\'s row');
  assert.equal(invalid(rulingV2('ruling-v2-follow-up', ROW_ACCEPT), 'ruling-v2-follow-up'), false, 'the other decision\'s row (follow-up id)');
  assert.equal(invalid(rulingV2('ruling-v2-accept', 'Claude recommends Accept all (when asked): trust me.'), 'ruling-v2-accept'), false, 'free prose');
  assert.equal(invalid(rulingV2('ruling-v2-accept', rulingWhyRow('accept', 'unclear-safe')), 'ruling-v2-accept'), true, 'any installed code of the decision reads');
  assert.equal(invalid(rulingV2('ruling-v2-accept', `${ROW_ACCEPT}!`), 'ruling-v2-accept'), false, 'an edited row');
  assert.equal(invalid(rulingV2('ruling-v2-accept', `${ROW_ACCEPT}\n${ROW_ACCEPT}`), 'ruling-v2-accept'), false, 'two rows');
  assert.equal(invalid(rulingV2('ruling-v2-accept', 'R1-B1 · SUGGESTION · a note'), 'ruling-v2-accept'), false, 'a v2 ask with no row');
  const v1 = rulingAsk({ repo: REPO, pr: 58, ids: RULING_IDS, line: rulingRequestWithRow(ROW_ACCEPT, 58, RULING_IDS, REPO, 'c0ffee000000') });
  assert.equal(invalid(v1), false, 'a v1 ask carrying a row');
  // cp #944: the row is checked per VARIANT. A claim made under another variant's id is an unknown dialog (the owner-ruling recheck keys on the id, so a row under the wrong id would dodge it)
  assert.equal(invalid(rulingV2('ruling-v2-reject'), 'ruling-v2-reject'), true);
  for (const code of ['already-handled', 'no-user-impact']) assert.equal(invalid(rulingV2('ruling-v2-reject', rulingWhyRow('reject', code)), 'ruling-v2-reject'), true, `any installed reject code reads: ${code}`);
  assert.equal(invalid(rulingV2('ruling-v2-follow-up-any'), 'ruling-v2-follow-up-any'), true);
  assert.equal(invalid(rulingV2('ruling-v2-follow-up-any', ROW_FOLLOW), 'ruling-v2-follow-up-any'), false, 'a minor-later row (the pipeline rates it low) under the any-severity id');
  assert.equal(invalid(rulingV2('ruling-v2-follow-up', ROW_ANY), 'ruling-v2-follow-up'), false, 'a fix-separately row under the low-severity follow-up id');
  assert.equal(invalid(rulingV2('ruling-v2-reject', ROW_ACCEPT), 'ruling-v2-reject'), false, 'an accept row under the reject id');
  assert.equal(invalid(rulingV2('ruling-v2-reject', ROW_ANY), 'ruling-v2-reject'), false, 'a follow-up row under the reject id');
  assert.equal(invalid(rulingV2('ruling-v2-reject', ROW_FOLLOW), 'ruling-v2-reject'), false, 'a minor-later row under the reject id');
  assert.equal(invalid(rulingV2('ruling-v2-accept', ROW_REJECT), 'ruling-v2-accept'), false, 'a reject row under the accept id');
  assert.equal(invalid(rulingV2('ruling-v2-reject', 'Claude recommends Reject all (when asked): trust me.'), 'ruling-v2-reject'), false, 'free prose under the reject id');
  assert.equal(invalid(rulingV2('ruling-v2-reject', `${ROW_REJECT}!`), 'ruling-v2-reject'), false, 'an edited reject row');
});

// ---- cp #1453: the v3 ruling dialogs (the reason on the picked button; Claude's pick with a fixed warning) ---------------------------------------------------
const lineWith = (...rows) => { const [first, last] = rulingRequest(58, RULING_IDS, REPO, 'c0ffee000000').split('\n'); return [first, ...rows, last].join('\n'); };
// id -> { code, cause } (cause only for a warned dialog); the dialog the CLI builds for it
const V3 = {
  'ruling-v3-accept': { decision: 'accept', code: 'real-problem' }, 'ruling-v3-follow-up': { decision: 'follow-up', code: 'minor-later' },
  'ruling-v3-follow-up-any': { decision: 'follow-up', code: 'fix-separately' }, 'ruling-v3-reject': { decision: 'reject', code: 'not-a-bug' },
  'ruling-v3-follow-up-warned': { decision: 'follow-up', code: 'minor-later', cause: 'not-low-severity' },
  'ruling-v3-follow-up-any-warned': { decision: 'follow-up', code: 'fix-separately', cause: 'second-review-accept' },
  'ruling-v3-reject-warned': { decision: 'reject', code: 'not-a-bug', cause: 'scope-contradicted' },
};
const rulingV3 = (variant, over = {}) => {
  const { decision, code, cause } = { ...V3[variant], ...over };
  const rows = cause === undefined ? [rulingWhyRow(decision, code)] : [rulingPickRow(decision, code), RULING_WARNINGS[cause]];
  return rulingAsk({ repo: REPO, pr: 58, ids: RULING_IDS, line: over.line ?? lineWith(...(over.rows ?? rows)), variant, code, ...(cause === undefined ? {} : { warning: cause }) });
};
const picked = (p) => p.options[0];

test('v3 ruling dialogs: the fixed reason (and for a warned pick the fixed warning) OPENS the picked option\'s description; a warned pick is labelled "(Claude\'s pick)", the others follow unchanged', () => {
  // failure caught: the owner has to read text above the dialog to see why Claude picked an option (or that the safety rule refused the pick), because the buttons show nothing
  for (const [variant, { decision, code, cause }] of Object.entries(V3)) {
    const p = rulingV3(variant);
    const why = RULING_WHY[decision][code];
    const plain = decision === 'accept' ? 'Accept all' : decision === 'follow-up' ? 'Follow-up all' : 'Reject all';
    assert.equal(picked(p).label, cause === undefined ? `${plain} (Recommended)` : `${plain} (Claude's pick)`, variant);
    assert.equal(picked(p).description.startsWith(`${why} `), true, `${variant}: the description opens with the fixed why`);
    if (cause !== undefined) assert.equal(picked(p).description.startsWith(`${why} ${RULING_WARNINGS[cause]} `), true, `${variant}: then the fixed warning`);
    assert.equal(p.options.at(-1).label, 'Not now');
    assert.equal(p.options.slice(1).every((o) => !/Recommended|pick/.test(o.label) && !o.description.includes(why)), true, `${variant}: the other options are unchanged`);
    // a click on the pick records what the plain label of the legacy dialog records
    assert.equal(p.actions[picked(p).label], rulingParts().actions[plain], variant);
  }
});

test('v3 ruling asks: a click records the same ruling as the plain label, the installed verifier reads each dialog, and it refuses an edited description, a foreign warning or row, and a variant id of another family', async (t) => {
  // failure caught: a v3 dialog whose click is refused (nothing recorded, the owner types), or a verifier that trusts the file's own description / warning (a forged ask whose warning was edited away, or whose pick row argues for the other button)
  for (const variant of Object.keys(V3)) {
    const plain = picked(rulingV3(variant)).label.replace(/ \((Recommended|Claude's pick)\)$/, '');
    const want = (await world(t, { parts: rulingParts(), answer: plain }).click()).recorded;
    const w = world(t, { parts: rulingV3(variant), answer: picked(rulingV3(variant)).label });
    const got = (await w.click()).recorded;
    assert.equal(got?.kind, 'ruling', `${variant}: ${JSON.stringify(got)}`);
    assert.deepEqual([got.prompt, got.ids, got.content], [want.prompt, want.ids, want.content], variant);
    assert.equal(JSON.parse(readFileSync(join(asksDir(w.home), `${w.askId}.json`), 'utf8')).variant, variant);
    assert.equal(clickProvenance(got, { home: w.home }), 'owner');
  }
  const ok = (parts, variant) => { const x = world(t, { parts, forge: { v: 2, variant } }); return readAsk(x.askId, { home: x.home }).ok; };
  const warned = rulingV3('ruling-v3-reject-warned');
  assert.equal(ok(warned, 'ruling-v3-reject-warned'), true);
  const edited = (p, f) => ({ ...p, options: p.options.map((o, i) => (i === 0 ? { ...o, description: f(o.description) } : o)) });
  assert.equal(ok(edited(warned, (d) => d.replace(RULING_WARNINGS['scope-contradicted'], '')), 'ruling-v3-reject-warned'), false, 'the warning edited out of the description');
  assert.equal(ok(edited(warned, (d) => d.replace(RULING_WARNINGS['scope-contradicted'], RULING_WARNINGS['second-review-accept'])), 'ruling-v3-reject-warned'), false, 'another cause\'s warning in the description');
  assert.equal(ok(edited(rulingV3('ruling-v3-reject'), (d) => d.replace(RULING_WHY.reject['not-a-bug'], 'Trust me.')), 'ruling-v3-reject'), false, 'a free-prose reason');
  assert.equal(ok(rulingV3('ruling-v3-reject', { code: 'already-handled' }), 'ruling-v3-reject'), true, 'any installed code of the decision reads, with its own reason on the button');
  // the question's rows must be the installed ones, in order: pick row, warning row, binding line
  assert.equal(ok(rulingV3('ruling-v3-reject-warned', { rows: [rulingPickRow('reject', 'not-a-bug'), 'Warning: all is well.'] }), 'ruling-v3-reject-warned'), false, 'a warning row that is not in the table');
  assert.equal(ok(rulingV3('ruling-v3-reject-warned', { rows: [RULING_WARNINGS['scope-contradicted'], rulingPickRow('reject', 'not-a-bug')] }), 'ruling-v3-reject-warned'), false, 'rows in the wrong order');
  assert.equal(ok(rulingV3('ruling-v3-reject-warned', { rows: [rulingPickRow('reject', 'not-a-bug')] }), 'ruling-v3-reject-warned'), false, 'a warned dialog with no warning row');
  assert.equal(ok(rulingV3('ruling-v3-reject-warned', { rows: [rulingWhyRow('reject', 'not-a-bug'), RULING_WARNINGS['scope-contradicted']] }), 'ruling-v3-reject-warned'), false, 'a recommendation row on a warned dialog');
  assert.equal(ok(rulingV3('ruling-v3-reject-warned', { rows: [rulingPickRow('follow-up', 'fix-separately'), RULING_WARNINGS['scope-contradicted']] }), 'ruling-v3-reject-warned'), false, 'another decision\'s pick row');
  assert.equal(ok(rulingV3('ruling-v3-reject', { rows: [rulingPickRow('reject', 'not-a-bug'), RULING_WARNINGS['scope-contradicted']] }), 'ruling-v3-reject'), false, 'a recommended (unwarned) dialog carrying a pick row');
  // the same dialog under another id (the owner-ruling recheck keys on the id, so a wrong id would dodge it), and the shipped v2 dialog under a v3 id
  assert.equal(ok(warned, 'ruling-v3-reject'), false, 'a warned dialog under the unwarned id');
  assert.equal(ok(rulingV3('ruling-v3-reject'), 'ruling-v3-reject-warned'), false, 'an unwarned dialog under the warned id');
  assert.equal(ok(rulingV2('ruling-v2-reject'), 'ruling-v3-reject'), false, 'the v2 dialog (reason not on the button) under its v3 twin');
  assert.equal(ok(rulingV3('ruling-v3-follow-up'), 'ruling-v3-follow-up-any'), false, 'a minor-later dialog under the any-severity id');
  // building needs the code (and the cause): a missing or foreign one builds nothing
  for (const [variant, extra] of [['ruling-v3-reject', { code: undefined }], ['ruling-v3-reject', { code: 'real-problem' }], ['ruling-v3-reject-warned', { warning: undefined }], ['ruling-v3-reject-warned', { warning: 'trust-me' }]]) {
    assert.equal(rulingAsk({ repo: REPO, pr: 58, ids: RULING_IDS, line: lineWith(rulingWhyRow('reject', 'not-a-bug')), variant, code: 'not-a-bug', warning: 'scope-contradicted', ...extra }), null, JSON.stringify(extra));
  }
});

test('v3 ruling asks: the head-bound rule follows the code-reading dialogs (reject, fix-separately, warned or not) and not minor-later or accept', () => {
  // failure caught: a v3 reject / fix-separately ask issued without the heads its click-time recheck compares (Claude's reading of the code goes stale unseen), or a head recorded on a dialog that never claimed a reading of the code
  const home = mkdtempSync(join(tmpdir(), 'owner-go-click-'));
  const heads = { head: GHEAD, prHead: GHEAD, headClean: true };
  for (const variant of ['ruling-v3-reject', 'ruling-v3-follow-up-any', 'ruling-v3-reject-warned', 'ruling-v3-follow-up-any-warned']) assert.ok(issueAsk({ ...rulingV3(variant), ...heads, home }).askId, `${variant} takes heads`);
  for (const variant of ['ruling-v3-accept', 'ruling-v3-follow-up', 'ruling-v3-follow-up-warned']) assert.equal(issueAsk({ ...rulingV3(variant), ...heads, home }).error, 'invalid', `${variant} takes none`);
});
