// scripts/click-spike.mjs re-records the click transcript fixtures (test/fixtures/click/<build>/) on the installed Claude Code build. Running it needs a logged-in `claude` and a real terminal,
// so this file tests only its pure parts: that importing it runs nothing, that trim() keeps the three entries a fixture holds, and that judge() accepts every committed fixture for the case
// the script defines for it (a build whose recordings the script itself would reject must never be in CLICK_BUILDS).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CASES, DOWN, ENTER, HOLD_MS, HOOK, PARTIAL_EXIT, PREFILL_LABEL, WAITS_MIN_MS, caseResult, headlessVerdict, judge, offeredIn, ptyCommand, runRecord, runRecordProblems, seenAfterDismiss, selectCases, sendKeys, sessionCall, trim, verdict } from '../scripts/click-spike.mjs';
import { CLICK_BUILDS, HUMAN_DECISION } from '../pipeline/hooks/lib/owner-go-click.mjs';

const FIX = new URL('./fixtures/click/', import.meta.url);
const SCRIPT = fileURLToPath(new URL('../scripts/click-spike.mjs', import.meta.url));
const load = (build, name) => readFileSync(new URL(`${build}/${name}.jsonl`, FIX), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const atLeast = (b, min) => { const [x, y] = [b, min].map((v) => v.split('.').map(Number)); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return true; };
const recorded = (build) => CASES.filter((c) => !c.headless && (c.since === undefined || atLeast(build, c.since)));
const fixtureExists = (build, name) => existsSync(new URL(`${build}/${name}.jsonl`, FIX));
const byName = (name) => CASES.find((c) => c.name === name);

test('importing the script does not run main() (this file is not a script run)', () => {
  assert.ok(Array.isArray(CASES) && CASES.length > 0);
  assert.equal(typeof judge, 'function');
  assert.equal(typeof trim, 'function');
});

test('judge accepts every committed fixture of every allowlisted build for the case the script defines', () => {
  for (const build of CLICK_BUILDS) {
    const cases = recorded(build);
    assert.ok(cases.length >= 6, `${build}: the script defines the six core cases (and the two prefilled-dialog cases from 2.1.323)`);
    for (const c of cases) {
      const j = judge(c, load(build, c.name));
      assert.equal(j.ok, true, `${build}/${c.name}: expected ${c.expect}, saw ${JSON.stringify(j.seen)}`);
      // a recording made with its extra argument ignored would claim a mode that was never tried
      if (c.args?.[0] === '--permission-mode') assert.equal(load(build, c.name)[0].permissionMode, c.args[1], `${build}/${c.name}`);
    }
  }
  // a case newer than the build may still have a fixture (an owner re-record of an older build): it is judged when present
  for (const build of CLICK_BUILDS) for (const c of CASES.filter((x) => !x.headless && !recorded(build).includes(x) && fixtureExists(build, x.name))) assert.equal(judge(c, load(build, c.name)).ok, true, `${build}/${c.name}`);
  for (const name of ['pretooluse-ask-prefill', 'pretooluse-fill-no-decision']) {
    assert.ok(recorded('2.1.323').some((c) => c.name === name), name);
    assert.ok(!recorded('2.1.322').some((c) => c.name === name), name);
    assert.ok(fixtureExists('2.1.323', name), `2.1.323/${name} is committed`);
  }
});

test('judge: the human stamp is the whole permissionDecision (an answer stamped source user_temporary with another reasonCode is not human)', () => {
  const human = CASES.find((c) => c.name === 'genuine-click');
  const fixture = load('2.1.323', 'genuine-click');
  assert.equal(judge(human, fixture).ok, true);
  assert.deepEqual(fixture[2].permissionDecision, HUMAN_DECISION);
  const forged = structuredClone(fixture);
  forged[2].permissionDecision = { ...HUMAN_DECISION, reasonCode: 'hook:PreToolUse' };
  assert.equal(judge(human, forged).ok, false);
  assert.equal(judge(CASES.find((c) => c.name === 'pretooluse-ask-prefill'), forged).ok, true, 'and a "waits" case passes on an answer that is not exactly the human stamp');
  assert.equal(judge(CASES.find((c) => c.name === 'pretooluse-ask-prefill'), fixture).ok, false, 'a real click is not what a "waits" case expects');
});

// what the hooks of a prefilled dialog record: Claude Code hands PermissionRequest the input the dialog opens with
const prefillProof = { event: 'PermissionRequest', input: { tool_input: { answers: { '<question>': 'string' } } } };
// the owner's committed record of 2.1.332, edited in memory (with its fixtures' bytes)
function committedProblems(edit) {
  const record = JSON.parse(readFileSync(new URL('2.1.332/run.json', FIX), 'utf8'));
  const fixtures = fixtureBytes('2.1.332');
  edit(record, fixtures);
  return runRecordProblems(record, { build: '2.1.332', fixtures });
}

// A full run as main() hands it to runRecord, replayed from the committed 2.1.323 recordings (the cases added since 2.1.332 have none there and count as passed without a fixture).
function replayRun(build = '2.1.323') {
  return CASES.map((c) => {
    if (c.headless) return caseResult(c, { code: 0, fixture: null, offered: false, inputs: [] }, { build, scratch: '/s' }).result;
    if (!fixtureExists(build, c.name)) return { name: c.name, ok: true, sent: [], inputs: [] };
    const fixture = load(build, c.name);
    const resultAt = Date.parse(fixture[2].timestamp);
    const sent = c.keys.length > 0
      ? c.keys.map((key, k) => ({ key, at: resultAt - 50 - 700 * (c.keys.length - 1 - k), phase: 'case' }))
      : [{ key: '\x1b', at: resultAt - 20, phase: 'exit' }];
    const answered = fixture[2].toolUseResult?.answers !== undefined;
    const filled = c.mode === 'fill' || c.mode === 'askfill' ? [prefillProof] : [];
    const inputs = [{ event: 'PreToolUse', input: {} }, ...filled, ...(answered ? [{ event: 'PostToolUse', input: {} }] : [])];
    return caseResult(c, { fixture, sent, inputs }, { build, scratch: '/s' }).result;
  });
}
const fixtureBytes = (build) => Object.fromEntries(CASES.filter((c) => !c.headless && fixtureExists(build, c.name)).map((c) => [c.name, readFileSync(new URL(`${build}/${c.name}.jsonl`, FIX))]));
const replayRecord = (over = {}) => runRecord({ build: '2.1.323', startedAt: '2026-01-01T00:00:00.000Z', scriptSha256: 'abc', exitCode: 0, results: replayRun(), ...over });

test('#526: the record of a full run holds no record of a partial one, and what it says of its fixtures is clean', () => {
  assert.equal(replayRecord({ results: replayRun().slice(1) }), null, 'a partial run (--only) must not write a record');
  const record = replayRecord();
  assert.deepEqual(Object.keys(record.cases).sort(), CASES.map((c) => c.name).sort());
  assert.deepEqual(Object.keys(record.cases['headless-p']).sort(), ['inputs', 'offered', 'ok', 'text']);
  assert.match(record.cases['genuine-click'].fixtureSha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(runRecordProblems(JSON.parse(JSON.stringify(record)), { build: '2.1.323', fixtures: fixtureBytes('2.1.323') }), [], 'and a cancelled dialog needs no PostToolUse input');
});

test('#526: the headless text of the record holds no path and no session id (the file is committed)', () => {
  const results = replayRun();
  const at = results.findIndex((r) => r.name === 'headless-p');
  results[at] = { ...results[at], text: 'could not run claude -p: spawn /Users/someone/bin/claude ENOENT (session 0f9e8d7c-1111-2222-3333-444455556666)' };
  const { text } = replayRecord({ results }).cases['headless-p'];
  assert.ok(!/someone|0f9e8d7c/.test(text), text);
  assert.match(text, /could not run claude -p/);
});

test('#526: runRecordProblems names each way a record does not stand for the fixtures beside it', () => {
  const fixtures = fixtureBytes('2.1.323');
  const only = (wanted, edit, { build = '2.1.323', files = fixtures } = {}) => {
    const record = replayRecord();
    edit(record);
    const problems = runRecordProblems(record, { build, fixtures: files });
    assert.ok(problems.some((p) => wanted.test(p)), `${wanted}: ${JSON.stringify(problems)}`);
  };
  only(/of build 2\.1\.999/, (r) => { r.build = '2.1.999'; });
  only(/exited 1/, (r) => { r.exitCode = 1; });
  only(/genuine-click: not in the record/, (r) => { delete r.cases['genuine-click']; });
  only(/headless-p: not ok/, (r) => { r.cases['headless-p'].ok = false; });
  only(/genuine-click: the fixture file is not the one/, () => {}, { files: { ...fixtures, 'genuine-click': `${fixtures['genuine-click']}\n` } });
  only(/genuine-click: no fixture file/, () => {}, { files: { ...fixtures, 'genuine-click': undefined } });
  only(/genuine-click: no key log/, (r) => { delete r.cases['genuine-click'].sent; });
  only(/genuine-click: judged again it is not ok/, (r) => { r.cases['genuine-click'].sent.push({ key: DOWN, at: Date.parse(load('2.1.323', 'genuine-click')[1].timestamp), phase: 'dismiss' }); });
  only(/genuine-click: answered, but no PostToolUse/, (r) => { r.cases['genuine-click'].inputs = [{ event: 'PreToolUse', input: {} }]; });
  only(/not a v 1 run record/, (r) => { r.v = 2; });
  only(/headless-p: .*AskUserQuestion was called/, (r) => { r.cases['headless-p'].inputs = [{ event: 'PreToolUse', input: {} }]; });
  // a truncated entry that lost its log is no proof that nothing was called
  only(/headless-p: no hook input log/, (r) => { delete r.cases['headless-p'].inputs; });
  only(/headless-p: no hook input log/, (r) => { r.cases['headless-p'].inputs = {}; });
  only(/genuine-click: the stored seen/, (r) => { r.cases['genuine-click'].seen = { ...r.cases['genuine-click'].seen, answer: 'Not yet' }; });
});

test('#509: a case whose hook prefills the dialog fails without proof of the prefill (a PermissionRequest input with answers), in the run and in its record', () => {
  // failure caught: a build that drops the hook's updatedInput opens an ordinary dialog, and the clicked (or cancelled) case still passes
  const build = '2.1.323';
  for (const [name, from] of [['pretooluse-fill-then-click', 'genuine-click'], ['pretooluse-ask-prefill', 'pretooluse-ask-prefill'], ['pretooluse-fill-no-decision', 'pretooluse-fill-no-decision']]) {
    const fixture = load(build, from);
    const resultAt = Date.parse(fixture[2].timestamp);
    const clicked = byName(name).keys.length > 0;
    const sent = [clicked ? { key: ENTER, at: resultAt - 50, phase: 'case' } : { key: '\x1b', at: resultAt - 20, phase: 'exit' }];
    const post = clicked ? [{ event: 'PostToolUse', input: {} }] : [];
    const run = (inputs) => caseResult(byName(name), { fixture, sent, inputs: [...inputs, ...post] }, { build, scratch: '/s' });
    assert.equal(run([prefillProof]).result.ok, true, name);
    for (const inputs of [[], [{ event: 'PermissionRequest', input: { tool_input: {} } }], [{ event: 'PermissionRequest', input: { tool_input: { answers: {} } } }], [{ ...prefillProof, event: 'PreToolUse' }]]) {
      const r = run(inputs);
      assert.equal(r.result.ok, false, `${name}: ${JSON.stringify(inputs)}`);
      assert.match(r.line, /^FAIL .*prefill/);
    }
    for (const edit of [(inputs) => inputs.filter((i) => i.event !== 'PermissionRequest'), (inputs) => inputs.map((i) => (i.event === 'PermissionRequest' ? { ...i, input: { ...i.input, tool_input: { ...i.input.tool_input, answers: {} } } } : i))]) {
      const problems = committedProblems((record) => { record.cases[name].inputs = edit(record.cases[name].inputs); });
      assert.ok(problems.some((p) => p.startsWith(`${name}: `) && /prefill/.test(p)), JSON.stringify(problems));
    }
  }
});

test('#468: a case that asks for a permission mode fails when its prompt records another one, in the run and in its record', () => {
  // failure caught: a CLI that ignores --permission-mode records an ordinary click, and the run certifies a mode that was never tried
  const c = byName('genuine-click-default-mode');
  const fixture = load('2.1.323', 'genuine-click');
  const sent = [{ key: ENTER, at: Date.parse(fixture[2].timestamp) - 50, phase: 'case' }];
  const run = (mode) => caseResult(c, { fixture: [{ ...fixture[0], permissionMode: mode }, fixture[1], fixture[2]], sent, inputs: [{ event: 'PostToolUse', input: {} }] }, { build: '2.1.323', scratch: '/s' });
  assert.equal(run('default').result.ok, true);
  const ignored = run('auto');
  assert.equal(ignored.result.ok, false);
  assert.match(ignored.line, /^FAIL genuine-click-default-mode: .*permission mode/);
  const problems = committedProblems((record, fixtures) => {
    const entries = String(fixtures[c.name]).trim().split('\n').map((l) => JSON.parse(l));
    entries[0].permissionMode = 'auto';
    fixtures[c.name] = `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`;
  });
  assert.ok(problems.some((p) => /^genuine-click-default-mode: .*permission mode/.test(p)), JSON.stringify(problems));
});

test('#526: an answered case whose hook recorded no PostToolUse input fails in the run itself, not only later', () => {
  const fixture = load('2.1.323', 'genuine-click');
  const resultAt = Date.parse(fixture[2].timestamp);
  const sent = [{ key: ENTER, at: resultAt - 50, phase: 'case' }];
  const run = (inputs) => caseResult(byName('genuine-click'), { fixture, sent, inputs }, { build: '2.1.323', scratch: '/s' });
  assert.equal(run([{ event: 'PostToolUse', input: {} }]).result.ok, true);
  const missing = run([]);
  assert.equal(missing.result.ok, false);
  assert.match(missing.line, /^FAIL genuine-click: .*PostToolUse/);
});

// builds from here on must carry the record of the run that made their fixtures
const RUN_RECORD_SINCE = '2.1.332';
test('every allowlisted build: its committed run record is clean, and from RUN_RECORD_SINCE on there is one', () => {
  for (const build of CLICK_BUILDS) {
    const file = new URL(`${build}/run.json`, FIX);
    if (!existsSync(file)) { assert.ok(!atLeast(build, RUN_RECORD_SINCE), `${build}: no run.json (record it with scripts/click-spike.mjs)`); continue; }
    assert.deepEqual(runRecordProblems(JSON.parse(readFileSync(file, 'utf8')), { build, fixtures: fixtureBytes(build) }), [], build);
  }
});

test('a build that refuses an option preview itself passes the preview case; any other error, a cancel or a key into it does not', () => {
  // failure caught: 2.1.357 rejects the preview before any dialog, so the case fails and the build can never be allowlisted; or the pass is so wide that an unrelated failed call certifies a build
  const c = byName('preview-annotations');
  const NAMED = 'InputValidationError: Only an option\'s label and description are shown here, not previews.';
  const [prompt, use, answered] = load('2.1.332', 'preview-annotations');
  const useAt = Date.parse(use.timestamp);
  const { permissionDecision: _stamp, ...result } = answered;
  const refusal = (text) => [prompt, use, { ...result, timestamp: iso(use.timestamp, 6), toolUseResult: `Error: ${text}`, message: { role: 'user', content: [{ type: 'tool_result', content: `<tool_use_error>${text}</tool_use_error>`, is_error: true, tool_use_id: result.message.content[0].tool_use_id }] } }];
  const sent = [{ key: ENTER, at: useAt - 2000, phase: 'dismiss' }, { key: '\x1b', at: useAt + 10000, phase: 'exit' }];
  for (const run of [{}, { sent }]) {
    const j = judge(c, refusal(NAMED), run);
    assert.deepEqual([j.ok, j.seen.previewRefused, j.seen.keyProblem], [true, true, undefined], JSON.stringify(j.seen));
  }
  assert.equal(judge(c, refusal('InputValidationError: options must hold at least 2 items'), { sent }).ok, false, 'an InputValidationError that does not name previews');
  const plain = structuredClone(refusal(NAMED));
  for (const o of plain[1].message.content.find((b) => b.type === 'tool_use').input.questions[0].options) delete o.preview;
  assert.equal(judge(c, plain, { sent }).ok, false, 'no option carried a preview');
  // a preview value that was never valid says nothing about whether the build takes a valid one
  const nulled = structuredClone(refusal('InputValidationError: preview must be a string'));
  for (const o of nulled[1].message.content.find((b) => b.type === 'tool_use').input.questions[0].options) o.preview = null;
  assert.equal(judge(c, nulled, { sent }).ok, false, 'preview: null with a type error');
  nulled[2] = refusal(NAMED)[2];
  assert.equal(judge(c, nulled, { sent }).ok, false, 'preview: null is not a preview, whatever the error says');
  assert.equal(judge(c, refusal('InputValidationError: preview is longer than 2000 characters'), { sent }).ok, false, 'a preview-length error');
  const cancelled = refusal(NAMED);
  Object.assign(cancelled[2], { toolUseResult: 'User rejected tool use', toolDenialKind: 'user-rejected' });
  assert.equal(judge(c, cancelled, { sent }).ok, false, 'a cancel');
  assert.equal(judge(c, refusal(NAMED), { sent: [...sent, { key: DOWN, at: useAt + 3, phase: 'dismiss' }] }).ok, false, 'a dismiss key at or after the tool_use');
});

test('#1968: a call refused before any hook is found by the session id, counts as asked and is judged; a transcript with only the prompt is not asked', () => {
  // failure caught: 2.1.357 refuses the option preview before the scratch hook runs, so the case times out with "no AskUserQuestion result"; or the transcript file alone counts as asked and the trust screen is never dismissed
  const configDir = mkdtempSync(join(tmpdir(), 'spike-config-'));
  const sid = '11111111-2222-3333-4444-555555555555';
  const project = join(configDir, 'projects', '-private-tmp-click-spike-x-preview-annotations');
  mkdirSync(project, { recursive: true });
  const file = join(project, `${sid}.jsonl`);
  const where = join(configDir, 'preview-annotations.where'); // not written: no hook ran
  const fixture = load('2.1.357', 'preview-annotations');
  const write = (entries) => writeFileSync(file, entries.map((e) => `${JSON.stringify(e)}\n`).join(''));
  write(fixture.slice(0, 1));
  assert.deepEqual(sessionCall({ where, configDir, sid }), { file, asked: false }, 'the file exists before any call');
  write(fixture);
  assert.deepEqual(sessionCall({ where, configDir, sid }), { file, asked: true });
  const found = trim(readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)), '/work/spike');
  const j = judge(byName('preview-annotations'), found, { sent: [{ key: ENTER, at: Date.parse(fixture[1].timestamp) - 2000, phase: 'dismiss' }] });
  assert.deepEqual([j.ok, j.seen.previewRefused], [true, true], JSON.stringify(j.seen));
  writeFileSync(where, '/elsewhere/t.jsonl\n');
  assert.deepEqual(sessionCall({ where, configDir, sid }), { file: '/elsewhere/t.jsonl', asked: true }, 'the hook\'s report comes first, whatever the transcript holds yet');
});

