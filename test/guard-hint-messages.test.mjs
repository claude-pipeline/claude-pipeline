// #190 cases 3 and 6 (T1.3): wording only. Both lines were denied before and are denied now; only the reason says what to do instead.
//   case 3: a command that is not read-only and whose ONLY protected reference is a transcript path argument: "copy it first, pass the copy".
//   case 6: an inline program that names the owner-go recorder (any copy): "edit the source with the Edit tool".
// Home is /home/u and the filesystem is faked. Protected paths are built from parts so this file does not spell them either.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { evaluateBashForFiles } from '../pipeline/hooks/lib/files-policy.mjs';
import { evaluateGitCommand } from '../pipeline/hooks/lib/git-policy.mjs';
import { ADVICE, reasonCode, withAdvice } from '../pipeline/hooks/lib/deny-log.mjs';

const CFG = ['~', '.claude'].join('/');
const TR = `${CFG}/projects/-home-u-proj/0b0e0a3c-0000-4000-8000-000000000001.jsonl`;
const S = `${CFG}/settings.json`;
const files = { '/home/u/proj/scratch.mjs': "console.log('x');\n" };
const BASE = { home: '/home/u', env: {}, platform: 'linux', realpath: (p) => p, existsSync: (p) => p in files, readText: (p) => (typeof files[p] === 'string' ? files[p] : null), cwd: '/home/u/proj' };
const run = (command) => evaluateBashForFiles(command, BASE);

test('T1.3 case 3: a program given only a transcript path says to copy it first and pass the copy', () => {
  const r = run(`node scratch.mjs ${TR}`);
  assert.equal(r.decision, 'deny');
  assert.match(r.reason, /node refers to a protected pipeline file .* is not a read-only command/);
  assert.match(r.reason, /copy it first/);
  assert.ok(r.reason.includes('cp <transcript> "$TMPDIR/x.jsonl"'), r.reason);
  assert.match(r.reason, /reading a copy is allowed/);
  assert.match(r.reason, /pass the copy/);
});

test('T1.3 case 3: the same program given a copy is allowed (the advice works)', () => {
  assert.equal(run('node scratch.mjs "$TMPDIR/x.jsonl"').decision, 'allow');
  assert.equal(run('node scratch.mjs /tmp/x.jsonl').decision, 'allow');
});

test('T1.3 case 3: a command that also names another protected file gets no copy advice', () => {
  const r = run(`node scratch.mjs ${TR} ${S}`);
  assert.equal(r.decision, 'deny');
  assert.doesNotMatch(r.reason, /copy it first/);
});

test('T1.3 case 3: a protected file that is no transcript gets no copy advice', () => {
  const r = run(`node scratch.mjs ${S}`);
  assert.equal(r.decision, 'deny');
  assert.doesNotMatch(r.reason, /copy it first/);
});

