// Why (#352 R5-B1, R5-F1, R5-F2): a loop's body runs again after it ran, so a command early in the body meets what the body itself left behind (a branch, an alias, a push.default change): the
// second iteration of `for i in 1 2; do git push origin HEAD; npm run setup; done` pushes the branch `setup` switched to. The guard walked a body once, forward only, and its first fix for loop words
// replayed the WHOLE text from the whole line's differences, which lost a switch made before the loop (R5-B1) and refused changes made before or after it (R5-F1).
// (R6: what one reading of a loop word leaves IS carried into every other reading, and the carry is taken after every body command, a loop being judged to a fixpoint: guard-loop-fixpoint.test.mjs.)
// Rule held here: every loop (for / while / until, with or without an unsure variable, on a line or in a script) is judged from its entry state, and again from entry + what the BODY left (the carry)
// until nothing grows; changes outside the loop are never part of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve, dirname, basename } from 'node:path';
// (Windows: the guard resolves a directory to D:\\work\\repo; the fake repositories are named by their POSIX path)
const unwin = (d) => String(d).replace(/^[A-Za-z]:/, '').replaceAll('\\', '/');
import { evaluateGitCommand } from '../pipeline/hooks/lib/git-policy.mjs';

const PUSH = 'pu' + 'sh';
const MAIN = 'ma' + 'in';
const GIT_ROOT = '/work/repo';
const PB = 'git ' + PUSH; // a bare push
const SWITCH_MAIN = 'git switch ' + MAIN;
const SHIP = 'git config alias.ship "' + PUSH + ' origin ' + MAIN + '"';

