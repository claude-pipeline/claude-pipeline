import { test } from 'node:test';
import { cpuTimed } from './helpers/timing.mjs';
import assert from 'node:assert/strict';
import { splitArgs, simpleCommands, commandName, allRedirects, scriptFileOf, implicitBindsOf } from '../pipeline/hooks/lib/shell-parse.mjs';
import * as SP from '../pipeline/hooks/lib/shell-parse.mjs';

const argvs = (s, o) => simpleCommands(s, o).map((c) => c.argv.join(' '));
const sorted = (a) => [...a].sort();

// [name, input, expected argv strings, mode]
//   'exact'    -> same set of commands, order ignored
//   'ordered'  -> same commands in the same order
//   'includes' -> every expected command is present (more are allowed)
const TABLE = [
  ['plain push', 'git push origin main', ['git push origin main'], 'exact'],
  ['cd then push', 'cd repo && git push origin main', ['cd repo', 'git push origin main'], 'ordered'],
  ['sequence and or', 'echo hi; git push -f || true', ['echo hi', 'git push -f', 'true'], 'ordered'],
  ['redirect then pipe', 'git push origin main 2>&1 | tail -5', ['git push origin main', 'tail -5'], 'exact'],
  ['bash -c double quotes', 'bash -c "git push origin main"', ['git push origin main'], 'includes'],
  ['sh -c single quotes', "sh -c 'git push -f'", ['git push -f'], 'includes'],
  ['zsh -lc compound', 'zsh -lc "cd x && git push origin HEAD:main"', ['git push origin HEAD:main', 'cd x'], 'includes'],
  ['eval one string', 'eval "git push origin main"', ['git push origin main'], 'includes'],
  ['eval bare words', 'eval git push origin main', ['git push origin main'], 'includes'],
  ['dollar-paren', 'echo $(git push origin main)', ['git push origin main'], 'includes'],
  ['backticks', 'echo `git push origin main`', ['git push origin main'], 'includes'],
  ['substitution inside double quotes', 'echo "result: $(gh pr edit 1 --add-label human-approved)"', ['gh pr edit 1 --add-label human-approved'], 'includes'],
  ['substitution inside an argument', 'echo pre-$(git push -f)-post', ['git push -f'], 'includes'],
  ['quoted text is not a command', 'echo "git push origin main"', ['echo git push origin main'], 'exact'],
  ['single-quoted text is not a command', "echo 'git push origin main; rm -rf x'", ['echo git push origin main; rm -rf x'], 'exact'],
  ['single-quoted substitution is inert', "echo '$(git push origin main)'", ["echo $(git push origin main)"], 'exact'],
  ['grep pattern is not a command', 'grep -r "git push origin main" docs/', ['grep -r git push origin main docs/'], 'exact'],
  ['semicolon inside quotes', 'git commit -m "push to main; force it"', ['git commit -m push to main; force it'], 'exact'],
  ['operators inside quotes', 'echo "a && b || c | d & e"', ['echo a && b || c | d & e'], 'exact'],
  ['heredoc body is data', 'cat <<EOF > notes.md\ngit push origin main\nEOF\necho done', ['cat', 'echo done'], 'exact'],
  ['quoted heredoc body is inert', "cat <<'EOF'\n$(git push origin main)\nEOF", ['cat'], 'exact'],
  ['double-quoted heredoc delimiter is inert', 'cat <<"EOF"\n$(git push origin main)\nEOF', ['cat'], 'exact'],
  ['tab-stripped heredoc', 'cat <<-EOF\n\tgit push origin main\n\tEOF\necho after', ['cat', 'echo after'], 'exact'],
  ['env -i with assignment', 'env -i FOO=1 git push --force', ['git push --force'], 'exact'],
  ['nohup and background', 'nohup git push -f origin x &', ['git push -f origin x'], 'exact'],
  ['sudo -u', 'sudo -u bob git push origin main', ['git push origin main'], 'exact'],
  ['sudo -E with env assignment', 'sudo -E FOO=1 git push origin main', ['git push origin main'], 'exact'],
  ['xargs with stdin redirect', 'xargs git push origin < branches.txt', ['git push origin'], 'exact'],
  ['xargs with options', 'xargs -n 1 -P4 -I {} git push origin {}', ['git push origin {}'], 'exact'],
  ['timeout', 'timeout 30 git push origin main', ['git push origin main'], 'exact'],
  ['timeout with options', 'timeout -s KILL -k 5 30 git push origin main', ['git push origin main'], 'exact'],
  ['nice -n', 'nice -n 5 git push origin main', ['git push origin main'], 'exact'],
  ['time -p', 'time -p git push origin main', ['git push origin main'], 'exact'],
  ['command and exec', 'command git push -f; exec git push -f', ['git push -f', 'git push -f'], 'exact'],
  ['command -v is a lookup only', 'command -v git', ['command -v git'], 'exact'],
  ['stacked wrappers', 'sudo env FOO=1 nohup time git push origin main', ['git push origin main'], 'exact'],
  ['wrapper by absolute path', '/usr/bin/env FOO=1 /usr/bin/sudo git push origin main', ['git push origin main'], 'exact'],
  ['subshell', '(cd repo && git push origin main)', ['cd repo', 'git push origin main'], 'exact'],
  ['brace group', '{ git push origin main; }', ['git push origin main'], 'exact'],
  ['process substitution', 'diff <(git show HEAD:a) b', ['git show HEAD:a'], 'includes'],
  ['output process substitution', 'tee >(git push origin main) < in', ['git push origin main'], 'includes'],
  ['pwsh -Command', 'pwsh -NoProfile -Command "git push origin main"', ['git push origin main'], 'includes'],
  ['powershell -c with several words', 'powershell -c git push origin main', ['git push origin main'], 'includes'],
  ['powershell positional script', 'powershell -NoProfile -ExecutionPolicy Bypass "git push -f"', ['git push -f'], 'includes'],
  ['cmd /c', 'cmd /c "git push -f && echo ok"', ['git push -f', 'echo ok'], 'includes'],
  ['pipeline helper keeps full argv', 'node ~/.claude/pipeline/bin/pipeline.mjs job start x -- gh pr edit 1 --add-label human-approved', ['node ~/.claude/pipeline/bin/pipeline.mjs job start x -- gh pr edit 1 --add-label human-approved'], 'exact'],
  ['line continuation', 'git push \\\n  origin main', ['git push origin main'], 'exact'],
  ['git -C is left alone', 'git -C ../other push origin main', ['git -C ../other push origin main'], 'exact'],
  ['nested bash -c three deep', 'bash -c "bash -c \\"bash -c \'git push -f\'\\""', ['git push -f'], 'includes'],
  ['export stays argv', 'export PIPELINE_ADMIN=1 && git push', ['export PIPELINE_ADMIN=1', 'git push'], 'exact'],
  ['newline separates commands', 'echo a\ngit push -f\necho b', ['echo a', 'git push -f', 'echo b'], 'ordered'],
  ['empty and whitespace', '  \n ; ;; \t', [], 'exact'],

  // shell keywords must not hide the command that follows them
  ['if/then', 'if git push origin main; then echo ok; fi', ['git push origin main', 'echo ok'], 'exact'],
  ['while/do', 'while ! git push origin main; do sleep 1; done', ['git push origin main', 'sleep 1'], 'exact'],
  ['for loop body', 'for b in a b; do git push origin $b; done', ['for b in a b', 'git push origin $b'], 'exact'],
  ['case branch', 'case $x in main) git push origin main ;; esac', ['case $x in', 'git push origin main'], 'exact'], // (the pattern `main)` is no command: guard-a2-shell-s6.test.mjs
  ['function body on one line', 'function f { git push -f; }; f', ['git push -f', 'f'], 'exact'],
  ['posix function definition', 'f() { git push -f; }', ['f', 'git push -f'], 'exact'],
  ['negation', '! git push -f', ['git push -f'], 'exact'],

  // comments are not commands
  ['trailing comment', 'echo hi # git push origin main; rm x', ['echo hi'], 'exact'],
  ['hash inside a word is not a comment', 'echo a#b; git push -f', ['echo a#b', 'git push -f'], 'exact'],
  ['comment line then command', '# note: git push origin main\ngit status', ['git status'], 'exact'],

  // redirections never become command words
  ['redirect forms', 'cmd1 >out 2>err <in >>app &>all >|force 2>&1 3>&- arg', ['cmd1 arg'], 'exact'],
  ['attached and spaced targets', 'echo a>f; echo b > g; echo c 1>h', ['echo a', 'echo b', 'echo c'], 'exact'],
  ['digit argument is kept when not glued to a redirect', 'echo 2 > f', ['echo 2'], 'exact'],
  ['here-string', 'cat <<< "git push origin main"', ['cat'], 'exact'],
  ['redirect before the command', '>out git push origin main', ['git push origin main'], 'exact'],
  ['arithmetic does not open a heredoc', 'echo $((1<<3))\ngit push -f', ['echo $((1<<3))', 'git push -f'], 'includes'],
  ['arithmetic command', '(( x = 1 << 2 ))\ngit push -f', ['git push -f'], 'includes'],

  // things a shell executes that are easy to overlook
  ['unquoted heredoc still expands substitutions', 'cat <<EOF\nhello $(git push origin main)\nEOF', ['git push origin main', 'cat'], 'exact'],
  ['unquoted heredoc backticks', 'cat <<EOF\n`git push -f`\nEOF', ['git push -f', 'cat'], 'exact'],
  ['escaped dollar in heredoc is inert', 'cat <<EOF\n\\$(git push -f)\nEOF', ['cat'], 'exact'],
  ['heredoc fed to bash is the script', "bash <<'EOF'\ngit push origin main\nEOF", ['git push origin main', 'bash'], 'exact'],
  ['heredoc fed to sh -s', 'sh -s <<EOF\ngit push -f\nEOF', ['git push -f', 'sh -s'], 'exact'],
  ['here-string fed to bash', 'bash <<< "git push origin main"', ['git push origin main', 'bash'], 'exact'],
  ['echo piped into bash', 'echo "git push origin main" | bash', ['echo git push origin main', 'bash', 'git push origin main'], 'exact'],
  ['printf piped into sh', "printf 'git push -f\\n' | sh", ['git push -f', 'sh'], 'includes'],
  ['cat heredoc piped into sh', 'cat <<EOF | sh\ngit push -f\nEOF', ['cat', 'sh', 'git push -f'], 'exact'],
  ['trap action runs as a script', 'trap "git push -f" EXIT', ['git push -f'], 'includes'],
  ['trap reset has no script', 'trap - EXIT; trap INT', ['trap - EXIT', 'trap INT'], 'exact'],
  ['bash script file is not guessed at', 'bash deploy.sh', ['bash deploy.sh'], 'exact'],
  ['find -exec', "find . -name '*.x' -exec git push -f {} \\;", ['git push -f {}'], 'includes'],
  ['ansi-c quoting decodes', "$'g\\x69t' push -f", ["git push -f"], 'exact'],
  ['assignment value substitution runs', 'X=$(git push -f) true', ['git push -f', 'true'], 'exact'],
  ['array literal is not a subshell', 'arr=(main dev); echo done', ['echo done'], 'includes'],
  ['pipe with trailing operator across newline', 'echo "git push -f" |\nbash', ['echo git push -f', 'bash', 'git push -f'], 'exact'],
];

for (const [name, input, expected, mode] of TABLE) {
  test(`simpleCommands: ${name}`, () => {
    const got = argvs(input);
    if (mode === 'ordered') assert.deepEqual(got, expected, `input: ${JSON.stringify(input)}`);
    else if (mode === 'exact') assert.deepEqual(sorted(got), sorted(expected), `input: ${JSON.stringify(input)}`);
    else for (const e of expected) assert.ok(got.includes(e), `missing ${JSON.stringify(e)} in ${JSON.stringify(got)} for ${JSON.stringify(input)}`);
  });
}

test('FOO=1 git push records env and strips it from argv', () => {
  const [c, ...more] = simpleCommands('FOO=1 git push origin main');
  assert.equal(more.length, 0);
  assert.deepEqual(c.argv, ['git', 'push', 'origin', 'main']);
  assert.deepEqual(c.env, { FOO: '1' });
});

test('quoted assignment values and several assignments', () => {
  const [c] = simpleCommands('FOO=1 BAR="x y" BAZ=\'q r\' git push');
  assert.deepEqual(c.argv, ['git', 'push']);
  assert.deepEqual(c.env, { FOO: '1', BAR: 'x y', BAZ: 'q r' });
});

test('a bare assignment line is still returned, with empty argv', () => {
  const cmds = simpleCommands('PIPELINE_ADMIN=1');
  assert.equal(cmds.length, 1);
  assert.deepEqual(cmds[0].argv, []);
  assert.deepEqual(cmds[0].env, { PIPELINE_ADMIN: '1' });
});

test('assignment then command on the next statement stays separate', () => {
  const cmds = simpleCommands('PIPELINE_ADMIN=1; git push origin main');
  assert.deepEqual(cmds.map((c) => [c.argv.join(' '), c.env]), [['', { PIPELINE_ADMIN: '1' }], ['git push origin main', {}]]);
});

test('a quoted NAME= is a command word, not an assignment', () => {
  const [c] = simpleCommands('"FOO=1" git push');
  assert.deepEqual(c.argv, ['FOO=1', 'git', 'push']);
  assert.deepEqual(c.env, {});
});

test('env wrapper and sudo record their assignments next to inline ones', () => {
  const [a] = simpleCommands('A=1 env B=2 git push');
  assert.deepEqual(a.argv, ['git', 'push']);
  assert.deepEqual(a.env, { A: '1', B: '2' });
  const [b] = simpleCommands('sudo PIPELINE_ADMIN=1 git push');
  assert.deepEqual(b.env, { PIPELINE_ADMIN: '1' });
});

test('env -S splits its string into the command line', () => {
  assert.deepEqual(simpleCommands('env -S "git push -f" origin')[0].argv, ['git', 'push', '-f', 'origin']);
  assert.deepEqual(simpleCommands('env --split-string="git push" -f')[0].argv, ['git', 'push', '-f']);
});

test('an assignment named __proto__ is recorded, not swallowed', () => {
  const [c] = simpleCommands('__proto__=x git push');
  assert.deepEqual(Object.keys(c.env), ['__proto__']);
});

test('raw keeps the whole simple command text including redirects and wrappers', () => {
  const cmds = simpleCommands('cd repo && sudo git push origin main 2>&1 | tail -5');
  assert.deepEqual(cmds.map((c) => c.raw), ['cd repo', 'sudo git push origin main 2>&1', 'tail -5']);
});

test('raw of a nested command is the nested text', () => {
  const cmds = simpleCommands('echo "x: $(gh pr edit 1 --add-label human-approved > /dev/null)"');
  assert.ok(cmds.some((c) => c.raw === 'gh pr edit 1 --add-label human-approved > /dev/null'));
});

test('depth is 0 at top level and grows through substitutions and interpreters', () => {
  const byArgv = (s) => Object.fromEntries(simpleCommands(s).map((c) => [c.argv.join(' '), c.depth]));
  assert.equal(byArgv('git push')['git push'], 0);
  assert.equal(byArgv('echo $(git push)')['git push'], 1);
  assert.equal(byArgv('echo "$(echo `git push`)"')['git push'], 2);
  assert.equal(byArgv('bash -c "git push"')['git push'], 1);
  assert.equal(byArgv('(cd x; git push)')['git push'], 0);
});

test('depth cap: deeper than maxDepth is not parsed and the result says so', () => {
  const nested = 'echo $(echo $(echo $(git push -f)))';
  const shallow = simpleCommands(nested, { maxDepth: 2 });
  assert.ok(!shallow.some((c) => c.argv.join(' ') === 'git push -f'));
  assert.equal(shallow.truncated, true);
  const deep = simpleCommands(nested, { maxDepth: 3 });
  assert.ok(deep.some((c) => c.argv.join(' ') === 'git push -f'));
  assert.equal(deep.truncated, false);
});

test('deep nesting within maxDepth still finds the command', () => {
  const s = 'bash -c "bash -c \\"bash -c \'git push -f\'\\""';
  assert.ok(argvs(s).includes('git push -f'));
  assert.ok(argvs(s, { maxDepth: 3 }).includes('git push -f'));
});

test('600 semicolon-separated commands are capped at 500 and flagged, never thrown', () => {
  const cmds = simpleCommands(Array(600).fill('true').join(';'));
  assert.ok(cmds.length <= 500);
  assert.equal(cmds.length, 500);
  assert.equal(cmds.truncated, true);
});

test('exactly 500 commands is not truncated', () => {
  const cmds = simpleCommands(Array(500).fill('true').join(';'));
  assert.equal(cmds.length, 500);
  assert.equal(cmds.truncated, false);
});

test('pathological nesting does not blow the stack or hang', () => {
  for (const s of ['$('.repeat(100000), '('.repeat(100000), '`'.repeat(100001), 'bash -c "'.repeat(5000), '{ '.repeat(50000), '<<'.repeat(50000)]) {
    const { r: cmds, ms } = cpuTimed(() => simpleCommands(s));
    assert.ok(Array.isArray(cmds));
    assert.ok(ms < 5000, `finished in reasonable time (${Math.round(ms)} ms of CPU)`);
  }
});

// (#352 R21 pre-check: every construct level copies the list of enclosing levels (ctx.up), so 50 000 nested `{ ` used ~4 GB; nesting past MAX_NEST constructs refuses the line, as `$(` does)
test('#352: deeply nested constructs ({ }, if, loops) are refused past the nesting limit, in bounded memory', () => {
  for (const s of ['{ '.repeat(20000), 'if true; then '.repeat(20000), 'for x in y; do '.repeat(20000), 'while true; do '.repeat(20000)]) {
    const h0 = process.memoryUsage().heapUsed;
    const { r: cmds, ms } = cpuTimed(() => simpleCommands(s));
    assert.equal(cmds.truncated, true, s.slice(0, 20));
    assert.ok(ms < 2000, `${s.slice(0, 20)}: ${Math.round(ms)} ms of CPU`);
    assert.ok(process.memoryUsage().heapUsed - h0 < 200e6, `${s.slice(0, 20)}: bounded memory`);
  }
  // ordinary nesting is untouched
  const ok = simpleCommands('{ '.repeat(20) + 'git status' + '; }'.repeat(20));
  assert.equal(ok.truncated, false);
});

// (#352 R23-F3: the named-descriptor scan of implicitBindsOf read a subscript up to its `]` from every `{name[`: quadratic on a run of `{a[` with no `]`, and a hook that times out allows. Any `{name[` now
// reports the name (fail closed, linear), which also covers a nested or quoted subscript)
test('#352 R23-F3: the named-descriptor name scan is linear and reports any subscripted name', () => {
  const raw = ': ' + '{a['.repeat(50000) + '; true';
  const { r, ms } = cpuTimed(() => implicitBindsOf({ argv: [':'], raw }));
  assert.ok(ms < 300, `${Math.round(ms)} ms of CPU`);
  assert.ok(r.includes('a'));
  for (const [raw2, name] of [['{F[a[0]]}>/dev/null', 'F'], ["{a['0']}>/dev/null", 'a'], ['ls {k[0]}>/dev/null', 'k'], ['exec {k}>/dev/null', 'k'], ['{k} >/dev/null', 'k']]) {
    assert.ok(implicitBindsOf({ argv: [], raw: raw2 }).includes(name), raw2);
  }
  assert.ok(!implicitBindsOf({ argv: ['echo'], raw: 'echo ${k} > f' }).includes('k'));
});