test('T1.3 case 6: the owner-go recorder rule says to edit the source with the Edit tool', () => {
  const r = run(`node -e "require('fs').writeFileSync('pipeline/hooks/lib/owner-go.mjs', 'x')"`);
  assert.equal(r.decision, 'deny');
  assert.match(r.reason, /owner-go recorder records the owner's chat "merge"/);
  assert.match(r.reason, /edit the source with the Edit tool/);
});

// #874: wording only. A session whose working folder is itself inside the protected pipeline folder had every Bash line refused with a reason that did not name the cause.
const INSIDE = ['/home/u', '.claude', 'pipeline', 'lib'].join('/');
const runIn = (command, cwd) => evaluateBashForFiles(command, { ...BASE, cwd });

test('#874: a refusal from a working folder inside the protected pipeline folder names that folder and the bare-cd fix (the reason alone left the owner guessing)', () => {
  for (const command of ['npm --version', 'pwd']) {
    const r = runIn(command, INSIDE);
    assert.equal(r.decision, 'deny', command);
    assert.match(r.reason, /is not a read-only command/, r.reason); // the existing reason stays
    assert.ok(r.reason.includes(`working folder (${INSIDE})`), r.reason);
    assert.match(r.reason, /inside the protected pipeline folder/);
    assert.ok(r.reason.includes('only `cd <your worktree>`'), r.reason);
  }
});

// #943. Failure caught: the hint tested only the protected folder itself, so a session started in the config folder (or the codex folder) was refused on `pwd` / `npm --version` with no word about the cause.
const ABOVE = [['/home/u', '.claude'].join('/'), ['/home/u', '.claude', 'skills'].join('/'), ['/home/u', '.codex'].join('/')];
// A project's transcript folder is none of those (hitTranscriptBelow, not hitAncestor): dropping that branch from withCwdHint would leave the three above green.
const TRANSCRIPT_PROJECT = ['/home/u', '.claude', 'projects', '-home-u-proj'].join('/');
test('#943: a refusal from a working folder in or directly above a protected folder gets the working-folder hint and the bare-cd fix', () => {
  for (const cwd of [...ABOVE, TRANSCRIPT_PROJECT]) {
    for (const command of ['npm --version', 'pwd']) {
      const r = runIn(command, cwd);
      assert.equal(r.decision, 'deny', `${cwd}: ${command}`);
      assert.match(r.reason, /is not a read-only command/, r.reason);
      assert.ok(r.reason.includes(`working folder (${cwd})`), r.reason);
      assert.match(r.reason, /in or directly above the protected pipeline folder/, r.reason);
      assert.ok(r.reason.includes('only `cd <your worktree>`'), r.reason);
    }
  }
});

test('#874: a refusal from a normal worktree gets no working-folder hint (it would send the owner after a cause that is not there)', () => {
  const r = runIn(`node scratch.mjs ${TR}`, '/home/u/proj');
  assert.equal(r.decision, 'deny');
  assert.match(r.reason, /node refers to a protected pipeline file .* is not a read-only command/);
  assert.doesNotMatch(r.reason, /working folder/);
});

test('#874: a call that is only a cd to the worktree stays allowed from the protected folder (the hint would otherwise name a fix that is refused)', () => {
  assert.equal(runIn('cd /home/u/proj', INSIDE).decision, 'allow');
});

// Failure caught: a refusal that ends with no next step (each retry re-reads the session), or with advice the guard itself refuses, or a second piece of advice under a text that already gives one.
// The git guard asks for a script by its natively resolved path (drive letter and backslashes on Windows), not by the key in `files`.
const gitFile = (p) => Object.keys(files).find((k) => resolve(k) === p);
const gitRun = (command, o = {}) => evaluateGitCommand(command, { cwd: '/home/u/proj', home: '/home/u', env: {}, currentBranch: () => 'agent/x', pushDestination: () => null, issueLabels: () => [], readText: (p) => files[gitFile(p)] ?? null, readHead: () => null, pathExists: (p) => gitFile(p) !== undefined, readDir: () => null, ...o });
const boom = () => { throw new Error('boom'); };
test('every reason code with an added line: a sample refusal ends with it, and both guards allow the command the line shows', () => {
  files['/home/u/proj/mirror.sh'] = 'git push --mirror';
  files['/home/u/proj/big.sh'] = null;
  const samples = {
    protected: run(`node scratch.mjs ${CFG}/pipeline/lib/cli.mjs`),
    hooks: run(`jq . ${S} > /tmp/x && mv /tmp/x ${S}`),
    'plugin-cache': run(`echo x > ${CFG}/pipeline/lib/plugin.mjs`),
    'script-blocked': gitRun('bash mirror.sh'),
    unread: gitRun('bash big.sh'),
    main: gitRun('git push --mirror'),
    internal: evaluateBashForFiles('bash mirror.sh', { ...BASE, readText: boom }),
    other: gitRun('gh issue close 5', { issueLabels: boom }),
  };
  assert.deepEqual(Object.keys(samples).sort(), Object.keys(ADVICE).sort());
  for (const [code, r] of Object.entries(samples)) {
    assert.equal(r.decision, 'deny', code);
    assert.equal(reasonCode(r.reason), code, r.reason);
    assert.ok(withAdvice(r.reason).endsWith(` ${ADVICE[code]}`), `${code}: ${withAdvice(r.reason)}`);
    assert.ok(ADVICE[code].length <= 200, `${code}: ${ADVICE[code].length}`);
    const example = /`([^`]+)`/.exec(ADVICE[code])[1];
    for (const shell of ['bash', 'powershell']) {
      if (shell === 'powershell' && !/^cat /.test(example)) continue;
      const f = evaluateBashForFiles(example, { ...BASE, shell });
      assert.equal(f.decision, 'allow', `${code} (${shell}): ${example} -> ${f.reason}`);
      const g = gitRun(example, { shell });
      assert.equal(g.decision, 'allow', `${code} (${shell}): ${example} -> ${g.reason}`);
    }
  }
  // the noun in "protected pipeline file or switch" and a verb inside a quoted name are not advice: these end with a line like the rest
  files['/home/u/proj/fed.txt'] = `echo ${S}\n`;
  files['/home/u/proj/package.json'] = JSON.stringify({ scripts: { 'a; write': `echo x > ${S}` } });
  for (const command of ['sed s/a/b/ fed.txt > t.sh; bash t.sh', 'npm run "a; write"', `sed -i s/a/b/ ${CFG}/pipeline/lib/cli.mjs`]) {
    const r = run(command);
    assert.equal(r.decision, 'deny', command);
    assert.ok(withAdvice(r.reason).endsWith(` ${ADVICE.protected}`), `${command}: ${withAdvice(r.reason)}`);
  }
  // review state is under the same code, but the pipeline's commands change it: the line must not hand that to the owner
  assert.match(withAdvice(run('sed -i s/a/b/ .review/state.json').reason), /pipeline commands change review state, the owner changes the rest\.$/);
  // a text that says what to do (also partly in backticks), or who does it, keeps it as its one piece of advice
  for (const command of ['git push --force origin agent/x', 'git push origin main', 'gh pr edit 5 --add-label human-approved', 'gh pr merge 5 --admin', 'git push --no-verify origin agent/x']) {
    const r = gitRun(command);
    assert.equal(withAdvice(r.reason), r.reason, command);
  }
});

// Failure caught: a refusal that repeats a long piece of the command took 11 to 18 s to get its line, before the deny was out; a hook that passes its 15 s limit lets the command run.
test('a refusal text with 190,000 characters of the command in it gets its line at once, and keeps the text whole', () => {
  const text = `the script ${'input '.repeat(32_000)} is too large to verify (over 1 MB), so what it runs cannot be known`;
  const from = performance.now();
  const told = withAdvice(text);
  assert.equal(reasonCode(text), 'unread');
  const ms = performance.now() - from;
  assert.equal(told, `${text}. ${ADVICE.unread}`);
  assert.ok(ms < 1000, `${Math.round(ms)} ms`);
});
