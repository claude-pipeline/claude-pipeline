// Fix rounds get a narrow "verify these fixes" Fable brief at lower effort (plan 2026-11-11, "SIMPLER DESIGN"). Fable still reviews EVERY round of a
// medium/high-risk PR; only the brief (and the effort the proof expects) differs. `arbiter needed` picks the brief and stores it on the round;
// `arbiter apply` proves against the STORED brief. The real CLI runs from the checkout against a throwaway repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertExit } from './helpers/assert-exit.mjs';
import { createTmpRepo } from './helpers/tmprepo.mjs';
import { SHARED_FLOOR_DIR, floorEnv, scratchFloorDir } from './helpers/floor-env.mjs';
import { createFakeGh, NO_COMMENTS, pipelineYml, REPO_VIEW } from './helpers/fakegh-env.mjs';
import { BRIEFS, acceptedEfforts, effortsAtLeast, expectationOf, fixRoundCandidate, previousAccepts } from '../pipeline/lib/fix-verify.mjs';
import { proveModel } from '../pipeline/lib/transcript.mjs';
import { buildAgentLogLine, countArbiterCalls, countFixVerifyCalls, countOpusCalls } from '../pipeline/lib/agentlog.mjs';
import { agentLogLine, summarySections } from '../pipeline/lib/render.mjs';
import { decodeFromComment, encodeForComment } from '../pipeline/lib/state.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const bin = join(here, '..', 'pipeline', 'bin', 'pipeline.mjs');
const fakeCodex = join(here, 'fixtures', 'fake-codex.mjs');

const aFile = (changed) => Array.from({ length: 30 }, (_, i) => (i === 11 && changed ? 'export const v12 = compute(x.y);' : `export const v${i + 1} = ${i + 1};`)).join('\n') + '\n';
const bFile = (changed) => Array.from({ length: 8 }, (_, i) => (i === 2 && changed ? 'export const w3 = normalise(3);' : `export const w${i + 1} = ${i + 1};`)).join('\n') + '\n';
const finding = (over = {}) => ({
  title: 'Rename helper', file: 'src/b.js', line: 3, category: 'maintainability',
  detail: 'w3 says nothing about what it holds', reasoning: 'a vague name', testable: false, ...over,
});
const findingsOf = (suggestions = []) => ({ summary: 'Reviewed.', blocking: [], suggestions, worth_considering: [] });
const fenced = (obj) => `Done.\n\n\`\`\`json\n${JSON.stringify(obj)}\n\`\`\``;
const GH = [
  { match: '^pr view 7', stdoutJson: { title: 'Add compute', body: 'Adds compute() to a.js', headRefName: 'feat/x' } },
  { match: '^repo view', stdoutJson: REPO_VIEW },
  ...NO_COMMENTS,
];

// Every Fable round here comes from src/a.js being a path the config sends to Fable each round; src/b.js is the "fix" file.
// The existing tests below pin the Fable arbiter on every round (later_rounds_reviewer: fable); the Opus later-rounds tests set `opus` (the default) through YML_OPUS.
const YML = (extra = '') => `${pipelineYml()}review:\n  arbiter_always_paths: [src/a.js]\n  later_rounds_reviewer: fable\n${extra}`;
const YML_OPUS = (extra = '') => `${pipelineYml()}review:\n  arbiter_always_paths: [src/a.js]\n${extra}`;

function world(t, { yml = YML(), initFiles = {}, parentYml } = {}) {
  const repo = createTmpRepo({ highEffort: true });
  t.after(() => repo.cleanup());
  repo.write('.claude/pipeline.yml', yml);
  repo.write('.gitignore', '.review/\n');
  repo.write('src/a.js', aFile(false));
  repo.write('src/b.js', bFile(false));
  for (const [p, c] of Object.entries(initFiles)) repo.write(p, c);
  const initial = repo.commit('init');
  // A stacked PR: an unmerged parent branch (not the default branch) carries its own pipeline.yml, and the PR targets it, so the review base is the parent's head.
  let base = initial;
  let prBase = 'main';
  if (parentYml !== undefined) {
    repo.git(['branch', 'develop', initial]); // a parent config may name it as the default branch
    repo.branch('parent');
    repo.write('.claude/pipeline.yml', parentYml);
    base = repo.commit('parent');
    prBase = 'parent';
  }
  repo.branch('feat/x');
  repo.write('src/a.js', aFile(true));
  repo.write('src/big.js', Array.from({ length: 60 }, (_, i) => `export const big${i} = ${i};`).join('\n') + '\n');
  const head = repo.commit('feature');
  const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), 'cp-fixverify-')));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const withHead = (sha) => GH.map((e) => (e.match === '^pr view 7' ? { ...e, stdoutJson: { baseRefName: prBase, headRefOid: sha, ...e.stdoutJson } } : e));
  const fake = createFakeGh(withHead(head));
  // A round's files: { path: content } writes, { path: null } deletes, { path: { mv: oldPath } } renames.
  const applyFiles = (files) => {
    for (const [p, c] of Object.entries(files)) {
      if (c === null) repo.rm(p);
      else if (typeof c === 'object') repo.git(['mv', c.mv, p]);
      else repo.write(p, c);
    }
  };
  const w = {
    repo, base, head, scratch, headNow: head,
    cli(args, env = {}) {
      const merged = { ...process.env, ...fake.env, PIPELINE_CODEX: `node "${fakeCodex}"`, PIPELINE_LOCK_DIR: join(scratch, 'locks'), ...floorEnv(SHARED_FLOOR_DIR), ...env };
      for (const k of ['PIPELINE_TEST_MODE', 'FAKE_CODEX_OUTPUT', 'AI_AGENT', 'CLAUDE_CODE_EXECPATH']) if (!(k in env)) delete merged[k];
      const r = spawnSync(process.execPath, [bin, ...args], { cwd: repo.dir, env: merged, encoding: 'utf8' });
      let json = null;
      try { json = r.stdout ? JSON.parse(r.stdout) : null; } catch { /* the assertion on json will say so */ }
      return { code: r.status, json, stdout: r.stdout, stderr: r.stderr };
    },
    file(name, content) {
      const p = join(scratch, name);
      writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content));
      return p;
    },
    codex(round, findings, { from, to } = {}) {
      return w.cli(['codex-review', '--pr', '7', '--round', String(round), '--base', from ?? base, '--head', to ?? head, '--effort', 'high'], { FAKE_CODEX_OUTPUT: w.file(`findings-${round}.json`, findings) });
    },
    state: () => JSON.parse(readFileSync(join(repo.dir, '.review', 'state.json'), 'utf8')),
    edit(fn) {
      const s = w.state();
      fn(s);
      writeFileSync(join(repo.dir, '.review', 'state.json'), JSON.stringify(s, null, 2));
    },
    inputText: (n) => readFileSync(join(repo.dir, '.review', `round-${n}`, 'arbiter-input.md'), 'utf8'),
    // A Fable answer to the last `needed` of round n. effort / model / agentType steer what the proof sees.
    apply(n, needed, { effort = 'high', model = 'claude-fable-5-2', agentType = 'arbiter', answer, args = [] } = {}) {
      const root = join(scratch, `projects-${Math.random().toString(36).slice(2, 8)}`);
      const dir = join(root, '-tmp-work', 'session-1', 'subagents');
      mkdirSync(dir, { recursive: true });
      const lines = [
        { type: 'user', isSidechain: true, agentId: 'a1', message: { role: 'user', content: `ROUND: ${n}\nINPUT-DIGEST: ${needed.digest}\nRead the input file.` }, uuid: 'u-1' },
        {
          type: 'assistant', isSidechain: true, agentId: 'a1', requestId: 'req_1', effort, perTurnEffort: effort, uuid: 'a-1',
          message: { model, id: 'msg_1', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: fenced(answer ?? { rulings: [], findings: [] }) }] },
        },
      ];
      writeFileSync(join(dir, 'agent-a1.jsonl'), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
      writeFileSync(join(dir, 'agent-a1.meta.json'), JSON.stringify({ toolUseId: 'toolu_01', spawnDepth: 1, agentType, description: needed.tag }));
      return w.cli(['arbiter', 'apply', '--round', String(n), '--projects-dir', root, ...args]);
    },
    // Round 1 through Codex (one suggestion) and a proven Fable pass whose ruling on it is `ruling`.
    round1(ruling = 'ACCEPT') {
      assertExit(w.codex(1, findingsOf([finding()])), 0);
      const needed = w.cli(['arbiter', 'needed', '--round', '1']);
      assertExit(needed, 0, needed.stdout + needed.stderr);
      const a = w.apply(1, needed.json, { answer: { rulings: [{ id: 'R1-S1', ruling, confidence: 'high', reasoning: 'src/b.js:3 is a vague name' }], findings: [] } });
      assertExit(a, 0, a.stdout);
      return needed.json;
    },
    // A fix commit touching `files` ({ path: content }), then Codex round 2 over it.
    round2(files = { 'src/b.js': bFile(true) }) {
      applyFiles(files);
      const sha = repo.commit('fix round');
      fake.setScript(withHead(sha));
      w.headNow = sha;
      assertExit(w.codex(2, findingsOf(), { from: head, to: sha }), 0);
      return sha;
    },
    // A later fix round n (previous round's head -> new commit over `files`), Codex over it with `findings`.
    nextRound(n, files, findings = findingsOf()) {
      const from = w.headNow;
      applyFiles(files);
      const sha = repo.commit(`fix round ${n}`);
      fake.setScript(withHead(sha));
      w.headNow = sha;
      assertExit(w.codex(n, findings, { from, to: sha }), 0);
      return sha;
    },
    needed(n) { return w.cli(['arbiter', 'needed', '--round', String(n)]); },
    // What a `needed` of an older install left: the same input without the REVIEW-HEADER line and the Reviewer / Brief / Scope block, digest, tag and stored fields to match. -> the `needed` output with the new digest and tag.
    legacyInput(n, needed) {
      const file = join(repo.dir, '.review', `round-${n}`, 'arbiter-input.md');
      const body = readFileSync(file, 'utf8').replace(/^ROUND: \d+\nINPUT-DIGEST: [0-9a-f]{64}\n\n/, '').replace(/^REVIEW-HEADER: .*\n\n/, '').replace(/^Reviewer: .*\nBrief: .*\nScope: .*\n/m, '');
      const digest = createHash('sha256').update(body).digest('hex');
      writeFileSync(file, `ROUND: ${n}\nINPUT-DIGEST: ${digest}\n\n${body}`);
      const tag = `pipeline-arbiter R${n} ${digest.slice(0, 8)}`;
      w.edit((s) => {
        const a = s.rounds[n - 1].arbiter;
        for (const k of ['reviewer', 'reviewerReason', 'range', 'inventory']) delete a[k];
        Object.assign(a, { inputDigest: digest, tag });
      });
      return { ...needed, digest, tag };
    },
    // Replaces round n's input body with `fn(body)` (the body after the ROUND / INPUT-DIGEST lines), digest, tag and stored digest following. -> the `needed` output with the new digest and tag.
    rewriteInput(n, needed, fn) {
      const file = join(repo.dir, '.review', `round-${n}`, 'arbiter-input.md');
      const body = fn(readFileSync(file, 'utf8').replace(/^ROUND: \d+\nINPUT-DIGEST: [0-9a-f]{64}\n\n/, ''));
      const digest = createHash('sha256').update(body).digest('hex');
      writeFileSync(file, `ROUND: ${n}\nINPUT-DIGEST: ${digest}\n\n${body}`);
      const tag = `pipeline-arbiter R${n} ${digest.slice(0, 8)}`;
      w.edit((s) => { Object.assign(s.rounds[n - 1].arbiter, { inputDigest: digest, tag }); });
      return { ...needed, digest, tag };
    },
    // The base branch (main) gains a file the PR does not touch and is merged into the PR branch cleanly: Codex round n over it is a base-only round.
    mergeMain(n) {
      const from = w.headNow;
      repo.checkout('main');
      repo.write('docs/main-only.md', 'main moved\n');
      repo.commit('main moves');
      repo.checkout('feat/x');
      repo.git(['merge', '--no-edit', '-q', 'main']);
      const sha = repo.git(['rev-parse', 'HEAD']).trim();
      fake.setScript(withHead(sha));
      w.headNow = sha;
      return w.codex(n, findingsOf(), { from, to: sha });
    },
  };
  return w;
}

