import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createTmpRepo } from './helpers/tmprepo.mjs';
import { createFakeGh, createFakeCodex, fullProtection, pipelineYml, REPO_VIEW } from './helpers/fakegh-env.mjs';
import { addRound, emptyState, saveState } from '../pipeline/lib/state.mjs';
import { MARKERS, readyLine } from '../pipeline/lib/render.mjs';
import { applyCheckpoint, decodeRecord, emptyRecord, encodeRecord } from '../pipeline/lib/run-record.mjs';
import { assertExit } from './helpers/assert-exit.mjs';
import { LABELS } from '../pipeline/commands/labels.mjs';
import { GITHUB_ACTIONS_APP_ID, foreignPins, readCurrentProtection, unpinnedChecks } from '../pipeline/commands/protect.mjs';
import { GhError } from '../pipeline/lib/proc.mjs';
import { claimVerdict } from '../pipeline/lib/issue-claim.mjs';
import { defuseMarkdown } from '../pipeline/lib/codex.mjs';

const bin = join(dirname(fileURLToPath(import.meta.url)), '..', 'pipeline', 'bin', 'pipeline.mjs');

function repoWith(enforcement = 'github', checks) {
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', pipelineYml(enforcement, checks));
  repo.commit('init');
  return repo;
}

// Spawns the real CLI inside `repo` against a fake gh. The caller's own PIPELINE_* switches are scrubbed
// so a developer running these inside a pipeline session cannot change the outcome.
function cli(args, { repo, fake, env = {} }) {
  const base = { ...process.env, ...fake.env, ...env };
  if (!('PIPELINE_OFF' in env)) delete base.PIPELINE_OFF;
  if (!('PIPELINE_ADMIN' in env)) delete base.PIPELINE_ADMIN;
  const r = spawnSync(process.execPath, [bin, ...args], { cwd: repo.dir, env: base, encoding: 'utf8' });
  return { code: r.status, json: r.stdout ? JSON.parse(r.stdout) : null, stdout: r.stdout, stderr: r.stderr };
}

const REPO = { match: '^repo view', stdoutJson: REPO_VIEW };
const ME = { match: '^api user', stdout: 'me\n' };

// ---- labels ---------------------------------------------------------------------------------

test('labels ensure: creates missing labels, edits mismatched ones, leaves correct ones alone', () => {
  const repo = repoWith();
  const fake = createFakeGh([
    {
      match: '^label list',
      stdoutJson: [
        { name: 'needs-human', color: 'b60205', description: 'Waiting for the owner' },
        { name: 'awaiting-review', color: 'ffffff', description: 'Cross-model review pending (Codex unavailable)' },
        { name: 'Pipeline-Pause', color: '5319E7', description: 'Open issue with this label pauses all agent merges' },
        { name: 'agent-build', color: '1d76db', description: 'old description' },
        { name: 'unrelated', color: '000000', description: 'not ours' },
      ],
    },
    { match: '^label (create|edit) ', code: 0 },
  ]);
  const r = cli(['labels', 'ensure'], { repo, fake });
  assertExit(r, 0);
  assert.equal(r.json.ok, true);
  assert.deepEqual(r.json.unchanged.sort(), ['needs-human', 'pipeline-pause']);
  assert.deepEqual(r.json.updated.sort(), ['agent-build', 'awaiting-review']);
  assert.deepEqual(r.json.created.sort(), ['agent-collected', 'agent-suggestion', 'human-approved', 'in-progress', 'pipeline-blocked', 'pipeline-recheck', 'pipeline-rollback', 'test-change-approved']);
  const lines = fake.lines();
  assert.ok(lines.includes('label create pipeline-blocked --color d93f0b --description Verify could not be made green'));
  assert.ok(lines.includes('label edit awaiting-review --color fbca04 --description Cross-model review pending (Codex unavailable)'));
  assert.ok(lines.includes('label edit agent-build --color 1d76db --description Ask the pipeline to build this'));
  assert.ok(!lines.some((l) => /label (create|edit) (needs-human|pipeline-pause|unrelated)/i.test(l)));
});

test('labels ensure: a second run is a no-op once everything matches', () => {
  const repo = repoWith();
  const all = [
    ['needs-human', 'b60205', 'Waiting for the owner'],
    ['awaiting-review', 'fbca04', 'Cross-model review pending (Codex unavailable)'],
    ['pipeline-blocked', 'd93f0b', 'Verify could not be made green'],
    ['pipeline-pause', '5319e7', 'Open issue with this label pauses all agent merges'],
    ['pipeline-rollback', 'b60205', 'Production was rolled back; merges paused'],
    ['agent-suggestion', '0e8a16', 'Follow-up idea from the review loop'],
    ['agent-build', '1d76db', 'Ask the pipeline to build this'],
    ['agent-collected', 'cccccc', 'Set-aside finding, closed on purpose; reopen it if it really happens'],
    ['human-approved', '0e8a16', 'Owner approved this head (hard-stop)'],
    ['test-change-approved', '0e8a16', 'Owner approved a test change'],
    ['in-progress', 'fef2c0', 'Being built: picks skip it (a merge closes it; the sweep clears a closed-unmerged PR within ~6 h)'],
    ['pipeline-recheck', 'c5def5', 'Added and removed by review-complete to re-run the guards'],
  ].map(([name, color, description]) => ({ name, color, description }));
  const fake = createFakeGh([{ match: '^label list', stdoutJson: all }]);
  const r = cli(['labels', 'ensure'], { repo, fake });
  assertExit(r, 0);
  assert.deepEqual([r.json.created, r.json.updated], [[], []]);
  assert.equal(r.json.unchanged.length, 12);
  assert.ok(r.json.unchanged.includes('pipeline-recheck'));
  assert.equal(fake.calls().length, 1);
});

test('labels ensure: a create that hits "already exists" falls back to an edit', () => {
  const repo = repoWith();
  const fake = createFakeGh([
    { match: '^label list', stdoutJson: [] },
    { match: '^label create needs-human', code: 1, stderr: 'label with name "needs-human" already exists' },
    { match: '^label (create|edit) ', code: 0 },
  ]);
  const r = cli(['labels', 'ensure'], { repo, fake });
  assertExit(r, 0);
  assert.ok(r.json.updated.includes('needs-human'));
  assert.ok(fake.lines().includes('label edit needs-human --color b60205 --description Waiting for the owner'));
});

test('LABELS includes pipeline-recheck (the label review-complete adds and removes to re-run the guards)', () => {
  const l = LABELS.find((x) => x.name === 'pipeline-recheck');
  assert.ok(l, 'pipeline-recheck is ensured');
  assert.equal(l.color, 'c5def5');
});

test('labels: anything other than "ensure" is a usage error; a gh failure is exit 3', () => {
  const repo = repoWith();
  assertExit(cli(['labels'], { repo, fake: createFakeGh([]) }), 2);
  assertExit(cli(['labels', 'delete'], { repo, fake: createFakeGh([]) }), 2);
  const r = cli(['labels', 'ensure'], { repo, fake: createFakeGh([{ match: '.', code: 1, stderr: 'HTTP 401' }]) });
  assertExit(r, 3);
  assert.equal(r.json.ok, false);
});

// ---- issues claim -----------------------------------------------------------------------------

const ref = (number, repo = 'widgets', owner = 'acme') => ({ number, repository: { name: repo, owner: { login: owner } } });

test('issues claim: labels each issue the PR closes in-progress, skips another repository\'s issue', () => {
  // failure caught: two terminals build the same issue because the claim never reached it (or a cross-repo reference got the label on the wrong repo)
  const repo = repoWith();
  const fake = createFakeGh([
    REPO,
    { match: '^pr view 12 --json closingIssuesReferences', stdoutJson: { closingIssuesReferences: [ref(170), ref(171), ref(5, 'other')] } },
    { match: '^issue edit ', code: 0 },
  ]);
  const r = cli(['issues', 'claim', '--pr', '12'], { repo, fake });
  assertExit(r, 0);
  assert.deepEqual(r.json, { ok: true, claimed: [170, 171], warnings: [] });
  assert.deepEqual(fake.lines().filter((l) => l.startsWith('issue edit')), ['issue edit 170 --add-label in-progress', 'issue edit 171 --add-label in-progress']);
});