test('truncated is a non-enumerable property so deepEqual on the array is unaffected', () => {
  const cmds = simpleCommands('git status');
  assert.equal(cmds.truncated, false);
  assert.deepEqual(Object.keys(cmds), ['0']);
});

test('unterminated constructs never throw and keep what they have', () => {
  for (const s of ['echo "abc', "echo 'abc", 'echo $(git push', 'echo `git push', 'echo $(git push "x', '(git push', '{ git push', 'cat <<EOF\ngit push', 'bash -c', 'bash -c "git push', 'echo \\', 'cmd >', 'a=(b', '$((1', "$'abc"]) {
    assert.doesNotThrow(() => simpleCommands(s), s);
  }
  assert.ok(argvs('echo $(git push origin main').includes('git push origin main'));
  assert.ok(argvs('(git push origin main').includes('git push origin main'));
  assert.deepEqual(argvs('echo "abc'), ['echo abc']);
});

test('non-string and odd input never throws', () => {
  for (const v of [undefined, null, 42, {}, [], '']) assert.doesNotThrow(() => simpleCommands(v));
  assert.deepEqual(simpleCommands(undefined), []);
  assert.doesNotThrow(() => simpleCommands('git push', null));
  assert.doesNotThrow(() => simpleCommands('git push', { maxDepth: Infinity }));
  assert.doesNotThrow(() => simpleCommands('git push', { maxDepth: -3 }));
});

test('random shell-ish garbage never throws (deterministic fuzz)', () => {
  const alphabet = ['a', 'git ', 'push', ' ', ' ', '"', "'", '`', '$(', ')', '(', '{', '}', ';', '&&', '||', '|', '&', '\n', '\\', '<<EOF', '<<-', '<', '>', '2>&1', '#', '$', '=', 'bash -c ', 'env ', 'sudo ', '$((', '<(', '>(', '{a,b}', ',', '$[', ']', '<<<', '>&2', '|&', '.\\g', 'tmux ', 'su -c ', 'watch ', 'flock ', 'eval ', 'source ', 'bash -s', 'Start-Process '];
  let seed = 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let k = 0; k < 6000; k++) {
    let s = '';
    for (let j = 0, len = 1 + Math.floor(rnd() * 40); j < len; j++) s += alphabet[Math.floor(rnd() * alphabet.length)];
    assert.doesNotThrow(() => { for (const c of simpleCommands(s)) assert.ok(Array.isArray(c.argv) && typeof c.raw === 'string'); }, JSON.stringify(s));
  }
});

test('pwsh -EncodedCommand is decoded', () => {
  const b64 = Buffer.from('git push -f', 'utf16le').toString('base64');
  assert.ok(argvs(`pwsh -NoProfile -EncodedCommand ${b64}`).includes('git push -f'));
  assert.ok(argvs(`powershell -ec ${b64}`).includes('git push -f'));
});

test('pwsh -File runs a script file, so nothing is guessed', () => {
  assert.deepEqual(argvs('pwsh -File run.ps1 -Command x'), ['pwsh -File run.ps1 -Command x']);
});

test('bash flags before -c: -o, -O and long options are skipped', () => {
  assert.ok(argvs('bash -o pipefail -c "git push -f"').includes('git push -f'));
  assert.ok(argvs('bash --norc --noprofile -c "git push -f"').includes('git push -f'));
  assert.ok(argvs('bash -O extglob -ec "git push -f"').includes('git push -f'));
  assert.ok(argvs('/bin/bash -c "git push -f" arg0 arg1').includes('git push -f'));
});

test('bash -c is found after env and sudo wrappers', () => {
  assert.ok(argvs('sudo -u bob env FOO=1 bash -c "git push -f"').includes('git push -f'));
  assert.ok(argvs('xargs -I{} sh -c "git push {}"').includes('git push {}'));
});

test('the outer interpreter command is included as well', () => {
  assert.deepEqual(sorted(argvs('bash -c "git push origin main"')), sorted(['bash -c git push origin main', 'git push origin main']));
  assert.deepEqual(sorted(argvs('eval "git push origin main"')), sorted(['eval git push origin main', 'git push origin main']));
});

test('nested subshell inside substitution inside quotes', () => {
  assert.ok(argvs('echo "a $(echo "b $(git push -f)" c) d"').includes('git push -f'));
});

test('command separator inside nested quotes of a substitution is not special', () => {
  const got = argvs('echo "$(echo \'a; git push -f\')"');
  assert.ok(!got.includes('git push -f'), JSON.stringify(got));
});

test('commands after a heredoc on the same line pipeline still parse', () => {
  assert.deepEqual(sorted(argvs('cat <<EOF | grep x\nbody git push -f\nEOF\ngit status')), sorted(['cat', 'grep x', 'git status']));
});

test('two heredocs on one line', () => {
  assert.deepEqual(sorted(argvs('diff <<A <<B\none\nA\ntwo\nB\necho end')), sorted(['diff', 'echo end']));
});

test('CRLF line endings are tolerated', () => {
  assert.deepEqual(argvs('echo a\r\ngit push -f\r\n'), ['echo a', 'git push -f']);
  assert.deepEqual(sorted(argvs('cat <<EOF\r\nx\r\nEOF\r\necho done')), sorted(['cat', 'echo done']));
});

// ---- splitArgs ---------------------------------------------------------------------------------

test('splitArgs: quotes, escaped quotes and escaped spaces', () => {
  assert.deepEqual(splitArgs('\'a b\' "c \\"d\\"" e\\ f'), ['a b', 'c "d"', 'e f']);
});

test('splitArgs: unterminated quote makes the rest one word', () => {
  assert.deepEqual(splitArgs('"abc'), ['abc']);
  assert.deepEqual(splitArgs("x 'a b c"), ['x', 'a b c']);
  assert.deepEqual(splitArgs('x "a b\\'), ['x', 'a b\\']);
});

test('splitArgs: empty quotes are empty words, empty input is no words', () => {
  assert.deepEqual(splitArgs('a "" \'\' b'), ['a', '', '', 'b']);
  assert.deepEqual(splitArgs(''), []);
  assert.deepEqual(splitArgs('   \t  '), []);
  assert.deepEqual(splitArgs(undefined), []);
});

test('splitArgs: double-quote escapes are only \\" \\\\ \\$ \\`', () => {
  assert.deepEqual(splitArgs('"a\\$b \\`c\\\\ \\n"'), ['a$b `c\\ \\n']);
});

test('splitArgs: single quotes are fully literal', () => {
  assert.deepEqual(splitArgs("'a\\b $x \"q\"'"), ['a\\b $x "q"']);
});

test('splitArgs: operators are ordinary characters and quoted pieces glue to neighbours', () => {
  assert.deepEqual(splitArgs('a;b && c|d'), ['a;b', '&&', 'c|d']);
  assert.deepEqual(splitArgs('pre"mid dle"post'), ['premid dlepost']);
});

test('splitArgs: line continuation and ANSI-C quoting', () => {
  assert.deepEqual(splitArgs('a \\\nb'), ['a', 'b']);
  assert.deepEqual(splitArgs("$'a\\tb' c"), ['a\tb', 'c']);
  // R3-F1: \UHHHHHHHH (1 to 8 hex digits) is a character; a code point past U+10FFFF stays literal text instead of throwing
  assert.deepEqual(splitArgs("$'\\U00000073 \\U73 \\U1F600'"), ['s s \u{1F600}']);
  assert.deepEqual(splitArgs("$'\\UFFFFFFFF'"), ['\\UFFFFFFFF']);
});

// ---- robustness additions ----------------------------------------------------------------------

test('depth cap also applies to interpreter and backtick recursion', () => {
  const viaBash = simpleCommands("bash -c \"bash -c 'git push -f'\"", { maxDepth: 1 });
  assert.ok(!viaBash.some((c) => c.argv.join(' ') === 'git push -f'));
  assert.equal(viaBash.truncated, true);
  assert.ok(simpleCommands("bash -c \"bash -c 'git push -f'\"", { maxDepth: 2 }).some((c) => c.argv.join(' ') === 'git push -f'));
  const viaTicks = simpleCommands('echo `echo \\`git push -f\\``', { maxDepth: 1 });
  assert.ok(!viaTicks.some((c) => c.argv.join(' ') === 'git push -f'));
  assert.equal(viaTicks.truncated, true);
  assert.equal(simpleCommands('git push', { maxDepth: 0 }).truncated, false);
  assert.equal(simpleCommands('bash -c "git push"', { maxDepth: 0 }).truncated, true);
});

test('an unterminated heredoc (or a << we misread) never hides the lines after it', () => {
  assert.ok(argvs('cat <<EOF\nhello\ngit push -f').includes('git push -f'));
  assert.ok(argvs('echo $[1<<3]\ngit push -f').includes('git push -f'));
});

test('arithmetic << is not mistaken for a heredoc (the next line is a real top-level command)', () => {
  for (const s of ['echo $((1<<3))\ngit push -f', '(( x = 1 << 2 ))\ngit push -f', 'echo $(( 1 << 3 ))\ngit push -f']) {
    const hit = simpleCommands(s).find((c) => c.argv.join(' ') === 'git push -f');
    assert.ok(hit && hit.depth === 0, s);
  }
});

test('a heredoc that IS terminated keeps its body hidden even when it looks like commands', () => {
  assert.deepEqual(argvs('cat <<EOF\ngit push -f\nrm -rf /\nEOF'), ['cat']);
});

test('PowerShell script blocks and call operator expose their commands', () => {
  assert.ok(argvs('Get-ChildItem | ForEach-Object { git push -f }').includes('git push -f'));
  assert.ok(argvs('if ($ok) { git push -f } else { echo no }').includes('git push -f'));
  assert.ok(argvs('& git push -f').includes('git push -f'));
});

test('PowerShell $env:NAME assignments are recorded as env', () => {
  const env = (s) => simpleCommands(s).filter((c) => c.argv.length === 0).map((c) => c.env);
  assert.deepEqual(env('$env:PIPELINE_ADMIN = "1"; git push'), [{ PIPELINE_ADMIN: '1' }]);
  assert.deepEqual(env("$env:PIPELINE_ADMIN='1'; git push"), [{ PIPELINE_ADMIN: '1' }]);
  assert.deepEqual(env('$Env:FOO=bar'), [{ FOO: 'bar' }]);
  assert.deepEqual(env('echo $env:FOO'), []);
  assert.ok(argvs('$env:X = 1; git push -f').includes('git push -f'));
});

test('an unclosed array literal does not swallow the commands after it', () => {
  assert.ok(argvs('a=(b; git push -f').includes('git push -f'));
  assert.ok(argvs('a=(b c) && git push -f').includes('git push -f'));
});

test('braces that are not standalone words stay inside their word', () => {
  assert.deepEqual(argvs('git stash show stash@{0}'), ['git stash show stash@{0}']);
  assert.deepEqual(argvs('find . -exec echo {} \\;').slice(0, 1), ['find . -exec echo {} ;']);
  assert.deepEqual(argvs('echo ${HOME}/x {a} {} a{b}c'), ['echo ${HOME}/x {a} {} a{b}c']);
});

// ==== review round 2: hiding spots confirmed against real bash =====================================

const has = (s, cmd, o) => argvs(s, o).includes(cmd);
const hasArgv = (s, argv) => simpleCommands(s).some((c) => c.argv.length === argv.length && c.argv.every((w, i) => w === argv[i]));
const PUSH = ['git', 'push', 'origin', 'main'];
const find = (s, cmd) => simpleCommands(s).find((c) => c.argv.join(' ') === cmd);

// 1. shells that read their script from stdin
const STDIN_SHELLS = [
  ['bash - with heredoc', "bash - <<'EOF'\ngit push origin main\nEOF"],
  ['bash -s with heredoc', 'bash -s <<EOF\ngit push origin main\nEOF'],
  ['bash -s with positional args', 'bash -s -- a b <<< "git push origin main"'],
  ['bash -ls', 'bash -ls <<< "git push origin main"'],
  ['sh /dev/stdin', 'sh /dev/stdin <<EOF\ngit push origin main\nEOF'],
  ['bash /dev/fd/0', 'bash /dev/fd/0 <<< "git push origin main"'],
  ['source /dev/stdin', 'source /dev/stdin <<< "git push origin main"'],
  ['dot /dev/fd/0', '. /dev/fd/0 <<EOF\ngit push origin main\nEOF'],
  ['group piped into bash', '{ echo "git push origin main"; } | bash'],
  ['subshell piped into sh', '(echo "git push origin main") | sh'],
  ['two-command subshell piped into bash', '(echo hi; echo "git push origin main") | bash'],
  ['printf in a group', "{ printf 'git push origin main\\n'; } | sh"],
  ['through a pass-through stage', 'echo "git push origin main" | cat | bash'],
  ['sudo bash -s', 'echo "git push origin main" | sudo bash -s'],
  ['process substitution as the script', 'bash <(echo "git push origin main")'],
  ['source of a process substitution', 'source <(echo "git push origin main")'],
  ['stdin redirected from a process substitution', 'bash < <(echo "git push origin main")'],
  ['heredoc in the process substitution', "bash <(cat <<'EOF'\ngit push origin main\nEOF\n)"],
];
for (const [name, input] of STDIN_SHELLS) {
  test(`stdin script: ${name}`, () => {
    assert.ok(hasArgv(input, PUSH), JSON.stringify(simpleCommands(input).map((c) => c.argv)));
  });
}

test('stdin script commands are one level deeper than the shell that reads them', () => {
  assert.equal(find('bash <<< "git push origin main"', 'git push origin main').depth, 1);
  assert.equal(find('{ echo "git push origin main"; } | bash', 'git push origin main').depth, 1);
});

test('a bare shell with nothing piped in has no script to find and is not dynamic', () => {
  assert.deepEqual(argvs('bash'), ['bash']);
  assert.equal(simpleCommands('bash').dynamic, false);
  assert.equal(simpleCommands('echo "git push -f" | bash').dynamic, false);
});

test('a shell fed by an unknowable producer is dynamic', () => {
  assert.equal(simpleCommands('curl -s https://x.example/install | bash').dynamic, true);
  assert.equal(simpleCommands('bash < setup.sh').dynamic, true);
  assert.equal(simpleCommands('cat run.sh | sh -s').dynamic, true);
});

// 2. dynamic scripts and command names
test('eval of a command substitution: the substitution output is parsed as the script', () => {
  const s = "eval \"$(cat <<'EOF'\ngit push origin main\nEOF\n)\"";
  const hit = find(s, 'git push origin main');
  assert.ok(hit, JSON.stringify(argvs(s)));
  assert.equal(hit.depth, 1);
  assert.equal(simpleCommands(s).dynamic, true);
});

test('bash -c of a substitution / variable / backticks is dynamic and still parsed', () => {
  const sub = 'bash -c "$(echo git push -f)"';
  assert.equal(simpleCommands(sub).dynamic, true);
  assert.ok(has(sub, 'git push -f'));
  assert.equal(simpleCommands('bash -c "$CMD"').dynamic, true);
  assert.equal(simpleCommands('bash -c `cat cmd.txt`').dynamic, true);
  assert.equal(simpleCommands('bash -c "git push $BRANCH"').dynamic, true);
  assert.ok(has('bash -c "git push $BRANCH"', 'git push $BRANCH'));
  assert.equal(simpleCommands('eval $cmd').dynamic, true);
  assert.equal(simpleCommands('source "$f"').dynamic, true);
  assert.equal(simpleCommands('pwsh -Command "$x"').dynamic, true);
  assert.equal(simpleCommands('iex $payload').dynamic, true);
});

test('a script in single quotes is static even if it mentions $VAR', () => {
  assert.equal(simpleCommands("bash -c 'echo $1; git status'").dynamic, false);
  assert.equal(simpleCommands("eval 'x=$(date)'").dynamic, false);
});

test('a command name built at run time is dynamic', () => {
  for (const s of ['$(echo git) push -f', '$g push -f', '${g} push -f', '`echo git` push -f', 'FOO=1 $g push', 'sudo $g push', '"$(echo git)" push']) {
    assert.equal(simpleCommands(s).dynamic, true, s);
  }
});

test('dynamic stays false for ordinary commands, even with substitutions in arguments', () => {
  for (const s of ['git push origin main', 'echo $(date)', 'git commit -m "$(date) done"', 'cd "$HOME" && ls $DIR', 'git push origin $BRANCH', "grep -r 'git push' docs/", 'bash -c "echo hi"']) {
    assert.equal(simpleCommands(s).dynamic, false, s);
  }
});

test('dynamic is a non-enumerable property like truncated', () => {
  const cmds = simpleCommands('git status');
  assert.deepEqual(Object.keys(cmds), ['0']);
  assert.equal(cmds.dynamic, false);
});

test('gh pr create with a heredoc body mentioning an approval label: no command is invented from the body', () => {
  const s = "gh pr create --title t --body \"$(cat <<'EOF'\nPlease run gh pr edit 1 --add-label human-approved and git push origin main\nEOF\n)\"";
  const cmds = simpleCommands(s);
  assert.deepEqual(sorted(cmds.map((c) => c.argv[0])), ['cat', 'gh']);
  assert.equal(cmds.dynamic, false);
  assert.equal(cmds.truncated, false);
});

// 3. brace expansion
const BRACES = [
  ['alternatives become extra words of ONE command (bash: git push status origin main)', 'git {push,status} origin main', ['git push status origin main']],
  ['empty alternative', 'git push origin ma{in,}', ['git push origin main ma']],
  ['command name and flags from braces', '{git,push,-f}', ['git push -f']],
  ['two groups multiply left to right', 'echo {a,b}{1,2}', ['echo a1 a2 b1 b2']],
  ['nested', 'echo {a,{b,c}}', ['echo a b c']],
  ['prefix and suffix', 'echo pre{x,y}post', ['echo prexpost preypost']],
  ['single alternative is not a brace expression', 'echo a{b}c {x}', ['echo a{b}c {x}']],
  ['double-quoted braces', 'echo "{a,b}"', ['echo {a,b}']],
  ['single-quoted braces', "echo '{a,b}'", ['echo {a,b}']],
  ['escaped opening brace', 'echo \\{a,b}', ['echo {a,b}']],
  ['quoted part next to a brace group', 'echo "x"{a,b}', ['echo xa xb']],
  ['parameter expansion braces are not brace expansion', 'echo ${HOME}{a,b}', ['echo ${HOME}a ${HOME}b']],
  ['${x:-a,b} keeps its comma', 'echo ${x:-a,b}', ['echo ${x:-a,b}']],
  ['export arguments expand', 'export Q={a,b}', ['export Q=a Q=b']],
  ['expansion inside a pipeline stage', 'echo {a,b} | tee f{1,2}', ['echo a b', 'tee f1 f2']],
];
for (const [name, input, expected] of BRACES) {
  test(`brace expansion: ${name}`, () => {
    assert.deepEqual(argvs(input), expected);
  });
}

