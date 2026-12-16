// Copies the CI-side pipeline code into a project (<repo>/scripts/pipeline/) so the project's own CI runs
// without the global install, and `--check` proves the project copy is still byte-identical to this checkout.
// Why byte-for-byte: CI executes the project copy as its trust anchor, so any divergence (an edit, a stale copy) must be
// visible as drift rather than silently becoming the new rules.
// Source paths are relative to this file only (<commandsDir>/../lib etc.), so the same code works from the git
// checkout (pipeline/ is a child of the repo root) and from the installed copy under ~/.claude/pipeline/.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT, UsageError, parseCommandArgs, requireOption } from '../lib/cli.mjs';
import { checkoutIdentity, formatStamp, installedIdentity, parseStamp } from '../lib/identity.mjs';
import { isAncestor } from '../lib/git.mjs';
import { isCurrentVersionDir } from '../lib/installer.mjs';
import { repoRoot } from '../lib/repo.mjs';
import { claudeHomeOf } from '../lib/seams.mjs';

export const meta = {
  summary: 'copy the CI-side scripts into a project (scripts/pipeline/); --check reports drift',
  usage: 'pipeline vendor --repo DIR [--check]',
};

const LIBS = ['proc', 'shell-words', 'seams', 'paths', 'yaml', 'codex-model-id', 'config', 'glob', 'diff', 'git', 'hardstops', 'risk', 'integrity', 'locks', 'guard-provenance', 'review-marker', 'resolution', 'doc-paths', 'queue-members', 'workflow-contexts'];
const ENTRIES = ['ci-guard', 'ci-guards-run', 'queue-guards-run', 'smoke', 'supabase-local', 'workflow-contexts'];
// Entries an earlier vendor copied and this one no longer does. A leftover scripts/pipeline/<name>.mjs is removed by vendor (that
// exact file only) and is drift for --check.
const RETIRED_ENTRIES = ['stop-verify'];
const DEST = ['scripts', 'pipeline'];
const VERSION_FILE = 'VERSION';

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const posix = (...parts) => parts.join('/');

// Everything that depends on where this file lives, in one place.
function layout() {
  const commandsDir = dirname(fileURLToPath(import.meta.url));
  const pipelineDir = resolve(commandsDir, '..');
  const versionDir = [resolve(commandsDir, '..', '..'), pipelineDir].find((d) => existsSync(join(d, VERSION_FILE))) ?? null;
  return {
    libDir: join(pipelineDir, 'lib'),
    templatesDir: join(pipelineDir, 'templates', 'scripts', 'pipeline'),
    vendorDir: join(pipelineDir, 'vendor'),
    pipelineDir,
    versionDir,
  };
}

// The identity stamped into scripts/pipeline/VERSION comes from where vendor runs (lib/identity.mjs): an installed
// copy is hashed against its own INSTALLED.json, a checkout is compared with HEAD and the local origin/main over
// exactly the files vendor copies. A label that cannot be proven carries .modified / .incomplete / .unverified or
// +unknown instead of passing for a clean build. Returns { base, stamp }.
function vendorIdentity({ versionDir, pipelineDir }, items) {
  if (existsSync(join(pipelineDir, 'INSTALLED.json'))) {
    const home = claudeHomeOf(pipelineDir);
    // The link may have moved to a newer install since this process started: its manifest then says nothing about the files vendor copies from here (R2-B6).
    // Checked again after the read: an update between the check and the read (the identity opens files through the link) would stamp the newer install on these files (R4-B2).
    const read = isCurrentVersionDir(home, pipelineDir) ? installedIdentity(home) : null;
    const id = read && isCurrentVersionDir(home, pipelineDir) ? read : null;
    if (id) return { base: id.base, stamp: id.stamp };
    let base = 'unknown';
    try { base = readFileSync(join(pipelineDir, VERSION_FILE), 'utf8').trim() || 'unknown'; } catch { /* unknown */ }
    return { base, stamp: formatStamp(base, null, ['unverified']) };
  }
  if (!versionDir) return { base: 'unknown', stamp: formatStamp('unknown', null, ['unverified']) };
  const id = checkoutIdentity(versionDir, items.map((i) => i.src));
  return { base: id.base, stamp: id.stamp };
}

// [{ rel (inside scripts/pipeline), src }] for every copied file; VERSION is generated, so it is not in the list.
function manifest(l) {
  return [
    ...ENTRIES.map((n) => ({ rel: `${n}.mjs`, src: join(l.templatesDir, `${n}.mjs`) })),
    ...LIBS.map((n) => ({ rel: posix('lib', `${n}.mjs`), src: join(l.libDir, `${n}.mjs`) })),
    { rel: posix('vendor', 'js-yaml.mjs'), src: join(l.vendorDir, 'js-yaml.mjs') },
  ];
}

const repoRel = (rel) => posix(...DEST, rel);

