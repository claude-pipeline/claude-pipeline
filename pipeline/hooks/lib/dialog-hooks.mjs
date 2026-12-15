// #261 (click-to-approve, PR A), plan Rev 6 B5: which hooks could still answer or alter the AskUserQuestion dialog.
// A click only counts when the answer came from a human (owner-go-click.mjs reads the transcript for that), but a hook that runs on the dialog (PreToolUse updatedInput, a PermissionRequest
// handler) answers it WITHOUT a human, and a later edit of such a hook could start to. So every handler on those two events whose matcher can match AskUserQuestion must be one of:
//   - installed pipeline code (its real script path is inside <home>/.claude/pipeline/): trusted, or
//   - listed by the owner in <home>/.claude/pipeline-state/owner-go/dialog-hooks.json ({ v: 1, hooks: [{ command, scriptPath, sha256 }] }) with today's bytes.
// Anything else (an unlisted or changed handler, a command that does not resolve to ONE script, a settings / plugin / skill file that exists but cannot be read) refuses the click: the owner types.
// `hookLayersSha256` fingerprints the list of the ACCOUNT-wide layers (issue time vs click time: a hook added between the two voids the ask). The PROJECT layer (settings, skills, agents, commands of the folder
// the session was launched in, CLAUDE_PROJECT_DIR, and of the working directory) is inventoried and must pass the same trust check on both sides, but is left out of the fingerprint: the issuing command's root
// and the click hook's cwd are different folders by construction, and a fingerprint over them would void every ask (R1-F2).
// Never throws: a failure is an `errors[]` entry (=> ok: false).
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';
import { accountHome, transcriptConfigDirs } from '../../lib/paths.mjs';
import { insideClaudeCode } from '../../lib/owner-only.mjs';
import { ownerGoDir, realDirChain } from './owner-go.mjs';
import { readFrontmatter } from './frontmatter.mjs';

export const DIALOG_HOOKS_FILE = 'dialog-hooks.json';
// The owner step that re-approves the dialog hooks, worded once for every message that names it (click-ask askSkipped, preflight warning, the owner-go refusal). The launcher comes first because a
// terminal opened from VS Code or Claude counts as inside Claude Code, where the command refuses; a double-click starts a fresh Terminal window outside it (#1219). Finder hides the .claude folder, so the
// step says how to reach the file; the command in brackets is the route on any system. The launcher and the command both list the hooks first and write only after the owner types `approve`.
export const APPROVE_LAUNCHER_REL = '~/.claude/pipeline/bin/approve-dialog-hooks.command';
const APPROVE_COMMAND = 'node ~/.claude/pipeline/bin/pipeline.mjs owner-go approve-dialog-hooks';
export const APPROVE_DIALOG_HOOKS_STEP = `on a Mac, double-click ${APPROVE_LAUNCHER_REL} (Finder hides .claude: choose Go > Go to Folder and paste ~/.claude/pipeline/bin), read the hooks it lists and type approve; or run \`${APPROVE_COMMAND}\` in a Terminal window not opened from VS Code or Claude`;

// The step that can actually repair these offenders (checkDialogHooks().offenders; `handlers` = its full inventory). A hook the approval refuses (not one script) or a source it cannot read cannot be repaired
// by approving again. Approving replaces the whole list with what the folder it runs in can see, and the launcher runs from the home folder (account-wide hooks only): so when any project-layer hook
// that needs the list exists (an offender, or one already approved that must stay listed), the command is run from that project folder instead; everything else is the launcher step above.
export function approveStepFor(offenders, { handlers = [] } = {}) {
  const list = Array.isArray(offenders) ? offenders : [];
  const unreadable = list.some((o) => o.kind === 'unreadable');
  const unresolvable = list.some((o) => o.kind === 'unresolvable');
  const hidden = list.some((o) => o.kind === 'hidden');
  if (unreadable || unresolvable || hidden) {
    const fixes = [];
    if (unreadable) fixes.push('fix or restore the settings or plugin file named above (invalid JSON, or no read access)');
    if (unresolvable) fixes.push('a hook that is not one script (sh -c, npx, inline code, pipes): replace it with one plain script');
    if (hidden) fixes.push('a hook whose command, path or arguments hold a hidden or non-printing character: remove that hook or character');
    return `approving cannot list a hook that is not one script, holds a hidden character, or a file that cannot be read: ${fixes.join(' and ')}, or keep typing the closing words`;
  }
  const needsList = (h) => h?.layer === 'project' && h.trusted !== true && h.scriptPath !== null && h.scriptPath !== undefined;
  if (list.some((o) => o.layer === 'project') || (Array.isArray(handlers) && handlers.some(needsList))) {
    return `a hook that lives in a project folder needs the list, which the launcher cannot see: in a Terminal window not opened from VS Code or Claude, cd to that project folder, run \`${APPROVE_COMMAND}\`, read the hooks it lists and type approve`;
  }
  return APPROVE_DIALOG_HOOKS_STEP;
}
// Characters that hide or reorder text on screen: control, bidirectional-text and zero-width (format) characters, line and paragraph separators (the class live-db-guard's ODD_SPACE uses),
// and the default-ignorable ones that draw nothing (variation selectors, combining grapheme joiner, Mongolian free variation selectors).
const HIDDEN_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
export const hasHiddenChars = (v) => HIDDEN_CHARS.test(typeof v === 'string' ? v : JSON.stringify(v ?? ''));
// What the owner is shown for a hook field: the hidden characters spelled out as \u{...} so they cannot hide or reorder anything.
export const showSafe = (text) => String(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);
// A listable hook whose command, script path or arguments hold a hidden character: the check and the approval both refuse it (one predicate), and only removing it repairs it.
const holdsHiddenChars = (h) => h.scriptPath !== null && [h.command, h.scriptPath, ...(h.args ?? [])].some((v) => hasHiddenChars(v));
export const OWNER_GO_STATE_REL = '.claude/pipeline-state/owner-go';
const DIALOG_TOOL = 'AskUserQuestion';
const DIALOG_EVENTS = Object.freeze(['PreToolUse', 'PermissionRequest']);
// Events a frontmatter `hooks:` block may name without touching the dialog (a block naming only these is no handler; anything else is read as one).
const OTHER_EVENTS = Object.freeze(['PostToolUse', 'PostToolUseFailure', 'Stop', 'SubagentStop', 'SessionStart', 'SessionEnd', 'UserPromptSubmit', 'Notification', 'PreCompact', 'PostCompact']);
const INTERPRETERS = Object.freeze(['node', 'sh', 'bash', 'zsh']);
// A bare path whose file is one of these is not "the script" (the real script is an argument we do not hash): unresolvable.
const NOT_A_SCRIPT = /^(?:node|nodejs|sh|bash|zsh|dash|fish|env|python[0-9.]*|perl|ruby|deno|bun|npx|npm|pnpm|yarn|osascript|php|cmd|powershell|pwsh)(?:\.exe|\.cmd|\.bat)?$/i;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const HOME_MARK = '\u0001HOME\u0001'; // stands for the home folder while a command is split into words
const ROOT_MARK = '\u0002'; // stands for the plugin install path (CLAUDE_PLUGIN_ROOT) while a command is split into words
const SHELL_CHARS = '|&;<>()`\\*?[]{}!#$';
const OPEN_READ = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
const OPEN_EXCL = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// ---- reading files --------------------------------------------------------------------------------------------------------------------