// A world at the moment a fix round starts: round 1 proven with an ACCEPT, the fix committed, Codex round 2 done. `arbiter needed --round 2` is the test's step.
function fixWorld(t, opts = {}) {
  const w = world(t, opts);
  w.round1('ACCEPT');
  w.round2(opts.files);
  return w;
}

// ---- brief selection -------------------------------------------------------------------------------------------------------------------------

test('arbiter needed: round 1 (whole-PR scope) is the full brief: agent arbiter at effort high', (t) => {
  const w = world(t);
  assertExit(w.codex(1, findingsOf([finding()])), 0);
  const r = w.needed(1);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.mode, r.json.scope, r.json.brief, r.json.effort, r.json.agent], ['review', 'whole-pr', 'full', 'high', 'arbiter']);
  assert.deepEqual([w.state().rounds[0].arbiter.brief, w.state().rounds[0].arbiter.effort, w.state().rounds[0].arbiter.agent], ['full', 'high', 'arbiter']);
  assert.doesNotMatch(w.inputText(1), /FIX-VERIFY/);
});

test('arbiter needed: a round-scoped Fable round after an ACCEPT round is fix-verify: agent arbiter-fix at effort medium, stored on the round', (t) => {
  const w = fixWorld(t);
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.mode, r.json.scope, r.json.brief, r.json.effort, r.json.agent], ['review', 'round', 'fix-verify', 'medium', 'arbiter-fix']);
  const stored = w.state().rounds[1].arbiter;
  assert.deepEqual([stored.brief, stored.effort, stored.agent, stored.mode, stored.scope], ['fix-verify', 'medium', 'arbiter-fix', 'review', 'round']);
  assert.match(r.json.tag, /^pipeline-arbiter R2 [0-9a-f]{8}$/);
});

test('arbiter needed: the fix-verify input lists the previous round\'s ACCEPT items and says what to do; the diff and JSON contract are the review ones', (t) => {
  const w = fixWorld(t);
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  const text = w.inputText(2);
  assert.match(text, /^ROUND: 2\nINPUT-DIGEST: [0-9a-f]{64}\n\nREVIEW-HEADER: reviewer=fable brief=fix-verify scope=round range=\S+\n\n# Fable review, round 2/);
  assert.match(text, /Mode: REVIEW/);
  assert.match(text, /Brief: FIX-VERIFY/);
  assert.match(text, /verify each fix is correct and complete/i);
  assert.match(text, /bugs or regressions the round diff introduces/i);
  assert.match(text, /do not re-review code outside the round diff unless a fix depends on it/i);
  // R1-F3: the defaults change nothing, so an ordinary fix round carries none of the late lane's added text
  assert.doesNotMatch(text, /Fix scope:|fix-specific|raise nothing about code outside|raise ONE finding/);
  assert.match(text, /findings/);
  // the ACCEPT item: id, title, file:line, detail, the ruling's reason
  assert.match(text, /R1-S1/);
  assert.match(text, /Rename helper/);
  assert.match(text, /src\/b\.js:3/);
  assert.match(text, /w3 says nothing about what it holds/);
  assert.match(text, /src\/b\.js:3 is a vague name/);
  assert.match(text, /only what changed in round 2/);
  assert.match(text, /# Items to rule on \(0\)/);
});

test('arbiter needed: the full brief for the same round is the input an older install wrote (no brief section at all)', (t) => {
  const w = fixWorld(t);
  w.edit((s) => { s.rounds[0].items[0].final.decision = 'REJECT'; }); // no ACCEPT in the previous round
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.brief, r.json.effort, r.json.agent], ['full', 'high', 'arbiter']);
  assert.doesNotMatch(w.inputText(2), /FIX-VERIFY|Brief: fix-verify/); // the digest-bound header says `Brief: full`, never the fix-verify section
});

// each of these flips fix-verify -> full
test('arbiter needed: whole-pr scope is the full brief (no earlier proven Fable pass to continue from)', (t) => {
  const w = fixWorld(t);
  w.edit((s) => { s.rounds[0].arbiter.proofOk = false; });
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.scope, r.json.brief, r.json.agent], ['whole-pr', 'full', 'arbiter']);
});

test('arbiter needed: a resolution-only round is the full brief', (t) => {
  const w = fixWorld(t);
  w.edit((s) => { Object.assign(s.rounds[1], { resolutionOnly: true, conflicted: [], conflictedCount: 0, blocks: [] }); });
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.scope, r.json.brief], ['round', 'full']);
});

test('arbiter needed: the previous counted round without an ACCEPT is the full brief (a FOLLOW-UP and a REJECT are not fixes)', (t) => {
  for (const decision of ['REJECT', 'FOLLOW-UP']) {
    const w = world(t);
    w.round1(decision);
    w.round2();
    const r = w.needed(2);
    assertExit(r, 0, r.stdout + r.stderr);
    assert.deepEqual([r.json.scope, r.json.brief, r.json.effort], ['round', 'full', 'high'], decision);
  }
});

test('arbiter needed: a hard-stop hit in the round range is the full brief', (t) => {
  const w = fixWorld(t, { yml: YML('hard_stops:\n  paths: [src/hard.js]\n'), files: { 'src/b.js': bFile(true), 'src/hard.js': 'export const h = 1;\n' } });
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.scope, r.json.brief, r.json.agent], ['round', 'full', 'arbiter']);
});

test('arbiter needed: a file matching review.arbiter_always_paths in the round range is the full brief', (t) => {
  const w = fixWorld(t, { files: { 'src/b.js': bFile(true), 'src/a.js': `${aFile(true)}export const more = 1;\n` } });
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.scope, r.json.brief], ['round', 'full']);
});

test('arbiter needed: a file matching risk.high_risk_paths in the round range is the full brief', (t) => {
  const w = fixWorld(t, { yml: YML(), files: { 'src/b.js': bFile(true) } });
  // the config the repo is at when `needed` runs is the one it reads: make src/b.js (the fix file) a high-risk path now
  writeFileSync(join(w.repo.dir, '.claude', 'pipeline.yml'), `${YML()}risk:\n  high_risk_paths: [src/b.js]\n`);
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.scope, r.json.brief], ['round', 'full']);
});

test('arbiter needed: a config that cannot be read is the full brief (fail closed)', (t) => {
  const w = fixWorld(t);
  writeFileSync(join(w.repo.dir, '.claude', 'pipeline.yml'), 'not: [valid');
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.scope, r.json.brief], ['round', 'full']);
});

// ---- eligibility: what the round was diffed against, the base-side config, size, --full ---------------------------------------------------------

test('arbiter needed: a round-scoped round whose review base is whole-pr (conflicting base merge fallback) is the full brief, with the reason', (t) => {
  const w = fixWorld(t);
  w.edit((s) => { s.rounds[1].reviewBaseKind = 'whole-pr'; });
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.scope, r.json.brief, r.json.agent], ['round', 'full', 'arbiter']);
  assert.match(r.json.briefReason, /review base kind "whole-pr"/);
  assert.match(w.state().rounds[1].arbiter.briefReason, /whole-pr/);
});

test('arbiter needed: a fix round whose base is a synthetic tree (base branch merged in cleanly) is the full brief, and says why', (t) => {
  const w = world(t);
  w.round1('ACCEPT');
  // main moves on (another PR's work), the branch takes it in with a clean merge, then the fix is committed
  w.repo.checkout('main');
  w.repo.write('src/other.js', 'export const other = 1;\n');
  w.repo.commit('other work on main');
  w.repo.checkout('feat/x');
  w.repo.git(['merge', '--no-edit', '-q', 'main']);
  w.round2();
  assert.equal(w.state().rounds[1].reviewBaseKind, 'synthetic');
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.scope, r.json.brief, r.json.effort, r.json.agent], ['round', 'full', 'high', 'arbiter']);
  assert.match(r.json.briefReason, /synthetic review base/);
  assert.equal(w.state().rounds[1].arbiter.briefReason, r.json.briefReason);
});

test('arbiter needed: a sensitive file the BASE side config lists is the full brief even when the working-tree config no longer lists it', (t) => {
  const w = fixWorld(t, { yml: YML('risk:\n  high_risk_paths: [src/b.js]\n'), files: { 'src/b.js': bFile(true) } });
  // clear the list in the working tree after the fact: the config committed at the fork point still has it
  writeFileSync(join(w.repo.dir, '.claude', 'pipeline.yml'), YML());
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.scope, r.json.brief], ['round', 'full']);
  assert.match(r.json.briefReason, /sensitive path .*base config/);
});

test('R2-B1 stacked PR: a parent branch that drops a sensitive path from its own config cannot admit fix-verify: the trusted default-branch config still lists it, so the round is full (no late lane involved)', (t) => {
  const trusted = YML().replace('[src/a.js]', '[src/a.js, src/b.js]');
  const w = fixWorld(t, { yml: trusted, parentYml: YML() });
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.scope, r.json.brief, r.json.agent], ['round', 'full', 'arbiter']);
  assert.match(r.json.briefReason, /sensitive path .*trusted config/);
  // R3-F1: the parent that also moves default_branch (the same pipeline.yml edit) leaves no readable trusted config: fail closed, not the narrow brief
  const nulled = fixWorld(t, { yml: trusted, parentYml: `${YML()}default_branch: develop\n` });
  const n = nulled.needed(2);
  assertExit(n, 0, n.stdout + n.stderr);
  assert.deepEqual([n.json.scope, n.json.brief, n.json.agent], ['round', 'full', 'arbiter']);
  assert.match(n.json.briefReason, /trusted .*config .*unavailable/);
  // the same stack with a parent that agrees with the trusted config stays on the narrow brief
  const same = fixWorld(t, { yml: YML(), parentYml: `${YML()}# parent branch, same settings\n` });
  assert.equal(same.needed(2).json.brief, 'fix-verify');
});

test('arbiter needed: a base-side hard-stop rule the working-tree config dropped is the full brief', (t) => {
  const w = fixWorld(t, { yml: YML('hard_stops:\n  paths: [src/hard.js]\n'), files: { 'src/b.js': bFile(true), 'src/hard.js': 'export const h = 1;\n' } });
  writeFileSync(join(w.repo.dir, '.claude', 'pipeline.yml'), YML());
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.scope, r.json.brief], ['round', 'full']);
  assert.match(r.json.briefReason, /hard-stop hit .*base config/);
});

test('arbiter needed: a base side config that cannot be read (no fork point, or one that holds no config) is the full brief, with the reason', (t) => {
  const w = fixWorld(t);
  w.edit((s) => { delete s.rounds[1].forkPoint; });
  let r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.brief, r.json.briefReason], ['full', 'the round records no fork point']);
  w.edit((s) => { s.rounds[1].forkPoint = '0'.repeat(40); });
  r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.equal(r.json.brief, 'full');
  assert.match(r.json.briefReason, /fork point/);
});

test('arbiter needed: a fix round that adds many lines in files nobody calls sensitive is the full brief (risk level is not low)', (t) => {
  const big = Array.from({ length: 200 }, (_, i) => `export const extra${i} = ${i};`).join('\n') + '\n';
  const w = fixWorld(t, { files: { 'src/b.js': bFile(true), 'src/extra.js': big } });
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.scope, r.json.brief, r.json.agent], ['round', 'full', 'arbiter']);
  assert.match(r.json.briefReason, /medium risk .*changed lines/);
});

