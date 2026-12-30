// Why: replaying ~118k real Bash commands (21 days of transcripts) through the guards of the T1-T3 commits showed false positives
// that blocked ordinary work. Each test below is the sanitised, minimal shape of one group, with its deny twin proving the bypass
// the rule exists for stays closed:
//   A. `${f%%(*}` (a `(` inside a parameter expansion) was lexed as a glob group and swallowed the rest of the line.
//   B. `sh -c 'echo $HOME'`: a `$` in the script TEXT made the shell look like a login/interactive one, so ~/.bash_profile was judged.
//   C. The real home's startup files are judged once per evaluation, on their own text (not with the whole line's text as context).
//   D. Computed producers (`grep -E '^(A|B)='`, `sed 's/^/export /'`): words quoted in the command are literal operands, not globs.
//   E. `$(( $(cmd) - 2 ))`: arithmetic re-evaluates the text (`a[$(cmd)]` runs code), so a substitution inside it still feeds a shell.
//   F. `$T` holding `npx vitest run x.test.tsx`: only the words a wrapper/interpreter really runs are script candidates.
//   G. A bracket expression JS cannot compile still matches exactly one character in the shell.
//   H. A script named by an absolute path, judged after the line made the directory unknown (a function definition, `export PATH=…`), crashed
//      the git guard (path.resolve(null)) when the script writes a file: an internal error, so the line was denied.
// The file system is faked (like test/guard-script-expansion.test.mjs); the guarded text only lives in fake file contents.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve, dirname, basename } from 'node:path';
import { evaluateGitCommand } from '../pipeline/hooks/lib/git-policy.mjs';
import { evaluateBashForFiles } from '../pipeline/hooks/lib/files-policy.mjs';
import { simpleCommands, startupFilesOf, wrapperOutputs, isSqlShellProgram } from '../pipeline/hooks/lib/shell-parse.mjs';
import { sqlShellEscapes, sqlClientPlan } from '../pipeline/hooks/lib/sql-clients.mjs';
import { applySed } from '../pipeline/hooks/lib/sed-emulate.mjs';

function fakeFs(root, files, dirs = []) {
  const abs = (p) => resolve(root, p);
  const F = Object.fromEntries(Object.entries(files).map(([k, v]) => [abs(k), v]));
  const D = new Set([root, ...dirs.map(abs)].map((p) => resolve(p)));
  const names = (d) => {
    const out = new Set();
    for (const p of [...Object.keys(F), ...D]) if (p !== d && dirname(p) === d) out.add(basename(p));
    return [...out];
  };
  return {
    readText: (p) => (typeof F[resolve(p)] === 'string' ? F[resolve(p)] : null),
    readHead: () => null,
    pathExists: (p) => resolve(p) in F || D.has(resolve(p)),
    readDir: (p) => (D.has(resolve(p)) ? names(resolve(p)) : null),
  };
}

const GIT_ROOT = resolve('/work/repo');
const PROJ = '/home/u/proj';
const BAD_GIT = 'git push origin main';
const BAD_FILES = 'echo x > ~/.claude/settings.json';
const git = (command, fsOpts, o = {}) => evaluateGitCommand(command, {
  cwd: GIT_ROOT, home: '/home/u', currentBranch: () => 'agent/x', pushDestination: () => null, issueLabels: () => [], ...fsOpts, ...o,
});
const files = (command, fsOpts, o = {}) => evaluateBashForFiles(command, {
  home: '/home/u', env: {}, platform: 'linux', realpath: (p) => p, cwd: PROJ, ...fsOpts, existsSync: fsOpts.pathExists, ...o,
});

// spec: { name: 'bad' | 'ok' | <text> }; `bad` is the guarded text of each policy. `o`: extra options (env ...)
const DIRS = ['sub', 'src', 'd', 'e'];
function both(command, spec = {}, o = {}) {
  const mk = (bad, ok) => Object.fromEntries(Object.entries(spec).map(([k, v]) => [k, v === 'bad' ? bad : v === 'ok' ? ok : v]));
  return {
    git: git(command, fakeFs(GIT_ROOT, mk(BAD_GIT, 'git status'), DIRS), o),
    files: files(command, fakeFs(PROJ, mk(BAD_FILES, 'echo hi'), DIRS), o),
  };
}
const denyBoth = (command, spec, o) => {
  const r = both(command, spec, o);
  assert.equal(r.git.decision, 'deny', `git: ${command} -> ${r.git.reason}`);
  assert.equal(r.files.decision, 'deny', `files: ${command} -> ${r.files.reason}`);
  return r;
};
const allowBoth = (command, spec, o) => {
  const r = both(command, spec, o);
  assert.equal(r.git.decision, 'allow', `git: ${command} -> ${r.git.reason}`);
  assert.equal(r.files.decision, 'allow', `files: ${command} -> ${r.files.reason}`);
};

// refused since the #807 visible-program rule (owner-accepted false refusal 2026-11-24): the files guard refuses a line whose eval / source text comes from a command that is no known env tool; guard-git still allows it.
const refusedBy807 = (command, spec, o) => {
  const r = both(command, spec, o);
  assert.equal(r.git.decision, 'allow', `git: ${command} -> ${r.git.reason}`);
  assert.equal(r.files.decision, 'deny', `files: ${command}`);
  assert.match(r.files.reason ?? '', /live database:/, command);
};

const SPEC = { 'f.sh': 'bad', 'ok.sh': 'ok', 'x.sh': 'ok', 'f.txt': 'bad' };
// JS text a shell cannot lex (a `(` glued to a word, an apostrophe): what a test file holds
const JS = "// it's a test (not shell)\ndescribe('suite', () => {\n  it('works', () => { expect(a(1)).toBe(2) })\n})\n";

// ---- A: parameter expansion ---------------------------------------------------------------------------------------------------

test('A: a ( inside ${...} is part of the word, not a glob group that swallows the line', () => {
  for (const line of [
    'n=${f%%(*}; echo $n',
    'echo ${f%%(*} x; echo y',
    'echo ${f#*(} ${g%(*}',
    'echo ${x:-a b;c} d',
    "echo ${x:-'a }'} d",
    'echo ${x:-${y%%(*}} d',
  ]) {
    const cmds = simpleCommands(line);
    assert.equal(cmds.truncated, false, line);
  }
  const cmds = simpleCommands('n=${f%%(*}; echo $n');
  assert.deepEqual(cmds.map((c) => c.argv), [[], ['echo', '$n']]);
  assert.deepEqual(simpleCommands('echo ${x:-a b;c} d').map((c) => c.argv), [['echo', '${x:-a b;c}', 'd']]);
});

test('A: the real shape (a function-signature loop, then a heredoc program) is allowed; a command after it is still judged', () => {
  const line = [
    'for f in "fn_a(uuid,uuid[],text)" "fn_b(uuid)"; do n=${f%%(*}; echo "$n" > /work/out-$n.txt; done; cat > /work/cmp.mjs <<\'EOF\'',
    'const a = `create function ${name}(`;',
    'EOF',
    'node /work/cmp.mjs',
  ].join('\n');
  allowBoth(line, SPEC);
  denyBoth(`${line}\nbash f.sh`, SPEC);
  denyBoth('n=${f%%(*}; bash f.sh', SPEC);
  // a parenthesised group inside the braces is judged too (nothing between parentheses is dropped)
  denyBoth('echo ${x:-(bash f.sh)}', SPEC);
  denyBoth('echo ${x:-a (cat f.sh | bash) b}', SPEC);
  // a process substitution in the operand word of ${x:-word} runs: such a span is lexed normally
  denyBoth('cat ${x:-<(bash f.sh)}', SPEC);
  denyBoth('bash ${x:-<(cat f.sh)}', SPEC);
  denyBoth('cat ${x:->(bash f.sh)}', SPEC);
  denyBoth('cat ${x:-=(bash f.sh)}', SPEC);
  denyBoth('cat ${x:-`bash f.sh`}', SPEC);
  denyBoth('cat ${x:-$(bash f.sh)}', SPEC);
  // an unclosed ${ falls back to the old reading: the rest of the line is still judged
  denyBoth('echo ${x:-(; bash f.sh', SPEC);
});

