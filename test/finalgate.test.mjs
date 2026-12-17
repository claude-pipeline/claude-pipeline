// Unit tests for the pure parts of the final gate, merge and agent-log libraries. The CLI behaviour (real git, fake
// gh) is covered in cli-gate.test.mjs; here every branch of the small decision functions is pinned directly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  BLOCKING_LABELS, CANONICAL_CHECKS, GATE_MAX_AGE_MS, abandonMerge, blockingLabelsOf, expectedCheckNames, gateRefusals,
  isDocsOnly, isLogOnly, labelNames, labelsCheck, mergeTiming, readPrSettled, readReviewJson, reviewCheck, waitBlockers, waitForMerge,
} from '../pipeline/lib/finalgate.mjs';
import { verifyOwnerGrants } from '../pipeline/lib/owner-grants.mjs';
import { claimGrantMarkers, grantIdOf, ownerGoDir, recordPastRoundGrant, recordRoundGrant } from '../pipeline/hooks/lib/owner-go.mjs';
import { asksDir, issueAsk, mergeAsk } from '../pipeline/hooks/lib/owner-go-click.mjs';
import { OWNER_ENTRY, linesOf, mergeRequest } from './helpers/owner-go.mjs';
import { assertOnlyFails, named, scenario } from './helpers/gate-env.mjs';
import { addRound, emptyState, lowerCapTo, saveState } from '../pipeline/lib/state.mjs';
import { writeReviewJson } from '../pipeline/lib/cmd-io.mjs';
import {
  AGENT_LOG_HEADER, appendLines, assertSingleLine, buildAgentLogLine, countArbiterCalls, resolveLogPath,
} from '../pipeline/lib/agentlog.mjs';

const f = (path, extra = {}) => ({ path, oldPath: extra.status === 'A' ? null : path, newPath: path, status: 'M', binary: false, added: [{ line: 1, text: 'x' }], removed: [], ...extra });
const SHA = 'a'.repeat(40);

// ---- classifiers ---------------------------------------------------------------------------------

test('isDocsOnly: only markdown, docs/ text and LICENSE/CHANGELOG count; one code file spoils it; empty is not docs-only', () => {
  assert.equal(isDocsOnly([f('README.md'), f('docs/a/b.md'), f('packages/x/NOTES.md'), f('docs/notes.txt')]), true);
  assert.equal(isDocsOnly([f('README.md'), f('src/app.js')]), false);
  assert.equal(isDocsOnly([]), false);
  assert.equal(isDocsOnly(null), false);
});

test('isDocsOnly: agent instruction files are never docs, at any depth, in any case', () => {
  for (const name of ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md', '.cursorrules', 'copilot-instructions.md']) {
    assert.equal(isDocsOnly([f(name)]), false, name);
    assert.equal(isDocsOnly([f(`docs/deep/er/${name}`)]), false, `docs/deep/er/${name}`);
    assert.equal(isDocsOnly([f('README.md'), f(`packages/x/${name}`)]), false, `packages/x/${name}`);
    assert.equal(isDocsOnly([f(`sub/${name.toUpperCase()}`)]), false, 'upper case');
    assert.equal(isDocsOnly([{ oldPath: `docs/${name}`, newPath: 'docs/renamed.md', status: 'R' }]), false, 'a rename out of an instruction file');
  }
  assert.equal(isDocsOnly([f('docs/claude-notes.md'), f('docs/agents-overview.md')]), true, 'similar names are still docs');
});

test('isDocsOnly: files under docs/ that are not text docs are NOT docs-only (reviewer repro E)', () => {
  assert.equal(isDocsOnly([f('docs/deploy.sh')]), false);
  assert.equal(isDocsOnly([f('docs/x.png', { binary: true })]), false);
  assert.equal(isDocsOnly([f('docs/x.md', { binary: true })]), false, 'binary content never counts, whatever the name');
  assert.equal(isDocsOnly([f('docs/build.mjs')]), false);
  assert.equal(isDocsOnly([f('docs/a/b.png')]), false);
  assert.equal(isDocsOnly([f('docsx/a.js')]), false);
  assert.equal(isDocsOnly([f('README.MD')]), true, 'extensions are case-insensitive');
});

test('isDocsOnly: instruction, hook, workflow and pipeline directories are never docs, markdown or not', () => {
  for (const p of ['.claude/skills/a.md', '.claude/commands/x.md', '.github/pull_request_template.md', '.githooks/README.md', 'skills/ship/SKILL.md',
    'agents/reviewer.md', 'pipeline/README.md', 'scripts/NOTES.txt', 'packages/x/skills/a.md', 'docs/pipeline/design.md']) {
    assert.equal(isDocsOnly([f('README.md'), f(p)]), false, p);
  }
  assert.equal(isDocsOnly([f('docs/pipelines.md'), f('my-scripts/readme.md')]), true, 'only whole directory names are excluded');
  assert.equal(isDocsOnly([{ path: 'docs/a.md', status: 'A' }]), true, 'a file record without oldPath/newPath still works');
});

test('isDocsOnly: a rename counts by BOTH paths (moving code into docs/ is not a docs change)', () => {
  const moved = { path: 'docs/app.md', oldPath: 'src/app.js', newPath: 'docs/app.md', status: 'R', binary: false, added: [], removed: [] };
  assert.equal(isDocsOnly([moved]), false);
  assert.equal(isDocsOnly([{ ...moved, oldPath: 'docs/old.md' }]), true);
  assert.equal(isDocsOnly([{ ...moved, oldPath: 'docs/old.sh' }]), false);
});

test('isLogOnly: only additions to the configured log file qualify', () => {
  const log = 'docs/agent-log.md';
  assert.equal(isLogOnly([f(log, { status: 'A' })], log), true);
  assert.equal(isLogOnly([f(log)], log), true, 'appending to an existing log (M, no removed lines)');
  assert.equal(isLogOnly([f(log, { removed: [{ line: 3, text: 'old' }] })], log), false, 'editing history is not log-only');
  assert.equal(isLogOnly([f(log, { status: 'D' })], log), false);
  assert.equal(isLogOnly([f(log), f('src/app.js')], log), false);
  assert.equal(isLogOnly([f(log, { binary: true })], log), false);
  assert.equal(isLogOnly([], log), false);
  assert.equal(isLogOnly([f('docs/agent-log.md')], './docs/agent-log.md'), true, 'a leading ./ in config is normalised');
  assert.equal(isLogOnly([f('docs/other.md')], log), false);
});

test('isLogOnly: a file record without `removed` counts as no removals; unexpected shapes fail closed (reviewer finding 11)', () => {
  const log = 'docs/agent-log.md';
  const bare = { path: log, status: 'A', binary: false };
  assert.equal(isLogOnly([bare], log), true);
  assert.equal(isLogOnly([{ ...bare, removed: undefined }], log), true);
  assert.equal(isLogOnly([{ ...bare, removed: null }], log), false);
  assert.equal(isLogOnly([{ ...bare, removed: 'x' }], log), false);
  assert.equal(isLogOnly([{ ...bare, removed: { length: 0 } }], log), false);
  assert.equal(isLogOnly([null], log), false);
  assert.equal(isLogOnly(['docs/agent-log.md'], log), false);
  assert.equal(isLogOnly([{ ...bare, status: undefined }], log), false);
  assert.equal(isLogOnly([{ ...bare, removed: [{ line: 1, text: 'x' }] }], log), false);
  assert.equal(isLogOnly({ path: log }, log), false);
});

