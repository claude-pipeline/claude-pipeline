// `pipeline owner-go`: the owner's side of click-to-approve (#261). A click on a choice dialog only counts when no hook can answer that dialog for the owner, so the hooks that run on
// AskUserQuestion are listed once by the owner (hooks/lib/dialog-hooks.mjs, plan Rev 6 B5). `dialog-hooks` reports the status and is allowed anywhere; `approve-dialog-hooks` writes the list and,
// like `pipeline update`, refuses inside Claude Code (an agent must not approve its own hooks) unless the owner's admin switch is on.
import { readSync } from 'node:fs';
import { EXIT, parseCommandArgs, UsageError } from '../lib/cli.mjs';
import { insideClaudeCode } from '../lib/owner-only.mjs';
import { APPROVE_DIALOG_HOOKS_STEP, approveDialogHooks, checkDialogHooks, dialogHooksFile, showSafe, tilde } from '../hooks/lib/dialog-hooks.mjs';

export const meta = {
  summary: 'click-to-approve: show the hooks that run on the choice dialog (dialog-hooks) or list them as approved (approve-dialog-hooks, owner only: the usage says how)',
  usage: [
    'pipeline owner-go dialog-hooks   -> {ok, reason, hookLayersSha256, handlers, offenders, approvedAt, file}',
    '  Read-only. Lists every PreToolUse / PermissionRequest hook that can match AskUserQuestion (user and project settings, managed settings, enabled plugins, skill and agent frontmatter) and',
    '  says which are trusted (installed pipeline code), approved (listed in ~/.claude/pipeline-state/owner-go/dialog-hooks.json with the same bytes) or not (unlisted, changed, unresolvable).',
    '  ok is true only when none is an offender; a click on a choice dialog counts as your approval only then, otherwise the typed words are needed.',
    'pipeline owner-go approve-dialog-hooks   -> {ok, file, hooks, kept, approvedAt}',
    '  Writes ~/.claude/pipeline-state/owner-go/dialog-hooks.json from the hooks installed now (command, script path, sha256 of the script). Refuses (nothing written) when a hook command is not',
    '  one script (sh -c, npx, inline code, pipes) or a settings / plugin / skill file cannot be read. Run it again after you change one of those hooks. Hooks an earlier approval listed from another project folder stay listed while that folder still declares them with the same bytes, a plugin only that folder enables included (each entry records its layer, source file and, for such a plugin, the enabling folder); the rest is rebuilt each time.',
    '  Shows the hooks it would list and writes only after you type `approve` at a terminal (no terminal, an empty answer or anything else writes nothing).',
    '  Refuses inside Claude Code (a terminal opened from VS Code or Claude counts as inside: double-click ~/.claude/pipeline/bin/approve-dialog-hooks.command instead) unless the owner launched Claude Code with the admin switch.',
  ].join('\n'),
};

// One typed line from the terminal, or null (stdin is not a terminal, the window closed, nothing typed before the end of input). A launch nobody sits at therefore answers nothing.
function readTypedLine() {
  if (!process.stdin.isTTY) return null;
  const byte = Buffer.alloc(1);
  let line = '';
  while (line.length < 200) {
    let n;
    try { n = readSync(0, byte, 0, 1, null); } catch (err) { if (err?.code === 'EAGAIN') continue; return null; }
    if (n === 0) return null;
    const c = String.fromCharCode(byte[0]);
    if (c === '\n') return line;
    if (c !== '\r') line += c;
  }
  return null;
}

// One hook as the owner sees it: the script and its digest, then the command and the arguments that will run (hidden characters spelled out).
const hookLines = (h) => `  ${showSafe(h.scriptPath)}  ${h.sha256.slice(0, 12)}\n      command: ${showSafe(h.command)}\n      args: ${JSON.stringify((h.args ?? []).map(showSafe))}`;

