// F2: `pipeline merge --pr N --dry-run [--owner-go]` through the real CLI against the scripted fake gh. The verdict of a real `P merge` without
// anything that writes or merges: the fake gh records ZERO write calls, `.review` and `git for-each-ref` are unchanged, and a git
// subprocess spy (fixtures/git-spy-preload.mjs) sees no fetch / update-ref / checkout / worktree / push. The real merge is covered by the
// other merge tests; this file only asserts the dry run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertExit } from './helpers/assert-exit.mjs';
import { GIT_WRITES, gitCalls, gitSpyEnv } from './helpers/git-spy.mjs';
import { cli, ghEntries, PR, QUEUE_AWARE_SHA, ymlFor } from './helpers/gate-env.mjs';
import { RUN, ciRow, setup, ymlWith } from './helpers/ci-proof-env.mjs';
import { ciEntries, okGate } from './helpers/ci-proof-merge-env.mjs';
import { scenario } from './helpers/gate-env.mjs';
import { readyLine } from '../pipeline/hooks/lib/owner-go.mjs';
import { loadConfig } from '../pipeline/lib/config.mjs';
import { beginAttempt, endRecord, noteRemoval } from '../pipeline/lib/merge-queue.mjs';
import { treeFingerprint } from '../pipeline/lib/git.mjs';
import { verifyReportCheck } from '../pipeline/lib/finalgate.mjs';
import { writeSummaryComment } from '../pipeline/lib/summary-comment.mjs';
import { renderEvent } from '../pipeline/lib/run-events.mjs';
import { answer, blocker, holdCalls, holdFiles, holdYml, seq } from './helpers/merge-hold-env.mjs';

const scratch = mkdtempSync(join(tmpdir(), 'cp-dryrun-'));
process.on('exit', () => rmSync(scratch, { recursive: true, force: true }));
let n = 0;

const b64 = (text) => Buffer.from(text).toString('base64');
const contents = (sha, text) => ({ match: `repos/acme/widgets/contents/\\.claude/pipeline\\.yml\\?ref=${sha}`, stdoutJson: ['file', 'base64', b64(text)] });

// What GitHub says about the PR for the dry run: the same reply as ghEntries gives, plus baseRefOid (only a readOnly gate asks for it).
const prReply = (s, o = {}) => ({
  state: 'OPEN', headRefOid: s.head, baseRefName: o.baseRefName ?? 'main', isDraft: false, labels: (o.labels ?? []).map((name) => ({ name })), mergeable: 'MERGEABLE',
  mergeStateStatus: o.merge ?? 'CLEAN', baseRefOid: o.baseRefOid ?? s.baseTip ?? 'b'.repeat(40),
});
const script = (s, o = {}) => [
  ...(o.before ?? []),
  { match: '^pr view 12 --json state,headRefOid.*baseRefOid', stdoutJson: prReply(s, o) },
  ...ghEntries({ prHead: s.head, prFiles: s.prFiles, baseOid: o.baseRefOid ?? s.baseTip, mergeStateStatus: o.merge ?? 'CLEAN', labels: o.labels, behindBy: o.behindBy, ...o.gh }),
];

// Every .review file with its bytes: a dry run changes none.
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out[p.slice(dir.length)] = readFileSync(p, 'utf8');
    }
  };
  walk(join(dir, '.review'));
  return out;
}

// Runs the dry run with the git spy on. -> { r, git: [git subcommands the CLI started], writes: [gh calls that write or merge] }
function dry(s, args = [], env = {}) {
  const log = join(scratch, `git-${n += 1}.jsonl`);
  const seen = s.fake.calls().length;
  const r = cli(['merge', '--pr', String(PR), '--dry-run', ...args], { dir: s.repo.dir, fake: s.fake, env: { ...s.env, ...gitSpyEnv(log), ...env } });
  const calls = s.fake.calls().slice(seen).map((c) => c.argv.join(' '));
  const writes = calls.filter((l) => /(^| )-X (POST|PATCH|PUT|DELETE)\b/.test(l) || /^pr (merge|edit|ready|close|comment|review)\b/.test(l) || /update-branch/.test(l) || /^(issue|label) (create|edit|close|comment)/.test(l));
  return { r, git: gitCalls(log), writes, calls };
}
const kinds = (r) => r.json.blockers.map((b) => b.kind);
const noGitWrites = (d) => assert.deepEqual(d.git.filter((c) => GIT_WRITES.test(c)), [], `git state changed: ${d.git.join(' | ')}`);

// ---- the read-only contract ----------------------------------------------------------------------------------------------------

test('dry run, clean PR: wouldMerge, exit 0, ZERO write calls to gh, nothing under .review changed, no git write, refs identical', () => {
  const s = setup({});
  s.fake.setScript(script(s));
  assertExit(s.gate(), 0);
  // A crashed save's tmp file, over an hour old: a real run's loadState deletes it, a dry run must leave it (it writes and deletes nothing).
  const strayTmp = join(s.repo.dir, '.review', 'state.json.4242.deadbeef.tmp');
  writeFileSync(strayTmp, '{}');
  const aged = new Date(Date.now() - 2 * 60 * 60 * 1000);
  utimesSync(strayTmp, aged, aged);
  const before = { review: snapshot(s.repo.dir), refs: s.repo.git(['for-each-ref']), calls: s.fake.calls().length };
  const d = dry(s);
  assertExit(d.r, 0, `${d.r.stderr}${d.r.stdout}`);
  assert.deepEqual([d.r.json.ok, d.r.json.dryRun, d.r.json.wouldMerge, d.r.json.blockers], [true, true, true, []]);
  assert.equal(d.r.json.ownerStep, null, 'a low-risk review: P merges by itself');
  assert.deepEqual(d.writes, [], 'no update-branch, comment, label or merge call');
  assert.deepEqual(snapshot(s.repo.dir), before.review);
  assert.ok(existsSync(strayTmp), 'the aged stray tmp file survives a dry run');
  assert.equal(s.repo.git(['for-each-ref']), before.refs);
  assert.deepEqual(s.mergeCalls(), [], 'the merge command never ran');
  noGitWrites(d);
  assert.ok(d.git.length > 0, 'the spy is live (it saw the read-only git calls)');
  assert.ok(!d.calls.some((l) => /update-branch|pr merge/.test(l)));
});

test('dry run with a deferred-CI config reads the base settings from the contents API at baseRefOid: no fetch, refs untouched', () => {
  const s = setup({ report: ciRow });
  const entries = (o) => [...ciEntries(s, [{ id: 101, number: 5 }]), contents(s.baseTip, ymlWith()), ...script(s, o)];
  s.fake.setScript(entries());
  okGate(s);
  const refs = s.repo.git(['for-each-ref']);
  const d = dry(s);
  assertExit(d.r, 0, `${d.r.stderr}${d.r.stdout}`);
  assert.equal(d.r.json.wouldMerge, true, JSON.stringify(d.r.json.blockers));
  assert.ok(d.calls.some((l) => l.includes(`contents/.claude/pipeline.yml?ref=${s.baseTip}`)), d.calls.join('\n'));
  assert.ok(d.git.some((c) => c.startsWith(`cat-file -e ${s.baseTip}`)), 'the base commit was checked locally');
  assert.deepEqual(d.writes, []);
  noGitWrites(d);
  assert.equal(s.repo.git(['for-each-ref']), refs);
});

