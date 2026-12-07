// Prints the repo's validated .claude/pipeline.yml with defaults filled in, so skills read config through one
// parser (the same one CI runs) instead of re-parsing YAML themselves. Missing or invalid config is exit 2.
import path from 'node:path';
import { EXIT, parseCommandArgs } from '../lib/cli.mjs';
import { guarded, requireConfig, resolveRepo } from '../lib/cmd-common.mjs';
import { loadRepo } from '../lib/worktree-prune/run.mjs';

export const meta = {
  summary: 'load and validate .claude/pipeline.yml',
  usage: 'pipeline config [--repo DIR]   -> {ok, path, config, worktreeDir}; exit 2 when missing or invalid. worktreeDir = the worktree_dir of the MAIN worktree (read the way `pipeline worktrees` reads it) made absolute against the MAIN worktree, null when that cannot be read; a relative path resolved from inside a linked worktree would nest the new worktree in it (cp #353, #696)',
};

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
  const { values } = parseCommandArgs(argv, { repo: { type: 'string' } }, { allowPositionals: false });
  const root = resolveRepo(values, ctx);
  const { path: configPath, config, warnings = [] } = await requireConfig(root);
  return { exitCode: EXIT.OK, output: { ok: true, path: configPath, config, worktreeDir: await absoluteWorktreeDir(root), ...(warnings.length ? { warnings } : {}) } };
});