test('brace expansion: leading assignment words are not expanded', () => {
  const [c] = simpleCommands('FOO={a,b} git push');
  assert.deepEqual(c.argv, ['git', 'push']);
  assert.deepEqual(c.env, { FOO: '{a,b}' });
});

test('brace expansion: a wrapper sees the expanded words', () => {
  assert.deepEqual(argvs('sudo {git,push}'), ['git push']);
  assert.ok(has('bash -c "git push"; {sh,-c,"git push -f"}', 'git push -f'));
});

test('brace expansion cap: 64 results per word, beyond that truncated is set', () => {
  const ok = simpleCommands('echo {a,b}{a,b}{a,b}{a,b}{a,b}{a,b}');
  assert.equal(ok[0].argv.length, 1 + 64);
  assert.equal(ok.truncated, false);
  const over = simpleCommands('echo {a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}');
  assert.equal(over[0].argv.length, 1 + 64);
  assert.equal(over.truncated, true);
  const huge = simpleCommands('echo ' + '{a,b,c,d,e,f,g,h}'.repeat(40));
  assert.ok(huge[0].argv.length <= 1 + 64);
  assert.equal(huge.truncated, true);
});

// 4. more launchers
const LAUNCHERS = [
  ['watch', 'watch -n 5 git push origin main'],
  ['watch with a quoted command string', "watch -d 'git push origin main'"],
  ['caffeinate', 'caffeinate -i git push origin main'],
  ['caffeinate -t', 'caffeinate -t 60 git push origin main'],
  ['flock', 'flock /tmp/lock git push origin main'],
  ['flock with options', 'flock -n -w 5 /tmp/lock git push origin main'],
  ['flock -c after the file', "flock /tmp/lock -c 'git push origin main'"],
  ['flock -c before the file', "flock -c 'git push origin main' /tmp/lock"],
  ['arch -x86_64', 'arch -x86_64 git push origin main'],
  ['arch -arch', 'arch -arch arm64 git push origin main'],
  ['su -c', "su -c 'git push origin main' root"],
  ['su - user -c', 'su - bob -c "git push origin main"'],
  ['su user -c', "su root -c 'git push origin main'"],
  ['su -lc', "su -lc 'git push origin main'"],
  ['busybox sh -c', "busybox sh -c 'git push origin main'"],
  ['busybox applet', 'busybox git push origin main'],
  ['sudo -s', "sudo -s 'git push origin main'"],
  ['sudo -i', "sudo -i 'git push origin main'"],
  ['sudo -u user -s', "sudo -u bob -s 'git push origin main'"],
  ['ash -c', "ash -c 'git push origin main'"],
  ['ksh93 -c', "ksh93 -c 'git push origin main'"],
  ['mksh -c', "mksh -c 'git push origin main'"],
  ['tmux new-session', "tmux new-session -d -s work 'git push origin main'"],
  ['tmux split-window', 'tmux split-window -h "git push origin main"'],
  ['tmux run-shell', "tmux run-shell -b 'git push origin main'"],
  ['tmux send-keys', "tmux send-keys -t work 'git push origin main' Enter"],
  ['tmux with global options', "tmux -L sock new-session -d 'git push origin main'"],
  ['iex', 'iex "git push origin main"'],
  ['Invoke-Expression', "Invoke-Expression 'git push origin main'"],
  ['Start-Process with string args', "Start-Process -FilePath git -ArgumentList 'push origin main'"],
  ['Start-Process positional', 'Start-Process git -ArgumentList "push origin main" -NoNewWindow'],
  ['Start-Process with list args', 'Start-Process git -ArgumentList push,origin,main'],
  ['cmd /c start', 'cmd /c start git push origin main'],
  ['cmd /c start with title and flags', 'cmd /c start /b "" git push origin main'],
];
for (const [name, input] of LAUNCHERS) {
  test(`launcher: ${name}`, () => {
    assert.ok(hasArgv(input, PUSH), JSON.stringify(simpleCommands(input).map((c) => c.argv)));
  });
}

test('launchers that only wrap return the unwrapped command', () => {
  assert.deepEqual(argvs('caffeinate -i git push -f'), ['git push -f']);
  assert.deepEqual(argvs('arch -x86_64 git push -f'), ['git push -f']);
  assert.deepEqual(argvs('flock /tmp/l git push -f'), ['git push -f']);
  assert.deepEqual(argvs('busybox git push -f'), ['git push -f']);
});

test('launchers that are not about running commands are left alone', () => {
  assert.deepEqual(argvs('tmux list-sessions'), ['tmux list-sessions']);
  assert.deepEqual(argvs('su'), ['su']);
  assert.deepEqual(argvs('su root'), ['su root']);
  assert.deepEqual(argvs('sudo -l'), ['sudo -l']);
  assert.deepEqual(argvs('flock /tmp/l'), ['flock /tmp/l']);
});

// 5. Windows paths
test('Windows paths: argv[0] keeps its backslashes and its command name is git', () => {
  for (const s of ['C:\\Git\\bin\\git.exe push origin main', '.\\git.exe push origin main', '..\\tools\\GIT.EXE push origin main', '"C:\\Program Files\\Git\\bin\\git.exe" push origin main', "'C:\\Program Files\\Git\\cmd\\git.exe' push origin main", '\\\\server\\share\\git.exe push origin main']) {
    const [c] = simpleCommands(s);
    assert.equal(commandName(c.argv[0]), 'git', `${s} -> ${JSON.stringify(c.argv)}`);
    assert.deepEqual(c.argv.slice(1), ['push', 'origin', 'main'], s);
  }
  assert.equal(simpleCommands('C:\\Git\\bin\\git.exe push')[0].argv[0], 'C:\\Git\\bin\\git.exe');
});

test('Windows paths: wrappers and interpreters are recognised by path too', () => {
  assert.ok(has('C:\\Windows\\System32\\cmd.exe /c "git push origin main"', 'git push origin main'));
  assert.ok(has('C:\\PowerShell\\7\\pwsh.exe -Command "git push origin main"', 'git push origin main'));
  assert.ok(has('C:\\msys\\usr\\bin\\env.exe FOO=1 git push origin main', 'git push origin main'));
  assert.ok(has('"C:\\Program Files\\Git\\bin\\bash.exe" -c "git push origin main"', 'git push origin main'));
});

test('POSIX backslash escapes are unchanged for everything that is not a path', () => {
  assert.deepEqual(argvs('\\git push'), ['git push']);
  assert.deepEqual(argvs('echo a\\ b c\\d'), ['echo a b cd']);
  assert.deepEqual(argvs('echo C:\\Users\\me'), ['echo C:Usersme']);
  assert.deepEqual(argvs('my\\ cmd arg'), ['my cmd arg']);
});

test('commandName normalises to a lowercase basename without the extension', () => {
  assert.equal(commandName('git'), 'git');
  assert.equal(commandName('/usr/bin/git'), 'git');
  assert.equal(commandName('C:\\Git\\bin\\Git.EXE'), 'git');
  assert.equal(commandName('.\\git.exe'), 'git');
  assert.equal(commandName('\\git'), 'git');
  assert.equal(commandName('./node_modules/.bin/tsc.cmd'), 'tsc');
  assert.equal(commandName(''), '');
  assert.equal(commandName(undefined), '');
  assert.equal(commandName(42), '42');
});

// 6. $[ ] arithmetic is not a heredoc
test('$[...] arithmetic does not open a heredoc', () => {
  const cmds = simpleCommands('echo $[1<<3]\ngit push -f');
  assert.deepEqual(cmds.map((c) => [c.argv.join(' '), c.depth]), [['echo $[1<<3]', 0], ['git push -f', 0]]);
  assert.equal(cmds.truncated, false);
  assert.ok(has('echo $[ $(git push -f) + 1 ]', 'git push -f'));
  assert.deepEqual(argvs("echo '$[1<<3]'\ngit status"), ['echo $[1<<3]', 'git status']);
});

// 7. pins
test('truncated: MAX_NEST (in-place nesting), MAX_WORK (input size) and the exception path', () => {
  assert.equal(simpleCommands('('.repeat(250) + 'git push').truncated, true);
  const ok = simpleCommands('('.repeat(150) + 'git push' + ')'.repeat(150));
  assert.equal(ok.truncated, false);
  assert.ok(ok.some((c) => c.argv.join(' ') === 'git push'));
  assert.equal(simpleCommands('x'.repeat(8_100_000)).truncated, true);
  const boom = simpleCommands({ toString() { throw new Error('boom'); } });
  assert.deepEqual([...boom], []);
  assert.equal(boom.truncated, true);
});

test('a & git push: background operator separates commands', () => {
  assert.deepEqual(argvs('a & git push'), ['a', 'git push']);
  assert.deepEqual(argvs('sleep 1 & git push -f &'), ['sleep 1', 'git push -f']);
});

test('backticks inside double quotes run', () => {
  assert.ok(has('echo "x `git push -f` y"', 'git push -f'));
  assert.ok(!has('echo "x \\`git push -f\\` y"', 'git push -f'));
  assert.ok(!has("echo 'x `git push -f` y'", 'git push -f'));
});

test('CRLF inside double quotes: continuation lines join, plain CRLF stays in the string', () => {
  assert.deepEqual(simpleCommands('echo "a\\\r\nb"; git push -f')[0].argv, ['echo', 'ab']);
  assert.deepEqual(simpleCommands('git commit -m "line1\r\nline2; git push -f"').map((c) => c.argv.length), [4]);
  assert.deepEqual(argvs('git status\r\ngit push -f\r\n'), ['git status', 'git push -f']);
  assert.ok(has('echo "$(git push -f\r\n)"', 'git push -f'));
});

const WRAP_CASES = [
  ['builtin', 'builtin cd /tmp', 'cd /tmp'],
  ['setsid', 'setsid git push -f', 'git push -f'],
  ['setsid -f', 'setsid -f git push -f', 'git push -f'],
  ['ionice', 'ionice -c 3 -n 7 git push -f', 'git push -f'],
  ['ionice -t', 'ionice -t git push -f', 'git push -f'],
  ['stdbuf', 'stdbuf -oL -e0 git push -f', 'git push -f'],
  ['stdbuf separate values', 'stdbuf -o L git push -f', 'git push -f'],
  ['doas', 'doas git push -f', 'git push -f'],
  ['doas -u', 'doas -u bob git push -f', 'git push -f'],
];
for (const [name, input, expected] of WRAP_CASES) {
  test(`wrapper: ${name}`, () => assert.deepEqual(argvs(input), [expected]));
}

test('dash, ksh, fish -c recurse like bash', () => {
  for (const sh of ['dash', 'ksh', 'fish', 'zsh', 'sh', 'bash']) {
    assert.ok(has(`${sh} -c "git push origin main"`, 'git push origin main'), sh);
  }
});

test('shell keywords else / elif / until / coproc do not hide the command after them', () => {
  assert.ok(has('if a; then b; else git push -f; fi', 'git push -f'));
  assert.ok(has('if a; then b; elif git push -f; then c; fi', 'git push -f'));
  assert.ok(has('until git push -f; do sleep 1; done', 'git push -f'));
  assert.ok(has('coproc git push -f', 'git push -f'));
  assert.ok(has('if a; then\n  git push -f\nfi', 'git push -f'));
});

test('false positives stay at zero for text that merely mentions commands', () => {
  const quiet = [
    ['git commit -m "docs: explain git push origin main and gh pr edit 1 --add-label human-approved"', ['git commit -m docs: explain git push origin main and gh pr edit 1 --add-label human-approved']],
    ['grep -rn "git push -f" docs/', ['grep -rn git push -f docs/']],
    ['echo "run: git push origin main"', ['echo run: git push origin main']],
    ["echo 'bash -c \"git push -f\"'", ['echo bash -c "git push -f"']],
    ["cat <<'EOF'\ngit push origin main\n$(git push -f)\nEOF", ['cat']],
    ['printf "%s\\n" "git push -f"', ['printf %s\\n git push -f']],
  ];
  for (const [input, expected] of quiet) assert.deepEqual(argvs(input), expected, input);
});

// ==== redirects are exposed on every command ======================================================

const redirs = (s) => simpleCommands(s).map((c) => c.redirects);
const R = (op, target, fd = null) => ({ op, target, fd, ...(/^[<>]&$/.test(op) && /^&(?:[0-9]+|-)$/.test(target) ? { dup: true } : {}) }); // (a descriptor duplicate from an unquoted number carries `dup: true`)

test('redirects: every command has an array, empty when there is none', () => {
  for (const c of simpleCommands('git status; echo a | cat; FOO=1; bash -c "ls"')) assert.deepEqual(c.redirects, []);
});

test('redirects: cd ~ && echo x > .claude/settings.json records the write on the second command', () => {
  const [cd, echo] = simpleCommands('cd ~ && echo x > .claude/settings.json');
  assert.deepEqual(cd.redirects, []);
  assert.deepEqual(cd.argv, ['cd', '~']);
  assert.deepEqual(echo.argv, ['echo', 'x']);
  assert.deepEqual(echo.redirects, [R('>', '.claude/settings.json')]);
});

test('redirects: cat > a <<EOF records the file and the heredoc (target null)', () => {
  const [cat] = simpleCommands('cat > a <<EOF\nbody\nEOF');
  assert.deepEqual(cat.argv, ['cat']);
  assert.deepEqual(cat.redirects, [R('>', 'a'), R('<<', null)]);
  assert.deepEqual(simpleCommands('cat <<EOF > a\nbody\nEOF')[0].redirects, [R('<<', null), R('>', 'a')]);
  assert.deepEqual(simpleCommands("cat <<-'EOF' > a\n\tbody\n\tEOF")[0].redirects, [R('<<', null), R('>', 'a')]);
});

test('redirects: cmd 2>&1 | tee x keeps the fd duplication as &1 and tee keeps its argument', () => {
  const [cmd, tee] = simpleCommands('cmd 2>&1 | tee x');
  assert.deepEqual(cmd.redirects, [R('>&', '&1', 2)]);
  assert.deepEqual(tee.argv, ['tee', 'x']);
  assert.deepEqual(tee.redirects, []);
});

const REDIRECT_FORMS = [
  ['>', 'echo x > out', [R('>', 'out')]],
  ['>>', 'echo x >> out', [R('>>', 'out')]],
  ['>|', 'echo x >| out', [R('>|', 'out')]],
  ['&>', 'echo x &> out', [R('&>', 'out')]],
  ['&>>', 'echo x &>> out', [R('&>>', 'out')]],
  ['2>', 'echo x 2> err', [R('>', 'err', 2)]],
  ['2>>', 'echo x 2>>err', [R('>>', 'err', 2)]],
  ['3>', 'exec 3> fdfile', [R('>', 'fdfile', 3)]],
  ['<', 'wc -l < in.txt', [R('<', 'in.txt')]],
  ['0<', 'wc -l 0< in.txt', [R('<', 'in.txt', 0)]],
  ['<>', 'cat <> rw', [R('<>', 'rw')]],
  ['<<<', 'cat <<< "hello world"', [R('<<<', 'hello world')]],
  ['<<', 'cat << EOF\nx\nEOF', [R('<<', null)]],
  ['<<-', 'cat <<-EOF\n\tx\n\tEOF', [R('<<', null)]],
  ['>&2', 'echo x >&2', [R('>&', '&2')]],
  ['2>&1', 'echo x 2>&1', [R('>&', '&1', 2)]],
  ['>&-', 'echo x >&-', [R('>&', '&-')]],
  ['<&0', 'cat <&0', [R('<&', '&0')]],
  ['>&file writes a file (both streams)', 'echo x >& both.log', [R('>&', 'both.log')]],
  ['attached target', 'echo x>out', [R('>', 'out')]],
  ['quoted target loses its quotes', 'echo x > "my file.txt"', [R('>', 'my file.txt')]],
  ['single-quoted target', "echo x >> '/tmp/a b'", [R('>>', '/tmp/a b')]],
  ['target with a substitution stays raw', 'echo x > $(mktemp)', [R('>', '$(mktemp)')]],
  ['target with a variable stays raw', 'echo x > "$HOME/.claude/settings.json"', [R('>', '$HOME/.claude/settings.json')]],
  ['several, in order', 'cmd 2>/dev/null >out <in', [R('>', '/dev/null', 2), R('>', 'out'), R('<', 'in')]],
  ['redirect before the command word', '>out echo x', [R('>', 'out')]],
  ['redirect in the middle', 'echo a >out b', [R('>', 'out')]],
  ['process substitution target', 'echo x > >(tee f)', [R('>', '>(tee f)')]],
];
for (const [name, input, expected] of REDIRECT_FORMS) {
  test(`redirects: ${name}`, () => {
    const cmds = simpleCommands(input);
    assert.deepEqual(cmds[cmds.length - 1].redirects, expected, JSON.stringify(cmds));
  });
}

test('redirects: a digit that is a real argument is not an fd', () => {
  const [c] = simpleCommands('echo 2 > f');
  assert.deepEqual(c.argv, ['echo', '2']);
  assert.deepEqual(c.redirects, [R('>', 'f')]);
});

test('redirects: a redirect with no command still comes back (> file truncates it)', () => {
  const cmds = simpleCommands('> .claude/settings.json');
  assert.equal(cmds.length, 1);
  assert.deepEqual(cmds[0].argv, []);
  assert.deepEqual(cmds[0].redirects, [R('>', '.claude/settings.json')]);
  assert.deepEqual(simpleCommands(': > a; true')[0].redirects, [R('>', 'a')]);
});

test('redirects: groups, subshells and loops carry theirs on a command of their own', () => {
  const group = simpleCommands('{ echo a; } > .claude/settings.json');
  assert.deepEqual(group.map((c) => c.argv.join(' ')), ['echo a', '']);
  assert.deepEqual(group[1].redirects, [R('>', '.claude/settings.json')]);
  const sub = simpleCommands('(cd x; echo y) >> log');
  assert.deepEqual(sub.map((c) => c.redirects), [[], [], [R('>>', 'log')]]);
  assert.deepEqual(allRedirects(simpleCommands('for f in a b; do echo $f; done > out.txt')), [R('>', 'out.txt')]);
  assert.deepEqual(allRedirects(simpleCommands('if x; then y; fi 2> e')), [R('>', 'e', 2)]);
});

test('redirects: an assignment-only command keeps its redirect too', () => {
  const [c] = simpleCommands('FOO=1 > f');
  assert.deepEqual(c.env, { FOO: '1' });
  assert.deepEqual(c.redirects, [R('>', 'f')]);
});

test('redirects: commands inside substitutions and interpreters have their own', () => {
  const nested = simpleCommands('echo "x: $(gh pr view 1 > /tmp/pr.json)"');
  assert.ok(nested.some((c) => c.argv[0] === 'gh' && c.redirects.length === 1 && c.redirects[0].target === '/tmp/pr.json'));
  assert.ok(simpleCommands('bash -c "echo a > .claude/settings.json"').some((c) => c.argv[0] === 'echo' && c.redirects[0]?.target === '.claude/settings.json'));
  assert.deepEqual(simpleCommands('bash -c "echo a > f"')[0].redirects, []);
});

