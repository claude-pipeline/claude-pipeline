// Why: the planning and merging half of the installer (install.mjs does the disk work). What ends up in the
// owner's ~/.claude/settings.json is decided here by pure functions, so it is testable on any OS: which hook
// handlers are ours (by their /pipeline/hooks/ path), how to merge them in without touching any other key,
// what the manifest looks like, and what counts as drift. Nothing here prints or exits.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { canonicalPath, samePath, toPosix } from './paths.mjs';
import { VERSIONS_DIR } from './seams.mjs';

// Kept exported from here: callers have imported it from the installer.
export { canonicalPath };

export const SKILLS = ['review', 'verify', 'pipeline-setup'];
// Retired units: no longer shipped, removed from an existing install by the next update. A retired hook is a script under
// pipeline/hooks/ (its file leaves with the pipeline unit; its settings.json entries are recognised as ours and dropped, and
// --check reports them). A retired skill is a skills/<name>/ dir: the files the manifest lists are removed (an edited one is
// saved to backups/ first), files it does not list are kept. Retiring one is adding its name here (and dropping it from
// SKILLS / the hook list in buildPlan). `ship` is retired: the review skill replaced it.
export const RETIRED_HOOKS = Object.freeze(['session-version']);
export const RETIRED_SKILLS = Object.freeze(['ship']);
// Explore: a Haiku stand-in for Claude Code's built-in Explore agent (same name, so it takes the built-in's place).
export const AGENTS = ['implementer', 'verifier', 'judge', 'arbiter', 'arbiter-fix', 'arbiter-opus', 'arbiter-opus-fix', 'substitute-opus', 'substitute-fable', 'Explore'];
export const EXCLUDED_NAMES = new Set(['node_modules', '.DS_Store']);
// Skipped only directly under the walked root (pipeline/, skills/<name>/): a nested reference/test/ is content.
export const EXCLUDED_TOP_LEVEL = new Set(['test']);
export const MANIFEST_REL = 'pipeline/INSTALLED.json';
export const GUARD_GIT_MATCHER = 'Bash|PowerShell|Monitor|mcp__.*';
export const GUARD_FILES_MATCHER = 'Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell|Monitor|mcp__.*';
export const HOOK_TIMEOUT_S = 15;
export const OWNER_GO_TIMEOUT_S = 10;
// The update notice (plan 2026-11-10 B4): a lean SessionStart hook that only reads pipeline-state/update-status.json. Its own budget is 1 s; this is the
// ceiling Claude Code enforces if the hook itself hangs.
export const UPDATE_NOTICE_TIMEOUT_S = 5;
// The stack-stop hooks (docs/specs/2026-10-19-stack-stop-design.md): stack-register (PreToolUse, fail-closed loader, one group per
// matcher), stack-dev-bind (PostToolUse Bash) and stack-session-end (SessionEnd), the last two plain and non-blocking.
export const STACK_REGISTER_MATCHERS = Object.freeze(['Bash', 'Edit|Write|MultiEdit|NotebookEdit']);
// Matchers an earlier install registered stack-register on (it no longer watches reads): still ours, replaced on update.
export const RETIRED_STACK_REGISTER_MATCHERS = Object.freeze(['Read|Edit|Write|Grep|Glob|NotebookEdit']);
export const STACK_REGISTER_TIMEOUT_S = 30;
export const STACK_HOOK_TIMEOUT_S = 10;
export const STACK_DEV_BIND_MATCHER = 'Bash';
// (#261) click-to-approve: the owner-go recorder also runs after an AskUserQuestion, to record the owner's click on a dialog the pipeline issued.
export const OWNER_GO_CLICK_MATCHER = 'AskUserQuestion';
// The events whose hooks this installer manages: guard hooks and stack-register on PreToolUse, stack-dev-bind on PostToolUse,
// stack-session-end on SessionEnd, the owner-go recorder (#58: the owner's chat "merge") on UserPromptSubmit and (#261, the owner's click) on PostToolUse for AskUserQuestion, the update notice on
// SessionStart (the retired session-version script was found and removed there too; its name stays retired).
export const HOOK_EVENTS = ['PreToolUse', 'PostToolUse', 'SessionStart', 'SessionEnd', 'UserPromptSubmit'];
export const STAGING_REL = 'backups/.staging';
export const TILDE_ALLOW_ENTRY = 'Bash(node ~/.claude/pipeline/bin/pipeline.mjs:*)';
export const SUBAGENT_NOTE = 'Pinned agent models (judge=sonnet, arbiter=fable, arbiter-opus=opus, verifier=haiku, Explore=haiku) still win over this env var — verified on Claude Code 2.1.285; unpinned subagents use it.';
const MODEL_VAR = 'CLAUDE_CODE_SUBAGENT_MODEL';
const VERSION_TIMEOUT_MS = 10000;
const SAFE_ROOTS = new Set(['skills', 'agents', 'pipeline']);

const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// ---------------------------------------------------------------------------------------------------------
// Arguments

const USAGE = `usage: node install.mjs [--claude-home DIR] [--source DIR] [--check] [--uninstall] [--skip-file-guard] [--force] [--json]
                          [--require-no-live-reviews [--deadline-ms N]] [--expect-installed SHA]

  --claude-home DIR   where to install (default: $CLAUDE_CONFIG_DIR, else ~/.claude)
  --source DIR        the claude-pipeline checkout to install from (default: the directory holding install.mjs)
  --check             report drift between the source, the install and settings.json; exit 1 if any; never writes
  --uninstall         remove what was installed (files in the manifest, our hook entries, our allow entries)
  --skip-file-guard   do not install the file-guard hook (guard-git is always installed)
  --force             overwrite a same-named skill/agent/pipeline dir this installer did not install (kept in backups/)
  --require-no-live-reviews  the unattended update's mode (the account's own claude-home only): after taking the install lock, take the
                      machine-wide admission lock and (only while <home>/pipeline is not yet our link into pipeline-versions/) scan for live reviews
                      (leases, P jobs, state/merge locks, merge-queue records), installing only if there are none; otherwise exit 3 with {ok:false, deferred:true, live:[...]} and write nothing. Admission is held
                      through the swap and the installer's own --check pass. Exit 3 also covers deferred reason 'deadline' (the scan overran
                      --deadline-ms) and 'admission-busy' (another update holds admission).
  --deadline-ms N     with --require-no-live-reviews: give up before swapping (exit 3, reason 'deadline') if the scan is not done N ms after start (default 120000)
  --expect-installed SHA  install only if the claude-home still holds a clean, complete install of commit SHA (checked under the install lock,
                      before anything is written); otherwise exit 1 with error 'expect-installed-mismatch'
  --json              machine-readable report on stdout`;
export const usageText = () => USAGE;

export function parseArgs(argv) {
  const opts = { claudeHome: null, source: null, check: false, uninstall: false, skipFileGuard: false, force: false, json: false, requireNoLiveReviews: false, expectInstalled: null, deadlineMs: null };
  const valued = { '--claude-home': 'claudeHome', '--source': 'source', '--expect-installed': 'expectInstalled', '--deadline-ms': 'deadlineMs' };
  const flags = { '--check': 'check', '--uninstall': 'uninstall', '--skip-file-guard': 'skipFileGuard', '--force': 'force', '--json': 'json', '--require-no-live-reviews': 'requireNoLiveReviews' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') return { opts, help: true };
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    if (name in valued) {
      let value = eq > 0 ? arg.slice(eq + 1) : argv[++i];
      if (value === undefined || value === '' || (eq < 0 && value.startsWith('--'))) return { opts, error: `${name} needs a value` };
      opts[valued[name]] = value;
    } else if (name in flags && eq < 0) {
      opts[flags[name]] = true;
    } else {
      return { opts, error: `unknown argument: ${arg}` };
    }
  }
  if (opts.check && opts.uninstall) return { opts, error: '--check and --uninstall cannot be combined' };
  if (opts.deadlineMs !== null) {
    if (!/^[1-9][0-9]{0,9}$/.test(opts.deadlineMs)) return { opts, error: '--deadline-ms needs a positive whole number of milliseconds' };
    opts.deadlineMs = Number(opts.deadlineMs);
    if (!opts.requireNoLiveReviews) return { opts, error: '--deadline-ms only applies with --require-no-live-reviews' };
  }
  if ((opts.requireNoLiveReviews || opts.expectInstalled) && (opts.check || opts.uninstall)) {
    return { opts, error: `${opts.requireNoLiveReviews ? '--require-no-live-reviews' : '--expect-installed'} only applies to an install` };
  }
  if (opts.expectInstalled !== null && !/^[0-9a-f]{40}$/.test(opts.expectInstalled)) return { opts, error: '--expect-installed needs a full 40-character lower-case commit sha' };
  return { opts };
}

// ---------------------------------------------------------------------------------------------------------
// Files

export function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// Relative POSIX paths of the regular files under root, skipping excluded names at any depth and topLevel
// names only directly under root. Symlinked directories are not followed; a symlink to a file counts as that file.
// A directory that cannot be listed is skipped, but reported to `onError(relDir, error)` when given, so a caller that
// must not read "nothing found" as "nothing there" can tell.
export function walkFiles(root, { exclude = EXCLUDED_NAMES, topLevel = EXCLUDED_TOP_LEVEL, onError = null } = {}) {
  const out = [];
  const visit = (abs, rel) => {
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch (err) { if (onError) onError(rel, err); return; }
    for (const e of entries) {
      if (exclude.has(e.name) || (rel === '' && topLevel.has(e.name))) continue;
      const childAbs = path.join(abs, e.name);
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      let isDir = e.isDirectory();
      let isFile = e.isFile();
      if (e.isSymbolicLink()) {
        try { isFile = fs.statSync(childAbs).isFile(); } catch { isFile = false; }
        isDir = false;
      }
      if (isDir) visit(childAbs, childRel);
      else if (isFile) out.push(childRel);
    }
  };
  visit(root, '');
  return out.sort(byCodeUnit);
}