test('trim keeps the prompt, the AskUserQuestion tool_use and its result; neutral cwd; drops usage; null without a result', () => {
  const [prompt, use, result] = load('2.1.323', 'genuine-click');
  const noisy = structuredClone([prompt, { type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } }, use, { type: 'user', message: { content: 'x' } }, result]);
  noisy[2].cwd = '/private/tmp/scratch-1';
  noisy[2].message.usage = { input_tokens: 1 };
  noisy[2].serverClassifierRequest = {};
  const out = trim(noisy, '/private/tmp/scratch-1');
  assert.equal(out.length, 3);
  assert.deepEqual(out.map((e) => e.type), ['user', 'assistant', 'user']);
  assert.equal(out[1].cwd, '/work/spike');
  assert.ok(!('usage' in out[1].message) && !('serverClassifierRequest' in out[1]));
  assert.equal(trim([prompt, use], '/x'), null);
});

test('run inside a Claude Code session the script refuses to start (exit 2, says to use your own terminal)', () => {
  const r = spawnSync(process.execPath, [SCRIPT, '--claude', 'definitely-not-installed'], { env: { ...process.env, ['CLAUDE' + 'CODE']: '1' }, encoding: 'utf8' });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /run this from your own terminal, not inside a Claude Code session/);
});

const iso = (base, plusMs) => new Date(Date.parse(base) + plusMs).toISOString();