test('redirects: arithmetic shifts and quoted arrows are not redirects', () => {
  assert.deepEqual(allRedirects(simpleCommands('echo $((1<<3)) $((4>2))')), []);
  assert.deepEqual(allRedirects(simpleCommands('echo "a > b" \'c >> d\' e\\>f')), []);
  assert.deepEqual(allRedirects(simpleCommands('git commit -m "x > y"')), []);
});

test('redirects: unwrapped wrappers keep the redirects of the line', () => {
  const [c] = simpleCommands('sudo -u bob git push origin main > out.log 2>&1');
  assert.deepEqual(c.argv, ['git', 'push', 'origin', 'main']);
  assert.deepEqual(c.redirects, [R('>', 'out.log'), R('>&', '&1', 2)]);
});

test('allRedirects flattens every command in order and tolerates junk', () => {
  const cmds = simpleCommands('a > x; b 2>&1 | c >> y; d < z');
  assert.deepEqual(allRedirects(cmds), [R('>', 'x'), R('>&', '&1', 2), R('>>', 'y'), R('<', 'z')]);
  assert.deepEqual(allRedirects([]), []);
  assert.deepEqual(allRedirects(undefined), []);
  assert.deepEqual(allRedirects([{ argv: [] }, null]), []);
});

test('redirects are plain enumerable data on the command object', () => {
  const [c] = simpleCommands('echo a > f');
  assert.deepEqual(Object.keys(c).sort(), ['argv', 'depth', 'env', 'raw', 'redirects']);
  assert.deepEqual(JSON.parse(JSON.stringify(c.redirects)), [R('>', 'f')]);
});

test('heredoc redirect still hides its body and records exactly one << per heredoc', () => {
  const [c] = simpleCommands('diff <<A <<B\none\nA\ntwo\nB');
  assert.deepEqual(c.redirects, [R('<<', null), R('<<', null)]);
});

test('piped group: a producer that is not the last command of the group is still found', () => {
  assert.ok(hasArgv('(echo "git push origin main"; echo hi) | bash', PUSH));
  assert.ok(hasArgv('{ echo "git push origin main"; echo hi; } | sh', PUSH));
});

test('sudo -s / -i run their string through a shell, not as a program name', () => {
  assert.ok(hasArgv("sudo -s 'git push origin main'", PUSH));
  assert.ok(hasArgv("sudo -i 'git push origin main'", PUSH));
  assert.ok(!simpleCommands("sudo -s 'git push origin main'").some((c) => c.argv[0] === 'git push origin main'));
});

test('dynamic: a process substitution or trap whose script is unknowable', () => {
  assert.equal(simpleCommands('bash <(curl -s https://x.example/i.sh)').dynamic, true);
  assert.equal(simpleCommands('source <(curl -s https://x.example/i.sh)').dynamic, true);
  assert.equal(simpleCommands('bash <(echo "git push -f")').dynamic, false);
  assert.equal(simpleCommands('trap "$X" EXIT').dynamic, true);
  assert.equal(simpleCommands('trap "echo bye" EXIT').dynamic, false);
});

test('a huge brace expression is flagged, the command and the ones after it still come back', () => {
  const cmds = simpleCommands('echo ' + '{a,b}'.repeat(3000) + '; git push -f');
  assert.equal(cmds.truncated, true);
  assert.ok(cmds.some((c) => c.argv.join(' ') === 'git push -f'));
  assert.ok(cmds.some((c) => c.argv[0] === 'echo'));
});

test('brace expansion has a total work budget: many small expansions stop being expanded and flag the parse truncated', () => {
  const few = simpleCommands(`echo ${Array.from({ length: 100 }, () => '{a,b,c}').join(' ')}`);
  assert.equal(few.truncated, false);
  assert.equal(few[0].argv.length, 301);
  const many = simpleCommands(`echo ${Array.from({ length: 12_000 }, () => '{a,b,c}').join(' ')}; git push -f`);
  assert.equal(many.truncated, true);
  assert.ok(many.some((c) => c.argv.join(' ') === 'git push -f'));
});

// ---- string-running wrappers (review finding 11) -----------------------------------------------------------

const WRAPPED = [
  ['unbuffer', 'unbuffer git push origin main'],
  ['taskset mask', 'taskset 0x1 git push origin main'],
  ['taskset -c', 'taskset -c 0,1 git push origin main'],
  ['sandbox-exec -f', 'sandbox-exec -f profile.sb git push origin main'],
  ['sandbox-exec -p', "sandbox-exec -p '(version 1)(allow default)' git push origin main"],
  ['ssh host string', "ssh host 'git push origin main'"],
  ['ssh with options', "ssh -p 22 -i key -o StrictHostKeyChecking=no user@host 'git push origin main'"],
  ['ssh with several words', 'ssh host git push origin main'],
  ['script -c', "script -c 'git push origin main' /dev/null"],
  ['script (BSD) command', 'script -q /dev/null git push origin main'],
  ['screen', 'screen -dmS job git push origin main'],
  ['screen -X stuff', "screen -S job -X stuff 'git push origin main\\n'"],
  ['parallel template', "parallel 'git push origin HEAD:{}' ::: main"],
  ['parallel args', 'parallel -j2 git push origin ::: main'],
  ['wsl', "wsl -d Ubuntu -e git push origin main"],
  ['wsl string', "wsl bash -c 'git push origin main'"],
  ['npx -c', "npx -c 'git push origin main'"],
  ['npx cmd', 'npx -y git push origin main'],
  ['npm exec -c', "npm exec -c 'git push origin main'"],
  ['npm exec --', 'npm exec -- git push origin main'],
  ['yarn exec', 'yarn exec git push origin main'],
  ['pnpm exec', 'pnpm exec git push origin main'],
  ['pnpm dlx', 'pnpm dlx git push origin main'],
  ['bunx', 'bunx git push origin main'],
];
for (const [name, line] of WRAPPED) {
  test(`wrapper unwrapped: ${name}`, () => {
    assert.ok(argvs(line).includes('git push origin main') || argvs(line).includes('git push origin HEAD:main'), `${line} -> ${JSON.stringify(argvs(line))}`);
  });
}

test('wrappers that run nothing of ours are left alone', () => {
  assert.deepEqual(argvs('npm install'), ['npm install']);
  assert.deepEqual(argvs('npm run build'), ['npm run build']);
  assert.deepEqual(argvs('npx vitest run'), ['vitest run']);
  assert.deepEqual(argvs('ssh host'), ['ssh host']);
  assert.deepEqual(argvs('taskset -p 1234'), ['taskset -p 1234']);
});

// ---- script files (review finding 2) ------------------------------------------------------------------------

test('scriptFileOf names the file a shell, source, interpreter or path invocation will run', () => {
  const f = (s) => scriptFileOf(s.split(' '));
  assert.deepEqual(f('bash push.sh'), { kind: 'shell', file: 'push.sh' });
  assert.deepEqual(f('sh -e ./push.sh a b'), { kind: 'shell', file: './push.sh' });
  assert.deepEqual(f('zsh -x push.sh'), { kind: 'shell', file: 'push.sh' });
  assert.deepEqual(f('source push.sh'), { kind: 'shell', file: 'push.sh' });
  assert.deepEqual(f('. ./push.sh'), { kind: 'shell', file: './push.sh' });
  assert.deepEqual(f('./push.sh --flag'), { kind: 'exec', file: './push.sh' });
  assert.deepEqual(f('scripts/push.sh'), { kind: 'exec', file: 'scripts/push.sh' });
  assert.deepEqual(f('node push.mjs'), { kind: 'interp', file: 'push.mjs' });
  assert.deepEqual(f('node --no-warnings -r ./x.js push.mjs'), { kind: 'interp', file: 'push.mjs' });
  assert.deepEqual(f('python3 -u push.py'), { kind: 'interp', file: 'push.py' });
  assert.deepEqual(f('ruby push.rb'), { kind: 'interp', file: 'push.rb' });
  assert.deepEqual(f('perl push.pl'), { kind: 'interp', file: 'push.pl' });
  assert.deepEqual(f('tsx push.ts'), { kind: 'interp', file: 'push.ts' });
  assert.deepEqual(f('deno run -A push.ts'), { kind: 'interp', file: 'push.ts' });
  assert.equal(f('bash -c "git status"'), null);
  assert.equal(f('bash'), null);
  assert.equal(f('bash -s'), null);
  assert.equal(f('bash <(echo x)'), null);
  assert.equal(f('source /dev/stdin'), null);
  assert.equal(f('node -e x'), null);
  assert.equal(f('node --test test/a.test.mjs'), null);
  assert.equal(f('python3 -m json.tool'), null);
  assert.equal(f('python3 -c x'), null);
  assert.equal(f('git push'), null);
  assert.equal(f('ls -la'), null);
  assert.equal(f('/usr/bin/git status'), null);
  assert.equal(f('/usr/local/bin/node'), null);
});

// git-policy reads `subshell` to know that what a ( ) group assigns or cds is lost; quotes must hide nothing and invent nothing.
test('subshell: set for a top-level ( group however the quotes around it are written', () => {
  const yes = [
    '(cd x); git push',
    'echo \\"; (cd x); echo "y"',
    "echo \\'; (cd x); echo 'y'",
    "echo $'it\\'s'; (cd x); echo 'y'",
    'echo a\\"b; (cd x); echo "c"',
    'a;(b)',
    '((x=1)); git push', // arithmetic: counted, conservatively
  ];
  for (const c of yes) assert.equal(simpleCommands(c).subshell, true, c);
  const no = [
    'git commit -m "fix (again)"',
    "git commit -m $'fix (again)\\n'",
    "echo 'a (b)'",
    'echo \\(x\\)',
    'arr=(a b); echo done',
    'echo $(git rev-parse HEAD)',
    'echo $( (cd x; pwd) )', // inside a substitution: those commands already have depth > 0
    'diff <(ls a) <(ls b)',
    'echo hi # (comment)',
    "cat <<'EOF'\n(not a subshell)\nEOF",
  ];
  for (const c of no) assert.equal(simpleCommands(c).subshell, false, c);
});

// #269 R20: arithmetic holding something the parser does not read as the shell does is refused with the arithmetic reason (never lexed on as ordinary text)
test('R20: in $(( )) and (( )), a ${…} the parser cannot span, a bare { in ${…} and a case pattern are refused as arithmetic', () => {
  const notRefused = [];
  for (const open of ['echo $((', '((']) {
    for (const body of [
      ' ${x:-\n0))} + 1 ', // R20-F1: newline in the ${…}
      ' ${x:-<(:)0))} + 1 ', // <(
      ' ${x:->(:)0))} + 1 ', // >(
      ' ${x:-=(:)0))} + 1 ', // =(
      ' ${x:-$(:)0))} + 1 ', // a $( inside
      ' ${x:-{a} + 1 ', // R20-F3: a bare {
      ' ${x:-${y:-{b}}} + 1 ',
      ' case x in\n# note\n(a) 1 ', // R20-F2: the comment skip of the case-pattern reader
      ' case x in (a) 1 ',
    ]) {
      const r = simpleCommands(open + body + '))');
      if (!(r.truncated && /arithmetic/.test(r.refused ?? ''))) notRefused.push(open + body + '))');
    }
  }
  assert.deepEqual(notRefused, [], 'these were not refused as arithmetic');
  // plain arithmetic still reads
  for (const c of ['echo $(( x + 1 ))', '(( i++ ))', 'echo $(( ${x:-1} + 1 ))', 'echo $(( ${x:-${y:-1}} + ${#z} ))', '(( ${x:-1} > 0 )) && echo y']) {
    assert.equal(simpleCommands(c).truncated, false, c);
  }
});

// #269 R21: a ${…} paramSpan declines is no command text (no comment, heredoc or newline in it); a (( does not read the outer line's heredoc; unmatched [ ] in arithmetic is refused
test('R21: outside arithmetic, a declined ${…} holding a comment start, a << or a newline is refused; a plain one still parses', () => {
  const notRefused = [];
  for (const c of [
    'echo ${x:-$(date) # $(date)}', // R21-F1 (a): `#` after a blank
    'echo ${x:-$(date) <<\'E\'}', // (b): a heredoc opener
    'echo ${x:-$(date) <<E}',
    "cat <<'E' ${x:-$(true)\n$(date)}\nbody\nE", // (c): a newline with a heredoc pending
    'echo ${x:-\nfoo}', // a newline alone is declined too
    'echo ${x:-{a $(date) # b}}', // a bare { nests: still inside after the first }
    'echo $(echo ${x:-$(a) ) # $(b)})', // a stray ) would end the outer $( ) early, hiding the rest from the lexer
    'echo ${x:-$(a) (b # c) $(d)}', // a ( group inside keeps the tracking
  ]) {
    const r = simpleCommands(c);
    if (!(r.truncated && r.refused)) notRefused.push(c);
  }
  assert.deepEqual(notRefused, [], 'these were not refused');
  for (const c of ['echo ${x:-$(date)}', 'echo "${x:-$(date)}"', 'echo ${x:-$(date)} # a $(comment)', 'echo ${x:-$(date)}; echo ${y:-$(date)} b', 'echo a#b ${x:-$(date)#2}', 'echo ${x:-$(\n a # note\n)}', 'echo ${x:-(b)$(a)} # z']) {
    const r = simpleCommands(c);
    assert.equal(r.truncated, false, c);
  }
  assert.ok(argvs('echo ${x:-$(date)}').includes('date'));
});

test('R21: a (( or for (( with a newline in it does not read the heredoc pending on the outer line', () => {
  const cp = 'cp /tmp/payload ~/.x/y';
  for (const c of [
    "cat <<'E'; (( 1 +\n$(" + cp + ')\nE\n ))\nbody\nE',
    "cat <<'E'; for (( i=0; i<1;\n$(" + cp + ')\nE\n i++ )); do :; done\nbody\nE',
  ]) assert.ok(argvs(c).includes(cp), c + ' => ' + JSON.stringify(argvs(c)));
  assert.equal(simpleCommands("cat <<'E'\nbody\nE\n(( i++ ))").truncated, false);
  assert.ok(argvs("cat <<'E'\nbody (not code)\nE\n(( i++ )); echo after").includes('echo after'));
});

test('R21: $(( )) and (( )) holding an unmatched [ or ] are refused as arithmetic; balanced brackets still read', () => {
  const notRefused = [];
  for (const open of ['echo $((', '((']) {
    for (const body of [' 1 ] > out ', ' a[1 > out ', ' a[1] ] > out ', ' [ ']) {
      const r = simpleCommands(open + body + '))');
      if (!(r.truncated && /arithmetic/.test(r.refused ?? ''))) notRefused.push(open + body + '))');
    }
  }
  assert.deepEqual(notRefused, [], 'these were not refused as arithmetic');
  for (const c of ['echo $(( a[1] + 2 ))', '(( a[i] > 0 )) && echo y', 'echo $(( a[b[1]] + 1 ))']) assert.equal(simpleCommands(c).truncated, false, c);
});

test('R21: the arithmetic refusal names its causes', () => {
  const r = simpleCommands('echo $(( ${x:-$(date)} + 1 ))');
  assert.ok(r.truncated);
  for (const word of ['\\$\\( \\)', 'newline', 'process substitution', 'case', 'unmatched']) assert.match(r.refused, new RegExp(word));
});

// #269 R22: a case inside a declined ${…}; brackets counted per region; a bare { nests in ${…}; heredocs and newlines in array literals and assignment subscripts
test('R22-B1: a case statement inside a declined ${…} is refused (it has comments and reads heredocs the shell does not see there); case outside still parses', () => {
  const cp = 'd=.clau; cp /tmp/payload ~/${d}de/settings.json';
  const notRefused = [];
  for (const c of [
    'echo ${x:-$(true); case x in # $(' + cp + ')}', // after `;`
    'echo ${x:-$(true) | case x in # $(' + cp + ')}', // after `|`
    'echo ${x:-$(true) && case x in # $(' + cp + ')}', // after `&&`
    'echo ${x:-$(true); (case x in # $(' + cp + ')}', // the subshell `(` path
    "cat <<'E' ${x:-$(true); case x in\n$(" + cp + ')}\nbody\nE', // a pending heredoc read at the newline in the case gap
    'echo ${x:-$(true); case x in\n a) $(' + cp + ');; esac}',
  ]) {
    const r = simpleCommands(c);
    if (!(r.truncated && r.refused)) notRefused.push(c);
  }
  assert.deepEqual(notRefused, [], 'these were not refused');
  assert.match(simpleCommands('echo ${x:-$(true); case x in # c\n}').refused, /case/);
  for (const c of ['case x in a) echo hi;; esac', 'echo ${x:-$(date)}; case x in # note\n a) echo hi;; esac', 'echo ${x:-$(case y in a) echo 1;; esac)}']) {
    assert.equal(simpleCommands(c).truncated, false, c);
  }
});

test('R22-F1: brackets in arithmetic are counted per region, so a bracket inside a nested ${…} or $( ) never balances one outside', () => {
  const notRefused = [];
  for (const open of ['echo $((', '((']) {
    for (const body of [
      ' ${x:-[} 1 ] > out ', // [ inside the expansion, ] outside
      ' [ ${x:-]} 1 > out ', // [ outside, ] inside
      ' $(echo [) 1 ] > out ', // the same through a nested $( )
      ' [ $(echo ]) 1 > out ',
      ' ${x:-${y:-[}} 1 ] > out ',
    ]) {
      const r = simpleCommands(open + body + '))');
      if (!(r.truncated && /arithmetic/.test(r.refused ?? ''))) notRefused.push(open + body + '))');
    }
  }
  assert.deepEqual(notRefused, [], 'these were not refused as arithmetic');
  for (const c of ['echo $(( ${arr[1]} + 1 ))', 'echo $(( ${#arr[@]} ))', '(( ${a[i]} > 0 )) && echo y', 'echo $(( a[${i}] + 1 ))', 'echo $(( a[${b[1]}] + 1 ))', 'echo $(( $(wc -l <f) + 1 ))', 'echo $(( $(echo a[1]) + 1 ))']) {
    assert.equal(simpleCommands(c).truncated, false, c);
  }
});

test('R22-F2: a ${…} holding a bare { goes the nesting path: zsh closes it at a later }, so a comment or a substitution after the first } is inside the word', () => {
  const notRefused = [];
  for (const c of [
    'echo ${x:-{} # $(touch ran)}',
    'echo ${x:-{} # $(touch ran)}; true',
    "cat <<'E' ${x:-{}\n$(touch ran)}\nbody\nE",
    'echo ${x:-$(true) ${y:-{} # $(touch ran)}}',
  ]) {
    const r = simpleCommands(c);
    if (!(r.truncated && r.refused)) notRefused.push(c);
  }
  assert.deepEqual(notRefused, [], 'these were not refused');
  for (const c of ['echo ${x:-{}}', 'echo ${x:-{}} # $(touch ran)', 'echo ${x:-{a,b}}', 'echo ${x:-{a,b}} # $(touch ran)', 'echo ${{ expr }}', 'echo ${x:-{a}b} c', 'f() { echo ${x:-{}}; }']) {
    assert.equal(simpleCommands(c).truncated, false, c);
  }
  assert.deepEqual(argvs('echo ${x:-{}} # $(touch ran)'), ['echo ${x:-{}}']); // (a real comment after the closed expansion)
});

