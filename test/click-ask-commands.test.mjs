// #261 (click-to-approve, PR A, plan Rev 6 B6): `--ask` on `merge --dry-run --owner-go`, the merge-many form (`--prs`), `triage round-request` and `triage ruling-request`. The commands run IN PROCESS
// (run(argv, ctx)) with a temp account home (ctx.home, the same seam `pipeline owner-go` has) so the asks, the dialog-hook list and the owner-go folder are never the developer's real ones.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cli, ghEntries, PR, REPO, scenario, ymlFor } from './helpers/gate-env.mjs';
import { addRound, emptyState, saveState } from '../pipeline/lib/state.mjs';
import { loadConfig } from '../pipeline/lib/config.mjs';
import { ownerRulingRefusal } from '../pipeline/lib/triage.mjs';
import { toPosix } from '../pipeline/lib/paths.mjs';
import { presentedRequests, presentedRoundRequest, presentedRuling, readyLine } from '../pipeline/hooks/lib/owner-go.mjs';
import { asksDir, issueAsk, readAsk, roundAsk } from '../pipeline/hooks/lib/owner-go-click.mjs';
import { run as mergeRun, dryRunMany, withAsk, whatWasDoneOf } from '../pipeline/commands/merge.mjs';
import { run as triageRun } from '../pipeline/commands/triage.mjs';
import { UsageError } from '../pipeline/lib/cli.mjs';
import { world as clickWorld } from './helpers/click-world.mjs';

const homes = [];
process.on('exit', () => { for (const h of homes) rmSync(h, { recursive: true, force: true }); });
// A temp account home with an empty ~/.claude: no dialog hook at all, so the hook check passes.
function newHome() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'click-ask-')));
  mkdirSync(join(home, '.claude'), { recursive: true });
  homes.push(home);
  return home;
}
const asks = (home) => (existsSync(asksDir(home)) ? readdirSync(asksDir(home)) : []);
// A dialog hook (PreToolUse on AskUserQuestion, or PermissionRequest) that the owner has not listed.
function addDialogHook(home, event = 'PreToolUse') {
  const dir = join(home, '.claude', 'hooks');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'notify.mjs'), 'process.exit(0)\n');
  const entry = { ...(event === 'PreToolUse' ? { matcher: 'AskUserQuestion' } : {}), hooks: [{ type: 'command', command: `node ${toPosix(join(dir, 'notify.mjs'))}` }] };
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ hooks: { [event]: [entry] } }));
}