// { state: 'none' } (does not exist) | { state: 'bad', why } | { state: 'ok', bytes }. Symlinks are followed (the two account config dirs share settings through links); a regular file is required.
function readBytes(file) {
  let st;
  try {
    st = statSync(file);
  } catch (err) {
    return err?.code === 'ENOENT' || err?.code === 'ENOTDIR' ? { state: 'none' } : { state: 'bad', why: `cannot be read (${err?.code ?? 'error'})` };
  }
  if (!st.isFile()) return { state: 'bad', why: 'is not a regular file' };
  if (st.size > MAX_FILE_BYTES) return { state: 'bad', why: 'is too large' };
  try {
    const fd = openSync(file, OPEN_READ);
    try {
      const fst = fstatSync(fd);
      if (!fst.isFile()) return { state: 'bad', why: 'is not a regular file' };
      const buf = Buffer.alloc(fst.size);
      let off = 0;
      while (off < fst.size) {
        const n = readSync(fd, buf, off, fst.size - off, off);
        if (n <= 0) break;
        off += n;
      }
      return { state: 'ok', bytes: buf.subarray(0, off) };
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    return { state: 'bad', why: `cannot be read (${err?.code ?? 'error'})` };
  }
}

function readJson(file) {
  const r = readBytes(file);
  if (r.state !== 'ok') return r;
  try {
    return { state: 'ok', value: JSON.parse(r.bytes.toString('utf8')) };
  } catch {
    return { state: 'bad', why: 'is not valid JSON' };
  }
}

// ---- matchers and commands ------------------------------------------------------------------------------------------------------------

// Claude Code tests a matcher as an anchored regular expression against the tool name; absent, "" and "*" match every tool. An invalid pattern counts as a match (fail closed).
export function matcherMatchesDialog(matcher, tool = DIALOG_TOOL) {
  if (matcher === undefined || matcher === null || matcher === '' || matcher === '*') return true;
  if (typeof matcher !== 'string') return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(tool);
  } catch {
    return true;
  }
}

// (Windows) Claude Code runs a command hook on Windows under Git Bash, where an unquoted backslash is an escape the shell removes: words() therefore refuses a backslash on EVERY platform (unquoted or inside
// double quotes), and a Windows path is written with forward slashes (`node C:/Users/me/x.mjs`) or in single quotes. Only a drive-letter path counts as absolute there (UNC is refused, below) (a rooted `\x` or a
// drive-relative `C:x` is ambiguous: refused). The already-split target is then normalised to native separators (scriptTarget), so it matches the path the file is opened by.
const isWin = (platform) => platform === 'win32';
const pathOf = (platform) => (isWin(platform) ? path.win32 : path.posix);
// A UNC / `//server` path is refused (#269: reading a network share to fingerprint it can leak credentials and the bytes can change between hash and run).
const isAbsoluteOn = (p, platform) => (isWin(platform) ? /^[A-Za-z]:[\\/]/.test(p) && path.win32.isAbsolute(p) : path.posix.isAbsolute(p));

// Words of a simple command line: whitespace separates, '...' and "..." group. Anything a shell would interpret (pipes, redirects, substitutions, globs, escapes, variables other than a leading HOME) -> null.
// `rootRisky`: the plugin install path would be split or expanded by a shell when written unquoted, so an unquoted ROOT_MARK is refused.
function words(text, rootRisky = false) {
  const out = [];
  let cur = '';
  let has = false;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    // (#269 R31-B1) bash keeps a single-quoted $HOME / plugin root literal: a marker inside single quotes is refused
    if (quote === "'") { if (c === "'") quote = null; else if (c === '\u0001' || c === ROOT_MARK) return null; else cur += c; continue; }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '$' || c === '`' || c === '\\') return null;
      else cur += c;
      continue;
    }
    if (!has && c === '~' && text[i + 1] === '/') { cur += HOME_MARK; has = true; continue; } // (#269 R31-B1) only an unquoted `~/` at the start of a word is the home; quoted or mid-word it stays literal
    if (c === "'" || c === '"') { quote = c; has = true; continue; }
    if (/\s/.test(c)) {
      if (c === '\n' || c === '\r') return null;
      if (has) { out.push(cur); cur = ''; has = false; }
      continue;
    }
    if (SHELL_CHARS.includes(c) || (rootRisky && c === ROOT_MARK)) return null;
    cur += c;
    has = true;
  }
  if (quote !== null) return null;
  if (has) out.push(cur);
  return out;
}