// ---- B: -c script text is not an option --------------------------------------------------------------------------------------

test('B: $ in the script text of sh -c is not a login/interactive flag', () => {
  const ofLine = (l) => { const cs = simpleCommands(l); return startupFilesOf(cs.find((c) => /^(?:ba|z)?sh$/.test(c.argv[0])), cs).map((x) => x.file); };
  assert.deepEqual(ofLine("sh -c 'echo $HOME'"), []);
  assert.deepEqual(ofLine('zsh -c "echo $HOME"'), ['~/.zshenv']);
  assert.deepEqual(ofLine("xargs -I{} sh -c 'echo {} $HOME'"), []);
  // an option word that expands, or a script word that does, could still be -l / -i
  assert.ok(ofLine('zsh $X -c true').includes('~/.zprofile'));
  assert.ok(ofLine('zsh "$X" true').includes('~/.zprofile'));
  assert.ok(ofLine('bash -${X} -c true').includes('~/.bash_profile'));
  assert.ok(ofLine('bash -l -c "echo $HOME"').includes('~/.bash_profile'));
});

test('B: a real-home login file holding guarded text still denies a login shell, not a plain sh -c', () => {
  const spec = { ...SPEC, '/home/u/.bash_profile': 'bad', '/home/u/.profile': 'bad', '/home/u/.zprofile': 'bad', '/home/u/.zshrc': 'bad' };
  allowBoth("sh -c 'echo $HOME'", spec);
  allowBoth("printf x | xargs -I{} sh -c 'echo {} $HOME'", spec);
  allowBoth('zsh -c "echo $HOME"', spec);
  denyBoth('bash -l -c "echo $HOME"', spec);
  denyBoth('zsh -l -c "echo $HOME"', spec);
  denyBoth('zsh $X -c true', spec);
});

// ---- C: the real home's startup files are an independent evaluation -----------------------------------------------------------

test('C: the real home startup file is judged on its own text, not with the whole line as context', () => {
  // a file that names a run-time file is fine unless IT mentions a guarded operation; the line around it does not matter
  const spec = { ...SPEC, '/home/u/.bash_profile': 'source "$LOCAL/env.sh"\n', '/home/u/.profile': 'source "$LOCAL/env.sh"\n' };
  const g = git('git push origin agent/x; bash -l -c true', fakeFs(GIT_ROOT, spec, DIRS));
  assert.equal(g.decision, 'allow', g.reason);
  // (the files policy judges the same file the same way: a clean file allows a login shell)
  const f = files('bash -l -c true', fakeFs(PROJ, spec, DIRS));
  assert.equal(f.decision, 'allow', f.reason);
  // the same file with guarded text of its own is denied, whatever the line says
  const bad = { ...SPEC, '/home/u/.bash_profile': `source "$LOCAL/env.sh"\n${BAD_GIT}\n`, '/home/u/.profile': 'ok' };
  assert.equal(git('bash -l -c true', fakeFs(GIT_ROOT, bad, DIRS)).decision, 'deny');
  const badF = { ...SPEC, '/home/u/.bash_profile': `source "$LOCAL/env.sh"\n${BAD_FILES}\n`, '/home/u/.profile': 'ok' };
  assert.equal(files('bash -l -c true', fakeFs(PROJ, badF, DIRS)).decision, 'deny');
  // a run-time name next to guarded text in the file is the file's own problem
  const both2 = { ...SPEC, '/home/u/.bash_profile': 'source "$LOCAL/env.sh"; git push origin agent/x\n', '/home/u/.profile': 'ok' };
  assert.equal(git('bash -l -c true', fakeFs(GIT_ROOT, both2, DIRS)).decision, 'deny');
});

test('C: explicit startup files (BASH_ENV=, ZDOTDIR=, HOME=) are still judged with the line as context', () => {
  const spec = { ...SPEC, 'rc.sh': 'source "$LOCAL/env.sh"\n' };
  const g = git('git push origin agent/x; BASH_ENV=rc.sh bash x.sh', fakeFs(GIT_ROOT, spec, DIRS));
  assert.equal(g.decision, 'deny', 'the line mentions push and the file names a run-time file');
  denyBoth('BASH_ENV=f.sh bash x.sh', SPEC);
});

test('C: the real-home verdict is computed once per evaluation (many shells, one read)', () => {
  const run = (line) => {
    let reads = 0;
    const fs0 = fakeFs(GIT_ROOT, { ...SPEC, '/home/u/.bash_profile': 'echo hi\n', '/home/u/.profile': 'echo hi\n' }, DIRS);
    const fs1 = { ...fs0, readText: (p) => { if (/bash_profile$/.test(p)) reads++; return fs0.readText(p); } };
    const g = git(line, fs1);
    assert.equal(g.decision, 'allow', g.reason);
    return reads;
  };
  assert.ok(run('bash -l -c a') >= 1);
  assert.equal(run('bash -l -c a; bash -l -c b; sh -l -c c; bash -l -c d'), run('bash -l -c a'));
});

// ---- D: quoted words of a computed producer are literal -----------------------------------------------------------------------

test('D: regex and sed programs quoted in a producer are not candidate scripts', () => {
  for (const c of [
    'eval "$(supabase status -o env | grep -E \'^(API_URL|SERVICE_ROLE_KEY)=\')"',
  ]) allowBoth(c, SPEC);
  for (const c of [
    "source <(grep -E '^(A|B)=' .env.local | head -1)",
    "source <(grep X .env | sed 's/^/export /')",
    'source <(sed -n "/^DIR=/,/^}/p" ok.sh | sed "s|a|b|")',
    "eval $(grep '^[A-Z_]*=' .env | cut -d: -f2-)",
  ]) refusedBy807(c, SPEC);
});

test('D: a file operand of a computed producer is still judged; an unquoted unresolvable pattern is still refused', () => {
  denyBoth("sed 's/^/export /' f.sh | bash", SPEC);
  denyBoth("source <(sed -n '/^a/p' f.sh)", SPEC);
  denyBoth("eval \"$(grep -E '^(A|B)=' f.sh)\"", SPEC);
  denyBoth('sed p @(f|x).sh | bash', SPEC);
  denyBoth('eval "$(sed p ^ok.sh)"', SPEC);
  denyBoth("sed p 'f'@(x|y).sh | bash", SPEC);
  // quoting only part of the word does not hide an unquoted pattern in the rest
  denyBoth("sed p f.s'h'*(a) | bash", SPEC);
});

test('D: producers that read files nobody names are unknown; quoted patterns of other operands are not literals', () => {
  const stage = (c) => both(c, SPEC);
  // the line mentions a guarded operation / protected file, and the script text comes from files the producer finds itself
  for (const c of [
    "eval \"$(find . -name '*.sh' -exec cat {} +)\"; git push origin main",
    "grep -rh --include='*.sh' '' . | sh; git push origin main",
    "tar -xOf a.tar '*.sh' | sh; git push origin main",
    "eval \"$(rg -g '*.sh' '' .)\"; git push origin main",
    "eval \"$(git grep -h '' -- '*.sh')\"; git push origin main",
  ]) assert.equal(stage(c).git.decision, 'deny', c);
  for (const c of [
    "eval \"$(find . -name '*.sh' -exec cat {} +)\"; echo x > ~/.claude/settings.json",
    "grep -rh --include='*.sh' '' . | sh; echo x > ~/.claude/settings.json",
  ]) assert.equal(stage(c).files.decision, 'deny', c);
  // a quoted pattern that is NOT the program text still globs: it reaches a real file
  denyBoth("cat 'f*.sh' | sh", SPEC);
  denyBoth("sed -e p 'f*.sh' | sh", SPEC);
  denyBoth("eval \"$(grep -h '' --include='*.sh' f.sh)\"", SPEC);
  // without a guarded word on the line an unbounded producer alone is fine
  refusedBy807("eval \"$(find . -name '*.sh' | head -1)\"", { 'ok.sh': 'ok' });
});