const isDirectory = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
export const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
export const lexists = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };
export const fromRel = (base, rel) => path.join(base, ...rel.split('/'));

// What install would copy. A unit is the thing replaced as a whole: the pipeline dir, one skill dir or one
// agent file. Order matters: pipeline first, so the new manifest lands before skills and agents change.
// Reads the source tree and hashes it; problems lists everything missing from an incomplete source.
export function buildPlan(source) {
  const problems = [];
  const warnings = [];
  const units = [];
  const files = new Map();
  let version = null;

  try { version = fs.readFileSync(path.join(source, 'VERSION'), 'utf8').trim(); } catch { /* reported below */ }
  if (!version) problems.push('VERSION is missing or empty');

  const addUnit = (kind, name, rel, entries) => {
    const unit = { kind, name, rel, files: [] };
    for (const { rel: fileRel, abs } of entries) {
      const entry = { rel: fileRel, abs, sha256: sha256File(abs) };
      unit.files.push(entry);
      files.set(fileRel, entry);
    }
    units.push(unit);
  };

  const pipelineDir = path.join(source, 'pipeline');
  if (!isDirectory(pipelineDir)) {
    problems.push('pipeline/ is missing');
  } else {
    const entries = walkFiles(pipelineDir)
      .filter((r) => r !== 'INSTALLED.json')
      .map((r) => ({ rel: `pipeline/${r}`, abs: path.join(pipelineDir, ...r.split('/')) }));
    // pipeline/.retired is the name of the retirement marker (a folder's own, never part of a source): the install removes it from the new folder after publishing, which would leave listed files missing (R1-B7).
    // Compared in lower case: a case-insensitive volume resolves pipeline/.RETIRED to the same entry (R2-B4).
    const reserved = `pipeline/${RETIRED_MARK}`.toLowerCase();
    if (entries.some((e) => { const rel = e.rel.toLowerCase(); return rel === reserved || rel.startsWith(`${reserved}/`); })) problems.push(`pipeline/${RETIRED_MARK} is reserved for the installer and must not be in the source`);
    for (const hook of ['guard-git.mjs', 'guard-files.mjs', 'owner-go.mjs', 'update-notice.mjs', 'stack-register.mjs', 'stack-dev-bind.mjs', 'stack-session-end.mjs']) {
      if (!entries.some((e) => e.rel === `pipeline/hooks/${hook}`)) problems.push(`pipeline/hooks/${hook} is missing`);
    }
    if (isFile(path.join(source, 'VERSION'))) {
      const at = entries.findIndex((e) => e.rel === 'pipeline/VERSION');
      const versionEntry = { rel: 'pipeline/VERSION', abs: path.join(source, 'VERSION') };
      if (at >= 0) entries[at] = versionEntry; else entries.push(versionEntry);
    }
    entries.sort((a, b) => byCodeUnit(a.rel, b.rel));
    addUnit('pipeline', 'pipeline', 'pipeline', entries);
  }

  for (const name of AGENTS) {
    const abs = path.join(source, 'agents', `${name}.md`);
    if (!isFile(abs)) warnings.push(`the source has no agents/${name}.md; it will not be installed`);
    else addUnit('agent', name, `agents/${name}.md`, [{ rel: `agents/${name}.md`, abs }]);
  }

  for (const name of SKILLS) {
    const dir = path.join(source, 'skills', name);
    if (!isDirectory(dir)) { warnings.push(`the source has no skills/${name}/; it will not be installed`); continue; }
    const entries = walkFiles(dir).map((r) => ({ rel: `skills/${name}/${r}`, abs: path.join(dir, ...r.split('/')) }));
    if (!entries.some((e) => e.rel === `skills/${name}/SKILL.md`)) problems.push(`skills/${name}/SKILL.md is missing`);
    addUnit('skill', name, `skills/${name}`, entries);
  }

  if (!units.some((u) => u.kind !== 'pipeline')) problems.push('the source has no skills or agents');
  return { source, version, units, files, problems, warnings };
}

export function unitTarget(home, unit) {
  return fromRel(home, unit.rel);
}

// Files currently on disk for a unit: Map of home-relative path -> sha256 (empty when the target is absent).
export function scanUnitDisk(home, unit) {
  const out = new Map();
  const target = unitTarget(home, unit);
  if (unit.kind === 'agent') {
    if (isFile(target)) out.set(unit.rel, sha256File(target));
    return out;
  }
  if (!isDirectory(target)) return out;
  for (const r of walkFiles(target)) {
    if (unit.kind === 'pipeline' && r === 'INSTALLED.json') continue;
    out.set(`${unit.rel}/${r}`, sha256File(path.join(target, ...r.split('/'))));
  }
  return out;
}

// The installer-owned units, by descriptor only (no source needed): the places an install writes under a claude-home.
export const installedUnits = () => [
  { kind: 'pipeline', name: 'pipeline', rel: 'pipeline' },
  ...AGENTS.map((name) => ({ kind: 'agent', name, rel: `agents/${name}.md` })),
  ...SKILLS.map((name) => ({ kind: 'skill', name, rel: `skills/${name}` })),
];

// Home-relative paths of files sitting in an installer-owned unit that the manifest does not list (something added
// after the install). Same walker and exclusions as install, so what install ignores is ignored here too. Paths are
// only listed, never read: one unreadable file must not hide the others. Returns { extra, unreadable }; `unreadable`
// = home-relative directories that could not be listed (what is in them is unknown).
export function scanExtraInstalledFiles(home, manifest) {
  const extra = [];
  const unreadable = [];
  for (const unit of installedUnits()) {
    const target = unitTarget(home, unit);
    if (unit.kind === 'agent') {
      if (isFile(target) && !Object.hasOwn(manifest.files, unit.rel)) extra.push(unit.rel);
      continue;
    }
    if (!isDirectory(target)) continue;
    const onError = (relDir) => unreadable.push(relDir ? `${unit.rel}/${relDir}` : unit.rel);
    for (const r of walkFiles(target, { onError })) {
      if (unit.kind === 'pipeline' && r === 'INSTALLED.json') continue;
      const rel = `${unit.rel}/${r}`;
      if (!Object.hasOwn(manifest.files, rel)) extra.push(rel);
    }
  }
  return { extra: extra.sort(byCodeUnit), unreadable: unreadable.sort(byCodeUnit) };
}

export function extraInstalledFiles(home, manifest) {
  return scanExtraInstalledFiles(home, manifest).extra;
}

// The pipeline unit's target is the link this installer makes into <home>/pipeline-versions/ (#1525): ours, not an edit. Any OTHER link is the owner's.
const isOurPipelineLink = (home, unit) => unit.kind === 'pipeline' && pipelineLayout(home).kind === 'ours';

// 'missing' (nothing at the target), 'same' (exactly our files, byte for byte) or 'different'.
export function unitState(home, unit) {
  const target = unitTarget(home, unit);
  if (!lexists(target)) return 'missing';
  let st;
  try { st = fs.lstatSync(target); } catch { return 'different'; }
  if (st.isSymbolicLink() && !isOurPipelineLink(home, unit)) return 'different';
  const disk = scanUnitDisk(home, unit);
  if (disk.size !== unit.files.length) return 'different';
  for (const f of unit.files) if (disk.get(f.rel) !== f.sha256) return 'different';
  return 'same';
}

// Home-relative paths of files in an installed unit that the user changed since install: a file whose hash
// differs from the manifest, or one the manifest does not list. A symlinked target counts as edited (the pipeline's own link into pipeline-versions/ excepted). Empty
// when the unit is absent or there is no manifest (nothing says what we installed).
export function userEditedFiles(home, unit, manifest) {
  if (!manifest) return [];
  const target = unitTarget(home, unit);
  let st;
  try { st = fs.lstatSync(target); } catch { return []; }
  if (st.isSymbolicLink() && !isOurPipelineLink(home, unit)) return [unit.rel];
  const edited = [];
  for (const [rel, hash] of scanUnitDisk(home, unit)) if (manifest.files[rel] !== hash) edited.push(rel);
  return edited;
}

// The retired skills as unit descriptors (a name that is a current skill again is never retired).
export const retiredSkillUnits = (names = RETIRED_SKILLS) => [...new Set(names)]
  .filter((name) => !SKILLS.includes(name))
  .map((name) => ({ kind: 'skill', name, rel: `skills/${name}` }));