test('blocking labels: objects or strings, matched case-insensitively', () => {
  assert.deepEqual(labelNames([{ name: 'a' }, 'b', null, {}]), ['a', 'b']);
  assert.deepEqual(blockingLabelsOf([{ name: 'Needs-Human' }, { name: 'bug' }, 'pipeline-blocked']), ['Needs-Human', 'pipeline-blocked']);
  assert.deepEqual(blockingLabelsOf(undefined), []);
  assert.deepEqual([...BLOCKING_LABELS], ['needs-human', 'awaiting-review', 'pipeline-blocked']);
});

test('labelsCheck: labels must be a list of objects with string names; anything else fails closed (reviewer finding 7)', () => {
  assert.equal(labelsCheck({ labels: [] }).ok, true);
  assert.equal(labelsCheck({ labels: [{ name: 'bug' }] }).ok, true);
  assert.equal(labelsCheck({ labels: [{ name: 'needs-human' }] }).ok, false);
  for (const labels of [undefined, null, 'needs-human', {}, [{}], [null], [{ name: 7 }], [{ name: 'bug' }, {}], ['bug'], [[]]]) {
    const c = labelsCheck({ labels });
    assert.equal(c.ok, false, JSON.stringify(labels));
    assert.match(c.detail, /labels/, JSON.stringify(labels));
  }
  assert.equal(labelsCheck(undefined).ok, false);
});

// ---- gateRefusals --------------------------------------------------------------------------------

const NOW = Date.parse('2026-10-01T12:00:00Z');
const checksOf = (names = CANONICAL_CHECKS) => names.map((name) => ({ name, ok: true, detail: '' }));
const goodGate = (over = {}) => ({
  ok: true, repo: 'acme/widgets', pr: 12, head: SHA, contentHash: 'h1', at: '2026-10-01T11:50:00Z', checks: checksOf(), ...over,
});
const refusals = (gate, over = {}) => gateRefusals({ gate, pr: 12, head: SHA, prHead: SHA, hash: 'h1', repo: 'acme/widgets', now: NOW, ...over });

test('gateRefusals: a matching, fresh gate has no refusals', () => {
  assert.deepEqual(refusals(goodGate()), []);
});