test('dry run, deferred-CI config and the contents API cannot be read: blocker proof-settings-unverified (never a silent pass)', () => {
  const s = setup({ report: ciRow });
  s.fake.setScript([...ciEntries(s, [{ id: 101, number: 5 }]), contents(s.baseTip, ymlWith()), ...script(s)]);
  okGate(s);
  s.fake.setScript([
    ...ciEntries(s, [{ id: 101, number: 5 }]),
    { match: 'contents/\\.claude/pipeline\\.yml', code: 1, stderr: 'gh: Not Found (HTTP 404)' },
    ...script(s),
  ]);
  const d = dry(s);
  assertExit(d.r, 1, `${d.r.stderr}${d.r.stdout}`);
  assert.equal(d.r.json.wouldMerge, false);
  assert.ok(kinds(d.r).includes('proof-settings-unverified'), JSON.stringify(d.r.json.blockers));
  assert.match(d.r.json.blockers.find((b) => b.kind === 'proof-settings-unverified').detail, /proof-settings-unverified: could not read/);
  noGitWrites(d);
});

test('dry run: a local origin/main that is BEHIND the PR\'s baseRefOid is not used - the protected-input scan reads the settings at baseRefOid', () => {
  const s = setup({ report: ciRow });
  s.fake.setScript([...ciEntries(s, [{ id: 101, number: 5 }]), contents(s.baseTip, ymlWith()), ...script(s)]);
  okGate(s);
  // main moves on (one commit, present locally); origin/main in this clone stays where it was: stale
  s.repo.checkout('main');
  s.repo.write('docs/moved.md', '# moved\n');
  const moved = s.repo.commit('main moves on');
  s.repo.checkout('agent/feature');
  assert.equal(s.repo.git(['rev-parse', 'origin/main']).trim(), s.baseTip, 'the remote-tracking ref is stale');
  // the base AT baseRefOid declares src/** an input of the CI proof; the stale origin/main (ymlWith()) does not
  s.fake.setScript([...ciEntries(s, [{ id: 101, number: 5 }]), contents(moved, ymlWith({ inputs: ['src/**'] })), ...script(s, { baseRefOid: moved })]);
  const refs = s.repo.git(['for-each-ref']);
  const d = dry(s);
  assertExit(d.r, 1, `${d.r.stderr}${d.r.stdout}`);
  assert.match(d.r.json.blockers.map((b) => b.detail).join('\n'), /this PR changes src\/app\.js, an input of the CI proof/);
  assert.ok(d.calls.some((l) => l.includes(`ref=${moved}`)), 'the settings were read at baseRefOid');
  assert.ok(!d.calls.some((l) => l.includes(`ref=${s.baseTip}`)), 'never at the stale local ref');
  noGitWrites(d);
  assert.equal(s.repo.git(['for-each-ref']), refs);
});

test('readOnly verifyReportCheck: the proof check gets base {ref, sha} = baseRefOid, never the stale local origin/<base>', async () => {
  const s = setup({ report: ciRow });
  s.repo.checkout('main');
  s.repo.write('docs/moved.md', '# moved\n');
  const moved = s.repo.commit('main moves on');
  s.repo.checkout('agent/feature');
  const { config } = await loadConfig(s.repo.dir);
  const gh = { repo: () => ({ slug: 'acme/widgets' }), apiText: () => JSON.stringify(['file', 'base64', b64(ymlWith())]) };
  const calls = [];
  const refs = s.repo.git(['for-each-ref']);
  const c = await verifyReportCheck({
    root: s.repo.dir, config, head: s.head, tree: treeFingerprint({ cwd: s.repo.dir }), o: { cwd: s.repo.dir }, pr: PR, gh, env: {}, proofs: [],
    ciProof: async (a) => { calls.push(a); return { state: 'pass', reason: 'ok', run: RUN }; }, readOnly: true, baseSha: moved,
  });
  assert.equal(c.ok, true, c.detail);
  assert.deepEqual(calls[0].base, { ref: 'main', sha: moved });
  assert.equal(s.repo.git(['for-each-ref']), refs);
});

test('dry run: the PR\'s baseRefOid is not in this repository -> proof-settings-unverified (no fetch to get it)', () => {
  const s = setup({ report: ciRow });
  s.fake.setScript([...ciEntries(s, [{ id: 101, number: 5 }]), contents(s.baseTip, ymlWith()), ...script(s)]);
  okGate(s);
  const missing = 'e'.repeat(40);
  s.fake.setScript([...ciEntries(s, [{ id: 101, number: 5 }]), contents(missing, ymlWith()), ...script(s, { baseRefOid: missing })]);
  const d = dry(s);
  assertExit(d.r, 1, `${d.r.stderr}${d.r.stdout}`);
  assert.match(d.r.json.blockers.find((b) => b.kind === 'proof-settings-unverified').detail, /is not in this repository/);
  assert.ok(!d.calls.some((l) => l.includes('contents/')), 'it did not even ask GitHub for a commit it cannot diff against');
  noGitWrites(d);
});

// ---- behind-ness, read-only ----------------------------------------------------------------------------------------------------

test('dry run: mergeStateStatus BEHIND, or a clean state whose compare shows the head lacks the base tip -> behind-base, and the branch is never updated', () => {
  const s = setup({});
  s.fake.setScript(script(s));
  assertExit(s.gate(), 0);
  for (const o of [{ merge: 'BEHIND' }, { merge: 'CLEAN', behindBy: 2 }]) {
    s.fake.setScript(script(s, o));
    const d = dry(s);
    assertExit(d.r, 1, JSON.stringify(o));
    assert.ok(kinds(d.r).includes('behind-base'), `${JSON.stringify(o)}: ${JSON.stringify(d.r.json.blockers)}`);
    assert.equal(d.r.json.wouldMerge, false);
    assert.deepEqual(d.writes, [], 'no update-branch call');
    assert.ok(!d.calls.some((l) => /update-branch/.test(l)));
  }
});

test('dry run: mergeStateStatus UNKNOWN, DIRTY or a compare error is behind-base-unverified (DIRTY also conflicts), never "not behind"', () => {
  const s = setup({});
  s.fake.setScript(script(s));
  assertExit(s.gate(), 0);
  for (const [label, o] of [
    ['UNKNOWN', { merge: 'UNKNOWN' }],
    ['DIRTY', { merge: 'DIRTY' }],
    ['compare error', { merge: 'CLEAN', before: [{ match: 'repos/acme/widgets/compare/', code: 1, stderr: 'gh: Server Error (HTTP 502)' }] }],
  ]) {
    s.fake.setScript(script(s, o));
    const d = dry(s);
    assertExit(d.r, 1, label);
    assert.ok(kinds(d.r).includes('behind-base-unverified'), `${label}: ${JSON.stringify(d.r.json.blockers)}`);
    assert.equal(kinds(d.r).includes('conflicts'), label === 'DIRTY', label);
    assert.deepEqual(d.writes, [], label);
  }
});

test('dry run collects every blocker: a failed live check AND a branch behind its base are both listed', () => {
  const s = setup({});
  s.fake.setScript(script(s));
  assertExit(s.gate(), 0);
  s.fake.setScript(script(s, { merge: 'BEHIND', labels: ['needs-human'] }));
  const d = dry(s);
  assertExit(d.r, 1);
  assert.ok(kinds(d.r).includes('live-check') && kinds(d.r).includes('behind-base'), JSON.stringify(d.r.json.blockers));
  assert.match(d.r.json.blockers.filter((b) => b.kind === 'live-check').map((b) => b.detail).join('\n'), /labels: blocking label/);
  assert.deepEqual(d.writes, []);
});

