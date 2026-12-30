#!/usr/bin/env node
// Entry point for every deterministic pipeline decision. Subcommands live one per file in
// ../commands/<name>.mjs and export `meta` ({summary, usage}) and `run(argv, ctx)`.
// Loading by file name lets commands be added without touching this dispatcher.
import { readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { emit, errorResult, EXIT, helpText } from '../lib/cli.mjs';
import { samePath, sameSpelling } from '../lib/paths.mjs';
import { holdReviewLease, isLeasedCommand, readInstalledStamp, releaseHeldLease, settleReviewLease } from '../lib/review-lease-wiring.mjs';

const commandsDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'commands');

function listCommands() {
  return readdirSync(commandsDir)
    .filter((f) => f.endsWith('.mjs'))
    .map((f) => f.slice(0, -4))
    .sort();
}

// Every command and its one-line summary, read from the modules themselves (a new file in commands/ shows up here
// without touching this dispatcher). Text goes to stderr for people, `summaries` into the JSON for scripts.
async function catalogue() {
  const summaries = {};
  for (const name of listCommands()) {
    const mod = await import(pathToFileURL(join(commandsDir, `${name}.mjs`)).href);
    summaries[name] = mod.meta?.summary ?? '';
  }
  return summaries;
}

function usageText(summaries) {
  const lines = ['usage: pipeline <command> [options]', '       pipeline <command> --help   (usage of one command)', '', 'commands:'];
  for (const [name, summary] of Object.entries(summaries)) lines.push(`  ${name.padEnd(16)} ${summary}`);
  return lines.join('\n');
}

// `ctx.stdout` and `ctx.installedStamp` (a () => string | null | Promise of it) are in-process seams of the tests; `ctx.leaseOpts` goes to the lease library.
export async function main(argv = process.argv.slice(2), ctx = {}) {
  const out = { stdout: ctx.stdout ?? process.stdout };
  const [name, ...rest] = argv;
  if (!name || name === '--help' || name === '-h' || name === 'help') {
    const summaries = await catalogue();
    process.stderr.write(usageText(summaries) + '\n');
    return emit({ exitCode: name ? EXIT.OK : EXIT.USAGE, output: { ok: !!name, commands: listCommands(), summaries } }, out);
  }
  if (!/^[a-z][a-z0-9-]*$/.test(name) || !listCommands().includes(name)) {
    const summaries = await catalogue();
    process.stderr.write(usageText(summaries) + '\n');
    return emit({ exitCode: EXIT.USAGE, output: { ok: false, error: 'usage', message: `unknown command: ${name}`, commands: listCommands(), summaries } }, out);
  }
  // The installed identity BEFORE the command module is imported (installed copy only; a checkout reads null): an update that swaps files between this read and
  // the lease below means the module graph about to load may not match the install the lease protects (plan R4-5 ii). Leased commands only.
  const readStamp = ctx.installedStamp ?? readInstalledStamp;
  const stampBefore = isLeasedCommand(name) ? await readStamp() : null;
  const mod = await import(pathToFileURL(join(commandsDir, `${name}.mjs`)).href);
  // Only flags BEFORE a `--` ask for help: after it come a command's own arguments (`job start x -- ls -h`), and
  // answering those with usage + exit 0 would look like a job that started.
  const own = rest.includes('--') ? rest.slice(0, rest.indexOf('--')) : rest;
  const help = own.findIndex((a) => a === '--help' || a === '-h');
  if (help !== -1) {
    const usage = helpText(name, mod.meta?.usage ?? name, own[help + 1] === 'full' ? 'full' : own[0]);
    // Once: the JSON carries it. The plain text is for a person at a terminal; a captured run would read it twice.
    if (process.stderr.isTTY) process.stderr.write(`${usage}\n`);
    return emit({ exitCode: EXIT.OK, output: { ok: true, usage } }, out);
  }
  let lease = { held: null };
  let result;
  try {
    const runCtx = { cwd: process.cwd(), env: process.env, ...ctx };
    // The review lease (lib/review-lease-wiring.mjs): taken HERE, before the command, so admission is never waited for while the command holds
    // its per-PR state lock or the floor lock. A command that cannot get its lease does not run.
    lease = await holdReviewLease(name, rest, runCtx);
    if (lease.failure) return emit(lease.failure, out);
    if (lease.held && (await readStamp()) !== stampBefore) {
      await releaseHeldLease(lease.held, runCtx);
      return emit({ exitCode: EXIT.USAGE, output: { ok: false, error: 'updated-while-starting', message: 'the pipeline was updated while this command started; nothing was changed; retry' } }, out);
    }
    result = await mod.run(rest, runCtx);
    await settleReviewLease(name, result, lease.held, runCtx);
    return emit(result, out);
  } catch (err) {
    return emit(errorResult(err), out);
  } finally {
    // A command that threw (or any path that skipped the settle above) closes its lease here too; a second settle is a no-op.
    await settleReviewLease(name, result, lease.held, { env: ctx.env ?? process.env }).catch(() => {});
  }
}

// <versions>/<id>/bin/pipeline.mjs -> <versions> (the versioned install layout, #1525); null for any other file.
const versionsFolderOf = (file) => {
  const idDir = dirname(dirname(file));
  return basename(file) === 'pipeline.mjs' && basename(dirname(file)) === 'bin' && basename(dirname(idDir)) === 'pipeline-versions' ? dirname(idDir) : null;
};

// Node realpaths import.meta.url but not argv[1], so compare real paths (a symlinked account config folder, macOS /tmp). argv[1] is resolved again HERE: if an update moved the
// <home>/pipeline link after this process started, it names the NEXT version's copy of this very file while import.meta.url names the one running, which is still this command.
function isMain() {
  try {
    if (!process.argv[1]) return false;
    const entry = realpathSync(process.argv[1]);
    const mine = realpathSync(fileURLToPath(import.meta.url));
    if (entry === mine) return true;
    const versions = versionsFolderOf(entry);
    return versions !== null && versions === versionsFolderOf(mine);
  } catch {
    if (!process.argv[1]) return false;
    if (import.meta.url === pathToFileURL(process.argv[1]).href) return true;
    // The Windows junction gap (the old link removed, the new not made yet): argv[1] is the stable <home>/pipeline/bin/pipeline.mjs, import.meta.url the version folder this file
    // runs from, which sits in the versions folder beside that link.
    const versions = versionsFolderOf(fileURLToPath(import.meta.url));
    if (versions === null) return false;
    // The home part of argv[1] (above pipeline/bin/) still exists in the gap: realpath it, so a home reached through an alias (a symlinked account folder) matches the real one.
    const entry = resolve(process.argv[1]);
    const home = dirname(dirname(dirname(entry)));
    // Windows spells the same junction in either case (Pipeline\bin\pipeline.mjs): compare the way the other path checks do, not byte for byte (R4-B4).
    if (!sameSpelling(entry, join(home, 'pipeline', 'bin', 'pipeline.mjs'))) return false;
    let realHome = home;
    try { realHome = realpathSync(home); } catch { /* keep the path as given */ }
    return samePath(realHome, dirname(versions));
  }
}

if (isMain()) {
  main().then((code) => { process.exitCode = code; });
}