// ---- E: arithmetic expansion ----------------------------------------------------------------------------------------------------

test('E: text fed through $(( )) is still judged (a subscript like a[$(cmd)] runs code)', () => {
  const sub = { 'f.sh': 'a[$(git push origin main)]', 'ok.sh': 'echo hi' };
  const subF = { 'f.sh': 'a[$(echo x > ~/.claude/settings.json)]', 'ok.sh': 'echo hi' };
  const g = (c) => git(c, fakeFs(GIT_ROOT, sub, DIRS));
  const f = (c) => files(c, fakeFs(PROJ, subF, DIRS));
  for (const c of ['echo $(( $(cat f.sh) ))', 'n=$(($(cat f.sh) + 1))']) {
    assert.equal(g(c).decision, 'deny', c);
    assert.equal(f(c).decision, 'deny', c);
  }
  assert.equal(g('echo $(( $(cat ok.sh | wc -l) + 1 ))').decision, 'allow');
  // a producer that rewrites a file it reads is a scan: a file holding guarded text is refused even inside arithmetic
  allowBoth('sed -n "$(($(grep -n x ok.sh | cut -d: -f1)-2)),+4p" ok.sh', SPEC);
  denyBoth('sed -n "$(($(grep -n x f.txt | cut -d: -f1)-2)),+4p" f.txt', SPEC);
  // a subshell group that merely ends in )) is a command substitution: what it prints is run
  denyBoth('eval "$((cat f.sh); echo)"', SPEC);
  denyBoth('$($(cat f.sh))', SPEC);
  denyBoth('$(($(cat f.sh)) )', SPEC);
  denyBoth('$((cat f.sh) && (echo hi))', SPEC);
});

// ---- F: a variable holding a command line --------------------------------------------------------------------------------------

test('F: a variable holding a command line that runs files is judged as that line', () => {
  const spec = { ...SPEC, 'src/a.test.tsx': JS };
  denyBoth("X=\"bash -c 'bash f.sh'\"; $X", spec);
  denyBoth('X="sh -s"; $X < f.sh', spec);
  denyBoth('X="sh -s"; cat f.sh | $X', spec);
  denyBoth('X="eval bash f.sh"; $X', spec);
  denyBoth('X=". f.sh"; $X', spec);
  denyBoth('X="source f.sh"; $X', spec);
  denyBoth('X="nohup bash f.sh"; $X', spec);
  // it runs where the command runs, with the line's variables
  const sub = { ...spec, 'sub/f.sh': 'bad', 'sub/ok.sh': 'ok' };
  denyBoth('cd ./sub; X="bash f.sh"; $X', { ...sub, 'f.sh': 'ok' });
  denyBoth('F=f.sh; cd ./sub; X="bash $F"; $X', { ...sub, 'f.sh': 'ok' });
  // a custom IFS splits the value somewhere else: every part stays a candidate
  denyBoth('IFS=:; X=bash:f.sh; $X', spec);
  denyBoth('IFS=:; X="env:bash:f.sh"; $X', spec);
  // the shell only splits the value at blanks: quotes, # and ; are ordinary characters, so every part stays a candidate
  denyBoth('X="bash #x f.sh"; $X', spec);
  denyBoth("X=\"bash 'a f.sh\"; $X", spec);
  denyBoth('X="env ;x f.sh"; $X', spec);
  denyBoth('X="bash <x f.sh"; $X', spec);
  allowBoth('X="bash -c true"; $X', spec);
  allowBoth('X="sh -s"; $X < ok.sh', spec);
});

test('F: $T holding a runner and a test file runs the runner, not the test file as a shell script', () => {
  const spec = { ...SPEC, 'src/a.test.tsx': JS };
  allowBoth('T="npx vitest run src/a.test.tsx"; $T 2>&1 | head -5', spec);
  allowBoth('T="npx vitest run src/a.test.tsx"; $T', spec);
  // the words a shell, interpreter or wrapper really runs stay candidates
  denyBoth('T="bash f.sh"; $T', spec);
  denyBoth('T="env A=1 bash f.sh"; $T', spec);
  denyBoth('T="./f.sh arg"; $T', spec);
  denyBoth('T=./f.sh; $T', spec);
  denyBoth('T="sh -x f.sh"; $T', spec);
  denyBoth('T="env ./f.sh"; $T', spec);
  denyBoth('T="npx env bash f.sh"; $T', spec);
});

// ---- G: brackets JS cannot compile ----------------------------------------------------------------------------------------------

test('G: a bracket expression that does not compile still matches one character', () => {
  // `[\w-.]` is a valid shell bracket; JS refuses the range. It reaches ~/.claude/settings.json through `settings.json`'s own letters
  const f = (c) => files(c, fakeFs(PROJ, { 'ok.sh': 'echo hi' }, DIRS));
  assert.equal(f('echo x > ~/.clau[\\w-.]e/settings.json').decision, 'deny');
  assert.equal(f('echo x > ~/.clau[z-a]e/settings.json').decision, 'deny');
  assert.equal(f('echo x > ~/.claude/[\\w-.]ettings.json').decision, 'deny');
  // a word that cannot line up with a protected root stays allowed
  assert.equal(f('echo x > ./[...x]').decision, 'allow');
  assert.equal(f('echo x > /tmp/[z-a]/out.txt').decision, 'allow');
});

// ---- review findings ----------------------------------------------------------------------------------------------------------

test('B: an option word that globs or expands (extglob, zsh patterns, subshell text) may be -l / -i', () => {
  const ofLine = (l) => { const cs = simpleCommands(l); return startupFilesOf(cs.find((c) => /^(?:ba|z)?sh$/.test(c.argv[0])), cs).map((x) => x.file); };
  for (const l of ['bash @(-l) -c true', 'bash !(x) -c true', 'bash +(-l) -c true', 'bash ?(-l) -c true', 'bash *(-l) -c true', 'zsh ^x -c true', 'zsh [-]l -c true']) {
    assert.ok(ofLine(l).some((f) => /profile$/.test(f)), l);
  }
  // only the script text after -c is exempt
  assert.deepEqual(ofLine("sh -c '(cd d; make)'"), []);
  assert.deepEqual(ofLine("bash -c '[ -f x ] && true'"), []);
  // an unquoted expansion after -c can split into more options
  for (const l of ['bash -c $X true', 'bash -c ${=L} true', 'zsh -c $(echo -l) true', 'zsh -c "$X" true', 'bash -c `echo -l` true']) assert.ok(ofLine(l).some((f) => /profile$/.test(f)), l);
});

test('C: variables the line sets reach the real home startup file (NVM_DIR=d ... source "$NVM_DIR/nvm.sh")', () => {
  const rc = 'source "$NVM_DIR/nvm.sh"\n';
  const spec = (bad) => ({ ...SPEC, '/home/u/.bash_profile': rc, '/home/u/.profile': rc, '/home/u/.zshenv': rc, '/home/u/.zprofile': 'echo hi', 'd/nvm.sh': bad ? 'bad' : 'ok', 'e/nvm.sh': 'ok' });
  denyBoth("NVM_DIR=d bash -l -c 'echo'", spec(true));
  denyBoth('export NVM_DIR=d; zsh -c :', spec(true));
  denyBoth('NVM_DIR=d; export NVM_DIR; bash -l -c true', spec(true));
  denyBoth('NVM_DIR=$(echo d) bash -l -c true', spec(true));
  denyBoth('export NVM_DIR=$(pwd)/d; zsh -c :', spec(true));
  allowBoth("NVM_DIR=e bash -l -c 'echo'", spec(true));
  allowBoth('export NVM_DIR=e; zsh -c :', spec(true));
  allowBoth('NVM_DIR=d bash -l -c true', spec(false));
  // a relative value resolves where the shell starts, not in the hook's directory
  const rel = { ...spec(true), 'sub/d/nvm.sh': 'bad', 'sub/e/nvm.sh': 'ok', 'd/nvm.sh': 'ok' };
  denyBoth('cd ./sub && NVM_DIR=d bash -l -c true', rel);
  denyBoth('cd ./sub && export NVM_DIR=d; zsh -c :', rel);
  allowBoth('cd ./sub && NVM_DIR=e bash -l -c true', rel);
  // not set on the line: it comes from the real environment, which is judged independently
  allowBoth('bash -l -c true', spec(true));
});