test('dry run with no final-gate.json: blocker gate, and the live checks are still collected', () => {
  const s = setup({});
  s.fake.setScript(script(s, { merge: 'BEHIND' }));
  const d = dry(s);
  assertExit(d.r, 1);
  assert.ok(kinds(d.r).includes('gate') && kinds(d.r).includes('behind-base'), JSON.stringify(d.r.json.blockers));
});

// ---- the owner step -------------------------------------------------------------------------------------------------------------

const chatYml = () => `${ymlFor()}hard_stops:\n  paths: ['src/**']\nowner_approval: chat\n`;
const hardStopYml = () => `${ymlFor()}hard_stops:\n  paths: ['src/**']\n`;

test('dry run, ownerMerge > 0 under owner_approval: chat -> ownerStep owner-runs with the filled merge command and NO request line', () => {
  const s = scenario({ yml: chatYml(), gh: { mergeStateStatus: 'CLEAN' } });
  s.fake.setScript(script(s));
  const g = s.gate();
  assertExit(g, 0, `${g.stderr}${g.stdout}`);
  assert.ok(g.json.ownerMerge > 0);
  const d = dry(s);
  assertExit(d.r, 0, `${d.r.stderr}${d.r.stdout}`);
  assert.equal(d.r.json.wouldMerge, true);
  assert.deepEqual(d.r.json.ownerStep, { kind: 'owner-runs', command: `node scripts/fake-merge.mjs ${PR} ${s.head}` });
  assert.equal('closing' in d.r.json.ownerStep, false, 'owner-runs has no closing lines');
  assert.ok(!JSON.stringify(d.r.json).includes('Ready to merge'), 'no request line');
  assert.deepEqual(d.writes, []);
});