test('arbiter needed: the fix-verify choice prints and stores its reason', (t) => {
  const w = fixWorld(t);
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.equal(r.json.brief, 'fix-verify');
  assert.match(r.json.briefReason, /^fix round: round 1 accepted 1 item\(s\)/);
  assert.equal(w.state().rounds[1].arbiter.briefReason, r.json.briefReason);
});

test('arbiter needed --full: forces the full brief (agent arbiter, effort high); the stored brief and the digest change, apply proves it as full', (t) => {
  const w = fixWorld(t);
  const auto = w.needed(2).json;
  assert.equal(auto.brief, 'fix-verify');
  const r = w.cli(['arbiter', 'needed', '--round', '2', '--full']);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.brief, r.json.effort, r.json.agent, r.json.briefReason], ['full', 'high', 'arbiter', 'forced by --full']);
  assert.notEqual(r.json.digest, auto.digest);
  assert.notEqual(r.json.tag, auto.tag);
  assert.doesNotMatch(w.inputText(2), /FIX-VERIFY|Brief: fix-verify/);
  const stored = w.state().rounds[1].arbiter;
  assert.deepEqual([stored.brief, stored.effort, stored.agent, stored.inputDigest], ['full', 'high', 'arbiter', r.json.digest]);
  const refused = w.apply(2, r.json, { effort: 'medium', agentType: 'arbiter-fix' });
  assert.notEqual(refused.code, 0);
  const a = w.apply(2, r.json, { effort: 'high', agentType: 'arbiter' });
  assertExit(a, 0, a.stdout);
  assert.equal(w.state().rounds[1].arbiter.proofOk, true);
});

test('arbiter needed --full is sticky: a plain needed afterwards (the retry paths) is still full / high / arbiter, forced by --full, until the round is proven', (t) => {
  const w = fixWorld(t);
  assert.equal(w.needed(2).json.brief, 'fix-verify');
  const forced = w.cli(['arbiter', 'needed', '--round', '2', '--full']);
  assertExit(forced, 0, forced.stdout + forced.stderr);
  assert.equal(w.state().rounds[1].arbiter.forcedFull, true);
  const again = w.needed(2);
  assertExit(again, 0, again.stdout + again.stderr);
  assert.deepEqual([again.json.brief, again.json.effort, again.json.agent, again.json.briefReason], ['full', 'high', 'arbiter', 'forced by --full']);
  assert.equal(again.json.digest, forced.json.digest, 'the same input as the forced one');
  assert.equal(w.state().rounds[1].arbiter.forcedFull, true);
  // an unproven pass (model-proof) and the retry: still full
  const bad = w.apply(2, again.json, { model: 'claude-sonnet-4-6', effort: 'high' });
  assert.notEqual(bad.code, 0);
  const retry = w.needed(2);
  assertExit(retry, 0, retry.stdout + retry.stderr);
  assert.deepEqual([retry.json.brief, retry.json.agent], ['full', 'arbiter']);
  // the proven pass at the forced brief ends it
  const ok = w.apply(2, retry.json, { effort: 'high', agentType: 'arbiter' });
  assertExit(ok, 0, ok.stdout);
  assert.equal(w.state().rounds[1].arbiter.proofOk, true);
});

test('arbiter needed without --full on a fresh fix round stores no forced choice', (t) => {
  const w = fixWorld(t);
  assert.equal(w.needed(2).json.brief, 'fix-verify');
  assert.equal(w.state().rounds[1].arbiter.forcedFull, undefined);
});

// ---- stored, not recomputed ------------------------------------------------------------------------------------------------------------------

test('arbiter needed re-run recomputes and re-stores the brief; the digest and tag change with it', (t) => {
  const w = fixWorld(t);
  const first = w.needed(2).json;
  assert.equal(first.brief, 'fix-verify');
  writeFileSync(join(w.repo.dir, '.claude', 'pipeline.yml'), YML('risk:\n  high_risk_paths: [src/b.js]\n'));
  const second = w.needed(2);
  assertExit(second, 0, second.stdout + second.stderr);
  assert.deepEqual([second.json.brief, second.json.effort, second.json.agent], ['full', 'high', 'arbiter']);
  assert.notEqual(second.json.digest, first.digest);
  assert.notEqual(second.json.tag, first.tag);
  const stored = w.state().rounds[1].arbiter;
  assert.deepEqual([stored.brief, stored.effort, stored.agent, stored.inputDigest], ['full', 'high', 'arbiter', second.json.digest]);
  // and back again
  writeFileSync(join(w.repo.dir, '.claude', 'pipeline.yml'), YML());
  const third = w.needed(2).json;
  assert.deepEqual([third.brief, third.digest, third.tag], ['fix-verify', first.digest, first.tag]);
});

test('arbiter apply proves against the STORED brief, not a recomputed one', (t) => {
  const w = fixWorld(t);
  const needed = w.needed(2).json;
  assert.equal(needed.brief, 'fix-verify');
  // the world changes after `needed` (the round would now be full): apply must not care
  writeFileSync(join(w.repo.dir, '.claude', 'pipeline.yml'), YML('risk:\n  high_risk_paths: [src/b.js]\n'));
  const r = w.apply(2, needed, { effort: 'medium', agentType: 'arbiter-fix' });
  assertExit(r, 0, r.stdout);
  assert.equal(r.json.ok, true);
  assert.equal(w.state().rounds[1].arbiter.proofOk, true);
  assert.deepEqual(w.state().rounds[1].modelProof.effort, 'medium');
});

// ---- apply: the proof ------------------------------------------------------------------------------------------------------------------------

test('arbiter apply: a fix-verify round is proven at medium, and at any higher effort; low and other agents are refused', (t) => {
  for (const [effort, agentType, ok] of [['medium', 'arbiter-fix', true], ['high', 'arbiter-fix', true], ['xhigh', 'arbiter-fix', true], ['low', 'arbiter-fix', false], ['medium', 'arbiter', false]]) {
    const w = fixWorld(t);
    const needed = w.needed(2).json;
    const r = w.apply(2, needed, { effort, agentType });
    assert.equal(r.code, ok ? 0 : 1, `${effort} / ${agentType}: ${r.stdout}`);
    assert.equal(r.json.ok, ok, `${effort} / ${agentType}`);
    assert.equal(w.state().rounds[1].arbiter.proofOk, ok);
    if (!ok) assert.match(r.json.errors.join('\n'), /unexpected (effort|agent type)/);
    if (ok) assert.equal(r.json.brief, 'fix-verify');
  }
});

test('arbiter apply: a full round refuses medium (and still takes high), and refuses the fix agent', (t) => {
  const w = world(t);
  assertExit(w.codex(1, findingsOf([finding()])), 0);
  const needed = w.needed(1).json;
  const medium = w.apply(1, needed, { effort: 'medium' });
  assertExit(medium, 1, medium.stdout);
  assert.match(medium.json.errors.join('\n'), /unexpected effort medium/);
  assert.equal(w.state().rounds[0].arbiter.proofOk, false);
  const fixAgent = w.apply(1, needed, { effort: 'high', agentType: 'arbiter-fix' });
  assertExit(fixAgent, 1, fixAgent.stdout);
  assert.match(fixAgent.json.errors.join('\n'), /unexpected agent type arbiter-fix/);
  const answer = { rulings: [{ id: 'R1-S1', ruling: 'REJECT', confidence: 'high', reasoning: 'src/b.js:3 is fine' }], findings: [] };
  const ok = w.apply(1, needed, { effort: 'high', answer });
  assertExit(ok, 0, ok.stdout);
  assert.equal(ok.json.brief, undefined, 'a full round\'s output is the one it always was');
});

test('arbiter apply: a non-Fable model is refused on either brief', (t) => {
  const full = world(t);
  assertExit(full.codex(1, findingsOf([finding()])), 0);
  const nf = full.needed(1).json;
  const r1 = full.apply(1, nf, { model: 'claude-sonnet-4-6', effort: 'high' });
  assertExit(r1, 1, r1.stdout);
  assert.match(r1.json.errors.join('\n'), /unexpected model claude-sonnet-4-6/);

  const fix = fixWorld(t);
  const nx = fix.needed(2).json;
  const r2 = fix.apply(2, nx, { model: 'claude-opus-4-6', effort: 'medium', agentType: 'arbiter-fix' });
  assertExit(r2, 1, r2.stdout);
  assert.match(r2.json.errors.join('\n'), /unexpected model claude-opus-4-6/);
  assert.equal(fix.state().rounds[1].arbiter.proofOk, false);
});

test('arbiter apply: round state from before this change (no brief fields) is the full brief at effort high', (t) => {
  const w = fixWorld(t);
  const needed = w.needed(2).json;
  assert.equal(needed.brief, 'fix-verify');
  const legacy = w.legacyInput(2, needed);
  w.edit((s) => { for (const k of ['brief', 'effort', 'agent']) delete s.rounds[1].arbiter[k]; });
  const medium = w.apply(2, legacy, { effort: 'medium', agentType: 'arbiter-fix' });
  assertExit(medium, 1, medium.stdout);
  const high = w.apply(2, legacy, { effort: 'high', agentType: 'arbiter' });
  assertExit(high, 0, high.stdout);
  assert.equal(w.state().rounds[1].arbiter.proofOk, true);
});

test('arbiter apply: the test-mode expectation flags still override the effort exactly, on either brief', (t) => {
  const w = fixWorld(t);
  const needed = w.needed(2).json;
  const r = w.apply(2, needed, { effort: 'low', agentType: 'arbiter-fix', args: ['--expect-effort', 'low'] });
  assert.equal(r.json.ok, false, 'without PIPELINE_TEST_MODE the flag is ignored');
  assert.match(r.json.note ?? '', /ignored/);
});

// ---- the pure parts --------------------------------------------------------------------------------------------------------------------------

test('fix-verify lib: expectations, accepted efforts and the state-only conditions', () => {
  assert.deepEqual(BRIEFS['fix-verify'], { brief: 'fix-verify', effort: 'medium', agent: 'arbiter-fix' });
  assert.deepEqual(BRIEFS.full, { brief: 'full', effort: 'high', agent: 'arbiter' });
  assert.deepEqual(effortsAtLeast('medium'), ['medium', 'high', 'xhigh', 'max']);
  assert.equal(acceptedEfforts(BRIEFS.full), 'high');
  assert.deepEqual(acceptedEfforts(BRIEFS['fix-verify']), ['medium', 'high', 'xhigh', 'max']);
  assert.equal(expectationOf(undefined).brief, 'full');
  assert.equal(expectationOf({}).brief, 'full');
  assert.equal(expectationOf({ brief: 'bogus', mode: 'review' }).brief, 'full');
  assert.equal(expectationOf({ brief: 'fix-verify', mode: 'dispute' }).brief, 'full', 'a dispute input is never a fix-verify one');
  assert.equal(expectationOf({ brief: 'fix-verify', mode: 'review' }).brief, 'fix-verify');
  assert.equal(expectationOf({ brief: 'fix-verify', mode: 'review', forcedFull: true }).brief, 'full', 'a forced --full is never a fix-verify expectation');

  const acc = { final: { decision: 'ACCEPT', needsHuman: false } };
  const rounds = [
    { n: 1, items: [acc] },
    { n: 2, baseOnly: true, items: [] },
    { n: 3, fableRefresh: true, items: [] },
    { n: 4, items: [] },
  ];
  const state = { rounds };
  assert.deepEqual(previousAccepts(state, 4)?.round, 1, 'uncounted rounds in between are skipped');
  assert.equal(previousAccepts(state, 4)?.accepted.length, 1);
  assert.equal(previousAccepts(state, 1), null);
  // Failure caught (#728): the free test-only round reviews the PR's own commits and can accept items; the round after it was briefed with the earlier counted round's accepts instead of the free round's.
  const free = { rounds: [{ n: 1, items: [acc] }, { n: 2, testOnly: true, items: [{ ...acc, id: 'B' }] }, { n: 3, items: [] }] };
  assert.deepEqual([previousAccepts(free, 3)?.round, previousAccepts(free, 3)?.accepted[0]?.id], [2, 'B']);
  assert.equal(previousAccepts({ rounds: [{ n: 1, items: [{ final: { decision: 'ACCEPT', needsHuman: true } }] }] }, 2)?.accepted.length, 0, 'an ACCEPT still waiting for a human is not a fix');
  const next = { n: 4 };
  assert.equal(fixRoundCandidate(state, next, { scope: 'round' }).ok, true);
  assert.equal(fixRoundCandidate(state, next, { scope: 'whole-pr' }).ok, false);
  assert.equal(fixRoundCandidate(state, { n: 4, fableRefresh: true }, { scope: 'round' }).ok, false);
  assert.equal(fixRoundCandidate(state, { n: 4, resolutionOnly: true }, { scope: 'round' }).ok, false);
  // the review base kind is an allow-list: a plain previous-round slice, or a round stored before the kind existed
  assert.equal(fixRoundCandidate(state, { n: 4, reviewBaseKind: 'previous' }, { scope: 'round' }).ok, true);
  for (const kind of ['whole-pr', 'synthetic', 'resolution', 'bogus', null, '']) {
    assert.equal(fixRoundCandidate(state, { n: 4, reviewBaseKind: kind }, { scope: 'round' }).ok, false, String(kind));
  }
  assert.equal(fixRoundCandidate({ rounds: [{ n: 1, items: [] }] }, { n: 2 }, { scope: 'round' }).ok, false);
  assert.equal(fixRoundCandidate({ rounds: [] }, { n: 1 }, { scope: 'round' }).ok, false);
});