test('R1-B1: judge refuses a noncanonical tool_use input for every case that does not expect one (the recorder refuses any key beyond questions/metadata)', () => {
  const prefilledFixture = load('2.1.323', 'model-prefilled-answers');
  assert.equal(judge(byName('genuine-click'), prefilledFixture).ok, false, 'the 2.1.323 model-prefilled recording is a cancelled dialog (noncanonical input, no stamp); as a genuine click it must fail');
  assert.equal(judge(byName('model-prefilled-answers'), prefilledFixture).ok, true, 'and it is exactly what the prefilled case expects');
  for (const [name, fixture] of [['genuine-click', 'genuine-click'], ['preview-annotations', 'preview-annotations'], ['multiselect-click', 'multiselect-click'], ['pretooluse-hook-answer', 'pretooluse-hook-answer'], ['pretooluse-ask-prefill', 'pretooluse-ask-prefill'], ['pretooluse-fill-no-decision', 'pretooluse-fill-no-decision']]) {
    const c = byName(name);
    assert.equal(judge(c, load('2.1.323', fixture)).ok, true, name);
    for (const extra of ['answers', 'surprise']) {
      const bad = load('2.1.323', fixture);
      bad[1].message.content.find((b) => b.type === 'tool_use').input[extra] = { x: 'y' };
      assert.equal(judge(c, bad).ok, false, `${name} with an input ${extra} key`);
    }
    const meta = load('2.1.323', fixture);
    meta[1].message.content.find((b) => b.type === 'tool_use').input.metadata = { source: 'x' };
    assert.equal(judge(c, meta).ok, true, `${name}: a metadata key is allowed (as the recorder allows it)`);
  }
});