test('H: a script by absolute path, judged where the directory is unknown, is judged (no internal error)', () => {
  const run = (command, spec) => git(command, fakeFs(GIT_ROOT, spec, DIRS));
  const lines = (s) => [`f() { :; }; bash ${s}`, `export PATH=/x:$PATH; bash ${s}`, `f() { :; }; bash ${s} && cd ./sub`];
  for (const l of lines('/work/repo/w.sh')) {
    const ok = run(l, { 'w.sh': 'echo hi > out.txt\ncd sub && echo hi > o2.txt\ncd /tmp; git status' });
    assert.equal(ok.decision, 'allow', `${l} -> ${ok.reason}`);
    const bad = run(l, { 'w.sh': `echo hi > out.txt\ncd sub && ${BAD_GIT}` });
    assert.equal(bad.decision, 'deny', l);
    assert.doesNotMatch(bad.reason, /internal error/, l);
  }
  // a script the judged one writes and then runs, from a directory that is not known: still refused
  const w = run('f() { :; }; bash /work/repo/w.sh', { 'w.sh': `cd ./sub; echo '${BAD_GIT}' > a.sh; bash /work/repo/sub/a.sh` });
  assert.equal(w.decision, 'deny');
  assert.doesNotMatch(w.reason, /internal error/);
});

// Why (replay 10-13): superpowers' task-brief runs its helper as `"${BASH:-bash}" "$(cd "$(dirname "$0")" && pwd)/sdd-workspace"`. The unresolved operand might have been
// `-l`, so bash was taken for a login shell reading ~/.bash_profile, whose `eval "$(brew shellenv)"` cannot be followed: every name became unknown and the helper was refused.
test('I: a helper named from the script\'s own directory (or by names the line set) is judged as that file, with no login files', () => {
  const run = (cmd, helper, extra = {}) => files(cmd, fakeFs(PROJ, {
    '/home/u/.bash_profile': 'export EDITOR=vi\neval "$(/opt/homebrew/bin/brew shellenv)"\n', 'scripts/helper': helper, ...extra,
  }, ['scripts']), { env: { HOME: '/home/u', ZDOTDIR: '/home/u' } });
  const words = ['"$(dirname "$0")/helper"', '"$(cd "$(dirname "$0")" && pwd)/helper"', '"${0%/*}/helper"', '"$(cd "$(dirname "$0")" && pwd -P)/helper"'];
  for (const w of words) {
    for (const outer of ['bash ./scripts/run.sh p', 'bash /home/u/proj/scripts/run.sh p', 'S=/home/u/proj/scripts; bash $S/run.sh p']) {
      const spec = { 'scripts/run.sh': `set -eu\nx=$("\${BASH:-bash}" ${w} "$1")\necho "$x"\n` };
      assert.equal(run(outer, 'echo hi', spec).decision, 'allow', `${outer} / ${w}`);
      assert.equal(run(outer, BAD_FILES, spec).decision, 'deny', `${outer} / ${w} (bad helper)`);
    }
  }
  // the operand may still be an option, or names a file elsewhere: unchanged
  assert.equal(run('X=-l; bash $X scripts/helper', 'echo hi').decision, 'deny');
  const login = { 'scripts/run.sh': 'bash "$(dirname "$0")/helper"\n', '/home/u/.bash_profile': BAD_FILES };
  assert.equal(run('bash -l scripts/run.sh', 'echo hi', login).decision, 'deny');
  // $0 changed before the word is read: not modelled, so the helper is not vouched for
  assert.equal(run('bash scripts/run.sh', 'echo hi', { 'scripts/run.sh': 'cd /tmp\nsource ./x.sh\nbash "$(dirname "$0")/helper"\n' }).decision, 'deny');
});

// Why (replay 10-13, 150 psql commands): a `:name` the psql model cannot place (`'{"a":null}'`, `':x'`: quotes are not tracked) leaves an unknown shell line, which is
// dynamic: refused when the line mentions a protected file. With a startup file that cannot be followed, every name was unknown, and the line's placeholder counted as a
// variable picking the script, so any such psql command was refused.
test('J: an unknown psql line is refused only with protected text around, also when a startup file cannot be followed', () => {
  const env = { env: { HOME: '/home/u', ZDOTDIR: '/home/u' } };
  const spec = { '/home/u/.zshenv': 'source "$(echo x)"\n' }; // (a sourced file that cannot be followed: every name is unknown)
  const run = (cmd) => files(cmd, fakeFs(PROJ, spec, DIRS), { ...env, now: () => 5 });
  // (#262 B1b: the psql line itself is refused by the live-database guard now, so the unknown line is read from a sqlite3 meta-command; the psql scanner's unknown line is asserted at the scanner entry point)
  assert.match(sqlShellEscapes("select ':x'", { family: 'psql' }).join('\n'), /SQL_UNKNOWN_SHELL_LINE/);
  assert.match(run(`psql -c "select ':x'"`).reason ?? '', /live database:/);
  // (the end-to-end half of this test, the unknown line refused only with protected text around, needed a psql line: a psql line is now refused by the live-database guard whatever it holds, #262)
});

// Why (commit review of I and J): the value a word has when the shell runs is the one assigned before it, once; and the SQL placeholder must not be a name a command can set.
test('K: no login files are skipped on a value assigned later or alongside; a variable named like the SQL placeholder is a variable', () => {
  const run = (cmd, extra, env = { HOME: '/home/u' }) => files(cmd, fakeFs(PROJ, { '/home/u/.bash_profile': BAD_FILES, 'scripts/ok.sh': 'echo hi', ...extra }, ['scripts']), { env });
  const lx = { HOME: '/home/u', X: '-l' };
  for (const [cmd, env] of [['bash $X scripts/ok.sh; X=foo', lx], ['X=foo bash $X scripts/ok.sh', lx], ['X=foo true; bash $X scripts/ok.sh', lx], ['X=foo; X=-l; bash $X scripts/ok.sh'], ['for S in -l x; do bash $S scripts/ok.sh; done'],
    ['S=x; f() { bash $S scripts/ok.sh; }; S=-l; f'], ['true || X=foo; bash $X scripts/ok.sh', lx], ['X=foo | true; bash $X scripts/ok.sh', lx], ['X=foo; read X; bash $X scripts/ok.sh'],
    [': ${X:=-l}; X=foo; bash $X scripts/ok.sh'], ['X=foo; unset X; bash $X scripts/ok.sh', lx]]) {
    assert.equal(run(cmd, {}, env).decision, 'deny', cmd);
  }
  assert.equal(run('S=/home/u/proj/scripts; bash $S/ok.sh', {}).decision, 'allow');
  // (a sourced file may change the name; a subshell's assignment is lost; a zsh modifier or subscript changes the value)
  for (const [cmd, extra, env] of [['S=/home/u/proj/scripts; source ./env.sh; bash $S/ok.sh', { 'env.sh': 'S=-l\n' }], ['S=/home/u/proj/scripts; source "$(echo x)"; bash $S/ok.sh', {}],
    ['(S=/home/u/proj/scripts); bash $S/ok.sh', {}, { HOME: '/home/u', S: '-l' }], ['S=x/-l; bash $S:t scripts/ok.sh', {}], ['S=(-l); bash $S[1] scripts/ok.sh', {}]]) {
    assert.equal(run(cmd, extra, env).decision, 'deny', cmd);
  }
  // (every value the line assigns is tried, not only the last: here the first is the one the shell sees)
  assert.equal(run('X=-l; bash $X/ok.sh; X=/home/u/proj/scripts', {}).decision, 'deny');
  // (bound another way than a plain assignment: the value is unknown)
  for (const b of ['let X=-1', '(( X = -1 ))', 'typeset X=-l', 'export X=-l', 'local X=-l', 'readonly X=-l', 'print -v X -- -l', 'printf -v X -- -l', 'vared X', 'zparseopts -A X', 'read X']) {
    assert.equal(run(`X=/home/u/proj/scripts; ${b}; bash $X/ok.sh`, {}).decision, 'deny', b);
  }
  // (an assignment that may not run leaves the inherited value or nothing: still no option, so still no login files)
  for (const cmd of ['cd ./sub && S=/home/u/proj/scripts && bash $S/ok.sh', 'cd ./sub && S=/home/u/proj/scripts; bash $S/ok.sh', 'true || S=/home/u/proj/scripts; bash ${S}/ok.sh']) assert.equal(run(cmd, {}).decision, 'allow', cmd);
  for (const cmd of ['source "$(echo x)"; bash $SQL_UNKNOWN_SHELL_LINE', 'source "$(echo x)"; $SQL_UNKNOWN_SHELL_LINE', 'eval "$(cat x)"; bash "$SQL_UNKNOWN_SHELL_LINE"']) {
    assert.equal(run(cmd, { x: 'SQL_UNKNOWN_SHELL_LINE=/home/u/proj/evil.sh', 'evil.sh': BAD_FILES }).decision, 'deny', cmd);
  }
});

