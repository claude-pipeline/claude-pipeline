// #262 (live-database guard, Task 2): the owner's registry of Supabase projects (hooks/lib/db-refs.mjs, commands/db-refs.mjs), the guard that keeps agents out of it,
// and the preflight hint. Every test uses a scratch home; the account's real file is never touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { UsageError } from '../pipeline/lib/cli.mjs';
import { release, tryAcquire } from '../pipeline/lib/locks.mjs';
import { run } from '../pipeline/commands/db-refs.mjs';
import { DB_REFS_REL, autoEntry, dbRefsFile, isDevRef, readDbRefs, targetOf, trustedServer } from '../pipeline/hooks/lib/db-refs.mjs';
import { evaluateBashForFiles, evaluateFileTool } from '../pipeline/hooks/lib/files-policy.mjs';
import { history } from '../pipeline/hooks/lib/live-db-auto.mjs';
import { runPreflight } from '../pipeline/lib/preflight.mjs';
import { createTmpRepo } from './helpers/tmprepo.mjs';
import { createFakeGh, createFakeCodex, fullProtection, pipelineYml, REPO_VIEW } from './helpers/fakegh-env.mjs';
import { floorEnv } from './helpers/floor-env.mjs';
import { noClaudeSession } from './helpers/no-claude-session.mjs';
import { runOwnerCli, seedRegistry } from './helpers/db-refs-owner.mjs';

const REF = 'abcdefghij0123456789';
const REF2 = 'zyxwvutsrq9876543210';
const SWITCH = ['PIPELINE', 'ADMIN'].join('_');

const scratchHome = (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cp-db-refs-'));
  t.after(() => { try { chmodSync(home, 0o700); } catch { /* gone */ } rmSync(home, { recursive: true, force: true }); });
  return home;
};
const ownerCtx = (home, over = {}) => ({ home, env: {}, hasClaudeCodeAncestor: () => false, ...over });

test('set / show / remove round-trip; a duplicate ref replaces its entry; the file is 0600', async (t) => {
  const home = scratchHome(t);
  const set = (args) => runOwnerCli(home, ['set', ...args]);
  let r = await set(['--ref', REF, '--name', 'EagleWatch prod', '--repo', 'eaglewatch-ph/eaglewatch']);
  assert.equal(r.exitCode, 0);
  r = await set(['--ref', REF2, '--name', 'Scratch', '--repo', 'o/r', '--dev']);
  assert.equal(r.exitCode, 0);
  const shown = await run(['show'], ownerCtx(home));
  assert.equal(shown.exitCode, 0);
  assert.deepEqual(shown.output.refs, [
    { ref: REF, name: 'EagleWatch prod', repo: 'eaglewatch-ph/eaglewatch', kind: 'live', autoMigrations: false },
    { ref: REF2, name: 'Scratch', repo: 'o/r', kind: 'dev', autoMigrations: false },
  ]);
  if (process.platform !== 'win32') assert.equal(statSync(dbRefsFile(home)).mode & 0o777, 0o600);
  await set(['--ref', REF2, '--name', 'Renamed', '--repo', 'o/r']);
  assert.deepEqual((await run(['show'], ownerCtx(home))).output.refs.map((e) => [e.ref, e.name, e.kind]), [[REF, 'EagleWatch prod', 'live'], [REF2, 'Renamed', 'live']]);
  r = runOwnerCli(home, ['remove', '--ref', REF]);
  assert.equal(r.exitCode, 0);
  assert.deepEqual((await run(['show'], ownerCtx(home))).output.refs.map((e) => e.ref), [REF2]);
  assert.equal(existsSync(`${dbRefsFile(home)}.tmp`), false);
});

test('server add / remove keeps a de-duplicated list; show names the built-in servers', async (t) => {
  const home = scratchHome(t);
  runOwnerCli(home, ['server', 'add', 'my_db']);
  runOwnerCli(home, ['server', 'add', 'my_db']);
  assert.deepEqual((await run(['show'], ownerCtx(home))).output.servers, ['my_db']);
  assert.ok((await run(['show'], ownerCtx(home))).output.builtinServers.includes('plugin_supabase_supabase'));
  runOwnerCli(home, ['server', 'remove', 'my_db']);
  assert.deepEqual((await run(['show'], ownerCtx(home))).output.servers, []);
  await assert.rejects(() => run(['server', 'add', 'bad name!'], ownerCtx(home)), UsageError);
  await assert.rejects(() => run(['server', 'add'], ownerCtx(home)), UsageError);
});

test('the changing subcommands refuse inside Claude Code (CLAUDECODE=1 and a Claude ancestor); show runs anywhere; nothing is written', async (t) => {
  const home = scratchHome(t);
  const args = ['set', '--ref', REF, '--name', 'x', '--repo', 'o/r'];
  let r = await run(args, ownerCtx(home, { env: { CLAUDECODE: '1' } }));
  assert.equal(r.exitCode, 2);
  assert.equal(r.output.error, 'refused');
  r = await run(args, ownerCtx(home, { hasClaudeCodeAncestor: () => true }));
  assert.equal(r.exitCode, 2);
  for (const a of [['remove', '--ref', REF], ['server', 'add', 'x']]) assert.equal((await run(a, ownerCtx(home, { env: { CLAUDECODE: '1' } }))).exitCode, 2, a.join(' '));
  assert.equal(existsSync(dbRefsFile(home)), false);
  assert.equal((await run(['show'], ownerCtx(home, { env: { CLAUDECODE: '1' } }))).exitCode, 0);
  // the owner's admin switch lifts the refusal (same as every owner-only command); the write runs in a child as the owner (the writer checks the real environment)
  assert.equal(runOwnerCli(home, args, { CLAUDECODE: '1' }).exitCode, 0);
});

// R1-B2: the owner helper holds the admin switch, so a home that only LOOKS like it is under the temp folder (a `..` behind a missing folder) must be refused, not written to
test('owner helper: a home that escapes the temp folder through a missing folder is refused, and nothing is written there', () => {
  const escape = `${realpathSync(tmpdir())}/db-refs-missing-${process.pid}/../../db-refs-escape-${process.pid}`;
  assert.throws(() => runOwnerCli(escape, ['server', 'add', 'x']), /exited 3.*refusing a home outside/s);
  assert.equal(existsSync(dbRefsFile(escape)), false);
});

test('usage errors: a bad ref, name or repo, an option on the wrong subcommand, an unknown subcommand', async (t) => {
  const home = scratchHome(t);
  for (const a of [
    ['set', '--ref', 'ABC', '--name', 'x', '--repo', 'o/r'],
    ['set', '--ref', REF.toUpperCase(), '--name', 'x', '--repo', 'o/r'],
    ['set', '--ref', REF, '--repo', 'o/r'],
    ['set', '--ref', REF, '--name', 'a\nb', '--repo', 'o/r'],
    ['set', '--ref', REF, '--name', 'x', '--repo', 'nope'],
    ['remove'], ['remove', '--ref', 'x'], ['show', '--ref', REF], ['frobnicate'], [],
  ]) await assert.rejects(() => run(a, ownerCtx(home)), UsageError, a.join(' '));
});

test('readDbRefs: missing = ok with no refs, garbage = invalid, a folder = unreadable, wrong shapes = invalid', (t) => {
  const home = scratchHome(t);
  assert.deepEqual(readDbRefs(home), { ok: true, refs: [], servers: [], missing: true });
  mkdirSync(join(home, '.claude', 'pipeline-state'), { recursive: true });
  const file = dbRefsFile(home);
  writeFileSync(file, '{not json');
  assert.deepEqual(readDbRefs(home), { ok: false, reason: 'invalid' });
  for (const body of [
    '[]', '{"v":2,"refs":[]}', '{"v":1}', '{"v":1,"refs":[{"ref":"ABC","name":"x","kind":"live"}]}',
    `{"v":1,"refs":[{"ref":"${REF}","name":"x","kind":"prod"}]}`,
    `{"v":1,"refs":[{"ref":"${REF}","name":"x","kind":"live"},{"ref":"${REF}","name":"y","kind":"dev"}]}`,
    '{"v":1,"refs":[],"servers":"x"}', '{"v":1,"refs":[],"servers":["a b"]}',
  ]) { writeFileSync(file, body); assert.deepEqual(readDbRefs(home), { ok: false, reason: 'invalid' }, body); }
  rmSync(file);
  mkdirSync(file);
  assert.deepEqual(readDbRefs(home), { ok: false, reason: 'unreadable' });
});

test('targetOf: unregistered = live, dev only for a declared ref on an owner-listed server, malformed or absent = unknown, trusted servers', () => {
  const state = { ok: true, refs: [{ ref: REF, name: 'Prod', repo: null, kind: 'live' }, { ref: REF2, name: 'Scratch', repo: null, kind: 'dev' }], servers: ['mine'] };
  assert.deepEqual(targetOf(REF, state, 'supabase'), { kind: 'live', ref: REF, label: 'Prod', trusted: true });
  assert.equal(targetOf('qqqqqqqqqqqqqqqqqqqq', state, 'supabase').label, 'unregistered project qqqqqqqqqqqqqqqqqqqq');
  assert.equal(targetOf('qqqqqqqqqqqqqqqqqqqq', state, 'supabase').kind, 'live');
  // a dev declaration on the built-in server that the owner did not list is treated live
  assert.equal(targetOf(REF2, state, 'plugin_supabase_supabase').kind, 'live');
  assert.equal(targetOf(REF2, state, 'mine').kind, 'dev');
  assert.equal(targetOf(REF2, state, 'mine').trusted, true);
  assert.equal(targetOf(REF, state, 'other').trusted, false);
  for (const bad of [undefined, null, 'ABC', 42, '', `${REF}x`, {}]) assert.equal(targetOf(bad, state, 'supabase').kind, 'unknown', String(bad));
  assert.equal(isDevRef(REF2, state), true);
  assert.equal(isDevRef(REF, state), false);
  assert.equal(trustedServer('plugin_supabase_supabase', {}), true);
  assert.equal(trustedServer('mine', { servers: ['mine'] }), true);
  assert.equal(trustedServer('mine', {}), false);
});

// ---- the guard ----------------------------------------------------------------------------------------------------------------

const LINUX = { home: '/home/u', env: {}, platform: 'linux', realpath: (p) => p, existsSync: () => false, cwd: '/repo' };
const bash = (command) => evaluateBashForFiles(command, LINUX).decision;
const file = (tool_name, tool_input) => evaluateFileTool({ tool_name, tool_input, cwd: '/repo' }, LINUX).decision;
const PIPE = 'node ~/.claude/pipeline/bin/pipeline.mjs';

test('guard: the registry file is protected from file tools and shell writes; reading it and `db-refs show` stay open', () => {
  const F = `/home/u/${DB_REFS_REL}`;
  assert.equal(file('Write', { file_path: F, content: '{}' }), 'deny');
  assert.equal(file('Edit', { file_path: F, old_string: 'a', new_string: 'b' }), 'deny');
  assert.equal(file('Write', { file_path: `~/${DB_REFS_REL}`, content: '{}' }), 'deny');
  for (const cmd of [`echo x > ~/${DB_REFS_REL}`, `cp /tmp/x ~/${DB_REFS_REL}`, `rm ~/${DB_REFS_REL}`, `mv /tmp/x ${F}`, `tee ${F} < /tmp/x`, `sed -i s/a/b/ ${F}`]) {
    assert.equal(bash(cmd), 'deny', cmd);
  }
  for (const cmd of [`cat ~/${DB_REFS_REL}`, `grep ref ${F}`, `${PIPE} db-refs show`]) assert.equal(bash(cmd), 'allow', cmd);
});