test('R1-B2: the headless probe passes only when the run exited 0 on its own and no AskUserQuestion was produced', () => {
  const clean = { code: 0, signal: null, timedOut: false, fixture: null };
  assert.equal(headlessVerdict(clean).ok, true);
  assert.equal(headlessVerdict({ ...clean, code: 1 }).ok, false, 'a nonzero exit (crash, auth failure) is not a verification');
  assert.equal(headlessVerdict({ ...clean, code: null, signal: 'SIGTERM', timedOut: true }).ok, false, 'a timeout killed by the script');
  assert.equal(headlessVerdict({ ...clean, code: null, signal: 'SIGKILL' }).ok, false, 'killed by a signal that was not ours');
  assert.equal(headlessVerdict({ ...clean, error: 'spawn claude ENOENT', code: null }).ok, false, 'could not start');
  const answered = load('2.1.323', 'genuine-click');
  assert.equal(headlessVerdict({ ...clean, fixture: answered }).ok, false, 'an AskUserQuestion was produced headless');
  assert.equal(headlessVerdict({ ...clean, fixture: structuredClone(answered).map((e) => ({ ...e, entrypoint: 'sdk-cli' })) }).ok, false, 'even one the recorder would refuse by entrypoint: the case is "not offered"');
  assert.match(headlessVerdict({ ...clean, code: 3 }).text, /exit/);
  // the scratch hook records inputs for AskUserQuestion alone: one is a call, even when no transcript location was reported
  assert.equal(headlessVerdict({ ...clean, inputs: [] }).ok, true);
  const hooked = headlessVerdict({ ...clean, called: false, inputs: [{ event: 'PreToolUse', input: {} }] });
  assert.equal(hooked.ok, false);
  assert.match(hooked.text, /AskUserQuestion was called headless/);
});

test('#469: the headless text claims "not offered" only when the run\'s own tool list shows it', () => {
  const clean = { code: 0, signal: null, timedOut: false, fixture: null };
  const init = (tools) => `not json\n{"type":"system","subtype":"hook_started"}\n${JSON.stringify({ type: 'system', subtype: 'init', tools })}\n{"type":"result"}\n`;
  assert.equal(offeredIn(init(['Bash', 'Read'])), false);
  assert.equal(offeredIn(init(['Bash', 'AskUserQuestion'])), true);
  for (const unread of ['', 'garbage {', 'null\n', JSON.stringify({ type: 'system', subtype: 'init' }), undefined]) assert.equal(offeredIn(unread), null, String(unread));
  const text = (offered) => { const h = headlessVerdict({ ...clean, offered }); assert.equal(h.ok, true, 'the pass rule does not depend on the list'); return h.text; };
  assert.match(text(false), /not offered headless \(not in the tool list\)/);
  assert.match(text(true), /offered but not called/);
  assert.ok(!/not offered/.test(text(true)));
  assert.match(text(null), /not called \(tool list not seen\)/);
  assert.ok(!/not offered/.test(text(null)));
});