// Project settings files that may still run the removed Stop hook. Warn only: the project's settings are never edited here.
const SETTINGS_FILES = ['settings.json', 'settings.local.json'];
function stopVerifyWarnings(root) {
  const out = [];
  for (const name of SETTINGS_FILES) {
    try {
      const settings = JSON.parse(readFileSync(join(root, '.claude', name), 'utf8'));
      if (!JSON.stringify(settings?.hooks?.Stop ?? null).includes('stop-verify')) continue;
      out.push(`.claude/${name} still has a hook that runs scripts/pipeline/stop-verify.mjs, which vendor removes (the Stop hook is retired): remove that Stop hook entry from .claude/${name}, or every stop will try to run a missing file`);
    } catch { /* missing, unreadable or not JSON: nothing to say */ }
  }
  return out;
}
// The vendored workflow-context check protects a project only when its CI runs it. Warn (never drift, never an exit code) when no
// file directly under .github/workflows names it; a missing or unreadable directory counts as "no file".
const WIRING = 'scripts/pipeline/workflow-contexts.mjs';
function workflowWiringWarnings(root) {
  const dir = join(root, '.github', 'workflows');
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!e.isFile() || !/\.ya?ml$/.test(e.name)) continue;
      try { if (readFileSync(join(dir, e.name), 'utf8').includes(WIRING)) return []; } catch { /* unreadable file: keep looking */ }
    }
  } catch { /* missing or unreadable directory: nothing wires it */ }
  return [`workflow-contexts-unwired: no file in .github/workflows runs \`node ${WIRING}\`, so nothing stops a PR from adding a workflow GitHub rejects as a whole (a context not allowed at its key, e.g. runner.temp in a job-level env). Add that step to the workflow that runs on every PR and is a required check (the Verify template already has it)`];
}
// The retired entries still lying in <repo>/scripts/pipeline (a file or a symlink; a directory under that name is not ours).
function retiredFiles(target) {
  const found = [];
  for (const n of RETIRED_ENTRIES) {
    const dest = join(target, `${n}.mjs`);
    let st;
    try { st = lstatSync(dest); } catch { continue; }
    if (st.isFile() || st.isSymbolicLink()) found.push({ rel: `${n}.mjs`, dest });
  }
  return found;
}

// The first commit of claude-pipeline/claude-pipeline: a repo has it only by sharing this history, so a consumer cannot be taken for the source by accident, not against an author who builds the history.
export const PIPELINE_ROOT_COMMIT = '61e18721be44051841670c4d103ad30d742e2f54';

// True when `root` is the pipeline source repo itself: the pipeline's root commit is an ancestor of its HEAD (having the object in some ref proves nothing). Any error (not a git repo, a shallow clone without it) is false, the safe direction: the normal drift check runs.
// `rootCommit` is a parameter only so a test can use a fixture repo's own root (CI checks out at depth 1, where the real one is absent).
export function isPipelineSource(root, rootCommit = PIPELINE_ROOT_COMMIT) {
  try {
    return isAncestor(rootCommit, 'HEAD', { cwd: root });
  } catch {
    return false;
  }
}

// Content drift of a project's scripts/pipeline/ from the code this pipeline would vendor: [{ file, reason }] for every
// file that is missing, whose bytes differ, or that is a retired entry still lying there (empty = identical). Only bytes
// count: the VERSION stamp's +sha moves with every pipeline commit and says nothing about the copied code. Takes the repo
// root from the caller and runs no git.
export function vendorDrift(root, items = manifest(layout())) {
  const target = join(root, ...DEST);
  const drift = [];
  for (const it of items) {
    const dest = join(target, it.rel);
    if (!existsSync(dest)) drift.push({ file: repoRel(it.rel), reason: 'missing' });
    else if (sha256(dest) !== sha256(it.src)) drift.push({ file: repoRel(it.rel), reason: 'differs' });
  }
  for (const f of retiredFiles(target)) drift.push({ file: repoRel(f.rel), reason: 'retired' });
  return drift;
}

// Why a project's VERSION stamp proves nothing about the vendored code, or null when it is a clean, sha-bearing one.
function stampWarning(text) {
  const p = parseStamp(text);
  if (!p) return `${repoRel(VERSION_FILE)} (${JSON.stringify(text)}) is not a version stamp`;
  const problems = [];
  if (!p.sha) problems.push('no source sha');
  for (const f of p.flags) if (['unverified', 'modified', 'incomplete'].includes(f)) problems.push(`.${f}`);
  if (problems.length === 0) return null;
  return `${repoRel(VERSION_FILE)} is stamped ${text} (${problems.join(', ')}): it does not prove which pipeline commit these files came from; run \`pipeline vendor\` from a clean, published checkout or install to restamp`;
}

// What a project's .gitattributes must say so that vendored bytes survive a checkout: with Git for Windows' default
// autocrlf=true every vendored .mjs would be rewritten to CRLF and `vendor --check` (a byte comparison) would report
// drift; the POSIX shim must stay LF or `sh` chokes on it.
const ATTRIBUTES = ['scripts/pipeline/** -text', 'scripts/verify text eol=lf'];
const ATTRIBUTES_NOTE = '# claude-pipeline: vendored scripts are byte-exact (vendor --check); the POSIX shim must keep LF endings';
const attributeLines = (text) => new Set(text.split(/\r?\n/).map((l) => l.trim().replace(/\s+/g, ' ')).filter(Boolean));