test('gateRefusals: every mismatch is refused, each with its own reason', () => {
  const other = 'b'.repeat(40);
  assert.match(refusals(null)[0], /no final-gate\.json/);
  assert.match(refusals(goodGate({ ok: false })).join(), /did not pass/);
  assert.match(refusals(goodGate({ checks: [{ name: 'pr-open', ok: false }, ...checksOf().slice(1)] })).join(), /failing or missing checks/);
  assert.match(refusals(goodGate({ checks: [] })).join(), /failing or missing checks/);
  assert.match(refusals(goodGate({ pr: 13 })).join(), /PR #13, not #12/);
  assert.match(refusals(goodGate({ head: 'short' })).join(), /no valid head SHA/);
  assert.match(refusals(goodGate({ head: other })).join(), /worktree is at/);
  assert.match(refusals(goodGate(), { prHead: other }).join(), /PR head is/);
  assert.match(refusals(goodGate({ contentHash: 'h2' })).join(), /content hash differs/);
  assert.match(refusals(goodGate({ contentHash: '' }), { hash: '' }).join(), /content hash differs/, 'an empty hash never matches an empty hash');
  assert.match(refusals(goodGate(), { hash: '' }).join(), /content hash differs/);
});

test('gateRefusals: the check-name set is pinned: every canonical check, once, and nothing else', () => {
  assert.deepEqual([...CANONICAL_CHECKS], ['pr-open', 'labels', 'preflight', 'verify-report', 'hardstops', 'integrity', 'review', 'ci']);
  assert.deepEqual(expectedCheckNames(), [...CANONICAL_CHECKS]);
  assert.deepEqual(expectedCheckNames(true), [...CANONICAL_CHECKS], 'no argument changes the set: a configured preview adds no check');
  assert.deepEqual(refusals(goodGate({ checks: checksOf(expectedCheckNames()) })), []);
  assert.match(refusals(goodGate({ checks: [{ name: 'x', ok: true }] })).join(), /missing canonical check\(s\): pr-open, labels, preflight, verify-report, hardstops, integrity, review, ci/);
  assert.match(refusals(goodGate({ checks: checksOf().filter((c) => c.name !== 'ci') })).join(), /missing canonical check\(s\): ci$/);
  assert.match(refusals(goodGate({ checks: checksOf(CANONICAL_CHECKS.filter((n) => n !== 'review')) })).join(), /missing canonical check\(s\): review/);
  assert.match(refusals(goodGate({ checks: checksOf([...CANONICAL_CHECKS, 'preview']) })).join(), /unexpected check\(s\): preview/);
  assert.match(refusals(goodGate({ checks: [...checksOf(), { name: 'bonus', ok: true }] })).join(), /unexpected check\(s\): bonus/);
  assert.match(refusals(goodGate({ checks: [...checksOf(), { name: 'ci', ok: true }] })).join(), /more than once/);
  assert.match(refusals(goodGate({ checks: [...checksOf().slice(0, 7), null] })).join(), /failing or missing checks/);
});

test('gateRefusals: the gate must name the repo it is being merged in', () => {
  assert.match(refusals(goodGate({ repo: undefined })).join(), /records no repo/);
  assert.match(refusals(goodGate({ repo: '' })).join(), /records no repo/);
  assert.match(refusals(goodGate({ repo: 7 })).join(), /records no repo/);
  assert.match(refusals(goodGate({ repo: 'someone/else' })).join(), /someone\/else, not acme\/widgets/);
  assert.match(refusals(goodGate(), { repo: undefined }).join(), /could not determine the repo/);
});

test('gateRefusals: age limit is 24 hours; a missing, bad or future timestamp is refused', () => {
  const at = (msAgo) => new Date(NOW - msAgo).toISOString();
  assert.equal(GATE_MAX_AGE_MS, 24 * 3_600_000);
  assert.deepEqual(refusals(goodGate({ at: at(23 * 3_600_000) })), [], 'a 23 hour old gate is accepted');
  assert.match(refusals(goodGate({ at: at(25 * 3_600_000) })).join(), /1500 minutes old \(limit 1440\)/, 'a 25 hour old gate is refused');
  assert.deepEqual(refusals(goodGate({ at: at(GATE_MAX_AGE_MS - 1000) })), []);
  assert.match(refusals(goodGate({ at: at(GATE_MAX_AGE_MS + 60_000) })).join(), /minutes old/);
  assert.match(refusals(goodGate({ at: undefined })).join(), /no valid timestamp/);
  assert.match(refusals(goodGate({ at: 'yesterday-ish' })).join(), /no valid timestamp/);
  assert.match(refusals(goodGate({ at: at(-10 * 60_000) })).join(), /future/);
});

// ---- waitForMerge, mergeTiming ------------------------------------------------------------------

function fakeGh(views) {
  const calls = [];
  return {
    calls,
    prView(pr, fields) {
      calls.push({ pr, fields });
      const next = views.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  };
}
const clock = () => {
  let t = 0;
  return { now: () => t, sleep: async (ms) => { t += ms; } };
};

test('waitForMerge: returns merged with the merge commit once GitHub says MERGED', async () => {
  const gh = fakeGh([{ state: 'OPEN' }, { state: 'OPEN' }, { state: 'MERGED', mergeCommit: { oid: 'abc' } }]);
  const r = await waitForMerge({ gh, pr: 12, waitMs: 60_000, pollMs: 10_000, ...clock() });
  assert.deepEqual(r, { state: 'merged', mergeSha: 'abc' });
  assert.deepEqual(gh.calls[0].fields, ['state', 'mergeCommit']);
  assert.equal(gh.calls.length, 3);
});

test('waitForMerge: still OPEN at the deadline is a timeout; CLOSED ends early', async () => {
  const open = Array.from({ length: 50 }, () => ({ state: 'OPEN' }));
  const gh = fakeGh(open);
  const r = await waitForMerge({ gh, pr: 12, waitMs: 30_000, pollMs: 10_000, ...clock() });
  assert.equal(r.state, 'timeout');
  assert.equal(gh.calls.length, 4, 'polls at 0, 10, 20 and 30 s');
  assert.deepEqual(await waitForMerge({ gh: fakeGh([{ state: 'CLOSED' }]), pr: 12, waitMs: 60_000, pollMs: 1, ...clock() }), { state: 'closed' });
});

test('waitForMerge: zero wait looks exactly once; transient errors are tolerated, three in a row are not', async () => {
  const once = fakeGh([{ state: 'OPEN' }]);
  assert.equal((await waitForMerge({ gh: once, pr: 12, waitMs: 0, pollMs: 10, ...clock() })).state, 'timeout');
  assert.equal(once.calls.length, 1);
  assert.equal((await waitForMerge({ gh: fakeGh([{ state: 'OPEN' }]), pr: 12, waitMs: 0, pollMs: 10, ...clock() })).readOk, true, 'a timeout says the PR was read');
  const failed = await waitForMerge({ gh: fakeGh([new Error('502')]), pr: 12, waitMs: 0, pollMs: 10, ...clock() });
  assert.deepEqual(failed, { state: 'timeout', readOk: false }, 'a zero wait whose one read failed is a timeout that never saw the PR');
  const flaky = fakeGh([new Error('boom'), new Error('boom'), { state: 'MERGED', mergeCommit: null }]);
  assert.deepEqual(await waitForMerge({ gh: flaky, pr: 12, waitMs: 60_000, pollMs: 1, ...clock() }), { state: 'merged', mergeSha: null });
  const dead = fakeGh([new Error('a'), new Error('b'), new Error('c'), { state: 'MERGED' }]);
  const r = await waitForMerge({ gh: dead, pr: 12, waitMs: 60_000, pollMs: 1, ...clock() });
  assert.equal(r.state, 'error');
  assert.match(r.error, /c/);
});

test('waitForMerge: with a log, one "waiting" line per heartbeat (not per poll) naming the PR state; same number of reads; no log, no extra field', async () => {
  const open = () => Array.from({ length: 200 }, () => ({ state: 'OPEN' }));
  const quiet = fakeGh(open());
  await waitForMerge({ gh: quiet, pr: 12, waitMs: 20 * 60_000, pollMs: 10_000, ...clock() });
  const gh = fakeGh(open());
  const lines = [];
  const r = await waitForMerge({ gh, pr: 12, waitMs: 20 * 60_000, pollMs: 10_000, log: (l) => lines.push(l), ...clock() });
  assert.equal(r.state, 'timeout');
  assert.equal(lines.length, 5, 'beats at 4, 8, 12, 16 and 20 min of a 20-minute wait, not one per 10-s poll');
  assert.equal(lines[0], 'PR #12 waiting for merge 4 min: OPEN');
  assert.equal(gh.calls.length, quiet.calls.length, 'the log adds no reads');
  assert.deepEqual(gh.calls[0].fields, quiet.calls[0].fields, 'the log adds no field to the read');
});

test('waitForMerge: a blocker found on an OPEN poll ends the wait at once; MERGED is never second-guessed', async () => {
  const gh = fakeGh([{ state: 'OPEN', labels: [] }, { state: 'OPEN', labels: [{ name: 'needs-human' }] }, { state: 'MERGED', mergeCommit: { oid: 'abc' } }]);
  const seen = [];
  const blockers = async (view) => {
    seen.push(view.labels.length);
    return view.labels.length ? ['blocking label(s): needs-human'] : [];
  };
  const r = await waitForMerge({ gh, pr: 12, waitMs: 60_000, pollMs: 10, blockers, ...clock() });
  assert.deepEqual(r, { state: 'blocked', problems: ['blocking label(s): needs-human'] });
  assert.deepEqual(seen, [0, 1]);
  assert.deepEqual(gh.calls[0].fields, ['state', 'mergeCommit', 'labels']);
  // Failure caught (#888 review): a label / pause blocker waited behind a second PR read before the caller could disarm auto-merge; only the tip-moved problem earns that read.
  assert.equal(gh.calls.length, 2, 'a non-tip blocker returns at once: no re-read');

  const merged = fakeGh([{ state: 'MERGED', mergeCommit: { oid: 'abc' }, labels: [{ name: 'needs-human' }] }]);
  const never = async () => { throw new Error('blockers must not run for a merged PR'); };
  assert.deepEqual(await waitForMerge({ gh: merged, pr: 12, waitMs: 1000, pollMs: 10, blockers: never, ...clock() }), { state: 'merged', mergeSha: 'abc' });
});

// Failure caught (#888): the PR's own auto-merge lands between the state read and the blockers' base-tip read, the tip check sees the PR's own merge commit as "main moved",
// and the wait ends 'blocked' on a PR that just merged (abandonMerge then disables auto-merge on it and can report not-merged if GitHub's state lags).
test('waitForMerge: a blocker found on a poll whose re-read now says MERGED / CLOSED ends merged / closed (the PR\'s own merge moved the tip); a failed re-read stays blocked', async () => {
  const blockers = async () => Object.assign(['main moved since the check (aaaaaaaa → bbbbbbbb): scan again'], { tipMoved: true });
  const gh = fakeGh([{ state: 'OPEN', labels: [] }, { state: 'MERGED', mergeCommit: { oid: 'own-merge' } }]);
  assert.deepEqual(await waitForMerge({ gh, pr: 12, waitMs: 60_000, pollMs: 10, blockers, ...clock() }), { state: 'merged', mergeSha: 'own-merge' });
  assert.deepEqual(gh.calls[1].fields, ['state', 'mergeCommit']);
  assert.deepEqual(await waitForMerge({ gh: fakeGh([{ state: 'OPEN', labels: [] }, { state: 'CLOSED' }]), pr: 12, waitMs: 60_000, pollMs: 10, blockers, ...clock() }), { state: 'closed' });
  const failed = await waitForMerge({ gh: fakeGh([{ state: 'OPEN', labels: [] }, new Error('502')]), pr: 12, waitMs: 60_000, pollMs: 10, blockers, ...clock() });
  assert.equal(failed.state, 'blocked');
});

// Failure caught (#888 review round 2): the re-read ran for a failed compare, a retargeted base, or a moved tip beside a pause issue, so the caller's auto-merge disarm waited behind another PR read.
// Through the real waitBlockers: only a successful compare that names a different tip, and is the poll's only problem, earns the re-read.
test('waitForMerge: a failed compare, a retargeted base, or a moved tip beside a pause issue ends blocked with no second PR read; a moved tip alone is re-read', async () => {
  const evaluated = { branch: 'main', tip: 'c'.repeat(40) };
  const head = 'h'.repeat(40);
  const open = { state: 'OPEN', labels: [], baseRefName: 'main' };
  const run = async ({ view = open, compare, pause = false }) => {
    const gh = {
      ...fakeGh([view, { state: 'MERGED', mergeCommit: { oid: 'own-merge' } }]),
      compare,
      listIssues: ({ label }) => (pause && label === 'pipeline-pause' ? [{ number: 9 }] : []),
    };
    const r = await waitForMerge({ gh, pr: 12, waitMs: 60_000, pollMs: 10, blockers: waitBlockers(gh, { evaluated, head }), ...clock() });
    return { r, reads: gh.calls.length };
  };
  const moved = () => ({ baseSha: 'd'.repeat(40) });
  const failed = await run({ compare: () => { throw new Error('HTTP 502'); } });
  assert.equal(failed.r.state, 'blocked');
  assert.equal(failed.reads, 1, 'a failed compare: no re-read');
  const retargeted = await run({ view: { ...open, baseRefName: 'release' }, compare: moved });
  assert.equal(retargeted.r.state, 'blocked');
  assert.equal(retargeted.reads, 1, 'a retargeted base: no re-read');
  const withPause = await run({ compare: moved, pause: true });
  assert.equal(withPause.r.state, 'blocked');
  assert.equal(withPause.r.problems.length, 2);
  assert.equal(withPause.reads, 1, 'a moved tip beside a pause issue: no re-read');
  const alone = await run({ compare: moved });
  assert.deepEqual(alone.r, { state: 'merged', mergeSha: 'own-merge' });
  assert.equal(alone.reads, 2, 'a moved tip alone: re-read');
});

test('waitForMerge: MERGED without a merge commit is re-read three times before giving up', async () => {
  const gh = fakeGh([{ state: 'MERGED', mergeCommit: null }, { state: 'MERGED' }, { state: 'MERGED', mergeCommit: { oid: 'late' } }]);
  assert.deepEqual(await waitForMerge({ gh, pr: 12, waitMs: 1000, pollMs: 10, ...clock() }), { state: 'merged', mergeSha: 'late' });
  const never = fakeGh([{ state: 'MERGED', mergeCommit: null }, { state: 'MERGED', mergeCommit: null }, { state: 'MERGED', mergeCommit: null }, { state: 'MERGED', mergeCommit: null }, { state: 'MERGED', mergeCommit: { oid: 'too-late' } }]);
  assert.deepEqual(await waitForMerge({ gh: never, pr: 12, waitMs: 1000, pollMs: 10, ...clock() }), { state: 'merged', mergeSha: null });
  assert.equal(never.calls.length, 4, 'one read plus three re-reads');
});

test('abandonMerge: disables auto-merge, then re-reads the PR; a PR that merged in the meantime is reported merged', async () => {
  const order = [];
  const gh = { prView: (pr, fields) => { order.push('read'); return { state: 'MERGED', mergeCommit: { oid: 'ff' } }; } };
  const r = await abandonMerge({ gh, pr: 12, disable: () => { order.push('disable'); return true; }, pollMs: 1, ...clock() });
  assert.deepEqual(order, ['disable', 'read']);
  assert.deepEqual(r, { autoMergeDisabled: true, merged: true, mergeSha: 'ff' });

  const open = await abandonMerge({ gh: { prView: () => ({ state: 'OPEN' }) }, pr: 12, disable: () => true, pollMs: 1, ...clock() });
  assert.deepEqual(open, { autoMergeDisabled: true, merged: false, mergeSha: null, state: 'OPEN' });

  // merged but the commit is not readable yet: still merged (the caller decides what a missing sha means)
  const noSha = await abandonMerge({ gh: { prView: () => ({ state: 'MERGED', mergeCommit: null }) }, pr: 12, disable: () => false, pollMs: 1, ...clock() });
  assert.deepEqual(noSha, { autoMergeDisabled: false, merged: true, mergeSha: null });

  const down = await abandonMerge({ gh: { prView: () => { throw new Error('HTTP 502'); } }, pr: 12, disable: () => true, pollMs: 1, ...clock() });
  assert.equal(down.merged, false);
  assert.equal(down.autoMergeDisabled, true);
  assert.match(down.readError, /502/);
});

test('readPrSettled: mergeable UNKNOWN is re-read up to three times with a pause, then returned as is (reviewer finding 9)', async () => {
  const gh = fakeGh([{ mergeable: 'UNKNOWN' }, { mergeable: 'UNKNOWN' }, { mergeable: 'MERGEABLE', n: 3 }]);
  const slept = [];
  const view = await readPrSettled({ gh, pr: 12, fields: ['mergeable'], sleep: async (ms) => { slept.push(ms); } });
  assert.deepEqual(view, { mergeable: 'MERGEABLE', n: 3 });
  assert.deepEqual(slept, [2000, 2000], 'the default pause is 2 s');

  const stuck = fakeGh(Array.from({ length: 10 }, () => ({ mergeable: 'UNKNOWN' })));
  const last = await readPrSettled({ gh: stuck, pr: 12, fields: ['mergeable'], sleep: async () => {}, pauseMs: 5 });
  assert.equal(last.mergeable, 'UNKNOWN');
  assert.equal(stuck.calls.length, 4);

  const settled = fakeGh([{ mergeable: 'CONFLICTING' }]);
  await readPrSettled({ gh: settled, pr: 12, fields: ['mergeable'], sleep: async () => { throw new Error('no pause needed'); } });
  assert.equal(settled.calls.length, 1);
});

test('mergeTiming: the wait can only be shortened by the test hook, never stretched', () => {
  const config = { merge: { wait_minutes: 15 } };
  assert.deepEqual(mergeTiming(config, {}), { waitMs: 900_000, pollMs: 10_000 });
  assert.deepEqual(mergeTiming(config, { PIPELINE_MERGE_WAIT_MS: '300', PIPELINE_MERGE_POLL_MS: '50' }), { waitMs: 300, pollMs: 50 });
  assert.equal(mergeTiming(config, { PIPELINE_MERGE_WAIT_MS: '99999999' }).waitMs, 900_000);
  assert.equal(mergeTiming(config, { PIPELINE_MERGE_WAIT_MS: 'abc', PIPELINE_MERGE_POLL_MS: '0' }).waitMs, 900_000);
  assert.equal(mergeTiming(config, { PIPELINE_MERGE_POLL_MS: '0' }).pollMs, 10_000);
});

// ---- review-dir json -----------------------------------------------------------------------------

test('writeReviewJson / readReviewJson: round-trips, and unreadable or non-object files read as null', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-rj-'));
  writeReviewJson(dir, 'x.json', { a: 1 });
  assert.deepEqual(readReviewJson(dir, 'x.json'), { a: 1 });
  assert.equal(readReviewJson(dir, 'missing.json'), null);
  writeFileSync(join(dir, '.review', 'bad.json'), '{nope');
  assert.equal(readReviewJson(dir, 'bad.json'), null);
  writeFileSync(join(dir, '.review', 'arr.json'), '[1]');
  assert.equal(readReviewJson(dir, 'arr.json'), null);
});

// ---- agent log helpers ---------------------------------------------------------------------------

test('appendLines: header for a new file, then lines in order; duplicates are skipped', () => {
  const fresh = appendLines(null, ['- a', '- b', '- a']);
  assert.equal(fresh.text, `${AGENT_LOG_HEADER}- a\n- b\n`);
  assert.deepEqual(fresh.fresh, ['- a', '- b']);
  const more = appendLines(fresh.text, ['- b', '- c']);
  assert.deepEqual(more.fresh, ['- c']);
  assert.equal(more.text, `${AGENT_LOG_HEADER}- a\n- b\n- c\n`);
  assert.equal(appendLines('# Agent log\n- x', ['- y']).text, '# Agent log\n- x\n- y\n', 'a missing final newline is repaired');
  assert.equal(appendLines(fresh.text, ['- a']).text, fresh.text);
});

test('assertSingleLine: trims, refuses empty and multi-line values', () => {
  assert.equal(assertSingleLine('  - x  '), '- x');
  assert.throws(() => assertSingleLine(''), /non-empty/);
  assert.throws(() => assertSingleLine('a\nb'), /single line/);
  assert.throws(() => assertSingleLine('a\r- forged'), /single line/);
  assert.throws(() => assertSingleLine('a\u2028b'), /single line/);
  assert.throws(() => assertSingleLine(5), /non-empty string/);
});

test('resolveLogPath: stays inside the repo', () => {
  const root = mkdtempSync(join(tmpdir(), 'cp-log-'));
  mkdirSync(join(root, 'docs'));
  assert.equal(resolveLogPath(root, 'docs/agent-log.md'), join(root, 'docs', 'agent-log.md'));
  assert.throws(() => resolveLogPath(root, '../escape.md'), /inside the repo/);
  assert.throws(() => resolveLogPath(root, '/etc/passwd'), /relative/);
  assert.throws(() => resolveLogPath(root, 'C:\\x.md'), /relative/);
  assert.throws(() => resolveLogPath(root, '.'), /inside the repo/);
  assert.throws(() => resolveLogPath(root, ''), /non-empty/);
  assert.throws(() => resolveLogPath(root, undefined), /non-empty/);
});

test('countArbiterCalls / buildAgentLogLine: arbiter counted per round; line format matches the spec', () => {
  const state = {
    risk: 'medium',
    rounds: [
      { n: 1, items: [{ id: 'F1', arbiter: { ruling: 'ACCEPT' } }, { id: 'F2', arbiter: { ruling: 'REJECT' } }] },
      { n: 2, items: [{ id: 'F3' }] },
      { n: 3, arbiter: { called: true }, items: [] },
    ],
  };
  assert.equal(countArbiterCalls(state), 2);
  assert.equal(countArbiterCalls(null), 0);
  const line = buildAgentLogLine({ state, pr: 7, title: 'Add | widget', outcome: 'merged', now: new Date('2026-10-01T23:59:59Z') });
  assert.equal(line, '- 2026-10-01 · #7 · Add &#124; widget · risk medium · rounds 3 · arbiter 2 · merged');
  assert.match(buildAgentLogLine({ state: null, pr: 1, title: 't', outcome: 'o' }), /risk unknown · rounds 0 · arbiter 0/);
});

test('review dir helpers do not need a git repo', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-rj2-'));
  writeReviewJson(dir, 'a.json', { ok: true });
  assert.match(readFileSync(join(dir, '.review', 'a.json'), 'utf8'), /"ok": true/);
});