const CHAT = (extra = '') => `${ymlFor()}owner_approval: chat\n${extra}`;
// #713: a click is only asked on a Claude Code build the recorder accepts (CLICK_BUILDS), read from AI_AGENT: every test here runs as one of them unless it sets another.
const baseEnv = (s) => ({ ...process.env, AI_AGENT: 'claude-code_2-1-323_agent', PIPELINE_MERGEABLE_PAUSE_MS: '1', PIPELINE_MACHINE_ID: 'click-ask-test', ...s.fake.env, ...s.env });
// What GitHub says about the PR for the dry run (see merge-dry-run.test.mjs).
const prView = (s, body) => ({ match: `^pr view 12 --json state,headRefOid.*baseRefOid${body === undefined ? '' : ',body'}`, stdoutJson: { state: 'OPEN', headRefOid: s.head, baseRefName: 'main', isDraft: false, labels: [], mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', baseRefOid: s.baseTip, ...(body === undefined ? {} : { body }) } });
const script = (s, gh = {}) => [REPO, prView(s, gh.body), ...ghEntries({ prHead: s.head, prFiles: s.prFiles, baseOid: s.baseTip, mergeStateStatus: 'CLEAN', ...gh })]; // (baseOid: an up-to-date PR's compare names its base commit as the tip)
const mergeArgs = (...more) => ['--pr', String(PR), '--dry-run', '--owner-go', ...more];
const mergeCtx = (s, home) => ({ cwd: s.repo.dir, env: baseEnv(s), home, managedPaths: [] });
async function dry(s, { home, args = ['--ask'], gh } = {}) {
  s.fake.setScript(script(s, gh));
  return mergeRun(mergeArgs(...args), mergeCtx(s, home));
}
const chatWorld = (yml = CHAT()) => scenario({ yml, report: null, state: null, gh: { mergeStateStatus: 'CLEAN' } });

// ---- merge --pr N --dry-run --owner-go --ask --------------------------------------------------------------------------------------------------

test('merge --ask: a say-merge issues the ask; the question is the title and EXACTLY ownerStep.closing; the ask file is written and binds this PR', async () => {
  const s = chatWorld();
  const home = newHome();
  const r = await dry(s, { home });
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  const { ownerStep, ask } = r.output;
  assert.equal(ownerStep.kind, 'say-merge');
  assert.match(ask.askId, /^ask-[0-9a-f]{12}$/);
  assert.equal(ask.questions.length, 1);
  const q = ask.questions[0];
  assert.equal(q.question, `Merge #${PR}? (${ask.askId})\n\n${ownerStep.closing}`);
  assert.equal(q.multiSelect, false);
  assert.deepEqual(q.options.map((o) => o.label), ['Merge (Recommended)', 'Not yet'], 'a dry run that says wouldMerge gets the recommended dialog (cp #1172)');
  assert.match(q.options[0].description, /^Recommended: the merge dry run found nothing blocking this head \(the PR is open, the CI checks the pipeline requires are satisfied, it has no blocking label, and no pipeline pause or rollback issue is open\)\. /);
  assert.ok(q.options.every((o) => !('preview' in o)));
  // what the owner-go hook reads from the question is the request this dry run printed
  const { requests } = presentedRequests(q.question);
  assert.deepEqual(requests.map((x) => [x.pr, x.head, x.repo]), [[PR, s.head.slice(0, 12), 'acme/widgets']]);
  const file = readAsk(ask.askId, { home });
  assert.equal(file.ok, true);
  assert.deepEqual(file.ask.prs, [PR]);
  assert.equal(file.ask.kind, 'merge');
  assert.match(file.ask.hookLayersSha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(asks(home), [`${ask.askId}.json`]);
});

test('merge --ask: a second ask for the same PR supersedes the first', async () => {
  const s = chatWorld();
  const home = newHome();
  const a = (await dry(s, { home })).output.ask.askId;
  const b = (await dry(s, { home })).output.ask.askId;
  assert.notEqual(a, b);
  assert.deepEqual(asks(home).sort(), [`${a}.json`, `${a}.superseded`, `${b}.json`].sort());
});

test('merge --dry-run --owner-go WITHOUT --ask writes no ask and prints no ask fields (C7: the plain dry run writes nothing)', async () => {
  const s = chatWorld();
  const home = newHome();
  const r = await dry(s, { home, args: [] });
  assert.equal(r.exitCode, 0);
  assert.equal('ask' in r.output, false);
  assert.equal('askSkipped' in r.output, false);
  assert.deepEqual(asks(home), []);
  assert.deepEqual(readdirSync(join(home, '.claude')), [], 'nothing at all was written under the account home');
});

test('merge --ask: label mode -> ask null, askSkipped names owner_approval; nothing is written', async () => {
  const s = chatWorld(ymlFor());
  const home = newHome();
  const r = await dry(s, { home });
  assert.equal(r.output.ask, null);
  assert.match(r.output.askSkipped, /owner_approval is not chat/);
  assert.deepEqual(asks(home), []);
});

// #713: the recorder refuses a click from a build outside CLICK_BUILDS (build-not-allowlisted), so no ask is issued there: the owner would get a button that is then refused.
test('merge --ask: an allowlisted build issues the ask; another build or an unknown one gets ask null and askSkipped, nothing written (#713)', async () => {
  const s = chatWorld();
  const askedAs = async (home, AI_AGENT) => {
    s.fake.setScript(script(s));
    const env = { ...baseEnv(s), AI_AGENT };
    if (AI_AGENT === undefined) delete env.AI_AGENT;
    return mergeRun(mergeArgs('--ask'), { ...mergeCtx(s, home), env });
  };
  for (const build of ['claude-code_2-1-322_agent', 'claude-code_2-1-323_agent', 'claude-code_2-1-332_agent']) {
    const r = await askedAs(newHome(), build);
    assert.match(r.output.ask?.askId ?? '', /^ask-[0-9a-f]{12}$/, build);
  }
  const other = newHome();
  const o = await askedAs(other, 'claude-code_2-1-330_agent');
  assert.equal(o.output.ask, null);
  assert.equal(o.output.askSkipped, 'build 2.1.330 not allowlisted for clicks (verified builds: 2.1.322, 2.1.323, 2.1.332, 2.1.357; the owner types instead)');
  assert.deepEqual(asks(other), []);
  for (const agent of [undefined, 'something-else']) {
    const unknown = newHome();
    const u = await askedAs(unknown, agent);
    assert.equal(u.output.ask, null);
    assert.equal(u.output.askSkipped, 'the running Claude Code build is unknown, so a click cannot be verified (the owner types instead)');
    assert.deepEqual(asks(unknown), []);
  }
});

test('merge --ask: owner_go.click off -> ask null, askSkipped says so', async () => {
  const s = chatWorld(CHAT('owner_go:\n  click: off\n'));
  const home = newHome();
  const r = await dry(s, { home });
  assert.equal(r.output.ask, null);
  assert.match(r.output.askSkipped, /owner_go\.click is off/);
  assert.deepEqual(asks(home), []);
});

test('merge --ask: a dialog hook the owner has not approved -> ask null, askSkipped carries the hook check\'s reason and the fix', async () => {
  const s = chatWorld();
  const home = newHome();
  addDialogHook(home);
  const r = await dry(s, { home });
  assert.equal(r.output.ask, null);
  assert.match(r.output.askSkipped, /^dialog hooks not approved: unlisted dialog hook ~\/\.claude\/hooks\/notify\.mjs[\s\S]*double-click ~\/\.claude\/pipeline\/bin\/approve-dialog-hooks\.command[\s\S]*owner-go approve-dialog-hooks/);
  assert.deepEqual(asks(home), []);
});

test('merge --ask: blockers (a failing required check) -> no ask even though ownerStep is a say-merge', async () => {
  const s = chatWorld();
  const home = newHome();
  const r = await dry(s, { home, gh: { ci: [{ name: 'ci', state: 'FAILURE', bucket: 'fail' }] } });
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.ownerStep.kind, 'say-merge');
  assert.equal(r.output.ask, null);
  assert.equal(r.output.askSkipped, 'blockers');
  assert.deepEqual(asks(home), []);
});

const OK_CONFIG = { owner_approval: 'chat', owner_go: { click: 'on' } };
const stepOf = (over = {}) => ({ kind: 'say-merge', line: `Head ${'a'.repeat(12)} · items none · repo acme/widgets`, closing: `Head ${'a'.repeat(12)} · items none · repo acme/widgets\n${readyLine([5])}`, ...over });

test('withAsk: an ownerStep that is not a say-merge, or a closing that binds nothing, is not asked (the reason is named)', () => {
  const home = newHome();
  const args = { root: tmpdir(), config: OK_CONFIG, pr: 5, slug: 'acme/widgets', ctx: { home, env: { AI_AGENT: 'claude-code_2-1-323_agent' }, managedPaths: [] } };
  for (const ownerStep of [null, { kind: 'owner-runs', command: 'x' }, { kind: 'owner-approval-flags', reason: 'x' }]) {
    const r = withAsk({ exitCode: 0, output: { ownerStep, blockers: [] } }, args);
    assert.equal(r.output.ask, null);
    assert.equal(r.output.askSkipped, 'not-say-merge');
  }
  const bad = withAsk({ exitCode: 0, output: { ownerStep: stepOf({ closing: 'nothing the hook could read' }), blockers: [] } }, args);
  assert.equal(bad.output.ask, null);
  assert.match(bad.output.askSkipped, /^the ask could not be issued: unbindable/);
  const other = withAsk({ exitCode: 0, output: { ownerStep: stepOf({ closing: `Head ${'a'.repeat(12)} · items none · repo acme/widgets\n${readyLine([6])}` }), blockers: [] } }, args);
  assert.match(other.output.askSkipped, /^the ask could not be issued/, 'a closing for another PR is never issued');
  assert.deepEqual(asks(home), []);
});

test('withAsk: the recommended merge dialog needs wouldMerge === true and no needs-human hold; without them the neutral dialog is issued, Not yet first, no recommendation', () => {
  // failure caught (cp #1172): a "(Recommended)" Merge shown on a dry run that did not say the merge would go through, so the dialog recommends what the gate does not support; or one on a PR carrying an eligible needs-human hold, whose fixed why says "no blocking label" while the closing asks the owner to lift that hold (R1-B1)
  const home = newHome();
  const args = { root: tmpdir(), config: OK_CONFIG, pr: 5, slug: 'acme/widgets', ctx: { home, env: { AI_AGENT: 'claude-code_2-1-323_agent' }, managedPaths: [] } };
  const labels = (wouldMerge) => withAsk({ exitCode: 0, output: { ownerStep: stepOf(), blockers: [], ...(wouldMerge === undefined ? {} : { wouldMerge }) } }, args).output.ask.questions[0].options.map((o) => o.label);
  assert.deepEqual(labels(true), ['Merge (Recommended)', 'Not yet']);
  assert.deepEqual(labels(false), ['Not yet', 'Merge']);
  assert.deepEqual(labels(undefined), ['Not yet', 'Merge']);
  const held = withAsk({ exitCode: 0, output: { ownerStep: stepOf({ hold: 'Hold LE_1 by jamila at 2026-11-05T09:00:00Z' }), blockers: [], wouldMerge: true } }, args);
  assert.deepEqual(held.output.ask.questions[0].options.map((o) => o.label), ['Not yet', 'Merge'], 'wouldMerge true with a hold to lift: no recommendation');
});

test('withAsk: a request carrying Rulings or a substitute review gets the neutral dialog even when wouldMerge is true; a plain clean one keeps the recommended dialog', () => {
  // failure caught (cp #1203): the single-PR ask recommended Merge on a request whose whole point is the owner's own judgement (a dismissed BLOCKING/security finding, a substitute review, a cap-low deferral listed in the Rulings block), so the pipeline recommended approving its own dismissals
  const home = newHome();
  const args = { root: tmpdir(), config: OK_CONFIG, pr: 5, slug: 'acme/widgets', ctx: { home, env: { AI_AGENT: 'claude-code_2-1-323_agent' }, managedPaths: [] } };
  const labels = (over) => withAsk({ exitCode: 0, output: { ownerStep: stepOf(over), blockers: [], wouldMerge: true } }, args).output.ask.questions[0].options.map((o) => o.label);
  assert.deepEqual(labels({ rulings: 'Rulings\nR1-B1 dismissed', rulingCount: 1 }), ['Not yet', 'Merge'], 'rulings: no recommendation');
  assert.deepEqual(labels({ substitute: [{ round: 1, agent: 'claude', evidence: 'x', models: ['m'] }] }), ['Not yet', 'Merge'], 'substitute review: no recommendation');
  assert.deepEqual(labels({ areaIds: ['substitute'] }), ['Not yet', 'Merge'], 'the evaluated substitute area with no substitute note (a second read that failed): no recommendation');
  assert.deepEqual(labels({}), ['Merge (Recommended)', 'Not yet'], 'a plain clean request is still recommended');
});

const RULED_CLOSING = `Rulings ${'b'.repeat(12)}\nR1-B1 · BLOCKING · dismissed by the arbiter\nHead ${'a'.repeat(12)} · items none · repo acme/widgets\n${readyLine([5])}`;

test('#1437 withAsk with a pick: it goes first as (Recommended) on every request, ONE row sits above the closing, the closing stays byte-identical and last, and merge over the pipeline\'s own recommendation changes nothing but the row', async () => {
  // failure caught: the merge dialog on a request with Rulings or a substitute review carrying no recommendation at all (the owner clicks the pipeline's neutral default), or a row that changes what the hook binds
  const home = newHome();
  const args = { root: tmpdir(), config: OK_CONFIG, pr: 5, slug: 'acme/widgets', ctx: { home, env: { AI_AGENT: 'claude-code_2-1-323_agent' }, managedPaths: [] } };
  const ask = (over, pick, wouldMerge = true) => withAsk({ exitCode: 0, output: { ownerStep: stepOf(over), blockers: [], wouldMerge } }, { ...args, ...(pick ? { pick: { pick, reason: 'checked it' } } : {}) }).output;
  const ruled = { rulings: 'Rulings', rulingCount: 1, closing: RULED_CLOSING };
  const labels = (o) => o.ask.questions[0].options.map((x) => x.label);
  const row = (word) => `Claude recommends ${word} because checked it.`;
  const merged = ask(ruled, 'merge');
  assert.deepEqual([labels(merged), merged.dialogVariant], [['Merge (Recommended)', 'Not yet'], 'merge-v2-claude-merge']);
  assert.equal(merged.ask.questions[0].question, `Merge #5? (${merged.ask.askId})\n\n${row('merge')}\n${RULED_CLOSING}`, 'the row, then the closing byte for byte, last');
  assert.deepEqual(presentedRequests(merged.ask.questions[0].question), presentedRequests(RULED_CLOSING), 'the hook binds the same request, Rulings block included');
  assert.equal(presentedRequests(RULED_CLOSING).requests.length, 1);
  const notYet = ask(ruled, 'not-yet');
  assert.deepEqual([labels(notYet), notYet.dialogVariant], [['Not yet (Recommended)', 'Merge'], 'merge-v2-claude-not-yet']);
  assert.equal(notYet.ask.questions[0].question, `Merge #5? (${notYet.ask.askId})\n\n${row('not yet')}\n${RULED_CLOSING}`);
  // a clean request already recommends Merge: the pick merge keeps that dialog, the row is the only difference; not yet moves Not yet first
  const plain = ask({}, undefined);
  const same = ask({}, 'merge');
  assert.equal(same.dialogVariant, 'merge-v2-recommended');
  assert.deepEqual(same.ask.questions[0].options, plain.ask.questions[0].options);
  assert.equal(same.ask.questions[0].question.replace(same.ask.askId, 'X').replace(`${row('merge')}\n`, ''), plain.ask.questions[0].question.replace(plain.ask.askId, 'X'));
  assert.deepEqual(labels(ask({}, 'not-yet')), ['Not yet (Recommended)', 'Merge']);
  assert.deepEqual(labels(ask({ hold: 'Hold LE_1 by jamila at 2026-11-05T09:00:00Z' }, 'merge')), ['Merge (Recommended)', 'Not yet'], 'a held request: still only picks from the options the dialog offers');
  // no pick: byte for byte what it was
  const none = ask(ruled, undefined);
  assert.deepEqual([labels(none), none.dialogVariant, Object.hasOwn(none, 'claudeRecommend')], [['Not yet', 'Merge'], undefined, false]);
  // the stored asks verify against the installed builders
  for (const o of [merged, notYet, same]) assert.equal(readAsk(o.ask.askId, { home }).ok, true);
});

test('merge --ask --recommend merge|not-yet --why: wired through the CLI (row above the closing, claudeRecommend / claudeWhy / dialogVariant in the output); usage errors (exit 2) for one flag alone, no --ask, an unknown value, a blank, long or dots-only why, and --prs', async () => {
  // failure caught: a half-valid call that still issues a dialog without Claude's pick (the owner clicks a button the reply did not recommend), or one that crashes instead of a usage error
  const s = chatWorld();
  const home = newHome();
  const r = await dry(s, { home, args: ['--ask', '--recommend', 'not-yet', '--why', 'one ruling still needs the owner...'] });
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  const q = r.output.ask.questions[0];
  assert.equal(q.question, `Merge #${PR}? (${r.output.ask.askId})\n\nClaude recommends not yet because one ruling still needs the owner.\n${r.output.ownerStep.closing}`);
  assert.deepEqual(q.options.map((o) => o.label), ['Not yet (Recommended)', 'Merge']);
  assert.deepEqual([r.output.claudeRecommend, r.output.claudeWhy, r.output.dialogVariant], ['not-yet', 'one ruling still needs the owner', 'merge-v2-claude-not-yet']);
  assert.equal(readAsk(r.output.ask.askId, { home }).ok, true);
  const run = (...args) => cli(['merge', ...args], { dir: s.repo.dir, fake: s.fake, env: s.env });
  const base = ['--pr', '12', '--dry-run', '--owner-go'];
  const bad = [[...base, '--ask', '--recommend', 'merge'], [...base, '--ask', '--why', 'x'], [...base, '--recommend', 'merge', '--why', 'x'], [...base, '--ask', '--recommend', 'maybe', '--why', 'x'],
    [...base, '--ask', '--recommend', 'merge', '--why', '   '], [...base, '--ask', '--recommend', 'merge', '--why', 'x'.repeat(301)], [...base, '--ask', '--recommend', 'merge', '--why', '...'],
    ['--prs', '12,13', '--dry-run', '--owner-go', '--ask', '--recommend', 'merge', '--why', 'x']];
  for (const args of bad) {
    const e = run(...args);
    assert.equal(e.code, 2, `${args.join(' ')}: ${e.stdout}${e.stderr}`);
  }
});

test('merge: --ask and --prs are usage errors without --dry-run --owner-go, and --prs excludes --pr and needs 2-4 distinct PRs', () => {
  const s = chatWorld();
  const run = (...args) => cli(['merge', ...args], { dir: s.repo.dir, fake: s.fake, env: s.env });
  const bad = [['--pr', '12', '--ask'], ['--pr', '12', '--dry-run', '--ask'], ['--pr', '12', '--owner-go', '--ask'], ['--prs', '12,13', '--dry-run', '--owner-go'], ['--pr', '12', '--prs', '12,13', '--dry-run', '--owner-go', '--ask'],
    ['--prs', '12', '--dry-run', '--owner-go', '--ask'], ['--prs', '12,12', '--dry-run', '--owner-go', '--ask'], ['--prs', '1,2,3,4,5', '--dry-run', '--owner-go', '--ask'], ['--prs', '12,x', '--dry-run', '--owner-go', '--ask']];
  for (const args of bad) {
    const r = run(...args);
    assert.equal(r.code, 2, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
  }
});

// ---- merge-many ----------------------------------------------------------------------------------------------------------------------------------

const manyStep = (pr, over = {}) => {
  const line = `Head ${String(pr).padStart(12, 'c')} · items none · repo acme/widgets`;
  return { kind: 'say-merge', line, ...over, closing: [over.rulings, over.areas, over.hold, line, readyLine([pr])].filter(Boolean).join('\n') };
};
const canned = (steps) => async (pr) => {
  const step = steps[pr];
  return { pr, wouldMerge: step?.kind === 'say-merge' && !step.blocked, blockers: step?.blocked ? [{ kind: 'live-check', detail: 'ci: red' }] : [], ownerStep: step ?? null, whatWasDone: step?.whatWasDone, config: step?.config };
};
// The repo's config and `gh repo view` come from a real scenario (root is its worktree); the dry runs themselves are the canned seam.
async function many(prs, steps, { yml = CHAT(), home = newHome() } = {}) {
  const s = scenario({ yml, report: null, state: null });
  s.fake.setScript([REPO]);
  const { config } = await loadConfig(s.repo.dir);
  const r = await dryRunMany({ root: s.repo.dir, config, prs, ctx: { env: baseEnv(s), home, managedPaths: [] }, dryRunOf: canned(steps) });
  return { r, home };
}

test('merge --ask: the PR body\'s "In plain English" section becomes the FIRST line of the question ("What was done: ..."), flattened to one ASCII line and capped; a body without it leaves the dialog as it was', async () => {
  // failure caught: the owner clicking Merge with no sight of what the PR did (row missing), a multi-line or non-ASCII body text reaching the dialog, or a PR without the section getting a different dialog than before
  const s = chatWorld();
  const home = newHome();
  const body = '## Summary\nprose\n\n## In Plain English\nGuards now see their own\nshift list — no more paper.\n\n- Supervisors approve a day off in one tap.\n\n## Tests\nnot shown';
  const withRow = await dry(s, { home, gh: { body } });
  assert.equal(withRow.exitCode, 0, JSON.stringify(withRow.output));
  assert.equal(withRow.output.ask.questions[0].question, `Merge #${PR}? (${withRow.output.ask.askId})\n\nWhat was done: Guards now see their own shift list - no more paper. - Supervisors approve a day off in one tap.\n${withRow.output.ownerStep.closing}`);
  assert.equal(readAsk(withRow.output.ask.askId, { home }).ok, true, 'the issued ask verifies');
  const picked = await dry(s, { home, args: ['--ask', '--recommend', 'merge', '--why', 'checked it'], gh: { body } });
  assert.match(picked.output.ask.questions[0].question, /\n\nWhat was done: [^\n]+\nClaude recommends merge because checked it\.\nHead /, 'done row, then the recommendation row, then the closing');
  assert.equal(readAsk(picked.output.ask.askId, { home }).ok, true);
  const long = await dry(s, { home, gh: { body: `## In plain English\n${'word '.repeat(200)}` } });
  const longRow = long.output.ask.questions[0].question.split('\n')[2];
  assert.ok(longRow.length <= 'What was done: '.length + 600 && longRow.endsWith('word...'), longRow.slice(-30));
  assert.equal(readAsk(long.output.ask.askId, { home }).ok, true);
  // failure caught: an example of the heading anywhere (top-level fence, 4-space-indented code) next to the real one; which one is real is a guess, so the row is left out rather than risk showing the example
  const fenced = await dry(s, { home, gh: { body: '```md\n## In plain English\nEXAMPLE text\n```\n\n    ## In plain English\n    indented example\n\n## In plain English\nReal summary.\n```sh\n# comment\n```\nmore real.\n\n## Tests\nnot shown' } });
  assert.equal(fenced.output.ask.questions[0].question, `Merge #${PR}? (${fenced.output.ask.askId})\n\n${fenced.output.ownerStep.closing}`);
  // failure caught: a line of inline code that starts with three backticks opening a fence and hiding the real heading, so the dialog loses its row
  const inline = await dry(s, { home, gh: { body: '```example```\n\n## In plain English\nOwners can export reports.' } });
  assert.match(inline.output.ask.questions[0].question, /\n\nWhat was done: Owners can export reports\.\n/);
  // failure caught (#1527): a fenced example of the heading inside a list item shown as the summary (or hiding the real one); the row is left out whenever the heading appears more than once, since a wrong row is worse than none
  const listed = await dry(s, { home, gh: { body: "- ```md\n  ## In plain English\n  Example only.\n  ```\n\n## In plain English\nActual change." } });
  assert.equal(listed.output.ask.questions[0].question, `Merge #${PR}? (${listed.output.ask.askId})\n\n${listed.output.ownerStep.closing}`);
  // failure caught (#1527): a column-0 code block before the heading making the fail-safe drop a row that is certain (one heading, at column 0, only top-level fences before it)
  const topfence = await dry(s, { home, gh: { body: "```sh\nnpm test\n```\n\n## In plain English\nActual change." } });
  assert.match(topfence.output.ask.questions[0].question, /\n\nWhat was done: Actual change\.\n/);
  // failure caught (#1527 review 5): a fence opened after a list marker going unseen, so its closer opens a fence the next block's opener closes, and the example heading inside that block is shown
  const listtilde = await dry(s, { home, gh: { body: "- ~~~sh\n  echo ok\n  ~~~\n\n~~~\n## In plain English\nExample only.\n~~~" } });
  assert.equal(listtilde.output.ask.questions[0].question, `Merge #${PR}? (${listtilde.output.ask.askId})\n\n${listtilde.output.ownerStep.closing}`);
  // failure caught (#1527 review 5): a list-item fence ended by a dedent still read as open, so the next top-level fence is taken as its closer and the example heading inside it is shown
  const dedent = await dry(s, { home, gh: { body: "- a\n\n  ~~~\nx\n~~~\n## In plain English\nExample only.\n~~~" } });
  assert.equal(dedent.output.ask.questions[0].question, `Merge #${PR}? (${dedent.output.ask.askId})\n\n${dedent.output.ownerStep.closing}`);
  // failure caught (#1527): the only heading being an indented one inside a list-item fence (an example) shown as the summary
  const onlyindented = await dry(s, { home, gh: { body: "- ```md\n  ## In plain English\n  Example only.\n  ```" } });
  assert.equal(onlyindented.output.ask.questions[0].question, `Merge #${PR}? (${onlyindented.output.ask.askId})\n\n${onlyindented.output.ownerStep.closing}`);
  // failure caught (#1527): a quoted copy of the heading next to the real one shown as, or hiding, the summary
  const quoted = await dry(s, { home, gh: { body: "> ## In plain English\n> quoted\n\n## In plain English\nReal." } });
  assert.equal(quoted.output.ask.questions[0].question, `Merge #${PR}? (${quoted.output.ask.askId})\n\n${quoted.output.ownerStep.closing}`);
  // failure caught: a level-3 heading swallowing the sibling sections after it
  const level3 = await dry(s, { home, gh: { body: '### In plain English\nGuards see their shifts.\n#### Detail\nstill part.\n### Tests\nnpm test ran' } });
  assert.match(level3.output.ask.questions[0].question, /\n\nWhat was done: Guards see their shifts\. #### Detail still part\.\n/);
  for (const bare of [undefined, '## Summary\nno such section', '## In plain English\n\n## Next\nx', '## In plain English\n<!-- fill in -->\n']) {
    const r = await dry(s, { home, gh: { body: bare } });
    assert.equal(r.output.ask.questions[0].question, `Merge #${PR}? (${r.output.ask.askId})\n\n${r.output.ownerStep.closing}`, JSON.stringify(bare));
  }
});

test('whatWasDoneOf: an inline code span inside a list item or quote is not a nested fence, so the "What was done" row stays; a real list-item fence still drops it', () => {
  // failure caught (cp #1567): a "- ```npm test```" line (inline code, one line) read as a nested fence by the fail-safe, so a plain-English section after it lost its row
  assert.equal(whatWasDoneOf('- ```npm test```\n\n## In plain English\nActual change.'), 'Actual change.');
  assert.equal(whatWasDoneOf('> ```x```\n\n## In plain English\nActual change.'), 'Actual change.');
  // the safe direction is kept: a list-item fence (info string without a backtick) may hide or fake a heading, so no row
  assert.equal(whatWasDoneOf('- ```js\ncode\n```\n\n## In plain English\nX'), null);
  assert.equal(whatWasDoneOf('- ~~~js\ncode\n~~~\n\n## In plain English\nX'), null);
  // a tilde run has no same-line rule: "- ~~~x~~~" stays a fence-like line and keeps failing safe
  assert.equal(whatWasDoneOf('- ~~~x~~~\n\n## In plain English\nX'), null);
});

test('merge-many: two ready PRs -> one multi-select question; each PR\'s Areas / Head lines are #N-prefixed, ONE 🔀 line; the hook reads both requests', async () => {
  const { r, home } = await many([12, 13], { 12: manyStep(12, { areas: 'Areas auth rls' }), 13: manyStep(13) });
  assert.equal(r.exitCode, 0);
  assert.equal(r.output.ok, true);
  assert.deepEqual(r.output.prs.map((p) => [p.pr, p.included]), [[12, true], [13, true]]);
  const q = r.output.ask.questions[0];
  assert.equal(q.multiSelect, true);
  assert.deepEqual(q.options.map((o) => o.label), ['Merge #12', 'Merge #13']);
  const block = ['#12 Areas auth rls', `#12 ${manyStep(12).line}`, `#13 ${manyStep(13).line}`, readyLine([12, 13])].join('\n');
  assert.ok(q.question.endsWith(`\n\n${block}`), q.question);
  assert.equal(q.question.split('\n').filter((l) => l.includes('🔀')).length, 1);
  const read = presentedRequests(q.question);
  assert.deepEqual(read.prs, [12, 13]);
  assert.deepEqual(read.requests.map((x) => [x.pr, x.head, x.repo, x.areas !== undefined]), [[12, `${'c'.repeat(10)}12`, 'acme/widgets', true], [13, `${'c'.repeat(10)}13`, 'acme/widgets', false]]);
  assert.deepEqual(readAsk(r.output.ask.askId, { home }).ask.prs, [12, 13]);
});

test('merge-many: each PR with a plain-English section gets a "#N What was done: ..." row, all grouped ABOVE the Areas / Head lines so the hook still reads both requests; the issued ask verifies', async () => {
  // failure caught: a row placed between the PRs' lines cutting the block the hook reads (only the last PR bound), or the several-PR dialog never showing what each PR did
  const { r, home } = await many([12, 13], { 12: manyStep(12, { areas: 'Areas auth rls', whatWasDone: 'Guards see their shift list.' }), 13: manyStep(13, { whatWasDone: 'Supervisors approve a day off.' }) });
  const q = r.output.ask.questions[0].question;
  const block = ['#12 What was done: Guards see their shift list.', '#13 What was done: Supervisors approve a day off.', '#12 Areas auth rls', `#12 ${manyStep(12).line}`, `#13 ${manyStep(13).line}`, readyLine([12, 13])].join('\n');
  assert.ok(q.endsWith(`\n\n${block}`), q);
  assert.deepEqual(presentedRequests(q).requests.map((x) => x.pr), [12, 13]);
  assert.equal(readAsk(r.output.ask.askId, { home }).ok, true);
  const one = await many([12, 13], { 12: manyStep(12), 13: manyStep(13, { whatWasDone: 'Supervisors approve a day off.' }) });
  assert.ok(one.r.output.ask.questions[0].question.includes(`\n\n#13 What was done: Supervisors approve a day off.\n#12 ${manyStep(12).line}`));
  assert.equal(readAsk(one.r.output.ask.askId, { home: one.home }).ok, true);
});

test('merge-many: a PR with a Rulings block, a Hold, a blocker or another ending is excluded with its reason; the rest are asked', async () => {
  const rulings = 'Rulings 0123456789ab\nR1-B1 · REJECT · BLOCKING · security · by claude · content 0123456789ab · "x" · why: y';
  const hold = 'Hold LE_1 by jamila at 2026-11-05T09:00:00Z';
  const steps = { 12: manyStep(12), 13: manyStep(13), 14: manyStep(14, { rulings, rulingCount: 1 }), 15: manyStep(15, { hold, ready: readyLine([15], { lift: true }) }) };
  const { r } = await many([12, 13, 14, 15], steps);
  assert.deepEqual(r.output.prs.map((p) => [p.pr, p.included, p.excludedReason]), [[12, true, undefined], [13, true, undefined], [14, false, 'rulings'], [15, false, 'hold']]);
  assert.deepEqual(r.output.ask.questions[0].options.map((o) => o.label), ['Merge #12', 'Merge #13']);
  assert.ok(r.output.ask.questions[0].question.endsWith(readyLine([12, 13])));
  const b = await many([12, 13, 14], { 12: manyStep(12), 13: manyStep(13, { blocked: true }), 14: { kind: 'owner-runs', command: 'x' } });
  assert.deepEqual(b.r.output.prs.map((p) => [p.included, p.excludedReason]), [[true, undefined], [false, 'blockers'], [false, 'not-say-merge']]);
  assert.equal(b.r.output.ask, null);
  assert.equal(b.r.output.askSkipped, 'fewer-than-two-ready');
  assert.deepEqual(asks(b.home), []);
});

test('merge-many: fewer than two ready -> ask null, askSkipped fewer-than-two-ready (the skill asks per PR)', async () => {
  const { r, home } = await many([12, 13], { 12: manyStep(12) });
  assert.equal(r.output.ask, null);
  assert.equal(r.output.askSkipped, 'fewer-than-two-ready');
  assert.equal(r.output.prs.find((p) => p.pr === 13).excludedReason, 'not-say-merge');
  assert.deepEqual(asks(home), []);
});

test('merge-many: label mode and click off skip the ask but still list every PR', async () => {
  const label = await many([12, 13], { 12: manyStep(12), 13: manyStep(13) }, { yml: ymlFor() });
  assert.match(label.r.output.askSkipped, /owner_approval is not chat/);
  assert.equal(label.r.output.prs.length, 2);
  const off = await many([12, 13], { 12: manyStep(12), 13: manyStep(13) }, { yml: CHAT('owner_go:\n  click: off\n') });
  assert.match(off.r.output.askSkipped, /owner_go\.click is off/);
  assert.deepEqual(asks(off.home), []);
});

// #269 R26-B1: each PR's OWN worktree config decides whether a click may approve it (the single-PR ask reads it in that worktree), not the invoking worktree's.
test('merge-many: a PR whose own worktree has owner_go.click off, or is not in chat mode, is excluded click-off; the rest are asked', async () => {
  const cfg = async (yml) => (await loadConfig(scenario({ yml, report: null, state: null }).repo.dir)).config;
  const off = await cfg(CHAT('owner_go:\n  click: off\n'));
  const label = await cfg(ymlFor());
  const on = await cfg(CHAT());
  const withConfig = (pr, config) => ({ ...manyStep(pr), config });
  const a = await many([12, 13, 14, 15], { 12: withConfig(12, on), 13: withConfig(13, off), 14: withConfig(14, label), 15: withConfig(15, on) });
  assert.deepEqual(a.r.output.prs.map((p) => [p.pr, p.included, p.excludedReason]), [[12, true, undefined], [13, false, 'click-off'], [14, false, 'click-off'], [15, true, undefined]]);
  assert.deepEqual(a.r.output.ask.questions[0].options.map((o) => o.label), ['Merge #12', 'Merge #15']);
  assert.ok(a.r.output.ask.questions[0].question.endsWith(readyLine([12, 15])));
  assert.deepEqual(a.r.output.ask.questions[0].question.match(/#13|#14/g), null, 'the click-off PRs are not in the question');
  const b = await many([12, 13], { 12: withConfig(12, on), 13: withConfig(13, off) });
  assert.equal(b.r.output.ask, null);
  assert.equal(b.r.output.askSkipped, 'fewer-than-two-ready');
  assert.deepEqual(asks(b.home), []);
});

// ---- triage round-request / ruling-request ---------------------------------------------------------------------------------------------------------

// A repo at PR 12 whose review state is at the round cap (max_rounds 1, one reviewed round with open items) and holds two items to rule on.
function triageWorld(yml = CHAT(), over = {}, { secondRound = false, titles = ['Missing check', 'Another\nmultiline   finding'] } = {}) {
  const s = scenario({ yml, report: null, state: null });
  let st = emptyState({ repo: 'acme/widgets', pr: PR, branch: 'agent/feature', risk: 'high', maxRounds: 1 });
  const item = (id, title) => ({ id, source: 'codex', bucket: 'BLOCKING', category: 'security', title, file: 'src/app.js', line: 1, detail: 'detail', codexReasoning: 'why', final: null, ...over });
  const ids = titles.length === 2 ? ['R1-B1', 'R1-S3'] : titles.map((_, i) => `R1-B${i + 1}`);
  st = addRound(st, { n: 1, fromHead: 'a', toHead: s.head, contentHashAtToHead: s.hash, items: titles.map((t, i) => item(ids[i], t)) });
  if (secondRound) st = addRound(st, { n: 2, fromHead: s.head, toHead: s.head, contentHashAtToHead: s.hash, items: [item('R2-B1', 'Second missing check')] }); // a second reviewed round: with trip_wire_extra_rounds 1 (max_rounds 1 + 1) the trip-wire fires
  saveState(s.repo.dir, st);
  s.fake.setScript([REPO, { match: '^pr view 12 --json headRefOid', stdoutJson: { headRefOid: s.head } }]); // (a recommended Reject / fix-separately ask records the PR head on GitHub)
  return s;
}
const triage =(s, home, ...args) => triageRun(args, { cwd: s.repo.dir, env: baseEnv(s), home, managedPaths: [] });

test('triage round-request --ask: the question is the title and exactly the printed line; the ask binds the round request', async () => {
  const s = triageWorld();
  const home = newHome();
  const plain = await triage(s, home, 'round-request', '--pr', String(PR));
  assert.equal(plain.exitCode, 0, JSON.stringify(plain.output));
  assert.equal('ask' in plain.output, false);
  assert.deepEqual(asks(home), [], 'without --ask nothing is written');
  const r = await triage(s, home, 'round-request', '--pr', String(PR), '--ask');
  assert.equal(r.exitCode, 0);
  assert.equal(r.output.line, plain.output.line);
  const q = r.output.ask.questions[0];
  assert.equal(q.question, `One more review round for #${PR}? (${r.output.ask.askId})\n\n${r.output.line}`);
  assert.equal(r.output.recommend, 'extra-round', 'the world has an open BLOCKING item');
  assert.equal(r.output.dialogVariant, 'round-v2-extra-round');
  assert.deepEqual(q.options.map((o) => o.label), ['Yes, one more round (Recommended)', 'No'], 'the recommended choice the summary names is the first option');
  assert.equal(presentedRoundRequest(q.question).pr, PR);
  assert.equal(readAsk(r.output.ask.askId, { home }).ask.kind, 'round');
});

test('triage round-request --ask --recommend over an extra-round dialog: park puts "No, stop and park (Recommended)" first with the pipeline\'s advice beside it, yes agrees with the pipeline, follow-up (no such option here) is a usage error that issues nothing', async () => {
  // failure caught (#1437): Claude\'s pick to stop and park shown only in the reply text while the button still says "Yes (Recommended)"; or a pick for an option the dialog does not have being issued as some other dialog
  const s = triageWorld();
  const home = newHome();
  const run = (...more) => triage(s, home, 'round-request', '--pr', String(PR), '--ask', ...more);
  const park = await run('--recommend', 'park', '--why', 'the same flaw came back twice');
  assert.equal(park.exitCode, 0, JSON.stringify(park.output));
  assert.equal(park.output.dialogVariant, 'round-v2-park');
  assert.equal(park.output.recommend, 'extra-round', 'the pipeline\'s own recommendation field is unchanged');
  const q = park.output.ask.questions[0];
  assert.deepEqual(q.options.map((o) => o.label), ['No, stop and park (Recommended)', 'Yes, one more round']);
  assert.equal(q.question, `One more review round for #${PR}? (${park.output.ask.askId})\n\nPipeline advises: one more round; Claude recommends stop and park because the same flaw came back twice.\n${park.output.line}`);
  assert.equal(presentedRoundRequest(q.question).pr, PR, 'the typed line still ends the question');
  assert.deepEqual(readAsk(park.output.ask.askId, { home }).ask.actions, { 'No, stop and park (Recommended)': null, 'Yes, one more round': 'extra round' }, 'the park label declines and the plain Yes label still grants');
  const yes = await run('--recommend', 'yes', '--why', 'a one-line fix');
  assert.equal(yes.output.dialogVariant, 'round-v2-extra-round');
  assert.equal(yes.output.ask.questions[0].question, `One more review round for #${PR}? (${yes.output.ask.askId})\n\nClaude recommends one more round because a one-line fix.\n${yes.output.line}`, 'agreeing with the pipeline: no "Pipeline advises"');
  const before = asks(home).length;
  await assert.rejects(() => run('--recommend', 'follow-up', '--why', 'cosmetic'), (err) => err instanceof UsageError && /not offered by this dialog/.test(err.message));
  assert.equal(asks(home).length, before, 'nothing was issued');
});

test('triage round-request --ask --after-process-review after a real trip: the dialog is round-v2-chosen (Yes first, no recommendation), the lever still narrows to legacy, and the flag without a trip changes nothing', async () => {
  // failure caught (#848): the owner chose one more round at the process review and the dialog's first option was "No, stop and park (Recommended)", so their first click parked the PR
  const run = async (s, env, ...more) => {
    const r = await triageRun(['round-request', '--pr', String(PR), '--ask', ...more], { cwd: s.repo.dir, env: { ...baseEnv(s), ...env }, home: newHome(), managedPaths: [] });
    return r;
  };
  const tripped = triageWorld(CHAT('review:\n  trip_wire_extra_rounds: 1\n'), {}, { secondRound: true });
  const refused = await run(tripped, {});
  assert.equal(refused.exitCode, 1, JSON.stringify(refused.output));
  assert.equal(refused.output.error, 'trip-wire');
  // failure caught: a tripped first call that issues no dialog forces a second ask (two clicks), or the fallback loses its line
  assert.match(refused.output.line, /Extra review round needed/);
  assert.match(refused.output.processReview.summary, /by the click on the dialog below/, 'an issued dialog: the summary names the click');
  assert.ok(refused.output.ask, 'the refusal issues the normal round dialog');
  assert.equal(refused.output.dialogVariant, 'round-v2-extra-round', 'a pending BLOCKING item at counted round 3: extra-round is recommended, and the dialog is not round-v2-chosen');
  assert.deepEqual(refused.output.ask.questions[0].options.map((o) => o.label), ['Yes, one more round (Recommended)', 'No']);
  assert.equal(refused.output.recommend, 'extra-round');
  assert.equal(refused.output.ask.questions[0].question.endsWith(refused.output.line), true, 'the ask file shows exactly the printed line');
  assert.equal(presentedRoundRequest(refused.output.ask.questions[0].question).pr, PR);
  const refusedLegacy = await run(tripped, { PIPELINE_ROUND_DIALOG: 'legacy' });
  assert.equal(refusedLegacy.exitCode, 1);
  assert.equal(refusedLegacy.output.dialogVariant, 'round-v1');
  const clicksOff = await run(triageWorld(CHAT('review:\n  trip_wire_extra_rounds: 1\nowner_go:\n  click: off\n'), {}, { secondRound: true }), {});
  assert.equal(clicksOff.exitCode, 1, JSON.stringify(clicksOff.output));
  assert.equal(clicksOff.output.error, 'trip-wire');
  assert.equal(clicksOff.output.ask, null);
  assert.match(clicksOff.output.askSkipped, /owner_go\.click is off/);
  assert.equal('line' in clicksOff.output, false, 'no ask, no line: the typed path');
  const after = await run(tripped, {}, '--after-process-review');
  assert.equal(after.exitCode, 0, JSON.stringify(after.output));
  assert.equal(after.output.dialogVariant, 'round-v2-chosen');
  assert.deepEqual(after.output.ask.questions[0].options.map((o) => o.label), ['Yes, one more round (your choice)', 'No, stop and park']);
  assert.match(after.output.processReview.summary, /by the click on the dialog below/, 'the dialog is issued: the summary names the click, not the typed words alone');
  assert.doesNotMatch(after.output.processReview.summary, /usual extra-round words are still needed/);
  const legacy = await run(tripped, { PIPELINE_ROUND_DIALOG: 'legacy' }, '--after-process-review');
  assert.equal(legacy.output.dialogVariant, 'round-v1');
  const untripped = triageWorld();
  const flagOnly = await run(untripped, {}, '--after-process-review');
  assert.equal(flagOnly.exitCode, 0, JSON.stringify(flagOnly.output));
  assert.equal(flagOnly.output.dialogVariant, 'round-v2-extra-round', 'no trip, no process review: the flag alone changes nothing');
});

// failure caught: the ask is issued although the process-review record was not saved, so a Yes click grants a round the typed --after-process-review path refuses
// (a read-only folder blocks nothing on Windows or for root, so the failing save cannot be made there)
test('triage round-request --ask on a tripped wire: when the process-review record cannot be saved, no ask and no line are issued (nothing written)', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const s = triageWorld(CHAT('review:\n  trip_wire_extra_rounds: 1\n'), {}, { secondRound: true });
  const home = newHome();
  const dir = join(s.repo.dir, '.review');
  chmodSync(dir, 0o555);
  t.after(() => chmodSync(dir, 0o755));
  const r = await triage(s, home, 'round-request', '--pr', String(PR), '--ask');
  assert.equal(r.exitCode, 1, JSON.stringify(r.output));
  assert.equal(r.output.error, 'trip-wire');
  assert.equal(r.output.ask, null);
  assert.match(r.output.askSkipped, /could not be saved/);
  assert.equal('line' in r.output, false);
  assert.match(r.output.warnings.join(';'), /process-review record could not be saved/);
  assert.doesNotMatch(r.output.processReview.summary, /click/, 'no dialog was issued: the summary does not point to one');
  assert.deepEqual(asks(home), []);
});

test('triage round-request --ask: the recommended variant is issued (v 2) unless the lever is the exact string "legacy", which issues the legacy ask byte for byte (v 1, no variant key); a reader from before the variants refuses the v 2 ask', async () => {
  // failure caught: the lever not narrowing to the legacy dialog (no way to roll back a misbehaving label), or a near-miss value (LEGACY, 1, empty) silently turning the new dialogs off; a legacy ask an installed pipeline on another machine cannot read, so the owner's click records nothing
  const s = triageWorld();
  const home = newHome();
  const KEYS = ['v', 'askId', 'kind', 'repo', 'prs', 'dialog', 'dialogSha256', 'actions', 'issuedAt', 'hookLayersSha256'];
  // the structural part of the readAsk predicate as it was before the variants (`a?.v !== 1` refuses); the installed-dialog check is not part of what this pins
  const oldReaderTakes = (a) => a?.v === 1 && typeof a.askId === 'string' && ['merge', 'merge-many', 'round', 'ruling'].includes(a.kind) && typeof a.repo === 'string' && Array.isArray(a.prs) && typeof a.actions === 'object' && typeof a.dialog === 'object' && typeof a.dialogSha256 === 'string' && typeof a.issuedAt === 'string';
  const fileOf = (askId) => JSON.parse(readFileSync(join(asksDir(home), `${askId}.json`), 'utf8'));
  const issue = async (env) => {
    const r = await triageRun(['round-request', '--pr', String(PR), '--ask'], { cwd: s.repo.dir, env: { ...baseEnv(s), ...env }, home, managedPaths: [] });
    assert.equal(r.exitCode, 0, JSON.stringify(r.output));
    return r.output;
  };
  for (const env of [{}, { PIPELINE_ROUND_DIALOG: 'LEGACY' }, { PIPELINE_ROUND_DIALOG: '1' }, { PIPELINE_ROUND_DIALOG: '' }]) {
    const out = await issue(env);
    assert.equal(out.dialogVariant, 'round-v2-extra-round', JSON.stringify(env));
    const raw = fileOf(out.ask.askId);
    assert.equal(raw.v, 2);
    assert.equal(raw.variant, 'round-v2-extra-round');
    assert.equal(oldReaderTakes(raw), false, 'a v 2 ask is what a pre-variants reader refuses (clean ask-invalid; typing still works)');
  }
  const out = await issue({ PIPELINE_ROUND_DIALOG: 'legacy' });
  assert.equal(out.dialogVariant, 'round-v1');
  assert.equal(out.recommend, 'extra-round', 'the summary still names its recommendation; only the dialog is the old one');
  const raw = fileOf(out.ask.askId);
  assert.deepEqual(Object.keys(raw), KEYS, 'the legacy key set, in the legacy order');
  assert.equal(raw.v, 1);
  assert.equal(oldReaderTakes(raw), true, 'a pre-variants reader accepts what the lever issues');
  assert.deepEqual(out.ask.questions[0].options.map((o) => o.label), ['No', 'Yes, one more round']);
  assert.equal(readAsk(out.ask.askId, { home }).ok, true);
});

test('triage round-request --ask: label mode refuses as before (no ask); click off and an unapproved hook give ask null + askSkipped', async () => {
  const label = triageWorld(ymlFor());
  const none = await triage(label, newHome(), 'round-request', '--pr', String(PR), '--ask');
  assert.equal(none.exitCode, 1);
  assert.match(none.output.reason, /only with owner_approval: chat/);
  const off = triageWorld(CHAT('owner_go:\n  click: off\n'));
  const homeOff = newHome();
  const r = await triage(off, homeOff, 'round-request', '--pr', String(PR), '--ask');
  assert.equal(r.exitCode, 0);
  assert.equal(r.output.ask, null);
  assert.match(r.output.askSkipped, /owner_go\.click is off/);
  assert.match(r.output.line, /^🔁 Extra review round needed/, 'the typed line is still printed');
  assert.deepEqual(asks(homeOff), []);
  const s = triageWorld();
  const home = newHome();
  addDialogHook(home, 'PermissionRequest');
  const h = await triage(s, home, 'round-request', '--pr', String(PR), '--ask');
  assert.equal(h.output.ask, null);
  assert.match(h.output.askSkipped, /^dialog hooks not approved: unlisted dialog hook/);
});

test('triage ruling-request --ask: item summaries above, then exactly the printed line; every option is an answer for ALL asked ids; the typed line still ends the question', async () => {
  const s = triageWorld(CHAT(), { final: LOW_CONFIDENCE }); // items waiting for a human: the only kind a ruling can be asked for (cp #708)
  const home = newHome();
  const plain = await triage(s, home, 'ruling-request', '--pr', String(PR), '--ids', 'R1-B1,r1-s3');
  assert.equal(plain.exitCode, 0, JSON.stringify(plain.output));
  assert.equal('ask' in plain.output, false);
  assert.deepEqual(asks(home), []);
  const r = await triage(s, home, 'ruling-request', '--pr', String(PR), '--ids', 'R1-B1,r1-s3', '--ask');
  assert.equal(r.exitCode, 0);
  assert.equal(r.output.line, plain.output.line);
  const q = r.output.ask.questions[0];
  assert.equal(q.question, `Your ruling on #${PR}? (${r.output.ask.askId})\n\nR1-B1 · BLOCKING · security · Missing check · src/app.js:1 · waits: low-confidence\nR1-S3 · BLOCKING · security · Another multiline finding · src/app.js:1 · waits: low-confidence\n${r.output.line}`);
  assert.deepEqual(q.options.map((o) => o.label), ['Not now', 'Accept all', 'Follow-up all', 'Reject all']);
  assert.deepEqual(presentedRuling(q.question), { pr: PR, repo: 'acme/widgets', ids: ['R1-B1', 'R1-S3'], content: /content ([0-9a-f]{12})/.exec(r.output.line)[1] });
  const file = readAsk(r.output.ask.askId, { home }).ask;
  assert.equal(file.kind, 'ruling');
  assert.equal(file.actions['Accept all'], 'R1-B1: accept, R1-S3: accept');
});

const LOW_CONFIDENCE = { decision: 'FOLLOW-UP', by: 'arbiter', needsHuman: true, cause: 'low-confidence', reason: 'arbiter low confidence' };

test('triage ruling-request --ask --recommend: an accepted recommendation puts the option first with the fixed why row before the closing line and issues a v 2 ask; a refused or absent one is the legacy dialog', async () => {
  // failure caught: a recommended dialog whose row the verifier would refuse (nothing clickable), a recommendation shown for a ruling the owner-ruling command would refuse (the owner clicks and nothing records), or a refusal that retries instead of falling back to the neutral dialog
  const s = triageWorld(CHAT(), { final: LOW_CONFIDENCE });
  const home = newHome();
  const args = ['ruling-request', '--pr', String(PR), '--ids', 'R1-B1,r1-s3', '--ask'];
  const plain = await triage(s, home, ...args);
  assert.equal(plain.exitCode, 0, JSON.stringify(plain.output));
  assert.deepEqual([plain.output.recommend, plain.output.why, plain.output.dialogVariant, 'recommendRefused' in plain.output], [null, null, 'ruling-v1', false]);
  assert.deepEqual(plain.output.ask.questions[0].options.map((o) => o.label), ['Not now', 'Accept all', 'Follow-up all', 'Reject all'], 'no --recommend keeps the legacy order');
  assert.equal(JSON.parse(readFileSync(join(asksDir(home), `${plain.output.ask.askId}.json`), 'utf8')).v, 1);

  const r = await triage(s, home, ...args, '--recommend', 'accept', '--why', 'real-problem');
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.deepEqual([r.output.recommend, r.output.why, r.output.dialogVariant, 'recommendRefused' in r.output], ['accept', 'real-problem', 'ruling-v3-accept', false]);
  const q = r.output.ask.questions[0];
  assert.deepEqual(q.options.map((o) => o.label), ['Accept all (Recommended)', 'Follow-up all', 'Reject all', 'Not now']);
  const row = 'Claude recommends Accept all (when asked): Claude checked the code: the finding looks real in this PR, so fixing it now is the safe choice.';
  assert.equal(q.question, `Your ruling on #${PR}? (${r.output.ask.askId})\n\nR1-B1 · BLOCKING · security · Missing check · src/app.js:1 · waits: low-confidence\nR1-S3 · BLOCKING · security · Another multiline finding · src/app.js:1 · waits: low-confidence\n${row}\n${r.output.line}`);
  assert.deepEqual(presentedRuling(q.question), { pr: PR, repo: 'acme/widgets', ids: ['R1-B1', 'R1-S3'], content: /content ([0-9a-f]{12})/.exec(r.output.line)[1] }, 'the row binds nothing: the closing line still does');
  const raw = JSON.parse(readFileSync(join(asksDir(home), `${r.output.ask.askId}.json`), 'utf8'));
  assert.deepEqual([raw.v, raw.variant, raw.actions['Accept all (Recommended)']], [2, 'ruling-v3-accept', 'R1-B1: accept, R1-S3: accept']);
  assert.equal(readAsk(r.output.ask.askId, { home }).ok, true, 'the installed verifier reads what the command issued');

  // without --ask the fields are still there and nothing is written
  const home2 = newHome();
  const bare = await triage(s, home2, 'ruling-request', '--pr', String(PR), '--ids', 'R1-B1', '--recommend', 'accept', '--why', 'unclear-safe');
  assert.deepEqual([bare.output.recommend, bare.output.why, bare.output.dialogVariant, 'ask' in bare.output], ['accept', 'unclear-safe', 'ruling-v3-accept', false]);
  assert.deepEqual(asks(home2), []);

  // an OPINION refusal (cp #1453: minor-later on a low-confidence BLOCKING security item is not low severity): exit 0, Claude's pick is still first, labelled "(Claude's pick)", with the fixed warning; no recommendRefused
  const warnHome = newHome();
  const refused = await triage(s, warnHome, ...args, '--recommend', 'follow-up', '--why', 'minor-later');
  assert.equal(refused.exitCode, 0, JSON.stringify(refused.output));
  assert.deepEqual([refused.output.recommend, refused.output.why, refused.output.dialogVariant, refused.output.recommendWarned, 'recommendRefused' in refused.output], ['follow-up', 'minor-later', 'ruling-v3-follow-up-warned', 'not-low-severity', false]);
  assert.match(refused.output.recommendWarnedReason, /not low severity/);
  assert.deepEqual(refused.output.ask.questions[0].options.map((o) => o.label), ["Follow-up all (Claude's pick)", 'Accept all', 'Reject all', 'Not now']);
  assert.equal(refused.output.ask.questions[0].question.includes('Claude recommends'), false, 'a warned pick is not worded as a recommendation');
  assert.equal(refused.output.ask.questions[0].options[0].description.startsWith('Claude rates these as minor'), true, 'the fixed reason opens the picked option');
  assert.match(refused.output.ask.questions[0].options[0].description, /Warning: the pipeline's severity check does not rate every item low/);
  assert.match(refused.output.ask.questions[0].question, /\nClaude's pick is Follow-up all \(when asked\): Claude rates these[^\n]*\nWarning: [^\n]*\n⚖️ Owner ruling needed/);
  assert.equal(readAsk(refused.output.ask.askId, { home: warnHome }).ok, true, 'the installed verifier reads the warned dialog the command issued');
  // a follow-up IS shown for low-severity items waiting on low confidence (the severity inputs are the real reviewed diff and trusted base config)
  const low = triageWorld(CHAT(), { bucket: 'SUGGESTION', category: 'docs', final: LOW_CONFIDENCE });
  const fu = await triage(low, newHome(), ...args, '--recommend', 'follow-up', '--why', 'minor-later');
  assert.equal(fu.exitCode, 0, JSON.stringify(fu.output));
  assert.deepEqual([fu.output.recommend, fu.output.dialogVariant, 'recommendRefused' in fu.output], ['follow-up', 'ruling-v3-follow-up', false], JSON.stringify(fu.output.recommendRefused));
  assert.deepEqual(fu.output.ask.questions[0].options.map((o) => o.label), ['Follow-up all (Recommended)', 'Accept all', 'Reject all', 'Not now']);
  assert.match(fu.output.ask.questions[0].question, /\nClaude recommends Follow-up all \(when asked\): Claude rates these as minor[^\n]*\n⚖️ Owner ruling needed/);
  // ... and an item the owner-ruling command would refuse (no final: it needs no human decision) is not offered at all (cp #708): no line, no dialog
  const open = triageWorld();
  const openHome = newHome();
  const none = await triage(open, openHome, ...args, '--recommend', 'accept', '--why', 'real-problem');
  assert.equal(none.exitCode, 1);
  assert.deepEqual(none.output.unaskable.map((u) => u.id), ['R1-B1', 'R1-S3']);
  assert.match(none.output.reason, /does not need a human decision.*nothing in this request needs a ruling/);
  assert.deepEqual(asks(openHome), []);
});

test('triage ruling-request --recommend: the flags go together, only accept|follow-up exist, and a why code of the other decision is a usage error (nothing issued)', async () => {
  // failure caught: a free-prose why or a code for the opposite decision reaching the dialog, or a REJECT recommendation
  const s = triageWorld(CHAT(), { final: LOW_CONFIDENCE });
  const home = newHome();
  const base = ['ruling-request', '--pr', String(PR), '--ids', 'R1-B1', '--ask'];
  for (const more of [['--recommend', 'accept'], ['--why', 'real-problem'], ['--recommend', 'reject', '--why', 'real-problem'], ['--recommend', 'accept', '--why', 'minor-later'], ['--recommend', 'follow-up', '--why', 'real-problem'], ['--recommend', 'accept', '--why', 'trust me']]) {
    await assert.rejects(() => triage(s, home, ...base, ...more), /--recommend|--why/, more.join(' '));
  }
  assert.deepEqual(asks(home), []);
});

test('triage ruling-request --ask: label mode -> ask null (the typed line stays); an unknown id still refuses', async () => {
  const label = triageWorld(ymlFor(), { final: LOW_CONFIDENCE });
  const r = await triage(label, newHome(), 'ruling-request', '--pr', String(PR), '--ids', 'R1-B1', '--ask');
  assert.equal(r.exitCode, 0);
  assert.equal(r.output.ask, null);
  assert.match(r.output.askSkipped, /owner_approval is not chat/);
  assert.match(r.output.line, /^⚖️ Owner ruling needed/);
  const s = triageWorld();
  const bad = await triage(s, newHome(), 'ruling-request', '--pr', String(PR), '--ids', 'R9-B9', '--ask');
  assert.equal(bad.exitCode, 1);
  assert.equal('ask' in bad.output, false);
});

// ---- cp #944: a recommended Reject / a recommended follow-up that makes no severity claim ----------------------------------------------------------------------------------------------
const WAITING_ACCEPT = { decision: 'ACCEPT', by: 'arbiter', needsHuman: true, cause: 'low-confidence', reason: 'arbiter low confidence', scopeContradicted: false }; // (the #2720 shape: an ACCEPT waiting for a human)
const DEFERRABLE = { decision: 'ACCEPT', by: 'arbiter', needsHuman: false, reason: 'arbiter accepted it' };
const askRec = (s, ...more) => triage(s, newHome(), 'ruling-request', '--pr', String(PR), '--ids', 'R1-B1', '--ask', ...more);
const labelsOf = (r) => r.output.ask?.questions[0].options.map((o) => o.label);

test('triage ruling-request --ask --recommend reject: a BLOCKING waiting item gets ruling-v3-reject, Reject all (Recommended) first, the row before the closing line and the typed action', async () => {
  // failure caught (#944): no way to issue a recommended Reject (Claude edited a neutral dialog by hand and the owner's click was refused), or a row the verifier would not read
  for (const final of [WAITING_ACCEPT, { ...WAITING_ACCEPT, cause: 'security-dismissal', reason: 'would dismiss a blocking security/data item' }]) {
    const s = triageWorld(CHAT(), { final });
    const home = newHome();
    const r = await triage(s, home, 'ruling-request', '--pr', String(PR), '--ids', 'R1-B1', '--ask', '--recommend', 'reject', '--why', 'not-a-bug');
    assert.equal(r.exitCode, 0, JSON.stringify(r.output));
    assert.deepEqual([r.output.recommend, r.output.why, r.output.dialogVariant, 'recommendRefused' in r.output], ['reject', 'not-a-bug', 'ruling-v3-reject', false], JSON.stringify(r.output.recommendRefused));
    assert.deepEqual(labelsOf(r), ['Reject all (Recommended)', 'Accept all', 'Follow-up all', 'Not now']);
    const row = 'Claude recommends Reject all (when asked): Claude checked the code for each item: what it describes does not happen, so there is nothing to fix.';
    assert.match(r.output.ask.questions[0].question, new RegExp(`\\n${row.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n⚖️ Owner ruling needed`));
    const raw = readAsk(r.output.ask.askId, { home });
    assert.equal(raw.ok, true, 'the installed verifier reads what the command issued');
    assert.deepEqual([raw.ask.variant, raw.ask.actions['Reject all (Recommended)']], ['ruling-v3-reject', 'R1-B1: reject']);
  }
});

test('triage ruling-request --ask --recommend reject --why owner-decided: a waiting item gets ruling-v3-reject with the owner-decided row, and the installed verifier reads it', async () => {
  // failure caught (cp #1172): a researched "the owner chose this behaviour" had no truthful reject code, so the dialog went out neutral (no recommendation) or with a false not-a-bug / already-handled claim
  const s = triageWorld(CHAT(), { final: WAITING_ACCEPT });
  const home = newHome();
  const r = await triage(s, home, 'ruling-request', '--pr', String(PR), '--ids', 'R1-B1', '--ask', '--recommend', 'reject', '--why', 'owner-decided');
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.deepEqual([r.output.recommend, r.output.why, r.output.dialogVariant, 'recommendRefused' in r.output], ['reject', 'owner-decided', 'ruling-v3-reject', false], JSON.stringify(r.output.recommendRefused));
  assert.deepEqual(labelsOf(r), ['Reject all (Recommended)', 'Accept all', 'Follow-up all', 'Not now']);
  assert.match(r.output.ask.questions[0].question, /\nClaude recommends Reject all \(when asked\): Claude checked each item: what it describes is behaviour the owner chose on purpose[^\n]*so there is nothing to fix\.\n⚖️ Owner ruling needed/);
  const raw = readAsk(r.output.ask.askId, { home });
  assert.equal(raw.ok, true, 'the installed verifier reads what the command issued');
  assert.deepEqual([raw.ask.variant, raw.ask.actions['Reject all (Recommended)']], ['ruling-v3-reject', 'R1-B1: reject']);
});

test('triage ruling-request --ask --recommend follow-up --why fix-separately: a BLOCKING waiting item gets ruling-v3-follow-up-any; minor-later on it is still refused and the refusal names fix-separately', async () => {
  // failure caught (#944): the only follow-up row was minor-later, refused for a BLOCKING item, so the controller had no recommended dialog for a follow-up it had researched
  const s = triageWorld(CHAT(), { final: WAITING_ACCEPT });
  const r = await askRec(s, '--recommend', 'follow-up', '--why', 'fix-separately');
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.deepEqual([r.output.recommend, r.output.dialogVariant, 'recommendRefused' in r.output], ['follow-up', 'ruling-v3-follow-up-any', false], JSON.stringify(r.output.recommendRefused));
  assert.deepEqual(labelsOf(r), ['Follow-up all (Recommended)', 'Accept all', 'Reject all', 'Not now']);
  assert.match(r.output.ask.questions[0].question, /\nClaude recommends Follow-up all \(when asked\): Claude rates each item worth fixing, but not in this PR[^\n]*Claude's rating, not the pipeline's severity check\.\n⚖️/);
  const minor = await askRec(s, '--recommend', 'follow-up', '--why', 'minor-later');
  assert.deepEqual([minor.output.recommend, minor.output.dialogVariant, 'recommendRefused' in minor.output], ['follow-up', 'ruling-v3-follow-up-warned', false], 'cp #1453: shown with its warning, not dropped');
  assert.match(minor.output.recommendWarnedReason, /not low severity.*--why fix-separately/);
  assert.equal(labelsOf(minor)[0], "Follow-up all (Claude's pick)");
});

test('triage ruling-request --recommend: Reject of an open deferrable ACCEPT is refused (rule 1) with the neutral dialog; the usage errors name a code of the wrong decision', async () => {
  // failure caught: a recommended Reject of an arbiter ACCEPT the owner may only DEFER (owner-ruling would refuse the click); a reject code accepted under follow-up or fix-separately under accept
  const s = triageWorld(CHAT(), { final: DEFERRABLE });
  const r = await askRec(s, '--recommend', 'reject', '--why', 'not-a-bug');
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.deepEqual([r.output.recommend, r.output.dialogVariant], [null, 'ruling-v1']);
  assert.match(r.output.recommendRefused, /may only be deferred/);
  assert.deepEqual(labelsOf(r), ['Not now', 'Accept all', 'Follow-up all', 'Reject all']);
  const waiting = triageWorld(CHAT(), { final: WAITING_ACCEPT });
  const home = newHome();
  for (const more of [['--recommend', 'follow-up', '--why', 'not-a-bug'], ['--recommend', 'accept', '--why', 'fix-separately'], ['--recommend', 'reject', '--why', 'minor-later'], ['--recommend', 'reject', '--why', 'real-problem'], ['--recommend', 'delete', '--why', 'not-a-bug'], ['--recommend', 'accept', '--why', 'owner-decided'], ['--recommend', 'follow-up', '--why', 'owner-decided']]) {
    await assert.rejects(() => triage(waiting, home, 'ruling-request', '--pr', String(PR), '--ids', 'R1-B1', '--ask', ...more), /--recommend|--why/, more.join(' '));
  }
  assert.deepEqual(asks(home), []);
});

test('triage ruling-request --recommend reject|fix-separately: refused for an implemented item, a settled Claude ACCEPT, a round-cap deferral, a second review that says ACCEPT, a malfunction wait; reject allowed (fix-separately refused) for a contradicted scope; the allowed twins; a serious open deferrable ACCEPT refused fix-separately', async () => {
  // failure caught: Claude's own rating shown as a recommendation for something it must not dismiss (a built fix, a settled ACCEPT, a contrary second review, a malfunction a re-run would clear, a scope the pipeline's evidence contradicts), or refused for what it may
  // (the boolean every current writer stores on a low-confidence / security-dismissal final: without it the scope is `unknown`, a second cause next to a second review's ACCEPT, R1-F1)
  const waiting = (cause, reason = 'arbiter low confidence') => ({ decision: 'FOLLOW-UP', by: 'arbiter', needsHuman: true, cause, reason, ...(['low-confidence', 'security-dismissal'].includes(cause) ? { scopeContradicted: false } : {}) });
  const CONTRADICTED = 'same-on-base scope contradicted by the PR diff (added, renamed or binary file, a line the PR adds, or a finding with no line)';
  const refusedCases = [
    ['an implemented waiting item', { final: waiting('low-confidence'), implemented: true }, /already implemented/, true],
    ['a settled Claude ACCEPT (not waiting)', { final: { decision: 'ACCEPT', by: 'claude', needsHuman: false, reason: 'x', claude: { ruledAt: 'a', cause: 'low-confidence', critical: false } } }, /not waiting for a human decision/, true, 'not-waiting'],
    ['a round-cap deferral', { final: { decision: 'FOLLOW-UP', by: 'claude', needsHuman: false, reason: 'deferred', claude: { ruledAt: 'a', cause: 'round-cap', critical: false } }, roundCapDeferral: { fixHead: 'a', reviewedHead: 'b', at: 'c' } }, /deferred past the round limit/, true],
    ['a second review that says ACCEPT', { final: waiting('low-confidence'), secondReview: { decision: 'ACCEPT', confidence: 'high' } }, /second review says ACCEPT/, true, 'second-review-accept'],
    ['a malfunction wait', { final: waiting('model-proof', 'model-proof failed: ruling not provably from Fable') }, /model-proof malfunction/, true],
    ['a contradicted same-on-base scope (fix-separately only)', { final: { ...waiting('security-dismissal', CONTRADICTED), scopeContradicted: true } }, /contradicted its "same on base" scope/, false, 'scope-contradicted'],
  ];
  // cp #1453: a case with a cause is an OPINION refusal (the pick is shown with its fixed warning); one without is unrecordable (the neutral dialog, no pick)
  for (const [what, over, re, bothCodes, cause] of refusedCases) {
    const s = triageWorld(CHAT(), over);
    for (const [recommend, why] of [['reject', 'not-a-bug'], ['follow-up', 'fix-separately']]) {
      const r = await askRec(s, '--recommend', recommend, '--why', why);
      assert.equal(r.exitCode, 0, JSON.stringify(r.output));
      if (recommend === 'reject' && !bothCodes) {
        assert.equal(r.output.dialogVariant, 'ruling-v3-reject', `${what}: reject has no scope rule`);
        continue;
      }
      if (cause !== undefined) {
        assert.deepEqual([r.output.recommend, r.output.dialogVariant, r.output.recommendWarned, 'recommendRefused' in r.output], [recommend, recommend === 'reject' ? 'ruling-v3-reject-warned' : 'ruling-v3-follow-up-any-warned', cause, false], `${what} / ${why}`);
        assert.match(r.output.recommendWarnedReason, re, `${what} / ${why}`);
        assert.match(r.output.ask.questions[0].options[0].label, /^(Reject|Follow-up) all \(Claude's pick\)$/, `${what} / ${why}`);
        continue;
      }
      assert.deepEqual([r.output.recommend, r.output.dialogVariant, 'recommendWarned' in r.output], [null, 'ruling-v1', false], `${what} / ${why}`);
      assert.match(r.output.recommendRefused, re, `${what} / ${why}`);
    }
  }
  // R1-B3: minor-later is judged on a LOW-severity item, so the unrecordable causes (a malfunction wait, a round-cap deferral) must win over the severity check: failure caught: "Follow-up all (Claude's pick)" with an
  // other-wait-reason warning for an item a re-run (malfunction) or only the owner's typed ruling (round cap) handles, where the base gave the neutral dialog
  const lowDocs = { bucket: 'SUGGESTION', category: 'docs' };
  const minorCases = [
    ['a low-severity malfunction wait', { ...lowDocs, final: waiting('model-proof', 'model-proof failed: ruling not provably from Fable') }, /R1-B1 \(model-proof\) waits because of a malfunction.*re-run the judge\/arbiter/],
    ['a low-severity round-cap deferral', { ...lowDocs, final: refusedCases[2][1].final, roundCapDeferral: refusedCases[2][1].roundCapDeferral }, /deferred past the round limit/],
  ];
  for (const [what, over, re] of minorCases) {
    const r = await askRec(triageWorld(CHAT(), over), '--recommend', 'follow-up', '--why', 'minor-later');
    assert.equal(r.exitCode, 0, JSON.stringify(r.output));
    assert.deepEqual([r.output.recommend, r.output.dialogVariant, 'recommendWarned' in r.output], [null, 'ruling-v1', false], what);
    assert.match(r.output.recommendRefused, re, what);
  }
  // R1-F1: two DIFFERENT opinion causes in one batch (the dialog's one warning row names one): failure caught: a warning of the second review while the PR diff also contradicts the scope, which the owner is never shown
  const mixed2 = triageWorld(CHAT(), { final: { ...waiting('security-dismissal', CONTRADICTED), scopeContradicted: true }, secondReview: { decision: 'ACCEPT', confidence: 'high' } });
  const two = (await askRec(mixed2, '--recommend', 'follow-up', '--why', 'fix-separately')).output;
  assert.deepEqual([two.recommend, two.dialogVariant, 'recommendWarned' in two], [null, 'ruling-v1', false], 'one item, two causes: no pick');
  assert.match(two.recommendRefused, /second review says ACCEPT.*contradicted its "same on base" scope/);
  // R2-B2: a severity note must not hide the cause checks after it. failure caught: a BLOCKING item waiting on a security dismissal (not low severity AND another wait reason), or an open BLOCKING accepted fix the second review also
  // says ACCEPT for, got ONE warning (the severity one); a click recheck after the cause changed (low confidence -> security dismissal) then waived it. Two causes: no pick, the reason lists both.
  const sevPlusWait = (await askRec(triageWorld(CHAT(), { final: waiting('security-dismissal') }), '--recommend', 'follow-up', '--why', 'minor-later')).output;
  assert.deepEqual([sevPlusWait.recommend, sevPlusWait.dialogVariant, 'recommendWarned' in sevPlusWait], [null, 'ruling-v1', false], 'minor-later: severity + another wait reason: no pick');
  assert.match(sevPlusWait.recommendRefused, /not low severity.*waits for a human for a reason other than low confidence/);
  // R3-B3: the same for a serious item that is NOT waiting at all (a protected Claude ACCEPT the owner-ruling check admits). failure caught: ONE severity-warned pick for a final that is no longer waiting for a human, so a click recheck
  // after the low-confidence wait became a Claude ACCEPT still passed; two causes: no pick. (The forced second-review ACCEPT stays exempt: pinned below.)
  const sevPlusClaudeAccept = (await askRec(triageWorld(CHAT(), { final: { decision: 'ACCEPT', by: 'claude', needsHuman: false, reason: 'x', claude: { ruledAt: 'a', cause: 'low-confidence', critical: false } } }), '--recommend', 'follow-up', '--why', 'minor-later')).output;
  assert.deepEqual([sevPlusClaudeAccept.recommend, sevPlusClaudeAccept.dialogVariant, 'recommendWarned' in sevPlusClaudeAccept], [null, 'ruling-v1', false], 'minor-later: severity + a non-waiting Claude ACCEPT: no pick');
  assert.match(sevPlusClaudeAccept.recommendRefused, /not low severity.*is not waiting for a human \(its final is ACCEPT\)/);
  const sevPlusSecond = (await askRec(triageWorld(CHAT(), { final: DEFERRABLE, secondReview: { decision: 'ACCEPT', confidence: 'high' } }), '--recommend', 'follow-up', '--why', 'fix-separately')).output;
  assert.deepEqual([sevPlusSecond.recommend, sevPlusSecond.dialogVariant, 'recommendWarned' in sevPlusSecond], [null, 'ruling-v1', false], 'fix-separately: severity + second-review ACCEPT: no pick');
  assert.match(sevPlusSecond.recommendRefused, /not low severity.*second review says ACCEPT/);
  // allowed twins: an open LOW-severity deferrable ACCEPT may get fix-separately AND minor-later; a BLOCKING one gets neither recommended (#956; cp #1453: its pick is shown WITH the not-low-severity warning); never reject
  // failure caught (#956): Claude putting "Follow-up all (Recommended)" first on a serious (BLOCKING / security) accepted fix, so one click moves it out of the PR
  const low = triageWorld(CHAT(), { bucket: 'SUGGESTION', category: 'docs', final: DEFERRABLE });
  for (const why of ['fix-separately', 'minor-later']) assert.equal((await askRec(low, '--recommend', 'follow-up', '--why', why)).output.dialogVariant, why === 'minor-later' ? 'ruling-v3-follow-up' : 'ruling-v3-follow-up-any', why);
  const blocking = triageWorld(CHAT(), { final: DEFERRABLE });
  const refusedAny = (await askRec(blocking, '--recommend', 'follow-up', '--why', 'fix-separately')).output;
  assert.deepEqual([refusedAny.recommend, refusedAny.dialogVariant, refusedAny.recommendWarned, 'recommendRefused' in refusedAny], ['follow-up', 'ruling-v3-follow-up-any-warned', 'not-low-severity', false], 'cp #1453: the serious accepted fix still shows Claude\'s pick, with the warning');
  assert.match(refusedAny.recommendWarnedReason, /not low severity/);
  assert.match(refusedAny.ask.questions[0].options[0].description, /Warning: the pipeline's severity check does not rate every item low/);
  // failure caught (#956 review): the minor-later refusal telling the controller to retry with fix-separately, which is refused for the same accepted fix
  const minorBlocking = (await askRec(blocking, '--recommend', 'follow-up', '--why', 'minor-later')).output.recommendWarnedReason;
  assert.doesNotMatch(minorBlocking, /recommend follow-up with --why fix-separately/);
  assert.match(minorBlocking, /no --recommend/);
  // failure caught (#956 review R2): a low-severity open accepted fix next to a BLOCKING item waiting on low confidence: fix-separately IS shown for the batch, so the minor-later refusal must still name it
  const mixed = triageWorld(CHAT(), { bucket: 'SUGGESTION', category: 'docs', final: DEFERRABLE });
  const mixedFile = join(mixed.repo.dir, '.review', 'state.json');
  const mixedState = JSON.parse(readFileSync(mixedFile, 'utf8'));
  Object.assign(mixedState.rounds[0].items[1], { bucket: 'BLOCKING', category: 'security', file: 'src/other.js', final: WAITING_ACCEPT });
  writeFileSync(mixedFile, JSON.stringify(mixedState));
  const mixedAsk = (why) => triage(mixed, newHome(), 'ruling-request', '--pr', String(PR), '--ids', 'R1-B1,R1-S3', '--ask', '--recommend', 'follow-up', '--why', why);
  assert.equal((await mixedAsk('fix-separately')).output.dialogVariant, 'ruling-v3-follow-up-any');
  assert.match((await mixedAsk('minor-later')).output.recommendWarnedReason, /not low severity.*recommend follow-up with --why fix-separately/);
  assert.match((await askRec(blocking, '--recommend', 'follow-up', '--why', 'minor-later')).output.recommendWarnedReason, /not low severity/);
  // failure caught (#956 review R3): a model-proof malfunction wait told "run the neutral dialog" instead of "re-run the judge/arbiter" (the owner would be asked about an item a re-run clears)
  const malfunction = triageWorld(CHAT(), { final: { decision: 'FOLLOW-UP', by: 'arbiter', needsHuman: true, cause: 'model-proof', reason: 'model-proof failed: ruling not provably from Fable' } });
  const malfunctionRefused = (await askRec(malfunction, '--recommend', 'follow-up', '--why', 'minor-later')).output.recommendRefused;
  assert.match(malfunctionRefused, /R1-B1 \(model-proof\) waits because of a malfunction.*re-run the judge\/arbiter/);
  assert.doesNotMatch(malfunctionRefused, /no --recommend/);
  // failure caught (#1006): the refusal saying "no bulk ruling is asked for them" while the same response issues the neutral dialog for the id (the owner may still rule a needs-human malfunction item)
  const malfunctionAsk = (await askRec(malfunction, '--recommend', 'follow-up', '--why', 'minor-later')).output;
  assert.deepEqual(malfunctionAsk.ask.questions[0].options.map((o) => o.label), ['Not now', 'Accept all', 'Follow-up all', 'Reject all']);
  assert.match(malfunctionAsk.ask.questions[0].question, /R1-B1/);
  assert.doesNotMatch(malfunctionRefused, /no bulk ruling is asked/);
  assert.match(malfunctionRefused, /no recommendation is made for them.*neutral question/);
  // failure caught (#956 review R4): the fix-separately probe stops at the FIRST refused item (a serious open accepted fix), so a malfunction wait behind it was sent to the owner again
  const both = triageWorld(CHAT(), { final: DEFERRABLE });
  const bothFile = join(both.repo.dir, '.review', 'state.json');
  const bothState = JSON.parse(readFileSync(bothFile, 'utf8'));
  Object.assign(bothState.rounds[0].items[1], { final: { decision: 'FOLLOW-UP', by: 'arbiter', needsHuman: true, cause: 'model-proof', reason: 'model-proof failed: ruling not provably from Fable' } });
  writeFileSync(bothFile, JSON.stringify(bothState));
  const bothRefused = (await triage(both, newHome(), 'ruling-request', '--pr', String(PR), '--ids', 'R1-B1,R1-S3', '--ask', '--recommend', 'follow-up', '--why', 'minor-later')).output.recommendRefused;
  assert.match(bothRefused, /R1-S3 \(model-proof\) waits because of a malfunction.*re-run the judge\/arbiter/);
  assert.doesNotMatch(bothRefused, /no --recommend/);
});

// What settleSecondReview writes when a Codex ACCEPT overrules a waiting arbiter final (cp #1413).
const forcedAccept = (overruled, over = {}) => ({
  secondReview: { decision: 'ACCEPT', confidence: 'high', reasoning: 'x' },
  final: { decision: 'ACCEPT', by: 'claude', forcedBy: 'second-review', needsHuman: false, reason: 'x', claude: { ruledAt: 'a', cause: 'low-confidence', critical: false, overruled } },
  ...over,
});
const LOW_CONF = { decision: 'FOLLOW-UP', by: 'arbiter', needsHuman: true, cause: 'low-confidence', reason: 'arbiter low confidence', scopeContradicted: false };

test('triage ruling-request --ask --recommend: an item a second review forced to ACCEPT still gets Claude\'s fix-separately / reject recommendation, with a row naming the second review, and the click is recorded', async () => {
  // failure caught (cp #1413): after a Codex second review forced the final to ACCEPT, the recommendation was refused ("not waiting for a human"), so the owner's dialog had no "(Recommended)" option for Claude's own pick
  const s = triageWorld(CHAT(), forcedAccept(LOW_CONF));
  const home = newHome();
  const r = await triage(s, home, 'ruling-request', '--pr', String(PR), '--ids', 'R1-B1', '--ask', '--recommend', 'follow-up', '--why', 'fix-separately');
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.deepEqual([r.output.recommend, r.output.dialogVariant, 'recommendRefused' in r.output], ['follow-up', 'ruling-v3-follow-up-any', false], JSON.stringify(r.output.recommendRefused));
  assert.deepEqual(labelsOf(r), ['Follow-up all (Recommended)', 'Accept all', 'Reject all', 'Not now']);
  const q = r.output.ask.questions[0].question;
  assert.match(q, /\nSecond review said ACCEPT for R1-B1; Claude's recommendation below differs, so both are shown for you to choose\.\nClaude recommends Follow-up all \(when asked\): [^\n]*\n⚖️ Owner ruling needed/);
  const raw = readAsk(r.output.ask.askId, { home });
  assert.equal(raw.ok, true, 'the installed verifier reads the dialog with the extra row');
  assert.equal(raw.ask.actions['Follow-up all (Recommended)'], 'R1-B1: follow-up', 'the recommended click records a FOLLOW-UP ruling');
  assert.equal(ownerRulingRefusal({ id: 'R1-B1', ...forcedAccept(LOW_CONF) }, 'R1-B1', 1, 'FOLLOW-UP'), null, 'owner-ruling can record that click');
  const reject = await askRec(s, '--recommend', 'reject', '--why', 'not-a-bug');
  assert.deepEqual([reject.output.dialogVariant, 'recommendRefused' in reject.output], ['ruling-v3-reject', false], JSON.stringify(reject.output.recommendRefused));
  assert.match(reject.output.ask.questions[0].question, /\nSecond review said ACCEPT for R1-B1;[^\n]*\nClaude recommends Reject all/);
  // the row is only for a differing recommendation: ACCEPT agrees with the second review, so no row
  const accept = await askRec(s, '--recommend', 'accept', '--why', 'real-problem');
  assert.doesNotMatch(accept.output.ask.questions[0].question, /Second review said ACCEPT/);
  // a cached copy of a forced ACCEPT (reuseRuled keeps the final but not the item's secondReview) is recognised from its final
  const cached = await askRec(triageWorld(CHAT(), forcedAccept(LOW_CONF, { secondReview: undefined })), '--recommend', 'reject', '--why', 'not-a-bug');
  assert.deepEqual([cached.output.dialogVariant, 'recommendRefused' in cached.output], ['ruling-v3-reject', false], JSON.stringify(cached.output.recommendRefused));
  assert.match(cached.output.ask.questions[0].question, /\nSecond review said ACCEPT for R1-B1;/);
});

test('triage ruling-request --recommend: a forced second-review ACCEPT is refused for minor-later, when implemented, and for fix-separately when the overruled final\'s scope is contradicted or unreadable', async () => {
  // failure caught (cp #1413): the exception widening into a recommendation that hides a built fix, a PR-contradicted "same on base" scope, or a scope nobody can read
  const refused = async (over, recommend, why, re, warned = true) => {
    const r = await askRec(triageWorld(CHAT(), over), '--recommend', recommend, '--why', why);
    // cp #1453: an opinion refusal (severity, scope, a contradictory second review) shows the pick WITH its warning; the unrecordable ones (implemented, malfunction) stay neutral
    const kind = r.output.recommendWarned === undefined ? 'refused' : 'warned';
    assert.equal(kind, warned ? 'warned' : 'refused', JSON.stringify(over));
    if (warned) assert.deepEqual([r.output.recommend, r.output.dialogVariant.endsWith('-warned')], [recommend, true], JSON.stringify(over));
    else assert.deepEqual([r.output.recommend, r.output.dialogVariant], [null, 'ruling-v1'], JSON.stringify(over));
    assert.match(r.output.recommendWarnedReason ?? r.output.recommendRefused, re);
  };
  await refused(forcedAccept(LOW_CONF), 'follow-up', 'minor-later', /not low severity/);
  // an implemented forced item is not even askable (no ruling can be recorded for it): the exit 1 `unaskable` refusal, never a dialog
  for (const [recommend, why] of [['follow-up', 'fix-separately'], ['reject', 'not-a-bug']]) {
    const r = await askRec(triageWorld(CHAT(), forcedAccept(LOW_CONF, { implemented: true })), '--recommend', recommend, '--why', why);
    assert.deepEqual([r.exitCode, r.output.ok, r.output.askable], [1, false, []], `${why}: ${JSON.stringify(r.output)}`);
    assert.match(r.output.reason, /already implemented/);
  }
  await refused(forcedAccept({ ...LOW_CONF, scopeContradicted: true }), 'follow-up', 'fix-separately', /contradicted/);
  await refused(forcedAccept({ ...LOW_CONF, scopeContradicted: undefined }), 'follow-up', 'fix-separately', /before the scope check was recorded/);
  // a deeper chain: the scope marker two finals down is still read
  await refused(forcedAccept({ decision: 'ACCEPT', by: 'claude', needsHuman: false, claude: { overruled: { ...LOW_CONF, scopeContradicted: true } } }), 'follow-up', 'fix-separately', /contradicted/);
  await refused(forcedAccept(undefined), 'follow-up', 'fix-separately', /not readable/);
  // an incomplete chain fails closed: an empty overruled final, no writer, an unknown decision, or a Claude-ruled link that kept no final of its own
  await refused(forcedAccept({}), 'follow-up', 'fix-separately', /not readable/);
  await refused(forcedAccept({ ...LOW_CONF, by: undefined }), 'follow-up', 'fix-separately', /not readable/);
  await refused(forcedAccept({ ...LOW_CONF, decision: 'MAYBE' }), 'follow-up', 'fix-separately', /not readable/);
  await refused(forcedAccept({ decision: 'REJECT', by: 'arbiter', cause: 'low-confidence' }), 'follow-up', 'fix-separately', /not readable/); // (no needsHuman: the unmarked-scope check would be skipped)
  // a forced marker next to a recorded second review that is not ACCEPT is contradictory, not forced
  await refused(forcedAccept(LOW_CONF, { secondReview: { decision: 'REJECT', confidence: 'high', reasoning: 'x' } }), 'reject', 'not-a-bug', /not waiting for a human decision/);
  // R3-B1: a null verdict is not a recorded ACCEPT: refused, never a TypeError
  await refused(forcedAccept(LOW_CONF, { secondReview: null }), 'reject', 'not-a-bug', /not waiting for a human decision/);
  await refused(forcedAccept({ decision: 'ACCEPT', by: 'claude', needsHuman: false, claude: { ruledAt: 'a', cause: 'low-confidence' } }), 'follow-up', 'fix-separately', /not readable/);
  await refused(forcedAccept(LOW_CONF, { final: { ...forcedAccept(LOW_CONF).final, claude: { ruledAt: 'a', cause: 'model-proof', critical: false, overruled: LOW_CONF } } }), 'reject', 'not-a-bug', /model-proof malfunction/, false);
  // a second review that says ACCEPT while the final is NOT its forced ACCEPT stays refused
  await refused({ secondReview: { decision: 'ACCEPT', confidence: 'high' }, final: LOW_CONF }, 'reject', 'not-a-bug', /second review says ACCEPT/);
});

test('triage ruling-request --recommend: an unreadable reviewed diff refuses minor-later only; reject and fix-separately judge no severity and need no diff', async () => {
  // failure caught: a recommended reject / fix-separately refused because the diff for a severity judgement it never makes could not be read (the controller then falls back to a neutral dialog for no reason)
  const s = triageWorld(CHAT(), { final: WAITING_ACCEPT, bucket: 'SUGGESTION', category: 'docs' });
  const file = join(s.repo.dir, '.review', 'state.json');
  const state = JSON.parse(readFileSync(file, 'utf8'));
  state.rounds[0].toHead = 'f'.repeat(40);
  writeFileSync(file, JSON.stringify(state));
  const minor = await askRec(s, '--recommend', 'follow-up', '--why', 'minor-later');
  assert.deepEqual([minor.output.recommendWarned, 'recommendRefused' in minor.output, minor.output.dialogVariant], ['severity-unknown', false, 'ruling-v3-follow-up-warned'], 'cp #1453: an unreadable diff is an opinion refusal: the pick is shown with its warning');
  assert.match(minor.output.recommendWarnedReason, /reviewed diff could not be read/);
  // R2-B2: failure caught: an unreadable diff ending the item's checks, so one that ALSO waits on a security dismissal got the single severity-unknown warning (a click recheck after the cause changed would waive it)
  const stateB = JSON.parse(readFileSync(file, 'utf8'));
  Object.assign(stateB.rounds[0].items[0], { final: { decision: 'FOLLOW-UP', by: 'arbiter', needsHuman: true, cause: 'security-dismissal', reason: 'arbiter security dismissal', scopeContradicted: false } });
  writeFileSync(file, JSON.stringify(stateB));
  const unknownPlus = (await askRec(s, '--recommend', 'follow-up', '--why', 'minor-later')).output;
  assert.deepEqual([unknownPlus.recommend, unknownPlus.dialogVariant, 'recommendWarned' in unknownPlus], [null, 'ruling-v1', false], 'severity unknown + another wait reason: no pick');
  assert.match(unknownPlus.recommendRefused, /reviewed diff could not be read.*waits for a human for a reason other than low confidence/);
  Object.assign(stateB.rounds[0].items[0], { final: WAITING_ACCEPT });
  writeFileSync(file, JSON.stringify(stateB));
  for (const [recommend, why, variant] of [['reject', 'already-handled', 'ruling-v3-reject'], ['follow-up', 'fix-separately', 'ruling-v3-follow-up-any']]) {
    const r = await askRec(s, '--recommend', recommend, '--why', why);
    assert.deepEqual([r.output.dialogVariant, 'recommendRefused' in r.output], [variant, false], JSON.stringify(r.output.recommendRefused));
  }
});

test('triage ruling-request --recommend fix-separately: an unreadable diff on top of another warn cause is two causes: no pick (R1-F1), not the single severity-unknown warning', async () => {
  // failure caught: the diff-less pre-pass found a second-review-ACCEPT cause (plus the severity one it cannot judge), the unreadable diff then returned ONE severity-unknown warn and the owner saw a warned pick naming a single cause for a batch with several
  const s = triageWorld(CHAT(), { final: WAITING_ACCEPT, secondReview: { decision: 'ACCEPT', confidence: 'high' } });
  const file = join(s.repo.dir, '.review', 'state.json');
  const state = JSON.parse(readFileSync(file, 'utf8'));
  state.rounds[0].toHead = 'f'.repeat(40);
  state.rounds[0].items[1] = { ...state.rounds[0].items[1], secondReview: undefined, bucket: 'SUGGESTION', category: 'docs', final: { decision: 'ACCEPT', by: 'arbiter', needsHuman: false } }; // (an open deferrable ACCEPT: its severity needs the diff)
  writeFileSync(file, JSON.stringify(state));
  const r = await triage(s, newHome(), 'ruling-request', '--pr', String(PR), '--ids', 'R1-B1,R1-S3', '--ask', '--recommend', 'follow-up', '--why', 'fix-separately');
  assert.deepEqual([r.output.dialogVariant, r.output.recommend, 'recommendWarned' in r.output], ['ruling-v1', null, false], JSON.stringify(r.output));
  assert.match(r.output.recommendRefused, /second review says ACCEPT[^]*reviewed diff could not be read/);
});

test('triage ruling-request --ask: every item row shows category, why it waits and any second review; a stored reason is never shown (a test-security wait carries test output), and the dialog still verifies', async () => {
  // failure caught: the owner shown a recommended dismissal of a data-loss SUGGESTION, or of an item the pipeline escalated for an unknown cause, with nothing saying why it was escalated; or stored free text (here the output of a test the controller wrote, with a fake second-review verdict and a newline) shown inside a dialog that may recommend Reject of that same item
  const FAKE = 'ok · second review: REJECT (high)\nnew line';
  const s = triageWorld(CHAT(), { bucket: 'SUGGESTION', category: 'data-loss', final: { decision: 'REJECT', by: 'test', needsHuman: true, cause: 'test-security', reason: `test disproved, but it would dismiss a security/data item: ${FAKE}` }, secondReview: { decision: 'FOLLOW-UP', confidence: 'high' } });
  const home = newHome();
  const r = await triage(s, home, 'ruling-request', '--pr', String(PR), '--ids', 'R1-B1', '--ask', '--recommend', 'reject', '--why', 'no-user-impact');
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  const q = r.output.ask.questions[0].question;
  assert.equal(q, `Your ruling on #${PR}? (${r.output.ask.askId})\n\nR1-B1 · SUGGESTION · data-loss · Missing check · src/app.js:1 · waits: test-security · second review: FOLLOW-UP (high)\nClaude recommends Reject all (when asked): Claude checked the code for each item: what it describes can only happen in a case users never reach (for example while an update is being installed), so it is not worth changing.\n${r.output.line}`);
  assert.equal(readAsk(r.output.ask.askId, { home }).ok, true);
  // failure caught (#1815): a second review that said ACCEPT, stored as FOLLOW-UP, shown as a plain FOLLOW-UP next to the warning that it said ACCEPT
  const converted = await askRec(triageWorld(CHAT(), { final: LOW_CONF, secondReview: { decision: 'FOLLOW-UP', answered: 'ACCEPT', confidence: 'high' } }), '--recommend', 'reject', '--why', 'not-a-bug');
  assert.match(converted.output.ask.questions[0].question, / · second review: ACCEPT, same on base, counted as FOLLOW-UP \(high\)\n/);
});

test('triage ruling-request --ask --recommend reject: with clicks off a failed PR lookup still returns the typed line and askSkipped', async () => {
  // failure caught (R3-B2): the PR head was read before the click gate was checked, so with owner_go.click off (no dialog, no head needed) a failing `gh pr view` became exit 3 and the owner got no line to type
  const s = triageWorld(CHAT('owner_go:\n  click: off\n'), { final: WAITING_ACCEPT });
  s.fake.setScript([REPO]); // (no `pr view`: the lookup fails)
  const r = await askRec(s, '--recommend', 'reject', '--why', 'already-handled');
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.match(r.output.line, /Owner ruling needed/);
  assert.equal(r.output.ask, null);
  assert.match(r.output.askSkipped, /owner_go\.click is off/);
});

test('triage ruling-request --ask --recommend reject: shown only when the PR head on GitHub is this checkout\'s HEAD; otherwise the neutral dialog with the reason', async () => {
  // failure caught (R3-B1): a push from another checkout BEFORE the ask left the PR at code Claude never read, yet both heads were recorded as they were then, so the later click passed every comparison and recorded REJECT for that code
  // failure caught (R4-B1): a Reject recommended on local commits the PR does not contain (unpushed, or the PR rewound to an ancestor after the fix), which the later click would record as already-handled
  const heads = (s) => { const g = (...a) => spawnSync('git', a, { cwd: s.repo.dir, encoding: 'utf8' }).stdout.trim(); return { head: g('rev-parse', 'HEAD'), parent: g('rev-parse', 'HEAD~1') }; };
  const world = (prHead) => { const s = triageWorld(CHAT(), { final: WAITING_ACCEPT }); s.fake.setScript([REPO, { match: '^pr view 12 --json headRefOid', stdoutJson: { headRefOid: prHead(heads(s)) } }]); return s; };
  for (const [what, prHead, shown] of [['the PR head is HEAD', (h) => h.head, true], ['the PR head is an ancestor (local commits the PR does not contain)', (h) => h.parent, false], ['the PR head is a commit this checkout does not have', () => 'f'.repeat(40), false]]) {
    const r = await askRec(world(prHead), '--recommend', 'reject', '--why', 'already-handled');
    assert.equal(r.exitCode, 0, `${what}: ${JSON.stringify(r.output)}`);
    assert.equal(r.output.dialogVariant, shown ? 'ruling-v3-reject' : 'ruling-v1', what);
    if (!shown) {
      assert.equal(r.output.recommend, null);
      assert.match(r.output.recommendRefused, /PR head on GitHub/, what);
      assert.equal(typeof r.output.ask?.askId, 'string', 'the neutral dialog is still issued');
    }
  }
});

test('triage ruling-request --ask --recommend reject: a checkout with uncommitted changes gets the neutral dialog even when its HEAD is the PR head', async () => {
  // failure caught (R5-B2): the head comparison passes on HEAD alone, so a fix sitting uncommitted in the working tree (code Claude read but the PR does not hold) still earned a head-bound Reject that the later click records as already-handled
  const s = triageWorld(CHAT(), { final: WAITING_ACCEPT }); // (the PR head on GitHub is this checkout's HEAD)
  appendFileSync(join(s.repo.dir, 'src/app.js'), '// uncommitted fix\n');
  const r = await askRec(s, '--recommend', 'reject', '--why', 'already-handled');
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.equal(r.output.dialogVariant, 'ruling-v1');
  assert.equal(r.output.recommend, null);
  assert.match(r.output.recommendRefused, /uncommitted changes/);
  assert.equal(typeof r.output.ask?.askId, 'string', 'the neutral dialog is still issued');
});

test('whatWasDoneOf: heading look-alikes inside certain top-level fences no longer drop the row; any uncertainty still does', () => {
  // failure caught (cp #1568): a PR body quoting the PR template in a column-0 fenced block lost its "What was done" row, because the fail-safe counted the quoted heading
  assert.equal(whatWasDoneOf('Template:\n```md\n## In plain English\nEXAMPLE text\n```\n\n## In plain English\nReal summary.\n\n## Tests\nnot shown'), 'Real summary.');
  assert.equal(whatWasDoneOf('~~~md\n## In plain English\nEXAMPLE\n~~~\n## In plain English\nReal summary.'), 'Real summary.');
  // the quoted block after the real section stays out of the row's way too
  assert.equal(whatWasDoneOf('## In plain English\nReal summary.\n\n## Notes\n```md\n## In plain English\nEXAMPLE\n```'), 'Real summary.');
  // failure caught: a fence-like line indented or after a list / quote marker ANYWHERE (here after the heading) makes the scanner's fence tracking uncertain, so a wrong row could show: no row
  assert.equal(whatWasDoneOf('```md\n## In plain English\nEXAMPLE\n```\n\n## In plain English\nReal.\n\n- ```sh\n  x\n  ```'), null);
  assert.equal(whatWasDoneOf('```md\n## In plain English\nEXAMPLE\n```\n\n## In plain English\nReal.\n\n  ~~~\n  x\n  ~~~'), null);
  assert.equal(whatWasDoneOf('```md\n## In plain English\nEXAMPLE\n```\n\n## In plain English\nReal.\n\n> ```sh\n> x\n> ```'), null);
  // failure caught: a look-alike outside any fence (indented code, quote, list, a second real heading) shown as, or hiding, the summary
  const fenceFirst = '```md\n## In plain English\nEXAMPLE\n```\n\n';
  for (const extra of ['    ## In plain English\n    indented', '> ## In plain English\n> quoted', '- ## In plain English\n  listed', '## In plain English\nSecond']) {
    assert.equal(whatWasDoneOf(`${fenceFirst}## In plain English\nReal.\n\n${extra}`), null, extra);
  }
  // failure caught: an unclosed fence swallowing the rest of the body; its look-alike must not be ignored, or the row would carry the swallowed example text
  assert.equal(whatWasDoneOf('## In plain English\nReal.\n\n```md\n## In plain English\nEXAMPLE (never closed)'), null);
  assert.equal(whatWasDoneOf('```md\n## In plain English\nEXAMPLE (never closed)\n\n## In plain English\nReal?'), null);
  // failure caught (cp #1617 review R1-B1): a comment on a fence line inside the block, stripped before scanning, turned `~~~ <!-- x -->` into a closer, so the example was dropped and the second look-alike showed as the summary; any comment in the body makes the fences uncertain
  assert.equal(whatWasDoneOf('~~~\n## In plain English\nFirst example.\n~~~ <!-- literal -->\n## In plain English\nSecond example.\n## Notes\n~~~md\n~~~'), null);
  assert.equal(whatWasDoneOf('<!--\n~~~\n-->\n## In plain English\nFirst.\n~~~\n## In plain English\nSecond.'), null);
  // failure caught (cp #1617 review R2-B1): ONE look-alike exposed by a changed fence structure (a comment-closer, a lone CR, a multi-line inline comment hiding an opener) became the row although the real body fence held it; the second scan on the unstripped body must agree
  assert.equal(whatWasDoneOf('~~~\n~~~ <!-- literal -->\n## In plain English\nExample only.\n## Notes\n~~~'), null);
  assert.equal(whatWasDoneOf('x\r~~~\n## In plain English\nExample\n~~~'), null);
  assert.equal(whatWasDoneOf('a <!--\n~~~\n-->\n## In plain English\nExample\n~~~'), null);
  // owner rule (cp #1617 round 4): a comment anywhere, closed or not, in code or not, means no row (a missing row is safe, a wrong one is not)
  assert.equal(whatWasDoneOf('<!-- template note -->\n## In plain English\nReal. <!-- hint -->\n\n## Tests\nx'), null);
  // failure caught (R4-B1): a multi-line comment closed by `-->~~~` put a fence at column 0 in the stripped text, so the summary ran past `## Notes`
  assert.equal(whatWasDoneOf('## In plain English\nReal. <!-- note\n-->~~~\n## Notes\nUnrelated.'), null);
  // failure caught (R4-B2): a `<!--` inside an inline code span was stripped through the `-->` after it, hiding the `<pre>` that holds the literal heading
  assert.equal(whatWasDoneOf('Example: `<!--`\n\n<pre>\n-->\n## In plain English\nExample only.\n## Notes\n</pre>'), null);
  // and a `<` line anywhere (also after the heading, also in a fence) means no row
  assert.equal(whatWasDoneOf('## In plain English\nReal.\n\n## Notes\n<div>x</div>'), null);
  assert.equal(whatWasDoneOf('## In plain English\nReal.\n\n```html\n<div>x</div>\n```'), null);
  // failure caught (R1-B2): fence markers inside HTML blocks paired up as one fence across a real heading; a line outside the fences that starts with `<` makes the fences uncertain
  assert.equal(whatWasDoneOf('<pre>\n~~~\n</pre>\n\n## In plain English\nFirst.\n\n<pre>\n~~~\n</pre>\n\n## In plain English\nSecond.'), null);
  // failure caught (R1-B3): a lone carriage return is a line ending the scanner does not split on, hiding a closing fence; a lone CR makes the fences uncertain
  assert.equal(whatWasDoneOf('~~~\nExample\r~~~\n## In plain English\nFirst.\n~~~\nExample\r~~~\n## In plain English\nSecond.'), null);  // failure caught (cp #1617 review R3-B1): the two scans each found a heading but not the same one (the as-written scan took the one inside a comment, the stripped scan the fenced example); they must pick the same source line
  assert.equal(whatWasDoneOf('<!--\n## In plain English\n-->\n~~~\n~~~ <!-- literal -->\n## In plain English <!-- hint -->\nExample only.\n## Notes\n~~~'), null);
  // failure caught (R3-B2): a heading that is literal text inside an HTML block (LF or lone CR) became the row; any line starting with `<` before the heading drops it
  assert.equal(whatWasDoneOf('<pre>\n## In plain English\nX\n</pre>'), null);
  assert.equal(whatWasDoneOf('<pre>\r## In plain English\rExample only.\r## Notes\r</pre>'), null);
  // failure caught (R3-F1): an unclosed comment hides the rest of the body on GitHub, so its heading must not become the row
  assert.equal(whatWasDoneOf('<!--\n## In plain English\nHidden text.'), null);
  assert.equal(whatWasDoneOf('## In plain English\nReal.\n\n<!-- never closed'), null);
});

// ---- #1936: no question over 1900 characters (Claude Code shows 2000 at most, and newer builds reject more, so the owner got no button) ---------------------------------------------------------------

// The owner answers the issued ask with `answer`; `reply` = the text above the dialog. -> what the recorder said.
function clickOn(t, home, ask, { answer, reply = null }) {
  const w = clickWorld(t, { answer, issuedAsk: { home, ...ask } });
  if (reply !== null) w.reply(reply);
  const { hookLayersSha256 } = readAsk(w.askId, { home }).ask;
  return w.click({ hookCheck: () => ({ ok: true, hookLayersSha256 }) });
}
const longRow = `What was done: ${'guards can now see their own shift list. '.repeat(20)}`.slice(15, 615);
const rulingsOf = (n) => ['Rulings 0123456789ab', ...Array.from({ length: n }, (_, i) => `R1-B${i + 1} · REJECT · BLOCKING · security · by arbiter · content 0123456789ab · "Unchecked input in the roster import" · why: the caller already checks it`)].join('\n');
const HELD_HEAD = `Head ${'a'.repeat(12)} · items none · hold LE_1 · repo acme/widgets`;
const HELD = { areas: 'Areas auth rls', hold: 'Hold LE_1 by octo-owner at 2026-11-05T09:00:00Z', line: HELD_HEAD, ready: readyLine([5], { lift: true }) };
const askArgs = (home, extra = {}) => ({ root: tmpdir(), config: OK_CONFIG, pr: 5, slug: 'acme/widgets', ctx: { home, env: { AI_AGENT: 'claude-code_2-1-323_agent' }, managedPaths: [] }, ...extra });
const heldStep = (rulings) => ({ kind: 'say-merge', ...HELD, rulings, closing: [rulings, HELD.areas, HELD.hold, HELD.line, HELD.ready].join('\n') });

test('withAsk: 40 rulings, a long done row, areas, a hold and a long --why give a question under 1900 that keeps the Areas / Hold / Head / 🔀 lines, verifies and records the click', async (t) => {
  // failure caught: the question over the dialog's limit (no button, or the Head and 🔀 lines cut off the screen), or a shortened one the installed verifier or the recorder refuses
  const home = newHome();
  const step = heldStep(rulingsOf(40));
  const why = 'the fix is small and checked '.repeat(20).slice(0, 300);
  const out = withAsk({ exitCode: 0, output: { ownerStep: step, blockers: [], whatWasDone: longRow } }, askArgs(home, { pick: { pick: 'not-yet', reason: why } })).output;
  assert.ok(out.ask, out.askSkipped);
  assert.equal(out.askShortened, true);
  const { question } = out.ask.questions[0];
  assert.ok(question.length <= 1900, `${question.length}`);
  assert.ok(question.endsWith(`\n${HELD.areas}\n${HELD.hold}\n${HELD.line}\n${HELD.ready}`), question);
  assert.ok(question.includes(`\n\nWhat was done: ${longRow}\nClaude recommends not yet because ${why}.\nRulings 0123456789ab · 40 rulings, listed in full in the reply above · list `), question);
  assert.equal(out.ownerStep.closing, step.closing, 'what the reply prints is unchanged');
  assert.equal(readAsk(out.ask.askId, { home }).ok, true);
  const r = await clickOn(t, home, out.ask, { answer: 'Merge', reply: step.closing });
  assert.equal(r.recorded?.via, 'ask', JSON.stringify(r));
});

test('withAsk: a question only slightly too long keeps the whole Rulings block and cuts just the done row; one that fits is not marked shortened', () => {
  // failure caught: the rows (what the owner is judging) replaced by one line when cutting the summary was enough
  const step = heldStep(rulingsOf(8));
  const run = (whatWasDone) => withAsk({ exitCode: 0, output: { ownerStep: step, blockers: [], whatWasDone } }, askArgs(newHome())).output;
  assert.ok(step.closing.length < 1650 && step.closing.length + longRow.length > 1900, `the fixture is slightly too long: ${step.closing.length}`);
  const out = run(longRow);
  const { question } = out.ask.questions[0];
  assert.ok(question.length <= 1900 && question.length > 1850, `${question.length}`);
  assert.ok(question.endsWith(`...\n${step.closing}`), question);
  assert.equal(out.askShortened, true);
  const short = run('Guards see their shifts.');
  assert.equal('askShortened' in short, false);
  assert.ok(short.ask.questions[0].question.endsWith(`What was done: Guards see their shifts.\n${step.closing}`));
});

test('merge-many: four PRs with long done rows fit under 1900 and the question still binds all four; rows that cannot be kept are dropped', async () => {
  // failure caught: a several-PR question over the limit (no button for any of them), or a cut that breaks the block the hook reads
  const prs = [12, 13, 14, 15];
  const steps = (over) => Object.fromEntries(prs.map((pr) => [pr, manyStep(pr, { whatWasDone: longRow, ...over })]));
  const { r, home } = await many(prs, steps());
  assert.ok(r.output.ask, r.output.askSkipped);
  assert.equal(r.output.askShortened, true);
  const q = r.output.ask.questions[0].question;
  assert.ok(q.length <= 1900 && q.length > 1800, `${q.length}`);
  assert.deepEqual(presentedRequests(q).requests.map((x) => x.pr), prs);
  assert.deepEqual(q.split('\n').filter((l) => /^#\d+ What was done: .+\.\.\.$/.test(l)).length, 4, q);
  assert.equal(readAsk(r.output.ask.askId, { home }).ok, true);
  const areas = `Areas ${Array.from({ length: 9 }, (_, i) => `protected-area-number-${i}-of-the-pipeline`).join(' ')}`;
  const full = await many(prs, steps({ areas }));
  const bare = full.r.output.ask.questions[0].question;
  assert.ok(bare.length <= 1900 && !bare.includes('What was done'), `${bare.length}`);
  assert.deepEqual(presentedRequests(bare).requests.map((x) => x.pr), prs);
});

const rulingAskFor = async (titles, ...more) => {
  const s = triageWorld(CHAT(), { final: LOW_CONFIDENCE }, { titles });
  const home = newHome();
  const ids = titles.map((_, i) => `R1-B${i + 1}`);
  const r = await triage(s, home, 'ruling-request', '--pr', String(PR), '--ids', ids.join(','), '--ask', ...more);
  assert.ok(r.output.ask, r.output.askSkipped ?? JSON.stringify(r.output));
  return { r, home, ids, q: r.output.ask.questions[0].question };
};
const titlesOf = (n) => Array.from({ length: n }, (_, i) => `Finding ${i + 1}: the roster import accepts a file without checking who sent it`);

test('triage ruling-request --ask: items too long for one question keep every id with a cut title and the click records; still too long gives no ask, so nothing is ruled unseen', async (t) => {
  // failure caught: a batch ruling with no button although cut titles would fit, or a shortened question whose last line, recommendation or click binding was lost; and a question that names no item
  // (a count only) letting one click rule on findings nobody was shown
  const pick = ['--recommend', 'reject', '--why', 'not-a-bug'];
  const cut = await rulingAskFor(titlesOf(16), ...pick);
  assert.ok(cut.q.length <= 1900, `${cut.q.length}`);
  assert.equal(cut.r.output.askShortened, true);
  assert.equal(cut.r.output.itemRows.length, 16);
  assert.match(cut.r.output.itemRows[0], /sent it · src\/app\.js:1 · waits: low-confidence$/);
  for (const id of cut.ids) assert.ok(cut.q.includes(`\n${id} · BLOCKING · security · Finding ${id.slice(4)}: `), `${id}\n${cut.q}`);
  assert.match(cut.q, /\nR1-B16 · BLOCKING · security · Finding 16: [^\n]*\.\.\. · waits: low-confidence\n/);
  assert.match(cut.q, /\nClaude recommends Reject all \(when asked\): [^\n]+\n⚖️ Owner ruling needed #12: [^\n]+$/);
  assert.ok(cut.q.endsWith(`\n${cut.r.output.line}`));
  const rec = await clickOn(t, cut.home, cut.r.output.ask, { answer: 'Reject all (Recommended)' });
  assert.equal(rec.recorded?.kind, 'ruling', JSON.stringify(rec));
  assert.deepEqual(rec.recorded.ids, cut.ids);
  const home = newHome();
  const ids = titlesOf(40).map((_, i) => `R1-B${i + 1}`);
  const all = await triage(triageWorld(CHAT(), { final: LOW_CONFIDENCE }, { titles: titlesOf(40) }), home, 'ruling-request', '--pr', String(PR), '--ids', ids.join(','), '--ask', ...pick);
  assert.equal(all.output.ask, null, JSON.stringify(all.output.ask));
  assert.match(all.output.askSkipped, /ask again in smaller batches of ids/);
  assert.match(all.output.line, /^⚖️ Owner ruling needed #12: R1-B1, /);
  assert.equal('askShortened' in all.output || 'itemRows' in all.output, false);
  const few = await rulingAskFor(titlesOf(3));
  assert.equal('itemRows' in few.r.output, false);
});

test('triage ruling-request --ask: a restored copy\'s hidden text reads `(left out)`, never its fingerprint (#1459)', async () => {
  // failure caught: the owner is asked to rule on a finding titled `(left out #abcdefghijklmnop)`
  const { q } = await rulingAskFor(['(left out #abcdefghijklmnop)']);
  assert.match(q, /\nR1-B1 · BLOCKING · security · \(left out\) · /);
  assert.ok(!q.includes('#abcdefghijklmnop'), q);
});

test('triage round-request --ask: the longest --why still fits the question', async () => {
  // failure caught: the round dialog refused as too long, so an extra round could only be typed
  const home = newHome();
  const r = await triage(triageWorld(), home, 'round-request', '--pr', String(PR), '--ask', '--recommend', 'park', '--why', 'w'.repeat(300));
  assert.ok(r.output.ask, r.output.askSkipped);
  assert.ok(r.output.ask.questions[0].question.length <= 1900);
});