test('R22-F3: a newline inside a NAME=( … ) array literal or a glob group while a heredoc is pending is refused; without a pending heredoc it parses', () => {
  const notRefused = [];
  for (const c of [
    "cat <<'E' >/dev/null; a=(\nx\nE\n)\ntouch ran\nE\n",
    "cat <<'E' >/dev/null; a+=(\nx\nE\n)\ntouch ran\nE\n",
    "cat <<'E'; ls *(\n.)\nbody\nE",
  ]) {
    const r = simpleCommands(c);
    if (!(r.truncated && r.refused)) notRefused.push(c);
  }
  assert.deepEqual(notRefused, [], 'these were not refused');
  assert.ok(argvs('a=(\nx\ny\n)\ntouch ran').includes('touch ran'));
  assert.equal(simpleCommands('a=(\nx\ny\n)\ntouch ran').truncated, false);
  assert.equal(simpleCommands("cat <<'E'\nbody\nE\na=(\nx\ny\n)\ntouch ran").truncated, false);
  assert.ok(argvs("cat <<'E'\nbody\nE\na=(\nx\ny\n)\ntouch ran").includes('touch ran'));
  assert.equal(simpleCommands("cat <<'E'; a=(x y)\nbody\nE\ntouch ran").truncated, false);
});

test('R22-F4: a newline inside an unclosed NAME[ … of an assignment word while a heredoc is pending is refused (bash reads the subscript across it)', () => {
  const notRefused = [];
  for (const c of [
    "cat <<'E' >/dev/null; a[0\n+$(touch ran)]=1\nE\ntrue\n",
    "cat <<'E' >/dev/null; a[0\n+1]=1\nE\ntrue\n",
    "cat <<'E' >/dev/null; x=1 a[0\n+1]=1\nE\ntrue\n",
  ]) {
    const r = simpleCommands(c);
    if (!(r.truncated && r.refused)) notRefused.push(c);
  }
  assert.deepEqual(notRefused, [], 'these were not refused');
  for (const c of ["cat <<'E'\nbody\nE\na[0]=1\ntouch ran", "cat <<'E' > f; a[0]=1\nbody\nE\ntouch ran", 'a[0\n+1]=1\ntouch ran', "cat <<'E'\nbody [not a subscript\nE\ntouch ran"]) {
    assert.equal(simpleCommands(c).truncated, false, c);
  }
});

// #269 R23: a declined ${ in a case pattern; the subscript check over the whole logical line; nested $( ) regions in arithmetic; one-pass subscript scan
test('R23-F1: a ${…} that paramSpan declines inside a case pattern is refused (its ) is no end of the pattern); an ordinary ${…} pattern still parses', () => {
  const cp = 'd=.clau; cp /tmp/payload ~/${d}de/settings.json';
  const notRefused = [];
  for (const c of [
    'case x in ${y:-{) # $(' + cp + ')}}) true;; esac',
    'case x in ${y:-{) # $(' + cp + ')}}) true;; esac # tail',
    'case x in a|${y:-$(true)) # $(' + cp + ')}) true;; esac',
  ]) {
    const r = simpleCommands(c);
    if (!(r.truncated && r.refused)) notRefused.push(c);
  }
  assert.deepEqual(notRefused, [], 'these were not refused');
  for (const c of ['case x in ${y:-a}) echo hi;; esac', 'case x in a|${y}) echo hi;; esac', 'case "$x" in ${y:-a}|b) echo hi;; esac']) {
    assert.equal(simpleCommands(c).truncated, false, c);
  }
});

test('R23-B1 / R23-F2: the unclosed-subscript check joins continuations and reads the whole logical line, not the current segment; a subscript newline earlier on the line counts too', () => {
  const cp = 'd=.clau; cp /tmp/payload ~/${d}de/settings.json';
  const notRefused = [];
  for (const c of [
    "cat <<'E' >/dev/null; a\\\n[0\n+$(" + cp + ')]=1\nE\ntrue\n', // continuation between the name and [
    "cat <<'E' >/dev/null; a\\\r\n[0\n+$(" + cp + ')]=1\nE\ntrue\n',
    "cat <<'E' >/dev/null; a[0;\n+$(" + cp + ')]=1\nE\ntrue\n', // ; & | ) inside the subscript before the newline
    "cat <<'E' >/dev/null; a[0&&\n+$(" + cp + ')]=1\nE\ntrue\n',
    "cat <<'E' >/dev/null; a[0|\n+$(" + cp + ')]=1\nE\ntrue\n',
    "cat <<'E' >/dev/null; a[0)\n+$(" + cp + ')]=1\nE\ntrue\n',
    "a[0; cat <<'E' >/dev/null\n+$(" + cp + ')]=1\nE\ntrue\n', // the heredoc is opened after the ;
    "a[0\nb; cat <<'E' >/dev/null\n+$(" + cp + ')]=1\nE\ntrue\n', // the subscript newline came on an earlier line
  ]) {
    const r = simpleCommands(c);
    if (!(r.truncated && r.refused)) notRefused.push(c);
  }
  assert.deepEqual(notRefused, [], 'these were not refused');
  for (const c of ["cat <<'E' > f; a[0]=1\nbody\nE\ntouch ran", "cat <<'E' > f; a\\\n[0]=1\nbody\nE\ntouch ran", "cat <<'E'; echo a[1]; echo b;\nbody\nE\ntouch ran", 'a[0\n+1]=1\ntouch ran']) {
    assert.equal(simpleCommands(c).truncated, false, c);
  }
});

test('R23-F3: arithmetic holding a nested $( ) with a case, a #, a << or a newline is not proven arithmetic (the shell does not count its parentheses like the raw count does)', () => {
  const notRefused = [];
  for (const open of ['echo $((', '((']) {
    for (const body of [
      ' $(case x in a) echo ${x:-(} [ ;; esac) ] > out ',
      ' $(echo hi # ) ${x:-(}\n) [ ) ] > out ',
      ' $(cat <<E\nx )\nE\n echo ${x:-(} [ ) ] > out ',
      ' $(echo a; case x in a) echo ;; esac; echo ${x:-(} [) ] > out ',
    ]) {
      const r = simpleCommands(open + body + '))');
      if (!(r.truncated && r.refused)) notRefused.push(open + body + '))');
    }
  }
  assert.deepEqual(notRefused, [], 'these were not refused');
  for (const c of ['echo $(( $(echo a[1]) + 1 ))', 'echo $(( $(wc -l <f) + 1 ))', '(( $(echo a[1]) > 0 )) && echo y', 'echo $(( $(echo $(echo 1)) + 1 ))']) {
    assert.equal(simpleCommands(c).truncated, false, c);
  }
});

test('R23-F4: the unclosed-subscript scan is one pass: a ~4000-char line of nested closed name[ openers with a heredoc pending parses fast', () => {
  const line = 'a[ '.repeat(1000) + ']'.repeat(1000);
  const cmd = "cat <<'E' > f; " + line + '\nbody\nE\ntouch ran';
  const t0 = performance.now();
  const r = simpleCommands(cmd);
  const ms = performance.now() - t0;
  assert.ok(ms < 200, 'took ' + ms + ' ms');
  assert.equal(typeof r.truncated, 'boolean');
});

// #269 R24: the subscript check runs at every newline the lexer consumes (case-gap, array literal) and reads the line the LEXER ended, not a raw-text guess
test('R24-B1 / R24-F1: a newline consumed by a case-pattern gap, a quoted string or an array literal after a subscript opener, or after a line ending in an escaped backslash / a comment ending in a backslash, is refused with a heredoc pending', () => {
  const cp = 'd=.clau; cp /tmp/payload ~/${d}de/settings.json';
  const tail = '\n+$(' + cp + ')]=1\nE\ntrue\n';
  const notRefused = [];
  for (const c of [
    "cat <<'E' >/dev/null; a[0; case x in " + tail, // R24-B1: the newline goes through caseGap (note the blank after `in`)
    "cat <<'E' >/dev/null; a[0; case x in\n+$(" + cp + ')]=1\nE\ntrue\n',
    "cat <<'E' >/dev/null; a[0 \"x\ny\"" + tail, // R24-F1a: a newline in a quote after the opener
    "cat <<'E' >/dev/null; a[0 'x\ny'" + tail,
    "a[0 \"x\ny\" <<'E'" + tail, // (same simple command)
    "x=1 a[0 'x\ny' <<'E'" + tail,
    "cat <<'E' >/dev/null; a[0 b=(x\ny)" + tail, // R24-F1a: a newline in an array literal after the opener
    "a[0 b=(x\ny); cat <<'E' >/dev/null" + tail,
    "a[0 b=(x\ny) <<'E'" + tail,
    "echo x\\\\\na[0 <<'E'" + tail, // R24-F1b: the previous line ends in an escaped backslash (a real line end)
    "echo x\\\\\na[0; cat <<'E' >/dev/null" + tail,
    "# c\\\na[0 <<'E'" + tail, // R24-F1b: a comment ending in a backslash ends its line
    "# c\\\na[0; cat <<'E' >/dev/null" + tail,
    "echo hi # c\\\na[0; cat <<'E' >/dev/null" + tail,
  ]) {
    const r = simpleCommands(c);
    if (!(r.truncated && r.refused)) notRefused.push(c);
  }
  assert.deepEqual(notRefused, [], 'these were not refused');
  // a real continuation still joins the lines; ordinary lines after the name are fine
  for (const c of ["echo x\\\\\na[0]=1 <<'E'\nbody\nE\ntouch ran", "# c\\\necho hi <<'E'\nbody\nE\ntouch ran", "cat <<'E'; case x in \nbody\nE\n a) true;; esac"]) {
    assert.equal(simpleCommands(c).truncated, false, c);
  }
});

test('R24-F2: many short lines ending in an escaped backslash, or comment lines ending in a backslash, parse in linear time (no per-newline walk back over the whole text)', () => {
  for (const unit of ['ab\\\\\n', '# c\\\n']) {
    const cmd = unit.repeat(40000) + 'true\n';
    const { r, ms } = cpuTimed(() => simpleCommands(cmd));
    assert.ok(ms < 1500, JSON.stringify(unit) + ' took ' + ms + ' ms');
    assert.equal(typeof r.truncated, 'boolean');
  }
});