// What is left of a retired skill dir, per the manifest: `listed` = files the manifest lists ({ rel, modified }: the owner changed it
// since install), `kept` = files in the dir the manifest does not list (the owner's; never removed). A dir the manifest says
// nothing about is not ours: nothing listed, nothing kept. A symlinked dir is the owner's too: kept whole, touched by nothing.
export function scanRetiredUnit(home, unit, manifest) {
  const out = { rel: unit.rel, listed: [], kept: [] };
  if (!manifest || !Object.keys(manifest.files).some((k) => k.startsWith(`${unit.rel}/`))) return out;
  const target = unitTarget(home, unit);
  let st;
  try { st = fs.lstatSync(target); } catch { return out; }
  if (st.isSymbolicLink()) return { ...out, kept: [unit.rel] };
  for (const [rel, hash] of scanUnitDisk(home, unit)) {
    if (Object.hasOwn(manifest.files, rel)) out.listed.push({ rel, modified: manifest.files[rel] !== hash });
    else out.kept.push(rel);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Manifest

// A manifest key is a relative POSIX path under skills/, agents/ or pipeline/. Anything else (absolute, "..",
// backslashes, empty segments) is ignored so a corrupt or planted manifest can never make us touch files
// outside what we install.
export function safeManifestKey(key) {
  if (typeof key !== 'string' || key === '' || key.includes('\\') || key.startsWith('/') || /^[A-Za-z]:/.test(key)) return false;
  const parts = key.split('/');
  if (parts.length < 2 || !SAFE_ROOTS.has(parts[0])) return false;
  return parts.every((p) => p !== '' && p !== '.' && p !== '..');
}

// `git ls-tree -r -z HEAD` output -> Map of path -> blob id (regular files and symlinks; submodule entries are skipped).
export function parseLsTree(text) {
  const blobs = new Map();
  for (const entry of text.split('\0')) {
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const [, type, id] = entry.slice(0, tab).split(' ');
    if (type === 'blob') blobs.set(entry.slice(tab + 1), id);
  }
  return blobs;
}

// Of the paths HEAD holds (source-root-relative, POSIX), the ones an install would copy, named as the plan names the
// source file: pipeline/** (minus INSTALLED.json, EXCLUDED_NAMES anywhere, EXCLUDED_TOP_LEVEL directly under pipeline/),
// agents/<name>.md for AGENTS, skills/<name>/** for SKILLS (same exclusions) and the root VERSION, which is what
// installs as pipeline/VERSION. Lets provenance notice a source file deleted from the working tree.
export function installableSourcePaths(headPaths) {
  const out = new Set();
  const keep = (parts) => parts.length > 0 && !EXCLUDED_TOP_LEVEL.has(parts[0]) && !parts.some((p) => EXCLUDED_NAMES.has(p));
  for (const p of headPaths) {
    const parts = p.split('/');
    if (p === 'VERSION' || p === 'pipeline/VERSION') out.add('VERSION');
    else if (parts[0] === 'pipeline' && parts.length > 1) {
      if (p !== 'pipeline/INSTALLED.json' && keep(parts.slice(1))) out.add(p);
    } else if (parts[0] === 'agents' && parts.length === 2) {
      if (AGENTS.some((n) => parts[1] === `${n}.md`)) out.add(p);
    } else if (parts[0] === 'skills' && parts.length > 2 && SKILLS.includes(parts[1])) {
      if (keep(parts.slice(2))) out.add(p);
    }
  }
  return out;
}

// Source-relative paths (POSIX) of planned files that are not exactly what HEAD holds: absent from HEAD, or a different
// blob. `hashes` is the blob id git computes for each path in the working tree (filters applied), in the same order.
export function pathsDifferingFromHead(paths, headBlobs, hashes) {
  return paths.filter((p, i) => headBlobs.get(p) !== hashes[i]);
}

// Where the write lock for `home` lives: inside the destination itself, so it is scoped to that home and never to
// whoever happens to run the installer.
export const installLockDir = (home) => path.join(canonicalPath(home), 'backups', '.locks');

// Name of the write lock for one claude-home: two installs into the same home exclude each other, installs into
// different homes do not. The canonical (symlink-resolved) path is case-folded where the filesystem is (Windows,
// macOS), then hashed so the name is a safe file name whatever the path holds.
export function installLockName(home) {
  const resolved = canonicalPath(home);
  return `installer-${createHash('sha256').update(foldCase(resolved)).digest('hex').slice(0, 16)}`;
}

// The same manifest, minus the one field that changes on every run.
export const manifestWithoutTime = ({ installedAt, ...rest }) => rest;

// complete: false is what the pipeline unit carries while the rest of the install is still being swapped in; the
// final rewrite says true. A manifest without the field (every install before it existed) counts as complete.
export const manifestComplete = (manifest) => manifest?.complete !== false;

export function buildManifest({ plan, sourceSha, skipFileGuard, complete = false, sourceDirty = false, now = new Date() }) {
  const files = {};
  for (const rel of [...plan.files.keys()].sort(byCodeUnit)) files[rel] = plan.files.get(rel).sha256;
  return {
    version: plan.version,
    sourceSha: sourceSha ?? null,
    ...(sourceDirty ? { sourceDirty: true } : {}),
    installedAt: now.toISOString(),
    complete: Boolean(complete),
    files,
    hooks: { guardGit: true, guardFiles: !skipFileGuard },
  };
}

// The installer an unattended update runs is the DOWNLOADED one: it has no INSTALLED.json beside it, so seamValue reads every test seam as a checkout does.
// Seams that only a test run may use (not already gated on PIPELINE_TEST_MODE by the installer itself) are therefore removed here unless `testMode`: from
// `env` and from process.env (seamValue falls back to it). Mutates; returns the names that were dropped.
export function dropSeamsWithoutTestMode(env, names, testMode) {
  if (testMode) return [];
  const dropped = [];
  for (const name of names) {
    if (env?.[name] !== undefined || process.env[name] !== undefined) dropped.push(name);
    if (env) delete env[name];
    delete process.env[name];
  }
  return dropped;
}

// { manifest, warnings }: manifest is null when absent or unusable (warnings say why).
export function readManifest(home) {
  const file = fromRel(home, MANIFEST_REL);
  const warnings = [];
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (err) {
    if (err?.code !== 'ENOENT') warnings.push(`cannot read ${MANIFEST_REL}: ${err.message}`);
    return { manifest: null, warnings };
  }
  let parsed;
  try { parsed = JSON.parse(text.replace(/^﻿/, '')); } catch (err) {
    warnings.push(`${MANIFEST_REL} is not valid JSON (${err.message}); treating nothing as installed`);
    return { manifest: null, warnings };
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.files)) {
    warnings.push(`${MANIFEST_REL} has no "files" object; treating nothing as installed`);
    return { manifest: null, warnings };
  }
  const files = {};
  for (const [key, value] of Object.entries(parsed.files)) {
    if (key === MANIFEST_REL) continue;
    if (!safeManifestKey(key)) { warnings.push(`ignoring unsafe manifest entry: ${JSON.stringify(key)}`); continue; }
    files[key] = value;
  }
  return { manifest: { ...parsed, files }, warnings };
}

// Whether a skill dir / agent file was installed by us, per the (sanitised) manifest.
export function manifestOwns(manifest, unit) {
  if (!manifest) return false;
  if (unit.kind === 'pipeline') return true; // the manifest itself lives in pipeline/
  const keys = Object.keys(manifest.files);
  return unit.kind === 'agent' ? keys.includes(unit.rel) : keys.some((k) => k.startsWith(`${unit.rel}/`));
}

// Units that exist, hold something other than our exact files, and are not ours: install must refuse them.
export function findConflicts({ home, plan, manifest, states }) {
  const conflicts = [];
  for (const unit of plan.units) {
    const state = states ? states.get(unit.rel) : unitState(home, unit);
    if (state === 'missing' || state === 'same') continue;
    if (manifestOwns(manifest, unit)) continue;
    if (unit.kind === 'pipeline' && isEmptyDir(unitTarget(home, unit))) continue;
    conflicts.push(unit.rel);
  }
  return conflicts;
}

function isEmptyDir(p) {
  try { return fs.statSync(p).isDirectory() && fs.readdirSync(p).length === 0; } catch { return false; }
}

// ---------------------------------------------------------------------------------------------------------
// settings.json

export class SettingsShapeError extends Error {}

export function joinNative(home, ...parts) {
  const windows = /^[A-Za-z]:[\\/]|^\\\\/.test(home);
  return (windows ? path.win32 : path.posix).join(home, ...parts);
}

const CLAUDE_HOOKS_DIR = '/.claude/pipeline/hooks/';
const foldCase = (s) => (process.platform === 'win32' || process.platform === 'darwin' ? s.toLowerCase() : s);
const hooksDirOf = (home) => `${toPosix(home).replace(/\/+$/, '')}/pipeline/hooks/`;
// anchored: the directory must start a word, so /x/home/pipeline/hooks/ does not match inside /y/x/home/...
function pointsInto(text, dir, anchored) {
  const hay = foldCase(text);
  const needle = foldCase(dir);
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
    if (!anchored || at === 0 || /[\s"'=]/.test(hay[at - 1])) return true;
  }
  return false;
}

// A hook handler is ours when its command or any arg points into the exact hooks dir this installer writes to
// (<claude-home>/pipeline/hooks/) or into the literal /.claude/pipeline/hooks/ (earlier installs, other machines
// sharing a synced settings file). Either slash direction. Any other pipeline/hooks/ path belongs to the user.
export function isOurHandler(handler, home) {
  if (!isPlainObject(handler)) return false;
  const homeDir = typeof home === 'string' && home !== '' ? hooksDirOf(home) : null;
  const strings = [handler.command, ...(Array.isArray(handler.args) ? handler.args : [])];
  return strings.some((s) => {
    if (typeof s !== 'string') return false;
    const posix = toPosix(s);
    return pointsInto(posix, CLAUDE_HOOKS_DIR, false) || (homeDir !== null && pointsInto(posix, homeDir, true));
  });
}

// The allow entries for our CLI. A home path with whitespace gets a second, quoted entry as well, because
// Claude Code matches the command text the shell sees and a quoted path is what the user's agent will type.
export function ourAllowEntries(home) {
  const bin = `${toPosix(home).replace(/\/+$/, '')}/pipeline/bin/pipeline.mjs`;
  const entries = [`Bash(node ${bin}:*)`];
  if (/\s/.test(bin)) entries.push(`Bash(node "${bin}":*)`);
  entries.push(TILDE_ALLOW_ENTRY);
  return entries;
}

// Why: Claude Code treats a hook that exits 1 (what `node <missing file>` does, e.g. while an install swaps the hooks
// dir in) as a NON-blocking error, so the tool call is allowed. Exit 2 blocks. The guards are therefore started through
// this loader: it imports the hook file (process.argv[1], the first argument after `-e`) and, if the import itself
// fails (file missing, a module that will not load), says so on stderr and exits 2. A hook that loads runs exactly as
// before: it reads stdin and writes its own JSON; the loader adds nothing to its output or exit code.
export const HOOK_LOADER = [
  "import { pathToFileURL } from 'node:url';",
  'try { await import(pathToFileURL(process.argv[1]).href); } catch (e) {',
  "process.stderr.write('claude-pipeline: hook could not be loaded (' + ((e && (e.code || e.message)) || e) + '); blocking this call\\n', () => process.exit(2));",
  '}',
].join(' ');

const handlerFor = (home, name) => ({
  type: 'command',
  command: 'node',
  args: ['--input-type=module', '-e', HOOK_LOADER, joinNative(home, 'pipeline', 'hooks', `${name}.mjs`)],
  timeout: HOOK_TIMEOUT_S,
});

// The owner-go recorder is NOT started through the fail-closed loader either: an exit 2 on UserPromptSubmit would swallow the owner's prompt.
const ownerGoHandlerFor = (home) => ({
  type: 'command',
  command: 'node',
  args: [joinNative(home, 'pipeline', 'hooks', 'owner-go.mjs')],
  timeout: OWNER_GO_TIMEOUT_S,
});

// The update notice is plain too: it runs at SessionStart, and a broken notice must never block or delay a session.
const updateNoticeHandlerFor = (home) => ({
  type: 'command',
  command: 'node',
  args: [joinNative(home, 'pipeline', 'hooks', 'update-notice.mjs')],
  timeout: UPDATE_NOTICE_TIMEOUT_S,
});

// A plain (non-blocking) handler for a stack hook: never the fail-closed loader, so a failure of a PostToolUse / SessionEnd hook
// can never block anything.
const stackPlainHandlerFor = (home, name) => ({
  type: 'command',
  command: 'node',
  args: [joinNative(home, 'pipeline', 'hooks', `${name}.mjs`)],
  timeout: STACK_HOOK_TIMEOUT_S,
});

// stack-register goes through the fail-closed loader (a lease that could not be written must block, see register.mjs) with its own timeout.
const stackRegisterHandlerFor = (home) => ({ ...handlerFor(home, 'stack-register'), timeout: STACK_REGISTER_TIMEOUT_S });

// Our stack-hook groups by event. PreToolUse: one stack-register group per matcher (they come BEFORE the guards, see mergeSettings).
export function ourStackGroups(home) {
  return {
    PreToolUse: STACK_REGISTER_MATCHERS.map((matcher) => ({ matcher, hooks: [stackRegisterHandlerFor(home)] })),
    PostToolUse: [{ matcher: STACK_DEV_BIND_MATCHER, hooks: [stackPlainHandlerFor(home, 'stack-dev-bind')] }],
    SessionEnd: [{ hooks: [stackPlainHandlerFor(home, 'stack-session-end')] }],
  };
}

export function ourHookGroups(home, { skipFileGuard = false } = {}) {
  const groups = [{ matcher: GUARD_GIT_MATCHER, hooks: [handlerFor(home, 'guard-git')] }];
  if (!skipFileGuard) groups.push({ matcher: GUARD_FILES_MATCHER, hooks: [handlerFor(home, 'guard-files')] });
  return groups;
}

// Our own UserPromptSubmit group (no matcher: that event has none), appended after the owner's own.
export const ourPromptGroups = (home) => [{ hooks: [ownerGoHandlerFor(home)] }];
// Our own SessionStart group (no matcher): the update notice, appended after the owner's own.
export const ourSessionStartGroups = (home) => [{ hooks: [updateNoticeHandlerFor(home)] }];

// (#261) Our own PostToolUse group for the owner's click: the same plain handler (never the fail-closed loader: it only adds a line to the agent's context), matcher AskUserQuestion.
export const ourClickGroups = (home) => [{ matcher: OWNER_GO_CLICK_MATCHER, hooks: [ownerGoHandlerFor(home)] }];

function assertShape(settings) {
  if (!isPlainObject(settings)) throw new SettingsShapeError('settings.json must contain a JSON object');
  if ('hooks' in settings && !isPlainObject(settings.hooks)) throw new SettingsShapeError('settings.json: "hooks" is not an object');
  for (const event of HOOK_EVENTS) {
    if (isPlainObject(settings.hooks) && event in settings.hooks && !Array.isArray(settings.hooks[event])) {
      throw new SettingsShapeError(`settings.json: "hooks.${event}" is not an array`);
    }
  }
  if ('permissions' in settings && !isPlainObject(settings.permissions)) throw new SettingsShapeError('settings.json: "permissions" is not an object');
  if (isPlainObject(settings.permissions) && 'allow' in settings.permissions && !Array.isArray(settings.permissions.allow)) {
    throw new SettingsShapeError('settings.json: "permissions.allow" is not an array');
  }
}

// Removes our handlers from every event in HOOK_EVENTS in place; drops groups that this leaves empty.
// Returns the count removed; `byEvent` (when given) receives the count per event.
function stripOurHandlers(settings, home, byEvent = null) {
  let removed = 0;
  for (const event of HOOK_EVENTS) {
    const before = removed;
    const groups = settings.hooks?.[event];
    if (!Array.isArray(groups)) continue;
    settings.hooks[event] = groups.filter((group) => {
      if (!isPlainObject(group) || !Array.isArray(group.hooks) || group.hooks.length === 0) return true;
      const kept = group.hooks.filter((h) => !isOurHandler(h, home));
      removed += group.hooks.length - kept.length;
      if (kept.length === group.hooks.length) return true;
      group.hooks = kept;
      return kept.length > 0;
    });
    if (byEvent) byEvent[event] = removed - before;
  }
  return removed;
}

// Pure: returns a new settings object with our hook groups appended (guard-files last) and our allow entries added once. Any
// earlier handlers of ours are replaced (a retired one, such as the SessionStart status hook, is dropped and not re-added; an
// event array that leaves empty is removed); every other key, hook and entry is left as it was.
export function mergeSettings(settings, { home, skipFileGuard = false }) {
  assertShape(settings);
  const out = structuredClone(settings);
  const byEvent = {};
  stripOurHandlers(out, home, byEvent);
  for (const event of HOOK_EVENTS) if (byEvent[event] > 0 && Array.isArray(out.hooks[event]) && out.hooks[event].length === 0) delete out.hooks[event];
  const stack = ourStackGroups(home);
  out.hooks ??= {};
  // Order: the stack-register groups, then the guards, so guard-files stays the LAST PreToolUse entry (the only order-sensitive event).
  out.hooks.PreToolUse ??= [];
  out.hooks.PreToolUse.push(...stack.PreToolUse, ...ourHookGroups(home, { skipFileGuard }));
  out.hooks.PostToolUse ??= [];
  out.hooks.PostToolUse.push(...stack.PostToolUse, ...ourClickGroups(home));
  out.hooks.SessionEnd ??= [];
  out.hooks.SessionEnd.push(...stack.SessionEnd);
  out.hooks.UserPromptSubmit ??= [];
  out.hooks.UserPromptSubmit.push(...ourPromptGroups(home));
  out.hooks.SessionStart ??= [];
  out.hooks.SessionStart.push(...ourSessionStartGroups(home));
  out.permissions ??= {};
  out.permissions.allow ??= [];
  for (const entry of ourAllowEntries(home)) if (!out.permissions.allow.includes(entry)) out.permissions.allow.push(entry);
  return out;
}

// Pure inverse for --uninstall. A container (a hook event, hooks, allow, permissions) that our removal leaves empty is dropped, so
// installing into a settings file that had none of them and uninstalling round-trips. An event array is dropped only when WE
// emptied it (an empty one the owner had, from which we removed nothing, stays).
export function removeOurSettings(settings, { home }) {
  assertShape(settings);
  const out = structuredClone(settings);
  const byEvent = {};
  if (stripOurHandlers(out, home, byEvent) > 0) {
    for (const event of HOOK_EVENTS) if (byEvent[event] > 0 && Array.isArray(out.hooks[event]) && out.hooks[event].length === 0) delete out.hooks[event];
    if (Object.keys(out.hooks).length === 0) delete out.hooks;
  }
  const allow = out.permissions?.allow;
  if (Array.isArray(allow)) {
    const ours = new Set(ourAllowEntries(home));
    const kept = allow.filter((e) => !ours.has(e));
    if (kept.length !== allow.length) {
      out.permissions.allow = kept;
      if (kept.length === 0) {
        delete out.permissions.allow;
        if (Object.keys(out.permissions).length === 0) delete out.permissions;
      }
    }
  }
  return out;
}

const scriptOf = (handler) => {
  const text = [handler.command, ...(Array.isArray(handler.args) ? handler.args : [])].filter((s) => typeof s === 'string').map(toPosix).join(' ');
  if (/\/guard-git\.mjs/.test(text)) return 'guard-git';
  if (/\/guard-files\.mjs/.test(text)) return 'guard-files';
  if (/\/owner-go\.mjs/.test(text)) return 'owner-go';
  if (/\/update-notice\.mjs/.test(text)) return 'update-notice';
  if (/\/stack-register\.mjs/.test(text)) return 'stack-register';
  if (/\/stack-dev-bind\.mjs/.test(text)) return 'stack-dev-bind';
  if (/\/stack-session-end\.mjs/.test(text)) return 'stack-session-end';
  return RETIRED_HOOKS.find((name) => text.includes(`/${name}.mjs`)) ?? null;
};

// Our handlers, grouped by script, each flagged exact when it equals what install writes. The guards are read from
// hooks.PreToolUse, the owner-go recorder from hooks.UserPromptSubmit, stack-register from hooks.PreToolUse (one entry per
// matcher; an entry on a matcher we do not write is not exact), stack-dev-bind from hooks.PostToolUse and stack-session-end from
// hooks.SessionEnd; one of ours under the wrong event is `unknown`. `retired` holds what an earlier install wrote and this one
// no longer does (a RETIRED_HOOKS script on any event, stack-register on a RETIRED_STACK_REGISTER_MATCHERS matcher): update drops it.
export function inspectHooks(settings, home) {
  const out = { 'guard-git': [], 'guard-files': [], 'owner-go': [], 'owner-go-click': [], 'update-notice': [], 'stack-register': [], 'stack-dev-bind': [], 'stack-session-end': [], retired: [], unknown: [] };
  const stack = ourStackGroups(home);
  const expected = {
    'guard-git': { event: 'PreToolUse', matcher: GUARD_GIT_MATCHER, handler: handlerFor(home, 'guard-git') },
    'guard-files': { event: 'PreToolUse', matcher: GUARD_FILES_MATCHER, handler: handlerFor(home, 'guard-files') },
    'owner-go': { event: 'UserPromptSubmit', matcher: undefined, handler: ownerGoHandlerFor(home) },
    'owner-go-click': { event: 'PostToolUse', matcher: OWNER_GO_CLICK_MATCHER, handler: ownerGoHandlerFor(home) },
    'update-notice': { event: 'SessionStart', matcher: undefined, handler: updateNoticeHandlerFor(home) },
    'stack-register': { event: 'PreToolUse', matchers: STACK_REGISTER_MATCHERS, handler: stack.PreToolUse[0].hooks[0] },
    'stack-dev-bind': { event: 'PostToolUse', matcher: STACK_DEV_BIND_MATCHER, handler: stack.PostToolUse[0].hooks[0] },
    'stack-session-end': { event: 'SessionEnd', matcher: undefined, handler: stack.SessionEnd[0].hooks[0] },
  };
  for (const event of HOOK_EVENTS) {
    const groups = settings?.hooks?.[event];
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) continue;
      for (const handler of group.hooks) {
        if (!isOurHandler(handler, home)) continue;
        // (the owner-go script is registered twice: the typed words on UserPromptSubmit, the click on PostToolUse)
        const found = scriptOf(handler);
        const script = found === 'owner-go' && event === 'PostToolUse' ? 'owner-go-click' : found;
        if (script && (RETIRED_HOOKS.includes(script) || (script === 'stack-register' && RETIRED_STACK_REGISTER_MATCHERS.includes(group.matcher)))) {
          out.retired.push({ script, event, matcher: group.matcher, handler });
          continue;
        }
        if (!script || expected[script].event !== event) { out.unknown.push({ matcher: group.matcher, handler }); continue; }
        out[script].push({
          matcher: group.matcher,
          handler,
          exact: (expected[script].matchers ? expected[script].matchers.includes(group.matcher) : group.matcher === expected[script].matcher)
            && isDeepStrictEqual(handler, expected[script].handler),
        });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Drift (--check)

// Everything install would change, as { kind, path?, message } items. Empty means nothing to do.
// settings is the parsed settings.json (null when the file is missing); settingsProblem is set when it is unusable.
export function computeDrift({ home, plan, manifest, settings, settingsProblem, skipFileGuard, retiredSkills = RETIRED_SKILLS }) {
  const drift = [];
  const add = (kind, p, message) => drift.push({ kind, path: p, message });

  if (!manifest) add('not-installed', MANIFEST_REL, `${MANIFEST_REL} is missing: claude-pipeline is not installed in ${home}`);
  else if (!manifestComplete(manifest)) add('incomplete', MANIFEST_REL, 'incomplete: a previous install did not finish; re-run the installer');
  const states = new Map();
  for (const unit of plan.units) states.set(unit.rel, unitState(home, unit));
  if (pipelineLayout(home).kind === 'foreign') add('modified', 'pipeline', 'modified: pipeline is a link that claude-pipeline did not make (it does not point into pipeline-versions/); install keeps the old one in backups/');

  for (const rel of findConflicts({ home, plan, manifest, states })) {
    add('conflict', rel, `conflict: ${rel} exists and was not installed by claude-pipeline (install refuses without --force)`);
  }

  const conflicted = new Set(findConflicts({ home, plan, manifest, states }));
  for (const unit of plan.units) {
    const state = states.get(unit.rel);
    if (state === 'same' || conflicted.has(unit.rel)) continue;
    if (state === 'missing') {
      add('missing', unit.rel, `missing: ${unit.rel}${unit.kind === 'agent' ? '' : `/ (${unit.files.length} file${unit.files.length === 1 ? "" : "s"})`}`);
      continue;
    }
    const disk = scanUnitDisk(home, unit);
    for (const f of unit.files) {
      const onDisk = disk.get(f.rel);
      if (onDisk === undefined) add('missing', f.rel, `missing: ${f.rel}`);
      else if (onDisk !== f.sha256) {
        if (manifest?.files[f.rel] !== undefined && manifest.files[f.rel] !== onDisk) add('modified', f.rel, `modified: ${f.rel} (edited since install)`);
        else add('outdated', f.rel, `outdated: ${f.rel} (the source has changed since install)`);
      }
    }
    const planned = new Set(unit.files.map((f) => f.rel));
    for (const rel of disk.keys()) {
      if (planned.has(rel)) continue;
      if (manifest?.files[rel] !== undefined) add('stale', rel, `stale: ${rel} (no longer in the source; reinstall removes it)`);
      else add('extra', rel, `extra: ${rel} (not part of the install; reinstall removes it)`);
    }
  }
  // Retired skills: the files install lists for them are drift until an update removes them (the owner's own files there are not).
  const retiredUnits = retiredSkillUnits(retiredSkills);
  for (const unit of retiredUnits) {
    for (const f of scanRetiredUnit(home, unit, manifest).listed) {
      add('retired', f.rel, `retired: ${f.rel} (${unit.rel}/ is no longer part of the pipeline; update removes it${f.modified ? ', saving your edits to backups/ first' : ''})`);
    }
  }
  // Manifest entries whose whole unit has left the source (a skill dir or agent that was dropped).
  const plannedUnits = new Set(plan.units.map((u) => u.rel));
  const retiredRels = new Set(retiredUnits.map((u) => u.rel));
  for (const rel of Object.keys(manifest?.files ?? {})) {
    if (plan.files.has(rel)) continue;
    const parts = rel.split('/');
    const unitRel = parts[0] === 'skills' ? `skills/${parts[1]}` : parts[0] === 'agents' ? rel : 'pipeline';
    if (plannedUnits.has(unitRel) || retiredRels.has(unitRel) || !lexists(fromRel(home, rel))) continue;
    add('stale', rel, `stale: ${rel} (no longer in the source; reinstall removes it)`);
  }

  // settings.json
  if (settingsProblem) {
    add('settings', 'settings.json', `settings.json: ${settingsProblem}`);
    return drift;
  }
  const expectGuardFiles = skipFileGuard ? false : (manifest?.hooks?.guardFiles ?? true);
  if (settings === null) {
    add('settings', 'settings.json', 'settings.json is missing: no hooks or allow entries are installed');
    return drift;
  }
  const found = inspectHooks(settings, home);
  const before = drift.length;
  const hookCheck = (script, expected, event = 'PreToolUse') => {
    const list = found[script];
    if (expected && list.length === 0) add('hook-missing', script, `hook missing: ${script} is not in hooks.${event}${script === 'owner-go-click' ? ' (click approvals fall back to typing the closing words)' : ''}`);
    else if (expected && list.length > 1) add('hook-duplicated', script, `hook duplicated: ${script} appears ${list.length} times in hooks.${event}`);
    else if (expected && !list[0].exact) add('hook-differs', script, `hook differs: the ${script} entry is not what install writes (path, matcher or timeout)`);
    else if (!expected && list.length > 0) add('hook-unexpected', script, `unexpected hook: ${script} is installed but this install omits it (--skip-file-guard)`);
  };
  hookCheck('guard-git', true);
  hookCheck('guard-files', expectGuardFiles);
  hookCheck('owner-go', true, 'UserPromptSubmit');
  hookCheck('owner-go-click', true, 'PostToolUse');
  hookCheck('update-notice', true, 'SessionStart');
  hookCheck('stack-dev-bind', true, 'PostToolUse');
  hookCheck('stack-session-end', true, 'SessionEnd');
  // stack-register: once PER MATCHER, each exactly once and exact; an entry on any other matcher is not what install writes.
  for (const matcher of STACK_REGISTER_MATCHERS) {
    const list = found['stack-register'].filter((e) => e.matcher === matcher);
    const label = `stack-register (${matcher})`;
    if (list.length === 0) add('hook-missing', label, `hook missing: ${label} is not in hooks.PreToolUse`);
    else if (list.length > 1) add('hook-duplicated', label, `hook duplicated: ${label} appears ${list.length} times in hooks.PreToolUse`);
    else if (!list[0].exact) add('hook-differs', label, `hook differs: the ${label} entry is not what install writes (path or timeout)`);
  }
  for (const e of found['stack-register']) {
    if (!STACK_REGISTER_MATCHERS.includes(e.matcher)) add('hook-differs', 'stack-register', `hook differs: a stack-register entry has matcher ${JSON.stringify(e.matcher ?? null)}, which install does not write`);
  }
  for (const r of found.retired) {
    const label = r.script === 'stack-register' ? `stack-register (${r.matcher})` : r.script;
    add('hook-retired', label, `hook retired: ${label} (hooks.${r.event}) is from an older install; update removes it`);
  }
  for (const u of found.unknown) add('hook-unknown', null, `unrecognised hook entry in the pipeline hooks dir: ${JSON.stringify(u.handler)}`);

  const allow = Array.isArray(settings.permissions?.allow) ? settings.permissions.allow : [];
  for (const entry of ourAllowEntries(home)) {
    if (!allow.includes(entry)) add('allow-missing', entry, `allow entry missing: ${entry}`);
  }

  if (drift.length === before) {
    let merged = null;
    try { merged = mergeSettings(settings, { home, skipFileGuard: !expectGuardFiles }); } catch { /* shape problems surface at install */ }
    // Only PreToolUse is order-sensitive (guard-files must run last).
    if (merged && !isDeepStrictEqual(merged.hooks?.PreToolUse, settings.hooks?.PreToolUse)) {
      add('hook-order', 'settings.json', 'hook order: our hook entries are not the last PreToolUse entries (guard-files must be last); reinstall fixes it');
    }
  }
  return drift;
}

// ---------------------------------------------------------------------------------------------------------
// The versioned layout (#1525)
// Why: the versioned install layout. Each install puts the whole pipeline unit into <home>/pipeline-versions/<id>/ and <home>/pipeline is a link to the
// current one (a symlink; a directory junction on Windows). Node resolves the real path of a main module and of every import, so a process that started through the
// link keeps loading ITS version after the link moves, and an update no longer has to wait for running commands and detached jobs to end. This section knows the layout:
// which kind of thing <home>/pipeline is, the link switch, the retired-folder marker and the cleanup of old folders.
//   layout kinds: 'missing' (nothing there), 'dir' (the old layout: a real directory, what every install made before this), 'ours' (a link into pipeline-versions/<id>), 'foreign'
//   (any other link, one that cannot be resolved, or one beside a pipeline-versions/ that is itself a link: the owner's, never followed as ours).

export { VERSIONS_DIR };
export const RETIRED_MARK = '.retired';
export const RETIRED_QUIET_MS = 60 * 60 * 1000; // a retired folder goes after this when nothing is running ...
export const RETIRED_MAX_MS = 3 * 24 * 60 * 60 * 1000; // ... and after this whatever is running (a scan that cannot say counts as running)
const FOLDER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export const versionsRoot = (home) => path.join(home, VERSIONS_DIR);
export const pipelineLink = (home) => path.join(home, 'pipeline');

// { kind: 'missing' | 'dir' | 'ours' | 'foreign', dir? }; `dir` (ours only) = the real path of the current version folder.
export function pipelineLayout(home) {
  const link = pipelineLink(home);
  let st;
  try { st = fs.lstatSync(link); } catch { return { kind: 'missing' }; }
  if (!st.isSymbolicLink()) return { kind: 'dir' };
  let real;
  try { real = fs.realpathSync.native(link); } catch { return { kind: 'foreign' }; }
  // pipeline-versions/ must be a real directory of this home: a link there (a shared root, a dotfiles manager) leads into someone else's folders, which nothing here may write or remove.
  try { if (!fs.lstatSync(versionsRoot(home)).isDirectory()) return { kind: 'foreign' }; } catch { return { kind: 'foreign' }; }
  const root = canonicalPath(versionsRoot(home));
  const parent = path.dirname(real);
  return samePath(parent, root) && FOLDER_NAME.test(path.basename(real)) ? { kind: 'ours', dir: real } : { kind: 'foreign' };
}

// Creates <home>/pipeline-versions/<name>'s link in place of <home>/pipeline: the switch. POSIX: a temp link beside it renamed over it (atomic: a reader sees the old
// or the new one, never neither). Windows: a directory junction (no privilege needed), which cannot be renamed over, so the old link is removed first (the same short
// gap the old swap had; when the new junction cannot be made the old one is put back, so the stable path never stays empty). The caller moves a real directory (or a
// foreign link) out of the way before; `rename` is the installer's retrying rename, `symlink` a test seam.
export function switchLink(home, versionDir, { rename = fs.renameSync, platform = process.platform, symlink = fs.symlinkSync } = {}) {
  const link = pipelineLink(home);
  const target = path.resolve(versionDir);
  if (platform === 'win32') {
    let previous = null;
    try { previous = fs.readlinkSync(link); } catch { /* nothing there, or not a link */ }
    try { fs.unlinkSync(link); } catch (err) { if (err?.code !== 'ENOENT') { try { fs.rmdirSync(link); } catch { /* the symlink below reports it */ } } }
    try {
      symlink(target, link, 'junction');
    } catch (err) {
      if (previous) { try { symlink(previous, link, 'junction'); } catch { /* the original error is the one that matters */ } }
      throw err;
    }
    return;
  }
  const tmp = path.join(home, `.pipeline-link-${process.pid}`);
  fs.rmSync(tmp, { force: true });
  symlink(target, tmp, 'dir');
  try { rename(tmp, link); } catch (err) { fs.rmSync(tmp, { force: true }); throw err; }
}

// Is `dir` (the folder a process runs from) the one <home>/pipeline is now? False once a newer install moved the link, or once a real directory (a legacy-layout restore) replaced it:
// the manifest read through <home>/pipeline then vouches for different files than the ones this process executes. Every layout compares the real locations (R5-B4).
export function isCurrentVersionDir(home, dir) {
  return samePath(canonicalPath(dir), canonicalPath(pipelineLink(home)));
}

// Writes the marker without ever writing THROUGH or replacing anything that is not a plain file: a link at that name (dangling or not: the owner's, and a way out of the folder)
// or a directory or special file is refused, and the folder is then kept (the contents check sees the same entry and refuses it too, R1-B4). A plain file there is ours (a garbled
// marker still gets its clock) and is replaced; the marker is created exclusively.
function writeRetiredMark(dir, now) {
  const mark = path.join(dir, RETIRED_MARK);
  let st = null;
  try { st = fs.lstatSync(mark); } catch { /* none yet */ }
  if (st && !st.isFile()) throw new Error(`${mark} is not a plain file`);
  if (st) fs.unlinkSync(mark);
  fs.writeFileSync(mark, `${now.toISOString()}\n`, { flag: 'wx' });
}

// The folder the previous install ran from is retired now: a marker with the time, so the cleanup knows how long ago.
export function markRetired(dir, now = new Date()) {
  try { writeRetiredMark(dir, now); } catch { /* the cleanup then judges it by its own age */ }
}

// Is the folder exactly what its own INSTALLED.json lists: no file besides the manifest and our marker that it does not list, no listed file changed or missing? A restored backup
// carries the right `folder` name too, so only its contents tell it from the folder we made; one with the owner's notes in it is never ours to remove (R5-B2).
// Returns the checked file -> sha map (what removeVersionFolder may delete, R3-B3), or null when the folder is not exactly its manifest.
function matchesOwnManifest(dir, manifest) {
  if (manifest.folder !== path.basename(dir)) return null;
  // An install always lists files: a manifest without a file list (or an empty one) is not one we wrote, so nothing it names is ours to remove (R1-B8).
  if (!manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) return null;
  const listed = new Map();
  for (const [rel, sha] of Object.entries(manifest.files)) {
    if (!safeManifestKey(rel)) return null; // a key like pipeline/../x would make the hash below read a file outside the folder (R6-B2)
    if (!rel.startsWith('pipeline/')) continue;
    listed.set(rel.slice('pipeline/'.length), sha);
  }
  if (listed.size === 0) return null;
  const dirsOnDisk = [];
  const onDisk = walkWithoutLinks(dir, dirsOnDisk);
  if (!onDisk) return null;
  const walked = onDisk.filter((r) => r !== 'INSTALLED.json' && r !== RETIRED_MARK);
  if (walked.length !== listed.size || walked.some((r) => !listed.has(r))) return null;
  // A directory with no listed file under it (an empty one the owner made) is not ours either: the remover would strip the files and only then fail on it (R3-B4).
  const listedDirs = new Set();
  for (const r of listed.keys()) for (let d = path.posix.dirname(r); d !== '.'; d = path.posix.dirname(d)) listedDirs.add(d);
  if (dirsOnDisk.some((d) => !listedDirs.has(d))) return null;
  try { return [...listed].every(([r, sha]) => hashRegularFileInside(dir, r) === sha) ? listed : null; } catch { return null; }
}

// Relative POSIX paths of every file under `dir`, or null when anything in it is not a plain file or directory (R7-B1): a symlink, a junction (to a directory or to nothing) or a special file
// is the owner's, or a way out of the folder, and the folder is then not ours to remove. Every entry is judged by lstat, never followed. No test/ or node_modules exclusion: the owner's file in
// either is still the owner's (R6-B1), and so is a file named .DS_Store: any file the manifest does not list keeps the folder (R1-B9). A directory that cannot be listed counts as not whole.
function walkWithoutLinks(dir, dirsOut = []) {
  const out = [];
  const visit = (abs, rel) => {
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return false; }
    for (const e of entries) {
      const childAbs = path.join(abs, e.name);
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      let st;
      try { st = fs.lstatSync(childAbs); } catch { return false; }
      if (st.isDirectory()) { dirsOut.push(childRel); if (!visit(childAbs, childRel)) return false; continue; }
      if (!st.isFile()) return false;
      out.push(childRel);
    }
    return true;
  };
  if (!visit(dir, '')) return null;
  return out;
}

// sha256 of the file at `rel` (POSIX, relative to `dir`), reached by lstat on every component: a link anywhere on the way, or a last component that is not a regular file, throws (R7-B2).
// A `seen` object receives the dev/ino of the last component's lstat, so the caller can tell later that it is still that file (R7-B1).
function hashRegularFileInside(dir, rel, seen) {
  const parts = rel.split('/');
  let cur = dir;
  parts.forEach((p, i) => {
    cur = path.join(cur, p);
    const st = fs.lstatSync(cur);
    if (i < parts.length - 1 ? !st.isDirectory() : !st.isFile()) throw new Error(`${cur} is not a plain ${i < parts.length - 1 ? 'directory' : 'file'}`);
    if (seen && i === parts.length - 1) { seen.dev = st.dev; seen.ino = st.ino; }
  });
  return sha256File(cur);
}

// One version folder in pipeline-versions/ that is NOT `current` (the real path of the folder the link leads to): { dir, name, retiredAt (ms), marked, intact }, or null when it is not one we made.
// Only a real directory whose INSTALLED.json records its own folder name counts (a copy of a folder, an owner's backup, records another name).
function inspectVersionFolder(root, name, current) {
  if (!FOLDER_NAME.test(name)) return null;
  const dir = path.join(root, name);
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory()) return null;
    // A copy of a version folder carries its manifest too, so the manifest must name the folder it sits in: only the installer writes `folder` (R4-B1).
    // A folder an install made before #1565 has no `folder` field, so it is never listed here: those (and the one that was current when this version was first installed) are never
    // removed automatically and have to be deleted by hand (R1-W1).
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'INSTALLED.json'), 'utf8').replace(/^\uFEFF/, ''));
    if (manifest.folder !== name) return null;
    if (samePath(canonicalPath(dir), current)) return null;
    let retiredAt = NaN;
    try { retiredAt = Date.parse(fs.readFileSync(path.join(dir, RETIRED_MARK), 'utf8').trim()); } catch { /* no marker */ }
    const marked = Number.isFinite(retiredAt);
    if (!marked) retiredAt = st.mtimeMs;
    const listed = matchesOwnManifest(dir, manifest);
    return { dir, name, retiredAt, marked, intact: listed !== null, listed, identity: { dev: st.dev, ino: st.ino } };
  } catch { return null; /* not ours, or unreadable: left alone */ }
}