// The one script a hook command runs: `node|sh|bash|zsh <abs path> [args]` or `<abs path> [args]`, with a leading ~ / $HOME / ${HOME} expanded. -> the path, or null (unresolvable: sh -c, npx, inline code,
// pipes, env prefixes, a relative path, a missing file, an interpreter named as the script). `pluginRoot` expands ${CLAUDE_PLUGIN_ROOT} for a plugin's hooks.json.
export function resolveCommand(command, opts = {}) {
  const target = commandTarget(command, opts);
  return target !== null && isFile(target) ? target : null;
}

// resolveCommand without the look at the file: the script path the command names, or null. (Pure, so the Windows forms can be tested on any machine through `platform`.)
export function commandTarget(command, { home, pluginRoot = null, platform = process.platform } = {}) {
  if (typeof command !== 'string' || command.trim() === '') return null;
  if (/[\u0000-\u0008\u000a-\u001f\u007f]|[^\S \t]/.test(command)) return null; // (#269 R28/R29) a control character could pose as the home / plugin-root markers below, and white space other than space/tab (no-break space, line separator, BOM …) splits words here but not in bash: refused
  let text = command.trim();
  // (the install path never passes the shell-word rules: its own separators are the platform's, while anything the author typed after the variable still does; it goes in after the split, like the home folder)
  if (pluginRoot) text = text.replace(/\$\{CLAUDE_PLUGIN_ROOT\}|\$CLAUDE_PLUGIN_ROOT(?![A-Za-z0-9_])/g, () => ROOT_MARK);
  text = text.replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, () => HOME_MARK);
  const w = words(text, !!pluginRoot && /[\s*?[\]{}!#$`&;<>()|'"]/.test(pluginRoot)); // (a $ left after the expansions above is not a home reference: words() refuses it)
  return scriptTarget(w, home, platform, pluginRoot, true);
}

const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };

// The script path a list of words names (see resolveCommand), or null; the file itself is not looked at. A Windows path is normalised (one separator form, so `~/x` + a backslash home gives the same string as path.join).
export function scriptTarget(w, home, platform = process.platform, pluginRoot = null, marked = false) {
  if (!w || w.length === 0) return null;
  const P = pathOf(platform);
  // (#269 R28) a word that holds a control character other than through the markers commandTarget put in (an `args` word, or a marker with no plugin root) is refused, never substituted
  const MARKED = marked ? /\u0001HOME\u0001|\u0002/g : /(?!)/g; // only commandTarget's own words carry markers; `args` words never do
  if (w.some((s) => typeof s !== 'string' || /[\u0000-\u001f\u007f]/.test(s.replace(MARKED, '')) || (!pluginRoot && s.includes(ROOT_MARK)))) return null;
  const real = (s) => s.replaceAll(HOME_MARK, () => home).replaceAll(ROOT_MARK, () => pluginRoot); // (#269 R29-B1) callbacks: a `$` in the path is literal, never a replacement pattern
  let target;
  if (INTERPRETERS.includes(w[0])) {
    if (w.length < 2) return null;
    target = real(w[1]);
  } else {
    target = real(w[0]);
    if (NOT_A_SCRIPT.test(P.basename(target))) return null;
  }
  if (!isAbsoluteOn(target, platform)) return null;
  return isWin(platform) ? path.win32.normalize(target) : target;
}

// The script a list of words runs (see resolveCommand), or null.
function scriptOf(w, home, platform = process.platform) {
  const target = scriptTarget(w, home, platform);
  return target !== null && isFile(target) ? target : null;
}