// ---- owner-granted rounds: the gate re-verifies every grant against the owner's record and its marker ------------------

const REPO = 'acme/widgets';
const PR = 12;
const head = (c) => c.repeat(40);

// A temp account home. grant(): the owner types `prompt` after a reply ending with the request line for counted round k and head `at`,
// the recorder writes the record, and (claim) codex-review's marker is created for `claimed` (default: the same head).
function ownerWorld() {
  const home = mkdtempSync(join(tmpdir(), 'grant-home-'));
  const grant = ({ k, at, pr = PR, repo = REPO, prompt = 'extra round', claim = true, claimed = at, claimK = k, past = false }) => {
    const dir = mkdtempSync(join(tmpdir(), 'grant-tr-'));
    // #128: the record counts only while its prompt is the owner's in a transcript of the shape Claude Code gives it (helpers/owner-go.mjs); Codex #145 P1: in a root the guard protects,
    // here the temp account home's own config folder (the verify calls below pass the same home).
    mkdirSync(join(home, '.claude', 'projects', '-repo'), { recursive: true });
    const transcript = join(home, '.claude', 'projects', '-repo', `t-${randomUUID()}.jsonl`);
    const promptId = `pid-${randomUUID()}`;
    const reply = past ? `🔂 Approve past review round #${pr}: round ${k} · head ${at.slice(0, 12)} · repo ${repo}` : `Round ${k - 1} left items open.\n🔁 Extra review round needed #${pr}: round ${k} · head ${at.slice(0, 12)} · repo ${repo}`;
    writeFileSync(transcript, linesOf([
      { type: 'user', message: { content: 'go' }, promptId: `pid-${randomUUID()}`, ...OWNER_ENTRY },
      { type: 'assistant', message: { content: [{ type: 'text', text: reply }] } },
      { type: 'user', message: { content: prompt }, promptId, ...OWNER_ENTRY },
    ]));
    const record = (past ? recordPastRoundGrant : recordRoundGrant)({ hook_event_name: 'UserPromptSubmit', session_id: `test-${randomUUID()}`, transcript_path: transcript, cwd: dir, prompt, prompt_id: promptId }, { home });
    assert.ok(record, 'the recorder wrote the grant');
    if (claim) assert.equal(claimGrantMarkers([record], { repo, pr, k: claimK, head: claimed, checkout: dir }, { home }).ok, true);
    return { record, ownerGrant: { grantId: grantIdOf(record), k, quote: record.prompt, ownerTs: record.ts, ...(past ? { past: true } : {}) } };
  };
  return { home, grant };
}