// Removes a version folder WITHOUT recursion (R2-B1, R2-B3): only the files of `listed` (the file -> sha map its inspection checked, never a fresh read of the manifest, R3-B3), then INSTALLED.json and the
// marker; then the directories, deepest first, by rmdir. `identity` is the folder's dev/ino from that inspection: a folder replaced since (by a link, or by another directory with the same files) is not removed (R4-B1),
// and neither is one whose manifest does not name it (R4-B3). The folder is first moved to `<folder>.removing-<random>` by one rename and checked there, and all work happens inside that name (R5-B3); any refusal moves it back.
// A listed file is reached by lstat on every component and hashed, checked for all files before the first one goes so a refusal leaves the folder whole (R3-B1, R3-B2). Each is then renamed to a name nobody can guess
// (`<file>.removing-<random>`, so no writer is at that name, R6-B1) and an open handle on it is kept through the unlink: what the handle shows afterwards is compared with the inspected sha, and so is the folder's
// identity. Right before the unlink the file gets a second (hard-link) name, which needs no disk space (R7-B4), and the temporary name must still lead to the handle's file (R7-B2) and the handle's file must be the one lstat
// saw on the way in (R7-B1); else the temporary name is left alone. A write that landed before the unlink (an editor's save, a write through an older handle, R4-B2, R5-B4, R6-B3) or a folder swapped under the work name
// (R6-B2) is then put back by that second name, to the file's own name if that is free, else beside it; when the folder or the second name can no longer be trusted, a copy goes into the versions root instead, never through
// the work name (R7-B3). The removal stops with the folder kept. A changed file seen before the unlink goes back only into a free name (R5-B2).
// A file that is not listed makes an rmdir fail, so the folder stays and the error is the caller's warning: nothing unlisted is deleted. INSTALLED.json and the marker go last, so a folder that stays is still recognised as ours.
// Left open: a write landing after the second name is removed through a handle opened earlier (the file is deleted then, as it would be by any delete); a rename over the temporary name, or a swap of a directory above
// the file, in the instant between the last identity check and the unlink (Node has no unlink-by-handle); and, only when the folder or second name cannot be trusted, a copy in the versions root that needs free disk space.
export function removeVersionFolder(dir, listed, identity) {
  if (!(listed instanceof Map) || listed.size === 0 || !identity) throw new Error(`${dir} was not inspected`);
  const name = path.basename(dir);
  const taken = (p) => { try { fs.lstatSync(p); return true; } catch (err) { return err?.code !== 'ENOENT'; } };
  const isInspected = (at) => { const st = fs.lstatSync(at); return st.isDirectory() && st.dev === identity.dev && st.ino === identity.ino; };
  const sameFolder = (at) => {
    if (!isInspected(at)) throw new Error(`${dir} is not the folder that was inspected`);
    const manifest = JSON.parse(fs.readFileSync(path.join(at, 'INSTALLED.json'), 'utf8').replace(/^\uFEFF/, ''));
    if (manifest.folder !== name) throw new Error(`${dir} is not a version folder of ours`);
  };
  const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
  sameFolder(dir);
  const work = `${dir}.removing-${randomBytes(8).toString('hex')}`;
  if (taken(work)) throw new Error(`${work} is in the way`);
  fs.renameSync(dir, work);
  let done = false;
  try {
    sameFolder(work);
    const unchanged = (rel, sha, seen) => { if (hashRegularFileInside(work, rel, seen) !== sha) throw new Error(`${dir} holds a listed file that changed since it was checked: ${rel.slice(0, 100)}`); };
    for (const [rel, sha] of listed) unchanged(rel, sha);
    const dirs = new Set();
    for (const [rel, sha] of listed) {
      const seen = {};
      unchanged(rel, sha, seen);
      const abs = path.join(work, ...rel.split('/'));
      const aside = `${abs}.removing-${randomBytes(8).toString('hex')}`;
      const keep = `${aside}.kept`;
      if (taken(aside)) throw new Error(`${aside} is in the way`);
      fs.renameSync(abs, aside);
      const fd = fs.openSync(aside, 'r');
      try {
        // Every byte up to the end of the file: a short read must not leave the zero padding of the buffer in what is restored (R7-B5).
        const slurp = () => {
          const size = fs.fstatSync(fd).size;
          const bytes = Buffer.alloc(size);
          let got = 0;
          while (got < size) { const n = fs.readSync(fd, bytes, got, size - got, got); if (n === 0) break; got += n; }
          return bytes.subarray(0, got);
        };
        // Does `at` name the very file the handle holds (R7-B1, R7-B2)?
        const same = (at) => { try { const s = fs.lstatSync(at); const f = fs.fstatSync(fd); return s.isFile() && s.dev === f.dev && s.ino === f.ino; } catch { return false; } };
        const changed = `${dir} holds a listed file that changed since it was checked: ${rel.slice(0, 100)}`;
        const opened = fs.fstatSync(fd);
        const mode = opened.mode & 0o777;
        const putBack = () => {
          let back = true;
          try { fs.linkSync(aside, abs); } catch { back = false; } // fails when a newer save already sits at the name: that one is kept, this one stays aside
          if (back) fs.rmSync(aside, { force: true });
          return back;
        };
        // The handle's file was not the one checked on the way in (a directory above it swapped after the check, R7-B1), changed, or the folder is not ours any more.
        if (digest(slurp()) !== sha || opened.dev !== seen.dev || opened.ino !== seen.ino || !isInspected(work)) {
          const back = putBack();
          throw new Error(`${changed}${back ? '' : ` (kept as ${path.basename(aside)})`}`);
        }
        // A second name for the same file, made BEFORE the unlink: it needs no disk space, and whatever lands in the file afterwards is still reachable by it (R7-B4).
        try { fs.linkSync(aside, keep); } catch {
          const back = putBack();
          throw new Error(`${dir} could not keep a recovery name for a listed file, so it was not removed: ${rel.slice(0, 100)}${back ? '' : ` (kept as ${path.basename(aside)})`}`);
        }
        // Where an edit goes back to. Through `work` (to its own name if free, else the kept name beside it) only while `work` is still the folder and the kept name still leads to the file; otherwise
        // never through `work` (R7-B3): a copy in the versions root, under a name nobody else holds.
        const restore = (bytes) => {
          if (isInspected(work) && same(keep)) {
            try { fs.linkSync(keep, abs); fs.rmSync(keep, { force: true }); return path.basename(abs); } catch { return path.basename(keep); }
          }
          const out = path.join(path.dirname(dir), `${name}.recovered-${randomBytes(8).toString('hex')}-${path.basename(abs)}`);
          try { fs.writeFileSync(out, bytes, { flag: 'wx', mode }); } catch (err) { throw new Error(`${changed} and could not be saved (${err?.code ?? 'write failed'})`); }
          return out;
        };
        // Something other than our file now sits at the temporary name (a save landing on it, R7-B2, or a directory above swapped, R7-B1): it is not ours to delete.
        if (!same(aside)) throw new Error(`${changed} (put back as ${restore(slurp())})`);
        fs.rmSync(aside, { force: true });
        const after = slurp();
        if (digest(after) !== sha || !isInspected(work)) throw new Error(`${changed} (put back as ${restore(after)})`);
        if (same(keep)) fs.rmSync(keep, { force: true });
      } finally { fs.closeSync(fd); }
      for (let d = path.posix.dirname(rel); d !== '.'; d = path.posix.dirname(d)) dirs.add(d);
    }
    for (const d of [...dirs].sort((a, b) => b.split('/').length - a.split('/').length || byCodeUnit(b, a))) fs.rmdirSync(path.join(work, ...d.split('/')));
    const left = fs.readdirSync(work).filter((n) => n !== 'INSTALLED.json' && n !== RETIRED_MARK);
    if (left.length > 0) throw new Error(`${dir} holds a file or folder that its manifest does not list: ${left[0].slice(0, 100)}`);
    fs.rmSync(path.join(work, RETIRED_MARK), { force: true });
    fs.rmSync(path.join(work, 'INSTALLED.json'), { force: true });
    fs.rmdirSync(work);
    done = true;
  } finally {
    if (!done && !taken(dir)) { try { fs.renameSync(work, dir); } catch { /* stays under its temporary name; the error below says what happened */ } }
  }
}