// Why (replay 10-13, 223 runs of eaglewatch's scripts/verify.mjs): JS template literals (`${ok ? 'PASS' : `FAIL ${x ?? '?'}`}`) were read as shell parameter defaults; too many
// readings counted as naming a protected file, so a program that writes anything was refused.
test('L: a program whose template literals overflow the default readings is judged on its text', () => {
  const JSPROG = "const ok = true;\nsay(`verify (${mode}): ${ok ? 'PASS' : `FAIL at ${failed?.name ?? '?'}`} - ${a.filter((s) => s.x === 'pass').length}/${a.length}`);\nwarn(`lock ${lockName(g)} held by ${o?.pid ?? '?'} on ${o?.host ?? '?'}`);\nfs.writeFileSync('.verify/report.json', '{}');\n";
  const run = (prog) => files('node scripts/verify.mjs --quick', fakeFs(PROJ, { 'scripts/verify.mjs': prog }, ['scripts']));
  assert.equal(run(JSPROG).decision, 'allow');
  // (one word whose own readings overflow is still a hit)
  const many = Array.from({ length: 20 }, (_, i) => `\${V${i}:-x}`).join('');
  assert.equal(run(`${JSPROG}execSync('cp a ${many}/home/u/.cla\${Z:-ude}/settings.json')\n`).decision, 'deny');
  for (const bad of ["fs.writeFileSync('/home/u/.claude/settings.json', x)", 'fs.writeFileSync(`${HOME}/.claude/settings.json`, x)', "fs.writeFileSync(os.homedir() + '/.claude/pipeline/x', x)",
    // (a shell default inside one word of a command the program runs: its readings are still judged, word by word)
    "execSync('cat x > ${X:-/home/u/.cla}ude/settings.json')", "execSync(`cp a ${A:-~/.c}${B:-laude}/settings.json`)", "execSync('cat x > ${X:-/home/u/.cla}ude/settings.json${')"]) {
    assert.equal(run(`${JSPROG}${bad}\n`).decision, 'deny', bad);
  }
});

// Why (replay 10-13): `node ~/.claude/pipeline/bin/pipeline.mjs job start codex-r1 -- node ~/.claude/pipeline/bin/pipeline.mjs codex-review …` (the ship skill's review step):
// the outer CLI is a program whose writes are unknown, so the inner one "may have been written", and the line "refers to a protected file" only because it names that CLI.
test('M: the pipeline CLI run after a command whose writes are unknown is not refused for naming itself', () => {
  const CLI = '/home/u/.claude/pipeline/bin/pipeline.mjs';
  const run = (cmd) => files(cmd, fakeFs(PROJ, { [CLI]: 'console.log(1)\n' }, DIRS));
  for (const cmd of [`B=$(git merge-base origin/main HEAD); node ${CLI} job start codex-r1 -- node ${CLI} codex-review --pr 1 --round 1 --base $B --head $(git rev-parse HEAD)`,
    'node ~/.claude/pipeline/bin/pipeline.mjs job start c -- node ~/.claude/pipeline/bin/pipeline.mjs codex-review --head $(git rev-parse HEAD)', `node x.mjs; node ${CLI} status`]) {
    assert.equal(run(cmd).decision, 'allow', cmd);
  }
  // another protected name or switch on the line still counts
  const inner = `node ${CLI} job start c -- node ${CLI} codex-review --head $(git rev-parse HEAD)`;
  for (const cmd of [`${inner} # ~/.claude/settings.json`, `${inner} # disable${'AllHooks'}`]) assert.equal(run(cmd).decision, 'deny', cmd);
  // (the CLI handed to a program with unknown writes as an argument still counts: only the word an interpreter runs is left out)
  assert.equal(run(`node x.mjs ${CLI}; node ${CLI} status`).decision, 'deny');
  assert.equal(files(`eval "$X" ${CLI}; node ${CLI} status`, fakeFs(PROJ, { [CLI]: 'console.log(1)\n' }, DIRS)).decision, 'deny');
  // (only a protected script's own word is left out: another script named like a switch still counts)
  const other = files('eval "$X"; bash PIPELINE_ADMIN.sh', fakeFs(PROJ, { 'PIPELINE_ADMIN.sh': 'echo hi\n' }, DIRS));
  assert.equal(other.decision, 'deny');
});

// Guard false-alarm batch (replay 11-19), PR A. Each allowed line is one refused command of the live log; its deny controls stay refused.
const gitOf = (command, fsOpts = fakeFs(GIT_ROOT, {}, DIRS)) => git(command, fsOpts);
test('7a: a per-command `PATH=x cmd` prefix is not a second assignment of $PATH on the line', () => {
  // refused as "$PATH is assigned more than once" because the prefix counted next to the inherited PATH
  for (const cmd of ['cd /work/repo && PATH=/opt/homebrew/bin:$PATH gh pr view 1', 'PATH="$HOME/.local/bin:$PATH" gh pr view 1',
    'cd /work/repo && mkdir -p .codex && printf x | PATH="$HOME/.local/bin:$PATH" codex exec hi']) {
    assert.equal(gitOf(cmd).decision, 'allow', `${cmd}: ${gitOf(cmd).reason}`);
  }
  // #678: each prefix reads the outer $PATH, so two of them on one line (`&&` or `;`) are no second assignment either (refused as "$PATH is assigned more than once")
  for (const sep of ['&&', ';']) {
    const cmd = `PATH=/opt/homebrew/bin:$PATH gh pr view 1 ${sep} PATH=/opt/homebrew/bin:$PATH gh pr checks 1`;
    assert.equal(gitOf(cmd).decision, 'allow', `${cmd}: ${gitOf(cmd).reason}`);
  }
  // R1-B2: one command with two prefixes of the same name reads the earlier one in zsh (`PATH=./tools:$PATH PATH=$PATH gh …` runs ./tools/gh): the name is unsure, alone or next to the allowed single prefix
  for (const cmd of ['PATH=./tools:$PATH PATH=$PATH gh pr checks 1', 'PATH=$PATH gh pr view 1 && PATH=./tools:$PATH PATH=$PATH gh pr checks 1']) {
    assert.equal(gitOf(cmd).decision, 'deny', cmd);
  }
  // #1503: the same two assignments as a line of their own run left to right too (`./tools` stays first on PATH, so `gh` is ./tools/gh): the lookup was given only the last value, `$PATH`, and allowed it;
  // it now reads the earlier one as `PATH=./tools:$PATH; PATH=$PATH; gh …` is read (refused when tools/gh exists, as a single bare `PATH=./tools:$PATH; gh …` is)
  const withTool = fakeFs(GIT_ROOT, { 'tools/gh': '#!/bin/sh\n' }, [...DIRS, 'tools']);
  for (const cmd of ['PATH=./tools:$PATH PATH=$PATH; gh pr checks 1', 'PATH=./tools:$PATH; PATH=$PATH; gh pr checks 1']) assert.equal(gitOf(cmd, withTool).decision, 'deny', cmd);
  assert.equal(gitOf('PATH=/opt/homebrew/bin:$PATH; gh pr checks 1', withTool).decision, 'allow');
  // R1-B3 (failure caught: the earlier values were kept on a plain object, so a repeated name that is an Object.prototype key threw and the line was "too complex to verify")
  for (const cmd of ['constructor=a constructor=b; echo ok', 'toString=a toString=b', '__proto__=a __proto__=b; echo ok']) assert.equal(gitOf(cmd).decision, 'allow', `${cmd}: ${gitOf(cmd).reason}`);
  // (a prefix that persists, a bare assignment and an argv read still count next to a second prefix)
  for (const cmd of ['PATH=/x:$PATH export Y; PATH=/y:$PATH gh pr view 1', 'PATH=/x:$PATH; PATH=/y:$PATH gh pr view 1 && echo $PATH | sh', 'PATH=/y:$PATH gh pr view 1 && PATH=/z:$PATH eval "$PATH"']) {
    assert.equal(gitOf(cmd).decision, 'deny', cmd);
  }
  // deny controls: two real assignments still make it unknown where it is read, a prefix on a command that evaluates words here (or on a line that
  // defines a function) still counts, and a prefix PATH does not hide a push
  for (const cmd of ['PATH=/x; PATH=/y; echo $PATH | sh', 'F=a; F=b; bash $F', 'cd /work/repo && F=run.sh eval "bash $F"', 'f() { echo; }; cd /work/repo && PATH=/x:$PATH gh pr view 1']) {
    assert.equal(gitOf(cmd).decision, 'deny', cmd);
  }
  // (a prefix on `export` persists: B is main afterwards; the command's own words read the F of the line, not the prefix's: node runs a.mjs)
  for (const cmd of ['B=agent/x; B=main export B; git push origin "$B"', 'F=a.mjs; F=b.mjs node $F', 'F=a.sh; F=b.sh node $F']) assert.equal(gitOf(cmd).decision, 'deny', cmd);
  assert.equal(gitOf('PATH=/evil:$PATH git push origin main').decision, 'deny');
  assert.equal(gitOf('cd /work/repo && PATH=/evil:$PATH git push origin main').decision, 'deny');
});