// (R1-F3) A handler of the form { command, args: [...] }: the command must be an interpreter (a bare name, or an absolute path of one) and args[0] the ONE script it runs, ahead of that script's own arguments.
// Any other non-empty args shape (a program with arguments, a non-string argument, a command that already holds spaces) resolves to nothing: its arguments are code we do not hash.
function resolveHandler(h, { home, pluginRoot, platform = process.platform }) {
  const args = h.args;
  if (args === undefined || args === null || (Array.isArray(args) && args.length === 0)) return resolveCommand(h.command, { home, pluginRoot, platform });
  if (!Array.isArray(args) || !args.every((a) => typeof a === 'string' && a !== '') || typeof h.command !== 'string') return null;
  const cmd = h.command.trim();
  const P = pathOf(platform);
  const interpreter = (name) => INTERPRETERS.includes(isWin(platform) ? name.replace(/\.exe$/i, '').toLowerCase() : name);
  if (!(INTERPRETERS.includes(cmd) || (isAbsoluteOn(cmd, platform) && interpreter(P.basename(cmd)) && !/\s/.test(cmd)))) return null;
  // (R2-F8) an argument vector is not shell-expanded: `~` and $HOME in args[0] would reach the interpreter as literal text (a path relative to the hook's working folder), so only a literal path counts.
  if (/^~(?:\/|$)|\$\{?HOME\b/.test(args[0])) return null;
  const expanded = pluginRoot ? args[0].replace(/\$\{CLAUDE_PLUGIN_ROOT\}|\$CLAUDE_PLUGIN_ROOT(?![A-Za-z0-9_])/g, () => pluginRoot) : args[0];
  if (/[$`]/.test(expanded)) return null;
  return scriptOf(['node', expanded], home, platform);
}

// ---- collecting the handlers ----------------------------------------------------------------------------------------------------------

const defaultManaged = () => (process.platform === 'darwin' ? ['/Library/Application Support/ClaudeCode/managed-settings.json']
  : process.platform === 'win32' ? ['C:/Program Files/ClaudeCode/managed-settings.json'] : ['/etc/claude-code/managed-settings.json']);

// The handlers of one `hooks` object ({ PreToolUse: [{ matcher, hooks: [{ type, command }] }], ... }) for the two dialog events.
function fromHooksObject(hooksObj, source, ctx, errors, pluginRoot = null) {
  const out = [];
  if (hooksObj === undefined || hooksObj === null) return out;
  if (!isObj(hooksObj)) { errors.push({ source, why: 'the "hooks" value is not an object' }); return out; }
  for (const event of DIALOG_EVENTS) {
    const groups = hooksObj[event];
    if (groups === undefined || groups === null) continue;
    if (!Array.isArray(groups)) { errors.push({ source, why: `"hooks.${event}" is not a list` }); continue; }
    for (const g of groups) {
      if (!isObj(g) || (g.hooks !== undefined && !Array.isArray(g.hooks))) { errors.push({ source, why: `a "hooks.${event}" entry is malformed` }); continue; }
      if (typeof g.matcher !== 'string' && g.matcher !== undefined && g.matcher !== null) { errors.push({ source, why: `a "hooks.${event}" matcher is not a string` }); continue; }
      if (!matcherMatchesDialog(g.matcher)) continue;
      const matcher = typeof g.matcher === 'string' ? g.matcher : '';
      for (const h of g.hooks ?? []) {
        if (!isObj(h)) { errors.push({ source, why: `a "hooks.${event}" handler is malformed` }); continue; }
        if (h.type !== undefined && h.type !== 'command') {
          out.push({ source, event, matcher, command: `(${String(h.type)} hook)`, scriptPath: null, scriptSha256: null, trusted: false });
          continue;
        }
        if (typeof h.command !== 'string') { errors.push({ source, why: `a "hooks.${event}" handler has no command` }); continue; }
        const noArgs = h.args === undefined || h.args === null || (Array.isArray(h.args) && h.args.length === 0);
        const args = noArgs ? null : Array.isArray(h.args) ? h.args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))) : [`(unusable args: ${JSON.stringify(h.args).slice(0, 80)})`];
        const scriptPath = resolveHandler(h, { home: ctx.home, pluginRoot });
        let scriptSha256 = null;
        let real = null;
        if (scriptPath !== null) {
          const b = readBytes(scriptPath);
          if (b.state === 'ok') {
            scriptSha256 = sha256(b.bytes);
            try { real = realpathSync(scriptPath); } catch { real = null; }
          }
        }
        const resolved = scriptSha256 !== null && real !== null;
        out.push({
          source, event, matcher, command: h.command, args, scriptPath: resolved ? scriptPath : null, scriptSha256: resolved ? scriptSha256 : null,
          trusted: resolved && ctx.pipelineReal !== null && (real === ctx.pipelineReal || real.startsWith(`${ctx.pipelineReal}${path.sep}`)),
        });
      }
    }
  }
  return out;
}

// The `hooks:` block of a skill / agent / command file's YAML front matter, read by the recognizer the guard uses (frontmatter.mjs). Without a YAML reader: a block naming only events that are not dialog
// events is no handler; any other `hooks:` key, and any top-level construct that could be one in disguise (a quoted key with escapes, a flow mapping, a complex key, a merge key), is ONE unresolvable
// handler (fail closed).
function fromFrontmatter(file, errors) {
  const r = readBytes(file);
  if (r.state === 'none') return [];
  if (r.state === 'bad') { errors.push({ source: file, why: r.why }); return []; }
  const fm = readFrontmatter(r.bytes.toString('utf8'));
  if (fm === null) return [];
  const unresolvable = { source: file, event: 'PreToolUse', matcher: '', command: '(frontmatter hooks)', args: null, scriptPath: null, scriptSha256: null, trusted: false };
  if (fm.failClosed) return [unresolvable];
  for (const block of fm.hooks) {
    if (block.rest !== '') return [unresolvable];
    const children = block.children.filter((l) => l.trim() !== '' && !/^\s*#/.test(l));
    const indentOf = (l) => /^\s*/.exec(l)[0].length;
    const top = Math.min(...children.map(indentOf));
    const events = children.filter((l) => indentOf(l) === top).map((l) => /^\s*["']?([A-Za-z]+)["']?\s*:\s*(?:#.*)?$/.exec(l)?.[1] ?? null);
    if (!(children.length > 0 && events.every((e) => e !== null && OTHER_EVENTS.includes(e)))) return [unresolvable];
  }
  return [];
}

// The md files below `dir` (any depth up to 4): a command or an agent may sit in a namespace folder.
// (R2-F5) a walk that stops at the depth or file cap is an errors[] entry (not ok), like every other source that cannot be read in full.
const markdownFiles = (dir, errors, depth = 0, out = []) => {
  let names = [];
  try { names = readdirSync(dir, { withFileTypes: true }).sort((x, y) => (x.name < y.name ? -1 : 1)); } catch { return out; }
  for (const d of names) {
    if (out.length >= 2000) { if (!out.capped) { out.capped = true; errors.push({ source: dir, why: 'too many files (more than 2000): the rest is not read' }); } break; }
    const p = path.join(dir, d.name);
    let st = d;
    if (d.isSymbolicLink()) { try { st = statSync(p); } catch { continue; } }
    if (st.isDirectory()) {
      if (depth < 4) markdownFiles(p, errors, depth + 1, out);
      else errors.push({ source: p, why: 'folders nested too deep (more than 4 below a commands or agents folder): not read' });
    } else if (d.name.endsWith('.md')) out.push(p);
  }
  return out;
};
// The files whose front matter Claude Code reads under one component root (a config dir, a project's dot-claude folder, a plugin's install path): skills/*/SKILL.md, agents/**.md, commands/**.md.
const componentFiles = (dir, errors) => {
  const out = [];
  try {
    for (const n of readdirSync(path.join(dir, 'skills')).sort()) out.push(path.join(dir, 'skills', n, 'SKILL.md'));
  } catch { /* no skills folder */ }
  out.push(...markdownFiles(path.join(dir, 'agents'), errors), ...markdownFiles(path.join(dir, 'commands'), errors));
  return out;
};
// The component locations a plugin manifest names (strings or lists of strings; `skills` are folders of skill folders, agents and commands are md files or folders of them): -> { files, odd } (odd: a form not followed).
function manifestComponents(manifest, installPath, errors) {
  const files = [];
  let odd = null;
  for (const key of ['skills', 'agents', 'commands']) {
    const v = manifest[key];
    if (v === undefined || v === null) continue;
    const list = typeof v === 'string' ? [v] : Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : null;
    if (list === null) { odd = `its "${key}" entry is not a path or a list of paths`; continue; }
    for (const rel of list) {
      const p = path.resolve(installPath, rel);
      let st = null;
      try { st = statSync(p); } catch { continue; }
      if (st.isFile()) files.push(p);
      else if (key === 'skills') {
        files.push(path.join(p, 'SKILL.md'));
        try { for (const n of readdirSync(p).sort()) files.push(path.join(p, n, 'SKILL.md')); } catch { /* unreadable: no skills */ }
      } else files.push(...markdownFiles(p, errors));
    }
  }
  return { files, odd };
}

// Every handler on PreToolUse / PermissionRequest that can match AskUserQuestion, from every place Claude Code reads hooks. -> { ok, handlers, errors }. `errors` holds { source, why }.
// `cwd` and `projectDirs` name project folders (their dot-claude folders are the project layer; CLAUDE_PROJECT_DIR of the hook's environment belongs in `projectDirs`, R1-F2). Each handler carries `layer`:
// 'account' (user config dirs, managed settings, plugins an account-wide layer enables) or 'project'.
export function dialogHandlers({ home = accountHome(), cwd = null, projectDirs = [], managedPaths = defaultManaged() } = {}) {
  const errors = [];
  const handlers = [];
  let pipelineReal = null;
  try { pipelineReal = realpathSync(path.join(home, '.claude', 'pipeline')); } catch { /* not installed here: nothing is trusted */ }
  const ctx = { home, pipelineReal };
  const configDirs = transcriptConfigDirs({ home });
  const projectDirList = [...new Set([cwd, ...(Array.isArray(projectDirs) ? projectDirs : [])].filter((d) => typeof d === 'string' && d !== '' && path.isAbsolute(d)).map((d) => path.join(d, '.claude')))].sort();
  const tag = (list, layer) => list.map((h) => ({ ...h, layer }));

  const settingsFiles = [
    ...configDirs.flatMap((d) => [path.join(d, 'settings.json'), path.join(d, 'settings.local.json')]).map((file) => ({ file, layer: 'account' })),
    ...projectDirList.flatMap((d) => [path.join(d, 'settings.json'), path.join(d, 'settings.local.json')]).map((file) => ({ file, layer: 'project' })),
    ...managedPaths.map((file) => ({ file, layer: 'account' })),
  ];
  const enabled = new Set();
  const enabledByAccount = new Set();
  const enabledByProject = new Map(); // plugin name -> the project .claude folders whose settings enable it (#1247)
  for (const { file, layer } of settingsFiles) {
    const r = readJson(file);
    if (r.state === 'none') continue;
    if (r.state === 'bad') { errors.push({ source: file, why: r.why }); continue; }
    if (!isObj(r.value)) { errors.push({ source: file, why: 'is not a JSON object' }); continue; }
    handlers.push(...tag(fromHooksObject(r.value.hooks, file, ctx, errors), layer));
    if (isObj(r.value.enabledPlugins)) for (const [name, on] of Object.entries(r.value.enabledPlugins)) if (on === true) {
      enabled.add(name);
      if (layer === 'account') enabledByAccount.add(name);
      else enabledByProject.set(name, new Set([...(enabledByProject.get(name) ?? []), path.dirname(file)]));
    }
  }

  // enabled plugins (enabled in ANY layer counts: a layer that switches one off cannot be trusted to be the one Claude Code obeys) -> their install paths -> hooks/hooks.json, the manifest, and (R1-B3) the
  // front matter of their skills, agents and commands
  if (enabled.size > 0) {
    // a project path is in scope when it is, or sits above or below, a folder being checked: whole path components on real paths (a spelling is kept when a path cannot be resolved)
    const realOf = (x) => { try { return realpathSync.native(x); } catch { return x; } };
    const nested = (a, b) => { const rel = path.relative(a, b); return rel === '' || !(rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)); };
    const inScope = (projectPath) => projectDirList.some((d) => { const root = path.dirname(d); const x = realOf(root); const y = realOf(projectPath); return sameFolder(root, projectPath) || nested(x, y) || nested(y, x) || nested(root, projectPath) || nested(projectPath, root); }); // the resolved paths AND the spellings: a removed child of a symlinked root only resolves on one side
    const installs = new Map(); // install path -> { layer: 'account' (an account-wide layer enables the plugin) | 'project' (only a project layer does), dirs: the project .claude folders enabling it }
    for (const d of configDirs) {
      const file = path.join(d, 'plugins', 'installed_plugins.json');
      const r = readJson(file);
      if (r.state === 'none') continue;
      if (r.state === 'bad') { errors.push({ source: file, why: r.why }); continue; }
      if (!isObj(r.value) || !isObj(r.value.plugins)) { errors.push({ source: file, why: 'is not an installed-plugins list' }); continue; }
      for (const name of enabled) {
        const entries = r.value.plugins[name];
        if (entries === undefined) continue;
        if (!Array.isArray(entries)) { errors.push({ source: file, why: `the entry for ${name} is not a list` }); continue; }
        const usable = (x) => isObj(x) && typeof x.installPath === 'string' && path.isAbsolute(x.installPath);
        const hasOwnEntry = entries.some((x) => usable(x) && typeof x.projectPath === 'string' && path.isAbsolute(x.projectPath) && inScope(x.projectPath)); // evidence: an entry that itself yields an install
        for (const e of entries) {
          if (!usable(e)) continue;
          // #1273: another project's own install is not inventoried here, but only on affirmative evidence: a project- or local-scoped entry whose absolute projectPath is foreign to every folder in scope, in a plugin no
          // account-wide layer enables and that also has an entry belonging to an in-scope folder (a plugin whose only entries are foreign, a user-scoped or scope-less entry, or any entry with no usable projectPath stays inventoried: fail closed)
          if (!enabledByAccount.has(name) && (e.scope === 'project' || e.scope === 'local') && typeof e.projectPath === 'string' && path.isAbsolute(e.projectPath) && !inScope(e.projectPath)
            && hasOwnEntry) continue;
          const cur = installs.get(e.installPath) ?? { layer: 'project', dirs: new Set() };
          if (enabledByAccount.has(name)) cur.layer = 'account';
          // an install is tagged with an enabling folder only when its entry unambiguously belongs there: its projectPath is that project's root, or it is an explicitly user-scoped entry with no projectPath (an omitted scope proves nothing; every install is still inventoried; any other entry with no usable projectPath is tagged with no folder, so no project keeps it)
          const userScoped = e.scope === 'user' && (e.projectPath === undefined || e.projectPath === null);
          for (const d of enabledByProject.get(name) ?? []) if (userScoped || (typeof e.projectPath === 'string' && path.isAbsolute(e.projectPath) && sameFolder(path.dirname(d), e.projectPath))) cur.dirs.add(d);
          installs.set(e.installPath, cur);
        }
      }
    }
    for (const installPath of [...installs.keys()].sort()) {
      const { layer, dirs } = installs.get(installPath);
      // a plugin only projects enable records which folders (#1247), so an approval made from one project can be kept from another
      const tagPlugin = (list) => list.map((h) => ({ ...h, plugin: true, layer, ...(layer === 'project' ? { enabledIn: [...dirs].sort() } : {}) }));
      const hooksFile = path.join(installPath, 'hooks', 'hooks.json');
      const r = readJson(hooksFile);
      if (r.state === 'bad') errors.push({ source: hooksFile, why: r.why });
      else if (r.state === 'ok') {
        if (!isObj(r.value)) errors.push({ source: hooksFile, why: 'is not a JSON object' });
        else handlers.push(...tagPlugin(fromHooksObject(r.value.hooks ?? r.value, hooksFile, ctx, errors, installPath)));
      }
      const manifest = path.join(installPath, '.claude-plugin', 'plugin.json');
      const m = readJson(manifest);
      if (m.state === 'bad') errors.push({ source: manifest, why: m.why });
      else if (m.state === 'ok' && isObj(m.value) && m.value.hooks !== undefined && m.value.hooks !== null) {
        // a manifest that names hooks by path or list is not followed here: fail closed
        if (isObj(m.value.hooks)) handlers.push(...tagPlugin(fromHooksObject(m.value.hooks, manifest, ctx, errors, installPath)));
        else handlers.push(...tagPlugin([{ source: manifest, event: 'PreToolUse', matcher: '', command: '(plugin manifest hooks)', args: null, scriptPath: null, scriptSha256: null, trusted: false }]));
      }
      const components = new Set(componentFiles(installPath, errors));
      if (m.state === 'ok' && isObj(m.value)) {
        const named = manifestComponents(m.value, installPath, errors);
        for (const x of named.files) components.add(x);
        if (named.odd) errors.push({ source: manifest, why: named.odd });
      }
      for (const file of [...components].sort()) handlers.push(...tagPlugin(fromFrontmatter(file, errors)));
    }
  }

  for (const [dir, layer] of [...configDirs.map((d) => [d, 'account']), ...projectDirList.map((d) => [d, 'project'])]) {
    for (const file of componentFiles(dir, errors)) handlers.push(...tag(fromFrontmatter(file, errors), layer));
  }

  return { ok: errors.length === 0, handlers, errors, projectClaudeDirs: projectDirList };
}

// ---- the approved list ------------------------------------------------------------------------------------------------------------------

export const dialogHooksFile = (home = accountHome()) => path.join(ownerGoDir(home), DIALOG_HOOKS_FILE);

// { ok: true, hooks, approvedAt } (a missing file or folder is an empty list) | { ok: false, why }.
export function readApprovedList({ home = accountHome() } = {}) {
  const file = dialogHooksFile(home);
  let p = home;
  for (const part of OWNER_GO_STATE_REL.split('/')) {
    p = path.join(p, part);
    try {
      if (!lstatSync(p).isDirectory()) return { ok: false, why: `${p} is not a real folder` };
    } catch (err) {
      if (err?.code === 'ENOENT') return { ok: true, hooks: [], approvedAt: null };
      return { ok: false, why: `${p} cannot be read` };
    }
  }
  try {
    if (!lstatSync(file).isFile()) return { ok: false, why: `${file} is not a regular file` };
  } catch (err) {
    return err?.code === 'ENOENT' ? { ok: true, hooks: [], approvedAt: null } : { ok: false, why: `${file} cannot be read` };
  }
  const r = readJson(file);
  if (r.state !== 'ok') return { ok: false, why: `${file} ${r.why ?? 'cannot be read'}` };
  const v = r.value;
  if (!isObj(v) || v.v !== 1 || !Array.isArray(v.hooks)) return { ok: false, why: `${file} is not a version 1 dialog-hooks list` };
  const hooks = [];
  for (const h of v.hooks) {
    if (!isObj(h) || typeof h.command !== 'string' || typeof h.scriptPath !== 'string' || !/^[0-9a-f]{64}$/.test(h.sha256 ?? '') || (h.args !== undefined && !(Array.isArray(h.args) && h.args.every((a) => typeof a === 'string')))) return { ok: false, why: `${file} has a malformed entry` };
    // layer / source (#1223: where an entry came from, so approving in another project folder can keep it) and enabledIn (#1247: the project folder that enables a plugin) are optional strings; an older list has none
    hooks.push({ command: h.command, scriptPath: h.scriptPath, sha256: h.sha256, ...(h.args === undefined ? {} : { args: h.args }), ...(typeof h.layer === 'string' ? { layer: h.layer } : {}), ...(typeof h.source === 'string' ? { source: h.source } : {}), ...(typeof h.enabledIn === 'string' ? { enabledIn: h.enabledIn } : {}) });
  }
  return { ok: true, hooks, approvedAt: typeof v.approvedAt === 'string' ? v.approvedAt : null };
}

// ---- the check --------------------------------------------------------------------------------------------------------------------------

// A path shown to the owner: the home folder as `~` and forward slashes (on Windows both separators and letter case are alike, so the prefix test ignores them).
export function tilde(p, home, platform = process.platform) {
  if (typeof p !== 'string' || !home) return p;
  if (!isWin(platform)) return p === home || p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p;
  const fwd = (x) => x.replaceAll('\\', '/');
  const h = fwd(home).replace(/\/+$/, '');
  const q = fwd(p);
  return q.toLowerCase() === h.toLowerCase() || q.toLowerCase().startsWith(`${h.toLowerCase()}/`) ? `~${q.slice(h.length)}` : p;
}
const matcherText = (h) => (h.matcher === '' ? '*' : h.matcher);
const describe = (h, home) => `${h.scriptPath ? tilde(h.scriptPath, home) : h.command} (${h.event} ${matcherText(h)})`;

const byJson = (a, b) => { const x = JSON.stringify(a); const y = JSON.stringify(b); return x < y ? -1 : x > y ? 1 : 0; };
// sha256 over the sorted { source, event, matcher, command, args, scriptSha256 } list of the account-wide layers: any added, removed, re-pointed or edited handler (arguments included) changes it.
// The project layer is not in it (R1-F2: the issuing command and the click hook see different project folders); it is judged by checkDialogHooks on every side instead.
export const fingerprint = (handlers) => sha256(JSON.stringify(handlers
  .filter((h) => h.layer !== 'project')
  .map((h) => ({ source: h.source, event: h.event, matcher: h.matcher, command: h.command, args: h.args ?? null, scriptSha256: h.scriptSha256 }))
  .sort(byJson)));
const sameArgs = (x, y) => JSON.stringify(x ?? []) === JSON.stringify(y ?? []);

// -> { ok, hookLayersSha256, reason, offenders, handlers, approvedAt }. ok only when every source read, every untrusted handler resolves to one script and is listed with today's bytes.
export function checkDialogHooks({ home = accountHome(), cwd = null, projectDirs = [], managedPaths } = {}) {
  const found = dialogHandlers({ home, cwd, projectDirs, ...(managedPaths ? { managedPaths } : {}) });
  const list = readApprovedList({ home });
  const hookLayersSha256 = fingerprint(found.handlers);
  const offenders = [];
  for (const e of found.errors) offenders.push({ kind: 'unreadable', source: e.source, why: e.why, text: `dialog hook source ${tilde(e.source, home)} ${e.why}` });
  if (!list.ok) offenders.push({ kind: 'list', source: dialogHooksFile(home), why: list.why, text: `the approved dialog-hook list is unusable: ${list.why}` });
  for (const h of found.handlers) {
    if (h.trusted) continue;
    if (h.scriptPath === null) {
      offenders.push({ kind: 'unresolvable', ...h, text: `unresolvable dialog hook ${h.command} (${h.event} ${matcherText(h)}) in ${tilde(h.source, home)}` });
      continue;
    }
    if (holdsHiddenChars(h)) {
      offenders.push({ kind: 'hidden', ...h, text: `${showSafe(h.command)} in ${showSafe(tilde(h.source, home))} holds a hidden or non-printing character in its command, path or arguments: remove it` });
      continue;
    }
    const listed = list.ok ? list.hooks.filter((x) => x.command === h.command && x.scriptPath === h.scriptPath && sameArgs(x.args, h.args)) : [];
    if (listed.length === 0) offenders.push({ kind: 'unlisted', ...h, text: `unlisted dialog hook ${describe(h, home)}` });
    else if (!listed.some((x) => x.sha256 === h.scriptSha256)) offenders.push({ kind: 'changed', ...h, text: `changed dialog hook ${describe(h, home)}: its bytes differ from the approved list` });
  }
  const ok = offenders.length === 0;
  return { ok, hookLayersSha256, reason: ok ? null : offenders[0].text, offenders, handlers: found.handlers, approvedAt: list.ok ? list.approvedAt : null };
}

// The default for owner-go-click.mjs `recordClick({ hookCheck })`: the hook input's cwd is the project the dialog ran in.
export const hookCheck = ({ home, input, env = process.env } = {}) => {
  const r = checkDialogHooks({ home: home ?? accountHome(), cwd: typeof input?.cwd === 'string' ? input.cwd : null, projectDirs: [env?.CLAUDE_PROJECT_DIR] });
  return { ok: r.ok, hookLayersSha256: r.hookLayersSha256, reason: r.reason };
};

// ---- approving --------------------------------------------------------------------------------------------------------------------------

// The project .claude folder a handler's source file sits in (its settings file, or a skill / agent / command file directly under it); null for anything else (a plugin's own files, an account folder).
const projectClaudeDirOf = (source) => {
  if (typeof source !== 'string') return null;
  const fwd = source.replaceAll('\\', '/');
  const m = /^(.*\/\.claude)\/(?:settings(?:\.local)?\.json$|(?:skills|agents|commands)\/)/.exec(fwd);
  return m ? source.slice(0, m[1].length) : null;
};
// #1247: the folder of an entry that came from a plugin's own files: the recorded enabling project .claude folder, only when it is an absolute path ending in .claude; null otherwise.
const enabledInOf = (e) => {
  const d = e.enabledIn;
  return typeof d === 'string' && path.isAbsolute(d) && /(^|[\\/])\.claude$/.test(d) ? d : null;
};
const entryDirOf = (e) => enabledInOf(e) ?? projectClaudeDirOf(e.source); // a plugin entry is bucketed by its enabling folder, never by where the plugin is installed
// The same folder: by device and inode where both exist (a case-only rename or another spelling of one folder counts), else by spelling.
const sameFolder = (a, b, platform = process.platform) => {
  try {
    const x = statSync(a, { bigint: true });
    const y = statSync(b, { bigint: true });
    if (x.ino !== 0n && y.ino !== 0n) return x.dev === y.dev && x.ino === y.ino;
  } catch { /* one of them is gone: compare the spelling */ }
  return isWin(platform) ? a.replaceAll('\\', '/').toLowerCase() === b.replaceAll('\\', '/').toLowerCase() : a === b;
};

// Writes the list from what is installed now. Refuses (nothing written) when any source cannot be read or any untrusted handler does not resolve to one script.
// Also refuses (nothing written, `refused: true`) inside Claude Code: an agent must not approve its own hooks (#273; the owner's admin switch lifts it). `ctx.hasClaudeCodeAncestor` is the process-tree test seam.
// #1223: entries an earlier approval wrote from ANOTHER project folder (#1247: or for a plugin only that folder enables) stay listed while that folder, scanned now, still declares the same hook with today's bytes (a removed or changed hook is not kept,
// a folder that cannot be read keeps nothing); everything else is rebuilt from what is installed now. An unreadable old list keeps nothing.
// A list that changed while the owner was confirming is refused (nothing written): another approval would otherwise be overwritten.
// -> { ok: true, file, hooks, kept, approvedAt } | { ok: false, reason, offenders, refused? }
// `confirm(hooks, kept)` (the command passes it; a library caller may omit it): called with the entries rebuilt now and the kept ones from other project folders, after every refusal and before the write; anything but `true` writes nothing
// and returns { ok: false, declined: true } (#1219: a launch the owner did not start must not approve blind).
export function approveDialogHooks({ home = accountHome(), cwd = null, projectDirs = [], now = Date.now, managedPaths, env = process.env, ctx = {}, confirm = null } = {}) {
  const inside = insideClaudeCode(env, ctx);
  if (inside) return { ok: false, reason: `refused: approving the dialog hooks decides which hooks may sit on the approval dialog, so it does not run inside a Claude Code session (${inside}); a terminal opened from VS Code or Claude counts as inside, so instead: ${APPROVE_DIALOG_HOOKS_STEP}`, offenders: [], refused: true };
  const found = dialogHandlers({ home, cwd, projectDirs, ...(managedPaths ? { managedPaths } : {}) });
  const bad = [
    ...found.errors.map((e) => ({ kind: 'unreadable', text: `dialog hook source ${tilde(e.source, home)} ${e.why}` })),
    ...found.handlers.filter((h) => !h.trusted && h.scriptPath === null)
      .map((h) => ({ kind: 'unresolvable', text: `${h.command} (${h.event} ${matcherText(h)}) in ${tilde(h.source, home)} does not resolve to one script` })),
  ];
  for (const h of found.handlers) {
    if (!h.trusted && holdsHiddenChars(h)) bad.push({ kind: 'hidden', text: `${showSafe(h.command)} in ${showSafe(tilde(h.source, home))} holds a hidden or non-printing character in its command, path or arguments: remove it` });
  }
  if (bad.length > 0) return { ok: false, reason: `not listed: ${bad.map((b) => b.text).join('; ')}`, offenders: bad };
  const hooks = [];
  const seen = new Set();
  for (const h of found.handlers) {
    if (h.trusted) continue;
    for (const enabledIn of h.enabledIn?.length ? h.enabledIn : [null]) { // a plugin only projects enable: one entry per enabling folder
      const key = `${h.command}\n${h.scriptPath}\n${h.scriptSha256}\n${JSON.stringify(h.args ?? null)}\n${h.layer}\n${h.source}\n${enabledIn}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hooks.push({ command: h.command, scriptPath: h.scriptPath, sha256: h.scriptSha256, ...(h.args ? { args: h.args } : {}), layer: h.layer, source: h.source, ...(enabledIn === null ? {} : { enabledIn }) });
    }
  }
  const previous = readApprovedList({ home });
  const oldProject = (previous.ok ? previous.hooks : []).filter((e) => e.layer === 'project' && entryDirOf(e) !== null);
  const kept = [];
  for (const dir of new Set(oldProject.map(entryDirOf))) {
    if (found.projectClaudeDirs.some((d) => sameFolder(d, dir))) continue;
    let there;
    try { there = dialogHandlers({ home, cwd: path.dirname(dir), ...(managedPaths ? { managedPaths } : {}) }); } catch { continue; } // another folder's trouble never aborts this approval: it keeps nothing
    if (!there.ok) continue;
    for (const e of oldProject) {
      if (entryDirOf(e) !== dir) continue;
      // a plugin-sourced hook (marked by the scan, never inferred from its path) is kept only through its validated enabledIn, and the rescanned plugin must be enabled in that same folder; an untagged plugin entry is kept by no folder, and a plugin hook never stands in for a project's own hook
      const enabledThere = (h) => (h.plugin === true ? enabledInOf(e) !== null && Array.isArray(h.enabledIn) && h.enabledIn.some((x) => sameFolder(x, dir)) : enabledInOf(e) === null);
      const stillThere = there.handlers.some((h) => !h.trusted && h.layer === 'project' && enabledThere(h) && h.source === e.source && h.command === e.command && h.scriptPath === e.scriptPath && sameArgs(h.args, e.args) && h.scriptSha256 === e.sha256);
      // one digest per hook: an entry rebuilt now for the same command, script and arguments outranks a kept one with other bytes
      if (stillThere && !hooks.some((x) => x.command === e.command && x.scriptPath === e.scriptPath && sameArgs(x.args, e.args) && x.sha256 !== e.sha256)) kept.push(e);
    }
  }
  hooks.sort(byJson);
  kept.sort(byJson);
  const all = [...hooks, ...kept].sort(byJson);
  if (!realDirChain(home, OWNER_GO_STATE_REL)) return { ok: false, reason: `${path.join(home, ...OWNER_GO_STATE_REL.split('/'))} is not a real folder`, offenders: [] };
  if (confirm !== null) {
    if (confirm(hooks, kept) !== true) return { ok: false, reason: 'not confirmed: nothing was written', offenders: [], declined: true };
    if (JSON.stringify(readApprovedList({ home })) !== JSON.stringify(previous)) return { ok: false, reason: 'the approved list changed while you were confirming: nothing was written, run the approval again', offenders: [] };
  }
  const file = dialogHooksFile(home);
  const approvedAt = new Date(now()).toISOString();
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const fd = openSync(tmp, OPEN_EXCL, 0o600);
    try {
      writeSync(fd, `${JSON.stringify({ v: 1, approvedAt, hooks: all }, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* not created or already gone */ }
    return { ok: false, reason: `could not write ${file} (${err?.code ?? 'error'})`, offenders: [] };
  }
  return { ok: true, file, hooks: all, kept: kept.length, approvedAt };
}