test('dry run, clean PR with no owner item that is not a low-risk review -> ownerStep say-merge with the exact Head line', () => {
  const s = setup({});
  s.fake.setScript(script(s));
  assertExit(s.gate(), 0);
  const file = join(s.repo.dir, '.review', 'state.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), risk: 'high' }));
  const d = dry(s);
  assertExit(d.r, 0, `${d.r.stderr}${d.r.stdout}`);
  assert.deepEqual(d.r.json.ownerStep, { kind: 'say-merge', line: `Head ${s.head.slice(0, 12)} · items none · repo acme/widgets`, closing: `Head ${s.head.slice(0, 12)} · items none · repo acme/widgets\n${readyLine([PR])}` });
});

test('dry run, a resumed run record -> ownerStep owner-approval-flags (reported, not refused)', () => {
  const s = setup({});
  s.fake.setScript(script(s));
  assertExit(s.gate(), 0);
  const record = {
    v: 1, repo: 'acme/widgets', pr: PR, branch: 'agent/feature', baseRef: 'main', step: 'gate', outcome: null, next: '', detail: '', head: null,
    request: '', tasks: [], verify: null, round: 0, mergeSha: null, inFlight: null, heartbeat: null, agentLogLine: null, cliVersion: null, history: [],
    resumed: { at: '2026-10-12T08:00:00.000Z', host: 'pc-2', head: 'a'.repeat(40) },
  };
  let body = '';
  writeSummaryComment({ viewer: () => 'me', listComments: () => [], upsertComment: (num, m, b) => { body = b; return { id: 77, url: 'u', action: 'created' }; } }, PR, { record });
  s.fake.setScript(script(s, { gh: { comments: [{ id: 77, user: { login: 'me' }, body }] } }));
  const d = dry(s);
  assertExit(d.r, 0, `${d.r.stderr}${d.r.stdout}`);
  assert.equal(d.r.json.ownerStep.kind, 'owner-approval-flags');
  assert.equal('closing' in d.r.json.ownerStep, false, 'owner-approval-flags has no closing lines');
  assert.deepEqual(d.writes, []);
});

test('dry run, a run-resumed EVENT with an unmarked record (R9-B1) -> ownerStep owner-approval-flags, like a resumed record', () => {
  const s = setup({});
  s.fake.setScript(script(s));
  assertExit(s.gate(), 0);
  const record = {
    v: 1, repo: 'acme/widgets', pr: PR, branch: 'agent/feature', baseRef: 'main', step: 'gate', outcome: null, next: '', detail: '', head: null,
    request: '', tasks: [], verify: null, round: 0, mergeSha: null, inFlight: null, heartbeat: null, agentLogLine: null, cliVersion: null, history: [],
  };
  let body = '';
  writeSummaryComment({ viewer: () => 'me', listComments: () => [], upsertComment: (num, m, b) => { body = b; return { id: 77, url: 'u', action: 'created' }; } }, PR, { record });
  const event = { id: 78, user: { login: 'me' }, body: renderEvent('run-resumed', `pr${PR}-aaaaaaaaaaaa`, 'taken over', { at: '2026-10-12T08:00:00.000Z', host: 'pc-2', head: 'a'.repeat(40) }) };
  s.fake.setScript(script(s, { gh: { comments: [{ id: 77, user: { login: 'me' }, body }, event] } }));
  const d = dry(s);
  assertExit(d.r, 0, `${d.r.stderr}${d.r.stdout}`);
  assert.equal(d.r.json.ownerStep.kind, 'owner-approval-flags');
  assert.deepEqual(d.writes, []);
});

// ---- --owner-go ------------------------------------------------------------------------------------------------------------------

test('dry run --owner-go: the owner-go route preconditions are checked live, the Head line is reported, the owner record is not required', () => {
  const s = scenario({ report: null, state: null, gh: { mergeStateStatus: 'CLEAN' } });
  s.fake.setScript(script(s));
  const before = s.repo.git(['for-each-ref']);
  const d = dry(s, ['--owner-go']);
  assertExit(d.r, 0, `${d.r.stderr}${d.r.stdout}`);
  assert.deepEqual([d.r.json.wouldMerge, d.r.json.mode], [true, 'owner-go']);
  assert.deepEqual(d.r.json.ownerStep, { kind: 'say-merge', line: `Head ${s.head.slice(0, 12)} · items none · repo acme/widgets`, closing: `Head ${s.head.slice(0, 12)} · items none · repo acme/widgets\n${readyLine([PR])}` });
  assert.deepEqual(d.writes, []);
  assert.deepEqual(s.mergeCalls(), []);
  noGitWrites(d);
  assert.equal(s.repo.git(['for-each-ref']), before);

  // a blocking label and a failing required check are blockers on that route too
  s.fake.setScript(script(s, { labels: ['needs-human'], gh: { ci: [{ name: 'ci', state: 'FAILURE', bucket: 'fail' }] } }));
  const bad = dry(s, ['--owner-go']);
  assertExit(bad.r, 1);
  assert.match(bad.r.json.blockers.map((b) => b.detail).join('\n'), /labels: blocking label[\s\S]*ci: /);
});

test('dry run --owner-go: a baseRefOid that is not a full sha is its own blocker (the base re-read cannot be skipped), besides scan-range', () => {
  const s = scenario({ report: null, state: null, gh: { mergeStateStatus: 'CLEAN' } });
  s.fake.setScript(script(s, { baseRefOid: 'nothex' }));
  const d = dry(s, ['--owner-go']);
  assertExit(d.r, 1);
  assert.equal(d.r.json.wouldMerge, false);
  assert.match(d.r.json.blockers.map((b) => b.detail).join('\n'), /did not name the PR's base commit as a full 40-character sha \(baseRefOid is null\)/);
  assert.deepEqual(d.writes, []);
});

test('dry run --owner-go, chat mode, a protected diff -> say-merge with the LIVE items digest and the Areas line; nothing is written', async () => {
  const s = scenario({ yml: chatYml(), report: null, state: null, gh: { mergeStateStatus: 'CLEAN' } });
  s.fake.setScript(script(s));
  const before = s.repo.git(['for-each-ref']);
  const d = dry(s, ['--owner-go']);
  assertExit(d.r, 0, `${d.r.stderr}${d.r.stdout}`);
  assert.equal(d.r.json.wouldMerge, true, JSON.stringify(d.r.json.blockers));
  const { ownerStep } = d.r.json;
  assert.equal(ownerStep.kind, 'say-merge');
  assert.match(ownerStep.line, new RegExp(`^Head ${s.head.slice(0, 12)} · items [0-9a-f]{12} · repo acme/widgets$`));
  assert.doesNotMatch(ownerStep.line, /items none/);
  assert.equal(ownerStep.areaIds.length, 1);
  assert.equal(ownerStep.areas, `Areas ${ownerStep.areaIds.join(' ')}`);
  assert.equal(ownerStep.closing, [ownerStep.areas, ownerStep.line, readyLine([PR])].join('\n'), 'closing = the Areas line, the Head line, the 🔀 line, nothing else');
  assert.deepEqual(d.writes, []);
  assert.deepEqual(s.mergeCalls(), []);
  noGitWrites(d);
  assert.equal(s.repo.git(['for-each-ref']), before);
});

test('dry run --owner-go, label mode, a blocking hard-stop -> blocker owner-items and ownerStep owner-runs', () => {
  const s = scenario({ yml: hardStopYml(), report: null, state: null, gh: { mergeStateStatus: 'CLEAN' } });
  s.fake.setScript(script(s));
  const d = dry(s, ['--owner-go']);
  assertExit(d.r, 1);
  assert.match(d.r.json.blockers.map((b) => b.detail).join('\n'), /owner-items:/);
  assert.equal(d.r.json.ownerStep.kind, 'owner-runs');
});

// ---- usage and availability --------------------------------------------------------------------------------------------------

test('--dry-run with --owner-approved-head / --owner-approved-items is a usage error (exit 2); nothing is called', () => {
  const s = setup({});
  s.fake.setScript(script(s));
  for (const extra of [['--owner-approved-head', s.head], ['--owner-approved-items', 'none']]) {
    const d = dry(s, extra);
    assertExit(d.r, 2, `${d.r.stderr}${d.r.stdout}`);
    assert.match(`${d.r.stderr}${d.r.stdout}`, /--dry-run takes no --owner-approved-head/);
    assert.deepEqual(d.calls.filter((l) => /^pr (view|merge)/.test(l)), []);
  }
});

test('dry run, GitHub unavailable -> exit 3', () => {
  const s = setup({});
  s.fake.setScript(script(s));
  assertExit(s.gate(), 0);
  s.fake.setScript([{ match: '^pr view', code: 1, stderr: 'gh: Server Error (HTTP 502)' }, ...script(s)]);
  const d = dry(s);
  assertExit(d.r, 3, `${d.r.stderr}${d.r.stdout}`);
});

// ---- --owner-go, behind its base (merge.behind_base: disjoint in the BASE commit's config) -----------------------------------------------

const disjointYml = () => ymlFor().replace('  wait_minutes: 1\n', '  wait_minutes: 1\n  behind_base: disjoint\n');
// main moves by one commit that touches `file`; back on the PR branch. -> the new main tip.
function mainMoves(s, file) {
  s.repo.git(['checkout', '-q', 'main']);
  s.repo.write(file, 'x\n');
  const tip = s.repo.commit('main moves');
  s.repo.git(['checkout', '-q', 'agent/feature']);
  return tip;
}
// GitHub's PR baseRefOid stays at the fork point (it does not follow main); only the compare API (behind_by, base tip) shows the PR is behind.
const behindDry = (s, tip, o = {}) => {
  s.fake.setScript(script(s, { baseRefOid: s.baseTip, behindBy: 1, ...o, gh: { compareBase: tip, ...o.gh } }));
  return dry(s, ['--owner-go']);
};

test('dry run --owner-go, behind its base but disjoint: wouldMerge, `behind` set, behindNote above the request; nothing is written', () => {
  const s = scenario({ yml: disjointYml(), report: null, state: null });
  const tip = mainMoves(s, 'other.txt');
  const before = s.repo.git(['for-each-ref']);
  const d = behindDry(s, tip);
  assertExit(d.r, 0, `${d.r.stderr}${d.r.stdout}`);
  assert.equal(d.r.json.wouldMerge, true, JSON.stringify(d.r.json.blockers));
  assert.deepEqual(d.r.json.behind, { behindBy: 1, mergeBase: s.baseTip, baseRefOid: s.baseTip, baseTip: tip, mainFiles: 1, rule: 'disjoint' });
  assert.equal('behindRefusal' in d.r.json.ownerStep, false, 'an accepted PR carries no refusal note');
  assert.equal(d.r.json.ownerStep.kind, 'say-merge');
  assert.equal(d.r.json.ownerStep.behindNote, "behind main by 1 commit(s); main's 1 new file(s) touch none of this PR's files");
  assert.doesNotMatch(d.r.json.ownerStep.closing, /behind main/, 'the behind note is prose above the block, not part of it');
  assert.deepEqual(d.writes, []);
  assert.deepEqual(s.mergeCalls(), []);
  noGitWrites(d);
  assert.equal(s.repo.git(['for-each-ref']), before);
});

test('dry run --owner-go, behind its base: the behindNote names the branch origin/HEAD names, not pipeline.yml\'s default_branch (R1-F4)', () => {
  const s = scenario({ yml: disjointYml(), report: null, state: null });
  const tip = mainMoves(s, 'other.txt');
  s.repo.git(['update-ref', 'refs/remotes/origin/develop', tip]);
  s.repo.git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop']); // pipeline.yml still says main
  // GitHub's default is develop too: a local default that is not GitHub's is refused (#430, #448), so the fixture must agree with it.
  const repoView = { match: '^repo view', stdoutJson: { nameWithOwner: 'acme/widgets', defaultBranchRef: { name: 'develop' }, url: 'https://github.com/acme/widgets' } };
  s.fake.setScript(script(s, { before: [repoView], baseRefOid: s.baseTip, baseRefName: 'develop', behindBy: 1, gh: { compareBase: tip, base: 'develop' } }));
  const d = dry(s, ['--owner-go']);
  assertExit(d.r, 0, `${d.r.stderr}${d.r.stdout}`);
  assert.equal(d.r.json.wouldMerge, true, JSON.stringify(d.r.json.blockers));
  assert.equal(d.r.json.ownerStep.behindNote, "behind develop by 1 commit(s); develop's 1 new file(s) touch none of this PR's files");
});

test('dry run --owner-go, up to date: behind is null and there is no behindNote', () => {
  const s = scenario({ yml: disjointYml(), report: null, state: null, gh: { mergeStateStatus: 'CLEAN' } });
  s.fake.setScript(script(s));
  const d = dry(s, ['--owner-go']);
  assertExit(d.r, 0, `${d.r.stderr}${d.r.stdout}`);
  assert.equal(d.r.json.behind, null);
  assert.equal('behindNote' in d.r.json.ownerStep, false);
  assert.equal('behindRefusal' in d.r.json.ownerStep, false, 'an up-to-date PR carries no reason');
});

test('dry run --owner-go, behind: main\'s tip is not a local object -> behind-base naming the fetch (a dry run fetches nothing)', () => {
  const s = scenario({ yml: disjointYml(), report: null, state: null });
  mainMoves(s, 'other.txt');
  const d = behindDry(s, 'e'.repeat(40));
  assertExit(d.r, 1);
  assert.equal(d.r.json.wouldMerge, false);
  const hit = d.r.json.blockers.find((b) => b.kind === 'behind-base');
  assert.ok(hit, JSON.stringify(d.r.json.blockers));
  assert.match(hit.detail, /main's tip eeeeeeee is not in this repository: run `git fetch origin main`/);
});

test('dry run --owner-go, behind, but main changed a PR file or the base has not opted in: behind-base as before', () => {
  const touching = scenario({ yml: disjointYml(), report: null, state: null });
  const a = mainMoves(touching, 'src/app.js');
  const d1 = behindDry(touching, a);
  assertExit(d1.r, 1);
  assert.match(d1.r.json.blockers.map((b) => `${b.kind}: ${b.detail}`).join('\n'), /behind-base[\s\S]*changed 1 file\(s\) this PR also touches \(src\/app\.js\)/);
  assert.equal(d1.r.json.behind, null);

  const strict = scenario({ yml: ymlFor(), report: null, state: null });
  const b = mainMoves(strict, 'other.txt');
  const d2 = behindDry(strict, b);
  assertExit(d2.r, 1);
  assert.match(d2.r.json.blockers.map((x) => x.detail).join('\n'), /merge\.behind_base is "update"/);
  assert.equal(d2.r.json.behind, null);
});

test('dry run --owner-go, behind: mergeStateStatus BEHIND stays behind-base even with disjoint; DIRTY is conflicts + behind-base-unverified', () => {
  const s = scenario({ yml: disjointYml(), report: null, state: null });
  const tip = mainMoves(s, 'other.txt');
  const behind = behindDry(s, tip, { merge: 'BEHIND', gh: { mergeStateStatus: 'BEHIND' } });
  assertExit(behind.r, 1);
  assert.ok(behind.r.json.blockers.some((b) => b.kind === 'behind-base'), JSON.stringify(behind.r.json.blockers));
  const dirty = behindDry(s, tip, { merge: 'DIRTY', gh: { mergeStateStatus: 'DIRTY' } });
  assertExit(dirty.r, 1);
  const kinds = dirty.r.json.blockers.map((b) => b.kind);
  assert.ok(kinds.includes('conflicts') && kinds.includes('behind-base-unverified'), kinds.join());
});

// ---- #625: say why, and judge the tip that was checked ----------------------------------------------------------------------------------------
// Each case asserts the exact behind-base entry and the ownerStep note: the reason of the check, never a bare "update the branch".

const COMPARE = 'repos/acme/widgets/compare/';
const cmpReply = (base, behindBy = 1) => ({ status: behindBy > 0 ? 'diverged' : 'ahead', behind_by: behindBy, ahead_by: 1, base });
const tail = '; update the branch (P update-branch), re-verify and run final-gate again';
const lacks = (tip) => `the PR head lacks 1 commit(s) of main (compare API; main's tip is ${tip.slice(0, 8)})`;
const behindEntry = (r) => r.json.blockers.filter((b) => b.kind === 'behind-base');

test('dry run --owner-go, behind and refused (main changed a PR file): the behind-base entry and ownerStep.behindRefusal carry the overlap reason', () => {
  const s = scenario({ yml: disjointYml(), report: null, state: null });
  const tip = mainMoves(s, 'src/app.js');
  const d = behindDry(s, tip);
  assertExit(d.r, 1);
  const why = 'not accepted as behind-but-fresh-enough: main changed 1 file(s) this PR also touches (src/app.js)';
  assert.deepEqual(behindEntry(d.r), [{ kind: 'behind-base', detail: `${lacks(tip)}; ${why}${tail}` }]);
  assert.equal(d.r.json.ownerStep.behindRefusal, why);
  assert.equal('behindNote' in d.r.json.ownerStep, false);
  assert.doesNotMatch(d.r.json.ownerStep.closing, /behind|accepted/, 'the note is prose above the block, never part of it');
});

test('dry run --owner-go, behind in merge.behind_base: update mode: the reason says the rule was not evaluated (not a bare "update the branch")', () => {
  const s = scenario({ yml: ymlFor(), report: null, state: null });
  const tip = mainMoves(s, 'other.txt');
  const d = behindDry(s, tip);
  assertExit(d.r, 1);
  const why = 'not evaluated: merge.behind_base is "update" in the base commit\'s .claude/pipeline.yml (set it to "disjoint" there to allow this)';
  assert.deepEqual(behindEntry(d.r), [{ kind: 'behind-base', detail: `${lacks(tip)}; ${why}${tail}` }]);
  assert.equal(d.r.json.ownerStep.behindRefusal, why);
});

test('dry run --owner-go, GitHub says BEHIND (early return): the blocker still carries the reason', () => {
  const s = scenario({ yml: disjointYml(), report: null, state: null });
  const tip = mainMoves(s, 'other.txt');
  const d = behindDry(s, tip, { merge: 'BEHIND', gh: { mergeStateStatus: 'BEHIND' } });
  assertExit(d.r, 1);
  const why = 'not accepted as behind-but-fresh-enough: GitHub\'s mergeStateStatus is "BEHIND", not one of CLEAN|HAS_HOOKS|UNSTABLE|BLOCKED';
  assert.deepEqual(behindEntry(d.r), [{ kind: 'behind-base', detail: `GitHub reports the PR is BEHIND its base (mergeStateStatus BEHIND); ${why}${tail}` }]);
  assert.equal(d.r.json.ownerStep.behindRefusal, why);
});

test('dry run --owner-go, behind with a merge hold ahead: the "do NOT update the branch" rewrite keeps the reason', () => {
  const s = scenario({ yml: holdYml().replace('  hold_command', '  behind_base: disjoint\n  hold_command'), baseFiles: holdFiles, report: null, state: null });
  const tip = mainMoves(s, 'src/app.js');
  s.fake.setScript(script(s, { baseRefOid: s.baseTip, behindBy: 1, gh: { compareBase: tip } }));
  const d = dry(s, ['--owner-go'], { FAKE_HOLD_CHECK_SEQ: seq(answer(PR, [blocker(1400)])) });
  assertExit(d.r, 1);
  const why = 'not accepted as behind-but-fresh-enough: main changed 1 file(s) this PR also touches (src/app.js)';
  assert.deepEqual(behindEntry(d.r), [{ kind: 'behind-base', detail: `the PR is behind its base, but do NOT update the branch while another PR's merge hold is ahead (see the merge-hold blocker); ${why}` }]);
  assert.equal(d.r.json.ownerStep.behindRefusal, why);
  assert.ok(kinds(d.r).includes('merge-hold'));
});

test('dry run --owner-go, behind with a hold ahead and a stale GitHub base (the branch merged main in): no "update the branch" advice anywhere, the reason stays', () => {
  const s = scenario({ yml: holdYml().replace('  hold_command', '  behind_base: disjoint\n  hold_command'), baseFiles: holdFiles, report: null, state: null });
  s.repo.git(['checkout', '-q', 'main']);
  s.repo.write('m.txt', 'm\n');
  const m = s.repo.commit('main m');
  s.repo.write('t.txt', 't\n');
  const tip = s.repo.commit('main t');
  s.repo.git(['checkout', '-q', 'agent/feature']);
  s.repo.git(['merge', '-q', '--no-ff', '-m', 'merge main m', m]);
  s.head = s.repo.git(['rev-parse', 'HEAD']).trim();
  s.prFiles = s.repo.git(['diff', '-M', '--name-status', s.baseTip, s.head]).trim().split('\n').filter(Boolean).map((line) => {
    const [status, a, b] = line.split('\t');
    return b === undefined ? { filename: a, status } : { filename: b, previous_filename: a, status };
  });
  s.fake.setScript(script(s, { baseRefOid: s.baseTip, behindBy: 1, gh: { compareBase: tip } }));
  const d = dry(s, ['--owner-go'], { FAKE_HOLD_CHECK_SEQ: seq(answer(PR, [blocker(1400)])) });
  assertExit(d.r, 1);
  assert.ok(kinds(d.r).includes('merge-hold') && kinds(d.r).includes('behind-base'), JSON.stringify(d.r.json.blockers));
  const out = JSON.stringify(d.r.json).replace(/do NOT update the branch/g, '');
  assert.doesNotMatch(out, /update the branch|P update-branch/i);
  assert.match(d.r.json.ownerStep.behindRefusal, /predates the branch's own merge of main$/);
});

test('dry run --owner-go, main moved after the check: A refused then B -> the B entry says B was not evaluated and never carries A\'s reason', () => {
  const s = scenario({ yml: disjointYml(), report: null, state: null });
  const a = mainMoves(s, 'src/app.js');
  const b = 'b'.repeat(40);
  s.fake.setScript(script(s, { baseRefOid: s.baseTip, behindBy: 1, before: [{ match: COMPARE, stdoutJsonSeq: [cmpReply(a), cmpReply(b)] }] }));
  const d = dry(s, ['--owner-go']);
  assertExit(d.r, 1);
  const moved = `main's tip changed from ${a.slice(0, 8)} to bbbbbbbb after the check: bbbbbbbb was not evaluated`;
  assert.deepEqual(behindEntry(d.r), [{ kind: 'behind-base', detail: `${moved}${tail}` }]);
  assert.equal(d.r.json.ownerStep.behindRefusal, moved);
  assert.doesNotMatch(JSON.stringify(d.r.json.ownerStep), /src\/app\.js|also touches/, 'no A reason attributed to B');
});

test('dry run --owner-go, main moved after the check: A accepted then B -> blocker, and NO behindNote (an old acceptance is never shown for a new tip)', () => {
  const s = scenario({ yml: disjointYml(), report: null, state: null });
  const a = mainMoves(s, 'other.txt');
  const b = 'b'.repeat(40);
  s.fake.setScript(script(s, { baseRefOid: s.baseTip, behindBy: 1, before: [{ match: COMPARE, stdoutJsonSeq: [cmpReply(a), cmpReply(b)] }] }));
  const d = dry(s, ['--owner-go']);
  assertExit(d.r, 1);
  assert.equal(d.r.json.wouldMerge, false);
  assert.equal(behindEntry(d.r).length, 1, JSON.stringify(d.r.json.blockers));
  assert.match(behindEntry(d.r)[0].detail, /^main's tip changed from \w{8} to bbbbbbbb after the check: bbbbbbbb was not evaluated/);
  assert.equal('behindNote' in d.r.json.ownerStep, false);
  assert.equal(d.r.json.behind, null);
});

test('dry run --owner-go: the live compare failing leaves nothing evaluated -> behind-base-unverified, never an empty list (F4)', () => {
  const s = scenario({ yml: disjointYml(), report: null, state: null });
  const a = mainMoves(s, 'other.txt');
  s.fake.setScript(script(s, { baseRefOid: s.baseTip, behindBy: 1, before: [{ match: COMPARE, stdoutJsonSeq: [{}, cmpReply(a)] }] }));
  const d = dry(s, ['--owner-go']);
  assertExit(d.r, 1);
  assert.ok(kinds(d.r).includes('behind-base-unverified'), JSON.stringify(d.r.json.blockers));
  assert.match(d.r.json.blockers.find((x) => x.kind === 'live-check').detail, /could not compare the head with its base/);
});

// ---- queue mode (GitHub merge queue): no catch-up, no merge hold; a PR already queued or merged is reported -------------------------------

const QUEUE_NOTE = 'GitHub\'s merge queue tests it on top of main and everything ahead of it, then merges it — one "merge" is enough.';
const queueReply = (s, pr) => ({ match: 'QueueState', stdoutJson: { data: { repository: { pullRequest: { id: 'PR_node12', headRefOid: s.head, isMergeQueueEnabled: true, ...pr } } } } });
const queued = (s, position = 3) => queueReply(s, { state: 'OPEN', mergeCommit: null, mergeQueueEntry: { id: 'MQE_1', state: 'QUEUED', position, enqueuedAt: '2026-11-09T01:00:00Z', headCommit: null } });
const mergedState = (s) => queueReply(s, { state: 'MERGED', mergeCommit: { oid: 'c'.repeat(40) }, mergeQueueEntry: null });

// The base declares the commit that taught the merge script the queue (.claude/merge-queue-aware = QUEUE_AWARE_SHA): CURRENT = the PR head contains it, PREDATES = it does not.
const CURRENT = { queueAware: QUEUE_AWARE_SHA };
const PREDATES = { queueAware: QUEUE_AWARE_SHA, queueAwareIn: false };

test('dry run --owner-go, queue ON, branch BEHIND: queue:true, no behind-base blocker, ownerStep.queueNote (exact), no behindNote; nothing is written', () => {
  const s = scenario({ report: null, state: null });
  const tip = mainMoves(s, 'other.txt');
  s.fake.setScript(script(s, { baseRefOid: tip, behindBy: 1, merge: 'BEHIND', gh: { compareBase: tip, mergeStateStatus: 'BEHIND', queue: true, ...CURRENT } }));
  const d = dry(s, ['--owner-go']);
  assertExit(d.r, 0, `${d.r.stderr}${d.r.stdout}`);
  assert.equal(d.r.json.wouldMerge, true, JSON.stringify(d.r.json.blockers));
  assert.equal(d.r.json.queue, true);
  assert.equal(d.r.json.behind, null);
  assert.equal(d.r.json.ownerStep.kind, 'say-merge');
  assert.equal(d.r.json.ownerStep.line, `Head ${s.head.slice(0, 12)} · items none · repo acme/widgets`);
  assert.equal(d.r.json.ownerStep.queueNote, QUEUE_NOTE);
  assert.equal(d.r.json.ownerStep.closing, `${d.r.json.ownerStep.line}\n${readyLine([PR])}`, 'the queue note is prose above the block, not part of it');
  assert.equal('behindNote' in d.r.json.ownerStep, false);
  assert.deepEqual(d.writes, []);
  assert.deepEqual(s.mergeCalls(), []);
  noGitWrites(d);
});

test('dry run (gate mode), queue ON and behind (compare shows lacking commits): no behind-base blocker, queueNote set, the base is compared only for the marker commit', () => {
  const s = setup({});
  s.fake.setScript(script(s));
  assertExit(s.gate(), 0);
  const file = join(s.repo.dir, '.review', 'state.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), risk: 'high' }));
  s.fake.setScript(script(s, { behindBy: 2, gh: { queue: true, ...CURRENT } }));
  const d = dry(s);
  assertExit(d.r, 0, `${d.r.stderr}${d.r.stdout}`);
  assert.equal(d.r.json.queue, true);
  assert.deepEqual(d.r.json.blockers, []);
  assert.equal(d.r.json.ownerStep.queueNote, QUEUE_NOTE);
  // (no behind-base verdict: the queue builds on the current base. The one compare read is the marker commit against the head, which the queue-branch-predates-switch check needs for a custom merge command.)
  assert.equal(d.calls.filter((l) => /compare\//.test(l)).length, 1, 'the marker commit is compared with the head once, nothing else');
});

test('dry run --owner-go, queue ON, custom merge command, branch lacks the commit the base declares in .claude/merge-queue-aware: a queue-branch-predates-switch blocker (no merge is asked for); nothing is written', () => {
  const s = scenario({ report: null, state: null });
  s.fake.setScript(script(s, { behindBy: 2, gh: { queue: true, ...PREDATES } }));
  const d = dry(s, ['--owner-go']);
  assertExit(d.r, 1, `${d.r.stderr}${d.r.stdout}`);
  assert.equal(d.r.json.wouldMerge, false);
  assert.deepEqual(kinds(d.r), ['queue-branch-predates-switch']);
  assert.match(d.r.json.blockers[0].detail, /does not contain 555555555555, the commit that taught the merge script about the merge queue.*P update-branch --pr 12/s);
  assert.deepEqual(d.writes, []);
  assert.deepEqual(s.mergeCalls(), []);
  noGitWrites(d);
});

test('dry run (gate mode), queue ON, custom merge command, the base declares no .claude/merge-queue-aware: the same blocker (fail closed)', () => {
  const s = setup({});
  s.fake.setScript(script(s));
  assertExit(s.gate(), 0);
  s.fake.setScript(script(s, { behindBy: 2, gh: { queue: true } }));
  const d = dry(s);
  assertExit(d.r, 1, `${d.r.stderr}${d.r.stdout}`);
  assert.deepEqual(kinds(d.r), ['queue-branch-predates-switch']);
  assert.match(d.r.json.blockers[0].detail, /cannot be shown to contain the commit that taught the merge script about the merge queue.*merge-queue-aware is missing/s);
});

test('dry run, queue ON, custom merge command: the blocker carries branchState (predates | unknown) and queueAwareSha; a failed marker read (a GitHub blip) is a queue-unreadable blocker, never queue-branch-predates-switch', () => {
  for (const [why, gh, kind, state] of [
    ['the branch predates', { queue: true, ...PREDATES }, 'queue-branch-predates-switch', 'predates'],
    ['no marker on the base', { queue: true }, 'queue-branch-predates-switch', 'unknown'],
  ]) {
    const s = scenario({ report: null, state: null });
    s.fake.setScript(script(s, { behindBy: 2, gh }));
    const d = dry(s, ['--owner-go']);
    assertExit(d.r, 1, `${d.r.stderr}${d.r.stdout}`);
    assert.deepEqual(kinds(d.r), [kind], why);
    assert.equal(d.r.json.blockers[0].branchState, state, why);
    assert.equal(d.r.json.blockers[0].queueAwareSha, state === 'predates' ? QUEUE_AWARE_SHA : null, why);
  }
  for (const [why, gh] of [['the marker read answers 502', { queue: true, queueAwareFile: 'error' }], ['the ancestry compare answers 502', { queue: true, ...CURRENT, queueAwareIn: 'error' }]]) {
    const s = scenario({ report: null, state: null });
    s.fake.setScript(script(s, { behindBy: 2, gh }));
    const d = dry(s, ['--owner-go']);
    assertExit(d.r, 1, `${d.r.stderr}${d.r.stdout}`);
    assert.equal(d.r.json.wouldMerge, false, why);
    assert.deepEqual(kinds(d.r), ['queue-unreadable'], why);
    assert.match(d.r.json.blockers[0].detail, /try again in a minute/, why);
    assert.doesNotMatch(d.r.json.blockers[0].detail, /update-branch/, why);
    assert.deepEqual(d.writes, [], why);
  }
});

test('dry run --owner-go, queue ON, DEFAULT merge command: never checked, so an old branch is no blocker (gh enqueues; no branch code runs)', () => {
  const s = scenario({ report: null, state: null, yml: ymlFor().replace(/ {2}command: .*\n/, '') });
  s.fake.setScript(script(s, { behindBy: 2, gh: { queue: true, ...PREDATES } }));
  const d = dry(s, ['--owner-go']);
  assertExit(d.r, 0, `${d.r.stderr}${d.r.stdout}`);
  assert.equal(d.r.json.wouldMerge, true);
  assert.ok(!d.calls.some((l) => /compare\//.test(l)));
});

test('dry run, queue ON: conflicts (mergeStateStatus DIRTY) still block, and nothing about behind-ness is reported', () => {
  const s = scenario({ report: null, state: null });
  s.fake.setScript(script(s, { merge: 'DIRTY', gh: { mergeStateStatus: 'DIRTY', queue: true } }));
  const d = dry(s, ['--owner-go']);
  assertExit(d.r, 1);
  assert.deepEqual(kinds(d.r).filter((k) => /conflicts|behind/.test(k)), ['conflicts']);
  assert.equal(d.r.json.queue, true);
});

test('dry run, queue ON: a PR already in the queue is a queueState blocker naming the position; a merged PR is "already merged"', () => {
  const s = scenario({ report: null, state: null });
  s.fake.setScript([queued(s, 3), ...script(s, { gh: { queue: true } })]);
  const q = dry(s, ['--owner-go']);
  assertExit(q.r, 1);
  const hit = q.r.json.blockers.filter((b) => b.kind === 'queueState');
  assert.equal(hit.length, 1);
  assert.match(hit[0].detail, /already queued at position 3/);
  assert.equal(q.r.json.wouldMerge, false);
  assert.deepEqual(q.writes, []);

  s.fake.setScript([mergedState(s), ...script(s, { gh: { queue: true } })]);
  const m = dry(s, ['--owner-go']);
  assertExit(m.r, 1);
  assert.match(m.r.json.blockers.find((b) => b.kind === 'queueState')?.detail ?? '', /already merged/);
});

// #1148 R1-B5: a head that failed the same way twice is refused by the real run whatever the owner says, so the dry run must not ask for a merge.
test('dry run --owner-go, queue ON, head removed twice with the same failure signature: a queue-removed blocker, wouldMerge false; nothing is written', () => {
  const s = scenario({ report: null, state: null });
  s.fake.setScript(script(s, { gh: { queue: true } }));
  beginAttempt(s.repo.dir, PR, s.head, { items: 'none', areas: [], rulings: null }, { repo: 'acme/widgets', repoId: 1 });
  noteRemoval(s.repo.dir, PR, { reason: 'failed_checks', beforeCommit: 'b'.repeat(40), at: '2026-11-09T08:00:00Z', signature: 'ci :: unit' });
  noteRemoval(s.repo.dir, PR, { reason: 'failed_checks', beforeCommit: 'e'.repeat(40), at: '2026-11-09T09:00:00Z', signature: 'ci :: unit' });
  endRecord(s.repo.dir, PR, 'removed');
  const d = dry(s, ['--owner-go']);
  assertExit(d.r, 1);
  assert.match(d.r.json.blockers.find((b) => b.kind === 'queue-removed')?.detail ?? '', /failed the same way twice[\s\S]*not a flake/);
  assert.equal(d.r.json.wouldMerge, false);
  assert.deepEqual(d.writes, []);

  // R2-B3: the same two removals on a record that is still LIVE (a restart between noting the second removal and ending the record), no queue entry.
  const live = scenario({ report: null, state: null });
  live.fake.setScript(script(live, { gh: { queue: true } }));
  beginAttempt(live.repo.dir, PR, live.head, { items: 'none', areas: [], rulings: null }, { repo: 'acme/widgets', repoId: 1 });
  noteRemoval(live.repo.dir, PR, { reason: 'failed_checks', beforeCommit: 'b'.repeat(40), at: '2026-11-09T08:00:00Z', signature: 'ci :: unit' });
  noteRemoval(live.repo.dir, PR, { reason: 'failed_checks', beforeCommit: 'e'.repeat(40), at: '2026-11-09T09:00:00Z', signature: 'ci :: unit' });
  const l = dry(live, ['--owner-go']);
  assertExit(l.r, 1);
  assert.ok(l.r.json.blockers.some((b) => b.kind === 'queue-removed'), 'a live record with the same failure twice blocks the dry run too');
  assert.equal(l.r.json.wouldMerge, false);
});

test('dry run, queue state UNREADABLE: fails closed with a queue-unreadable blocker (never an all-clear), no `queue` field', () => {
  const s = scenario({ report: null, state: null });
  s.fake.setScript(script(s, { gh: { queue: 'error' } }));
  const d = dry(s, ['--owner-go']);
  assertExit(d.r, 1, `${d.r.stderr}${d.r.stdout}`);
  assert.equal(d.r.json.wouldMerge, false);
  assert.ok(kinds(d.r).includes('queue-unreadable'), kinds(d.r).join());
  assert.equal('queue' in d.r.json, false);
});

test('dry run, queue OFF: no `queue` field and no queueNote (today\'s output)', () => {
  const s = scenario({ report: null, state: null });
  s.fake.setScript(script(s));
  const d = dry(s, ['--owner-go']);
  assertExit(d.r, 0, `${d.r.stderr}${d.r.stdout}`);
  assert.equal('queue' in d.r.json, false);
  assert.equal('queueNote' in d.r.json.ownerStep, false);
});

test('dry run --owner-go with merge.hold_* keys: queue OFF reports a hold ahead; queue ON runs no hold check, lists no merge-hold blocker or `holds`', () => {
  const ahead = { FAKE_HOLD_CHECK_SEQ: seq(answer(PR, [blocker(1400)])) };
  const off = scenario({ yml: holdYml(), baseFiles: holdFiles, report: null, state: null });
  off.fake.setScript(script(off));
  const o = dry(off, ['--owner-go'], ahead);
  assert.ok(kinds(o.r).includes('merge-hold'), kinds(o.r).join());
  assert.ok('holds' in o.r.json);

  const on = scenario({ yml: holdYml(), baseFiles: holdFiles, report: null, state: null });
  on.fake.setScript(script(on, { gh: { queue: true, ...CURRENT } }));
  const d = dry(on, ['--owner-go'], ahead);
  assertExit(d.r, 0, `${d.r.stderr}${d.r.stdout}`);
  assert.equal(d.r.json.queue, true);
  assert.ok(!kinds(d.r).includes('merge-hold'));
  assert.equal('holds' in d.r.json, false);
  assert.equal('holdEligible' in d.r.json.ownerStep, false);
  assert.deepEqual(holdCalls(on), [], 'the hold provider was never asked');
});

test('dry run, cp-like config (owner_approval chat, every path a P-path hit, P-path ignored for risk) with a recorded LOW risk: ends at the owner step, never the low-risk path', () => {
  const yml = `${ymlFor()}hard_stops:\n  paths: ['src/**']\nowner_approval: chat\nrisk:\n  ignore_hard_stop_rules: [P-path]\n`;
  const s = scenario({ yml, gh: { mergeStateStatus: 'CLEAN' } });
  s.fake.setScript(script(s));
  const g = s.gate();
  assertExit(g, 0, `${g.stderr}${g.stdout}`);
  assert.ok(g.json.ownerMerge > 0, 'the P-path hit is still an owner-merge item');
  const statePath = join(s.repo.dir, '.review', 'state.json');
  if (existsSync(statePath)) writeFileSync(statePath, JSON.stringify({ ...JSON.parse(readFileSync(statePath, 'utf8')), risk: 'low' }));
  const d = dry(s);
  assertExit(d.r, 0, `${d.r.stderr}${d.r.stdout}`);
  assert.equal(d.r.json.ownerStep?.kind, 'owner-runs');
  assert.notEqual(d.r.json.ownerStep, null, 'a low recorded risk must not skip the owner step');
});

test('dry run, a low-risk review that holds a cap-low deferral (review.cap_low_accepts) is NEVER the low-risk path: it ends at say-merge (owner decision 2026-11-19)', () => {
  const s = setup({});
  s.fake.setScript(script(s));
  assertExit(s.gate(), 0);
  const file = join(s.repo.dir, '.review', 'state.json');
  const state = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(state.risk, 'low', 'the control: without the deferral this review is the low-risk path');
  const last = state.rounds.at(-1);
  last.items = [...(last.items ?? []), {
    id: 'R9-S1', round: last.n, bucket: 'SUGGESTION', category: 'maintainability', title: 'Rename helper', file: 'src/a.js', line: 3, fingerprint: 'fp-cap', implemented: false,
    followupIssue: 'https://github.com/acme/widgets/issues/9',
    final: { decision: 'FOLLOW-UP', by: 'judge', needsHuman: false, reason: 'later', postMax: { from: 'ACCEPT', by: 'judge', ordinal: 1, max: 1, rule: 'cap-low', at: '2026-11-19T00:00:00.000Z' } },
  }];
  writeFileSync(file, JSON.stringify(state));
  // R1-B1. Failure caught: the deferral kept only the PREVIEW off the low-risk path while a plain `merge --pr N` (final gate, no approval flags) still merged the PR unattended: the gated route refuses it, and so does its dry run.
  const plain = s.merge();
  assert.equal(plain.json.error, 'cap-low-owner-go-only', `${plain.stderr}${plain.stdout}`);
  assert.match(plain.json.reasons[0], /--dry-run --owner-go/);
  assert.deepEqual(s.mergeCalls(), [], 'the merge command never ran');
  const gated = dry(s);
  assert.ok(kinds(gated.r).includes('cap-low-owner-go-only'), JSON.stringify(gated.r.json.blockers));
  assert.equal(gated.r.json.ownerStep, null, 'no owner step on the gated route');
  // the owner-go route carries the Rulings row for the deferral and ends at say-merge
  const d = dry(s, ['--owner-go']);
  assert.notEqual(d.r.json.ownerStep, null, `${d.r.stderr}${d.r.stdout}`);
  assert.equal(d.r.json.ownerStep.kind, 'say-merge');
  assert.equal(d.r.json.ownerStep.rulingCount, 1);
});