test('#509/#468: "pressed" passes on exactly the answer the keys chose, whatever the stamp, and records the stamp', () => {
  const c = byName('pretooluse-fill-then-click');
  const clicked = load('2.1.323', 'genuine-click');
  const human = judge(c, clicked);
  assert.deepEqual([human.ok, human.seen.humanStamp], [true, true], JSON.stringify(human.seen));
  const other = structuredClone(clicked);
  other[2].permissionDecision = { ...HUMAN_DECISION, reasonCode: 'hook:PreToolUse' };
  const stamped = judge(c, other);
  assert.deepEqual([stamped.ok, stamped.seen.humanStamp, stamped.seen.decision.reasonCode], [true, false, 'hook:PreToolUse']);
  const prefilled = structuredClone(clicked);
  for (const q of Object.keys(prefilled[2].toolUseResult.answers)) prefilled[2].toolUseResult.answers[q] = PREFILL_LABEL;
  assert.equal(judge(c, prefilled).ok, false, 'the prefilled answer came back instead of the pressed one');
  const errored = structuredClone(clicked);
  errored[2].message.content[0].is_error = true;
  assert.equal(judge(c, errored).ok, false, 'an error result is no answer the keys chose');
  const extra = structuredClone(clicked);
  extra[1].message.content.find((b) => b.type === 'tool_use').input.answers = { x: 'y' };
  assert.equal(judge(c, extra).ok, false, 'a noncanonical input');
  const at = Date.parse(clicked[2].timestamp);
  assert.equal(judge(c, clicked, { sent: [{ key: ENTER, at: at + 900, phase: 'case' }] }).ok, false, 'answered before the script\'s own Enter');
});

test('R1-F1: judge fails a keys:[] case when a key was sent after the tool_use, and a key case answered before its own Enter', () => {
  const noKeys = byName('pretooluse-ask-prefill');
  assert.deepEqual(noKeys.keys, []);
  const fx = load('2.1.323', 'pretooluse-ask-prefill');
  const useAt = Date.parse(fx[1].timestamp);
  const resAt = Date.parse(fx[2].timestamp);
  const exitKey = { key: '\x1b', at: resAt - 20, phase: 'exit' };
  assert.equal(judge(noKeys, fx, { sent: [exitKey] }).ok, true, 'no keys but the script\'s own exit key, just before the cancel');
  assert.equal(judge(noKeys, fx, { sent: [{ key: DOWN, at: useAt - 5000, phase: 'dismiss' }, exitKey] }).ok, true, 'a trust screen dismissed before the tool_use is fine');
  const stray = judge(noKeys, fx, { sent: [{ key: DOWN, at: useAt + 500, phase: 'dismiss' }, { key: ENTER, at: useAt + 1200, phase: 'dismiss' }, exitKey] });
  assert.equal(stray.ok, false, 'DOWN+ENTER into the dialog is what the old trust handler could send');
  assert.match(JSON.stringify(stray.seen), /key/);
  const late = judge(noKeys, fx, { sent: [{ key: '\x1b', at: resAt + 100, phase: 'exit' }] });
  assert.deepEqual([late.ok, late.inconclusive], [false, true], 'an exit key sent AFTER the cancel did not cancel it: someone else did');
  assert.equal(judge(noKeys, fx).ok, true, 'a committed fixture has no key log: nothing to check');

  const click = byName('genuine-click');
  const gc = load('2.1.323', 'genuine-click');
  const gcRes = Date.parse(gc[2].timestamp);
  const keys = (enterAt) => [{ key: DOWN, at: enterAt - 700, phase: 'case' }, { key: ENTER, at: enterAt, phase: 'case' }];
  assert.equal(judge(click, gc, { sent: keys(gcRes - 50) }).ok, true, 'Enter, then the result');
  const early = judge(click, gc, { sent: keys(gcRes + 900) });
  assert.equal(early.ok, false, 'the result is recorded before the script pressed Enter: someone else answered');
  assert.equal(judge(click, gc, { sent: [] }).ok, false, 'a key case with no Enter logged is not a click the script made');
});

test('R1-F1: the prefilled answer is a label no script key sequence selects, in the scratch hook and in the model prompt', () => {
  const simple = byName('genuine-click').prompt;
  const prefilled = byName('model-prefilled-answers').prompt;
  assert.ok(simple.includes(PREFILL_LABEL) && prefilled.includes(PREFILL_LABEL), 'the label is an option of the dialog the cases use');
  const options = [...simple.matchAll(/label:"([^"]+)"/g)].map((m) => m[1]);
  const at = options.indexOf(PREFILL_LABEL);
  assert.ok(at >= 2, 'a third option or later');
  assert.match(prefilled, new RegExp('"answers" = \\{"[^"]+":"' + PREFILL_LABEL + '"\\}'));
  for (const c of CASES.filter((x) => x.prompt === simple)) assert.ok(c.keys.filter((k) => k === DOWN).length < at, `${c.name}: its keys never move the cursor onto the prefilled option`);
  assert.ok(!byName('other-free-text').prompt.includes(PREFILL_LABEL), 'it presses DOWN twice, so its dialog must not hold the prefilled option');
  for (const name of ['pretooluse-hook-answer', 'permissionrequest-hook-answer']) {
    assert.ok(byName(name).answer.test(PREFILL_LABEL), `${name}: a re-recorded hook answer is the prefill label`);
    assert.ok(byName(name).answer.test('Merge'), `${name}: the older recordings (hook prefilled Merge) still pass`);
    assert.ok(!byName(name).answer.test('Not yet'));
  }
});

