// Why (issue #76 + #81 t7): the protected-files guard judged a shell variable by the LAST value the line gave it, and did not see an arithmetic assignment as an assignment.
//   1. `F=settings.json; printf x > ~/.claude/$F; F=safe` was allowed: the write was judged as ~/.claude/safe. Now each use is judged with every value the name is given
//      on the line ("readings"): the line is allowed only when every one is. The harmless shape `if …; then out=$3; else out="$dir/x"; fi; awk … > "$out"` (every value
//      harmless) stays allowed, and so do two writes whose values are both harmless.
//   2. `n=1; : $((n+=6)); bash s$n.sh` ran s7.sh while the guard read s1.sh. An assignment form inside `$(( ))`, `(( ))` or `let` (`=`, `op=`, `++`, `--`, before or after
//      the name, with or without blanks) now makes the name only known at run time: a script or a writer it picks is refused. `$((n+1))` only reads and stays allowed.
// The file system is faked; the guarded path is spelled split so a hook that scans this file does not take it for a command.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve, dirname, basename } from 'node:path';
import { evaluateBashForFiles, carriedLoopNames } from '../pipeline/hooks/lib/files-policy.mjs';

const PROJ = '/home/u/proj';
const CL = '.cl' + 'aude';
const BAD = `echo x > ~/${CL}/settings.json`; // (a script that writes a protected file)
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
const run = (command, spec = {}) => {
  const fsOpts = fakeFs(PROJ, spec, ['d']);
  return evaluateBashForFiles(command, { home: '/home/u', env: {}, platform: 'linux', realpath: (p) => p, cwd: PROJ, ...fsOpts, existsSync: fsOpts.pathExists });
};
const SCRIPTS = { 's1.sh': 'echo hi', 's7.sh': BAD, 's6.sh': 'echo hi', 's8.sh': 'echo hi' };
const deny = (command, spec) => test(`DENY ${command}`, () => { const r = run(command, spec); assert.equal(r.decision, 'deny', `${command} -> ${r.reason}`); });
const allow = (command, spec) => test(`ALLOW ${command}`, () => { const r = run(command, spec); assert.equal(r.decision, 'allow', `${command} -> ${r.reason}`); });

// ---- 1. the value at the use, not the last value ----------------------------------------------------------------------------
deny(`F=settings.json; printf x > ~/${CL}/$F; F=safe`);
deny(`F=settings.json; printf x >> ~/${CL}/$F; F=safe`);
deny(`F=settings.json; cp x ~/${CL}/$F; F=safe`);
deny(`F=settings.json; echo x | tee ~/${CL}/$F; F=safe`);
deny(`F=settings.json; printf x > ~/${CL}/\${F}; F=safe`);
deny(`F=settings.json; printf x > "$HOME/${CL}/$F"; F=safe.txt`);
deny(`export F=settings.json; printf x > ~/${CL}/$F; export F=safe`);
deny(`F=settings.json; printf x > ~/${CL}/$F; F=safe; F=other`);
// the value changes in a loop after the write, or the write is in a loop that changes it
deny(`F=settings.json; printf x > ~/${CL}/$F; for F in safe other; do :; done`);
deny(`F=safe; for i in 1 2; do printf x > ~/${CL}/$F; F=settings.json; done`);
deny(`F=settings.json; while true; do printf x > ~/${CL}/$F; F=safe; break; done`);
// a function body runs when it is called, with the value then
deny(`F=settings.json; f() { printf x > ~/${CL}/$F; }; f; F=safe`);
deny(`F=safe; f() { printf x > ~/${CL}/$F; }; F=settings.json; f; F=safe`);
// the value is built from another name that changes
deny(`D=${CL}; F=settings.json; printf x > ~/$D/$F; F=safe`);
deny(`F=settings.json; G=$F; printf x > ~/${CL}/$G; G=safe`);
// a script picked by the name
deny('S=s7.sh; bash $S; S=s1.sh', SCRIPTS);
deny('S=s7.sh; bash $S; for S in s1.sh; do :; done', SCRIPTS);

// ---- 2. harmless shapes stay allowed ----------------------------------------------------------------------------------------
allow('if [ $# -eq 3 ]; then out=$3; else out="$dir/task-${n}-brief.md"; fi; awk \'{print}\' in.md > "$out"');
allow('if [ $# -eq 3 ]; then out=$3; else out="$dir/task-${n}-brief.md"; fi; awk \'{print}\' in.md >> "$out"');
allow('F=a.txt; printf x > $F; F=b.txt; printf y > $F');
allow('F=a.txt; printf x > $F; F=b.txt');
allow('F=safe; printf x > ~/notes/$F; F=other; printf y > ~/notes/$F');
allow('S=s1.sh; bash $S; S=s6.sh; bash $S', SCRIPTS);
allow('F=a.txt; F=b.txt; printf y > /tmp/$F');

// ---- 3. arithmetic assignments make the name unknown ------------------------------------------------------------------------
deny('true && n=1; : $((n+=6)); bash s$n.sh', SCRIPTS);
deny('n=6; : $((n++)); bash s$n.sh', SCRIPTS);
deny('n=8; : $((n--)); bash s$n.sh', SCRIPTS);
deny('n=6; : $((++n)); bash s$n.sh', SCRIPTS);
deny('n=8; : $((--n)); bash s$n.sh', SCRIPTS);
deny('n=1; : $(( n = 7 )); bash s$n.sh', SCRIPTS);
deny('n=1; : $((n=7)); bash s$n.sh', SCRIPTS);
deny('n=1; : $(( n += 6 )); bash s$n.sh', SCRIPTS);
deny('n=1; : $(( n ++ )); bash s$n.sh', SCRIPTS);
deny('n=1; : $(( n *= 7 )); bash s$n.sh', SCRIPTS);
deny('n=1; echo $((n = 7)); bash s$n.sh', SCRIPTS);
deny('n=1; x=$((n+=6)); bash s$n.sh', SCRIPTS);
deny('n=1; ((n+=6)); bash s$n.sh', SCRIPTS);
deny('n=1; (( n = 7 )); bash s$n.sh', SCRIPTS);
deny('n=6; ((n++)); bash s$n.sh', SCRIPTS);
deny('n=6; (( ++n )); bash s$n.sh', SCRIPTS);
deny('n=1; let n+=6; bash s$n.sh', SCRIPTS);
deny('n=1; let "n=7"; bash s$n.sh', SCRIPTS);
deny('n=6; let n++; bash s$n.sh', SCRIPTS);
deny('n=1; let m=2 n=7; bash s$n.sh', SCRIPTS);
deny('n=1; : $((m=2, n=7)); bash s$n.sh', SCRIPTS);
deny('n=1; : $((m=n+1, n+=6)); bash s$n.sh', SCRIPTS);
// the name is then used to build a write target
deny(`n=1; : $((n+=6)); printf x > ~/${CL}/f$n`);
deny(`n=1; : $((n=7)); cp x ~/${CL}/settings$n.json`);
// a name built from the arithmetic-assigned one
deny('n=1; : $((n+=6)); S=s$n.sh; bash $S', SCRIPTS);
// a use of the name before the assignment is still judged with the value it has there... and the later script is judged unknown
deny('n=7; bash s$n.sh; : $((n=1))', SCRIPTS);

// arithmetic that only reads
allow('n=1; : $((n+1)); bash s$n.sh', SCRIPTS);
allow('n=1; x=$((n * 2 + 1)); bash s$n.sh', SCRIPTS);
allow('n=1; echo $((n == 1)); bash s$n.sh', SCRIPTS);
allow('n=1; echo $((n <= 7)) $((n >= 0)) $((n != 3)); bash s$n.sh', SCRIPTS);
allow('n=1; (( n > 0 )) && bash s$n.sh', SCRIPTS);
allow('n=1; (( n == 1 )); bash s$n.sh', SCRIPTS);
allow('n=1; let "m = n + 1"; bash s$n.sh', SCRIPTS);
allow('n=1; : $((m = n + 1)); bash s$n.sh', SCRIPTS);

// an indirect target (`$n` is the name of the variable that is assigned), a subscript, a nested and a long form
deny('n=1; m=n; : $(( $m = 7 )); bash s$n.sh', SCRIPTS);
deny('n=1; m=n; : $(( ${m} += 6 )); bash s$n.sh', SCRIPTS);
deny('n=1; : $(( (n=7) + 0 )); bash s$n.sh', SCRIPTS);
deny('n=1; for ((n=7; n<8; n++)); do :; done; bash s$n.sh', SCRIPTS);
deny('n=1; echo "$[n=7]"; bash s$n.sh', SCRIPTS);
deny('n=1; : $(( n[0] = 7 )); bash s$n.sh', SCRIPTS);
deny(`n=1; : $(( n<<=1, n+=5 )); printf x > ~/${CL}/f$n`);
allow('n=1; : $(( n << 1 )) $(( n >> 1 )) $(( n < 2 )); bash s$n.sh', SCRIPTS);
allow('n=1; echo $(( (n + 1) * 2 )); n=1; bash s$n.sh', SCRIPTS);

