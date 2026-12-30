// Why: the owner's rule is that agents must not edit their own rules. This is the pure decision logic of the
// global guard-files hook: it denies file tools, MCP tools and Bash commands that would change the installed
// pipeline files (skills, agents, ~/.claude/pipeline, ~/.claude/settings.json), delete or overwrite the dirs
// that hold them (~/.claude, ~/.claude/skills, ~/.claude/agents), switch hooks off (`disableAllHooks`) or set
// the admin switch (`PIPELINE_ADMIN`). Only a Claude Code process launched with PIPELINE_ADMIN=1 bypasses it.
// It also keeps agents from writing a repo's review state (.review/state.json and the proofs beside it, in any directory: see
// REVIEW_FILE_SRC), which only the pipeline commands write.
// Bash is judged on text, so the checks lean towards denying (`rm ~/.claude/pipeline`, `cp x ~/.claude/pipeline`); echo/printf are
// read-only (their redirects are still judged) and the value of a message flag (git -m, gh --body, a test runner's -t) is prose; the hook
// stops accidents and casual circumvention, not an adversary who builds the path out of pieces at run time.
//
// RESIDUALS (known, documented, not closed): names that only exist at run time defeat a text scan.
//  - `export $(echo PIPELINE_ADMIN)=1`, a name assembled by a command substitution (a plain `N=PIPELINE_ADMIN; export $N=1` IS caught).
//  - printf-assembled keys such as `printf '{"disable%sHooks":true}' All > .claude/settings.local.json` (and settings.local.json
//    is not a protected file in any case).
//  - an installer whose name is built at run time (`$(echo install).sh`, a glob such as `ins*.mjs`); quote-split spellings (`ins""tall.mjs`) ARE caught.
// Backstop for installer runs: the installer itself refuses to run inside a Claude Code process (CLAUDECODE set, or a Claude Code
// ancestor process); commands that unset or override CLAUDECODE are denied here.
import fs from 'node:fs';
import { ruleAt } from './command-fields.mjs';
import { frontmatterHooksValue } from './frontmatter.mjs';
import { SQL_UNKNOWN_VAR, SQL_CLIENT_NAMES, sqlFamilyOf } from './sql-clients.mjs';
import { pmCall, pmMoverName, runnerShellSetting, isRunnerCommand, runnerSettingReason, packageScripts, defaultLexists, localBin, nameAtRunTimeIn, markPackageState, pkgOwnWrite, pkgMarkersFor, pmStartDirs, binIsProgram, binSite, binInterpreter, MAX_BIN_INTERPRETERS, lineNames, targetReadings } from './package-scripts.mjs';
import os from 'node:os';
import { evaluateSupabaseMcp, findLiveDbCli, gitReadSub, loopHeadWords, gitRunsProgram, gitWritesOutput, serverSegment, supabaseMatch } from './live-db-guard.mjs';
import { readDbRefs } from './db-refs.mjs';
import path from 'node:path';
import { toPosix, expandHome, isInside, sameSpelling, sameFileStrict, insideStrict, drivePosix, transcriptRes, configDirOf, HOME_CONFIG_DIR_RE } from '../../lib/paths.mjs';
import { pathRunRecord, lineBindsPath, lineSetDirs, wrapperTargetsOf, REFUSED_WRAPPER_OUTS, UNDECIDABLE_HEREDOC, CARRIAGE_RETURN, crlfDirectRunText, REDEF_CMDS, exitFollows, shapeAt, simpleCommands, psLineEnds, commandName, scriptFileOf, scriptFeedsOf, startupFilesOf, startupVarsOf, pathValuesOf, isEqualsWord, shebangShell, declAttrs, applyTransform, sqlShellEscapes, sourcePathSearch, splicesOptions, spliceText, implicitBindsOf, MATCH_NAMES, ZSH_NAME_BINDERS, indirectExpansionOnLine, arithAssignedNames, refusalAdvice, withoutLiteralText, envUnset, WRAPPER_NAMES, SHELLS, NAME_DISPATCHED, unwrapWords } from './shell-parse.mjs';
import { flattenProgram, newWriteFrame, exportRecords, writtenTo, writtenCandidates, joinedReadings, writtenNamesIn, writeSignature, unmodelledBefore, sedArgsUnsafe, sedPrograms, sedScan, sedWriteTargets, sedInPlaceArg, awkArgsPure, sortArgsPure, xxdOperands, plainWord, flowStart, inFlow, mayNotRun, lineEnvOf, envSetting } from './line-writes.mjs';
import { ZSH_MODIFIED, zshModifiedNames, scriptCandidates, execLineOf, defaultReadDir, defaultReadHead, isShellHead, newEvalBudget, checkDeadline, budgetExpired, wallLeftMs, countScript, countReading, substitute, rememberExpansions, GuardLimit, execLinesOf, paramReadings, readingsOf, UNKNOWN_WORD, assigningDefaults, spliceLines } from './script-candidates.mjs';
import { SETS_BY_NAME, loopEpochName, loopAndPlain, LOOP_NAME_HINT } from './git-policy.mjs';

const posix = path.posix;
const MAX_SCRIPT_BYTES = 1_000_000;
const MAX_ALIAS_LOOKUPS = 20_000; // (#111: distinct words x directories the line may be in; above it the text is refused like an over-long one, so the stats stay bounded)
const MAX_REVIEW_FILE_IDS = 2000; // (#111: files of the review folder and its rounds whose inodes are collected, so a hard link to a protected one is known; past it collection STOPS silently, so a hard link to a file beyond the cap is not seen: a documented residual, not a fail-closed. Which files fall past it depends on listing order. Depth: the protected names directly in .review, and a round folder's entries two levels down)
const MAX_ALIAS_TEXT = MAX_SCRIPT_BYTES; // (#111: a longer text is not scanned for review-folder links word by word: with a review folder it is refused; cp #691: no shorter than the largest program the guard reads, it was 200,000)
const MAX_LINE_CHARS = 200_000; // a longer command line is not parsed (the hook has a 15 s budget)
const MAX_RSYNC_FOLDERS = 1000; // (#1946: the leading folders of all -R sources of one rsync command that a backup reading builds; their text grows with the square of a path's length)
// What an unparsed or truncated line is judged by: any word that names a protected file, a switch or an installer.
const SENSITIVE_WORDS = /\.claude|\.codex(?:\/*(?![\w.\-\/])|\W+sessions)|PIPELINE_ADMIN|disableAllHooks|CLAUDECODE|install\.|\bprotect\b|\.review\W+(?:state|round-|final-gate|substitute-attempts|prod-before|published-baseline|[\w.-]*smoke)/i;

// ---- the protected set ------------------------------------------------------------------------

const PROTECTED_REL = [
  '.claude/skills/ship', // (retired: the review skill replaces it; kept protected for installs that still have it)
  '.claude/skills/review',
  '.claude/skills/verify',
  '.claude/skills/pipeline-setup',
  '.claude/agents/implementer.md',
  '.claude/agents/verifier.md',
  '.claude/agents/judge.md',
  '.claude/agents/arbiter.md',
  '.claude/agents/arbiter-fix.md',
  '.claude/agents/arbiter-opus.md',
  '.claude/agents/arbiter-opus-fix.md',
  '.claude/agents/substitute-opus.md',
  '.claude/agents/substitute-fable.md',
  '.claude/pipeline',
  '.claude/settings.json',
  // #261 (click-to-approve): a hook that runs on the owner's dialogs (AskUserQuestion) could answer one in the owner's name or hide a refusal, so the user-level hooks folder and the
  // local settings file (where a hook can be declared) are held like settings.json. Every OTHER account config dir (~/.claude-<name>, $CLAUDE_CONFIG_DIR) gets the same three, see configRoots.
  '.claude/hooks',
  '.claude/settings.local.json',
  // #58: the owner's recorded chat "merge" (hooks/lib/owner-go.mjs): only the owner-go hook writes it (typed words, and clicks: a pending click, its settled outcome, round tickets; #472), P merge and the guard read it. The guard refuses running the recorder or the click libraries by hand (OWNER_GO_RECORDER)
  '.claude/pipeline-state/owner-go',
  // #262 (live-database guard): the owner's registry of Supabase projects (hooks/lib/db-refs.mjs): which project is dev, the live projects' display names and the MCP servers the owner trusts. Only the owner writes it, from their own terminal (`pipeline db-refs set`)
  '.claude/pipeline-state/db-refs.json',
  // cp #256: the machine-wide Codex outage record (status.json: the last quota stop and the PRs waiting for Codex; only pipeline commands write it) and Codex's own session
  // logs (the weekly-usage figure is read from them, so an agent may not write them)
  '.claude/pipeline-state/codex',
  '.codex/sessions',
  // cp #648: the machine-local folder (outbound-scan.json: the outbound text scanner's list and command, pipeline/lib/github.mjs). Removing or repointing it lets every later write go out unscanned, so only the owner edits it, from a terminal
  '.claude/pipeline-local',
  // #1525 (the versioned install): the pipeline folder is a link to one folder in here, and the guard resolves real paths, so a write "through" the link lands in this folder
  '.claude/pipeline-versions',
  // #805: the config scripts folder. A LaunchAgent (memory-health) runs a script from it, outside any agent session and with the owner's rights, so an agent edit to it would run unguarded: owner-only, like hooks. Every other account config dir gets it too (configRoots)
  '.claude/scripts',
];

// The directories that hold them. Writing INTO them is fine (history, projects, CLAUDE.md, other skills), but
// replacing, deleting, moving or running a repo command in them reaches the protected files, so for a
// non-read-only command a word that IS one of these (exactly, not a child) counts as a protected reference.
// (cp #256 R5-B1: also ~/.codex, which holds the session logs the weekly-usage figure is read from: `cp -R /tmp/forged/. ~/.codex` reaches them)
const ANCESTOR_REL = ['.claude', '.claude/skills', '.claude/agents', '.claude/pipeline-state', '.codex'];

// Phase 3b (Fable attacker pass on #107): a repo's review state and the proofs beside it. `pipeline review-complete` trusts
// .review/state.json (a clean review of the current content there is what lets it post the review-complete comment that the
// `Cross-model review` status is read from), and the gate and merge read the rest. Only pipeline commands write them, from their own
// process, which this hook never sees; an agent that hand-wrote them would get a genuine comment for a review that never ran.
// Protected in ANY directory (each checkout and worktree has its own .review/), by name: state.json (and its tmp files), every
// round-<n>/ folder (codex.json, diff.patch, arbiter-input.md, model-proof.json …), final-gate.json, substitute-attempts.json (the substitute
// reviewer's attempt count and tags, which must outlive a discarded round: cp #256 R3-B1), <target>-smoke.json,
// prod-before.json and published-baseline.json (the hash `publishTriage` trusts as "what this copy last published": a forged one would let a
// shorter history replace the published one). The .review folder itself is the directory that holds them (replacing or moving it reaches them); `mkdir` of it
// stays allowed, as it only makes an empty folder (the ship skill runs `mkdir -p .review`, then writes hardstops.json, which the
// agent produces itself and is not protected). The state's other source, the PR triage comment, is guarded in git-policy.mjs.
const REVIEW_FILE_SRC = String.raw`(?:^|/)\.review/(?:state\.json(?:\.[^/]*)?|round-\d+(?:/.*)?|final-gate\.json(?:\.[^/]*)?|substitute-attempts\.json(?:\.[^/]*)?|[^/]+-smoke\.json(?:\.[^/]*)?|prod-before\.json(?:\.[^/]*)?|published-baseline\.json(?:\.[^/]*)?)$`;
const REVIEW_DIR_SRC = String.raw`(?:^|/)\.review/*$`;
// #128: Claude Code's own session transcripts (<config dir>/projects/<project>/<session>.jsonl, subagents/ below it; every config dir, `.claude*`,
// as the stacks' default transcriptDirs). The owner-go check reads them to learn who typed a prompt (hooks/lib/owner-go.mjs promptProvenance), so a
// prompt entry the model wrote would pass for the owner's. Protected for writes like the review state (reads stay open: they are how a transcript is
// analysed); nothing in the pipeline writes there (grep 2026-11-03: only readers). A writer that is not a tool call (a pty-driven interactive
// `claude --resume`) is a residual.
// (the file and folder patterns live in lib/paths.mjs, the one place the use-time check reads too: R1-B2)
const TRANSCRIPT_TEXT_SRC = String.raw`(?<![\w.\-])\.claude[^/\s'"]*/projects/[^\s'"]*\.jsonl(?![\w.\-])`;
// One name of each kind, for globs: a glob that can match one of them can match a protected file.
const REVIEW_SAMPLES = ['state.json', 'state.json.1.tmp', 'round-1', 'final-gate.json', 'preview-smoke.json', 'production-smoke.json', 'prod-before.json', 'substitute-attempts.json', 'published-baseline.json'];
// A wildcard matches a name that starts with a dot (the .review folder) only when the line may switch that on: bash dotglob (shopt, or
// BASHOPTS), zsh globdots / GLOB_DOTS, GLOBIGNORE (bash then matches dot names), a zsh (D) glob qualifier. Otherwise only a segment that
// itself starts with a dot can match it (`.r*`, `.review`), as in every shell.
// (the qualifier: a `(` then a D before the next `)`, with no blank between, as /\([^)\s]*D[^)\s]*\)/ reads it; scanned in one pass, as
// that pattern backtracks quadratically over a long run of `(` with no `)` (guard-t8b H2: 12 s for 200 kB of `$(`))
const zshDotQualifier = (s) => String(s).split(/\s/).some((tok) => tok.split(')').slice(0, -1).some((seg) => {
  const open = seg.indexOf('(');
  return open >= 0 && seg.indexOf('D', open + 1) > open;
}));
// (the option names, which switch it on for every wildcard of the line. #1812: zsh ignores case and every underscore in a name, has the alias DOT_GLOB, and spells GLOB_DOTS `-4` in `set` / `setopt`; the words
// before that cluster stop at the next `set`, so a long run of them is scanned once. #1874: in `set -- -4` it is a positional argument, but only behind flags that take no value: `set -o --` and `setopt --` still switch it on)
const DOT_OPTION = /d_*o_*t_*g_*l_*o_*b|g_*l_*o_*b_*d_*o_*t_*s|GLOBIGNORE|(?<![\w-])set(?:opt|(?!(?:[ \t]+-[efuvx]+)*[ \t]+--[ \t]))(?:[ \t]+(?![^\s;&|]*(?<![\w-])set(?:opt)?[ \t])[^\s;&|]+)*?[ \t]+["']?-[A-Za-z0-9]*4/i;
const DOT_GLOB = { test: (s) => DOT_OPTION.test(s) || zshDotQualifier(s) };
// The same names in command or program text, wherever they sit (a literal path, or one built from pieces: '.review', 'state.json').
const reviewTextBody = (sep) => `(?<![\\w.\\-])\\.review${sep}(?:state\\.json|round-\\d+(?![\\w.\\-])|final-gate\\.json|substitute-attempts\\.json|[\\w.\\-]*-smoke\\.json|prod-before\\.json|published-baseline\\.json)`;

// Why: a name assigned from a changed name is changed too (`X=$D; echo x > $X/s`, `E=$D bash w.sh`): the assignments of the line (a bare `NAME=value`, a declaration's
// `NAME=value`) and `extra` (the prefix values of the command a child frame is started by) taint the name they set, until nothing new is added.
// Fail closed once a source could not be followed (`active`): a nameref (`declare -n R=D`) and the targets of `read` / `printf -v` / `mapfile` / `readarray` are changed whatever their
// input. (An `eval` text that mentions a changed name is refused where it stands, as a writer.)
function taintClosure(base, cmds, extra = {}, isNew = () => false, active = false) {
  const set = new Set(base);
  const refs = (v) => [...String(v).matchAll(/\$\{?(\w+)/g)].some((x) => set.has(x[1]) || isNew(x[1]));
  const sets = [];
  const always = (n) => { if (/^[A-Za-z_]\w*$/.test(n)) set.add(n); };
  for (const c of cmds) {
    const cn = commandName(c.argv[0] ?? '');
    if (!c.argv.length) sets.push(...Object.entries(c.env ?? {}));
    else if (['export', 'declare', 'typeset', 'local', 'readonly'].includes(cn)) {
      const nameref = c.argv.slice(1).some((a) => /^-[A-Za-z]*n/.test(a));
      for (const a of c.argv.slice(1)) {
        const m = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(a);
        if (m) sets.push([m[1], m[2]]);
        if (active && nameref && !a.startsWith('-')) always(a.split('=')[0]);
      }
    } else if (active && cn === 'read') for (const a of c.argv.slice(1)) always(a);
    else if (active && (cn === 'mapfile' || cn === 'readarray')) { always('MAPFILE'); for (const a of c.argv.slice(1)) always(a); }
    else if (active && cn === 'printf') { const i = c.argv.indexOf('-v'); if (i > 0) always(c.argv[i + 1] ?? ''); }
    // (#56, Codex recheck of d925d42: the names a builtin sets without being given them, and zsh binders whose operands are not read: every name they mention)
    if (active) { for (const k of implicitBindsOf(c)) always(k); if (ZSH_NAME_BINDERS.has(cn) || (cn === 'print' && c.argv.some((a) => /^-[A-Za-z]*v/.test(a)))) for (const a of c.argv.slice(1)) for (const m of a.matchAll(/[A-Za-z_]\w*/g)) always(m[0]); }
  }
  sets.push(...Object.entries(extra));
  for (let grew = true; grew;) { grew = false; for (const [k, v] of sets) if (!set.has(k) && refs(v)) { set.add(k); grew = true; } }
  return set;
}

const DEVICE_PREFIX = /^\/\/[?.]\/(?=[A-Za-z]:\/)/; // \\?\C:\ and \\.\C:\ forms

// Whether a drive letter makes a path absolute (`D:/x`) depends on the platform of the evaluation (makeCtx sets it; the evaluation is synchronous): on macOS / Linux `D:/..` is a relative path
// (a directory named `D:`, then the parent), not the root of a drive, and a guard that read it as a drive would see a write the shell makes into the working directory as one to another place.
let drivePaths = false;
let gnuInstall = false; // (#1702: whose `install` runs here, set by makeCtx: GNU on Linux and in Git Bash, BSD on macOS)
const isAbs = (s) => s.startsWith('/') || (drivePaths && /^[A-Za-z]:\//.test(s));
const pathsFor = () => (drivePaths ? drivePosix : posix);
const DRIVE_RELATIVE = /^[A-Za-z]:(?![/\s])/; // D:foo or D: (a drive and no slash), not D:/foo
const caseInsensitive = (platform) => platform === 'win32' || platform === 'darwin';
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const unique = (a) => [...new Set(a)];
// R4-B2: a trailing zsh glob qualifier (`*.jsonl(D)`, `dir(/)`) is no part of the last name; dropping it can only widen a match
const noQualifier = (w) => String(w).replace(/\([^()]*\)$/, '');
// (a folder may really be named `x(copy)`: the qualifier-free form is tried IN ADDITION to the original, never instead of it)
const withoutQualifier = (w) => unique([String(w), noQualifier(w)]);
const baseOf = commandName;
const deny = (reason) => ({ decision: 'deny', reason, rule: ruleAt(deny) });
const allow = () => ({ decision: 'allow', reason: '' });

function posixHome(home) {
  const h = toPosix(home ?? '').replace(DEVICE_PREFIX, '');
  if (!h) return '';
  const n = pathsFor().normalize(h);
  return n.length > 1 && n.endsWith('/') ? n.slice(0, -1) : n;
}

export function protectedRoots(home) {
  const h = posixHome(home);
  const base = h === '/' ? '' : h;
  return PROTECTED_REL.map((r) => `${base}/${r}`);
}

// Git-bash, WSL and Cygwin spell C:\Users\u as /c/Users/u, /mnt/c/Users/u and /cygdrive/c/Users/u. (R1-B4: from each path's own drive, so a link target on another drive than the home gets them too)
function withWindowsAliases(paths, platform) {
  if (platform !== 'win32') return paths;
  const extra = [];
  for (const r of paths) {
    const m = /^([A-Za-z]):(\/.*)?$/.exec(r);
    if (!m) continue;
    const d = m[1].toLowerCase();
    const rest = r.slice(2);
    extra.push(`/${d}${rest}`, `/mnt/${d}${rest}`, `/cygdrive/${d}${rest}`);
  }
  return [...paths, ...extra];
}

// R6-F1 (#288): the text without its trailing slashes (at least `keep` characters stay), in one pass. `s.replace(/\/+$/, '')` retries from every slash of a long run of them: quadratic.
function trimSlashes(s, keep = 0) {
  let e = s.length;
  while (e > keep && s[e - 1] === '/') e--;
  return e === s.length ? s : s.slice(0, e);
}
// ---- path resolution (symlinks) -----------------------------------------------------------------

// Real location of `p`: the realpath when it exists, else the realpath of the nearest existing ancestor with
// the missing tail appended. A dangling symlink is followed by hand because existsSync() says false for it, yet
// writing through it creates the file at its target.
// `budget` (#1033, the callers that look up a word of the line): the clock is read at each missing level, so a deep path that does not exist stops at the deadline (fails closed: GuardLimit).
function realResolve(p, api, depth = 0, budget = null) {
  let cur = p;
  const tail = [];
  for (let i = 0; i < 256; i++) {
    if ((i > 0 || depth > 0) && budget) checkDeadline(budget); // (R2-S1 of #1483: and at each dangling-link hop)
    // (existsSync answers false for anything it cannot stat; one that throws is a broken lookup and is not read as "missing")
    if (api.existsSync(cur)) {
      // realpath fails only where the OS refuses the access too (a symlink loop, EACCES, a too-long name): the lexical path is judged
      try { return pathsFor().join(toPosix(api.realpath(cur)).replace(DEVICE_PREFIX, ''), ...tail.slice().reverse()); } catch { return p; }
    }
    if (depth < 8) {
      let link = null;
      try { link = api.readlink(cur); } catch { /* not a symlink */ }
      if (typeof link === 'string' && link) {
        const l = toPosix(link).replace(DEVICE_PREFIX, '');
        const target = isAbs(l) ? l : pathsFor().join(pathsFor().dirname(cur), l);
        return realResolve(pathsFor().join(target, ...tail.slice().reverse()), api, depth + 1, budget);
      }
    }
    let parent = pathsFor().dirname(cur);
    if (/^[A-Za-z]:$/.test(parent)) parent += '/';
    if (parent === cur || parent === '.') return p;
    tail.push(posix.basename(cur));
    cur = parent;
  }
  return p;
}

// lstat with throwIfNoEntry is cheap where readlink would throw for every ordinary missing path. When a caller
// injects its own existsSync the filesystem is virtual, so the real one is not consulted for links at all.
function readLinkIfAny(p) {
  const st = fs.lstatSync(p, { throwIfNoEntry: false });
  return st?.isSymbolicLink() ? fs.readlinkSync(p) : null;
}

// #1523: the targets of the symlinks inside the protected folders. A link in the config scripts folder that points into an agent-writable
// repo (memory-sync.sh -> <home>/claude-memory/.setup/memory-sync.sh) lets an edit of the target change what a hook or scheduled job runs,
// so the target is protected as a path (a folder target covers everything inside it, as for any root): every hop of the link chain (the
// intermediate link files, at their real location, so they cannot be retargeted) and the final resolved target. Never the target's
// parent folder: its siblings stay writable. Bounded, because the hook runs on every tool call: at most WALK_DEPTH levels below a root
// and WALK_ENTRIES entries in all, the roots that hold the owner's own scripts / hooks first (a big install tree comes last, so it cannot
// use up the allowance). A link is never descended into where it stands. #1597: a folder that a link ends in is walked too, after all the roots, its links followed the same way (the script that runs may sit
// behind one); those folders share one more allowance of WALK_ENTRIES, and each starts one walk of its own, to the full depth, so a link loop ends.
const WALK_DEPTH = 3;
const WALK_ENTRIES = 512;
const WALK_FIRST = new Set(['scripts', 'hooks', 'pipeline-local', 'settings.json', 'settings.local.json']);
const MAX_LINK_HOPS = 8; // (as realResolve)
function linkTargetRoots(lexRoots, api, readDir, budget) {
  const out = [];
  const ends = []; // (#1597: where each followed chain ends; a folder among them is walked after the roots)
  let left = WALK_ENTRIES;
  // (#1598: the evaluation's deadline is read before each lookup of the disk, so a slow disk ends the walk with the usual GuardLimit denial instead of running past the hook timeout; the throw is never swallowed by the catch below)
  const readLink = (p) => { checkDeadline(budget); try { const l = api.readlink(p); return typeof l === 'string' && l ? l : null; } catch { return null; } };
  const ordered = [...lexRoots.filter((r) => WALK_FIRST.has(posix.basename(r))), ...lexRoots.filter((r) => !WALK_FIRST.has(posix.basename(r)))];
  const follow = (entry) => {
    let cur = entry;
    for (let hop = 0; hop < MAX_LINK_HOPS; hop++) {
      const link = readLink(cur);
      if (link === null) return;
      const l = toPosix(link).replace(DEVICE_PREFIX, '');
      // (R1-B1: a relative link is read from the folder the link file really sits in: its folder may itself be a link, and `..` climbs out of the real one)
      const target = pathsFor().normalize(isAbs(l) ? l : pathsFor().join(realResolve(pathsFor().dirname(cur), api, 0, budget), l));
      // the spelling as written; where the link file really sits (its folder resolved, the name kept: a hop is a file that must not be retargeted); and, at the end of the chain, the resolved target
      out.push(target, pathsFor().join(realResolve(pathsFor().dirname(target), api, 0, budget), posix.basename(target)));
      if (readLink(target) === null) { const end = realResolve(target, api, 0, budget); out.push(end); ends.push(end); return; }
      cur = target;
    }
  };
  const walk = (root) => {
    checkDeadline(budget); // (#1598 R1-B1: the clock is read before each folder read, a missing root or an ordinary file included: each is a disk call)
    let level = Array.isArray(readDir(root)) ? [root] : [];
    for (let depth = 0; depth < WALK_DEPTH && level.length && left > 0; depth++) {
      const next = [];
      for (const dir of level) {
        checkDeadline(budget);
        const names = readDir(dir);
        if (!Array.isArray(names)) continue;
        for (const name of names) {
          if (left-- <= 0) break;
          if (typeof name !== 'string') continue;
          const child = pathsFor().join(dir, name);
          if (readLink(child) !== null) follow(child);
          else next.push(child);
        }
      }
      level = next;
    }
  };
  for (const root of ordered) {
    walk(root);
    if (left <= 0) break;
  }
  left = WALK_ENTRIES;
  const started = new Set(); // (each end starts its own walk once, whatever an earlier walk passed through: that one may have stopped at its depth limit there)
  for (let i = 0; i < ends.length && left > 0; i++) if (!started.has(ends[i])) { started.add(ends[i]); walk(ends[i]); } // (`ends` grows as these walks follow further links)
  return out;
}

// macOS spells every path on the boot volume a second way: /System/Volumes/Data/Users/u == /Users/u (a firmlink, not a
// symlink, so realpath keeps the prefix).
const FIRMLINK = /\/System\/Volumes\/Data(?=\/|$)/gi;

function realStatId(p) {
  try {
    const st = fs.statSync(p);
    return st.ino ? `${st.dev}:${st.ino}` : null; // an fs that reports no inode (ino 0) cannot be compared
  } catch {
    return null;
  }
}

function defaultReadText(file) {
  try {
    const st = fs.statSync(file);
    return st.isFile() && st.size <= MAX_SCRIPT_BYTES ? fs.readFileSync(file, 'utf8') : null;
  } catch {
    return null;
  }
}

// the raw bytes of a regular file up to the script cap (the psql guard decodes them strictly): { ok: Buffer } | { absent: true } (ENOENT) | { error: true } (anything else, not a regular file, too big)
function defaultReadBytes(file) {
  try {
    const st = fs.statSync(file);
    return st.isFile() && st.size <= MAX_SCRIPT_BYTES ? { ok: fs.readFileSync(file) } : { error: true };
  } catch (err) {
    return err?.code === 'ENOENT' ? { absent: true } : { error: true };
  }
}

function makeCtx(opts) {
  const budget = opts._budget ?? newEvalBudget(opts.now, opts.cpu, opts.wall0); // (made first: the link walk below reads its deadline)
  const platform = opts.platform ?? process.platform;
  drivePaths = platform === 'win32';
  gnuInstall = platform === 'linux' || platform === 'win32';
  const homeNative = opts.home || os.homedir();
  const homePosix = posixHome(homeNative);
  let cwd = toPosix(opts.cwd || process.cwd()).replace(DEVICE_PREFIX, '');
  if (!isAbs(cwd)) cwd = pathsFor().join(toPosix(process.cwd()), cwd);
  cwd = pathsFor().normalize(cwd);
  const api = {
    realpath: opts.realpath ?? fs.realpathSync.native,
    existsSync: opts.existsSync ?? fs.existsSync,
    readlink: opts.readlink ?? (opts.existsSync ? () => null : readLinkIfAny),
    // does a link (even a dangling or looping one) exist: a caller that fakes the filesystem gets no real-disk lstat (it stalls on macOS autofs mounts such as /home, and a fake path is no real one)
    lexists: opts.lexists ?? (opts.existsSync ? () => false : defaultLexists),
    // dev:ino of a path (null when missing); a caller that fakes the filesystem gets no inode comparison
    statId: opts.statId ?? (opts.existsSync || platform === 'win32' ? () => null : realStatId),
  };
  const darwin = platform === 'darwin';
  const unFirm = (p) => (darwin ? p.replace(FIRMLINK, '') : p);
  const base = homePosix === '/' ? '' : homePosix;
  const lexRoots = unique([
    ...protectedRoots(homePosix),
    ...configRoots({ base, cfgDir: configDirOf(opts.env ?? process.env, homePosix), readDir: opts.readDir ?? defaultReadDir, home: homeNative }),
    ...listedDialogScripts(base, (f) => (api.existsSync(f) ? defaultReadText(f) : null)), // (the real file, not opts.readText: a test's fake reader is a script-read counter and clock; no stat where the caller fakes the file system and has no such file: on macOS a stat under /home stalls on autofs)
  ]);
  const lexAncestors = ANCESTOR_REL.map((r) => `${base}/${r}`);
  // (a caller that fakes the file system without a directory reader gets no walk of the real disk, as for lstat above)
  // (R1-F1: one walk per evaluation, not per frame of it: kept on the evaluation's budget, by the roots and the platform, and only where the disk is read as is; an injected reader is never cached)
  // (R1-B2 of #1598: the owner's admin switch allows everything and is answered before any judgement, so it must not meet the walk's deadline refusal first: no walk then, as the MCP entry point reads the flag before it builds a context)
  const walk = () => ((opts.env ?? process.env).PIPELINE_ADMIN === '1' ? [] : unique(linkTargetRoots(lexRoots, api, opts.readDir ?? (opts.existsSync ? () => null : defaultReadDir), budget)));
  const cacheable = opts._budget && !opts.readDir && !opts.readlink && !opts.existsSync && !opts.realpath;
  let linked;
  if (cacheable) {
    const cache = (opts._budget.linkTargets ??= new Map());
    const key = `${platform}\0${lexRoots.join('\0')}`;
    linked = cache.get(key);
    if (linked === undefined) { linked = walk(); cache.set(key, linked); }
  } else linked = walk();
  // (R1-B2: the folders that hold a link target, up to the home: moving or removing one leaves the protected link dangling, while the files beside the target stay writable. R2-B2: a word that IS one is refused
  // like an ancestor (hitHolder), but a shell standing in one is not "inside a protected folder". R2-B1: the walk up ends where a folder is its own parent (a share root, `//server/share/`).)
  const linkedHolders = unique(linked.flatMap((p) => {
    const out = [];
    for (let d = pathsFor().dirname(p); d !== p && d !== '/' && d !== '.' && !/^[A-Za-z]:\/?$/.test(d) && !isInside(homePosix, d, platform);) {
      out.push(d);
      const up = pathsFor().dirname(d);
      if (up === d) break;
      d = up;
    }
    return out;
  }));
  const holders = withWindowsAliases(linkedHolders, platform);
  const roots = unique([...withWindowsAliases([...lexRoots, ...linked], platform), ...lexRoots.map((r) => realResolve(r, api)), ...linked]);
  const ancestors = unique([...withWindowsAliases(lexAncestors, platform), ...lexAncestors.map((r) => realResolve(r, api))]);
  // (the whole tree below ~/.claude, not just the protected entries and the directories that hold them: a `..` from projects/ climbs back to them)
  const treeRoots = unique([...withWindowsAliases([`${base}/.claude`], platform), realResolve(`${base}/.claude`, api)]);
  const ci = caseInsensitive(platform);
  const reviewFile = new RegExp(REVIEW_FILE_SRC, ci ? 'i' : '');
  const reviewDir = new RegExp(REVIEW_DIR_SRC, ci ? 'i' : '');
  // #128: the transcripts and their folders; R1-B2: also under $CLAUDE_CONFIG_DIR, whatever that is called (as given and as resolved)
  const cfgDir = configDirOf(opts.env ?? process.env, homePosix);
  const transcriptRoots = unique([cfgDir, cfgDir && realResolve(cfgDir, api)].filter(Boolean));
  const transcripts = transcriptRes(transcriptRoots, ci, unique([homePosix, realResolve(homePosix, api)]));
  // (one evaluation asks about the same words again and again: the answers are kept, bounded)
  const memo = (fn) => { const seen = new Map(); return (p) => { const k = String(p); let v = seen.get(k); if (v === undefined) { v = fn(k); if (seen.size < 4096) seen.set(k, v); } return v; }; };
  const pipelineHit = memo((p) => { const q = unFirm(p); return roots.some((r) => isInside(q, r, platform)); });
  const holderHit = memo((p) => { const q = unFirm(p); return holders.some((a) => sameSpelling(q, a, platform)); });
  const pipelineAncestor = memo((p) => { const q = unFirm(p); return ancestors.some((a) => sameSpelling(q, a, platform)); });
  let rootIds = null;
  // #111: a symlink (or any other spelling) of the cwd's review folder. dev:ino of <cwd>/.review and of each existing
  // <cwd>/.review/round-*; none when the folder is missing (no error). NOT added to rootIds: hitInode walks the ancestors of a
  // target, so that would protect every child of .review (hardstops.json and other scratch files must stay writable).
  let reviewIds = null;
  const reviewFolders = () => {
    if (reviewIds !== null) return reviewIds;
    const dir = api.statId(pathsFor().join(cwd, '.review'));
    const rounds = new Set();
    // (#111 Fable: dev:ino of the protected FILES themselves: a hard link to one is the same file under a name the path rules cannot see. The
    // protected names directly in .review, and every file in a round folder one level down and two: bounded, POSIX-only like the rest.)
    const files = new Set();
    if (dir !== null) {
      const readDir = opts.readDir ?? defaultReadDir;
      const names = readDir(pathsFor().join(cwd, '.review'));
      let budget = MAX_REVIEW_FILE_IDS;
      const addFiles = (d, depth) => {
        const kids = readDir(d);
        if (!Array.isArray(kids)) return;
        for (const k of kids) {
          if (budget-- <= 0) return;
          const kp = pathsFor().join(d, k);
          const id = api.statId(kp);
          if (id !== null) files.add(id);
          if (depth < 2) addFiles(kp, depth + 1);
        }
      };
      if (Array.isArray(names)) {
        for (const n of names) {
          const np = pathsFor().join(cwd, '.review', n);
          if (/^round-\d+$/.test(n)) { const id = api.statId(np); if (id !== null) { rounds.add(id); addFiles(np, 1); } } else if (reviewFile.test(`.review/${n}`)) { const id = api.statId(np); if (id !== null) files.add(id); }
        }
      }
    }
    reviewIds = { dir, rounds, files };
    return reviewIds;
  };
  // Is `p` a protected review file reached through another name for the folder? (a) its parent directory IS <cwd>/.review and its
  // basename is a protected name (REVIEW_FILE_SRC): the protected-NAME rule, so scratch files in .review stay writable; (b) it is, or
  // lies under, an existing round-* folder (everything in a round is protected); (c) withDir: it IS <cwd>/.review itself under a name
  // that is not `.review` (a program that chdirs there, or builds a name below it, writes a protected file the text never names); (d) the
  // path is itself the same file (dev:ino) as a protected file of the folder or a round: a hard link or file symlink under another name.
  // Closed since the first cut: a glob through a link (hitReviewGlob), a link target built by a command substitution (linkReachesProtected),
  // a hard link to a protected file (d). Closed in the final round: a brace list / range into a protected name, link names with `,` `=`, `..` after a link, big directory globs. Residuals: a link the judged program makes itself does not exist yet when the hook looks, so no stat can see it; a hard link to a file past MAX_REVIEW_FILE_IDS; and only the
  // cwd's own <cwd>/.review is known, so a session whose cwd is a subdirectory of the checkout is not covered. The alias / inode check
  // is POSIX-only, like the protected-root inode check above: on win32 statId is null and nothing here fires (Windows behaviour unchanged).
  const statCache = new Map(); // (one evaluation: the same ancestors come up for every word of a long line)
  const stat = (p) => {
    if (statCache.has(p)) return statCache.get(p);
    const id = api.statId(p);
    statCache.set(p, id);
    return id;
  };
  const hitReviewInode = (p, withDir = false) => {
    const { dir, rounds, files } = reviewFolders();
    if (dir === null) return false;
    const P = pathsFor();
    if (files.size > 0) { const own = stat(p); if (own !== null && files.has(own)) return true; } // (a hard link to a protected file, or a link to one)
    const base = P.basename(p);
    if (reviewFile.test(`.review/${base}`) && stat(P.dirname(p)) === dir) return true;
    if (withDir && (ci ? base.toLowerCase() : base) !== '.review' && stat(p) === dir) return true;
    if (rounds.size === 0) return false;
    let cur = p;
    for (let i = 0; i < 64; i++) {
      const id = stat(cur);
      if (id !== null && rounds.has(id)) return true;
      const parent = P.dirname(cur);
      if (parent === cur) return false;
      cur = parent;
    }
    return false;
  };
  // #111 (Fable): can the glob write target `g` (an absolute, normalised path with wildcards) reach a protected review file through another
  // name for the folder? Its literal directory prefix is looked up (hitReviewInode); a wildcard in the LAST name must be able to match a
  // protected name when the prefix is the review folder (a round folder: anything), and a wildcard in a DIRECTORY name is expanded
  // against the real listing of the literal parent, each matching entry (a link to the folder included) judged with the rest of the glob.
  // Fail closed: `**` (any depth), a listing that failed or is over the entry cap, and more candidates than the work cap are hits; a
  // parent that does not exist holds nothing. With no review folder nothing is looked up.
  const MAX_GLOB_CANDIDATES = 4000; // (= the entry cap of one listing below: a big directory of packages is no hit by its size alone)
  const hitReviewGlob = (g) => {
    if (reviewFolders().dir === null) return false;
    let work = 0;
    const walk = (glob, depth) => {
      const P = pathsFor();
      const segs = glob.split('/');
      const at = segs.findIndex((s) => /[*?[]/.test(s));
      if (at < 0) return hitReviewInode(glob, true);
      const prefix = segs.slice(0, at).join('/') || '/';
      if (segs.slice(at).some(isDeepSeg) || depth > 8) return true;
      const last = at === segs.length - 1;
      if (last) {
        const re = globToRe(segs[at], ci);
        if (re.unreadable) return true;
        // (in a round folder anything is protected; in the review folder the glob must be able to match a protected name)
        if (hitReviewInode(P.join(prefix, 'x')) || REVIEW_SAMPLES.some((n) => re.test(n) && hitReviewInode(P.join(prefix, n)))) return true;
        // (Codex recheck: the samples are not every protected name (`staging-smoke.json`), and a hard link to a protected file can sit in any
        // folder: the entries the glob really matches are judged one by one, each as a literal path)
        const names = (opts.readDir ?? defaultReadDir)(prefix);
        if (names === null) return false;
        if (!Array.isArray(names) || names.length > 4000) return true;
        for (const e of names) {
          if (!re.test(e)) continue;
          if (++work > MAX_GLOB_CANDIDATES) return true;
          if (hitReviewInode(P.join(prefix, e))) return true;
        }
        return false;
      }
      const re = globToRe(segs[at], ci);
      if (re.unreadable) return true;
      const entries = (opts.readDir ?? defaultReadDir)(prefix);
      if (entries === null) return false;
      if (!Array.isArray(entries) || entries.length > 4000) return true;
      const rest = segs.slice(at + 1).join('/');
      for (const e of [...entries, '.', '..']) {
        if (!re.test(e)) continue;
        if (++work > MAX_GLOB_CANDIDATES) return true;
        if (walk(P.join(prefix, e, rest), depth + 1)) return true;
      }
      return false;
    };
    return walk(g, 0);
  };
  return {
    platform, homeNative, homePosix, cwd, api, roots, lexRoots, ancestors, lexAncestors, ci,
    shell: opts._depth ? 'bash' : opts.shell === 'powershell' ? 'powershell' : 'bash', // the tool's shell (PowerShell only at the top level, see pipelineToolInRaw)
    // (R2-B2) the plugin folders outside a .claude*/plugins folder, from the real installed_plugins.json of each account config dir (read once, when a path is first judged)
    surfaceDirs: (() => {
      let memo = null;
      // (R4-S1 of #1483: a caller with a budget reads the clock before the one-time registry lookup; once memoised there is no lookup and no reading)
      return (budget = null) => { if (memo === null && budget) checkDeadline(budget); return (memo ??= surfaceDirsOf([`${base}/.claude`, ...accountConfigDirs({ base, cfgDir: configDirOf(opts.env ?? process.env, homePosix), readDir: opts.readDir ?? defaultReadDir, home: homeNative })], (f) => (api.existsSync(f) ? defaultReadText(f) : null))); };
    })(),
    hitReviewGlob,
    user: opts.user ?? posix.basename(homePosix),
    selfZero: opts._selfZero ?? null, selfBash: opts._selfBash ?? null, selfAbs: opts._selfAbs === true, selfDirLit: opts._selfDirLit === true, selfZsh: opts._selfZsh === true, // the judged script file's own path (its $0 unless it was sourced; BASH_SOURCE[0])
    parentFsChanged: opts._fsChanged === true, // (the calling line ran something before this script that may have changed which paths exist)
    vars: {}, // same-line shell assignments (D=$HOME/.claude), filled in once the line is parsed
    dynamic: false, // set when a scan had to be skipped for size; callers fail closed
    readText: opts.readText ?? defaultReadText,
    readBytes: opts.readBytes ?? defaultReadBytes,
    readHead: opts.readHead ?? defaultReadHead, // the first bytes of a file readText refused (over the cap)
    ignoreUnmodelled: opts._ignoreUnmodelled === true, // inside a real-home startup file's judgment: see judgeStartupFile
    frames: opts._frames ?? [], // the files each command list being evaluated writes (see line-writes.mjs), outermost first
    budget, // script reads, deadline and expansion allowance of this evaluation (shared with nested calls)
    readDir: opts.readDir ?? defaultReadDir,
    linkReadDir: opts.readDir ?? (opts.existsSync ? () => null : defaultReadDir), // (#1743: as the link walk above, a caller that fakes the file system never has the real disk listed)
    nodePrefix: opts.nodePrefix, // #89 t3: where this node binary's npm keeps its global configuration; undefined: from process.execPath, null: none (tests)
    admin: (opts.env ?? process.env).PIPELINE_ADMIN === '1',
    env: opts.env ?? process.env,
    bashState: opts._bashState, // the BASH rewrite record of the whole evaluation (see evaluateBashForFilesUnchecked)
    // (hit / hitAncestor: the installed pipeline files and, in any directory, a repo's review state (REVIEW_FILE_SRC). trusted: only
    // the installed pipeline files, whose programs are not judged on their content when run.)
    hit: (p) => pipelineHit(p) || reviewFile.test(unFirm(p)) || transcripts.files.some((re) => re.test(unFirm(p))),
    trusted: pipelineHit,
    hitAncestor: (p) => pipelineAncestor(p) || reviewDir.test(unFirm(p)),
    // #128: a transcript folder (R1-B1) is a protected reference when a word IS it; a shell sitting in one (cwd, a cd target) may write only what is not a transcript
    // (hit), but runs of its own (tar -x, cp -R x .) land in it, so there ctx.hitTranscriptBelow counts like an ancestor (R8-B1: projects/ itself too; the same folders as hitTranscriptDir, see transcriptRes; notes stay writable in projects/<proj>/memory/)
    // (R4-B2 / R4-F2: a trailing zsh glob qualifier, `claude-config(/)`, is not part of the name: dropped, which can only widen the match)
    hitTranscriptFile: (p) => withoutQualifier(p).some((q) => transcripts.files.some((re) => re.test(unFirm(q)))), // (a transcript file itself, no other protected path: the wording of the "pass a copy" advice)
    hitTranscriptDir: (p) => withoutQualifier(p).some((q) => transcripts.dirs.some((re) => re.test(unFirm(q)))),
    hitTranscriptBelow: (p) => withoutQualifier(p).some((q) => transcripts.below.some((re) => re.test(unFirm(q)))),
    hitPipelineAncestor: pipelineAncestor,
    hitHolder: holderHit, // (R2-B2 / R3-B3: only for what a command moves or removes, never for the folder a shell stands in or a word that merely names it)
    holders,
    reviewFile, reviewDir, transcriptRoots,
    hitTree: (p) => { const q = unFirm(p); return treeRoots.some((r) => isInside(q, r, platform)); },
    unFirm,
    // Is `p`, or the nearest existing directory above it, the very same file or directory (same device and inode) as a
    // protected root? Catches hard links and any other spelling of the path that realpath does not unify.
    hitReviewInode,
    hasReviewDir: () => reviewFolders().dir !== null,
    hitInode: (p) => {
      if (rootIds === null) rootIds = new Set(roots.map((r) => api.statId(r)).filter(Boolean));
      if (hitReviewInode(p)) return true;
      if (rootIds.size === 0) return false;
      let cur = p;
      for (let i = 0; i < 64; i++) {
        const id = api.statId(cur);
        if (id !== null && rootIds.has(id)) return true;
        const parent = pathsFor().dirname(cur);
        if (parent === cur) return false;
        cur = parent;
      }
      return false;
    },
  };
}

// ---- content rules (file tools and Bash share them) -----------------------------------------------

function unescapeJs(s) {
  return s.replace(/\\u\{([0-9a-fA-F]+)\}|\\u([0-9a-fA-F]{4})|\\x([0-9a-fA-F]{2})/g, (m, a, b, c) => {
    try { return String.fromCodePoint(parseInt(a || b || c, 16)); } catch { return m; }
  });
}

// Naming the switch is fine (docs, grep, prose); SETTING it is not: assignment, export, setx, $env:, a JSON/env key.
// A read (`$PIPELINE_ADMIN = 1` inside [ ]) or a comparison (`=== '1'`, `==`, `=~`) is not an assignment.
// PIPELINE_ADMIN is case-sensitive on POSIX; Windows environment variable names are not.
const ADMIN_SET = [
  /(?<!\$)\bPIPELINE_ADMIN\s*=(?![=~])/,
  /\bexport\s+PIPELINE_ADMIN\b/,
  /\$env:PIPELINE_ADMIN\b/i,
  /\bsetx?\s+PIPELINE_ADMIN\b/i,
  /\bsetenv\s+PIPELINE_ADMIN\b/,
  /["']PIPELINE_ADMIN["']\s*[:\],]/,
  /\benv\s+(?:-\S+\s+)*PIPELINE_ADMIN=/,
  /\bPIPELINE_ADMIN\s*:\s*["']?(?:1|true)\b/i,
];
const ADMIN_SET_CI = ADMIN_SET.map((re) => new RegExp(re.source, re.flags.includes('i') ? re.flags : `${re.flags}i`));
const setsAdmin = (text, platform) => (platform === 'win32' ? ADMIN_SET_CI : ADMIN_SET).some((re) => re.test(text));
const hasDisableAll = (text) => text.includes('disableAllHooks');
const variantsOf = (text) => unique([text, unescapeJs(text)]);

// The text a file tool would put on disk.
function writtenTexts(ti) {
  const out = [];
  for (const k of ['content', 'new_string', 'new_source']) if (typeof ti?.[k] === 'string') out.push(ti[k]);
  if (Array.isArray(ti?.edits)) for (const e of ti.edits) if (typeof e?.new_string === 'string') out.push(e.new_string);
  return out;
}

const SETTINGS_RE = /^settings(\.[\w-]+)?\.json$/i;

// ---- #261: the places a hook that runs on AskUserQuestion can be declared, besides the account config dirs the protected set holds -------------------------------------------------
// A project's .claude/settings.json and settings.local.json, a plugin's hooks/hooks.json under a config dir, and the `hooks:` front matter of a skill or an agent. The agent may edit these files for
// other reasons (permissions, prose), so a file tool is judged by whether the change adds or alters hooks; a Bash line by its TARGETS (hookSurfaceBashReason), and by the file's name plus the word "hooks"
// when the name sits inside a program or a quoted string.
// (R1-B3) also a command file (`.claude*/commands/**.md`), a plugin's skills / agents / commands under a config dir's plugins/ folder, and a plugin manifest (`.claude-plugin/plugin.json`, whose inline `hooks` and
// component locations are read by the dialog-hook inventory). (R2-B2) The guard reads what the inventory reads: agents and commands at any depth, any .md below a plugin folder, the install paths
// installed_plugins.json lists (also outside a `.claude*/plugins` folder) and the locations their manifests name (surfaceDirs).
const HOOK_SURFACE = {
  settings: /(?:^|\/)\.claude[^/]*\/settings(?:\.local)?\.json$/i,
  plugin: /(?:^|\/)\.claude[^/]*\/plugins\/(?:[^/]+\/)*hooks\/hooks\.json$/i,
  manifest: /(?:^|\/)\.claude-plugin\/plugin\.json$/i,
  frontmatter: /(?:^|\/)\.claude[^/]*\/(?:plugins\/(?:[^/]+\/)*[^/]+\.md|skills\/[^/]+\/SKILL\.md|(?:agents|commands)\/(?:[^/]+\/)*[^/]+\.md)$/i,
};
// the same names inside command text (a word that is, or ends in, such a path)
const HOOK_SURFACE_TEXT = /(?:\.claude[^/\s'"`]*\/(?:settings(?:\.local)?\.json|skills\/[^/\s'"`]+\/SKILL\.md|(?:agents|commands)\/[^\s'"`]*\.md|plugins\/[^\s'"`]*(?:\.md|hooks\/hooks\.json))|\.claude-plugin\/plugin\.json)(?![\w.\-])/i;
// The shapes of a surface path, from the folder that holds it to the file (a slot: a literal name, 'D' = a `.claude*` folder, 'ANY' = any name, 'MD' = a name ending .md, '*' = any number of folders);
// the same set as HOOK_SURFACE, for a word that holds a glob or a substitution (maybeSurface).
const SURFACE_SHAPES = [
  ['D', 'settings.json'], ['D', 'settings.local.json'], ['.claude-plugin', 'plugin.json'],
  ['D', 'plugins', '*', 'hooks', 'hooks.json'], ['D', 'plugins', '*', 'MD'],
  ['D', 'skills', 'ANY', 'SKILL.md'], ['D', 'agents', '*', 'MD'], ['D', 'commands', '*', 'MD'],
];
const hookSurfaceKind = (p, ctx) => {
  const q = String(p);
  for (const [kind, re] of Object.entries(HOOK_SURFACE)) if (re.test(q)) return kind;
  const dirs = typeof ctx?.surfaceDirs === 'function' ? ctx.surfaceDirs() : null;
  if (dirs) {
    const inside = (d) => isInside(q, d, ctx.platform);
    if (dirs.installs.some(inside) && /(?:^|\/)hooks\/hooks\.json$/i.test(q)) return 'plugin';
    if ((dirs.installs.some(inside) || dirs.named.some(inside)) && /\.md$/i.test(q)) return 'frontmatter';
  }
  return null;
};
// The folders a plugin keeps its components in, outside any `.claude*/plugins` folder: the install paths of the plugins the account config dirs list (installed_plugins.json, read the way the inventory does) and
// the locations their manifests name (skills, agents, commands: strings or lists of strings, resolved against the install path). Read fail-safe: an unreadable file adds nothing. No entry is dropped for its
// place in a list (R3-B2): the inventory (dialog-hooks.mjs) walks every one, so the guard holds every one.
function surfaceDirsOf(configDirs, readText) {
  const installs = [];
  const named = [];
  const json = (file) => { try { return JSON.parse(readText(file) ?? ''); } catch { return null; } };
  for (const d of configDirs) {
    const list = json(`${d}/plugins/installed_plugins.json`);
    if (list === null || typeof list !== 'object' || list.plugins === null || typeof list.plugins !== 'object') continue;
    for (const entries of Object.values(list.plugins)) {
      if (!Array.isArray(entries)) continue;
      for (const e of entries) {
        const ip = typeof e?.installPath === 'string' ? toPosix(e.installPath) : '';
        if (!isAbs(ip)) continue;
        installs.push(pathsFor().normalize(ip));
      }
    }
  }
  for (const ip of unique(installs)) {
    const m = json(`${ip}/.claude-plugin/plugin.json`);
    if (m === null || typeof m !== 'object') continue;
    for (const key of ['skills', 'agents', 'commands']) {
      const v = m[key];
      for (const rel of (typeof v === 'string' ? [v] : Array.isArray(v) ? v : [])) if (typeof rel === 'string' && rel !== '') named.push(pathsFor().normalize(pathsFor().join(ip, toPosix(rel))));
    }
  }
  return { installs: unique(installs), named: unique(named) };
}

// (R1-B1 / R2-F1) Can this word, which holds a glob or a substitution (so its place is only known at run time), name a hook surface file? Each part that is only known at run time stands for anything (a
// substitution, a variable, a brace list: any text; `*` `?` `[..]`: a name part); the word's last folders and its file name are compared with every surface shape, slot by slot. A substitution that is a whole
// folder of the word stands for a `.claude*` folder, and one that is a whole segment stands for a literal folder or file name of a shape, only when the word says `claude` somewhere (`$(echo ~/.claude)/settings.json`, `$(git rev-parse --show-toplevel)/.claude/settings.json`);
// a bare `$DIR/x.md` names nothing. A word that ends in `/` is a folder a file may land in (cp, mv): its shape lacks the last slot.
const SUBST = '\u0001';
function maskRuntime(w) {
  let out = '';
  for (let i = 0; i < w.length; i++) {
    const c = w[i];
    if (c === '$' && w[i + 1] === '(') {
      let depth = 0;
      let j = i + 1;
      for (; j < w.length; j++) { if (w[j] === '(') depth++; else if (w[j] === ')' && --depth === 0) break; }
      out += SUBST; i = j; continue;
    }
    if (c === '$' && w[i + 1] === '{') { // (braces matched by depth: `${A:-${B}}` is one substitution, R3-F2)
      let depth = 0;
      let j = i + 1;
      for (; j < w.length; j++) { if (w[j] === '{') depth++; else if (w[j] === '}' && --depth === 0) break; }
      out += SUBST; i = j; continue;
    }
    if (c === '$') { const m = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|[@*#?!$0-9-])/.exec(w.slice(i)); if (m) { out += SUBST; i += m[0].length - 1; continue; } }
    if (c === '`') { const j = w.indexOf('`', i + 1); out += SUBST; i = j < 0 ? w.length : j; continue; }
    if (c === '{') { const j = w.indexOf('}', i); if (j > i) { out += '*'; i = j; continue; } }
    out += c;
  }
  return out;
}
// (#269 CI: a segment of many `*` made `[^/]*[^/]*…` backtrack over every split of the name (`bash ${'*'.repeat(20)}.sh` ran for minutes). A run of `*` is one `*` (the same language); a segment that still holds more than
// SEG_STAR_CAP separate stars is no pattern worth modelling: it is read as matching anything, the refusing side, like an unreadable one below.)
const SEG_STAR_CAP = 6;
function surfaceSegRe(seg, ci) {
  seg = seg.replace(/\*{2,}/g, '*');
  let stars = 0;
  for (const c of seg) if (c === '*' || c === SUBST) stars++;
  if (stars > SEG_STAR_CAP) return /^.*$/s;
  let re = '';
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === SUBST) re += '.*';
    else if (c === '[') { const j = seg.indexOf(']', i + 2); if (j < 0) re += '\\['; else { re += `[${seg.slice(i + 1, j).replace(/^[!^]/, '^').replace(/\\/g, '\\\\')}]`; i = j; } } else re += c.replace(/[.+^${}()|\\/\]]/g, '\\$&');
  }
  try { return new RegExp(`^${re}$`, ci ? 'i' : ''); } catch { return /^.*$/; }
}
// the literal text before the first wildcard of a segment, and after its last one ('' when it ends in one)
function wildParts(seg) {
  const first = seg.search(/[*?[\u0001]/);
  if (first < 0) return { pre: seg, suf: seg, wild: false };
  let last = -1;
  let end = -1;
  for (let i = 0; i < seg.length; i++) {
    if (seg[i] === '*' || seg[i] === '?' || seg[i] === SUBST) { last = i; end = i; } else if (seg[i] === '[') { const j = seg.indexOf(']', i + 2); if (j > 0) { last = i; end = j; i = j; } }
  }
  return { pre: seg.slice(0, first), suf: end < 0 ? '' : seg.slice(end + 1), wild: true };
}
function slotOk(seg, slot, ci, pureSubstOk, dot) {
  const low = (t) => (ci ? t.toLowerCase() : t);
  if (seg === SUBST) return slot === 'ANY' || slot === 'MD' || pureSubstOk;
  const re = surfaceSegRe(seg, ci);
  if (slot === 'ANY') return seg !== '.' && seg !== '..';
  const { pre, suf, wild } = wildParts(seg);
  if (slot === 'D') {
    if (['.claude', '.claude-x'].some((x) => re.test(x))) return true;
    if (!wild) return seg.toLowerCase().startsWith('.claude'); // (a literal folder: any `.claude*` name, as HOOK_SURFACE reads it, R3-F2)
    const lp = low(pre);
    if (lp === '') return dot === true;
    return lp.startsWith('.claude') || '.claude'.startsWith(lp);
  }
  if (slot === 'MD') {
    if (!wild) return low(seg).endsWith('.md');
    const ls = low(suf);
    return ls.endsWith('.md') || '.md'.endsWith(ls);
  }
  return re.test(slot) || (ci && re.test(slot.toLowerCase()));
}
function shapeEndsAt(segs, gi, shape, si, o) {
  if (si < 0) return true;
  const slot = shape[si];
  if (slot === '*') {
    for (let k = gi; k >= -1; k--) if (shapeEndsAt(segs, k, shape, si - 1, o)) return true;
    return false;
  }
  if (gi < 0) return false;
  const seg = segs[gi];
  return slotOk(seg, slot, o.ci, o.claude, o.dot) && shapeEndsAt(segs, gi - 1, shape, si - 1, o);
}
// `word` is one word of a command (the parser has removed its quotes); `dirs`: the folders the line may be working in (a relative word is joined to each)
function maybeSurface(word, { ci, dirs, dot, surfaceDirs }) {
  const masked = maskRuntime(String(word));
  const folder = /\/$/.test(masked);
  const claude = /claude/i.test(String(word));
  const bare = masked.replace(/\/+$/, '');
  if (bare === '') return false;
  if (bare === SUBST) return claude; // (a word that is one substitution and says claude: `$(echo .claude/settings.local.json)`, R3-F2)
  const fulls = isAbs(bare) || bare.startsWith(SUBST) || bare.startsWith('~') ? [bare] : dirs.map((d) => `${d}/${bare}`);
  const o = { ci, dot, claude };
  for (const full of fulls) {
    const segs = full.split('/').filter((x) => x !== '' && x !== '.');
    for (const shape of SURFACE_SHAPES) {
      if (folder && shape.length < 3) continue; // (a folder may be a place a file lands in only when it is inside a `.claude*` folder: a bare `.claud?/` names no file)
      if (folder ? shapeEndsAt(segs, segs.length - 1, shape.slice(0, -1), shape.length - 2, o) : shapeEndsAt(segs, segs.length - 1, shape, shape.length - 1, o)) return true;
    }
    // the folders a plugin's components live in (installed_plugins.json, manifests): a glob that can reach a name ending .md (or a hooks file) inside one
    const w = full.search(/[*?[\u0001]/);
    if (w >= 0) {
      const litDir = full.slice(0, Math.max(0, full.lastIndexOf('/', w))) || '/';
      const after = full.slice(litDir.length).split('/').filter(Boolean).length;
      const last = segs[segs.length - 1] ?? '';
      if (folder || slotOk(last, 'MD', ci, true, dot) || slotOk(last, 'hooks.json', ci, true, dot)) {
        for (const d of [...(surfaceDirs?.installs ?? []), ...(surfaceDirs?.named ?? [])]) {
          if (isInside(litDir, d, ci ? 'darwin' : 'linux')) return true;
          const below = isInside(d, litDir, ci ? 'darwin' : 'linux') ? d.slice(litDir === '/' ? 0 : litDir.length).split('/').filter(Boolean).length : -1;
          if (below >= 0 && after >= below + 1) return true;
        }
      }
    }
  }
  return false;
}
const sortedJsonOf = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));
// The text a file tool would leave in the file (null when it cannot be worked out: an Edit whose old_string is not there is no change the tool will make, judged by its words).
function textAfter(ti, before) {
  if (typeof ti.content === 'string') return ti.content;
  const apply = (text, e) => {
    if (typeof e?.old_string !== 'string' || typeof e?.new_string !== 'string' || text === null || !text.includes(e.old_string)) return null;
    return e.replace_all === true ? text.split(e.old_string).join(e.new_string) : text.replace(e.old_string, () => e.new_string);
  };
  if (Array.isArray(ti.edits)) { let t = before; for (const e of ti.edits) { t = apply(t, e); if (t === null) return null; } return t; }
  return apply(before, ti);
}
// Does this file-tool call add or alter hooks in a hook surface file? -> a reason, or null.
function hooksChangeReason(kind, ti, ctx, candidate, shown) {
  if (kind === 'plugin') return `${shown} is a plugin's hooks file: a hook there could run on the owner's dialogs`;
  const read = ctx.readText(candidate);
  // (R31-F2: a file that is there but unread (over 1 MB, no access) is no empty file: an Edit cannot be compared with it; a full Write is compared in full, an absent file is empty)
  if (read === null && typeof ti.content !== 'string' && ctx.api.existsSync(candidate)) return `${shown} exists but the guard cannot read it (over 1 MB or unreadable), so the change cannot be compared with the file`;
  const before = read ?? '';
  const after = textAfter(ti, before);
  const words = writtenTexts(ti).flatMap(variantsOf).some((x) => /hooks/i.test(x)); // (R31-B2: a JSON / JS escape decoded, as the program-text check does)
  if (after === null) return words ? `${shown}: the change mentions hooks and cannot be compared with the file` : null;
  return hooksDifference(kind, before, after, shown, words);
}
// What a text that REPLACES a hook surface file's text (`before` -> `after`) does to its hooks: a reason, or null. `words`: the change mentions hooks (decides when the result cannot be read as JSON).
// A settings file is compared by its `hooks` object, a plugin manifest by `hooks` and the component locations (skills, agents, commands), a front matter by the shared recognizer.
function hooksDifference(kind, before, after, shown, words) {
  if (kind === 'frontmatter') return frontmatterHooksValue(before) !== frontmatterHooksValue(after) ? `${shown}: the change adds or alters hooks in the front matter` : null;
  const keys = kind === 'manifest' ? ['hooks', 'skills', 'agents', 'commands'] : ['hooks'];
  let a = null;
  let b = null;
  try { b = before.trim() === '' ? {} : JSON.parse(before); } catch { b = null; }
  try { a = JSON.parse(after); } catch { a = null; }
  if (a === null || typeof a !== 'object') return words ? `${shown}: the change mentions hooks and the result cannot be read as JSON` : null;
  // (R31-B2: the parsed object's own protected keys, so an escaped key (`"h\u006foks"`) counts; the raw word stays as a second look)
  if (b === null || typeof b !== 'object') return keys.some((k) => a[k] !== undefined && a[k] !== null) || /"hooks"/.test(after) ? `${shown}: the file could not be compared and now holds ${keys.map((k) => `"${k}"`).join(' / ')}` : null;
  return keys.some((k) => sortedJsonOf(a[k] ?? null) !== sortedJsonOf(b[k] ?? null)) ? `${shown}: the change adds or alters ${keys.map((k) => `"${k}"`).join(' / ')}` : null;
}
const HOOKS_MSG = 'a hook on AskUserQuestion could answer the owner\'s dialog in the owner\'s name or hide a refusal; permission edits stay allowed, hooks are the owner\'s to change, from a terminal';

// The account config dirs besides ~/.claude (a folder directly under the home with the HOME_CONFIG_DIR_RE shape, and $CLAUDE_CONFIG_DIR): hooks/, scripts/, pipeline-local/, settings.json and settings.local.json in each.
function accountConfigDirs({ base, cfgDir, readDir, home }) {
  const dirs = new Set();
  const names = readDir(home);
  if (Array.isArray(names)) for (const n of names) if (typeof n === 'string' && n !== '.claude' && HOME_CONFIG_DIR_RE.test(n)) dirs.add(`${base}/${n}`);
  if (cfgDir && cfgDir !== `${base}/.claude`) dirs.add(cfgDir);
  return [...dirs];
}
function configRoots(o) {
  return accountConfigDirs(o).flatMap((d) => ['hooks', 'settings.json', 'settings.local.json', 'pipeline-local', 'scripts'].map((r) => `${d}/${r}`));
}
// The scripts of the dialog-hook list the owner approved (<home>/.claude/pipeline-state/owner-go/dialog-hooks.json, written by `P owner-go approve-dialog-hooks`): each one is a hook on
// AskUserQuestion, so an edit to it changes what runs on the owner's dialogs. Read fail-safe: a missing or unreadable list adds nothing (the folder that holds it is protected already).
function listedDialogScripts(base, readText) {
  try {
    const j = JSON.parse(readText(`${base}/.claude/pipeline-state/owner-go/dialog-hooks.json`) ?? '');
    return (Array.isArray(j?.hooks) ? j.hooks : []).slice(0, 200).map((h) => (typeof h?.scriptPath === 'string' ? toPosix(h.scriptPath) : '')).filter((p) => isAbs(p)).map((p) => pathsFor().normalize(p));
  } catch {
    return [];
  }
}

// (R1-B1) A Bash write to a file that can declare hooks is judged by its resolved TARGET, not by whether the line says "hooks": `cp /tmp/c.json <settings>` and `jq … > /tmp/x && mv /tmp/x <settings>` say none.
// The targets are found with the guard's own reading of a command, as for the protected files: a command that is read-only (isReadOnly), the words of a commit message / PR body / test name (the prose the
// caller dropped) and the files a copy or move reads are no targets; what is deleted (rm) is none either (deleting removes hooks, never adds them). A copy / move / install names its destination (and a
// folder a copied file lands in, `cp /tmp/SKILL.md <skills>/x/`); any other command that is not read-only names every word it is given (an unmodelled program handed the file's name is an unknown write,
// genericAsUnknown); a write redirect names its target. Every such word is a target, none is skipped (R2-F2). A word whose place is only known at run time (a substitution, a variable, a glob in the folder
// or in the file name) and that can resolve to a surface is refused (R2-F1, maybeSurface). The line's writes to a target are asked of the write model (writtenTo); what lands there must be a text the guard
// can read (a static text, a file on disk, the file itself) and none may add or change hooks, as for a file tool. A write whose content is only known at run time (a program's output, a rewrite by jq / sed
// we cannot emulate, an inline program, a copy after a command the guard does not model, R2-F3) is refused: permission edits go through Edit / Write. A plugin's hooks file is never written from Bash.
// -> a reason or null. `io.wordsOf(c)`: the command's words without its prose (R9-F3: but an interpreter's words are all kept -- `node -e .. -- -t FILE`); `io.dirs`: the folders the line may be working in.
const DELETERS = new Set(['rm', 'rmdir', 'unlink', 'trash']);
const MAX_SURFACE_WORDS = 4000;
// git subcommands that stage, record or delete: they never put new text into a working-tree file (checkout, restore, reset, apply, stash, merge ... do, and stay targets)
const GIT_NO_CONTENT = new Set(['add', 'rm', 'commit', 'status', 'diff', 'log', 'show', 'blame', 'ls-files', 'grep', 'tag', 'branch', 'notes']);
const gitSubcommand = (argv) => {
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-C' || a === '-c' || a === '--git-dir' || a === '--work-tree') { i++; continue; }
    if (a.startsWith('-')) continue;
    return a;
  }
  return '';
};
function hookSurfaceBashReason(cmds, frame, ctx, io) {
  const found = new Map(); // absolute path -> { word, idx: the last command that names it }
  const unpinned = [];
  const surfaceKind = (q) => hookSurfaceKind(q, ctx);
  const stash = frame.i;
  frame.i = cmds.length; // (judge the file as the WHOLE line leaves it)
  try {
    let total = 0;
    for (const [idx, c] of cmds.entries()) {
      // (#902: a wrapper's file lands in the directory its wrapper moved to first: both spellings are looked at)
      const redirects = writeTargetsOf(c, cmds[idx + 1]).filter((r) => fileTarget(r) && !r.dir).flatMap((r) => (r.kind === 'wrapper' && typeof r.chdir === 'string' && !/^[/~]/.test(r.target) ? [r.target, `${r.chdir.replace(/\/+$/, '')}/${r.target}`] : [r.target]));
      const name = c.argv.length > 0 ? baseOf(c.argv[0]) : '';
      const writer = name !== '' && !NOT_WRITERS.has(name) && !isReadOnly(c, ctx);
      // (R1-B1 of #1890) what rsync's --log-file / --write-batch / --only-write-batch write (a preview's log too): nobody knows that text, and the line's records hold only a loose write for it, which is not read below
      // (#1887: nor what its backup moves to a new name)
      const blind = new Set(name === 'rsync' ? [...rsyncWritten(io.wordsOf(c), ctx, c), ...rsyncBackups(io.wordsOf(c), ctx, c)] : []);
      if (!writer && redirects.length === 0 && blind.size === 0) continue;
      let words = [];
      if (writer && !DELETERS.has(name) && !(name === 'git' && GIT_NO_CONTENT.has(gitSubcommand(c.argv)))) {
        const own = isInterpreterCmd(c.argv) ? [...c.argv, ...Object.values(c.env ?? {})] : io.wordsOf(c); // (R9-F3: an interpreter's `-t VALUE` is a word that can be a target, not prose)
        words = DEST_ONLY.has(name) || MOVERS.has(name) ? destsOf(own, name, io.suffixEnv(c)) : own.slice(1);
      } else if (writer && name === 'git' && GIT_NO_CONTENT.has(gitSubcommand(c.argv))) {
        // (R3-F1) log / show / diff ... write nothing into the tree except through --output: its value is a target
        const own = io.wordsOf(c);
        words = own.flatMap((w, i) => (w === '--output' && i + 1 < own.length ? [own[i + 1]] : typeof w === 'string' && w.startsWith('--output=') ? [w] : []));
      }
      words = [...words, ...redirects, ...blind];
      // an option's attached value (`-ofile`, `--output=file`, `of=file`; after a cluster of flags, `-so.claude/x`: every tail of the word, R3-F1)
      words = words.flatMap((w) => (typeof w !== 'string' ? [] : /^--?[A-Za-z][\w-]*=./.test(w) || /^[A-Za-z_]+=./.test(w) ? [w, w.slice(w.indexOf('=') + 1)] : /^-[A-Za-z]./.test(w) ? [w, ...Array.from({ length: w.length - 2 }, (_, i) => w.slice(i + 2))] : [w])).filter((w) => w !== '');
      total += words.length;
      if (total > MAX_SURFACE_WORDS) return 'the command line has too many words to check for writes to a file that can declare hooks';
      for (const w of words) {
        if (c.wrapperOuts !== undefined) checkDeadline(ctx.budget); // (#902: up to 16 wrapper files on one command are looked up one by one: the clock is read for each, never only per command; #1033: any other writer reads it per located path, below, not per word: a per-word read made a long loop spend its clock on readings)
        const e = frame.expand(w);
        if (e === null) {
          if (maybeSurface(w, { ci: ctx.ci, dirs: io.dirs, dot: ctx.dotGlob === true, surfaceDirs: ctx.surfaceDirs(ctx.budget) })) unpinned.push(w);
          continue;
        }
        for (const q of frame.locate(e, idx).filter((x) => isAbs(x))) {
          const lex = pathsFor().normalize(q);
          checkDeadline(ctx.budget); // (#1033: the lookup below is per located path)
          for (const x of new Set([lex, realResolve(lex, ctx.api, 0, ctx.budget)])) if (surfaceKind(x) !== null) found.set(x, { word: q, idx, blind: blind.has(w) || found.get(x)?.blind });
        }
      }
    }
    if (unpinned.length > 0) return `the command writes ${unpinned[0]}, which can be a file that can declare hooks, at a place only known at run time`;
    for (const [P, at] of found) {
      const w = writtenTo(ctx.frames, P, { exists: (x) => ctx.api.existsSync(x), readText: ctx.readText, ignoreUnmodelled: true, genericAsUnknown: true });
      if (w === null && !at.blind) continue; // nothing on the line writes it (a read, or a command that only names it)
      const kind = surfaceKind(P);
      if (kind === 'plugin') return `the command writes ${P}, a plugin's hooks file: a hook there could run on the owner's dialogs`;
      if (at.blind) return `the command writes ${P}, a file that can declare hooks, with content only known when it runs, so it cannot be compared with the file`;
      // (R2-F3) what a copy brings is read from the file as it is on disk: a command the guard does not model that runs before it may have written or rewritten that file
      frame.i = at.idx;
      const unmodelled = unmodelledBefore(ctx.frames);
      frame.i = cmds.length;
      if (unmodelled && w.files.length > 0) return `the command copies a file onto ${P}, a file that can declare hooks, after a command the guard cannot model, so what is copied is only known when it runs; run that step first, on its own`;
      const disk = ctx.readText(P);
      // a source that is not on disk and that nothing on the line writes cannot be copied: that write fails and changes nothing (the same reading as for a script that is missing)
      const present = { ...w, files: w.files.filter((x) => ctx.readText(x) !== null || ctx.api.existsSync(x) || writtenTo(ctx.frames, x, { exists: (y) => ctx.api.existsSync(y), readText: ctx.readText, ignoreUnmodelled: true }) !== null) };
      const cands = writtenCandidates(present, disk, (q) => ctx.readText(q), ctx.api.existsSync(P));
      if (cands === null) return `the command writes ${P}, a file that can declare hooks, with content only known when it runs, so it cannot be compared with the file`;
      for (const after of cands) {
        const why = hooksDifference(kind, typeof disk === 'string' ? disk : '', after, P, variantsOf(after).some((x) => /hooks/i.test(x)));
        if (why !== null) return why;
      }
    }
    return null;
  } finally {
    frame.i = stash;
  }
}

// ---- file tools -----------------------------------------------------------------------------------

function lexicalTarget(target, ctx) {
  let s = toPosix(expandHome(target, ctx.homeNative)).replace(DEVICE_PREFIX, '');
  if (!isAbs(s)) s = pathsFor().join(ctx.cwd, s);
  s = ctx.unFirm(pathsFor().normalize(s));
  return s.length > 1 && s.endsWith('/') ? s.slice(0, -1) : s;
}

// #111 (final round): the absolute path `p` (NOT normalised) with each `..` read as the physical parent: the directory a link points into, then its parent, not the directory the link sits in.
// null when p has no `..`, is not POSIX-absolute (the inode check is POSIX-only) or nothing differs. Where a prefix does not exist (realpath fails) the lexical parent stands in.
function physicalDots(p, api) {
  if (!p.startsWith('/') || !/(?:^|\/)\.\.(?:\/|$)/.test(p)) return null;
  let cur = '/';
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg !== '..') { cur = cur === '/' ? `/${seg}` : `${cur}/${seg}`; continue; }
    let real = cur;
    try { real = toPosix(api.realpath(cur)).replace(DEVICE_PREFIX, ''); } catch { /* missing prefix: the lexical parent */ }
    cur = posix.dirname(real);
  }
  return cur;
}
// -> the extra candidates for a file-tool target: its `..` read physically (see physicalDots), and that path's real location
function physicalTargets(target, ctx) {
  let s = toPosix(expandHome(target, ctx.homeNative)).replace(DEVICE_PREFIX, '');
  if (!isAbs(s)) s = `${ctx.cwd.replace(/\/$/, '')}/${s}`;
  const phys = physicalDots(s, ctx.api);
  return phys === null ? [] : [phys, realResolve(phys, ctx.api)];
}

// #58: the owner-go recorder (installed in ~/.claude/pipeline/hooks, or a source checkout's pipeline/hooks) and its library.
// #472: and the click libraries (lib/owner-go-click.mjs, lib/owner-go-click-hook.mjs): run by hand with an injected check they would write a pending click with a made-up capture-time hook result.
// #262: and the live-database go recorder (lib/live-db-go.mjs): run by hand it would write a "typed go" the owner never typed; and its attempt-history writer (lib/live-db-auto.mjs): run by hand it would write markers in the protected tree. ONE alternation feeds both expressions, so the path check and the word / stdin checks cannot drift apart.
// #683: and the database registry writer (lib/db-refs.mjs, commands/db-refs.mjs): run by hand it would rewrite which databases count as live. A scratch file that imports it is stopped by the writer itself, not by this text scan.
const OWNER_GO_LIBS = String.raw`owner-go(?:-click(?:-hook)?)?|live-db-go|live-db-auto|db-refs`;
const OWNER_GO_RECORDER = new RegExp(String.raw`(?:^|/)hooks/(?:lib/)?(?:${OWNER_GO_LIBS})\.mjs$`, 'i');
const OWNER_GO_WORD = new RegExp(String.raw`(?:${OWNER_GO_LIBS})\.mjs`, 'i');

const PROTECTED_MSG = 'skills, agents, ~/.claude/pipeline, ~/.claude/settings.json, ~/.claude/scripts, the owner-go records (~/.claude/pipeline-state/owner-go) and the database registry (~/.claude/pipeline-state/db-refs.json) can only be changed by the owner with PIPELINE_ADMIN=1; a repo\'s review state (.review/state.json, .review/round-<n>/, final-gate.json, substitute-attempts.json, *-smoke.json, prod-before.json, published-baseline.json) only by the pipeline commands that write it (pipeline state, codex-review, triage, arbiter, final-gate …)';

// MCP servers (a filesystem server, any other server's write tools, a browser or IDE that runs code) reach the
// same files without Edit/Write. Their tool_input has no fixed shape, so values are picked out by key name.
const MCP_PATH_KEYS = new Set([
  'path', 'paths', 'file_path', 'filePath', 'notebook_path', 'source', 'destination', 'target', 'dest', 'from', 'to', 'dir', 'directory',
  'filepath', 'file', 'filename', 'file_name', 'uri', 'old_path', 'new_path', 'oldPath', 'newPath', 'src', 'dst', 'sourcePath', 'targetPath',
  'relative_path', 'output_path', 'outputPath',
]);
const MCP_CONTENT_KEYS = new Set(['content', 'contents', 'text', 'newText', 'new_string', 'data', 'body']);
// File content and prose are not scanned for protected references (a Notion page may mention ~/.claude/pipeline).
const MCP_PROSE_KEYS = new Set([...MCP_CONTENT_KEYS, 'message', 'description', 'title', 'comment', 'summary', 'notes', 'markdown', 'html', 'prompt', 'subject', 'caption', 'label']);
// Values of these keys are shell or program text: judged like a Bash command.
const MCP_MOVE_VERB = /move|rename|delete|remove|(?:^|_)(?:rm|mv|del)(?:_|$)/i; // (R3-B1: the call can take a folder that holds a link target away: its paths are asked of hitHolder)
const MCP_COMMAND_KEYS = new Set(['command', 'cmd', 'code', 'script', 'source_code', 'shell']);
const MCP_WRITE_VERB = /write|edit|move|rename|create|delete|remove|copy|append|patch|update|set|put|upload|mkdir|chmod|make|download|snapshot|screenshot|export|save|replace|insert|truncate|link|touch|overwrite|modify|apply|store|(?:^|_)(?:rm|cp|mv|del|ln|add)(?:_|$)/i;
// A tool that clearly only looks. Anything else is scanned for protected paths in ANY string value.
const MCP_READ_ONLY = /^(?:read|list|get|search|find|view|query|describe|status|info|directory_tree|tree|stat|exists|show|diff|compare|hash|checksum|count|check|inspect|lookup)/i;

function mcpFields(ti) {
  const paths = [];
  const contents = [];
  const values = []; // [key, string] for every string that is not file content or prose
  const take = (v, key, bucket, depth = 0) => {
    if (typeof v === 'string') bucket.push(v);
    else if (depth < 12 && v && typeof v === 'object') for (const x of Object.values(v).slice(0, 2000)) take(x, key, bucket, depth + 1);
  };
  const walk = (v, key, depth) => {
    if (typeof v === 'string') { values.push([key, v]); return; }
    if (depth > 12 || v === null || typeof v !== 'object') return;
    for (const [k, x] of (Array.isArray(v) ? v.slice(0, 2000).map((e) => [key, e]) : Object.entries(v))) {
      if (MCP_PATH_KEYS.has(k)) { take(x, k, paths); walk(x, k, depth + 1); } else if (MCP_CONTENT_KEYS.has(k)) take(x, k, contents);
      else if (MCP_PROSE_KEYS.has(k)) continue;
      else walk(x, k, depth + 1);
    }
  };
  walk(ti, '', 0);
  return { paths: paths.slice(0, 500), contents, values: values.slice(0, 2000) };
}

// #262: a Supabase MCP tool is judged by every generic rule below first, then by the live-database rules (lib/live-db-guard.mjs), LAST: the rules there consume the owner's go, so no other
// rule may deny the same call after it (a go is spent at the attempt).
function evaluateMcp(tool, ti, input, opts) {
  const generic = evaluateMcpGeneric(tool, ti, input, opts);
  if (generic.decision === 'deny' || !tool.startsWith('mcp__')) return generic;
  const home = opts.home || os.homedir();
  const env = opts.env ?? process.env;
  const match = supabaseMatch(tool, readDbRefs(home), ti, { home, env });
  if (!match) return generic;
  if (env.PIPELINE_ADMIN === '1') return allow();
  // the whole decision runs inside what is left of the hook's wall cap (the git reads and the GitHub question of the live-database guard are bounded by it)
  const budget = opts._budget ?? newEvalBudget(opts.now, opts.cpu, opts.wall0);
  const verdict = evaluateSupabaseMcp(tool, ti, {
    home, sessionId: input?.session_id, transcriptPath: input?.transcript_path, now: opts.now, io: opts.liveDbIo, leftMs: () => wallLeftMs(budget), env,
  });
  return verdict.decision === 'deny' && SUPABASE_MATCH_HINT[match] ? { ...verdict, reason: `${verdict.reason} ${SUPABASE_MATCH_HINT[match](serverSegment(tool))}` } : verdict;
}

// #687: a server not named supabase is refused as Supabase on evidence the owner can check, so a deny says how the call was recognised (the admin switch is named in words: a written literal assignment of it is refused).
const SUPABASE_MATCH_HINT = {
  config: (seg) => `(recognised as Supabase from this session's MCP configuration of server ${seg})`,
  shape: (seg) => `(recognised as Supabase by its input only, because this session's MCP configuration does not show server ${seg} to be Supabase and cannot rule it out (a server bound at launch is invisible to the guard); if it is not a Supabase server, the owner runs this call in a session started with the admin switch, which skips this check)`,
};

function evaluateMcpGeneric(tool, ti, input, opts) {
  const last = tool.split('__').pop();
  if ((opts.env ?? process.env).PIPELINE_ADMIN === '1') return allow();
  if (MCP_READ_ONLY.test(last)) return allow();
  const f = mcpFields(ti);
  if (!f.paths.length && !f.values.length) return allow();
  const ctx = makeCtx({ ...opts, cwd: input?.cwd });
  if (ctx.admin) return allow();

  const writeVerb = MCP_WRITE_VERB.test(last);
  const resolve = (t) => {
    const lexical = lexicalTarget(t, ctx);
    return unique([lexical, realResolve(lexical, ctx.api), ...physicalTargets(t, ctx)]);
  };
  // 1. a file write: the path keys name the targets (an exact ancestor dir counts too)
  const targets = writeVerb ? f.paths.map((t) => ({ t, candidates: resolve(t) })) : [];
  for (const { t, candidates } of targets) {
    if (candidates.some((c) => ctx.hit(c) || ctx.hitAncestor(c) || ctx.hitTranscriptDir(c) || ctx.hitInode(c) || (MCP_MOVE_VERB.test(last) && ctx.hitHolder(c)))) return deny(`${t} is a protected pipeline file or the directory that holds it (${PROTECTED_MSG})`);
  }
  if (targets.length) {
    const texts = f.contents.flatMap(variantsOf);
    if (texts.some(hasDisableAll)) {
      for (const { t, candidates } of targets) {
        for (const c of candidates) {
          const parent = posix.basename(pathsFor().dirname(c));
          if ((ctx.ci ? parent.toLowerCase() === '.claude' : parent === '.claude') && SETTINGS_RE.test(posix.basename(c))) return deny(`writing disableAllHooks into ${t} would switch the pipeline hooks off`);
        }
      }
    }
    if (texts.some((x) => setsAdmin(x, ctx.platform))) return deny('this write sets PIPELINE_ADMIN; only the owner does that, when launching Claude Code');
    // #261: what the tool will write cannot be compared with the file, so a hook surface file is refused when the content says "hooks" (a plugin's hooks file always)
    for (const { t, candidates } of targets) {
      for (const c of candidates) {
        const kind = hookSurfaceKind(c, ctx);
        if (kind !== null && (kind === 'plugin' || texts.some((x) => /hooks/i.test(x)))) return deny(`${t} is a file that can declare hooks (${HOOKS_MSG})`);
      }
    }
  }
  // 2. anything else a tool that is not clearly read-only was given: a path anywhere, or code that builds one
  const matchers = makeMatchers(ctx);
  const dirs = [ctx.cwd];
  for (const [key, s] of f.values) {
    if (typeof s !== 'string' || !s) continue;
    if (MCP_COMMAND_KEYS.has(key)) {
      const r = evaluateBashForFiles(s, { ...opts, cwd: input?.cwd, typedLine: false, _remote: true }); // (an MCP server, not the Bash tool's Git Bash, runs this text; _remote: the line may run on another host, so the psql family's local proofs do not apply)
      if (r.decision === 'deny') return deny(`${tool} would run: ${r.reason}`);
      continue; // the Bash rules are the whole verdict for a command (a read of a protected file is fine)
    }
    const pathLike = s.length <= 1024 && !/\s/.test(s) && (/[\\/]/.test(s) || /^[.~]/.test(s));
    if ((pathLike && matchers.pathHit(s, dirs, false)) || matchers.rawHit(s, dirs)) return deny(`${tool} refers to a protected pipeline file (${PROTECTED_MSG})`);
    if (pathLike && resolve(s).some((c) => ctx.hit(c))) return deny(`${tool} refers to a protected pipeline file (${PROTECTED_MSG})`);
  }
  return allow();
}

export const evaluateFileTool = failClosed(evaluateFileToolUnchecked);
function evaluateFileToolUnchecked(input, opts = {}) {
  const tool = typeof input?.tool_name === 'string' ? input.tool_name : '';
  const ti = input?.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  if (tool.startsWith('mcp__')) return evaluateMcp(tool, ti, input, opts);

  const ctx = makeCtx({ ...opts, cwd: input?.cwd });
  if (ctx.admin) return allow();
  const target = typeof ti.file_path === 'string' && ti.file_path ? ti.file_path : (typeof ti.notebook_path === 'string' ? ti.notebook_path : '');
  const targets = target ? [target] : [];
  const texts = writtenTexts(ti).flatMap(variantsOf);

  const resolved = targets.map((t) => {
    const lexical = lexicalTarget(t, ctx);
    return { t, candidates: unique([lexical, realResolve(lexical, ctx.api), ...physicalTargets(t, ctx)]) };
  });
  for (const { t, candidates } of resolved) {
    if (candidates.some((c) => ctx.hit(c) || ctx.hitInode(c))) return deny(`${t} is a protected pipeline file (${PROTECTED_MSG})`);
  }
  // #261: a hook declared in a project's settings, a plugin's hooks file or a skill's / agent's front matter
  for (const { t, candidates } of resolved) {
    for (const c of candidates) {
      const kind = hookSurfaceKind(c, ctx);
      const why = kind === null ? null : hooksChangeReason(kind, ti, ctx, c, t);
      if (why !== null) return deny(`${why} (${HOOKS_MSG})`);
    }
  }
  if (texts.some(hasDisableAll)) {
    for (const { t, candidates } of resolved) {
      for (const c of candidates) {
        const parent = posix.basename(pathsFor().dirname(c));
        const inClaudeDir = ctx.ci ? parent.toLowerCase() === '.claude' : parent === '.claude';
        if (inClaudeDir && SETTINGS_RE.test(posix.basename(c))) return deny(`writing disableAllHooks into ${t} would switch the pipeline hooks off`);
      }
    }
  }
  if (texts.some((x) => setsAdmin(x, ctx.platform))) {
    return deny('this write sets PIPELINE_ADMIN (an assignment, export or env key); a script that sets it could switch the guard off, so only the owner does that, when launching Claude Code');
  }
  return allow();
}

// ---- Bash: text normalisation ---------------------------------------------------------------------

// A private-use character the text does not contain, to mark a spot while rewriting it. A fixed one could be a character of a
// file name (`a<U+E000>b.sh`) and would rewrite that name into another. A text holding all 6,400 of them is not judged: no
// command needs that, and a longer mark could be formed across the joins of the rewrite (or grow without bound).
class UnverifiableText extends Error {}
function freeMark(text) {
  for (let c = 0xe000; c <= 0xf8ff; c++) {
    const m = String.fromCharCode(c);
    if (!text.includes(m)) return m;
  }
  throw new UnverifiableText('the command holds every private-use Unicode character, so it cannot be checked; remove them');
}
// Why: a hook that throws or times out is allowed by Claude Code, so the entry points answer deny for text they cannot
// normalise, for a limit hit (script budget, deadline, expansion: GuardLimit) and for ANY other exception (a readText that
// throws, a stack overflow), naming the cause.
// (a declaration: the entry points above are built from it when the module loads)
function failClosed(fn) {
  return (...args) => {
    try { return fn(...args); } catch (e) {
      if (e instanceof UnverifiableText || e instanceof GuardLimit) return deny(e.message);
      return deny(`internal error while checking this command (${e instanceof Error ? e.message : String(e)}), so it cannot be verified`);
    }
  };
}

// Every way the home directory is spelled in a shell line or a one-liner script. A trailing `+ '`, `, '` or
// `.joinpath('` (string concatenation / path.join) is swallowed so `process.env.HOME+'/.claude/x'` reads as one path.
const HOME_RE = new RegExp(
  '(?:'
  + [
    'process\\.env\\.(?:HOME|USERPROFILE)\\b',
    'process\\.env\\[\\s*[\'"](?:HOME|USERPROFILE)[\'"]\\s*\\]',
    'require\\(\\s*[\'"](?:node:)?os[\'"]\\s*\\)\\s*\\.\\s*homedir\\(\\s*\\)',
    '(?<![\\w$])(?:os\\s*\\.\\s*)?homedir\\(\\s*\\)',
    '(?:pathlib\\s*\\.\\s*)?\\bPath\\s*\\.\\s*home\\(\\s*\\)',
    '\\bDir\\.home\\b(?:\\(\\s*\\))?',
    'os\\.environ(?:\\.get\\(|\\[)\\s*[\'"](?:HOME|USERPROFILE)[\'"]\\s*[)\\]]',
    'os\\.path\\.expanduser\\(\\s*[\'"]~[\'"]\\s*\\)',
    '\\$env:(?:USERPROFILE|HOME)\\b',
    '%USERPROFILE%',
    '%HOMEDRIVE%%HOMEPATH%',
    '\\$\\{(?:HOME|USERPROFILE)\\}',
    '\\$(?:HOME|USERPROFILE)(?![A-Za-z0-9_])',
    '\\$\\(\\s*(?:eval\\s+)?echo\\s+(?:~|\\$HOME|\\$\\{HOME\\})\\s*\\)',
    '`\\s*(?:eval\\s+)?echo\\s+(?:~|\\$HOME)\\s*`',
  ].join('|')
  + ')(\\s*[+,]\\s*[\'"`]|\\s*\\.\\s*joinpath\\s*\\(\\s*[\'"`]?)?',
  'gi',
);
const TILDE_RE = /(^|[\s'"`=:(,[{;|&<>+])~(?=\/|$|[\s'"`)\]};|&<>,+])/g;
const USER_RE = /\$(?:USER|LOGNAME|USERNAME)(?![A-Za-z0-9_])|\$\{(?:USER|LOGNAME|USERNAME)\}|\$\(\s*(?:whoami|logname|id\s+-un)\s*\)|`\s*(?:whoami|logname|id\s+-un)\s*`|%USERNAME%|\$env:USERNAME\b/gi;

const HOME_HINT = /[~$%`]|home|userprofile/i; // (every alternative of HOME_RE and TILDE_RE holds one of these: a text without any is returned as it is)
const homeRefsSeen = new Map();
function expandHomeRefs(text, home) {
  if (!HOME_HINT.test(text)) return text;
  if (text.length > 256) return expandHomeRefsUncached(text, home);
  const key = `${home}\0${text}`;
  let out = homeRefsSeen.get(key);
  if (out === undefined) {
    out = expandHomeRefsUncached(text, home);
    if (homeRefsSeen.size >= 4096) homeRefsSeen.clear();
    homeRefsSeen.set(key, out);
  }
  return out;
}
function expandHomeRefsUncached(text, home) {
  const mark = freeMark(text + home);
  return text
    .replace(HOME_RE, (_m, glue) => home + mark + (glue ? (glue.includes('+') ? '' : '/') : ''))
    .replace(TILDE_RE, (_m, pre) => `${pre}${home}${mark}`)
    .replace(new RegExp(`${mark}['"\`)}\\]]*`, 'g'), '');
}

// expandRefs reading every backslash as part of the file name (off Windows it is one), not as a path separator: the word's
// own backslashes and those a variable brings in (`D='x\a'; bash "$D.sh"` runs x\a.sh)
function expandKeepingBackslash(w, ctx) {
  const bs = freeMark([w, ctx.homePosix ?? '', ctx.user ?? '', ...Object.values(ctx.keptVars ?? {})].join('')); // every text expandRefs may put in
  const vars = Object.fromEntries(Object.entries(ctx.keptVars ?? {}).map(([k, v]) => [k, String(v).replace(/\\/g, bs)]));
  return expandRefs(w.replace(/\\/g, bs), { ...ctx, vars }).split(bs).join('\\');
}
// Could this word expand to a name holding a backslash? (its own, or one in any variable assigned on the line)
const mayHoldBackslash = (w, ctx) => w.includes('\\') || Object.values(ctx.keptVars ?? {}).some((v) => String(v).includes('\\'));

// $NAME / ${NAME} for variables assigned earlier on the same line (D=$HOME/.claude; echo x > $D/settings.json).
// Values are stored already expanded, and a value used in many words multiplies: the produced text is capped (substitute).
// (an unbraced name that zsh would read a modifier or a subscript after is left as written: ZSH_MODIFIED, #74; `${B}:r` is no modifier). Defence in depth: collectVars already makes a name the line assigns, inherits or sources and reads so unknown (ctx.unknownVars); this keeps the text of one
// reaching substVars by another way from being read as the value.
const SUBST_RE = new RegExp(`\\$\\{(\\w+)\\}|\\$(\\w+)(?!\\w)${ZSH_MODIFIED}`, 'g');
function substVars(text, vars, budget) {
  let t = text;
  for (let pass = 0; pass < 4 && t.includes('$'); pass++) {
    const next = substitute(budget, t, SUBST_RE, (m, a, b) => (Object.hasOwn(vars, a ?? b) ? vars[a ?? b] : m));
    if (next === t) break;
    t = next;
  }
  return t;
}

// Slash-normalised copy of `text` with the user name, same-line variables and every home spelling replaced.
function expandRefs(text, ctx) {
  const t = toPosix(text).replace(USER_RE, ctx.user);
  const e = ctx.unFirm(expandHomeRefs(substVars(t, ctx.vars, ctx.budget), ctx.homePosix));
  // Why: on Windows `D:foo` is relative to the working directory OF THE DRIVE D, which nobody here can know (it is no `D:/foo`, and not the host's directory + `D:foo` either): the word is a path only
  // known at run time, so every check that already refuses or follows one of those applies to it (the `$` marks it for them)
  return drivePaths && DRIVE_RELATIVE.test(e) ? `$DRIVE_RELATIVE_${e.slice(2)}` : e;
}

// #111 (final round): a range `{1..3}` / `{a..e}` / `{01..10..2}` is a brace form too (bash order, zero-padded when an end has a leading zero). Returns { list, over } (at most
// BRACE_MAX words; over: it was cut), or null when the body is no range.
const BRACE_MAX = 64;
function braceRange(body) {
  const out = [];
  let over = false;
  const push = (x) => { if (out.length >= BRACE_MAX) { over = true; return false; } out.push(x); return true; };
  const num = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/.exec(body);
  if (num) {
    const a = Number(num[1]);
    const b = Number(num[2]);
    const step = Math.abs(Number(num[3] ?? 1)) || 1;
    const pad = /^-?0\d/.test(num[1]) || /^-?0\d/.test(num[2]) ? Math.max(num[1].replace('-', '').length, num[2].replace('-', '').length) : 0;
    const dir = a <= b ? 1 : -1;
    for (let n = a; dir > 0 ? n <= b : n >= b; n += dir * step) if (!push((n < 0 ? '-' : '') + String(Math.abs(n)).padStart(pad, '0'))) break;
    return { list: out, over };
  }
  const chr = /^([A-Za-z])\.\.([A-Za-z])(?:\.\.(-?\d+))?$/.exec(body);
  if (!chr) return null;
  const a = chr[1].charCodeAt(0);
  const b = chr[2].charCodeAt(0);
  const step = Math.abs(Number(chr[3] ?? 1)) || 1;
  const dir = a <= b ? 1 : -1;
  for (let n = a; dir > 0 ? n <= b : n >= b; n += dir * step) if (!push(String.fromCharCode(n))) break;
  return { list: out, over };
}

// Expands the first `{a,b}` groups of each word so `~/.claude/{pipeline,settings.json}` shows both paths.
// Above 5,000 characters the expansion is skipped and the scan is marked dynamic (callers fail closed).
// #111 (final round): ranges expand too; an expansion cut by a cap sets ctx.braceOver (rawHitOne fails closed on it while a review folder exists).
function braceExpand(s, ctx) {
  if (!s.includes('{') || !(s.includes(',') || s.includes('..'))) return s;
  if (s.length > 5000) {
    if (ctx.braceChunks === true) return braceExpandChunks(s, ctx);
    ctx.dynamic = true;
    return s;
  }
  let cur = s.replace(/(?<!\$)\{([^{}\s,]+)\}/g, (m, body) => {
    const r = braceRange(body);
    if (!r) return m;
    if (r.over) ctx.braceOver = true;
    return r.list.length > 1 ? `{${r.list.join(',')}}` : r.list[0] ?? '';
  });
  for (let round = 0; round < 4; round++) {
    let changed = false;
    cur = cur.replace(/(\S*?)\{([^{}\s]*,[^{}\s]*)\}(\S*)/g, (_m, pre, body, post) => {
      changed = true;
      return body.split(',').map((x) => pre + x + post).join(' ');
    });
    if (cur.length > 50_000) ctx.braceOver = true;
    if (!changed || cur.length > 50_000) break;
  }
  return cur;
}

// #265 (g): a program's text past 5,000 characters is expanded piece by piece. A brace group holds no whitespace (the expansion above reads only `\S` runs), so the text is cut at whitespace into
// pieces of at most 4,000 characters (a single longer run is cut where it stands: no one word of a program is that long), and each piece costs what a short text costs.
const BRACE_CHUNK = 4000;
const BRACE_GROWTH_CAP = 50_000; // (the cap of one text, braceExpand's, on how much all the pieces together may grow)
function braceExpandChunks(s, ctx) {
  const parts = [];
  let grown = 0;
  for (let from = 0; from < s.length;) {
    let to = Math.min(s.length, from + BRACE_CHUNK);
    if (to < s.length) {
      let k = to;
      while (k > from && !/\s/.test(s[k - 1])) k--;
      if (k > from) to = k;
    }
    const piece = s.slice(from, to);
    // #425 R1-F4: a piece costs up to a quadratic scan (a minified run of lone `{`), so the evaluation deadline is checked per piece (a GuardLimit denies); once the pieces have grown by more than the per-text cap
    // the rest stays as it is and the cut is flagged like a cap hit inside one text (braceOver)
    if (ctx.budget) checkDeadline(ctx.budget);
    if (grown > BRACE_GROWTH_CAP || !piece.includes('{')) parts.push(piece);
    else {
      const out = braceExpand(piece, ctx);
      grown += out.length - piece.length;
      parts.push(out);
    }
    if (grown > BRACE_GROWTH_CAP) ctx.braceOver = true;
    from = to;
  }
  return parts.join('');
}

// One word with unquoted braces -> { list, over }: every expansion (nested, ranges), at most BRACE_MAX of them; over: the cap cut the list.
function expandBraceWord(word) {
  let over = false;
  const go = (t) => {
    for (let p = 0; p < t.length; p++) {
      if (t[p] !== '{' || t[p - 1] === '$') continue;
      let depth = 0;
      let q = -1;
      const commas = [];
      for (let j = p; j < t.length; j++) {
        if (t[j] === '{') depth++;
        else if (t[j] === '}') { if (--depth === 0) { q = j; break; } } else if (t[j] === ',' && depth === 1) commas.push(j);
      }
      if (q < 0) continue;
      let alts;
      if (commas.length) {
        const cuts = [p, ...commas, q];
        alts = cuts.slice(0, -1).map((c, k) => t.slice(c + 1, cuts[k + 1]));
      } else {
        const r = braceRange(t.slice(p + 1, q));
        if (!r) continue;
        if (r.over) over = true;
        alts = r.list;
      }
      const post = go(t.slice(q + 1));
      const out = [];
      for (const a of alts) {
        for (const x of go(a)) {
          for (const y of post) {
            if (out.length >= BRACE_MAX) { over = true; return out; }
            out.push(t.slice(0, p) + x + y);
          }
        }
      }
      return out;
    }
    return [t];
  };
  return { list: go(word), over };
}

// #111 (final round): the expansions of the UNQUOTED brace words of `raw` that can be a destination (a quoted brace is literal). The shell parser expands them too, but
// `cp x .review/{state,y}.json` leaves it only `.review/y.json` as the destination word; this gives back every expansion so each can be judged as a target.
// A braced word followed by a plain word is a source (the destination is the last word, or the -t value), and the words stop at the first redirection / separator.
const BRACE_HIDE = { '{': '', '}': '', ',': '' };
function braceWordsOf(raw) {
  const toks = [];
  let cur = '';
  let q = '';
  let brace = false;
  let any = false;
  const hide = (c) => BRACE_HIDE[c] ?? c;
  const flush = () => {
    if (any) toks.push({ text: cur, brace });
    cur = '';
    brace = false;
    any = false;
  };
  scan: for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (q) {
      if (c === q) q = '';
      else if (q === '"' && c === '\\' && i + 1 < raw.length) cur += hide(raw[++i]);
      else cur += hide(c);
      continue;
    }
    if (c === '\\' && i + 1 < raw.length) { cur += hide(raw[++i]); any = true; continue; }
    if (c === "'" || c === '"') { q = c; any = true; continue; }
    if (/\s/.test(c)) { flush(); continue; }
    if (/[<>|;&]/.test(c)) {
      if (/[<>]/.test(c) && /^\d+$/.test(cur)) { cur = ''; any = false; } // (`2>/dev/null`: the fd number is part of the redirection, not a word)
      break scan;
    }
    if (c === '#' && !any) break scan; // (a comment)
    if (c === '{') brace = true;
    cur += c;
    any = true;
  }
  flush();
  let over = false;
  const words = [];
  toks.forEach((t, k) => {
    if (!t.brace) return;
    const viaT = /^(?:-t|--target-directory=)/.test(t.text) || /^(?:-t|--target-directory)$/.test(toks[k - 1]?.text ?? '');
    // (only a later word known to be non-empty makes it a source: `$E`, `$(…)` or `""` may expand to nothing and leave it the destination)
    if (!viaT && toks.slice(k + 1).some((u) => u.text !== '' && !u.text.startsWith('-') && !/[$`]/.test(u.text))) return;
    const r = expandBraceWord(t.text);
    if (r.over) over = true;
    if (r.list.length > 1 || r.list[0] !== t.text) for (const x of r.list) words.push(x.replace(//g, '{').replace(//g, '}').replace(//g, ','));
  });
  return { words, over };
}

// Several readings of `text` to look for protected paths in: as is, with string glue squashed ('+', ',' and '/'
// between quotes, quotes next to a slash), and brace-expanded.
function refVariants(text, ctx) {
  const v0 = expandRefs(text, ctx);
  const v1 = v0
    .replace(/['"`]\s*\+\s*['"`]/g, '')
    .replace(/['"`]\s*[,/]\s*['"`]/g, '/')
    .replace(/(?<!\s)\s*\/\s*(?=['"`])/g, '/')
    .replace(/\/['"`]+/g, '/')
    .replace(/(?<!['"`])['"`]+\//g, '/'); // (a run of quotes or blanks is read from its start only: from every character it would be quadratic)
  return unique([v0, v1, braceExpand(v0, ctx)]);
}

// A root counts only on a path-segment boundary: `/ship` must not match `/shipping`. The preceding-character
// test lets `-C/path` (a flag with an attached value) through but not `/mnt/home/u/...`.
function rootRegexes(ctx) {
  return ctx.roots.map((r) => new RegExp(`(?:(?<![\\w.~])|(?<=\\s-[A-Za-z]))${escapeRe(r)}(?![\\w.\\-])`, ctx.ci ? 'i' : ''));
}

// An exact ancestor dir (`~/.claude`, `~/.claude/skills`, with or without a trailing slash), not a child of it.
function ancestorRegexes(ctx) {
  return ctx.ancestors.map((a) => new RegExp(`(?:(?<![\\w.~])|(?<=\\s-[A-Za-z]))${escapeRe(a)}/*(?![\\w.\\-/])`, ctx.ci ? 'i' : ''));
}

// The protected files named by their tail (`.claude/settings.json`), whatever lies in front of it.
const SEP = "(?=[ \\t]*[/'\"`,+])[/'\"`,+ \\t]+"; // between pieces of a code-built path: '.claude', 'skills', 'ship'
function suffixBody(sep, bareCodex = '') {
  const end = '(?![\\w.\\-])';
  return `(?:${bareCodex}\\.codex${sep}sessions${end}|\\.claude${sep}(?:settings(?:\\.local)?\\.json${end}|hooks${end}|scripts${end}|pipeline${end}|skills${sep}(?:ship|verify|pipeline-setup)${end}|agents${sep}(?:implementer|verifier|judge|arbiter|arbiter-fix|arbiter-opus|arbiter-opus-fix|substitute-opus|substitute-fable)\\.md${end}))`;
}
// ...preceded by something only known at run time: a variable, a command substitution, a template `${...}`, a call
// result `)`, a `+` or `,` joining pieces, `~user`, `.join(` / `.joinpath(`.
const NONLIT_PREFIX = "(?:[})\\]]|\\$\\w+|~\\w*|[+,][ \\t]*|join(?:path)?\\([ \\t]*)['\"`/]*";
// ...or preceded by a plain relative prefix (`.claude/x`, `../.claude/x`, `sub/.claude/x`), resolved against the directories in play.
const REL_PREFIX = '(?<![\\w$.~/\\\\-])(?:[\\w.\\-]+/+)*';

// (cp #256 R6-F1: the ~/.codex folder itself behind a prefix only known at run time, `cp -R /tmp/forged/. "$(echo ~)/.codex"`; a relative one is judged by the resolved-path checks)
const CODEX_DIR = '\\.codex/*(?![\\w.\\-/])|';
// (cp #256 R6-F1 hardening: the same path spelled with `.`, `//` or `x/..` segments, `$H/./.codex`, `$H/.codex/.`, `$H/.codex/x/..`: collapsed here, so the matchers do not list spellings)
// (a single pass over each path-like run: a segment stack, so any nesting depth collapses in linear time)
function collapseRun(run) {
  if (!run.includes('/')) return run;
  const abs = run.startsWith('/');
  const segs = run.split('/');
  const trail = segs.length > 1 && segs[segs.length - 1] === '';
  const out = [];
  let base = 0; // a relative run's first segment is the unresolved base (`$H`, `.`, `x`): never dropped or popped
  for (let k = 0; k < segs.length; k++) {
    const seg = segs[k];
    if (!abs && k === 0) { out.push(seg); base = 1; continue; }
    if (seg === '' || seg === '.') continue;
    if (seg === '..' && out.length > base && out[out.length - 1] !== '..') { out.pop(); continue; }
    out.push(seg);
  }
  const body = out.join('/');
  if (abs) return '/' + body + (trail && body ? '/' : '');
  return body + (trail && !body.endsWith('/') ? '/' : '');
}
function collapseDots(text) {
  return text.replace(/[^\s'"`;|&()]+/g, collapseRun);
}
const sensitive = (text) => SENSITIVE_WORDS.test(text) || SENSITIVE_WORDS.test(collapseDots(text));
function suffixRegexes(ci) {
  const flags = ci ? 'i' : '';
  return {
    nonlit: new RegExp(NONLIT_PREFIX + suffixBody(SEP, CODEX_DIR), flags),
    rel: new RegExp(REL_PREFIX + suffixBody('/+'), `g${flags}`),
  };
}

// One path segment of a glob as a regexp (`*` and `?` stay inside the segment).
function segmentRe(seg, ci) {
  const re = globToRe(seg.replace(/\*\*/g, '*'), ci);
  return re;
}

// Could glob `g` (an absolute, normalised path with wildcards) match `root` or something inside it? Segment by segment:
// the first root.length segments of the glob must match the root's, and anything may follow. `**` matches any depth.
function globReaches(g, root, ci) {
  const gs = g.split('/');
  const rs = root.split('/');
  for (let i = 0; i < rs.length; i++) {
    if (i >= gs.length) return false; // shorter than the root: it can only match a directory above it (checked separately)
    if (isDeepSeg(gs[i])) return true;
    if (gs[i] === rs[i]) continue;
    if (!/[*?[]/.test(gs[i])) { if (ci ? gs[i].toLowerCase() !== rs[i].toLowerCase() : true) return false; continue; }
    if (!segmentRe(gs[i], ci).test(rs[i])) return false; // (an unreadable segment matches anything: it may reach)
  }
  return true;
}

// R5-B2 / R5-F3 (#288): ONE reader of a glob's bracket expression, shared by globToRe, globMeets and every other reader. Round 4 built a JS character class from the bracket's text and each
// round found a bracket the JS class reads differently (`[[:alpha:]]`, `[]u]`, `[!]x]`). Now every bracket expression stands for any one character, and only the END of it is read, the way the shell
// does: a `]` right after `[`, `[!` or `[^` is a member; `[:…:]`, `[=…=]` and `[.….]` inside are skipped as a unit; a bracket that never closes is a literal `[`.
// -> the index of the closing `]`, -1 (a literal `[`), or -2 (the work budget is spent: the word is too tangled to read, callers fail closed). The budget keeps a word of nested `[:` linear.
const bracketBudget = (g) => ({ n: 8 * g.length + 1000, last: g.lastIndexOf(']') });
function bracketEnd(g, i, budget) {
  if (i > budget.last) return -1; // (no `]` after it at all: the common unterminated case costs nothing)
  let j = i + 1;
  if (g[j] === '!' || g[j] === '^') j++;
  if (g[j] === ']') j++;
  while (j < g.length) {
    if (--budget.n < 0) return -2;
    const c = g[j];
    if (c === ']') return j;
    if (c === '[' && (g[j + 1] === ':' || g[j + 1] === '=' || g[j + 1] === '.')) {
      const k = g.indexOf(`${g[j + 1]}]`, j + 2);
      if (k >= 0) { budget.n -= k - j; j = k + 2; continue; }
    }
    j++;
  }
  return -1;
}
// -> the glob's elements: { k: 'c', c } a character, { k: '?' } one character, { k: '*', deep } any run; a bracket expression is '?' (see above). null: too tangled to read.
// R7-S1: a segment of two or more stars and nothing else (`**`, zsh's `***`, any longer run) stands for any number of directories, zero included
const isDeepSeg = (seg) => seg.length >= 2 && seg.replaceAll('*', '') === '';
function globElements(g) {
  const out = [];
  const budget = bracketBudget(g);
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') { // (R7-S1: a run of stars is ONE element, deep when it holds two or more: `***…` of any length costs one position, not one per star)
      let j = i;
      while (g[j + 1] === '*') j++;
      out.push({ k: '*', deep: j > i });
      i = j;
    } else if (c === '?') out.push({ k: '?' });
    else if (c === '[') {
      const j = bracketEnd(g, i, budget);
      if (j === -2) return null;
      if (j < 0) out.push({ k: 'c', c }); else { out.push({ k: '?' }); i = j; }
    } else out.push({ k: 'c', c });
  }
  return out;
}
// R6-F1 (#288): a matcher with a `test(string)` like a RegExp, but NOT a RegExp. The pattern `/**?**?…Z` as a regular expression (`.*[^/].*[^/]…`) backtracks over every split of the string: ten pairs took 12 s, and
// a hook that outlasts its timeout fails open. This one keeps the set of pattern positions the text read so far can have reached (the usual NFA walk): O(text × pattern), whatever the pattern. A deep `*` also matches a newline.
// R7-S1: a pattern that cannot be read (too tangled, or more than 20000 elements once the runs of `*` are one) is not null any more: it is a matcher that matches EVERYTHING, with `unreadable` set. A caller that
// forgot to ask can only fail closed (a hit); round 6 returned null, and `segmentRe(…)?.test(…)`, `!!re && …` and `!re || !re.test(…)` each read it as "no match" -- a long glob stepped past three checks.
const UNREADABLE = Object.freeze({ unreadable: true, test: () => true });
function globToRe(g, ci) {
  const els = globElements(g);
  if (els === null || els.length > 20000) return UNREADABLE;
  const n = els.length;
  // R7-F3: the pattern and the text are folded the same way, one code unit at a time, and a unit whose lower case is not one unit (`İ` is two) stays as it is: the final-sigma rule and the
  // two-unit results of whole-string folding differ from the per-unit ones, and a home like /Users/ΝΙΚΟΣ or C:/Users/İbrahim then matched nothing
  const fold1 = (u) => { const l = u.toLowerCase(); return l.length === u.length ? l : u; };
  const fold = (c) => (ci ? Array.from({ length: c.length }, (_, k) => fold1(c[k])).join('') : c);
  const lits = els.map((e) => (e.k === 'c' ? fold(e.c) : null));
  const settle = (at) => { for (let j = 0; j < n; j++) if (at[j] && els[j].k === '*') at[j + 1] = 1; return at; }; // (a `*` may match nothing)
  return {
    test(str) {
      const s = fold(String(str));
      let cur = settle(Uint8Array.from({ length: n + 1 }, (_, j) => (j === 0 ? 1 : 0)));
      for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        const next = new Uint8Array(n + 1);
        let any = false;
        for (let j = 0; j < n; j++) {
          if (!cur[j]) continue;
          const e = els[j];
          if (e.k === '*') { if (e.deep || ch !== '/') { next[j] = 1; any = true; } } else if (e.k === '?' ? ch !== '/' : lits[j] === ch) { next[j + 1] = 1; any = true; }
        }
        if (!any) return false;
        cur = settle(next);
      }
      return cur[n] === 1;
    },
  };
}

// Every protected root plus the directories between it and the home directory, for globs like `~/.claude/*`.
function rootsAndAncestors(ctx) {
  const out = new Set();
  for (const r of ctx.lexRoots) {
    let p = r;
    while (p.length > ctx.homePosix.length && p !== pathsFor().dirname(p)) { out.add(p); p = pathsFor().dirname(p); }
  }
  return [...out];
}

// A program word with its unmatched `${` openers made literal (a JS template split at a space: `${o?.pid`, which the shell model cannot end); a balanced `${…}` keeps its readings
function balancedOpeners(w) {
  const open = [];
  for (let i = 0; i < w.length; i++) {
    if (w[i] === '$' && w[i + 1] === '{') { open.push(i); i++; } else if (w[i] === '}') open.pop();
  }
  let out = w;
  for (const i of open.reverse()) out = out.slice(0, i) + out.slice(i + 1);
  return out;
}
// `$PWD` / `${PWD}` at the head of a word: the folder the command runs in (one the line sets is filled in before this is asked)
const PWD_HEAD = /^\$(?:PWD|\{PWD\})(?=\/|$)/;
// #1865: its other spellings at the head of a word. PWD is always set, so `${PWD:-x}` / `${PWD-x}` is its value, and `${PWD%/}` names the same folder; a plain `$(pwd)` / backtick pwd is the shell's folder whatever PWD holds
const PWD_PARAM = /^\$\{PWD(?::?-[^{}]*|%\/)\}/;
const PWD_COMMAND = /^(?:\$\(\s*pwd(?:\s+-[LP])?\s*\)|`\s*pwd(?:\s+-[LP])?\s*`)/;
// expandRefs of the word, with any of those spellings at its head written `$PWD` for PWD_HEAD (`e`: expandRefs(w), where the caller has it)
const pwdSpelled = (w, ctx, e = expandRefs(w, ctx)) => (PWD_PARAM.test(w) ? expandRefs(w.replace(PWD_PARAM, () => '${PWD}'), ctx) : e.replace(PWD_COMMAND, () => '$PWD'));

function makeMatchers(ctx) {
  // The readings of a word to look for a protected path in: its own defaults / alternatives (paramReadings: too many of them is a hit) and the words a name it reads may hold (readingsOf). A word an
  // assignment holds that the scan cannot work out (or that holds a `$`) is no hit here: collectVars makes the name a run-time variable, and a write through one is refused as such.
  const hitReadings = (word) => {
    const own = paramReadings(word);
    if (!ctx.assigned?.size) return own;
    // Why (#81 Codex R1-B2): readingsOf cuts its list at MAX_READINGS and says so in `cut`: readings that are missing could be the protected path, so too many is a hit like too many own readings.
    // (`over` alone is NOT a hit here: it also marks an assigned word the scan cannot work out, which collectVars handles as a run-time variable, see above.)
    const rs = readingsOf(word, ctx.assigned);
    // (`own.over` is Defensive (mutation check): losing it is still caught by the redirect loop, which judges the target as written (rawHitOne on the unexpanded text) too.)
    return Object.defineProperty([...rs], 'over', { value: own.over === true || rs.cut === true, enumerable: false });
  };
  const rootRes = rootRegexes(ctx);
  const ancRes = ancestorRegexes(ctx);
  const suffix = suffixRegexes(ctx.ci);
  const ancestors = rootsAndAncestors(ctx);
  const reviewText = new RegExp(reviewTextBody(SEP), ctx.ci ? 'i' : '');
  const transcriptText = new RegExp(TRANSCRIPT_TEXT_SRC, ctx.ci ? 'i' : '');
  // R2-F1: the same for each config dir ($CLAUDE_CONFIG_DIR, as given and as resolved), whatever it is called: a transcript named in program text (python -c, node -e, a heredoc
  // body). On a path boundary, as rootRegexes do it. (The dir alone, or a project folder, is not text that names a transcript: for `.claude` neither is.)
  const rootTranscriptText = ctx.transcriptRoots.map((r) => new RegExp(`(?:(?<![\\w.~])|(?<=\\s-[A-Za-z]))${escapeRe(r)}/projects/[^\\s'"]*\\.jsonl(?![\\w.\\-])`, ctx.ci ? 'i' : ''));
  // A glob that can match a repo's review folder or a protected file in it (REVIEW_FILE_SRC), wherever it is: a segment that can be
  // `.review`, then the end (the folder itself) or a segment that can be one of the protected names. `**` can stand for the folder and
  // for a round folder, so anything after it counts. A wildcard reaches a dot name only with DOT_GLOB on the line.
  // Can this glob segment stand for `name`? (`**` and a wildcard reach a dot name only with DOT_GLOB on the line)
  const can = (seg, name) => {
    if (isDeepSeg(seg)) return ctx.dotGlob === true || !name.startsWith('.');
    if (!/[*?[]/.test(seg)) return ctx.ci ? seg.toLowerCase() === name.toLowerCase() : seg === name;
    if (name.startsWith('.') && !seg.startsWith('.') && ctx.dotGlob !== true) return false;
    return segmentRe(seg, ctx.ci).test(name);
  };
  const reviewGlob = (g) => withoutQualifier(g).some(reviewGlobOf);
  const reviewGlobOf = (g) => {
    // (a trailing zsh glob qualifier, `*/state.json(D)`, is not part of the last name: the glob is read with and without it, which can only widen the match)
    const segs = g.split('/');
    for (let i = 0; i < segs.length; i++) {
      if (!can(segs[i], '.review')) continue;
      const rest = segs.slice(i + 1).filter((s) => s !== '');
      if (rest.length === 0 || isDeepSeg(segs[i]) || isDeepSeg(rest[0])) return true;
      // (Codex R1: comparing the next name with REVIEW_SAMPLES let `.rev*/round-2/codex.json` and `.rev*/staging-smoke.json` through. A
      // literal name is judged by the protected pattern itself; a wildcard one in a review folder may be any protected file: refused.)
      if (/[*?[]/.test(rest[0]) || reviewName.test(`.review/${rest[0]}`)) return true;
    }
    return false;
  };
  const reviewName = new RegExp(REVIEW_FILE_SRC, ctx.ci ? 'i' : '');
  // #128 (R1-F1, as reviewGlob reads `.review`): a glob that can name a transcript or a folder that holds them. A segment that can start a name
  // with `.claude` (`.claud?`, `.cl*`, `.[c]laude`, `.claude-e*`), then one that can be `projects`, then either nothing more or a project (a folder)
  // or a last name that ends in .jsonl or is a wildcard with no literal other extension (`*.md` cannot be one); a path through a memory folder cannot be one.
  // (`cp x GLOB/notes.md` is also judged as GLOB/notes.md/x, a file in a folder: a literal last name is no transcript there)
  // (R1-B2: `$CLAUDE_CONFIG_DIR/projects` reached by a glob is judged the same way)
  // (R2-B2: can the segment stand for ANY name that starts with `.claude`, not for two sample names? A glob matches such a name exactly when some token-prefix of it
  // matches `.claude` whole -- what follows is then the free tail of the name -- so each cut of the segment is read as a glob of its own with segmentRe (a cut inside a
  // [class] reads as a literal "[" and matches nothing: harmless, the cut after the class is tried too). `.claud?-eaglewatch` is cut at `.claud?`, `.?laude-e*` at `.?laude`.)
  const CLAUDE = '.claude';
  const claudeSeg = (seg) => {
    if (!/[*?[]/.test(seg)) return /^\.claude/i.test(seg);
    if (!seg.startsWith('.') && ctx.dotGlob !== true) return false; // (a wildcard reaches a dot name only with DOT_GLOB, as in can())
    if (isDeepSeg(seg)) return true;
    // (R3-F1: one regex per cut grows quadratically with the segment, and a hook that outlasts its timeout fails open: a segment this long is read as a hit, as a wildcard
    // segment is that nothing could tell from .claude. No folder has a real name this long.)
    if (seg.length > 256) return true;
    for (let i = 1; i <= seg.length; i++) if (segmentRe(seg.slice(0, i), ctx.ci).test(CLAUDE)) return true;
    return false;
  };
  const transcriptTail = (rest) => {
    const last = rest[rest.length - 1] ?? '';
    if (rest.length <= 1) return rest.length === 0 || last.endsWith('.jsonl') || !/\.[A-Za-z0-9]+$/.test(last); // (projects/ itself, or a project folder)
    if (rest.slice(0, -1).includes('memory')) return false;
    if (last.endsWith('.jsonl') || (/[*?[]/.test(last) && !/\.[A-Za-z0-9]+$/.test(last))) return true;
    // (R5-F1: as TRANSCRIPT_BELOW reads the literal path -- a project, then folders whose names have no dot, never the project's memory/ -- so the same folder reached through a wildcard root or
    // projects segment is refused too. `cp x GLOB/notes.md` is judged as GLOB/notes.md/x: a dot name on the way is a file, no folder.)
    return (/[*?[]/.test(rest[0]) || /^(?:-|[A-Za-z]--)/.test(rest[0])) && rest.slice(1).every((seg) => !seg.includes('.')) && !(rest.length === 2 && last === 'memory');
  };
  const transcriptGlob = (g) => withoutQualifier(g).some(transcriptGlobOf);
  const transcriptGlobOf = (g) => {
    const segs = g.split('/');
    for (let i = 0; i + 1 < segs.length; i++) {
      if (claudeSeg(segs[i]) && can(segs[i + 1], 'projects') && transcriptTail(segs.slice(i + 2).filter((s) => s !== ''))) return true;
    }
    return ctx.transcriptRoots.some((r) => globReaches(g, `${r}/projects`, ctx.ci) && transcriptTail(segs.slice(r.split('/').length + 1).filter((s) => s !== '')));
  };

  // R3-B1: can the glob `g` stand for a config dir ITSELF (a transcript root: `$CLAUDE_CONFIG_DIR`, or a `.claude*` folder directly under the home)? The literal forms are refused as
  // a place to extract or copy into (hitTranscriptDir / hitTranscriptBelow); a wildcard spelling of the same folder (`-C ~/claude-confi?`, `rsync x/ ~/.claud?-eaglewatch/`) is the same folder
  // once the shell expands it, and transcriptGlob above only sees globs that reach projects/ below one.
  const configDirGlob = (g) => withoutQualifier(g).some(configDirGlobOf);
  const configDirGlobOf = (g) => {
    const gp = trimSlashes(g); // (R4-B2: before both the pattern test and the split at the last slash, which would land inside `(/)`)
    const re = globToRe(gp, ctx.ci);
    if (re.unreadable || ctx.transcriptRoots.some((r) => re.test(trimSlashes(r)))) return true;
    const at = gp.lastIndexOf('/');
    const last = gp.slice(at + 1);
    const parent = gp.slice(0, at);
    if (!last || !claudeSeg(last) || (!/[*?[]/.test(last) && new RegExp(HOME_CONFIG_DIR_RE.source, 'i').test(last) === false)) return false;
    return unique([ctx.homePosix, ctx.homePosix && realResolve(ctx.homePosix, ctx.api)]).filter(Boolean).some((h) => parent.split('/').length === h.split('/').length && globReaches(parent, h, ctx.ci));
  };

  // R3-F2: program text names the folder through the environment instead of a path (`os.environ['CLAUDE_CONFIG_DIR']+'/projects/-repo/a.jsonl'`, `process.env.CLAUDE_CONFIG_DIR` in node -e,
  // os.getenv, a heredoc body): the variable together with a projects/ … .jsonl tail is a transcript reference, whatever joins them (fail closed: the pieces may be built at run time).
  // The variable alone, or with a projects/ path that is no .jsonl, is not.
  // (R4-B1 / R4-F1: no slash requirement -- os.path.join(env['CLAUDE_CONFIG_DIR'],'projects','-repo','a.jsonl'), pathlib's /, node's path.join, and a literal or .claude root joined the same way have no
  // contiguous <root>/projects/. A config root (the variable, a configured root on a path boundary, a .claude* name), a projects word and a .jsonl word anywhere in the text are a transcript
  // reference; the cost is a false positive on a program that merely mentions all three. Any one missing, or a projects/ path that is no .jsonl, stays open.)
  const rootWordText = ctx.transcriptRoots.map((r) => new RegExp(`(?:(?<![\\w.~])|(?<=\\s-[A-Za-z]))${escapeRe(r)}(?![\\w.\\-])`, ctx.ci ? 'i' : ''));
  // (R5-B1 / R6-B1 / R6-F1 / R7-B1 / R7-F2, one rule for PROGRAM TEXT (it has a call or an index: a parenthesis or bracket)): a program can write, copy, extract, link, remove or rename a whole
  // transcript FOLDER, or the config root itself, without naming a .jsonl or a projects folder (shutil.copytree(src, os.environ['CLAUDE_CONFIG_DIR']), tar's extract into the root, os.link,
  // os.open + sendfile, print(file=open(p, **{'mode':'w'})), dd, a walk up from a memory path). No list of write verbs can keep up with that (owner-approved simplification), so program text that
  // NAMES a config root is a transcript reference whatever it does, read or write, and a memory path in the text excuses nothing. A plain shell path word has no parenthesis: the shell rules
  // (hitTranscriptDir / hitTranscriptBelow, which keep projects/<proj>/memory writable) judge it. Not judged here: the pipeline's own installed files (judgeScriptFile). A root renamed or
  // obfuscated in the program text (a name built at run time) is a known residual, tracked in issue #154. A .claude* name counts as the HOME's folder, not a repo's own .claude/
  // (a write to /repo/.claude/settings.local.json stays open): the home path in front of it (~ and $HOME are expanded already), or the bare name quoted as a join piece ('.claude', '/.claude',
  // '.claude/projects/-repo') in a text that does a real home lookup (R7-F3: expanduser, homedir, Path.home, 'HOME' / $HOME, a leading ~ -- not the word "home" in a /home/u/repo path).)
  const homeClaudeRes = unique([ctx.homePosix, ctx.homePosix && realResolve(ctx.homePosix, ctx.api)]).filter((h) => h && h !== '/')
    .map((h) => new RegExp(`(?<![\\w.~])${escapeRe(h)}/\\.claude[\\w\\-]*(?![\\w.\\-])`, ctx.ci ? 'i' : ''));
  const HOME_LOOKUP = /\bHOME\b|\bUSERPROFILE\b|expanduser|homedir|Path\.home|Dir\.home|(?<![\w.\-])~(?=[/'"`\s)\]])/; // (case-sensitive: HOME is the variable, home is a path word)
  // (a quoted piece with an optional path tail, or the same glued by refVariants to a call/slash with no quote: Path.home()/.claude/projects/-repo)
  const HOME_CLAUDE_PIECE = /['"`]\/?\.claude[\w\-]*(?:\/|['"`])|(?<=[)\]\s])\/\.claude[\w\-]*\//i;
  const homeClaudeText = (v) => homeClaudeRes.some((re) => re.test(v)) || (HOME_CLAUDE_PIECE.test(v) && HOME_LOOKUP.test(v));
  const envTranscriptText = (v) => {
    const call = /[()[\]]/.test(v);
    if (call && (v.includes('CLAUDE_CONFIG_DIR') || rootWordText.some((re) => re.test(v)) || homeClaudeText(v))) return true;
    if (!/(?<![\w])projects(?![\w])/i.test(v) || !/\.jsonl(?![\w])/i.test(v)) return false;
    return v.includes('CLAUDE_CONFIG_DIR') || /(?<![\w.\-])\.claude/i.test(v) || rootWordText.some((re) => re.test(v));
  };

  // Is a protected file named in `text`? By absolute path (in any of its spellings), by a tail with an unknown
  // prefix, or by a relative tail that lands in a protected root from one of `dirs`.
  // (program: the text of a program in another language, where most `${…}` are no shell defaults (JS template literals overflow the readings of the whole text):
  // then each whitespace-free word is read on its own, as a path cannot span a space; a word whose readings overflow is still a hit)
  const rawHit = (text, dirs, program = false) => {
    if (!text) return false;
    // Why: `${V:-~/.claude}/settings.json` is the protected file whenever V is unset or empty, so every reading of a default / alternative word is judged
    // (#81 t8b: and every word a NAME may hold whose assignment holds an operator or is an array, `F=ok; D=${F/ok/.claude}; echo x > ~/$D/settings.json`: readingsOf, as for a script name)
    // Defensive (mutation check): reading only paramReadings here is still caught by pathHit, which reads the assigned words for the same target.
    const rs = hitReadings(String(text));
    if (rs.over) {
      if (!program) return true;
      for (const w of String(text).split(/\s+/)) {
        if (!w.includes('${')) continue;
        const wr = paramReadings(balancedOpeners(w));
        if (wr.over || wr.some((r) => rawHitOne(r, dirs))) return true;
      }
      return rawHitOne(text, dirs);
    }
    return rawHitOne(text, dirs) || rs.some((r) => rawHitOne(r, dirs));
  };
  // #111: a path-like word of `text` that is another name for the cwd's review folder (or a protected file in it, or anything in a round):
  // a program given such a path, or one that chdirs there, writes a protected file the text never names. Relative words are resolved
  // against every directory the line may be in (the cwd and each cd target, outside the checkout too: `cd $T && cp x alias/state.json`,
  // `cd $T && node -e "process.chdir('alias'); …"`). The directories are the line's own (see collectDirs) and every stat is
  // cached per evaluation, so this stays cheap; with no review folder nothing is looked up at all.
  // A text over either cap (its length, or its distinct words times the directories) is not scanned word by word: with a review folder
  // present it counts as a hit (fail closed; without one nothing can be reached).
  // (the second pattern keeps `,` and `=`: a link may be named `a,b` or `a=b`; the first stays for `VAR=path` and `a,path` glue, so both readings are candidates)
  const ALIAS_WORD = /[^\s'"`;|&<>(){}[\],=*?$]+/g;
  const ALIAS_WORD_WIDE = /[^\s'"`;|&<>(){}[\]*?$]+/g;
  const aliasInText = (v, dirs) => {
    if (!ctx.hasReviewDir()) return false; // (no review folder: nothing below can match, see hitReviewInode)
    if (v.length > MAX_ALIAS_TEXT) { ctx.aliasLimit = true; return true; } // (a refusal from a cap says so: ctx.aliasLimit, read by judgeFoundScript)
    const where = dirs?.length ? dirs : [ctx.cwd];
    const words = new Set([...(v.match(ALIAS_WORD) ?? []), ...(v.match(ALIAS_WORD_WIDE) ?? [])]);
    if (words.size * where.length > MAX_ALIAS_LOOKUPS) { ctx.aliasLimit = true; return true; }
    let seen = 0;
    for (const word of words) {
      if ((++seen & 511) === 0 && ctx.budget) checkDeadline(ctx.budget); // (a long text is scanned up to the evaluation's deadline, then the check fails closed)
      if (!/[A-Za-z0-9]/.test(word)) continue;
      const e = word === '~' || word.startsWith('~/') ? pathsFor().join(ctx.homePosix, word.slice(1)) : word;
      for (const d of isAbs(e) ? [''] : where) {
        if (ctx.hitReviewInode(isAbs(e) ? pathsFor().normalize(e) : pathsFor().join(d, e), true)) return true;
        // (#111 final round: `link/../state.json` -- after a link, `..` is the PHYSICAL parent of what the link points to, which the lexical join above has already dropped)
        if (/(?:^|\/)\.\.(?:\/|$)/.test(e)) { const phys = physicalDots(isAbs(e) ? e : `${d}/${e}`, ctx.api); if (phys !== null && ctx.hitReviewInode(phys, true)) return true; }
      }
    }
    return false;
  };
  const rawHitOne = (text, dirs) => {
    for (const v of refVariants(String(text), ctx)) {
      if (ctx.braceOver === true && ctx.hasReviewDir()) return true; // (#111: a brace expansion cut by its cap may hide a protected name; fail closed with a review folder)
      if (rootRes.some((re) => re.test(v))) return true;
      if (reviewText.test(v)) return true; // (a repo's review state: protected wherever it is, so the name alone is the reference)
      if (transcriptText.test(v) || rootTranscriptText.some((re) => re.test(v)) || envTranscriptText(v)) return true; // (#128: a session transcript, in any config dir; R2-F1: also under $CLAUDE_CONFIG_DIR)
      if (aliasInText(v, dirs)) return true;
      const lv = ctx.ci ? v.toLowerCase() : v;
      if (!lv.includes('.claude') && !lv.includes('.codex')) continue;
      if (suffix.nonlit.test(v)) return true;
      const cv = collapseDots(v);
      if (cv !== v && suffix.nonlit.test(cv)) return true;
      if (dirs) {
        suffix.rel.lastIndex = 0;
        for (const mm of v.matchAll(suffix.rel)) for (const d of dirs) if (ctx.hit(pathsFor().join(d, mm[0]))) return true;
      }
    }
    return false;
  };

  // An ancestor dir named exactly in a Windows-style command (backslashes are lost from argv, so read the raw text).
  const ancestorRaw = (text) => !!text && refVariants(String(text), ctx).some((v) => ancRes.some((re) => re.test(v)));

  // (`named: false`, #1710: a reading that exists only because a folder is a link. In the cwd's OWN review folder, and only there, hitReviewGlob judges by the entries really matched (#111), so the `.review` spelling rule is
  // left to it; in any other folder, a sibling checkout's `.review` included, the rule applies to the resolved reading as to the folder spelled out.)
  const globHit = (g, named = true) => {
    const star = g.search(/[*?[]/);
    const lit = g.slice(0, g.lastIndexOf('/', star) + 1) || '/';
    if (ctx.hit(lit)) return true;
    if (((named || !isInside(lit, realOf(pathsFor().join(ctx.cwd, '.review')), ctx.platform)) && reviewGlob(g)) || transcriptGlob(g) || configDirGlob(g)) return true;
    if (ctx.hitReviewGlob(g)) return true; // (#111: the same glob through another name for the review folder)
    // a glob that can match a protected root or anything inside one (~/.claude/skills/*/SKILL.md, ~/.c*/pipeline/x) ...
    if (ctx.roots.some((r) => globReaches(g, r, ctx.ci))) return true;
    // ... or a directory that holds them (~/.cla*, ~/.claude/*)
    const re = globToRe(g, ctx.ci);
    return re.unreadable === true || ancestors.some((a) => re.test(a));
  };

  const holderGlob = (g) => { const re = globToRe(g, ctx.ci); return re.unreadable === true || ctx.holders.some((a) => re.test(a)); };

  // A word that, resolved against any directory the command line has been in, lands inside a protected root (or is
  // exactly an ancestor dir when `withAncestors`). Catches what the textual scan cannot: `..` segments and relative
  // paths after `cd`.
  const realMemoPath = new Map(); // (R6-F4: the real reading of an absolute word, once per word)
  const realOf = (p) => {
    let rl = realMemoPath.get(p);
    if (rl === undefined) { checkDeadline(ctx.budget); rl = realResolve(p, ctx.api, 0, ctx.budget); realMemoPath.set(p, rl); } // (#1033: the clock is read before each lookup of a word)
    return rl;
  };
  // #1710: a wildcard path has no real location of its own: the folder before its first wildcard segment is resolved and the rest joined back on. The literal reading stays too (a real folder may be named `a[1]`, and be a link).
  const realReadings = (p) => {
    const star = p.search(/[*?[]/);
    if (star < 0) return [realOf(p)];
    const cut = p.lastIndexOf('/', star);
    let dir = p.slice(0, cut) || '/';
    if (/^[A-Za-z]:$/.test(dir)) dir += '/';
    return [pathsFor().join(realOf(dir), p.slice(cut + 1)), realOf(p)];
  };
  // #1743: a wildcard may itself match a link (`lin*/.setup/x`, `scrip?-link`), so each entry on disk that a wildcard segment matches is read as the exact path would be. `raw` is absolute and NOT
  // normalised: `..` after a matched link is the physical parent. -> [reading, viaLink] for the readings that went through a link (they differ from the lexical path) or through a wildcard that matched `.` / `..` on the way
  // (`viaLink` false: judged as the folder spelled out; a `..` matched as the LAST name counts only for a word written `into`, a copy or move destination), or null past a cap / for an unreadable pattern
  // (the caller fails closed). Caps as hitReviewGlob, except inside a `**` descent: there an allowance that runs out stops the walk and what it collected is judged, so a link further on than that may not be seen (see `below`).
  // `**` is read as `*` (that first listing keeps the cap) and as any depth of folders (below). Residuals: a link met by `**` itself is matched as by `*` but not descended (bash globstar and zsh `**` do not
  // follow it; zsh `***` does, and is refused); a dot folder is descended only when the line can switch dot matching on; a `..` written after a wildcard is applied only along entries that exist; below a folder
  // that cannot be listed only a written name next is followed; zsh forms globToRe does not
  // model (`(a|b)`, a qualifier before the last name).
  const MAX_LINK_GLOB = 4000;
  const MAX_DEEP_GLOB = 8000;
  const MAX_FIRST_GLOB = 100000; // (shared evenly between the first-level entries of a `**` that are walked, so a wide folder of big ones stays well inside the guard's time budget)
  const MIN_FIRST_GLOB = 250; // (... and no first-level entry gets less than this)
  const linkGlobMemo = new Map();
  const listings = new Map(); // (a folder is listed once: a descent's walk into it, and each further `**` word of the command, ask again)
  const linkGlobReadings = (raw, into) => {
    const memoKey = `${into ? '>' : ''}${raw}`;
    if (linkGlobMemo.has(memoKey)) return linkGlobMemo.get(memoKey);
    const P = pathsFor();
    const readings = new Map(); // reading -> it came through a link
    const note = (p, viaLink) => readings.set(p, viaLink && (readings.get(p) ?? true));
    let work = 0;
    let deepWork = 0; // what the `**` descents of one reading of this word have looked at
    let inDeep = 0; // > 0 while inside one
    let capped = false; // (#1785: this word was given up on an ENTRY cap, MAX_LINK_GLOB)
    const giveUp = () => (capped = true);
    // one more entry to look at. -> true: the allowance is spent (inside a descent: stop there; elsewhere: fail closed)
    const spent = () => (inDeep ? ++deepWork > MAX_DEEP_GLOB : ++work > MAX_LINK_GLOB);
    const listed = (p) => { checkDeadline(ctx.budget); if (!listings.has(p)) listings.set(p, ctx.linkReadDir(p)); return listings.get(p); };
    const isLink = (p) => { checkDeadline(ctx.budget); try { const l = ctx.api.readlink(p); return typeof l === 'string' && l !== ''; } catch { return false; } };
    // `**`: the rest is judged in every folder reached through real folders only. A queue, so the depth of the tree is no recursion depth and the nearest levels are looked at first. In each folder the links are
    // judged first, then the real folders, the smallest listing first: below the first level that decides what the shared allowance reaches, at the first level only the order of the descent.
    // Each first-level entry (of the folder `**` starts in, at most MAX_LINK_GLOB of them), link or real folder, has an allowance of its own for the rest of the word, which no sibling can use up: MAX_DEEP_GLOB
    // entries, less where many are walked (MAX_FIRST_GLOB / the links and folders among them, never under MIN_FIRST_GLOB). Everything deeper shares one allowance of MAX_DEEP_GLOB entries sorted or matched (sorting the
    // first level counts against it, the first-level walks do not). Running out stops and judges what was collected: a checkout with node_modules is no reason to refuse. NOT checked then:
    //   - within one first-level entry, what a wildcard of the rest matches past that entry's allowance (only the word with the wildcard kept is judged): a link there, a linked file included, is not seen;
    //   - deeper, the same for what is past the shared allowance; in the folder where it ran out only the entries already sorted are judged, and no further folder is opened.
    const below = (top, topLex, topNames, after, depth, dotted) => {
      const queue = [[top, topLex, topNames]];
      // a failed listing is a plain file, or a folder that may be entered but not listed (search permission only): a name written out next is still reached in the latter
      const next = after.find((x) => x !== '' && x !== '.');
      const named = next === undefined || /[*?[]/.test(next) ? null : next;
      inDeep++;
      for (let q = 0; q < queue.length; q++) {
        const first = q === 0 && inDeep === 1; // (only this listing is known to be capped at MAX_LINK_GLOB: a `**` inside a descent lists without that cap, and stays on the allowance)
        if (!first && deepWork > MAX_DEEP_GLOB) break;
        const [dir, text, names] = queue[q];
        if (!Array.isArray(names)) return true;
        const links = []; // [name, path]
        const folders = []; // [name, path, listing (null: cannot be listed, but holds the next written name)]
        for (const e of names) {
          if (spent() && !first) break;
          const child = P.join(dir, e);
          if (isLink(child)) { links.push([e, child]); continue; }
          const inside = listed(child);
          if (inside !== null || (named !== null && ctx.api.lexists(`${child}/${named}`))) folders.push([e, child, inside]); // (else nothing to judge below it)
        }
        folders.sort((a, b) => (a[2]?.length ?? 0) - (b[2]?.length ?? 0));
        const own = first ? Math.max(MIN_FIRST_GLOB, Math.min(MAX_DEEP_GLOB, Math.floor(MAX_FIRST_GLOB / (links.length + folders.length || 1)))) : 0;
        for (const [e, child, inside] of [...links, ...folders]) {
          if (inside !== undefined) realMemoPath.set(child, child); // (an entry of a real folder that is no link is where it says: no lookup per folder)
          const shared = deepWork;
          if (first) deepWork = MAX_DEEP_GLOB - own; // (R4-B1: `own` entries for this walk, whatever its siblings held)
          const giveUp = walk(child, P.join(text, e), after, depth + 1, dotted);
          if (first) deepWork = shared; // (nor does it eat into the allowance of the descent below)
          if (giveUp) return true;
          if (inside !== undefined && inside !== null && (ctx.dotGlob === true || !e.startsWith('.'))) queue.push([child, P.join(text, e), inside]);
        }
      }
      inDeep--;
      return false;
    };
    // `at`: where the word really is so far; `lex`: the same names joined as text; `dotted`: a wildcard stood for `.` or `..` on the way, so `lex` is not the path written. -> true: give up (fail closed)
    const walk = (at, lex, segs, depth, dotted = false) => {
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        if (s === '' || s === '.') continue;
        if (s === '..') { at = P.dirname(realOf(at)); lex = P.dirname(lex); continue; }
        if (!/[*?[]/.test(s)) { at = P.join(at, s); lex = P.join(lex, s); continue; }
        const real = realOf(at);
        const rest = segs.slice(i);
        // the wildcard kept, the folder before it resolved: judged by the glob rules, which also cover a name that does not exist yet
        if (!rest.includes('..')) {
          const kept = P.join(real, ...rest);
          const viaLink = kept !== P.join(lex, ...rest);
          if (viaLink || dotted) note(kept, viaLink);
        }
        if (depth >= 8) return true;
        const after = segs.slice(i + 1);
        const deep = isDeepSeg(s);
        if (deep) {
          if (spent()) return !inDeep && giveUp();
          if (walk(at, lex, after, depth + 1, dotted)) return true;
        }
        const re = globToRe(deep ? '*' : s, ctx.ci);
        if (re.unreadable) return true;
        const names = listed(real);
        if (names === null) return false;
        if (!Array.isArray(names)) return true;
        if (!inDeep && names.length > MAX_LINK_GLOB) return giveUp();
        if (deep) return s.length > 2 || below(real, lex, names, after, depth, dotted); // (zsh `***` follows links: given up on)
        for (const e of s.startsWith('.') ? [...names, '.', '..'] : names) {
          if (e !== s && !re.test(e)) continue; // (a folder may really be named `a[1]`; a hidden name counts as matched: the shell's own startup may have switched dot matching on, which nothing here shows, #1845)
          if (spent()) return !inDeep && giveUp();
          const dot = e === '.' || e === '..';
          const onTheWay = dot && ((into && e === '..') || after.some((x) => x !== '' && x !== '.')); // (a last name `..` is no file to remove or copy FROM, but a destination written `into` is that parent folder)
          if (inDeep && !dot && at === real) { const hit = P.join(at, e); if (!isLink(hit)) realMemoPath.set(hit, hit); } // (no lookup per matched file of a big tree)
          if (walk(dot ? at : P.join(at, e), dot ? lex : P.join(lex, e), dot ? [e, ...after] : after, depth + 1, dotted || onTheWay)) return true;
        }
        return false;
      }
      const real = realOf(at);
      if (real !== lex || dotted) note(real, real !== lex);
      return false;
    };
    const root = ((drivePaths && /^\/\/[^/*?[]+\/[^/*?[]+\//.exec(raw)) || /^(?:[A-Za-z]:)?\//.exec(raw))?.[0]; // (Windows: a `//server/share/` root is one piece, as drivePosix reads it)
    // (R3-F1: each reading has the descent allowance to itself: the literal `*.sh(N)` must not use up what `*.sh` needs)
    const over = root !== undefined && withoutQualifier(raw).some((q) => { deepWork = 0; return walk(root, root, q.slice(root.length).split('/'), 0); });
    if (capped && ctx.budget) ctx.budget.globCapped = true;
    const got = over && !(capped && ctx.budget?.capsOpen) ? null : [...readings]; // (capsOpen: see sizeCapReason)
    linkGlobMemo.set(memoKey, got);
    return got;
  };
  const pathHit = (tok, dirs, withAncestors = true, plausible = null, into = false) => {
    let parts = [tok];
    if (tok.startsWith('-')) {
      const eq = tok.indexOf('=');
      parts = eq > 0 ? [tok.slice(eq + 1)] : [];
    } else if (/^[A-Za-z_]+=./.test(tok)) parts = [tok, tok.slice(tok.indexOf('=') + 1)]; // (`of=settings.json`)
    for (const part of parts) {
      if (!part) continue;
      // Defensive (mutation check): reading only paramReadings here is still caught by rawHit, which reads the assigned words for the same target.
      const rs = hitReadings(part); // (#81 t8b: the words an operator or array assignment gives, see rawHit)
      if (rs.over) return true;
      // Why: a target built by a command substitution (`"$(echo ~/.claude)"/settings.json`) is only known at run time: when its own text names a protected thing it is refused
      if (/\$\(|`/.test(part) && sensitive(part)) return true;
      // #1775: a word that still starts with `$PWD` is judged as that path under each folder too, beside the word as written (under `dirs.pwd`, the shell's own folders, where the list carries them: seenFrom)
      const words = rs.flatMap((reading) => {
        const e = expandRefs(reading, ctx);
        const at = pwdSpelled(reading, ctx, e);
        return PWD_HEAD.test(at) ? [e, ...(dirs.pwd ?? dirs).map((d) => at.replace(PWD_HEAD, () => d))] : [e];
      });
      for (const e of words) {
        const bases = isAbs(e) ? [''] : dirs;
        for (const d of bases) {
          const full = isAbs(e) ? pathsFor().normalize(e) : pathsFor().join(d, e);
          // R5-F5 (#288): a `..` after a symlink is the physical parent of the link's target (`/tmp/link/../.claude/x`), which the lexical join above has already dropped: the physical reading is judged too
          const fulls = [full];
          const linked = new Set(); // (#1710: the readings of a wildcard word that only its folder's real location gives)
          const add = (p) => !fulls.includes(p) && fulls.push(p) > 0;
          const through = (p) => { for (const r of realReadings(p)) if (add(r) && /[*?[]/.test(e)) linked.add(r); };
          if (/(?:^|\/)\.\.(?:\/|$)/.test(e)) {
            checkDeadline(ctx.budget); // (#1033: the clock is read before each lookup of a word)
            const ph = physicalDots(isAbs(e) ? e : `${trimSlashes(d)}/${e}`, ctx.api);
            if (ph !== null && ph !== full) { add(ph); add(realOf(ph)); through(ph); }
          }
          // R6-F4 / R7-B2: a word that reaches a protected place through a symlink (`/tmp/link/settings.json`, the link being the home directory; `cp x s` from /tmp with s a link to a protected file) is read the way the
          // kernel resolves it too: `full` is already absolute whether the word was written absolute or joined to a directory, so this holds for every reading
          through(full);
          // (R3-B3: 'holder' is asked ONLY of what a command moves or removes: the folder that holds a link target, or a glob that can match one; no other word counts as naming it)
          const judge = (fl, viaLink) => (/[*?[]/.test(fl) ? (withAncestors === 'holder' ? holderGlob(fl) : globHit(fl, !viaLink)) : (ctx.hit(fl) || (withAncestors === 'holder' ? ctx.hitHolder(fl) : withAncestors === 'pipeline' ? ctx.hitPipelineAncestor(fl) : withAncestors && (ctx.hitAncestor(fl) || ctx.hitTranscriptDir(fl)))) && (!plausible || plausible(fl, e)));
          if (fulls.some((fl) => judge(fl, linked.has(fl)))) return true;
          // #1743: the entries the wildcards really match, only when nothing above refused the word (the hook runs on every tool call)
          const raw = isAbs(e) ? e : `${trimSlashes(d)}/${e}`;
          if (!/[*?[]/.test(raw)) continue;
          const matched = linkGlobReadings(raw, into);
          if (matched === null || matched.some(([fl, viaLink]) => !fulls.includes(fl) && judge(fl, viaLink))) return true;
        }
      }
    }
    return false;
  };
  return { rawHit, pathHit, ancestorRaw, configDirGlob };
}

// ---- Bash: command classification -----------------------------------------------------------------

// (#269 R10-F1, R11-F1, R12-F1) The parser ends a segment at every `&&` / `||` with no `[[` state, so zsh's `if [[ -n a && echo == echo ]] cp x FILE` arrives as the pieces `[[ -n a` and
// `echo == echo ]] cp x FILE`; zsh also takes a command (or a keyword, `{`, an assignment, a wrapper) right after `]]` with no separator. The parser has lost the quotes, so a quoted `]]` argument looks
// like the closer, and the words after a `]]` do not go through the parser's group handling. Splitting there was tried (R10-F1, R11-F1) and left holes (R12-F1), so the line is REFUSED instead (owner
// decision 2026-11-12): when it holds a `[[` word and any piece has a `]]` that is not its last word, the guard cannot tell which `]]` closes the test. Without a `[[` a `]]` closes nothing.
function closeBracketNotLast(cmds) {
  if (!cmds.some((c) => c.argv.includes('[['))) return false;
  return cmds.some((c) => c.argv.slice(0, -1).includes(']]'));
}

// (#269 R13-F1, owner decision 2026-11-12: TEXT-LEVEL refusals) Rounds 11-13 kept finding shapes the parser reads differently from zsh (R13-F1: the number pattern `<->` makes the parser take
// `]]` for a redirect target, so no argv holds it), so the line is also judged AS WRITTEN. (#269 R14, owner decision 2026-11-12) "As written" is the raw text with the backslash-newline pairs removed (asWritten) and nothing else:
// no quote, comment or heredoc reading (every earlier reading of those differed from the shell's somewhere and hid a line), so a quoted or heredoc `[[ x ]] y` is refused too. A `[[` that follows a quote or has no
// blank after it (`echo "[[ a ]]"`, a wiki link `[[note]]`) is no test. On a text with a
// `[[` word, any `]]` must be followed (after blanks) by `&&` `||` `;` `|` `&` `)` `}` a newline, a comment (`#` after a blank) or the end of the text; `&>` is a redirect, so it is refused.
// False refusals are accepted (`[[ -f a ]] 2>/dev/null`, `[[ -n ${a[b[1]]} ]]`); the parser-based closeBracketNotLast stays as well.
const TEST_OPEN = /(?:^|[\s;&|({!])\[\[(?=\s)/;
// (a backslash-newline is removed -- the shell joins the lines -- but a pair `\\` is skipped as a unit, so `\\` + newline stays two lines; one linear pass)
const asWritten = (text) => text.replace(/\\(\r?\n|[\s\S])/g, (m, g1) => (g1.endsWith('\n') ? '' : m));
function closeBracketFollowedByWord(text) {
  const m = asWritten(text);
  if (!TEST_OPEN.test(m)) return false;
  for (let at = m.indexOf(']]'); at >= 0; at = m.indexOf(']]', at + 1)) {
    let j = at + 2;
    while (m[j] === ' ' || m[j] === '\t') j++; // (no slice of the rest: a text of many `]]` stays linear)
    if (j >= m.length || '\n;|)}'.includes(m[j])) continue;
    if (m[j] === '&') { if (m[j + 1] === '>') return true; continue; }
    if (m[j] === '#' && j > at + 2) continue;
    return true;
  }
  return false;
}
// (#269 R13-F2) A loop name that is a positional parameter (`for 1 in LIST` binds $1, which `$@`, `$*` and `$argv` hold too), `argv`, or a subscripted / odd word cannot be followed by the guard (the
// writer rule finds names with \w+): refuse any loop header whose name is not a plain identifier. The text pass reads the line as written (asWritten: the keyword, then its names up to `in`, `(`, `;` or a newline);
// the parser pass reads the header's argv. A C-style `for ((…))` names nothing.
const PLAIN_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const badLoopName = (n) => !PLAIN_NAME.test(n) || n === 'argv' || n === 'ARGV';
// (a loop keyword is reserved only where a command starts: the line start, after a separator or bracket (`;` `&` `|` `(` `)` `{` `}` `!` a backtick, a newline), or after a reserved word or a
// precommand word (do then else elif if while until time nocorrect noglob coproc exec builtin command `-`, zsh `repeat N`). Generous on purpose; a `select` that is an ARGUMENT -- `man select 2`, the SQL
// `select 1::int -- a note` of a psql input read as shell text -- is no loop.)
const LOOP_HEAD_TEXT = /(?:^|[;&|(){}!`\n]|(?:^|[\s;&|(){}!`])(?:do|then|else|elif|if|while|until|time|nocorrect|noglob|coproc|exec|builtin|command|-|repeat[ \t]+\S+))[ \t]*(?:for|foreach|select)(?=[ \t])/g;
const LOOP_HEADER_WINDOW = /[^;\n]{0,2000}/y; // (the header: up to the next `;` / newline, at most 2000 characters, found without slicing the rest of the text)
// (#269 R14, owner decision 2026-11-12) The text the LOOP check reads: as written, except that a here-document body is data (a psql input `select 1;` is no loop). The parser's body spans (heredocSpans) say
// where each body is: a body whose delimiter was quoted is left out; an unquoted one too, unless it holds `$(`, `${` + a blank, tab, newline or `|` (bash 5.3 / zsh `${ cmd; }`), a backtick or `<(` / `>(` (the only places the shell runs commands in it), which keeps it whole.
// Any doubt (no spans, a span that overlaps, runs past the text or does not start a line) keeps the whole text. One linear pass; the `]]` check does not use this and reads every body.
function loopCheckText(text, cmds) {
  if (!/<</.test(text)) return asWritten(text);
  const spans = cmds?.heredocSpans;
  if (!Array.isArray(spans)) return asWritten(text);
  let out = '';
  let at = 0;
  for (const [a, b, quoted] of [...spans].sort((x, y) => x[0] - y[0])) {
    if (!(a >= at && b >= a && b <= text.length && (a === 0 || text[a - 1] === '\n'))) return asWritten(text);
    if (!quoted && /\$\(|\$\{[\s|]|`|[<>]\(/.test(asWritten(text.slice(a, b)))) continue; // (kept: the body runs commands)
    out += text.slice(at, a);
    at = b;
  }
  return asWritten(out + text.slice(at));
}
// The headers the text pass refuses: the text it read (`m`, offsets are into it) and, for each bad header, [the keyword's start, the end of the first bad name]; `long` when a header is longer than its window
// (its names cannot be read). Empty `heads` and no `long`: the text pass refuses nothing.
function loopTextHeaders(text, cmds) {
  const m = loopCheckText(text, cmds);
  const heads = [];
  for (const h of m.matchAll(LOOP_HEAD_TEXT)) {
    const from = h.index + h[0].length;
    LOOP_HEADER_WINDOW.lastIndex = from;
    const window = LOOP_HEADER_WINDOW.exec(m)[0];
    const head = window.trim();
    if (head.startsWith('((')) continue;
    const words = /\S+/g; // (read one word at a time: the first bad name decides, a window of many words is not listed whole for each header)
    let w = words.exec(window);
    for (let i = 0; w !== null; i++) {
      if (i > 0 && w[0] === 'in') break;
      const p = w[0].indexOf('(');
      const name = p < 0 ? w[0] : w[0].slice(0, p);
      if (name !== '' && badLoopName(name)) { heads.push([from - h[0].match(/[a-z]+$/)[0].length, from + w.index + name.search(/['"]|$/)]); break; }
      if (p >= 0) break;
      const next = words.exec(window);
      if (next === null && head.length >= 1990) { heads.push([from, from]); return { m, heads, long: true }; } // (a header longer than its window: nothing more to learn, the refusal is settled)
      w = next;
    }
  }
  return { m, heads, long: false };
}
// (#359, owner decision 2026-12-18, option (a) "literal quotes only") Is EVERY bad header the text pass found inside a provably literal quoted argument? One linear scan of `m` (the text the check read):
// outside quotes a backslash, a backtick, `$(` `${` `$'` `$"`, a heredoc `<<`, a process substitution `<(` `>(` `=(` or a `#` that starts a word (a comment: the quotes after it are no quotes) is doubt, and
// inside a double-quoted span a backslash before `$`, a backtick, `"`, `\` or a newline, a backtick, `$(` or `${` is; the span holding the header is single-quoted (any content) or double-quoted with no `$`, backtick or such backslash in it at all (#1937: a backslash before any other character is two literal characters and cannot move the closing quote), and
// closes before the end of the text; every quoted span up to it is a whole word (opens where a word starts, closes where one ends: `a'b'`, `'x''y'` (zsh RC_QUOTES) and `{a,'b'}` are doubt). Any doubt
// before a header, or a header outside such a span, keeps the refusal. A header the shell reads as code in ANOTHER frame (`bash -c '…'`, `eval '…'`, a script the line writes and runs) is judged again there,
// unquoted, and refused there.
function loopHeadersLiteral({ m, heads, long }) {
  if (long || heads.length === 0) return false;
  const n = m.length;
  const spans = []; // [open, close, whole word, double-quoted with a `$`, backtick or escaping backslash]
  let doubt = Infinity;
  const wordStart = (k) => k === 0 || ' \t\n;|&()'.includes(m[k - 1]);
  const wordEnd = (k) => k >= n || ' \t\n;|&()<>'.includes(m[k]);
  const last = heads[heads.length - 1][1];
  for (let i = 0; i < n && i < last + 1 && doubt === Infinity;) {
    const ch = m[i];
    if (ch === "'" || ch === '"') {
      let close = -1;
      let dirty = false;
      for (let j = i + 1; j < n; j++) {
        if (m[j] === ch) { close = j; break; }
        if (ch === '"') {
          if (m[j] === '`' || (m[j] === '\\' && (j + 1 >= n || '$`"\\\n'.includes(m[j + 1])))) { dirty = true; doubt = Math.min(doubt, j); }
          else if (m[j] === '$') { dirty = true; if (m[j + 1] === '(' || m[j + 1] === '{') doubt = Math.min(doubt, j); }
        }
      }
      spans.push([i, close, close >= 0 && wordStart(i) && wordEnd(close + 1), dirty]);
      if (close < 0) break;
      i = close + 1;
      continue;
    }
    if (ch === '\\' || ch === '`' || (ch === '$' && m[i + 1] !== undefined && "({'\"".includes(m[i + 1])) || ((ch === '<' || ch === '>' || ch === '=') && (m[i + 1] === '(' || (ch === '<' && m[i + 1] === '<'))) || (ch === '#' && wordStart(i))) doubt = i;
    i++;
  }
  return heads.every(([s, e]) => {
    if (s >= doubt) return false;
    const at = spans.findIndex(([open, close]) => open < s && close >= e);
    if (at < 0 || (spans[at][3] && m[spans[at][0]] === '"')) return false;
    return spans.slice(0, at + 1).every((sp) => sp[2]);
  });
}
// (#359 rev 4 item 3) The stand-down above is no use when what the line runs is only known at run time: `for 1` / `for argv` bind `$1 $@ $* $argv`, which a later word can spell
// (`set -- safe; for argv in ude; do :; done; rm -rf ~/.cla$1/pipeline` in zsh). Any run-time part in the argv or env words of a command that is not read-only (a cd counts as one here), in a redirect
// target or a wrapper's own output file (`time -o`, `script`) and its directory, or in a word naming a script the line runs keeps the refusal.
function loopStandDownUnsafe(cmds, ctx) {
  return cmds.some((c) => {
    const literal = literalSqlWord(c, ctx);
    const words = [...(isReadOnly(c, ctx) && !CD_CMDS.has(baseOf(c.argv[0] ?? '')) ? [] : [...c.argv.filter((w) => !literal(w)), ...Object.values(c.env ?? {})]), ...(c.redirects ?? []).map((r) => r.target ?? ''), ...(c.wrapperOuts ?? []).flatMap((o) => [o.target ?? '', o.chdir ?? '']), scriptFileOf(c.argv)?.file ?? ''];
    return words.some((w) => runTime(String(w)));
  });
}
// The words of `raw` written as ONE whole `q`-quoted word: the quote ends at a blank, and it starts at one, or behind a text that `lead` takes (`--exclude="$X"`). { words: [the word, where it starts], bare: the text outside the quotes };
// null: cannot be told (unreadable quoting, or a comment outside the quotes, which can hold a quoted twin of a word the shell expands). Bounded by blanks: a whole word, which also rules out `$'…'`.
function wholeQuoted(raw, q, lead = (l) => l === '') {
  const spans = quoteSpans(raw);
  if (!spans) return null;
  let bare = '';
  let from = 0;
  for (const [a, b] of spans) { bare += `${raw.slice(from, a)} `; from = b + 1; }
  bare += raw.slice(from);
  if (/#/.test(bare)) return null;
  const words = [];
  for (const [a, b, quote] of spans) {
    if (quote !== q || !/^[ \t\n]?$/.test(raw[b + 1] ?? '')) continue;
    let k = a;
    while (k > 0 && !/[ \t\n'"]/.test(raw[k - 1])) k--; // (linear: it stops at the quote before)
    const before = raw.slice(k, a);
    if (/^[ \t\n]?$/.test(raw[k - 1] ?? '') && lead(before)) words.push([before + raw.slice(a + 1, b), k]);
  }
  return { words, bare };
}
// A command's text without its trailing comment: the first `#` outside quotes that starts a word, to the end. Kept whole (every reader then stands down on the `#`) unless the comment ends the text as written:
// a continuation does not carry a comment on to the next line, and neither does a newline. Kept whole too when a backslash is left after the continued lines are joined: an escaped blank before `#` starts no word.
function dropTrailingComment(written) {
  const raw = written.replace(/(?<!\\)((?:\\\\)*)\\\n/g, '$1');
  if (raw.includes('\\')) return written;
  const hash = [...raw.matchAll(/'[^']*'|"[^"]*"|(?<![^ \t\n])#/g)].find((t) => t[0] === '#');
  const tail = hash ? raw.slice(hash.index) : '';
  return tail && !tail.includes('\n') && written.endsWith(tail) ? written.slice(0, -tail.length) : written;
}
// #1745: which words of this rsync command stand in its text as one double-quoted word in EVERY occurrence, however a name in them is written elsewhere (`--exclude "$N" /tmp/$N/`). Every doubt answers no.
// (a plain literal start: no expansion, glob or quoting, and no `NAME=`, which before the command name is no argument)
const plainLead = (l) => /^[\w./:=@,+-]*$/.test(l) && !/^[A-Za-z_]\w*\+?=/.test(l);
function quotedInPlace(c, ctx, lead = plainLead) {
  const no = () => false;
  if (ctx.shell === 'powershell' || c.wrapped || c.spawn || c.viaRunner || c.fanWords || ctx.shadowed?.has(c)) return no;
  const raw = dropTrailingComment(String(c.raw ?? '')).replace(/(?<!\\)((?:\\\\)*)\\\n/g, '$1'); // (a continued line is one line)
  const read = wholeQuoted(raw, '"', lead);
  // (outside the quotes: an escape can join a blank to a word; a substitution, a subshell, a heredoc or another `{ }` group holds text that is no word of this command)
  if (!read || /[\\`()]|<<|(?:^|[ \t\n])[{}](?:[ \t\n]|$)/.test(read.bare)) return no;
  // (inside them: the shell takes an escape out, so the text written is not the argument, and may be the text of another one: `"a\$X"` beside `"a\\"$X`)
  if (quoteSpans(raw).some(([a, b, q]) => q === '"' && raw.slice(a + 1, b).includes('\\'))) return no;
  // (a redirect target is no argument: `> "$X"`, `2>> "$X"`, `>| "$X"`, `&> "$X"`)
  const redirected = (at) => {
    let k = at;
    while (k > 0 && /[ \t\n]/.test(raw[k - 1])) k--;
    while (k > 0 && '|&!'.includes(raw[k - 1])) k--;
    return k > 0 && '<>'.includes(raw[k - 1]);
  };
  const tally = (list) => list.reduce((m, w) => m.set(w, (m.get(w) ?? 0) + 1), new Map());
  const whole = tally(read.words.filter(([, at]) => !redirected(at)).map(([w]) => w));
  const given = tally(c.argv);
  return (w) => whole.has(w) && whole.get(w) === given.get(w);
}
// #1686: an argument of a database client written as ONE single-quoted word is passed on as text (`$id` there is a SQL parameter). Says which argv words are such; every doubt answers no.
function literalSqlWord(c, ctx) {
  const no = () => false;
  const cmd = c.argv[0] ?? '';
  const client = cmd.startsWith('/') ? baseOf(cmd) : cmd;
  if (!SQL_CLIENT_NAMES.has(client) || c.wrapped || c.spawn || c.viaRunner || ctx.shadowed?.has(c)) return no;
  const read = wholeQuoted(String(c.raw ?? ''), "'");
  if (!read) return no;
  const whole = read.words.map(([w]) => w);
  const count = (list, w) => list.filter((x) => x === w).length;
  return (w) => count(whole, w) === count(c.argv, w) && sqlShellEscapes(w, { family: sqlFamilyOf(client) }).length === 0;
}
function loopNameRefused(cmds) {
  return cmds.some((c) => {
    if (!LOOP_HEADS.has(c.argv[0]) || c.argv.length < 2) return false;
    const inAt = c.argv.indexOf('in', 2);
    return c.argv.slice(1, inAt < 0 ? undefined : inAt).some(badLoopName);
  });
}

const READ_ONLY = new Set(['echo', 'printf', 'cat', 'head', 'tail', 'less', 'more', 'ls', 'stat', 'wc', 'grep', 'rg', 'diff', 'cmp', 'shasum', 'sha256sum', 'sha1sum', 'md5', 'md5sum', 'file', 'readlink', 'realpath', 'test', '[', 'cut', 'du', 'hexdump', 'bat']);
const PS_READ_ONLY = new Set(['get-content', 'get-childitem', 'gc', 'gci']);
const GIT_READ_ONLY = new Set(['log', 'show', 'diff', 'status', 'ls-files', 'blame']);
// (R12-F2: `chdir` is a zsh builtin and a PowerShell alias, Push-Location / Pop-Location are pushd / popd, and `cd..` is the one-word PowerShell function for `cd ..`)
const CD_CMDS = new Set(['cd', 'pushd', 'popd', 'chdir', 'set-location', 'sl', 'push-location', 'pop-location', 'cd..']); // (R18-F2: zsh's chdir is cd under another name, with the same target whitelist)
// The directory a cd command names (its first operand; `cd..` carries it in its name), undefined when it has none
const cdOperand = (argv) => (baseOf(argv[0] ?? '') === 'cd..' ? '..' : argv.slice(1).find((a) => !a.startsWith('-') && a !== '/d'));
// R19-B1: the name a cd command is judged under: chdir is read as cd ONCE, here, so a bare `chdir` goes home, narrows and is a cd for every check below that asks `=== 'cd'`
const cdNameOf = (w) => { const n = baseOf(w ?? ''); return n === 'chdir' ? 'cd' : n; };
// R5-F1 (#288): the builtin cd, written as the command itself (after only NAME=value words): not behind `env`, `sudo`, `time`, `builtin`, `command`
// (R6-F1: a hand scan, one pass. The regex it replaces matched a quoted value two ways -- `'x'` is both `'[^']*'` and `\S*` -- and backtracked exponentially: 40 assignments before a failing `cd` outlasted the hook timeout)
const PLAIN_CD = {
  test(raw) {
    const s = String(raw);
    const n = s.length;
    const isBlank = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v';
    let i = 0;
    for (;;) {
      while (i < n && isBlank(s[i])) i++;
      // NAME=value, the value one run of unquoted characters and quoted strings
      const m = /^[A-Za-z_]\w*=/.exec(s.slice(i, i + 256));
      if (!m) { const k = s.startsWith('chdir', i) ? 5 : 2; const c = s[i + k]; return (k === 5 || s.startsWith('cd', i)) && (c === undefined || isBlank(c) || c === ';' || c === '&' || c === '|'); } // (R19-B1: chdir is a plain cd too)
      i += m[0].length;
      while (i < n && !isBlank(s[i])) {
        const q = s[i];
        if (q === "'" || q === '"') { const j = s.indexOf(q, i + 1); if (j < 0) return false; i = j + 1; } else i++;
      }
      if (i >= n) return false; // (an assignment is not followed by a cd)
    }
  },
};
// ...and the commands that can change the shell's directory (or what a command name means) without being a cd we model
const DIR_CHANGERS = new Set([...CD_CMDS, 'eval', 'source', '.', 'builtin', 'command', 'exec', 'alias', 'unalias', 'setopt', 'unsetopt', 'shopt', 'enable', 'emulate']);
// Why: the directories an unknown `cd` may land in that matter: each protected directory (a file cannot be a cwd), each directory above one, and the home's parents.
function assumedCwds(ctx) {
  const dirs = [...ctx.lexRoots.filter((r) => !/\.\w+$/.test(posix.basename(r))), ...ctx.lexAncestors];
  // (and a repo's review folders, protected wherever they are (REVIEW_FILE_SRC): the cwd's own spelling stands for every one of them)
  dirs.push(pathsFor().join(ctx.cwd, '.review'), pathsFor().join(ctx.cwd, '.review', 'round-1'));
  for (let d = ctx.homePosix, n = 0; n < 16; n++) {
    dirs.push(d);
    const up = pathsFor().dirname(d);
    if (up === d || up === '.') break;
    d = up;
  }
  return unique(dirs);
}
// Why: a cd into `app/(group)/[id]` (Next.js route directories; the parser has lost the quotes) names a place only the file system can pin down. Each segment is read both ways, as the literal name
// (quoted) and as a shell pattern (`*` `?` `[..]`, a zsh `(a|b)` group), against the real directory listing, in the WIDEST reading any shell option set could give (case-insensitive: nocaseglob; dot names
// matched: dotglob / globdots; `.` and `..` too), so the answer does not depend on options the line may set. The cd is known only when that reading leads to exactly one existing directory that is
// neither protected nor above a protected one; none or several -> unknown (nullglob / failglob make a failed match a cd home or nowhere). null = a pattern this does not model (nested / unbalanced
// groups, POSIX classes, zsh qualifiers / extended patterns, a brace list, `**`): the caller keeps the directory unknown.
const MAX_GLOB_ENTRIES = 4000;
const MAX_GLOB_FANOUT = 64;
function segmentPattern(seg, ci) {
  const bracket = (s, i) => {
    let j = i + 1;
    let neg = false;
    if (s[j] === '!' || s[j] === '^') { neg = true; j++; }
    const from = j;
    if (s[j] === ']') j++;
    while (j < s.length && s[j] !== ']') j++;
    if (j >= s.length) return null; // (unclosed: the shell reads a literal `[`, not modelled)
    const body = s.slice(from, j);
    if (/\[[:.=]/.test(body)) return null; // (POSIX classes / collating symbols)
    return { re: `[${neg ? '^' : ''}${body.replace(/[\\\]^]/g, '\\$&')}]`, end: j };
  };
  const translate = (s, inGroup) => {
    let re = '';
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === '*') re += '[^/]*';
      else if (c === '?') re += '[^/]';
      else if (c === '[') { const b = bracket(s, i); if (!b) return null; re += b.re; i = b.end; } else if (c === '(' || c === ')') return null; // (a group is cut out by the caller; nesting / strays are not modelled)
      else if (c === '|' && inGroup) return null;
      else re += c.replace(/[.+^${}()|\\/]/g, '\\$&');
    }
    return re;
  };
  // (only one level of group: `(a|b)`; every alternative must itself be dot-free at its start)
  let out = '';
  let rest = seg;
  while (rest) {
    const o = rest.indexOf('(');
    const cl = rest.indexOf(')');
    if (o < 0 && cl < 0) { const t = translate(rest, false); if (t === null) return null; out += t; break; }
    if (o < 0 || cl < o) return null;
    const pre = translate(rest.slice(0, o), false);
    if (pre === null || /[@?*+!]$/.test(rest.slice(0, o)) || (o > 0 && cl === rest.length - 1)) return null; // (`@(..)` / `*(..)` extended patterns; a trailing `(...)` after a name is a zsh glob qualifier)
    const alts = rest.slice(o + 1, cl).split('|').map((a) => (a.includes('(') ? null : translate(a, true)));
    if (alts.some((a) => a === null)) return null;
    out += `${pre}(?:${alts.join('|')})`;
    rest = rest.slice(cl + 1);
  }
  try { return new RegExp(`^${out}$`, ci ? 'i' : ''); } catch { return null; }
}
// -> an array of the existing directories `full` (absolute, normalised) leads to, or null when its pattern is not modelled
function resolveGlobDir(full, ctx, wide) {
  const isDir = (p) => Array.isArray(ctx.readDir(p));
  let cur = ['/'];
  for (const seg of full.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { cur = unique(cur.map((p) => pathsFor().dirname(p))); continue; }
    const next = new Set();
    if (!/[*?[(]/.test(seg)) {
      for (const p of cur) if (isDir(pathsFor().join(p, seg))) next.add(pathsFor().join(p, seg));
    } else {
      const re = segmentPattern(seg, wide);
      if (re === null) return null;
      for (const p of cur) {
        if (isDir(pathsFor().join(p, seg))) next.add(pathsFor().join(p, seg)); // (quoted: the literal name)
        const names = ctx.readDir(p);
        if (!Array.isArray(names)) continue;
        if (names.length > MAX_GLOB_ENTRIES) return null;
        // (wide: dot names and `.` / `..` match too, as under dotglob; narrow: a leading dot is matched only by a literal dot)
        for (const n of wide ? [...names, '.', '..'] : names) {
          if (!wide && n.startsWith('.') && !seg.startsWith('.')) continue;
          const child = n === '.' ? p : n === '..' ? pathsFor().dirname(p) : pathsFor().join(p, n);
          if (re.test(n) && isDir(child)) next.add(child);
        }
      }
    }
    cur = [...next];
    if (cur.length > MAX_GLOB_FANOUT) return null;
  }
  return cur;
}
// The one directory a glob-looking cd target `e` names from any of `bases` (null: none, several, or not modelled).
// Could a command before `upto` change which paths exist (create, remove, rename, link: anything not read-only, a write redirect, a sourced file, a startup file)?
function mayChangeListing(cmds, upto, ctx) {
  checkDeadline(ctx.budget); // (called for every command, and each call judges every earlier one: the shared deadline bounds the n^2)
  return cmds.slice(0, upto).some((c, i) => writeTargetsOf(c, cmds[i + 1]).length > 0 || Object.keys(c.env ?? {}).some((k) => /^(?:BASH_ENV|ENV|ZDOTDIR)$/.test(k))
    || (c.argv.length > 0 && !CD_CMDS.has(baseOf(c.argv[0])) && !VAR_COMMANDS.has(baseOf(c.argv[0])) && (!isReadOnly(c, ctx) || ['source', '.', 'eval'].includes(baseOf(c.argv[0])))));
}
function resolveGlobCd(e, bases, ctx, cmds, idx) {
  if (/[{`$]|\*\*|[<>^#]|~/.test(e)) return null;
  // (the listing is the one NOW: a command before the cd that may create, remove, rename or link a path, a write redirect, a sourced file or a startup file makes it unknown)
  // (also what the calling line wrote before this script: a record or an unmodelled command in an enclosing frame)
  if (unmodelledBefore(ctx.frames) || JSON.parse(writeSignature(ctx.frames)).some(([opaque, recs]) => opaque || recs.length > 0)) return null;
  if (ctx.parentFsChanged || mayChangeListing(cmds, idx, ctx)) return null;
  const found = new Set();
  for (const b of isAbs(e) ? [''] : bases) {
    if (!isAbs(e) && /[*?[(]/.test(b)) continue;
    const full = isAbs(e) ? pathsFor().normalize(e) : pathsFor().join(b, e);
    // (known only when the widest reading (nocaseglob, dotglob) and the narrowest (default options) lead to the same single directory: a narrow zero match under an inherited nullglob is a cd home)
    const wide = resolveGlobDir(full, ctx, true);
    const narrow = resolveGlobDir(full, ctx, false);
    if (wide === null || narrow === null || wide.length !== 1 || narrow.length !== 1 || wide[0] !== narrow[0]) return null;
    found.add(wide[0]);
  }
  if (found.size !== 1) return null;
  const [dir] = [...found];
  // (the cwd is the real location: a link into a protected directory is that directory; `..` after it is the real parent. A protected directory, or one above: the directory stays unknown)
  const real = realResolve(dir, ctx.api);
  return ctx.hit(dir) || ctx.hitAncestor(dir) || ctx.hit(real) || ctx.hitAncestor(real) ? null : real;
}
// (one rerun of a line per assumed directory, counted across the evaluation: past the allowance the line is refused rather than slow.
// Phase 3b: 200 → 256 with the two review folders assumedCwds added, which cost a psql line under an unfollowable startup file 168 → 224
// reruns (guard-false-positives J); the CPU deadline still bounds the line)
// #261 T3: 256 → 320 with the hooks folder and local settings file (and each other account config dir's) added to the protected set: the same psql line then needs 257 reruns (the CPU deadline still bounds the line)
// cp #256 R5 regression (guard-false-positives J): the count grows with the SQUARE of the assumed directories (n reruns of the line, each rerunning the unfollowable startup file in n+1 more:
// 15 directories = 255, 18 = 360 since pipeline-state/codex, .codex/sessions and .codex joined the protected set), so 256 refused every psql line under an unfollowable startup file again.
// (#261 T3 had meanwhile added the hooks folder and local settings file, and each other account config dir's, to the protected set.) 512 holds 22 directories; a refusal past it stays fail-closed, and the CPU deadline still bounds the time (the J line takes ~0.2 s at 360 reruns).
const MAX_CD_RERUNS = 512;
const MAX_DIR_WORD = 4096; // (#288 CI H2: PATH_MAX; a longer lone command word is not an AUTO_CD directory, see dirLikeWord)
const MAKES_DIRS = new Set(['mkdir', 'cp', 'mv', 'tar', 'bsdtar', 'gtar', 'unzip', 'git', 'rsync', 'ditto', 'install', 'ln', 'curl', 'wget']);
const MAX_BELOW_ROOT_DIRS = 64; // (subdirectories of the protected roots a rerun may add for a `..` write)
// R17-F7: the passes that judge a frame again from the directories a later sourced file moved the shell to (at most two per frame), counted across the evaluation
const MAX_RERUNS = 96;
function countRerun(budget) {
  checkDeadline(budget);
  budget.switchRuns = (budget.switchRuns ?? 0) + 1;
  if (budget.switchRuns > MAX_RERUNS) throw new GuardLimit('too many files that move the shell to another directory inside a loop or function (each earlier command is checked again there), so they cannot be verified. Write the files out.');
}
// (R17: a bare relative cd target is not followed; the reason says how to write it so the guard can)
const BARE_CD_HINT = ' -- a `cd NAME` with a bare relative name is not followed (it may go through CDPATH or cdable_vars, or be a variable named NAME): write the target as `./NAME` (or an absolute path) so the directory is known';
function countCdRun(budget) {
  checkDeadline(budget);
  budget.cdRuns = (budget.cdRuns ?? 0) + 1;
  if (budget.cdRuns > MAX_CD_RERUNS) throw new GuardLimit('too many commands run after a cd into a directory known only at run time (each is checked in every protected directory), so they cannot be verified. Write the directory out.');
}
// Does the command run interpreter code that is not a file (`node -e`, `python3 -c`, `perl -e`, a program on stdin, an awk program that is not read-only; every interpreter run that is not `interp FILE`)? It can build any file name at run time.
// (command names are lower-cased by commandName; every family also runs under a version suffix: python3.12, perl5.34, ruby3.3, lua5.4, node22 -- #289)
const VERSION = '(?:[-_]?\\d+(?:\\.\\d+)*)?';
const INLINE_RUNNERS = new RegExp(`^(?:node|nodejs|deno|bun|tsx|ts-node|python|pypy|ruby|perl|php|lua|luajit|rscript|awk|gawk|mawk|nawk)${VERSION}$`);
// (#269 R8, owner decision 2026-11-12) Every program that reads and runs text: the inline runners above, the other scripting languages, and the shells. A generous, fail-closed name list.
const INTERPRETERS = new RegExp(`^(?:node|nodejs|deno|bun|tsx|ts-node|python|pypy|ruby|perl|php|lua|luajit|rscript|r|awk|gawk|mawk|nawk|wish|osascript|jjs|groovy|julia|sh|bash|zsh|dash|ash|ksh|ksh93|mksh|fish|busybox|csh|tcsh)${VERSION}$|^tclsh`);
// (#269 R10-F6) Is this command an interpreter? Its NAME is judged, not every word: `brew install node`, `nvm use node`, `git switch bash`, `grep python3 f` and `export P=python3` run no interpreter.
// The name is argv[0] (a name only known at run time -- `$PY`, `${X}`, a backtick, a glob -- counts as one; the builtins `[` and `[[` are literal names, not a glob), or what a wrapper the parser did not unwrap
// starts: `timeout 5 python3 -`, `stdbuf -oL node`, `sudo -u root bash -s`, `find . -exec sh {} \;`. Past a wrapper an option may take a value (`sudo -u root`, `nice -n 5`), so any word that is an interpreter's
// name counts, and so does the first word that is not an option when it is only known at run time. `command -v NAME` / `-V` is a lookup, not a run.
const WRAPPER_CMDS = new Set(['env', 'command', 'builtin', 'exec', 'eval', 'nohup', 'time', 'timeout', 'stdbuf', 'nice', 'ionice', 'sudo', 'doas', 'su', 'xargs', 'chroot', 'setsid', 'unbuffer', 'caffeinate', 'arch', 'taskset', 'chrt', 'strace', 'ltrace', 'watch', 'parallel', 'flock', 'script']);
const RUNTIME_NAME = /[$`*?[{]/;
// (#269 scan S1, owner decision: false refusals over bypasses) Commands known to START no other program. Any other command may be a runner (`uv run`, `pyenv exec`, `mise exec --`, `npx`, `rlwrap`, `valgrind`,
// `gtimeout`, `nvm exec` ...), so for the wide check below the wrapper rules apply to it, whatever the list of known wrappers says.
const NON_RUNNERS = new Set([...READ_ONLY, 'export', 'which', 'type', 'whence', 'where', 'hash', 'unset', 'man', 'test', '[', '[[']);
// the narrow check: argv[0] is an interpreter's name (or a known wrapper starts one) -- it keeps prose such as `git commit -m "... python3 ..."` masked (R9-F3)
function isInterpreterCmd(argv) { return interpreterCmd(argv, false); }
// the wide check, for the fed-interpreter rule: also any command that is not a known non-runner (it may start an interpreter)
function mayRunInterpreter(argv) { return interpreterCmd(argv, true); }
function interpreterCmd(argv, wide) {
  const at = argv.findIndex((w) => !/^[A-Za-z_]\w*=/.test(w)); // (an assignment the parser did not take apart -- `LUA_''INIT=@/dev/stdin lua -e ''` -- is no command name)
  argv = at < 0 ? [] : argv.slice(at);
  if (!argv.length) return false;
  const name = baseOf(argv[0]);
  if (wide) {
    if (RUNTIME_NAME.test(argv[0]) && argv[0] !== '[' && argv[0] !== '[[') return true;
    if (INTERPRETERS.test(name)) return true;
    if (NON_RUNNERS.has(name) || argv[0] === '[' || argv[0] === '[[') return false;
  }
  const wrapped = wide || WRAPPER_CMDS.has(name) || (name === 'find' && argv.some((w) => /^-(?:exec|execdir|ok|okdir)$/.test(w)));
  if (!wrapped) return argv[0] === '[' || argv[0] === '[[' ? false : RUNTIME_NAME.test(argv[0]) || INTERPRETERS.test(name);
  if (name === 'command' && /^-[pP]*[vV]/.test(argv[1] ?? '')) return false; // (`command -v python3` is a lookup; `command python3 -` still runs it)
  const rest = argv.slice(1).flatMap((w) => String(w).split(/\s+/)).filter((w) => w !== '');
  if (rest.some((w) => INTERPRETERS.test(baseOf(w)))) return true;
  const first = rest.find((w) => !/^-/.test(w) && !/^[A-Za-z_]\w*=/.test(w) && !/^\d+(?:\.\d+)?[smhd]?$/.test(w));
  return first !== undefined && /^[$`]/.test(first);
}
// (R8, owner decision 2026-11-12) The one fed interpreter run that stays allowed: Python's JSON pretty-printer, `python3 -m json.tool` with at most two plain operands (in / out file) and nothing else -- no other option, no operand
// starting with `-` (`-` is stdin) or holding an expansion -- on a line that mentions no PYTHON* variable, no exec, no coproc and no <( ). It prints what it reads; it never runs it.
function jsonToolOnly(c, raw) {
  const [name, m, mod, ...operands] = c.argv;
  if (!/^python\d*(?:\.\d+)*$/.test(baseOf(name ?? '')) || m !== '-m' || mod !== 'json.tool' || operands.length > 2) return false;
  if (operands.some((o) => o.startsWith('-') || /[$`*?[{]/.test(o))) return false;
  return !/PYTHON[A-Z_]/i.test(raw) && !/\bexec\b|\bcoproc\b|<\(/.test(raw) && !Object.keys(c.env ?? {}).some((k) => /^PYTHON/i.test(k));
}
const inputRedirect = (c) => (c.redirects ?? []).some((r) => /</.test(r.op ?? ''));
// (R9-F1) a process substitution in any direction: `<(cmd)`, `>(cmd)` (also as a redirect target: `> >(python3)`), zsh `=(cmd)` (a word of its own)
const hasProcSub = (c) => c.argv.some((w) => /[<>]\(/.test(w) || w.startsWith('=(')) || (c.redirects ?? []).some((r) => /^[<>=]\(/.test(r.target ?? ''));
// Is this interpreter FED input on the line? Fail closed: it receives a pipe (`|`, `|&`), has an input redirect (`<`, `<<`, `<<-`, `<<<`, `<&`, `<>`, `0<`), or a word holding `<(`; a coproc or an `exec` that
// replaces stdin feeds every command of the line; and a command whose place in a pipeline is not known (inside a group, subshell, loop, if / case branch or function, or on a line holding a `{ ` group) is fed when the line has
// any pipe or input redirect at all.
function feedInfo(cmds, raw) {
  const lineFeeds = /<|>\(|(?:^|[\s;&|(])=\(|(?<![|])\|(?![|])/.test(raw) || cmds.some((c) => c.sep === '|' || inputRedirect(c) || hasProcSub(c));
  const stdinReplaced = /\bcoproc\b/.test(raw) || cmds.some((c) => baseOf(c.argv[0] ?? '') === 'exec' && (inputRedirect(c) || c.argv.slice(1).some((w) => /^\d*</.test(w)))) || /\bexec\b[^;&|\n]*</.test(raw);
  // (a function definition -- `f() cmd`, `function f ...` -- runs its body wherever the function is called: from a pipe, too)
  // (R10-F3: any spelling of the name -- `'f'()`, `a,b()`, a non-ASCII one -- is in the parser's own list; the text test is a second signal)
  const groupOnLine = /(?:^|[\s;&|(])\{(?:\s|$)/.test(raw) || /(?:^|[\s;&|({])(?:function\s+[\w.:@+-]+|[\w.:@+-]+\s*\(\s*\))/.test(raw) || (cmds.fns?.size ?? 0) > 0;
  return (c) => stdinReplaced || c.sep === '|' || inputRedirect(c) || hasProcSub(c)
    || (lineFeeds && (groupOnLine || (c.depth ?? 0) > 0 || (c.grp?.length ?? 0) > 0 || Object.values(c.ctl ?? {}).some(Boolean)));
}
// #1612: a digit in a ruby / perl switch cluster (`-W2pe`, `-l0pe`, `-0777pe`) that ends in the program-text switch `e` / `E`; a no-value prefix grammar only (as in shell-parse.mjs).
const DIGIT_INLINE_SWITCH = /^-(?=[^-]*\d)(?:[adnpsSuUvwy]|W(?:[0-2]|(?![0-2]))|T\d*(?!\d)|0[0-7]*(?![0-7])|l[0-7]*(?![0-7]))*[eE]$/; // (#1620: each digit run is taken whole, so a cluster parses one way only: linear, no backtracking blow-up)
const DIGIT_SWITCH_NAME = new RegExp(`^(?:ruby|perl)${VERSION}$`); // (ruby / perl only: python's `-W2e` is a warning filter; a name known only at run time keeps the digit rule, fail closed)
const BENIGN_INTERP_OPTS = /^(?:--no-warnings|--trace-warnings|--enable-source-maps|--harmony|-B|-u|-O|-OO|-v|-w|-T|-t|-s)$/;
// (R9-F1) Does the interpreter run on a program of its own (a code option, or a file operand that is not `-`)? `python3`, `python3 -`, `node`, `bash -s` read their program from stdin, wherever it comes from.
// The same computation as runsInlineCode's last line; a version / help flag alone runs nothing.
function lacksOwnProgram(argv) {
  let i = argv.findIndex((w) => INTERPRETERS.test(baseOf(w)));
  const digitOk = i < 0 || DIGIT_SWITCH_NAME.test(baseOf(argv[i]));
  if (i < 0) i = 0; // (a name known only at run time: its words follow it)
  const rest = argv.slice(i + 1);
  const file = rest.findIndex((a) => !a.startsWith('-') || a === '-');
  if (rest.some((a) => /^--(?:eval|print|exec)(?:=|$)/.test(a) || /^-[A-Za-z]*[ecEprR]/.test(a)) || (digitOk && rest.slice(0, file < 0 ? rest.length : file).some((a) => DIGIT_INLINE_SWITCH.test(a)))) return false; // (#1612: digits in the cluster, before the script operand only)
  // (R10-F6: `node -v`, `python3 -VV` print a version. #269 scan S2: only where the flag is a version / help flag: `-v` is verbose mode for python, bash, sh and zsh and ruby runs stdin after it, `bash -h` is hashall)
  if (rest.length === 1) {
    const n = i < 0 || i >= argv.length ? '' : baseOf(argv[i]);
    if (/^--(?:version|help)$/.test(rest[0])) return false;
    if (rest[0] === '-v' && new RegExp(`^(?:node|nodejs|deno|bun|php|perl)${VERSION}$`).test(n)) return false;
    if (/^-(?:VV?|h)$/.test(rest[0]) && new RegExp(`^(?:python|pypy)${VERSION}$`).test(n)) return false;
  }
  return file < 0 || rest[file] === '-';
}
function runsInlineCode(c, ctx) {
  if (!c.argv.length || isReadOnly(c, ctx)) return false;
  return c.argv.some((w, i) => {
    if (!INLINE_RUNNERS.test(baseOf(w))) return false;
    const rest = c.argv.slice(i + 1);
    // (a program text next to -f -- gawk -e / --source / -E / --exec -- is inline code too; so is an include / load of a library)
    if (/^(?:awk|gawk|mawk|nawk)$/.test(baseOf(w))) return !rest.some((a) => /^(?:-f|--file)/.test(a)) || rest.some((a) => /^(?:-[eEil]|--(?:source|exec|include|load))/.test(a));
    if (baseOf(w) === 'deno' && rest[0] === 'eval') return true;
    // (fail closed: any word that is a code option, attached or not (`-e'..'`, `-cprint(1)`, `--eval`), no file operand, or an option we do not know before the first operand
    // (it may take a value, so what follows is not known to be the file: `node -r x.js -e ..`, `perl -I lib -e ..`, `python3 -W ignore -c ..`))
    const file = rest.findIndex((a) => !a.startsWith('-') || a === '-');
    if (rest.some((a) => /^--(?:eval|print|exec)(?:=|$)/.test(a) || /^-[A-Za-z]*[ecEprR]/.test(a)) || (DIGIT_SWITCH_NAME.test(baseOf(w)) && rest.slice(0, file < 0 ? rest.length : file).some((a) => DIGIT_INLINE_SWITCH.test(a)))) return true; // (#1612: a digit word counts only before the script operand: `render.py --offset -2em` passes -2em to the script)
    return file < 0 || rest[file] === '-' || rest.slice(0, file).some((a) => !BENIGN_INTERP_OPTS.test(a));
  });
}
// Why: a cd whose target cannot be named from its words: `cd -` (OLDPWD), `popd`, a bare `pushd`, `pushd +1`, several operands (a brace list the parser split; zsh `cd old new`),
// `~-` / `~+` / `~name` (OLDPWD, PWD, another user's home). R13-F2: under the PowerShell tool a location command with any parameter (`-Path:X`, `-LiteralPath X`, `-StackName s X`, an abbreviation
// like `-Pa`) is read by PowerShell's own binder, which the first-non-dash-word reading below gets wrong (`-Path:X` hides the target, `-StackName s X` names `s`), so only `-PassThru` (no value) is harmless there.
// (Bash's `cd -P` / `-L` and cmd's `/d` keep their reading on their routes.)
function cdUnknownShape(argv, ctx, cmd) {
  const cn = cdNameOf(argv[0]);
  const args = argv.slice(1);
  if (cn === 'popd' || cn === 'pop-location' || args.includes('-')) return true;
  if (ctx?.shell === 'powershell' && args.some((a) => a.startsWith('-') && !/^-passthru$/i.test(a))) return true;
  // R10-F3: zsh reads `cd +N` / `cd -N` as entry N of the directory stack (entry 0 is the current directory), not as a directory name
  if (cn === 'cd' && args.some((a) => /^[+-]\d+$/.test(a))) return true;
  const t = cdOperand(argv);
  // R13-F3: under PowerShell a location command takes its target from the pipeline when it is a pipe stage (`echo C:/x | Set-Location`) and has none to read when it has no operand: unknown either way
  if (ctx?.shell === 'powershell' && (t === undefined || cmd?.sep === '|')) return true;
  if (cn === 'pushd' && (t === undefined || args.some((a) => /^[+-]\d+$/.test(a)))) return true;
  if ((cn === 'cd' || cn === 'chdir') && args.filter((x) => !x.startsWith('-')).length > 1) return true;
  return t !== undefined && /^~(?:[-+]|[A-Za-z_])/.test(t);
}
// R12: a word is provably literal when nothing in it is settled at run time. R13: a POSITIVE shape (letters, digits and `_ . , : / = @ % + -`), not a list of bad characters: zsh's `^ # ~ < > !`
// (extendedglob, redirections, history) and whatever else a shell may read as more than the characters themselves make a word non-literal
const literalWord = (w) => /^[A-Za-z0-9_.,:\/=@%+-]+$/.test(w);
// #1514 #1519: a plain positional before a stdin message (a tag name, a pathspec): a literal word that does not start with a dash, spaces allowed once dequoted (`Release Notes.md`), letters and digits of any script; never a `$`, backtick, glob or `~` word, which may expand to --edit
const literalPositional = (w) => /^[\p{L}\p{M}\p{N}_.,:\/=@%+][\p{L}\p{M}\p{N}_.,:\/=@%+ -]*$/u.test(w); // (#1532: a letter, combining mark or digit of any script, so `docs/café.md` (also decomposed) is literal; still no `$`, backtick, glob, `~`, quote, backslash or leading dash)
// R14-F3: a command word may also be `~/` + the literal shape (a path under HOME; never `~x` / `~+` / `~-`), and a literal-shape word with spaces that holds a `/` (a dequoted path such as `/Applications/Some App.app/.../tool`): neither can be a builtin or a modifier
const spacedPath = (w) => w.includes('/') && /^[A-Za-z0-9_.,:\/=@%+ -]+$/.test(w);
const literalCommand = (w) => w === '[' || literalWord(w) || spacedPath(w) || (w.startsWith('~/') && (literalWord(w.slice(2)) || spacedPath(w.slice(2)))); // (the test builtin `[` is a name, not a glob)
// R17 (owner decision 11-13): ONE whitelist decides where a cd leads, instead of tracking every way an option could change what `cd NAME` means (cdable_vars, CDPATH, and every spelling that turns them on).
// R19 (owner decision 11-13): a plain relative name (`cd proj`, `cd web/app`) narrows like `./NAME` again, UNLESS CDPATH is in the hook's environment or is assigned on the line or in a sourced file (ctx.cdpath):
// then the name may lead anywhere, as before. A shell option that makes a bare name mean something else (cdable_vars) is a deliberate construction, not tracked here (issue #373).
// A cd / pushd target is a known literal folder when, after the line's known variable expansion, it is `.` / `..`, starts with `/`, `./` or `../`, or is a plain name (letters, digits and `_ . , : @ % = / + -` or a space,
// not starting with `-` `+` `=` `~`) and CDPATH is not in play (the home forms `cd`, `cd ~`, `cd ~/x` keep their own handling). Every other target (`~user`, `-`, `+N`, a run-time value) leaves the directory unknown.
const cdPlainName = (e) => /^[A-Za-z0-9_.,@%:][A-Za-z0-9_.,:@%=\/+ -]*$/.test(e);
// #379: the text names CDPATH (any case: zsh's cdpath array is CDPATH), except an EMPTY assignment (`CDPATH= cd -- dir`: no search list) and `unset CDPATH`; every other mention (a value, an export, a comment) counts
const mentionsCdpath = (text) => /CDPATH/i.test(String(text).replace(/\bCDPATH=(?:""|'')?(?=[\s;&|)]|$)/g, ' ').replace(/\bunset\s+(?:-v\s+)?CDPATH(?![\w=[])/g, ' '));
const cdTargetLiteral = (e, cdpath) => isAbs(e) || /^\.\.?(?:[\\/]|$)/.test(e) || (cdpath !== true && cdPlainName(e));
// R18 (B1 / F1 / F7, one class): a command that can run more than once (in a loop, a function body or a trap action; a file sourced from one runs there too) moves the shell again each time. A RELATIVE cd target
// (`..`, `../x`, `./x`; only `.` stays put) climbs or descends once per run, so how far the shell gets is not a number the guard can count: in such a place the directory is unknown (an absolute target may still join the set).
const cdStaysPut = (e) => /^(?:\.(?:\/+|$))+$/.test(e);
const cdRelative = (e) => typeof e === 'string' && !isAbs(e) && !cdStaysPut(e);
// R19-F1: only a target with a `..` segment climbs once per run (`./x`, `x`, `web/app` only descend: the directories the line already lists cover them), and a cd inside a `( … )` subshell the command is in ends with it
// every time (the parser's c.grp lists the subshells the command is in; a loop that is itself inside the subshell is not told apart: that is a constructed climb, issue #373)
const cdClimbs = (e) => cdRelative(e) && /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(e);
const repeats = (cmds, i) => {
  const c = cmds[i];
  return cmds.ctlBroken === true || (c?.ctl ? Boolean(c.ctl.loop || c.ctl.fn || c.ctl.trap) : inFlow(flowStart(cmds), i));
};
// #384: ...but a subshell that surrounds the loop survives every iteration (`(for ...; do cd ..; done; find . -delete)`), so the climbs add up. The cd is lost each run only in a subshell opened INSIDE the repeating
// body, which the parser does not say; it is read from the commands the subshell holds: one of them that does not repeat (the `find` above, or a call of a function defined in it) was written outside the loop,
// so the subshell started before it. A subshell that holds only repeating commands (`for ...; do (cd ..); done`) is taken as inside the body (a loop nested inside a subshell inside another loop is not told apart, #373).
// `whole`: the text itself runs again (a file sourced from a loop), every subshell in it is inside the repetition.
const outerSubshells = new WeakMap();
const cdInSubshell = (c, cmds, whole = false) => {
  const ids = c?.grp ?? [];
  if (whole || ids.length === 0 || !cmds) return ids.length > 0;
  let outer = outerSubshells.get(cmds);
  if (!outer) {
    outer = new Set();
    for (let i = 0; i < cmds.length; i++) for (const id of cmds[i].grp ?? []) if (!outer.has(id) && !repeats(cmds, i)) outer.add(id);
    outerSubshells.set(cmds, outer);
  }
  return ids.some((id) => !outer.has(id)); // (every caller asks only for a command that repeats)
};
// Option names are compared without case, `_` or `-` (`AUTO_CD`, `auto-cd`, `noautocd`)
const optionWord = (w) => w.toLowerCase().replace(/[_-]/g, '');
// R17: AUTO_CD (zsh) / autocd (bash `shopt -s autocd`, BASHOPTS, `-O autocd`, a shebang option, eval'd text ...) runs a command word that names a directory as a cd, which is no cd command the walk sees.
// Instead of tracking where the option could be set, the WORD is looked at, whatever the option state: a command word that could be a directory at run time makes the directory unknown (from that
// command on, as far as the frame is concerned). That is a word that (a) is literal and names an existing directory, relative to any candidate cwd, or absolute; (b) is `..`, a lone `.` or ends in `/`;
// (c) is literal and equals an operand (or a leading part of one) of another mkdir / cp / mv / ln / install / git clone / tar / unzip on the line, which may have made that directory; (d) is only known at
// run time (`$D`, `$(pick)`, a glob) and stands alone as a command, unless the line knows its value, which is then judged by (a) to (c).
const DIR_MAKERS = new Set(['mkdir', 'cp', 'mv', 'ln', 'install', 'tar', 'bsdtar', 'gtar', 'unzip', 'rsync', 'ditto']);
// (the operands of the commands that may make a directory, listed once per command list: a long line asks about every command)
const trimTrailingSlashes = (o) => { let n = o.length; while (n > 0 && o[n - 1] === '/') n--; return o.slice(0, n); }; // (linear: a regex for a run of slashes is quadratic)
const makerOperands = new WeakMap();
function makerOps(cmds) {
  let list = makerOperands.get(cmds);
  if (list) return list;
  list = cmds.map((x) => {
    if (!x.argv?.length) return null;
    const y = unwrapBuiltin(x.argv).argv;
    const n = baseOf(y[0] ?? '');
    if (!(DIR_MAKERS.has(n) || (n === 'git' && y.slice(1).includes('clone')))) return null;
    return y.slice(1).filter((o) => !o.startsWith('-')).map((o) => o.replace(/^(?:\.\/)+/, '')).map(trimTrailingSlashes);
  });
  makerOperands.set(cmds, list);
  return list;
}
// (R18-F6/F8: an argument surely survives expansion when nothing in it is settled at run time. argv holds the dequoted words, so a quoted `"$X"` cannot be told from an unquoted one: any `$`, backtick or glob character,
// or an expansion that comes out empty, may vanish (an empty `$X`, `$@`, a glob without a match), and the command may then be lone. A file's own text is not expanded with the line's variables.)
// R19-F2: ...but only when the RAW text shows the word unquoted: a double-quoted word (`"$f"`, `"$@"`) or a single-quoted one never disappears, so `"$PYTHON" "$SCRIPT"` is no lone word. `unq` is the command's raw text with its quoted spans cut out.
// #380: the parser says which words are quoted in every occurrence (cmd.quotedWords); the raw-text search (`unq.includes`) matched the wrong token (`$P` inside the unquoted `$PYTHON`) and is kept only for a command the parser did
// not list. #383: a word with any quoting is kept by the shell even when it expands to nothing, except a quoted "$@" / "${@}" / "${a[@]}", which expands to no word at all.
const POSITIONALS = /\$\{?@|\[@\]/;
const mayVanish = (a, ctx, fromFile, unq, quoted, quotedPat) => {
  const e = fromFile ? a : expandRefs(a, ctx);
  if (!(e === '' || /[$`*?[(^<]/.test(e))) return false;
  // (#425 R1-F3 / R2-B1: a quoted word with an unquoted glob in it (`"$dir"/*.sh`, `""*`) may still expand to nothing under nullglob, whatever its quoted part says: the parser's mark settles it)
  if (quoted && quotedPat?.has(a)) return true;
  if (quoted) return !quoted.has(a) || POSITIONALS.test(a);
  return unq === null || unq.includes(a);
};
const unquotedText = (raw) => (typeof raw === 'string' ? raw.replace(/"(?:[^"\\]|\\[\s\S])*"|'[^']*'/g, ' ') : null);
function dirLikeWord(cmds, ci, ctx, bases, fromFile = false) {
  const c = cmds[ci];
  if (!c.argv?.length) return false;
  const u = unwrapBuiltin(c.argv);
  const w = u.argv[0] ?? '';
  if (w === '[' || w === '[[' || (w === '.' && u.argv.length > 1)) return false; // (the test builtin, and `. FILE`, which is source)
  // R18-F8: AUTO_CD runs a command of ONE word (zsh; bash: no other words after the name): `test -f x`, `supabase db reset`, `docs build` are programs, whatever folders exist. An argument that may vanish at run time does not count
  const unq = unquotedText(c.raw);
  const lone = u.argv.slice(1).every((a) => mayVanish(a, ctx, fromFile, unq, c.quotedWords, c.quotedPatternWords));
  if (!lone) return false;
  if (u.blind) return true; // (a wrapper whose next word is only known at run time)
  // (#288 CI H2: no directory name is longer than PATH_MAX (4 kB); a longer command word is not read as one. Reading it as one made the whole line be judged again in every assumed
  // directory, seconds of CPU on a 200 kB word; main has no AUTO_CD reading at all, and a crafted run-time word that collapses to a short name needs AUTO_CD, which is off by default)
  if (w.length > MAX_DIR_WORD) return false;
  // (a sourced file is judged on its own text: the line's variables are not what its assignments leave, R18-F6)
  const e = fromFile ? w : expandRefs(w, ctx);
  // (#352 merge of main: `exec {k}>f` / `{a[0]}>f`, an unquoted named-descriptor word right before `<` / `>`, opens a descriptor in zsh and bash >= 4.1 and is the command `{k}` in sh /
  // bash 3.2, which have no AUTO_CD. Only zsh with IGNORE_BRACES reads it as a plain word (a `[N]` subscript then a glob): it runs a cd only when a directory named `{name…}` is there or
  // made on the line. The brace is no run-time part here; the shell-parse side marks the line ctlBroken, so no cd on it is believed either)
  const fdWord = /^\{([A-Za-z_]\w*)(?:\[\d+\])?\}$/.exec(w);
  if (fdWord && typeof unq === 'string' && new RegExp(`(?:^|[\\s;&|(){}])${escapeRe(w)}(?=[<>])`).test(unq)) {
    const like = (n) => typeof n === 'string' && n.startsWith(`{${fdWord[1]}`) && n.endsWith('}');
    if (bases.some((d) => (ctx.readDir(d) ?? []).some((n) => like(n) && Array.isArray(ctx.readDir(pathsFor().join(d, n)))))) return true;
    return makerOps(cmds).some((ops, k) => k !== ci && ops !== null && ops.some((q) => like(String(q).replace(/^(?:\.\/)+/, '').split('/')[0])));
  }
  // (d) a run-time word, and a double-quoted word with no reference in it is literal text (`"a[@]"`)
  const rawWord = (c.raw ?? '').trim();
  const quotedLiteral = /^"[^"$`\\]*"$/.test(rawWord) || /^'[^']*'$/.test(rawWord);
  if (/[`$*?[{(]/.test(e) && !quotedLiteral) return true;
  // R18-F5: `~h` (a zsh named directory), `~u`, `~-`, `~+`, `~N`: a tilde word other than `~` and `~/..` is settled at run time
  if (w.startsWith('~') && w !== '~' && !w.startsWith('~/')) return true; // (the word as written: the line's expansion turns `~+` into a path)
  if (e === '..' || e === '.' || e.endsWith('/')) return true; // (b)
  const p = pathsFor();
  const places = isAbs(e) ? [p.normalize(e)] : bases.map((d) => p.join(d, e));
  if (places.some((q) => ctx.api.existsSync(q) && Array.isArray(ctx.readDir(q)))) return true; // (a)
  const bare = e.replace(/^(?:\.\/)+/, '');
  if (bare === '' || bare.startsWith('-')) return false;
  return makerOps(cmds).some((ops, k) => k !== ci && ops !== null && ops.some((q) => q === bare || q.startsWith(`${bare}/`))); // (c)
}
// The command a line word really runs, past `builtin` / `command` / `noglob` / `nocorrect` / zsh's `-` (and their flags, and one `--`): `builtin set -T`, `command -p -- shopt -s cdable_vars`.
// `blind`: a wrapper's next word is not a literal name (`builtin $S -T`), so what it runs is not known
function unwrapBuiltin(argv) {
  let k = 0;
  while (k < argv.length && (argv[k] === '-' || ['builtin', 'command', 'noglob', 'nocorrect'].includes(baseOf(argv[k])))) {
    if (argv[k++] === '-') continue; // (R13-F1: zsh's precommand modifier `-` runs the next word as a command, with no options of its own)
    while (k < argv.length && /^-[A-Za-z]*$/.test(argv[k])) k++;
    if (argv[k] === '--') k++;
  }
  const rest = k === 0 ? argv : argv.slice(k);
  return { argv: rest, blind: k > 0 && rest.length > 0 && !literalCommand(rest[0]) };
}
// R15-F1: the command a line word really runs, past the wrappers, decides whose shell the text runs in. source / . / eval run it in THIS shell (and a wrapper whose next word is only known at run time may be one of
// them: fail closed); a literal shell command word (bash, sh, zsh ...) surely starts a new one.
const NEW_SHELL_WORDS = new Set(['bash', 'sh', 'zsh', 'dash', 'ash', 'ksh', 'ksh93', 'mksh', 'pdksh', 'yash', 'rbash', 'fish', 'csh', 'tcsh']);
function runsInThisShell(c) {
  const u = unwrapBuiltin(c.argv);
  return u.blind || ['source', '.', 'eval'].includes(baseOf(u.argv[0] ?? ''));
}
function sourcesHere(c) {
  const u = unwrapBuiltin(c.argv);
  return u.blind || ['source', '.'].includes(baseOf(u.argv[0] ?? ''));
}
function startsNewShell(c) {
  const u = unwrapBuiltin(c.argv);
  return !u.blind && NEW_SHELL_WORDS.has(baseOf(u.argv[0] ?? ''));
}
// Why: a cd whose target a command computes is not always unknown. Modelled (an absolute directory, never a protected one unless the script / repo really is there; null = not one of these):
// the directory of the judged script file itself (`$(dirname "$0")`, `${0%/*}`, `$(dirname "${BASH_SOURCE[0]}")`, each also in `$(cd ... && pwd)`), the repo root a `.git` walk finds
// (`$(git rev-parse --show-toplevel)`, only for the first cd of the line), a fresh temp directory (`$(mktemp -d)`, `$TMPDIR`), `$(pwd)` / `$PWD`. `$0` of a sourced file is its parent's, so it is not modelled.
const SELF_DIR = String.raw`\$\(\s*dirname\s+(?:--\s+)?"?\$(?:\{?(0|BASH_SOURCE(?:\[0\])?)\}?)"?\s*\)`;
const SELF_RES = [new RegExp(`^(?:${SELF_DIR}|\\$\\{(0|BASH_SOURCE(?:\\[0\\])?)%/\\*\\})(/[\\w./-]*)?$`), new RegExp(`^\\$\\(\\s*cd\\s+"?(?:${SELF_DIR})"?\\s*(?:&&|;)\\s*pwd(?:\\s+-[LP])?\\s*\\)(/[\\w./-]*)?$`)];
// A script word built from the judged script's own directory (`"$(dirname "$0")/helper"`, `"$(cd "$(dirname "$0")" && pwd)/helper"`, `"${0%/*}/helper"`): the same model
// as a cd to that directory, with the same refusals (null when the word is not one of these, or the model cannot vouch for it)
function selfPathWord(t, cmds, idx, ctx) {
  return SELF_RES.some((re) => re.test(t)) ? modelledCd(t, cmds, idx, ctx) : null;
}
// does the line (or its environment model) bind, or may it bind, one of these variable names?
function lineTouches(names, cmds, ctx) {
  return ctx.unknownAll || names.some((n) => Object.hasOwn(ctx.vars, n) || ctx.unknownVars.has(n) || ctx.pickUnknown.has(n) || ctx.srcChanged.has(n)
    || cmds.some((c) => Object.hasOwn(c.env ?? {}, n) || c.argv.some((a) => a === n || a.startsWith(`${n}=`) || a.startsWith(`${n}+=`) || a.startsWith(`${n}[`))));
}
// The names that move where git finds its repository or its configuration.
const GIT_MOVERS = ['GIT_CONFIG_PARAMETERS', 'PATH', 'HOME', 'XDG_CONFIG_HOME', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_CONFIG', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_COUNT', 'GIT_COMMON_DIR', 'GIT_CEILING_DIRECTORIES'];
// a path a git file names (`gitdir:`, `commondir`), seen from the folder that file stands in; a drive path is absolute on Windows
const pointedFrom = (dir, p) => (isAbs(p) ? pathsFor().normalize(p) : pathsFor().join(dir, p));
// The texts of a git directory's own configuration (the common directory's `config` for a linked worktree, and `config.worktree`); one that cannot be read is not a string (null: it is there)
function gitDirConfigs(gitdir, mayBeLinked, ctx) {
  // (R1-F1: a linked worktree's own git dir holds no `config`: the common dir's is the one that counts, and an absent one is skipped; any other git dir's config must be readable)
  const own = pathsFor().join(gitdir, 'config');
  const common = mayBeLinked ? ctx.readText(pathsFor().join(gitdir, 'commondir')) : null;
  const linked = typeof common === 'string' && common.trim() !== '';
  const configs = linked ? [pathsFor().join(pointedFrom(gitdir, toPosix(common.trim())), 'config'), ...(ctx.api.existsSync(own) ? [own] : [])] : [own];
  // (the per-worktree file `config.worktree` is read when extensions.worktreeConfig is on: its core.worktree moves the root too)
  return [...configs, pathsFor().join(gitdir, 'config.worktree')].filter((q, qi) => qi < configs.length || ctx.api.existsSync(q)).map((q) => ctx.readText(q) ?? (ctx.api.existsSync(q) ? null : undefined));
}
// (a worktree key anywhere, with or without a value and past any whitespace git skips (isspace: also \f \v \r), an include of another file, or a file that cannot be read: the root may be elsewhere)
const mayMoveRoot = (texts) => texts.some((x) => typeof x !== 'string') || texts.some((x) => /(?:^|\])\s*worktree(?:config)?\s*(?:=|$)/mi.test(x) || /^\s*\[\s*include/mi.test(x));
// The walk git does from `start` for its repository: { root, gitdir, linked }; { gitdir, linked } for a folder that is itself a git directory; null for a `.git` file that names none; undefined when there is none
function findRepo(start, ctx) {
  for (let d = start, n = 0; n < 64; n++) {
    const dotgit = pathsFor().join(d, '.git');
    if (ctx.api.existsSync(dotgit)) {
      const text = ctx.readText(dotgit);
      if (typeof text !== 'string') return { root: d, gitdir: dotgit, linked: false }; // (a directory)
      const g = /^gitdir:\s*(.+?)\s*$/m.exec(text);
      return g ? { root: d, gitdir: pointedFrom(d, toPosix(g[1])), linked: true } : null;
    }
    if (['HEAD', 'objects', 'refs'].every((n) => ctx.api.existsSync(pathsFor().join(d, n)))) return { gitdir: d, linked: true }; // (#373: all three, as git's own check: a case-insensitive disk finds `head` for HEAD, which alone would make an ordinary folder read as a git directory)
    const up = pathsFor().dirname(d);
    if (up === d) break;
    d = up;
  }
  return undefined;
}
// The repo root a `.git` walk finds from `start` (a directory or a file): a directory; undefined when none is found; null when the repository's own configuration may move the root (core.worktree, an include)
function gitRootFrom(start, ctx) {
  const repo = findRepo(start, ctx);
  if (repo === undefined) return undefined;
  // (R1-F3: git also finds a repository when the directory is itself a git directory, and honours its core.worktree: a walk that meets one reads the root as unknown)
  if (!repo?.root) return null;
  const texts = gitDirConfigs(repo.gitdir, repo.linked, ctx);
  // (the user's and the XDG config count too)
  const xdg = ctx.env.XDG_CONFIG_HOME && isAbs(toPosix(ctx.env.XDG_CONFIG_HOME)) ? toPosix(ctx.env.XDG_CONFIG_HOME) : pathsFor().join(ctx.homePosix, '.config');
  const users = [pathsFor().join(ctx.homePosix, '.gitconfig'), pathsFor().join(xdg, 'git/config')];
  for (const q of users) if (ctx.api.existsSync(q)) texts.push(ctx.readText(q));
  return mayMoveRoot(texts) ? null : repo.root;
}
// #1796: with no git directory or work tree named, git still takes the tree from the repository's own config (core.worktree, relative to the git directory; an include or the user's config moves nothing).
// The folders its values name; null when one is no plain literal, or a config that is there cannot be read. An absent one names none: every plain `git rm` comes here.
function configWorkTrees(start, ctx) {
  const repo = findRepo(start, ctx);
  if (!repo) return [];
  const out = [];
  const texts = gitDirConfigs(repo.gitdir, repo.linked, ctx);
  if (texts.includes(null)) return null;
  for (const line of texts.flatMap((t) => (typeof t === 'string' ? t.split('\n') : []))) {
    const kv = /(?:^|\])\s*worktree\s*(?:=(.*))?$/is.exec(line);
    if (!kv) continue;
    // (trimmed first: optional blanks around the value in the pattern backtrack badly on a long run of them)
    const plain = /^(?:"([^"\\]*)"|([^"\\#;]*))$/.exec((kv[1] ?? '').trim());
    const value = plain?.[1] ?? plain?.[2];
    if (!value || value.startsWith('~')) return null;
    out.push(pointedFrom(repo.gitdir, value));
  }
  return out;
}
function modelledCd(t, cmds, idx, ctx) {
  if (/(?:^|\/)\.\.(?:\/|$)/.test(t)) return null; // (a suffix that climbs is not modelled)
  const sub = (x) => x ?? '';
  const earlierMove = cmds.slice(0, idx).some((c) => c.depth === 0 && c.argv.length && (CD_CMDS.has(baseOf(c.argv[0])) || ['source', '.'].includes(baseOf(c.argv[0]))));
  const touched = (names) => lineTouches(names, cmds, ctx);
  for (const [ri, re] of SELF_RES.entries()) {
    const m = re.exec(t);
    if (!m) continue;
    const which = ri === 0 ? (m[1] ?? m[2]) : m[1];
    const self = which === '0' ? ctx.selfZero : ctx.selfBash;
    if (!self || which === undefined) return null;
    // ($0 is the word the script was started with: a relative one is read from the cwd at that moment, which an earlier cd in the script has moved)
    if (!ctx.selfAbs && earlierMove) return null;
    // (something earlier in the script may have changed $0: BASH_ARGV0 / `0=` assigned, or code run by source / . / eval)
    if (touched(['BASH_ARGV0']) || cmds.some((c) => Object.hasOwn(c.env ?? {}, '0') || c.argv.some((a) => /^0\+?=/.test(a))) || cmds.slice(0, idx).some((c) => ['source', '.', 'eval'].includes(baseOf(c.argv[0] ?? '')))) return null;
    // (R17: a relative $0 gives a relative dirname (`scripts/run` -> `scripts`), a bare name the shell may read through CDPATH or cdable_vars: known only when it is written `./scripts` / `../x` / `.`)
    if (!ctx.selfAbs && !ctx.selfDirLit) return null;
    return pathsFor().normalize(pathsFor().join(pathsFor().dirname(self), sub(m[m.length - 1])));
  }
  let m = /^\$\(\s*git\s+rev-parse\s+--show-toplevel\s*\)(\/[\w./-]*)?$/.exec(t);
  if (m) {
    // Why: the root is where a `.git` is found walking up from the directory the line starts in: only before any cd / source, with nothing on the line able to redirect git (PATH, GIT_*, HOME, XDG_CONFIG_HOME), and no core.worktree in the repo config
    if (earlierMove || cmds.slice(0, idx).some((c) => (baseOf(c.argv[0] ?? '') === 'git' && c.argv[1] !== 'rev-parse') || /\.git\b|gitconfig/i.test(c.raw ?? '') || Object.keys(c.env ?? {}).some((k) => /^GIT_CONFIG_(?:KEY|VALUE)_/.test(k)))
      || touched(['GIT_CONFIG_PARAMETERS', 'PATH', 'HOME', 'XDG_CONFIG_HOME', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_CONFIG', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_COUNT', 'GIT_COMMON_DIR', 'GIT_CEILING_DIRECTORIES'])) return null;
    const root = gitRootFrom(ctx.cwd, ctx);
    return typeof root === 'string' ? pathsFor().normalize(pathsFor().join(root, sub(m[1]))) : null;
  }
  m = /^(?:\$\(\s*mktemp\b([^()`]*)\)|`\s*mktemp\b([^()`]*)`)(\/[\w./-]*)?$/.exec(t);
  if (m) {
    // Why: `mktemp -d` makes a directory in $TMPDIR (or /tmp); a template WITHOUT -t is relative to the cwd, -p / --tmpdir names a directory
    const args = (m[1] ?? m[2] ?? '').trim().split(/\s+/).filter(Boolean);
    const flags = args.filter((a) => a.startsWith('-'));
    const hasT = flags.some((a) => /^-[A-Za-z]*t/.test(a));
    if (flags.some((a) => /^-[A-Za-z]*p|^--tmpdir/.test(a)) || args.some((a) => /[\/~$`\\]/.test(a)) || (args.some((a) => !a.startsWith('-')) && !hasT) || touched(['TMPDIR'])) return null;
    if (ctx.env.TMPDIR && (ctx.hit(ctx.env.TMPDIR) || ctx.hitAncestor(ctx.env.TMPDIR))) return null;
    // (the directory is modelled as a leaf of an unknown place: a `..` write on the line may climb out of it to anywhere, so then the cd stays unknown)
    const UP = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
    if (cmds.some((c) => (c.redirects ?? []).some((q) => UP.test(q.target ?? '')) || (c.wrapperOuts ?? []).some((q) => UP.test(q.target ?? '')) || c.argv.slice(1).some((a) => UP.test(a)))) return null;
    return pathsFor().join('/tmp/.mktemp', sub(m[3]));
  }
  m = /^\$\{?TMPDIR\}?(\/[\w./-]*)?$/.exec(t); // (no default: \`${TMPDIR:-x}\` and an unset or empty TMPDIR are unknown)
  if (m && !touched(['TMPDIR'])) {
    const v = ctx.env.TMPDIR;
    if (typeof v === 'string' && v !== '' && isAbs(toPosix(v)) && !/[$`*?[{]/.test(v)) return pathsFor().normalize(pathsFor().join(toPosix(v), sub(m[1])));
    return null;
  }
  m = /^(?:\$\(\s*pwd(?:\s+-[LP])?\s*\)|\$PWD|\$\{PWD\})(\/[\w./-]*)?$/.exec(t);
  if (m && !earlierMove && !touched(['PWD', 'OLDPWD'])) return pathsFor().normalize(pathsFor().join(ctx.cwd, sub(m[1])));
  return null;
}
// Why: these write into the directory they run in without naming a file (an archive extracts there, curl -O / wget save there, git rewrites the work tree): in a rerun that assumes a protected directory they count as writes.
const GIT_QUIET = new Set(['status', 'log', 'diff', 'show', 'add', 'commit', 'branch', 'fetch', 'rev-parse', 'rev-list', 'remote', 'ls-files', 'grep', 'blame', 'describe', 'tag', 'push', 'shortlog', 'ls-tree', 'cat-file', 'merge-base', 'symbolic-ref', 'for-each-ref', 'name-rev', 'config', 'version', 'help']);
// Why: a zsh script finds its own directory with `${0:A:h}` (symlinks resolved), `${0:a:h}`, `${0:h}`, repeated `:h`, or `${${(%):-%x}:A:h}` / `%N`, then `HERE=...; source "$HERE/lib.sh"` or `DIR="${HERE:h}"`.
// For a file run as a zsh script these are its own directory, as `${0%/*}` is for bash (same conditions as modelledCd); the words are rewritten to that directory before anything reads
// them, so a sourced sibling can be followed. Positive only: bash reads `${0:A:h}` as a substring, a function body has its own $0 in zsh, and a $0 that may have changed stays a run-time value.
const ZSH_SELF_RE = /\$\{(?:0|\$\{\(%\):-%[xN]\})((?::[Aah])+)\}/g;
const ZSH_VAR_RE = /\$\{([A-Za-z_]\w*)((?::[aht])+)\}/g;
const PLAIN_ABS = /^\/[\w@%+=,./-]*$/;
function functionRanges(raw) { // [start, end] of every brace-group function body; null when a definition has another shape (a subshell body, a call that looks like one)
  const ranges = [];
  const re = /(?:\bfunction\b\s*(?:[\w.:@+-]+\s*)?(?:\(\s*\)\s*)?|(?:[\w.:@+-]+\s*)?\(\s*\)\s*)/g; // (named, `function name`, anonymous `() { }` / `function { }`)
  for (let m; (m = re.exec(raw)); ) {
    const start = m.index + m[0].length;
    if (raw[start] !== '{') return null;
    let depth = 0;
    let i = start;
    for (; i < raw.length; i++) { if (raw[i] === '{') depth++; else if (raw[i] === '}' && --depth === 0) break; }
    ranges.push([start, i]);
  }
  return ranges;
}
// Why: a name is believed only when every command of the script is one that never binds a shell name (an allowlist: zsh has many binders -- read, mapfile, getopts, print -v, printf -v, zparseopts,
// strftime -s, zstyle, sysread, zstat -A, vared, unset, let, declare ... -- and a function or an alias may call any of them), and nothing else rebinds it (`${N:=x}`, `N[1]=`, a loop variable, (( ))).
// A program run by path is another process. source / . are followed by absorbSourced, which knows what the file sets.
const NAME_SAFE = new Set(['cd', 'pushd', 'popd', 'echo', 'cat', 'ls', 'cp', 'mv', 'rm', 'mkdir', 'rmdir', 'touch', 'test', '[', '[[', 'true', 'false', ':', 'exit', 'node', 'npm', 'npx', 'git', 'grep', 'egrep', 'rg', 'sed', 'awk',
  'head', 'tail', 'sleep', 'kill', 'pkill', 'pgrep', 'lsof', 'curl', 'open', 'launchctl', 'id', 'du', 'find', 'tr', 'cut', 'wc', 'sort', 'uniq', 'tee', 'chmod', 'date', 'basename', 'dirname', 'pwd', 'jq', 'python3', 'xargs', 'source', '.']);
const noBindFlag = (c) => !c.argv.slice(1).some((a) => /^-[A-Za-z]*v/.test(a));
function onlyNonBinders(cmds) {
  return cmds.every((c) => {
    if (!c.argv.length) return true; // (plain assignments)
    const n = baseOf(c.argv[0]);
    if (n === 'print' || n === 'printf') return noBindFlag(c);
    return NAME_SAFE.has(n) || c.argv[0].includes('/');
  });
}
function mayRebind(name, cmds, raw) {
  const re = (s) => new RegExp(s.replaceAll('NAME', name));
  // (a `${...}` that mentions the name and assigns -- `${N:=x}`, `${N::=x}`, `${(flags)N=x}`, `${N+=}`)
  if (re('\\$\\{[^}]*\\bNAME\\b[^}]*=|\\$\\{!?NAME\\[|\\bNAME\\[[^\\]]*\\]\\+?=|\\b(?:for|select|foreach)\\s+NAME\\b|\\(\\([^)]*\\bNAME\\b|\\{NAME\\}\\s*(?:[<>]|&>)|\\bNAME\\+=').test(raw)) return true; // (`${N:=x}`, `N[1]=`, a loop variable, arithmetic)
  if (cmds.some((c) => implicitBindsOf(c).includes(name))) return true; // (`[[ x =~ y ]]` sets MATCH, `read` REPLY …: see implicitBindsOf)
  return !onlyNonBinders(cmds);
}
function modelZshSelfDirs(cmds, raw, ctx) {
  if (!ctx.selfZero || !ctx.selfZsh || !/:[Aaht][:}]/.test(raw)) return;
  if (raw.includes('::=') || /\$\{[^}]*(?:\b0\b|BASH_ARGV0)[^}]*=/.test(raw)) return; // (an expansion that assigns $0: not modelled at all)
  const ranges = functionRanges(raw);
  if (ranges === null || [...raw.matchAll(ZSH_SELF_RE)].some((m) => ranges.some(([a, b]) => m.index >= a && m.index <= b))) return;
  if (cmds.some((c) => Object.hasOwn(c.env ?? {}, '0') || Object.hasOwn(c.env ?? {}, 'BASH_ARGV0') || c.argv.some((a) => /^(?:0|BASH_ARGV0)\+?=|^BASH_ARGV0$/.test(a)))) return;
  const counts = new Map();
  for (const c of cmds) {
    for (const k of Object.keys(c.env ?? {})) counts.set(k, (counts.get(k) ?? 0) + 1);
    for (const a of c.argv) { const m = /^([A-Za-z_]\w*)\+?=/.exec(a); if (m) counts.set(m[1], (counts.get(m[1]) ?? 0) + 2); }
  }
  const from = flowStart(cmds);
  const known = new Map(); // names set once, unconditionally, to a plain absolute path
  const mods = (p, steps) => {
    let cur = p;
    for (const s of steps) cur = s === 'A' ? realResolve(cur, ctx.api) : s === 'a' ? pathsFor().normalize(cur) : s === 't' ? posix.basename(cur) : pathsFor().dirname(cur);
    return PLAIN_ABS.test(cur) ? cur : null;
  };
  for (const [i, c] of cmds.entries()) {
    // (a relative $0 is read from the cwd at that moment, which an earlier cd has moved; code run by source / . / eval may have assigned $0)
    const before = cmds.slice(0, i);
    const stable = (ctx.selfAbs || !before.some((x) => CD_CMDS.has(baseOf(x.argv[0] ?? '')))) && !before.some((x) => ['source', '.', 'eval'].includes(baseOf(x.argv[0] ?? ''))) && onlyNonBinders(before); // (setopt / emulate / set -o, functions and the like may change what $0 is)
    const runsCode = before.some((x) => ['source', '.', 'eval', 'exec'].includes(baseOf(x.argv[0] ?? '')));
    const fix = (w) => String(w)
      .replace(ZSH_SELF_RE, (m, ms) => {
        const steps = ms.slice(1).split(':');
        return stable && (ctx.selfAbs || steps[0] !== 'h') ? mods(pathsFor().normalize(ctx.selfZero), steps) ?? m : m;
      })
      .replace(ZSH_VAR_RE, (m, name, ms) => (known.has(name) && !runsCode ? mods(known.get(name), ms.slice(1).split(':')) ?? m : m));
    c.argv = c.argv.map(fix);
    // (a name that something on the script may rebind keeps its text: HERE="${0:A:h}" is not believed after `read HERE`)
    if (c.env) c.env = Object.fromEntries(Object.entries(c.env).map(([k, v]) => { const f = fix(v); return [k, f !== String(v) && mayRebind(k, cmds, raw) ? v : f]; }));
    if (c.redirects) for (const r of c.redirects) if (typeof r.target === 'string') r.target = fix(r.target);
    if (c.wrapperOuts) for (const r of c.wrapperOuts) if (typeof r.target === 'string') r.target = fix(r.target); // (#902: the wrapper files are words of the line too)
    const sure = !(inFlow(from, i) || c.depth > 0 || c.sep === '&&' || c.sep === '||' || c.sep === '|' || c.maybeBg === true || cmds[i + 1]?.sep === '|' || cmds[i + 1]?.sep === '&'); // (#529: maybeBg: dash may have run it in a child)
    if (!c.argv.length && sure) for (const [k, v] of Object.entries(c.env ?? {})) if (counts.get(k) === 1 && PLAIN_ABS.test(v) && !mayRebind(k, cmds, raw)) known.set(k, v);
  }
}

const PS_FILE_WRITERS = new Set(['set-content', 'add-content', 'clear-content', 'out-file', 'new-item', 'remove-item', 'copy-item', 'move-item', 'rename-item', 'set-item', 'tee-object', 'export-csv', 'export-clixml', 'sc', 'ac', 'ni', 'ri', 'cpi', 'mi', 'ren', 'rni', 'del', 'erase']);
function impliesCwdWrite(c, ctx) {
  const name = baseOf(c.argv[0] ?? '');
  const args = c.argv.slice(1);
  // R14-F1/F2: on the PowerShell route a directory only known at run time makes EVERY command that is not read-only a possible write there (deny by default: a parameter spelled `-Path:..\x` or `-OutFile`, an unlisted
  // writer such as iwr / Expand-Archive / Start-Transcript, an alias, all write relative to the unknown folder). PS_FILE_WRITERS below is only the narrower reading for the other routes.
  if (ctx?.shell === 'powershell') return c.argv.length > 0 && !isReadOnly(c, ctx);
  if (['tar', 'bsdtar', 'gtar', 'unzip', '7z', '7za', '7zz', 'cpio', 'bsdcpio', 'pax', 'ar', 'jar', 'unrar', 'unar', 'unxz', 'unzstd', 'bunzip2', 'gunzip', 'patch', 'ditto', 'wget', 'svn', 'hg'].includes(name)) return true;
  if (['gzip', 'xz', 'bzip2', 'zstd', 'lz4'].includes(name)) return true; // (compress or decompress, in place)
  const relOperand = args.some((a) => !a.startsWith('-') && !/^(?:\/|~)/.test(a.replace(/^\w+=/, '')));
  if (['touch', 'mkdir', 'tee', 'truncate', 'rm', 'rmdir', 'mkfifo', 'mknod', 'chmod', 'chown', 'dd'].includes(name)) return relOperand;
  // (PowerShell's file writers, and their aliases, write a relative operand into the directory they run in too)
  if (PS_FILE_WRITERS.has(name)) return args.some((a) => !a.startsWith('-') && !/^(?:\/|~|[A-Za-z]:[\\/])/.test(a));
  if (['sed', 'gsed'].includes(name) && args.some((a) => inPlaceFlag(a))) return relOperand;
  if (['perl', 'ruby'].includes(name) && args.some((a) => /^-[A-Za-z]*i/.test(a))) return relOperand; // (in-place edit)
  if (name === 'find') return args.some((a) => FIND_UNSAFE.test(a)); // (-delete, -exec, -fprint ...: a write in the directory it runs in)
  if (name === 'curl') return args.some((a) => /^-[A-Za-z]*[OoJ]/.test(a) || /^--(?:output|remote-name|remote-header-name)/.test(a));
  if (name === 'git') {
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) i += ['-c', '-C', '--git-dir', '--work-tree', '--namespace'].includes(args[i]) ? 2 : 1;
    return !GIT_QUIET.has(args[i] ?? '');
  }
  return false;
}
const FIND_UNSAFE = /^-(?:delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)$/;
const SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh', 'pwsh', 'powershell', 'cmd']);
// For these only the destination (last word, or -t DIR) can change a protected file; reading one into /tmp is fine.
const DEST_ONLY = new Set(['cp', 'rsync', 'install']);
// #128 R1-F2: the DEST_ONLY commands that make a HARD LINK to a source (cp -l / --link, rsync --link-dest=DIR): the new name is the same file, so a later
// write to it rewrites a protected one (transcripts have no inode set to compare, hitInode). Their sources are judged like their destination. (ln, link and
// pax -rwl name their sources as words of a command that is not DEST_ONLY: every word counts for them already.)
const makesHardLinks = (c) => {
  const name = baseOf(c.argv[0] ?? '');
  const args = c.argv.slice(1);
  if (name === 'cp') return args.some((a) => a === '--link' || a.startsWith('--link=') || (/^-[A-Za-z]+$/.test(a) && a.includes('l')));
  if (name === 'rsync') return args.some((a) => a === '--link-dest' || a.startsWith('--link-dest='));
  return false;
};
const MOVERS = new Set(['mv', 'ln', 'ditto']); // any named protected path counts, and so does DEST/basename(SRC)
const NOT_WRITERS = new Set(['cd', 'pushd', 'popd', 'export', 'declare', 'typeset', 'local', 'readonly', 'unset', 'set', 'shift', 'read', 'wait', 'true', 'false', ':', 'exit', 'return', 'test', '[', '[[', 'source', '.']);
const WRITE_OPS = new Set(['>', '>>', '>|', '>&', '&>', '&>>', '<>']);
// (R1-F1 #288: `${_` not followed by a name character, with no search for the closing brace: the old `${_:…}` alternative backtracked quadratically on a repeated `${_:`; this over-matches (`${_x}` stays out, `${_:-w}` is in) and is linear)
const LAST_WORD_RE = /\$(?:_|\{_)(?![A-Za-z0-9_])/; // `$_` / `${_}`: the last word of the previous command (not `$_x`)
// R7-F3 (#266): an arithmetic context on a line that names a protected file: `$((`, `((`, `$[`, a `let` word, a numeric test operator word (`-eq`, `-lt` ...), an integer declaration (`typeset -i`, `declare -i`, `local -i`, `integer`) and a lone `_` in ANY spelling (bare, quoted, escaped or assigned:
// `${x:_}`, `$a[_]`, `printf %d "_"`, `n=_`, `[ "_" -gt 0 ]` read it as arithmetic; any `_` not touching a letter, digit or `_` fails closed; `$_` and `${_}` are expansions of the last word, not a name, and are judged by LAST_WORD_RE). Each alternative is a literal, a lookaround or a one-class run, so the scan is linear.
// #1621: a quote opens the let / integer word too (`eval 'let x=1'; cat <protected file>` was allowed): `'` and `"` join the lead-in class of that alternative only, here and in ARITH_CONTEXT_NO_TEST (fail closed; maskQuotedLet still turns the prose word of a known-safe line into `lXt` first). #1636: the integer-declaration alternative gets the same quote lead-in (`eval 'typeset -i n=y'`), and ARITH_SECOND_LOOK (below ARITH_CONTEXT_NO_TEST) catches a quote or backslash inside or right after the word.
const ARITH_CONTEXT = /\(\(|\$\[|(?:^|[\s;&|(){`'"])(?:let|integer)(?=\s)|(?:^|[\s;&|(){`'"])(?:typeset|declare|local)\s+-[A-Za-z]*i|\s-(?:eq|ne|lt|gt|le|ge)(?=[\s;&|)]|$)|(?<![$\p{L}\p{N}_]|\$\{)_(?![\p{L}\p{N}_])/u; // (#685: the operator word also ends at `;` `&` `|` `)` or the line end: `printf %d 1 -lt; ls …` hands zsh printf the word `-lt` to evaluate)
// Items 5b/10 (guard false refusals): the line as the arithmetic gate reads it. The JavaScript of `node -e` / `-p` PROGRAM, when PROGRAM is the whole of one word, written at command position with nothing before it
// that can open an unpaired quote, a comment, an expansion or a heredoc (no `#`, `$`, backslash, backtick or `<<`, and quotes that pair up (#1637): `node -e …` first on the line, after `cd /repo && ` or after `grep 'x' F | `), is not shell code: in a SINGLE-quoted program `((` and a `let` word are no arithmetic, in a DOUBLE-quoted
// program with no `$` and no backtick in it (so no expansion can run) and no backslash (one makes the word be read as written) a `((` and a `let` word (#1621) are none. Only those spellings are rewritten: `$((`, `$[`, a lone `_`, `((` / let in shell code, a program word with an
// unquoted part and every other match of ARITH_CONTEXT are read as written.
const INLINE_NODE_WORD = /(?<=^|[;&|(\n]\s*)node(?:js)?\s+(?:-e|-p|--eval|--print)\s+(?:'([^']*)'|"((?:[^"\\$`]|\\[^$`])*)")(?=\s|$|[;&|)])/g;
// #1603: the English word `let` / `integer` inside a quoted argument (`agent-log publish --line '… let Claude close …'`) is prose, not the shell builtin. Only those alternatives, and only when ALL hold (else the line is read as written): the parse is complete;
// the raw line has no `<<`, process substitution or unquoted `#`, no `$`, backtick or backslash anywhere but INSIDE a single-quoted span (#1637: single-quoted text is literal, so `rg 'let \w+' DIR` stays prose; an unquoted or double-quoted one can expand or escape), and its quotes pair up (quoteSpans, a simple scan, as for the node -e rewrite below); and EVERY command is known not to evaluate its argument text as shell code: the installed pipeline CLI (`node <…>/pipeline.mjs`, no `job`, `--` or
// `--test-cmd`, which run their words), a read-only lister, a plain `cd DIR` / `cd -- DIR` (#1621) or a plain `sort` / `uniq` / `jq` (#1637), plain (no env prefix, wrapper, pager / preprocessor option, group or substitution). The word is rewritten in place (same length: `lXt`), so every other alternative of ARITH_CONTEXT is unchanged.
// #1637: the whole-word set is let, integer, typeset, declare and local, so the second look (ARITH_SECOND_LOOK, which reads the line without its quotes) does not fire on prose like `rg 'local' -i DIR`. #1704: sed and awk are no-evaluators ONLY in the narrow forms of printsOnly (below), as are `true` / `false` / `:` with no arguments; any other sed script (its `e` command runs a shell) or awk call (`system()`, a pipe, getline, a redirect, an indirect or `@include`d function, a `-f` program file) is not one; sort refuses any word starting `--co` (`--compress-program` runs a program and GNU accepts abbreviations such as `--comp`) and a bare `--c` / `--c=…` (ambiguous, sort rejects it; kept refused to fail closed); R1-B2: `--check` runs nothing and stays accepted. R1-B1: the second look is also skipped when every command is such a no-evaluator (see the gate before the arithmetic deny).
// #1642: a literal `$HOME/` / `${HOME}/` is the home folder, as ~ is (the R19 home rule below): it does not count as a `$` that turns the mask off, unquoted or double-quoted, so `rg -F "… 'let x=1'" "$HOME/.claude/pipeline"`
// is read like its ~ spelling. No command on such a line can set HOME (an env prefix or an assignment is no no-evaluator). Any other name, `${HOME…}` with an operator, `$HOME` with no `/` after it, and every other expansion keep the mask off.
const HOME_PREFIX = /\$(?:HOME|\{HOME\})(?=\/)/g;
const noHome = (s) => s.replace(HOME_PREFIX, '');
// HOME named anywhere but in a literal `$HOME/`, as written or with the quotes removed (`HOME=…`, `read H''OME`, `for HOME in`): the line may set it.
// A longer name (JAVA_HOME, HOMEBREW) is not HOME. Any other letter before it still counts: bash takes an option value written onto its letter (`printf -vHOME`, `read -aHOME`).
const homeNamed = (line) => [line, line.replace(/['"\\]/g, '')].some((l) => /(?<!_)HOME(?!\w)/.test(noHome(l)));
const homeAsTilde = (raw) => (homeNamed(raw) ? raw : noHome(raw)); // (#1685)
const QUOTED_WORD = /(?<!\w)(let|integer|typeset|declare|local)(?!\w)/g;
const MASKED_WORD = { let: 'lXt', integer: 'inXeger', typeset: 'tXpeset', declare: 'dXclare', local: 'lXcal' };
// #1704 (failure caught: `rg 'let x' DIR || true`, `… | sed -n '1,40p'`, `… | awk '{print}'` refused as arithmetic): `sed -n` with one plain print, or awk with at most a field separator and exactly one program that can run and open nothing
const PRINT_SCRIPT = /^(?:\d+(?:,(?:\d+|\$))?)?p$/;
const AWK_RUNS = /system|getline|[|<>@\\]/;
function printsOnly(c) {
  const name = bareName(c.argv[0]);
  const args = c.argv.slice(1);
  if (name === 'true' || name === 'false' || name === ':') return args.length === 0;
  if (name === 'sed' || name === 'gsed') return args.length === 2 && args[0] === '-n' && PRINT_SCRIPT.test(args[1]);
  if (name !== 'awk' && name !== 'gawk' && name !== 'mawk') return false;
  const rest = args[0] === '-F' ? args.slice(2) : args[0]?.startsWith('-F') ? args.slice(1) : args;
  return rest.length === 1 && !rest[0].startsWith('-') && !AWK_RUNS.test(rest[0]);
}
const evaluatesNoText = (c, ctx) => (c.depth ?? 0) === 0 && !c.wrapped && !c.spawn && !c.fanWords && !c.viaRunner && Object.keys(c.env ?? {}).length === 0 && (
  (c.argv[0] === 'node' && baseOf(c.argv[1] ?? '') === 'pipeline.mjs' && isPipelineTool(c.argv[1], ctx) && c.argv[2] !== 'job' && !c.argv.slice(2).some((w) => w === '--' || w === '--test-cmd' || w.startsWith('--test-cmd=')))
  || (LISTERS.has(bareName(c.argv[0])) && !['less', 'more', 'bat', 'most', 'pg', 'view'].includes(bareName(c.argv[0])) && !c.argv.some((w) => /^--(?:pre|pre-glob|pager|preprocessor)(?:=|$)/.test(w)))
  || plainCd(c) // (R1-B1 #1621: a plain `cd DIR` evaluates nothing, so `cd DIR && rg 'let '` keeps its quoted word masked)
  || printsOnly(c) // (#1704)
  || ['uniq', 'jq'].includes(bareName(c.argv[0])) || (bareName(c.argv[0]) === 'sort' && !c.argv.some((w) => /^--c(?:o|=|$)/.test(w)))); // (#1637; R1-B2: `--check` runs nothing)
// The quoted spans of `s` as [open, close, quote] triples, or null when a quote is unpaired. #1672: escape-aware as the shell is: outside quotes and inside double quotes a backslash escapes (skips) the next character, inside single quotes nothing does
// (`-e "<<\"EOF"` is ONE span). R1-B1: an ANSI-C body (`$'` outside quotes) is scanned with its backslash escapes, as the shell reads it (`-e $'\t<<'` is one span); an unterminated one, or a `$'` right after another `$` (`$$'`: is it
// the pid and a plain quote, or an ANSI-C quote?), returns null, so every caller fails closed. The `$` stays in the unquoted text, so maskQuotedLet and arithView still give the line up.
function quoteSpans(s) {
  const spans = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\') { i++; continue; }
    if (s[i] === '$' && s[i + 1] === "'") {
      if (s[i - 1] === '$') return null;
      let j = i + 2;
      for (; j < s.length && s[j] !== "'"; j++) if (s[j] === '\\') j++;
      if (j >= s.length) return null;
      spans.push([i + 1, j, "'"]);
      i = j;
      continue;
    }
    if (s[i] !== "'" && s[i] !== '"') continue;
    let j = s.indexOf(s[i], i + 1);
    if (s[i] === '"') for (j = i + 1; j < s.length && s[j] !== '"'; j++) if (s[j] === '\\') j++;
    if (j < 0 || j >= s.length) return null;
    spans.push([i, j, s[i]]);
    i = j;
  }
  return spans;
}
// #1810 #1917: only a switch-off that surely ran, in this shell, before anything else on the line is no mention of the option: it is stepped over from the start of the text, as is a `cd` to a plain word ended by `;`
// or a newline (after `&&` the rest might not run). One ended by `&&` does not count when a single `&` may put its list in the background (a subshell). Every other mention still counts as on.
// zsh's option names are read in any case with any underscores, `dotglob` as `globdots` (#1874 #1899); bash's `shopt` name is not.
const DOT_OFF = /[ \t\n]*(?:cd[ \t]+[\w./~][\w./~-]*[ \t]*[;\n]|(?:shopt[ \t]+-u[ \t]+dotglob|(?:unsetopt[ \t]+|setopt[ \t]+[nN]_*[oO]_*)(?:[gG]_*[lL]_*[oO]_*[bB]_*[dD]_*[oO]_*[tT]_*[sS]|[dD]_*[oO]_*[tT]_*[gG]_*[lL]_*[oO]_*[bB]))[ \t]*(?:;|\n|&&|$))/y;
function withoutDotOff(raw) {
  const backgrounds = /(?<![&<>])&(?![&>])/.test(raw); // (a quoted `&` counts too: that only refuses)
  let from = 0;
  for (DOT_OFF.lastIndex = 0; DOT_OFF.test(raw) && !(backgrounds && raw.startsWith('&&', DOT_OFF.lastIndex - 2));) from = DOT_OFF.lastIndex;
  return raw.slice(from);
}
function maskQuotedLet(raw, cmds, ctx) {
  if (raw.search(QUOTED_WORD) < 0 || /<<|[<>]\(/.test(raw) || cmds.truncated || cmds.dynamic || cmds.ctlBroken || !cmds.length || !cmds.every((c) => evaluatesNoText(c, ctx))) return raw;
  const spans = quoteSpans(raw);
  if (!spans) return raw;
  let out = '';
  let at = 0;
  for (const [i, j, q] of spans) {
    const unquoted = raw.slice(at, i);
    const inner = raw.slice(i + 1, j);
    if (/[#$`\\]/.test(noHome(unquoted)) || (q === '"' && /[$`\\]/.test(noHome(inner)))) return raw; // (an unquoted comment: a quote scan cannot tell what it hides)
    out += unquoted + q + inner.replace(QUOTED_WORD, (w) => MASKED_WORD[w]) + q;
    at = j + 1;
  }
  const rest = raw.slice(at);
  return /[#$`\\]/.test(noHome(rest)) ? raw : out + rest;
}
function arithView(line, cmds, ctx) {
  const raw = maskQuotedLet(line, cmds, ctx);
  return raw.replace(INLINE_NODE_WORD, (all, single, double, at) => {
    const before = raw.slice(0, at);
    if (/[#$\\`]|<</.test(before) || !quoteSpans(before)) return all; // (R1-B3 / R1-F1: a comment, an expansion, an escape or a heredoc anywhere before the word, or a quote that does not pair up (#1637: paired quotes are fine, `grep 'x' F | node -e '…'`): a quote scan cannot tell where the shell is quoted once those are in play, so the line is read as written)
    const head = all.slice(0, all.search(/['"]/));
    if (single !== undefined) return `${head}'${single.replace(/\((?=\()/g, '( ').replace(/(?<!\w)let(?=\s)/g, 'lXt')}'`;
    if (double.includes('\\')) return all;
    return `${head}"${double.replace(/\((?=\()/g, '( ').replace(/(?<!\w)let(?=\s)/g, 'lXt')}"`; // (R1-B2 #1621: the same `let` mask as the single-quoted program; this branch already has no `$`, backtick or backslash)
  });
}
// #359 PR B: the arithmetic gate reads a view of the line in which `((`, the let / integer words and the numeric operator words are hidden (same length) ONLY inside text proven to be data: JavaScript in a quoted heredoc or `node -e`, a
// pipeline, `gh` or `jq` argument, a search pattern. All of it is needed: a complete parse, nothing shadowed, EVERY command at every depth running no text as shell (noShellText), literal text with a proven owner (a quoted heredoc body outside every substitution, or a
// whole-word literal quote in a command tiled onto the line) and a consumer that only reads it. Any doubt hides nothing. `$((`, `$[` and a lone `_` stay visible everywhere. Of a `git` command only what follows `commit` in the
// plain commit (PLAIN_COMMIT, and the heredoc body that is its message) is hidden; every other form keeps the refusal, on purpose. A body read inside a substitution is hidden only as that message or as ASSIGNED_CAT.
const DATA_FILE = /\.(?:[cm]?[jt]sx?|py|md|txt|sql|css|html|jsonl?|csv|patch|diff|log)$/i; // (no extensionless name, no .sh: nothing a shell runs)
const PACKAGE_JSON = /(?:^|[/\\])package\.json$/i; // (npm runs its scripts in a shell)
const SPAWNS = /child_process|execSync|execFile|spawn|subprocess|popen|\bos\.exec|\bpty\b|\bsystem\b/i;
// ... or reaches one through a computed name: attribute or module lookup, evaluated text, `require` / `import` of anything but one plain literal. A name built from pieces in other ways (an alias of require, Reflect.get) is the accepted risk
// (#373), not covered. Every branch is linear: no nested quantifier, and a literal's scan ends at its next quote.
const COMPUTED = /getattr|__import__|importlib|\beval\s*\(|(?<![\w$.])exec\s*\(|\bnew\s+Function\b|\bFunction\s*\(|\b(?:require|import)\s*\((?!\s*(?:'[^'\\\n]*'|"[^"\\\n]*"|`[^`\\$\n]*`)\s*\))|process\.binding|\bprocess\s*\[|\bglobalThis\s*\[|\bexec(?:l|le|lp|lpe|v|ve|vp|vpe)\b|__dict__|\bvars\s*\(|\bglobals\s*\(|\blocals\s*\(|__builtins__|sys\s*\.\s*modules|constructor|getBuiltinModule|mainModule|\bdlopen\b|\b_load\b|_linkedBinding|startfile/;
const reachesSpawn = (text) => SPAWNS.test(text) || COMPUTED.test(text);
// Those two name ways out and can always miss one, so program text the guard can read is safe only when EVERY import is on a short list. JavaScript: a static import or a `require` of one plain literal; a file that is only written
// (node runs no file on the line) may also import its neighbours and the test libraries.
const JS_MODULE = /^(?:node:)?(?:fs|path|url|util|assert|os|crypto)$/;
const JS_WRITTEN_MODULE = /^(?:(?:\.\.?|@)\/[\w./@-]*|vitest|react|@testing-library\/[\w/-]+|node:test)$/;
const JS_REQUIRE = /require\s*\(\s*(['"`])([^'"`\\\n$]*)\1\s*\)/y;
const JS_IMPORT = /import(?![\w$])([\w$\s{},*]{0,600})(['"])([^'"\\\n]*)\2/y; // (the bound keeps a run of `import` words linear)
const JS_EXPORT_LIST = /export\s*(?:type\b\s*)?[{*/]/y; // (`export … from` imports: a list or star export is not read at all)
const matchAt = (re, text, index) => { re.lastIndex = index; return re.exec(text); };
const jsImportsOk = (text, written) => {
  if (/\\u|\beval\b|\bFunction\b/.test(text)) return false; // (`require` is `require`; `eval` / `Function` kept as a value run any text)
  for (const { 0: word, index } of text.matchAll(/\b(?:import|require|export)\b/g)) {
    if (word === 'export') { if (matchAt(JS_EXPORT_LIST, text, index)) return false; continue; }
    const m = matchAt(word === 'require' ? JS_REQUIRE : JS_IMPORT, text, index);
    if (!m || (word === 'import' && m[1].trim() !== '' && !/(?<![\w$])from\s*$/.test(m[1]))) return false;
    const module = m[word === 'require' ? 2 : 3];
    if (!JS_MODULE.test(module) && !(word === 'require' && module.endsWith('.json')) && !(written && JS_WRITTEN_MODULE.test(module))) return false;
  }
  return true;
};
// Python: `import a, b as c` / `from a import b` of the listed modules, and nothing that reaches past them (a coding comment re-reads the file; exec / eval as a value; a module another one carries; frames; dunder names)
const PY_MODULE = /^(?:json|re|sys|io|pathlib|collections|textwrap|datetime|math|itertools|glob|difflib|hashlib)$/;
const PY_PAST = /^[ \t\f]*#.*?coding[:=]|\\\n|\b(?:exec|eval)\b|\.\s*(?:_?os|builtins|modules)\b|\bf_(?:globals|builtins|locals)\b|_getframe/m;
const pyImportsOk = (text) => !PY_PAST.test(text)
  && !(text.match(/\w+/g) ?? []).some((w) => w.startsWith('__') && w.endsWith('__') && !/^__(?:name|file|main|init|doc)__$/.test(w))
  && text.split(/[;\n]/).every((statement) => {
    if (!/\bimport\b/.test(statement)) return true;
    const line = statement.split('#')[0].trim();
    const head = /^(?:from\s+(\w+)\s+)?import\s+/.exec(line);
    return head !== null && (head[1] === undefined || PY_MODULE.test(head[1])) && line.slice(head[0].length).split(',').every((piece) => {
      const name = /^(\w+)(?:\s+as\s+\w+)?$/.exec(piece.trim())?.[1];
      return name !== undefined && (head[1] === undefined ? PY_MODULE.test(name) : !/^(?:_|(?:os|sys|builtins|modules)$)/.test(name));
    });
  });
const programTextOk = (text, python, written) => {
  const t = text.normalize('NFKC'); // (Python reads a full-width letter in a name as the plain one)
  return !reachesSpawn(t) && (python ? pyImportsOk(t) : jsImportsOk(t, written));
};
// An expansion that assigns (`${X=w}`, `:=`, `::=`, with flags or a subscript) can set an exported name: a brace expansion that holds a `=`, a flag, a nested one, or is very long, is doubt
const ASSIGNING_EXPANSION = /\$\{[($]|\$\{(?:[^}={\n]{0,200}[={]|[^}={\n]{200})/;
// The word after a pipe
const PIPED_TO = /\s*([^\s;&|<>()]*)/y;
const PROGRAM_SOURCE = /\.(?:[cm]?[jt]sx?|py)$/i;
// The plain commit, matched against a command's whole text: `git [-C PATH] commit`, the listed flags, `--author=` and messages (at least one, or `-F -` with a quoted heredoc), a pathspec of plain words after `--`, nothing else.
// PATH is bare, or one whole quoted literal that may also hold a space. A message is single-quoted, or double-quoted with no backtick, backslash or `$` but a plain `$NAME` / `${NAME}` (#1806: not `$NAME[`, a subscript zsh
// works out); an author holds no `$` at all. Linear: each word begins with a blank and `-` (a pathspec with a blank), a quote ends at its next quote, a name is followed by no name character.
const COMMIT_GIT = /^(?:(?:then|do|else)\s+)?git(?:[ \t]+-C[ \t]+(?:~?[\w./-]+|'[\w./ -]+'|"[\w./ -]+"))?[ \t]+commit/.source;
const COMMIT_FLAG = /(?:-[qasn]+|--(?:quiet|all|signoff|no-verify|amend|no-edit|allow-empty))/.source;
const COMMIT_AUTHOR = /--author=(?:'[^']*'|"[^"$`\\]*")/.source;
const COMMIT_MESSAGE_FLAG = /(?:-[qasn]*m|--message)/.source;
const COMMIT_MESSAGE = `${COMMIT_MESSAGE_FLAG}[ \\t]+${/(?:'[^']*'|"(?:[^"$`\\]|\$(?:\{[A-Za-z_]\w*\}|[A-Za-z_]\w*(?![\w[])))*")/.source}`;
const COMMIT_OTHER = `(?:[ \\t]+(?:${COMMIT_FLAG}|${COMMIT_AUTHOR}))*`;
const COMMIT_WORDS = `(?:[ \\t]+(?:${COMMIT_FLAG}|${COMMIT_AUTHOR}|${COMMIT_MESSAGE}))*`;
const COMMIT_PATHS = /(?:[ \t]+--(?:[ \t]+[\w./-]+)+)?/.source;
const COMMIT_STDIN = `(?:-[qasn]*F[ \\t]+-|--file=-)${COMMIT_OTHER}${COMMIT_PATHS}[ \\t]*<<[ \\t]*'[A-Za-z_]\\w*'`;
const PLAIN_COMMIT = new RegExp(`${COMMIT_GIT}${COMMIT_OTHER}[ \\t]+(?:${COMMIT_MESSAGE}${COMMIT_WORDS}${COMMIT_PATHS}|${COMMIT_STDIN})$`);
const COMMIT_START = new RegExp(COMMIT_GIT);
// #1806: a message substituted from a quoted heredoc, `-m "$(cat <<'TAG' … )"` (the form Claude Code writes), is read as a single-quoted one of the same length. The words before it must be whole plain ones (so its quote
// opens a word, and closes none), its body ends at the first line that is TAG and `)"` follows. A line that only starts with TAG (`TAG)` may end the here-document inside `$( )` in bash) is doubt.
const COMMIT_CAT = /"\$\(cat <<[ \t]*'([A-Za-z_]\w*)'\n/;
const BEFORE_CAT = new RegExp(`${COMMIT_GIT}${COMMIT_WORDS}[ \\t]+${COMMIT_MESSAGE_FLAG}[ \\t]+$`);
const commitView = (text) => {
  const open = COMMIT_CAT.exec(text);
  if (!open || !BEFORE_CAT.test(text.slice(0, open.index))) return text;
  const last = new RegExp(`(?<=\\n)${open[1]}(?![^\\s;&|()<>])`, 'g');
  last.lastIndex = open.index + open[0].length;
  const at = last.exec(text)?.index;
  if (at === undefined) return text;
  const close = new RegExp(`${open[1]}\\n[ \\t]*\\)"`, 'y');
  close.lastIndex = at;
  return close.test(text) ? `${text.slice(0, open.index)}'${'.'.repeat(close.lastIndex - open.index - 2)}'${text.slice(close.lastIndex)}` : text;
};
// The one command that may read a hidden body inside a substitution, tested on its text with the body cut out: nothing but an assignment whose whole value it is
const ASSIGNED_CAT = /^([A-Za-z_]\w*)="\$\(cat <<[ \t]*'([A-Za-z_]\w*)'\n\n?\2\n[ \t]*\)"$/;
// Names whose value makes a program run or load something, or steers the shell itself (with PROGRAM_ENV and EDITOR_ENV)
const LOADER_ENV = /^(?:BASH_ENV|ENV|ZDOTDIR|SHELL|SHELLOPTS|BASHOPTS|IFS|PATH|path|FPATH|fpath|CDPATH|cdpath|MODULE_PATH|module_path|HOME|XDG_\w*|PROMPT_COMMAND|PS4|NULLCMD|READNULLCMD|TMPPREFIX|BROWSER|LESSOPEN|LESSCLOSE|PERL5\w*|RUBY\w*|JAVA_TOOL_OPTIONS|RIPGREP_\w*|(?:npm_|NPM_|PYTHON|NODE_|GIT_|GH_|LD_|DYLD_)\w*|\w*(?:PAGER|EDITOR|VISUAL))$/;
// a name the line may set without changing what a later program runs: not exported to begin with, and none of the names above
const quietName = (word, ctx) => {
  const name = word.replace(/\+$/, '');
  return /^[A-Za-z_]\w*$/.test(name) && !Object.hasOwn(ctx.env ?? {}, name) && !PROGRAM_ENV.test(name) && !EDITOR_ENV.test(name) && !LOADER_ENV.test(name);
};
const GIT_PLAIN = new Set(['add', 'commit', 'status', 'rm', 'checkout', 'switch', 'restore', 'stash', 'rev-parse']); // (no `mv`: it renames this line's data into a script or package.json)
const PLAIN_TOOLS = new Set(['mkdir', 'rm', 'touch', 'sleep', 'true', 'false', ':', 'tr', 'uniq', 'date', 'jq', 'basename', 'dirname', 'for', 'ps', 'lsof', 'nl', 'seq', 'comm', 'column', 'pwd', 'break', 'continue', 'exit']);
const JS_TOOLS = new Set(['vitest', 'tsc', 'eslint']);
const NPX_TOOL = /^\s*(?:(?:do|then|else)\s+)?npx\s+(?:--no-install\s+)?(?:vitest|tsc|eslint)(?=\s|$)/;
// A listed command in a form that writes a file it is given, or (printf -v) sets a variable
const writesOperand = (name, args) => {
  // (`uniq IN OUT` writes OUT: at most one operand, `-` and an option's value included; a glob, brace or expansion can be two)
  if (name === 'uniq') return args.some((w) => /[*?[{$`]/.test(w)) || args.includes('--') || args.filter((w) => w === '-' || !w.startsWith('-')).length > 1;
  if (name === 'file') return args.some((w) => /^-[A-Za-z0-9]*C|^--comp/.test(w)); // (-C compiles a magic file)
  if (name === 'lsof') return args.some((w) => /^-(?![ie])[A-Za-z]*D/.test(w)); // (-D writes a device cache file)
  return name === 'printf' && /^(?:-v|[$`{])/.test(args[0] ?? '');
};
// The same for a JS tool. tsc writes unless told not to, so it has a positive list (and `@file` reads more options).
const TSC_FLAG = /^(?:-p|--(?:noEmit|project|pretty|skipLibCheck|strict))$/;
const jsToolWrites = (tool, args) => {
  if (args.some((w) => /[$`{]/.test(w))) return true;
  if (tool === 'tsc') return !args.includes('--noEmit') || args.includes('false') || args.some((w) => w.startsWith('@') || (w.startsWith('-') && !TSC_FLAG.test(w)));
  const output = tool === 'eslint' ? /^-[A-Za-z]*o|^--(?:[Oo]utput|cache-?(?:[Ff]ile|[Ll]ocation))/ : /^--?(?:output|coverage|json|attachments)/i;
  return args.some((w) => output.test(w));
};
// A git subcommand in a form that opens an editor or a prompt, or writes a named file: long options by any prefix, short letters read up to the first that takes a value
const GIT_OPENS = ['template', 'edit', 'patch', 'interactive', 'reedit-message', 'output'];
const GIT_OPENING_LETTERS = { add: ['epi', ''], commit: ['etpc', 'mFCSu'], checkout: ['p', 'bB'], restore: ['p', 's'], stash: ['p', 'm'], switch: ['p', 'cC'] }; // [refused, takes a value]
const gitOpensOrWrites = ({ argv }) => {
  const sub = gitSub(argv);
  const long = GIT_PLAIN.has(sub) ? GIT_OPENS : ['output'];
  const [refused, valued] = Object.hasOwn(GIT_OPENING_LETTERS, sub ?? '') ? GIT_OPENING_LETTERS[sub] : ['', ''];
  return argv.slice(argv.indexOf(sub) + 1).some((w) => {
    if (w.startsWith('--')) {
      const name = w.slice(2).split('=')[0];
      return name !== '' && long.some((o) => o.startsWith(name));
    }
    if (!w.startsWith('-')) return false;
    for (let i = 1; i < w.length && !valued.includes(w[i]); i++) if (refused.includes(w[i])) return true;
    return false;
  });
};
const programArg = (c) => { // 2: the inline program is argv[2]; 0: the program comes on stdin; -1: a program file; null: none of these
  const name = bareName(c.argv[0]);
  const a = c.argv.slice(1);
  if (name === 'node') { if (['-e', '-p', '--eval', '--print'].includes(a[0]) && a[1] !== undefined) return 2; }
  else if (/^python3?$/.test(name)) { if (a[0] === '-c' && a[1] !== undefined) return 2; }
  else return null;
  if (a.length === 0 || a[0] === '-') return 0;
  return /^[^-$`][^$`]*\.(?:[cm]?js|py)$/.test(a[0]) ? -1 : null;
};
const pipelineCall = (c, ctx) => c.argv[0] === 'node' && baseOf(c.argv[1] ?? '') === 'pipeline.mjs' && isPipelineTool(c.argv[1], ctx);
const runsProgram = (c, ctx) => (pipelineCall(c, ctx) ? c.argv.includes('--') : /^(?:node|npm|npx|python3?|vitest|tsc|eslint)$/.test(bareName(c.argv[0] ?? '')));
// A positive list: an unknown program, a shell, eval, source, `.`, trap, xargs, env, sudo, cp, mv, ln, chmod, tee or a run-time command word is not on it. Wider than evaluatesNoText (any depth; node, git, npm), which masks unquoted words too.
const noShellText = (c, ctx, commits) => {
  const prefixed = Object.keys(c.env ?? {});
  if (c.argv.length === 0) return (c.redirects ?? []).length === 0 && prefixed.every((k) => quietName(k, ctx)); // (a bare `< file` runs zsh's READNULLCMD)
  if (prefixed.length) return false; // (`EDITOR='sh f' git commit`, `BASH_ENV=f npm test`: a prefix can name a program, whatever its name)
  if (toolEnvTouched(c, ctx, GIT_TOOL_ENV) || toolEnvTouched(c, ctx, NODE_TOOL_ENV)) return false;
  if (JS_TOOLS.has(c.argv[0]) && NPX_TOOL.test(c.raw)) return !jsToolWrites(c.argv[0], c.argv.slice(1)); // (`npx vitest`: the parser marks it as run by a package runner)
  if (c.wrapped || c.spawn || c.fanWords || c.viaRunner || (c.wrapperOuts ?? []).length) return false;
  const name = bareName(c.argv[0]);
  if (pipelineCall(c, ctx)) {
    const words = c.argv.slice(2);
    if (words.some((w) => w === '--test-cmd' || w.startsWith('--test-cmd='))) return false; // (a shell runs it)
    const k = words.indexOf('--');
    if (k < 0) return true;
    const argv = words.slice(k + 1); // (`job start NAME -- CMD…` runs CMD: judged like a command of the line)
    return words[0] === 'job' && words[1] === 'start' && argv.length > 0 && noShellText({ ...c, argv, raw: argv.map(shellQuote).join(' '), redirects: [] }, ctx);
  }
  if (baseOf(c.argv[1] ?? '') === 'pipeline.mjs' && c.argv.includes('--')) return false; // (a copy the guard does not trust runs its words too)
  if (baseOf(c.argv[0]) === 'pipeline.mjs' && c.argv.some((w) => w === '--' || w.startsWith('--test-cmd'))) return false; // (the CLI run by its own path runs them as well)
  if (writesOperand(name, c.argv.slice(1))) return false;
  if (name === 'for') { // (the loop assigns its names, an exported one included)
    const k = c.argv.indexOf('in');
    return c.argv.slice(1, k < 0 ? undefined : k).every((w) => quietName(w, ctx));
  }
  if (PLAIN_TOOLS.has(name) || LISTERS.has(name) || ['printf', '[', 'test'].includes(name)) return !['less', 'more', 'bat'].includes(name) && !c.argv.some((w) => /^--(?:pre|pre-glob|pager|preprocessor|hostname-bin)(?:=|$)/.test(w));
  if (programArg(c) !== null) return true;
  if (name === 'npx' && JS_TOOLS.has(c.argv[1])) return !jsToolWrites(c.argv[1], c.argv.slice(2));
  if (name === 'npm' && ((c.argv[1] === 'run' && c.argv.length === 3 && /^[\w:-]+$/.test(c.argv[2])) || (c.argv.length === 2 && ['test', 'ci'].includes(c.argv[1])))) return true;
  if (name === 'node' && ['--check', '--test'].includes(c.argv[1]) && c.argv.slice(2).every((w) => !w.startsWith('-') || /^--test-(?:name-pattern|reporter)=/.test(w))) return true;
  if (name === 'git' && !commits?.has(c) && gitOpensOrWrites(c)) return false; // (a plain commit's message words are not options; maskData reads one after all when it is not hidden)
  if (name === 'git' && GIT_PLAIN.has(gitSub(c.argv))) return true;
  const tool = baseOf(c.argv[0]);
  if (tool === 'xxd' || tool === 'openssl' || /^python3?$/.test(tool)) return false; // (isReadOnly counts no `-` operand, so `xxd - OUT` and `python3 -m json.tool - OUT` pass it while writing OUT)
  // (isReadOnly also passes a read-only `pwsh -c`, `sed` and `awk`: not on this list, since a shell, sed's `e` and awk's system() run text)
  // (isReadOnly drops the folder: `./tools/cat` is the repository's own program, so only a bare or system bin spelling is trusted)
  return bareName(c.argv[0]) === tool && !SHELL_NAMES.has(tool) && !PS_READ_ONLY.has(tool) && !PROGRAM_TOOLS.has(tool) && isReadOnly(c, ctx);
};
const dataTargets = (c) => writeTargetsOf(c).filter(fileTarget).every((t) => DATA_FILE.test(t.target) && !PACKAGE_JSON.test(t.target));
// The commands of that list that zsh lets read their words as arithmetic (`[ $x -eq 1 ]`, `printf %d x`, `exit $x`), its integer parameters (a value assigned to one is evaluated) and the expansions that evaluate too: a subscript, an offset, a flag
const ARITH_WORDS = new Set(['test', '[', 'printf', 'sleep', 'exit', 'break', 'continue']);
const ZSH_INTEGER = /^(?:ARGC|BAUD|COLUMNS|DIRSTACKSIZE|EGID|ERRNO|EUID|FUNCNEST|GID|HISTCMD|HISTSIZE|KEYTIMEOUT|LINENO|LINES|LISTMAX|LOGCHECK|MAILCHECK|OPTIND|PERIOD|PPID|RANDOM|REPORTMEMORY|REPORTTIME|SAVEHIST|SECONDS|SHLVL|TMOUT|TRY_BLOCK_ERROR|TRY_BLOCK_INTERRUPT|TTYIDLE|UID|ZSH_SUBSHELL)\+?$/;
const ARITH_EXPANSION = /[\w}@*#?!$-]\[|\$\{(?:[^}$:]*:(?![-=?+])|[#=~^+]*[($])/;
const evaluatesArithmetic = (c) => ARITH_WORDS.has(baseOf(c.argv[0] ?? '')) || [...Object.keys(c.env ?? {}), ...(c.argv[0] === 'for' ? c.argv.slice(1) : [])].some((name) => ZSH_INTEGER.test(name));
const RUNTIME_VALUE = /`|\$(?!\?)/; // (a substitution or a variable; `$?` is a number)
// A zsh glob qualifier (`*(e:'…':)`, `*(+f)`) or `$~v` runs code from a word of a listed command: an unquoted `(` (not `$(`) or that flag in any command is doubt.
const ZSH_WORD_CODE = /(?<![$\\])\(|\$\{?~/;
// the text with its quoted spans blanked (keepDouble: only the single-quoted ones), or null when the quotes do not pair up
const blankQuoted = (s, keepDouble = false) => {
  const quotes = quoteSpans(s);
  if (!quotes) return null;
  let out = '';
  let at = 0;
  for (const [a, b, q] of quotes) {
    if (keepDouble && q === '"') continue;
    out += `${s.slice(at, a)} `;
    at = b + 1;
  }
  return out + s.slice(at);
};
const zshRunsInWord = (s) => ZSH_WORD_CODE.test(blankQuoted(s) ?? '(');
// Same length, one linear pass each: a `((…` run not after `$` keeps its first `(` (so a lone `_` before it stays lone) and the rest become `.`, which starts no gate word.
const hideWords = (t) => t.replace(/(?<![$(])\((\(+)/g, (_, rest) => `(${'.'.repeat(rest.length)}`).replace(QUOTED_WORD, (w) => MASKED_WORD[w]).replace(/(\s-)(?:eq|ne|lt|gt|le|ge)(?=[\s;&|)]|$)/g, '$1XX');
// The inside of each whole-word literal quote (single-quoted, or double-quoted with no `$`, backtick or backslash) in one command's raw text, up to the first doubt. Not quoteSpans (every pair, no doubt rules) nor loopHeadersLiteral's scan
// (it stops at the last bad header and allows an unquoted `(`; here that is doubt).
function literalSpans(s) {
  const out = [];
  const start = (k) => k === 0 || ' \t\n;|&'.includes(s[k - 1]);
  const end = (k) => k >= s.length || ' \t\n;|&<>'.includes(s[k]);
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "'" || ch === '"') {
      const close = s.indexOf(ch, i + 1);
      if (close < 0 || !start(i) || !end(close + 1)) return out;
      const inner = s.slice(i + 1, close);
      if (ch === '"' && /[\\`]|\$[({]/.test(inner)) return out;
      if (ch === "'" || !inner.includes('$')) out.push([i + 1, close]);
      i = close;
    } else if ('\\`()'.includes(ch) || (ch === '$' && /[{'"]/.test(s[i + 1] ?? '')) || (ch === '#' && start(i))) return out;
  }
  return out;
}
// Every program text on the line is one the guard can read and passes programTextOk: an inline program is one literal word, a program on stdin is that command's own quoted here-document and nothing else, a source file is written by
// `cat` from a here-document and nothing else, and each interpreter runs its own language. `bodies[i]` belongs to `readers[i]`.
function programTextsOk(raw, cmds, ctx, readers, bodies) {
  const argvs = new Map(cmds.map((c) => [c, pipelineCall(c, ctx) ? c.argv.slice(c.argv.indexOf('--') + 1 || c.argv.length) : c.argv])); // (`job start NAME -- CMD…` runs CMD)
  const runsFile = (a) => a.length > 1 && !['-', '-c', '-e', '-p', '--eval', '--print', '--check'].includes(a[1]);
  let written = true;
  for (const a of argvs.values()) {
    const name = bareName(a[0] ?? '');
    if (name === 'node' && runsFile(a)) {
      written = false;
      if (a.slice(1).some((w) => /\.py$/i.test(w) || (/[*?[{]/.test(w) && !/\.[cm]?[jt]sx?$/.test(w)))) return false;
    }
    if (/^python3?$/.test(name) && runsFile(a) && a.slice(1).some((w) => /\.[cm]?[jt]sx?$/i.test(w))) return false;
  }
  return cmds.every((c) => {
    const argv = argvs.get(c);
    const redirects = c.redirects ?? [];
    const own = bodies.filter((_, i) => readers[i] === c);
    // (zsh reads a pipe and every input redirect of one command as one stream, so the body is the whole of it only with neither)
    const onlyBodies = own.length > 0 && !/^\|/.test(c.sep ?? '') && redirects.every((r) => !['<', '<<<', '<&', '<>'].includes(r.op));
    const python = /^python3?$/.test(bareName(argv[0] ?? ''));
    const program = programArg({ argv });
    if (program === 2 && !(literalSpans(c.raw).some(([x, y]) => c.raw.slice(x, y) === argv[2]) && programTextOk(argv[2], python, false))) return false;
    if (program === 0 && !(argv === c.argv && onlyBodies && own.every(([a, b, quoted]) => quoted && programTextOk(raw.slice(a, b), python, false)))) return false;
    const sources = writeTargetsOf(c).filter(fileTarget).filter((t) => PROGRAM_SOURCE.test(t.target));
    if (!sources.length) return true;
    return bareName(c.argv[0]) === 'cat' && c.argv.slice(1).every((w) => w === '-') && onlyBodies
      && own.every(([a, b, quoted]) => { const text = raw.slice(a, b); return (quoted || !/[$`\\]/.test(text)) && sources.every((t) => programTextOk(text, /\.py$/i.test(t.target), written)); });
  });
}
// { text: the line with the words hidden, tiles: command -> [start, end] on the line }, or null when nothing is hidden
function maskData(raw, cmds, ctx) {
  if (hideWords(raw) === raw) return null; // (nothing to hide: most lines)
  if (cmds.truncated || cmds.undecidable || cmds.dynamic || cmds.ctlBroken || !cmds.length || ctx.shell === 'powershell' || raw.includes('\r') || ctx.shadowed?.size) return null;
  const views = new Map(cmds.filter((c) => (c.depth ?? 0) === 0 && c.raw).map((c) => [c, commitView(c.raw)]));
  if (indirectExpansionOnLine(raw, cmds) || cmds.some((c) => zshRunsInWord(views.get(c) ?? c.raw ?? '('))) return null; // (`${(e)v}` and friends; a commit's quoted heredoc body is no word)
  const commits = new Set([...views].filter(([, view]) => PLAIN_COMMIT.test(view)).map(([c]) => c));
  if (!cmds.every((c) => noShellText(c, ctx, commits) && dataTargets(c))) return null; // (every command's files: a pipe hands the data to the next one)
  const programs = cmds.some((c) => runsProgram(c, ctx));
  if (programs && reachesSpawn(raw)) return null; // (a program on the line could run any text of the line)
  const spans = /<</.test(raw) ? cmds.heredocSpans : [];
  if (!Array.isArray(spans)) return null;
  // the line outside its here-document bodies
  const outsideOf = (t) => spans.reduce((out, [a, b], i) => out + t.slice(i ? spans[i - 1][1] : 0, a), '') + t.slice(spans.at(-1)?.[1] ?? 0);
  const outside = outsideOf(raw);
  const expanding = blankQuoted(outside, true); // (single-quoted text and a quoted body do not expand)
  if (expanding === null || [expanding, ...spans.filter((s) => !s[2]).map(([a, b]) => raw.slice(a, b))].some((t) => ASSIGNING_EXPANSION.test(t))) return null;
  // Where a command or an expansion on the line reads words as arithmetic, a value made at run time could reach it (by a variable, a file, git), so nothing is hidden
  const unquoted = spans.filter((s) => !s[2]).map(([a, b]) => raw.slice(a, b));
  const arith = cmds.some(evaluatesArithmetic) || [expanding, ...unquoted].some((t) => ARITH_EXPANSION.test(t));
  // (the bodies are matched to their readers by order, which holds for one body or for bodies all at the top level)
  const here = cmds.flatMap((c) => (c.redirects ?? []).filter((r) => r.op === '<<' || r.op === '<<-').map(() => c));
  if (here.length !== spans.length || (spans.length > 1 && here.some((c) => (c.depth ?? 0) !== 0))) return null;
  if (!programTextsOk(raw, cmds, ctx, here, spans)) return null;
  const code = blankQuoted(outside);
  const onward = code === null || cmds.some((c) => /^\|/.test(c.sep ?? '') && writeTargetsOf(c).some(fileTarget))
    || [...code.matchAll(/(?<![|>])\|&?(?!\|)/g)].some((m) => !LISTERS.has(bareName(matchAt(PIPED_TO, code, m.index + m[0].length)[1])));
  // a command's output leaves the terminal: into its own file, or down a pipe to anything but a lister
  const leaves = (c) => onward || writeTargetsOf(c).some(fileTarget);
  const edits = [];
  const readers = cmds.flatMap((c) => (c.redirects ?? []).filter((r) => r.op === '<<').map(() => c));
  const okReader = (c) => (bareName(c.argv[0]) === 'cat' && c.argv.slice(1).every((w) => w === '-')) || programArg(c) === 0;
  // With a program on the line, a body `cat` writes out is data only as that same `cat`'s own program source, sent down no pipe (zsh writes both): a .md or .txt file can be handed to a shell by a name the text check
  // does not see, and a `cat` that names no file hands its body to whatever takes its output. A program's own output file is its business.
  const sourceOnly = (c) => writeTargetsOf(c).filter(fileTarget).every((t) => PROGRAM_SOURCE.test(t.target));
  const restSource = cmds.every((c) => runsProgram(c, ctx) || sourceOnly(c));
  const bodySafe = (c) => !programs || bareName(c.argv[0]) !== 'cat' || (restSource && !onward && writeTargetsOf(c).some(fileTarget));
  // Tile the depth-0 commands onto the line: each starts exactly where the one before ended, plus separators and heredoc bodies.
  const bodies = new Map(spans.map(([a, b]) => [a, b]));
  const tiles = new Map();
  let at = 0;
  const skip = () => {
    for (;;) {
      const end = bodies.get(at);
      if (end !== undefined) { const nl = raw.indexOf('\n', end + (raw[end] === '\n' ? 1 : 0)); at = nl < 0 ? raw.length : nl; continue; }
      const gap = /^(?:[\s;&|()]|(?:done|fi|else|\{|\}|!)(?=[\s;&|)]|$))/.exec(raw.slice(at, at + 8));
      if (!gap) return;
      at += gap[0].length;
    }
  };
  for (const c of cmds) {
    if ((c.depth ?? 0) !== 0) continue;
    skip();
    if (!c.raw || !raw.startsWith(c.raw, at)) break;
    tiles.set(c, [at, at + c.raw.length]);
    at += c.raw.length;
  }
  skip();
  // The plain commits whose words are data: on the line, their output staying on the terminal. Any other one is read for an editor option as before.
  const plain = new Set([...commits].filter((c) => tiles.has(c) && !leaves(c)));
  if ([...commits].some((c) => !plain.has(c) && gitOpensOrWrites(c))) return null;
  const messages = [...plain].flatMap((c) => literalSpans(views.get(c).replaceAll('--author=', '--author ')).map(([x, y]) => [tiles.get(c)[0] + x, tiles.get(c)[0] + y]));
  // (a quoted message is never a value made at run time, so its `$` is blanked for that test; a double-quoted one that holds a `$NAME` is one and stays)
  let from = 0;
  const unsaid = messages.map(([a, b]) => { const part = raw.slice(from, a) + ' '.repeat(b - a); from = b; return part; }).join('') + raw.slice(from);
  const exposed = arith && [outsideOf(unsaid), ...unquoted].some((t) => RUNTIME_VALUE.test(t));
  // One body read inside a substitution is data: the whole value of an assignment, on a line where nothing sends output away
  const assigned = () => spans.length === 1 && at === raw.length && !cmds.some(leaves) && [...tiles.values()].some(([start, end]) => {
    const [a, b] = spans[0];
    const name = start <= a && b <= end ? ASSIGNED_CAT.exec(raw.slice(start, a) + raw.slice(b, end))?.[1] : undefined;
    return name !== undefined && quietName(name, ctx) && !ZSH_INTEGER.test(name);
  });
  // #1806: the body that is a plain commit's message: its own `-F -` heredoc, or the `cat` inside its substituted one. Git alone reads it, as it does a quoted message.
  const message = (c, i) => at === raw.length && (plain.has(c) || (c.depth === 1 && bareName(c.argv[0]) === 'cat' && [...plain].some((p) => views.get(p) !== p.raw && tiles.get(p)[0] <= spans[i][0] && spans[i][1] <= tiles.get(p)[1])));
  // (a body is hidden only when every body has its reader: a `<<` missing from the commands, one other reader, or one inside any other substitution, hides no body)
  if (!exposed && readers.length === spans.length && readers.every((c, i) => message(c, i) || (((c.depth ?? 0) === 0 || assigned()) && okReader(c) && bodySafe(c)))) spans.forEach(([a, b, quoted], i) => { if (quoted && (message(readers[i], i) || !reachesSpawn(raw.slice(a, b)))) edits.push([a, b]); });
  // (what follows `commit` in a plain one is all flags, messages, an author and pathspecs)
  if (at === raw.length && !exposed) for (const c of plain) edits.push([tiles.get(c)[0] + COMMIT_START.exec(c.raw)[0].length, tiles.get(c)[1]]);
  // (quoted words only on a line tiled to its end: a comment or any text no command owns is doubt)
  for (const [c, [a]] of at === raw.length && !exposed ? tiles : []) {
    const program = programArg(c) === 2;
    const name = bareName(c.argv[0]);
    // (the words after a `--` are a command, not a message; echo's words are its output, which the line may hand on: not hidden. Nor are another command's once its output leaves the terminal: `jq -n`, `gh -q` and `rg -r` print their words)
    const message = pipelineCall(c, ctx) ? !c.argv.includes('--') && !leaves(c) : ((LISTERS.has(name) && name !== 'echo') || name === 'jq' || name === 'gh') && !leaves(c);
    if (!program && !message) continue;
    // (a comment, a here-document or an expansion or escape outside single quotes: none of a message command's words is hidden, as maskQuotedLet reads it)
    if (message && ((c.redirects ?? []).some((r) => r.op === '<<') || (blankQuoted(c.raw) ?? '#').includes('#'))) continue;
    if (message && /[$`\\]/.test(noHome(blankQuoted(c.raw, true) ?? '$'))) continue;
    for (const [x, y] of literalSpans(c.raw)) if (message || c.raw.slice(x, y) === c.argv[2]) edits.push([a + x, a + y]);
  }
  if (!edits.length) return null;
  let text = '';
  let k = 0;
  for (const [a, b] of edits.sort((x, y) => x[0] - y[0])) {
    if (a < k) continue;
    text += raw.slice(k, a) + hideWords(raw.slice(a, b));
    k = b;
  }
  return { text: text + raw.slice(k), tiles };
}
// #685 (guard false refusal): `ls -lt ~/.codex/sessions/…` was refused because ls's option cluster `-lt` reads as the numeric test operator. ONLY that one alternative of ARITH_CONTEXT is skipped (ARITH_CONTEXT_NO_TEST is the
// same pattern without it: `((`, `$[`, let, integer declarations and a lone `_` still apply), and only on a line where no command can perform a test: the line holds no `$`, backtick, backslash, bracket, parenthesis, brace,
// `#`, `=` or here-document (so no expansion, no alias or function definition, no `[[ ]]`), and the parse is complete with EVERY command a plain read-only word (READ_ONLY without `test`, `[` and `printf`: zsh printf
// evaluates a %d argument as arithmetic), a plain `cd DIR` / `cd -- DIR`, or a `find` with no -exec/-delete/-fprint word (FIND_UNSAFE). Any other line, a wrapper, a path or an unknown command keeps the operator alternative.
// #1505 / #1506: the allowlist was widened for `cd -- DIR && ls -lt` and `find DIR -name '*.jsonl' | …; ls -lt` (a `| xargs …` stage on a protected path is still refused by the separate fan-out gate below). Quotes are fine: every command is judged from the parser's de-quoted argv (`'printf'`, `pr''intf` and `"test"` are still printf / test, so
// still no lister), `$` and backtick are refused anywhere (a double-quoted body cannot expand) and a single-quoted body is literal; xargs is unwrapped by the parser, so its inner command is the one judged (`xargs ls -lt` is `ls`, `xargs test 1` is `test`).
const ARITH_CONTEXT_NO_TEST = /\(\(|\$\[|(?:^|[\s;&|(){`'"])(?:let|integer)(?=\s)|(?:^|[\s;&|(){`'"])(?:typeset|declare|local)\s+-[A-Za-z]*i|(?<![$\p{L}\p{N}_]|\$\{)_(?![\p{L}\p{N}_])/u;
// #1636: the second look. A quote or backslash inside or right after the word (`eval 'let' x=1`, `eval let\ x=1`, `eval l''et x=1`, `eval 'typeset' -i n=y`) hides it from the alternatives above, whose lead-in class is the only place a quote is allowed. ONE linear extra test instead of more character classes: only the let / integer and integer-declaration alternatives, on the arithmetic view with every `'`, `"` and backslash removed (the line is refused when the view OR this second look matches). The prose word of a known-safe line is masked first (maskQuotedLet), so `rg 'local' -i DIR` does not reach it.
const ARITH_SECOND_LOOK = /(?:^|[\s;&|(){`])(?:(?:let|integer)(?=\s)|(?:typeset|declare|local)\s+-[A-Za-z]*i)/;
// #1506: the end-of-word alternative of the operator (`printf %d 1 -lt;`: the word stands last before `;` `&` `|` `)` or the line end) can only mean a numeric test where a command that evaluates operators (test, [, [[, printf, let, eval, a shell,
// a wrapper that runs another command) or a run-time word (`$` / backtick / backslash, a parser that gave up) can be on the line; elsewhere `ls DIR -lt` is an option cluster, as on the merge base (whitespace after the operator still counts everywhere).
const ARITH_CONTEXT_SPACE_ONLY = new RegExp(ARITH_CONTEXT.source.replace('(?=[\\s;&|)]|$)', '(?=\\s)'), 'u');
const OPERATOR_WORD = /^-(?:eq|ne|lt|gt|le|ge)$/;
const OPERATOR_IN_WORD = /(?:^|\s)-(?:eq|ne|lt|gt|le|ge)(?=[\s;&|)]|$)/; // (an operator inside a longer word: a trap string, an eval operand)
// R1-B1 / R1-F1: a list of evaluating commands is never complete (exit, return, break, continue, logout, bye, print -f, repeat and a trap string all evaluate `-lt`), so the rule is positive: the space-only pattern is used only when every operator word on the line belongs to a lister (`ls DIR -lt`) and no other word carries one.
const mayEvaluateOperator = (cmds, raw) => /[$`\\]/.test(homeAsTilde(raw)) || cmds.truncated || cmds.dynamic || cmds.ctlBroken || cmds.some((c) => (c.argv[0] === 'cd' && !plainCd(c)) || c.argv.some((w) => (OPERATOR_WORD.test(w) ? !LISTERS.has(bareName(c.argv[0])) : OPERATOR_IN_WORD.test(w)))); // (a `cd` with extra or odd operands is no plain directory change: kept refused as before)
const LISTERS = new Set([...READ_ONLY].filter((w) => !['test', '[', 'printf'].includes(w)));
// R2-B1: `/bin/ls` is `ls`: an absolute path straight inside a system bin folder reads as its bare name; a relative path or any other folder stays no lister
const SYSTEM_BIN_CMD = /^(?:\/bin|\/usr\/bin|\/usr\/local\/bin|\/opt\/homebrew\/bin)\/([^/]+)$/;
const bareName = (w) => SYSTEM_BIN_CMD.exec(w ?? '')?.[1] ?? (w ?? '');
const PLAIN_DIR = /^[\w./~ -]+$/; // (#1517: a space too: argv is de-quoted, so a space inside one operand was quoted (`cd -- "/tmp/review notes"`); an unquoted one makes more operands, which the word counts below refuse)
const plainDir = (w) => PLAIN_DIR.test(w.replace(/^\$(?:HOME|\{HOME\})\//, '~/')); // (#1678: one leading literal `$HOME/` is the home folder, as `~/` is)
const plainCd = (c) => c.argv[0] === 'cd' && ((c.argv.length === 2 && plainDir(c.argv[1])) || (c.argv.length === 3 && c.argv[1] === '--' && plainDir(c.argv[2])));
const listersOnly = (cmds, raw) => !/[$`\\[\](){}#=]|<</.test(homeAsTilde(raw)) && !cmds.truncated && !cmds.dynamic && !cmds.ctlBroken && cmds.length > 0 && cmds.every((c) => LISTERS.has(bareName(c.argv[0]))
  || (c.argv[0] === 'find' && !c.argv.slice(1).some((a) => FIND_UNSAFE.test(a)))
  || plainCd(c)); // (a plain `cd DIR` evaluates nothing)
const FD_DUP =/^&(?:\d+|-)$/; // (the only redirect targets that are descriptors)
const isFdDup = (r, target = r.target) => (r.op === '>&' || r.op === '<&') && FD_DUP.test(target); // (#900: only a dup operator makes it one: `> '&1'` opens a file named &1)
// #902: every file a command opens for writing: its write redirects, and the output files its wrappers open (the log of `script` / `screen`, `time -o`, the lock file of `flock`, a terminal's `nohup.out`: see wrapperOuts in
// shell-parse.mjs, kept apart from `redirects` so that the readers of every redirect keep their view). ONE view for every question of the form "where does this command write", so that no reader judges one set and forgets the other.
// `next`: the command after it (a `nohup.out` is dropped when stdout is piped). Not a write question, so not asked of this: input redirects, descriptor names, process substitutions and here-strings (they stay on `redirects`).
function writeTargetsOf(c, next) {
  const out = [];
  for (const r of c.redirects ?? []) if (WRITE_OPS.has(r.op)) out.push({ kind: 'redirect', op: r.op, fd: r.fd, target: r.target });
  for (const o of wrapperTargetsOf(c, next)) out.push({ kind: 'wrapper', op: '>>', target: o.target, wrapper: o.wrapper, chdir: o.chdir, dyn: o.dyn === true, ...(o.dir === true ? { dir: true, layout: o.layout, via: o.via, strict: o.strict === true, tree: o.tree === true, up: o.up === true } : {}) });
  return out;
}
// does a write target name a file? A redirect that duplicates a descriptor (`>&2`) or discards (`/dev/null`) names none; a wrapper's file is a file name whatever it looks like (a quoted `&1` is a literal name), except the device
const fileTarget = (r) => typeof r.target === 'string' && r.target !== '' && r.target !== '/dev/null' && (r.kind === 'wrapper' || !isFdDup(r));
// what a wrapper's own file is called in a refusal
const WRAPPER_FILE = { time: 'output', nohup: 'output', flock: 'lock' };
// (#991) what npm puts in its cache directory (npm 11: logs, content, npx installs, the TUF root, the update notifier's stamp): each is judged as its own path, so a linked child that leads into a protected directory is caught
const NPM_CACHE_CHILDREN = ['_logs', '_cacache', '_npx', '_tuf', '_update-notifier-last-checked'];
// xargs is unwrapped by the parser, so its name only survives in the raw text.
// (#618: a quote opens a word too: `env -S 'xargs rm'`, `rg --pre 'xargs rm'`, `git -c core.pager='xargs rm'` hand the quoted text to a shell)
const LOG_WRAPPERS = new Set(['script', 'time', 'screen']); // (#902 R4-8: the wrappers whose own file the hooks-mention rule counts as a write)
const FAN_OUT_RE = /(?:^|[\s;&|(`'"])(?:xargs|parallel)(?=\s|$)/;
const XARGS_LS = /^\s*xargs\s+ls(?:\s+-[A-Za-z0-9]+)*(?:\s+2>\s*\/dev\/null)?\s*$/; // (#1937: see listsGrepMatches)

// #610 #617 #624: the ONLY quoted operands removed from a command's text before FAN_OUT_RE looks at it: values of options that are data, named exactly (a closed list), never a general "data head".
// A value is removed only when it has no `$`, backtick, backslash or quote character, its quoted needle (`-e 'v'`, `--grep="v"` ...) occurs EXACTLY ONCE in the command text and stands between blanks;
// anything else removes nothing and the text is scanned whole. The prefix before an rg / grep / git head must be empty, assignments or `env` + assignments (any other wrapper may hand the rest of the line to a shell).
const ASSIGN_SRC = String.raw`[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s'"]*)`;
const DATA_PREFIX = new RegExp(String.raw`^\s*(?:${ASSIGN_SRC}\s+)*(?:env\s+(?:${ASSIGN_SRC}\s+)*)?`);
const RG_BOOL_SHORT = /^-[inFwvlLcrRHhsqEPSUIaoxzu]+$/;
const RG_BOOL_LONG = new Set(['--ignore-case', '--line-number', '--fixed-strings', '--word-regexp', '--invert-match', '--files-with-matches', '--count', '--recursive', '--no-messages', '--quiet', '--hidden', '--no-ignore', '--smart-case', '--no-heading', '--with-filename', '--no-filename', '--only-matching']);
const plainValue = (v) => typeof v === 'string' && v.length > 0 && !/[$`\\'"]/.test(v);
function removeNeedles(text, needles) {
  let out = text;
  for (const n of needles) {
    const at = out.indexOf(n);
    if (at < 0 || out.indexOf(n, at + 1) >= 0) continue;
    const before = out[at - 1];
    const after = out[at + n.length];
    if ((at > 0 && !/\s/.test(before)) || (after !== undefined && !/\s/.test(after))) continue;
    out = `${out.slice(0, at)} ${out.slice(at + n.length)}`;
  }
  return out;
}
const quoted = (flag, v, seps) => seps.flatMap((sep) => [`${flag}${sep}'${v}'`, `${flag}${sep}"${v}"`]);
// the values of `flags` among argv (spaced or `=` form)
function flagValues(argv, flags) {
  const out = [];
  argv.forEach((w, i) => {
    for (const f of flags) {
      if (w === f && argv[i + 1] !== undefined) out.push([f, argv[i + 1]]);
      else if (f.startsWith('--') && w.startsWith(`${f}=`)) out.push([f, w.slice(f.length + 1)]);
    }
  });
  return out;
}
// -> the command's raw text without its named data operands (see above); `trusted`: the installed pipeline command (its --built / --line prose)
export function withoutDataOperands(c, trusted) {
  const raw = c.raw ?? '';
  const argv = c.argv ?? [];
  const needles = [];
  if (trusted) {
    const tool = raw.indexOf('pipeline.mjs');
    if (tool < 0) return raw;
    for (const [f, v] of flagValues(argv, ['--built', '--line'])) if (plainValue(v)) needles.push(...quoted(f, v, [' ', '=']));
    return `${raw.slice(0, tool)}${removeNeedles(raw.slice(tool), needles)}`;
  }
  const m = DATA_PREFIX.exec(raw);
  const afterPrefix = raw.slice(m[0].length);
  const headWord = /^(rg|grep|egrep|fgrep|git)(?=\s|$)/.exec(afterPrefix)?.[1];
  if (!headWord || baseOf(argv[0] ?? '') !== headWord) return raw;
  const args = argv.slice(1);
  const body = afterPrefix.slice(headWord.length);
  if (headWord === 'git') {
    let i = 0;
    while (args[i] === '-C' && args[i + 1] !== undefined) i += 2;
    if (args[i] !== 'log') return raw;
    for (const [f, v] of flagValues(args.slice(i + 1), ['--grep', '--author', '--committer'])) if (plainValue(v)) needles.push(...quoted(f, v, [' ', '=']));
  } else {
    for (const [f, v] of flagValues(args, ['-e', '--regexp'])) if (plainValue(v)) needles.push(...quoted(f, v, f === '-e' ? [' '] : [' ', '=']));
    const hasPatternSource = args.some((w) => w === '-e' || w === '--regexp' || w === '-f' || w === '--file' || w.startsWith('--regexp=') || w.startsWith('--file='));
    if (!hasPatternSource) {
      for (const w of args) {
        if (RG_BOOL_SHORT.test(w) || RG_BOOL_LONG.has(w)) continue;
        if (!w.startsWith('-') && plainValue(w)) needles.push(`'${w}'`, `"${w}"`);
        break;
      }
    }
  }
  return `${raw.slice(0, m[0].length)}${headWord}${removeNeedles(body, needles)}`;
}

const shellQuote = (w) => (/^[\w@%+=:,./~-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`);

// `-i`, `-i.bak`, `-pi`, `-ni`, `--in-place`
const inPlaceFlag = sedInPlaceArg;
// `python -m json.tool [infile [outfile]]`: the options are its own switches (or an abbreviation; only --indent without `=` takes the next word); every other word, dash-led too (`-`, `-1.json`, `-a b`), is an operand
const JSON_TOOL_SWITCHES = ['--sort-keys', '--no-ensure-ascii', '--json-lines', '--indent', '--tab', '--no-indent', '--compact', '--help'];
function jsonToolOperands(args) {
  const ops = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') return [...ops, ...args.slice(i + 1)];
    const name = a.split('=')[0];
    if (a !== '-h' && !(name.length > 2 && JSON_TOOL_SWITCHES.some((o) => o.startsWith(name)))) ops.push(a);
    else if (a.length > 2 && '--indent'.startsWith(a)) i++;
  }
  return ops;
}

// A sed script with a `w FILE` / `W FILE` command or flag, or an `e` command or flag, writes or runs something.
// (a space after w / W / e is not needed: GNU sed takes `wfile`; the program may be attached to an option: -e'...', --expression=...; -f FILE is a script we do not read)
function sedReadOnly(args) {
  return !args.some((a) => a.startsWith('-') && inPlaceFlag(a)) && !sedArgsUnsafe(args);
}

function awkReadOnly(args, env) {
  return awkArgsPure(args, env); // (one reading of awk's options, shared with line-writes)
}

// #1985: the word after `-e` is git grep's pattern, no option. Surely so only while the words right after `grep` are clusters of flags that take no value (`git grep -h`; `-O` is none of them): past any other word the `-e`
// may itself be a value (`-f -e`, `-A -e`, `--`), so the walk stops there. EVERY word of the command is wholly literal and as written (`lit`: cmd.litWords): a later `${V}` may be several words. -> the indexes of the
// pattern words in `args`.
const GREP_FLAG_CLUSTER = /^-(?=.)[niIwvhHEGPFlLcqorazWp]*(e?)$/;
function grepPatternWords(args, orig, from, { raw, fanWords, quotedWords, redirects }, lit) {
  const at = new Set();
  const plain = (k) => k < args.length && args[k] === orig[k] && lit.has(args[k]);
  // (braces are expanded before the words are listed; xargs -I can rewrite the `-e`; beside a redirect the words listed may not be the shell's: `{v}>f` is listed though it is none, the `12` of `12>f` is not though zsh passes it)
  if (!lit || fanWords || redirects?.length || mayHoldBraces(raw) || !args.every((_, k) => plain(k))) return at;
  for (let k = from; plain(k); k++) {
    const m = GREP_FLAG_CLUSTER.exec(args[k]);
    if (!m || (m[1] && !(plain(k + 1) && (quotedWords?.has(args[k + 1]) || !/[\^#~]/.test(args[k + 1]))))) break; // (zsh's extended globs)
    if (m[1]) at.add(++k);
  }
  return at;
}

// (#359 C) `cmd` (with `orig`, the words as written) is the read-only judgement: only there are `grep` and `check-ignore` admitted, not in GIT_READ_ONLY (other rules share it) and not for the installer naming rule.
function gitReadOnly(args, cmd, orig, lit) {
  let i = 0;
  while (i < args.length) {
    const a = args[i];
    if (a === '-c' || (a.startsWith('-c') && !a.startsWith('--')) || a.startsWith('--config-env') || a.startsWith('--exec-path')) return false; // config injection (alias.x='!cmd') runs commands
    if (a === '-C' || a === '--git-dir' || a === '--work-tree' || a === '--namespace') { i += 2; continue; }
    if (a.startsWith('-')) { i++; continue; }
    break;
  }
  if (!GIT_READ_ONLY.has(args[i]) && !(cmd && (args[i] === 'grep' || args[i] === 'check-ignore'))) return false;
  if (args[i] === 'grep') {
    // grep's -O / --open-files-in-pager runs a program on the matches, and --textconv the converters the git config names: refused anywhere in the words, also after a `--`, which an option before it can take as its value (`-e -- -Oless`, `-e nomatch* -- -Oless`).
    const dashes = args.findIndex((a, k) => k > i && a === '--' && !args[k - 1].startsWith('-'));
    const end = dashes < 0 ? args.length : dashes;
    const patterns = grepPatternWords(args, orig, i + 1, cmd, lit);
    if (args.some((a, k) => k > i && !patterns.has(k) && (a.startsWith('--textc') || /^-(?!-).*O/.test(a) || (a.startsWith('--o') && '--open-files-in-pager'.startsWith(a.split('=')[0]))))) return false;
    if (globOptionRisky('git grep', args.slice(0, end), cmd.raw, orig.slice(0, end), cmd.litWords)) return false; // (`[-]Oless`: an unquoted glob that can become an option)
  }
  return !args.slice(i + 1).some((a) => a === '--output' || a.startsWith('--output=') || a === '--ext-diff');
}

// (not the owner-go recorder: run by hand with made-up input it would write an owner "merge" -- Codex design review of #58)
function isPipelineTool(arg, ctx) {
  if (typeof arg !== 'string') return false;
  // Under the PowerShell tool the shell-text parser is not PowerShell: it reads a typographic quote (U+2018-U+201E, quote characters to PowerShell) as a name character, so a quoted `‘..’` segment
  // looks like a plain folder there. Trust no non-ASCII operand for that tool (a home path with such a character is simply not auto-trusted).
  if (ctx.shell === 'powershell' && /[^\x00-\x7F]/.test(arg)) return false;
  // R13-F3: ... and none that starts with a tilde: PowerShell's cmdlets read `~` as the home, but a native command (node, git) receives it LITERALLY, so `node ~/.claude/.../pipeline.mjs` can run
  // <cwd>/~/.claude/..., a file the agent can write. Under PowerShell only an absolute path is a trusted tool path (Bash / zsh expand the tilde before the command starts).
  if (ctx.shell === 'powershell' && arg.startsWith('~')) return false;
  // A backslash left in a shell-parsed word (quoted: `"hooks/\.\./x"`) is a name character off Windows, but expandRefs would read it as a separator: refuse (fail closed).
  if (ctx.platform !== 'win32' && (arg.includes('\\') || expandKeepingBackslash(arg, ctx).includes('\\'))) return false; // (also one a same-line variable brings in: `D='a\b'; node .../hooks/$D/../../x.mjs`, R8-F2)
  const e = expandRefs(arg, ctx);
  if (!isAbs(e)) return false;
  // A trusted tool path never needs a part that is only known at run time. One left in the expanded operand (`$U`, `${U}`, `$(..)`, a backtick, `%U%` on Windows, a `~`) can be an EMPTY segment
  // there, so `hooks/$U/$U/$U/../../../repo/x.mjs` climbs out of hooks although it normalises inside (R9-F2). (A `~` inside the home folder's own spelling, a Windows 8.3 name, is not one.)
  const home = String(ctx.homePosix ?? '');
  const tail = home && e.toLowerCase().startsWith(home.toLowerCase()) ? e.slice(home.length) : e;
  // A glob is such a part too (zsh `**/` matches zero folders, so `hooks/**/**/**/../../../tmp/x.mjs` normalises inside hooks and expands outside, R10-F2): refused with the other shell-special characters.
  if (/[$`~*?[\](){}#^]/.test(tail) || (ctx.platform === 'win32' && /%[^%/\\]*%/.test(tail))) return false;
  if (OWNER_GO_RECORDER.test(e)) return false;
  // An ALLOW check, so a false match fails open: ask the disk, not the case-folded spelling. On a case-sensitive volume a differently-cased
  // pipeline directory is another, agent-writable one. When the disk cannot answer (a stat error, a missing file) only the EXACT spelling matches,
  // never a fold (sameFileStrict / insideStrict). (The protect checks stay on sameSpelling: a false match there denies.)
  return sameFileStrict(e, `${ctx.homePosix}/.claude/pipeline/bin/pipeline.mjs`, ctx.platform)
    || insideStrict(e, `${ctx.homePosix}/.claude/pipeline/hooks`, ctx.platform);
}

// The PowerShell tool only: there a backslash is a path separator, but the shell-text parser below reads it as an escape and drops it from argv (`node C:\Users\u\x.mjs` arrives as
// `C:Usersux.mjs`), so the raw text is looked at too. NEVER for Bash text, on any platform: Git Bash drops those backslashes for real and runs the drive-relative file, and off Windows a
// backslash is an escape (`hooks/a\ ../..` is one word), so there only the shell-parsed argv word decides (R8-B1 / R8-F1 / R8-F2: one root cause, the raw text standing in for the operand).
// The decision is on the WHOLE first operand as PowerShell reads it, not on a regex capture that can stop mid-word: a bare word of plain path characters, or an ASCII quote pair around such,
// that ends at a word boundary. The characters are an ALLOWLIST (a drive, then segments of ASCII letters, digits, `.`, `_`, `-` joined by `\` or `/`; no space, so a home path with one is not trusted
// here): a denylist missed the typographic quotes U+2018-U+201E, which PowerShell reads as quote characters (`‘..’` is `..`). Anything else, every non-ASCII character included, refuses. A `.` / `..`
// segment is refused outright (a trusted tool path never needs one), and the path then goes through isPipelineTool like an argv word does (disk identity, exact spelling when the disk
// cannot answer). Only the top-level command qualifies: a script or text read from a file (depth > 0) is judged as Bash.
const PS_NODE_PREFIX = /^\s*(?:&\s*)?(?:[^\s"'`$%~]*[\\/])?node(?:\.exe)?\s+/i;
const PS_PLAIN_PATH = /^[A-Za-z]:[\\/](?:[A-Za-z0-9._-]+[\\/])*[A-Za-z0-9._-]+$/; // (no trailing separator: a folder, not a file)
const PS_BLANK = /[ \t\r\n]/; // (PowerShell's word break as far as the guard trusts it: a no-break space or any other Unicode blank is NOT one, so it stays inside the word and fails the allowlist)
function psOperand(raw) {
  const m = PS_NODE_PREFIX.exec(raw);
  if (m === null) return null;
  const rest = raw.slice(m[0].length);
  const q = rest[0];
  if (q === '"' || q === "'") {
    const end = rest.indexOf(q, 1);
    if (end < 0) return null;
    const after = rest[end + 1];
    if (after !== undefined && !PS_BLANK.test(after)) return null; // text glued to the closing quote (`''` doubling, `"x"y`) is the same word
    return rest.slice(1, end);
  }
  const word = /^[^ \t\r\n]+/.exec(rest);
  return word === null ? null : word[0];
}
function pipelineToolInRaw(raw, ctx) {
  if (ctx.platform !== 'win32' || ctx.shell !== 'powershell') return false;
  if (/owner-go|live-db-go/i.test(raw)) return false;
  const operand = psOperand(raw);
  if (operand === null || !PS_PLAIN_PATH.test(operand)) return false;
  if (/(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(operand)) return false;
  return isPipelineTool(operand, ctx);
}

function pwshReadOnly(argv) {
  let text = null;
  for (let i = 1; i < argv.length; i++) {
    const f = argv[i].toLowerCase();
    if (f[0] !== '-' && f[0] !== '/') break;
    const name = f.replace(/^[-/]+/, '');
    if (name && 'command'.startsWith(name)) { text = argv.slice(i + 1).join(' '); break; }
  }
  if (text === null) return false;
  const inner = simpleCommands(text);
  if (inner.truncated || inner.dynamic) return false;
  return inner.every((c) => c.argv.length === 0 || PS_READ_ONLY.has(baseOf(c.argv[0])));
}

// #81 t11: gh commands that print and write no local file (`gh api URL`, `gh pr view N`, `gh run watch` ...): a name of unknown value in their words (`sha=$SHA`) names no path.
// `gh run download`, `gh release download`, `gh pr checkout`, `gh repo clone` write local files and are not listed.
const GH_PRINTERS = { pr: ['view', 'checks', 'list', 'diff', 'status'], run: ['view', 'list', 'watch'], issue: ['view', 'list', 'status'], repo: ['view'], auth: ['status'], workflow: ['list', 'view'], release: ['list', 'view'], label: ['list'] };
// ... and only when nothing on the line can make gh run another program: gh starts a pager (GH_PAGER, PAGER, its config) and a browser (--web, GH_BROWSER, BROWSER), reads another configuration
// (GH_CONFIG_DIR, XDG_CONFIG_HOME) and runs aliases and extensions. So the list applies only for an exact builtin pair, with no such variable set, exported or prefixed on the line (or by a sourced file or an
// unknown mover), no --web / -w, and no `gh config|alias|extension` on the line; otherwise the command is judged as before (a writer). A pager or browser the user's OWN configuration holds is outside the
// line's control, as for every command here (residual, same as main).
const GH_ENV = /^(?:GH_|GITHUB_|PAGER$|MANPAGER$|BROWSER$|XDG_|HOME$|LESS)/i;
const GH_ENV_TEXT = /(?:^|[\s;&|(`])(?:GH_|GITHUB_|XDG_)[A-Z0-9_]*\s*[+]?=|(?:^|[\s;&|(`])(?:PAGER|MANPAGER|BROWSER|HOME|LESS)\s*[+]?=|\b(?:GH_|GITHUB_|XDG_)[A-Z0-9_]*\b|\$\{?[A-Za-z_]\w*\}?\s*=/;
const GH_CONFIGURES = /\bgh\s+(?:-\S+\s+)*(?:config|alias|extension|ext)\b/i;
// the part that reads no text: the names the line, a line that runs it or a sourced file gave a value
function ghEnvNamed(cmd, ctx) {
  if (ctx.unknownAll) return true;
  const names = [...Object.keys(cmd.env ?? {}), ...Object.keys(ctx.vars ?? {}), ...(ctx.unknownVars ?? []), ...(ctx.pickUnknown ?? []), ...(ctx.srcChanged ?? []), ...(ctx.srcTouched ?? []), ...(ctx.assigned?.keys?.() ?? [])];
  return names.some((n) => GH_ENV.test(n));
}
function ghEnvTouched(cmd, ctx) {
  if (ghEnvNamed(cmd, ctx)) return true;
  const line = ctx.ghLine ?? '';
  return GH_ENV_TEXT.test(line) || GH_CONFIGURES.test(line);
}
function ghReadOnly(args, cmd, ctx) {
  if (args.some((a) => a === '--web' || a.startsWith('--web=') || /^-[A-Za-z]*w[A-Za-z]*$/.test(a))) return false;
  if (ghEnvTouched(cmd, ctx)) return false;
  const words = [];
  for (let i = 0; i < args.length && words.length < 2; i++) {
    const a = args[i];
    if (a === '-R' || a === '--repo') { i++; continue; }
    if (a.startsWith('-')) continue;
    words.push(a);
  }
  if (words[0] === 'api') return !args.some((a) => /^(?:-o|--output|--cache)/.test(a));
  return Object.hasOwn(GH_PRINTERS, words[0] ?? '') && GH_PRINTERS[words[0]].includes(words[1]);
}
// The PowerShell tool only: the Bash parser cuts the line into commands, and there a backslash ESCAPES the next character, so a backslash before `;` `|` `&` a quote or a backtick, or at a line end, is
// literal text to it, while PowerShell reads the backslash as an ordinary character and the next one as syntax (`node hook.mjs \; Set-Content settings.json x` looks like ONE node command, R9-F3).
// The commands the parser saw are not those PowerShell runs, so on such a line NO command is read-only. (Decided once per line, in isReadOnly, which every judgement of a command passes through: the final
// protected-file check then sees node / echo as an ordinary command that names a protected file and refuses it. A line without the sequence is judged as before.)
// Deny by default: a backslash followed by anything but a plain path character [A-Za-z0-9._-], or by the end of the text, is a hazard. A denylist of escaped characters missed `\$(`, `\@(`, `\{`, `\<` and the rest.
// That includes `\\` (UNC or a doubled separator) and `\/`: no trusted tool path or ordinary path in the tests needs them, and either can hide the same split, so they are refused too.
const PS_ESCAPED_SYNTAX = /\\(?![A-Za-z0-9._-])/;
// ... and the same decision for the whole line (R10-B1 / F1 / F3, R11-F1, R12-F3), deny by default: PLAIN text is a CHARACTER ALLOWLIST: letters, digits, space, tab, newline (CRLF counts as one) and `. _ - : / \ | ; = , " '`
// (the backslash only when it passes PS_ESCAPED_SYNTAX). Everything else is not plain: `{ } # $ ( ) @ < > & ! ? * [ ] ~ % ^ +` (a script block glued to a read-only command, a `}#` comment the guard's lexer misses, a
// subexpression, a redirection, a call operator ...), another character (a typographic quote, a no-break space, a lone CR or other control character), a backtick (PowerShell's escape), a here-string `@"` / `@'`,
// a block comment `<#` / `#>`, the stop-parsing token `--%`, or a backslash escape (PS_ESCAPED_SYNTAX). Used with a protected-path reference (step 5 of evaluateBashForFilesFrame), never alone.
// The exceptions (R12-F3, so the trusted pipeline CLI keeps working): a bare variable name (`$DEST`, `$_`; never `${`, `$(`, `$$`), which the trusted `cd $DEST; node <CLI>` line of R9-B1 needs; a word-initial `~/` or
// `~\` (not after a quote, where it is literal; PowerShell gives `~` no lexical meaning there, a cmdlet reads it as the home and the guard does too, the stricter reading; but a NATIVE command such as node gets it
// literally, so isPipelineTool never trusts a tilde operand under PowerShell, R13-F3); and the forms PowerShell and Bash read the same: `2>&1`, `>` / `>>` / `2>` / `2>>` followed by a plain
// target word (the target is judged like any other word; R13-F1: not one holding a backslash, which the Bash parser drops from an unquoted word while PowerShell reads it as a separator, so that line stays not plain),
// and `&&` as a separator (`||` is plain already). A lone `&` stays not plain (PowerShell's call operator).
const PS_NOT_PLAIN_CHARS = /[^A-Za-z0-9 \t\n._:/\\|;=,"'-]/;
const PS_NOT_PLAIN_SYNTAX = /@["']|<#|#>|`|--%/;
const psPlainView = (text) => text
  .replace(/(?<![^\s;|])~(?=[/\\])/g, '')
  .replace(/(?<![^\s;|])[12]>&[12](?![^\s;|])/g, ' ')
  .replace(/(?<![^\s;|])[12]?>>?(?=[ \t]*["']?[A-Za-z0-9._:/-][A-Za-z0-9._:/-]*(?![A-Za-z0-9._:/\\-]))/g, ' ')
  .replace(/(?<!&)&&(?!&)/g, ';')
  .replace(/\$[A-Za-z_][A-Za-z0-9_]*/g, '');
const psUnparsed = (raw) => {
  const text = raw.replace(/\r\n/g, '\n');
  return PS_NOT_PLAIN_CHARS.test(psPlainView(text)) || PS_NOT_PLAIN_SYNTAX.test(text) || PS_ESCAPED_SYNTAX.test(text);
};
// The first thing that makes a line not plain, named for the deny message: the character (`(`, or U+2018 for one that is not printable ASCII), a here-string, block comment, stop-parsing token, backtick or backslash escape.
const psOffender = (raw) => {
  const text = raw.replace(/\r\n/g, '\n');
  const view = psPlainView(text);
  const found = [];
  const ch = PS_NOT_PLAIN_CHARS.exec(view);
  if (ch) found.push([ch.index, /^[\x21-\x7E]$/.test(ch[0]) ? `the character \`${ch[0]}\`` : `a character that is not plain ASCII text (U+${ch[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0')})`]);
  const sy = PS_NOT_PLAIN_SYNTAX.exec(text);
  if (sy) found.push([sy.index, sy[0] === '`' ? 'a backtick' : `\`${sy[0]}\``]);
  const es = PS_ESCAPED_SYNTAX.exec(text);
  if (es) found.push([es.index, `a backslash before ${text[es.index + 1] === undefined ? 'the end of the text' : `\`${text[es.index + 1]}\``}`]);
  found.sort((a, b) => a[0] - b[0]);
  return found[0]?.[1] ?? 'text PowerShell reads differently';
};
// R12-F1 / R13-F1: the words that change PowerShell's directory (`cd..` and `cd\` are one word each; case-insensitive, not part of a longer name), found ANYWHERE in the text: a module-qualified spelling
// (`Microsoft.PowerShell.Management\Set-Location`) is one, and so are the .NET ways (`[IO.Directory]::SetCurrentDirectory`, `[Environment]::CurrentDirectory = ...`). On a not-plain line the Bash parse may read
// a quote or a comment differently from PowerShell, so a directory change it did not read as a command can still run, and a count of the cd commands the parse found can be matched by a decoy: the line is
// refused unless every such word sits in its plain leading part (psPlainPrefixEnd) and the parse of that part reads each one as a cd command (psCdUnreadable).
// R14-F3: the same scan runs on a PLAIN line too: there the parse is trusted for what it read, but a cd word it did not read as a cd command (a module-qualified `Microsoft.PowerShell.Management\Set-Location`, one inside a
// quoted string that is run, `iex 'cd X'`) makes the directory unknown, and the line is judged in each assumed protected folder (every command that is not read-only is then a possible write there, impliesCwdWrite).
// (R14-F3: not the tail or head of a file name: `cd.txt`, `out.cd`, `a.sl` are names, not commands)
// (R13-F4: and a drive function, `C:`, as a command word: PowerShell defines one per drive letter, each a Set-Location)
const PS_DRIVE_WORD = /^[A-Za-z]:$/;
const PS_CD_WORD = /(?:(?<![A-Za-z0-9_.-])(?:cd\.\.|cd\\|(?:set-location|push-location|pop-location|chdir|pushd|popd|cd|sl)(?![A-Za-z0-9_-]|\.[A-Za-z0-9_]))|(?<=(?:^|[;|&\n])[ \t]*)[A-Za-z]:(?![^\s;|&]))/gi;
const PS_CD_DOTNET = /CurrentDirectory/i; // (SetCurrentDirectory too)
// R14-B1 / F1 / F2 / F3 (round-14 review; the owner chose ONE fail-closed rule over four point patches). On the PowerShell route the guard cannot always tell which folder a directory change lands in (a trailing
// switch or redirection after the operand, a drive function run through iex or dot-sourcing, a quote inside a backslash word that PowerShell joins and the Bash parse drops), so it stops trying on a line that can write:
//  1. a line that changes the directory (a cd word ANYWHERE in the text, quoted or run from a string, the .NET ways, or a drive word `C:`) and also holds a command that is not read-only, or a redirection, is refused, whatever the target;
//  2. a whitespace-delimited word holding both a backslash and a quote character (unless it is one fully quoted run) on a line with such a command or a redirection is refused.
// A line of read-only commands and a lone directory change are not touched (the next call reads the real cwd). A drive word is a whole token: bounded by the start / end, a blank, a quote or `; | & ( )` on both sides, so
// `C:/repo`, `C:\x` and `c:x` are paths, not drive functions.
const PS_DRIVE_TOKEN = /(?<![^\s'";|&()])[A-Za-z]:(?![^\s'";|&()])/;
const PS_CD_TEXT = /(?<![A-Za-z0-9_.-])(?:cd\.\.|cd\\|(?:set-location|push-location|pop-location|chdir|pushd|popd|cd|sl)(?![A-Za-z0-9_-]|\.[A-Za-z0-9_]))/i; // (the location words of PS_CD_WORD, without its command-start drive branch)
const psChangesDirectory = (texts) => texts.some((t) => PS_CD_DOTNET.test(t) || PS_CD_TEXT.test(t) || PS_DRIVE_TOKEN.test(t));
const psRedirects = (text) => />/.test(text.replace(/(?<![^\s;|])[12]>&[12](?![^\s;|])/g, ' ').replace(/#>/g, ' ')); // (`2>&1` and the end of a block comment `#>` are not a write; a `>` inside a comment still counts, the stricter reading)
const PS_WHOLE_QUOTED = /^(?:"[^"]*"|'[^']*')$/;
// the whitespace-delimited words of the text; quote-aware (a blank inside quotes does not end a word) unless the text holds a backtick, whose escapes it does not model: then a plain split, the stricter reading
function psWords(text) {
  if (text.includes('`')) return text.split(/\s+/).filter(Boolean);
  const words = [];
  let cur = '';
  let q = '';
  for (const ch of text) {
    if (q) { cur += ch; if (ch === q) q = ''; continue; }
    if (/\s/.test(ch)) { if (cur) words.push(cur); cur = ''; continue; }
    if (ch === '"' || ch === "'") q = ch;
    cur += ch;
  }
  if (cur) words.push(cur);
  return words;
}
const psMixedWord = (text) => psWords(text).find((w) => w.includes('\\') && /["']/.test(w) && !PS_WHOLE_QUOTED.test(w));
// R15-B1 / F1: on a line PowerShell reads differently from the guard's parser (psUnparsed) the parsed command list says nothing sure (a backslash folds the rest of the line into the cd operand, a `#` inside a
// typographic-quoted string drops it as a comment), so whether the line writes is judged from the RAW text, fail closed: read-only only when the text (its terminated block comments cut out) holds none of `< > $ { } ( ) @` or a backtick, and every
// statement (cut at `; | &` and any line break, also inside quotes: the stricter reading) starts with a directory change, a drive word or a command from this short list of pure readers. Anything else writes.
const PS_RAW_READERS = new Set(['echo', 'write-output', 'write-host', 'get-childitem', 'gci', 'ls', 'dir', 'get-content', 'gc', 'cat', 'type', 'get-location', 'gl', 'pwd', 'get-item', 'test-path', 'get-date', 'select-string', 'sls']);
function psRawReadOnly(text) {
  if (/[<>$@{}()`]/.test(text)) return false;
  return text.split(/[;|&]|[^\S \t]/).every((seg) => {
    const word = seg.trim().split(/\s+/)[0] ?? '';
    return word === '' || PS_RAW_READERS.has(word.toLowerCase()) || PS_DRIVE_WORD.test(word) || CD_CMDS.has(baseOf(word));
  });
}
const PS_PREFIX_STOP = /[^A-Za-z0-9 \t\n._:/\\|;=,-]|@["']|<#|#>|`|--%|\\(?![A-Za-z0-9._-])/;
// The end of the text's leading run that PowerShell and the guard's parser read the same: plain characters only, NO quote (one opened there can swallow what follows), no escape, comment, here-string or backtick.
const psPlainPrefixEnd = (text) => { const i = text.search(PS_PREFIX_STOP); return i < 0 ? text.length : i; };
function psCdUnreadable(texts) {
  const norm = texts.map((t) => t.replace(/\r\n/g, '\n'));
  const cut = psPlainPrefixEnd(norm[0]);
  let inPrefix = 0;
  for (const [i, t] of norm.entries()) {
    if (PS_CD_DOTNET.test(t)) return true;
    for (const m of t.matchAll(PS_CD_WORD)) {
      if (m.index + m[0].length > cut) return true; // (a word past the plain part, or one that runs into its end: `cd\;`)
      if (i === 0) inPrefix++;
    }
  }
  if (inPrefix === 0) return false;
  const inner = simpleCommands(norm[0].slice(0, cut));
  return inner.truncated || inPrefix > inner.filter((c) => CD_CMDS.has(baseOf(c.argv[0] ?? '')) || PS_DRIVE_WORD.test(c.argv[0] ?? '')).length;
}
// The text PowerShell sees once it has read its backtick escapes (R10 security review): `u{hex1-6} is that code point, `0 `a `b `e `f `n `r `t `v are control characters, a backtick before a line break
// continues the line (nothing), a backtick before any other character is that character. Returns null when a `u{ is malformed (no closing brace, no or non-hex digits, more than six, past U+10FFFF):
// PowerShell would refuse it, and the caller fails closed.
const PS_CONTROL_ESCAPES = { 0: '\0', a: '\x07', b: '\b', e: '\x1B', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
const psDecodeBackticks = (raw) => {
  let bad = false;
  const out = raw.replace(/`(u\{([^}\n]*)\}?|\r\n|[\s\S]|$)/gi, (all, rest) => {
    if (rest === '') return ''; // a trailing backtick
    if (rest === '\r\n' || rest === '\n') return '';
    if (/^u\{/i.test(rest)) {
      const hex = /^u\{([0-9A-Fa-f]{1,6})\}$/i.exec(rest)?.[1];
      const cp = hex === undefined ? NaN : parseInt(hex, 16);
      if (!(cp <= 0x10FFFF)) { bad = true; return all; }
      return String.fromCodePoint(cp);
    }
    return Object.hasOwn(PS_CONTROL_ESCAPES, rest) ? PS_CONTROL_ESCAPES[rest] : rest;
  });
  return bad ? null : out;
};
// #190 case 4 (T1.1, narrowed by the Fable plan pass F1 / F3): a plain `NAME=value` command is not itself a risk, only what later reads NAME is, and the redirect and writer rules already expand
// NAME. So an assignment that names a protected path is harmless exactly when nothing on the line can hand the value to a program or change how it is read:
//   - top level only: a sourced or startup file, a script and a `bash -c` string are judged as before (their later consumers are not visible to the evaluation);
//   - (i) NAME is not in the hook's own environment (a plain assignment to an exported name changes what children see) and is no special name (a shell parameter the shell itself acts on
//     (PATH, TMPDIR, TMPPREFIX, IFS ...), or a family the tools read: GIT_ LESS PAGER NODE_ RIPGREP_ GH_ XDG_ LD_ DYLD_);
//   - (ii) the value, after expansion, is ONE path-shaped token (so it can be no option, program text, list or command: `O=-o<S>; sort $O p` stays refused);
//   - (iii) nothing on the line exports, declares, evals, traps, aliases, defines a function, sources or sets an option (`set -a`);
//   - (iv) every other command is an env-inert reader, so a later use can only read.
const ENV_INERT = new Set(['cat', 'head', 'tail', 'wc', 'ls', 'stat', 'grep', 'cut', 'echo', 'printf', 'test', '[', 'shasum', 'cmp']);
const SPECIAL_NAMES = new Set(['PATH', 'path', 'fpath', 'cdpath', 'CDPATH', 'HOME', 'TMPDIR', 'TMPPREFIX', 'IFS', 'NULLCMD', 'READNULLCMD', 'ZDOTDIR', 'ENV', 'BASH_ENV', 'PS4', 'PS1', 'PS2', 'PS3', 'PROMPT_COMMAND',
  'HISTFILE', 'SHELLOPTS', 'BASHOPTS', 'GLOBIGNORE', 'FIGNORE', 'MAIL', 'MAILPATH', 'TMOUT', 'LANG', 'TZ', 'SHELL', 'EDITOR', 'VISUAL', 'PWD', 'OLDPWD', 'USER', 'LOGNAME', '_']);
const SPECIAL_FAMILIES = /^(?:GIT_|LESS|PAGER|NODE_|RIPGREP_|GH_|GITHUB_|XDG_|LD_|DYLD_|LC_|ZSH|BASH_|SHELL|MANPAGER|PIPELINE_|CLAUDE)/;
const PATH_VALUE = /^[A-Za-z0-9_@%+,./~${}-]+$/; // (no space, quote, backslash, glob or list character, `=`, `:`, `(`)
// (a function, a `${NAME:=word}` default that assigns, an arithmetic expression: each can set a name the line never assigns)
const FUNCTION_TEXT = /\bfunction\b|\w\s*\(\)|\$\{[A-Za-z_]\w*:?=|\(\(/;
function assignmentOnlyHarmless(cmds, ctx, topLevel) {
  const no = () => false;
  if (!topLevel || cmds.dynamic || cmds.truncated || ctx.unknownAll) return no;
  const isAssign = (c) => c.argv.length === 0 && Object.keys(c.env ?? {}).length > 0 && !(c.redirects ?? []).length;
  const valueOk = (name, v) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || SPECIAL_NAMES.has(name) || SPECIAL_FAMILIES.test(name) || Object.hasOwn(ctx.env ?? {}, name)) return false;
    if (typeof v !== 'string' || !PATH_VALUE.test(v) || /^-/.test(v)) return false;
    const e = expandRefs(v, ctx);
    return !/[$`{}]/.test(e) && /^(?:\/|~|\.)/.test(e);
  };
  const inert = (c) => (isAssign(c) ? Object.entries(c.env).every(([k, v]) => valueOk(k, v)) : c.argv.length > 0 && ENV_INERT.has(baseOf(c.argv[0])) && !Object.keys(c.env ?? {}).length && !(baseOf(c.argv[0]) === 'printf' && c.argv.some((a) => /^-v/.test(a))) && !evaluatesSubscript(baseOf(c.argv[0]), c.argv.slice(1), ctx, c.raw)); // (printf -v NAME assigns a shell variable; test -v / a numeric comparison evaluates an array subscript)
  if (!cmds.every(inert)) return no;
  if (FUNCTION_TEXT.test(ctx.ghLine ?? '')) return no;
  return (c) => isAssign(c);
}

// T1.7 (c) / (f): a tool that reads a variable to decide WHERE it writes (git's GIT_TRACE*, less's LESSHISTFILE / LESSOPEN, a pager, rg's config) or what it loads (node's NODE_OPTIONS / NODE_PATH) is
// not read-only when the line sets one: as a prefix of the command, by an assignment or `export` / `declare -x` anywhere on the line, or through a name a sourced file may have changed.
// (Same reading as ghEnvTouched; a name only the session's own environment holds is outside the line's control, as for every command here.)
const GIT_TOOL_ENV = 'GIT_|LESS|PAGER|MANPAGER|MORE|BAT_|RIPGREP_';
const NODE_TOOL_ENV = 'NODE_OPTIONS|NODE_PATH';
const envPatterns = new Map();
function toolEnvTouched(cmd, ctx, src) {
  let p = envPatterns.get(src);
  if (!p) {
    p = {
      name: new RegExp(`^(?:${src})`),
      assign: new RegExp(`(?:^|[\\s;&|(\`{])(?:${src})[A-Za-z0-9_]*\\s*(?:\\+?=|\\[)`),
      keyword: /\b(?:export|declare|typeset|readonly|local|setenv)\b/,
      declared: new RegExp(`(?<![A-Za-z0-9_])(?:${src})`),
    };
    envPatterns.set(src, p);
  }
  const names = [...Object.keys(cmd.env ?? {}), ...Object.keys(ctx.vars ?? {}), ...(ctx.unknownVars ?? []), ...(ctx.pickUnknown ?? []), ...(ctx.srcChanged ?? []), ...(ctx.srcTouched ?? [])];
  if (names.some((n) => p.name.test(n))) return true;
  if (src === GIT_TOOL_ENV && inheritedToolEnvRisky(ctx.env)) return true;
  return lineTouchesToolEnv(ctx, src, p);
}
// #265 (d): the same variables in the HOOK's own environment (what the session was started with) reach the tool just as one on the line does. Not every inherited value is a risk: a terminal has LESS=-R,
// PAGER=less, GIT_EDITOR=true. A name is a risk by itself when it names a program or a file (LESSOPEN, GIT_EXTERNAL_DIFF, RIPGREP_*, any GIT_ name not on the short list of
// harmless ones), and a pager or an options variable (PAGER, GIT_PAGER, LESS, MORE ...) only when its VALUE is no plain pager name / no plain short options.
const PLAIN_PAGER = /^\s*(?:(?:\/opt\/homebrew|\/usr\/local|\/usr)?\/s?bin\/)?(?:less|more|cat|most|bat|head|tail)(?:\s+-{1,2}[A-Za-z][A-Za-z-]*)*\s*$/;
// (short option clusters, a few long ones; no option that names a file: -k lesskey, -o / -O log file, -t / -T tag file)
const LESS_FLAG = '(?:-(?![A-Za-z]*[kKoOtT])[A-Za-z]{1,12}|-[jxzhb]\\d{1,3}|--(?:quit-if-one-screen|RAW-CONTROL-CHARS|raw-control-chars|no-init|ignore-case|IGNORE-CASE|chop-long-lines|LONG-PROMPT|line-numbers|squeeze-blank-lines|no-keypad|clear-screen|tabs=\\d{1,2}))';
const PLAIN_OPTIONS = new RegExp(`^\\s*(?:${LESS_FLAG}(?:\\s+|$))*$`);
const HARMLESS_INHERITED = /^(?:GIT_(?:EDITOR|SEQUENCE_EDITOR|AUTHOR_\w+|COMMITTER_\w+|TERMINAL_PROMPT|ASKPASS|SSH|SSH_COMMAND|SSH_VARIANT|OPTIONAL_LOCKS|MERGE_AUTOEDIT|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM)|LESS(?:CHARSET|CHARDEF|BINFMT|UTFBINFMT|UTFCHARDEF|ANSIENDCHARS|ANSIMIDCHARS|SECURE)|BAT_(?:THEME|STYLE|TABS))$/;
const inheritedMemo = new WeakMap();
function inheritedToolEnvRisky(env) {
  if (!env || typeof env !== 'object') return false;
  const hit = inheritedMemo.get(env);
  if (hit !== undefined) return hit;
  const toolName = new RegExp(`^(?:${GIT_TOOL_ENV})`);
  let risky = false;
  for (const [n, v] of Object.entries(env)) {
    if (!toolName.test(n) || HARMLESS_INHERITED.test(n)) continue;
    const value = typeof v === 'string' ? v : '';
    if (/^(?:PAGER|MANPAGER|GIT_PAGER|BAT_PAGER)$/.test(n)) { if (!PLAIN_PAGER.test(value)) { risky = true; break; } } else if (/^(?:LESS|MORE)$/.test(n)) { if (!PLAIN_OPTIONS.test(value)) { risky = true; break; } } else { risky = true; break; }
  }
  inheritedMemo.set(env, risky);
  return risky;
}
// R1-F2 (#288): what the LINE says is the same for every command, so it is computed once per (line, pattern) and cached on ctx; it is linear too: the line is cut at `;`, `&`, `|` and a newline, and a
// segment is touched when its first declaring keyword is followed by a name of the family (the old single pattern backtracked from every keyword, and ran again for every isReadOnly call).
function lineTouchesToolEnv(ctx, src, p) {
  const line = ctx.ghLine ?? '';
  const memo = (ctx.envLineMemo ??= new Map());
  const hit = memo.get(src);
  if (hit && hit.line === line) return hit.touched;
  let touched = p.assign.test(line);
  if (!touched) {
    for (const seg of line.split(/[;&|\n]/)) {
      const k = p.keyword.exec(seg);
      if (k && p.declared.test(seg.slice(k.index + k[0].length))) { touched = true; break; }
    }
  }
  memo.set(src, { line, touched });
  return touched;
}

// #265 (e): a line that defines a function or an alias, or changes where the shell looks for programs (PATH), can make a read-only name run something else (`function cat { tee "$@"; }; cat FILE`,
// `PATH=/tmp/evil:$PATH; cat FILE`). So every command AFTER the first such definition on the line is no read-only call ('all': a function or alias can shadow any name, a builtin too; 'path': a builtin
// (echo, printf, test, [, cd) still runs as itself). A command before the definition ran before it. A PATH that only adds the usual system and tool folders is no change worth refusing
// (`export PATH=/opt/homebrew/bin:$PATH; cat FILE` is an everyday line); a prefix `PATH=… cmd` is judged for that one command.
const SAFE_PATH_ENTRY = /^(?:\$\{?PATH\}?|\/(?:opt\/homebrew\/|usr\/local\/|usr\/)?s?bin|(?:\$HOME|\$\{HOME\}|~)\/(?:\.local\/)?bin)$/;
const PATH_BUILTINS = new Set(['echo', 'printf', 'test', '[', ...CD_CMDS]);
const pathValueMoves = (v) => typeof v !== 'string' || !v.split(':').every((e) => SAFE_PATH_ENTRY.test(e));
const PATH_NAMES = ['PATH', 'path'];
const envMovesPath = (env) => env != null && PATH_NAMES.some((k) => Object.hasOwn(env, k) && pathValueMoves(env[k]));
const PATH_SETTERS = ['export', 'declare', 'typeset', 'readonly', 'local', 'setenv', 'env'];
// (a cheap necessary test, run on every command of every program text before the exact one: the first word ends in one of these names, any case, with or without .exe and the like; baseOf says the rest)
const SHADOW_WORD = /(?:alias|export|declare|typeset|readonly|local|setenv|env)(?:\.(?:exe|cmd|bat|com))?$/i;
const setsPath = (c, name) => {
  if (envMovesPath(c.env)) return true;
  if (!PATH_SETTERS.includes(name)) return false;
  return c.argv.slice(1).some((a) => { const m = /^(?:PATH|path)\+?=(.*)$/s.exec(a); return m !== null && pathValueMoves(m[1]); });
};
function shadowedCommands(cmds, ctx) {
  const out = new Map();
  let kind = null;
  for (const c of cmds) {
    if (kind !== null) { if (!out.has(c)) out.set(c, kind); continue; }
    if (c.argv.length > 0 && envMovesPath(c.env)) out.set(c, 'path'); // (PATH=… cmd: for that command only)
    const first = c.argv[0] ?? '';
    const name = SHADOW_WORD.test(first) ? baseOf(first) : '';
    if (c.ctl?.fn === true || name === 'alias' || (typeof c.raw === 'string' && c.raw.includes('function') && /^\s*function\b/.test(c.raw)) || (c.argv.length === 1 && ctx.lineDefs?.has(first))) kind = 'all';
    else if (setsPath(c, name)) kind = 'path';
  }
  return out;
}

// T1.7 (a): isReadOnly judges the words the shell will pass. A same-line name is replaced by its value first (`D=-delete; find S $D`); a word whose value is still only known at run time
// ($NAME no assignment gave, `$(…)`, a backtick) can be an option, so it is no read-only call. Where such a word can stand for an option: a word that starts with `$` or a backtick (the
// unknown part can be the whole option, `$O` = `-o/x`) or with `-` (`-delet$X`); for sed and awk, whose program is a plain word, any run-time part of it (`$1` and `$NF` of a quoted
// program are no shell variables and stay as they are).
const OPTION_TOOLS = new Set(['find', 'git', 'jq', 'tree', 'xxd', 'openssl', 'sort', 'rg']);
const PROGRAM_TOOLS = new Set(['sed', 'gsed', 'awk', 'gawk', 'mawk', 'nawk']);
const RUNTIME_PART = /[$`]/;
// A run-time part: a backtick, or a `$` followed by ANYTHING but the end of the word or a `/` (R3-F1 #288: `$(`, `${`, `$NAME`, `$@`, a positional parameter and zsh's `$=D`, `$~D`, `$^D`, `$+D`, and any
// spelling a later shell adds). A lone `$` at the end (the regex `foo$`) or before a slash (`$/`) is the text itself.
// #301: but not a `$` before `|`, `)`, `\`, a blank or a `"` (`rg 'foo$|bar'`, `test("^a$")`, `--grep='x$)'`): none of them starts an expansion in bash or zsh, and what they follow is a regex or text.
// A `$"` still counts in a word that starts with `-` or `$` (`$"-delete"` is the option -delete: bash's locale string), see runTime.
const RUN_TIME_PART = /`|\$(?![/|)\\\s"]|$)/;
const runTime = (e) => RUN_TIME_PART.test(e) || (e.includes('$"') && /^[-$]/.test(e));
const RUN_TIME = { test: runTime };
// Can the shell split a value on something other than blanks? IFS written anywhere on the line (assignment, export / declare / typeset / local / read / printf -v, a name built at run time: git-policy's
// SETS_BY_NAME), tracked as a variable, or possibly changed by a sourced file or an unreadable part of the line. (Mirrors git-policy's ifsMayBeSet.)
// R3-F3 (#288): what the LINE says is the same for every word, so it is scanned once per (ctx, line) and cached on ctx (like envLineMemo); the answer used to be recomputed for every expanded word.
function ifsMayBeSet(ctx) {
  if (ctx.unknownAll === true || Object.hasOwn(ctx.vars ?? {}, 'IFS') || Object.hasOwn(ctx.env ?? {}, 'IFS')) return true;
  if (ctx.unknownVars?.has('IFS') || ctx.pickUnknown?.has('IFS') || ctx.srcChanged?.has('IFS') || ctx.srcTouched?.has('IFS')) return true;
  const line = String(ctx.ghLine ?? '');
  const hit = ctx.ifsLineMemo;
  if (hit && hit.line === line) return hit.result;
  const result = [line, line.replace(/['"\\]/g, '')].some((x) => /IFS/.test(x) || SETS_BY_NAME.test(x));
  ctx.ifsLineMemo = { line, result };
  return result;
}
// R3 (#288): a word that an expansion changed is judged for the tools whose reading depends on where the words split (an option tool, a program tool, git) only when it stays ONE plain token however
// the shell reads it: a value with a blank (`N='x status'`: quoted it stays one operand, unquoted it is two; the same name next to another expansion or text, `"$A"$B`, is a third reading), a
// leading `(` (a zsh array value), an empty value (unquoted it drops the word and shifts every later one) or IFS possibly set (it splits on other characters, or on letters) is no read-only call.
// Rounds 1-3 enumerated the readings (whole, split) and each round found one more; no enumeration is left. A one-word value (`D=-name; find . $D x`) is judged on its value as before.
// R4-F3 (#288): and without a glob character: an unquoted result is also matched against the files of the directory (`D='-[d]elete'; find DIR $D`, with a file named -delete there, runs -delete).
function singleToken(e, ctx) {
  return e !== '' && !/\s/.test(e) && !/[*?[]/.test(e) && e[0] !== '(' && !ifsMayBeSet(ctx);
}
// R4-F3 / R5-B2 (#288): the shell expands a glob-spelled option word against the files of the directory (`find DIR -[d]elete` with a file named -delete there runs -delete; a file of that name is easy to
// make), so the word is judged by what it can turn into. R5: ANY unquoted word with a glob character that can match a string starting with `-` is a possible option (`*delete`, `?delete`,
// `[-]delete`, `--[d]elete`), not only a word that starts with a literal dash. It is no read-only call when it can become one of the tool's refused options. A refused option is a pattern over the
// characters of the word: a literal one (an exact option, or `prefix`: any word that begins with it), or for the tools whose refusal is a pattern over the letters of a cluster (sort, tree, jq, sed,
// awk) any word of a dash and at least one more character. (`rg --glob=*.mjs`, `rg -g*.ts` and `ls *.md` cannot become --pre and stay as they were.)
const optLit = (opt, prefix) => [...opt].map((c) => ({ c })).concat(prefix ? [{ any: true, star: true }] : []);
const OPT_ANY = [{ c: '-' }, { any: true }, { any: true, star: true }];
const GLOB_PATTERNS = {
  find: ['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls'].map((o) => optLit(o, false)),
  rg: [optLit('--pre', true)],
  git: ['-c', '-C', '--config-env', '--exec-path', '--git-dir', '--work-tree', '--namespace', '--output', '--ext-diff'].map((o) => optLit(o, true)),
  xxd: [optLit('-r', true)],
  openssl: ['-out', '-sign', '-prverify'].map((o) => optLit(o, false)),
};
for (const n of ['sort', 'tree', 'jq', 'sed', 'gsed', 'awk', 'gawk', 'mawk', 'nawk', 'git grep']) GLOB_PATTERNS[n] = [OPT_ANY];
// rsync (R5-B3): the options that delete (at the destination, or the sources); the same engine
const RSYNC_DELETE_PATTERNS = ['--del', '--delete', '--delete-before', '--delete-during', '--delete-delay', '--delete-after', '--delete-excluded', '--delete-missing-args', '--remove-source-files', '--remove-sent-files'].map((o) => optLit(o, false));
// (R6-F3: and the characters of a zsh glob group, qualifier, numeric range or extended glob: `(a|b)`, `name(.)`, `<1-3>`, `^x`, `a~b`, `a#`. A `#` or `~` first in a word is no glob; `|` only stands in a word inside a group)
const GLOB_CHARS = /[*?[()^<>]|.[#~]/;
// Can the glob word `w` become a word that matches the token pattern `toks` (every token one character: {c} that character, {any} any character but `/`; {star} zero or more of it)?
// A product of the glob's elements and the pattern positions: linear in the word (the pattern is a few characters long). A glob element (`*`, `?`, a bracket) never matches `/`; a literal `/` of the word is part of a path the pattern spans.
function globMeets(w, toks) {
  // R6-F3 / R7-B1: a group, qualifier, range or extended glob (`(a|b)`, `@(-x)`, `+(-x)`, `!(x)`, `x(#c0)-x`, `x#-x`, `a~b`, `^x`, `<1-3>`) is not read, it is too tangled: the word is a possible option WHATEVER it starts with
  // (round 6 let a word that starts with a plain character through, and `x#` and `@(…)` match a string that starts with a dash). The cost: a quoted program with a paren, next to an unquoted glob on the same line.
  if (/[()^<>]|.[#~]/.test(w)) return true;
  const els = globElements(w);
  if (els === null) return true; // (too tangled to read: it may be anything)
  const m = toks.length;
  const close = (S) => { for (let j = 0; j < m; j++) if (S.has(j) && toks[j].star) S.add(j + 1); return S; };
  let at = close(new Set([0]));
  for (const e of els) {
    const next = new Set();
    if (e.k === '*') {
      const lo = Math.min(...at);
      for (let j = lo; j <= m; j++) next.add(j);
    } else {
      for (const j of at) {
        if (j >= m) continue;
        const t = toks[j];
        if (e.k === 'c' ? (t.any || t.c === e.c) : true) next.add(t.star ? j : j + 1);
      }
    }
    if (!next.size) return false;
    at = close(next);
  }
  return at.has(m);
}
// R6-F1 / F2 (#288): the text of a command with its quoted strings removed, in ONE pass (the regexes this replaces were quadratic on an unterminated quote). An escaped character stays as written (`\\x`).
// R8 (#288): the ONLY reader of this is unquotedGlob, which adds denials. The cd narrowing does not read quotes any more (it takes its facts from the parser).
// null: cannot be told -- no text, an unterminated quote, an ANSI-C / locale string (`$'…'`, `$"…"`: a backslash-quote in it does not end the string, and the parser keeps no per-word quoting to ask),
// text that may hold a comment or a heredoc body (R7-F1: a quote in a comment or a heredoc body is no quote: an unquoted `#` at the start of a word, or a `<<` anywhere), a backtick anywhere (R8-F2: the body
// of a backtick substitution has its own backslash and comment rules), or a `$(` / `${` / backtick inside a double-quoted string (R8-B1 / F1: the shell starts a new quoting context there, which this flat
// reader cannot follow) -- so unquotedGlob reads every one of them as holding a glob.
// (R7-F4: the `$'` / `$"` test is made here, at the top level only: a `$` that ends a quoted string -- `grep 'x$' f` -- starts nothing.)
function withoutQuotes(raw) {
  if (typeof raw !== 'string') return null;
  const n = raw.length;
  const out = [];
  let from = 0;
  for (let i = 0; i < n; i++) {
    const c = raw[i];
    if (c === '\\') i++;
    else if (c === '`') return null;
    else if (c === '$') {
      if (raw[i + 1] === "'" || raw[i + 1] === '"') return null;
    } else if (c === '<') {
      if (raw[i + 1] === '<') return null;
    } else if (c === '#') {
      if (i === 0 || /[\s;&|()<>]/.test(raw[i - 1])) return null;
    } else if (c === "'") {
      const j = raw.indexOf("'", i + 1);
      if (j < 0) return null;
      out.push(raw.slice(from, i));
      i = j;
      from = j + 1;
    } else if (c === '"') {
      let j = i + 1;
      while (j < n && raw[j] !== '"') {
        const d = raw[j];
        if (d === '`' || (d === '$' && (raw[j + 1] === '(' || raw[j + 1] === '{'))) return null;
        j += d === '\\' ? 2 : 1;
      }
      if (j >= n) return null;
      out.push(raw.slice(from, i));
      i = j;
      from = j + 1;
    }
  }
  out.push(raw.slice(from));
  return out.join('');
}
const GLOB_IN_WORD = /[*?[(^]|\S[#~]|<[\d-]*>/;
// Is there an unquoted glob character in the raw text of the command? A quoted `'*.ts'` or an escaped `\*` is never expanded against the files; a line withoutQuotes cannot read: yes.
// (R6-F3: a zsh group `(`, a numeric range `<->`, `^`, and a `#` or `~` inside a word count too.)
function unquotedGlob(raw) {
  const t = withoutQuotes(raw);
  return t === null || GLOB_IN_WORD.test(t.replace(/\\[\s\S]/g, ''));
}
// The options end at a lone `--` for the tools that read it so (a pathspec or a file after it is no option)
const DASHDASH_ENDS = new Set(['git', 'rg', 'sort', 'tree', 'jq', 'xxd', 'sed', 'gsed']);
function globWordMeets(a, pats) {
  return GLOB_CHARS.test(a) && pats.some((p) => globMeets(a, p));
}
// `orig`: the words as written. R6-B1: a word that expansion changed (`D="--[d]elete"; find DIR $D`) is matched against the files after the expansion, so each blank-split piece of it is tested, whatever the raw text says.
// #312: `lit` is the parser's own list of the words with no unquoted glob character and no expansion in them (cmd.litWords, read from the lexer's per-word quoting): `rg '^(a|b)' DIR/*.md` has an unquoted
// glob, but the quoted program is no glob. Absent (a command the parser did not build): the line-wide reading, as before. A word that is both quoted and unquoted on the command is not listed (the text is the key).
function globOptionRisky(name, args, raw, orig = args, lit = undefined) {
  const pats = Object.hasOwn(GLOB_PATTERNS, name) ? GLOB_PATTERNS[name] : undefined; // (hasOwn: a command word like `constructor`, #1562)
  if (!pats || !args.some((a) => GLOB_CHARS.test(a))) return false;
  const globs = unquotedGlob(raw);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--' && DASHDASH_ENDS.has(name)) break;
    if (!GLOB_CHARS.test(a)) continue;
    if (globs && !(lit !== undefined && orig[i] === a && lit.has(a)) && globWordMeets(a, pats)) return true;
    if (orig[i] !== a && a.split(/\s+/).some((piece) => globWordMeets(piece, pats))) return true;
  }
  return false;
}
// Returns { args, unknown }: the words isReadOnly judges (every word with a same-line name replaced by its value) and whether the call is unknown (no read-only call): a word of one of these tools that
// still holds a run-time part anywhere (R2-F3), or an expanded word that is not one plain token (above).
// A sed / awk program keeps its exemption: `$1` and `$NF` of a quoted program are no shell variables, so only a substitution, `${`, `$@`, `$*` or a name the line touches counts.
// The words of a plain, unwrapped jq call that the shell takes as written (cmd.litWords: a quoted program or value): a `$` there is jq's own variable (`as $g`, `--arg d X 'select(.ts > $d)'`), no shell expansion.
// jq has no option that writes a file or runs a program (it only loads code and files), so nothing else of its judgement changes: redirects and pipes are judged as for `cat`.
function plainJqWords(cmd, ctx) {
  const plain = bareName(cmd.argv[0]) === 'jq' && ctx.shell !== 'powershell' && (cmd.depth ?? 0) === 0 && !cmd.wrapped && !cmd.spawn && !cmd.viaRunner && !cmd.fanWords && !Object.keys(cmd.env ?? {}).length;
  return plain ? cmd.litWords : undefined;
}
// `lit`: words judged as written (plainJqWords)
function judgedWords(name, args, ctx, lit) {
  if (!args.some((a) => RUNTIME_PART.test(a))) return { args, unknown: false };
  const touched = (n) => Object.hasOwn(ctx.vars ?? {}, n) || ctx.unknownVars?.has(n) || ctx.pickUnknown?.has(n) || ctx.srcChanged?.has(n) || ctx.srcTouched?.has(n) || ctx.unknownAll === true;
  // #298: `python -m json.tool IN [OUT]` writes its second operand, so how many operands the words make is what judges it: it is read like an option tool (no run-time word, the split reading of an expanded word)
  // (R1-B1: the module word is read as expanded: `M=json.tool; python3 -m "$M" $(…)` is the same call as the literal one; #463: so is the flag: `F=-m; python3 $F json.tool $(…)`)
  const optionLike = OPTION_TOOLS.has(name) || (/^python3?$/.test(name) && args.length > 1 && (RUNTIME_PART.test(args[0]) ? expandRefs(args[0], ctx) : args[0]) === '-m' && (RUNTIME_PART.test(args[1]) ? expandRefs(args[1], ctx) : args[1]) === 'json.tool');
  const tool = optionLike || PROGRAM_TOOLS.has(name);
  // #1691: only literal `$HOME/` was replaced and the home folder is one plain token: a blank was written in the word, so it was quoted and nothing new splits (singleToken's other reasons stay).
  // (homeNamed too: `touched` does not see `HOME=…`, `for HOME in` or `set -A HOME`)
  const quotedBlank = (a, e) => !RUNTIME_PART.test(noHome(a)) && e === a.replace(HOME_PREFIX, () => ctx.homePosix) && singleToken(e.replace(/\s/g, ''), ctx) && singleToken(ctx.homePosix, ctx) && !touched('HOME') && !homeNamed(String(ctx.ghLine ?? ''));
  let unknown = false;
  const words = [];
  for (const a of args) {
    if (ctx.budget) checkDeadline(ctx.budget); // (a word list of many expansions: the shared deadline is a checkpoint here too)
    if (!RUNTIME_PART.test(a) || lit?.has(a)) { words.push(a); continue; }
    let e = expandRefs(a, ctx);
    // (#359 C) a sed / awk program that expandRefs changed only by reading its backslashes as `/` (`/3\.3/,$p`) is judged as written; not with a zsh expansion flag (`$=p`), whose name the check below does not see
    if (PROGRAM_TOOLS.has(name) && e === a.replace(/\\/g, '/') && !/\$[=~^+]/.test(a)) e = a;
    if (RUNTIME_PART.test(e)) {
      if (PROGRAM_TOOLS.has(name)) { if (/`|\$[({@*]/.test(e) || [...e.matchAll(/\$(\w+)/g)].some((m) => touched(m[1]))) unknown = true; }
      else if (optionLike && RUN_TIME.test(e)) unknown = true;
    }
    if (e !== a && tool && !singleToken(e, ctx) && !quotedBlank(a, e)) unknown = true;
    words.push(e);
  }
  return { args: words, unknown };
}
// R1-B2 / R2-B1 / R2-F1 / R3 (#266): bash and zsh read some operands as a variable NAME or an arithmetic expression, and evaluate an array subscript in it (`test -v 'a[$(rm "$T")]'` runs the
// substitution). Such a call with an operand holding `[`, `$(` or a backtick is no read-only call. The forms: `test` / `[` with -v, -R, -t (zsh reads its operand as arithmetic) or a numeric
// comparison (-eq -ne -lt -le -gt -ge); `printf -v`; and zsh's printf, which reads the argument of a numeric conversion (%d %i %u %o %x %X %e %E %f %g %G) and of a `*` width / precision as
// arithmetic with no -v at all. Both the words as written and as expanded are judged (a same-line name may carry the subscript or the option); a printf option word that is still only known
// at run time can be -v, and a format still only known at run time can hold a numeric conversion.
// Rounds 1-3 kept finding one more spelling, so the check fails closed for the class (R3): test, `[`, `[[` and printf are no read-only call when ANY word, as written or as expanded, holds a
// subscript-evaluation form (SUBSCRIPT_FORM: a `[` followed later in the word by `$(`, `${`, `$[` or a backtick), whatever the operator or the format. The precise analysis below stays for the words
// that only hold a run-time part (`"$(cmd)"`, whose output may be such a form). A same-line assignment whose value holds the form is refused by assignmentOnlyHarmless (PATH_VALUE has no `[`),
// which matters because zsh evaluates the VALUE of a name read as arithmetic (`y='a[$(…)]'; printf '%d' y`).
const SUBSCRIPT_EVAL = /[\[`]|\$[({]/;
// (R1-B1 #288: one linear scan, the first `[` and then one search after it; the old pattern rescanned to the end of the word from every `[`: 190 kB of `[` took 28 s)
const AFTER_BRACKET = /\$[({[]|`/;
const SUBSCRIPT_FORM = { test(w) { const i = String(w).indexOf('['); return i !== -1 && AFTER_BRACKET.test(String(w).slice(i + 1)); } };
const PRINTF_PLAIN_SPEC = /^%[-+ #0-9.]*[sbcq]/; // (a conversion whose argument is never read as arithmetic)
const PRINTF_PERCENT_ESCAPE = /\\(?:[xuU]|[0-7][0-7])/; // (a hex, unicode or octal escape can spell a %: zsh decodes \u0025d to a live %d; a lone \0 or a \n stays plain)
function printfFormatEvaluates(fmt) {
  if (/[$`]/.test(fmt) || PRINTF_PERCENT_ESCAPE.test(fmt)) return true; // (not known)
  let rest = fmt.replace(/%%/g, '');
  while (rest.includes('%')) {
    rest = rest.slice(rest.indexOf('%'));
    const m = PRINTF_PLAIN_SPEC.exec(rest);
    if (!m) return true; // (a numeric conversion, a `*`, or a form this check does not know)
    rest = rest.slice(m[0].length);
  }
  return false;
}
// R4-F1 (#266): test / [ / [[ are read BY POSITION, not by hunting for a bracket. Strip the closing `]` / `]]` and a leading `!`; then one word is a plain string, two words are a unary
// operator and its operand, three are an operand, a binary operator and an operand; every other shape (-a, -o, parentheses, more words) is unknown. The operator must be a LITERAL word (no `$`,
// no backtick): a run-time operator can be -v, -t or -eq whatever the operands look like. A word that holds a run-time part and is not double-quoted is split by the shell into any number of
// words (probed with zsh 5.9: `test -n $(printf 'x -a -v a\x5b'; …)` runs the subscript's substitution), so then no position can be trusted and the call is judged as an unknown shape.
const TEST_UNARY = new Set(['-n', '-z', '-e', '-f', '-d', '-s', '-r', '-w', '-x', '-L', '-h', '-b', '-c', '-p', '-S', '-g', '-u', '-k', '-O', '-G', '-N']); // (read no operand as a name or arithmetic)
const TEST_UNARY_EVAL = new Set(['-v', '-R', '-t']); // (a variable name, or arithmetic in zsh)
const TEST_BINARY = new Set(['=', '==', '!=', '<', '>', '-nt', '-ot', '-ef']); // (string and file comparisons)
const TEST_BINARY_EVAL = /^-(?:eq|ne|lt|le|gt|ge)$/; // (arithmetic)
// Is there a `$` expansion or a backtick in `raw` outside double quotes? Single quotes and backslashes are honoured and a `$(…)` or a backtick pair is read as a unit; anything this scan cannot
// follow (an unbalanced quote, `$'…'`) counts as unquoted. No `raw` is the same.
function unquotedRuntime(raw) {
  if (typeof raw !== 'string') return true;
  const n = raw.length;
  const skipTick = (i) => { for (; i < n; i++) { if (raw[i] === '\\') i++; else if (raw[i] === '`') return i + 1; } return -1; };
  let skipSub, skipDq;
  skipSub = (i) => { // just after `$(`: the index after the matching `)`
    let depth = 1;
    while (i < n) {
      const c = raw[i];
      if (c === '\\') i += 2;
      else if (c === "'") { const j = raw.indexOf("'", i + 1); if (j < 0) return -1; i = j + 1; }
      else if (c === '"') { i = skipDq(i + 1); if (i < 0) return -1; }
      else if (c === '`') { i = skipTick(i + 1); if (i < 0) return -1; }
      else if (c === '(') { depth++; i++; } else if (c === ')') { i++; if (--depth === 0) return i; } else i++;
    }
    return -1;
  };
  skipDq = (i) => { // just after an opening double quote: the index after the closing one
    while (i < n) {
      const c = raw[i];
      if (c === '\\') i += 2;
      else if (c === '"') return i + 1;
      else if (c === '$' && raw[i + 1] === '(') { i = skipSub(i + 2); if (i < 0) return -1; }
      else if (c === '`') { i = skipTick(i + 1); if (i < 0) return -1; }
      else i++;
    }
    return -1;
  };
  for (let i = 0; i < n;) {
    const c = raw[i];
    if (c === '\\') i += 2;
    else if (c === "'") { const j = raw.indexOf("'", i + 1); if (j < 0) return true; i = j + 1; }
    else if (c === '"') { i = skipDq(i + 1); if (i < 0) return true; }
    else if (c === '`' || (c === '$' && /[({'\w@*#?!$=~^+-]/.test(raw[i + 1] ?? ''))) return true;
    else i++;
  }
  return false;
}
// R5-F4 (#266): a word that splits into several words even inside double quotes: `"${(@f)$(cmd)}"` (any flag group), `"$@"`, `"$*"`, `"${@}"`, `"${arr[@]}"`, `"${arr[*]}"`. Probed with zsh 5.9: test
// "${(@f)$(cat f)}", test "$@" and test "${arr[@]}" hand test several words, so no position can be trusted (quoted or not).
const SPLITTING_WORD = /\$\{\(|\$\{=|\$=|\$[@*]|\$\{[@*]|\[[@*]\]/; // (R6-F4: `"${=x}"` and `"$=x"` split inside double quotes too)
function testEvaluates(name, args, words, expand, raw) {
  const rtWord = (a) => RUNTIME_PART.test(a) || SUBSCRIPT_EVAL.test(a) || RUNTIME_PART.test(expand(a)) || SUBSCRIPT_EVAL.test(expand(a));
  if (args.some((a) => SPLITTING_WORD.test(a) || SPLITTING_WORD.test(expand(a)))) return true; // (the words it makes are unknown: no read-only call)
  const unknownShape = args.some(rtWord); // (an unknown shape is no read-only call when ANY word, as written or as expanded, is run-time or may hold a subscript)
  if (!unknownShape) return false;
  if (args.some((a) => RUNTIME_PART.test(expand(a))) && unquotedRuntime(raw)) return true; // (a word the shell splits: no position holds)
  const w = [...args];
  if (name === '[' && w.at(-1) === ']') w.pop();
  else if (name === '[[' && w.at(-1) === ']]') w.pop();
  while (w[0] === '!') w.shift();
  const lit = (a) => !RUNTIME_PART.test(a);
  const evalWord = () => words.some((a) => SUBSCRIPT_EVAL.test(a)); // (the known operators that evaluate: as before, any word that holds a subscript form)
  if (w.length === 1) return false; // (a plain string, whatever it holds; a run-time word that is double-quoted stays one word)
  if (w.length === 2) {
    if (!lit(w[0])) return true;
    if (TEST_UNARY_EVAL.has(w[0])) return evalWord();
    return !TEST_UNARY.has(w[0]);
  }
  if (w.length === 3) {
    if (!lit(w[1])) return true;
    if (TEST_BINARY_EVAL.test(w[1])) return evalWord();
    return !TEST_BINARY.has(w[1]);
  }
  return true;
}
// R4-F2 / R5 / R6 (#266): an expansion that ASSIGNS (`${y:=w}`, `${y::=w}`, `${y=w}`, `${1:=w}`, `${=y:=w}`) plants the text of w as the value of y; a later `printf '%d' y` / `(( y ))` /
// `let y` reads that value as arithmetic and evaluates a subscript in it (zsh). Rounds 4-6 kept finding one more spelling (a flag, a prefix, the zero-colon form, a positional name, a flag group long or
// decoyed enough to hide the name, a here-string or heredoc), so the class is refused: a command is no read-only call when ANY of its words, its env values, its redirect targets or its own text (which
// holds a here-string and a redirect word), or a heredoc body of the line, holds
//   (a) a `${(` flag group, a `$((` or a `$[`: each can run a substitution or evaluate a subscript with no assignment at all (the `(e)` flag, `$((path[\$(cmd)]))`), and a flag group may hold quotes,
//       substitutions and a `}` that does not close the expansion, so nothing between its `${(` and its name can be trusted (R6-B1, R6-F3, R6-F5);
//   (b) an `=` (so `=`, `:=`, `::=`) after a name char or a `]`, between the first `${` and the last `}` of the text, whose word is not plain path characters up to a closing brace (R6-F2: a
//       positional name counts). One linear pass: the first head and the last `}` are found once and each `=` is judged where it stands, so no decoy `}` ends the region early and no head is
//       rescanned (R6-F1: a hook past the host's 15 s is ALLOWED, and the two lazy patterns of round 5 backtracked quadratically: 16 s at 190 kB). Over-matching (`${x:-a=$(b)}`, `echo ${A} k=$(b)`) fails closed.
const EVALUATING_WORD = /\$\{\(|\$\(\(|\$\[|\$(?:[\p{L}\p{N}_]+|[@*#?$!-])\[|\}\[/u; // (`$name[…]`, `${name}[…]` and (R7-F2) `$@[` `$*[` `$#[` `$?[` `$$[` `$![` `$-[` are subscripts too; each alternative is anchored on its `$` and holds at most one repetition of a class that excludes `$`, so the scan is linear)
const PLAIN_DEFAULT = /[A-Za-z0-9_./~+-]*\}/y; // (the default word up to its closing brace: plain path characters only; sticky, so it is matched where the `=` ends and nowhere else)
const SPAN_STOP = /[[`'"\\{]/; // (inside a `${…}`: what can run a substitution, evaluate a subscript, hide a `}` or open a brace of its own; with `$(` it makes the span unjudgeable, so the text is refused)
const isDigit = (c) => c >= '0' && c <= '9';
const isNameChar = (c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || isDigit(c) || c === '_' || c.charCodeAt(0) > 127; // (non-ASCII: a letter, a mark or a surrogate half; zsh with MULTIBYTE allows them in a name)
// The `:` of a `${name:…}` at text[i] (R7-F1 / PP3): `:- :+ := :? :# :| :^` are operators (their word is scanned by the caller for what can run); `::=` is the assigning operator (`::` alone is NOT one: zsh may read
// `${x::len}` as an offset plus an arithmetic length). Anything else is an offset (and length): zsh evaluates it as arithmetic, so only plain digits are accepted (`:1`, `:1:2`, `: -1`; `:-1` is the default
// operator). Returns true when the colon is acceptable. Linear: it only walks forward.
function colonOk(text, i) {
  const n = text.length;
  const c = text[i + 1];
  if (c === '-' || c === '+' || c === '=' || c === '?' || c === '#' || c === '|' || c === '^') return true;
  if (c === ':') return text[i + 2] === '=';
  let j = i + 1;
  for (let part = 0; part < 2; part++) {
    while (j < n && (text[j] === ' ' || text[j] === '\t')) j++;
    if (text[j] === '-') j++;
    const d = j;
    while (j < n && isDigit(text[j])) j++;
    if (j === d) return false;
    while (j < n && (text[j] === ' ' || text[j] === '\t')) j++;
    if (text[j] === ':' && part === 0) { j++; continue; }
    break;
  }
  return text[j] === '}';
}
// One linear pass with a stack depth of open `${` (R7-B1, R7-F1, PP3-a/b/c): every `${…}` is judged against its TRUE closing brace, however deep, and no regex with overlapping repetitions is used.
//   - the head: flag chars `= ~ ^ + ! #`, then a plain name (letters, digits, `_`, non-ASCII) or ONE special char `@ * ? $ ! -`; a head that goes on with `$`, `{`, `(`, `[` or a quote is refused (a nested head);
//   - the char after the head: `}` ends, `:` must be a known operator or a plain-digit offset / length, anything else (`%`, `#`, `/`, `-`, `=`, a space ...) starts a pattern or default word;
//   - inside any open span a `[`, a backtick, a quote, a backslash, a bare `{` or a `$(` (also `$((`) refuses the text: the span may run a substitution or evaluate a subscript, or hide a `}`;
//   - a `}` that closes an inner span and is followed by `:` or `[` is refused (a nested head with an offset). Over-matching fails closed (`${x:-${y}:z}`, `${x:-"a"}`, a lone `{` in a default word).
function scanExpansions(text, first) {
  const n = text.length;
  let depth = 0;
  for (let i = first; i < n;) {
    const c = text[i];
    if (c === '$' && text[i + 1] === '{') {
      depth++;
      let j = i + 2;
      while (j < n && '=~^+!#'.includes(text[j])) j++;
      if (j < n && isNameChar(text[j])) { while (j < n && isNameChar(text[j])) j++; }
      else if (j < n && '@*?$!-'.includes(text[j])) {
        if (text[j] === '$' && (text[j + 1] === '{' || text[j + 1] === '(' || text[j + 1] === '$' || (j + 1 < n && isNameChar(text[j + 1])))) return true; // (a head that is itself an expansion)
        j++;
      }
      const h = text[j];
      if (h === undefined) return false; // (the text ends in a head: nothing more to judge)
      if (h === '[' || h === '$' || h === '{' || h === '(' || h === '`' || h === "'" || h === '"' || h === '\\') return true;
      if (h === ':' && !colonOk(text, j)) return true;
      i = j;
    } else if (c === '}') {
      if (depth > 0) {
        depth--;
        if (depth > 0 && (text[i + 1] === ':' || text[i + 1] === '[')) return true; // (PP3-c: a nested head with an offset)
      }
      i++;
    } else if (depth > 0 && (SPAN_STOP.test(c) || (c === '$' && text[i + 1] === '('))) return true;
    else i++;
  }
  return false;
}
function plantsInText(text) {
  if (typeof text !== 'string') return false;
  if (EVALUATING_WORD.test(text)) return true;
  const first = text.indexOf('${');
  if (first === -1) return false;
  const end = text.lastIndexOf('}');
  if (scanExpansions(text, first)) return true;
  // an `=` after a name char, a `]` or any non-ASCII char (zsh with MULTIBYTE allows letters like `é` in a name; a mark or a surrogate half is above 127 too) assigns when its word is not plain
  let at = text.indexOf('=', first + 2);
  while (at !== -1 && at < end) {
    let k = at - 1;
    if (text[k] === ':') k--; // (`:=`)
    if (text[k] === ':') k--; // (`::=`)
    if (k >= 0 && (text[k] === ']' || /\w/.test(text[k]) || text.charCodeAt(k) > 127)) {
      PLAIN_DEFAULT.lastIndex = at + 1;
      if (!PLAIN_DEFAULT.test(text)) return true;
    }
    at = text.indexOf('=', at + 1);
  }
  return false;
}
function plantsSubscript(cmd, ctx) {
  if (ctx?.budget) checkDeadline(ctx.budget);
  const texts = [...cmd.argv, ...Object.values(cmd.env ?? {}), ...(cmd.redirects ?? []).map((r) => r.target), cmd.raw];
  // (a heredoc body is on no command: ctx.heredocPlants says whether a body of this text holds one)
  return ctx?.heredocPlants === true || texts.some(plantsInText);
}
function evaluatesSubscript(name, args, ctx, raw) {
  if (ctx?.budget) checkDeadline(ctx.budget);
  const test = name === 'test' || name === '[' || name === '[[';
  if (!test && name !== 'printf') return false;
  const expand = (a) => (/[$`]/.test(a) ? expandRefs(a, ctx) : a);
  const words = [...args, ...args.map(expand)];
  if (words.some((a) => SUBSCRIPT_FORM.test(a))) return true; // (the class rule: whatever the operator or the format)
  if (test) return testEvaluates(name, args, words, expand, raw);
  if (!words.some((a) => SUBSCRIPT_EVAL.test(a))) return false;
  if (words.some((a) => /^-v/.test(a))) return true;
  // the format: the first word that is no option; `--` ends the options (the next word is the format, a dash word or not), a lone `-` is the format itself
  let fmt = -1;
  for (let i = 0; i < args.length; i++) {
    const e = expand(args[i]);
    if (RUNTIME_PART.test(e)) return true; // (an option or a format only known at run time)
    if (e !== args[i] && (/^-/.test(args[i]) || /^-/.test(e))) return true; // (a name rewrites a dash word: unknown)
    if (e === '--') { fmt = i + 1; break; }
    if (/^-./.test(e)) continue;
    fmt = i;
    break;
  }
  if (fmt < 0 || fmt >= args.length) return true; // (all options, or `--` and nothing after it)
  const operands = args.slice(fmt + 1);
  if (!operands.some((a) => SUBSCRIPT_EVAL.test(a) || SUBSCRIPT_EVAL.test(expand(a)))) return false;
  return printfFormatEvaluates(args[fmt]) || printfFormatEvaluates(expand(args[fmt])); // (the format as written and as expanded)
}
// The deny reason of the PowerShell fail-closed rule below (R14-B1 / F1 / F2 / F3), or null. A function so the hook-surface check, which runs earlier, can name this more specific rule first (a directory change plus a write on one line).
function psWriteRefusal(cmds, raw, ctx) {
  const psDecoded = raw.includes('`') ? psDecodeBackticks(raw) : raw;
  // (the Bash parse reads a block comment `<# ... #>` as a line comment and drops the rest of the line, so the commands are also read from the text with its block comments cut out; an unterminated `<#` counts as a write)
  // (the cut ignores quotes, so a quoted `<#` and `#>` could swallow a write between them: block comments are cut only from text with no quote character at all, else the raw text is judged as it stands, where `<` and `>` already count as a write)
  // (R16-F1: nor does the cut know a `#` line comment, which PowerShell ends at a lone carriage return and the guard's parser does not, so a `<#` inside one is no block comment: cut only when the text holds no CR and no `#` outside the matched pairs)
  const stripped = /['"`‘-‟\r]/.test(raw) || raw.replace(/<#[\s\S]*?#>/g, ' ').includes('#') ? raw : raw.replace(/<#[\s\S]*?#>/g, ' ');
  const nonReadOnly = (c) => c.argv.length > 0 && !CD_CMDS.has(baseOf(c.argv[0])) && !PS_DRIVE_WORD.test(c.argv[0]) && !isReadOnly(c, ctx);
  // R15-B1 / F1: on a line PowerShell reads differently from the guard's parser (psUnparsed: a backslash escape, a typographic quote, any not-plain text) the parsed list is not trusted: it writes unless provably read-only from the raw text
  const writes = cmds.some(nonReadOnly) || psRedirects(stripped) || stripped.includes('<#') || (stripped !== raw && simpleCommands(stripped).some(nonReadOnly)) || ((ctx.psHazard || psUnparsed(raw)) && !psRawReadOnly(stripped));
  if (writes) {
    const texts = [raw, ...(psDecoded !== null && psDecoded !== raw ? [psDecoded] : []), ...(raw.includes('`') ? [raw.replace(/`/g, '')] : [])];
    if (psChangesDirectory(texts)) {
      return `On PowerShell a directory change and a write cannot share one command line (the folder the write lands in cannot be read safely from the text): run the directory change (cd / Set-Location / a drive like C:) as its own command, then the write (${PROTECTED_MSG})`;
    }
    const mixed = psMixedWord(raw);
    if (mixed !== undefined) {
      return `On PowerShell a word that mixes a backslash and a quote cannot be read safely (${mixed.length > 60 ? `${mixed.slice(0, 60)}...` : mixed}): write the path with forward slashes or quote the whole word (${PROTECTED_MSG})`;
    }
  }
  return null;
}
function isReadOnly(cmd, ctx) {
  if (ctx?.budget) checkDeadline(ctx.budget); // (the shared deadline: every read-only judgement is a checkpoint)
  const argv = cmd.argv;
  if (!argv.length) return false;
  if (ctx.psHazard) return false;
  const name = baseOf(argv[0]);
  const shadow = ctx.shadowed?.get(cmd);
  if (shadow !== undefined && (shadow === 'all' ? !CD_CMDS.has(name) : !PATH_BUILTINS.has(name))) return false; // (#265 e)
  const judged = judgedWords(name, argv.slice(1), ctx, plainJqWords(cmd, ctx));
  if (judged.unknown) return false;
  if (evaluatesSubscript(name, argv.slice(1), ctx, cmd.raw)) return false;
  if (plantsSubscript(cmd, ctx)) return false;
  // R1-B1 (#266): a sed / awk program is plain program text, and the expansion above rewrites a same-line name in it (`system=length; awk 'BEGIN { $system("rm S") }'` reads as length(...)
  // while awk runs system()). The program as written must be read-only too.
  if (PROGRAM_TOOLS.has(name) && !(name === 'sed' || name === 'gsed' ? sedReadOnly(argv.slice(1)) : awkReadOnly(argv.slice(1), cmd.env))) return false;
  return readOnlyWith(name, judged.args, cmd, ctx, argv);
}
function readOnlyWith(name, args, cmd, ctx, argv) {
  if (CD_CMDS.has(name)) return true; // its effect (later relative paths) is tracked through the directory list
  if (globOptionRisky(name, args, cmd.raw, argv.slice(1), cmd.litWords)) return false; // (R4-F3 / R5-B2: a glob-spelled option; #312: a quoted word is no glob)
  if (READ_ONLY.has(name)) {
    if (name === 'rg' && args.some((a) => a === '--pre' || a.startsWith('--pre='))) return false;
    return !(['less', 'more', 'bat', 'rg'].includes(name) && toolEnvTouched(cmd, ctx, GIT_TOOL_ENV));
  }
  if (name === 'pwd') return argv[0] === 'pwd' && ctx.plainPwd === true && !cmd.depth && !ctx.shadowed?.has(cmd) && argv.slice(1).every((a) => /^-[LP]+$/.test(a)); // (#1791: see plainPwd)
  if (name === 'find') return !args.some((a) => FIND_UNSAFE.test(a));
  if (name === 'git') return gitReadOnly(args, cmd, argv.slice(1), ctx.shell === 'powershell' ? undefined : cmd.litWords) && !toolEnvTouched(cmd, ctx, GIT_TOOL_ENV);
  if (name === 'gh') return ghReadOnly(args, cmd, ctx);
  if (name === 'jq') return !args.some((a) => /^-[A-Za-z]*i/.test(a) || a === '--in-place');
  if (name === 'sed' || name === 'gsed') return sedReadOnly(args);
  if (name === 'awk' || name === 'gawk' || name === 'mawk' || name === 'nawk') return awkReadOnly(args, cmd.env);
  if (name === 'sort') return sortArgsPure(args); // (one reading of sort's options, --out= included)
  if (name === 'tree') return !args.some((a) => /^-[A-Za-z]*o/.test(a) || a.startsWith('--output'));
  if (name === 'xxd') { const ops = xxdOperands(args); return !args.includes('-r') && args.every(plainWord) && (ops.length <= 1 || ops[1] === '-'); }
  if (name === 'openssl') return args[0] === 'dgst' && !args.some((a) => a === '-out' || a === '-sign' || a === '-prverify');
  if ((name === 'python' || name === 'python3') && args[0] === '-m' && args[1] === 'json.tool') { const words = args.slice(2); return words.every(plainWord) && jsonToolOperands(words).length <= 1; }
  // (T1.7 f: the trusted CLI runs foreign code when NODE_OPTIONS / NODE_PATH make node load it)
  if (isPipelineTool(argv[0], ctx)) return !toolEnvTouched(cmd, ctx, NODE_TOOL_ENV);
  if (name === 'node') {
    // Under the PowerShell tool a backslash is a path separator, but the Bash parser dropped it from argv[1] (`hooks/x\..\..\repo\evil.mjs` arrives as one plain name inside hooks): when the text holds a
    // backslash the argv word is NEVER the operand, only the raw text decides (R9-F1; pipelineToolInRaw refuses `..`). Without one, argv[1] is the word PowerShell reads too; a tilde form is NOT trusted there (R13-F3, isPipelineTool: a native command gets `~` literally).
    if (ctx.shell === 'powershell' && cmd.raw.includes('\\')) return pipelineToolInRaw(cmd.raw, ctx) && !toolEnvTouched(cmd, ctx, NODE_TOOL_ENV);
    return (isPipelineTool(argv[1], ctx) || (cmd.raw.includes('\\') && pipelineToolInRaw(cmd.raw, ctx))) && !toolEnvTouched(cmd, ctx, NODE_TOOL_ENV);
  }
  if (name === 'pwsh' || name === 'powershell') return pwshReadOnly(argv);
  return PS_READ_ONLY.has(name);
}

// The words of cp / rsync / install that name what is written: -t DIR, else the last word (`install -d`: all of them).
// `sources` are the other words; copying SRC into a directory writes DIR/basename(SRC), which matters when that
// lands on a protected path (cp -a /tmp/backup/.claude ~/).
// `envSuffix`: SIMPLE_BACKUP_SUFFIX as the command gets it (undefined: not set, null: set, value not known)
function destsOf(argv, name, envSuffix, expand, keepsNames) {
  return operandReadings(argv, name, envSuffix, expand, keepsNames).flatMap((r) => r.written);
}
// R2-B1 (#1726): GNU cp / mv / install / ln read a `t` inside a cluster (`cp -rt DIR`, `-rtDIR`) as the target directory; BSD / macOS has no -t. Where the two differ, BOTH readings are judged. (To rsync, -t is --times.)
const CLUSTER_TARGET = new Set(['cp', 'mv', 'install', 'ln']);
// the word a mover only receives into, which no check of what it moves reads: none when the two readings differ
const onlyDest = (argv, name) => { const [r, other] = operandReadings(argv, name); return other ? undefined : r.written[0]; };
function operandReadings(argv, name, envSuffix, expand, keepsNames) { // (envSuffix only changes `written`)
  // (#1838: splitOperands reads the words as each of targetReadings gives them)
  const readings = (given) => targetReadings(given, name).flatMap((words) => { const r = splitOperands(words, name, CLUSTER_TARGET.has(name), expand, keepsNames); return r.clustered ? [r, splitOperands(words, name, false, expand, keepsNames)] : [r]; });
  const moved = withoutLateValues(argv, name);
  const out = moved ? [...readings(argv), ...readings(moved)] : readings(argv);
  // #1772 / #1816: before the first operand GNU's backup suffix is no source or option either (BSD's -S is a flag, so the readings above stay); a reading another one covers is dropped, so onlyDest keeps its answer
  const bare = withoutLateValues(argv, name, true);
  if (bare) {
    const covers = out.map((o) => [o, new Set(o.sources)]);
    out.push(...readings(bare).filter((r) => !covers.some(([o, has]) => o.noTarget === r.noTarget && o.dests.length === r.dests.length && o.dests.every((d, i) => d === r.dests[i]) && r.sources.every((s) => has.has(s)))));
  }
  // R1-B1 (#1854): with a backup suffix the file replaced is first renamed to its own name + suffix, so that path is written too (a suffix only known at run time may be any: `*`, as landsOnTarget reads such a name; GNU ignores one with a `/`)
  const given = LATE_VALUES[name] ? (name === 'install' ? ['S', 'B'] : ['S']).map((letter) => backupSuffix(argv, name, letter)).filter(Boolean) : [];
  // #1869: a backup asked for with no ending in the words takes the environment's; and a word that may be an option at run time (`$O .sh`) may bring any
  if (LATE_VALUES[name] && asksBackup(argv, name)) {
    const end = argv.indexOf('--');
    const worded = given.length;
    if (argv.slice(1, end < 0 ? argv.length : end).some((a) => /^[-$`]/.test(a) && RUN_TIME.test(a))) given.push('*');
    if (!worded && envSuffix !== undefined) given.push(envSuffix ?? '*'); // (R2-B1 of #1890: beside `*`, which alone names no one file: a bare `$DEST` is such a word too)
  }
  const sufs = given.map((s) => (RUN_TIME.test(s) ? '*' : s)).filter((s) => s && !s.includes('/'));
  if (!sufs.length) return out;
  return out.map((r) => {
    const names = r.sources.map((s) => posix.basename(trimSlashes(toPosix(s)))).filter((b) => b && b !== '.' && b !== '..'); // (a wildcard stays: the backup name is then a pattern)
    const olds = r.dests.flatMap((d) => [trimSlashes(d), ...names.map((b) => `${trimSlashes(d)}/${b}`)]).filter((old) => !['.', '..'].includes(posix.basename(old))); // (GNU never renames `.` or `..`: `.` + `*` would read as every dot name)
    const closed = olds.map((old) => old.replace(/\$([A-Za-z_]\w*)$/, '$${$1}')); // (#1869: `$D` + `sh` must not read as `$Dsh`)
    return { ...r, written: [...r.written, ...sufs.flatMap((suf) => closed.map((old) => `${old}${suf}`))] };
  });
}
// does a cp / mv / ln / install call ask for a backup: `-b`, alone or in a cluster, or `--backup[=CONTROL]` (or an abbreviation)
function asksBackup(argv, name) {
  const valued = `t${name === 'install' ? 'mogB' : ''}S`;
  for (let i = 1; i < argv.length && argv[i] !== '--'; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.split('=', 1)[0];
      if (key.length >= 3 && '--backup'.startsWith(key)) return true;
    } else if (a[0] === '-') {
      for (let j = 1; j < a.length; j++) {
        if (a[j] === 'b') return true;
        if (valued.includes(a[j])) break;
      }
    }
  }
  return false;
}
// the backup suffix a cp / mv / ln / install call gives: GNU's `-S X` / `-SX` / `-bSX` / `--suffix[=]X`, or BSD install's `-B X`; the last one wins
function backupSuffix(argv, name, letter) {
  const valued = `t${name === 'install' ? 'mog' : ''}${letter}`;
  let suffix = '';
  for (let i = 1; i < argv.length && argv[i] !== '--'; i++) {
    const a = argv[i];
    if (a.length < 2 || a[0] !== '-') continue;
    if (a[1] === '-') {
      const eq = a.indexOf('=');
      const key = eq < 0 ? a : a.slice(0, eq);
      if (letter === 'S' && key.length >= 4 && '--suffix'.startsWith(key)) suffix = eq < 0 ? argv[++i] ?? '' : a.slice(eq + 1);
      continue;
    }
    let j = 1;
    while (j < a.length && !valued.includes(a[j])) j++;
    if (a[j] === letter) suffix = a.slice(j + 1) || (argv[++i] ?? '');
  }
  return suffix;
}
// #1771: GNU cp / mv / ln / install permute their options, so the value of one that stands after an operand (`install SRC DIR -m 755`) is no destination, though splitOperands takes it for one. The options that
// take the next word as their value: short letters (alone or ending a cluster) and long names (or an abbreviation of at least 3 letters). -t / --target-directory is splitOperands's own.
const LATE_VALUES = { cp: ['S', ['suffix', 'sparse', 'no-preserve']], mv: ['S', ['suffix']], ln: ['S', ['suffix']], install: ['mogS', ['mode', 'owner', 'group', 'suffix', 'strip-program']] };
// the words without every such option and value after the first operand (`anySuffix`: the backup suffix and its value wherever they stand, the cluster's other flags kept); null when there is none
function withoutLateValues(argv, name, anySuffix = false) {
  if (!LATE_VALUES[name]) return null;
  const [letters, longs] = LATE_VALUES[name];
  const takesNext = (a) => {
    if (a.startsWith('--')) return !a.includes('=') && a.length >= 5 && a !== '--strip' && longs.some((l) => l.startsWith(a.slice(2)));
    const at = [...a].findIndex((ch, k) => k > 0 && (ch === 't' || letters.includes(ch)));
    return at === a.length - 1 && a[at] !== 't';
  };
  const isSuffix = (a) => (a.startsWith('--') ? a.length >= 4 && '--suffix'.startsWith(a) : a.endsWith('S') && takesNext(a));
  const out = argv.slice(0, 1);
  let operand = false;
  let dropped = false;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { out.push(...argv.slice(i)); break; }
    if (a.length < 2 || a[0] !== '-') { operand = true; out.push(a); } else if (anySuffix && isSuffix(a)) { if (a[1] !== '-' && a.length > 2) out.push(a.slice(0, -1)); i++; dropped = true; } else if (!takesNext(a)) out.push(a); else if (operand) { i++; dropped = true; } else out.push(...argv.slice(i, ++i + 1));
  }
  return dropped ? out : null;
}
// R1-B2 (#1726): the path an rsync source on another machine names: `host:path`, `user@host:path`, `host::module/path` (a colon before the first slash, an `[IPv6]` host included) and `rsync://host/path` write the path's
// name, never the host's; nothing after the host is that folder's contents, and a module named bare (`host::module`) is a folder too: read with a trailing slash, its name still judged. (To cp / mv / install `a:b` is a
// file name.) Readers judge it BESIDE the word as written, so it only ever adds a refusal (`$HOST:x`).
const RSYNC_REMOTE = /^(?:rsync:\/\/[^/]*\/?|(?:[^/:[]*\[[^\]/]*\]|[^/:]*):(?::(?:[^/]*\/)?)?)/; // (an empty host: rsync lets a later source leave it out, `h:a :b`)
const RSYNC_BARE_MODULE = /^(?:rsync:\/\/[^/]*\/|(?:[^/:[]*\[[^\]/]*\]|[^/:[]*)::)[^/]+$/i;
const remoteSource = (s) => (RSYNC_REMOTE.test(s) ? `${s.replace(RSYNC_REMOTE, '') || './'}${RSYNC_BARE_MODULE.test(s) ? '/' : ''}` : s);
// #1749: the other side may split a remote path on blanks (not an escaped one) and expand its braces: each name that gives is a source too (written out, so `h:{notes,x}` into home still names x). It may also
// expand variables and quotes: such a path, or one with braces (remoteRunTime), can name what only run time tells.
const bracePieces = (x) => { const b = braceExpand(x, {}); return b === x ? [x] : b.split(' '); }; // (unexpanded stays whole: an escaped blank is in it)
// #1813: the far side's shell also reads the path as any shell reads words: quotes and escapes dropped, split on unquoted blanks, unquoted braces (nested too) expanded. One pass; a quoted or escaped brace or comma
// is hidden (BRACE_HIDE) so that it expands nothing. unread: what cannot be read (an open quote, `$'…'`, more text or brace words than are read). A `$` or backtick stays in its word, judged as any run-time name is.
const remoteWords = (p) => {
  if (p.length > 5000) return { words: [], unread: true }; // (braceExpand's own limit)
  const raw = [];
  let cur = null; // (null between words: `''` is a word, an empty one)
  let q = '';
  let unread = false;
  for (let i = 0; i < p.length; i++) {
    let ch = p[i];
    if (!q && /[ \t\n]/.test(ch)) { if (cur !== null) raw.push(cur); cur = null; continue; }
    cur ??= '';
    if (ch === q) { q = ''; continue; }
    if (!q && (ch === "'" || ch === '"')) { q = ch; continue; }
    if (!q && ch === '$' && /['"]/.test(p[i + 1] ?? '')) unread = true;
    // (inside double quotes a backslash escapes only these; inside single quotes it escapes nothing)
    const escaped = ch === '\\' && i + 1 < p.length && (!q || (q === '"' && '$`"\\\n'.includes(p[i + 1])));
    if (escaped) ch = p[++i];
    if (!(escaped && ch === '\n')) cur += escaped || q ? BRACE_HIDE[ch] ?? ch : ch;
  }
  if (cur !== null) raw.push(cur);
  const words = raw.flatMap((w) => {
    if (w === '') return ['./']; // (rsync reads an empty word as the current folder)
    const r = expandBraceWord(w);
    let { list } = r;
    // (a long number range alone only numbers a name, `img{1..100}.jpg`: the word is read again with each such range cut to its first number, which also gives the names the cap left out)
    if (r.over) {
      const cut = expandBraceWord(w.replace(/\{(-?\d+)\.\.-?\d+(?:\.\.-?\d+)?\}/g, '$1'));
      list = [...list, ...cut.list];
      unread ||= cut.over;
    }
    return list.filter(Boolean).map((x) => x.replace(//g, '{').replace(//g, '}').replace(//g, ','));
  });
  return { words, unread: unread || q !== '' };
};
// (every reading stands beside the path as written, which a newer rsync sends literally; `$(remote)` stands for what cannot be read, so it is refused where a run-time name is)
const remoteReadings = (s) => {
  const p = remoteSource(s);
  if (p === s) return [s];
  const { words, unread } = remoteWords(p);
  return unique([p, ...p.split(/(?<!\\)[ \t\n]+/).flatMap(bracePieces).filter(Boolean), ...words, ...(unread ? ['$(remote)'] : [])]);
};
// #1808: a path written out in plain characters is ONE name, its blanks included, where rsync keeps them: with `-s` surely in force (rsyncKeepsNames), or a daemon module's (`h::mod/a b`, `rsync://h/mod/a b`),
// which a daemon splits only before ` mod/` (rsync's own glob_expand_module). Asked of a word as written only: the shell may have split what a variable holds.
const RSYNC_KEPT_NAME = /^[\w .,+=@%/-]+$/;
const RSYNC_PLAIN_MODULE = /^(?:rsync:\/\/[\w.@:-]*\/|[\w.@-]*::)([\w.-]+)\//i;
const writtenReadings = (s, keepsNames) => {
  const p = remoteSource(s);
  if (p === s || !RSYNC_KEPT_NAME.test(p)) return remoteReadings(s);
  const mod = RSYNC_PLAIN_MODULE.exec(s)?.[1];
  return keepsNames || (mod && !p.includes(` ${mod}/`)) ? [p] : remoteReadings(s);
};
// (an allow-list: every word is a plain operand or an option that surely takes no value and leaves `-s` alone, one of them `-s` itself; an explicit `-s` wins over RSYNC_OLD_ARGS / RSYNC_PROTECT_ARGS)
const RSYNC_KEEPS_FLAG = /^(?:-[aAcDgHilopPqrsStuvxXz]+|--(?:protect-args|secluded-args|archive|recursive|verbose|quiet|progress|stats|compress|checksum|update|times|perms|links|partial|human-readable|itemize-changes))$/;
const RSYNC_KEEPS_OPERAND = /^[\w./~:@][\w .,:+=@%/~-]*$/;
const rsyncKeepsNames = (c) => !c.fanWords && c.argv.slice(1).every((w) => RSYNC_KEEPS_FLAG.test(w) || RSYNC_KEEPS_OPERAND.test(w))
  && c.argv.slice(1).some((w) => /^(?:-\w*s\w*|--(?:protect|secluded)-args)$/.test(w));
const remoteRunTime = (s) => { const p = remoteSource(s); return p !== s && /[{}$`\\'"]/.test(p); };
// #1702: the value of install's -g / -o / -m (--group / --owner / --mode) is no source. It is dropped only while every word before it surely is an install option (BSD stops at the first operand, so after one `-g` is a
// source; an option not listed may take the next `-g` as its own value), and only as a plain literal (an unquoted `$G` may be several words). BSD install's -D and -T take a value, so they are listed for GNU alone.
const INSTALL_LITERAL = /^(?!-)[A-Za-z0-9_.,:+=-]+$/;
const INSTALL_DIR = /^(?!-)[A-Za-z0-9_.,:+=\/-]+$/;
const INSTALL_LONG = /^--(?:directory|compare|preserve-timestamps|verbose|no-target-directory|backup(?:=[A-Za-z0-9_.,:+=-]+)?|(?:mode|owner|group)=[A-Za-z0-9_.,:+=-]+|target-directory=(?!-)[A-Za-z0-9_.,:+=\/-]+)$/;
function installOption(a, next = '') {
  const flags = gnuInstall ? 'bcCdDpsTv' : 'bcCdpsv';
  if (a === '-t' || a === '--target-directory') return INSTALL_DIR.test(next) ? 'flag' : null;
  if (a === '--group' || a === '--owner' || a === '--mode' || new RegExp(`^-[${flags}]*[gom]$`).test(a)) return INSTALL_LITERAL.test(next) ? 'value' : null;
  return INSTALL_LONG.test(a) || new RegExp(`^-(?:[${flags}]+|[${flags}]*[gom][A-Za-z0-9_.,:+=-]+|t(?!-)[A-Za-z0-9_.,:+=\\/-]+)$`).test(a) ? 'flag' : null;
}
// (R4 #288: the same split, with the sources too: rsync --remove-source-files deletes them)
function splitOperands(argv, name, clusterTarget = false, expand = null, keepsNames = false) { // (keepsNames: rsync with `-s` surely in force, #1808)
  const args = argv.slice(1);
  const pos = [];
  let target = null;
  let clustered = false; // (a target was read from inside a cluster)
  let noTarget = false; // (#457: -T / --no-target-directory, GNU cp and install: the destination IS the copy, a folder source lands as its contents)
  const dirMode = name === 'install' && args.some((a) => a === '-d' || a === '--directory');
  let sure = name === 'install'; // (#1702: every word so far is surely one of install's options)
  const values = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { pos.push(...args.slice(i + 1)); break; }
    if (sure) {
      const kind = installOption(a, args[i + 1]);
      if (kind === 'value') { if (!a.startsWith('--') && a.includes('T')) noTarget = true; values.push(args[++i]); continue; } // (`-Tm 644` holds -T too)
      sure = kind === 'flag';
    }
    if (a === '-t' || a === '--target-directory') { target = args[++i]; continue; }
    if (a.startsWith('--target-directory=')) { target = a.slice('--target-directory='.length); continue; }
    if (/^-t.+/.test(a) && !a.startsWith('--')) { target = a.slice(2); continue; }
    if (a === '--no-target-directory') noTarget = true;
    else if (a.length > 1 && a[0] === '-' && a[1] !== '-') { // (a short cluster, read up to its first letter that takes a value: -t DIR, -S SUFFIX, install's -m MODE / -o OWNER / -g GROUP)
      let j = 1;
      for (; j < a.length && !'tSmog'.includes(a[j]); j++) if (a[j] === 'T') noTarget = true;
      if (clusterTarget && a[j] === 't') { target = a.slice(j + 1) || args[++i]; clustered = true; continue; }
    }
    if (a.length > 1 && a.startsWith('-')) continue;
    if (a === '' && name === 'rsync') continue; // (#1744: wordsOf leaves an rsync word empty only when it is surely an option's value, never the destination)
    pos.push(a);
  }
  if (!target && !dirMode && pos.length === 1) pos.unshift(...values); // (#1702: a lone operand may expand to several words, the last one the destination: read with the values, as before)
  let dests;
  let sources;
  // (R1-B2 of #1764: `ln SRC`, one operand, links it in the command's own directory, as ./basename(SRC))
  if (target) { dests = [target]; sources = pos; } else if (dirMode) { dests = pos; sources = []; } else if (name === 'ln' && pos.length === 1) { dests = ['.']; sources = pos; } else if (pos.length >= 2) { dests = [pos[pos.length - 1]]; sources = pos.slice(0, -1); } else { dests = []; sources = []; }
  const written = [...dests];
  // (#1813: the other side gets the word with the line's variables filled in, so a remote source is read that way too)
  const filled = (src) => { const x = expand && RUNTIME_PART.test(src) ? expand(src) : src; return x !== src && remoteSource(x) !== x ? remoteReadings(x) : []; };
  for (const d of dests) for (const src of sources) for (const s of new Set([toPosix(src), ...(name === 'rsync' ? [remoteSource(toPosix(src)), ...[...writtenReadings(src, keepsNames), ...filled(src)].map(toPosix)] : [])])) {
    const b = posix.basename(trimSlashes(s));
    if (b && b !== '.' && b !== '..' && !/[*?[]/.test(b)) written.push(`${trimSlashes(d)}/${b}`);
  }
  return { written, dests, sources, noTarget, clustered };
}

// R1-B3 / R1-B2 (#300): rsync's own reading of its words (splitOperands is cp's: it takes `--exclude VALUE` / `--timeout 30` for operands and `-t` for a target directory). The options that take a
// value, as `--opt=v`, as `--opt v`, and as a short letter (`-e ssh`, `-esh`, `-ae ssh`: the rest of a cluster after the letter is its value, a letter that ends it takes the next word); options may stand
// among the operands or after them (rsync permutes), and `--` ends them. Same-line names are replaced by their value first. { pos: the operands as written, expanded: the same, as expanded, dry: a real
// -n / --dry-run option word (a value is no option: `--exclude -n`, `-en`; nor is the word after an unknown or ambiguous long option, #465), maybe: the indexes of the operands that may be such a value, filesFrom: a --files-from option (R6-B1), relative: -R / --relative in force at the end (#464) }
const RSYNC_VALUE_LONG = new Set(['rsh', 'rsync-path', 'max-delete', 'max-size', 'min-size', 'partial-dir', 'block-size', 'compare-dest', 'copy-dest', 'link-dest', 'exclude', 'exclude-from', 'include', 'include-from',
  'filter', 'files-from', 'out-format', 'log-format', 'log-file', 'log-file-format', 'bwlimit', 'timeout', 'contimeout', 'port', 'address', 'sockopts', 'password-file', 'temp-dir', 'backup-dir', 'suffix', 'chmod', 'chown',
  'usermap', 'groupmap', 'iconv', 'skip-compress', 'compress-level', 'compress-choice', 'zc', 'zl', 'checksum-choice', 'cc', 'checksum-seed', 'modify-window', 'write-batch', 'only-write-batch', 'read-batch',
  'protocol', 'info', 'debug', 'outbuf', 'stop-after', 'time-limit', 'stop-at', 'remote-option', 'copy-as', 'early-input', 'max-alloc', 'stderr', 'dparam']);
// #465: the long options that take no value; with RSYNC_VALUE_LONG they let rsyncLongKind read an abbreviation (rsync takes any unambiguous prefix). A `--no-…` option is always a flag.
const RSYNC_FLAG_LONG = ['verbose', 'quiet', 'stats', 'human-readable', 'progress', 'itemize-changes', 'archive', 'recursive', 'relative', 'backup', 'update', 'inplace', 'append', 'append-verify', 'dirs', 'old-dirs', 'mkpath',
  'links', 'copy-links', 'copy-unsafe-links', 'safe-links', 'munge-links', 'copy-dirlinks', 'keep-dirlinks', 'hard-links', 'perms', 'executability', 'acls', 'xattrs', 'owner', 'group', 'devices', 'specials', 'times', 'atimes',
  'open-noatime', 'crtimes', 'omit-dir-times', 'omit-link-times', 'super', 'fake-super', 'sparse', 'preallocate', 'dry-run', 'whole-file', 'checksum', 'one-file-system', 'existing', 'ignore-existing', 'remove-source-files',
  'delete', 'delete-before', 'delete-during', 'delete-delay', 'delete-after', 'delete-excluded', 'delete-missing-args', 'ignore-missing-args', 'ignore-errors', 'force', 'prune-empty-dirs', 'numeric-ids', 'partial',
  'delay-updates', 'compress', 'cvs-exclude', 'from0', 'protect-args', 'secluded-args', 'trust-sender', 'ipv4', 'ipv6', 'list-only', 'size-only', 'ignore-times', 'msgs2stderr', 'fsync', 'copy-devices', 'write-devices',
  'daemon', 'detach', 'help', 'version', 'fuzzy', 'blocking-io', '8-bit-output', 'no-motd', 'append-verify', 'ignore-non-existing'];
// 'value': a long option (or the abbreviation of only value options) that takes a value; 'flag': takes none; null: unknown or ambiguous between the two (the caller reads the next word as a possible value AND a possible operand)
const rsyncLongKind = (o) => {
  if (o.startsWith('no-') || RSYNC_FLAG_LONG.includes(o)) return 'flag';
  if (RSYNC_VALUE_LONG.has(o)) return 'value';
  const value = [...RSYNC_VALUE_LONG].filter((x) => x.startsWith(o)).length;
  const flag = RSYNC_FLAG_LONG.filter((x) => x.startsWith(o)).length;
  if (o === 'no') return 'flag';
  return value > 0 && flag === 0 ? 'value' : flag > 0 && value === 0 ? 'flag' : null;
};
// #1871: the long options whose value is a file rsync writes (a batch writes FILE.sh too). The reading of rsyncLongKind: an exact name wins (`--log-file-format` names no file), else an abbreviation of one name only.
const RSYNC_FILE_LONG = ['log-file', 'write-batch', 'only-write-batch'];
const rsyncLongName = (o) => {
  const known = [...RSYNC_VALUE_LONG, ...RSYNC_FLAG_LONG];
  const names = known.includes(o) ? [o] : known.filter((x) => x.startsWith(o));
  return names.length === 1 ? names[0] : null;
};
// (#1871) every file the options of this rsync command write, as either shell reads its words. A preview (-n, --list-only) writes its log all the same.
const rsyncWritten = (words, ctx, c) => unique([true, false].flatMap((split) => rsyncOperands(words, ctx, c, split).written));
// (#1887) every name a backup of this rsync command writes, as either shell reads its words
const rsyncBackups = (words, ctx, c) => unique([true, false].flatMap((split) => rsyncOperands(words, ctx, c, split).backups.names));
// (#1887) with -b / --backup / --backup-dir rsync renames a file it replaces to DEST + suffix (DEST/basename(SRC) when DEST is a folder), or moves it below DIR under its relative path; a relative DIR is below the
// destination folder, which is DEST or the folder a file DEST is in. The suffix defaults to `~`, to none with a DIR; rsync refuses one with a `/` and reads no SIMPLE_BACKUP_SUFFIX. `dirs`: the DIR readings.
// (#1946) with -R surely in force the relative path is the source's own (after a `/./`), never its basename: that reading is dropped only for a RSYNC_PLAIN_PATH source (literal, local, no `..`) with no contents source beside it (but see rsyncNested); in doubt both stand
const RSYNC_FOLDER = /(?:^|\/)\.{1,2}\/*$|\/$|^~$/; // (a word that can only be a folder, or a source copied as its contents)
const RSYNC_PLAIN_PATH = /^(?![~=])(?!.*(?:^|\/)\.\.(?:\/|$))[\w./=@,+%-]*$/;
// (#1969: the -R path of a source, after a `/./`: the leading folders are built from it, so they are counted on it too)
const rsyncRelPath = (src) => src.slice(src.indexOf('/./') < 0 ? 0 : src.indexOf('/./') + 3).replace(/^(?:\.?\/)+/, '');
// (#1965) with -R a nested `a/` or `a/.` puts its contents below its own path in DIR, not at the top, so beside only such contents sources another source's basename is dropped too (the folder's own stays). The cautious
// shape only: DIR absolute and literal, with no `..` and in no `.claude` folder, no suffix, every source a RSYNC_PLAIN_PATH (a glob may expand to `.`), and every contents source one that ends in `/` or `/.` behind a
// non-empty -R path, with no dot part (so no `/./`) and no part named like a pipeline folder. No redirect on the command: beside one the words listed may not be the shell's (`--exclude {v}>f -R` takes the -R).
const RSYNC_PLAIN_DIR = /^(?!.*\/(?:\.\.|\.claude)(?:\/|$))\/[\w./=@,+%-]*$/i;
const rsyncNested = (src) => {
  const head = /^(.*)\/\.?$/.exec(src)?.[1];
  return head !== undefined && rsyncRelPath(head) !== '' && !head.split('/').some((part) => /^(?:\.|(?:agents|commands|skills|plugins|hooks)$)/i.test(part));
};
function rsyncBackupNames({ pos, expanded, maybe, relative, relativeSurely, bare }, { dir, suffix = dir === undefined ? '~' : '', anySuffix }) {
  const sufs = unique([suffix, ...(anySuffix ? ['*'] : [])].map((s) => (RUN_TIME.test(s) ? '*' : s))).filter((s) => !s.includes('/') && (s !== '' || dir !== undefined));
  const names = [];
  const dirs = [];
  if (relative) { // (#1946: counted over every source before any leading folder is built; a path past PATH_MAX is not split at all)
    const folders = expanded.slice(0, -1).reduce((n, s) => n + (s.length > MAX_DIR_WORD ? Infinity : rsyncRelPath(remoteSource(toPosix(s))).split('/').length - 1), 0);
    if (folders > MAX_RSYNC_FOLDERS) throw new GuardLimit(`an rsync -R backup has too many leading folders to check (more than ${MAX_RSYNC_FOLDERS} in all, or a source path over ${MAX_DIR_WORD} characters), so it cannot be verified. Run it in smaller pieces, with shorter paths.`);
  }
  for (let at = pos.length - 1; at >= 1; at--) {
    const d = trimSlashes(pos[at]);
    const sources = expanded.slice(0, at).map((s) => remoteSource(toPosix(s)));
    const contents = sources.some((src) => RSYNC_FOLDER.test(src));
    const folder = RSYNC_FOLDER.test(pos[at]) || contents; // (not by the number of sources: a run-time word among them may be no operand at all)
    const apart = !contents || (bare && suffix === '' && !anySuffix && dir !== undefined && RSYNC_PLAIN_DIR.test(dir) && sources.every((src, k) => RSYNC_PLAIN_PATH.test(expanded[k]) && (!RSYNC_FOLDER.test(src) || rsyncNested(src))));
    const below = sources.flatMap((s, k) => {
      const names = relativeSurely && apart && !RSYNC_FOLDER.test(s) && RSYNC_PLAIN_PATH.test(expanded[k]) ? [] : [posix.basename(trimSlashes(s))]; // (any other contents source puts its own names at the top of DIR: every basename stands)
      if (!relative) return names;
      const rel = rsyncRelPath(s);
      // (rsync also backs up a file it replaces with an implied folder, under that folder's path: every leading folder of the -R path)
      return [...names, rel, ...[...rel.matchAll(/\//g)].map((m) => rel.slice(0, m.index)).filter((p) => !/(?:^|\/)\.{0,2}$/.test(p))];
    }).filter((b) => b && b !== '.' && b !== '..');
    let olds;
    if (dir === undefined) olds = [...(folder ? [] : [d]), ...below.map((b) => `${d}/${b}`)];
    else {
      const fixed = /^(?:[/~]|[A-Za-z]:)/.test(dir);
      // (a `$` or backtick start may hold an absolute folder or a relative one: both readings)
      const bases = [...(fixed || /^[$`]/.test(dir) ? [dir] : []), ...(fixed ? [] : unique([d, ...(folder ? [] : [posix.dirname(d)])]).map((b) => `${b}/${dir}`))];
      dirs.push(...bases);
      olds = bases.flatMap((base) => [...(folder ? [] : [posix.basename(d)]), ...below].map((n) => `${trimSlashes(base)}/${n}`));
    }
    const closed = olds.map((old) => old.replace(/\$([A-Za-z_]\w*)$/, '$${$1}')); // (#1869: `$D` + `sh` must not read as `$Dsh`)
    names.push(...sufs.flatMap((suf) => closed.map((old) => `${old}${suf}`)));
    if (!maybe.has(at)) break;
  }
  return { names, dirs };
}
const RSYNC_VALUE_SHORT = new Set(['e', 'f', 'B', 'T', 'M', '@']);
const SUBST_TEXT = /[`]|\$\(/;
// #1755: a list expansion makes several words even inside quotes: `"$@"`, `"${A[@]}"`, `"${@:2}"`, `"${!P@}"`, zsh `"${(f)X}"`, `"$=X"`, `"$^X"` (`"$*"` and `"$P"` stay one word)
const RSYNC_LIST_WORD = /\$(?:[@=^]|\{[!(=^@])|\[@\]/;
// #1754: `$` before `/` starts no expansion (`/Volumes/backup$/`); every other `$` form may (`$$/`, `$[`, `$=X`, `${X}`)
const holdsRuntime = (w) => RUNTIME_PART.test(w.replaceAll('$/', ''));
// #1744: a word made only of characters no shell expands or splits (and a leading `~/`, which is always one word)
const RSYNC_PLAIN_WORD = /^(?:~(?=\/|$))?[\w./:=@,+%-]*$/;
// #1744: a brace list or sequence in the command's text: the words below are already expanded (a list) or not expanded at all (`{e..e}`), so neither can be told apart from a plain word (one pass; no text to read counts as one)
const mayHoldBraces = (raw) => {
  if (typeof raw !== 'string') return true;
  const text = raw.replaceAll('\\\n', '');
  const at = text.indexOf('{');
  return at >= 0 && /,|\.\./.test(text.slice(at));
};
// #1800: every expansion of a word that starts with a plain character stays no option (`/tmp/*/`, `/tmp/{a..c}/`, `~/x/*`), and one that starts with `--name=` takes no next word; nor does a glob of plain characters with a literal `.` (`*.txt`: a match that starts
// with a dash holds the `.`, so it is an attached value or a usage error and takes no next word) or `/` (#1822: `*/`, a match keeps the slash; not with `**`, which can match no folder: `**/-e` may become `-e`). A word with a `(` is never one of these: a zsh qualifier
// adds words (`(^P:-e:)`) or drops the folder part (`(:t)`)
const SURE_START = /^(?!.*\()(?:~\/|--[\w-]+=|[\w./](?!#))/s;
const DOTTED_GLOB = /^(?!-)(?:(?=[^.]*\.)|(?!.*\*\*)(?=[^/]*\/))[\w./*?-]+$/;
const harmlessGlob = (t) => SURE_START.test(t) || DOTTED_GLOB.test(t);
// #1799: a brace sequence or one-item brace (`{e..e}`; zsh's BRACE_CCL `{e}`). A comma list is already expanded by the parser, a bare `{}` is a placeholder, `${NAME}` is no brace.
const BRACE_GROUP = /\{[^,{}]+\}/;
const dropNames = (t) => t.replace(/\$\{\w+\}/g, '');
// R2-B1 / #459: bash splits an UNQUOTED word that a same-line name changed on blanks (an empty value is no word), and each piece is an argument of its own: `FLAGS='-a --include n'; rsync $FLAGS SRC/ ~/`
// is not a cluster with an n in it, `A='-a /tmp/x/'` holds an operand, `X=; … $X` leaves no last word. A quoted word (cmd.quotedWords) stays one.
// #1720: ... unless an expansion in it is also written unquoted (ctx.partQuoted: `""$X`, `"a"$X`), which bash splits; an empty value next to quoting is still one empty word.
// R3-F1: zsh (the shell of the Bash tool here) does not split an unquoted name, so the caller reads the words BOTH ways (split = true / false) and calls the line a dry run only when both readings agree. The text of a
// backtick or $( ) substitution is never cut up (what it prints is only known at run time: no dry run). R3-B1: the shell splits on space, tab and newline only (no \s: U+00A0 is no blank to it).
function rsyncOperands(words, ctx, c, split = true, spare = true) {
  const { quotedWords: quoted, quotedPatternWords: patterns, litWords: literal } = c;
  const items = []; // [as written (or the piece), as expanded, the index of its word]
  const oneWord = (w) => quoted?.has(w) && !ctx.partQuoted?.has(w) && !RSYNC_LIST_WORD.test(w);
  let loose = Infinity; // (#1720 R1-B1: the index of the first word bash may split into words nobody can tell (`a$X`, `"a"$X`, X from outside the line) or a glob may rename: it can be an option that takes a later `-n` as its value)
  for (const [n, w] of words.slice(1).entries()) {
    if (ctx.budget) checkDeadline(ctx.budget);
    if (!RUNTIME_PART.test(w)) { items.push([w, w, n]); continue; }
    const e = expandRefs(w, ctx);
    if (loose === Infinity && !oneWord(w) && (holdsRuntime(e) || RSYNC_LIST_WORD.test(w))) loose = n;
    if (e === w || oneWord(w)) items.push([w, e, n]);
    else if (quoted?.has(w) && /^[ \t\n]*$/.test(e)) items.push([w, '', n]);
    else if (!split) { if (e !== '') items.push([w, e, n]); } // (zsh keeps the value whole, and drops an empty unquoted one)
    else if (SUBST_TEXT.test(e)) items.push([w, e, n]);
    else for (const piece of e.split(/[ \t\n]+/)) if (piece !== '') items.push([piece, piece, n]);
  }
  const pos = [];
  const expanded = [];
  let dry = false;
  let dryAt = Infinity; // (#1755: the index of the first word that is read as a dry-run flag)
  const optionValues = new Set(); // (#1755: the values of an option that is surely read as one)
  const written = []; // (#1871: the files that options write, see RSYNC_FILE_LONG)
  const backup = { asked: false, dir: undefined, suffix: undefined, anySuffix: false }; // (#1887)
  let listedAt = Infinity; // (#1887: a listing renames nothing either)
  let dryOff = false; // (#1887, #1926: `--no-n` / `--no-dry-run` switches the dry run off again, until a later -n)
  let shifted = false; // (an unknown or ambiguous long option may take a value, which shifts every later option and value: no later word is surely one)
  let filesFrom = false;
  let relative = false; // (#464: the last of -R / --relative and --no-relative / --no-R wins; one that holds a substitution is only known at run time, so it sets and never clears)
  const maybe = new Set(); // (#465: the operands that follow an unknown or ambiguous long option: its value, or an operand, as far as can be told)
  const values = new Set(); // (R1-B2 of #1693: the indexes of the words an option takes as its value)
  let after = false;
  let rest = false;
  // #1794: a glob that is surely an option's value (`--exclude *.tmp`) need not end the preview: the words are read with it and without it (nullglob). One such word a command, and only when every other word is plain.
  const spareable = spare && !c.fanWords && !words.some((w) => RUNTIME_PART.test(w) || BRACE_GROUP.test(w));
  let spared; // (its index)
  const globWord = (word) => (RUNTIME_PART.test(word) ? !oneWord(word) || patterns?.has(word) : patterns?.has(word) || (!quoted?.has(word) && !literal?.has(word)));
  let bare; // (the command's text without its quotes and `${NAME}`s, null when it cannot be read; read once)
  const bareText = () => (bare === undefined ? (bare = withoutQuotes(typeof c.raw === 'string' ? dropNames(c.raw) : null)) : bare);
  // (does the word hold an unquoted brace of this form? One with ANY quoting may still (`"-"{e..e}`): there the command's text tells)
  const unquotedBrace = (w, form) => form.test(dropNames(w)) && (!quoted?.has(w) || bareText() === null || form.test(bareText()));
  // #1800 #1799: before `--`, a word the shell can turn into an option that takes the next word (it starts with a glob, or a brace makes it: `[-]e`, `-{e..e}`): no later -n is sure
  const noteShift = ([w, e, n]) => {
    if ((!SURE_START.test(words[n + 1]) && unquotedBrace(words[n + 1], BRACE_GROUP)) || (e[0] !== '-' && globWord(w) && GLOB_IN_WORD.test(e) && !harmlessGlob(e))) loose = Math.min(loose, n);
  };
  const attached = (w) => rsyncLongKind(/^--([a-z0-9-]+)=/.exec(w)?.[1] ?? 'no') === 'value';
  for (let i = 0; i < items.length; i++) {
    const [w, e] = items[i];
    const unsure = after; // (this word follows an unknown or ambiguous long option: it is never read as a dry-run flag, and it may be an operand)
    // (R1-B1: an unquoted glob that matches no file is no word at all under nullglob, so where it is (or may be) an option's value, that option takes the next word instead: no later -n is sure)
    const noteGlobValue = (text = items[i][1]) => {
      const [word, , n] = items[i];
      if (globWord(word) && GLOB_IN_WORD.test(text)) loose = Math.min(loose, n);
    };
    const takeNext = () => {
      if (++i >= items.length) return;
      const [word, text, n] = items[i];
      values.add(n);
      if (!shifted) optionValues.add(n);
      if (spareable && spared === undefined && !shifted && globWord(word) && GLOB_IN_WORD.test(text) && harmlessGlob(text)) spared = n;
      else noteGlobValue();
      noteShift(items[i]);
    };
    if (unsure) noteGlobValue();
    const option = !rest && e.length > 1 && e[0] === '-';
    const mayBeOption = !rest && /^[-$`]/.test(e) && RUN_TIME.test(e);
    if (mayBeOption && !e.includes('/')) backup.anySuffix = true; // (#1887: it may be a --suffix, as cp's reading takes such a word; one with a `/` is none rsync accepts)
    // (it may be the -b too; a `/` inside a substitution makes it no path, and a quoted `--exclude="$P"` or `-e"$SSH"` is one value)
    if (mayBeOption && !e.replace(/\$\([^()]*\)|`[^`]*`/g, '').includes('/') && !(oneWord(w) && (attached(w) || /^-[^-$`efBTM@]*[efBTM@]/.test(w)))) {
      backup.mayAsk = true;
      if (!oneWord(w)) backup.both = backup.anySuffix = true; // (a word the shell may split can bring the suffix along with the -b: any ending)
    }
    // (an option whose NAME is an unquoted glob can become another one, which takes the next word: neither it nor a later word is surely the dry-run flag)
    if (option) noteGlobValue(e.split('=', 1)[0]);
    if (!rest) noteShift(items[i]);
    const preview = () => { dry = true; dryOff = false; dryAt = Math.min(dryAt, items[i][2]); };
    const sure = !unsure && items[i][2] < loose; // (only then can this word be the dry-run flag)
    after = false;
    if (!rest && e === '--') { rest = true; continue; }
    if (option) {
      const sub = SUBST_TEXT.test(e); // (an option word that holds a substitution is only known at run time: it is no dry run)
      if (e[1] === '-') {
        const eq = e.indexOf('=');
        const o = eq < 0 ? e.slice(2) : e.slice(2, eq);
        const name = rsyncLongName(o);
        const value = eq < 0 ? items[i + 1]?.[0] : w.includes('=') ? w.slice(w.indexOf('=') + 1) : e.slice(eq + 1); // (as written, so a run-time name is judged as any written word is)
        if (value && RSYNC_FILE_LONG.includes(name)) written.push(value, ...(name === 'log-file' ? [] : [`${value}.sh`]));
        if (name === 'backup') backup.asked = true;
        else if (name === 'backup-dir' && value) { backup.asked = true; backup.dir = value; } // (--backup-dir asks for the backup itself)
        else if (name === 'suffix') backup.suffix = value && ctx.sureSuffix(value, c);
        else if (name === 'list-only' && !sub && sure) listedAt = Math.min(listedAt, items[i][2]);
        if (o === 'no-n' || (o.length >= 4 && 'no-dry-run'.startsWith(o))) { dry = false; dryAt = Infinity; dryOff = true; }
        // R6-B1: rsync takes any unambiguous abbreviation of a long option (`--file` is only files-from; `--fil` is filter too); the same prefix reading as `--del` in rsyncFlags
        if (o.length >= 4 && 'files-from'.startsWith(o)) { filesFrom = true; if (eq < 0) takeNext(); } // (its value is the next word)
        else if (o === 'dry-run' && eq < 0 && !sub && sure) preview();
        else if (eq < 0 && o.length >= 3 && 'relative'.startsWith(o)) relative = true; // (#464: `--rel` is only relative)
        else if (eq < 0 && !sub && (o === 'no-R' || (o.length >= 6 && 'no-relative'.startsWith(o)))) relative = false;
        else if (eq < 0) { // (#465: rsync takes any unambiguous abbreviation, `--timeo 30`, `--exclud x`)
          const kind = rsyncLongKind(o);
          if (kind === 'value') takeNext(); // (the next word is its value, an option-looking one included)
          else if (kind === null) after = shifted = true; // (unknown or ambiguous: the next word may be its value AND an operand, never a dry-run flag)
        }
      } else {
        for (let j = 1; j < e.length; j++) { // (linear: a cluster is read once, up to its first value letter)
          const ch = e[j];
          if (RSYNC_VALUE_SHORT.has(ch)) { if (j === e.length - 1) takeNext(); break; }
          if (!/[A-Za-z0-9@ \t\n-]/.test(ch)) break; // (a word held whole by zsh may hold the shell's blanks, `-a -n`; any other character, a U+00A0 included, is no option letter: no dry run in it)
          if (ch === ' ' || ch === '\t' || ch === '\n') { if (!sub && sure) preview(); break; } // (#460: zsh passes `-a -n` as ONE word, and a cluster that reaches a blank before a value letter is a usage error: rsync writes nothing, as bash's real dry run does)
          if (ch === 'n' && !sub && sure) preview();
          else if (ch === 'R') relative = true;
          else if (ch === 'b') backup.asked = true;
        }
      }
      continue;
    }
    if (unsure) maybe.add(pos.length);
    pos.push(e === '' ? '.' : w); // (#1706: a quoted empty name is an empty word, which rsync reads as the current folder)
    expanded.push(e || '.');
  }
  // own: the words that may be an option of rsync: all but a quoted word that is an option's value, on its own (`--exclude "$P"`) or attached (`--exclude="$P"`): one argument whatever it holds
  // (#1757: a dropped word leaves a placeholder, so a `--` after it is not read as the value of the option before it)
  const own = words.slice(1).map((w, n) => (oneWord(w) && (values.has(n) || rsyncLongKind(/^--([a-z0-9-]+)=/.exec(w)?.[1] ?? 'no') === 'value') ? 'x' : w));
  // #1755: a preview is sure on its own when its flag is a literal word and every word before it is literal or a one-word quoted value of an option (else only rsyncDryRun can tell)
  const unread = words.slice(1).findIndex((w, n) => holdsRuntime(w) && !(oneWord(w) && (optionValues.has(n) || attached(w))));
  const readTo = unread < 0 ? Infinity : unread;
  const surely = dryAt < readTo;
  const preview = !dryOff && Math.min(dryAt, listedAt) < readTo;
  // (#1946) -R is surely in force: nothing on the command can add or take away an option (--files-from names its own paths below the source)
  const relativeSurely = relative && !shifted && !filesFrom && loose === Infinity && !c.fanWords && !mayHoldBraces(c.raw) && !words.some((w) => RUNTIME_PART.test(w)) && !ctx.shadowed?.has(c) && ctx.shell !== 'powershell';
  const backups = (backup.asked || backup.both || (backup.mayAsk && backup.suffix !== undefined)) && !preview ?rsyncBackupNames({ pos, expanded, maybe, relative, relativeSurely, bare: !c.redirects?.length }, backup) : { names: [], dirs: [] };
  // #1744: an empty word that is surely an option's value. An allow-list: every word before it is plain, or surely one literal or quoted word, so no shell can change which option takes it.
  // (#1799: an unquoted brace may still be expanded (`-{e}`), and xargs / parallel can fill a word with anything, `-e` included)
  const emptyValues = new Set();
  for (const [n, w] of c.fanWords || mayHoldBraces(c.raw) ? [] : words.slice(1).entries()) {
    if (w === '') { if (!optionValues.has(n)) break; emptyValues.add(n); continue; }
    if (RSYNC_PLAIN_WORD.test(w)) continue;
    const one = (literal?.has(w) || quoted?.has(w)) && !patterns?.has(w) && !ctx.partQuoted?.has(w) && !RSYNC_LIST_WORD.test(w);
    if (!one || unquotedBrace(w, /[{}]/) || (holdsRuntime(w) && !(oneWord(w) && (optionValues.has(n) || attached(w))))) break;
  }
  const read = { pos, expanded, dry, surely, emptyValues, filesFrom, relative, maybe, own, written, backups };
  if (spared === undefined) return read;
  // #1794: without the glob word the option takes the next one (a `-n` too): a preview is sure only when both readings say so. That reading spares no glob, so it goes no deeper.
  const without = rsyncOperands(words.filter((_, k) => k !== spared + 1), ctx, c, split, false);
  return { ...read, dry: dry && without.dry, surely: surely && without.surely, written: [...written, ...without.written], backups: { names: [...backups.names, ...without.backups.names], dirs: [...backups.dirs, ...without.backups.dirs] } };
}

// #1757: may this word take the next one as its value (a `--` included)? An unknown or ambiguous long option may, as far as can be told
function rsyncMayTakeNext(o) {
  if (o.startsWith('--')) return o.length > 2 && !o.includes('=') && rsyncLongKind(o.slice(2)) !== 'flag';
  return o[0] === '-' && [...o.slice(1)].findIndex((ch) => RSYNC_VALUE_SHORT.has(ch)) === o.length - 2;
}

// (#1668: the rsync options known to write or delete nothing outside the destination; a backup, partial, temp, log or batch option is not one)
const PLAIN_RSYNC = /^-(?:[acghilnopqrtuvxzADEHSWX]+|-(?:archive|recursive|verbose|quiet|progress|stats|human-readable|itemize-changes|compress|checksum|dry-run|times|perms|links|update|del|delete(?:-before|-during|-delay|-after|-excluded)?|(?:ex|in)clude(?:-from)?(?:=.*)?))$/s;
// R4-B1 / item 6 (#288): rsync's options as the shell passes them. A same-line name is replaced by its value (`D=--delete; rsync -a "$D" SRC ~/`) and a value that holds blanks is several words; a word that
// can still be an option (it starts with `-`, `$` or a backtick) and holds a part only known at run time is a possible --delete / --remove-source-files, like a value the shell may split on other
// characters (IFS). { del: deletes at the destination, rm: deletes its sources, unknown: either, as far as can be told }
// #1665: `--delay-updates` deletes nothing, though it starts like --delete: with only plain words around it, the command is judged as the same one without it. Any other word keeps it a deletion (with
// `--partial-dir=DIR` it stages in DIR and removes files there). So does a link target below `.~tmp~`, the folder it stages in by default.
function rsyncFlags(argv, ctx, { raw, fanWords }) {
  const out = { del: false, rm: false, unknown: false };
  const ifs = ifsMayBeSet(ctx);
  let prev = ''; // the word before, as rsync gets it
  const globs = unquotedGlob(raw); // (R5-B3: a word with an unquoted glob character is matched against the files of the directory: `--[d]elete`, `*delete`)
  const delaysOnly = argv.includes('--delay-updates') && !fanWords && !globs && !/[{}]/.test(withoutQuotes(raw))
    && !ctx.holders?.some((h) => /(?:^|\/)\.~tmp~(?:\/|$)/i.test(h))
    && argv.slice(1).every((a) => !RUNTIME_PART.test(a) && !/[{}]/.test(a) && (!a.startsWith('-') || a === '--' || a === '--delay-updates' || PLAIN_RSYNC.test(a)));
  for (const a of argv.slice(1)) {
    if (ctx.budget) checkDeadline(ctx.budget);
    if (a === '--' && !rsyncMayTakeNext(prev)) break;
    if (globs && globWordMeets(a, RSYNC_DELETE_PATTERNS)) out.unknown = true;
    const e = RUNTIME_PART.test(a) ? expandRefs(a, ctx) : a;
    if (e !== a && ifs) out.unknown = true;
    if (RUN_TIME.test(e) && /^[-$`]/.test(e)) out.unknown = true;
    prev = e.split(/\s+/).filter(Boolean).at(-1) ?? prev; // (an empty expansion is no word)
    for (const piece of e.split(/\s+/)) {
      if (e !== a && globWordMeets(piece, RSYNC_DELETE_PATTERNS)) out.unknown = true; // (R6-B1: a glob a variable holds is matched after the expansion, whatever the raw text says)
      if (/^--del/.test(piece)) { if (!(delaysOnly && piece === '--delay-updates')) out.del = true; }
      else if (/^--remove-/.test(piece)) out.rm = true;
    }
  }
  return out;
}

// #478 R1-F1: is every name that the words of this rsync command hold given its value once, by a command that surely runs before it? (`N=-n; rsync -a --delete $N SRC ~/`: yes. `[ -n "$DRY" ] && N=-n`, an
// if / loop / group / subshell / pipe stage / background job, a second assignment, a prefix of the rsync command itself (the shell expands the word first), a function or a sourced file that may set it: no.)
// A word that holds a substitution, a backtick or an expansion form other than `$NAME` / `${NAME}` is not read. A name the line never gives is no value the line made.
// (#1852: `words` lets another command's words be judged the same way)
// #493: the next command at the text's own level (the parser lists a substitution's inner commands before the command that holds them: cmds[site + 1] can be one of them)
const nextTopSep = (cmds, i) => {
  if (cmds[i]?.depth > 0) return cmds[i + 1]?.sep;
  for (let j = i + 1; j < cmds.length; j++) if (!(cmds[j].depth > 0)) return cmds[j].sep;
  return undefined;
};
const SURE_BINDERS = new Set(['export', 'declare', 'typeset', 'readonly']);
function rsyncNamesSure(cmds, idx, ctx, words = cmds[idx].argv.slice(1)) {
  // the names a text refers to (null: a form that is not read: a substitution, a backtick, an expansion other than $NAME / ${NAME})
  const refs = (w) => {
    const out = [];
    if (/`|\$\(|\$\{?[^A-Za-z_{]|\$\{[A-Za-z_]\w*[^\w}]|\$$/.test(w)) return null;
    for (const m of w.matchAll(/\$\{?([A-Za-z_]\w*)/g)) out.push(m[1]);
    return [...new Set(out)]; // (#483: a name repeated in one value is walked once)
  };
  const names = new Set();
  for (const w of words) {
    if (!/[$`]/.test(w)) continue;
    const r = refs(w);
    if (!r) return false;
    for (const n of r) names.add(n);
  }
  if (!names.size) return true;
  if (cmds.truncated || cmds.ctlBroken || ctx.unknownAll === true) return false;
  // is the name given its value once, by a command that surely runs before `limit`, whose value holds no name that is not itself sure before that command?
  // #483: each (name, limit, hops) is worked out once (a value that repeats a dependency many times, level after level, would otherwise be walked exponentially often; hops is part of the key because the
  // depth cap makes the answer depend on it), the deadline is polled on every step (a GuardLimit denies), and the flow start is worked out once
  const memo = new Map();
  const from = flowStart(cmds);
  const nameSure = (k, limit, hops) => {
    if (ctx.budget) checkDeadline(ctx.budget);
    const key = `${k}\0${limit}\0${hops}`;
    if (memo.has(key)) return memo.get(key);
    const ok = nameSureOnce(k, limit, hops);
    memo.set(key, ok);
    return ok;
  };
  const nameSureOnce = (k, limit, hops) => {
    if (SKIP_READING.has(k)) return true;
    if (ctx.unknownVars?.has(k) || ctx.pickUnknown?.has(k) || ctx.srcChanged?.has(k) || ctx.srcTouched?.has(k) || ctx.arith?.names?.has(k)) return false;
    const sites = [];
    for (const [i, c] of cmds.entries()) {
      const nm = baseOf(c.argv[0] ?? '');
      if (Object.hasOwn(c.env ?? {}, k)) sites.push(i);
      else if (SURE_BINDERS.has(nm) && declAttrs(c.argv).assigns.some(([n]) => n === k)) sites.push(i);
      else if (c.argv.length && !SURE_BINDERS.has(nm) && c.argv.slice(1).some((a) => new RegExp(`(?:^|[\\s,])${k}(?:\\[|=|$)`).test(a)) && ['read', 'printf', 'mapfile', 'readarray', 'getopts', 'for', 'select', 'let', 'unset', 'eval', 'source', '.', 'set'].includes(nm)) sites.push(i);
    }
    // (#478 R2-B3 / R2-F2: no site here, but a value all the same (a `local` / `integer` / `float` the line gave, a name an outer line gave): not sure; only a name with no value at all is)
    if (!sites.length) return !(Object.hasOwn(ctx.vars ?? {}, k) || Object.hasOwn(ctx.inheritedVars ?? {}, k));
    if (sites.length > 1) return false;
    const [site] = sites;
    const c = cmds[site];
    const sure = site < limit && (c.argv.length === 0 || SURE_BINDERS.has(baseOf(c.argv[0]))) && c.depth === 0
      && c.sep !== '&&' && c.sep !== '||' && c.sep !== '|' && c.sep !== '&' && c.maybeBg !== true && !['|', '&'].includes(nextTopSep(cmds, site))
      && !mayNotRun(cmds, from, site);
    if (!sure) return false;
    // (#478 R2-B2: a value that holds a name is only as sure as that name was before this site: `[ -n "$DRY" ] && N=-n; OPTS="-a --delete $N"`)
    const raw = Object.hasOwn(c.env ?? {}, k) ? c.env[k] : declAttrs(c.argv).assigns.find(([n]) => n === k)?.[1];
    if (typeof raw !== 'string') return false;
    if (!/[$`]/.test(raw)) return true;
    const r = refs(raw);
    if (!r || hops > 8) return false;
    return r.every((n) => nameSure(n, site, hops + 1));
  };
  for (const k of names) if (!nameSure(k, idx, 0)) return false;
  return true;
}

// The word of an assignment value starting at `at` in the raw text: its quoted spans kept, ended by the first unquoted blank or command separator outside a `${…}`.
// (#1287: null when the word cannot be cut by this scan: an array or subshell `(`, a `$(` or backtick outside single quotes, or a `${` that is never closed: its callers then count every read, as the base did)
function assignmentWord(text, at) {
  let i = at;
  let q = null;
  let brace = 0;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (q === "'") { if (ch === "'") q = null; continue; }
    if (ch === '\\') { i++; continue; }
    if (ch === '`' || (ch === '$' && text[i + 1] === '(')) return null;
    if (ch === '$' && text[i + 1] === '{') { brace++; i++; continue; }
    if (brace && ch === '}') { brace--; continue; }
    if (q === '"') { if (ch === '"') q = null; continue; }
    if (ch === '"' || ch === "'") { q = ch; continue; }
    if (ch === '(') return null;
    if (!brace && /[\s;&|<>)]/.test(ch)) break;
  }
  return brace ? null : text.slice(at, i);
}
// Why (#1263): the value of an assignment reaches collectVars with its quotes removed, so a single-quoted `token='$name'` looked like a read of `name`. The names the RAW text of every assignment of `k` reads
// outside single quotes (an escaped `$` is a literal too), or null when that cannot be told (no plain assignment of `k` found, `k` not an identifier, a word assignmentWord cannot cut: an array, a command substitution, a backtick, an unclosed `${`): every name read then counts, as it did.
function readsOutsideSingleQuotes(text, k) {
  if (!/^[A-Za-z_]\w*$/.test(k)) return null; // (#1287: a positional name from `set --` is no assignment in the text)
  const found = new Set();
  let any = false;
  for (const m of text.matchAll(new RegExp(`(?<![\\w$.\\/-])${k.replace(/\W/g, '')}\\+?=`, 'g'))) {
    any = true;
    const w = assignmentWord(text, m.index + m[0].length);
    if (w === null) return null;
    let q = null;
    for (let i = 0; i < w.length; i++) {
      const ch = w[i];
      if (q === "'") { if (ch === "'") q = null; continue; }
      if (ch === '\\') { i++; continue; }
      if (ch === "'" && q === null) { q = "'"; continue; }
      if (ch === '"') { q = q === '"' ? null : '"'; continue; }
      if (ch === '$') { const r = /^\$\{?(\w+)/.exec(w.slice(i)); if (r) found.add(r[1]); }
    }
  }
  return any ? found : null;
}
// The text of an assignment value that holds a `(` / `$(` / backtick substitution: to the end of its word, where a `)` inside quotes or at a nested depth does not close it.
// (#1287: null when it cannot be followed: unclosed, a heredoc, a backslash-escaped backtick, a backtick inside double quotes or inside a `$(` in them: every read then counts)
function substitutionSpan(text, at) {
  let depth = 0;
  let tick = false;
  let q = null;
  const outer = []; // (#1287 R4-B1: a `$(` inside double quotes opens a fresh unquoted scope, scanned like the word itself: its quotes, nesting and escapes; the quote and depth around it wait here)
  for (let i = at; i < text.length; i++) {
    const ch = text[i];
    if (q === "'") { if (ch === "'") q = null; continue; }
    if (ch === '\\') { if (text[i + 1] === '`') return null; i++; continue; }
    if (ch === '<' && text[i + 1] === '<') return null;
    if (q === '"') {
      if (ch === '"') q = null;
      else if (ch === '`') return null;
      else if (ch === '$' && text[i + 1] === '(') { outer.push([q, depth]); q = null; depth = 0; i++; }
      continue;
    }
    if (ch === '"' || ch === "'") q = ch;
    else if (ch === '`') { if (outer.length) return null; tick = !tick; }
    else if (ch === '(') depth++;
    else if (ch === ')') {
      if (depth > 0) depth--;
      else if (outer.length) [q, depth] = outer.pop();
      else return tick ? null : text.slice(at, i);
    }
    else if (!depth && !tick && !outer.length && /[\s;&|<>]/.test(ch)) return text.slice(at, i);
  }
  return outer.length || depth || tick || q ? null : text.slice(at);
}
// Why (#1264): a loop that writes a protected file through a name it copies from its own variable AFTER the use (`for F in a b; do <write using $G>; G=$F; done`) writes the joined words on the second pass
// (G holds the previous pass's word), but G followed the one pin of F per reading, so only the diagonal was judged. The names a loop body assigns from the loop variable (or from themselves) after reading them
// carry a word from one pass to the next: they are only known at run time.
// (CI H2: each loop is read to its `done`, so a line of nested `for i in for i in …` costs loops x words: past MAX_CARRIED_LOOPS loops, or MAX_CARRIED_TOKENS words read in all, the answer is null and the
// caller counts every name the line gives as only known at run time: fail closed, never a longer scan)
const MAX_CARRIED_LOOPS = 64;
const MAX_CARRIED_TOKENS = 20_000;
// The quoting level of each character: the start index of the innermost '…', "…", `…` or $(…) around it, -1 outside all of them (one pass; a `\` outside '…' escapes the next character).
// (#1440 R3-B1: the newline of a `\<newline>` continuation is no command boundary: `grep \<nl> case a` has `case` for an argument, as quoteLevels joins that text)
const PROC_BREAK = String.raw`(?<!(?<!\\)\\)(?<!(?<!\\)\\\r)\n`;
const PROC_BLANKS = String.raw`(?:[ \t]|\\\r?\n)*`;
// (#1492: a keyword before `case` counts only when it is itself in command position, after a separator or another such keyword: in `$(rg -l if case notes)` the `if` is an argument, so `case` is too.
// #1604: the same shapes as carriedLoopNames reads (#1559): `time` may take `-p` / `--`, and a keyword chain also counts after a closing word (`]]`, a standalone `}`, `fi` / `done` / `esac`, not preceded by a non-separator, so the `}` of `${pat}` is none) that has no `;` of its own: `if { true; } then case …`)
const PROC_KEYWORD = String.raw`(?:do|then|else|if|elif|while|until|time(?:(?:[ \t]|\\\r?\n)+(?:-p|--))*)`;
const PROC_KEYWORDS = String.raw`(?:${PROC_KEYWORD}(?:[ \t]|\\\r?\n)+)*`;
// (#1655: a `]]` / `}` is a closing word only when it is in command position itself (after a separator: `{ true; }`) or follows a blank or a `\<newline>` after ANY `[[` / `{` opened in command position (`[[ -f x ]]`, the zsh `{ echo a }`). The body between opener and closer is not read: quoting and nesting hide the real closer from a regex (`${a:- }`, `*" } "*`, `$(awk '{ print $1 } END …')`, a nested `{ [[ -f x ]] && true }`), and a miss is the unsafe side (a case unseen, a carried name missed) while an over-read only refuses an odd line.
// A `]]` that is only an argument, with no opener before it (`printf '%s\n' ]] if case notes`), closes nothing, so the `if case` after it opens no case)
// #1701: that opener was searched for from each closing word (`[^]*` in the lookbehind): quadratic, and a hook past its timeout is ALLOWED. Only the FIRST opener in command position matters, so it is found once per text (openerEnd, one pass),
// and each pattern below has two forms: [no opener yet, opener seen]. A `case` before that opener's end is read with the first, a `case` from it on with the second (only blanks, keywords and closing words stand between a closer and its `case`, never an opener).
const PROC_OPENER = new RegExp(String.raw`(?:[;&|(){!]|${PROC_BREAK})${PROC_BLANKS}(?:${PROC_KEYWORD}(?:[ \t]|\\\r?\n)+)*(?:\[\[|\{)`);
const openerEnd = (text) => { const m = PROC_OPENER.exec(text); return m ? m.index + m[0].length : Infinity; };
const procCloser = (opened) => String.raw`(?:(?<=(?:[;&|(){!]|${PROC_BREAK})${PROC_BLANKS})${opened ? String.raw`|(?<=[ \t]|\\\r?\n)` : ''})(?:\]\]|\})`;
const PROC_CLOSERS = [procCloser(false), procCloser(true)];
// (#1680: the loop reader's second look at a `case` that procCloser let open, read on testShadow's text, where quoted text, `$(…)`, comments, here-document bodies, `${…}` and `\`-escaped characters are blanked.
// There a `]]` closes a test only after a `[[` whose text up to it holds no `;` and no lone `&` before its first `(` or after its last `)` (one reading per text: a `(…)*` of groups backtracks exponentially): bash and zsh refuse both in a test, so in `[[ -n $s ]] || continue; printf '%s\n' ]] if case notes`
// the printed `]]` closes nothing and `if case` opens no case. A `}` is read as procCloser reads it (a brace group holds `;`). The `[[` may follow a chain of closing words and keywords, as loopCaseAfter reads one (`} then if [[ … ]]`).
// (#1680 R1-B3: the body never holds a standalone `]]` that ends a test: a blank-preceded `]]` followed by blanks and `&&` / `||` / `|` or a newline (R2-B3: no `-X` operand exception: `[[ $stage == -d ]]` ends at its first `]]`). So `[[ -n $s ]] || continue<newline>printf '%s\n' ]] if case notes` pairs the printed `]]` with no finished test. Newlines inside a test are otherwise valid in zsh, so the body may cross them.)
// Read only for a `case` that no closer-free reading admits (LOOP_FREE_CASE), so it can refuse only a case that procCloser alone let open through a `]]` / `}`: a `case` in plain command position never meets the blanking, whatever `${…}`, `$[…]` or a bare `{` sits before it)
const PROC_TEST_END = String.raw`(?!(?<=[ \t\n])\]\](?=(?:[ \t]|\\\r?\n)*(?:&&|\|\|?|\n)))`;
const procTestCloser = (opened) => String.raw`(?:(?<=(?:[;&|(){!]|${PROC_BREAK})${PROC_BLANKS})(?:\]\]|\})${opened ? String.raw`|(?<=[ \t]|\\\r?\n)\}` : ''}|(?<=(?:(?:[;&|(){!]|${PROC_BREAK})${PROC_BLANKS}|${PROC_CLOSERS[+opened]}(?:[ \t]|\\\r?\n)+)(?:(?:\]\]|\}|fi|done|esac|${PROC_KEYWORD})(?:[ \t]|\\\r?\n)+)*\[\[(?:(?:${PROC_TEST_END}[^;&]|&&)*|(?:${PROC_TEST_END}[^;&(]|&&)*\([^]*\)(?:${PROC_TEST_END}[^;&)]|&&)*)(?:[ \t]|\\\r?\n))\]\])`;
const procAfterClosing = (closer) => String.raw`(?:${closer}|(?<=(?:(?:[;&|(){!]|${PROC_BREAK})${PROC_BLANKS}|${closer}(?:[ \t]|\\\r?\n)+)(?:(?:\]\]|\}|fi|done|esac|${PROC_KEYWORD})(?:[ \t]|\\\r?\n)+)*)(?:fi|done|esac))(?:[ \t]|\\\r?\n)+(?:${PROC_KEYWORD}(?:[ \t]|\\\r?\n)+)+`;
const PROC_CASE = PROC_CLOSERS.map((closer) => new RegExp(String.raw`(?<=(?:(?:[;&|(){!]|${PROC_BREAK})${PROC_BLANKS}${PROC_KEYWORDS}|${procAfterClosing(closer)}))case\s`, 'y'));
// (#1558: the same command position after the newline that ends a comment, which PROC_BREAK misses when a `\` ends the comment: `# note \<nl> if case …` opens a case as `; if case …` does; #1625: a chain of closing words may start there too: `# note \<nl> fi if case …`)
const AFTER_COMMENT_CASE = new RegExp(String.raw`^${PROC_BLANKS}(?:(?:\]\]|\}|fi|done|esac|${PROC_KEYWORD})(?:[ \t]|\\\r?\n)+)*$`);
const PROC_ESAC = new RegExp(String.raw`(?<=(?:[;&){]|\|\||;\||${PROC_BREAK})${PROC_BLANKS})esac(?![\w])`, 'y');
// (#1520: a `case` followed by `)` or `|` has no word to test, so it opens no case: in bash and zsh it is a case PATTERN (`case )`, `( case )`, `case | other)`) and as a command a syntax error.
// `at` is the index just after the word `case`. #1544 R1-B1/B2/F1: likewise an `esac` after a single `|` or an opening `(` closes no case: it is a pattern (`case | esac)`, `( esac )`), and
// `cmd | esac` / `( esac` are syntax errors in bash and zsh. After `||` it still counts: zsh accepts `cmd || esac`; so does zsh's `;|` arm end (`echo ok;| esac`, R2-B1))
const CASE_AS_PATTERN = /(?:\s|\\\r?\n)*[|)]/y;
const caseIsPattern = (s, at) => { CASE_AS_PATTERN.lastIndex = at; return CASE_AS_PATTERN.test(s); };
// (#1586 R1-B4: the innermost paren open around `at` is an array literal (`name=(`, `name+=(`), whose words are elements: a `case` / `esac` there is no keyword. A bounded look back, quotes unread: a miss only reads the word as before)
const inArrayLiteral = (s, at, level, base) => {
  let depth = 0;
  for (let k = at - 1; k >= 0 && k >= at - 4096; k--) {
    if (level[base + k] !== level[base + at]) continue; // (R2-B1: only parens at the keyword's own quoting level count: the `(` of `echo 'arr=('` or of a comment is no array open; `level` is quoteLevels', `base` the offset of `s` in the text)
    if (s[k] === ')') depth++;
    else if (s[k] === '(') { if (depth === 0) return /[A-Za-z_]\w*\+?=$/.test(s.slice(Math.max(0, k - 64), k)); depth--; }
  }
  return false;
};
// (#1487 R3-B1/F1: `literal`, when given, is a Uint8Array the length of the text: 1 at each character whose innermost frame is a here-document body, quoted or not, i.e. printed text; text in a `$(` / backtick there has its own frame and stays 0.
// #1487 pre-R4: only a body whose delimiter line was found is marked: an unterminated one (a misread shift, `a[1<<2]=x`, `let x=1<<2`) runs to the end of the text and must not drop a real loop after it: more names carried, never fewer)
function quoteLevels(text, literal) {
  const level = new Int32Array(text.length);
  const stack = []; // [kind, start, paren depth, open cases (`$(` only)]
  let escaped = -1; // the last character a `\` escaped
  let closed = -1; // the last `)` that closed a `$(` or a `<(` / `>(`
  const ps = []; // the open process substitutions (#1433)
  let joined = -2; // the last character of the last `\<newline>` (or `\<CR><LF>`) seen, and where its run of them began
  let joinFrom = -2;
  let commentNl = -2; // the newline that ended the last comment: a command boundary even after a `\` in the comment (#1440 R4-B1)
  const heredocs = []; // the here-documents whose body starts at the next command-boundary newline: [delimiter, `<<-`, stack depth, quoted delimiter] (#1446)
  const bodies = []; // the open here-document bodies: [index where the body ends, stack length around it] (#1446)
  const nextBodies = []; // the later bodies of the same line, each its own frame once the one before it ends: [start, end, quoted, stack length] (#1487 R2-B2)
  const arith = []; // the open `$(( ))` / `(( ))`, where `<<` is a shift: [stack depth, open parens] (#1446)
  const subs = []; // the open `$[ ]` / `${ }`, where `<<` is a shift or part of a subscript: [stack depth, closer, open openers] (#1487 pre-R4)
  // (#1440 R2-F1: a `case` / `esac` counts only in command position, as `carriedLoopNames` reads them: `grep case a` opens no case.
  // #1440 R4-B1: the newline that ends a comment is a boundary though a `\` ends the comment: PROC_BREAK reads that `\` as a continuation. #1470: the gap may hold `\<newline>` continuations (bash removes them), as PROC_BLANKS reads it. #1447: one reading for the `<(` / `>(` and the `$(` frame: +1 opens a case, -1 closes one)
  // (#1586: the parens open around a character, per `$(` / `<(` frame: true for an array literal (`name=(`, `name+=(`), whose words are elements, never commands: a `case` / `esac` there opens or closes nothing)
  const parens = new WeakMap();
  const openParen = (frame, i) => { const f = parens.get(frame) ?? []; f.push(/[A-Za-z_]\w*\+?=$/.test(text.slice(Math.max(0, i - 64), i))); parens.set(frame, f); };
  const closeParen = (frame) => parens.get(frame)?.pop();
  let opener = null; // (#1701: openerEnd of the text, found at the first `c` that needs it)
  const caseStep = (i, ch, open, frame) => {
    if (parens.get(frame)?.at(-1)) return 0;
    const afterComment = commentNl >= 0 && (ch === 'c' || ch === 'e') && (ch === 'c' ? AFTER_COMMENT_CASE : /^(?:[ \t]|\\\r?\n)*$/).test(text.slice(commentNl + 1, i));
    if (ch === 'c') { const re = PROC_CASE[+(i >= (opener ??= openerEnd(text)))]; re.lastIndex = i; return (re.test(text) || (afterComment && /^case\s/.test(text.slice(i, i + 5)))) && !caseIsPattern(text, i + 4) ? 1 : 0; }
    if (ch === 'e' && open) { PROC_ESAC.lastIndex = i; return PROC_ESAC.test(text) || (afterComment && /^esac(?!\w)/.test(text.slice(i, i + 5))) ? -1 : 0; }
    return 0;
  };
  for (let i = 0; i < text.length; i++) {
    // (#1446: the end of a body: every frame the body opened is dropped, so an apostrophe, quote or `$(` the body leaves open cannot reach the text after its delimiter line)
    const over = bodies.findIndex((b) => i >= b[0]);
    if (over >= 0) {
      stack.length = bodies[over][1];
      bodies.length = over;
      while (ps.length && ps.at(-1)[2] > stack.length) ps.pop();
      while (heredocs.length && heredocs.at(-1)[2] > stack.length) heredocs.pop();
    }
    if (nextBodies.length && nextBodies[0][0] === i) {
      const [, stop, quoted, around, found] = nextBodies.shift();
      bodies.push([stop, around]);
      stack.push(['<<', i, 0, quoted, found]);
    }
    const top = stack.at(-1);
    level[i] = top ? top[1] : -1;
    if (literal && top?.[0] === '<<' && top[4]) literal[i] = 1;
    const ch = text[i];
    const kind = top?.[0];
    if (kind === "'") { if (ch === "'") stack.pop(); continue; }
    if (kind === '<<' && top[3]) continue; // a quoted-delimiter body runs nothing: one flat level, no frame opens (#1487 R2-B2)
    while (arith.length && arith.at(-1)[0] > stack.length) arith.pop();
    while (subs.length && subs.at(-1)[0] > stack.length) subs.pop();
    while (heredocs.length && heredocs[0][2] > stack.length) heredocs.shift();
    // (#1446: the newline that ends a command line starts the body of every here-document that line opened, up to and including the line that is the delimiter (`<<-`: leading tabs stripped; none: the end of the text, as bash reads it).
    // Each body is a frame of its own around the text, dropped at its end (above): an unquoted body opens frames only for `$(…)`, backticks and `\` escapes, so a loop that starts in one and a `done` in a quoted string there are read as anywhere else;
    // quotes, `#`, `<<` and `<(` directly in it are text (#1487 R2-B1/B2), and a quoted-delimiter body (`<<'EOF'`) opens no frame at all. The newline itself stays a boundary at the level around it)
    if (ch === '\n' && heredocs.length && heredocs[0][2] === stack.length) {
      let at = i + 1;
      const segs = [];
      for (const [delim, strip, , quoted] of heredocs.splice(0)) {
        const from = at;
        let stop = at;
        let found = false;
        while (at < text.length) {
          const nl = text.indexOf('\n', at);
          const end = nl < 0 ? text.length : nl;
          const line = text.slice(at, end);
          at = end + 1;
          stop = end;
          if ((strip ? line.replace(/^\t+/, '') : line) === delim) { found = true; break; }
        }
        segs.push([from, stop, quoted, found]);
      }
      bodies.push([segs[0][1], stack.length]);
      stack.push(['<<', i + 1, 0, segs[0][2], segs[0][3]]);
      for (const [from, stop, quoted, found] of segs.slice(1)) nextBodies.push([from, stop, quoted, stack.length - 1, found]);
      continue;
    }
    if (ch === '\\') {
      // (#1399: bash removes `\<newline>`, so it escapes nothing: a `#` after it is judged by the character before the backslash, see `before` below)
      const nl = text[i + 1] === '\n' ? 1 : text[i + 1] === '\r' && text[i + 2] === '\n' ? 2 : 0;
      if (nl) {
        if (joined !== i - 1) joinFrom = i;
        for (let k = 1; k <= nl; k++) level[i + k] = level[i];
        i += nl;
        joined = i;
        continue;
      }
      if (i + 1 < text.length) level[i + 1] = level[i];
      escaped = ++i;
      continue;
    }
    if (kind === '"' && ch === '"') { stack.pop(); continue; }
    if (kind === '`' && ch === '`') { stack.pop(); continue; }
    if (ch === '$' && text[i + 1] === '(') { stack.push(['$(', i, 0, 0]); level[i + 1] = i; if (text[i + 2] === '(') arith.push([stack.length, 1]); i++; continue; }
    if (ch === '`') { stack.push(['`', i, 0]); continue; }
    if (kind === '"' || kind === '<<') continue;
    // (#1433: an unquoted `<(…)` / `>(…)` opens no quoting level (its loops and `done`s count as the base counted them), but its closing `)` sets `closed`, so a `#` glued after it is one word, not a comment: `echo <(echo ok)#123`.
    // #1440 R1-F1: inside it a `)` closes it only at paren depth 0 and outside a `case … esac` (a case pattern's `)` is no closer); `ps` holds [paren depth, open cases, stack depth it was opened at])
    if ((ch === '<' || ch === '>') && text[i + 1] === '(') { ps.push([0, 0, stack.length]); level[i + 1] = level[i]; i++; continue; } // (R3-B1: the `(` keeps its opener's level, as the `$(` branch sets it)
    // (#1487 pre-R4: `$[ … ]` and `${ … }` read `<<` as a shift or subscript, not a here-document: `$[1<<2]`, `${a[1<<2]}`. A `<<` misread as one must never drop a real loop (the unterminated body that follows would mark every later loop as printed text), see `literal`)
    const sb = subs.at(-1);
    if (sb && sb[0] === stack.length) { if (ch === sb[1]) { if (--sb[2] === 0) subs.pop(); } else if (ch === (sb[1] === ']' ? '[' : '{')) sb[2]++; }
    else if (ch === '$' && (text[i + 1] === '[' || text[i + 1] === '{')) { subs.push([stack.length, text[i + 1] === '[' ? ']' : '}', 1]); i++; continue; }
    const ar = arith.at(-1);
    if (ar && ar[0] === stack.length) { if (ch === '(') ar[1]++; else if (ch === ')' && --ar[1] === 0) arith.pop(); }
    else if (ch === '(' && text[i + 1] === '(') arith.push([stack.length, 1]);
    // (#1446: an unquoted `<<` / `<<-` outside arithmetic opens a here-document: its delimiter word (quotes and backslashes removed) is read here, its body at the next boundary newline. `<<<` is a here-string and opens none; no delimiter word: not read as one)
    if (ch === '<' && text[i + 1] === '<') {
      if (text[i + 2] === '<') { level[i + 1] = level[i + 2] = level[i]; i += 2; continue; }
      if (!(ar && ar[0] === stack.length) && !(subs.length && subs.at(-1)[0] === stack.length) && kind !== '<<') {
        let j = i + 2;
        const strip = text[j] === '-';
        if (strip) j++;
        while (text[j] === ' ' || text[j] === '\t') j++;
        let delim = '';
        let quoted = false;
        for (; j < text.length && !/[\s;&|<>()]/.test(text[j]); j++) {
          const c = text[j];
          if (c === "'" || c === '"') {
            quoted = true;
            const e = text.indexOf(c, j + 1);
            if (e < 0) { delim = ''; break; }
            delim += c === '"' ? text.slice(j + 1, e).replace(/\\([\\"$`])/g, '$1') : text.slice(j + 1, e);
            j = e;
          } else if (c === '\\' && j + 1 < text.length) { quoted = true; delim += text[++j]; }
          else delim += c;
        }
        if (delim) {
          heredocs.push([delim, strip, stack.length, quoted]);
          for (let k = i + 1; k < j; k++) level[k] = level[i];
          i = j - 1;
          continue;
        }
      }
    }
    // (#1386 R2-B2: an unquoted `#` at a word start comments to the newline: an apostrophe there opens no quote, and the comment gets its own level, so a `done` in it closes nothing.
    // R3-B1: not after an escaped blank (`issue\\ #1` is one word); R4-B1: after a `)` only when it closed no `$(` (`build)# x` comments, `$(date)#x` is one word); R3-F1: inside backticks the comment also ends at the closing backtick)
    const before = joined === i - 1 ? joinFrom - 1 : i - 1; // the character that precedes this one once every `\<newline>` is removed (-1: none)
    if (ch === '#' && (before < 0 || (escaped !== before && closed !== before && /[\s;&|()]/.test(text[before])))) {
      const end = text.indexOf('\n', i);
      const tick = kind === '`' ? text.indexOf('`', i) : -1;
      const stop = Math.min(end < 0 ? text.length : end, tick < 0 ? text.length : tick);
      for (let j = i; j < stop; j++) level[j] = i;
      if (stop === end) commentNl = end;
      i = stop - 1;
      continue;
    }
    const proc = ps.at(-1);
    if (proc && proc[2] === stack.length) {
      if (ch === '(') { proc[0]++; openParen(proc, i); continue; }
      if (ch === ')') { if (proc[0] > 0) { proc[0]--; closeParen(proc); } else if (!proc[1]) { ps.pop(); closed = i; } continue; }
      proc[1] += caseStep(i, ch, proc[1], proc);
    }
    if (ch === "'" || ch === '"') stack.push([ch, i, 0]);
    else if (kind === '$(' && !(proc && proc[2] === stack.length)) {
      // (#1447: as in `<(…)`, a `)` closes the `$(` only at paren depth 0 and outside a `case … esac`: a case pattern's `)` closed it and the inner loop lost its level)
      if (ch === '(') { top[2]++; openParen(top, i); }
      else if (ch === ')') { if (top[2] > 0) { top[2]--; closeParen(top); } else if (!top[3]) { stack.pop(); closed = i; } }
      else top[3] += caseStep(i, ch, top[3], top);
    }
  }
  return level;
}
// (#1656: the loop reader reads its separators, gaps and keyword chains as the `$(…)` reader does: an escaped newline is no separator (PROC_BREAK) and a `\<newline>` is a blank (PROC_BLANKS), so after `rg -l \<nl> fi if case notes` the `fi` is an argument and in `; \<nl>done` the `done` is real. The newline that ends a comment ending in `\` is a boundary again: carriedLoopNames blanks that `\` before reading (R1-B2). #1655: a `]]` / `}` closing word is read as procCloser reads it)
const loopCaseAfter = (closer) => String.raw`(?<=(?:(?:[;&|(){!]|${PROC_BREAK})${PROC_BLANKS}(?:${PROC_KEYWORD}(?:[ \t]|\\\r?\n)+)*|${closer}(?:[ \t]|\\\r?\n)+(?:${PROC_KEYWORD}(?:[ \t]|\\\r?\n)+)+|(?<=(?:(?:[;&|(){!]|${PROC_BREAK})${PROC_BLANKS}|${closer}(?:[ \t]|\\\r?\n)+)(?:(?:\]\]|\}|fi|done|esac|${PROC_KEYWORD})(?:[ \t]|\\\r?\n)+)*)(?:fi|done|esac)(?:[ \t]|\\\r?\n)+(?:${PROC_KEYWORD}(?:[ \t]|\\\r?\n)+)+))`;
const LOOP_TOKENS = PROC_CLOSERS.map((closer) => new RegExp(String.raw`(?<![\w$.\/-])([A-Za-z_]\w*)\+?=|\$\{?(\w+)|(?<![\w$.\/-])(for|while|until|select|foreach)\s|(?<=(?:[;&|(){]|${PROC_BREAK})${PROC_BLANKS})(done)(?=$|[\s;&|)<>'\"\`])|${loopCaseAfter(closer)}(case)\s|(?<=(?:[;&){]|\|\||;\||${PROC_BREAK})${PROC_BLANKS})(esac)(?=$|[\s;&|)<>'\"\`])`, 'g'));
const LOOP_FREE_CASE = new RegExp(String.raw`${loopCaseAfter('(?!)')}case\s`, 'y'); // (a `case` after a separator / keyword chain or a fi / done / esac chain, with no closing word to pair)
const LOOP_TEST_CASE = [false, true].map((opened) => new RegExp(String.raw`${loopCaseAfter(procTestCloser(opened))}case\s`, 'y'));
// (#1701: the tokens of a loop's text: the first form of LOOP_TOKENS up to the first opener's end, the second from there, or from the end of the last token when that lies further)
function* loopTokens(text) {
  const opener = openerEnd(text);
  let end = 0;
  for (const t of text.matchAll(LOOP_TOKENS[0])) {
    if (t.index >= opener) break;
    end = t.index + t[0].length;
    yield t;
  }
  if (opener === Infinity) return;
  const rest = new RegExp(LOOP_TOKENS[1]);
  rest.lastIndex = Math.max(end, opener);
  yield* text.matchAll(rest);
}
// (#1680: the loop text `loose` (from `off` in the full text) as LOOP_TEST_CASE reads it, same length: each character outside the loop's own quoting level `own`, each one that opens a frame (a quote, a `$(`, a comment's `#`),
// each `\`-escaped character (not a `\<newline>`, which PROC_BLANKS reads), each `${…}` and each `$[…]` becomes `_`, so only the separators the shell itself sees at the loop's level are left)
// (One pass each: `starts` is the set of frame starts of the whole text, built once per call; a `{` that is no `${` and a `}` that closes none are kept, an unclosed `${` or `$[` blanks nothing.
// The `${…}` pass reads the characters before the frame starts are blanked, and the `{` after a `$` as written: quoteLevels gives that `{` a level of its own)
function testShadow(loose, off, level, own, starts) {
  const chars = loose.split('');
  for (let k = 0; k < chars.length; k++) {
    if (level[off + k] !== own) chars[k] = '_';
    else if (chars[k] === '\\' && k + 1 < chars.length && !/^\r?\n/.test(loose.slice(k + 1, k + 3))) { chars[k] = '_'; chars[++k] = '_'; }
  }
  const open = []; // the open braces: the index of a `${`, -1 for any other `{`
  let dollars = 0; // how many of them are `${`: an outermost `${…}` is blanked at its own `}`, the ones it holds with it
  // (R3: the pairing is untrustworthy once a `}` is hidden from it inside an open `${` by a comment (the ' #' of `${a%% #*}` reads as one; so does any frame begun before `off`) or a bare `{` is pushed inside an open `${` (`${a#{}`): a later `}` then
  // closes the span too wide or never. `unclean` is the index of the first such `${` (or one still open at the end): the caller counts every case after it as the loop reader did before the second look, never refuses on a shadow it cannot trust.
  // #1698: a `}` hidden in quotes (`${a%'}'}`) is pattern text, the real `}` still pairs)
  let unclean = Infinity;
  const firstDollar = () => open.find((o) => o >= 0);
  for (let k = 0; k < chars.length; k++) {
    if (chars[k] === '$' && loose[k + 1] === '{') { open.push(k); dollars++; k++; }
    else if (chars[k] === '{') { if (dollars) unclean = Math.min(unclean, firstDollar()); open.push(-1); }
    else if (chars[k] === '}' && open.length) {
      const from = open.pop();
      if (from >= 0 && --dollars === 0) chars.fill('_', from, k + 1);
    } else if (loose[k] === '}' && dollars && level[off + k] !== own && (level[off + k] < off || loose[level[off + k] - off] === '#')) unclean = Math.min(unclean, firstDollar());
  }
  if (dollars) unclean = Math.min(unclean, firstDollar());
  // (`$[…]` is zsh's old arithmetic form: its `&` and `;` are no separators; nested `[` `]` are counted)
  for (let k = 0; k < chars.length; k++) {
    if (chars[k] !== '$' || loose[k + 1] !== '[') continue; // (read `[` as written: quoteLevels gives it a level of its own, as it does a `${`'s `{`)
    let nest = 1;
    for (let j = k + 2; j < chars.length; j++) {
      if (chars[j] === '[') nest++;
      else if (chars[j] === ']' && --nest === 0) { chars.fill('_', k, j + 1); k = j; break; }
    }
  }
  for (let k = 0; k < chars.length; k++) if (starts.has(off + k)) chars[k] = '_';
  return { text: chars.join(''), unclean };
}
export function carriedLoopNames(text, budget = null) { // (exported for test/guard-files-order-76.test.mjs, which reads the loop and `$(…)` readers directly; #1673. #1701: `budget`, the evaluation's deadline: past it a GuardLimit denies)
  const out = new Set();
  const found = [...text.matchAll(/(?<![\w$.\/-])for\s+([A-Za-z_]\w*)\s+in\b/g)];
  if (found.length > MAX_CARRIED_LOOPS) return null;
  let tokens = 0;
  const literal = new Uint8Array(text.length);
  let starts = null;
  const level = found.length ? quoteLevels(text, literal) : null;
  // (#1487 R3-B1/F1: a `for` written in here-document text is printed, not run: it opens no loop, so its quoted `for example in` and its printed `done` cannot make a later assignment look loop-carried.
  // Its keywords need no filter of their own: they sit at the body's level, never at a real loop's own level. Text inside a `$(` / backtick of an unquoted body has a level of its own and still counts)
  const loops = found.filter((m) => !literal[m.index]);
  for (const m of loops) {
    if (budget) checkDeadline(budget);
    const off = m.index + m[0].length;
    const rest = text.slice(off);
    // (R1-B2: the `\` that ends a comment is comment text, so its newline ends the command: read it as a plain newline, same length)
    const loose = rest.replace(/\\(?=\r?\n)/g, (b, k) => (!literal[off + k] && text[level[off + k]] === '#' ? ' ' : b));
    const reads = new Set();
    let shadow = null;
    let shadowOpener = Infinity;
    let depth = 0;
    let cases = 0;
    // (#1386 R1-B4: a `done` closes the loop only at the loop's own quoting level, so the word in `echo "phase complete; done"` does not; inside a `case`, a `done` followed by `)` or `|`
    // is a pattern label (`done) …;;`), not the loop's end. Both only read on: a real `done)` inside a case arm makes more names carried, never fewer)
    // (#1291: only a `done` in command position, after `;` `&` `|` newline `(` `)` `{`, closes the loop: `done_count=0` or `echo done` did, so a name carried after it was missed.
    // No line-start case: `rest` begins in the loop's word list, so `for s in done b` would close at once. A closing quote or backtick may follow (`bash -c '…; done'`).
    // A keyword not recognised here only reads on to a later `done`: more names count as carried, never fewer. #1559: a keyword before `case` counts only in command position: after `; & | newline ( ) { !`, or after a closing word (`]]`, a standalone `}`, `fi` / `done` / `esac`) that has no `;` of its own (#1625: `fi` / `done` / `esac` count only in command position, after a separator, after a `]]` / `}` word, or after a run of closing words / keywords that starts at one of them (#1625 R2): `rg -l fi if case notes` has the word `fi` as an argument), and `time` may take `-p` / `--`. So `rg -l if case notes` opens no case, nor does `rg -l ${pat} if case notes` (that `}` ends a `${…}`). PROC_CASE (inside `$(…)` / `<(…)`) reads the same shapes since #1604)
    for (const t of loopTokens(loose)) {
      if (++tokens > MAX_CARRIED_TOKENS) return null;
      if (budget) checkDeadline(budget);
      // (#1386 R2-B1/B3: loop and case keywords count only at the loop's own quoting level, as its `done` does: a balanced loop in `$(…)` leaves the depth as it was, and a `case` / `esac` only in
      // command position, so the word in `echo "test case passed"` opens no case)
      const own = !(t[3] || t[4] || t[5] || t[6]) || level[off + t.index] === level[m.index];
      if ((t[5] || t[6]) && inArrayLiteral(rest, t.index, level, off)) continue;
      if (t[3]) { if (own) depth++; }
      else if (t[5]) {
        if (!own || caseIsPattern(rest, t.index + t[0].length - 1)) continue;
        LOOP_FREE_CASE.lastIndex = t.index;
        if (LOOP_FREE_CASE.test(loose)) { cases++; continue; }
        if (!shadow) {
          shadow = testShadow(loose, off, level, level[m.index], (starts ??= new Set(level)));
          shadowOpener = openerEnd(shadow.text);
        }
        const test = LOOP_TEST_CASE[+(t.index >= shadowOpener)];
        test.lastIndex = t.index;
        if (t.index > shadow.unclean || test.test(shadow.text)) cases++; // (R3: after a `${` the shadow could not pair, its blanking cannot be trusted: read the case as the loop reader did before the second look)
      }
      else if (t[6]) { if (own && cases > 0) cases--; }
      else if (t[4]) {
        if (!own) continue;
        if (cases > 0 && /^[ \t]*[|)]/.test(rest.slice(t.index + 4, t.index + 64))) continue;
        if (--depth < 0) break;
      }
      else if (t[2]) reads.add(t[2]);
      else if (t[1]) {
        // (#1287 R2-B1: a word assignmentWord cannot cut is read to the close of its `$(…)` / `(…)` / backticks: only the names THAT reads count, so `tmp=$(mktemp)` carries nothing; unclosed: null, every read counts)
        const at = t.index + t[0].length;
        const word = assignmentWord(rest, at) ?? substitutionSpan(rest, at);
        const own = word === null ? null : [...word.matchAll(/\$\{?(\w+)/g)].map((r) => r[1]);
        if (reads.has(t[1]) && (own === null || own.includes(m[1]) || own.includes(t[1]))) out.add(t[1]);
      }
    }
  }
  return out;
}

// $NAME values assigned on the line: `D=x cmd`, a bare `D=x`, `export D=x`, `declare -x D=x`.
// Also fills ctx.keptVars: the same values with every backslash kept as a file name character (toPosix reads it as a
// separator), for the off-Windows reading of a script name (`D='x\a'; bash "$D.sh"` runs x\a.sh).
function collectVars(cmds, ctx) {
  const vars = {};
  const kept = {};
  const SKIP = new Set(['HOME', 'USER', 'LOGNAME', 'USERPROFILE', 'USERNAME']); // these always mean the real ones
  const bs = freeMark([ctx.homePosix ?? '', ctx.user ?? '', ...cmds.flatMap((c) => [...Object.values(c.env ?? {}), ...(c.argv ?? [])])].join(''));
  // Why: `declare -l D` / `-u` change the case of what D is given (also of the value it already holds); width and integer attributes (-L -R -Z -i -n) change it in
  // ways not worked out: such a name keeps the text as written, but is listed in ctx.unknownVars (a script or a writer it picks is refused)
  const attrs = new Map();
  const unknown = new Set();
  // Why (#56, Codex review of 8b86e2b): `F=settings.json; printf x > ~/.claude/$F; for F in safe; do :; done` judged the write with the loop's word (the last
  // value). A name a loop reading sets that the line also gives another value holds one of them where it is used: it is only known at run time (ctx.unknownVars).
  // (Two plain assignments still keep the last value, as on main: `if …; then out=$3; else out=$dir/x; fi; … > "$out"` is common; issue: judge each value.)
  const given = new Map();
  // Why (#76): a name the line gives more than one value is judged once per value (assignReadings): ctx.assignPins pins every plain assignment of it to the one raw value of this reading,
  // or is null when there are too many readings: such a name is only known at run time. (A loop word is not a plain assignment: loopPins.)
  const aPins = ctx.assignPins;
  const raws = new Map();
  const set = (k, v, loop = false) => {
    if (SKIP.has(k)) return;
    if (!loop) {
      raws.set(k, (raws.get(k) ?? new Set()).add(String(v)));
      if (aPins?.has(k)) v = aPins.get(k);
      if (workingNames.has(k)) return;
    }
    const was = given.get(k);
    if (was && was.v !== String(v) && (loop || was.loop)) unknown.add(k);
    given.set(k, { v: String(v), loop: loop || was?.loop === true });
    const t = attrs.get(k) ?? null;
    vars[k] = applyTransform(expandHomeRefs(substVars(toPosix(String(v)).replace(USER_RE, ctx.user), vars, ctx.budget), ctx.homePosix), t);
    kept[k] = applyTransform(expandHomeRefs(substVars(toPosix(String(v).replace(/\\/g, bs)).replace(USER_RE, ctx.user), kept, ctx.budget), ctx.homePosix).split(bs).join('\\'), t);
  };
  const pins = ctx.loopPins; // (see loopReadings: the word each loop variable holds in this reading, or null: every one is only known at run time)
  // #746 D: a loop name with one working loop (loopEpochName): its plain assignments are in inert stretches, so only the loop's pin is its value
  const workingNames = new Set();
  if (typeof ctx.ghLine === 'string') for (const c of cmds) if (c.argv[0] === 'for' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(c.argv[1] ?? '') && !workingNames.has(c.argv[1]) && loopEpochName(cmds, c.argv[1], ctx.ghLine, { tainted: false })) workingNames.add(c.argv[1]);
  for (const c of cmds) {
    // (#269 R10-F4) A `select NAME` reads its value at run time, and so does a two-word `for NAME` (the parser ends the header there: zsh's `for f (echo FILE) cp x $f` takes its words from the
    // list that follows, not from "$@"): the name is only known at run time wherever it is used (ctx.unknownVars: a writer that uses it is refused)
    // (#269 R11-F2) zsh takes several names per loop (`for a b (LIST)`, `for a b in LIST`: N names take the next N words) and `foreach NAME (LIST)`: EVERY name before `in` (or to the end of the header)
    // is only known at run time, except the single name of a plain `for NAME in LIST` that loopReadings pins
    if (LOOP_HEADS.has(c.argv[0])) {
      // (the first word is always a name, even when it is spelled `in`: `for in (echo FILE) cp x $in`, `for in; do`; the keyword is looked for after it -- #269 scan)
      const inAt = c.argv.indexOf('in', 2);
      // (#269 R12-F2) no identifier filter: zsh accepts a digit name (a positional parameter, `for 1 in LIST` binds $1) and a subscripted one (`a[1]` marks `a`)
      const names = c.argv.slice(1, inAt < 0 ? undefined : inAt).map((w) => w.replace(/\[.*$/s, '') || w);
      if (c.argv[0] === 'for' && inAt === 2 && names.length === 1 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(c.argv[1])) {
        if (pins !== undefined) { if (pins === null || !pins.has(names[0])) unknown.add(names[0]); else if (pins.get(names[0]) !== LOOP_NOT_RUN) set(names[0], pins.get(names[0]), true); }
      } else for (const n of names) unknown.add(n);
    }
    for (const [k, v] of Object.entries(c.env ?? {})) set(k, v);
    // (`set -- ev.sh`: the positional parameters, so `bash $1` is that file)
    if (baseOf(c.argv[0] ?? '') === 'set' && !c.argv.some((a) => /^[-+][A-Za-z]*A/.test(a))) { const w = setPositionals(c.argv); if (w) for (let i = 1; i <= 9; i++) set(String(i), i <= w.length ? w[i - 1] : ''); }
    if (['export', 'declare', 'typeset', 'local', 'readonly', 'integer', 'float'].includes(baseOf(c.argv[0] ?? ''))) {
      const d = declAttrs(c.argv);
      for (const k of d.bare) {
        if (d.transform) { attrs.set(k, d.transform); if (Object.hasOwn(vars, k)) { vars[k] = applyTransform(vars[k], d.transform); kept[k] = applyTransform(kept[k], d.transform); } }
        if (d.unknown) unknown.add(k);
      }
      for (const [k, v] of d.assigns) {
        if (d.transform) attrs.set(k, d.transform);
        if (d.unknown) unknown.add(k);
        set(k, v);
      }
    }
  }
  // (#529: a name a `&>` span assigns holds the assigned value for the commands INSIDE the span in every shell; after it dash may have run the assignment in a child: the value is only known at run time wherever a later command reads it: from the first command past the span end, R1-B5)
  const spanFrom = new Map(); // name -> index of the first command past the span (ctx.spanUnknown: made unknown there, see evaluateBashForFilesFrame)
  for (const [i, c] of cmds.entries()) {
    if (c.maybeBgEnds === undefined) continue;
    const end = Math.min(...c.maybeBgEnds);
    const names = [...Object.keys(c.env ?? {}), ...(['export', 'declare', 'typeset', 'local', 'readonly', 'integer', 'float'].includes(baseOf(c.argv[0] ?? '')) ? declAttrs(c.argv).assigns.map(([k]) => k) : [])];
    for (const k of names) {
      const reads = new RegExp(`\\$\\{?${k.replace(/\W/g, '')}(?![A-Za-z0-9_])`);
      if (cmds.slice(Math.max(end, i) + 1).some((x) => [...x.argv, ...Object.values(x.env ?? {}), ...(x.redirects ?? []).map((r) => r.target ?? '')].some((w) => reads.test(String(w))))) spanFrom.set(k, Math.min(spanFrom.get(k) ?? Infinity, Math.max(end, i) + 1));
    }
  }
  // Why (#74): zsh reads `$B:r` / `$B[1,6]` (an unbraced name and a modifier or subscript) as another word than the one substVars gives (`B=settings.json.x; cp x ~/.claude/$B:r`
  // writes settings.json). A name the line assigns and reads so is only known at run time wherever it is used (ctx.unknownVars: a script or a writer it picks is refused),
  // and so is every name built from it (`F=$B:r; … $F`), to a fixed point.
  for (const k of ctx.zshModified ?? []) if (given.has(k) || Object.hasOwn(ctx.inheritedVars ?? {}, k)) unknown.add(k);
  // Why (#81 t8b): a name whose assignment holds an operator or an array the scan cannot work out (`D=${U@Q}`, `${F:abc}`, a glob it does not follow) may hold any word where it is used: a writer or a redirection that uses it is refused
  // (the "writes through a variable whose value is only known at run time" rule below). The words it CAN work out are read by rawHit / pathHit, which judge each as the path it is.
  // (only a name whose own value is an operator expansion or an array: one built from a command's output (`dir=$(cmd)`) stays as it was, and a name built from another is covered by the closure below)
  for (const [k, ws] of ctx.assigned ?? []) {
    const name = k.replace(/\[\]$/, '');
    const raw = given.get(name)?.v;
    if (k !== '*' && ws.includes(UNKNOWN_WORD) && raw !== undefined && !/\$\(|`/.test(raw) && (raw.startsWith('(') || /\$\{[^}]*[^\w}]/.test(raw))) unknown.add(name);
  }
  // Defensive (mutation check): with more assignments than the scan follows, the target is still judged by rawHit / pathHit on the expanded values (expandRefs) as on main.
  // (#352 R23-F2: a line whose shape the parser cannot follow (cmds.ctlBroken: a bare { or } argument splits the word groups, so `echo { F=x }` reads as an assignment that never runs; a zsh form,
  // a {fd} word) may or may not run what it assigns: every name it gives is only known at run time)
  if (cmds.ctlBroken) for (const k of given.keys()) unknown.add(k);
  if (ctx.assigned?.has('*')) for (const k of given.keys()) unknown.add(k); // (more assignments than the scan follows: every name the line gives is only known at run time)
  if (aPins === null) for (const [k, r] of raws) if (r.size > 1) unknown.add(k);
  // (#1076: with too many readings a name copied from a loop variable would hold the loop's own pin at the use, see assignReadings)
  if (aPins === null) {
    const loopNames = new Set(cmds.filter((c) => c.argv[0] === 'for').map((c) => c.argv[1]));
    // (#1263: a `$name` the raw text keeps in single quotes is a literal, not a read: `token='$name'` copies nothing)
    const lit = typeof ctx.ghLine === 'string' ? (k) => readsOutsideSingleQuotes(ctx.ghLine, k) : () => null;
    for (const [k, r] of raws) if ([...r].some((v) => [...v.matchAll(/\$\{?(\w+)/g)].some((m) => m[1] !== k && loopNames.has(m[1]) && (lit(k)?.has(m[1]) ?? true)))) unknown.add(k);
  }
  // (#1264: a name a loop assigns from its own variable after reading it carries the previous pass's word into the next, see carriedLoopNames)
  if (typeof ctx.ghLine === 'string') for (const k of carriedLoopNames(ctx.ghLine, ctx.budget) ?? given.keys()) if (given.has(k)) unknown.add(k);
  // Why (#76 / #81 t7 and the security follow-up): a name an arithmetic assigns (or appends to) holds a value the text does not give (see arithAssignedNames), whether or not the line gave it one
  // before (`(( n += 7 )); bash s$n.sh`); `dynamic`: any name the line or an outer line gave (and any other, see ctx.unknownAll below)
  for (const k of ctx.arith?.names ?? []) unknown.add(k);
  if (ctx.arith?.dynamic) for (const k of [...given.keys(), ...Object.keys(ctx.inheritedVars ?? {})]) unknown.add(k);
  for (let changed = true; changed;) {
    changed = false;
    for (const [k, g] of given) {
      if (unknown.has(k)) continue;
      // (#1076: a reading pins the name to a value with the names it read already written out: the names it reads are those of its raw values)
      const srcs = [g.v, ...(raws.get(k) ?? [])].flatMap((t) => [...t.matchAll(/\$\{?(\w+)/g)].map((m) => m[1]));
      if (srcs.some((n) => unknown.has(n))) { unknown.add(k); changed = true; continue; }
      // (R2-B1: a name built from a span name is unknown from where its source is, not for the whole line: the writes inside the span use both)
      const from = Math.min(...srcs.map((n) => spanFrom.get(n) ?? Infinity));
      if (from < (spanFrom.get(k) ?? Infinity)) { spanFrom.set(k, from); changed = true; }
    }
  }
  ctx.keptVars = kept;
  ctx.unknownVars = unknown;
  ctx.spanUnknown = spanFrom;
  ctx.declared = { transform: attrs, unknown: new Set(unknown) }; // (attributes stay with the name: a later plain assignment does not clear them)
  return vars;
}

// Why (#76): `F=settings.json; printf x > ~/.claude/$F; F=safe` was judged with F's LAST value. A name the text gives more than one value (a plain `F=v`, `export F=v`, `declare F=v`;
// a loop variable is loopReadings') is judged once per value ("readings"): each reading is the whole text with every assignment of the name taken as that one value, and the text is
// allowed only when every reading is. So a use sees each value the name may hold there, and the harmless `if …; then out=$3; else out="$dir/x"; fi; … > "$out"` stays allowed (both
// values are harmless). Order is not told: a value given only AFTER the last use is judged too, and so is one that a later assignment replaces before the use (stricter, never looser).
// More than MAX_ASSIGN_READINGS readings in all: each such name is only known at run time (a script or a writer it picks is refused).
const MAX_ASSIGN_READINGS = 16;
function assignReadings(command, opts) {
  // (cheap test first, so a text with no name assigned twice, and no loop with a name read in an assignment, is not parsed again. Defence in depth: the `names.length` test below drops the same texts, only after the parse.
  // #1268: a `$` anywhere in the assignment word counts, a quoted blank before it too: `X="x $v"`)
  const seen = new Set();
  let twice = false;
  for (const m of command.matchAll(/(?<![\w$.\/-])([A-Za-z_]\w*)\+?=/g)) { if (seen.has(m[1])) { twice = true; break; } seen.add(m[1]); }
  if (!twice && !(/(?:^|[\s;&|(){])(?:for|foreach)\s/.test(command) && /(?<![\w$.\/-])[A-Za-z_]\w*\+?=(?:[^\s"'$]|"[^"$]*"|'[^'$]*')*(?:\$|"[^"]*\$|'[^']*\$)/.test(command))) return null;
  const cmds = simpleCommands(command, { env: opts.env ?? process.env, drives: drivesOf(opts) });
  const values = new Map();
  const add = (k, v) => { if (!SKIP_READING.has(k)) values.set(k, [...new Set([...(values.get(k) ?? []), String(v)])]); };
  for (const c of cmds) {
    for (const [k, v] of Object.entries(c.env ?? {})) add(k, v);
    if (['export', 'declare', 'typeset', 'local', 'readonly'].includes(baseOf(c.argv[0] ?? ''))) for (const [k, v] of declAttrs(c.argv).assigns) add(k, v);
  }
  // Why (#1076): `F=settings; G=$F; F=.json; cp x <the protected folder>/$G$F` pinned G to the same value of F in every reading, so only the diagonal (`settingssettings`, `.json.json`) was judged
  // and the real `settings.json` was allowed. A name whose value reads a name that holds more than one value (several plain assignments, or the words of a loop variable's loops) is judged with EACH of
  // those values, whatever the pin of the name it reads (`$F` is written out as every value of F): the readings then cover each pair of values the copy and its source can hold at a use.
  // A name read with an operator (`${F%x}`) is left as it was (the pin of F).
  // A single loop is not written out (round 2): loopReadings pins its variable per word, and the copies follow the pin as on main (two copies of a 5-word loop would be 25 readings, a 17-word loop 17).
  // A name with a case attribute is written out with the transform applied (`declare -l j=BUILD; s=$j.sh` runs build.sh, and `p=$j; j=TEST; $p-$j.sh` runs build-test.sh); one with a width or integer
  // attribute is not (its value is not worked out: collectVars lists it, and so every copy of it, as only known at run time).
  const loopWords = new Map();
  const loopCount = new Map();
  // (round 4: the case is applied only for a name with ONE case declaration made before the name is assigned or read anywhere on the line (`touched`); otherwise null: the pin, as on main)
  const attrNames = new Map(); // name -> 'lower' | 'upper' | null (null: an attribute not worked out)
  const touched = new Set();
  for (const c of cmds) {
    const decl = ['export', 'declare', 'typeset', 'local', 'readonly', 'integer', 'float'].includes(baseOf(c.argv[0] ?? ''));
    const d = decl ? declAttrs(c.argv) : null;
    const given = [...Object.keys(c.env ?? {}), ...(d ? [...d.bare, ...d.assigns.map(([n]) => n)] : []), ...(c.argv[0] === 'for' ? [c.argv[1]] : [])];
    if (d && (d.transform || d.unknown)) for (const k of [...d.bare, ...d.assigns.map(([n]) => n)]) attrNames.set(k, d.unknown || touched.has(k) || attrNames.has(k) ? null : d.transform);
    for (const k of given) touched.add(k);
    for (const t of [...Object.values(c.env ?? {}), ...c.argv]) for (const m of String(t).matchAll(/\$\{?(\w+)/g)) touched.add(m[1]);
    if (c.argv[0] !== 'for' || !/^[A-Za-z_]\w*$/.test(c.argv[1] ?? '') || (c.argv.length > 2 && c.argv[2] !== 'in')) continue;
    loopCount.set(c.argv[1], (loopCount.get(c.argv[1]) ?? 0) + 1);
    loopWords.set(c.argv[1], [...new Set([...(loopWords.get(c.argv[1]) ?? []), ...(c.argv[2] === 'in' ? c.argv.slice(3) : ['$@'])])]);
  }
  let vals = values;
  for (let pass = 0; pass < 4; pass++) {
    const prev = vals;
    const many = (n) => {
      const t = attrNames.get(n);
      if (t === null) return null;
      let u = [...(prev.get(n) ?? []), ...((loopCount.get(n) ?? 0) > 1 || prev.has(n) ? loopWords.get(n) ?? [] : [])];
      if (t) { if (u.some((x) => /[$`]/.test(x))) return null; u = u.map((x) => applyTransform(x, t)); } // (a value that reads a name cannot be cased as text: the copy keeps the pin)
      u = [...new Set(u)];
      return u.length > 1 ? u : null;
    };
    const next = new Map();
    for (const [k, rs] of values) {
      const outs = [];
      for (const raw of rs) {
        const ns = [...new Set([...raw.matchAll(/\$(?:\{(\w+)\}|(\w+))/g)].map((m) => m[1] ?? m[2]))].filter((n) => n !== k && many(n) && !new RegExp(`\\$\\{${n}(?![\\w}])`).test(raw));
        let ws = [raw];
        for (const n of ns) {
          const re = new RegExp(`\\$\\{${n}\\}|\\$${n}(?!\\w)`, 'g');
          ws = [...new Set(ws.flatMap((w) => many(n).map((x) => w.replace(re, () => x))))];
          if (ws.length > MAX_ASSIGN_READINGS) return [null];
        }
        outs.push(...ws);
      }
      next.set(k, [...new Set(outs)]);
    }
    vals = next;
    if ([...next].every(([k, v]) => v.length === prev.get(k).length && v.every((x, i) => x === prev.get(k)[i]))) break;
  }
  const names = [...vals.keys()].filter((k) => vals.get(k).length > 1 && /^[A-Za-z_]\w*$/.test(k));
  if (!names.length) return null;
  const total = names.reduce((n, k) => n * vals.get(k).length, 1);
  if (total > MAX_ASSIGN_READINGS) return [null];
  const out = [];
  for (let r = 0; r < total; r++) {
    const pins = new Map();
    let rest = r;
    for (const k of names) { const ws = vals.get(k); pins.set(k, ws[rest % ws.length]); rest = Math.floor(rest / ws.length); }
    out.push(pins);
  }
  return out;
}
const SKIP_READING = new Set(['HOME', 'USER', 'LOGNAME', 'USERPROFILE', 'USERNAME']); // (collectVars never records these)
const KEEPS_GROUP_CD = new Set(['pwsh', 'powershell', 'iex', 'invoke-expression', 'cmd']); // (a `( cd … )` in their text lasts past the parentheses)

const MAX_LINE_DIRS = 32;
const MAX_DIR_WORDS = 200_000; // (listed directories times words on the line, asked only past MAX_LINE_DIRS)
// Why: an absolute target adds one directory (two with the symlink `..` reading), so it cannot multiply and is always kept: only what a relative target is joined to counts against the cap (#1761)
function addLineDir(dirs, d, absolute, ctx) {
  if (dirs.includes(d)) return true;
  if (!absolute) {
    if ((dirs.joined ?? 1) >= MAX_LINE_DIRS) { ctx.dirsFull = true; return false; }
    dirs.joined = (dirs.joined ?? 1) + 1;
  }
  dirs.push(d);
  return true;
}
// Directories the command line may be operating in: the hook's cwd plus every `cd` target (chained ones too).
// cdOnly: the directories a cd / pushd leads to (where the shell can be), without those only a command option names (git -C DIR, tar -C DIR ...)
function collectDirs(cmds, ctx, cdOnly = false) {
  const dirs = [ctx.cwd];
  // Why: a directory past the cap is one the line may be in that no check below reads: the line's directory is unknown from here (unknownCwd), so it is also judged from the protected directories (#1715)
  // Why: `git -C a status; git -C b status` never runs in a/b: a directory only a command's own option names (optionOnly) is not joined to those of the other commands' options (own: this command's),
  // or six of them would fill the list although the shell never moved
  const optionOnly = new Set();
  // Why: a cd in `( … )` / `$( … )` does not move what follows the group: a directory only such cds reach is joined to a relative target only of a command inside all the groups of one of them (#1753)
  const inGroups = new Map(); // directory -> the group ids of each cd that reaches it; a directory not listed here is every command's
  // Why: PowerShell and cmd.exe run a `( cd … )` in the same session, so a line that is theirs, or hands them text, has no groups to go by
  const uncertain = cmds.ctlBroken || cmds.truncated || cmds.dynamic || ctx.shell === 'powershell' || cmds.some((c) => KEEPS_GROUP_CD.has(baseOf(c.argv[0] ?? '')));
  const groupsOf = (c) => (uncertain || c.ctl?.loop || c.ctl?.fn || c.ctl?.trap ? null : c.grp ?? null); // (null: cannot be told, so joined to everything and by everything)
  const keep = (d, own, absolute, at) => {
    if (own) { if (!dirs.includes(d)) optionOnly.add(d); own.add(d); } else optionOnly.delete(d);
    const listed = dirs.includes(d);
    if (!addLineDir(dirs, d, absolute, ctx)) return;
    if (!at?.length) inGroups.delete(d);
    else if (inGroups.has(d)) inGroups.get(d).push(at);
    else if (!listed) inGroups.set(d, [at]);
  };
  const addDir = (c, e, globAt = -1, own = null) => {
    const absolute = isAbs(e);
    const at = groupsOf(c);
    for (const d of absolute ? [ctx.cwd] : [...dirs]) { // (an absolute target reads the same from every directory: once)
      checkDeadline(ctx.budget); // (a relative target after many absolute ones is joined to each of them)
      // (a command a wrapper's script runs, chdir null, may run in the wrapper's own directory: it is joined to those of other commands' options too)
      if (own && c.chdir !== null && optionOnly.has(d) && !own.has(d)) continue;
      if (at && inGroups.has(d) && !inGroups.get(d).some((g) => g.every((id) => at.includes(id)))) continue;
      // (a cd target with glob-looking parts that leads to exactly one existing directory is that directory)
      const nd = (globAt >= 0 && /[*?[(]/.test(e) ? resolveGlobCd(e, [d], ctx, cmds, globAt) : null) ?? (isAbs(e) ? pathsFor().normalize(e) : pathsFor().join(d, e));
      keep(nd, own, absolute, at);
      // Why: `cd -P link/..`, `set -P`, zsh chaselinks: a `..` after a symlink goes to the target's parent, not the link's: that reading is a directory the line may be in too
      if (/(?:^|\/)\.\.(?:\/|$)/.test(e) && !/[*?[(]/.test(e)) {
        let cur = isAbs(e) ? '/' : d;
        for (const seg of e.split('/')) {
          if (seg === '' || seg === '.') continue;
          cur = seg === '..' ? pathsFor().dirname(realResolve(cur, ctx.api)) : pathsFor().join(cur, seg);
        }
        keep(cur, own, absolute, at);
      }
    }
  };
  for (const [ci, c] of cmds.entries()) {
    // commands that run relative to another directory: git -C DIR, tar -C DIR, unzip -d DIR, make -C DIR, cp -t DIR
    const own = new Set();
    if (!cdOnly) for (const b of baseDirsOf(c.argv)) addDir(c, expandRefs(b, ctx), -1, own);
    // (a wrapper's -C DIR / --chdir DIR, `env -C DIR cp x link/state.json`: the parser unwraps `env`, so the directory is on the command, not in its argv)
    if (!cdOnly && typeof c.chdir === 'string') addDir(c, expandRefs(c.chdir, ctx), -1, own);
    const cdName = cdNameOf(c.argv[0]);
    if (!CD_CMDS.has(cdName)) continue;
    let t = cdOperand(c.argv);
    if (!t && (cdName === 'cd' || cdName === 'chdir' || cdName === 'pushd')) t = '~'; // a bare `cd` goes home
    // Why: the Bash parser drops an unquoted backslash, but PowerShell reads it as a separator (`cd C:\Users\u\.claude\plugins`): the raw text is read as well, AFTER any option words (-P, -L, --, -PassThru),
    // and only where a backslash is a separator (the PowerShell tool; a quoted word on win32). R13-B1 / F2: it is a second reading beside the parsed operand, never a replacement (off Windows a backslash
    // escapes the next character, and the parsed operand already has it applied).
    const readings = t ? [t] : [];
    if (c.raw.includes('\\')) {
      const m = /^\s*(?:cd|chdir|pushd|push-location|set-location|sl)\s+(?:(?:\/d|-{1,2}[A-Za-z]*)\s+)*(["']?)([^"';&|\n]+)/i.exec(c.raw);
      if (m && (ctx.shell === 'powershell' || (ctx.platform === 'win32' && m[1] !== '')) && m[2].trim() && !readings.includes(m[2].trim())) readings.push(m[2].trim());
    }
    for (const r of readings) {
      const mc = modelledCd(r, cmds, ci, ctx);
      addDir(c, mc !== null ? mc : expandRefs(r, ctx), mc === null ? ci : -1);
    }
  }
  return dirs;
}

// The directory words of commands whose other arguments are read relative to them.
function baseDirsOf(argv) {
  const name = baseOf(argv[0] ?? '');
  const args = argv.slice(1);
  const out = [];
  const flagValue = (short, long) => {
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--') break;
      if (a === `-${short}` || a === `--${long}`) { if (args[i + 1] !== undefined) out.push(args[i + 1]); i++; }
      else if (a.startsWith(`--${long}=`)) out.push(a.slice(long.length + 3));
      else if (!a.startsWith('--') && a.startsWith(`-${short}`) && a.length > 2) out.push(a.slice(a[2] === '=' ? 3 : 2));
    }
  };
  if (name === 'git') {
    for (let i = 0; i < args.length && args[i].startsWith('-'); i++) {
      if (args[i] === '-C' && args[i + 1] !== undefined) { out.push(args[i + 1]); i++; } else if (args[i] === '-c' || args[i] === '--git-dir' || args[i] === '--work-tree') i++;
    }
  } else if (name === 'tar' || name === 'bsdtar' || name === 'gtar') flagValue('C', 'directory');
  else if (name === 'unzip') flagValue('d', 'directory');
  else if (name === 'make' || name === 'gmake') flagValue('C', 'directory');
  else if (name === 'cp' || name === 'mv' || name === 'install' || name === 'ln') flagValue('t', 'target-directory');
  else if (name === 'rsync') { const pos = args.filter((a) => !a.startsWith('-')); if (pos.length >= 2) out.push(pos[pos.length - 1]); }
  return out;
}

// cp #1873: the folder words an extraction by tar / unzip writes into, in every spelling of the option -> { folders (none given: it writes into the folder it runs in), maybe }; null = it only creates, lists or prints. A mode that
// cannot be told is extraction. `maybe`: an old-style tar bundle with `C` hands the words after it to its value letters in order, and `s`, `W` and `L` take one in bsdtar or GNU tar but not here, so in a bundle with
// one of them each word they may have reached is also judged as a folder of its own (the archive name among them: refused in this rare form where a folder of that name would be).
// Not read: members named with an absolute path (-P), --one-top-level=DIR, a -C that applies only to the members written after it, and other unpackers (cpio, pax, 7z, ditto).
const UNPACKERS = new Set(['tar', 'bsdtar', 'gtar', 'unzip']);
const TAR_ONLY_READS = new Set(['create', 'list', 'append', 'update', 'catenate', 'concatenate', 'diff', 'compare', 'delete', 'test-label', 'help', 'version']);
function unpackFolders(argv) {
  const unzip = baseOf(argv[0] ?? '') === 'unzip';
  const args = argv.slice(1);
  const folderLetter = unzip ? 'd' : 'C';
  const valueLetters = unzip ? 'dPOI' : 'bCfFHIKNTVXg';
  const readLetters = unzip ? 'lvtpczZh' : 'ctrudA';
  const folders = [];
  const maybe = [];
  let past = false; // (unzip, past its archive name: a word there names a member, save `-d DIR`)
  let reads = args.length === 0;
  let extracts = false;
  let prints = false; // (tar `-O`: the members go to standard output and no file is written, as with `unzip -p`)
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (past) {
      const v = a.startsWith('-d') ? a.slice(2) || args[++i] : undefined;
      if (v !== undefined) folders.push(v);
      continue;
    }
    if (a === '--' && !unzip) break; // (to unzip `--` is no end of the options)
    if (a.startsWith('--')) {
      if (unzip) continue;
      const eq = a.indexOf('=');
      const flag = a.slice(2, eq < 0 ? undefined : eq);
      if (flag === 'cd' || (flag.length >= 3 && 'directory'.startsWith(flag))) {
        const v = eq < 0 ? args[++i] : a.slice(eq + 1);
        if (v !== undefined) folders.push(v);
      } else if (flag === 'extract' || flag === 'get') extracts = true;
      else if (flag === 'to-stdout') prints = true;
      else if (TAR_ONLY_READS.has(flag)) reads = true;
      continue;
    }
    const bundle = !unzip && i === 0 && !a.startsWith('-'); // (the old style, `tar xCf DIR a.tar`: the values follow as words, in the letters' order)
    if (!bundle && !a.startsWith('-')) { past = unzip; continue; }
    let taken = 0;
    for (let k = bundle ? 0 : 1; k < a.length; k++) {
      const ch = a[k];
      if (valueLetters.includes(ch)) {
        const glued = bundle ? '' : a.slice(k + 1);
        const v = glued || args[i + 1 + taken++];
        if (ch === folderLetter && v !== undefined) folders.push(v);
        if (!bundle) break; // (the rest of the cluster was the value)
      } else if (readLetters.includes(ch)) reads = true;
      else if (ch === 'x' && !unzip) extracts = true;
      else if (ch === 'O' && !unzip && (bundle || !/[sWL]/.test(a.slice(1, k)))) prints = true; // (after `s`, `W` or `L`, which take a value in bsdtar or GNU tar, it may be part of that value)
    }
    if (bundle && a.includes('C') && /[sWL]/.test(a)) maybe.push(...args.slice(i + 1, i + 1 + taken + a.match(/[sWL]/g).length)); // (#1896: without one the letters' order is certain: `folders` alone)
    i += taken;
  }
  return prints || (reads && !extracts) ? null : { folders, maybe };
}

// ---- prose flags -------------------------------------------------------------------------------------

// A commit message, PR body or test name that quotes a protected path is prose, not a reference. Only for the tools
// that take such flags: `-t` is a message-ish pattern for a test runner but a directory for cp / mv / install / tar.
const PROSE_FLAGS = {
  git: { short: 'm', long: ['message', 'grep'] },
  gh: { short: 'bt', long: ['body', 'title', 'notes', 'message', 'description'] },
};
const TEST_RUNNERS = new Set(['vitest', 'jest', 'mocha', 'pytest', 'ava', 'tap', 'playwright', 'cypress', 'npm', 'pnpm', 'yarn', 'bun', 'node', 'deno']);
const TEST_FLAGS = { short: 't', long: ['grep', 'testNamePattern', 'test-name-pattern', 'title'] };

// The words of `argv` that are the value of a prose flag: { values: [text], drop: Set(index of words to ignore) }.
function proseWords(argv) {
  const name = baseOf(argv[0] ?? '');
  const spec = (Object.hasOwn(PROSE_FLAGS, name) ? PROSE_FLAGS[name] : undefined) ?? (TEST_RUNNERS.has(name) ? TEST_FLAGS : null); // (hasOwn: `constructor -c x` is a typed word, #1562)
  const out = { values: [], drop: new Set() };
  if (!spec) return out;
  const isShort = (a) => a.length >= 2 && a[0] === '-' && a[1] !== '-' && spec.short.includes(a[1]);
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { if (spec === TEST_FLAGS) continue; break; } // after `--` a test runner still takes its own flags; for git it is paths
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const flag = a.slice(2, eq < 0 ? undefined : eq);
      if (!spec.long.includes(flag)) continue;
      if (eq >= 0) { out.values.push(a.slice(eq + 1)); out.drop.add(i); } else if (argv[i + 1] !== undefined) { out.values.push(argv[i + 1]); out.drop.add(i + 1); i++; }
    } else if (isShort(a)) {
      // -m TEXT, -mTEXT, and a cluster ending in the flag (-am TEXT)
      const k = [...a.slice(1)].findIndex((ch) => spec.short.includes(ch));
      const rest = a.slice(k + 2);
      if (rest) { out.values.push(rest.replace(/^=/, '')); out.drop.add(i); } else if (argv[i + 1] !== undefined) { out.values.push(argv[i + 1]); out.drop.add(i + 1); i++; }
    } else if (/^-[A-Za-z]+$/.test(a) && name === 'git') {
      // a cluster like -am: the message flag is its last letter
      if (a.endsWith('m') && argv[i + 1] !== undefined) { out.values.push(argv[i + 1]); out.drop.add(i + 1); i++; }
    }
  }
  return out;
}

const maskProse = (text, values) => values.reduce((t, v) => (v.length >= 2 ? t.split(v).join(' ') : t), String(text));

// ---- Bash: rule 3 and 4 helpers ------------------------------------------------------------------

const PIPELINE_BIN_NAMES = new Set(['pipeline.mjs', 'pipeline']);

// ---- installers: found by text ---------------------------------------------------------------------
// Any command whose text names install.mjs / install.sh / install.ps1 as a word is denied when the directory it runs in,
// or the path it names, is inside a claude-pipeline checkout (a dir holding pipeline/hooks/guard-files.mjs), unless every
// command naming it only reads it, or the whole line is plain readers (lineOnlyReads). This also catches `cat install.sh | bash` and `node -e "import('./install.mjs')"`.
const INSTALLER_WORD = /(?:^|[\s/\\'"(])install\.(?:mjs|sh|ps1)\b/;
const INSTALLER_PATH = /((?:[^\s'"=;&|()]*\/)?)install\.(?:mjs|sh|ps1)\b/g;
const INSTALLER_FILE = /^(?:\.\/)?(?:.*\/)?install\.(?:mjs|sh|ps1)$/;
const NAMING_SAFE = new Set(['cat', 'head', 'tail', 'less', 'more', 'bat', 'grep', 'rg', 'wc', 'file', 'stat', 'ls', 'diff', 'cmp', 'shellcheck', 'shasum', 'sha256sum', 'sha1sum', 'md5sum', 'md5', 'chmod']);
const GIT_NAMING_SAFE = new Set(['log', 'diff', 'show', 'status', 'add', 'blame', 'ls-files']);
const STDIN_RUNNERS = new Set(['node', 'nodejs', 'deno', 'bun', 'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'csh', 'tcsh', 'pwsh', 'powershell', 'cmd', 'python', 'python3', 'ruby', 'perl', 'php', 'source', '.', 'eval']);

function checkoutRootOf(dir, ctx) {
  let d = dir;
  for (let i = 0; i < 64; i++) {
    checkDeadline(ctx.budget); // (#1033: one lookup per level, for every directory the line has been in)
    if (ctx.api.existsSync(pathsFor().join(d, 'pipeline/hooks/guard-files.mjs'))) return d;
    const p = pathsFor().dirname(d);
    if (p === d) return null;
    d = p;
  }
  return null;
}

// `node install.mjs --check` (or `./install.sh --check`) exactly, or a command that only reads the file.
function installerNamingIsSafe(c) {
  // backslashes are lost from argv (C:\\x\\install.mjs), so a Windows-style command is read from its raw words
  const a = c.raw.includes('\\') ? c.raw.trim().split(/\s+/).map((w) => w.replace(/^["']|["']$/g, '')) : c.argv;
  if (!a.length) return true;
  const name = baseOf(a[0]);
  const isInst = (w) => typeof w === 'string' && INSTALLER_FILE.test(toPosix(w));
  if ((a.length === 2 && isInst(a[0]) && a[1] === '--check') || (a.length === 3 && (name === 'node' || name === 'nodejs') && isInst(a[1]) && a[2] === '--check')) return true;
  if (name === 'git') return gitReadOnly(a.slice(1)) || (() => { const x = a.slice(1).find((w) => !w.startsWith('-')); return GIT_NAMING_SAFE.has(x); })();
  return NAMING_SAFE.has(name);
}

// #1961 / #1962: a line that only searches and prints, though a command naming the installer is not one of the above (`git grep … install.mjs`, a print-only `sed`, `gh search`). A closed list, judged for the whole
// LINE: every command is one of these readers, spelled as a bare name, and every option of it is listed (an unknown or abbreviated one is not). Not `isReadOnly`: it takes pagers (`less -o FILE`) and redirects, which
// can write the installer under another name (a hard link).
// `flags`: short letters without a value; `takes`: short letters with one (glued, or the next word); `long`: long options (`name=` takes a value, `name?` may have one glued); `digits`: `-20`.
const GIT_GREP_OPTIONS = { flags: 'nihHIawvEGFPlLzocqrpW', takes: 'eABCm', digits: true, long: 'line-number column ignore-case text word-regexp invert-match full-name extended-regexp basic-regexp fixed-strings perl-regexp files-with-matches name-only files-without-match null only-matching count quiet all-match and or not recursive no-recursive show-function function-context heading break color? no-color cached untracked no-index exclude-standard no-exclude-standard recurse-submodules max-count= max-depth= after-context= before-context= context= threads=' };
const GH_NAMED_READS = { search: ['code', 'issues', 'prs', 'commits', 'repos'], pr: ['view', 'list', 'diff'], issue: ['view', 'list'] };
const GH_READ_OPTIONS = { flags: 'cd', takes: 'RqtLsASBHlam', long: 'comments draft name-only patch color= json= jq= template= repo= limit= state= author= assignee= label= base= head= search= milestone= mention= app= owner= language= extension= filename= match= size= sort= order=' };
const GREP_READ_OPTIONS = { flags: 'nivwxclLhHoqsEFGPrRIazb', takes: 'eABCm', digits: true, long: 'line-number ignore-case invert-match word-regexp line-regexp count files-with-matches files-without-match no-filename with-filename only-matching quiet silent no-messages extended-regexp fixed-strings basic-regexp perl-regexp recursive dereference-recursive text byte-offset null line-buffered color? colour? regexp= include= exclude= exclude-dir= max-count= after-context= before-context= context=' };
const HEAD_TAIL_LONG = 'lines= bytes= quiet verbose';
const PLAIN_READERS = {
  grep: GREP_READ_OPTIONS, egrep: GREP_READ_OPTIONS, fgrep: GREP_READ_OPTIONS,
  cat: { flags: 'nbsetvETA', long: 'number number-nonblank squeeze-blank show-all show-ends show-tabs show-nonprinting' },
  head: { flags: 'qv', takes: 'nc', digits: true, long: HEAD_TAIL_LONG },
  tail: { flags: 'qvr', takes: 'nc', digits: true, long: HEAD_TAIL_LONG },
  wc: { flags: 'lwcmL', long: 'lines words bytes chars max-line-length' },
  cut: { flags: 'snzw', takes: 'dfcb', long: 'delimiter= fields= characters= bytes= only-delimited complement output-delimiter= zero-terminated' },
  tr: { flags: 'dscCut', long: 'delete squeeze-repeats complement truncate-set1' },
  nl: { flags: 'p', takes: 'bdfhilnsvw', long: 'body-numbering= number-format= number-width= number-separator= starting-line-number= line-increment= no-renumber' },
  column: { flags: 'tx', takes: 'sco', long: 'table separator= output-separator= columns=' },
  sort: { flags: 'bdfghiMnRruVcCmsz', takes: 'ktS', long: 'reverse numeric-sort general-numeric-sort human-numeric-sort month-sort version-sort random-sort unique ignore-case ignore-leading-blanks dictionary-order ignore-nonprinting stable check merge zero-terminated key= field-separator= buffer-size=' }, // (no -o, -T, --compress-program, --files0-from)
  uniq: { flags: 'cduiDz', takes: 'fsw', long: 'count repeated unique ignore-case all-repeated? skip-fields= skip-chars= check-chars=' },
  ls: { flags: 'laA1htrSRdFGpnisucfLHOeTkmogqxCbB@', long: 'all almost-all human-readable reverse recursive directory classify inode size group-directories-first color?' },
};
const SED_PRINT_PART = String.raw`(?:(?:\d+|\$)(?:,(?:\d+|\$))?|/(?:[^/\\\n\[]|\\.)*/)?p`; // (no `[` in a /regex/: BSD and GNU sed disagree where `[/]` ends it)
const SED_PRINT_ONLY = new RegExp(`^${SED_PRINT_PART}(?:[ \\t]*;[ \\t]*${SED_PRINT_PART})*$`);

// the operands of `words` when every option among them is listed, else null. A value in the next word never starts with `-`, so an option whose arity is wrong here hides no other. `--` ends the options:
// every word after it is an operand (`uniq -- -f FILE` writes FILE).
function listedOperands(words, { flags = '', takes = '', long = '', digits = false }) {
  const longs = long.split(' ');
  const isValue = (v) => v !== undefined && (v === '-' || !v.startsWith('-'));
  const operands = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w === '--') return [...operands, ...words.slice(i + 1)];
    if (w === '-' || !w.startsWith('-')) { operands.push(w); continue; }
    if (w.startsWith('--')) {
      const eq = w.indexOf('=');
      const name = w.slice(2, eq < 0 ? undefined : eq);
      if (eq >= 0) { if (!longs.includes(`${name}=`) && !longs.includes(`${name}?`)) return null; }
      else if (longs.includes(`${name}=`)) { if (!isValue(words[++i])) return null; }
      else if (!longs.includes(name) && !longs.includes(`${name}?`)) return null;
      continue;
    }
    if (digits && /^-\d+$/.test(w)) continue;
    for (let k = 1; k < w.length; k++) {
      if (takes.includes(w[k])) { if (k === w.length - 1 && !isValue(words[++i])) return null; break; }
      if (!flags.includes(w[k])) return null;
    }
  }
  return operands;
}

function isListedReader(c, ctx) {
  const [name, ...args] = c.argv;
  if (name === 'echo') return true;
  if (name === 'true') return !args.length;
  if (name === 'cd') return args.length === 1 && !args[0].startsWith('-');
  if (name === 'git') {
    let i = 0;
    while (args[i] === '-C' || args[i] === '--no-pager') i += args[i] === '-C' ? 2 : 1;
    return args[i] === 'grep' && !toolEnvTouched(c, ctx, GIT_TOOL_ENV) && listedOperands(args.slice(i + 1), GIT_GREP_OPTIONS) !== null;
  }
  if (name === 'sed' || name === 'gsed') {
    // (#1971) The script is the first operand, or every `-e` word (`-e`, `-ne`); with `-e` the operands are files. An operand before the first `-e` is refused: BSD sed reads no option after it and runs it as the script.
    const options = [], scripts = [], operands = [];
    for (let i = 0; i < args.length; i++) {
      const w = args[i];
      if (w === '-' || !w.startsWith('-')) { operands.push(w); continue; }
      options.push(w);
      if (!/^-[nEr]*e$/.test(w)) continue;
      if (!scripts.length && operands.length) return false;
      scripts.push(args[++i]);
    }
    if (!scripts.length) scripts.push(operands.find((w) => w !== '-'));
    return options.every((w) => /^-(?:[nEr]+|[nEr]*e)$/.test(w)) && options.some((w) => w.includes('n')) && scripts.every((s) => s !== undefined && SED_PRINT_ONLY.test(s));
  }
  // (#1972: not ghEnvTouched's text test: lineOnlyReads takes only a line of listed readers with no env, which sets and configures nothing, so `GH_TOKEN` searched for is a word)
  if (name === 'gh') return Object.hasOwn(GH_NAMED_READS, args[0] ?? '') && GH_NAMED_READS[args[0]].includes(args[1]) && !ghEnvNamed(c, ctx) && listedOperands(args.slice(2), GH_READ_OPTIONS) !== null;
  const operands = Object.hasOwn(PLAIN_READERS, name ?? '') ? listedOperands(args, PLAIN_READERS[name]) : null;
  return operands !== null && (name !== 'uniq' || !operands.length); // (uniq's second operand is its output file)
}

function lineOnlyReads(cmds, raw, ctx) {
  if (ctx.shell === 'powershell' || ctx.psHazard || cmds.ctlBroken || raw.includes('\\\n')) return false;
  // What is left when every escape and quoted piece is one letter is the shell's own syntax. A double-quoted piece with a backtick, or a `$` that may start an expansion, is not taken: its quote is left over.
  // The only redirects dropped from it are to /dev/null and onto a descriptor. Only a blank, newline or operator ends the target: JS `\s` also takes NBSP and others the shell keeps in the word.
  const syntax = raw.replace(/\\[\s\S]|'[^']*'|"(?:\\[\s\S]|\$(?=["|)\\ ])|[^"\\$`])*"/g, 'Q')
    .replace(/(?:\d?>>?|&>>?)[ \t]*\/dev\/null(?=[ \t\n;&|]|$)|\d?>&\d(?=[ \t\n;&|]|$)/g, ' ');
  if (/[$`'"<>(){}[*?#]/.test(syntax)) return false; // (expansion, redirect, process substitution, group, function, glob, brace, comment)
  return cmds.every((c) => !c.wrapped && !c.spawn && !c.viaRunner && !c.fanWords && !Object.keys(c.env ?? {}).length && !ctx.shadowed?.has(c) && isListedReader(c, ctx));
}

function scriptsReferenceInstaller(name, scripts, depth, seen) {
  for (const n of [name, `pre${name}`, `post${name}`]) {
    const body = scripts?.[n];
    if (typeof body !== 'string' || seen.has(n)) continue;
    seen.add(n);
    if (INSTALLER_WORD.test(` ${toPosix(body)}`)) return true;
    if (depth < 4) for (const m of body.matchAll(/\b(?:npm|pnpm|yarn)\s+(?:run|run-script)\s+(?:-\S+\s+)*([\w:.-]+)/g)) if (scriptsReferenceInstaller(m[1], scripts, depth + 1, seen)) return true;
  }
  return false;
}

// `ins""tall.mjs`, `'install'.mjs`, `inst\all.sh`: the shell reads them all as install.mjs, so look at the unquoted spelling too.
const namesInstaller = (t) => INSTALLER_WORD.test(` ${t}`) || INSTALLER_WORD.test(` ${t.replace(/['"`\\]/g, '')}`);

// The value a command gets for a variable, as written (undefined: none). One the line does not set comes from the hook's own environment; on Windows its backslashes are separators
function envValueOf(c, n, ctx) {
  if (envUnset(c.env, n) === true) return undefined; // (`env -u NAME` / `env -i`: the command does not get it)
  const inherited = ctx.platform === 'win32' && ctx.env[n] ? toPosix(ctx.env[n]) : ctx.env[n];
  return c.env?.[n] ?? (Object.hasOwn(ctx.vars, n) || ctx.unknownVars.has(n) || ctx.pickUnknown.has(n) || ctx.srcChanged.has(n) ? `$${n}` : inherited);
}

// #1979: the shell opens a redirect's file in the folder it stands in itself: a `git -C DIR` moves git, not the redirect. A narrower reading is taken only for a line whose every command is written on it (no wrapper, no command
// string, no `NAME=value` prefix), in literal words, and is a `cd` / `pushd` to one absolute folder, one of SHELL_STAYS, or a plain git read: these neither move the shell nor run text in it. A closed list: a `source`, a
// function or an alias may move the shell unseen. And main's refusal may be all that stops a command writing in DIR by itself: git takes no `-c`, no alias, no option and no variable (inherited too) that writes or runs.
const SHELL_STAYS = new Set(['cat', 'head', 'tail', 'wc', 'grep', 'diff', 'ls', 'mkdir', 'echo', 'true']);
const GIT_STAYS = new Set(['show', 'log', 'diff', 'status', 'cat-file', 'ls-files', 'ls-tree', 'rev-parse', 'blame']);
const plainGitRead = (args) => {
  let i = 0;
  while (args[i] === '-C' || args[i] === '--no-pager') i += args[i] === '-C' ? 2 : 1;
  return GIT_STAYS.has(args[i]) && !args.slice(i + 1).some((a) => { const o = a.split('=')[0]; return o.length > 2 && ['--output', '--ext-diff', '--textconv'].some((x) => x.startsWith(o)); });
};
const shellStaysFor = ({ argv: [name, ...args], redirects }) => (name === 'cd' || name === 'pushd' ? args.length === 1 && isAbs(args[0]) && !redirects?.length : // (`cd /a 12>f` hands zsh two words)
  name === 'git' ? plainGitRead(args) : SHELL_STAYS.has(name));
const shellFolderKnown = (cmds, ctx) => ctx.dirsFull !== true && ctx.shell !== 'powershell' && !ctx.psHazard && !cmds.ctlBroken && !cmds.truncated && !cmds.dynamic && cmds.every((c) => (c.depth ?? 0) === 0 && !c.inWrapperScript
  && c.chdir === undefined && !c.wrapped && !c.spawn && !c.viaRunner && !c.fanWords && !ctx.shadowed?.has(c) && !Object.keys(c.env ?? {}).length && c.argv.every((w) => c.litWords?.has(w))
  && !(c.redirects ?? []).some((r) => /[($`]/.test(r.target ?? '')) && shellStaysFor(c) && (c.argv[0] !== 'git' || !toolEnvTouched(c, ctx, GIT_TOOL_ENV))); // (a target made at run time; `> *(e:…:)` runs code in this shell)

function findInstaller(cmds, raw, dirs, cwdDirs, ctx, opts) {
  const text = expandRefs(raw, ctx);
  const msg = (what) => `${what} installs the pipeline into ~/.claude; only the owner may run it, from a terminal or with PIPELINE_ADMIN=1 (node install.mjs --check and reading the file are allowed)`;

  // npm run <script> where the script body runs the installer
  const roots = dirs.map((d) => checkoutRootOf(d, ctx)).filter(Boolean);
  if (roots.length) {
    for (const c of cmds) {
      const n = baseOf(c.argv[0] ?? '');
      if (!['npm', 'pnpm', 'yarn'].includes(n)) continue;
      const k = c.argv.findIndex((w, i) => i > 0 && !w.startsWith('-'));
      if (k < 0 || !['run', 'run-script'].includes(c.argv[k])) continue;
      const script = c.argv.slice(k + 1).find((w) => !w.startsWith('-'));
      if (!script) continue;
      for (const r of unique(roots)) {
        let scripts;
        countScript(ctx.budget); // a file read like any other, so it is counted
        try {
          const read = opts.readFile ?? ((p) => fs.readFileSync(p, 'utf8'));
          scripts = JSON.parse(read(pathsFor().join(r, 'package.json'))).scripts ?? {};
        } catch {
          if (opts._writesOnly === true) continue; // (a rerun that only assumes the directory: an unreadable package.json there says nothing about the real one)
          return `${n} run ${script} runs in a claude-pipeline checkout whose package.json cannot be read, so it cannot be shown not to run the installer`;
        }
        if (scriptsReferenceInstaller(script, scripts, 0, new Set())) return msg(`${n} run ${script}, whose script runs the installer, which`);
      }
    }
  }

  // A write INTO a checkout's installer, read from the parsed targets so that no spelling of the operator hides it (`>install.mjs`): the shell empties the file before any reader runs. In any case: macOS and Windows open the same file.
  const installerTarget = new RegExp(INSTALLER_FILE.source, 'i');
  // (every target is resolved before its name is read: a link may carry any name, and the shell follows it; a path is resolved once per line)
  const landed = new Map();
  const landsOnInstaller = (t, d) => {
    const key = isAbs(t) ? t : `${d}/${t}`;
    let hit = landed.get(key);
    if (hit === undefined) {
      checkDeadline(ctx.budget);
      const at = { ...ctx, cwd: d };
      const lexical = lexicalTarget(t, at);
      hit = unique([lexical, realResolve(lexical, ctx.api, 0, ctx.budget), ...physicalTargets(t, at)])
        .some((p) => installerTarget.test(p) && checkoutRootOf(pathsFor().dirname(p), ctx) !== null);
      landed.set(key, hit);
    }
    return hit;
  };
  const shellOnly = opts._unknownCwd !== true && shellFolderKnown(cmds, ctx) ? cwdDirs : dirs; // (#1979: for a plain redirect; a wrapper's own file is opened by its program)
  for (const [i, c] of cmds.entries()) {
    for (const r of writeTargetsOf(c, cmds[i + 1])) {
      if (!fileTarget(r)) continue;
      const t = expandRefs(r.target, ctx);
      const cd = typeof r.chdir === 'string' ? expandRefs(r.chdir, ctx) : r.chdir; // (a wrapper that changed the directory writes from there; null or run-time: it cannot be told)
      const from = cd === undefined ? (r.kind === 'redirect' ? shellOnly : dirs) : dirs.map((d) => (isAbs(cd ?? '') ? cd : pathsFor().join(d, cd ?? '.')));
      const unknown = ctx.dirsFull === true || cd === null || /[$`]/.test(cd ?? '');
      if ((installerTarget.test(t) && !isAbs(t) && unknown) || from.some((d) => landsOnInstaller(t, d))) return 'a redirect or output file on this line would overwrite the pipeline installer (install.mjs / install.sh / install.ps1); send the output to another file';
    }
  }

  // #1995: git writes a file itself: `--output F` / `--output=F`, and for `archive` also `-o F` / `-oF`. Judged like a redirect to F, from the folder -C moves to (several add up). Words after a lone `--` are pathspecs
  // (unless the option before it may take it as its value: archive, log, show, format-patch and diff --no-index do so). No shortened `--output` writes (tried with git 2.39 and 2.56). The words are read as written and with variables filled in and split.
  const GLOBAL_VALUE = /^(?:-C|-c|--(?:git-dir|work-tree|namespace|config-env|super-prefix|attr-source|shallow-file))$/; // (git stops at a global option it does not know)
  const mayTakeNext = (w) => GLOBAL_VALUE.test(w) || /[$`]/.test(w);
  // (any option written without `=` may take the next word. One only known at run time counts before the subcommand: every word up to there is an option, one only known at run time, or the value of such a word)
  const isValue = (argv, i) => /(?:^|\s)-[^=\s]*$/.test(expandRefs(argv[i - 1], ctx)) || (mayTakeNext(argv[i - 1]) && argv.slice(1, i).every((w, k) => /^-|[$`]/.test(w) || (k > 0 && mayTakeNext(argv[k]))));
  for (const c of cmds) {
    if (!c.argv.length || (baseOf(c.argv[0]) !== 'git' && !/[$`]/.test(c.argv[0])) || !c.argv.some((w) => /^-o|^--output|\$/.test(w))) continue;
    const cut = c.argv.findIndex((w, i) => w === '--' && !isValue(c.argv, i));
    const own = cut < 0 ? c.argv : c.argv.slice(0, cut);
    const filled = own.map((w) => expandRefs(w, ctx));
    for (const words of [filled, filled.flatMap((e, i) => (e === own[i] ? [e] : e.split(/[ \t\n]+/).filter(Boolean)))]) {
      if (baseOf(words[0] ?? '') !== 'git') continue;
      let from = dirs;
      let unknown = ctx.dirsFull === true;
      const move = (to) => {
        const blind = to === null || /[$`*?[{]/.test(to);
        if (to !== null && isAbs(to)) { from = [to]; unknown = blind; } else { from = from.map((d) => pathsFor().join(d, to || '.')); unknown ||= blind; }
      };
      if (c.chdir !== undefined) move(typeof c.chdir === 'string' ? expandRefs(c.chdir, ctx) : null);
      const trees = [envValueOf(c, 'GIT_WORK_TREE', ctx)].filter(Boolean).map((v) => expandRefs(v, ctx));
      let gitDir = envValueOf(c, 'GIT_DIR', ctx);
      let i = 1;
      for (; i < words.length && words[i].startsWith('-'); i++) {
        if (words[i].startsWith('--work-tree=')) trees.push(words[i].slice(12));
        else if (words[i].startsWith('--git-dir=')) gitDir = words[i].slice(10);
        else if (GLOBAL_VALUE.test(words[i])) {
          i++;
          if (words[i - 1] === '-C') move(words[i] ?? ''); else if (words[i - 1] === '--work-tree') trees.push(words[i] ?? ''); else if (words[i - 1] === '--git-dir') gitDir = words[i] ?? '';
        }
      }
      const archive = /^archive$|[$`]/.test(words[i] ?? '');
      const outputs = [];
      for (let k = i + 1; k < words.length; k++) {
        const w = words[k];
        const t = w === '--output' || (archive && w === '-o') ? words[k + 1] : w.startsWith('--output=') ? w.slice(9) : archive && /^-o./.test(w) ? w.slice(2) : undefined;
        if (t) outputs.push(t);
      }
      if (!outputs.length || words[i] === 'grep') continue; // (git grep writes no file: its -o and the words it looks for are no output option)
      // (diff-files and stash show move into a named work tree before they open the file, the others do not: both folders are judged)
      const [folder, blind] = [from, unknown];
      const judged = [...folder];
      let anywhere = blind;
      for (const tree of trees) { [from, unknown] = [folder, blind]; move(tree); judged.push(...from); anywhere ||= unknown; }
      // (with no work tree named, the repository's own config may name one, as for git rm: core.worktree)
      if (!trees.length && gitDir !== undefined) {
        const at = expandRefs(gitDir, ctx);
        anywhere ||= /[$`*?[{]/.test(at) || folder.some((d) => mayMoveRoot(gitDirConfigs(pointedFrom(d, at), true, ctx)));
      } else if (!trees.length) {
        for (const d of folder) { const named = configWorkTrees(d, ctx); if (named === null) anywhere = true; else judged.push(...named); }
      }
      [from, unknown] = [judged, anywhere];
      if (/[$`]/.test(words[i] ?? '') && words.some((w, k) => k > i && /^(?:-C$|--work-tree(?:=|$))/.test(w))) unknown = true; // (a run-time word may be a global option with a -C or --work-tree behind it)
      for (const t of outputs) {
        if ((installerTarget.test(t) && !isAbs(t) && unknown) || from.some((d) => landsOnInstaller(t, d))) return 'git\'s own output file on this line would overwrite the pipeline installer (install.mjs / install.sh / install.ps1); send the output to another file';
      }
    }
  }

  if (!namesInstaller(text) && !namesInstaller(raw)) return null;
  // is the cwd (or a cd target) inside a checkout, or does a named installer path resolve into one?
  let inCheckout = roots.length > 0;
  if (!inCheckout) {
    for (const m of (` ${text.replace(/['"`\\]/g, '')}`).matchAll(INSTALLER_PATH)) {
      const p = m[1] ?? '';
      const bases = isAbs(p) ? [''] : dirs;
      for (const d of bases) if (checkoutRootOf(isAbs(p) ? pathsFor().normalize(p || '/') : pathsFor().join(d, p || '.'), ctx)) inCheckout = true;
    }
  }
  // Why: with a full directory list the folder a relative installer path is read from cannot be told: it is judged as a checkout (#1761)
  const unfollowed = !inCheckout && ctx.dirsFull === true && [...(` ${text.replace(/['"`\\]/g, '')}`).matchAll(INSTALLER_PATH)].some((x) => !isAbs(x[1] ?? ''));
  if (!inCheckout && !unfollowed) return null;
  const refuse = (what) => (unfollowed ? `${msg(what)}; this line moves through more directories than the guard follows (${MAX_LINE_DIRS}), so the folder a relative installer path is read from cannot be told: use one absolute cd` : msg(what));
  if (cmds.truncated || cmds.dynamic) return refuse('a command line too complex to check that names the installer, which');
  const naming = cmds.filter((c) => namesInstaller(expandRefs(c.raw, ctx)) || namesInstaller(c.raw));
  const unsafe = naming.find((c) => !installerNamingIsSafe(c));
  if (unsafe && !lineOnlyReads(cmds, raw, ctx)) return refuse(`${unsafe.argv.length ? baseOf(unsafe.argv[0]) : 'a command'} naming the installer`);
  if (!naming.length) return refuse('a command naming the installer'); // inside a heredoc or program text the parser cut up
  // something that reads the script from a pipe: cat install.sh | bash
  const feeder = cmds.find((c) => c.argv.length && !naming.includes(c) && ((STDIN_RUNNERS.has(baseOf(c.argv[0])) && !c.argv.slice(1).some((w) => !w.startsWith('-'))) || FAN_OUT_RE.test(c.raw)));
  if (feeder) return refuse(`piping the installer into ${baseOf(feeder.argv[0])}, which`);
  return null;
}

const PROTECT_APPLY_RAW = /\bpipeline(?:\.mjs)?["']?\s[^;&|\n]*\bprotect\b[^;&|\n]*--apply\b/i;

// #262: `pipeline db-refs set|remove|server …` edits the registry that decides which databases count as live: an agent line running anything of it but `show` is refused
// (the command also refuses itself inside Claude Code; this is the same rule at the guard, so the refusal comes before the run).
const DB_REFS_RAW = /\bpipeline(?:\.mjs)?["']?\s[^;&|\n]*\bdb-refs\b(?!\s+show\b)/i;

// #649 (guard false refusal): the CLI prints usage and exits WITHOUT running the command when the words after the command name, before any `--`, include an exact `--help` or `-h` (pipeline/bin/pipeline.mjs). That
// is no write, but only on a strictly plain line, so that the word the CLI sees is the word read here: no quote, expansion, brace, redirect, pipe, `;`, `=`, glob or comment, and no `&` but one leading `cd DIR && `;
// one command (`node PIPELINE.mjs` or the bare binary), `db-refs` right after it, ONE `db-refs` word in that command's own words (a leading `cd db-refs` operand is not counted), and the flag before any `--`. Every other line is judged as before.
const DB_REFS_HELP_BAIL = /[$`\\'"{}()<>|;=#*?[\]]/;
function isDbRefsHelpOnly(cmds, raw) {
  if (DB_REFS_HELP_BAIL.test(raw) || cmds.truncated || cmds.dynamic || cmds.ctlBroken) return false;
  const body = raw.replace(/^\s*cd\s+[\w./~-]+\s+&&\s+/, '');
  if (body.includes('&')) return false;
  if (cmds.some((c) => c.wrapped === true || c.spawn === true || c.fanWords || c.viaRunner || (c.depth ?? 0) > 0)) return false; // (an xargs / parallel / env / sudo / timeout / nohup / npx word, a group or a child: the words the parser unwraps are not the words the CLI is handed)
  const last = cmds[cmds.length - 1];
  if (!last || cmds.length !== (body === raw ? 1 : 2) || (cmds.length === 2 && (cmds[0].argv.length !== 2 || cmds[0].argv[0] !== 'cd'))) return false;
  if (last.argv.filter((w) => w === 'db-refs').length !== 1) return false; // (the pipeline command's own exact words: the `cd DIR` operand, e.g. a directory named `db-refs`, is no second subcommand)
  const i = last.argv.findIndex((a) => PIPELINE_BIN_NAMES.has(baseOf(a)));
  if (i !== (last.argv[0] === 'node' ? 1 : 0)) return false;
  const rest = last.argv.slice(i + 1);
  if (rest[0] !== 'db-refs') return false;
  const own = rest.includes('--') ? rest.slice(0, rest.indexOf('--')) : rest;
  return own.slice(1).some((w) => w === '--help' || w === '-h');
}

function findDbRefsWrite(cmds, raw) {
  if (isDbRefsHelpOnly(cmds, raw)) return false;
  const feeds = feedsShell(cmds);
  for (const c of cmds) {
    if (envRunsHit(c, DB_REFS_RAW)) return true;
    if (editorHeredocHit(cmds, c, raw, DB_REFS_RAW)) return true;
    const read = outputRead(cmds, c, raw);
    if (!feeds && !read && namesOnlyLine(c.argv)) continue;
    const i = c.argv.findIndex((a) => PIPELINE_BIN_NAMES.has(baseOf(a)));
    if (i >= 0) {
      const rest = c.argv.slice(i + 1);
      const at = rest.indexOf('db-refs');
      if (at >= 0 && rest[at + 1] !== 'show') return true;
    }
    if ((i < 0 && c.raw.includes('\\') && DB_REFS_RAW.test(toPosix(c.raw))) || wordRuns(c, DB_REFS_RAW, read, heredocBodies(cmds, raw), feedsFrom(cmds, c, feeds, raw))) return true;
  }
  return !!cmds.truncated && DB_REFS_RAW.test(toPosix(raw));
}

// R1-B4: `pipeline live-db apply` spends the owner's go for the session named in its environment; a subagent inherits that session id, so the guard refuses the command from a subagent's call (opts.subagent, set by
// the hook from agent_id / the transcript path); only the main session runs it. A child process that is not a Claude call is the documented residual.
const LIVE_DB_APPLY_RAW = /\bpipeline(?:\.mjs)?["']?\s[^;&|\n]*\blive-db\b[^;&|\n]*\bapply\b/i;

// #1217: a command whose head is known to start no other program (the NON_RUNNERS idea) only names `pipeline` as an argument: `rg -e pipeline -e 'live-db\s+apply' docs`. `git` counts only for a read-only
// subcommand (GIT_READ_ONLY, plus grep) or a message-taking one (commit, tag, notes: #1283) after the global options that only move, quiet or set pathspec / lock handling (`-C dir`, `--no-pager`, `--literal-pathspecs` …: #1280); `-c` / `--config-env` before it disqualify, except a `-c` whose key is inert (#1297: GIT_INERT_CONFIG).
// `gh search|pr|issue` count too (#1267, #1283: they never run a word given to them; `gh api`, `gh extension` and the rest keep the any-word match). Any other head may launch the CLI (`mise exec --`, `gtimeout 600 node …`, `node --env-file-if-exists .env …/pipeline.mjs`), so it keeps the any-word match.
// git's value-less global options that change nothing about which program runs (git spells them in full, never abbreviated); the live-db guard's own gitReadSub stays fail-closed on anything but -C / --no-pager
const GIT_INERT_GLOBALS = new Set(['--no-pager', '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs', '--no-optional-locks', '--no-replace-objects']);
// #1297 #1314 #1324: a `-c <key>` whose key can never make git run a program (colour, quote-path and advice settings) is no reason to read the line as option-led; the allow-list fails closed (alias.*, core.pager / editor / sshCommand / fsmonitor / hooksPath, pager.*,
// diff.external, include*, sequence.editor, credential.helper, gpg.program, filter.* … all stay), and only the separate-word `-c <key>[=<value>]` form counts (`--config-env`, a glued `-cfoo` stay as before)
const GIT_INERT_CONFIG = /^(?:color(?:\.[A-Za-z0-9-]+){1,2}|core\.quotepath|advice\.[A-Za-z0-9-]+)$/i;
// (only gitSub / namesOnly strip it: a `-c` before an alias name still hands the trailing words and the stdin text to the alias shell, so gitRunsWord / gitJoinsWords stay fail-closed on any `-c`, R1-B1 R1-B3; gitJoinsWords reads past an inert one only before a builtin and only when no shell on the line reads the others' output, #1337)
const GIT_VALUE_GLOBALS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);
// argv with every inert `-c <key>` pair of the leading global-option run removed; a value-taking global is stepped over with its value word, so a value is never read as an option
const withoutInertConfig = (argv) => {
  const out = [argv[0]];
  let i = 1;
  for (; i < argv.length && argv[i].startsWith('-'); i += 1) {
    const a = argv[i];
    if (a === '-c' && i + 1 < argv.length && GIT_INERT_CONFIG.test(argv[i + 1].split('=')[0])) i += 1;
    else {
      out.push(a);
      if (GIT_VALUE_GLOBALS.has(a) && i + 1 < argv.length) out.push(argv[++i]);
    }
  }
  return out.concat(argv.slice(i));
};
const gitSub = (argv) => {
  argv = withoutInertConfig(argv);
  let i = 1;
  while (argv[i] === '-C' || GIT_INERT_GLOBALS.has(argv[i])) i += argv[i] === '-C' ? 2 : 1;
  return argv[i];
};
// (a git read carrying an option that runs a program, `grep -O…` / `--open-files-in-pager`, `--ext-diff`, `--textconv`, is no names-only form: the live-db guard's gitRunsProgram; `--output` / `-o` only write a file or print matches, like a `>` redirect, so they stay allowed, #1309 #1300)
const namesOnly = (argv) => {
  const n = baseOf(argv[0] ?? '');
  if (n === 'gh') return ['search', 'pr', 'issue'].includes(argv[1]);
  if (n !== 'git') return NON_RUNNERS.has(n);
  const sub = gitSub(argv);
  return (GIT_READ_ONLY.has(sub) || sub === 'grep' || sub === 'commit' || sub === 'tag' || sub === 'notes' || sub === 'stash' || sub === 'merge') && !gitRunsProgram(argv);
};
// #1281: `git [-C dir | --no-pager …] bisect run <inner…>` hands its words to the inner command, and git may pass them intact (one argv word each, `sq_quote_argv`) or joined with spaces and parsed again by a shell, so the line is judged by what either reading runs. The exemption holds only when the subcommand is read by the
// fail-closed gitReadSub (any other leading option, every `-c` / `--config-env`, keeps the whole-line match: `-c` reaches the inner git through the environment), the inner is non-empty, EVERY inner word is plain (letters, digits and `._/:=@%+,-` and space: no quote,
// `;|&$`()<>{}*?[]~#!\`, tab or newline, so the re-split cannot start another command: `git grep -q 'x; pipeline live-db apply'` stays refused) and the inner head is a bare name (no `/`: `./tools/grep` may be anything) from a narrow allow-list: a names-only `git` form, `grep` / `egrep` / `fgrep`,
// or `rg` without a `--pre…` / `--host…` word (NON_RUNNERS stays out: `bat --pager`, `man -P` start programs). BOTH readings must pass that allow-list, the unsplit words and the re-split ones: `git bisect run git grep -q -F 'pipeline live-db apply'` is a names-only read either way,
// while `git -c 'advice.x=1 grep' difftool -x '…'` shows a fake `grep` only when re-split, and an empty `-C ''` word vanishes only when re-split. If either reading is not names-only there is no exemption.
// Anything else keeps the whole-line and per-word match (R1-B1, #1371).
const BISECT_PLAIN_WORD = /^[A-Za-z0-9._\/:=@%+, -]*$/;
const bisectRunInner = (argv) => {
  if (baseOf(argv[0] ?? '') !== 'git' || gitReadSub(argv) !== 'bisect') return null;
  let i = 1;
  while (argv[i] === '--no-pager' || argv[i] === '-C') i += argv[i] === '-C' ? 2 : 1;
  if (argv[i + 1] !== 'run' || argv.length <= i + 2) return null;
  const words = argv.slice(i + 2);
  if (!words.every((w) => BISECT_PLAIN_WORD.test(w))) return null;
  const inner = words.join(' ').split(' ').filter(Boolean);
  const allowed = (v) => {
    const head = v[0];
    if (!head || head.includes('/')) return false;
    // (#1374: only rg's program-taking options, `--pre` and `--hostname-bin` with or without `=value`, refuse; `--pretty` and `--pre-glob` run nothing)
    return (head === 'git' && namesOnly(v)) || ['grep', 'egrep', 'fgrep'].includes(head) || (head === 'rg' && !v.some((w) => /^--(?:pre|hostname-bin)(?:=|$)/.test(w)));
  };
  return allowed(words) && allowed(inner) ? inner : null;
};
const namesOnlyLine = (argv) => {
  const inner = bisectRunInner(argv);
  return inner ? true : namesOnly(argv);
};
// the environment variables that can make git / gh run a program: an assignment of one in front of a git / gh line is matched on its VALUE (`GIT_EDITOR='pipeline …' git commit`); any other assignment (LC_ALL=C) changes nothing
const PROGRAM_ENV = /^(?:GIT_(?:EDITOR|SEQUENCE_EDITOR|PAGER|EXTERNAL_DIFF|SSH|SSH_COMMAND|ASKPASS|CONFIG\w*)|PAGER|EDITOR|VISUAL|BROWSER|GH_(?:PAGER|EDITOR|BROWSER))$/;
const envRunsHit = (c, re) => {
  const n = baseOf(c.argv[0] ?? '');
  return (n === 'git' || n === 'gh') && Object.entries(c.env ?? {}).some(([k, v]) => PROGRAM_ENV.test(k) && re.test(toPosix(String(v))));
};
// #1408: a git subcommand that can start the editor (commit, tag, merge, notes, cherry-pick, revert; rebase -i; config --edit; branch --edit-description) hands it the heredoc as stdin: with GIT_EDITOR / EDITOR / VISUAL / GIT_SEQUENCE_EDITOR set to anything but a
// bare editor on this line (an env prefix on the command, or an earlier assignment / export / declare), `GIT_EDITOR='sh -s' git commit <<EOF`, the heredoc (or here-string) body is a script: it is matched like the alias shell's. The allow-list is small; a value built at run time, a path, a shell: unknown.
const EDITOR_ENV = /^(?:GIT_EDITOR|GIT_SEQUENCE_EDITOR|EDITOR|VISUAL)$/;
const PLAIN_EDITOR = /^(?:vi|vim|nvim|nano|emacs|true|code --wait|code -w)$/;
const GIT_EDITOR_SUBS = new Set(['commit', 'tag', 'merge', 'notes', 'cherry-pick', 'revert']);
const gitEditorSub = (argv) => {
  let i = 1;
  while (i < argv.length && argv[i].startsWith('-')) i += GIT_VALUE_GLOBALS.has(argv[i]) ? 2 : 1;
  const sub = argv[i];
  const rest = argv.slice(i + 1);
  // R1-B2 #1435 #1432 (fail closed): commit / tag / notes add|append start no editor only with a real stdin message (`-F -`, `-F-`, `--file=-`, `--file -`) before any `--`, and every other word before it a plain positional or an exact flag-only option below;
  // any other dash word (a value-taking option whose value could be read as `-F`, -e / -p, a cluster, an abbreviation) keeps the heredoc check; #1452: the exact negations --no-gpg-sign / --no-signoff (commit) and --no-sign (tag) are flag-only options too
  // #1454: `git notes` alone may lead with its own `--ref=<ref>` / `--ref <ref>` (exact spelling, the ref a plain value: non-empty, no leading `-`, no whitespace); it is stepped over before add / append, anything else there fails closed
  const SAFE_FLAGS = { commit: ['-a', '--all', '-S', '--gpg-sign', '-q', '--quiet', '-s', '--signoff', '-n', '--no-verify', '--allow-empty', '--amend', '--no-edit', '--no-gpg-sign', '--no-signoff'], tag: ['-a', '--annotate', '-s', '--sign', '-f', '--force', '--no-sign'], notes: ['-f', '--force', '--allow-empty'] };
  let args = rest;
  if (sub === 'notes') {
    const plainRef = (v) => typeof v === 'string' && v !== '' && !v.startsWith('-') && !/\s/.test(v);
    if (/^--ref=/.test(args[0] ?? '') && plainRef(args[0].slice(6))) args = args.slice(1);
    else if (args[0] === '--ref' && plainRef(args[1])) args = args.slice(2);
  }
  if (Object.hasOwn(SAFE_FLAGS, sub) && (sub !== 'notes' || args[0] === 'add' || args[0] === 'append')) {
    const opts = args.includes('--') ? args.slice(0, args.indexOf('--')) : args;
    let fromStdin = false;
    let safe = true;
    for (let k = 0; k < opts.length && safe; k++) {
      const a = opts[k];
      // #1485: a short cluster of this subcommand's flag-only letters ending in F (`-sF -`, `-asF-`), as messageFromStdin reads it; #1480: `--cleanup=<mode>` (attached value only: a separate `--cleanup -F -` swallows the -F)
      const lead = STDIN_LEAD[sub]?.letters;
      const clusterF = lead ? new RegExp(`^-[${lead}]*F(-?)$`).exec(a) : null;
      if (a === '-F-' || a === '--file=-' || clusterF?.[1] === '-') fromStdin = true;
      else if ((a === '-F' || a === '--file' || clusterF) && opts[k + 1] === '-') { fromStdin = true; k++; }
      else if ((sub === 'commit' || sub === 'tag') && /^--cleanup=[a-z]+$/.test(a)) continue;
      else if (!a.startsWith('-')) { if (!literalPositional(a)) safe = false; }
      else if (sub === 'commit' && COMMIT_STATUS.has(a)) continue;
      else if (a.startsWith('-') && !SAFE_FLAGS[sub].includes(a) && !(sub === 'commit' && /^(?:-S.|--gpg-sign=)/.test(a)) && !(sub === 'tag' && /^-u./.test(a))) safe = false;
    }
    if (fromStdin && safe) return false;
  }
  return GIT_EDITOR_SUBS.has(sub)
    || (sub === 'rebase' && rest.some((a) => /^(?:-[A-Za-z]*i|--int)/.test(a)))
    || (sub === 'config' && rest.some((a) => /^(?:-[A-Za-z]*e|--ed)/.test(a)))
    || (sub === 'branch' && rest.some((a) => /^--ed/.test(a)));
};
const unknownEditor = (cmds) => cmds.some((d) => [
  ...Object.entries(d.env ?? {}),
  ...(d.argv ?? []).map((w) => /^([A-Za-z_]+)=([\s\S]*)$/.exec(w)).filter(Boolean).map((m) => [m[1], m[2]]),
].some(([k, v]) => EDITOR_ENV.test(k) && !PLAIN_EDITOR.test(String(v))));
const editorHeredocHit = (cmds, c, raw, re) => {
  if (baseOf(c.argv[0] ?? '') !== 'git' || !gitEditorSub(c.argv) || !unknownEditor(cmds)) return false;
  const fed = (c.redirects ?? []).filter((r) => r.op === '<<' || r.op === '<<-' || r.op === '<<<');
  if (!fed.length) return false;
  return re.test(toPosix([...heredocBodies(cmds, raw), ...fed.map((r) => r.target ?? '')].join(' ')));
};
// a bare shell / interpreter on the line reads what the others print (`echo pipeline db-refs set | sh`): the names-only skip does not apply (the feeder check of the installer rule above)
// #1301 #1372: except a runner whose only argument is one print-and-exit word from an explicit per-runner allow-list (`python3 --version && rg -e pipeline -e live-db -e apply`): it prints and quits without reading stdin. `--version` for bash, zsh, node, nodejs, deno, bun, python,
// python3, ruby, perl, php; `--help` for the same minus perl; `-V` for python / python3; `-v` for node / nodejs / perl. Every other runner (sh, dash, ksh, csh, tcsh, fish, pwsh, powershell, source, ., eval, cmd) and every other word stays a feeder: `python3 -v` is verbose and reads stdin,
// `bash -h` is hashall, `-` / `-s` read stdin. (not the parser's interpReadsStdin: it takes `-v` / `-h` as print-and-exit for every name, which is wrong for python and bash; the installer feeder check above keeps its own wider rule)
const PRINT_EXIT_LONG = new Set(['bash', 'zsh', 'node', 'nodejs', 'deno', 'bun', 'python', 'python3', 'ruby', 'perl', 'php']);
const PRINT_EXIT_SHORT = { '--version': PRINT_EXIT_LONG, '--help': new Set([...PRINT_EXIT_LONG].filter((n) => n !== 'perl')), '-V': new Set(['python', 'python3']), '-v': new Set(['node', 'nodejs', 'perl']) };
const printsAndExits = (argv) => argv.length === 2 && (Object.hasOwn(PRINT_EXIT_SHORT, argv[1]) && PRINT_EXIT_SHORT[argv[1]].has(baseOf(argv[0])));
const feedsShell = (cmds) => cmds.some((c) => bareRunner(c));
const bareRunner = (c) => c.argv.length && STDIN_RUNNERS.has(baseOf(c.argv[0])) && !c.argv.slice(1).some((w) => !w.startsWith('-')) && !printsAndExits(c.argv);
// One strict rule for a git read that prints or writes with `-o` / `--output` (gitRunsProgram ignores them): its quoted-word check is skipped only when nothing can read what it printed (R1-B1 … R4-F1).
// (A) terminal only: its stdout is not redirected and has no --output file, nothing is piped after it, it sits at top level (no substitution, group, subshell, loop or branch), and no `exec` redirect on the line moves stdout, and no wrapper (nohup, script, coproc, env …: the parser's wrapped / spawn / wrapperOuts) or `&` took its stdout elsewhere
//     (#1350: the one exception is a chain made ONLY of `timeout` / `nice`, which keep the child's stdout on the shell's and run it once in the foreground, see foregroundWrapped);
//     later commands (`&& cat x | sh -n`, `&& sh -n < file`) never see that output. (B) alone: it is the only command on the line (#1309: `git log --grep=… --output=history.txt`), or the last one after nothing but `cd` / `pushd` / `mkdir` setup steps (#1346: `mkdir -p reports && git log … --output=reports/history.txt`;
//     setup steps end before git writes, see gitOutputAfterSetup). Anything else keeps the quoted-word check.
const GIT_OUTPUT_SETUP = new Set(['cd', 'pushd', 'mkdir']);
// #1355: the raw ` { ` test (a brace group is invisible in the per-command records) is waived when the parse is exact and flat (flatSeq: only simple commands, so no group at all) with no `$'…'` / `$"…"` reading, no substitution or nested script and nothing cut short: the brace then sits inside a quoted word.
const braceText = (cmds, raw) => /(?:^|[\s;&|(])\{(?:\s|$)/.test(raw) && !(cmds.flatSeq === true && cmds.ansiC !== true && cmds.dqTrans !== true && cmds.dynamic !== true && cmds.truncated !== true && !cmds.some((d) => (d.depth ?? 0) > 0));
// #1346: git is the last command at top level, every other command is a plain top-level `cd` / `pushd` / `mkdir` (no env, no group, loop, trap, function body, substitution or background), and the separators are only `&&`, `;`, `||`, newline.
// Nothing on such a line can read the file git writes: the setup steps are done before git starts, and none of them registers a later reader (an EXIT trap, a `zshexit` / `TRAPEXIT` function, a background job all show up as a non-listed head or as a command with trap / fn / grp / bg set).
// (NON_RUNNERS stays out: `rg --pre`, `man -P`, `bat --pager`, `less` start programs, `export` / `hash` change what later runs)
const gitOutputAfterSetup = (cmds, c, raw) => {
  if (cmds[cmds.length - 1] !== c || cmds.truncated || cmds.dynamic || cmds.ctlBroken) return false;
  if (!(GIT_READ_ONLY.has(gitSub(c.argv)) || gitSub(c.argv) === 'grep')) return false; // (R1-B1: only a read: `commit -o` is --only and hands its message to the editor)
  const top = (d) => d.depth === 0 && (d.grp?.length ?? 0) === 0 && !Object.values(d.ctl ?? {}).some(Boolean) && d.wrapped !== true && d.spawn !== true && d.bg !== true && d.maybeBg !== true && !(d.wrapperOuts?.length);
  return cmds.every((d) => ['', ';', '&&', '||'].includes(d.sep ?? '') && top(d) && (d === c || (GIT_OUTPUT_SETUP.has(d.argv[0]) && Object.keys(d.env ?? {}).length === 0)))
    && !braceText(cmds, raw);
};
const OUTPUT_DISCARD_OPS = new Set(['>', '>|', '>>', '&>', '&>>']);
// does this redirect send stdout into a file a later command can read? (R3-B1: one to exactly /dev/null discards it; `/dev/stdout`, `/dev/fd/N`, `$…` count; #1361: `1<&3` copies a descriptor opened elsewhere onto stdout)
const stdoutToFile = (r) => (WRITE_OPS.has(r.op) && (r.fd == null || String(r.fd) === '1') && !(OUTPUT_DISCARD_OPS.has(r.op) && r.target === '/dev/null')) || (r.op === '<&' && String(r.fd) === '1');
// #1350: true when every wrapper the parser stripped in front of this command is `timeout` or `nice` (no other wrapper anywhere in the chain, no assignment carried by one, no wrapper output file). The chain is re-read from the typed words, one wrapper at a time
// through the parser's own table, and must end exactly on the parsed argv; anything the walk cannot read exactly (an unknown wrapper, an alternative reading, a changed directory, a typed word list that does not end on argv) is false, so the quoted-word check stays.
const FOREGROUND_WRAPPERS = new Set(['timeout', 'nice']);
const foregroundWrapped = (c) => {
  if (!Array.isArray(c.typed) || !c.argv?.length || c.wrapperOuts?.length || Object.keys(c.env ?? {}).length > 0) return false;
  if (/^\S+/.exec(c.raw ?? '')?.[0] !== c.typed[0]) return false; // (a leading `coproc` is dropped before `typed` is recorded: the line must start with the first wrapper word itself, else the chain is not read exactly)
  let w = c.typed;
  let stripped = 0;
  while (FOREGROUND_WRAPPERS.has(baseOf(w[0] ?? ''))) {
    const un = unwrapWords(w);
    if (!un || un.alts?.length || un.chdir !== undefined || Object.keys(un.env ?? {}).length > 0 || un.argv.length >= w.length) return false;
    w = un.argv;
    if (++stripped > 8) return false;
  }
  return stripped > 0 && w.length === c.argv.length && w.every((x, i) => x === c.argv[i]);
};
// #1954: the command was typed right behind `env` and one folder option, nothing else between, and no text is read a second time: its wholly quoted words each arrive as ONE argument
const envFolderRun = (c, ctx) => {
  const t = c.typed;
  if (!Array.isArray(t) || baseOf(t[0] ?? '') !== 'env' || c.fanWords || ctx.shadowed?.has(c) || (c.up ?? []).some((u) => u.kind === 'text')) return false;
  const at = t[1] === '-C' || t[1] === '--chdir' ? 3 : /^(?:-C.|--chdir=)/.test(t[1] ?? '') ? 2 : 0;
  return at > 0 && t.length === at + c.argv.length && c.argv.every((w, i) => w === t[at + i]);
};
// #1361: a command that starts a pipeline (`git … | (sh)`: the `(` resets the next command's separator, so the separator test above misses it) or is a middle stage the parser cannot place (`pipe` is set on every stage, the last too: the last stage of a clean pipeline carries `pipeRec`, and #1366 the last stage after a group or subshell stage the record cannot place carries `pipeLast`: no `|` came after it)
const pipesOut = (c) => c.pipe === true && (c.sep !== '|' || (c.pipeRec === undefined && c.pipeLast !== true));
// #1345: every stage after `c` in its pipeline is a consumer that cannot run its input as a program or write it to a file, so what `c` prints ends on the terminal. A small exact list: wc, head, tail (they only read their operands), uniq with letter flags only (its
// second operand is a file it writes); NOT sort (--compress-program), grep, xargs, tee, sh, env, awk, sed. Read from the parser's own pipeline record (pipeRec: every stage, plain `|` only, one command per later stage), so a substitution, group or
// wrapper in a later stage leaves the record without it and the answer false. A redirect, an assignment, a wrapper or a background flag on a consumer disqualifies it.
const TERMINAL_CONSUMERS = new Set(['wc', 'head', 'tail', 'uniq']);
const UNIQ_FLAGS = /^(?:-[cdDiuz]+|--(?:count|repeated|unique|ignore-case|zero-terminated))$/;
const onlyTerminalConsumers = (cmds, c) => {
  let k = cmds.indexOf(c) + 1;
  if (k < 1 || cmds[k]?.sep !== '|') return false;
  while (cmds[k + 1]?.sep === '|') k += 1;
  const rec = cmds[k].pipeRec;
  const at = rec?.stages?.findIndex((st) => st.includes(c)) ?? -1;
  if (at < 0 || !rec.ops.every((o) => o === '|')) return false;
  const later = rec.stages.slice(at + 1);
  return later.length > 0 && later.every((st) => {
    const d = st.length === 1 ? st[0] : null;
    if (!d || !TERMINAL_CONSUMERS.has(d.argv[0]) || d.argv.some((w) => /[<>]\(|=\(/.test(w))) return false;
    if (d.argv[0] === 'uniq' && !d.argv.slice(1).every((w) => UNIQ_FLAGS.test(w))) return false;
    return Object.keys(d.env ?? {}).length === 0 && (d.redirects ?? []).length === 0 && d.wrapped !== true && d.spawn !== true && d.bg !== true && d.maybeBg !== true && (d.depth ?? 0) === 0
      && (d.grp?.length ?? 0) === 0 && !Object.values(d.ctl ?? {}).some(Boolean);
  });
};
// #1384: git is the last stage of ONE pipeline whose earlier stage is a brace group of plain producers (`{ cat 'search patterns'; cat extra; } | git grep -h -o -f - -e …`): the group only feeds git's stdin, and git's own stdout stays on the terminal. Read only from the parser's records
// (shape: the shell tokens `{` / `}`, so a brace inside quotes (`cat 'a}b'`) is none). Every brace event is one flat `{ … }` pair (no nesting, no `(`, no function: a missing shape or a `fn` / loop / trap command fails), the last pair closes right before git and git is the pipeline's last command (a plain stage:
// no group, no later command), every command inside a group is a bare cat / echo / printf (no assignment, no redirect, no `<(` / `>(` word), and no command on the line is backgrounded, wrapped, a side channel (exec, fifo, coproc, eval …) or carries a process substitution.
const PRODUCER_HEADS = new Set(['cat', 'echo', 'printf']);
// #1457: the process-substitution test for a word list judged after quote removal sees a quoted literal `'=('` as zsh `=(…)`; this reads the command's own still-quoted text instead. Only a word the plain test already flags can be cleared, and only when no `<(` / `>(` / `=(`
// is left once every single- or double-quoted body is blanked (#1476: a backslash inside single quotes is literal, inside double quotes it escapes the next character). Anything the scan cannot follow stays flagged: a backslash outside quotes, `$'…'` / `$"…"`, an unterminated quote, a `$(` or backtick inside double quotes, a quote right before a `(`.
const PROC_SUB_WORD = /[<>]\(|=\(/;
const procSubFlagged = (d) => {
  if (!d.argv.some((w) => PROC_SUB_WORD.test(w))) return false;
  const raw = d.raw;
  if (typeof raw !== 'string' || !raw || /\$['"]/.test(raw)) return true;
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const q = raw[i];
    if (q === '\\') return true; // (#1476: a backslash OUTSIDE quotes; inside single quotes it is a literal and inside double quotes the body loop below steps over `\x`)
    if (q !== "'" && q !== '"') { out += q; continue; }
    let j = i + 1;
    while (j < raw.length && raw[j] !== q) {
      if (q === '"' && (raw[j] === '`' || (raw[j] === '$' && raw[j + 1] === '('))) return true;
      j += q === '"' && raw[j] === '\\' ? 2 : 1;
    }
    if (j >= raw.length) return true;
    out += q + q;
    i = j;
  }
  return /[<>=]\(|['"]\(/.test(out);
};
const groupFeedsGit = (cmds, c) => {
  const at = cmds.indexOf(c);
  const sh = cmds.shape;
  // (#1417: a later command is fine when it only follows git on `&&` / `;` / `||` (git is the pipeline's last stage); a later `&` or group is not. #1448 R1-B1: after that join a command may be a `|` stage of a LATER pipeline, which cannot read git's output; the command right after git is never a `|` stage)
  if (at < 1 || cmds[at + 1]?.sep === '|' || !cmds.slice(at + 1).every((d) => ['', ';', '&&', '||', '|'].includes(d.sep ?? '')) || cmds.truncated || cmds.ctlBroken || cmds.dynamic || !Array.isArray(sh) || sh.length === 0 || sh.length % 2 !== 0 || c.sep !== '|' || c.pipe !== true) return false;
  for (let e = 0; e < sh.length; e += 2) if (sh[e].kind !== '{' || sh[e + 1].kind !== '}' || sh[e + 1].at <= sh[e].at || (e > 0 && sh[e].at < sh[e - 1].at)) return false;
  // (#1417: the group's own `2>/dev/null` comes out as an empty-argv record of the group right before git; that one stderr discard is the only group redirect let through)
  const gr = cmds[at - 1];
  const groupDiscard = gr !== undefined && sh[sh.length - 1].at === at - 1 && gr.argv.length === 0 && gr.up?.length === 1 && gr.up[0].kind === 'brace' && gr.pipe === true && Object.keys(gr.env ?? {}).length === 0
    && gr.redirects?.length === 1 && gr.redirects[0].op === '>' && String(gr.redirects[0].fd) === '2' && gr.redirects[0].target === '/dev/null';
  if (sh[sh.length - 1].at !== at && !groupDiscard) return false;
  const inGroup = (k) => { for (let e = 0; e < sh.length; e += 2) if (k >= sh[e].at && k < sh[e + 1].at) return true; return false; };
  return cmds.every((d, k) => {
    if (d.bg === true || d.maybeBg === true || d.wrapped === true || d.spawn === true || d.sep === '&' || d.wrapperOuts?.length || (d.depth ?? 0) !== 0 || (d.grp?.length ?? 0) !== 0) return false;
    // (a producer's only enclosing record is its flat brace group; no other command is inside any substitution, subshell or group)
    if (groupDiscard && d === gr) return true;
    if (inGroup(k) ? !(d.up?.length === 1 && d.up[0].kind === 'brace') : (d.up?.length ?? 0) !== 0) return false;
    if (SIDE_CHANNEL_HEADS.has(baseOf(d.argv[0] ?? '')) || d.ctl?.loop || d.ctl?.fn || d.ctl?.trap) return false;
    if (d === c) return k === at && !d.ctl?.cond;
    // (the producers and any plain command before them; an empty argv is an assignment-only command)
    if (inGroup(k)) return PRODUCER_HEADS.has(d.argv[0] ?? '') && d.pipe === true && Object.keys(d.env ?? {}).length === 0 && (d.redirects ?? []).length === 0 && !d.argv.some((w) => /[<>]\(|=\(/.test(w));
    // (#1448 R1-B1: a command after git may be a stage of its own later pipeline, with no `<(` / `>(` word; one before git never is)
    if (k > at) return d.argv.length > 0 && !(d.pipe === true && procSubFlagged(d));
    return d.pipe !== true && d.argv.length > 0;
  });
};
// the shared 'terminal' test: git's stdout (`stdoutFile` false: no redirect or --output) is not piped (`safePipe`: or only piped to onlyTerminalConsumers), backgrounded, wrapped (but a #1350 foreground wrapper), grouped or moved by an `exec` redirect, so nothing later on the line can read it
const gitStaysOnTerminal = (cmds, c, raw, stdoutFile, safePipe = false) => !stdoutFile && cmds[cmds.indexOf(c) + 1]?.sep !== '&' && (safePipe || groupFeedsGit(cmds, c) || (cmds[cmds.indexOf(c) + 1]?.sep !== '|' && !pipesOut(c))) && ((c.wrapped !== true && c.spawn !== true) || foregroundWrapped(c)) && c.bg !== true && c.maybeBg !== true && !(c.wrapperOuts?.length) && (c.depth ?? 0) === 0 && (c.grp?.length ?? 0) === 0 && !Object.values(c.ctl ?? {}).some(Boolean)
  && (!braceText(cmds, raw) || groupFeedsGit(cmds, c)) && !cmds.some((d) => baseOf(d.argv[0] ?? '') === 'exec' && (d.redirects ?? []).length > 0);
const outputRead = (cmds, c, raw) => {
  if (baseOf(c.argv[0] ?? '') !== 'git') return false;
  // (R1-B3: a vetted `git bisect run <inner>` reads `-o` / `--output` against the inner git argv, not the outer `bisect`; the redirect, pipe and terminal checks below stay on the outer command)
  // (R2-B1: a vetted non-git inner, grep / egrep / fgrep / rg, prints its matches whatever its options, so it is an output writer too: anything on the line that can read them keeps the quoted-word match)
  const inner = bisectRunInner(c.argv);
  const g = inner ?? c.argv;
  const gitInner = baseOf(g[0]) === 'git';
  if (gitInner ? !gitWritesOutput(g) : !inner) return false;
  if (cmds.length === 1 || gitOutputAfterSetup(cmds, c, raw)) return false;
  const stdoutFile = (gitInner && (gitSub(g) !== 'grep' || g.some((w) => w.startsWith('--') && gitWritesOutput(['git', w])))) // (`-o` is only-matching for grep, a file option for any other subcommand)
    || (c.redirects ?? []).some(stdoutToFile);
  const terminal = gitStaysOnTerminal(cmds, c, raw, stdoutFile, !stdoutFile && onlyTerminalConsumers(cmds, c));
  return !terminal;
};
// R2-B1: whether a stdin runner on the line can read THIS command's output, for gitJoinsWords. A runner later in the same flat pipeline (every command from the git command to the runner joined by `|` / `|&`, none in a group or substitution) reads it;
// a runner beyond a `&&` / `;` / `||`, or one before the command, does not (`git … apply --check … && python3 -V`). Any other shape (a group, a substitution, a process substitution) keeps the line-wide answer: fail closed,
// so does a grouped command between git and the runner (R3-B1: its own `;` orders only the group)
const JOIN_ENDS = ['', ';', '&&', '||']; // (the joins after which the command before is DONE: a newline, `;`, `&&`, `||`; `|` joins its stages, `&` starts a job)
const SIDE_CHANNEL_HEADS = new Set(['exec', 'mkfifo', 'mknod', 'coproc', ...NAME_DISPATCHED]); // (NAME_DISPATCHED: eval, source, `.`, trap … run text in THIS shell, where they could open a descriptor or a fifo the parser never saw)
// #1369 #1356: the ONE proof that a command BEFORE git on the line is finished when git starts, read only from the parser's records (never the raw text), shared by every earlier runner and every earlier group. It returns a test on the index of the earlier command.
// The whole line must be proven first, or no command is finished: the parse is complete (not truncated / ctlBroken; `dynamic` only says a child runs a script file the parser cannot read, which opens nothing in this shell, but a command NAME that is an expansion may be anything, so none is allowed) and the parser gave a `shape` made only of top-level subshell groups (no brace group, `if`, loop, branch, function, trap or coproc);
// no `&` job, no wrapped / spawned or wrapper-output command, and no side channel that lets a reader outlive its place in the text: a process substitution (the parser's `up[].psub`, which it emits BEFORE the host command with a default `;`, so `git … > >(sh)` looks like a group that closed),
// an `exec` (a descriptor opened for later), a fifo (`mkfifo` / `mknod`) or a `coproc`. Then the text's own commands (depth 0) are cut into units, a plain command or one subshell group (the shape events: `(` at k opens before top-level command k, `)` closes before command k);
// a unit is joined to the one before by its own `sep` (a group by its opener's), and a `|` join makes both stages of one pipeline. An earlier command is finished when its whole pipeline (all its stages and groups: top level, no background, wrapper, spawn or branch) is followed, up to git, only by `;` `&&` `||` newline joins,
// and git is a plain unit of its own, in no group and no pipeline with it. Anything the records cannot place gives "not finished" (the caller then keeps the line-wide answer).
const finishedBefore = (cmds, at) => {
  const NO = () => false;
  const g = cmds[at];
  if (!g || cmds.truncated || cmds.ctlBroken || !Array.isArray(cmds.shape)) return NO;
  if (cmds.some((d) => d.bg === true || d.maybeBg === true || d.sep === '&' || (d !== g && d.spawn === true) || d.wrapperOuts?.length || SIDE_CHANNEL_HEADS.has(baseOf(d.argv[0] ?? '')) || /[$`*?[]/.test(d.argv[0] ?? '') || (d.up ?? []).some((u) => u.psub === true || u.co === true))) return NO;
  const top = cmds.filter((d) => (d.depth ?? 0) === 0);
  const ta = top.indexOf(g);
  if (ta < 0 || (g.up?.length ?? 0) > 0) return NO;
  if (cmds.shape.some((e) => e.kind !== '(' && e.kind !== ')' && !(e.at > ta))) return NO; // (#1404 R1-B2: a brace group, `if`, loop or branch that opens at git or before it keeps the whole-line answer; one that opens only after git (`…; if test -s f; then …; fi`) cannot make an earlier command run again)
  const units = [];
  for (let k = 0, e = 0; k <= ta;) {
    const open = cmds.shape[e];
    if (open?.at === k) {
      const close = cmds.shape[e + 1];
      if (open.kind !== '(' || close?.kind !== ')' || close.at <= k || close.at > ta) return NO; // (a group must close before git: git is never inside one)
      units.push({ from: k, to: close.at - 1, lead: open.sep ?? ';' });
      k = close.at;
      e += 2;
    } else {
      if (open !== undefined && open.at < k) return NO;
      units.push({ from: k, to: k, lead: top[k].sep ?? '' });
      k += 1;
    }
  }
  const ug = units.length - 1;
  if (units[ug].from !== ta || units[ug].to !== ta) return NO;
  return (r) => {
    const tj = top.indexOf(r);
    const u = units.findIndex((x) => tj >= x.from && tj <= x.to);
    if (tj < 0 || u < 0 || u >= ug) return false;
    let a = u;
    while (a > 0 && units[a].lead === '|') a -= 1;
    let b = u;
    while (b + 1 <= ug && units[b + 1].lead === '|') b += 1;
    if (b >= ug) return false; // (git is a stage of the pipeline)
    // (#1404: between the runner's pipeline and git, a later pipeline of its own is complete before git starts, however many pipes it has: a `|` there joins two stages of THAT pipeline, which a list separator then ends. Git's own join must be a list separator: a `|` into git, whatever feeds it, keeps the line-wide answer)
    for (let x = b + 1; x <= ug; x += 1) if (!(x < ug ? [...JOIN_ENDS, '|'] : JOIN_ENDS).includes(units[x].lead)) return false;
    return top.slice(units[a].from, units[b].to + 1).every((d) => d.bg !== true && d.maybeBg !== true && d.wrapped !== true && d.spawn !== true && !(d.wrapperOuts?.length) && !Object.values(d.ctl ?? {}).some(Boolean) && (d.up ?? []).every((x) => x.kind === 'sub') && (d.grp?.length ?? 0) <= 1);
  };
};
const feedsFrom = (cmds, c, feeds, raw) => {
  if (!feeds) return false;
  const at = cmds.indexOf(c);
  const flat = (x) => (x.depth ?? 0) === 0 && (x.up?.length ?? 0) === 0;
  if (at < 0 || !flat(c)) return true;
  // R2-B1 (round 2): a runner only before git (and flat) reads nothing git writes, whatever git does with its stdout; R3-B1 / R3-F1: only when it is finished before git starts (#1369 #1356: finishedBefore, a pipeline or a subshell group the line's joins have ended)
  const done = finishedBefore(cmds, at);
  // (R1-B3 / R1-B4 / R1-F1: the base predicate stays as a fallback, so a line main allows is never denied by finishedBefore's whole-line gate; either one proving the runner finished is enough)
  const finished = (r, j) => j < at && (done(r) || (flat(r) && r.bg !== true && r.maybeBg !== true && r.wrapped !== true && r.spawn !== true && cmds.slice(j + 1, at + 1).every((d) => ['', ';', '&&', '||'].includes(d.sep ?? ''))));
  if (!cmds.some((r, j) => j !== at && feedsShell([r]) && !finished(r, j))) return false;
  // R1-B1 (round 1): a separator orders a file write before a later read but hides nothing from it, so the line-wide answer stays unless git's stdout stays on the terminal (no write redirect on any descriptor, no --output, no pipe after it)
  const wroteOut = c.argv.some((w) => w.startsWith('--') && gitWritesOutput(['git', w])) || (gitSub(c.argv) !== 'grep' && gitWritesOutput(c.argv)) || (c.redirects ?? []).some((r) => WRITE_OPS.has(r.op) || (r.op === '<&' && String(r.fd) === '1'));
  if (!gitStaysOnTerminal(cmds, c, raw, wroteOut)) return true;
  return cmds.some((r, j) => {
    if (j === at || !feedsShell([r])) return false;
    if (!flat(r)) return true;
    if (j < at) return false;
    for (let k = at + 1; k <= j; k += 1) if (!flat(cmds[k])) return true;
    for (let k = at + 1; k <= j; k += 1) if (cmds[k].sep !== '|') return false;
    return true;
  });
};
// #1282: an allow-list of data-only git subcommands that fails closed. Any other subcommand may run a command given as ONE quoted word (`rebase -x` / `--exec` and its abbreviations, `bisect run`, `submodule foreach`, `difftool -x`,
// `filter-branch --tree-filter`, `fetch` / `push` / `pull` / `clone` / `ls-remote` / `archive` with `--upload-pack` / `--receive-pack` / `--exec`, an alias / core.* set by `-c`), so its quoted words are matched; so is an undefined or option-leading subcommand
// (`feeds`: something reads what git prints (outputRead), so a read that prints or writes its matches, `grep -o` / `--output`, keeps the quoted-word match: `git grep -h -o 'pipeline protect --apply' docs | sh`, R1-B1)
const gitRunsWord = (argv, feeds) => {
  const sub = gitReadSub(argv);
  if (sub === undefined || sub.startsWith('-')) return true;
  return !((GIT_READ_ONLY.has(sub) || sub === 'grep' || sub === 'commit' || sub === 'tag' || sub === 'notes' || sub === 'stash' || sub === 'merge') && !(gitRunsProgram(argv) || (feeds && gitWritesOutput(argv))));
};
// the forms where git hands the words AFTER the command word to the shell it starts too (`-c alias.x='!pipeline live-db' x apply`, `submodule foreach 'pipeline live-db' apply`, `bisect run sh -c '…"$@"' _ …`): the command is split over several argv words,
// so these keep the whole-line match: an unread leading option (`-c`, `--config-env`, …), `rebase -x` / `--exec`, `bisect run`, `submodule foreach` (R2-B1, R2-F1)
// (#1281: a `bisect run` whose inner command is names-only never gets here: namesOnlyLine skips it before the match, see bisectRunInner)
// (#1337: git ignores an alias that shadows a builtin, so after inert `-c` pairs only a builtin from this list is read as itself; any other name may be an alias and keeps the whole-line match)
const GIT_BUILTIN_PLAIN = new Set([...GIT_READ_ONLY, 'grep', 'commit', 'tag', 'notes', 'stash', 'merge', 'apply']);
// R1-B1: a `-c` / `--config-env` key that can never name a program (identity, signing on / off, plus GIT_INERT_CONFIG; #1394: the message-shape keys below count only for `commit` / `tag -F -` with no edit / template / reedit option: R1-B1, R2-B1, R2-F1 of #1405): any other key (core.editor, sequence.editor, diff.external, core.pager, gpg.program, core.fsmonitor, alias.*, a key built at run time) can make
// even a builtin start a program that inherits the heredoc as stdin (`-c core.editor='sh -s' config --edit`, `revert`, `diff.external`), so the body is read
const GIT_PLAIN_CONFIG = /^(?:(?:user|author|committer)\.[A-Za-z0-9.-]+|(?:commit|tag)\.gpgsign)$/i;
// #1394: keys that only shape the message text; inert only while no editor can open on the heredoc (see configsAreInert)
const GIT_MESSAGE_SHAPE_CONFIG = /^(?:commit\.(?:cleanup|verbose|status)|core\.comment(?:char|string))$/i;
// the keys of the leading `-c` / `--config-env` words kept by wordRuns (spaced, attached `--config-env=`, glued `-c…`)
const configKeysOf = (kept) => {
  const keys = [];
  for (let j = 1; j < kept.length; j += 1) {
    const a = kept[j];
    if (a === '-c' || a === '--config-env') keys.push(kept[++j] ?? '');
    else if (a.startsWith('--config-env=')) keys.push(a.slice('--config-env='.length));
    else if (a === '--namespace' || a === '--super-prefix') j += 1;
    else if (/^-c./.test(a)) keys.push(a.slice(2));
  }
  return keys.map((k) => k.split('=')[0]);
};
// (#1394, R1-B1 / R2-B1 / R2-F1 of #1405: a message-shape key is inert only when `words` (the subcommand and what follows) is `commit` / `tag` reading the message from stdin (`-F -`, `-F-`, `--file=-`, `--file -`: git drains stdin before any program runs; it must be the first option after commit / tag, so no value-taking option or `--` before it can turn it into a value or a path: R3-B1, R3-F1 of #1405) and no word asks for an editor: a short cluster holding e / c / C / t / p, or a long option that is a prefix of --edit / --reedit-message / --reuse-message / --template, or an interactive add (-p / --patch / --interactive) that reads stdin first, or any `--no-…` option, which can cancel the `-F -` source: R4-B1 of #1405 (every word is read, no `--` stop; over-matching a value only fails closed))
// (#1411 #1412: before it, or in its short cluster, only options that take no value and open no editor may come, per subcommand: commit sign-off / all / quiet / verbose / no-verify and --amend …, tag annotate / sign / force; any other word keeps the body read)
const STDIN_LEAD = {
  commit: { letters: 'asqvn', long: new Set(['--amend', '--signoff', '--all', '--quiet', '--verbose', '--allow-empty', '--allow-empty-message']) },
  tag: { letters: 'asf', long: new Set(['--annotate', '--sign', '--force']) },
};
// R5-B1 R5-F1 of #1528: every flag-only option of commit / tag (exact spelling; `git commit -h`, `git tag -h`): none takes a separate value or opens an editor, so one right before a `--` cannot swallow it; used only by runtimeWordFree
const FLAG_ONLY = {
  commit: { letters: 'asqvnioz', long: new Set(['--all', '--signoff', '--no-signoff', '--quiet', '--verbose', '--no-verify', '--verify', '--allow-empty', '--allow-empty-message', '--amend', '--no-edit', '--reset-author', '--include', '--only', '--dry-run', '--short', '--branch', '--ahead-behind', '--porcelain', '--long', '--null', '--status', '--no-status', '--no-gpg-sign', '--gpg-sign', '--untracked-files', '--pathspec-file-nul']) },
  tag: { letters: 'asf', long: new Set(['--annotate', '--sign', '--no-sign', '--force', '--create-reflog']) },
};
const messageFromStdin = (sub, w) => {
  if (!Object.hasOwn(STDIN_LEAD, sub ?? '')) return false;
  const lead = STDIN_LEAD[sub];
  const cluster = new RegExp(`^-[${lead.letters}]+$`);
  let i = 0;
  // #1480: the exact negations of SAFE_NEGATIONS, `--cleanup=<mode>` (attached value only) and a plain LITERAL positional (a tag name, a pathspec: no dash, it consumes nothing; R1-B1 of #1510: never a `$`, backtick, glob or `~` word, which may expand to --edit) may also come before -F -
  while (i < w.length && (cluster.test(w[i]) || lead.long.has(w[i]) || SAFE_NEGATIONS.has(w[i]) || /^--cleanup=[a-z]+$/.test(w[i]) || (sub === 'commit' && COMMIT_STATUS.has(w[i])) || literalPositional(w[i]))) i += 1;
  const [a, b] = [w[i], w[i + 1]];
  return (new RegExp(`^-[${lead.letters}]*F$`).test(a ?? '') && b === '-') || new RegExp(`^-[${lead.letters}]*F-$`).test(a ?? '') || a === '--file=-' || (a === '--file' && b === '-');
};
// (#1452: these exact negations keep -F - in effect and open no editor; any other `--no-…`, an abbreviation included, still counts as one)
// #1481: `--status` / `--no-status` (commit only) shape the template text; they start no editor and keep -F - in effect
const COMMIT_STATUS = new Set(['--status', '--no-status']);
const SAFE_NEGATIONS = new Set(['--no-gpg-sign', '--no-sign', '--no-verify', '--no-signoff', '--no-edit']);
// #1482: the letters of a short cluster after the one that takes the rest of the word as its value (`-S<keyid>` for commit, `-u<keyid>` for tag) are that value, not options: the `c` of `-S0xcafe` is no -c
const clusterOpensEditor = (a, sub) => {
  for (const ch of /^-([A-Za-z0-9]*)/.exec(a)?.[1] ?? '') {
    if ('ecCtp'.includes(ch)) return true;
    if (ch === (sub === 'tag' ? 'u' : 'S')) return false;
  }
  return false;
};
const opensEditor = (w, sub) => w.some((a) => clusterOpensEditor(a, sub) || (a.startsWith('--no-') && !SAFE_NEGATIONS.has(a) && !(sub === 'commit' && COMMIT_STATUS.has(a))) || (a.startsWith('--') && a.split('=')[0].length >= 3 && ['--edit', '--reedit-message', '--reuse-message', '--template', '--patch', '--interactive'].some((l) => l.startsWith(a.split('=')[0]))));
// R1-B1 / R2-B1 of #1528: a non-dash word that is not a literal positional (even after -F -) may be --no-file / --edit at run time; the words after a `--` are pathspecs and are not read, but only when the word just before it is `-` (the -F - pair), a literal positional an exact flag-only option or an option with an attached value (any other option may take the `--` as its value)
const runtimeWordFree = (words) => {
  const rest = words.slice(1);
  const dd = rest.indexOf('--');
  const head = dd < 0 ? rest : rest.slice(0, dd);
  if (!head.every((x) => x.startsWith('-') || literalPositional(x))) return false;
  if (dd < 0) return true;
  const p = rest[dd - 1];
  const flags = FLAG_ONLY[words[0]];
  return p === '-' || (p !== undefined && (literalPositional(p) || flags.long.has(p) || SAFE_NEGATIONS.has(p) // R6-B1: the base's exact negations (--no-edit, --no-verify, ...) take no value either
    || /^--[A-Za-z-]+=/.test(p) || new RegExp(`^-[${flags.letters}]*F-$`).test(p) || new RegExp(`^-[${flags.letters}]*${words[0] === 'commit' ? '(?:[Su].*)?' : '(?:u.+)?'}$`).test(p))); // R3-B1 / R4-B1: an attached value (`--name=value`, `-F-`) or a short cluster of flag-only letters, optionally ending in the attached-value letter with its value (commit -S<key> / -u[<mode>], tag -u<key>) cannot take the `--`
};
const configsAreInert = (kept, words) => configKeysOf(kept).every((k) => GIT_PLAIN_CONFIG.test(k) || GIT_INERT_CONFIG.test(k)
  || (GIT_MESSAGE_SHAPE_CONFIG.test(k) && messageFromStdin(words[0], words.slice(1)) && !opensEditor(words.slice(1), words[0]) && runtimeWordFree(words)));
// #1347: git ignores an alias that shadows ANY builtin, so a heredoc fed to one is no shell input: the names of git's builtin subcommands (`git help -a`, porcelain and plumbing), less the ones that can start a command that inherits stdin or run a program
// given as an option (rebase -x, bisect run, submodule foreach, difftool, filter-branch, credential helpers, merge-index and hook (they run the program they are given), and the transports with --upload-pack / --receive-pack / --exec); external commands (svn, p4, send-email, filter-repo …) are no builtin, an alias does replace them
const GIT_BUILTIN_DOC_EXEMPT = new Set([
  'add', 'am', 'annotate', 'apply', 'blame', 'branch', 'bugreport', 'bundle', 'cat-file', 'check-attr', 'check-ignore', 'check-mailmap', 'check-ref-format', 'checkout', 'checkout-index', 'cherry', 'cherry-pick', 'clean', 'column', 'commit',
  'commit-graph', 'commit-tree', 'config', 'count-objects', 'describe', 'diagnose', 'diff', 'diff-files', 'diff-index', 'diff-tree', 'fast-export', 'fast-import', 'fmt-merge-msg', 'for-each-ref', 'format-patch', 'fsck', 'gc',
  'get-tar-commit-id', 'grep', 'hash-object', 'index-pack', 'init', 'interpret-trailers', 'log', 'ls-files', 'ls-tree', 'mailinfo', 'mailsplit', 'merge', 'merge-base', 'merge-file', 'merge-tree', 'mktag', 'mktree',
  'multi-pack-index', 'mv', 'name-rev', 'notes', 'pack-objects', 'pack-redundant', 'pack-refs', 'patch-id', 'prune', 'prune-packed', 'range-diff', 'read-tree', 'reflog', 'repack', 'replace', 'rerere', 'reset', 'restore', 'rev-list',
  'rev-parse', 'revert', 'rm', 'shortlog', 'show', 'show-branch', 'show-index', 'show-ref', 'sparse-checkout', 'stage', 'stash', 'status', 'stripspace', 'switch', 'symbolic-ref', 'tag', 'unpack-file', 'unpack-objects', 'update-index',
  'update-ref', 'update-server-info', 'var', 'verify-commit', 'verify-pack', 'verify-tag', 'version', 'whatchanged', 'worktree', 'write-tree',
]);
const gitJoinsWords = (argv, feeds = false) => {
  const bare = withoutInertConfig(argv);
  if (!feeds && bare.length < argv.length && GIT_BUILTIN_PLAIN.has(gitSub(bare))) argv = bare;
  const sub = gitReadSub(argv);
  if (sub === undefined || sub.startsWith('-')) return true;
  return (sub === 'rebase' && argv.some((a) => /^(?:-[A-Za-z]*x|--exec)/.test(a))) || (sub === 'bisect' && argv.includes('run')) || (sub === 'submodule' && argv.includes('foreach'));
};
// a git line that may run a command it was given: the joined-word forms match the whole line; any other subcommand outside the data-only list above matches the pattern against each word, never the whole line (R1-F1: `-C …/claude-pipeline add test/db-refs.test.mjs`
// joins two unrelated words). (an env assignment that names a program is envRunsHit's)
// (a short option carries its value glued on, `-O'pipeline live-db apply'`, `-x'…'`: the word is also tried from each letter of its leading option run, since \b does not hold inside `-Opipeline`)
// #1336: the bodies of the line's heredocs (the parser's spans; the whole line when one cannot be placed: fail closed), as ownStdinText reads them
const heredocBodies = (cmds, raw) => {
  const spans = cmds.heredocSpans;
  if (!Array.isArray(spans)) return [raw];
  return spans.every((sp) => Array.isArray(sp) && sp[1] >= sp[0] && sp[1] <= raw.length) ? spans.map(([a, b]) => raw.slice(a, b)) : [raw];
};
const wordRuns = (c, re, read, bodies = [], feeds = false) => {
  if (baseOf(c.argv[0] ?? '') !== 'git') return false;
  // (R3-B1, R4-B1: the `-C <dir>` globals and `--no-pager` are left out of the whole-line text, wherever they sit in the leading option run: a checkout directory named pipeline would join the later paths. The text is the parsed argv, so no quoting can change what is dropped)
  if (gitJoinsWords(c.argv, feeds)) {
    const kept = [c.argv[0]];
    let i = 1;
    // (R5-B1: a value-taking global option takes its separate value word with it, so that word is never read as an option or the subcommand; the path-valued ones (`-C`, `--git-dir`, `--work-tree`, also in their `=` form) are dropped, `-c` / `--config-env` / `--namespace` / `--super-prefix` keep their value)
    for (; i < c.argv.length && c.argv[i].startsWith('-'); i += 1) {
      const a = c.argv[i];
      if (a === '-C' || a === '--git-dir' || a === '--work-tree') i += 1;
      else if (a === '--no-pager' || a.startsWith('--git-dir=') || a.startsWith('--work-tree=')) continue;
      else {
        kept.push(a);
        if (['-c', '--config-env', '--namespace', '--super-prefix'].includes(a) && i + 1 < c.argv.length) kept.push(c.argv[++i]);
      }
    }
    // (R5-F1, R6-B1, #1324: a here-string target is text the alias shell may read, as in wholeLineTexts, and so is a `<` target that is no plain literal name (a process substitution `<(…)` / zsh `=(…)`, `$…`, a backtick; a literal parenthesis inside a quoted file name is no text); a plain `<` input file name and an output redirect target are only file names)
    const fed = (c.redirects ?? []).filter((r) => r.op === '<<<' || (r.op === '<' && /^[<=]\(|[$`]/.test(r.target ?? ''))).map((r) => r.target ?? '');
    // (#1336: and so is the body of the command's own `<<` / `<<-` heredoc, when a `-c` / `--config-env` (spaced, attached `--config-env=k=V` or glued `-ck=v`: #1343 #1364) can have made the subcommand an alias shell; an option-led `--git-dir=. commit -F - <<EOF` message is no shell input, and neither is a builtin's: `-c user.name=x commit -F - <<EOF`, an alias cannot shadow it; #1394: a message-shape key (commit.cleanup …) keeps that only for `commit` / `tag -F -` with no edit / template / reedit option: R1-B1, R2-B1, R2-F1 of #1405)
    const doc = (c.redirects ?? []).some((r) => r.op === '<<' || r.op === '<<-') && kept.some((a) => a === '-c' || a === '--config-env' || a.startsWith('--config-env=') || /^-c./.test(a)) && !(GIT_BUILTIN_DOC_EXEMPT.has(c.argv[i]) && !gitRunsProgram(c.argv) && configsAreInert(kept, c.argv.slice(i))) ? bodies : [];
    if (re.test(toPosix([...kept, ...c.argv.slice(i), ...fed, ...doc].join(' ')))) return true;
  }
  return gitRunsWord(c.argv, read) && c.argv.some((w) => {
    const x = toPosix(w);
    const run = /^-[A-Za-z]*/.exec(x)?.[0].length ?? 0;
    for (let i = 0; i <= run; i += 1) if (i === 0 || i >= 2) if (re.test(x.slice(i))) return true;
    return false;
  });
};

function findLiveDbApply(cmds, raw) {
  const feeds = feedsShell(cmds);
  for (const c of cmds) {
    if (envRunsHit(c, LIVE_DB_APPLY_RAW)) return true;
    if (editorHeredocHit(cmds, c, raw, LIVE_DB_APPLY_RAW)) return true;
    const read = outputRead(cmds, c, raw);
    if (!feeds && !read && namesOnlyLine(c.argv)) continue;
    const i = c.argv.findIndex((a) => PIPELINE_BIN_NAMES.has(baseOf(a)));
    if (i >= 0) {
      const rest = c.argv.slice(i + 1);
      const at = rest.indexOf('live-db');
      if (at >= 0 && rest.slice(at + 1).includes('apply')) return true;
    }
    if ((i < 0 && c.raw.includes('\\') && LIVE_DB_APPLY_RAW.test(toPosix(c.raw))) || wordRuns(c, LIVE_DB_APPLY_RAW, read, heredocBodies(cmds, raw), feedsFrom(cmds, c, feeds, raw))) return true; 
  }
  return !!cmds.truncated && LIVE_DB_APPLY_RAW.test(toPosix(raw));
}

function findProtectApply(cmds, raw) {
  const feeds = feedsShell(cmds);
  for (const c of cmds) {
    if (envRunsHit(c, PROTECT_APPLY_RAW)) return true;
    if (editorHeredocHit(cmds, c, raw, PROTECT_APPLY_RAW)) return true;
    const read = outputRead(cmds, c, raw);
    if (!feeds && !read && namesOnlyLine(c.argv)) continue;
    const i = c.argv.findIndex((a) => PIPELINE_BIN_NAMES.has(baseOf(a)));
    if (i >= 0) {
      const rest = c.argv.slice(i + 1);
      if (rest.includes('protect') && rest.some((a) => a === '--apply' || a.startsWith('--apply='))) return true;
    }
    if ((i < 0 && c.raw.includes('\\') && PROTECT_APPLY_RAW.test(toPosix(c.raw))) || wordRuns(c, PROTECT_APPLY_RAW, read, heredocBodies(cmds, raw), feedsFrom(cmds, c, feeds, raw))) return true;
  }
  return !!cmds.truncated && PROTECT_APPLY_RAW.test(toPosix(raw));
}

// `pipeline.mjs job start NAME -- <cmd...>` runs <cmd...> for the agent, so judge it as if it were typed directly.
function jobInner(cmd) {
  const a = cmd.argv;
  const i = a.findIndex((w) => PIPELINE_BIN_NAMES.has(baseOf(w)));
  if (i < 0 || a[i + 1] !== 'job' || a[i + 2] !== 'start') return null;
  const d = a.indexOf('--', i + 3);
  const inner = d < 0 ? a.slice(i + 4) : a.slice(d + 1);
  return inner.length ? inner.map(shellQuote).join(' ') : null;
}

// ---- script files ------------------------------------------------------------------------------------

const SHEBANG_PROGRAM = /^#!\s*(?:\S*\/)?(?:env\s+(?:-\S+\s+)*)?(\S+)/;
const INTERP_PROGRAM = /^(?:node|nodejs|deno|bun|tsx|ts-node|python[\d.]*|ruby|perl|php)$/;
// Program text that names a protected path next to something that writes, moves or deletes.
const WRITE_WORDS = String.raw`write|append|unlink|\brm\b|rmSync|rmtree|rmdir|rename|copy|\bcp(?:Sync)?\b|\bmv\b|\bln\b|mkdir|truncate|symlink|chmod|chown|\b[fl]?utimes?(?:Sync)?\b|extractall|>>?\s*['"\w$~/.]|\btee\b|shutil|os\.remove|move|dump|save|replace|\bsed\b|install`;
const WRITE_HINT = new RegExp(`${WRITE_WORDS}|open(?:Sync)?\\s*\\(|\\blink(?:Sync)?\\s*\\(|\\bhardlink_to\\s*\\(`, 'i'); // (`openSync(p, 'w')` truncates as `open(` does, #1141; `linkSync(src, p)` / `os.link(` / `Path.hardlink_to(` hard-link onto p, #1142; `\b` keeps `readlink(` out)
// #1143: JavaScript has no redirect operator, so in JavaScript-family program text the `>` of an arrow `=>` or a comparison (`.filter(row => row.active)`, `n > 0`) is no write. The redirect leg is dropped (every `>` neutralised) only for an
// ALLOWLIST of text: run by a JS interpreter (its own name, or the shebang's) from a file NAMED as JavaScript (a .js/.mjs/.cjs/.ts/.mts/.cts/.jsx/.tsx extension or none: Bun runs a .sh file as shell), whose every import / export-from / require
// names fs, path, url, os, util (bare or `node:`, `fs/promises`) or a .json file (anything else may run a shell or write for the program), with no dynamic `import(`, no `flag` / `flags` option word (`{flag: 'w+'}` truncates what readFileSync
// reads), and none of the words below (an extra fail-closed layer). Every other write word still applies; shell and every other language keep the full rule (`echo x => f` writes there).
const JS_INTERP = /^(?:node|nodejs|deno|bun|tsx|ts-node)$/;
const JS_FILE_EXT = /^(?:\.(?:[cm]?[jt]s|[jt]sx))?$/i;
const JS_PLAIN_MODULE = /^(?:(?:node:)?(?:fs(?:\/promises)?|path|url|os|util)|.*\.json)$/;
const JS_REACHES_OTHER = /child_process|\bexec|\bspawn|\bfork\b|\bshelljs\b|\bBun\b|\bDeno\b|\$\s*`|\bflags?\b|\b(?:eval|Function|vm|binding|dlopen|createRequire|Worker|globalThis|global)\b|\bprocess\s*\[|\\u/;
function jsModulesPlain(text) {
  for (const m of text.matchAll(/\brequire\b(?!\s*\(\s*(?:'([^'\\+]*)'|"([^"\\+]*)")\s*\))|\brequire\s*\(\s*(?:'([^'\\+]*)'|"([^"\\+]*)")\s*\)/g)) {
    const mod = m[3] ?? m[4];
    if (mod === undefined || !JS_PLAIN_MODULE.test(mod)) return false;
  }
  for (const m of text.matchAll(/\bimport\b(?=([\s\S]{0,300}))/g)) { // (a lookahead: the match is the word alone, so the next `import` inside the text is examined too;`import.meta`, `import 'm'`, `import x from 'm'`, `import {a, b} from "m"`; `import(` and every other shape fail)
    const q = text[m.index - 1];
    if ((q === "'" || q === '"' || q === '`') && text[m.index + 6] === q) continue; // (R3-B1: the whole string literal 'import' / "import" / `import`, as in `.filter(r => r.kind === 'import')`; any other mention of the word still fails closed)
    if (/^\s*\.\s*meta\b/.test(m[1])) continue;
    const spec = /^\s*(?:[\w$*\s,{}]*?\bfrom\s*)?(?:'([^'\\+]*)'|"([^"\\+]*)")/.exec(m[1]);
    const mod = spec?.[1] ?? spec?.[2];
    if (mod === undefined || !JS_PLAIN_MODULE.test(mod)) return false;
  }
  for (const m of text.matchAll(/\bfrom\s*(?:'([^'\\]*)'|"([^"\\]*)")/g)) if (!JS_PLAIN_MODULE.test(m[1] ?? m[2])) return false; // (`export * from 'm'`)
  return true;
}
function writeHintIn(text, interp, file) {
  const base = String(file ?? '').split(/[\\/]/).pop();
  const js = JS_INTERP.test(interp ?? '') && JS_FILE_EXT.test(/\.[^.]*$/.exec(base)?.[0] ?? '') && !JS_REACHES_OTHER.test(text) && jsModulesPlain(text);
  return WRITE_HINT.test(js ? text.replace(/=>/g, '= ').replace(/>(?!\s*(?:['"]\s*)?[~/.$]|\s*`[~/.])/g, ' ') : text); // (the `>` of an arrow `=>` is never a redirect, whatever the callback returns: a regex literal, a path-shaped string; a `>` that a path-like start follows stays, with or without an opening quote: a `.mjs` holding the shell line `echo x > ~/f` is still a redirect to the line's readers; `> '2026-01-01'` and a template literal's `${` are comparisons / strings)
}
// Item 5: an inline node -e / -p program that can only READ is described by an ALLOWLIST (no write-hint blocklist can name everything node can do): no run-time part, no word that reaches the process or loads code, every call on a short read-only list,
// `require(` with one literal module. A program that is anything else keeps the rule for any text that names a protected file.
const INLINE_NODE_WORDS = /[`$]|[)\]]\s*\(|\?\.\s*\(|\b(?:new|import|process|Reflect|globalThis|global|this|vm|binding|eval|Function|child_process)\b/;
const INLINE_NODE_BARE = new Set(['require', 'readFileSync', 'existsSync', 'readdirSync', 'String', 'Number', 'Boolean', 'if', 'for', 'while', 'switch', 'catch']);
const INLINE_NODE_QUALIFIED = new Set(['JSON.parse', 'JSON.stringify', 'console.log', 'console.error', 'Object.keys', 'Object.values', 'Object.entries', 'Array.isArray']);
const INLINE_NODE_METHODS = new Set(['readFileSync', 'existsSync', 'readdirSync', 'map', 'filter', 'find', 'some', 'every', 'forEach', 'reduce', 'sort', 'flat', 'join', 'split', 'slice', 'includes', 'startsWith', 'endsWith', 'trim', 'match', 'test', 'toFixed', 'padStart', 'padEnd', 'indexOf', 'lastIndexOf', 'concat']);
// (#359 C) `require('PATH.json')` with one plain literal: the words of the path (`-move-`, `-save-`) are not program words
const INLINE_REQUIRE_JSON = /(?=require)(?<![\p{L}\p{N}_$]|\.\s*)require\((['"])[\w./~@ -]*\.json\1\)/gu;
// R1-B1 (#737): readFileSync(PATH) or readFileSync(PATH, 'encoding'): the second argument, when there is one, is a plain string literal. An options object (inline, held in a variable, spread in) can carry `flag: 'w+'`, which truncates the file it
// reads. `args` is the text after the opening parenthesis; a closing parenthesis that never comes, a spread, or an unquoted `/` (a regex literal the scan could misread) is not read-only.
function readFileSyncArgsPlain(args) {
  const parts = [''];
  let depth = 0;
  for (let i = 0; i < args.length; i++) {
    const ch = args[i];
    if (ch === "'" || ch === '"') {
      const end = args.indexOf(ch, i + 1);
      if (end < 0 || args.slice(i, end).includes('\\')) return false;
      parts[parts.length - 1] += args.slice(i, end + 1);
      i = end;
      continue;
    }
    if (ch === '/' || (ch === '.' && args.startsWith('...', i))) return false;
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) return ch === ')' && parts.length <= 2 && (parts.length === 1 || /^\s*(?:'[^']*'|"[^"]*")\s*$/.test(parts[1]));
      depth--;
    }
    if (ch === ',' && depth === 0) parts.push('');
    else parts[parts.length - 1] += ch;
  }
  return false;
}
function inlineNodeReadOnly(written, oneSingleQuoted) {
  if (/\\u/i.test(written)) return false; // (R2-F1: an identifier escape, `fs` for `fs`, hides a name from every word scan below; `'\n'` and other escapes stay allowed)
  // (#359 C) in one whole single-quoted word the shell expands no `$`, so `$|` and `$/` are regex end anchors (`$//` and `$/*` start a comment, which would hide a call)
  const prog = (oneSingleQuoted ? written.replace(/\$(?=\||\/(?![/*]))/g, '') : written).replace(INLINE_REQUIRE_JSON, 'require($1x.json$1)');
  if (INLINE_NODE_WORDS.test(prog) || WRITE_HINT.test(prog.replace(/[<>=]/g, ' '))) return false; // (a write name is refused even as a callback: .map(fs.unlinkSync))
  if (/\brequire\b(?!\s*\(\s*(?:'[^'\\]*'|"[^"\\]*")\s*\))/.test(prog)) return false; // (every `require` is a call with one plain string)
  for (const r of prog.matchAll(/\brequire\s*\(\s*(?:'([^'\\]*)'|"([^"\\]*)")\s*\)/g)) {
    const mod = r[1] ?? r[2];
    if (!(['fs', 'node:fs', 'path', 'node:path'].includes(mod) || mod.endsWith('.json'))) return false;
  }
  // R1-B2 (#737): the fs module is used only as a direct call to readFileSync / existsSync / readdirSync (`require('fs').readFileSync(`), or held in `const NAME = require('fs')` (nothing else follows it) whose every later use is such a call; the `fs`
  // node -e predefines is held the same way. A function taken from it and not called (`.map(fs.openSync)`, `const readFileSync = require('fs').openSync`, `const {openSync: x} = require('fs')`, `{m: require('fs').openSync}`) is called later by something the call scan does not see.
  const fsCall = /^\s*\.\s*(?:readFileSync|existsSync|readdirSync)\s*\(/;
  const fsOwn = []; // (text ranges that are the require itself or its declaration)
  const fsNames = new Set(['fs']);
  for (const r of prog.matchAll(/\brequire\s*\(\s*(?:'(?:node:)?fs'|"(?:node:)?fs")\s*\)/g)) {
    const end = r.index + r[0].length;
    fsOwn.push([r.index, end]);
    if (fsCall.test(prog.slice(end))) continue;
    const decl = /(?<![\p{L}\p{N}_$.])(?:const|let|var)\s+([\p{L}_][\p{L}\p{N}_]*)\s*=\s*$/u.exec(prog.slice(0, r.index));
    if (!decl || !/^\s*(?:;|$)/.test(prog.slice(end))) return false;
    fsNames.add(decl[1]);
    fsOwn.push([decl.index, r.index]);
  }
  for (const name of fsNames) {
    for (const o of prog.matchAll(new RegExp(`(?<![\\p{L}\\p{N}_$])${name}(?![\\p{L}\\p{N}_$])`, 'gu'))) {
      if (fsOwn.some(([x, y]) => o.index >= x && o.index < y)) continue;
      if (!fsCall.test(prog.slice(o.index + name.length))) return false;
    }
  }
  for (const r of prog.matchAll(/([\p{L}_][\p{L}\p{N}_]*(?:\s*\.\s*[\p{L}_][\p{L}\p{N}_]*)*)\s*\(/gu)) {
    const before = prog.slice(0, r.index).trimEnd();
    if (/(?:^|\.)readFileSync$/.test(r[1].replace(/\s+/g, '')) && !readFileSyncArgsPlain(prog.slice(r.index + r[0].length))) return false;
    if (before.endsWith('.')) { // (a method after something: `).readFileSync(`, `/x/.test(`, `?.(` is no allowed shape)
      if (before.endsWith('?.') || !INLINE_NODE_METHODS.has(r[1].split(/\s*\.\s*/).at(-1))) return false;
      continue;
    }
    const name = r[1].replace(/\s+/g, '');
    if (name.includes('.') ? !(INLINE_NODE_QUALIFIED.has(name) || /^Math\.[A-Za-z]+$/.test(name) || INLINE_NODE_METHODS.has(name.split('.').at(-1))) : !INLINE_NODE_BARE.has(name)) return false;
  }
  return true;
}

// `bash f.sh`, `source f`, `./f`, `node f.mjs`, `python f.py`: the file is read (up to 1 MB) and judged like the same text
// typed on the line. A shell script that exists but cannot be read is denied; a missing file runs nothing; a
// program run by path, an interpreter file that cannot be read, a node_modules package and the pipeline's own
// installed files are not judged (the installed CLI legitimately names its own settings).
function judgeScriptFile(sf, dirs, ctx, opts, scanRaw = '', keepBackslash = false) {
  if (sf.kind === 'sqllines') return judgeSqlLines(sf, dirs, ctx, opts);
  if (sf.joined) return judgeJoinedScripts(sf, dirs, ctx, opts, scanRaw);
  if (sf.ambiguous) return judgeCandidateScripts(sf, dirs, ctx, opts, scanRaw);
  // expandRefs turns \ into / (Windows paths), but off Windows a backslash is part of the file name: judge that reading too
  if (!keepBackslash && mayHoldBackslash(sf.file, ctx)) {
    const v = judgeScriptFile(sf, dirs, ctx, opts, scanRaw, true);
    if (v) return v;
  }
  // a candidate is a final path (a glob match, or a word already expanded): the shell never expands it a second time
  const e = sf.candidate ? (keepBackslash ? sf.file : toPosix(sf.file)) : keepBackslash ? expandKeepingBackslash(sf.file, ctx) : expandRefs(sf.file, ctx);
  if (!sf.candidate && /[$`]/.test(e)) {
    // named at run time: the textual rules on the whole line still apply. Quoting is lost (`'x$y.sh'` reads as `x$y.sh`), so the word as written is judged too if it is a file
    return keepBackslash ? null : judgeScriptFile({ kind: sf.kind, family: sf.family, file: sf.file, candidate: true }, dirs, ctx, opts);
  }
  // every directory the command may run in (the cwd and each `cd` target) that holds the file: any of them may be the one that runs
  const seen = new Set();
  for (const d of isAbs(e) ? [''] : dirs) {
    const abs = isAbs(e) ? pathsFor().normalize(e) : pathsFor().join(d, e);
    if (seen.has(abs)) continue;
    seen.add(abs);
    // a script the line itself wrote (or may have written) before this command is judged on every content it may hold, as well as on the file as it is now
    if (!sf.noWrites) {
      const w = writtenTo(ctx.frames, abs, { exists: (x) => ctx.api.existsSync(x), readText: ctx.readText, ignoreUnmodelled: sf.startup === true || ctx.ignoreUnmodelled });
      if (w) {
        if (w.viaUnmodelled) ctx.budget.unmodelledSeen = (ctx.budget.unmodelledSeen ?? 0) + 1;
        const r = judgeWrittenScript(w, sf, abs, d || ctx.cwd, ctx, opts, scanRaw);
        if (r) return r;
      }
    }
    if (!ctx.api.existsSync(abs)) continue;
    const v = judgeFoundScript(sf, abs, d || ctx.cwd, ctx, opts);
    if (v) return v;
  }
  return null;
}

// #89 t2: do the line's writes reach a file the manager reads (package.json, a configuration file)? Asked like the plain-script path asks about a script file (judgeScriptFile): 'known' is a write that names the file;
// 'maybe' is one it cannot (a target only known at run time, a link it cannot follow, an extraction below a directory). A file that is missing is NOT "something an unmodelled command may have created" here (a rc file is usually missing, and the
// existing run.sh of `node -e '...' && bash run.sh` is not either): only the writes themselves count.
// A write that may reach the file but is certain to hold nothing the guard minds (a copy from a source that does not exist) is none; one whose text or source refers to a protected path is refused as a known write.
function pkgFileWritten(ctx, abs) {
  if (writtenTo(ctx.frames, abs, { exists: (x) => ctx.api.existsSync(x), readText: ctx.readText, ignoreUnmodelled: true, foldCase: true })?.named) return 'known';
  const w = writtenTo(ctx.frames, abs, { exists: (x) => x === abs || ctx.api.existsSync(x), readText: ctx.readText, ignoreUnmodelled: ctx.ignoreUnmodelled === true, genericAsUnknown: true, foldCase: true });
  if (!w) return null;
  const now = ctx.readText(abs); // (what the file holds now is no write: a target only known at run time leaves it as it is, and its own words are not the line's, whether it stands alone or in front of an append)
  const added = (t) => (typeof now === 'string' && now !== '' ? t.split(now).join('') : t);
  const sources = w.files.map((f) => ctx.readText(f)).filter((t) => typeof t === 'string');
  const dirs = [pathsFor().dirname(abs)];
  if ([...w.texts, ...w.joined.map(added), ...sources].some((t) => SENSITIVE_WORDS.test(t) || makeMatchers(ctx).rawHit(t, dirs))) return 'known';
  return w.unknown || w.pieces || w.authored || w.programs.length || w.scans.length || w.texts.length || sources.length ? 'maybe' : null;
}
// #81 t9: `npm run deploy`, `npm test`, `pnpm ship`, `yarn run x`, `bun run x` run the text package.json holds for the script (and its pre / post hooks, with the words after `--` appended), in the
// package's directory: judged like `bash -c TEXT` run there. See package-scripts.mjs. A script or directory only known at run time is left to the textual rules on the whole line (as a script named
// at run time is); a setting that moves the package.json (npm_config_prefix, INIT_CWD, PNPM_* ...) is refused, as which package.json the manager reads is then unknown.
function judgePackageScripts(c, dirs, ctx, opts, scanRaw = '') {
  if (!c.argv.length) return null;
  const call = pmCall(c.argv.map((w) => expandRefs(w, ctx)));
  if (!call) return null;
  const mover = call.mover ? call.mover : pmMoverName([...Object.keys(ctx.vars), ...ctx.unknownVars, ...ctx.pickUnknown, ...Object.keys(c.env ?? {})]) ?? ((ctx.nameRun ??= new Map()).get(scanRaw) ?? ctx.nameRun.set(scanRaw, nameAtRunTimeIn(scanRaw)).get(scanRaw) ? 'a variable named at run time' : null);
  if (call.unresolved) return deny('package script: ' + call.unresolved);
  if (mover) return deny(`package script: ${mover} may point the package manager at another package.json or configuration, so which script \`${c.argv.slice(0, 4).join(' ')}\` runs cannot be verified. Run it without it (set the directory with --prefix)`);
  if (pkgOwnWrite(ctx.budget)) return deny(`package script: an earlier command on the line (npm pkg set, npm set-script, npm config set, npm init ...) changes package.json or the package manager's configuration before \`${c.argv.slice(0, 4).join(' ')}\` reads them, so which script it runs cannot be verified. Run it in a command of its own`);
  if (call.dynamic || call.dirDynamic) { // (a script or directory only known at run time cannot be read: refused when the line refers to a protected file, as for `bash $F`)
    return dirs.some((d) => makeMatchers(ctx).rawHit(scanRaw, [d])) ? deny('package script: the script (or directory) `' + c.argv.slice(0, 4).join(' ') + '` runs is only known at run time and the line refers to a protected pipeline file, so what it runs cannot be verified. Name the script.') : null;
  }
  const seen = new Set();
  for (const d of dirs) {
    const mentionsGuarded = () => makeMatchers(ctx).rawHit(scanRaw, [d]) || SENSITIVE_WORDS.test(String(scanRaw).replace(/['"`\\]/g, ''));
    const plan = packageScripts(call, {
      cwd: d, home: ctx.homePosix, nodePrefix: ctx.nodePrefix, readText: ctx.readText, pathExists: (x) => ctx.api.existsSync(x), lexists: ctx.api.lexists, readDir: ctx.readDir, cache: (ctx.budget.pkgCache ??= new Map()), p: pathsFor(), tick: () => checkDeadline(ctx.budget),
      written: (abs) => pkgFileWritten(ctx, abs),
      mentionsGuarded,
      lineNames: () => lineNames(scanRaw),
    });
    if (plan.refuse) return deny(plan.refuse);
    const marked = pkgMarkersFor(ctx.budget, pmStartDirs(call, [d], ctx.homePosix, pathsFor()), { pathExists: (x) => ctx.api.existsSync(x), real: (q) => realResolve(q, ctx.api), p: pathsFor() });
    if (marked === 'known' || (marked === 'maybe' && mentionsGuarded())) return deny(`package script: an earlier command on the line (mkdir, touch, rm, mv, cp, ln ...) ${marked === 'known' ? 'creates, removes or renames' : 'may create, remove or rename (a path only known at run time), while the line mentions a guarded operation,'} a package.json, node_modules, server.js, binding.gyp or configuration file that \`${c.argv.slice(0, 4).join(' ')}\` depends on (in the package's directory or above it), so which script it runs cannot be verified. Run it in a command of its own`);
    for (const run of plan.runs ?? []) {
      const key = `${run.file}\u0000${run.label}\u0000${run.text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // (#89 t3: `npm explore PKG -- bash run.sh` runs a file inside node_modules on purpose: that package's files are judged, which a program run by path in node_modules otherwise is not)
      // (the manager puts every node_modules/.bin from the package's directory upward on the PATH of the script's commands: _scriptBinDir; a bare command name in it may be one of those bins)
      const r = judgeScriptText(run.text, { kind: 'shell', file: run.label }, run.file, run.dir, ctx, { ...opts, _scriptBinDir: run.binDir ?? run.dir, ...(run.pkgDir ? { _pkgDir: run.pkgDir } : {}) });
      if (r) return r;
    }
    // (yarn / pnpm / bun NAME with no script of that name run node_modules/.bin/NAME)
    if (call.bin && !(plan.runs ?? []).some((r) => r.name === call.main)) {
      const r = judgeBinScript(call.bin, [d], ctx, opts, scanRaw);
      if (r) return r;
    }
  }
  return null;
}

// #81 t9: the shell script node_modules/.bin/NAME of a bare name a package runner (or yarn / pnpm / bun) runs. judgeFoundScript leaves node_modules alone, as it should for packages' own programs, so a
// bin that starts with a shell shebang (or none) is judged here; a program in another language is not. An install earlier on the line may add it: refused when the line refers to a protected path.
function judgeBinScript(name, dirs, ctx, opts, scanRaw = '', quiet = false, lookups = null, only = false) {
  // (`lookups`: places to look for the bin from besides the directory it runs in -- a package runner's --prefix --, each judged as run in every dir of `dirs`; `only`: instead of that directory)
  for (const [d, l] of dirs.flatMap((x) => [...(only ? [] : [[x, x]]), ...(lookups ?? []).map((y) => [x, pathsFor().resolve(x, y)])])) {
    const bin = localBin(name, { cwd: l, pathExists: (x) => ctx.api.existsSync(x), p: pathsFor(), written: (x) => writtenTo(ctx.frames, x, { exists: (y) => ctx.api.existsSync(y), readText: ctx.readText, ignoreUnmodelled: true }) });
    if (!bin) {
      if (!quiet && ctx.budget.pkgBinsDirty && (makeMatchers(ctx).rawHit(scanRaw, [d]) || SENSITIVE_WORDS.test(String(scanRaw).replace(/['"`\\]/g, '')))) return deny(`package script: an earlier install on the line may add node_modules/.bin/${name}, and the line refers to a protected pipeline file, so what it runs cannot be checked; run the install in a command of its own`);
      continue;
    }
    // (a bin the line itself writes -- replacing the program with a shell script -- is judged on what the line puts there, as the git guard does)
    const wr = writtenTo(ctx.frames, bin, { exists: (y) => ctx.api.existsSync(y), readText: ctx.readText, ignoreUnmodelled: true });
    if (wr) {
      const r = judgeWrittenScript(wr, { kind: 'exec', file: bin, candidate: true }, bin, d, ctx, opts, scanRaw);
      if (r) return r;
    }
    // (what decides is the file's first bytes alone, binIsProgram: not the extension, not where a link leads. A file that cannot be read is refused, as a shell script that cannot be read is)
    const text = ctx.readText(bin);
    if (typeof text !== 'string') {
      if (!ctx.api.existsSync(bin) || ctx.readDir(bin)) continue; // (missing: nothing runs; a directory: a shell cannot run it)
      const head = ctx.readHead(bin);
      if (typeof head !== 'string') return deny(`cannot read node_modules/.bin/${name} (${bin}: missing permission), so whether it is a shell script and what it runs cannot be verified`);
      if (!binIsProgram(head, binSite(bin, d, (x) => ctx.api.existsSync(x), pathsFor()))) return deny(`${bin} is too large to verify (over 1 MB), so what it runs cannot be known`);
      continue;
    }
    if (binIsProgram(text, binSite(bin, d, (x) => ctx.api.existsSync(x), pathsFor()))) continue;
    const r = judgeScriptText(text, { kind: 'shell', file: bin }, bin, d, ctx, opts); // (a bin runs where the manager runs, in the caller's directory, not in node_modules/.bin)
    if (r) return r;
    const ri = judgeBinInterpreters(bin, text, d, ctx, opts);
    if (ri) return ri;
  }
  return null;
}
// R2-B1: the shebang of an opened bin names a file the project controls (binInterpreter): THAT file runs, with the bin as its argument, so it is judged as the bin is (a shell script unless it is itself a program), and the one
// its own shebang names after it. A loop or a chain of more than MAX_BIN_INTERPRETERS cannot be verified: refused.
function judgeBinInterpreters(bin, text, d, ctx, opts) {
  const site = binSite(bin, d, (x) => ctx.api.existsSync(x), pathsFor());
  const seen = new Set([bin]);
  for (let cur = text; ;) {
    const interp = binInterpreter(cur, site);
    if (!interp) return null;
    if (seen.has(interp) || seen.size > MAX_BIN_INTERPRETERS) return deny(`${bin} runs through the interpreter ${interp}, which loops back or sits in a chain of more than ${MAX_BIN_INTERPRETERS} interpreters, so what it runs cannot be verified`);
    seen.add(interp);
    if (!ctx.api.existsSync(interp) || ctx.readDir(interp)) return null; // (missing: execve fails, nothing runs)
    const itext = ctx.readText(interp);
    if (typeof itext !== 'string') return deny(`cannot read the interpreter ${interp} of ${bin} (missing permission or larger than 1 MB), so what it runs cannot be verified`);
    if (binIsProgram(itext, site)) return null;
    const r = judgeScriptText(itext, { kind: 'shell', file: interp }, interp, d, ctx, opts);
    if (r) return r;
    cur = itext;
  }
}

// Several files that feed ONE shell (`cat a b | bash`): the shell reads their texts one after the other, so they are judged joined, in the order
// the command names them, repeats included (a protected name split across them is one name). `scan`: the text a rewriting command prints from
// them (in an order we do not know): refused when the joined text refers to a protected file or switch, read in either order. Run in every
// directory the command may be in; a file that is missing there prints nothing, and the pipeline's own installed files are not judged (as above).
function judgeJoinedScripts(sf, dirs, ctx, opts, scanRaw = '') {
  const readings = [false];
  if (sf.joined.some((w) => mayHoldBackslash(w, ctx))) readings.push(true); // a backslash is a file name character off Windows: judge that reading too
  const seen = new Set();
  for (const keepBackslash of readings) {
    const names = sf.joined.map((w) => {
      const e = keepBackslash ? expandKeepingBackslash(w, ctx) : expandRefs(w, ctx);
      return /[$`]/.test(e) ? toPosix(w) : e; // named at run time: the word as written (the textual rules on the whole line still apply)
    });
    for (const d of dirs) {
      const abss = names.map((e) => (isAbs(e) ? pathsFor().normalize(e) : pathsFor().join(d, e)));
      const key = abss.join('\u0000');
      if (seen.has(key)) continue;
      seen.add(key);
      const parts = [];
      // (`pieces`: static text a producer prints between the files, in stream order -- scriptFeedsOf; the files are abss in that order)
      let fi = 0;
      for (const pc of sf.pieces ?? sf.joined.map((file) => ({ file }))) {
        if (Object.hasOwn(pc, 'text')) { parts.push([pc.text]); continue; }
        const abs = abss[fi++];
        if (ctx.trusted(abs) || ctx.trusted(realResolve(abs, ctx.api)) || inNodeModules(abs, opts)) continue;
        checkDeadline(ctx.budget);
        const exists = ctx.api.existsSync(abs);
        const text = exists ? ctx.readText(abs) : null;
        if (exists && typeof text !== 'string') {
          if (sf.kind === 'shell') return deny(`cannot read the script ${abs} (missing permission, a directory or larger than 1 MB), so what it runs cannot be verified`);
          const head = ctx.readHead(abs);
          if (typeof head === 'string') return deny(`${abs} is too large to verify (over 1 MB), so what it feeds a shell cannot be known`);
        }
        // Why: a part the line writes before this command may hold what those writes put there, not what is on disk now (Codex review 3 of #50): every text it
        // may hold is joined with every text of the others; a content only known at run time is judged as for a single script (judgeWrittenScript)
        let cands = null;
        // (`own`: the line's own writes the guard places; `any`: also a command that may write anything, eval, a program the guard does not model)
        const own = writtenTo(ctx.frames, abs, { exists: (x) => ctx.api.existsSync(x), readText: ctx.readText, ignoreUnmodelled: true });
        const wr = own ?? writtenTo(ctx.frames, abs, { exists: (x) => ctx.api.existsSync(x), readText: ctx.readText, ignoreUnmodelled: sf.startup === true || ctx.ignoreUnmodelled });
        if (wr) {
          cands = own ? writtenCandidates(own, typeof text === 'string' ? text : null, (q) => ctx.readText(q), exists) : null;
          // (a part the line itself rewrites with a text the guard cannot build: the stream cannot be rebuilt; Codex recheck of a5c0e5a)
          if (own && cands === null && sf.kind !== 'scan') return deny(`${abs} is rewritten earlier on the line with a text that cannot be worked out, and it is fed to one program together with other files, so what runs cannot be verified`);
          if (cands === null) {
            const r = judgeWrittenScript(wr, sf, abs, d || ctx.cwd, ctx, opts, scanRaw);
            if (r) return r;
          }
        }
        if (cands === null) {
          if (typeof text !== 'string') continue; // missing (or unreadable data): it prints nothing we can judge
          cands = [text];
        }
        countScript(ctx.budget);
        parts.push(cands);
      }
      if (!parts.length) continue;
      const joins = joinedReadings(parts);
      const back = sf.kind === 'scan' ? joinedReadings([...parts].reverse()) : [];
      if (joins === null || back === null) return deny(`${sf.file} may hold too many texts together (files the line writes first), so what they run when fed to one program cannot be verified`);
      for (const joined of new Set([...joins, ...back])) {
        if (!joined) continue;
        if (sf.kind === 'scan') {
          const m = makeMatchers(ctx);
          if (variantsOf(joined).some((v) => setsAdmin(v, ctx.platform) || hasDisableAll(v)) || SENSITIVE_WORDS.test(joined) || m.rawHit(joined, [d || ctx.cwd])) {
            return deny(`${sf.file} are read by a command that feeds a shell, and refer to a protected pipeline file or switch, so what the shell runs cannot be verified (${PROTECTED_MSG})`);
          }
          continue;
        }
        // Why: the fed text of an interpreter (`cat a b | node`) is one program, judged as program text like a single `node f.mjs`
        if (sf.kind === 'interp') {
          const r = judgeScriptText(joined, sf, abss.join(' '), d || ctx.cwd, ctx, opts);
          if (r) return r;
          continue;
        }
        // (a database client reads the files as ONE stream: the escapes are read from the joined text)
        const joinedText = sf.kind === 'sql' ? sqlShellEscapes(joined, { family: sf.family, sources: abss }).join('\n') : joined;
        if (!joinedText) continue;
        const r = evaluateBashForFiles(joinedText, { ...opts, cwd: d || ctx.cwd, _depth: (opts._depth ?? 0) + 1, _cdpath: opts._cdpath === true || ctx.cdpath === true, _startup: ctx.startup });
        if (r.decision === 'deny') return deny(`the scripts ${sf.file} would run: ${r.reason}`);
      }
    }
  }
  return null;
}

// Shell lines a database client's options or SQL text run (`-c '\! cmd'`, `-o '|cmd'`, a write): judged like a script of those lines.
function judgeSqlLines(sf, dirs, ctx, opts) {
  if (!sf.lines.length) return null;
  // (every directory the command may run in: a relative write target lands in any of them)
  for (const d of new Set(dirs.length ? dirs : [""])) {
    const r = evaluateBashForFiles(sf.lines.join("\n"), { ...opts, cwd: d || ctx.cwd, _depth: (opts._depth ?? 0) + 1, _cdpath: opts._cdpath === true || ctx.cdpath === true, _startup: ctx.startup });
    if (r.decision === "deny") return deny(`the SQL client's input would run: ${r.reason}`);
  }
  return null;
}

// A node_modules file is a package's own program, not judged -- except inside the package directory an `npm explore` runs its command in (opts._pkgDir)
const inNodeModules = (abs, opts) => /\/node_modules\//.test(abs) && !(opts?._pkgDir && (abs === opts._pkgDir || abs.startsWith(`${opts._pkgDir}/`)));
// R17: the directory part of the word a script was started with, as written (`./scripts/run.sh` -> `./scripts`), is a literal cd target (`.` / `..` / `/` `./` `../` prefixed)
const selfDirLiteral = (w, cdpath) => { const i = w.lastIndexOf('/'); return i >= 0 && cdTargetLiteral(i === 0 ? '/' : w.slice(0, i), cdpath); };
// (#904) see pathRunRefusal in git-policy.mjs: the same rule, the same reason. The word is looked up in every directory the command may start in (and each joined with the entry's own change of directory); the candidates are the
// reading the files guard already has of a plain program run by path. Only a modelled write counts (ignoreUnmodelled), so an unrelated program earlier on the line refuses nothing new.
function entryStarts(entry, dirs, ctx) {
  if (typeof entry.chdir !== 'string') return dirs;
  const P = pathsFor();
  const cd = expandRefs(entry.chdir, ctx);
  return /[$`]/.test(cd) ? dirs : unique([...dirs, ...dirs.map((d) => (isAbs(cd) ? P.normalize(cd) : P.join(d, cd)))]);
}
function pathRunRefusal(entry, dirs, ctx, opts) {
  const rec = entry.rec;
  const e = expandRefs(rec.file, ctx);
  if (/[$`*?[]/.test(e)) return null; // still only known at run time: as a plain `$X/tool`
  const name = baseOf(rec.file);
  const P = pathsFor();
  const starts = entryStarts(entry, dirs, ctx);
  const refuse = () => deny(rec.lookup ? `the command \`${rec.lookup}\` finds the file \`${rec.file}\` on a PATH this line sets, but that file is named like the \`${name}\` command, so the guard reads it as \`${name}\` and never reads the file. Rename the script, or run it as \`sh ${rec.file}\` so the guard can read it.` : `the program \`${rec.file}\` is run by its path but named like the \`${name}\` command, so the guard reads it as \`${name}\` and never reads the file. Rename the script, or run it as \`sh ${rec.file}\` so the guard can read it.`);
  const seen = new Set();
  for (const d of isAbs(e) ? [''] : starts) {
    checkDeadline(ctx.budget);
    const abs = isAbs(e) ? P.normalize(e) : P.join(d, e);
    if (seen.has(abs)) continue;
    seen.add(abs);
    if (ctx.trusted(abs) || inNodeModules(abs, opts)) continue;
    if (writtenTo(ctx.frames, abs, { exists: (x) => ctx.api.existsSync(x), readText: ctx.readText, ignoreUnmodelled: true }) !== null) return refuse();
    if (!ctx.api.existsSync(abs)) continue;
    const real = realResolve(abs, ctx.api);
    if (ctx.trusted(real) || /\/node_modules\//.test(real)) continue;
    if (ctx.readDir(abs)) continue; // a directory cannot be run
    let head = ctx.readHead(abs);
    if (typeof head !== 'string') { const t = ctx.readText(abs); if (typeof t === 'string') head = t.slice(0, 512); }
    if (typeof head !== 'string') continue; // exists but cannot be read: as a program run by path today
    if (!head.startsWith('#!') && head.includes('\u0000')) continue; // a binary
    return refuse();
  }
  return null;
}
// (#942) A bare command name on a line that sets PATH runs the first file of that name in the directories the line sets (see lineSetDirs; the hook's own PATH is not looked in). A file found there is judged like the same program run by its path:
// a text file under a name the guard reads by name is refused (pathRunRefusal), any other program is read as a script (a system bin, as for a path, is not). A directory only known at run time on a line that refers to a protected file is refused,
// as for `source`. Not found in the line's directories: the command is judged as before.
function barePathLookup(c, cmds, dirs, ctx, opts, scanRaw) {
  const entries = c.bareRuns ?? [];
  if (!entries.length || !lineBindsPath(cmds)) return null;
  const P = pathsFor();
  const values = pathValuesOf(c, cmds, { keepEmpty: true });
  let unknown = false;
  const seen = new Set();
  for (const e of entries) {
    for (const d of entryStarts(e, dirs, ctx)) {
      const lines = lineSetDirs(values, (w) => expandRefs(w.replace(/^\$\{?PWD\}?(?=\/|$)/, d || ctx.cwd), ctx)); // ($PWD is the directory the program is looked up from)
      if (lines.dynamic) unknown = true;
      for (const comps of lines.values) {
        for (const comp of comps) {
          checkDeadline(ctx.budget);
          const file = P.join(isAbs(comp) ? P.normalize(comp) : P.join(d, comp), e.name);
          if (writtenTo(ctx.frames, file, { exists: (x) => ctx.api.existsSync(x), readText: ctx.readText, ignoreUnmodelled: true }) === null && (!ctx.api.existsSync(file) || ctx.readDir(file))) continue; // (a file an earlier command on the line writes is found too)
          if (!seen.has(file) && pathRunRecord([file])) {
            seen.add(file);
            let v = null;
            if (e.byName) v = pathRunRefusal({ rec: { file, lookup: e.name } }, [''], ctx, opts);
            else if (e.final) {
              const outer = ctx.execCmd;
              ctx.execCmd = { c, cmds, env: ctx.env, inherited: (n) => opts._startup?.[n] ?? [] }; // (#1085: the same startup context as a program run by its path, so a BASH_ENV of the hook's environment is read)
              try { v = judgeScriptFile({ kind: 'exec', file, candidate: true }, dirs, ctx, opts, scanRaw); } finally { ctx.execCmd = outer; }
            }
            if (v) return v;
          }
          break; // (the first file of that name runs)
        }
      }
    }
  }
  if (unknown && makeMatchers(ctx).rawHit(scanRaw, dirs)) return deny(`a directory this line sets PATH to is only known at run time ($VAR / $(...)) and the line refers to a protected pipeline file, so which program \`${entries.at(-1).name}\` runs cannot be verified. Write the PATH directories out, or run the program by its path.`);
  return null;
}
// One existing script file (`abs`, found in directory `dir`).
function judgeFoundScript(sf, abs, dir, ctx, opts) {
  if (ctx.trusted(abs) || ctx.trusted(realResolve(abs, ctx.api)) || inNodeModules(abs, opts)) return null;
  checkDeadline(ctx.budget);
  const text = sf.kind === 'exec' && !sf.candidate && ctx.execCmd ? crlfDirectRunText(ctx.readText(abs), ctx.execCmd.c, ctx, sf.file, opts.typedLine === true) : ctx.readText(abs); // (#1112: a CRLF script run directly by its path is read as LF on win32, only when the Bash tool's own typed line runs it: opts.typedLine, see evaluateBashForFiles)
  if (typeof text !== 'string') {
    if (sf.candidate && ctx.readDir(abs)) return null; // a shell cannot run a directory
    if (sf.kind === 'shell' || sf.whole) return deny(`cannot read the script ${sf.file} (missing permission, a directory or larger than 1 MB), so what it runs cannot be verified`);
    // over the read cap: a program run by path is peeked at (a shell script is refused, a binary or an interpreter file is not
    // ours to judge); text a rewriting command computes from a file we cannot read cannot be scanned
    if (sf.kind === 'exec' || sf.kind === 'scan' || sf.kind === 'sql') {
      const head = ctx.readHead(abs);
      if (typeof head === 'string' && (sf.kind === 'scan' || sf.kind === 'sql' || isShellHead(head))) return deny(`${sf.file} is too large to verify (over 1 MB), so what it runs (or feeds a shell) cannot be known`);
    }
    return null;
  }
  return judgeScriptText(text, sf, abs, dir, ctx, opts);
}

// The text of a script file (as read, or as the line writes it), judged by what kind of file it is.
function judgeScriptText(text, sf, abs, dir, ctx, opts) {
  countScript(ctx.budget); // every script read and judged counts, named or candidate: the work multiplies with each level
  if (sf.kind === 'scan') {
    // text a command rewrites on its way to a shell (sed, awk, base64 ...) is computed at run time: a file that names a protected file or switch is refused
    if (variantsOf(text).some((t) => setsAdmin(t, ctx.platform) || hasDisableAll(t)) || SENSITIVE_WORDS.test(text) || makeMatchers(ctx).rawHit(text, [dir])) {
      return deny(`${sf.file} is read by a command that feeds a shell, and refers to a protected pipeline file or switch, so what the shell runs cannot be verified (${PROTECTED_MSG})`);
    }
    return null;
  }
  // Why: psql / mysql / sqlite3 run only the shell escapes in their input (\! , \g |cmd, .shell ...): those lines are judged like a script
  if (sf.kind === 'sql') {
    const esc = sqlShellEscapes(text, { family: sf.family, sources: [abs] }).join('\n');
    if (!esc) return null;
    const r = evaluateBashForFiles(esc, { ...opts, cwd: dir, _depth: (opts._depth ?? 0) + 1, _cdpath: opts._cdpath === true || ctx.cdpath === true, _startup: ctx.startup });
    return r.decision === 'deny' ? deny(`the input ${sf.file} would run: ${r.reason}`) : null;
  }
  let kind = sf.kind;
  let interp = sf.interp;
  if (kind === 'exec') {
    if (!text.startsWith('#!') && text.slice(0, 512).includes('\u0000')) return null; // a binary (the test binIsProgram uses: a shebang line makes it a script whatever follows)
    interp = (SHEBANG_PROGRAM.exec(text)?.[1] ?? '').split('/').pop();
    kind = INTERP_PROGRAM.test(interp) ? 'interp' : 'shell';
    // Why: the kernel starts the shebang's shell, which reads the startup files its options ask for (`#!/bin/bash -l`, `#!/bin/zsh`): judged like `bash -l f` / `zsh f`
    const sh = kind === 'shell' && ctx.execCmd ? shebangShell(text) : null;
    if (sh) {
      const { c, cmds, env, inherited } = ctx.execCmd;
      for (const st of startupFilesOf({ ...c, argv: [...sh, abs] }, cmds, { env, inherited })) {
        const v = ctx.judgeStartupFile(st);
        if (v) return v;
      }
    }
  }
  if (kind === 'shell') {
    const r = evaluateBashForFiles(text, { ...opts, cwd: dir, _depth: (opts._depth ?? 0) + 1, _cdpath: opts._cdpath === true || ctx.cdpath === true, _startup: ctx.startup, ...(sf.runsAsScript && sf.freshBash ? { _bashState: undefined } : {}), ...(sf.runsAsScript ? { _selfBash: abs, _selfZero: abs, _selfAbs: isAbs(expandRefs(String(sf.file), ctx)), _selfDirLit: selfDirLiteral(expandRefs(String(sf.file), ctx), ctx.cdpath), _selfZsh: sf.kind === 'exec' ? posix.basename(SHEBANG_PROGRAM.exec(text.split('\n', 1)[0])?.[1] ?? '') === 'zsh' : sf.runShell === 'zsh' } : {}) });
    return r.decision === 'deny' ? deny(`the script ${sf.file} would run: ${r.reason}`) : null;
  }
  // program text in another language: the admin switch, the hook switch, or a write next to a protected path
  if (variantsOf(text).some((t) => setsAdmin(t, ctx.platform) || hasDisableAll(t))) return deny(`the program ${sf.file} sets PIPELINE_ADMIN or mentions disableAllHooks; only the owner may switch the pipeline guard off`);
  const m = makeMatchers(ctx);
  // (#190 case 5: scanning a script's text brace-expands it, and above 5,000 characters braceExpand sets ctx.dynamic, which means "THE LINE's scan was skipped"
  // to the rule at the end of the evaluation. A script's size is no fact about the line: the flag is kept as it was, so a trusted CLI call next to a long
  // script no longer fails closed. The script's own verdict is unchanged: it never denied on that flag.)
  const dynamicBefore = ctx.dynamic;
  ctx.braceChunks = true; // (#265 g: the text is brace-expanded in pieces, so a brace-split protected path in a long program is seen)
  let hitsProtected;
  ctx.aliasLimit = false;
  try { hitsProtected = text.length <= MAX_SCRIPT_BYTES && m.rawHit(text, [dir], true); } finally { ctx.braceChunks = false; }
  ctx.dynamic = dynamicBefore;
  if (hitsProtected && ctx.aliasLimit === true && writeHintIn(text, interp, sf.file)) return deny(`the program ${sf.file} is refused for its size / scan limit: it is too long, or holds too many distinct words, to be checked word by word for a link to a repo's review folder (${PROTECTED_MSG}); split it up or keep what writes in a smaller file`);
  if (hitsProtected && writeHintIn(text, interp, sf.file)) return deny(`the program ${sf.file} refers to a protected pipeline file and writes (${PROTECTED_MSG})${programHitWhere(text, m, dir, ctx, sf.file)}`);
  return null;
}

// Why (#161): the rule above stays strict (a comment names a file as well as code does), but `the program refers to a protected pipeline file` gave no clue WHERE.
// Called only AFTER the deny is decided, so it can only change the words of the reason, never the decision: it never throws, gives up quietly at its
// caps (lines, line length, hits, a short time slice inside the evaluation's deadline) and leaves the shared budget as it found it. Each line is judged by the same
// matcher as the whole text (rawHit, program mode); a reading that needs more than one line (a path joined by `' +` over a line break) has no such line.
const LOCATE_MAX_LINES = 20_000;
const LOCATE_MAX_LINE_CHARS = 4_000;
const LOCATE_MAX_HITS = 5;
const LOCATE_MS = 250;
const LOCATE_EXCERPT = 100;
function programHitWhere(text, m, dir, ctx, file) {
  const b = ctx.budget;
  const saved = { grown: b.grown, braceOver: ctx.braceOver, dynamic: ctx.dynamic };
  try {
    const stopAt = b.now() + LOCATE_MS;
    // (rawHit reads a home config folder in program text as a hit when the text holds a call anywhere: `(` `)` `[` `]`; a line is judged as the text would be, with that call added)
    const hasCall = /[()[\]]/.test(text);
    const hits = [];
    let cut = false;
    let from = 0;
    for (let n = 1; from <= text.length; n++) {
      if (n > LOCATE_MAX_LINES || ((n & 63) === 0 && (b.now() > stopAt || budgetExpired(b)))) { cut = true; break; }
      let to = text.indexOf('\n', from);
      if (to < 0) to = text.length;
      const line = text.slice(from, text[to - 1] === '\r' ? to - 1 : to);
      from = to + 1;
      if (line.length > LOCATE_MAX_LINE_CHARS) { cut = true; continue; } // (too long to re-read here; the old message stands unless another line shows it)
      if (!m.rawHit(line, [dir], true) && !(hasCall && m.rawHit(`${line} ()`, [dir], true))) continue;
      hits.push({ n, line });
      if (hits.length >= LOCATE_MAX_HITS) { cut = true; break; }
    }
    if (!hits.length) return cut ? '; where it is could not be worked out in the time allowed' : '; no single line holds it (the reference spans lines)';
    const first = hits[0];
    let at = Math.max(0, first.line.search(/\.claude|\.codex|pipeline|\.review/i));
    at = at <= 60 ? 0 : at - 40; // (a short lead-in is kept whole; a long line is cut around the reference)
    const flat = first.line.slice(at, at + LOCATE_EXCERPT * 2).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').replace(/`/g, "'").trim();
    const excerpt = (at > 0 ? '…' : '') + flat.slice(0, LOCATE_EXCERPT) + (flat.length > LOCATE_EXCERPT || first.line.length > at + LOCATE_EXCERPT * 2 ? '…' : '');
    const more = hits.length > 1 ? ` (and ${hits.length - 1}${cut ? ' or more' : ''} more)` : cut ? ' (and possibly more)' : '';
    return `; the reference is on line ${first.n}${more} of ${file}: \`${excerpt}\`. Reword that line so it does not spell the path (describe the file in words); a comment counts as a reference`;
  } catch {
    return '';
  } finally {
    b.grown = saved.grown;
    ctx.braceOver = saved.braceOver;
    ctx.dynamic = saved.dynamic;
  }
}

// Why: an earlier command on the line wrote (or may have written) the script about to be judged (cp f.sh n.sh; bash n.sh): judge each content it may
// hold. Static text and the files copied / catted into it are judged like the script; a file a rewriting command computes it from is scanned;
// content that only exists at run time (curl -o, a program's output, a missing script after a command we do not model) is judged like a
// script named at run time: refused when the line refers to a protected pipeline file or switch.
function judgeWrittenScript(w, sf, abs, dir, ctx, opts, scanRaw) {
  // a source or a text judged clean once here is not judged again for the next script it may reach (a write whose target is only known at run time reaches every
  // script on the line, and the scripts it was copied from are the same files each time)
  const done = (ctx.budget.writtenOk ??= new Set());
  const once = (key, judge) => {
    const k = `${sf.kind}\u0000${dir}\u0000${opts._depth ?? 0}\u0000${opts._cdpath === true || ctx.cdpath === true}\u0000${key}`; // (#386: a verdict is for one CDPATH state, like the startup keys)
    if (done.has(k)) return null;
    const r = judge();
    if (!r) done.add(k);
    return r;
  };
  // Why (codex-review job line with $(git rev-parse HEAD)): a write whose target is only known at run time (a word with a command substitution) may reach the installed pipeline CLI, and
  // the text the file then holds includes what it holds now. That text is the trusted file itself (never judged on its content, see judgeFoundScript): left out; any other text it may hold, and the
  // line's own words (the w.unknown rule below), are still judged.
  const trustedDisk = ctx.trusted(abs) || ctx.trusted(realResolve(abs, ctx.api)) ? ctx.readText(abs) : null;
  for (const text of w.texts) {
    for (const v of new Set([text, substVars(text, ctx.vars, ctx.budget)])) {
      const r = (typeof trustedDisk === 'string' && v === trustedDisk ? null : once(`T${v}`, () => judgeScriptText(v, sf, abs, dir, ctx, opts)));
      if (r) return r;
    }
  }
  for (const [list, kind] of [[w.files, sf.kind], [w.scans, 'scan']]) {
    for (const file of list) {
      const r = once(`F${kind}\u0000${file}`, () => judgeScriptFile({ kind, file, candidate: true, noWrites: true }, [dir], ctx, opts, scanRaw));
      if (r) return r;
    }
  }
  // the whole text several writes build together (appends, cat A B): no piece holds what the file runs
  for (const text of w.joined) {
    for (const v of new Set([text, substVars(text, ctx.vars, ctx.budget)])) {
      const r = (typeof trustedDisk === 'string' && v === trustedDisk ? null : once(`T${v}`, () => judgeScriptText(v, sf, abs, dir, ctx, opts)));
      if (r) return r;
    }
  }
  if (w.pieces && w.wrappers.length) return deny(`the script ${sf.file} is written by ${w.wrappers.map((n) => `\`${n}\``).join('/')}'s own log or output option earlier on the line; the guard cannot follow its content, so what it runs cannot be checked; do not run a wrapper's log file as a script`);
  if (w.pieces) return deny(`the script ${sf.file} is built from pieces at run time (several writes on the line put its text together, and one of them cannot be read), so what it runs cannot be checked; write the file out in one piece`);
  if (w.authored) return deny(`the script ${sf.file} is written by this line with text that cannot be worked out exactly (a printf / echo conversion or escape), so what it runs cannot be checked; write the file out in plain text`);
  // an inline program that writes the script: judged by its own text (string concatenation joined)
  for (const prog of w.programs) {
    const m = makeMatchers(ctx);
    for (const v of flattenProgram(prog)) {
      if (setsAdmin(v, ctx.platform) || hasDisableAll(v) || m.rawHit(v, [dir])) return deny(`the script ${sf.file} is written by an inline program that refers to a protected pipeline file or switch, so what it runs cannot be checked; write the file out literally`);
    }
  }
  // the prose-masked line: a protected path, or (strictly) the bare words once quotes and escapes are stripped. Why: a protected script (the pipeline CLI run after a
  // command whose writes are unknown, as the ship skill's `pipeline.mjs job start … -- node pipeline.mjs codex-review`) is not judged on its content, and the line names a
  // protected file only by naming it: its own word is left out, any other protected name or switch still counts
  // (only where an interpreter runs it, or it is the command word: handed to another program as an argument it still counts)
  const esc = String(sf.file).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const own = new RegExp(`(^|[\\s;&|(])((?:node|nodejs|bash|sh|zsh|dash|deno|bun|tsx|python3?|ruby|perl|php)\\s+)?${esc}(?=$|[\\s;&|)])`, 'g');
  const rest = ctx.trusted(abs) ? scanRaw.replace(own, (m, lead, interp) => (interp || !/\s/.test(lead) ? `${lead}${interp ?? ''} ` : m)) : scanRaw;
  if (w.unknown && (makeMatchers(ctx).rawHit(rest, [dir]) || SENSITIVE_WORDS.test(rest.replace(/['"`\\]/g, '')))) {
    return deny(`the script ${sf.file} may have been written by an earlier command on the line (its content is only known at run time) and the line refers to a protected pipeline file or switch, so what it runs cannot be checked; write the file out literally`);
  }
  return null;
}

// Why: `bash ${A:--c ./ev.sh}`: a default word in an option position of a shell or interpreter is read again as each reading of it (see spliceLines); the line each makes is judged like a literal one
function judgeSplices(c, dirs, ctx, opts) {
  const r = spliceLines(spliceText(c));
  if (r.over) return deny('a default or alternative word (${X:-w}) in this command may be an option, and its readings cannot be worked out exactly (a quote, backslash, backtick or $( ) near it, or too many), so what the command runs cannot be checked; write the options literally');
  for (const line of r.lines) {
    if ((opts._depth ?? 0) >= 4) return deny('a default word in an option position is nested too deeply to check');
    for (const d of dirs) {
      const v = evaluateBashForFiles(line, { ...opts, cwd: d, _assigned: ctx.assigned, _depth: (opts._depth ?? 0) + 1, _cdpath: opts._cdpath === true || ctx.cdpath === true, _startup: ctx.startup, _vars: { ...ctx.vars }, _keptVars: { ...(ctx.keptVars ?? {}) } });
      if (v.decision === 'deny') return deny(`a default word in this command may be an option; read as \`${line}\` it would run: ${v.reason}`);
    }
  }
  return null;
}

// A word before the script expands at run time (`X=+n; bash $X w.sh`, `bash $(..) w.sh`, `source $X`, `bash *.sh`), so which
// word the shell runs is unknown. Judge every word that could be it (see script-candidates.mjs) like a named script. A
// word that is still unknown (`$UNSET`) cannot be judged: the textual rules still apply, and the line is denied when it
// names a protected pipeline file.
// The one file a word made only of names the line set names: no run-time part, glob or space, not an option (null otherwise)
function lineVarWord(w, ctx) {
  if (ctx.unknownAll || ctx.vars.IFS) return null;
  const e0 = expandRefs(w, ctx);
  const names = [...w.matchAll(/\$\{?(\w+)/g)].map((x) => x[1]);
  return names.length && e0 && !/[\s$`*?[{~(]|^-/.test(e0) && names.every((n) => Object.hasOwn(ctx.vars, n) && !ctx.unknownVars.has(n) && !ctx.pickUnknown.has(n) && !ctx.srcChanged.has(n) && !ctx.srcTouched.has(n)) ? e0 : null;
}
// The word the command at idx is given, only to tell that it is no option (a login shell reads other startup files). ctx.vars cannot say (it holds the line's LAST value of each
// name, a prefix `X=v cmd` included), so every value a name may have WHEN that command runs is tried: each value the line assigns it (before or after, in a branch or a subshell:
// a superset of the one it has then) and the environment's value or nothing. Each reading must be a word with no space, glob character, $ or leading - / + (a value built from
// other names keeps its $). Null when a sourced file may have set a name, a name is bound another way (export / typeset / read / let / (( )) / printf -v / unset …: the name
// stands as a word of its own outside its assignments), or the word holds more than plain $NAME / ${NAME} references (a zsh modifier `$S:t` or subscript `$S[1]` changes it).
function lineVarWordAt(w, ctx, cmds, raw) {
  if (!/^(?:[^$`\\]|\$\w+(?![\w:[])|\$\{\w+\})+$/.test(w)) return null;
  const values = (n) => {
    if (ctx.unknownVars.has(n) || ctx.pickUnknown.has(n) || ctx.srcChanged.has(n) || ctx.srcTouched.has(n)) return null;
    const vs = [];
    for (const c of cmds) if (Object.hasOwn(c.env ?? {}, n)) vs.push(String(c.env[n]).replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, ctx.homePosix ?? ''));
    if ((String(raw).match(new RegExp(`(?<![\\w$])(?<!\\$\\{)${n}(?!\\w)`, 'g')) ?? []).length !== vs.length) return null;
    return [...vs, typeof ctx.env?.[n] === 'string' ? ctx.env[n] : ''];
  };
  const names = [...new Set([...w.matchAll(/\$\{?(\w+)/g)].map((x) => x[1]))];
  if (!names.length) return null;
  let readings = [w];
  for (const n of names) {
    const vs = values(n);
    if (!vs) return null;
    readings = readings.flatMap((r) => vs.map((v) => r.replace(new RegExp(`\\$\\{${n}\\}|\\$${n}(?!\\w)`, 'g'), () => v)));
    if (readings.length > 16) return null;
  }
  return readings.every((r) => r && !/[\s*?[\]{}$`\\]|^[-+]/.test(r)) ? readings[0] : null;
}
// #746 D': the refusal of a name that is a loop name AND assigned plainly says how to rewrite it (ctx.loopPlain: those names of the line; the words a refusal is about are looked at for them)
const loopHintIn = (ctx, words) => (ctx.loopPlain?.size && words.some((w) => [...String(w ?? '').matchAll(/\$\{?(\w+)/g)].some((m) => ctx.loopPlain.has(m[1]) && (ctx.unknownVars.has(m[1]) || ctx.pickUnknown.has(m[1])))) ? LOOP_NAME_HINT : '');
// #1937: zsh reads `$B:lib/a.ts` as `$B` with the `:l` modifier, so the refusal of such a word names the braced spelling
const modifierHintIn = (ctx, words) => {
  const n = [...zshModifiedNames(words.map((w) => String(w ?? '')))].find((k) => ctx.unknownVars.has(k) && words.some((w) => String(w ?? '').includes(`$${k}:`)));
  return n === undefined ? '' : `. zsh reads \`$${n}:\` and a letter as a modifier: where the text after the colon is meant literally (a Git \`rev:path\`), write \`\${${n}}:path\``;
};
function judgeCandidateScripts(sf, dirs, ctx, opts, scanRaw) {
  const joinPath = (d, r) => (isAbs(r) ? pathsFor().normalize(r) : pathsFor().join(d, r));
  const lines = execLinesOf(sf, (w) => expandRefs(w, ctx), ctx.assigned);
  if (lines.over) return deny('too many readings of the program word (a default or assigned word) to judge, so what it runs cannot be checked; write the command out');
  for (const line of lines) {
    if ((opts._depth ?? 0) >= 4) return deny('the command line held in a variable is nested too deeply to check');
    // run in every directory the command may be in, with the line's variables
    for (const d of dirs) {
      const r = evaluateBashForFiles(line, { ...opts, cwd: d, _assigned: ctx.assigned, _depth: (opts._depth ?? 0) + 1, _cdpath: opts._cdpath === true || ctx.cdpath === true, _startup: ctx.startup, _vars: { ...ctx.vars }, _keptVars: { ...(ctx.keptVars ?? {}) } });
      if (r.decision === 'deny') return deny(`the command line ${sf.words[0]} expands to would run: ${r.reason}`);
    }
  }
  // a file the line writes before this command is among the names a glob matches (cp f.sh n.sh; bash n*.sh)
  const readDir = (d) => {
    const r = ctx.readDir(d);
    if (!Array.isArray(r)) return r;
    const extra = writtenNamesIn(ctx.frames, d);
    return extra.length ? [...r, ...extra] : r;
  };
  let c = scriptCandidates(sf, { expand: (w) => expandRefs(w, ctx), dirs, joinPath, readDir, ifs: ctx.vars.IFS, assigned: ctx.assigned });
  // a backslash in a word is a file name character off Windows, but expandRefs reads it as a separator: expand (and glob) that reading too
  if (!c.over && !sf.unresolvable && sf.words.some((w) => mayHoldBackslash(w, ctx))) {
    const k = scriptCandidates(sf, { expand: (w) => expandKeepingBackslash(w, ctx), dirs, joinPath, readDir, ifs: ctx.vars.IFS, assigned: ctx.assigned });
    c = { files: [...new Set([...c.files, ...k.files])], dynamic: c.dynamic || k.dynamic, over: k.over };
  }
  if (c.over) return deny('too many words, a glob matching too many files, or glob syntax that cannot be resolved could be the script this command runs, so it cannot be checked; name the script file');
  // a variable the line set to a run-time value (`NVM_DIR=$(cmd)`) picks the script: which one is unknown
  // (the unknown line a SQL client may run is not a variable: it is dynamic, refused by the rule below when protected text is around)
  if (sf.words?.some((w) => [...w.matchAll(/\$\{?(\w+)/g)].some((m) => m[1] !== SQL_UNKNOWN_VAR && (ctx.unknownVars.has(m[1]) || ctx.pickUnknown.has(m[1]) || (ctx.unknownAll && !Object.hasOwn(ctx.vars, m[1])))))) return deny('the script is picked by a variable whose value is known only at run time (set to a run-time value, with a width or integer attribute, or by a sourced file that cannot be followed), so it cannot be checked; name the script file' + loopHintIn(ctx, sf.words));
  if (c.dynamic && makeMatchers(ctx).rawHit(scanRaw, dirs)) return deny('which word is the script this command runs is only known at run time ($VAR / $(...) / a glob) and the line refers to a protected pipeline file; name the file and write the options literally');
  // Why: `bash $S/review-package ...` with S set on the line runs its first operand: a word made only of names the line set, with no run-time part, glob or space, not an option
  const first = sf.firstOperandRuns && sf.words?.length ? sf.ownPath ?? lineVarWord(sf.words[0], ctx) : null;
  for (const file of sf.ownPath && !c.files.includes(sf.ownPath) ? [...c.files, sf.ownPath] : c.files) {
    const v = judgeScriptFile({ kind: sf.kind, family: sf.family, file, candidate: true, ...(file === first ? { runsAsScript: true, freshBash: sf.freshBash } : {}) }, dirs, ctx, opts);
    if (v) return v;
  }
  return null;
}

// ---- environment: CLAUDECODE and the test seams ---------------------------------------------------------

const ASSIGNERS = new Set(['export', 'declare', 'typeset', 'readonly', 'set', 'setx', 'setenv']);
const PS_ENV_CHANGERS = /^(?:remove-item|ri|rm|del|erase|set-item|si|clear-item|ci|new-item|ni|set-content|sc|remove-variable)$/;
const CLAUDECODE_UNSET = [
  /(?:^|[\s;&|(])env\s+(?:-\S+\s+)*?(?:-[A-Za-z]*u\s*|--unset[=\s]\s*)CLAUDECODE\b/i,
  /(?:^|[\s;&|(])env\s+(?:-\S+\s+)*?(?:-[A-Za-z]*i[A-Za-z]*|--ignore-environment|-)(?=\s|$)/,
  /\bunset\b[^;&|\n]*\bCLAUDECODE\b/i,
  /\bSetEnvironmentVariable\s*\(\s*CLAUDECODE\b/i,
  /\b(?:Remove-Item|ri|Remove-Variable)\b[^;&|\n]*\benv:\\?CLAUDECODE\b/i,
  /delete\s+process\.env\.CLAUDECODE\b|process\.env\.CLAUDECODE\s*=(?!=)|environ\.pop\(\s*CLAUDECODE\b|del\s+os\.environ\[\s*CLAUDECODE\s*\]|\bputenv\(\s*CLAUDECODE\b|ENV\.delete\(\s*CLAUDECODE\b/i,
];

// The installer's backstop is CLAUDECODE=1 (and a Claude Code ancestor process); a command that unsets or overrides it
// first would defeat the backstop, so it is refused outright.
function changesClaudeCode(cmds, scanRaw) {
  for (const c of cmds) {
    if (Object.keys(c.env ?? {}).some((k) => k.toUpperCase() === 'CLAUDECODE')) return true;
    const name = baseOf(c.argv[0] ?? '');
    if ((ASSIGNERS.has(name) || name === 'unset') && c.argv.slice(1).some((a) => /^CLAUDECODE(?:=|$)/i.test(a))) return true;
    if (PS_ENV_CHANGERS.test(name) && c.argv.some((a) => /^env:\\?CLAUDECODE$/i.test(a))) return true;
  }
  const flat = scanRaw.replace(/['"`\\]/g, '');
  return CLAUDECODE_UNSET.some((re) => re.test(flat));
}

// Test seams that swap the real gh / codex / vercel for a fake, or lift the model pins: handing one to the pipeline CLI
// would let a fake satisfy the merge gate. (The installed CLI also ignores them; this is the hook side.)
const SEAM_VARS = /^PIPELINE_(?:GH|CODEX|VERCEL|TEST_MODE|UPDATE_REMOTE|INSTALL_RETIRED_SKILLS)$/i;
const RUNTIMES = new Set(['node', 'nodejs', 'bun', 'deno', 'npx', 'tsx']);
// #884: `node --check LIB` (or `-c`) only parses the file and never runs it. Exactly that: three words (node or nodejs, the flag, ONE literal file word), no assignment prefix (NODE_OPTIONS=--import=…), no redirect, not the receiving side of a pipe, on a flat line (no alias or function can stand in for node). Like readsInlineNode: not wrapped (the raw text starts with node: env, npx, xargs, sudo … can carry a preload), no NODE_OPTIONS in the text of this command or an earlier one on the line (an earlier export; a later command cannot change a process that has started), and the file word is a plain path: no leading `-` (`--import=LIB`), no brace or glob character.
function isSyntaxCheckOnly(cmds, ci, ctx) {
  const c = cmds[ci];
  const a = c.argv;
  if (a.length !== 3 || !['node', 'nodejs'].includes(baseOf(a[0])) || !['--check', '-c'].includes(a[1])) return false;
  if (Object.keys(c.env ?? {}).length || (c.redirects ?? []).length || c.sep === '|' || !isFlatLine(cmds)) return false;
  if (!/^node(?:js)?\s/.test(c.raw.trimStart()) || cmds.slice(0, ci + 1).some((x) => /NODE_OPTIONS/.test(x.raw ?? ''))) return false;
  const file = toPosix(expandRefs(a[2], ctx));
  return !/^-|[{}*?[\]]/.test(a[2]) && !/[$`]/.test(a[2]) && !/[$`]/.test(file);
}
// #472 (R2-B1 R2-F1 R2-F2) Whether the line is flat enough to trust a reading of one command's OWN stdin source: simple commands joined by && || ; | |& or a newline, every one at depth 0 (so no `$(…)`, backticks, `bash -c`,
// process substitution or other nested text), none command-less (a redirect on a group or subshell stands alone), no `exec` carrying a redirect (it rebinds the stdin of every command after it), no group, subshell, compound
// command or function, and no command that redefines a name (an alias, `eval`, `source`…: the parser's REDEF_CMDS; R5-F1) (the parser's flatSeq, which also fails on a cut-short parse or a heredoc it cannot place). Each of those hands a runtime stdin that the walk below does not follow, so such a line is read as a whole.
function isFlatLine(cmds) {
  return cmds.flatSeq === true && !cmds.dynamic && !(cmds.fns?.size > 0) && cmds.redef !== true
    && cmds.every((c) => (c.depth ?? 0) === 0 && c.argv.length > 0 && !REDEF_CMDS.has(baseOf(c.argv[0])) && !((c.redirects ?? []).length && c.argv.slice(0, 3).some((w) => baseOf(w) === 'exec')));
}
// #472 (R3-F1) A stdin source whose text is not on the line: a file (`< F`, `0< F`, `<> F`) or a descriptor (`<&N`, `<&$fd`). A `{name}` word in front of a redirect (`: {fd}<<< …`) opens a descriptor that stays open after its command.
const unknownSource = (r) => r.op === '<&' || r.op === '<>' || (r.op === '<' && !/^<\(/.test(r.target ?? ''));
const namesFd = (c) => (c.redirects ?? []).length > 0 && c.argv.some((w) => /^\{[A-Za-z_]\w*\}$/.test(w));
// #472 (R4-B1) A pipe stage whose output is the text on the line: `echo`, `printf` without `-v`, or `cat` with no file operand (its stdin is then the stage before it, or a heredoc or here-string it carries). Any other stage (a file
// operand, a decoder, a filter, `tee`, a function) makes what the runtime receives unknown, so the caller reads the whole line.
function literalPrinter(u) {
  const name = baseOf(u.argv[0] ?? '');
  const ops = u.argv.slice(1);
  return name === 'echo' || (name === 'printf' && !ops.some((w) => /^-[A-Za-z]*v/.test(w))) || (name === 'cat' && ops.every((w) => /^-[A-Za-z]+$/.test(w)));
}
// #472 (R1-B1) The text a command's own stdin source hands it, for a FLAT line (isFlatLine): the bodies of the heredocs on the line (the parser's spans; the whole line when they cannot be placed: fail closed), its here-string
// and `< <(…)` words, and, when it receives a pipe, the words and bodies of the commands feeding it (the run of `|` stages before it). Not for a line with a group, a subshell or nested text: there the pipe or the stdin
// reaches the runtime through the shell, not through this walk (R2). Returns null when a stdin source of the runtime (or of a stage feeding it) is a file or a descriptor, or a stage feeding it is not a literal printer (R4-B1), or any command on the line keeps a descriptor open or
// duplicates one: the text is then not known and the caller reads the whole line (R3-F1).
function stdinProgramTexts(cmds, ci, raw) {
  if (cmds.some((x) => namesFd(x) || (x.redirects ?? []).some((r) => r.op === '<&' || r.op === '<>'))) return null;
  const spans = cmds.heredocSpans;
  const bodies = Array.isArray(spans) && spans.every((sp) => Array.isArray(sp) && sp[1] >= sp[0] && sp[1] <= raw.length) ? spans.map(([a, b]) => raw.slice(a, b)) : [raw];
  const own = (x) => (x.redirects ?? []).flatMap((r) => r.op === '<<' ? bodies : r.op === '<<<' || (r.op === '<' && /^<\(/.test(r.target ?? '')) ? [r.target ?? ''] : []);
  const c = cmds[ci];
  if ((c.redirects ?? []).some(unknownSource)) return null;
  const texts = own(c);
  let next = c;
  for (let j = ci - 1; j >= 0 && (next.sep === '|' || (cmds[j].depth ?? 0) > (c.depth ?? 0)); j--) {
    const u = cmds[j];
    if ((u.redirects ?? []).some(unknownSource) || !literalPrinter(u)) return null;
    texts.push(...u.argv, ...Object.values(u.env ?? {}), ...(u.redirects ?? []).map((r) => r.target ?? ''), ...own(u));
    next = u;
  }
  return texts;
}
// #472 (R3-B1) The whole-line reading for a runtime whose stdin is not followed: the raw line, the heredoc bodies, and the DECODED words of every command at every depth (argv, env-assignment values, redirect targets, here-string
// text): shell quotes that split a name (`owner-"'go-click.mjs'`) are joined in the decoded word, which the raw line does not show.
function wholeLineTexts(cmds, raw) {
  const spans = cmds.heredocSpans;
  const bodies = Array.isArray(spans) ? spans.filter((sp) => Array.isArray(sp) && sp[1] >= sp[0] && sp[1] <= raw.length).map(([a, b]) => raw.slice(a, b)) : [];
  // (the shell joins a backslash-newline inside an unquoted heredoc body, so a name split across it reads whole there: the raw line is also read with every backslash-newline, and the tabs after it, removed)
  return [raw, raw.replace(/\\\r?\n\t*/g, ''), ...bodies, ...cmds.flatMap((u) => [...u.argv, ...Object.values(u.env ?? {}), ...(u.redirects ?? []).map((r) => r.target ?? '')])];
}

function setsSeamForPipeline(cmds) {
  const seam = cmds.some((c) => Object.keys(c.env ?? {}).some((k) => SEAM_VARS.test(k))
    || (ASSIGNERS.has(baseOf(c.argv[0] ?? '')) && c.argv.slice(1).some((a) => SEAM_VARS.test(a.split('=')[0]))));
  if (!seam) return false;
  return cmds.some((c) => {
    const name = baseOf(c.argv[0] ?? '');
    return PIPELINE_BIN_NAMES.has(name) || (RUNTIMES.has(name) && c.argv.slice(1, 8).some((a) => PIPELINE_BIN_NAMES.has(baseOf(a))));
  });
}

// `ln -s ~ /tmp/h`: a second name for home (or a protected root, or a directory above one) lets later commands reach
// the protected files through a path that names none of them. Judged by what is LINKED TO, never by the link name.
function linkTargets(argv) {
  // #1772 / #1816: judged as written, and with GNU's backup suffix and its value dropped
  const bare = withoutLateValues(argv, baseOf(argv[0] ?? ''), true);
  return bare ? unique([...linkOperands(argv), ...linkOperands(bare)]) : linkOperands(argv);
}

function linkOperands(argv) {
  return unique(targetReadings(argv, baseOf(argv[0] ?? '')).flatMap((words) => { // (#1838: the targets of every reading)
    const pos = [];
    let dirMode = false;
    for (let i = 1; i < words.length; i++) {
      const a = words[i];
      if (a === '--') { pos.push(...words.slice(i + 1)); break; }
      if (a === '-t' || a === '--target-directory') { dirMode = true; i++; continue; }
      if (a.startsWith('--target-directory=') || (/^-t./.test(a) && !a.startsWith('--'))) { dirMode = true; continue; }
      if (a.length > 1 && a.startsWith('-')) continue;
      pos.push(a);
    }
    return dirMode || pos.length < 2 ? pos : pos.slice(0, -1);
  }));
}

function linkReachesProtected(cmds, dirs, ctx) {
  for (const c of cmds) {
    const prog = baseOf(c.argv[0] ?? '');
    // #111 (Fable): a link whose TARGET is built by a command substitution (`ln -s "$(printf '.%s' review)" rv`) is never resolved, so it may be
    // the review folder under a name no stat can see yet: with a review folder present it is refused (fail closed, also for a harmless
    // `$(pwd)/x`: write the target out). ln, link and cp -s make such links; without a review folder nothing here changes.
    const symCp = prog === 'cp' && c.argv.slice(1).some((x) => x === '--symbolic-link' || (/^-[A-Za-z]+$/.test(x) && x.includes('s')));
    if ((prog === 'ln' || prog === 'link' || symCp) && ctx.hasReviewDir()) {
      const hidden = linkTargets(c.argv).find((t) => /\$\(|`|<\(|>\(/.test(expandRefs(t, ctx)));
      if (hidden !== undefined) return hidden;
    }
    if (prog !== 'ln') continue;
    for (const t of linkTargets(c.argv)) {
      // #1775: `$PWD` is read like `.`, beside the word as written: a `pwd` the line redefines, or a PWD it gives, may name another folder, so this reading takes no refusal away
      for (const e of unique([expandRefs(t, ctx), pwdSpelled(t, ctx).replace(PWD_HEAD, '.')])) {
        if (/[*?[]/.test(e)) continue; // a glob target is judged by the glob rules
        for (const d of isAbs(e) ? [''] : dirs) {
          const full = pathsFor().normalize(isAbs(e) ? e : pathsFor().join(d, e));
          for (const p of unique([full, realResolve(full, ctx.api)])) {
            if (ctx.hit(p) || ctx.hitAncestor(p) || ctx.hitTranscriptDir(p) || ctx.roots.some((r) => isInside(r, p, ctx.platform))) return t;
          }
        }
      }
    }
  }
  return null;
}

// ---- files a shell reads in its own process (sourced files, BASH_ENV / ENV) ------------------------------------

const VAR_COMMANDS = new Set(['export', 'declare', 'typeset', 'local', 'readonly']);
// builtins that bind a name without a NAME=value word
const BINDERS = new Set(['read', 'mapfile', 'readarray', 'getopts', 'unset', 'let', 'printf', 'select', 'for', 'foreach', 'shift', 'wait', 'coproc']);
const RUNS_CODE = new Set(['eval', 'source', '.', 'exec', 'trap', 'alias', 'unalias', 'enable', 'builtin', 'command', 'setopt', 'unsetopt', 'shopt', 'emulate', 'zmodload', 'autoload']);
const LINE_BINDERS = new Set(['read', 'mapfile', 'readarray', 'getopts', 'printf', 'select', 'wait']);
const HOME_NAMES = new Set(['HOME', 'USER', 'LOGNAME', 'USERPROFILE', 'USERNAME']);

// What the text of a file run in the current shell leaves behind: { vars: Map(name -> text | null), cds: [word], all }. A name is null (unknown) when it is set
// where it may not run, more than once, from a command's output, or by a builtin that binds it at run time; `all`: the file can set any name (eval, a nested
// source, a parse cut short, a command named at run time), so no name is known any more. Only the first-level assignments are followed, not functions called later.
// the names a text defines as functions (`function f`, `f()`) or aliases
// (Linear: the regular expressions find the keyword or the `()` first, and the command boundary before it is checked by walking back over blanks. A pattern that begins with "a boundary, then blanks, then
// the name" restarts at every boundary of a long run of them, which is quadratic: `&&&&…` and `\n\n\n…` took seconds at 200 kB.)
const WS_BYTE = /\s/;
function startsCommand(text, at) {
  let i = at - 1;
  while (i >= 0 && text[i] !== '\n' && WS_BYTE.test(text[i])) i--; // (a newline is itself a command boundary)
  return i < 0 || '\n;&|({'.includes(text[i]);
}
function definedNames(text) {
  const names = new Set();
  for (const m of text.matchAll(/function\s+([^\s(){;'"$`]+)/g)) if (startsCommand(text, m.index)) names.add(m[1]);
  // (a name is read back from the `(`: the longest run of name characters before the blanks in front of it)
  for (const m of text.matchAll(/\(\s*\)/g)) {
    let end = m.index;
    while (end > 0 && WS_BYTE.test(text[end - 1])) end--;
    let start = end;
    while (start > 0 && !WS_BYTE.test(text[start - 1]) && !"(){;'\"$`=&|".includes(text[start - 1])) start--;
    if (start < end && startsCommand(text, start)) names.add(text.slice(start, end));
  }
  for (const a of text.matchAll(/\balias\s+([^;&|\n]*)/g)) for (const m of a[1].matchAll(/(?:^|\s)([^\s=]+)=/g)) names.add(m[1]);
  return names;
}
// Why: the names a binder command sets: those it is given (an option may carry its name, `printf -vF`, `wait -pF`), the ones it binds without being given them, and a nameref's target.
// weird: a word that is not a plain name (`read "$1"`, `unset $n`): any name may be bound.
function bindsOf(name, argv) {
  const names = new Set(implicitBindsOf({ argv: [name, ...argv.slice(1)] }));
  let weird = false;
  for (const a of argv.slice(1)) {
    const m = /^[A-Za-z_]\w*/.exec(a);
    if (m) names.add(m[0]);
    else if (/^-[A-Za-z]+/.test(a)) for (let i = 1; i < a.length; i++) { const n = /^[A-Za-z_]\w*/.exec(a.slice(i)); if (n) names.add(n[0]); }
    else if (/[$`*?[{\\'"(~]/.test(a)) weird = true;
  }
  return { names, weird };
}
// `set -- a b` / `set a b`: the words that become the positional parameters (null: `set` with only options)
function setPositionals(argv) {
  const a = argv.slice(1);
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--') return a.slice(i + 1);
    if (/^[-+]o$/.test(a[i])) { i++; continue; }
    if (/^[-+]/.test(a[i])) continue;
    return a.slice(i);
  }
  return null;
}
function sourcedEffects(text, ctx, depth = 0, seenFiles = new Set(), rep = false, cdpSeed = false) { // (rep: the file is sourced from a frame that can run it again, R18)
  const out = { vars: new Map(), cds: [], all: false, unknownCd: false, bareCd: false, cdpath: cdpSeed || mentionsCdpath(text) }; // (#385: cdpSeed: the file that sources this one already had CDPATH in play)
  const cdpNow = () => ctx.cdpath === true || out.cdpath; // (R20-F1: read at each cd, a nested file may set it after this point; R19: a file that mentions CDPATH may set it: its plain cd names are not followed)
  const cmds = simpleCommands(text, { bashState: ctx.bashState, drives: ctx.platform === 'win32', expired: () => budgetExpired(ctx.budget) });
  // (#352 R23-F2: a script line whose shape the parser cannot follow (ctlBroken: a bare { or } argument that splits the word groups, `echo { F=x }`, a zsh condition-then-body form, a {fd} word) may or may
  // not run the commands read from it: what it binds, and the directory it ends in, are unknown)
  if (cmds.truncated || cmds.dynamic || cmds.ctlBroken) out.all = true;
  if (cmds.ctlBroken) out.unknownCd = true; // (`echo { cd d }`: the cd may not run either)
  if (cmds.some((_, i) => dirLikeWord(cmds, i, ctx, [ctx.cwd], true))) out.unknownCd = true; // (R17: AUTO_CD: a command word that could be a directory runs a cd)
  const from = flowStart(cmds);
  const seen = new Map();
  const local = Object.create(null);
  // (a function the file defines is vetted through its own body, whose commands are in the list; the definition itself shows up as a command named like the function)
  const fns = definedNames(text);
  const set = (k, v, sure) => {
    if (HOME_NAMES.has(k)) { if (k === 'HOME') out.home = true; return; } // (HOME is never believed, but a file that sets it moves `cd` / `~`)
    const n = (seen.get(k) ?? 0) + 1;
    seen.set(k, n);
    const val = sure && n === 1 && typeof v === 'string' ? substVars(v, local, ctx.budget) : null;
    if (val === null || /[$`]/.test(val)) { out.vars.set(k, null); delete local[k]; } else { out.vars.set(k, val); local[k] = val; }
  };
  for (const [i, c] of cmds.entries()) {
    const sure = !(inFlow(from, i) || c.depth > 0 || c.sep === '&&' || c.sep === '||' || c.sep === '|' || c.maybeBg === true || cmds[i + 1]?.sep === '|' || cmds[i + 1]?.sep === '&'); // (#529: maybeBg: dash may have run it in a child)
    if (!c.argv.length) { for (const [k, v] of Object.entries(c.env ?? {})) set(k, v, sure); for (const k of implicitBindsOf(c)) set(k, null, false); continue; } // (#352 R21-F1: a lone `{k}>f` binds k)
    const name = baseOf(c.argv[0]);
    const again = rep || repeats(cmds, i); // (R18: this command can run again: from a loop / function / trap of the line, or of the file itself)
    // Why: a function or alias the LINE defines may stand behind a name that looks harmless (`ls() { read F; }`), and a nameref (`declare -n r=F`) binds F through another name
    if (ctx.lineDefs?.has(name) || (['declare', 'typeset', 'local'].includes(name) && c.argv.slice(1).some((a) => /^[-+][A-Za-z]*n/.test(a)))) { out.all = true; continue; }
    // (#56, Codex recheck of d925d42: zsh binders whose operands are not read may bind any name; `read` / `[[ =~ ]]` … set names they are not given)
    if (ZSH_NAME_BINDERS.has(name) || (name === 'print' && c.argv.slice(1).some((a) => /^-[A-Za-z]*v/.test(a)))) { out.all = true; continue; }
    for (const k of implicitBindsOf(c)) set(k, null, false);
    if (VAR_COMMANDS.has(name)) {
      const d = declAttrs(c.argv);
      for (const [k, v] of d.assigns) set(k, v, sure && !d.unknown && !d.transform && name !== 'local');
      for (const k of d.bare) if (d.unknown || d.transform) set(k, null, false);
    } else if (CD_CMDS.has(name)) {
      // (a target that stays a run-time value, a pattern or a brace list, `cd -`, popd, several operands: the directory is unknown from here on, not a literal. R17: so is any target that is not
      // `.` / `..` / a `/`, `./` or `../` prefix or a home form: a bare name may be read through CDPATH or as a variable)
      const t = cdOperand(c.argv);
      const v = t === undefined ? t : substVars(t, local, ctx.budget);
      const homeForm = v === undefined || v === '~' || v.startsWith('~/');
      const bare = v !== undefined && !homeForm && !/[`$*?[{]/.test(v) && !cdUnknownShape(c.argv, ctx, c) && !cdTargetLiteral(toPosix(v), cdpNow());
      if (cdUnknownShape(c.argv, ctx, c) || (v !== undefined && /[`$*?[{]/.test(v)) || bare) { out.unknownCd = true; if (bare) out.bareCd = true; }
      else {
        out.cds.push(t ?? '~');
        if (again && !homeForm && cdClimbs(toPosix(v)) && !cdInSubshell(c, cmds, rep)) out.unknownCd = true; // (R18: a relative cd that repeats climbs one level per run; R19-F1: only a `..` target outside a subshell)
      }
      set('PWD', null, false); set('OLDPWD', null, false); // (cd rebinds both)
    }
    else if (BINDERS.has(name)) {
      // (a name that is not a plain word -- `read "$1"`, `unset $n`, `getopts ab "$v"` -- may be any)
      // (and the names they bind without being given them)
      const b = bindsOf(name, c.argv);
      for (const k of b.names) set(k, null, false);
      if (b.weird) out.all = true;
    }
    // (the positional parameters: `set -- ev.sh` then `bash $1`)
    else if (name === 'set' && !c.argv.slice(1).some((a) => /^[-+][A-Za-z]*A/.test(a)) && setPositionals(c.argv) !== null) {
      const w = setPositionals(c.argv);
      for (let i = 1; i <= 9; i++) set(String(i), i <= w.length ? w[i - 1] : '', sure);
    }
    // Why: a file that sources another by a literal absolute name (`set -a; . /repo/e2e/fixtures/test-env.sh` in an env.sh a script sources) has that file's effects, in
    // this shell: followed, up to 4 deep, each file once. A name only known at run time, a relative one, a file this line writes, one that cannot be read, arguments
    // (they set the positional parameters), or deeper: any name, as before.
    else if ((name === 'source' || name === '.') && c.argv.length === 2 && depth < 4) {
      const v = substVars(c.argv[1], local, ctx.budget);
      const abs = /[`$*?[{\\]/.test(v) || !isAbs(toPosix(v)) ? null : pathsFor().normalize(toPosix(v));
      const t = abs && !seenFiles.has(abs) && !writtenTo(ctx.frames, abs, { exists: (x) => ctx.api.existsSync(x), readText: ctx.readText, ignoreUnmodelled: false }) ? ctx.readText(abs) : null;
      if (typeof t !== 'string') out.all = true;
      else {
        const sub = sourcedEffects(t, ctx, depth + 1, new Set([...seenFiles, abs]), again, cdpNow());
        for (const [k, val] of sub.vars) set(k, val, sure && val !== null);
        out.cds.push(...sub.cds);
        if (sub.all) out.all = true;
        if (sub.unknownCd) out.unknownCd = true;
        if (sub.bareCd) out.bareCd = true;
        if (sub.cdpath) out.cdpath = true;
        if (sub.home) out.home = true;
      }
    }
    // (an allowlist, as for the script-directory names: a command outside it -- a zsh binder, a function the file defines, anything unknown -- may bind any name)
    else if (RUNS_CODE.has(name) || /[$`]/.test(c.argv[0]) || !(fns.has(name) || onlyNonBinders([c]) || (name === 'set' && !c.argv.slice(1).some((a) => /^[-+][A-Za-z]*A/.test(a))))) out.all = true;
  }
  // (no command of their own: an expansion that assigns, `(( N = 1 ))`, a named descriptor `{N}>file`)
  const bind = (names) => { for (const k of names) set(k, null, false); };
  for (const m of text.matchAll(/\$\{([^}]*)\}/g)) if (m[1].includes('=')) bind(m[1].match(/[A-Za-z_]\w*/g) ?? []);
  for (const m of text.matchAll(/\(\(([^)]*)\)\)/g)) if (/(?<![=!<>])=(?!=)/.test(m[1])) bind(m[1].match(/[A-Za-z_]\w*/g) ?? []);
  for (const m of text.matchAll(/\{([A-Za-z_]\w*)\}\s*(?:[<>]|&>)/g)) bind([m[1]]);
  return out;
}

// Why: an agent writes a file it wants through code it controls (`node -e`, `python -c`, a script an interpreter runs, npx / npm / make recipes) or names the file: on such a
// line the real home's startup file is taken to be rewritable by any program the guard does not model, as for every other file (see sourcedTexts)
const STEERABLE = /^(?:node|nodejs|deno|bun|bunx|tsx|ts-node|python\d*(?:\.\d+)*|pypy\d*|ruby|perl|php|lua|Rscript|osascript|npx|npm|pnpm|pnpx|yarn|make|gmake|just|task|go|cargo|java|dotnet|swift|xargs|parallel|env|sudo|doas|nohup|timeout|nice|time|command|builtin|exec|eval|source|\.)$/;
// #965: a program named `"$DIR/tool"` / `"$DIR"/tool` (the variable is only its directory, the file name is literal) or `"$PROG"` (a name the frame sets once, to a path whose file name is literal and no code
// runner) is named as plainly as the literal path is: the `$` there does not make the command a code runner (the install script's `"$BIN/helper" version` after a `launchctl` line was refused). Quoted,
// so it cannot split into words. Any other `$` or backtick in the command word may be the program itself.
const QUOTED_VAR_PROGRAM = /^"\$(?:\{(\w+)\}|(\w+))(?:"(\/[^\s"'$`\\*?[{]+)?|(\/[^\s"'$`\\*?[{]+)")$/;
// (by CLASS of name: a program that starts other programs -- a wrapper the parser unwraps, a shell, a name interpretWords dispatches on (find, tmux, a SQL client ...), an interpreter that is no inline runner (runsInlineCode judges those), a steerable runner -- is read by the parser only under its literal name, so a name held in a variable hides what it runs)
const startsPrograms = (n) => STEERABLE.test(n) || WRAPPER_CMDS.has(n) || WRAPPER_NAMES.includes(n) || SHELL_NAMES.has(n) || SHELLS.has(n) || NAME_DISPATCHED.has(n) || (INTERPRETERS.test(n) && !INLINE_RUNNERS.test(n));
function plainVarProgram(word, c, cmds, ctx) {
  const m = QUOTED_VAR_PROGRAM.exec(word);
  if (!m) return false;
  if (m[3] !== undefined || m[4] !== undefined) return !startsPrograms(baseOf(m[3] ?? m[4])); // (a literal tail: its file name is judged as written, and is no program that starts others)
  const n = m[1] ?? m[2];
  // (the one assignment-only command of the frame that gives the name, and it surely ran before this use, at its level: not a prefix of another command, not after the use, not in a branch, loop, function or subshell)
  const sites = cmds.filter((x) => Object.hasOwn(x.env ?? {}, n));
  const at = cmds.indexOf(c);
  const site = sites.length === 1 ? cmds.indexOf(sites[0]) : -1;
  const x = cmds[site];
  if (site < 0 || at < 0 || site >= at || x.argv.length || x.sep === '&&' || x.sep === '||' || x.sep === '|' || x.maybeBg === true || cmds[site + 1]?.sep === '|' || cmds[site + 1]?.sep === '&' || mayNotRun(cmds, flowStart(cmds), site)) return false;
  // (a name the shell binds by itself or a special one, `$_` / REPLY / OPTARG / PATH ...; any other place that binds the name names it: read / for / export / declare ... bare in a command of the frame, `${N:=x}` / `${N::=x}` through the expansion)
  if (SPECIAL_NAMES.has(n) || SPECIAL_FAMILIES.test(n) || cmds.some((y) => implicitBindsOf(y).includes(n))) return false;
  const bare = new RegExp(`(?<![\\w$])(?<!\\$\\{)${n}(?!\\w)`, 'g');
  const binds = cmds.reduce((k, y) => k + (String(y.raw ?? '').match(bare)?.length ?? 0), 0);
  if (binds !== 1 || cmds.some((y) => new RegExp(`\\$\\{${n}[^}]*=`).test(String(y.raw ?? '')))) return false;
  const v = String(x.env[n]);
  // (the program the name stands for is judged as the command word written out: the file name of a code runner is no plain program, nor is a runner given an inline program)
  return /\/[^/\s$`\\*?[\]{}()'"~]+$/.test(v) && !startsPrograms(baseOf(v)) && !runsInlineCode({ ...c, argv: [v, ...c.argv.slice(1)] }, ctx);
}
function steersWrites(ctx, abs) {
  const name = posix.basename(abs);
  // (the command as written too: npx / env / sudo ... are unwrapped to what they run)
  return ctx.frames.some((f) => (f.cmds ?? []).some((c) => {
    // (the command word as written: the keywords a segment may start with (`then`, `do`, `if`, `!` ...) and the prefix assignments come before it, as in git-policy's headResolves)
    const word = (c.raw ?? '').trim().split(/\s+/).find((w) => !/^[A-Za-z_]\w*=/.test(w) && !/^(?:do|then|else|elif|if|while|until|\{|\(|!)$/.test(w)) ?? '';
    // (a program named by the variable is plain only where the word is the parsed command word itself: a wrapper the parser unwrapped is not)
    // (#1114: a loop variable head whose loop lists only plain words (loopHeadWords) names each as plainly as the literal word is: judged by the STEERABLE test on every word, and by runsInlineCode with the word in place)
    const plain = word.replace(/"/g, '') === (c.argv[0] ?? '') && (plainVarProgram(word, c, f.cmds, ctx) || (loopHeadWords(c, f.cmds, ctx.ghLine ?? '')?.every((w) => !startsPrograms(baseOf(w)) && !runsInlineCode({ ...c, argv: [w, ...c.argv.slice(1)] }, ctx)) ?? false));
    return STEERABLE.test(baseOf(c.argv[0] ?? '')) || STEERABLE.test(baseOf(word.replace(/^['"]|['"]$/g, ''))) || runsInlineCode(c, ctx) || (c.raw ?? '').includes(name) || (/[$`]/.test(c.argv[0] ?? '') && !plain);
  }));
}

// The texts of the files a sourced or startup record names (a candidate word is resolved like a script word). unknown: a file that cannot be read, is not
// one exact name, or is written by this line (so its text is only known at run time).
function sourcedTexts(rec, dirs, ctx) {
  const texts = [];
  let unknown = !!(rec.joined || rec.unresolvable);
  const consider = (abs) => {
    // Why: a file the line writes earlier (`echo D=/tmp > rc; . ./rc`) is what those writes put there, not what is on disk now; a write may also fail or be skipped, so the disk text stays a case too
    // (the real home's startup file named through ZDOTDIR / HOME, rec.home, is followed like any other, but a program the guard does not model is not taken to have
    // rewritten it, as for the implicit home file: `supabase --version; zsh -c ...` with ZDOTDIR in the hook's environment)
    const w = writtenTo(ctx.frames, abs, { exists: (x) => ctx.api.existsSync(x), readText: ctx.readText, ignoreUnmodelled: rec.home === true && !steersWrites(ctx, abs) });
    if (w) {
      if (w.unknown || w.pieces || w.authored || w.files.length || w.scans.length || w.programs.length) unknown = true;
      texts.push(...w.texts, ...w.joined);
    }
    const t = ctx.readText(abs);
    if (typeof t === 'string') { texts.push(t); return; }
    if (ctx.api.existsSync(abs)) { if (!ctx.readDir(abs)) unknown = true; return; }
    if (w) { if (!w.texts.length && !w.joined.length) unknown = true; }
  };
  if (unknown) return { texts, unknown };
  const joinPath = (d, r) => (isAbs(r) ? pathsFor().normalize(r) : pathsFor().join(d, r));
  if (rec.ambiguous) {
    const readDir = (d) => {
      const r = ctx.readDir(d);
      if (!Array.isArray(r)) return r;
      const extra = writtenNamesIn(ctx.frames, d);
      return extra.length ? [...r, ...extra] : r;
    };
    const c = scriptCandidates(rec, { expand: (w) => expandRefs(w, ctx), dirs, joinPath, readDir, ifs: ctx.vars.IFS, assigned: ctx.assigned });
    if (c.over || c.dynamic) unknown = true;
    for (const file of c.files) for (const abs of new Set(isAbs(toPosix(file)) ? [pathsFor().normalize(toPosix(file))] : dirs.map((d) => pathsFor().join(d, toPosix(file))))) consider(abs); // (candidates are words: relative ones are looked up in every directory)
    return { texts, unknown };
  }
  const e = rec.candidate ? toPosix(rec.file) : expandRefs(rec.file, ctx);
  if (/[$`]/.test(e)) return { texts, unknown: true };
  for (const abs of new Set(isAbs(e) ? [pathsFor().normalize(e)] : dirs.map((d) => pathsFor().join(d, e)))) consider(abs);
  return { texts, unknown };
}

// Why: a sourced file (and BASH_ENV / ENV, which the shell reads before the script it runs) assigns variables and cds in the shell that goes on: what it sets is
// what the rest of the line sees. Known values are recorded; one that cannot be worked out is unknown (a script it picks is refused), and a file that cannot
// be followed at all makes every name unknown from here on. Its cds join the directories the line may be in.
function absorbSourced(rec, dirs, ctx, rep = false) { // (rep: the command that sources runs in a loop / function / trap, R18)
  const { texts, unknown } = sourcedTexts(rec, dirs, ctx);
  // (a file that can set any name: every name the line has set so far may have been changed, and any other may be set; a script they pick is refused. The values
  // stay for the paths a writer builds, which is what they were before the file ran)
  const poison = () => { ctx.unknownAll = true; ctx.sourcedCdUnknown = true; for (const k of Object.keys(ctx.vars)) { ctx.pickUnknown.add(k); ctx.srcChanged.add(k); } };
  if (unknown) poison();
  const merged = new Map();
  const effs = [];
  for (const t of texts) {
    const eff = sourcedEffects(t, ctx, 0, new Set(), rep);
    if (eff.all) poison();
    if (eff.home) ctx.homeSourced = true; // (a bare `cd` / `cd ~` / `~/x` then goes elsewhere)
    if (eff.bareCd) ctx.bareCd = true;
    if (eff.cdpath) ctx.cdpath = true; // (R19: a sourced file that mentions CDPATH: the line's plain cd names are not followed either)
    if (eff.unknownCd) ctx.sourcedCdUnknown = true; // (a cd the file does into a directory only known at run time: the line's directory is unknown from here)
    effs.push(eff);
    for (const [k, v] of eff.vars) merged.set(k, merged.has(k) && merged.get(k) !== v ? null : v); // (the file may be one of several: a name they set differently is unknown)
    for (const t2 of eff.cds) {
      const e = expandRefs(t2, ctx);
      for (const d of [...dirs]) {
        const nd = isAbs(e) ? pathsFor().normalize(e) : pathsFor().join(d, e);
        if (!addLineDir(dirs, nd, false, ctx)) ctx.dynamic = true; // (#1715: every directory a sourced file leads to counts against the cap, an absolute one too)
      }
    }
  }
  // Why: one of several files runs (a glob, a written file and the one on disk): a name that not every one sets keeps its old value in the others, so it is not definite
  if (effs.length > 1) for (const k of merged.keys()) if (!effs.every((e) => e.vars.has(k))) merged.set(k, null);
  for (const [k, v] of merged) {
    ctx.srcTouched.add(k);
    if (v === null || ctx.zshModified?.has(k)) { delete ctx.vars[k]; delete ctx.keptVars?.[k]; ctx.pickUnknown.add(k); ctx.srcChanged.add(k); continue; } // (#74: a sourced name this line reads as `$N:r` is only known at run time)
    ctx.pickUnknown.delete(k);
    ctx.srcChanged.delete(k);
    ctx.vars[k] = expandHomeRefs(substVars(toPosix(v).replace(USER_RE, ctx.user), ctx.vars, ctx.budget), ctx.homePosix);
    if (ctx.keptVars) ctx.keptVars[k] = ctx.vars[k];
  }
}

// The names a startup file sets, saved so they can be taken back after the child it started is judged. (Only what could make the rest of the line LESS strict is taken back: the
// directories it cd'd into and the "may be anything" marks stay, as extra cases to judge.)
function snapshotShell(ctx) {
  const saved = { vars: { ...ctx.vars }, kept: ctx.keptVars ? { ...ctx.keptVars } : null, pick: new Set(ctx.pickUnknown), changed: new Set(ctx.srcChanged), touched: new Set(ctx.srcTouched) };
  return () => {
    ctx.vars = saved.vars; if (saved.kept) ctx.keptVars = saved.kept;
    ctx.pickUnknown = saved.pick; ctx.srcChanged = saved.changed; ctx.srcTouched = saved.touched;
  };
}

// ---- Bash --------------------------------------------------------------------------------------------

const evaluateBashForFilesChecked = failClosed(evaluateBashForFilesUnchecked);
// The `shell` option names the TOOL's shell and belongs to the outermost call only. Every re-entry that judges TEXT FROM ANOTHER SOURCE (a script, a startup file, a sourced file, a `bash -c` string ...) is a
// call made while another is running, so it is forced to Bash here, once, instead of at each call site (one of which, the implicit startup file, spreads the caller's options with `_depth: 0`).
// The same goes for `typedLine` (#1112: the hook sets it for the Bash tool's own command, and nothing else): a re-entry never carries it, so a startup file, a script, a feed, a payload text and an MCP tool's command value are not "the typed line".
// Synchronous code, so a plain counter is exact. A re-run of the SAME top-level text with another working directory (the unknown-cd run) is no such source: it goes through evaluateSameText
// below, which keeps the tool's shell (R9-B1); the retries in evaluateBashForFilesUnchecked call it directly and keep it too.
let evalNesting = 0;
export const evaluateBashForFiles = (command, opts = {}) => {
  const nested = evalNesting > 0;
  evalNesting++;
  let verdict;
  const budget = nested ? null : opts._budget ?? newEvalBudget(opts.now, opts.cpu, opts.wall0);
  try { verdict = evaluateBashForFilesChecked(command, nested ? { ...opts, shell: 'bash', typedLine: false } : { ...opts, _budget: budget }); } finally { evalNesting--; }
  return nested ? verdict : withCwdHint(sizeCapReason(verdict, command, opts, budget), opts);
};
const SIZE_CAP_MSG = 'a wildcard on this line is refused for a size limit, not because it names a protected file: a folder it reads holds more than 4000 entries, or the wildcards of one word match more than 4000 entries in total, so it is too complex to check them all for a link to a protected file; name the files or a narrower folder, or run it from a smaller folder';
// #1785: wording only, the decision stays deny. A refusal after a wildcard ran into an entry cap is judged once more with that cap not counting as a hit (the same clock, fresh allowances): only if the line then passes was
// the size the one thing against it. A real protected hit anywhere on the line, or a second pass that fails for any reason, keeps the first reason.
function sizeCapReason(verdict, command, opts, budget) {
  if (verdict.decision !== 'deny' || budget.globCapped !== true) return verdict;
  const open = { ...newEvalBudget(budget.now, budget.cpu, budget.wall0), evalStart: budget.evalStart, cpu0: budget.cpu0, capsOpen: true };
  return evaluateSameText(command, { ...opts, _budget: open }).decision === 'allow' ? deny(SIZE_CAP_MSG) : verdict;
}
// #874 / #943: wording only. When the session's own working folder (the hook's cwd, not a `cd` target) is inside a protected pipeline folder, or in / directly above one (the config folder,
// its skills folder, the codex folder, a repo's review folder, a project's transcript folder: the cwd cases insideRoot refuses, ctx.hitAncestor / hitTranscriptBelow), a refusal of a line may be caused by that (a relative or bare command resolves under it), and the reason alone ("<name> refers to a protected pipeline file ...")
// does not say so. The one place that sees every verdict of the outermost call adds the possible cause and the fix; the decision and the original reason are untouched. The hint
// cannot tell which refusals depend on the folder, so it says that a command naming a protected file itself stays refused from any folder. `logReason` keeps the unhinted text: the
// guard log classifies on it, so a folder name holding "plugin" or "force" cannot recode the denial.
const cwdProtected = (ctx) => ctx.hit(ctx.cwd) || ctx.hitAncestor(ctx.cwd) || ctx.hitTranscriptBelow(ctx.cwd);
function withCwdHint(verdict, opts) {
  if (verdict?.decision !== 'deny') return verdict;
  if (/the check took too long|the parser gave up/.test(verdict.reason ?? '')) return verdict; // (#1033: a refusal for the deadline, or for a parser that gave up (its expiry reads that way), gets no wording hint: building the hint's context looks up ~300 files after the clock was gone)
  try {
    const ctx = makeCtx(opts);
    const inside = ctx.hit(ctx.cwd);
    if (!cwdProtected(ctx)) return verdict;
    return { ...verdict, logReason: verdict.reason, reason: `${verdict.reason} (This session's working folder (${ctx.cwd}) is itself ${inside ? 'inside' : 'in or directly above'} the protected pipeline folder, so many commands there are refused: if this refusal comes from the folder, run a Bash call that is only \`cd <your worktree>\` first, then retry. A command that itself names a protected file stays refused from any folder.)` };
  } catch { return verdict; }
}
// The same text judged again with other options (a cwd assumed, writes only): what the tool's shell reads is unchanged, so `opts.shell` stays as the caller has it (the outermost call's tool shell, or
// 'bash' already inside a nested one). Every nested call this makes still goes through evaluateBashForFiles and is forced to Bash.
function evaluateSameText(command, opts) {
  evalNesting++;
  try { return evaluateBashForFilesChecked(command, opts); } finally { evalNesting--; }
}
// Why: see evaluateGitCommand: the first (outermost) call owns the BASH rewrite record; a text that binds BASH after another was rewritten makes the verdict stale, so the line is judged again with the rewrite off.
function evaluateBashForFilesUnchecked(command, opts = {}) {
  if (!opts._bashState) {
    const state = { bound: false, rewrote: false };
    const budget = opts._budget ?? newEvalBudget(opts.now, opts.cpu, opts.wall0);
    const first = evaluateBashForFilesUnchecked(command, { ...opts, _budget: budget, _bashState: state });
    if (first.decision === 'deny' || !(state.bound && state.rewrote)) return first;
    // (the second pass spends what the first left, so every cap still ends in a denial; only the startup-file memo starts empty)
    return evaluateBashForFilesUnchecked(command, { ...opts, _budget: { ...budget, startupOk: new Set() }, _bashState: { bound: true, rewrote: false } });
  }
  // Why (#56, a live bypass on main): `for f in settings.json; do cp x ~/.claude/$f; done` wrote a protected file while $f was read as a value from the
  // environment (any name the line does not set). A loop variable takes each word of its list in turn: the text is judged once per word ("readings"; a
  // word that expands stands as written, so a `$(…)` or a glob is judged as if it were written where the variable is). Past 64 readings every loop
  // variable is only known at run time (a script or a writer it picks is refused).
  if (typeof command === 'string' && opts._loopPins?.text !== command && /(?:^|[\s;&|(){])(?:for|foreach)\s/.test(command)) {
    const readings = loopReadings(command, opts);
    if (readings) {
      for (const pins of readings) {
        countReading(opts._budget);
        const v = evaluateBashForFilesUnchecked(command, { ...opts, _loopPins: { text: command, pins } });
        if (v.decision !== 'allow') return v;
      }
      return allow();
    }
  }
  // Why (#76): the same for a name the text assigns more than once (see assignReadings)
  if (typeof command === 'string' && opts._assignPins?.text !== command) {
    const readings = assignReadings(command, opts);
    if (readings) {
      for (const pins of readings) {
        countReading(opts._budget);
        const v = evaluateBashForFilesUnchecked(command, { ...opts, _assignPins: { text: command, pins } });
        if (v.decision !== 'allow') return v;
      }
      return allow();
    }
  }
  if (!opts._frames) opts = { ...opts, _frames: [] }; // the writes of this line and of the scripts it runs (shared with nested calls, popped on the way out)
  const depth = opts._frames.length;
  try {
    return evaluateBashForFilesFrame(command, opts);
  } finally {
    // what the list wrote is still true for the commands after the one that ran it
    const done = opts._frames[depth];
    const caller = depth > 0 ? opts._frames[depth - 1] : null;
    if (caller && done) caller.recs.push(...exportRecords(done, caller.i, caller.recs));
    opts._frames.length = depth;
  }
}
const MAX_LOOP_READINGS = 64;
// (#1795: on Windows a drive path in a nested wrapper is absolute)
const drivesOf = (opts) => (opts.platform ?? process.platform) === 'win32';
// (the loop headers whose names are bound at run time)
const LOOP_HEADS = new Set(['for', 'foreach', 'select']);
// (a reading where the loop did not run: the name is not set by the line, as main read every loop variable)
const LOOP_NOT_RUN = Symbol('loop not run');
// A zsh parameter expansion with flags (`${(P)N::=x}` assigns the variable N names) or a bash indirect one (`${!N}`).
// The readings of a text's loop variables: one Map (name -> word) per combination, [null] when there are too many, null when the text has no loop.
function loopReadings(command, opts) {
  const cmds = simpleCommands(command, { env: opts.env ?? process.env, drives: drivesOf(opts) });
  const loops = new Map();
  const workingOf = new Map(); // (#746 D: a loop name the line also assigns plainly, one working loop and inert stretches elsewhere: only that loop's words are read, see loopEpochName)
  for (const c of cmds) {
    // (only the plain one-name forms are pinned here; a loop with several names is unknown in the header pass: #269 R11-F2)
    if (c.argv[0] !== 'for' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(c.argv[1] ?? '') || (c.argv.length > 2 && c.argv[2] !== 'in')) continue;
    if (!workingOf.has(c.argv[1])) workingOf.set(c.argv[1], loopEpochName(cmds, c.argv[1], command, { tainted: false }));
    if (workingOf.get(c.argv[1]) && cmds[workingOf.get(c.argv[1]).site] !== c) continue;
    const words = c.argv[2] === 'in' ? c.argv.slice(3) : ['$@'];
    loops.set(c.argv[1], [...new Set([...(loops.get(c.argv[1]) ?? []), ...(words.length ? words : ['']), LOOP_NOT_RUN])]);
  }
  if (!loops.size) return null;
  if (indirectExpansionOnLine(command, cmds)) return [null]; // (an indirect expansion may set any loop variable: every one is only known at run time)
  const names = [...loops.keys()];
  const total = names.reduce((n, k) => n * loops.get(k).length, 1);
  if (total > MAX_LOOP_READINGS) return [null];
  const out = [];
  for (let r = 0; r < total; r++) {
    const pins = new Map();
    let rest = r;
    for (const k of names) { const ws = loops.get(k); pins.set(k, ws[rest % ws.length]); rest = Math.floor(rest / ws.length); }
    out.push(pins);
  }
  return out;
}
function evaluateBashForFilesFrame(command, opts) {
  if (!opts._budget) opts = { ...opts, _budget: newEvalBudget(opts.now, opts.cpu, opts.wall0) }; // one budget for this evaluation and every script it reads
  const opts0 = opts; // (R16: the frame as it was called, for the pass that judges it again with a late switch seeded)
  const assumedCwd = opts._assumedCwd === true; // (a rerun of the line with the cwd assumed to be a protected directory; what it runs is judged normally)
  if (assumedCwd) opts = { ...opts, _assumedCwd: false };
  checkDeadline(opts._budget);
  const ctx = makeCtx(opts);
  if (opts._assignPins && opts._assignPins.text === command) ctx.assignPins = opts._assignPins.pins; // (this text's assignment readings, see assignReadings)
  if (opts._loopPins && opts._loopPins.text === command) ctx.loopPins = opts._loopPins.pins; // (this text's loop readings; see evaluateBashForFilesUnchecked)
  ctx.lineDefs = definedNames(typeof command === 'string' ? command : '');
  ctx.psHazard = ctx.shell === 'powershell' && typeof command === 'string' && PS_ESCAPED_SYNTAX.test(command); // (see PS_ESCAPED_SYNTAX)
  ctx.ghLine = typeof command === 'string' ? command : ''; // (ghReadOnly: what the line says about gh's variables and configuration)
  ctx.assigned = assigningDefaults(typeof command === 'string' ? command : ''); // (and those of the line this text was made from: `: ${X:=w}; G=bash; $G $X`)
  for (const [n, ws] of opts._assigned ?? []) ctx.assigned.set(n, [...(ctx.assigned.get(n) ?? []), ...ws]);
  ctx.dirsFull = opts._dirsFull === true; // (#1715: the line that runs this text had a full directory list, so where the text starts is not known either)
  const seedDirs = opts._seedDirs ?? [];
  const reseeds = opts._reseeds ?? 0;
  const unknownSeeded = opts._unknownSeeded === true; // (R18-F1: this pass was started unknown by the pass above, which runs the assumed-directory pass for it)
  opts = { ...opts, _seedDirs: undefined, _reseeds: undefined, _unknownSeeded: undefined, _selfZero: null, _selfBash: null, _selfAbs: false, _selfDirLit: false, _selfZsh: false }; // (only the script file judged right now has a $0; text it runs or reads has none)
  if (ctx.admin) return allow();
  const raw = typeof command === 'string' ? command : '';
  if (!raw.trim()) return allow();
  const dotText = withoutDotOff(raw); // (#1810)
  ctx.dotGlob = DOT_GLOB.test(dotText) || DOT_GLOB.test(String(ctx.env.BASHOPTS ?? '')); // (makeMatchers: may a wildcard match the .review folder)
  ctx.dotOption = DOT_OPTION.test(dotText) || DOT_OPTION.test(String(ctx.env.BASHOPTS ?? '')); // (#1736: without a qualifier elsewhere on the line, for landsOnTarget)
  ctx.cdpath = opts._cdpath === true || Boolean(ctx.env.CDPATH) || mentionsCdpath(raw); // (R19: CDPATH in the hook's environment, in a parent's text, or on this line: a plain `cd NAME` may lead anywhere)
  opts = { ...opts, _cdpath: ctx.cdpath }; // (a script, a -c text or a file this frame runs inherits it)
  // the words a `${X:=w}` on the line (or the line this text came from) may have assigned: a later $X may be any of them
  ctx.assigned = new Map([...(opts._assigned ?? [])].map(([n, ws]) => [n, [...ws]]));
  for (const [n, ws] of assigningDefaults(raw)) ctx.assigned.set(n, [...new Set([...(ctx.assigned.get(n) ?? []), ...ws])]);
  if (raw.length > MAX_LINE_CHARS) {
    // Why (#84): too long to scan in the time budget, so refused whatever it says (a padded `bash w.sh` names no protected file itself); the same cap judges script texts
    return deny(`the command line is too long to check (${raw.length} characters; the limit is ${MAX_LINE_CHARS}); split it into simpler commands, or write long text to a file with the Write tool`);
  }
  // #1073: a carriage return is a word character to bash and zsh, a line end to PowerShell; the line and every script, sourced or startup file read to judge it (each comes through this frame) is refused for it (#1112: but a CRLF script run directly by its path on win32 reaches this frame as LF, see crlfDirectRunText)
  if (ctx.shell !== 'powershell' && raw.includes('\r')) return deny(CARRIAGE_RETURN);

  // 1 and 2: the admin switch and the hook switch, however the words are quoted or escaped
  const flat = raw.replace(/['"`]\s*\+\s*['"`]/g, '').replace(/['"`\\]/g, ''); // 'PIPELINE_'+'ADMIN' reads as one word
  if (variantsOf(raw).some((t) => setsAdmin(t, ctx.platform) || setsAdmin(t.replace(/['"`]\s*\+\s*['"`]/g, '').replace(/['"`\\]/g, ''), ctx.platform))) return deny('the command sets PIPELINE_ADMIN; only the owner may set it, when launching Claude Code (naming it, e.g. in grep or prose, is fine)');
  if (hasDisableAll(raw) || hasDisableAll(flat)) return deny('the command mentions disableAllHooks, which would switch the pipeline hooks off');

  const cmds = simpleCommands(ctx.shell === 'powershell' ? psLineEnds(raw) : raw, { ps: ctx.shell === 'powershell', env: opts.env ?? process.env, drives: ctx.platform === 'win32', bashState: opts._bashState, expired: () => budgetExpired(opts._budget) }); // a scan that outlasts the deadline gives up: truncated, so denied
  ctx.loopPlain = new Set(cmds.filter((c) => c.argv[0] === 'for' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(c.argv[1] ?? '') && loopAndPlain(cmds, c.argv[1])).map((c) => c.argv[1])); // (#746 D': the loop names the line also assigns plainly: their refusals carry a hint)
  // Truncated means part of the line was never looked at, so nothing on it can be called harmless (500 `true;` then
  // `e''cho x > ~/.cl""aude/settings.json` must not slip through on a text match).
  if (cmds.undecidable) return deny(UNDECIDABLE_HEREDOC);
  if (cmds.truncated) return deny(cmds.refused === REFUSED_WRAPPER_OUTS || cmds.refused === CARRIAGE_RETURN ? cmds.refused : cmds.refused ? `the command line uses ${cmds.refused}, which the guard does not read; ${refusalAdvice(cmds.refused)}` : 'the command line is too complex to check (the parser gave up); split it into simpler commands');
  ctx.shadowed = shadowedCommands(cmds, ctx);
  // #1945: a backup ending `$S` is known in one shape only: the Bash tool's own typed line starts `S=.bak;` (or `export`), rsync is the very next command, S is one of the ordinary names below, and `$S`
  // stands as a whole word and is the line's only `$` (`"$S"sh` arrives here as `$Ssh`, `'$S'` is no expansion). Anything else keeps the word as written, so any ending: the ways to set a name are too many
  // to list (a sourced file, `nameref`, `print -v`, `time S=.sh`), a script's caller may have given it a width, and the shell rewrites its own names (`OPTIND=001`)
  ctx.sureSuffix = (value, c) => {
    const [, a, b] = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})$/.exec(value) ?? [];
    const name = a ?? b;
    if (opts.typedLine !== true || ctx.shell === 'powershell' || cmds[1] !== c || !/^(?:S|SUF|SUFFIX|EXT|BAK|BACKUP_SUFFIX|s|suf|suffix|ext|bak|backup_suffix)$/.test(name)) return value;
    if (/[`([]/.test(raw) || raw.split('$').length !== 2 || !new RegExp(`[ \\t=]("?)\\$(?:${name}|\\{${name}\\})\\1(?=[ \\t;&|\\n]|$)`).test(raw)) return value;
    return new RegExp(`^[ \\t\\n]*(?:export[ \\t]+)?${name}=(["']?)([\\w.-]+)\\1[ \\t]*[;\\n][ \\t\\n]*rsync[ \\t]`).exec(raw)?.[2] ?? value;
  };
  // `pwd` is surely the builtin only on a line that defines, redefines, sources and evals nothing and is read whole (#1775: what `$(pwd)` prints)
  ctx.pwdBuiltin = !(cmds.fns?.size > 0) && cmds.redef !== true && !cmds.dynamic && !cmds.truncated && !cmds.some((c) => ['source', '.', 'eval'].includes(baseOf(c.argv[0] ?? '')));
  // #1791: `pwd` only reads where no function can stand in for it: the Bash tool's own typed line, with the builtin, from a session folder that is not protected
  ctx.plainPwd = opts.typedLine === true && ctx.pwdBuiltin && !cwdProtected(ctx);
  ctx.heredocPlants = /<</.test(raw) && plantsInText(raw); // (R5-F3: a heredoc body is on no command; the line's text is judged for an assigning expansion, a quoted body included)
  if (closeBracketNotLast(cmds)) return deny('a command follows a closing ]] on the same piece (zsh\'s short `if [[ … ]] cmd` form), or ]] is an argument next to a [[: the guard cannot tell which ]] closes the test; write `[[ … ]] && cmd` or `if [[ … ]]; then cmd`');
  // (#269 R13-F1, R13-F2; owner decision 2026-11-12: text-level refusals, on top of the parser-based checks)
  if (closeBracketFollowedByWord(raw)) return deny('a word follows a closing ]] on a line with a [[ (zsh\'s short `if [[ … ]] cmd` form, `<->` number patterns, a redirect): the guard cannot tell which ]] closes the test; write `[[ … ]] && cmd` or `if [[ … ]]; then cmd`. The check reads quoted text and heredoc bodies too: put such text in a file written with the Write tool (`git commit -F FILE`, `gh … --body-file FILE`)');
  const LOOP_NAME_REASON = 'a loop variable that is a positional parameter, argv, or a subscripted name cannot be followed by the guard; use a plain name';
  if (loopNameRefused(cmds)) return deny(LOOP_NAME_REASON);
  // (#746 A': the text pass also reads quoted SQL whose line starts with `select`; the refusal stays, it says how to pass such text)
  // (#359, owner decision 2026-12-18: the same refusal stands down for a header inside a provably literal quoted argument when nothing on the line can reach a protected path; the last part of that
  // judgement waits for insideRoot / protectedAnywhere below, which decide it: no verdict is given on this line before then)
  let loopHeld = null;
  const loopText = loopTextHeaders(raw, cmds);
  if (loopText.heads.length > 0) {
    const loopMsg = `${LOOP_NAME_REASON}. If this is SQL or other text inside quotes whose line starts with select / for / foreach, pass it from a file instead (e.g. -f query.sql).`;
    if (opts._writesOnly === true || !loopHeadersLiteral(loopText) || loopStandDownUnsafe(cmds, ctx)) return deny(loopMsg);
    loopHeld = loopMsg;
  }
  // prose flags: what a commit message, PR body or test name says is not a reference (the values come out of every scan)
  const prose = new Map(cmds.map((c) => [c, proseWords(c.argv)]));
  const proseValues = [...prose.values()].flatMap((p) => p.values);
  const scanRaw = proseValues.length ? maskProse(raw, proseValues) : raw;
  const rawOfCmd = (c) => maskProse(c.raw, prose.get(c).values);
  // #1706: rsync reads an empty word as the current folder (`rsync -a --delete EMPTY/ ""` clears it), so every check sees `.`
  // #1744: ... except one that both readings of the words take as an option's value (`--out-format ''`): that one stays empty, and the destination reading (splitOperands) passes over it.
  // (worked out at each call, never kept: the reading asks ctx.partQuoted, which is filled below)
  const wordsOf = (c) => {
    const d = prose.get(c).drop;
    const ws = d.size ? c.argv.filter((_, i) => !d.has(i)) : c.argv;
    if (baseOf(c.argv[0] ?? '') !== 'rsync' || !ws.includes('')) return ws;
    const readings = [true, false].map((split) => rsyncOperands(ws, ctx, c, split).emptyValues);
    return ws.map((w, i) => w || (readings.every((values) => values.has(i - 1)) ? '' : '.'));
  };
  // #1869: the backup ending a command gets from its environment: its own prefix or `env` value, one set anywhere on the line, or the hook's own
  let lineEnv = null;
  const suffixEnv = (c) => {
    const set = envSetting(c, 'SIMPLE_BACKUP_SUFFIX', (lineEnv ??= lineEnvOf(cmds)));
    return set === undefined ? ctx.env.SIMPLE_BACKUP_SUFFIX : set;
  };
  // #1720: cmd.quotedWords lists a word with ANY quoting, but bash still splits an unquoted expansion in it (`--exclude ""$X`): rsync's reading must not take such a word for one argument (rsyncOperands), nor cp's (cpRecurses, #1777). Separate sets: they are keyed by word text, so a cp's mark must never change how an rsync is read. #1954: editsFromAbove's marks are one set per env command (#1988: one command's text never changes how another's word is read)
  ctx.partQuoted = new Set();
  ctx.cpPartQuoted = new Set();
  ctx.envPartQuoted = new Map(); // command -> its set; no entry = no word of it is taken as one
  for (const c of cmds) {
    const name = baseOf(c.argv[0] ?? '');
    let marks = name === 'rsync' ? ctx.partQuoted : name === 'cp' ? ctx.cpPartQuoted : null;
    if (!marks && envFolderRun(c, ctx)) ctx.envPartQuoted.set(c, (marks = new Set()));
    const held = marks ? c.argv.filter((w) => RUNTIME_PART.test(w) && c.quotedWords?.has(w)) : [];
    if (!held.length) continue;
    // (the space after a plain name keeps a quoted span that is cut out from joining the name to what follows, and reads `"${X}"` as `"$X"`; \x01 marks a name written against a quote or a backslash
    // (`$X"ude"`), which the word's own text does join to what follows: there the name is matched by its start)
    // #1987: under a folder run `${X:-word}` with a plain word is read as `$X` too (unquoted it still marks X); rsync's and cp's marks are read as before
    const ref = !['rsync', 'cp'].includes(name) ? /\$(?:\{([A-Za-z_]\w*)(?::?-[\w./~-]*)?\}|([A-Za-z_]\w*))(?=(["'\\])?)/g : /\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))(?=(["'\\])?)/g;
    const t = withoutQuotes((c.raw === undefined ? undefined : dropTrailingComment(c.raw))?.replace(ref, (_, a, b, q) => `$${a ?? b}${q ? '\x01' : ''} `))?.replace(/\\[\s\S]/g, '');
    // (null: cannot be told -- unreadable text, a substitution, or an expansion that is no plain name; every such word may be several)
    const unknown = t === undefined || /`|\$(?![\w@*#?$!-])/.test(t);
    const whole = new Set();
    const starts = new Set();
    for (const [, n, joined] of unknown ? [] : t.matchAll(/\$([A-Za-z_]\w*|[\d@*#?$!-])(\x01?)/g)) (joined ? starts : whole).add(n);
    const inPlace = quotedInPlace(c, ctx); // (#1745: the name may be written unquoted elsewhere while this word is quoted where it stands)
    for (const w of held) {
      checkDeadline(ctx.budget);
      if (unknown || (!inPlace(w) && [...w.matchAll(/\$\{?([A-Za-z_]\w*|[\d@*#?$!-])/g)].some(([, r]) => whole.has(r) || [...starts].some((n) => r.startsWith(n))))) marks.add(w);
    }
  }
  for (const c of cmds) {
    checkDeadline(ctx.budget); // (the one deadline of the evaluation (CPU limit and hard wall cap), checked at every command: a hook past its timeout is ALLOWED)
    const words = [c.argv.join(' '), ...Object.entries(c.env).map(([k, v]) => `${k}=${v}`)].join(' ');
    if (setsAdmin(words, ctx.platform)) return deny('the command sets PIPELINE_ADMIN; only the owner may set it, when launching Claude Code');
    if (hasDisableAll(words)) return deny('the command mentions disableAllHooks, which would switch the pipeline hooks off');
  }
  // #261: a write whose text names a file that can declare a hook on the owner's dialogs inside a program or a quoted string, and whose line says "hooks" (its effect cannot be evaluated). A write whose TARGET is
  // such a file is judged by the target and what lands in it (R1-B1, hookSurfaceBashReason below, once the line's writes are known)
  // (R2-F7, R3-B1, R8; owner decision 2026-11-12) Two rules, with no guessing whether an interpreter runs its input as code (rounds 5-8 kept finding ways to make one run its stdin despite a code option):
  // 1. An interpreter (node, python, ruby, perl, php, lua, R, awk, deno, bun, tclsh, osascript ..., with or without a version suffix, and the shells) that is FED input on the line -- it receives a pipe, has an input
  //    redirect or here-string or heredoc, holds a <( ) word, or an earlier `exec` / `coproc` replaced stdin, or its place in a pipeline is not known (inside a group, loop, branch or function on a line with a pipe or an
  //    input redirect) -- is refused when the line names a file that can declare hooks. What it reads may be its program, and it may build the file name at run time, so the line is not scanned further.
  // 2. An interpreter that is not fed and runs inline code (-e / -c, an awk program) is refused when its own words (or a here-string) name such a file, without the word "hooks" and whatever it does with the file
  //    (a write word is no gate: os.link, os.sendfile, shutil.copy, fs.linkSync ...). (R4-B1) A read is no exception.
  // So `cat <settings> | python3 -c '…json.load(sys.stdin)'` is refused too (read the file with the Read tool or jq). An interpreter that is fed on a line naming no such file, and an ordinary `interp FILE` run, are not touched.
  // Known residual, out of reach of a text check: a program staged in a file by an EARLIER command (R4-F3 follow-up), and a program that is not fed and builds the path at run time.
  {
    const hooksWord = /hooks/i.test(scanRaw);
    const isFed = feedInfo(cmds, raw);
    // (R9-F2, R9-F3) Read the line as written AND the de-quoted words of every command (so `.cl""aude/settings.local.json` is seen), with no prose masked: a test runner's `-t VALUE` / `--grep` value is
    // prose only for the protected-file references of a commit message or test name, never for a target or a program text.
    const namesSurface = HOOK_SURFACE_TEXT.test(raw) || cmds.some((c) => [...c.argv, ...Object.values(c.env ?? {}), ...(c.redirects ?? []).map((r) => r.target ?? '')].some((w) => HOOK_SURFACE_TEXT.test(String(w))));
    for (const c of cmds) {
      const text = [...c.argv, ...Object.values(c.env ?? {}), ...(c.redirects ?? []).filter((r) => r.op === '<<<').map((r) => r.target ?? '')].join('\n'); // (R10-F5: `F=.claude/settings.local.json python3 -c '..os.environ["F"]..'`)
      // (R9-F1) an interpreter with no program of its own reads it from stdin: on a line naming such a file it counts as fed whatever the feed looks like
      if (mayRunInterpreter(c.argv) && !jsonToolOnly(c, raw) && (isFed(c) || (namesSurface && lacksOwnProgram(c.argv)))) {
        if (namesSurface || HOOK_SURFACE_TEXT.test(text)) return deny(`input is fed into an interpreter on a line that names a file that can declare hooks; whether the interpreter runs that input as code cannot be checked (${HOOKS_MSG})`);
      } else if (runsInlineCode(c, ctx)) {
        if (HOOK_SURFACE_TEXT.test(text)) return deny(`an inline program names a file that can declare hooks, and what it does to it cannot be checked (${HOOKS_MSG})`);
      }
      if (!hooksWord) continue;
      // (#746 B: the system grep, with no wrapper in front, discarding into /dev/null writes nothing: that redirect is no write. Any other redirect, `2>&1`, a bare / relative / repo `grep` and a wrapped one keep the rule)
      const discards = (r) => (c.argv[0] === '/usr/bin/grep' || c.argv[0] === '/bin/grep') && c.wrapped !== true && ['>', '>>', '>|', '&>', '&>>'].includes(r.op) && r.target === '/dev/null';
      // (#902: the log of script / time / screen is a write as a redirect is; flock's lock file and a conditional nohup.out are left out: a line that only locks or backgrounds writes no hook file. The pty trick, `script -q /dev/null`, discards)
      const logs = (c.wrapperOuts ?? []).filter((o) => LOG_WRAPPERS.has(o.wrapper) && o.target !== '/dev/null').map((o) => o.target);
      const writes = (c.redirects ?? []).some((r) => WRITE_OPS.has(r.op) && !discards(r)) || logs.length > 0 || (c.argv.length > 0 && !isReadOnly(c, ctx));
      if (writes && [...c.argv, ...(c.redirects ?? []).map((r) => r.target ?? ''), ...logs, rawOfCmd(c)].some((w) => HOOK_SURFACE_TEXT.test(String(w)))) {
        return deny(`the command writes a file that can declare hooks and mentions hooks (${HOOKS_MSG})`);
      }
    }
  }
  if (changesClaudeCode(cmds, scanRaw)) return deny('the command unsets or overrides CLAUDECODE, the marker the installer uses to refuse to run inside Claude Code; only the owner may change it, from a terminal');
  if (setsSeamForPipeline(cmds)) return deny('the command sets a pipeline test seam (PIPELINE_GH, PIPELINE_CODEX, PIPELINE_VERCEL, PIPELINE_TEST_MODE, PIPELINE_UPDATE_REMOTE) for the pipeline CLI; a fake gh/codex/vercel could satisfy the merge gate, and a foreign update remote would install foreign code, so only the owner does that, from a terminal');
  modelZshSelfDirs(cmds, raw, ctx);
  ctx.inheritedVars = opts._vars ?? {}; // (#74: collectVars also marks a name the line only reads with a zsh modifier, when an outer line gave it its value)
  ctx.zshModified = zshModifiedNames(cmds.flatMap((c) => [...(c.argv ?? []), ...Object.values(c.env ?? {}), ...(c.redirects ?? []).map((r) => r.target ?? ''), ...(c.wrapperOuts ?? []).map((o) => o.target ?? '')])); // (the names this line reads as `$N:r` / `$N[1]`)
  ctx.arith = arithAssignedNames(raw, cmds);
  ctx.vars = collectVars(cmds, ctx);
  if (opts._vars) { ctx.vars = { ...opts._vars, ...ctx.vars }; ctx.keptVars = { ...(opts._keptVars ?? {}), ...ctx.keptVars }; } // variables the line set before the shell that runs this file started
  for (const k of opts._unknownW ?? []) ctx.unknownVars.add(k);
  ctx.pickUnknown = new Set(opts._unknown ?? []); // (a name the line gave a run-time value: only a script it picks is refused; the writer rule is for the names above)
  ctx.srcTouched = new Set(); // names a sourced file set on this line (a later plain assignment of one is the value again)
  ctx.unknownAll = opts._unknownAll === true || ctx.arith.dynamic; // (an arithmetic that assigns through a name may set any name, also one the line never gave. Defence in depth for the names the line gave: collectVars marks every one when arith.dynamic)
  ctx.srcChanged = new Set(opts._srcChanged ?? []); // names an unfollowable sourced file may have changed (a write target that uses one is refused)
  // a name held in a variable (N=PIPELINE_ADMIN; env $N=1 claude)
  if (Object.keys(ctx.vars).length && setsAdmin(substVars(flat, ctx.vars, ctx.budget), ctx.platform)) return deny('the command sets PIPELINE_ADMIN through a variable; only the owner may set it, when launching Claude Code');
  const dirs = collectDirs(cmds, ctx);
  const cwdDirs = collectDirs(cmds, ctx, true);
  // (R17-F7: a rerun starts with the directories a later sourced file moved the shell to; they are resolved paths, so each is kept, #1761)
  for (const d of seedDirs) for (const list of [dirs, cwdDirs]) addLineDir(list, d, true, ctx);
  // Why: the checks below read each word against each listed directory, some with no deadline read between, and a hook past its timeout is ALLOWED: past this much the line is refused at once (#1761)
  if (dirs.length > MAX_LINE_DIRS && dirs.length * cmds.reduce((n, c) => n + c.argv.length, 0) > MAX_DIR_WORDS) return deny('the command line has too many directories to check against all of its words; use one absolute cd, or split it into simpler commands');
  const dirs0 = dirs.slice();
  const startUnknownAll = ctx.unknownAll === true;
  const frame = newWriteFrame(cmds, {
    text: raw,
    expand: rememberExpansions(() => ctx.vars, (w) => {
      if (/^~[^/\\]/.test(w)) return null; // Why: ~+ / ~- / ~user are not the home directory (expandRefs would read `~+/n.sh` as /home/u+/n.sh): the place is only known at run time
      const e = expandRefs(w, ctx);
      return /[$`*?[{]/.test(e) || (e.startsWith('~') && !isAbs(e)) ? null : e;
    }),
    locate: (e, idx) => (isAbs(e) ? [pathsFor().normalize(e)] : dirs.map((d) => pathsFor().join(d, e))),
    isAbs, p: pathsFor(), ci: ctx.ci, driveRel: drivePaths,
    real: (q) => realResolve(q, ctx.api),
    readText: (q) => ctx.readText(q), // (an awk program file is read to see what it writes)
    tick: () => checkDeadline(ctx.budget),
    locateStart: () => dirs, // (#902: a wrapper's own file is judged in every directory the line may be in, as a redirect is)
    hookSuffix: ctx.env.SIMPLE_BACKUP_SUFFIX, // (R1-B2 of #1890: the backup ending the command inherits, as suffixEnv above reads it)
  });
  ctx.frames.push(frame);
  {
    const why = hookSurfaceBashReason(cmds, frame, ctx, { wordsOf, dirs, suffixEnv });
    if (why !== null) return deny((ctx.shell === 'powershell' ? psWriteRefusal(cmds, raw, ctx) : null) ?? `${why} (${HOOKS_MSG})`);
  }
  // BASH_ENV / ENV / ZDOTDIR / HOME values this line (and the scripts that run it) assign: shells started by the scripts it runs see them
  const startupEnv = opts.env ?? process.env;
  const inheritedStartup = (n) => opts._startup?.[n] ?? [];
  ctx.startup = startupVarsOf(cmds, { env: startupEnv, inherited: inheritedStartup });

  // 3 and 4: installers and `protect --apply`
  const installer = findInstaller(cmds, raw, dirs, cwdDirs, ctx, opts);
  if (installer) return deny(installer);
  if (findDbRefsWrite(cmds, raw)) return deny('pipeline db-refs changes which databases count as live; only the owner may run it, from their own terminal (`pipeline db-refs show` is allowed)');
  {
    // (B10: a quoted command string is parsed again with the same env and deadline; its own bashState, `{ bound: true }`: a prose word that binds BASH must not force the whole-evaluation rerun above)
    // (#1923: the deadline is read again after the parse, a GuardLimit that denies: some readers of a `truncated` result fall back to a text test that can pass)
    const reparse = (text) => { const out = simpleCommands(text, { env: opts.env ?? process.env, drives: ctx.platform === 'win32', bashState: { bound: true }, expired: () => budgetExpired(opts._budget) }); checkDeadline(opts._budget); return out; };
    const io = { depth: opts._depth ?? 0, cwd: opts.cwd, env: opts.env ?? process.env, home: opts.home || os.homedir(), readBytes: ctx.readBytes, platform: ctx.platform, remote: opts._remote === true };
    const dbCli = findLiveDbCli(cmds, scanRaw, readDbRefs(opts.home || os.homedir()), wordsOf, reparse, io); // #262: an agent-run supabase CLI or psql-family line, or a Management API call, that can reach a non-local database
    if (dbCli) return deny(dbCli);
  }
  if (opts.subagent === true && findLiveDbApply(cmds, raw)) return deny('pipeline live-db apply spends the owner\'s go of the session that holds it; a subagent never runs it: the main session does, in the PR\'s checkout');
  if (findProtectApply(cmds, raw)) return deny('pipeline protect --apply changes branch protection and the global hooks; only the owner may run it, from a terminal or with PIPELINE_ADMIN=1');

  // 6: the job runner executes its inner command on the agent's behalf
  if ((opts._depth ?? 0) < 4) {
    for (const c of cmds) {
      checkDeadline(ctx.budget); // (the evaluation deadline)
      const inner = jobInner(c);
      if (!inner) continue;
      const r = evaluateBashForFiles(inner, { ...opts, _depth: (opts._depth ?? 0) + 1, _cdpath: opts._cdpath === true || ctx.cdpath === true, _startup: ctx.startup });
      if (r.decision === 'deny') return deny(`job start would run: ${r.reason}`);
    }
  }

  // 8: links to home, to a protected root or to a directory above one
  const linked = linkReachesProtected(cmds, dirs, ctx);
  if (linked) return deny(`ln links to ${linked}, which is (or holds) protected pipeline files; a link would let later commands reach them under another name (${PROTECTED_MSG})`);

  // The variables this line assigns (its commands' prefixes included) are in the environment of the shells it starts: the startup files and
  // scripts they run are judged with them (a name like `. "$F"` in the file is then the file F names, not an unknown).
  // (every name of the line is seeded, exported or not, and wherever it was set: stricter than the shell, which only passes exported ones on; kept on purpose,
  // a missed name would hide the script a variable picks. The replay found no false block from it.)
  // (a name the line never set, after a source nothing could follow: it may have come from that file)
  const newName = (n) => ctx.unknownAll && !Object.hasOwn(ctx.vars, n);
  const snaps = []; // per command: the names a sourced file may have changed / set at run time as that command runs (the checks after the loop would otherwise see the end state)
  const psCdHidden = ctx.shell === 'powershell' && !psUnparsed(raw) && psCdUnreadable([raw]); // (R14-F3: a plain PowerShell line holding a directory change the parse did not read as one; a not-plain line is refused below)
  // Is the directory the line works in only known at run time? (a `cd` into an unset / substituted / maybe-changed name, `cd -`, `popd`; or the frame was started in one)
  let dirWordsAt = -1;
  let dirWordsVal = false;
  const dirWords = () => { if (dirWordsAt !== dirs.length) { dirWordsVal = cmds.some((_, i) => dirLikeWord(cmds, i, ctx, dirs)); dirWordsAt = dirs.length; } return dirWordsVal; }; // (once per frame, again when a sourced cd added directories)
  const cdUnknown = () => {
    if (assumedCwd) return false; // (a rerun that already assumes a directory: the unknown cd is what it stands for)
    if (opts._unknownCwd === true || ctx.sourcedCdUnknown || psCdHidden) return true;
    const KNOWN = new Set(['HOME', 'USER', 'LOGNAME']);
    const closures = new Map();
    // (the state when the cd ran, or by the end of the line: a later plain assignment does not clean an earlier cd)
    const stateAt = (ci) => {
      const sn = snaps[ci];
      const base = unique([...ctx.srcChanged, ...(sn?.changed ?? [])]).sort();
      const live = base.length > 0 || ctx.unknownAll;
      const key = base.join('\u0000');
      if (!closures.has(key)) closures.set(key, live ? taintClosure(base, cmds, {}, newName, true) : new Set());
      const tainted = closures.get(key);
      const unk = (n) => ctx.unknownVars.has(n) || sn?.unknownV.has(n);
      return {
        unknownName: (n) => tainted.has(n) || newName(n) || unk(n) || ctx.pickUnknown.has(n) || (!KNOWN.has(n) && !Object.hasOwn(ctx.vars, n)),
        moved: (n) => tainted.has(n) || base.includes(n) || ctx.pickUnknown.has(n) || unk(n),
      };
    };
    const moved = (n) => stateAt(-1).moved(n) || Object.keys(snaps).some((ci) => stateAt(Number(ci)).moved(n));
    // Why: HOME is never believed from the line (the guard reads `~` as the real home), so a line that sets it, or a source that may, leaves `cd` / `cd ~` / `cd ~/x` without a known target
    const homeMoved = ctx.unknownAll || ctx.homeSourced === true || moved('HOME') || cmds.some((c) => Object.hasOwn(c.env ?? {}, 'HOME') || c.argv.some((a) => /^HOME(?:=|\[|$)/.test(a)));
    return cmds.some((c, ci) => {
      const cn = cdNameOf(c.argv[0]);
      if (ctx.shell === 'powershell' && PS_DRIVE_WORD.test(c.argv[0] ?? '')) return true; // (R13-F4: a drive function, `D:`, is a Set-Location to where that drive was last left)
      if (ctx.shell !== 'powershell' && dirWords()) return true; // (R17: AUTO_CD, whether or not an option is set: a command word that could be a directory. A zsh / bash feature: PowerShell has none, and its backtick is an escape the Bash parse reads as a substitution, so its words are no directory names; PowerShell's directory changes are the cd words above)
      if (!CD_CMDS.has(cn)) return false;
      const { unknownName } = stateAt(ci);
      if (cdUnknownShape(c.argv, ctx, c)) return true;
      const t = cdOperand(c.argv);
      if (t !== undefined) { const mc = modelledCd(t, cmds, ci, ctx); if (mc !== null) return repeats(cmds, ci) && cdClimbs(mc) && !cdInSubshell(c, cmds); } // (R18: a modelled target that climbs moves again on each run; R19-F1)
      if (t === undefined || /^~(?:\/|$)|^\$\{?HOME\b/.test(t)) { if (homeMoved) return true; if (t === undefined) return false; } // (a bare cd goes home)
      const e = expandRefs(t, ctx);
      if (/[*?[{(]/.test(e) && resolveGlobCd(e, dirs, ctx, cmds, ci) === null) return true; // (a glob or a brace list can spell ~/.claude: `cd ~/.cl*`)
      if (/[`$]/.test(e) || /\$\{!/.test(t) || /[`]|\$\(/.test(t)) return true;
      // (R17: the one whitelist: a target that is not `.` / `..` or `/` `./` `../` prefixed may be read through CDPATH or cdable_vars. The deny reason then names the fix)
      if (!cdTargetLiteral(e, ctx.cdpath)) { ctx.bareCd = true; return true; }
      if (repeats(cmds, ci) && cdClimbs(e) && !cdInSubshell(c, cmds)) return true; // (R18-B1 / F7: `cd ..` / `../x` in a loop, a function or a trap climbs once per run; R19-F1: not `./x`, `x`, and not inside a subshell)
      return [...t.matchAll(/\$\{?(\w+)/g)].some((x) => unknownName(x[1]));
    });
  };
  const unknownCwd = () => cdUnknown() || (!assumedCwd && ctx.dirsFull === true); // (#1715: a full directory list is an unknown directory too)
  const withLineVars = (o, c = null) => ({ ...o, _cdpath: opts._cdpath === true || ctx.cdpath === true, _unknownCwd: cdUnknown(), _dirsFull: !assumedCwd && ctx.dirsFull === true, _vars: { ...ctx.vars }, _keptVars: { ...(ctx.keptVars ?? {}) }, _unknown: new Set([...ctx.unknownVars, ...ctx.pickUnknown]), _unknownW: new Set(ctx.unknownVars), _srcChanged: taintClosure(ctx.srcChanged, cmds, c?.env ?? {}, newName, ctx.srcChanged.size > 0 || ctx.unknownAll), _unknownAll: ctx.unknownAll, _assigned: ctx.assigned });

  // A startup file is judged once per evaluation. It is marked first: a startup file that starts shells itself would be judged again and
  // again otherwise (a denial ends the whole evaluation, so marking before the verdict is safe).
  const judgeStartupFile = (st) => {
    // the real home's file is judged on its own, once per evaluation, from the directory the shell starts in: its verdict depends on neither the
    // line's text nor its directories, only on the variables the line has set (seeded below; one whose value is unknown refuses a script it picks)
    if (st.implicit) {
      const unknown = Object.keys(ctx.vars).filter((k) => /[$`]/.test(ctx.vars[k])).sort();
      const key = `${st.file}\u0000${JSON.stringify([ctx.vars, ctx.keptVars ?? {}, unknown, dirs, writeSignature(ctx.frames), ctx.cdpath === true])}`;
      const memo = (ctx.budget.implicitStartup ??= new Map());
      // a verdict that leaned on "a missing script may have been created by a command we do not model" is reused only while that is as true as it was
      const flag = unmodelledBefore(ctx.frames);
      const known = memo.get(key);
      if (known && (!known.sens || known.flag === flag)) return known.v;
      const seen0 = ctx.budget.unmodelledSeen ?? 0;
      memo.set(key, { v: null, sens: false, flag });
      const seed = { ...opts, _ignoreUnmodelled: true, _depth: 0, _assigned: ctx.assigned, _vars: { ...ctx.vars }, _keptVars: { ...(ctx.keptVars ?? {}) }, _unknown: new Set(unknown), _cdpath: opts._cdpath === true || ctx.cdpath === true }; // (R21: a CDPATH a sourced file set reaches the home startup file)
      let v = null;
      const abs = expandRefs(st.file, ctx);
      const text = isAbs(abs) ? ctx.readText(abs) : null;
      // the line may have written the file itself (echo ... > ~/.zshenv; zsh -c :)
      const w = isAbs(abs) ? writtenTo(ctx.frames, abs, { exists: (x) => ctx.api.existsSync(x), readText: ctx.readText, ignoreUnmodelled: true }) : null;
      if (w) v = judgeWrittenScript(w, { kind: 'shell', file: st.file, startup: true }, abs, ctx.cwd, ctx, seed, scanRaw); // (the line's text decides the run-time rule, not the startup file's)
      if (v) { /* denied above */ } else if (typeof text === 'string') {
        // the shell starts in the directory the command runs in (the cwd or any `cd` target): the file's relative names resolve there
        countScript(ctx.budget);
        for (const d of dirs) {
          const r = evaluateBashForFiles(text, { ...seed, cwd: d });
          if (r.decision === 'deny') { v = deny(`the script ${st.file} would run: ${r.reason}`); break; }
        }
      } else v = judgeScriptFile({ kind: 'shell', file: st.file }, dirs, ctx, seed, '');
      memo.set(key, { v, sens: (ctx.budget.unmodelledSeen ?? 0) !== seen0, flag });
      return v;
    }
    // reused only for the same file, directories and nesting depth, never for a run-time name (its verdict depends on the line's text)
    // (the shell sees the variables the line gave it, its own prefix included: `F=f.sh BASH_ENV=rc bash -c :` where rc sources "$F")
    if (st.ambiguous) return judgeScriptFile(st, dirs, ctx, withLineVars(opts), scanRaw);
    const key = `${dirs.join('\u0000')}\u0000${opts._depth ?? 0}\u0000${st.file}\u0000${JSON.stringify([ctx.vars, ctx.keptVars ?? {}])}\u0000${unmodelledBefore(ctx.frames)}\u0000${writeSignature(ctx.frames)}\u0000${ctx.cdpath === true}`;
    if (ctx.budget.startupOk.has(key)) return null;
    ctx.budget.startupOk.add(key);
    return judgeScriptFile(st, dirs, ctx, withLineVars(opts), scanRaw);
  };

  ctx.judgeStartupFile = judgeStartupFile;

  // 7: a script file (bash f.sh, source f, ./f, node f.mjs) runs whatever is in it
  // Why: after a cd into a directory only known at run time a relative script may be in the directories the line knows OR in any protected one (or above one): each is looked in
  // Why: a binder on the line (`read F`, `mapfile`, `getopts`, `printf -v F`, a nameref's target) gives its names a run-time value: a script they pick is refused, and a writer that uses a name the line had
  // given a value is refused, whatever the line assigned before. Applied as the command is reached (a name the line gave a value is also in unknownVars, which the per-command snapshots carry, so a loop binder reaches the commands above it and a later plain assignment does not clean an earlier use).
  const lineIndirect = typeof raw === 'string' && indirectExpansionOnLine(raw, cmds); // (only the text the shell expands: see indirectExpansionOnLine)
  const markBound = (c) => {
    // (#56, Codex review of 8b86e2b; on main too: zsh `${(P)N::=~/.claude/settings.json}` / a bash `${!N…}` may set any name, like `export $N=…`)
    if (lineIndirect) { ctx.unknownAll = true; for (const k of Object.keys(ctx.vars)) { ctx.pickUnknown.add(k); ctx.unknownVars.add(k); ctx.srcChanged.add(k); } }
    // (#352 R21-F1: a lone `{k}>f` redirect has no argv and still binds k)
    if (!c.argv.length) { for (const k of implicitBindsOf(c)) { ctx.pickUnknown.add(k); if (Object.hasOwn(ctx.vars, k)) ctx.unknownVars.add(k); } return; }
    const cn = baseOf(c.argv[0]);
    const names = [];
    // Why (#56, a live bypass on main): `F=/tmp/x; printf -v $N ~/.claude/settings.json; cp a $F` and `declare "$N=~/.claude"; cp a $HOME/settings.json`
    // wrote the protected file when N held F / HOME. A binder whose name is only known at run time may set any name: every name is unknown from here on,
    // as after a sourced file that cannot be followed.
    const anyName = (LINE_BINDERS.has(cn) && (cn !== 'printf' || c.argv.some((a) => /^-[A-Za-z]*v/.test(a))) && bindsOf(cn, c.argv).weird)
      || (['export', 'declare', 'typeset', 'local', 'readonly', 'unset', 'let'].includes(cn) && c.argv.slice(1).some((a) => /[$`]/.test(a.includes('=') ? a.slice(0, a.indexOf('=')) : a)))
      || ZSH_NAME_BINDERS.has(cn) || (cn === 'print' && c.argv.some((a) => /^-[A-Za-z]*v/.test(a))); // (#56, Codex recheck of d925d42: zsh binders whose operands are not read)
    if (anyName) { ctx.unknownAll = true; for (const k of Object.keys(ctx.vars)) { ctx.pickUnknown.add(k); ctx.unknownVars.add(k); ctx.srcChanged.add(k); } }
    if (LINE_BINDERS.has(cn) && (cn !== 'printf' || c.argv.some((a) => /^-v/.test(a)))) names.push(...bindsOf(cn, c.argv).names);
    names.push(...implicitBindsOf(c)); // (`[[ x =~ y ]]` sets MATCH, a (#m) pattern flag too: see implicitBindsOf)
    // (#269 R10-F2) What a match or a `select` binds holds a word of the line (`[[ FILE =~ .+ ]] && cp x $MATCH`): only known at run time, so a writer that uses it is refused (unknownVars)
    if (cn === '[[' || cn === 'select' || [...c.argv, ...Object.values(c.env ?? {}), ...(c.redirects ?? []).map((r) => r.target ?? '')].some((w) => String(w).includes('(#'))) {
      for (const k of cn === 'select' ? ['REPLY', 'reply'] : MATCH_NAMES) { ctx.pickUnknown.add(k); ctx.unknownVars.add(k); }
    }
    if (['declare', 'typeset', 'local'].includes(cn) && c.argv.slice(1).some((a) => /^-[A-Za-z]*n/.test(a))) for (const a of c.argv.slice(1)) { const t = /^[A-Za-z_]\w*=([A-Za-z_]\w*)/.exec(a); if (t) { names.push(t[1]); ctx.declared?.unknown.add(t[1]); } }
    for (const k of names) { ctx.pickUnknown.add(k); if (Object.hasOwn(ctx.vars, k)) ctx.unknownVars.add(k); }
  };
  const cwdsNow = () => (unknownCwd() ? unique([...cwdDirs, ...assumedCwds(ctx)]) : cwdDirs); // (where the shell itself can be: a package manager starts there, not in a git -C directory)
  const sdirsNow = () => (unknownCwd() ? unique([...dirs, ...assumedCwds(ctx)]) : dirs); // (a sourced file may make the directory unknown part-way through the line)
  const spanAdded = new Set();
  if ((opts._depth ?? 0) < 4) {
    for (const [idx, c] of cmds.entries()) {
      checkDeadline(ctx.budget); // (the evaluation deadline)
      frame.i = idx;
      for (const [k, from] of ctx.spanUnknown ?? []) if (from === idx && !ctx.unknownVars.has(k)) { ctx.unknownVars.add(k); spanAdded.add(k); } // (R1-B5: a name a `&>` span assigned is unknown from the first command past the span; the per-command snapshots carry it, the end state does not)
      if (ctx.srcChanged.size || ctx.unknownVars.size) snaps[idx] = { changed: new Set(ctx.srcChanged), unknownV: new Set(ctx.unknownVars) }; // (what is true when this command runs: a later plain assignment must not clean it)
      opts._fsChanged = ctx.parentFsChanged || mayChangeListing(cmds, idx, ctx); // (a script or -c text this command runs sees the listing after the earlier commands)
      if (!c.argv.length && (ctx.unknownVars.size || ctx.pickUnknown.size || ctx.srcTouched.size) && c.sep !== '&&' && c.sep !== '||' && c.depth === 0 && c.maybeBg !== true && !inFlow(flowStart(cmds), idx)) { // (#529: a span assignment may have run in a child: it clears nothing)
        for (const k of Object.keys(c.env ?? {})) if ((ctx.unknownVars.has(k) || ctx.pickUnknown.has(k) || ctx.srcTouched.has(k)) && !/[$`]/.test(c.env[k]) && !ctx.declared?.unknown.has(k)) { const spanOnly = spanAdded.has(k) && !ctx.pickUnknown.has(k) && !ctx.srcTouched.has(k) && !ctx.srcChanged.has(k); ctx.unknownVars.delete(k); spanAdded.delete(k); if (spanOnly) continue; /* (R4-F1: a name only the span marked keeps the values the readings gave it: its pins hold them) */ ctx.pickUnknown.delete(k); ctx.srcChanged.delete(k); ctx.vars[k] = applyTransform(expandRefs(c.env[k], ctx), ctx.declared?.transform.get(k) ?? null); }
      }
      // (R2-F1: a name a binder on this command marks stays unknown to the end state, which a loop binder reaches the commands above it by: only a name no binder marked is dropped at the end)
      const held = [...spanAdded].filter((k) => ctx.unknownVars.delete(k));
      markBound(c);
      for (const k of held) { if (ctx.unknownVars.has(k)) spanAdded.delete(k); else ctx.unknownVars.add(k); }
      if (splicesOptions(c.argv)) { const v = judgeSplices(c, sdirsNow(), ctx, withLineVars(opts, c)); if (v) return v; }
      const sf0 = scriptFileOf(c.argv, c.raw, raw);
      // Why: superpowers' task-brief runs `"${BASH:-bash}" "$(cd "$(dirname "$0")" && pwd)/sdd-workspace"`, and is run as `S=…/scripts; bash $S/task-brief`. The operand right
      // after the shell, built from the judged script's own directory or only from names the line set, is no option in either reading (its value, or the word as written when
      // quotes kept it literal), so the shell is no login shell reading ~/.bash_profile: the startup files are those of `bash FILE`. The own-directory path is also judged as a
      // candidate (the word's other readings still are). A value with a space or a glob character would split or match: unchanged.
      const ownWord = sf0?.ambiguous && sf0.kind === 'shell' && !sf0.joined && c.argv[1] === sf0.words?.[0] && !['source', '.', 'eval'].includes(baseOf(c.argv[0] ?? '')) && !/^[-+]/.test(c.argv[1])
        ? { self: selfPathWord(sf0.words[0], cmds, idx, ctx), line: lineVarWordAt(sf0.words[0], ctx, cmds, raw) } : null;
      const plain = (p) => p !== null && !/[\s*?[\]{}~$`\\]|^[-+]/.test(p);
      const own = ownWord && (plain(ownWord.self) ? ownWord.self : plain(ownWord.line) ? ownWord.line : null);
      const cs = own ? { ...c, argv: c.argv.map((w, i) => (i === 1 ? own : w)) } : c;
      const sf = sf0;
      if (own && ownWord.self === own) sf.ownPath = own;
      const withPath = (rec) => { if (sourcePathSearch(rec, c.argv, cmds)) { rec.ambiguous = true; rec.words ??= [rec.file]; rec.pathSearch = true; } if (rec.words?.some(isEqualsWord) || rec.pathSearch) rec.pathValues = pathValuesOf(c, cmds, { env: startupEnv, inherited: inheritedStartup }); return rec; }; // (zsh `=tool`: the PATH directories to look in)
      if (sf) withPath(sf);
      // a shell runs its startup files (BASH_ENV, ENV, ZDOTDIR/.zshenv ...) BEFORE the script it was given, so they are judged first, in the
      // order the shell reads them: judged like `bash FILE`
      // Why: a startup file runs in the CHILD shell, so what it sets is the script's, not the rest of this line's: the effects are taken back once the child is judged (only `source` / `.` change this shell)
      let undo = null;
      const sts = startupFilesOf(cs, cmds, { env: startupEnv, inherited: inheritedStartup, exec: sf?.kind === 'exec' });
      // Why: bash sets BASH to its own path when it starts, whatever its parent exported (zsh and dash keep the parent's): in a script run by plain bash, only the script
      // and what it sources can bind BASH, not words elsewhere on this line (`grep "export type X\|..."` once made `"${BASH:-bash}"` in superpowers' task-brief unknown).
      // Such a script keeps a BASH record of its own (the same two passes as a whole line), unless that bash reads a startup file first (BASH_ENV, a login shell:
      // it may bind BASH) or the line may change which program `bash` is (PATH).
      const pathMoved = Object.hasOwn(ctx.vars, 'PATH') || ctx.unknownAll || ctx.srcChanged.has('PATH') || cmds.some((x) => Object.hasOwn(x.env ?? {}, 'PATH') || x.argv.some((a) => /^PATH(?:\+?=|\[)/.test(a)));
      if (sf && sts.length === 0 && !pathMoved && /^(?:bash|\/(?:usr\/(?:local\/)?)?bin\/bash|\/opt\/homebrew\/bin\/bash)$/.test(cs.argv[0] ?? '')) sf.freshBash = true;
      for (const st of sts) {
        const v = judgeStartupFile(st);
        if (v) return v;
        if (!st.implicit) { undo ??= snapshotShell(ctx); absorbSourced(st, dirs, ctx); } // (the shell that runs the script read it first: its cds and variables are the script's)
      }
      if (sf) {
        // (a program run by path is judged with the command that runs it: its shebang may name a shell, which reads startup files of its own)
        const outer = ctx.execCmd;
        ctx.execCmd = sf.kind === 'exec' ? { c: cs, cmds, env: startupEnv, inherited: inheritedStartup } : null;
        // (only a file the command runs as a script has a $0 and BASH_SOURCE of its own path: not a sourced one, a fed one, a glob / candidate record or a -c text; a variable-named first operand is marked for the candidate judgment)
        const runsFile = (sf.kind === 'shell' || sf.kind === 'exec') && !sf.candidate && !sf.joined && !['source', '.', 'eval'].includes(baseOf(cs.argv[0] ?? '')) && (cs.argv[0] === sf.file || !cs.argv.some((w) => /^-[A-Za-z]*[cs]$/.test(w))); // (#1112: a script run by its own path: its -c / -s are its arguments)
        if (runsFile) { if (sf.ambiguous) sf.firstOperandRuns = true; else { sf.runsAsScript = true; if (cs.argv[1] === sf.file) sf.runShell = baseOf(cs.argv[0]); } } // (runShell: the shell word of a plain `zsh file`; a program run by path takes its shebang's)
        const sfj = sf;
        let v;
        try {
          v = judgeScriptFile(sfj, sdirsNow(), ctx, withLineVars(opts, c), scanRaw); // (R15-F1: the word after the wrappers)
        } finally {
          ctx.execCmd = outer;
        }
        if (v) return v;
        if (sf.kind === 'shell' && sourcesHere(c)) absorbSourced(sf, dirs, ctx, repeats(cmds, idx)); // (a sourced file runs in this shell: what it sets is the line's from here)
      }
      for (const pr of c.pathRuns ?? []) { // (#904: a program run by path whose name the guard reads by name: refused, not read)
        const v = pathRunRefusal(pr, sdirsNow(), ctx, withLineVars(opts, c));
        if (v) return v;
      }
      { const v = barePathLookup(c, cmds, sdirsNow(), ctx, withLineVars(opts, c), scanRaw); if (v) return v; } // (#942: a bare name run after the line sets PATH to a folder)
      // #903 A: a setting that gives a package runner its shell text or its shell (before the package-script judgment, so a runner line gets this reason, not the generic mover one)
      if (isRunnerCommand(c, c.argv.map((w) => expandRefs(w, ctx)))) {
        const set = runnerShellSetting([...Object.keys(ctx.vars), ...ctx.unknownVars, ...ctx.pickUnknown, ...Object.keys(c.env ?? {})]);
        if (set) return deny(runnerSettingReason(set));
      }
      // #903 B: a bare runner's stdin text. With a workspace option npm runs it in each workspace's directory, which cannot be verified (git: the directory is unknown); on Windows it is run by cmd, whose spellings the sh reading
      // does not cover (the parser has no platform: the feed is marked as run-time text here, like `ctx.dynamic` of any fed text the guard cannot read exactly)
      if (c.runnerStdin) {
        if (c.runnerStdin.workspace && c.runnerStdin.fed) return deny('package runner: `npx -w` runs its stdin text in each workspace\'s directory, which the guard cannot verify. Run the command in that directory without the workspace option.');
        if (opts.platform === 'win32' && c.runnerStdin.fed) ctx.dynamic = true;
      }
      // #81 t9: `npm run NAME` and its kin run the text package.json holds for NAME
      {
        const v = judgePackageScripts(c, cwdsNow(), ctx, withLineVars(opts, c), scanRaw);
        if (v) return v;
      }
      // script text that reaches a shell without being named (`bash < f.sh`, `cat f.sh | bash`, `eval "$(cat f.sh)"`): its files are judged like `bash f.sh`
      for (const fd of scriptFeedsOf(c, raw, (w) => expandRefs(w, ctx))) {
        withPath(fd);
        // (R15-F1: fed text runs in THIS shell unless the command surely starts a new one: `source /dev/stdin < f`, `. <(cat f)`, `cat f | source /dev/stdin`, eval)
        const v = judgeScriptFile(fd, sdirsNow(), ctx, withLineVars(opts, c), scanRaw);
        if (v) return v;
        if (!startsNewShell(c) && sourcesHere(c)) absorbSourced(fd, dirs, ctx, repeats(cmds, idx)); // (fed text that a source / `.` runs in THIS shell is absorbed; eval's text may be the output of a script, so its effects are not taken)
      }
      // #81 t9: and a bare name a package runner started is the bin node_modules/.bin/NAME
      if (c.viaRunner && c.argv[0] && !c.argv[0].includes('/')) {
        const expanded = (c.runnerDirs ?? []).map((x) => expandRefs(x, ctx));
        // (a directory only known at run time: the bin may be in any place, so what it runs is unknown -- refused when the line refers to a protected file, as for `bash $D/tool`)
        if (expanded.some((x) => x === '' || /[$`*?[{]/.test(x)) && makeMatchers(ctx).rawHit(scanRaw, sdirsNow())) return deny('which word is the script this command runs is only known at run time ($VAR / $(...) / a glob) and the line refers to a protected pipeline file; name the file and write the options literally');
        const prefixes = expanded.filter((x) => !/[$`]/.test(x)).map((x) => (x === '~' || x.startsWith('~/') ? pathsFor().join(ctx.homePosix ?? '', x.slice(1)) : x));
        const v = judgeBinScript(expandRefs(c.argv[0], ctx), sdirsNow(), ctx, withLineVars(opts, c), scanRaw, false, prefixes);
        if (v) return v;
      } else if (!c.viaRunner && (typeof opts._scriptBinDir === 'string' || c.binPath) && c.argv[0] && !c.argv[0].includes('/')) {
        // (a bare command name in a package script: node_modules/.bin/NAME of the package's directory or above it comes first on the PATH; none there = an ordinary command)
        const v = typeof opts._scriptBinDir === 'string'
          ? judgeBinScript(expandRefs(c.argv[0], ctx), sdirsNow(), ctx, withLineVars(opts, c), scanRaw, true, [opts._scriptBinDir], true) // (R1-B6: looked up from the package's bin directory, run where the script is)
          : judgeBinScript(expandRefs(c.argv[0], ctx), sdirsNow(), ctx, withLineVars(opts, c), scanRaw, true);
        if (v) return v;
      }
      markPackageState(ctx.budget, [c.argv], { dirs: cwdsNow(), expand: (w) => expandRefs(w, ctx), home: ctx.homePosix, p: pathsFor() }); // (what this command may change, for the package scripts after it)
      undo?.();
    }
    // R17-F7: the commands are judged in text order, but a loop, a function or a trap runs the earlier ones again after the later ones. A file sourced LATER that moved the shell (a cd into a new directory, a cd or a
    // file the guard cannot follow, HOME set) changes where the earlier files run the next time round: the frame is judged once more, starting with those directories (or with the directory and the names unknown).
    // Only frames that can repeat or reorder (a loop, a branch, a function, a trap); at most two passes more per frame, counted across the evaluation (MAX_RERUNS).
    const gained = dirs.filter((d) => !dirs0.includes(d));
    const moved = opts._unknownCwd !== true && ((ctx.sourcedCdUnknown === true) || ctx.homeSourced === true);
    const poisoned = !startUnknownAll && ctx.unknownAll === true;
    const repeatable = flowStart(cmds) >= 0 || ctx.lineDefs.size > 0 || cmds.some((c) => baseOf(c.argv[0] ?? '') === 'trap');
    // R18-F1: a pass whose own state is already unknown hands that to the pass below (seeded _unknownCwd); the assumed-directory pass further down runs for the pass that FINDS the unknown state, rerun or not
    // R18-B1: the cap. A third pass is not made; a pass that still gained directories at the cap leaves the directory unknown (fail closed) instead of stopping with the set it has
    if (gained.length > 0 && reseeds >= 2 && repeatable) ctx.sourcedCdUnknown = true;
    if ((gained.length > 0 || moved || poisoned) && reseeds < 2 && repeatable) {
      countRerun(ctx.budget);
      ctx.budget.writtenOk = new Set(); ctx.budget.startupOk = new Set(); ctx.budget.implicitStartup = new Map(); // (a verdict cached with the first state is not the verdict for this one)
      const at = ctx.frames.indexOf(frame);
      const r = evaluateBashForFilesUnchecked(command, { ...opts0, _reseeds: reseeds + 1, _seedDirs: unique([...seedDirs, ...gained]), ...(ctx.dirsFull ? { _dirsFull: true } : {}), ...(moved || poisoned || unknownCwd() ? { _unknownCwd: true, _unknownSeeded: true } : {}), ...(poisoned ? { _unknownAll: true, _srcChanged: [...ctx.srcChanged], _unknown: [...ctx.pickUnknown] } : {}), _frames: ctx.frames.slice(0, at).map((f) => ({ ...f, recs: [...f.recs] })) });
      if (r.decision === 'deny') return deny(`${r.reason} (judged again from the directory a file later on the line moves the shell to: a loop or a function runs the earlier files again there)`);
    }
  } else {
    // at the depth limit nothing is followed any further: a named script, a fed file or a startup file the line names is refused; the
    // implicit one (the real home's, which no word names) is judged here, once per evaluation like at the top level
    for (const [idx, c] of cmds.entries()) {
      checkDeadline(ctx.budget); // (the evaluation deadline)
      frame.i = idx; // (#904: a program an earlier command on the line writes is seen by the path-run lookup below)
      if (scriptFileOf(c.argv) || scriptFeedsOf(c).length || pmCall(c.argv)) return deny('scripts run scripts too deeply to check');
      for (const pr of c.pathRuns ?? []) { // (#904: no content is read, so the refusal test is exact here: a text ./env is refused, a node_modules program is not)
        const v = pathRunRefusal(pr, dirs, ctx, opts);
        if (v) return v;
      }
      for (const st of startupFilesOf(c, cmds, { env: startupEnv, inherited: inheritedStartup })) {
        if (!st.implicit) return deny('scripts run scripts too deeply to check');
        const v = judgeStartupFile(st);
        if (v) return v;
      }
    }
  }

  // 5: protected-path references must be read-only
  const m = makeMatchers(ctx);
  const totalWords = cmds.reduce((n, c) => n + c.argv.length, 0);
  const tooMany = totalWords > 5000; // per-token scans are skipped; the raw-text scans still run
  if (tooMany) ctx.dynamic = true;
  const insideRoot = opts._writesOnly !== true && dirs.some((d) => ctx.hit(d) || ctx.hitAncestor(d) || ctx.hitTranscriptBelow(d) || (/[*?[]/.test(d) && m.configDirGlob(d))); // cwd or a `cd` target is a protected dir (or its parent): relative words and bare commands reach it
  const protectedInRaw = m.rawHit(scanRaw, dirs);
  // (post-push 3 of #288) protectedInRaw reads the line with prose values (a commit message, a PR body) masked out: right for the prose exemption itself (a literal mention in a message stays allowed: `unaccounted` below).
  // A gate about a name resolved at RUN TIME ($_ / ${_} carry the last word of the previous command, which may be that prose value; a scan cut short) reads the UNMASKED line too: protectedAnywhere.
  const protectedAnywhere = protectedInRaw || m.rawHit(raw, dirs);
  // (#359) the held loop refusal: kept when the line can reach a protected path or names a file that can declare hooks (the stripped view spells `.cl""aude` and `e''cho` as written without quotes)
  if (loopHeld !== null && (insideRoot || protectedAnywhere || m.rawHit(raw.replace(/['"\\]/g, ''), dirs) || HOOK_SURFACE_TEXT.test(raw) || cmds.some((c) => [...c.argv, ...Object.values(c.env ?? {}), ...(c.redirects ?? []).map((r) => r.target ?? ''), ...(c.wrapperOuts ?? []).map((o) => o.target ?? '')].some((w) => HOOK_SURFACE_TEXT.test(String(w)))))) return deny(loopHeld);

  // The PowerShell tool only, decided once for the whole line (R10-B1 / F1 / F3): the commands the Bash parser cut the line into are not what PowerShell runs when the text holds anything PowerShell reads
  // differently, so neither a command's read-only judgement nor the destination-only filter of cp / rsync / install (which never asks it) can be relied on. A line that names a protected path (in the raw text,
  // unmasked; also with PowerShell's backticks removed, `.c`laude` is `.claude`; or runs inside a protected directory) and is not plain text is refused outright. See psUnparsed.
  // PowerShell reads a backtick escape as the character it spells (`u{2E} is '.'), so the text is also judged decoded (psDecodeBackticks); a `u{ that does not decode is refused (fail closed).
  const psDecoded = ctx.shell === 'powershell' && raw.includes('`') ? psDecodeBackticks(raw) : raw;
  // R11-F2: the raw text need not spell the protected path: a directory in play (cwd or a `cd` target) anywhere in the protected tree makes a relative word (`../settings.json`) reach it, so such a line is
  // refused too, and so is one whose path-like words (split as aliasInText splits them; raw, decoded and backtick-stripped) land in a protected file from any directory in play (pathHit). Over the word cap: refused.
  const psWordHit = () => {
    const texts = [raw, ...(psDecoded !== null && psDecoded !== raw ? [psDecoded] : []), ...(raw.includes('`') ? [raw.replace(/`/g, '')] : [])];
    const words = new Set();
    for (const t of texts) for (const w of [...t.split(/[\s'"`;|&<>(){}[\]$\u2018-\u201F]+/), ...t.split(/[\s'"`;|&<>(){}[\],=*?$\u2018-\u201F]+/)]) if (w) { words.add(w); if (w.includes('\\')) words.add(w.replace(/\\/g, '/')); }
    if (words.size * dirs.length > 20000) return true;
    for (const w of words) if (m.pathHit(w, dirs, true)) return true;
    return false;
  };
  if (ctx.shell === 'powershell' && psUnparsed(raw)) {
    // R12-F1: on a not-plain line the cd list parsed above is not the one PowerShell runs (a quote the Bash parse opens can swallow a real `cd`: `echo ‘ " ’ ; cd ~/.claude/plugins ; Set-Content ../settings.json x`),
    // R13-F1: and a count of them can be matched by a decoy, so a directory-changing word anywhere in the text (also decoded and backtick-stripped) outside its plain leading part refuses the line, whatever it names.
    const cdTexts = [raw, ...(psDecoded !== null && psDecoded !== raw ? [psDecoded] : []), ...(raw.includes('`') ? [raw.replace(/`/g, '')] : [])];
    if (psCdUnreadable(cdTexts)) {
      return deny(`the PowerShell command holds a directory change the guard could not read (a cd, chdir, Set-Location, Push-Location, pushd, popd or the like, in text that PowerShell reads differently from the guard's parser: it holds ${psOffender(raw)}), so the folder the rest of the line runs in cannot be checked; write the directory change as its own plain command (${PROTECTED_MSG})`);
    }
    const namesFile = psDecoded === null || m.rawHit(raw, dirs) || psWordHit() || (raw.includes('`') && (m.rawHit(psDecoded, dirs) || m.rawHit(raw.replace(/`/g, ''), dirs)));
    const inTree = insideRoot || dirs.some((d) => ctx.hitTree(d));
    if (namesFile || inTree) {
      return deny(`the PowerShell command ${namesFile ? 'refers to a protected pipeline file (or the directory that holds it)' : 'runs in a folder below ~/.claude'} and holds ${psDecoded === null ? 'a backtick `u{ escape that does not decode' : psOffender(raw)}, which PowerShell may read differently from the guard's parser, so what it runs cannot be checked; on such a line only letters, digits, blanks and . _ - : / \\ | ; = , " ' , a bare $NAME, a leading ~/ and the redirections 2>&1, > FILE, >> FILE and 2> FILE are accepted (${PROTECTED_MSG})`);
    }
  }

  // R14-B1 / F1 / F2 / F3: the one fail-closed rule for a PowerShell line that can write (see psChangesDirectory). Placed after the not-plain refusals above so their more specific messages keep winning.
  if (ctx.shell === 'powershell') {
    const why = psWriteRefusal(cmds, raw, ctx);
    if (why !== null) return deny(why);
  }

  // #58: running the owner-go recorder (any copy) by hand would write an owner "merge" the owner never typed. Only Claude Code runs it,
  // on the owner's prompt. Reading, diffing or committing the file stays allowed: only a runtime (or the file run by path) is refused.
  for (const [ci, c] of cmds.entries()) {
    checkDeadline(ctx.budget); // (the evaluation deadline)
    if (!c.argv.length) continue;
    if (isSyntaxCheckOnly(cmds, ci, ctx)) continue; // #884: a parse-only check runs nothing, so none of the checks below apply to it
    const runs = RUNTIMES.has(baseOf(c.argv[0])) || OWNER_GO_RECORDER.test(toPosix(c.argv[0]));
    if (runs && c.argv.some((w) => OWNER_GO_WORD.test(toPosix(expandRefs(w, ctx))))) {
      return deny('the owner-go recorder records the owner\'s chat "merge" (and the database registry writer rewrites which databases count as live); only Claude Code runs them, on a prompt the owner types; to change its source, edit the source with the Edit tool (a program that runs or rewrites it is refused; PIPELINE_ADMIN=1 for the owner)');
    }
    // #472 (R1-B1, R2): a runtime that reads its program from stdin (`node --input-type=module <<EOF`, `node - <<< …`, `node /dev/stdin`, `echo … | node`) names no file in its words, so the check above cannot see what it imports.
    // Decided from the command's OWN stdin source, not from the shape of its words (`--input-type module` and `- x` are ordinary words that still run stdin): a heredoc, a here-string or a `< <(…)` on it, or the receiving
    // side of a pipe. When the text that source hands it names an owner-go library, the command is refused. A library named elsewhere on the line (`git add LIB && node --test`) is none of its business.
    // That reading is trusted ONLY when every stdin source of the runtime is text that is fully known: a flat line (isFlatLine) whose runtime, and every pipe stage before it, takes a heredoc, a here-string, a `< <(…)` or a pipe, with no
    // `$` or backtick in that text, as written or after expandRefs (R3-F1, R4-F1: a run-time variable), no pipe stage that is not a literal printer (R4-B1), no file or descriptor source and no kept-open descriptor on the line. Anything else (a group, a subshell, a compound command, a function, an `exec`
    // redirect, a command-less redirect, nested text, a variable, a file, a descriptor) cannot be followed command by command, so it fails closed: a runtime is refused when the whole raw line, or the decoded words of any command on it
    // (R3-B1: shell quotes can split a name in the raw line), name an owner-go library.
    // What this refuses is a library name that appears AS WRITTEN: in a decoded word, a heredoc body (joined over a backslash-newline) or the raw line. It is a text scan, so a name built, split or encoded at run time
    // (`printf 'owner-\x2dgo…'`, two printf words, a string joined inside the program) or a program staged in a file earlier (`node /tmp/p.mjs`) is the documented residual (files-policy.mjs, RESIDUALS at the top;
    // owner-go-click.mjs header), not a hole in this rule.
    // #532: a redefinition the parser's REDEF lists do not know (zsh `${aliases[x]::=…}`, bash `BASH_ALIASES[…]=` or `BASH_CMDS`) is part of the same documented residual. Those lists are frozen by the owner's standing decision (11-13); the redesign is #359.
    if (RUNTIMES.has(baseOf(c.argv[0]))) {
      const own = isFlatLine(cmds) ? stdinProgramTexts(cmds, ci, raw) : null;
      const known = own?.map((t) => toPosix(expandRefs(t, ctx)));
      // (R4-F1: the text AS WRITTEN decides: a name the line gave a value and then rebinds at run time (`P=x true; read -r P …`) expands to its stale value and would hide the `$`)
      if (known && !own.some((t) => /[$`]/.test(t)) && !known.some((t) => /[$`]/.test(t))) {
        if (known.some((t) => OWNER_GO_WORD.test(t))) {
          return deny('a program read from stdin that names the owner-go recorder, its click libraries or the database registry writer is refused: they record the owner\'s chat "merge" or click, or rewrite the registry of live databases, and only Claude Code runs them, on the owner\'s own prompt or answer');
        }
      } else if (wholeLineTexts(cmds, raw).some((t) => OWNER_GO_WORD.test(toPosix(expandRefs(t, ctx))))) {
        return deny('this line runs a JavaScript runtime and is not a plain command line (a group, subshell, nested text, a variable, a file, a descriptor, a command that can rename another (alias, hash, source, eval, trap), anything else that cannot be followed command by command, or the output of another command may feed it), and it names an owner-go recorder, click library or the database registry writer: they record the owner\'s chat "merge" or click, or rewrite the registry of live databases, and only Claude Code runs them. Run the runtime on a line of its own, or keep the library name off that line');
      }
    }
  }

  for (const k of spanAdded) ctx.unknownVars.delete(k); // (R1-B5: the writer check below reads the end state, which must not reach the commands inside the span: the snapshots hold it for the ones past the span)
  // a path built from a name whose value is only known at run time (typeset -L4 D=...) may be anywhere: a writer or a redirection that uses it is refused
  if (ctx.unknownVars.size || snaps.some((x) => x?.unknownV.size)) {
    for (const [ci, c] of cmds.entries()) {
      checkDeadline(ctx.budget); // (the evaluation deadline)
      const refs = (w) => [...String(w).matchAll(/\$\{?(\w+)/g)].some((x) => ctx.unknownVars.has(x[1]) || snaps[ci]?.unknownV.has(x[1]));
      if (writeTargetsOf(c, cmds[ci + 1]).some((r) => refs(r.target ?? '') || (typeof r.chdir === 'string' && refs(r.chdir))) || (c.argv.length && !['export', 'declare', 'typeset', 'local', 'readonly'].includes(baseOf(c.argv[0])) && !isReadOnly(c, ctx) && (c.argv.some(refs) || Object.values(c.env ?? {}).some(refs)))) {
        return deny('the command writes through a variable whose value is only known at run time (a width or integer attribute, a loop word and another value on the line, or a binder such as `export $N=…` / `printf -v $N` / `${(P)N::=…}` whose name is only known at run time), so the file it reaches cannot be checked; write the path out' + loopHintIn(ctx, [...writeTargetsOf(c, cmds[ci + 1]).flatMap((r) => [r.target, r.chdir]), ...c.argv, ...Object.values(c.env ?? {})]) + modifierHintIn(ctx, [...c.argv, ...Object.values(c.env ?? {})]));
      }
    }
  }

  // Why: a name an unfollowable sourced file may have changed (`D=/tmp; source $X; echo x > $D/settings.json`) may hold ~/.claude by now: a write target that uses it
  // is unknown, so a redirection or a writer that names it is refused, whatever the rest of the path (names are the line's own choice, none is exempt). Not write targets: the
  // operand of a command that runs a script (`source $X`, `bash $F`), a reader, `cd`, a declaration, and an element of a path-list variable's value (`PATH=$D:$PATH`).
  if (ctx.srcChanged.size || ctx.unknownAll || snaps.some((x) => x?.changed.size)) {
    const taints = new Map();
    const taintFor = (ci) => { // (the names changed when the command ran, or by the end of the line: a later `D=/tmp` does not clean an earlier write; a later source covers a loop)
      const base = unique([...ctx.srcChanged, ...(snaps[ci]?.changed ?? [])]).sort();
      const key = base.join('\u0000');
      if (!taints.has(key)) taints.set(key, taintClosure(base, cmds, {}, newName, true));
      return taints.get(key);
    };
    const PATH_LISTS = new Set(['PATH', 'CDPATH', 'MANPATH', 'INFOPATH', 'LD_LIBRARY_PATH', 'DYLD_LIBRARY_PATH', 'NODE_PATH', 'PYTHONPATH']); // (search lists only: go writes under GOPATH)
    for (const [ci, c] of cmds.entries()) {
      checkDeadline(ctx.budget); // (the evaluation deadline)
      const taint = taintFor(ci);
      const maybeChanged = (n) => taint.has(n) || newName(n);
      const changed = (w) => /\$\{!/.test(String(w)) || [...String(w).matchAll(/\$\{?(\w+)/g)].some((x) => maybeChanged(x[1])); // (`${!X}` names a variable by the value of X)
      const taintedEnv = (w) => [...String(w).matchAll(/\$\{?(\w+)/g)].some((x) => taint.has(x[1])); // (a prefix value: only a name known to be changed; an unset one is judged in the child that gets it, `BASH_ENV=$Q bash x.sh` stays allowed)
      const name = baseOf(c.argv[0] ?? '');
      const writes = c.argv.length > 0 && !isReadOnly(c, ctx) && !['export', 'declare', 'typeset', 'local', 'readonly', ...CD_CMDS].includes(name);
      // (only the script a shell / interpreter / source runs is exempt: every other word of it can be a write target, `node w.mjs $D/x`, `bash -c 'echo x > $D/x'`)
      const script = scriptFileOf(c.argv)?.file;
      const operands = script === undefined ? c.argv : c.argv.filter((w, i) => w !== script || c.argv.indexOf(w) !== i);
      if (writeTargetsOf(c, cmds[ci + 1]).some((r) => changed(r.target ?? '') || (typeof r.chdir === 'string' && changed(r.chdir))) || (writes && (operands.some(changed) || Object.entries(c.env ?? {}).some(([k, v]) => !PATH_LISTS.has(k) && taintedEnv(v))))) {
        return deny('the command writes through a variable that a sourced file (or a binder whose name is only known at run time) may have changed, so the file it reaches cannot be checked; write the path out');
      }
    }
  }

  // Why: after a `cd` into a directory only known at run time (`cd $UNSET`, `cd $(cmd)`, `cd -`, `cd $D` with D maybe-changed, a cd in a sourced file) the line works in a directory nobody
  // can name, so the rest of it is judged by the ordinary write checks as if the cwd were each protected directory and each directory above one (every writer model applies, none is listed
  // by name); inline interpreter code is refused (it can build any name at run time). Child frames inherit the flag and judge their own text the same way.
  // (FP: any relative write, or a command that is not read-only, after such a cd; an absolute path outside the protected set and reads stay allowed.)
  // (a pass that only judges the earlier files again, R17-F7, does not run the line's own commands in every assumed directory once more: the first pass already did, with the unknown state it ended in)
  let lastPass = () => null; // (the assumed-directory reruns of a line with a full list, run only when nothing else refuses it)
  if (unknownCwd() && !unknownSeeded) { // (R18-F1: also in a rerun that found the unknown state itself; a rerun seeded unknown by the pass above leaves it to that pass)    // (a script or fed file named relative to the unknown directory is judged where it may be: step 7 looks in the protected directories too; inline code is judged by its own text)
    // Why: when only the full directory list brought the line here, "a cd into a directory known only at run time" would send the reader looking for a cd that is not there (#1715)
    const onlyFull = ctx.dirsFull === true && !cdUnknown();
    const [when, fix] = onlyFull ? [`on a line that moves through more directories than the guard follows (${MAX_LINE_DIRS})`, '; split it into separate commands or use one absolute cd'] : ['after a cd into a directory known only at run time', ''];
    // Why: the directory may be BELOW a protected root (`cd $X` into ~/.claude/pipeline/hooks), where `echo x > ../guard.mjs` lands inside the root. With k = the `..` segments of the
    // relative write targets plus those of the `cd` steps, the line is also rerun with the cwd in each existing subdirectory of each protected root down to depth k (writes only).
    const ups = (w) => (typeof w === 'string' ? braceExpand(expandRefs(w, ctx), ctx).split(/\s+/).map((x) => (x && !isAbs(toPosix(x)) && !/^~(?:\/|$)/.test(x) ? toPosix(x).split('/').filter((s) => s === '..').length : 0)) : [0]);
    let cdUps = 0;
    let writeUps = 0;
    let writes = false; // (#1752: with nothing on the line that may write, nothing can climb back into a protected directory: no walk)
    for (const [ci, c] of cmds.entries()) {
      checkDeadline(ctx.budget); // (the evaluation deadline)
      const targets = writeTargetsOf(c, cmds[ci + 1]);
      if (targets.length || c.wrapperOuts?.length || (c.argv.length && !CD_CMDS.has(baseOf(c.argv[0])) && !isReadOnly(c, ctx))) writes = true;
      for (const r of targets) {
        if (r.dir && r.layout === 'prefix' && !r.strict) continue; // (#991 Rule C: npm writes nothing into its --prefix: the unknown-directory rules below ask a file's questions)
        writeUps = Math.max(writeUps, ...ups(r.target));
        // (a relative target that still holds a run-time part may climb as far as it likes)
        const e = expandRefs(r.target ?? '', ctx);
        if (/[`$]/.test(e) && !isAbs(toPosix(e)) && !/^~(?:\/|$)/.test(e) && (r.kind === 'wrapper' || !isFdDup(r, e))) return deny(`${r.kind === 'wrapper' ? `the command's wrapper (\`${r.wrapper}\`) writes a file at` : 'the command redirects output to'} a relative path with a part only known at run time ${when}, so the file it reaches cannot be checked; write the path out${fix}`);
      }
      if (!c.argv.length) continue;
      if (CD_CMDS.has(baseOf(c.argv[0]))) cdUps += Math.max(baseOf(c.argv[0]) === 'cd..' ? 1 : 0, ...c.argv.slice(1).flatMap(ups));
      else if (!isReadOnly(c, ctx)) writeUps = Math.max(writeUps, ...c.argv.slice(1).flatMap((w) => ups(w.replace(/^-{0,2}[\w-]+=/, ''))));
    }
    const depth = writes && (writeUps > 0 || cdUps > 0) ? writeUps + cdUps : 0;
    const below = [];
    if (depth > 0) {
      let level = ctx.lexRoots.filter((r) => Array.isArray(ctx.readDir(r)));
      for (let n = 0; n < depth && level.length; n++) {
        const next = [];
        for (const d of level) {
          for (const name of ctx.readDir(d) ?? []) {
            const sub = pathsFor().join(d, name);
            if (!Array.isArray(ctx.readDir(sub))) continue;
            if (below.length >= MAX_BELOW_ROOT_DIRS) return deny(`the command writes through a relative path with \`..\` ${when}, and the protected directories hold too many subdirectories to check it in each; write the directory out${fix}`);
            below.push(sub);
            next.push(sub);
          }
        }
        level = next;
      }
      // (the listing ran out before depth k: a command on the line may make the directories a deeper cwd would need)
      if (!level.length && cmds.some((c) => c.argv.length > 0 && MAKES_DIRS.has(baseOf(c.argv[0])))) return deny(`the command writes through a relative path with \`..\` ${when}, and the line may create directories below a protected one, so it cannot be checked; write the directory out${fix}`);
    }
    const at = ctx.frames.indexOf(frame);
    const outer = ctx.frames.slice(0, at).map((f) => ({ ...f, recs: [...f.recs] }));
    const assumedPass = () => {
      for (const d of unique([...assumedCwds(ctx), ...below])) {
        countCdRun(ctx.budget);
        const r = evaluateSameText(command, { ...opts, cwd: d, _assumedCwd: true, _writesOnly: true, _unknownCwd: false, _frames: outer.map((f) => ({ ...f, recs: [...f.recs] })) });
        if (r.decision === 'deny') return deny(`${when}, ${r.reason} (judged as if the directory were ${d})${ctx.bareCd ? BARE_CD_HINT : ''}${fix}`);
      }
      return null;
    };
    // Why: the reruns cost several times the line's own checks, and only a refusal can come of them: a long `cd` chain the checks below refuse anyway need not pay for them (#1715)
    if (onlyFull) lastPass = assumedPass;
    else {
      const refused = assumedPass();
      if (refused) return refused;
    }
  }

  // Output redirections write wherever they point, whatever the command: resolve every target (against the cwd and
  // every cd target, with ~ and variables expanded) and deny on a protected one. A symlink already pointing into
  // a protected root counts too.
  // (hoisted from below, where dirsOf uses it too: a wrapper's own `-C` leads somewhere the same way a cd target does)
  const landings = (e, base) => { // (where the cd target leads from each directory of base; a '..' after a symlink also reads as the target's parent, see collectDirs)
    const out = [];
    for (const d of base) {
      out.push(isAbs(e) ? pathsFor().normalize(e) : pathsFor().join(d, e));
      if (/(?:^|\/)\.\.(?:\/|$)/.test(e)) {
        let cur = isAbs(e) ? '/' : d;
        for (const seg of e.split('/')) {
          if (seg === '' || seg === '.') continue;
          cur = seg === '..' ? pathsFor().dirname(realResolve(cur, ctx.api)) : pathsFor().join(cur, seg);
        }
        out.push(cur);
      }
    }
    const u = unique(out);
    return u.length > 32 ? null : u;
  };
  // The directories a wrapper's own file may land in: those of the whole line, as a redirect's are; a literal `-C` of a wrapper that comes BEFORE it narrows them (`cd <protected> && env -C /tmp script -q x.log ls` writes /tmp/x.log).
  // null: it cannot be told (a `-C "$X"`, two of them, `sudo -D`): a relative name is then refused.
  const wrapperDirs = (o) => {
    if (o.chdir === undefined) return dirs;
    if (o.chdir === null) return null;
    const e = expandRefs(o.chdir, ctx).replace(/\([^()]*\)$/, '');
    if (!e || /[$`(){}\\]/.test(e) || (e.startsWith('~') && !isAbs(e))) return null;
    return landings(e, dirs);
  };
  // (R3-B2) the node_modules of the workspaces a project directory declares in its package.json (`workspaces`: an array, or { packages }), as far as cheap: a literal path, or segments with a `*` / `**` read from the directory listings, at most 64 found. (R4-B1) A limit that cuts the walk (64 workspaces found, 32 patterns, 256 entries of a `*` listing, 2000 directories listed, depth 12) makes the list incomplete: null, and the caller refuses. (R4-B2) A segment with any character beyond [A-Za-z0-9._-] (a leading `@` and `*` aside) reads as `*`; a directory that cannot be read cuts the walk too (over-reading is allowed, a missed workspace is not).
  // Read with the guard's own readText / readDir; a package.json that is missing, too big or not JSON declares none.
  const workspaceModules = (proj) => {
    let ws;
    try { ws = JSON.parse(ctx.readText(pathsFor().join(proj, 'package.json')) ?? 'null')?.workspaces; } catch { return []; }
    if (ws && !Array.isArray(ws)) ws = ws.packages;
    if (!Array.isArray(ws)) return [];
    const found = [];
    let cut = false;
    let dirsRead = 0;
    // (R5-B2) npm's map-workspaces takes a match only when it is a directory holding a package.json: a file, or a directory without one, is no target and costs nothing of the 64
    const isPkg = (d) => { const pj = pathsFor().join(d, 'package.json'); return ctx.readText(pj) !== null || ctx.api.existsSync(pj); };
    const walk = (base, segs, depth) => {
      if (!segs.length) { if (!isPkg(base)) return; if (found.length >= 64) { cut = true; return; } found.push(pathsFor().join(base, 'node_modules')); return; }
      const [sg, ...rest] = segs;
      if (sg === '.' || sg === '') return walk(base, rest, depth + 1);
      if (/^@?[A-Za-z0-9._-]+$/.test(sg)) return walk(pathsFor().join(base, sg), rest, depth + 1);
      if (sg === '**') walk(base, rest, depth + 1); // (zero levels)
      checkDeadline(ctx.budget);
      const names = ctx.readDir(base);
      if (names === false) cut = true; // (R4-B1: a read error is an unknown list)
      if (!Array.isArray(names)) return;
      if (depth > 12 || ++dirsRead > 2000) { cut = true; return; } // (R5-F1: a `**` walk over a source tree is bounded by the directories it lists and their depth, not by the 64 workspaces)
      if (sg === '**') { for (const n of names) if (n !== 'node_modules' && !n.startsWith('.')) walk(pathsFor().join(base, n), segs, depth + 1); return; }
      const re = new RegExp(`^${/^@?[A-Za-z0-9._*-]+$/.test(sg) ? sg.split('*').map(escapeRe).join('.*') : '.*'}$`, 'i'); // (npm's glob ignores case on darwin / win32: over-reading is allowed)
      if (names.length > 256) cut = true;
      for (const n of names.slice(0, 256)) if (n !== 'node_modules' && re.test(n)) walk(pathsFor().join(base, n), rest, depth + 1);
    };
    // (R5-B1) brace groups are expanded into separate patterns BEFORE the split on '/' (`packages/{api,clients/web}` is two paths); more than 32 patterns, a nested or unbalanced group: the list is incomplete
    const pats = [];
    const expand = (q, from) => {
      if (pats.length > 32) { cut = true; return; }
      const i = q.indexOf('{', from);
      if (i < 0) { pats.push(q); return; }
      const j = q.indexOf('}', i);
      const inner = j < 0 ? '' : q.slice(i + 1, j);
      if (j < 0 || inner.includes('{')) { cut = true; pats.push(q); return; }
      if (!inner.includes(',')) { if (inner.includes('/')) cut = true; expand(q, j + 1); return; } // ({x} alone is no alternation: the segment reads as `*` below)
      for (const alt of inner.split(',')) expand(q.slice(0, i) + alt + q.slice(j + 1), i);
    };
    if (ws.length > 32) cut = true;
    for (const w of ws.slice(0, 32)) if (typeof w === 'string' && !w.startsWith('!') && !isAbs(w)) expand(toPosix(w), 0);
    for (const q of pats.slice(0, 32)) walk(proj, q.split('/'), 0);
    if (pats.length > 32) cut = true;
    return cut ? null : found;
  };
  // one body for a redirect's target and a wrapper's own file; `verb` opens the refusal (their wording differs, not their rule)
  // (#991: `dir`: the target is a directory a runner writes below; a directory ABOVE a protected place is no write to it, only the directory itself or a place inside it is refused)
  const judgeWrite = (verb, target, tdirs, dyn, dir = false) => {
    const e = expandRefs(target, ctx);
    // Why: a target built at run time (`echo settings.json`, an unset name) inside a protected directory can be any file there
    if (((dyn || /[`$]/.test(e)) && tdirs.some((d) => ctx.hit(d) || ctx.hitAncestor(d) || ctx.hitTree(d))) || (protectedAnywhere && LAST_WORD_RE.test(e))) return deny(`${verb} ${target}, a name only known at run time, inside a protected pipeline directory, so the file it reaches cannot be checked; write the path out (${PROTECTED_MSG})`);
    const abs = isAbs(e) ? [pathsFor().normalize(e)] : tdirs.map((d) => pathsFor().join(d, e));
    const viaLink = abs.some((p) => !/[*?[]/.test(p) && (ctx.hit(realResolve(p, ctx.api)) || ctx.hitInode(p)));
    if (dir) return m.rawHit(target, tdirs) || m.pathHit(target, tdirs, false) || viaLink ? deny(`${verb} ${target}, which is a protected pipeline directory or a place inside one (${PROTECTED_MSG})`) : null;
    if (m.rawHit(target, tdirs) || m.pathHit(target, tdirs, true) || viaLink) return deny(`${verb} ${target}, which is a protected pipeline file or the directory that holds it (${PROTECTED_MSG})`);
    return null;
  };
  // a wrapper's own file or a directory its runner fills, judged by the one rule (#902, #991): a refusal, or null
  const judgeWrapperRec = (r) => {
    checkDeadline(ctx.budget); // (#902: each wrapper file is looked up on its own, up to 16 on a command: the clock is read per target)
    const tdirs = wrapperDirs(r);
    const verb = r.dir ? `\`${r.wrapper}\` writes below its cache, prefix, log or store directory` : `\`${r.wrapper}\` writes its ${WRAPPER_FILE[r.wrapper] ?? 'log'} file to`;
    for (const target of [r.target, ...braceExpand(expandRefs(r.target, ctx), ctx).split(/\s+/).filter((x) => x && x !== r.target)]) {
      if (tdirs === null && !isAbs(toPosix(expandRefs(target, ctx))) && !/^~(?:\/|$)/.test(expandRefs(target, ctx))) return deny(`\`${r.wrapper}\` writes its ${WRAPPER_FILE[r.wrapper] ?? 'log'} file ${target} in a directory that cannot be told (a wrapper changed it), so the file it reaches cannot be checked; write the full path out`);
      const hit = judgeWrite(verb, target, tdirs ?? dirs, r.dyn, r.dir);
      if (hit) return hit;
    }
    return null;
  };
  for (const [ci, c] of cmds.entries()) {
    checkDeadline(ctx.budget); // (the evaluation deadline)
    for (const r of writeTargetsOf(c, cmds[ci + 1])) {
      if (!fileTarget(r)) continue;
      if (r.dir && r.layout !== undefined) { // (#991) a directory a package runner fills, read from the runner's original words (a record the unwrap reading did not repeat carries no layout: judgeWrapperRec asks it)
        checkDeadline(ctx.budget);
        if (r.strict) { const hitS = judgeWrapperRec(r); if (hitS) return hitS; } // (the unwrap reading gave this directory too: its rule and wording come first)
        const tdirs = wrapperDirs(r);
        const verbD = `\`${r.wrapper}\` writes its cache / log files (${r.via}) into`;
        const denyDir = (D) => deny(`${verbD} ${D}, a protected pipeline directory or one inside it (${PROTECTED_MSG})`);
        const nullBase = (D) => deny(`\`${r.wrapper}\` writes its cache / log files (${r.via}) into ${D} in a directory that cannot be told (a wrapper changed it), so the files it reaches cannot be checked; write the full path out`);
        for (const target of [r.target, ...braceExpand(expandRefs(r.target, ctx), ctx).split(/\s+/).filter((x) => x && x !== r.target)]) {
          const e = expandRefs(target, ctx);
          if (r.layout === 'npm-cache') { // Rule A: npm's known layout, each child judged as a redirect target is (the config folder itself, their parent, stays allowed as a redirect into it is)
            if (tdirs === null && !isAbs(toPosix(e)) && !/^~(?:\/|$)/.test(e)) return nullBase(target);
            for (const child of NPM_CACHE_CHILDREN) {
              checkDeadline(ctx.budget);
              const hitA = judgeWrite(verbD, `${target.replace(/\/+$/, '')}/${child}`, tdirs ?? dirs, false);
              if (hitA) return hitA;
            }
            continue;
          }
          if (r.layout === 'prefix') { // Rule C: npm writes nothing into its --prefix (measured), so no ancestor, tree, run-time-name or null-base rule: refused only when the word IS a protected place or one inside it
            if (assumedCwd) break; // (the rerun in each assumed directory asks the file rules of a directory nobody can name: a prefix is no file)
            let wsCut = false;
            const wsP = []; // (the directories of declared workspaces: real names, never skipped for a glob character the way a path built from a command word is)
            let absP = isAbs(e) ? [pathsFor().normalize(e)] : (tdirs ?? dirs).map((d) => pathsFor().join(d, e));
            if (r.tree) {
              // (R3-B1: a plain `npm ci` finds its project by walking up from the directory: the node_modules of each directory above counts too. R3-B2: it also empties the node_modules of every declared workspace of that project)
              if (r.up && !isAbs(e) && !/[*?[`$]/.test(e)) absP = absP.flatMap((p) => { const up = [p]; for (let q = pathsFor().dirname(pathsFor().dirname(p)); up.length < 64; q = pathsFor().dirname(q)) { up.push(pathsFor().join(q, 'node_modules')); if (pathsFor().dirname(q) === q) break; } return up; });
              absP = unique(absP.flatMap((p) => { const wm = workspaceModules(pathsFor().dirname(p)); if (wm === null) wsCut = true; wsP.push(...(wm ?? [])); return [p]; }));
              if (wsCut) return deny(`${verbD} ${target}, in a project with more workspaces (or a deeper pattern) than the guard lists, so the node_modules \`npm ci\` empties cannot all be checked; name fewer workspaces or run it elsewhere (${PROTECTED_MSG})`); // (R4-B1: an incomplete list is no list)
            }
            if (m.rawHit(target, tdirs ?? dirs) || m.pathHit(target, tdirs ?? dirs, false) || [...absP.filter((p) => !/[*?[`$]/.test(p)), ...wsP].some((p) => ctx.hit(realResolve(p, ctx.api)) || ctx.hitInode(p) || (r.tree && [ctx.hitAncestor, ctx.hitHolder, ctx.hitTranscriptDir, ctx.hitTranscriptBelow].some((hitQ) => hitQ(realResolve(p, ctx.api)))))) return denyDir(target); // (R2-B1: `npm ci` removes what is inside node_modules, a link to a folder ABOVE a protected one included)
            continue;
          }
          // Rule B (--logs-dir and another tool's directory): the names inside D are only known at run time
          const cut = e.search(/[`$]/);
          let K = cut < 0 ? e : e.slice(0, cut);
          if (cut >= 0) K = K.slice(0, K.lastIndexOf('/') + 1); // (a segment cut by the run-time piece names no directory)
          if (/^~(?:\/|$)/.test(K)) K = pathsFor().join(ctx.homePosix, K.slice(1));
          const kAbs = isAbs(toPosix(K));
          if (!kAbs && tdirs === null) return nullBase(target);
          { const hitB = judgeWrite(verbD, target, tdirs ?? dirs, false); if (hitB) return hitB; } // (the word's own rule as a redirect's: not the run-time-name rule of the directories the LINE is in, that is asked of D's landings below)
          const lands = kAbs ? [pathsFor().normalize(K)] : (tdirs ?? dirs).map((d) => (K ? pathsFor().join(d, K) : d));
          for (const p of lands) {
            checkDeadline(ctx.budget);
            if (/[*?[]/.test(p)) continue; // (a glob: judgeWrite's globHit read it)
            const rp = realResolve(p, ctx.api);
            if ([p, rp].some((q) => ctx.hit(q) || ctx.hitAncestor(q) || ctx.hitTree(q) || ctx.hitInode(q))) return denyDir(target);
          }
          if (m.rawHit(target, tdirs ?? dirs)) return denyDir(target);
        }
        continue;
      }
      if (r.kind === 'wrapper') {
        const hit = judgeWrapperRec(r);
        if (hit) return hit;
        continue;
      }
      // (a brace list is several targets: `> settings.{json,x}`; only `&N` / `&-` duplicate a descriptor, any other `&NAME` is the file NAME as well)
      for (const target of [r.target, ...(r.target.startsWith('&') ? [r.target.slice(1)] : []), ...braceExpand(expandRefs(r.target, ctx), ctx).split(/\s+/).filter((x) => x && x !== r.target)]) {
        const hit = judgeWrite('the command redirects output to', target, dirs, false);
        if (hit) return hit;
      }
    }
  }

  // sed's `w FILE` (and the w flag of s) writes a file too, whatever the program word looks like
  for (const c of cmds) {
    checkDeadline(ctx.budget); // (the evaluation deadline)
    if (!['sed', 'gsed'].includes(baseOf(c.argv[0] ?? ''))) continue;
    for (const target of sedWriteTargets(c.argv.slice(1))) {
      const e = expandRefs(target, ctx);
      const abs = isAbs(e) ? [pathsFor().normalize(e)] : dirs.map((d) => pathsFor().join(d, e));
      const viaLink = abs.some((p) => !/[*?[]/.test(p) && (ctx.hit(realResolve(p, ctx.api)) || ctx.hitInode(p)));
      if (m.rawHit(target, dirs) || m.pathHit(target, dirs, true) || viaLink) return deny(`sed writes to ${target}, which is a protected pipeline file or the directory that holds it (${PROTECTED_MSG})`);
    }
  }

  // A scan that was cut short (parse caps, dynamic commands, sizes) cannot prove a command harmless: fail closed
  // when the raw text names a protected file at all.
  if ((cmds.dynamic || ctx.dynamic) && protectedAnywhere) return deny('the command line is too complex or too dynamic to check and refers to a protected pipeline file');
  // #288 (found while fixing R3): a line of more than 5,000 words skips the per-token scans (tooMany), and the raw-text scan above matches a protected FILE, not the bare directory that holds it
  // (`find <config dir> x x x … -delete`). Fail closed: on such a line a word that resolves to a protected path, a directory above one (pathHit with ancestors, as the ordinary scan reads a word),
  // or the home directory or one of its parents denies.
  // The home directory and each of its parents hold the protected tree, so a word that resolves to one of them is an ancestor of a protected path like any other: a command that is not read-only is
  // refused on it (`rm -rf ~`, `find / -delete`, `mv ~ /tmp/x`), see `names`. A cheap filter first: a word with no `/`, `~`, `$`, backtick, glob or brace character, no `claude` and not `.` / `..`
  // cannot name one (a bare relative word reaches a protected root only from a cwd that is inside or above one, which insideRoot already covers).
  // (R4-F2 #288: the lexical home and its resolved form, as every other home comparison reads it; $HOME can be a symlink)
  const homeChain = new Set();
  const homeRaw = []; // (R7-F3: a glob folds its text itself, one unit at a time: it is given the directories as they are written, not lower-cased as a whole)
  for (const home of unique([ctx.homePosix, realResolve(ctx.homePosix, ctx.api)])) {
    for (let d = home, n = 0; n < 32; n++) {
      homeChain.add(ctx.ci ? d.toLowerCase() : d);
      homeRaw.push(d);
      const up = pathsFor().dirname(d);
      if (up === d || up === '.') break;
      d = up;
    }
  }
  const maybePath = /[/~$`\\*?[{]|claude|^\.\.?$/i;
  // R4-B2: a glob word is matched against each member of the chain (a glob that globToRe cannot read is a hit); R4-F2: ~NAME spellings, see homeWord
  const globMemo = new Map(); // (a long line repeats the same words and directories: each glob is built once)
  const hitChain = (path) => {
    const e = trimSlashes(pathsFor().normalize(path), 1);
    if (/[*?[]/.test(e)) {
      let hit = globMemo.get(e);
      if (hit === undefined) {
        const re = globToRe(e, ctx.ci);
        hit = re.unreadable === true || homeRaw.some((h) => re.test(h));
        globMemo.set(e, hit);
      }
      return hit;
    }
    return homeChain.has(ctx.ci ? e.toLowerCase() : e);
  };
  // R5-F5: a `..` after a symlink is the PHYSICAL parent of the link's target, which the lexical reading above has already dropped: the word is also read the way the kernel resolves it
  // R6-F4: and a word that reaches home through a symlink with no `..` at all (`/tmp/link/` where the link is home) is read the way the kernel resolves it too: every absolute, glob-free word, memoised
  const realMemo = new Map();
  const realOf = (p) => { let r = realMemo.get(p); if (r === undefined) { checkDeadline(ctx.budget); r = realResolve(p, ctx.api, 0, ctx.budget); realMemo.set(p, r); } return r; };
  const hitPath = (p) => {
    if (hitChain(p)) return true;
    if (!/(?:^|\/)\.\.(?:\/|$)/.test(p)) return isAbs(p) && !/[*?[]/.test(p) && hitChain(realOf(p));
    const ph = physicalDots(p, ctx.api);
    return ph !== null && (hitChain(ph) || hitChain(realOf(ph)));
  };
  // R4-F1: the directories a command can run in. A command that follows a cd to a directory known now by && only (and by && only, up to it) runs in that directory alone: the cd ran and succeeded.
  // Any other join (; || | &) keeps the cd that may have failed or run elsewhere in view, so such a command is read against every directory of the line (`dirs`).
  const cdOf = (c) => CD_CMDS.has(baseOf(c.argv[0] ?? ''));
  // R9 (#288): a WHITELIST. Whether a cd surely ran before the next command is read from the PARSER and from nothing else: the line must be a sequence of simple commands joined by && ; a newline || | |& or &, with
  // at most (#373) a top-level subshell `( … )`, brace group `{ …; }` or `if CD; then …; [else …;] fi` of such a sequence, none inside another (`cmds.shape`, see simpleCommands: it is null for anything else). Any
  // `!`, coprocess, always block, function, loop, case, `elif`, nested construct, compound command, `[[`, command-less segment, cut-short parse or heredoc the parser and the shell may read differently turns the
  // narrowing off for the whole line: its commands are read against every directory of the line. (Rounds 5 to 8 listed what to refuse, and each found a construct not on the list.)
  const cdTarget = (c) => { // the plain target of a `cd` whose destination is known now, else null
    // (#373: the segment of `if cd X` / `then cd X` / `{ cd X` starts with the keyword the parser read, `c.kwLead`; its text is no part of the command)
    const raw = c.kwLead === undefined ? c.raw : c.raw.startsWith(c.kwLead) ? c.raw.slice(c.kwLead.length) : null;
    if (cdNameOf(c.argv[0]) !== 'cd' || raw === null || raw.includes('\\') || !PLAIN_CD.test(raw)) return null; // (R5-F1: `env cd`, `sudo cd`, `time cd` run no builtin in this shell)
    const rest = c.argv.slice(1).filter((a) => a !== '--' && !/^-[LPe@]+$/.test(a));
    if (rest.length > 1) return null;
    const word = rest.length ? rest[0].replace(/^\$\{?HOME\}?(?=\/|$)/, '~') : '~'; // (R19: a literal $HOME / ${HOME} is the home like ~; unknownCwd already refuses it when the line or a sourced file sets HOME)
    // (R9-F4: only a fully literal word is narrowed: no `$`, backtick, glob, bracket or brace, and `~` only as home itself or `~/…`, never `~NAME`, `~+`, `~-`; a variable can hold anything, from a branch or a loop that never ran)
    if (/[$`*?[\]{}()\\!]/.test(word) || (word[0] === '~' && word !== '~' && !word.startsWith('~/'))) return null;
    const e = expandRefs(word, ctx);
    if (!e || /^[+-]/.test(word) || /^[+-]/.test(e) || e.startsWith('~') || /[$`*?[(){}\\]/.test(e)) return null;
    if (!cdTargetLiteral(e, ctx.cdpath)) return null; // (R17: a name that is no literal folder; R19: a plain name leads anywhere only through CDPATH)
    return e;
  };
  // R5 (#288): the narrowing fails closed. A command is read against fewer directories ONLY when everything before it is positively known: the line is a plain sequence (see R9 above), every step of its
  // &&-chain is a plain `cd` to a literal path (or a command that cannot change the shell's directory), nothing earlier can change the directory behind our
  // back (chdir, eval, source, `.`, builtin / command / exec, an alias, a name that is only known at run time), and the cd target is read both lexically and through its symlinks (the real directory
  // too: `cd /tmp/link && find ..` is the link target's parent). Otherwise the command is read against every directory of the line (`dirs`).
  const withReal = (list) => unique([...list, ...list.map(realOf)]);
  const staticName = (c) => { const n = c.argv[0] ?? ''; return n === '[' || n === '[[' || (n !== '' && !/[$`*?[\](){}~'"\\<>=]/.test(n)); };
  const changesDir = (c) => (c.argv.length > 0 && (!staticName(c) || DIR_CHANGERS.has(baseOf(c.argv[0])))) ; // (R17: a bare word that is a directory makes the whole directory unknown, see dirLikeWord, so there is no narrowing at all then)
  // Narrowing needs a text of the whitelisted shapes (cmds.shape: it also covers a cut-short parse, a closer with no opener, a heredoc not located, a nested group, a function, a `!`), and no command that
  // changes the directory (a cd, eval, source, ...) in a trap action: it runs in this shell, but later. (Any other command inside a substitution or a `-c` string is another shell's, and the shapes have no loop,
  // case or nested group to run a command out of turn.) A `$'…'` string is read by the parser structurally (R8), so it needs no special case here (#373: R6-F2 / R7-F4 pinned it off; a cd target holding a `$` is no
  // literal, cdTarget); a `$"…"` string stays a fail-closed pin: the shells read it differently.
  const unsureChange = (c) => c.argv.length > 0 && (cdOf(c) || changesDir(c)) && c.depth > 0 && c.ctl?.trap !== false;
  const cdUnsure = !Array.isArray(cmds.shape) || cmds.dqTrans === true || cmds.some(unsureChange);
  const narrowDirs = new Map();
  // #373: the commands in order, with the parser's events for a subshell / brace group / if (cmds.shape). A command is narrowed to the directories of the chain only when every step to it is a join the shell runs only
  // after the cd succeeded: && (and `then` after the condition). The rules, all read from the parser's `sep` and events:
  //  - the chain survives only a join by && (any other join, `;` `||` `|` `&`, ends it), and a cd that follows `||` / `|` starts none (it may not have run, or may have run in a subshell);
  //  - a subshell runs from the directories known at its opening (the chain if its own join is &&); a cd inside it never leaks out: after the `)` the state is as before it (only `known` may have grown);
  //  - a brace group runs in this shell: its first command takes the group's own join, a cd inside persists after the `}`, and a `}` is looked through when the join after a cd is read (the group's status is its last command's);
  //    except a group entered by `||`, `|` or `&` (skipped, or run in a subshell): it exports no chain through its `}` (R1-B1);
  //  - `if CD; then BODY [else ELSE] fi`: the condition must be exactly one cd to a literal target, else nothing is narrowed. The body is joined to it as by && (it runs only when the cd succeeded); the else body and
  //    everything after the `fi` are read against every directory known (the chain ends);
  //  - inside a subshell, group or body entered with a live chain, `;` keeps the chain until a command that may change the directory has run there.
  const narrowShapes = (top) => {
    const evAt = shapeAt(cmds.shape);
    const joinAfter = (k) => { // the join that follows top[k]: the next command's own, `then` reads as &&, a `}` is looked through, any other closer ends the construct
      for (const e of evAt.get(k + 1) ?? []) {
        if (e.kind === '}') continue;
        if (e.kind === 'then') return '&&';
        if (e.kind === '(' || e.kind === '{' || e.kind === 'if') return e.sep;
        return null;
      }
      return top[k + 1]?.sep ?? null;
    };
    const joinOf = (k) => { // the join before top[k]: the first command of a subshell or group takes the construct's own, one after `then` is joined as by &&
      const l = evAt.get(k);
      const e = l ? l[l.length - 1] : undefined;
      if (e === undefined) return top[k].sep;
      if (e.kind === '(' || e.kind === '{') return e.sep;
      if (e.kind === 'then') return '&&';
      if (e.kind === 'else') return ';';
      return top[k].sep;
    };
    // #410: `cd DIR || exit 1` (also `|| exit`; not `|| return`, see below): when the cd fails the shell leaves, so whatever runs after the exit command surely follows a cd that succeeded. The exit must be a plain command of its own
    // (not a pipeline stage or a background job: those leave only a subshell), in the same construct as the cd.
    // (the same for a brace group, `cd DIR || { echo "no dir"; exit 1; }`: its last command is the exit and every command before it is joined by ; or a newline, so the exit surely runs when the group does)
    const leavesAfter = (k) => exitFollows(top, evAt, k); // the index of the command that surely follows a cd that succeeded, or -1 (shell-parse's one rule, the git guard's orExits reads it too)
    let resume; // (the chain a cd leaves for the command after its `|| exit`, { at, chain })
    let known = unique([ctx.cwd, ...seedDirs]); // where the shell can be so far
    let chain = null; // the directories after an &&-joined run of sure cd's
    let lost = false; // a cd whose destination is not known, or a command that may change the directory: nothing after it is narrowed
    const stack = []; // the open constructs (the parser allows one level)
    for (let k = 0; k <= top.length; k++) {
      checkDeadline(ctx.budget);
      for (const e of evAt.get(k) ?? []) {
        const fr = stack[stack.length - 1];
        if (e.kind === '(' || e.kind === '{') {
          if (e.sep !== '&&') chain = null;
          stack.push({ kind: e.kind, chain0: chain, lost0: lost, live: chain !== null, touched: false, skip: e.kind === '{' && (e.sep === '||' || e.sep === '|') });
        } else if (e.kind === 'if') stack.push({ kind: 'if', from: k, live: false, touched: false });
        else if (!fr) return false;
        else if (e.kind === ')') { stack.pop(); chain = fr.chain0; lost = fr.lost0; }
        else if (e.kind === '}') { stack.pop(); if (fr.skip) chain = null; } // (R1-B1: a group entered by || | may not run at all, or runs in a subshell: no cd inside it leaves a chain behind; #411: one entered by & runs in this shell, only the command before the & is the job)
        else if (e.kind === 'then') {
          if (k - fr.from !== 1 || !cdOf(top[k - 1]) || cdTarget(top[k - 1]) === null) return false; // (the condition: exactly one cd to a literal target)
          fr.live = chain !== null;
          fr.touched = false;
        } else if (e.kind === 'else') { chain = null; fr.live = false; } else { stack.pop(); chain = null; } // (fi)
      }
      if (k === top.length) break;
      const c = top[k];
      const sep = joinOf(k);
      const fr = stack[stack.length - 1];
      const entered = (evAt.get(k) ?? []).some((e) => e.kind === '(' || e.kind === '{'); // (the first command of a subshell or group: it runs whenever the construct does, whatever joined the construct to what is before it)
      if (resume !== undefined && resume.at === k && (sep === ';' || sep === '&&')) chain = resume.chain;
      else if (sep !== '&&') chain = sep === ';' && fr !== undefined && fr.live && !fr.touched ? chain : null;
      if (chain && chain.spanEnd !== undefined && cmds.indexOf(c) > chain.spanEnd) chain = null; // (#529: a chain a cd made inside a `&>` span ends with the span: dash ran the cd in a child, the commands after it are in the old directory)
      if (chain) narrowDirs.set(c, chain);
      if (fr && (cdOf(c) || changesDir(c))) fr.touched = true;
      if (!cdOf(c)) {
        if (changesDir(c)) { lost = true; chain = null; }
        continue;
      }
      const t = lost ? null : cdTarget(c);
      const reach = t === null ? null : landings(t, chain ?? known);
      if (reach === null) { lost = true; chain = null; continue; }
      const here = withReal(reach);
      if (c.maybeBgEnds !== undefined) here.spanEnd = Math.min(...c.maybeBgEnds); // (#529: the earliest span the cd is in: the chain lasts only to its end)
      known = unique([...known, ...here]);
      if (known.length > 32 || here.length > 32) { lost = true; chain = null; continue; }
      const ran = (sep !== '||' && sep !== '|') || entered; // (a cd after || or | may not have run, unless it opens the subshell or group that was entered that way)
      chain = ran && joinAfter(k) === '&&' ? here : null;
      if (ran && joinAfter(k) === '||') { const at = leavesAfter(k); if (at >= 0) resume = { at, chain: here }; }
    }
    return stack.length === 0;
  };
  if (opts._writesOnly !== true && !cdUnsure && cmds.some(cdOf) && !cdUnknown()) { // (#1715: a full list keeps this narrowed reading: it can pin a directory the list had no room for)
    if (!narrowShapes(cmds.filter((c) => !(c.depth > 0)))) narrowDirs.clear(); // (the commands inside a substitution are listed before the one that holds them)
  }
  // the command's own working directory, { ds, unknown }: its wrapper's directory (env -C DIR / --chdir, applied on top of the narrowed base), then git -C DIR / make -C DIR / tar -C DIR, each relative to the one
  // before it. R5-F4: a directory that is not a known string (two wrappers, sudo -D, a run-time value) makes the directory unknown, and a relative operand is then a hit (see homeWord).
  // #373: `git -C "$(git rev-parse --show-toplevel)"` (quoted or not, only this exact text and an optional `/literal/suffix`): git is given the root of the repository the command's own directory is in,
  // found NOW by the same `.git` walk as `cd $(git rev-parse --show-toplevel)` (gitRootFrom), for each directory the command can run in. Where no repository is found the substitution prints nothing, `-C ""` leaves the
  // directory, and git fails outside a repository: that directory adds nothing (an empty reading) unless the subcommand works there (init, clone), when it stays as it is. Refused (read as run-time unknown) when anything on the
  // line or in the environment can move git's repository or configuration (GIT_DIR, GIT_WORK_TREE, GIT_CEILING_DIRECTORIES, PATH, HOME ...), when an earlier command of the line is a git command other than rev-parse (an init,
  // clone, config or worktree could make or move a repository), when the line sources or evals text, or when the repository's configuration may move its root.
  const TOPLEVEL_WORD = /^\$\(\s*git\s+rev-parse\s+--show-toplevel\s*\)(\/[\w.-]+(?:\/[\w.-]+)*)?$/;
  let topGuard; // (once per line: the first command that must not be preceded by a git command other than rev-parse, and whether any variable moves git)
  const topIndex = new Map();
  const toplevelDirs = (c, base, suffix) => {
    if (topGuard === undefined) {
      cmds.forEach((x, i) => topIndex.set(x, i));
      const firstBad = cmds.findIndex((x) => (baseOf(x.argv[0] ?? '') === 'git' && x.argv[1] !== 'rev-parse') || /\.git\b|gitconfig/i.test(x.raw ?? '') || Object.keys(x.env ?? {}).some((k) => /^GIT_CONFIG_(?:KEY|VALUE)_/.test(k)));
      const envMoves = GIT_MOVERS.filter((n) => n !== 'PATH' && n !== 'HOME' && n !== 'XDG_CONFIG_HOME').some((n) => ctx.env[n] !== undefined);
      topGuard = { firstBad, ok: !envMoves && !lineTouches(GIT_MOVERS, cmds, ctx) && !cmds.some((x) => x.argv.length > 0 && ['source', '.', 'eval'].includes(baseOf(x.argv[0]))) };
    }
    if (!topGuard.ok || (topGuard.firstBad >= 0 && topGuard.firstBad < topIndex.get(c)) || /(?:^|\/)\.\.(?:\/|$)/.test(suffix ?? '')) return null;
    const args = c.argv.slice(1);
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) i += ['-C', '-c', '--git-dir', '--work-tree', '--namespace'].includes(args[i]) ? 2 : 1;
    const makes = i >= args.length || ['init', 'clone'].includes(args[i]); // (works outside a repository, or no subcommand read)
    const out = [];
    for (const d of base) {
      const root = gitRootFrom(d, ctx);
      if (root === null) return null;
      if (root === undefined) { if (makes) out.push(d); } else out.push(pathsFor().normalize(pathsFor().join(root, suffix ?? '')));
    }
    return unique(out);
  };
  // R1-B2 / R1-F2 / R1-B3: the toplevel word is read only when it is the git command's SOLE directory option and its only repository-moving option: no wrapper chdir (env -C, --chdir, sudo -D), no other -C
  // (before it the substitution would be read in the wrong directory, after it git runs in a directory this reading cannot give), no --git-dir / --work-tree / -c / --bare / --namespace ... (git is given its
  // repository, so "no repository found" no longer means "git fails"). Any other case reads it as unknown, as before #373.
  const HARMLESS_GIT_OPTS = new Set(['--no-pager', '-P', '--no-optional-locks', '--no-replace-objects', '--literal-pathspecs', '--no-literal-pathspecs']);
  const soleToplevel = (c) => {
    if (c.chdir !== undefined) return false;
    let dirOpts = 0;
    const args = c.argv.slice(1);
    for (let i = 0; i < args.length && args[i].startsWith('-'); i++) {
      if (args[i] === '-C') { dirOpts++; i++; } else if (!HARMLESS_GIT_OPTS.has(args[i])) return false;
    }
    return dirOpts === 1;
  };
  // (shell: the folders the shell itself may stand in, before the command moves with -C or --chdir: what `$PWD` names. A wrapper's `-C` folder and the folders of options are none of them, save for a
  // command inside a wrapper's script, whose shell the wrapper started there: marked inWrapperScript, since a -C of its own replaces the chdir null that says so)
  // (gitDirWords: the -C values of a git command already read by the caller, instead of the ones baseDirsOf finds)
  // (inside a wrapper's script, a command whose words name the shell's folder is also read from every directory, as not known, like one without a -C of its own, when a wrapper's folder on the line is known only at run
  // time: a value not worked out, `~-`, a glob, or two wrappers, chdir null)
  let wrapperUnsure;
  const wrapperFolderUnsure = () => (wrapperUnsure ??= cmds.some((x) => {
    if (typeof x.chdir !== 'string') return x.chdir === null && !x.inWrapperScript;
    const e = expandRefs(x.chdir, ctx);
    return /[$`(){}*?[\\]/.test(e) || (e.startsWith('~') && !isAbs(e));
  }));
  const SHELL_FOLDER = /\$\{?PWD(?![A-Za-z0-9_])|(?:\$\(|`)\s*pwd\b/;
  const folderNamed = new Map(); // (dirsOf is asked per word of a very long command)
  const namesShellFolder = (c) => {
    if (!folderNamed.has(c)) folderNamed.set(c, [...c.argv, ...(c.redirects ?? []).map((r) => r.target ?? '')].some((w) => SHELL_FOLDER.test(w) || SHELL_FOLDER.test(expandRefs(w, ctx))));
    return folderNamed.get(c);
  };
  const dirsOf = (c, gitDirWords = null) => {
    const shell = withReal(narrowDirs.get(c) ?? (c.inWrapperScript || c.chdir === null ? dirs : cwdDirs));
    let cur = withReal(narrowDirs.get(c) ?? dirs);
    let unknown = false;
    const apply = (v, tool = '') => {
      const tl = tool === 'git' ? TOPLEVEL_WORD.exec(v) : null;
      if (tl) {
        const to = soleToplevel(c) ? toplevelDirs(c, cur, tl[1]) : null;
        if (to === null || to.length > 32) unknown = true; else cur = withReal(to);
        return;
      }
      const e = expandRefs(v, ctx).replace(/\([^()]*\)$/, ''); // (a trailing zsh glob qualifier is no part of the name)
      if (!e || /[$`(){}\\]/.test(e) || (e.startsWith('~') && !isAbs(e))) { unknown = true; return; }
      const to = landings(e, cur);
      if (to === null) unknown = true; else cur = withReal(to);
    };
    if (c.chdir === null) unknown = true; else if (typeof c.chdir === 'string') apply(c.chdir);
    if (['git', 'make', 'gmake', 'tar', 'bsdtar', 'gtar'].includes(baseOf(c.argv[0] ?? ''))) for (const v of gitDirWords ?? baseDirsOf(c.argv)) apply(v, baseOf(c.argv[0]));
    if (c.inWrapperScript && wrapperFolderUnsure() && namesShellFolder(c)) { unknown = true; cur = unique([...cur, ...withReal(dirs)]); }
    return { ds: cur, unknown, shell };
  };
  // #1775 #1848: the paths a word that still starts with `$PWD`, in any of its spellings, names; none for any other word
  const pwdPaths = (w, shell) => { const e = pwdSpelled(w, ctx); return PWD_HEAD.test(e) ? shell.map((d) => e.replace(PWD_HEAD, () => d)) : []; };
  const NON_PATH_OPTIONS = new Set(['base', 'base-href', 'public-path', 'basename', 'deploy-url']); // (a URL prefix, not a path: `vite build --base=/`)
  const SLASH_NOT_A_PATH = new Set(['expr', 'ssh', 'docker', 'podman', 'kubectl', 'oc', 'scp', 'mosh', 'bc', 'dc', 'curl', 'wget', 'gh']); // (a lone `/` is division, or a path on another machine / in a container)
  // R4-F2: ~u (and ~$USER) is home, ~+ is each directory the command may be in, ~- and any other ~NAME are only known at run time (a hit: this is asked of commands that are not read-only)
  const couldNameHome = (x) => {
    if (/[$`*?[{~]/.test(x)) return true;
    const chain = unique([ctx.homePosix, realResolve(ctx.homePosix, ctx.api)]).flatMap((h) => h.split('/').filter(Boolean)).map((s) => (ctx.ci ? s.toLowerCase() : s)); // (the lexical and the resolved home, as homeChain reads them)
    return x.split('/').some((s) => s === '.' || s.includes('..') || chain.includes(ctx.ci ? s.toLowerCase() : s));
  };
  const homeWord = (word, wdirs = dirs, cname = '', unknownWd = false) => {
    const opt = /^--([\w-]+)=./.exec(word);
    const w = opt ? word.slice(word.indexOf('=') + 1) : word;
    if (!w || w.startsWith('-')) return false; // (an option, or a lone `-`)
    if (w === '/' && ((opt && NON_PATH_OPTIONS.has(opt[1])) || SLASH_NOT_A_PATH.has(cname))) return false;
    const hits = (paths) => paths.some(hitPath);
    const under = (d, x) => `${trimSlashes(d)}/${x}`; // (not normalized: a `..` is read lexically and physically, see hitPath)
    const wu = w.replace(USER_RE, ctx.user);
    if (/^~\+(?:\/|$)/.test(wu)) return unknownWd || hits(wdirs.map((d) => under(d, wu.slice(2) || '.')));
    let x = expandRefs(w, ctx);
    const plus = ctx.homePosix + '+'; // (expandRefs reads ~+ as the home directory and a plus: a variable that holds it, too)
    if (x.startsWith(plus)) { // (and ~+2, a directory-stack entry: only known at run time)
      const rest = x.slice(plus.length);
      return rest !== '' && rest[0] !== '/' ? true : unknownWd || hits(wdirs.map((d) => under(d, rest || '.')));
    }
    if (x[0] === '~' && !isAbs(x)) {
      const slash = x.indexOf('/'); // (R6-F1: not /^~([^/]*)(.*)$/, which retries from every character when the rest holds a newline)
      const who = slash < 0 ? x.slice(1) : x.slice(1, slash);
      if (!(ctx.ci ? who.toLowerCase() === ctx.user.toLowerCase() : who === ctx.user)) return true;
      x = ctx.homePosix + (slash < 0 ? '' : x.slice(slash));
    }
    // a relative word is resolved against the directories the command can run in and normalized (`.`, `..`)
    if (isAbs(x)) return hitPath(x);
    // R5-F4: a directory only known at run time: a relative word can reach home from there; #307: only a word that could (`.`, `..`, a word with `..`, a glob, a run-time piece, or a name that is a segment of the home chain)
    return (unknownWd && couldNameHome(x)) || hits(wdirs.map((d) => under(d, x)));
  };
  // what a command is given as operands: the value of a URL-prefix option is none
  const operandsOf = (c) => {
    let ws = wordsOf(c).slice(1);
    if (baseOf(c.argv[0] ?? '') === 'git') {
      // R5-F4: git's subcommand is no path (`git -C "$X" status`), and a -C value only known at run time is the command's directory (dirsOf), not an operand
      const out = [];
      let i = 0;
      for (; i < ws.length && ws[i].startsWith('-'); i++) {
        if (['-C', '-c', '--git-dir', '--work-tree', '--namespace'].includes(ws[i]) && i + 1 < ws.length) {
          i++;
          if (ws[i - 1] === '-C' && RUNTIME_PART.test(ws[i])) continue;
          out.push(ws[i]);
        } else out.push(ws[i]);
      }
      ws = [...out, ...ws.slice(i + 1)];
    }
    return ws.filter((w, i) => !(i > 0 && /^--[\w-]+$/.test(ws[i - 1]) && NON_PATH_OPTIONS.has(ws[i - 1].slice(2))));
  };
  // R5-B4: a dry run is a literal -n / --dry-run that stands as its own option (or a short cluster of letters without e) before `--`, and is not the value of -e / --exclude (`-e -n`, `-enode_modules`, `--exclude=-n`, `--exclude -n`)
  // R6-B2: the options are read in order and the last one wins: any `--no-…` word (`--no-dry-run` and every abbreviation of it) is not a dry run
  const gitCleanDryRun = (rest) => {
    let dry = false;
    for (let k = 0; k < rest.length; k++) {
      const a = rest[k];
      if (a === '--') break;
      if (a === '--dry-run') dry = true;
      else if (a.startsWith('--no-')) dry = false;
      else if (a.startsWith('--')) { if (a.length >= 3 && !a.includes('=') && '--exclude'.startsWith(a)) k++; } // (--exclude and its abbreviations take the next word)
      else if (/^-[A-Za-z]+$/.test(a)) {
        if (a.includes('e')) { if (a.indexOf('e') === a.length - 1) k++; } // (-e takes the rest of the cluster, or the next word: the value is no option either way)
        else if (a.includes('n')) dry = true;
      }
    }
    return dry;
  };
  // item 7: a command whose only operand is the directory it runs in (`git clean -fdx`, `find -delete`)
  const implicitCwd = (c, name) => {
    const args = c.argv.slice(1);
    if (name === 'git') {
      let i = 0;
      while (i < args.length && args[i].startsWith('-')) i += ['-C', '-c', '--git-dir', '--work-tree', '--namespace'].includes(args[i]) ? 2 : 1;
      return args[i] === 'clean' && !gitCleanDryRun(args.slice(i + 1));
    }
    if (name === 'find') {
      let i = 0;
      while (i < args.length && (/^-[HLP]$|^-O\d?$/.test(args[i]) || args[i] === '-D')) i += args[i] === '-D' ? 2 : 1;
      return i >= args.length || /^[-(!]/.test(args[i]);
    }
    return false;
  };
  // #1775: rsync's words for its flags and dry run, with the shell's folder filled in: it is absolute, so such a word is no option. Only where it surely stays one: the shell stands in one folder
  // (cwdDirs: `dirs` also holds folders a command names, rsync's destination included) with no blank in its name, the line gives no PWD or IFS, and nothing after the folder's spelling is made at run time
  // (such a part may split the word in two, `$PWD/$NAME`, and the second be an option). Never in a wrapper's script: its shell stands in the wrapper's folder, which cwdDirs does not hold and two wrappers lose.
  // (The command is not copied: its folders are looked up by identity.)
  const shellFilled = (c, words) => {
    if (c.inWrapperScript || !words.some((w) => RUNTIME_PART.test(w))) return words;
    const at = narrowDirs.get(c) ?? cwdDirs;
    if (at.length !== 1 || withReal(at).some((d) => /\s/.test(d)) || lineTouches(['PWD'], cmds, ctx) || ifsMayBeSet(ctx)) return words;
    return words.map((w) => {
      const head = PWD_HEAD.exec(w) ?? PWD_PARAM.exec(w) ?? (ctx.pwdBuiltin ? PWD_COMMAND.exec(w) : null);
      const f = head && !RUNTIME_PART.test(w.slice(head[0].length)) ? pwdPaths(w, at)[0] : undefined;
      return f && !RUNTIME_PART.test(f) ? f : w;
    });
  };
  // an rsync that surely only previews (see the home check below for the conditions; R1-B2 of #1693: a quoted option value only known at run time is no option word)
  const rsyncDryRun = (c) => [true, false].every((split) => {
    const r = rsyncOperands(shellFilled(c, wordsOf(c)), ctx, c, split);
    return r.dry && !rsyncFlags([c.argv[0], ...r.own], ctx, c).unknown;
  }) && rsyncNamesSure(cmds, cmds.indexOf(c), ctx, shellFilled(c, c.argv.slice(1)));
  const PLAIN_RSYNC = /^-(?:[acghilnopqrtuvxzADEHSWX]+|-(?:archive|recursive|verbose|quiet|progress|stats|human-readable|itemize-changes|compress|checksum|dry-run|times|perms|links|update|del|delete(?:-before|-during|-delay|-after|-excluded)?|(?:ex|in)clude(?:-from)?(?:=.*)?))$/s;
  // #1733: an rsync that surely only lists (#1807: or is a dry run) and writes nothing anywhere: every other option a known plain one (a log, batch or remote-shell option is not), no word made at run time but an untouched `$HOME/`, no RSYNC_… variable
  // (R2-B1 of #1801: in a preview no flag writes: a cluster with no letter that takes a value, a known flag but the daemon's, a `--no-…`, a limit that is a plain number)
  const RSYNC_LIMIT = /^--(?:timeout|contimeout|bwlimit|max-size|min-size|max-delete|modify-window|port)(?:=[\w.]+)?$/;
  const plainListing = (a) => PLAIN_RSYNC.test(a) || /^-(?:(?![efBTM])[A-Za-z0-9])+$/.test(a) || /^--no-[a-z-]+$/.test(a) || RSYNC_LIMIT.test(a) || (a.startsWith('--') && RSYNC_FLAG_LONG.includes(a.slice(2)) && !/^--(?:daemon|detach)$/.test(a));
  const rsyncWritesNothing = (c) => {
    // (#1807: `-n` / `--dry-run` count unless `--no-n` or `--no-dry-run`, shortened down to `--no-d`, could switch the dry run off again; a cluster with a letter that takes a value is no plain word, refused below)
    const dryStays = !c.argv.some((a) => a === '--no-n' || (a.length >= '--no-d'.length && '--no-dry-run'.startsWith(a)));
    const previews = (a) => a === '--list-only' || (dryStays && /^(?:--dry-run|-[A-Za-z0-9]*n[A-Za-z0-9]*)$/.test(a));
    if (!c.argv.some(previews)) return false;
    const oddHome = homeNamed(raw);
    const bare = (s) => (oddHome ? s : noHome(s));
    if (c.fanWords || ctx.shadowed?.has(c) || /RSYNC_/.test(raw) || unquotedGlob(bare(c.raw)) || /[{}]/.test(withoutQuotes(bare(c.raw))) || c.argv.some((a) => /[{}]/.test(bare(a)) || RUNTIME_PART.test(bare(a)) || (a.startsWith('-') && a !== '--' && !plainListing(a)))) return false;
    for (let i = 1; i < c.argv.length && c.argv[i] !== '--'; i++) {
      if (previews(c.argv[i])) return true;
      if (/^--(?:ex|in)clude(?:-from)?$/.test(c.argv[i])) i++; // (its value)
      else if (RSYNC_LIMIT.test(c.argv[i]) && !c.argv[i].includes('=') && !/^\d[\w.]*$/.test(c.argv[++i] ?? '')) return false; // (R3-B2: a limit's separate value is a number; anything else may be the preview flag itself)
    }
    return false;
  };
  // #1695: a source known only as a wildcard or a run-time name can land on the protected script (`cp /tmp/backup/* .setup/`, `mv "staging/$F" .setup/`). What lands, DEST/basename(SRC), is judged: in a DEST that is, or holds, a holder
  // as a written file (elsewhere `cp "$f" ~/` is everyday work), a run-time name being any name directly in DEST (DEST/*). A name written out, or a wildcard that starts with a dot (`.*`), can also land AS a dot-named holder, wherever DEST is.
  // R1-B1 (#1726): a merging copy (rsync, cp -r / -a) writes INTO an existing folder of the same name, so there (`merges`) a wildcard that can name a holder folder directly in DEST is judged as that folder, a visible one too.
  // A wildcard only: a run-time name (`cp -r "$F" ~/`, `"${files[@]}"`) is not read so.
  // #1736: a source is judged also without a trailing zsh glob qualifier (`*(N)`, `*(/)`; the `(…)` of `$(…)`, `<(…)` is none), whose D makes its wildcard match dot names, as a dot option does.
  const qualified = (src) => {
    const bare = src.replace(/(?<![$<>=])\([^()]*\)$/, '');
    const dots = ctx.dotOption || src.slice(bare.length).includes('D');
    return unique([src, bare]).map((w) => [w, dots]);
  };
  const landsOnTarget = (dest, sources, ds, merges = false, globs = m) => { // (globs: the matchers a wildcard landing is judged by, see gitMovesHolder)
    const intoHolder = m.pathHit(dest, ds, 'holder', null, true);
    return sources.flatMap(qualified).some(([src, dots]) => {
      const s = toPosix(RUNTIME_PART.test(src) ? expandRefs(src, ctx) : src);
      const last = posix.basename(trimSlashes(s));
      if (!last || last === '.' || last === '..') return false; // (a folder's contents: copiesContentsIntoHolder / mergesContents)
      const name = RUN_TIME.test(last) || (RUN_TIME.test(s) && /`|\$[({]/.test(s)) ? '*' : last; // (a substitution or `${…}` may hold a `/`, which cuts the basename out of it)
      const land = `${trimSlashes(dest)}/${name}`;
      const by = /[*?[]/.test(name) ? globs : m;
      if ((intoHolder && by.pathHit(land, ds)) || ((name.startsWith('.') || !/[*?[]/.test(name)) && by.pathHit(land, ds, 'holder'))) return true;
      if (!merges || !/[*?[]/.test(last.replace(/\$\{[^}]*\}|\$\w+\[[^\]]*\]|\$[*?]/g, ''))) return false; // (the `[` `*` `?` of a parameter are no wildcard)
      // (each holder's name the wildcard matches; without `dots`, one that starts with `*`, `?` or `[` matches no dot name, which pathHit's own glob reading does not tell)
      const re = globToRe(name, ctx.ci);
      return ctx.holders.some((h) => { const b = posix.basename(h); return !(!dots && b.startsWith('.') && /^[*?[]/.test(name)) && re.test(b) && m.pathHit(`${trimSlashes(dest)}/${b}`, ds, 'holder'); });
    });
  };
  // a recursive cp merges; plain cp and install skip folders, and mv's rename onto a filled folder fails. An option word only known at run time may be -r: one that starts with `-`, or an unquoted one (a quoted "$x" is
  // one plain operand; "$@" and "${x[@]}" are several words, as are an unquoted $*, ${*} and ${x[*]}). #1748: a path (`$SRC/*`) is none: a `/` outside its substitutions and `${…}`; a stray `)` leaves that unknown, and the first of several words ("${x[@]}"/*) may still be an option.
  const pathLike = (w) => {
    const open = [];
    let tick = false;
    let slash = false;
    for (const ch of w) {
      if (ch === '`') tick = !tick;
      else if (tick) continue;
      else if (ch === '(' || ch === '{') open.push(ch === '(' ? ')' : '}');
      else if (ch === open[open.length - 1]) open.pop();
      else if (ch === ')') return false;
      else if (ch === '/' && !open.length) slash = true;
    }
    return slash;
  };
  // (R2-B1 of #1764: quotedWords lists a word with ANY quoting, so a `*` form is looked for in what is left once the quoted spans are removed. `"${a[*]}"` is written `"$*"` and a plain `${x}` `$x` first (#1776): withoutQuotes cannot read a `${` inside quotes. A line it cannot read counts as unquoted.)
  const starUnquoted = (c) => {
    const t = withoutQuotes(c.raw?.replace(/\$\{(?:\*|[A-Za-z_]\w*\[\*\])\}/g, '$*').replace(/\$\{([A-Za-z_]\w*)\}/g, '$$$1'));
    return t === null || /\$\{?\*|\[\*\]/.test(t);
  };
  const cpRecurses = (c) => wordsOf(c).slice(1).some((w) => {
    const e = RUNTIME_PART.test(w) ? expandRefs(w, ctx) : w;
    if (e.split(/\s+/).some((p) => /^-[^-tS]*[rRa]/.test(p) || /^--(?:rec|ar)/.test(p))) return true;
    return RUN_TIME.test(e) && (e.startsWith('-') || (/^[$`]/.test(e) && (/\$\{?@|\[@\]/.test(w) || (/\$\{?\*|\[\*\]/.test(w) && starUnquoted(c)) || ((!c.quotedWords?.has(w) || ctx.cpPartQuoted.has(w)) && !pathLike(e)))));
  });
  // #1792: a command whose own folder is only known at run time (`git -C "$X"`, `env -C "$X"`, `sudo -D "$X"`) may stand in a folder that holds a link target, or in any folder above one: those are read too (each list is built once, when first needed)
  const foldersAbove = (paths) => { const out = new Set(); for (const p of paths) for (let d = posix.dirname(p); !out.has(d); d = posix.dirname(d)) out.add(d); return [...out]; };
  let aboveHolders = null;
  const holderParents = () => (aboveHolders ??= unique([...ctx.holders, ...foldersAbove(ctx.holders)]));
  // the folders a holder check reads a word under, with the ones `$PWD` names: the shell fills it in before `env -C` moves
  const seenFrom = (list, shell) => Object.assign([...list], { pwd: shell });
  const holderDirs = (c, known = null) => {
    const { ds, unknown, shell } = dirsOf(c);
    const list = unknown ? unique([...(known ?? ds), ...holderParents()]) : (known ?? ds);
    return known ? list : seenFrom(list, shell);
  };
  const landsInHolder = (c, name) => {
    if (tooMany || opts._writesOnly === true || !ctx.holders.length) return false; // (#951)
    const ds = holderDirs(c);
    const merges = name === 'cp' && cpRecurses(c);
    return operandReadings(wordsOf(c), name).some((r) => r.dests.some((d) => landsOnTarget(d, r.sources, ds, merges)));
  };
  // #300: a CONTENTS merge into home or a parent of it (`rsync -a /tmp/x/ ~/`, `cp -a /tmp/x/. ~/`, `cp /tmp/x/.* ~/`) writes what the source holds (a `.claude/settings.json` staged there included) straight into the protected tree, and
  // destsOf cannot see it: it writes DIR/basename(SRC) and skips a basename of `.` or a glob. The sources that are a contents form: an rsync source with a trailing slash, a source whose basename is `.`, `..` (#1827) or a glob that starts with a dot
  // (`.*`: a visible-file glob never matches a dot folder), and a cp / install source with a trailing slash on macOS (BSD cp copies its contents). A dry run (rsync -n / --dry-run) writes nothing.
  // #1696: the same reading for a holder (rsync only: `hit` asks for a holder, `ds` = the command's own directories): there only a sure preview writes nothing (rsyncDryRun), and what lands as DEST/basename(SRC) is judged as well (a wildcard that can name the script, a named folder that lands as the holder).
  const mergesContents = (c, name, hit, ds = null) => {
    const words = wordsOf(c);
    // R1-B3 / R1-B2: rsync reads its own options (rsyncOperands: a value is no operand and no dry-run flag, `-t` is no target directory)
    const contents = (dests, sources) => dests.some(hit) && sources.some((src) => {
      const s = toPosix(src);
      if (s.endsWith('/') && (name === 'rsync' || ctx.platform === 'darwin')) return true;
      // R1-B4: a source only known at run time may be a folder with a trailing slash (an rsync call only: `cp "$f" ~/` is an everyday copy of one file)
      if (name === 'rsync' && RUN_TIME.test(s) && (/[`]|\$\(/.test(s) || RUN_TIME.test(s.slice(s.lastIndexOf('/') + 1)))) return true;
      const b = posix.basename(trimSlashes(s));
      // #1765: with dot matching (qualified) a wildcard that starts with `*`, `?` or `[` matches dot names too
      return b === '.' || b === '..' || /^\.[^/]*[*?[]/.test(b) || qualified(s).some(([w, dots]) => dots && /^[*?[]/.test(posix.basename(trimSlashes(w))));
    });
    if (name !== 'rsync') {
      return operandReadings(words, name).some((r) => {
        // #457: cp / install -T (--no-target-directory) copy the CONTENTS of a folder source onto the destination: `cp -rT /tmp/x ~` writes the staged protected files over the real ones, whatever the source is called
        if (r.noTarget && (name === 'cp' || name === 'install') && r.dests.some(hit)) return true;
        return contents(r.dests, r.sources.map((s) => (RUNTIME_PART.test(s) ? expandRefs(s, ctx) : s))); // (R1-B4: the source as the shell will pass it)
      });
    }
    const keepsNames = rsyncKeepsNames(c);
    // R3-F1: bash and zsh read a changed unquoted word differently; each reading that is no dry run is judged, and either one finding a contents merge counts
    return [true, false].some((split) => {
      const r = rsyncOperands(words, ctx, c, split);
      // #1755: the home check too asks for a sure preview: `[ -n "$D" ] && N=-n` may leave no -n
      if ((r.dry && ((ds === null && r.surely) || rsyncDryRun(c))) || r.pos.length < 2) return false;
      // #465: the last operand is the destination, unless it follows an unknown or ambiguous long option and is that option's value: then the one before it is (every such word is judged as a possible destination, R5-F2)
      // R6-B1: --files-from copies each listed name, relative to the source directory, directly beneath the destination (a slash on the source or not, -r or not: it implies --relative): a contents merge of the source
      // #464: --relative (-R) recreates the source's own path below the destination (`rsync -aR .stage-dir/x ~/`), the same landing, and --files-from implies it
      for (let ci = r.pos.length - 1; ci >= 1; ci--) {
        if ((r.filesFrom || r.relative) && [r.pos[ci], ...r.backups.dirs].some(hit)) return true;
        const from = r.expanded.slice(0, ci);
        const sources = [...from, ...from.flatMap((e, k) => (e === r.pos[k] ? writtenReadings(e, keepsNames) : remoteReadings(e)))]; // (R1-B2 of #1726, #1749, #1808)
        if (contents([r.pos[ci], ...r.backups.dirs], sources)) return true; // (#1887: a backup folder takes the replaced files of a contents copy, under names nobody knows)
        // (#1749: the run-time name, `$( )`, is judged as a landing only, so only a holder refuses it: `h:my\ notes.txt` into home is no contents merge)
        if (ds !== null && landsOnTarget(r.pos[ci], from.some(remoteRunTime) ? [...sources, '$(remote)'] : sources, ds, true)) return true;
        if (!r.maybe.has(ci)) break;
      }
      return false;
    });
  };
  // The ordinary (short) path: a command that is not read-only and is given home or a parent of it as an operand (the command name itself is no operand: the parser reports the code of a glob
  // qualifier, `out(/)`, as a command named `/`). Read-only commands on home stay allowed (`ls ~`, `du -sh ~`, `find ~ -name x`), and a file directly in home is no ancestor. cp / install into home write
  // DIR/basename(SRC), which the scan below judges; rsync --delete into home or a parent of it also removes whatever the source lacks, the protected tree included.
  if (opts._writesOnly !== true) {
    const homeWriter = cmds.find((c) => {
      const name = c.argv.length ? baseOf(c.argv[0]) : '';
      if (!name || NOT_WRITERS.has(name) || isReadOnly(c, ctx)) return false;
      const wd = dirsOf(c);
      const written = (w) => homeWord(w, wd.ds, name, wd.unknown);
      // #1848: `$PWD` is home when the command runs there. A word made at run time also hides that a command only reads or deletes nothing (`git status "$PWD"`), so that is asked again with the folder filled in.
      const inPwd = (w) => pwdPaths(w, wd.shell).some(written);
      const hit = (w) => written(w) || inPwd(w);
      const filled = () => c.argv.map((w) => pwdPaths(w, wd.shell)[0] ?? w);
      if (DEST_ONLY.has(name)) {
        if (name === 'rsync' && rsyncWritesNothing(c)) return false; // (#1733, #1807)
        if (mergesContents(c, name, hit)) return true;
        if (name !== 'rsync') return false;
        const deletes = (argv) => { const f = rsyncFlags(argv, ctx, c); return f.del || f.rm || f.unknown; };
        if (!deletes(c.argv)) return false;
        // #460: a dry run (both readings of the words agree) deletes nothing at the destination and removes no source
        // (#478 R1-B2 / R1-F2: not when rsyncFlags cannot tell the words (a custom IFS, a run-time word before the -n); R1-F1: nor when a name that makes the flag may not hold it at run time)
        if (rsyncDryRun(c)) return false;
        // R5-F2: --delete removes what the source lacks at the destination, --remove-source-files removes the sources; rsync permutes its options, so the last word can be the value of one
        // (`rsync -a --delete SRC ~/ --timeout 30`): with either flag, known or not, EVERY word (a positional or an option's value) is judged as a possible destination
        if (operandsOf(c).some(written)) return true;
        const previews = [true, false].every((split) => { const r = rsyncOperands(wordsOf(c), ctx, c, split); return r.dry && r.surely; }); // (as in mergesContents, #1755)
        return !previews && operandsOf(c).some(inPwd) && deletes(filled());
      }
      if (implicitCwd(c, name) && homeWord('.', wd.ds, name, wd.unknown)) return true;
      // (mv / ln INTO home or a parent writes DIR/basename(SRC), judged below like cp; what they move or link away is a source)
      const dest = MOVERS.has(name) ? onlyDest(wordsOf(c), name) : undefined;
      const taken = operandsOf(c).filter((w) => w !== dest);
      return taken.some(written) || (taken.some(inPwd) && (ctx.shadowed?.has(c) || !isReadOnly({ ...c, argv: filled() }, ctx)));
    });
    if (homeWriter) return deny(`${baseOf(homeWriter.argv[0])} is given the home directory or a directory above it, which holds the protected pipeline files, and is not a read-only command (${PROTECTED_MSG})`);
  }
  if (tooMany && opts._writesOnly !== true) {
    for (const c of cmds) {
      for (const t of wordsOf(c)) {
        checkDeadline(ctx.budget); // (the evaluation deadline)
        if (!maybePath.test(t)) continue;
        if (m.rawHit(t, dirs) || m.pathHit(t, dirs, true) || (({ ds, unknown, shell }) => [t, ...pwdPaths(t, shell)].some((w) => homeWord(w, ds, baseOf(c.argv[0] ?? ''), unknown)))(dirsOf(c))) return deny('the command line has more than 5,000 words, so it is not scanned word by word, and a word names a protected pipeline file, a directory that holds one, or the home directory; split the command up');
      }
    }
  }
  // R7-F3 (#266): in arithmetic zsh reads a bare name `_` (the last word of the previous command) and evaluates its text again, a subscript with a substitution included. `echo 'path[$(cmd)]'; echo $((_))`
  // plants nothing a rule can refuse, and the reader names no protected file, so it is never judged: on a line that names a protected file an arithmetic context anywhere denies the line. The gate reads the UNMASKED line (post-push review of #288): a path inside a prose value
  // (a quoted echo argument, a commit message) is masked out of protectedInRaw, but the planted text can sit anywhere.
  const data = protectedAnywhere ? maskData(raw, cmds, ctx) : null; // #359 PR B
  const arith = protectedAnywhere ? arithView(data?.text ?? raw, cmds, ctx) : '';
  const ownText = (c) => { const t = data?.tiles.get(c); return t ? data.text.slice(...t) : c.raw; };
  // R1-B1 (#1660): the second look (quotes stripped) is skipped when the parse is complete and EVERY command is a no-evaluator (the same test maskQuotedLet applies): `rg -w 'let' "$HOME/…"` gives the mask up on the `$`, but no command can run the word, so it is data. eval / bash -c / a quoted `let` command word are never no-evaluators, so they keep the look.
  // R2-B1: the `<<` / `<(` / `>(` test looks only OUTSIDE quoted spans (`rg -F -e 'let' -e '<<' DIR` searches for the literal text, quoteSpans); an unpaired quote (quoteSpans null) keeps the gate off, so it fails closed.
  // R3-B1: a raw line with no such marker at all never runs the scan (#1672: quoteSpans is escape-aware now, so `rg -F -e 'let' -e \" DIR` pairs up; the shortcut stays, it saves the scan and an ANSI-C `$'` null can never switch the gate off for a line with no marker).
  const outsideQuotes = /<<|[<>]\(/.test(raw) ? blankQuoted(raw) : raw; // (#1769: one pass, whatever the number of quoted spans)
  const fullyParsed = outsideQuotes != null && !/<<|[<>]\(/.test(outsideQuotes) && !cmds.truncated && !cmds.dynamic && !cmds.ctlBroken && cmds.length > 0;
  const noEvaluators = fullyParsed && cmds.every((c) => evaluatesNoText(c, ctx));
  // #1669: on a fully parsed line with no heredoc / process substitution outside quotes the second look reads each command that can evaluate its words on its OWN text (c.raw, with the node -e program rewrite of arithView), not the whole line: `rg -w 'let' DIR || true` and `… | awk -F: '{print $1}'` hold the prose word only in a no-evaluator's text.
  // A command with no raw text, or any line that is not fully parsed, keeps the whole-line look (fail closed). A let hidden in an evaluating command (eval / sh -c / a quoted `let` word) or in a substitution inside a searcher's argument (its own command, depth > 0, so no no-evaluator) is still on its own look.
  const evaluating = fullyParsed ? cmds.filter((c) => !evaluatesNoText(c, ctx)) : [];
  // (#1689: a line that redefines a name can make a lister run its words (`functions[cat]='eval "$@"'`), so it keeps the whole-line look, as in isFlatLine)
  const secondLook = !protectedAnywhere || noEvaluators ? false : fullyParsed && cmds.redef !== true && !(cmds.fns?.size > 0) && evaluating.every((c) => typeof c.raw === 'string' && c.raw !== '')
    ? evaluating.some((c) => ARITH_SECOND_LOOK.test(arithView(ownText(c), cmds, ctx).replace(/['"\\]/g, '')))
    : ARITH_SECOND_LOOK.test(arith.replace(/['"\\]/g, ''));
  if (protectedAnywhere && ((listersOnly(cmds, raw) ? ARITH_CONTEXT_NO_TEST : mayEvaluateOperator(cmds, raw) ? ARITH_CONTEXT : ARITH_CONTEXT_SPACE_ONLY).test(arith) || secondLook)) return deny(`the command line refers to a protected pipeline file and holds an arithmetic context ($(( )), $[ ], (( )), let, a numeric test operator, an integer declaration or a lone _), which can evaluate text planted by an earlier command; split it so the arithmetic is on its own line (${PROTECTED_MSG})`);

  const winAncestor = (c) => c.raw.includes('\\') && m.ancestorRaw(rawOfCmd(c));
  // Why: in a rerun that assumes the directory (after a cd only known at run time) every relative word resolves inside the assumed protected directory (`npm`, `test`), so a word counts only when it can name
  // a protected file: one that exists there, a new name in a directory that exists there (it has a `/`), or the name of a protected file or directory itself
  const leaves = new Set([...ctx.lexRoots.map((q) => posix.basename(q)), ...REVIEW_SAMPLES]);
  const plausible = opts._writesOnly === true ? (full, e) => ctx.api.existsSync(full) || (e.includes('/') && ctx.api.existsSync(pathsFor().dirname(full))) || leaves.has(posix.basename(full)) || /^\.{1,2}\/?$|\/$/.test(e) : null;
  const tokenHit = (t, anc = true) => m.rawHit(t, dirs) || m.pathHit(t, dirs, anc, plausible);
  const tokenHitAll = (t) => m.rawHit(t, dirs) || m.pathHit(t, dirs, true);
  const destHit = (t) => m.rawHit(t, dirs) || m.pathHit(t, dirs, true, null, true); // (a word the command writes into)
  // does the command name a protected file anywhere (source or destination)?
  // (anc 'pipeline': a repo's .review folder does not count as a holder, see mentions)
  // T1.7 (b): `$_` is the last word of the previous command, a name only known at run time (`echo S; tee $_`, `cat TR; node x.mjs $_`): when the line names a protected file at all, a command that
  // uses it (as a word, a prefix value or a redirect target) may be using that file
  const usesLast = (c) => protectedAnywhere && [...c.argv, ...Object.values(c.env ?? {}), ...(c.redirects ?? []).map((r) => r.target ?? ''), ...(c.wrapperOuts ?? []).map((r) => r.target ?? '')].some((w) => LAST_WORD_RE.test(String(w)));
  const names = (c, anc = true) => insideRoot || usesLast(c)
    || m.rawHit(rawOfCmd(c), dirs) || winAncestor(c)
    || Object.values(c.env).some((v) => m.rawHit(v, dirs))
    || (!tooMany && opts._writesOnly !== true && wordsOf(c).some((t) => tokenHit(t, anc))); // (a rerun that only assumes a directory judges writes: a bare word that resolves into it names nothing)
  // R3-B3: the folder that holds a link target is named only by what is moved or removed: rm / rmdir operands and mv sources (a destination folder only receives)
  const movesHolder = (c, name) => {
    if (tooMany || opts._writesOnly === true || !(name === 'rm' || name === 'rmdir' || name === 'mv')) return false;
    const dest = name === 'mv' ? onlyDest(wordsOf(c), name) : undefined;
    const from = holderDirs(c, dirs);
    return operandsOf(c).some((w) => w !== dest && m.pathHit(w, from, 'holder'));
  };
  // every word that may be ditto's destination, each with the words before it as its sources; `plain`: that reading has no option but the harmless ones
  const DITTO_FILE_OPT = /^(?:-[vVX]+|--(?:no)?(?:rsrc|extattr|qtn|acl))$/;
  const dittoDests = (c) => {
    const args = wordsOf(c).slice(1);
    const dash = args.indexOf('--');
    // (#1766: after an option word `--` may be its value (`--bom --`), so the words are then read both ways, with that terminator and with none)
    const before = args[dash - 1] ?? '';
    const ends = dash >= 0 && /^-./.test(before) && !before.includes('=') && !DITTO_FILE_OPT.test(before) ? [dash, -1] : [dash];
    return ends.flatMap((end) => {
      const isOption = (k) => k >= 0 && args[k].length > 1 && args[k][0] === '-' && (end < 0 || k < end);
      const pos = args.flatMap((a, k) => (isOption(k) || k === end ? [] : [k]));
      const plain = args.every((a, k) => !isOption(k) || DITTO_FILE_OPT.test(a));
      const found = [];
      for (let j = pos.length - 1; j >= 1; j--) {
        found.push({ dest: args[pos[j]], sources: pos.slice(0, j).map((k) => args[k]), plain });
        if (!isOption(pos[j] - 1) || args[pos[j] - 1].includes('=')) break;
      }
      return found;
    });
  };
  // #1792: under a wrapper folder only known at run time (`env -C "$X" rm -rf pipeline`), what rm / mv removes and cp / install / mv / ln / rsync / ditto writes is also read from the folders above the protected roots
  // (rsync by its own reading of its operands: the destination and where a named source lands in it, and every operand when it removes sources or may; a sure preview writes nothing)
  // (git's own `-C` is no wrapper; a folder that is itself protected is left out, or any new name below it would count)
  let aboveRoots = null;
  const rootParents = () => (aboveRoots ??= foldersAbove(ctx.roots).filter((d) => !ctx.hit(d)));
  // #1826 #1829: what a source lands as below DEST: '' = DEST itself (a contents copy, or a path that cannot be told), none for a basename that may be any name.
  // With -R it keeps its own path (after a `/./`); that reading stands alone only when -R is surely in force, else both are judged.
  // #1878: a source on another machine lands under every name the far side may read in it, as for a contents copy (`asWritten`: no variable changed the word, see writtenReadings).
  const rsyncLands = (src, asWritten, keepsNames, { relative, filesFrom }, sure) => {
    if (filesFrom) return [''];
    const names = unique([remoteSource(toPosix(src)), ...(asWritten ? writtenReadings(src, keepsNames) : remoteReadings(src)).map(toPosix)]);
    return names.flatMap((s) => {
      const b = posix.basename(s);
      const plain = s.endsWith('/') || b === '.' || b === '..' ? [''] : GLOB_CHARS.test(b) || RUN_TIME.test(b) ? [] : [b];
      if (!relative) return plain;
      const cut = s.indexOf('/./');
      const p = cut < 0 ? s.replace(/^(?:[A-Za-z]:)?\/*(?:\.\/+)*/, '') : s.slice(cut + 3);
      const kept = /(?:^|\/)\.\.(?:\/|$)/.test(p) || GLOB_CHARS.test(p) || RUN_TIME.test(p) ? '' : p;
      return sure ? [kept] : [kept, ...plain];
    });
  };
  const hitsFromAbove = (c, name) => {
    if (tooMany || opts._writesOnly === true || !['rm', 'rmdir', 'mv', 'cp', 'install', 'ln', 'rsync', 'ditto'].includes(name) || !dirsOf(c).unknown) return false;
    const from = rootParents();
    if (name === 'rsync') {
      if (rsyncWritten(wordsOf(c), ctx, c).some((w) => m.pathHit(w, from, false))) return true; // (#1871: before the preview exit, a preview writes its log too)
      if (rsyncDryRun(c)) return false;
      if (rsyncBackups(wordsOf(c), ctx, c).some((w) => m.pathHit(w, from, false))) return true; // (#1887)
      const f = rsyncFlags(c.argv, ctx, c);
      // (an R in a short cluster is read as the harmless `a`; a brace or an appended word can bring a --no-R)
      const sure = !c.fanWords && !mayHoldBraces(c.raw) && wordsOf(c).every((w) => !w.startsWith('-') || w === '--relative' || PLAIN_RSYNC.test(w.replace(/^-[^-]+$/, (o) => o.replaceAll('R', 'a'))));
      const keepsNames = rsyncKeepsNames(c);
      return [true, false].some((split) => {
        const r = rsyncOperands(wordsOf(c), ctx, c, split);
        const { pos, expanded, maybe } = r;
        if (f.rm || f.unknown) return pos.some((w) => m.pathHit(w, from));
        for (let i = pos.length - 1; i >= 1; i--) {
          const lands = expanded.slice(0, i).flatMap((s, k) => rsyncLands(s, s === pos[k], keepsNames, r, sure)).map((p) => (p ? `${trimSlashes(pos[i])}/${trimSlashes(p)}` : pos[i]));
          // (#1832: where a source lands, a folder above a root counts; #1823: for the destination word only when --delete clears it)
          if (lands.some((w) => m.pathHit(w, from)) || m.pathHit(pos[i], from, f.del)) return true;
          if (!maybe.has(i)) break;
        }
        return false;
      });
    }
    const dest = name === 'mv' ? onlyDest(wordsOf(c), name) : undefined;
    const removed = ['rm', 'rmdir', 'mv'].includes(name) ? operandsOf(c).filter((w) => w !== dest) : [];
    // (#1839: ditto merges a folder's contents into DEST, so no source lands there by name and a DEST above a root counts too)
    const written = name === 'rm' || name === 'rmdir' ? [] : name === 'ditto' ? dittoDests(c).map((d) => d.dest) : destsOf(wordsOf(c), name, suffixEnv(c));
    // (#1832: a recursive cp merges folders, so what lands and a contents copy count a folder above a root too)
    if (name === 'cp' && cpRecurses(c) && (operandReadings(wordsOf(c), name, suffixEnv(c)).some((r) => r.written.slice(r.dests.length).some((w) => m.pathHit(w, from))) || mergesContents(c, name, (w) => m.pathHit(w, from)))) return true;
    return removed.some((w) => m.pathHit(w, from)) || written.some((w) => m.pathHit(w, from, name === 'ditto'));
  };
  // #1859: the value of a separate reference option is only read. Passed over only behind valueless flags and such pairs: BSD reads no option after the first operand, and chmod's -r is a mode
  const REF_FLAGS = { touch: [/^-[acfhm]+$/, /^-[acfhm]*r$/], truncate: [/^-[co]+$/, /^-[co]*r$/], chmod: [/^-[RfvcHLPh]+$/], chown: [/^-[RfvcHLPh]+$/], chgrp: [/^-[RfvcHLPh]+$/] };
  const pastReferences = (c, name, args) => {
    const [flag, short] = (!c.fanWords && Object.hasOwn(REF_FLAGS, name) && REF_FLAGS[name]) || [];
    let k = 0;
    while (flag && k < args.length) {
      if ((short?.test(args[k]) || (args[k].length >= 5 && '--reference'.startsWith(args[k]))) && /^(?!~)[^$`{}()[\]*?<>^#|]+$/.test(args[k + 1] ?? '')) k += 2;
      else if (flag.test(args[k])) k++;
      else break;
    }
    return k;
  };
  // #1840: the other writers, read from the same folders: a creator by its operands, an editor only by a file that is there (a folder above a root counts for find and a recursive ch…).
  // Not read here: an output named by an option (`sort -o`, `curl -o`), an archive extractor, a redirect inside `sh -c`.
  // #1878: the options of these writers that take a value, as the next word (first) or attached (second): a run-time word there is no option
  const SED_VALUES = [/^(?:-[Enarsuz]*[ef]|--(?:expression|file))$/, /^(?:-[Enarsuz]*[ef]|--(?:expression|file)=)/];
  const PERL_VALUES = [/^-[acnpsSwW]*[eEIMmr]$/, /^-[acnpsSwW]*[eEIMmr]/];
  // (#1955: left out on purpose. sed -l: macOS sed takes no value (`-li.bak` edits in place), and GNU sed takes the next word when the text after it is empty, so another word becomes the option. perl -F: perl reads a switch inside that word, `-F, -i`.)
  // #1954: a word of a command typed right behind `env` that surely arrives as ONE argument: wholly quoted, and every name in it is set once on the line, alone, to plain text (a list's `"$V"` is its first item; `V=$1` and any other computed value may be one piece of what the guard reads)
  const plainlySet = (n) => {
    const sets = cmds.filter((x) => Object.hasOwn(x.env ?? {}, n));
    // #1990: without its quotes a list `V=( a b )` reads like text, so a `(` is taken only where the command's own text is one quoted value
    const text = () => new RegExp(`^${n}=(?:'[^']*'|"[^"$\`\\\\]*")$`).test(String(sets[0].raw ?? '').trim());
    return sets.length === 1 && !sets[0].argv.length && !/[$`]/.test(sets[0].env[n]) && (!sets[0].env[n].includes('(') || text()) && !ctx.assigned?.has(n);
  };
  const oneWordOf = (c, w, known = plainlySet) => ctx.envPartQuoted.get(c)?.has(w) === false && c.quotedWords?.has(w) === true && !w.includes('`')
    && !/\$/.test(w.replace(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*)(?![\w[]))/g, (ref, a, b) => (known(a ?? b) ? '' : ref)));
  // #1991 / #1992: where the word is only DATA to the program, its value does not matter, so a name the line never sets (from the environment: one string) makes one word too
  const oneValue = (c, w) => oneWordOf(c, w, (n) => plainlySet(n) || (!ctx.assigned?.has(n) && !cmds.some((x) => Object.hasOwn(x.env ?? {}, n))));
  const CH_VALUES = [/^--(?:reference|from)$/, /^--(?:reference|from)=/];
  const FIND_VALUES = [/^-(?:i?(?:name|path|wholename|regex|lname)|[ac]?newer(?:[aBcm][aBcmt])?|[acmB](?:min|time)|size|user|group|uid|gid|perm|x?type|(?:max|min)depth|inum|links|samefile|used|fstype|context|regextype|printf|fprint0?|fprintf|fls|D)$/];
  const EDIT_VALUES = { sed: SED_VALUES, gsed: SED_VALUES, perl: PERL_VALUES, ruby: PERL_VALUES, chmod: CH_VALUES, chown: CH_VALUES, chgrp: CH_VALUES, chflags: CH_VALUES, find: FIND_VALUES };
  // #1878: where a word only known at run time may be an option (`$F`, `-$F`). A literal `$p`, the value of a known option and a word after `--` (find reads on) are none
  const openOptions = (c, name, args) => {
    const [value, attached] = Object.hasOwn(EDIT_VALUES, name) ? EDIT_VALUES[name] : [];
    const at = new Set();
    for (let k = 0; value && k < args.length; k++) {
      const a = args[k];
      if (a === '--' && name !== 'find') break;
      if (value.test(a)) k += a === '-fprintf' ? 2 : 1;
      else if (/^[-$`]/.test(a) && RUN_TIME.test(a) && !c.litWords?.has(a) && !attached?.test(a)) at.add(k);
    }
    return at;
  };
  // The word lists to judge for one command: its words as the program reads them, where a value only known at run time is surely no switch. Anything unsure keeps the words as written
  const readAs = (c, name, args, fill) => {
    // #1991: ruby takes ALL the rest of its -F word as the field separator (perl stops at a blank and reads on), so that word is the bare switch. Only where ruby surely reads it: behind flags
    // that take no value and -e scripts written out, never after the script or `--`. (A bare `-F` takes no next word.)
    if (name === 'ruby') {
      const out = [...args];
      const written = (w) => w !== undefined && (!/[$`{*?[(^#~]/.test(w) || (c.quotedWords?.has(w) === true && c.litWords?.has(w) === true));
      for (let k = 0; k < args.length; k++) {
        const sw = /^-[acdlnpsSvwyU]*F/.exec(args[k])?.[0];
        if (sw && (sw === args[k] || oneValue(c, args[k]))) out[k] = sw;
        else if (/^-[acdlnpsSvwyU]*e$/.test(args[k]) && written(args[k + 1])) k++;
        else if (!(/^-[acdlnpsSvwyU]+$/.test(args[k]) || (/^-[acdlnpsSvwyU]*e./s.test(args[k]) && written(args[k])))) break;
      }
      return [out];
    }
    // #1992: GNU sed's `-l N` is the line width (BSD sed's -l takes no value, so `sed` is left as it is). An empty value takes the NEXT word instead, so both readings are judged. Neither may run a
    // command or take a script file, and the next word must surely be one word
    if (name === 'gsed') {
      const at = args.flatMap((w, k) => (/^-[nErsuz]*l[^]*\$/.test(w) ? [k] : []));
      const [k] = at;
      const next = args[k + 1];
      if (at.length === 1 && args.slice(0, k).every((w) => /^-[nErsuz]+$/.test(w)) && oneValue(c, args[k]) && (next === undefined || !/[$`{*?[]/.test(next) || oneValue(c, next))) {
        const readings = [args.toSpliced(k, 1), args.toSpliced(k, 2)];
        const plain = readings.every((r) => [r.map(fill), r.flatMap((w) => fill(w).split(/[ \t\n]+/).filter(Boolean))].every((words) => {
          const p = sedPrograms(words);
          return !p.file && !p.progs.some((prog) => sedScan(prog).runs);
        }));
        if (plain) return readings;
      }
    }
    return [args];
  };
  const editsFromAbove = (c, name) => {
    if (tooMany || opts._writesOnly === true || !dirsOf(c).unknown) return false;
    // #1878: and with the line's variables filled in, whole and split on blanks as in rsyncOperands: an option a variable holds is one, and one still only known at run time counts as the dangerous one
    const fill = (w) => (RUNTIME_PART.test(w) && !c.litWords?.has(w) ? expandRefs(w, ctx) : w);
    // #1954: a wholly quoted word stays whole there too. Not for perl / ruby: they read a switch inside one argument (`' -i'`), which only the split words show
    const kept = !['perl', 'ruby'].includes(name);
    return readAs(c, name, wordsOf(c).slice(1), fill).some((written) => {
      if (editsAs(c, name, written, operandsOf(c), new Set())) return true;
      const whole = written.map(fill);
      const split = written.flatMap((w) => { const e = fill(w); return e === w || (kept && oneWordOf(c, w)) ? [e] : e.split(/[ \t\n]+/).filter(Boolean); });
      return [whole, split].some((args) => editsAs(c, name, args, args, openOptions(c, name, args)));
    });
  };
  const editsAs = (c, name, args, operands, open) => {
    const past = pastReferences(c, name, args);
    const words = (past ? args.slice(past) : operands).filter((w) => !w.startsWith('-'));
    if (['tee', 'touch', 'truncate'].includes(name)) return words.some((w) => m.pathHit(w, rootParents(), false));
    if (name === 'dd') return words.some((w) => w.startsWith('of=') && m.pathHit(w.slice(3), rootParents(), false));
    // #1866: the files a find action or sed's `w` command writes are created, as tee creates them
    // (#1878: a find word nobody can tell may be -fprint, so the word after it is created, or -delete)
    const outputs = name === 'find' ? args.filter((a, i) => /^-(?:fprint0?|fprintf|fls)$/.test(args[i - 1] ?? '') || open.has(i - 1)) : ['sed', 'gsed'].includes(name) ? sedWriteTargets(args) : [];
    if (outputs.some((w) => m.pathHit(w, rootParents(), false))) return true;
    const find = name === 'find' && (open.size > 0 || args.some((a) => /^-(?:delete|exec|execdir|ok|okdir)$/.test(a))); // (#1860: the other actions leave the start folders only read)
    if (!(find || ['chmod', 'chown', 'chgrp', 'chflags', 'shred', 'unlink'].includes(name) || (['sed', 'gsed'].includes(name) && (open.size > 0 || args.some(inPlaceFlag)))
      || (['perl', 'ruby'].includes(name) && (open.size > 0 || args.some((a) => /^-[acFlnpsSwW0-9]*i/.test(a)))))) return false;
    let targets = words;
    if (find) { // (only its start folders, after a leading -H / -L / -P, -O<level> and `-D VALUE`)
      let k = 0;
      while (/^-(?:[HLP]+|O\d+|D)$/.test(args[k] ?? '')) k += args[k] === '-D' ? 2 : 1;
      const rest = args.slice(k);
      const end = rest.findIndex((a) => /^[-(!]/.test(a));
      targets = end < 0 ? rest : rest.slice(0, end);
    }
    const above = find || (name.startsWith('ch') && (open.size > 0 || args.some((a) => /^-[A-Za-z]*R|^--rec/.test(a))));
    return targets.some((w) => m.pathHit(w, rootParents(), above, (full) => ctx.api.existsSync(full)));
  };
  // #1607: a CONTENTS copy (`cp -a SRC/. DEST/`) into the folder that holds a link target, or a folder that holds that one, writes whatever the source holds over the protected script. destsOf skips a source whose basename is `.` or `..`,
  // and a destination folder is no holder to the check of what is written, so it is judged here: a source `.` / `…/.` / `…/..` (the folder's contents), a trailing slash on macOS (BSD cp copies the contents), or -T (the source IS the
  // destination). A named folder that lands AS the holder (`cp -r /tmp/x/.setup .`, DEST/basename) is refused too; one that lands inside it (`cp -r /tmp/backup .setup/`) is not. Paths are read from the command's own directory
  // (`cd /tmp/staging && cp -a /tmp/template/. .` is no copy into the repo the session started in). (rsync has its own reading of a contents source: rsyncFillsHolder, #1696.)
  const copiesContentsIntoHolder = (c, name) => {
    if (tooMany || opts._writesOnly === true || name === 'rsync' || !ctx.holders.length) return false; // (#951: with no link target there is no holder, and reading each path would still spend the expansion budget)
    const ds = holderDirs(c);
    return operandReadings(wordsOf(c), name, suffixEnv(c)).some((r) => {
      if (r.written.slice(r.dests.length).some((l) => m.pathHit(l, ds, 'holder'))) return true;
      if (!r.dests.some((d) => m.pathHit(d, ds, 'holder', null, true))) return false; // (`into` here and below: these words are written into, see destHit)
      return r.noTarget || r.sources.some((src) => {
        const s = toPosix(RUNTIME_PART.test(src) ? expandRefs(src, ctx) : src);
        const b = posix.basename(trimSlashes(s));
        return b === '.' || b === '..' || (s.endsWith('/') && ctx.platform === 'darwin');
      });
    });
  };
  // cp #1873 (R4-B2): an archive unpacked into a folder writes member names the command never shows, so the folder itself is judged: a protected one, or one that holds a link target (or holds that one), where a member
  // can replace the script. With no folder word it is the folder the command runs in. Creating and listing add nothing here.
  const unpacksIntoProtected = (c, name) => {
    if (tooMany || opts._writesOnly === true || !UNPACKERS.has(name)) return false;
    const found = unpackFolders(wordsOf(c));
    if (found === null) return false;
    const { folders, maybe } = found;
    const { ds } = dirsOf(c, []); // (the folder the command starts in, before its own -C)
    if (!folders.length) return ctx.holders.length > 0 && m.pathHit('.', ds, 'holder');
    const reaches = (at) => m.rawHit(at, ds) || m.pathHit(at, ds, true, null, true) || (ctx.holders.length > 0 && m.pathHit(at, ds, 'holder', null, true));
    let at = '';
    return maybe.some(reaches) || folders.some((f) => {
      at = at && !isAbs(f) && !/^[~$]/.test(f) ? `${at}/${f}` : f; // (a later relative -C starts from the one before)
      return reaches(at);
    });
  };
  // #1703: macOS ditto always merges the CONTENTS of a source folder into DEST (`ditto /tmp/backup .setup` replaces the script; `-x` unpacks into it), so a DEST that is a holder, or a folder above one (home and up included),
  // is refused. It reads options anywhere, long ones abbreviated or with one dash, so none is known to take no value: a last operand that follows an option word may be its value, and then the operand before it is judged too.
  // Open there: a plain copy of files only, each PROVEN one by reading it (the source as written, so a `..` is read as the kernel does), with no option but the harmless ones and nothing else on the line that could change it.
  // #1843: home itself is judged on every machine; a holder exists only where a protected script is a link.
  const dittoFillsHolder = (c) => {
    if (tooMany || opts._writesOnly === true) return false;
    const { ds, unknown, shell } = dirsOf(c);
    const filesOnly = (sources) => !unknown && !c.fanWords
      && cmds.every((x) => x === c || !x.argv.length || (NOT_WRITERS.has(baseOf(x.argv[0])) && !['source', '.'].includes(baseOf(x.argv[0]))) || isReadOnly(x, ctx)) // (#1839: `source` / `.` run what they read)
      && sources.every((a) => { const e = expandRefs(a, ctx); return !RUNTIME_NAME.test(a) && ds.every((d) => ctx.readText(isAbs(e) ? e : `${trimSlashes(d)}/${e}`) !== null); });
    return dittoDests(c).some(({ dest, sources, plain }) => ((ctx.holders.length > 0 && m.pathHit(dest, holderDirs(c), 'holder')) || [dest, ...pwdPaths(dest, shell)].some((w) => homeWord(w, ds, 'ditto', unknown))) && !(plain && filesOnly(sources)));
  };
  // #1697: `git rm` also reads magic at the head of a pathspec, long (`:(top,icase)x`) or short (`:/x`, `:!x`): top = from the repository's top folder, exclude = selects nothing, icase = any case. A list read from a file is
  // not read: it may name anything in the repository, as `:/` does. -> { magic: Set | null (a plain path), rest }
  const gitPathspec = (w) => {
    const long = /^:\(([^)]*)\)(.*)$/s.exec(w);
    const short = long ? null : /^:([/!^]*):?(.*)$/s.exec(w);
    if (long) return { magic: new Set(long[1].split(',')), rest: long[2] };
    return short ? { magic: new Set([...short[1]].map((ch) => (ch === '/' ? 'top' : 'exclude'))), rest: short[2] } : { magic: null, rest: w };
  };
  // the folders that may be the repository's top, seen from `d`: the one a `.git` walk finds; where that cannot be told, d and every folder above it
  const gitTopsOf = (d) => {
    const root = gitRootFrom(d, ctx);
    if (typeof root === 'string') return [root];
    const out = [d];
    for (let up = pathsFor().dirname(d); up !== out.at(-1); up = pathsFor().dirname(up)) out.push(up);
    return out;
  };
  // (a `*` that crosses `/` is matched as one pattern against the whole root: pathHit reads a root segment by segment)
  const wholeReaches = (p, from) => p.includes('*') && from.some((d) => { const re = globToRe(isAbs(p) ? p : pathsFor().join(d, p), ctx.ci); return ctx.roots.some((r) => re.test(r)); });
  // #1722: the word as git reads it, not as written: `\x` in a pattern is x (`*\.sh`), a variable expanded (`$PWD`: a folder of the shell, not only git's -C one) and the path normalised; without glob magic `*`, `?` and `[…]`
  // match `/` as any character does, so there `/` is made an ordinary one on both sides. In any case (`anyCase`) a holder is named by a plain word too. Asked BESIDE the checks on the written word: it only adds a refusal.
  // (#1766: inside a bracket `\]` is a member and a first `]` is literal, so each complete bracket is read as `?` (broader) before the escapes go; group 1 is its closing `]`, optional so the scan never goes back)
  const GIT_BRACKET = /\\[^]|\[[!^]?\]?(?:\[:[a-z]*:\]|\\[^]|[^\\\]])*(\])?/g;
  const readReaches = (word, from, anyCase, glob) => [word, expandKeepingBackslash(word, ctx)].some((written) => { // (PR #1766: and as the variables hold it: their `\]` and `\.` are git's to read too)
    const plain = written.replace(GIT_BRACKET, (x, close) => (close ? '?' : x)).replace(/\\(.)/g, '$1');
    const flat = (x) => (glob ? x : x.replace(/\//g, '\x01'));
    const targets = (anyCase ? [...ctx.roots, ...ctx.holders] : ctx.roots).map(flat);
    return from.some((d) => (PWD_HEAD.test(plain) ? unique([d, ...dirs]) : [d]).some((pwd) => {
      const e = expandRefs(plain.replace(PWD_HEAD, () => pwd), ctx);
      if (!anyCase && plain === word && !/[*?[]/.test(e)) return false;
      const re = globToRe(flat(trimSlashes(isAbs(e) ? pathsFor().normalize(e) : pathsFor().join(d, e))), ctx.ci || anyCase);
      return targets.some((t) => re.test(t));
    }));
  });
  const pathspecReaches = ({ magic, rest }, ds, anyCase) => {
    if (!magic) return m.pathHit(rest, ds, 'holder') || wholeReaches(rest.replace(/\*+/g, '**'), ds) || readReaches(rest, ds, anyCase, false); // (git's `*` crosses `/`)
    if (magic.has('exclude')) return false;
    let p = rest || '.';
    if (!magic.has('glob')) p = p.replace(/\*+/g, '**'); // (without glob magic git's `*` crosses `/`)
    if (magic.has('icase')) p = p.replace(/\[[^\]]*\]|\p{L}/gu, (x) => (x.length > 1 || x.toLowerCase() === x.toUpperCase() ? x : `[${x.toLowerCase()}${x.toUpperCase()}]`));
    const from = magic.has('top') ? unique(ds.flatMap(gitTopsOf)) : ds;
    // (the later looks: a glob that reaches the linked script itself, `:(glob).setup/**`, names no holder)
    return m.pathHit(p, from, 'holder') || m.pathHit(p, from, false) || m.rawHit(p, from)
      || (!magic.has('glob') && wholeReaches(p, from))
      || ((anyCase || magic.has('icase') || !magic.has('glob') || mayHoldBackslash(rest, ctx)) && readReaches(rest || '.', from, anyCase || magic.has('icase'), magic.has('glob')));
  };
  // #1694 #1724: `git mv` / `git rm` with -n / --dry-run only report. A SURE preview only, by an allowlist (PR #1766): the words before the subcommand (`args[0..sub)`) are --no-pager, a pathspec-mode switch and `-C <literal>` and no other (-p or
  // -c core.pager= runs a program on what is printed); git is named as git, with no prefix assignment or wrapper, and the line sets nothing its tools or its configuration lookup read; every word up to `--` /
  // `--end-of-options` is literal to the shell (a wildcard, variable, substitution or brace may become --no-dry-run; a literal `$HOME/` or `~/` is no such part). Of -n, --dry-run and --no-dry-run (short clusters and
  // git's abbreviations count; a shortened --no- is read as the last) the last one wins; the value of --pathspec-from-file is no option. A pager already exported is no concern: without -p these do not page.
  // #1786: the files another command of a preview's line may keep its output in (never one that git or a shell reads)
  const DATA_FILE = /^(?:~\/)?[\w ./@%+,=:-]+\.(?:txt|log|out|json|csv|md|diff|patch)$/;
  const gitDryRun = (c, args, sub) => {
    // (_depth: inside a script or a held command line, the line that receives the output is not seen here)
    // (ctx.shadowed: an earlier alias or PATH move; `$"…"` is translated as it runs; an escape in `$'…'` may be a NUL, where the shell ends the word and this reading does not)
    if (opts._depth || c.fanWords || c.wrapped || c.spawn || c.viaRunner || Object.keys(c.env ?? {}).length || ctx.shadowed.has(c) || cmds.redef === true || cmds.fns?.has('git') || /\$(?:"|'[^']*\\)/.test(c.raw.replace(/\\\n/g, ''))) return false;
    if (!/^(?:\/(?:usr\/|usr\/local\/|opt\/homebrew\/)?bin\/)?git(?:\.exe)?$/.test(c.argv[0])) return false;
    // #1766 R1-F1: a preview prints runnable `rm '…'` lines: not sure unless every other command is a non-writer or read-only (`source` / `.` run what they read) and no stdout on the line goes to a file
    // #1786: ... except an earlier command's, into a data file, on a line with no group, loop or function, whose redirect would take the preview too
    // #1914: the braces of a plain `${NAME}` (the same as `$NAME`) are no group
    const flat = !/[(){}`]|\$['"]|\b(?:exec|eval|coproc|function|do|then|case)\b/.test(raw.replace(/\\\n/g, '').replace(/\$\{[A-Za-z_]\w*\}/g, ''));
    const at = cmds.indexOf(c);
    const keepsData = (x, i) => flat && i < at && !['', 'source', '.', 'exec'].includes(baseOf(x.argv[0] ?? '')) && x.redirects.filter(stdoutToFile).every((r) => ['>', '>>', '>|'].includes(r.op) && DATA_FILE.test(r.target));
    if (!cmds.every((x, i) => (!(x.redirects ?? []).some(stdoutToFile) || keepsData(x, i)) && (x === c || !x.argv.length || isReadOnly(x, ctx) || (NOT_WRITERS.has(baseOf(x.argv[0])) && !['source', '.'].includes(baseOf(x.argv[0])))))) return false;
    if (lineTouches(GIT_MOVERS.filter((n) => n !== 'PATH'), cmds, ctx) || toolEnvTouched(c, { ...ctx, env: {} }, GIT_TOOL_ENV)) return false; // (the line's own settings only; a moved PATH is ctx.shadowed's)
    const oddHome = homeNamed(raw);
    const bare = (w) => (oddHome ? w : noHome(w));
    // no `$`, backtick or brace at all; a glob character (or the `(` of `<(…)`) only in a word the parser saw wholly quoted and unexpanded (`'*.sh'` passes, `""*` does not)
    const literal = (w) => { const t = bare(w).replace(/^~(?=\/|$)/, ''); return !/[$`{]/.test(t) && (!/[*?[(^#~]/.test(t) || (c.quotedWords?.has(w) === true && c.litWords?.has(w) === true)); };
    // (R3-B1, R4-B1: every match of a glob behind a literal folder, `docs/*.md` or `"My Notes"/*.md`, starts as that folder does, not with `-`, so it is no option; no qualifier or extended glob)
    const underDir = (w) => /^[^-*?[][^*?[]*(?=[*?[])/.exec(w)?.[0].includes('/') === true && !/[$`{}(^#]/.test(w);
    // #1734: `"staging/$F"`, wholly in double quotes wherever it stands, is one word and, behind a literal folder that does not start with `-`, no option. Only plain `$NAME` / `${NAME}` after the folder, and no other kind of
    // `$` or backtick in the whole command: quotes inside a `$(…)`, `${…:-…}` or backticks would mislead the reading of which words are quoted (#1734 R1-F1). (`(?!\w)`: a name is read in one way only, so a long one is scanned once)
    const inPlace = /`|\$(?![A-Za-z_]|\{[A-Za-z_]\w*\})/.test(c.raw) ? () => false : quotedInPlace(c, ctx, (l) => l === '');
    // #1907: the folder may be absolute (nothing before the first `/`) and hold letters, marks and digits of any script, but no other Unicode
    const oneWord = (w) => /^(?!-)[\p{L}\p{M}\p{N}_.@%+,= -]*\/(?:[\p{L}\p{M}\p{N}_./@%+,= -]|\$(?:[A-Za-z_]\w*(?!\w)|\{[A-Za-z_]\w*\}))*$/u.test(w) && inPlace(w);
    for (let k = 0; k < sub; k++) {
      if (args[k] === '-C' && literal(args[k + 1] ?? '')) k++;
      else if (!/^--(?:no-pager|(?:literal|glob|noglob|icase)-pathspecs)$/.test(args[k])) return false; // (R3-B2: these only change how git reads names)
    }
    let dry = false;
    for (let k = sub + 1; k < args.length; k++) {
      const a = args[k];
      if (a === '--' || a === '--end-of-options') break;
      if (!literal(a) && !underDir(a) && !oneWord(a)) return false;
      if (/^--pathspec-fr[a-z-]*$/.test(a)) { if (!literal(args[++k] ?? '')) return false; }
      else if (a.startsWith('--')) { if ('--no-dry-run'.startsWith(a)) dry = false; else if (a.length > 2 && '--dry-run'.startsWith(a)) dry = true; }
      else if (/^-[A-Za-z]+$/.test(a) && a.includes('n')) dry = true;
    }
    return dry;
  };
  // #1709: git mv without -f never overwrites an existing file. The whole typed line is one plain `git mv` (no global option, quote, variable, separator or force flag, and before `--` no word that starts with a wildcard,
  // which may expand to a file named -f; after `--` git reads every word as a path): then a wildcard landing is judged without the linked scripts that are plain files directly in DEST now. Reading the disk is safe here: the file that must still exist is itself protected,
  // the guard refuses its removal, and nothing else is on the line. A missing script, a folder and everything else protected stay in the roots.
  const PLAIN_GIT_MV = /^[ \t]*git[ \t]+mv(?:[ \t]+(?:-[knv]+|--verbose|--dry-run|(?:[A-Za-z0-9_./]|~\/)[A-Za-z0-9_./*?+@%,-]*))*(?:[ \t]+--(?:[ \t]+(?:[A-Za-z0-9_./*?]|~\/)[A-Za-z0-9_./*?+@%,-]*)+)?[ \t]*$/;
  const unforcedMatchers = (c, dest) => {
    const { ds, unknown } = dirsOf(c);
    if (opts.typedLine !== true || ctx.shell === 'powershell' || unknown || ds.length !== 1 || !PLAIN_GIT_MV.test(raw)) return m;
    const to = dest.startsWith('~/') ? pathsFor().join(ctx.homePosix, dest.slice(2)) : dest;
    const dir = trimSlashes(isAbs(to) ? pathsFor().normalize(to) : pathsFor().join(ds[0], to));
    return makeMatchers({ ...ctx, roots: ctx.roots.filter((r) => !(pathsFor().dirname(r) === dir && ctx.api.existsSync(r) && !Array.isArray(ctx.readDir(r)))) });
  };
  // the work trees and the git directory that a git command's environment and global options name (undefined: not named)
  const namedTrees = (c, globals) => {
    const named = [envValueOf(c, 'GIT_WORK_TREE', ctx)];
    let gitDir = envValueOf(c, 'GIT_DIR', ctx);
    for (const [k, a] of globals.entries()) {
      const [, opt, glued] = /^(--work-tree|--git-dir)(?:=(.*))?$/s.exec(a) ?? []; // (git reads core.worktree from the repository's own config file only: `-c core.worktree=DIR` moves nothing)
      if (opt === '--git-dir') gitDir = glued ?? globals[k + 1] ?? '';
      else if (opt === '--work-tree') named.push(glued ?? globals[k + 1] ?? '');
    }
    return { named, gitDir };
  };
  // a written `config` / `config.worktree` is git's only inside a git directory: below a `.git` or `x.git` folder, or in the git directory of a folder d stands in (a command run inside `.git`)
  const writesGitConfig = (d, target) => {
    const fold = (x) => (ctx.ci ? x.toLowerCase() : x);
    const e = expandRefs(target ?? '', ctx);
    if (!/(?:^|\/)config(?:\.worktree)?$/.test(fold(e))) return false;
    if (/\.git\//.test(fold(e))) return true;
    return dirsOf(d).ds.some((at) => {
      const gitdir = findRepo(at, ctx)?.gitdir;
      return gitdir !== undefined && fold(trimSlashes(gitdir)) === fold(trimSlashes(pathsFor().dirname(pointedFrom(at, e))));
    });
  };
  // #1796: an earlier command of the line (any command of a loop c is in) may point a repository at another tree: `git config core.worktree`, `git --work-tree=DIR init`, or a line written to a git config
  const repoints = (d, i) => {
    const name = baseOf(d.argv[0] ?? '');
    const written = [...writeTargetsOf(d, cmds[i + 1]).map((r) => r.target), ...(DEST_ONLY.has(name) || MOVERS.has(name) ? destsOf(wordsOf(d), name, suffixEnv(d)) : [])];
    if (written.some((t) => writesGitConfig(d, t))) return true;
    if (name !== 'git') return false;
    const args = wordsOf(d).slice(1);
    // (#1852: the subcommand is looked for as for git rm / git mv, at every place it may stand: `$O` or a word only known at run time before it hides no `config` / `init`)
    return gitSubPlaces(d, args).some((at) => {
      // (a global only known at run time before `init` may itself be --work-tree=DIR)
      if (args[at] === 'init') return gitGlobalsRead(d, args.slice(0, at), runsFirst).lost || namedTrees(d, args.slice(0, at)).named.some((v) => v !== undefined);
      if (args[at] !== 'config') return false;
      // (the key is written only when a value follows it; an option or word that reads or unsets counts only before the key)
      const rest = args.slice(at + 1);
      let key;
      for (let k = 0; k < rest.length; k++) {
        const w = rest[k];
        if (/^(?:-f|--file|--blob|--type|--default|--comment|--value)$/.test(w)) k++;
        else if (w.startsWith('-')) { if (key === undefined && /^(?:--get(?:-all|-regexp|-urlmatch)?|--unset(?:-all)?|--list|-l)$/.test(w)) return false; }
        else if (key !== undefined) { const e = expandRefs(key, ctx); return /^core\.worktree$/i.test(e) || RUN_TIME.test(e); }
        else if (['get', 'unset', 'list'].includes(w)) return false;
        else if (w !== 'set') key = w;
      }
      return false;
    });
  };
  let repointers = null;
  const repointedBefore = (c) => {
    repointers ??= cmds.flatMap((d, i) => (repoints(d, i) ? [{ d, i }] : []));
    if (!repointers.length) return false;
    const at = cmds.indexOf(c);
    return repointers.some(({ d, i }) => d !== c && (i < at || d.loops?.some((l) => c.loops?.includes(l))));
  };
  // #1762: git pointed at another work tree may read its paths there too, so those folders are ADDED to the command's own; a git directory alone makes the command's folder the top. unknown: a tree only known at run time
  const gitWorkTrees = (c, globals, ds, lost, preview) => {
    const { named, gitDir } = namedTrees(c, globals);
    const trees = [];
    let unknown = !preview && (lost || repointedBefore(c)); // (#1792: a command folder only known at run time is read like such a work tree; #1796: so is a tree the line may have moved)
    // the folders a value names, seen from the command's own; null when it is only known at run time
    const folders = (v) => {
      const e = expandRefs(v, ctx);
      if (!e || /[$`(){}\\*?[]/.test(e) || (e.startsWith('~') && !isAbs(e))) return null;
      return ds.map((d) => (isAbs(e) ? pathsFor().normalize(e) : pathsFor().join(d, e)));
    };
    for (const v of named) {
      if (v === undefined) continue;
      const to = folders(v);
      if (to === null) unknown = true; else trees.push(...to);
    }
    // Why: with a git directory and no work tree named, the directory's own config may name the tree (core.worktree)
    if (gitDir !== undefined && named.every((v) => v === undefined)) {
      const at = folders(gitDir);
      if (at === null || unique(at).some((g) => mayMoveRoot(gitDirConfigs(g, true, ctx)))) unknown = true;
    }
    if (!preview && gitDir === undefined && named.every((v) => v === undefined)) {
      for (const d of ds) {
        const to = configWorkTrees(d, ctx);
        if (to === null) unknown = true; else trees.push(...to);
      }
    }
    if (gitDir !== undefined && !trees.length) trees.push(...ds);
    // (a tree only known at run time may be any folder above a link target's)
    if (unknown) trees.push(...holderParents());
    return { trees: unique(trees), unknown };
  };
  // #1804: every index the subcommand may stand at. A word only known at run time there may vanish, be an option, or take the NEXT word as its value (X=-C in `git $X . rm`),
  // so it is passed over, and a plain word right after it may be that value. With no such word this is the one index after git's own options.
  // #1836: `${CI:+--no-pager}` is not such a word: it is that harmless option or nothing. #1837: an option whose NAME is only known at run time (`-$X`, `--work-$X`) is one; `--git-dir=$X` holds its own value.
  // #1853: --noglob-pathspecs only makes names match less (they are judged as if globs work). #1852: `$O` is such an option when the line surely gives O that one value before this command
  // (the value is checked too: rsyncNamesSure passes a name the line never gives).
  const NOTHING_OPTS = new Set([...HARMLESS_GIT_OPTS, '--noglob-pathspecs']);
  // Why: an earlier command may point the repository at another work tree in a way this text does not show, so `$O` and `${V:+--noglob-pathspecs}` are trusted only where c is the one command of the typed line
  // that runs anything (every other entry assigns, with no redirect: a bare assignment, or the shell's own `export` …; `./export` is a script)
  let runners = null;
  const runnersOf = () => (runners ??= cmds.filter((d) => d.redirects?.length || (d.argv.length && (d.wrapped || !SURE_BINDERS.has(d.argv[0])))));
  const onlyRunner = (c) => {
    if (opts._depth) return false; // (inside a nested text the outer line is not seen)
    return runnersOf().length === 1 && runnersOf()[0] === c;
  };
  // #1891: for `init` only what this git itself was given counts, which nothing run after it can change: nothing runs before it. It is the first runner, in no loop, on a line with no group, subshell,
  // function or substitution (there a command written later may run earlier: a group's redirect, a function called further on)
  const runsFirst = (c) => !opts._depth && !c.loops?.length && !/[(){}`]/.test(raw.replace(/\$\{[A-Za-z_]\w*(?::?\+-[\w-]+)?\}/g, '')) && runnersOf()[0] === c;
  const harmlessOrNothing = (w, c, alone = onlyRunner) => {
    if (ctx.shell === 'powershell') return false;
    const alt = /^\$\{[A-Za-z_]\w*:?\+(-[\w-]+)\}$/.exec(w)?.[1];
    if (HARMLESS_GIT_OPTS.has(alt)) return true;
    if (!alone(c)) return false;
    if (NOTHING_OPTS.has(alt)) return true;
    if (!/^\$(?:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})$/.test(w) || !NOTHING_OPTS.has(expandRefs(w, ctx))) return false;
    return rsyncNamesSure(cmds, cmds.indexOf(c), ctx, [w]);
  };
  const opaqueGlobal = (w, c, alone) => RUNTIME_PART.test(w.startsWith('-') ? w.split('=')[0] : w) && !harmlessOrNothing(w, c, alone);
  // #1851: long options of `git grep` that git itself does not have, their `--no-…` spellings included. A listed set, not "any long option git lacks": a global missing from that would fail open, an entry missing here only stays refused.
  const GREP_ONLY_LONG = new Set(('--text --textconv --ignore-case --word-regexp --invert-match --full-name --extended-regexp --basic-regexp --perl-regexp --fixed-strings --line-number --column '
    + '--files-with-matches --files-without-match --name-only --open-files-in-pager --null --only-matching --count --all-match --quiet --max-depth --recursive --color --break --heading '
    + '--show-function --function-context --after-context --before-context --context --max-count --threads --and --or --not --recurse-submodules --cached --untracked --no-index --exclude-standard').split(' '));
  const grepOnly = (name) => GREP_ONLY_LONG.has(name) || GREP_ONLY_LONG.has(name.replace(/^--no-/, '--')); // (none of git's own --no-… options reads as a listed one)
  const gitSubPlaces = (c, args) => {
    const places = [];
    let afterRuntime = false;
    for (let i = 0; i < args.length; i++) {
      if (opaqueGlobal(args[i], c)) afterRuntime = true;
      else if (args[i].startsWith('-')) {
        // #1835 #1851: a short option git itself does not have, or a long one of git grep's, ends its options: the plain word before it was the subcommand (`git $X grep -n rm`), not a value
        if (places.length && !afterRuntime && (/^-[^-]/.test(args[i]) ? !/^-[CcPpvh]$/.test(args[i]) : grepOnly(args[i].split('=')[0]))) break;
        if (GIT_VALUE_GLOBALS.has(args[i])) i++;
        afterRuntime = false;
      } else if (!harmlessOrNothing(args[i], c)) {
        places.push(i);
        if (!afterRuntime) break;
        afterRuntime = false;
      }
    }
    return places;
  };
  // #1837 #1836: the words before the subcommand: the -C values among them, also behind a word only known at run time; lost: such a word may itself name another folder or work tree
  const gitGlobalsRead = (c, globals, alone) => {
    const dirWords = [];
    let lost = false;
    for (let k = 0; k < globals.length; k++) {
      if (opaqueGlobal(globals[k], c, alone)) lost = true;
      else if (GIT_VALUE_GLOBALS.has(globals[k])) { if (globals[k] === '-C' && k + 1 < globals.length) dirWords.push(globals[k + 1]); k++; }
    }
    return { dirWords, lost };
  };
  // #1605: `git mv SRC… DEST` moves its sources as mv does, and `git rm -r DIR` deletes a folder from disk (not with --cached: the files stay; of --cached and --no-cached the last one decides): the folder that holds a link
  // target, as a source, is refused. git's own options (-C DIR, -c k=v, --no-pager ...) and mv's (-f, -k, -n, -v, --) are no operands; the last word of git mv is the destination, which only receives: DEST/basename(SRC) is
  // what lands there (`git mv -f staging/memory-sync.sh .setup/` replaces the script), so that name, and the destination itself, are judged as written files. Paths are read from the command's own directory (git -C).
  const gitMovesHolderAt = (c, args, i) => {
    const sub = args[i];
    if ((sub !== 'mv' && sub !== 'rm') || gitDryRun(c, args, i)) return false;
    const flags = [];
    const pos = [];
    let end = args.length; // (where a `--` ends the options)
    for (let k = i + 1; k < args.length; k++) {
      if (args[k] === '--') { end = k; pos.push(...args.slice(k + 1)); break; }
      if (args[k].startsWith('-') && args[k].length > 1) {
        flags.push(args[k]);
        if (sub === 'rm' && /^--pathspec-fr[a-z-]*$/.test(args[k])) k++; // (its value, the list file, is no pathspec)
      } else pos.push(args[k]);
    }
    if (sub === 'rm' && flags.filter((f) => f === '--cached' || f === '--no-cached').pop() === '--cached') return false;
    const before = gitGlobalsRead(c, args.slice(0, i));
    const { ds: own, unknown: noFolder, shell } = dirsOf(c, before.dirWords);
    const lost = noFolder || before.lost;
    // (a sure preview removes and moves nothing: it is not read in the trees an unknown folder, the line or the repository's config add)
    // (#1824: words after `--` are pathspecs, never options. The text is cut there only when its first ` -- ` is surely that word: no escape, no `--` taken as a value; a cut inside quotes is unreadable to unquotedGlob)
    const head = end < args.length && args.indexOf('--') === end && !c.raw.includes('\\') ? c.raw.split(/(?<=[ \t])--(?=[ \t]|$)/)[0] : c.raw;
    const preview = flags.some((f) => f === '--dry-run' || /^-[A-Za-z]*n[A-Za-z]*$/.test(f)) && !flags.some((f) => f.startsWith('--no-d'))
      && !c.fanWords && !unquotedGlob(head) && !/[{}]/.test(withoutQuotes(head)) && ![c.argv[0], ...args.slice(0, end)].some((a) => RUNTIME_PART.test(a));
    const { trees, unknown } = gitWorkTrees(c, args.slice(0, i), own, lost, preview);
    const ds = unique([...own, ...trees]);
    // #1775: the shell fills `$PWD` in before git moves to its `-C` / work-tree folder, so such a word is read from the shell's own folders too
    const fromShell = (w) => [w, ...pwdPaths(w, shell)];
    if (unknown && (pos.some((w) => homeWord(w, ds, 'git', true)) || flags.some((f) => /^--pathspec-fr/.test(f)))) return true;
    if (sub === 'rm') {
      const words = pos.flatMap(fromShell);
      const specs = words.map(gitPathspec);
      if (specs.length && specs.every((s) => s.magic?.has('exclude'))) specs.push(gitPathspec('.')); // (exclusions alone: git takes everything else under `.`)
      if (flags.some((f) => /^--pathspec-fr/.test(f))) specs.push(gitPathspec(':/'));
      // (--literal-pathspecs turns magic off, so `:archive` is a file name: each word is read literally too)
      // #1722: the global switch or its variable (on the line or already exported, in any spelling and with any value) makes every pathspec read in any case
      const anyCase = args.slice(0, i).includes('--icase-pathspecs') || ctx.env.GIT_ICASE_PATHSPECS !== undefined || lineTouches(['GIT_ICASE_PATHSPECS'], cmds, ctx);
      // (a top pathspec also starts at a named work tree that holds no .git)
      const fromTree = (s) => trees.length > 0 && s.magic?.has('top') && pathspecReaches({ magic: new Set([...s.magic].filter((x) => x !== 'top')), rest: s.rest }, trees, anyCase);
      return words.some((w) => m.pathHit(w, ds, 'holder')) || specs.some((s) => pathspecReaches(s, ds, anyCase) || fromTree(s));
    }
    const srcs = pos.slice(0, -1).flatMap(fromShell);
    if (srcs.some((w) => m.pathHit(w, ds, 'holder'))) return true;
    if (!pos.length) return false;
    return fromShell(pos[pos.length - 1]).some((dest) => {
      const lands = srcs.map((w) => posix.basename(trimSlashes(toPosix(w)))).filter((b) => b && b !== '.' && b !== '..').map((b) => `${trimSlashes(dest)}/${b}`);
      // (a glob landing may expand to the script's name, so it is judged as written; not as a holder: `git mv notes/* .` would match the holder folder itself)
      const globs = lands.some((w) => /[*?[]/.test(w)) ? unforcedMatchers(c, dest) : m; // (#1709)
      const hits = (w, by, into = false) => by.rawHit(w, ds) || by.pathHit(w, ds, true, null, into);
      return hits(dest, m, true) || lands.some((w) => hits(w, /[*?[]/.test(w) ? globs : m)) || lands.some((w) => !/[*?[]/.test(w) && m.pathHit(w, ds, 'holder'))
        || (ctx.holders.length > 0 && landsOnTarget(dest, srcs, ds, false, globs)); // (#1695: a run-time name, a dot wildcard)
    });
  };
  const gitMovesHolder = (c) => {
    if (tooMany || opts._writesOnly === true) return false;
    const args = wordsOf(c).slice(1);
    return gitSubPlaces(c, args).some((i) => gitMovesHolderAt(c, args, i));
  };
  // #1606: a DELETING rsync empties the folder that holds a link target, as an rm of it would: --delete (any spelling) clears what the source lacks from the destination folder (which is, or holds, the holder),
  // --remove-source-files removes the files of its sources, and an option only known at run time may be either (every word is then judged). With a deletion flag alone only the destination counts (rsync permutes
  // its options, so the last operand that is no option's value, as for a contents merge below): a holder that is only READ as the source (a backup of it) stays open.
  // #1668: a source written with no trailing slash is synced to DEST/basename(SRC), and --delete clears only inside it: those paths are judged instead of DEST. null (judge DEST) unless every word can be told:
  // every option is a known plain one (a backup, partial, temp or batch option writes outside DEST/basename, so anything not listed keeps DEST), no run-time part but an untouched `$HOME/`, no unquoted glob or brace,
  // no words xargs may add, and every source a plain local name.
  const syncedInto = (c, r, i) => {
    const dest = r.pos[i];
    const oddHome = homeNamed(raw);
    const bare = (a) => (oddHome ? a : noHome(a)); // (`${HOME}/` is no brace expansion, and no `${` that unquotedGlob cannot follow)
    if (!dest || r.relative || r.filesFrom || r.maybe.size || c.fanWords || unquotedGlob(bare(c.raw)) || c.argv.some((a) => RUNTIME_PART.test(bare(a)) || bare(a).includes('{') || (a.startsWith('-') && a !== '--' && !PLAIN_RSYNC.test(a)))) return null; // (#1714: a lone `--` only ends the options; a later `-word` still has to be a plain one)
    const paths = [];
    for (const src of r.expanded.slice(0, i)) {
      const b = posix.basename(src);
      if (!src || src.endsWith('/') || b === '.' || b === '..' || /^[~=]/.test(b) || GLOB_CHARS.test(src) || /[$`\]{}:\\]/.test(src)) return null;
      paths.push(`${trimSlashes(dest)}/${b}`);
    }
    return paths;
  };
  const rsyncEmptiesHolder = (c, f) => {
    if (tooMany || opts._writesOnly === true) return false;
    if (rsyncDryRun(c)) return false; // (#1664: a preview deletes nothing)
    const { ds, unknown, shell } = dirsOf(c); // (#1667: the command's own folders, and the line's too when they are not known)
    const from = seenFrom(unknown ? unique([...ds, ...dirs, ...holderParents()]) : ds, shell);
    if (f.rm || f.unknown) {
      const sink = f.del || f.unknown ? null : rsyncReceiver(c, from);
      return operandsOf(c).some((w) => w !== sink && m.pathHit(w, from, 'holder'));
    }
    return [true, false].some((split) => {
      const r = rsyncOperands(wordsOf(c), ctx, c, split);
      for (let i = r.pos.length - 1; i >= 1; i--) {
        if ((syncedInto(c, r, i) ?? [r.pos[i]]).some((d) => m.pathHit(d, from, 'holder', null, true))) return true;
        if (!r.maybe.has(i)) break;
      }
      return false;
    });
  };
  // #1666: with --remove-source-files the destination only receives. That word, when it surely is no source too, nothing landing in it can replace the script, and every option is a known plain one
  // (a backup, partial, temp or log option writes a second file elsewhere); else null (every word is then judged).
  const rsyncReceiver = (c, from) => {
    // (words the shell makes at run time: which one is last, or what a source is, cannot be told; a redefined rsync is not rsync)
    if (c.fanWords || ctx.shadowed?.has(c) || unquotedGlob(c.raw) || /[{}]/.test(withoutQuotes(c.raw)) || c.argv.some((a) => /[{}]/.test(a) || RUNTIME_PART.test(a) || (a.startsWith('-') && a !== '--' && a !== '--remove-source-files' && !PLAIN_RSYNC.test(a)))) return null;
    const words = wordsOf(c);
    const r = rsyncOperands(words, ctx, c); // (with no run-time word, split and unsplit read the same)
    const dest = r.pos[r.pos.length - 1];
    if (r.pos.length < 2 || r.maybe.size || r.filesFrom || r.relative || words.filter((w) => w === dest).length !== 1) return null;
    const replaces = r.pos.slice(0, -1).some((src) => {
      const s = toPosix(src);
      const b = posix.basename(trimSlashes(s));
      // (#1696: a contents merge; `host:` and a bare `~+` stand for a folder the line does not name)
      if (s.endsWith('/') || b === '.' || b === '..' || /^[^/]*:|^~[^/]*$/.test(s)) return true;
      if (from.some((d) => posix.resolve(d, posix.dirname(s)) === posix.resolve(d, toPosix(dest)))) return true; // (a source taken from the destination: it does not only receive)
      // (judged here: destsOf reads cp's options, so after `-t` or `--timeout 30` it misses where rsync lands)
      const lands = `${trimSlashes(toPosix(dest))}/${b}`;
      return m.pathHit(lands, from, 'holder');
    });
    return replaces ? null : dest;
  };
  // #1696: an rsync that deletes nothing still overwrites the script when it merges a folder's contents into a holder, as `cp -a SRC/. DEST/` does (#1607)
  const rsyncFillsHolder = (c) => {
    if (tooMany || opts._writesOnly === true || !ctx.holders.length) return false; // (#951)
    const ds = holderDirs(c);
    return mergesContents(c, 'rsync', (w) => m.pathHit(w, ds, 'holder', null, true), ds); // (mergesContents asks it of destination words only)
  };
  // does it WRITE one? cp / rsync / install only write their destination
  const mentions = (c) => {
    const name = baseOf(c.argv[0] ?? '');
    if (name === 'rsync' && rsyncWritesNothing(c)) return false; // (#1733, #1807: it writes no file, wherever it runs (its destination counts as a directory of the line, so insideRoot); its redirects are judged on their own)
    if (insideRoot) return true;
    // (inline interpreter code that writes can build any name there)
    if (opts._writesOnly === true && (impliesCwdWrite(c, ctx) || (runsInlineCode(c, ctx) && WRITE_HINT.test(c.raw ?? c.argv.join(' '))))) return true;
    // (a destination word is never filtered: a writer may create a protected name that does not exist yet)
    if (DEST_ONLY.has(name)) {
      if (usesLast(c)) return true; // (T1.7 b)
      if (copiesContentsIntoHolder(c, name)) return true; // (#1607)
      if (name !== 'rsync' && landsInHolder(c, name)) return true; // (#1695)
      if (hitsFromAbove(c, name)) return true; // (#1792)
      if (name === 'rsync' && rsyncWritten(wordsOf(c), ctx, c).some(destHit)) return true; // (#1871: --log-file, --write-batch, --only-write-batch)
      if (name === 'rsync' && rsyncBackups(wordsOf(c), ctx, c).some((w) => destHit(w) || (ctx.holders.length > 0 && m.pathHit(w, holderDirs(c), 'holder')))) return true; // (#1887: judged as cp's backup names are)
      if (destsOf(wordsOf(c), name, suffixEnv(c), (w) => expandRefs(w, ctx), name === 'rsync' && rsyncKeepsNames(c)).some(destHit)) return true;
      if (makesHardLinks(c) && wordsOf(c).some(tokenHitAll)) return true; // (R1-F2: and its sources)
      if (name === 'rsync' && rsyncFillsHolder(c)) return true; // (#1696)
      if (name === 'rsync') { const f = rsyncFlags(shellFilled(c, c.argv), ctx, c); if ((f.del || f.rm || f.unknown) && (wordsOf(c).some(tokenHitAll) || rsyncEmptiesHolder(c, f))) return true; } // (R4 item 6: --remove-source-files, or an option only known at run time, deletes its sources; R5-F2: with a deletion flag any word can be the destination -- an option value after the operands, `--timeout 30`, is the last word)
      // (#111: `cp x .review/{state,y}.json` -- the parser keeps only the last expansion as the destination, but a brace form is a family of targets: each expansion is judged as one)
      const bw = braceWordsOf(rawOfCmd(c));
      return (bw.over && ctx.hasReviewDir()) || bw.words.some(tokenHitAll);
    }
    // (mkdir of a repo's .review folder itself only makes an empty folder, which holds nothing: see REVIEW_FILE_SRC)
    if (name === 'mkdir') return names(c, 'pipeline');
    return names(c) || (MOVERS.has(name) && destsOf(wordsOf(c), name, suffixEnv(c)).some(destHit)) || (UNPACKERS.has(name) && baseDirsOf(c.argv).some(destHit)) || unpacksIntoProtected(c, name) || movesHolder(c, name) || ((name === 'mv' || name === 'ln') && landsInHolder(c, name)) || (name === 'ditto' && dittoFillsHolder(c)) || (name === 'git' && gitMovesHolder(c)) || hitsFromAbove(c, name) || editsFromAbove(c, name);
  };
  const mentioning = cmds.filter(mentions);
  // Why: below ~/.claude (projects/, skills/other) nothing is protected by name, yet a destination built at run time (`cp x "$V"`, `tee $(echo ../settings.json)`) can climb back to a protected file:
  // refused for every command that is not read-only (FP: a command with a run-time word, run from inside ~/.claude/**)
  if (!insideRoot && opts._writesOnly !== true && dirs.some((d) => ctx.hitTree(d))) {
    const w = cmds.find((c) => c.argv.length && !NOT_WRITERS.has(baseOf(c.argv[0])) && !isReadOnly(c, ctx) && c.argv.slice(1).some((a) => /[`$]/.test(expandRefs(a, ctx))));
    if (w) return deny(`${baseOf(w.argv[0])} is given a name only known at run time inside the protected pipeline tree, so the file it reaches cannot be checked; write the path out (${PROTECTED_MSG})`);
  }
  // A reference no single command names lives in a heredoc body or in program text the shell parser cut into
  // pieces (a Python or JS one-liner): then every command on the line must be read-only.
  const unaccounted = protectedInRaw && !cmds.some((c) => names(c));
  if (!mentioning.length && !unaccounted) return lastPass() ?? allow();

  // A read-only command can still feed a writer further down the pipe (find ... | xargs rm, ls ... | sh).
  // (#563: the word `parallel` / `xargs` in a quoted prose argument (a PR title in `pipeline summary --built "…"`) is data: quoted text of a plain data command is blanked)
  // (R4-F1: allow-list: quoted text is blanked ONLY for a command known to run none of its arguments: a readable, unwrapped head in NON_RUNNERS, or an INLINE_RUNNERS name on a file program; every other command keeps c.raw, as origin/main does)
  // (R1-B2 / R2-F1: only a plain data command is blanked; quoted text stays when it may run: inline code, a wrapper (WRAPPER_CMDS), find -exec, a shell or another interpreter (INTERPRETERS) named in argv, or a written first word that is not argv[0] (the parser unwrapped it or it cannot be read))
  const rawHead = (c) => baseOf((c.raw ?? '').trim().split(/\s+/).find((w) => !/^[A-Za-z_]\w*=/.test(w)) ?? ''); // (the parser unwraps `env -S 'nice xargs rm'` to argv [rm]: the written first word is the wrapper)
  // (#610 #617 #620 #624) The INLINE_RUNNERS door stays open ONLY for the installed pipeline command (its prose flags are data; `triage settle --test-cmd` is run by a shell, so it keeps its text); any other file program keeps its quoted text.
  // A pager or preprocessor option is command-valued (`rg --pre 'xargs rm'`, `bat --pager ...`), so such a command is no known non-runner.
  const trustedCall = (c) => c.argv.length > 0 && (isPipelineTool(c.argv[0], ctx) || (baseOf(c.argv[0]) === 'node' && isPipelineTool(c.argv[1], ctx)));
  const settlesWithTestCmd = (c) => c.argv.includes('settle') && c.argv.some((w) => w === '--test-cmd' || w.startsWith('--test-cmd='));
  const pagerish = (c) => ['less', 'more', 'bat', 'man'].includes(rawHead(c)) || c.argv.some((w) => /^--(?:pre|pre-glob|pager|preprocessor)(?:=|$)/.test(w));
  const knownNonRunner = (c) => c.argv.length > 0 && rawHead(c) === baseOf(c.argv[0]) && !pagerish(c) && (NON_RUNNERS.has(rawHead(c)) || (INLINE_RUNNERS.test(rawHead(c)) && trustedCall(c) && !settlesWithTestCmd(c)));
  // (#620: for the trusted command a prose value of --built / --line is no command NAME: `fixes R1/R2` ends in an interpreter-looking word)
  const runWords = (c) => {
    if (!trustedCall(c)) return c.argv;
    const skip = new Set();
    c.argv.forEach((w, i) => { if (w === '--built' || w === '--line') skip.add(i + 1); else if (w.startsWith('--built=') || w.startsWith('--line=')) skip.add(i); });
    return c.argv.filter((_, i) => !skip.has(i));
  };
  const runsText = (c) => !knownNonRunner(c) || runsInlineCode(c, ctx) || WRAPPER_CMDS.has(rawHead(c)) || runWords(c).some((w) => WRAPPER_CMDS.has(baseOf(w))) || rawHead(c) !== baseOf(c.argv[0] ?? '') || runWords(c).some((w) => SHELL_NAMES.has(baseOf(w))) || runWords(c).some((w) => INTERPRETERS.test(baseOf(w)) && !INLINE_RUNNERS.test(baseOf(w))) || (baseOf(c.argv[0] ?? '') === 'find' && c.argv.some((w) => /^-(?:exec|execdir|ok|okdir)$/.test(w)));
  const fansOut = (c) => FAN_OUT_RE.test(runsText(c) ? withoutDataOperands(c, trustedCall(c)) : (withoutLiteralText(c.raw, { dqData: true }) ?? c.raw));
  // (#1937: one fan-out stage is let through, `grep … | xargs ls -lt` (the matches, newest first): a plain `xargs ls` with flag words (and `2>/dev/null`), the command before it a grep, on a line where every command only
  // reads, none writes a file through a redirect, and no name is redefined. Any other program, xargs option, wrapper or path keeps the refusal; so does `find … | xargs ls`, which #1505 pins.)
  const listsGrepMatches = (c, k) => XARGS_LS.test(c.raw) && c.argv[0] === 'ls' && baseOf(cmds[k - 1]?.argv[0] ?? '') === 'grep'
    && cmds.redef !== true && !(cmds.fns?.size > 0) && !cmds.truncated && !cmds.dynamic && !cmds.ctlBroken && cmds.every((x, i) => isReadOnly(x, ctx) && !writeTargetsOf(x, cmds[i + 1]).some(fileTarget));
  if (cmds.some((c, k) => (fansOut(c) && !listsGrepMatches(c, k)) || (SHELL_NAMES.has(baseOf(c.argv[0] ?? '')) && !isReadOnly(c, ctx)))) return deny('the command refers to a protected pipeline file and hands work to xargs or a shell, which could modify it');

  const pool = unaccounted ? cmds.filter((c) => c.argv.length) : mentioning;
  const harmless = assignmentOnlyHarmless(cmds, ctx, ctx.frames.indexOf(frame) === 0);
  // Item 5 (guard false refusals): `node -e / -p PROGRAM` that can only read is not judged as a command that may write (an ALLOWLIST, inlineNodeReadOnly). The command is exactly `node -e|-p PROGRAM`: no other option, argument, `--`, env-prefix
  // assignment, wrapper (env, command, npx ...: the raw text starts with node) or redirect to a file, no NODE_OPTIONS anywhere on the line. Anything else is judged as before.
  const readsInlineNode = (c) => /^node$/.test(c.argv[0] ?? '') && /^(?:-e|-p)$/.test(c.argv[1] ?? '') && c.argv.length === 3 && /^node\s/.test(c.raw.trimStart())
    && !writeTargetsOf(c).some(fileTarget) && Object.keys(c.env ?? {}).length === 0 && !/NODE_OPTIONS/.test(raw)
    && !/\$['"]/.test(c.raw) // (an ANSI-C or locale word is decoded by the shell into text the raw word does not show)
    && !/\.claude|\.codex(?![a-z])|CLAUDE_CONFIG_DIR/i.test(c.argv[2]) // (a program that names a config folder keeps the #128 rule: refused whatever it does)
    && inlineNodeReadOnly(c.argv[2], /^node\s+-[ep]\s+'[^']*'(\s|$)/.test(c.raw.trimStart()));
  // Item 7b (guard false refusals): `out=$(node ~/.claude/pipeline/bin/pipeline.mjs job wait …)`: an assignment that gives plain lower-case names (no shell variable the shell reads: PATH, IFS, the zsh `path` family ...) nothing but ONE whole
  // command substitution is judged as the command inside it, which is a command of the line like any other (judged above and below: `out=$(rm …)` is still refused as rm). A value with any other text, a redirect, and every other name keep the rule above.
  // (zsh's documented special lower-case parameters, and the families by name: the `*_functions` hook arrays, `zsh*`, `zle*` and `dis_*`)
  const TIED_NAMES = /^(?:reply|match|mbegin|mend|psvar|signals|watch|fignore|mailpath|histchars|pipestatus|status|argv|dirstack|funcstack|funcfiletrace|funcsourcetrace|functrace|userdirs|nameddirs|widgets|keymaps|historywords|jobdirs|jobstates|jobtexts|modules|parameters|options|commands|aliases|galiases|saliases|builtins|reswords|functions|terminfo|termcap|errnos|sysparams|patchars|region_highlight|prompt|path|fpath|cdpath|manpath|module_path|langinfo|epochtime|usernames|mapfile|compstate|history|.*_functions|zsh.*|zle.*|dis_.*)$/;
  const wholeSubstitution = (v) => {
    const s = String(v).replace(/^"([^"]*)"$/, '$1');
    if (!s.startsWith('$(') || s.startsWith('$((') || !s.endsWith(')') || /`/.test(s)) return false;
    let depth = 0;
    for (let i = 1; i < s.length; i++) {
      if (s[i] === '(') depth++;
      else if (s[i] === ')' && --depth === 0 && i !== s.length - 1) return false;
    }
    return depth === 0;
  };
  const assignsSubstitution = (c) => c.argv.length === 0 && !(c.redirects ?? []).length && Object.keys(c.env ?? {}).length > 0
    && Object.entries(c.env).every(([k, v]) => /^[a-z][a-z0-9_]*$/.test(k) && !TIED_NAMES.test(k) && !Object.hasOwn(ctx.env ?? {}, k) && wholeSubstitution(v)); // (a name the hook's environment holds: main's rule, assignmentOnlyHarmless)
  const bad = pool.find((c) => !isReadOnly(c, ctx) && !harmless(c) && !readsInlineNode(c) && !assignsSubstitution(c));
  if (bad) {
    const name = bad.argv.length ? baseOf(bad.argv[0]) : '(assignment)';
    // #295: a command that is read-only in itself, refused only because the line's heredoc text holds an expansion that can evaluate (ctx.heredocPlants, R5-F3): say so, not "is not a read-only command"
    if (ctx.heredocPlants === true && bad.argv.length) {
      ctx.heredocPlants = false;
      let alone;
      try { alone = isReadOnly(bad, ctx); } finally { ctx.heredocPlants = true; }
      if (alone) return deny(`${name} refers to a protected pipeline file, and the line holds a heredoc whose text contains an expansion that can evaluate text (\${name[…]}, $name[, $(( )), a \${(…)} flag group or a \${name=…} assignment), so no command on the line counts as read-only; put the heredoc on a line of its own, apart from the command that reads the protected file (${PROTECTED_MSG})`);
    }
    const literal = bad.argv.length ? '' : '; if the variable only holds a path, pass the path literally, or use it only with cat / head / tail / wc / ls / stat / grep / cut / echo / printf / test on a line without export, eval, source or another program';
    // (#190 case 3, wording only: when the ONLY protected references are transcript paths, say how to get on: a copy is no protected file)
    const isTranscriptWord = (w) => { const v = expandRefs(String(w), ctx); return new RegExp(TRANSCRIPT_TEXT_SRC, ctx.ci ? 'i' : '').test(v) || (isAbs(v) && ctx.hitTranscriptFile(v)); };
    const trWords = bad.argv.slice(1).filter(isTranscriptWord);
    const otherRef = () => insideRoot || usesLast(bad) || winAncestor(bad) || bad.argv.some((w, i) => (i === 0 || !isTranscriptWord(w)) && tokenHit(w))
      || Object.values(bad.env ?? {}).some((v) => m.rawHit(v, dirs)) || (bad.redirects ?? []).some((r) => tokenHit(r.target ?? ''));
    const copyAdvice = trWords.length && trWords.length <= 20 && !otherRef() // (cheap: no stats for a long word list)
      ? '; the only protected reference is a transcript path: copy it first (cp <transcript> "$TMPDIR/x.jsonl"; reading a copy is allowed) and pass the copy' : '';
    return deny(`${name} refers to a protected pipeline file (or the directory that holds it) and is not a read-only command (${PROTECTED_MSG}${literal})${copyAdvice}`);
  }
  return lastPass() ?? allow();
}