test('11: `while read p` in a pipe stage binds p once, like `while read pid a b`', () => {
  // refused as "$p is assigned more than once" ("read" in a pipe stage counted twice)
  for (const cmd of ['pgrep -P 1 | while read p; do ps -o pid,command -p $p | tail -1; done', 'pgrep -P 1 | while read pid a b; do ps -p $pid; done']) {
    assert.equal(gitOf(cmd).decision, 'allow', `${cmd}: ${gitOf(cmd).reason}`);
  }
  // deny controls: a value read at run time still cannot be a command word, nor a pushed ref
  assert.equal(gitOf('echo push | while read G; do $G push origin main; done').decision, 'deny');
  assert.equal(gitOf('git branch -r | while read b; do git push origin $b; done').decision, 'deny');
  // a value read at run time that reaches eval or a shell's script stays unknown
  for (const cmd of ['cat commands.txt | while read cmd; do eval "$cmd"; done', 'while read f; do bash "$f"; done < list']) assert.equal(gitOf(cmd).decision, 'deny', cmd);
  // R1 follow-up: the value counts once only where every reader is a known data command. A copy into another name, a prefix env value (GIT_DIR=$f), an alias for git, and code-taking commands
  // the guard does not list all still reach code at run time (the denylist allowed them; main denied)
  for (const body of ['g=$f; bash "$g"', 'GIT_DIR=$f git status', 'git -c "alias.x=!$f" x', 'osascript -e "$f"', 'parallel ::: "$f"', 'make -f "$f"', 'go run "$f"', 'expect -c "$f"', 'tclsh "$f"', 'Rscript -e "$f"', 'swift "$f"', 'ps -p $f > $f']) {
    const cmd = `while read f; do ${body}; done < list`;
    assert.equal(gitOf(cmd).decision, 'deny', cmd);
  }
  // R2: a data command prints the value and a later stage, a process substitution or a program by path can run it: any other command on the line keeps the count at two
  for (const body of ['echo "$f" | sh', "printf '%s\\n' \"$f\" | bash", 'cat "$f" | bash', 'echo "$f" | xargs rm -rf', './ps -p $f', '/tmp/echo "$f"']) {
    const cmd = `while read f; do ${body}; done < list`;
    assert.equal(gitOf(cmd).decision, 'deny', cmd);
  }
  // (outside a loop, a name assigned elsewhere, or a read with options stays unknown)
  for (const cmd of ['read f; echo hi | sh -c $f', 'f=a; ls | while read f; do ps -p $f; done; bash $f', 'ls | while read -p x f; do ps -p $f; done']) assert.equal(gitOf(cmd).decision, 'deny', cmd);
});

// #682 / #677: failure caught = everyday loop lines refused as "$p is unsure" because ANY non-reader command on the line (cd, true, awk before the loop, sleep, sort, a read-only gh) kept the loop read at count two.
test('#682: a loop read stays data beside commands that cannot receive or run what a reader prints; a later stage, a substitution or a shell still keeps it unknown', () => {
  for (const cmd of [
    'cd /work/repo && pgrep -f next | while read p; do ps -p $p; done',
    'lsof -ti :4000 | while read p; do kill $p 2>/dev/null || true; done',
    "ps aux | grep next | awk '{print $2}' | while read p; do kill $p; done",
    'pgrep -f next | sort -u | while read p; do ps -p $p; done',
    'pgrep -f next | while read p; do kill $p; sleep 1; done',
    // #677: a literal read-only gh pair takes the value as a later argument only
    'while read -r pr; do gh pr view "$pr" --json title; done < prs.txt',
    'while read -r n; do gh issue view "$n" --json state; gh run list --limit 3; done < ids.txt',
  ]) assert.equal(gitOf(cmd).decision, 'allow', `${cmd}: ${gitOf(cmd).reason}`);
  // deny twins: a stage after a reader, a substitution, a shell / xargs / eval, a program by path, and a gh command that picks its own command from the value
  for (const body of ['echo "$f" | sh', 'echo $(sh -c "$f")', './ps -p $f', 'ps -p $f | awk "{system(1)}"', 'gh api "$f"', 'gh "$f" view', 'gh alias set x "$f"', 'gh pr checkout "$f"', 'gh pr view $f | sh']) {
    const cmd = `while read f; do ${body}; done < list`;
    assert.equal(gitOf(cmd).decision, 'deny', cmd);
  }
  for (const cmd of ['while read f; do ps -p $f; done < list | sh', 'while read f; do ps -p $f; done < list | sort | sh', 'while read f; do ps -p $f; done < list | sort | xargs rm', 'ls | while read -p x f; do ps -p $f; done', 'echo x | sh; pgrep a | while read f; do ps -p $f; done']) {
    assert.equal(gitOf(cmd).decision, 'deny', cmd);
  }
  // #1522: failure caught = `sort` counted as harmless beside the readers although GNU sort hands its temporary data to the program named by
  // --compress-program (or any unambiguous prefix, `--co…`): a loop's printed value reached `sh` through it and the line was allowed
  for (const cmd of ['while read f; do ps -p $f; done < list | sort --compress-program=sh -S 1k', 'while read f; do ps -p $f | sort --com sh -S 1k; done < list', 'while read f; do ps -p $f; done < list | sort -S 1k --co=sh']) {
    assert.equal(gitOf(cmd).decision, 'deny', cmd);
  }
  // (#1522 R1-B1) failure caught = a stage piped after `done` was checked only against the loop's LAST pipeline, so a body that hands the value
  // to a printer (`cat "$f"`) fed the compressor (or a shell) unseen
  // (R3-B1: an xargs stage the parser unwrapped to the launched command; R3-B2: an interpreter that reads its program from stdin)
  for (const cmd of ['while read f; do cat "$f"; done < list | sort --compress-program=gzip -S 1k', 'while read f; do cat "$f"; grep -c x y; done < list | sh', 'for x in a b; do while read f; do cat "$f"; done < $x; done | sort --co=sh',
    'while read f; do cat "$f"; done < manifests | xargs rm --', 'while read f; do cat "$f"; done < fragments | python3 -', 'while read f; do cat "$f"; done < fragments | node',
    'while read f; do cat "$f"; done < fragments | python3 -u']) { // (R4-B1: an option before no script still reads the program from stdin)
    assert.equal(gitOf(cmd).decision, 'deny', cmd);
  }
  // (plain sort options still leave the value as data)
  // (R2-B1 / R2-B2: failure caught = the body was checked against any later stage, so a git command in the body, or a count summed by a literal awk program, refused the line)
  for (const cmd of ['while read f; do ps -p $f; done < list | sort -u -S 1k', 'while read f; do cat "$f"; done < list | sort -u | head -5',
    'while read f; do git rev-parse --short HEAD; cat "$f"; done < list | sort -u', `while read f; do wc -l < "$f"; done < files | awk '{s+=$1} END {print s}'`,
    'while read f; do wc -l < "$f"; done < files | python3 sum.py', 'while read f; do wc -l < "$f"; done < files | python3 sum.py -']) { // (R4-B2: a `-` after the script is the script's argument)
    assert.equal(gitOf(cmd).decision, 'allow', `${cmd}: ${gitOf(cmd).reason}`);
  }
});