// max_rounds `max`; each spec is { head, baseOnly?, admission?, ownerGrant? } (n = its position + 1). Every round is clean.
function granted(rounds, { max = 2, pr = PR } = {}) {
  let st = emptyState({ repo: REPO, pr, branch: 'agent/x', risk: 'low', maxRounds: max });
  st.currentContentHash = 'h';
  rounds.forEach((r, i) => {
    st = addRound(st, { n: i + 1, fromHead: head('0'), toHead: r.head ?? head('1'), contentHashAtToHead: 'h', items: [], ...r });
  });
  return st;
}
const verify = (state, w, over = {}) => verifyOwnerGrants(state, { repo: REPO, pr: PR, home: w.home, ...over });
const CANNOT = /owner grant cannot be verified on this machine/;

test('verifyOwnerGrants: a genuine grant past the automatic extra round verifies and returns the record\'s exact words', () => {
  const w = ownerWorld();
  const g = w.grant({ k: 4, at: head('4'), prompt: 'Extra Round, please' });
  const state = granted([{ admission: 'normal' }, { admission: 'normal' }, { admission: 'auto-extra' }, { head: head('4'), ownerGrant: g.ownerGrant }]);
  const r = verify(state, w);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.granted.map((x) => [x.n, x.k, x.quote]), [[4, 4, 'Extra Round, please']]);
});

test('verifyOwnerGrants: a grant at max+1 (no automatic extra) verifies, and a base-only round does not move the ordinal k', () => {
  const w = ownerWorld();
  const g = w.grant({ k: 3, at: head('3') });
  const ok = granted([{ admission: 'normal' }, { baseOnly: true }, { admission: 'normal' }, { head: head('3'), ownerGrant: g.ownerGrant }]);
  assert.equal(verify(ok, w).ok, true);
  assert.equal(verify(ok, w).granted[0].n, 4, 'n is the actual round number, k the counted ordinal');
});