test('proveModel: a list of accepted efforts accepts any of them and refuses the rest; an empty or non-string list is an invalid expectation', () => {
  const line = (effort) => JSON.stringify({ type: 'assistant', effort, perTurnEffort: effort, message: { model: 'claude-fable-5-2', id: 'm', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: fenced({ rulings: [] }) }] } });
  const user = JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } });
  const run = (effort, expectEffort) => proveModel({ jsonlText: `${user}\n${line(effort)}\n`, metaText: '{}', expectModelPrefix: 'claude-fable-', expectEffort });
  assert.equal(run('medium', ['medium', 'high']).ok, true);
  assert.equal(run('high', ['medium', 'high']).ok, true);
  assert.match(run('low', ['medium', 'high']).errors.join('\n'), /unexpected effort low/);
  assert.match(run('high', []).errors.join('\n'), /invalid expectation: expectEffort/);
  assert.match(run('high', ['']).errors.join('\n'), /invalid expectation: expectEffort/);
  assert.equal(run('high', 'high').ok, true, 'a single string is still exact');
  assert.match(run('medium', 'high').errors.join('\n'), /unexpected effort medium/);
});

// ---- telemetry -------------------------------------------------------------------------------------------------------------------------------

test('telemetry: the agent-log line shows the Fable passes and how many were fix-verify; a run with none reads as before', () => {
  const state = {
    risk: 'high',
    rounds: [
      { n: 1, arbiter: { proofOk: true, brief: 'full' }, items: [] },
      { n: 2, arbiter: { proofOk: true, brief: 'fix-verify' }, items: [] },
      { n: 3, arbiter: { proofOk: true, brief: 'fix-verify' }, items: [{ id: 'R3-S1', arbiter: { ruling: 'ACCEPT' } }] },
      { n: 4, arbiter: { proofOk: false, brief: 'fix-verify' }, items: [] },
      { n: 5, items: [] },
    ],
  };
  assert.equal(countArbiterCalls(state), 3, 'a proven zero-item Fable round is a pass too');
  assert.equal(countFixVerifyCalls(state), 2, 'only proven fix-verify passes');
  assert.equal(countFixVerifyCalls(null), 0);
  assert.match(buildAgentLogLine({ state, pr: 9, title: 't', outcome: 'merged', now: new Date('2026-11-11T00:00:00Z') }), /rounds 5 · arbiter 3 \(fix-verify 2\) · merged$/);
  assert.equal(agentLogLine({ date: '2026-11-11', pr: 1, title: 't', risk: 'low', rounds: 2, arbiterCalls: 1, outcome: 'merged' }), '- 2026-11-11 · #1 · t · risk low · rounds 2 · arbiter 1 · merged');
  assert.equal(agentLogLine({ date: '2026-11-11', pr: 1, title: 't', risk: 'low', rounds: 2, arbiterCalls: 2, fixVerifyCalls: 1, outcome: 'merged' }), '- 2026-11-11 · #1 · t · risk low · rounds 2 · arbiter 2 (fix-verify 1) · merged');
  // Opus passes are named, so a log reader sees how many of the arbiter passes were not Fable
  const mixed = { rounds: [{ n: 1, arbiter: { proofOk: true, reviewer: 'fable' }, items: [] }, { n: 2, arbiter: { proofOk: true, brief: 'fix-verify', reviewer: 'opus' }, items: [] }, { n: 3, arbiter: { proofOk: false, reviewer: 'opus' }, items: [] }] };
  assert.equal(countOpusCalls(mixed), 1, 'only proven Opus passes');
  assert.match(buildAgentLogLine({ state: mixed, pr: 9, title: 't', outcome: 'merged', now: new Date('2026-11-11T00:00:00Z') }), /rounds 3 · arbiter 2 \(fix-verify 1, opus 1\) · merged$/);
  assert.match(agentLogLine({ date: '2026-11-11', pr: 1, title: 't', risk: 'low', rounds: 2, arbiterCalls: 2, opusCalls: 1, outcome: 'merged' }), /arbiter 2 \(opus 1\) · merged$/);
});

test('arbiter needed: a P-path-only round range is the fix-verify brief when risk.ignore_hard_stop_rules lists P-path in BOTH configs, the full brief when it does not', (t) => {
  const ignoring = 'risk:\n  ignore_hard_stop_rules: [P-path]\n';
  const w = fixWorld(t, { yml: YML(`hard_stops:\n  paths: [src/hard.js]\n${ignoring}`), files: { 'src/b.js': bFile(true), 'src/hard.js': 'export const h = 1;\n' } });
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.scope, r.json.brief, r.json.agent], ['round', 'fix-verify', 'arbiter-fix']);
  // the list is only in the working tree: the committed (base) config still counts the hit, so the brief is full
  const w2 = fixWorld(t, { yml: YML('hard_stops:\n  paths: [src/hard.js]\n'), files: { 'src/b.js': bFile(true), 'src/hard.js': 'export const h = 1;\n' } });
  writeFileSync(join(w2.repo.dir, '.claude', 'pipeline.yml'), YML(`hard_stops:\n  paths: [src/hard.js]\n${ignoring}`));
  const r2 = w2.needed(2);
  assertExit(r2, 0, r2.stdout + r2.stderr);
  assert.deepEqual([r2.json.scope, r2.json.brief], ['round', 'full']);
});

// ---- #374 change 2: the late lane (review.fix_verify_after_round) ----------------------------------------------------------------------------------------

// Both fix files are sensitive (arbiter_always_paths), so without the setting every fix round is full; with it set in the working-tree, fork-point AND trusted
// config (all the same file here) a counted round above N may take the narrow brief.
const LATE = (after = 1, extra = '') => `${pipelineYml()}review:\n  arbiter_always_paths: [src/a.js, src/b.js]\n${after === null ? '' : `  fix_verify_after_round: ${after}\n`}${extra}`;
const bigFix = Array.from({ length: 170 }, (_, i) => `export const z${i} = ${i};`).join('\n') + '\n';

test('late lane: counted round 2 > fix_verify_after_round 1 on sensitive paths gets fix-verify, with the late reason and the fix scope in the input', (t) => {
  const w = fixWorld(t, { yml: LATE(1) });
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.brief, r.json.agent, r.json.effort], ['fix-verify', 'arbiter-fix', 'medium']);
  assert.match(r.json.briefReason, /late fix round: counted round 2 > review\.fix_verify_after_round 1; sensitive paths allowed/);
  assert.match(w.inputText(2), /Fix scope: \d+ non-test added line\(s\) \(limit 150\), 0 new non-test file\(s\)/);
  assert.match(w.inputText(2), /verify each listed fix, then look for regressions in the round diff/);
  // R1-F3: the narrowing keeps the exception, so an incomplete fix whose evidence lies outside the round diff can still be raised
  assert.match(w.inputText(2), /raise nothing about code outside the round diff unless a listed fix is incomplete or wrong because of it/);
  assert.doesNotMatch(w.inputText(2), /raise nothing about code outside the round diff\. /);
});

test('late lane: round 2 is NOT late when fix_verify_after_round is 2 (round 3 is the first); an unset key, or a sensitive path without it, stays full', (t) => {
  const atRound = fixWorld(t, { yml: LATE(2) });
  assert.equal(atRound.needed(2).json.brief, 'full');
  assert.match(atRound.needed(2).json.briefReason, /sensitive path in the round range/);
  const off = fixWorld(t, { yml: LATE(null) });
  assert.equal(off.needed(2).json.brief, 'full');
});

test('late lane: a setting that only the working tree has (the base config lacks it) does not count', (t) => {
  const w = fixWorld(t, { yml: LATE(null) });
  w.repo.write('.claude/pipeline.yml', LATE(1));
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.equal(r.json.brief, 'full', 'a PR cannot enable the lane for itself');
});

test('late lane: a flagged fix scope (a 170-line fix, over review.fix_round_max_lines 150; or a new source file) falls back to the full brief', (t) => {
  const big = fixWorld(t, { yml: LATE(1), files: { 'src/b.js': bigFix } });
  const r = big.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.equal(r.json.brief, 'full');
  assert.match(r.json.briefReason, /late fix round: the fix scope is flagged \(170 non-test added lines > 150/);
  const fresh = fixWorld(t, { yml: LATE(1), files: { 'src/b.js': bFile(true), 'src/helper.js': 'export const h = 1;\n' } });
  assert.match(fresh.needed(2).json.briefReason, /new non-test file: src\/helper\.js/);
});

test('late lane: an R4-pipeline hit in the round range stays full (only a P-path is discounted)', (t) => {
  const w = fixWorld(t, { yml: LATE(1), initFiles: { '.github/workflows/ci.yml': 'name: ci\non: push\n' }, files: { 'src/b.js': bFile(true), '.github/workflows/ci.yml': 'name: ci\non: [push, pull_request]\n' } });
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.equal(r.json.brief, 'full');
  assert.match(r.json.briefReason, /hard-stop hit in the round range/);
});

test('late lane: a size driver (the round range alone is medium by size) stays full; a path-only high risk does not', (t) => {
  const w = fixWorld(t, { yml: LATE(1, '  light_lane_max_lines: 1\nrisk:\n  medium_lines: 1\n') });
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.equal(r.json.brief, 'full');
  assert.match(r.json.briefReason, /round's own range is medium risk/);
  const pathOnly = fixWorld(t, { yml: LATE(1, 'risk:\n  high_risk_paths: [src/b.js]\n') });
  const p = pathOnly.needed(2);
  assertExit(p, 0, p.stdout + p.stderr);
  assert.equal(p.json.brief, 'fix-verify', 'high_risk_paths alone is the path driver the late lane allows');
});

test('late lane: a P-path hit is discounted WITHOUT risk.ignore_hard_stop_rules (R7); outside the late lane the same range is full', (t) => {
  const initFiles = { 'src/hard.js': 'export const h = 1;\n' };
  const files = { 'src/b.js': bFile(true), 'src/hard.js': 'export const h = 2;\n' };
  const hard = 'hard_stops:\n  paths: [src/hard.js]\n';
  const late = fixWorld(t, { yml: LATE(1, hard), initFiles, files });
  const r = late.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.brief, r.json.agent], ['fix-verify', 'arbiter-fix']);
  const early = fixWorld(t, { yml: LATE(2, hard), initFiles, files });
  assert.equal(early.needed(2).json.brief, 'full');
});