// too many readings (5 names with 2 values each and the target's 2 = 64 > 16): the target name is then only known at run time, not read as its last value
deny(`A=1; A=2; B=1; B=2; C=1; C=2; D=1; D=2; E=1; E=2; F=settings.json; printf x > ~/${CL}/$F; F=safe`);
deny('A=1; A=2; B=1; B=2; C=1; C=2; D=1; D=2; E=1; E=2; S=s7.sh; bash $S; S=s1.sh', SCRIPTS);
// a subscript too long to be told from a read is still taken for an assignment
deny(`n=1; : $(( n[${'a'.repeat(80)}] = 7 )); bash s$n.sh`, SCRIPTS);

// the body ends at its own closer: parentheses inside it are balanced, and an arithmetic with no closer takes the rest of the text
allow('n=1; : $(( (1+2) * 3 )); n=2; bash s$n.sh', SCRIPTS);
allow('n=1; : $(( (1+2) * 3 )); : $((4)); n=2; bash s$n.sh', SCRIPTS);
deny('n=1; : $(( n += 6 ; bash s$n.sh', SCRIPTS);
deny('n=1; echo "$[ n += 6 "; bash s$n.sh', SCRIPTS);
deny('n=1; : $(( (1) , (2) , n += 6 )); bash s$n.sh', SCRIPTS);
deny('n=1; : $(( (1) + (2) + (n += 6) )); bash s$n.sh', SCRIPTS);

// ---- 4. a name copied from a name with more than one value (#1076) ---------------------------------------------------------
// Failure caught: `G=$F` took the one value of F the reading pinned, so only "diagonal" readings were judged and `F=settings; G=$F; F=.json; cp x ~/.claude/$G$F`
// (really the protected settings file) was allowed. The copy of a name that holds more than one value is only known at run time.
deny(`F=settings; G=$F; F=.json; cp /work/x ~/${CL}/$G$F`);
deny(`F=settings; G=$F; F=.json; cp /work/x ~/${CL}/\${G}\${F}`);
deny(`F=settings; G=$F; F=.json; cp /work/x "$HOME/${CL}/$G$F"`);
deny(`F=settings; G=$F; F=.json; cat /work/x > ~/${CL}/$G$F`);
deny(`F=settings; G=$F; F=.json; echo hi > ~/${CL}/$G$F`);
deny(`F=settings; G=$F; F=.json; echo hi | tee ~/${CL}/$G$F`);
deny(`F=pipe; G=$F; F=line; rm -rf ~/${CL}/$G$F`);
deny(`F=judge; G=$F; F=.md; cp /work/x ~/${CL}/agents/$G$F`);
deny(`F=re; G=$F; F=view; rm -rf ~/${CL}/skills/$G$F`);
deny(`F=owner; G=$F; F=-go; cp /work/x ~/${CL}/pipeline-state/$G$F`);
// two loops over the same name: the copy keeps the first loop's word, the use sees the second's
deny(`for v in a pipe; do X=$v; done; for v in line d; do rm -rf ~/${CL}/$X$v; done`);
// still allowed: the copy is not used in a write, or the name has one value
allow('F=a; G=$F; F=b; cp /work/x /work/out');
allow('F=a; G=$F; cp /work/x /work/$G');
allow('F=a; G=$F; cp /work/x /work/$G$F');
// Failure caught (round 1): a copy of a multi-valued name must not be refused outright. Every value of the source is judged for the copy, so harmless values stay allowed.
allow('if test -d dist; then dir=dist; else dir=build; fi; out="$dir/results.txt"; echo done > "$out"');
allow('for name in api web; do log="logs/$name.log"; touch "$log"; done; for name in api web; do echo "$name"; done');
allow('PORT=4000; URL=http://localhost:$PORT; curl $URL; PORT=4001; URL=http://localhost:$PORT; curl $URL');
allow('dir=build; src="$dir/report.txt"; dir=archive; cp "$src" archive/report.txt');
// ...and the combination of two values is still judged: a copy of one value next to another value of its source
deny(`for v in a settings; do X=$v; done; for v in .json d; do cp /work/x ~/${CL}/$X$v; done`);
deny(`if true; then F=settings; else F=safe; fi; G=$F; F=.json; cp /work/x ~/${CL}/$G$F`);
// Failure caught (round 2): two names copied from ONE single-loop variable multiplied to 25 readings (> 16) and were refused; a single loop of 17+ words did the same with one copy.
// A single loop is already pinned per word (loopReadings), so its words are not written out; only a name with more than one loop, or a plain assignment too, is.
allow('for f in a b c d e; do log=logs/$f.log; report=out/$f.txt; touch "$log" "$report"; done');
allow(`for f in ${Array.from({ length: 17 }, (_, i) => `a${i}`).join(' ')}; do out=dist/$f.js; cp src/$f.ts "$out"; done`);
// ...a copy of a loop variable is still judged for every word of a single loop of a few words
deny(`for f in settings safe; do g=$f; cp /work/x ~/${CL}/$g.json; done`);
// Failure caught (round 2): a source that carries a case attribute was written out raw (`BUILD`), so `script=$job.sh` was judged as BUILD.sh while bash runs build.sh (the
// attribute lowercases what job holds). The mirror case: the protected write sits in build.sh only.
const CASE_SCRIPTS = { 'build.sh': BAD, 'BUILD.sh': 'echo hi', 'test.sh': 'echo hi', 'TEST.sh': 'echo hi' };
deny('declare -l job=BUILD; script=$job.sh; job=TEST; bash "$script"', CASE_SCRIPTS);
allow('declare -l job=BUILD; script=$job.sh; job=TEST; bash "$script"', { 'build.sh': 'echo hi', 'BUILD.sh': BAD, 'test.sh': 'echo hi', 'TEST.sh': 'echo hi' });
// Failure caught (round 3): a copy of a `declare -l` name read beside the name's later value was judged only as build-build / test-test (the base diagonal); build-test.sh is the script bash runs.
deny('declare -l stage=BUILD; previous=$stage; stage=TEST; bash "$previous-$stage.sh"', { 'build-test.sh': BAD, 'build-build.sh': 'echo hi', 'test-test.sh': 'echo hi', 'test-build.sh': 'echo hi' });
// Failure caught (round 4): the case attribute was applied to every value of the name wherever it was declared. A value given BEFORE the declaration is not cased, and a second case
// declaration changes what the first one cased: the script that runs (BUILD.sh, or build.sh) was left out of the readings. Only one case declaration made before every use is applied.
deny('job=BUILD; script=$job.sh; declare -l job=TEST; bash "$script"', { 'BUILD.sh': BAD, 'build.sh': 'echo hi', 'test.sh': 'echo hi', 'TEST.sh': 'echo hi' });
deny('declare -l j=BUILD; s=$j.sh; declare -u j=x; bash "$s"', { 'build.sh': BAD, 'BUILD.sh': 'echo hi', 'x.sh': 'echo hi', 'X.sh': 'echo hi' });