test('verifyOwnerGrants: a forged or mismatched grant fails with the recovery message (no record, no marker, other PR / round / head, other grant\'s marker, other quote)', () => {
  const w = ownerWorld();
  const forge = (ownerGrant, toHead = head('4')) => granted([{ admission: 'normal' }, { admission: 'normal' }, { admission: 'auto-extra' }, { head: toHead, ownerGrant }]);
  const real = w.grant({ k: 4, at: head('4') });
  const cases = {
    'no record': { grantId: 'f'.repeat(16), k: 4, quote: 'extra round', ownerTs: 'x' },
    'no marker': w.grant({ k: 4, at: head('4'), claim: false }).ownerGrant,
    'record for another PR': w.grant({ k: 4, at: head('4'), pr: 99 }).ownerGrant,
    'record for another repository': w.grant({ k: 4, at: head('4'), repo: 'other/repo' }).ownerGrant,
    'record for another round': w.grant({ k: 3, at: head('4') }).ownerGrant,
    'marker claimed for another round': w.grant({ k: 4, at: head('4'), claimK: 5 }).ownerGrant,
    'record head is not the round\'s head': w.grant({ k: 4, at: head('5') }).ownerGrant,
    'marker head is not the round\'s head': w.grant({ k: 4, at: head('4'), claimed: head('5') }).ownerGrant,
    'quote differs from the record': { ...real, quote: 'extra round please' },
    'no grantId': { k: 4, quote: 'extra round' },
  };
  for (const [label, ownerGrant] of Object.entries(cases)) {
    const r = verify(forge(ownerGrant), w);
    assert.equal(r.ok, false, label);
    assert.match(r.problems.join('; '), /round 4: owner grant cannot be verified on this machine — run the gate on the machine that reviewed it \(the only recovery once the round is published\), or, for an unpublished trailing round only, `P state discard-round --pr 12 --round 4`, `P triage round-request`, and ask the owner again/, label);
  }
  assert.equal(verify(forge(real.ownerGrant), w).ok, true, 'the genuine one passes in the same world');
  assert.match(verify(forge(real.ownerGrant), { home: mkdtempSync(join(tmpdir(), 'other-machine-')) }).problems.join(), CANNOT, 'another machine has no record');
});

test('verifyOwnerGrants: a counted round past max+1 needs a grant; "owner" without one, "normal" past max, and a marker in the wrong place fail; legacy states stay valid', () => {
  const w = ownerWorld();
  const three = [{ admission: 'normal' }, { admission: 'normal' }, { admission: 'auto-extra' }];
  const past = verify(granted([...three, { admission: 'normal' }]), w);
  assert.equal(past.ok, false);
  assert.match(past.problems.join(), /round 4: .*past review\.max_rounds.*no owner grant/);
  assert.equal(verify(granted([...three, { admission: 'auto-extra' }]), w).ok, false, 'auto-extra is only max+1');
  assert.equal(verify(granted([{ admission: 'normal' }, { admission: 'normal' }, { admission: 'owner' }]), w).ok, false, 'owner without ownerGrant');
  assert.equal(verify(granted([{ admission: 'normal' }, { admission: 'owner' }]), w).ok, false, 'owner without ownerGrant even within the cap');
  assert.equal(verify(granted([{ admission: 'normal' }, { admission: 'normal' }, { admission: 'normal' }]), w).ok, false, 'normal past max');
  assert.equal(verify(granted([{ admission: 'normal' }, { admission: 'normal' }, { admission: 'auto-extra' }]), w).ok, true, 'the automatic extra round');
  assert.equal(verify(granted([{}, {}, {}]), w).ok, true, 'legacy: no admission recorded, <= max+1');
  assert.equal(verify(granted([{}, {}, {}, {}]), w).ok, false, 'legacy states cannot have more than max+1 either');
  assert.equal(verify(granted([{}, {}, {}, { baseOnly: true }, { resolutionOnly: true, conflicted: [] }]), w).ok, true, 'uncounted rounds are never capped');
  assert.deepEqual(verify(granted([{}, {}]), w), { ok: true, granted: [] });
});

test('verifyOwnerGrants: a non-finite max_rounds skips the cap rules but still verifies every round that carries a grant', () => {
  const w = ownerWorld();
  const none = granted([{}, {}, {}, {}, {}], { max: Infinity });
  assert.equal(verify(none, w).ok, true, 'nothing is capped');
  const g = w.grant({ k: 2, at: head('2') });
  const withGrant = granted([{}, { head: head('2'), ownerGrant: g.ownerGrant }], { max: Infinity });
  assert.equal(verify(withGrant, w).ok, true);
  const forged = granted([{}, { head: head('2'), ownerGrant: { grantId: 'f'.repeat(16), k: 2, quote: 'extra round' } }], { max: Infinity });
  assert.match(verify(forged, w).problems.join(), CANNOT);
  const saved = JSON.parse(JSON.stringify(forged)); // Infinity is written as null
  assert.equal(saved.maxRounds, null);
  assert.match(verify(saved, w).problems.join(), CANNOT);
});

test('verifyOwnerGrants: a round at max+1 without an admission field ran as an ordinary round when the state ran under a higher cap, also after the lowered cap was saved; a past approval clears it (#923)', () => {
  // failure caught: a legacy round 3 that was ordinary under cap 3 passes review-complete and the final gate as the automatic extra round once review.max_rounds is lowered to 2
  const w = ownerWorld();
  assert.equal(verify(granted([{}, {}, {}], { max: 2 }), w, { maxRounds: 2 }).ok, true, 'control: a state that never ran under a higher cap keeps the legacy automatic extra round');
  const legacy = granted([{}, {}, {}], { max: 3 });
  const refused = verify(legacy, w, { maxRounds: 2 });
  assert.equal(refused.ok, false);
  assert.match(refused.problems.join('; '), /round 3: .*ran as an ordinary round under a higher cap and carries no owner grant; .*round-request --pr \d+ --past.*past-round-grant/);
  const saved = lowerCapTo(legacy, 2);
  assert.deepEqual([saved.maxRounds, saved.capLoweredFrom], [2, 3]);
  assert.equal(lowerCapTo(saved, 2).capLoweredFrom, 3, 'kept');
  assert.equal(lowerCapTo({ ...saved, capLoweredFrom: 4 }, 2).capLoweredFrom, 4, 'the highest earlier cap is kept');
  assert.equal(verify(saved, w, { maxRounds: 2 }).ok, false, 'the distinction survives the save that lowers the stored cap');
  const approved = w.grant({ k: 3, at: head('1'), prompt: 'approve round', past: true });
  const cleared = verify(granted([{}, {}, { ownerGrant: approved.ownerGrant }], { max: 3 }), w, { maxRounds: 2 });
  assert.equal(cleared.ok, true, JSON.stringify(cleared));
  assert.deepEqual(cleared.granted.map((x) => [x.n, x.k, x.past]), [[3, 3, true]]);
  const normal = verify(granted([{ admission: 'normal' }, { admission: 'normal' }, { admission: 'normal' }], { max: 3 }), w, { maxRounds: 2 });
  assert.match(normal.problems.join('; '), /round 3: .*past-round-grant/, 'a round admitted normal under the old cap names the same remedy');
});