test('late lane, R3 over three rounds: round 2 widens integrity.test_globs, round 3 adds a helper there: the fork-point config calls it a new source file, so the round is full', (t) => {
  const widened = `${LATE(1, '  max_rounds: 4\n')}integrity:\n  test_globs: ['helpers/**', 'test/**', '**/*.test.*']\n`;
  const w = world(t, { yml: LATE(1, '  max_rounds: 4\n') });
  w.round1('ACCEPT');
  w.nextRound(2, { 'src/b.js': bFile(true), '.claude/pipeline.yml': widened }, findingsOf([finding({ title: 'Another rename', line: 5 })]));
  const n2 = w.needed(2);
  assertExit(n2, 0, n2.stdout + n2.stderr);
  assert.equal(n2.json.brief, 'full', 'editing pipeline.yml is an R4-pipeline hit');
  const a2 = w.apply(2, n2.json, { answer: { rulings: [{ id: 'R2-S1', ruling: 'ACCEPT', confidence: 'high', reasoning: 'src/b.js:5 is vague' }], findings: [] } });
  assertExit(a2, 0, a2.stdout);
  w.nextRound(3, { 'helpers/make.js': 'export const make = () => 1;\n' });
  const n3 = w.needed(3);
  assertExit(n3, 0, n3.stdout + n3.stderr);
  assert.equal(n3.json.brief, 'full');
  assert.match(n3.json.briefReason, /late fix round: the fix scope is flagged \(new non-test file: helpers\/make\.js\)/);
});

// ---- review.post_max_suggestions wired into `arbiter apply` (#374 PR B). maxRounds is edited to -1 so round 1 counts as "past max + 1" without owner grants. ----

function applyPastMax(t, policy, { parentPolicy, pin } = {}) {
  const yml = (p) => YML(p === undefined ? '' : `  post_max_suggestions: ${p}\n`);
  const w = world(t, { yml: yml(policy), ...(parentPolicy === undefined ? {} : { parentYml: `${yml(parentPolicy)}# the parent branch's own copy\n` }) });
  assertExit(w.codex(1, findingsOf([finding({ file: 'src/big.js' })])), 0); // src/big.js is a file the PR changed: the location resolves, so the item is low severity
  w.edit((s) => { s.maxRounds = -1; if (pin !== undefined) s.rounds[0].trustedConfigSha = pin.sha; });
  const needed = w.needed(1);
  assertExit(needed, 0, needed.stdout + needed.stderr);
  const a = w.apply(1, needed.json, { answer: { rulings: [{ id: 'R1-S1', ruling: 'ACCEPT', confidence: 'high', reasoning: 'src/big.js:3 is a vague name' }], findings: [] } });
  assertExit(a, 0, a.stdout + a.stderr);
  return w;
}

test('arbiter apply: past the limit with post_max_suggestions follow-up, a low-severity arbiter ACCEPT is stored as a FOLLOW-UP with postMax, state version 6', (t) => {
  const w = applyPastMax(t, 'follow-up');
  const item = w.state().rounds[0].items.find((i) => i.id === 'R1-S1');
  assert.deepEqual([item.final.decision, item.final.by, item.final.postMax.ordinal, item.final.postMax.max, item.final.postMax.from], ['FOLLOW-UP', 'arbiter', 1, -1, 'ACCEPT']);
  assert.equal(w.state().version, 6);
});

test('arbiter apply: the default policy (review) keeps the same arbiter ACCEPT past the limit, and the state version stays 1', (t) => {
  for (const policy of [undefined, 'review']) {
    const w = applyPastMax(t, policy);
    const item = w.state().rounds[0].items.find((i) => i.id === 'R1-S1');
    assert.deepEqual([item.final.decision, item.final.postMax], ['ACCEPT', undefined], String(policy));
    assert.equal(w.state().version, 1);
  }
});

// R1-B2: the trusted default-branch config (round.trustedConfigSha) must agree too. A stacked PR's fork point and working tree are the unmerged parent's, which the author controls.
test('arbiter apply: a stacked PR whose parent branch and working tree say follow-up but the default branch says review (or whose trusted config is missing) keeps the ACCEPT; all three follow-up converts it', (t) => {
  const stacked = applyPastMax(t, 'review', { parentPolicy: 'follow-up' });
  assert.equal(stacked.state().rounds[0].items.find((i) => i.id === 'R1-S1').final.decision, 'ACCEPT', 'trusted config says review');
  for (const sha of [null, '', '0'.repeat(40)]) {
    const w = applyPastMax(t, 'follow-up', { pin: { sha } });
    assert.equal(w.state().rounds[0].items.find((i) => i.id === 'R1-S1').final.decision, 'ACCEPT', `trusted config unavailable (${JSON.stringify(sha)})`);
  }
  const all = applyPastMax(t, 'follow-up', { parentPolicy: 'follow-up' });
  assert.equal(all.state().rounds[0].items.find((i) => i.id === 'R1-S1').final.decision, 'FOLLOW-UP', 'all three configs say follow-up');
});

// ---- a round finished after HEAD moved -------------------------------------------------------------------------------------------------------

test('arbiter needed: the input says the checkout is at a later commit than the reviewed head only when HEAD moved past toHead', (t) => {
  const w = world(t);
  assertExit(w.codex(1, findingsOf([finding()])), 0);
  assertExit(w.needed(1), 0);
  assert.doesNotMatch(w.inputText(1), /checked out at a later commit/);
  w.repo.write('src/b.js', bFile(true));
  w.repo.commit('moved');
  assertExit(w.needed(1), 0);
  const text = w.inputText(1);
  assert.match(text, /checked out at a later commit than this round's reviewed head [0-9a-f]{12}/);
  assert.ok(text.indexOf('checked out at a later commit') < text.indexOf('# Items to rule on'), 'near the top of the input');
});

test('arbiter needed: a round whose HEAD moved on before its Fable pass shows the code the round reviewed, not the moved HEAD (Fable ruling on code Codex never saw)', (t) => {
  const w = world(t);
  assertExit(w.codex(1, findingsOf([finding()])), 0);
  w.repo.write('src/b.js', bFile(true));
  w.repo.commit('moved');
  const r = w.needed(1);
  assertExit(r, 0, r.stdout + r.stderr);
  const text = w.inputText(1);
  assert.match(text, /export const w3 = 3;/);
  assert.doesNotMatch(text, /normalise\(3\)/);
});

// ---- Opus on ordinary later rounds (plan 2026-12-01-cp-opus-later-rounds) ---------------------------------------------------------------------------------------

const OPUS = { model: 'claude-opus-5-5', agentType: 'arbiter-opus-fix', effort: 'medium' };

// Failure caught: the rule never sends a later fix round to Opus (the Fable spend the change exists to cut stays), or sends it to the wrong agent / effort.
test('Opus later round: a later fix round is arbiter-opus-fix at medium, an Opus transcript proves it, the state needs version 13, and a Fable transcript on it is refused', (t) => {
  const w = fixWorld(t, { yml: YML_OPUS() });
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.reviewer, r.json.agent, r.json.brief, r.json.effort], ['opus', 'arbiter-opus-fix', 'fix-verify', 'medium']);
  assert.match(w.inputText(2), /^# Opus review, round 2\nReviewer: opus\nBrief: fix-verify\nScope: round\n/m);
  const wrong = w.apply(2, r.json, { effort: 'medium', agentType: 'arbiter-opus-fix' }); // a Fable model on an Opus round
  assertExit(wrong, 1, wrong.stdout);
  assert.notEqual(w.state().rounds[1].arbiter.proofOk, true, 'a Fable transcript must not prove an Opus round');
  const finding2 = { bucket: 'SUGGESTION', category: 'maintainability', title: 'vague name', file: 'src/b.js', line: 3, detail: 'w3 is a vague name', ruling: 'FOLLOW-UP', confidence: 'high', reasoning: 'src/b.js:3 is a vague name' };
  const ok = w.apply(2, r.json, { ...OPUS, answer: { rulings: [], findings: [finding2] } });
  assertExit(ok, 0, ok.stdout);
  assert.equal(w.state().rounds[1].arbiter.reviewer, 'opus');
  assert.equal(w.state().rounds[1].items.find((i) => i.source === 'fable').arbiter.reviewer, 'opus', 'the finding records who raised it, whoever rules on it later');
  assert.equal(w.state().version, 13);
  assert.equal(w.state().rounds[0].arbiter.reviewer, 'fable', 'round 1 stays Fable');
});

// Failure caught: an Opus older than the pinned minimum proves a round (a stale alias answers it).
test('Opus later round: claude-opus-5-0 is refused stale-opus, nothing is proven', (t) => {
  const w = fixWorld(t, { yml: YML_OPUS() });
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  const a = w.apply(2, r.json, { ...OPUS, model: 'claude-opus-5-0' });
  assertExit(a, 1, a.stdout);
  assert.equal(a.json.error, 'stale-opus');
  assert.equal(w.state().rounds[1].arbiter.proofOk, undefined);
});

// Failure caught: an edited state (brief swapped) lets an Opus pass prove an input that stated something else.
test('Opus later round: an edited stored brief no longer matches the digest-bound input header (input-mismatch)', (t) => {
  const w = fixWorld(t, { yml: YML_OPUS() });
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  w.edit((s) => { s.rounds[1].arbiter.brief = 'full'; s.rounds[1].arbiter.agent = 'arbiter-opus'; });
  const a = w.apply(2, r.json, { model: 'claude-opus-5-5', agentType: 'arbiter-opus', effort: 'high' });
  assertExit(a, 1, a.stdout);
  assert.equal(a.json.error, 'input-mismatch');
});

// Failure caught: a round whose Codex review was replaced by an Opus substitute is reviewed by Opus twice and by no other model; and a state edit cannot choose Opus for it.
test('Opus later round: a first review by substitute-opus keeps the round on Fable, and an edited state choosing Opus is refused at apply', (t) => {
  const w = fixWorld(t, { yml: YML_OPUS() });
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  w.edit((s) => { s.rounds[1].substitute = { agent: 'substitute-opus' }; });
  const a = w.apply(2, r.json, OPUS);
  assertExit(a, 1, a.stdout);
  assert.equal(a.json.error, 'opus-not-eligible');
  const again = w.needed(2);
  assertExit(again, 0, again.stdout + again.stderr);
  assert.deepEqual([again.json.reviewer, again.json.agent], ['fable', 'arbiter-fix']);
});

// Failure caught: a later round that adds a sensitive file no Fable round read is waved through by Opus.
test('Opus later round: a sensitive file outside what Fable read sends the round to Fable; one Fable already read stays Opus', (t) => {
  const w = fixWorld(t, { yml: `${pipelineYml()}review:\n  arbiter_always_paths: [src/a.js, src/b.js]\n` });
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.reviewer, r.json.agent], ['fable', 'arbiter']); // a sensitive path in the round is also the full brief
  assert.match(r.json.reviewerReason, /sensitive file/);
  const covered = fixWorld(t, { yml: YML_OPUS(), files: { 'src/a.js': aFile(false) } }); // src/a.js is sensitive, but the whole-PR pass read it
  const c = covered.needed(2);
  assertExit(c, 0, c.stdout + c.stderr);
  assert.equal(c.json.reviewer, 'opus');
});