test('issues claim: a gh failure is a warning and exit 0, never a stop', () => {
  // failure caught: a missing label or a GitHub hiccup fails the build step that runs right after the PR is created
  const repo = repoWith();
  const fake = createFakeGh([
    REPO,
    { match: '^pr view 12 --json closingIssuesReferences', stdoutJson: { closingIssuesReferences: [ref(170), ref(171)] } },
    { match: '^issue edit 170 ', code: 1, stderr: "'in-progress' not found" },
    { match: '^issue edit 171 ', code: 0 },
  ]);
  const r = cli(['issues', 'claim', '--pr', '12'], { repo, fake });
  assertExit(r, 0);
  assert.deepEqual(r.json.claimed, [171]);
  assert.equal(r.json.warnings.length, 1);
  assert.match(r.json.warnings[0], /issue #170.*labels ensure/);
  const unreadable = cli(['issues', 'claim', '--pr', '12'], { repo, fake: createFakeGh([REPO, { match: '^pr view', code: 1, stderr: 'HTTP 502' }]) });
  assertExit(unreadable, 0);
  assert.deepEqual(unreadable.json.claimed, []);
  assert.match(unreadable.json.warnings[0], /could not read the issues PR #12 closes/);
});

test('issues claim --pr: a number the body says it closes that GitHub does not list is a warning, never silence (#1231)', () => {
  // failure caught: a stacked PR (or the second number of "Closes #170, #171") claims nothing and says nothing, so the issue stays open to picks
  const body = ['Closes #170, #171', 'Fixes: acme/widgets#172', 'Closes other/repo#5', '```', 'Closes #9', '```'].join('\n');
  const fake = createFakeGh([
    REPO,
    { match: '^pr view 12 --json closingIssuesReferences,body', stdoutJson: { closingIssuesReferences: [ref(170)], body } },
    { match: '^issue edit ', code: 0 },
  ]);
  const r = cli(['issues', 'claim', '--pr', '12'], { repo: repoWith(), fake });
  assertExit(r, 0);
  assert.deepEqual(r.json.claimed, [170]);
  assert.equal(r.json.warnings.length, 1);
  assert.match(r.json.warnings[0], /says it closes #171, #172, but .*`P issues claim --issue 171,172`/);
});

// ---- issues claim --issue (#1230) ---------------------------------------------------------
const startIssue = (number, { state = 'OPEN', labels = [], events = [] } = {}) => ({
  match: `ClaimStart.* number=${number}$`,
  stdoutJson: { data: { repository: { issueOrPullRequest: { __typename: 'Issue', state, labels: { nodes: labels.map((name) => ({ name })) }, timelineItems: { pageInfo: { hasPreviousPage: false }, nodes: events } } } } },
});
const COMMENT_POST = { match: '^api -X POST repos/acme/widgets/issues/\\d+/comments', stdoutJson: { id: 9, html_url: 'https://x/9' } };
const writes = (fake) => fake.lines().filter((l) => l.startsWith('issue edit') || l.startsWith('api -X'));

test('issues claim --issue: an issue another session holds (or a closed one, or no issue) claims NOTHING', () => {
  // failure caught: a second terminal builds an issue that is already being built; or half a list is claimed and left labelled by a session that then stops
  const held = { createdAt: '2026-12-01T08:00:00Z', actor: { login: 'alice' }, label: { name: 'in-progress' } };
  const fake = createFakeGh([REPO, startIssue(170, { labels: ['In-Progress'], events: [held] }), startIssue(171), { match: '^issue edit ', code: 0 }, COMMENT_POST]);
  const r = cli(['issues', 'claim', '--issue', '171,170'], { repo: repoWith(), fake });
  assertExit(r, 1);
  assert.deepEqual([r.json.ok, r.json.error, r.json.free], [false, 'already-claimed', [171]]);
  assert.deepEqual(r.json.taken, [{ issue: 170, by: 'alice', at: '2026-12-01T08:00:00Z' }]);
  assert.match(r.json.message, /another session is building it, unless this session/);
  assert.deepEqual(writes(fake), []);
  const shut = createFakeGh([REPO, startIssue(171), startIssue(172, { state: 'CLOSED' }),
    { match: 'ClaimStart.* number=173$', stdoutJson: { data: { repository: { issueOrPullRequest: { __typename: 'PullRequest' } } } } },
    { match: 'ClaimStart.* number=999$', code: 1, stderr: 'gh: Could not resolve to an issue or pull request with the number of 999.' }]);
  const n = cli(['issues', 'claim', '--issue', '171,172,173,999'], { repo: repoWith(), fake: shut });
  assertExit(n, 1);
  assert.deepEqual([n.json.error, n.json.issues.map((i) => i.issue)], ['not-open', [172, 173, 999]]);
  assert.deepEqual(writes(shut), []);
  // a mixed refusal names both reasons: a controller that goes on past its OWN claim must still see the wrong number and the unclaimed one (R1-B4)
  const mixed = createFakeGh([REPO, startIssue(170, { labels: ['in-progress'], events: [held] }), startIssue(171), startIssue(172, { state: 'CLOSED' }), { match: '^issue edit ', code: 0 }, COMMENT_POST]);
  const m = cli(['issues', 'claim', '--issue', '170,172,171'], { repo: repoWith(), fake: mixed });
  assertExit(m, 1);
  assert.deepEqual([m.json.error, m.json.notOpen?.map((i) => i.issue), m.json.free], ['already-claimed', [172], [171]]);
  assert.match(m.json.message, /#172 is not an open issue/);
  assert.match(m.json.message, /#171 was not claimed: run the command again/);
  assert.deepEqual(writes(mixed), []);
  // another terminal claims #170 after this call first read it and before its add (R1-B1)
  const late = createFakeGh([REPO, startIssue(171), startIssue(173),
    { match: 'ClaimStart.* number=170$', stdoutJsonSeq: [startIssue(170).stdoutJson, startIssue(170, { labels: ['in-progress'], events: [held] }).stdoutJson] },
    { match: '^issue edit ', code: 0 }, COMMENT_POST]);
  const l = cli(['issues', 'claim', '--issue', '171,170,173'], { repo: repoWith(), fake: late });
  assertExit(l, 1);
  assert.deepEqual([l.json.error, l.json.taken.map((i) => i.issue), l.json.claimed, l.json.free], ['already-claimed', [170], [171], [173]]);
  assert.match(l.json.message, /already labelled #171/);
  assert.deepEqual(writes(late).map((w) => w.split(' --input')[0]), ['issue edit 171 --add-label in-progress', 'api -X POST repos/acme/widgets/issues/171/comments']);
  // a malformed list must not be read as a shorter one (2147483648 is past GraphQL's Int: the rest of the list must not be claimed, R1-B6)
  const none = createFakeGh([]);
  for (const bad of [['--issue', '170,x'], ['--issue', '170,2147483648'], ['--issue', '0'],['--issue', '170,170'], ['--issue', Array.from({ length: 21 }, (_, i) => i + 1).join(',')], ['--issue', '170', '--pr', '12'], []]) {
    assertExit(cli(['issues', 'claim', ...bad], { repo: repoWith(), fake: none }), 2);
  }
  assert.equal(none.calls().length, 0);
});

// The read behind `maybeFixed` / `fold`, made after the claim. An empty body and no cross-reference: nothing is found and nothing else is read.
const history = (number, { body = '', createdAt = '2026-01-01T00:00:00Z', sources = [] } = {}) => ({
  match: `ClaimHistory.* number=${number}$`,
  stdoutJson: { data: { repository: { issue: { body, createdAt, timelineItems: { nodes: sources.map((source) => ({ source })) } } } } },
});
const xref = (number, { merged = true, mergedAt = '2026-12-01T00:00:00Z', repo = 'acme/widgets' } = {}) => ({ number, merged, mergedAt, repository: { nameWithOwner: repo } });
const claimable = (number) => [REPO, startIssue(number), { match: '^issue edit ', code: 0 }, COMMENT_POST];
// The claimed repository's commit list of one file, as GitHub answers it (newest first). `replies`: [sha, whole message].
const commitList = (file, replies) => ({
  match: `^api repos/acme/widgets/commits\\?path=${encodeURIComponent(file)}&since=2026-01-01T00%3A00%3A00\\.000Z&per_page=6$`,
  stdoutJson: replies.map(([sha, message]) => ({ sha, commit: { message } })),
});
const FIX = ['a'.repeat(40), 'fix: a no longer drifts\n\nThe body.'];
const FIXED = { sha: FIX[0], subject: 'fix: a no longer drifts' };

test('issues claim --issue: a merged PR, a default-branch commit on the Location file and an open PR on it are named', () => {
  // failure caught: an issue already fixed (or about to be, by an open PR) is built a second time because the claim says nothing; or, in a
  // fork checkout, a commit that only `origin` (another repository) holds is shown as the fix of this repository's issue
  const repo = repoWith();
  repo.git(['remote', 'add', 'origin', repo.dir]);
  repo.write('src/a.js', 'export const a = 1;\n');
  repo.commit('fix: only in the fork');
  const sources = [xref(40), xref(41, { mergedAt: '2026-12-02T00:00:00Z' }), xref(42, { merged: false }), xref(43, { repo: 'other/widgets' })];
  const fake = createFakeGh([...claimable(170), history(170, { body: 'Detail.\n\nLocation: `src/a.js:3`\n', sources }),
    commitList('src/a.js', [FIX]),
    { match: '^api repos/acme/widgets/pulls\\?state=open', stdoutJson: [{ number: 12 }] },
    { match: '^api repos/acme/widgets/pulls/12/files', stdoutJson: [{ filename: 'src/a.js' }] }]);
  const r = cli(['issues', 'claim', '--issue', '170'], { repo, fake });
  assertExit(r, 0);
  assert.deepEqual(r.json, {
    ok: true, claimed: [170],
    maybeFixed: [{ issue: 170, prs: [41, 40], commits: [FIXED] }],
    fold: [{ issue: 170, prs: [12] }], warnings: [],
  });
});

test('issues claim --issue: a Location path with an @ in it, as a follow-up issue body holds it, is still found', () => {
  // failure caught: the filed body defuses every @ with a zero-width space, so packages/@scope/... matches no commit and no open PR
  const body = defuseMarkdown('Location: `packages/@scope/widget.js:3`\n');
  const fake = createFakeGh([...claimable(170), history(170, { body }),
    commitList('packages/@scope/widget.js', [FIX]),
    { match: '^api repos/acme/widgets/pulls\\?state=open', stdoutJson: [{ number: 12 }] },
    { match: '^api repos/acme/widgets/pulls/12/files', stdoutJson: [{ filename: 'packages/@scope/widget.js' }] }]);
  const r = cli(['issues', 'claim', '--issue', '170'], { repo: repoWith(), fake });
  assertExit(r, 0);
  assert.deepEqual(r.json.maybeFixed, [{ issue: 170, prs: [], commits: [FIXED] }]);
  assert.deepEqual(r.json.fold, [{ issue: 170, prs: [12] }]);
});

test('issues claim --issue: the PR whose review filed the issue is not named as its fix', () => {
  // failure caught: every issue the pipeline filed itself warns "maybe fixed" by the PR it came from, so the warning is ignored when it is real
  const body = '<!-- claude-pipeline:followup pr=40 fp=abc -->\n\nLocation: `src/a.js:3`\n';
  const fake = createFakeGh([...claimable(170), history(170, { body, sources: [xref(40), xref(41)] }),
    commitList('src/a.js', [['b'.repeat(40), 'feat: the reviewed change (#40)\n\nThe body.'], ['c'.repeat(40), `feat: ${'a long title '.repeat(16)}(#40)`], FIX]),
    { match: '^api repos/acme/widgets/pulls\\?state=open', stdoutJson: [] }]);
  const r = cli(['issues', 'claim', '--issue', '170'], { repo: repoWith(), fake });
  assertExit(r, 0);
  assert.deepEqual(r.json.maybeFixed, [{ issue: 170, prs: [41], commits: [FIXED] }]);
});

test('issues claim --issue: a hostile Location line reaches no GitHub call, and a GitHub error leaves the claim standing', () => {
  // failure caught: untrusted issue text walks out of the path or adds a query parameter, or a failed hint read refuses or undoes the claim
  for (const hostile of ['../x', ':(top)x', '-x']) {
    const fake = createFakeGh([...claimable(170), history(170, { body: `Location: \`${hostile}:1\`\n` })]);
    const r = cli(['issues', 'claim', '--issue', '170'], { repo: repoWith(), fake });
    assertExit(r, 0);
    assert.deepEqual(r.json, { ok: true, claimed: [170], warnings: [] }, hostile);
    assert.ok(!fake.lines().some((l) => /\/(pulls|commits)\b/.test(l)), hostile);
  }
  const noList = createFakeGh([...claimable(170), history(170, { body: 'Location: `src/a&sha=x.js`\n', sources: [xref(41)] }),
    { match: '^api repos/acme/widgets/commits\\?path=src%2Fa%26sha%3Dx\\.js&', code: 1, stderr: 'HTTP 502' },
    { match: '^api repos/acme/widgets/pulls\\?state=open', stdoutJson: [] }]);
  const half = cli(['issues', 'claim', '--issue', '170'], { repo: repoWith(), fake: noList });
  assertExit(half, 0);
  assert.deepEqual(half.json.maybeFixed, [{ issue: 170, prs: [41], commits: [] }]);
  assert.match(half.json.warnings.join('\n'), /could not read the commits that change the file of issue #170: HTTP 502/);
  const down = createFakeGh([...claimable(170), { match: 'ClaimHistory', code: 1, stderr: 'HTTP 502' }]);
  const w = cli(['issues', 'claim', '--issue', '170'], { repo: repoWith(), fake: down });
  assertExit(w, 0);
  assert.deepEqual(w.json.claimed, [170]);
  assert.match(w.json.warnings.join('\n'), /could not check whether issue #170 is already fixed/);
  assert.ok(!down.lines().some((l) => l.includes('--remove-label')));
});

test('issues claim --issue: a free issue gets the label, then the marker comment; a GitHub failure is a warning, never a stop', () => {
  // failure caught: a start claim without its marker is never released by the sweep, or a GitHub hiccup stops the build before it starts
  const fake = createFakeGh([REPO, startIssue(170), startIssue(171), history(170), history(171), { match: '^issue edit ', code: 0 }, COMMENT_POST]);
  const r = cli(['issues', 'claim', '--issue', '170,171'], { repo: repoWith(), fake });
  assertExit(r, 0);
  assert.deepEqual(r.json, { ok: true, claimed: [170, 171], warnings: [] });
  assert.deepEqual(writes(fake).map((l) => l.split(' --input')[0]), [
    'issue edit 170 --add-label in-progress', 'api -X POST repos/acme/widgets/issues/170/comments',
    'issue edit 171 --add-label in-progress', 'api -X POST repos/acme/widgets/issues/171/comments',
  ]);
  for (const c of fake.calls().filter((x) => x.argv.includes('POST'))) assert.ok(JSON.parse(c.stdin).body.startsWith('<!-- claude-pipeline:claim-start -->\n'));
  const flaky = createFakeGh([REPO, startIssue(170), { match: 'ClaimStart.* number=171$', code: 1, stderr: 'HTTP 502' }, { match: '^issue edit ', code: 0 },
    { match: '^api -X POST ', code: 1, stderr: 'HTTP 403' }]);
  const w = cli(['issues', 'claim', '--issue', '170,171'], { repo: repoWith(), fake: flaky });
  assertExit(w, 0);
  assert.deepEqual(w.json.claimed, [170]);
  assert.match(w.json.warnings[0], /could not read issue #171/);
  assert.match(w.json.warnings[1], /#170 but could not post the start comment.*hand claim/);
});

// ---- issues sweep (#1229) -----------------------------------------------------------------

const prNode = (number, state, closedAt = null, authorAssociation = 'OWNER', over = {}) => ({ number, state, merged: state === 'MERGED', closedAt, authorAssociation, repository: { nameWithOwner: 'acme/widgets' }, author: { login: 'alice' }, ...over });
const issueNode = (number, prs, labelledAt, labelName = 'in-progress', actor = 'alice') => ({
  number,
  state: 'OPEN',
  closedByPullRequestsReferences: { totalCount: prs.length, nodes: prs },
  labels: { totalCount: 0, nodes: [] }, // as the post-removal read shows it: the label is off
  timelineItems: { pageInfo: { hasPreviousPage: false }, nodes: labelledAt ? [{ createdAt: labelledAt, actor: { login: actor }, label: { name: labelName } }] : [] },
});
// `fresh` maps an issue number to the node the per-issue re-read (right before the removal) answers, `after` the one after the removal; default: the node as listed.
const GQL_ERROR = { errors: [{ message: 'rate limited' }] };
// `viewer`: the sweep's own login (null: `gh api user` fails); `addFails`: issue numbers whose `--add-label` edit fails (HTTP 403).
const sweepWith = (nodes, { fresh = {}, after = {}, viewer = 'sweeper', addFails = [] } = {}) => {
  const repo = repoWith();
  const fake = createFakeGh([
    REPO,
    viewer === null ? { match: '^api user', code: 1, stderr: 'HTTP 502' } : { match: '^api user', stdout: `${viewer}\n` },
    ...addFails.map((n) => ({ match: `^issue edit ${n} --add-label`, code: 1, stderr: 'HTTP 403' })),
    ...nodes.map((n) => ({ match: `ClaimIssue.* number=${n.number}$`, stdoutJsonSeq: [].concat(fresh[n.number] ?? n, after[n.number] ?? n).map((issue) => (issue === GQL_ERROR ? issue : { data: { repository: { issue } } })) })),
    { match: '^api -X POST repos/acme/widgets/issues/\\d+/comments', stdoutJson: { id: 9, html_url: 'https://github.com/acme/widgets/issues/1#issuecomment-9' } },
    { match: 'ClaimSweep', stdoutJson: { data: { repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } } },
    { match: '^issue edit ', code: 0 },
  ]);
  const r = cli(['issues', 'sweep'], { repo, fake });
  const posts = fake.calls().filter((c) => c.argv[1] === '-X' && c.argv[2] === 'POST');
  return { r, edits: fake.lines().filter((l) => l.startsWith('issue edit')), posts: posts.map((c) => ({ route: c.argv[3], body: JSON.parse(c.stdin).body })) };
};
const CLOSED = prNode(50, 'CLOSED', '2026-12-01T10:00:00Z');
const OLD = '2026-11-20T09:00:00Z';
const openPrIn = (nameWithOwner) => ({ __typename: 'PullRequest', state: 'OPEN', repository: { nameWithOwner } });
const mentionedByOpenPr = (node, nameWithOwner = 'acme/widgets') => ({ ...node, mentions: { pageInfo: { hasPreviousPage: false }, nodes: [{ source: openPrIn(nameWithOwner) }] } });

test('issues sweep: releases an issue whose only PR closed unmerged AFTER the label was added (a collaborator\'s PR, a differently capitalised label)', () => {
  // failure caught: a closed-unmerged PR leaves in-progress on the issue forever, so every pick skips it (or a repo whose label is spelled In-Progress is never swept)
  const { r, edits } = sweepWith([issueNode(10, [CLOSED], OLD), issueNode(11, [prNode(51, 'CLOSED', '2026-12-01T10:00:00Z', 'COLLABORATOR')], OLD, 'In-Progress')]);
  assertExit(r, 0);
  assert.deepEqual(r.json, { ok: true, released: [10, 11], kept: [], warnings: [] });
  assert.deepEqual(edits, ['issue edit 10 --remove-label in-progress', 'issue edit 11 --remove-label in-progress']);
});

test('issues sweep: keeps an issue another OPEN PR also closes, one re-claimed after the close, one with no PR, one with a merged PR', () => {
  // failure caught: the sweep steals a live claim (open sibling PR; a fresh hand claim made after the close; a hand claim before any PR)
  const { r, edits } = sweepWith([
    issueNode(11, [CLOSED, prNode(51, 'OPEN')], OLD),
    issueNode(12, [CLOSED], '2026-12-05T09:00:00Z'),
    issueNode(13, [], OLD),
    issueNode(14, [CLOSED, prNode(52, 'MERGED', '2026-12-02T10:00:00Z')], OLD),
  ]);
  assertExit(r, 0);
  assert.deepEqual(r.json.released, []);
  assert.deepEqual(r.json.kept.map((k) => k.issue), [11, 12, 13, 14]);
  assert.match(r.json.kept[0].why, /open pull request/);
  assert.match(r.json.kept[1].why, /after the last pull request closed/);
  assert.match(r.json.kept[2].why, /no pull request/);
  assert.deepEqual(edits, []);
  // an open replacement PR with no closing reference (non-default base, unread keyword) holds the claim when the first PR closes (R1-B2)
  const replaced = sweepWith([mentionedByOpenPr(issueNode(15, [CLOSED], OLD))]);
  assert.deepEqual(replaced.r.json.released, []);
  assert.match(replaced.r.json.kept[0].why, /open pull request mentions it/);
  assert.deepEqual(replaced.edits, []);
  // an outsider's open PR in their OWN repository must not hold the claim for as long as they leave it open (R2-B2)
  assert.deepEqual(sweepWith([mentionedByOpenPr(issueNode(16, [CLOSED], OLD), 'mallory/elsewhere')]).r.json.released, [16]);
});

test('issues sweep: an outside author\'s closed PR never releases a claim (R1-B2/F1); an unreadable closing reference keeps it (R1-B3)', () => {
  // failure caught: any GitHub user opens a PR with `Closes #N` and closes it, and the unattended sweep strips the owner's hand claim; a null reference hides an open PR
  const { r, edits } = sweepWith([
    issueNode(30, [prNode(50, 'CLOSED', '2026-12-01T10:00:00Z', 'NONE')], OLD),
    issueNode(31, [prNode(50, 'CLOSED', '2026-12-01T10:00:00Z', 'FIRST_TIME_CONTRIBUTOR'), prNode(51, 'OPEN', null, 'NONE')], OLD),
    { ...issueNode(32, [CLOSED, null], OLD), closedByPullRequestsReferences: { totalCount: 2, nodes: [CLOSED, null] } },
    issueNode(33, [CLOSED, { ...prNode(53, 'CLOSED'), state: 'DRAFT_UNKNOWN' }], OLD),
  ]);
  assertExit(r, 0);
  assert.deepEqual(r.json.released, []);
  assert.match(r.json.kept[0].why, /owner, a member or a collaborator/);
  assert.match(r.json.kept[2].why, /cannot be read/);
  assert.match(r.json.kept[3].why, /cannot be read/);
  assert.deepEqual(edits, []);
});

test('issues sweep: the issue is read again right before its removal; a replacement PR opened since the listing keeps the claim (R1-B1)', () => {
  // failure caught: a session opens a replacement PR and claims the issue while the sweep works down its list, then the stale listing strips the new claim
  const { r, edits } = sweepWith(
    [issueNode(40, [CLOSED], OLD), issueNode(41, [CLOSED], OLD)],
    { fresh: { 40: issueNode(40, [CLOSED, prNode(60, 'OPEN')], OLD) } },
  );
  assertExit(r, 0);
  assert.deepEqual(r.json.released, [41]);
  assert.equal(r.json.kept[0].issue, 40);
  assert.match(r.json.kept[0].why, /changed since it was listed.*open pull request/);
  assert.deepEqual(edits, ['issue edit 41 --remove-label in-progress']);
});

test('issues sweep: a PR of another repository, or a label added by someone other than the closed PR\'s author, keeps the claim (R2-B1/B2)', () => {
  // failure caught: an owner of some OTHER repo, or a collaborator closing an unrelated PR, makes the sweep strip a hand claim made by a different person
  const { r, edits } = sweepWith([
    issueNode(50, [prNode(50, 'CLOSED', '2026-12-01T10:00:00Z', 'OWNER', { repository: { nameWithOwner: 'other/elsewhere' } })], OLD),
    issueNode(51, [CLOSED], OLD, 'in-progress', 'bob'),
    issueNode(52, [CLOSED], OLD, 'in-progress', null),
    issueNode(53, [prNode(50, 'CLOSED', '2026-12-01T10:00:00Z', 'COLLABORATOR', { author: { login: 'Bob' } })], OLD, 'in-progress', 'bob'),
  ]);
  assertExit(r, 0);
  assert.deepEqual(r.json.released, [53], 'same person (case-insensitively) claimed and closed: released');
  assert.match(r.json.kept[0].why, /of this repository/);
  assert.match(r.json.kept[1].why, /someone other than the author/);
  assert.match(r.json.kept[2].why, /someone other than the author/);
  assert.deepEqual(edits, ['issue edit 53 --remove-label in-progress']);
});

test('issues sweep: the label actor must be the author of the SAME PR that closed after the label (R3-B1)', () => {
  // failure caught: Alice's PR closes Monday, she re-claims Tuesday, Bob's PR for the same issue closes Wednesday; the close time came from Bob's PR and the author from Alice's, so her live claim was stripped
  const alice = prNode(50, 'CLOSED', '2026-12-07T10:00:00Z', 'OWNER', { author: { login: 'alice' } });
  const bob = prNode(51, 'CLOSED', '2026-12-09T10:00:00Z', 'COLLABORATOR', { author: { login: 'bob' } });
  const aliceLate = prNode(52, 'CLOSED', '2026-12-10T10:00:00Z', 'OWNER', { author: { login: 'alice' } });
  const { r, edits } = sweepWith([
    issueNode(60, [alice, bob], '2026-12-08T10:00:00Z', 'in-progress', 'alice'),
    issueNode(61, [alice, aliceLate], '2026-12-08T10:00:00Z', 'in-progress', 'alice'),
  ]);
  assertExit(r, 0);
  assert.deepEqual(r.json.released, [61], 'Alice has her own PR closed after her label: released');
  assert.equal(r.json.kept[0].issue, 60);
  assert.match(r.json.kept[0].why, /someone other than the author/);
  assert.deepEqual(edits, ['issue edit 61 --remove-label in-progress']);
});

test('issues sweep: an open PR showing in the read AFTER the removal puts the label back (R2-B3)', () => {
  // failure caught: a replacement claim lands on the still-labelled issue between the last re-read and the removal, and the sweep leaves the active issue open to picks
  const open = issueNode(70, [CLOSED, prNode(61, 'OPEN')], OLD);
  const { r, edits } = sweepWith([issueNode(70, [CLOSED], OLD), issueNode(71, [CLOSED], OLD)], { after: { 70: open } });
  assertExit(r, 0);
  assert.deepEqual(r.json.released, [71]);
  assert.deepEqual(r.json.kept, [{ issue: 70, why: 're-added: an open PR appeared during removal' }]);
  assert.deepEqual(edits, ['issue edit 70 --remove-label in-progress', 'issue edit 70 --add-label in-progress', 'issue edit 71 --remove-label in-progress']);
  // the same for a replacement PR that only mentions the issue (R1-B2)
  const mention = sweepWith([issueNode(72, [CLOSED], OLD)], { after: { 72: mentionedByOpenPr(issueNode(72, [CLOSED], OLD)) } });
  assert.deepEqual(mention.r.json.released, []);
  assert.deepEqual(mention.r.json.kept, [{ issue: 72, why: 're-added: an open PR appeared during removal' }]);
  assert.deepEqual(mention.posts.map((c) => c.route), ['repos/acme/widgets/issues/72/comments']);
  const outside = sweepWith([issueNode(73, [CLOSED], OLD)], { after: { 73: mentionedByOpenPr(issueNode(73, [CLOSED], OLD), 'mallory/elsewhere') } });
  assert.deepEqual(outside.r.json.released, [73], 'another repository\'s PR puts nothing back (R2-B2)');
});

test('issues sweep: a post-removal read that is incomplete or throws puts the label back instead of releasing (#1270)', () => {
  // failure caught: 21 closing PRs of which the second read returns 20 (an unseen one may be open), or a failed second read, and the sweep leaves the issue unlabelled for picks while a live PR may own it
  const partial = { ...issueNode(80, [CLOSED], OLD), closedByPullRequestsReferences: { totalCount: 21, nodes: Array.from({ length: 20 }, (_, i) => prNode(100 + i, 'CLOSED', '2026-12-01T10:00:00Z')) } };
  const unreadable = { ...issueNode(81, [CLOSED], OLD), closedByPullRequestsReferences: { totalCount: 2, nodes: [CLOSED, null] } };
  const { r, edits } = sweepWith(
    [issueNode(80, [CLOSED], OLD), issueNode(81, [CLOSED], OLD), issueNode(82, [CLOSED], OLD), issueNode(83, [CLOSED], OLD)],
    { after: { 80: partial, 81: unreadable, 82: GQL_ERROR, 83: { ...issueNode(83, []), closedByPullRequestsReferences: null } } },
  );
  assertExit(r, 0);
  assert.deepEqual(r.json.released, []);
  assert.deepEqual(r.json.kept.map((k) => k.issue), [80, 81, 82, 83]);
  for (const k of r.json.kept) assert.match(k.why, /^re-added: the closing pull requests could not be fully read after removal$/);
  assert.deepEqual(edits.filter((e) => e.includes('--add-label')), [80, 81, 82, 83].map((n) => `issue edit ${n} --add-label in-progress`));
});

// R2-B3: an add that threw is judged by a re-read of the issue (the third ClaimIssue reply); the replacement PR is by `bob`.
const afterAddFailure = (reread) => {
  const open = (n) => issueNode(n, [CLOSED, prNode(61, 'OPEN', null, 'OWNER', { author: { login: 'bob' } })], OLD);
  const reply = { on: { ...open(84), labels: { totalCount: 1, nodes: [{ name: 'in-progress' }] } }, off: open(84), throws: GQL_ERROR }[reread];
  return sweepWith([issueNode(84, [CLOSED], OLD)], { after: { 84: [open(84), reply] }, addFails: [84] });
};

test('issues sweep: an add that threw is judged by a re-read of the label (R2-B3)', () => {
  // failure caught: a 403 on the add (label still off) posts "the sweep put the label back" on the issue, a landed add is reported as a release, or a hand claim made after the failure is marked as the sweep's restore
  const off = afterAddFailure('off');
  assertExit(off.r, 0);
  assert.deepEqual(off.r.json.released, [84], 'the label is off: released');
  assert.deepEqual(off.r.json.kept, []);
  assert.match(off.r.json.warnings[0], /issue #84 .*failed, the label is off/);
  assert.deepEqual(off.posts, [], 'no marker for a restore that did not happen');
  const on = afterAddFailure('on');
  assertExit(on.r, 0);
  assert.deepEqual(on.r.json.released, []);
  assert.deepEqual(on.r.json.kept.map((k) => k.issue), [84], 'the add landed (a timeout after GitHub applied it): kept');
  assert.deepEqual(on.posts, [], 'whose event the label is cannot be told after a failed add (R3-B1): no marker');
  assert.match(on.r.json.warnings[0], /without a restore comment/);
  const unknown = afterAddFailure('throws');
  assertExit(unknown.r, 0);
  assert.deepEqual(unknown.r.json.released, []);
  assert.deepEqual(unknown.r.json.kept, []);
  assert.match(unknown.r.json.warnings[0], /unknown outcome/);
  assert.deepEqual(unknown.posts, []);
});

test('issues sweep: an open PR of the sweep\'s login still gets the marker unless the author rule would count it (R3-B3)', () => {
  // failure caught: an open same-login PR from another repository, or by an untrusted association, skips the marker, and when it closes the author rule ignores it so the put-back is never released
  const open = (n, over) => issueNode(n, [CLOSED, prNode(61, 'OPEN', null, 'OWNER', { author: { login: 'sweeper' }, ...over })], OLD);
  const nodes = [110, 111, 112, 113].map((n) => issueNode(n, [CLOSED], OLD));
  // R4-B1: one own PR beside another person's open PR: the own one is released by the author rule when it closes, so no marker
  const mixed = issueNode(113, [CLOSED, prNode(61, 'OPEN', null, 'OWNER', { author: { login: 'sweeper' } }), prNode(62, 'OPEN', null, 'OWNER', { author: { login: 'bob' } })], OLD);
  const { r, posts } = sweepWith(nodes, { after: { 110: open(110, {}), 111: open(111, { repository: { nameWithOwner: 'other/elsewhere' } }), 112: open(112, { authorAssociation: 'NONE' }), 113: mixed } });
  assertExit(r, 0);
  assert.deepEqual(posts.map((c) => c.route), ['repos/acme/widgets/issues/111/comments', 'repos/acme/widgets/issues/112/comments'], 'own repository + trusted + sweep login: none needed; 113: an own PR plus another person\'s open PR needs none either');
});

test('issues sweep: the marker is posted only for a put-back caused by an open PR of ANOTHER login (R2-B1)', () => {
  // failure caught: a same-login hand claim between the label read and the no-op add is marked as the sweep's restore (an unread-list restore), or a marker is posted where the author rule already releases the put-back
  const open = (n, login) => issueNode(n, [CLOSED, prNode(61, 'OPEN', null, 'OWNER', { author: { login } })], OLD);
  const partial = { ...issueNode(100, [CLOSED], OLD), closedByPullRequestsReferences: { totalCount: 21, nodes: [CLOSED] } };
  const nodes = [issueNode(100, [CLOSED], OLD), issueNode(101, [CLOSED], OLD), issueNode(102, [CLOSED], OLD)];
  const { r, edits, posts } = sweepWith(nodes, { after: { 100: partial, 101: open(101, 'Sweeper'), 102: open(102, 'bob') } });
  assertExit(r, 0);
  assert.deepEqual(edits.filter((e) => e.includes('--add-label')), [100, 101, 102].map((n) => `issue edit ${n} --add-label in-progress`));
  assert.deepEqual(posts.map((c) => c.route), ['repos/acme/widgets/issues/102/comments'], 'only the other-author open PR gets a marker');
  assert.equal(r.json.warnings.length, 1, 'the unread list warns; the own-login PR needs no marker and no warning');
  assert.match(r.json.warnings[0], /issue #100 without a restore comment/);
  const noLogin = sweepWith([issueNode(102, [CLOSED], OLD)], { after: { 102: open(102, 'bob') }, viewer: null });
  assertExit(noLogin.r, 0);
  assert.deepEqual(noLogin.edits.filter((e) => e.includes('--add-label')), ['issue edit 102 --add-label in-progress']);
  assert.deepEqual(noLogin.posts, [], 'the sweep\'s own login could not be read: no marker');
});

test('issues sweep: the marker is posted only when the post-removal read shows the label off (R1-B1)', () => {
  // failure caught: another terminal with the same login hand-claims between the removal and the put-back (or the read fails), the sweep's marker then hides that claim and a later sweep strips it
  const on = (n) => ({ ...issueNode(n, [CLOSED, prNode(61, 'OPEN')], OLD), labels: { totalCount: 1, nodes: [{ name: 'In-Progress' }] } });
  const { r, edits, posts } = sweepWith(
    [issueNode(85, [CLOSED], OLD), issueNode(86, [CLOSED], OLD), issueNode(87, [CLOSED], OLD)],
    { after: { 85: on(85), 86: GQL_ERROR, 87: { ...issueNode(87, [CLOSED, prNode(61, 'OPEN')], OLD), labels: { totalCount: 21, nodes: [] } } } },
  );
  assertExit(r, 0);
  assert.deepEqual(edits.filter((e) => e.includes('--add-label')), [85, 86, 87].map((n) => `issue edit ${n} --add-label in-progress`), 'the label is put back in every case');
  assert.deepEqual(posts, [], 'label already on, read failed, label list partial: no marker');
  assert.equal(r.json.warnings.length, 3);
  assert.match(r.json.warnings[0], /without a restore comment/);
});

test('issues sweep: a restore posts exactly ONE comment that starts with the marker (#1271)', () => {
  // failure caught: a restored label has no marker, so every later sweep reads the sweep's own LABELED event as a fresh claim
  const open = issueNode(70, [CLOSED, prNode(61, 'OPEN')], OLD);
  const { r, posts } = sweepWith([issueNode(70, [CLOSED], OLD), issueNode(71, [CLOSED], OLD)], { after: { 70: open } });
  assertExit(r, 0);
  assert.deepEqual(r.json.warnings, []);
  assert.equal(posts.length, 1, 'only the restored issue gets a comment');
  assert.equal(posts[0].route, 'repos/acme/widgets/issues/70/comments');
  assert.ok(posts[0].body.startsWith('<!-- claude-pipeline:claim-restored -->\n'));
});

// A restored claim as the next sweep reads it: alice claimed (OLD) and her PR closed, the sweep restored the label as `restorer` at RESTORED, bob's replacement PR closed after that.
const RESTORED = '2026-12-03T10:00:00Z';
const MARKER = '<!-- claude-pipeline:claim-restored -->';
const restoredNode = (number, { prs, comment, restorer = 'alice' } = {}) => ({
  ...issueNode(number, prs ?? [CLOSED, prNode(51, 'CLOSED', '2026-12-05T10:00:00Z', 'COLLABORATOR', { author: { login: 'bob' } })], OLD),
  timelineItems: { pageInfo: { hasPreviousPage: false }, nodes: [
    { createdAt: OLD, actor: { login: 'alice' }, label: { name: 'in-progress' } },
    { createdAt: RESTORED, actor: { login: restorer }, label: { name: 'in-progress' } },
  ] },
  comments: { nodes: comment === undefined ? [] : [{ createdAt: '2026-12-03T10:00:05Z', author: { login: 'alice' }, body: `${MARKER}\nput back`, ...comment }] },
});

test('issues sweep: a label event the sweep restored (same-login marker comment just after it) is judged by the earlier claim (#1271)', () => {
  // failure caught: the sweep's restore is taken as the newest claim; bob's replacement PR then fails the author check (or the restore reads as a fresh claim) and the issue stays labelled forever
  const { r, edits } = sweepWith([
    restoredNode(90, { comment: {} }),
    restoredNode(91, { prs: [CLOSED], comment: {} }),
    restoredNode(92, { comment: { author: { login: 'ALICE' }, body: `${MARKER} no newline needed` } }),
  ]);
  assertExit(r, 0);
  assert.deepEqual(r.json.released, [90, 91, 92], '90: replacement PR by bob after the restore; 91: no replacement PR at all (inconclusive-read restore); 92: login compared case-insensitively');
  assert.deepEqual(edits, [90, 91, 92].map((n) => `issue edit ${n} --remove-label in-progress`));
});

test('issues sweep: a marker that is not the restore\'s own does not hide a claim (#1271 deny)', () => {
  // failure caught: on a public repo anyone comments the marker and the sweep strips a live claim (another login, a late or early marker, text before the marker, a bad time)
  const { r, edits } = sweepWith([
    restoredNode(93, { comment: { author: { login: 'mallory' } } }),
    restoredNode(94, { comment: { createdAt: '2026-12-03T10:03:00Z' } }),
    restoredNode(95, { comment: { createdAt: '2026-12-03T09:59:59Z' } }),
    restoredNode(96, { comment: { body: `see ${MARKER}` } }),
    restoredNode(97, { comment: { createdAt: 'not a time' } }),
  ]);
  assertExit(r, 0);
  assert.deepEqual(r.json.released, []);
  assert.equal(r.json.kept.length, 5);
  assert.deepEqual(edits, []);
});

// A start claim as the sweep reads it: alice's label event at OLD, her marker comment five seconds later, no closing PR.
const later = (at, ms) => new Date(Date.parse(at) + ms).toISOString();
const startComment = (over = {}) => ({ createdAt: later(OLD, 5000), author: { login: 'alice' }, body: '<!-- claude-pipeline:claim-start -->\nstarted', ...over });
const startNode = (number, { comments = [startComment()], mentions = [], truncated = false, prs = [] } = {}) => ({
  ...issueNode(number, prs, OLD),
  comments: { nodes: comments },
  mentions: { pageInfo: { hasPreviousPage: truncated }, nodes: mentions.map((source) => ({ source })) },
});
const OPEN_MENTION = { __typename: 'PullRequest', state: 'OPEN', repository: { nameWithOwner: 'acme/widgets' } };

test('issues sweep: a start claim no PR followed is released after 24 h; a hand claim of any age is not (#1230)', () => {
  // failure caught: a build given up before its PR leaves the issue out of every pick for good; or the sweep strips a hand claim, or a claim a build still holds
  const at = (hours) => ({ now: Date.parse(OLD) + hours * 3_600_000 });
  assert.deepEqual(claimVerdict(startNode(1), 'acme/widgets', at(25)), { release: true, start: true });
  assert.equal(claimVerdict(startNode(1), 'acme/widgets', at(23)).release, false, 'the build may still be running');
  const kept = {
    'a hand claim (no marker)': startNode(2, { comments: [] }),
    'someone else\'s marker': startNode(3, { comments: [startComment({ author: { login: 'mallory' } })] }),
    'the label added again by hand since': { ...startNode(4), timelineItems: { nodes: [OLD, later(OLD, 600_000)].map((createdAt) => ({ createdAt, actor: { login: 'alice' }, label: { name: 'in-progress' } })) } },
  };
  for (const [what, node] of Object.entries(kept)) assert.deepEqual(claimVerdict(node, 'acme/widgets', at(10_000)), { release: false, why: 'no pull request closes it (a hand claim)' }, what);
  // a retried issue has a closed PR in its history: an abandoned start claim on it must still expire (R1-B3)
  const history = {
    'a PR that closed before this claim': prNode(40, 'CLOSED', '2026-11-01T10:00:00Z'),
    'an outsider\'s closed PR': prNode(41, 'CLOSED', '2026-12-01T10:00:00Z', 'NONE'),
    'another author\'s closed PR': prNode(42, 'CLOSED', '2026-12-01T10:00:00Z', 'COLLABORATOR', { author: { login: 'bob' } }),
  };
  for (const [what, pr] of Object.entries(history)) {
    assert.deepEqual(claimVerdict(startNode(6, { prs: [pr] }), 'acme/widgets', at(25)), { release: true, start: true }, what);
    assert.equal(claimVerdict(startNode(6, { prs: [pr] }), 'acme/widgets', at(23)).release, false, `${what}: the build may still be running`);
    assert.equal(claimVerdict(startNode(6, { prs: [pr], comments: [] }), 'acme/widgets', at(10_000)).release, false, `${what}: a hand re-claim stays`);
    assert.equal(claimVerdict(startNode(6, { prs: [pr], mentions: [OPEN_MENTION] }), 'acme/widgets', at(10_000)).release, false, `${what}: an open PR mentions it`);
    assert.equal(claimVerdict(startNode(6, { prs: [pr, prNode(61, 'OPEN')] }), 'acme/widgets', at(10_000)).release, false, `${what}: an open PR closes it`);
  }
  const { r, edits } = sweepWith([
    startNode(120, { mentions: [{ __typename: 'PullRequest', state: 'CLOSED', repository: { nameWithOwner: 'acme/widgets' } }, { __typename: 'Issue' }] }),
    startNode(121, { mentions: [OPEN_MENTION] }),
    startNode(122, { truncated: true }),
    startNode(123, { mentions: [null] }),
    { ...startNode(124), mentions: null },
  ]);
  // only this repository's open PR holds; one whose repository cannot be read is not taken for another's (R2-B2)
  assert.deepEqual(claimVerdict(startNode(7, { mentions: [openPrIn('mallory/elsewhere')] }), 'acme/widgets', at(25)), { release: true, start: true });
  assert.equal(claimVerdict(startNode(8, { mentions: [openPrIn('Acme/Widgets')] }), 'acme/widgets', at(25)).release, false);
  assert.equal(claimVerdict(startNode(9, { mentions: [{ __typename: 'PullRequest', state: 'OPEN', repository: null }] }), 'acme/widgets', at(25)).release, false);
  assertExit(r, 0);
  assert.deepEqual(r.json.released, [120], '121: a PR without a closing reference is open (#1231); 122-124: the mentions cannot be read whole');
  assert.deepEqual(r.json.kept.map((k) => k.issue), [121, 122, 123, 124]);
  assert.deepEqual(edits, ['issue edit 120 --remove-label in-progress']);
});

test('issues sweep: a PR that shows up during the removal of a start claim puts the label back, and the claim is still releasable later', () => {
  // failure caught: a stacked PR opened in the removal window is left with its issue open to picks; or the put-back reads as a hand claim and sticks for good
  const nodes = [130, 131, 132].map((n) => startNode(n));
  const { r, posts } = sweepWith(nodes, { after: { 130: startNode(130, { mentions: [OPEN_MENTION] }), 131: startNode(131, { prs: [prNode(61, 'OPEN')] }), 132: startNode(132, { truncated: true }) } });
  assertExit(r, 0);
  assert.deepEqual(r.json.released, []);
  assert.deepEqual(r.json.kept.map((k) => k.why.replace(/:.*/, '')), ['re-added', 're-added', 're-added']);
  assert.deepEqual(posts.map((c) => c.route), [130, 131].map((n) => `repos/acme/widgets/issues/${n}/comments`), '132: an unread list gets no marker (it counts as a claim)');
  const restored = {
    ...startNode(133, { comments: [startComment(), { createdAt: later(RESTORED, 5000), author: { login: 'sweeper' }, body: `${MARKER}\nput back` }] }),
    timelineItems: { nodes: [[OLD, 'alice'], [RESTORED, 'sweeper']].map(([createdAt, login]) => ({ createdAt, actor: { login }, label: { name: 'in-progress' } })) },
  };
  assert.deepEqual(sweepWith([restored]).r.json.released, [133]);
});

test('issues sweep: a GitHub error is a warning and exit 0; a failed removal does not stop the next issue', () => {
  // failure caught: a rate limit or a missing label makes the sweep (and the LaunchAgent run that calls it) fail instead of warn
  const down = cli(['issues', 'sweep'], { repo: repoWith(), fake: createFakeGh([REPO, { match: 'ClaimSweep', code: 1, stderr: 'HTTP 502' }]) });
  assertExit(down, 0);
  assert.deepEqual(down.json.released, []);
  assert.match(down.json.warnings[0], /could not list the claimed issues/);
  const nodes = [issueNode(20, [CLOSED], OLD), issueNode(21, [CLOSED], OLD)];
  const partial = cli(['issues', 'sweep'], {
    repo: repoWith(),
    fake: createFakeGh([REPO, { match: '^issue edit 20 ', code: 1, stderr: 'HTTP 403' }, { match: '^issue edit 21 ', code: 0 },
      ...nodes.map((n) => ({ match: `ClaimIssue.* number=${n.number}$`, stdoutJson: { data: { repository: { issue: n } } } })),
      { match: 'ClaimSweep', stdoutJson: { data: { repository: { issues: { pageInfo: { hasNextPage: false }, nodes } } } } }]),
  });
  assertExit(partial, 0);
  assert.deepEqual(partial.json.released, [21]);
  assert.match(partial.json.warnings[0], /issue #20/);
});

// ---- preflight ------------------------------------------------------------------------------

const healthy = (over = []) => createFakeGh([
  ...over,
  { match: '^auth status', code: 0 },
  ME,
  REPO,
  { match: 'branches/main/protection', stdoutJson: fullProtection(['ci']) },
  { match: '^issue list', stdoutJson: [] },
]);

test('preflight exits 0 when the pipeline may merge', () => {
  const repo = repoWith('github');
  const r = cli(['preflight'], { repo, fake: healthy(), env: createFakeCodex().env });
  assertExit(r, 0);
  assert.equal(r.json.canMerge, true);
  assert.equal(r.json.enforcement.mode, 'github');
});

test('preflight: with ci.review_check, protection must also require Cross-model review', () => {
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', `${pipelineYml('github', ['ci'], { guardChecks: true })}  review_check: true\n`);
  repo.commit('init');
  const guarded = ['ci', 'Test integrity', 'Hard-stop scan'];
  const without = cli(['preflight'], { repo, fake: healthy([{ match: 'branches/main/protection', stdoutJson: fullProtection(guarded) }]), env: createFakeCodex().env });
  assertExit(without, 1);
  assert.equal(without.json.canMerge, false);
  assert.ok(JSON.stringify(without.json).includes('required_check:Cross-model review'), JSON.stringify(without.json));
  const withIt = cli(['preflight'], { repo, fake: healthy([{ match: 'branches/main/protection', stdoutJson: fullProtection([...guarded, 'Cross-model review']) }]), env: createFakeCodex().env });
  assertExit(withIt, 0);
  assert.equal(withIt.json.canMerge, true);
});

test('preflight exits 1 when it may not merge (declared github, protection missing)', () => {
  const repo = repoWith('github');
  const fake = healthy([{ match: 'protection', code: 1, stderr: 'gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)' }]);
  const r = cli(['preflight'], { repo, fake, env: createFakeCodex().env });
  assertExit(r, 1);
  assert.equal(r.json.canMerge, false);
  assert.equal(r.json.enforcement.mode, 'gate');
  assert.ok(r.json.reasons.length > 0);
});

test('preflight exits 1 under PIPELINE_OFF=1 and when a pause issue is open', () => {
  const repo = repoWith('github');
  const off = cli(['preflight'], { repo, fake: healthy(), env: { ...createFakeCodex().env, PIPELINE_OFF: '1' } });
  assertExit(off, 1);
  assert.equal(off.json.off, true);
  const paused = cli(['preflight'], {
    repo,
    fake: healthy([{ match: '^issue list --label pipeline-pause', stdoutJson: [{ number: 12, title: 'stop', url: 'u' }] }]),
    env: createFakeCodex().env,
  });
  assertExit(paused, 1);
  assert.equal(paused.json.pause.open, true);
});

test('preflight exits 2 when the config is missing or invalid', () => {
  const missing = createTmpRepo();
  missing.write('README.md', 'x');
  missing.commit('init');
  const a = cli(['preflight'], { repo: missing, fake: healthy(), env: createFakeCodex().env });
  assertExit(a, 2);
  assert.equal(a.json.config.ok, false);

  const invalid = createTmpRepo();
  invalid.write('.claude/pipeline.yml', 'version: 1\nbogus_key: true\n');
  invalid.commit('init');
  const b = cli(['preflight'], { repo: invalid, fake: healthy(), env: createFakeCodex().env });
  assertExit(b, 2);
});

// ---- comment --------------------------------------------------------------------------------

function stateRepo() {
  const repo = repoWith();
  saveState(repo.dir, emptyState({ repo: 'acme/widgets', pr: 4, branch: 'feat/x' }));
  return repo;
}

// `reads`: one comment list per read of the PR's comments (the last repeats), for a test where the comment changes between two reads
const commentWorld = (existing = [], reads) => createFakeGh([
  REPO, ME,
  { match: '^pr view 4 --json', stdoutJson: { title: 'Add widget', headRefName: 'feat/w', baseRefName: 'main', headRefOid: 'a'.repeat(40) } },
  { match: 'issues/4/comments --paginate', ...(reads ? { stdoutJsonSeq: reads } : { stdoutJson: existing }) },
  { match: '^api -X PATCH repos/acme/widgets/issues/comments/(\\d+) ', stdoutJson: { id: 21, html_url: 'https://x/21' } },
  { match: '^api -X POST repos/acme/widgets/issues/4/comments ', stdoutJson: { id: 77, html_url: 'https://x/77' } },
]);

test('comment triage: PATCHes the existing marker comment with the rendered body', () => {
  const repo = stateRepo();
  const fake = commentWorld([{ id: 21, body: `${MARKERS.triage}\nold`, user: { login: 'me' } }]);
  const r = cli(['comment', '--pr', '4', '--kind', 'triage'], { repo, fake });
  assertExit(r, 0);
  assert.deepEqual([r.json.ok, r.json.action, r.json.url], [true, 'updated', 'https://x/21']);
  const patch = fake.calls().find((c) => c.argv.includes('PATCH'));
  assert.ok(JSON.parse(patch.stdin).body.startsWith(MARKERS.triage));
  assert.match(JSON.parse(patch.stdin).body, /Pipeline review triage/);
});

test('comment triage: POSTs a new comment when none carries the marker', () => {
  const repo = stateRepo();
  const fake = commentWorld([]);
  const r = cli(['comment', '--pr', '4', '--kind', 'triage'], { repo, fake });
  assertExit(r, 0);
  assert.equal(r.json.action, 'created');
  assert.ok(fake.lines().some((l) => l.startsWith('api -X POST repos/acme/widgets/issues/4/comments')));
});

test('comment triage and summary need review state: exit 2 without it', () => {
  const repo = repoWith();
  assertExit(cli(['comment', '--pr', '4', '--kind', 'triage'], { repo, fake: commentWorld() }), 2);
  assertExit(cli(['comment', '--pr', '4', '--kind', 'summary', '--outcome', 'merged'], { repo, fake: commentWorld() }), 2);
});

test('comment summary: passes outcome and built text into the body', () => {
  const repo = stateRepo();
  const fake = commentWorld();
  const r = cli(['comment', '--pr', '4', '--kind', 'summary', '--outcome', 'merged', '--built', 'Added the widget'], { repo, fake });
  assertExit(r, 0);
  const post = fake.calls().find((c) => c.argv.includes('POST'));
  const body = JSON.parse(post.stdin).body;
  assert.ok(body.startsWith(MARKERS.summary));
  assert.match(body, /Added the widget/);
  assert.match(body, /\*\*merged\*\*/);
  // the same comment carries the run record: this run ended `merged`
  const decoded = decodeRecord(body);
  assert.equal(decoded.status, 'ok');
  assert.deepEqual([decoded.record.outcome, decoded.record.step, decoded.record.branch, decoded.record.pr], ['merged', 'ended', 'feat/w', 4]);
  assert.deepEqual(r.json.warnings, []);
  // --outcome is required for a summary
  assertExit(cli(['comment', '--pr', '4', '--kind', 'summary'], { repo, fake: commentWorld() }), 2);
});

// Failure caught (#1202 review, R7-B1): the writer calls a function `sections` with the fresh comment read, so `P comment --kind summary` passing `(room) => …` directly got that object as `room`: every list
// longer than the omission note was cut to the note even with plenty of room.
test('comment summary: a list that fits easily is posted whole, not cut to the omission note (#1202)', () => {
  const repo = repoWith();
  const items = Array.from({ length: 6 }, (_, i) => ({
    id: `R1-B${i + 1}`, round: 1, bucket: 'BLOCKING', category: 'logic', title: `finding ${i + 1}`, file: 'src/a.js', line: 10, detail: 'd', codexReasoning: 'c', testable: false, fingerprint: `fp-${i}`,
    judge: null, test: { status: 'none', evidence: '' }, arbiter: null, final: { decision: 'REJECT', by: 'judge', needsHuman: false, reason: `not a bug ${'x'.repeat(100)}` }, implemented: false, followupIssue: null,
  }));
  saveState(repo.dir, addRound(emptyState({ repo: 'acme/widgets', pr: 4, branch: 'feat/x' }), { n: 1, fromHead: 'f', toHead: 't', contentHashAtToHead: 'h', items }));
  const fake = commentWorld();
  assertExit(cli(['comment', '--pr', '4', '--kind', 'summary', '--outcome', 'merged', '--built', 'Added the widget'], { repo, fake }), 0);
  const body = JSON.parse(fake.calls().find((c) => c.argv.includes('POST')).stdin).body;
  for (let i = 1; i <= 6; i++) assert.match(body, new RegExp(`finding ${i}\\b`), `entry ${i} is listed`);
  assert.doesNotMatch(body, /to fit GitHub's comment size limit/);
});

test('comment summary: keeps the run record a checkpoint wrote (tasks survive) and PATCHes the one comment', () => {
  const repo = stateRepo();
  const rec = applyCheckpoint(emptyRecord({ repo: 'acme/widgets', pr: 4, branch: 'feat/w', baseRef: 'main' }), {
    step: 'review', round: 2, tasks: [{ id: 'T1', title: 'one', spec: 's1', done: true }],
  }, { host: 'mac', now: 0 });
  const existing = () => [{ id: 21, body: `${MARKERS.summary}\n\n${encodeRecord(rec)}`, user: { login: 'me' } }];
  const fake = commentWorld(existing());
  const r = cli(['comment', '--pr', '4', '--kind', 'summary', '--outcome', 'awaiting-owner-merge'], { repo, fake });
  assertExit(r, 0);
  assert.equal(r.json.action, 'updated');
  const sent = decodeRecord(JSON.parse(fake.calls().find((c) => c.argv.includes('PATCH')).stdin).body);
  assert.equal(sent.status, 'ok');
  assert.deepEqual(sent.record.tasks, rec.tasks);
  assert.deepEqual([sent.record.outcome, sent.record.step, sent.record.round], ['awaiting-owner-merge', 'awaiting-owner-merge', 2]);
  // an outcome the record does not know is rendered, warned about, and never recorded
  const odd = cli(['comment', '--pr', '4', '--kind', 'summary', '--outcome', 'wild'], { repo, fake: commentWorld(existing()) });
  assertExit(odd, 0);
  assert.equal(odd.json.warnings.length, 1);
});

// Failure caught (#1259): `P comment --kind summary` re-rendered the sections without the ready-PR push line `P summary` wrote last, so the heads it named were lost and a later `P summary` with a
// quieter CI check had nothing to carry. The line comes from the writer's re-read, not the first read: a head a concurrent `P summary` added in between is kept too.
test('comment summary: keeps the ready-PR push line from the writer\'s re-read, and adds none when there was none (#1259)', () => {
  const repo = stateRepo();
  const rec = emptyRecord({ repo: 'acme/widgets', pr: 4, branch: 'feat/w', baseRef: 'main' });
  const oneHead = readyLine(['0123456789ab']);
  const twoHeads = readyLine(['0123456789ab', 'fedcba987654']);
  const comment = (sections) => ({ id: 21, body: `${MARKERS.summary}\n\n${sections}\n\n${encodeRecord(rec)}`, user: { login: 'me' } });
  const sentBody = (...reads) => {
    const fake = commentWorld([], reads.map((sections) => [comment(sections)]));
    assertExit(cli(['comment', '--pr', '4', '--kind', 'summary', '--outcome', 'awaiting-owner-merge'], { repo, fake }), 0);
    const body = JSON.parse(fake.calls().find((c) => c.argv.includes('PATCH')).stdin).body;
    return body.replace(/\n*<!-- claude-pipeline:record:[A-Za-z0-9+/=]+ -->\s*$/, '');
  };
  assert.ok(sentBody(`### Outcome\n\n**merged**\n\n${oneHead}`, `### Outcome\n\n**merged**\n\n${twoHeads}`).endsWith(`\n\n${twoHeads}`), 'the re-read two-head line is the last line of the sections');
  assert.doesNotMatch(sentBody('### Outcome\n\n**merged**'), /Pushed to the ready PR/);
});

test('comment blocked: renders from .verify/report.json', () => {
  const repo = repoWith();
  repo.write('.verify/report.json', JSON.stringify({
    version: 1, mode: 'full', ok: false, git: { head: 'abcdef1234567' },
    steps: [{ name: 'unit', status: 'fail', durationMs: 1200, command: 'npm test', exitCode: 1, errorExcerpt: 'expected 1 got 2' }],
  }));
  const fake = commentWorld();
  const r = cli(['comment', '--pr', '4', '--kind', 'blocked'], { repo, fake });
  assertExit(r, 0);
  const body = JSON.parse(fake.calls().find((c) => c.argv.includes('POST')).stdin).body;
  assert.ok(body.startsWith(MARKERS.blocked));
  assert.match(body, /expected 1 got 2/);
  // no report -> exit 2
  assertExit(cli(['comment', '--pr', '4', '--kind', 'blocked'], { repo: repoWith(), fake: commentWorld() }), 2);
});

test('comment blocked --reason: renders a "the review stopped" comment from the reason, no verify report needed', () => {
  const fake = commentWorld();
  const r = cli(['comment', '--pr', '4', '--kind', 'blocked', '--reason', 'this terminal runs Claude Code 2.1.318 but 2.1.322 is installed: restart this terminal.\n\nThen run `arbiter needed` again'], { repo: repoWith(), fake });
  assertExit(r, 0, r.stdout + r.stderr);
  const body = JSON.parse(fake.calls().find((c) => c.argv.includes('POST')).stdin).body;
  assert.ok(body.startsWith(MARKERS.blocked), 'the same marker as the verify-failure comment, so one blocked comment is upserted');
  assert.match(body, /### Pipeline blocked — the review stopped/);
  assert.match(body, /The review stopped: this terminal runs Claude Code 2\.1\.318 but 2\.1\.322 is installed: restart this terminal\. Then run `arbiter needed` again\./);
  assert.doesNotMatch(body, /verification failed|\| Step \|/);
});

test('comment needs-human: reason, hard-stop hits from --hits-file, and state', () => {
  const repo = stateRepo();
  const hits = join(repo.dir, 'hits.json');
  writeFileSync(hits, JSON.stringify({ ok: false, hits: [{ rule: 'migration', file: 'supabase/migrations/1.sql' }] }));
  const fake = commentWorld();
  const r = cli(['comment', '--pr', '4', '--kind', 'needs-human', '--reason', 'touches a migration', '--hits-file', hits], { repo, fake });
  assertExit(r, 0);
  const body = JSON.parse(fake.calls().find((c) => c.argv.includes('POST')).stdin).body;
  assert.ok(body.startsWith(MARKERS.needsHuman));
  assert.match(body, /touches a migration/);
  assert.match(body, /migration — supabase\/migrations\/1\.sql/);
  assertExit(cli(['comment', '--pr', '4', '--kind', 'needs-human'], { repo, fake: commentWorld() }), 2);
});

test('comment needs-human: a P hardstops object lists only its blocking hits, never the report-only ones', () => {
  const repo = stateRepo();
  const hits = join(repo.dir, 'hits.json');
  const blocking = [{ rule: 'R1-destructive', file: 'supabase/migrations/1.sql' }];
  const advisory = [{ rule: 'R6-sensitive', file: 'lib/payroll/a.ts', advisory: true }];
  writeFileSync(hits, JSON.stringify({ ok: false, hits: [...blocking, ...advisory], blocking, advisory }));
  const fake = commentWorld();
  assertExit(cli(['comment', '--pr', '4', '--kind', 'needs-human', '--reason', 'drops a table', '--hits-file', hits], { repo, fake }), 0);
  const body = JSON.parse(fake.calls().find((c) => c.argv.includes('POST')).stdin).body;
  assert.match(body, /R1-destructive — supabase\/migrations\/1\.sql/);
  assert.doesNotMatch(body, /R6-sensitive/);
});

test('comment needs-human: advisory hits are dropped from a bare array and from a {hits:[...]} object, whatever the format', () => {
  const blocking = { rule: 'R1-destructive', file: 'supabase/migrations/1.sql' };
  const advisory = { rule: 'R6-sensitive', file: 'lib/payroll/a.ts', advisory: true };
  for (const [name, content] of [['array', [blocking, advisory]], ['hits object', { ok: false, hits: [blocking, advisory] }]]) {
    const repo = stateRepo();
    const hits = join(repo.dir, 'hits.json');
    writeFileSync(hits, JSON.stringify(content));
    const fake = commentWorld();
    assertExit(cli(['comment', '--pr', '4', '--kind', 'needs-human', '--reason', 'drops a table', '--hits-file', hits], { repo, fake }), 0);
    const body = JSON.parse(fake.calls().find((c) => c.argv.includes('POST')).stdin).body;
    assert.match(body, /R1-destructive — supabase\/migrations\/1\.sql/, name);
    assert.doesNotMatch(body, /R6-sensitive/, name);
  }
});

test('comment awaiting-review: carries the reason', () => {
  const repo = repoWith();
  const fake = commentWorld();
  const r = cli(['comment', '--pr', '4', '--kind', 'awaiting-review', '--reason', 'Codex quota exhausted'], { repo, fake });
  assertExit(r, 0);
  const body = JSON.parse(fake.calls().find((c) => c.argv.includes('POST')).stdin).body;
  assert.ok(body.startsWith(MARKERS.awaitingReview));
  assert.match(body, /Codex quota exhausted/);
});

test('comment: bad arguments are usage errors, a gh failure is exit 3', () => {
  const repo = stateRepo();
  const fake = commentWorld();
  assertExit(cli(['comment', '--kind', 'triage'], { repo, fake }), 2);
  assertExit(cli(['comment', '--pr', 'x', '--kind', 'triage'], { repo, fake }), 2);
  assertExit(cli(['comment', '--pr', '4', '--kind', 'bogus'], { repo, fake }), 2);
  assertExit(cli(['comment', '--pr', '4'], { repo, fake }), 2);
  assertExit(cli(['comment', '--pr', '4', '--kind', 'triage'], { repo, fake: createFakeGh([{ match: '.', code: 1, stderr: 'HTTP 500' }]) }), 3);
});

// ---- protect --------------------------------------------------------------------------------

const PROTECTION_PAYLOAD = {
  required_status_checks: { strict: false, checks: [{ context: 'ci', app_id: 15368 }, { context: 'e2e', app_id: 15368 }] },
  enforce_admins: true,
  required_pull_request_reviews: { required_approving_review_count: 0, dismiss_stale_reviews: false, require_code_owner_reviews: false },
  restrictions: null,
  required_linear_history: true,
  allow_force_pushes: false,
  allow_deletions: false,
  required_conversation_resolution: false,
};

// The read of the current protection that protect makes before it builds the payload, on a branch with none yet.
const NOT_PROTECTED = { match: '^api repos/acme/widgets/branches/main/protection$', code: 1, stderr: 'gh: Branch not protected (HTTP 404)' };

test('protect (dry run): prints the exact spec 6.6 payloads and changes nothing', () => {
  const fake = createFakeGh([REPO, NOT_PROTECTED]);
  const r = cli(['protect', '--checks', 'ci,e2e'], { repo: repoWith(), fake });
  assertExit(r, 0);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.applied, false);
  assert.equal(r.json.commands.length, 3);
  const [protection, settings, workflow] = r.json.requests;
  assert.deepEqual([protection.method, protection.path], ['PUT', 'repos/acme/widgets/branches/main/protection']);
  assert.deepEqual(protection.body, PROTECTION_PAYLOAD);
  assert.deepEqual([settings.method, settings.path], ['PATCH', 'repos/acme/widgets']);
  assert.deepEqual(settings.body, {
    allow_auto_merge: true, allow_squash_merge: true, allow_merge_commit: false, allow_rebase_merge: false, delete_branch_on_merge: true,
  });
  assert.deepEqual([workflow.method, workflow.path], ['PUT', 'repos/acme/widgets/actions/permissions/workflow']);
  assert.deepEqual(workflow.body, { default_workflow_permissions: 'read', can_approve_pull_request_reviews: false });
  // The printed commands carry the same JSON, ready to paste.
  assert.ok(r.json.commands[0].startsWith("gh api -X PUT repos/acme/widgets/branches/main/protection --input - <<'JSON'\n"));
  const printed = r.json.commands[0].split('\n').slice(1, -1).join('\n');
  assert.deepEqual(JSON.parse(printed), PROTECTION_PAYLOAD);
  assert.ok(r.json.commands[1].startsWith("gh api -X PATCH repos/acme/widgets --input - <<'JSON'\n"));
  assert.ok(r.json.commands[2].startsWith("gh api -X PUT repos/acme/widgets/actions/permissions/workflow --input - <<'JSON'\n"));
  // Only the repo lookup and the read of the current protection ran: no write.
  assert.deepEqual(fake.lines(), ['repo view --json nameWithOwner,defaultBranchRef,url', 'api repos/acme/widgets/branches/main/protection']);
  assert.deepEqual(r.json.pins, {});
});

// A current protection whose rows carry the given app ids ({ context: app_id }).
function protectionWithApps(apps) {
  const p = fullProtection(Object.keys(apps));
  p.required_status_checks.checks = Object.entries(apps).map(([context, app_id]) => ({ context, app_id }));
  return p;
}

test('protect (dry run): a check the current protection pins to another app keeps that app; guard contexts never do', () => {
  const current = protectionWithApps({ ci: 15368, Vercel: 8329, 'Test integrity': 8329, e2e: -1, gone: 77 });
  const fake = createFakeGh([REPO, { match: '^api repos/acme/widgets/branches/main/protection$', stdoutJson: current }]);
  const r = cli(['protect', '--checks', 'ci,Vercel,Test integrity,e2e'], { repo: repoWith(), fake });
  assertExit(r, 0);
  assert.deepEqual(r.json.requests[0].body.required_status_checks.checks, [
    { context: 'ci', app_id: 15368 },
    { context: 'Vercel', app_id: 8329 },
    { context: 'Test integrity', app_id: 15368 },
    { context: 'e2e', app_id: 15368 },
  ]);
  assert.deepEqual(r.json.pins, { Vercel: 8329 });
  assert.match(r.stderr, /"Vercel" stays pinned to app 8329 \(from the current protection\)/);
  // the printed command carries the same pins
  assert.deepEqual(JSON.parse(r.json.commands[0].split('\n').slice(1, -1).join('\n')).required_status_checks, r.json.requests[0].body.required_status_checks);
});

test('protect --pin NAME=APP_ID: names the app for a required check, wins over the current pin, and refuses bad input', () => {
  const fresh = cli(['protect', '--checks', 'ci,Vercel', '--pin', 'Vercel=8329'], { repo: repoWith(), fake: createFakeGh([REPO, NOT_PROTECTED]) });
  assertExit(fresh, 0);
  assert.deepEqual(fresh.json.requests[0].body.required_status_checks.checks.map((c) => c.app_id), [15368, 8329]);
  assert.match(fresh.stderr, /"Vercel" stays pinned to app 8329 \(from --pin\)/);
  const current = protectionWithApps({ ci: 15368, Vercel: 111 });
  const over = cli(['protect', '--checks', 'ci,Vercel', '--pin', 'Vercel=8329'], {
    repo: repoWith(), fake: createFakeGh([REPO, { match: '^api repos/acme/widgets/branches/main/protection$', stdoutJson: current }]),
  });
  assert.deepEqual(over.json.pins, { Vercel: 8329 });
  const fake = createFakeGh([REPO, NOT_PROTECTED]);
  for (const bad of ['Vercel', 'Vercel=', 'Vercel=abc', 'Vercel=0', 'Vercel=-5', '=8329', 'nope=1', 'Test integrity=8329', 'Cross-model review=8329']) {
    const r = cli(['protect', '--checks', 'ci,Vercel,Test integrity,Cross-model review', '--pin', bad], { repo: repoWith(), fake });
    assertExit(r, 2);
    assert.match(r.json.message, /--pin/, bad);
  }
  // validated before any gh call
  assert.equal(fake.calls().length, 0);
});

test('protect (dry run): an unreadable current protection still prints the commands, with no kept pins, and says so', () => {
  const fake = createFakeGh([REPO, { match: '^api repos/acme/widgets/branches/main/protection$', code: 1, stderr: 'gh: Server Error (HTTP 502)' }]);
  const r = cli(['protect', '--checks', 'ci,Vercel'], { repo: repoWith(), fake });
  assertExit(r, 0);
  assert.deepEqual(r.json.pins, {});
  assert.match(r.stderr, /could not read the current protection/);
});

test('readCurrentProtection: the protection JSON, null when there is none to read, and --apply stops on any other failure', () => {
  const json = protectionWithApps({ ci: 15368 });
  assert.deepEqual(readCurrentProtection({ protection: () => ({ status: 200, json }) }, 'main', { apply: true }), json);
  for (const status of [404, 403]) {
    assert.equal(readCurrentProtection({ protection: () => ({ status, reason: 'x', message: 'x' }) }, 'main', { apply: true }), null);
  }
  const broken = { protection: () => { throw new GhError({ code: 1, stderr: 'HTTP 502', args: ['api'] }); } };
  // applying without the current pins would move a deploy provider's check onto GitHub Actions: refuse
  assert.throws(() => readCurrentProtection(broken, 'main', { apply: true }), GhError);
  assert.equal(readCurrentProtection(broken, 'main', { apply: false }), null);
  // a bug is never swallowed, even in a dry run
  assert.throws(() => readCurrentProtection({ protection: () => { throw new TypeError('bug'); } }, 'main', { apply: false }), TypeError);
});

test('foreignPins: only required, non-guard checks pinned to a positive app id other than GitHub Actions', () => {
  const json = protectionWithApps({ a: 15368, b: 8329, c: -1, d: null, 'Hard-stop scan': 42, 'Cross-model review': 42, e: 7, f: '9' });
  assert.deepEqual({ ...foreignPins(json, ['a', 'b', 'c', 'd', 'Hard-stop scan', 'Cross-model review', 'f']) }, { b: 8329 });
  for (const empty of [{}, null, undefined, { required_status_checks: {} }]) assert.deepEqual({ ...foreignPins(empty, ['a']) }, {});
  // an id past 2^53 is not an app id
  assert.deepEqual({ ...foreignPins(protectionWithApps({ a: 2 ** 53 }), ['a']) }, {});
});

test('protect: check names that are Object.prototype keys get the Actions pin unless pinned, and keep a pin when they have one', () => {
  const names = ['constructor', 'toString', '__proto__', 'hasOwnProperty'];
  const plain = cli(['protect', '--checks', names.join(',')], { repo: repoWith(), fake: createFakeGh([REPO, NOT_PROTECTED]) });
  assertExit(plain, 0);
  assert.deepEqual(plain.json.requests[0].body.required_status_checks.checks, names.map((context) => ({ context, app_id: 15368 })));
  assert.deepEqual(plain.json.pins, {});
  const pinned = cli(['protect', '--checks', names.join(','), '--pin', '__proto__=8329,constructor=77'], { repo: repoWith(), fake: createFakeGh([REPO, NOT_PROTECTED]) });
  assertExit(pinned, 0);
  assert.deepEqual(pinned.json.requests[0].body.required_status_checks.checks.map((c) => c.app_id), [77, 15368, 8329, 15368]);
  // kept from the current protection too
  // (rows built by hand: `{ __proto__: n }` in a literal sets the prototype instead of making a key)
  const current = fullProtection(['__proto__', 'toString']);
  current.required_status_checks.checks = [{ context: '__proto__', app_id: 8329 }, { context: 'toString', app_id: 15368 }];
  const kept = cli(['protect', '--checks', '__proto__,toString'], {
    repo: repoWith(), fake: createFakeGh([REPO, { match: '^api repos/acme/widgets/branches/main/protection$', stdoutJson: current }]),
  });
  assert.deepEqual(kept.json.requests[0].body.required_status_checks.checks, [{ context: '__proto__', app_id: 8329 }, { context: 'toString', app_id: 15368 }]);
  // unpinnedChecks reads own pins only
  assert.deepEqual(unpinnedChecks({ required_status_checks: { checks: [{ context: 'constructor', app_id: 15368 }] } }, ['constructor']), []);
});

test('protect --pin: an app id that would round or overflow is refused before any gh call', () => {
  const fake = createFakeGh([REPO, NOT_PROTECTED]);
  for (const id of ['9007199254740993', '9'.repeat(309)]) {
    const r = cli(['protect', '--checks', 'Vercel', '--pin', `Vercel=${id}`], { repo: repoWith(), fake });
    assertExit(r, 2);
    assert.match(r.json.message, /--pin expects NAME=APP_ID/);
  }
  assert.equal(fake.calls().length, 0);
  // the largest safe integer is still an app id
  assertExit(cli(['protect', '--checks', 'Vercel', '--pin', `Vercel=${Number.MAX_SAFE_INTEGER}`], { repo: repoWith(), fake }), 0);
});

test('protect: checks default to ci.required_checks; none at all is a usage error', () => {
  const fake = createFakeGh([REPO]);
  const fromConfig = cli(['protect'], { repo: repoWith('github', ['ci', 'build']), fake });
  assertExit(fromConfig, 0);
  assert.deepEqual(fromConfig.json.requests[0].body.required_status_checks.checks, [{ context: 'ci', app_id: 15368 }, { context: 'build', app_id: 15368 }]);
  const none = cli(['protect'], { repo: repoWith('github', []), fake });
  assertExit(none, 2);
  assert.match(none.json.message, /no required checks/);
  assertExit(cli(['protect', '--checks', ' , '], { repo: repoWith(), fake }), 2);
});

test('protect: the guard contexts are added to the config list (and are enough on their own) unless ci.guard_checks is false', () => {
  const fake = createFakeGh([REPO]);
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', pipelineYml('github', ['ci'], { guardChecks: true }));
  repo.commit('init');
  const r = cli(['protect'], { repo, fake });
  assertExit(r, 0);
  assert.deepEqual(r.json.requests[0].body.required_status_checks.checks.map((c) => c.context), ['ci', 'Test integrity', 'Hard-stop scan']);
  const bare = createTmpRepo();
  bare.write('.claude/pipeline.yml', pipelineYml('github', [], { guardChecks: true }));
  bare.commit('init');
  assert.deepEqual(cli(['protect'], { repo: bare, fake }).json.checks, ['Test integrity', 'Hard-stop scan']);
  // an explicit --checks is taken exactly as given
  assert.deepEqual(cli(['protect', '--checks', 'x'], { repo, fake }).json.checks, ['x']);
});

// A read-back whose required checks GitHub reports pinned to the Actions app.
function pinnedProtection(checks) {
  const p = fullProtection(checks);
  p.required_status_checks.checks = checks.map((context) => ({ context, app_id: GITHUB_ACTIONS_APP_ID }));
  return p;
}

test('protect: the Actions app id is 15368, and every required check in the payload is pinned to it', () => {
  assert.equal(GITHUB_ACTIONS_APP_ID, 15368);
  const fake = createFakeGh([REPO]);
  const r = cli(['protect', '--checks', 'ci,Test integrity'], { repo: repoWith(), fake });
  assertExit(r, 0);
  assert.deepEqual(r.json.requests[0].body.required_status_checks.checks.map((c) => c.app_id), [15368, 15368]);
});

test('unpinnedChecks: names every required check the read-back does not pin to the Actions app', () => {
  const row = (context, app_id) => ({ context, app_id });
  const json = (rows) => ({ required_status_checks: { checks: rows } });
  assert.deepEqual(unpinnedChecks(json([row('a', 15368), row('b', 15368)]), ['a', 'b']), []);
  assert.deepEqual(unpinnedChecks(json([row('a', 15368), row('b', null)]), ['a', 'b']), ['b']);
  assert.deepEqual(unpinnedChecks(json([row('a', -1), row('b', 42)]), ['a', 'b']), ['a', 'b'], 'any other app id (or "any app") is unpinned');
  assert.deepEqual(unpinnedChecks(json([row('a', 15368)]), ['a', 'missing']), ['missing'], 'a check with no row is unpinned');
  assert.deepEqual(unpinnedChecks(json([row('a', 15368)]), []), []);
  for (const empty of [{}, null, undefined, { required_status_checks: {} }]) {
    assert.deepEqual(unpinnedChecks(empty, ['a']), ['a'], JSON.stringify(empty));
  }
  // with pins: a pinned check must carry ITS app, the rest the Actions app
  const pins = { b: 8329 };
  assert.deepEqual(unpinnedChecks(json([row('a', 15368), row('b', 8329)]), ['a', 'b'], pins), []);
  assert.deepEqual(unpinnedChecks(json([row('a', 15368), row('b', 15368)]), ['a', 'b'], pins), ['b'], 'Actions is not the app a pinned check needs');
  assert.deepEqual(unpinnedChecks(json([row('a', 8329), row('b', 8329)]), ['a', 'b'], pins), ['a'], 'a pin covers only its own check');
});

test('protect: ci.review_check adds Cross-model review to the checks (after the guard checks)', () => {
  const fake = createFakeGh([REPO]);
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', `${pipelineYml('github', ['ci'], { guardChecks: true })}  review_check: true\n`);
  repo.commit('init');
  const r = cli(['protect'], { repo, fake });
  assertExit(r, 0);
  assert.deepEqual(r.json.checks, ['ci', 'Test integrity', 'Hard-stop scan', 'Cross-model review']);
  assert.deepEqual(r.json.requests[0].body.required_status_checks.checks.map((c) => c.context), r.json.checks);
});

const writeEntries = [
  { match: '^api -X PUT repos/acme/widgets/branches/main/protection ', stdoutJson: {} },
  { match: '^api -X PATCH repos/acme/widgets ', stdoutJson: {} },
  { match: '^api -X PUT repos/acme/widgets/actions/permissions/workflow ', code: 0 },
];

test('protect --apply without PIPELINE_ADMIN=1 is refused (exit 2) before any gh call', () => {
  const fake = createFakeGh([REPO, ...writeEntries]);
  const r = cli(['protect', '--apply'], { repo: repoWith(), fake });
  assertExit(r, 2);
  assert.match(r.json.message, /PIPELINE_ADMIN=1/);
  assert.equal(fake.calls().length, 0);
  const wrong = cli(['protect', '--apply'], { repo: repoWith(), fake, env: { PIPELINE_ADMIN: 'yes' } });
  assertExit(wrong, 2);
});

test('protect --apply with PIPELINE_ADMIN=1: PUT, PATCH, PUT in order, then read back', () => {
  const fake = createFakeGh([
    REPO,
    ...writeEntries,
    { match: '^api repos/acme/widgets/branches/main/protection$', stdoutJson: pinnedProtection(['ci', 'e2e']) },
  ]);
  const r = cli(['protect', '--apply', '--checks', 'ci,e2e'], { repo: repoWith(), fake, env: { PIPELINE_ADMIN: '1' } });
  assertExit(r, 0);
  assert.deepEqual([r.json.ok, r.json.applied, r.json.mode, r.json.missing, r.json.unpinned], [true, true, 'github', [], []]);
  const calls = fake.calls();
  const writes = calls.filter((c) => c.argv.includes('-X'));
  assert.deepEqual(writes.map((c) => `${c.argv[c.argv.indexOf('-X') + 1]} ${c.argv[c.argv.indexOf('-X') + 2]}`), [
    'PUT repos/acme/widgets/branches/main/protection',
    'PATCH repos/acme/widgets',
    'PUT repos/acme/widgets/actions/permissions/workflow',
  ]);
  assert.deepEqual(JSON.parse(writes[0].stdin), PROTECTION_PAYLOAD);
  assert.equal(JSON.parse(writes[1].stdin).allow_merge_commit, false);
  assert.equal(JSON.parse(writes[2].stdin).default_workflow_permissions, 'read');
  // the read-back is the last call
  assert.equal(calls.at(-1).argv.join(' '), 'api repos/acme/widgets/branches/main/protection');
});

test('protect --apply: a read-back that does not pin the checks to the Actions app is not ok (exit 1), though nothing is missing', () => {
  // fullProtection reports app_id null: GitHub accepted the contexts but any app may satisfy them.
  const fake = createFakeGh([REPO, ...writeEntries, { match: '^api repos/acme/widgets/branches/main/protection$', stdoutJson: fullProtection(['ci', 'e2e']) }]);
  const r = cli(['protect', '--apply', '--checks', 'ci,e2e'], { repo: repoWith(), fake, env: { PIPELINE_ADMIN: '1' } });
  assertExit(r, 1);
  assert.deepEqual([r.json.ok, r.json.applied, r.json.mode, r.json.missing, r.json.unpinned], [false, true, 'github', [], ['ci', 'e2e']]);
  // one pinned, one not: only the unpinned one is named
  const half = pinnedProtection(['ci', 'e2e']);
  half.required_status_checks.checks[1].app_id = null;
  const fake2 = createFakeGh([REPO, ...writeEntries, { match: '^api repos/acme/widgets/branches/main/protection$', stdoutJson: half }]);
  const r2 = cli(['protect', '--apply', '--checks', 'ci,e2e'], { repo: repoWith(), fake: fake2, env: { PIPELINE_ADMIN: '1' } });
  assertExit(r2, 1);
  assert.deepEqual(r2.json.unpinned, ['e2e']);
});

test('protect --apply: a read-back that still misses settings is not ok (exit 1)', () => {
  const weak = pinnedProtection(['ci']);
  weak.enforce_admins = { enabled: false };
  const fake = createFakeGh([REPO, ...writeEntries, { match: '^api repos/acme/widgets/branches/main/protection$', stdoutJson: weak }]);
  const r = cli(['protect', '--apply', '--checks', 'ci'], { repo: repoWith(), fake, env: { PIPELINE_ADMIN: '1' } });
  assertExit(r, 1);
  assert.deepEqual([r.json.ok, r.json.mode, r.json.missing], [false, 'gate', ['enforce_admins']]);
  assert.deepEqual(r.json.unpinned, []);
});

test('protect --apply: 403 on a free plan is exit 1 with reason plan (and stops at the first write)', () => {
  const fake = createFakeGh([
    REPO,
    NOT_PROTECTED,
    {
      match: '^api -X PUT repos/acme/widgets/branches/main/protection ',
      code: 1,
      stderr: 'gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)',
    },
    ...writeEntries,
  ]);
  const r = cli(['protect', '--apply', '--checks', 'ci'], { repo: repoWith(), fake, env: { PIPELINE_ADMIN: '1' } });
  assertExit(r, 1);
  assert.deepEqual([r.json.ok, r.json.applied, r.json.reason], [false, false, 'plan']);
  assert.match(r.json.message, /GitHub Pro required for private repos/);
  assert.equal(fake.calls().filter((c) => c.argv.includes('-X')).length, 1);
});

test('protect --apply: 403 without admin rights is exit 1 with reason permission and the commands to run', () => {
  const fake = createFakeGh([
    REPO,
    NOT_PROTECTED,
    { match: '^api -X PUT repos/acme/widgets/branches/main/protection ', stdoutJson: {} },
    { match: '^api -X PATCH repos/acme/widgets ', code: 1, stderr: 'gh: Must have admin rights to Repository. (HTTP 403)' },
  ]);
  const r = cli(['protect', '--apply', '--checks', 'ci'], { repo: repoWith(), fake, env: { PIPELINE_ADMIN: '1' } });
  assertExit(r, 1);
  assert.equal(r.json.reason, 'permission');
  assert.equal(r.json.failedStep, 'repo-settings');
  assert.deepEqual(r.json.completed, ['branch-protection']);
  assert.equal(r.json.commands.length, 3);
});

test('protect --apply: a non-403 failure is exit 3, not a pass', () => {
  const fake = createFakeGh([REPO, NOT_PROTECTED, { match: '^api -X PUT ', code: 1, stderr: 'gh: Server Error (HTTP 502)' }]);
  const r = cli(['protect', '--apply', '--checks', 'ci'], { repo: repoWith(), fake, env: { PIPELINE_ADMIN: '1' } });
  assertExit(r, 3);
  assert.equal(r.json.ok, false);
});