// The root of pipeline-versions/ and the current folder, or null unless <home>/pipeline is our link AND pipeline-versions/ is a real directory of this home: with another
// link, a missing one (a switch in progress on Windows) or a root that leads into another home, "the current one" cannot be told from the rest.
function versionsContext(home) {
  const layout = pipelineLayout(home);
  if (layout.kind !== 'ours') return null;
  const root = versionsRoot(home);
  try { if (!fs.lstatSync(root).isDirectory()) return null; } catch { return null; }
  return { root, current: layout.dir };
}

// Every version folder that is NOT the current one: [{ dir, name, retiredAt (ms), marked, intact }]. A folder with no marker is listed with its own age
// (marked: false; cleanupVersions starts its clock). Nothing at all without a versionsContext.
export function retiredFolders(home) {
  const ctx = versionsContext(home);
  if (!ctx) return [];
  let names;
  try { names = fs.readdirSync(ctx.root); } catch { return []; }
  return names.sort().map((name) => inspectVersionFolder(ctx.root, name, ctx.current)).filter(Boolean);
}

// The same folder read again right before it is marked or removed (R1-B1, R1-B3): the first listing can be up to a live-work scan old, and in between an install may have made this
// folder current again or the owner may have put a file into it. null = not ours or not retired any more.
const lookAgain = (home, name) => {
  const ctx = versionsContext(home);
  return ctx ? inspectVersionFolder(ctx.root, name, ctx.current) : null;
};