test('verifyOwnerGrants: the configured cap is authoritative - a state whose maxRounds is null or larger cannot switch the cap rules off', () => {
  const w = ownerWorld();
  const three = [{ admission: 'normal' }, { admission: 'normal' }, { admission: 'normal' }];
  const forgedNull = JSON.parse(JSON.stringify(granted(three, { max: 1 })));
  forgedNull.maxRounds = null;
  assert.equal(verify(forgedNull, w).ok, true, 'without the configured cap a hand-built state is believed (the fallback)');
  const withCap = verify(forgedNull, w, { maxRounds: 1 });
  assert.equal(withCap.ok, false);
  assert.match(withCap.problems.join('; '), /round 3: .*past review\.max_rounds \(1\)/);
  const looser = granted(three, { max: 5 });
  const r = verify(looser, w, { maxRounds: 1 });
  assert.equal(r.ok, false, 'a state that records a larger cap is still judged against the configured one: round 3 is past it');
  assert.match(r.problems.join('; '), /round 3: .*past review\.max_rounds \(1\)/);
  assert.equal(verify(granted([{ admission: 'normal' }], { max: 5 }), w, { maxRounds: 1 }).ok, true, 'a larger stored cap is no problem by itself (#923)');
  const nonInt = granted([{ admission: 'normal' }], { max: 5 });
  nonInt.maxRounds = 2.5;
  assert.match(verify(nonInt, w, { maxRounds: 3 }).problems.join('; '), /the cap cannot be trusted/);
  assert.equal(verify(granted(three, { max: 1 }), w, { maxRounds: 1 }).ok, false, 'matching caps: counted round 3 is past max+1 and needs a grant');
  const ok = granted([{ admission: 'normal' }, { admission: 'auto-extra' }], { max: 1 });
  assert.equal(verify(ok, w, { maxRounds: 1 }).ok, true, 'a genuine state under the same cap still passes');
  assert.equal(verify(granted([{ admission: 'normal' }, { admission: 'normal' }], { max: 1 }), w, { maxRounds: 1 }).ok, false, 'normal at max+1 still fails');
});

// reviewCheck itself: the same verification, with the quote in the detail and no owner-merge item.
function gateRoot(state) {
  const root = mkdtempSync(join(tmpdir(), 'gate-root-'));
  saveState(root, state);
  return root;
}
const reviewOf = (state, w, over = {}) => reviewCheck({
  root: gateRoot(state), config: {}, pr: PR, repo: REPO, diff: () => ({ ok: true, files: [f('src/a.js')] }), hash: 'h', hashError: null, ownerGo: { home: w.home }, ...over,
});

test('final gate review: a genuine owner grant passes and shows the owner\'s words, and is never an owner-merge item', () => {
  const w = ownerWorld();
  const g = w.grant({ k: 4, at: head('4'), prompt: 'extra round #12' });
  const state = granted([{ admission: 'normal' }, { admission: 'normal' }, { admission: 'auto-extra' }, { head: head('4'), ownerGrant: g.ownerGrant }]);
  const r = reviewOf(state, w);
  assert.equal(r.ok, true, r.detail);
  assert.match(r.detail, /review valid for content h; owner-granted round 4: "extra round #12"/);
  assert.equal(r.ownerMerge, undefined, 'a round grants no merge authority');
  assert.equal(r.ownerItems, undefined);
});

// #472: a click captured at the hook whose result entry has landed since (the 2.1.323 write order), as the merge dry run's gate would find it next to a review grant. The transcript is shifted to
// "now" so the typed grant (written at the real time) and the click share one clock; the pointer is written by hand (the hook is the only real writer). It lives in the temp account home's config
// folder, like the grant transcripts of ownerWorld.
function flushedPendingClick(home) {
  const [prompt, use, result] = readFileSync(new URL('./fixtures/click/2.1.323/genuine-click.jsonl', import.meta.url), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const shift = Date.now() - 5000 - Date.parse(result.timestamp);
  for (const e of [prompt, use, result]) e.timestamp = new Date(Date.parse(e.timestamp) + shift).toISOString();
  const parts = mergeAsk({ repo: REPO, pr: 77, closing: mergeRequest(77, head('1'), 'abcdef012345', REPO) });
  const issued = issueAsk({ ...parts, home, now: () => Date.parse(use.timestamp) - 10000 });
  assert.ok(issued.askId, JSON.stringify(issued));
  const dialog = issued.questions[0];
  const block = use.message.content.find((b) => b.type === 'tool_use');
  block.input = { questions: [dialog] };
  result.toolUseResult = { ...result.toolUseResult, questions: [structuredClone(dialog)], answers: { [dialog.question]: 'Merge' } };
  result.message.content[0].content = `Your questions have been answered: "${dialog.question}"="Merge". You can now continue with these answers in mind.`;
  mkdirSync(join(home, '.claude', 'projects', '-repo'), { recursive: true });
  const file = join(home, '.claude', 'projects', '-repo', 'click.jsonl');
  writeFileSync(file, `${[prompt, use, result].map((e) => JSON.stringify(e)).join('\n')}\n`);
  const clickId = createHash('sha256').update(`${use.sessionId}|${block.id}|${issued.askId}`).digest('hex').slice(0, 16);
  const pending = { v: 1, askId: issued.askId, clickId, session: use.sessionId, toolUseId: block.id, transcriptPath: file, cwd: '/work/app', hookLayersSha256: null, capturedAt: result.timestamp };
  writeFileSync(join(asksDir(home), `${issued.askId}.${clickId}.pending`), `${JSON.stringify(pending)}\n`);
  return { askId: issued.askId, clickId };
}
const snapshotOf = (dir) => Object.fromEntries(readdirSync(dir, { recursive: true }).sort().map((n) => { try { return [n, readFileSync(join(dir, n), 'utf8')]; } catch { return [n, null]; } }));

test('the merge dry run\'s gate path writes nothing: reviewCheck readOnly leaves the whole owner-go folder as it was (bytes and listing) and the grant still verifies; the same call without readOnly settles', () => {
  const w = ownerWorld();
  const g = w.grant({ k: 4, at: head('4'), prompt: 'extra round #12' });
  const click = flushedPendingClick(w.home);
  const state = granted([{ admission: 'normal' }, { admission: 'normal' }, { admission: 'auto-extra' }, { head: head('4'), ownerGrant: g.ownerGrant }]);
  const before = snapshotOf(ownerGoDir(w.home));
  const dry = reviewOf(state, w, { readOnly: true, ownerGo: { home: w.home, settle: true } });
  assert.equal(dry.ok, true, dry.detail);
  assert.match(dry.detail, /owner-granted round 4/);
  assert.deepEqual(snapshotOf(ownerGoDir(w.home)), before, 'nothing under owner-go changed');
  const settled = join(asksDir(w.home), `${click.askId}.${click.clickId}.settled`);
  assert.equal(existsSync(settled), false);
  const live = reviewOf(state, w, { readOnly: false, ownerGo: { home: w.home, settle: true } });
  assert.equal(live.ok, true, live.detail);
  assert.equal(existsSync(settled), true, 'the control settles the pending click');
});

test('final gate review: the quote in the detail is clipped to 100 characters', () => {
  const w = ownerWorld();
  const g = w.grant({ k: 3, at: head('3'), prompt: `extra round${' please'.repeat(20)}` });
  const r = reviewOf(granted([{ admission: 'normal' }, { admission: 'normal' }, { head: head('3'), ownerGrant: g.ownerGrant }]), w);
  assert.equal(r.ok, true, r.detail);
  const shown = /owner-granted round 3: "([^"]*)"/.exec(r.detail)[1];
  assert.ok(shown.length <= 101 && shown.endsWith('\u2026'), shown);
});

