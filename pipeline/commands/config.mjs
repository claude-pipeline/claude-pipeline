// Prints the repo's validated .claude/pipeline.yml with defaults filled in, so skills read config through one
// parser (the same one CI runs) instead of re-parsing YAML themselves. Missing or invalid config is exit 2.
import path from 'node:path';
import { EXIT, parseCommandArgs } from '../lib/cli.mjs';
import { guarded, requireConfig, resolveRepo } from '../lib/cmd-common.mjs';
import { resolveCanonicalRoot } from '../lib/worktree-prune/inspect.mjs';

export const meta = {
  summary: 'load and validate .claude/pipeline.yml',
  usage: 'pipeline config [--repo DIR]   -> {ok, path, config, worktreeDir}; exit 2 when missing or invalid. worktreeDir = config.worktree_dir made absolute against the MAIN worktree (the root `pipeline worktrees` judges), null when git cannot say; a relative path resolved from inside a linked worktree would nest the new worktree in it (cp #353, #696)',
};

// The main worktree's root, the same one worktree prune judges, so cleanup sees a worktree created under it. Never fails the command.
function absoluteWorktreeDir(root, dir) {
  if (typeof dir !== 'string' || dir === '') return null;
  try {
    return path.resolve(resolveCanonicalRoot(root).root, dir);
  } catch {
    return null;
  }
}

export const run = guarded(async (argv, ctx) => {
  const { values } = parseCommandArgs(argv, { repo: { type: 'string' } }, { allowPositionals: false });
  const root = resolveRepo(values, ctx);
  const { path: configPath, config, warnings = [] } = await requireConfig(root);
  return { exitCode: EXIT.OK, output: { ok: true, path: configPath, config, worktreeDir: absoluteWorktreeDir(root, config.worktree_dir), ...(warnings.length ? { warnings } : {}) } };
});