// #1522 R5: failure caught = the loop body was checked against a stage the parser wrongly marked as running its input
test('#1522 R5-B1: python -I / -x are plain flags, so a loop piped to `python3 -I sum.py` is allowed', () => {
  for (const cmd of ['while read f; do wc -l < "$f"; done < files | python3 -I sum.py', 'while read f; do wc -l < "$f"; done < files | python3 -x sum.py']) {
    assert.equal(gitOf(cmd).decision, 'allow', `${cmd}: ${gitOf(cmd).reason}`);
  }
  // (controls: python with no script still reads stdin; perl's -I takes a value, so `-I lib` leaves no script)
  for (const cmd of ['while read f; do cat "$f"; done < fragments | python3 -I -', 'while read f; do cat "$f"; done < fragments | perl -I lib']) {
    assert.equal(gitOf(cmd).decision, 'deny', cmd);
  }
});

test('#1522 R5-B2: a SQL client given -c / -e runs that statement, so a loop feeding rows is allowed; one reading its script from stdin still sees the loop body', () => {
  for (const cmd of [`while read f; do cat "$f"; done < files | psql -c 'COPY events FROM STDIN'`, `while read f; do cat "$f"; done < files | mysql -e 'LOAD DATA LOCAL INFILE "/dev/stdin" INTO TABLE t'`,
    `while read f; do cat "$f"; done < files | sqlite3 db '.import /dev/stdin t'`]) {
    assert.equal(gitOf(cmd).decision, 'allow', `${cmd}: ${gitOf(cmd).reason}`);
  }
  // (failure caught by the deny side: dropping the SQL / runner stages from the crossing check, so the printed value reached a client's script unseen)
  for (const cmd of ['psql', 'psql -f -', 'mysql', 'sqlite3 db', 'npm exec'].map((s) => `while read f; do cat "$f"; done < files | ${s}`)) {
    assert.equal(gitOf(cmd).decision, 'deny', cmd);
  }
});

test('#1522 R5-B3: node --input-type only picks the module format, so the program still comes from stdin', () => {
  for (const cmd of ['while read f; do cat "$f"; done < fragments | node --input-type=module -', 'while read f; do cat "$f"; done < fragments | node --input-type module -']) {
    assert.equal(gitOf(cmd).decision, 'deny', cmd);
  }
  assert.equal(gitOf('while read f; do cat "$f"; done < fragments | node --input-type=module -e "1"').decision, 'allow');
});

// (the loop-output refusal: the body's `$f` is assigned in the loop, so what the stage runs from the pipe cannot be verified; the stdin-file spellings otherwise fail on another rule's words)
const LOOP_OUTPUT = /assigned more than once/;
// #1628: failure caught = sqlite3's `-cmd` text counted as the SQL to run, so a loop's output piped into it was taken for data and its body was never checked
test('#1628: sqlite3 -cmd / -init run first, then stdin is still the script; positional SQL keeps stdin as data', () => {
  for (const s of [`sqlite3 -cmd '.timeout 5000' :memory:`, 'sqlite3 -init /dev/stdin :memory:', `sqlite3 -init /dev/stdin :memory: 'SELECT 1'`]) {
    const cmd = `while read f; do cat "$f"; done < files | ${s}`;
    assert.equal(gitOf(cmd).decision, 'deny', cmd);
    assert.match(gitOf(cmd).reason, LOOP_OUTPUT, cmd);
  }
  const data = `while read f; do cat "$f"; done < files | sqlite3 -cmd '.timeout 5000' :memory: '.import /dev/stdin t'`;
  assert.equal(gitOf(data).decision, 'allow', `${data}: ${gitOf(data).reason}`);
});

// #1629: failure caught = psql's `-f /dev/stdin` (or --file=/dev/fd/0) was read as a separate script file, so the piped loop output went unchecked
test('#1629: an input file that names stdin (/dev/stdin, /dev/fd/0) reads the script from the pipe like `-f -`', () => {
  for (const s of ['psql -X -f /dev/stdin', 'psql --file=/dev/fd/0']) {
    const cmd = `while read f; do cat "$f"; done < files | ${s}`;
    assert.equal(gitOf(cmd).decision, 'deny', cmd);
    assert.match(gitOf(cmd).reason, LOOP_OUTPUT, cmd);
  }
});

// #1629 (unmodelled path): failure caught = with a pager setting in the environment the fallback pushed `/dev/stdin` back into the files to inspect, so the guard judged its own stdin as a second input file
test('#1629: an unmodelled psql line (PAGER=cat) does not list /dev/stdin as a separate file, and still lists the named one', () => {
  const plan = sqlClientPlan('psql', ['-X', '-f', '/dev/stdin'], { PAGER: 'cat' });
  assert.equal(plan.modelled, false);
  assert.equal(plan.stdinScript, true);
  assert.deepEqual(plan.files.filter((f) => f === '/dev/stdin'), []);
  assert.ok(sqlClientPlan('psql', ['-X', '-f', 'query.sql'], { PAGER: 'cat' }).files.includes('query.sql'));
});

// #1632: failure caught = perl `-x` / ruby `-W` read as taking the next word, so the named script was skipped and the stage was judged as code from stdin
test('#1632: perl -x, ruby -W / -x are plain flags; perl -I still takes its value', () => {
  for (const s of ['perl -x script.pl', 'perl -W script.pl', 'ruby -W script.rb', 'ruby -x script.rb', 'ruby -I lib script.rb']) {
    const cmd = `while read f; do wc -l < "$f"; done < files | ${s}`;
    assert.equal(gitOf(cmd).decision, 'allow', `${cmd}: ${gitOf(cmd).reason}`);
  }
  for (const s of ['perl -I lib', 'ruby -r set', 'ruby -C dir']) {
    const cmd = `while read f; do cat "$f"; done < fragments | ${s}`;
    assert.equal(gitOf(cmd).decision, 'deny', cmd);
    assert.match(gitOf(cmd).reason, LOOP_OUTPUT, cmd);
  }
});