test('final gate review: the configured review.max_rounds is the cap - a state with maxRounds null and ordinary rounds past it fails', () => {
  const w = ownerWorld();
  const state = JSON.parse(JSON.stringify(granted([{ admission: 'normal' }, { admission: 'normal' }, { admission: 'normal' }], { max: 1 })));
  state.maxRounds = null;
  assert.equal(reviewOf(state, w).ok, true, 'a config without review.max_rounds falls back to the state');
  const r = reviewOf(state, w, { config: { review: { max_rounds: 1 } } });
  assert.equal(r.ok, false);
  assert.match(r.detail, /past review\.max_rounds \(1\)/);
});

test('final gate review: a state stored under a higher cap than the configured review.max_rounds is judged against the configured cap; a missing stored cap still cannot be trusted', () => {
  const w = ownerWorld();
  const cfg = { config: { review: { max_rounds: 2 } } };
  const lowered = reviewOf(granted([{ admission: 'normal' }], { max: 3 }), w, cfg);
  assert.equal(lowered.ok, true, 'a state created under max_rounds 3 passes after the config was lowered to 2 (#923)');
  const past = reviewOf(granted([{ admission: 'normal' }, { admission: 'normal' }, { admission: 'normal' }], { max: 3 }), w, cfg);
  assert.equal(past.ok, false, 'its 3rd round is past the NEW limit and admitted as normal');
  assert.match(past.detail, /past review\.max_rounds \(2\)/);
  const missing = granted([{ admission: 'normal' }], { max: 2 });
  missing.maxRounds = null;
  const r = reviewOf(missing, w, cfg);
  assert.equal(r.ok, false);
  assert.match(r.detail, /the review state records maxRounds null, not within the configured review\.max_rounds \(2\): the cap cannot be trusted/);
  assert.equal(reviewOf(granted([{ admission: 'normal' }], { max: 2 }), w, cfg).ok, true, 'a matching cap passes');
});

test('final gate review: a forged grant, a round past max+1 with none, or a wrong admission fails review', () => {
  const w = ownerWorld();
  const forged = granted([{ admission: 'normal' }, { admission: 'normal' }, { admission: 'auto-extra' }, { head: head('4'), ownerGrant: { grantId: 'f'.repeat(16), k: 4, quote: 'extra round' } }]);
  const a = reviewOf(forged, w);
  assert.equal(a.ok, false);
  assert.match(a.detail, CANNOT);
  assert.equal(reviewOf(granted([{}, {}, {}, {}]), w).ok, false);
  assert.equal(reviewOf(granted([{ admission: 'normal' }, { admission: 'normal' }, { admission: 'owner' }]), w).ok, false);
  assert.equal(reviewOf(granted([{}, {}, {}]), w).ok, true, 'legacy state, within max+1');
});

test('isDocsOnly: markdown under an app/ or pages/ route directory is code, dot-directory docs are not docs', () => {
  assert.equal(isDocsOnly([f('src/app/page.md')]), false);
  assert.equal(isDocsOnly([f('pages/landing.md')]), false);
  assert.equal(isDocsOnly([f('README.md'), f('.windsurf/rules/x.md')]), false);
  assert.equal(isDocsOnly([f('AGENTS.override.md')]), false);
  assert.equal(isDocsOnly([f('docs/agent-guide/prod-ledger.md')]), true);
});

// ---- merge queue: no catch-up for a PR that is behind -----------------------------------------------------------------

test('P final-gate on a behind PR: queue on => gate ok; queue off => behind-base as today', () => {
  // GitHub says BEHIND.
  const off = scenario({ gh: { mergeStateStatus: 'BEHIND' } });
  assertOnlyFails(off.gate(), 'pr-open', /behind-base/);
  const on = scenario({ gh: { mergeStateStatus: 'BEHIND', queue: true } });
  const r = on.gate();
  assert.equal(r.code, 0, r.stdout);
  assert.equal(named(r.json, 'pr-open').ok, true);
  assert.ok(on.fake.lines().some((l) => l.startsWith('api graphql')), 'the queue was read live');

  // The base moved past the branch although GitHub says CLEAN: same answer.
  const moved = (queue) => {
    const s = scenario({ gh: { mergeStateStatus: 'CLEAN', queue } });
    s.repo.git(['checkout', '-q', 'main']);
    s.repo.write('other.txt', 'later\n');
    s.repo.commit('main moves on');
    s.repo.git(['checkout', '-q', 'agent/feature']);
    return s.gate();
  };
  assert.match(named(moved(false).json, 'pr-open').detail, /behind-base/);
  assert.equal(moved(true).code, 0);
});

test('P final-gate: a queue state GitHub cannot answer fails closed (queue-state), never a pass or "queue off"', () => {
  const s = scenario({ gh: { mergeStateStatus: 'BEHIND', queue: 'error' } });
  const r = s.gate();
  assert.equal(r.code, 1, r.stdout);
  assert.equal(r.json.ok, false);
  assert.match(named(r.json, 'queue-state').detail, /merge queue/i);
  assert.equal(named(r.json, 'queue-state').ok, false);
  // The unreadable read does not switch the behind-base refusal off.
  assert.match(named(r.json, 'pr-open').detail, /behind-base/);
});

test('P final-gate: queue on does not change the other checks (a red CI still fails)', () => {
  const s = scenario({ gh: { mergeStateStatus: 'BEHIND', queue: true, ci: [{ name: 'ci', state: 'FAILURE', bucket: 'fail' }] } });
  const r = s.gate();
  assert.equal(r.code, 1, r.stdout);
  assert.deepEqual(r.json.failed, ['ci']);
});

test('final gate review: an owner deferral of an accepted fix is an owner-merge item whose line names who accepted it', () => {
  const w = ownerWorld();
  const deferred = (id, accepted) => ({
    id, source: 'codex', fingerprint: `fp-${id}`, bucket: 'BLOCKING', category: 'security', title: `T ${id}`, file: 'src/a.js', line: 1, detail: 'd', implemented: false,
    followupIssue: `https://github.com/acme/widgets/issues/${id.slice(-1)}`,
    final: { decision: 'FOLLOW-UP', by: accepted === 'cache' ? 'cache' : 'owner', needsHuman: false, reason: 'later', ownerQuote: `${id}: follow-up`, ruledAt: 'now', overruled: { decision: 'ACCEPT', by: accepted, needsHuman: false, reason: 'r' }, ownerDeferral: { accepted, ruledAt: 'now' } },
  });
  const state = granted([{ items: [deferred('R1-B1', 'judge'), deferred('R1-B2', 'arbiter'), deferred('R1-B3', 'cache')] }]);
  const r = reviewOf(state, w);
  assert.equal(r.ok, true, r.detail);
  assert.match(r.detail, /3 owner-ruled item\(s\), owner-merge: /);
  assert.match(r.detail, /R1-B1 "R1-B1: follow-up" \(defers judge ACCEPT, not fixed\)/);
  assert.match(r.detail, /R1-B2 "R1-B2: follow-up" \(defers arbiter ACCEPT, not fixed\)/);
  assert.match(r.detail, /R1-B3 "R1-B3: follow-up" \(defers cache ACCEPT, not fixed\)/);
  assert.equal(r.ownerMerge, 3, 'each deferral is an owner-merge item');
});