// Appends whichever ATTRIBUTES lines are missing (idempotent: a second run changes nothing). Returns what it added.
function ensureAttributes(root) {
  const file = join(root, '.gitattributes');
  const have = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const present = attributeLines(have);
  const missing = ATTRIBUTES.filter((l) => !present.has(l));
  if (missing.length === 0) return [];
  const eol = have.includes('\r\n') ? '\r\n' : '\n';
  const head = have === '' || have.endsWith('\n') ? '' : eol;
  const note = present.has(ATTRIBUTES_NOTE) ? [] : [ATTRIBUTES_NOTE];
  writeFileSync(file, `${have}${head}${[...note, ...missing].join(eol)}${eol}`);
  return missing;
}

export async function run(argv) {
  const { values } = parseCommandArgs(argv, { repo: { type: 'string' }, check: { type: 'boolean' } }, { allowPositionals: false });
  const dir = requireOption(values, 'repo');
  let root;
  try {
    root = repoRoot(resolve(dir));
  } catch {
    throw new UsageError(`not a git repository: ${dir}`);
  }
  const l = layout();
  const items = manifest(l);
  for (const it of items) {
    if (!existsSync(it.src)) throw new Error(`pipeline source file is missing: ${it.src}`);
  }
  const target = join(root, ...DEST);
  const { base, stamp: version } = vendorIdentity(l, items);
  const allFiles = [...items.map((i) => repoRel(i.rel)), repoRel(VERSION_FILE)];

  if (values.check) {
    // #550: the pipeline's own source repo is not a consumer, so there is nothing to compare there: ci.guard_checks is false, scripts/pipeline/ is absent AND the repo's history contains the pipeline's root commit.
    // guard_checks alone proves nothing (it only governs the required guard statuses; a consumer still runs workflow-contexts, supabase-local, smoke and queue-guards-run), and an absent scripts/pipeline/ alone is a deleted bundle, which stays drift.
    // A config that is missing or invalid does not skip.
    // (Imported here, not at the top: plain vendor, which an edited install must still run, does not load the config module.)
    const { loadConfig } = await import('../lib/config.mjs');
    const loaded = await loadConfig(root);
    if (loaded.ok && loaded.config.ci.guard_checks === false && !existsSync(target) && isPipelineSource(root)) {
      return { exitCode: EXIT.OK, output: { ok: true, skipped: 'ci.guard_checks is false, there is no scripts/pipeline/ and this repo descends from the pipeline\'s root commit: it is the pipeline source repo, not a consumer, so there is nothing to compare' } };
    }
    const drift = vendorDrift(root, items);
    // The +sha moves with every pipeline commit and says nothing about the copied code, so only the base version counts.
    const vfile = join(target, VERSION_FILE);
    if (!existsSync(vfile)) drift.push({ file: repoRel(VERSION_FILE), reason: 'missing' });
    else {
      const have = readFileSync(vfile, 'utf8').trim().split('+')[0];
      if (have !== base) drift.push({ file: repoRel(VERSION_FILE), reason: `version ${have} != pipeline ${base}` });
    }
    const stopWarnings = [...stopVerifyWarnings(root), ...workflowWiringWarnings(root)];
    if (drift.length > 0) return { exitCode: EXIT.FAILED, output: { ok: false, drift, ...(stopWarnings.length ? { warnings: stopWarnings } : {}) } };
    const gaFile = join(root, '.gitattributes');
    const present = attributeLines(existsSync(gaFile) ? readFileSync(gaFile, 'utf8') : '');
    const unpinned = ATTRIBUTES.filter((l) => !present.has(l));
    const stamp = readFileSync(vfile, 'utf8').trim();
    const warnings = [
      ...stopWarnings,
      ...(unpinned.length ? [`.gitattributes lacks ${unpinned.map((l) => JSON.stringify(l)).join(', ')}: with autocrlf a Windows checkout rewrites the vendored files and this check reports drift; run \`pipeline vendor\` to add it`] : []),
      ...[stampWarning(stamp)].filter(Boolean),
    ];
    return { exitCode: EXIT.OK, output: { ok: true, files: allFiles, version: stamp, ...(warnings.length ? { warnings } : {}) } };
  }

  for (const it of items) {
    const dest = join(target, it.rel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(it.src, dest);
  }
  // Only the named retired files, nothing else in the project.
  const removed = retiredFiles(target).map((f) => { unlinkSync(f.dest); return repoRel(f.rel); });
  writeFileSync(join(target, VERSION_FILE), `${version}\n`);
  const attributesAdded = ensureAttributes(root);
  const warnings = [...stopVerifyWarnings(root), ...workflowWiringWarnings(root)];
  return { exitCode: EXIT.OK, output: { ok: true, files: allFiles, version, gitattributes: attributesAdded, removed, ...(warnings.length ? { warnings } : {}) } };
}

