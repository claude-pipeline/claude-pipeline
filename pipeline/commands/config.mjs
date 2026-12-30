// Prints the repo's validated .claude/pipeline.yml with defaults filled in, so skills read config through one
// parser (the same one CI runs) instead of re-parsing YAML themselves. Missing or invalid config is exit 2.
import path from 'node:path';
import { EXIT, UsageError, parseCommandArgs } from '../lib/cli.mjs';
import { guarded, requireConfig, resolveRepo } from '../lib/cmd-common.mjs';
import { loadRepo } from '../lib/worktree-prune/run.mjs';

export const meta = {
  summary: 'load and validate .claude/pipeline.yml',
  usage: [
    'pipeline config [--repo DIR]   -> {ok, path, config, worktreeDir}; exit 2 when missing or invalid. worktreeDir = the worktree_dir of the MAIN worktree (read the way `pipeline worktrees` reads it) made absolute against the MAIN worktree, null when that cannot be read; a relative path resolved from inside a linked worktree would nest the new worktree in it (cp #353, #696)',
    'pipeline config --keys a.b,c [--repo DIR]   -> {ok, path, worktreeDir, values: {"a.b": …}, warnings?}: only the named dotted keys, after defaults (null is a value); exit 2 usage for a key the config does not have',
  ].join('\n'),
};

// The values of the dotted `keys` in the validated config: a skill that needs six settings does not read the whole file.
function pick(config, keys) {
  return Object.fromEntries(keys.split(',').map((key) => {
    let value = config;
    for (const part of key.split('.')) {
      if (value === null || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, part)) throw new UsageError(`no such config key: ${key || '(empty)'}`);
      value = value[part];
    }
    return [key, value];
  }));
}

// The directory prune and keep judge: the MAIN worktree's root with the MAIN worktree's worktree_dir (loadRepo, the same
// source they use, incl. its default-branch fallback), so a worktree created under it is seen by cleanup. Never fails the command.
async function absoluteWorktreeDir(root) {
  try {
    const repo = await loadRepo({ repo: root }, {});
    return path.resolve(repo.root, repo.worktreeDir);
  } catch {
    return null;
  }
}

export const run = guarded(async (argv, ctx) => {
  const { values } = parseCommandArgs(argv, { repo: { type: 'string' }, keys: { type: 'string' } }, { allowPositionals: false });
  const root = resolveRepo(values, ctx);
  const { path: configPath, config, warnings = [] } = await requireConfig(root);
  const shown = values.keys === undefined ? { config } : { values: pick(config, values.keys) };
  return { exitCode: EXIT.OK, output: { ok: true, path: configPath, ...shown, worktreeDir: await absoluteWorktreeDir(root), ...(warnings.length ? { warnings } : {}) } };
});