// #1023. Failure caught: chooseBrief calls a round with a counted hard-stop hit "not ordinary" (full brief) but the reviewer rule only read the two sensitive-path lists, so a round that adds
// new database / auth / pipeline code on a file outside risk.high_risk_paths and review.arbiter_always_paths went to Opus. A hit the config ignores (risk.ignore_hard_stop_rules) is not counted.
test('#1023 Opus later round: a counted hard-stop hit in the round range sends it to Fable (not at apply either); the same hit listed in risk.ignore_hard_stop_rules stays Opus', (t) => {
  const files = { 'src/b.js': bFile(true), 'src/hard.js': 'export const h = 1;\n' };
  const w = fixWorld(t, { yml: YML_OPUS('hard_stops:\n  paths: [src/hard.js]\n'), files });
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.reviewer, r.json.agent], ['fable', 'arbiter']);
  assert.match(r.json.reviewerReason, /hard-stop hit in the round range/);
  w.edit((s) => { Object.assign(s.rounds[1].arbiter, { reviewer: 'opus', agent: 'arbiter-opus' }); });
  const forged = w.apply(2, r.json, { ...OPUS, agentType: 'arbiter-opus', effort: 'high' });
  assertExit(forged, 1, forged.stdout);
  assert.equal(forged.json.error, 'opus-not-eligible', 'apply re-checks from git: a state edited to say Opus cannot prove the round');
  const ignoring = fixWorld(t, { yml: YML_OPUS('hard_stops:\n  paths: [src/hard.js]\nrisk:\n  ignore_hard_stop_rules: [P-path]\n'), files });
  const i = ignoring.needed(2);
  assertExit(i, 0, i.stdout + i.stderr);
  assert.equal(i.json.reviewer, 'opus', i.json.reviewerReason);
});

// Failure caught: a restored earlier round whose stored range was moved to cover a LATER round's files (to) or a wider start (from) is credited with the Fable pass nobody ran,
// so a sensitive file Fable never read goes to Opus. A range counts only when it is the one its own round's heads and scope imply.
test('R1-B2: an earlier Fable round whose stored range no longer ends at its own toHead / starts at its own base contributes no coverage', (t) => {
  // Round 1 is a genuine whole-PR anchor; the range under test is round 2's (a Fable slice that read src/b.js), which round 3 (src/b.js again) relies on.
  const w = world(t, { yml: SENS('src/a.js, src/b.js') });
  w.round1('ACCEPT');
  w.round2();
  const n2 = w.needed(2);
  assert.equal(n2.json.reviewer, 'fable', 'src/b.js is sensitive and no Fable round read it');
  assertExit(w.apply(2, n2.json), 0);
  w.nextRound(3, { 'src/b.js': `${bFile(true)}export const more = 1;\n` });
  const honest = w.needed(3);
  assertExit(honest, 0, honest.stdout + honest.stderr);
  assert.equal(honest.json.reviewer, 'opus', honest.json.reviewerReason);
  w.edit((s) => { s.rounds[1].arbiter.range.to = s.rounds[2].toHead; });
  const moved = w.needed(3);
  assertExit(moved, 0, moved.stdout + moved.stderr);
  assert.equal(moved.json.reviewer, 'fable', 'a range ending at round 3\'s head is not what round 2 reviewed');
  assert.match(moved.json.reviewerReason, /sensitive file/);
  w.edit((s) => { s.rounds[1].arbiter.range = { from: w.base, to: s.rounds[1].toHead }; });
  const wider = w.needed(3);
  assertExit(wider, 0, wider.stdout + wider.stderr);
  assert.equal(wider.json.reviewer, 'fable');
  assert.match(wider.json.reviewerReason, /sensitive file/);
});

// Failure caught: after a history rewrite the reviewer reads the direct previous-head..new-head patch while the sensitive-path check lists the merge-base diff, so a file only the direct patch shows
// (a deletion the rewrite brought) goes unchecked and the round can reach Opus. A previous head that is not an ancestor of the round's head is Fable.
test('R1-B3: a round whose previous head is not an ancestor of its head (a rebuilt branch) goes to Fable', (t) => {
  const w = fixWorld(t, { yml: YML_OPUS() });
  const ok = w.needed(2);
  assertExit(ok, 0, ok.stdout + ok.stderr);
  assert.equal(ok.json.reviewer, 'opus');
  w.repo.git(['checkout', '-q', '-b', 'rebuilt', w.base]);
  w.repo.write('src/b.js', bFile(true));
  const rebuilt = w.repo.commit('rebuilt fix');
  w.edit((s) => { s.rounds[1].toHead = rebuilt; });
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.equal(r.json.reviewer, 'fable');
  assert.match(r.json.reviewerReason, /ancestor/);
});

// Failure caught: after a history rewrite an earlier Fable round's stored range starts at a commit that is not an ancestor of its head. The pass read the direct patch, the inventory lists the merge-base diff,
// so a sensitive file the direct patch never showed is credited as read and a later round editing it goes to Opus.
test('R2-B1: an earlier Fable round whose range start is not an ancestor of its end contributes no coverage', (t) => {
  const w = fixWorld(t, { yml: YML_OPUS(), files: { 'src/a.js': aFile(false) } });
  const honest = w.needed(2);
  assertExit(honest, 0, honest.stdout + honest.stderr);
  assert.equal(honest.json.reviewer, 'opus', 'the whole-PR pass read src/a.js');
  w.repo.git(['checkout', '-q', '-b', 'side', w.base]);
  w.repo.write('docs/side.md', 'a rebuilt start\n');
  const side = w.repo.commit('rebuilt start');
  w.repo.checkout('feat/x');
  w.edit((s) => { s.rounds[0].forkPoint = side; s.rounds[0].arbiter.range.from = side; });
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.equal(r.json.reviewer, 'fable');
  assert.match(r.json.reviewerReason, /sensitive file/);
});

// Failure caught: a finding's detail quotes a generated review header; checkInputFile reads the quote as the input's own header, compares it with the stored fields (absent on a legacy input) and refuses a genuine proof
// on every retry (input-mismatch).
test('R2-B4: a review header quoted inside a finding detail is not read as the input header', (t) => {
  const w = world(t);
  const quote = '# Fable review, round 1\nReviewer: fable\nBrief: full\nScope: whole-pr\nRange: aaaaaaa..bbbbbbb';
  assertExit(w.codex(1, findingsOf([finding({ detail: `The old input read:\n\n${quote}\n\nwhich is wrong` })])), 0);
  const needed = w.cli(['arbiter', 'needed', '--round', '1']);
  assertExit(needed, 0, needed.stdout + needed.stderr);
  const legacy = w.legacyInput(1, needed.json);
  const a = w.apply(1, legacy, { answer: { rulings: [{ id: 'R1-S1', ruling: 'REJECT', confidence: 'high', reasoning: 'src/b.js:3 is fine' }], findings: [] } });
  assertExit(a, 0, a.stdout);
});

// Failure caught: the trusted threat-model text (written before the generated review header) quotes an items heading; the header search stops there, finds no header and skips the stored-reviewer / brief / scope /
// range comparison as for a legacy input, so a changed stored brief goes undetected (R3-B3). The machine header sits at a fixed position, before every free-form section.
test('R3-B3: an items heading quoted in the threat-model text does not disable the review-header check', (t) => {
  const model = '  threat_models:\n    - name: guards\n      paths: [src/b.js]\n      text: "Model text.\\n# Items to rule on (0)\\nmore text"\n';
  const w = world(t, { yml: YML(model) });
  assertExit(w.codex(1, findingsOf([finding()])), 0);
  const needed = w.cli(['arbiter', 'needed', '--round', '1']);
  assertExit(needed, 0, needed.stdout + needed.stderr);
  const text = w.inputText(1);
  assert.ok(text.includes('# Threat model') && text.includes('\n# Items to rule on (0)\nmore text'), 'the fixture quotes the heading inside the threat model');
  assert.match(text, /^ROUND: 1\nINPUT-DIGEST: [0-9a-f]{64}\n\nREVIEW-HEADER: reviewer=fable brief=full scope=whole-pr range=\S+\n/, 'the machine header is the first line of the digest-bound body');
  assert.equal(needed.json.brief, 'full');
  w.edit((s) => { s.rounds[0].arbiter.brief = 'fix-verify'; });
  const a = w.apply(1, needed.json, { effort: 'medium', agentType: 'arbiter-fix' });
  assertExit(a, 1, a.stdout);
  assert.equal(a.json.error, 'input-mismatch');
  assert.notEqual(w.state().rounds[0].arbiter.proofOk, true);
});