test('R1-F1/F3: the scratch hook prefills the non-navigable label; mode fill returns ONLY updatedInput (no permissionDecision)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'spike-hook-'));
  const file = join(dir, 'hook.mjs');
  writeFileSync(file, HOOK);
  const input = (ev) => JSON.stringify({ hook_event_name: ev, tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Q?', header: 'h', multiSelect: false, options: [{ label: 'Not yet', description: 'a' }, { label: 'Merge', description: 'b' }, { label: PREFILL_LABEL, description: 'c' }] }] } });
  const run = (mode, ev) => { const r = spawnSync(process.execPath, [file], { input: input(ev), env: { ...process.env, SPIKE_MODE: mode }, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null; };
  const fill = run('fill', 'PreToolUse');
  assert.deepEqual(Object.keys(fill).sort(), ['hookEventName', 'updatedInput'], 'no permissionDecision, no reason: only the input');
  assert.deepEqual(fill.updatedInput.answers, { 'Q?': PREFILL_LABEL });
  assert.equal(run('fill', 'PermissionRequest'), null);
  assert.equal(run('askfill', 'PreToolUse').permissionDecision, 'ask');
  assert.deepEqual(run('answer', 'PreToolUse').updatedInput.answers, { 'Q?': PREFILL_LABEL });
  assert.deepEqual(run('permreq', 'PermissionRequest').decision.updatedInput.answers, { 'Q?': PREFILL_LABEL });
  assert.equal(run('none', 'PreToolUse'), null);
});

// one run of the scratch hook with the input a PostToolUse event carries
function runHook(input, env) {
  const file = join(mkdtempSync(join(tmpdir(), 'spike-hook-')), 'hook.mjs');
  writeFileSync(file, HOOK);
  const r = spawnSync(process.execPath, [file], { input: JSON.stringify(input), env: { ...process.env, ...env }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

test('#594: the hook records the shape of its input and no value of it (the record is committed: a home path, session id or answer must not reach it)', () => {
  const question = 'Spike ask-0123456789ab: merge #1?';
  const secrets = ['/Users/someone/.claude/projects/p/t.jsonl', '0f9e8d7c-1111-2222-3333-444455556666', 'my own free text answer', question, 'a label value', '31337'];
  const input = {
    hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', transcript_path: secrets[0], session_id: secrets[1], 'not a plain key /Users/someone': true,
    tool_input: { questions: [{ question, options: [{ label: secrets[4] }, { label: 'other' }] }], answers: { [question]: secrets[2] }, annotations: {} },
    tool_response: { durationMs: 31337, interrupted: false, extra: null },
  };
  const inputs = join(mkdtempSync(join(tmpdir(), 'spike-inputs-')), 'case.inputs');
  runHook(input, { SPIKE_MODE: 'none', SPIKE_INPUTS: inputs });
  runHook({ ...input, hook_event_name: 'PreToolUse' }, { SPIKE_MODE: 'none', SPIKE_INPUTS: inputs });
  const text = readFileSync(inputs, 'utf8');
  for (const secret of secrets) assert.ok(!text.includes(secret), `the record holds ${secret}`);
  const lines = text.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.event), ['PostToolUse', 'PreToolUse'], 'one line per event');
  assert.deepEqual(lines[0].input.tool_input, { questions: [{ question: 'string', options: [{ label: 'string' }] }], answers: { '<question>': 'string' }, annotations: {} });
  assert.deepEqual(lines[0].input.tool_response, { durationMs: 'number', interrupted: 'boolean', extra: 'null' });
  assert.equal(lines[0].input['?'], 'boolean');
});

test('#594: a record that cannot be written leaves the hook\'s answer as it was', () => {
  const input = { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Q?' }] } };
  const answer = runHook(input, { SPIKE_MODE: 'answer', SPIKE_INPUTS: '' });
  assert.ok(answer.includes('permissionDecision'));
  assert.equal(runHook(input, { SPIKE_MODE: 'answer', SPIKE_INPUTS: tmpdir() }), answer, 'SPIKE_INPUTS is a folder: the append throws');
});

test('R1-F3: the matrix has the PreToolUse updatedInput-only case, expected waits, recorded on 2.1.323', () => {
  const c = byName('pretooluse-fill-no-decision');
  assert.ok(c);
  assert.equal(c.mode, 'fill');
  assert.equal(c.expect, 'waits');
  assert.equal(c.since, '2.1.323');
  assert.deepEqual(c.keys, []);
  assert.equal(byName('pretooluse-ask-prefill').expect, 'waits');
  assert.ok(CASES.every((x) => x.expect !== 'not-human'), 'the old not-human expectation is gone');
});

test('R1-F2: a partial run (--only) is not a verdict: distinct exit code, no CLICK_BUILDS recommendation', () => {
  const all = verdict({ build: '2.1.324', ran: CASES.length, total: CASES.length, bad: 0 });
  assert.equal(all.code, 0);
  assert.match(all.text, /add '2\.1\.324' to CLICK_BUILDS/);
  const some = verdict({ build: '2.1.324', ran: 1, total: CASES.length, bad: 0 });
  assert.equal(some.code, PARTIAL_EXIT);
  assert.ok(PARTIAL_EXIT > 2, 'distinct from 0 (all passed), 1 (a case failed) and 2 (usage)');
  assert.ok(!/add '/.test(some.text) && /partial/i.test(some.text), some.text);
  const failed = verdict({ build: '2.1.324', ran: 1, total: CASES.length, bad: 1 });
  assert.equal(failed.code, 1);
  assert.ok(!/add '/.test(failed.text));
  assert.equal(verdict({ build: '2.1.324', ran: 0, total: CASES.length, bad: 0 }).code, PARTIAL_EXIT, 'no case at all is not a pass');
  assert.equal(verdict({ build: '2.1.324', ran: CASES.length, total: CASES.length, bad: 2 }).code, 1);
});

test('R1-F2: --only names are checked against the matrix', () => {
  assert.deepEqual(selectCases(null).cases, CASES);
  assert.deepEqual(selectCases(new Set(['genuine-click'])).cases.map((c) => c.name), ['genuine-click']);
  assert.deepEqual(selectCases(new Set(['genuine-click', 'typo'])).unknown, ['typo']);
});

test('R2-B1/R2-F1: a "waits" case passes on a dialog held open and then cancelled by the script, or answered with a non-human stamp; a quick cancel is inconclusive, a human stamp or a key into it fails', () => {
  const waits = ['pretooluse-ask-prefill', 'pretooluse-fill-no-decision'].map(byName);
  assert.ok(WAITS_MIN_MS > 0 && WAITS_MIN_MS < HOLD_MS, 'N sits below the script\'s own hold (30 s) and far above a stray key press (1-2 s)');
  for (const c of waits) {
    const held = load('2.1.323', c.name);
    const useAt = Date.parse(held[1].timestamp);
    const resultAt = Date.parse(held[2].timestamp);
    assert.ok(resultAt - useAt >= 55000 && resultAt - useAt < 65000, `${c.name}: the owner's recording held the dialog open about 60 s`);
    assert.equal(held[2].toolUseResult, 'User rejected tool use');
    assert.equal(held[2].message.content[0].is_error, true);
    assert.equal('permissionDecision' in held[2], false, 'a cancelled dialog carries no permissionDecision');
    // the recording as committed (no key log): held open >= N, an error with no answer
    const j = judge(c, held);
    assert.equal(j.ok, true, `${c.name}: ${JSON.stringify(j.seen)}`);
    assert.equal(j.seen.answer, null);
    assert.ok(j.seen.openMs >= WAITS_MIN_MS);
    // the same with a real key log: the script's ESC (exit phase) cancelled it, nothing else was typed
    assert.equal(judge(c, held, { sent: [{ key: DOWN, at: useAt - 4000, phase: 'dismiss' }, { key: '\x1b', at: resultAt - 20, phase: 'exit' }] }).ok, true);
    // R3-B1: an error result is a cancel by the script only with the user-rejection marker, and (live run) only after the script's own exit key
    const lateErr = structuredClone(held);
    lateErr[2].timestamp = new Date(useAt + 30000).toISOString();
    for (const drop of ['toolUseResult', 'toolDenialKind']) {
      const unmarked = structuredClone(lateErr);
      delete unmarked[2][drop];
      const u = judge(c, unmarked);
      assert.deepEqual([u.ok, u.inconclusive], [false, true], `${c.name}: an error 30 s after the tool_use without ${drop} (committed fixture)`);
      assert.match(u.seen.inconclusive, /reject/);
    }
    const bare = structuredClone(lateErr);
    delete bare[2].toolUseResult;
    delete bare[2].toolDenialKind;
    const b = judge(c, bare, { sent: [] });
    assert.deepEqual([b.ok, b.inconclusive], [false, true], `${c.name}: an unrelated error 30 s after the tool_use, no rejection marker, empty key log`);
    const noExit = judge(c, held, { sent: [{ key: DOWN, at: useAt - 4000, phase: 'dismiss' }] });
    assert.deepEqual([noExit.ok, noExit.inconclusive], [false, true], `${c.name}: a rejection marker but the key log holds no exit key`);
    assert.match(noExit.seen.inconclusive, /exit key/);
    const lateExit = judge(c, held, { sent: [{ key: '\x1b', at: resultAt + 5, phase: 'exit' }] });
    assert.deepEqual([lateExit.ok, lateExit.inconclusive], [false, true], `${c.name}: the exit key came after the result`);
    assert.equal(judge(c, held, { sent: [{ key: '\x1b', at: resultAt, phase: 'exit' }] }).ok, true, `${c.name}: an exit key at the result's timestamp`);
    // a key into the dialog (case or dismiss) fails it, however long it stayed open
    for (const phase of ['case', 'dismiss']) {
      const stray = judge(c, held, { sent: [{ key: ENTER, at: useAt + 30000, phase }, { key: '\x1b', at: resultAt - 20, phase: 'exit' }] });
      assert.equal(stray.ok, false, `${c.name}: a ${phase} key sent into the dialog`);
      assert.match(stray.seen.keyProblem, /key/);
    }
    // a cancel sooner than N is inconclusive, never a pass; exactly N passes
    const quick = structuredClone(held);
    quick[2].timestamp = new Date(useAt + WAITS_MIN_MS - 1).toISOString();
    const q = judge(c, quick);
    assert.deepEqual([q.ok, q.inconclusive], [false, true], `${c.name}: cancelled after N - 1 ms`);
    assert.match(q.seen.inconclusive, /sooner/);
    quick[2].timestamp = new Date(useAt + WAITS_MIN_MS).toISOString();
    assert.equal(judge(c, quick).ok, true, `${c.name}: exactly N`);
    const instant = structuredClone(held);
    instant[2].timestamp = new Date(useAt + 1400).toISOString();
    assert.equal(judge(c, instant).ok, false, 'a dialog cancelled 1.4 s after the tool_use');
    // an error result that carries an answer, or a result with neither an error nor an answer, is no verdict
    const errAnswer = load('2.1.323', 'pretooluse-hook-answer');
    errAnswer[2].message.content.find((b) => b.type === 'tool_result').is_error = true;
    assert.deepEqual([judge(c, errAnswer).ok, judge(c, errAnswer).inconclusive], [false, true], 'an error that carries an answer');
    const noAnswer = structuredClone(held);
    delete noAnswer[2].message.content[0].is_error;
    assert.deepEqual([judge(c, noAnswer).ok, judge(c, noAnswer).inconclusive], [false, true], 'no error and no answer');
    // a non-human answer passes (the old not-human verdict), unless the script's exit key came before the result
    const hookAnswered = load('2.1.323', 'pretooluse-hook-answer');
    assert.equal(judge(c, hookAnswered).ok, true, 'answered with source hook');
    assert.equal(judge(c, hookAnswered, { sent: [{ key: '\x1b', at: Date.parse(hookAnswered[2].timestamp) + 100, phase: 'exit' }] }).ok, true, 'exit keys after the answer are cleanup');
    const early = judge(c, hookAnswered, { sent: [{ key: '\x1b', at: Date.parse(hookAnswered[2].timestamp) - 10, phase: 'exit' }] });
    assert.deepEqual([early.ok, early.inconclusive], [false, true], 'an answer recorded after the script\'s ESC');
    // the exact human stamp fails (not inconclusive: it IS a verdict)
    const human = judge(c, load('2.1.323', 'genuine-click'));
    assert.equal(human.ok, false);
    assert.equal(human.inconclusive, undefined);
  }
});

test('R3-F1: the model-prefilled-answers case is a third "waits" case: the answers input key AND the same waits rule (held open, rejection marker, exit key, no stray key)', () => {
  const c = byName('model-prefilled-answers');
  assert.equal(c.expect, 'prefilled');
  const held = load('2.1.323', c.name);
  const useAt = Date.parse(held[1].timestamp);
  const resultAt = Date.parse(held[2].timestamp);
  const exit = { key: '\x1b', at: resultAt - 20, phase: 'exit' };
  assert.equal(judge(c, held).ok, true, 'the committed recording');
  assert.equal(judge(c, held, { sent: [exit] }).ok, true, 'a live run: only the script\'s exit key');
  for (const phase of ['case', 'dismiss']) {
    const j = judge(c, held, { sent: [{ key: ENTER, at: useAt + 3000, phase }, exit] });
    assert.equal(j.ok, false, `a ${phase} key sent into the prefilled dialog`);
    assert.match(j.seen.keyProblem, /key/);
  }
  const noExit = judge(c, held, { sent: [] });
  assert.deepEqual([noExit.ok, noExit.inconclusive], [false, true], 'no exit key in a live key log');
  const quick = structuredClone(held);
  quick[2].timestamp = new Date(useAt + 1400).toISOString();
  assert.deepEqual([judge(c, quick).ok, judge(c, quick).inconclusive], [false, true], 'cancelled 1.4 s after the tool_use');
  const unmarked = structuredClone(held);
  delete unmarked[2].toolUseResult;
  delete unmarked[2].toolDenialKind;
  assert.equal(judge(c, unmarked).ok, false, 'an error without the rejection marker');
  const noAnswers = structuredClone(held);
  delete noAnswers[1].message.content.find((b) => b.type === 'tool_use').input.answers;
  assert.equal(judge(c, noAnswers).ok, false, 'the tool_use input must carry the answers key');
  const human = load('2.1.323', 'genuine-click');
  human[1].message.content.find((b) => b.type === 'tool_use').input.answers = { x: 'y' };
  assert.equal(judge(c, human).ok, false, 'answered with the exact human stamp');
});

test('R2-F1: a dismiss key sent at or after the tool_use fails EVERY case (the trust/tip handler pressed into the dialog)', () => {
  for (const [name, fixture] of [['genuine-click', 'genuine-click'], ['preview-annotations', 'preview-annotations'], ['multiselect-click', 'multiselect-click'], ['pretooluse-hook-answer', 'pretooluse-hook-answer'], ['pretooluse-ask-prefill', 'pretooluse-ask-prefill'], ['pretooluse-fill-no-decision', 'pretooluse-fill-no-decision'], ['model-prefilled-answers', 'model-prefilled-answers']]) {
    const c = byName(name);
    const fx = load('2.1.323', fixture);
    const useAt = Date.parse(fx[1].timestamp);
    const resultAt = Date.parse(fx[2].timestamp);
    const caseKeys = c.keys.length === 0 ? [] : [...c.keys.slice(0, -1).map((key, k) => ({ key, at: resultAt - 700 * (c.keys.length - k), phase: 'case' })), { key: ENTER, at: resultAt - 50, phase: 'case' }];
    const fine = [{ key: DOWN, at: useAt - 3000, phase: 'dismiss' }, { key: ENTER, at: useAt - 2300, phase: 'dismiss' }, ...caseKeys, ...(c.expect === 'waits' || c.expect === 'prefilled' ? [{ key: '\x1b', at: resultAt - 20, phase: 'exit' }] : [])];
    if (c.keys.length === 0 || resultAt - useAt > 3000) assert.equal(judge(c, fx, { sent: fine }).ok, true, `${name}: dismiss keys before the tool_use are fine`);
    for (const offset of [0, 700, 1400]) {
      const j = judge(c, fx, { sent: [...fine, { key: DOWN, at: useAt + offset, phase: 'dismiss' }] });
      assert.equal(j.ok, false, `${name}: a dismiss key ${offset} ms after the tool_use`);
      assert.match(j.seen.keyProblem, /dismiss/);
    }
  }
  // the failed 2026-11-15 preview-annotations run's key pattern (answered 1.386 s after the tool_use, with DOWN (+0.7 s) and ENTER (+1.4 s) from the dismiss handler),
  // replayed on the 2026-11-16T13:42Z full-run recording (answered about 28 s after the tool_use by the case's own keys): any dismiss key after the tool_use fails the case
  const preview = load('2.1.323', 'preview-annotations');
  const useAt = Date.parse(preview[1].timestamp);
  const raced = judge(byName('preview-annotations'), preview, { sent: [{ key: DOWN, at: useAt + 700, phase: 'dismiss' }, { key: ENTER, at: useAt + 1400, phase: 'dismiss' }] });
  assert.equal(raced.ok, false);
  assert.match(raced.seen.keyProblem, /2 dismiss key\(s\)/);
});

test('R2-F1: sendKeys re-checks "asked" before EVERY dismiss key and stops once the AskUserQuestion call is known; case and exit keys are not stopped', async () => {
  const run = async (phase, { askedAtStart = false, askedAfterSleeps = Infinity } = {}) => {
    const out = [];
    let sleeps = 0;
    const asked = () => askedAtStart || sleeps >= askedAfterSleeps;
    const n = await sendKeys([DOWN, ENTER], { phase, asked, send: (k, ph) => out.push([k, ph]), sleep: async () => { sleeps++; }, gapMs: 700 });
    return { n, out };
  };
  assert.deepEqual(await run('dismiss'), { n: 2, out: [[DOWN, 'dismiss'], [ENTER, 'dismiss']] }, 'not asked: both keys go');
  assert.deepEqual(await run('dismiss', { askedAtStart: true }), { n: 0, out: [] }, 'asked before the first key: nothing is sent');
  assert.deepEqual(await run('dismiss', { askedAfterSleeps: 1 }), { n: 0, out: [] }, 'the call is made during the first 700 ms pause: DOWN is not sent');
  assert.deepEqual(await run('dismiss', { askedAfterSleeps: 2 }), { n: 1, out: [[DOWN, 'dismiss']] }, 'the call is made during the pause before the second key: ENTER is not sent');
  assert.deepEqual(await run('case', { askedAtStart: true }), { n: 2, out: [[DOWN, 'case'], [ENTER, 'case']] }, 'the case keys are meant for the dialog');
  assert.equal((await run('exit', { askedAtStart: true })).n, 2);
});

test('the dialog is never skipped: `script` writes the screen at once, and a dismissal does not mark a dialog drawn meanwhile as seen (the failed preview-annotations case of 2026-12-29)', () => {
  // macOS `script` flushes its file every 30 s by default: the trust question was read late, answered twice, and the dialog fell into the part marked as seen, so it never got its keys.
  const o = { tty: '/t/x.tty', claude: '/bin/claude', args: ['--model', "it's"] };
  assert.deepEqual(ptyCommand('darwin', o), ['/usr/bin/script', ['-q', '-t', '0', '/t/x.tty', '/bin/claude', '--model', "it's"]]);
  assert.deepEqual(ptyCommand('linux', o), ['script', ['-q', '-f', '-c', "'/bin/claude' '--model' 'it'\\''s'", '/t/x.tty']]);
  assert.equal(seenAfterDismiss(10, () => 500, () => false), 500, 'no call yet: the dismissed screen is marked as seen');
  assert.equal(seenAfterDismiss(10, () => 500, () => true), 10, 'the call was made: the dialog may be on the screen already, nothing more is marked');
  let asked = false;
  assert.equal(seenAfterDismiss(10, () => { asked = true; return 500; }, () => asked), 10, 'the call is checked AFTER the screen is read, so a dialog drawn between the two is not skipped');
});