test('guard: an agent line running `pipeline db-refs set|remove|server` is refused, `show` is allowed', () => {
  for (const cmd of [
    `${PIPE} db-refs set --ref ${REF} --name x --repo o/r`,
    `${PIPE} db-refs set --ref ${REF} --name x --repo o/r --dev`,
    `${PIPE} db-refs remove --ref ${REF}`,
    `${PIPE} db-refs server add evil`,
    `${PIPE} db-refs auto-migrations on --ref ${REF}`,
    `${PIPE} db-refs auto-migrations off --ref ${REF}`,
    `${PIPE} db-refs after-deploy on --ref ${REF} --env Production --bot vercel`,
    `${PIPE} db-refs after-deploy off --ref ${REF}`,
    'pipeline db-refs set --ref x',
    `${PIPE} db-refs`,
    `cd /tmp && ${PIPE} db-refs set --ref ${REF} --name x --repo o/r`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
  for (const cmd of [`${PIPE} db-refs show`, `${PIPE} preflight`, 'git commit -m "pipeline db-refs set"']) assert.equal(bash(cmd), 'allow', cmd);
});

// cp #649: failure caught = `pipeline db-refs --help` / `db-refs set --help` refused as a registry write although the CLI prints usage and exits without running the command (an exact `--help` / `-h`
// before any `--`). Only a strictly plain line qualifies (no quote, expansion, redirect, pipe, `;`, `=`, glob, brace or a second `&&`); every other db-refs line keeps today's refusal.
test('guard (#649): db-refs --help / -h on a plain line is allowed; a write dressed as help, or help on any non-plain line, stays refused', () => {
  for (const cmd of [
    `${PIPE} db-refs --help`,
    `${PIPE} db-refs set --help`,
    `${PIPE} db-refs -h`,
    `${PIPE} db-refs remove --help`,
    `cd /tmp && ${PIPE} db-refs --help`,
    `${PIPE} db-refs show`,
    `cd /x/agent-db-refs-help && ${PIPE} db-refs --help`, // a worktree name holding db-refs is no second subcommand
    `cd db-refs && ${PIPE} db-refs --help`, // a directory named exactly db-refs: the `cd` operand is no second subcommand
  ]) assert.equal(bash(cmd), 'allow', cmd);
  for (const cmd of [
    `${PIPE} db-refs set x`,
    `${PIPE} db-refs set {--help,x}`, // brace expansion: with `set +B` the CLI gets ONE word and runs the write
    `${PIPE} db-refs set --ref ${REF} --name {production,--help}`,
    `${PIPE} db-refs set -- --help`, // after `--` the CLI does not read the flag
    `${PIPE} db-refs set --help; ${PIPE} db-refs set x`,
    `${PIPE} db-refs set --help && ${PIPE} db-refs set x`,
    `cd /tmp && cd /var && ${PIPE} db-refs --help`, // more than one leading `cd … &&`
    `${PIPE} db-refs --help | sh`,
    `${PIPE} db-refs --help | awk 'NR <= 5 {print}'`,
    `${PIPE} db-refs set "$X" --help`,
    `echo ${PIPE} db-refs set x | sh`,
    `${PIPE} db-refs set x --help=1`,
    `${PIPE} db-refs set --help db-refs set x`, // a second db-refs word
    `${PIPE} db-refs set --help > /tmp/out`,
    `${PIPE} db-refs --help &`,
    `set +B; echo db-refs | ${PIPE} 'db'-refs set --ref ${REF} --name {production,--help}`,
    `set +B; eval "${PIPE} db-refs set --ref ${REF} --name" {production,--help}`,
    `${PIPE} db-refs set --ref=${REF} --help`, // an `=` word: not plain
    `${PIPE} db-refs set --help *`,
    `X=1 ${PIPE} db-refs set --help`,
    `xargs -a /tmp/words -I --help ${PIPE} db-refs set x --help`, // xargs hands the child words the guard cannot see: `--help` is a replacement token
    `timeout 5 ${PIPE} db-refs --help`, `nohup ${PIPE} db-refs --help`, `sudo ${PIPE} db-refs --help`, 'npx pipeline db-refs --help',
    `cd /tmp && xargs ${PIPE} db-refs --help`,
    'xargs -a /tmp/words -I --help pipeline db-refs set x --help', 'xargs -a /tmp/words -I --help pipeline db-refs --help',
    `${PIPE} db-refs server add -[-] --help`, // a bracket glob can expand to `--`, which ends the CLI's help scan
  ]) assert.equal(bash(cmd), 'deny', cmd);
});

test('guard (#1265 #1283): a search or message that only names db-refs / protect --apply is allowed in the main session; git forms that run the word stay refused', () => {
  // Failure caught: `git grep -e pipeline -e db-refs`, `rg pipeline docs protect --apply` and a backticked commit message refused as if they ran the command; and the skip letting `git rebase -x` through.
  const BT = '\\`';
  for (const cmd of [
    'git grep -e pipeline -e db-refs',
    'rg pipeline docs/x.md protect --apply',
    "git --literal-pathspecs grep -F 'pipeline db-refs set x'",
    `git commit -m "docs: explain ${BT}pipeline db-refs set x${BT} and ${BT}pipeline protect --apply${BT}"`,
    `gh pr comment 5 --body "see ${BT}pipeline protect --apply${BT}"`,
    "GIT_PAGER=cat git log -S'pipeline db-refs set x'", // R1-B3: an env assignment that cannot name a program does not switch the skip off
    "LC_ALL=C gh pr comment 5 --body 'Document pipeline db-refs set'",
    "git stash push -m 'before pipeline db-refs set x'",
    "git log --grep 'pipeline protect --apply'",
    "git log --grep='pipeline db-refs set' --output=history.txt", // #1309: --output only writes a file, like the `>` redirect already allowed
    "git log --grep='pipeline protect --apply' --output=history.txt",
    // #1346: a `cd` / `mkdir` setup step before the file-writing git read still leaves nothing to read the file (the read was refused once anything else shared the line)
    "mkdir -p reports && git log --grep='pipeline protect --apply' --output=reports/history.txt",
    "cd /work/dir && git log --grep='pipeline protect --apply' --output=history.txt",
    "mkdir -p reports; git log --grep='pipeline db-refs set' > reports/history.txt",
    // #1355: a ` { ` inside a QUOTED word is text, not a group (the raw-text brace check refused the setup-step line)
    "mkdir -p reports && git log -F --grep='fix { pipeline protect --apply }' --output=reports/history.txt",
    'mkdir -p reports && git log -F --grep="fix { pipeline protect --apply }" --output=reports/history.txt',
    // #1448 R1-S1: the quoted brace reaches the terminal check (no --output, a later command on the line)
    "git grep -h -o -F 'fix { pipeline protect --apply }' docs && git status --short",
    // R1-F1: words that only combine across a whole line (a -C directory ending in pipeline, a later path naming db-refs) are no quoted command
    'git -C /home/u/claude-pipeline add test/db-refs.test.mjs',
    'git -C /home/u/claude-pipeline worktree add .worktrees/db-refs-fix -b db-refs-fix origin/main',
    "git -C /home/u/claude-pipeline log -S'gitRunsWord' --oneline -- test/db-refs.test.mjs",
    // R1-B1 / R1-B3: a merge message and an escaped-backtick stash message only name the command
    "git merge --no-ff -m 'Document pipeline db-refs set' topic",
    `git stash push -m "before ${BT}pipeline db-refs set${BT}"`,
    `git merge --no-ff -m "Document ${BT}pipeline db-refs set${BT}" topic`, // R2-B3
    // R3-B1: a -C directory named pipeline plus a later path naming db-refs are two unrelated words
    'git -C /work/pipeline -c color.ui=never diff -- test/db-refs.test.mjs',
    'git -C pipeline bisect run node --test test/db-refs.test.mjs',
    'git -c color.ui=never -C /work/pipeline diff -- test/db-refs.test.mjs', // R4-B1: -C after a -c
    'git --git-dir /work/pipeline/.git -C /work/pipeline diff -- test/db-refs.test.mjs', // R5-B1: a global option with a separate value
    'git --git-dir X --work-tree /work/pipeline diff -- test/db-refs.test.mjs',
    'git -c color.ui=never diff -- pipeline > /tmp/db-refs.patch', // R6-B1: an output redirect target is no text the alias shell reads
    'git -c color.ui=never diff -- pipeline 2> db-refs.err',
    // R1-B1: a data-only git read next to a shell reader that is not fed by it stays open (the base refused only the -o / --output forms)
    "git commit -m 'Document pipeline db-refs set x' && python3 - <<'EOF'\nprint(1)\nEOF",
    // R2-B1: a runner after `&&` that reads its own heredoc never sees git's output, even with an -o search
    "git grep -o 'pipeline protect --apply' docs && python3 - <<'EOF'\nprint(1)\nEOF",
    "git grep -o 'pipeline db-refs set x' docs; sh <<'EOF'\ntrue\nEOF",
    "git grep -o 'pipeline protect --apply' docs && sh -n < ci/check.sh", // #1338: git prints to the terminal, so a later reader has nothing of it to read
    "git grep -o 'pipeline protect --apply' docs && cat ci/check.sh | wc -l", // #1360: a pipe later on the line, after &&, does not read git's output (catches outputRead counting any later pipe as reading git)
    'git -c color.ui=never grep -e pipeline -- docs/db-refs.md && sh -n < ci/check.sh', // R1-B1 (round 1): git prints to the terminal, the later reader has nothing of it
    'sh -n < ci/check.sh && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > matches.txt', // R2-B1 (round 2): a runner BEFORE git reads nothing git wrote, even when git is redirected to a file
    // #1369: an earlier pipeline that a top-level `&&` / `;` / `||` has ended is finished before git starts, however many pipes it had (the pipe before `cat` is no overlap with git)
    'python3 -V | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > matches.txt',
    'sh -n < ci/check.sh | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > matches.txt',
    'sh -n < ci/check.sh | cat | cat; git -c color.ui=never grep -e pipeline -- docs/db-refs.md > matches.txt',
    'sh -n < ci/check.sh |& cat || git -c color.ui=never grep -e pipeline -- docs/db-refs.md > matches.txt',
    // #1356: a subshell group that closed before git starts (the parser's shape events and separators prove it) leaves nothing to read git's patch words or output; a `$(…)` in git's own words is no side channel
    '(python3 -V) && git -c color.ui=never apply --check --directory pipeline /tmp/db-refs.patch',
    '(python3 -V); git -c color.ui=never apply --check --directory pipeline /tmp/db-refs.patch',
    '(python3 -V) && git -C "$(git rev-parse --show-toplevel)" -c color.ui=never apply --check --directory pipeline /tmp/db-refs.patch',
    '(sh -n < ci/check.sh) && git -c color.ui=never apply --check --directory pipeline /tmp/db-refs.patch',
    '(sh -n < ci/check.sh); git -c color.ui=never apply --check --directory pipeline /tmp/db-refs.patch',
    '(sh -n < ci/check.sh) && git -C "$(git rev-parse --show-toplevel)" -c color.ui=never apply --check --directory pipeline /tmp/db-refs.patch',
    '(sh -n < ci/check.sh | cat) && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > matches.txt',
    '(sh -n < ci/check.sh) | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > matches.txt',
    // #1404: a second, independent pipeline between the runner and git is finished before git starts too (the runner's own pipeline ended, and so does each later one: only git's own join must be a list separator)
    'sh -n < ci/check.sh | cat && printf ready | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > matches.txt',
    'sh -n < ci/check.sh | cat; printf ready | cat | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > matches.txt',
    'sh -n < ci/check.sh && printf ready | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > matches.txt',
    'sh -n < ci/check.sh | cat || printf ready |& cat; git -c color.ui=never grep -e pipeline -- docs/db-refs.md > matches.txt',
    '(sh -n < ci/check.sh) && printf ready | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > matches.txt',
    'sh -n < ci/check.sh | cat && (printf ready | cat) && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > matches.txt',
    'sh -n < ci/check.sh | cat && printf ready | cat && printf again | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > matches.txt',
    // R1-B2: a check that opens only after git (`; if test -s matches.txt; then …; fi`) cannot make an earlier, finished pipeline run again
    'sh -n < ci/check.sh | cat && printf ready | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > matches.txt; if test -s matches.txt; then echo found; fi',
    "(cat patterns; cat extra) 2>/dev/null | git grep -h -o -f - -e 'pipeline protect --apply' docs", // R1-B1: git is the last stage, its output stays on the terminal
    // R1-B3 / R1-B4 / R1-F1: the finished runner before git stays proven whatever follows git or leads the line (an `if`, a `find`, the `[` test builtin: the base predicate only read the joins between the runner and git)
    'sh -n < ci/check.sh && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > matches.txt; if test -s matches.txt; then echo found; fi',
    'sh -n < ci/check.sh && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > matches.txt; find docs -name README.md',
    '[ -f ci/check.sh ] && sh -n < ci/check.sh && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > matches.txt',
    '[ -f ci/check.sh ] && sh -n < ci/check.sh && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > matches.txt; [ -s matches.txt ] && echo found',
    // #1350: `timeout` / `nice` keep git's stdout on the terminal and run it once in the foreground, so a later command still has nothing of it to read
    "timeout 30 git grep -h -o 'pipeline protect --apply' docs && git status --short",
    "timeout -k 5 30 git grep -h -o 'pipeline protect --apply' docs; git status --short",
    "nice -n 5 git grep -h -o 'pipeline protect --apply' docs && git status --short",
    "timeout 30 nice git grep -h -o 'pipeline protect --apply' docs && git status --short",
    "echo a | timeout 30 git grep -h -o 'pipeline protect --apply' docs && git status --short", // (git as the LAST stage of a pipeline is no producer)
    // #1366: a group or subshell producer in front of git is no stage after it: git is still the LAST stage and prints to the terminal
    "(cat patterns; cat extra) | git grep -h -o -f - -e 'pipeline protect --apply' docs",
    "(cat patterns; cat extra) |& git grep -h -o -f - -e 'pipeline protect --apply' docs", // (`|&` into git: git's own stdout is still the terminal; echo a |& git grep … was allowed before)
    "cat a | (cat b) | git grep -h -o -f - -e 'pipeline protect --apply' docs",
    "(cat patterns; cat extra) | git grep -h -o -f - -e 'pipeline protect --apply' docs && git status --short",
    "(cat coprocess-patterns; cat extra) | git grep -h -o -f - -e 'pipeline protect --apply' docs", // #1438: a file name that only contains the letters `coproc` is no coproc keyword
    "(cat coprocess-patterns; cat extra) | git grep -h -o -f - \\\n  -e 'pipeline protect --apply' docs", // R2-B1: a continuation between the arguments does not turn the file name into a keyword
    "(cat coproc.txt; cat extra) | git grep -h -o -f - -e 'pipeline protect --apply' docs", // #1477: a dot (or a hyphen or slash) glues the letters into a file name, no keyword
    // #1345: a Git search whose matches only go to a counter / trimmer (wc, head, tail, uniq with flags only) never reaches a shell: it is a terminal read
    "git grep -h -o 'pipeline protect --apply' docs | wc -l",
    "git grep -h -o 'pipeline protect --apply' docs | head -n 3",
    "git grep -h -o 'pipeline protect --apply' docs | uniq -c | tail -n 2",
    // #1384: a producer group (quoted file names too) only feeds git's stdin; git's matches still end on the terminal
    "cat patterns | git grep -h -o -f - -e 'pipeline protect --apply' docs",
    "{ cat 'search patterns'; cat extra; } | git grep -h -o -f - -e 'pipeline protect --apply' docs",
    "{ cat 'a}b'; cat 'c {d'; } | git grep -h -o -f - -e 'pipeline protect --apply' docs", // a brace inside quotes is no group token
    // #1417: a brace group that closes before git is the same producer stage as a subshell
    "{ cat patterns; cat extra; } | git grep -h -o -f - -e 'pipeline protect --apply' docs",
    "{ cat patterns; cat extra; } 2>/dev/null | git grep -h -o -f - -e 'pipeline protect --apply' docs",
    "{ cat patterns; cat extra; } 2>/dev/null | git grep -h -o -f - -e 'pipeline protect --apply' docs && git status --short",
    // #1448 R1-B1: a command after `&&` / `;` / `||` that starts its OWN pipeline cannot read git's output (the `&&` ended git's pipeline)
    "{ cat patterns; cat extra; } | git grep -h -o -f - -e 'pipeline protect --apply' docs && git status --short | wc -l",
    "{ cat patterns; cat extra; } 2>/dev/null | git grep -h -o -f - -e 'pipeline protect --apply' docs; git status --short | wc -l",
    "{ cat patterns; cat extra; } | git grep -h -o -f - -e 'pipeline protect --apply' docs || git status --short | head -n 3",
    // #1457: a quoted `=(` / `<(` in a later pipeline's word is a literal, not a zsh process substitution
    "{ cat patterns; } | git grep -h -o -f - -e 'pipeline protect --apply' docs && git diff | grep -F '=('",
    "{ cat patterns; } | git grep -h -o -f - -e 'pipeline protect --apply' docs && git diff | grep -F \"=(\"",
    "{ cat patterns; } | git grep -h -o -f - -e 'pipeline protect --apply' docs && git diff | grep -F '<(' -e '>('",
    "{ cat a; cat b; } | git grep -h -o -f - -e 'pipeline protect --apply' docs && git diff | grep -F 'C:\\tmp=('", // #1476: a backslash inside single quotes is a literal, not an escape (catches the blanket backslash refusal)
    "{ cat a; cat b; } | git grep -h -o -f - -e 'pipeline protect --apply' docs && git diff | grep -F \"a\\\"=(\"", // #1476: an escaped quote inside double quotes does not end the string, so the `=(` after it is still quoted (catches a scan that ends the string at the escaped quote)
    // #1297: an inert -c (colour / quotepath / advice) leaves the subcommand readable, so a data-only git read keeps the names-only skip
    "git -c color.ui=never grep -F 'pipeline db-refs set'",
    "git -c color.ui=never grep -F 'pipeline protect --apply'",
    // #1281 / #1301: `git bisect run <names-only command>` and a print-and-exit interpreter next to a search are no runner of the named word
    "git bisect run git grep -q 'pipeline db-refs set x'",
    "git bisect run git grep -q 'pipeline protect --apply'",
    'python3 --version && rg -e pipeline -e db-refs -e set',
    'node --version && rg -e pipeline -e protect -e --apply', // R1-S1: the literal --apply token, so the skip is what lets it through
    "git bisect run git grep -o 'pipeline db-refs set x' docs && git bisect reset", // R1-B3
    "git bisect run grep -q 'pipeline db-refs set x' docs && git bisect reset", // R2-B1: terminal only
    "git bisect run grep -q 'pipeline db-refs set x' README.md > /dev/null && git bisect reset", // R3-B1: a redirect to /dev/null discards the output
    // #1314: the joined whole-line text no longer glues `pipeline` to `db-refs` across a search pattern and a path
    'git -c color.ui=never grep -e pipeline -- test/db-refs.test.mjs',
    'git -c core.quotepath=off -C /work/pipeline grep -e pipeline -- test/db-refs.test.mjs',
    // #1324: an input redirect FILE name is no text the alias shell reads
    'git -c color.ui=never apply --check --directory pipeline < /tmp/db-refs.patch',
    "git -c alias.x='!sh' x < /tmp/db-refs.patch",
    'git --git-dir=.git apply --check --directory pipeline < /tmp/db-refs.patch', // R1-S1: option-led, so the joined text is built and must leave the file name out
    "git --git-dir=.git apply --check --directory pipeline < '/tmp/db-refs (1).patch'", // R2-B2: a literal parenthesis in a quoted file name is no process substitution
    // #1337: an inert -c before a git builtin (it cannot be an alias) leaves the directory and patch words as plain arguments
    'git -c color.ui=never apply --check --directory pipeline /tmp/db-refs.patch',
    'git -c core.quotepath=off -C /work/pipeline apply --directory pipeline db-refs.patch',
    'git -c color.ui=never diff -- pipeline /tmp/db-refs.patch',
    'git -c color.ui=never apply --check --directory pipeline /tmp/db-refs.patch && python3 -V', // R2-B1: an interpreter that reads no git output is no reader of the patch words
    // routine repo lines whose file names carry db-refs / live-db-apply stay open
    'git add test/db-refs.test.mjs',
    'git diff -- pipeline/lib/db-refs.mjs',
    'git -c color.ui=never diff',
    'git log -p pipeline/lib/live-db-apply.mjs',
    'git -c color.ui=never log -p pipeline/lib/live-db-apply.mjs',
    // #1336: a heredoc body that only names the command (a commit message, with no alias shell) stays allowed
    "git commit -F - <<EOF\ndocs: explain pipeline db-refs set x in prose\nEOF",
    "git --git-dir=.git commit -F - <<EOF\ndocs: explain pipeline protect --apply in prose\nEOF",
    "git -c user.name=x commit -F - <<'MSG'\nDocument pipeline db-refs set\nMSG", // R1-B2: a builtin cannot be an alias, so its message is no shell input
    "git -c user.name=x -c commit.gpgsign=false tag -F - v1 <<'MSG'\nnotes: pipeline protect --apply\nMSG",
    "git -c user.name=Reviewer am <<'PATCH'\n+Document pipeline db-refs set in the guide\nPATCH", // #1347: am is a builtin, so a -c cannot make it an alias shell
    "git -c user.name=Reviewer am --3way <<'PATCH'\n+Document pipeline protect --apply in the guide\nPATCH",
    // #1394: a key that only shapes the message text (cleanup, verbose, status, the comment character) can never start a program, so the commit message is no shell input
    "git -c commit.cleanup=strip commit -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -ccore.commentChar=';' commit -F - <<'MSG'\nnotes: pipeline protect --apply\nMSG",
    "git -c user.name=x -c commit.verbose=false commit -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip tag -F - v1 <<'MSG'\nnotes: pipeline protect --apply\nMSG",
    "git -c commit.cleanup=strip commit --file=- <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c user.name=x hash-object -t blob --stdin <<'EOF'\nDocument pipeline db-refs set x\nEOF", // #1407: -t is no editor flag for a non-commit builtin under an identity key
    // #1411 #1412: options that take no value (sign-off, all, quiet, verbose, amend …) may come before -F - or share its short cluster; git still reads the message from stdin
    "git -c commit.cleanup=strip commit -sF - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -asF- <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit --amend -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -s --amend --file=- <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip tag -a -F - v1 <<'MSG'\nnotes: pipeline protect --apply\nMSG",
    // #1452: a negated option that keeps -F - in effect and opens no editor (signing, hooks, sign-off, --no-edit) leaves the message unread
    "git -c commit.cleanup=strip commit -F - --no-gpg-sign <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --no-verify --no-edit <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "GIT_EDITOR='sh -s' git commit -F - --no-gpg-sign <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    // #1408: a bare editor in the variable, or a git subcommand that never starts the editor, leaves the body as plain text
    "GIT_EDITOR=vim git commit -F - <<EOF\npipeline db-refs set x\nEOF",
    "export GIT_EDITOR=vim; git commit -F - <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR='sh -s' git status <<EOF\npipeline db-refs set x\nEOF",
    // R1-B2: `-F -` reads the message from stdin and never starts the editor, so a path / unknown editor value changes nothing
    "EDITOR=/usr/bin/vim git commit -F - <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "GIT_EDITOR='sh -s' git commit --file=- <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "EDITOR=/usr/bin/vim git tag -F - v1 <<'MSG'\nnotes: pipeline protect --apply\nMSG",
    // #1435 #1432: the stdin exemption holds only for a real `-F -` among known flag-only options (exact spellings) before any `--`
    "GIT_EDITOR='sh -s' git commit -a -F- <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "GIT_EDITOR='sh -s' git commit --file=- -- some/path <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "GIT_EDITOR='sh -s' git tag -a v1 -F - <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "GIT_EDITOR='sh -s' git notes add -F - HEAD <<'MSG'\nDocument pipeline db-refs set\nMSG",
    // #1454: git notes' own `--ref` (one word `--ref=<ref>` or two words `--ref <ref>`, plain value) is stepped over before add / append
    "EDITOR=/usr/bin/vim git notes --ref=review add -F - HEAD <<< 'Document pipeline db-refs set'",
    "EDITOR=/usr/bin/vim git notes --ref review add -F - HEAD <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "EDITOR=/usr/bin/vim git notes --ref=review append -F - HEAD <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "GIT_EDITOR='sh -s' git commit -SABCD -F - <<'MSG'\nDocument pipeline db-refs set\nMSG", // R2-B1: -S with an attached key id and --gpg-sign[=key] take no separate value
    "GIT_EDITOR='sh -s' git commit --gpg-sign=ABCD -F - <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "GIT_EDITOR='sh -s' git commit -S -F - <<'MSG'\nDocument pipeline db-refs set\nMSG", // R1-B1: exact -S (sign) stays exempt
    // #1485: a short cluster of flag-only letters ending in F (`-sF -`, `-asF-`) is the stdin message in the editor-variable path too (the -c path has taken it since #1411)
    "EDITOR=/usr/bin/vim git commit -sF - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "EDITOR=/usr/bin/vim git commit -asF- <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "EDITOR=/usr/bin/vim git tag -aF - v1 <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    // #1480: an exact negation, an attached `--cleanup=<mode>` and a plain positional (a tag name) before -F - leave the message on stdin, in both paths
    "git -c commit.cleanup=strip commit --no-gpg-sign -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit --no-signoff --no-verify -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit --cleanup=strip -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "EDITOR=/usr/bin/vim git commit --cleanup=strip -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "EDITOR=/usr/bin/vim git commit --no-gpg-sign -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip tag -a v1.2.3 -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "EDITOR=/usr/bin/vim git tag -a v1.2.3 -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip tag --no-sign -F - v1 <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    // #1482: the letters of an attached signing key (`-S0xcafe1234`: a c, an e) are the key, not editor flags
    "EDITOR=/usr/bin/vim git commit -F - -S0xcafe1234 <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - -S0xcafe1234 <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - -sS0xcafe1234 <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip tag -a -F - -u0xcafe1234 v1 <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "EDITOR=/usr/bin/vim git tag -a -F - -u0xcafe1234 v1 <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    // #1514 #1481 #1519: a literal positional (spaces allowed once dequoted) and the exact `--status` / `--no-status` (they only shape the template text) before or after -F - are no editor request, in both paths
    "EDITOR=/usr/bin/vim git commit README.md -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "EDITOR=sh git commit README.md -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "EDITOR=/usr/bin/vim git commit -F - --no-status <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "EDITOR=/usr/bin/vim git commit --status -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --no-status <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit --no-status -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit --status -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    // #1532: a literal accented / non-ASCII pathspec is no more an editor request than an ASCII one, in both paths
    "EDITOR=/usr/bin/vim git commit 'docs/café.md' -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "EDITOR=sh git commit -F - 'docs/日本 語.md' <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit 'docs/café.md' -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - docs/café.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    // R1-F2 of #1549: a decomposed accent (`cafe` + U+0301, the form macOS writes to disk) is a combining mark, not a letter
    "git -c commit.cleanup=strip commit -F - 'docs/cafe\u0301.md' <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    // R2-B1 of #1528: words after `--` are pathspecs, never options (the editor-variable path stops there too)
    "git -c commit.cleanup=strip commit -F - -- \"$file\" <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit --no-status -F - -- \"$file\" <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    // R3-B1 of #1528: an option whose value is attached cannot take the `--` as its value
    "git -c commit.cleanup=strip commit -F - --cleanup=strip -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit --file=- -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F- -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -sF- -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - -S0xabc -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --author='A <a@b>' -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip tag -a -F - -u0xabc -- v1 <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    // R5-B1 R5-F1 of #1528: every flag-only option of commit / tag (exact spelling) may stand right before `--`
    "git -c commit.cleanup=strip commit -F - -o -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - -i -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - -so -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - -io -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - -z -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --only -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --include -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --reset-author -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --dry-run -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --short -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --branch -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --porcelain -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --long -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --null -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --verify -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --ahead-behind -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --pathspec-file-nul -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --gpg-sign -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --untracked-files -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --quiet -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --verbose -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --allow-empty-message -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip tag -F - --annotate -- v1 <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip tag -F - --sign -- v1 <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip tag -F - --no-sign -- v1 <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip tag -F - --force -- v1 <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip tag -F - -f -- v1 <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    // R6-B1 of #1528: the base's SAFE_NEGATIONS and tag's --create-reflog may stand right before `--` too
    "git -c commit.cleanup=strip tag -F - --no-edit -- v1 <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip tag -F - --create-reflog -- v1 <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --no-verify -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    // R4-B1 of #1528: ONE shape before `--`: flag-only letters, optionally ending in the attached-value letter with its value (commit S / u, tag u)
    "git -c commit.cleanup=strip commit -F - -sS0xabc -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - -S -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - -u -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - -uno -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - -su -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - -asS0xabc -- README.md <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip tag -a -F - -au0xabc -- v1 <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip tag -F - -u0xabc -- v1 <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip tag -F - -sa -- v1 <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit 'Release Notes.md' -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "EDITOR=/usr/bin/vim git commit 'Release Notes.md' -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "GIT_EDITOR='sh -s' git constructor --short <<'MSG'\nDocument pipeline db-refs set\nMSG", // R1-B3: an Object.prototype name is no subcommand and must not crash the flag table
  ]) assert.equal(bash(cmd), 'allow', cmd);
  // R3-B2's runner in another pipeline: refused since the #807 visible-program rule (owner-accepted 2026-11-24: a pipe into a shell runs text the line does not hold); the allowed shape is the `sh -n < ci/check.sh` row above.
  assert.equal(bash("git grep -o 'pipeline protect --apply' docs && cat ci/check.sh | sh -n"), 'deny');
  for (const cmd of [
    'pipeline db-refs set x',
    `${PIPE} protect --apply`,
    "git rebase -x 'pipeline db-refs set x'",
    "git rebase -x 'pipeline protect --apply'",
    "git --literal-pathspecs rebase -x 'pipeline db-refs set x'",
    "git -c alias.x='!pipeline protect --apply' x",
    "git difftool -x 'pipeline db-refs set x'", // #1282: a subcommand outside the data-only list fails closed
    "git filter-branch --tree-filter 'pipeline db-refs set x' HEAD",
    "git rebase --exe 'pipeline protect --apply' main",
    "git -c alias.d='!pipeline db-refs' d set x", // R2-B1 / R2-F1: git appends the trailing words to a shell command
    "git submodule foreach 'pipeline db-refs' set x",
    "git submodule foreach 'pipeline protect' --apply",
    "git bisect run sh -c 'pipeline protect \"$@\"' _ --apply",
    "git -c alias.x='!sh' x <<< 'pipeline db-refs set'", // R5-F1: the here-string feeds the alias shell
    "git -c alias.x='!sh' x <<< 'pipeline protect --apply'",
    // #1336: the command's own heredoc body feeds the alias shell too
    "git -c alias.x='!sh' x <<EOF\npipeline db-refs set x\nEOF",
    "git -c alias.x='!sh' x <<EOF\npipeline protect --apply\nEOF",
    "git -c alias.x='!sh' x <<-EOF\n\tpipeline db-refs set x\n\tEOF",
    // #1343 #1364: the attached --config-env=alias.x=VAR and glued -calias.x=... spellings feed the alias shell like the spaced ones
    "git --config-env alias.x=VAR x <<EOF\npipeline db-refs set x\nEOF",
    "git --config-env=alias.x=VAR x <<EOF\npipeline db-refs set x\nEOF",
    "git --config-env=alias.x=VAR x <<EOF\npipeline protect --apply\nEOF",
    "git -calias.x='!sh' x <<EOF\npipeline db-refs set x\nEOF",
    "git -calias.x='!sh' x <<-EOF\n\tpipeline protect --apply\n\tEOF",
    // #1347: a builtin that starts a command still hands it the heredoc as stdin, so its body is read
    "git -c user.name=x bisect run sh <<EOF\npipeline db-refs set x\nEOF",
    "git -c user.name=x rebase -x sh main <<EOF\npipeline db-refs set x\nEOF",
    "git -c user.name=x submodule foreach sh <<EOF\npipeline db-refs set x\nEOF",
    // R1-B1 / #1348: a builtin can start core.editor / diff.external / a merge-index operand with the heredoc as inherited stdin, so only identity / inert -c keys let the body go unread
    "git -c core.editor='sh -s' config --edit <<EOF\npipeline db-refs set x\nEOF",
    "git -c core.editor='sh -s' revert HEAD <<EOF\npipeline db-refs set x\nEOF",
    "git -c diff.external='sh -s' diff <<EOF\npipeline db-refs set x\nEOF",
    "git -c user.name=x merge-index sh -a <<EOF\npipeline db-refs set x\nEOF",
    "git --config-env=core.editor=ED cherry-pick -e abc <<EOF\npipeline db-refs set x\nEOF",
    "git -ccore.editor='sh -s' branch --edit-description <<EOF\npipeline db-refs set x\nEOF",
    // R1-B1 / R2-B1 / R2-F1 (#1405): a message-shape key is inert only for commit / tag reading -F - with no edit / template / reedit option; every other editor-opening form keeps the heredoc body read
    "GIT_EDITOR='sh -s' git -c commit.cleanup=strip commit --edit -F - <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR=sh git -c commit.cleanup=strip commit -e -F - <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR=sh git -c commit.cleanup=strip commit --e -F - <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR=sh git -c commit.cleanup=strip commit -F - -m x -- --edit <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR=sh git -c commit.cleanup=strip commit -m -- --edit -F - <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR=sh git -c commit.cleanup=strip tag -e -F - v1 <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR=sh git -c commit.cleanup=strip commit -t /dev/stdin <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR=sh git -c commit.cleanup=strip commit -c HEAD <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR=sh git -c commit.cleanup=strip commit --reedit-message=HEAD <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR=sh git -c commit.cleanup=strip commit -C HEAD -F - <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR=sh git -c commit.cleanup=strip commit --reuse-message=HEAD -F - <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR='sh -s' git -c commit.cleanup=strip commit -p -F - <<EOF\ne\npipeline db-refs set x\nEOF", // an interactive add reads the heredoc first: its `e` answer opens the editor on the rest
    "GIT_EDITOR='sh -s' git -c commit.cleanup=strip commit --interactive -F - <<EOF\ne\npipeline db-refs set x\nEOF",
    "GIT_EDITOR='sh -s' git -c commit.cleanup=strip commit -- --file=- <<EOF\npipeline db-refs set x\nEOF", // R3-B1: after `--` the word is a pathspec, the default editor opens
    "GIT_EDITOR='sh -s' git -c commit.cleanup=strip commit --trailer -F - <<EOF\npipeline db-refs set x\nEOF", // R3-F1: a value-taking option swallows -F
    "GIT_EDITOR='sh -s' git -c commit.cleanup=strip commit --author -F - <<EOF\npipeline db-refs set x\nEOF",
    // #1411 #1412: only listed no-value options may lead; a value-taking letter in the cluster (-S, -u, -m) or an unlisted option before -F - keeps the body read
    "GIT_EDITOR='sh -s' git -c commit.cleanup=strip commit -SF - <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR='sh -s' git -c commit.cleanup=strip commit -mF - <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR='sh -s' git -c commit.cleanup=strip commit --amend --trailer -F - <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR='sh -s' git -c commit.cleanup=strip commit -seF - <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR='sh -s' git -c commit.cleanup=strip tag -u -F - v1 <<EOF\npipeline db-refs set x\nEOF",
    // #1410: an identity key never hides the body from an editor that -e / --edit opens on it (the editor shell reads the message file)
    "GIT_EDITOR=sh git -c user.name=x commit -e -F - <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR='sh -s' git -c user.name=x -c commit.gpgsign=false commit --edit -F - <<EOF\npipeline protect --apply\nEOF",
    "GIT_EDITOR=sh git -c user.email=x tag -e -F - v1 <<EOF\npipeline db-refs set x\nEOF",
    // #1456: with no -c key the editor-variable check uses the same strict stdin test: a cancelled or swallowed -F - opens the editor shell on the heredoc
    "GIT_EDITOR='sh -s' git commit -F - --no-file <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR='sh -s' git tag -a -F - --no-file v1 <<EOF\npipeline protect --apply\nEOF",
    "GIT_EDITOR='sh -s' git commit -- --file=- <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR='sh -s' git commit --trailer -F - <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR='sh -s' git commit -F - --no-gpg-sig <<EOF\npipeline db-refs set x\nEOF", // #1452: only the exact negations below are read as harmless; an abbreviation keeps the body read
    "GIT_EDITOR='sh -s' git -c commit.cleanup=strip commit -F - --no-file <<EOF\npipeline db-refs set x\nEOF", // R4-B1: a negated option cancels the -F - source, the default editor opens
    "GIT_EDITOR='sh -s' git -c commit.cleanup=strip commit -F - --no-f <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR=sh git -c commit.cleanup=strip commit <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR=sh git -c commit.cleanup=strip commit --amend <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR=sh git -c commit.cleanup=strip tag -a v1 <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR=sh git -c commit.cleanup=strip notes add <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR=sh git -c commit.cleanup=strip branch --edit-description <<EOF\npipeline db-refs set x\nEOF",
    // #1394: a message-shaping key does not mask a program-starting key (core.editor, alias.*) on the same line
    "git -c commit.cleanup=strip -c core.editor='sh -s' commit <<EOF\npipeline db-refs set x\nEOF",
    "git -c commit.cleanup=strip -c alias.x='!sh' x <<EOF\npipeline db-refs set x\nEOF",
    // #1408: an editor variable that is no bare editor makes the heredoc the editor shell's script (an env prefix, an identity -c, EDITOR / VISUAL / GIT_SEQUENCE_EDITOR, an earlier export on the line)
    "GIT_EDITOR='sh -s' git commit <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR=sh git commit --edit -F - <<EOF\npipeline db-refs set x\nEOF",
    "EDITOR=/usr/bin/vim git commit -e -F - <<'MSG'\nDocument pipeline db-refs set\nMSG", // R1-B2: -e / --edit asks for the editor even with -F -
    "EDITOR=/usr/bin/vim git commit -eF - <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "EDITOR=/usr/bin/vim git commit --file=- --edit <<'MSG'\nDocument pipeline db-refs set\nMSG",
    // R2-S2: a cluster ending in the stdin `-`, and an abbreviated --edit / --patch / --interactive, still start the editor (or read the heredoc as keystrokes)
    "EDITOR=/usr/bin/vim git commit -eF- <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "EDITOR=/usr/bin/vim git commit --ed -F - <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "GIT_EDITOR='sh -s' git commit --pat -F - <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "GIT_EDITOR='sh -s' git commit --interactive -F - <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "GIT_EDITOR='sh -s' git commit --int -F - <<'MSG'\nDocument pipeline db-refs set\nMSG",
    // #1485 #1480 #1482: the wider shapes stop at the value letters: a value-taking option before -F - swallows it, an editor letter in the cluster or after a signing key still opens the editor, an abbreviated negation stays read
    "EDITOR=/usr/bin/vim git commit -seF - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "EDITOR=/usr/bin/vim git commit -sSF - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "EDITOR=/usr/bin/vim git commit -mF - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "EDITOR=/usr/bin/vim git commit --cleanup -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit --cleanup -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit --trailer -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "EDITOR=/usr/bin/vim git commit --no-gpg-sig -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit --no-gpg-sig -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    // R1-B1 of #1510: an unexpanded run-time word (a variable, a backtick, a glob, a tilde) before -F - may be --edit at run time: only a literal word is a plain positional
    "git -c commit.cleanup=strip commit \"$M\" -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit `echo --edit` -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit *dit -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip tag -a ~v1 -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -m -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "EDITOR=/usr/bin/vim git commit -u -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip tag -u -F - v1 <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "EDITOR=/usr/bin/vim git tag -u -F - v1 <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "EDITOR=/usr/bin/vim git commit -F - -S0xcafe1234 -e <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - -S0xcafe1234 -e <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - -eS0xcafe1234 <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - -cS0xcafe1234 <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -eF - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip tag -a v1 -e -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    // #1514: a run-time word before -F - (editor-variable path too) may be --edit; #1481: another `--no-…` word stays a possible cancellation; #1519: a spaced word that holds a `$` / glob / tilde is no literal
    "EDITOR=sh git commit \"$M\" -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "EDITOR=/usr/bin/vim git commit -F - \"$M\" <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "EDITOR=sh git tag -a `echo --edit` -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "EDITOR=/usr/bin/vim git commit -F - --no-xyz <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --no-xyz <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    // #1532: a non-ASCII letter widens the literal shape only: `$`, glob, `~` and a leading dash still make the word a possible --edit
    "EDITOR=sh git commit 'docs/café$X.md' -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "EDITOR=sh git commit 'docs/café*.md' -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "EDITOR=sh git commit '~café' -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "EDITOR=sh git commit '-édit' -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit 'docs/café$X.md' -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - 'docs/café*.md' <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - '~café' <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    // R1-B1 of #1528: on the -c path a run-time word AFTER -F - may be --no-file / --edit too
    "git -c commit.cleanup=strip commit -F - \"$M\" <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - -m -- \"$M\" <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - -F -- \"$M\" <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - -sF -- \"$M\" <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip tag -a -F - -u -- \"$M\" <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip tag -F - -au -- \"$M\" <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --message -- \"$M\" <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --file -- \"$M\" <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --cleanup -- \"$M\" <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --template -- \"$M\" <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --fixup -- \"$M\" <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --trailer -- \"$M\" <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --date -- \"$M\" <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --edit -- \"$M\" <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - -oc -- \"$M\" <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --no-xyz -- \"$M\" <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit -F - --author -- \"$M\" <<'MSG'\nDocument pipeline db-refs set x\nMSG", // R2-B1: a value-taking option right before `--` takes it as its value
    "git -c commit.cleanup=strip commit -F - --no-status \"$M\" <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit --no-status \"$M\" -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit '$M x' -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit \"$M x\" -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit 'a b*' -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    "git -c commit.cleanup=strip commit ' --edit' -F - <<'MSG'\nDocument pipeline db-refs set x\nMSG",
    // #1435: an option VALUE is no option (`--author -F -` / `-t -F -`: -F is the value, the editor still starts); notes add -c / --reedit-message start it too; #1432: words after `--` are pathspecs; an unlisted cluster is no stdin option
    "GIT_EDITOR='sh -s' git commit --author -F - <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "GIT_EDITOR='sh -s' git commit -t -F - <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "GIT_EDITOR='sh -s' git commit --date -F - <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "GIT_EDITOR='sh -s' git commit -- --file=- <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "GIT_EDITOR='sh -s' git notes add -c HEAD -F - <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "GIT_EDITOR='sh -s' git notes add --reedit-message=HEAD -F - <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "GIT_EDITOR='sh -s' git notes add --reedit HEAD -F - <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "GIT_EDITOR='sh -s' git commit -mF - <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "GIT_EDITOR='sh -s' git notes show -F - <<'MSG'\nDocument pipeline db-refs set\nMSG",
    // #1454: a `--ref` with no plain value (empty, a dash word, a missing value) or a non-add/append notes verb after it keeps the heredoc check
    "GIT_EDITOR='sh -s' git notes --ref -F add -F - HEAD <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "GIT_EDITOR='sh -s' git notes --ref= add -F - HEAD <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "GIT_EDITOR='sh -s' git notes --ref --force add -F - HEAD <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "GIT_EDITOR='sh -s' git notes --ref=-x add -F - HEAD <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "GIT_EDITOR='sh -s' git notes --ref=review edit -F - HEAD <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "GIT_EDITOR='sh -s' git notes --ref review edit HEAD <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "GIT_EDITOR='sh -s' git notes --ref=review add <<'MSG'\nDocument pipeline db-refs set\nMSG",
    "GIT_EDITOR='sh -s' git -c user.name=x commit <<EOF\npipeline db-refs set x\nEOF",
    "EDITOR=sh git tag -a v1 <<EOF\npipeline protect --apply\nEOF",
    "VISUAL=sh git merge topic <<EOF\npipeline db-refs set x\nEOF",
    "GIT_SEQUENCE_EDITOR=sh git rebase -i main <<EOF\npipeline db-refs set x\nEOF",
    "export GIT_EDITOR=sh; git commit <<EOF\npipeline db-refs set x\nEOF",
    "GIT_EDITOR='sh -s' git commit <<< 'pipeline db-refs set x'",
    // #1297 / #1314 / #1324: only an inert -c key is stepped over; any other key (a pager, an alias, a pager.* entry) keeps the line option-led
    "git -c core.pager='pipeline db-refs set x' log",
    "git -c color.ui=never -c alias.x='!pipeline db-refs' x set",
    "git -c color.ui=never -c alias.x='!pipeline protect --apply' x",
    "git -c color.ui=never rebase -x 'pipeline db-refs set x' main",
    "git -c COLOR.UI=never -c pager.log='pipeline protect --apply' log",
    "git -c alias.x='!sh' x < <(echo 'pipeline db-refs set')", // a process substitution target is text the alias shell reads
    "git -c alias.x='!sh' x < =(echo 'pipeline db-refs set')", // R1-B2: the zsh spelling
    // R1-B1 / R1-B3: a `-c` before a (configured) alias name still hands the here-string and the trailing words to the alias shell; only namesOnly reads past an inert -c
    "git -c color.ui=never x <<< 'pipeline db-refs set'",
    "git -c color.ui=never x 'pipeline protect' --apply",
    "git -c color.ui=never log -1 --format='pipeline db-refs set x' | sh",
    // #1337: only a git builtin is read past an inert -c; an unknown name (a possible alias) and an alias-shell feed stay fail-closed
    "git -c color.ui=never x --directory pipeline db-refs.patch",
    "git -c color.ui=never x --check pipeline /tmp/db-refs.patch",
    "git -c color.ui=never x --directory pipeline /tmp/db-refs.patch | sh", // R1-B1 / R1-B3: an unknown name fed to a shell stays refused
    "git -c color.ui=never grep -e pipeline -- docs/db-refs.md | sh", // R1-B1: a builtin whose output feeds a shell keeps the joined-word check
    "git -c color.ui=never grep -e pipeline -- docs/db-refs.md | { true; cat; } | sh", // R3-B1: a separator inside a group between git and the reader is no top-level break
    "git -c color.ui=never grep -e pipeline -- docs/db-refs.md | (sh)", // a grouped runner after git still reads its output
    "git -c color.ui=never grep -e pipeline -- docs/db-refs.md > >(sh)", // R4: a process substitution runner reads git's output
    "(true) && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > >(sh)",
    "git -c color.ui=never grep -e pipeline -- docs/db-refs.md 2> >(sh)",
    // R3-B1 / R3-F1 (round 3): an earlier runner is finished before git only across `;` / `&&` / `||`; a background job or a pipeline side runs at the same time as git
    'sh -n < f & git -c color.ui=never grep -e pipeline -- docs/db-refs.md > f',
    'sh -n < out.txt | git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt',
    'sh -n < out.txt |& git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt',
    // #1369: the earlier pipeline must END before git: git as a later stage of it, a background pipeline or a job on the same line keeps the line-wide answer
    'sh -n < out.txt | cat | git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt',
    'sh -n < out.txt | cat & git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt',
    'sh -n < out.txt | cat |& git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt',
    'sh -n < out.txt | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md | sh',
    "sh -n < out.txt | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > >(sh)", // R4-B1: a process substitution in git's own redirect reads its output
    "sh -n < out.txt | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md 2> >(sh)",
    'exec 3> >(sh); sh -n < out.txt | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md >&3', // a runner opened on a side channel before git: the pipeline's end proves nothing about it
    'exec 3> >(sh); python3 -V | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md >&3',
    "coproc sh; sh -n < out.txt | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md >&p",
    'mkfifo p; sh -n < p | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > p', // a fifo is a reader that waits for git
    // #1356: the group must be closed before git, the whole line must hold no process substitution, `&` job, exec descriptor, fifo or coproc, and a group after git stays refused (#1351)
    "(sh -n < out.txt) && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > >(sh)", // R4-B1: the parser emits the process substitution BEFORE git with a default `;`, which looks like a grouped runner before git
    "(sh -n < out.txt); git -c color.ui=never grep -e pipeline -- docs/db-refs.md 2> >(sh)",
    "(true) && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > >(sh)",
    '(sh -n < out.txt) | git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt', // git is a stage of the group's pipeline: both run at once
    '(sh -n < out.txt) & git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt',
    '(sh -n < out.txt &); git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt',
    '(sh -n < out.txt) && sh -n < out.txt & git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt',
    '{ sh -n < out.txt; } && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt', // only a subshell group is proven closed; a brace group stays refused
    'exec 3> >(sh); (sh -n < out.txt) && git -c color.ui=never grep -e pipeline -- docs/db-refs.md >&3',
    'exec 3> >(sh); (python3 -V) && git -c color.ui=never grep -e pipeline -- docs/db-refs.md >&3',
    'mkfifo p; (sh -n < p) && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > p',
    'mknod p p; (sh -n < p); git -c color.ui=never grep -e pipeline -- docs/db-refs.md > p',
    'coproc sh; (sh -n < out.txt) && git -c color.ui=never grep -e pipeline -- docs/db-refs.md >&p',
    "(sh -n < out.txt) && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt && (sh < out.txt)", // #1351: a group AFTER git reads what it wrote
    "git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt; (sh < out.txt)",
    // #1404: a pipe whose right side is git (or leads into its pipeline), a runner or `&` job among the later pipelines, an open group, or any side channel keeps the line-wide answer
    'sh -n < out.txt | cat && printf ready | cat | git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt',
    'sh -n < out.txt | cat && printf ready | git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt',
    'sh -n < out.txt | cat && printf ready |& git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt',
    'sh -n < out.txt | cat && printf ready | sh | git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt',
    'sh -n < out.txt | cat && printf ready | cat & git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt',
    'sh -n < out.txt | cat & printf ready | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt',
    'sh -n < out.txt | cat && printf ready | cat |& sh | git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt',
    'sh -n < out.txt | cat && printf ready | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > >(sh)',
    'sh -n < out.txt | cat && printf ready | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md 2> >(sh)',
    '(sh -n < out.txt | cat && printf ready | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt)',
    'sh -n < out.txt | cat && { printf ready | cat; git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt; }',
    'sh -n < out.txt | cat && printf ready | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt && sh < out.txt',
    'sh -n < out.txt | cat && printf ready | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt && (sh < out.txt)',
    'sh -n < out.txt | cat && printf ready | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md | sh',
    'exec 3> >(sh); sh -n < out.txt | cat && printf ready | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md >&3',
    'mkfifo p; sh -n < p | cat && printf ready | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > p',
    'coproc sh; sh -n < out.txt | cat && printf ready | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md >&p',
    'sh -n < out.txt | cat && sh < out.txt | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt && sh < out.txt',
    'printf ready | cat && sh -n < out.txt | git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt',
    // R1-B2: only a construct that opens AFTER git is ignored by the finished-before proof: a reader inside it, a branch or a loop around the pipelines, and a runner that runs again keep the refusal
    'sh -n < out.txt | cat && printf ready | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt; if test -s out.txt; then sh < out.txt; fi',
    'if true; then sh -n < out.txt | cat && printf ready | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt; fi',
    'for i in 1 2; do sh -n < out.txt | cat && printf ready | cat && git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt; done',
    'sh -n < out.txt | cat && printf ready | cat && timeout 30 nohup git -c color.ui=never grep -e pipeline -- docs/db-refs.md > out.txt',
    // R1-B1 (round 1): a separator orders the write before the read, it does not hide the file from the reader; git's output only stays on the terminal with no redirect, --output or pipe
    'git -c color.ui=never grep -e pipeline -- docs/db-refs.md > f && sh < f',
    'git -c color.ui=never grep -e pipeline -- docs/db-refs.md | tee f && sh < f',
    'git -c color.ui=never grep -e pipeline -- docs/db-refs.md 2> f && sh < f',
    "git -C /work/pipeline rebase -x 'pipeline db-refs set x' main", // R2-B2: a -C directory named pipeline is no reason to skip the runner word
    "git fetch --upload-pack='pipeline db-refs set x' ../repo",
    `gh api repos/x -f body="${BT}pipeline db-refs set x${BT}"`,
    "git --literal-pathspecs grep --open-files-in-pager='pipeline db-refs set x' y", // R1-B1
    "git log --ext-diff --grep='pipeline db-refs set x'", // #1309: a real program option still refuses
    "git grep -O'pipeline db-refs set x' y",
    "git grep --open-files-in-pager='pipeline db-refs set x' y", // #1302: plain spelling, no global option in front
    "git bisect run sh -c 'pipeline db-refs set x'", // #1281: the inner command is a shell, so the quoted word still runs
    "git bisect run sh -c 'pipeline protect --apply'",
    "git bisect run git grep -q 'pipeline db-refs set x' | sh",
    "git bisect run bat --paging=always --pager 'pipeline db-refs set x' README.md", // R1-B1: a pager is a program
    "git bisect run git grep -q 'x; pipeline db-refs set x'", // bisect run hands the joined words to a shell
    // R5-F1: git may hand each word to the inner command intact, so a spaced `-c` value or an empty `-C` word must not let the re-split reading show a fake grep
    "git bisect run git -c 'advice.x=1 grep' difftool -y -x 'pipeline db-refs set x'",
    "git bisect run git -c 'advice.x=1 grep' difftool -y -x 'pipeline protect --apply'",
    "git bisect run git -C '' difftool log -x 'pipeline db-refs set x'",
    "git bisect run git grep -o 'pipeline protect --apply' docs > f && sh f",
    "git bisect run grep -h -o 'pipeline db-refs set x' docs > f && sh f", // R2-B1: a grep-family inner prints its matches too
    "git bisect run grep -h -o 'pipeline db-refs set x' docs > /dev/stdout | sh", // R3-B1: only the literal /dev/null discards
    'echo pipeline protect --apply | csh --help', // #1372: csh is no print-and-exit runner
    'echo pipeline db-refs set x | python3 -v', // #1301: python's -v reads stdin, so it still feeds
    'echo pipeline protect --apply | sh -s --version',
    "git --no-optional-locks difftool --extcmd='pipeline db-refs set x'", // R1-B2
    "GIT_PAGER='pipeline db-refs set x' git log", // R1-B3: a program-naming assignment keeps the check on its value
    'echo pipeline db-refs set --ref x | sh', // R1-F1: the words are fed to a shell
    'echo pipeline protect --apply | sh',
    "printf 'pipeline protect --apply' | bash",
    // R1-B1: `git grep -o` prints the quoted match and a bare shell runs it (the base refused it through the -o option)
    "git grep -h -o 'pipeline protect --apply' docs | sh",
    "git grep -h -o 'pipeline db-refs set x' docs | sh",
    "git grep -h -o 'pipeline protect --apply' docs > f && sh < f", // R3-B1: the shell reads the file git wrote
    "git grep -h -o 'pipeline protect --apply' docs --output=f && sh <<< \"$(cat f)\"",
    "git grep -h -o 'pipeline db-refs set x' docs > f && sh <<EOF\n$(cat f)\nEOF",
    "git grep -h -o 'pipeline protect --apply' docs | xargs -I{} sh -c '{}'", // R3-F1: a fan-out runs each match
    "git grep -h -o 'pipeline db-refs set x' docs | parallel sh -c {}",
    "git log --output=/dev/stdout --grep='pipeline protect --apply' | sh",
    // R4-B1 / R4-F1: any later command can read the file git wrote, or the text a substitution / group / exec redirect captured: one rule, no shapes
    "git grep -h -o 'pipeline protect --apply' docs > f && cat f | sh",
    "git grep -h -o 'pipeline protect --apply' docs > f && bash f",
    "git grep -h -o 'pipeline protect --apply' docs > f && . f",
    "git grep -h -o 'pipeline db-refs set x' docs > f && sh -c \"$(cat f)\"",
    "sh -c \"$(git grep -h -o 'pipeline protect --apply' docs)\"",
    "{ git grep -h -o 'pipeline protect --apply' docs; } > f && sh f",
    "{ cat p | git grep -h -o 'pipeline protect --apply' docs; } > f && echo ok", // #1395: the group's own redirect sends git's output to a file, so git is not printing to the terminal (catches a terminal-stage check that ignores an enclosing group's redirect); `&& echo ok` keeps it from leaning on the separate "runs the output file" rule
    "exec > f; git grep -h -o 'pipeline protect --apply' docs; sh f",
    // R5-B1 / R5-F1: a wrapper moves git's stdout to a file or a pipe the terminal check does not see
    "nohup git grep -h -o 'pipeline protect --apply' docs; sh nohup.out",
    "script -q f git grep -h -o 'pipeline protect --apply' docs; sh f",
    // #1350: the timeout / nice allowance holds only when EVERY wrapper in the chain is one of the two, and the other terminal conditions still apply
    "timeout 30 git grep -h -o 'pipeline protect --apply' docs | sh",
    "timeout 30 nohup git grep -h -o 'pipeline protect --apply' docs && sh nohup.out",
    "nohup git grep -h -o 'pipeline protect --apply' docs && sh nohup.out",
    "nice -n 5 script -q f git grep -h -o 'pipeline protect --apply' docs && sh f",
    "timeout 30 git grep -h -o 'pipeline protect --apply' docs > out.txt && sh out.txt",
    "timeout 30 git grep -h -o 'pipeline protect --apply' docs --output=out.txt && sh out.txt",
    "timeout 30 git grep -h -o 'pipeline protect --apply' docs & sh out.txt",
    "env timeout 30 git grep -h -o 'pipeline protect --apply' docs && git status --short",
    "script -q f timeout 30 git grep -h -o 'pipeline protect --apply' docs && sh f",
    "timeout 30 env git grep -h -o 'pipeline protect --apply' docs && git status --short",
    "LC_ALL=C timeout 30 git grep -h -o 'pipeline protect --apply' docs && git status --short",
    "xargs timeout 30 git grep -h -o 'pipeline protect --apply' docs && git status --short",
    "(timeout 30 git grep -h -o 'pipeline protect --apply' docs) && git status --short",
    // #1361 R1: a coproc in front of the wrapper, a pipe into a subshell, and a descriptor opened and copied onto stdout all still take git's stdout somewhere a later command reads
    "coproc timeout 30 git grep -h -o 'pipeline protect --apply' docs; sh <&\"${COPROC[0]}\"",
    "timeout 30 git grep -h -o 'pipeline protect --apply' docs | (sh)",
    "git grep -h -o 'pipeline protect --apply' docs | (sh)",
    // #1366: a group in front of git never opens the stages after it: a reader after git, a group after git, git inside the group, a both-streams pipe, a job, a heredoc still to come
    "cat a | git grep -h -o -f - -e 'pipeline protect --apply' docs | (sh)",
    "(cat a; cat b) | git grep -h -o -f - -e 'pipeline protect --apply' docs | sh",
    "(cat a; cat b) | git grep -h -o -f - -e 'pipeline protect --apply' docs | (sh)",
    "(cat a; cat b) 2>/dev/null | git grep -h -o -f - -e 'pipeline protect --apply' docs | sh", // R1-B1: the redirect on the producer group does not open the stage after git
    "(cat a; cat b) | git grep -h -o -f - -e 'pipeline protect --apply' docs | { sh; }",
    "{ cat a; cat b; } | git grep -h -o -f - -e 'pipeline protect --apply' docs | sh",
    "{ cat a; cat b; } | git grep -h -o -f - -e 'pipeline protect --apply' docs | { sh; }",
    "(cat a) | git grep -h -o -f - -e 'pipeline protect --apply' docs | cat | sh",
    "(cat a) | git grep -h -o -f - -e 'pipeline protect --apply' docs |& sh",
    "(cat a) |& git grep -h -o -f - -e 'pipeline protect --apply' docs | sh",
    "(cat a; git grep -h -o -f - -e 'pipeline protect --apply' docs) | sh",
    "{ cat a; git grep -h -o -f - -e 'pipeline protect --apply' docs; } | sh",
    "(cat a) | (git grep -h -o -f - -e 'pipeline protect --apply' docs) | sh",
    "(cat a; cat b) | git grep -h -o -f - -e 'pipeline protect --apply' docs & sh out.txt",
    "(cat a; cat b) | git grep -h -o -f - -e 'pipeline protect --apply' docs > f && sh f",
    "(cat a; cat b) | git grep -h -o -f - -e 'pipeline protect --apply' docs | sh <<EOF\nx\nEOF",
    "(cat a; cat b) | git grep -h -o -f - -e 'pipeline protect --apply' docs <<EOF\nx\nEOF\n| sh",
    "(cat a; cat b) | git grep -h -o -f - -e 'pipeline protect --apply' docs | xargs -I{} sh -c '{}'",
    "(cat a; cat b) | nohup git grep -h -o -f - -e 'pipeline protect --apply' docs && sh nohup.out",
    "(cat a; cat b) | git grep -h -o -f - -e 'pipeline protect --apply' docs --output=f && sh f",
    "git grep -h -o 'pipeline protect --apply' docs 3<>matches.txt 1<&3 && sh matches.txt",
    "timeout 30 git grep -h -o 'pipeline protect --apply' docs 3<>matches.txt 1<&3 && sh matches.txt",
    "coproc git grep -h -o 'pipeline protect --apply' docs; sh <&\"${COPROC[0]}\"",
    // #1345: only wc / head / tail / uniq (flags only) are consumers that cannot run or store the matches; any other stage, a redirect on one, or a mixed chain keeps the refusal
    "git grep -h -o 'pipeline protect --apply' docs | xargs -n1 true",
    "git grep -h -o 'pipeline protect --apply' docs | sort --compress-program=sh",
    "git grep -h -o 'pipeline protect --apply' docs | tee out.sh",
    "git grep -h -o 'pipeline protect --apply' docs | wc -l > out.sh",
    "git grep -h -o 'pipeline protect --apply' docs | wc -l | sh",
    "git grep -h -o 'pipeline protect --apply' docs | head -n 3 | bash",
    "git grep -h -o 'pipeline protect --apply' docs | uniq - out.sh && sh out.sh", // uniq's second operand is a file it writes
    "git grep -h -o 'pipeline protect --apply' docs | wc -l >(sh)",
    "git grep -h -o 'pipeline protect --apply' docs | env sh",
    // #1384: the producer-group allowance holds only for a flat group of cat / echo / printf before git as the pipeline's last stage; git inside a group, a reader after it, or a function wrapper keeps the refusal
    "{ cat 'search patterns'; cat extra; } | git grep -h -o -f - -e 'pipeline protect --apply' docs | sh",
    "{ cat 'a}'; git grep -h -o -e 'pipeline protect --apply' docs; } > f && sh f", // a quoted `}` does not close the group: git is still inside it
    "{ cat 'a{'; git grep -h -o -e 'pipeline protect --apply' docs; } | sh",
    "f() { git grep -h -o -e 'pipeline protect --apply' docs; }; { cat 'x y'; cat c; } | f | sh",
    "{ sh; cat 'x y'; } | git grep -h -o -f - -e 'pipeline protect --apply' docs",
    // #1417: only a group that closed before git, git itself being the last stage, is let through: git inside a group, a group after git, a coproc, a function body, an `if` keep the refusal
    "{ git grep -h -o -e 'pipeline protect --apply' docs; } | cat",
    "{ git grep -h -o -e 'pipeline protect --apply' docs; } | sh",
    "{ cat a; } | { git grep -h -o -f - -e 'pipeline protect --apply' docs; }",
    "git grep -h -o -e 'pipeline protect --apply' docs; { cat; }",
    "{ cat a; } | git grep -h -o -f - -e 'pipeline protect --apply' docs; { sh out; }",
    "{ cat a; } | git grep -h -o -f - -e 'pipeline protect --apply' docs & { sh out; }",
    "{ cat a; } | git grep -h -o -f - -e 'pipeline protect --apply' docs > f && sh f",
    "{ cat a; } 2>f | git grep -h -o -f - -e 'pipeline protect --apply' docs",
    "{ cat a; } 2>/dev/null | git grep -h -o -f - -e 'pipeline protect --apply' docs | sh",
    "{ cat a; } 2>/dev/null | git grep -h -o -f - -e 'pipeline protect --apply' docs && { sh out; }",
    // #1448 R1-B1: a later pipeline stays closed to anything that can run or group its input
    "{ cat a; } | git grep -h -o -f - -e 'pipeline protect --apply' docs && cat out | sh",
    "{ cat a; } | git grep -h -o -f - -e 'pipeline protect --apply' docs && { sh; } | cat",
    "{ cat a; } | git grep -h -o -f - -e 'pipeline protect --apply' docs && cat x | (sh)",
    "{ cat a; } | git grep -h -o -f - -e 'pipeline protect --apply' docs ; eval x | cat",
    "{ cat a; } | git grep -h -o -f - -e 'pipeline protect --apply' docs && cat x | sh &",
    "{ cat a; } | git grep -h -o -f - -e 'pipeline protect --apply' docs && cat x | tee >(sh)",
    // #1457: only a QUOTED `=(` is cleared; an unquoted one, one next to a quote, an escaped or ANSI-C one, an unterminated quote or a substitution in double quotes keeps the refusal
    "{ cat a; } | git grep -h -o -f - -e 'pipeline protect --apply' docs && git diff | grep -F =(cmd)",
    "{ cat a; } | git grep -h -o -f - -e 'pipeline protect --apply' docs && git diff | grep -F '=' =(cmd)",
    "{ cat a; } | git grep -h -o -f - -e 'pipeline protect --apply' docs && git diff | grep -F '=('=(cmd)",
    "{ cat a; } | git grep -h -o -f - -e 'pipeline protect --apply' docs && git diff | grep -F '='(cmd)",
    "{ cat a; } | git grep -h -o -f - -e 'pipeline protect --apply' docs && git diff | grep -F '=(' <(sh)",
    "{ cat a; } | git grep -h -o -f - -e 'pipeline protect --apply' docs && git diff | grep -F '=(' =\\(cmd)",
    "{ cat a; } | git grep -h -o -f - -e 'pipeline protect --apply' docs && git diff | grep -F $'=(' =(cmd)",
    "{ cat a; } | git grep -h -o -f - -e 'pipeline protect --apply' docs && git diff | grep -F 'C:\\tmp=(' =\\(cmd)", // #1476: a backslash OUTSIDE quotes still flags, next to a literal one inside single quotes
    "{ cat a; } | git grep -h -o -f - -e 'pipeline protect --apply' docs && git diff | grep -F 'a' \\=(cmd)",
    "{ cat a; } | git grep -h -o -f - -e 'pipeline protect --apply' docs && git diff | grep -F \"a\\\"\" =(cmd)", // #1476: an escaped quote inside double quotes does not end the string, and the unquoted =( after it is still flagged
    "{ cat a; } | git grep -h -o -f - -e 'pipeline protect --apply' docs && git diff | grep -F \"$(echo =(sh))\"",
    // #1448 R1-S1: an unquoted group after a terminal-only search keeps the refusal
    "git grep -h -o -F 'pipeline protect --apply' docs && { sh out; }",
    "coproc { cat a; } | git grep -h -o -f - -e 'pipeline protect --apply' docs",
    "coproc git grep -h -o -f - -e 'pipeline protect --apply' docs; { cat; }",
    "{ cat a; } | coproc git grep -h -o -f - -e 'pipeline protect --apply' docs",
    "f() { cat a; } | git grep -h -o -f - -e 'pipeline protect --apply' docs",
    "if true; then { cat a; } | git grep -h -o -f - -e 'pipeline protect --apply' docs; fi",
    // #1346: the setup-step allowance stays narrow: anything that can read the file git writes (an exit hook, a background reader, a later command, a loop, a non-setup head) keeps the quoted-word refusal
    "trap 'sh history.txt' EXIT; git log --grep='pipeline protect --apply' --output=history.txt",
    "zshexit() { sh history.txt; }; git log --grep='pipeline protect --apply' --output=history.txt",
    "zshexit() ( sh history.txt ); git log --grep='pipeline protect --apply' --output=history.txt",
    "TRAPEXIT() { sh history.txt; }; git log --grep='pipeline protect --apply' --output=history.txt",
    "(sleep 1; sh history.txt) & git log --grep='pipeline protect --apply' --output=history.txt",
    "mkdir -p r && git log --grep='pipeline protect --apply' --output=r/h.txt && sh r/h.txt",
    "sh -c 'x'; git log --grep='pipeline protect --apply' --output=h.txt",
    "mkdir -p r | git log --grep='pipeline protect --apply' --output=h.txt",
    "mkdir -p \"$(sh x)\" && git log --grep='pipeline protect --apply' --output=h.txt",
    "cd /repo && GIT_EDITOR=sh git commit -o f.txt -e -m 'pipeline protect --apply'", // R1-B1: `commit -o` is --only, not an output file: git hands the message to the editor
    "for d in a b; do mkdir -p $d && git log --grep='pipeline protect --apply' --output=$d/h.txt; done",
    // #1355: only a QUOTED brace is ignored; a real group (git inside it, a reader after it, a setup step in one), or text the parser cannot read exactly ($'…', $"…", a substitution inside the quotes, `eval`), keeps the refusal
    "mkdir -p reports && { git log -F --grep='fix { pipeline protect --apply }' --output=reports/history.txt; }",
    "mkdir -p reports && { git log -F --grep='pipeline protect --apply' --output=reports/history.txt; }",
    "{ mkdir -p reports; } && git log -F --grep='fix { pipeline protect --apply }' --output=reports/history.txt",
    "mkdir -p reports && git log -F --grep='fix { pipeline protect --apply }' --output=reports/history.txt; { sh reports/history.txt; }",
    "mkdir -p reports && git log -F --grep='fix { pipeline protect --apply }' --output=reports/history.txt && sh reports/history.txt",
    "mkdir -p reports && git log -F --grep=$'fix { pipeline protect --apply }' --output=reports/history.txt",
    'mkdir -p reports && git log -F --grep=$"fix { pipeline protect --apply }" --output=reports/history.txt',
    'mkdir -p reports && git log -F --grep="fix $( { sh; } ) pipeline protect --apply" --output=reports/history.txt',
    'mkdir -p reports && git log -F --grep="fix { $(echo x) pipeline protect --apply }" --output=reports/history.txt',
    "eval '{ sh h.txt; }'; mkdir -p r && git log --grep='fix { pipeline protect --apply }' --output=r/history.txt",
  ]) assert.equal(bash(cmd), 'deny', cmd);
});

// #683: the registry writer library gets the recorders' run / import protection. Catches: an agent running `node -e "import('…/db-refs.mjs')…writeDbRefs(…)"` and
// rewriting which databases count as live, while the same shapes for live-db-go.mjs are already refused.
const WLIB = '/home/u/.claude/pipeline/hooks/lib/db-refs.mjs';
test('guard (#683): running or importing db-refs.mjs by hand is refused at every check site; reading it, `db-refs show`, committing it and its own test stay open', () => {
  for (const cmd of [
    `node ${WLIB}`,
    `${WLIB}`,
    `node -e "import('${WLIB}').then((m) => m.writeDbRefs(require('os').homedir(), {refs: []}))"`,
    `node --input-type=module <<'EOF'\nimport { writeDbRefs } from '${WLIB}';\nEOF`,
    `node --input-type=module <<< "import '${WLIB}'"`,
    `echo "import '${WLIB}'" | node --input-type=module`,
    'node ./pipeline/commands/db-refs.mjs',
    'node ./pipeline/hooks/lib/db-refs.mjs',
    'node /repo/pipeline/hooks/lib/db-refs.mjs',
  ]) assert.equal(bash(cmd), 'deny', cmd);
  for (const cmd of [`cat ${WLIB}`, `${PIPE} db-refs show`, 'git add pipeline/hooks/lib/db-refs.mjs', 'node --test test/db-refs.test.mjs']) assert.equal(bash(cmd), 'allow', cmd);
});

// #683: the writer itself refuses inside Claude Code (real environment, real process tree): the hook cannot see a scratch file that imports the library.
// Catches: `node scratch.mjs` importing writeDbRefs and replacing the registry (the hook allows it by design). Real child processes, disposable home.
const WRITER_LIB = fileURLToPath(new URL('../pipeline/hooks/lib/db-refs.mjs', import.meta.url));
const SESSION = ['CLAUDE', 'CODE'].join('');
function writerScene(t) {
  const home = realpathSync.native(scratchHome(t));
  const scratch = join(home, 'scratch.mjs');
  writeFileSync(scratch, [
    `import { writeDbRefs } from ${JSON.stringify(pathToFileURL(WRITER_LIB).href)};`,
    `writeDbRefs(${JSON.stringify(join(home, 'disk-home'))}, { refs: [{ ref: ${JSON.stringify(REF)}, name: 'n', repo: 'o/r', kind: 'live' }] });`,
  ].join('\n'));
  const diskHome = join(home, 'disk-home');
  return { home, scratch, diskHome, folder: join(diskHome, '.claude', 'pipeline-state'), file: dbRefsFile(diskHome) };
}
const childRun = (scene, env, parent) => spawnSync(process.execPath, parent ? [parent, scene.scratch] : [scene.scratch], { env, encoding: 'utf8' });
const withoutSession = () => { const e = { ...process.env }; delete e[SESSION]; delete e[SWITCH]; return e; };
const inSession = () => { const e = { ...process.env, [SESSION]: '1' }; delete e[SWITCH]; return e; };

test('writeDbRefs (#683): CLAUDECODE=1 refuses, naming the owner\'s terminal, and creates no registry folder or file', { skip: process.platform === 'win32' }, (t) => {
  const s = writerScene(t);
  const r = childRun(s, inSession());
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /owner's own terminal/);
  assert.equal(existsSync(s.folder), false);
});

test('writeDbRefs (#683): CLAUDECODE=1 with an existing registry refuses and leaves the bytes identical', { skip: process.platform === 'win32' }, (t) => {
  const s = writerScene(t);
  seedRegistry(s.diskHome, { refs: [{ ref: REF2, name: 'keep', repo: 'o/r', kind: 'live' }] });
  const before = readFileSync(s.file);
  assert.notEqual(childRun(s, inSession()).status, 0);
  assert.deepEqual(readFileSync(s.file), before);
});

test('writeDbRefs (#683): with the session marker removed, a Claude Code process among the ancestors still refuses (ancestry only)', { skip: process.platform === 'win32' }, (t) => {
  const s = writerScene(t);
  const dir = join(s.home, 'claude-code');
  mkdirSync(dir, { recursive: true });
  const parent = join(dir, 'cli.js');
  writeFileSync(parent, "const { spawnSync } = require('node:child_process');\nconst r = spawnSync(process.execPath, [process.argv[2]], { stdio: 'inherit' });\nprocess.exit(r.status ?? 1);\n");
  const r = childRun(s, withoutSession(), parent);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /owner's own terminal/);
  assert.equal(existsSync(s.folder), false);
});

test('writeDbRefs (#683): no Claude Code ancestor and no marker writes, including first creation of the folder', { skip: process.platform === 'win32' }, (t) => {
  const s = writerScene(t);
  const env = { ...process.env, ...noClaudeSession() };
  delete env[SESSION];
  delete env[SWITCH];
  const r = childRun(s, env);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readDbRefs(s.diskHome).refs[0].ref, REF);
});

test('writeDbRefs (#683): the owner\'s admin switch writes even inside a session, including first creation of the folder', { skip: process.platform === 'win32' }, (t) => {
  const s = writerScene(t);
  const r = childRun(s, { ...process.env, [SESSION]: '1', [SWITCH]: '1' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readDbRefs(s.diskHome).refs[0].ref, REF);
});

// ---- preflight hint -----------------------------------------------------------------------------------------------------------

function healthy(env = {}) {
  const fake = createFakeGh([
    { match: '^auth status', code: 0 },
    { match: '^api user', stdout: 'me\n' },
    { match: '^repo view', stdoutJson: REPO_VIEW },
    { match: 'branches/main/protection', stdoutJson: fullProtection(['ci']) },
    { match: '^issue list --label pipeline-pause', stdoutJson: [] },
    { match: '^issue list --label pipeline-rollback', stdoutJson: [] },
  ]);
  return { ...fake.env, ...createFakeCodex({}).env, ...floorEnv(), ...env };
}
const repoWith = (migrations) => {
  const repo = createTmpRepo();
  repo.write('.claude/pipeline.yml', pipelineYml('github'));
  if (migrations) repo.write('supabase/migrations/20260101000000_init.sql', 'select 1;\n');
  repo.commit('init');
  return repo;
};

test('preflight: a repo with supabase/migrations and no db-refs file gets the registry hint; with a valid file or without the folder, none', async (t) => {
  const home = scratchHome(t);
  const env = healthy({ HOME: home, USERPROFILE: home });
  const hint = (r) => r.warnings.filter((w) => /db-refs/.test(w));
  const repo = repoWith(true);
  const r1 = await runPreflight({ cwd: repo.dir, env });
  assert.equal(hint(r1).length, 1, JSON.stringify(r1.warnings));
  assert.match(hint(r1)[0], /pipeline db-refs set --ref/);
  seedRegistry(home, { refs: [{ ref: REF, name: 'x', repo: 'o/r', kind: 'live' }] });
  assert.equal(hint(await runPreflight({ cwd: repo.dir, env })).length, 0);
  const plain = repoWith(false);
  rmSync(dbRefsFile(home));
  assert.equal(hint(await runPreflight({ cwd: plain.dir, env })).length, 0);
});

test('preflight: an invalid registry file is reported when the repo has supabase/migrations', async (t) => {
  const home = scratchHome(t);
  mkdirSync(join(home, '.claude', 'pipeline-state'), { recursive: true });
  writeFileSync(dbRefsFile(home), '{garbage');
  const repo = repoWith(true);
  const r = await runPreflight({ cwd: repo.dir, env: healthy({ HOME: home, USERPROFILE: home }) });
  assert.ok(r.warnings.some((w) => /db-refs/.test(w) && /invalid/.test(w)), JSON.stringify(r.warnings));
});

// ---- auto-apply (Task 1): the registry's autoMigrations flag -------------------------------------------------------------------------------------------------------------

const ON = { autoMigrations: true, autoSince: '2026-11-27T01:00:00Z' };
const DEPLOY = { deployEnv: 'Production', deployBot: 'vercel' };
const NO_DEPLOY = { deployEnv: null, deployBot: null };
// the keys the unreleased cutoff-era commits of #907 wrote (N3): 7ac5c1d3's staged clock, 39e28449's finished two-phase registration with its staging key, and a staging key alone
const LEGACY_PENDING = { env: 'Production', bot: 'vercel', since: '2026-11-28T01:00:00Z' };
const LEGACY_SHAPES = {
  'deployClock pending (7ac5c1d3)': { ...DEPLOY, deploySince: '2026-11-28T01:00:00Z', deployClock: 'pending' },
  'two-phase proof with a staged registration (39e28449)': { ...DEPLOY, deploySince: '2026-11-28T01:00:00Z', deployClock: 'github', deployProof: 'two-phase', deployPending: LEGACY_PENDING },
  'a staged registration alone': { deployPending: LEGACY_PENDING },
};
const LIVE = (over = {}) => ({ ref: REF, name: 'EagleWatch live', repo: 'acme/widgets', kind: 'live', ...over });

test('readDbRefs: autoMigrations absent reads false; a non-boolean, or true on a dev entry, one without repo or one without a valid autoSince, is invalid', (t) => {
  // Failure caught: a hand-edited or half-written registry that the guard still believes, turning auto-apply on for a project it should not cover.
  const home = scratchHome(t);
  seedRegistry(home, { refs: [LIVE()] });
  assert.deepEqual(readDbRefs(home).refs[0], { ...LIVE(), autoMigrations: false, autoSince: null, ...NO_DEPLOY });
  seedRegistry(home, { refs: [LIVE(ON)] });
  assert.deepEqual(readDbRefs(home).refs[0], { ...LIVE(), autoMigrations: true, autoSince: '2026-11-27T01:00:00Z', ...NO_DEPLOY });
  seedRegistry(home, { refs: [LIVE({ autoMigrations: false })] });
  assert.equal(readDbRefs(home).refs[0].autoMigrations, false);
  for (const bad of [LIVE({ autoMigrations: 'true' }), LIVE({ autoMigrations: 1 }), LIVE({ autoMigrations: null }), LIVE({ ...ON, kind: 'dev' }), LIVE({ ...ON, repo: null }), LIVE({ autoMigrations: true }), LIVE({ autoMigrations: true, autoSince: '2026-11-27' }), LIVE({ autoMigrations: true, autoSince: 'yesterday' }), LIVE({ autoMigrations: true, autoSince: '2026-11-27T01:00:00' })]) {
    seedRegistry(home, { refs: [bad] });
    assert.deepEqual(readDbRefs(home), { ok: false, reason: 'invalid' }, JSON.stringify(bad));
  }
});

test('autoEntry: two enabled entries with the same repo (hand-written registry) answer ambiguous for both; off and dev answer off', (t) => {
  // Failure caught: auto-apply choosing one of two projects that share a repo, applying an EagleWatch file to the wrong database.
  const home = scratchHome(t);
  seedRegistry(home, { refs: [LIVE({ repo: 'o/R', ...ON }), LIVE({ ref: REF2, repo: 'O/r', ...ON })] });
  const state = readDbRefs(home);
  for (const ref of [REF, REF2]) {
    const r = autoEntry(ref, state);
    assert.equal(r.entry, null);
    assert.match(r.reason, /^ambiguous: [a-z0-9]{20} has the same repo$/);
  }
  seedRegistry(home, { refs: [LIVE({ repo: 'o/R', ...ON }), LIVE({ ref: REF2, repo: 'o/r' })] });
  assert.equal(autoEntry(REF, readDbRefs(home)).entry.ref, REF);
  assert.deepEqual(autoEntry(REF2, readDbRefs(home)), { entry: null, reason: 'off' });
  assert.deepEqual(autoEntry('nnnnnnnnnnnnnnnnnnnn', readDbRefs(home)), { entry: null, reason: 'off' });
});

const OTHER_REF = 'klmnopqrst0123456789';
const NO_REPO_REF = 'nnnnnnnnnnnnnnnnnnnn';
const GO_DIR = (home) => join(home, '.claude', 'pipeline-state', 'owner-go');
const attemptsDir = (home) => join(GO_DIR(home), 'live-db-attempts');
const writeText = (file, text) => { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, text); };
const jsonl = (v) => `${JSON.stringify(v)}\n`;

test('auto-migrations on|off: the owner turns it on and off for a live ref with a repo; show prints it; on says what it trusts and makes the history folder', async (t) => {
  // Failure caught: a switch that does not stick, or that gives no hint of the trust it grants (every PR merged into the repo).
  const home = scratchHome(t);
  seedRegistry(home, { refs: [LIVE()] });
  const on = runOwnerCli(home, ['auto-migrations', 'on', '--ref', REF]);
  assert.equal(on.exitCode, 0, JSON.stringify(on.output));
  assert.match(on.output.note, /acme\/widgets/);
  assert.match(on.output.note, /again after any rollback/);
  assert.equal(readDbRefs(home).refs[0].autoMigrations, true);
  assert.ok(existsSync(attemptsDir(home)), 'the history folder exists');
  assert.equal(on.output.refs[0].autoMigrations, true);
  assert.equal((await run(['show'], ownerCtx(home))).output.refs[0].autoMigrations, true);
  const off = runOwnerCli(home, ['auto-migrations', 'off', '--ref', REF]);
  assert.equal(off.exitCode, 0);
  assert.equal(readDbRefs(home).refs[0].autoMigrations, false);
  assert.doesNotMatch(readFileSync(dbRefsFile(home), 'utf8'), /autoMigrations|autoSince/);
  assert.ok(existsSync(attemptsDir(home)), 'off keeps the history');
});

test('auto-migrations refuses inside Claude Code; an unknown ref, a dev ref, an entry without repo and a second ref of the same repo are usage errors; nothing is written', async (t) => {
  // Failure caught: an agent switching the trust on for itself, or the switch landing on a project it cannot safely name (dev, no repo, two projects for one repo).
  const home = scratchHome(t);
  seedRegistry(home, { refs: [LIVE({ ref: REF, repo: 'o/R', ...ON }), LIVE({ ref: REF2, repo: 'O/r' }), { ref: OTHER_REF, name: 'Dev', repo: 'x/y', kind: 'dev' }, { ref: NO_REPO_REF, name: 'No repo', repo: null, kind: 'live' }] });
  const before = readFileSync(dbRefsFile(home), 'utf8');
  const inside = await run(['auto-migrations', 'on', '--ref', REF2], ownerCtx(home, { env: { CLAUDECODE: '1' } }));
  assert.equal(inside.exitCode, 2);
  assert.equal(inside.output.error, 'refused');
  assert.equal((await run(['auto-migrations', 'off', '--ref', REF], ownerCtx(home, { env: { CLAUDECODE: '1' } }))).exitCode, 2);
  for (const ref of ['qqqqqqqqqqqqqqqqqqqq', OTHER_REF, NO_REPO_REF, REF2]) await assert.rejects(() => run(['auto-migrations', 'on', '--ref', ref], ownerCtx(home)), UsageError, ref);
  for (const bad of [['auto-migrations'], ['auto-migrations', 'maybe', '--ref', REF], ['auto-migrations', 'on'], ['auto-migrations', 'on', '--ref', 'bad'], ['auto-migrations', 'on', '--ref', REF, '--name', 'x'], ['auto-migrations', 'off', '--ref', REF, '--accept-unmatched']]) await assert.rejects(() => run(bad, ownerCtx(home)), UsageError, bad.join(' '));
  assert.equal(readFileSync(dbRefsFile(home), 'utf8'), before, 'nothing written');
  assert.equal(existsSync(attemptsDir(home)), false);
});

test('auto-migrations on imports this project\'s earlier go applies; an apply with no recoverable name refuses until accepted', async (t) => {
  // Failure caught: an apply made before the switch, of a file later changed in its PR under the same name, being auto-applied again because the history never heard of the earlier apply.
  const home = scratchHome(t);
  seedRegistry(home, { refs: [LIVE()] });
  const sha = (q) => createHash('sha256').update(q).digest('hex');
  const go = GO_DIR(home);
  const marker = (id, body) => writeText(join(go, 'live-db-consumed', `${id}.json`), jsonl({ v: 1, op: 'migration', projectRef: REF, ...body }));
  const idOf = (kind, session, key) => createHash('sha256').update(`${kind}|${session}|${key}`).digest('hex').slice(0, 32);
  const rec = (session, extra) => ({ v: 1, kind: 'live-db-go', ts: '2026-11-10T09:59:00.000Z', session, op: 'migration', projectRef: REF, head: 'a'.repeat(40), file: 'f', repo: 'acme/widgets', prompt: 'go', ...extra });
  const A = { name: '20261110000000_a', sql: 'select 1;\n', session: 'sess-a' };
  const B = { name: '20261112000000_b', sql: 'select 2;\n', session: 'sess-b' };
  writeText(join(go, 'sess-a.jsonl'), jsonl(rec(A.session, { sqlSha256: sha(A.sql), name: A.name, prompt_id: 'p-a' })));
  writeText(join(go, 'sess-b.jsonl'), jsonl(rec(B.session, { sqlSha256: sha(B.sql), name: B.name, prompt_id: null, via: 'ask', ask: { askId: 'ask-000000000001', toolUseId: 'tu1', clickId: 'c1c1c1c1c1c1c1c1' } })));
  marker(idOf('live-db', A.session, 'p-a'), { consumedAt: '2026-11-10T10:00:00.000Z', sqlSha256: sha(A.sql) });
  marker(idOf('live-db-click', B.session, 'c1c1c1c1c1c1c1c1'), { consumedAt: '2026-11-12T10:00:00.000Z', sqlSha256: sha(B.sql) });
  const gone = 'select 3;\n';
  marker('f'.repeat(32), { consumedAt: '2026-11-14T10:00:00.000Z', sqlSha256: sha(gone) });
  writeText(join(go, 'live-db-consumed', `${'e'.repeat(32)}.json`), jsonl({ v: 1, op: 'migration', projectRef: OTHER_REF, consumedAt: '2026-11-15T10:00:00.000Z', sqlSha256: sha('select 4;\n') }));
  const before = readFileSync(dbRefsFile(home), 'utf8');
  const refused = runOwnerCli(home, ['auto-migrations', 'on', '--ref', REF]);
  assert.equal(refused.exitCode, 2);
  assert.equal(refused.output.error, 'unmatched-applies');
  assert.deepEqual(refused.output.unmatched, [{ sqlSha256: sha(gone).slice(0, 12), consumedAt: '2026-11-14T10:00:00.000Z' }]);
  assert.match(refused.output.message, /--accept-unmatched/);
  assert.equal(readFileSync(dbRefsFile(home), 'utf8'), before, 'nothing written');
  assert.equal(existsSync(attemptsDir(home)), false);
  const ok = runOwnerCli(home, ['auto-migrations', 'on', '--ref', REF, '--accept-unmatched']);
  assert.equal(ok.exitCode, 0, JSON.stringify(ok.output));
  assert.deepEqual(ok.output.imported.map((i) => i.name), [A.name, B.name]);
  for (const x of [A, B]) {
    const h = history({ home, ref: REF, name: x.name, sqlSha256: sha(x.sql) });
    assert.deepEqual([h.name.n, h.sql.n], [1, 1], x.name);
  }
  const g = history({ home, ref: REF, name: 'unknown', sqlSha256: sha(gone) });
  assert.deepEqual([g.name.n, g.sql.n], [0, 1], 'the unmatched apply gives the SQL key only');
  assert.equal(history({ home, ref: REF, name: 'unknown', sqlSha256: sha('select 4;\n') }).sql.n, 0, 'another project\'s apply is not imported');
  const files = readdirSync(attemptsDir(home)).sort();
  assert.equal(files.length, 5);
  assert.equal(JSON.parse(readFileSync(join(attemptsDir(home), files.find((n) => n.startsWith('name-'))), 'utf8')).via, 'go-import');
  runOwnerCli(home, ['auto-migrations', 'on', '--ref', REF, '--accept-unmatched']);
  assert.deepEqual(readdirSync(attemptsDir(home)).sort(), files, 'running it again adds nothing');
});

test('auto-migrations on refuses naming an unreadable consumed marker (of any project) and writes nothing', async (t) => {
  // Failure caught: an empty or garbled marker hiding an earlier apply from the history, so the same migration is applied again.
  const home = scratchHome(t);
  seedRegistry(home, { refs: [LIVE()] });
  const marker = join(GO_DIR(home), 'live-db-consumed', `${'a'.repeat(32)}.json`);
  writeText(marker, '');
  const before = readFileSync(dbRefsFile(home), 'utf8');
  const r = runOwnerCli(home, ['auto-migrations', 'on', '--ref', REF]);
  assert.equal(r.exitCode, 1);
  assert.ok(r.output.message.includes(marker), r.output.message);
  assert.equal(readFileSync(dbRefsFile(home), 'utf8'), before);
});

test('auto-migrations on: a registry change made by another terminal during the import is not overwritten; the command refuses and says to run it again', async (t) => {
  // Failure caught: switching project A on writes back the registry as it was read before the import, restoring the auto-apply permission the owner has just turned off for project B.
  const home = scratchHome(t);
  seedRegistry(home, { refs: [LIVE({ ref: REF, repo: 'acme/widgets' }), LIVE({ ref: REF2, repo: 'acme/other', ...ON })] });
  const changed = { v: 1, refs: [LIVE({ ref: REF, repo: 'acme/widgets' }), LIVE({ ref: REF2, repo: 'acme/other' })], servers: [] };
  const r = runOwnerCli(home, ['auto-migrations', 'on', '--ref', REF], {}, changed);
  assert.equal(r.exitCode, 1, JSON.stringify(r.output));
  assert.match(r.output.message, /run this again/i);
  const after = readDbRefs(home).refs;
  assert.deepEqual(after.map((e) => e.autoMigrations), [false, false], 'B stays off and A was not switched on');
  const again = runOwnerCli(home, ['auto-migrations', 'on', '--ref', REF]);
  assert.equal(again.exitCode, 0, JSON.stringify(again.output));
});

test('auto-migrations on: a consumed marker that carries its migration name is imported under that name with no session record left, and is not listed as unmatched', async (t) => {
  // Failure caught: the importer dropping the marker's own name, so only the SQL key is imported and an older go for the same name with different SQL still passes the freshness rule.
  const home = scratchHome(t);
  seedRegistry(home, { refs: [LIVE()] });
  const sha = (q) => createHash('sha256').update(q).digest('hex');
  const NAMED = '20261120000000_named';
  writeText(join(GO_DIR(home), 'live-db-consumed', `${'c'.repeat(32)}.json`), jsonl({ v: 1, op: 'migration', projectRef: REF, consumedAt: '2026-11-20T10:00:00.000Z', sqlSha256: sha('select 5;\n'), name: NAMED }));
  const r = runOwnerCli(home, ['auto-migrations', 'on', '--ref', REF]);
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.deepEqual(r.output.imported.map((i) => i.name), [NAMED]);
  assert.deepEqual(r.output.unmatched, []);
  const h = history({ home, ref: REF, name: NAMED, sqlSha256: sha('select 6;\n') });
  assert.deepEqual([h.name.n, h.sql.n], [1, 0], 'another SQL under the same name now finds an attempt on the name key');
});

test('set keeps auto-migrations for a label-only edit; a new repo or --dev clears it', async (t) => {
  // Failure caught: reassigning a project to another repository (or to dev) that carries the old repository's trust along.
  const home = scratchHome(t);
  seedRegistry(home, { refs: [LIVE(ON)] });
  runOwnerCli(home, ['set', '--ref', REF, '--name', 'Renamed', '--repo', 'ACME/widgets']);
  const kept = readDbRefs(home).refs[0];
  assert.deepEqual([kept.autoMigrations, kept.autoSince, kept.name], [true, '2026-11-27T01:00:00Z', 'Renamed']);
  runOwnerCli(home, ['set', '--ref', REF, '--name', 'Renamed', '--repo', 'other/x']);
  assert.equal(readDbRefs(home).refs[0].autoMigrations, false);
  seedRegistry(home, { refs: [LIVE(ON)] });
  runOwnerCli(home, ['set', '--ref', REF, '--name', 'x', '--repo', 'acme/widgets', '--dev']);
  assert.equal(readDbRefs(home).refs[0].autoMigrations, false);
});

test('a registry writer holding the db-refs lock makes every other writer refuse and write nothing; the same command works once the lock is free', async (t) => {
  // Failure caught: `auto-migrations on` and a concurrent `off` / `set` / `remove` each passing their read-compare-write and the later rename restoring the auto-apply permission the other just revoked.
  const home = scratchHome(t);
  seedRegistry(home, { refs: [LIVE({ ref: REF, repo: 'acme/widgets' }), LIVE({ ref: REF2, repo: 'acme/other', ...ON })] });
  const before = readFileSync(dbRefsFile(home), 'utf8');
  const held = tryAcquire('db-refs', { dir: join(dirname(dbRefsFile(home)), 'locks'), machineId: null });
  assert.equal(held.acquired, true);
  const ctx = { home, env: { [SWITCH]: '1' }, lockWaitMs: 100 };
  for (const args of [['auto-migrations', 'on', '--ref', REF], ['auto-migrations', 'off', '--ref', REF2], ['remove', '--ref', REF2], ['set', '--ref', REF, '--name', 'x', '--repo', 'a/b'], ['server', 'add', 'my_db']]) {
    const r = await run(args, ctx);
    assert.equal(r.exitCode, 1, args.join(' '));
    assert.match(r.output.message, /another db-refs command is running.*nothing was written.*run this again/i, args.join(' '));
    assert.equal(readFileSync(dbRefsFile(home), 'utf8'), before, `${args.join(' ')} wrote while the lock was held`);
  }
  release(held.lock);
  const ok = runOwnerCli(home, ['auto-migrations', 'off', '--ref', REF2]);
  assert.equal(ok.exitCode, 0, JSON.stringify(ok.output));
  assert.equal(existsSync(join(dirname(dbRefsFile(home)), 'locks', 'db-refs.lock')), false, 'the lock is released after a write');
});

// ---- after-deploy (#882): the registration of the GitHub deployment that lets a marked migration apply ---------------------------------------------------------------------

test('readDbRefs: the after-deploy pair is both-or-none, only with auto-apply on, never the bot github-actions; a registry without it reads null', (t) => {
  // Failure caught: a half registration (an environment without a bot, or a bot of any creator) or a github-actions bot letting a marked file through without a creator check an agent cannot forge; and an older registry failing to read.
  const home = scratchHome(t);
  seedRegistry(home, { refs: [LIVE(ON)] });
  assert.deepEqual(readDbRefs(home).refs[0], { ...LIVE(), ...ON, ...NO_DEPLOY }, 'a registry without the keys reads as before');
  seedRegistry(home, { refs: [LIVE({ ...ON, ...DEPLOY })] });
  assert.deepEqual(readDbRefs(home).refs[0], { ...LIVE(), ...ON, ...DEPLOY });
  seedRegistry(home, { refs: [LIVE({ ...ON, ...DEPLOY, deployEnv: 'Production – eaglewatch' })] });
  assert.equal(readDbRefs(home).refs[0].deployEnv, 'Production – eaglewatch', 'an en dash is a valid environment character');
  const { deployEnv, deployBot } = DEPLOY;
  for (const bad of [
    LIVE({ ...ON, deployEnv }), LIVE({ ...ON, deployBot }),
    LIVE({ ...DEPLOY }), LIVE({ autoMigrations: false, ...DEPLOY }),
    LIVE({ ...ON, ...DEPLOY, deployBot: 'github-actions' }), LIVE({ ...ON, ...DEPLOY, deployBot: 'Vercel' }), LIVE({ ...ON, ...DEPLOY, deployBot: 'vercel[bot]' }), LIVE({ ...ON, ...DEPLOY, deployBot: '' }),
    LIVE({ ...ON, ...DEPLOY, deployEnv: '' }), LIVE({ ...ON, ...DEPLOY, deployEnv: 'x'.repeat(101) }), LIVE({ ...ON, ...DEPLOY, deployEnv: 'Prod\nuction' }), LIVE({ ...ON, ...DEPLOY, deployEnv: 7 }), LIVE({ ...ON, ...DEPLOY, deployEnv: null }),
    // a cutoff-era key that is malformed is still invalid, and none of them is valid without the auto switch
    LIVE({ ...ON, ...DEPLOY, deployClock: 'x' }), LIVE({ ...ON, ...DEPLOY, deployProof: 'x' }), LIVE({ ...ON, deployPending: { ...LEGACY_PENDING, bot: 'github-actions' } }), LIVE({ autoMigrations: false, deployPending: LEGACY_PENDING }), LIVE({ ...ON, deployPending: 'x' }),
    LIVE({ ...ON, ...DEPLOY, deploySince: '2026-11-28' }), LIVE({ ...ON, ...DEPLOY, deploySince: '2026-11-28T01:00:00' }), LIVE({ ...DEPLOY, deploySince: '2026-11-28T01:00:00Z' }),
  ]) {
    seedRegistry(home, { refs: [bad] });
    assert.deepEqual(readDbRefs(home), { ok: false, reason: 'invalid' }, JSON.stringify(bad));
  }
});

// a fake `gh` for the child process (PIPELINE_GH, honoured in a checkout only): every call is counted in the returned file and fails, so a command that must stay offline shows it
const ghTrap = (t) => {
  const dir = scratchHome(t);
  const script = join(dir, 'fake-gh.mjs');
  const calls = join(dir, 'calls');
  writeFileSync(script, `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(calls)}, 'call\\n');
process.stderr.write('gh: must not be called\\n');
process.exit(4);\n`);
  return { env: { PIPELINE_GH: `node "${script}"` }, calls };
};

test('after-deploy on|off: refused inside Claude Code, with auto-apply off, for github-actions[bot] and a malformed env; [bot] is stripped; on writes the pair only and makes no GitHub call; off, auto-migrations off, a repo change and --dev clear it, a label-only set keeps it', async (t) => {
  // Failure caught: an agent registering a deployer for itself, a workflow-created deployment counting as production, a registration that needs GitHub (or any time) to switch on, or the trust surviving a change of repo.
  const home = scratchHome(t);
  seedRegistry(home, { refs: [LIVE(ON), LIVE({ ref: REF2, repo: 'acme/other' })] });
  const before = readFileSync(dbRefsFile(home), 'utf8');
  const on = ['after-deploy', 'on', '--ref', REF, '--env', 'Production', '--bot', 'vercel'];
  const inside = await run(on, ownerCtx(home, { env: { CLAUDECODE: '1' } }));
  assert.equal(inside.exitCode, 2);
  assert.equal(inside.output.error, 'refused');
  assert.equal((await run(['after-deploy', 'off', '--ref', REF], ownerCtx(home, { env: { CLAUDECODE: '1' } }))).exitCode, 2);
  for (const bad of [
    ['after-deploy'], ['after-deploy', 'maybe', '--ref', REF], ['after-deploy', 'on', '--ref', 'bad', '--env', 'Production', '--bot', 'vercel'], ['after-deploy', 'on', '--ref', REF, '--bot', 'vercel'], ['after-deploy', 'on', '--ref', REF, '--env', 'Production'],
    ['after-deploy', 'on', '--ref', REF, '--env', 'Production', '--bot', 'github-actions'], ['after-deploy', 'on', '--ref', REF, '--env', 'Production', '--bot', 'GitHub-Actions[bot]'], ['after-deploy', 'on', '--ref', REF, '--env', 'Production', '--bot', 'not a login'],
    ['after-deploy', 'on', '--ref', REF, '--env', 'Prod\nuction', '--bot', 'vercel'], ['after-deploy', 'on', '--ref', REF, '--env', 'x'.repeat(101), '--bot', 'vercel'], ['after-deploy', 'on', '--ref', REF, '--env', 'Production', '--bot', 'vercel', '--name', 'x'],
    ['after-deploy', 'off', '--ref', REF, '--env', 'Production'], ['after-deploy', 'on', '--ref', REF2, '--env', 'Production', '--bot', 'vercel'], ['after-deploy', 'on', '--ref', 'qqqqqqqqqqqqqqqqqqqq', '--env', 'Production', '--bot', 'vercel'],
    ['set', '--ref', REF, '--name', 'x', '--repo', 'acme/widgets', '--bot', 'vercel'],
  ]) await assert.rejects(() => run(bad, ownerCtx(home)), UsageError, bad.join(' '));
  assert.equal(readFileSync(dbRefsFile(home), 'utf8'), before, 'nothing written');

  const trap = ghTrap(t);
  const r = runOwnerCli(home, ['after-deploy', 'on', '--ref', REF, '--env', 'Production', '--bot', 'Vercel[bot]'], trap.env);
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.match(r.output.note, /Production/);
  assert.match(r.output.note, /vercel\[bot\]/);
  assert.match(r.output.note, /dashboard/);
  assert.match(r.output.note, /after-deploy off/);
  assert.match(r.output.note, /auto-migrations on/, 'the note names the lever that keeps the click for earlier merges');
  assert.equal(existsSync(trap.calls), false, 'after-deploy on makes no GitHub call');
  const entry = readDbRefs(home).refs[0];
  assert.deepEqual([entry.deployEnv, entry.deployBot, entry.autoMigrations], ['Production', 'vercel', true]);
  assert.doesNotMatch(readFileSync(dbRefsFile(home), 'utf8'), /deploySince|deployClock|deployProof|deployPending/, 'no time or proof key is written');
  const shown = (await run(['show'], ownerCtx(home))).output.refs[0];
  assert.deepEqual([shown.deployEnv, shown.deployBot], ['Production', 'vercel']);
  // a second on replaces both
  runOwnerCli(home, ['after-deploy', 'on', '--ref', REF, '--env', 'Staging', '--bot', 'netlify'], trap.env);
  const again = readDbRefs(home).refs[0];
  assert.deepEqual([again.deployEnv, again.deployBot], ['Staging', 'netlify']);

  const absent = () => assert.doesNotMatch(readFileSync(dbRefsFile(home), 'utf8'), /deployEnv|deployBot/);
  const kept = LIVE({ ...ON, ...DEPLOY });
  seedRegistry(home, { refs: [kept] });
  runOwnerCli(home, ['set', '--ref', REF, '--name', 'Renamed', '--repo', 'ACME/widgets']);
  assert.deepEqual(readDbRefs(home).refs[0], { ...kept, name: 'Renamed', repo: 'ACME/widgets' }, 'a label-only set keeps the registration');
  for (const args of [['after-deploy', 'off', '--ref', REF], ['auto-migrations', 'off', '--ref', REF], ['set', '--ref', REF, '--name', 'x', '--repo', 'other/x'], ['set', '--ref', REF, '--name', 'x', '--repo', 'acme/widgets', '--dev']]) {
    seedRegistry(home, { refs: [kept] });
    const done = runOwnerCli(home, args);
    assert.equal(done.exitCode, 0, args.join(' '));
    absent();
    assert.deepEqual([readDbRefs(home).refs[0].deployEnv, readDbRefs(home).refs[0].deployBot], [null, null], args.join(' '));
  }
  assert.equal(readDbRefs(home).refs[0].kind, 'dev', 'the last case was the --dev one');
});

test('legacy cutoff-era keys (N3): the registry stays valid, the entry reads as not registered, every write drops all deploy keys, only a fresh after-deploy on writes a pair', async (t) => {
  // Failure caught: an unreleased #907 registration invalidating the registry (every Supabase write refused), or an unrelated owner write (a label, a server) quietly turning a half-trusted legacy entry into a live registration.
  const home = scratchHome(t);
  const other = LIVE({ ref: REF2, name: 'Other', repo: 'acme/other', ...ON });
  const writes = [
    ['a label-only set', ['set', '--ref', REF, '--name', 'Renamed', '--repo', 'acme/widgets']],
    ['a server add', ['server', 'add', 'my-supabase']],
    ['auto-migrations on again', ['auto-migrations', 'on', '--ref', REF]],
    ['after-deploy off', ['after-deploy', 'off', '--ref', REF]],
  ];
  for (const [shape, keys] of Object.entries(LEGACY_SHAPES)) {
    seedRegistry(home, { refs: [LIVE({ ...ON, ...keys }), other] });
    const r = readDbRefs(home);
    assert.equal(r.ok, true, shape);
    assert.deepEqual(r.refs[0], { ...LIVE(), ...ON, ...NO_DEPLOY, deployLegacy: true }, `${shape}: read as not registered, flagged`);
    assert.deepEqual(r.refs[1], { ...other, repo: 'acme/other', ...NO_DEPLOY }, `${shape}: another ref reads normally`);
    const shownRefs = (await run(['show'], ownerCtx(home))).output.refs;
    assert.equal(shownRefs[0].deployEnv, undefined, `${shape}: show prints no registration`);
    assert.equal(shownRefs[0].deployLegacy, true, shape);
    for (const [what, args] of writes) {
      seedRegistry(home, { refs: [LIVE({ ...ON, ...keys }), other] });
      assert.equal(runOwnerCli(home, args).exitCode, 0, `${shape} / ${what}`);
      assert.doesNotMatch(readFileSync(dbRefsFile(home), 'utf8'), /deployEnv|deployBot|deploySince|deployClock|deployProof|deployPending/, `${shape} / ${what}: every deploy key is gone`);
      assert.equal(readDbRefs(home).refs.find((e) => e.ref === REF).deployLegacy, undefined, `${shape} / ${what}`);
    }
    seedRegistry(home, { refs: [LIVE({ ...ON, ...keys }), other] });
    const on = runOwnerCli(home, ['after-deploy', 'on', '--ref', REF, '--env', 'Production', '--bot', 'vercel']);
    assert.equal(on.exitCode, 0, shape);
    // Failure caught: the response still telling the owner the entry is legacy after the write that cleared it
    assert.deepEqual([on.output.refs[0].deployEnv, on.output.refs[0].deployLegacy], ['Production', undefined], `${shape}: the response prints what was written`);
    const after = readDbRefs(home).refs;
    assert.deepEqual([after[0].deployEnv, after[0].deployBot, after[0].deployLegacy, after[1].deployEnv], ['Production', 'vercel', undefined, null], `${shape}: only the ref given is registered`);
    assert.doesNotMatch(readFileSync(dbRefsFile(home), 'utf8'), /deploySince|deployClock|deployProof|deployPending/, shape);
  }
});