// ---- 5. follow-ups of the copied-name rule (#1263, #1264, #1268) -------------------------------------------------------------
// Failure caught (#1263): with more readings than the scan follows (here 5 x 5 values of two other names), a copy of a loop variable is only known at run time, and the rule read a single-quoted
// literal `$name` as a copy of `name` (the value is scanned after its quotes are removed): the harmless sed edit of config.txt was refused. The name is not read: the quotes keep the text as it is.
const MANY = ['a', 'b'].map((n) => [1, 2, 3, 4, 5].map((i) => `${n}=${i}`).join('; ')).join('; ');
allow(`${MANY}; for name in api web; do token='$name'; sed -i "s/$token/$name/g" config.txt; done`);
allow('name=old; token=\'$name\'; name=new; sed -i "s/$token/$name/g" config.txt');
// ...a double-quoted `$name` is a read of `name`: the same line with `"$name"` is still a copy (only known at run time, so a protected write through it is refused)
deny(`${MANY}; for name in api web; do token="$name"; echo x > ~/${CL}/$token; done`);
deny(`F=settings; G="$F"; F=.json; cp /work/x ~/${CL}/$G$F`);
// Failure caught (#1264): a name copied from the loop variable INSIDE the loop carries the previous pass's word into the next one (`G` holds `pip` while F is `eline`), but G followed F's one
// pin per reading, so only `pippip/x`, `elineeline/x` and the not-run reading were judged and the second pass, which writes the protected pipeline folder, was allowed.
deny(`for F in pip eline; do cp /work/x ~/${CL}/$G\${F}/x; G=$F; done`);
allow(`for F in pip eline; do cp /work/x ~/${CL}/$G\${F}/x; G=; done`);
// ...a copy made before the use in the same pass is the pin's word, as it was
allow('for F in a b; do G=$F; cp /work/x /work/$G; done');
// Failure caught (#1268): the pre-check stopped at the space inside the quoted value (`X="x $v"`), so the two-loop copy was judged on the diagonal only and the script `x settings.sh` (which
// writes a protected file) was run unjudged.
deny('for v in a settings; do X="x $v"; done; for v in .sh d; do bash "$X$v"; done', { 'x settings.sh': BAD, 'settings.sh': 'echo hi' });
// Failure caught (#1287 R1-B1): the word was cut at `(`, so `token=$(basename "$name")` read as a value with no reads and the script `task-web-dev.sh`, picked by the copy and the second loop's word, was run unjudged.
deny(`${MANY}; for name in api web; do token=$(basename "$name"); done; for name in dev prod; do bash "task-$token-$name.sh"; done`, { 'task-web-dev.sh': BAD, 'task-api-api.sh': 'echo hi' });
// Failure caught (#1287 R1-F1): the word was cut at the blank inside `${pfx:-a b}`, so the `$name` after it was never read and the same cross-loop script was run unjudged.
deny(`${MANY}; for name in api web; do token=\${pfx:-a b}$name; done; for name in dev prod; do bash "task-$token-$name.sh"; done`, { 'task-a bweb-dev.sh': BAD, 'task-api-api.sh': 'echo hi' });
// Failure caught (#1287 R2-B1): a `$(…)` re-assignment of a name the loop body already read made it "carried" even though the substitution reads no variable: the everyday `tmp=$(mktemp)` after `cp "$file" "$tmp"` was refused.
allow('for file in a b; do cp "$file" "$tmp"; tmp=$(mktemp); done');
// Failure caught (#1287 R3-B1): the quoted form `tmp="$(mktemp)"` was not followed (a `$(` inside double quotes ended the scan), so `tmp` stayed carried and the same everyday copy was refused.
allow('for file in a b; do cp "$file" "$tmp"; tmp="$(mktemp)"; done');
// ... while a quoted substitution that reads the loop word still carries it.
deny(`for F in pip eline; do cp /work/x ~/${CL}/$G\${F}/x; G="$(echo x $F)"; done`);
// Failure caught (#1287 R4-B1): a quote inside the quoted `$(…)` ended the scan, so `tmp="$(mktemp '/tmp/copy batch.XXXXXX')"` and `tmp="$(mktemp "$dir/x.XXXXXX")"` kept `tmp` carried and the everyday copy was refused.
allow(`for file in a b; do cp "$file" "$tmp"; tmp="$(mktemp '/tmp/copy batch.XXXXXX')"; done`);
allow('for file in a b; do cp "$file" "$tmp"; tmp="$(mktemp "$dir/x.XXXXXX")"; done');
// ... while a quoted substitution with its own quotes that reads the loop word still carries it.
deny(`for F in pip eline; do cp /work/x ~/${CL}/$G\${F}/x; G="$(echo "x" $F)"; done`);
// Failure caught (#1287 R2-B1 follow-up): a `)` inside quotes ended the substitution's span early, so `$F` after it was not read and `G=$(echo ")" $F)` (a copy of the loop word, carried to the next pass) stopped counting as carried.
deny(`for F in pip eline; do cp /work/x ~/${CL}/$G\${F}/x; G=$(echo ")" $F); done`);
// Failure caught (#1287 CI H2): the loop-carried scan read every loop to its `done`, so 200 kB of `for i in ` took two minutes; past 64 loops it stops and every name the line gives is only known at run time (a write through one is refused), never a longer scan.
allow(`${'for q in x; do :; done; '.repeat(3)}D=ok; echo x > ~/$D/a.txt`);
deny(`${'for q in x; do :; done; '.repeat(65)}D=ok; echo x > ~/$D/a.txt`);
// Failure caught (#1291): any word starting with `done` ended the loop scan, so `done_count=0` (an assignment) or `echo done` (an argument) stopped it before `previous=$stage`: `previous`
// was not counted as carried and the second pass's script `run-build-test.sh` (which writes a protected file) was run unjudged. Only a `done` in command position closes the loop.
const RUN = { 'run-build-test.sh': BAD, 'run--build.sh': 'echo hi', 'run--test.sh': 'echo hi', 'run-build-build.sh': 'echo hi', 'run-test-test.sh': 'echo hi', 'run-test-build.sh': 'echo hi' };
deny('for stage in build test; do done_count=0; bash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
deny('for stage in build test; do echo done; bash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
// ... while a real `done` still closes the loop: a name assigned after it is not carried.
allow('for stage in build test; do bash "run-$previous-$stage.sh"; done; previous=$stage', { ...RUN, 'run-build-test.sh': 'echo hi' });
// Failure caught (#1386 R1-B3): the scan's text starts in the loop's word list, so a line-start `done` matched the first WORD: `for state in done pending` closed at once and `previous` was not carried.
deny('for state in done pending; do bash "run-$previous-$state.sh"; previous=$state; done', { 'run-done-pending.sh': BAD, 'run--done.sh': 'echo hi', 'run--pending.sh': 'echo hi', 'run-done-done.sh': 'echo hi', 'run-pending-pending.sh': 'echo hi', 'run-pending-done.sh': 'echo hi' });
// Failure caught (#1386 R1-B1): a `done` before a closing quote (a loop inside `bash -c '…'`) no longer closed the loop, so the parent's later `dest=$dest.log` counted as carried and the harmless copy was refused.
allow(`export dest=report; bash -c 'for item in a b; do echo "$dest"; done'; dest=$dest.log; cp result "$dest"`);
// Failure caught (#1386 R1-B4): a `done` in quoted text (`echo "phase complete; done with checks"`) or a `done)` case label ended the scan, so `previous` was not carried and the second pass's
// script `run-build-test.sh` was run unjudged. A `done` closes only at the loop's own quoting level, and inside a case a `done)` / `done|` is a label.
deny('for stage in build test; do echo "phase complete; done with checks"; bash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
deny('for stage in build test; do echo "$(date) done with $stage"; bash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
deny('for stage in build test; do case $mode in\ndone) echo x;;\nesac; bash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
// Failure caught (#1586 R2-B1): a `(` in quoted text (`echo 'arr=(';`) was read as an array open around the real `case`, so its `done)` label closed the loop and `previous` was not carried.
deny('for stage in build test; do echo \'arr=(\'; case $mode in\ndone) echo x;;\nesac; bash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
deny('for stage in build test; do echo "arr=("; case $mode in\ndone) echo x;;\nesac; bash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
deny('for stage in build test; do # arr=(\ncase $mode in\ndone) echo x;;\nesac; bash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
// (R3-B1: the `(` of `<(` had no level of its own, so it was skipped as another quoting level and the outer `arr=(` made the real case an array word)
deny('for stage in build test; do arr=(<(case $stage in\ndone) echo ok;;\nesac)); bash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
// ... while the real `done` after a case still closes the loop, and a loop that ends inside `bash -c '…'` still closes at its own quoting level.
allow('for stage in build test; do case $stage in build) echo b;; esac; bash "run-$stage.sh"; done; previous=$stage', { 'run-build.sh': 'echo hi', 'run-test.sh': 'echo hi' });
allow(`export dest=report; bash -c 'for item in a b; do echo "$dest"; done | sort'; dest=$dest.log; cp result "$dest"`);
// Failure caught (#1386 R2-B1): a loop inside `$(…)` raised the depth, but its `done` (inside the substitution) was skipped, so the outer `done` did not close the loop and `previous=$stage`
// after it counted as carried: the harmless script run was refused.
allow('for stage in build test; do echo "$(for x in a b; do echo "$x"; done)"; bash "run-$previous-$stage.sh"; done; previous=$stage', { ...RUN, 'run-build-test.sh': 'echo hi' });
// Failure caught (#1386 R2-B2): an apostrophe in a `#` comment opened a quote, so the real `done` on the next line was skipped and the same harmless run was refused.
allow('for stage in build test; do bash "run-$previous-$stage.sh"; # don\'t reuse the previous stage\ndone; previous=$stage', { ...RUN, 'run-build-test.sh': 'echo hi' });
// ... and a `done` inside a comment does not close the loop.
deny('for stage in build test; do # all done; really\nbash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
// Failure caught (#1386 R2-B3): the word `case` in a message opened a case, so the real `done | sort` read as a case label and the parent's `dest=$dest.log` counted as carried: the copy was refused.
allow(`export dest=report; bash -c 'for item in a b; do echo "test case passed: $dest"; done | sort'; dest=$dest.log; cp result "$dest"`);
// Failure caught (#1386 R3-B1): a `#` after an escaped blank (`issue\ #123`, one word) was read as a comment, so the real `done` after it was skipped and the harmless run was refused.
allow('for stage in build test; do echo issue\\ #123; bash "run-$previous-$stage.sh"; done; previous=$stage', { ...RUN, 'run-build-test.sh': 'echo hi' });
// Failure caught (#1386 R3-B2): a `case` right after `if` opened no case, so its `done)` label closed the loop and `previous` was not carried: the script run was not judged.
deny('for stage in build test; do if case $mode in\ndone) true;;\nesac; then :; fi; bash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
// Failure caught (#1386 R3-S1): a `done` in command position inside a `#` comment closed the loop (the comment's own level is what stops it).
deny('for stage in build test; do # status; done\nbash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
// Failure caught (#1386 R3-F1): a comment inside backticks ran past the closing backtick, so the real `done` was skipped and the harmless run was refused.
allow('for stage in build test; do v=`date # now`; bash "run-$previous-$stage.sh"; done; previous=$stage', { ...RUN, 'run-build-test.sh': 'echo hi' });
// Failure caught (#1386 R4-B1): a `#` right after a case label's `)` was not read as a comment, so the apostrophe in `# don't rebuild` opened a quote, the real `done` was skipped and the harmless run was refused.
allow('for stage in build test; do case $stage in build)# don\'t rebuild\n:;; esac; bash "run-$previous-$stage.sh"; done; previous=$stage', { ...RUN, 'run-build-test.sh': 'echo hi' });
// Failure caught (#1399): the backslash-newline before a comment line counted as an escaped character, so the `#` at the start of the next line was not read as a comment, the apostrophe in `don't` opened a quote,
// the real `done` was skipped and the harmless run was refused. Bash removes `\<newline>`, so the `#` follows the blank before the backslash and starts a comment.
allow('for stage in build test; do bash "run-$previous-$stage.sh" \\\n# don\'t reuse the previous stage\ndone; previous=$stage', { ...RUN, 'run-build-test.sh': 'echo hi' });
// ... while a `done` inside such a comment still closes nothing (the second pass's script is judged).
deny('for stage in build test; do \\\n# status; done\nbash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
// Failure caught (#1392): the `for` / `while` / `until` words in a quoted message raised the loop depth while its quoted `done` did not lower it, so the real `done` did not close the loop, `dest=$stage` after it counted as
// carried and the harmless `cp result "$dest"` was refused. Fixed with #1386 R2-B1 (loop keywords count only at the loop's own quoting level); these rows keep it fixed.
allow('dest=report; for stage in build test; do echo "waiting for $stage to be done in $dest"; done; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do echo "waiting for stage to be done"; done; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do echo "wait: while true; do until x; for q in a; do"; echo "$dest"; done; dest=$stage; cp result "$dest"');
// ... while the same message with the copy INSIDE the loop (a real carry: `dest` holds the previous pass's word) or after a real nested loop is still refused.
deny('dest=report; for stage in build test; do echo "waiting for $stage to be done in $dest"; dest=$stage; done; cp result "$dest"');
deny('dest=report; for stage in build test; do echo waiting for $dest; for x in a; do echo y; done; dest=$stage; done; cp result "$dest"');
// Failure caught (#1433): the `)` that closed a process substitution `<(…)` / `>(…)` was read as a word boundary, so a `#` glued after it (bash makes it part of the word, `/dev/fd/63#123`) started a comment, the real `done`
// was skipped, `dest=$stage` counted as carried and the harmless `cp result "$dest"` was refused (the base allowed the joined spelling; the unjoined one was misread the same way on the base).
allow('dest=report; for stage in build test; do echo <(echo ok)\\\n#123; echo "$dest"; done; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do echo <(echo ok)#123; echo "$dest"; done; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do echo >(cat)#123; echo "$dest"; done; dest=$stage; cp result "$dest"');
// ... while a name really carried across passes in a loop that has a process substitution is still refused, and a `#` after a blank still starts a comment that hides a `done` (the second pass's script is judged).
deny('dest=report; for stage in build test; do echo <(echo ok)#123; cp result "$dest"; dest=$stage; done');
deny('dest=report; for stage in build test; do echo >(cat) #123\necho "$dest"; dest=$stage; done; cp result "$dest"');
deny('for stage in build test; do echo <(echo ok) # status; done\nbash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
// Failure caught (#1440 R1-F1 / R1-B3): the frame pushed for `<(` / `>(` was popped by a case pattern's `)`, so the inner loop of `<(for …; do case …) …;; esac; done)` lost its level (its `done` closed the OUTER loop, a carried name was missed and the protected
// script was allowed), and a `#` after that pattern `)` was no comment (the apostrophe in `don't` hid the real `done`: a harmless copy refused).
deny('for stage in build test; do cat <(for x in a b; do case $x in a) echo hit;; esac; done); bash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
deny('for stage in build test; do cat >(for x in a b; do case $x in a) echo hit;; esac; done); bash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
allow('dest=report; for stage in build test; do echo "$dest"; cat <(case $stage in build)# don\'t rebuild\necho ok;; esac); done; dest=$stage; cp result "$dest"');
// Failure caught (#1440 R2-F1 / R2-B1): a `case` that is only an ARGUMENT inside `<(…)` (`grep case a`) was counted as an open case, so the `)` of `<(…)` and of the `$(` around it closed nothing, the loop's real `done` was
// missed and the harmless `cp result "$dest"` after the loop was refused (the base allowed it). A `case` counts only in command position.
allow('dest=report; for stage in build test; do x=$(diff <(grep case a) b); echo "$dest"; done; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do echo <(grep case a)#123; echo "$dest"; done; dest=$stage; cp result "$dest"');
// Failure caught (#1440 R3-B1): the raw newline of a `\<newline>` continuation was read as a command boundary, so `grep \<nl>  case a` raised an open case and the loop's `done` was missed (harmless copy refused); a continued `esac`
// ARGUMENT must not close a real case early either (the R1-F1 shape: the inner loop keeps its level, so the carried name is still seen).
allow('dest=report; for stage in build test; do x=$(diff <(grep \\\n  case a) b); echo "$dest"; done; dest=$stage; cp result "$dest"');
deny('for stage in build test; do cat <(for x in a b; do case $x in a) echo \\\n esac;; esac; done); bash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
// Failure caught (#1440 R4-B1): a `\` at the end of a COMMENT is plain text, but the newline after it was refused as a command boundary (the R3-B1 rule), so the real `esac` (and equally a `case`) on the next line was missed, the `<(…)` never closed and the
// loop's `done` was read at the wrong level (harmless copy refused). The newline that ends a comment is a boundary; a `\<newline>` outside a comment still is none (the rows above).
allow('dest=report; for stage in build test; do x=$(diff <(case $stage in build) echo ok;; # path ends in \\\n esac) b); echo "$dest"; done; dest=$stage; cp result "$dest"');
// Failure caught (#1470): a line holding only a `\` (a continuation bash removes) between that comment and the `esac` hid the `esac` from the scan, so the `<(…)` never closed, the loop's `done` was read at the wrong level and the harmless copy was refused.
allow('dest=report; for stage in build test; do x=$(diff <(case $stage in build) echo ok;; # path ends in \\\n\\\n esac) b); echo "$dest"; done; dest=$stage; cp result "$dest"');
// Failure caught (#1520): a case PATTERN that is the word `case` (`case )`, `(case)`, `case|`) was counted as a nested case (after a continued blank line, a newline or a `;;`), so the single `esac` left the `$(` / `<(` open,
// the loop's real `done` was missed and the harmless copy was refused. A `case` followed by `)` or `|` has no word to test, so it is never a real case: it is a pattern.
allow('dest=report; for stage in build test; do x=$(case $stage in # keywords \\\n\\\n case ) echo ok;; *) echo other;; esac); echo "$dest"; done; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do x=$(case $stage in build) echo ok;;\n case ) echo kw;; esac); echo "$dest"; done; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do x=$(diff <(case $stage in ( case ) echo kw;; esac) b); echo "$dest"; done; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do x=$(case $stage in build) echo ok;; case | other) echo kw;; esac); echo "$dest"; done; dest=$stage; cp result "$dest"');
// ... and the loop's own reader: a `case )` pattern at the loop's level left a case counted open, so the loop's `done |` was read as a pattern label, the scan ran past the loop and `dest=$stage` counted as carried.
allow('dest=report; for stage in build test; do case $stage in build) echo ok;; case ) echo kw;; esac; echo "$dest"; done | cat; dest=$stage; cp result "$dest"');
// Failure caught (#1544 R1-B1/B2): in `case | esac)` the `case` was skipped as a pattern but the `esac` after the `|` still closed the case, so a `done)` pattern after it ended the loop early (the carried
// `previous` was missed and the second pass's copy allowed), and inside `<(…)` the pattern's `)` closed the frame early (a harmless copy refused). An `esac` after a single `|` is a pattern too.
deny('previous=report; for stage in build test; do case $stage in build) :;; case | esac) :;; done) :;; esac; cp result "$previous"; previous=$stage; done');
allow('dest=report; for stage in build test; do echo "$dest"; cat <(case $stage in build) echo build;; case | esac)# don\'t expand keywords\n echo ok;; esac); done; dest=$stage; cp result "$dest"');
// ... and the same with an `esac` pattern after an opening `(` (#1544 R1-F1): `( esac )` closed the case, so `( done )` ended the loop before `previous=$stage` was read.
deny('previous=report; for stage in build test; do case $stage in build) :;; ( case ) :;; ( esac ) :;; ( done ) :;; esac; cp result "$previous"; previous=$stage; done');
// ... while zsh's `;|` arm end before `esac` still closes the case (#1544 R2-B1): with only `||` kept, the `$(` stayed open / `done |` read as a pattern and the harmless copy after the loop was refused.
allow('dest=report; for stage in build test; do x=$(case $stage in build) echo ok;| esac); echo "$dest"; done; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do case $stage in build) echo ok;| esac; echo "$dest"; done | cat; dest=$stage; cp result "$dest"');
// Failure caught (#1492): a keyword word that is only an ARGUMENT (`if` as rg's search pattern) made the `case` file name after it count as an opening case, so the `$(` stayed open, the loop's `done` was missed
// and the harmless copy after the loop was refused. A keyword opens the way to a `case` only in command position; a real `if case` / `do case` inside `$(` still counts.
allow('dest=report; for stage in build test; do echo "$dest"; v=$(rg -l if case notes); done; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do echo "$dest"; v=$(grep -l -e then -e do case notes); done; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do x=$(if case $stage in build) :;; esac; then echo ok; fi); echo "$dest"; done; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do x=$(for y in a; do case $y in a) :;; esac; done); echo "$dest"; done; dest=$stage; cp result "$dest"');
// Failure caught (#1559): carriedLoopNames counted `case` after a keyword anywhere (`rg -l if case notes`), so the argument words opened a case that never closed, `done |` read as a pattern label, the loop never closed,
// `dest` counted as carried and the harmless copy after the loop was refused. A keyword counts only in command position, as in PROC_CASE.
allow('dest=report; for stage in build test; do rg -l if case notes; echo "$dest"; done | cat; dest=$stage; cp result "$dest"');
// ... while a real `case` after `do` / `then` still opens a case: its `done)` label is no loop end, so the carried name is still seen.
deny('previous=report; for stage in build test; do if case $stage in\ndone) true;;\nesac; then :; fi; cp result "$previous"; previous=$stage; done');
deny('previous=report; for stage in build test; do if true; then case $stage in\ndone) true;;\nesac; fi; cp result "$previous"; previous=$stage; done');
// Failure caught (#1559 review R1-B1 / R1-F1): the command-position rule lost shapes the base counted, so a real case's `done)` label closed the loop scan and `previous` was not carried: `time -p` before the keyword, and a keyword right after
// a closing `}` with no `;` (a `]]` form is refused by the parser either way). A `}` that ends `${pat}` is no closing word: `rg -l ${pat} if case notes` still opens no case.
deny('previous=report; for stage in build test; do time -p if case $stage in\ndone) true;;\nesac; then :; fi; cp result "$previous"; previous=$stage; done');
deny('previous=report; for stage in build test; do if { true; } then case $stage in\ndone) true;;\nesac; fi; cp result "$previous"; previous=$stage; done');
allow('dest=report; for stage in build test; do rg -l ${pat} if case notes; echo "$dest"; done | cat; dest=$stage; cp result "$dest"');
// Failure caught (#1604): inside `$(…)` the case reader still took a keyword chain only after a separator and `time` without options, so a real `case` after `time -p if` or after a closing word (`fi`, `esac`, `done`) opened no case: the first
// pattern's `)` closed the `$(` early, a later `done)` label landed at the loop's own level, the loop scan ended there and the name carried across passes (`previous`) was missed (a line that should be refused was allowed).
deny('previous=report; for stage in build test; do x=$(time -p if case $stage in a) :;;\ndone) :;; esac; then :; fi); cp result "$previous"; previous=$stage; done');
deny('previous=report; for stage in build test; do x=$(if true; then :; fi if case $stage in a) :;;\ndone) :;; esac; then :; fi); cp result "$previous"; previous=$stage; done');
deny('previous=report; for stage in build test; do x=$(case $stage in b) :;; esac if case $stage in a) :;;\ndone) :;; esac; then :; fi); cp result "$previous"; previous=$stage; done');
deny('previous=report; for stage in build test; do x=$(while false; do :; done if case $stage in a) :;;\ndone) :;; esac; then :; fi); cp result "$previous"; previous=$stage; done');
// ... while a `}` that ends `${pat}` is no closing word inside `$(…)` either: `rg -l ${pat} if case notes` opens no case.
allow('dest=report; for stage in build test; do x=$(rg -l ${pat} if case notes); echo "$dest"; done | cat; dest=$stage; cp result "$dest"');
// Failure caught (#1625): `fi` / `done` / `esac` counted as a closing word after any whitespace, so the ARGUMENT words in `$(printf '%s\n' fi if case esac)` opened a case, the substitution's `)` did not close the `$(`, the loop's `done` was
// missed and the harmless copy after the loop was refused. A closing word counts only in command position (after a separator or at the start), in `$(…)` and in the loop-level reader alike.
allow('dest=report; for stage in build test; do echo "$dest"; x=$(printf \'%s\\n\' fi if case esac); done; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do echo "$dest"; x=$(rg -l fi if case notes); done; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do rg -l fi if case notes; echo "$dest"; done | cat; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do rg -l done if case notes; echo "$dest"; done | cat; dest=$stage; cp result "$dest"');
// ... a `\<newline>` continuation before the argument `fi` is no command end either.
allow('dest=report; for stage in build test; do echo "$dest"; x=$(rg -l \\\n fi if case notes); done; dest=$stage; cp result "$dest"');
// Failure caught (#1655): a printed `]]` argument counted as a closing word after any blank, so `printf '%s\n' ]] if case notes` in a substitution opened a fictitious case, the substitution's `)` was missed, the loop's `done` with it, and the harmless copy after the loop was refused.
// A `]]` / `}` closes a word only when a `[[` / `{` was opened in command position before it.
allow('dest=report; for stage in build test; do echo "$dest"; x=$(printf \'%s\\n\' ]] if case notes); done; dest=$stage; cp result "$dest"');
// Failure caught (#1656): the loop-level reader read the newline of a `\<newline>` continuation as a command separator, so `fi` after it (an argument of `rg`) made `if case` open a fictitious case, `done |` read as a pattern label and the copy after the loop was refused.
allow('dest=report; for stage in build test; do rg -l \\\n fi if case notes; echo "$dest"; done | cat; dest=$stage; cp result "$dest"');
// ... while a closing word after a real separator still opens a case (the #1604 shapes), at the loop level too.
deny('previous=report; for stage in build test; do if true; then :; fi if case $stage in\ndone) true;;\nesac; then :; fi; cp result "$previous"; previous=$stage; done');
// (#1673: a `]]` / `}` that closes a `[[` / `{` opened in command position still starts a closing-word chain, in `$(…)` and in the loop-level reader alike: without that alternative the real `case` was hidden, the `done)` label ended the loop scan and the name carried
// across passes (`previous`) was missed, a protected script run by the second pass went unjudged. At evaluateBashForFiles these rows pass with or without the alternative (other parser paths refuse them), so carriedLoopNames is read directly.)
test('carriedLoopNames sees `previous` as carried after a `[[ … ]] fi if case` in $(…) and a zsh `{ cmd } fi if case` in the loop body', () => {
  const tail = ' $stage in a) :;;\ndone) :;; esac; then :; fi';
  assert.ok(carriedLoopNames('for stage in build test; do x=$(if [[ -f x ]] fi if case' + tail + '); cp result "$previous"; previous=$stage; done').has('previous'));
  assert.ok(carriedLoopNames('for stage in build test; do { echo a } fi if case' + tail + '; cp result "$previous"; previous=$stage; done').has('previous'));
});
// ... while a `]]` / `}` that is only an argument (#1655, R1-S1) or a `\<newline>` continuation before `fi` (#1656) opens no case. No balancing `esac` here: a spurious case would stay open through the loop's real end, so `previous` (assigned after the loop) would count as carried.
test('carriedLoopNames reads no case after an argument `]]` or after a continued line', () => {
  assert.ok(!carriedLoopNames('for stage in build test; do x=$(printf %s ]] if case notes); cp result "$previous"; done; previous=$stage').has('previous'));
  assert.ok(!carriedLoopNames('for stage in build test; do printf %s ]] if case notes; cp result "$previous"; done | cat; previous=$stage').has('previous'));
  assert.ok(!carriedLoopNames('for stage in build test; do rg -l \\\n fi if case notes; cp result "$previous"; done | cat; previous=$stage').has('previous'));
});
// Failure caught (#1655 R1-S1): the loop-level reader (not only `$(…)`) must read a printed `]]` as an argument too.
allow('dest=report; for stage in build test; do printf \'%s\\n\' ]] if case notes; echo "$dest"; done | cat; dest=$stage; cp result "$dest"');
// Failure caught (#1656 R1-B1/B2): once the loop reader took the continuation-aware newline as its boundary, a `\<newline>` after a `;` (bash removes it: `; done`) and the newline that ends a comment ending in `\` were no boundary, so the real `done` was missed and the harmless copy after the loop was refused.
allow('dest=report; for stage in build test; do echo "$dest"; \\\ndone; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do echo "$dest" # path ends in \\\ndone; dest=$stage; cp result "$dest"');
// ... and the miss direction (R1-F1): a real `case` after `do \<newline>` or after a comment ending in `\`, and a real `esac` after `;; \<newline>`, were no tokens, so the `done)` label ended the scan and the carried `previous` was missed.
test('carriedLoopNames reads a case after a continuation or a comment-ending newline', () => {
  const loop = (open, close) => `for stage in build test; do ${open}case $stage in\ndone) true;;${close}esac; cp result "$previous"; previous=$stage; done`;
  assert.ok(carriedLoopNames(loop('\\\n ', '\n')).has('previous'));
  assert.ok(carriedLoopNames(loop('echo hi # note \\\n ', '\n')).has('previous'));
});
// ... and the `esac` after `;; \<newline>` closes the case: the loop then ends at `done | cat`, so the name assigned AFTER it is not carried (R2-S1: with the esac skipped the case stays open, `done |` reads as a pattern label and `previous` counts as carried).
test('carriedLoopNames reads an esac after a continuation', () => {
  assert.ok(!carriedLoopNames('for stage in build test; do case $stage in\ndone) true;; \\\n esac; cp result "$previous"; done | cat; previous=$stage').has('previous'));
});
deny('previous=report; for stage in build test; do \\\n case $stage in\ndone) true;;\nesac; cp result "$previous"; previous=$stage; done');
deny('previous=report; for stage in build test; do echo hi # note \\\n case $stage in\ndone) true;;\nesac; cp result "$previous"; previous=$stage; done');
allow('previous=report; for stage in build test; do case $stage in\ndone) true;; \\\n esac; cp result "$previous"; done | cat; previous=$stage');
// (R1-B3, R2-B1, R2-F1: only a STANDALONE `]]` / `}` (blank before, blank / separator / end after) ends the body of a `[[` / `{`: the `]]` of `[[:digit:]]` and `[A-F[:digit:]]`, the `}` of `{2}`, a nested `${a:-${b}}` and a quoted "}" are part of a word, so the real `]]` still starts the chain and `then case` opens a case)
test('carriedLoopNames finds the real closing word after a bracket expression, a brace or a nested expansion in a [[ … ]] test', () => {
  for (const cond of ['$stage == *[[:digit:]]*', '$stage == *[A-F[:digit:]]*', '$stage =~ ^v[0-9]{2}$', '-n ${FOO:-${BAR}}', '-n ${map[${key}]}', '$stage == *"}"*']) {
    assert.ok(carriedLoopNames(`for stage in build test; do if [[ ${cond} ]] then case $stage in\ndone) :;; esac; fi; echo "$previous"; previous=$stage; done`).has('previous'), cond);
  }
});
// Failure caught (#1655 R3-B1/R3-F1): a regex cannot see quoting or nesting, so a "no standalone ]] / } between" rule lost the real closing word to a space default, a quoted ' } ' / ' ]] ', awk text in a substitution, a nested zsh group or a continued line; `then case` opened no case, the `done)` label ended the loop scan and the carried `previous` was missed.
test('carriedLoopNames finds the real closing word whatever text sits between the opener and it', () => {
  const loop = (cond) => `for stage in build test; do if ${cond} then case $stage in\ndone) :;; esac; fi; echo "$previous"; previous=$stage; done`;
  for (const cond of ['[[ $line == ${separator:- } ]]', '[[ $line == *" } "* ]]', '[[ $line == *" ]] "* ]]', "[[ $(awk '{ print $1 } END { print NR }' f) == x ]]", '{ [[ -f x ]] && true }', '[[ -f x \\\n]]']) {
    assert.ok(carriedLoopNames(loop(cond)).has('previous'), cond);
  }
});
// Failure caught (#1680): PROC_CLOSER pairs a `]]` with ANY earlier `[[`, so after a finished test (`[[ -n $stage ]] || continue;`) a printed `]]` "closed" it, the argument `if case` opened a case, `done |` read as
// its pattern label, the loop never closed and `dest` (assigned after the loop) counted as carried. A test holds no `;` / lone `&` of its own, so that `]]` closes nothing (also after a zsh `{`).
// (At evaluateBashForFiles these lines are refused anyway by the older "]] is an argument next to a [[" check, so carriedLoopNames is read directly, as for #1673)
test('carriedLoopNames reads no case after a printed `]]` that follows a finished test', () => {
  for (const body of ['[[ -n $stage ]] || continue;', '[[ -n $stage ]] &', '{ [[ -n $stage ]] || continue;']) {
    const line = `dest=report; for stage in build test; do ${body} printf '%s\\n' ]] if case notes;${body.startsWith('{') ? ' };' : ''} echo "$dest"; done | cat; dest=$stage; cp result "$dest"`;
    assert.ok(!carriedLoopNames(line).has('dest'), line);
  }
});
// Failure caught (#1680, while building): a body of `(?:[^;&]|&&|\([^]*\))*` reads `( ) ( ) …` in exponentially many ways, so a `;` after the `[[` with 20 groups after it stalled the hook for ~6 s.
test('carriedLoopNames judges a run of (…) groups after a test\'s `;` as fast as a short one', () => {
  const line = (n) => 'for x in a; do [[ a ; ' + '( ) '.repeat(n) + 'x ]] if case x in y) :;; esac; done';
  const timed = (n) => { const t0 = performance.now(); carriedLoopNames(line(n)); return performance.now() - t0; };
  timed(2); // (warm-up)
  const short = timed(2);
  const long = timed(40);
  assert.ok(long - short < 1500, `40 groups took ${Math.round(long)} ms vs ${Math.round(short)} ms for 2`);
});
// Failure caught (#1680 R1-B1): the bare `{` of `${stage#{}` was pushed as a brace of its own, so the group's `}` closed the `${` and blanked the real `case` after it: the second look refused a `case` in plain command position, `done)` ended the loop scan and `previous` was missed.
// Failure caught (#1680 R1-F1): `${line%% #*}` reads ` #` as a comment, the `${` stayed open to the function's last `}` and blanked every `case` between: same miss.
test('carriedLoopNames counts a case in plain command position whatever `${…}` text sits before it', () => {
  assert.ok(carriedLoopNames('for stage in build test; do { name=${stage#{}; case $name in\ndone) :;; esac; }; echo "$previous"; previous=$stage; done').has('previous'));
  assert.ok(carriedLoopNames('f() { for line in a b; do key=${line%% #*}\ncase $key in\ndone) :;; esac; echo "$prev"; prev=$line; done; }').has('prev'));
});
// Failure caught (#1680 R1-B3): after a finished test ended by a LINE BREAK (not `;`), the body of PROC_TEST_CLOSER crossed the real `]]` and the newline and paired a printed `]]` with that `[[`: `if case notes` opened a fictitious case, `done |` read as its pattern label and `dest` counted as carried.
test('carriedLoopNames reads no case after a printed `]]` that follows a test ended by a line break', () => {
  for (const end of ['||', '&&', '|']) {
    const line = `dest=report; for stage in build test; do [[ -n $stage ]] ${end} continue\nprintf '%s\\n' ]] if case notes; echo "$dest"; done | cat; dest=$stage; cp result "$dest"`;
    assert.ok(!carriedLoopNames(line).has('dest'), line);
  }
});
// Failure caught (#1680 R2-B3): a `-X` operand exception in PROC_TEST_END read the `-d` of `[[ $stage == -d ]]` as a unary operator, so the body crossed that real `]]` and the line break and paired the printed `]]` with it: `dest` counted as carried.
test('carriedLoopNames closes a test whose right operand looks like an option', () => {
  const line = `dest=report; for stage in build test; do [[ $stage == -d ]] || continue\nprintf '%s\\n' ]] if case notes; echo "$dest"; done | cat; dest=$stage; cp result "$dest"`;
  assert.ok(!carriedLoopNames(line).has('dest'), line);
});
// Failure caught (#1680 R1-B2): the `&` of zsh's `$[mask & 1]` stayed visible in the shadow, so the real `]]` was no test closer and `then case` opened no case: `done)` ended the loop scan and `previous` was missed.
test('carriedLoopNames closes a test whose zsh `$[…]` arithmetic holds a `&`', () => {
  assert.ok(carriedLoopNames('for stage in build test; do if [[ $[mask & 1] -eq 1 ]] then case $stage in\ndone) :;; esac; fi; echo "$previous"; previous=$stage; done').has('previous'));
});
// Failure caught (#1680 R1-F2): a `[[` that follows a closing word and a keyword (`} then if [[`) was no test opener, so its real `]]` closed nothing and `then case` opened no case: `previous` was missed.
test('carriedLoopNames closes a test that opens after a closing word and a keyword', () => {
  for (const head of ['if { true; } then if', '{ :; fi then if']) {
    assert.ok(carriedLoopNames(`for stage in build test; do ${head} [[ -f x ]] then case $stage in\ndone) :;; esac; fi; fi; echo "$previous"; previous=$stage; done`).has('previous'), head);
  }
});
// Failure caught (#1680 R2-B1): the `[[` chain of PROC_TEST_CLOSER could start only after a separator, so after a zsh brace group without `;` (`if { true } then if [[ -f x ]] then case`) the `}` was no start: the real `]]` closed nothing,
// `then case` opened no case, `done)` ended the loop scan and `previous` was missed (the merge base read it).
test('carriedLoopNames closes a test that opens after a zsh brace group closed without a `;`', () => {
  for (const head of ['if { true } then if [[ -f x ]]', 'if [[ -f a ]] && { true } then if [[ -f b ]]']) {
    assert.ok(carriedLoopNames(`for stage in build test; do ${head} then case $stage in\ndone) :;; esac; fi; fi; echo "$previous"; previous=$stage; done`).has('previous'), head);
  }
});
// Failure caught (#1680 R2-F1): a `${line%% #*}` (its ` #` read as a comment) or a `${stage#{}` before an `if [[ … ]] then case` left the `${` open to a later `}`, which blanked the real `case`: the second look refused it, `done)` ended the loop scan and `previous` was missed.
test('carriedLoopNames counts a case after `]] then` whatever `${…}` text sits before it', () => {
  assert.ok(carriedLoopNames('f() { for line in a b; do key=${line%% #*}\nif [[ -n $key ]] then case $key in\ndone) :;; esac; fi; echo "$prev"; prev=$line; done; }').has('prev'));
  assert.ok(carriedLoopNames('for stage in build test; do { name=${stage#{}; if [[ -n $name ]] then case $name in\ndone) :;; esac; fi; }; echo "$previous"; previous=$stage; done').has('previous'));
});
// Failure caught (#1680 R3-B1, R3-F1, R2-F1): testShadow paired a `${` wrongly once its `}` was hidden (the ` #` of `${line%% #*}` reads as a comment) or mis-nested (the bare `{` of `${stage#{}`): a later `}` closed the span too wide and
// blanked the brace group's own `; }` (the real closer), or the span never closed and a later `${…;…}` stayed visible: the second look refused a real `case`, `done)` ended the loop scan and `prev` / `previous` was missed (the merge base read it).
test('carriedLoopNames counts a case that follows a `${…}` whose closing brace the shadow could not pair', () => {
  const tail = (v) => `\ndone) :;; esac; fi; echo "$${v}"; ${v}=$stage; done`;
  const rows = [
    ['for line in a b; do if { key=${line%% #*}\n[[ -n $key ]]; } then case $key in\ndone) :;; esac; fi; echo "$prev"; prev=$line; done', 'prev'],
    ['for stage in build test; do name=${stage#{}; if [[ ${name//;/,} == x ]] then case $stage in' + tail('previous'), 'previous'],
    ['for stage in a b; do key=${stage%% #*}\nif [[ ${key//;/,} == x ]] then case $stage in' + tail('previous'), 'previous'],
    ['for stage in a b; do q=${stage%% #*}\nif [[ ${q%%&*} == x ]] then case $stage in' + tail('previous'), 'previous'],
    ['for stage in build test; do if { name=${stage#{}; true; } then case $name in' + tail('previous'), 'previous'],
  ];
  for (const [line, name] of rows) assert.ok(carriedLoopNames(line).has(name), line);
});
// ... while a clean `${…}` before the test (a `;` inside it, a nested one, a `$[…]`) leaves the second look in force: a printed `]]` after a finished test still opens no case.
// Failure caught (#1698): a plain quoted `}` pattern (`${stage%'}'}`, its real `}` pairs right after) marked the shadow untrustworthy, so the printed `]]` opened a case and a harmless copy after the loop was refused.
test('carriedLoopNames still reads no case after a printed `]]` when only clean `${…}` text precedes it', () => {
  for (const pre of ['k=${stage//;/,};', 'k=${a:-${b}};', 'k=$[1 & 1];', "k=${stage%'}'};", 'k=${stage%"}"};']) {
    const line = `dest=report; for stage in build test; do ${pre} [[ -n $stage ]] || continue\nprintf '%s\\n' ]] if case notes; echo "$dest"; done | cat; dest=$stage; cp result "$dest"`;
    assert.ok(!carriedLoopNames(line).has('dest'), line);
  }
});
// ... while a real test whose `;` / `&` the shell never sees as a separator (quoted, in `$(…)` / `<(…)` / `${…}`, escaped, in a regex group, in a comment, after a `&&` line break) still closes, so `then case` opens a case
// and the carried `previous` is seen.
test('carriedLoopNames still reads the real closing word of a test that holds a quoted, nested or escaped `;` / `&`', () => {
  const loop = (cond) => `for stage in build test; do if ${cond} then case $stage in\ndone) :;; esac; fi; echo "$previous"; previous=$stage; done`;
  for (const cond of ['[[ $line == *";"* ]]', "[[ $line == *';'* ]]", '[[ $line == *"&"* ]]', '[[ $(a; b) == x ]]', '[[ `a; b` == x ]]', '[[ -f <(a; b) ]]', '[[ ${line//;/,} == x ]]',
    '[[ ${line:-${a//;/,}} == x ]]', '[[ $line == a\\;b ]]', '[[ $line =~ (b;c) ]]', '[[ -n x && \\\n -n y ]]', '[[ -n x &&\n -n y ]]', '[[ -n x # note; \n ]]']) {
    assert.ok(carriedLoopNames(loop(cond)).has('previous'), cond);
  }
  assert.ok(carriedLoopNames('for stage in build test; do echo hi # note; \nif [[ -f x ]] then case $stage in\ndone) :;; esac; fi; echo "$previous"; previous=$stage; done').has('previous'));
  assert.ok(carriedLoopNames('for stage in build test; do [[ -n $stage ]] || continue; if [[ -f x ]] then case $stage in\ndone) :;; esac; fi; echo "$previous"; previous=$stage; done').has('previous'));
});
// ... and a closing-word chain right after the newline that ends a comment (a `\` there is no continuation) is command position too, inside `$(…)`.
deny('previous=report; for stage in build test; do x=$(if true; then :; # note \\\n fi if case $stage in a) :;;\ndone) :;; esac; then :; fi); cp result "$previous"; previous=$stage; done');
// Failure caught (#1558): after a comment that ends in `\`, only a bare `case` on the next line opened a case, so in `if case` / `then case` the pattern's `)` closed the `<(` early, the apostrophe in the
// next comment opened a quote, the loop's `done` was missed and the harmless copy after the loop was refused. A keyword chain after that comment's newline is command position, as after a `;`.
allow('dest=report; for stage in build test; do echo "$dest"; cat <(# note \\\n if case $stage in item)# don\'t expand this\n echo ok;; esac; then :; fi); done; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do echo "$dest"; cat <(# note \\\n while case $stage in item)# don\'t expand this\n false;; esac; do :; done); done; dest=$stage; cp result "$dest"');
// ... while a name really carried across passes after that shape is still seen, and a keyword that is only an argument after the comment still opens no case.
deny('for stage in build test; do cat <(# note \\\n if case $stage in item)# x\n echo ok;; esac; then :; fi); bash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
deny('for stage in build test; do cat <(# note \\\n rg if case $stage); bash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
// Failure caught (#1586): the words of an array literal are elements, not commands: `arr=(case one)` / `keywords=( # note \<nl> if case while)` opened a case, so the `$(` stayed open past its `)`, the loop's `done` was missed
// and the harmless copy after the loop was refused. A `case` in command position (after the array closes) still opens one.
allow('dest=report; for stage in build test; do echo "$dest"; v=$(keywords=( # note \\\n if case while); echo ok); done; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do echo "$dest"; v=$(arr=(case one); echo ok); done; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do echo "$dest"; v=$(arr+=(case one); echo ok); done; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do echo "$dest"; cat <(arr=(case one); echo ok); done; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do echo "$dest"; v=$(cat <(arr=(case one); echo ok)); done; dest=$stage; cp result "$dest"'); // (R1-F1: a `<(` inside a `$(`: its open case would swallow the `)` that closes the `$(`)
// (R1-B4: the loop's own `done |` was read as a case pattern label while an array word `case` held a case open, so the later `dest=$stage` read as carried; a real case still holds its labels)
allow('dest=report; for stage in build test; do echo "$dest"; cat <(arr=(case one); echo ok); done | cat; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do echo "$dest"; arr=(case one); echo ok; done | cat; dest=$stage; cp result "$dest"');
deny('for stage in build test; do case $stage in build) :;; esac; bash "run-$previous-$stage.sh"; previous=$stage; done | cat', RUN);
allow('dest=report; for stage in build test; do x=$(arr=(a b); case $stage in build) :;; esac; echo ok); echo "$dest"; done; dest=$stage; cp result "$dest"');
deny('for stage in build test; do v=$(arr=(case one); echo ok); bash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
// Failure caught (#1446):quoteLevels had no here-document handling, so a literal `<(` (or an apostrophe, a quote) in a heredoc BODY opened a frame that never closed, the loop's real `done` after the heredoc was read at the wrong level,
// `dest=$stage` counted as carried and the harmless `cp result "$dest"` was refused (the base before #1440 allowed it).
allow('dest=report; for stage in build test; do echo "$dest"; cat <<\'TEXT\'\nThe syntax starts with <(\nTEXT\ndone; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do echo "$dest"; cat <<-\'TEXT\'\n\tit\'s a "quote" and <(\n\tTEXT\ndone; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do echo "$dest"; cat <<A; cat <<"B"\nit\'s <(\nA\nsay "hi $(\nB\ndone; dest=$stage; cp result "$dest"');
// ... while a name really carried across passes in a loop with a heredoc is still refused (the heredoc hides only its own body), and so is a protected script run by the second pass.
deny('dest=report; for stage in build test; do cat <<\'TEXT\'\nThe syntax starts with <(\nTEXT\ncp result "$dest"; dest=$stage; done');
deny('for stage in build test; do cat <<\'TEXT\'\nit\'s <(\nTEXT\nbash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
// a `done` in an UNTERMINATED heredoc body is no loop end (bash reads the body to the end of the text), so the carried name is still seen
deny('dest=report; for stage in build test; do cat <<TEXT\ncp result "$dest"; dest=$stage\ndone');
// Failure caught (#1446 review R1-B1/R1-F1): a heredoc body was one flat level, so a loop that starts inside a body (an unquoted body runs its `$(…)`) lost its quoting: a `done` in a quoted string there closed it early, `previous` was not carried and the protected script ran unjudged on the second pass.
deny('cat <<EOF\n$(for stage in build test; do echo "phase complete; done with checks"; bash "run-$previous-$stage.sh"; previous=$stage; done)\nEOF', RUN);
// ... and a quoted `for example in` in such a body counted as a nested loop, so the loop's real `done` no longer ended the scan (the harmless copy after it was refused).
allow('dest=report; cat <<EOF\n$(for s in a b; do echo "for example in x"; echo "$dest"; done; dest=$s; cp result "$dest")\nEOF');
// Failure caught (#1446 review R1-S1): a line `done` INSIDE a heredoc body is text, not the loop's end (it closed the loop on the base), so the carried `previous` after the heredoc is still seen.
deny('for stage in build test; do cat <<\'TEXT\'\ndone\nTEXT\nbash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
// Failure caught (#1487 R2-B1): a `#` in an unquoted heredoc body was read as a shell comment, so the loop and the quoted "for example in" after it on that line got one level (the quoted text counted as a nested loop), the real `done` was missed and the harmless copy after the heredoc was refused.
allow('dest=report; cat <<EOF\n# $(for s in a b; do echo "for example in x"; echo "$dest"; done)\nEOF\ndest=out-$s; cp result "$dest"');
// ... and a `#` before a `$(` in an unquoted body is no comment: the loop in it still runs, so the protected script run by its second pass is judged.
deny('cat <<EOF\n# note $(for stage in build test; do bash "run-$previous-$stage.sh"; previous=$stage; done)\nEOF', RUN);
// Failure caught (#1487 R2-B2): the apostrophe in one heredoc body (text there) opened a quote frame that stayed open through the next body, so the second body's loop and its quoted "for example in" shared a level, the loop's end was missed and the harmless copy was refused.
allow('dest=report; cat <<\'A\'; cat <<B\nit\'s ready\nA\n$(for s in a b; do echo "for example in x"; echo "$dest"; done)\nB\ndest=out-$s; cp result "$dest"');
allow('dest=report; cat <<A; cat <<B\nit\'s ready\nA\n$(for s in a b; do echo "for example in x"; echo "$dest"; done)\nB\ndest=out-$s; cp result "$dest"');
// ... and the missed carried name (#1494): an apostrophe in an unquoted body, then a loop in its `$(` whose quoted text holds a "; done": the loop's real `done` must still close it, so `previous` is seen as carried and the script is judged.
deny('cat <<EOF\nit\'s ready\n$(for stage in build test; do echo "x; done y"; bash "run-$previous-$stage.sh"; previous=$stage; done)\nEOF', RUN);
// `<<` is a shift inside `$(( ))` / `(( ))`, and `<<<` a here-string: neither opens a heredoc that would hide the real loop
deny('dest=report; x=$((1<<2))\nfor stage in build test; do cp result "$dest"; dest=$stage; done');
deny('dest=report; (( x = 1<<2 ))\nfor stage in build test; do cp result "$dest"; dest=$stage; done');
deny('dest=report; cat <<<word\nfor stage in build test; do cp result "$dest"; dest=$stage; done');
allow('dest=report; echo $((1<<2))\nfor stage in build test; do echo "$dest"\n2\ndone; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do cat <<<"x"; echo "$dest"; done; dest=$stage; cp result "$dest"');
// Failure caught (#1446 review R1-F2): the rows that ruled out a shift / here-string read as a heredoc passed either way. Inside the loop body, followed by a newline before `done`, a wrongly queued heredoc would hide the real `done`:
allow('dest=report; for stage in build test; do (( x = 1<<2 ))\necho "$dest"; done; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do echo $((1<<2\n+1)); echo "$dest"; done; dest=$stage; cp result "$dest"');
allow('dest=report; for stage in build test; do cat <<<"x"\necho "$dest"; done; dest=$stage; cp result "$dest"');
// Failure caught (#1447): the `$(` frame was closed by a case pattern's `)` (the #1440 R1-F1 shape, here for `$(…)`), so the inner loop lost its level, its `done` closed the OUTER loop, the carried name was missed and the protected script was allowed.
deny('for stage in build test; do v=$(for x in a b; do case $x in a) echo hit;; esac; done); bash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
// ... while a balanced `$(…)` with a case inside it leaves the loop's own `done` where it was (the harmless copy after the loop stays allowed).
allow('dest=report; for stage in build test; do v=$(case $stage in build) echo b;; esac); echo "$dest"; done; dest=$stage; cp result "$dest"');
// Failure caught (#1487 R3-B1): a loop printed in a quoted-delimiter heredoc body counted as a loop, its quoted "for example in" as a nested one, so the printed `done` closed only that one and the harmless `dest=out-$s; cp result "$dest"` after the delimiter was read as loop-carried and refused.
allow('dest=report; cat <<\'EOF\'\nfor s in a b; do echo "for example in x"; echo "$dest"; done\nEOF\ndest=out-$s; cp result "$dest"');
// Failure caught (#1487 R3-F1): the same printed loop in an UNQUOTED-delimiter body (quotes there are text, one level) was refused the same way.
allow('dest=report; cat <<EOF\nfor s in a b; do echo "for example in x"; echo "$dest"; done\nEOF\ndest=out-$s; cp result "$dest"');
// Failure caught (#1487 pre-R4): a `<<` that is a shift (`$[1<<2]`, `${a[1<<2]}`, `a[1<<2]=x`, `let x=1<<2`) was read as a here-document with no delimiter line, its body ran to the end of the text and marked the REAL loop after it as printed text, so the loop was dropped,
// `previous` was not carried and the second pass's script `run-build-test.sh` (which writes a protected file) was run unjudged. A misread `<<` must never drop a real loop.
deny('x=$[1<<2]\nfor stage in build test; do bash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
deny('x=${a[1<<2]}\nfor stage in build test; do bash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
deny('a[1<<2]=x\nfor stage in build test; do bash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
deny('let x=1<<2\nfor stage in build test; do bash "run-$previous-$stage.sh"; previous=$stage; done', RUN);
// Failure caught (#1490): a shift in a `${a[…]}` subscript inside a loop, followed by a newline before `done`, was read as a here-document whose body hid the real `done`, so the harmless copy after the loop was refused.
allow('dest=report; for stage in build test; do echo "$dest"; echo ${array[1<<2]}\ndone; dest=$stage; cp result "$dest"');
// Failure caught (#1701): a closing word's lookbehind searched back for a `[[` / `{` with `[^]*`, so each `]]` with no opener before it rescanned the whole text: 4x the text took 16x the time, and a long line could outlast the hook's timeout, which ALLOWS it.
test('carriedLoopNames reads 384k characters of closing words with no opener in linear time', () => {
  const line = (n) => 'for x in a; do ' + ']] if case '.repeat(n);
  const timed = (n) => { const t0 = performance.now(); carriedLoopNames(line(n)); return performance.now() - t0; };
  timed(20); // (warm-up)
  const short = timed(20);
  const long = timed(35_000);
  assert.ok(long - short < 1500, `384k took ${Math.round(long)} ms vs ${Math.round(short)} ms for 220 characters`);
});
// Failure caught (#1701): the loop reader never read the evaluation's deadline, so a slow scan ran on past it. The clock here passes the deadline only when read from inside carriedLoopNames: the line must end in the fail-closed denial.
test('a deadline that passes inside the loop reader denies the line', () => {
  const clock = () => (new Error().stack.includes('carriedLoopNames') ? 61_000 : 1_000);
  const r = evaluateBashForFiles('for x in a b; do echo "$x"; done', { home: '/home/u', env: {}, platform: 'linux', realpath: (p) => p, existsSync: () => false, cwd: PROJ, now: clock, cpu: clock, wall0: 0 });
  assert.equal(r.decision, 'deny', r.reason);
  assert.match(r.reason, /took too long/);
});