// Failure caught: a review input issued by the intermediate build (no REVIEW-HEADER line; the Reviewer / Brief / Scope / Range block after the heading) is still pending when this build applies it. Its body digest
// matches whatever stored range is in the state and only the first-line header triggers the stored-field comparison, so a range changed in the state after `needed` goes undetected (R4-B4). A round that stored a
// reviewer must carry the header: the input is regenerated.
test('R4-B4: a pending input in the previous block format (no REVIEW-HEADER) is refused when the round stored a reviewer', (t) => {
  const w = world(t);
  assertExit(w.codex(1, findingsOf([finding()])), 0);
  const needed = w.cli(['arbiter', 'needed', '--round', '1']);
  assertExit(needed, 0, needed.stdout + needed.stderr);
  const old = w.rewriteInput(1, needed.json, (body) => body.replace(/^REVIEW-HEADER: .*\n\n/, '').replace(/^(# Fable review, round 1\n)/m, '$1Reviewer: fable\nBrief: full\nScope: whole-pr\nRange: aaaaaaa..bbbbbbb\n'));
  assert.ok(/^Reviewer: fable\nBrief: full\nScope: whole-pr\n/m.test(w.inputText(1)) && !w.inputText(1).includes('REVIEW-HEADER: '), 'the fixture is in the previous block format');
  w.edit((s) => { s.rounds[0].arbiter.range = { ...s.rounds[0].arbiter.range, to: 'f'.repeat(40) }; });
  const a = w.apply(1, old, { answer: { rulings: [{ id: 'R1-S1', ruling: 'REJECT', confidence: 'high', reasoning: 'src/b.js:3 is fine' }], findings: [] } });
  assertExit(a, 1, a.stdout);
  assert.equal(a.json.error, 'input-mismatch', a.stdout);
  assert.notEqual(w.state().rounds[0].arbiter.proofOk, true);
});

// Failure caught: the intermediate build's pending input (Reviewer / Brief / Scope / Range block, no REVIEW-HEADER) with the stored `reviewer` deleted is taken for an older install's: the stored scope and range are
// rewritten to whole-pr / fork point..head, the unchanged input, diff and Fable transcript still verify, and the altered fields are saved beside a successful proof (R5-B2).
test('R5-B2: a pending input in the previous block format is refused even when the stored reviewer was deleted and the scope / range rewritten', (t) => {
  const w = world(t);
  assertExit(w.codex(1, findingsOf([finding()])), 0);
  const needed = w.cli(['arbiter', 'needed', '--round', '1']);
  assertExit(needed, 0, needed.stdout + needed.stderr);
  const old = w.rewriteInput(1, needed.json, (body) => body.replace(/^REVIEW-HEADER: .*\n\n/, '').replace(/^(# Fable review, round 1\n)/m, '$1Reviewer: fable\nBrief: full\nScope: round\nRange: aaaaaaa..bbbbbbb\n'));
  assert.ok(!w.inputText(1).includes('REVIEW-HEADER: '), 'the fixture is in the previous block format');
  w.edit((s) => { delete s.rounds[0].arbiter.reviewer; delete s.rounds[0].arbiter.reviewerReason; delete s.rounds[0].arbiter.range; s.rounds[0].arbiter.scope = 'whole-pr'; });
  const a = w.apply(1, old, { answer: { rulings: [{ id: 'R1-S1', ruling: 'REJECT', confidence: 'high', reasoning: 'src/b.js:3 is fine' }], findings: [] } });
  assertExit(a, 1, a.stdout);
  assert.equal(a.json.error, 'input-mismatch', a.stdout);
  assert.notEqual(w.state().rounds[0].arbiter.proofOk, true);
});

// Failure caught: the off switch is ignored, or read only once (set between needed and apply).
test('Opus later round: later_rounds_reviewer: fable set after needed refuses the Opus proof (off-switch-changed); set before, needed picks Fable', (t) => {
  const w = fixWorld(t, { yml: YML_OPUS() });
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  w.repo.write('.claude/pipeline.yml', YML_OPUS('  later_rounds_reviewer: fable\n'));
  const a = w.apply(2, r.json, OPUS);
  assertExit(a, 1, a.stdout);
  assert.equal(a.json.error, 'off-switch-changed');
  const again = w.needed(2);
  assertExit(again, 0, again.stdout + again.stderr);
  assert.equal(again.json.reviewer, 'fable');
});

// Failure caught: a range that does not follow the previous round (a re-based or edited state) is reviewed by Opus.
test('Opus later round: a fromHead that is not the previous round\'s toHead picks Fable (range-mismatch)', (t) => {
  const w = fixWorld(t, { yml: YML_OPUS() });
  w.edit((s) => { s.rounds[0].toHead = 'a'.repeat(40); s.rounds[0].arbiter.range.to = 'a'.repeat(40); }); // the anchor stays genuine: its range still ends at its own head
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.equal(r.json.reviewer, 'fable');
  assert.match(r.json.reviewerReason, /previous round/);
});

// Failure caught: --reviewer fable does not stick (the retry after a stale terminal or an unproven pass goes back to Opus), or an Opus transcript still proves the forced round.
test('--reviewer fable forces arbiter-fix on an Opus-eligible round, sticks across a plain retry, and an Opus transcript cannot prove it', (t) => {
  const w = fixWorld(t, { yml: YML_OPUS() });
  const first = w.needed(2);
  assert.equal(first.json.reviewer, 'opus');
  const forced = w.cli(['arbiter', 'needed', '--round', '2', '--reviewer', 'fable']);
  assertExit(forced, 0, forced.stdout + forced.stderr);
  assert.deepEqual([forced.json.reviewer, forced.json.agent], ['fable', 'arbiter-fix']);
  const retry = w.needed(2);
  assert.deepEqual([retry.json.reviewer, retry.json.agent], ['fable', 'arbiter-fix']);
  assert.equal(w.state().rounds[1].arbiter.forcedFable, true);
  const a = w.apply(2, retry.json, OPUS);
  assertExit(a, 1, a.stdout);
  assert.notEqual(w.state().rounds[1].arbiter.proofOk, true);
});

// Failure caught: an input issued by the pre-upgrade `needed` (no stored reviewer) is refused after the upgrade, stranding PRs open at install time.
test('legacy input: a stored arbiter without reviewer / range proves on today\'s path (no header required)', (t) => {
  const w = world(t);
  assertExit(w.codex(1, findingsOf([finding()])), 0);
  const needed = w.cli(['arbiter', 'needed', '--round', '1']);
  assertExit(needed, 0, needed.stdout + needed.stderr);
  const legacy = w.legacyInput(1, needed.json);
  const a = w.apply(1, legacy, { answer: { rulings: [{ id: 'R1-S1', ruling: 'REJECT', confidence: 'high', reasoning: 'src/b.js:3 is fine' }], findings: [] } });
  assertExit(a, 0, a.stdout);
});

// Failure caught: deleting the stored reviewer from a round whose input carries the digest-bound header skips the header check, so the lower-effort arbiter-fix proves an input that says `Brief: full`.
test('arbiter apply: a stored reviewer deleted under an input that carries the header is an input-mismatch, not a legacy input', (t) => {
  const w = world(t);
  assertExit(w.codex(1, findingsOf([finding()])), 0);
  const needed = w.cli(['arbiter', 'needed', '--round', '1']);
  assertExit(needed, 0, needed.stdout + needed.stderr);
  assert.equal(needed.json.brief, 'full');
  w.edit((s) => { delete s.rounds[0].arbiter.reviewer; s.rounds[0].arbiter.brief = 'fix-verify'; });
  const a = w.apply(1, needed.json, { effort: 'medium', agentType: 'arbiter-fix' });
  assertExit(a, 1, a.stdout);
  assert.equal(a.json.error, 'input-mismatch');
  assert.notEqual(w.state().rounds[0].arbiter.proofOk, true);
});

// ---- Opus later rounds: deny / selection / retry / cache / coverage / render ---------------------------------------------------------------------------------------------

const OPUS_FULL = { model: 'claude-opus-5-5', agentType: 'arbiter-opus', effort: 'high' };
const SENS = (list) => `${pipelineYml()}review:\n  arbiter_always_paths: [${list}]\n  max_rounds: 5\n`; // room for a third counted round
const STALE = { running: '2.1.318', installed: '2.1.322' };
// <scratch>/claude-code-<installed>/{package.json,bin/claude.exe} and the AI_AGENT string: what makes `arbiter needed` see a terminal older than the install.
function claudeCode(scratch, { running, installed }) {
  const root = join(scratch, `claude-code-${installed}`);
  mkdirSync(join(root, 'bin'), { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-code', version: installed }));
  return { AI_AGENT: `claude-code_${running.replaceAll('.', '-')}_agent`, CLAUDE_CODE_EXECPATH: join(root, 'bin', 'claude.exe') };
}
const rule = (id, ruling = 'REJECT') => ({ rulings: [{ id, ruling, confidence: 'high', reasoning: 'src/b.js:5 is fine as it is' }], findings: [] });
const magic = finding({ title: 'Magic number', line: 5 });

// Failure caught: a whole-PR pass whose stored reviewer / scope were edited to an Opus round is proven by an Opus transcript (the cheaper reviewer reads the whole PR).
test('Opus later round: a whole-PR pass whose state was edited to reviewer opus + scope round is refused for an Opus transcript', (t) => {
  const w = world(t, { yml: YML_OPUS() });
  assertExit(w.codex(1, findingsOf([finding()])), 0);
  const r = w.needed(1);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.reviewer, r.json.scope], ['fable', 'whole-pr']);
  w.edit((s) => { Object.assign(s.rounds[0].arbiter, { reviewer: 'opus', scope: 'round', agent: 'arbiter-opus' }); });
  const a = w.apply(1, r.json, { ...OPUS_FULL, answer: rule('R1-S1') });
  assertExit(a, 1, a.stdout);
  assert.ok(['input-mismatch', 'opus-not-eligible'].includes(a.json.error), a.stdout);
  assert.notEqual(w.state().rounds[0].arbiter.proofOk, true);
});

// Failure caught: the full brief of a later round runs on the wrong agent or at the wrong effort (medium proving a full pass).
test('Opus later round: a later FULL-brief round is arbiter-opus at high, an Opus transcript at high proves it and one at medium does not', (t) => {
  const w = fixWorld(t, { yml: YML_OPUS() });
  w.edit((s) => { s.rounds[0].items[0].final.decision = 'REJECT'; }); // no ACCEPT to verify: the full brief
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.reviewer, r.json.brief, r.json.effort, r.json.agent], ['opus', 'full', 'high', 'arbiter-opus']);
  assertExit(w.apply(2, r.json, { ...OPUS_FULL, effort: 'medium' }), 1);
  const ok = w.apply(2, r.json, OPUS_FULL);
  assertExit(ok, 0, ok.stdout);
  assert.deepEqual(Object.keys(w.state().rounds[1].modelProof.models), ['claude-opus-5-5']);
});

// Failure caught: a later round that deletes, renames into or renames out of a protected path Fable never read is waved through by Opus (only the new path, or only the live path, was judged).
test('Opus later round: a deletion of, a rename into and a rename out of a sensitive path no Fable round read all go to Fable', (t) => {
  const cases = [
    ['deletion of a protected path', 'src/a.js, src/b.js', { 'src/b.js': null }, /src\/b\.js/],
    ['rename into a protected path', 'src/a.js, src/c.js', { 'src/c.js': { mv: 'src/b.js' } }, /src\/c\.js/],
    ['rename out of an uncovered protected path', 'src/a.js, src/b.js', { 'src/d.js': { mv: 'src/b.js' } }, /src\/b\.js/],
  ];
  for (const [name, list, files, reason] of cases) {
    const w = fixWorld(t, { yml: SENS(list), files });
    const r = w.needed(2);
    assertExit(r, 0, name + r.stdout + r.stderr);
    assert.equal(r.json.reviewer, 'fable', name);
    assert.match(r.json.reviewerReason, reason, name);
  }
});

// Failure caught: the working-tree config alone decides (a branch that flips the off switch to opus overrules the trusted config), or an unreadable floor registry is treated as fine.
test('Opus later round: a trusted / fork-point config that says fable beats a working tree that says opus, and a corrupt floor registry is Fable', (t) => {
  const w = fixWorld(t); // main (fork point and trusted default branch) says later_rounds_reviewer: fable
  writeFileSync(join(w.repo.dir, '.claude', 'pipeline.yml'), YML_OPUS());
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.equal(r.json.reviewer, 'fable');
  assert.match(r.json.reviewerReason, /later_rounds_reviewer/);
  const o = fixWorld(t, { yml: YML_OPUS() });
  const dir = scratchFloorDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'fable.json'), 'not json');
  const bad = o.cli(['arbiter', 'needed', '--round', '2'], floorEnv(dir));
  assertExit(bad, 0, bad.stdout + bad.stderr);
  assert.equal(bad.json.reviewer, 'fable');
  assert.match(bad.json.reviewerReason, /floor registry/);
});

// Failure caught: a stale-terminal stop or an unproven apply drops the Opus choice (or --reviewer fable) so the retry silently runs a different reviewer than the one asked for.
test('Opus later round: a stale terminal and a refused proof leave the retry on Opus; --reviewer fable survives a stale-terminal stop', (t) => {
  const w = fixWorld(t, { yml: YML_OPUS() });
  const stale = w.cli(['arbiter', 'needed', '--round', '2'], claudeCode(w.scratch, STALE));
  assertExit(stale, 1, stale.stdout);
  assert.equal(stale.json.error, 'stale-terminal');
  const retry = w.needed(2);
  assertExit(retry, 0, retry.stdout + retry.stderr);
  assert.deepEqual([retry.json.reviewer, retry.json.agent], ['opus', 'arbiter-opus-fix']);
  assertExit(w.apply(2, retry.json, { ...OPUS, model: 'claude-opus-5-0' }), 1);
  const again = w.needed(2);
  assert.deepEqual([again.json.reviewer, again.json.agent], ['opus', 'arbiter-opus-fix']);
  assertExit(w.apply(2, again.json, OPUS), 0);
  const f = fixWorld(t, { yml: YML_OPUS() });
  const forcedStop = f.cli(['arbiter', 'needed', '--round', '2', '--reviewer', 'fable'], claudeCode(f.scratch, STALE));
  assertExit(forcedStop, 1, forcedStop.stdout);
  assert.equal(f.state().rounds[1].arbiter.forcedFable, true, 'the stop keeps the forced choice');
  const after = f.needed(2);
  assert.deepEqual([after.json.reviewer, after.json.agent], ['fable', 'arbiter-fix']);
});

// Round 1 Fable, round 2 (Opus, or Fable forced) rules REJECT on a Codex item at src/b.js:5, round 3 a Fable refresh-style pass raises the same finding itself.
function cacheScenario(t, r2Reviewer) {
  const w = world(t, { yml: YML_OPUS('  max_rounds: 5\n') });
  w.round1('ACCEPT');
  w.nextRound(2, { 'src/b.js': bFile(true) }, findingsOf([magic]));
  const n2 = w.cli(['arbiter', 'needed', '--round', '2', ...(r2Reviewer === 'fable' ? ['--reviewer', 'fable'] : [])]);
  assert.equal(n2.json.reviewer, r2Reviewer, n2.stdout);
  assertExit(w.apply(2, n2.json, { ...(r2Reviewer === 'opus' ? OPUS : {}), agentType: n2.json.agent, answer: rule('R2-S1') }), 0);
  w.nextRound(3, { 'src/extra.js': 'export const e = 1;\n' });
  const n3 = w.cli(['arbiter', 'needed', '--round', '3', '--reviewer', 'fable']);
  assertExit(n3, 0, n3.stdout + n3.stderr);
  const raised = { title: 'Magic number', file: 'src/b.js', line: 5, category: 'maintainability', bucket: 'SUGGESTION', detail: 'w5 is unexplained', ruling: 'ACCEPT', confidence: 'high', reasoning: 'name it' };
  assertExit(w.apply(3, n3.json, { agentType: n3.json.agent, answer: { rulings: [], findings: [raised] } }), 0);
  return w.state().rounds[2].items.find((i) => i.source === 'fable');
}

// Failure caught: a finding Opus dismissed in an earlier round is raised again by a Fable pass and the Fable pass inherits Opus's REJECT from the cache (Fable never ruled on it). The control: Fable's own earlier ruling still comes from the cache.
test('Opus later round: a finding Opus dismissed, raised again by a Fable pass, is not replaced by the Opus ruling; a Fable ruling still is', (t) => {
  const control = cacheScenario(t, 'fable');
  assert.deepEqual([control.final.by, control.final.decision], ['cache', 'REJECT'], 'the cache still serves a Fable ruling');
  const item = cacheScenario(t, 'opus');
  assert.deepEqual([item.final.by, item.final.decision], ['arbiter', 'ACCEPT'], 'Fable ruled on it itself');
});

// Failure caught: a Codex item Opus ruled on is repeated in a round that goes to Fable and Fable inherits the Opus ruling (or the reopened item still reads as already fixed / already filed); an owner ruling is wrongly reopened.
test('Opus later round: a Codex item Opus ruled on, repeated in a round sent to Fable, is reopened (no final, implemented or followupIssue); an owner ruling is kept', (t) => {
  const w = world(t, { yml: YML_OPUS('  max_rounds: 5\n') });
  w.round1('ACCEPT');
  w.nextRound(2, { 'src/b.js': bFile(true) }, findingsOf([magic]));
  const n2 = w.needed(2);
  assert.equal(n2.json.reviewer, 'opus');
  assertExit(w.apply(2, n2.json, { ...OPUS, answer: rule('R2-S1') }), 0);
  w.nextRound(3, { 'src/extra.js': 'export const e = 1;\n' }, findingsOf([magic]));
  const cached = w.state().rounds[2].items[0];
  assert.deepEqual([cached.final?.by, cached.final?.reviewer], ['cache', 'opus'], 'precondition: Codex round 3 took the Opus ruling from the cache');
  w.edit((s) => { Object.assign(s.rounds[2].items[0], { implemented: true, implementedAfterRound: 2, followupIssue: 'https://example.invalid/issues/1' }); });
  const n3 = w.cli(['arbiter', 'needed', '--round', '3', '--reviewer', 'fable']);
  assertExit(n3, 0, n3.stdout + n3.stderr);
  assert.ok(n3.json.items.includes('R3-S1'), 'Fable is asked to rule on it');
  const reopened = w.state().rounds[2].items[0];
  assert.deepEqual([reopened.final, reopened.implemented, reopened.implementedAfterRound, reopened.followupIssue], [undefined, undefined, undefined, undefined]);
  w.edit((s) => { s.rounds[2].items[0].final = { decision: 'REJECT', by: 'cache', reviewer: 'opus', needsHuman: false, reason: 'owner said so', ownerQuote: 'drop it' }; });
  const kept = w.cli(['arbiter', 'needed', '--round', '3', '--reviewer', 'fable']);
  assertExit(kept, 0, kept.stdout + kept.stderr);
  assert.equal(w.state().rounds[2].items[0].final?.ownerQuote, 'drop it');
});

// Failure caught: the round's head moves between `needed` and `apply` (a new push) and the Opus pass still proves a diff it never read.
test('Opus later round: round.toHead changed between needed and apply refuses the Opus proof', (t) => {
  const w = fixWorld(t, { yml: YML_OPUS() });
  const r = w.needed(2);
  assert.equal(r.json.reviewer, 'opus');
  w.edit((s) => { s.rounds[1].toHead = s.rounds[0].toHead; });
  const a = w.apply(2, r.json, OPUS);
  assertExit(a, 1, a.stdout);
  assert.ok(['range-mismatch', 'opus-not-eligible'].includes(a.json.error), a.stdout);
  assert.notEqual(w.state().rounds[1].arbiter.proofOk, true);
});

// Failure caught: what a Fable-reviewed synthetic / conflict slice read is lost (its stored inventory ignored, or dropped by a state restore), or a legacy Fable round with no inventory is trusted as having read everything.
test('Opus later round: a Fable-reviewed tree-based slice counts by its stored inventory (also after a state restore); a legacy Fable round without one counts nothing', (t) => {
  const w = world(t, { yml: SENS('src/a.js, src/b.js') });
  w.round1('ACCEPT');
  w.round2();
  const n2 = w.needed(2);
  assert.equal(n2.json.reviewer, 'fable', 'src/b.js was never read');
  assertExit(w.apply(2, n2.json), 0);
  assert.deepEqual(w.state().rounds[1].arbiter.inventory, ['src/b.js']);
  w.edit((s) => { s.rounds[1].reviewBaseKind = 'synthetic'; }); // the slice reads as a tree-based one: coverage comes from the stored inventory
  w.nextRound(3, { 'src/b.js': `${bFile(true)}export const more = 1;\n` });
  const covered = w.needed(3);
  assertExit(covered, 0, covered.stdout + covered.stderr);
  assert.equal(covered.json.reviewer, 'opus', covered.json.reviewerReason);
  const restored = decodeFromComment(encodeForComment(w.state()));
  assert.deepEqual(restored.rounds[1].arbiter.inventory, ['src/b.js'], 'the published state carries the inventory');
  w.edit((s) => { delete s.rounds[1].arbiter.inventory; });
  const legacy = w.needed(3);
  assert.equal(legacy.json.reviewer, 'fable');
  assert.match(legacy.json.reviewerReason, /src\/b\.js/);
});

// Failure caught: an earlier round's stored inventory is edited to claim a sensitive file was read and the Opus pass proves a round that touches it (the digest does not cover earlier rounds).
test('Opus later round: an earlier Fable round\'s inventory edited to include a never-reviewed sensitive path does not admit Opus (apply recomputes from git)', (t) => {
  const w = world(t, { yml: SENS('src/a.js, src/b.js') });
  w.round1('ACCEPT');
  w.round2();
  const r = w.needed(2);
  assert.equal(r.json.reviewer, 'fable');
  w.edit((s) => {
    s.rounds[0].arbiter.inventory = [...(s.rounds[0].arbiter.inventory ?? []), 'src/b.js'];
    Object.assign(s.rounds[1].arbiter, { reviewer: 'opus', agent: 'arbiter-opus' });
  });
  const a = w.apply(2, r.json, OPUS_FULL);
  assertExit(a, 1, a.stdout);
  assert.equal(a.json.error, 'opus-not-eligible');
  assert.match(a.json.message, /src\/b\.js/);
});

// Failure caught: a legacy PR (proven Fable rounds, no stored whole-PR scope) is sent to Opus with no anchor, or its next pass is round-scoped.
test('legacy Fable-only state: its next needed writes a whole-PR diff and picks Fable', (t) => {
  const w = fixWorld(t, { yml: YML_OPUS() });
  w.edit((s) => { delete s.rounds[0].arbiter.scope; });
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.scope, r.json.reviewer], ['whole-pr', 'fable']);
});