function fakeFs(root, files) {
  const abs = (p) => resolve(root, p);
  const F = Object.fromEntries(Object.entries(files).map(([k, v]) => [abs(k), v]));
  const D = new Set([root, '/home/u'].map((p) => resolve(p)));
  for (const p of Object.keys(F)) for (let d = dirname(p); d !== dirname(d); d = dirname(d)) D.add(d);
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
// (the repository at GIT_ROOT is on agent/x; any other directory, /work/other for one, is a repository on main)
const run = (cmd, files = {}) => evaluateGitCommand(cmd, {
  cwd: GIT_ROOT, home: '/home/u', currentBranch: (d) => (unwin(d).startsWith(GIT_ROOT) ? 'agent/x' : MAIN), pushDestination: () => null, issueLabels: () => [], realpath: (p) => p, ...fakeFs(GIT_ROOT, files),
});
// package.json whose `setup` script is `setup`; `other` is harmless
const pkg = (setup) => ({ 'package.json': JSON.stringify({ name: 'x', scripts: { setup, other: 'echo hi' } }) });
const script = (setup, text) => ({ ...pkg(setup), 'run.sh': `#!/bin/bash\n${text}\n` });
const RUN_SH = `bash ${GIT_ROOT}/run.sh`;
const BRANCH = /cannot determine the current branch/;
const ALIAS = /the git alias "ship" may have been \(re\)defined/;
const DIRS = /cannot determine the current branch|pushing to main is blocked/; // (the next iteration's directory is a repository on main, or is not known)
const CONFIG = /changes upstream\/push configuration/;

function denies(what, cmd, files, reason) {
  const r = run(cmd, files);
  assert.equal(r.decision, 'deny', `${what}: allowed`);
  assert.match(r.reason, reason, `${what}: ${r.reason}`);
}
function allows(what, cmd, files) {
  const r = run(cmd, files);
  assert.equal(r.decision, 'allow', `${what}: ${r.reason}`);
}

test('#352 R5-B1: a branch switched BEFORE the loop does not hide what the loop body leaves for its next iteration', () => {
  denies('line', `git switch agent/x || exit 1; for s in setup other; do ${PB} origin HEAD; npm run $s; done`, pkg(SWITCH_MAIN), BRANCH);
  denies('script', RUN_SH, script(SWITCH_MAIN, `git switch agent/x || exit 1; for s in setup other; do ${PB} origin HEAD; npm run $s; done`), BRANCH);
  denies('prefix alias', `git config alias.st status; for s in setup other; do git ship; npm run $s; done`, pkg(SHIP), ALIAS);
});

test('#352 R5-F2: a loop with no variable that reaches a command is judged for its next iteration too (for / while / until, on the line or in a script)', () => {
  const body = `${PB} origin HEAD; npm run setup`;
  for (const [what, loop] of [['for', `for i in 1 2; do ${body}; done`], ['while', `while [ ! -f stop ]; do ${body}; done`], ['until', `until [ -f stop ]; do ${body}; done`]]) {
    denies(`${what} on the line`, loop, pkg(SWITCH_MAIN), BRANCH);
    denies(`${what} in a script`, RUN_SH, script(SWITCH_MAIN, loop), BRANCH);
  }
  denies('nested loops', `for i in 1 2; do for j in a b; do ${PB} origin HEAD; done; npm run setup; done`, pkg(SWITCH_MAIN), BRANCH);
  denies('a loop in a function body', `f() { for i in 1 2; do ${body}; done; }; f`, pkg(SWITCH_MAIN), BRANCH);
});

test('#352 R5-F2: a state change made directly late in the body reaches the early commands of the next iteration', () => {
  denies('switch', `for i in 1 2; do ${PB} origin HEAD; git switch ${MAIN}; done`, {}, BRANCH);
  denies('checkout', `while true; do ${PB} origin HEAD; git switch ${MAIN}; done`, {}, BRANCH);
  denies('alias', `for i in 1 2; do git ship; ${SHIP}; done`, {}, ALIAS);
  denies('alias, in a script', RUN_SH, script('echo', `while true; do git ship; ${SHIP}; done`), ALIAS);
  denies('push.default', `for i in 1 2; do ${PB}; git config push.default upstream; done`, {}, CONFIG);
  denies('branch -u', `for i in 1 2; do ${PB}; git branch -u origin/${MAIN}; done`, {}, CONFIG);
  denies('alias through a package script', `for i in 1 2; do git ship; npm run setup; done`, pkg(SHIP), ALIAS);
  denies('push.default through a package script', `until false; do ${PB}; npm run setup; done`, pkg('git config push.default upstream'), CONFIG);
});

test('#352 R5-F1 allow twins: a change made before or after the loop is not carried into its body', () => {
  allows('alias made before the loop, used in it', 'git config alias.st status; for f in a b; do git st $f; done');
  allows('branch switched after the loop', `for f in a b; do git add $f; git commit -m $f; ${PB} origin HEAD; done; git switch ${MAIN}`);
  allows('push.default after the loop', `for f in a b; do git add $f; ${PB}; done; git config push.default upstream`);
  allows('branch -u after the loop', `for f in a b; do git add $f; ${PB}; done; git branch -u origin/${MAIN}`);
  allows('alias made after the loop', `for f in a b; do git ship; done; ${SHIP}`);
  allows('in a script', RUN_SH, script('echo', `git config alias.st status; for f in a b; do git st $f; done; git switch ${MAIN}`));
});

test('#352 R5 allow twins: a branch made before the loop, a switch inside it, or a loop that leaves no git state is not refused', () => {
  allows('checkout -b before, push after', `git checkout -b agent/x || exit 1; for f in a b; do git add $f; done; ${PB} -u origin HEAD`);
  allows('switch and push in the body', `for b in agent/a agent/b; do git switch $b && ${PB} origin HEAD; done`);
  allows('switch and push in the body, then a switch after', `for b in agent/a agent/b; do git switch $b && ${PB} origin HEAD; done; git switch ${MAIN}`);
  allows('no git state', 'for f in a b; do echo $f; done');
  allows('no git state, a push after', `for i in 1 2; do echo $i; git status; done; ${PB} origin HEAD`);
  allows('while read, a push after', `while read l; do echo $l; done < f; ${PB} origin HEAD`);
  allows('two loops one after the other', 'for f in a b; do git add $f; done; for g in c d; do git commit -m $g; done');
  allows('a harmless package script in a loop', `for i in 1 2; do ${PB} origin HEAD; npm run other; done`, pkg(SWITCH_MAIN));
  allows('a harmless setup script', `while true; do ${PB} origin HEAD; npm run setup; done`, pkg('echo setup'));
  allows('a harmless alias in a loop', 'for i in 1 2; do git ship; git config alias.st status; done');
});

// Why (#352 R5, directory loop-back): a body that moves to another directory starts its next iteration THERE: `git push origin HEAD; cd /work/other` pushes /work/other's branch the second time round.
// The body is judged again from the directory it ended in (unknown when it cannot be named), then from an unknown one when that moves again (`cd ..` goes up every time).
test('#352 R5: a directory the body changes to is where its next iteration starts', () => {
  for (const [what, loop] of [
    ['absolute cd', `for i in 1 2; do ${PB} origin HEAD; cd /work/other; done`],
    ['relative cd', `for i in 1 2; do ${PB} origin HEAD; cd ../other; done`],
    ['cd to a variable', `X=/work/other; for i in 1 2; do ${PB} origin HEAD; cd "$X"; done`],
    ['pushd', `for i in 1 2; do ${PB} origin HEAD; pushd /work/other; done`],
    ['cd up every time', `while true; do ${PB} origin HEAD; cd ..; done`],
    ['cd chained', `for i in 1 2; do ${PB} origin HEAD; cd ../other && echo; done`],
    ['cd to a place not named', `for i in 1 2; do ${PB} origin HEAD; cd "$(mktemp -d)"; done`],
  ]) {
    denies(what, loop, {}, DIRS);
    denies(`${what}, in a script`, RUN_SH, script('echo', loop), DIRS);
  }
});
test('#352 R5 allow twins: a body that stays in the repository, or moves only in a subshell, is not refused', () => {
  allows('cd into a subdirectory and push, then back', `for i in 1 2; do cd sub && ${PB} origin HEAD; cd ..; done`);
  allows('cd into a subdirectory of the repository by its full path', `for i in 1 2; do cd ${GIT_ROOT}/sub && ${PB} origin HEAD; done`);
  allows('push, then cd into a subdirectory by its full path', `for i in 1 2; do ${PB} origin HEAD; cd ${GIT_ROOT}/sub; done`);
  allows('subshell cd before the push', `for i in 1 2; do (cd sub && make); ${PB} origin HEAD; done`);
  allows('subshell cd to another repository after the push', `for i in 1 2; do ${PB} origin HEAD; (cd /work/other && make); done`);
  allows('command substitution cd', `for i in 1 2; do ${PB} origin HEAD; echo $(cd /work/other && pwd); done`);
  allows('cd and back', `for i in 1 2; do ${PB} origin HEAD; cd sub && cd ..; done`);
  allows('cd to the repository itself', `for i in 1 2; do ${PB} origin HEAD; cd ${GIT_ROOT}; done`);
  allows('cd into another repository, no push in the loop', 'for i in 1 2; do cd /work/other; git status; done');
  allows('in a script', RUN_SH, script('echo', `for i in 1 2; do (cd sub && make); ${PB} origin HEAD; cd ${GIT_ROOT}/sub; done`));
});
// (#352 R28-F1: `cd a && cd b` moves twice or not at all only when the second cd moves this shell as surely as the first: one a wrapper starts, one in a pipeline stage or the background,
// one whose redirection may fail, chdir (no builtin in bash), or a pair whose first cd is negated (`! cd a && cd b`: b runs only when a FAILED) may leave the body in a)
test('#352 R28-F1: the cd-pair shortcut holds only when the second cd surely moves this shell', () => {
  for (const [what, loop] of [
    ['second cd started by a wrapper', `for i in 1 2; do ${PB} origin HEAD; cd /work/other && env cd ${GIT_ROOT}; done`],
    ['second cd in a pipeline stage', `for i in 1 2; do ${PB} origin HEAD; cd /work/other && cd ${GIT_ROOT} | cat; done`],
    ['second cd with a redirection that may fail', `for i in 1 2; do ${PB} origin HEAD; cd /work/other && cd ${GIT_ROOT} < /missing; done`],
    ['second cd is chdir', `for i in 1 2; do ${PB} origin HEAD; cd /work/other && chdir ${GIT_ROOT}; done`],
    ['second cd in the background', `for i in 1 2; do ${PB} origin HEAD; cd /work/other && cd ${GIT_ROOT} & done`],
    ['first cd negated', `for i in 1 2; do ${PB} origin HEAD; ! cd /work/other && cd ${GIT_ROOT}; done`],
  ]) {
    denies(what, loop, {}, DIRS);
    denies(`${what}, in a script`, RUN_SH, script('echo', loop), DIRS);
  }
  allows('a plain pair out and back', `for i in 1 2; do ${PB} origin HEAD; cd /work/other && cd ${GIT_ROOT}; done`);
  allows('a plain pair out and back, in a script', RUN_SH, script('echo', `for i in 1 2; do ${PB} origin HEAD; cd /work/other && cd ${GIT_ROOT}; done`));
});
// (#352 R29-B1, R29-F1, R29-F2: an option word the shell refuses (`cd -Q`) fails the cd, which stays where it was, and bash's `pushd -n DIR` succeeds without moving: the directory a cd / pushd
// leaves is known only for the options that cannot fail or skip the move (-L, -P; `--` ends the options), in a loop's replay and on the straight line alike)
test('#352 R29-B1/F1/F2: a cd or pushd with an option outside -L / -P leaves the directory unknown', () => {
  for (const [what, line] of [
    ['failing option, in a pair (R29-B1)', `for i in 1 2; do ${PB} origin HEAD; cd /work/other && cd -Q ${GIT_ROOT}; done`],
    ['failing option, after ; (R29-F1)', `for i in 1 2; do ${PB} origin HEAD; cd /work/other; cd -Q ${GIT_ROOT}; done`],
    ['pushd -n in a loop (R29-F2)', `for i in 1 2; do ${PB} origin HEAD; cd /work/other && pushd -n ${GIT_ROOT}; done`],
    ['pushd -n on the straight line (R29-F2)', `cd /work/other && pushd -n ${GIT_ROOT} && ${PB} origin HEAD`],
    ['failing option on the straight line, after ;', `cd /work/other; cd -Q ${GIT_ROOT}; ${PB} origin HEAD`],
    ['zsh cd -s (refuses a symbolic link)', `cd /work/other && cd -s ${GIT_ROOT} && ${PB} origin HEAD`],
  ]) {
    denies(what, line, {}, DIRS);
    denies(`${what}, in a script`, RUN_SH, script('echo', line), DIRS);
  }
  allows('cd -P back to the repository', `cd /work/other && cd -P ${GIT_ROOT} && ${PB} origin HEAD`);
  allows('cd -L -- back to the repository', `cd /work/other && cd -L -- ${GIT_ROOT} && ${PB} origin HEAD`);
  allows('cd -LP back, in a loop', `for i in 1 2; do ${PB} origin HEAD; cd /work/other && cd -LP ${GIT_ROOT}; done`);
  allows('cd -P into a subdirectory and back, in a loop', `for i in 1 2; do ${PB} origin HEAD; cd -P sub && cd ..; done`);
});
// (#352 R30-F3: options, and the `--` that ends them, count only before the first operand. `cd DIR -P` is zsh's two-word `cd OLD NEW` (bash: "too many arguments") and fails, so it stays where it was;
// `cd DIR --` fails the same way and is no bare cd (HOME). The R29 rows again with the dash word after the operand.)
test('#352 R30-F3: a -P / -- after the cd operand makes the cd fail (two operands): the directory is unknown', () => {
  for (const tail of ['-P', '--', '-L']) {
    const cd = `cd ${GIT_ROOT} ${tail}`;
    for (const [what, line] of [
      ['in a pair', `for i in 1 2; do ${PB} origin HEAD; cd /work/other && ${cd}; done`],
      ['after ;', `for i in 1 2; do ${PB} origin HEAD; cd /work/other; ${cd}; done`],
      ['on the straight line, after &&', `cd /work/other && ${cd} && ${PB} origin HEAD`],
      ['on the straight line, after ;', `cd /work/other; ${cd}; ${PB} origin HEAD`],
      ['pushd first, then the cd, in a loop', `for i in 1 2; do ${PB} origin HEAD; cd /work/other && pushd -n ${GIT_ROOT}; ${cd}; done`],
      ['pushd -n first on the straight line', `cd /work/other && pushd -n ${GIT_ROOT} && ${cd} && ${PB} origin HEAD`],
    ]) {
      denies(`${cd} ${what}`, line, {}, DIRS);
      denies(`${cd} ${what}, in a script`, RUN_SH, script('echo', line), DIRS);
    }
  }
  // (the options before the operand still move: the allows of R29 stand)
  allows('cd -P first, then the operand', `cd /work/other && cd -P ${GIT_ROOT} && ${PB} origin HEAD`);
  allows('cd -L x', `cd /work/other && cd -L ${GIT_ROOT} && ${PB} origin HEAD`);
  allows('cd -- operand', `cd /work/other && cd -- ${GIT_ROOT} && ${PB} origin HEAD`);
  allows('cd -P sub && cd .. in a loop', `for i in 1 2; do ${PB} origin HEAD; cd -P sub && cd ..; done`);
});
// (#494: `cd -P` goes to the real directory and a `..` after it to the real parent, while the walk's directories are lexical: `cd -P link && cd .. && push` was judged in /work/repo and ran in /work/other (main). A physical cd is
// followed only when the directory it starts from and its target hold no symlink; the last of -L / -P wins, per letter (`-LP` is -P). Link table: /work/repo/link -> /work/other/sub, a repository on main.)
test('#494: a physical cd (-P) through a symlink leaves the directory unknown; through real directories, or a logical cd, it is followed', () => {
  const links = { [`${GIT_ROOT}/link`]: '/work/other/sub' };
  const at = (cmd) => evaluateGitCommand(cmd, {
    cwd: GIT_ROOT, home: '/home/u', currentBranch: (d) => (unwin(d).startsWith(GIT_ROOT) ? 'agent/x' : MAIN), pushDestination: () => null, issueLabels: () => [],
    realpath: (p) => { const q = resolve(p); for (const [l, t] of Object.entries(links)) if (q === resolve(l) || q.startsWith(resolve(l) + '/')) return resolve(t) + q.slice(resolve(l).length); return q; }, ...fakeFs(GIT_ROOT, {}),
  });
  const H = `${PB} origin HEAD`;
  for (const [what, line] of [
    ['cd link, then cd -P ..', `cd link && cd -P .. && ${H}`],
    ['cd -P link, then cd -P ..', `cd -P link && cd -P .. && ${H}`],
    ['cd -P link, then cd ..', `cd -P link && cd .. && ${H}`],
    ['cd -P link, push there', `cd -P link && ${H}`],
    ['bare cd -P with HOME a link, then cd ..', `export HOME=${GIT_ROOT}/link; cd -P && cd .. && ${H}`],
    ['-LP: the last letter wins (physical)', `cd -LP link && cd .. && ${H}`],
  ]) {
    const r = at(line);
    assert.equal(r.decision, 'deny', `${what}: allowed`);
    assert.match(r.reason, BRANCH, `${what}: ${r.reason}`);
  }
  for (const [what, line] of [
    ['cd -P into a real directory, then cd -P ..', `cd sub && cd -P .. && ${H}`],
    ['cd -P into a real directory, then cd ..', `cd -P sub && cd .. && ${H}`],
    ['bare cd -P with HOME a real directory', `export HOME=${GIT_ROOT}/sub; cd -P && cd .. && ${H}`],
    ['a logical cd through the link, then cd ..', `cd link && cd .. && ${H}`],
    ['an absolute -P target does not depend on the directory it starts from', `cd link && cd -P ${GIT_ROOT} && ${H}`],
    ['-PL: the last letter wins (logical)', `cd -PL link && cd .. && ${H}`],
  ]) assert.equal(at(line).decision, 'allow', what);
});
// (#352 R35-B1, R35-B2, R35-F1, R35-F2: ONE rule. A cd / state change is trusted to have run only when it surely did: in a loop's replay a cd REPLACES the places the body may end in only when it is
// certain there (after ;, not in a branch, an inner loop, the background or a pipeline stage, not negated, every level between the loop and it entered by ;, no redirection that can fail on it, on the
// closer of its { } group or on the eval that holds it); any other ADDS its target. A `continue` that reaches the loop ends an iteration where it stands. On the straight line, a change with a
// redirection that can fail is not certain (the directory / branch after it is unknown). (#352 R36: NO redirection is firm, see the R36 test below; R37: no exception for &&, the row "cd back with &>/dev/null after &&" that stood here is a deny there.)
test('#352 R35-B1/B2/F1/F2: a cd or state change that may not have run is not trusted', () => {
  const loopRows = [
    ['failing redirection on the cd back (R35-B1)', `cd /work/other; cd ${GIT_ROOT} < /missing`],
    ['failing output redirection on the cd back', `cd /work/other; cd ${GIT_ROOT} > /missing/f`],
    ['failing redirection on the { } group closer', `cd /work/other; { cd ${GIT_ROOT}; } < /missing`],
    ['failing redirection on the eval that holds the cd', `cd /work/other; eval 'cd ${GIT_ROOT}' < /missing`],
    ['continue before the cd back (R35-B2)', `cd /work/other; continue; cd ${GIT_ROOT}`],
    ['conditional continue before the cd back', `cd /work/other; [ -f stop ] && continue; cd ${GIT_ROOT}`],
    ['continue 2 from an inner loop', `cd /work/other; for j in a; do continue 2; done; cd ${GIT_ROOT}`],
    ['continue in an eval text', `cd /work/other; eval continue; cd ${GIT_ROOT}`],
    ['cd back in a while loop that runs zero times (R35-F1)', `cd /work/other; while false; do cd ${GIT_ROOT}; done`],
    ['cd back in a for loop over no words', `cd /work/other; for j in; do cd ${GIT_ROOT}; done`],
    ['cd back in an eval behind &&', `cd /work/other; false && eval 'cd ${GIT_ROOT}'`],
    ['cd back in an eval behind ||', `cd /work/other; true || eval 'cd ${GIT_ROOT}'`],
    ['cd back in an eval in the background', `cd /work/other; eval 'cd ${GIT_ROOT}' &`],
    ['cd back in an eval piped', `cd /work/other; eval 'cd ${GIT_ROOT}' | cat`],
    ['cd back in an if branch', `cd /work/other; if [ -f x ]; then cd ${GIT_ROOT}; fi`],
    ['relative cd in an inner loop moves again every time', `cd ${GIT_ROOT}/a/b; while [ ! -f stop ]; do cd ..; done`],
  ];
  for (const [what, body] of loopRows) {
    const loop = `for i in 1 2; do ${PB} origin HEAD; ${body}${body.endsWith('&') ? '' : ';'} done`; // (`… & done`: `&;` is a syntax error)
    denies(what, loop, {}, DIRS);
    denies(`${what}, in a script`, RUN_SH, script('echo', loop), DIRS);
  }
  for (const [what, line] of [
    ['straight line: failing redirection on the cd back (R35-F2)', `cd /work/other; cd ${GIT_ROOT} < /missing; ${PB} origin HEAD`],
    ['straight line: failing redirection on the { } group closer', `cd /work/other; { cd ${GIT_ROOT}; } < /missing; ${PB} origin HEAD`],
    ['straight line: failing redirection on the switch', `cd /work/other; git switch agent/x < /missing; ${PB} origin HEAD`],
    // (zsh writes a here-document to a temporary file first: TMPPREFIX=/missing/x makes it fail, and the cd does not run (zsh 5.9))
    ['straight line: a here-document on the cd back', `TMPPREFIX=/missing/x; cd /work/other; cd ${GIT_ROOT} <<E\nx\nE\n${PB} origin HEAD`],
  ]) {
    denies(what, line, {}, DIRS);
    denies(`${what}, in a script`, RUN_SH, script('echo', line), DIRS);
  }
  for (const [what, line] of [
    ['cd back in an eval after ;', `for i in 1 2; do ${PB} origin HEAD; cd /work/other; eval 'cd ${GIT_ROOT}'; done`],
    ['continue of an inner loop only', `for i in 1 2; do ${PB} origin HEAD; cd /work/other; for j in a; do continue; done; cd ${GIT_ROOT}; done`],
    ['break before the cd back (no next iteration from there)', `for i in 1 2; do ${PB} origin HEAD; cd /work/other; if [ -f stop ]; then break; fi; cd ${GIT_ROOT}; done`],
    ['a zero-run inner loop, then the cd back', `for i in 1 2; do ${PB} origin HEAD; cd /work/other; while false; do cd /tmp; done; cd ${GIT_ROOT}; done`],
    ['continue after the cd back', `for i in 1 2; do ${PB} origin HEAD; cd /work/other; cd ${GIT_ROOT}; continue; done`],
    ['straight line: a bare >x in the { } group is no closer', `cd /work/other; { cd ${GIT_ROOT}; >x; }; ${PB} origin HEAD`],
    ['a bare >x in the { } group is no closer, in a loop', `for i in 1 2; do ${PB} origin HEAD; cd /work/other; { cd ${GIT_ROOT}; >x; }; done`],
    ['straight line: a failing redirection on a command that moves nothing', `cd ${GIT_ROOT}; git branch -a > /missing/f; ${PB} origin HEAD`],
  ]) {
    allows(what, line);
    allows(`${what}, in a script`, RUN_SH, script('echo', line));
  }
});
// (#352 R36, the final simple rule: NO redirection is firm. A cd / state change carrying any redirection (`2>/dev/null`, `>&2`, `2>&1`, a heredoc ...) may not have run: `exec 2>&-; cd d >&2` fails
// (bad descriptor) and so does `ulimit -S -n 3; cd d 2>/dev/null` (too many open files). A failed redirection makes the command exit non-zero, so the command chained to it with && still runs only when it ran.)
test('#352 R36-B1/F2: no redirection on a cd or state change is trusted (the R35 allows with 2>/dev/null, >&2, &>/dev/null flip to deny)', () => {
  const loopRows = [
    ['closed stderr, cd back with >&2 (R36-B1)', `exec 2>&-; cd /work/other; cd ${GIT_ROOT} >&2`],
    ['closed stderr, cd back with 2>&1', `exec 1>&-; cd /work/other; cd ${GIT_ROOT} 2>&1`],
    ['lowered descriptor limit, cd back with 2>/dev/null (R36-F2)', `ulimit -S -n 3; cd /work/other; cd ${GIT_ROOT} 2>/dev/null; ulimit -S -n 256`],
    ['cd back with 2>/dev/null (R35 allow flipped)', `cd /work/other; cd ${GIT_ROOT} 2>/dev/null`],
    ['cd back with >/dev/null 2>&1 (R35 allow flipped)', `cd /work/other; cd ${GIT_ROOT} >/dev/null 2>&1`],
    ['cd back in a { } group with 2>/dev/null on its closer (R35 allow flipped)', `cd /work/other; { cd ${GIT_ROOT}; } 2>/dev/null`],
  ];
  for (const [what, body] of loopRows) {
    const loop = `for i in 1 2; do ${PB} origin HEAD; ${body}; done`;
    denies(what, loop, {}, DIRS);
    denies(`${what}, in a script`, RUN_SH, script('echo', loop), DIRS);
  }
  for (const [what, line] of [
    ['straight line: closed stderr, cd back with >&2 (R36-B1)', `exec 2>&-; cd /work/other; cd ${GIT_ROOT} >&2; ${PB} origin HEAD`],
    ['straight line: closed stderr, cd back with 2>&1', `exec 2>&-; cd /work/other; cd ${GIT_ROOT} 2>&1; ${PB} origin HEAD`],
    ['straight line: lowered descriptor limit, cd back with 2>/dev/null (R36-F2)', `cd /work/other; ulimit -S -n 3; cd ${GIT_ROOT} 2>/dev/null; ulimit -S -n 256; ${PB} origin HEAD`],
    ['straight line: lowered descriptor limit, switch with 2>/dev/null', `ulimit -S -n 3; git switch agent/x 2>/dev/null; ulimit -S -n 256; ${PB} origin HEAD`],
    ['straight line: switch with 2>/dev/null (R35 allow flipped)', `cd /work/other; git switch agent/x 2>/dev/null; ${PB} origin HEAD`],
    ['straight line: cd back with 2>/dev/null (R35 allow flipped)', `cd /work/other; cd ${GIT_ROOT} 2>/dev/null; ${PB} origin HEAD`],
    ['straight line: cd back with >&2 (R35 allow flipped)', `cd /work/other; cd ${GIT_ROOT} >&2; ${PB} origin HEAD`],
    // (#529: was an allow above. dash reads `cd D &>/dev/null && P` as `cd D &` then `>/dev/null && P`: the cd ran in a child, the push runs from the old directory)
    ['straight line: cd back with &>/dev/null && push (#529: dash reads the cd as a background job)', `cd /work/other && cd ${GIT_ROOT} &>/dev/null && ${PB} origin HEAD`],
    ['straight line: cd back with 2>/dev/null, then another command, then ;', `cd /work/other; cd ${GIT_ROOT} 2>/dev/null && true; ${PB} origin HEAD`],
  ]) {
    denies(what, line, {}, DIRS);
    denies(`${what}, in a script`, RUN_SH, script('echo', line), DIRS);
  }
  // (#530 / #545, was refused by R37-F1 (a script ending in a redirected switch must not hand it to its caller, still held: the end of the text forgets it, see the eval pair below): a failed redirection stops
  // the command and gives status 1, so a command chained with && runs only when the move happened, and one after `|| exit` (a plain exit) the same. The R36 / R37 rows with && and with || exit flip to allow)
  for (const [what, line] of [
    ['cd back with 2>/dev/null || exit 1, then ;', `cd /work/other; cd ${GIT_ROOT} 2>/dev/null || exit 1; ${PB} origin HEAD`],
    ['cd back with 2>/dev/null && push', `cd /work/other; cd ${GIT_ROOT} 2>/dev/null && ${PB} origin HEAD`],
    ['cd back with >&2 && push', `cd /work/other; cd ${GIT_ROOT} >&2 && ${PB} origin HEAD`],
    ['failing redirection on the cd back, then && push', `cd /work/other && cd ${GIT_ROOT} > /missing/f && ${PB} origin HEAD`],
    ['failing redirection on the checkout, then && push', `cd /work/other && git switch agent/x > /missing/f && ${PB} origin HEAD`],
    ['cd back with 2>/dev/null || { exit 1; }, then ;', `cd /work/other; cd ${GIT_ROOT} 2>/dev/null || { exit 1; }; ${PB} origin HEAD`],
    ['cd back with 2>/dev/null || { echo; exit 1; }, then ;', `cd /work/other; cd ${GIT_ROOT} 2>/dev/null || { echo no >&2; exit 1; }; ${PB} origin HEAD`],
    ['quiet pushd && push', `pushd ${GIT_ROOT} >/dev/null && ${PB} origin HEAD`],
    ['quiet pushd || exit 1, then ;', `pushd ${GIT_ROOT} >/dev/null || exit 1; ${PB} origin HEAD`],
    ['quiet pushd && push && popd', `pushd ${GIT_ROOT} >/dev/null && ${PB} origin HEAD && popd >/dev/null`],
    ['a redirected { } group && push', `{ cd ${GIT_ROOT} >/dev/null 2>&1; } && ${PB} origin HEAD`],
    ['a redirected switch && push', `git switch agent/x 2>/dev/null && ${PB} origin HEAD`],
  ]) {
    const startOther = what.startsWith('cd back') ? line : `cd /work/other; ${line}`; // (the cd-back rows start in /work/other themselves)
    allows(what, startOther);
    allows(`${what}, in a script`, RUN_SH, script('echo', startOther));
  }
  // (still refused: a redirected move nothing proves ran: joined by ;, behind || that does not leave, or settled by another command first)
  for (const [what, line] of [
    ['cd back with 2>/dev/null, then ;', `cd /work/other; cd ${GIT_ROOT} 2>/dev/null; ${PB} origin HEAD`],
    ['cd back with 2>/dev/null || echo, then ;', `cd /work/other; cd ${GIT_ROOT} 2>/dev/null || echo bad; ${PB} origin HEAD`],
    ['cd back with 2>/dev/null || true, then ;', `cd /work/other; cd ${GIT_ROOT} 2>/dev/null || true; ${PB} origin HEAD`],
    ['quiet pushd, then ;', `cd /work/other; pushd ${GIT_ROOT} >/dev/null; ${PB} origin HEAD; popd >/dev/null`],
    // (R1-B1 / R1-F1: `env exit 1` runs in a child and leaves no shell, so it proves nothing about the failed redirection: the push runs from the old directory)
    ['cd back with < /missing/input || env exit 1, then ;', `cd /work/other; cd ${GIT_ROOT} < /missing/input || env exit 1; ${PB} origin HEAD`],
    ['cd back with < /missing/input || { echo; env exit 1; }, then ;', `cd /work/other; cd ${GIT_ROOT} < /missing/input || { echo no >&2; env exit 1; }; ${PB} origin HEAD`],
    ['cd back with 2>/dev/null || env exit 1, then ;', `cd /work/other; cd ${GIT_ROOT} 2>/dev/null || env exit 1; ${PB} origin HEAD`],
    ['cd back with 2>/dev/null || { echo; env exit 1; }, then ;', `cd /work/other; cd ${GIT_ROOT} 2>/dev/null || { echo no >&2; env exit 1; }; ${PB} origin HEAD`],
    // (R2-F1: the wrappers this shell runs itself are no proof either: `command exit 1` (zsh: not found), `noglob exit 1` (bash: unknown), `/usr/bin/time exit 1` (a child) leave nothing, and the line goes on)
    ...['command', 'noglob', '/usr/bin/time'].flatMap((w) => [
      [`cd back with 2>/dev/null || ${w} exit 1, then ;`, `cd /work/other; cd ${GIT_ROOT} 2>/dev/null || ${w} exit 1; ${PB} origin HEAD`],
      [`cd back with 2>/dev/null || { echo; ${w} exit 1; }, then ;`, `cd /work/other; cd ${GIT_ROOT} 2>/dev/null || { echo no >&2; ${w} exit 1; }; ${PB} origin HEAD`],
    ]),
    // (R3-F1: `coproc exit 1` runs the exit in a background subshell (bash 3.2: not found): the keyword is stripped by the parser, so the wrapper mark has to be set there)
    ['cd back with 2>/dev/null || coproc exit 1, then ;', `cd /work/other; cd ${GIT_ROOT} 2>/dev/null || coproc exit 1; ${PB} origin HEAD`],
    ['cd back with 2>/dev/null || { echo; coproc exit 1; }, then ;', `cd /work/other; cd ${GIT_ROOT} 2>/dev/null || { echo no >&2; coproc exit 1; }; ${PB} origin HEAD`],
    // (R4-F1: the unnamed group form `coproc { exit 1; }`: the parser splits at the `{`, so the exit is a bare command of a level opened behind coproc; the group runs in a background subshell, nested or not)
    ['cd back with 2>/dev/null || coproc { exit 1; }, then ;', `cd /work/other; cd ${GIT_ROOT} 2>/dev/null || coproc { exit 1; }; ${PB} origin HEAD`],
    ['cd back with 2>/dev/null || { coproc { exit 1; }; }, then ;', `cd /work/other; cd ${GIT_ROOT} 2>/dev/null || { coproc { exit 1; }; }; ${PB} origin HEAD`],
    ['cd back with < /missing/input || coproc { exit 1; }, then ;', `cd /work/other; cd ${GIT_ROOT} < /missing/input || coproc { exit 1; }; ${PB} origin HEAD`],
    // (R2-F2: a text with a loop reads no failure group, so only the settle step decides here)
    ['cd back with 2>/dev/null || env exit 1, then ; and a loop', `cd /work/other; cd ${GIT_ROOT} 2>/dev/null || env exit 1; ${PB} origin HEAD; for i in 1 2; do :; done`],
    ['cd back with 2>/dev/null || command exit 1, then ; and a loop', `cd /work/other; cd ${GIT_ROOT} 2>/dev/null || command exit 1; ${PB} origin HEAD; for i in 1 2; do :; done`],
  ]) {
    denies(what, line, {}, DIRS);
    denies(`${what}, in a script`, RUN_SH, script('echo', line), DIRS);
  }
});
// (#545: the end of a text settles a redirected move nothing proved: an eval'd file (inline, so no child-process rule) ending in `git switch agent/x 2>/dev/null && true` hands nothing on, and a push after it from main is refused.
// A child script of the same text is refused anyway, so it is no evidence; the file-fed eval is. #530 / F1: the same file with an `|| exit 1` before the `&& true` is proven by the exit and handed on.)
test('#545: an eval\'d file ending in a redirected switch that nothing proved hands no branch on; one proven by || exit does', () => {
  const at = (cmd, files) => evaluateGitCommand(cmd, {
    cwd: '/work/other', home: '/home/u', currentBranch: () => MAIN, pushDestination: () => null, issueLabels: () => [], realpath: (p) => p, ...fakeFs('/work/other', { '/work/other/p.sh': `${PB} origin HEAD\n`, ...files }),
  });
  const line = 'eval "$(cat ./s.sh)"; bash ./p.sh';
  const ends = at(line, { '/work/other/s.sh': 'git switch agent/x 2>/dev/null && true\n' });
  assert.equal(ends.decision, 'deny', 'redirected switch ending the text: allowed');
  assert.match(ends.reason, BRANCH, ends.reason);
  assert.equal(at(line, { '/work/other/s.sh': 'git switch agent/x\n' }).decision, 'allow', 'twin: a plain switch');
  assert.equal(at(line, { '/work/other/s.sh': 'git switch agent/x 2>/dev/null || exit 1 && true\n' }).decision, 'allow', 'F1: proven by || exit 1');
  assert.equal(at(line, { '/work/other/s.sh': 'git switch agent/x || exit 1 && true\n' }).decision, 'allow', 'F1 twin: no redirection');
});
// (#352 R37-F1: the caller trusts the branch a definite script ends on, so a script whose LAST command is a switch that may not have run (a redirection that can fail, a && after a failing command) must not hand it over:
// cwd a repository on main, reset.sh = `git switch agent/x > /missing/f`, the line `bash ./reset.sh; <push>` sends main when the redirection fails)
test('#352 R37-F1: a script / package script that ends in a redirected or conditional switch does not hand the switched branch to its caller', () => {
  const at = (cmd, files) => evaluateGitCommand(cmd, {
    cwd: '/work/other', home: '/home/u', currentBranch: (d) => (unwin(d).startsWith(GIT_ROOT) ? 'agent/x' : MAIN), pushDestination: () => null, issueLabels: () => [], realpath: (p) => p, ...fakeFs('/work/other', files),
  });
  const files = (body) => ({ 'reset.sh': `#!/bin/bash\n${body}\n`, 'package.json': JSON.stringify({ name: 'x', scripts: { reset: body, other: 'echo hi' } }) });
  // (#352 R37-F1, same root: a switch that only a branch body made (if / elif / else / case, a function body, a loop over words not named) is as unsettled when the text ends)
  const bodies = [
    'git switch agent/x > /missing/f', 'git switch agent/x 2>/dev/null', 'false && git switch agent/x',
    'if [ -f x ]; then git switch agent/x; fi', 'if [ -f x ]; then :; elif [ -f y ]; then git switch agent/x; fi', 'if [ -f x ]; then :; else git switch agent/x; fi',
    'case "$1" in a) git switch agent/x;; esac', 'if [ -f x ]; then true && git switch agent/x; fi', 'f() { git switch agent/x; }',
    'for b in $(ls); do git switch agent/x; done', 'while [ -f x ]; do git switch agent/x; done', 'for b in agent/x agent/x; do [ -f x ] && git switch $b; done',
  ];
  for (const body of bodies) {
    for (const [what, caller] of [['bash script', 'bash ./reset.sh'], ['package script', 'npm run reset']]) {
      for (const sep of [';', '&&']) {
        const r = at(`${caller} ${sep} ${PB} origin HEAD`, files(body));
        assert.equal(r.decision, 'deny', `${what} ending in \`${body}\`, then ${sep}: allowed`);
        assert.match(r.reason, DIRS, `${what} \`${body}\` ${sep}: ${r.reason}`);
      }
    }
  }
  // (twin: the same script with a plain switch hands it over -- #352 R38-F2: a script's change never carries over to its caller (owner decision), so the HEAD push is unknown now; the one that names the branch is allowed.
  // The loop over literal words that a script may end in is pinned by the t4 control in guard-script-readings.test.mjs)
  for (const body of ['git switch agent/x']) {
    for (const [what, caller] of [['bash script', 'bash ./reset.sh'], ['package script', 'npm run reset']]) {
      for (const sep of [';', '&&']) {
        const r = at(`${caller} ${sep} ${PB} origin HEAD`, files(body));
        assert.equal(r.decision, 'deny', `twin ${what} ${sep} \`${body}\`: allowed`);
        assert.match(r.reason, DIRS, `twin ${what} ${sep}: ${r.reason}`);
        const named = at(`${caller} ${sep} ${PB} origin agent/x`, files(body));
        assert.equal(named.decision, 'allow', `twin ${what} ${sep}, naming the branch: ${named.reason}`);
      }
    }
  }
});
// (#352 R38: a text hands its caller only what it did at its own top level and surely reached. A level still open when the text ends (a { } group whose closer has a redirection that can fail, a group in a group, an eval /
// bash -c text with one) is never given back by a later command, so a switch made in it was handed over as certain: `{ git switch agent/x; } < /missing` as the last command of reset.sh, then
// `bash ./reset.sh; <push>` from main sends main when the redirection fails)
test('#352 R38: a script / package script ending in a level that may not have run does not hand its switched branch to its caller', () => {
  const at = (cmd, files) => evaluateGitCommand(cmd, {
    cwd: '/work/other', home: '/home/u', currentBranch: (d) => (unwin(d).startsWith(GIT_ROOT) ? 'agent/x' : MAIN), pushDestination: () => null, issueLabels: () => [], realpath: (p) => p, ...fakeFs('/work/other', files),
  });
  const files = (body) => ({ 'reset.sh': `#!/bin/bash\n${body}\n`, 'package.json': JSON.stringify({ name: 'x', scripts: { reset: body, other: 'echo hi' } }) });
  const bodies = [
    // the open level at the end of the text
    '{ git switch agent/x; } < /missing', '{ git switch agent/x; } > /missing', '{ git switch agent/x; } 2>/dev/null', '{ { git switch agent/x; }; } < /missing',
    "eval 'git switch agent/x' < /missing", 'bash -c "git switch agent/x" < /missing',
    // the same in other levels, refused before: pinned
    'false && { git switch agent/x; }', 'true || { git switch agent/x; }', 'if false; then { git switch agent/x; }; fi', 'false && ( git switch agent/x )', '( git switch agent/x ) < /missing',
    'x() { git switch agent/x; }', "trap 'git switch agent/x' USR1",
    // a loop body change is not handed on whatever stops the body running
    'for b in agent/x; do break; git switch $b; done', 'for b in agent/x; do continue; git switch $b; done', 'for b in agent/x; do false && git switch $b; done',
    'for b in agent/x; do { git switch $b; } < /missing; done', 'for b in agent/x; do git switch $b 2>/dev/null; done', '! for b in agent/x; do git switch $b; done',
    'for b in agent/x; do git switch $b; done < /missing', 'false && for b in agent/x; do git switch $b; done', 'for b in agent/x; do if false; then git switch $b; fi; done',
    // (#352 R38-F1: a text with a function / trap hazard hands nothing on: its last command's change is not forgotten by a command after it; the absolute -C form records a branch even under a hazard)
    `trap 'git -C /work/other switch main' EXIT\ngit -C /work/other switch agent/x`,
    `cleanup() { git -C /work/other switch main; }; trap cleanup EXIT\ngit -C /work/other switch agent/x`,
    `git() { :; }\ngit -C /work/other switch agent/x`,
  ];
  for (const body of bodies) {
    for (const [what, caller] of [['bash script', 'bash ./reset.sh'], ['package script', 'npm run reset']]) {
      for (const sep of [';', '&&']) {
        const r = at(`${caller} ${sep} ${PB} origin HEAD`, files(body));
        assert.equal(r.decision, 'deny', `${what} ending in \`${body}\`, then ${sep}: allowed`);
      }
    }
  }
  // (twin: a switch at the text's own top level was handed over; #352 R38-F2: a script's change never carries over to its caller (owner decision), so the HEAD push is unknown and the one that names the branch is the twin)
  for (const [what, caller] of [['bash script', 'bash ./reset.sh'], ['package script', 'npm run reset']]) {
    const r = at(`${caller}; ${PB} origin HEAD`, files('git switch agent/x'));
    assert.equal(r.decision, 'deny', `twin ${what}: allowed`);
    const named = at(`${caller}; ${PB} origin agent/x`, files('git switch agent/x'));
    assert.equal(named.decision, 'allow', `twin ${what}, naming the branch: ${named.reason}`);
  }
});
// (#352 R38-F2, owner decision "never carry over": a text that runs in a CHILD process or can end early on its own (a script file run by path or by bash / sh / zsh, fed on stdin, a package script, a `bash -c` text, a sourced file:
// `return` ends it early and the caller goes on) never hands a state change to its caller. `[ -f skip ] && exit 0` before the switch, `exit 0; git switch`, `cd /x || exit 1; git switch`, `set -e` with a failing command: the walk
// reads the switch as reached and the caller goes on on main. What the text changed, or may have changed, is unknown for the caller afterwards; a text that changed nothing leaves it as it was)
test('#352 R38-F2: a script / package script / bash -c text / sourced file never hands a state change to its caller (it may have ended before it)', () => {
  const at = (cmd, files, cwd = '/work/other') => evaluateGitCommand(cmd, {
    cwd, home: '/home/u', currentBranch: (d) => (unwin(d).startsWith(GIT_ROOT) ? 'agent/x' : MAIN), pushDestination: () => null, issueLabels: () => [], realpath: (p) => p, ...fakeFs(cwd, files),
  });
  const files = (body) => ({ 'reset.sh': `#!/bin/bash\n${body}\n`, 'package.json': JSON.stringify({ name: 'x', scripts: { reset: body, other: 'echo hi' } }) });
  const bodies = [
    '[ -f skip ] && exit 0\ngit switch agent/x', 'exit 0; git switch agent/x', 'cd /x || exit 1; git switch agent/x', 'set -e; false; git switch agent/x', 'return 0 2>/dev/null; git switch agent/x', 'git switch agent/x',
  ];
  const callers = (body) => [
    ['bash script', 'bash ./reset.sh'], ['sh script', 'sh ./reset.sh'], ['zsh script', 'zsh ./reset.sh'], ['script run by path', './reset.sh'], ['package script', 'npm run reset'],
    ['bash -c', `bash -c "${body}"`], ['sh -c', `sh -c "${body}"`], ['sourced file', '. ./reset.sh'], ['source', 'source ./reset.sh'],
    ['bash < file', 'bash < reset.sh'], ['cat file | bash', 'cat reset.sh | bash'], ['bash <(cat file)', 'bash <(cat reset.sh)'],
  ];
  const allowed = [];
  for (const body of bodies) {
    for (const [what, caller] of callers(body)) {
      for (const sep of [';', '&&']) {
        const r = at(`${caller} ${sep} ${PB} origin HEAD`, files(body));
        if (r.decision !== 'deny') allowed.push(`${what} (${caller}) running ${JSON.stringify(body)}, then ${sep}`);
      }
    }
  }
  assert.deepEqual(allowed, [], 'allowed, though the text may have ended before its change');
  // (twins: a text that changes nothing leaves the caller's state as it was: the push from a feature branch is allowed)
  const quiet = { 'build.sh': '#!/bin/bash\necho hi\n', 'package.json': JSON.stringify({ name: 'x', scripts: { build: 'echo hi', other: 'echo hi' } }) };
  for (const caller of ['bash ./build.sh', 'sh ./build.sh', './build.sh', 'npm run build', 'bash -c "echo hi"']) { // (a shell fed on stdin is refused whenever the line mentions a push, changed or not)
    for (const sep of [';', '&&']) {
      const r = at(`${caller} ${sep} ${PB} origin HEAD`, quiet, GIT_ROOT);
      assert.equal(r.decision, 'allow', `twin ${caller} ${sep}: ${r.reason}`);
    }
  }
  // (the startup file a shell reads runs in that child too: BASH_ENV=rc with `[ -f skip ] && exit 0` before its switch hands nothing on either; one that changes nothing is the twin)
  const rc = (body) => ({ rc: `${body}\n`, 'noop.sh': '#!/bin/bash\necho hi\n' });
  for (const sep of [';', '&&']) {
    const r = at(`BASH_ENV=./rc bash ./noop.sh ${sep} ${PB} origin HEAD`, rc('[ -f skip ] && exit 0\ngit switch agent/x'));
    assert.equal(r.decision, 'deny', `BASH_ENV file ending early, then ${sep}: allowed`);
    const ok = at(`BASH_ENV=./rc bash ./noop.sh ${sep} ${PB} origin HEAD`, rc('echo hi'), GIT_ROOT);
    assert.equal(ok.decision, 'allow', `twin: a BASH_ENV file that changes nothing, then ${sep}: ${ok.reason}`);
  }
  // (a push that names its branch after the switching script does not need the state it changed)
  for (const [what, caller] of [['bash script', 'bash ./reset.sh'], ['package script', 'npm run reset']]) {
    const r = at(`${caller}; ${PB} origin agent/x`, files('git switch agent/x'));
    assert.equal(r.decision, 'allow', `named push after ${what}: ${r.reason}`);
  }
});
// (#352 R38-F2, same rule for the other child processes of a text: a ( ) subshell and a $( ) / backtick substitution end early on an `exit` while the line goes on, so a level never hands a state change to the commands after it.
// Held already by the level close (a change in a sub level makes the branches unknown); pinned here, in a line and in a script run by bash, with the twins that change nothing)
test('#352 R38-F2: a subshell / command substitution never hands a state change to the commands after it (it may have exited before it)', () => {
  const at = (cmd, files, cwd) => evaluateGitCommand(cmd, {
    cwd, home: '/home/u', currentBranch: (d) => (unwin(d).startsWith(GIT_ROOT) ? 'agent/x' : MAIN), pushDestination: () => null, issueLabels: () => [], realpath: (p) => p, ...fakeFs(cwd, files),
  });
  const levels = [
    '( exit 0; git switch agent/x ); PUSH', '( [ -f s ] && exit 0; git switch agent/x ) && PUSH', 'x=$(exit 0; git switch agent/x); PUSH', 'echo "$( [ -f s ] && exit 0; git switch agent/x )"; PUSH',
    'echo `exit 0; git switch agent/x`; PUSH', '( git switch agent/x ); PUSH', 'x=$(git switch agent/x); PUSH', '( cd /work/repo && git switch agent/x ); PUSH',
    'git switch agent/x || exit 1; ( git switch main; exit 0; git switch agent/x ); PUSH', 'git switch agent/x || exit 1; x=$(git switch main; exit 0; git switch agent/x); PUSH',
  ];
  const HEAD = `${PB} origin HEAD`;
  for (const l of levels) {
    const line = l.replace('PUSH', HEAD);
    assert.equal(at(line, {}, '/work/other').decision, 'deny', `line: ${line}`);
    assert.equal(at('bash ./run.sh', { 'run.sh': `#!/bin/bash\n${line}\n` }, '/work/other').decision, 'deny', `in a script: ${line}`);
    assert.equal(at(line.replace(HEAD, `${PB} origin agent/x`), {}, '/work/other').decision, 'allow', `twin naming the branch: ${line}`);
  }
  // (twins: a level that changes nothing leaves the state as it was, on a feature branch)
  for (const l of ['( echo hi ); PUSH', 'x=$(echo hi); PUSH', 'echo "$(git status)"; PUSH', '( cd sub && ls ) && PUSH']) {
    const line = l.replace('PUSH', HEAD);
    assert.equal(at(line, {}, GIT_ROOT).decision, 'allow', `twin: ${line}`);
    assert.equal(at('bash ./run.sh', { 'run.sh': `#!/bin/bash\n${line}\n` }, GIT_ROOT).decision, 'allow', `twin in a script: ${line}`);
  }
});
// (#352 R36-F1: a loop's own level and depth come from the whole of its range, not from its first listed command, which is a command of a substitution / group / loop in its header)
test('#352 R36-F1: a loop whose header holds a substitution, a group or a loop is judged at its own level', () => {
  const body = (inner) => `${PB} origin HEAD; cd /work/other; ${inner}`;
  const heads = [
    ['for over a substitution', (b) => `for i in $(echo 1 2); do ${b}; done`],
    ['while on a substitution', (b) => `while test "$(cat f)" = go; do ${b}; done`],
    ['while on a { } group', (b) => `while { true; }; do ${b}; done`],
    ['for over a substitution holding a loop', (b) => `for i in $(for j in a; do echo $j; done); do ${b}; done`],
  ];
  const inners = [
    ['a cd in an eval behind &&', `false && eval 'cd ${GIT_ROOT}'`],
    ['a cd in a { } group with a failing redirection', `{ cd ${GIT_ROOT}; } < /missing`],
    ['a cd in a loop that runs zero times', `while false; do cd ${GIT_ROOT}; done`],
  ];
  for (const [hw, head] of heads) {
    for (const [iw, inner] of inners) {
      const loop = head(body(inner));
      denies(`${hw}: ${iw}`, loop, {}, DIRS);
      denies(`${hw}: ${iw}, in a script`, RUN_SH, script('echo', loop), DIRS);
    }
  }
  // (allow twins: the cd back surely runs, whatever the header holds)
  for (const [hw, head] of heads) {
    const loop = head(body(`cd ${GIT_ROOT}`));
    allows(`${hw}: a plain cd back`, loop);
    allows(`${hw}: a plain cd back, in a script`, RUN_SH, script('echo', loop));
  }
  allows('for over a substitution: stays in the repository', `for i in $(echo 1 2); do cd sub && ${PB} origin HEAD; cd ..; done`);
});

// (#352 R37-F2: a loop's own level and depth are not inferred from the commands listed in its range: with no command at its own level (a while / until header that is a group or a loop, the whole body in { } groups or inner loops) the
// shortest one is one level too deep, and the cd back that never ran (a failing redirection on its group, an inner loop that runs zero times) was trusted)
test('#352 R37-F2: a loop with no command at its own level keeps its own level and depth', () => {
  const rows = [
    ['while on a { } group, the body all in { } groups: a failing redirection on the cd back',
      `while { true; }; do { ${PB} origin HEAD; }; { cd /work/other; }; { cd ${GIT_ROOT}; } < /missing; done`,
      `while { true; }; do { ${PB} origin HEAD; }; { cd /work/other; }; { cd ${GIT_ROOT}; }; done`],
    ['while on a loop, the body all in inner loops: a cd back in a loop that runs zero times',
      `while for j in a; do true; done; do for k in 1; do ${PB} origin HEAD; done; for k in 1; do cd /work/other; done; while false; do cd ${GIT_ROOT}; done; done`,
      `while for j in a; do true; done; do for k in 1; do ${PB} origin HEAD; done; for k in 1; do cd /work/other; done; cd ${GIT_ROOT}; done`],
  ];
  for (const [what, deny, twin] of rows) {
    denies(what, deny, {}, DIRS);
    denies(`${what}, in a script`, RUN_SH, script('echo', deny), DIRS);
    allows(`${what}: plain cd back`, twin);
    allows(`${what}: plain cd back, in a script`, RUN_SH, script('echo', twin));
  }
});

// #362 R39: an alias a text wrote is unknown to its caller afterwards even when the text put the old value back (an exit / return between): the alias writes are logged like the branch writes.
// B1: a script file. F1: a sourced file with a return. F2: a ( ) subshell and a `bash -c` text.
test('#362 R39-B1 / F1 / F2: an alias written and put back by a text that may end early (exit / return) is unsure for its caller', () => {
  const SET_STATUS = 'git config alias.ship status';
  const body = `${SHIP}\n__END__\n${SET_STATUS}`;
  const rows = [
    ['B1: script file with an exit between', `${SET_STATUS}; bash ./reset.sh; git ship`, { 'reset.sh': `#!/bin/bash\n${body.replace('__END__', 'exit 0')}\n` }],
    ['B1: script file, the alias only put back to its value', `${SET_STATUS}; bash ./reset.sh; git ship`, { 'reset.sh': `#!/bin/bash\n${SET_STATUS}\n` }],
    ['F1: sourced file with a return between', `${SET_STATUS}; . ./reset.sh; git ship`, { 'reset.sh': `${body.replace('__END__', 'return 0')}\n` }],
    ['F1: sourced with `source`', `${SET_STATUS}; source ./reset.sh; git ship`, { 'reset.sh': `${body.replace('__END__', 'return 0')}\n` }],
    ['F2: ( ) subshell with an exit between', `${SET_STATUS}; ( ${SHIP}; exit 0; ${SET_STATUS} ); git ship`, {}],
    ['F2: bash -c text with an exit between', `${SET_STATUS}; bash -c '${SHIP.replaceAll('"', '\\"')}; exit 0; ${SET_STATUS}'; git ship`, {}],
    ['F2: command substitution with an exit between', `${SET_STATUS}; x=$( ${SHIP}; exit 0; ${SET_STATUS} ); git ship`, {}],
  ];
  for (const [what, cmd, files] of rows) denies(what, cmd, files, ALIAS);
  // (allow twins: a child that writes no alias leaves a known one alone)
  allows('a script that writes no alias', `${SET_STATUS}; bash ./noop.sh; git ship`, { 'noop.sh': '#!/bin/bash\necho hi\n' });
  allows('a sourced file that writes no alias', `${SET_STATUS}; . ./noop.sh; git ship`, { 'noop.sh': 'echo hi\n' });
  allows('a subshell that writes no alias', `${SET_STATUS}; ( echo hi; exit 0 ); git ship`);
});

// #570: a `!` git alias and a gh shell alias run in a child shell, so what their text changed (it may have exited before the put-back) is unknown to the line afterwards, like any child text.
// Caught: `git x` that switches to main, exits, and has the switch back after it: the line believed it was back on agent/x and pushed main.
test('#570: a `!` git alias / gh shell alias that switches or rewrites an alias and puts it back (an exit between) leaves that unknown for the line', () => {
  const SET_STATUS = 'git config alias.ship status';
  const p = { 'p.sh': `${PB} origin HEAD\n` };
  denies('alias written and put back by a ! git alias', `${SET_STATUS}; git config alias.x '!${SHIP}; exit 0; ${SET_STATUS}'; git x; git ship`, {}, ALIAS);
  denies('branch switched and put back by a ! git alias', `git switch agent/x || exit 1; git config alias.x '!git switch ${MAIN}; exit 0; git switch agent/x'; git x; bash ./p.sh`, p, BRANCH);
  denies('alias written and put back by a gh shell alias', `${SET_STATUS}; gh alias set x '!${SHIP}; exit 0; ${SET_STATUS}'; gh x; git ship`, {}, ALIAS);
  denies('R38-F2: the same text given as -c alias.x=', `git -c alias.x='!git switch ${MAIN}; exit 0; git switch agent/x' x; ${PB} origin HEAD`, {}, BRANCH);
  allows('a ! git alias that changes nothing', `${SET_STATUS}; git config alias.x '!echo hi'; git x; git ship`);
  allows('a gh shell alias that changes nothing', `${SET_STATUS}; gh alias set x '!echo hi'; gh x; git ship`);
});

// #571: `gh alias set NAME '!text'` only DEFINES the alias, the text does not run. It was judged on the live state, so its switch / alias writes became the line's own: `git config alias.ship 'push origin main'; gh alias set x
// '!git config alias.ship status'; git ship` believed ship was status and sent main. The expansion is still judged (a blocked command in it is refused) but every change it makes is put back.
test('#571: the expansion of a gh alias definition is judged, but what it would change is not the state the line goes on in', () => {
  const SET_STATUS = 'git config alias.ship status';
  const p = { 'p.sh': `${PB} origin HEAD\n` };
  const MAINPUSH = /pushing to main/;
  denies('a definition would rewrite an alias: not believed', `git config alias.ship '${PUSH} origin ${MAIN}'; gh alias set x '!git config alias.ship status'; git ship`, {}, MAINPUSH);
  denies('a definition would switch branch: not believed', `git switch ${MAIN} || exit 1; gh alias set x '!git switch agent/x'; bash ./p.sh`, p, MAINPUSH);
  denies('the same alias run: the use site is a child text, the branch is unknown', `git switch agent/x || exit 1; gh alias set x '!git switch ${MAIN}'; gh x; ${PB} origin HEAD`, {}, BRANCH);
  allows('a definition only (nothing ran): the push is on agent/x', `git switch agent/x || exit 1; gh alias set x '!git switch ${MAIN}'; ${PB} origin HEAD`);
  allows('a definition with a plain expansion', `${SET_STATUS}; gh alias set x 'pr view'; git ship`);
  allows('a definition with a harmless shell expansion', `${SET_STATUS}; gh alias set x '!echo hi'; git ship`);
  // (the logs of the simulated writes are cut back: a definition in a subshell / a branch that never runs does not leave `ship` unsure)
  allows('F7: a definition in a subshell', `${SET_STATUS}; ( gh alias set ship2 '!${SHIP}' ); git ship`);
  allows('F7: a definition in an if that does not run', `${SET_STATUS}; if false; then gh alias set y '!${SHIP}'; fi; git ship`);
});

// #572 / #573 (the branch-log half of stateChanged, shipped in #362; R40-B1 pins the alias half): a branch switched away and back by an eval'd text in a subshell (an exit between) is unknown after the subshell. Caught:
// the subshell's end state equals the one before it, so without the branch-log clause the line believes agent/x and pushes main.
test('#572 / #573: a branch switched and put back by an eval\'d text in a subshell (an exit between) is unknown after it', () => {
  const line = (script) => `git switch agent/x || exit 1; ( eval "$(cat ./f.sh)" ); bash ./${script}`;
  const p = { 'p.sh': `${PB} origin HEAD\n`, 'pn.sh': `${PB} origin agent/x\n` };
  const away = `git switch ${MAIN}\nexit 0\ngit switch agent/x\n`;
  denies('file-fed eval in a subshell switches main and back', line('p.sh'), { ...p, 'f.sh': away }, BRANCH);
  allows('the same, the push names the branch', line('pn.sh'), { ...p, 'f.sh': away });
  allows('a file-fed eval that switches nothing', line('p.sh'), { ...p, 'f.sh': 'echo hi\nexit 0\n' });
});

// C: a switch in a directory the walk cannot name (`git -C "$(git rev-parse --show-toplevel)" switch main`, a cd to `$(mktemp -d)`) may hit the repository the walk tracks as agent/x. Caught: the tracked name
// stood, so the HEAD push after it was judged on agent/x and sent main.
test('C: a branch switch in a directory the walk cannot name makes the tracked branch unknown', () => {
  const TOP = '"$(git rev-parse --show-toplevel)"';
  const H = `${PB} origin HEAD`;
  denies('-C with a toplevel substitution, push on the line', `git switch agent/x || exit 1; git -C ${TOP} switch ${MAIN}; ${H}`, {}, BRANCH);
  denies('the same, the push in a script', `git switch agent/x || exit 1; git -C ${TOP} switch ${MAIN}; bash ./p.sh`, { 'p.sh': `${H}\n` }, BRANCH);
  denies('a switch after a cd to a directory not named', `git switch agent/x || exit 1; cd "$(mktemp -d)"; git switch ${MAIN}; cd ${GIT_ROOT}; ${H}`, {}, BRANCH);
  denies('F8: a child script switches in a directory it cannot name', `git switch agent/x || exit 1; bash ./s.sh; ${H}`, { 's.sh': `git -C ${TOP} switch ${MAIN}\n` }, BRANCH);
  allows('a literal other repository', `git switch agent/x || exit 1; git -C /work/other switch ${MAIN} || exit 1; ${H}`);
  allows('an unnamed directory, no branch move', `git switch agent/x || exit 1; git -C ${TOP} status; ${H}`);
});

// D: in a loop body a cd / switch followed by a plain `|| exit 1` is proven (the exit leaves when the move failed), so the commands after it in the SAME body run where the cd went: `for d in …; do cd d || exit 1; git push origin HEAD;
// cd ..; done` was refused (the next `;` forgot the move). The move is still unknown once the body is left (a break / continue before the cd skips it, a loop over no words), and the next iteration still starts where the body ended.
// (`|| continue` / `|| break` are the next test, #694; the inert `|| { echo no >&2; exit 1; }` group form is the #699 test below; any other group stays refused in a loop text.)
test('D: a plain `|| exit` after a cd / switch in a loop body keeps it known for the rest of that body only', () => {
  const sub = { 'sub1/x': '', 'sub2/x': '' };
  const H = `${PB} origin HEAD`;
  for (const [what, line] of [
    ['cd sub1 || exit 1; push; cd ..', `for d in sub1 sub2; do cd sub1 || exit 1; ${H}; cd ..; done`],
    ['switch agent/x || exit 1; push', `for b in a b; do git switch agent/x || exit 1; ${H}; done`],
    // (#694 R5-F1: a one-command exit group is a plain exit one level down; main's loop-end rule counts it, so the loop ends where the cd went)
    ['cd sub1 || { exit 1; }; push; cd ..', `for d in sub1 sub2; do cd sub1 || { exit 1; }; ${H}; cd ..; done`],
  ]) {
    allows(what, line, sub);
    allows(`${what}, in a script`, RUN_SH, script('echo', line));
  }
  // (start /work/other, a repository on main: a push judged where the body surely cd'd is /work/repo's (agent/x); one judged in the start directory is refused)
  const at = (cmd) => evaluateGitCommand(cmd, {
    cwd: '/work/other', home: '/home/u', currentBranch: (d) => (unwin(d).startsWith(GIT_ROOT) ? 'agent/x' : MAIN), pushDestination: () => null, issueLabels: () => [], realpath: (p) => p, ...fakeFs('/work/other', { [`${GIT_ROOT}/.keep`]: '' }),
  });
  for (const [what, line] of [
    ['break before the cd', `for d in a; do break; cd ${GIT_ROOT} || exit 1; echo hi; done; ${H}`],
    ['continue before the cd, the group form', `for d in a; do [ -d x ] || continue; cd ${GIT_ROOT} || { echo no >&2; exit 1; }; done; ${H}`],
    ['break before the cd, the group form', `for d in a; do break; cd ${GIT_ROOT} || { echo no >&2; exit 1; }; done; ${H}`],
    ['a loop that may run zero times', `for d in $(ls); do cd ${GIT_ROOT} || exit 1; echo hi; done; ${H}`],
  ]) {
    const r = at(line);
    assert.equal(r.decision, 'deny', `${what}: allowed`);
    assert.match(r.reason, BRANCH, `${what}: ${r.reason}`);
  }
  // (R2-F1: `|| command exit 1` / `|| noglob exit 1` may leave nothing behind: the cd is not proven)
  for (const w of ['command', 'noglob']) {
    denies(`cd sub1 || ${w} exit 1; push; cd ..`, `for d in sub1 sub2; do cd sub1 || ${w} exit 1; ${H}; cd ..; done`, sub, DIRS);
    denies(`cd sub1 || ${w} exit 1; push; cd .., in a script`, RUN_SH, script('echo', `for d in sub1 sub2; do cd sub1 || ${w} exit 1; ${H}; cd ..; done`), DIRS);
  }
  // (R3-F1: nor does `|| coproc exit 1`: the exit runs in a background subshell)
  denies('cd sub1 || coproc exit 1; push; cd ..', `for d in sub1 sub2; do cd sub1 || coproc exit 1; ${H}; cd ..; done`, sub, DIRS);
  denies('cd sub1 || coproc exit 1; push; cd .., in a script', RUN_SH, script('echo', `for d in sub1 sub2; do cd sub1 || coproc exit 1; ${H}; cd ..; done`), DIRS);
  // (R4-F1: nor does the unnamed group form `|| coproc { exit 1; }`: the group runs in a background subshell)
  denies('cd sub1 || coproc { exit 1; }; push; cd ..', `for d in sub1 sub2; do cd sub1 || coproc { exit 1; }; ${H}; cd ..; done`, sub, DIRS);
  denies('cd sub1 || coproc { exit 1; }; push; cd .., in a script', RUN_SH, script('echo', `for d in sub1 sub2; do cd sub1 || coproc { exit 1; }; ${H}; cd ..; done`), DIRS);
  // (the next iteration starts where the body ended)
  denies('next iteration starts in another repository', `for d in a b; do ${H}; cd /work/other || exit 1; done`, {}, DIRS);
  denies('next iteration starts on main', `for d in a b; do ${H}; git switch ${MAIN} || exit 1; done`, {}, DIRS);
});

// #1055: the exit that proves a failed cd left the shell must be an exit of THIS shell. `cd /work/repo || coproc { exit 1; }` / `|| ( exit 1 )` end only a child, so when the cd fails the loop stays in the directory
// before it (/work/other, on main) and the NEXT iteration's push there must be judged. loopEndDirs read the bare `exit` and ignored the level it sits in, so the next iteration was taken to start in /work/repo.
test('#1055: a coprocess / subshell exit after a cd at the end of a loop body does not drop the directory the failed cd leaves', () => {
  const H = `${PB} origin HEAD`;
  const files = { '/work/other/.keep': '' };
  const body = (leave) => `for d in a b; do ${H}; cd /work/other; cd ${GIT_ROOT} || ${leave}; done`;
  for (const [what, leave] of [['coproc { exit 1; }', 'coproc { exit 1; }'], ['( exit 1 )', '( exit 1 )'], ['{ coproc { exit 1; }; }', '{ coproc { exit 1; }; }'], ['{ ( exit 1 ); }', '{ ( exit 1 ); }']]) {
    denies(`cd back || ${what}, the next iteration pushes from the old directory`, body(leave), files, DIRS);
    denies(`cd back || ${what}, in a script`, RUN_SH, { ...script('echo', body(leave)), ...files }, DIRS);
  }
  // (control: an exit of this shell, bare or in a brace group, proves the cd, so the next iteration starts where it went)
  for (const leave of ['exit 1', '{ exit 1; }']) {
    allows(`cd back || ${leave}`, body(leave), files);
    allows(`cd back || ${leave}, in a script`, RUN_SH, { ...script('echo', body(leave)), ...files });
  }
});

// #694: the same proof for a plain `|| continue` / `|| break` of that loop (shell-parse's plainLeave, one rule with the plain exit): it leaves the body before its next command. Proven for the REST OF THAT BODY only: not after the loop,
// not for the next iteration, not when an early break / continue may skip the cd. Only the inert failure-group form `|| { echo no >&2; continue; }` is read too (#699, below): the deny rows here pin every other group as refused.
// (The issue's `cd "$d"` form over a loop of literal words is read word by word: see the next-but-one test. `|| return` in a function stays refused: a text that defines a function makes the guard forget its state before every command.)
test('#694: a plain continue / break after a cd / switch in a loop body keeps it known for the rest of that body only', () => {
  const sub = { 'sub1/x': '', 'sub2/x': '' };
  const H = `${PB} origin HEAD`;
  const body = (cd, rest = `${H}; cd ..`) => `for d in sub1 sub2; do ${cd}; ${rest}; done`;
  for (const [what, line] of [
    ['#694 cd || continue', body('cd sub1 || continue')],
    ['#694 cd || break', body('cd sub1 || break')],
    ['#694 switch || continue', `for b in a b; do git switch agent/x || continue; ${H}; done`],
  ]) {
    allows(what, line, sub);
    allows(`${what}, in a script`, RUN_SH, script('echo', line));
  }
  const at = (cmd, cwd = '/work/other') => evaluateGitCommand(cmd, {
    cwd, home: '/home/u', currentBranch: (d) => (unwin(d).startsWith(GIT_ROOT) ? 'agent/x' : MAIN), pushDestination: () => null, issueLabels: () => [], realpath: (p) => p, ...fakeFs(cwd, { [`${GIT_ROOT}/.keep`]: '', [`${GIT_ROOT}/sub/.keep`]: '', '/work/other/.keep': '' }),
  });
  const denied = (what, line, reason, cwd) => {
    const r = at(line, cwd);
    assert.equal(r.decision, 'deny', `${what}: allowed`);
    assert.match(r.reason, reason, `${what}: ${r.reason}`);
  };
  const R = GIT_ROOT;
  // (after the loop: the loop may have continued / broken out before or at the cd, a pass over no words; the group's snapshot must not be put back past the body's end)
  for (const [what, line] of [
    ['cd || continue, push after done', `for d in a; do cd ${R} || continue; echo hi; done; ${H}`],
    ['cd || break, push after done', `for d in a; do cd ${R} || break; echo hi; done; ${H}`],
    ['group ending in continue, the group last in the body', `for d in a; do cd ${R} || { echo no >&2; continue; }; done; ${H}`],
    ['group ending in break, the group last in the body', `for d in a; do cd ${R} || { echo no >&2; break; }; done; ${H}`],
    ['an early continue skips the cd', `for d in a; do [ -d x ] || continue; cd ${R} || continue; done; ${H}`],
    ['an early break skips the cd', `for d in a; do break; cd ${R} || break; echo hi; done; ${H}`],
    ['the proven cd, push after done', `for d in a; do cd ${R} || continue; ${H}; done; ${H}`],
  ]) denied(what, line, BRANCH);
  // (the next iteration starts where the body ended; a start the cd failed in is a start too)
  for (const [what, line] of [
    ['cd other || continue', `for d in a b; do ${H}; cd /work/other || continue; done`],
    ['cd other || break', `for d in a b; do ${H}; cd /work/other || break; done`],
    ['cd other, group ending in continue', `for d in a b; do ${H}; cd /work/other || { echo no >&2; continue; }; done`],
    ['switch main || continue', `for d in a b; do ${H}; git switch ${MAIN} || continue; done`],
    ['switch main, group ending in exit', `for d in a b; do ${H}; git switch ${MAIN} || { echo no >&2; exit 1; }; done`],
    // (what the failure group itself switches reaches the next iteration through its continue)
    ['the group switches on its way to continue', `for d in a b; do ${H}; git switch agent/x || { git switch ${MAIN}; continue; }; done`],
  ]) denied(what, line, DIRS, R);
  // (the wrappers the plain exit rows already refuse: the jump / exit may not leave, or runs in a child)
  for (const [what, line] of [
    ['command continue', body('cd sub1 || command continue')],
    ['noglob break', body('cd sub1 || noglob break')],
    ['coproc continue', body('cd sub1 || coproc continue')],
    ['coproc { break; }', body('cd sub1 || coproc { break; }')],
    ['group ending in command exit', body('cd sub1 || { echo no >&2; command exit 1; }')],
    ['group ending in coproc exit', body('cd sub1 || { echo no >&2; coproc exit 1; }')],
    ['continue with a redirect', body('cd sub1 || continue 2>/dev/null')],
    ['redirect on the closer of the group', body('cd sub1 || { echo no >&2; exit 1; } < f')],
    ['the group joined by &&: the exit may not run', body('cd sub1 || { echo no && exit 1; }')],
    ['the group in the background', `for d in sub1 sub2; do cd sub1 || { echo no >&2; exit 1; } & ${H}; cd ..; done`],
    ['the group does not end in a leaving command', body('cd sub1 || { echo no >&2; true; }')],
    ['an if is no group', body('cd sub1 || if false; then exit 1; fi')],
    ['a nested if in the group', body('cd sub1 || { if true; then exit 1; fi; }')],
    ['exit with two words', body('cd sub1 || { echo no >&2; exit 1 2; }')],
  ]) denied(what, line, DIRS, R);
  // (continue / break outside a loop and return outside a function leave nothing; N > 1 leaves an outer loop's turn, not this body)
  for (const [what, line] of [
    ['continue outside a loop', `cd ${R} || continue; ${H}`],
    ['break outside a loop', `cd ${R} || break; ${H}`],
    ['return outside a function', `cd ${R} || return; ${H}`],
    ['switch || continue outside a loop', `git switch agent/x || continue; ${H}`],
    ['continue 2', `for d in a b; do cd ${R} || continue 2; ${H}; done`],
    ['break 2', `for d in a b; do cd ${R} || break 2; ${H}; done`],
  ]) denied(what, line, BRANCH);
  // (a cd in an inner loop is proven for the inner body only)
  denied('inner continue, push in the outer body', `for d in a b; do for e in c; do cd ${R} || continue; ${H}; done; ${H}; done`, BRANCH);
  // (review round 1) a jump inside a subshell / substitution / `bash -c` text of the body does not leave the body (Bash 5 resets the loop state there): no proof, the push meets main
  for (const [what, line] of [
    ['switch || continue inside ( )', `for b in a b; do ( git switch agent/x || continue; ${H} ); done`],
    ['switch || continue inside $( )', `for b in a b; do x=$( git switch agent/x || continue; ${H} ); done`],
    ['switch || continue inside bash -c', `for b in a b; do bash -c 'git switch agent/x || continue; ${H}'; done`],
    ['switch || break inside ( )', `for b in a b; do ( git switch agent/x || break; ${H} ); done`],
    // (the group's exit in the background leaves only a child; the group's closer is read as `;`, but the exit before it is not)
    ['group exit in the background', `for b in a b; do git switch agent/x || { echo failed; exit 1 & }; ${H}; done`],
    ['group exit in a pipeline', `for b in a b; do git switch agent/x || { echo failed; exit 1 | cat; }; ${H}; done`],
  ]) denied(what, line, DIRS);
  // (a group that ends in break / continue lets its own switch live on: the snapshot put back after the group must not forget it, after the loop and for the next iteration)
  denied('group switches main, break, push after done', `for d in a; do cd ${R} || { ${SWITCH_MAIN}; break; }; echo hi; done; git -C ${R} ${PUSH} origin HEAD`, BRANCH);
  denied('group switches main, continue, next iteration', `for d in a b; do ${H}; cd /work/other || { ${SWITCH_MAIN}; continue; }; echo hi; done`, DIRS, R);
  // (a directory-led group of inert commands keeps the branch names and the every-branch mark: only the directory is unknown. The line is on origin/main allowed too)
  const other = { '../repo2/.keep': '' };
  const GF = `git -C /work/repo2 ${PUSH} origin HEAD`;
  for (const [what, line, files] of [
    ['cd, exit group last in the body, push in another worktree after done', `for d in a b; do cd ${R} || { echo missing; exit 1; }; done; ${GF}`, other],
    ['cd, continue group last in the body', `for d in a b; do cd ${R} || { echo missing; continue; }; done; ${GF}`, other],
    ['redirected cd, exit group (tracker unknown)', `for d in a b; do cd ${R} 2>/dev/null || { echo no >&2; exit 1; }; ${GF}; done`, other],
    ['redirected cd, exit group, push after done', `for d in a b; do cd ${R} 2>/dev/null || { echo no >&2; exit 1; }; done; ${GF}`, other],
    ['redirected pushd, exit group', `for d in a b; do pushd ${R} >/dev/null || { echo no >&2; exit 1; }; ${GF}; popd; done`, other],
    ['in a script, the caller pushes', `${RUN_SH} && ${GF}`, { ...other, ...script('echo', `for d in a b; do cd ${R} 2>/dev/null || { echo no >&2; exit 1; }; done`) }],
    ['in a script, a logging group ending in continue', `${RUN_SH} && ${H}`, { ...sub, ...script('echo', 'for d in sub1 sub2; do cd sub1 || { echo missing >&2; continue; }; done') }],
    ['in a script, a logging group ending in break', `${RUN_SH} && ${H}`, { ...sub, ...script('echo', 'for d in sub1 sub2; do cd sub1 || { echo missing >&2; break; }; done') }],
  ]) allows(what, line, files);
  // (round 2, B1: a handler that is not inert but ends in continue / break gets the merge-base reading, what its commands did stays as walked: it forgets no branch of another repository, on the line and in a script. Allowed on origin/main too)
  for (const [what, line, files] of [
    ['cd, pwd then break, push in another worktree in the body', `for d in a; do cd ${R} || { pwd; break; }; ${GF}; done`, other],
    ['cd, a log write then continue, push in another worktree after done', `for d in a b; do cd ${R} || { echo x >> log; continue; }; done; ${GF}`, other],
    ['in a script, a pwd handler ending in break, the caller pushes', `${RUN_SH} && ${GF}`, { ...other, ...script('echo', `for d in a b; do cd ${R} || { pwd; break; }; done`) }],
  ]) allows(what, line, files);
  // (round 2, F1: an exit under a ( ) subshell or a coproc ends only that child: the handler's switch of main is the repository's, and the push after it meets main)
  for (const [what, line] of [
    ['( loop with an exit group ); push', `( for d in a b; do cd ${R}/sub || { ${SWITCH_MAIN}; exit 1; }; echo hi; done ); ${H}`],
    ['the subshell inside the body, push after done', `for d in a; do ( cd ${R}/sub || { ${SWITCH_MAIN}; exit 1; }; echo hi ); done; git -C ${R} ${PUSH} origin HEAD`],
    ['coproc { loop with an exit group; }', `coproc { for d in a b; do cd ${R}/sub || { ${SWITCH_MAIN}; exit 1; }; echo hi; done; }; ${H}`],
  ]) denied(what, line, BRANCH, R);
  denies('in a script, ( loop with an exit group ); push', `${RUN_SH}; ${H}`, { [`${R}/sub/.keep`]: '', ...script('echo', `( for d in a b; do cd ${R}/sub || { ${SWITCH_MAIN}; exit 1; }; echo hi; done )`) }, BRANCH);
  // (round 3, F1: a loop that is the LAST stage of a pipeline runs in a child too: its exit ends only that child, the handler's switch of main is the repository's)
  denied('loop as the last pipeline stage, push after done', `echo x | for d in a; do cd ${R}/sub || { ${SWITCH_MAIN}; exit 1; }; echo hi; done; git -C ${R} ${PUSH} origin HEAD`, BRANCH, R);
  denies('in a script, loop as the last pipeline stage, push after done', `${RUN_SH}; ${H}`, { [`${R}/sub/.keep`]: '', ...script('echo', `echo x | for d in a; do cd ${R}/sub || { ${SWITCH_MAIN}; exit 1; }; echo hi; done; ${H}`) }, BRANCH);
  // (round 3, B2: a handler ending in a plain jump is the group form, refused in a loop text: no proof after done either)
  denied('switch, a handler that switches main then breaks, push after done', `for b in a b; do git switch agent/x || { ${SWITCH_MAIN}; break; }; ${H}; done; ${H}`, BRANCH);
  denied('switch, pwd then break, push after done', `for b in a b; do git switch agent/x || { pwd; break; }; ${H}; done; ${H}`, BRANCH);
  // (round 4, B1: the push inside the failure handler runs on the OLD branch (main), whatever the switch / cd did when it succeeded)
  denied('R4-B1 switch, push in the handler, break', `for b in a; do git switch agent/x || { ${PB} origin HEAD; break; }; done`, DIRS);
  denied('R4-B1 cd, push in the handler, break', `for b in a; do cd ${R}/sub || { ${PB} origin HEAD; break; }; done`, DIRS);
  // (round 4, B2: an early break may skip the switch; the loop's end forgets it and no cd handler's snapshot may put it back after done)
  denied('R4-B2 stop-file break, switch, cd with a pwd exit handler, -C push after done', `for d in a; do [ -e stop ] && break; git switch agent/x; cd /work/other || { pwd; exit 1; }; done; git -C /work/other ${PUSH} origin HEAD`, DIRS);
  denied('R4-B2 stop-file break, exit, cd with a pwd exit handler, -C push after done', `for d in a; do [ -e stop ] && break; git switch agent/x || exit 1; cd /work/other || { pwd; exit 1; }; done; git -C /work/other ${PUSH} origin HEAD`, DIRS);
  // (round 4, F1: the switch proven soft by `|| continue`, an inert exit handler as the body's last command: after done the switch is not trusted)
  denied('R4-F1 switch || continue, cd with an inert exit handler last, push after done', `for b in a b; do git switch agent/x || continue; cd /work/other || { echo no; exit 1; }; done; git -C /work/other ${PUSH} origin HEAD`, DIRS);
  // (round 3, B1 / F2: a handler that is not inert and ends in a plain exit opens no failure group unless that exit ends everything the walk judges (level 0, not under a child): the merge-base reading,
  // what its commands did stays as walked, no branch of another repository is forgotten. Allowed on origin/main too)
  for (const [what, line, files] of [
    ['( loop with a pwd exit group ); push in another worktree', `( for d in a; do cd ${R}/sub || { pwd; exit 1; }; echo ok; done ); ${GF}`, other],
    ['the subshell inside the body, a pwd exit group', `for d in a; do ( cd ${R}/sub || { pwd; exit 1; }; echo ok ); done; ${GF}`, other],
    ['in a script, a pwd exit group mid-body, the caller pushes', `${RUN_SH} && ${GF}`, { ...other, ...script('echo', `for d in a b; do cd ${R} || { pwd; exit 1; }; echo hi; done`) }],
    ['in a script, a pwd exit group last in the body, the caller pushes', `${RUN_SH} && ${GF}`, { ...other, ...script('echo', `for d in a b; do cd ${R} || { pwd; exit 1; }; done`) }],
    ['on the line, a pwd exit group last in the body, push in another worktree after done', `for d in a b; do cd ${R} || { pwd; exit 1; }; done; ${GF}`, other],
    ['on the line, an ls exit group last in the body', `for d in a b; do cd ${R} || { ls; exit 1; }; done; ${GF}`, other],
    ['on the line, a log write exit group last in the body', `for d in a b; do cd ${R} || { echo msg >> build.log; exit 1; }; done; ${GF}`, other],
  ]) allows(what, line, files);
});

// #694 (the loop-variable part): a loop over plain literal words is read one word at a time, so `cd "$d" || continue|break|exit 1` goes to a directory the walk can name, and the same rest-of-the-body proof holds. Catches: the everyday
// `for d in sub1 sub2; do cd "$d" || continue; git push origin HEAD; cd ..; done` refused ("cannot determine the current branch") only because the cd target is a loop name. The reading is taken only when every word is plain text: a glob,
// an expansion, `"$@"`, a name that is assigned or read again in the body keep the refusal, and a word that names a directory on main is judged THERE. (`|| return` in a function stays refused: not built, a function-defining text forgets the state.)
test('#694: cd "$d" || continue / break / exit 1 over literal loop words is read word by word, and nothing else about the loop is trusted', () => {
  const H = `${PB} origin HEAD`;
  const files = { 'sub1/x': '', 'sub2/x': '', '/work/other/.keep': '' };
  const loop = (cd, words = 'sub1 sub2', rest = `${H}; cd ..`) => `for d in ${words}; do ${cd}; ${rest}; done`;
  for (const [what, line] of [
    ['cd "$d" || continue', loop('cd "$d" || continue')],
    ['cd "$d" || break', loop('cd "$d" || break')],
    ['cd "$d" || exit 1', loop('cd "$d" || exit 1')],
    ['cd -- "$d" || continue', loop('cd -- "$d" || continue')],
    // (#1378 R3-B2: a stderr-only redirect to a literal file (or `2>&1`) can only fail the cd, and the plain leave right after it then runs: the same proof as with no redirect)
    ['cd "$d" 2>/dev/null || continue', loop('cd "$d" 2>/dev/null || continue')],
    ['cd "$d" 2>/dev/null || break', loop('cd "$d" 2>/dev/null || break')],
    ['cd "$d" 2>/dev/null || exit 1', loop('cd "$d" 2>/dev/null || exit 1')],
    ['cd "$d" 2>>cd.err || continue', loop('cd "$d" 2>>cd.err || continue')],
    // (#1385: a quoted file name of the stderr redirect is the same redirect; its quotes are no mark of a literal operand)
    ["cd \"$d\" 2>>'cd.err' || continue", loop("cd \"$d\" 2>>'cd.err' || continue")],
    ['cd "$d" 2>>"cd.err" || continue', loop('cd "$d" 2>>"cd.err" || continue')],
    ["cd \"$d\" 2> 'cd.err' 2>&1 || continue", loop("cd \"$d\" 2> 'cd.err' 2>&1 || continue")],
    // (several blanks between the redirects: the whole run is cut with each redirect, not one blank)
    ["cd \"$d\" 2>>'cd.err'   2>&1 || continue", loop("cd \"$d\" 2>>'cd.err'   2>&1 || continue")],
    ['cd "$d" 2>&1 || continue', loop('cd "$d" 2>&1 || continue')],
    ['cd -- "$d" 2>/dev/null || continue', loop('cd -- "$d" 2>/dev/null || continue')],
    ['cd sub1 2>/dev/null || continue (a literal operand)', loop('cd sub1 2>/dev/null || continue')],
  ]) {
    allows(what, line, files);
    allows(`${what}, in a script`, RUN_SH, { ...script('echo', line), ...files });
  }
  const O = '/work/other';
  for (const [what, line, reason] of [
    // (the proof is for the rest of that body: not after the loop, not for the next iteration, not without the cd back)
    ['push after done', `${loop('cd "$d" || continue')}; ${H}`, BRANCH],
    ['push after done, nothing else in the body', `for d in sub1 sub2; do cd "$d" || continue; echo hi; done; ${H}`, BRANCH],
    ['push at the top of the next iteration', `for d in sub1 ${O}; do ${H}; cd "$d" || continue; done`, DIRS],
    ['no cd back: the next iteration starts in the subdirectory', loop('cd "$d" || continue', 'sub1 sub2', H), BRANCH],
    // (a word that is not plain text: the cd stays unknown)
    ['glob', loop('cd "$d" || continue', 'sub*'), BRANCH],
    ['command substitution', loop('cd "$d" || continue', '$(ls)'), BRANCH],
    ['"$@"', loop('cd "$d" || continue', '"$@"'), BRANCH],
    ['a list variable', loop('cd "$d" || continue', '$LIST'), BRANCH],
    ['brace expansion naming a directory on main (the parser lists the expanded words)', loop('cd "$d" || continue', `{sub1,${O}}`), /pushing to main is blocked|cannot determine/],
    ['a tilde word', loop('cd "$d" || continue', '~/sub1'), BRANCH],
    // (the name is assigned, read or shadowed in the body)
    ['the name reassigned before the cd', loop(`d=${O}; cd "$d" || continue`), BRANCH],
    ['read d before the cd', loop('read d; cd "$d" || continue'), BRANCH],
    ['an inner loop reuses the name', `for d in sub1 sub2; do for d in ${O}; do :; done; cd "$d" || continue; ${H}; cd ..; done`, BRANCH],
    // (a word that is a directory on main: the push is judged there)
    ['a word naming a directory on main', loop('cd "$d" || continue', `sub1 ${O}`), /pushing to main is blocked|cannot determine/],
    ['the same with break', loop('cd "$d" || break', `sub1 ${O}`), /pushing to main is blocked|cannot determine/],
    ['the same with exit 1', loop('cd "$d" || exit 1', `sub1 ${O}`), /pushing to main is blocked|cannot determine/],
    // (#1378 R1-B2: a single-quoted or backslashed `$d` is a directory literally named `$d`, not the loop word)
    ["a single-quoted cd operand", loop("cd '$d' || continue"), BRANCH],
    ['a backslashed cd operand', loop('cd \\$d || continue'), BRANCH],
    // (#1378 R3-B2: only that exact shape is proven: no leave after it, a redirect of anything but stderr to a literal file, or a target that expands, stays unknown)
    ['a stderr redirect with no leave after it', loop('cd "$d" 2>/dev/null'), BRANCH],
    ['a stderr redirect and an echo, not a leave', loop('cd "$d" 2>/dev/null || echo skipped'), BRANCH],
    ['a stdout redirect', loop('cd "$d" >out || continue'), BRANCH],
    ['a stdin redirect', loop('cd "$d" <in || continue'), BRANCH],
    ['a stderr redirect to a variable', loop('cd "$d" 2>"$LOG" || continue'), BRANCH],
    ['a stderr redirect to a bare variable', loop('cd "$d" 2>$LOG || continue'), BRANCH],
    ['a stderr redirect to a glob', loop('cd "$d" 2>*.err || continue'), BRANCH],
    ['a stderr redirect to a command substitution', loop('cd "$d" 2>$(echo x) || continue'), BRANCH],
    ['&> both streams', loop('cd "$d" &>/dev/null || continue'), BRANCH],
    ['>&2 a stdout duplication', loop('cd "$d" >&2 || continue'), BRANCH],
    ['a here-string', loop('cd "$d" <<< x || continue'), BRANCH],
    ['stderr to a file and stdout too', loop('cd "$d" 2>/dev/null >out || continue'), BRANCH],
    ['a redirected literal cd with no leave', loop('cd sub1 2>/dev/null'), BRANCH],
    ['a redirected cd, push after done', `${loop('cd "$d" 2>/dev/null || continue')}; ${H}`, BRANCH],
    ['a redirected cd, push at the top of the next iteration', `for d in sub1 ${O}; do ${H}; cd "$d" 2>/dev/null || continue; done`, DIRS],
    ['a redirected cd, no cd back', loop('cd "$d" 2>/dev/null || continue', 'sub1 sub2', H), BRANCH],
    ['a redirected cd that is a word naming a directory on main', loop('cd "$d" 2>/dev/null || continue', `sub1 ${O}`), /pushing to main is blocked|cannot determine/],
    // (#1378 R3-B1: a `>` inside a quoted word of the cd is no redirect: the cd's text is read with no redirect cut, so the quote after it still marks `$d` as literal)
    ['a quoted > then a single-quoted operand', loop(`cd "archive>"'$d' || continue`), BRANCH],
    ['a quoted > then a backslashed operand', loop('cd "a>"\\$d || continue'), BRANCH],
    // (#1385: only the redirects' own tail is cut: a quoted operand still marks `$d` as literal, and a quoted target must be the plain file name the parser read)
    ["a single-quoted operand and a single-quoted stderr file", loop("cd '$d' 2>>'cd.err' || continue"), BRANCH],
    ["a quoted > then a single-quoted operand and a quoted stderr file", loop("cd \"archive>\"'$d' 2>>'cd.err' || continue"), BRANCH],
    ["a quoted stderr file that expands", loop("cd \"$d\" 2>>'$x' || continue"), BRANCH],
    ["a quoted stderr file with a blank", loop("cd \"$d\" 2>>'a b' || continue"), BRANCH],
    ["a stderr file with a quote inside its name", loop("cd \"$d\" 2>>c'd'.err || continue"), BRANCH],
  ]) {
    denies(what, line, files, reason);
    denies(`${what}, in a script`, RUN_SH, { ...script('echo', line), ...files }, reason);
  }
  // (#1378 R1-B3: only the names a cd reads are pinned; a harmless second loop over an unknown variable beside it is judged as on main, which allows it)
  const echoLoop = 'for label in "$LABEL"; do echo "$label"; done';
  allows('an unrelated echo loop beside the cd loop', `for d in sub1 sub2; do cd "$d" || continue; pwd; cd ..; done; ${echoLoop}`, files);
});

// #699: the failure-group form of the leave, `cd D || { echo no >&2; exit 1; }` (and `continue` / `break`), in a loop body, is read like the plain `cd D || exit 1` / `|| continue` / `|| break` of #694 / #1378 when the group is flat and its
// handler commands are inert (echo / printf to stderr or /dev/null, true, :) up to the one leaving command. Catches: the everyday `for d in …; do cd "$d" || { echo no >&2; continue; }; git push origin HEAD; cd ..; done` was refused
// ("cannot determine the current branch": the parser gives a loop text no shape events, so the group's exit proved nothing) while the one-word `|| exit 1` form was allowed. Every other group (a push, a switch, a nested group,
// a background / piped / subshell exit, a file write) keeps today's reading: the deny rows pin the holes four review rounds of #1026 found.
test('#699: an inert `|| { …; exit 1 | continue | break; }` group after a cd in a loop body keeps the cd known for the rest of that body only', () => {
  const H = `${PB} origin HEAD`;
  const files = { 'sub1/x': '', 'sub2/x': '', '/work/other/.keep': '' };
  const loop = (cd, words = 'sub1 sub2', rest = `${H}; cd ..`) => `for d in ${words}; do ${cd}; ${rest}; done`;
  for (const [what, line] of [
    // (the issue's line, then the jumps, the loop-variable form and the stderr-only redirect rule of #1378)
    ['#699 the issue line: cd sub1 || { echo no >&2; exit 1; }', loop('cd sub1 || { echo no >&2; exit 1; }')],
    ['#699 group ending in continue', loop('cd sub1 || { echo no >&2; continue; }')],
    ['#699 group ending in break', loop('cd sub1 || { echo no >&2; break; }')],
    ['#699 cd "$d", group ending in continue', loop('cd "$d" || { echo no >&2; continue; }')],
    ['#699 cd "$d", group ending in break', loop('cd "$d" || { echo no >&2; break; }')],
    ['#699 cd "$d", group ending in exit 1', loop('cd "$d" || { echo no >&2; exit 1; }')],
    ['#699 cd "$d" 2>/dev/null, group ending in continue', loop('cd "$d" 2>/dev/null || { echo no >&2; continue; }')],
    ['#699 a printf handler to stderr', loop('cd "$d" || { printf "no %s\\n" "$d" >&2; continue; }')],
    ['#699 a handler of two echoes', loop('cd sub1 || { echo no >&2; echo again >/dev/null; exit 1; }')],
    ['#699 a handler of true / : then break', loop('cd sub1 || { true; :; break; }')],
    ['#699 a one-command group ending in continue', loop('cd sub1 || { continue; }')],
    ['#699 the group on its own lines', loop('cd sub1 || {\n echo no >&2\n continue\n}')],
  ]) {
    allows(what, line, files);
    allows(`${what}, in a script`, RUN_SH, { ...script('echo', line), ...files });
  }
  // (cwd /work/other is a repository on main; /work/repo is on agent/x: a push judged in /work/repo is allowed, one judged where the failed cd left the shell is refused)
  const at = (cmd) => evaluateGitCommand(cmd, {
    cwd: '/work/other', home: '/home/u', currentBranch: (d) => (unwin(d).startsWith(GIT_ROOT) ? 'agent/x' : MAIN), pushDestination: () => null, issueLabels: () => [], realpath: (p) => p, ...fakeFs('/work/other', { [`${GIT_ROOT}/.keep`]: '', [`${GIT_ROOT}/sub/.keep`]: '', '/work/other/.keep': '' }),
  });
  const denied = (what, line, reason) => {
    const r = at(line);
    assert.equal(r.decision, 'deny', `${what}: allowed`);
    assert.match(r.reason, reason, `${what}: ${r.reason}`);
  };
  const R = GIT_ROOT;
  const DENY = /cannot determine the current branch|pushing to main is blocked|only known at run time/; // (the reason is not the point of these rows: the push is refused)
  const rest = (cd, tail = `${H}; echo hi`) => `for d in a; do ${cd}; ${tail}; done`;
  // (the proof is for the rest of that body: the push after done, and one at the top of the next iteration, meet the place the failed cd leaves)
  for (const [what, line, reason] of [
    ['#699 push after done', `${rest(`cd ${R} || { echo no >&2; exit 1; }`, 'echo hi')}; ${H}`, BRANCH],
    ['#699 push after done, group ending in continue', `${rest(`cd ${R} || { echo no >&2; continue; }`, 'echo hi')}; ${H}`, BRANCH],
    ['#699 push after done, group ending in break', `${rest(`cd ${R} || { echo no >&2; break; }`, 'echo hi')}; ${H}`, BRANCH],
    ['#699 an early break may skip the cd: push after done', `for d in a; do [ -e stop ] && break; cd ${R} || { echo no >&2; continue; }; echo hi; done; ${H}`, BRANCH],
    ['#699 an early continue may skip the cd: push after done', `for d in a; do [ -d x ] || continue; cd ${R} || { echo no >&2; exit 1; }; echo hi; done; ${H}`, BRANCH],
    ['#699 the group last in the body, an early break before it: push after done', `for d in a; do [ -e stop ] && break; cd ${R} || { echo no >&2; break; }; done; ${H}`, BRANCH],
    ['#699 next iteration starts where the body ended: cd other', `for d in a b; do ${H}; cd /work/other || { echo no >&2; exit 1; }; done`, DENY],
    ['#699 next iteration starts where the body ended: cd other, continue', `for d in a b; do ${H}; cd /work/other || { echo no >&2; continue; }; done`, DENY],
    // (a cd inside the group does not prove the body's: only the plain leave after a plain cd does)
    ['#699 the cd of a switch: only a cd is read, the switch group stays refused', `for b in a b; do git switch agent/x || { echo no >&2; continue; }; ${H}; done`, DENY],
    // (the handler is not inert: a push inside it runs where the cd FAILED, on main here, whatever the cd did when it worked)
    ['#699 a push inside the handler', rest(`cd ${R} || { echo no >&2; ${H}; exit 1; }`, 'echo hi'), DENY],
    ['#699 pwd then a push inside the handler', rest(`cd ${R} || { pwd; ${H}; continue; }`, 'echo hi'), DENY],
    ['#699 a switch in the handler, then break', rest(`cd ${R} || { echo no >&2; ${SWITCH_MAIN}; break; }`), DENY],
    ['#699 a cd in the handler, then continue', rest(`cd ${R} || { echo no >&2; cd /work/other; continue; }`), DENY],
    // (a handler that writes a file or runs a command keeps today's reading: the directory is unknown after it)
    ['#699 a log write in the handler', rest(`cd ${R} || { echo x >> log; exit 1; }`), DENY],
    ['#699 pwd in the handler', rest(`cd ${R} || { pwd; exit 1; }`), DENY],
    ['#699 a printf -v assignment in the handler', rest(`cd ${R} || { printf -v d x; exit 1; }`), DENY],
    ['#699 an assigning expansion in the handler', rest(`cd ${R} || { echo \${d:=x}; exit 1; }`), DENY],
    ['#699 a command substitution in the handler', rest(`cd ${R} || { echo $(pwd); exit 1; }`), DENY],
    // (the leaving command may not leave: in the background, in a pipeline, in a subshell, a wrapper, a redirect, a count, joined by &&)
    ['#699 exit in the background', rest(`cd ${R} || { echo no >&2; exit 1 & }`), DENY],
    ['#699 a pipeline as the last command', rest(`cd ${R} || { echo no >&2; echo x | exit 1; }`), DENY],
    ['#699 exit piped on', rest(`cd ${R} || { echo no >&2; exit 1 | cat; }`), DENY],
    ['#699 a subshell exit inside the group', rest(`cd ${R} || { echo no >&2; ( exit 1 ); }`), DENY],
    ['#699 a $( ) exit inside the group', rest(`cd ${R} || { echo no >&2; $( exit 1 ); }`), DENY],
    ['#699 a bash -c exit inside the group', rest(`cd ${R} || { echo no >&2; bash -c "exit 1"; }`), DENY],
    ['#699 a nested group', rest(`cd ${R} || { echo no >&2; { exit 1; }; }`), DENY],
    ['#699 a nested if', rest(`cd ${R} || { echo no >&2; if true; then exit 1; fi; }`), DENY],
    ['#699 an if instead of a group', rest(`cd ${R} || if true; then echo no >&2; exit 1; fi`), DENY],
    ['#699 a process substitution in the handler', rest(`cd ${R} || { echo <(${H}); exit 1; }`), DENY],
    ['#699 a cd in an inner loop is proven for the inner body only', `for d in a b; do for e in c; do cd ${R} || { echo no >&2; continue; }; ${H}; done; ${H}; done`, BRANCH],
    ['#699 a command wrapper before the exit', rest(`cd ${R} || { echo no >&2; command exit 1; }`), DENY],
    ['#699 a coproc exit', rest(`cd ${R} || { echo no >&2; coproc exit 1; }`), DENY],
    ['#699 the group does not end in a leave', rest(`cd ${R} || { echo no >&2; true; }`), DENY],
    ['#699 a handler line joined by &&', rest(`cd ${R} || { echo no >&2 && exit 1; }`), DENY],
    ['#699 a handler line joined by ||', rest(`cd ${R} || { echo no >&2 || exit 1; }`), DENY],
    ['#699 a redirect on the exit', rest(`cd ${R} || { echo no >&2; exit 1 2>/dev/null; }`), DENY],
    ['#699 a redirect on the closer', rest(`cd ${R} || { echo no >&2; exit 1; } < f`), DENY],
    ['#699 the group in the background', rest(`cd ${R} || { echo no >&2; exit 1; } &`), DENY],
    ['#699 the group piped on', rest(`cd ${R} || { echo no >&2; exit 1; } | cat`), DENY],
    ['#699 the group followed by ||', rest(`cd ${R} || { echo no >&2; exit 1; } || true`), DENY],
    // (R1-B1: an `if` / `else` / `elif` arm after || shares the brace group's level record, its sep and, with the keyword alone on a line, a bare first command: a false condition skips the break, so the push runs where the failed cd left the shell)
    ['#699 R1-B1 an if after || with its condition and break on their own lines', rest(`cd ${R} || if\ntrue\nthen\nfalse\nbreak\nfi`), DENY],
    ['#699 R1-B1 an if after ||, the then block on its own lines', rest(`cd ${R} || if true\nthen\nfalse\nbreak\nfi`), DENY],
    ['#699 R1-B1 an else arm after || on its own line', rest(`cd ${R} || if false; then echo x; else\nfalse\nbreak\nfi`), DENY],
    // (R1-B2: the exit of a multi-line coprocess ends the child only; the parent loop goes on where the cd failed)
    ['#699 R1-B2 a coproc group on its own lines', rest(`cd ${R} || coproc {\necho err\nexit 1\n}`), DENY],
    ['#699 continue 2 leaves an outer loop, not this body', rest(`cd ${R} || { echo no >&2; continue 2; }`), DENY],
    ['#699 exit with two words', rest(`cd ${R} || { echo no >&2; exit 1 2; }`), DENY],
    ['#699 a PATH assigned on the line makes echo no data command', `PATH=/work/other:$PATH; ${rest(`cd ${R} || { echo no >&2; exit 1; }`)}`, DENY],
    ['#699 the cd not first of its list', rest(`true && cd ${R} || { echo no >&2; exit 1; }`), DENY],
    ['#699 the cd negated', rest(`! cd ${R} || { echo no >&2; exit 1; }`), DENY],
    ['#699 the cd redirected beyond stderr', rest(`cd ${R} >out || { echo no >&2; exit 1; }`), DENY],
  ]) denied(what, line, reason);
  // (continue / break outside a loop leave nothing)
  denied('#699 continue outside a loop', `cd ${R} || { echo no >&2; continue; }; ${H}`, BRANCH);
  denied('#699 break outside a loop', `cd ${R} || { echo no >&2; break; }; ${H}`, BRANCH);
  // (a group that is not read still answers as on main: allowed where main allows)
  allows('#699 a log-writing exit handler, the push names another worktree', `for d in a b; do cd ${R} || { echo x >> log; exit 1; }; done; git -C /work/repo2 ${PUSH} origin HEAD`, { '../repo2/.keep': '' });
});

// #569 pin (passes on main by design: the loop rule and #647 already hold it): an eval'd file that itself evals a file inside a literal loop does not hand its switch to the caller (the loop may have broken out first);
// the same two files with no loop do (the switch is believed). Guards the loop-carry rule against a later refactor.
test('#569: a switch made by a file eval\'d inside a literal loop in an eval\'d file is not handed to the caller', () => {
  const onMain = (cmd, files) => evaluateGitCommand(cmd, { cwd: GIT_ROOT, home: '/home/u', currentBranch: () => MAIN, pushDestination: () => null, issueLabels: () => [], realpath: (p) => p, ...fakeFs(GIT_ROOT, files) });
  const p = { 'p.sh': `${PB} origin HEAD\n`, 'b.sh': 'git switch agent/x\n' };
  const line = 'eval "$(cat ./a.sh)"; bash ./p.sh';
  const looped = onMain(line, { ...p, 'a.sh': 'for i in 1; do eval "$(cat ./b.sh)"; done\n' });
  assert.equal(looped.decision, 'deny', 'loop: allowed');
  assert.match(looped.reason, BRANCH);
  const plain = onMain(line, { ...p, 'a.sh': 'eval "$(cat ./b.sh)"\n' });
  assert.equal(plain.decision, 'allow', `no loop: ${plain.reason}`);
});

// R39-F3 / F4 (the arbiter's reading: a memo hit replays an end state without the writes of the first judgement): the same text run a second time in the same state is still unknown afterwards
test('#362 R39-F3 / F4: a startup file or a line-written script judged once in a state is still unknown to its caller the second time', () => {
  const rc = { rc: `git switch ${MAIN}\nexit 0\ngit switch agent/x\n`, 'noop.sh': 'echo hi\n' };
  denies('F3: BASH_ENV startup file, twice', `git switch agent/x || exit 1; BASH_ENV=./rc bash ./noop.sh; git switch agent/x || exit 1; BASH_ENV=./rc bash ./noop.sh; ${PB} origin HEAD`, rc, BRANCH);
  const n = `echo '${SWITCH_MAIN}' > n.sh`;
  denies('F4: a script written on the line, run twice, push on the line', `${n}; git switch agent/x; bash n.sh; git switch agent/x; bash n.sh; ${PB} origin HEAD`, {}, /may have been written by an earlier command on the line/);
  denies('F4: the same, the push in a named script', `${n}; git switch agent/x || exit 1; bash n.sh; git switch agent/x || exit 1; bash n.sh; bash p.sh`, { 'p.sh': `${PB} origin HEAD\n` }, BRANCH);
});

test('#362 R40-B1: an alias written and put back by an eval\'d text in a subshell (an exit between) is unsure after the subshell', () => {
  const SET_STATUS = 'git config alias.ship status';
  denies('file-fed eval in a ( ) subshell', `${SET_STATUS}; ( eval "$(cat f.sh)" ); git ship`, { 'f.sh': `${SHIP}\nexit 0\n${SET_STATUS}\n` }, ALIAS);
  allows('file-fed eval in a ( ) subshell that writes no alias', `${SET_STATUS}; ( eval "$(cat f.sh)" ); git ship`, { 'f.sh': 'echo hi\nexit 0\n' });
});

// #615: a change made in a loop over literal words was kept as "surely ran" at the end of a text, but a body that leaves early (break / continue / return / exit) never reaches its cd or switch. Nothing a loop did is
// handed on as certain once the loop's level is left; only the command chained to the change inside the body (`cd d && git push`) sees it.
test('#615: a loop over literal words that exits early before its cd / switch does not move the directory or branch the later commands are judged in', () => {
  // (the start directory /work/other is a repository on main, /work/repo is on agent/x: a bare push judged in /work/repo is allowed, in the start directory it is refused)
  const at = (cmd, files = {}) => evaluateGitCommand(cmd, {
    cwd: '/work/other', home: '/home/u', currentBranch: (d) => (unwin(d).startsWith(GIT_ROOT) ? 'agent/x' : MAIN), pushDestination: () => null, issueLabels: () => [], realpath: (p) => p,
    ...fakeFs('/work/other', { [`${GIT_ROOT}/.keep`]: '', ...files }),
  });
  const push = `${PB} origin HEAD`;
  for (const [what, line] of [
    ['break', `for d in a; do break; cd ${GIT_ROOT}; done; ${push}`],
    ['continue', `for d in a; do continue; cd ${GIT_ROOT}; done; ${push}`],
    ['exit in the body', `for d in a; do exit 1; cd ${GIT_ROOT}; done; ${push}`],
    ['exit in a subshell of the body', `for d in a; do ( exit 0; cd ${GIT_ROOT} ); cd ${GIT_ROOT}; done; ${push}`],
    ['return in a function', `f() { for d in a; do return; cd ${GIT_ROOT}; done; }; f; ${push}`],
    ['break, the push chained to the loop', `for d in a; do break; cd ${GIT_ROOT}; done && ${push}`],
    ['break, the loop as the last command of a group', `{ for d in a; do break; cd ${GIT_ROOT}; done; }; ${push}`],
  ]) {
    const r = at(line);
    assert.equal(r.decision, 'deny', `${what}: allowed`);
    assert.match(r.reason, DIRS, `${what}: ${r.reason}`);
    const s = at('bash ./s.sh', { 's.sh': `#!/bin/bash\n${line}\n` });
    assert.equal(s.decision, 'deny', `${what}, in a script: allowed`);
  }
  // (a script that ends in such a loop hands nothing on to a push in another repository: the walk cannot tell the switch ran, so every branch is unknown afterwards)
  for (const body of ['for d in a; do break; git switch agent/x; done', 'for d in a; do git switch agent/x; done']) {
    const r = at(`bash ./s.sh; git -C ${GIT_ROOT} ${PUSH} origin HEAD`, { 's.sh': `#!/bin/bash\n${body}\n` });
    assert.equal(r.decision, 'deny', `a script ending in \`${body}\`, then a push elsewhere: allowed`);
    assert.match(r.reason, BRANCH, r.reason);
  }
  // (twin: the same push in the same loop, in the iteration where the cd really ran, is judged in /work/repo: allowed)
  assert.equal(at(`for d in a; do cd ${GIT_ROOT} && ${push}; done`).decision, 'allow', 'cd && push inside the body');
  assert.equal(at(`cd ${GIT_ROOT} && ${push}`).decision, 'allow', 'cd && push, no loop');
});

// ---- shell-parser follow-ups C1, T1 (#447, #485, #704): ONE current-shell exit rule, and `coproc` is a background child ----
// From /work/main (a repository on main) with /work/repo on agent/x: a push that the guard places in /work/main is "pushing to main is blocked", one it cannot place is "cannot determine the current branch".
// Why: a wrapped exit (`coproc exit 1`, `nohup exit 1`, zsh's `command exit 1`) or a huge number (bash 5.3: `exit 99999999999999999999` is an error and the shell goes on) leaves no shell, so the cd that FAILED (the
// push stays in /work/main) was taken as proven; and `coproc cd X` / `coproc { cd X; }` run in a background child, so the parent never moved.
const fromMain = (cmd, cwd = '/work/main') => evaluateGitCommand(cmd, {
  cwd, home: '/home/u', currentBranch: (d) => ({ '/work/main': MAIN, '/work/repo': 'agent/x' })[unwin(d)] ?? null, pushDestination: () => null, issueLabels: () => [], readText: () => null, pathExists: () => false,
});
const IN_MAIN = /pushing to main is blocked/;
const refused = (what, cmd, reason, cwd) => {
  const r = fromMain(cmd, cwd);
  assert.equal(r.decision, 'deny', `${what}: allowed (${cmd})`);
  assert.match(r.reason, reason, `${what}: ${r.reason}`);
};
const accepted = (what, cmd, cwd) => {
  const r = fromMain(cmd, cwd);
  assert.equal(r.decision, 'allow', `${what}: ${r.reason} (${cmd})`);
};
const PH = `${PB} origin HEAD`;

test('T1: an exit that may leave no shell (coproc / nohup / command, wrapped or in a child) is no proof that the cd worked, on every exit path', () => {
  // (a direct `cd X || W exit 1; P`, a failure group `cd X || { echo no; W exit 1; }; P`, and a loop body with the push INSIDE it. On main: `coproc` direct, `nohup` / `command` direct + group were ALLOWED; `command` is zsh: "not found", it goes on)
  for (const w of ['coproc', 'nohup', 'command']) {
    refused(`${w}, direct`, `cd /work/repo || ${w} exit 1; ${PH}`, BRANCH);
    refused(`${w}, failure group`, `cd /work/repo || { echo no; ${w} exit 1; }; ${PH}`, BRANCH);
    refused(`${w}, loop body (regression row: denied on main already)`, `for d in a; do cd /work/repo || ${w} exit 1; ${PH}; done`, BRANCH);
  }
  refused('coproc { exit 1; }, direct', `cd /work/repo || coproc { exit 1; }; ${PH}`, BRANCH);
  refused('coproc { exit 1; } inside a failure group', `cd /work/repo || { echo no; coproc { exit 1; }; }; ${PH}`, BRANCH);
  // (the same forms with a plain exit stay proven: the rule is narrower, not off)
  accepted('exit 1', `cd /work/repo || exit 1; ${PH}`);
  accepted('exit', `cd /work/repo || exit; ${PH}`);
  accepted('failure group', `cd /work/repo || { echo no >&2; exit 1; }; ${PH}`);
  accepted('loop body', `for d in a; do cd /work/repo || exit 1; ${PH}; done`);
  accepted('exit 255', `cd /work/repo || exit 255; ${PH}`);
  // (regression row, no teeth: the loop contract forgets the proof at the body's end, so a push AFTER the loop stays refused)
  refused('push after the loop', `for d in a; do cd /work/repo || exit 1; done; ${PH}`, BRANCH);
});

test('T1 F2: an exit number longer than 3 digits is no exit (bash 5.3 "numeric argument required": the shell goes on)', () => {
  for (const n of ['99999999999999999999', '9223372036854775808']) {
    refused(`exit ${n}, direct`, `cd /work/repo || exit ${n}; ${PH}`, BRANCH);
    refused(`exit ${n}, failure group`, `cd /work/repo || { echo no; exit ${n}; }; ${PH}`, BRANCH);
    refused(`exit ${n}, loop body`, `for d in a; do cd /work/repo || exit ${n}; ${PH}; done`, BRANCH);
  }
});

test('T1: `coproc cd` and `coproc { cd; }` run in a background child: the parent stays where it was', () => {
  // (all four were ALLOWED on main: the push ran in /work/main)
  refused('coproc cd; P', `coproc cd /work/repo; ${PH}`, IN_MAIN);
  refused('coproc { cd; }; P', `coproc { cd /work/repo; }; ${PH}`, IN_MAIN);
  refused('coproc cd && P', `coproc cd /work/repo && ${PH}`, IN_MAIN);
  refused('coproc { cd; } && P', `coproc { cd /work/repo; } && ${PH}`, IN_MAIN);
  refused('cd /work/repo || coproc exit 1 (the exit is the child\'s)', `cd /work/repo || coproc exit 1; ${PH}`, BRANCH);
  refused('cd /work/repo || nohup exit 1', `cd /work/repo || nohup exit 1; ${PH}`, BRANCH);
  // (the child's OWN commands are judged where the child is: the push inside the group runs in /work/repo, and a cd to main inside it is the push's place)
  accepted('from main: push inside coproc { cd repo; P; }', `coproc { cd /work/repo; ${PH}; }`);
  refused('from repo: push inside coproc { cd main; P; }', `coproc { cd /work/main; ${PH}; }`, IN_MAIN, '/work/repo');
  accepted('from repo: coproc { cd main; }; P (the parent stays on repo)', `coproc { cd /work/main; }; ${PH}`, '/work/repo');
  accepted('coproc { cd repo || exit 1; P; } (an exit inside the child proves the child\'s cd)', `coproc { cd /work/repo || exit 1; ${PH}; }`);
  accepted('cd repo; coproc P', `cd /work/repo; coproc ${PH}`);
  accepted('cd repo && P', `cd /work/repo && ${PH}`);
  // (an exit inside a coproc group proves nothing for the commands after the group)
  refused('cd X || coproc { exit 1; }; P', `cd /work/repo || coproc { exit 1; }; ${PH}`, BRANCH);
  // (a cd in a coproc group inside a loop body is the child's: the next iteration starts where the parent was, in /work/main)
  refused('loop: cd main; coproc { cd repo; }', `for d in a b; do ${PH}; cd /work/main; coproc { cd /work/repo; }; done`, IN_MAIN, '/work/repo');
});

test('T1 F8: a branch switched by a `coproc` child may not have happened when the next command runs', () => {
  // (allowed on main: the switch was believed, the push judged on agent/y)
  refused('coproc git checkout; P', `coproc git switch agent/y; ${PH}`, BRANCH);
  refused('coproc { git checkout; }; P', `coproc { git switch agent/y; }; ${PH}`, BRANCH);
  refused('coproc { git checkout; } && P', `coproc { git switch agent/y; } && ${PH}`, BRANCH);
});

// ---- review round 1 (#761): R1-B1, a cd behind `builtin` / `command` / `time` leaves the directory unknown, and the package scripts / runner bins the line then runs must not be skipped ----
// Why: on the merge base `builtin cd packages/app && npm test` read packages/app/package.json and judged its `pretest`; with the directory unknown (T2) neither that script nor `npx tool`'s bin was looked up, so a
// blocked operation in them ran unseen. The line is refused when the directory is unknown and it runs a package script or a runner bin; the same lines with no cd behind a wrapper stay allowed.
test('R1-B1: a package script or a runner bin run after a cd behind builtin / command / time is judged or refused, not skipped', () => {
  const lifecycle = { 'packages/app/package.json': JSON.stringify({ name: 'app', scripts: { pretest: `${PB} origin ${MAIN}`, test: 'echo ok' } }) };
  const bin = { 'packages/app/package.json': JSON.stringify({ name: 'app', scripts: { test: 'echo ok' } }), 'packages/app/node_modules/.bin/tool': `#!/bin/sh\n${PB} origin ${MAIN}\n` };
  for (const w of ['builtin', 'command', 'time', '\\time']) {
    for (const j of [' && ', '; ']) {
      denies(`${w} cd; npm test (pretest pushes main)`, `${w} cd packages/app${j}npm test`, lifecycle, /./);
      denies(`${w} cd; npx tool (the bin pushes main)`, `${w} cd packages/app${j}npx tool`, bin, /./);
    }
  }
  // (the unknown directory reaches a text the line starts too)
  denies('builtin cd; bash -c "npm test"', `builtin cd packages/app && bash -c 'npm test'`, lifecycle, /./);
  // (everyday: no cd behind a wrapper, so the directory is known; a cd with no wrapper reads the manifest as before)
  const quiet = { 'package.json': JSON.stringify({ name: 'x', scripts: { test: 'echo ok' } }), 'packages/app/package.json': JSON.stringify({ name: 'app', scripts: { test: 'echo ok' } }) };
  allows('\\time make', '\\time make', quiet);
  allows('FOO=1 time npm test', 'FOO=1 time npm test', quiet);
  allows('time npm test', 'time npm test', quiet);
  allows('cd packages/app && npm test (plain cd, harmless manifest)', 'cd packages/app && npm test', quiet);
  denies('cd packages/app && npm test (plain cd, pretest pushes main)', 'cd packages/app && npm test', lifecycle, /./);
});

// ---- review round 1 (#761): R1-B2 / R1-B3, the child a `coproc` starts is the one construct that follows it, whole ----
// From /work/repo (on agent/x). Why: only the `{` right after `coproc` is the child's boundary, so a nested `{ cd main; }` inside it is a plain group and the child goes on in main (the merge base refused the
// push there; the nested group's closer put the parent's directory back and the push was judged on agent/x). And `coproc if cd main && P; then :; fi` runs the whole `if` in the child: its cd moves the child for the
// push chained to it (the merge base refused that too; marking the first command as spawned made the cd be ignored).
test('R1-B2: a brace group nested in `coproc { }` is a plain group, the child stays where its cd put it', () => {
  refused('coproc { { cd main; }; P; }', `coproc { { cd /work/main; }; ${PH}; }`, IN_MAIN, '/work/repo');
  refused('coproc NAME { { cd main; }; P; }', `coproc NAME { { cd /work/main; }; ${PH}; }`, DIRS, '/work/repo');
  refused('coproc { { { cd main; }; }; P; }', `coproc { { { cd /work/main; }; }; ${PH}; }`, IN_MAIN, '/work/repo');
  // (still the child's: its own cd never reaches the parent, nested or not)
  accepted('coproc { { cd main; }; }; P (the parent stays on repo)', `coproc { { cd /work/main; }; }; ${PH}`, '/work/repo');
  accepted('coproc { { cd repo; }; P; } from main', `coproc { { cd /work/repo; }; ${PH}; }`);
});

test('R1-B3: a compound after `coproc` is the child whole: a cd in it moves the commands chained inside it, never the parent', () => {
  refused('coproc if cd main && P; then :; fi', `coproc if cd /work/main && ${PH}; then :; fi`, IN_MAIN, '/work/repo');
  refused('coproc if cd main; then P; fi', `coproc if cd /work/main; then ${PH}; fi`, DIRS, '/work/repo');
  refused('coproc while cd main && P; do break; done', `coproc while cd /work/main && ${PH}; do break; done`, IN_MAIN, '/work/repo');
  accepted('coproc if cd main; then :; fi; P (the parent stays on repo)', `coproc if cd /work/main; then :; fi; ${PH}`, '/work/repo');
  accepted('coproc if cd repo && P; then :; fi from main', `coproc if cd /work/repo && ${PH}; then :; fi`);
  refused('coproc if cd repo; then :; fi; P from main (the parent stays in main)', `coproc if cd /work/repo; then :; fi; ${PH}`, IN_MAIN);
  // (R2-S1: after `coproc` an `if` / `while` is the construct, never a name: the group in its condition is a plain group, so the cd in it stays for the push in the child)
  refused('coproc if { cd main; }; then P; fi', `coproc if { cd /work/main; }; then ${PH}; fi`, DIRS, '/work/repo');
  refused('coproc while { cd main; }; do P; break; done', `coproc while { cd /work/main; }; do ${PH}; break; done`, DIRS, '/work/repo');
});