// Removes old version folders. `scan()` answers "is anything running?": it returns the live-work entries (any entry, a scan-error included, means yes) or throws (a deadline,
// anything: no answer). Retired >= 1 hour ago goes when the scan finds nothing; retired > 3 days ago goes whatever the scan says; a folder with no marker (its retirement was
// never recorded, so its own age says nothing about how long ago it stopped being current) gets its marker now and is judged from the next run on. The scan is asked only when it can change an answer. A removal that fails is a warning. -> { removed, kept, warnings }.
export function cleanupVersions(home, { scan, now = Date.now(), remove = removeVersionFolder } = {}) {
  const result = { removed: [], kept: [], warnings: [] };
  const folders = retiredFolders(home);
  const age = (f) => now - f.retiredAt;
  let quiet = null;
  const isQuiet = () => {
    if (quiet === null) {
      try { quiet = scan ? scan().length === 0 : false; } catch { quiet = false; }
    }
    return quiet;
  };
  for (const f of folders) {
    if (!f.intact) {
      result.kept.push(f.name);
      result.warnings.push(`kept the old pipeline version ${f.dir}: it holds files that its own manifest does not list, or a listed file changed`);
      continue;
    }
    if (!f.marked) {
      try {
        const fresh = lookAgain(home, f.name);
        if (!fresh || fresh.marked || !fresh.intact) { result.kept.push(f.name); continue; }
        writeRetiredMark(f.dir, new Date(now));
        // An install can publish this very folder while the mark is being written: read the link once more and take the mark back when the folder is current now (or cannot be told) (R2-B2).
        const after = versionsContext(home);
        if (!after || samePath(canonicalPath(f.dir), after.current)) fs.rmSync(path.join(f.dir, RETIRED_MARK), { force: true });
      } catch (err) {
        result.warnings.push(`could not mark the old pipeline version ${f.dir} as retired: ${String(err?.message ?? err).split('\n')[0].slice(0, 200)}`);
      }
      result.kept.push(f.name);
      continue;
    }
    const old = age(f) > RETIRED_MAX_MS;
    const gone = old || (age(f) >= RETIRED_QUIET_MS && isQuiet());
    if (!gone) { result.kept.push(f.name); continue; }
    try {
      // The scan above can take a while: only the folder as it is NOW (still not the current one, still marked the same, still exactly what its manifest lists) is removed.
      const fresh = lookAgain(home, f.name);
      if (!fresh || !fresh.marked || !fresh.intact || fresh.retiredAt !== f.retiredAt) { result.kept.push(f.name); continue; }
      remove(f.dir, fresh.listed, fresh.identity);
      result.removed.push(f.name);
    } catch (err) {
      result.warnings.push(`could not remove the old pipeline version ${f.dir}: ${String(err?.message ?? err).split('\n')[0].slice(0, 200)}`);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------------------------------------
// Atomic-ish renames

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
export const sleepMs = (ms) => Atomics.wait(sleepBuffer, 0, 0, ms);

// Windows holds files open (antivirus, indexers) and then rename fails with EPERM/EBUSY for a moment, so
// retry there. On other platforms those codes are real errors.
export function renameWithRetry(from, to, { rename = fs.renameSync, platform = process.platform, sleep = sleepMs, attempts = 20, delayMs = 50 } = {}) {
  for (let i = 1; ; i++) {
    try { return rename(from, to); } catch (err) {
      const retryable = platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EBUSY');
      if (!retryable || i >= attempts) throw err;
      sleep(delayMs);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------
// Diagnostics

export function shellRcPaths(home, platform = process.platform) {
  const posixRc = ['.zshrc', '.bashrc', '.zprofile', '.profile', '.bash_profile'].map((f) => path.join(home, f));
  if (platform !== 'win32') return posixRc;
  const docs = [path.join(home, 'Documents'), path.join(home, 'OneDrive', 'Documents')];
  const ps = [];
  for (const d of docs) {
    for (const dir of ['PowerShell', 'WindowsPowerShell']) {
      for (const f of ['Microsoft.PowerShell_profile.ps1', 'profile.ps1']) ps.push(path.join(d, dir, f));
    }
  }
  return [...posixRc, ...ps];
}

export function scanShellFiles(files, { readFile = (f) => fs.readFileSync(f, 'utf8') } = {}) {
  const hits = [];
  for (const file of files) {
    let text;
    try { text = readFile(file); } catch { continue; }
    text.split(/\r?\n/).forEach((line, i) => {
      if (!line.includes(MODEL_VAR) || /^\s*#/.test(line)) return;
      hits.push({ file, line: i + 1, text: line.trim().slice(0, 200) });
    });
  }
  return hits;
}

function probeVersion(runFn, cmd) {
  try {
    const r = runFn(cmd, ['--version'], { timeoutMs: VERSION_TIMEOUT_MS });
    if (r.timedOut) return `timed out after ${VERSION_TIMEOUT_MS / 1000}s`;
    if (r.code !== 0) return /ENOENT|not found|not recognized/i.test(r.stderr ?? '') || r.code === 127 ? 'not found' : `failed (exit ${r.code})`;
    return (r.stdout ?? '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? 'unknown';
  } catch {
    return 'not found';
  }
}

// Never throws. runFn null skips the version probes (versions: null).
export function collectDiagnostics({ settings, env = process.env, home, platform = process.platform, runFn }) {
  const settingsValue = settings?.env?.[MODEL_VAR];
  return {
    subagentModel: {
      settingsEnv: typeof settingsValue === 'string' ? settingsValue : null,
      processEnv: env[MODEL_VAR] ? env[MODEL_VAR] : null,
      shellFiles: scanShellFiles(shellRcPaths(home, platform)),
    },
    note: SUBAGENT_NOTE,
    versions: runFn ? Object.fromEntries(['claude', 'codex', 'gh'].map((cmd) => [cmd, probeVersion(runFn, cmd)])) : null,
  };
}