// Failure caught: a Dispute pass (judge disagreement on a round Fable does not review) takes the Opus rule, or loses its reviewer-less Fable proof.
test('dispute pass: unchanged by the Opus rule: no reviewer stored, a Fable transcript proves it and an Opus one does not', (t) => {
  const w = world(t, { yml: `${pipelineYml()}` });
  assertExit(w.codex(1, findingsOf([finding()])), 0);
  const judge = { items: [{ id: 'R1-S1', decision: 'REJECT', confidence: 'low', reason: 'judge: unsure', disputedBug: false, settleTest: { possible: false, plan: '' } }] };
  assertExit(w.cli(['triage', 'validate', '--round', '1', '--file', w.file('judge-1.json', judge)]), 0);
  const r = w.needed(1);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.deepEqual([r.json.mode, r.json.reviewer, r.json.agent], ['dispute', undefined, 'arbiter']);
  assert.equal(w.state().rounds[0].arbiter.reviewer, undefined);
  const answer = { rulings: [{ id: 'R1-S1', ruling: 'ACCEPT', confidence: 'high', reasoning: 'src/b.js:3 is vague' }] };
  assertExit(w.apply(1, r.json, { model: 'claude-opus-5-5', answer }), 1);
  assertExit(w.apply(1, r.json, { answer }), 0);
});

// Failure caught: the substitute rule is too wide: a round first-reviewed by substitute-FABLE (a stronger stand-in, Fable already read it) is kept from Opus.
test('Opus later round: a round whose first review was a substitute-fable may still go to Opus', (t) => {
  const w = fixWorld(t, { yml: YML_OPUS() });
  w.edit((s) => { s.rounds[1].substitute = { agent: 'substitute-fable' }; });
  const r = w.needed(2);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.equal(r.json.reviewer, 'opus', r.json.reviewerReason);
});

// Failure caught: a base-only round (clean main merge) between two reviewed rounds trips a false range-mismatch and sends an ordinary later round back to Fable.
test('Opus later round: an ordinary previous round right after a base-only round is still Opus-eligible (no range-mismatch)', (t) => {
  const w = world(t, { yml: YML_OPUS() });
  w.round1('ACCEPT');
  const merged = w.mergeMain(2);
  assertExit(merged, 0, merged.stdout + merged.stderr);
  assert.equal(merged.json.baseOnly, true, merged.stdout);
  w.nextRound(3, { 'src/b.js': bFile(true) });
  const r = w.needed(3);
  assertExit(r, 0, r.stdout + r.stderr);
  assert.equal(r.json.reviewer, 'opus', r.json.reviewerReason);
});

// Failure caught: the summary shows every arbiter finding / ruling / proof as "Fable" although an Opus pass made it (or Opus labels leak onto Fable's).
test('summary: a mixed-history summary labels Opus findings, rulings and proofs "Opus" and Fable ones "Fable"', () => {
  const arbiter = (reviewer) => ({ ruling: 'ACCEPT', confidence: 'high', reasoning: `by ${reviewer}`, ...(reviewer === 'opus' ? { reviewer } : {}) });
  const fableItem = (id, reviewer) => ({ id, source: 'fable', bucket: 'SUGGESTION', category: 'maintainability', title: `t ${id}`, file: 'a.js', line: 1, arbiter: arbiter(reviewer), final: { decision: 'ACCEPT', by: 'arbiter', reason: 'x', ...(reviewer === 'opus' ? { reviewer } : {}) } });
  const state = { pr: 7, risk: 'high', maxRounds: 3, rounds: [{ n: 1, items: [fableItem('R1-F1', 'fable')] }, { n: 2, items: [fableItem('R2-F1', 'opus')] }] };
  const out = summarySections(state, { outcome: 'merged', modelProofs: [{ round: 1, models: { 'claude-fable-5-2': 1 }, transcript: 't1' }, { round: 2, models: { 'claude-opus-5-5': 1 }, transcript: 't2' }] });
  const text = JSON.stringify(out);
  assert.match(text, /R1-F1[^\n]*Fable finding/);
  assert.match(text, /R2-F1[^\n]*Opus finding/);
  assert.match(text, /R1-F1.*Fable: ACCEPT/);
  assert.match(text, /R2-F1.*Opus: ACCEPT/);
  assert.match(text, /Fable proof: t1/);
  assert.match(text, /Opus proof: t2/);
});