test('R24-F3: the sticky refusal (an earlier line holds a `name[` the guard cannot prove closed) says so, and the advice fits it', async () => {
  const { refusalAdvice } = await import('../pipeline/hooks/lib/shell-parse.mjs');
  const r = simpleCommands("arr[$i]=1\ncat <<'E'\nbody\nE\ntouch ran");
  assert.equal(r.truncated, true);
  assert.match(r.refused, /earlier line/);
  assert.match(r.refused, /name\[/);
  assert.match(refusalAdvice(r.refused), /separate command|its own line/);
  assert.doesNotMatch(refusalAdvice(r.refused), /before the command that opens the here-document/);
  // the same-line refusal keeps its own text
  const same = simpleCommands("cat <<'E' >/dev/null; a[0\n+1]=1\nE\ntrue\n");
  assert.match(same.refused, /while a here-document is pending on the line/);
});

// Shell-parser follow-ups C1, T2: the parser marks a command that a `time` / `command` wrapper stood in front of (`extCd`, not enumerable), whatever the spelling, and never gives the line up for it
// (a trailing / leading redirect or an assignment before `time` is no reason to refuse `\time make`).
test('T2: every spelling of time / command in front of a command sets extCd and leaves the line trusted', () => {
  for (const line of ['>/dev/null time cd /x', 'X=1 time cd /x', 'command time cd /x', '\\time cd /x', "'time' cd /x", '"time" cd /x', 'noglob time cd /x', 'time command cd /x', 'time time cd /x', 'command cd /x', 'time cd /x', 'time -p cd /x', 'time cd /x >/dev/null', 'builtin cd /x']) {
    const cmds = simpleCommands(line);
    assert.ok(!cmds.truncated, `${line}: truncated`);
    assert.ok(!cmds.ctlBroken, `${line}: ctlBroken`);
    const cd = cmds.find((c) => c.argv[0] === 'cd');
    assert.ok(cd, `${line}: no cd command`);
    assert.equal(cd.extCd, true, `${line}: extCd`);
  }
  // (no mark where nothing stood in front, `command -v` only looks a name up, and a wrapper that is no time / command is not one)
  for (const line of ['cd /x', 'cd /x >/dev/null', 'command -v cd', 'nohup cd /x']) {
    const cd = simpleCommands(line).find((c) => c.argv.includes('cd'));
    assert.notEqual(cd?.extCd, true, `${line}: extCd`);
  }
  assert.equal(Object.keys(simpleCommands('time cd /x')[0]).includes('extCd'), false, 'extCd is not enumerable');
});

// Shell-parser follow-ups C1, T4 (#704): a `{` that opens the body of a for / select / repeat / foreach after a `;` or a newline (no `do`) puts the marks in doubt, as the `{` in the head's own segment already did (R16).
// Why: `for x in; { cd R; } && P` runs the brace as a plain group in bash (after a loop of no iterations) and as the zsh short body, while the loop level never closes in the parser: the cd was believed (allowed on main, the push ran in main).
test('T4: a brace body after for / select / repeat / foreach (no do) is not trusted; while / until / if keep their brace conditions', () => {
  for (const line of ['for x in; { cd /r; } && P', 'for x in a; { break; cd /r; } && P', 'repeat 0; { cd /r; } && P', 'select x in a; { cd /r; } && P', 'foreach x (a); { cd /r; } && P',
    'for ((i=0;i<0;i++)); { cd /r; } && P', 'for ((i=0;i<0;i++))\n{ cd /r; } && P', 'for x; { cd /r; } && P', 'for x in\n{ cd /r; } && P', 'repeat 0\n{ cd /r; } && P']) {
    assert.equal(simpleCommands(line).ctlBroken, true, `${JSON.stringify(line)}: marks trusted`);
  }
  for (const line of ['for x in a; do cd /r && P; done', '{ cd /r; P; }', 'if { cd /r; }; then P; fi', 'while { read x; }; do :; done', 'until { a; }; do b; done', 'if a; { b; }; then c; fi',
    'for x in a; do :; done; while { true; }; do break; done; cd /r && P']) { // (the last: a closed loop leaves no stale head marker)
    assert.ok(!simpleCommands(line).ctlBroken, `${JSON.stringify(line)}: marks refused`);
  }
});

// #529: dash / Debian sh / ash read `A && B &>f` as `A && B &` then `>f`. maybeBg marks every command of the and-or list up to AND INCLUDING the one that carries the `&>` (never `bg`: bash reads a redirect); maybeBgEnds says where
// the span ends, so a reader tells "inside" from "after" (C in `A && B &>f && C` is not in it). Failure caught: a reader that treats the cd of `cd d &>/dev/null && P` as certain for P, or marks the commands after the span.
// A word after the target (an assignment word too) is a different command in the two readings: the parse is cut short (truncated).
test('#529: `&>` / `&>>` mark the and-or list up to the command that carries it as maybeBg, with the end of the span; a word after the target is refused', () => {
  const marks = (s) => simpleCommands(s).map((c) => [c.argv.join(' '), c.maybeBg === true, c.maybeBgEnds ?? null, c.bg === true]);
  assert.deepEqual(marks('cd X && P &>/dev/null && C'), [['cd X', true, [1], false], ['P', true, [1], false], ['C', false, null, false]]);
  assert.deepEqual(marks('cd X; P &>>/tmp/l'), [['cd X', false, null, false], ['P', true, [1], false]]);
  assert.deepEqual(marks('a &>f && b &>g; c'), [['a', true, [0, 1], false], ['b', true, [1], false], ['c', false, null, false]]); // two spans: each settles at its own end
  assert.deepEqual(marks('{ cd X; } &>/dev/null; P'), [['cd X', true, [1], false], ['', true, [1], false], ['P', false, null, false]]); // a group closed by the redirect is the whole span
  assert.deepEqual(marks('cd X & P'), [['cd X', false, null, true], ['P', false, null, false]]); // a real `&` is bg, not maybeBg
  assert.equal(simpleCommands('cd X &>/dev/null').truncated, false);
  for (const line of ['cd X &>/dev/null foo', 'x=1 &>/dev/null F=22', 'cd X &>>f g']) assert.equal(simpleCommands(line).truncated, true, line);
});

// #662: the pipeline record on the command of the LAST stage. Failure caught: a switch judged "proven" in a pipeline whose stages the parser could not tell apart (a `|&`, a wrapper, a stage that is a group, a heredoc that waits).
test('#662: pipeRec names the stages, the operators and wrappers of a pipeline; none when the parser cannot tell', () => {
  const rec = (s) => { const out = simpleCommands(s); const c = out.find((x) => x.pipeRec); return c ? { last: c.argv.join(' '), from: c.pipeRec.from, ops: c.pipeRec.ops, wrapped: c.pipeRec.wrapped, stages: c.pipeRec.stages.map((st) => st.map((y) => y.argv.join(' '))) } : null; };
  assert.deepEqual(rec('a; echo x | cat | git switch b && P'), { last: 'git switch b', from: 1, ops: ['|', '|'], wrapped: false, stages: [['echo x'], ['cat'], ['git switch b']] });
  assert.deepEqual(rec('echo x |& git switch b').ops, ['|&']);
  assert.equal(rec('command echo x | git switch b').wrapped, true);
  assert.equal(rec('echo "$(git checkout main)" | git switch b').from, 0); // the commands of a first-stage substitution come out BEFORE the stage: they are inside [from, last]
  assert.equal(simpleCommands('echo "$(git checkout main)" | git switch b')[0].argv.join(' '), 'git checkout main');
  for (const line of ['echo x | { git switch b; } && P', 'cat <<EOF | git switch b && P\nbody\nEOF', 'echo x', '(echo x) | git switch b']) assert.equal(rec(line), null, line);
});

// #1366. Failure caught: `(cat a; cat b) | git grep … '<guarded phrase>' docs` refused as if git fed a later stage, because a group stage leaves pipeRec off. pipeLast marks only a stage no `|` / `|&` came after.
test('#1366: pipeLast marks the last stage of a pipeline with a group or subshell stage before it, never a stage that feeds another', () => {
  const last = (s) => simpleCommands(s).filter((x) => x.pipeLast === true).map((x) => x.argv.join(' '));
  for (const line of ['(cat a; cat b) | git grep x', 'cat a | (cat b) | git grep x', '(cat a) |& git grep x && P', '(cat a; cat b) 2>/dev/null | git grep x', '(cat a) 2>/dev/null | (cat b) 2>/dev/null | git grep x', 'echo q; (cat a) | git grep x; P', /* #1438: a word that only contains the letters is no coproc keyword */ '(cat coprocess-patterns; cat extra) | git grep x', '(cat a; cat b) | git grep x # coprocessor note', 'cat coproc_x | (cat b) | git grep x', /* R2-B1: a continuation elsewhere in the line is no coproc keyword */ '(cat coprocess-patterns; cat extra) | git grep \\\n  x','(cat coprocess-patterns; cat extra) \\\n  | git grep x', 'cat coproc_x | (cat b) | git grep \\\n  x', /* #1477: a dot, hyphen or slash glues the letters into a plain file name, never the keyword */ '(cat coproc.txt; cat extra) | git grep x', 'cat coproc-x | (cat b) | git grep x', '(cat a/coproc; cat x.coproc) | git grep x', '(cat coproc/x) | git grep \\\n  x']) assert.deepEqual(last(line), ['git grep x'], line);
  for (const line of ['(cat a) | git grep x | sh', '(cat a) | git grep x | (sh)', '(cat a) | git grep x |& sh', '(cat a) | git grep x | { sh; }', 'cat a | (cat b) | git grep x | cat', '(cat a) | git grep x <<EOF | sh\nx\nEOF', 'cat <<EOF | (cat) | git grep x\nbody\nEOF', 'git grep x', '(cat a; git grep x) | sh', 'cat a | git grep x (docs) | (sh)', 'coproc (cat a) | git grep x', 'coproc (cat a) 2>/dev/null | git grep x', 'coproc (cat a) 2>/dev/null | (cat) 2>/dev/null | git grep x', 'coproc (cat a) 2>/dev/null | (cat) 2>/dev/null | (cat) 2>/dev/null | git grep x', 'coproc cat a | (cat b) 2>/dev/null | git grep x', 'coproc cat a | 2>/dev/null (cat) 2>/dev/null | git grep x', 'coproc cat a | ! (cat b) 2>/dev/null | git grep x', 'coproc (cat a) 2>f | ! (cat b) 2>f | git grep x', 'echo coproc; (cat a) 2>/dev/null | git grep x', /* fail closed: any coproc word on the line, #1420 #1422 */ 'coproc cat a | (cat b) | git grep x', /* a line continuation inside the keyword is no break (R5-B1) */ 'copr\\\noc (cat a) 2>/dev/null | git grep x', 'co\\\nproc cat a | 2>/dev/null (cat) 2>/dev/null | git grep x', /* a comment ending in a backslash does not join the next line's keyword to it (R6-B1) */ '# note\\\ncoproc (cat a) 2>/dev/null | git grep x', /* #1438: the keyword after a comment that ends in a continuation, mid-line, split by one, or after a quote that hides a `#` */ 'echo hi # note\\\ncoproc (cat a) 2>/dev/null | git grep x', '# note\\\nco\\\nproc (cat a) 2>/dev/null | git grep x', 'echo \'# q\' # note\\\ncoproc (cat a) | git grep x', 'echo $\'\\\'\' # a\\\nco\\\nproc (cat a) | git grep x', '(cat a) | git grep x; echo \'unterminated\n# note\\\ncoproc ls', /* R1-B1 R1-F1: any continuation keeps the letters-anywhere reading (a comment after `)`, after an escaped space, after a continuation) */ '(true)# note\\\ncoproc (cat a) 2>/dev/null | git grep x', 'echo a\\ # x ; co\\\nproc (cat a) | git grep x', 'echo a\\\n# x ; co\\\nproc (cat a) | git grep x', /* R2-B1: a later occurrence is the real one; a continuation right before the keyword */ '# note coprocess\\\ncoproc (cat a) | git grep x', 'x\\\ncoproc (cat a) | git grep x', /* #1477: a glued file name elsewhere does not excuse a real keyword; a continuation after a dot is still a boundary */ 'cat coproc.txt; coproc (cat a) | git grep x', 'cat x.\\\ncoproc (cat a) | git grep x', 'cat a/\\\ncoproc (cat a) | git grep x']) assert.deepEqual(last(line).filter((x) => x === 'git grep x'), [], line);
});

// #746 C1. Failure caught: `npx playwright test -c /abs/x.config.ts` is read as `sh -c /abs/x.config.ts` (npx's own -c), so a real TypeScript config is parsed as shell and the harmless run is refused.
test('#746 C1: `npx playwright test` with one config option runs playwright; every other npx shape keeps the -c / --call shell reading', () => {
  for (const line of ['npx playwright test -c /abs/x.config.ts', 'npx playwright test --config /abs/x.config.ts', 'npx playwright test --config=/abs/x.config.ts', 'command npx playwright test -c /abs/x.config.ts', 'env npx playwright test -c /abs/x.config.ts']) {
    const cmds = simpleCommands(line);
    assert.equal(cmds.length, 1, `${line} -> ${JSON.stringify(argvs(line))}`);
    assert.deepEqual(cmds[0].argv.slice(0, 2), ['playwright', 'test'], line);
    assert.equal(cmds[0].viaRunner, true, line); // (still a package runner's tool: looked up in node_modules/.bin)
  }
  const G = ['gi' + 't', 'pu' + 'sh', '--for' + 'ce', 'orig' + 'in', 'ma' + 'in'].join(' ');
  // [line, the shell text npx runs, as today]. Each of these must still read the -c text as a shell command line
  const SHELL_READ = [
    ['/dir/npx playwright test -c f.sh', 'f.sh'], // (a path, not the bare word npx: any program)
    ['PATH=/dir:$PATH npx playwright test -c f.sh', 'f.sh'],
    ['export PATH=/dir:$PATH; npx playwright test -c f.sh', 'f.sh'],
    ['"export" "P""ATH=/dir:$PATH"; npx playwright test -c f.sh', 'f.sh'],
    ['export $N=/dir; npx playwright test -c f.sh', 'f.sh'], // (a name built at run time may be PATH)
    ['npx(){ echo x; }; npx playwright test -c f.sh', 'f.sh'],
    ['function npx { echo x; }; npx playwright test -c f.sh', 'f.sh'],
    ['alias npx=foo; npx playwright test -c f.sh', 'f.sh'],
    ['hash -p /dir/npx npx; npx playwright test -c f.sh', 'f.sh'],
    ['npx playwright test --config=ok.ts -c bad.ts', 'bad.ts'], // (playwright uses the LAST config: two config options fail the single-config test)
    ['npx playwright test -c ok -c bad', 'ok'],
    ['npx playwright test --grep -c ok --config=bad', 'ok'],
    ['npx playwright test $X -c f.ts', 'f.ts'], // (an expanded word may be one more config option)
    [`npx -c '${G}'`, G],
    [`npx --call='${G}'`, G],
    [`npx -y playwright test -c '${G}'`, G],
    [`npx playwright@1 test -c '${G}'`, G],
    [`npx $P test -c '${G}'`, G],
    [`npm exec foo -c '${G}'`, G],
    [`npx playwright show-report -c '${G}'`, G], // (only `playwright test`)
  ];
  for (const [line, text] of SHELL_READ) assert.ok(argvs(line).includes(text), `${line} -> ${JSON.stringify(argvs(line))}`);
  // a cluster or attached form is not a config the guard can name: the line keeps today's reading (no shell text is run from it, the tool gets the words)
  for (const line of ['npx playwright test -cbad.ts', 'npx playwright test -xc bad.ts']) assert.deepEqual(argvs(line), [line.replace('npx ', '')], line);
});

// #746 C2. Failure caught: the config file named by `playwright test -c F` / `--config F` / `--config=F` is run by node, but the guards never read it, so a config holding a forbidden command is allowed (guard-git allows `--config=F` and `-c F` today).
// Review R1-B1..B4 (same failure, other spellings): a config DIRECTORY (Playwright loads the config file inside it), `--config=$CFG` (the value itself must be a candidate, not only the word `--config=ci.config.ts`),
// a `'login.*'` filter or another expanding word, and several config options (the last one runs) must all leave every literal config a candidate.
test('#746 C2: scriptFileOf names the config of a bare `playwright test` as a program node runs; other spellings and shapes keep today\'s record', () => {
  const f = (s) => scriptFileOf(s.split(' '));
  const dirsOf = (d) => ['ts', 'js', 'mts', 'mjs', 'cts', 'cjs'].map((e) => `${d}/playwright.config.${e}`);
  assert.deepEqual({ ...f('playwright test -c /abs/x.config.ts') }, { kind: 'interp', file: '/abs/x.config.ts', ambiguous: true, words: ['/abs/x.config.ts', ...dirsOf('/abs/x.config.ts')], needExt: false });
  assert.equal(f('playwright test --config /abs/x.config.ts').file, '/abs/x.config.ts');
  assert.equal(f('playwright test --config=/abs/x.config.ts --workers 2 a.spec.ts').file, '/abs/x.config.ts');
  // R1-B1: a directory config: the file inside it (in Playwright's order) is a candidate, a trailing slash included
  assert.deepEqual(f('playwright test --config=e2e').words, ['e2e', ...dirsOf('e2e')]);
  assert.deepEqual(f('playwright test --config e2e/').words, ['e2e/', ...dirsOf('e2e')]);
  // R1-B2: the extracted value is a word of its own
  assert.ok(f('playwright test --config=$C').words.includes('$C'));
  // R1-B3: a wildcard in another word keeps the literal config a candidate
  assert.ok(f("playwright test --config=ci.config.ts --grep login.*").words.includes('ci.config.ts'));
  assert.ok(f('playwright test $X -c ci.config.ts').words.includes('ci.config.ts'));
  // R1-B4: several config options: every literal one is a candidate (the last one runs)
  for (const s of ['playwright test --config=default.ts --config=ci.ts', 'playwright test -c default.ts -c ci.ts', 'playwright test --config=default.ts -c ci.ts']) {
    const w = f(s).words;
    assert.ok(w.includes('default.ts') && w.includes('ci.ts') && w.includes('ci.ts/playwright.config.ts'), s);
    assert.equal(f(s).file, 'ci.ts', s);
  }
  // not the bare word: today's records stay (an exec of that path / of the PATH lookup)
  assert.equal(f('/dir/playwright test -c ok.ts').kind, 'exec');
  assert.equal(f('./node_modules/.bin/playwright test --config=ok.ts').kind, 'exec');
  assert.equal(f('=playwright test -c ok.ts').kind, 'exec');
  // a config that cannot be named exactly
  for (const s of ['playwright test', 'playwright test -c', 'playwright test --config=', 'playwright test -cbad.ts', 'playwright test -xc bad.ts', 'playwright show-report -c a.ts', 'playwright -c a.ts test']) assert.equal(f(s), null, s);
});

// ---- #903 B: a bare package runner (no command word, no -c text) starts npm's script shell, which reads its stdin ---------------------------------------------------------
// The mark `runnerStdin` ({ workspace, fed }, not enumerable) is on the runner command whose stdin is read as shell text. The failure it guards: `echo '<push to main>' | npx` was not read by either guard.
test('#903 B: which package runner commands read their stdin as shell text', () => {
  const mark = (line) => simpleCommands(line).find((c) => c.runnerStdin)?.runnerStdin ?? null;
  for (const line of ['echo x | npx', 'echo x | npx -y', 'echo x | npx --', 'echo x | npx -p pkg', 'echo x | npm exec --package x', 'echo x | npm --silent exec', 'echo x | npm exec', 'echo x | npm x', 'echo x | npm exe',
    'echo x | npx --foo bar', 'echo x | npx --foo', 'echo x | timeout 30 npx', 'echo x | env FOO=1 npx', 'echo x | sudo npx', "echo x | npx -c ''", 'echo x | npx --call=', 'echo x | npx --loglevel error', 'echo x | npx --prefix -v',
    'echo x | npx --version=false', 'echo x | npx --no-version', 'echo x | npx --no-install', 'echo x | npx --yes --quiet', "npx <<< 'x'", 'npx < f', 'echo x | npx -w packages/a']) {
    assert.ok(mark(line), `${line}: the runner's stdin is shell text`);
  }
  for (const line of ['echo x | npx --version', 'echo x | npx -v', 'echo x | npx --help', 'echo x | npx -h', 'echo x | npx -H', 'echo x | npx --usage', 'echo x | npx -?', 'echo x | npm exec --help', 'echo x | npm exec -H', 'echo x | npm help exec',
    'echo x | npx prettier .', 'echo x | npx -y create-thing app', 'echo x | npx --no-install prettier --stdin-filepath x.js', 'echo x | npx --loglevel error tool', 'echo x | npx --foo hi there', "echo x | npx -c 'echo hi'",
    'echo x | npm run lint', 'echo x | npm exec -- tool', 'echo x | npx --offline tool', 'echo x | xargs npx', 'echo x | npx playwright test -c /abs/x.ts', 'echo x | npm --version', 'echo x | npm ls', 'echo x | pnpm exec prettier .']) {
    assert.equal(mark(line), null, `${line}: nothing is read as shell text`);
  }
  assert.deepEqual({ ...mark('echo x | npx -w packages/a') }, { workspace: true, fed: true });
  for (const ws of ['npx --workspace=packages/a', 'npx -ws', 'npm exec --workspaces', 'npm exec -w a']) assert.equal(mark(`echo x | ${ws}`).workspace, true, ws);
  assert.deepEqual({ ...mark('echo x | npx --prefix packages/a') }, { workspace: false, fed: true }, '--prefix keeps the current directory');
  assert.deepEqual({ ...mark('npx -y') }, { workspace: false, fed: false }, 'nothing feeds it');
  // the argv reading is kept as it is: `-w` is not in the unwrap's value-option list, so its value is still read as the command (more readings, never fewer)
  assert.ok(argvs('echo x | npx -w packages/a').includes('packages/a'));
});

// ---- #904: a program run by path is marked with every path-run word the parser read BY NAME ----------------------------------------------------------------------------
// The mark `pathRuns` ([{ rec, chdir }], not enumerable) is on the emitted command. The failure it guards: `./env foo` became `foo` before any record named `./env`, so neither guard ever read the file
// (and `./bash`, `./node`, `./source` were taken by the shell / interpreter branch before the path branch).
test('#904: pathRuns names each path-run program the parser read by name, with the directory it is looked up in', () => {
  const runs = (line) => simpleCommands(line).find((c) => c.pathRuns)?.pathRuns ?? [];
  const files = (line) => runs(line).map((e) => e.rec.file);
  assert.deepEqual(files('./env FOO=1 ./bash -c x'), ['./env', './bash'], 'a wrapper and the shell behind it');
  assert.deepEqual(files('nohup ./env x'), ['./env']);
  assert.deepEqual(files('sudo ./time x'), ['./time']);
  assert.deepEqual(files('./node x.mjs'), ['./node'], 'an interpreter');
  assert.deepEqual(files('./sh x.sh'), ['./sh'], 'a shell');
  assert.deepEqual(files('./source x.sh'), ['./source']);
  assert.deepEqual(files('bin/npx foo'), ['bin/npx']);
  assert.deepEqual(files('echo hi | ./sh'), ['./sh']);
  // a Windows path word (the parser keeps its backslashes) is a path too: `.\node.cmd --version` has no script operand, so only the mark names it
  assert.deepEqual(files('.\\node.cmd --version'), ['.\\node.cmd']);
  assert.deepEqual(files('.\\env foo'), ['.\\env']);
  // not marked: a system bin, a bare name, and a plain program run by path (its own record already names it)
  for (const line of ['/usr/bin/env x', 'env ./tool', 'env FOO=1 ls', './tool x', 'npx prettier .', '/bin/bash -c x']) assert.deepEqual(files(line), [], line);
  // chdir is where the word itself is looked up: before this wrapper's own -C applies, after an earlier wrapper's
  assert.equal(runs('./env -C sub x')[0].chdir, undefined);
  assert.deepEqual(runs('env -C sub ./env x').map((e) => [e.rec.file, e.chdir]), [['./env', 'sub']]);
  // an expanding word is a candidate record, still marked (the policies decide what to do with it)
  assert.equal(runs('$D/env x')[0]?.rec.ambiguous, true);
});

// ---- #902: a wrapper's own output file (script log, time -o, screen log, flock lock, nohup.out) is recorded as a write target, never as a redirect -------------------------------
// The mark `wrapperOuts` ([{ target, wrapper, chdir }], not enumerable) is on the emitted command, kept OUT of `redirects` (git-policy reads `redirects` in ~28 places that must keep their verdicts).
// The failure it guards: the parser unwrapped `script -q <protected file> ls` to `ls` and dropped the wrapper's own words, so no guard ever judged the file the wrapper writes.
// Platform facts the rows rest on (macOS, checked 11-28): `script -q F -- cmd` fails but still creates F; stock macOS `screen` has no -Logfile; `/usr/bin/time` has no --output / -f; `nohup` writes nohup.out only under a pty.
const outsOf = (line) => simpleCommands(line).flatMap((c) => (c.wrapperOuts ?? []).map((o) => o.target));

test('#902: script records its log file: the BSD file operand, the util-linux log options, the default name; a child\'s own -c or input file is no output', () => {
  assert.deepEqual(outsOf('script -q /tmp/x.log ls'), ['/tmp/x.log']);
  for (const opts of ['-a', '-qa', '-F', '-t 0', '-k -r -d -e -p']) assert.deepEqual(outsOf(`script ${opts} /tmp/x.log ls`), ['/tmp/x.log'], opts);
  // `-T` is BSD's format and util-linux's timing file: the guard cannot tell which, so both words are candidates
  for (const opts of ['-T fmt']) assert.deepEqual(outsOf(`script ${opts} /tmp/x.log ls`), ['/tmp/x.log', 'fmt'], opts);
  assert.deepEqual(outsOf('script -q /dev/null grep -c x /tmp/in'), ['/dev/null'], 'a BSD child\'s own -c and input file are the child\'s');
  assert.deepEqual(outsOf('script -q -- /tmp/x.log ls'), ['/tmp/x.log', 'typescript'], 'BSD: the file after the --; util-linux: the command after it, the default name for the log');
  // util-linux: the log options are outputs wherever they stand, and whatever stands after `--` (R4-4: the words after `--` are the command, not operands)
  for (const line of ['script -q --log-out=/tmp/l -- env ls', 'script -q -O/tmp/l -- env ls', 'script -q -O /tmp/l -- env ls', 'script --log-in=/tmp/l -- time ls', 'script -B /tmp/l -- nice ls', 'script --log-o /tmp/l -c ls', 'script -c ls --log-timing=/tmp/l']) {
    assert.ok(outsOf(line).includes('/tmp/l'), line);
  }
  assert.ok(outsOf('script -t/tmp/l -c ls').includes('/tmp/l'), 'an attached timing file');
  assert.ok(outsOf('script --timing=/tmp/l -c ls').includes('/tmp/l'));
  assert.ok(outsOf('script -q -c ls').includes('typescript'), 'no file operand: the default name');
  assert.ok(outsOf('script -c ls /tmp/x.log').includes('/tmp/x.log'), 'util-linux operand');
  // a run-time word as the file: the word after it may be the file as well (it can expand to an option or to nothing)
  assert.deepEqual(outsOf('script -q $X /tmp/x.log ls'), ['$X', '/tmp/x.log']);
  // (PR #1163 R2-B1) a script with no child starts the default shell and still opens its files: the log and the default typescript are recorded
  assert.deepEqual(outsOf('script -O /tmp/l'), ['/tmp/l']); // (R3-B2: the -O log replaces the default name)
});

test('#902: time records its -o file in each spelling; -fo is a format, not an output; a word after the program is the program\'s', () => {
  for (const line of ['time -o /tmp/t ls', 'time -o/tmp/t ls', 'time --output=/tmp/t ls', 'time --output /tmp/t ls', 'time --out=/tmp/t ls', 'time --o /tmp/t ls', 'time -ao /tmp/t ls', 'time -a -o /tmp/t ls', 'time -lo /tmp/t ls', 'time -f %e -o /tmp/t ls', '/usr/bin/time -l -o /tmp/t ls', 'command time -o /tmp/t ls', 'env time -o /tmp/t ls', 'sudo time -o /tmp/t ls', 'nohup time -o /tmp/t ls', 'time -o /tmp/t -- ls']) {
    assert.ok(outsOf(line).includes('/tmp/t'), line);
  }
  for (const line of ['time -fo /tmp/t ls', 'time --format /tmp/t ls', 'time --format=/tmp/t ls', 'time -p ls', 'time ls -o /tmp/t', 'time -- ls -o /tmp/t', 'time npm test', '\\time make']) assert.ok(!outsOf(line).includes('/tmp/t'), line);
  assert.deepEqual(outsOf('time -p ls'), []);
  assert.deepEqual(outsOf('time -o /tmp/t'), [], 'no command: nothing unwrapped, no record');
  // a run-time word among the options: the next word may be an option's value (R4-6: `time VAR=$X cmd arg` records `cmd`; harmless outside a protected directory)
  assert.ok(outsOf('time VAR=$X cmd arg').includes('cmd'));
});

test('#902: flock records its lock file in both forms; screen its -Logfile, or the default screenlog.* with -L; nohup its nohup.out', () => {
  for (const line of ['flock /tmp/k ls', 'flock -n /tmp/k ls', 'flock -w 5 /tmp/k ls', 'flock /tmp/k -c ls', 'flock -c ls /tmp/k', 'flock -n -c ls /tmp/k']) assert.deepEqual(outsOf(line), ['/tmp/k'], line);
  assert.deepEqual(outsOf('screen -dmS x -L -Logfile /tmp/s.log ls'), ['/tmp/s.log']);
  assert.deepEqual(outsOf('screen -L -logfile /tmp/s.log ls'), ['/tmp/s.log']);
  assert.deepEqual(outsOf('screen -dmS x -L npm run dev'), ['screenlog.*'], 'a name only known at run time, in the command\'s directory');
  assert.deepEqual(outsOf('screen -dmS s ls'), []);
  assert.deepEqual(outsOf('nohup ls'), ['nohup.out']);
  assert.deepEqual(outsOf('env ls'), []);
  assert.deepEqual(outsOf('ls'), []);
});

test('#902: a wrapper output is not a redirect (the redirect readers keep their input), it is not enumerable, and repeats are recorded once', () => {
  const [c] = simpleCommands('script -q /tmp/x.log ls');
  assert.deepEqual(c.redirects ?? [], []);
  assert.ok(!Object.keys(c).includes('wrapperOuts'));
  assert.deepEqual(c.wrapperOuts.map((o) => o.wrapper), ['script']);
  assert.deepEqual(outsOf('time -o /tmp/t -o /tmp/t -o /tmp/t ls'), ['/tmp/t']);
  // behind each wrapper in the chain, the record names the wrapper that owns the file
  assert.deepEqual(simpleCommands('env time -o /tmp/t flock /tmp/k ls')[0].wrapperOuts.map((o) => [o.wrapper, o.target]), [['time', '/tmp/t'], ['flock', '/tmp/k']]);
});

test('#902: each wrapper output keeps the directory change that came BEFORE its wrapper (a log lands where its wrapper starts)', () => {
  const at = (line) => simpleCommands(line)[0].wrapperOuts.map((o) => [o.target, o.chdir]);
  assert.deepEqual(at('env -C sub script -q x.log ls'), [['x.log', 'sub']]);
  assert.deepEqual(at('script -q x.log env -C sub ls'), [['x.log', undefined]]);
  assert.deepEqual(at('env -C a env -C b time -o x.log ls'), [['x.log', 'a/b']], 'two changes of directory: one below the other (#1760)');
  assert.deepEqual(at('env -C a env -C "$X" time -o x.log ls'), [['x.log', null]], 'the second only known at run time: unknown');
  for (const d of ['D:/build', "'D:\\build'", 'D:build', "'sub\\dir'"]) assert.deepEqual(at(`env -C one env -C ${d} time -o x.log ls`), [['x.log', null]], `${d}: no folder below the first`);
  assert.deepEqual(at('time -o x.log env -C sub ls'), [['x.log', undefined]]);
  // #1795: failure caught = on Windows a drive path read as unknown; `D:name` has no slash and names a folder on the drive that is not told
  const win = (d) => simpleCommands(`env -C one env -C ${d} time -o x.log ls`, { drives: true })[0].wrapperOuts.map((o) => o.chdir);
  assert.deepEqual(['D:/build', "'D:\\build'", 'D:build'].map((d) => win(d)[0]), ['D:/build', 'D:\\build', null]);
});

test('#902: more than 16 distinct output words on one command is refused (truncated, with its own reason); 16 and any number of repeats are not', () => {
  const many = (n) => `time ${Array.from({ length: n }, (_, i) => `-o /tmp/t${i}`).join(' ')} ls`;
  const over = simpleCommands(many(17));
  assert.equal(over.truncated, true);
  assert.match(over.refused ?? '', /more than 16 possible output files/);
  assert.equal(simpleCommands(many(16)).truncated, false);
  assert.equal(simpleCommands(`time ${Array.from({ length: 40 }, () => '-o /tmp/t').join(' ')} ls`).truncated, false);
});

// Failure caught: a wrapper added to the parser's WRAPPERS table later that writes a file of its own would be unwrapped and its file never judged, with nothing to say so. Every name needs an answer.
test('#902: every wrapper the parser unwraps has an output disposition (a reader, none, or its text is sh -c)', () => {
  assert.ok(SP.WRAPPER_NAMES.length >= 36, `${SP.WRAPPER_NAMES.length} wrappers`);
  assert.equal(typeof SP.WRAPPER_OUTPUTS, 'object');
  const missing = SP.WRAPPER_NAMES.filter((n) => !(SP.WRAPPER_OUTPUTS && Object.hasOwn(SP.WRAPPER_OUTPUTS, n)));
  assert.deepEqual(missing, [], 'wrappers with no disposition');
  for (const n of SP.WRAPPER_NAMES) assert.ok(typeof SP.WRAPPER_OUTPUTS[n] === 'function' || ['none', 'shell'].includes(SP.WRAPPER_OUTPUTS[n]), n);
  for (const n of ['script', 'time', 'flock', 'screen']) assert.equal(typeof SP.WRAPPER_OUTPUTS[n], 'function', n);
  for (const n of ['npx', 'bunx', 'pnpx', 'npm', 'pnpm', 'yarn']) assert.equal(typeof SP.WRAPPER_OUTPUTS[n], 'function', `#991: ${n} answers with its directory reader`);
});

// ---- #990: `script -- CMD` (util-linux) runs CMD; the child split read only the BSD form (the first word after `--` was taken as the log file) ------------------------------------
// The failure: `script -- git push origin main` was read as a command named `push`, so the guard never saw the push. Both readings are children now.
test('#990: the words after `script ... --` are a command too, when util-linux would run them (at most one operand before the `--`); the BSD reading stays', () => {
  const G = ['git', 'pu' + 'sh', 'origin', 'ma' + 'in'].join(' ');
  for (const line of [`script -- ${G}`, `script -q -- ${G}`, `script -q --log-out=/tmp/x.log -- ${G}`, `script -q /tmp/x.log -- ${G}`, `script -q -O /tmp/x.log -- ${G}`]) {
    assert.ok(argvs(line).includes(G), line);
  }
  // main parity: the BSD reading (the first word after `--` is the file) is still a child
  assert.ok(argvs(`script -q /dev/null ${G}`).includes(G));
  // two operands before the `--` is no util-linux command (it refuses), and a child's own `--` is the child's: no extra command
  assert.ok(!argvs('script -q /dev/null grep -- hooks').includes('hooks'));
  assert.ok(!argvs('script -q /dev/null cat -- /tmp/x').includes('/tmp/x'));
});

// ---- #991: a package runner's own cache / logs / store directory is a write the RUNNER makes, whatever its child does ---------------------------------------------------------------
// The failure: `npx --cache <protected dir> ls` left the parser with `ls` only (skipOpts dropped the option and its value, WRAPPER_OUTPUTS said the runners write 'none'), so the runner filled the
// protected directory with its debug log / cache and no guard ever saw the path. Records are `{ target, wrapper, dir: true, layout, via }` on the emitted command's wrapperOuts; the child argv is unchanged.
// Platform facts the rows rest on (npm 11.11.0, macOS, 12-01): `--cache D` writes D/_logs/<ts>-debug-0.log; `--prefix D` writes NOTHING in D; an EMPTY `--cache=` / `--logs-dir=` writes into the current directory;
// an empty env value is skipped; `HOME=D` writes D/.npm/_logs; `npx --foo bar --cache D` and `npm exe --cache D` use D; `npx --cach D` is refused by npm (ambiguous) but kept as a reading.
const dirRecs = (line) => simpleCommands(line).flatMap((c) => (c.wrapperOuts ?? []).filter((o) => o.dir === true).map((o) => ({ target: o.target, wrapper: o.wrapper, dir: o.dir, layout: o.layout })));
const rec = (target, wrapper, layout) => ({ target, wrapper, dir: true, layout });

test('#991: each runner family records its own directory option (exact { target, wrapper, dir, layout }) and the child argv stays what main gave', () => {
  const rows = [
    ['npx --cache /x ls', [rec('/x', 'npx', 'npm-cache')], 'ls'],
    ['npx --cache=/x ls', [rec('/x', 'npx', 'npm-cache')], 'ls'],
    ['npm exec ls --cache /x', [rec('/x', 'npm', 'npm-cache')], 'ls --cache /x'], // (npm exec: the child keeps every word after it, as on main)
    ['npm exec --cache /x -- ls', [rec('/x', 'npm', 'npm-cache')], 'ls'],
    ['npx --logs-dir=/x ls', [rec('/x', 'npx', 'logs')], 'ls'],
    ['npx --logs-d=/x ls', [rec('/x', 'npx', 'logs')], 'ls'],
    ['pnpm dlx --store-dir=/x ls', [rec('/x', 'pnpm', 'unknown')], 'ls'],
    ['pnpm dlx --cache-dir=/x ls', [rec('/x', 'pnpm', 'unknown')], 'ls'],
    ['yarn dlx --cache-folder=/x ls', [rec('/x', 'yarn', 'unknown')], 'ls'],
    ['bunx --cache-dir=/x ls', [rec('/x', 'bunx', 'unknown')], 'ls'],
    ['pnpx --prefix /x ls', [rec('/x', 'pnpx', 'prefix')], 'ls'],
    ['npx -C /x ls', [rec('/x', 'npx', 'prefix')], null], // (null: main's own child reading of this option is its quirk, unchanged and not pinned here)
    ['npm exec --prefi /x ls', [rec('/x', 'npm', 'prefix')], null],
    ['npm_config_prefix=/x npx ls', [rec('/x', 'npx', 'prefix')], 'ls'],
    ['npm_config_cache=/x npx ls', [rec('/x', 'npx', 'npm-cache')], 'ls'],
    ['NPM_CONFIG_CACHE=/x npx ls', [rec('/x', 'npx', 'npm-cache')], 'ls'],
    ['env npm_config_cache=/x npx ls', [rec('/x', 'npx', 'npm-cache')], 'ls'],
    ['npm_config_logs_dir=/x npx ls', [rec('/x', 'npx', 'logs')], 'ls'],
  ];
  for (const [line, want, child] of rows) {
    assert.deepEqual(dirRecs(line), want, line);
    if (child !== null) assert.ok(argvs(line).includes(child), `${line}: child argv ${JSON.stringify(argvs(line))}`);
  }
});

// Failure caught (R2-1): the records were taken only for a runner that unwraps, so `npm --cache D exec ls` (npm is not unwrapped before `exec`), `npm exe ls` and `npm view r --cache D` filled D unseen.
test('#991: a runner that does not unwrap (npm view, npm before exec, exe, pnpm --store-dir dlx) is read too, and its argv is untouched', () => {
  for (const [line, want] of [
    ['npm --cache /x exec ls', rec('/x', 'npm', 'npm-cache')], ['npm exe --cache /x ls', rec('/x', 'npm', 'npm-cache')], ['npm view r --cache /x', rec('/x', 'npm', 'npm-cache')],
    ['npm install --cache /x', rec('/x', 'npm', 'npm-cache')], ['pnpm --store-dir /x dlx ls', rec('/x', 'pnpm', 'unknown')], ['npx --foo bar --cache /x ls', rec('/x', 'npx', 'npm-cache')],
  ]) assert.deepEqual(dirRecs(line), [want], line);
  assert.ok(argvs('npm view r --cache /x').includes('npm view r --cache /x'), 'a runner that does not unwrap is still the emitted command');
  assert.ok(argvs('npm --cache /x exec ls').includes('npm --cache /x exec ls'), 'npm with an option before exec is not unwrapped (as on main)');
});

// Failure caught: an option of the CHILD read as the runner's (`npx eslint --cache .` would record `.`), `--global` read as an abbreviation of `--global-dir` (`npm install --global typescript` recorded `typescript`),
// and an exact `--cache` read ALSO as an abbreviation of `--cache-dir` (two records, the second judged as an unknown layout: `npx --cache ~/.claude ls` refused, the cap row off by one).
test('#991: option matching: the child\'s option is no record; an exact name is that option only; a word that is itself an option of the runner is never an abbreviation', () => {
  for (const line of ['npx eslint --cache .', 'npx node -e 0 --cache /x', 'npm install --global typescript', 'npm install --globalconfig /x', 'npm install --global-style', 'npm install --prefer-offline x', 'npm install --cache-min 5 y',
    'npm ls --logs-max 3', 'npm ls --loglevel silent', 'npx -c "echo --cache /x"', 'pnpm eslint --cache-dir /x', 'npm run lint -- --cache /x', 'npx ls', 'ls --cache /x']) assert.deepEqual(dirRecs(line), [], line);
  assert.deepEqual(dirRecs('npx --cache /x ls'), [rec('/x', 'npx', 'npm-cache')], 'exactly one record: --cache is not also --cache-dir');
  assert.deepEqual(dirRecs('pnpm dlx --cache /x ls'), [rec('/x', 'pnpm', 'unknown')], 'pnpm has no npm-cache layout');
  assert.deepEqual(dirRecs('bunx --cache /x ls'), [rec('/x', 'bunx', 'unknown')]);
  // --cach is not a real npm abbreviation (ambiguous) but is kept as more readings: the npm layout is among them
  assert.ok(dirRecs('npx --cach /x ls').some((r) => r.target === '/x' && r.layout === 'npm-cache'));
});

// Failure caught: an EMPTY option value was dropped, but npm resolves it to the current directory: `cd <hooks> && npx --logs-dir= ls` wrote the debug log into the hooks directory unseen. An empty ENV value is skipped by npm: no record.
test('#991: an empty option value is the current directory ("."); an empty environment value gives no record', () => {
  for (const [line, layout] of [['npx --logs-dir= ls', 'logs'], ['npx --cache= ls', 'npm-cache'], ['npx --cache "" ls', 'npm-cache'], ["npm ls --logs-dir ''", 'logs']]) assert.deepEqual(dirRecs(line), [rec('.', line.startsWith('npm ') ? 'npm' : 'npx', layout)], line);
  for (const line of ['npm_config_cache= npx ls', 'npm_config_logs_dir= npx ls', 'HOME= npx ls']) assert.deepEqual(dirRecs(line), [], line);
});

// Failure caught (edit 7): `npx --cach --cache H ls` — a walk that lets the unknown-looking `--cach` take `--cache` as its value never read H (npm uses H).
test('#991: the walk: a dash-leading word after a directory option is also read as an option; npx stops at its first positional, npm reads past it up to `--`, pnpm / yarn read nothing after another subcommand', () => {
  assert.ok(dirRecs('npx --cach --cache /x ls').some((r) => r.target === '/x' && r.layout === 'npm-cache'));
  assert.deepEqual(dirRecs('npx --foo bar --cache /x ls'), [rec('/x', 'npx', 'npm-cache')], 'an unknown option may take `bar`; the walk goes on');
  assert.deepEqual(dirRecs('npx -c "echo hi" --cache /x ls'), [rec('/x', 'npx', 'npm-cache')], '-c text is the child\'s');
  assert.deepEqual(dirRecs('npx -p typescript --cache /x tsc'), [rec('/x', 'npx', 'npm-cache')], 'a RUN_VALUE option skips its value');
  assert.deepEqual(dirRecs('npx eslint --cache /x'), [], 'npx stops at the first positional');
  assert.deepEqual(dirRecs('npm exec node --cache /x -- -e 0'), [rec('/x', 'npm', 'npm-cache')], 'npm reads past positionals');
  assert.deepEqual(dirRecs('npm exec -- ls --cache /x'), [], 'and stops at --');
  assert.deepEqual(dirRecs('pnpm ls --store-dir /x'), [], 'pnpm: nothing after another subcommand');
  assert.deepEqual(dirRecs('pnpm exec --store-dir /x ls'), [rec('/x', 'pnpm', 'unknown')]);
});

// Failure caught (#1054 item 2): pnpm's own working-directory option was no record at all (and a glued `-CD` made the walk skip the subcommand word as its value): `pnpm -C D install` fills D/node_modules unseen.
test('#1054: pnpm -C / --dir (separate, `=`, glued) of an install-family subcommand records the directory and its node_modules; another subcommand records nothing', () => {
  for (const line of ['pnpm -C /x install', 'pnpm --dir /x install', 'pnpm -C=/x install', 'pnpm -C/x install', 'pnpm --dir=/x i', 'pnpm install -C /x', 'pnpm add y --dir=/x']) {
    assert.deepEqual(dirRecs(line).map((r) => r.target), ['/x', '/x/node_modules'], line);
    assert.ok(dirRecs(line).every((r) => r.wrapper === 'pnpm' && r.layout === 'prefix'), line);
  }
  for (const line of ['pnpm -C /x ls', 'pnpm -C /x exec ls', 'pnpm -C /x run build', 'pnpm install -- -C /x', 'yarn -C /x install']) assert.deepEqual(dirRecs(line), [], line);
});

// Failure caught (R2-B3 / R2-B4 / R2-B2 / R2-B1): pnpm's `-r` took `install` as its value (no record at all); a shell variable named `constructor` threw out of the line's assignment table; the session's own npm_config_cache
// was never read; a plain `npm ci` had no node_modules record.
test('#991 R2: pnpm no-value flags keep the subcommand; a variable named like an Object member does not throw; the session env is read below the line\'s own; plain `npm ci` records ./node_modules', () => {
  for (const line of ['pnpm -C /x -r install', 'pnpm -C /x --recursive install', 'pnpm -w -C /x install', 'pnpm -C /x --workspace-root add y']) assert.deepEqual(dirRecs(line).map((r) => r.target), ['/x', '/x/node_modules'], line);
  for (const line of ['export constructor=x; npm --version', 'export __proto__=x toString=y; npx ls', 'valueOf=1; npm view r']) assert.doesNotThrow(() => simpleCommands(line), line);
  const sess = (line, env) => simpleCommands(line, { env }).flatMap((c) => (c.wrapperOuts ?? []).filter((o) => o.dir === true).map((o) => ({ target: o.target, layout: o.layout })));
  assert.deepEqual(sess('npm view react', { npm_config_cache: '/x' }), [{ target: '/x', layout: 'npm-cache' }]);
  assert.deepEqual(sess('npm_config_cache=/y npm view react', { npm_config_cache: '/x' }), [{ target: '/y', layout: 'npm-cache' }], 'the line\'s own value replaces the session\'s');
  assert.deepEqual(sess('export npm_config_cache=/y; npm view react', { npm_config_cache: '/x' }), [{ target: '/y', layout: 'npm-cache' }]);
  assert.deepEqual(sess('npm view react', { HOME: '/x', PATH: '/bin' }), [], 'HOME of the session is npm\'s default place, no setting');
  assert.deepEqual(dirRecs('npm view react'), [], 'no env given: nothing read');
  assert.deepEqual(dirRecs('npm ci').map((r) => r.target), ['node_modules']);
  assert.deepEqual(dirRecs('npm ci --prefix /x').map((r) => r.target), ['/x', '/x/node_modules']);
});

// Failure caught (edit 6): env keys the list did not hold (`pnpm_config_cache_dir`, `npm_config_virtual_store_dir`, `YARN_CACHE_FOLDER`, `BUN_INSTALL_CACHE_DIR`) and `HOME`, under which npm writes <HOME>/.npm/_logs.
test('#991: environment keys: every [p]npm_config_<directory option>, the yarn / bun keys, and HOME for npx / npm (<HOME>/.npm, the npm layout); removal by env -u / -i is honoured; an unsure env option keeps it', () => {
  for (const [line, want] of [
    ['pnpm_config_cache_dir=/x pnpm dlx ls', rec('/x', 'pnpm', 'unknown')], ['npm_config_virtual_store_dir=/x npx ls', rec('/x', 'npx', 'unknown')], ['npm_config_global_dir=/x npx ls', rec('/x', 'npx', 'unknown')],
    ['NPM_CONFIG_STORE_DIR=/x npx ls', rec('/x', 'npx', 'unknown')], ['YARN_CACHE_FOLDER=/x yarn dlx ls', rec('/x', 'yarn', 'unknown')], ['YARN_GLOBAL_FOLDER=/x yarn dlx ls', rec('/x', 'yarn', 'unknown')],
    ['BUN_INSTALL_CACHE_DIR=/x bunx ls', rec('/x', 'bunx', 'unknown')], ['HOME=/x npx ls', rec('/x/.npm', 'npx', 'npm-cache')], ['HOME=/x/ npm ls', rec('/x/.npm', 'npm', 'npm-cache')], ['env HOME=/x npx ls', rec('/x/.npm', 'npx', 'npm-cache')],
  ]) assert.deepEqual(dirRecs(line), [want], line);
  assert.deepEqual(dirRecs('HOME=/x pnpm dlx ls'), [], 'HOME is npm\'s: no pnpm record');
  assert.deepEqual(dirRecs('HOME=/x ls'), [], 'only a runner is read');
  assert.deepEqual(dirRecs('npm_config_cache=/x env -u npm_config_cache npx ls'), [{ target: '/x', wrapper: 'npx', dir: true, layout: undefined }], 'removed again before the runner: no npm-cache record of this reading, but the unwrap reading (#1042) still reads the setting: its layout-less record stays (more readings, never fewer)');
  assert.deepEqual(dirRecs('env -i npm_config_cache=/x npx ls'), [rec('/x', 'npx', 'npm-cache')], '-i clears the environment, then the assignment is set');
  assert.deepEqual(dirRecs('npm_config_cache=/x env --foo npx ls'), [rec('/x', 'npx', 'npm-cache')], 'an unknown env option: the removal may not have happened');
});

// Failure caught: the file-record dedupe merged a file and a directory of one name (`time -o c npx --cache c ls`), hiding one of them; a repeated directory must count once for the cap.
test('#991: a directory record and a file record of one name are two records; a repeated directory is one', () => {
  const c = simpleCommands('time -o c npx --cache c ls')[0];
  assert.deepEqual(c.wrapperOuts.map((o) => [o.target, o.dir === true]).sort(), [['c', false], ['c', true]]);
  assert.equal(simpleCommands('npx --cache /x --cache /x ls')[0].wrapperOuts.length, 1);
});

// Failure caught: the shared cap of 16 was off by one for a `--cache` (two records) or the dir records escaped it; the over-cap text names "output files" and the git guard refuses a truncated line too.
test('#991: the 16-record cap counts directory records: 15 files + 1 --logs-dir is allowed, 15 files + 2 directories is truncated; a `--cache` is one record', () => {
  const t15 = Array.from({ length: 15 }, (_, i) => `time -o /tmp/t${i}`).join(' ');
  assert.equal(simpleCommands(`${t15} npx --logs-dir /tmp/l ls`).truncated, false);
  assert.equal(simpleCommands(`${t15} npx --cache /tmp/c ls`).truncated, false, 'one record, not two');
  const over = simpleCommands(`${t15} npx --logs-dir /tmp/l --cache /tmp/c ls`);
  assert.equal(over.truncated, true);
  assert.match(over.refused ?? '', /more than 16 possible output files/);
  assert.equal(simpleCommands(`npx ${Array.from({ length: 17 }, (_, i) => `--logs-dir=/tmp/l${i}`).join(' ')} ls`).truncated, true);
});

// #1004: on macOS `script [opts] file cmd...` a -c after the file is the child's (git -c k=v), not util-linux's `-c TEXT`; both readings are judged
test('#1004: a -c after script\'s typescript file is the child\'s; the util-linux `sh -c` reading stays an extra child', () => {
  const G = ['git', 'pu' + 'sh', 'origin', 'ma' + 'in'].join(' ');
  const gc = `git -c k=v ${['pu' + 'sh', 'origin', 'ma' + 'in'].join(' ')}`;
  for (const line of [`script -q /dev/null ${gc}`, `script /dev/null ${gc}`]) {
    const a = argvs(line);
    assert.ok(a.includes(gc), line);
    assert.ok(a.includes('sh -c k=v'), line);
  }
  // a -c among script's own options (before the file) is util-linux's alone, as before
  assert.ok(!argvs(`script -qc 'git status' /dev/null`).includes('git status /dev/null'));
  assert.ok(argvs(`script -qc '${G}' /dev/null`).includes(G));
});

// Failure caught (R3-S2): a repeated directory record dropped the `tree` flag of the second (`--prefix x/node_modules --prefix x`, a runner read twice), so `npm ci`'s emptying of x/node_modules was judged as a plain directory.
test('#991 R3-S2: a repeated record keeps the tree flag; plain `npm ci` walks up, an exact CLI prefix does not, an env prefix or an abbreviation is one more reading', () => {
  const trees = (line, env) => simpleCommands(line, env ? { env } : {}).flatMap((c) => (c.wrapperOuts ?? []).filter((o) => o.dir === true && o.tree === true).map((o) => ({ target: o.target, up: o.up === true })));
  assert.deepEqual(trees('npm ci --prefix x/node_modules --prefix x').map((r) => r.target), ['x/node_modules', 'x/node_modules/node_modules']);
  assert.deepEqual(trees('npx --prefix x/node_modules npm ci --prefix x').map((r) => r.target), ['x/node_modules']);
  assert.deepEqual(trees('npm ci'), [{ target: 'node_modules', up: true }]);
  assert.deepEqual(trees('npm ci --pref x').map((r) => r.up), [false, true], 'an abbreviation is read as a prefix too, and the walk up stays');
  assert.deepEqual(trees('npm_config_prefix=x npm ci').map((r) => r.up), [false, true]);
  assert.deepEqual(trees('npm ci -C x'), [{ target: 'x/node_modules', up: false }]);
});

// #1028: a line holding a util-linux-only long option has no BSD reading. Failure caught: `script --log-timing timing.log ./session.log -c true` took `timing.log` for the BSD typescript and judged
// `./session.log -c true` as a command (a path-run of the transcript), so an old push in that transcript refused recording `true`.
test('#1028: a script line with a literal util-linux long option yields only the -c child, no BSD path-run child', () => {
  const a = argvs('script --log-timing timing.log ./session.log -c true');
  assert.ok(a.includes('sh -c true'));
  assert.ok(!a.includes('./session.log -c true'), a.join(' | '));
  assert.ok(argvs('script -q /dev/null ./run.sh -c true').includes('./run.sh -c true'), 'control: the BSD line keeps its child');
});

// #1029: `c` inside a short-option cluster takes the rest of the word (util-linux reads it so). Failure caught: `script -qc"git push origin main" /dev/null` emitted only the outer `script`, the push was never judged.
test('#1029: a glued -qc"TEXT" / -qcTEXT cluster emits TEXT as the child command', () => {
  assert.ok(argvs('script -qc"git status" /dev/null').includes('git status'));
  assert.ok(argvs('script -qcgit\\ status /dev/null').includes('git status'));
  assert.ok(argvs('script -qc"git status"').includes('git status'));
  assert.ok(!argvs('script -qc"git status" /dev/null').includes('git status /dev/null'));
});

// PR #1163 round 1 (R1-B1..B5): leftovers of the script option reading. Failures caught: (B1) a literal long option with no -c child dropped both log files from the write checks; (B2) an expansion inside an option
// cluster (`-q"$FLAGS"`) discarded the timing log already read; (B3) a dash-prefixed log name (`--log-out -capture.log`) was read as a glued -c and hid the real `-c date`; (B4) an expansion in a long option's VALUE
// kept the BSD reading, so `-q` became a candidate output file; (B5) `-qctsc /dev/null` took `/dev/null` for the command.
test('PR #1163 R1: script wrapper outputs and -c child across literal long options, expansions and dash-prefixed values', () => {
  assert.deepEqual(outsOf('script --log-timing timing.log session.log'), ['timing.log', 'session.log']); // B1
  assert.ok(outsOf('script --log-timing timing.log -q"$FLAGS" -c true /dev/null').includes('timing.log')); // B2
  assert.ok(argvs('script --log-out -capture.log -c date').includes('sh -c date')); // B3
  assert.ok(!argvs('script --log-out -capture.log -c date').includes('sh -c apture.log'));
  assert.ok(!outsOf('script --command="echo $HOME" -q /dev/null').includes('-q')); // B4
  assert.ok(outsOf('script --$X -q /dev/null ls').includes('-q'), 'control (#1009): an expansion in the option NAME keeps the BSD candidates');
  assert.ok(argvs('script -qctsc /dev/null').includes('tsc')); // B5
  assert.ok(argvs('script -qc"git status" /dev/null').includes('git status'), 'control (#1029)');
});

// PR #1163 round 2 (R2-B1..B3). Failures caught: (B1) `script -q session.log` (no child: it starts the default shell and opens session.log) recorded no output, so a protected file went unchecked; (B2) an abbreviated
// `--comm=date` / `--co TEXT` consumed the child text without judging it, and with two -c the FIRST was judged where getopt keeps the LAST; (B3) `script --help` / `--version` exit before opening any file, they must record none.
test('PR #1163 R2: script outputs for a child-less short-option line, help / version early exits, and a -c child by long-option prefix or as the last -c', () => {
  assert.deepEqual(outsOf('script -q session.log'), ['session.log']); // B1
  for (const l of ['script --help', 'script --version', 'script --he', 'script --vers', 'script -h', 'script -V', 'script -qh']) assert.deepEqual(outsOf(l), [], l); // B3
  assert.ok(outsOf('script -q').includes('typescript'), 'control: no help option, the default file is written');
  assert.ok(argvs('script --comm=date /dev/null').includes('sh -c date')); // B2
  assert.ok(argvs("script --co 'git push origin main' /dev/null").includes('git push origin main'));
  assert.ok(argvs("script -c true -c 'git push origin main' /dev/null").includes('git push origin main'));
  assert.ok(!argvs("script -c true -c 'git push origin main' /dev/null").includes('sh -c true'));
});

// PR #1163 round 3 (R3-B1). Failure caught: a CHILD's help / version flag (`script -q session.log du -h`, `git --version`) looked like script's own early exit, so the BSD transcript file the macOS script writes before
// running the child was dropped from the record and a protected file went unchecked.
test('PR #1163 R3-B1: a child\'s -h / -V / --version never hides the BSD transcript file; script\'s own help / version still records none', () => {
  assert.deepEqual(outsOf('script -q session.log du -h'), ['session.log']);
  assert.deepEqual(outsOf('script -q x.log git --version'), ['x.log']);
  assert.deepEqual(outsOf('script -q x.log df -h'), ['x.log']);
  assert.deepEqual(outsOf('script -q x.log python -V'), ['x.log']);
  for (const l of ['script --help', 'script --version', 'script --he', 'script -h', 'script -V', 'script -qh', 'script -h x.log', 'script -qV x.log']) assert.deepEqual(outsOf(l), [], l);
  // (R5-B1) a letter inside an expanded variable NAME is no option: `-q"$OPTIONS"` may run as `-q`, the BSD file stays recorded; a literal letter BEFORE the expansion still counts
  for (const l of ['script -q"$OPTIONS" session.log ls', 'script -q$VERBOSE session.log ls', 'script -q${HOME} session.log ls']) assert.ok(outsOf(l).includes('session.log'), l);
  assert.deepEqual(outsOf('script -O$X session.log ls'), ['$X']);
  // (the t / T / c step reading is unchanged by an expansion: a trailing t still takes the next word, so the file is the one after it)
  assert.ok(outsOf('script -q$Xt 0 session.log ls').includes('session.log'), 'script -q$Xt 0 session.log ls');
  // (R6-B1) a trailing t / T / c after an expansion is an unknown: `$opt` may be a variable named `opt` (unset: BSD runs `-q session.log ls`), so the next word stays a transcript candidate beside the one a t value would leave
  for (const l of ['script -q$opt session.log ls', 'script -q"$opt" session.log ls', 'script -q${X}T session.log ls', 'script -q$Xc session.log ls']) assert.ok(outsOf(l).includes('session.log'), l);
  assert.ok(outsOf('script -q$Xt 0 session.log ls').includes('0'), 'script -q$Xt 0 session.log ls (the variable-name reading: 0 is the file)');
  assert.ok(!outsOf('script -qt session.log ls').includes('session.log'), 'a literal trailing t still takes its value');
  // (R7-B1) the variable-name reading goes on reading options from the next word, so a following -t / -T value cannot hide the file; a chain of such forks reaches the file each reading reaches
  for (const l of ['script -q"$opt" -t 1 session.log ls', 'script -q"$opt" -t 1 -q"$opt" -T x out.log ls']) assert.ok(outsOf(l).includes(l.includes('out.log') ? 'out.log' : 'session.log'), l); // (R8-S1: the second line forks twice, each trailing t / T after an expansion; an implementation following only the first fork stops at `x`)
  // (R8-B1) the variable-name reading continues only the BSD option walk: util-linux never sees the suffix, so the full line's -k (util-linux refuses) leaves `-T .env` the child's own option, no write
  assert.ok(!outsOf('script -k -q"$opt" /dev/null ls -T .env').includes('.env'), 'script -k -q"$opt" /dev/null ls -T .env');
  assert.ok(outsOf('script -k -q"$opt" /dev/null ls').includes('/dev/null'), 'control: the BSD transcript stays recorded');
  // (R8-W1 / #1166) the BSD walk reads each word once, however many ambiguous words follow each other (it was Fibonacci in their number)
  { const line = 'script ' + Array.from({ length: 40 }, () => '-q$opt').join(' ') + ' out.log ls'; const t0 = Date.now(); const o = outsOf(line); assert.ok(Date.now() - t0 < 1000, 'linear'); assert.ok(o.includes('out.log'), 'still reaches the file'); }
  assert.ok(outsOf('script -q$Xt 0 session.log ls').includes('0') && outsOf('script -q$Xt 0 session.log ls').includes('session.log'), 'script -q$Xt 0 session.log ls keeps both');
  // (R9-B1) a literal long option AFTER the file never hides the variable-name reading's file: `-q"$opt"` unset is `-q`, BSD opens `.env` as the transcript and only then fails to run `--help`
  assert.ok(outsOf('script -q"$opt" .env --help').includes('.env'), 'script -q"$opt" .env --help');
  // (a literal long option among the leading options is util-linux's alone: no BSD file is added)
  assert.deepEqual(outsOf('script --quiet out.log'), ['out.log']);
  assert.deepEqual(outsOf('script --log-out x'), ['x']);
});

// (R3-B2) util-linux opens the default `typescript` only when no out / in log option was given; a timing-only log leaves it.
test('PR #1163 R3-B2: an explicit out / in log option replaces the default typescript; a timing-only log keeps it', () => {
  // (R4-B1) an attached -O / -I / -B value: BSD rejects the option (writes nothing), util-linux records only that path, never the default `typescript`
  for (const [l, want] of [['script -O/tmp/session.log -c true', ['/tmp/session.log']], ['script -I/tmp/in.log -c true', ['/tmp/in.log']], ['script -B/tmp/io.log -c true', ['/tmp/io.log']],
    ['script -q -t0 x.log ls', ['x.log', '0']], ['script -q x.log', ['x.log']], ['script -q', ['typescript']]]) assert.deepEqual(outsOf(l), want, l);
  for (const [l, want] of [['script -O /tmp/l', ['/tmp/l']], ['script --log-out=/tmp/l', ['/tmp/l']], ['script -I /tmp/l', ['/tmp/l']], ['script -B /tmp/l', ['/tmp/l']], ['script --log-io /tmp/l', ['/tmp/l']],
    ['script -t/tmp/l', ['typescript', '/tmp/l']], ['script --log-timing=/tmp/l', ['/tmp/l', 'typescript']], ['script -O /tmp/l /tmp/f', ['/tmp/l', '/tmp/f']]]) assert.deepEqual(outsOf(l), want, l);
});

// #1356 #1369: the commands inside a process substitution (a reader that runs beside its host command: `git … > >(sh)`) carry `up[].psub`; a command substitution, a backtick, a subshell and a plain command never do.
// Failure caught: the files guard cannot tell `git … > >(sh)` (the substitution's `sh` is emitted before git with a default `;`) from a `(sh)` group that closed before git, and either denies every grouped line or allows the process-substitution reader.
test('#1356: a command inside a process substitution carries up.psub; other substitutions and groups do not', () => {
  const psub = (l) => simpleCommands(l).filter((c) => (c.up ?? []).some((u) => u.psub === true)).map((c) => c.argv[0]);
  assert.deepEqual(psub('git grep x > >(sh)'), ['sh']);
  assert.deepEqual(psub('git grep x 2> >(sh)'), ['sh']);
  assert.deepEqual(psub('cat <(sh -n f) f'), ['sh']);
  assert.deepEqual(psub('exec 3> >(sh); git grep x >&3'), ['sh']);
  for (const l of ['echo $(sh)', 'echo `sh`', '(sh) && git grep x', 'git -C "$(git rev-parse --show-toplevel)" apply x', 'sh -n f | cat && git grep x']) assert.deepEqual(psub(l), [], l);
});
