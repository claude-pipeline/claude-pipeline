// Why: agents and the owner share one GitHub identity, so this evaluator is the local barrier against an agent
// approving or merging its own work. It decides, for one Bash/PowerShell command line, whether any hidden simple
// command (see shell-parse.mjs) pushes to main/master, force-pushes, admin-merges, edits protection/rulesets/repo
// settings, adds an owner-only approval label, removes a guard label, or closes a pause/rollback issue.
// Pure on purpose (branch, push-destination and label lookups are injected) so tests and `pipeline job start` share it.
// Policy: anything we cannot verify is denied (unknown branch, lookup failure, truncated parse, run-time labels).
// It also tracks what earlier commands on the SAME line change (checkout/switch/branch -m, upstream and push config,
// variables, aliases) so `git checkout main && git push` is judged against main, and it covers the same-intent routes
// (gh api label/issue/merge/contents/status/check endpoints, also under the numeric `repositories/{id}/...` alias and
// with repeated slashes or dot segments, `--label` on create, a graphql mutation allowlist, `--input` bodies)
// because "use the API instead" is the first thing a blocked agent tries.
// Residual (documented): label approval is protected against accidental and casual misuse, not an agent that writes
// its own API client or script; aliases defined in git/gh config files, push.default=matching, remote.*.push set in
// config files, and checkouts that happen inside scripts are not seen.
import { existsSync, readFileSync, statSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SHELLS, pathRunRecord, lineBindsPath, lineSetDirs, UNDECIDABLE_HEREDOC, CARRIAGE_RETURN, crlfDirectRunText, plainExit, plainLeave, exitFollows, shapeAt, sourcePathSearch, commandName, simpleCommands, psLineEnds, splitArgs, scriptFileOf, scriptFeedsOf, sqlShellEscapes, startupFilesOf, pathValuesOf, isEqualsWord, shebangShell, declAttrs, applyTransform, splicesOptions, spliceText, implicitBindsOf, ZSH_NAME_BINDERS, SHELL_SET_NAMES, REFUSED_WRAPPER_OUTS, withoutLiteralText, INDIRECT_EXPANSION, indirectExpansionOnLine, arithAssignedNames, envUnset, refusalAdvice } from './shell-parse.mjs';
export { withoutLiteralText, INDIRECT_EXPANSION, SETS_BY_NAME };
export { VAR_BUILTINS, DIR_CHANGERS }; // (the names the command loop takes before any script-file reading: the #904 tests walk them)
import { PM_RUN_ALIASES, PM_WRAPPERS, pmScriptOf, pmCannotRunScript, pmCall, pmMoverName, runnerShellSetting, isRunnerCommand, runnerSettingReason, packageScripts, localBin, nameAtRunTimeIn, markPackageState, pkgOwnWrite, pkgMarkersFor, pmStartDirs, binIsProgram, binSite, binInterpreter, MAX_BIN_INTERPRETERS, lineNames, defaultLexists } from './package-scripts.mjs';
import { catchAllReason, guardedCommandText, dataLessArgs } from './guarded-text.mjs';
import { REVIEW_MARKER_TEXT } from '../../lib/review-marker.mjs';
import { ruleAt } from './command-fields.mjs';
import { flattenProgram, newWriteFrame, writesUnderGit, exportRecords, writtenTo, writtenCandidates, joinedReadings, writtenNamesIn, writeSignature, unmodelledBefore, flowStart, mayNotRun, visible } from './line-writes.mjs';
import { ZSH_MODIFIED, zshModifiedNames, scriptCandidates, spliceLines, execLinesOf, assigningDefaults, defaultReadDir, defaultReadHead, isShellHead, newEvalBudget, checkDeadline, budgetExpired, wallLeftMs, countScript, countReading, substitute, rememberExpansions, GuardLimit } from './script-candidates.mjs';

// (what proves the shell left on a `|| exit`: shell-parse's plainExit, which also refuses a wrapped / spawned exit)
const PROTECTED_BRANCHES = ['main', 'master'];
const APPROVAL_LABELS = ['human-approved', 'test-change-approved'];
const GUARD_LABELS = ['needs-human', 'pipeline-blocked', 'awaiting-review', 'pipeline-pause', 'pipeline-rollback'];
const HOLD_LABELS = ['pipeline-pause', 'pipeline-rollback'];
const ALL_LABELS = [...APPROVAL_LABELS, ...GUARD_LABELS];
const MAX_NESTING = 5;
const MAX_INPUT_BYTES = 1_000_000;
const MAX_LINE_CHARS = 200_000; // a longer command line is not parsed (the hook has a 15 s budget)
const OWNER_ONLY = 'This is reserved for the repository owner.';
// Phase 3b (Fable attacker pass): the pipeline's run record, triage state and review-complete comment are comments of the agent's own login,
// and `P merge` reads a missing run record as an ordinary run (a resumed one then needs no owner "merge"). Editing or deleting an existing
// comment by hand (REST PATCH/PUT/DELETE on a comment, `gh pr|issue comment --edit-last / --delete-last`, GraphQL updateIssueComment /
// deleteIssueComment) is refused; the pipeline commands update their own comments from their own process. Post a new comment instead.
const COMMENT_EDIT_DENIED = 'editing or deleting an existing PR / issue comment is blocked: the pipeline keeps its run record, triage state and review in comments of this login, and a blanked or deleted one would read as "no record". Post a new comment instead (the pipeline commands update their own).';

// The only graphql mutations an agent may run (comments, PR lifecycle, review threads). Everything else is denied.
// (enablePullRequestAutoMerge is not one: on a merge-queue branch it IS an enqueue, see QUEUE_MUTATIONS; disabling auto-merge only takes a PR out.)
// (Phase 3b: updateIssueComment is no longer one: an edit of an existing comment can blank the pipeline's run record, see COMMENT_EDIT_DENIED)
const GRAPHQL_ALLOWED_MUTATIONS = new Set([
  'addComment', 'createPullRequest', 'disablePullRequestAutoMerge',
  'markPullRequestReadyForReview', 'convertPullRequestToDraft', 'addPullRequestReview', 'resolveReviewThread', 'minimizeComment',
]);
// Merge queue (Fable F4, owner Q2): a session may not queue, unqueue or turn on auto-merge by hand. Only `P merge` does, and it
// runs gh itself, out of the hook's sight, so its low-risk auto path is not touched.
// Why (#58 round 3, still true): these name the PR by a node id, which says nothing about its repository (owner_approval: chat?),
// its head, or whether the owner said "merge" for it, and the id can name a PR in another repo whatever directory this runs in.
const QUEUE_MUTATIONS = new Set(['enqueuePullRequest', 'dequeuePullRequest', 'enablePullRequestAutoMerge']);
const PUSH_LONG_VALUE = ['repo', 'receive-pack', 'exec', 'push-option', 'recurse-submodules'];
const GIT_GLOBAL_VALUE = ['--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--attr-source'];
const API_LONG_VALUE = ['method', 'field', 'raw-field', 'header', 'input', 'jq', 'template', 'preview', 'hostname', 'cache'];
const VAR_BUILTINS = ['export', 'declare', 'typeset', 'local', 'readonly'];
const DYNAMIC = /[$`]/;
const RUN_TIME_SUBCOMMAND = 'the git / gh subcommand is only known at run time ($VAR expansion, ${...}, $(...) or backticks), so what it does cannot be verified. Write the subcommand out literally.';
// The only run-time destinations a push may use: "whatever branch I am on" (the branch itself is then checked).
const CURRENT_BRANCH_IDIOM = /^(?:\$\(|`)\s*git\s+(?:branch\s+--show-current|rev-parse\s+--abbrev-ref\s+HEAD|symbolic-ref\s+--short\s+HEAD)\s*(?:\)|`)$/;
// Config the environment can inject into git (GIT_CONFIG_COUNT/KEY_n/VALUE_n, GIT_CONFIG_PARAMETERS, GIT_CONFIG_GLOBAL/SYSTEM).
const GIT_ENV_CONFIG = /^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS|GLOBAL|SYSTEM)$/i;
// Config that can redirect a bare `git push` somewhere the branch name does not suggest.
// A key or push.default value built at run time (`-c $K=HEAD:main`, `-c push.default=${V:-up}stream`) can be any of them.
const RISKY_CONFIG = (key, value) => DYNAMIC.test(key) || /^remote\..*\.push$/.test(key) || /^branch\./.test(key)
  || (key === 'push.default' && (DYNAMIC.test(value) || /^(upstream|tracking|matching)$/i.test(value)));

// cp #661: core.hooksPath points git away from the repository's own hooks (.githooks/pre-push is a safety gate), and --no-verify skips them, so neither may be set on a push or written by `git config`.
const HOOKS_KEY = (key) => String(key).toLowerCase() === 'core.hookspath';
const hooksPushReason = (via) => `this push switches off the repository's git hooks (core.hooksPath set by ${via}); the repo's own pre-push hook is a safety gate. Push without the override: git push -u origin agent/<slug>.`;
const NO_VERIFY_REASON = '`git push --no-verify` skips the repository\'s pre-push hook, which is a safety gate. Push without it: git push -u origin agent/<slug>.';
const HOOKS_CONFIG_REASON = '`git config` may not set or unset core.hooksPath: it points git away from the repository\'s own hooks, and the pre-push hook is a safety gate. The owner changes it from a terminal.';

// Index of the first `sep` that is NOT inside a `${…}`, `$(…)`, `$((…))` or backtick expansion; -1 when there is none or the
// word cannot be split reliably (an unbalanced expansion, or a quote / backslash inside one, which can hide a bracket or the
// separator). -1 makes the caller treat the whole word as ONE run-time value, which is then denied: `${B:-x}` is a single
// unresolvable word, never the refspec `${B` : `-x}`.
function splitIndex(word, sep) {
  const stack = [];
  for (let i = 0; i < word.length; i++) {
    const c = word[i];
    const top = stack[stack.length - 1];
    if (c === '\\') { if (stack.length) return -1; i++; continue; }
    if (stack.length && (c === "'" || c === '"')) return -1;
    if (c === '`') { if (top === '`') stack.pop(); else stack.push('`'); continue; }
    if (c === '$' && (word[i + 1] === '{' || word[i + 1] === '(')) { stack.push(word[i + 1] === '{' ? '}' : ')'); i++; continue; }
    if (c === '(' && top === ')') { stack.push(')'); continue; }
    if (stack.length && c === top) { stack.pop(); continue; }
    if (!stack.length && c === sep) return i;
  }
  return -1;
}

const deny = (reason) => ({ decision: 'deny', reason, rule: ruleAt(deny) });
const allowed = () => ({ decision: 'allow', reason: '' });
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// lowercase basename without .exe/.cmd/.bat/.com; handles /usr/bin/git and C:\Git\bin\GIT.EXE alike
const baseName = (w) => commandName(w);
// A command the parser could only partly resolve (`$g push`, `bash -c "$X"`, `curl … | sh`) is judged by what it mentions.
const GUARDED_WORDS = /push|merge|human-approved|test-change-approved|needs-human|pipeline-pause|pipeline-rollback|pipeline-blocked|awaiting-review|protection|ruleset|issue\s+close|claude-pipeline:(?:review-complete|triage|state:|summary|needs-human|blocked|awaiting-review|record:|status:|event|followup)/i;
const isProtectedBranch = (b) => PROTECTED_BRANCHES.includes(String(b).toLowerCase());
const isPrefixOf = (name, full, min = 1) => name.length >= min && full.startsWith(name);
// Label names are case-insensitive on GitHub; a name only counts when it is not part of a longer one.
const labelRe = (name) => new RegExp(`(?<![A-Za-z0-9_-])${escapeRe(name)}(?![A-Za-z0-9_-])`, 'i');
const mentionsAny = (text, names) => names.some((n) => labelRe(n).test(text));
// As gh reads the value (CSV): quotes come off; a line break splits like a comma, since gh takes only the first record and would hide a name from a whole-value match.
const splitLabels = (v) => String(v ?? '').replace(/"/g, '').split(/[,\r\n]/).map((s) => s.trim().toLowerCase()).filter(Boolean);
const safeDecode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
const stripHeads = (b) => String(b).replace(/^refs\/heads\//, '').replace(/^heads\//, '');

function defaultReadText(file) {
  try {
    const st = statSync(file);
    if (!st.isFile() || st.size > MAX_INPUT_BYTES) return null;
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

// Minimal getopt: long flags (--x, --x=v, optionally abbreviated), short clusters (-fu, -oVALUE, -X=VALUE) and
// positionals. `longValue` / `shortValue` list the flags that consume a value. Treating an unknown value-taking
// flag as boolean is harmless (its value just becomes a positional); the reverse would swallow real flags, so
// only list flags that really take a value.
function parseOpts(args, { longValue = [], shortValue = '', abbrev = false } = {}) {
  const flags = [];
  const positionals = [];
  const takesValue = (name) => longValue.some((v) => (abbrev ? name.length >= 2 && v.startsWith(name) : v === name));
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (t === '--') { positionals.push(...args.slice(i + 1)); break; }
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      if (eq > 0) flags.push({ name: t.slice(2, eq), short: false, value: t.slice(eq + 1) });
      else flags.push({ name: t.slice(2), short: false, value: takesValue(t.slice(2)) ? (args[++i] ?? '') : null });
    } else if (t.length > 1 && t[0] === '-') {
      for (let k = 1; k < t.length; k++) {
        const ch = t[k];
        if (!shortValue.includes(ch)) { flags.push({ name: ch, short: true, value: null }); continue; }
        let value = t.slice(k + 1);
        if (value.startsWith('=')) value = value.slice(1);
        else if (value === '') value = args[++i] ?? '';
        flags.push({ name: ch, short: true, value });
        break;
      }
    } else positionals.push(t);
  }
  return { flags, positionals };
}

// Every flag `gh pr merge` has (short: -A -b -F -d -m -r -s -t -R -h)
const GH_MERGE_LONG = ['admin', 'author-email', 'auto', 'body', 'body-file', 'delete-branch', 'disable-auto', 'help', 'match-head-commit', 'merge', 'rebase', 'repo', 'squash', 'subject'];
const GH_MERGE_SHORT = 'AbFdmrstRh';
// A boolean long flag's effective setting (the last one wins, as in gh): 'on', 'off' (also when absent) or 'bad' (a value gh would reject).
function boolFlag(flags, name) {
  const last = flags.filter((f) => !f.short && f.name === name).at(-1);
  if (!last) return 'off';
  if (last.value === null) return 'on';
  const v = last.value.toLowerCase();
  return v === '1' || v === 't' || v === 'true' ? 'on' : v === '0' || v === 'f' || v === 'false' ? 'off' : 'bad';
}

const flagValues = (flags, longNames, shortNames = '') => flags
  .filter((f) => (f.short ? shortNames.includes(f.name) : longNames.includes(f.name)) && f.value !== null)
  .map((f) => f.value);

// ---- directories, variables, branch state ---------------------------------------------------------------------

// $NAME / ${NAME} that an earlier command on the same line assigned; anything else is left as written.
// A value is substituted as written (never expanded again), but a long value used in many words still multiplies, so the
// text produced is capped per result and per evaluation (substitute throws GuardLimit, which evaluateGitCommand denies).
// (an unbraced name that zsh would read a modifier or a subscript after is left as written: ZSH_MODIFIED, #74; `${B}:r` is no modifier). Defence in depth: collectAssignments already makes a name the line assigns and reads so unsure, so the guard also holds without this lookahead for those; it keeps
// the text of one reaching expandVars by another way (a value from a sourced file, a script judged alone) from being read as the value.
const EXPAND_RE = new RegExp(`\\$(?:\\{([A-Za-z_][A-Za-z0-9_]*)\\}|([A-Za-z_][A-Za-z0-9_]*)(?![A-Za-z0-9_])${ZSH_MODIFIED})`, 'g');
function expandVars(text, ctx) {
  return substitute(ctx.budget, String(text), EXPAND_RE, (m, a, b) => ctx.vars[a ?? b] ?? m);
}

// Everything a script judged here can depend on: the directory, the nesting level and the line's variable / branch / config / alias state.
// (and the writes of the line that count for the command: a script the line wrote is judged on what was written)
const stateFingerprint = (ctx, dir, level) => JSON.stringify([dir, level, ctx.vars, [...ctx.unsureVars], [...ctx.tainted], [...ctx.branches], ctx.branchesUnknown === true, ctx.cfgDirty, ctx.envCfgDirty, ctx.ghRepoDirty === true, ctx.gitAliases, ctx.ghAliases, [...ctx.aliasUnsure], writeSignature(ctx.writeFrames)]);

// What the policy's own tracking knows about variable `n` for a use the command's prefix does not override: its value, and
// `$n` when it is unsure or tainted (the callers read that as "run-time value").
const knownValues = (ctx, n) => [ctx.vars[n], unsureVar(ctx, n) ? `$${n}` : undefined];

// A variable assigned more than once in what is judged (`B=main; false && B=agent/x`) is unknown from then on: which
// assignment ran depends on control flow the parser does not model, so its value is left as `$B` (dynamic).
// Only an assignment on the line itself (level 0) makes a tainted variable known again; one inside a judged script is ignored for it.
// #81: the readings of one text (the line, or a script the guard opened) belong to that text's level: a script judged under a reading of the line, or
// a script it runs, has none of the line's pins and may take readings of its own (judgeReadings puts the outer ones back when it is done).
const pinsAt = (ctx, level) => (ctx.pins && ctx.pinsLevel === level ? ctx.pins : undefined);
function setVar(ctx, k, v, level) {
  // (a reading of the line pins how its one assignment of k went: it ran, or it did not; see judgeReadings)
  const pins = pinsAt(ctx, level);
  if (pins?.has(k)) { if (pins.get(k) === 'set') ctx.vars[k] = v; return; }
  if (level === 0) ctx.tainted.delete(k);
  else if (ctx.tainted.has(k)) return;
  if (sameValue(ctx, k, v)) return;
  if (k in ctx.vars || ctx.unsureVars.has(k)) { delete ctx.vars[k]; ctx.unsureVars.add(k); } else ctx.vars[k] = v;
}
// Why: a name set again to the literal value it already holds (a startup file the nested shell reads again) is still certain; it is not "assigned more than once".
const sameValue = (ctx, k, v) => !DYNAMIC.test(v) && !ctx.unsureVars.has(k) && !ctx.tainted.has(k) && Object.hasOwn(ctx.vars, k) && ctx.vars[k] === v;
const recordVars = (env, ctx, level) => { for (const k of Object.keys(env)) setVar(ctx, k, env[k], level); };
// Why (#56, a live bypass on main): `S=run; F=$S.sh; bash $F` ran run.sh while the guard read `bash $S.sh`, a script only known at run time, allowed on a line
// that names no guarded operation. The shell works a value out when it assigns it, so a bare assignment's value is expanded here with what is known at that
// point, left to right (`A=1 B=$A`). Only when the assignment's own text shows that every `$` in it expands: the parser removes quotes, so `F='$S'` and
// `F=$S` give the same value; a single quote or a backslash in the text keeps the value as written (unknown at run time, as before).
function recordAssigned(c, ctx, level) {
  const raw = typeof c.raw === 'string' ? c.raw : '';
  const exact = raw !== '' && !/['\\]/.test(raw);
  for (const k of Object.keys(c.env)) setVar(ctx, k, exact && c.env[k].includes('$') ? expandVars(c.env[k], ctx) : c.env[k], level);
}

// A variable whose value is unknown: assigned more than once (or where it may not run), or tainted (a script that may
// or may not be the one sourced earlier on the line may have set it).
const unsureVar = (ctx, k) => ctx.unsureVars.has(k) || ctx.tainted.has(k);

// Every variable name assigned on the line so far, including the ones that became unknown by being assigned twice or
// tainted. Anything that inspects WHICH variables are set (not their values) must use this, never Object.keys(ctx.vars) alone.
const assignedNames = (ctx) => [...Object.keys(ctx.vars), ...ctx.unsureVars, ...ctx.tainted];

// A variable that selects the repository (GIT_DIR, GH_REPO). Only this command's own prefix (`NAME=v git …`,
// `env NAME=v git …`) is certain to reach it. An assignment or export earlier on the line may never run
// (`false && export GIT_DIR=…`), may not be exported at all, or may be overridden by control flow the parser does not
// model, so the value is unknown (`known: false`) and the caller must fail closed. `value` is undefined when unset.
function envVar(env, ctx, name) {
  if (Object.hasOwn(env, name)) return { known: true, value: env[name] };
  if (name in ctx.vars || unsureVar(ctx, name)) return { known: false, value: undefined };
  return { known: true, value: undefined };
}

// Expansion leaves `$NAME` in place for a variable assigned more than once (which assignment ran is unknown). A
// protected argument (API endpoint, label, issue number, branch, directory) written with one cannot be checked, and
// every pattern below matches the expanded text, so the whole git / gh command fails closed instead.
const VAR_REF = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)|([A-Za-z_][A-Za-z0-9_]*))/g;
function unsureVarUsed(words, ctx) {
  if (ctx.unsureVars.size === 0 && ctx.tainted.size === 0) return null;
  for (const w of words) {
    for (const m of String(w).matchAll(VAR_REF)) if (unsureVar(ctx, m[1] ?? m[2])) return m[1] ?? m[2];
  }
  return null;
}

// Resolves `target` against `dir`. Returns null when the result cannot be known statically ($VAR, $(..), `cd -`).
function joinDir(dir, target, ctx) {
  if (typeof target !== 'string') return null;
  let t = expandVars(target, ctx);
  if (DYNAMIC.test(t) || t === '-') return null;
  if (t === '~' || t.startsWith('~/')) {
    const home = lineHome(ctx);
    if (home === null) return null;
    t = home + t.slice(1);
  } else if (t.startsWith('~')) return null;
  const lexical = path.isAbsolute(t) ? path.resolve(t) : dir === null ? null : path.resolve(dir, t);
  // Why: `cd -P link/..`, `set -P`, zsh chaselinks: a `..` after a symlink goes to the target's parent, not the link's. When the two readings differ the directory is unknown.
  if (lexical !== null && /[^/]\/\.\.(?:\/|$)/.test(t)) {
    let cur = path.isAbsolute(t) ? path.parse(t).root : dir;
    for (const seg of t.split('/')) {
      if (seg === '' || seg === '.') continue;
      if (seg !== '..') { cur = path.join(cur, seg); continue; }
      let real = cur;
      try { real = ctx.realpath(cur); } catch { /* not there: the lexical parent */ }
      cur = path.dirname(real);
    }
    if (path.resolve(cur) !== lexical) return null;
  }
  return lexical;
}

// Why: with CDPATH set (zsh's lowercase `cdpath` array is the same list) a relative `cd sub` goes to the first entry that holds `sub`, not to <cwd>/sub; the hook's environment, an assignment
// anywhere on the line (also `NAME[1]=`, `export CDPATH`, `typeset -T CDPATH cdpath`) or a name that is not sure counts. A name that starts with / ./ ../ or ~ is not searched.
function cdpathMaybe(cmds, ctx) {
  const is = (n) => n === 'CDPATH' || n === 'cdpath';
  return (ctx.env?.CDPATH ?? '') !== '' || Object.keys(ctx.vars).some((n) => is(n) && ctx.vars[n] !== '') || [...ctx.unsureVars, ...ctx.tainted].some(is)
    || cmds.some((c) => Object.keys(c.env ?? {}).some((n) => is(n) && c.env[n] !== '') || c.argv.some((a) => /^(?:CDPATH|cdpath)(?:\+?=|\[)/.test(a) || (is(a) && c.argv.length > 1 && VAR_BUILTINS.includes(baseName(c.argv[0])))));
}

// Why: `~` expands to the HOME the line has when the word is expanded: one the line assigned (known, or unsure: null), else the real home
function lineHome(ctx) {
  if (unsureVar(ctx, 'HOME')) return null;
  const h = Object.hasOwn(ctx.vars, 'HOME') ? ctx.vars.HOME : ctx.home;
  return typeof h === 'string' && path.isAbsolute(h) && !DYNAMIC.test(h) ? h : null;
}
function nextDir(dir, name, argv, ctx, cdpath = false, env = {}) {
  if (name === 'popd') return null;
  // (the words as the cd sees them: `cd -"$N"` is an option or a stack entry only once $N is known)
  const args = argv.slice(1).map((a) => expandVars(a, ctx));
  // Why: neither form below goes to its operand, and an unsure value now reaches a cd (see unsureVarReachingCommand): a directory-stack entry (`cd -1`, `cd +2`,
  // `pushd +1`, zsh and bash) and zsh's `cd OLD NEW` (OLD replaced by NEW in the current directory; bash refuses it) leave the directory unknown, and so does
  // a word still holding a run-time part (`cd -"$N"` may be a stack entry; Codex review 3 of #50)
  if (args.some((a) => /^[+-]\d+$/.test(a) || DYNAMIC.test(a))) return null;
  // (#352 R29-B1 / R29-F2: an option word the shell refuses (`cd -Q`) fails the cd, which stays where it was, and bash's `pushd -n DIR` succeeds without moving: only cd's -L and -P are known
  // to move to the operand (zsh's -s refuses a symbolic link, bash's -e / -@ are rare): any other option word, and every pushd option, leaves the directory unknown.
  // R30-F3: options, and the `--` that ends them, count only BEFORE the first operand (both shells stop reading options there): `cd DIR -P` is zsh's two-word `cd OLD NEW` / bash's "too many
  // arguments" and fails, `cd DIR --` the same: a dash word after the first operand is an operand, so these have two operands and leave the directory unknown)
  let first = 0;
  let physical = false; // (#494: `cd -P` goes to the real directory, a `..` after it to the real parent; the last of -L / -P wins, per letter: `-LP` is -P)
  for (; first < args.length; first++) {
    const a = args[first];
    if (a === '--') { first++; break; }
    if (!(a.length > 1 && a[0] === '-')) break;
    if (!(name === 'cd' && /^-[LP]+$/.test(a))) return null;
    for (const ch of a.slice(1)) physical = ch === 'P';
  }
  // (#494: the walk's directories are lexical. A physical cd is followed only when the lexical and the real place are one: the directory it starts from (not for an absolute target, which does not depend on it)
  // and the target hold no symlink; otherwise unknown. `cd link && cd -P ..`, `cd -P link && cd ..` and a bare `cd -P` to a HOME that is a link go to a parent the walk would not name.)
  const linkFree = (p) => { const r = realLocation(ctx.realpath, p); return r !== null && path.resolve(r) === path.resolve(p); };
  const phys = (j, absolute) => (!physical || j === null || ((absolute || dir === null || linkFree(dir)) && linkFree(j)) ? j : null);
  const operands = args.slice(first);
  if (operands.length > 1) return null;
  // Why: a bare cd goes to the HOME the cd builtin sees: its own prefix (`HOME=d cd`), else the line's (Codex review 3 of #50)
  if (operands.length === 0) {
    if (name !== 'cd') return null;
    if (!Object.hasOwn(env, 'HOME')) return phys(lineHome(ctx), true);
    const h = expandVars(env.HOME, ctx);
    return path.isAbsolute(h) && !DYNAMIC.test(h) ? phys(path.resolve(h), true) : null;
  }
  if (cdpath && !path.isAbsolute(operands[0]) && !/^(?:\.\.?(?:\/|$)|~)/.test(operands[0])) return null;
  return phys(joinDir(dir, operands[0], ctx), path.isAbsolute(operands[0]) || operands[0].startsWith('~'));
}

// The repository does not change while a line is judged, so each lookup is made once per evaluation (a push judged in many mixes, a
// script judged in many readings, must not repeat a call that can take seconds). Errors are remembered as unknown too.
function memoLookup(ctx, key, fn) {
  const memo = (ctx.budget.lookups ??= new Map());
  const k = JSON.stringify(key);
  if (!memo.has(k)) { try { memo.set(k, { v: fn() }); } catch { memo.set(k, { err: true }); } }
  const e = memo.get(k);
  if (e.err) throw new Error('lookup failed');
  return e.v;
}

const leftOf = (ctx) => () => wallLeftMs(ctx.budget); // (what the wall cap has left, asked again by each lookup it bounds)
function branchOf(dir, gitDir, ctx) {
  if (dir === null) return null;
  let b;
  checkDeadline(ctx.budget); // (a lookup is a child process the deadline cannot interrupt: none starts past the cap, and it is bounded by what is left of it)
  try { b = memoLookup(ctx, ['branch', dir, gitDir ?? null], () => ctx.currentBranch(dir, { gitDir, leftMs: leftOf(ctx) })); } catch { return null; }
  if (typeof b !== 'string') return null;
  b = b.trim().replace(/^refs\/heads\//, '');
  return b === '' || b === 'HEAD' ? null : b;
}

// A command earlier on the line may have switched this directory's branch: that, not the real checkout, is what a
// later bare/HEAD push acts on. `name === null` records "switched to something we cannot name".
// #505: `ctx.branchesUnknown` is the mark "every branch is unknown": a directory with no entry in ctx.branches is read from disk only while the mark is off. It is set wherever the names are forgotten
// (forgetBranches) or a branch is changed in a directory that is not known (a switch there may have hit any repository, and recording nothing would leave the on-disk branch trusted); an entry
// recorded after that (a switch in a known directory) is known again.
function forgetBranches(ctx) {
  ctx.branchesUnknown = true;
  for (const e of ctx.branches.values()) e.name = null;
}
function setBranch(ctx, dir, name, trackMain = false, fresh = false) {
  if (dir === null) { forgetBranches(ctx); return; } // (a switch in a directory the walk cannot name may be the repository a tracked name belongs to: those names are forgotten too)
  if (name !== null && DYNAMIC.test(name)) name = null; // still holds `$B` / `$(…)` after expansion: unknown, not a name
  ctx.branches.set(dir, { name: name === null ? null : stripHeads(name), trackMain, ...(fresh ? { fresh: true } : {}) }); // (fresh: a branch the line made or guessed, #845: no local branch exists at hook time, so git's own push lookup cannot answer for it)
  (ctx.budget.branchLog ??= []).push(dir); // (every write, for judgeScopedIn: a text that switched and switched back has still changed the branch)
}

function effectiveBranch(dir, gitDir, ctx) {
  if (dir !== null && ctx.branches.has(dir)) {
    const o = ctx.branches.get(dir);
    return { branch: o.name, overridden: true, trackMain: o.trackMain, fresh: o.fresh === true };
  }
  if (ctx.branchesUnknown === true) return { branch: null, overridden: true, trackMain: false }; // (#505)
  return { branch: branchOf(dir, gitDir, ctx), overridden: false, trackMain: false };
}

// Where git itself says a bare `git push` would go (`rev-parse [<branch>@]{push}`, e.g. origin/main). null when unknown.
function pushDestOf(dir, gitDir, ctx, branch) {
  if (dir === null) return null;
  let d;
  checkDeadline(ctx.budget);
  try { d = memoLookup(ctx, ['push', dir, gitDir ?? null, branch ?? null], () => ctx.pushDestination(dir, branch === undefined ? { gitDir, leftMs: leftOf(ctx) } : { gitDir, branch, leftMs: leftOf(ctx) })); } catch { return null; }
  return typeof d === 'string' && d.trim() ? d.trim() : null;
}

// true only when the push configuration is the plain one (no remote.<r>.push, push.default unset / simple / current / upstream); false when it is not, or cannot be read (#845 R1-B6)
function pushConfigPlainOf(dir, gitDir, ctx) {
  if (dir === null) return false;
  checkDeadline(ctx.budget);
  try { return memoLookup(ctx, ['pushcfg', dir, gitDir ?? null], () => ctx.pushConfigPlain(dir, { gitDir, leftMs: leftOf(ctx) })) === true; } catch { return false; }
}

// origin/main, upstream/master, refs/heads/main, refs/remotes/origin/master, main
const isProtectedRef = (ref) => /^(?:[^/]+\/)?(?:main|master)$/i.test(ref.replace(/^refs\/(?:heads|remotes)\//, ''));

// ---- git push -------------------------------------------------------------------------------------------

const FORCE_REASON = 'force-pushing (-f, --force*, +refspec, --mirror) is blocked. Push your agent branch with a plain `git push`.';

// An argument that names a repository (URL, scp-like host:path, path) rather than a refspec.
function looksLikeRemote(p) {
  return !p.includes(':')
    || /^[a-z][a-z0-9+.-]*:\/\//i.test(p)
    || /^[^\s/@:]+@[^\s:]+:/.test(p)
    || /^[A-Za-z]:[\\/]/.test(p)
    || /^[^\s:/]+\.[^\s:/]+:/.test(p);
}

function globMatchesProtected(pattern) {
  if (pattern.includes('[')) return true;
  const re = new RegExp(`^${[...pattern].map((c) => (c === '*' ? '.*' : c === '?' ? '.' : escapeRe(c))).join('')}$`, 'i');
  return PROTECTED_BRANCHES.some((b) => re.test(b));
}

function checkRefspec(spec, dir, gitDir, ctx) {
  if (spec.startsWith('+')) return deny(FORCE_REASON);
  const colon = splitIndex(spec, ':');
  const src = colon < 0 ? spec : spec.slice(0, colon);
  // A run-time source can carry a `+` (force) prefix or word-split into more refspecs (`${B:-${C:-+HEAD}}:agent/x`), so a
  // source that is not literal text cannot be verified either, not only the destination.
  if (colon >= 0 && DYNAMIC.test(src)) {
    return deny(`the refspec source "${src}" is built at run time, so what is pushed (a force prefix, extra refspecs) cannot be verified. Write the refspec out: git push -u origin HEAD:agent/<slug>.`);
  }
  let dst = colon < 0 ? spec : spec.slice(colon + 1);
  dst = expandVars(dst, ctx); // `B=agent/x; git push origin HEAD:$B`
  if (colon >= 0 && src === '' && dst === '') return deny('`git push <remote> :` pushes every matching branch, including main. Name your branch explicitly.');
  if (dst === '') dst = src; // `src:` is not a destination git accepts; judge it by the source name
  dst = stripHeads(dst);
  if (DYNAMIC.test(dst)) {
    // `git push origin "$(git branch --show-current)"` is common and means the current branch: accept exactly that
    // spelling (a variable that holds a literal has already been expanded above), and only when the branch is known
    // and not protected. Any other run-time text (${B:-main}, $(cat f), m${x}ain, a loop variable) can be main.
    const { branch: b } = effectiveBranch(dir, gitDir, ctx);
    if (!CURRENT_BRANCH_IDIOM.test(dst.replace(/\s+/g, ' ')) || b === null || isProtectedBranch(b)) {
      return deny(`the destination "${dst}" cannot be resolved here, so it cannot be verified. Write the branch name out: git push -u origin agent/<slug>.${b === null ? checkoutHint(ctx) : ''}`);
    }
    return null;
  }
  if (dst === 'HEAD' || dst === '@') {
    const { branch: b } = effectiveBranch(dir, gitDir, ctx);
    if (b === null) return deny('cannot determine the current branch for `git push … HEAD`, so it cannot be verified. Name the destination branch explicitly. A common cause: a branch switch earlier on the line that is not joined by `&&` (it may have failed, so the branch is unknown): chain every command from the switch through the push with `&&`, or add `|| exit 1` right after the switch.' + checkoutHint(ctx));
    dst = b;
  }
  if (isProtectedBranch(dst)) return deny(`pushing to ${dst} is blocked. Push an agent/<slug> branch and open a PR; the owner merges.`);
  if (/[*?[]/.test(dst) && globMatchesProtected(dst)) return deny(`the refspec pattern "${spec}" can update main/master. Name your branch explicitly.`);
  return null;
}

// `HEAD:$(git branch --show-current)` is the one run-time word a push may carry (checkRefspec judges it).
const CURRENT_BRANCH_WORD = new RegExp(`(^|:)${CURRENT_BRANCH_IDIOM.source.slice(1, -1)}$`);

// Every word of a push is read as written: an option or remote built at run time (`--${F:-mirror}`, `-${F:-f}`, `"$R"`) can be
// any option, and a variable with a known value that holds blanks or glob characters splits into several words when it is
// unquoted (`R="x HEAD:main"; git push origin $R`; zsh does not split, so both readings are denied).
// Can the shell split on something other than blanks? IFS written anywhere in the text judged (assignment, `read`, `local`,
// `unset`), set in the environment, or a sourced script that may have set variables.
// A name can be written without the letters IFS in a row (`eval "I""FS=,"`, `read $N`, `printf -v $N`, `declare I""FS=,`, `N=IFS; export $N`),
// so the commands that assign a variable by a computed or split-up name count as well.
// #746 item 5: a binder word counts only as a command word: not when a path or file name holds it (`$HOME/.local/share/x`, `handoff-read.js`, `~/export`), i.e. it is not flanked by `.` `/` `~` `-`.
// A real binder (`read IFS`, `local IFS=,`, `declare I""FS=,`, `x;read $N`) is never written that way: it follows a blank, `;`, `&`, `|`, `(`, `{`, `` ` `` or a quote.
const SETS_BY_NAME_HEAD = /(?<![./~-])\b(?:eval|read|mapfile|readarray|getopts|source)\b(?![./~-])|\bprintf\s+-[A-Za-z]*v|(?:^|[\s;&|(])\.\s/;
const DECLARING_WORD = /(?<![./~-])\b(?:export|unset|declare|typeset|local|readonly)\b(?![./~-])/;
// (#288 R3-F3: the declaring words used to be one pattern, `\b(?:export|…)\b[^;&|\n]*[$`'"]`, which rescans the rest of the segment from EVERY declaring word: 27,000 `export` words took 7 s. A segment holds a name-setting
// declaration when its FIRST declaring word is followed by a quote, `$` or backtick before the segment ends -- the same answer, one pass per segment.)
const SETS_BY_NAME = {
  test(text) {
    const s = String(text);
    if (SETS_BY_NAME_HEAD.test(s)) return true;
    for (const seg of s.split(/[;&|\n]/)) {
      const k = DECLARING_WORD.exec(seg);
      if (k && /[$`'"]/.test(seg.slice(k.index + k[0].length))) return true;
    }
    return false;
  },
};
// Both the text as written and with its quotes and backslashes removed (`printf -vI""FS ,` spells the name only once they are gone).
// Why (#81 Codex R1-B1 follow-up): a script the guard opens is judged with its own text too -- `bash wrapper.sh` hid `declare -n r=IFS; r=x` from the outer line. Whole-line comments are left out of
// the binder test only (a comment that says "read" is no binder); the name IFS anywhere, a comment included, still counts.
// A line is left out only when the scan is CERTAIN it is a comment line: its first non-blank character is `#` and nothing is open from the lines before it (a quote, a backtick, `$( )`, `${ }`, a
// backslash-newline). A line is dropped whole or kept whole, never cut: a `#` in the middle of a line is read by no rule here (an escaped blank, `\ #`, makes it a word, a quote may hide it),
// so the first such `#`, any `$'` / `$"`, or a heredoc (`<<`, not `<<<`) makes the scan unsure and every line from there on is kept. Unsure means more text tested, never less; the cost is a
// refusal where a script has a trailing comment that says `read` (documented in the tests).
// Defensive (mutation check): the heredoc exit, the `$( )` depth and the `${ }` depth only keep MORE lines; a heredoc body is judged as a script of its own, bash reads a `#` line inside `$( )` as a comment too, and the text of a `${x:-word}` is data, not a command.
function withoutCommentLines(s) {
  if (/<<(?!<)/.test(s)) return s;
  const out = [];
  let sq = false, dq = false, bt = false, depth = 0, braces = 0, cont = false, unsure = false;
  for (const line of s.split('\n')) {
    if (!unsure && !cont && !sq && !dq && !bt && depth === 0 && braces === 0 && /^\s*#/.test(line)) continue;
    out.push(line);
    if (unsure) continue;
    let esc = false;
    for (let i = 0; i < line.length && !unsure; i++) {
      const c = line[i];
      if (esc) { esc = false; continue; }
      if (sq) { if (c === "'") sq = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (c === '$' && (line[i + 1] === "'" || line[i + 1] === '"')) { unsure = true; continue; }
      if (c === "'" && !dq) { sq = true; continue; }
      if (c === '"') { dq = !dq; continue; }
      if (c === '`') { bt = !bt; continue; }
      if (c === '$' && line[i + 1] === '(') { depth++; continue; }
      if (c === '$' && line[i + 1] === '{') { braces++; continue; }
      if (c === ')' && depth > 0) { depth--; continue; }
      if (c === '}' && braces > 0) { braces--; continue; }
      if (c === '#' && !dq && (i === 0 || /[\s;&|()]/.test(line[i - 1]))) unsure = true; // (a comment, or a word that only looks like one: not told apart)
    }
    cont = esc;
  }
  return out.join('\n');
}
// Defensive (mutation check): the binder test (SETS_BY_NAME) and the quote-stripped spelling (`I""FS`) of a script are also held by collectAssignments, which makes every name such a script binds unknown (bindsRunTimeName, indirectExpansion, tainted); only the name IFS written out (a nameref, an alias) needs this line.
const ifsInScope = (ctx) => (ctx.scopeTexts ?? []).some((s) => [String(s), String(s).replace(/['"\\]/g, '')].some((v) => /IFS/.test(v) || SETS_BY_NAME.test(withoutCommentLines(v))));
const ifsMayBeSet = (ctx) => ifsInScope(ctx) || [ctx.fullText ?? '', String(ctx.fullText ?? '').replace(/['"\\]/g, '')].some((t) => /IFS/.test(t) || SETS_BY_NAME.test(t)) || assignedNames(ctx).includes('IFS') || Object.hasOwn(ctx.env ?? {}, 'IFS') || ctx.tainted.size > 0;

function unverifiableWord(raw, ctx) {
  if (raw.includes(LITERAL_MARK)) return null; // (a word judged as the plain text it spells)
  const x = expandVars(raw, ctx);
  // an unquoted empty value drops the word (`E=; git push origin $E` is a push with no refspec), shifting every later argument
  if (x === '' && raw !== '') return `the word "${raw}" expands to nothing, which removes it from the push's arguments, so the push cannot be verified. Write the arguments out.`;
  if (x !== raw && ifsMayBeSet(ctx)) return `the word "${raw}" holds a variable and IFS may be set here, so where the shell splits its value cannot be verified. Write the arguments out.`;
  const w = x.replace(CURRENT_BRANCH_WORD, '$1X');
  if (x !== raw && /[\s*?[]/.test(w)) return `the word "${raw}" expands to text with blanks or glob characters, which the shell may split into several arguments, so it cannot be verified. Write the arguments out.`;
  if (DYNAMIC.test(w)) return `the argument "${x}" is built at run time (an option, remote or refspec can hide in it), so it cannot be verified. Write the push out: git push -u origin agent/<slug>.`;
  return null;
}

// The policy sees words after quote removal, so `'$O'` (a literal branch name) and `$O` (an option) look the same, and each word of a
// line may be either. A push is judged for EVERY mix: each word that holds a `$` or backtick is taken as the variable it names or as the
// plain text it spells (its `$` then marked so no later step expands or flags it), and denied if any mix denies. More than MAX_MIXED such
// words is too many mixes to judge, so it is refused.
const LITERAL_MARK = '\u0001';
const MAX_MIXED = 8;
const asText = (a) => a.replace(/\$/g, `${LITERAL_MARK}d`).replace(/`/g, `${LITERAL_MARK}b`);
function checkPush(args, dir, gitDir, ctx, configs) {
  const idx = args.map((a, i) => (DYNAMIC.test(a) ? i : -1)).filter((i) => i >= 0);
  const seen = new Set();
  const judge = (mask) => {
    checkDeadline(ctx.budget); // up to 2^MAX_MIXED mixes: the evaluation as a whole has a deadline
    const mixed = args.map((a, i) => { const j = idx.indexOf(i); return j >= 0 && (mask >> j) & 1 ? asText(a) : a; });
    for (const a of mixed) {
      const why = unverifiableWord(a, ctx);
      if (why) return deny(why);
    }
    // (an option held in a variable, `F=--mirror; git push origin $F`, is an option)
    const expanded = mixed.map((a) => expandVars(a, ctx));
    const key = JSON.stringify(expanded);
    if (seen.has(key)) return null; // a mix that reads the same as one already judged
    seen.add(key);
    return pushReading(expanded, dir, gitDir, ctx, configs);
  };
  const first = judge(0); // every word as the variable it names (the expansion budget is spent here first)
  if (first) return first;
  if (idx.length > MAX_MIXED) return deny(`this push has ${idx.length} words with a variable or substitution; every way each could be quoted cannot be judged, so it cannot be verified. Write the arguments out.`);
  for (let mask = 1; mask < (1 << idx.length); mask++) {
    const v = judge(mask);
    if (v) return v;
  }
  return null;
}

function pushReading(args, dir, gitDir, ctx, configs) {
  const { flags, positionals: rawPositionals } = parseOpts(args, { longValue: PUSH_LONG_VALUE, shortValue: 'o', abbrev: true });
  const positionals = rawPositionals.map((p) => expandVars(p, ctx));
  let repoGiven = false;
  for (const f of flags) {
    if (f.short) {
      if (f.name === 'f') return deny(FORCE_REASON);
      continue;
    }
    const n = f.name.toLowerCase();
    if (isPrefixOf(n, 'force-with-lease') || isPrefixOf(n, 'force-if-includes')) return deny(FORCE_REASON);
    if (isPrefixOf(n, 'mirror')) return deny('`git push --mirror` overwrites every remote ref, including main. It is blocked.');
    if (isPrefixOf(n, 'all') || isPrefixOf(n, 'branches')) return deny('`git push --all` pushes every branch, including main. Push your agent branch by name.');
    if (isPrefixOf(n, 'no-verify', 4)) return deny(NO_VERIFY_REASON); // cp #661: git takes any unambiguous prefix (--no-v)
    if (n === 'repo' || isPrefixOf(n, 'repo', 3)) repoGiven = true;
  }
  if (positionals.some((p) => p.startsWith('+'))) return deny(FORCE_REASON);
  let refspecs;
  if (repoGiven || (positionals.length && !looksLikeRemote(positionals[0]))) refspecs = positionals;
  else refspecs = positionals.slice(1);
  if (refspecs.length === 0) {
    if (dir === null) return deny('cannot tell which directory this `git push` runs in (unresolved cd / -C), so the current branch cannot be verified. Rewrite: name the branch (`git push origin agent/x`), or give the directory literally (`git -C /abs/repo push`, or `cd /abs/repo && git push`).');
    if (ctx.cfgDirty || ctx.envCfgDirty || configs.some((c) => RISKY_CONFIG(c.key, c.value))) {
      return deny('this line changes upstream/push configuration (git config, branch -u, -c push.default/remote.*.push), so where a bare `git push` goes cannot be verified. Push explicitly: git push -u origin HEAD:agent/<slug>.');
    }
    const { branch: b, overridden, trackMain, fresh } = effectiveBranch(dir, gitDir, ctx);
    // (R1-B6: a made or guessed branch does not exist yet, so `<branch>@{push}` below cannot answer; a configured remote.<r>.push or a push.default that does not push to the same name would send it anywhere, main included)
    if (overridden && fresh && b !== null && !pushConfigPlainOf(dir, gitDir, ctx)) {
      return deny('this branch was made or guessed earlier on the line, and the repository sets remote.<remote>.push or a push.default that may send it to another name (main included), so where a bare `git push` goes cannot be verified. Push explicitly: git push -u origin HEAD:agent/<slug>.');
    }
    if (overridden && trackMain) {
      return deny('the branch created earlier on this line tracks origin/main, so a bare `git push` could update main. Push explicitly: git push -u origin HEAD:agent/<slug>.');
    }
    // push.default=upstream (or a branch created from origin/main) can send agent/x to main: ask git where it goes
    const dest = overridden ? (b === null ? null : pushDestOf(dir, gitDir, ctx, b)) : pushDestOf(dir, gitDir, ctx);
    if (dest !== null && isProtectedRef(dest)) return deny(`a bare \`git push\` here would update ${dest} (the branch's push destination). Push explicitly: git push -u origin HEAD:agent/<slug>.`);
    if (b === null) return deny('cannot determine the current branch (detached HEAD, switched to an unknown ref earlier on the line, or not a repository), so a push with no refspec cannot be verified. A common cause: a branch switch earlier on the line that is not joined by `&&` (it may have failed): chain every command from the switch through the push with `&&`, or add `|| exit 1` right after the switch. Or name the branch: `git push -u origin agent/<slug>`.' + checkoutHint(ctx));
    if (isProtectedBranch(b)) return deny(`this checkout is on ${b}; a push with no refspec would push it. Switch to an agent/<slug> branch.`);
    return null;
  }
  for (const spec of refspecs) {
    const v = checkRefspec(spec, dir, gitDir, ctx);
    if (v) return v;
  }
  return null;
}

// ---- git: global options, state tracking ------------------------------------------------------------------

function parseGitGlobal(argv, dir, env, ctx) {
  let d = dir;
  const envGitDir = envVar(env, ctx, 'GIT_DIR');
  let gitDirUnknown = !envGitDir.known; // exported twice: which repository the command acts on cannot be told
  let gitDir = typeof envGitDir.value === 'string' && envGitDir.value ? joinDir(d, envGitDir.value, ctx) : null;
  const configs = [];
  const configEnvKeys = []; // cp #661: --config-env=<key>=<ENVVAR> (the value is an environment variable's NAME, so it is no `configs` entry)
  let i = 1;
  for (; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--config-env' || t.startsWith('--config-env=')) {
      const kv = t === '--config-env' ? (argv[++i] ?? '') : t.slice('--config-env='.length);
      const eq = splitIndex(kv, '=');
      // (R1-B2: a variable that holds the whole pair, `--config-env "$PAIR"`, has no `=` before the expansion: the expanded key is cut at its own first `=`)
      configEnvKeys.push(expandVars(eq < 0 ? kv : kv.slice(0, eq), ctx).split('=')[0].toLowerCase());
      continue;
    }
    if (t === '-C') { d = joinDir(d, argv[++i], ctx); continue; }
    if (t === '-c') {
      // Only the KEY is expanded (`-c $K=v`). The value stays as written: an alias body (`alias.p='!V=…; git push origin $V'`)
      // runs in its own shell, where the line's variables are not the ones it sees.
      const kv = argv[++i] ?? '';
      const eq = splitIndex(kv, '=');
      const word = expandVars(eq < 0 ? kv : kv.slice(0, eq), ctx);
      const cut = word.indexOf('='); // R1-B2: a variable that holds the whole pair (`-c "$PAIR"`) expands to `key=value`; only the key is lower-cased (R2-B2)
      // (R3-B2: a pair held in a variable that is followed by its own `=value` word: git sees `<expanded value>=<written value>`)
      configs.push({ raw: kv, key: (cut < 0 ? word : word.slice(0, cut)).toLowerCase(), value: eq >= 0 ? (cut < 0 ? '' : `${word.slice(cut + 1)}=`) + kv.slice(eq + 1) : cut < 0 ? '' : word.slice(cut + 1) });
      continue;
    }
    if (t.startsWith('--git-dir=')) { gitDir = joinDir(d, t.slice('--git-dir='.length), ctx); gitDirUnknown = false; continue; }
    if (t === '--git-dir') { gitDir = joinDir(d, argv[++i], ctx); gitDirUnknown = false; continue; }
    if (GIT_GLOBAL_VALUE.includes(t)) { i++; continue; }
    if (t.startsWith('-')) continue; // boolean global option, or --opt=value
    break;
  }
  return { d, gitDir, gitDirUnknown, configs, configEnvKeys, sub: argv[i], args: argv.slice(i + 1) };
}

// checkout / switch: which branch is the directory on afterwards?
// #845: a branch name safe to look up and to compare (git's own rules, narrowed: no glob, no `..`, no trailing `/`, `.` or `.lock`)
const SAFE_BRANCH = (n) => /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(n) && !n.includes('..') && !n.includes('//') && !/[./]$/.test(n) && !n.endsWith('.lock');
// (a start that is main / master or a remote's: `origin/main`, `refs/remotes/origin/main`, `remotes/origin/main`; the branch made from it tracks it)
const startIsMain = (start) => { const s = String(start).replace(/^(?:refs\/)?remotes\//, ''); return s.includes('/') && !s.startsWith('refs/') && isProtectedRef(s); }; // (a bare local `main` is no remote-tracking start: it makes no tracking)
// (R1-B1 / R1-B11: where the git command being judged stands in its text, and a record's own place: a made branch or a fetch answers a later checkout only when the commands from it to the checkout are one `&&` chain at one level, so no `;` or `||` lets it
// have failed. strict: the checkout is the very next command)
const cmdsId = (ctx, cmds) => { const m = (ctx.cmdIds ??= new WeakMap()); if (!m.has(cmds)) m.set(cmds, (ctx.cmdIdN = (ctx.cmdIdN ?? 0) + 1)); return m.get(cmds); };
const hereAt = (ctx) => (ctx.gitAt ? { cid: cmdsId(ctx, ctx.gitAt.cmds), i: ctx.gitAt.i } : {});
const andJoined = (ctx, rec, strict = false) => {
  const at = ctx.gitAt;
  if (!rec || rec.i === undefined || !at || rec.cid !== cmdsId(ctx, at.cmds) || !(at.i > rec.i) || (strict && at.i !== rec.i + 1)) return false;
  const first = at.cmds[rec.i];
  const plain = (x) => x && !x.pipe && !x.bg && !x.maybeBg;
  if (!plain(first)) return false;
  for (let k = rec.i + 1; k <= at.i; k++) {
    const x = at.cmds[k];
    if (!plain(x) || x.sep !== '&&' || (x.up ?? []).length !== (first.up ?? []).length || !(x.up ?? []).every((e, j) => first.up[j] === e)) return false;
  }
  return true;
};
const madeKey = (d, n) => `${d}\0made\0${n}`; // (a branch made earlier on the line: an entry of ctx.branches, so every rule that forgets a doubtful change forgets it too)
function trackSwitch(sub, args, d, ctx, g) {
  const isSwitch = sub === 'switch';
  const createShort = isSwitch ? 'cC' : 'bB';
  const { flags, positionals } = parseOpts(args, {
    longValue: ['orphan', 'create', 'force-create', 'conflict', 'pathspec-from-file'],
    shortValue: createShort,
  });
  const create = flags.find((f) => (f.short ? createShort.includes(f.name) : ['create', 'force-create', 'orphan'].includes(f.name)));
  if (create) {
    const start = positionals[0];
    const noTrack = flags.some((f) => !f.short && f.name === 'no-track');
    setBranch(ctx, d, expandVars(create.value, ctx), !noTrack && start !== undefined && startIsMain(expandVars(start, ctx)));
    return;
  }
  if (flags.some((f) => (f.short ? f.name === 'd' : f.name === 'detach'))) { setBranch(ctx, d, null); return; }
  if (!isSwitch && args.includes('--')) return; // `checkout [<tree-ish>] -- <paths>` restores files only
  if (positionals.length === 0 || (!isSwitch && positionals.length > 1)) return; // paths, or nothing to switch to
  const x = expandVars(positionals[0], ctx);
  if (x === '-' || /^@\{-\d*\}$/.test(x) || DYNAMIC.test(x)) { setBranch(ctx, d, null); return; }
  if (x === 'HEAD' || x === '@') return;
  if (!isSwitch) {
    // (a path spelling cannot be a ref name: `.`, `..`, `./x`, `../x`, a trailing `/`, a leading `/` (absolute) or `~/` (the shell makes it absolute); --ours / --theirs never switch: a path restore, the branch stays)
    if (/^\.{1,2}(\/|$)/.test(x) || x.endsWith('/') || x.startsWith('/') || x.startsWith('~/') || flags.some((f) => !f.short && (f.name === 'ours' || f.name === 'theirs'))) return;
    // (#789: a one-operand checkout restores a file or switches, and only git knows which: the branch is unknown, with a hint for the push denial)
    // #845: git's own reading of `checkout NAME`: a branch made earlier on this line is a local branch (a ref wins over a file of that name); else the guess: no local branch, exactly one remote
    // (or checkout.defaultRemote) holds it, nothing of that name in the worktree (git's check_filename), no --no-guess and no checkout.* setting changed here. A guess is created from <remote>/NAME and tracks NAME.
    // (R1-B2 / R1-F1: both shortcuts only for flags that still switch, none or -q / -f: `-p` / `--patch` reads the word as a path and switches nothing, `--track` / `--pathspec-from-file` and the rest are git's own business. R1-B4: not with another repository selected, a branch made there is no branch here)
    const plain = flags.every((f) => (f.short ? 'qf'.includes(f.name) : ['quiet', 'force'].includes(f.name))) && !g?.gitDir && !g?.gitDirUnknown;
    const made = d === null || !plain ? undefined : ctx.branches.get(madeKey(d, x));
    // (R3-B1: records are keyed by the literal directory, so `git -C src switch main` is logged under `src` while the same worktree is checked here: once ANY switch is logged (or the log is unsure), neither shortcut answers. R3-B2: the fetched lookup reads the hook-time index, so neither lookup runs unless the clamp below proves what comes before the checkout)
    const switchedAny = ctx.branchesUnknown === true || (ctx.budget.branchLog ?? []).length > 0;
    if (made && made.name === x && !switchedAny && andJoined(ctx, made)) { setBranch(ctx, d, x, made.trackMain, true); return; }
    if (d !== null && plain && SAFE_BRANCH(x) && ctx.guessOff !== true && !switchedAny && !ctx.cfgDirty && !ctx.envCfgDirty && !(g?.configs ?? []).some((c) => c.key.startsWith('checkout.')) && !(g?.configEnvKeys ?? []).some((k) => k.startsWith('checkout.'))
      && !ctx.lexists(joinDir(d, x, ctx)) && !ctx.pathExists(joinDir(d, x, ctx))) {
      // (R4-B1: one clamp for both lookups. They read the hook-time index, worktree and remote refs, so they run only when that state is provably still what the checkout sees: the checkout is at the line's own top level (no `$( )`, `sh -c`,
      // function, group or loop) and EVERY command before it on the line is a plain `cd DIR`, a read-only `git status`, or one strict `git fetch` (no -p / --prune, no refspec; only read-only status commands between it and the checkout), all joined by &&.
      // The fetch then makes the fetched lookup (the remote ref need not exist yet, R1-B11); without it the ordinary one. Anything else before (a restore, a stash, an index write, a pruning fetch, a `;`) leaves the branch unknown.)
      const at = ctx.gitAt;
      const top = (x) => x && !x.pipe && !x.bg && !x.maybeBg && !x.spawn && (x.up ?? []).length === 0 && (x.depth ?? 0) === 0 && (x.loops ?? []).length === 0;
      // (#1540: also the untracked-files listing, `-u` / `-u<mode>` (last in a cluster: git reads the rest of the cluster as its mode) and `--untracked-files[=<mode>]`: it lists more files and writes nothing)
      const readOnlyStatus = (a) => a[0] === 'git' && a[1] === 'status' && a.slice(2).every((w) => ['--short', '--branch', '--porcelain'].includes(w) || /^-(?!$)[sb]*(?:u(?:no|normal|all)?)?$/.test(w) || /^--untracked-files(?:=(?:no|normal|all))?$/.test(w));
      // (R5-B2: the fetch may be followed by read-only `git status` commands only, still && joined: they change neither the index contents nor a ref)
      const fi = at && ctx.fetchMark?.d === d && andJoined(ctx, ctx.fetchMark) ? ctx.fetchMark.i : -1;
      let provable = at?.level === 0 && top(at.cmds[at.i]);
      for (let k = 0; provable && k < at.i; k++) {
        const x = at.cmds[k];
        const a = x.argv ?? [];
        const ok = k === fi ? a[0] === 'git' : readOnlyStatus(a) || (k < fi || fi < 0) && a[0] === 'cd' && a.length === 2;
        provable = ok && top(x) && x.chdir === undefined && (k === 0 || x.sep === '&&');
      }
      const fetched = provable && fi >= 0;
      provable &&= at.i === 0 || at.cmds[at.i].sep === '&&';
      let guessed = false;
      if (provable) try { guessed = memoLookup(ctx, ['guess', d, g?.gitDir ?? null, x, fetched], () => ctx.remoteGuess(d, x, { gitDir: g?.gitDir, leftMs: leftOf(ctx), fetched })) === true; } catch { guessed = false; }
      if (guessed) { setBranch(ctx, d, x, false, true); return; }
    }
    ctx.checkoutDoubt = true;
    setBranch(ctx, d, null);
    return;
  }
  setBranch(ctx, d, x);
}

const checkoutHint = (ctx) => (ctx.checkoutDoubt === true ? ' A one-word `git checkout NAME` may restore a file instead of switching: use `git switch NAME` (or `git checkout -b NAME`), or name the branch in the push.' : '');

function trackBranch(args, d, gitDir, ctx, gitDirUnknown = false) {
  const { flags, positionals } = parseOpts(args, { longValue: ['set-upstream-to', 'contains', 'merged', 'no-merged', 'sort', 'format'], shortValue: 'u' });
  if (flags.some((f) => (f.short ? f.name === 'u' : ['set-upstream-to', 'unset-upstream', 'set-upstream'].includes(f.name)))) ctx.cfgDirty = true;
  // (R1-B3: any `git branch` with a flag (rename, delete, copy ...) may change or remove a branch made earlier on the line: those records are forgotten, for this directory or, when it is unknown, for all)
  // (R2-S1: the read-only forms -- a list, a filter, --show-current -- change no branch: the records stay)
  const readOnly = flags.length > 0 && flags.every((f) => (f.short ? 'alrv'.includes(f.name) : ['list', 'all', 'remotes', 'verbose', 'show-current', 'contains', 'merged', 'no-merged', 'points-at'].includes(f.name)));
  if (flags.length > 0 && !readOnly) for (const [k, e] of ctx.branches) if (k.includes('\0made\0') && (d === null || k.startsWith(`${d}\0made\0`))) e.name = null;
  if (flags.length === 0 && d !== null && !gitDir && !gitDirUnknown && positionals.length >= 1 && positionals.length <= 2) { // #845: `git branch NAME [start]` makes a local branch (a start on main / master makes it track it, as for checkout -b)
    const name = expandVars(positionals[0], ctx);
    if (SAFE_BRANCH(name)) {
      ctx.branches.set(madeKey(d, name), { name, trackMain: positionals[1] !== undefined && startIsMain(expandVars(positionals[1], ctx)), ...hereAt(ctx) }); // (its place, see andJoined: the creation may have failed (a missing start), so only an && chain to the checkout trusts it)
    }
  }
  if (flags.some((f) => (f.short ? 'mM'.includes(f.name) : f.name === 'move'))) {
    if (positionals.length === 1) setBranch(ctx, d, expandVars(positionals[0], ctx));
    else if (positionals.length >= 2) {
      const [from, to] = positionals.map((p) => expandVars(p, ctx));
      const { branch: cur } = effectiveBranch(d, gitDir, ctx);
      if (cur === from) setBranch(ctx, d, to);
    }
  }
}

// cp #661: the environment's GIT_CONFIG_KEY_n / GIT_CONFIG_PARAMETERS, set by this command's prefix or earlier on the line, naming core.hooksPath -> a reason, else null.
function envHooksPathReason(env, ctx) {
  for (const n of new Set([...Object.keys(env), ...assignedNames(ctx)])) {
    const isKey = /^GIT_CONFIG_KEY_\d+$/i.test(n);
    if (!isKey && !/^GIT_CONFIG_PARAMETERS$/i.test(n)) continue;
    if (!Object.hasOwn(env, n) && unsureVar(ctx, n)) return `${n} was assigned more than once on this line, so whether it sets core.hooksPath cannot be verified. Assign it once.`;
    const v = expandVars(Object.hasOwn(env, n) ? env[n] : ctx.vars[n] ?? '', ctx);
    if (DYNAMIC.test(v)) return `${n} is built at run time, so whether it sets core.hooksPath cannot be verified. Write it out or drop it.`;
    if (isKey ? HOOKS_KEY(v.trim()) : /core\.hookspath/i.test(v)) return hooksPushReason(n);
  }
  return null;
}

function trackConfig(args, ctx) {
  let { flags, positionals } = parseOpts(args, { longValue: ['file', 'blob', 'type', 'default', 'comment'], shortValue: 'f' });
  const writeFlag = flags.some((f) => ['unset', 'unset-all', 'add', 'replace-all', 'remove-section', 'rename-section'].includes(f.name));
  // cp #661: a read (--get / --get-all / --get-regexp / --get-urlmatch / --list / -l, or the `get` / `list` subcommand) takes a value filter as its second word; it writes nothing
  const reads = !writeFlag && (flags.some((f) => (f.short ? f.name === 'l' : ['get', 'get-all', 'get-regexp', 'get-urlmatch', 'list'].includes(f.name))) || ['get', 'list'].includes(positionals[0]));
  if (reads && ['get', 'list'].includes(positionals[0])) positionals = positionals.slice(1);
  let writes = !reads && (positionals.length >= 2 || writeFlag);
  if (!reads && ['set', 'unset'].includes(positionals[0])) { writes = true; positionals = positionals.slice(1); }
  const key = String(positionals[0] ?? '').toLowerCase();
  // cp #661 (a section removed or renamed away takes its keys with it: `--remove-section core`)
  const spelled = expandVars(String(positionals[0] ?? ''), ctx).toLowerCase();
  // the one write let through: a repository installing its own hooks dir (a `prepare` script of `git config core.hooksPath .githooks`): plain set, local scope, a literal repo-relative path (no `/` start, `.` / `..` segment, `$`, `~`)
  const ownHooksDir = !writeFlag && positionals.length === 2 && !flags.some((f) => (f.short ? f.name === 'f' : ['global', 'system', 'worktree', 'file', 'blob'].includes(f.name)))
    && /^[\w.][\w.-]*(?:\/[\w.][\w.-]*)*$/.test(positionals[1]) && !positionals[1].split('/').some((seg) => /^\.+$/.test(seg));
  if (writes && !(HOOKS_KEY(spelled) && ownHooksDir) && (HOOKS_KEY(spelled) || (spelled === 'core' && flags.some((f) => ['remove-section', 'rename-section'].includes(f.name))))) return deny(HOOKS_CONFIG_REASON);
  if (writes && (key.startsWith('checkout.') || DYNAMIC.test(key))) ctx.guessOff = true; // (#845: a checkout setting written on this line may switch the remote-branch guess off)
  if (key.startsWith('alias.') && positionals.length >= 2) { ctx.gitAliases[key.slice('alias.'.length)] = positionals[1]; logAlias(ctx, `git:${key.slice('alias.'.length)}`); }
  if (writes && RISKY_CONFIG(key, String(positionals[1] ?? ''))) ctx.cfgDirty = true;
  // (see directMergeVerdict; security review of de62b36: url.<base>.insteadOf rewrites a remote's URL, include / includeIf pull in other config)
  if (writes && (DYNAMIC.test(key) || key === '' || /^(?:remote|url|include|includeif|core)\./.test(key))) ctx.ghRepoDirty = true;
  return null;
}

function trackGit(sub, args, g, ctx) {
  const { d } = g;
  if (sub === 'checkout' || sub === 'switch') { ctx.switches = (ctx.switches ?? 0) + 1; trackSwitch(sub, args, d, ctx, g); } // (#754: counted, so the walk can tell a command that switched a branch)
  else if (sub === 'branch') trackBranch(args, d, g.gitDir, ctx, g.gitDirUnknown);
  else if (sub === 'fetch') {
    // (R1-B11: a plain `git fetch [-q] [REMOTE | --all]`, never pruning (R4-B1) that a checkout right after it may rely on; any other shape of fetch leaves no mark)
    const { flags, positionals } = parseOpts(args, {});
    const plainFetch = d !== null && !g.gitDir && !g.gitDirUnknown && positionals.length <= 1 && g.configs.length === 0 && g.configEnvKeys.length === 0 && flags.every((f) => (f.short ? f.name === 'q' : ['quiet', 'all'].includes(f.name)));
    ctx.fetchMark = plainFetch ? { d, ...hereAt(ctx) } : null;
  }
  else if (sub === 'config') return trackConfig(args, ctx);
  else if (sub === 'remote' && args.some((w) => ['add', 'set-url', 'rename', 'remove', 'rm'].includes(w))) ctx.ghRepoDirty = true; // (aliases expanded: see directMergeVerdict)
  else if (sub === 'rebase') {
    // `git rebase <upstream> <branch>` checks <branch> out first
    const { positionals } = parseOpts(args, { longValue: ['onto', 'exec', 'strategy', 'strategy-option', 'whitespace'], shortValue: 'xsXC' });
    if (positionals.length >= 2) setBranch(ctx, d, DYNAMIC.test(positionals[1]) ? null : expandVars(positionals[1], ctx));
  } else if (sub === 'symbolic-ref') {
    const { positionals } = parseOpts(args, { shortValue: 'm' });
    if (positionals.length === 2 && positionals[0] === 'HEAD') setBranch(ctx, d, positionals[1]);
  } else if (sub === 'worktree' && args[0] === 'add') {
    const { flags, positionals } = parseOpts(args.slice(1), { longValue: ['reason'], shortValue: 'bB' });
    const target = joinDir(d, positionals[0], ctx);
    const named = flags.find((f) => f.short && 'bB'.includes(f.name));
    if (target === null) return;
    if (named) setBranch(ctx, target, expandVars(named.value, ctx));
    else if (flags.some((f) => !f.short && f.name === 'detach')) setBranch(ctx, target, null);
    else if (positionals[1] !== undefined) setBranch(ctx, target, DYNAMIC.test(positionals[1]) ? null : expandVars(positionals[1], ctx));
    else setBranch(ctx, target, path.basename(target));
  }
}

// the git subcommands that are builtins (git.c commands[]): an alias of the same name is ignored. Only names that are certainly builtin: one wrongly listed would skip an alias git does run (bisect, submodule, filter-branch, mergetool and the
// external scripts stay out)
const GIT_BUILTINS = new Set([
  'add', 'am', 'annotate', 'apply', 'archive', 'blame', 'branch', 'bugreport', 'bundle', 'cat-file', 'check-attr', 'check-ignore', 'check-mailmap', 'check-ref-format', 'checkout', 'checkout-index', 'cherry', 'cherry-pick', 'clean', 'clone',
  'column', 'commit', 'commit-graph', 'commit-tree', 'config', 'count-objects', 'credential', 'describe', 'diagnose', 'diff', 'diff-files', 'diff-index', 'diff-tree', 'difftool', 'fast-export', 'fast-import', 'fetch', 'fetch-pack',
  'fmt-merge-msg', 'for-each-ref', 'format-patch', 'fsck', 'gc', 'get-tar-commit-id', 'grep', 'hash-object', 'help', 'hook', 'index-pack', 'init', 'interpret-trailers', 'log', 'ls-files', 'ls-remote', 'ls-tree', 'mailinfo', 'mailsplit',
  'maintenance', 'merge', 'merge-base', 'merge-file', 'merge-index', 'merge-tree', 'mktag', 'mktree', 'mv', 'name-rev', 'notes', 'pack-objects', 'pack-refs', 'patch-id', 'prune', 'prune-packed', 'pull', 'push', 'range-diff', 'read-tree',
  'rebase', 'receive-pack', 'reflog', 'remote', 'repack', 'replace', 'rerere', 'reset', 'restore', 'rev-list', 'rev-parse', 'revert', 'rm', 'send-pack', 'shortlog', 'show', 'show-branch', 'show-ref', 'sparse-checkout', 'stage', 'stash',
  'status', 'stripspace', 'switch', 'symbolic-ref', 'tag', 'unpack-file', 'unpack-objects', 'update-index', 'update-ref', 'update-server-info', 'upload-pack', 'var', 'verify-commit', 'verify-pack', 'verify-tag', 'version', 'whatchanged',
  'worktree', 'write-tree',
]);

function checkGit(argv, env, dir, ctx, raw, level = 0) {
  const g = parseGitGlobal(argv, dir, env, ctx);
  const { sub, args } = g;
  if (sub === undefined) return null;
  // The subcommand must be written literally: `git $X origin main` (even with X=push on the line), `git "$(printf push)"`,
  // `git ${X}${Y:-sh}` — what git does is decided by a value the checks below would never see.
  if (DYNAMIC.test(sub)) return deny(RUN_TIME_SUBCOMMAND);
  // GIT_DIR assigned twice: the branch the checks read could belong to another repository than the one git acts on
  if (g.gitDirUnknown && (sub === 'push' || sub === 'send-pack' || sub === 'branch')) {
    return deny('GIT_DIR was assigned more than once on this line, so which repository this command acts on cannot be verified. Assign it once, or use -C / --git-dir.');
  }

  // aliases defined on this very line (`git config alias.p push && git p …`, `git -c alias.p=push p …`)
  const aliasConfig = g.configs.find((c) => c.key === `alias.${sub.toLowerCase()}`);
  if (ctx.aliasUnsure.has(`git:${sub.toLowerCase()}`)) return deny(`the git alias "${sub}" may have been (re)defined by a script that may or may not run, so what it expands to cannot be verified. Write the command out.`);
  // (R2-B1 R3-B1: git ignores an alias that shadows a builtin, but the git that runs may differ from GIT_BUILTINS, so such an alias is still judged and a deny of it stands; its allow is not taken, the builtin's own checks below decide.
  // The name is matched as written: `PUSH` is no builtin and does reach the alias)
  const alias = aliasConfig ? aliasConfig.value : ctx.gitAliases[sub.toLowerCase()];
  if (alias !== undefined && level < MAX_NESTING) {
    let v;
    if (alias.startsWith('!')) {
      // (#570: a `!` alias runs in a child shell: what its text changed, or may have changed, is unknown afterwards, as for any child text, see forgetChildChanges)
      const spec = markChildState(ctx);
      try {
        v = evalString(`${alias.slice(1)} ${args.map(shellQuote).join(' ')}`, g.d, ctx, level + 1);
      } finally {
        forgetChildChanges(ctx, spec);
      }
      v = v.decision === 'deny' ? v : null;
    } else {
      // (R4-B1: a builtin-named alias never runs, so what its text would change (a switch, an alias, a branch) is unknown, not recorded: forgetChildChanges)
      const spec = GIT_BUILTINS.has(sub) ? markChildState(ctx) : null;
      try {
        v = checkGit(['git', ...splitArgs(alias), ...args], env, g.d, ctx, raw, level + 1);
      } finally {
        if (spec) forgetChildChanges(ctx, spec);
      }
    }
    if (!GIT_BUILTINS.has(sub)) return v;
    if (v?.decision === 'deny') return v;
  }

  if (sub === 'push' || sub === 'send-pack') { // send-pack is push without the remote configuration
    if (/\bxargs\b/.test(raw)) return deny('`xargs git push` takes its refspecs from stdin, so it cannot be verified. Push the branch by name.');
    // config handed in through the environment (this command's prefix / `env`, or an earlier assignment or export on the line)
    // a `-c` word that expands to blanks / glob characters (or may) splits into more git arguments (`-c $KV push …`, `-c k=$V`)
    for (const c of g.configs) {
      const why = unverifiableWord(c.raw, ctx);
      if (why) return deny(why);
    }
    ctx.envCfgDirty = [...Object.keys(env), ...assignedNames(ctx)].some((k) => GIT_ENV_CONFIG.test(k));
    // cp #661: no override of core.hooksPath (-c in any key casing, --config-env, GIT_CONFIG_* env); --no-verify is refused in pushReading
    const hooksKey = g.configs.find((c) => HOOKS_KEY(c.key));
    if (hooksKey || g.configEnvKeys.some(HOOKS_KEY)) return deny(hooksPushReason(hooksKey ? '-c' : '--config-env'));
    // (#1344 #1376: a --config-env key built at run time is as unverifiable as a -c one)
    const dynamicOpt = g.configs.some((c) => DYNAMIC.test(c.key)) ? '-c' : g.configEnvKeys.some((k) => DYNAMIC.test(k)) ? '--config-env' : null;
    if (dynamicOpt) return deny(`a ${dynamicOpt} key on this push is built at run time, so whether it sets core.hooksPath (the repository\'s git hooks) cannot be verified. Write the key out.`);
    const envWhy = envHooksPathReason(env, ctx);
    if (envWhy) return deny(envWhy);
    // #706: a --config-env key is a -c config whose value (an env var's content) is unknown, so push.default there is risky whatever it holds
    return checkPush(args, g.d, g.gitDir, ctx, [...g.configs, ...g.configEnvKeys.map((key) => ({ raw: key, key, value: '$' }))]);
  }
  return trackGit(sub, args, g, ctx) ?? null;
}

// ---- gh -------------------------------------------------------------------------------------------------

// Splits `gh [-R x] <group> <verb> …` without being fooled by flags (and their values) in between.
function splitGh(args) {
  const words = [];
  for (let i = 0; i < args.length && words.length < 2; i++) {
    const t = args[i];
    if (t === '-R' || t === '--repo') { i++; continue; }
    if (t.startsWith('-')) continue;
    words.push(i);
    if (words.length === 1 && t.toLowerCase() === 'api') break;
  }
  return {
    group: words.length ? args[words[0]].toLowerCase() : undefined,
    verb: words.length > 1 ? args[words[1]].toLowerCase() : undefined,
    rest: args.filter((_, k) => !words.includes(k)),
  };
}

// null when GH_REPO was assigned twice and no -R names the repository: the labels cannot be looked up in the right one.
const repoArgsOf = (flags, env, ctx) => {
  const [repo] = flagValues(flags, ['repo'], 'R');
  if (repo) return ['-R', repo];
  const ghRepo = envVar(env, ctx, 'GH_REPO');
  if (!ghRepo.known) return null;
  return typeof ghRepo.value === 'string' && ghRepo.value ? ['-R', ghRepo.value] : [];
};

// Closing/deleting/transferring an issue that carries pipeline-pause or pipeline-rollback is the owner's call.
function checkIssueHold(num, repoArgs, dir, ctx, action) {
  if (DYNAMIC.test(num)) return deny(`the issue number "${num}" is built at run time, so whether it carries pipeline-pause or pipeline-rollback cannot be verified. Name the issue number.`);
  let labels;
  checkDeadline(ctx.budget);
  try {
    // no -R / GH_REPO: the repository is the directory's — unknown after a cd that may not have run
    if (dir === null && !(repoArgs && repoArgs.length)) throw new Error('cannot tell which directory (so which repository) this runs in; name it with -R owner/repo');
    labels = ctx.issueLabels(num, repoArgs, dir ?? ctx.cwd, { leftMs: leftOf(ctx) });
    if (!Array.isArray(labels)) throw new Error('unexpected lookup result');
  } catch (err) {
    return deny(`could not verify issue labels for ${num} (${err?.message ?? err}); refusing to ${action} it without knowing whether it carries pipeline-pause or pipeline-rollback.`);
  }
  const hit = labels.map((l) => String(l).trim().toLowerCase()).find((l) => HOLD_LABELS.includes(l));
  return hit ? deny(`issue ${num} carries ${hit}; only the owner may ${action} it. ${OWNER_ONLY}`) : null;
}

// Field values and --input bodies of a `gh api` call. `unknown` means part of the body cannot be read here.
// `fields` are the key=value pairs; `queries` are the graphql documents found in `query=` fields or JSON inputs.
function gatherBody(flags, dir, ctx) {
  let text = '';
  let unknown = false;
  let hasInput = false; // an --input flag is on the line (whatever its file holds)
  let inputUnknown = false; // an --input body cannot be read (stdin or an unreadable file): unlike `unknown`, a -F @file field does not set it
  const fields = [];
  const queries = [];
  const files = []; // every file the request body is read from (--input F, -F key=@F), as written
  let writeUnknown = false; // the last fromFile read a file an earlier command on the line rewrites with a text that cannot be worked out (the disk text is stale)
  const inputs = []; // the texts each --input file may hold, one list per file (every one is a request body of its own)
  // The texts a body file may hold when the request is sent: its text now, or (#663) every text an earlier command on the line may put there
  // (a case apiReviewMarkerVerdict refuses when they cannot be worked out: the old read stays, and its check of the write runs after).
  const fromFile = (p) => {
    files.push(p);
    writeUnknown = false;
    const named = dir !== null && !/^~|[*?[\]{}]/.test(p) && !DYNAMIC.test(p);
    const built = named ? earlierWrittenTexts(ctx, path.resolve(dir, p)) : undefined;
    if (Array.isArray(built)) {
      for (const t of built) text += `\n${t}`;
      return built;
    }
    if (built === null) writeUnknown = true;
    if (dir !== null) countScript(ctx.budget); // a file read like any other (its size is up to 1 MB), so it is counted
    const t = dir === null ? null : ctx.readText(path.resolve(dir, p));
    if (typeof t === 'string') { text += `\n${t}`; return [t]; }
    unknown = true;
    return null;
  };
  for (const f of flags) {
    if (f.value === null) continue;
    const typed = f.short ? f.name === 'F' : f.name === 'field';
    const raw = f.short ? f.name === 'f' : f.name === 'raw-field';
    if (typed || raw) {
      text += `\n${f.value}`;
      const eq = f.value.indexOf('=');
      const key = eq < 0 ? f.value : f.value.slice(0, eq);
      let value = eq < 0 ? '' : f.value.slice(eq + 1);
      const at = typed ? /^@(.+)$/.exec(value) : null;
      if (at?.[1] === '-') { unknown = true; writeUnknown = false; } // (`@-` is gh's stdin, never a file named `-`)
      const read = at ? (at[1] === '-' ? null : fromFile(at[1])) : undefined;
      const unreadable = at !== null && (read === null || writeUnknown); // (stdin, an unreadable file or a stale one: the field's text is not known)
      const values = at ? (read ?? ['']) : [value];
      for (const v of values) {
        fields.push({ key, value: v, written: f.value, unreadable }); // (written: the flag as on the line, before any @file was read)
        if (key === 'query') queries.push(v);
      }
    } else if (!f.short && f.name === 'input') {
      hasInput = true;
      if (f.value === '-') { unknown = true; inputUnknown = true; text += `\n${ctx.fullText}`; continue; }
      const read = fromFile(f.value);
      if (read === null || writeUnknown) inputUnknown = true;
      const candidates = read ?? [];
      if (candidates.length) inputs.push(candidates);
      for (const t of candidates) {
        try {
          const j = JSON.parse(t);
          for (const o of Array.isArray(j) ? j : [j]) if (o && typeof o.query === 'string') queries.push(o.query);
          for (const [k, v] of Object.entries(Array.isArray(j) ? {} : (j && typeof j === 'object' ? j : {}))) if (typeof v === 'string') fields.push({ key: k, value: v, input: true });
        } catch { queries.push(t); }
      }
    }
  }
  return { text, unknown, inputUnknown, fields, queries, files, inputs, hasInput };
}

// ---- graphql mutation allowlist ---------------------------------------------------------------------------

// Comments and string literals removed, so braces/parens inside them cannot confuse the scanner.
const stripGraphql = (q) => q.replace(/"""[\s\S]*?"""/g, '""').replace(/"(?:\\.|[^"\\\n])*"/g, '""').replace(/#[^\n]*/g, '');

// Root field names of every `mutation` operation in a graphql document; null when the document cannot be understood.
function graphqlMutations(query) {
  const toks = stripGraphql(query).match(/\.\.\.|[A-Za-z_][A-Za-z0-9_]*|[{}()[\]:!=@$|&]|[^\s{}()[\]:!=@$|&,]+/g) ?? [];
  const names = [];
  let i = 0;
  const skipBalanced = (open, close) => {
    let depth = 0;
    for (; i < toks.length; i++) {
      if (toks[i] === open) depth++;
      else if (toks[i] === close && --depth === 0) { i++; return true; }
    }
    return false;
  };
  while (i < toks.length) {
    const t = toks[i];
    if (t === '(') { if (!skipBalanced('(', ')')) return null; continue; }
    if (t === '{') { if (!skipBalanced('{', '}')) return null; continue; }
    if (t !== 'mutation') { i++; continue; }
    i++;
    while (i < toks.length && toks[i] !== '{') {
      if (toks[i] === '(') { if (!skipBalanced('(', ')')) return null; } else i++; // operation name, variable definitions
    }
    if (i >= toks.length) return null;
    let depth = 0;
    for (; i < toks.length; i++) {
      const x = toks[i];
      if (x === '{' || x === '(' || x === '[') depth++;
      else if (x === '}' || x === ')' || x === ']') { if (--depth === 0) { i++; break; } }
      else if (depth === 1) {
        if (x === '...') return null; // fragment spread / inline fragment at the root: cannot tell what runs
        if (/^[A-Za-z_]/.test(x) && toks[i - 1] !== '@' && toks[i + 1] !== ':') names.push(x);
      }
    }
    if (depth !== 0) return null;
  }
  return names;
}

function checkGraphql(body, dir = null, ctx = null) {
  for (const q of body.queries) {
    if (/^\s*(\$\(|`|\$\{?[A-Za-z_])/.test(q)) return deny('the graphql query is built at run time, so it cannot be verified. Pass the query text directly.');
    const names = graphqlMutations(q);
    if (names === null) return deny('the graphql query contains a mutation that cannot be parsed, so it cannot be verified.');
    const queued = names.find((n) => QUEUE_MUTATIONS.has(n));
    if (queued) return deny(`the graphql mutation ${queued} is refused: it names the PR by a node id, so its repository, its head and the owner's "merge" cannot be checked. Queue or merge a PR with \`P merge --pr N\` (it pins the approved head).`);
    const bad = names.find((n) => !GRAPHQL_ALLOWED_MUTATIONS.has(n));
    if (bad) return deny(`the graphql mutation ${bad} is not on the allowed list (${[...GRAPHQL_ALLOWED_MUTATIONS].join(', ')}). ${OWNER_ONLY}`);
  }
  if (body.unknown) return deny('cannot verify the graphql body (--input - / unreadable file).');
  return null;
}

// ---- gh api -----------------------------------------------------------------------------------------------

// Canonical form of an endpoint, so every rule anchored on `repos/{owner}/{repo}/...` sees what GitHub would route:
// URL host, query and fragment dropped; percent-escapes decoded; repeated slashes collapsed; `.` / `..` segments
// resolved; and the numeric alias `repositories/{id}/...` (GitHub serves the same resources there) rewritten to
// `repos/{repository-id}/{id}/...`. The `{...}` owner is a placeholder (like gh's own `{owner}`), so callers that
// need a real owner/name fall back to the current repository instead of passing a bogus `-R`.
function normaliseEndpoint(raw) {
  const e = safeDecode(String(raw ?? '').trim().replace(/^https?:\/\/[^/]+\/(?:api\/v3\/)?/i, '').replace(/[?#].*$/, ''));
  const segs = [];
  for (const s of e.split('/')) {
    if (s === '' || s === '.') continue;
    if (s === '..') segs.pop();
    else segs.push(s);
  }
  if (segs.length >= 2 && segs[0].toLowerCase() === 'repositories') segs.splice(0, 2, 'repos', '{repository-id}', segs[1]);
  return segs.join('/');
}

function checkApi(rest, env, dir, ctx) {
  const { flags, positionals } = parseOpts(rest, { longValue: API_LONG_VALUE, shortValue: 'XfFHqtp' });
  const explicit = flagValues(flags, ['method'], 'X').map((m) => m.toUpperCase());
  const hasBody = flags.some((f) => (f.short ? 'fF'.includes(f.name) : ['field', 'raw-field', 'input'].includes(f.name)));
  // (security review of eb10860: gh takes the LAST -X / --method, so `-X POST -X DELETE` deletes; the first non-GET one was read before)
  const method = explicit.length ? explicit[explicit.length - 1] : (hasBody ? 'POST' : 'GET');
  if (method === 'GET') return null;
  const ep = normaliseEndpoint(positionals[0]);
  const p = `/${ep}`;

  // -- published rules: protection, rulesets, repo settings, access, Actions permissions
  if (/\/branches\/.+\/protection/i.test(p)) return deny(`${method} to branch protection is blocked. ${OWNER_ONLY}`);
  if (/\/branches\/[^/]+\/rename$/i.test(p)) return deny(`renaming a branch through the API is blocked. ${OWNER_ONLY}`);
  if (/\/rulesets/i.test(p)) return deny(`${method} to rulesets is blocked. ${OWNER_ONLY}`);
  if (/^repos\/[^/]+\/[^/]+$/i.test(ep)) return deny(`${method} to repository settings is blocked. ${OWNER_ONLY}`);
  if (/\/collaborators/i.test(p)) return deny(`${method} to collaborators is blocked. ${OWNER_ONLY}`);
  if (/\/actions\/permissions/i.test(p)) return deny(`${method} to Actions permissions is blocked. ${OWNER_ONLY}`);
  // -- (Phase 3b, Fable attacker pass) editing or deleting an existing comment: see COMMENT_EDIT_DENIED
  if (/^repos\/[^/]+\/[^/]+\/(?:issues|pulls)\/comments\/[^/]+$/i.test(ep)) return deny(COMMENT_EDIT_DENIED); // (any method but GET, returned above)

  const body = gatherBody(flags, dir, ctx);
  const haystack = safeDecode(`${rest.join('\n')}\n${body.text}`);
  // -- the review-complete marker, in any write (a comment, an edit of one, a review, an issue body): see reviewMarkerVerdict
  const marker = apiReviewMarkerVerdict(ep, positionals[0], haystack, body, dir, ctx);
  if (marker) return marker;
  const approval = mentionsAny(haystack, APPROVAL_LABELS);
  const guard = mentionsAny(haystack, GUARD_LABELS);
  const dynamicLabel = body.fields.some((f) => /^(labels(\[\])?|name|new_name)$/.test(f.key) && DYNAMIC.test(f.value));

  // -- labels: adding approval labels, removing/renaming guard labels, replacing or clearing a whole set
  if (/\/labels(\/|$)/i.test(p)) {
    if (dynamicLabel) return deny('the label set dynamically ($VAR / $(...)) cannot be verified. Name the label.');
    if (approval && method !== 'DELETE') return deny(`adding or editing an approval label (${APPROVAL_LABELS.join(', ')}) through the API is blocked. ${OWNER_ONLY}`);
    if (guard && ['DELETE', 'PATCH', 'PUT'].includes(method)) return deny(`removing or renaming a guard label (${GUARD_LABELS.join(', ')}) through the API is blocked. ${OWNER_ONLY}`);
    if (/^repos\/[^/]+\/[^/]+\/(issues|pulls)\/[^/]+\/labels$/i.test(ep)) {
      if (method === 'PUT' || method === 'DELETE') return deny('replacing or clearing all labels of an issue/PR can drop guard labels. Add or remove single labels with `gh pr edit`.');
      if (body.unknown) return deny('cannot verify the labels in the request body (--input - / unreadable file); use `gh pr edit --add-label` instead.');
    }
  }

  // -- the issue/PR object itself: labels and state live there too
  const issue = /^repos\/([^/]+)\/([^/]+)\/issues\/([^/]+)$/i.exec(ep);
  if (issue) {
    if (approval) return deny(`setting an approval label through the issue API is blocked. ${OWNER_ONLY}`);
    if (/\blabels\b/i.test(body.text)) return deny('setting `labels` through the issue API replaces the whole label set and can drop guard labels. Use `gh pr edit --add-label`.');
    if (body.unknown) return deny('cannot verify the request body (--input - / unreadable file); use `gh issue edit` instead.');
    if (/state["']?\s*[=:]\s*["']?closed/i.test(body.text)) {
      const placeholder = /[{}:]/.test(issue[1] + issue[2]);
      return checkIssueHold(issue[3], placeholder ? [] : ['-R', `${issue[1]}/${issue[2]}`], dir, ctx, 'close');
    }
  }

  // -- committing straight to a branch: only an explicit non-main branch is acceptable
  if (/\/contents\//i.test(p)) {
    // (each text an --input file may hold is a request of its own: every one must name the branch, not one of them for all)
    const branchIn = (t) => {
      try { const j = JSON.parse(t); return typeof j?.branch === 'string' ? j.branch : undefined; } catch { return /"branch"\s*:\s*"([^"]*)"/.exec(t)?.[1]; }
    };
    const flagged = body.fields.filter((f) => f.key === 'branch' && !f.input).map((f) => f.value);
    const sent = body.inputs.flat().filter((t) => t.trim() !== ''); // (an empty text is the file failing to be written: gh sends no request from it)
    // (with --input gh sends the file as the body and moves -f/-F fields to the query string: only the files name the branch then)
    // (an --input whose text is unknown (stdin, an unreadable file) or empty hides the body that picks the branch: never fall back to the fields then)
    // (with a readable --input the unreadable -F @file fields are query-string params: only the body's own uncertainty counts, #1353)
    if (body.hasInput && (body.inputUnknown || !sent.length)) {
      return deny(`${method} to the contents API with --input from stdin or an unreadable/empty file: the body picks the branch and cannot be verified. Write the request to a file first and name a non-main branch in it.`);
    }
    // (no --input: a branch field read from stdin or an unreadable / rewritten file is the branch itself, and its text is not known)
    if (!body.hasInput && body.fields.some((f) => f.key === 'branch' && !f.input && f.unreadable)) {
      return deny(`${method} to the contents API with a branch field read from stdin or an unreadable file: the branch cannot be verified. Name a non-main branch with -f branch=agent/<slug>, or use git.`);
    }
    const named = body.hasInput ? sent.map(branchIn) : flagged.length ? flagged : [/"branch"\s*:\s*"([^"]*)"/.exec(body.text)?.[1]];
    if (named.some((n) => n === undefined || DYNAMIC.test(n) || isProtectedBranch(stripHeads(n)))) {
      return deny(`${method} to the contents API commits straight to a branch (the default branch unless \`branch=\` names another). Name a non-main branch with -f branch=agent/<slug>, or use git.`);
    }
  }

  // -- commit statuses and check runs: an agent posting its own `Hard-stop scan` / `Test integrity` / `pipeline-approval: *` status
  //    would forge the guard's verdict or an approval receipt. Only the pipeline-guards workflow writes them.
  if (/^repos\/[^/]+\/[^/]+\/statuses\/[^/]+$/i.test(ep)) return deny(`${method} to the commit statuses API is blocked: the guard statuses and approval receipts are written only by the pipeline-guards workflow. ${OWNER_ONLY}`);
  if (/^repos\/[^/]+\/[^/]+\/check-(runs|suites)(\/|$)/i.test(ep)) return deny(`${method} to the checks API is blocked: check results are written only by CI. ${OWNER_ONLY}`);

  // -- merging or moving main without going through the merge gate
  if (method === 'PUT' && /^repos\/[^/]+\/[^/]+\/pulls\/\d+\/merge$/i.test(ep)) return deny(`merging through the API bypasses the merge gate, like --admin. ${OWNER_ONLY}`);
  if (method === 'POST' && /\/merges$/i.test(p)) return deny(`merging branches through the API can move main without a PR. ${OWNER_ONLY}`);
  if (/\/git\/refs\/heads\/(main|master)$/i.test(p)) return deny(`${method} to the main/master ref is a push to main. It is blocked.`);
  if (method === 'POST' && /\/git\/refs$/i.test(p) && /refs\/heads\/(main|master)\b/i.test(haystack)) return deny('creating the main/master ref through the API is blocked.');

  if (/^graphql$/i.test(ep)) return checkGraphql(body, dir, ctx);
  return null;
}

// ---- #58: direct merges in an owner_approval: chat repo ----------------------------------------------------------------
// Why: P merge checks the owner's recorded "merge" (hooks/lib/owner-go.mjs) before it merges an owner item, but a plain
// `gh pr merge`, the repo's own merge command or auto-merge through the API skipped P merge entirely (Codex design review of #58,
// verified). In a chat repo each of them now needs the owner's "merge" naming that PR in this session. P merge runs the merge
// command as its own child process, which the guard never sees, so low-risk PRs still merge on their own through P merge.
// Without the owner-go wiring (tests, older callers) nothing here applies.
function ownerGoMode(dir, ctx) {
  if (!ctx?.ownerGo) return 'none';
  if (dir === null) return 'chat'; // (which repository is unknown)
  checkDeadline(ctx.budget);
  try {
    return ctx.ownerGo.mode(dir, { leftMs: leftOf(ctx) });
  } catch (err) {
    if (err instanceof GuardLimit) throw err; // (a lookup that ran out of time: the evaluation is refused)
    return 'chat'; // (a pipeline.yml that cannot be read)
  }
}
const prNumberOf = (w) => {
  const m = /^#?(\d{1,7})$/.exec(String(w ?? '')) ?? /\/pull\/(\d{1,7})(?:[/?#]|$)/.exec(String(w ?? ''));
  return m ? Number(m[1]) : null;
};
// owner/name of a repository as gh takes it ([HOST/]OWNER/REPO, a URL, a PR URL), or null when the text is not one.
// (security review of 26cfb30: the owner's "merge" names owner/name on github.com, so a host other than github.com — a GitHub
// Enterprise server, a mirror — names another repository with the same owner/name: null, which refuses the merge)
const repoSlugOf = (v) => {
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/([^/]+)\/|([^/\s]+\.[^/\s]+)\/)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/pull\/\d+[^\s]*)?\/?$/i.exec(String(v ?? '').trim());
  if (!m || DYNAMIC.test(String(v))) return null;
  const host = m[1] ?? m[2];
  return host === undefined || host.toLowerCase() === 'github.com' ? `${m[3]}/${m[4]}` : null;
};
// The value a variable that selects gh's repository (GH_REPO, GH_HOST) has for this command: this command's prefix, an assignment
// earlier on the line that surely ran, or the hook's own environment, unless an `env -u NAME` / `env -i` / `env -` in front of the
// command took it out (envUnset). undefined when unset; null when it cannot be known.
function ghEnvValue(env, ctx, name, unset = envUnset(env, name)) {
  if (unset === true) return undefined;
  if (unset === null) return null;
  if (Object.hasOwn(env, name)) return env[name];
  if (unsureVar(ctx, name)) return null;
  if (Object.hasOwn(ctx.vars, name)) return ctx.vars[name];
  return ctx.env?.[name];
}
// (security review of de62b36) a line that names a git config file may write it (a redirect, a program): the remotes read before it may not hold
const GIT_CONFIG_FILE = /(?:^|[\s/'"=])(?:\.git\/config|\.gitconfig|gitconfig|\.config\/git\/)/i;
const GH_CONFIG_NAMES = ['GH_CONFIG_DIR', 'XDG_CONFIG_HOME', 'APPDATA', 'AppData', 'HOME'];
// (Fable attacker pass) and the git environment gh reads the checkout's remotes and gh-resolved through: another repository (GIT_DIR …)
// or injected config (GIT_CONFIG_COUNT/KEY_n/VALUE_n …)
const GH_GIT_NAMES = /^(?:GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_CEILING_DIRECTORIES|GIT_DISCOVERY_ACROSS_FILESYSTEM|GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS|GLOBAL|SYSTEM|NOSYSTEM))$/i;
// Phase 3b: the repository a GH_REPO points gh at: undefined when none is set (or it is empty), null when it is set to something
// that cannot be read. Also null whenever GH_HOST is (or may be) set to a host other than github.com: gh then reads -R owner/name,
// GH_REPO and the checkout's remotes on that host, and the owner's "merge" names a repository on github.com.
// `envOf`: the command whose `env` wrappers may have removed either variable (when `env` holds only values already in ctx.vars).
// (security review of fe5a82d: gh reads its hosts — the default one too — from its config directory: GH_CONFIG_DIR, else XDG_CONFIG_HOME/gh,
// else %AppData%/GitHub CLI on Windows, else ~/.config/gh. A line that points gh at another one (sets, changes or removes any of these)
// may leave a sole logged-in enterprise host as the default: null, as for GH_HOST.)
function ghRepoEnvSlug(env, ctx, envOf = env) {
  const gitNames = [...Object.keys(env), ...Object.keys(ctx.vars ?? {}), ...(ctx.unsureVars ?? []), ...(ctx.tainted ?? [])].filter((n) => GH_GIT_NAMES.test(n));
  for (const name of new Set([...GH_CONFIG_NAMES, ...gitNames])) {
    const v = ghEnvValue(env, ctx, name, envUnset(envOf, name));
    if (v === null || (v ?? '') !== (ctx.env?.[name] ?? '')) return null;
  }
  const host = ghEnvValue(env, ctx, 'GH_HOST', envUnset(envOf, 'GH_HOST'));
  if (host === null || (typeof host === 'string' && host !== '' && host.trim().toLowerCase() !== 'github.com')) return null;
  const value = ghEnvValue(env, ctx, 'GH_REPO', envUnset(envOf, 'GH_REPO'));
  if (value === null) return null;
  return typeof value === 'string' && value !== '' ? repoSlugOf(value) : undefined;
}
// `elsewhere`: the command names another repository (-R, a PR URL), whose mode is unknown here: judged as a chat repo.
// `head`: the head the command pins (gh: --match-head-commit; the repo command: the flag before its {sha}); a merge that pins no full
// head could land a later push the owner never saw, so it is refused, and the owner's "merge" must be for exactly that head.
// `named` (Phase 3b): the repository the command itself names (-R, a PR URL, GH_REPO), null when it names one that cannot be read
// (built at run time, or two that differ), undefined when it names none: then the checkout's (ownerGo.repoOf: its remotes, when they
// name one repository). The owner's "merge" names its repository (the request's `· repo owner/name`), and must name this one.
function directMergeVerdict(pr, head, dir, ctx, what, elsewhere = false, pinFlag = '--match-head-commit', named = undefined) {
  if (!ctx?.ownerGo) return null;
  if (!elsewhere && ownerGoMode(dir, ctx) !== 'chat') return null;
  // (Fable attacker pass: a remote changed earlier on the line, or gh's default repository set, points gh at a repository the remotes
  // read before the line never named: `git remote set-url …`, `git config remote.….gh-resolved …`, `gh repo set-default …`)
  if (ctx.ghRepoDirty || GIT_CONFIG_FILE.test(String(ctx.fullText ?? ''))) named = null;
  const where = elsewhere ? 'a merge named by -R, a PR URL or GH_REPO (its repository may need the owner)' : 'in this repository (owner_approval: chat) a merge';
  const via = `Merge through \`P merge --pr ${pr ?? 'N'}\` (it merges a low-risk PR itself), or show the request (Head and 🔀 lines) and wait for the owner to type "merge".`;
  if (pr === null) return deny(`${what} without a literal PR number: ${where} needs the owner's "merge" for that PR and head. Name the PR number (run from the repository), or ${via[0].toLowerCase()}${via.slice(1)}`);
  if (!pinFlag) return deny(`${what} #${pr}: ${where} needs the owner's "merge" for the head it lands, and this merge command pins no head. ${via}`);
  if (!/^[0-9a-f]{40}$/.test(String(head ?? ''))) return deny(`${what} #${pr}: ${where} must pin the head the owner said "merge" for: add \`${pinFlag} <full 40-character head>\`. ${via}`);
  let repo = named;
  if (repo === undefined) {
    checkDeadline(ctx.budget);
    try { repo = dir === null ? null : ctx.ownerGo.repoOf(dir, { leftMs: leftOf(ctx) }) ?? null; } catch { repo = null; }
  }
  if (!repo) return deny(`${what} #${pr}: which repository it merges in cannot be told (the checkout's remotes name none, several or one off github.com; -R / a PR URL / GH_REPO is built at run time, disagrees or names a host other than github.com; or GH_HOST is set, or the line moves gh's config directory: GH_CONFIG_DIR, XDG_CONFIG_HOME, APPDATA, HOME, or its git: GIT_DIR, GIT_CONFIG_*; or changes the remotes or gh's default repository), and the owner's "merge" names its repository. Name it with -R owner/name, or ${via[0].toLowerCase()}${via.slice(1)}`);
  let ok = false;
  try {
    ok = ctx.ownerGo.approvedHead(pr, head, repo) === true;
  } catch { /* unreadable records: not approved */ }
  if (ok) return null;
  return deny(`${what} #${pr}: ${where} needs the owner's "merge" for ${repo} #${pr} at head ${head.slice(0, 12)} in this session, and none is recorded (the request names it: \`Head ${head.slice(0, 12)} · items … · repo ${repo}\`). ${via}`);
}
// (the package-manager argv reading -- PM_RUN_ALIASES, canonPm, pmScriptOf ... -- lives in package-scripts.mjs: the two guards open package scripts with it too)
// The repo's own merge command (pipeline.yml merge.command, e.g. `npm run merge -- {pr} --expect-head {sha}`) typed by hand. A `gh …`
// command is judged as gh.
// Why (#58 round 4, strict shape): when the template is a package script, the guard does not try to recognise every package runner (npm / yarn /
// pnpm / bun, wrappers, `run-script`, `--prefix` / `-C` / `--cwd` / workspaces, words before `--` that npm forwards …). Only the template's exact
// spelling — its own words, then the PR and the pin after them, with nothing in between — is approvable (read as before: PR and head against the
// owner-go record). Any other command that may run that script is refused in a chat repo with the canonical form named. A manager option that
// moves the target directory is judged as a chat repo whatever the current directory is.
const pmName = (w) => baseName(String(w ?? '')).replace(/@[^@/]*$/, '').toLowerCase();
const isPmWord = (w) => Object.hasOwn(PM_RUN_ALIASES, pmName(w));
const MOVES_DIR = /^(?:--prefix|--cwd|--dir|--workdir|--workspaces?|--filter|--filter-prod|--include-workspace-root|--userconfig|--globalconfig|--global|--location|-w|-ws|-C|-F|-g)(?:=.*)?$|^-[CwF]./;
// (a package-manager setting the line gives — `npm_config_prefix=/chat npm run merge …`, `export npm_config_…`, `env YARN_…` — may move it the same way: npm reads
// npm_config_* like its options, whatever the case. Fails closed on any such name; the guard's variables hold only what the line sets.)
const pmSettingOnLine = (ctx) => [...Object.keys(ctx.vars ?? {}), ...(ctx.unsureVars ?? []), ...(ctx.tainted ?? [])].some((k) => /^(?:npm_config_|yarn_|pnpm_|bun_|berry_|init_cwd$|npm_package_json$)/i.test(k)); // (#81 t9: and INIT_CWD / npm_package_json, which name the project a script call starts from)
function pmScriptRefusal(prefix, shaFlag, raw, dir, ctx) {
  const script = pmScriptOf(prefix);
  const end = raw.indexOf('--');
  const before = raw.slice(1, end < 0 ? undefined : end);
  // (the manager, or a wrapper — npx / pnpx / bunx / corepack / exec / dlx … — that runs one, with the script's name on the line or a word built at run time before `--`)
  const same = isPmWord(raw[0]);
  const wrapped = (same || PM_WRAPPERS.has(pmName(raw[0]))) && raw.some((w) => PM_WRAPPERS.has(String(w).toLowerCase())) && raw.some(isPmWord);
  const mayRun = ((same && (before.includes(script) || before.some((w) => DYNAMIC.test(w)))) || (wrapped && raw.includes(script))) && !pmCannotRunScript(raw);
  if (!mayRun) return undefined;
  const moved = before.some((w) => MOVES_DIR.test(w) || w === 'workspace') || pmSettingOnLine(ctx);
  if (!moved && ownerGoMode(dir, ctx) !== 'chat') return null;
  const canon = `${prefix.join(' ')} <PR>${shaFlag ? ` ${shaFlag} <full 40-character head>` : ''}`;
  return deny(`\`${raw.join(' ').slice(0, 120)}\` may run the merge script \`${script}\`, and ${moved ? 'a manager option moves its target directory, so it is judged as a chat repository' : 'in this repository (owner_approval: chat)'} a merge needs the owner's "merge" for that PR and head. Only the exact form \`${canon}\` is checked against the owner's record (nothing between the script name and \`--\`, no manager options, no wrapper). Use it, or merge through \`P merge --pr N\` (it merges a low-risk PR itself).`);
}
function repoMergeCommandVerdict(argv, dir, ctx, cmdEnv = {}) {
  if (!ctx?.ownerGo) return null;
  // (an unknown directory is judged by the session's own; a pipeline.yml that cannot be read leaves `npm run merge` as the guess, as the mode of an unreadable one is chat)
  let templates = [];
  checkDeadline(ctx.budget);
  try {
    templates = ctx.ownerGo.mergeTemplates(dir ?? ctx.cwd, { leftMs: leftOf(ctx) }) ?? [];
  } catch (err) {
    if (err instanceof GuardLimit) throw err; // (no time left, or a read cut off by its timeout: the repo's own merge command is unknown, so the evaluation is refused, not guessed)
    templates = [{ prefix: ['npm', 'run', 'merge', '--'], shaFlag: null }];
  }
  const raw = argv.map((a) => expandVars(a, ctx));
  const usable = templates.filter((t) => Array.isArray(t.prefix) && t.prefix.length && baseName(t.prefix[0]) !== 'gh');
  // Package-script templates: the canonical shape of any of them is approvable; anything else that may run a template's script is refused.
  const scripts = usable.filter((t) => pmScriptOf(t.prefix));
  for (const { prefix, shaFlag } of scripts) {
    if (pmSettingOnLine(ctx)) break; // (judged below as a moved target)
    if (raw.length < prefix.length || baseName(raw[0]) !== baseName(prefix[0]) || !prefix.every((w, i) => i === 0 || raw[i] === w)) continue;
    // (npm keeps every option written before `--` for itself: a template without `--` hands the script no option)
    const tail = raw.slice(prefix.length);
    const given = baseName(prefix[0]) === 'npm' && !prefix.includes('--') ? tail.filter((w) => !w.startsWith('-')) : tail;
    let head = null;
    if (shaFlag) {
      // (exactly one head flag: with two, which one the script honours is unknown)
      const vals = given.flatMap((w, j, all) => (w === shaFlag ? [all[j + 1]] : w.startsWith(`${shaFlag}=`) ? [w.slice(shaFlag.length + 1)] : []));
      head = vals.length === 1 ? vals[0] ?? null : null;
    }
    return directMergeVerdict(prNumberOf(given[0]), head, dir, ctx, `\`${prefix.join(' ')}\``, false, shaFlag, ghRepoEnvSlug({}, ctx, cmdEnv));
  }
  for (const { prefix, shaFlag } of scripts) {
    const v = pmScriptRefusal(prefix, shaFlag, raw, dir, ctx);
    if (v !== undefined) return v;
  }
  for (const { prefix, shaFlag } of usable) {
    if (pmScriptOf(prefix)) continue;
    const plain = raw.filter((w) => w !== '--');
    const p = prefix.filter((w) => w !== '--');
    if (plain.length < p.length || baseName(plain[0]) !== baseName(p[0]) || !p.slice(1).every((w, i) => plain[i + 1] === w)) continue;
    let head = null;
    if (shaFlag) {
      const vals = plain.flatMap((w, j, all) => (w === shaFlag ? [all[j + 1]] : w.startsWith(`${shaFlag}=`) ? [w.slice(shaFlag.length + 1)] : []));
      head = vals.length === 1 ? vals[0] ?? null : null;
    }
    return directMergeVerdict(prNumberOf(plain[p.length]), head, dir, ctx, `\`${prefix.join(' ')}\``, false, shaFlag, ghRepoEnvSlug({}, ctx, cmdEnv));
  }
  return null;
}

// ---- the review-complete marker (Phase 3a) ----------------------------------------------------------------------------------
// Why: the pipeline-guards workflow turns the latest review-complete comment of the owner (lib/review-marker.mjs) into the
// `Cross-model review` status, and the owner's token is the agent's token. So a comment carrying the marker must only come from
// `pipeline review-complete`, which checks that a clean, current review exists first and posts from its own process (which
// this guard never sees). Every gh route that writes text an agent can see is refused when that text holds the marker: the
// words of the command (--body, --comment, --title …), a --body-file / -F file, and gh api fields and --input files
// (checkApi). The marker is matched without its comment delimiters or version, case-insensitively. Residual (as for labels): a
// body piped in on stdin from a file, or a client of the agent's own, is not seen; nor is a body file that a process started by
// an EARLIER command (a background job) rewrites between this check and gh reading it (Fable attacker pass): the hook judges one
// command line, not what else is running. The local review state itself (.review/state.json, which review-complete trusts) is
// protected by the files guard (files-policy.mjs, REVIEW_FILE_SRC).
// Phase 3b: the triage comment's markers are refused the same way. `pipeline state show --pr N` rebuilds (or, when they disagree,
// replaces) .review/state.json from the newest triage comment of the viewer, which is the agent's own login, so a hand-posted one
// would become a review state the files guard never saw written. Only `pipeline comment --pr N --kind triage` posts it, from its
// own process. (TRIAGE_MARKER_TEXT / STATE_MARKER_TEXT: lib/render.mjs MARKERS.triage and lib/state.mjs encodeForComment, kept in
// step by test/guard-git-review-marker.test.mjs.)
export const TRIAGE_MARKER_TEXT = 'claude-pipeline:triage';
export const STATE_MARKER_TEXT = 'claude-pipeline:state:';
// Phase 3b: and every other marker the pipeline's own commands write, which readers trust as the pipeline's word because the viewer
// (the agent's login) posted it: the summary comment and its run record (`P merge` reads from it whether a run was resumed, and so
// whether the owner's approval of the head is needed), its status block, the needs-human / blocked / awaiting-review comments, run
// events (prod-before, rollback intent and result: prod-watch and resume read them) and the follow-up issue stamp (a forged one
// suppresses filing). Only `P summary` / `P checkpoint`, `P comment`, the run-event writers and `P followups create` post them.
// (Kept in step with lib/render.mjs MARKERS, lib/run-record.mjs, lib/run-events.mjs and commands/followups.mjs by
// test/guard-git-review-marker.test.mjs.)
export const RUN_MARKER_TEXTS = Object.freeze(['claude-pipeline:summary', 'claude-pipeline:needs-human', 'claude-pipeline:blocked',
  'claude-pipeline:awaiting-review', 'claude-pipeline:record:', 'claude-pipeline:status:', 'claude-pipeline:event:', 'claude-pipeline:event-data:',
  'claude-pipeline:followup']);
const POSTED_MARKERS = [REVIEW_MARKER_TEXT, TRIAGE_MARKER_TEXT, STATE_MARKER_TEXT, ...RUN_MARKER_TEXTS];
const REVIEW_MARKER_RE = new RegExp(POSTED_MARKERS.map(escapeRe).join('|'), 'i');
const mentionsReviewMarker = (text) => REVIEW_MARKER_RE.test(String(text ?? '')) || REVIEW_MARKER_RE.test(safeDecode(String(text ?? '')));
const REVIEW_MARKER_DENIED = `the text carries a marker only the pipeline posts: the review-complete marker (${REVIEW_MARKER_TEXT}) comes only from \`pipeline review-complete --pr N\`, which checks that a clean review covers the current content first; the triage and review-state markers (${TRIAGE_MARKER_TEXT}, ${STATE_MARKER_TEXT}) only from \`pipeline comment --pr N --kind triage\`, which renders the local review state; the run's own markers (summary, record, status, needs-human, blocked, awaiting-review, event, followup) only from the pipeline commands that write them (summary / checkpoint, comment, followups create). Run those instead.`;
// gh commands that post or edit text on a PR or issue (where the workflow reads the comments), by group and verb.
const TEXT_VERBS = { pr: ['comment', 'create', 'edit', 'review', 'close', 'merge'], issue: ['comment', 'create', 'edit', 'close'] };
// gh's short flags for those verbs (gh 2.x): text = value is posted text or a body file; value = other value-taking; bool = switches.
// -e / -T (editor, template) are refused before this table is read. -R (--repo) is global.
const SHORT_FLAGS = {
  'pr comment': { text: 'bF', value: 'R', bool: 'w' },
  'pr create': { text: 'btF', value: 'RBHalmpr', bool: 'dfw' },
  'pr edit': { text: 'btF', value: 'RBm', bool: '' },
  'pr review': { text: 'bF', value: 'R', bool: 'acr' },
  'pr close': { text: 'c', value: 'R', bool: 'd' },
  'pr merge': { text: 'btF', value: 'RA', bool: 'dmrs' },
  'issue comment': { text: 'bF', value: 'R', bool: 'w' },
  'issue create': { text: 'btF', value: 'Ralmp', bool: 'w' },
  'issue edit': { text: 'btF', value: 'Rm', bool: '' },
  'issue close': { text: 'c', value: 'Rr', bool: '' },
};
// A body file an earlier command on the line writes (#663: `cat > F <<'EOF' ... EOF` then `gh ... --body-file F`). undefined: no write reaches it
// (read the file as it is). An array: every text the file may hold when gh reads it, with the text on disk now as one (the caller judges each).
// null: written, but with a text that cannot be worked out (run time, an unmodelled command that may write or rewrite it, a rewrite of other
// files): refused. As for a script file (judgeScript): `own` is the line's writes the guard places; `any` also counts a target only known
// at run time and every command we do not model before this one (`exists` false: even a file that is on disk may be rewritten by one), and
// must add nothing to `own`.
// (#1335) Whether every heredoc body of the frame reaches its file as written: a quoted one always; an unquoted one only when its body (the span the parser placed, from the frame's own text)
// holds no `$`, backtick or backslash. A heredoc the parser could not place (no spans array, a span outside the text) is not readable.
// (#1421: `after`: the indexes of the spans that cannot run before the read, see heredocsAfterRead: only the rest are judged)
function heredocsReadLiterally(f, after = new Set()) {
  const spans = f.cmds?.heredocSpans;
  if (!Array.isArray(spans)) return false;
  return spans.every(([a, b, quoted], k) => after.has(k) || quoted === true || (typeof f.text === 'string' && Number.isInteger(a) && Number.isInteger(b) && a >= 0 && a <= b && b <= f.text.length && !/[$`\\]/.test(f.text.slice(a, b))));
}
// (#1421) The indexes of the heredoc spans whose command can only run AFTER the command being judged (the gh read), so what they print or write cannot reach its body file: a later
// `cat <<END ... $USER ... END` after the post. Only for the one straight-line frame the read is in (not nested in a sh -c / eval, whose callers' heredocs keep counting) and only when the
// order is proven: the parser's flatSeq (simple commands joined by newline, `;`, `&&` and `||` only: no group, `&` or compound command, whose closer or stage can carry a heredoc that feeds the read
// before it runs) with no pipe either (a stage starts with the read), and then no loop, function, trap, background job or pipeline puts that command before the read (the visible() test the write records use), no `&` or function / trap /
// eval anywhere in the frame, no substitution (the spans are matched to the commands' `<<` redirects in order, which holds for top-level commands only, and the counts must agree).
// Anything else: empty, every heredoc of the frame counts as before. The command's own heredoc (gh ... <<END) is never later.
function heredocsAfterRead(frames) {
  const none = new Set();
  if (frames.length !== 1) return none;
  const f = frames[0];
  const cmds = f.cmds;
  const spans = cmds?.heredocSpans;
  const at = f.i;
  if (!Array.isArray(spans) || !Number.isInteger(at) || at < 0 || at >= cmds.length) return none;
  if (cmds.flatSeq !== true || cmds.truncated || cmds.undecidable || cmds.ctlBroken || cmds.subshell || f.opaque || f.deferred || f.bgWork || f.bgFrom !== Infinity) return none;
  if (cmds.some((c) => c.depth !== 0 || c.bg === true || c.maybeBg === true || c.sep === '&' || c.sep === '|')) return none;
  const owners = [];
  cmds.forEach((c, j) => { for (const r of c.redirects ?? []) if (r.op === '<<') owners.push(j); });
  if (owners.length !== spans.length) return none;
  const after = new Set();
  owners.forEach((j, k) => { if (j > at && !visible(f, at, j)) after.add(k); });
  return after;
}
function earlierWrittenTexts(ctx, abs) {
  const frames = ctx.writeFrames ?? [];
  const opts = { readText: ctx.readText };
  const own = writtenTo(frames, abs, { ...opts, exists: ctx.pathExists, ignoreUnmodelled: true });
  if (own === null) {
    // nothing the guard places writes the file: as before, a file that is on disk is read as it is, one that is missing may be made by a command we do not model
    return writtenTo(frames, abs, { ...opts, exists: ctx.pathExists, ignoreUnmodelled: ctx.ignoreUnmodelled === true }) === null ? undefined : null;
  }
  const any = writtenTo(frames, abs, { ...opts, exists: () => false, ignoreUnmodelled: ctx.ignoreUnmodelled === true });
  // an unquoted heredoc (or one the parser could not place) puts the shell's expansion of its body in the file, not the text the guard sees
  // (#1335: unless its body holds none of `$`, a backtick or a backslash, the only characters an unquoted heredoc body expands through in bash and zsh: the file then holds exactly the body text)
  const after = heredocsAfterRead(frames);
  if (frames.some((f) => !heredocsReadLiterally(f, f === frames[0] ? after : undefined))) return null;
  // (`joined` is left out: it starts from the file's text, which `any` takes as empty, so it differs for a write that may be skipped; `own` has the disk text)
  if (any === null || any.viaUnmodelled || JSON.stringify({ ...any, viaUnmodelled: false, joined: [] }) !== JSON.stringify({ ...own, viaUnmodelled: false, joined: [] })) return null;
  countScript(ctx.budget);
  return writtenCandidates(own, ctx.readText(abs), (q) => ctx.readText(q), ctx.pathExists(abs));
}

function reviewMarkerVerdict(group, verb, rest, dir, ctx) {
  if (!(Object.hasOwn(TEXT_VERBS, group) ? TEXT_VERBS[group] : []).includes(verb)) return null; // (hasOwn: `gh __proto__ list`, #1562)
  // (Phase 3b, Fable attacker pass: the pipeline's comments are the agent login's own, so `--edit-last` / `--delete-last` may blank or delete the
  // run record, which P merge then reads as "no record": an ordinary run, no owner "merge" needed for a resumed one. COMMENT_EDIT_DENIED.)
  if (verb === 'comment' && rest.some((w) => /^--(?:edit-last|delete-last)(?:=|$)/.test(w))) return deny(COMMENT_EDIT_DENIED);
  // (the whole line too: a here-string, or a printf that writes the body file before this command)
  if (rest.some(mentionsReviewMarker) || mentionsReviewMarker(ctx.fullText)) return deny(REVIEW_MARKER_DENIED);
  // The text values (--body, --comment, --title …) and body files (--body-file F, --body-file=F, -F F, -FF: gh pr/issue -F is
  // --body-file), as written. A value built at run time ($VAR, $(cat f), backticks) holds text the guard cannot read: refused,
  // as for a label set at run time. Security review of 53d82ef: `--body "$(cat f)"` and a file written earlier on the line passed.
  // Parsed as gh (pflag) does: --name=value or --name value; short flags may be grouped (`-wF f`, `-wFf`), and a value-taking
  // short takes the rest of the word (minus one leading '=': `-F=f` is the file `f`) or the next word. Security review of 8bf1fe2.
  // The editor routes (--editor, --template, --recover) write text the guard never sees (an EDITOR the agent chose): refused.
  // Short flags are read with each verb's own gh table (security review of 19a6886): `text` = shorts whose value is posted text
  // or a body file, `value` = other value-taking shorts (their value is the rest of the word or the next word), `bool` = switches.
  // A short the table does not know is refused rather than guessed at (fail closed). (`gh pr review`: -c is a switch.)
  const table = SHORT_FLAGS[`${group} ${verb}`];
  const isReview = group === 'pr' && verb === 'review';
  const LONG_TEXT = new Set(isReview ? ['body', 'body-file'] : ['body', 'comment', 'title', 'subject', 'body-file']);
  const LONG_REFUSED = new Set(['editor', 'template', 'recover']);
  const SHORT_TEXT = table.text;
  const SHORT_REFUSED = 'eT';
  const EDITOR_DENIED = 'the text would come from an editor, a template or a recovered draft, which the guard cannot read for the pipeline markers (review-complete, triage). Pass the text with --body or a literal --body-file.';
  const texts = [];
  const files = [];
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i];
    if (w === '--') break;
    if (w.startsWith('--')) {
      const eq = w.indexOf('=');
      const name = eq > 0 ? w.slice(2, eq) : w.slice(2);
      if (LONG_REFUSED.has(name)) return deny(EDITOR_DENIED);
      if (!LONG_TEXT.has(name)) continue;
      const value = eq > 0 ? w.slice(eq + 1) : rest[++i];
      if (value === undefined) continue;
      texts.push(value);
      if (name === 'body-file') files.push(value);
      continue;
    }
    if (!/^-[^-]/.test(w)) continue;
    for (let k = 1; k < w.length; k++) {
      const ch = w[k];
      if (SHORT_REFUSED.includes(ch)) return deny(EDITOR_DENIED);
      if (table.bool.includes(ch)) continue;
      if (table.value.includes(ch)) {
        if (k === w.length - 1) i++; // (its value is the next word)
        break;
      }
      if (!SHORT_TEXT.includes(ch)) return deny(`\`${w}\` holds the short flag -${ch}, which the guard does not know for \`gh ${group} ${verb}\`, so whether it carries text cannot be verified. Spell the flags out (--body-file F).`);
      let value = w.slice(k + 1);
      if (value.startsWith('=')) value = value.slice(1);
      if (value === '') value = rest[++i];
      if (value !== undefined) {
        texts.push(value);
        if (ch === 'F') files.push(value);
      }
      break;
    }
  }
  // (replay 11-19: `--title "cost +\$0.29"` / `--body "saw \`sh x.sh\` refused"` hold `$` / a backtick as escaped text: the shell parser's own fact, litWords, as for the GraphQL query below. The text must be exactly one
  // word of this command's own, literal, and no word may have been changed by a variable the line set: a second word with the same text could be the expanded one)
  const literalText = (t) => {
    const w = ctx.ghWords;
    if (!w || w.argv.some((x) => expandVars(x, ctx) !== x)) return false;
    const holders = w.argv.filter((x) => x.endsWith(t));
    return holders.length === 1 && w.lit?.has(holders[0]) === true;
  };
  if (texts.some((t) => DYNAMIC.test(t) && !literalText(t))) {
    return deny('the comment text (or its file name) is built at run time ($VAR / $(...) / backticks), so it cannot be checked for the pipeline markers (review-complete, triage). Write the body to a file and pass --body-file with a literal name.');
  }
  for (const file of files) {
    if (file === '-') continue; // (stdin: the residual above; a here-string is in the line itself)
    // a name the shell rewrites before gh sees it (~, a glob, a brace list) names some other file than the one read here
    if (/^~|[*?[\]{}]/.test(file)) return deny(`the body file name ${file} is expanded by the shell (~, a glob or a brace list), so which file is posted cannot be verified for the pipeline markers (review-complete, triage). Name the file literally.`);
    if (dir === null) return deny('cannot tell which directory this runs in, so the body file cannot be checked for the pipeline markers (review-complete, triage). Use an absolute path, or chain the cd with &&.');
    const abs = path.resolve(dir, file);
    // a body file an earlier command on this line wrote holds text that does not exist yet: judged on the texts the line puts there; refused when they cannot be worked out
    const built = earlierWrittenTexts(ctx, abs);
    if (built !== undefined) {
      if (built === null) return deny(`${file} may be written earlier on this line, so the body that is posted cannot be checked for the pipeline markers (review-complete, triage). Write the file in a command of its own (a heredoc with an unquoted delimiter that holds $, a backtick or a backslash may also be written with a quoted one: <<'EOF').`);
      if (built.some((t) => mentionsReviewMarker(t))) return deny(REVIEW_MARKER_DENIED);
      continue;
    }
    countScript(ctx.budget);
    // (fail closed: a file that is missing, not a regular file, too large or unreadable cannot be checked)
    const text = ctx.readText(abs);
    if (typeof text !== 'string') return deny(`the body file ${file} cannot be read here (missing, not a regular file, or over ${MAX_INPUT_BYTES} bytes), so it cannot be checked for the pipeline markers (review-complete, triage).`);
    if (mentionsReviewMarker(text)) return deny(REVIEW_MARKER_DENIED);
  }
  return null;
}

// JSON and GraphQL strings may spell any character as \uXXXX (`claude-pipeline:review-complete`): GitHub stores the decoded
// text, so the marker is also looked for with those escapes decoded. (An escaped backslash before `u` is decoded too: that can
// only refuse more, never less.)
// GraphQL also has the braced form \u{XXXXXX} (security review of ee9899f).
const decodeUnicodeEscapes = (s) => String(s ?? '')
  .replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (m, h) => { const n = parseInt(h, 16); return n <= 0x10ffff ? String.fromCodePoint(n) : m; })
  .replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
// API writes that create or edit an issue / PR conversation comment, the only text the guard workflow reads for the marker
// (REST, or the GraphQL addComment / updateIssueComment mutations).
const API_COMMENT_PATH = /^repos\/[^/]+\/[^/]+\/issues\/([^/]+\/comments|comments\/[^/]+)$/i;
const COMMENT_MUTATION = /\b(addComment|updateIssueComment)\b/;

// The review-complete marker in a `gh api` write (Codex review of 4c595df): the line, every field and input file, with JSON /
// GraphQL \u escapes decoded. For a write that creates or edits a conversation comment, what the guard cannot read is refused
// as in reviewMarkerVerdict: a field value built at run time ($VAR, $(cat f), backticks), a body on stdin (--input -) or in a
// file that is missing or unreadable, and a body file written earlier on this line (it holds text that does not exist yet).
// Every GraphQL write gets the file checks BEFORE its query is judged (Codex recheck: an input file replaced earlier on the
// line was judged on its old, harmless query). A GraphQL query typed on the line that holds `$` or a backtick must be
// single-quoted, and appear once on the line (Codex recheck + security review of ee9899f): in double quotes the shell would
// rewrite it after this guard read it — `body:\"$BODY\"`, or a declared `$b` the shell fills from an exported b — so the
// mutation allowlist (checkGraphql) and the comment-mutation test below would judge a query GitHub never receives. Its own
// `$name` variables are fine single-quoted. An endpoint built at run time may be a comment endpoint, so it is judged as one.
function apiReviewMarkerVerdict(ep, rawEp, haystack, body, dir, ctx) {
  const texts = [haystack, ctx.fullText, ...body.fields.map((f) => f.value)];
  if (texts.some((t) => mentionsReviewMarker(t) || mentionsReviewMarker(decodeUnicodeEscapes(t)))) return deny(REVIEW_MARKER_DENIED);
  const graphql = /^graphql$/i.test(ep);
  const runTimeEndpoint = DYNAMIC.test(String(rawEp ?? ''));
  if (!graphql && !runTimeEndpoint && !API_COMMENT_PATH.test(ep)) return null;
  if (body.unknown) return deny('the body of this API write comes from stdin or a file that cannot be read here, so it cannot be checked for the pipeline markers (review-complete, triage). Pass a readable file with a literal name.');
  for (const file of body.files) {
    if (/^~|[*?[\]{}]/.test(file) || DYNAMIC.test(file)) return deny(`the input file name ${file} is expanded by the shell, so which file is sent cannot be verified for the pipeline markers (review-complete, triage). Name the file literally.`);
    if (dir === null) return deny('cannot tell which directory this runs in, so the input file cannot be checked for the pipeline markers (review-complete, triage). Use an absolute path, or chain the cd with &&.');
    const built = earlierWrittenTexts(ctx, path.resolve(dir, file));
    if (built !== undefined) {
      if (built === null) return deny(`${file} may be written earlier on this line, so the body that is sent cannot be checked for the pipeline markers (review-complete, triage). Write the file in a command of its own (a heredoc with an unquoted delimiter that holds $, a backtick or a backslash may also be written with a quoted one: <<'EOF').`);
      if (built.some((t) => mentionsReviewMarker(t) || mentionsReviewMarker(decodeUnicodeEscapes(t)))) return deny(REVIEW_MARKER_DENIED);
    }
  }
  // Whether the query word holds an expansion is the shell parser's fact (cmd.litWords: the words without one), never a search of
  // the line text, which empty quotes (`''query=…$b…''`) or a decoy copy fool (security review of de35615). The word must be
  // exactly one of this command's words (litWords is keyed by text: a second word with the same text could be the expanded one)
  // and literal. Called from anywhere else (an alias, a job runner: no word list), such a query is refused.
  const words = ctx.ghWords ?? null;
  for (const f of body.fields) {
    if (f.key !== 'query' || typeof f.written !== 'string') continue;
    const q = f.written.slice(f.written.indexOf('=') + 1);
    if (q.startsWith('@') || !DYNAMIC.test(q)) continue; // (a query read from a file is never shell-expanded)
    // Every word ENDING with the value counts as a holder, whatever its flag spelling (`-f V`, `-fV`, `-f=V`, `--raw-field=V`,
    // bundled shorts): the real word always ends with it, so a decoy can only make the count 2 (refused), never stand in for it
    // (security review of 27f228c: an exact-spelling list missed `-f=V`, letting a literal decoy be the only holder). And the
    // value must be the parser's own text: if this guard's variable expansion changed any word of the command, refused.
    const expandedAny = words ? words.argv.some((w) => expandVars(w, ctx) !== w) : true;
    const holders = words && !expandedAny ? words.argv.filter((w) => w.endsWith(f.written)) : [];
    if (holders.length !== 1 || !words.lit?.has(holders[0])) {
      return deny('this GraphQL query holds `$` or a backtick that the shell may expand (it is not one fully single-quoted word), so what GitHub receives cannot be checked. Single-quote the query (-f query=\'...\') and pass values as variables, or use the REST comments API with -F body=@file.');
    }
  }
  const comment = !graphql || body.queries.some((q) => COMMENT_MUTATION.test(q));
  if (comment && body.fields.some((f) => f.key !== 'query' && typeof f.written === 'string' && DYNAMIC.test(f.written))) {
    return deny('a field of this API write is built at run time ($VAR / $(...) / backticks), so it cannot be checked for the pipeline markers (review-complete, triage). Write the body to a file and pass it with a literal name (-F body=@file or --input file).');
  }
  return null;
}

function checkGh(argv, env, dir, ctx, raw, level = 0) {
  // The group and verb must be written literally (`gh pr $X`, `gh pr ${X%-base}`, `gh pr "$(printf merge)"`): a variable's
  // value on the line is not proof — `X=merge; true || X=view; gh pr $X` runs merge.
  const written = splitGh(argv.slice(1));
  if ((written.group !== undefined && DYNAMIC.test(written.group)) || (written.verb !== undefined && DYNAMIC.test(written.verb))) return deny(RUN_TIME_SUBCOMMAND);
  const args = argv.slice(1).map((a) => expandVars(a, ctx));
  const { group, verb, rest } = splitGh(args);
  if (!group) return null;
  if (group === 'repo' && verb === 'set-default') ctx.ghRepoDirty = true; // (also reached through a gh alias: see directMergeVerdict)

  // aliases: `gh alias set NAME EXPANSION` is checked as if it ran, and a name defined on this line is expanded
  if (group === 'alias' && verb === 'set') {
    const { flags, positionals } = parseOpts(rest, { shortValue: '' });
    const [name, expansion] = positionals;
    if (name !== undefined && expansion !== undefined) {
      const shell = expansion.startsWith('!') || flags.some((f) => f.name === 's' || f.name === 'shell');
      ctx.ghAliases[name.toLowerCase()] = { expansion, shell };
      logAlias(ctx, `gh:${name.toLowerCase()}`);
      // (#571: a definition never runs the alias, so its expansion is judged on a copy of the state and every change it makes is put back, the alias just set kept; the logs are cut back too, so a later
      // level close does not call an alias unsure for a write that never happened)
      const [aliasLen, branchLen] = [aliasLogLen(ctx), (ctx.budget.branchLog ??= []).length];
      let v;
      try {
        v = isolatedState(ctx, () => (shell ? evalString(expansion.replace(/^!/, ''), dir, ctx, level + 1) : checkGh(['gh', ...splitArgs(expansion)], env, dir, ctx, raw, level + 1)));
      } finally {
        ctx.budget.aliasLog.length = aliasLen;
        ctx.budget.branchLog.length = branchLen;
      }
      if (v && v.decision === 'deny') return deny(`gh alias "${name}" would expand to a blocked command: ${v.reason}`);
    }
    return null;
  }
  if (ctx.aliasUnsure.has(`gh:${group}`)) return deny(`the gh alias "${group}" may have been (re)defined by a script that may or may not run, so what it expands to cannot be verified. Write the command out.`);
  const alias = ctx.ghAliases[group];
  if (alias !== undefined && level < MAX_NESTING) {
    if (alias.shell) {
      const spec = markChildState(ctx); // (#570: a shell alias runs in a child shell, like a `!` git alias)
      try {
        const v = evalString(`${alias.expansion.replace(/^!/, '')} ${[verb, ...rest].filter((x) => x !== undefined).map(shellQuote).join(' ')}`, dir, ctx, level + 1);
        return v.decision === 'deny' ? v : null;
      } finally {
        forgetChildChanges(ctx, spec);
      }
    }
    return checkGh(['gh', ...splitArgs(alias.expansion), ...args.slice(1)], env, dir, ctx, raw, level + 1);
  }

  if (group === 'api') return checkApi(rest, env, dir, ctx);
  const marker = reviewMarkerVerdict(group, verb, rest, dir, ctx);
  if (marker) return marker;

  if (group === 'repo' && ['edit', 'delete', 'rename'].includes(verb)) return deny(`\`gh repo ${verb}\` changes repository settings and is blocked. ${OWNER_ONLY}`);
  if ((group === 'ruleset' || group === 'rs') && ['create', 'edit', 'update', 'delete'].includes(verb)) return deny(`\`gh ruleset ${verb}\` is blocked. ${OWNER_ONLY}`);

  if (group === 'label' && (verb === 'delete' || verb === 'edit')) {
    const { positionals } = parseOpts(rest, { longValue: ['color', 'description', 'name', 'repo'], shortValue: 'cdnR' });
    const name = (positionals[0] ?? '').toLowerCase();
    if (ALL_LABELS.includes(name)) return deny(`\`gh label ${verb} ${name}\` would break a pipeline label and is blocked. ${OWNER_ONLY}`);
    return null;
  }

  if (group === 'pr' && verb === 'merge') {
    if (rest.some((t) => t === '--admin' || t.startsWith('--admin='))) return deny(`\`gh pr merge --admin\` bypasses the merge gate and is blocked. Use \`--auto\` / the pipeline merge command. ${OWNER_ONLY}`);
    const { flags, positionals } = parseOpts(rest, { longValue: ['author-email', 'body', 'body-file', 'match-head-commit', 'repo', 'subject'], shortValue: 'AbFtR' });
    // (a real `--disable-auto` flag whose LAST setting is on, with `--auto` not on, turns a queued merge off and merges nothing. `--disable-auto`
    // as the value of --subject / --body …, `--disable-auto=false`, or one next to `--auto` is no cancellation: the PR merges)
    // (and only when every flag is one gh pr merge has, and no word is built at run time: an unknown flag or a `$(…)` word could be what makes it a merge)
    const known = flags.every((f) => (f.short ? GH_MERGE_SHORT.includes(f.name) : GH_MERGE_LONG.includes(f.name)));
    if (known && !rest.some((t) => DYNAMIC.test(t)) && boolFlag(flags, 'disable-auto') === 'on' && boolFlag(flags, 'auto') === 'off') return null;
    // (gh reads the repository from -R, a PR URL or GH_REPO: set on this command, earlier on the line (unknown if it ran) or inherited. An empty GH_REPO selects nothing)
    const ghRepo = envVar(env, ctx, 'GH_REPO');
    const viaEnv = !ghRepo.known || (Object.hasOwn(env, 'GH_REPO') ? ghRepo.value !== '' : (ghRepo.value !== undefined && ghRepo.value !== '') || (typeof ctx.env?.GH_REPO === 'string' && ctx.env.GH_REPO !== ''));
    const repoFlags = flagValues(flags, ['repo'], 'R');
    const elsewhere = repoFlags.length > 0 || /\/pull\//.test(positionals[0] ?? '') || viaEnv;
    // (gh uses the LAST --match-head-commit: a repeated one could pin another head than the one checked, so it pins nothing)
    const pins = flagValues(flags, ['match-head-commit']);
    // (Phase 3b: the repository it names, each way gh reads one; any that cannot be read, or two that differ, is unknown)
    const named = [...repoFlags, ...(/\/pull\//.test(positionals[0] ?? '') ? [positionals[0]] : [])].map(repoSlugOf);
    const fromEnv = ghRepoEnvSlug(env, ctx);
    if (fromEnv !== undefined) named.push(fromEnv);
    const slugs = new Set(named.map((s) => (s === null ? null : s.toLowerCase())));
    const repo = named.length === 0 ? undefined : slugs.size === 1 && !slugs.has(null) ? named[0] : null;
    return directMergeVerdict(prNumberOf(positionals[0]), pins.length === 1 ? pins[0] : null, dir, ctx, '`gh pr merge`', elsewhere, undefined, repo);
  }

  if ((group === 'pr' || group === 'issue') && (verb === 'edit' || verb === 'create')) {
    const { flags } = parseOpts(rest, { longValue: ['add-label', 'remove-label', 'label', 'repo'], shortValue: 'lR' });
    const addRaw = flagValues(flags, ['add-label', 'label'], 'l');
    const removeRaw = flagValues(flags, ['remove-label']);
    if ([...addRaw, ...removeRaw].some((v) => DYNAMIC.test(v))) {
      return deny('the label set dynamically ($VAR / $(...)) cannot be verified against the owner-only labels. Name the label literally.');
    }
    const bad = addRaw.flatMap(splitLabels).find((l) => APPROVAL_LABELS.includes(l));
    if (bad) return deny(`adding the approval label ${bad} is blocked. ${OWNER_ONLY} Ask the owner to review and add it.`);
    const kept = removeRaw.flatMap(splitLabels).find((l) => GUARD_LABELS.includes(l));
    if (kept) return deny(`removing the guard label ${kept} is blocked. ${OWNER_ONLY}`);
    return null;
  }

  if (group === 'issue' && ['close', 'delete', 'transfer'].includes(verb)) {
    const { flags, positionals } = parseOpts(rest, { longValue: ['repo', 'comment', 'reason'], shortValue: 'Rcr' });
    // (gh uses the LAST -R / --repo, repoArgsOf reads the first: with two, the labels could be read in another repository than the one acted on)
    if (flagValues(flags, ['repo'], 'R').length > 1) return deny(`\`gh issue ${verb}\` names more than one repository. Name it once with -R OWNER/REPO.`);
    // `transfer N DEST` has the destination second; close/delete take every number given
    const numbers = verb === 'transfer' ? positionals.slice(0, 1) : positionals;
    if (numbers.length === 0) {
      return /\bxargs\b/.test(raw) ? deny('`xargs gh issue ' + verb + '` takes the issue number from stdin, so it cannot be checked for pipeline-pause/pipeline-rollback. Name the issue number.') : null; // gh refuses a missing number itself
    }
    for (const n of numbers) {
      const repoArgs = repoArgsOf(flags, env, ctx);
      if (repoArgs === null) return deny('GH_REPO was assigned more than once on this line, so the repository this issue belongs to cannot be verified. Pass -R OWNER/REPO.');
      const v = checkIssueHold(n, repoArgs, dir, ctx, verb);
      if (v) return v;
    }
  }
  return null;
}

// ---- pipeline job runner --------------------------------------------------------------------------------

const shellQuote = (w) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(w) ? w : `'${String(w).replace(/'/g, "'\\''")}'`);

// `node …/pipeline.mjs job start NAME [opts] -- CMD…` (or `pipeline job start …`) runs CMD detached; judge CMD itself.
// Returns the command lines to evaluate, or null. The runner may spawn the words as argv (`bash -c 'git push'`
// stays one script word, so re-quote them) or hand the joined text to a shell (`-- "git push origin main"` is one
// word that a shell would split), so both readings are judged and either one can deny.
// Recognised when argv[0] is the pipeline entry or a JS runtime followed by it (variables expanded first), or
// when the words contain `job start NAME --` anywhere (an unresolved `$P job start x -- …`).
function jobStartCommands(argv, ctx) {
  const w = argv.map((a) => expandVars(a, ctx));
  const first = baseName(w[0]);
  if (first === 'echo' || first === 'printf') return null;
  const isEntry = (x) => /^pipeline(\.mjs)?$/.test(baseName(x));
  let k = -1;
  if (isEntry(w[0]) || ['node', 'nodejs', 'bun', 'deno', 'npx'].includes(first)) {
    const limit = Math.min(w.length, 10);
    for (let j = isEntry(w[0]) ? 0 : 1; j < limit; j++) {
      if (isEntry(w[j])) { k = j; break; }
    }
  }
  let at = -1; // index of `job` in `job start`
  if (k >= 0) {
    for (let j = k + 1; j < Math.min(w.length - 1, k + 6); j++) if (w[j] === 'job' && w[j + 1] === 'start') { at = j; break; }
  }
  if (at < 0) {
    for (let j = 0; j + 3 < w.length; j++) if (w[j] === 'job' && w[j + 1] === 'start' && w[j + 3] === '--') { at = j; break; }
  }
  if (at < 0) return null;
  const dd = w.indexOf('--', at + 2);
  const cmd = dd >= 0 ? w.slice(dd + 1) : w.slice(at + 3); // no `--`: everything after NAME
  return [...new Set([cmd.map(shellQuote).join(' '), cmd.join(' ')])].filter((s) => s.trim());
}

// Every directory a command list may run in: where it starts and each cd / pushd target (chained ones too), like files-policy's collectDirs.
// (startDir null: where the list starts is unknown — a script judged after the line lost its directory — so no place is named; the bare word stays the fallback, see locate)
function cdTargets(cmds, startDir, ctx) {
  const dirs = startDir === null ? [] : [startDir];
  for (const c of cmds) {
    const nm = c.argv.length ? baseName(c.argv[0]) : '';
    if (nm !== 'cd' && nm !== 'chdir' && nm !== 'pushd') continue;
    const t = c.argv.slice(1).find((a) => !a.startsWith('-'));
    const e = t === undefined ? '~' : expandVars(t, ctx).replace(/^\$\{?HOME\}?(?=\/|$)/, () => lineHome(ctx) ?? '$HOME');
    if (DYNAMIC.test(e) || e === '-') continue;
    // (a HOME the line or the cd's prefix sets: see nextDir)
    const home = t === undefined && Object.hasOwn(c.env ?? {}, 'HOME') ? null : lineHome(ctx);
    if ((e === '~' || e.startsWith('~/')) && home === null) continue;
    const target = e === '~' || e.startsWith('~/') ? home + e.slice(1) : e;
    for (const d of [...dirs]) {
      const nd = path.resolve(d, target);
      if (!dirs.includes(nd) && dirs.length < 32) dirs.push(nd);
    }
  }
  return dirs;
}

// Where `p` really is: the realpath of its longest existing prefix (symlinks followed) with the missing tail kept; null when the OS refuses
// (a loop, no permission), which the write model reads as "cannot tell".
function realLocation(realpath, p) {
  let cur = p;
  const tail = [];
  for (let i = 0; i < 256; i++) {
    try {
      return path.join(realpath(cur), ...tail.slice().reverse());
    } catch (e) {
      if (!['ENOENT', 'ENOTDIR'].includes(e?.code)) return null;
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
  return null;
}

// ---- script files and strings the parser cannot unwrap ----------------------------------------------------

const SHEBANG_PROGRAM = /^#!\s*(?:\S*\/)?(?:env\s+(?:-\S+\s+)*)?(\S+)/;
const isNodeModulesOrPipelineHome = (p) => /[\\/]node_modules[\\/]/.test(p) || /[\\/]\.claude[\\/]pipeline[\\/]/.test(p);

// `bash push.sh`, `source f`, `./f`, `node f.mjs`: read the file (up to 1 MB) from the directory the command runs in and judge
// it like the same text typed on the line. A shell script that exists but cannot be read is denied (what runs is
// unknown); one that does not exist runs nothing. Programs run by path and interpreter files are only scanned when
// readable (a binary, a huge generated file or a package under node_modules is not ours to judge).
// (#904) A TEXT program run by path whose base name the guard reads by name (a wrapper, a shell, an interpreter, `source`; `git`, `gh`, `cd`, the variable builtins and `for` in the command loop) is refused, its
// content not read: the by-name reading drops the word before any record names the file, and a file named like a command is itself the disguise. Not refused (the by-name reading is then the right one): a binary, a program
// under node_modules (by its spelling or where it really is) or the pipeline home, a missing file, a directory, a file that cannot be read. A word the reader resolves to a literal (`$HOME/bin/env`, `D=bin; $D/env`) is that literal;
// one it cannot resolve keeps the parity of a plain `$X/tool`. A file an earlier command on the line writes counts as text (what it will hold is not read).
const PATH_RUN_SWITCH = new Set([...VAR_BUILTINS, 'for', 'cd', 'chdir', 'pushd', 'popd', 'git', 'gh']); // (the names the command loop takes before any file reading; DIR_CHANGERS is declared further down)
function pathRunRefusal(rec, dir, ctx) {
  const word0 = rec.file;
  const name = baseName(word0);
  let word = rec.ambiguous ? expandVars(word0, ctx) : word0;
  if (/^\$\{?HOME\}?(?=\/|$)/.test(word)) word = ctx.home + word.replace(/^\$\{?HOME\}?/, '');
  if (DYNAMIC.test(word)) return null; // still only known at run time: as a plain `$X/tool`
  const home = word === '~' || word.startsWith('~/') ? ctx.home + word.slice(1) : word;
  // (by its spelling: no lookup needed, so an unknown directory does not matter. The word is read lexically normalised, so `../node_modules/.bin/x` and `node_modules/.bin/x` count and `./node_modules/../env` does not.
  // A word with backslashes has two readings: a Windows path (backslashes as separators, quoted) and the shell's (escapes stripped, `\.\.` is `..`). The first must name the directory; the second must not lose it to a `..`)
  const spelled = (r) => isNodeModulesOrPipelineHome('/' + path.posix.normalize(r));
  const asPath = home.replace(/\\/g, '/'), asShell = home.replace(/\\(.)/g, '$1');
  if (spelled(asPath) && (!isNodeModulesOrPipelineHome('/' + asShell) || spelled(asShell))) return null;
  if (dir === null && !path.isAbsolute(home)) return deny(`cannot tell which directory this runs in, so which ${word0} runs cannot be verified. Use an absolute path, or chain the cd with &&. (A virtualenv or other program after a cd the guard cannot follow: run it from a known directory or by its full path.)${sourceDirHint(ctx)}`);
  const abs = path.resolve(dir ?? ctx.cwd, home);
  checkDeadline(ctx.budget);
  if (isNodeModulesOrPipelineHome(abs)) return null;
  const refuse = () => deny(rec.lookup ? `the command \`${rec.lookup}\` finds the file \`${word0}\` on a PATH this line sets, but that file is named like the \`${name}\` command, so the guard reads it as \`${name}\` and never reads the file. Rename the script, or run it as \`sh ${word0}\` so the guard can read it.` : `the program \`${word0}\` is run by its path but named like the \`${name}\` command, so the guard reads it as \`${name}\` and never reads the file. Rename the script, or run it as \`sh ${word0}\` so the guard can read it.`);
  if (writtenTo(ctx.writeFrames, abs, { exists: ctx.pathExists, readText: ctx.readText, ignoreUnmodelled: true }) !== null) return refuse(); // (a modelled write of this file earlier on the line, as `cp x.sh ./tool && ./tool`)
  if (!ctx.pathExists(abs)) return null; // missing: nothing runs
  if (ctx.readDir(abs)) return null; // a directory cannot be run
  let real = abs;
  try { real = ctx.realpath(abs); } catch { /* as written */ }
  if (isNodeModulesOrPipelineHome(real)) return null;
  let head = ctx.readHead(abs);
  if (typeof head !== 'string') { const t = ctx.readText(abs); if (typeof t === 'string') head = t.slice(0, 512); }
  if (typeof head !== 'string') return null; // exists but cannot be read: as a program run by path today
  if (!head.startsWith('#!') && head.includes('\u0000')) return null; // a binary
  return refuse();
}
// (#942) A bare command name on a line that sets PATH runs the first file of that name in the directories the line sets (see lineSetDirs; the hook's own PATH is not looked in). A file found there is judged like the same program run by its path: a text file
// under a name the guard reads by name is refused (#904, pathRunRefusal); any other program is read as a script (a system bin, as for a path, is not). A directory only known at run time on the typed line (not a script's) that mentions a guarded operation is refused, as for `source`.
// Not found in the line's directories: the command is judged as before. `dirOf(entry)`: the directory the entry is looked up from (null: unknown).
function barePathLookup(c, cmds, dirOf, dir, ctx, level) {
  const entries = c.bareRuns ?? [];
  if (!entries.length || !lineBindsPath(cmds)) return null;
  const values = pathValuesOf(c, cmds, { keepEmpty: true });
  let unknown = false;
  const seen = new Set();
  for (const e of entries) {
    const d = dirOf(e);
    const lines = lineSetDirs(values, (w) => { // ($PWD is the directory the program is looked up from)
      let x = expandVars(w, ctx).replace(/^\$\{?HOME\}?(?=\/|$)/, ctx.home);
      if (d !== null) x = x.replace(/^\$\{?PWD\}?(?=\/|$)/, d);
      return x === '~' || x.startsWith('~/') ? ctx.home + x.slice(1) : x;
    });
    if (lines.dynamic) unknown = true;
    for (const comps of lines.values) {
      for (const comp of comps) {
        if (d === null && !path.isAbsolute(comp)) { unknown = true; continue; }
        const file = path.join(path.resolve(d ?? ctx.cwd, comp), e.name);
        checkDeadline(ctx.budget);
        if (writtenTo(ctx.writeFrames, file, { exists: ctx.pathExists, readText: ctx.readText, ignoreUnmodelled: true }) === null && (!ctx.pathExists(file) || ctx.readDir(file))) continue; // (a file an earlier command on the line writes is found too)
        if (!seen.has(file) && pathRunRecord([file])) {
          seen.add(file);
          if (e.byName || PATH_RUN_SWITCH.has(e.name)) {
            const v = pathRunRefusal({ file, lookup: e.name }, d, ctx);
            if (v) return v;
          } else if (e.final) {
            const outer = ctx.execCmd;
            ctx.execCmd = { c, cmds };
            let v;
            try { v = withPrefixEnv(c, ctx, () => checkScriptFile({ kind: 'exec', file, candidate: true }, dir, ctx, level)); } finally { ctx.execCmd = outer; }
            if (v) return v;
          }
        }
        break; // (the first file of that name runs)
      }
    }
  }
  // (R1-F1: only the line the agent typed (level 0); a project script or sourced file that sets PATH from a run-time value ($ROOT, $VIRTUAL_ENV, ${PATH:+:$PATH}) is everyday and is judged by what it runs)
  if (level === 0 && unknown && judgedTexts(ctx).some((x) => GUARDED_WORDS.test(x))) return deny(`a directory this line sets PATH to is only known at run time ($VAR / $(...)) and the line mentions a guarded operation, so which program \`${entries.at(-1).name}\` runs cannot be verified. Write the PATH directories out, or run the program by its path.`);
  return null;
}
function checkScriptFile(sf, dir, ctx, level) {
  if (sf.kind === 'sqllines') return judgeSqlEscapes(sf.lines, sf, dir, ctx, level);
  if (sf.joined) return checkJoinedScripts(sf, dir, ctx, level);
  if (sf.ambiguous) return checkCandidateScripts(sf, dir, ctx, level);
  // a candidate is a final path (a glob match, or a word already expanded): the shell never expands it a second time
  const file = sf.candidate ? sf.file : expandVars(sf.file, ctx);
  if (!sf.candidate && /^\$\{?HOME\}?(?=\/|$)/.test(file)) return checkScriptFile({ ...sf, file: ctx.home + file.replace(/^\$\{?HOME\}?/, '') }, dir, ctx, level);
  if (!sf.candidate && DYNAMIC.test(file)) {
    // quoting is lost (`'x$y.sh'` reads as `x$y.sh`): if the word as written is a file, judge it before the textual rule
    const lit = checkScriptFile({ kind: sf.kind, family: sf.family, file: sf.file, candidate: true }, dir, ctx, level);
    if (lit) return lit;
    // Defensive (mutation check): every word with a `$` is `ambiguous` and goes to checkCandidateScripts above, whose own fallback (judgedTexts) holds this; kept for a word that reaches here as a plain name.
    return sf.kind !== 'exec' && judgedTexts(ctx).some((x) => GUARDED_WORDS.test(x))
      ? deny(`the script "${sf.file}" is named at run time and the line mentions a guarded operation, so what it runs cannot be verified. Name the file.`)
      : null;
  }
  const home = !sf.candidate && (file === '~' || file.startsWith('~/')) ? ctx.home + file.slice(1) : file;
  // a relative script after a cd that may not have run: which file runs is unknown, never the starting directory's
  // (a scan word is a guess at a file name, not a script: it is looked up in the starting directory instead)
  // Why: a `~/…` word (also the as-written reading of an rc glob such as ~/.psqlrc-*) is the home, whatever directory the line is in
  if (dir === null && sf.kind !== 'scan' && !path.isAbsolute(home) && !(sf.candidate && /^~(?:\/|$)/.test(sf.file))) return deny(`cannot tell which directory this runs in, so which ${sf.file} runs cannot be verified. Use an absolute path, or chain the cd with &&.${sourceDirHint(ctx)}`);
  const abs = path.resolve(dir ?? ctx.cwd, home);
  checkDeadline(ctx.budget);
  // a script the line itself wrote (or may have written) before this command is judged on every content it may hold, as well as on the file as it is now
  if (!sf.noWrites) {
    const w = writtenTo(ctx.writeFrames, abs, { exists: ctx.pathExists, readText: ctx.readText, ignoreUnmodelled: sf.startup === true || ctx.ignoreUnmodelled === true });
    if (w) {
      if (w.viaUnmodelled) ctx.budget.unmodelledSeen = (ctx.budget.unmodelledSeen ?? 0) + 1;
      const v = judgeWrittenScript(w, sf, abs, dir, ctx, level);
      if (v) return v;
    }
  }
  const text = sf.kind === 'exec' && !sf.candidate && !sf.sourced && ctx.execCmd ? crlfDirectRunText(ctx.readText(abs), ctx.execCmd.c, ctx, sf.file, level === 0 && ctx.typedLine === true) : ctx.readText(abs); // (#1112: a CRLF script run directly by its path is read as LF on win32)
  if (typeof text !== 'string') {
    if (sf.candidate && ctx.readDir(abs)) return null; // a shell cannot run a directory
    if ((sf.kind === 'shell' || sf.whole) && ctx.pathExists(abs)) return deny(`cannot read the script ${sf.file} (missing permission, a directory or larger than 1 MB), so what it runs cannot be verified.`);
    // over the read cap: a program run by path is peeked at (a shell script is refused, a binary or an interpreter file is not
    // ours to judge); text a rewriting command computes from a file we cannot read cannot be scanned
    if (sf.kind === 'exec' || sf.kind === 'scan' || sf.kind === 'sql') {
      const head = ctx.readHead(abs);
      if (typeof head === 'string' && (sf.kind === 'scan' || sf.kind === 'sql' || isShellHead(head))) return deny(`${sf.file} is too large to verify (over 1 MB), so what it runs (or feeds a shell) cannot be known.`);
    }
    return null; // missing: nothing will run
  }
  return judgeScriptText(text, sf, abs, dir, ctx, level);
}

// The text of a script file (as read, or as the line writes it), judged by what kind of file it is.
function judgeScriptText(text, sf, abs, dir, ctx, level) {
  countScript(ctx.budget); // every script read and judged counts, named or candidate: the work multiplies with each level
  // text a command rewrites on its way to a shell (sed, awk, base64 ...) is computed at run time: a file holding a guarded word is refused
  if (sf.kind === 'scan') return GUARDED_WORDS.test(text) ? deny(`${sf.file} is read by a command that feeds a shell, and mentions a guarded operation, so what the shell runs cannot be verified. Write the command out literally.`) : null;
  // Why: psql / mysql / sqlite3 run only the shell escapes in their input (\! , \g |cmd, .shell ...): those lines are judged like a script
  if (sf.kind === 'sql') return judgeSqlEscapes(sqlShellEscapes(text, { family: sf.family, sources: [abs] }), sf, dir, ctx, level);
  let kind = sf.kind;
  if (kind === 'exec') {
    if (!text.startsWith('#!') && text.slice(0, 512).includes('\u0000')) return null; // a binary (the test binIsProgram uses: a shebang line makes it a script whatever follows)
    const prog = SHEBANG_PROGRAM.exec(text)?.[1] ?? '';
    kind = !sf.asShell && /^(?:node|nodejs|deno|bun|tsx|ts-node|python[\d.]*|ruby|perl|php)$/.test(prog.split('/').pop()) ? 'interp' : 'shell'; // (asShell: binKind found the interpreter to be the project's own file -- a shell script whatever the shebang names)
    // Why: the kernel starts the shebang's shell, which reads the startup files its options ask for (`#!/bin/bash -l`, `#!/bin/zsh`): judged like `bash -l f` / `zsh f`
    const sh = kind === 'shell' && ctx.execCmd ? shebangShell(text) : null;
    if (sh) {
      const { c, cmds } = ctx.execCmd;
      const v = judgeStartupList(startupFilesOf({ ...c, argv: [...sh, abs] }, cmds, { env: ctx.env, inherited: (n) => knownValues(ctx, n) }), c, dir, ctx, level);
      if (v) return v;
    }
  }
  if (kind === 'interp') {
    if (isNodeModulesOrPipelineHome(abs)) return null;
    const why = guardedCommandText(text);
    return why ? deny(`the program ${sf.file} contains a guarded command (${why}); it cannot be verified by the guard. Run the operation directly.`) : null;
  }
  if (level >= MAX_NESTING) return deny(`the script ${sf.file} is nested too deeply (scripts running scripts) to verify.`);
  // (#352: the file being judged -- a cd the guard cannot follow in it, `cd "${0:A:h:h}"`, may have taken the commands after it somewhere near it: see selfDirs)
  const outerSelf = ctx.selfScript;
  if (!sf.sourced && path.isAbsolute(abs)) ctx.selfScript = abs;
  if (sf.sourced && !sf.candidate) sf.walked = { abs, text }; // (#746 E: the very text that is walked is the text a plain-env proof is made on; see plainSourceNames)
  let v;
  try {
    v = judgeScoped(text, dir, ctx, level, sf, !sf.sourced && !sf.inline); // (#609 R1: an eval-fed text runs in the caller's shell, not a child's)
  } finally {
    ctx.selfScript = outerSelf;
  }
  // (a script of its own takes readings (judgeReadings); a sourced file shares the line's variables, which evalString's check after `source` makes unsure: the same as before)
  return v.decision === 'deny' ? deny(`the script ${sf.file} would run a blocked command: ${v.reason}`) : null;
}

// #81 t9: `npm run deploy`, `npm test`, `pnpm ship`, `yarn run x`, `bun run x` run the text package.json holds for the script (and its pre / post hooks, with the words after `--` appended), in the
// package's directory: judged like `bash -c TEXT` run there (a script of its own: readings, nested scripts). The same text runs whatever manager spells it; see package-scripts.mjs.
// A script, directory or setting that is only known at run time cannot be read: refused when the line mentions a guarded operation (as for `bash $F`); a setting that moves the package.json
// (npm_config_prefix, INIT_CWD, PNPM_* ...) always, as which package.json the manager reads is then unknown.
const pkgEnv = (ctx, cwd) => ({
  cwd, home: ctx.home, nodePrefix: ctx.nodePrefix, readText: ctx.readText, pathExists: ctx.pathExists, lexists: ctx.lexists, readDir: ctx.readDir, cache: (ctx.budget.pkgCache ??= new Map()), p: path, tick: () => checkDeadline(ctx.budget),
  written: (abs) => pkgFileWritten(ctx, abs),
  mentionsGuarded: () => lineMentionsGuarded(ctx),
  lineNames: () => lineNames(ctx.fullText),
});
// #89 t2: do the line's writes reach a file the manager reads (package.json, a configuration file)? Asked like the plain-script path asks about a script file (checkScriptFile): 'known' is a write that names the file;
// 'maybe' is one it cannot (a target only known at run time, a link it cannot follow, an extraction below a directory). A file that is missing is NOT "something an unmodelled command may have created" here (a rc file is usually missing, and the
// existing run.sh of `node -e '...' && bash run.sh` is not either): only the writes themselves count.
// A write that may reach the file but is certain to hold nothing the guard minds (a copy from a source that does not exist) is none; one whose text or source mentions a guarded operation is refused as a known write.
function pkgFileWritten(ctx, abs) {
  if (writtenTo(ctx.writeFrames, abs, { exists: ctx.pathExists, readText: ctx.readText, ignoreUnmodelled: true, foldCase: true })?.named) return 'known';
  const w = writtenTo(ctx.writeFrames, abs, { exists: (x) => x === abs || ctx.pathExists(x), readText: ctx.readText, ignoreUnmodelled: ctx.ignoreUnmodelled === true, genericAsUnknown: true, foldCase: true });
  if (!w) return null;
  const now = ctx.readText(abs); // (what the file holds now is no write: a target only known at run time leaves it as it is, and its own words are not the line's, whether it stands alone or in front of an append)
  const added = (t) => (typeof now === 'string' && now !== '' ? t.split(now).join('') : t);
  const sources = w.files.map((f) => ctx.readText(f)).filter((t) => typeof t === 'string');
  if ([...w.texts, ...w.joined.map(added), ...sources].some((t) => GUARDED_WORDS.test(t) || guardedCommandText(t))) return 'known';
  return w.unknown || w.pieces || w.authored || w.programs.length || w.scans.length || w.texts.length || sources.length ? 'maybe' : null;
}

// The directories a script file may have moved to with a cd the guard cannot follow: its own directory and every one above it, for the path as named and for where it really is (`${0:A:h:h}` resolves links).
// Each is only a guess at where the script really runs from, so what the guesses do is judged as ALTERNATIVES: see judgeAlternatives.
function selfDirs(ctx) {
  const out = [];
  if (typeof ctx.selfScript !== 'string') return out;
  const real = realLocation(ctx.realpath, ctx.selfScript);
  for (const start of new Set([ctx.selfScript, typeof real === 'string' ? real : ctx.selfScript])) {
    for (let d = path.dirname(start), n = 0; n < 16; n++, d = path.dirname(d)) {
      if (!out.includes(d)) out.push(d);
      if (path.dirname(d) === d) break;
    }
  }
  return out.slice(0, 32);
}

// Candidate readings of where a command runs (the directories of selfDirs): each is judged from the SAME starting state, and whatever any of them changed (a branch, a git / gh alias) is unknown afterwards,
// never the guess's value nor the old one -- a `git switch` in a package script that may never run is not the branch the later commands act on. (Same rule as judgeScopedIn's candidates and judgeReadings.)
// judge(item) returns a verdict (a refusal ends the walk) or null.
function judgeAlternatives(ctx, items, judge) {
  const base = { branches: new Map([...ctx.branches].map(([d, e]) => [d, { ...e }])), git: { ...ctx.gitAliases }, gh: { ...ctx.ghAliases }, unsure: new Set(ctx.aliasUnsure) };
  const moved = new Set();
  const redefined = new Set();
  const settle = () => {
    for (const d of new Set([...base.branches.keys(), ...ctx.branches.keys()])) {
      const a = base.branches.get(d);
      const b = ctx.branches.get(d);
      if (a?.name !== b?.name || a?.trackMain !== b?.trackMain) moved.add(d);
    }
    for (const [kind, was, now] of [['git', base.git, ctx.gitAliases], ['gh', base.gh, ctx.ghAliases]]) {
      for (const n of new Set([...Object.keys(was), ...Object.keys(now)])) if (was[n] !== now[n]) redefined.add(`${kind}:${n}`);
    }
    ctx.branches.clear();
    for (const [d, e] of base.branches) ctx.branches.set(d, { ...e });
    for (const [k, was] of [['gitAliases', base.git], ['ghAliases', base.gh]]) { for (const n of Object.keys(ctx[k])) delete ctx[k][n]; Object.assign(ctx[k], was); }
    // (an unsure mark added without a change to the map -- by a nested judgeAlternatives, judgeReadings, a carried implicit startup -- is a redefinition too)
    for (const n of ctx.aliasUnsure) if (!base.unsure.has(n)) redefined.add(n);
    ctx.aliasUnsure.clear();
    for (const n of base.unsure) ctx.aliasUnsure.add(n);
  };
  let v = null;
  for (const item of items) {
    try {
      v = judge(item);
    } finally {
      settle();
    }
    if (v) break;
  }
  for (const d of moved) ctx.branches.set(d, { name: null, trackMain: false });
  for (const a of redefined) ctx.aliasUnsure.add(a);
  return v;
}

// (R1-B1: a cd behind `time` / `command` / `builtin` may or may not have moved this shell, so which package.json or node_modules/.bin a package script or a runner reads is one of two places: refused, as for a cd the guard cannot follow)
const EXT_CD_MSG = (said) => `package script: an earlier cd behind time / command / builtin may or may not have moved this shell, so which package.json or node_modules/.bin \`${said}\` reads cannot be verified. Run the cd without the wrapper, or use an absolute --prefix.`;
const MARKERS_MSG =(said, kind) => `package script: an earlier command on the line (mkdir, touch, rm, mv, cp, ln ...) ${kind === 'known' ? 'creates, removes or renames' : 'may create, remove or rename (a path only known at run time), while the line mentions a guarded operation,'} a package.json, node_modules, server.js, binding.gyp or configuration file that \`${said}\` depends on (in the package's directory or above it), so which script it runs cannot be verified. Run it in a command of its own.`;
function packageScriptVerdict(argv, dir, ctx, level, seen = null) {
  const call = pmCall(argv.map((a) => expandVars(a, ctx)));
  if (!call) return null;
  const said = argv.slice(0, 4).join(' ');
  if (call.unresolved) return deny('package script: ' + call.unresolved);
  // (a variable family the managers read, or a name exported that is only known at run time: `export $N=x`)
  const mover = call.mover ? call.mover : pmMoverName([...Object.keys(ctx.vars), ...ctx.unsureVars, ...ctx.tainted]) ?? ((ctx.nameRun ??= nameAtRunTimeIn(ctx.fullText)) ? 'a variable named at run time' : null);
  if (mover) return deny(`package script: ${mover} may point the package manager at another package.json or configuration, so which script \`${said}\` runs cannot be verified. Run it without it (set the directory with --prefix).`);
  // (the manager's own write earlier on the line, or in a script it ran, changed package.json or a configuration file: markPackageState)
  if (pkgOwnWrite(ctx.budget)) return deny(`package script: an earlier command on the line (npm pkg set, npm set-script, npm config set, npm init ...) changes package.json or the package manager's configuration before \`${said}\` reads them, so which script it runs cannot be verified. Run it in a command of its own.`);
  if (call.dynamic || call.dirDynamic) {
    return lineMentionsGuarded(ctx)
      ? deny('package script: the script (or directory) \`' + said + '\` runs is only known at run time and the line mentions a guarded operation, so what it runs cannot be verified. Name the script.')
      : null;
  }
  if (dir === null) {
    // (#352) inside a script file, a directory lost to a cd the guard cannot follow is most likely near the script (`cd "$(dirname "$0")/.."`): the package.json is read from the script's directory and each one above it
    // (the same package.json is reached from several of them: each distinct plan, the ordered runs, is judged once)
    const judged = new Set();
    const v = judgeAlternatives(ctx, selfDirs(ctx), (d) => packageScriptVerdict(argv, d, ctx, level, judged));
    if (v) return v;
    // a directory the guard lost track of (after a sourced file or a cd it cannot follow): judged like a script named at run time (`bash $F`) -- refused when the line mentions a guarded operation (t11)
    if (ctx.extCdUnknown === true) return deny(EXT_CD_MSG(said));
    return lineMentionsGuarded(ctx) ? deny('package script: the directory this runs in is unknown (after a cd or a sourced file the guard cannot follow) and the line mentions a guarded operation, so which package.json `' + said + '` reads cannot be verified. Chain the cd with &&, or use an absolute --prefix.') : null;
  }
  const plan = packageScripts(call, pkgEnv(ctx, dir));
  if (plan.refuse) return deny(plan.refuse);
  const marked = pkgMarkersFor(ctx.budget, pmStartDirs(call, [dir], ctx.home, path), { pathExists: ctx.pathExists, real: (q) => realLocation(ctx.realpath, q), p: path });
  if (marked === 'known' || (marked === 'maybe' && lineMentionsGuarded(ctx))) return deny(MARKERS_MSG(said, marked));
  // (a plan already judged for another candidate directory: the whole ORDERED list of runs, as runs of one plan share state -- an alias or a config change of one is there for the next -- and the order can depend on the directory)
  // (the key is not the label: it names the file relative to the directory the manager was started in, which differs)
  const planKey = (plan.runs ?? []).map((run) => [run.file, run.dir, run.binDir ?? '', run.name ?? run.label, run.text].join('\u0000')).join('\u0001');
  const planSeen = seen !== null && seen.has(planKey);
  if (seen && !planSeen) seen.add(planKey);
  for (const run of planSeen ? [] : plan.runs ?? []) {
    // (the manager puts every node_modules/.bin from the package's directory upward on the PATH of the script's commands: a bare command name in it may be one of those bins)
    const outerBinDir = ctx.scriptBinDir;
    ctx.scriptBinDir = run.binDir ?? run.dir;
    try {
      const v = judgeScriptText(run.text, { kind: 'shell', file: run.label }, run.file, run.dir, ctx, level);
      if (v) return v;
    } finally {
      ctx.scriptBinDir = outerBinDir;
    }
  }
  // (yarn / pnpm / bun NAME with no script of that name run node_modules/.bin/NAME)
  if (call.bin && !(plan.runs ?? []).some((r) => r.name === call.main)) return binVerdict(call.bin, dir, ctx, level);
  return null;
}

// #81 t9: `npx tool`, `npm exec tool`, `pnpm exec tool`, `yarn tool`: a bare name is the bin node_modules/.bin/tool of the nearest directory that has one; when that is a shell script it is judged like `./tool`.
// (A program in another language, the usual bin, is not opened: checkScriptFile leaves node_modules programs alone, and a path word is already judged as a program run by path.)
// An install earlier on the line may add the bin: refused when the line mentions a guarded operation, as for any file that only exists at run time.
// #89 t2: a bin that is a program in another language (a node shebang: vitest, tsc, eslint ...) is none of the shell's. The text a heredoc appends to some other
// file, or a copy back from a backup, is not what it runs, so only a write the guard places on the bin itself (the line replacing the program) is judged.
// What decides is the file's first bytes alone (binIsProgram): the extension and the target of a link never do, as a file without a shebang is run by sh.
// 'open': a shell script (or one that cannot be read, which checkScriptFile refuses or sizes up); 'program': not opened.
function binKind(bin, ctx, dir) {
  const site = binSite(bin, dir, ctx.pathExists, path);
  const text = ctx.readText(bin);
  if (typeof text === 'string') return binIsProgram(text, site) ? 'program' : 'open';
  if (!ctx.pathExists(bin) || ctx.readDir(bin)) return 'open'; // (missing: the line's own write is judged by checkScriptFile)
  const head = ctx.readHead(bin);
  if (typeof head !== 'string') return 'unreadable';
  return binIsProgram(head, site) ? 'program' : 'open';
}
// R2-B1: the shebang of an opened bin names a file the project controls (binInterpreter): THAT file runs, with the bin as its argument, so it is judged as the bin is (opened as a shell script unless it is itself a program),
// and the one its own shebang names after it. A loop (a node_modules/.bin/node whose shebang finds itself) or a chain of more than MAX_BIN_INTERPRETERS cannot be verified: refused.
function interpreterVerdict(bin, dir, ctx, level) {
  const site = binSite(bin, dir, ctx.pathExists, path);
  const seen = new Set([bin]);
  for (let cur = bin; ;) {
    const interp = binInterpreter(ctx.readText(cur), site);
    if (!interp) return null;
    if (seen.has(interp) || seen.size > MAX_BIN_INTERPRETERS) return deny(`${bin} runs through the interpreter ${interp}, which loops back or sits in a chain of more than ${MAX_BIN_INTERPRETERS} interpreters, so what it runs cannot be verified.`);
    seen.add(interp);
    if (!ctx.pathExists(interp) || ctx.readDir(interp)) return null; // (missing: execve fails, nothing runs)
    const kind = binKind(interp, ctx, dir);
    if (kind === 'unreadable') return deny(`cannot read the interpreter ${interp} of ${bin} (missing permission), so what it runs cannot be verified.`);
    if (kind !== 'open') return null;
    const v = checkScriptFile({ kind: 'exec', file: interp, candidate: true, asShell: true }, dir, ctx, level);
    if (v) return v;
    cur = interp;
  }
}
// `quiet`: the lookup of a command inside a package script (PATH has node_modules/.bin): a name with no bin there is an ordinary command, nothing to refuse
function binVerdict(name, dir, ctx, level, quiet = false, lookup = dir) {
  // (a bin is a program file like a script: the plain-script reading of what the line writes, a missing one included)
  // (quiet: every command word of a script is looked up, so only a write that certainly puts a bin there counts, not one that may)
  const written = (abs) => (writtenTo(ctx.writeFrames, abs, { exists: ctx.pathExists, readText: ctx.readText, ignoreUnmodelled: true }) ? 'known' : !quiet && writtenTo(ctx.writeFrames, abs, { exists: ctx.pathExists, readText: ctx.readText, ignoreUnmodelled: ctx.ignoreUnmodelled === true }) ? 'maybe' : null);
  const maybes = [];
  const bin = localBin(name, { cwd: lookup, pathExists: ctx.pathExists, p: path, written, onMaybe: (f) => maybes.push(f) });
  for (const m of maybes) { // (a bin the line may write: judged on what it may hold, and refused when the line mentions a guarded operation)
    const v = checkScriptFile({ kind: 'exec', file: m, candidate: true }, dir, ctx, level);
    if (v) return v;
  }
  const kind = bin ? binKind(bin, ctx, dir) : null;
  if (kind === 'program') {
    const w = writtenTo(ctx.writeFrames, bin, { exists: ctx.pathExists, readText: ctx.readText, ignoreUnmodelled: true });
    return w ? judgeWrittenScript(w, { kind: 'exec', file: bin, candidate: true }, bin, dir, ctx, level) : null;
  }
  if (kind === 'unreadable') return deny(`cannot read node_modules/.bin/${name} (${bin}: missing permission), so whether it is a shell script and what it runs cannot be verified.`);
  if (bin) {
    const own = checkScriptFile({ kind: 'exec', file: bin, candidate: true, asShell: kind === 'open' }, dir, ctx, level);
    return own ?? (kind === 'open' ? interpreterVerdict(bin, dir, ctx, level) : null);
  }
  return !quiet && ctx.budget.pkgBinsDirty && lineMentionsGuarded(ctx) ? deny(`package script: an earlier install on the line may add node_modules/.bin/${name}, and the line mentions a guarded operation, so what it runs cannot be verified. Run the install in a command of its own.`) : null;
}
function runnerBinVerdict(argv, dir, ctx, level, quiet = false, lookup = dir) {
  const name = expandVars(argv[0], ctx);
  if (name.includes('/')) return null;
  if (dir === null && !quiet && ctx.extCdUnknown === true) return deny(EXT_CD_MSG(argv.slice(0, 4).join(' ')));
  // (#352) a runner (npx, npm exec, pnpm dlx / exec, yarn exec, bunx) run after a cd the guard cannot follow, in a script file: its bin is looked up from the script's own directory and each one above it
  if (dir === null && lookup === null) {
    const v = judgeAlternatives(ctx, selfDirs(ctx), (d) => binVerdict(name, d, ctx, level, quiet, d));
    if (v) return v;
  }
  return binVerdict(name, dir, ctx, level, quiet, lookup);
}

function judgeSqlEscapes(escapes, sf, dir, ctx, level) {
  if (!escapes.length) return null;
  if (level >= MAX_NESTING) return deny(`the input ${sf.file} is nested too deeply (database clients running files that run clients) to verify.`);
  const v = judgeScoped(escapes.join('\n'), dir, ctx, level, sf);
  return v.decision === 'deny' ? deny(`the input ${sf.file} would run a shell command: ${v.reason}`) : null;
}

// Several files that feed ONE shell (`cat a b | bash`): the shell reads their texts one after the other, so they are judged joined, in the
// order the command names them, repeats included (a guarded command split across them is one command). `scan`: the text a rewriting command
// prints from them (in an order we do not know): refused when a guarded word is in the joined text, read in either order.
function checkJoinedScripts(sf, dir, ctx, level) {
  const parts = [];
  const srcs = [];
  // (`pieces`: static text a producer prints between the files, in stream order -- scriptFeedsOf)
  for (const pc of sf.pieces ?? sf.joined.map((file) => ({ file }))) {
    if (Object.hasOwn(pc, 'text')) { parts.push([pc.text]); continue; }
    const w = pc.file;
    const home = w === '~' || w.startsWith('~/') ? ctx.home + w.slice(1) : w;
    if (dir === null && sf.kind !== 'scan' && !path.isAbsolute(home)) return deny(`cannot tell which directory this runs in, so which ${w} runs cannot be verified. Use an absolute path, or chain the cd with &&.${sourceDirHint(ctx)}`);
    const abs = path.resolve(dir ?? ctx.cwd, home);
    checkDeadline(ctx.budget);
    const text = ctx.readText(abs);
    if (typeof text !== 'string') {
      if (sf.kind === 'shell' && ctx.pathExists(abs)) return deny(`cannot read the script ${w} (missing permission, a directory or larger than 1 MB), so what it runs cannot be verified.`);
      if (sf.kind === 'scan' || sf.kind === 'sql') {
        const head = ctx.readHead(abs);
        if (typeof head === 'string') return deny(`${w} is too large to verify (over 1 MB), so what it runs (or feeds a shell) cannot be known.`);
      }
    }
    // Why: a part the line writes before this command may hold what those writes put there, not what is on disk now (Codex review 3 of #50: `printf 'git pu' > a;
    // printf 'sh origin main' > b; cat a b | bash`): every text it may hold is joined with every text of the others. A content only known at run time is judged as
    // for a single script, and refused when the line mentions a guarded operation (what it adds to the join cannot be read)
    let cands = null;
    // (`own`: the line's own writes the guard places; `any`: also a command that may write anything, eval, a program the guard does not model)
    const own = writtenTo(ctx.writeFrames, abs, { exists: ctx.pathExists, readText: ctx.readText, ignoreUnmodelled: true });
    const wr = own ?? writtenTo(ctx.writeFrames, abs, { exists: ctx.pathExists, readText: ctx.readText, ignoreUnmodelled: sf.startup === true || ctx.ignoreUnmodelled === true });
    if (wr) {
      cands = own ? writtenCandidates(own, typeof text === 'string' ? text : null, (q) => ctx.readText(q), ctx.pathExists(abs)) : null;
      // (a part the line itself rewrites with a text the guard cannot build, `tr X s < src > b.sh`: the stream cannot be rebuilt; Codex recheck of a5c0e5a)
      if (own && cands === null && sf.kind !== 'scan') return deny(`${w} is rewritten earlier on the line with a text that cannot be worked out, and it is fed to one program together with other files, so what runs cannot be verified. Run the files one by one, or write the text out.`);
      if (cands === null) {
        const r = isolatedState(ctx, () => judgeWrittenScript(wr, sf, abs, dir, ctx, level)); // (a fragment: what it changes is not the line's, see R2-B2)
        if (r) return r;
        if (lineMentionsGuarded(ctx)) return deny(`${w} may be written earlier on the line with a text only known at run time, and it is fed to one program together with other files while the line mentions a guarded operation, so what runs cannot be verified. Run the files one by one, or write the text out.`);
      }
    }
    if (cands === null) {
      if (typeof text !== 'string') continue; // missing: it prints nothing
      cands = [text];
    }
    countScript(ctx.budget);
    parts.push(cands);
    srcs.push(abs);
  }
  if (!parts.length) return null;
  const readings = joinedReadings(parts);
  const back = sf.kind === 'scan' ? joinedReadings([...parts].reverse()) : []; // (a rewriting command prints them in an order we do not know)
  if (readings === null || back === null) return deny(`${sf.file} may hold too many texts together (files the line writes first), so what they run when fed to one program cannot be verified. Run the files one by one.`);
  // (one reading is the program the shell runs: what it changes carries on; of several, which one runs is not known, so each is a candidate: see judgeScoped)
  const all = [...new Set([...readings, ...back])].filter(Boolean);
  for (const t of all) {
    const v = judgeJoinedText(t, all.length > 1 ? { ...sf, candidate: true } : sf, srcs, dir, ctx, level);
    if (v) return v;
  }
  return null;
}
function judgeJoinedText(text, sf, srcs, dir, ctx, level) {
  if (sf.kind === 'scan') {
    return GUARDED_WORDS.test(text)
      ? deny(`${sf.file} are read by a command that feeds a shell, and mention a guarded operation, so what the shell runs cannot be verified. Write the command out literally.`)
      : null;
  }
  // Why: the fed text of an interpreter (`cat a b | node`) is one program, judged as program text like a single `node f.mjs`, not as shell commands
  if (sf.kind === 'interp') {
    const why = guardedCommandText(text);
    return why ? deny(`the programs ${sf.file} (fed to an interpreter together) contain a guarded command (${why}); it cannot be verified by the guard. Run the operation directly.`) : null;
  }
  // Why: the client reads the files as ONE stream (a meta-command can start in one and end in the next), so the escapes are read from the joined text
  if (sf.kind === 'sql') return judgeSqlEscapes(sqlShellEscapes(text, { family: sf.family, sources: srcs }), sf, dir, ctx, level);
  if (level >= MAX_NESTING) return deny(`the scripts ${sf.file} are nested too deeply (scripts running scripts) to verify.`);
  const v = judgeScoped(text, dir, ctx, level, sf);
  return v.decision === 'deny' ? deny(`the scripts ${sf.file} would run a blocked command: ${v.reason}`) : null;
}

// The command's own prefix assignments (`F=f.sh bash run.sh`) are in the environment of the shell it starts: the startup files and the
// script that shell runs see them. Seeded into ctx for the duration of `fn` and put back after (the line itself does not keep them).
// A value that is only known at run time makes the variable unknown (refused where it picks a file).
function withPrefixEnv(cmd, ctx, fn) {
  if (ctx.prefixFor === cmd) return fn(); // (already in this command's startup scope: what the startup file set must not be put back)
  const entries = Object.entries(cmd?.env ?? {});
  if (!entries.length) return fn();
  const values = entries.map(([k, w]) => [k, expandVars(w, ctx)]);
  const saved = values.map(([k]) => [k, Object.hasOwn(ctx.vars, k), ctx.vars[k], ctx.unsureVars.has(k), ctx.tainted.has(k)]);
  for (const [k, v] of values) {
    ctx.tainted.delete(k);
    if (DYNAMIC.test(v)) { delete ctx.vars[k]; ctx.unsureVars.add(k); } else { ctx.vars[k] = v; ctx.unsureVars.delete(k); }
  }
  try {
    return fn();
  } finally {
    for (const [k, had, val, wasUnsure, wasTainted] of saved) {
      if (had) ctx.vars[k] = val; else delete ctx.vars[k];
      if (wasUnsure) ctx.unsureVars.add(k); else ctx.unsureVars.delete(k);
      if (wasTainted) ctx.tainted.add(k); else ctx.tainted.delete(k);
    }
  }
}

// The command's own variables, then the startup files the shell it starts reads (their assignments stay), then the script (see the call): everything
// the command's shell changed in variables is put back when it is done.
function withStartupScope(cmd, ctx, fn) {
  const saved = { vars: Object.assign(Object.create(null), ctx.vars), unsure: new Set(ctx.unsureVars), tainted: new Set(ctx.tainted) };
  try {
    return withPrefixEnv(cmd, ctx, () => {
      const outer = ctx.prefixFor;
      ctx.prefixFor = cmd;
      try { return fn(); } finally { ctx.prefixFor = outer; }
    });
  } finally {
    for (const k of Object.keys(ctx.vars)) delete ctx.vars[k];
    Object.assign(ctx.vars, saved.vars);
    ctx.unsureVars.clear();
    for (const k of saved.unsure) ctx.unsureVars.add(k);
    ctx.tainted.clear();
    for (const k of saved.tainted) ctx.tainted.add(k);
  }
}

// Judge `fn` on a copy of the line's state and put every field back afterwards, whatever `fn` changed (vars, taint, branches, config, aliases):
// for a text that is only a FRAGMENT of what the shell reads, so a change it makes is not one the line can rely on or be blamed for.
// (budget is shared on purpose, as in judgeScoped.)
function lineState(ctx) {
  return {
    vars: Object.assign(Object.create(null), ctx.vars), unsureVars: new Set(ctx.unsureVars), tainted: new Set(ctx.tainted), aliasUnsure: new Set(ctx.aliasUnsure),
    gitAliases: Object.assign(Object.create(null), ctx.gitAliases), ghAliases: Object.assign(Object.create(null), ctx.ghAliases),
    branches: new Map([...ctx.branches].map(([d, e]) => [d, { ...e }])), branchesUnknown: ctx.branchesUnknown === true, cfgDirty: ctx.cfgDirty, envCfgDirty: ctx.envCfgDirty,
  };
}
function restoreLineState(ctx, saved) {
  for (const k of ['vars', 'gitAliases', 'ghAliases']) { for (const n of Object.keys(ctx[k])) delete ctx[k][n]; Object.assign(ctx[k], saved[k]); }
  for (const k of ['unsureVars', 'tainted', 'aliasUnsure']) { ctx[k].clear(); for (const n of saved[k]) ctx[k].add(n); }
  ctx.branches.clear();
  for (const [d, e] of saved.branches) ctx.branches.set(d, { ...e });
  ctx.branchesUnknown = saved.branchesUnknown;
  ctx.cfgDirty = saved.cfgDirty;
  ctx.envCfgDirty = saved.envCfgDirty;
}
function isolatedState(ctx, fn) {
  const saved = {
    vars: Object.assign(Object.create(null), ctx.vars), unsureVars: new Set(ctx.unsureVars), tainted: new Set(ctx.tainted), aliasUnsure: new Set(ctx.aliasUnsure),
    gitAliases: Object.assign(Object.create(null), ctx.gitAliases), ghAliases: Object.assign(Object.create(null), ctx.ghAliases),
    branches: new Map([...ctx.branches].map(([d, e]) => [d, { ...e }])), branchesUnknown: ctx.branchesUnknown === true, cfgDirty: ctx.cfgDirty, envCfgDirty: ctx.envCfgDirty,
  };
  try {
    return fn();
  } finally {
    for (const k of ['vars', 'gitAliases', 'ghAliases']) { for (const n of Object.keys(ctx[k])) delete ctx[k][n]; Object.assign(ctx[k], saved[k]); }
    for (const k of ['unsureVars', 'tainted', 'aliasUnsure']) { ctx[k].clear(); for (const n of saved[k]) ctx[k].add(n); }
    ctx.branches.clear();
    for (const [d, e] of saved.branches) ctx.branches.set(d, e);
    ctx.branchesUnknown = saved.branchesUnknown;
    ctx.cfgDirty = saved.cfgDirty;
    ctx.envCfgDirty = saved.envCfgDirty;
  }
}

// #352 R5, R6: a loop body runs again after it ran, so a command early in the body meets what the body itself left behind (a branch, an alias, a push.default). Every loop is judged to a FIXPOINT
// (see evalString): each loop is a range of its own (nested loops, loops one after another) with its own entry state (loopEntry); what its body MAY leave for the next iteration (the carry: loopLeft,
// taken after EVERY body command, since a `continue`, a `break` or a command that may not run ends an iteration in the middle) is the union over everything the body is judged from; the body is
// judged again from entry + carry (loopReseed) from every place it can start (a directory it moves to), until neither the carry nor the places grow. What the line does before or after the
// loop is no part of it. Only git state is carried (branches, aliases, config); variables keep the values the first pass left them, as they would be in the next iteration.
const loopEntry = (ctx) => ({
  branches: new Map([...ctx.branches].map(([d, e]) => [d, { ...e }])), git: { ...ctx.gitAliases }, gh: { ...ctx.ghAliases }, unsure: new Set(ctx.aliasUnsure), cfg: ctx.cfgDirty, envCfg: ctx.envCfgDirty,
});
const newLoopLeft = () => ({ moved: new Set(), redefined: new Set(), cfg: false, envCfg: false });
const carrySize = (left) => left.moved.size + left.redefined.size + (left.cfg ? 1 : 0) + (left.envCfg ? 1 : 0); // (a carry only grows: its size says whether it did)
// (adds to `left` whatever the walk changed since `entry`: directories whose branch differs, alias keys whose text differs or that were marked unsure, config that became dirty)
function loopLeft(ctx, entry, left) {
  for (const d of new Set([...entry.branches.keys(), ...ctx.branches.keys()])) {
    const a = entry.branches.get(d);
    const b = ctx.branches.get(d);
    if (a?.name !== b?.name || a?.trackMain !== b?.trackMain) left.moved.add(d);
  }
  for (const [kind, was, now] of [['git', entry.git, ctx.gitAliases], ['gh', entry.gh, ctx.ghAliases]]) {
    for (const n of new Set([...Object.keys(was), ...Object.keys(now)])) if (was[n] !== now[n]) left.redefined.add(`${kind}:${n}`);
  }
  // (a mark made without a change to the map: judgeAlternatives restores the map and leaves only the mark)
  for (const n of ctx.aliasUnsure) if (!entry.unsure.has(n)) left.redefined.add(n);
  if (ctx.cfgDirty && !entry.cfg) left.cfg = true;
  if (ctx.envCfgDirty && !entry.envCfg) left.envCfg = true;
  return left;
}
// (the marks alone: a branch is unknown, an alias unsure, a config dirty, as after a loop that may have run any number of times)
function loopMark(ctx, left) {
  for (const d of left.moved) ctx.branches.set(d, { name: null, trackMain: false });
  for (const a of left.redefined) ctx.aliasUnsure.add(a);
  if (left.cfg) ctx.cfgDirty = true;
  if (left.envCfg) ctx.envCfgDirty = true;
}
// (the state the next iteration starts in: the entry state with the marks)
function loopReseed(ctx, entry, left) {
  for (const [k, was] of [['gitAliases', entry.git], ['ghAliases', entry.gh]]) { for (const n of Object.keys(ctx[k])) delete ctx[k][n]; Object.assign(ctx[k], was); }
  ctx.aliasUnsure.clear();
  for (const n of entry.unsure) ctx.aliasUnsure.add(n);
  ctx.branches.clear();
  for (const [d, e] of entry.branches) ctx.branches.set(d, { ...e });
  ctx.cfgDirty = entry.cfg;
  ctx.envCfgDirty = entry.envCfg;
  loopMark(ctx, left);
}
// #352 R8-B1: the git state a command may change, for the may-not-run rule (evalString): branches, aliases (and the marks of unsure ones), repository / global config. Compared before and after a command.
const stateMark = (ctx) => ({ log: aliasLogLen(ctx), blog: (ctx.budget.branchLog ??= []).length, branches: new Map([...ctx.branches].map(([d, e]) => [d, { ...e }])), git: { ...ctx.gitAliases }, gh: { ...ctx.ghAliases }, unsure: new Set(ctx.aliasUnsure), cfg: ctx.cfgDirty, envCfg: ctx.envCfgDirty });
function stateChanged(ctx, was) {
  if (!was) return false;
  // (#352 R40-B1: a write put back later in the same command (an eval'd text with an `exit` between) is a change too: the logs grew)
  if (aliasLogLen(ctx) !== was.log || (ctx.budget.branchLog ??= []).length !== was.blog) return true;
  if (ctx.cfgDirty !== was.cfg || ctx.envCfgDirty !== was.envCfg || ctx.aliasUnsure.size !== was.unsure.size) return true;
  for (const n of ctx.aliasUnsure) if (!was.unsure.has(n)) return true;
  for (const [then, now] of [[was.git, ctx.gitAliases], [was.gh, ctx.ghAliases]]) {
    for (const n of new Set([...Object.keys(then), ...Object.keys(now)])) if (then[n] !== now[n]) return true;
  }
  if (ctx.branches.size !== was.branches.size) return true;
  for (const [d, e] of ctx.branches) { const a = was.branches.get(d); if (!a || a.name !== e.name || a.trackMain !== e.trackMain) return true; }
  return false;
}
const MAX_LOOP_STARTS = 4;
const MAX_LOOP_PASSES = 12; // (the passes over one loop's body, from every start and every growth of the carry: more is refused)
const MAX_READING_PASSES = 4; // (the passes over all readings of a loop word, each with what the others left)
// (R7-F3: no input is known to reach MAX_READING_PASSES, so no test names its refusal: the carry holds only what a body leaves whatever state it started from, and the starts are capped at MAX_LOOP_STARTS + 1,
// so every reading has contributed everything it can by the second pass; the bound is the fail-closed end of the loop, kept in case a later change makes a reading depend on what another left. MAX_LOOP_PASSES is reached: see guard-loop-fixpoint.test.mjs)
// #352 R36 (the final simple rule): NO redirection is firm. Any redirection on a cd / dir changer / state-changing command may keep it from running: `< /missing`, `> /missing/f`, a here-document (zsh writes it to a
// temporary file first, and `TMPPREFIX=/missing/x` makes that fail), and even the ones that look unable to fail: a copy of a closed descriptor (`exec 2>&-; cd d >&2`: bad descriptor) and a lowered descriptor limit
// (`ulimit -S -n 3; cd d 2>/dev/null`: too many open files) fail, and then the command does not run at all (`cd d < /missing` stays where it was). So only a command with no redirection is trusted.
const redirectsFirm = (rs) => (rs ?? []).length === 0;
// (#1378 R3-B2: the one exception, for a cd in a loop body: its ONLY redirects send stderr to a literal file (`2>f`, `2>>f`) or onto stdout (`2>&1`), so a failed redirect can only fail the cd; with a plain leave directly after it (`|| continue` / `|| break` / `|| exit`)
// the failure ends the body and the rest of it runs only after a cd that moved. A stdin / stdout redirect, `&>`, `>&2`, a here-string, a target that expands (`$`, backtick, glob, `~`, brace) or has other characters: not covered)
const STDERR_FILE = /^[A-Za-z0-9_@%+:,./-]+$/;
const stderrOnly = (rs) => (rs ?? []).length > 0 && rs.every((r) => String(r.fd) === '2' && typeof r.target === 'string' && (((r.op === '>' || r.op === '>>') && STDERR_FILE.test(r.target)) || (r.op === '>&' && r.target === '&1')));
// #699 (the failure group of a loop body, `cd D || { echo no >&2; continue; }`), a model of its own. #1026 tried it on the non-loop failGroup / restoreAfterGroup machinery (a restore that assumes the group's last command ends the shell):
// four review rounds found 6, 2, 5 and 3 holes and the owner cut it. Nothing here restores or snapshots anything. THE MODEL:
//  1. Read ONLY: in a loop body, a plain `cd` that the plain-leave rule already trusts (a loopOnly tracker: no wrapper, `;`-led, not negated / piped / background, no redirect but #1378's stderr-only ones)
//     followed right away by `|| { H1; …; Hn; }`: ONE flat top-level brace group, nothing before it joined to the cd.
//  2. The group is flat: every command of it is at the cd's level plus exactly the group's own level (no nested group / if / loop / subshell / `$( )` / `bash -c` / coproc: their commands sit one level deeper or at depth > 0),
//     in the cd's loop, one per `;` or line (the first reached by `||`), not in a pipeline, not in the background, not negated, no wrapper, no env prefix, no bare assignment, no redirect on the closer.
//  3. H1..Hn-1 are INERT: the bare word echo / printf / : / true / false / exit, output only to a descriptor or /dev/null, no expansion that assigns (`$((`, `${x=…}`, printf -v), no PATH on the line, no package-script bin
//     directory: nothing a handler does can change the directory, a branch, a variable or the shell. Hn is a plain `exit` / `continue` / `break` (plainLeave: this loop, no count, no redirect, not in a child).
//  4. Then it IS the plain `cd D || exit|continue|break` the walk already knows: the cd is proven for the commands AFTER the group, within the body, and the tracker is forgotten where the body ends (settle: kept
//     through the handler, proven at Hn, soft as for the plain leave); the next iteration's start places are read as for it (loopEndDirs: a `continue` also starts one where the cd stood).
//  5. Anything else falls back to today's reading: the tracker is forgotten at the group's first command, the next `;` forgets what the cd moved, loopEndDirs adds the cd's target as a place the body may end in. Nothing is
//     proven FOR the handler: it ran where the cd failed, which is why a handler with a push, a switch, a cd or a write is not read at all. Only `cd`: a switch / pushd followed by a group is not read.
// Returns the index of Hn (the command that leaves), or -1.
const HANDLER_FD = /^&(?:\d+|-)$/;
const handlerInert = (x, cmds, ctx) => {
  if (!INERT_DATA.has(x.argv[0]) || x.viaRunner || x.binPath || typeof ctx.scriptBinDir === 'string') return false;
  if (x.argv.some((w) => /\$\(\(|\$\[|\$\{[^}]*=/.test(String(w))) || (x.argv[0] === 'printf' && x.argv.some((w) => /^-v/.test(String(w))))) return false;
  if (!(x.redirects ?? []).every((r) => ['>', '>>', '>&', '&>', '&>>'].includes(r.op) && (r.target === '/dev/null' || (r.op === '>&' && HANDLER_FD.test(String(r.target ?? '')))))) return false;
  return !cmds.some((y) => Object.keys(y.env ?? {}).some((k) => /^PATH$/i.test(k)) || y.argv.some((w) => /(?:^|[^A-Za-z_])PATH(?![A-Za-z_])/.test(String(w)))); // (a PATH the line sets or reads can make `echo` a program)
};
function leaveGroupEnd(cmds, i, ctx) {
  const c = cmds[i];
  const first = cmds[i + 1];
  if (c === undefined || first === undefined || cmds.truncated || cmds.dynamic || cmds.ctlBroken || c.argv[0] !== 'cd') return -1;
  if (c.sep !== ';' || c.ctl?.loop !== true || c.ctl.fn || c.ctl.trap || c.ctl.cond || !(c.loops?.length > 0) || c.wrapped === true || c.spawn === true || c.bg === true || c.maybeBg === true || c.pipe === true || c.negated === true) return -1;
  const n = c.up?.length ?? 0;
  const level = first.up?.[n];
  // (an `if` / `while` after || has the same level: the parser's `group` mark (R1-B1: a `{ }` group, not an if / else / elif arm, not a coprocess: `co`) and the raw text tell a group. `{` and a line end: the parser drops the brace, the first command is joined by `;` and its text is the bare command)
  const opened = first.sep === '||' && /^\{\s/.test(first.raw ?? '');
  if (level === undefined || level.kind !== 'blk' || level.group !== true || level.co === true || level.sep !== '||' || !(opened || (first.sep === ';' && first.argv.length > 0 && (first.raw ?? '').trimStart().startsWith(first.argv[0])))) return -1;
  const ownUp = cmds.loopUps?.get(c.loops.at(-1));
  let to = i + 1;
  while (to + 1 < cmds.length && cmds[to + 1].up?.[n] === level) to++;
  for (let k = i + 1; k <= to; k++) {
    const x = cmds[k];
    const word = (k === i + 1 && opened ? (x.raw ?? '').replace(/^\{\s+/, '') : (x.raw ?? '')).trimStart();
    if (x.up?.length !== n + 1 || x.up[n] !== level || !c.up.every((u, m) => x.up[m] === u) || (x.depth ?? 0) !== (c.depth ?? 0) || x.loops?.length !== c.loops.length || !x.loops.every((l, m) => l === c.loops[m])) return -1;
    if (x.sep !== (k === i + 1 && opened ? '||' : ';') || x.argv.length === 0 || !word.startsWith(x.argv[0]) || Object.keys(x.env ?? {}).length > 0) return -1;
    if (x.ctl?.loop !== true || x.ctl.fn || x.ctl.trap || x.bg === true || x.maybeBg === true || x.pipe === true || x.negated === true || x.wrapped === true || x.spawn === true || x.paren === true) return -1;
    if (k < to ? !handlerInert(x, cmds, ctx) : !plainLeave(x, c.loops, ownUp)) return -1;
  }
  const after = cmds[to + 1];
  return after === undefined || ((after.sep === ';' || after.sep === '&&') && !(after.argv.length === 0 && (after.redirects ?? []).length > 0)) ? to : -1;
}
// (the leave right after cmds[i], the checks the tracker repeats where it consumes it: the next command is reached by `||` on the same level, is a plain leave of this body, and no pipe, `&` or redirected closer follows it)
const leaveFollows = (cmds, i, c, ctx) => {
  const next = cmds[i + 1];
  if (leaveGroupEnd(cmds, i, ctx) >= 0) return true; // (#699: the inert failure group, see leaveGroupEnd)
  return next !== undefined && next.sep === '||' && (next.up?.length ?? 0) === (c.up?.length ?? 0) && plainLeave(next, c.loops, cmds.loopUps?.get(c.loops?.at(-1)))
    && cmds[i + 2]?.sep !== '|' && cmds[i + 2]?.sep !== '&' && !(cmds[i + 2] !== undefined && cmds[i + 2].argv.length === 0 && (cmds[i + 2].redirects ?? []).length > 0);
};
const redirectedCdLeaves = (cmds, i, c, ctx) => i !== undefined && baseName(c.argv[0]) === 'cd' && c.wrapped !== true && stderrOnly(c.redirects) && leaveFollows(cmds, i, c, ctx);
// (the closer of a { } group: listed as a command of no words in the group, after its last one, its raw text starting with the `}`; one with no raw text is taken for a closer, the rule only erring toward unknown.
// A bare `>x` or `A=1 < f` in the group is a command of its own: it fails alone)
const isCloser = (x) => !x.argv.length && (typeof x.raw !== 'string' || /^\s*\}/.test(x.raw));
// (#352 R37-F2: the level (up) and the depth (the number of loops it is in, itself included) of a loop's own commands. The depth is exact from the id (any command of the range lists it in its loops); the level is the one the
// parser opened the loop at (cmds.loopUps). Neither is inferred from the shortest command of the range: with no command at the loop's own level (a while / until header that is a group or a loop, the whole body in { } groups
// or inner loops) that one is too deep, and a cd back that never ran (a failing redirection on its group, a loop that runs zero times) was trusted. Not known (marks not to be trusted): the shortest over the range.)
function loopOwnLevel(cmds, loop) {
  const at = cmds[loop.start]?.loops?.indexOf(loop.id) ?? -1;
  const up = cmds.loopUps?.get(loop.id);
  if (at >= 0 && up !== undefined) return { up, depth: at + 1 };
  let low = cmds[loop.start]?.up ?? [];
  let depth = cmds[loop.start]?.loops?.length ?? 0;
  for (let j = loop.start + 1; j < loop.end; j++) {
    if ((cmds[j].up?.length ?? 0) < low.length) low = cmds[j].up ?? [];
    depth = Math.min(depth, cmds[j].loops?.length ?? 0);
  }
  return { up: low, depth };
}
// The directories a loop body (commands loop.start .. loop.end) can end in when it starts in `from`: its cd / pushd / popd in order, outside any subshell of its own (a cd there is lost with the subshell). null: a place
// that cannot be named. #352 R35 (ONE rule, an ALLOWLIST): a cd REPLACES the places the body may be in only when it surely runs whenever the body reaches it (surelyHere); any other ADDS its target to them, and
// a `continue` that reaches this loop ends an iteration where it stands (its places are ends as well).
function loopEndDirs(cmds, loop, from, ctx, cdp) {
  let own = Infinity;
  for (let j = loop.start; j < loop.end; j++) own = Math.min(own, cmds[j].grp?.length ?? 0);
  const { up: ownUp, depth: ownLoops } = loopOwnLevel(cmds, loop);
  // (a command in a subshell of the body, in a text a new process runs, in a `coproc { }` group (a background child) or one a wrapper started does not move this shell, nor continue its loop: one in a text the loop is itself in does, R10-B1)
  const elsewhere = (x) => (x.grp?.length ?? 0) > own || x.spawn || x.up?.some((u) => (u.proc || u.co === true) && !ownUp.includes(u));
  // (a level between the loop and the command is surely entered when the command is: a { } group with no redirection that can fail on its closer (listed as a command of no words in the group, after its
  // last one), an eval text whose eval has none; an if / case branch, a loop or function body is not (the command's ctl / loops say so))
  const entered = (u, k) => {
    if (u.kind === 'brace') {
      for (let m = k + 1; m < cmds.length && cmds[m].up?.includes(u); m++) if (isCloser(cmds[m]) && !redirectsFirm(cmds[m].redirects)) return false;
      return true;
    }
    if (u.kind === 'text') {
      let m = k - 1;
      while (m >= 0 && cmds[m].up?.includes(u)) m--;
      return m >= 0 && redirectsFirm(cmds[m].redirects);
    }
    return u.kind === 'blk';
  };
  // (the command surely runs in this shell whenever the body reaches it: after `;` (first of its list), at the loop's own loop depth (a loop inside the body may run zero times), not in a branch, a function or
  // trap body, not negated, not a pipeline stage or in the background, no redirection that can fail on it, and every level between the loop and it entered by `;` (not behind && / || / &: `false && eval 'cd d'`))
  const surelyHere = (x, k) => x.sep === ';' && !x.ctl?.cond && !x.ctl?.fn && !x.ctl?.trap && x.negated !== true && x.bg !== true && x.maybeBg !== true && x.pipe !== true
    && cmds[k + 1]?.sep !== '|' && cmds[k + 1]?.sep !== '&' && (redirectsFirm(x.redirects) || redirectedCdLeaves(cmds, k, x, ctx)) && (x.loops?.length ?? 0) <= ownLoops
    && (x.up ?? []).slice(ownUp.length).every((u) => u.sep === ';' && u.kind !== 'sub' && !u.proc && entered(u, k));
  // (`continue N` goes on with the loop N levels out, counted from the command's own; a count that is not a plain number may reach any)
  const continuesThis = (x) => {
    const n = x.argv.length === 1 ? 1 : x.argv.length === 2 && /^\d+$/.test(x.argv[1]) ? Number(x.argv[1]) : 0;
    return n < 1 || Math.max(1, (x.loops?.length ?? 0) - n + 1) === ownLoops;
  };
  let dirs = [from];
  const ends = [];
  for (let j = loop.start; j < loop.end; j++) {
    const c = cmds[j];
    const nm = c.argv.length ? baseName(c.argv[0]) : '';
    if (nm === 'continue' && !elsewhere(c) && continuesThis(c)) { ends.push(...dirs); continue; } // (#352 R35-B2: the next iteration starts where the continue stands; a `break` / `return` starts none)
    if (!DIR_CHANGERS.includes(nm) || elsewhere(c)) continue;
    const next = cmds[j + 1];
    // (#427: the same rule as the files guard's cd narrowing: only a plain `exit` leaves, and no redirection on the closer of its group, `{ exit 1; } < f`)
    // (#694: the one "leaves the body" rule, plainLeave: a plain `continue` / `break` of this loop leaves it too, for a cd directly in the body: `cd d || continue` ends the iteration in the places the body was in before the cd (the cd failed),
    // a `break` / `exit` starts no iteration. The inert failure-group form `|| { echo no >&2; continue; }` is read by leaveGroupEnd, #699; any other group stays refused in loop texts)
    // (R5-F1: a plain exit keeps main's rule, at any level (`cd d || { exit 1; }`); the same-level test is for the jumps only. #1055: but not out of a subshell or a coprocess level below the cd, `cd d || coproc { exit 1; }` / `|| ( exit 1 )` end only a child, the shell stays where it was)
    const nextSep = (next?.up?.length ?? 0) > (c.up?.length ?? 0) ? next.up[c.up?.length ?? 0]?.sep : next?.sep; // (the operator that reaches `next`: a `( … )` group's first command carries `;`, the group's own `||` is on its level)
    const group = leaveGroupEnd(cmds, j, ctx); // (#699: an inert failure group of this cd leaves as the plain form does: its handler runs only where the cd failed and moves nothing, its last command leaves)
    const orExits = group >= 0 || nextSep === '||' && ((plainExit(next) && (next.up ?? []).slice(c.up?.length ?? 0).every((e) => e.kind !== 'sub' && e.co !== true)) || ((next.up?.length ?? 0) === (c.up?.length ?? 0) && plainLeave(next, c.loops, cmds.loopUps?.get(c.loops?.at(-1))))) && cmds[j + 2]?.sep !== '|' && cmds[j + 2]?.sep !== '&'
      && !(cmds[j + 2] !== undefined && cmds[j + 2].argv.length === 0 && (cmds[j + 2].redirects ?? []).length > 0);
    const sure = surelyHere(c, j) && !(nextSep === '||' && !orExits);
    let moved = dirs.map((d) => (nm === 'chdir' || c.extCd === true ? null : nextDir(d, nm, c.argv, ctx, cdp, c.env ?? {}))); // (#425 R1-F2: chdir leaves the directory unknown; T2: so does a cd behind `time` / `command`)
    // (`cd a && cd b`: the second runs only when the first did, so the pair either moves twice or not at all. #352 R28-F1: only when the second moves this shell as surely as the first:
    // not started by a wrapper or in a process of its own, not chdir (no builtin in bash), no redirection that may fail it, not a pipeline stage or in the background, in the first's own level; and neither is
    // negated (`! cd a && cd b`: b runs only when a failed). Else the general rule keeps a as a place the body may end in.)
    const surely = (x, k) => !elsewhere(x) && baseName(x.argv[0]) !== 'chdir' && redirectsFirm(x.redirects) && !x.ctl?.cond
      && x.negated !== true && x.bg !== true && x.maybeBg !== true && x.pipe !== true && cmds[k + 1]?.sep !== '|' && cmds[k + 1]?.sep !== '&'
      && (x.loops?.length ?? 0) === (c.loops?.length ?? 0) && (x.up?.length ?? 0) === (c.up?.length ?? 0) && (x.up ?? []).every((u, m) => c.up[m] === u);
    if (sure && next?.sep === '&&' && next.argv.length && DIR_CHANGERS.includes(baseName(next.argv[0])) && surely(next, j + 1)) {
      const after = moved.map((d) => (next.extCd === true ? null : nextDir(d, baseName(next.argv[0]), next.argv, ctx, cdp, next.env ?? {})));
      moved = [...dirs, ...after];
      j++;
    }
    // (#352 R35-F1: a cd in a loop inside the body may run any number of times: one that moves again from where it took the shell (`cd ..`) leads to places that cannot be listed)
    if ((c.loops?.length ?? 0) > ownLoops && moved.some((d) => d === null || nextDir(d, nm, c.argv, ctx, cdp, c.env ?? {}) !== d)) moved.push(null);
    if (sure && orExits) { if ((group >= 0 ? cmds[group] : next).argv[0] === 'continue') ends.push(...dirs); j = group >= 0 ? group : j + 1; } // (the leaving command, and the inert handler before it, are skipped: they ran only when the cd failed)
    dirs = [...new Set(sure ? moved : [...dirs, ...moved])];
    if (dirs.length > 8) return [null];
  }
  const all = [...new Set([...ends, ...dirs])];
  return all.length > 8 ? [null] : all;
}
// The loops of a command list as [start, end) ranges of the commands the parser marks as in that loop (cmd.loops: the `for` / `while` header, its condition and its body), by the index they start at,
// outermost first: a loop inside a loop is a range of its own inside the outer one, and so is each of two loops with nothing between them. Marks not to be trusted (cmds.ctlBroken): one range from the first loop header on.
const LOOP_HEAD = /^\s*(?:while|until|for|select|repeat|foreach)(?=[\s;&|(){]|$)/;
function loopRangesOf(cmds) {
  const out = new Map();
  if (cmds.truncated) return out;
  if (cmds.ctlBroken) {
    const head = cmds.findIndex((c) => LOOP_HEAD.test(c.raw ?? '') || ['for', 'select'].includes(c.argv[0]));
    if (head >= 0) out.set(head, [{ id: 'broken', start: head, end: cmds.length }]);
    return out;
  }
  const byId = new Map();
  for (let i = 0; i < cmds.length; i++) {
    for (const id of cmds[i].loops ?? []) {
      const r = byId.get(id);
      if (r) r.end = i + 1;
      else {
        const made = { id, start: i, end: i + 1 };
        byId.set(id, made);
        if (!out.has(i)) out.set(i, []);
        out.get(i).push(made);
      }
    }
  }
  return out;
}

// Why: an earlier command on the line wrote (or may have written) the script about to be judged (cp f.sh n.sh; bash n.sh): judge each content it may
// hold. Static text and the files copied / catted into it are judged like the script; a file a rewriting command computes it from is scanned for
// guarded words; content that only exists at run time (curl -o, a program's output, a missing script after a command we do not model) is
// judged like a script named at run time: refused when the line mentions a guarded operation.
// Does the command line (the whole line, not a script judged inside it) contain a guarded command, with prose masked (git commit -m, gh --body ...; a
// heredoc body that feeds a non-shell is not a command at all)? The detector is the one used for interpreter files, plus the protection / ruleset /
// issue-close shapes of gh and git.
// The line as the guard reads it: every command's words without the values of prose flags (commit -m, --body ...). A heredoc body is not part of it.
// (a `git ... commit` command: the only one whose clustered flags -qm, -am, -qam are read as -m)
const isCommit = (argv) => baseName(argv[0] ?? '') === 'git' && argv.slice(1).includes('commit');
function maskedLine(ctx) {
  ctx.lineMasked ??= simpleCommands(ctx.lineText).filter((c) => c.argv.length).map((c) => [c.argv[0], ...dataLessArgs(c.argv.slice(1), isCommit(c.argv))].join(' ')).join('\n');
  return ctx.lineMasked;
}
// ... a guarded command, or (strictly) a guarded word: the masked line as written and with its quotes and escapes stripped
// (t11: a JavaScript method call -- `mounts.rw.push(x)`, `_.merge(a, b)` in a `node -e` program -- is no git subcommand: the name follows a dot that is part of the same word, with something to its
// left (`x.push(`). A bare `push(` or `.push(` is not excluded: in zsh `push(N)` is a glob with a qualifier that names the file `push`.)
const JS_METHOD_CALL = /[\w$\])]\.(?:push|merge)\(/gi;
const mentionsGuardedWord = (text) => GUARDED_WORDS.test(text.replace(JS_METHOD_CALL, '('));
function lineMentionsGuarded(ctx) {
  const m = maskedLine(ctx);
  return lineHoldsGuardedCommand(ctx) || mentionsGuardedWord(m) || mentionsGuardedWord(m.replace(/['"`\\]/g, ''));
}

function lineHoldsGuardedCommand(ctx) {
  if (ctx.lineHolds === undefined) {
    ctx.lineHolds = false;
    for (const c of simpleCommands(ctx.lineText)) {
      if (!c.argv.length) continue;
      const args = dataLessArgs(c.argv.slice(1), isCommit(c.argv));
      const text = [c.argv[0], ...args].join(' ');
      // (a push whose destination merely STARTS with main / master counts too: printf '%.19s' can cut a longer word down to it)
      if (guardedCommandText(text) || /git\s+(?:-\S+\s+)*push\b[^;&|\n]*\b(?:main|master)/i.test(text) || (['git', 'gh'].includes(baseName(c.argv[0])) && /(?:^|\s)(?:protection|ruleset|rulesets)(?=\s|$)|issue\s+close/i.test(text))) { ctx.lineHolds = true; break; }
    }
  }
  return ctx.lineHolds;
}

function judgeWrittenScript(w, sf, abs, dir, ctx, level) {
  // a source or a text judged clean once in this state is not judged again for the next script it may reach (a write whose target is only known at run time
  // reaches every script on the line, and the scripts it was copied from are the same files each time)
  const state = stateFingerprint(ctx, dir, level);
  const done = (ctx.budget.writtenOk ??= new Set());
  const once = (key, judge) => {
    const k = `${sf.kind}\u0000${sf.splits === true}\u0000${key}\u0000${state}`; // (#746 item 5: a text judged with split words is not judged for a shell that does not split)
    if (done.has(k)) return null;
    const r = judge();
    if (!r) done.add(k);
    return r;
  };
  for (const t of w.texts) {
    for (const v of new Set([t, expandVars(t, ctx)])) {
      const r = once(`T${v}`, () => judgeScriptText(v, sf, abs, dir, ctx, level));
      if (r) return r;
    }
  }
  for (const [list, kind] of [[w.files, sf.kind], [w.scans, 'scan']]) {
    for (const file of list) {
      const r = once(`F${kind}\u0000${file}`, () => checkScriptFile({ kind, file, candidate: true, sourced: sf.sourced, noWrites: true }, dir, ctx, level));
      if (r) return r;
    }
  }
  // the whole text several writes build together (appends, cat A B): no piece holds what the file runs
  for (const text of w.joined) {
    for (const v of new Set([text, expandVars(text, ctx)])) {
      const r = once(`T${v}`, () => judgeScriptText(v, sf, abs, dir, ctx, level));
      if (r) return r;
    }
  }
  if (w.pieces && w.wrappers.length) return deny(`the script ${sf.file} is written by ${w.wrappers.map((n) => `\`${n}\``).join('/')}'s own log or output option earlier on the line; the guard cannot follow its content, so what it runs cannot be verified. Do not run a wrapper's log file as a script.`);
  if (w.pieces) return deny(`the script ${sf.file} is built from pieces at run time (several writes on the line put its text together, and one of them cannot be read), so what it runs cannot be verified. Write the file out in one piece.`);
  // text the line itself wrote but we cannot compute exactly (printf %.4s, %b, an escape we cannot read, echo dialects) is agent-written, not data
  if (w.authored) return deny(`the script ${sf.file} is written by this line with text that cannot be worked out exactly (a printf / echo conversion or escape), so what it runs cannot be verified. Write the file out in plain text.`);
  // an inline program that writes the script: judged by its own text (string concatenation joined)
  for (const prog of w.programs) {
    for (const v of flattenProgram(prog)) {
      const why = guardedCommandText(v);
      if (why || GUARDED_WORDS.test(v)) return deny(`the script ${sf.file} is written by an inline program that mentions a guarded operation${why ? ` (${why})` : ''}, so what it runs cannot be verified. Write the file out literally.`);
    }
  }
  // content only known at run time matters when the line (prose such as a commit message masked) mentions a guarded operation
  if (w.unknown && lineMentionsGuarded(ctx)) {
    return deny(`the script ${sf.file} may have been written by an earlier command on the line (its content is only known at run time) and the line mentions a guarded operation, so what it runs cannot be verified. Write the file out literally.`);
  }
  return null;
}

// (Inside it a missing file is not "something the line may have created": that verdict does not depend on the line; the line's own WRITES still count.)
// Why: the real home's startup files (~/.bash_profile, ~/.zshenv ...) are not named by any word of the line, and what they run does not
// depend on it. They are judged as an evaluation of their own (the line's variable state, but the guarded words of the FILE's text,
// not of the line, decide whether a run-time name in it is refused) and the verdict is kept for the whole evaluation, so a line with
// many shells reads each file once. An explicit one (BASH_ENV=, ZDOTDIR=, HOME=, --rcfile) is judged in the line's context instead.
// The variables the line has set before that shell starts (and its own prefix, `NVM_DIR=d bash -l`) are inherited: a file that sources
// "$NVM_DIR/nvm.sh" runs d/nvm.sh, and a value that is unknown makes that name unknown (refused). The memo is keyed on that state.
// The startup files a shell reads (startupFilesOf), in the order it reads them: the first denial, else null.
function judgeStartupList(list, c, dir, ctx, level) {
  for (const st of list) {
    // the real home's file (no word on the line names it) is judged on its own, once: see implicitStartupVerdict
    if (st.implicit) {
      const v = implicitStartupVerdict(st, ctx, c, dir);
      if (v) return v;
      continue;
    }
    // the shell sees the command's own prefix variables (`F=f.sh BASH_ENV=rc bash -c :` where rc sources "$F")
    const v = withPrefixEnv(c, ctx, () => {
      // a clean verdict is reused only in the very same state (it depends on the variables, branches and config the line has set so far, and on
      // what the line may have written), never for a run-time name
      const key = st.ambiguous ? null : `${st.file}\u0000${unmodelledBefore(ctx.writeFrames)}\u0000${stateFingerprint(ctx, dir, level)}`;
      if (key !== null) {
        if (ctx.budget.startupOk.has(key)) {
          // Why: a sourced startup file (BASH_ENV=rc) leaves its variables, branch and config behind for the script that follows: a memo hit replays them (same state in, same state out)
          const fx = ctx.budget.startupFx?.get(key);
          if (fx) restoreLineState(ctx, fx);
          return null;
        }
        ctx.budget.startupOk.add(key); // marked first, so a startup file that starts shells itself is not judged again and again (a denial ends the evaluation)
      }
      const verdict = checkScriptFile(st, dir, ctx, level);
      if (key !== null && !verdict && st.sourced) (ctx.budget.startupFx ??= new Map()).set(key, lineState(ctx));
      return verdict;
    });
    if (v) return v;
  }
  return null;
}

function implicitStartupVerdict(st, ctx, cmd, dir) {
  const vars = Object.assign(Object.create(null), ctx.vars);
  const unsure = new Set(ctx.unsureVars);
  for (const [k, v] of Object.entries({ ...ctx.vars, ...Object.fromEntries(Object.entries(cmd?.env ?? {}).map(([k, w]) => [k, expandVars(w, ctx)])) })) {
    if (DYNAMIC.test(v)) { delete vars[k]; unsure.add(k); } else { vars[k] = v; unsure.delete(k); }
  }
  const rec = { kind: 'shell', file: st.file, startup: true };
  const fresh = {
    ...ctx, typedLine: false, ignoreUnmodelled: true, fullText: '', vars, unsureVars: unsure, tainted: new Set(ctx.tainted), aliasUnsure: new Set(ctx.aliasUnsure),
    gitAliases: Object.assign(Object.create(null), ctx.gitAliases), ghAliases: Object.assign(Object.create(null), ctx.ghAliases), branches: new Map(ctx.branches), // (no prototype: `gh constructor …` is no alias)
  };
  // the shell starts where the command runs (`cd sub && NVM_DIR=d bash -l`); an unknown directory (null) makes a relative name in the file unknowable
  const key = `${st.file}\u0000${stateFingerprint(fresh, dir, 0)}`;
  const memo = (ctx.budget.implicitStartup ??= new Map());
  // The file runs in the same repository as the line: a branch it switches, config it changes and aliases it defines are real, so what the
  // judgement changed in its copy is carried back into the line's state (the memo keeps it with the verdict: same state in, same state out).
  const carry = (r) => {
    for (const [d, e] of r.branches) if (ctx.branches.get(d) !== e) ctx.branches.set(d, e);
    if (r.branchesUnknown) ctx.branchesUnknown = true;
    if (r.cfgDirty) ctx.cfgDirty = true;
    if (r.ghRepoDirty) ctx.ghRepoDirty = true;
    Object.assign(ctx.gitAliases, r.git);
    Object.assign(ctx.ghAliases, r.gh);
    for (const n of r.unsure) ctx.aliasUnsure.add(n);
    return r.verdict;
  };
  // a verdict that leaned on "a missing script may have been created by a command we do not model" is reused only while that is as true as it was
  const flag = unmodelledBefore(ctx.writeFrames);
  const known = memo.get(key);
  if (known && (!known.sens || known.flag === flag)) return carry(known);
  const seen0 = ctx.budget.unmodelledSeen ?? 0;
  const pending = { verdict: null, branches: new Map(), branchesUnknown: false, cfgDirty: false, git: {}, gh: {}, unsure: [], sens: false, flag };
  memo.set(key, pending); // marked first: a startup file that starts shells itself finds this entry, not itself again
  const text = ctx.readText(path.resolve(ctx.home, st.file.replace(/^~\/?/, '')));
  fresh.fullText = typeof text === 'string' ? text : '';
  const v = checkScriptFile(rec, dir, fresh, 0);
  const done = {
    verdict: v, branches: new Map(fresh.branches), branchesUnknown: fresh.branchesUnknown === true, cfgDirty: fresh.cfgDirty, ghRepoDirty: fresh.ghRepoDirty === true, git: { ...fresh.gitAliases }, gh: { ...fresh.ghAliases }, unsure: [...fresh.aliasUnsure],
    sens: (ctx.budget.unmodelledSeen ?? 0) !== seen0, flag,
  };
  memo.set(key, done);
  return carry(done);
}

// Variables set inside a script do not leave a child shell (`bash f.sh`, `./f`): the line's own values stay. `source` does
// change the caller's variables, which is believed for a named file; a candidate that may or may not be the sourced file
// puts the line's old values back and marks the variables it set as uncertain (a later use is also unknown at run time).
// What a script judged here may change, by ctx field:
//   vars, tainted, unsureVars     shell-local: die with a child shell (restored), a speculative source taints them (below)
//   branches                      repository state: a child really switches the branch, but it may have ended before the change (exit, return, set -e, a failing `cd d || exit`) and its caller goes on,
//                                 so what a text that runs in a child process (or ends early on its own) changed, or may have changed, is an unknown branch for the caller
//                                 (#352 R38-F2, owner: a script's change never carries over to its caller); a speculative candidate may not run at all: the same rule
//   cfgDirty, envCfgDirty         repository/global config: only ever set, never restored (a candidate that may not run
//                                 still leaves them dirty); envCfgDirty is recomputed from vars AND tainted names
//   gitAliases, ghAliases         config on disk: kept; one a speculative candidate (re)defines is also unsure (aliasUnsure)
//   cwd, home, fullText, readers  constants of the evaluation; budget (script reads, deadline, expansion) is shared on purpose (never restored)
// (a `cd` inside a sourced file is not followed: evalString's directory is local to each call)
function judgeScoped(text, dir, ctx, level, sf, child = false) {
  if (text.length > MAX_LINE_CHARS) return judgeLongText(text);
  // Why (#81 Codex R1-B1): the names a text assigns (assignedOf) and the words it mentions (the dynamic-script fallback) are those of EVERY text being judged, the script's own among them
  const scopes = (ctx.scopeTexts ??= []);
  ctx.judgedTexts = (ctx.judgedTexts ?? 0) + 1; // (#505: a text of a script was read and walked: what it did to the branches is recorded; see SOURCING in evalString)
  scopes.push(text);
  const outerSplits = ctx.wordSplits;
  ctx.wordSplits = sf.splits === true; // (#746 item 5: this text runs in bash / sh / dash; every other text is read as zsh, which does not split a variable)
  try {
    return judgeScopedIn(text, dir, ctx, level, sf, child);
  } finally {
    ctx.wordSplits = outerSplits;
    scopes.pop();
  }
}
// #352 R38-F2 (owner decision: a script's change never carries over to its caller): what a text that runs in a CHILD process or can end early on its own (a script file, a package script, a `bash -c` text, a shell fed on stdin,
// a startup file) changed, or may have changed, is UNKNOWN for its caller afterwards, never the value the walk gave it (an exit, a return, `set -e`, `cd d || exit` before the change; a speculative candidate that may not run at
// all is the same): a branch it wrote or that differs from before becomes an unknown branch, an alias it (re)defined is unsure. What it did not touch stays as it was. The mark is the state before; every write of a branch is
// in the log (a text that switched and switched back has still changed it), and a forget changes an entry in place (the mark holds copies).
// (R39-B1: every alias write, git:<name> / gh:<name>, like the branch log: a text that set an alias and put the old value back (an exit between) has still changed it)
function logAlias(ctx, key) { (ctx.budget.aliasLog ??= []).push(key); }
const aliasLogLen = (ctx) => (ctx.budget.aliasLog ??= []).length;
function forgetLoggedAliases(ctx, from) { for (const k of ctx.budget.aliasLog.slice(from)) ctx.aliasUnsure.add(k); }
function markChildState(ctx) {
  return {
    aliasLogged: aliasLogLen(ctx),
    branches: new Map([...ctx.branches].map(([d, e]) => [d, { name: e.name, trackMain: e.trackMain }])), git: { ...ctx.gitAliases }, gh: { ...ctx.ghAliases },
    logged: (ctx.budget.branchLog ??= []).length,
  };
}
function forgetChildChanges(ctx, mark) {
  for (const d of new Set([...mark.branches.keys(), ...ctx.branches.keys()])) {
    const was = mark.branches.get(d);
    const now = ctx.branches.get(d);
    if (was?.name !== now?.name || was?.trackMain !== now?.trackMain) ctx.branches.set(d, { name: null, trackMain: false });
  }
  for (const d of ctx.budget.branchLog.slice(mark.logged)) ctx.branches.set(d, { name: null, trackMain: false });
  forgetLoggedAliases(ctx, mark.aliasLogged);
  for (const n of new Set([...Object.keys(mark.git), ...Object.keys(ctx.gitAliases)])) {
    if (mark.git[n] !== ctx.gitAliases[n]) ctx.aliasUnsure.add(`git:${n}`);
  }
  for (const n of new Set([...Object.keys(mark.gh), ...Object.keys(ctx.ghAliases)])) {
    if (mark.gh[n] !== ctx.ghAliases[n]) ctx.aliasUnsure.add(`gh:${n}`);
  }
}
function judgeScopedIn(text, dir, ctx, level, sf, child) {
  if (sf.sourced && !sf.candidate) {
    // (R39-F1: the walk does not model a `return`: an alias the sourced file wrote, whatever it was set back to, is unsure for the caller)
    const from = aliasLogLen(ctx);
    try { return evalString(text, dir, ctx, level + 1); } finally { forgetLoggedAliases(ctx, from); }
  }
  const saved = Object.assign(Object.create(null), ctx.vars);
  const savedTaint = new Set(ctx.tainted);
  const savedUnsure = new Set(ctx.unsureVars);
  const spec = markChildState(ctx);
  ctx.cleanNext = sf.cleanChild === true; // (#746 E: evalString reads and clears it at once: only a fresh `zsh f` / `bash f` with no startup file to read starts a clean frame)
  try {
    return evalString(text, dir, ctx, level + 1, child);
  } finally {
    if (!sf.inline || sf.candidate) forgetChildChanges(ctx, spec); // (a text that runs inline (eval) keeps today's handling: an exit there ends the caller too)
    const after = Object.assign(Object.create(null), ctx.vars);
    for (const k of Object.keys(ctx.vars)) delete ctx.vars[k];
    Object.assign(ctx.vars, saved);
    if (!sf.sourced) {
      // a child shell takes nothing back up, taint and unsure variables included
      ctx.tainted.clear();
      for (const k of savedTaint) ctx.tainted.add(k);
      ctx.unsureVars.clear();
      for (const k of savedUnsure) ctx.unsureVars.add(k);
    } else {
      // uncertain from here on and only ever more so: unknown to every use ($F stays $F), and a word that picks the script is refused
      for (const k of new Set([...Object.keys(after), ...Object.keys(saved)])) {
        if (after[k] === saved[k]) continue;
        ctx.tainted.add(k);
        delete ctx.vars[k];
      }
    }
  }
}

// Why: `bash ${A:--c ./ev.sh}`: a default word in an option position of a shell or interpreter is read again as each reading of it (see spliceLines); the line each makes is judged like a literal one
function checkSplices(c, dir, ctx, level) {
  const r = spliceLines(spliceText(c));
  if (r.over) return deny('a default or alternative word (${X:-w}) in this command may be an option, and its readings cannot be worked out exactly (a quote, backslash, backtick or $( ) near it, or too many), so what the command runs cannot be verified. Write the options literally.');
  for (const line of r.lines) {
    if (level >= MAX_NESTING) return deny('a default word in an option position is nested too deeply to verify.');
    const v = judgeScoped(line, dir, ctx, level, { kind: 'shell', candidate: true }); // (one of several readings: what it changes is uncertain)
    if (v.decision === 'deny') return deny(`a default word in this command may be an option; read as \`${line}\` it would run a blocked command: ${v.reason}`);
  }
  return null;
}

// A word before the script expands at run time (`X=+n; bash $X f.sh`, `bash $(..) f.sh`, `source $X`, `bash *.sh`), so which
// word the shell runs is unknown. Judge every word that could be it (see script-candidates.mjs) like a named script. A
// word that is still unknown (`$UNSET`) cannot be judged: denied when the line mentions a guarded operation, as for a
// script named at run time.
// the words a `${X:=w}` / `${X=w}` anywhere on the line (this text, or the line it came from) may have assigned: a later $X may be any of them.
// Kept with the text it was worked out from: a nested context copies the fields of its parent but judges other text (a startup file).
// (the line itself, ctx.lineText, was always read here and still is -- Defensive (mutation check): no test tells it from the judged texts, it is kept so no reading the line gave is lost)
// Why (#81 Codex R1-B1): a script the guard opens assigns names of its own (`F=ok.sh; G=${F/ok/run}; bash $G`), which the outer line knows nothing about: the texts judged on the way (the line, then each
// script or text one level down, see judgeScoped) all count. Only ever more readings than the line alone gave, never fewer.
const judgedTexts = (ctx) => [ctx.fullText, ...(ctx.scopeTexts ?? [])].filter((t, i, a) => typeof t === 'string' && a.indexOf(t) === i); // (not lineText: a startup file is judged on its own text, not with the whole line as context)
const textsOf = (ctx) => [ctx.lineText, ...judgedTexts(ctx)].filter((t, i, a) => typeof t === 'string' && a.indexOf(t) === i);
const assignedOf = (ctx) => {
  const texts = textsOf(ctx);
  const memo = (ctx.budget.assignedMemo ??= new Map()); // (a text read again at every level: parsed once. Defensive (mutation check): speed only, the verdict is the same without it)
  const out = new Map();
  for (const t of texts) {
    let r = memo.get(t);
    if (!r) { r = assigningDefaults(t); memo.set(t, r); }
    for (const [n, ws] of r) out.set(n, [...new Set([...(out.get(n) ?? []), ...ws])]);
  }
  return out;
};

function checkCandidateScripts(sf, dir, ctx, level) {
  const here = path.resolve(dir ?? ctx.cwd);
  const expand = (w) => {
    let e = expandVars(w, ctx).replace(/^\$\{?HOME\}?(?=\/|$)/, ctx.home);
    if (e === '~' || e.startsWith('~/')) e = ctx.home + e.slice(1);
    return e;
  };
  // a variable a sourced script may have set picks the script: refused whatever else is on the line
  for (const w of sf.words) {
    for (const m of w.matchAll(/\$(?:\{(\w+)|(\w+))/g)) {
      if (ctx.tainted.has(m[1] ?? m[2])) return deny(`the script is picked by $${m[1] ?? m[2]}, which a script sourced earlier on the line may have set, so it cannot be verified. Name the file.`);
    }
  }
  // after a cd that may not have run, a relative word (or a glob over one) names a file in an unknown directory
  if (dir === null && sf.kind !== 'scan' && sf.words.some((w) => !path.isAbsolute(expand(w)))) return deny('cannot tell which directory this runs in, so which script it runs cannot be verified. Use an absolute path, or chain the cd with &&.' + sourceDirHint(ctx));
  const lines = execLinesOf(sf, expand, assignedOf(ctx));
  if (lines.over) return deny('too many readings of the program word (a default or assigned word) to judge, so what it runs cannot be verified. Write the command out.');
  for (const line of lines) {
    if (level >= MAX_NESTING) return deny('the command line held in a variable is nested too deeply to verify.');
    const v = judgeScoped(line, dir, ctx, level, { kind: 'shell', candidate: true }); // (one of several readings: what it changes is uncertain)
    if (v.decision === 'deny') return deny(`the command line ${sf.words[0]} expands to would run a blocked command: ${v.reason}`);
  }
  // a file the line writes before this command is among the names a glob matches (cp f.sh n.sh; bash n*.sh)
  const readDir = (d) => {
    const r = ctx.readDir(d);
    if (!Array.isArray(r)) return r;
    const extra = writtenNamesIn(ctx.writeFrames, d);
    return extra.length ? [...r, ...extra] : r;
  };
  const c = scriptCandidates(sf, { expand, dirs: [here], joinPath: (d, r) => path.resolve(d, r), readDir, ifs: ctx.vars.IFS, assigned: assignedOf(ctx) });
  if (c.over) return deny('too many words, a glob matching too many files, or glob syntax that cannot be resolved could be the script this command runs, so it cannot be verified. Name the script file.');
  if (c.dynamic && judgedTexts(ctx).some((x) => GUARDED_WORDS.test(x))) {
    return deny('which word is the script this command runs is only known at run time ($VAR / $(...) / a glob) and the line mentions a guarded operation, so it cannot be verified. Name the file and write the options literally.');
  }
  for (const file of c.files) {
    const v = checkScriptFile({ kind: sf.kind, family: sf.family, file, candidate: true, sourced: sf.sourced }, dir, ctx, level);
    if (v) return v;
  }
  return null;
}

// ---- entry point ----------------------------------------------------------------------------------------

// (flowStart / inFlow: the first command that may run conditionally or repeatedly, see line-writes.mjs)

// A command followed by | or & ran in a subshell (a pipeline stage / background job): what it assigned or changed is lost.
// #493: the next command is read from the text's own level for a command of it (the parser lists a `$( )`'s inner commands before the command that holds them, so cmds[i + 1] can be an inner command:
// `cd /other | tee "$(date)"; git push`); a command inside a substitution keeps the flat reading.
const nextSep = (cmds, i) => {
  if (cmds[i]?.depth > 0) return cmds[i + 1]?.sep;
  for (let j = i + 1; j < cmds.length; j++) if (!(cmds[j].depth > 0)) return cmds[j].sep;
  return undefined;
};
const ranInSubshell = (cmds, i) => cmds[i]?.sep === '|' || nextSep(cmds, i) === '|' || nextSep(cmds, i) === '&';
const VALUE_BINDERS = new Set(['read', 'mapfile', 'readarray', 'getopts', 'unset', 'let', 'printf', 'select']);
const STATE_GIT = new Set(['checkout', 'switch', 'branch', 'rebase', 'symbolic-ref', 'worktree', 'config']);
// R1-F1: can this git command move a branch (what trackGit records: checkout / switch, a rebase with two positionals, symbolic-ref HEAD <ref>, branch -m / -M, worktree add)? A read (`symbolic-ref --short HEAD`,
// `config --get`, `branch -r`, `worktree list`) raises no branch doubt. (#558: the subcommand is the one parseGitGlobal finds after the global options, so a -C / --git-dir value spelled like a subcommand is not read as one)
const MOVER_SUBS = new Set(['checkout', 'switch', 'branch', 'rebase', 'symbolic-ref', 'worktree']);
const movesBranch = (argv, ctx) => {
  const { sub, args: rest } = parseGitGlobal(argv, null, {}, ctx);
  if (!MOVER_SUBS.has(sub)) return false;
  const pos = rest.filter((w) => !w.startsWith('-'));
  switch (sub) {
    case 'rebase': return pos.length >= 2;
    case 'symbolic-ref': return pos.length >= 2 && pos.includes('HEAD');
    case 'branch': return rest.some((w) => w === '--move' || /^-[a-zA-Z]*[mM]/.test(w));
    case 'worktree': return pos[0] === 'add';
    default: return true; // (checkout / switch)
  }
};

// Collects every assignment on the line BEFORE any command is judged. A name assigned more than once, or assigned
// where it may not run (after && / ||, in a pipeline, a subshell, an if / loop / case), is unsure for the whole line.
function collectAssignments(cmds, ctx, topLevelLocal = false, level = 0, text = null) {
  const counts = new Map();
  const implicit = new Set();
  const bump = (k, n) => { if (pinsAt(ctx, level)?.has(k)) return; counts.set(k, (counts.get(k) ?? (k in ctx.vars || ctx.unsureVars.has(k) ? 1 : 0)) + n); };
  const from = flowStart(cmds);
  for (const [i, c] of cmds.entries()) {
    const n = mayNotRun(cmds, from, i) || c.depth > 0 || c.sep === '&&' || c.sep === '||' || ranInSubshell(cmds, i) ? 2 : 1;
    // Why (#56, a live bypass on main): `for f in run.sh; do bash $f; done` ran run.sh while the guard read `bash $f` as a value from the environment. A loop
    // variable takes each word of the list in turn (or the positional parameters): it is set on the line, more than once.
    // A list that is one run-time word (`for p in $(lsof -t …)`) gives the name one value only known at run time, like `P=$(lsof -t …)` (see computedLoopWord;
    // the walk records it): counted once, so the value is judged where it lands (a script, a directory, a ref) instead of refusing every command it reaches.
    // Once even where the loop may not run (an empty list, `false && for …`): an unknown value already stands for any value, the one held before included.
    if (c.argv[0] === 'for' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(c.argv[1] ?? '')) bump(c.argv[1], computedLoopWord(c) === null ? 2 : 1);
    // builtins that bind a variable without a NAME=value word: its value is whatever was read / parsed at run time
    // (`while read p; do ps -p $p; done`, replay 11-19: a plain `read NAME…` in a loop gives each name ONE value, only known at run time, like `P=$(cmd)`: counted once, so the value is judged where it lands
    // (a command word, a script, a ref), as for the loop variable of `for p in $(cmd)` above. Any other form (`-a`, `-p`, `NAME?prompt`, `NAME[i]`) and the other binders stay unsure)
    if (c.argv.length && VALUE_BINDERS.has(baseName(c.argv[0]))) {
      const plainRead = baseName(c.argv[0]) === 'read' && (c.loops?.length ?? 0) > 0 && c.argv.slice(1).every((a) => /^(?:-r|[A-Za-z_][A-Za-z0-9_]*)$/.test(a));
      for (const a of c.argv.slice(1)) {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(a);
        if (m) bump(m[1], plainRead && readLandsAsData(cmds, m[1], i) ? 1 : 2);
      }
    }
    for (const k of implicitBindsOf(c)) implicit.add(k); // (`read` sets REPLY, `getopts` OPTARG, `[[ =~ ]]` MATCH, `k[0]=`, `$_` …: see implicitBindsOf)
    // (a prefix assignment, `PATH=x gh pr view 1`, sets the name in that command's own environment only (withPrefixEnv judges the command with it): it is no assignment of this shell,
    // unless the command evaluates words in this shell or the line defines a function, which sees it, as before. Replay 11-19: `cd d && PATH=/opt/homebrew/bin:$PATH gh pr view 1` was refused)
    // (R1: only when the name is read by no other word of the line (`B=main export B` leaves B set here, and `F=b.mjs node $F` expands the $F of the line, not the prefix's), and not on a builtin whose prefix persists)
    const prefixLocal = c.argv.length > 0 && topLevelLocal && readsOnlyData(c) && !PREFIX_PERSISTS.has(baseName(c.argv[0]));
    for (const k of Object.keys(c.env)) if (!sameValue(ctx, k, c.env[k]) && (!prefixLocal || readElsewhere(cmds, k))) bump(k, n);
    for (const k of c.envRepeated ?? []) bump(k, 2); // (R1-B2: two prefixes of one command for the same name: the later one reads the earlier, unsure whatever the values)
    if (c.argv.length && VAR_BUILTINS.includes(baseName(c.argv[0]))) {
      // `declare -n X=F` makes X a NAMEREF: $X reads $F at run time, while the text says "F". Unknown, like a binder.
      // Why: -L / -R / -Z / -i change the value the text gives (width cut, arithmetic): unknown too. -l / -u are applied where the value is recorded; declared
      // without a value they apply to what is assigned (or already held) later, which is not followed: unknown. `local` outside a function fails in bash
      // (the name keeps the value it had, e.g. from the environment), so it assigns nothing we can rely on.
      const d = declAttrs(c.argv);
      const odd = d.unknown;
      const localHere = topLevelLocal && baseName(c.argv[0]) === 'local';
      for (const [k, v] of d.assigns) if (odd || localHere || !sameValue(ctx, k, applyTransform(v, d.transform))) bump(k, odd || localHere ? 2 : n);
      for (const k of d.bare) if (odd || d.transform !== null || localHere) bump(k, 2);
    }
  }
  // (only the ones the line assigns or reads: an unsure name nobody uses changes nothing. `$_` / `status` / RANDOM …, which every command sets, only when
  // the line assigns them: `$_` in a ruby / perl program word is that program's)
  // Why (#74): zsh reads `$B:r` / `$B[1,6]` (an unbraced name and a modifier or subscript) as another word than the one expandVars gives (`B=run.sh.x; bash $B:r` runs run.sh).
  // A name the line assigns and reads so is only known at run time wherever it is used, like one assigned twice; what is built from it is unsure too (unsureVarReachingCommand).
  for (const k of zshModifiedNames(cmds.flatMap((c) => [...c.argv, ...Object.values(c.env), ...(c.redirects ?? []).map((r) => r.target ?? ''), ...(c.wrapperOuts ?? []).map((o) => o.target ?? '')]))) if (counts.has(k) || k in ctx.vars) { bump(k, 2); (ctx.zshNames ??= new Set()).add(k); }
  if (implicit.size) { const reads = namesReadOn(cmds); for (const k of implicit) if (counts.has(k) || k in ctx.vars || (reads.has(k) && !SHELL_SET_NAMES.includes(k))) bump(k, 2); }
  for (const [k, n] of counts) if (n > 1) { delete ctx.vars[k]; ctx.unsureVars.add(k); }
  // Why (#81 security follow-up, on main too): the parser reads `$((n=7))` as an assignment but not `$(( n = 7 ))`, `((n++))`, `while ((n++ < 7))`, `$[n=7]`, a `[[ x -eq n=7 ]]` operand, a subscript
  // (`${a[n=7]}`, `a[n=7]=x`) or a substring offset (`${x:n=3:1}`), and not an append (`n+=7`, `export n+=7`): `n=2; [[ n=7 -eq 7 ]]; bash s$n.sh` ran s7.sh while the guard read s2.sh. A name
  // such text assigns is unsure, whether or not the line gave it a value (see arithAssignedNames); one that assigns through a name (`(( $m = 7 ))`) may set any name, as an indirect expansion does.
  const ar = typeof text === 'string' ? arithAssignedNames(text, cmds) : null;
  if (ar) for (const k of ar.names) { delete ctx.vars[k]; ctx.unsureVars.add(k); }
  // Why (#56, a live bypass on main): `F=ok.sh; export $N=run.sh; bash $F` ran run.sh when N held F, while the guard judged ok.sh. A binder whose
  // NAME is only known at run time (export / declare / local / typeset / readonly, read, mapfile, getopts, unset, let, select, printf -v) may set
  // any variable: every name the line assigns or reads is unknown from here on.
  // (#56, Codex review of 8b86e2b: zsh `${(P)N::=main}` assigns the variable N names, a bash `${!N…}` reads or sets through it: the same, on main too)
  if (ar?.dynamic || cmds.some(bindsRunTimeName) || cmds.some((c) => indirectExpansion(c, cmds)) || (cmds.heredocSpans ?? []).some?.((s) => !s[2]) && (typeof text !== "string" || indirectExpansionOnLine(text, cmds))) for (const k of [...Object.keys(ctx.vars), ...namesReadOn(cmds)]) { delete ctx.vars[k]; ctx.unsureVars.add(k); }
}
const zshModifiedReason = (n) => `$${n} is followed by \`:\` and a letter or by \`[\` (\`$${n}:r\`, \`$${n}[1,6]\`): zsh reads that as a modifier or a subscript and applies it to the value, so the word it makes is only known at run time. Write the word out, or brace the name (\`\${${n}}:path\`) when the text after it is meant literally.`;
// A zsh parameter expansion with flags (`${(P)N::=x}` assigns the variable N names) or a bash indirect one (`${!N}`), anywhere in a command's words.
// (#56 replay of 96848c2: judged on the command's own text, single-quoted parts blanked — a `node -e '…${(x)}…'` program is no expansion; its words, quotes
// removed, when the text is not there or the line has an unquoted heredoc, whose body expands and is not in the command's text: then the line's whole
// text being judged is looked at (the line, or the script the guard opened: not ctx.fullText, which is the outer line — `bash run.sh` hid a body in
// run.sh), unquoted bodies as written; security review of 5188c68)
const indirectExpansion = (c, cmds) => (typeof c.raw === 'string' && c.raw && !(cmds?.heredocSpans ?? []).some?.((s) => !s[2]) ? indirectExpansionOnLine(c.raw, null) : argvIndirect(c));
const argvIndirect = (c) => [...c.argv, ...Object.values(c.env ?? {}), ...(c.redirects ?? []).map((r) => r.target ?? '')].some((w) => INDIRECT_EXPANSION.test(String(w)));
// A command that binds a variable whose name is only known at run time (see collectAssignments).
function bindsRunTimeName(c) {
  if (!c.argv.length) return false;
  const nm = baseName(c.argv[0]);
  const words = c.argv.slice(1);
  if (VAR_BUILTINS.includes(nm)) return words.some((w) => DYNAMIC.test(w.includes('=') ? w.slice(0, w.indexOf('=')) : w));
  if (ZSH_NAME_BINDERS.has(nm) || (nm === 'print' && words.some((w) => /^-[A-Za-z]*v/.test(w)))) return true; // (zsh binders whose operands are not read: any name, see ZSH_NAME_BINDERS)
  if (!VALUE_BINDERS.has(nm)) return false;
  if (nm === 'printf' && !words.some((w) => /^-[A-Za-z]*v/.test(w))) return false;
  return words.some((w) => DYNAMIC.test(w));
}
// R1: builtins whose prefix assignment outlives the command (bash: `B=main export B` leaves B set; POSIX mode: all the special builtins).
const PREFIX_PERSISTS = new Set(['export', ':', 'set', 'unset', 'shift', 'return', 'exit', 'break', 'continue', 'times']);
const wordReads = (w, k) => { for (const m of String(w).matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)) if (m[1] === k) return true; return false; };
// Is $k read by a word of the line other than the value of a command's own `k=` prefix? (#678: that value reads the outer $k before any prefix applies, on every command that runs
// with it for itself alone; a prefix that persists (PREFIX_PERSISTS) or sits on no command (a bare assignment) is not left out)
const readElsewhere = (cmds, k) => cmds.some((d) => [...d.argv, ...Object.entries(d.env ?? {}).filter(([ek]) => !(ek === k && d.argv.length > 0 && !PREFIX_PERSISTS.has(baseName(d.argv[0])))).map(([, ev]) => ev), ...(d.redirects ?? []).map((r) => r.target ?? '')].some((w) => wordReads(w, k)));
// Commands that never run a word as code, never hand a word on to another program and have no option that runs a program: the only readers of a loop `read` value that leave it as data.
// (R1 follow-up: an allowlist. The denylist it replaces missed any code-taking command it did not name, and a copy of the value into another variable.)
const DATA_READERS = new Set(['ps', 'kill', 'pgrep', 'cat', 'echo', 'printf', 'grep', 'egrep', 'fgrep', 'ls', 'head', 'tail', 'wc', 'cut', 'tr', 'basename', 'dirname', 'realpath', 'readlink', 'stat', 'file', 'du', 'lsof', 'cmp', 'shasum', 'sha256sum', 'md5', 'date']);
// R1: a plain loop `read NAME` gives NAME one value only known at run time, judged where it lands (see collectAssignments): it qualifies only when every word of the line that reads it is a plain
// argument (not the command word, not an env value: `g=$f` copies it, `X=$f cmd` hands it to cmd) of a DATA_READERS command. Any other reader, a redirect target, or a name the shell, git or gh read for themselves stays unknown (unsure).
// R2: and only when nothing ELSE on the line could run what a reader prints: every command of the line is a bare-named (no `/`) DATA_READERS command or a `read`, and no redirect is a process substitution
// (`echo "$c" | sh`, `cat "$f" | xargs rm`, `echo "$c" > >(sh)`, `./ps -p $f`). The keywords (while / do / done) are no commands of the list; a loop's own redirect (`done < list`) is a command without words.
// #682: only a command that could RECEIVE or RUN what a reader prints keeps the count at two. Commands that take no code from stdin or from a file the loop wrote stand beside the readers
// (LOOP_NEUTRAL: they may not read the name either), and so does any other program on a stage BEFORE the loop (it runs before the value exists: `ps aux | grep next | awk '{print $2}' | while read p`),
// unless it is a shell, eval, source, `.` or xargs, which are refused anywhere on the line. `at` is the index of the `read`.
const LOOP_NEUTRAL = new Set(['cd', 'true', 'false', ':', 'sleep', 'sort', 'uniq', 'test', '[', '[[', 'break', 'continue', 'exit', 'return']);
const RUNS_TEXT = new Set([...SHELLS, 'eval', 'source', '.', 'xargs']);
// #677: a read-only gh subcommand takes the value as a later argument only (gh cannot alias or extend over a built-in command, so a literal pair names the built-in)
const GH_READ_ONLY = new Set(['pr view', 'pr list', 'pr checks', 'pr diff', 'pr status', 'issue view', 'issue list', 'issue status', 'run view', 'run list']);
// (R1-B12: `[ -n "$k" ]`, `test -z "${k}"`: exactly that, one string-emptiness operator and the name alone: the value is only looked at, never compared as a number or used as a pattern)
// (R2-F1: and double-quoted. Unquoted, the value splits into words: `[ -n $k ]` fed `-v a[$(cmd)]` becomes `[ -n -v a[$(cmd)] ]`-style input that runs cmd. `quoted` = the command's quotedWords: words quoted at every use)
const emptinessTest = (argv, k, quoted) => {
  const body = argv[0] === '[' ? (argv[argv.length - 1] === ']' ? argv.slice(1, -1) : null) : argv[0] === 'test' ? argv.slice(1) : null;
  return body !== null && body.length === 2 && (body[0] === '-n' || body[0] === '-z') && (body[1] === `$${k}` || body[1] === `\${${k}}`) && quoted?.has(body[1]) === true;
};
function readLandsAsData(cmds, k, at = -1) {
  if (SPECIAL_NAMES.test(k)) return false;
  const readLoops = at >= 0 ? cmds[at]?.loops ?? [] : [];
  for (const [j, c] of cmds.entries()) {
    if (Object.values(c.env ?? {}).some((w) => wordReads(w, k)) || (c.redirects ?? []).some((r) => wordReads(r.target ?? '', k) || /^[<>]\(/.test(r.target ?? ''))) return false;
    if (!c.argv.length) continue;
    const head = c.argv[0];
    if (head === 'read') { if (c.argv.slice(1).some((w) => wordReads(w, k))) return false; continue; }
    if (RUNS_TEXT.has(baseName(head))) return false;
    if (!head.includes('/') && head === 'gh' && GH_READ_ONLY.has(`${c.argv[1]} ${c.argv[2]}`) && !c.argv.slice(0, 3).some((w) => wordReads(w, k))) continue;
    if (!head.includes('/') && DATA_READERS.has(head) && !(head === 'printf' && c.argv.some((w) => /^-[A-Za-z]*v/.test(w)))) continue;
    if (!head.includes('/') && LOOP_NEUTRAL.has(head) && !c.argv.some((w) => wordReads(w, k))
      && !(head === 'sort' && c.argv.slice(1).some((w) => /^--co/.test(w)))) continue; // (#1522: GNU sort runs --compress-program PROG, or any unambiguous prefix of it, on what it sorts)
    if (!head.includes('/') && emptinessTest(c.argv, k, c.quotedWords)) continue;
    // a stage before the loop (not inside any loop, listed before the read) runs before the value exists, and reads no name of its own
    if (at >= 0 && j < at && (c.loops?.length ?? 0) === 0 && !readLoops.some((l) => (c.loops ?? []).includes(l)) && !c.argv.some((w) => wordReads(w, k))) continue;
    return false;
  }
  return true;
}
// Every `$NAME` / `${NAME…}` the line's words, prefixes and redirections read.
function namesReadOn(cmds) {
  const out = new Set();
  for (const c of cmds) {
    for (const w of [...c.argv, ...Object.values(c.env ?? {}), ...(c.redirects ?? []).map((r) => r.target ?? '')]) {
      for (const m of String(w).matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)) out.add(m[1]);
    }
  }
  return out;
}

// Why (#56 replay): `for p in $(lsof -t -i :4000); do ps -p $p; done` was refused once loop variables stopped being read as environment values (about 660
// lines in 21 days: ps, kill, gh pr view, git log, cp). The single list word, a command substitution, is one value only known at run time, the
// same as `P=$(lsof -t -i :4000)`, and is judged the same way wherever it lands. Null for any other list: literal words are read one by one (judgeReadings),
// and several words of which some are computed, a variable (`L=run.sh; for f in $L`: its value is known, and splits), `for f; do` (the positional
// parameters) or a list with quotes or globs around the expansion stay refused. Where the value lands it is judged like `F=$(cmd)` today: a script picked
// by it is refused only when the line mentions a guarded operation (scriptFileOf), the same known limit as `bash $(ls *.sh)`.
// #81: "a single command-substitution word" is what the PARSER says the word is (c.subWords: one substitution covers the whole word, however deep its parentheses, quotes and
// nested substitutions go), not a pattern over the text. A list that is a split variable (`F=$(cmd); for f in ${=F}`) stays refused, as test/guard-false-positives-56 documents.
function computedLoopWord(c) {
  const argv = c.argv;
  if (argv[0] !== 'for' || argv[2] !== 'in' || argv.length !== 4) return null;
  return c.subWords?.has(argv[3]) ? argv[3] : null;
}

// Commands that may be handed an unsure value: they print, compare, count or wait, and run nothing. An ALLOWLIST on purpose
// — a list of the commands that run code is never complete (awk's system(), sed's `e`, find -exec, tar --to-command,
// rsync -e, git aliases …). Shell keywords and the variable builtins are here because the parser emits them as commands;
// what they bind is tracked by collectAssignments and the taint pass below. Anything not listed is sensitive.
const UNSURE_OK = new Set([
  'echo', 'printf', 'test', '[', '[[', 'true', 'false', ':', 'sleep', 'seq', 'wc', 'head', 'tail', 'cat', 'sort', 'uniq',
  'cut', 'tr', 'grep', 'egrep', 'fgrep', 'rg', 'jq', 'date', 'basename', 'dirname', 'expr', 'ls', 'stat', 'pwd',
  'case', 'for', 'select', 'if', 'then', 'elif', 'else', 'while', 'until', 'do', '!',
  'break', 'continue', 'return', 'exit', 'shift',
  ...VAR_BUILTINS, ...VALUE_BINDERS,
]);
const DIR_CHANGERS = ['cd', 'chdir', 'pushd', 'popd']; // (#372: zsh's chdir is cd)
// #491 R2-F1 / R4: a command of a failure group that cannot change the caller's branch or directory whatever the walk could not see. An ALLOW-LIST of data
// commands only: the BARE word of echo / printf / : / true / false / exit (or the same under a system bin directory). There is no git half on purpose: a git command
// that looks read-only can still run a program or write HEAD (`git log --output=.git/HEAD`, a PATH or GIT_* change, a package-script bin directory, a letter-case or
// alias spelling ...), and the list of ways kept growing. Any git command in the group leaves the names forgotten, exactly as on origin/main (no regression: main forgets
// them for every such group). A path to a program of the same name (`/work/repo/echo`), a package runner's lookup (viaRunner / binPath), a package script's PATH
// (scriptBinDir), a PATH the group sets, and a redirection that writes a file are not inert.
const INERT_DATA = new Set(['echo', 'printf', ':', 'true', 'false', 'exit']);
const SYSTEM_BIN_PATH = /^\/(?:usr\/)?s?bin\/[^/]+$/;
const INPUT_REDIRECTS = new Set(['<', '<<', '<<-', '<<<']);
const FD_DUP_TARGET = /^&(?:\d+|-)$/; // (`>&2`, `2>&1`, `>&-`: a descriptor duplicate or close; `>&file` writes a file)
const inertInFailGroup = (g, ctx) => {
  const word = g.argv[0] ?? '';
  const nm = SYSTEM_BIN_PATH.test(word) ? word.slice(word.lastIndexOf('/') + 1) : word; // (the bare word, or a system bin path: never `./echo`, `/work/repo/echo`)
  if (!INERT_DATA.has(nm)) return false; // (and never a git command)
  if (g.viaRunner || g.binPath || typeof ctx.scriptBinDir === 'string') return false;
  if (Object.keys(g.env ?? {}).some((k) => /^PATH$/i.test(k)) || assignedNames(ctx).some((k) => /^PATH$/i.test(k))) return false; // (a PATH the group or the line set can make `echo` a program)
  // (a redirection that may write a file: input, a descriptor duplicate and /dev/null are harmless)
  return !(g.redirects ?? []).some((r) => !INPUT_REDIRECTS.has(r.op) && !FD_DUP_TARGET.test(String(r.target ?? '')) && r.target !== '/dev/null');
};

// A line that defines a function (its body is parsed as if it ran — `f(){ cd /safe; }; git push` never runs the cd),
// an alias, a trap (`trap "cd …" DEBUG` runs before every command) or changes shell options / builtins can change
// where a later command runs in ways the walk below does not model: the directory and branch are unknown for the whole line.
const STATE_HAZARD_CMDS = new Set([
  'alias', 'unalias', 'trap', 'enable', 'disable', 'setopt', 'unsetopt', 'shopt', 'hash', 'functions', 'autoload',
  'zmodload', 'unfunction', 'emulate',
]);
// `set` is everywhere (`set -euo pipefail`); only an option outside these (zsh `set -o autocd`, …) is a hazard.
// (-a / allexport only exports later assignments: whether an earlier one reaches a command is already unknown to the checks that care, GIT_DIR / GH_REPO)
const SAFE_SET_ARG = /^(?:[-+][euxvfCoa]+|pipefail|errexit|nounset|xtrace|verbose|noglob|noclobber|allexport|--)$/;
const isStateHazard = (c) => {
  if (!c.argv.length) return false;
  const nm = baseName(c.argv[0]);
  return STATE_HAZARD_CMDS.has(nm) || (nm === 'set' && c.argv.slice(1).some((a) => !SAFE_SET_ARG.test(a)));
};
// (the names of builtins and shells that run a string as shell code in the current shell, or whose string may define what the line later calls; `declare` and the like keep the old answer too)
// Defensive (mutation check): dropping `eval` here is still caught by the parser's `fns` list and the eval / trap gates in onceAssignedNames.
// Defensive (mutation check): dropping `trap` here is still caught by the eval / trap gates in onceAssignedNames and the parser's `fns` list.
const EVALUATES_HERE = new Set(['eval', 'source', '.', 'trap', 'alias', 'unalias', 'builtin', 'command', 'exec', 'fc', 'let', '((', 'mapfile', 'readarray', 'complete', 'bind', 'coproc', 'declare', 'typeset', 'local', 'readonly', 'integer', 'float',
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'csh', 'tcsh', 'functions', 'autoload', 'zmodload', 'emulate', 'setopt', 'shopt', 'enable', 'hash', 'printf']);
// Defensive (mutation check): a dynamic head counted as data is still caught by the eval / trap gates in onceAssignedNames and the parser's `fns` list.
const readsOnlyData = (c) => dataOnly(c) || (c.argv.length > 0 && !DYNAMIC.test(c.argv[0]) && !EVALUATES_HERE.has(baseName(c.argv[0])) && !(baseName(c.argv[0]) === 'export' && c.argv.some((w) => w.includes('['))));
const FUNCTION_DEF = /(?:^|[\s;&|(){])(?:function\s+[^\s(){};&|<>]+|[A-Za-z_][\w.:-]*\s*\(\s*\))/;
// `source` / `.` run a file in THIS shell: it may cd, check out a branch or reassign any variable.
const SOURCING = ['source', '.'];
// Why: only unquoted text defines a function: `create function f(uuid)` in a psql -c, `fn()` in a node -e program or a commit message is data. That holds only when every command on the line is
// one that never evaluates its words in the current shell (external programs and plain builtins below); anything else (eval, a shell, source, trap, mapfile -C, complete -C, bind -x, fc, let / (( )),
// export / declare / printf -v with a subscript, a name known only at run time, an assignment to PROMPT_COMMAND ...) reads quoted text as code, and so does a heredoc (an apostrophe in its body would unbalance the quotes).
const DATA_COMMANDS = new Set(['git', 'gh', 'node', 'nodejs', 'python', 'python3', 'deno', 'bun', 'ruby', 'perl', 'cat', 'echo', 'printf', 'grep', 'egrep', 'fgrep', 'rg', 'sed', 'awk', 'jq', 'psql', 'mysql', 'sqlite3', 'npm', 'npx', 'pnpm', 'yarn', 'supabase', 'curl', 'wget', 'ls', 'head', 'tail', 'wc', 'sort', 'uniq', 'cut', 'tr', 'tee', 'diff', 'mkdir', 'rm', 'cp', 'mv', 'touch', 'find', 'date', 'sleep', 'cd', 'pwd', 'true', 'false', 'rsync', 'tar', 'ln', 'chmod', 'open', 'tsc', 'vitest',
  // (#56 replay: `npx tsx s.mjs` after `cat > s.mjs <<'EOF'` holding `process.cwd()` made the directory unknown: external programs, like the ones above)
  'tsx', 'ts-node', 'bunx', 'pnpx', 'playwright', 'eslint', 'prettier', 'stat', 'basename', 'dirname', 'realpath', 'readlink', 'cmp', 'du',
  'shasum', 'sha256sum', 'md5', 'file', 'lsof', 'ps', 'zip', 'unzip', 'gzip',
  // (shell keywords and test builtins the parser emits as commands: they run no quoted text; `grep "function base" f; for f in *.mjs; do …` was refused)
  'for', 'do', 'if', 'then', 'elif', 'else', 'while', 'until', 'case', 'select', '!', ':', 'test', '[', 'break', 'continue']);
const dataOnly = (c) => {
  if (!c.argv.length) return !Object.keys(c.env ?? {}).some((k) => /^(?:PROMPT_COMMAND|PS[0-4]|BASH_ENV|ENV|IFS|PATH|CDPATH)$/.test(k));
  const nm = baseName(c.argv[0]);
  if (nm === 'export') return !c.argv.some((w) => w.includes('['));
  return DATA_COMMANDS.has(nm) && !(nm === 'printf' && c.argv.some((w) => /^-[a-zA-Z]*v/.test(w)));
};
// (null when the quoting cannot be trusted: a comment (an apostrophe in it opens no quote), `$'..'` (its \' does not close), an unterminated quote: the caller then keeps the hazard)
function unquotedText(s) {
  let out = '';
  for (let i = 0; i < s.length;) {
    const ch = s[i];
    if (ch === '\\') { out += s.slice(i, i + 2); i += 2; continue; }
    // (an unquoted `(` that is not at the start of a command is a zsh glob qualifier / ksh pattern list (`ls *(e:'..':)`, `/(e:..:)`, `~(`, `)(`, `'x'(`): it runs quoted text in this shell)
    if (ch === '(' && i > 0 && !/[\s;&|(){$]/.test(s[i - 1])) return null;
    if ((ch === '#' && (i === 0 || /[\s;&|(){]/.test(s[i - 1]))) || (ch === '$' && s[i + 1] === "'")) return null;
    if (ch === "'") {
      const j = s.indexOf("'", i + 1);
      if (j < 0) return null;
      out += "''"; i = j + 1; continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') j += s[j] === '\\' ? 2 : 1;
      if (j >= s.length) return null;
      const body = s.slice(i, j + 1);
      out += /\$[({]|`/.test(body) ? body : '""'; i = j + 1; continue;
    }
    out += ch; i++;
  }
  return out;
}
// Why (#56): a heredoc body is the input of the command it is attached to, and every command here only reads it as data (`cat > fix.mjs <<'EOF'` with a
// `function rep(a, b)` in the JavaScript): its text is blanked out, at the places the parser read it from, before looking for a definition. Its `$(...)` run in
// subshells (a function defined there is gone when it ends) and are commands of their own in `cmds`, judged by dataOnly like the rest. A body the parser could
// not locate in the line (read out of backticks or another text, no terminator) keeps the old answer: a heredoc is a hazard.
// #81 t8: the parser lists the functions the text really defines (cmds.fns: `f()`, `function f`, zsh `f g ()`, also in an eval string or a script it unwraps), so a `name()` it did not list sits in
// text that is not shell code here: the argument of an external program (`docker exec db psql -c "select now()"`). Only a command that reads its words as code IN THIS SHELL can make such text
// a definition (EVALUATES_HERE: eval, source, trap, alias, a shell ... and a name known only at run time); with one of those on the line the old answer stands.
function definesFunction(str, cmds) {
  // (#352 R10: a definition the parser found is code, also in a text it walks inline, where a quote stands before the name: `bash -c 'cd() { :; }; cd sub && psql -f q.sql'`)
  if (cmds.fns instanceof Set && cmds.fns.size > 0) return true;
  if (!FUNCTION_DEF.test(str)) return false;
  // Defensive (mutation check): without the parser's real function definitions the unquotedText scan still refuses a text that defines a function.
  if (cmds.fns instanceof Set ? cmds.fns.size > 0 || !cmds.every(readsOnlyData) : !cmds.every(dataOnly)) return true;
  const text = withoutHeredocBodies(str, cmds);
  if (text === null) return true;
  const u = unquotedText(text);
  return u === null || FUNCTION_DEF.test(u);
}
// The line with every heredoc body blanked out (same length, newlines kept), or null when a body could not be located (see heredocSpans in shell-parse.mjs).
function withoutHeredocBodies(str, cmds) {
  if (!/<</.test(str)) return str;
  const spans = cmds.heredocSpans;
  if (!Array.isArray(spans)) return null;
  let out = '';
  let at = 0;
  for (const [a, b] of [...spans].sort((x, y) => x[0] - y[0])) {
    if (a < at || b > str.length) return null; // (spans that overlap or run past the text: not ours to trust)
    out += str.slice(at, a) + str.slice(a, b).replace(/[^\n]/g, ' ');
    at = b;
  }
  return out + str.slice(at);
}

// #694: the readings (onceAssignedNames) of the loop names that a cd / pushd takes its target from, when EVERY word of each such name's loop is plain literal text (no glob, expansion, split, brace or `~`) and the name has no other reading (no unset or assigned mode).
// Null when no cd reads a loop name or any of these does not hold: the line is then judged as before (the cd leaves the directory unknown).
const CD_LOOP_WORD = /^[A-Za-z0-9_@%+:,./-]+$/;
// (#1385) The cd's raw text with its stderr redirects (see stderrOnly: #1378 R3-B2) cut off the END, one by one from the last, each exactly as `2>`/`2>>` (optional blank before the file) or `2>&1`, preceded by a blank, with a target that is the
// parsed file name bare or in ONE pair of single or double quotes. Nothing is cut by pattern anywhere else (R3-B1: a quoted `>` inside a word is no redirect), so a tail that does not match exactly, or redirects that
// are not stderrOnly, leave the raw text whole: the quote test then refuses as before. A quote or backslash left in the remainder (the operand, `cd '$d' 2>>'cd.err'`) still refuses; a target that is not a plain file name never reaches here (stderrOnly).
function cdRawWithoutStderrTail(c) {
  let raw = String(c.raw ?? "'");
  const rs = c.redirects ?? [];
  if (!stderrOnly(rs)) return raw;
  for (let k = rs.length - 1; k >= 0; k--) {
    const r = rs[k];
    const m = r.op === '>&' ? /\s+2>&1$/.exec(raw) : new RegExp(`\\s+2${r.op}\\s*(?:${escapeRe(r.target)}|'${escapeRe(r.target)}'|"${escapeRe(r.target)}")$`).exec(raw);
    if (!m) return String(c.raw ?? "'");
    raw = raw.slice(0, m.index);
  }
  return raw;
}
function loopWordsAtCd(cmds, ctx, str) {
  const reached = new Set();
  for (const c of cmds) {
    if (!c.argv.length || !DIR_CHANGERS.includes(baseName(c.argv[0]))) continue;
    for (const w of c.argv.slice(1)) for (const m of String(w).matchAll(VAR_REF)) if (unsureVar(ctx, m[1] ?? m[2])) {
      // (R1-B2: `cd '$d'` / `cd \$d` enter a directory literally named `$d`, argv holds the word after quote removal: the reading is taken only when the cd's own text holds no single quote or backslash, as for a loop header.
      // R3-B1: the whole raw text is tested, no redirect is cut out of it first: a quoted `>` (`cd "archive>"'$d'`) is no redirect, and the parser keeps no per-word raw text to tell the two apart. A redirected cd with a quoted file name is refused, as before this reading)
      // (#1385: the one cut made, only when the parsed redirects are stderrOnly: the redirects' own text is taken off the END of the raw text, exactly as spelled, so a quoted file name (`2>>'cd.err'`) no longer marks the operand as literal; see cdRawWithoutStderrTail)
      if (/['\\]/.test(cdRawWithoutStderrTail(c))) return null;
      reached.add(m[1] ?? m[2]);
    }
  }
  if (reached.size === 0) return null;
  const names = onceAssignedNames(cmds, ctx, str);
  const mine = [...reached].map((k) => names.find((n) => n.k === k));
  if (mine.some((n) => !n || !n.modes.every((m) => typeof m === 'object' && m.expand !== true && m.split === undefined && CD_LOOP_WORD.test(m.val)))) return null;
  return mine; // (R1-B3: only the names a cd reads are pinned; another loop beside it is judged as before)
}

// An unsure variable (assigned more than once, or where it may not run) that reaches a command whose effect may depend on
// the value — anything outside UNSURE_OK, a path or dynamic command name, or the command name itself — directly (argv,
// env prefix, a redirect such as `<<< "$F"`) or through a pipe (`echo "$F" | xargs git push`: every stage of a pipeline
// with a sensitive stage counts). Returns the variable's name, or null.
// Why: a redirect that only sends OUTPUT somewhere (`awk ... > "$out"`, superpowers' task-brief) hands the command nothing to read: the shell opens the file, the
// command never sees the name. Where it writes is the write frame's business (a word known only at run time may be any file: see line-writes.mjs). A redirect the
// command reads from (`<`, `<<<`, `<>`, `<&`) still counts, and so does a duplication (`>&WORD`): `0>&"$fd"` hands a READABLE descriptor (`4< payload.sh`)
// to stdin (Codex review 3 of #50).
const OUTPUT_ONLY_OPS = new Set(['>', '>>', '>|', '&>', '&>>']);
function unsureVarReachingCommand(cmds, ctx) {
  // taint: a variable assigned from an unsure one is unsure (`X=$F; bash "$X"`), to a fixed point
  const assigns = [];
  for (const c of cmds) {
    if (!c.argv.length) assigns.push(...Object.entries(c.env));
    else if (VAR_BUILTINS.includes(baseName(c.argv[0]))) {
      for (const a of c.argv.slice(1)) {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(a);
        if (m) assigns.push([m[1], m[2]]);
      }
    }
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const [k, v] of assigns) {
      if (!ctx.unsureVars.has(k) && unsureVarUsed([v], ctx) !== null) { delete ctx.vars[k]; ctx.unsureVars.add(k); changed = true; }
    }
  }
  // Why: a cd / pushd / popd handed an unsure value goes to a directory the walk below cannot name, exactly like `cd "$(cmd)"`: an unsure name is never in ctx.vars, so
  // nextDir reads `$D` as written and the directory is unknown (null) from there on; whatever needs it (a bare push, a relative script) is refused there.
  // (superpowers' sdd-workspace ends with `cd -- "$dir" && pwd`, `dir` set in an if)
  const sensitive = (c) => {
    const head = c.argv[0];
    if (DIR_CHANGERS.includes(head)) return false;
    return !UNSURE_OK.has(baseName(head)) || head.includes('/') || DYNAMIC.test(head) || unsureVarUsed([head], ctx) !== null
      || (baseName(head) === 'sort' && c.argv.slice(1).some((w) => /^--co/.test(w))); // (#1522: GNU sort runs --compress-program PROG, or any unambiguous prefix of it (`--co`, `--com`), on its temporary data: that is not a text tool)
  };
  const words = (c) => [...c.argv, ...Object.values(c.env), ...(c.redirects ?? []).filter((r) => !OUTPUT_ONLY_OPS.has(r.op)).map((r) => r.target ?? '')];
  // pipelines: runs of commands joined by | (command-substitution bodies are commands of their own in this list)
  const groups = [];
  // (#1522 R1-B1: a stage piped after `done` reads what the WHOLE loop prints, not only its last pipeline. Kept apart from the groups: only a later stage that
  // runs what it reads (a shell, eval, source, xargs, sort --compress-program) makes the body's unsure use count (R2: not a git command in the body, not a literal awk))
  const crossings = [];
  for (const [i, c] of cmds.entries()) {
    if (i > 0 && c.sep === '|' && groups.length) {
      const g = groups[groups.length - 1];
      g.push(c);
      const closed = (cmds[i - 1].loops ?? []).filter((l) => !(c.loops ?? []).includes(l));
      if (closed.length) crossings.push({ body: cmds.slice(0, i).filter((d) => (d.loops ?? []).some((l) => closed.includes(l))), g, at: g.length - 1 });
    } else groups.push([c]);
  }
  for (const g of groups) {
    const live = g.filter((c) => c.argv.length);
    if (!live.some(sensitive)) continue;
    for (const c of g) {
      const hit = unsureVarUsed(words(c), ctx);
      if (hit !== null) return hit;
    }
  }
  // (R3-B1: an xargs / parallel stage reaches here as the command it launches, marked fan; R3-B2 / R4: a shell or interpreter the parser marks as reading its
  // program from stdin (interpStdin: `python3 -`, `python3 -u`, a bare `node`; not `python3 sum.py -`, whose `-` is the script's argument; runnerStdin: `npm exec`;
  // sqlStdinScript: a SQL client reading its script from stdin, `psql`, `psql -f -`; not one given `-c` / `-e`, whose stdin carries only rows; a shell is already in RUNS_TEXT))
  const runsInput = (c) => typeof c.argv[0] === 'string' && (RUNS_TEXT.has(baseName(c.argv[0])) || c.fan === true || c.fanWords !== undefined || c.interpStdin === true || c.runnerStdin !== undefined || c.sqlStdinScript === true
    || (baseName(c.argv[0]) === 'sort' && c.argv.slice(1).some((w) => /^--co/.test(w))));
  for (const { body, g, at } of crossings) {
    if (!g.slice(at).some(runsInput)) continue;
    for (const c of body) {
      const hit = unsureVarUsed(words(c), ctx);
      if (hit !== null) return hit;
    }
  }
  return null;
}

// The subshell marks (grp, see shell-parse.mjs) can tell where a subshell ends: the parse finished and trusts its marks, every command carries them, and the commands
// of each subshell come one after the other (a heredoc body the parser finishes later, after commands outside its subshell, would make one end too early).
function subshellsTrusted(cmds) {
  if (cmds.truncated || cmds.ctlBroken || !cmds.every((c) => Array.isArray(c.grp) && Array.isArray(c.up))) return false;
  const ended = new Set();
  let prev = [];
  let prevUp = [];
  for (const c of cmds) {
    for (const id of prev) if (!c.grp.includes(id)) ended.add(id);
    for (const e of prevUp) if (!c.up.includes(e)) ended.add(e); // (the levels of the parser's up marks: a group, a text, a subshell, a construct)
    if (c.grp.some((id) => ended.has(id)) || c.up.some((e) => ended.has(e))) return false;
    prev = c.grp;
    prevUp = c.up;
  }
  return true;
}

// ---- #56: a variable assigned once, where the assignment may not run ------------------------------------------------------------
// Why: `cd /wt && F=src/a.ts; sed -n 1,9p $F`, `if …; then S=/x; fi; node a.mjs $S`, `for f in a b; do F=/tmp/$f; node a.mjs $F; done` were refused (about
// 1,600 lines in 21 days of transcripts) because F "may not be assigned". With ONE assignment of F on the line, every use after it sees one of two values: the
// assigned text (the assignment ran) or the value the line started with (it did not). Both cases are judged, each as a whole line ("readings"): F pinned to its
// text, and F never assigned (an unknown value, as for any variable the line does not set). The line is allowed only when every reading is; a guarded use
// (`git push origin $B`, `bash $F`, `xargs` fed $F) is then judged on the real text in the first reading and as an unknown value in the second, exactly as
// the rest of the guard judges those. Uniform readings cover the real run only when the uses cannot see different values within one run, so a name qualifies
// only when: it has exactly one assignment, a bare `F=value` (not a prefix, not in $( ), a pipeline stage or a background job); nothing else on the line can bind
// it (no read / declare / export / printf -v / for / arithmetic / ${F:=…} / eval / source / function definitions / aliases or traps, no command named at run
// time); its value does not read itself; and every use comes after the assignment, in the subshells it is in, and outside unquoted heredoc bodies (those expand
// when their command runs, which may come before). Anything else keeps the denial. At most 4 names (16 readings) per line.
const MAX_READINGS = 64;
const varWordRe = (k) => new RegExp(`(?<![A-Za-z0-9_])${k}(?![A-Za-z0-9_])`, 'g');
const bindWordRe = (k) => new RegExp(`(?<![A-Za-z0-9_]|\\$|\\$\\{)${k}(?![A-Za-z0-9_])`); // (the name, not a `$k` / `${k` read of it)
// #81: literal loop text beyond LOOP_WORD_IN: what the parser unquoted. No `$` or backtick (an expansion), brace or backslash, and no leading `=` (zsh expands `=cmd`).
// (A value is substituted as written and never read again, so quotes, `;&|<>` and the like in it do no harm; `eval "$c"` re-reads it exactly as the shell would.) An UNQUOTED word with a character zsh may read as a pattern (`^ # ~ ( ) |`, parser: not in litWords) is not text: refused, as is `~user`. A leading `~/` is the home
// directory like anywhere else on the line, only when the header holds no quote or backslash (a quoted `"~/x"` is the literal text, and the parser's word does not say which it was).
// Not here: `*?[` globs (LOOP_WORD_IN, judged as candidates where the word lands).
// (The `$` test is defence in depth: a word with `$` is routed to the expand reading (`expand` in onceAssignedNames), which loopWordAt refuses unless it works out to plain text.)
const LOOP_TEXT = /^(?!=)[^$\x60{}\\]*$/;
function loopTextWord(w, site) {
  if (!LOOP_TEXT.test(w)) return false;
  if (w === '~' || w.startsWith('~/')) return !/['"\\]/.test(String(site.raw ?? "'"));
  // (An unquoted `~user`, `^x` or `*.sh~x` is never in litWords. The pattern test is defence in depth for a script position: scriptFileOf reads such a word as a glob that cannot be resolved and refuses it.)
  return site.litWords?.has(w) === true || !/[\^#~()|]/.test(w);
}
// A loop word the readings follow: literal text (globs included) and `$NAME` / `${NAME}`; what it is worked out to must be literal text (LOOP_WORD).
// (not a name followed by `[` or `:`: zsh reads `$B[1,6]` as a subscript and `$B:r` as a modifier, where this guard would read text; nor a word that starts
// with `=`: zsh expands `=cmd` to the path of a command. The name takes every letter that follows: `$BB:r` must not read as `$B` + `B:r`)
const LOOP_WORD = /^[A-Za-z0-9_@%+=:,./*?[\]-]+$/;
const LOOP_WORD_IN = /^(?!=)(?:[A-Za-z0-9_@%+=:,./*?[\]-]|\$[A-Za-z_][A-Za-z0-9_]*(?![A-Za-z0-9_[:])|\$\{[A-Za-z_][A-Za-z0-9_]*\}(?![\[:]))+$/;
// names a shell, git, gh, an interpreter or this guard read for themselves (where they act is not only where the line expands them): never read
const SPECIAL_NAMES = /^(?:PATH|IFS|HOME|CDPATH|ENV|BASH_ENV|ZDOTDIR|PWD|OLDPWD|SHELL|SHELLOPTS|BASHOPTS|POSIXLY_CORRECT|PS\d|PROMPT_COMMAND|FPATH|MAILPATH|EDITOR|VISUAL|PAGER|TMOUT|HISTFILE|GIT\w*|GH_\w*|BASH\w*|ZSH\w*|LD_\w*|DYLD_\w*|NODE_\w*|NPM_\w*|PYTHON\w*|PERL\w*|RUBY\w*|PIPELINE_\w*|CLAUDE\w*|path|cdpath|fpath|manpath|mailpath|psvar|prompt\w*|precmd\w*|preexec\w*|chpwd\w*|periodic\w*|zshaddhistory\w*|zshexit\w*)$/;
// #81: the scan in onceAssignedNames counts a bare mention of a name as a possible assignment. These three tell a mention that is provably not one.
// awk's `-v NAME=value`: the mention follows `-v ` and the same command segment (up to a ; & | or newline) holds the word awk, so NAME= is awk's.
// Anything else keeps being counted (`sort -v f=1`, `awk … && f=x`, `f=x` after the awk command all stay).
// (The `-v` and awk-word tests are defence in depth: another layer already holds a real `-v NAME=` binder, `declare -v f=x` is a binder site the parser sees
// (sites.length !== 1), and every other `-v NAME=` is an argument word. They keep the skip to the one command whose `-v` is known to be awk's.)
function isAwkVar(text, i) {
  if (!/(?:^|\s)-v\s+$/.test(text.slice(Math.max(0, i - 40), i))) return false;
  const before = text.slice(0, i);
  const seg = before.slice(Math.max(before.lastIndexOf(';'), before.lastIndexOf('&'), before.lastIndexOf('|'), before.lastIndexOf('\n')) + 1);
  return /(?:^|\s)(?:awk|gawk|mawk|nawk)\s/.test(seg);
}
// A name read inside `$(( … ))`. The body must look like arithmetic (operators, numbers, names, parentheses: no `;`, quote, backtick, command
// substitution, and no two words side by side, which is how `read n` or `echo n` would look inside a `$((cmd); …)` that is really a subshell), and the
// name must not be assigned, incremented or indexed there (`n=`, `n+=`, `n<<=`, `n**=`, `n++`, `++n`, `n[0]=`).
const ARITH_ASSIGN_AFTER = /^\s*(?:(?:\*\*|&&|\|\||\^\^|<<|>>|[-+*/%&|^])?=(?!=)|\+\+|--|\[)/;
function enclosingArith(text, i) {
  const open = text.lastIndexOf('$((', i);
  if (open < 0) return null;
  let depth = 0;
  for (let j = open + 3; j < text.length; j++) {
    const c = text[j];
    if (c === '(') depth++;
    else if (c === ')') { if (depth > 0) depth--; else return text[j + 1] === ')' && j >= i ? text.slice(open + 3, j) : null; }
  }
  return null;
}
// (The body and enclosure tests are defence in depth: ARITH_ASSIGN_AFTER and the test for `++` / `--` before the name catch every assignment form, and a binder
// that takes the name as a word (`read n`) is a site the parser sees. They keep the skip to text that really is arithmetic.)
function isArithRead(text, i, len) {
  const body = enclosingArith(text, i);
  if (body === null) return false;
  if (!/^[\w\s+\-*/%&|^<>=!?:,()~.${}[\]]*$/.test(body) || /\w\s+\w/.test(body) || /\$\((?!\()/.test(body)) return false;
  if (ARITH_ASSIGN_AFTER.test(text.slice(i + len)) || /(?:\+\+|--)\s*$/.test(text.slice(0, i))) return false;
  return true;
}
// A bare word of the loop's own list that spells the loop's name (`for f in b c d e f`): the words are what the readings follow, so it is no assignment.
// The header found in the text must be the site's own (the same words), so quoted text that looks like a header never hides a later `read f`.
function isLoopListWord(text, i, k, site) {
  if (site.argv[0] !== 'for' || !/\s$/.test(text.slice(i - 1, i)) || !/^(?:\s|;|$)/.test(text.slice(i + k.length, i + k.length + 1))) return false;
  const head = new RegExp(`(?:^|[\\s;&|(){])for\\s+${k}\\s+in\\s+([^;\\n]*)`).exec(text);
  if (!head) return false;
  const start = head.index + head[0].length - head[1].length;
  if (i < start || i >= start + head[1].length) return false;
  // (defence in depth: quoted text is blanked by withoutLiteralText, and every `for NAME` in the text counts as an assignment, so a second header makes the count 2)
  const words = head[1].trim().split(/\s+/);
  const mine = site.argv.slice(3);
  return words.length === mine.length && words.every((w, x) => w === mine[x]);
}
// Why (#81 t8): `PSQL=/usr/bin/psql; for f in a b; do $PSQL -At -c "select 1" $f; done` and `S=/x; for n in 1 2; do $S/run.sh $S/m$n.sql; done` switched the readings off for the whole line,
// because the command word is only known at run time. The word is read only when it is plain text and `$NAME` / `${NAME}` (no quote or backslash around the command, no modifier or subscript),
// and each name is given by the line itself as literal text: assigned once, before, in the same subshells (a bare `NAME=value`), or by a reading (each of its values literal, none "not set").
// The resolved first word is then checked like a word written out: not a builtin that binds a name, sources, evals or changes the shell (BIND_HEADS).
const HEAD_IN = /^(?!=)(?:[A-Za-z0-9_@%+=:,./-]|\$[A-Za-z_][A-Za-z0-9_]*(?![A-Za-z0-9_[:])|\$\{[A-Za-z_][A-Za-z0-9_]*\}(?![\[:]))+$/;
const HEAD_VALUE = /^[A-Za-z0-9_@%+=:,./ -]*$/;
const BIND_HEADS = new Set([...SOURCING, 'eval', ...VAR_BUILTINS, ...VALUE_BINDERS, ...STATE_HAZARD_CMDS, 'set', 'builtin', 'command', 'exec', 'coproc', 'fc', 'let', '((', 'for', 'select', 'vared', 'zparseopts', 'print', 'compdef', 'noglob', 'time', 'nohup', 'env', 'xargs']);
function headResolves(c, cmds, ctx, out, text) {
  const head = c.argv[0];
  if (!HEAD_IN.test(head)) return false;
  // (the command word as written, after the keywords and prefix assignments that may come first in the segment: it is the head itself or the head in double quotes, so no single quote or backslash is in it)
  const toks = String(c.raw ?? '').trim().split(/\s+/);
  const wordAt = toks.findIndex((t) => t === head || t === `"${head}"`);
  if (wordAt < 0 || !toks.slice(0, wordAt).every((t) => /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*|do|then|else|elif|if|while|until|\{|\(|!|&&|\|\||time)$/.test(t))) return false;
  if (head.includes('/')) return true; // (a program by path is never a builtin)
  const at = cmds.indexOf(c);
  const valuesOf = (k, valueOk = (v) => HEAD_VALUE.test(v)) => {
    const o = out.find((x) => x.k === k);
    const site = cmds.findIndex((x) => !x.argv.length && Object.hasOwn(x.env ?? {}, k));
    if (o) {
      const vals = o.modes.map((m) => (m === 'set' ? (site >= 0 ? cmds[site].env[k] : null) : typeof m === 'object' && !m.expand ? m.val : null));
      return vals.every((v) => typeof v === 'string' && valueOk(v)) ? vals : null;
    }
    if (ctx.unsureVars.has(k) || ctx.tainted.has(k) || SPECIAL_NAMES.test(k)) return null;
    if (site < 0) return Object.hasOwn(ctx.vars, k) && HEAD_VALUE.test(ctx.vars[k]) && valueOk(ctx.vars[k]) ? [ctx.vars[k]] : null; // (given by an earlier line, or by the caller)
    const mine = [...text.matchAll(varWordRe(k))].filter((m) => !/\$\{?$/.test(text.slice(Math.max(0, m.index - 2), m.index)));
    const x = cmds[site];
    if (mine.length !== 1 || text[mine[0].index + k.length] !== '=' || site > at || x.depth > 0 || ranInSubshell(cmds, site) || !Array.isArray(x.grp) || !Array.isArray(c.grp) || x.grp.some((id, j) => c.grp[j] !== id)) return null;
    return valueOk(x.env[k]) ? [x.env[k]] : null;
  };
  // #746 item 5: `"$NEW" version` with `NEW="$P/dir/tool"`: a quoted word is not split, and a value written with a `/` (plain text and names, as HEAD_IN) makes the word a path to a program, never a builtin or a
  // function, whatever `$P` holds. (Unquoted it may split at a blank of `$P`, so it is not read here.)
  const named = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/.exec(head);
  if (named && toks[wordAt] === `"${head}"` && valuesOf(named[1] ?? named[2], (v) => HEAD_IN.test(v) && v.includes('/'))) return true;
  let words = [head];
  for (const k of new Set([...head.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]))) {
    const vals = valuesOf(k);
    if (!vals) return false;
    words = words.flatMap((w) => [...new Set(vals)].map((v) => w.replace(new RegExp(`\\$(?:\\{${k}\\}|${k}(?![A-Za-z0-9_]))`, 'g'), () => v)));
    if (words.length > 16) return false;
  }
  return words.every((w) => {
    const nm = baseName(w.trim().split(/\s+/)[0] ?? '');
    return nm !== '' && !BIND_HEADS.has(nm) && !bindsRunTimeName({ ...c, argv: [nm, ...c.argv.slice(1)] });
  });
}
// #746 item 5: the shells that split an unquoted variable on blanks (the command word is read by name, so `/bin/bash` counts too)
const SPLITTING_SHELLS = new Set(['bash', 'sh', 'dash']);
const SPLIT_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;
// #746 item 5: for a loop word that is exactly `$NAME` / `${NAME}`: how many words NAME's value has, when ONE bare assignment gives NAME plain words with blanks between them (no `$`, backtick, quote or glob).
// 0 for anything else (assigned elsewhere or twice, a one-word value, a prefix of a command): the loop word is then read as it was, not split.
function splitCountOf(w, cmds) {
  const m = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))$/.exec(w);
  const k = m?.[1] ?? m?.[2];
  if (!k) return 0;
  const at = cmds.filter((c) => Object.hasOwn(c.env ?? {}, k));
  if (at.length !== 1 || at[0].argv.length) return 0;
  const words = String(at[0].env[k]).replace(/^[ \t\n]+|[ \t\n]+$/g, '').split(/[ \t\n]+/); // (only the blanks bash splits at: a U+00A0 stays in its word and SPLIT_WORD refuses it)
  return words.length > 1 && words.every((x) => SPLIT_WORD.test(x)) ? words.length : 0;
}
// The commands that bind `k` as the scan of onceAssignedNames reads them: a prefix or bare assignment, a binder word that names it, an implicit binder (indexes into cmds).
// (a binder's word binds k when it names k itself: `$k` / `${k…}` there is a value it reads, `printf '%s' $p` without -v binds nothing; #56 replay)
// #746 D′: the refusal of a name that is a loop name AND assigned plainly says how to rewrite it
export const LOOP_NAME_HINT = ' If it is a loop name, give the plain assignment (or the other loop) a name of its own.';
export const loopAndPlain = (cmds, k) => cmds.some((c) => isLoopHeaderOf(c, k)) && cmds.some((c) => !c.argv.length && Object.hasOwn(c.env ?? {}, k));
function bindSitesOf(cmds, k) {
  const sites = [];
  for (const [i, c] of cmds.entries()) {
    const nm = c.argv.length ? baseName(c.argv[0]) : '';
    const binder = VAR_BUILTINS.includes(nm) || (VALUE_BINDERS.has(nm) && (nm !== 'printf' || c.argv.some((w) => /^-[A-Za-z]*v/.test(w)))) || nm === 'for' || nm === 'select';
    if (Object.hasOwn(c.env ?? {}, k) || (binder && c.argv.slice(1).some((a) => bindWordRe(k).test(a))) || implicitBindsOf(c).includes(k)) sites.push(i);
  }
  return sites;
}
export const isLoopHeaderOf = (c, k) => c.argv[0] === 'for' && c.argv[1] === k && c.argv[2] === 'in' && c.argv.length > 3;
// Every mention of `k` in the text the shell reads (quoted text blanked): how many are assignments (`k=`, the loop's own `for k`), and whether one is odd (`${k:=…}`, `k[…]`, a bare word that could bind it).
// (`forSite`: the first `for k in` header, whose list words are no assignment; `anyFor`: a `for k` in the text is the loop's own name)
function scanMentions(text, k, forSite, anyFor) {
  let assigns = 0;
  let odd = false;
  for (const m of text.matchAll(varWordRe(k))) {
    const before = text.slice(Math.max(0, m.index - 2), m.index);
    const after = text.slice(m.index + k.length, m.index + k.length + 2);
    if (before.endsWith('${')) { if (/^(?::?=|::)/.test(after) || after[0] === '[') odd = true; continue; } // (zsh `${k::=x}` assigns too)
    if (before.endsWith('$')) { if (after[0] === '[') odd = true; continue; }
    // (a name right after - . / is part of an option or a path, `ps -p $p`, `cd /tmp/p`: no assignment can start there)
    // (nor right after a backslash: `\s` / `\n` in a regex, or `\n=x` outside quotes, is text or one word that starts with the backslash. #81)
    if (/--\s*$/.test(text.slice(Math.max(0, m.index - 40), m.index)) && enclosingArith(text, m.index) !== null) { odd = true; continue; } // ($((--n)) decrements; the `-` below is a path or an option otherwise)
    if (/[-./\\]$/.test(before)) continue;
    if (after[0] === '=' && isAwkVar(text, m.index)) continue; // (awk's `-v NAME=value` sets awk's variable, not the shell's. #81)
    if (isArithRead(text, m.index, k.length)) continue; // (a read inside $(( )); an assignment operator there is not skipped. #81)
    if (isLoopListWord(text, m.index, k, forSite)) continue; // (`for f in b c f`: a word of the list. #81)
    if (after[0] === '=') { assigns++; continue; }
    if (/(?:^|[\s;&|(){])for\s+$/.test(text.slice(Math.max(0, m.index - 8), m.index)) && anyFor) { assigns++; continue; } // (the loop's own name)
    odd = true;
  }
  return { odd, assigns };
}
function onceAssignedNames(cmds, ctx, str) {
  if (ctx.tainted.size || cmds.truncated || cmds.dynamicOther || definesFunction(str, cmds) || cmds.some(isStateHazard) || !subshellsTrusted(cmds) || indirectExpansionOnLine(str, cmds)) return [];
  const heads = []; // (#81 t8: the commands named by a variable; each is resolved below, once the readings are known, and judged as the command it names)
  for (const c of cmds) {
    if (!c.argv.length) continue;
    const nm = baseName(c.argv[0]);
    if (DYNAMIC.test(c.argv[0])) { heads.push(c); continue; }
    if (SOURCING.includes(nm) || nm === 'eval' || bindsRunTimeName(c)) return [];
    // Why (#56 replay): only a binder whose NAME is only known at run time may set any name (`export $X=1`, `read $V`); a value that expands
    // (`export PATH=/x:$PATH`, the first command of many lines) names its target. printf binds only with -v.
    if (VAR_BUILTINS.includes(nm)) {
      if (declAttrs(c.argv).unknown || c.argv.slice(1).some((w) => DYNAMIC.test(w.includes('=') ? w.slice(0, w.indexOf('=')) : w))) return [];
    } else if (VALUE_BINDERS.has(nm) && (nm !== 'printf' || c.argv.some((w) => /^-[A-Za-z]*v/.test(w)))) {
      if (c.argv.slice(1).some((w) => DYNAMIC.test(w))) return [];
    }
  }
  const ar = arithAssignedNames(str, cmds); // (an arithmetic can assign a name the text scan below does not show. Defence in depth for the skip of ar.names and ar.dynamic below: the mention scan already refuses a name whose assignment it sees, and collectAssignments made the names unsure)
  if (ar.dynamic) return [];
  const spans = /<</.test(str) ? cmds.heredocSpans : [];
  if (!Array.isArray(spans)) return [];
  const blank = withoutHeredocBodies(str, cmds);
  const text = blank === null ? null : withoutLiteralText(blank, { dqData: true });
  if (text === null) return [];
  const live = spans.filter(([, , quoted]) => !quoted).map(([a, b]) => str.slice(a, b)); // (unquoted bodies: they expand when their command runs)
  const mentions = (c, k) => {
    const re = new RegExp(`\\$\\{?${k}(?![A-Za-z0-9_])`);
    return [...c.argv, ...Object.values(c.env ?? {}), ...(c.redirects ?? []).map((r) => r.target ?? '')].some((w) => re.test(String(w)));
  };
  const out = [];
  const modified = zshModifiedNames(cmds.flatMap((c) => [...c.argv, ...Object.values(c.env ?? {}), ...(c.redirects ?? []).map((r) => r.target ?? ''), ...(c.wrapperOuts ?? []).map((o) => o.target ?? '')])); // (#74: `$k:r` / `$k[1]` is not the value a reading gives k)
  for (const k of ctx.unsureVars) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || SPECIAL_NAMES.test(k) || modified.has(k) || ar.names.has(k)) continue;
    const sites = bindSitesOf(cmds, k);
    // #81 t6: a name that only `for` loops one after another bind (`for n in 1 2; do …; done; for n in 3 4; do …; done`) takes every word of every list (below)
    const isForSite = (c) => isLoopHeaderOf(c, k);
    // #746 D: a loop name the line also assigns plainly: one loop does the work, the rest of the line is inert (loopEpochName); the readings are the words of that loop alone
    const mixed = sites.length > 1 && !sites.every((i) => isForSite(cmds[i]));
    const epoch = mixed ? loopEpochName(cmds, k, str, { tainted: ctx.tainted.size > 0 }) : null;
    // (defence in depth for the all-`for` test: loopsInSequence below counts the `for k in` headers, and a binder site is not one, so it refuses the line too)
    if (sites.length === 0 || (mixed && !epoch)) continue;
    const s = sites[0];
    const site = cmds[s];
    // (every site, not only the first: defence in depth for the later ones, whose bad word the union of the words finds at every use anyway)
    if (sites.some((i) => cmds[i].depth > 0 || ranInSubshell(cmds, i))) continue;
    // (every loop in the same subshell as the first: a loop in `( … )` or a pipe stage mixed with one outside it is not read. Defence in depth for the pipe / background loop,
    // which markClosedOut marks as conditional, so the readings below also hold the unset name; the subshell loop is the case this stops: its value is lost outside it)
    if (sites.some((i) => !Array.isArray(cmds[i].grp) || cmds[i].grp.length !== site.grp?.length || cmds[i].grp.some((id, j) => id !== site.grp[j]))) continue;
    // the values it can take: a bare assignment's text (or none: it did not run), or each word of a `for k in …` list
    let modes;
    if (!epoch && !site.argv.length) {
      if (new RegExp(`\\$\\{?${k}(?![A-Za-z0-9_])`).test(String(site.env[k]))) continue; // (its value reads itself)
      modes = ['set', 'skip'];
    } else if (epoch || isForSite(site)) {
      // (each word as written: a glob stands for the files it matches, judged as candidates where the word lands; a word that splits or brace-expands is not read)
      // Why (#56 replay): `B=app/x && for f in $B/a.ts $B/b.ts` and `for f in "app/[id]/page.tsx"` were refused. A word may also hold `[…]` (a glob class, judged like
      // `*`) and `$NAME` / `${NAME}`: such a word is worked out when the walk reaches the `for` (loopWordAt), with what is known there. Not when the header holds a
      // single quote or a backslash (`'$B'` is the text $B, which the argv no longer shows), nor where IFS may be set (ifsMayBeSet: it changes how the value splits).
      // #81: a word may also be any other literal text the parser has unquoted (a space, parentheses, a `#` or `^`, empty: loopTextWord), and a word that is one command substitution
      // (site.subWords): its value is only known at run time and is judged where it lands, as `for p in $(…)` alone is (computedLoopWord); the literal words beside it are read one by one.
      // #81 t6: with several loops the readings are every word of every list (deduplicated), and the unset name when any loop may not run. A use anywhere (in a loop's body,
      // between the loops, after them) sees a word of one of the lists or the value the name had before, so each is covered; a bad word in ANY list is found at every use
      // (the same as before for one loop: a union of one). Nothing here depends on which loop a use is in, so a nested loop would be read soundly too; it stays refused (below).
      const seen = new Map();
      let mayNot = false;
      let bad = false;
      for (const si of epoch ? [epoch.site] : sites) {
        const lp = cmds[si];
        const words = lp.argv.slice(3);
        const computed = (w) => lp.subWords?.has(w) === true;
        const textual = (w) => !computed(w) && !LOOP_WORD_IN.test(w) && loopTextWord(w, lp);
        if (!words.every((w) => computed(w) || LOOP_WORD_IN.test(w) || textual(w))) { bad = true; break; }
        const expand = words.some((w) => w.includes('$') && !computed(w));
        if (expand && (/['\\]/.test(String(lp.raw ?? "'")) || ifsMayBeSet(ctx) || words.some((w) => [...w.matchAll(/\$\{?(\w+)/g)].some((x) => x[1] === k)))) { bad = true; break; }
        // #746 item 5: in a bash / sh / dash script `for f in $LIST` loops over the words of LIST's value: one reading per word, judged as `for f in a b` is. The header holds no quote or
        // backslash and ifsMayBeSet is false (above); loopWordAt compares the value it finds with the count read here, so a value that differs is refused.
        const splittable = ctx.wordSplits === true && !/["'\\]/.test(String(lp.raw ?? "'"));
        for (const w of words) {
          const n = splittable && !computed(w) ? splitCountOf(w, cmds) : 0;
          if (n > 0) { for (let i = 0; i < n; i++) seen.set(`s${i}/${n}:${w}`, { val: w, expand: true, split: { n, i } }); continue; }
          const m = w.includes('$') && !computed(w) ? { val: w, expand: true } : { val: w };
          seen.set((m.expand ? 'x' : 'v') + w, m);
        }
        // (#56, Codex review of 8b86e2b: `false && for b in agent/x; do :; done; git push origin $b` pushes the value b had before. Where the loop may not run, or a
        // word is a glob that may match nothing, the name may also keep that value: one more reading, the name not set by the line)
        // (the `for` itself carries its own loop mark, so mayNotRun cannot tell; after any earlier loop mark it may sit in an outer loop that runs no time.
        // For a later loop of the same name that look-back would always find the earlier loop: a loop opened between them is judged by the first loop's look-back and the readings above)
        const ctl = lp.ctl;
        if (!ctl || cmds.ctlBroken || cmds.truncated || ctl.cond || ctl.fn || ctl.trap || lp.sep === '&&' || lp.sep === '||' || (!epoch && si === s && cmds.slice(0, s).some((c) => !c.ctl || c.ctl.loop)) || words.some((w) => /[*?[]/.test(w))) mayNot = true;
      }
      if (bad) continue;
      // loops one after another, none inside another (a nested loop that reuses the name keeps the denial): between two headers every loop opened is closed
      // (defence in depth: the readings above are sound for a nested loop too; this keeps the refusal that was asked for. A miscount can only refuse more, or read a nested loop soundly.)
      if (!epoch && sites.length > 1 && !loopsInSequence(text, k, sites.length)) continue;
      modes = [...seen.values()];
      if (mayNot) modes.push('skip');
    } else continue;
    if (live.some((b) => varWordRe(k).test(b))) continue;
    // every mention in the text the shell reads: one assignment, the rest plain references (no ${k:=…} / ${k=…}, no k[…], no other bare word k)
    const { odd, assigns } = scanMentions(text, k, epoch ? cmds[sites.find((i) => isForSite(cmds[i]))] : site, sites.some((i) => cmds[i].argv[0] === 'for'));
    if (odd || assigns !== sites.length) continue;
    let ok = true;
    for (const [i, c] of cmds.entries()) {
      if (sites.includes(i) || !mentions(c, k)) continue;
      if (i < s || !Array.isArray(c.grp) || site.grp.some((id, j) => c.grp[j] !== id)) { ok = false; break; }
    }
    if (ok) out.push({ k, modes });
  }
  // #81 t8: a command named by a variable can bind a name or run code in this shell (`X=read; $X f`, `X=eval`) when it is one of those; it is read only when every name in its word
  // has literal text (one value, or each value of a reading) and no value names such a builtin (a head with a `/` is a program by path, whatever the names hold)
  if (heads.length && !heads.every((c) => headResolves(c, cmds, ctx, out, text))) return [];
  // #81 t5: asked for only when the product is over the cap (judgeReadings): which names can be read one group at a time
  out.split = () => independentReadings(cmds, str, out);
  return out;
}
// #746 D: a loop name the line also assigns plainly (`for v in a b c; do sh ./$v.sh; done; v=z; for v in d e; do echo $v; done`). The line is judged like a single loop when ONE loop does the work and the rest is inert:
// every stretch of the line under the name (an EPOCH: from one assignment or loop header of the name to the next) but one runs only inert commands, the one that does not starts at a `for` header and its work is in that loop's body
// (the WORKING loop), and no other name, binder or cd takes its value from the loop name. So no value of one stretch can meet another's: the working loop's words are the only values anything reads.
// Returns { site: the index of the working loop's header in cmds, words } or null. Everything not proven stays refused. `tainted`: the caller's own answer (git: ctx.tainted; the files guard has none).
// Inert: a loop's closer or a `then` / `else` word with no redirect; a site of the name (no prefix env, no redirect); `echo` / `:` / `true` spelled bare (one leading `do` / `then` / `else` allowed), unwrapped, with no prefix env
// or redirect, outside a pipeline or substitution, whose arguments are plain literal words or `$k` / `${k}` alone. (`printf` is not: `%n` assigns.)
const EPOCH_LIT = /^[A-Za-z0-9_@%+=:,.\/-]*$/;
const EPOCH_RAW = /^[A-Za-z0-9_@%+=:,.\/$"{}\s-]*$/; // (no substitution, glob, backslash, tilde or single quote in an inert command)
export function loopEpochName(cmds, k, str, { tainted = false } = {}) {
  if (typeof str !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || SPECIAL_NAMES.test(k) || tainted || cmds.truncated || cmds.dynamicOther || cmds.ctlBroken || /<</.test(str)) return null;
  if (definesFunction(str, cmds) || cmds.some(isStateHazard) || !subshellsTrusted(cmds) || indirectExpansionOnLine(str, cmds)) return null;
  const reads = new RegExp(`\\$\\{?${k}(?![A-Za-z0-9_])`);
  const own = (w) => w === `$${k}` || w === `\${${k}}`;
  for (const c of cmds) {
    if (Object.values(c.env ?? {}).some((v) => reads.test(String(v)))) return null; // (a prefix or bare assignment that takes its value from k carries it into another name)
    if (!c.argv.length) { if ((c.redirects?.length ?? 0) > 0) return null; continue; } // (a redirect on a loop's closer or a bare assignment is no inert word)
    const nm = baseName(c.argv[0]);
    if (SOURCING.includes(nm) || nm === 'eval' || bindsRunTimeName(c)) return null;
    if (DYNAMIC.test(c.argv[0]) && !own(c.argv[0])) return null; // (a command word known only at run time, other than the loop name's own)
    if (nm === 'set' && c.argv.slice(1).some((a) => /^[-+][A-Za-z]*a|^allexport$/.test(a))) return null; // (every assignment would be exported)
    if ((VAR_BUILTINS.includes(nm) || VALUE_BINDERS.has(nm) || nm === 'for' || nm === 'select') && c.argv.slice(1).some((a) => reads.test(a) && !isLoopHeaderOf(c, k))) return null; // (a word that binds a name from k)
    if (nm === 'for' && c.argv[1] !== k && c.argv.slice(3).some((a) => reads.test(a))) return null;
  }
  const ar = arithAssignedNames(str, cmds);
  if (ar.dynamic || ar.names.has(k)) return null;
  if (zshModifiedNames(cmds.flatMap((c) => [...c.argv, ...Object.values(c.env ?? {}), ...(c.redirects ?? []).map((r) => r.target ?? ''), ...(c.wrapperOuts ?? []).map((o) => o.target ?? '')])).has(k)) return null;
  // the sites: loop headers and plain assignments, nothing else binds k
  const sites = bindSitesOf(cmds, k);
  const heads = sites.filter((i) => isLoopHeaderOf(cmds[i], k));
  const plains = sites.filter((i) => !cmds[i].argv.length);
  if (!heads.length || !plains.length || heads.length + plains.length !== sites.length) return null;
  const idOf = (i) => cmds[i].loops?.[0];
  for (const i of sites) {
    const c = cmds[i];
    if (c.depth > 0 || ranInSubshell(cmds, i) || c.maybeBg === true || !Array.isArray(c.grp) || c.grp.length > 0 || c.sep === '&&' || c.sep === '||' || !c.ctl || c.ctl.cond || c.ctl.fn || c.ctl.trap || (c.redirects?.length ?? 0) > 0) return null;
    if (isLoopHeaderOf(c, k)) {
      // (its own loop mark and no other loop around it: no nested header)
      if (c.ctl.loop !== true || c.loops?.length !== 1) return null;
      if (c.subWords?.size > 0 || !c.argv.slice(3).every((w) => !/[$*?[\]]/.test(w) && ((LOOP_WORD.test(w)) || loopTextWord(w, c)))) return null;
    } else {
      // (a bare `k=LIT`: the only name it sets, a literal value written plainly, outside every loop and every conditional)
      const v = c.env?.[k];
      if (Object.keys(c.env).length !== 1 || typeof v !== 'string' || !EPOCH_LIT.test(v) || /^[=~]/.test(v) || String(c.raw ?? '').trim() !== `${k}=${v}` || c.ctl.loop || (c.loops?.length ?? 0) > 0 || mayNotRun(cmds, flowStart(cmds), i)) return null;
    }
  }
  // every use comes after the first site
  const first = sites[0];
  for (const [i, c] of cmds.entries()) {
    if (sites.includes(i)) continue;
    if (i < first && [...c.argv, ...Object.values(c.env ?? {}), ...(c.redirects ?? []).map((r) => r.target ?? '')].some((w) => reads.test(String(w)))) return null;
  }
  // inert or not, per epoch
  const inert = (c, i) => {
    if ((c.redirects?.length ?? 0) > 0) return false;
    if (!c.argv.length) return Object.keys(c.env ?? {}).length === 0;
    if (c.depth > 0 || Object.keys(c.env ?? {}).length > 0 || ranInSubshell(cmds, i) || c.maybeBg === true || c.wrapped === true || c.subWords?.size > 0) return false;
    const raw = String(c.raw ?? '').trim().replace(/^(?:do|then|else)\s+/, '');
    const m = /^(echo|:|true)(?:\s|$)/.exec(raw);
    if (!m || c.argv[0] !== m[1] || !EPOCH_RAW.test(raw)) return false;
    return c.argv.slice(1).every((w) => EPOCH_LIT.test(w) || own(w));
  };
  let working = null;
  let epoch = -1;
  for (const [i, c] of cmds.entries()) {
    if (sites.includes(i)) { epoch = i; continue; }
    if (inert(c, i)) continue;
    if (working !== null && working !== epoch) return null; // (work in more than one stretch)
    working = epoch;
    if (epoch < 0 || !isLoopHeaderOf(cmds[epoch], k) || !c.loops?.includes(idOf(epoch))) return null; // (work before the first site, in a plain assignment's stretch, or after the loop's `done`)
  }
  if (working === null || working < 0) return null;
  // (a plain assignment between an earlier loop header and the working loop is the "second binder" shape that stays refused: t6 twins in guard-readings-scopes.test.mjs)
  if (plains.some((p) => p < working && heads.some((h) => h < p))) return null;
  const words = cmds[working].argv.slice(3);
  // the text must show exactly the sites found (a name bound where the parser did not see it keeps the refusal)
  const blank = withoutHeredocBodies(str, cmds);
  const text = blank === null ? null : withoutLiteralText(blank, { dqData: true });
  if (text === null) return null;
  const { odd, assigns } = scanMentions(text, k, cmds[heads[0]], true);
  if (odd || assigns !== sites.length) return null;
  return { site: working, words };
}
// #81 t5: the readings of names that cannot meet are counted by SUM (each name's own values with the others at their first), not multiplied. Names meet when one command reads
// both (also a `for` header, an assignment and the names its value is built from); a command is then judged on its own words and nothing else only when the line holds no
// command that could run a script or change the state the others are judged in (a script may read any name the line has set; a write may be the script a later command runs;
// cd and git / gh state). So every command of the line must be a bare assignment or a plain tool named without a path that the guard does not open as a script: a builtin
// that only reads or tests (UNSURE_OK) or a tool that only runs a program elsewhere (OPAQUE_TOOLS: docker, npm, ps …). Anything else gives null: the product, as before.
// Null also when a name is not plainly a group member of its own; the groups come as arrays of indexes into `names`.
// (t11: not npm / npx: since t9 they open and run package scripts, which read any name the line exported -- see the pmCall test below)
const OPAQUE_TOOLS = new Set(['docker', 'supabase', 'psql', 'ps', 'lsof', 'pgrep', 'pidof', 'kill', 'rm', 'mkdir', 'touch', 'cp', 'mv', 'du', 'df', 'file', 'shasum', 'diff', 'cmp', 'uname', 'whoami', 'hostname', 'id', 'wait']);
function independentReadings(cmds, str, names) {
  for (const c of cmds) {
    if (!c.argv.length) continue;
    const head = c.argv[0];
    if (typeof head !== 'string' || DYNAMIC.test(head) || head.includes('/') || !(UNSURE_OK.has(head) || OPAQUE_TOOLS.has(head))) return null;
    if (VAR_BUILTINS.includes(head) || VALUE_BINDERS.has(head)) continue; // (a binder is a site of the name it binds: it joins the group below)
    if (pmCall(c.argv) || c.viaRunner) return null; // (a package manager runs scripts that read the line's names)
    if (splicesOptions(c.argv) || scriptFileOf(c.argv, c.raw, str) !== null) return null; // (defence in depth: none of these names opens a script; the readings of a script are never split)
  }
  const parent = names.map((_, i) => i);
  const find = (i) => { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; };
  const reads = names.map(({ k }) => new RegExp(`\\$\\{?${k}(?![A-Za-z0-9_])`));
  const bare = names.map(({ k }) => varWordRe(k));
  for (const c of cmds) {
    const text = [c.raw ?? '', ...c.argv, ...Object.values(c.env ?? {}), ...(c.redirects ?? []).map((r) => r.target ?? '')].join('\n');
    // (a name read as `$k` / `${k…}`; as a bare word only where the shell reads a bare word as a name -- arithmetic, `[[ ]]`, `let`, a subscript -- or binds it: a `for` / binder word, a prefix assignment.
    // Elsewhere a bare `p` is a flag (`ps -p`), not the name.)
    const nm = c.argv.length ? c.argv[0] : '';
    const bareOk = /\(\(|\[|\blet\b/.test(text);
    const binds = nm === 'for' || nm === 'select' || VAR_BUILTINS.includes(nm) || VALUE_BINDERS.has(nm);
    let first = -1;
    for (let i = 0; i < names.length; i++) {
      const { k } = names[i];
      if (!reads[i].test(text) && !(bareOk && bare[i].test(text)) && !(binds && c.argv.slice(1).some((a) => bare[i].test(a))) && !Object.hasOwn(c.env ?? {}, k) && !implicitBindsOf(c).includes(k)) continue;
      if (first < 0) first = i; else parent[find(i)] = find(first);
    }
  }
  const groups = new Map();
  for (let i = 0; i < names.length; i++) { const r = find(i); groups.set(r, [...(groups.get(r) ?? []), i]); }
  return [...groups.values()];
}
// #81 t6: the `for NAME in` headers in the (quote-blanked) text are `count` in number and each one's loop is closed before the next opens
function loopsInSequence(text, k, count) {
  const heads = [...text.matchAll(new RegExp(`(?:^|[\\s;&|(){])for\\s+${k}\\s+in(?=\\s)`, 'g'))].map((m) => m.index + m[0].indexOf('for'));
  if (heads.length !== count) return false;
  const opens = /(?:^|[\s;&|(){])(?:for|while|until|select|repeat|foreach)(?=\s|$)/g;
  const closes = /(?:^|[\s;&|(){])done(?=[\s;&|(){}]|$)/g;
  for (let j = 0; j + 1 < heads.length; j++) {
    const seg = text.slice(heads[j] - 1 < 0 ? 0 : heads[j] - 1, heads[j + 1]);
    if ((seg.match(opens) ?? []).length !== (seg.match(closes) ?? []).length) return false;
  }
  return true;
}
// A reading's loop word that holds `$NAME` gets its value where the `for` runs (every use of the loop name comes after it): the names it reads must be known
// there and give literal text, else the reading is refused. Null when the value is set.
function loopWordAt(k, ctx) {
  const pin = ctx.pins.get(k);
  const v = expandVars(pin.val, ctx);
  if (pin.split) {
    // #746 item 5: word i of the list's value; the value must be what the reading was made for (the same count, every word plain text)
    const ws = v.includes('$') ? [] : v.replace(/^[ \t\n]+|[ \t\n]+$/g, '').split(/[ \t\n]+/);
    if (ws.length !== pin.split.n || !ws.every((x) => SPLIT_WORD.test(x))) return deny(`$${k} takes a loop word built from a variable whose value is not known here (or is not plain text), so its value at run time cannot be verified. Rewrite: write the loop words out.`);
    ctx.vars[k] = ws[pin.split.i];
    return null;
  }
  if (v.includes('$') || !LOOP_WORD.test(v)) return deny(`$${k} takes a loop word built from a variable whose value is not known here (or is not plain text), so its value at run time cannot be verified. Rewrite: write the loop words out.`);
  ctx.vars[k] = v;
  return null;
}
// Judges the line once per reading of the names (each assignment ran, or did not); the first denial wins. Null when there is nothing to read.
// #81: also for a script the guard opened (evalString's `child`: a shell of its own), whose text is read like a line of its own: a loop in the script, a name it assigns once.
// (The line's own names reach it as they are: a name the script assigns once is then judged both ways too, so a collision with the line's loop name (`for n in 1 2; do bash brief.sh $n; done`
// with `n=$2` in brief.sh) is read by the same readings. A name the line exports reaches the script, one it does not export may not; the script is judged as if all did, the stricter way.)
// What the script leaves behind for the text that ran it is the union of its readings: a branch, an alias or a config the readings leave differently is unknown, as for a candidate script
// (defence in depth: a name that reaches a git command is refused as unsure in the reading where its assignment did not run, so the readings do not leave different states in practice).
function judgeReadings(str, startDir, ctx, level, names, saved) {
  if (pinsAt(ctx, level) || names.length === 0) return null;
  // each reading is one mode per name. Names that cannot meet (independentReadings) are read a group at a time, the others at their first mode: the sum of the groups' sizes
  // (each at most the cap, the sum too) instead of their product; else every combination of all of them, at most the cap
  let plan = null;
  const product = (idx) => idx.reduce((n, i) => n * names[i].modes.length, 1);
  const all = names.map((_, i) => i);
  if (product(all) > MAX_READINGS) {
    const groups = names.split?.();
    // (the per-group test is defence in depth: a group over the cap makes the sum over the cap too)
    if (!groups || groups.length < 2 || groups.some((g) => product(g) > MAX_READINGS) || groups.reduce((n, g) => n + product(g), 1 - groups.length) > MAX_READINGS) return null;
    plan = [];
    groups.forEach((g, gi) => {
      for (let r = gi === 0 ? 0 : 1; r < product(g); r++) {
        const pick = names.map(() => 0);
        let rest = r;
        for (const i of g) { pick[i] = rest % names[i].modes.length; rest = Math.floor(rest / names[i].modes.length); }
        plan.push(pick);
      }
    });
  }
  const total = plan ? plan.length : product(all);
  const outer = [ctx.pins, ctx.pinsLevel];
  let dirty = false;
  let envDirty = false;
  let unknownAny = false; // (#505: some reading left the every-branch-unknown mark on)
  const moved = new Set(); // (directories whose branch some reading left different from the start; alias keys likewise: see below)
  const redefined = new Set();
  // (#352 R4-F1, R6-B1: the readings of a loop word are consecutive iterations of ONE loop, and a word can steer more than a git subcommand (`npm run $s`, `bash $s.sh` are another script per reading), so what the
  // body of a loop leaves for its next iteration is the union over ALL readings: the carry of each loop is shared (ctx.readingMemo), every reading judges the loop's body from entry + that carry, and the readings
  // are judged again while the carry grows (a reading judged before another one added to it). The same goes for the places the body starts an iteration in (R7-B1: `cd /work/$s` moves iteration a to a place
  // where iteration b runs): every reading judges the body from every start any reading found. More passes than MAX_READING_PASSES refuse.)
  const memo = total > 1 ? { str, level, carries: new Map(), dirs: new Map() } : null;
  const memoSize = () => { let n = 0; for (const c of memo.carries.values()) n += carrySize(c); for (const d of memo.dirs.values()) n += d.length - 1; return n; }; // (a loop's starts: the first is where its entry is, the others are places a body moved to)
  const outerMemo = ctx.readingMemo;
  ctx.readingMemo = memo;
  try {
   for (let pass = 0; ; pass++) {
    const before = memo ? memoSize() : 0;
    for (let r = 0; r < total; r++) {
      checkDeadline(ctx.budget);
      countReading(ctx.budget); // (the readings of the whole evaluation, nested scripts included, share one allowance)
      restoreLineState(ctx, saved);
      ctx.pinsLevel = level;
      ctx.pins = new Map();
      let rest = r;
      for (const [x, { k, modes }] of names.entries()) {
        const m = plan ? modes[plan[r][x]] : modes[rest % modes.length];
        rest = Math.floor(rest / modes.length);
        ctx.pins.set(k, m);
        if (typeof m === 'object') ctx.vars[k] = m.val; // (a loop variable: every use comes after the `for`, so it holds the word from the start)
      }
      const v = evalString(str, startDir, ctx, level);
      if (v.decision === 'deny') return v;
      dirty ||= ctx.cfgDirty;
      envDirty ||= ctx.envCfgDirty;
      unknownAny ||= ctx.branchesUnknown === true;
      // (t4 state-union, security review: the end state of EVERY reading is compared with the start, not only the last one's: a branch or alias an earlier reading changed
      // and the last did not would stay known. The readings are alternatives, so whatever any of them changed is unknown afterwards.)
      for (const d of new Set([...saved.branches.keys(), ...ctx.branches.keys()])) {
        const a = saved.branches.get(d);
        const b = ctx.branches.get(d);
        if (a?.name !== b?.name || a?.trackMain !== b?.trackMain) moved.add(d);
      }
      for (const [kind, now] of [['git', ctx.gitAliases], ['gh', ctx.ghAliases]]) {
        const was = saved[kind === 'git' ? 'gitAliases' : 'ghAliases'];
        for (const n of new Set([...Object.keys(was), ...Object.keys(now)])) if (was[n] !== now[n]) redefined.add(`${kind}:${n}`);
      }
      // (#352 R3-F1: a mark made without a change to the map -- judgeAlternatives restores the map and leaves only the mark -- is wiped by the next reading's restoreLineState, so it is taken here)
      for (const n of ctx.aliasUnsure) if (!saved.aliasUnsure.has(n)) redefined.add(n);
    }
    if (!memo || memoSize() === before) break;
    if (pass + 1 >= MAX_READING_PASSES) return deny('a loop here leaves git state for its next iteration that depends on its loop word, and the readings keep adding to it, so what its iterations do cannot be verified. Write the iterations out.');
   }
    if (level > 0 && total > 1) {
      // (config is only ever set; a branch or alias that differs from the state the script started with, in any reading, may or may not have changed)
      // (the alias part is defence in depth: the candidate-script comparison (spec.git vs ctx.gitAliases) makes a redefined alias unsure as well)
      ctx.cfgDirty = dirty;
      ctx.envCfgDirty = envDirty;
      for (const d of moved) ctx.branches.set(d, { name: null, trackMain: false });
      if (unknownAny) ctx.branchesUnknown = true;
      for (const a of redefined) ctx.aliasUnsure.add(a);
    }
    return allowed();
  } finally {
    ctx.readingMemo = outerMemo;
    [ctx.pins, ctx.pinsLevel] = outer;
  }
}

// #746 E: a file `source` runs is PLAIN when every line of it is blank, a comment, or `NAME=value` / `export NAME[=value]` with a value from a short allow-list and a NAME no shell or tool reads for what it does. Such a file
// changes no directory, defines nothing and can assign nothing the guard watches but the names it spells, so the walk goes on with what it knew. Proved on the TEXT (a control character other than a newline or tab
// refuses it, whatever it would do), line by line, and checked against the parser's reading of the same text: the names and values the parser sees are exactly the ones the line spells.
const SOURCE_PLAIN_HINT = ' (A sourced file the guard can follow holds only plain NAME=value / export NAME="value" lines.)';
const sourceDirHint = (ctx) => (ctx.dirLostBySource === true ? ' The directory is unknown because a file was sourced; a sourced file of plain NAME=value / export lines keeps it.' : '');
const ENV_VALUE = String.raw`(?:[A-Za-z0-9_@%+:,./-]*|"[^"$\x60\\]*"|'[^']*')`;
const ENV_ITEM = new RegExp(`^([A-Z][A-Z0-9_]*)(?:=(${ENV_VALUE}))?(?=[ \t]|$)`);
const ENV_OUT = /^(?:ARGV0|XDG_CONFIG_HOME|LANG|LC_\w*|TMPPREFIX|GLOBIGNORE|EXECIGNORE|OPTIND|REPLY|FUNCNEST|NULLCMD|READNULLCMD)$/;
const envNameOk = (n) => !SPECIAL_NAMES.test(n) && !ENV_OUT.test(n);
const envUnquote = (v) => (v.length >= 2 && (v[0] === '"' || v[0] === "'") ? v.slice(1, -1) : v);
// one line: 'skip' (blank or comment), { exp, items: [{ name, value | null }] }, or null (anything else)
function envLine(line) {
  if (/^[ \t]*(?:#.*)?$/.test(line)) return 'skip';
  let rest = line.replace(/^[ \t]+/, '');
  const exp = /^export[ \t]+/.exec(rest);
  if (exp) rest = rest.slice(exp[0].length);
  const items = [];
  for (;;) {
    const m = ENV_ITEM.exec(rest);
    if (!m || !envNameOk(m[1]) || (m[2] === undefined && !exp)) return null;
    items.push({ name: m[1], value: m[2] === undefined ? null : envUnquote(m[2]) });
    rest = rest.slice(m[0].length).replace(/^[ \t]+/, '');
    if (rest === '' || rest[0] === '#') return { exp: Boolean(exp), items };
  }
}
export function plainEnvFile(text, { env } = {}) {
  if (typeof text !== 'string' || text.length > 1048576 || /[\x00-\x08\x0b-\x1f\x7f]/.test(text)) return null;
  const lines = text.split('\n').map(envLine);
  if (lines.some((l) => l === null)) return null;
  const real = lines.filter((l) => l !== 'skip');
  const cmds = simpleCommands(text, { env });
  if (cmds.truncated || cmds.undecidable || cmds.dynamic || cmds.dynamicOther || cmds.ctlBroken || (cmds.heredocSpans?.length ?? 0) > 0 || cmds.length !== real.length) return null;
  const names = new Set();
  for (const [k, c] of cmds.entries()) {
    const l = real[k];
    if ((c.depth ?? 0) > 0 || (c.up?.length ?? 0) > 0 || (c.loops?.length ?? 0) > 0 || Object.values(c.ctl ?? {}).some(Boolean) || (c.redirects?.length ?? 0) > 0 || (c.subWords?.size ?? 0) > 0 || (c.sep !== ';' && c.sep !== '\n') || c.pipe === true || c.bg === true) return null;
    const want = l.items.map((x) => (x.value === null ? x.name : `${x.name}=${x.value}`));
    if (l.exp) {
      if (Object.keys(c.env ?? {}).length > 0 || c.argv[0] !== 'export' || c.argv.length - 1 !== want.length || !want.every((w, j) => c.argv[j + 1] === w)) return null;
    } else if (c.argv.length > 0 || Object.keys(c.env ?? {}).join() !== l.items.map((x) => x.name).join() || !l.items.every((x) => c.env[x.name] === x.value)) return null;
    for (const x of l.items) names.add(x.name);
  }
  return names;
}
const SOURCE_CALLER_WORDS = new Set(['declare', 'typeset', 'local', 'readonly', 'export', 'integer', 'float', 'nameref', 'builtin', 'command', 'eval', 'exec', 'source', '.', 'coproc']);
const SOURCE_OPERAND = /^(?:source|\.)[ \t]+([A-Za-z0-9_@%+=:,.\/-]+)[ \t]*$/;
// The names a `source` of a PROVEN plain file assigns (a Set), or null: nothing proven, the walk forgets everything as before. Every condition is a way the retention could be wrong, see #746 (Rev 2 - 4).
function plainSourceNames(c, cmds, i, sf, dir, ctx, str) {
  const w = sf?.walked;
  if (!w || sf.candidate || sf.ambiguous || sf.joined || sf.pathSearch || cmds.truncated || cmds.ctlBroken || !subshellsTrusted(cmds)) return null;
  if ((c.argv[0] !== 'source' && c.argv[0] !== '.') || c.argv.length !== 2 || Object.keys(c.env ?? {}).length > 0 || (c.redirects ?? []).length > 0 || c.spawn === true || c.viaRunner || c.negated === true) return null;
  if ((c.depth ?? 0) > 0 || (c.up?.length ?? 0) > 0 || c.sep === '&&' || c.sep === '||' || c.pipe === true || c.bg === true || c.maybeBg === true || mayNotRun(cmds, flowStart(cmds), i)) return null;
  // the operand: one unquoted literal word with a slash, no tilde, no `..` (the filesystem may follow a link first), no `.` but a leading one
  const word = SOURCE_OPERAND.exec(c.raw ?? '')?.[1];
  if (word === undefined || word !== c.argv[1] || !word.includes('/') || word.split('/').slice(1).some((p) => p === '..' || p === '.') || word.startsWith('../') || (dir === null && !path.isAbsolute(word))) return null;
  const abs = path.resolve(dir ?? ctx.cwd, word);
  if (abs !== w.abs || unmodelledBefore(ctx.writeFrames)) return null;
  const opts = { exists: ctx.pathExists, readText: ctx.readText, ignoreUnmodelled: false };
  if (writtenTo(ctx.writeFrames, abs, opts) !== null || ctx.pathExists(abs + '.zwc') || writtenTo(ctx.writeFrames, abs + '.zwc', opts) !== null) return null;
  // what came before it in this frame: nothing that gives a name an attribute, reads the shell differently, defines a function or runs text of its own
  // (a directory the line itself chose with a `cd`: a bare `. ./env.sh; git push` keeps the refusal of today, test/guard-followups-492.test.mjs)
  if (!cmds.slice(0, i).some((x) => x.argv.length > 0 && baseName(x.argv[0]) === 'cd')) return null;
  if (definesFunction(str, cmds) || cmds.slice(0, i).some((x) => isStateHazard(x) || (x.argv.length > 0 && SOURCE_CALLER_WORDS.has(baseName(x.argv[0]))))) return null;
  return plainEnvFile(w.text, { env: ctx.env });
}
// A fresh shell started as exactly `zsh FILE` / `bash FILE` whose startup files are all missing: the frame its script is walked in is clean.
function cleanChildStart(c, sf, startupList, dir, ctx) {
  if (sf.kind !== 'shell' || sf.sourced || sf.candidate || sf.ambiguous || sf.joined || sf.pathSearch || c.argv.length !== 2 || (c.argv[0] !== 'zsh' && c.argv[0] !== 'bash')) return false;
  if (Object.keys(c.env ?? {}).length > 0 || (c.redirects ?? []).length > 0 || c.spawn === true || c.viaRunner || !/^(?:zsh|bash)[ \t]+[^\s;&|<>$`"'\\]+[ \t]*$/.test(c.raw ?? '')) return false;
  return startupList.every((st) => {
    if (!(st.implicit || st.home) || st.ambiguous || /[$`]/.test(st.file)) return false;
    const p = path.resolve(dir ?? ctx.cwd, st.file === '~' || st.file.startsWith('~/') ? ctx.home + st.file.slice(1) : st.file);
    return typeof ctx.readText(p) !== 'string' && !ctx.pathExists(p);
  });
}

function evalString(str, startDir, ctx, level, child = false) {
  checkDeadline(ctx.budget);
  const cleanFrame = level === 0 || ctx.cleanNext === true; // (#746 E: the top frame of the line, or of a script a fresh shell was started on)
  ctx.cleanNext = false;
  let lostBySource = false; // (#746 E': the directory was lost to a file the guard could not follow, and is not known again since)
  if (level > MAX_NESTING) return deny('pipeline job start / alias is nested too deeply to verify.');
  // (#1073: the typed line and every script, sourced file and startup file read to judge it come through here. R1-B1: only the PowerShell tool's own outermost text may hold one, a line end there; whatever it hands to a POSIX shell (level > 0) is refused)
  if (level === 0 && ctx.shell === 'powershell') str = psLineEnds(str); // (R2: PowerShell's line ends and its backslash read as PowerShell reads them, see psLineEnds)
  if (str.includes('\r') && !(level === 0 && ctx.shell === 'powershell')) return deny(CARRIAGE_RETURN); // (what is left at level 0 sits inside a quote: data, refused where it is run as a script)
  const cmds = simpleCommands(str, { ps: level === 0 && ctx.shell === 'powershell', env: ctx.env, bashState: ctx.bashState, expired: () => budgetExpired(ctx.budget) }); // a scan that outlasts the deadline gives up: truncated, so denied
  // #452: the group form `cd d || { echo "no d" >&2; exit 1; }; git push`, read by shell-parse's exitFollows, the files guard's rule (a group entered by ||, its last command a plain exit, no redirection on its closer)
  let shapeTop; // (the commands of the text's own level and their shape events, built when first asked)
  // #478 R1-B1: the index in cmds of the group's last command, its `exit` (-1: not this form). The commands after i up to it run only when the cd / checkout FAILED.
  const exitOfGroup = (i) => {
    if (!cmds.shape || cmds[i].depth > 0) return -1;
    shapeTop ??= { top: cmds.filter((c) => !(c.depth > 0)), evAt: shapeAt(cmds.shape) }; // (the commands inside a substitution are listed before the one that holds them; the events count the text's own level only)
    const k = shapeTop.top.indexOf(cmds[i]);
    const after = k >= 0 ? exitFollows(shapeTop.top, shapeTop.evAt, k) : -1;
    return after >= 1 ? cmds.indexOf(shapeTop.top[after - 1]) : -1; // (the exit is the construct's last command; a substitution of the command after it is listed after the exit)
  };
  const exitsAsGroup = (i) => exitOfGroup(i) >= 0;
  // Truncated means part of the line was never looked at, so nothing on it can be called harmless (`g''it push` after
  // 500 `true;` must not slip through on a word match).
  if (cmds.undecidable) return deny(UNDECIDABLE_HEREDOC);
  if (cmds.truncated) return deny(cmds.refused === REFUSED_WRAPPER_OUTS || cmds.refused === CARRIAGE_RETURN ? cmds.refused : cmds.refused ? `the command uses ${cmds.refused}, which the guard does not read. ${refusalAdvice(cmds.refused).replace(/^./, (c) => c.toUpperCase())}.` : 'command too complex to verify (the parser gave up). Split it into simpler commands.');
  if (cmds.dynamic && GUARDED_WORDS.test(str)) {
    return deny('the command that runs is only known at run time ($VAR / $(...) / piped into a shell) and the line mentions a guarded operation, so it cannot be verified. Rewrite: write the command out literally (`git push origin agent/x`, not `$G push` or `... | sh`); if the guarded words are only text (a commit message, a PR body), put that text in a file (`git commit -F msg.txt`, `gh pr create --body-file body.md`).');
  }
  // A variable whose value is not certain (see collectAssignments) denies the line when it reaches git / gh, a command
  // that runs code, cd / pushd / popd or a command name: the checks below read the expanded text.
  const saved = (level === 0 || child) && !pinsAt(ctx, level) ? lineState(ctx) : null; // (the state before this line's assignments: each reading starts from it)
  collectAssignments(cmds, ctx, !definesFunction(str, cmds), level, str);
  if (ctx.unsureVars.size || ctx.tainted.size) {
    const unsure = unsureVarReachingCommand(cmds, ctx);
    if (unsure !== null) {
      const read = saved && judgeReadings(str, startDir, ctx, level, onceAssignedNames(cmds, ctx, str), saved);
      if (read) return read;
      if (ctx.zshNames?.has(unsure)) return deny(zshModifiedReason(unsure));
      return deny(`$${unsure} is assigned more than once (or where it may not run) on this line, so its value at run time cannot be verified. Rewrite: assign it once, as the first command of the line (\`${unsure}=value; …\`), or write the value out where it is used.${loopAndPlain(cmds, unsure) ? LOOP_NAME_HINT : ''}`);
    }
    // (#694: an unsure name that only reaches a cd is no refusal by itself (the directory is just unknown from there on), but a loop name over plain literal words is read one word at a time like any other loop word, so the cd names a directory)
    const names = unsure === null && saved ? loopWordsAtCd(cmds, ctx, str) : null;
    if (names) { const read = judgeReadings(str, startDir, ctx, level, names, saved); if (read) return read; }
  }
  let dir = startDir;
  const cdp = cdpathMaybe(cmds, ctx);
  const trusted = subshellsTrusted(cmds); // (the marks of the parser (up, grp, ctl) say where every level starts and ends: when they are not to be trusted, no change is certain and no level is given back)
  // (#352 R10: ONE rule, an ALLOWLIST, certainChange: a command that changed git state or the directory and is not certain leaves it UNKNOWN for every later command at once (forget). One that is certain stays so for the
  // commands after it in its own level while only && (or ;, when it surely ran) joins them to it: a tracker, looked at by every command (settle). A level that ends gives back what a child process did (a directory) or
  // leaves unknown what a change in this shell's own level (a group, eval, source) did.)
  // (#505: the module's forgetBranches also sets the every-branch-unknown mark. A directory change that may not have run moves no branch: with everyBranch off only the names already recorded are forgotten, and
  // only a doubtful git change (or an unmodelled effect) marks every other directory's branch unknown too)
  const forgetNames = (everyBranch) => { if (everyBranch) forgetBranches(ctx); else for (const e of ctx.branches.values()) e.name = null; };
  const forgetState = (everyBranch = true) => { dir = null; forgetNames(everyBranch); };
  let trackers = []; // the certain changes so far: { up: the levels it is in, cond: it may not have run (it follows &&), lost: it may have moved the directory, before: the git state before it }
  const snap = () => ({ dir, trackers: [...trackers] });
  const restore = (x) => { dir = x.dir; trackers = [...x.trackers]; };
  // (an alias a change that is not certain (re)defined is unsure for every later use, as for a speculative candidate (judgeScopedIn): the use is refused, whatever the value the walk gave it)
  const aliasesUnsure = (was) => {
    if (was.log !== undefined) forgetLoggedAliases(ctx, was.log); // (R39-F2: a write put back before the level ended (an exit between) is a change too)
    for (const [kind, then, now] of [['git', was.git, ctx.gitAliases], ['gh', was.gh, ctx.ghAliases]]) for (const n of new Set([...Object.keys(then), ...Object.keys(now)])) if (then[n] !== now[n]) ctx.aliasUnsure.add(`${kind}:${n.toLowerCase()}`);
  };
  const forget = (x) => {
    if (x.lost) forgetState(x.mover); else forgetNames(x.mover); // (x.mover: a git command that may move a branch, see movesBranch: only that one can have switched a repository the walk has no entry for)
    aliasesUnsure(x.before);
  };
  // For command c: the operator before the item of a tracker's list that holds it (c itself, or the group / text / subshell that holds c): && keeps the change certain, ; and everything else ends a conditional one,
  // || any (`cd d || exit 1`: nothing after it runs when the change failed).
  const settle = (c, i) => {
    // (#530 / #545: after a plain `|| exit` a redirected move (x.redir) is proven to have happened: it goes on as a certain one. The tracker is replaced by a copy, never changed in place: snap() and the loop frames share them)
    const proven = new Map();
    // (D: a change made directly in a loop body (x.loopOnly: no other body mark, not after &&) proven by a plain `|| exit` is reached by every later command of that body: kept (soft) through ; and || until the body is
    // left, where the blk rule forgets it (an early break / continue skips the cd and everything after it). The `|| { …; exit 1; }` group form: only the inert one, see leaveGroupEnd, #699; any other is not read in a text with a loop (no shape events there): still refused)
    // (#754: a branch switch not proven to have succeeded (x.unproven) is proven by the same plain `|| exit`: the copy goes on as before)
    const exits = (x) => {
      let y = null;
      if (x.redir) y = { ...x, cond: x.and, redir: false }; else if (x.loopOnly) y = { ...x, soft: true };
      // (R1-B3: and when the switch came only from an `&&` before it (x.andOnly: not a chain, redirect or pipe), `A && switch || exit` proves A and the switch both ran: cond goes too)
      if (x.unproven) y = { ...(y ?? x), unproven: false, ...(x.andOnly ? { cond: false } : {}) };
      if (y) proven.set(x, y);
      return true;
    };
    trackers = trackers.filter((x) => {
      if (!x.up.every((e, k) => c.up[k] === e)) return false; // (its level has ended: the rule of that level took over)
      // (#699: the commands of the inert failure group of a loop body's cd, see leaveGroupEnd: they run only where the cd failed and change nothing the tracker holds, so it goes on through them; the group's last command leaves, and proves the cd for what follows, as the plain `|| exit` / `|| continue` does (soft: only for the rest of the body))
      if (x.leaveTo >= 0 && i > x.at && i <= x.leaveTo) return i < x.leaveTo ? true : exits(x);
      if (x.soft) return true;
      const deeper = c.up.length > x.up.length;
      const own = deeper ? c.up[x.up.length] : c;
      // (#352 R11-F2: a later stage of a pipeline takes the operator before the pipeline's FIRST stage (lead): that stage may not have come out before this one)
      const op = own.sep === '|' ? ((deeper ? own.lead : own.pipeLead) ?? ';') : own.sep; // (a level's entry holds it as `lead`, a command as `pipeLead`: see emit)
      if (op === '&&') return true;
      // (#427: only a plain `exit` leaves (not `return`, not one with a redirection or extra words), and no redirection on the closer of its group right after it)
      // (#694: the one rule, plainLeave: in a loop body a plain `continue` / `break` of that loop leaves it too, for a change made directly in that body: proven for the REST OF THAT BODY only, kept soft and forgotten where the body ends, as D)
      if (op === '||' && plainLeave(c, x.loopOnly ? x.loops : undefined, x.loopUp) && !c.pipe && !c.bg && !c.maybeBg && !(cmds[i + 1] !== undefined && cmds[i + 1].argv.length === 0 && (cmds[i + 1].redirects ?? []).length > 0)) {
        if (!deeper) return exits(x);
        // (#427 merge of main: `cd X || { exit 1; }`: the exit is the first command the `||` reaches (its own sep is ||) through `{ }` / if / while openings of this shell (no subshell level
        // between), so it runs when the change failed. Not in a function or trap body the change is not in (`cd X || function g { exit 1; }` only defines g), and no redirection on a closer
        // of the levels between (`{ exit 1; } < f`: listed as commands of no words right after it, see above). No move is proven by an exit in a `coproc { }` level BELOW the move's own level: it runs in a background subshell (`co`, like `sub`);
        // an exit in the same group as the cd (`coproc { cd X || exit 1; P; }`) is that child's own and proves it for the commands of that child)
        const between = c.up.slice(x.up.length);
        let k = i + 1;
        while (cmds[k] !== undefined && cmds[k].argv.length === 0 && (cmds[k].up?.length ?? 0) > x.up.length) { if ((cmds[k].redirects ?? []).length > 0) break; k++; }
        const closerRedir = cmds[k] !== undefined && cmds[k].argv.length === 0 && (cmds[k].redirects ?? []).length > 0;
        if (c.sep === '||' && between.every((e) => e.kind !== 'sub' && e.co !== true && e.sep === '||') && !(c.ctl?.fn === true && !x.fn) && !(c.ctl?.trap === true && !x.trap) && !closerRedir) return exits(x);
      }
      if (op === '||' || x.cond) forget(x);
      // (#754: `git checkout b; P`: the switch may have failed (no such branch, local changes), and then P runs on the old branch, which can be main. Only && (above) and a plain `|| exit` prove it ran: any other operator
      // leaves EVERY branch unknown (R1-B1, the doubtful-git-change rule of #505: a subfolder of the same worktree has no entry of its own and would read the branch the switch may not have left))
      else if (x.unproven) forgetNames(true);
      return false;
    });
    if (proven.size) trackers = trackers.map((x) => proven.get(x) ?? x);
  };
  // (#529: the spans a `&>` / `&>>` may have made a background job (dash reads `A && B &>f` as `A && B &` then `>f`: shell-parse's maybeBg / maybeBgEnds). Each open span is { end: the index of the command that carries the `&>`, changed: a command
  // of it may have changed what the walk holds (the directory, a branch, an alias, a variable) }. Inside it the walk goes on as before (`cd d && P &>/dev/null`: P sees the cd in every shell). At the first command past its end, what the span
  // changed is "ran here" in one shell and "ran in a child" in the other: UNKNOWN (settleSpan), never reverted, never certain. Kept apart from the trackers: an unconditional tracker is dropped at the next `;` without forgetting
  // anything, and the list is no part of snap / restore, so a level that closes does not drop it.)
  const spans = [];
  const settleSpan = (sp) => {
    if (sp.changed) {
      if (sp.moved) dir = null; // (R1-B4: only a span that moved the directory loses it: one that switched a branch or assigned a name keeps it)
      forgetNames(sp.every); // (the branches: every one when a git command may have moved it, else the names recorded)
      aliasesUnsure(sp.al);
    }
    for (const k of sp.names) { delete ctx.vars[k]; ctx.unsureVars.add(k); }
  };
  // (the spans that end before command i are settled; the spans command c is in are opened. A walk that ends settles the rest: its caller shares the state)
  const settleSpans = (i) => {
    let names = false;
    for (let k = 0; k < spans.length;) {
      if (spans[k].end >= i) { k++; continue; }
      const sp = spans.splice(k, 1)[0];
      if (sp.changed || sp.names.size > 0) { settleSpan(sp); names ||= sp.names.size > 0; }
    }
    return names;
  };
  const openSpans = (c, i) => {
    if (c.maybeBgEnds === undefined) return;
    for (const end of c.maybeBgEnds) if (end >= i && !spans.some((sp) => sp.end === end)) spans.push({ end, dir, changed: false, moved: false, every: false, names: new Set(), al: { git: { ...ctx.gitAliases }, gh: { ...ctx.ghAliases }, log: aliasLogLen(ctx) } });
  };
  const noteSpans = (c, i, { changed, moved = false, every = false, names = [] }) => {
    if (!changed && names.length === 0) return;
    for (const sp of spans) if (sp.end >= i && c.maybeBgEnds?.includes(sp.end)) { if (changed) { sp.changed = true; sp.moved ||= moved; sp.every ||= every; } for (const k of names) sp.names.add(k); }
  };
  // sticky: a later `cd /abs` does not make it known again (`alias cd=true; cd /safe`, a DEBUG trap that cds back)
  const hazard = definesFunction(str, cmds) || cmds.some(isStateHazard);
  // (#609 R1: one mark for the whole evaluation: a walked text defines / aliases / disables `exit` or exports a function (a child shell inherits it), so a written `exit` may not end the shell and no forget is deferred)
  if (hazard || cmds.some((c) => c.argv.length > 1 && baseName(c.argv[0]) === 'export' && c.argv.slice(1).some((a) => /^-[a-zA-Z]*f/.test(a)))) ctx.budget.exitMayBeRedefined = true; // (on the shared budget: a startup file is judged on a copy of ctx, and its mark must reach the script)
  // the files this command list writes, for every script judged while it runs (see line-writes.mjs); `dirAt`: where each command runs
  const dirAt = new Map();
  const startAt = new Map(); // (#902: where each command starts, before its own wrapper -C: a wrapper's log lands there)
  const altDirs = new Map(); // (#529: command index -> the directories its `&>` / `&>>` target and the redirects after it may ALSO be opened from: dash opens them in the directory before the span, see openSpans)
  const cdDirs = cdTargets(cmds, startDir, ctx);
  const frame = newWriteFrame(cmds, {
    text: str,
    expand: rememberExpansions(() => ctx.vars, (w) => {
      let e = expandVars(w, ctx).replace(/^\$\{?HOME\}?(?=\/|$)/, ctx.home);
      if (e === '~' || e.startsWith('~/')) e = ctx.home + e.slice(1);
      return /[$`*?[{]/.test(e) || e.startsWith('~') ? null : e; // ({a,b}: zsh writes both for a redirect, and the parser leaves the word of one unexpanded)
    }),
    // (a command that has not run yet could be in any directory the line cds to: every one of them, and the bare word)
    locate: (e, idx) => {
      if (path.isAbsolute(e)) return [path.resolve(e)];
      if (!dirAt.has(idx)) return [...cdDirs.map((d) => path.resolve(d, e)), e];
      const d = dirAt.get(idx);
      const alt = (altDirs.get(idx) ?? []).map((a) => (a ? path.resolve(a, e) : e));
      return [...(d ? [path.resolve(d, e)] : [e]), ...alt];
    },
    isAbs: path.isAbsolute, p: path, ci: process.platform === 'win32' || process.platform === 'darwin',
    real: (q) => realLocation(ctx.realpath, q),
    readText: (q) => ctx.readText(q), // (an awk program file is read to see what it writes)
    stamp: (idx) => (dirAt.has(idx) ? `S${dirAt.get(idx)}${(altDirs.get(idx) ?? []).map((a) => `|${a}`).join('')}` : ''), // (locate() answers differently once the command's directory is known)
    tick: () => checkDeadline(ctx.budget),
    locateStart: (idx) => (dirAt.has(idx) ? [startAt.get(idx) ?? null] : [...cdDirs, null]), // (#902: a wrapper's own output file is placed from the directory its command starts in)
  });
  ctx.writeFrames.push(frame);
  const levels = trusted ? [] : null; // (the levels open at the command being walked, outermost first, see emit: up in shell-parse.mjs: { e: the level, dir: where this shell was when it opened, lost / state: a change in it that is certain })
  let chdirBase;
  // #478 R1-B1 (main), carried into the state-mark design: the commands of a failure group `cd X || { …; exit 1; }` (exitOfGroup: also a git checkout / switch) run only when the cd FAILED, in the old
  // directory on the old branch, so they are walked with the state unknown. `to`: the index of the group's exit; `snap`: the state the cd / checkout left, put back for the commands after the group unless `doubt`:
  // the change was not certain (certainChange: it may not have run, or only for a chain), then the state stays unknown (R2-F1). A branch entry first made in the group is unknown after it (R2-B1).
  let failGroup = null;
  // #609: a non-inert group in a CHILD-run text (`bash s.sh`: a child shell does not inherit the caller's functions, so the written `exit` ends the child) whose exit is a verified literal exit of the shell that runs the text: the forget is deferred to the END of the text (the commands after the group run only when the group did not)
  let pendingForget = false;
  // #352 R6: the loops being walked, outermost first, each a frame: its range, the state at its entry, its carry (what its body may leave for the next iteration), the places its body can start in and
  // the carry each was judged with, and the walk state to start a pass from. A frame is finished when no start is left that was not judged with the carry as it is now.
  const restoreAfterGroup = () => {
    dir = failGroup.snap.dir;
    // (#478 R2-F1: when the cd / checkout was itself uncertain, the snapshot is an optimistic state: forgotten, not put back; R2-B1: an entry first made in the group is not in the snapshot: unknown)
    if (failGroup.doubt) forgetState();
    else {
      const was = new Map(failGroup.snap.names);
      for (const [k, e] of ctx.branches) e.name = was.has(k) ? was.get(k) : null;
      ctx.branchesUnknown = failGroup.snap.unknown;
    }
    failGroup = null;
  };
  const loopsAt = loopRangesOf(cmds);
  // (the levels above depth k are given back, innermost first, as the command that ends them (or the end of the text, #352 R38) finds them)
  const closeLevels = (k) => {
    while (levels.length > k) {
      const l = levels.pop();
      const outer = levels[levels.length - 1];
      if (l.e.kind === 'sub' || l.e.co === true || l.e.proc) {
        // (a directory a text left unknown stays unknown: it did something the walk cannot follow, `bash -c 'cd() { :; }'. A subshell's own snapshot is the directory the line goes on in, whatever a text inside it did: R10-F5)
        // (`coproc { … }` is a subshell too: it runs in a background child, so the parent goes on where it was, and a branch it switched may not have been yet: unknown)
        if (l.e.kind === 'sub' || l.e.co === true || (dir !== null && !hazard)) dir = l.dir;
        if (l.state) { forgetNames(l.mover); aliasesUnsure(l.al); } // (#352 R11-B1: an alias it (re)defined is unsure too: the level may not have run, as for a change that is not certain)
      }
      else if (l.e.kind === 'blk') { for (const x of trackers) if (x.scoped && x.up.includes(l.e)) forget(x); } // (a change in a branch / loop / function body: unknown once the body is left)
      else if (l.e.kind === 'brace' && (l.e.sep === ';' || l.e.sep === '&') && !l.doubt) {
        // (#352 R10: a { } group the line surely enters (first, or after ; or &: one after && or || is a `blk`) is this shell going on. A change certain at its top stays certain after the closer, settled by
        // the operator that follows it (`{ git switch x; } && push`; `{ [ -f x ] && git switch x; } && push`: the group's status is its last list's, so push runs only when the switch did). One in a negated,
        // piped or backgrounded group was never certain: the parser marks its commands so.)
        const at = levels.length;
        trackers = trackers.map((x) => (x.up[at] === l.e ? { ...x, up: x.up.slice(0, at) } : x));
        if (outer) { outer.lost ||= l.lost; outer.state ||= l.state; outer.mover ||= l.mover; }
      } else {
        if (l.lost) forgetState(l.mover); else if (l.state) forgetNames(l.mover);
        if (l.state) aliasesUnsure(l.al);
        if (outer) { outer.lost ||= l.lost; outer.state ||= l.state; outer.mover ||= l.mover; }
      }
    }
  };
  const frames = [];
  const memo = ctx.readingMemo && ctx.readingMemo.str === str && ctx.readingMemo.level === level ? ctx.readingMemo : null; // (the readings of a loop word share the carry of each loop: judgeReadings)
  try {
  for (let i = 0; ; i++) {
    checkDeadline(ctx.budget); // a lookup (branch, labels) can take seconds; the evaluation as a whole may not
    for (;;) {
      // (the state after the command before this one is one the next iteration can start in, for every loop open: a `continue`, a `break`, a command that may not run)
      for (const fr of frames) loopLeft(ctx, fr.entry, fr.carry);
      const fr = frames[frames.length - 1];
      if (!fr || i < fr.end) break;
      // Where the body can end, replayed on its own cd / pushd / popd (the walk loses the directory at the command after a cd that is not chained with &&, which would make every body end in an unknown
      // one): the places its next iteration may start in. A move to a place not yet judged from is judged from there; a body that keeps moving (`cd ..`, a relative path that is not a fixed point) is
      // judged from at most 4 places and then from an unknown one. Marks not trusted, or a function / state hazard (no directory is known in any pass): no directory is followed.
      const ends = hazard ? [] : trusted ? loopEndDirs(cmds, fr, fr.passDir, ctx, cdp) : dir !== fr.passDir ? [null] : [];
      for (const d of ends) {
        if (fr.dirs.includes(d)) continue;
        if (fr.dirs.length < MAX_LOOP_STARTS) fr.dirs.push(d);
        else if (!fr.dirs.includes(null)) fr.dirs.push(null);
      }
      // a start is judged again whenever the carry grew since it was last judged from (it left git state: from where it started first, so that the refusal names the state)
      const nextDir = fr.dirs.find((d) => fr.judged.get(d) !== carrySize(fr.carry));
      if (nextDir === undefined) {
        loopMark(ctx, fr.carry); // (after the loop: the body may have run any number of times, and left what it left at any command)
        frames.pop();
        continue;
      }
      if (++fr.passes > MAX_LOOP_PASSES) return deny('a loop here keeps leaving git state for its next iteration, or moves to ever new places, so what its next iterations do cannot be verified. Simplify the loop or write its iterations out.');
      countReading(ctx.budget); // (the extra pass counts against the allowance of readings, as any other)
      fr.judged.set(nextDir, carrySize(fr.carry));
      fr.passDir = nextDir;
      loopReseed(ctx, fr.entry, fr.carry);
      restore(nextDir === fr.at.dir ? fr.at : { dir: nextDir, trackers: fr.at.trackers });
      chdirBase = undefined;
      failGroup = null; // (a pass starts before any failure group of the body: one the last pass ended in, its exit the body's last command, is not carried into the next pass)
      if (levels) levels.splice(0, levels.length, ...fr.levels.map((x) => ({ ...x }))); // (the places the levels it is in will give back are those of its entry, not of the pass that started here: R10-B1)
      i = fr.start;
      break;
    }
    if (i >= cmds.length) break;
    const c = cmds[i];
    if (chdirBase !== undefined) { dir = chdirBase; chdirBase = undefined; }
    if (dir !== null) lostBySource = false;
    ctx.dirLostBySource = lostBySource && dir === null;
    const argv = c.argv;
    // (#529: the spans that ended before this command are settled, the ones it is in opened. A variable a span assigned is unsure from here on: a command that reads it is refused, as for one a sourced file may have set)
    if (spans.length > 0 && settleSpans(i)) {
      const unsure = unsureVarReachingCommand(cmds.slice(i), ctx);
      if (unsure !== null) return deny(`$${unsure} was assigned by a command that dash may run in a background child (\`&>\` is read as \`&\` then \`>\`), so its value at run time cannot be verified. Use it inside that command, or write the value out.`);
    }
    openSpans(c, i);
    // Why: a cd inside a subshell ($( ), ( ), backticks, <( ), a text a new process runs: bash -c, a shell fed on stdin) moves that process only: when it ends, the line goes on in the directory it had when it started,
    // whatever the commands are named (superpowers' task-brief finds its helper with `$(cd "$(dirname "$0")" && pwd)` and then goes on where it was). A branch switched in it is the repository's, so it stays switched,
    // or unknown when the switch may not have run. A change in this shell's own level (eval, source, a { } group the line may not enter) is unknown after it: the level itself may not have run; a { } group the
    // line surely enters hands its certain changes on.
    if (levels) {
      let k = 0;
      while (k < levels.length && k < c.up.length && levels[k].e === c.up[k]) k++;
      closeLevels(k);
    }
    if (hazard) forgetState(false); // (R1-B2: the names already recorded are forgotten; a function / trap / alias / shopt in a script marks no unrelated branch unknown)
    // (#478 R1-B1, see failGroup: here, once the levels this command ends are given back and BEFORE settle, which forgets the cd's tracker at the group's first command (its operator is ||): the snapshot is the
    // state the cd left, and after the group it is put back over whatever the group's level gave back)
    if (failGroup && failGroup.snap === null) {
      failGroup.snap = { dir, names: [...ctx.branches.entries()].map(([k, e]) => [k, e.name]), unknown: ctx.branchesUnknown === true };
      forgetState();
    } else if (failGroup && i > failGroup.to) {
      // (#554: in a nested text the group's exit ends only that text, so the group may have run when the caller goes on: unless the group is inert (the end-of-text test below) the branches stay unknown)
      const inert = level === 0 || cmds.slice(failGroup.from + 1, failGroup.to + 1).every((g) => inertInFailGroup(g, ctx));
      const groupExit = cmds[failGroup.to];
      restoreAfterGroup();
      // (#609: deferred only for a bare, unwrapped `exit` (plainExit, no child-launch flag, and the WRITTEN first word is `exit`: wrapper classification uses the basename, so an external `/usr/bin/time exit 1` reads as the shell's own `time` and cannot end the shell); everything else forgets at once, as before)
      if (!inert) {
        if (level > 0 && child === true && !ctx.budget.exitMayBeRedefined && groupExit && plainExit(groupExit) && groupExit.spawn !== true && /^\s*exit(?:[\s;}]|$)/.test(groupExit.raw ?? '')) pendingForget = true;
        else forgetBranches(ctx);
      }
    }
    settle(c, i); // (what a subshell saves is the SETTLED state: the rule is applied for the operator before it first, so a state the subshell's own commands forget cannot be given back as certain)
    if (levels) for (let k = levels.length; k < c.up.length; k++) levels.push({ e: c.up[k], dir, lost: false, state: false, mover: false, al: { git: { ...ctx.gitAliases }, gh: { ...ctx.ghAliases }, log: aliasLogLen(ctx) } });
    // (R7-F1: a loop's frame is taken once the subshells this command ends or opens are settled, above: the directory, the open subshells and the state it holds are what the loop's FIRST command starts with,
    // and what every further pass restarts from. Before it, a pass restored a subshell that had ended (`(true); for ...`) or lacked the one the loop is in (`( for ...; done ); push`).)
    for (const r of loopsAt.get(i) ?? []) {
      if (frames.some((x) => x.id === r.id)) continue;
      // (R7-B1: the starts are shared by the readings of a loop word, as the carry is: a place another reading moved to is a place this one is judged from as well)
      const starts = memo?.dirs.get(r.id) ?? [];
      if (memo && !memo.dirs.has(r.id)) memo.dirs.set(r.id, starts);
      if (!starts.includes(dir)) { if (starts.length < MAX_LOOP_STARTS || !starts.length) starts.push(dir); else if (!starts.includes(null)) starts.push(null); }
      // (#352 R36-F1: the levels a pass restarts with are those the loop is in, not those its first listed command opens inside its header (`$( )`, `{ }`): one kept would hand the directory it saved at entry back
      // when the replay leaves it, whatever the body did before. R37-F2: the loop's own level is the one the parser opened it at, see loopOwnLevel.)
      const ownLen = loopOwnLevel(cmds, r).up.length;
      const fr = { id: r.id, start: r.start, end: r.end, entry: loopEntry(ctx), carry: memo?.carries.get(r.id) ?? newLoopLeft(), at: snap(), dirs: starts, passDir: dir, judged: new Map(), passes: 1, levels: levels ? levels.slice(0, ownLen).map((x) => ({ ...x })) : [] };
      if (memo && !memo.carries.has(r.id)) memo.carries.set(r.id, fr.carry);
      if (carrySize(fr.carry)) loopMark(ctx, fr.carry); // (what the other readings of the loop word left: the body is judged from entry + that carry in this one as well)
      fr.judged.set(dir, carrySize(fr.carry));
      frames.push(fr);
    }
    // (#352 R8-B1: did this command change state? Compared after it was judged: the git state before and after (stateMark / stateChanged), so a package script or a script file whose own judgement switched the branch counts like
    // `git switch`. The words are what the state does not show: a cd that stays where it was judged from, a git command that changes the checkout in a way the walk does not model. R10: a cd of a command a wrapper started
    // (`nohup cd d`, `env cd d`, find -exec cd) is that child's, and leaves this shell where it was.)
    const childCd = c.spawn === true && argv.length > 0 && DIR_CHANGERS.includes(baseName(argv[0]));
    const before = argv.length ? stateMark(ctx) : null;
    const switchesBefore = ctx.switches ?? 0;
    const changesStateWords = argv.length > 0 && !childCd && (DIR_CHANGERS.includes(baseName(argv[0])) || (baseName(argv[0]) === 'git' && argv.some((w) => STATE_GIT.has(w)) && !argv.some((w) => w === '--show-current' || w === '--list' || w === '-l')));
    // (Phase 3b, Fable attacker pass: `env -C D gh pr merge …` / `sudo -D D …` run the command in D, which the merge check never saw from a
    // cwd outside the repository: it is judged there, or in an unknown directory (null: a chat repo whose repository is unknown) when D cannot be read)
    if (c.chdir !== undefined) { chdirBase = dir; dir = c.chdir === null || dir === null ? null : joinDir(dir, c.chdir, ctx); }
    const dirBefore = dir; // (#529: a span command that moves the walk's own directory changed something, see spans)
    const varsBefore = c.maybeBg === true && argv.length > 0 ? { vars: { ...ctx.vars }, unsure: new Set(ctx.unsureVars) } : null;
    frame.i = i;
    dirAt.set(i, dir);
    startAt.set(i, c.chdir !== undefined ? chdirBase : dir);
    if (c.maybeBgEnds !== undefined && (c.redirects ?? []).some((r) => r.op === '&>' || r.op === '&>>')) { const alts = spans.filter((sp) => sp.end === i && sp.dir !== dir).map((sp) => sp.dir); if (alts.length) altDirs.set(i, alts); } // (#529: the span moved the directory: dash opens the target from where it was before)
    // (#352 R35-F2: the closer of a { } group is listed as a command of no words in it, after its last one: a redirection on it that can fail (`{ cd d; } < /missing`) fails the group before it runs, so what
    // the group changed is not handed on as certain when it ends (see the brace rule above))
    if (isCloser(c) && levels?.length && c.up.length && !redirectsFirm(c.redirects)) levels[levels.length - 1].doubt = true;
    if (writesUnderGit(frame, i)) forgetBranches(ctx); // (#506: a write below a .git directory may move HEAD: the branch of every repository is unknown from here on)
    if (!argv.length) { recordAssigned(c, ctx, level); if (c.maybeBg === true) noteSpans(c, i, { names: Object.keys(c.env ?? {}) }); continue; } // a bare `NAME=value`
    const name = baseName(argv[0]);
    let verdict = null;
    const judged0 = ctx.judgedTexts ?? 0;
    let sourceRec = null; // (#746 E: the record of the file a `source` names, which carries the text that was walked)
    let sourceGone = false; // (#555: the file a `source` names is plainly spelled and does not exist, not even as a dangling link: nothing runs; #630)
    // (#903 A: a setting that gives a package runner its shell text or its shell; before the command-name switch, so a runner that was unwrapped to `git` / `gh` / `cd` is read too. The command's own env is a source as well: its prefix and an `env` / `sudo` wrapper's)
    if (isRunnerCommand(c, argv.map((w) => expandVars(w, ctx)))) {
      const set = runnerShellSetting([...Object.keys(ctx.vars), ...ctx.unsureVars, ...ctx.tainted, ...Object.keys(c.env ?? {})]);
      if (set) verdict = deny(runnerSettingReason(set));
    }
    if (!verdict) { // (#904: before the command-name switch below, which takes these names without reading a file)
      const startDir = c.chdir !== undefined ? chdirBase : dir;
      for (const e of c.pathRuns ?? []) {
        checkDeadline(ctx.budget);
        const d = e.chdir === undefined ? startDir : e.chdir === null || startDir === null ? null : joinDir(startDir, e.chdir, ctx);
        verdict = pathRunRefusal(e.rec, d, ctx);
        if (verdict) break;
      }
      if (!verdict && PATH_RUN_SWITCH.has(name)) { const pr = pathRunRecord(argv); if (pr) { checkDeadline(ctx.budget); verdict = pathRunRefusal(pr, dir, ctx); } }
      if (!verdict) verdict = barePathLookup(c, cmds, (e) => (e.chdir === undefined ? startDir : e.chdir === null || startDir === null ? null : joinDir(startDir, e.chdir, ctx)), dir, ctx, level); // (#942)
    }
    if (verdict) { /* refused: returned below */ }
    else if (VAR_BUILTINS.includes(name)) {
      const d = declAttrs(argv);
      for (const [k, v] of d.assigns) {
        // (a value that still holds a `$` is not worked out: the case change would apply to what it expands to)
        if (d.transform && DYNAMIC.test(v)) { delete ctx.vars[k]; ctx.unsureVars.add(k); } else setVar(ctx, k, applyTransform(v, d.transform), level);
      }
    } else if (name === 'for' && pinsAt(ctx, level)?.get(argv[1])?.expand) verdict = loopWordAt(argv[1], ctx);
    else if (name === 'for' && computedLoopWord(c) !== null) setVar(ctx, argv[1], computedLoopWord(c), level);
    else if (childCd) { /* the child's own directory */ }
    else if (name === 'cd' || name === 'chdir' || name === 'pushd' || name === 'popd') { if (c.extCd === true) ctx.extCdUnknown = true; dir = name === 'chdir' ? null : nextDir(dir, name, argv, ctx, cdp, c.env ?? {}); } // (#425 R1-F2: chdir is zsh only, in bash the line goes on in the old directory: the directory after it is unknown, as after popd)
    else if (name === 'git' || name === 'gh') {
      // (Fable attacker pass: a remote or gh's default repository changed on the line: see directMergeVerdict)
      if (name === 'git' && argv.includes('remote') && argv.some((w) => ['add', 'set-url', 'rename', 'remove', 'rm'].includes(w))) ctx.ghRepoDirty = true;
      if (name === 'gh' && argv[1] === 'repo' && argv[2] === 'set-default') ctx.ghRepoDirty = true;
      const unsure = unsureVarUsed([...argv.slice(1), ...Object.values(c.env)], ctx);
      if (unsure !== null && ctx.zshNames?.has(unsure)) verdict = deny(zshModifiedReason(unsure));
      else if (unsure !== null) verdict = deny(`$${unsure} was assigned more than once on this line, so its value (and what this ${name} command does with it) cannot be verified. Assign it once, or write the value out.`);
      else if (name === 'git') { ctx.gitAt = { cmds, i, level }; verdict = checkGit(argv, c.env, dir, ctx, c.raw ?? ''); }
      else {
        // (the parser's words of THIS command and which of them hold no expansion: apiReviewMarkerVerdict's GraphQL quoting test)
        ctx.ghWords = { argv, lit: c.litWords ?? null };
        try { verdict = checkGh(argv, c.env, dir, ctx, c.raw ?? ''); } finally { ctx.ghWords = null; }
      }
    }
    else {
      for (const inner of jobStartCommands(argv, ctx) ?? []) {
        // Why (#58 round 3): the job runs in THIS command's environment, so its prefix (`GH_REPO=o/chat … job start m -- gh pr merge 8`) names the
        // merge's repository exactly as it would for the merge typed directly.
        const v = withPrefixEnv(c, ctx, () => evalString(inner, dir, ctx, level + 1));
        if (v.decision === 'deny') { verdict = v; break; }
      }
      if (!verdict) verdict = withPrefixEnv(c, ctx, () => repoMergeCommandVerdict(argv, dir, ctx, c.env)); // (#58; with its prefix: `npm_config_prefix=/chat npm run merge …`)
      // (npm exec NAME / npx NAME: the parser unwraps them to `NAME …`, marked viaRunner. NAME is a bin, never a script, but it is judged as the merge script when it carries that name: `npx npm run NAME`)
      if (!verdict && c.viaRunner) verdict = withPrefixEnv(c, ctx, () => repoMergeCommandVerdict(['npx', 'npm', 'run', argv[0]], dir, ctx, c.env));
      if (!verdict && c.viaRunner) {
        verdict = runnerBinVerdict(argv, dir, ctx, level);
        // (R1-B6: `npx --prefix sub tool`: the bin may come from the prefix's node_modules/.bin; it still runs in the working directory)
        for (const pfx of c.runnerDirs ?? []) {
          if (verdict) break;
          const w = expandVars(pfx, ctx);
          if (w === '' || /[$`*?[{]/.test(w)) { // (a directory only known at run time: the bin may be in any place, as for `bash $D/tool`)
            if (lineMentionsGuarded(ctx)) verdict = deny('package script: the script (or directory) `' + argv.slice(0, 4).join(' ') + '` runs is only known at run time and the line mentions a guarded operation, so what it runs cannot be verified. Name the script.');
            continue;
          }
          if (dir === null) continue;
          verdict = runnerBinVerdict(argv, dir, ctx, level, false, path.resolve(dir, w === '~' || w.startsWith('~/') ? path.join(ctx.home ?? '', w.slice(1)) : w));
        }
      }
      // (a bare command name in a package script: node_modules/.bin/NAME of the package's directory or above it comes first on the PATH; none there = an ordinary command)
      if (!verdict && !c.viaRunner && (typeof ctx.scriptBinDir === 'string' || (c.binPath && dir !== null))) verdict = runnerBinVerdict(argv, typeof ctx.scriptBinDir === 'string' ? (dir ?? ctx.scriptBinDir) : dir, ctx, level, true, typeof ctx.scriptBinDir === 'string' ? ctx.scriptBinDir : dir); // (R1-B6: looked up from the package's bin directory, run where the script is)
      if (!verdict) verdict = withPrefixEnv(c, ctx, () => packageScriptVerdict(argv, dir, ctx, level)); // (#81 t9: `npm run NAME` runs the text package.json holds for NAME)
      if (!verdict) {
        // a string or program text the parser cannot unwrap (node -e, osascript, make CMD=...) that carries a guarded command
        const why = catchAllReason(argv);
        if (why) verdict = deny(`${name} was given a string that contains a guarded command (${why}). Run the operation directly so it can be checked.`);
      }
      if (!verdict && splicesOptions(argv)) verdict = checkSplices(c, dir, ctx, level);
      const sf = verdict ? null : scriptFileOf(argv, c.raw, str);
      if (sf && (name === 'source' || name === '.')) {
        sf.sourced = true;
        sourceRec = sf;
        const word = sf.candidate || sf.ambiguous || sf.joined ? '' : expandVars(sf.file, ctx);
        sourceGone = /^[\w./~@+-]+$/.test(word) && (!word.includes('~') || /^~(?:\/|$)/.test(word)) && !word.startsWith('/dev/') && (dir !== null || path.isAbsolute(word) || /^~(?:\/|$)/.test(word)) && (() => { const abs = path.resolve(dir ?? ctx.cwd, /^~(?:\/|$)/.test(word) ? ctx.home + word.slice(1) : word); return !ctx.pathExists(abs) && !ctx.lexists(abs); })();
      }
      const withPath = (rec) => { if (sourcePathSearch(rec, c.argv, cmds)) { rec.ambiguous = true; rec.words ??= [rec.file]; rec.pathSearch = true; } if (rec.words?.some(isEqualsWord) || rec.pathSearch) rec.pathValues = pathValuesOf(c, cmds, { env: ctx.env, inherited: (n) => knownValues(ctx, n) }); return rec; }; // (zsh `=tool`: the PATH directories to look in)
      if (sf) withPath(sf);
      // #746 item 5: bash, sh and dash split an unquoted variable on blanks (the guard otherwise reads the line as zsh, which does not): only for a script FILE they run, never a source, a candidate or a `-c` text
      if (sf && sf.kind === 'shell' && !sf.sourced && !sf.candidate && !sf.ambiguous && SPLITTING_SHELLS.has(name)) sf.splits = true;
      // a shell runs its startup files (BASH_ENV, ENV, ZDOTDIR/.zshenv ...) BEFORE the script it was given, so they are judged first, in the
      // order the shell reads them, and what they change (a branch switch) is what the script and the feeds are then judged against
      const startupList = startupFilesOf(c, cmds, { env: ctx.env, inherited: (n) => knownValues(ctx, n), exec: sf?.kind === 'exec' });
      if (sf && cleanChildStart(c, sf, startupList, dir, ctx)) sf.cleanChild = true;
      // Why: BASH_ENV / ENV are sourced by the shell that then runs the script, so the variables they set are in the script's environment (judged as sourced, inside
      // withStartupScope: the prefix first, then the file, then the script); the line itself keeps none of it
      const judgeRest = () => {
      if (!verdict) verdict = judgeStartupList(startupList.map((st) => (st.implicit ? st : { ...st, sourced: true })), c, dir, ctx, level);
      if (!verdict && sf) {
        // (a program run by path is judged with the command that runs it: its shebang may name a shell, which reads startup files of its own)
        const outer = ctx.execCmd;
        ctx.execCmd = sf.kind === 'exec' ? { c, cmds } : null;
        try {
          verdict = withPrefixEnv(c, ctx, () => checkScriptFile(sf, dir, ctx, level));
        } finally {
          ctx.execCmd = outer;
        }
      }
      // script text that reaches a shell without being named (`bash < f.sh`, `cat f.sh | bash`, `eval "$(cat f.sh)"`): its files are judged like `bash f.sh`
      // Several files feeding one program (review R2-B2): the JOINED record is the program the shell really reads, so it is judged first, from the
      // state the line is in, and its changes carry on; each fragment is then judged on an isolated copy (a fragment's branch switch is commented
      // out or cut in two by its neighbours in the real text, so it must not change what the other fragments are judged against)
      if (!verdict) {
        const feeds = scriptFeedsOf(c, str, (w) => expandVars(w, ctx));
        if (name === 'eval') for (const fd of feeds) fd.inline = true; // (#352 R38-F2: eval runs the text in THIS shell: an exit there ends the line too, so what it changed is still handed on, see judgeScopedIn)
        const joined = feeds.some((fd) => fd.joined);
        const ordered = joined ? [...feeds.filter((fd) => fd.joined), ...feeds.filter((fd) => !fd.joined)] : feeds;
        for (const fd of ordered) {
          withPath(fd);
          const judge = () => withPrefixEnv(c, ctx, () => checkScriptFile(fd, dir, ctx, level));
          verdict = joined && !fd.joined ? isolatedState(ctx, judge) : judge();
          if (verdict) break;
        }
      }
      };
      // (#352 R38-F2: the startup files a shell reads run in that child too: what they changed is the child's, see forgetChildChanges)
      const childMark = startupList.length > 0 ? markChildState(ctx) : null;
      if (startupList.some((st) => !st.implicit)) withStartupScope(c, ctx, judgeRest); else judgeRest();
      if (childMark) forgetChildChanges(ctx, childMark);
    }
    if (verdict && verdict.decision === 'deny') return verdict;
    const changedState = argv.length > 0 && stateChanged(ctx, before);
    if (varsBefore) {
      const names = [];
      for (const k of new Set([...Object.keys(varsBefore.vars), ...Object.keys(ctx.vars)])) if (varsBefore.vars[k] !== ctx.vars[k]) names.push(k);
      for (const k of ctx.unsureVars) if (!varsBefore.unsure.has(k)) names.push(k);
      noteSpans(c, i, { changed: changesStateWords || changedState || dir !== dirBefore, moved: dir !== dirBefore || (DIR_CHANGERS.includes(name) && !childCd), every: changedState || (changesStateWords && name === 'git'), names });
    }
    if (argv.length > 0 && (changesStateWords || changedState)) {
      // (#662: 'pipe': a switch in the last stage of a pipeline that the `&&` after it proves, see pipeSwitchProven. It lives only for that && chain: cond and and, never promoted by an exit)
      const how = certainChange(cmds, c, trusted, changedState || (DIR_CHANGERS.includes(name) && !childCd), i, ctx) ?? (pipeSwitchProven(cmds, c, i, { trusted, level, child, str }) ? 'pipe' : null);
      const x = { up: c.up, cond: c.sep === '&&' || how === 'chain' || how === 'redir' || how === 'pipe', redir: how === 'redir', and: c.sep === '&&' || how === 'pipe', andOnly: c.sep === '&&' && how !== 'chain' && how !== 'redir' && how !== 'pipe', scoped: how === 'chain', loopOnly: how === 'chain' && c.sep === ';' && c.ctl.loop && !c.ctl.fn && !c.ctl.trap && !c.ctl.cond, loops: c.loops, loopUp: cmds.loopUps?.get(c.loops?.at(-1)), soft: false, lost: changesStateWords, mover: argv.length > 0 && baseName(argv[0]) === 'git' && movesBranch(argv, ctx), unproven: name === 'git' && changedState && (ctx.switches ?? 0) > switchesBefore ? true : null, before, fn: c.ctl?.fn === true, trap: c.ctl?.trap === true };
      // (#478 R1-B1: `cd X || { …; exit 1; }`, read by exitOfGroup; doubt: not certain, or only for a chain (in a loop / branch / function body: the walk's state after the group would be one pass's)
      // (#557: a git command opens the group only when it can move a branch: a read ending a nested text with an exit would leave every branch unknown for the caller)
      // (#530: a redirected change that is not chained (`cd d 2>/dev/null || { …; exit 1; }`) is certain once the group is left, since the exit is validated by exitOfGroup: its snapshot is sound)
      // (an exit behind a wrapper (`env exit 1`, `command exit 1`, `/usr/bin/time exit 1`) may leave no shell: it proves nothing about the redirected move)
      if (x.loopOnly && name === 'cd' && !childCd) { x.at = i; x.leaveTo = leaveGroupEnd(cmds, i, ctx); } // (#699)
      const redirOnly = how === 'redir' && c.sep !== '&&';
      if (changesStateWords && !failGroup && (x.mover || DIR_CHANGERS.includes(name)) && exitsAsGroup(i)) failGroup = { to: exitOfGroup(i), snap: null, doubt: !how || (x.cond && !redirOnly && !(x.andOnly && x.unproven)), from: i, byDir: DIR_CHANGERS.includes(name) };
      if (how) {
        trackers.push(x);
        const top = levels?.[levels.length - 1];
        if (top) { top.lost ||= x.lost; top.state = true; top.mover ||= x.mover; }
      } else forget(x);
    }
    markPackageState(ctx.budget, [argv], { dirs: dir === null ? null : [dir], expand: (w) => expandVars(w, ctx), home: ctx.home, p: path }); // (what this command may change, for the package scripts after it)
    if (SOURCING.includes(name)) {
      // what the sourced file did is not modelled: every later command sees an unknown directory, branch and variables
      // (#505: a file that was read and walked (a git change in it, or a write below .git, was recorded or marked unknown by that walk) leaves the branches as they are; only one never walked -- missing, a name known at run time -- marks every branch unknown)
      // (#746 E: a file PROVEN plain keeps the directory, the branches and every name it does not assign; the names it assigns are unsure from here on)
      const plain = cleanFrame ? plainSourceNames(c, cmds, i, sourceRec, dir, ctx, str) : null;
      if (plain) {
        for (const k of plain) { delete ctx.vars[k]; ctx.unsureVars.add(k); }
      } else {
        forgetState((ctx.judgedTexts ?? 0) <= judged0 && !sourceGone); // (#555: a missing file marks no branch; a name known at run time, or a file that exists but was not walked, still does)
        lostBySource = true;
        for (const k of Object.keys(ctx.vars)) { delete ctx.vars[k]; ctx.unsureVars.add(k); }
      }
      // the check above ran before these became unsure: run it again for what follows (`F=run.sh; source env.sh; bash "$F"`)
      const unsure = unsureVarReachingCommand(cmds.slice(i + 1), ctx);
      if (unsure !== null) return deny(`$${unsure} may be reassigned by the file ${name === '.' ? '.' : 'source'} runs, so its value at run time cannot be verified. Use it before sourcing, or write the value out.${plain ? '' : SOURCE_PLAIN_HINT}`);
    }
  }
  // #482: a group whose exit ends the text is restored here too (ctx.branches is shared with the caller of a nested text: it must not keep every branch name forgotten)
  // (#491 R2-F1: an allow-list: only a group opened by a directory change in which every command is inert (a bare data command word: echo / printf / : / true / false / exit; NEVER a git command, whatever its subcommand), so no script, feed, source, eval, shell, gh or package runner
  // that could switch the caller's branch where the walk cannot see it; R2-B1: otherwise every branch name is forgotten, including one the group itself recorded through an absolute -C directory)
  // (before the levels are closed: a level still open hands back what it did over the restored names, as for a command that ends it)
  if (failGroup?.snap) {
    if (failGroup.byDir && cmds.slice(failGroup.from + 1, failGroup.to + 1).every((g) => inertInFailGroup(g, ctx))) restoreAfterGroup();
    else forgetBranches(ctx);
  }
  if (pendingForget) forgetBranches(ctx);
  for (const sp of spans.splice(0)) if (sp.changed || sp.names.size > 0) settleSpan(sp); // (#529: the text ends inside a span: its caller shares the state)
  // (#352 R37-F1: a change that follows && may not have run, and one that only a branch (if / elif / else / case), a function or trap body, or a loop (#615: a body can leave early: break / continue / return / exit) made may not either; when the text ends nothing
  // after it in this text has settled it, while the caller (a script, a package script, an alias) trusts the state a definite text ends in: as if a command after `;` followed, it is forgotten
  // (`false && git switch b`, `if [ -f x ]; then git switch b; fi` as the last command of a script). (#615: none is kept)
  // (#352 R38: nor does a level still open at the end hand its changes on: nothing after it gives it back (a closer with no redirection emits no command; `{ git switch b; } < /missing` as the last command), so the
  // levels are closed here as the next command would, and only a change at the text's own top level is kept)
  // (#352 R38-F1: a text with a function / trap / state hazard forgets the state before each command (above), so after its last one too: it hands nothing on (an EXIT trap or a function named git
  // decides what the last `git -C /abs switch b` left))
  if (levels) closeLevels(0);
  if (hazard) forgetState(false);
  for (const x of trackers) if (x.and || x.scoped || x.redir) forget(x); // (#545: a redirected move nothing proved at the end of the text may not have happened)
  return allowed();
  } finally {
    // what the list wrote is still true for the commands after the one that ran it
    const done = ctx.writeFrames.pop();
    const caller = ctx.writeFrames[ctx.writeFrames.length - 1];
    if (caller && done) caller.recs.push(...exportRecords(done, caller.i, caller.recs));
  }
}

// (#352 R10: the ONE rule for "is what this command changed (the directory, a branch, an alias, config) certain for the commands after it?", an ALLOWLIST: it is only when the command is at the top of its level (this
// shell, or a text / subshell: what that level gives back when it ends is the level's own rule), not in a branch / loop / function body or a trap (ctl), not negated, not a stage of a pipeline, not in the
// background (the whole and-or list a `&` ends), not started by a wrapper (spawn: the child's change), and not behind `||` (nor, with nothing before it but the line, behind anything but ; and &&: `cond`). What follows it
// in its list is settled by evalString (settle): && keeps it, || forgets it, ; ends a conditional one. Marks not to be trusted: nothing is certain.
// ('chain': it is in a branch / loop / function body or a trap but otherwise as above: the command chained to it with && sees it (`if x; then cd d && git push; fi`: it runs only when the change did), nothing else does)
// (#352 R35-F2, R36, R37-F1: `moves`: the command moved the directory or changed the git state the walk holds; then a redirection on it (none is firm, redirectsFirm) means it may not have run at all: its change is unknown at once, NO exception for
// && (R36 kept it as 'chain' for the command chained to it, but nothing settled it when the text ended, so a script ending in `git switch b > /missing/f` handed b to its caller, which pushed the branch the failed switch left))
function certainChange(cmds, c, trusted, moves = true, at = undefined, ctx = undefined) {
  if (c.extCd === true && DIR_CHANGERS.includes(baseName(c.argv[0]))) return null; // (T2: a cd behind `time` / `command` may have run as an external program in this shell's name: the directory is unknown, whatever follows)
  if (!trusted || cmds.ctlBroken || cmds.truncated || c.negated === true || c.bg === true || c.pipe === true || c.spawn === true || !(c.sep === ';' || c.sep === '&&' || c.sep === '&')) return null;
  const inBody = Object.values(c.ctl).some(Boolean);
  // (#530 / #545: a failed redirection stops the command and gives status 1, so what follows it with && (or after `|| exit`, a plain exit) runs only when the move happened: 'redir', a tracker that is conditional
  // and is not settled by a `;`. Redirected in a body keeps today's reading: unknown at once)
  // (R3-B2: in a body, a cd with only stderr redirects and a plain leave right after it: see redirectedCdLeaves)
  if (moves && !redirectsFirm(c.redirects)) return inBody ? (redirectedCdLeaves(cmds, at, c, ctx) ? 'chain' : null) : 'redir';
  return inBody ? 'chain' : 'certain';
}

// #662: `echo x | git switch agent/y && P`. A branch switch changes the repository, not the shell, so that the last stage of a pipeline is a subshell does not matter: what matters is that it SUCCEEDED (the `&&` after the
// pipeline runs P only then, with or without pipefail: the status of a pipeline is its last stage's) and that nothing else of the pipeline or before it can still move HEAD. Everything not listed is today's answer: unknown.
// The pipeline is the parser's record (pipeRec, on the last stage). ALL must hold: only `|` (no `|&`: a ksh coprocess / bash both-streams), no wrapper stripped, led by `;` or the start of the text, nothing negated, in the
// background, in a subshell, a group, a level or a loop / branch / function body from the pipeline's start to the switch; the switch is exactly `git switch B`, the command word plain `git` (R1-B2: no path, no `./`) and no branch is created (R1-B1: `-c` / `-b` stay unknown, as on main; a one-operand
// `git checkout NAME` can restore a deleted tracked file and leave HEAD: #789); every other command of the pipeline (substitutions inside the stages included) is a plain reader of data (PIPE_INERT) with no redirect but fd
// dups and /dev/null and no process substitution; and, in the TOP-LEVEL text only, no earlier command of the text can have left work running (a background job, a coprocess, a launcher, a script / shell / interpreter run,
// a function call, source, eval: #762 is the same race for an unpiped switch).
const PIPE_INERT = new Set(['echo', 'printf', 'cat', 'true', 'yes', 'seq']);
const PIPE_RUNNERS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'source', '.', 'eval', 'exec', 'nohup', 'setsid', 'disown', 'timeout', 'screen', 'tmux', 'at', 'batch', 'xargs', 'parallel', 'env', 'coproc', 'node', 'python', 'python3', 'ruby', 'perl', 'php', 'deno', 'bun', 'npx', 'npm', 'pnpm', 'yarn', 'make', 'sudo', 'nice', 'ionice', 'stdbuf', 'watch', 'command', 'builtin', 'time']);
const dupOrNull = (r) => typeof r.target === 'string' && (r.target === '/dev/null' || /^&(?:\d+|-)$/.test(r.target)) && r.op !== '&>' && r.op !== '&>>';
function pipeSwitchProven(cmds, c, i, { trusted, level, child, str }) {
  const rec = c.pipeRec;
  if (!rec || !trusted || level !== 0 || child === true || cmds.truncated || cmds.ctlBroken || rec.pending || rec.wrapped || !rec.ops.every((o) => o === '|')) return false;
  if (nextSep(cmds, i) !== '&&' || c.depth > 0 || (c.pipeLead ?? ';') !== ';') return false;
  if (c.argv.length !== 3 || c.argv[0] !== 'git' || Object.keys(c.env ?? {}).length > 0 || (c.redirects ?? []).length > 0) return false;
  const [, sub, a] = c.argv;
  const name = sub === 'switch' ? a : null;
  if (name === null || !/^[A-Za-z0-9_][\w./@+-]*$/.test(name)) return false;
  const seg = cmds.slice(rec.from, i + 1);
  if (seg[seg.length - 1] !== c) return false;
  for (const x of seg) {
    if (x.bg || x.maybeBg || x.paren || x.spawn || x.wrapped || x.negated || (x.up ?? []).length > 0 || Object.values(x.ctl ?? {}).some(Boolean)) return false;
    if (x === c) continue;
    const n = x.argv.length ? baseName(x.argv[0]) : '';
    const words = [...x.argv, ...(x.redirects ?? []).map((r) => r.target ?? '')];
    if (!PIPE_INERT.has(n) || Object.keys(x.env ?? {}).length > 0 || words.some((w) => /[<>]\(/.test(String(w))) || !(x.redirects ?? []).every(dupOrNull)) return false;
    if (n === 'printf' && x.argv.slice(1).some((w) => /^-v/.test(w))) return false;
    if (n === 'cat' && x.argv.slice(1).some((w) => !w.startsWith('-'))) return false;
  }
  for (const x of cmds.slice(0, rec.from)) { // (the earlier work, any depth)
    const n = x.argv.length ? baseName(x.argv[0]) : '';
    if (x.bg || x.maybeBg || x.spawn || x.wrapped || x.fan || PIPE_RUNNERS.has(n) || cmds.fns?.has(n) || (x.argv.length && x.argv[0].includes('/')) || scriptFileOf(x.argv, x.raw, str)) return false;
    if ([...x.argv, ...(x.redirects ?? []).map((r) => r.target ?? '')].some((w) => /[<>]\(/.test(String(w)))) return false;
  }
  return true;
}

// Why (#84): text too long to parse inside the time budget is refused whatever it says. Judging it by the guarded words it
// names let a padded `bash run.sh` (run.sh holds the push) through, and the file may be one the line only names by a variable.
// No real use is lost: no Bash command in 30 days of transcripts (70,887) was over 100 kB.
function judgeLongText(text) {
  return deny(`this text is too long to verify (${text.length} characters; the limit is ${MAX_LINE_CHARS}). Split it into simpler commands, or write long text to a file with the Write tool.`);
}

// Why: "${BASH:-bash}" is rewritten to bash while no text judged so far can bind BASH (see simpleCommands); a text that binds it and is judged after a rewrite makes the verdict stale, so the whole
// line is judged again with the rewrite off. (A denial stands: the second pass only adds readings.)
export function evaluateGitCommand(command, opts = {}) {
  const state = { bound: false, rewrote: false };
  const first = evaluateGitOnce(command, opts, state);
  if (first.decision === 'deny' || !(state.bound && state.rewrote)) return first;
  return evaluateGitOnce(command, opts, { bound: true, rewrote: false, carry: state.budget }); // (the second pass spends what the first left: every cap still ends in a denial; only the startup-file memo starts empty)
}
function evaluateGitOnce(command, {
  cwd,
  home = os.homedir(),
  currentBranch = () => null,
  pushDestination = () => null,
  pushConfigPlain = () => false, // #845 R1-B6: (dir, { gitDir, leftMs }) -> is the push configuration the plain one (no remote.<r>.push / .mirror, no includeIf onbranch:, push.default unset / simple / current)? false = no (fail closed)
  remoteGuess = () => false, // #845: (dir, name, { gitDir, leftMs }) -> would git's checkout guess make a local branch NAME from a remote one? false = no (fail closed)
  issueLabels = () => { throw new Error('no issue label lookup is available'); },
  readText = defaultReadText,
  platform = process.platform, // (#1112: win32 reads a CRLF script run directly by its path as LF; tests inject it)
  readHead = defaultReadHead,
  pathExists = existsSync,
  lexists = pathExists === existsSync ? defaultLexists : () => false, // (a caller that fakes pathExists gets no real-disk lstat)
  readDir = defaultReadDir,
  realpath = realpathSync.native, // symlinks followed when a write and a script are compared (tests fake it)
  now = Date.now, // injectable wall clock (tests)
  cpu, // injectable CPU clock (tests); with only `now` injected it is the same clock
  wall0, // the `now` time the hard wall cap counts from (the hooks pass HOOK_CLOCK: process start); undefined: the start of this evaluation
  env = {}, // the hook process's environment (BASH_ENV / ENV / ZDOTDIR name startup files the shells run); {} keeps tests hermetic
  nodePrefix, // #89 t3: where this node binary's npm keeps its global configuration (<nodePrefix>/etc/npmrc); undefined: from process.execPath, null: none (tests)
  typedLine = false, // #1112: true only for the Bash tool's own command (the hook sets it); an MCP tool's command value is not the typed line
  shell, // 'powershell' for the PowerShell tool's text (its outermost text only: a carriage return is a line end there, #1073 R1-B1); anything else reads as bash
  ownerGo = null, // #58: { mode(dir), mergeTemplates(dir), repoOf(dir), approvedHead(pr, head, repo) } (git-wiring.mjs ownerGoWiring); null = no direct-merge check
} = {}, bashState) {
  const text = typeof command === 'string' ? command : String(command ?? '');
  if (text.length > MAX_LINE_CHARS) return judgeLongText(text);
  const base = cwd || process.cwd();
  const ctx = {
    cwd: base, home, shell, typedLine: typedLine === true, platform, nodePrefix, currentBranch, pushDestination, remoteGuess, pushConfigPlain, issueLabels, ownerGo, readText, pathExists, lexists, readDir, readHead, realpath, env, budget: bashState?.carry ? { ...bashState.carry, startupOk: new Set(), startupFx: undefined } : newEvalBudget(now, cpu, wall0), fullText: text, lineText: text,
    vars: Object.create(null), unsureVars: new Set(), tainted: new Set(), aliasUnsure: new Set(), gitAliases: Object.create(null), ghAliases: Object.create(null),
    branches: new Map(), branchesUnknown: false, cfgDirty: false, envCfgDirty: false, writeFrames: [], bashState,
  };
  if (bashState) bashState.budget = ctx.budget;
  // Why: a hook that throws or times out is allowed by Claude Code, so a limit hit (GuardLimit) and ANY other exception (a
  // readText that throws, a stack overflow) end here as a denial that names the cause.
  try {
    return evalString(text, path.resolve(base), ctx, 0);
  } catch (err) {
    if (err instanceof GuardLimit) return deny(err.message);
    return deny(`internal error while checking this command (${err instanceof Error ? err.message : String(err)}), so it cannot be verified.`);
  }
}