// #1219: show what would be listed and take the owner's typed `approve` (ctx.confirmAnswer(hooks) is the test seam: it returns the typed text). Only that exact word counts.
function confirmFromOwner(ctx) {
  return (hooks, kept = []) => {
    process.stderr.write(hooks.length === 0 ? `No dialog hooks need approval from here${kept.length === 0 ? ': the list will be empty' : ''}.\n` : `These dialog hooks would be listed as approved:\n${hooks.map(hookLines).join('\n')}\n`);
    // #1223: approvals made from other project folders stay listed (their files must still exist); shown here so the owner sees what the list keeps
    if (kept.length > 0) process.stderr.write(`Still listed from other project folders:\n${kept.map((h) => `${hookLines(h)}\n      from: ${showSafe(tilde(h.source, ctx.home))}${typeof h.enabledIn === 'string' ? `\n      enabled in: ${showSafe(tilde(h.enabledIn, ctx.home))}` : ''}`).join('\n')}\n`);
    process.stderr.write('Only your account-wide hooks are listed when this runs from the home folder; a hook that lives in a project folder is approved by running this command from that folder. Approvals you made from other project folders are kept.\n');
    process.stderr.write('Type approve and press Enter to list them (anything else cancels): ');
    const typed = ctx.confirmAnswer ? ctx.confirmAnswer(hooks) : readTypedLine();
    process.stderr.write('\n');
    return typeof typed === 'string' && typed.trim() === 'approve';
  };
}

export async function run(argv, ctx = {}) {
  const env = ctx.env ?? process.env;
  const { positionals } = parseCommandArgs(argv, {}, { allowPositionals: true });
  const [sub, ...extra] = positionals;
  if (extra.length > 0) throw new UsageError(`unexpected argument: ${extra[0]}`);
  const home = ctx.home;
  const cwd = ctx.cwd ?? process.cwd();
  const managed = ctx.managedPaths ? { managedPaths: ctx.managedPaths } : {};

  if (sub === 'dialog-hooks') {
    const r = checkDialogHooks({ home, cwd, projectDirs: [process.env.CLAUDE_PROJECT_DIR], ...managed });
    return {
      exitCode: r.ok ? EXIT.OK : EXIT.FAILED,
      output: { ok: r.ok, reason: r.reason, hookLayersSha256: r.hookLayersSha256, handlers: r.handlers, offenders: r.offenders, approvedAt: r.approvedAt, file: dialogHooksFile(home) },
    };
  }

  if (sub === 'approve-dialog-hooks') {
    const inside = insideClaudeCode(env, ctx);
    if (inside) {
      const message = `pipeline owner-go approve-dialog-hooks refuses to run inside a Claude Code session (${inside}): it decides which hooks may sit on the approval dialog. A terminal opened from VS Code or from Claude counts as inside Claude Code too, so it refuses there. Instead: ${APPROVE_DIALOG_HOOKS_STEP}.`;
      process.stderr.write(`${message}\n`);
      return { exitCode: EXIT.USAGE, output: { ok: false, error: 'refused', message } };
    }
    const r = approveDialogHooks({ home, cwd, projectDirs: [process.env.CLAUDE_PROJECT_DIR], now: ctx.now, env, ctx, confirm: confirmFromOwner(ctx), ...managed });
    if (r.declined) {
      process.stderr.write('not approved: nothing was typed or the answer was not `approve`; nothing was written\n');
      return { exitCode: EXIT.FAILED, output: { ok: false, error: 'not-confirmed', message: r.reason } };
    }
    if (!r.ok) {
      process.stderr.write(`not approved: ${r.reason}\n`);
      return { exitCode: EXIT.FAILED, output: { ok: false, error: 'not-approved', message: r.reason, offenders: r.offenders } };
    }
    process.stderr.write(r.hooks.length === 0 ? `recorded: no dialog hooks need approval (${r.file})\n` : `recorded ${r.hooks.length} dialog hook(s) in ${r.file}:\n${r.hooks.map(hookLines).join('\n')}\n`);
    return { exitCode: EXIT.OK, output: { ok: true, file: r.file, hooks: r.hooks, kept: r.kept, approvedAt: r.approvedAt } };
  }

  throw new UsageError('give a subcommand: dialog-hooks | approve-dialog-hooks');
}