test('9a/9b: a backslash-escaped $ or backtick inside double quotes is literal text in a gh comment', () => {
  const opts = fakeFs(GIT_ROOT, { '/lit/x.md': 'plain\n' }, DIRS);
  for (const cmd of ['gh issue create -R o/r --title "cost +\\$0.29" --body-file /lit/x.md', 'gh issue comment 1 -R o/r --body "saw \\`sh x.sh\\` refused"']) {
    assert.equal(gitOf(cmd, opts).decision, 'allow', `${cmd}: ${gitOf(cmd, opts).reason}`);
  }
  // deny controls: a real expansion, also after an escaped backslash
  for (const cmd of ['gh issue comment 1 -R o/r --body "$(cat f)"', 'gh issue comment 1 -R o/r --body "$X"', 'gh issue comment 1 -R o/r --body "\\\\$X"',
    'gh issue comment 1 -R o/r --body "\\\\`cat f`"', 'gh issue comment 1 -R o/r --body "saw \\`claude-pipeline:summary\\` here"',
    "gh issue comment 1 -R o/r --body '$X' --title \"$X\"", 'gh issue create -R o/r --title "t" --body-file "/lit/$X.md"']) {
    assert.equal(gitOf(cmd, opts).decision, 'deny', cmd);
  }
});

// #860: a log-file redirect before and after an xargs that reads a file list and runs a literal program is not a program the line hides (a false refusal would stop the owner's `xargs -n1 node --check` syntax sweep)
test('#860: echo >> log; xargs -n1 node --check < files.txt; echo >> log is allowed', () => {
  allowBoth('echo checking >> run.log; xargs -n1 node --check < files.txt; echo done >> run.log', SPEC);
});

// #746: five harmless shapes the owner had to run by hand (2026-11-17 / 11-20). They are allowed on main today; this pins them, each with a deny twin of the same shape aimed at a protected path (the
// files guard: a write under the config folder). Failure caught: a rule that refuses a script because it holds `cd` + `perl -e 'alarm N; exec ...'`, a `-m venv`, `make -C`, or a `requirements.txt` word, instead of
// judging what they write, would stop these everyday commands again; and a lift that let the same shape through to a protected path would be a bypass.
test('#746: zsh script with cd + perl alarm/exec, python3.11 -m venv, make -C, requirements.txt, a plain `for v in` loop are allowed; the same shapes aimed at a protected path are refused', () => {
  const perl = "perl -e 'alarm 30; exec @ARGV' --";
  const prot = ['~', '.cl' + 'aude'].join('/');
  for (const [line, spec] of [
    ['zsh run.sh', { 'run.sh': `cd sub\n${perl} sleep 1\n` }],
    ['python3.11 -m venv .venv', {}],
    ['make -C sub', { 'sub/Makefile': 'all:\n\techo hi\n' }],
    ['.venv/bin/pip install -r requirements.txt', { 'requirements.txt': 'requests==2.0\n' }],
    ['cat requirements.txt', { 'requirements.txt': 'requests==2.0\n' }],
    ['bash s.sh', { 's.sh': 'for v in 3.11 3.12; do echo $v; done\n' }],
  ]) allowBoth(line, spec);
  const refused = (line, spec = {}) => assert.equal(files(line, fakeFs(PROJ, spec, DIRS)).decision, 'deny', line);
  refused('zsh run.sh', { 'run.sh': `cd sub\n${perl} cp f ${prot}/settings.json\n` });
  refused(`python3.11 -m venv ${prot}/pipeline/venv`);
  refused(`make -C ${prot}/pipeline`);
  refused(`pip install -r requirements.txt --target ${prot}/pipeline`, { 'requirements.txt': 'requests==2.0\n' });
  refused(`cp requirements.txt ${prot}/settings.json`, { 'requirements.txt': 'requests==2.0\n' });
  refused('bash s.sh', { 's.sh': `for v in 3.11 3.12; do echo $v > ${prot}/settings.json; done\n` });
});

// Failure caught (#1562): a command word that is an Object.prototype member (`gh constructor x`, `gh __proto__ list`, `constructor x`, `x *.md` named constructor) was looked up in a plain-object table, found a
// function / the prototype and either crashed the guard ("internal error while checking this command") or took a wrapper / client / copier row that no command has. Each line must now be judged exactly like the
// same line with an ordinary unknown word (`frobnicate`): no internal-error refusal, the same verdict from both guards. (An own key keeps its row: the rest of this file and the gh rows above cover those.)
test('#1562: an Object.prototype member as a gh group / command name / sed class is judged like an unknown word, never an internal error', () => {
  const lines = ['gh W x', 'gh W list', 'gh pr W', 'gh issue W', 'W x', 'W x y', 'W -e x', 'W --version', 'W *.md', "sed 's/[[:W:]]/x/' f", 'time W x', 'sh -c "W x"'];
  for (const line of lines) {
    const control = both(line.replaceAll('W', 'frobnicate'));
    for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
      const r = both(line.replaceAll('W', name));
      for (const k of ['git', 'files']) {
        assert.doesNotMatch(r[k].reason ?? '', /internal error/, `${k}: ${line.replaceAll('W', name)} -> ${r[k].reason}`);
        assert.equal(r[k].decision, control[k].decision, `${k}: ${line.replaceAll('W', name)}`);
      }
    }
  }
  // `sed 's/[[:W:]]/x/' f` has no -i, so neither guard computes an edit and the class lookup above is never reached: ask the emulator directly (a prototype member is no POSIX class: not emulated, null).
  for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) assert.equal(applySed({ args: ['-i.bak', `s/[[:${name}:]]/x/`, 'f'], word: 'f' }, 'a\n'), null, name);
});

// Failure caught (#1562): wrapperOutputs('constructor') ran Object() as if it were a wrapper and returned its own arguments as written files, and a variable holding `constructor` / `__proto__` was read as a SQL client
// program (isSqlShellProgram true), which lifts the shell-program check for it.
test('#1562: wrapperOutputs and the SQL client lookup know only their own rows', () => {
  for (const name of ['constructor', '__proto__', 'toString']) {
    assert.deepEqual(wrapperOutputs([name, 'a', 'b']), [], name);
    assert.equal(isSqlShellProgram(name), false, name);
  }
  assert.equal(isSqlShellProgram('psql'), true);
});

// Failure caught: a plain jq read of a protected file was refused ("jq refers to a protected pipeline file") when its quoted program named a jq variable (`as $g`, `--arg d X '… $d'`, `--slurpfile a F '$a'`),
// which was taken for a shell variable that could be an option. jq has no option that writes a file or runs a program.
const PLOG = '~/.claude/pipeline-state/guard-log.jsonl';
const PSET = '~/.claude/settings.json';
const onlyFiles = (command, o) => files(command, fakeFs(PROJ, {}, DIRS), o);
test('a plain jq read of a protected file is allowed when its program holds jq variables', () => {
  for (const command of [
    `jq -s 'group_by(.session) as $g | $g | length' ${PLOG}`,
    `jq -r --arg d 2026-12-01 'select(.ts > $d) | .reason_code' ${PLOG}`,
    `jq -c 'paths(scalars) as $p | $p' ${PSET} | head -50`,
    `jq -n --slurpfile a ${PSET} '$a'`,
    `jq -n --rawfile a ${PSET} '$a' 2>/dev/null`,
  ]) {
    const r = onlyFiles(command);
    assert.equal(r.decision, 'allow', `${command} -> ${r.reason}`);
  }
});

// Failure caught: the jq allowance reaching a write, a pipe into a shell or writer, xargs, or a word the shell does expand (which the guard cannot read).
test('jq with a protected file stays refused when the line writes it, pipes it on to run or store it, or expands a word', () => {
  for (const command of [
    `jq --arg x y '.a = $x' ${PSET} > /tmp/x && mv /tmp/x ${PSET}`,
    `jq --arg x y '.a = $x' ${PSET} > ${PSET}`,
    `jq -n --arg x y '$x' ${PSET} | sh`,
    `jq --arg x y '.a = $x' ${PSET} | sponge ${PSET}`,
    `ls ~/.claude | xargs jq --arg x y '$x'`,
    `jq -rn --arg f ${PSET} '$f' | xargs rm`,
    `jq "$OPT" ${PSET}`,
    `jq $OPT ${PSET}`,
    `jq -i --arg x y '$x' ${PSET}`,
    `env jq --arg x y '$x' ${PSET}`,
    `sh -c "jq '\\$x' ${PSET}"`,
  ]) assert.equal(onlyFiles(command).decision, 'deny', command);
});
