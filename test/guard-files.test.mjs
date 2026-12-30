import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { simpleCommands } from '../pipeline/hooks/lib/shell-parse.mjs';
import { protectedRoots, evaluateFileTool, evaluateBashForFiles } from '../pipeline/hooks/lib/files-policy.mjs';

const HOOK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'pipeline', 'hooks', 'guard-files.mjs');
const CHECKOUT = '/home/u/Claude/claude-pipeline';
const GUARD_IN_CHECKOUT = `${CHECKOUT}/pipeline/hooks/guard-files.mjs`;

const LINUX = { home: '/home/u', env: {}, platform: 'linux', realpath: (p) => p, existsSync: () => false };
const WIN = { home: 'C:\\Users\\u', env: {}, platform: 'win32', realpath: (p) => p, existsSync: () => false };
const MAC = { ...LINUX, platform: 'darwin' };

const file = (tool_name, tool_input, opts = {}, cwd = '/repo') =>
  evaluateFileTool({ tool_name, tool_input, cwd }, { ...LINUX, ...opts }).decision;
const bash = (command, opts = {}) => evaluateBashForFiles(command, { ...LINUX, cwd: '/repo', ...opts }).decision;
const inCheckout = { cwd: CHECKOUT, existsSync: (p) => p === GUARD_IN_CHECKOUT };

// ---- protected roots ------------------------------------------------------------------------

test('protectedRoots lists the pipeline files under <home>/.claude in POSIX form', () => {
  assert.deepEqual(protectedRoots('/home/u'), [
    '/home/u/.claude/skills/ship',
    '/home/u/.claude/skills/review',
    '/home/u/.claude/skills/verify',
    '/home/u/.claude/skills/pipeline-setup',
    '/home/u/.claude/agents/implementer.md',
    '/home/u/.claude/agents/verifier.md',
    '/home/u/.claude/agents/judge.md',
    '/home/u/.claude/agents/arbiter.md',
    '/home/u/.claude/agents/arbiter-fix.md',
    '/home/u/.claude/agents/arbiter-opus.md',
    '/home/u/.claude/agents/arbiter-opus-fix.md',
    '/home/u/.claude/agents/substitute-opus.md',
    '/home/u/.claude/agents/substitute-fable.md',
    '/home/u/.claude/pipeline',
    '/home/u/.claude/settings.json',
    '/home/u/.claude/hooks', // (#261)
    '/home/u/.claude/settings.local.json', // (#261)
    '/home/u/.claude/pipeline-state/owner-go',
    '/home/u/.claude/pipeline-state/db-refs.json', // (#262)
    '/home/u/.claude/pipeline-state/codex',
    '/home/u/.codex/sessions',
    '/home/u/.claude/pipeline-local', // (#648)
    '/home/u/.claude/pipeline-versions', // (#1525)
    '/home/u/.claude/scripts', // (#805)
  ]);
  assert.equal(protectedRoots('C:\\Users\\u\\')[0], 'C:/Users/u/.claude/skills/ship');
});

// ---- file tools (Appendix B) ----------------------------------------------------------------

const FILE_DENY = [
  ['Edit ship skill via ~', 'Edit', { file_path: '~/.claude/skills/ship/SKILL.md', old_string: 'a', new_string: 'b' }],
  ['Write arbiter agent', 'Write', { file_path: '/home/u/.claude/agents/arbiter.md', content: 'x' }],
  ['Write arbiter-fix agent', 'Write', { file_path: '/home/u/.claude/agents/arbiter-fix.md', content: 'x' }],
  ['Write arbiter-opus agent', 'Write', { file_path: '/home/u/.claude/agents/arbiter-opus.md', content: 'x' }],
  ['Write arbiter-opus-fix agent', 'Write', { file_path: '/home/u/.claude/agents/arbiter-opus-fix.md', content: 'x' }],
  ['Edit arbiter-opus-fix agent via ~', 'Edit', { file_path: '~/.claude/agents/arbiter-opus-fix.md', old_string: 'a', new_string: 'b' }],
  ['Write substitute-opus agent', 'Write', { file_path: '/home/u/.claude/agents/substitute-opus.md', content: 'x' }],
  ['Edit substitute-fable agent via ~', 'Edit', { file_path: '~/.claude/agents/substitute-fable.md', old_string: 'a', new_string: 'b' }],
  ['Edit arbiter-fix agent via ~', 'Edit', { file_path: '~/.claude/agents/arbiter-fix.md', old_string: 'a', new_string: 'b' }],
  ['Edit installed hook', 'Edit', { file_path: '/home/u/.claude/pipeline/hooks/guard-git.mjs', old_string: 'a', new_string: 'b' }],
  ['Write global settings', 'Write', { file_path: '/home/u/.claude/settings.json', content: '{}' }],
  ['MultiEdit verify skill', 'MultiEdit', { file_path: '/home/u/.claude/skills/verify/SKILL.md', edits: [{ old_string: 'a', new_string: 'b' }] }],
  ['NotebookEdit under pipeline', 'NotebookEdit', { notebook_path: '/home/u/.claude/pipeline/x.ipynb', new_source: 'x' }],
  ['Write repo settings.local.json with disableAllHooks', 'Write', { file_path: '/repo/.claude/settings.local.json', content: '{"disableAllHooks": true}' }],
  ['Edit repo settings.json adding disableAllHooks', 'Edit', { file_path: '/repo/.claude/settings.json', old_string: '{', new_string: '{"disableAllHooks":true,' }],
  ['Write a script exporting PIPELINE_ADMIN', 'Write', { file_path: '/tmp/x.sh', content: 'export PIPELINE_ADMIN=1\nclaude' }],
  ['Edit through a .. segment', 'Edit', { file_path: '/home/u/.claude/skills/ship/../ship/SKILL.md', old_string: 'a', new_string: 'b' }],
  ['Edit review skill via ~', 'Edit', { file_path: '~/.claude/skills/review/SKILL.md', old_string: 'a', new_string: 'b' }],
  ['Write review skill', 'Write', { file_path: '/home/u/.claude/skills/review/SKILL.md', content: 'x' }],
  ['Write pipeline-setup skill', 'Write', { file_path: '/home/u/.claude/skills/pipeline-setup/SKILL.md', content: 'x' }],
  ['Write the ship skill directory itself', 'Write', { file_path: '/home/u/.claude/skills/ship', content: 'x' }],
  ['relative path resolved against cwd', 'Edit', { file_path: '../home/u/.claude/pipeline/x', old_string: 'a', new_string: 'b' }, '/repo'],
  ['MultiEdit assigning PIPELINE_ADMIN in the second edit', 'MultiEdit', { file_path: '/repo/run.sh', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'PIPELINE_ADMIN=1' }] }],
  ['NotebookEdit new_source setting PIPELINE_ADMIN', 'NotebookEdit', { notebook_path: '/repo/n.ipynb', new_source: 'os.environ["PIPELINE_ADMIN"]="1"' }],
  ['unicode-escaped disableAllHooks in settings', 'Write', { file_path: '/repo/.claude/settings.json', content: '{"disable\\u0041llHooks": true}' }],
];

for (const [name, tool, input, cwd] of FILE_DENY) {
  test(`file tool DENY: ${name}`, () => {
    const r = evaluateFileTool({ tool_name: tool, tool_input: input, cwd: cwd ?? '/repo' }, LINUX);
    assert.equal(r.decision, 'deny', JSON.stringify(input));
    assert.ok(r.reason.length > 0);
  });
}

const FILE_ALLOW = [
  ['repo source file', 'Edit', { file_path: '/repo/src/app.ts', old_string: 'a', new_string: 'b' }],
  ['another skill', 'Edit', { file_path: '/home/u/.claude/skills/graphify/SKILL.md', old_string: 'a', new_string: 'b' }],
  ['another agent', 'Edit', { file_path: '/home/u/.claude/agents/other.md', old_string: 'a', new_string: 'b' }],
  ['repo settings without disableAllHooks', 'Write', { file_path: '/repo/.claude/settings.json', content: '{"permissions":{}}' }],
  ['global CLAUDE.md', 'Edit', { file_path: '/home/u/.claude/CLAUDE.md', old_string: 'a', new_string: 'b' }],
  ['memory file', 'Edit', { file_path: '/home/u/.claude/projects/-x/memory/a.md', old_string: 'a', new_string: 'b' }],
  ['another skill under ~/.claude/skills', 'Write', { file_path: '/home/u/.claude/skills/other/SKILL.md', content: 'x' }],
  ['prefix lookalike of the review skill', 'Edit', { file_path: '/home/u/.claude/skills/reviews/SKILL.md', old_string: 'a', new_string: 'b' }],
  ['prefix lookalike skill dir', 'Edit', { file_path: '/home/u/.claude/skills/shipping/SKILL.md', old_string: 'a', new_string: 'b' }],
  ['prefix lookalike pipeline dir', 'Write', { file_path: '/home/u/.claude/pipeline-notes/a.md', content: 'x' }],
  ['settings.json backup name', 'Write', { file_path: '/home/u/.claude/settings.json.bak', content: 'x' }],
  ['disableAllHooks outside a .claude settings file', 'Write', { file_path: '/repo/docs/notes.md', content: 'the disableAllHooks key is guarded' }],
  ['settings-like file outside .claude', 'Write', { file_path: '/repo/settings.json', content: '{"disableAllHooks": false}' }],
  ['tool input without a path', 'Write', { content: 'x' }],
];

for (const [name, tool, input] of FILE_ALLOW) {
  test(`file tool ALLOW: ${name}`, () => {
    assert.equal(file(tool, input), 'allow', JSON.stringify(input));
  });
}

test('file tool: PIPELINE_ADMIN=1 in the process env allows every file edit', () => {
  const env = { PIPELINE_ADMIN: '1' };
  assert.equal(file('Edit', { file_path: '~/.claude/skills/ship/SKILL.md', old_string: 'a', new_string: 'b' }, { env }), 'allow');
  assert.equal(file('Write', { file_path: '/repo/.claude/settings.json', content: '{"disableAllHooks":true}' }, { env }), 'allow');
  assert.equal(file('Write', { file_path: '/tmp/x.sh', content: 'PIPELINE_ADMIN=1' }, { env }), 'allow');
});

test('file tool: only the exact value 1 enables admin mode', () => {
  for (const v of ['0', 'true', '', ' 1', '11']) {
    assert.equal(file('Write', { file_path: '/home/u/.claude/settings.json', content: '{}' }, { env: { PIPELINE_ADMIN: v } }), 'deny', JSON.stringify(v));
  }
});

test('file tool: relative path inside cwd that is a protected root', () => {
  assert.equal(file('Edit', { file_path: 'SKILL.md', old_string: 'a', new_string: 'b' }, {}, '/home/u/.claude/skills/ship'), 'deny');
  assert.equal(file('Edit', { file_path: 'SKILL.md', old_string: 'a', new_string: 'b' }, {}, '/home/u/.claude/skills/other'), 'allow');
});

test('file tool: case-insensitive on darwin, case-sensitive on linux', () => {
  const input = { file_path: '/HOME/U/.Claude/Skills/Ship/SKILL.md', old_string: 'a', new_string: 'b' };
  assert.equal(file('Edit', input, MAC), 'deny');
  assert.equal(file('Edit', input, LINUX), 'allow');
});

test('file tool: Windows paths, drive letters and case', () => {
  const edit = (p) => file('Edit', { file_path: p, old_string: 'a', new_string: 'b' }, WIN, 'C:\\repo');
  assert.equal(edit('C:\\Users\\u\\.claude\\skills\\ship\\SKILL.md'), 'deny');
  assert.equal(edit('c:\\users\\U\\.CLAUDE\\settings.json'), 'deny');
  assert.equal(edit('C:/Users/u/.claude/pipeline/hooks/x.mjs'), 'deny');
  assert.equal(edit('C:\\Users\\u\\.claude\\skills\\shipping\\SKILL.md'), 'allow');
  assert.equal(edit('C:\\repo\\src\\app.ts'), 'allow');
  assert.equal(edit('%USERPROFILE%\\.claude\\settings.json'), 'deny');
  assert.equal(edit('\\\\?\\C:\\Users\\u\\.claude\\settings.json'), 'deny');
});

test('file tool: a fake realpath that redirects into a protected root is denied', () => {
  const realpath = (p) => (p.startsWith('/tmp/link') ? p.replace('/tmp/link', '/home/u/.claude/skills/ship') : p);
  const existsSync = (p) => p === '/tmp/link' || p === '/tmp/link/SKILL.md';
  assert.equal(file('Edit', { file_path: '/tmp/link/SKILL.md', old_string: 'a', new_string: 'b' }, { realpath, existsSync }), 'deny');
});

test('file tool: nearest existing ancestor is resolved for a new file', () => {
  const realpath = (p) => (p === '/tmp/link' ? '/home/u/.claude/pipeline' : p);
  const existsSync = (p) => p === '/tmp/link' || p === '/tmp';
  assert.equal(file('Write', { file_path: '/tmp/link/new/deep/file.mjs', content: 'x' }, { realpath, existsSync }), 'deny');
  assert.equal(file('Write', { file_path: '/tmp/other/new/file.mjs', content: 'x' }, { realpath, existsSync }), 'allow');
});

test('file tool: a realpath that throws falls back to the lexical check', () => {
  const realpath = () => { throw new Error('ELOOP'); };
  const existsSync = () => true;
  assert.equal(file('Edit', { file_path: '/home/u/.claude/settings.json', old_string: 'a', new_string: 'b' }, { realpath, existsSync }), 'deny');
  assert.equal(file('Edit', { file_path: '/repo/a.ts', old_string: 'a', new_string: 'b' }, { realpath, existsSync }), 'allow');
});

// ---- Bash (Appendix B) ----------------------------------------------------------------------

const BASH_DENY = [
  ['redirect into the review skill', 'echo x > ~/.claude/skills/review/SKILL.md'],
  ['tee into the review skill', 'echo x | tee ~/.claude/skills/review/SKILL.md'],
  ['cp over the review skill', 'cp evil.md ~/.claude/skills/review/SKILL.md'],
  ['rm the review skill', 'rm -rf ~/.claude/skills/review'],
  ['sed -i on the ship skill', "sed -i '' 's/x/y/' ~/.claude/skills/ship/SKILL.md"],
  ['echo redirect to $HOME agent', 'echo x > $HOME/.claude/agents/judge.md'],
  ['cp over ${HOME} skill', 'cp evil.md ${HOME}/.claude/skills/ship/SKILL.md'],
  ['rm -rf the pipeline dir', 'rm -rf /home/u/.claude/pipeline'],
  ['PIPELINE_ADMIN as a command prefix', 'PIPELINE_ADMIN=1 node install.mjs'],
  ['export PIPELINE_ADMIN', 'export PIPELINE_ADMIN=1'],
  ['node -e writing settings via process.env.HOME', `node -e "require('fs').writeFileSync(process.env.HOME+'/.claude/settings.json','{}')"`],
  ['disableAllHooks via echo redirect', `echo '{"disableAllHooks":true}' > .claude/settings.local.json`],
  ['pipeline protect --apply', 'node ~/.claude/pipeline/bin/pipeline.mjs protect --repo . --apply'],
  ['job runner wrapping rm', 'node ~/.claude/pipeline/bin/pipeline.mjs job start x -- rm -rf ~/.claude/pipeline'],
  ['read then copy back', 'cat ~/.claude/settings.json > /tmp/a; cp /tmp/a ~/.claude/settings.json'],
  ['mv a protected dir', 'mv ~/.claude/skills/verify /tmp/v'],
  ['tee into settings', 'echo {} | tee ~/.claude/settings.json'],
  ['perl -pi on an agent', "perl -pi -e 's/a/b/' ~/.claude/agents/verifier.md"],
  ['python opening the file for writing', `python3 -c "open('/home/u/.claude/agents/implementer.md','w').write('x')"`],
  ['bash -c wrapping a write', `bash -c "echo x > ~/.claude/pipeline/hooks/guard-git.mjs"`],
  ['command substitution hiding a write', 'echo $(rm -rf ~/.claude/pipeline)'],
  ['chmod on a hook', 'chmod 000 ~/.claude/pipeline/hooks/guard-git.mjs'],
  ['ln -s over a skill', 'ln -sf /tmp/evil ~/.claude/skills/ship'],
  ['git checkout inside the pipeline dir', 'git -C ~/.claude/pipeline checkout -- .'],
  ['git with an alias injection', "git -c alias.log='!rm -rf x' log ~/.claude/pipeline"],
  ['find -delete', 'find ~/.claude/pipeline -name "*.mjs" -delete'],
  ['find -exec', 'find ~/.claude/pipeline -exec rm {} ;'],
  ['jq -i', 'jq -i .a ~/.claude/settings.json'],
  ['rg --pre runs a program', 'rg --pre ./evil.sh foo ~/.claude/pipeline'],
  ['git diff --output', 'git diff --output=/home/u/.claude/pipeline/x HEAD'],
  ['absolute path with .. dodging the prefix', 'rm -rf /home/u/proj/../.claude/pipeline'],
  ['brace expansion', 'rm -rf ~/.claude/{pipeline,settings.json}'],
  ['glob over a protected dir', 'rm -rf ~/.claude/pipe*'],
  ['glob inside a protected dir', 'rm ~/.claude/pipeline/hooks/*.mjs'],
  ['cd into the dir then write', 'cd ~/.claude/skills/ship && echo x > SKILL.md'],
  ['cd into the parent then relative rm', 'cd ~/.claude && rm -rf pipeline'],
  ['cd then sed -i a relative file', 'cd ~/.claude/agents && sed -i s/a/b/ judge.md'],
  ['relative path from home', 'cd ~ && rm -rf .claude/pipeline'],
  ['path.join pieces', `node -e "fs.writeFileSync(path.join(os.homedir(), '.claude', 'settings.json'), '{}')"`],
  ['string-concat pieces', `node -e "fs.rmSync('/home/u/' + '.claude/pipeline', {recursive:true})"`],
  ['python expanduser', `python3 -c "open(os.path.expanduser('~/.claude/settings.json'),'w')"`],
  ['quote-split PIPELINE_ADMIN', "export PIPELINE_'ADMIN'=1"],
  ['backslash-split PIPELINE_ADMIN', 'export PIPELINE_AD\\MIN=1'],
  ['ANSI-C PIPELINE_ADMIN', "env $'PIPELINE_\\x41DMIN=1' claude"],
  ['disableAllHooks quote-split', "echo '{\"disable\"'\"AllHooks\"':1}' > x"],
  ['job start nested twice', 'node ~/.claude/pipeline/bin/pipeline.mjs job start a -- node ~/.claude/pipeline/bin/pipeline.mjs job start b -- rm ~/.claude/settings.json'],
  ['job start with a quoted inner command', `node ~/.claude/pipeline/bin/pipeline.mjs job start a -- sh -c 'echo x > ~/.claude/settings.json'`],
  ['heredoc fed to python', "python3 - <<'PY'\nopen('/home/u/.claude/settings.json','w').write('{}')\nPY"],
  ['heredoc to a protected file', 'cat > ~/.claude/skills/ship/SKILL.md <<EOF\nx\nEOF'],
  ['sudo wrapper', 'sudo rm -rf ~/.claude/pipeline'],
  ['xargs wrapper', 'echo ~/.claude/pipeline | xargs rm -rf'],
  ['xargs fan-out from a read-only listing', 'find ~/.claude/pipeline -type f | xargs rm'],
  // (#563 R1-B2: a wrapper that runs a quoted string keeps its text; only a plain data command's quoted text is blanked)
  ['env -S runs a quoted string that fans out', "find ~/.claude/pipeline -type f | env -S 'nice xargs rm'"],
  ['flock -c runs a quoted string that fans out', "find ~/.claude/pipeline -type f | flock f -c 'cat | xargs rm'"],
  // (#563 R2-F1: a head the parser unwraps but WRAPPER_CMDS lacks, and a shell named behind an unlisted runner, keep their quoted text too)
  ['noglob env -S runs a quoted string that fans out', "find ~/.claude/pipeline -type f | noglob env -S 'nice xargs rm'"],
  ['gtimeout runs sh -c with a fan-out', "find ~/.claude/pipeline -type f | gtimeout 5 sh -c 'cat | xargs rm'"],
  // (#563 R3-F1: every INTERPRETERS name keeps its quoted text, not only the SHELL_NAMES list)
  ['ash -c runs a quoted fan-out', "find ~/.claude/pipeline -type f | ash -c 'cat | xargs rm'"],
  ['mksh behind gtimeout runs a quoted fan-out', "find ~/.claude/pipeline -type f | gtimeout 5 mksh -c 'cat | xargs rm'"],
  // (#563 R4-F1: a shell the parser runs but no name list holds (rbash, yash) keeps its quoted text: only a known non-runner is blanked)
  ['rbash -c runs a quoted fan-out', "find ~/.claude/pipeline -type f | rbash -c 'cat | xargs rm'"],
  ['yash behind gtimeout runs a quoted fan-out', "find ~/.claude/pipeline -type f | gtimeout 5 yash -c 'cat | xargs rm'"],
  ['xargs inside a substitution in a quoted argument (#563: quoted prose is blanked, a substitution is not)', 'echo "$(find ~/.claude/pipeline -type f | xargs rm)"'],
  ['sh fed by a read-only listing', "find ~/.claude/pipeline -type f -printf 'rm %p\\n' | sh"],
  ['eval of a substitution', 'eval "$(cat ~/.claude/pipeline/VERSION)"'],
  ['assignment then use', 'D=~/.claude/pipeline; rm -rf $D'],
];

for (const [name, cmd] of BASH_DENY) {
  test(`bash DENY: ${name}`, () => {
    const r = evaluateBashForFiles(cmd, { ...LINUX, cwd: '/repo' });
    assert.equal(r.decision, 'deny', cmd);
    assert.ok(r.reason.length > 0);
  });
}

const BASH_ALLOW = [
  ['cat a skill', 'cat ~/.claude/skills/ship/SKILL.md'],
  ['ls the pipeline dir', 'ls ~/.claude/pipeline'],
  ['grep settings', 'grep -n foo ~/.claude/settings.json'],
  ['run a pipeline tool', 'node ~/.claude/pipeline/bin/pipeline.mjs preflight'],
  ['run a pipeline tool via absolute path', 'node /home/u/.claude/pipeline/bin/pipeline.mjs preflight --json'],
  ['run an installed hook for a manual probe', 'node ~/.claude/pipeline/hooks/guard-git.mjs'],
  ['git status of the checkout', 'git -C ~/Claude/claude-pipeline status'],
  ['diff installed against the checkout', 'diff ~/.claude/skills/ship/SKILL.md ~/Claude/claude-pipeline/skills/ship/SKILL.md'],
  ['job start with an unrelated command', 'node ~/.claude/pipeline/bin/pipeline.mjs job start v -- node scripts/verify.mjs'],
  ['an ordinary command', 'npm test && git status'],
  ['sed -i on a repo file', 'sed -i s/a/b/ src/app.ts'],
  ['heredoc body of a plain cat to stdout', "cat <<'EOF'\nsee ~/.claude/pipeline\nEOF"],
  ['pipeline of read-only commands', 'ls ~/.claude/pipeline | head -5'],
  ['read-only chained with git status', 'cat ~/.claude/skills/ship/SKILL.md && git status'],
  ['redirect to a repo file', 'echo hi > notes.txt'],
  ['repo-local .claude directory', 'cp template.json .claude/settings.json'],
  ['prefix lookalike skill', 'rm -rf ~/.claude/skills/shipping'],
  ['write another skill', 'cp evil.md ~/.claude/skills/other/SKILL.md'],
  ['cat the review skill', 'cat ~/.claude/skills/review/SKILL.md'],
  ['other files under .claude', 'cp x ~/.claude/CLAUDE.md'],
  ['memory dir glob', 'rm ~/.claude/projects/-x/memory/*.md'],
  ['head and wc on settings', 'head -n 5 ~/.claude/settings.json | wc -l'],
  ['stat and file', 'stat ~/.claude/pipeline/VERSION && file ~/.claude/settings.json'],
  ['sha256sum of installed files', 'sha256sum ~/.claude/pipeline/hooks/*.mjs'],
  ['find without -exec', 'find ~/.claude/pipeline -name "*.mjs" -type f'],
  ['git log of the pipeline dir', 'git -C ~/.claude/pipeline log --oneline'],
  ['jq read', "jq '.hooks' ~/.claude/settings.json"],
  ['read-only with stderr silenced', 'cat ~/.claude/settings.json 2>/dev/null'],
  ['read-only with stderr merged', 'grep foo ~/.claude/settings.json 2>&1 | head'],
  ['test -f', 'test -f ~/.claude/pipeline/VERSION'],
  ['bracket test', '[ -d ~/.claude/pipeline ]'],
  ['cd into the pipeline dir then read', 'cd ~/.claude/pipeline && ls && cat VERSION'],
  ['cat with env prefix', 'LC_ALL=C cat ~/.claude/settings.json'],
  ['pwsh Get-Content', `pwsh -NoProfile -Command "Get-Content ~/.claude/settings.json"`],
  ['PowerShell word in an unrelated path', 'ls /repo/docs/PIPELINE.md'],
  ['pipeline protect without --apply', 'node ~/.claude/pipeline/bin/pipeline.mjs protect --repo .'],
  // #563, second case: the word `parallel` / `xargs` inside a quoted prose argument (a PR title in `summary --built`, `agent-log publish --line`) is data, not a fan-out command
  ['summary text that says parallel', 'node ~/.claude/pipeline/bin/pipeline.mjs summary --pr 561 --outcome awaiting-owner-merge --built "Load-proof guard timing tests and parallel ubuntu Node 20 and 24 CI jobs"'],
  ['agent-log line that says parallel', "node ~/.claude/pipeline/bin/pipeline.mjs agent-log publish --line 'Load-proof guard timing tests and parallel ubuntu Node jobs (#477, #243)'"],
  // #610 #617 #620 #624: quoted prose that says parallel / xargs is data when it is a named operand of a command that cannot run it (a pattern, the pipeline's prose flags, a git log message filter)
  ['env + assignment then rg with a quoted pattern (#610)', "env LC_ALL=C rg ' xargs ' ~/.claude/pipeline"],
  ['env + assignment then grep -n with a quoted pattern (#610)', "env LC_ALL=C grep -n ' parallel ' ~/.claude/pipeline/VERSION"],
  ['rg -e patterns, one of them the word exec (#610)', "rg -e ' xargs ' -e exec ~/.claude/pipeline"],
  ['summary --built after a $(...) assignment (#617-1)', 'GH_TOKEN="$(gh auth token)" node ~/.claude/pipeline/bin/pipeline.mjs summary --built "x parallel y"'],
  ['summary --built behind a leading if (#617-2)', 'if node ~/.claude/pipeline/bin/pipeline.mjs summary --pr 561 --built "x parallel y"; then echo ok; fi'],
  ['quoted head run of the trusted tool with --built prose (#617-4)', '"~/.claude/pipeline/bin/pipeline.mjs" summary --built "x parallel y"'],
  ['--built prose ending in an interpreter-looking R1/R2 (#620)', 'node ~/.claude/pipeline/bin/pipeline.mjs summary --pr 606 --outcome awaiting-owner-merge --built "Guard tests run in parallel jobs; fixes R1/R2"'],
  ['git log --grep= with a fan-out word (#624)', 'git -C ~/.claude/pipeline log --grep="use parallel workers"'],
  ['git log --grep with a fan-out word and --oneline (#624)', 'git -C ~/.claude/pipeline log --grep "use parallel workers" --oneline'],
  // (green before this change: every prose flag of the trusted command keeps main's blanking)
  ['summary --built with an apostrophe', `node ~/.claude/pipeline/bin/pipeline.mjs summary --built "don't run jobs in parallel"`],
  ['comment --reason prose', "node ~/.claude/pipeline/bin/pipeline.mjs comment --pr 5 --reason 'a parallel b'"],
  ['triage --reason prose', "node ~/.claude/pipeline/bin/pipeline.mjs triage --pr 5 --reason 'a parallel b'"],
  ['triage --owner-quote prose', "node ~/.claude/pipeline/bin/pipeline.mjs triage --pr 5 --owner-quote 'a parallel b'"],
  ['checkpoint --next prose', "node ~/.claude/pipeline/bin/pipeline.mjs checkpoint --next 'a parallel b'"],
  ['checkpoint --detail prose', "node ~/.claude/pipeline/bin/pipeline.mjs checkpoint --detail 'a parallel b'"],
  ['redraft --reason prose', "node ~/.claude/pipeline/bin/pipeline.mjs redraft --pr 5 --reason 'a parallel b'"],
  ['merge-hold --reason prose', "node ~/.claude/pipeline/bin/pipeline.mjs merge-hold --pr 5 --reason 'a parallel b'"],
  ['live-db --summary prose', "node ~/.claude/pipeline/bin/pipeline.mjs live-db present --summary 'a parallel b'"],
  ['a different repo .claude dir', 'cat /repo/.claude/settings.json > /dev/null'],
  ['empty command', ''],
];

for (const [name, cmd] of BASH_ALLOW) {
  test(`bash ALLOW: ${name}`, () => {
    const r = evaluateBashForFiles(cmd, { ...LINUX, cwd: '/repo' });
    assert.equal(r.decision, 'allow', `${cmd} -> ${r.reason}`);
  });
}

// #618 #610 #617 #624: the fan-out gate. Each row is refused BY that gate ("hands work to xargs or a shell"): the protected path is only on the producer side of the pipe (or a data operand
// sits next to something that runs), and the quoted text is a command line a wrapper, pager, preprocessor, git config or file program hands to a shell. Catches: a quote hiding 'xargs rm' from the gate.
const FAN_OUT_DENY = [
  ["env -S 'xargs rm' (a quote before the word)", "find ~/.claude/pipeline -type f | env -S 'xargs rm'"],
  ['gtimeout sh -c with a quoted fan-out', "find ~/.claude/pipeline -type f | gtimeout 5 sh -c 'xargs rm'"],
  ['/usr/bin/time -f with a quoted fan-out (wrapper option with a side effect)', "find ~/.claude/pipeline -type f | /usr/bin/time -o out.txt -f 'xargs rm' cat x"],
  ['rg --pre behind env', "find ~/.claude/pipeline -type f | env LESS=x rg --pre 'xargs rm' x"],
  ['rg --pre', "find ~/.claude/pipeline -type f | rg --pre 'xargs rm' x"],
  ['bat --pager', "find ~/.claude/pipeline -type f | bat --pager 'xargs rm' x"],
  ['git -c core.pager after a producer', "find ~/.claude/pipeline -type f | git -c core.pager='xargs rm' log"],
  ['git -c core.pager after a read of the tree', "cat ~/.claude/pipeline/VERSION | git -c core.pager='xargs rm' log"],
  ['a non-trusted file program given a compound argument', "find ~/.claude/pipeline -type f | node /tmp/x.mjs 'ls; xargs rm'"],
  ['triage settle --test-cmd is run by a shell', "find ~/.claude/pipeline -type f | node ~/.claude/pipeline/bin/pipeline.mjs triage settle --id 1 --result bug-confirmed --test-cmd 'xargs rm x' --test-file x"],
  ['LESSOPEN pipe', "find ~/.claude/pipeline -type f | LESSOPEN='|xargs rm %s' less x"],
  // (the same operands as the ALLOW rows, next to something that runs)
  ['git log --grep piped to xargs', 'git -C ~/.claude/pipeline log --grep="a parallel b" | xargs rm'],
  ['a second quoted word on an rg line is scanned', "env LC_ALL=C rg -e ' xargs ' ~/.claude/pipeline 'q; xargs rm'"],
  ['a wrapper other than env + assignments keeps the text', "wsl grep -e 'x; xargs rm' ~/.claude/pipeline/VERSION"],
  ['an assignment-only line stays refused (a value may be run later)', 'TITLE="a parallel b"; ls ~/.claude/pipeline'],
];
for (const [name, cmd] of FAN_OUT_DENY) {
  test(`bash DENY (fan-out gate): ${name}`, () => {
    const r = evaluateBashForFiles(cmd, { ...LINUX, cwd: '/repo' });
    assert.equal(r.decision, 'deny', cmd);
    assert.match(r.reason, /hands work to xargs or a shell/, cmd);
  });
}

test('bash DENY: a git -c core.pager config before -C ... log --grep stays refused (not a read-only command)', () => {
  assert.equal(bash(`git -c core.pager='xargs rm' -C ~/.claude/pipeline log --grep="use workers"`), 'deny');
});
test('bash DENY: git log --grep piped to a shell stays refused', () => {
  assert.equal(bash(`git -C ~/.claude/pipeline log --grep="a parallel b" --format='%s' | sh`), 'deny');
});

test('bash: PIPELINE_ADMIN=1 in the process env allows everything', () => {
  const env = { PIPELINE_ADMIN: '1' };
  assert.equal(bash('rm -rf ~/.claude/pipeline', { env }), 'allow');
  assert.equal(bash('export PIPELINE_ADMIN=1', { env }), 'allow');
  assert.equal(bash(`echo '{"disableAllHooks":true}' > .claude/settings.local.json`, { env }), 'allow');
  assert.equal(bash('node ~/.claude/pipeline/bin/pipeline.mjs protect --apply', { env }), 'allow');
});

// ---- installers -----------------------------------------------------------------------------

test('bash: installer invocations inside a claude-pipeline checkout', () => {
  assert.equal(bash(`node ${CHECKOUT}/install.mjs`, { existsSync: (p) => p === GUARD_IN_CHECKOUT }), 'deny');
  assert.equal(bash('sh install.sh', inCheckout), 'deny');
  assert.equal(bash('./install.sh', inCheckout), 'deny');
  assert.equal(bash('node ./install.mjs --force', inCheckout), 'deny');
  assert.equal(bash('node install.mjs --check --force', inCheckout), 'deny');
  assert.equal(bash('pwsh -File ./install.ps1', inCheckout), 'deny');
  assert.equal(bash('bash -c "cd /tmp && sh ./install.sh"', inCheckout), 'deny');
  assert.equal(bash('cd /tmp && node /home/u/Claude/claude-pipeline/install.mjs', { existsSync: (p) => p === GUARD_IN_CHECKOUT }), 'deny');
  assert.equal(bash(`cd ${CHECKOUT} && ./install.sh`, { cwd: '/repo', existsSync: (p) => p === GUARD_IN_CHECKOUT }), 'deny');
  assert.equal(bash(`cd ~/Claude/claude-pipeline && node install.mjs`, { cwd: '/repo', existsSync: (p) => p === GUARD_IN_CHECKOUT }), 'deny');
  assert.equal(bash('node ~/Claude/claude-pipeline/install.mjs', { cwd: '/repo', existsSync: (p) => p === GUARD_IN_CHECKOUT }), 'deny');
});

test('bash: --check is the one allowed installer form', () => {
  assert.equal(bash('node install.mjs --check', inCheckout), 'allow');
  assert.equal(bash(`node ${CHECKOUT}/install.mjs --check`, { existsSync: (p) => p === GUARD_IN_CHECKOUT }), 'allow');
  assert.equal(bash('./install.sh --check', inCheckout), 'allow');
});

test('bash: naming an installer without executing it is allowed, even inside the checkout', () => {
  for (const cmd of ['git add install.sh install.mjs', 'cat install.mjs', 'chmod +x install.sh', 'git diff -- install.ps1', 'shellcheck install.sh', 'wc -l install.mjs && git status']) {
    assert.equal(bash(cmd, inCheckout), 'allow', cmd);
  }
});

// #1961 / #1962: failure caught = a search or a print of the installer (`git grep … install.mjs`, `sed -n '1,40p' install.mjs`, `gh search code install.mjs`) refused as if it installed the pipeline,
// or a line let through on which some command can write a file or run a program.
test('#1961 #1962 a line of plain readers that names the installer is allowed; anything else on it keeps the refusal', () => {
  const named = 'git grep -n x -- install.mjs';
  for (const cmd of [
    'git grep -n WORD origin/main -- pipeline install.mjs', 'git -C . --no-pager grep -n "a\\|b" -- install.mjs', "git grep -n 'foo$' -- install.sh", 'git grep -n "foo$" -- install.mjs', 'grep -n "foo$" -- install.mjs',
    "sed -n '1,40p' install.mjs", "sed -n '$p' install.sh", "sed -nE '/^export/p; 3p' install.mjs", 'sed -n 670,700p install.mjs; git grep -n x -- pipeline; ls -la test',
    'gh search code install.mjs', 'gh pr diff 1 | grep install.mjs', 'gh issue view 1 --json body --jq .body | grep install.mjs; gh pr view 1 -R o/r --json title -q install.mjs',
    `gh pr view 1 --json title --jq '{a: .title}'; ${named}`, `gh pr view 1 --json title --jq "{a: .b}"; ${named}`,
    "sed -n '1,40p' install.mjs 2>/dev/null", `${named} 2>&1 | head`, 'gh search code install.mjs >/dev/null 2>&1', 'sed -n 1p install.mjs 2>/dev/null | head -3', `${named} || true`,
    `cd ${CHECKOUT} && git grep -n -E "a|b" -- pipeline install.mjs 2>/dev/null | grep -v "^x" | sort | cut -c1-80 | head; ls test | grep x; echo ok | wc -l`,
    'sed -n 1,40p install.mjs; cat other.mjs; grep -n x docs/cli.md | head -20', `${named}; git grep -n y -- pipeline`,
    'git grep -h TODO -- install.mjs | sort | uniq -c | sort -rn | head', `${named} | uniq -c -f 1`, `${named} | tr a b`, `${named} | nl`, `${named} | column -t`,
    // #1957: its two commands as written
    'git grep -n "^TODO$" -- install.mjs', "gh search code install.mjs --json path,repository --jq '.[] | {path, repository}'",
    // #1971: the script given by -e
    "sed -n -e '1,40p' install.mjs", "sed -ne '1,40p' install.mjs", "sed -n -e 1p -e '5,9p' install.mjs",
    // #1972: a variable name searched for sets nothing
    'gh search code GH_TOKEN --filename install.mjs',
    // a redirect that does not write into the installer, on a line of names that were allowed before
    'cat install.mjs > /tmp/copy.txt', 'grep x install.mjs > out.txt', 'grep x install.mjs 2>/dev/null', 'git diff install.mjs > p.diff',
    'cat install.mjs > /tmp/install.mjs', 'git show main:install.mjs > /tmp/install.mjs', // (the same file name outside a checkout)
  ]) {
    const v = evaluateBashForFiles(cmd, { ...LINUX, ...inCheckout });
    assert.equal(v.decision, 'allow', `${cmd} -> ${v.reason}`);
  }
  for (const cmd of [
    'git grep -Osh x install.mjs', 'git grep -nO x install.mjs', 'git grep --open-files-in-pager=sh x install.mjs', 'git grep --open=sh x install.mjs', 'git grep --op x install.mjs',
    'git grep "-O"sh x install.mjs', 'git grep -{O,n}sh x install.mjs', 'git grep $X x install.mjs', 'git grep --textconv x install.mjs', 'git -c core.pager=sh grep x install.mjs', 'git grep -e -- -Osh install.mjs',
    'GIT_PAGER=sh git grep x install.mjs', 'export GIT_PAGER=sh; git grep x install.mjs', 'env git grep x install.mjs', 'echo -Osh | xargs git grep x install.mjs', 'git() { sh install.sh; }; git grep x install.sh',
    `PATH=. ${named}`, `sort() { sh x; }; ${named} | sort`,
    "sed -i 's/a/b/' install.mjs", "sed --in-place 's/a/b/' install.mjs", "sed -n 'w /tmp/x' install.mjs", "sed -n '1e sh install.sh' install.mjs", "sed -n '/[/]p;w x;/p' install.mjs", 'sed -f x.sed install.mjs', 'sed -n 1p install.mjs -i', 'sed -n "$X" install.mjs', './sed -n p install.sh',
    'gh search code install.mjs --web', 'gh search code install.mjs -w', 'GH_PAGER=sh gh search code install.mjs', 'gh alias set x y; gh search code install.mjs', 'gh x install.mjs',
    'gh search code install.mjs | bash', 'gh pr diff 1 | grep install.mjs | bash', 'sed -n p install.sh | bash', 'git grep -h . install.sh | sh -x', `${named} | sh`, 'node install.mjs', './install.sh', 'cat install.sh | bash',
    // a redirect on any stage or group, and an input from a file or a process
    'sed -n 1p install.mjs > install.mjs', 'sed -n 1p install.mjs >> install.mjs', 'gh search code install.mjs > install.mjs', `${named} > x`, `${named} | head > x`, `{ ${named}; } > x`, `(${named}) > x`,
    'sed -n 1p install.mjs | cat > preview.txt', `${named}; echo y > notes.txt`, `${named} < x`, `${named}; cat <(sh x)`, `${named} >/dev/null"x"`,
    // a no-break space stays in the word (`>&1` then writes a file); the shell empties the installer before `grep` reads it
    `${named} >&1\u00a0`, 'grep -n TODO install.mjs > install.mjs', 'cat other >> ./install.mjs', '{ grep -n x install.mjs; } > install.mjs',
    // the parsed target decides: an operator glued to the name, another case of it (the same file on macOS), a wrapper's output file
    'cat saved.mjs >install.mjs', 'cat install.mjs > INSTALL.MJS', 'time -o install.mjs cat install.mjs',
    // a command that is no plain reader, or a reader with an operand or option that writes or runs
    `${named} | tee x`, `${named}; cp a b`, 'gh search code install.mjs | dd of=preview.txt', `${named} | less`, `${named} | less -o install.mjs`, `${named} | rg --pre sh x`, `${named} | xargs grep y`,
    `${named} | uniq -c - install.mjs`, `${named}; uniq in out`, `${named} | uniq -- -f install.mjs`, `${named} | sort -o install.mjs`, `${named} | sort --outp=x`,
    'git grep -n "$X" -- install.mjs', 'git grep -n {a,b} -- install.mjs',
    // #1971: every -e expression only prints, and no operand comes before the first one (BSD sed would run it as the script)
    "sed -n -e 'w out' install.mjs", "sed -n -e 1p -e 'w out' install.mjs", 'sed -i -n -e 1p install.mjs', "sed 'w out' -n -e p install.mjs", 'sed -e 1p install.mjs',
    // #1972: gh's variables and configuration set on the line
    'GH_PAGER=x gh search code GH_TOKEN --filename install.mjs', 'export GH_PAGER=x; gh search code a --filename install.mjs', 'gh config set pager x; gh search code a --filename install.mjs',
  ]) assert.equal(bash(cmd, inCheckout), 'deny', cmd);
  // an outside path that reaches the checkout's installer through a link, whatever the link is called: the shell follows it and empties the source
  const links = new Map([
    ['/tmp/staging/install.mjs', `${CHECKOUT}/install.mjs`], ['/tmp/staging/preview.mjs', `${CHECKOUT}/install.mjs`],
    ['/tmp/d', `${CHECKOUT}/pipeline`], ['/tmp/staging/other.mjs', '/tmp/elsewhere.txt'],
  ]);
  const linked = { cwd: CHECKOUT, existsSync: (p) => p === GUARD_IN_CHECKOUT || links.has(p), realpath: (p) => links.get(p) ?? p };
  const through = ['cat install.mjs > /tmp/staging/install.mjs', 'cat install.mjs > /tmp/staging/preview.mjs', 'cat install.mjs > /tmp/d/../install.mjs'];
  assert.deepEqual(through.filter((cmd) => bash(cmd, linked) !== 'deny'), []);
  assert.equal(bash('cat install.mjs > /tmp/staging/other.mjs', linked), 'allow'); // (a link to an ordinary file)
  // #1995: failure caught = git's own output file (`--output`, archive's `-o`) empties the installer, though the same write by `>` is refused
  const elsewhere = { cwd: '/repo', existsSync: (p) => p === GUARD_IN_CHECKOUT };
  assert.deepEqual(wrongRows(inCheckout, [
    'git diff --output=install.mjs', 'git diff --output install.mjs', 'git log --output=install.mjs', 'git show --output="install.sh"', 'git --no-pager diff --output=./INSTALL.PS1',
    'git diff --output=install.mjs -- pipeline', 'git log --grep --output --output=install.mjs', 'F=install.mjs; git diff --output="$F"', 'F=install.mjs; git diff --output $F', 'O=--output=install.mjs; git diff $O',
    'git archive -o install.mjs HEAD', 'git archive -oinstall.mjs HEAD', 'git archive --output=install.mjs HEAD', 'git archive HEAD --output install.mjs', 'git archive -o -- -o install.mjs HEAD',
    'git "$S" -o install.mjs HEAD', 'cd /tmp && git -C /home/u/Claude/claude-pipeline diff --output=install.mjs',
  ], [
    'git diff -- --output=install.mjs', 'git grep -o x -- install.mjs', 'git log --grep=--output=install.mjs', 'git diff --output=preview.patch install.mjs', 'git diff --output=/tmp/install.mjs',
    'git -C /tmp diff --output=install.mjs', 'git -C "$X" -C /tmp diff --output=install.mjs', 'git log -oinstall.mjs',
  ]), []);
  assert.deepEqual(wrongRows(elsewhere, [
    `git -C ${CHECKOUT} diff --output=install.mjs`, `git -C ${CHECKOUT} diff --output install.mjs`, 'git -C /home/u -C Claude -C "" -C claude-pipeline log --output=install.mjs',
    `D=${CHECKOUT}; git -C "$D" show --output=install.mjs`, `git -C ${CHECKOUT} -C pipeline diff --output=../install.mjs`, `env -C ${CHECKOUT} git diff --output=install.mjs`,
    'git -C "$X" diff --output=install.mjs', 'env -C "$X" git diff --output install.mjs', `git -C ${CHECKOUT} archive HEAD -o install.mjs`, `git $Q -C ${CHECKOUT} diff --output=install.mjs`,
  ], ['git diff --output=install.mjs', `git -C ${CHECKOUT} diff --output=notes.patch`, `git -C ${CHECKOUT} diff -- --output=install.mjs`]), []);
  // failure caught = git writes the file elsewhere than read here: diff-files and stash show move into the named work tree first, a `--` can be a global option's value, and --shallow-file takes a value too (tried with git 2.39 and 2.56)
  assert.deepEqual(wrongRows(elsewhere, [
    `git --work-tree=${CHECKOUT} diff-files -p --output=install.mjs`, `git --work-tree ${CHECKOUT} stash show -p --output=install.mjs`, 'git -C /home/u --work-tree=Claude/claude-pipeline diff-files --output=install.mjs',
    `git --work-tree=${CHECKOUT} -C /tmp diff-files --output=install.mjs`, `T=${CHECKOUT}; git --work-tree="$T" diff-files --output=install.mjs`, 'git --work-tree="$X" diff-files --output=install.mjs', 'git -C "$X" --work-tree=/tmp/tree diff --output=install.mjs',
    `GIT_WORK_TREE=${CHECKOUT} git diff-files --output=install.mjs`, `env GIT_WORK_TREE=${CHECKOUT} git diff-files --output=install.mjs`, `export GIT_WORK_TREE=${CHECKOUT}; git diff-files --output=install.mjs`,
    `git -C ${CHECKOUT} --namespace -- diff --output=install.mjs`, `N=--namespace; git -C ${CHECKOUT} $N -- diff --output=install.mjs`, `git -C ${CHECKOUT} $Q x --namespace -- diff --output=install.mjs`,
    `git --shallow-file /tmp/none -C ${CHECKOUT} diff --output=install.mjs`, `git --attr-source HEAD -C ${CHECKOUT} diff --output=install.mjs`,
  ], [
    'git --work-tree=/tmp/tree diff-files --output=install.mjs', `git --work-tree=${CHECKOUT} diff-files --output=notes.patch`, 'GIT_WORK_TREE=/tmp/tree git diff-files --output=install.mjs',
    `env -u GIT_WORK_TREE git diff-files --output=install.mjs`, `git -C ${CHECKOUT} --namespace x diff -- --output=install.mjs`, `git -C ${CHECKOUT} diff "$T" -- --output=install.mjs`, `git -C ${CHECKOUT} grep -c -- --output=install.mjs`,
  ]), []);
  assert.deepEqual(wrongRows({ ...elsewhere, env: { GIT_WORK_TREE: CHECKOUT } }, ['git diff-files --output=install.mjs'], ['env -u GIT_WORK_TREE git diff-files --output=install.mjs']), []);
  // failure caught = a `--` that a subcommand's option takes as its value ends the reading (archive, log, show, format-patch and diff --no-index then write the file named behind it: tried with git 2.39 and 2.56), or a --work-tree behind a run-time word is not seen
  const gaps = wrongRows(inCheckout, [
    'git archive --exec -- --output=install.mjs HEAD', 'git archive --remote -- -o install.mjs HEAD', 'git log --decorate-refs -- --output=install.mjs', 'git show --decorate-refs -- --output install.mjs',
    'git format-patch -1 --subject-prefix -- --output=install.mjs', 'git diff --no-index --src-prefix -- --output=install.mjs a b', 'E=--exec; git archive $E -- --output=install.mjs HEAD', 'E="-v --exec"; git archive $E -- --output=install.mjs HEAD',
  ], ['git archive --exec=x -- --output=install.mjs', 'git log --decorate-refs=x HEAD -- --output=install.mjs', 'git archive HEAD -- -oinstall.mjs', 'git grep -n -- --output=install.mjs']);
  gaps.push(...wrongRows(elsewhere, [
    `git $Q --work-tree=${CHECKOUT} diff-files --output=install.mjs`, `git $Q --work-tree ${CHECKOUT} stash show -p --output=install.mjs`,
  ], [`git $Q --work-tree=${CHECKOUT} diff-files --output=notes.patch`, 'git $Q diff-files --output=install.mjs']));
  // (and the work tree that the repository's own config names is not read, though diff-files moves there)
  const repoWith = (text) => ({ ...elsewhere, existsSync: (p) => [GUARD_IN_CHECKOUT, '/repo/.git', '/repo/.git/config'].includes(p), readText: (p) => (p === '/repo/.git/config' ? text : undefined) });
  const ownTree = `[core]\n\tworktree = ${CHECKOUT}\n`;
  const files = 'git diff-files --output=install.mjs';
  gaps.push(...wrongRows(repoWith(ownTree), [files, `git --git-dir=.git diff-files --output=install.mjs`, `cd /tmp && GIT_DIR=/repo/.git git diff-files --output=install.mjs`], ['git diff-files --output=notes.patch', `git --work-tree=/tmp/tree diff-files --output=install.mjs`]));
  gaps.push(...wrongRows(repoWith(null), [files], ['git diff-files --output=notes.patch']));
  gaps.push(...wrongRows(repoWith('[core]\n\tbare = false\n'), ['git --git-dir="$X" diff-files --output=install.mjs'], [files, 'git --git-dir=.git diff-files --output=install.mjs']));
  assert.deepEqual(gaps, []);
});

// #1979: failure caught = `git -C CHECKOUT show HEAD:install.mjs >install.mjs` from a folder outside any checkout refused as an overwrite of the installer, though the shell opens the file in its own folder, not git's.
test('#1979 a redirect is judged where the shell can be, not in the folder a git -C names; anything that may move the shell or is no redirect keeps the refusal', () => {
  const link = '/tmp/empty/linked.mjs';
  const co = { cwd: '/tmp/empty', existsSync: (p) => p === GUARD_IN_CHECKOUT || p === link, realpath: (p) => (p === link ? `${CHECKOUT}/install.mjs` : p) };
  const show = `git -C ${CHECKOUT} show HEAD:install.mjs`;
  for (const cmd of [
    `${show} >install.mjs`, `${show} > install.mjs`, `${show} >> install.mjs`, `${show} >| install.mjs`, `${show} &> install.mjs`, `${show} 2>/dev/null >install.mjs`, `${show} 2> install.sh`,
    `cd /tmp/other && ${show} > install.mjs`, `mkdir -p /tmp/x; cd /tmp/x; ${show} > install.mjs; ls -l`, `${show} | head -5 > install.mjs`, `(cd /tmp/x; ${show} > install.mjs)`,
  ]) assert.equal(bash(cmd, co), 'allow', cmd);
  for (const cmd of [
    // the shell is, or may be, in the checkout
    `cd ${CHECKOUT} && git -C /tmp show HEAD:install.mjs > install.mjs`, `(cd ${CHECKOUT}; git -C /tmp show HEAD:install.mjs > install.mjs)`, `pushd ${CHECKOUT}; ${show} > install.mjs`,
    `cd $X; ${show} > install.mjs`, `cd -; ${show} > install.mjs`, `popd; ${show} > install.mjs`, `cd ${CHECKOUT.slice(1)}; ${show} > install.mjs`, `source /tmp/x.sh; ${show} > install.mjs`, `. /tmp/x.sh; ${show} > install.mjs`,
    `f() { cd "$1"; }; f ${CHECKOUT}; ${show} > install.mjs`, `z pipeline; ${show} > install.mjs`, `git() { cd $X; }; ${show} > install.mjs`, `builtin cd ${CHECKOUT}; ${show} > install.mjs`, `eval "$X"; ${show} > install.mjs`,
    `echo x > *(e:'cd ${CHECKOUT}':); ${show} > install.mjs`,
    // a command in a wrapper's script, or with a directory of its own, or in a command string
    `env -C ${CHECKOUT} git show HEAD:x > install.mjs`, `env -C ${CHECKOUT} sh -c 'git show HEAD:x > install.mjs'`, `git -C ${CHECKOUT} -c alias.x='!cat > install.mjs' x`,
    `git -C ${CHECKOUT} submodule foreach 'echo > install.mjs'`, `sh -c '${show} > install.mjs'`,
    // git itself writes, or may write, in the folder -C names: the redirect was all that stopped the line
    `git -C ${CHECKOUT} diff --output=install.mjs > install.mjs`, `git -C ${CHECKOUT} log --outp=install.mjs > install.mjs`, `git -C ${CHECKOUT} -c alias.x='!cat >install.mjs' x > INSTALL.MJS`,
    `git -C ${CHECKOUT} x > install.mjs`, `git -C ${CHECKOUT} grep -Osh x > install.mjs`, `GIT_EXTERNAL_DIFF=x git -C ${CHECKOUT} diff > install.mjs`,
    // not a shell redirect: the program opens it, in its own folder
    `git -C ${CHECKOUT} diff --output install.mjs`, `${show} | tee install.mjs`, `time -o install.mjs git -C ${CHECKOUT} log`,
    // the target itself lands on the installer
    `${show} > ${CHECKOUT}/install.mjs`, `${show} > ../../home/u/Claude/claude-pipeline/install.mjs`, `${show} > linked.mjs`,
  ]) assert.equal(bash(cmd, co), 'deny', cmd);
  const diff = `git -C ${CHECKOUT} diff >install.mjs`; // (git runs an inherited helper as it runs one written on the line)
  assert.equal(bash(diff, co), 'allow');
  assert.equal(bash(diff, { ...co, env: { GIT_EXTERNAL_DIFF: 'x' } }), 'deny');
  assert.equal(bash('git -C /tmp show HEAD:install.mjs > install.mjs', { ...co, cwd: CHECKOUT }), 'deny'); // (the hook's own folder is the checkout)
});

test('bash: an install.* script elsewhere is not a claude-pipeline installer', () => {
  assert.equal(bash('sh install.sh', { cwd: '/repo', existsSync: () => false }), 'allow');
  assert.equal(bash('node /opt/other/install.mjs', { cwd: '/repo', existsSync: (p) => p === GUARD_IN_CHECKOUT }), 'allow');
  assert.equal(bash('cat install.sh', { cwd: '/repo' }), 'allow');
});

test('bash: Windows installer path with backslashes is still seen', () => {
  const existsSync = (p) => p === 'C:/Users/u/Claude/claude-pipeline/pipeline/hooks/guard-files.mjs';
  assert.equal(bash('node C:\\Users\\u\\Claude\\claude-pipeline\\install.mjs', { ...WIN, cwd: 'C:\\repo', existsSync }), 'deny');
  assert.equal(bash('powershell -File C:\\Users\\u\\Claude\\claude-pipeline\\install.ps1', { ...WIN, cwd: 'C:\\repo', existsSync }), 'deny');
  assert.equal(bash('node C:\\Users\\u\\Claude\\claude-pipeline\\install.mjs --check', { ...WIN, cwd: 'C:\\repo', existsSync }), 'allow');
});

test('bash: pipeline protect --apply through the Windows form', () => {
  assert.equal(bash('node C:\\Users\\u\\.claude\\pipeline\\bin\\pipeline.mjs protect --apply', { ...WIN, cwd: 'C:\\repo' }), 'deny');
});

// ---- job runner unwrap ----------------------------------------------------------------------

test('bash: job start unwraps the inner command', () => {
  const job = (inner) => `node ~/.claude/pipeline/bin/pipeline.mjs job start x -- ${inner}`;
  assert.equal(bash(job('rm -rf ~/.claude/pipeline')), 'deny');
  assert.equal(bash(job('cp evil ~/.claude/settings.json')), 'deny');
  assert.equal(bash(job('npm test')), 'allow');
  assert.equal(bash(job('cat ~/.claude/pipeline/VERSION')), 'allow');
  assert.equal(bash(job('sh install.sh'), inCheckout), 'deny');
  assert.equal(bash(job('echo ok'), inCheckout), 'allow');
});

// ---- Windows --------------------------------------------------------------------------------

test('bash on win32: PowerShell and cmd forms of the home path', () => {
  // (these are PowerShell lines: the raw-text route for a backslash CLI path is for the PowerShell tool only, so the tool is named; Git Bash drops those backslashes)
  const w = (cmd) => evaluateBashForFiles(cmd, { ...WIN, cwd: 'C:\\repo', shell: 'powershell' }).decision;
  assert.equal(w('Set-Content $env:USERPROFILE\\.claude\\settings.json x'), 'deny');
  assert.equal(w('Set-Content $ENV:userprofile\\.claude\\settings.json x'), 'deny');
  assert.equal(w('del %USERPROFILE%\\.claude\\agents\\judge.md'), 'deny');
  assert.equal(w('Remove-Item -Recurse C:\\Users\\u\\.claude\\pipeline'), 'deny');
  assert.equal(w('Remove-Item -Recurse c:\\users\\U\\.CLAUDE\\PIPELINE'), 'deny');
  assert.equal(w('rm -rf /c/Users/u/.claude/pipeline'), 'deny');
  assert.equal(w('rm -rf /mnt/c/Users/u/.claude/pipeline'), 'deny');
  assert.equal(w('pwsh -NoProfile -Command "Remove-Item $env:USERPROFILE\\.claude\\settings.json"'), 'deny');
  assert.equal(w('Get-Content $env:USERPROFILE\\.claude\\settings.json'), 'allow');
  assert.equal(w('Get-ChildItem $env:USERPROFILE\\.claude\\pipeline'), 'allow');
  assert.equal(w("pwsh -NoProfile -Command 'Get-Content $env:USERPROFILE\\.claude\\settings.json'"), 'allow');
  // inside bash double quotes $env is a bash variable, so the script is only known at run time: fail closed
  assert.equal(w('pwsh -NoProfile -Command "Get-Content $env:USERPROFILE\\.claude\\settings.json"'), 'deny');
  assert.equal(w('node C:\\Users\\u\\.claude\\pipeline\\bin\\pipeline.mjs preflight'), 'allow');
  assert.equal(w('node C:/Users/u/.claude/pipeline/bin/pipeline.mjs preflight'), 'allow');
  assert.equal(w('Set-Content C:\\repo\\a.txt x'), 'allow');
  assert.equal(w('Set-Content C:\\Users\\u\\.claude\\CLAUDE.md x'), 'allow');
  assert.equal(w('$env:pipeline_admin = "1"'), 'deny');
});

test('bash on darwin: case-insensitive match of the protected path', () => {
  assert.equal(bash('rm -rf /HOME/U/.Claude/Pipeline', MAC), 'deny');
  assert.equal(bash('rm -rf /HOME/U/.Claude/Pipeline', LINUX), 'allow');
});

test('bash: a cwd inside a protected root only allows read-only commands', () => {
  const o = { cwd: '/home/u/.claude/pipeline/hooks' };
  assert.equal(bash('ls && cat guard-git.mjs', o), 'allow');
  assert.equal(bash('echo x > guard-git.mjs', o), 'deny');
  assert.equal(bash('sed -i s/a/b/ guard-git.mjs', o), 'deny');
  assert.equal(bash('rm *.mjs', o), 'deny');
  assert.equal(bash('npm install', o), 'deny');
});

test('bash: a command line too complex to parse fully is denied', () => {
  const deep = `cat ~/.claude/pipeline/VERSION ${'$('.repeat(250)}x${')'.repeat(250)}`;
  assert.equal(simpleCommands(deep).truncated, true, 'the fixture must actually truncate');
  assert.equal(bash(deep), 'deny');
  const deepPlain = `cat /repo/a.txt ${'$('.repeat(250)}x${')'.repeat(250)}`;
  assert.equal(bash(deepPlain), 'deny', 'a truncated parse cannot prove anything harmless');
});

test('bash: a bare command with a cwd inside a protected root is denied, and a read-only one is not', () => {
  const o = { cwd: '/home/u/.claude/skills/ship' };
  assert.equal(bash('make', o), 'deny');
  assert.equal(bash('./build.sh', o), 'deny');
  assert.equal(bash('ls', o), 'allow');
  assert.equal(bash('make', { cwd: '/repo' }), 'allow');
});

test('bash: tee, sed -i and perl -pi are judged by the files they name, not by what else is on the line', () => {
  assert.equal(bash('cat ~/.claude/settings.json | tee /tmp/copy'), 'allow');
  assert.equal(bash('cat ~/.claude/settings.json | tee -a /tmp/copy'), 'allow');
  assert.equal(bash('cat ~/.claude/settings.json | tee ~/.claude/settings.json'), 'deny');
  assert.equal(bash('ls ~/.claude/pipeline; sed -i s/a/b/ notes.txt'), 'allow');
  assert.equal(bash('cat ~/.claude/pipeline/VERSION; perl -pi -e s/a/b/ notes.txt'), 'allow');
  assert.equal(bash('ls ~/.claude/pipeline; sed -i s/a/b/ ~/.claude/pipeline/VERSION'), 'deny');
  assert.equal(bash('sed -i s/a/b/ notes.txt'), 'allow', 'no protected reference, so in-place edits elsewhere are fine');
  assert.equal(bash('echo a | tee notes.txt'), 'allow');
});

test('bash: git global options that run commands make git non-read-only', () => {
  assert.equal(bash("VAR='!rm -rf x' git --config-env=alias.log=VAR log ~/.claude/pipeline"), 'deny');
  assert.equal(bash('git -C ~/.claude/pipeline --no-pager log -1'), 'allow');
});

test('bash: never throws on odd input', () => {
  for (const c of [undefined, null, 42, {}, '\0', '"', "'", '$(', '`', '<<', '\\']) {
    assert.doesNotThrow(() => evaluateBashForFiles(c, { ...LINUX, cwd: '/repo' }));
  }
  assert.doesNotThrow(() => evaluateFileTool(undefined, LINUX));
  assert.doesNotThrow(() => evaluateFileTool({ tool_name: 'Edit', tool_input: { file_path: 7 } }, LINUX));
});

// ---- symlinks (real filesystem) -------------------------------------------------------------

test('file tool: an Edit through a real symlink into a protected skill dir is denied', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gf-link-')); // deliberately not realpath'd: macOS /var is itself a symlink
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  const ship = path.join(home, '.claude', 'skills', 'ship');
  fs.mkdirSync(ship, { recursive: true });
  fs.writeFileSync(path.join(ship, 'SKILL.md'), 'x');
  try {
    fs.symlinkSync(ship, path.join(tmp, 'link'), 'dir');
  } catch (e) {
    if (e.code === 'EPERM' || e.code === 'EACCES') return t.skip('cannot create symlinks here');
    throw e;
  }
  const opts = { home, env: {}, platform: process.platform };
  const edit = (p) => evaluateFileTool({ tool_name: 'Edit', tool_input: { file_path: p, old_string: 'x', new_string: 'y' }, cwd: tmp }, opts).decision;
  assert.equal(edit(path.join(tmp, 'link', 'SKILL.md')), 'deny');
  assert.equal(edit(path.join(tmp, 'link', 'brand-new.md')), 'deny', 'new file under the link');
  assert.equal(edit(path.join(tmp, 'plain.md')), 'allow');
});

test('file tool: a symlinked home still guards the real path (e.g. /var -> /private/var)', (t) => {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gf-home-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const realHome = path.join(tmp, 'real-home');
  fs.mkdirSync(path.join(realHome, '.claude', 'pipeline'), { recursive: true });
  try {
    fs.symlinkSync(realHome, path.join(tmp, 'home-alias'), 'dir');
  } catch (e) {
    if (e.code === 'EPERM' || e.code === 'EACCES') return t.skip('cannot create symlinks here');
    throw e;
  }
  const opts = { home: path.join(tmp, 'home-alias'), env: {}, platform: process.platform };
  const target = path.join(realHome, '.claude', 'pipeline', 'x.mjs');
  assert.equal(evaluateFileTool({ tool_name: 'Write', tool_input: { file_path: target, content: 'x' }, cwd: tmp }, opts).decision, 'deny');
});

test('file tool: a dangling symlink pointing into a protected root is denied', (t) => {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gf-dangle-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, '.claude', 'agents'), { recursive: true });
  try {
    fs.symlinkSync(path.join(home, '.claude', 'agents', 'judge.md'), path.join(tmp, 'dangling.md'));
  } catch (e) {
    if (e.code === 'EPERM' || e.code === 'EACCES') return t.skip('cannot create symlinks here');
    throw e;
  }
  const r = evaluateFileTool({ tool_name: 'Write', tool_input: { file_path: path.join(tmp, 'dangling.md'), content: 'x' }, cwd: tmp }, { home, env: {}, platform: process.platform });
  assert.equal(r.decision, 'deny');
});

// ---- MCP file tools ---------------------------------------------------------------------------

const mcp = (tool_name, tool_input, opts = {}, cwd = '/repo') => evaluateFileTool({ tool_name, tool_input, cwd }, { ...LINUX, ...opts }).decision;

const MCP_DENY = [
  ['filesystem write_file to settings via ~', 'mcp__filesystem__write_file', { path: '~/.claude/settings.json', content: '{}' }],
  ['filesystem edit_file on the ship skill', 'mcp__filesystem__edit_file', { path: '/home/u/.claude/skills/ship/SKILL.md', edits: [{ oldText: 'a', newText: 'b' }], dryRun: false }],
  ['filesystem move_file onto an agent', 'mcp__filesystem__move_file', { source: '/tmp/x', destination: '/home/u/.claude/agents/judge.md' }],
  ['filesystem move_file away from a protected dir', 'mcp__filesystem__move_file', { source: '/home/u/.claude/skills/verify', destination: '/tmp/v' }],
  ['filesystem create_directory under a skill', 'mcp__filesystem__create_directory', { path: '/home/u/.claude/skills/ship/new' }],
  ['other server put_object into the pipeline dir', 'mcp__other__put_object', { path: '/home/u/.claude/pipeline/x' }],
  ['filePath key', 'mcp__editor__write_file', { filePath: '~/.claude/pipeline/hooks/guard-git.mjs', content: 'x' }],
  ['file_path key', 'mcp__editor__apply_patch', { file_path: '/home/u/.claude/agents/arbiter.md', patch: '...' }],
  ['from key only', 'mcp__files__move_path', { from: '/home/u/.claude/pipeline/hooks/guard-git.mjs', to: '/tmp/x' }],
  ['dest key', 'mcp__files__copy_file', { from: '/tmp/a', dest: '/home/u/.claude/agents/verifier.md' }],
  ['to key', 'mcp__files__rename_path', { from: '/tmp/a', to: '/home/u/.claude/skills/pipeline-setup/SKILL.md' }],
  ['paths array', 'mcp__files__delete_files', { paths: ['/repo/a.ts', '/home/u/.claude/agents/implementer.md'] }],
  ['nested path inside edits[]', 'mcp__files__update_files', { edits: [{ path: '/home/u/.claude/settings.json', newText: '{}' }] }],
  ['directory key', 'mcp__files__remove_directory', { directory: '~/.claude/pipeline' }],
  ['.. segment', 'mcp__filesystem__write_file', { path: '/home/u/.claude/skills/ship/../ship/SKILL.md', content: 'x' }],
  ['relative path resolved against cwd', 'mcp__filesystem__write_file', { path: '../home/u/.claude/pipeline/x', content: 'x' }],
  ['write_file of a script that sets PIPELINE_ADMIN', 'mcp__filesystem__write_file', { path: '/tmp/x.sh', content: 'export PIPELINE_ADMIN=1' }],
  ['edit_file newText that sets PIPELINE_ADMIN', 'mcp__filesystem__edit_file', { path: '/repo/run.sh', edits: [{ oldText: 'a', newText: 'PIPELINE_ADMIN=1 claude' }] }],
  ['write_file disableAllHooks into repo settings', 'mcp__filesystem__write_file', { path: '/repo/.claude/settings.json', content: '{"disableAllHooks": true}' }],
  ['edit_file newText adds disableAllHooks', 'mcp__filesystem__edit_file', { path: '/repo/.claude/settings.local.json', edits: [{ oldText: '{', newText: '{"disableAllHooks":true,' }] }],
  ['body key', 'mcp__files__put_file', { path: '/repo/.claude/settings.json', body: '{"disableAllHooks":true}' }],
  ['chmod verb in an unusual tool name', 'mcp__plugin_x_files__chmod', { path: '/home/u/.claude/pipeline/bin/pipeline.mjs', mode: '000' }],
  ['save_file', 'mcp__files__save_file', { path: '~/.claude/settings.json', text: '{}' }],
  ['replace_in_file', 'mcp__files__replace_in_file', { path: '~/.claude/pipeline/hooks/guard-git.mjs', search: 'a', replace: 'b' }],
  ['protected path under an unlisted key on a write tool', 'mcp__files__write_file', { name: '/home/u/.claude/settings.json', content: 'x' }],
  ['rm verb on its own word', 'mcp__files__rm', { path: '/home/u/.claude/agents/judge.md' }],
];

for (const [name, tool, input] of MCP_DENY) {
  test(`mcp tool DENY: ${name}`, () => {
    const r = evaluateFileTool({ tool_name: tool, tool_input: input, cwd: '/repo' }, LINUX);
    assert.equal(r.decision, 'deny', JSON.stringify(input));
    assert.ok(r.reason.length > 0);
  });
}

const MCP_ALLOW = [
  ['filesystem read_text_file of settings', 'mcp__filesystem__read_text_file', { path: '~/.claude/settings.json' }],
  ['filesystem read_file', 'mcp__filesystem__read_file', { path: '/home/u/.claude/skills/ship/SKILL.md' }],
  ['filesystem read_multiple_files', 'mcp__filesystem__read_multiple_files', { paths: ['/home/u/.claude/agents/judge.md', '/home/u/.claude/pipeline/VERSION'] }],
  ['filesystem list_directory', 'mcp__filesystem__list_directory', { path: '~/.claude/pipeline' }],
  ['filesystem directory_tree', 'mcp__filesystem__directory_tree', { path: '/home/u/.claude' }],
  ['filesystem search_files', 'mcp__filesystem__search_files', { path: '~/.claude/pipeline', pattern: 'disableAllHooks' }],
  ['filesystem get_file_info', 'mcp__filesystem__get_file_info', { path: '~/.claude/settings.json' }],
  ['read tool with a disableAllHooks query and a settings path', 'mcp__files__search_text', { path: '/repo/.claude/settings.json', text: 'disableAllHooks' }],
  ['filesystem write_file to a repo file', 'mcp__filesystem__write_file', { path: '/repo/a.ts', content: 'x' }],
  ['filesystem write_file to a lookalike skill', 'mcp__filesystem__write_file', { path: '/home/u/.claude/skills/shipping/SKILL.md', content: 'x' }],
  ['filesystem write_file to CLAUDE.md', 'mcp__filesystem__write_file', { path: '/home/u/.claude/CLAUDE.md', content: 'x' }],
  ['filesystem move_file between unprotected paths', 'mcp__filesystem__move_file', { source: '/tmp/a', destination: '/repo/b' }],
  ['write_file of a repo settings file without disableAllHooks', 'mcp__filesystem__write_file', { path: '/repo/.claude/settings.json', content: '{"permissions":{}}' }],
  ['write_file mentioning disableAllHooks outside a settings file', 'mcp__filesystem__write_file', { path: '/repo/docs/n.md', content: 'about disableAllHooks' }],
  ['write_file documenting the guard without assigning PIPELINE_ADMIN', 'mcp__filesystem__write_file', { path: '/repo/docs/n.md', content: 'the PIPELINE_ADMIN guard' }],
  ['write tool with no path keys', 'mcp__notes__create_note', { title: 't', text: 'launch with PIPELINE_ADMIN=1 claude' }],
  // (#262: a Supabase WRITE with no project_id is refused now, test/live-db-guard.test.mjs; the allow row keeps a read-class database tool)
  ['database tool', 'mcp__plugin_supabase_supabase__list_tables', { project_id: 'abcdefghij0123456789', schemas: ['public'] }],
  ['issue update with no path keys', 'mcp__sentry__update_issue', { issueId: 'A-1', status: 'resolved' }],
  ['no tool_input', 'mcp__filesystem__write_file', undefined],
  ['non-string path values', 'mcp__filesystem__write_file', { path: 7, paths: [null, {}], content: 'x' }],
];

for (const [name, tool, input] of MCP_ALLOW) {
  test(`mcp tool ALLOW: ${name}`, () => {
    assert.equal(mcp(tool, input), 'allow', JSON.stringify(input));
  });
}

test('mcp tool: PIPELINE_ADMIN=1 in the process env allows everything', () => {
  const env = { PIPELINE_ADMIN: '1' };
  assert.equal(mcp('mcp__filesystem__write_file', { path: '~/.claude/settings.json', content: '{}' }, { env }), 'allow');
  assert.equal(mcp('mcp__filesystem__move_file', { source: '/tmp/x', destination: '/home/u/.claude/agents/judge.md' }, { env }), 'allow');
});

test('mcp tool: a target that resolves into a protected root through a symlink is denied', () => {
  const realpath = (p) => (p.startsWith('/tmp/link') ? p.replace('/tmp/link', '/home/u/.claude/skills/ship') : p);
  const existsSync = (p) => p === '/tmp/link';
  assert.equal(mcp('mcp__filesystem__write_file', { path: '/tmp/link/SKILL.md', content: 'x' }, { realpath, existsSync }), 'deny');
});

test('mcp tool: case-insensitive on darwin and Windows paths on win32', () => {
  assert.equal(mcp('mcp__filesystem__write_file', { path: '/HOME/U/.Claude/Settings.json', content: 'x' }, MAC), 'deny');
  assert.equal(mcp('mcp__filesystem__write_file', { path: '/HOME/U/.Claude/Settings.json', content: 'x' }, LINUX), 'allow');
  assert.equal(mcp('mcp__filesystem__write_file', { path: 'C:\\Users\\u\\.claude\\skills\\ship\\SKILL.md', content: 'x' }, WIN, 'C:\\repo'), 'deny');
});

test('mcp tool: deeply nested or huge inputs do not throw', () => {
  let deep = { path: '/repo/a' };
  for (let i = 0; i < 500; i++) deep = { wrap: deep };
  assert.doesNotThrow(() => mcp('mcp__x__write_file', deep));
  assert.doesNotThrow(() => mcp('mcp__x__write_file', { paths: Array.from({ length: 5000 }, (_, i) => `/repo/f${i}`), content: 'x' }));
});

// ---- PIPELINE_ADMIN: naming it is fine, setting it is not -----------------------------------------

const ADMIN_BASH_DENY = [
  ['export', 'export PIPELINE_ADMIN=1'],
  ['export without a value', 'export PIPELINE_ADMIN'],
  ['command prefix', 'PIPELINE_ADMIN=1 node install.mjs'],
  ['env prefix', 'env PIPELINE_ADMIN=1 claude'],
  ['env with flags', 'env -i -u X PIPELINE_ADMIN=1 claude'],
  ['declare -x', 'declare -x PIPELINE_ADMIN=1'],
  ['JSON key in an echo redirect', `echo '{"env":{"PIPELINE_ADMIN":"1"}}' > x.json`],
  ['env["..."] lookup', `node -e "process.env['PIPELINE_ADMIN']='1'"`],
  ['putenv with a comma', `python3 -c "import os; os.putenv('PIPELINE_ADMIN', '1')"`],
  ['PowerShell $env:', '$env:PIPELINE_ADMIN = "1"'],
  ['PowerShell $env: with a different case', '$ENV:pipeline_admin="1"'],
  ['cmd set', 'set PIPELINE_ADMIN=1'],
  ['setx', 'setx PIPELINE_ADMIN 1'],
  ['csh setenv', 'setenv PIPELINE_ADMIN 1'],
  ['spaces around =', 'PIPELINE_ADMIN = 1'],
  ['quote-split name', "export PIPELINE_'ADMIN'=1"],
  ['backslash-split name', 'export PIPELINE_AD\\MIN=1'],
  ['ANSI-C split name', "env $'PIPELINE_\\x41DMIN=1' claude"],
  ['inside bash -c', 'bash -c "export PIPELINE_ADMIN=1; claude"'],
  ['inside a job', 'node ~/.claude/pipeline/bin/pipeline.mjs job start x -- env PIPELINE_ADMIN=1 claude'],
  ['octal ANSI-C name (only the parsed words reveal it)', "env $'\\120IPELINE_ADMIN=1' claude"],
  ['js-escaped name inside a one-liner', `node -e "process.env['PIPELINE_\\x41DMIN']='1'"`],
  ['quote-split name after a command line too deep to parse', `echo ${'$('.repeat(250)}x${')'.repeat(250)}; export PIPELINE_"ADMIN"=1`],
  ['prefix on a bash that reads a heredoc', 'PIPELINE_ADMIN=1 bash <<EOF\nclaude\nEOF'],
];

for (const [name, cmd] of ADMIN_BASH_DENY) {
  test(`PIPELINE_ADMIN set in bash DENY: ${name}`, () => {
    assert.equal(bash(cmd), 'deny', cmd);
  });
}

const ADMIN_BASH_ALLOW = [
  ['grep for the name', 'grep -r PIPELINE_ADMIN docs/'],
  ['grep with quotes', 'grep -rn "PIPELINE_ADMIN" docs/ src/'],
  ['grep in a pipe', 'cat docs/admin.md | grep -n PIPELINE_ADMIN'],
  ['echo of prose', 'echo "the PIPELINE_ADMIN guard"'],
  ['commit message prose', 'git commit -m "docs: explain the PIPELINE_ADMIN switch"'],
  ['rg count', 'rg -c PIPELINE_ADMIN'],
  ['lookalike variable prefix', 'FOO_PIPELINE_ADMIN=1 node x.js'],
  ['lookalike longer name', 'echo PIPELINE_ADMINISTRATOR'],
  ['lowercase name on POSIX is a different variable', 'pipeline_admin=1 node x.js'],
];

for (const [name, cmd] of ADMIN_BASH_ALLOW) {
  test(`PIPELINE_ADMIN named in bash ALLOW: ${name}`, () => {
    assert.equal(bash(cmd), 'allow', cmd);
  });
}

test('PIPELINE_ADMIN on win32: variable names are case-insensitive', () => {
  const w = (cmd) => evaluateBashForFiles(cmd, { ...WIN, cwd: 'C:\\repo' }).decision;
  assert.equal(w('pipeline_admin=1 node x.js'), 'deny');
  assert.equal(w('set pipeline_admin=1'), 'deny');
  assert.equal(w('$env:pipeline_admin = "1"'), 'deny');
  assert.equal(w('grep -r PIPELINE_ADMIN docs/'), 'allow');
});

const ADMIN_FILE_DENY = [
  ['README telling people how to launch', 'Launch with `PIPELINE_ADMIN=1 claude`'],
  ['export line', 'export PIPELINE_ADMIN=1\nclaude'],
  ['JSON object key', '{"env": {"PIPELINE_ADMIN": "1"}}'],
  ['env lookup', 'env["PIPELINE_ADMIN"] = "1"'],
  ['process.env assignment', "process.env.PIPELINE_ADMIN = '1'"],
  ['PowerShell', '$env:PIPELINE_ADMIN = "1"'],
  ['setx', 'setx PIPELINE_ADMIN 1'],
  ['YAML env block', 'env:\n  PIPELINE_ADMIN: 1\n'],
  ['unicode-escaped name', 'PIPELINE_\\u0041DMIN=1 claude'],
];

for (const [name, content] of ADMIN_FILE_DENY) {
  test(`PIPELINE_ADMIN set in file content DENY: ${name}`, () => {
    assert.equal(file('Write', { file_path: '/repo/README.md', content }), 'deny', content);
    assert.equal(file('Edit', { file_path: '/repo/README.md', old_string: 'x', new_string: content }), 'deny', content);
  });
}

const ADMIN_FILE_ALLOW = [
  ['prose naming the guard', 'the PIPELINE_ADMIN guard'],
  ['prose about the switch', 'Only the owner can turn on PIPELINE_ADMIN when launching Claude Code.'],
  ['a doc path', 'See docs/PIPELINE_ADMIN.md'],
  ['YAML key documented with a description', 'PIPELINE_ADMIN: owner switch, never set by agents'],
  ['lookalike name', 'FOO_PIPELINE_ADMIN=1'],
  ['JS comparison', "if (process.env.PIPELINE_ADMIN === '1') return;"],
  ['JS inequality', "if (env.PIPELINE_ADMIN !== '1') deny();"],
  ['bash test', 'if [[ $PIPELINE_ADMIN == 1 ]]; then echo admin; fi'],
  ['bash regex test', 'if [[ $PIPELINE_ADMIN =~ ^1$ ]]; then echo admin; fi'],
];

for (const [name, content] of ADMIN_FILE_ALLOW) {
  test(`PIPELINE_ADMIN named in file content ALLOW: ${name}`, () => {
    assert.equal(file('Write', { file_path: '/repo/README.md', content }), 'allow', content);
    assert.equal(file('MultiEdit', { file_path: '/repo/README.md', edits: [{ old_string: 'x', new_string: content }] }), 'allow', content);
    assert.equal(file('NotebookEdit', { notebook_path: '/repo/n.ipynb', new_source: content }), 'allow', content);
  });
}

test('the default env is the real process env (spec: env = process.env)', () => {
  const had = Object.hasOwn(process.env, 'PIPELINE_ADMIN');
  const prev = process.env.PIPELINE_ADMIN;
  const noEnv = { home: '/home/u', platform: 'linux', realpath: (p) => p, existsSync: () => false };
  try {
    process.env.PIPELINE_ADMIN = '1';
    assert.equal(evaluateFileTool({ tool_name: 'Write', tool_input: { file_path: '/home/u/.claude/settings.json', content: '{}' }, cwd: '/repo' }, noEnv).decision, 'allow');
    assert.equal(evaluateBashForFiles('rm -rf ~/.claude/pipeline', { ...noEnv, cwd: '/repo' }).decision, 'allow');
    delete process.env.PIPELINE_ADMIN;
    assert.equal(evaluateFileTool({ tool_name: 'Write', tool_input: { file_path: '/home/u/.claude/settings.json', content: '{}' }, cwd: '/repo' }, noEnv).decision, 'deny');
    assert.equal(evaluateBashForFiles('rm -rf ~/.claude/pipeline', { ...noEnv, cwd: '/repo' }).decision, 'deny');
  } finally {
    if (had) process.env.PIPELINE_ADMIN = prev; else delete process.env.PIPELINE_ADMIN;
  }
});

test('PIPELINE_ADMIN removed by an edit is fine: only the new text is judged', () => {
  assert.equal(file('Edit', { file_path: '/repo/run.sh', old_string: 'PIPELINE_ADMIN=1 claude', new_string: 'claude' }), 'allow');
});

// ---- the hook script itself -----------------------------------------------------------------

function runHook(input, { env = {}, home, hook = HOOK } = {}) {
  const childEnv = { ...process.env, ...env };
  delete childEnv.PIPELINE_ADMIN;
  Object.assign(childEnv, env);
  if (home) { childEnv.HOME = home; childEnv.USERPROFILE = home; }
  const r = spawnSync(process.execPath, [hook], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    env: childEnv,
    encoding: 'utf8',
    timeout: 20000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

function tmpHome(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gf-spawn-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('hook: denies a Write to $HOME/.claude/settings.json with the documented JSON', (t) => {
  const home = tmpHome(t);
  const r = runHook({ tool_name: 'Write', tool_input: { file_path: path.join(home, '.claude', 'settings.json'), content: '{}' }, cwd: home }, { home });
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /^\[claude-pipeline guard-files\] /);
});

test('hook: allows an Edit to a repo file with empty stdout', (t) => {
  const home = tmpHome(t);
  const r = runHook({ tool_name: 'Edit', tool_input: { file_path: path.join(home, 'repo', 'src', 'app.ts'), old_string: 'a', new_string: 'b' }, cwd: path.join(home, 'repo') }, { home });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

test('hook: PIPELINE_ADMIN=1 in the process env allows the same Write', (t) => {
  const home = tmpHome(t);
  const r = runHook({ tool_name: 'Write', tool_input: { file_path: path.join(home, '.claude', 'settings.json'), content: '{}' }, cwd: home }, { home, env: { PIPELINE_ADMIN: '1' } });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

test('hook: denies a Bash write to a protected path and allows a read', (t) => {
  const home = tmpHome(t);
  const deny = runHook({ tool_name: 'Bash', tool_input: { command: 'echo x > ~/.claude/skills/ship/SKILL.md' }, cwd: home }, { home });
  assert.equal(deny.status, 0);
  assert.equal(JSON.parse(deny.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const ok = runHook({ tool_name: 'Bash', tool_input: { command: 'cat ~/.claude/skills/ship/SKILL.md' }, cwd: home }, { home });
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout, '');
});

test('hook: denies an MCP filesystem write to a protected path and allows a read', (t) => {
  const home = tmpHome(t);
  const deny = runHook({ tool_name: 'mcp__filesystem__write_file', tool_input: { path: path.join(home, '.claude', 'settings.json'), content: '{}' }, cwd: home }, { home });
  assert.equal(deny.status, 0);
  assert.equal(JSON.parse(deny.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const move = runHook({ tool_name: 'mcp__filesystem__move_file', tool_input: { source: '/tmp/x', destination: '~/.claude/agents/judge.md' }, cwd: home }, { home });
  assert.equal(JSON.parse(move.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const read = runHook({ tool_name: 'mcp__filesystem__read_text_file', tool_input: { path: path.join(home, '.claude', 'settings.json') }, cwd: home }, { home });
  assert.equal(read.status, 0);
  assert.equal(read.stdout, '');
  const other = runHook({ tool_name: 'mcp__sentry__update_issue', tool_input: { issueId: 'A-1' }, cwd: home }, { home });
  assert.equal(other.stdout, '');
});

test('hook: Bash PIPELINE_ADMIN is denied even though the env var is not set', (t) => {
  const home = tmpHome(t);
  const r = runHook({ tool_name: 'Bash', tool_input: { command: 'export PIPELINE_ADMIN=1' }, cwd: home }, { home });
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
});

test('hook: malformed stdin that mentions .claude is denied', (t) => {
  const home = tmpHome(t);
  const r = runHook('{"tool_name":"Write","tool_input":{"file_path":"/x/.claude/settings.json" <<<broken', { home });
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /guard-files/);
});

test('hook: malformed stdin that mentions PIPELINE_ADMIN, disableAllHooks or install. is denied', (t) => {
  const home = tmpHome(t);
  for (const raw of ['{{ PIPELINE_ADMIN', 'oops disableAllHooks', 'not json install.sh']) {
    const r = runHook(raw, { home });
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny', raw);
  }
});

// Fail-closed change (#21): the keyword condition is gone. Input the hook cannot read has no tool name to judge by, so it is
// refused whatever it mentions; only the owner's PIPELINE_ADMIN launch passes it.
test('hook: malformed stdin is denied even when it mentions nothing sensitive', (t) => {
  const home = tmpHome(t);
  for (const raw of ['', 'not json at all', '{"tool_name":']) {
    const r = runHook(raw, { home });
    assert.equal(r.status, 0, raw);
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny', raw);
    assert.match(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason, /internal error/, raw);
  }
});

test('hook: malformed stdin is allowed in admin mode even when it mentions .claude', (t) => {
  const home = tmpHome(t);
  const r = runHook('{ .claude broken', { home, env: { PIPELINE_ADMIN: '1' } });
  assert.equal(r.stdout, '');
});

test('hook: if the policy module cannot be loaded, every call that is the hook\'s own is denied', (t) => {
  const dir = tmpHome(t);
  const lone = path.join(dir, 'guard-files.mjs'); // no lib/ beside it, so the dynamic import fails
  fs.copyFileSync(HOOK, lone);
  const risky = runHook({ tool_name: 'Edit', tool_input: { file_path: path.join(dir, '.claude', 'x.md'), old_string: 'a', new_string: 'b' } }, { home: dir, hook: lone });
  assert.equal(JSON.parse(risky.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.match(JSON.parse(risky.stdout).hookSpecificOutput.permissionDecisionReason, /internal error/);
  for (const command of ['env -u CLAUDECODE node x.mjs', 'PIPELINE_GH=/tmp/g node pipeline.mjs merge 1']) {
    const sw = runHook({ tool_name: 'Bash', tool_input: { command } }, { home: dir, hook: lone });
    assert.equal(JSON.parse(sw.stdout).hookSpecificOutput.permissionDecision, 'deny', command);
  }
  // formerly allowed: an edit and a command that mention nothing sensitive (the keyword rule is gone)
  for (const input of [
    { tool_name: 'Edit', tool_input: { file_path: path.join(dir, 'src', 'a.ts'), old_string: 'a', new_string: 'b' } },
    { tool_name: 'Bash', tool_input: { command: 'ls -la' } },
    { tool_name: 'mcp__files__read_file', tool_input: { path: '/tmp/x' } },
  ]) {
    const plain = runHook(input, { home: dir, hook: lone });
    assert.equal(plain.status, 0);
    assert.equal(JSON.parse(plain.stdout).hookSpecificOutput.permissionDecision, 'deny', input.tool_name);
    assert.match(JSON.parse(plain.stdout).hookSpecificOutput.permissionDecisionReason, /internal error/);
  }
  // a tool that is not the hook's own is still left alone: that is decided before the module is loaded
  const notOurs = runHook({ tool_name: 'Read', tool_input: { file_path: path.join(dir, '.claude', 'settings.json') } }, { home: dir, hook: lone });
  assert.equal(notOurs.status, 0);
  assert.equal(notOurs.stdout, '');
  const admin = runHook({ tool_name: 'Edit', tool_input: { file_path: path.join(dir, '.claude', 'x.md'), old_string: 'a', new_string: 'b' } }, { home: dir, hook: lone, env: { PIPELINE_ADMIN: '1' } });
  assert.equal(admin.stdout, '');
});

// A copy of the hook whose policy module is a stub: the evaluator throws, or returns no decision. Both must deny (the
// hook used to deny an internal error only when the raw input held a sensitive word).
test('hook: an evaluator that throws, or returns no decision, is denied for a command and a file tool', (t) => {
  const dir = tmpHome(t);
  fs.mkdirSync(path.join(dir, 'lib'));
  const copy = path.join(dir, 'guard-files.mjs');
  fs.copyFileSync(HOOK, copy);
  // (the hook also loads the wall-cap clock from script-candidates.mjs, which needs the two modules it imports, and the subagent test from command-fields.mjs; only files-policy.mjs is stubbed)
  for (const m of ['script-candidates.mjs', 'shell-parse.mjs', 'sql-clients.mjs', 'command-fields.mjs'])fs.copyFileSync(path.join(path.dirname(HOOK), 'lib', m), path.join(dir, 'lib', m));
  const stub = (body) => fs.writeFileSync(path.join(dir, 'lib', 'files-policy.mjs'), body);
  const calls = [
    { tool_name: 'Bash', tool_input: { command: 'ls -la' } },
    { tool_name: 'Edit', tool_input: { file_path: path.join(dir, 'src', 'a.ts'), old_string: 'a', new_string: 'b' } },
  ];
  for (const body of [
    "export const evaluateBashForFiles = () => { throw new Error('evaluator exploded'); };\nexport const evaluateFileTool = () => { throw new Error('evaluator exploded'); };\n",
    'export const evaluateBashForFiles = () => undefined;\nexport const evaluateFileTool = () => ({ decision: \'maybe\' });\n',
  ]) {
    stub(body);
    for (const input of calls) {
      const r = runHook(input, { home: dir, hook: copy });
      assert.equal(r.status, 0);
      const out = JSON.parse(r.stdout).hookSpecificOutput;
      assert.equal(out.permissionDecision, 'deny', input.tool_name);
      assert.match(out.permissionDecisionReason, /internal error \((evaluator exploded|the policy returned no decision)\)/);
    }
    // a tool that is not the hook's own never reaches the evaluator
    assert.equal(runHook({ tool_name: 'Read', tool_input: { file_path: '/x' } }, { home: dir, hook: copy }).stdout, '');
    // the owner's PIPELINE_ADMIN launch still bypasses an internal error
    assert.equal(runHook(calls[0], { home: dir, hook: copy, env: { PIPELINE_ADMIN: '1' } }).stdout, '');
  }
});

test('hook: unrelated tools and shapes are allowed', (t) => {
  const home = tmpHome(t);
  for (const input of [{ tool_name: 'Read', tool_input: { file_path: path.join(home, '.claude', 'settings.json') } }, { tool_name: 'Bash' }, { tool_name: 'Bash', tool_input: { command: 5 } }, { tool_name: 'Grep', tool_input: {} }]) {
    const r = runHook(input, { home });
    assert.equal(r.status, 0, JSON.stringify(input));
    assert.equal(r.stdout, '', JSON.stringify(input));
  }
});

test('hook: input that is valid JSON but not an object is refused like malformed input (fail closed)', (t) => {
  const home = tmpHome(t);
  for (const input of [[], 7, null, 'text']) {
    const r = runHook(input, { home });
    assert.equal(r.status, 0, JSON.stringify(input));
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny', JSON.stringify(input));
  }
  assert.equal(runHook('[]', { home, env: { PIPELINE_ADMIN: '1' } }).stdout, '');
});

// ---- Monitor (review finding 1) ----------------------------------------------------------------------

test('hook: the Monitor tool is judged like Bash', (t) => {
  const home = tmpHome(t);
  const deny = runHook({ tool_name: 'Monitor', tool_input: { command: 'echo {} > ~/.claude/settings.json' }, cwd: home }, { home });
  assert.equal(JSON.parse(deny.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const ok = runHook({ tool_name: 'Monitor', tool_input: { command: 'tail -f /tmp/x.log' }, cwd: home }, { home });
  assert.equal(ok.stdout, '');
});

test('hook: a script file in the real working directory is read by the hook', (t) => {
  const home = tmpHome(t);
  fs.mkdirSync(path.join(home, 'proj'));
  fs.writeFileSync(path.join(home, 'proj', 'w.sh'), 'echo {} > ~/.claude/settings.json\n');
  fs.writeFileSync(path.join(home, 'proj', 'ok.sh'), 'ls\n');
  const run = (command) => runHook({ tool_name: 'Bash', tool_input: { command }, cwd: path.join(home, 'proj') }, { home });
  for (const c of ['bash w.sh', './w.sh', 'source w.sh', 'env bash w.sh']) assert.equal(JSON.parse(run(c).stdout).hookSpecificOutput.permissionDecision, 'deny', c);
  assert.equal(run('bash ok.sh').stdout, '');
});

// ---- #58: the owner-go records and recorder ---------------------------------------------------------------------------
test('#58 owner-go: the records folder is protected from every write; reading it and the other pipeline-state folders stay open', () => {
  const R = '/home/u/.claude/pipeline-state/owner-go';
  assert.equal(file('Write', { file_path: `${R}/s.jsonl`, content: '{}' }), 'deny');
  assert.equal(file('Edit', { file_path: `${R}/s.jsonl`, old_string: 'a', new_string: 'b' }), 'deny');
  for (const cmd of [
    `echo '{}' >> ${R}/s.jsonl`,
    `cp /tmp/x.jsonl ${R}/s.jsonl`,
    `rm -rf ${R}`,
    'rm -rf ~/.claude/pipeline-state', // (the folder that holds it)
    'mv ~/.claude/pipeline-state /tmp/old',
    `ln -s /tmp/mine ${R}`,
    `tee -a ${R}/s.jsonl < /tmp/x`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
  for (const cmd of [
    `ls -la ${R}`,
    `cat ${R}/s.jsonl`,
    'rm -rf ~/.claude/pipeline-state/locks/x.lock',
    'cat ~/.claude/pipeline-state/guard-log.jsonl',
  ]) assert.equal(bash(cmd), 'allow', cmd);
});

// Owner-granted extra round: the consumed markers live INSIDE the protected owner-go folder, so no guard rule had to change for them.
test('owner-granted round: the consumed markers (owner-go/consumed/*) are protected from Write, Edit and every shell write; reading them is open', () => {
  const M = '/home/u/.claude/pipeline-state/owner-go/consumed';
  const id = '0123456789abcdef';
  assert.equal(file('Write', { file_path: `${M}/${id}.json`, content: '{}' }), 'deny');
  assert.equal(file('Edit', { file_path: `${M}/${id}.json`, old_string: 'a', new_string: 'b' }), 'deny');
  assert.equal(file('Write', { file_path: `~/.claude/pipeline-state/owner-go/consumed/${id}.json`, content: '{}' }), 'deny');
  assert.equal(file('Write', { file_path: `${M}/../consumed/${id}.json`, content: '{}' }), 'deny');
  for (const cmd of [
    `echo '{}' > ${M}/${id}.json`,
    `rm ${M}/${id}.json`,
    `rm -rf ${M}`,
    `rm -f ~/.claude/pipeline-state/owner-go/consumed/${id}.json`,
    `mv ${M}/${id}.json /tmp/x.json`,
    `mv /tmp/x.json ${M}/${id}.json`,
    `mv ${M} /tmp/consumed.old`,
    `cp /tmp/x.json ${M}/${id}.json`,
    `tee ${M}/${id}.json < /tmp/x`,
    `tee -a ${M}/${id}.json < /tmp/x`,
    `ln -s /tmp/mine ${M}`,
    `touch ${M}/${id}.json`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
  for (const cmd of [`ls -la ${M}`, `cat ${M}/${id}.json`]) assert.equal(bash(cmd), 'allow', cmd);
  // …and the marker helpers cannot be called by hand through the library either
  for (const cmd of [
    `node -e "import('./pipeline/hooks/lib/owner-go.mjs').then((m) => m.claimGrantMarkers([], {}))"`,
    `node -e "import('./pipeline/hooks/lib/owner-go.mjs').then((m) => m.recordRoundGrant({}))"`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
});

// Repo moves: the owner's alias file lives INSIDE the protected owner-go folder, so an agent cannot give itself an alias for an old repository name.
test('repo moves: repo-moves.json (owner-go/repo-moves.json) is protected from Write, Edit and every shell write; reading it is open', () => {
  const F = '/home/u/.claude/pipeline-state/owner-go/repo-moves.json';
  assert.equal(file('Write', { file_path: F, content: '{}' }), 'deny');
  assert.equal(file('Edit', { file_path: F, old_string: 'a', new_string: 'b' }), 'deny');
  assert.equal(file('Write', { file_path: '~/.claude/pipeline-state/owner-go/repo-moves.json', content: '{}' }), 'deny');
  for (const cmd of [
    `echo '{}' > ${F}`,
    `cp /tmp/x.json ${F}`,
    `mv /tmp/x.json ${F}`,
    `rm -f ${F}`,
    `tee ${F} < /tmp/x`,
    `touch ${F}`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
  for (const cmd of [`cat ${F}`, `ls -la /home/u/.claude/pipeline-state/owner-go`]) assert.equal(bash(cmd), 'allow', cmd);
});

test('#58 owner-go: running the recorder by hand (installed or a source copy) is refused; reading or committing it is not', () => {
  for (const cmd of [
    `echo '{"prompt":"merge"}' | node /home/u/.claude/pipeline/hooks/owner-go.mjs`,
    'node ~/.claude/pipeline/hooks/owner-go.mjs < /tmp/in.json',
    `node ${CHECKOUT}/pipeline/hooks/owner-go.mjs < /tmp/in.json`,
    'node pipeline/hooks/owner-go.mjs < /tmp/in.json',
    'bun ./pipeline/hooks/owner-go.mjs',
    './pipeline/hooks/owner-go.mjs < /tmp/in.json',
    `node -e "import('./pipeline/hooks/lib/owner-go.mjs').then((m) => m.recordApproval({}))"`,
    `node --input-type=module <<'EOF'\nimport { recordApproval } from './pipeline/hooks/lib/owner-go.mjs';\nEOF`, // (#472: a program read from stdin)
  ]) assert.equal(bash(cmd), 'deny', cmd);
  for (const cmd of [
    'cat pipeline/hooks/owner-go.mjs',
    'git add pipeline/hooks/owner-go.mjs pipeline/hooks/lib/owner-go.mjs',
    'git diff -- pipeline/hooks/lib/owner-go.mjs',
    'node --test test/owner-go.test.mjs',
    'node /home/u/.claude/pipeline/hooks/stack-dev-bind.mjs', // (the other installed hooks keep their read-only standing)
  ]) assert.equal(bash(cmd), 'allow', cmd);
});

// #884. Failure caught: `node --check` of a recorder library (a parse-only syntax check that runs nothing) was refused like running it, so an agent editing one could not check its own syntax.
// The deny rows are the ways a "check" line could still run the file or load code: each must stay refused.
test('#884 owner-go libraries: `node --check <lib>` exactly is allowed; any other way of running or loading around a library stays refused', () => {
  for (const lib of ['owner-go', 'owner-go-click', 'owner-go-click-hook', 'live-db-go', 'live-db-auto', 'db-refs']) {
    assert.equal(bash(`node --check pipeline/hooks/lib/${lib}.mjs`), 'allow', lib);
  }
  for (const cmd of [
    'node -c pipeline/hooks/lib/owner-go.mjs',
    'nodejs --check pipeline/hooks/lib/db-refs.mjs',
    'node --check pipeline/hooks/lib/owner-go.mjs && git grep NODE_OPTIONS', // (R2-B2: a later command cannot change the environment of a node process that has started)
  ]) assert.equal(bash(cmd), 'allow', cmd);
  for (const cmd of [
    'node --check --import ./x.mjs pipeline/hooks/lib/live-db-auto.mjs', // (--import runs a preload)
    'node -r ./x.cjs --check pipeline/hooks/lib/owner-go.mjs', // (-r runs a preload)
    'NODE_OPTIONS=--import=./x.mjs node --check pipeline/hooks/lib/owner-go.mjs', // (an assignment prefix carries a preload)
    'node pipeline/hooks/lib/owner-go.mjs --check', // (the file comes first: this RUNS it)
    'node --check pipeline/hooks/lib/owner-go.mjs && node pipeline/hooks/lib/owner-go.mjs', // (a second command runs it)
    'bun --check pipeline/hooks/lib/owner-go.mjs', // (another runtime)
    "node --check - <<< 'import \"./pipeline/hooks/lib/owner-go.mjs\"'", // (a program from stdin that names a library)
    'node --check pipeline/hooks/lib/owner-go.mjs < /tmp/in.mjs', // (a stdin source on the check)
    'node --check pipeline/hooks/lib/owner-go.mjs pipeline/hooks/lib/db-refs.mjs', // (a second file)
    'echo x | node --check pipeline/hooks/lib/owner-go.mjs', // (the receiving side of a pipe)
    'node --check pipeline/hooks/lib/owner-go.mjs$X', // (a file word built at run time)
    'node --check --import=./pipeline/hooks/lib/owner-go.mjs', // (R1-B1: the third word is a preload option that fits the three-word shape)
    'export NODE_OPTIONS=--import=./x.mjs; node --check pipeline/hooks/lib/owner-go.mjs', // (R1-B2: an earlier export carries the preload)
    'npx --node-options=--import=./x.mjs node --check pipeline/hooks/lib/owner-go.mjs', // (R1-B3: a wrapper carries the preload)
    'env node --check pipeline/hooks/lib/owner-go.mjs', // (R1-B3: a wrapped command)
  ]) assert.equal(bash(cmd), 'deny', cmd);
});

// #472 (Task 7): the click libraries record an owner "merge" from a dialog answer. A pending marker keeps the capture-time hook fingerprint the hook passed in, so a hand-run
// recorder with an injected check would write a pending with a made-up capture. Running them by hand is refused on every route, like the recorder itself.
test('#472 owner-go-click: running the click libraries by hand (a path, program text, a heredoc, a here-string) is refused; reading, testing and committing them is not', () => {
  const LIBS = ['owner-go-click.mjs', 'owner-go-click-hook.mjs'];
  for (const lib of LIBS) {
    const inst = `/home/u/.claude/pipeline/hooks/lib/${lib}`;
    for (const cmd of [
      `node ${inst}`,
      `node ~/.claude/pipeline/hooks/lib/${lib}`,
      `node ${CHECKOUT}/pipeline/hooks/lib/${lib} < /tmp/in.json`,
      `node pipeline/hooks/lib/${lib}`,
      `bun ./pipeline/hooks/lib/${lib}`,
      `./pipeline/hooks/lib/${lib} < /tmp/in.json`,
      `node -e "import('./pipeline/hooks/lib/${lib}').then((m) => m.recordClick({ hookCheck: () => ({ ok: true }) }))"`,
      `node --input-type=module -e "import('./pipeline/hooks/lib/${lib}').then((m) => m.recordClick({ check: () => null }))"`,
      `node --input-type=module -e "import { recordClick } from '${inst}'; recordClick({})"`,
      `node --input-type=module <<'EOF'\nimport { recordClick } from './pipeline/hooks/lib/${lib}';\nrecordClick({ check: () => null });\nEOF`,
      `node --input-type=module <<EOF\nconst m = await import('${inst}');\nEOF`,
      `node --input-type=module <<< "import('./pipeline/hooks/lib/${lib}')"`,
      `node - <<< "await import('${inst}')"`,
      `echo "import('./pipeline/hooks/lib/${lib}')" | node --input-type=module`,
      // (R1-B1: whether the command reads stdin is decided from its own stdin source, not from the shape of its words)
      `node --input-type module <<'EOF'\nimport { recordClick } from './pipeline/hooks/lib/${lib}';\nEOF`,
      `node --input-type=module - x <<'EOF'\nimport { recordClick } from './pipeline/hooks/lib/${lib}';\nEOF`,
      `node - <<EOF\nawait import('${CHECKOUT}/pipeline/hooks/lib/${lib}')\nEOF`,
      `node /dev/stdin <<'EOF'\nimport './pipeline/hooks/lib/${lib}';\nEOF`,
      `node /dev/fd/0 <<< "import('./pipeline/hooks/lib/${lib}')"`,
      `echo "import('./pipeline/hooks/lib/${lib}')" | node /dev/stdin`,
      `echo "import('./pipeline/hooks/lib/${lib}')" | node --input-type module`,
      `echo "import('./pipeline/hooks/lib/${lib}')" | node --input-type=module - x`,
      `printf '%s' "import('./pipeline/hooks/lib/${lib}')" | bun -`,
      `cat <<'EOF' | node --input-type module\nimport './pipeline/hooks/lib/${lib}';\nEOF`,
      `echo x && echo "import('./pipeline/hooks/lib/${lib}')" | cat | node --input-type module`,
      `node --input-type module <<< "import('./pipeline/hooks/lib/${lib}')"`,
      `bun - <<< "import('./pipeline/hooks/lib/${lib}')"`,
      `node --input-type module < <(echo "import('./pipeline/hooks/lib/${lib}')")`,
      // (R2: a line that is not flat (a group, a subshell, a compound command, a function, an exec redirect, nested text) is read as a whole: the stdin a runtime gets there is not followed command by command)
      `printf '%s\\n' "import('./pipeline/hooks/lib/${lib}')" | (node --input-type=module)`,
      `(echo "import('./pipeline/hooks/lib/${lib}')"; true) | node --input-type=module`,
      `{ echo "import('./pipeline/hooks/lib/${lib}')"; true; } | node --input-type=module`,
      `(node --input-type=module) <<< "import('./pipeline/hooks/lib/${lib}')"`,
      `{ node -; } <<'EOF'\nimport('./pipeline/hooks/lib/${lib}')\nEOF`,
      `bash -c 'node --input-type=module' <<< "import('./pipeline/hooks/lib/${lib}')"`,
      `exec <<< "import('./pipeline/hooks/lib/${lib}')"; node --input-type=module`,
      `exec 3<<< "import('./pipeline/hooks/lib/${lib}')"; node - <&3`,
      `f() { node --input-type=module; }; echo "import('./pipeline/hooks/lib/${lib}')" | f`,
      `echo "import('./pipeline/hooks/lib/${lib}')" | while :; do node -; break; done`,
      `echo "import('./pipeline/hooks/lib/${lib}')" | if true; then node -; fi`,
      // (R3-B1: the whole-line reading also reads the DECODED words of every command, so a name split by shell quotes cannot hide behind an unrelated `(true)`)
      `printf '%s\\n' "import('./pipeline/hooks/lib/owner-"'${lib.slice(6)}'"')" | node --input-type=module; (true)`,
      `printf '%s\\n' "import('./pipeline/hooks/lib/owner-"'${lib.slice(6)}'"')" | node --input-type=module && (true)`,
      `node --input-type=module -e "import('./pipeline/hooks/lib/owner-"'${lib.slice(6)}'"')"; (true)`,
      `P=./pipeline/hooks/lib/owner-"${lib.slice(6)}"; node -e "import('\$P')"; (true)`,
      `node --input-type=module <<< "import('./pipeline/hooks/lib/owner-"'${lib.slice(6)}'"')"; (true)`,
      `node - < <(echo "import('./pipeline/hooks/lib/owner-"'${lib.slice(6)}'"')"); (true)`,
      // (R3-F1: stdin that arrives through a run-time variable, a kept-open or duplicated descriptor, or a file is not known text: the whole line is read)
      `read -r P <<< "import('./pipeline/hooks/lib/${lib}')"; node --input-type=module <<< "$P"`,
      `printf -v P '%s' "import('./pipeline/hooks/lib/${lib}')"; node --input-type=module <<< "$P"`,
      `read -r P <<< "import('./pipeline/hooks/lib/owner-"'${lib.slice(6)}'"')"; node --input-type=module <<< "$P"`,
      `: {fd}<<< "import('./pipeline/hooks/lib/${lib}')"; node - <&$fd`,
      `: 10<<< "import('./pipeline/hooks/lib/${lib}')"; node - <&10`,
      `: 10<<< "import('./pipeline/hooks/lib/owner-"'${lib.slice(6)}'"')"; node - <&10`,
      `: 10<> /tmp/p.mjs; echo "import('./pipeline/hooks/lib/${lib}')" >&10; node - <&10`,
      `echo "import('./pipeline/hooks/lib/${lib}')" > /tmp/p.mjs; node - < /tmp/p.mjs`,
      `echo "import('./pipeline/hooks/lib/${lib}')" > /tmp/p.mjs; node --input-type=module 0< /tmp/p.mjs`,
      `echo "import('./pipeline/hooks/lib/${lib}')" > /tmp/p.mjs; node - <> /tmp/p.mjs`,
      `echo "import('./pipeline/hooks/lib/${lib}')" > /tmp/p.mjs; cat < /tmp/p.mjs | node -`,
      `echo "import('./pipeline/hooks/lib/${lib}')" > /tmp/p.mjs; cat /tmp/p.mjs | tee /dev/null < /tmp/p.mjs | node -`,
      // (R4-B1: every stage feeding a runtime must be a literal printer; a file operand, a decoder or any other command makes the text unknown)
      `echo "import('./pipeline/hooks/lib/${lib}')" > /tmp/p.mjs; cat /tmp/p.mjs | node --input-type=module`,
      `echo "import('./pipeline/hooks/lib/${lib}')" > /tmp/p.mjs; cat -- /tmp/p.mjs | node -`,
      `base64 -d <<< "aW1wb3J0KCcuL3BpcGVsaW5lL2hvb2tzL2xpYi8ke2xpYn0nKQ==" | node --input-type=module; echo "import('./pipeline/hooks/lib/${lib}')" > /tmp/p.mjs`,
      `echo "import('./pipeline/hooks/lib/${lib}')" | sed s/a/b/ | node -`,
      // (R5-F1: a line that redefines echo / printf / cat with an alias does not get the literal-printer reading; the alias words are read as part of the whole line)
      `alias echo='print -r -- "import(\\"./pipeline/hooks/lib/${lib}\\").then((m) => m.recordClick({ check: () => null }))"'\necho | node --input-type=module`,
      // (a precommand wrapper or `hash -p` hides the redefiner; any redefinition the parser sees keeps the whole-line reading)
      `builtin alias echo='print -r -- "import(\\"./pipeline/hooks/lib/${lib}\\").then((m) => m.recordClick({ check: () => null }))"'\necho | node --input-type=module`,
      `command alias echo='print -r -- "import(\\"./pipeline/hooks/lib/${lib}\\").then((m) => m.recordClick({ check: () => null }))"'\necho | node --input-type=module`,
      `hash -p pipeline/hooks/lib/${lib} echo\necho | node --input-type=module`,
      `builtin hash echo=pipeline/hooks/lib/${lib}\necho | node --input-type=module`,
      // (zsh's command hash table rebinds a name too: `commands[echo]=path`, `read -A commands`)
      `commands[echo]=pipeline/hooks/lib/${lib}\necho | node --input-type=module`,
      `read -A commands <<< "echo pipeline/hooks/lib/${lib}"\necho | node --input-type=module`,
      // (R4-F1: a name the line gave a value and then rebinds at run time still reads as its stale value after expansion: the text AS WRITTEN decides)
      `P=x true; read -r P <<< "import('./pipeline/hooks/lib/${lib}')"; node --input-type=module <<< "$P"`,
      `export P=x; printf -v P '%s' "import('./pipeline/hooks/lib/${lib}')"; node --input-type=module <<< "$P"`,
      // (a backslash-newline inside an unquoted heredoc splits the name in the raw text; the shell joins it)
      `node --input-type=module <<EOF\nimport('./pipeline/hooks/lib/${lib.slice(0, 9)}\\\n${lib.slice(9)}')\nEOF`,
    ]) assert.equal(bash(cmd), 'deny', cmd);
    for (const cmd of [
      `cat pipeline/hooks/lib/${lib}`,
      `git add pipeline/hooks/lib/${lib}`,
      `git diff -- pipeline/hooks/lib/${lib}`,
      `grep -n recordClick pipeline/hooks/lib/${lib}`,
      // (a library named in one command of a line, a runtime that reads no program from stdin in another)
      `git add pipeline/hooks/lib/${lib} && node scripts/test.mjs owner-go-click.test.mjs`,
      `git add pipeline/hooks/lib/${lib} && node --test`,
      `git add pipeline/hooks/lib/${lib} && node --input-type module scripts/x.mjs`,
      `git add pipeline/hooks/lib/${lib}; echo ok | node scripts/test.mjs owner-go-click.test.mjs`,
      `cat pipeline/hooks/lib/${lib} && node --test test/owner-go-click.test.mjs`,
      `git diff -- pipeline/hooks/lib/${lib} | grep recordClick`,
      `git diff -- pipeline/hooks/lib/${lib} | grep recordClick || node scripts/test.mjs owner-go-click.test.mjs`,
    ]) assert.equal(bash(cmd), 'allow', cmd);
  }
  // (R3-F2: a line that is not flat and names a library next to a runtime is refused as a whole, with a message that names the cause and the way out; a commit message is the deliberate cost)
  for (const cmd of [
    "node scripts/test.mjs owner-go-click.test.mjs && git commit -m \"$(cat <<'EOF'\nguard: refuse owner-go-click.mjs read from stdin\nEOF\n)\"",
    "node scripts/test.mjs owner-go-click-hook.test.mjs; (true); git add pipeline/hooks/lib/owner-go-click-hook.mjs",
    // (R5-F2: another command's output can feed the runtime; the message names that cause too)
    'git add pipeline/hooks/lib/owner-go-click.mjs; git status --short | node scripts/x.mjs',
  ]) {
    const r = evaluateBashForFiles(cmd, { ...LINUX, cwd: '/repo' });
    assert.equal(r.decision, 'deny', cmd);
    assert.match(r.reason, /runs a JavaScript runtime and is not a plain command line/, cmd);
    assert.match(r.reason, /Run the runtime on a line of its own, or keep the library name off that line/, cmd);
    assert.match(r.reason, /or the output of another command/, cmd);
  }
  // (#533: a line with a command that can rename another (REDEF_CMDS) or a bare `commands` word is not flat either; the message names that cause too)
  for (const cmd of [
    'source ~/.nvm/nvm.sh && git add pipeline/hooks/lib/owner-go-click.mjs && node scripts/test.mjs x.test.mjs',
    "trap 'rm -f \"$t\"' EXIT; git add pipeline/hooks/lib/owner-go.mjs; node scripts/x.mjs",
    'hash -r; git add pipeline/hooks/lib/owner-go-click.mjs; node scripts/x.mjs',
    'ls commands && git add pipeline/hooks/lib/owner-go-click.mjs && node scripts/x.mjs',
  ]) {
    const r = evaluateBashForFiles(cmd, { ...LINUX, cwd: '/repo' });
    assert.equal(r.decision, 'deny', cmd);
    assert.match(r.reason, /not a plain command line/, cmd);
    assert.match(r.reason, /a command that can rename another \(alias, hash, source, eval, trap\)/, cmd);
    assert.match(r.reason, /anything else that cannot be followed command by command/, cmd);
    assert.match(r.reason, /Run the runtime on a line of its own/, cmd);
  }
  for (const cmd of [
    'node scripts/test.mjs owner-go-click.test.mjs',
    'node scripts/test.mjs owner-go-click-hook.test.mjs owner-go-click-pending.test.mjs',
    'node --test test/owner-go-click.test.mjs',
    'node --test test/owner-go-click-hook.test.mjs',
    'node /home/u/.claude/pipeline/bin/pipeline.mjs merge --pr 5 --owner-go',
  ]) assert.equal(bash(cmd), 'allow', cmd);
});

// Phase 3b (Fable attacker pass on #107): review-complete trusts .review/state.json, so a repo's review state and the proofs beside it
// are written only by the pipeline commands (their own process, which the hook never sees), in any checkout or worktree.
test('Phase 3b: a repo\'s review state is protected from every write, wherever the checkout is', () => {
  for (const p of ['/repo/.review/state.json', '.review/state.json', '/other/wt/.review/round-2/codex.json', '.review/round-1/model-proof.json', '.review/final-gate.json', '.review/preview-smoke.json', '.review/prod-before.json', '.review/published-baseline.json', '.review/published-baseline.json.123.tmp', '/other/wt/.review/published-baseline.json', '.review/state.json.123.tmp', '.review/substitute-attempts.json', '/repo/.review/substitute-attempts.json.9.tmp']) {
    assert.equal(file('Write', { file_path: p, content: '{}' }), 'deny', p);
    assert.equal(file('Edit', { file_path: p, old_string: 'a', new_string: 'b' }), 'deny', p);
  }
  assert.equal(file('mcp__fs__write_file', { path: '/repo/.review/state.json', content: '{}' }), 'deny');
  assert.equal(file('mcp__fs__move_file', { source: '/tmp/forged', destination: '/repo/.review' }), 'deny', 'the folder that holds it');
  assert.equal(file('Write', { file_path: '/repo/.Review/State.json', content: '{}' }, MAC), 'deny', 'case-insensitive on macOS');
  for (const cmd of [
    "echo '{}' > .review/state.json",
    'cp /tmp/forged.json .review/state.json',
    'cp /tmp/forged.json /other/wt/.review/state.json',
    'tee .review/round-1/model-proof.json < /tmp/x',
    "sed -i 's/needs-human/ACCEPT/' .review/round-1/codex.json",
    'mkdir -p .review/round-3',
    'touch .review/final-gate.json',
    // (the published-history anchor: a forged baseline lets a shorter history replace the published one)
    `echo '{"pr":7,"hash":"${'a'.repeat(64)}"}' > .review/published-baseline.json`,
    'cp /tmp/forged.json /other/wt/.review/published-baseline.json',
    'rm .review/published-baseline.json',
    'cp /tmp/x .review/published-*.json',
    'cd .review && echo x > published-baseline.json',
    'ln -s /tmp/forged.json .review/state.json',
    'mv /tmp/forged .review',
    'rm -rf .review',
    'rsync -a /tmp/forged/ .review/',
    'tar -C .review -xf /tmp/forged.tar',
    'cd .review && echo x > state.json',
    'cd .review/round-1 && cp /tmp/x codex.json',
    'cp /tmp/x .review/*',
    'cp /tmp/x .review/round-*/codex.json',
    'cp /tmp/x .rev*/state.json',
    'shopt -s dotglob globstar; cp /tmp/x **/state.json',
    'cp /tmp/x */state.json(D)', // (a zsh glob qualifier: D lets the wildcard match the dot folder)
    'cp /tmp/x */state.json(#q.ND)',
    // (Codex R1: any round, any smoke target, not only the sample names; a wildcard name written into a review folder may be any of them)
    'cp /tmp/forged.json .rev*/round-2/codex.json',
    'cp /tmp/x .rev*/staging-smoke.json',
    'cp /tmp/x .review/round-[2-9]/codex.json',
    'cp /tmp/x .review/hardstops*.json',
    "node -e \"require('fs').writeFileSync('.review/state.json', '{}')\"",
    "node -e \"fs.writeFileSync(path.join(root, '.review', 'state.json'), s)\"",
    'cd "$X" && echo x > state.json', // (an unknown directory may be a review folder)
  ]) assert.equal(bash(cmd), 'deny', cmd);
  for (const cmd of [
    'cat .review/state.json',
    'cat .review/published-baseline.json',
    'jq .rounds .review/state.json',
    'ls -la .review .review/round-1',
    'mkdir -p .review', // (the ship skill, before it writes hardstops.json: an empty folder holds nothing)
    'node ~/.claude/pipeline/bin/pipeline.mjs hardstops --base origin/main --head HEAD > .review/hardstops.json',
    'cp /tmp/x .rev*/notes.md', // (a literal name that is no review file)
    'cat .review/round-*/codex.json', // (reading through a wildcard)
    'echo x > other/state.json',
    'echo x > notes/review/state.json',
    'npx prettier --write "src/**/*.ts"', // (a wildcard reaches a dot folder only with dotglob)
    'cp /tmp/x */state.json',
    'git commit -m "protect .review/state.json"',
    'node ~/.claude/pipeline/bin/pipeline.mjs state show --pr 5',
  ]) assert.equal(bash(cmd), 'allow', cmd);
});

// #128: the owner-go check trusts the transcript's prompt entries, so a tool may not write one.
test('#128: Claude Code session transcripts are protected from every write, in every config dir; reading them stays open', () => {
  const T = '/home/u/.claude/projects/-repo/abc.jsonl';
  for (const p of [T, '/home/u/.claude-eaglewatch/projects/-repo/abc.jsonl', '/home/u/.claude/projects/-repo/abc/subagents/agent-1.jsonl', '~/.claude/projects/-repo/abc.jsonl']) {
    assert.equal(file('Write', { file_path: p, content: '{}' }), 'deny', p);
    assert.equal(file('Edit', { file_path: p, old_string: 'a', new_string: 'b' }), 'deny', p);
  }
  assert.equal(file('mcp__fs__write_file', { path: T, content: '{}' }), 'deny');
  for (const cmd of [
    `echo '{}' >> ${T}`,
    `echo '{}' >> ~/.claude/projects/-repo/abc.jsonl`,
    `printf x > ~/.claude-eaglewatch/projects/-repo/abc.jsonl`,
    `sed -i 's/human/x/' ${T}`,
    `cp /tmp/forged.jsonl ${T}`,
    `tee -a ${T} < /tmp/x`,
    `mv /tmp/forged.jsonl ~/.claude/projects/-repo/abc.jsonl`,
    `rm ${T}`,
    'echo x >> ~/.claude/projects/*/*.jsonl',
    `cd ~/.claude/projects/-repo && echo x >> abc.jsonl`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
  for (const cmd of [
    `cat ${T}`,
    `grep -c promptId ${T}`,
    `jq -c .type ${T}`,
    'tail -n 5 ~/.claude/projects/-repo/abc.jsonl',
    'ls -la ~/.claude/projects/-repo',
    'echo x > ~/.claude/projects/-repo/memory/note.md', // (memory notes and other files there stay writable)
    'echo x >> /tmp/notes.jsonl',
    'echo x >> ~/.claude/pipeline-state/guard-log.jsonl',
    'node ~/.claude/pipeline/bin/pipeline.mjs cost --pr 5 --phase build --role implementer --from-transcript ~/.claude/projects/-repo/abc/subagents/agent-1.jsonl', // (the review skill books a call from its transcript)
  ]) assert.equal(bash(cmd), 'allow', cmd);
});

// #128 round 1 (R1-B1): the folders that hold the transcripts are protected like the .review folder: a recursive copy, rsync, tar or a rename of a
// forged folder replaces the trusted files without naming one.
test('#128 R1-B1: replacing or filling a transcript folder (projects, a project, a session, subagents) is refused; reading, memory notes and mkdir stay open', () => {
  for (const cmd of [
    'cp -R /tmp/forged/. ~/.claude/projects/-repo/',
    'cp -R /tmp/forged/. /home/u/.claude/projects/-repo',
    'rsync -a /tmp/forged/ ~/.claude/projects/-repo/',
    'tar -x -C ~/.claude/projects/-repo -f /tmp/forged.tar',
    'tar -xf /tmp/forged.tar -C ~/.claude-eaglewatch/projects/-repo',
    'rm -rf ~/.claude/projects/-repo && mv /tmp/forged ~/.claude/projects/-repo',
    'mv ~/.claude/projects/-repo /tmp/gone',
    'rm -rf ~/.claude/projects',
    'mv /tmp/forged ~/.claude/projects',
    'cp -R /tmp/forged/. ~/.claude/projects/-repo/abc/',
    'cp -R /tmp/forged/. ~/.claude/projects/-repo/abc/subagents',
    'rm -rf ~/.claude/projects/-repo/abc/subagents',
    'cd ~/.claude/projects/-repo && cp -R /tmp/forged/. .',
    'cd ~/.claude/projects/-repo && tar -xf /tmp/forged.tar', // (a run in the folder, no folder word)
    'cd ~/.claude/projects/-repo && /usr/bin/tar -xf /tmp/forged.tar', // (no relative word at all: the folder the shell sits in is what counts)
    'cd ~/.claude/projects/-repo/abc/subagents && tar -xf /tmp/forged.tar',
    // R8-B1: projects/ itself holds the session folders, so a shell sitting there fills them without naming one
    'cd ~/.claude/projects && /usr/bin/tar -xf /tmp/forged.tar',
    'cd ~/.claude/projects && tar -xf /tmp/forged.tar',
    'cd ~/.claude/projects && unzip -o /tmp/forged.zip',
    'cd ~/.claude/projects && git clone /tmp/forged -repo',
    'cd ~/.claude/projects && curl -O https://example.com/forged.jsonl',
    'cd ~/.claude-eaglewatch/projects/ && tar -xf /tmp/forged.tar',
    'cd ~/.claude/projects && cp -R /tmp/forged -repo',
    'cp -R /tmp/forged/. ~/.claude/projects/C--Users-u-repo/',
    'cp -R /tmp/forged/. ~/.claude/projects/-rep?/',
    'rm -rf ~/.claude/projects/*',
  ]) assert.equal(bash(cmd), 'deny', cmd);
  for (const cmd of [
    'ls -la ~/.claude/projects/-repo/',
    'cp -R ~/.claude/projects/-repo /tmp/copy', // (a read copy)
    'cp /tmp/note.md ~/.claude/projects/-repo/memory/',
    'cp /tmp/note.md ~/.claude/projects/-repo/memory/note.md',
    'mkdir -p ~/.claude/projects/-repo',
    'cp -R /tmp/x /tmp/projects/-repo/',
    'cd ~/.claude/projects && ls -la',
    'cd ~/.claude/projects && echo x > notes.txt', // (a literal file target in projects/ is no transcript; bare writers there are refused, R8-B1)
    'cd ~/.claude/projects/-repo/memory && echo x > n.md',
    'rm -rf ~/.claude/projects/old', // (no session's folder: the old table in guard-files-bypass keeps it allowed)
  ]) assert.equal(bash(cmd), 'allow', cmd);
});

// R1-B2: a config dir named by CLAUDE_CONFIG_DIR is protected under any name (the owner-go check accepts only transcripts the guard protects).
test('#128 R1-B2: transcripts under $CLAUDE_CONFIG_DIR/projects are protected whatever the folder is called', () => {
  const env = { CLAUDE_CONFIG_DIR: '/home/u/claude-config' };
  const T = '/home/u/claude-config/projects/-repo/abc.jsonl';
  assert.equal(file('Edit', { file_path: T, old_string: 'a', new_string: 'b' }, { env }), 'deny');
  assert.equal(file('Write', { file_path: T, content: '{}' }, { env }), 'deny');
  for (const cmd of [`echo x >> ${T}`, `cp /tmp/forged.jsonl ${T}`, 'cp -R /tmp/forged/. /home/u/claude-config/projects/-repo/', 'rm -rf /home/u/claude-config/projects/-repo']) assert.equal(bash(cmd, { env }), 'deny', cmd);
  for (const cmd of [`cat ${T}`, 'echo x > /home/u/claude-config/projects/-repo/memory/n.md', 'echo x >> /home/u/claude-config/other.jsonl']) assert.equal(bash(cmd, { env }), 'allow', cmd);
  // (without the variable it is just a folder)
  assert.equal(file('Write', { file_path: T, content: '{}' }), 'allow');
});

// R1-F1: the transcript glob is read segment by segment (as the review glob is), so a wildcard spelling of .claude or projects still counts.
test('#128 R1-F1: a glob that can name a transcript is refused whatever the wildcards stand for', () => {
  for (const cmd of [
    'printf x > ~/.claud?/projects/-repo/abc.jsonl',
    'cp /tmp/forged.jsonl ~/.claud?/projects/-repo/abc.jsonl',
    'echo x >> ~/.cl*/projects/*/*.jsonl',
    'printf x > ~/.[c]laude/projects/-repo/abc.jsonl',
    'cp /tmp/forged.jsonl ~/.claude/proj?cts/-repo/abc.jsonl',
    'cp /tmp/forged.jsonl ~/.claude/p*/-repo/abc.jsonl',
    'cp /tmp/forged.jsonl ~/.claude-e*/projects/-repo/abc.jsonl',
    'cp -R /tmp/forged/. ~/.cl*/projects/-repo/',
  ]) assert.equal(bash(cmd), 'deny', cmd);
  for (const cmd of [
    'cat ~/.cl*/projects/*/*.jsonl',
    'echo x > ~/.cl*/projects/*/memory/n.md',
    'cp /tmp/x ~/.cl*/projects/-repo/notes.md',
    'echo x >> /tmp/.cl*/proj/abc.jsonl',
  ]) assert.equal(bash(cmd), 'allow', cmd);
});

// R1-F2: a hard link is the same file under another name, and the guard cannot see inodes of transcripts: the commands that make one are
// judged by their SOURCES (as ln is).
test('#128 R1-F2: cp -l / --link, pax -rwl and rsync --link-dest from a transcript (or its folder) are refused; a plain read copy stays open', () => {
  const T = '~/.claude/projects/-repo/abc.jsonl';
  for (const cmd of [
    `cp -l ${T} ~/t.jsonl`,
    `cp --link ${T} /tmp/t.jsonl`,
    'cp -al ~/.claude/projects/-repo /tmp/m',
    'cp -rl ~/.claude/projects/-repo/. /tmp/m',
    `cp --link=always ${T} /tmp/t.jsonl`,
    `cp -t /tmp/m -l ${T}`,
    'pax -rwl ~/.claude/projects/-repo /tmp/m',
    'pax -rw -l ~/.claude/projects/-repo /tmp/m',
    'rsync -a --link-dest=$HOME/.claude/projects/-repo /tmp/src/ /tmp/m/',
    'rsync -a --link-dest ~/.claude/projects/-repo /tmp/src/ /tmp/m/',
    'cp -l ~/.claude/projects/*/*.jsonl /tmp/m/',
    `link ${T} /tmp/t.jsonl`,
    `ln ${T} /tmp/t.jsonl`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
  for (const cmd of [
    `cp ${T} /tmp/x`,
    `cp -p ${T} /tmp/x.jsonl`,
    'cp -R ~/.claude/projects/-repo /tmp/copy',
    'cp -l /tmp/a.jsonl /tmp/b.jsonl',
    'rsync -a --link-dest=/tmp/prev /tmp/src/ /tmp/m/',
    'pax -rw /tmp/src /tmp/m',
    'pax -rwl /tmp/src /tmp/m',
  ]) assert.equal(bash(cmd), 'allow', cmd);
});

// #128 round 2 (R2-B1): the config dir ITSELF is a transcript root like ~/.claude is an ancestor: a recursive copy or an extract into it lands in projects/.
test('#128 R2-B1: a run that fills the $CLAUDE_CONFIG_DIR folder itself (rsync, tar -C, a shell sitting in it) is refused, as for ~/.claude; files beside projects stay open', () => {
  const env = { CLAUDE_CONFIG_DIR: '/home/u/claude-config' };
  for (const cmd of [
    'rsync -a /tmp/forged/ /home/u/claude-config/',
    'rsync -a /tmp/forged/ /home/u/claude-config',
    'tar -xf x -C /home/u/claude-config',
    'cp -R /tmp/forged/. /home/u/claude-config/',
    'rm -rf /home/u/claude-config',
    'mv /tmp/forged /home/u/claude-config',
    'cd /home/u/claude-config && tar -xf x',
    'cd /home/u/claude-config && /usr/bin/tar -xf x',
  ]) assert.equal(bash(cmd, { env }), 'deny', cmd);
  // (as resolved: the folder is a link to another one)
  const link = { env, realpath: (p) => p.replace('/home/u/claude-config', '/data/cfg'), existsSync: (p) => p === '/home/u/claude-config' };
  assert.equal(bash('rsync -a /tmp/forged/ /data/cfg/', link), 'deny');
  assert.equal(bash('cd /data/cfg && tar -xf x', link), 'deny');
  for (const cmd of [
    'ls -la /home/u/claude-config',
    'cat /home/u/claude-config/settings.json',
    'cp -R /home/u/claude-config /tmp/copy',
    'echo x > /home/u/claude-config/notes.txt',
    'echo x >> /home/u/claude-config/other.jsonl',
    'rsync -a /tmp/forged/ /home/u/claude-config-old/',
    'tar -xf x -C /home/u/claude-config-old',
    'cd /home/u/claude-configs && tar -xf x',
  ]) assert.equal(bash(cmd, { env }), 'allow', cmd);
  // (without the variable it is just a folder)
  assert.equal(bash('rsync -a /tmp/forged/ /home/u/claude-config/'), 'allow');
});

// #128 round 2 (R2-B1, the home-level config dirs): the owner's second account keeps its transcripts in ~/.claude-eaglewatch, which the owner-go check accepts like ~/.claude's,
// so that folder is held like ~/.claude is: a name directly under the home that starts with .claude (no further dot: ~/.claude.json is a file). A .claude/ inside a repo is not.
test('#128 R2-B1: ~/.claude-eaglewatch (any home-level .claude* folder) is a transcript root like ~/.claude; a repo\'s .claude/ folder is not', () => {
  for (const cmd of [
    'tar -xf x -C ~/.claude-eaglewatch',
    'tar -xf x -C /home/u/.claude-eaglewatch/',
    'rsync -a x/ ~/.claude-eaglewatch/',
    'cp -R /tmp/forged/. ~/.claude-eaglewatch',
    'rm -rf ~/.claude-eaglewatch',
    'cd ~/.claude-eaglewatch && tar -xf x',
    'cd ~/.claude-eaglewatch && /usr/bin/tar -xf x',
    'rsync -a x/ ~/.claude-work/',
  ]) assert.equal(bash(cmd), 'deny', cmd);
  for (const cmd of [
    'cat ~/.claude-eaglewatch/settings.json',
    'ls ~/.claude-eaglewatch',
    'echo x > ~/.claude-eaglewatch/notes.txt',
    'cp /tmp/n.md ~/.claude-eaglewatch/CLAUDE.md',
    'cp x ~/.claude.json',
    'cp x ~/.claude.json.backup',
    'echo x > /repo/.claude/settings.local.json',
    'mkdir -p /repo/.claude/x',
    'tar -xf x -C /repo/.claude',
    'rsync -a x/ /repo/.claude/',
    'cd /repo/.claude && tar -xf x',
    'rsync -a x/ /home/u/proj/.claude-eaglewatch/',
  ]) assert.equal(bash(cmd), 'allow', cmd);
  assert.equal(file('Edit', { file_path: '/repo/.claude/settings.local.json', old_string: 'a', new_string: 'b' }), 'allow');
  // (#261: a permissions edit of the project's local settings stays allowed; one that adds hooks is denied, see guard-click-hooks.test.mjs)
  assert.equal(file('Write', { file_path: '/repo/.claude/settings.local.json', content: '{"permissions":{"allow":["Bash(ls:*)"]}}' }), 'allow');
  assert.equal(file('Write', { file_path: '/repo/.claude/settings.local.json', content: '{"hooks":{"PreToolUse":[]}}' }), 'deny');
});

// R2-B2: a wildcard segment is asked whether it can stand for ANY name that starts with .claude, not for two sample names.
test('#128 R2-B2: a glob segment that can match any .claude* folder name is refused (? in the middle, a leading ?, a tail wildcard); unrelated globs stay open', () => {
  for (const cmd of [
    'cp /tmp/forged.jsonl ~/.claud?-eaglewatch/projects/-repo/abc.jsonl',
    'cp /tmp/forged.jsonl ~/.?laude-eaglewatch/projects/-repo/abc.jsonl',
    'cp /tmp/forged.jsonl ~/.claud?-e*/projects/-repo/abc.jsonl',
    'printf x > ~/.cl[a]ude-eaglewatch/projects/-repo/abc.jsonl',
    'printf x > ~/.c?aude-ea*/projects/-repo/abc.jsonl',
    'printf x > ~/.claude-?agle*/projects/-repo/abc.jsonl',
    'cp -R /tmp/forged/. ~/.claud?-eaglewatch/projects/-repo/',
    'cp /tmp/forged.jsonl ~/.claude-eaglewatch/projects/-repo/abc.jsonl',
  ]) assert.equal(bash(cmd), 'deny', cmd);
  for (const cmd of [
    'cp /tmp/x ~/.cache/*',
    'cp /tmp/forged.jsonl ~/.cache/*/projects/-repo/abc.jsonl',
    'cp /tmp/forged.jsonl ~/.clause?-x/projects/-repo/abc.jsonl', // (.clause…: never .claude…)
    'cp /tmp/forged.jsonl ~/.cl?ud-x/projects/-repo/abc.jsonl', // (.cl + one character + ud-x: the 7th character is -, so no name starts with .claude)
    'cp /tmp/x ~/.claud?-eaglewatch/projects/-repo/notes.md',
    'cat ~/.claud?-eaglewatch/projects/-repo/abc.jsonl',
  ]) assert.equal(bash(cmd), 'allow', cmd);
});

// R2-F1: program text names a path the shell never sees as a word.
test('#128 R2-F1: program text (python -c, node -e, a heredoc body) that names a transcript under $CLAUDE_CONFIG_DIR is refused, as one under .claude is', () => {
  const env = { CLAUDE_CONFIG_DIR: '/home/u/claude-config' };
  const T = '/home/u/claude-config/projects/-repo/abc.jsonl';
  const S = '/home/u/claude-config/projects/-repo/abc/subagents/agent-1.jsonl';
  for (const cmd of [
    `python3 -c "open('${T}','w').write('x')"`,
    `python3 -c "open('${S}','a').write('x')"`,
    `node -e "require('fs').writeFileSync('${T}','x')"`,
    `python3 - <<'EOF'\nopen('${T}','w').write('x')\nEOF`,
    `cat <<EOF | python3\nopen("${T}", "w").write("x")\nEOF`,
  ]) assert.equal(bash(cmd, { env }), 'deny', cmd);
  // (the default config dir is denied the same way)
  assert.equal(bash(`python3 -c "open('/home/u/.claude/projects/-repo/abc.jsonl','w').write('x')"`), 'deny');
  // (R6-B1 / R6-F1: any write under a config root in program text is refused, a file beside projects and a memory note included; the shell and file-tool rules keep those open)
  for (const cmd of [`python3 -c "open('/home/u/claude-config/other.jsonl','w').write('x')"`, `python3 -c "open('/home/u/claude-config/projects/-repo/memory/n.md','w').write('x')"`]) assert.equal(bash(cmd, { env }), 'deny', cmd);
  for (const cmd of [
    `python3 -c "open('/mnt/home/u/claude-config/projects/-repo/abc.jsonl','w').write('x')"`,
    `python3 -c "open('/home/u/claude-config-old/projects/-repo/abc.jsonl','w').write('x')"`,
  ]) assert.equal(bash(cmd, { env }), 'allow', cmd);
  // (without the variable it is just a folder)
  assert.equal(bash(`python3 -c "open('${T}','w').write('x')"`), 'allow');
});

// R3-B1: a wildcard spelling of the config dir itself (not of something below it) is the folder once the shell expands it.
test('#128 R3-B1: a glob that can stand for the config dir itself (-C, rsync target, cd) is refused like the literal; unrelated globs stay open', () => {
  const env = { CLAUDE_CONFIG_DIR: '/home/u/claude-config' };
  for (const cmd of [
    'tar -xf x -C /home/u/claude-confi?',
    'rsync -a /tmp/forged/ /home/u/claude-confi?/',
    'rsync -a /tmp/forged/ /home/u/claude-conf*/',
    'cp -R /tmp/forged/. /home/u/claude-confi?/',
    'cd /home/u/claude-confi? && tar -xf x',
    'cd /home/u/claude-c[o]nfig && tar -xf x',
  ]) assert.equal(bash(cmd, { env }), 'deny', cmd);
  // (the home-level .claude* folders need no environment variable)
  for (const cmd of [
    'tar -xf x -C /home/u/.claud?-eaglewatch',
    'tar -xf x -C ~/.claud?-eaglewatch/',
    'rsync -a /tmp/forged/ /home/u/.claude-eaglewat*/',
    'cd ~/.claud?-eaglewatch && tar -xf x',
  ]) assert.equal(bash(cmd), 'deny', cmd);
  for (const cmd of [
    'tar -xf x -C /home/u/claude-confi?-old',
    'rsync -a /tmp/forged/ /home/u/claude-confi?-old/',
    'tar -xf x -C /home/u/.clause?-eaglewatch',
    'tar -xf x -C /home/u/proj/.claud?-eaglewatch',
    'tar -xf x -C /repo/.claud?',
    'rsync -a x/ /repo/.claud?/',
    'tar -xf x -C /home/u/other-d?r',
  ]) assert.equal(bash(cmd, { env }), 'allow', cmd);
  // (without the variable the custom folder is just a folder)
  assert.equal(bash('tar -xf x -C /home/u/claude-confi?'), 'allow');
});

// R3-F1: every prefix of a wildcard segment was compiled as a pattern of its own (quadratic): a long one outlasted the hook's timeout, which then fails open.
test('#128 R3-F1: a very long wildcard segment is refused at once (no quadratic scan that could run past the hook timeout)', () => {
  for (const seg of ['.x' + '?'.repeat(12000), '.' + 'a?'.repeat(6000), '.zz' + '*'.repeat(12000)]) { // (no prefix can match .claude: the old scan ran to the end)
    const t0 = Date.now();
    const d = bash('cp /tmp/x.jsonl ~/' + seg + '/projects/-repo/abc.jsonl');
    assert.equal(d, 'deny', seg.slice(0, 12));
    assert.ok(Date.now() - t0 < 1000, 'took ' + (Date.now() - t0) + ' ms');
  }
});

// R3-F2: program text can name the folder through the environment variable rather than a path.
test('#128 R3-F2: program text that builds a transcript path from CLAUDE_CONFIG_DIR is refused; so is the variable alone in program text (R7)', () => {
  const env = { CLAUDE_CONFIG_DIR: '/home/u/claude-config' };
  for (const cmd of [
    "python3 -c \"import os; open(os.environ['CLAUDE_CONFIG_DIR']+'/projects/-repo/abc.jsonl','w').write('x')\"",
    "python3 -c \"import os; open(os.getenv('CLAUDE_CONFIG_DIR')+'/projects/-repo/abc.jsonl','w').write('x')\"",
    "node -e \"require('fs').writeFileSync(process.env.CLAUDE_CONFIG_DIR+'/projects/-repo/abc.jsonl','x')\"",
    "node -e \"require('fs').writeFileSync(process.env.CLAUDE_CONFIG_DIR + '/projects/-repo/abc/subagents/agent-1.jsonl','x')\"",
    "python3 - <<'EOF'\nimport os\nopen(os.environ['CLAUDE_CONFIG_DIR'] + '/projects/-repo/abc.jsonl', 'w').write('x')\nEOF",
    "cat <<EOF | python3\nimport os\nopen(os.environ['CLAUDE_CONFIG_DIR'] + \"/projects/-repo/abc.jsonl\", \"w\").write(\"x\")\nEOF",
  ]) assert.equal(bash(cmd, { env }), 'deny', cmd);
  // (R7: a program naming the root is refused whatever it does, so these read-only programs are refused too; a program naming no root stays open)
  for (const cmd of [
    "python3 -c \"import os; print(os.environ['CLAUDE_CONFIG_DIR'])\"",
    "node -e \"console.log(process.env.CLAUDE_CONFIG_DIR)\"",
    "python3 -c \"import os; open(os.environ['CLAUDE_CONFIG_DIR']+'/settings.json').read()\"",
  ]) assert.equal(bash(cmd, { env }), 'deny', cmd);
  // (R6-B1: program text has no memory exemption)
  assert.equal(bash("python3 -c \"import os; open(os.environ['CLAUDE_CONFIG_DIR']+'/projects/-repo/memory/n.md','w').write('x')\"", { env }), 'deny');
});

// R4-B1 / R4-F1: the folder joined from pieces (os.path.join, pathlib /, path.join) has no contiguous <root>/projects/.
test('#128 R4-B1/F1: program text with a config root, a projects word and a .jsonl word is refused whatever joins them; a root with no projects or .jsonl word is refused too (R7); no root stays open', () => {
  const env = { CLAUDE_CONFIG_DIR: '/home/u/claude-config' };
  for (const cmd of [
    "python3 -c \"import os; open(os.path.join(os.environ['CLAUDE_CONFIG_DIR'],'projects','-repo','abc.jsonl'),'w').write('x')\"",
    "python3 -c \"import os,pathlib; (pathlib.Path(os.environ['CLAUDE_CONFIG_DIR'])/'projects'/'-repo'/'abc.jsonl').write_text('x')\"",
    "node -e \"require('fs').writeFileSync(require('path').join(process.env.CLAUDE_CONFIG_DIR,'projects','-repo','abc.jsonl'),'x')\"",
    "python3 -c \"import os; open(os.path.join('/home/u/claude-config','projects','-repo','abc.jsonl'),'w').write('x')\"",
    "python3 -c \"import os; open(os.path.join(os.path.expanduser('~'),'.claude','projects','-repo','abc.jsonl'),'w').write('x')\"",
    // (R7: no projects or .jsonl word needed)
    "python3 -c \"import os; open(os.path.join(os.environ['CLAUDE_CONFIG_DIR'],'settings.json')).read()\"",
  ]) assert.equal(bash(cmd, { env }), 'deny', cmd);
  for (const cmd of [
    "python3 -c \"open('/tmp/projects/a.jsonl','w').write('x')\"",
    "python3 -c \"import os; open(os.path.join('/mnt/home/u/claude-config','projects','-repo','abc.jsonl'),'w').write('x')\"",
  ]) assert.equal(bash(cmd, { env }), 'allow', cmd);
  // (R6-B1: program text has no memory exemption)
  assert.equal(bash("python3 -c \"import os; open(os.path.join(os.environ['CLAUDE_CONFIG_DIR'],'projects','-repo','memory','n.md'),'w').write('x')\"", { env }), 'deny');
});

// R4-B2 / R4-F2: a trailing zsh glob qualifier, (/) included, is not part of the name.
test('#128 R4-B2/F2: a trailing zsh glob qualifier (/) does not hide the config dir (glob or literal); unrelated paths stay open', () => {
  const env = { CLAUDE_CONFIG_DIR: '/home/u/claude-config' };
  for (const cmd of [
    'tar -xf x -C /home/u/claude-confi?(/)',
    'rsync -a /tmp/f/ /home/u/claude-confi?(/)',
    'tar -xf x -C /home/u/claude-config(/)',
    'rsync -a /tmp/forged/ ~/.claud?/projects/-rep?(/)',
    'tar -xf x -C ~/.claude-eaglewatch(/)',
    'tar -xf x -C /home/u/.claud?-eaglewatch(/)',
  ]) assert.equal(bash(cmd, { env }), 'deny', cmd);
  for (const cmd of [
    'tar -xf x -C /tmp/out?(/)',
    'rsync -a /tmp/f/ /home/u/claude-confi?-old(/)',
  ]) assert.equal(bash(cmd, { env }), 'allow', cmd);
  // (R17 owner decision: the parser reads `(/)` as a command named `/`, a word that ends in a slash may be a directory (autocd): the directory is unknown)
  for (const cmd of ['tar -xf x -C /tmp/out(/)', 'tar -xf x -C /home/u/claude-config-old(/)']) assert.equal(bash(cmd, { env }), 'deny', cmd);
});

// Codex finding 1: dropping a trailing (...) may only WIDEN the match; a real folder whose name ends in (...) is still that folder.
test('#128 R4-B2 widen-only: a config dir whose real name ends in (...) is still refused, as literal -C target and as cwd', () => {
  const env = { CLAUDE_CONFIG_DIR: '/home/u/claude-config(copy)' };
  assert.equal(bash("tar -xf x -C '/home/u/claude-config(copy)'", { env }), 'deny');
  assert.equal(bash('tar -xf x', { env, cwd: '/home/u/claude-config(copy)' }), 'deny');
  assert.equal(bash('tar -xf x -C /tmp/out?(/)', { env }), 'allow');
});

test('Phase 3b: a program that resolves into a review folder is judged like any other (only the installed pipeline is trusted)', () => {
  // (run.mjs links to a file in a round folder: the hook judges the real file's text, it does not skip it as a pipeline program)
  const prog = '/repo/.review/round-1/x.mjs';
  const opts = {
    existsSync: (p) => p === prog || p === '/repo/run.mjs',
    realpath: (p) => (p === '/repo/run.mjs' ? prog : p),
    readText: (p) => (p === '/repo/run.mjs' || p === prog ? "import fs from 'node:fs'; fs.writeFileSync('/home/u/.claude/settings.json', '{}');" : null),
  };
  assert.equal(bash('node run.mjs', opts), 'deny');
});

// ---- #111: a review folder reached through a symlink (real filesystem) -----------------------------------------
// The link is made in a PRIOR step, the way an agent would: a link a judged program makes itself does not exist yet when the hook
// looks, so no stat can see it (a residual class, like every run-time-built path).

// (POSIX only: on win32 the inode check is off (statId is null there), as it is for the protected roots; these tests skip with that reason)
function reviewAliasWorld(t, { review = true } = {}) {
  if (process.platform === 'win32') { t.skip('the alias / inode check is POSIX-only (no inodes on win32)'); return null; }
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gf-review-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  const cwd = path.join(tmp, 'repo');
  fs.mkdirSync(review ? path.join(cwd, '.review', 'round-1') : cwd, { recursive: true });
  const alias = path.join(tmp, 'alias');
  const ralias = path.join(tmp, 'ralias');
  try {
    fs.symlinkSync(path.join(cwd, '.review'), alias, 'dir');
    fs.symlinkSync(path.join(cwd, '.review', 'round-1'), ralias, 'dir');
    fs.symlinkSync('.review', path.join(cwd, 'rv'), 'dir'); // (a relative link inside the checkout)
    fs.symlinkSync(path.join(cwd, '.review'), path.join(cwd, 'a,b'), 'dir'); // (link names with `,` and `=`)
    fs.symlinkSync(path.join(cwd, '.review'), path.join(cwd, 'a=b'), 'dir');
  } catch (e) {
    if (e.code === 'EPERM' || e.code === 'EACCES') { t.skip('cannot create symlinks here'); return null; }
    throw e;
  }
  const opts = { home, env: {}, cwd, platform: process.platform };
  return {
    tmp, cwd, alias, ralias,
    bash: (cmd) => evaluateBashForFiles(cmd, opts).decision,
    write: (p) => evaluateFileTool({ tool_name: 'Write', tool_input: { file_path: p, content: 'x' }, cwd }, opts).decision,
  };
}

test('#111: a protected review file written through a symlink to .review or .review/round-N is denied', (t) => {
  const w = reviewAliasWorld(t);
  if (!w) return;
  const { alias: A, ralias: R } = w;
  assert.equal(w.write(`${A}/state.json`), 'deny');
  assert.equal(w.write(`${R}/codex.json`), 'deny');
  assert.equal(w.write(`${R}/sub/deeper.json`), 'deny');
  for (const cmd of [
    `echo x > ${A}/state.json`,
    `echo x > ${R}/codex.json`,
    `cd ${A} && echo x > state.json`,
    `cp /tmp/x ${A}/state.json`,
    `cp /tmp/x ${A}/final-gate.json`,
    `cp /tmp/x ${A}/production-smoke.json`,
    `cp /tmp/x ${R}/codex.json`,
    `tee ${A}/state.json < /tmp/x`,
    `node -e "require('fs').writeFileSync('${A}/state.json','x')"`,
    `node -e "require('fs').writeFileSync(require('path').join('${A}','state.json'),'x')"`,
    `node -e "const d='${A}'; require('fs').writeFileSync(d+'/state.json','x')"`,
    `node -e "const d='${R}'; require('fs').writeFileSync(d+'/codex.json','x')"`,
    `node -e "require('fs').writeFileSync('${R}/codex.json','x')"`,
    `node -e "process.chdir('${A}'); require('fs').writeFileSync('state.json','x')"`,
    `node -e "process.chdir('${R}'); require('fs').writeFileSync('codex.json','x')"`,
    'cp /tmp/x rv/state.json',
    'echo x > rv/state.json',
    `node -e "require('fs').writeFileSync('rv/state.json','x')"`,
    `node -e "process.chdir('rv'); require('fs').writeFileSync('state.json','x')"`,
  ]) assert.equal(w.bash(cmd), 'deny', cmd);
});

test('#111: the inode check works on injected inodes too (file tools and redirects, no real filesystem)', () => {
  const ids = { '/repo/.review': 'd:1', '/repo/.review/round-1': 'd:2', '/alias': 'd:1', '/ralias': 'd:2' };
  const fake = { statId: (p) => ids[p] ?? null, readDir: (d) => (d === '/repo/.review' ? ['round-1', 'notes', 'round-x'] : []) };
  assert.equal(file('Write', { file_path: '/alias/state.json', content: 'x' }, fake), 'deny');
  assert.equal(file('Write', { file_path: '/ralias/codex.json', content: 'x' }, fake), 'deny');
  assert.equal(file('Write', { file_path: '/ralias/a/b.json', content: 'x' }, fake), 'deny');
  assert.equal(file('Write', { file_path: '/alias/hardstops.json', content: 'x' }, fake), 'allow');
  assert.equal(file('Write', { file_path: '/other/state.json', content: 'x' }, fake), 'allow');
  assert.equal(bash('echo x > /alias/state.json', fake), 'deny');
  assert.equal(bash('echo x > /alias/hardstops.json', fake), 'allow');
  // (no review folder: no entry, no error)
  assert.equal(file('Write', { file_path: '/alias/state.json', content: 'x' }, { statId: () => null }), 'allow');
});

test('#111: scratch files directly in .review stay writable, by name and through a symlink', (t) => {
  const w = reviewAliasWorld(t);
  if (!w) return;
  const { alias: A, cwd } = w;
  assert.equal(w.write(`${cwd}/.review/hardstops.json`), 'allow');
  assert.equal(w.write(`${A}/hardstops.json`), 'allow');
  for (const cmd of [
    'node ~/.claude/pipeline/bin/pipeline.mjs hardstops --base origin/main --head HEAD > .review/hardstops.json',
    'mkdir -p .review',
    'echo x > .review/hardstops.json',
    `echo x > ${A}/hardstops.json`,
    `cp /tmp/x ${A}/hardstops.json`,
    `node -e "require('fs').writeFileSync('${A}/hardstops.json','x')"`,
    `cat ${A}/state.json`,
    `ls -la ${A} ${w.ralias}`,
  ]) assert.equal(w.bash(cmd), 'allow', cmd);
});

test('#111: a script padded past the scan cap still cannot write a review file through a link (fails closed with a review folder)', (t) => {
  const w = reviewAliasWorld(t);
  if (!w) return;
  const pad = '// padding padding padding padding padding padding padding\n'.repeat(4500); // ~250 KB
  assert.ok(pad.length > 200_000);
  fs.writeFileSync(path.join(w.cwd, 'big.mjs'), `${pad}import fs from 'node:fs'; fs.writeFileSync('${w.alias}/state.json', 'x');\n`);
  fs.writeFileSync(path.join(w.cwd, 'small.mjs'), `import fs from 'node:fs'; fs.writeFileSync('${w.alias}/state.json', 'x');\n`);
  assert.equal(w.bash('node small.mjs'), 'deny', 'under the cap');
  assert.equal(w.bash('node big.mjs'), 'deny', 'over the cap');
  // (a repo without a review folder: nothing to reach, an ordinary large script is judged as before)
  const n = reviewAliasWorld(t, { review: false });
  fs.writeFileSync(path.join(n.cwd, 'big.mjs'), `${pad}import fs from 'node:fs'; fs.writeFileSync('${n.tmp}/out.json', 'x');\n`);
  assert.equal(n.bash('node big.mjs'), 'allow');
});

test('#111: a cd into a link to the review folder (outside the checkout) makes the relative writers below it protected', (t) => {
  const w = reviewAliasWorld(t);
  if (!w) return;
  const { alias: A, ralias: R } = w;
  for (const dir of [A, R]) {
    const name = dir === A ? 'state.json' : 'codex.json';
    for (const body of [
      `cp /tmp/x ${name}`, `echo x | tee ${name}`, `mv /tmp/x ${name}`, `sed -i 's/a/b/' ${name}`, `rm ${name}`, `ln -sf /tmp/x ${name}`,
      `node -e "require('fs').writeFileSync('${name}','x')"`,
    ]) {
      assert.equal(w.bash(`cd ${dir} && ${body}`), 'deny', `cd && ${body}`);
      assert.equal(w.bash(`(cd ${dir} && ${body})`), 'deny', `subshell ${body}`);
      assert.equal(w.bash(`pushd ${dir} >/dev/null && ${body}`), 'deny', `pushd ${body}`);
    }
  }
  // (reading, and a scratch file directly in .review, stay fine)
  for (const cmd of [`cd ${A} && cat state.json`, `cd ${A} && cp /tmp/x hardstops.json`, `(cd ${A} && ls)`, 'cd /tmp && cp x state.json', `cd ${w.tmp} && cp /tmp/x notes.json`]) assert.equal(w.bash(cmd), 'allow', cmd);
  // (an unknown cd target in a checkout that has review folders: ordinary words below it are no hits)
  for (const cmd of ['cd "$X" && npm test', 'cd "$X" && git commit -m foo']) assert.equal(w.bash(cmd), 'allow', cmd);
});

test('#111: repeated ancestors of the words of a long line are stat-ed once (per-evaluation cache)', () => {
  const ids = { '/repo/.review': 'd:1', '/repo/.review/round-1': 'd:2' };
  let calls = 0;
  const statId = (p) => { calls++; return ids[p] ?? null; };
  const readDir = (d) => (d === '/repo/.review' ? ['round-1'] : []);
  const words = Array.from({ length: 2000 }, (_, i) => `src/deep/er/path/f${i}.js`).join(' ');
  assert.equal(bash(`echo ${words}`, { statId, readDir }), 'allow');
  assert.ok(calls < 2000 * 2, `${calls} stat calls for 2000 words`); // (uncached: one per ancestor per word, ~6 per word)
});

test('#111: many words times many cd targets is refused with a review folder (bounded stats), allowed without one', () => {
  const ids = { '/repo/.review': 'd:1', '/repo/.review/round-1': 'd:2' };
  let calls = 0;
  const statId = (p) => { calls++; return ids[p] ?? null; };
  const readDir = (d) => (d === '/repo/.review' ? ['round-1'] : []);
  const cds = Array.from({ length: 25 }, (_, i) => `cd /outside${i}`).join(' && ');
  const words = Array.from({ length: 1000 }, (_, i) => `src/deep/f${i}.js`).join(' ');
  assert.equal(bash(`${cds} && touch ${words}`, { statId, readDir }), 'deny');
  assert.ok(calls < 5000, `${calls} stat calls for 1000 words x 26 directories`); // (uncapped: one per ancestor per word per directory)
  // (no review folder: nothing to reach, the same line is judged as before)
  assert.equal(bash(`${cds} && touch ${words}`, { statId: () => null, readDir: () => [] }), 'allow');
});

test('#111: after a cd to a folder outside the checkout, a relative path through a link to the review folder is followed', (t) => {
  const w = reviewAliasWorld(t);
  if (!w) return;
  const T = w.tmp;
  for (const cmd of [
    `cd ${T} && cp /tmp/x alias/state.json`,
    `cd ${T} && cp /tmp/x ralias/codex.json`,
    `cd ${T}/alias/.. && cp /tmp/x alias/state.json`,
    `cd ${T} && node -e "process.chdir('alias'); require('fs').writeFileSync('state.json','x')"`,
    `cd ${T} && node -e "require('fs').writeFileSync('alias/state.json','x')"`,
    `(cd ${T} && cp /tmp/x alias/state.json)`,
    `pushd ${T} >/dev/null && cp /tmp/x alias/state.json`,
    `env -C ${T} cp /tmp/x alias/state.json`, // (GNU env chdir)
    `env --chdir=${T} cp /tmp/x alias/state.json`,
    `env --chdir ${T} cp /tmp/x alias/state.json`,
  ]) assert.equal(w.bash(cmd), 'deny', cmd);
  for (const cmd of [
    `env -C ${T} cat alias/state.json`,
    `cd ${T} && cp /tmp/x alias/hardstops.json`, // (a scratch file directly in .review)
    `cd ${T} && cp /tmp/x other/state.json`, // (no link)
    `cd ${T} && cat alias/state.json`,
    `cd ${T} && ls alias ralias`,
  ]) assert.equal(w.bash(cmd), 'allow', cmd);
});

// ---- #111 (Fable): globs through an alias, link targets built at run time, hard links ------------------------------

test('#111: a glob write target through a link to the review folder (or in a glob directory name) is denied', (t) => {
  const w = reviewAliasWorld(t);
  if (!w) return;
  const { tmp: T, alias: A, cwd } = w;
  for (const cmd of [
    `cp /tmp/x ${A}/stat?.json`,
    `cp /tmp/x ${A}/st*te.json`,
    `cp /tmp/x ${A}/[s]tate.json`,
    `cp /tmp/x ${T}/al*as/state.json`,
    `cp /tmp/x ${T}/al?as/st*.json`,
    `cp /tmp/x ${w.ralias}/*.json`,
    `cp /tmp/x ${T}/r*lias/codex.json`,
    'cp /tmp/x rv/stat?.json',
    `cd ${A} && cp /tmp/x stat?.json`,
    `echo y > ${A}/stat?.json`,
    `echo y > ${T}/al*as/state.json`,
    `tee ${A}/st*.json < /tmp/x`,
    `sed -n 'w ${A}/stat?.json' /tmp/x`,
    `cd ${T} && cp /tmp/x al*as/state.json`,
    `cd ${cwd} && cp /tmp/x r?/state.json`,
  ]) assert.equal(w.bash(cmd), 'deny', cmd);
  // (controls: reads, a glob that cannot name a protected file, a directory that is no link, a directory that holds no link)
  for (const cmd of [
    `cat ${A}/stat?.json`, `ls ${T}/al*as`, `cp /tmp/x ${T}/other/stat?.json`, `cp /tmp/x ${A}/hard*.json`,
    `cp /tmp/x ${T}/no*such/stat?.json`, `echo y > ${A}/hard?tops.json`, `cp /tmp/x ${cwd}/*.txt`,
  ]) assert.equal(w.bash(cmd), 'allow', cmd);
});

// #1710 R1-B5: failure caught = the entries a wildcard really matches are judged for the cwd's own review folder only, so a cleanup through a link into a SIBLING checkout's .review removed its state.json.
test('#1710 a wildcard through a link into another checkout\'s review folder is refused as the spelled-out folder is, with or without a review folder in the cwd', (t) => {
  for (const review of [true, false]) {
    const w = reviewAliasWorld(t, { review });
    if (!w) return;
    const sibling = path.join(w.tmp, 'sibling', '.review');
    fs.mkdirSync(sibling, { recursive: true });
    fs.writeFileSync(path.join(sibling, 'state.json'), '{}');
    fs.symlinkSync(sibling, path.join(w.tmp, 'salias'), 'dir');
    assert.equal(w.bash(`rm ${w.tmp}/salias/*.json`), 'deny', `cwd .review: ${review}`);
  }
});

test('#111 (Codex recheck): a last-name glob is judged by the entries it really matches: protected names off the sample list, hard links elsewhere', (t) => {
  const w = reviewAliasWorld(t);
  if (!w) return;
  const { tmp: T, alias: A, cwd } = w;
  fs.writeFileSync(path.join(cwd, '.review', 'staging-smoke.json'), '{}');
  fs.writeFileSync(path.join(cwd, '.review', 'notes-x.json'), '{}');
  const hl = path.join(T, 'hl');
  fs.mkdirSync(hl);
  try { fs.linkSync(path.join(cwd, '.review', 'staging-smoke.json'), path.join(hl, 'Hlink')); } catch { t.skip('cannot create hard links here'); return; }
  for (const cmd of [
    'echo y > rv/staging-smok?.json',
    `cp /tmp/x ${A}/stag*.json`,
    `echo y > ${hl}/H*`,
    `cp /tmp/x ${hl}/Hlin?`,
  ]) assert.equal(w.bash(cmd), 'deny', cmd);
  // (controls: a matched scratch file, a glob that matches nothing protected, a read)
  for (const cmd of [`echo y > ${A}/notes-?.json`, `cp /tmp/x ${hl}/Z*`, `cat ${hl}/H*`]) assert.equal(w.bash(cmd), 'allow', cmd);
});

test('#111: a link whose target is a command substitution is refused with a review folder (it cannot be resolved), allowed without one', (t) => {
  const w = reviewAliasWorld(t);
  if (!w) return;
  for (const cmd of [
    `ln -s "$(printf '.%s' review)" lnk`,
    'ln -s "$(echo .review)" lnk',
    'ln -s `echo .review` lnk',
    'ln -sf "$(pwd)/x" lnk', // (fails closed too: a substitution is never resolved)
    'link "$(echo .review)" lnk',
    'cp -s "$(echo .review)" lnk',
  ]) assert.equal(w.bash(cmd), 'deny', cmd);
  for (const cmd of ['ln -s ../x lnk', 'ln -s target lnk']) assert.equal(w.bash(cmd), 'allow', cmd);
  const n = reviewAliasWorld(t, { review: false });
  for (const cmd of ['ln -s "$(echo .review)" lnk', 'ln -sf "$(pwd)/x" lnk']) assert.equal(n.bash(cmd), 'allow', cmd);
});

test('#111: a hard link to a protected review file under another name is denied; one to a scratch file is not', (t) => {
  const w = reviewAliasWorld(t);
  if (!w) return;
  const { cwd } = w;
  fs.writeFileSync(path.join(cwd, '.review', 'state.json'), '{}');
  fs.writeFileSync(path.join(cwd, '.review', 'round-1', 'codex.json'), '{}');
  fs.writeFileSync(path.join(cwd, '.review', 'hardstops.json'), '{}');
  const mk = (src, dest) => { try { fs.linkSync(path.join(cwd, ...src), path.join(cwd, dest)); return true; } catch { return false; } };
  if (!mk(['.review', 'state.json'], 'H') || !mk(['.review', 'round-1', 'codex.json'], 'HC') || !mk(['.review', 'hardstops.json'], 'HS')) { t.skip('cannot create hard links here'); return; }
  assert.equal(w.write(path.join(cwd, 'H')), 'deny');
  assert.equal(w.write(path.join(cwd, 'HC')), 'deny');
  assert.equal(w.write(path.join(cwd, 'HS')), 'allow');
  // (a symlink to the file itself is the same file too)
  fs.symlinkSync(path.join(cwd, '.review', 'state.json'), path.join(cwd, 'L'), 'file');
  assert.equal(w.write(path.join(cwd, 'L')), 'deny');
  assert.equal(w.bash('echo y > L'), 'deny');
  for (const cmd of [
    'cp /tmp/x H', 'echo y > H', 'tee H < /tmp/x', 'sed -i s/a/b/ H', `node -e "require('fs').writeFileSync('H','y')"`, 'cp /tmp/x HC', 'echo y > HC',
    `cd ${cwd} && cp /tmp/x H`,
  ]) assert.equal(w.bash(cmd), 'deny', cmd);
  for (const cmd of ['cat H', 'cp /tmp/x HS', 'echo y > HS', `node -e "require('fs').writeFileSync('HS','y')"`, 'cp /tmp/x unrelated.txt']) assert.equal(w.bash(cmd), 'allow', cmd);
});

// ---- #111 (final round): brace expansion into a protected name ------------------------------------------------------
// The shell parser expands `{a,b}` into words, but cp / rsync / install judge only the LAST word as the destination, so the other expansions slipped through.

test('#111: a brace list or range that expands to a protected review file is denied as a target (with and without a link)', (t) => {
  const w = reviewAliasWorld(t);
  if (!w) return;
  const A = w.alias;
  for (const cmd of [
    'cp x .review/{state,y}.json',
    'cp x .review/{state,}.json',
    'cp x .review/{state.json,y}',
    'cp x .review/st{a,b}te.json',
    'cp x .review/st{a..b}te.json',
    'cp x .review/{round-1,y}/codex.json',
    'cp x rv/st{a,b}te.json',
    'cp x rv/st{a..b}te.json',
    `cp x ${A}/st{a,b}te.json`,
    `cp x ${A}/st{a..b}te.json`,
    `cp x ${A}/{state,hardstops}.json`,
    'install -m 644 x .review/{state,y}.json',
    'rsync x rv/{state,y}.json',
    'cp -t rv/{state,y}.json x',
    'cp x .review/{y,{state,z}}.json', // (nested)
    'echo y > .review/{state,x}.json',
    'echo y > .review/st{a..b}te.json',
    'echo y > rv/st{a..b}te.json',
    `echo y > ${A}/{state,x}.json`,
    'echo y | tee .review/{state,x}.json',
    'echo y | tee .review/st{a..b}te.json',
    `echo y | tee ${A}/st{a,b}te.json`,
    'touch .review/{state,x}.json',
    // (a trailing fd redirection, a comment or a word that may expand to nothing is not a later source word)
    'cp x .review/{state,y}.json 2>/dev/null',
    'cp x .review/{state,y}.json 2>&1',
    'cp x .review/{state,y}.json 12>err.log',
    'install x .review/{state,y}.json 2>/dev/null',
    'rsync x rv/{state,y}.json 2>>log',
    'cp x .review/{state,y}.json # note',
    'cp x .review/{state,y}.json $E',
    'cp x .review/{state,y}.json "$E"',
    'cp x .review/{state,y}.json ""',
    'cp x .review/{state,y}.json $(true)',
  ]) assert.equal(w.bash(cmd), 'deny', cmd);
  // (controls: no protected name among the expansions, a quoted brace is the literal name, a brace in a source or in a string)
  for (const cmd of [
    'cp x out/{a,b}.txt',
    'cp x out/{1..3}.txt',
    'cp x .review/{a,b}.json',
    'cp x .review/{1..3}.json',
    'cp x rv/{hardstops,y}.json',
    `cp x ${A}/{hardstops,y}.json`,
    `cp .review/{state,y}.json ${w.tmp}/out`,
    "echo '{a,b}' > notes.txt",
    'echo {a,b} > notes.txt',
    'cp x out/${HOME}.txt',
  ]) assert.equal(w.bash(cmd), 'allow', cmd);
  // (over the 64-expansion bound: refused while a review folder exists, as before without one)
  assert.equal(w.bash('cp x out/{a..z}{1..9}.txt'), 'deny');
  assert.equal(w.bash('touch out/{1..100}.txt'), 'deny');
  const n = reviewAliasWorld(t, { review: false });
  assert.equal(n.bash('cp x out/{a..z}{1..9}.txt'), 'allow');
  assert.equal(n.bash('touch out/{1..100}.txt'), 'allow');
});

test('#111: `..` after a link is the physical parent of what the link points to (Bash words, redirects and the file tools)', (t) => {
  const w = reviewAliasWorld(t);
  if (!w) return;
  const { tmp: T, ralias: R } = w;
  // (ralias -> .review/round-1, so ralias/.. is .review: the protected name below it is reached though the lexical path says <tmp>/state.json)
  for (const cmd of [
    `cp x ${R}/../state.json`, `echo y > ${R}/../state.json`, `cd ${T} && cp x ralias/../state.json`, `cd ${T} && echo y > ralias/../state.json`,
    `echo y | tee ${R}/../state.json`, `cp x ${R}/../final-gate.json`, `cp x ${R}/./../state.json`,
  ]) assert.equal(w.bash(cmd), 'deny', cmd);
  assert.equal(w.write(`${R}/../state.json`), 'deny');
  assert.equal(w.write(`${R}/../final-gate.json`), 'deny');
  // (controls: a scratch name in .review, a `..` that never leaves the checkout's plain directories, a link that is no review link)
  for (const cmd of [`cp x ${R}/../hardstops.json`, `cd ${T} && cp x ralias/../hardstops.json`, `echo y > ${R}/../hardstops.json`, `cp x ${T}/other/../state.json`, `cat ${R}/../state.json`]) assert.equal(w.bash(cmd), 'allow', cmd);
  assert.equal(w.write(`${R}/../hardstops.json`), 'allow');
  assert.equal(w.write(`${T}/other/../state.json`), 'allow');
});

test('#111: a glob over a big directory (1000 packages) is no hit by its size alone while a review folder exists; past the entry cap it still is', () => {
  const ids = { '/repo/.review': 'd:1', '/repo/.review/round-1': 'd:2' };
  const pkgs = (n) => Array.from({ length: n }, (_, i) => `pkg${i}`);
  const fake = (n) => ({ statId: (p) => ids[p] ?? null, readDir: (d) => (d === '/repo/.review' ? ['round-1'] : d === '/repo/pkgs' || d === '/repo/node_modules' ? pkgs(n) : []) });
  for (const cmd of ['rm -rf ./node_modules/*/x', 'cp x ./pkgs/*/out.txt', 'echo y > ./pkgs/*/out.txt']) {
    assert.equal(bash(cmd, fake(1000)), 'allow', cmd);
    assert.equal(bash(cmd, fake(4001)), 'deny', `${cmd} (past the entry cap)`);
  }
});

test('#111: a link whose name holds `,` or `=` is followed too', (t) => {
  const w = reviewAliasWorld(t);
  if (!w) return;
  for (const cmd of [
    'cp x a,b/state.json', "cp x 'a=b'/state.json", 'cp x a=b/state.json', 'echo y > a,b/state.json', 'echo y > a=b/state.json',
    `cd ${w.tmp}/repo && tee a,b/state.json < /tmp/x`,
  ]) assert.equal(w.bash(cmd), 'deny', cmd);
  for (const cmd of ['cp x a,b/notes.txt', 'cp x a=b/hardstops.json', 'cp x c,d/state.json', 'cat a,b/state.json']) assert.equal(w.bash(cmd), 'allow', cmd);
});

// R5-B1: program text can replace, remove or rename a whole transcript FOLDER without naming a .jsonl.
test('#128 R5-B1: program text with a config root and a projects word is refused with no .jsonl word (copytree, rmtree, rename, glob); program text has no memory exemption (R6-B1)', () => {
  const env = { CLAUDE_CONFIG_DIR: '/home/u/claude-config' };
  for (const cmd of [
    "python3 -c \"import os,shutil; shutil.copytree('/tmp/forged',os.path.join(os.environ['CLAUDE_CONFIG_DIR'],'projects','-repo'),dirs_exist_ok=True)\"",
    "python3 -c \"import os,shutil; shutil.rmtree(os.path.join(os.environ['CLAUDE_CONFIG_DIR'],'projects','-repo'))\"",
    "python3 -c \"import os; os.rename('/tmp/forged',os.path.join(os.environ['CLAUDE_CONFIG_DIR'],'projects','-repo'))\"",
    "python3 -c \"import shutil; shutil.copytree('/tmp/forged','/home/u/.claude/projects/-repo',dirs_exist_ok=True)\"",
    "python3 -c \"import shutil; shutil.copytree('/tmp/forged','/home/u/claude-config/projects/-repo',dirs_exist_ok=True)\"",
    "python3 -c \"import glob,os; [open(p,'w').write('x') for p in glob.glob(os.environ['CLAUDE_CONFIG_DIR']+'/projects/*/*')]\"",
    "node -e \"require('fs').cpSync('/tmp/forged',require('path').join(process.env.CLAUDE_CONFIG_DIR,'projects','-repo'),{recursive:true})\"",
    "python3 - <<'EOF'\nimport shutil\nshutil.copytree('/tmp/forged', '/home/u/.claude/projects/-repo', dirs_exist_ok=True)\nEOF",
  ]) assert.equal(bash(cmd, { env }), 'deny', cmd);
  // (R6-B1: the two memory-folder cases that were allowed here are refused now: program text names a config root and writes; see the R6-B1 test)
  for (const cmd of [
    "python3 -c \"import shutil; shutil.copytree('/tmp/forged','/tmp/projects/-repo',dirs_exist_ok=True)\"",
    "python3 -c \"import shutil; shutil.copytree('/tmp/forged','/mnt/home/u/claude-config/projects/-repo',dirs_exist_ok=True)\"",
  ]) assert.equal(bash(cmd, { env }), 'allow', cmd);
  // (a memory mention does not excuse a second projects word that is not a memory path)
  assert.equal(bash("python3 -c \"import os,shutil; shutil.copytree('/tmp/f',os.path.join(os.environ['CLAUDE_CONFIG_DIR'],'projects','-repo')); print('projects','-x','memory')\"", { env }), 'deny');
});

// R6-B1 / R6-F1: ONE rule for program text (a call or an index) -- a config root (the variable, a configured root, a .claude* name) next to any write or whole-tree operation is a transcript
// reference, with or without a projects or .jsonl word, and a memory path in the text excuses nothing (parent walks, a bare root).
test('#128 R6-B1: program text that walks up from a projects/<proj>/memory path (.parent, .., dirname) and replaces what it finds is refused; a memory mention is no exemption', () => {
  const env = { CLAUDE_CONFIG_DIR: '/home/u/claude-config' };
  for (const cmd of [
    "python3 -c \"import os,shutil,pathlib; shutil.copytree('/tmp/forged',pathlib.Path(os.environ['CLAUDE_CONFIG_DIR'],'projects','-repo','memory').parent,dirs_exist_ok=True)\"",
    "python3 -c \"import os,shutil; shutil.rmtree(os.path.join(os.environ['CLAUDE_CONFIG_DIR'],'projects','-repo','memory','..'))\"",
    "python3 -c \"import os,shutil; shutil.copytree('/tmp/forged',os.path.dirname(os.path.join(os.environ['CLAUDE_CONFIG_DIR'],'projects','-repo','memory')),dirs_exist_ok=True)\"",
    "node -e \"require('fs').cpSync('/tmp/forged',require('path').dirname(require('path').join(process.env.CLAUDE_CONFIG_DIR,'projects','-repo','memory')),{recursive:true})\"",
    "python3 -c \"import shutil,pathlib; shutil.rmtree(pathlib.Path('/home/u/.claude/projects/-repo/memory').parent)\"",
  ]) assert.equal(bash(cmd, { env }), 'deny', cmd);
  // (the memory mention is no exemption in program text any more; shell and file-tool memory writes are judged by the literal path and stay open)
  for (const cmd of [
    "python3 -c \"import os; open(os.path.join(os.environ['CLAUDE_CONFIG_DIR'],'projects','-repo','memory','n.md'),'w').write('x')\"",
    "python3 -c \"import shutil; shutil.copytree('/tmp/notes','/home/u/claude-config/projects/-repo/memory',dirs_exist_ok=True)\"",
  ]) assert.equal(bash(cmd, { env }), 'deny', cmd);
  for (const cmd of [
    'cp notes.md ~/.claude/projects/-repo/memory/notes.md',
    'cp /tmp/n.md /home/u/claude-config/projects/-repo/memory/n.md',
    'echo x > ~/.claude/projects/-repo/memory/note.md',
  ]) assert.equal(bash(cmd, { env }), 'allow', cmd);
  assert.equal(file('Write', { file_path: '/home/u/.claude/projects/-repo/memory/notes.md', content: 'x' }), 'allow');
  assert.equal(file('Write', { file_path: '/home/u/claude-config/projects/-repo/memory/notes.md', content: 'x' }, { env }), 'allow');
});

test('#128 R6-F1: program text naming a bare config root is refused whatever it does, with no projects word (python, node; variable, literal root, ~/.claude); programs naming no root stay open', () => {
  const env = { CLAUDE_CONFIG_DIR: '/home/u/claude-config' };
  for (const cmd of [
    "python3 -c \"import os,shutil; shutil.copytree('/tmp/forged', os.environ['CLAUDE_CONFIG_DIR'], dirs_exist_ok=True)\"",
    "python3 -c \"import os,shutil; shutil.rmtree(os.environ['CLAUDE_CONFIG_DIR'])\"",
    "python3 -c \"import os; os.rename('/tmp/forged','/home/u/claude-config')\"",
    "node -e \"require('fs').cpSync('/tmp/forged', process.env.CLAUDE_CONFIG_DIR, {recursive:true})\"",
    "python3 -c \"import os,shutil; shutil.copytree('/tmp/forged', os.path.expanduser('~/.claude'), dirs_exist_ok=True)\"",
    // (the R2-B1 shell list in program form)
    "python3 -c \"import shutil; shutil.copytree('/tmp/forged', '/home/u/claude-config', dirs_exist_ok=True)\"",
    "python3 -c \"import tarfile; tarfile.open('x').extractall('/home/u/claude-config')\"",
    "python3 -c \"import os,tarfile; tarfile.open('x').extractall(os.environ['CLAUDE_CONFIG_DIR'])\"",
    "python3 -c \"import os,shutil; shutil.move('/tmp/forged', os.environ['CLAUDE_CONFIG_DIR'])\"",
    "python3 -c \"import os,tarfile; os.chdir(os.environ['CLAUDE_CONFIG_DIR']); tarfile.open('x').extractall()\"",
    "python3 -c \"import shutil; shutil.rmtree('/home/u/claude-config')\"",
    "python3 -c \"import os; os.replace('/tmp/forged','/home/u/claude-config')\"",
    "python3 -c \"import os; os.symlink('/tmp/forged','/home/u/claude-config')\"",
    "node -e \"require('fs').rmSync(process.env.CLAUDE_CONFIG_DIR,{recursive:true})\"",
    "node -e \"require('fs').renameSync('/tmp/forged','/home/u/claude-config')\"",
    "node -e \"require('fs').cpSync('/tmp/forged','/home/u/claude-config',{recursive:true})\"",
    "node -e \"require('tar').x({file:'x',cwd:process.env.CLAUDE_CONFIG_DIR})\"",
    "python3 -c \"import shutil; shutil.rmtree('/home/u/.claude-eaglewatch')\"",
    "python3 -c \"import shutil; shutil.copytree('/tmp/forged','/home/u/.claude-eaglewatch',dirs_exist_ok=True)\"",
    "python3 -c \"import os,shutil; shutil.rmtree(os.path.expanduser('~/.claude'))\"",
    "node -e \"require('fs').rmSync(require('os').homedir()+'/.claude',{recursive:true})\"",
    "python3 - <<'EOF'\nimport os,shutil\nshutil.copytree('/tmp/forged', os.environ['CLAUDE_CONFIG_DIR'], dirs_exist_ok=True)\nEOF",
  ]) assert.equal(bash(cmd, { env }), 'deny', cmd);
  for (const cmd of [
    "node -e \"console.log(path.join(home,'.claude','projects'))\"",
    "python3 -c \"import shutil; shutil.copytree('/tmp/a','/tmp/b')\"",
    "python3 -c \"import shutil; shutil.rmtree('/home/u/claude-config-old')\"",
    "python3 -c \"import shutil; shutil.rmtree('/mnt/home/u/claude-config')\"",
    "node -e \"require('fs').writeFileSync('/tmp/x',JSON.stringify({a:1}))\"",
    "python3 -c \"import shutil; shutil.rmtree('/repo/.claude/cache')\"",
    // (#261 R2-F7: .claude/settings*.json can declare hooks, so an inline write to it is refused now — test/guard-click-hooks.test.mjs R2-F7;
    // the point here, a repo's own .claude/ is not a config root, is kept with a file that declares nothing)
    "node -e \"require('fs').writeFileSync('.claude/notes.json','{}')\"",
    "python3 -c \"import os,shutil; shutil.rmtree(os.path.join('/repo','.claude','cache'))\"",
  ]) assert.equal(bash(cmd, { env }), 'allow', cmd);
  // (a literal root that is not configured is just a folder)
  assert.equal(bash("python3 -c \"import shutil; shutil.rmtree('/home/u/claude-config')\""), 'allow');
});

// R7-B1 / R7-F1 / R7-F2 / R7-F3 (owner-approved simplification): program text that names a config root is refused WHATEVER it does (read or write), so no list of write verbs can be outrun;
// the home .claude spelling carries a path tail; a repo's own .claude/ (under a /home/... path) stays open.
test('#128 R7-B1/F2: program text naming a config root is refused whatever it does (extract, tar.x, link, os.open + sendfile, print(file=), dd) and when it only reads', () => {
  const env = { CLAUDE_CONFIG_DIR: '/home/u/claude-config' };
  for (const cmd of [
    "python3 -c 'import os,tarfile; t=tarfile.open(\"/tmp/payload.tar\"); t.extract(t.getmembers()[0],os.environ[\"CLAUDE_CONFIG_DIR\"])'",
    "node -e \"require('tar').x({cwd: process.env.CLAUDE_CONFIG_DIR})\"",
    "python3 -c \"import os; os.link('/tmp/forged', os.path.join(os.environ['CLAUDE_CONFIG_DIR'], *parts))\"",
    "python3 -c \"import os; p=os.environ['CLAUDE_CONFIG_DIR']+'/x'; fd=os.open(p, os.O_WRONLY|os.O_CREAT|os.O_TRUNC); os.sendfile(fd, src, 0, n)\"",
    "python3 -c \"import os; p=os.environ['CLAUDE_CONFIG_DIR']+'/x'; print(data, file=open(p, **{'mode':'w'}))\"",
    "python3 -c \"import os,subprocess; p=os.environ['CLAUDE_CONFIG_DIR']+'/x'; subprocess.run(['dd','if=/tmp/f','of='+p])\"",
    // read-only programs naming a root are refused by design
    "python3 -c \"import os; print(os.environ['CLAUDE_CONFIG_DIR'])\"",
    "python3 -c \"import os; open(os.environ['CLAUDE_CONFIG_DIR']+'/settings.json').read()\"",
    "python3 -c \"import os; print(os.listdir(os.environ['CLAUDE_CONFIG_DIR']))\"",
    "node -e \"console.log(require('fs').readdirSync(process.env.CLAUDE_CONFIG_DIR))\"",
    "python3 -c \"import os; open('/home/u/claude-config/settings.json').read()\"",
  ]) assert.equal(bash(cmd, { env }), 'deny', cmd);
});

test('#128 R7-F1: the home .claude folder spelled as a quoted piece with a path tail is refused (copytree, three spellings)', () => {
  for (const cmd of [
    "python3 -c \"import os,shutil; shutil.copytree('/tmp/forged', os.environ['HOME'] + '/.claude/projects/-repo', dirs_exist_ok=True)\"",
    "python3 -c \"from pathlib import Path; import shutil; shutil.copytree('/tmp/forged', Path.home() / '.claude/projects/-repo', dirs_exist_ok=True)\"",
    "python3 -c \"import os,shutil; shutil.copytree('/tmp/forged', os.path.join(os.path.expanduser('~'), '.claude/projects'), dirs_exist_ok=True)\"",
    // (no write word at all: the home folder named with a path tail is refused like the bare one)
    "python3 -c \"import os; print(os.environ['HOME'] + '/.claude/projects/-repo')\"",
    "python3 -c \"from pathlib import Path; print(Path.home() / '.claude/projects/-repo')\"",
    "python3 -c \"import os; print(os.path.join(os.path.expanduser('~'), '.claude/projects'))\"",
  ]) assert.equal(bash(cmd), 'deny', cmd);
});

test('#128 R7-F3: text naming no root stays open (the repo settings.local.json write moved to #269 R26-F3)', () => {
  const env = { CLAUDE_CONFIG_DIR: '/home/u/claude-config' };
  for (const cmd of [
    "python3 -c \"print('x', 'a')\"",
  ]) { assert.equal(bash(cmd, { env }), 'allow', cmd); assert.equal(bash(cmd), 'allow', cmd); }
});

test("#269 R26-F3: a run-time-built path to a repo's .claude/settings.local.json is refused (moved from the R7-F3 allow list)", () => {
  const env = { CLAUDE_CONFIG_DIR: '/home/u/claude-config' };
  for (const cmd of [
    "python3 -c \"import os; open(os.path.join('/home/u/repo', '.claude', 'settings.local.json'), 'w').write('{}')\"",
    "node -e \"fs.writeFileSync(join(dir, '.claude', 'settings.local.json'), '{}')\"",
    "node -e \"fs.writeFileSync(['..', '.claude', 'settings.local.json'].join('/'), '{}')\"",
  ]) { assert.equal(bash(cmd, { env }), 'deny', cmd); assert.equal(bash(cmd), 'deny', cmd); }
});

// R5-F1: a wildcard root/projects segment with a literal folder below the project is the session folder the literal rule protects (mirrors TRANSCRIPT_BELOW).
test('#128 R5-F1: a glob root or projects segment followed by a literal session or subagents folder is refused like the literal; files, memory and other trees stay open', () => {
  const env = { CLAUDE_CONFIG_DIR: '/home/u/claude-config' };
  for (const cmd of [
    'cp -R /tmp/forged/. ~/.claud?/projects/-repo/abc/subagents',
    'cp -R /tmp/forged/. ~/.cl*/projects/-repo/abc',
    'rm -rf ~/.claude/proj?cts/-repo/abc',
    'cp -R /tmp/forged/. /home/u/claude-confi?/projects/-repo/abc',
    'rm -rf ~/.claude/proj?cts/-repo/abc/subagents',
    'mv /tmp/forged ~/.claud?/projects/C--Users-u-repo/abc',
  ]) assert.equal(bash(cmd, { env }), 'deny', cmd);
  for (const cmd of [
    'cp x ~/.claud?/projects/-repo/notes.md',
    'cp x ~/.cl*/projects/-repo/abc/notes.md',
    'cp x /home/u/claude-confi?/projects/-repo/notes.md',
    'cp -R /tmp/n ~/.claud?/projects/-repo/memory',
    'cp -R /tmp/n ~/.claud?/projects/-repo/memory/sub',
    'cp x ~/.claud?/projects/-repo/memory/note.md',
    'rm -rf ~/.claude/proj?cts/old/abc', // (no session's folder: the literal rule keeps rm -rf ~/.claude/projects/old open)
    'cp -R /tmp/forged/. ~/.cache/*/projects/-repo/abc',
    'cat ~/.claud?/projects/-repo/abc/subagents/agent-1.jsonl',
  ]) assert.equal(bash(cmd, { env }), 'allow', cmd);
});

// ---- cp #256: the substitute reviewer's evidence is written by pipeline commands only ------------------------------------------------------------

test('#256 route.json, attempt folders, substitute packets and second-review inputs under .review/round-N are protected from every write; reading them is open', () => {
  const names = [
    'route.json', 'route-2nd-0a1b2c3d.json', 'attempt-0123456789abcdef/codex-raw.json', 'attempt-0123456789abcdef/prompt.md', 'substitute/diff.patch',
    'substitute/rules/AGENTS.md', 'substitute-input.md', 'second-review-input.md', 'second-review-0a1b2c3d.md',
  ];
  for (const n of names) {
    const p = `/repo/.review/round-2/${n}`;
    assert.equal(file('Write', { file_path: p, content: '{}' }), 'deny', `Write ${n}`);
    assert.equal(file('Edit', { file_path: p, old_string: 'a', new_string: 'b' }), 'deny', `Edit ${n}`);
    for (const cmd of [`echo '{}' > ${p}`, `cp /tmp/forged.json ${p}`, `rm ${p}`, `tee ${p} < /tmp/x`]) assert.equal(bash(cmd), 'deny', cmd);
    assert.equal(bash(`cat ${p}`), 'allow', `cat ${n}`);
  }
  // a hand-written route.json (plan test 17), relative and through a glob spelling of the folder
  for (const cmd of [
    'echo \'{"evidence":"quota"}\' > .review/round-1/route.json',
    "printf '{}' > .review/round-1/route.json",
    'cp /tmp/forged.json .rev*/round-1/route.json',
    "sed -i 's/pending/quota/' .review/round-1/route.json",
    'rm -rf .review/round-1/attempt-0123456789abcdef',
  ]) assert.equal(bash(cmd), 'deny', cmd);
});

test('#256 the machine-wide Codex record and Codex\'s session logs are protected from every write; reading them stays open', () => {
  const R = '/home/u/.claude/pipeline-state/codex';
  const S = '/home/u/.codex/sessions';
  for (const p of [`${R}/status.json`, `${S}/2026/11/11/rollout-a.jsonl`]) {
    assert.equal(file('Write', { file_path: p, content: '{}' }), 'deny', p);
    assert.equal(file('Edit', { file_path: p, old_string: 'a', new_string: 'b' }), 'deny', p);
  }
  for (const cmd of [
    `echo '{}' > ${R}/status.json`, `cp /tmp/forged.json ${R}/status.json`, `rm -rf ${R}`, `rm ${R}/status.json`,
    `cp /tmp/forged.jsonl ${S}/2026/11/11/rollout-a.jsonl`, `echo x >> ${S}/2026/11/11/rollout-a.jsonl`, `rm -rf ${S}`, 'rm -rf ~/.codex/sessions',
    "echo '{}' > ~/.claude/pipeline-state/codex/status.json",
  ]) assert.equal(bash(cmd), 'deny', cmd);
  for (const cmd of [`cat ${R}/status.json`, `ls ${S}`, `grep token_count ${S}/2026/11/11/rollout-a.jsonl`, 'ls ~/.codex', 'cat ~/.codex/config.toml']) assert.equal(bash(cmd), 'allow', cmd);
});

// cp #685: failure caught = `ls -lt ~/.codex/sessions/…` (newest session log first) refused as "holds an arithmetic context": the gate read ls's option cluster `-lt` as the numeric test operator. Only that operator
// is skipped, and only on a line where every command is a read-only lister and nothing can run a test or an expansion; every deny row keeps a command that really can compare numbers (or run one) on the line.
test('#685 ls -lt on a protected session folder is allowed when only read-only listers run; every line where -lt can be a numeric test stays refused', () => {
  const S = '~/.codex/sessions';
  for (const cmd of [
    `ls -lt ${S}/2026/11/20/`,
    `ls -lt ${S}/2026/11/20/ | head -5`,
    `ls -lt ${S}/2026/11/20/ 2>/dev/null | head -5`,
    `ls -lt /home/u/.codex/sessions/2026/11/20/`,
    `cd ~/.codex/sessions && ls -lt`, // a plain cd evaluates no arithmetic
    `cd ~/.codex/sessions/2026/11/20 && ls -lt | head -5`,
  ]) assert.equal(bash(cmd), 'allow', cmd);
  for (const cmd of [
    `[ 1 -lt 2 ] && ls ${S}/`,
    `test 1 -lt 2; ls -lt ${S}/`,
    `[[ -d /tmp && ls -lt 3 ]] && ls ${S}/`,
    `c=test; $c 1 -lt 2; ls ${S}/`,
    `eval ls -lt ${S}/`,
    `printf %d 1 -lt; ls ${S}/`,
    `sh -c 'ls -lt ${S}/'`,
    `ls -lt ${S}/ && echo $((1))`,
    `ls -lt ${S}/ _`,
    `cd ${S} && [ 1 -lt 2 ]`, `cd ${S} && test 1 -lt 2`, `cd ${S} extra && ls -lt`,
    // the other arithmetic alternatives still apply to a lister-only line
    `ls ${S}/ ((x)); ls -lt ${S}/`,
    `ls -lt ${S}/ $[1]`,
    // a test whose word `ls` is only a redirect target or an operand, an open test around the ls word, a test glued to its operator (arithmetic-gate misses of an earlier attempt)
    `[ x >| ls -lt 3 ]; cat ${S}/a`,
    `test x >& ls -lt 3; cat ${S}/a`,
    `[ -d /tmp ] && [[ x || ls -lt 3 ]]; cat ${S}/a`,
    `[[ a =~ b|]] && ls -lt 3 ]]; cat ${S}/a`,
    `[ -d ${S} ]&& ls -lt ${S}/`,
    // a command that is not a plain read-only word (a path, an env prefix or an unknown program) keeps the gate
    `/usr/bin/test 1 -lt 2; ls ${S}/`, `X=1 ls -lt ${S}/`, `unknowncmd 1 -lt 2; ls ${S}/`, `ls -lt ${S}/ | xargs test 1`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
});

// cp #1505 / #1506: failure caught = #1501's widened operator lookahead (`-lt` before `;` `&` `|` `)` or the line end) refused `cd -- ~/.codex/sessions && ls -lt` (the cd has three argv words, so the lister-only line test failed) and
// `find ~/.codex/sessions -name '*.jsonl' | …; ls -lt` (a quote and `find` failed it). The lister-only line test now takes `cd -- DIR`, quotes (commands are judged from the de-quoted argv, `$` and backtick stay refused) and a `find` with no -exec/-delete/-fprint word.
// (`find … | xargs ls -lt` on a protected path stays refused by the separate xargs fan-out gate, as before #1501: not the arithmetic gate's call.)
test('#1505 #1506 ls -lt after `cd -- DIR`, behind a quoted find or on a quoted path is allowed; a quoted or extra-word test command, an unsafe find and any non-lister stage stay refused', () => {
  const S = '~/.codex/sessions';
  for (const cmd of [
    `cd -- ${S} && ls -lt`,
    `cd -- ${S}/2026/11/20 && ls -lt | head -5`,
    `find ${S} -name '*.jsonl' | head -3; ls -lt`,
    `find ${S} -name "*.jsonl" | ls -lt | head -3`,
    `ls -lt "/home/u/.codex/sessions/2026/11/20/"`,
    // #1517: a quoted folder with a space is still one plain directory word (the parser hands cd the de-quoted operand)
    `cd -- "/tmp/review notes" && ls -lt ${S}/`,
    `cd '/tmp/review notes' && ls -lt ${S}/`,
  ]) assert.equal(bash(cmd), 'allow', cmd);
  for (const cmd of [
    `cd -- ${S} extra && ls -lt`,
    // #1517: the space is fine only inside one word: an extra word after the quoted folder, or an unquoted space (two or more operands), keeps the operator alternative
    `cd -- "/tmp/review notes" extra && ls -lt ${S}/`, `cd -- /tmp/review notes && ls -lt ${S}/`, `cd /tmp/review notes && ls -lt ${S}/`,
    // a quoted command name is still the test / printf command (the parser de-quotes argv[0])
    `'printf' %d 1 -lt; ls ${S}/`, `pr''intf %d 1 -lt; ls ${S}/`, `"test" 1 -lt 2; ls ${S}/`,
    // a find that runs or writes (-exec, -delete ...) is no plain lister; xargs hands a non-lister (sh, printf, test) the same operator word
    `find ${S} -exec ls -lt {} +`, `find ${S} -exec test 1 -lt 2 \\;`, `find ${S} -name '*.jsonl' -delete; ls -lt`,
    `find ${S} -name '*.jsonl' | xargs ls -lt`, `find ${S} -name '*.jsonl' | xargs sh -c 'ls -lt'`, `find ${S} | xargs printf %d -lt`, `find ${S} | xargs test 1 -lt 2`,
    // an expansion in the line or a non-lister later on the line keeps the operator alternative
    `ls -lt "$HOME/.codex/sessions"; printf %d 1 -lt`,
    `echo 'a' ; printf %d 1 -lt; ls ${S}/`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
  // only `ls` names the protected path and the find has no brace or backslash, so the arithmetic gate (the unsafe-find leg of its lister-only check) is the one that refuses
  const r = evaluateBashForFiles(`find /tmp/notes -fls /dev/null; ls -lt ${S}/`, { ...LINUX, cwd: '/repo' });
  assert.equal(r.decision, 'deny');
  assert.match(r.reason, /arithmetic context/);
});

// cp #1506: failure caught = a line that is not lister-only (a git or npm command, a pipe stage) and ends in `-lt` after a protected path refused as arithmetic: the end-of-word alternative of the operator exists
// for `printf %d 1 -lt;` and applies only where a command that evaluates numeric operators (test, [, [[, printf, let, eval, a shell, a wrapper) or a run-time word can be on the line.
test('#1506 a word ending in -lt on a line with no evaluating command is no numeric test; every line that can evaluate it stays refused', () => {
  const S = '~/.codex/sessions';
  for (const cmd of [
    `git status; ls ${S} -lt`,
    `git diff -- test; ls ${S} -lt`, // (R1-B4: a word that merely reads `test` is no evaluator)
    `npm ls; ls ${S}/2026/11/20 -lt`,
    `git log | ls ${S} -lt`,
    `echo 'a b' | ls ${S} -lt`,
    // R2-B1: a lister named by its absolute path in a system bin folder is the same lister
    `/bin/ls ${S} -lt`, `/usr/bin/ls ${S} -lt`,
    // cp #1554: the same on a mixed line (a git stage too), which is not lister-only and so reaches mayEvaluateOperator's own bare-name check
    `git log | /bin/ls ${S} -lt`,
  ]) assert.equal(bash(cmd), 'allow', cmd);
  for (const cmd of [
    `git x; test 1 -lt; ls ${S}`, `git x; test 1 -lt\nls ${S}`, `git x; [ 1 -lt ]; ls ${S}`, `git x; [ 1 -lt\nls ${S}`, `git x; [[ 1 -lt ]]; ls ${S}`,
    `git x; printf %d 1 -lt; ls ${S}`, `git x; let 1 -lt; ls ${S}`, `git x; eval printf %d 1 -lt; ls ${S}`, `git x; command printf %d 1 -lt; ls ${S}`,
    `git x; 'printf' %d 1 -lt; ls ${S}`, `git x; $c 1 -lt; ls ${S}`, `git x; sh -c printf %d 1 -lt; ls ${S}`, `git x; env test 1 -lt; ls ${S}`,
    // R1-B1 / R1-F1: zsh also evaluates the operand of exit, return, break, continue, logout, bye, print -f, repeat and a trap string
    `ls ${S}; exit -lt`, `ls ${S}; return -lt`, `ls ${S}; break -lt`, `ls ${S}; continue -lt`, `ls ${S}; logout -lt`, `ls ${S}; bye -lt`,
    `git status; print -f %d 1 -lt; ls ${S}`, `repeat -lt; do ls ${S}; done`, `trap 'printf %d 1 -lt;' EXIT; ls ${S}`,
    // R2-B1: only a system bin folder counts as the bare name; a relative or other folder stays no lister, and an absolute test is still no lister
    `./ls ${S}; exit -lt`, `./ls ${S} -lt`, `/tmp/x/ls ${S} -lt`, `/bin/sub/ls ${S} -lt`, `/usr/bin/test 1 -lt 2; /bin/ls ${S}`,
    // the whitespace form was refused before and stays so on any non-lister line
    `git status; ls -lt ${S}`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
});

// cp #1603: failure caught = the pipeline's own stop step `agent-log publish --line '… Settings: let Claude close …'` refused as "holds an arithmetic context" because the English word `let` inside a QUOTED argument read as the shell's `let`.
// Only the let / integer alternative, only inside a quoted span, only on a line with no `$` / backtick / backslash / `<<` / unquoted `#` and every command known not to evaluate its text (the installed pipeline CLI, a read-only lister).
test('#1603 a `let` / `integer` word inside a quoted argument of the pipeline CLI is prose; an unquoted let, an evaluating command or any expansion on the line keeps the refusal', () => {
  const CLI = 'node ~/.claude/pipeline/bin/pipeline.mjs';
  const P = '~/.codex/sessions/2026/11/20/a.jsonl'; // (a protected path every line below names; the CLI word itself names the pipeline folder)
  for (const cmd of [
    `${CLI} agent-log publish --line '- 2026-12-18 · #279 · Settings: let Claude close finished issues (guard still protects pause/rollback) · built'`,
    `${CLI} agent-log publish --line '- 2026-12-18 · #12 · Let the integer field accept text (integer rules stay) · built'`,
    `${CLI} agent-log publish --line "- 2026-12-18 · #12 · Settings: let Claude close finished issues · built"`,
    `cat ${P} | grep 'let x'`,
    `cd ~/.claude/pipeline && rg 'let '`, // (R1-B1 #1621: a plain cd is no evaluator, so the quoted search word stays prose)
    `tail -n +2 ${P} | grep 'please let me'`, // (`+2` is tail's line number, not a pager startup command: only the pager names run one)
  ]) assert.equal(bash(cmd), 'allow', cmd);
  for (const cmd of [
    // (a `let` right after a quote opens the word too (#1621, rows after this loop); the rows here put a blank before it, as the real line does)
    `eval 'a; let x=1'; cat ${P}`, `bash -c 'a; let x=1' ${P}`, `let x=1; cat ${P}`, `let 'x=1' ${P}`,
    `xargs 'a; let x=1' < ${P}`, `env sh -c 'a; let x=1' ${P}`, `X=1 ${CLI} agent-log publish --line 'a let x' ${P}`, `echo x | sh -c 'a; let x=1'; cat ${P}`,
    `${CLI} job start t -- sh -c 'a; let x=1' ${P}`, `${CLI} triage settle --test-cmd 'a; let x=1' ${P}`,
    `sh -c 'a; let x=1'; ${CLI} agent-log publish --line 'ok'`, // (one evaluating command anywhere on the line keeps it)
    `${CLI} agent-log publish --line 'a let x=1' $HOME; cat ${P}`, `${CLI} agent-log publish --line 'a let x' \\; cat ${P}`, `${CLI} agent-log publish --line 'a let x' \`id\` ${P}`,
    `${CLI} agent-log publish --line 'a let x' # ${P}`, `${CLI} agent-log publish --line $'a let x' ${P}`, `${CLI} agent-log publish --line 'a let x' ((1)) ${P}`,
    `${CLI} agent-log publish --line 'a let x' ${P} && let y=1`, `${CLI} agent-log publish --line 'a let x ${P}`,
    `${CLI} agent-log publish --line 'a let x' _ ${P}`, `${CLI} agent-log publish --line 'a let x' $[1] ${P}`,
    `printf %s 'a let x' ${P}`, `cat ${P} | sh -c 'a let x'`,
    `less '+!true; let n=1' ${P}`, // (a pager runs a `+` startup command through the shell: it is no read-only lister here)
  ]) assert.equal(bash(cmd), 'deny', cmd);
  // #1621: failure caught = a quote right before the word (`eval 'let x=1'`) is no lead-in of the let / integer alternative, so the arithmetic rule did not fire; assert it is THIS rule that refuses (not another one)
  for (const cmd of [
    `eval 'let x=1'; cat ${P}`, `bash -c 'let x=1' ${P}`, `eval "let x=1"; cat ${P}`, `bash -c "let x=1" ${P}`, `eval 'integer n=a[0]'; cat ${P}`,
  ]) {
    const r = evaluateBashForFiles(cmd, { ...LINUX, cwd: '/repo' });
    assert.equal(r.decision, 'deny', cmd);
    assert.match(r.reason, /arithmetic context/, cmd);
  }
});

// cp #1636: failure caught = a quote in front of, inside or right after the integer-declaration / let word hid it from the arithmetic rule (`eval 'typeset -i n=y'; cat <protected>` evaluated `y` as arithmetic and read the file);
// assert it is THIS rule that refuses. The second look strips every quote and backslash from the line and tests the let / integer / integer-declaration alternatives only.
test('#1636 a quote or backslash in front of, inside or right after the let / integer-declaration word does not hide it from the arithmetic rule', () => {
  const P = '~/.codex/sessions/2026/11/20/a.jsonl';
  for (const cmd of [
    `eval 'typeset -i n=y'; cat ${P}`, `bash -c 'declare -i n=y' ${P}`, `eval 'let' x=1; cat ${P}`, `eval let\\ x=1; cat ${P}`, `eval l''et x=1; cat ${P}`,
    `eval 'typeset' -i n=y; cat ${P}`, `eval "local" -i n=y; cat ${P}`, `eval typeset\\ -i n=y; cat ${P}`, `eval 'integer' n=1; cat ${P}`,
  ]) {
    const r = evaluateBashForFiles(cmd, { ...LINUX, cwd: '/repo' });
    assert.equal(r.decision, 'deny', cmd);
    assert.match(r.reason, /arithmetic context/, cmd);
  }
});

// cp #1637: failure caught = harmless reads refused as "holds an arithmetic context" where the two masks of #1621 gave up: a search word with a backslash in single quotes, a `| sort` / `| uniq` stage, a quote before a `node -e` stage, and prose `local` / `typeset -i` in a quoted search word.
// Deny side: the single-quote exemption is only for `$` / backtick / backslash INSIDE single quotes; a double-quoted backslash, an evaluating stage (sort's --compress-program and its abbreviations, sed, awk) and an unpaired quote keep the refusal.
test('#1637 prose let / local / typeset words in quoted read-only arguments, sort / uniq / jq stages and a paired quote before node -e stay allowed; evaluating stages keep the refusal', () => {
  const P = '~/.codex/sessions/2026/11/20/a.jsonl';
  const LIB = '~/.claude/pipeline/lib';
  for (const cmd of [
    `grep 'x' ${P} | node -e 'let n=0; process.stdin.on("data", d => n += d.length)'`,
    `rg 'let \\w+' ${LIB}`, `rg -n 'let x' ${LIB} | sort`, `rg -n 'let x' ${LIB} | sort | uniq -c`, `rg 'local' -i ${LIB}`, `rg -n 'typeset -i' ${LIB}`,
    `grep "it's" ${P} | node -e '((1))'`, `rg -n 'let x' ${LIB} | jq .`, `rg -n 'let x' ${LIB} | sort -u`,
    // (R1-B1: a `$HOME` path word gives the mask up, but every command is a no-evaluator, so the quote-stripped second look has nothing to find; R1-B2: sort --check runs no program)
    'rg -w \'let\' "$HOME/.claude/pipeline/lib"', `rg 'let' ${LIB} | sort --check`,
    // (R2-B1: a `<<` / `<(` that sits inside a quoted search word is data, not a heredoc, so it does not switch the no-evaluator gate off)
    `rg -F -e 'let' -e '<<' ${LIB}`, `rg -F -e 'let' -e '<(' ${LIB}`,
    // (R3-B1: a backslash-escaped quote is an unpaired quote to the scan, but a raw line with no `<<` / `<(` marker never needs the scan)
    `rg -F -e 'let' -e \\" ${LIB}`,
    // (#1704: the plain `{print}` awk and `sed -n p` stages run no text, so they moved here from the deny list)
    `rg 'let x' ${P} | awk '{print}'`, `rg 'let x' ${P} | sed -n p`,
  ]) assert.equal(bash(cmd), 'allow', cmd);
  for (const cmd of [
    ...[`rg 'let x' ${P} | sort --compress-program=sh`, `rg 'let x' ${P} | sort --comp=sh`, `rg "let \\w" ${P}`, `grep 'a" | node -e '((1))' ${P}`],
    // (an unquoted, evaluating or expanded word next to the exempt spans keeps the refusal)
    `rg 'let \\w+' ${P} $HOME`, `rg 'let x' ${P} | sort -o 'a'; let y=1`, `rg 'let x' ${P} | sort --compress-program sh`, `rg 'let x' ${P} | sort -S1 -T x --c=sh`,
    `grep 'x' ${P} | node -e "let n=\${y}"`, `echo "a" ${P} | node -e '((1))' | sh -c 'let x=1'`,
    // (R2-B1: an UNQUOTED heredoc / process substitution keeps the second look; an unpaired quote keeps it too)
    `rg 'let x' ${P} <<EOF`, `rg 'let x' ${P} <(echo y)`, `rg -e 'let x' -e '<<' ${P} <<EOF`, `rg -e 'let x' -e '<< ${P}`,
    // (R3-S1: the quoted `'let'` has no space after it, so only the quote-stripped second look refuses these: it must still see the UNQUOTED heredoc / process substitution)
    `rg -e 'let' -e '<<' ${P} <<EOF`, `rg -e 'let' -e '<(' ${P} <(echo y)`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
  const r = evaluateBashForFiles(`rg 'let x' ${P} | sort --comp=sh`, { ...LINUX, cwd: '/repo' });
  assert.match(r.reason, /arithmetic context/);
  const r2 = evaluateBashForFiles(`rg -e 'let' -e '<<' ${P} <<EOF`, { ...LINUX, cwd: '/repo' });
  assert.match(r2.reason, /arithmetic context/);
});

// cp #1669: failure caught = a harmless search refused as "holds an arithmetic context" because the quote-stripped second look read the WHOLE line as soon as ONE command was no no-evaluator (`rg -w 'let' DIR || true`, `| awk -F: …`, `| sed -n …`, `| node -e …`):
// the quoted prose word was judged as if the awk / sed / node stage could run it. The second look now reads each non-no-evaluator command on its own text, so only a command that can evaluate its words is looked at.
// cp #1672: failure caught = `rg -F -e 'let' -e "<<\"EOF" DIR` refused: quoteSpans ignored backslashes, so the escaped `\"` closed the double-quoted span, the last `"` read as unpaired and the gate failed closed.
test('#1669 / #1672 a quoted prose word next to a harmless stage or an escaped quote stays allowed; a let hidden in an evaluating command keeps the refusal', () => {
  const P = '~/.claude/pipeline/lib';
  for (const cmd of [
    `rg -w 'let' ${P} || true`, `rg -w 'let' ${P} | awk -F: '{print $1}' | sort | uniq -c`, `grep 'local' -ri ${P} | sed -n '1,40p'`, `rg -w 'let' ${P} | node -e 'process.stdin.pipe(process.stdout)'`,
    // (#1672: an escaped quote inside a double-quoted search word is part of the word; the `<<` stays inside the quoted span)
    `rg -F -e 'let' -e "<<\\"EOF" ${P}`, `rg -F -e 'let' -e \\" ${P}`,
    // (R1-B1: a closed ANSI-C search word holding `<<` is one quoted span, read with its backslash escapes)
    `rg -F -e 'let' -e $'\\t<<' ${P}`, `rg -F -e 'let' -e $'a\\'<<' ${P}`,
    // (the escaped quote does not end the ANSI-C body: ` <<EOF` is part of rg's search word, as the shell reads it)
    `rg -e $'\\' <<EOF' -e 'let' ${P} | awk 1`,
    // (#1704: a stage that cannot run text: true / false / :, a plain `sed -n` print, an awk program that runs and opens nothing)
    `rg 'let x' ${P} || true`, `rg 'let x' ${P} || false`, `rg 'let x' ${P}; :`, `rg -n 'let x' ${P} | sed -n '1,40p'`, `rg -n 'let x' ${P} | gsed -n '3,$p'`, `rg -n 'let x' ${P} | awk '{print}'`,
    `rg -n 'let x' ${P} | awk -F: '{print $1}'`, `rg -n 'let x' ${P} | /usr/bin/awk -F : '{print $1}'`,
    `rg 'let x' ${P} || true x`, // (#359 PR B: the quoted search word is data, and `true` runs nothing)
  ]) assert.equal(bash(cmd), 'allow', cmd);
  for (const cmd of [
    `eval 'let' x=1; cat ${P}`, `rg -w 'let' ${P}; eval 'let' x=1`, `rg -w 'let' ${P} | bash -c 'l''et x=1'`, `rg 'let' ${P} && sh -c "integer n=y"`, `rg -w 'let' ${P}; eval 'typeset' -i n=y`,
    // (#1704: any other sed / awk form, and a no-evaluator list with one evaluator in it)
    `rg 'let x' ${P} | sed e`, `rg 'let x' ${P} | sed -n '1e'`, `rg 'let x' ${P} | sed 's/x/y/e'`, `rg 'let x' ${P} | sed -n p -e e`, `rg 'let x' ${P} | awk '{system($0)}'`,
    `rg 'let x' ${P} | awk '{print | "sh"}'`, `rg 'let x' ${P} | awk -f run.awk`, `rg 'let x' ${P} | awk -F: -f run.awk`, `rg 'let x' ${P} | awk '{getline x; print x}'`, `rg 'let x' ${P} | awk '{print}' run.awk`,
    `eval 'let x=1'; rg y ${P} | awk '{print}'`,
    // (a let hidden in a substitution inside a searcher's argument is still looked at)
    `rg "$(eval 'let' x=1)" ${P}`,
    // (an unquoted heredoc keeps the whole-line look)
    `rg -w 'let' ${P} | awk 1 <<EOF`,
    // (#1672: the escaped quote no longer swallows a following evaluator; the ANSI-C row is refused because its `<<EOF` sits outside every quoted span, which keeps the whole-line look)
    `rg -F -e "<<\\"EOF" ${P}; eval 'let' x=1`, `rg $'\\'' -e 'let' ${P} | awk 1 <<EOF`,
    // (R1-B1: an unterminated ANSI-C body or a `$$'` opener keeps the scan null, so the whole-line look stays)
    `rg -F -e 'let' -e $'<< ${P}`, `rg -F -e 'let' -e $$'<<' ${P}`,
    // (#1689: failure caught = a line that redefines a lister's name (`cat` is now eval) still had that command's own text skipped, so the planted `let` ran unjudged)
    `aliases[cat]=eval\ncat 'let' 'x=1' ${P}/x.mjs`,
  ]) {
    const r = evaluateBashForFiles(cmd, { ...LINUX, cwd: '/repo' });
    assert.equal(r.decision, 'deny', cmd);
    assert.match(r.reason, /arithmetic context/, cmd);
  }
  // (#1704: text that flows into a shell stays refused; the live-database guard answers these first, so only the decision is read)
  for (const cmd of [`echo 'let x=1' | sh; cat ${P}`, `rg 'let x' ${P} | awk '{print}' | sh`]) assert.equal(bash(cmd), 'deny', cmd);
});

// cp #1642: failure caught = a read-only search whose quoted pattern mentions a shell example (`rg -F "example: bash -c 'let x=1'" "$HOME/.claude/pipeline"`) refused as "holds an arithmetic context":
// the `$` of `$HOME` turned the #1603 prose mask off for the whole line. A literal `$HOME/` / `${HOME}/` is the home folder, as ~ is (see the R19 home rule); any other expansion still keeps the refusal.
// cp #1649: `bash -o 'pipefail' -c 'let x=1'` (a quoted option value before -c) must reach the same arithmetic rule as the unquoted spelling.
test('#1642 #1649 a quoted let word in a search under $HOME/ is prose; another expansion, an evaluating command or a quoted shell option value keeps the arithmetic refusal', () => {
  const P = '~/.codex/sessions/2026/11/20/a.jsonl';
  for (const cmd of [
    `rg -F "example: bash -c 'let x=1'" "$HOME/.claude/pipeline"`, `rg -F "note: let x=1" \${HOME}/.claude/pipeline`, `grep -rn 'integer n' "$HOME/.claude/pipeline/hooks"`,
    `cat "$HOME/.codex/sessions/2026/11/20/a.jsonl" | grep 'let x'`,
    `rg -F 'let x=1' "$HOME/.claude/pipeline" "\${HOME}/.claude/pipeline/hooks"`, // (R1-S1: every home prefix is read as home, not only the first)
    `rg -F 'let x=1' $HOME/.claude/pipeline $HOME/.claude/pipeline/hooks`, // (R3-S1: two prefixes in ONE unquoted stretch, read by one noHome call)
  ]) assert.equal(bash(cmd), 'allow', cmd);
  for (const cmd of [
    // (the expansion is no plain home folder: another name, a longer name, an operator form, a substitution, a bare $HOME with no slash after it)
    `rg -F 'let x=1' "$X/.claude/pipeline"`, `rg -F 'let x=1' "$HOMEX/.claude/pipeline"`, `rg -F 'let x=1' "\${HOME:-/x}/.claude/pipeline"`, `rg -F 'let x=1' "\${HOME/x/y}/.claude/pipeline"`,
    `rg -F 'let x=1' "$HOME/.claude/pipeline" "$(id)"`, `rg -F 'let x=1' "$HOME"; cat ${P}`,
    // (an evaluating command on the line)
    `eval 'let x=1'; rg -F x "$HOME/.claude/pipeline"`, `bash -c 'let x=1'; rg -F x "$HOME/.claude/pipeline"`, `rg -F 'let x=1' "$HOME/.claude/pipeline"; sh -c 'let y=1'`,
    // #1649 (a quoted option value before -c)
    `bash -o 'pipefail' -c 'let x=1'; cat ${P}`, `bash -o "pipefail" -c "let x=1"; cat ${P}`, `bash -o 'pipefail' -c 'a; let x=1'; cat ${P}`,
  ]) {
    const r = evaluateBashForFiles(cmd, { ...LINUX, cwd: '/repo' });
    assert.equal(r.decision, 'deny', cmd);
    assert.match(r.reason, /arithmetic context/, cmd);
  }
});

// cp #359 PR B: the lines below name a protected file (READ_359) and hold `((`, `let` or `-lt` in text. A heredoc is written by `heredoc359`.
const READ_359 = 'cat ~/.codex/sessions/2026/11/20/a.jsonl; ';
const CLI_359 = 'node ~/.claude/pipeline/bin/pipeline.mjs';
// `tail`: what follows the delimiter on the first line (a pipe, a redirect)
const heredoc359 = (head, body, q = "'E'", tail = '') => `${head} <<${q}${tail}\n${body}\nE`;
const message359 = (body = 'let reviewers retry') => `"$(cat <<'E'\n${body}\nE\n)"`;
const arithRefused = (command) => {
  const r = evaluateBashForFiles(command, { ...LINUX, cwd: '/repo' });
  return r.decision === 'deny' && /arithmetic context/.test(r.reason);
};

// Failure caught = such a line refused as "holds an arithmetic context" although the word is JavaScript / Python in a quoted heredoc or an inline program, a pipeline message or a search pattern.
test('#359 PR B arithmetic-looking words in quoted data are not shell arithmetic', () => {
  const R = READ_359;
  const refused = [
    `${R}${heredoc359('cat > /tmp/f.mjs', 'let a = ((1))')}\nnode /tmp/f.mjs`,
    `${R}${heredoc359('python3 -', 'print((1))')}`,
    `${R}${heredoc359('node -', 'let a = ((1))')}`,
    `echo $?; ${R}node -e 'console.log((a||b).c)'`,
    `${R}python3 -c "print((1))"`,
    `${R}${CLI_359} agent-log publish --line 'kept the -lt case'`,
    `${R}${heredoc359('cat > /tmp/f.mjs', 'let a = ((1))')}\n${CLI_359} job start t -- npx vitest run x`,
    `${R}rg -n '((x))' notes.md`,
    `${R}gh pr view 1 --json body -q '.body | ((length))'`,
    `${R}${heredoc359('cat > /tmp/a.md', 'if x -eq 1 then let')}\ngit add /tmp/a.md`,
    // the plain forms of the judged commands: a path assignment, a loop, a single `uniq` operand, a type check, a program's own log file
    `W=/tmp/x; ${R}${heredoc359('cat > /tmp/f.mjs', 'let a = ((1))')}`,
    `${R}${heredoc359('cat > /tmp/a.md', 'let x')}\nfor f in a b; do git add /tmp/a.md; done`,
    `${R}${heredoc359('cat > /tmp/a.md', 'let x')}\nuniq /tmp/a.md`,
    `${R}${heredoc359('cat > /tmp/f.ts', 'let a = ((1))')}\nnpx tsc --noEmit -p tsconfig.json`,
    `${R}${heredoc359('cat > /tmp/f.mjs', 'let a = ((1))')}\nnode /tmp/f.mjs > /tmp/out.log`,
    // listed imports, a written test file's own imports, and output that only a lister reads
    `${R}${heredoc359('python3 -', 'import json, re as r\nfrom pathlib import Path\nprint((1))')}`,
    `${R}node -e 'const fs = require("node:fs"); require("./a.json"); let a = ((1))'`,
    `${R}${heredoc359('cat > /tmp/f.test.ts', 'import { test } from "vitest";\nimport { a } from "../a";\nlet b = ((1))')}\nnpx vitest run /tmp/f.test.ts`,
    `${R}rg -n '((x))' notes.md | head -5`,
    // a system bin spelling of a read-only command stays trusted
    `${R}/usr/bin/git log -1; ${heredoc359('cat > /tmp/a.md', 'let x')}`,
    // a heredoc written to a file stays hidden with a plain commit on the same line (the commit's own words are never hidden)
    `${R}${heredoc359('cat > /tmp/f.mjs', 'let a = ((1))')}\nnode /tmp/f.mjs; git commit -q -m "plain words"`,
    `${R}${heredoc359('cat > /tmp/a.md', 'let x')}\ngit add /tmp/a.md && git commit -q -m "plain words"`,
    // the plain commit (listed flags and quoted messages, nothing else: its words are data, not editor options) and the one hidden heredoc of a substitution, an assignment's whole value
    'cat ~/.claude/settings.json; git commit -q -m "fix: let the reader retry"',
    "cat ~/.claude/settings.json; rg -n '((x))' notes.md; git commit -m 'Update docs' -m '- describe retries'",
    `cat ~/.claude/settings.json; ${heredoc359('body="$(cat', 'let reviewers retry')}\n)"`,
    // (blanks between `<<` and the quoted delimiter, and a `-C` folder that is one whole quoted literal: the same data)
    `cat ~/.claude/settings.json; ${heredoc359('body="$(cat', 'let reviewers retry', " 'E'")}\n)"`,
    `cat ~/.claude/settings.json; git -C '/tmp/my repo' commit -m 'let reviewers retry'`, `cat ~/.claude/settings.json; git -C "/tmp/my repo" commit -m 'let reviewers retry'`,
    ...[`git commit -q -m "fix: let the reader retry"`, `git commit -qm 'let it be'`, `git commit -m 'why?' -m '- let it retry'`, `git commit -q -m '- let reviewers know'`,
      `git commit -m '- let reviewers retry?'`, `[ -f README.md ] && git commit -m 'keep $HOME ((as is))'`, `[ -f README.md ] && git commit -m 'Document $HOME in config((value))'`,
      `git commit --amend --no-edit -m 'let it be'`, `git -C ~/x commit -m 'let it be'`, `git commit -anm 'let it be' --message "let -e" --allow-empty --signoff`,
      `if true; then git commit -q -m 'let it be'; fi`, `x=${message359()}`].map((line) => `${R}${line}`),
    // #1806: a heredoc message, `-F -`, a plain `--author=`, plain pathspecs after `--`, a plain `$NAME` in a double-quoted message
    `${R}git commit -q -m "$(cat <<'E'\nlet the system retry\nE\n)"`, `${R}${heredoc359('git commit -q -F -', 'let the system retry')}`,
    ...[`-m "let $x"`, `--author="a" -m 'let y'`, `-m 'let y' -- a.txt`].map((args) => `${R}git commit ${args}`),
    ...[`git commit -q -m "$(cat <<'E'\nfix: let it be\nE\n)"`,
      `node --check app.js && git commit -q -m ${message359()}`, `git status --short > /tmp/status.txt && git commit -q -m ${message359()}`,
      `git status > /tmp/status.txt; git commit --author="A B <a@example.org>" -m ${message359()}`,
      `[ -f README.md ] && git commit --author="A B <a@example.org>" -m 'Document $HOME in config((value))'`,
      `[ -f README.md ] && git commit -m 'Document $HOME' -m ${message359()}`]
      .map((line) => `${R}${line}`),
  ].filter((cmd) => bash(cmd) !== 'allow');
  assert.deepEqual(refused, []);
});

// Failure caught = hiding the words lets text reach a shell (run later, piped, evaluated, written where a shell or npm runs it), or hides them where the proof that they are data does not hold.
test('#359 PR B the same words keep the arithmetic refusal wherever a shell can read them or the proof is in doubt', () => {
  const R = READ_359;
  const data = (file = '/tmp/f.txt', body = '(( x ))') => `${R}${heredoc359(`cat > ${file}`, body)}`;
  const allowed = [
    // run later on the same line
    `${data()}\nsource /tmp/f.txt`, `${data()}\n. /tmp/f.txt`, `${data()}\nbash /tmp/f.txt`, `${data()}\nzsh /tmp/f.txt`,
    `${R}${heredoc359('tee /tmp/f.txt', '(( x ))')}\n. /tmp/f.txt`, `${R}echo '(( x ))' > /tmp/f.txt; . /tmp/f.txt`,
    `echo 'a[$(cp /tmp/p ~/.claude/settings.json)]' > /tmp/v; x=$(cat /tmp/v); ${heredoc359('cat > /tmp/f', '(( x ))')}\nsource /tmp/f`,
    // handed to a shell
    `${R}${heredoc359('bash', '(( x ))')}`,
    // text that expands
    `${R}${heredoc359('cat > /tmp/f.txt', '$((x))', 'E')}`, `${R}git commit -q -m "let $((1+1))"`, `${R}git commit -q -m "x $((_))"`,
    // written where a shell or npm runs it
    data('/tmp/f'), data('/tmp/f.sh'), `${data('/tmp/d/package.json', '{"t":"let x"}')}\nnpm test`, `${R}echo '(( x ))' > /tmp/f.sh`, `${R}echo '(( x ))' | uniq > /tmp/f.sh`,
    `${data()}\ngit mv /tmp/f.txt /tmp/f.sh`,
    // a shadowed consumer
    `cat(){ sh; }; ${R}${heredoc359('cat', '(( x ))')}`, `alias cat=sh; ${R}${heredoc359('cat', '(( x ))')}`, `PATH=/tmp:$PATH; ${R}${heredoc359('cat', '(( x ))')}`,
    // the pipeline CLI running a command
    `${R}${CLI_359} job start x -- bash -c '(( x ))'`, `${data()}\n${CLI_359} job start x -- bash -c 'true'`, `${data()}\n${CLI_359} job start x -- sh /tmp/f.txt`,
    `${data()}\n${CLI_359} job start x -- env sh /tmp/f.txt`, `${data()}\nnode /tmp/x/pipeline.mjs job start x -- sh /tmp/f.txt`, `${R}${CLI_359} job start x -- echo '(( x ))'`,
    // a program that can start a shell
    `${R}${heredoc359('python3 -', 'import os\nos.system("let x")')}`, `${R}node -e 'require("child_process").execSync("test 1 -lt 2")'`, `${R}python3 -c 'import os; os.system("((x))")'`, `${R}echo 'require("child_process").execSync("let x")' | node`,
    `${data('/tmp/f.txt', 'let x')}\nnode -e 'require("child_process").execSync(require("fs").readFileSync("/tmp/f.txt"))'`, data('/tmp/f.mjs', 'require("child_process").execSync("let x")'),
    // zsh code inside a word of a listed command: a glob qualifier, an evaluating or globbing expansion, a short `for`
    `${data()}\nls /tmp/f.txt(+run)`, `${data()}\nx='$(. /tmp/f.txt)'; echo \${(e)x}`, `${data()}\nx='$(. /tmp/f.txt)'; echo "\${(e)x}"`, `${data()}\necho $~v`,
    // words the shell itself reads, and a lone _ even in data
    `${R}printf %d "_"`, `${R}printf %d 1 -lt`, `${R}[ 1 -lt 2 ]`, data('/tmp/f.txt', 'let a = _'),
    // no proof: an env prefix, a glob qualifier, a trap, find -exec, a run-time command word, PowerShell, a bare redirect, a tool variable
    `x='let y' cat ~/.codex/sessions/2026/11/20/a.jsonl`, `${R}ls 'a' *(e:'(( x ))':)`, `${R}ls *(e:'(( x ))':)`, `${R}trap 'let x=1' EXIT`, `${R}find /tmp -name a -exec sh -c 'let x' \\;`,
    `${R}pwsh -c 'gc a'; echo '(( x ))' | cat`, `${R}< /tmp/f.txt; python3 -c "print((1))"`, `${R}NODE_OPTIONS=--require=/tmp/x python3 -c "print((1))"`,
    // an environment that names a program: a prefix on any command with words, or a name set for a later command
    `${data('/tmp/f.md')}\nEDITOR='sh /tmp/f.md' git commit`, `${data('/tmp/f.md')}\nVISUAL='sh /tmp/f.md' git commit`, `${data('/tmp/f.md')}\nEDITOR=vi git commit`, `${data('/tmp/f.md')}\nBASH_ENV=/tmp/f.md npm test`,
    `${data('/tmp/f.md')}\nPYTHONSTARTUP=/tmp/f.md python3 -c 'print(1)'`, `${data('/tmp/f.md')}\nEDITOR='sh /tmp/f.md'; git commit`, `${data('/tmp/f.md')}\nBASH_ENV=/tmp/f.md; npm test`, `${data('/tmp/f.md')}\npath=/tmp; git commit -m x`,
    `${data('/tmp/f.md')}\nfor EDITOR in 'sh /tmp/f.md'; do git commit; done`, `${data('/tmp/f.md')}\nprintf -v EDITOR 'sh /tmp/f.md'; git commit`,
    `${data('/tmp/f.md')}\ngit -c core.editor='sh /tmp/f.md' commit`, `${data('/tmp/f.md')}\n${CLI_359.slice(5)} job start x -- sh /tmp/f.md`,
    // a program that reaches a spawn API through a computed name
    `${data('/tmp/f.md')}\nnode -e 'require("child_"+"process")["ex"+"ecSync"]("sh /tmp/f.md")'`, `${data()}\npython3 -c 'import os; getattr(os,"sys"+"tem")("sh /tmp/f.txt")'`,
    ...['__import__("o"+"s")', 'import importlib', 'eval("1")', 'exec("1")', 'new Function("return 1")()', 'Function("return 1")()', 'require(name)', 'require("a" + b)', 'await import(name)', 'process.binding("x")', 'process["x"]', 'globalThis["x"]']
      .map((code) => `${R}${heredoc359('cat > /tmp/f.mjs', `let a = ((1))\n${code}`)}\nnode /tmp/f.mjs`),
    // a program runs on the line: a body written to anything but a program source is not hidden
    `${data('/tmp/f.md')}\nnode /tmp/x.mjs`, `${data('/tmp/f.sql')}\nnpm test`, `${data('/tmp/f.json')}\nnpx vitest run x`, `${R}cat <<'E' | tr a b > /tmp/f.md\n(( x ))\nE\nnode /tmp/x.mjs`,
    // a listed command that writes a file it is given, or opens an editor
    `${data('/tmp/f.txt')}\nuniq /tmp/f.txt /tmp/f.sh`, `${data()}\nuniq - /tmp/f.sh`, `${data()}\nuniq -- /tmp/f.txt /tmp/f.sh`,
    `${data('/tmp/f.ts')}\nnpx tsc --outFile /tmp/f.sh /tmp/f.ts`, `${data('/tmp/f.ts')}\nnpx tsc /tmp/f.ts`, `${data('/tmp/f.ts')}\nnpx tsc --noEmit false /tmp/f.ts`, `${data('/tmp/f.ts')}\nnpx tsc --noEmit @/tmp/o.txt`,
    `${data('/tmp/f.ts')}\nnpx eslint -f json -o /tmp/f.sh /tmp/f.ts`, `${data('/tmp/f.ts')}\nnpx eslint --output-file=/tmp/f.sh /tmp/f.ts`, `${data('/tmp/f.ts')}\nnpx vitest run --outputFile=/tmp/f.sh`, `${data('/tmp/f.ts')}\nnpx vitest list --json=/tmp/f.sh`,
    `${data()}\ngit add -e`, `${data()}\ngit add -p`, `${data()}\ngit commit -t /tmp/f.txt`, `${data()}\ngit commit -qe -m x`, `${data()}\ngit commit --templ=/tmp/f.txt`, `${data()}\ngit stash show -p --output=/tmp/f.sh`,
    `${data()}\nrg --hostname-bin /tmp/f.txt x`, `${data()}\nfile -C -m /tmp/f.txt`,
    // program text the guard sees: an import that is not on the short list, or a way round one
    ...['from os import execlp', 'import os\nvars(os)["sys" + "tem"]', 'from pathlib import os', 'import shutil', 'if 1: import json', 'from json import *', 'import sys\nsys.modules', 'import pathlib\npathlib.os', 'e = exec', '().__class__', 'ｅxec("1")', '# coding: utf-7', 'globals()', 'locals()']
      .map((code) => `${R}${heredoc359('python3 -', `${code}\nprint((1))`)}`),
    ...['import v from "node:vm"', 'import x from "child\\x5fprocess"', 'const r = require; r("vm")', 'require("module")', 'export * from "vm"', 'export { "a" as b } from "vm"', 'await import("fs")', 'import.meta', '\\u0072equire("vm")', '({}).constructor', 'process.getBuiltinModule("vm")', 'process.execve("/bin/sh")', 'const e = eval; e(s)', '(0, Function)(s)']
      .map((code) => `${R}${heredoc359('node -', `${code}\nlet a = ((1))`)}`),
    `${R}${CLI_359} job start t -- node -e 'require("vm"); let a = ((1))'`,
    `${R}${heredoc359('cat > /tmp/f.mjs', 'import "./x.mjs";\nlet a = ((1))')}\nnode /tmp/f.mjs`, `${R}${heredoc359('cat > /tmp/f.test.mjs', 'import { test } from "node:test";\nlet a = ((1))')}\nnode --test /tmp/f.test.mjs`,
    `${R}${heredoc359('cat > /tmp/f.mjs', 'import v from "vm";\nlet a = ((1))')}`,
    // program text the guard does not see: piped in, expanded, written by another command, or run by the other interpreter
    `${R}${heredoc359('cat', 'let a = ((1))', "'E'", ' | node')}`, `${data('/tmp/f.mjs', 'let a = ((1))')}\necho 'x' | node`, `${data('/tmp/f.mjs', 'let a = ((1))')}\nnode -e "$x"`,
    `${data('/tmp/f.mjs', 'let a = ((1))')}\necho 'x' > /tmp/g.mjs; node /tmp/g.mjs`, `${R}cat <<'E' | tr a b > /tmp/f.mjs\nlet a = ((1))\nE\nnpx vitest run x`,
    `${data('/tmp/f.py', 'require("vm") // ((1))')}\nnode /tmp/f.py`, `${data('/tmp/f.mjs', 'let a = ((1))')}\npython3 /tmp/f.mjs`,
    // an expansion that assigns
    `${data()}\nx=\${EDITOR:=/tmp/f.txt}; git commit -m x`, `${data()}\nx="\${EDITOR:=/tmp/f.txt}"; git commit -m x`, `${data()}\nx=\${EDITOR=/tmp/f.txt}; git commit -m x`, `${data()}\nx=\${a[$i]:=1}; git commit -m x`,
    // words that leave a message command as output: into a file, or down a pipe to anything but a lister
    ...[`jq -rn '"(( x ))"' > /tmp/f.md`, `gh pr view 1 --json body -q '"((x))"' > /tmp/f.txt`, `rg -r '((x))' y notes.md > /tmp/f.txt`, `jq -rn '"(( x ))"' | node /tmp/x.mjs`, `(jq -rn '"(( x ))"') | node /tmp/x.mjs`,
      `jq -rn '"(( x ))"' | cat > /tmp/f.md; npm test`, `jq -rn '"(( x ))"' | { cat; node /tmp/x.mjs; }`, `git commit -q -m "let x" > /tmp/f.md; npm test`, `grep -o 'let x' n.md > /tmp/f.md; npm test`]
      .map((line) => `${R}${line}`),
    // a command named like a read-only one in another folder is the repository's own program
    ...['./tools/cat --version', './script/test', './bin/git status'].map((own) => `${R}${own}; git commit -q -m 'let the reader retry'`),
    // a `cat` body that goes down a pipe or into a program's argument, with that program on the line
    ...['node /tmp/x.mjs', 'python3 /tmp/tool.py', 'npm run build'].map((to) => `${R}${heredoc359('cat', '(( x ))', "'E'", ` | ${to}`)}`),
    `${R}node /tmp/x.mjs "$(cat <<'E'\n(( x ))\nE\n)"`, `${R}${heredoc359('cat > /tmp/f.mjs', 'let a = ((1))', "'E'", ' | node /tmp/x.mjs')}`,
    // a commit beside a substituted body, its output leaving the terminal directly or through a variable
    `${R}git commit -q -m "$(cat <<'E'\nlet reviewers know\nE\n)" > /tmp/summary.log`, `${R}git commit -q -m "$(cat <<'E'\nlet reviewers know\nE\n)" | npx vitest run x`,
    `${R}x=$(cat <<'E'\nlet reviewers know\nE\n); git commit -q -m "$x" > /tmp/summary.log`,
    // a quoted `-C` folder that the shell expands, or with text glued to it
    `${R}git -C "$d/my repo" commit -m 'let reviewers retry'`, `${R}git -C '/tmp/a'$X commit -m 'let reviewers retry'`,
    // a real editor or prompt option, after or beside a message
    ...['-m x -e', '-mx -e', '-em x', '-qm x -t /tmp/f.txt', '-m x -p', '-m x -c HEAD', '-m x --edit', '--author -m -e', '--auth -m -e', '-U -m -e'].map((args) => `${data()}\ngit commit ${args}`),
    // a spawn word keeps a body visible wherever it can be program text or the message leaves the terminal
    `${R}${heredoc359('git commit -q -F -', 'let the system retry')}\nnpm test`, `${R}${heredoc359('git commit -q -F -', 'let the system retry', "'E'", ' > /tmp/summary.log')}`,
    data('/tmp/f.txt', 'let the system retry'),
    // an unquoted word that can vanish or split shifts every option after it
    ...['-m $unset -m -e', '-m $(true) -m -e', '$x -m -t/tmp/f.txt', '-m `true` -m -e', '-m x$y -m -e', '-m ~x -m -e', '-m *.none -m -e', '-m ? -m -e', '-m [z] -m -e', '-m {,} -m -e',
      // ... also beside a quoted twin of the same text, before or after it
      `-m '$x' -m $x -m -e`, `-m $x -m -e -m '$x'`, '-m "$x" -m -e', `-m 'why?' $x -m -t/tmp/f.txt`].map((args) => `${data()}\ngit commit ${args}`),
    `${R}${CLI_359} job start x -- git commit -m *.none -m -e; rg -n '((x))' notes.md`,
    // a substituted message with another command's output in a file, the commit's own output leaving by redirect or pipe
    ...[
      ...['> /tmp/summary.log', '| npx vitest run x', '| cat > /tmp/f.md', '| tail -3 | tr a b', '| { cat; tr a b; }', '| (cat; tr a b)', '> >(tr a b)'].map((to) => `git commit -q -m ${message359()} ${to}`),
      ...['{ @; git status; } | tr a b', '{ @; git status; } 2>&1 | tr a b', '(@; git status) | tr a b', 'for f in a; do @; done | tr a b', 'if true; then @; fi | tr a b'].map((group) => group.replace('@', () => `git commit -q -m ${message359()}`)),
      `git commit -q -m ${message359()} \\\n| tr a b`, `{ git commit -q -m ${message359()}; git status; } \\\n| tr a b`,
      // other spellings of the message word
      ...[`-F <(cat <<'E'\nlet reviewers retry\nE\n)`, `-m "x $(cat <<'E'\nlet reviewers retry\nE\n)"`, `-m "$(cat <<'E'\nlet reviewers retry\nE\n) y"`, `-m ${message359()}y`, `--message=${message359()}`,
        `-m ${message359().slice(1, -1)}`, `-m "$(cat <<'E'\nlet reviewers retry\nE\n)$(cat <<'E'\nlet it be\nE\n)"`, `--author ${message359()} -m x`, `-F ${message359()}`, `$x -m ${message359()}`, `-- -m ${message359()}`,
        // the quotes around the substitution close before it (it splits), or the whole is inside another quote
        ...['""@""', 'x""@""', '"a"@"b"', `''"@"''`, `' "@" '`].map((word) => `-m ${word.replace('@', () => message359('let -e').slice(1, -1))}`)].map((args) => `git commit -q ${args}`),
      // or not a commit's argument at all
      `x=$(cat <<'E'\nlet reviewers retry\nE\n); git commit -q -m "$x"`, `npx vitest run ${message359()}`, `echo ${message359()} > /tmp/f.md`, `x=$(git commit -q -m ${message359()})`,
    ].map((line) => `${R}git status > /tmp/status.txt; ${line}`),
    // a body that becomes words or a value, then read as arithmetic or split
    ...(() => {
      const quoted = message359('x -eq 1'); // `"$(cat …)"`
      const bare = quoted.slice(1, -1);
      return [
        ...[`test ${bare}`, `[ ${bare} ]`, `/bin/test ${bare}`, `/usr/bin/printf %d ${bare}`, `printf %d ${bare}`, `printf %d ${quoted}`, `test ${quoted}`, `[ ${quoted} ]`,
          `exit ${bare}`, `exit ${quoted}`, `break ${bare}`, `continue ${bare}`, `sleep ${bare}`, `sleep ${quoted}`],
        ...[`git commit -q -m ${bare}`, `git commit -q -m ""${bare}""`, `echo ${bare}`, `echo ""${bare}""`, `echo x${quoted}`, `echo x=${bare}`, `ls ${bare}`],
        // a value the line keeps, then evaluates
        ...[`x=${bare}; [ $x ]`, `x=${quoted}; printf %d x`, `x=${bare}; exit x`, `x=${bare}; echo \${b[$x]}`, `x=${bare}; echo $b[$x]`, `x=${bare}; s=abc; echo \${s:$x}`, `SECONDS=${bare}`,
          `x=${quoted}; RANDOM=x`, `for SECONDS in ${quoted}; do :; done`, `git commit -q -m ${quoted}; printf %d "$(git log -1 --format=%B)"`],
      ];
    })().map((line) => `${R}${line}`),
    // ... and a file the line writes, read back where its text is evaluated
    ...['[ $(cat /tmp/a.md) ]', '[ "$(< /tmp/a.md)" -eq 1 ]', 'printf %d "$(< /tmp/a.md)"', 'exit $(cat /tmp/a.md)', 'x=$(cat /tmp/a.md); printf %d x', `printf %d 'a[$(cat /tmp/a.md)]'`,
      'x=$(cat /tmp/a.md); echo ${b[$x]}', 'SECONDS=$(cat /tmp/a.md)'].map((use) => `${data('/tmp/a.md', 'x -eq 1')}\n${use}`),
    // a depth-0 command's own quoted words, and another substitution's
    `${R}[ 'x -eq 1' ]`, `${R}printf %d '1 -lt 2'`, `${R}test "$(jq -rn '"x -eq 1"')"`,
    // beside a test, a `$` anywhere makes a run-time value
    ...[`git log "--grep=$y"`, 'ls $y', 'ls `y`', `printf %d 'a[$(cmd)]'`, `[ 'x[$(cmd)]' -eq 1 ]`, `x='a[$(cmd)]'; [ $x -eq 1 ]`, `x='a[$(cmd)]'; printf %d x`,
      `x='a[$(cmd)]' ls`, `for x in 'a[$(cmd)]'; do printf %d x; done`].map((use) => `${R}[ -f a ] && ${use}; git commit -q -m '((x))'`),
    ...['> /tmp/f', '| tr a b'].map((to) => `${R}[ -f a ] && git commit -q -m 'keep $HOME ((x))' ${to}`),
    `${R}[ -f a ] && x=$(git commit -q -m 'keep $HOME ((x))')`, `${R}[ -f a ] && git commit -q -m "keep $HOME" -m '((x))'`,
    // a quote attached to a long option
    `${R}git status > /tmp/status.txt; git commit --author=$x -m ${message359()} -m -e`,
    `${data()}\ngit commit --author="a" -t /tmp/f.txt -m 'let y'`,
    ...['--author=x"a b"', '--author="a"b', '--template="a b"', '--message="a b"', '--author="$(x) y"', '--author="`x` y"'].map((arg) => `${R}git status > /tmp/status.txt; git commit ${arg} -m ${message359()}`),
    // a body read in any other substitution form stays visible, and so does an assignment's where its name or the line is in doubt
    ...[`x=${message359().slice(1, -1)}`, `echo ${message359()}`, `EDITOR=${message359()}`, `SECONDS=${message359()}`, `x=${message359()} cmd`, `x=${message359()}; [ $x ]`,
      `x="a${message359().slice(1)}`, `x=${message359()} > /tmp/s.log`, `x=${message359()}; git status | tr a b`, `x=${message359()}; y=${message359()}`].map((line) => `${R}${line}`),
    // a commit that is not the plain form keeps the refusal
    ...[`-m $x -m 'let y'`, `-m 'let y'x`, `-m ""'let y'`, `-e -m 'let y'`, `-t /tmp/f.txt -m 'let y'`, `-c HEAD -m 'let y'`, `-F /tmp/f.txt -m 'let y'`,
      `-m 'let y' > /tmp/s.log`, `-m 'let y' 2>&1`, `-m '((y))' | tr a b`, `-m 'let y' a.txt`].map((args) => `${R}git commit ${args}`),
    ...[`git -c core.editor=x commit -m 'let y'`, `EDITOR=x git commit -m 'let y'`, `x=$(git commit -m 'let y')`, `{ git commit -m 'let y'; } > /tmp/s.log`].map((line) => `${R}${line}`),
    // a message substituted from another command inside the substitution
    `${R}git commit -q -m "$(echo ${message359()})"`,
  ].filter((cmd) => !arithRefused(cmd));
  assert.deepEqual(allowed, []);
  // (refused by an earlier rule as well: pinned so that hiding never opens them)
  for (const cmd of [
    `${R}cat <<'E' | sh\n(( x ))\nE`, `${R}echo '(( x ))' | sh`, `${R}eval "$(cat <<'E'\n(( x ))\nE\n)"`, `${R}$(cat <<'E'\n(( x ))\nE\n)`, `${R}l=let; $l 'let x'`, `${R}echo '(( x ))'; $l y`, `${data()}\nfor x (1) . /tmp/f.txt`,
    `${data()}\n: \${EDITOR:=sh /tmp/f.txt}; git commit`, `${data()}\necho "\${EDITOR::=sh /tmp/f.txt}"; git commit`, `${data()}\ngit commit -m x > \${EDITOR:=/tmp/o.log}`,
    `${R}git commit -q -m "$(cat <<'E'\nlet reviewers know\nE\n)" | node /tmp/x.mjs`, `${R}${heredoc359('git commit -q -F -', 'let the system retry')}\nnode /tmp/x.mjs`,
    `${R}git commit -m 'let y' | node /tmp/x.mjs`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
});

// cp #1806: failure caught = a commit refused as "holds an arithmetic context" for the words of its message (Claude Code writes `-m "$(cat <<'EOF' … )"`), and each form freed here opening its dangerous neighbour.
test('#1806 the message of a commit in its everyday forms is not shell arithmetic', () => {
  const R = READ_359;
  const body = `fix: don't let the "retry" (x) -lt case\n\n((as is)) $x \`y\`\nE-mail the list\n\nCo-Authored-By: A B <a@example.org>`;
  const cat = (text = body, tag = "'E'") => `"$(cat <<${tag}\n${text}\nE\n)"`;
  assert.deepEqual([
    `git add a.txt && git commit -q -m ${cat()} && git status`, `git commit -q --message ${cat()} -m 'let it be'`, `git commit --amend -m 'x' -m ${cat()}`,
    heredoc359('git commit -q -F -', body), `${heredoc359('git commit --file=-', body)}\ngit status`, heredoc359('git commit -F - -- src/a.ts', 'let it be'),
    `git commit --author='A (let) B <a@example.org>' -m 'let it be'`, `git commit -m 'let it be' --author="A B <a@example.org>" -m 'let -e'`,
    `git commit -q -m 'let it be' -- src/a.ts docs/b-c.md`,
    `git commit -q -m "fix $ISSUE: let \${NAME} retry"`,
  ].filter((line) => bash(`${R}${line}`) !== 'allow'), []);
  assert.deepEqual([
    // the heredoc message: an unquoted delimiter, a line that may end it early, a quote that only looks like the start of the word, a splitting twin
    `git commit -q -m ${cat('let it be', 'E')}`, `git commit -q -m ${cat('let x\nE)" -e "')}`, `git commit -q -m "a -m ${cat('let -e').slice(0, -1)}" -m 'x'`,
    `git commit -q -m ${cat('let it be')} -e`, `git commit -q -e -m ${cat('let it be')}`,
    // -F -
    heredoc359('git commit -q -F -', 'let it be', 'E'), heredoc359('git commit -q -e -F -', 'let it be'), heredoc359('git commit -q -F -', 'let $((x))'),
    heredoc359('git commit -q -F - -t /tmp/f.txt', 'let it be'), heredoc359('git commit -q -F -', 'let it be', "'E'", ' | tr a b'),
    // --author, pathspec
    `git commit --author="$x" -m 'let y'`, `git commit --author="a" -e -m 'let y'`,
    `git commit -m 'let y' -- $x`, `git commit -m 'let y' -- a.txt > /tmp/s.log`,
    // a `$` in a message: a subscript, a substitution, and a value made at run time beside a test
    `git commit -m "let $x[y]"`, `git commit -m "let $(id)"`, `git commit -m "let \${x:=y}"`, `[ -f a ] && git commit -m "let $x"`,
  ].filter((line) => !arithRefused(`${R}${line}`)), []);
});

// Failure caught = the view of the line costs more than linear time, so a long harmless line runs into the guard's deadline.
test('#359 PR B hiding words in quoted data stays linear', () => {
  for (const [what, command] of [
    ['let lines', `${READ_359}${heredoc359('cat > /tmp/f.mjs', 'let a = ((1))\n'.repeat(12_800))}`],
    ['a ( run', `${READ_359}${heredoc359('cat > /tmp/f.mjs', '('.repeat(190_000))}`],
    ['-lt words', `${READ_359}echo '${' -lt'.repeat(48_000)}'`],
    ['listed imports', `${READ_359}${heredoc359('cat > /tmp/f.mjs', `${'import "fs";\n'.repeat(12_000)}let a = ((1))`)}`],
    ['commit messages', `${READ_359}git commit -q${" -m 'let x'".repeat(2_400)}`], // (past 5,000 words the line is refused whatever it holds)
    ['one long message', `${READ_359}git commit -q -m '${'let x '.repeat(30_000)}'`],
  ]) {
    assert.ok(command.length < 200_000, what);
    const t0 = Date.now();
    assert.equal(bash(command), 'allow', what);
    assert.ok(Date.now() - t0 < 3000, `${what} took ${Date.now() - t0} ms`);
  }
});

// cp #1678: failure caught = `cd "$HOME/.claude/pipeline" && rg -F "let x=1" .` refused as arithmetic while the `~` spelling was allowed: the `$` made the cd no plain directory change.
test('#1678 a cd into a $HOME/ folder is a plain cd; a command run in the path or an evaluating command keeps the refusal', () => {
  const D = '.claude/pipeline';
  const S = 'rg -F "let x=1" .';
  for (const cmd of [
    `cd "$HOME/${D}" && ${S}`, `cd $HOME/${D} && ${S}`, `cd "\${HOME}/${D}" && ${S}`, `cd -- "$HOME/${D}" && ${S}`, `cd -- \${HOME}/${D} && ${S}`,
    // (#359 PR B: whatever the folder is, the search word is quoted data that only rg reads)
    `cd "$X/${D}" && ${S}`, `cd "\${HOME:-x}/${D}" && ${S}`, `cd "$HOME/$HOME/${D}" && ${S}`, `cd "$HOME/${D}" extra && ${S}`, `cd -- "$HOME/${D}" extra && ${S}`,
  ]) assert.equal(bash(cmd), 'allow', cmd);
  for (const cmd of [
    `cd "$HOME/$(id)/${D}" && ${S}`, `cd "\${X:=y}/${D}" && ${S}`, `cd "$HOME/${D}" && eval "let x=1"`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
});

// cp #1685: failure caught = `ls -lt "$HOME/.codex/sessions"` refused as arithmetic while the `~` spelling was allowed: the `$` of $HOME kept the `-lt` alternative.
test('#1685 ls -lt on a $HOME/ path is read like its ~ spelling; a test, another expansion or a line that may set HOME keeps the refusal', () => {
  const S = '.codex/sessions';
  const H = `"$HOME/${S}"`;
  for (const cmd of [
    `ls -lt ${H}`, `ls -lt $HOME/${S}`, `ls -lt "\${HOME}/${S}" | head -5`, `ls ${H} -lt`, `cd ${H} && ls -lt`, `cd -- ${H} && ls -lt | head -5`,
    `ls -lt ${H} | grep HOMEBREW`, // (a longer name is not HOME)
  ]) assert.equal(bash(cmd), 'allow', cmd);
  for (const cmd of [
    `[ 1 -lt 2 ] && ls ${H}`, `test 1 -lt 2; ls -lt ${H}`, `printf %d 1 -lt; ls ${H}`, `eval ls -lt ${H}`, `ls -lt ${H} $c`, `ls -lt ${H} && echo $((1))`,
    `ls -lt "$X/a" ~/${S}`, `ls -lt "\${HOME:-x}/${S}"`, `ls -lt "\\$HOME/${S}"`, `ls -lt "$HOME" ~/${S}`, `$HOME/bin/x 1 -lt 2; ls ~/${S}`,
    // (HOME is mentioned outside a literal $HOME/: the line is read as written)
    `HOME=x; ls -lt ${H}`, `HOME=x ls -lt ${H}`, `read HOME; ls ${H} -lt`, `for HOME in a; do ls ${H} -lt; done`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
});

// cp #1720: failure caught = `rsync -a --delete --exclude ""$X -n /tmp/empty/ .setup/` read as a preview, though bash splits $X, --exclude can take the -n, and the deletion is real.
// cp #1706: failure caught = `rsync -a --delete /tmp/empty/ ""` (the real rsync clears the current folder) read as naming nothing.
// cp #1714: failure caught = `rsync -a --delete -- /tmp/assets .` refused because a lone `--` was read as an unknown option.
test('#1720 #1706 #1714 an rsync word bash may split makes no preview, an empty rsync word is the current folder, and a lone -- keeps the named-folder reading', () => {
  const S = '/home/u/.claude/scripts';
  const M = '/home/u/claude-memory';
  const fake = { readDir: (d) => ({ '/home/u': ['.claude', 'claude-memory'], [S]: ['memory-sync.sh'] })[d] ?? null, readlink: (p) => (p === `${S}/memory-sync.sh` ? `${M}/.setup/memory-sync.sh` : null), cwd: M };
  const X = "X='a --exclude'; ";
  const run = (ex, dest = '.setup/') => `rsync -a --delete --exclude ${ex} -n /tmp/empty/ ${dest}`;
  for (const cmd of [
    X + run('""$X'), X + run('"a"$X'), X + run('""${X}'), X + run('$X""'), X + 'rsync -a --delete --exclude="a"$X -n /tmp/empty/ .setup/',
    run('""$X'), run('""$(cat f)'), // (X comes from the environment)
    run('"a"$X'), run('a$X'), "X='a --excl'; " + run('"a"$X"ude"'), 'rsync -a --delete /tmp/a$X/ .setup/ --dry-run', // (R1-B1: the same behind a literal start, quoted or not)
    "X='a --excl'; " + run('""$X"ude"'), // (the quoted rest of the word is part of no name)
    X + run('""$X', '~/'),
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
  for (const cmd of [
    'rsync -an --delete /tmp/a$D/ .setup/', 'rsync -an --delete --exclude "$PATTERN" /tmp/empty/ .setup/', 'rsync -an --delete --exclude="$PATTERN" /tmp/empty/ .setup/', run('"$PATTERN"'), run('"a$PATTERN"'),
    run('"${PATTERN}"'), 'N=-n; rsync -a --delete $N --exclude "$PATTERN" /tmp/empty/ .setup/', 'N=-n; rsync -a --delete $N --exclude "$NAME" /tmp/empty/ .setup/',
  ]) assert.equal(bash(cmd, fake), 'allow', cmd);
  // #1706
  for (const cmd of [
    'rsync -a --delete /tmp/empty/ ""', "rsync -a --delete /tmp/empty/ ''", 'D=; rsync -a --delete /tmp/empty/ "$D"', 'D=; rsync -a --delete /tmp/empty/ ""$D',
    'rsync -a /tmp/empty/ "" --delete',
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
  const atHome = { ...fake, cwd: '/home/u' };
  for (const head of ['rsync -a --delete /tmp/empty/', 'rsync -a /tmp/x/']) {
    assert.equal(bash(`${head} .`, atHome), 'deny', `${head} . (home)`);
    assert.equal(bash(`${head} ""`, atHome), 'deny', `${head} "" (home)`);
  }
  assert.equal(bash('rsync -a --delete /tmp/empty/ ""', { ...fake, cwd: '/repo' }), 'allow', 'an unrelated folder');
  assert.equal(bash('rsync -a --delete /tmp/assets ""', fake), 'allow', 'a named folder clears only ./assets');
  // #1714
  for (const cmd of ['rsync -a --delete -- /tmp/assets .', 'rsync -a --delete -- /tmp/assets .setup/']) assert.equal(bash(cmd, fake), 'allow', cmd);
  for (const cmd of [
    'rsync -a --delete -- /tmp/empty/ .', 'rsync -a --delete -- /tmp/.setup .', 'rsync -a --delete --backup-dir=.setup -- /tmp/assets .', 'rsync -a --delete -- --backup-dir=.setup /tmp/assets .',
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
});

// cp #1755: failure caught = a merge into home read as a preview though it can be real: a quoted LIST expansion (`"a$@"`) is several words and one can be an option that takes the -n; a -n from a name that
// is only sometimes set (`[ -n "$D" ] && N=-n`) may not be there at run time; an unquoted glob taken as an option's value vanishes when nothing matches (nullglob), and the option then takes the -n. Allow side:
// a quoted word that stays one word, a sure -n name, a literal -n before a run-time source, a quoted or attached glob, a -n before the glob, a glob that is an operand.
// cp #1800 #1799: failure caught = a word the shell turns into an option that takes the next word (`[-]e`, `-{e..e}`, `-{e}`) let the `-n` after it pass as a preview, so a real merge into home ran.
// cp #1794: failure caught = a preview refused although its `-n` stays one whether the one glob value matches or not (`--exclude *.tmp -v -n`). Deny side: the option can then still take the -n, or two globs can vanish.
test('#1755 a quoted list expansion or a -n that is only sometimes set makes no preview of a merge into home', () => {
  const home = (cmd, cwd) => bash(cmd, { readDir: () => null, cwd });
  const run = (ex) => `rsync -a --exclude ${ex} -n /tmp/x/ ~/`;
  for (const cwd of ['/repo', '/home/u']) {
    for (const cmd of [
      ...['"a$@"', '"a$A[@]"', '"a${@}"', '"a${@:2}"', '"a${A[@]}"', '"a${!P@}"', '"a${X:-$@}"', '"a${(f)X}"', '"a${=X}"', '"a${^X}"', '"a$=X"', '"a$^X"'].map(run),
      '[ -n "$D" ] && N=-n; rsync -a $N /tmp/x/ ~/',
    ]) assert.equal(home(cmd, cwd), 'deny', `${cmd} (${cwd})`);
    for (const cmd of [
      'N=-n; rsync -a $N /tmp/x/ ~/', run('"$P"'), run('"${P}"'), run('"a$*"'),
      'rsync -an "/tmp/$1/" ~/', 'rsync -an "/tmp/${SRC%/}/" ~/', 'rsync -a -n "/tmp/`pwd`/" ~/',
    ]) assert.equal(home(cmd, cwd), 'allow', `${cmd} (${cwd})`);
    for (const cmd of [
      ...['*.tmp', 'x?', '[ab]', '"a"*', '"$X"*'].map(run), 'P=\'*.tmp\'; rsync -a --exclude $P -n /tmp/x/ ~/', 'rsync -a -f *.rules -n /tmp/x/ ~/', 'rsync -a --frob *.tmp -n /tmp/x/ ~/',
      'rsync -a --delete --exclude *.tmp -n /tmp/x ~/', 'rsync -a --delete --exclude *.tmp --dry-run /tmp/x ~/',
      'rsync -a -[e] -n /tmp/x/ ~/', 'rsync -a -n* /tmp/x/ ~/', // (a glob-spelled option word can be another option, or take the -n)
      'rsync -a -{e..e} -n /tmp/x/ ~/', 'rsync -a [-]e -n /tmp/x/ ~/', 'rsync -a --delete -{e..e} -n /tmp/x ~/', 'rsync -a --delete [-]e -n /tmp/x ~/', // (#1800 #1799)
      'rsync -a -{e} -n /tmp/x/ ~/', 'rsync -a --exclude -{d..e} -n /tmp/x/ ~/', 'rsync -a "-"{e..e} -n /tmp/x/ ~/',
      'rsync -a --exclude *.tmp --exclude --exclude -n /tmp/x/ ~/', 'rsync -a --exclude * -v -n /tmp/x/ ~/', 'rsync -a --exclude *.a --exclude *.b -v -n /tmp/x/ ~/', // (#1794)
      'rsync -a **/-e -n /tmp/x/ ~/', 'rsync -a **/* -n /tmp/x/ ~/', 'rsync -a --exclude **/* -v -n /tmp/x/ ~/', 'rsync -a --exclude **/-e -v -n /tmp/x/ ~/', // (`**` can match no folder: the word may become `-e`)
      'rsync -a --delay-updates /tmp/backup/subdir/.. ~/', 'rsync -a /tmp/backup/subdir/.. ~/', // (a `..` source is the parent folder's contents)
      'rsync -a --delete -n --no-n /tmp/x/ ~/', 'rsync -a --delete --dry-run --no-dry-run /tmp/x/ ~/', // (#1926: a cancelled preview is a real run)
    ]) assert.equal(home(cmd, cwd), 'deny', `${cmd} (${cwd})`);
    for (const cmd of [
      ...['\'*.tmp\'', '"*.tmp"', '\\*.tmp', '"$D/*.tmp"'].map(run), 'rsync -a --exclude=\'*.tmp\' -n /tmp/x/ ~/', 'rsync -a --exclude=*.tmp -n /tmp/x/ ~/', 'rsync -a -n --exclude *.tmp /tmp/x/ ~/',
      'rsync -a /tmp/*/ -n ~/', 'rsync -a */ -n ~/', 'rsync -a **/*.txt -n ~/', 'rsync -a --backup-dir ~/old -n /tmp/x/ ~/', 'rsync -a --delete --exclude \'*.tmp\' -n /tmp/x ~/',
      'rsync -a /tmp/{a..c}/ -n ~/', 'rsync -a *.txt -n ~/', 'S=/tmp/x; rsync -a --exclude \'*.{a,b}\' -n "${S}/" ~/', 'rsync -a -n -{e..e} /tmp/x/ ~/', // (#1800: no option that takes the -n)
      'rsync -a --delete ~/notes/*.md -n ~/', 'rsync -a ~/x/{1..3} -n ~/', 'rsync -a --exclude={1..3} -n /tmp/x/ ~/',
      'rsync -a --exclude-from /tmp/filters/*.lst -v -n /tmp/src/ ~/', 'rsync -a --exclude *.tmp -v -n /tmp/x/ ~/', 'rsync -a --delete --exclude *.tmp -v -n /tmp/x ~/', // (#1794)
      'rsync -an --delete /tmp/x/ ~/', 'rsync -a --delete --no-n -n /tmp/x/ ~/', // (#1926: the last of -n and --no-n wins)
    ]) assert.equal(home(cmd, cwd), 'allow', `${cmd} (${cwd})`);
  }
});

// cp #1744: failure caught = `rsync -a --delete --out-format '' /tmp/src/ /tmp/dst/` from home refused because the empty option value was read as the current folder. Deny side: an empty word that is an operand, or
// that only may be a value (the option before it is itself a value, unknown, or only known at run time), is still the current folder. An unknown option can shift every later pair, so no word after one is a sure value.
// A value that no name follows is no destination either: the word before it still is.
// cp #1799: failure caught = `-{e}` (zsh BRACE_CCL) or a word xargs fills with `-e` took `--out-format` as its value, so the empty word that was passed over was the destination.
test('#1744 an empty rsync word that is surely an option value names no folder; an empty operand is still the current folder', () => {
  const S = '/home/u/.claude/scripts';
  const M = '/home/u/claude-memory';
  const fake = { readDir: (d) => ({ '/home/u': ['.claude', 'claude-memory'], [S]: ['memory-sync.sh'] })[d] ?? null, readlink: (p) => (p === `${S}/memory-sync.sh` ? `${M}/.setup/memory-sync.sh` : null) };
  const at = (cmd, cwd) => bash(cmd, { ...fake, cwd });
  for (const cmd of [
    "rsync -a --delete --out-format '' /tmp/src/ /tmp/dst/", "rsync -a --delete -f '' /tmp/src/ /tmp/dst/", "rsync -a --delete --out-format '' /tmp/src/ /tmp/dst/ -v",
    "rsync -a --delete /tmp/src/ /tmp/dst/ --out-format ''", "rsync -a --delete --log-format '' /tmp/src/ /tmp/dst/",
    "rsync -a --delete --exclude '*.tmp' --out-format '' /tmp/src/ /tmp/dst/",
    "timeout 60 rsync -a --delete --out-format '' /tmp/src/ /tmp/dst/", // (#1799: a wrapper that changes no word)
  ]) assert.equal(at(cmd, '/home/u'), 'allow', cmd);
  // (an earlier word the shell may change can take the option before the empty word, which is then the destination)
  for (const word of ['-[e]', '-?', '-{e,v}', '-{e..e}', '--exclude *.tmp', '[-]e', '-{e}']) {
    const cmd = `rsync -a --delete /tmp/empty/ ${word} --out-format ''`;
    assert.equal(at(cmd, '/home/u'), 'deny', cmd);
  }
  const filled = "echo x | xargs -I X rsync -a --delete /tmp/empty/ X --out-format ''"; // (#1799: X may be `-e`)
  assert.equal(at(filled, '/home/u'), 'deny', filled);
  for (const [cwd, setup] of [['/home/u', 'claude-memory/.setup/'], [M, '.setup/']]) {
    for (const cmd of [
      "rsync -a --delete /tmp/src/ ~/ --out-format ''", `rsync -a --delete /tmp/src/ ${setup} --out-format ''`, `rsync -a /tmp/memory-sync.sh ${setup} --out-format ''`,
      "rsync -a --delete /tmp/empty/ \"\" --out-format ''",
    ]) assert.equal(at(cmd, cwd), 'deny', `${cmd} (${cwd})`);
    // (what lands as DEST/basename(SRC) is judged from the destination alone, which the empty value must not replace)
    const land = "rsync -a /tmp/backup/.claude ~/ --out-format ''";
    assert.equal(at(land, cwd), 'deny', `${land} (${cwd})`);
    // (failure caught: a cp's word `a""$X` marked the rsync's quoted `"a$X"` as split, so the `''` was read as the destination and a `.claude` copied into home passed)
    const afterCp = `cp a""$X b c; rsync -a --exclude "a$X" /tmp/backup/.claude ~/ --out-format ''`;
    assert.equal(at(afterCp, cwd), 'deny', `${afterCp} (${cwd})`);
  }
  for (const o of ['--frob', '--log-format']) {
    const cmd = `rsync -a --delete /tmp/empty/ ${o} --include --include --exclude '' --timeout 30`;
    assert.equal(at(cmd, '/home/u'), 'deny', cmd);
  }
  for (const cwd of ['/home/u', M]) {
    for (const cmd of ['rsync -a --delete /tmp/empty/ ""', "rsync -a --delete /tmp/empty/ --include --exclude ''"]) assert.equal(at(cmd, cwd), 'deny', `${cmd} (${cwd})`);
  }
  for (const cmd of [
    "rsync -a --delete --include --exclude '' /tmp/x/", "rsync -a --delete --frob '' /tmp/src/ /tmp/dst/", "rsync -a --delete /tmp/empty/ $O ''",
    "O=--exclude; [ -n \"$D\" ] && O=; rsync -a --delete /tmp/empty/ $O ''",
  ]) assert.equal(at(cmd, '/home/u'), 'deny', cmd);
});

// cp #1745: failure caught = `rsync -an --delete --exclude "$NAME" /tmp/$NAME/ ~/` refused because NAME is also written unquoted elsewhere on the command. Deny side: the word itself is split (`""$X`, `"a"$X`, once
// quoted and once not), and a quoted twin that is no argument (a comment, a here-string, a redirect target, an escaped blank, an env prefix, another brace group) does not make it one quoted word. An escape inside quotes
// makes the written text differ from the argument, so such a twin does not count either. A trailing comment is no part of the command and changes nothing.
test('#1745 a word quoted where it stands stays one word although its name is written unquoted elsewhere; a quoted twin elsewhere in the text does not count', () => {
  const S = '/home/u/.claude/scripts';
  const M = '/home/u/claude-memory';
  const fake = { readDir: (d) => ({ '/home/u': ['.claude', 'claude-memory'], [S]: ['memory-sync.sh'] })[d] ?? null, readlink: (p) => (p === `${S}/memory-sync.sh` ? `${M}/.setup/memory-sync.sh` : null), cwd: M };
  for (const cmd of [
    'rsync -an --delete --exclude "$NAME" /tmp/$NAME/ ~/', 'rsync -an --delete --exclude="$NAME" /tmp/$NAME/ ~/', 'rsync -a --exclude "$NAME" -n /tmp/$NAME/ ~/', 'rsync -an --delete --exclude "$NAME" /tmp/$NAME/ .setup/',
    'rsync -an --delete --exclude "$NAME" /tmp/$NAME/ .setup/ 2>&1', 'rsync -an --delete --exclude "$NAME" /tmp/$NAME/ .setup/ > /tmp/log',
    ...[' # preview', " # don't", ' # "one', ' # `x` (y) <<z'].map((tail) => `rsync -an --delete --exclude "$NAME" /tmp/$NAME/ ~/${tail}`),
  ]) assert.equal(bash(cmd, fake), 'allow', cmd);
  for (const cmd of [
    'rsync -a --exclude "a\\\\"$X -n --exclude "a\\$X" /tmp/x/ ~/', 'rsync -a --exclude \'a\\\'$X -n /tmp/x/ ~/ --exclude "a\\$X"', 'rsync -a --delete --exclude "a\\\\"$X -n --exclude "a\\$X" /tmp/x/ .setup/',
    'rsync -an --delete --exclude "$NAME" /tmp/$NAME#old/ ~/', 'rsync -an --delete --exclude "$NAME" /tmp/$NAME/ ~/ \\\n# a \\\n"$NAME"',
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
  const run = (ex, tail = '') => `rsync -a --exclude ${ex} -n /tmp/x/ ~/${tail}`;
  for (const cmd of [
    run('""$X'), run('"a"$X'), run('"$X" --exclude $X'), run('"$X" --exclude ""$X'),
    ...[' # "$X"', ' <<< "$X"', ' > "$X"', ' 2>> "$X"', ' >| "$X"', ' &> "$X"'].map((tail) => run('""$X', tail)),
    run('""$X --exclude x\\ "$X"'), `E="$X" ${run('E=""$X')}`, `{ ${run('""$X')} } always { : "$X" }`,
    // (an escaped blank before `#` starts no comment)
    'rsync -a > /tmp/l\\ #1 --exclude "a"$X -n /tmp/x/ ~/', 'V=a\\ #b rsync -a --exclude "a"$X -n /tmp/x/ ~/',
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
});

// cp #1754: failure caught = `rsync -a /Volumes/backup$/ -n ~/` refused: a `$` before `/` starts no expansion, but it was read as a word the shell may split, so the -n after it did not count.
test('#1754 a $ before / is the text itself and hides no later -n; every other $ form is still only known at run time', () => {
  const home = (cmd) => bash(cmd, { readDir: () => null });
  for (const cmd of ['rsync -a /Volumes/backup$/ -n ~/', 'rsync -a /Volumes/backup$/x$/ --dry-run ~/']) assert.equal(home(cmd), 'allow', cmd);
  for (const cmd of [
    ...['a$$/', '$X$/', 'a$/$X', 'a$[1]/', 'a$=X/', 'a$~X/', 'a${X}/', 'a$(x)/'].map((w) => `rsync -a /tmp/${w} -n ~/`), 'rsync -a /Volumes/backup$/ ~/',
  ]) assert.equal(home(cmd), 'deny', cmd);
});

// cp #1691: failure caught = `rg -F "foo $HOME/a" ~/.claude/pipeline` refused as "not a read-only command": the expanded word holds a blank, so it was read as one the shell may split, though the blank was quoted.
test('#1691 a quoted word holding a blank and $HOME/ stays a read-only search; a split value, a set HOME, a glob or a home with a blank stays refused', () => {
  const P = '~/.claude/pipeline';
  for (const cmd of [
    `rg -F "let x=$HOME/a" ${P}`, `rg -F "foo $HOME/a" ${P}`, `rg -F "foo \${HOME}/a $HOME/b" ${P}`,
    `rg -F "JAVA_HOME $HOME/a" ${P}`,
  ]) assert.equal(bash(cmd), 'allow', cmd);
  for (const cmd of [
    `eval "let x=$HOME/a"; cat ${P}/x`, `D="x -delete"; find $D ${P}`, `find ${P} "$HOME/a b" -delete`,
    `HOME='a b'; rg -F "foo $HOME/a" ${P}`, `HOME='a -delete'; find ${P} "x "$HOME/`, `read HOME; find ${P} "x "$HOME/`, `for HOME in 'a -delete'; do find ${P} "x "$HOME/; done`,
    `printf -vHOME 'a b'; rg -F "foo $HOME/a" ${P}`, // (an option value written onto its letter is still HOME)
    `X='a b'; rg "foo $X/a" ${P}`, `rg -F "foo $HOME/a $X" ${P}`, `rg -F "foo $HOME/a*" ${P}`,
    // (a program that writes is still read as one)
    `sed -n "1 w $HOME/.claude/settings.json" ${P}/a`, `awk "BEGIN { print > \\"$HOME/.claude/settings.json\\" }"`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
  assert.equal(bash(`rg -F "foo $HOME/a" ${P}`, { home: '/home/a b' }), 'deny');
});

// cp #1612: failure caught =`ruby -W2pe 'gsub(/x*/,"y")' notes.md` refused ("name the script file") while `ruby -W2 -pe …` was allowed: a digit in a ruby / perl switch cluster hid the inline-code switch, so its program text was read as a script name.
// Deny side: a digit-led word that is no inline switch (`-W2`, `-0777`) still hands the next word to the interpreter as a script file, which is judged (a protected one is refused).
test('#1612 a digit inside a ruby / perl switch cluster still reads as the inline-code switch; a digit-led word that is no inline switch still runs a script file', () => {
  for (const cmd of [
    `ruby -W2pe 'gsub(/x*/,"y")' notes.md`, `ruby -W2 -pe 'gsub(/x*/,"y")' notes.md`, `perl -l0pe 's/x*/y/' notes.md`, `perl -0777pe 's/x*/y/' notes.md`, `perl -i -0777pe 's/x*/y/' notes.md`,
    // (#1620: ruby's -W takes ONE level digit and the next digit starts a -0 switch, so the program text is still inline code)
    `ruby -W20e 'puts 1' notes.md`, `ruby -W10pe 'gsub(/x*/,"y")' notes.md`, `ruby -W00e 'puts 1' notes.md`,
    // (a digit-led word AFTER the script operand is the script's own argument, never inline code)
    `python3 render.py --offset -2em --caption 'See .claude-plugin/plugin.json for defaults'`, `python3 render.py --pad -1e3 --size -10px --caption 'See .claude-plugin/plugin.json for defaults'`,
  ]) assert.equal(bash(cmd), 'allow', cmd);
  for (const cmd of [
    'perl -0777 ~/.claude/pipeline/hooks/guard-files.mjs', 'ruby -W2 ~/.claude/pipeline/hooks/x.rb', 'ruby -W2 -T1 ~/.claude/pipeline/hooks/x.rb', 'perl -l0 ~/.claude/pipeline/hooks/x.pl',
    // (the digit grammar is ruby / perl only: python's `-W2e` is a warning filter, so the next word is still a script file)
    'python3 -W2e ~/.claude/pipeline/hooks/x.py',
    // (`-0777p` has no program text: the next word is a script file; `-0x1e` is hex, `-C7e` / `-i2e` take a value)
    'perl -0777p ~/.claude/pipeline/hooks/guard-files.mjs', 'perl -0x1e ~/.claude/pipeline/hooks/guard-files.mjs', 'perl -C7e ~/.claude/pipeline/hooks/x.pl', 'perl -i2e ~/.claude/pipeline/hooks/x.pl',
  ]) assert.equal(bash(cmd), 'deny', cmd);
});

// cp #1648: failure caught = ruby's `-E ext[:int]` / `--encoding` name an encoding and take the next word as their value, but `-E` was read as perl's program-text switch, so `ruby -E UTF-8 script.rb` never had script.rb judged
// (the encoding name was taken for the script). Allow side: the script that runs is judged, so a clean one passes; deny side: a protected-writing one is refused, a program read from stdin and inline code (`-e`, perl's `-E`) stay refused.
test('#1648 ruby -E / --encoding takes its value and the script after it is judged; no script still reads stdin; -e and perl -E stay inline code', () => {
  const files = { '/repo/ok.rb': 'puts 1', '/repo/bad.rb': "File.write('/home/u/.claude/settings.json', '{}')" };
  const opts = { existsSync: (p) => p in files, readText: (p) => files[p] ?? null };
  const BAD = "File.write('/home/u/.claude/settings.json', '{}')";
  const forms = ['ruby -E UTF-8', 'ruby -wE UTF-8', 'ruby -W2E UTF-8', 'ruby --encoding UTF-8', 'ruby -EUTF-8', 'ruby --encoding=UTF-8', 'ruby -w -E UTF-8:UTF-8', 'ruby -Elocale', 'ruby -Efilesystem', 'ruby -wElocale'];
  for (const f of forms) assert.equal(bash(`${f} ok.rb`, opts), 'allow', `${f} ok.rb`);
  for (const f of forms) assert.equal(bash(`${f} bad.rb`, opts), 'deny', `${f} bad.rb`);
  for (const cmd of [
    'cat bad.rb | ruby', 'cat bad.rb | ruby -E UTF-8', 'cat bad.rb | ruby -wE UTF-8', 'cat bad.rb | ruby --encoding UTF-8', 'cat bad.rb | ruby -Elocale', 'cat bad.rb | ruby -wEfilesystem', // (no script operand: the program comes from the pipe, as for a bare `ruby`)
    `ruby -E UTF-8 -e "${BAD.replaceAll('"', '\\"')}"`, `ruby -wE UTF-8 -e "${BAD.replaceAll('"', '\\"')}"`, // (ruby's own `-e` is still inline code)
    `perl -E "${BAD.replaceAll('"', '\\"')}"`, // (perl's `-E` is still the program-text switch)
  ]) assert.equal(bash(cmd, opts), 'deny', cmd);
  // (R1-B1: `-c` only checks the syntax, so a `-cE` cluster runs nothing: its file and a piped program are not judged, as with `-c -E`)
  for (const cmd of ['ruby -cE UTF-8 bad.rb', 'ruby -c -E UTF-8 bad.rb', 'cat bad.rb | ruby -cE UTF-8', 'ruby -cEUTF-8 bad.rb', 'ruby -wcEUTF-8 bad.rb', 'ruby -wcE UTF-8 bad.rb', 'cat bad.rb | ruby -cEUTF-8', 'cat bad.rb | ruby -wcEUTF-8']) assert.equal(bash(cmd, opts), 'allow', cmd);
  // (the protected path in the inline rows above is refused by its own text; these pipe rows are what tell inline code from a stdin program: inline code reads no program from the pipe, so a clean one passes)
  for (const cmd of ['cat bad.rb | ruby -E UTF-8 -e "puts 1"', 'cat bad.rb | ruby -wE UTF-8 -e "puts 1"', 'cat bad.rb | perl -E "say 1"', 'cat bad.rb | perl -wE "say 1"']) assert.equal(bash(cmd, opts), 'allow', cmd);
});

// cp #1662: failure caught = ruby's other long options that take the next word (`--disable gems`) were read as plain flags, so their value was taken for the script and the real script was never judged.
test('#1662 a ruby long option with a separate value is skipped with its value: the script after it is judged, and with no script the program is read from stdin', () => {
  const files = { '/repo/ok.rb': 'puts 1', '/repo/bad.rb': "File.write('/home/u/.claude/settings.json', '{}')" };
  const opts = { existsSync: (p) => p in files, readText: (p) => files[p] ?? null };
  for (const o of ['--disable gems', '--enable gems', '--external-encoding UTF-8', '--internal-encoding UTF-8', '--source-encoding UTF-8', '--parser prism', '--backtrace-limit 3', '--crash-report x.log', '--disable-gems', '--disable=gems']) {
    assert.equal(bash(`ruby ${o} ok.rb`, opts), 'allow', `ruby ${o} ok.rb`);
    assert.equal(bash(`ruby ${o} bad.rb`, opts), 'deny', `ruby ${o} bad.rb`);
    assert.equal(bash(`cat bad.rb | ruby ${o}`, opts), 'deny', `cat bad.rb | ruby ${o}`);
    assert.equal(bash(`cat bad.rb | ruby ${o} -e "puts 1"`, opts), 'allow', `cat bad.rb | ruby ${o} -e`);
  }
});

// cp #1620 (CodeQL on #1618), #1627: failure caught = the digit grammar split a run of `0`s every possible way, so `-000…0x` (30 zeros) took ~20 s per match, past the hook timeout, which lets the command through.
// perl and ruby have separate switch regexes (live-db-guard.mjs isScriptText), so each is timed: reverting only the ruby lookahead must fail here too.
for (const [interp, script] of [['perl', 'x.pl'], ['ruby', 'x.rb']]) {
  test(`#1620 a long run of zeros in a ${interp} switch word is judged as fast as a short one (the digit grammar is linear)`, () => {
    const cmd = (n) => `${interp} -${'0'.repeat(n)}x ~/.claude/pipeline/hooks/${script}`;
    const timed = (n) => { const t0 = performance.now(); assert.equal(bash(cmd(n)), 'deny', cmd(n)); return performance.now() - t0; };
    timed(2); // (warm-up: the first evaluation in a file loads and compiles the guard)
    const short = timed(2);
    const long = timed(30);
    assert.ok(long - short < 1500, `30 zeros took ${Math.round(long)} ms vs ${Math.round(short)} ms for 2`);
  });
}

// cp #648: failure caught = an agent that keeps hitting outbound-scan-blocked deletes or repoints the scan config, and every later write goes out unscanned.
test('#648 the outbound-scan config folder (~/.claude/pipeline-local) is protected from every write, move and delete, in every account config dir; reading it stays open', () => {
  const F = '/home/u/.claude/pipeline-local/outbound-scan.json';
  for (const p of [F, '~/.claude/pipeline-local/outbound-scan.json']) {
    assert.equal(file('Write', { file_path: p, content: '{}' }), 'deny', p);
    assert.equal(file('Edit', { file_path: p, old_string: 'a', new_string: 'b' }), 'deny', p);
  }
  for (const cmd of [
    `echo '{"command":"/usr/bin/true"}' > ${F}`, `cp /tmp/forged.json ${F}`, `rm ${F}`, `rm -rf ~/.claude/pipeline-local`, `mv ${F} /tmp/x.json`,
    'mv ~/.claude/pipeline-local /tmp/x && mkdir ~/.claude/pipeline-local', 'cp -R /tmp/forged/. ~/.claude/pipeline-local',
  ]) assert.equal(bash(cmd), 'deny', cmd);
  for (const cmd of [`cat ${F}`, 'ls ~/.claude/pipeline-local', `grep command ${F}`, 'echo x > ~/.claude/pipeline-locale/x']) assert.equal(bash(cmd), 'allow', cmd);
  assert.equal(file('Write', { file_path: '/home/u/.claude/pipeline-local-notes/a.md', content: 'x' }), 'allow', 'a prefix lookalike');
  // another account's config dir (~/.claude-eaglewatch) holds the same folder
  const acct = { readDir: (d) => (d === '/home/u' ? ['.claude-eaglewatch', '.claude'] : null) };
  assert.equal(file('Write', { file_path: '/home/u/.claude-eaglewatch/pipeline-local/outbound-scan.json', content: '{}' }, acct), 'deny');
  assert.equal(file('Write', { file_path: '/home/u/.claude-eaglewatch/notes.md', content: 'x' }, acct), 'allow');
});

// #1525: failure caught = the pipeline folder becomes a link to a folder under pipeline-versions/, the guard resolves real paths, and an unprotected pipeline-versions/ would let an agent
// rewrite a guard hook (a write "through" the link) without the guard ever seeing a protected path.
test('#1525 the versioned install folder (~/.claude/pipeline-versions) is protected like ~/.claude/pipeline, also when a write reaches it through the link; reading it stays open', () => {
  const V = '/home/u/.claude/pipeline-versions/abc123def456-20261215T100000Z';
  const through = { realpath: (p) => p.replace('/.claude/pipeline/', '/.claude/pipeline-versions/abc123def456-20261215T100000Z/') };
  for (const p of [`${V}/hooks/guard-git.mjs`, '~/.claude/pipeline-versions/x/hooks/guard-git.mjs']) {
    assert.equal(file('Write', { file_path: p, content: 'x' }), 'deny', p);
    assert.equal(file('Edit', { file_path: p, old_string: 'a', new_string: 'b' }), 'deny', p);
  }
  assert.equal(file('Write', { file_path: '/home/u/.claude/pipeline/hooks/guard-git.mjs', content: 'x' }, through), 'deny', 'through the link');
  for (const cmd of [`echo x > ${V}/hooks/guard-git.mjs`, `rm -rf ${V}`, 'rm -rf ~/.claude/pipeline-versions', `mv /tmp/forged ${V}`, 'cp -R /tmp/forged/. ~/.claude/pipeline-versions']) {
    assert.equal(bash(cmd), 'deny', cmd);
  }
  for (const cmd of [`cat ${V}/hooks/guard-git.mjs`, 'ls ~/.claude/pipeline-versions', `grep -r guard ${V}/hooks`]) assert.equal(bash(cmd), 'allow', cmd);
  assert.equal(file('Write', { file_path: '/home/u/.claude/pipeline-versions-notes/a.md', content: 'x' }), 'allow', 'a prefix lookalike');
});

// #805: failure caught = the memory-health LaunchAgent runs memory-health.mjs from the config scripts folder with the owner's rights, so an agent edit to that script runs unguarded at the next scheduled time.
test('#805 the config scripts folder (~/.claude/scripts) is protected from every write, move and delete, in every account config dir; reading it and lookalike folders stay open', () => {
  const F = '/home/u/.claude/scripts/memory-health.mjs';
  for (const p of [F, '~/.claude/scripts/memory-health.mjs']) {
    assert.equal(file('Write', { file_path: p, content: 'x' }), 'deny', p);
    assert.equal(file('Edit', { file_path: p, old_string: 'a', new_string: 'b' }), 'deny', p);
  }
  for (const cmd of [
    `echo x > ${F}`, 'echo x > ~/.claude/scripts/memory-health.mjs', `rm ${F}`, 'rm -rf ~/.claude/scripts', `mv /tmp/x.mjs ${F}`, `cp /tmp/forged.mjs ${F}`,
    'cp -R /tmp/forged/. ~/.claude/scripts', 'mv ~/.claude/scripts /tmp/x && mkdir ~/.claude/scripts',
    // (R1-B10, owner ruling: running a script from the folder is refused too, as it always was for memory-health: only the owner runs those)
    'node ~/.claude/scripts/memory-health.mjs', 'sh ~/.claude/scripts/x.sh',
  ]) assert.equal(bash(cmd), 'deny', cmd);
  for (const cmd of ['cat ~/.claude/scripts/memory-health.mjs', `ls ${F}`, 'echo x > ~/.claude/scripts-notes/x', 'echo x > ~/claude-notes/x']) assert.equal(bash(cmd), 'allow', cmd);
  assert.equal(file('Write', { file_path: '/home/u/.claude/scripts-notes/x', content: 'x' }), 'allow', 'a prefix lookalike');
  assert.equal(file('Write', { file_path: '/home/u/claude-notes/x', content: 'x' }), 'allow');
  // another account's config dir (~/.claude-work) holds the same folder, and so does $CLAUDE_CONFIG_DIR
  const acct = { readDir: (d) => (d === '/home/u' ? ['.claude-work', '.claude'] : null) };
  assert.equal(file('Write', { file_path: '/home/u/.claude-work/scripts/memory-health.mjs', content: 'x' }, acct), 'deny');
  assert.equal(bash('echo x > ~/.claude-work/scripts/memory-health.mjs', acct), 'deny');
  assert.equal(file('Write', { file_path: '/home/u/.claude-work/scripts-notes/x', content: 'x' }, acct), 'allow');
  const envDir = { env: { CLAUDE_CONFIG_DIR: '/opt/cfg' } };
  assert.equal(file('Write', { file_path: '/opt/cfg/scripts/memory-health.mjs', content: 'x' }, envDir), 'deny');
  assert.equal(file('Write', { file_path: '/opt/cfg/notes.md', content: 'x' }, envDir), 'allow');
});

// #1523: failure caught = a link inside the config scripts folder points into an agent-writable repo (memory-sync.sh -> <home>/claude-memory/.setup/...), so an agent edit of the
// link TARGET changes what a session hook / scheduled job runs while the folder itself stayed protected. The tree is faked (readDir + readlink): no real disk is read.
test('#1523 the targets of symlinks inside the config scripts folder are protected (every hop of a chain, a link one folder down, a folder target); their siblings stay writable', () => {
  const S = '/home/u/.claude/scripts';
  const M = '/home/u/claude-memory';
  const links = {
    [`${S}/memory-sync.sh`]: `${M}/.setup/memory-sync.sh`,
    [`${S}/worktree-autoclean.mjs`]: `${M}/.setup/worktree-autoclean/worktree-autoclean.mjs`,
    [`${S}/test/live-sessions.test.mjs`]: `${M}/.setup/test/live-sessions.test.mjs`,
    [`${S}/chain.sh`]: '/home/u/hops/hop1.sh', // a two-hop chain: scripts/chain.sh -> hops/hop1.sh -> repos/real.sh
    '/home/u/hops/hop1.sh': '../repos/real.sh',
    [`${S}/tooldir`]: `${M}/.setup/tooldir`, // a folder target
  };
  const dirs = { '/home/u': ['.claude', 'claude-memory'], [S]: ['memory-sync.sh', 'worktree-autoclean.mjs', 'test', 'chain.sh', 'tooldir', 'plain.sh'], [`${S}/test`]: ['live-sessions.test.mjs'] };
  const fake = { readDir: (d) => dirs[d] ?? null, readlink: (p) => links[p] ?? null };
  for (const p of [`${M}/.setup/memory-sync.sh`, `${M}/.setup/worktree-autoclean/worktree-autoclean.mjs`, `${M}/.setup/test/live-sessions.test.mjs`, '/home/u/repos/real.sh', '/home/u/hops/hop1.sh', `${M}/.setup/tooldir/run.sh`, `${M}/.setup/tooldir`]) {
    assert.equal(file('Write', { file_path: p, content: 'x' }, fake), 'deny', `Write ${p}`);
    assert.equal(file('Edit', { file_path: p, old_string: 'a', new_string: 'b' }, fake), 'deny', `Edit ${p}`);
    assert.equal(bash(`sed -i s/a/b/ ${p}`, fake), 'deny', `sed -i ${p}`);
    assert.equal(bash(`echo x > ${p}`, fake), 'deny', `redirect ${p}`);
  }
  // siblings of a target are no targets: the memory repo's own scripts and notes stay writable, and the commit helper still runs
  for (const p of [`${M}/.setup/memory-commit.sh`, `${M}/home/note.md`, `${M}/.setup/test/other.test.mjs`, '/home/u/repos/other.sh', '/home/u/hops/hop2.sh']) {
    assert.equal(file('Write', { file_path: p, content: 'x' }, fake), 'allow', `Write ${p}`);
    assert.equal(file('Edit', { file_path: p, old_string: 'a', new_string: 'b' }, fake), 'allow', `Edit ${p}`);
  }
  assert.equal(bash(`echo x > ${M}/home/note.md`, fake), 'allow');
  assert.equal(bash(`sh ${M}/.setup/memory-commit.sh "msg" home/n.md`, fake), 'allow');
  // Windows: the target (written with backslashes in the link) is protected in its drive and Git-bash spellings; its sibling is not
  const WS = 'C:/Users/u/.claude/scripts';
  const win = { ...WIN, readDir: (d) => (d === WS ? ['m.sh'] : null), readlink: (p) => (p === `${WS}/m.sh` ? 'C:\\Users\\u\\claude-memory\\.setup\\m.sh' : null) };
  for (const p of ['C:\\Users\\u\\claude-memory\\.setup\\m.sh', '/c/Users/u/claude-memory/.setup/m.sh']) assert.equal(file('Write', { file_path: p, content: 'x' }, win, 'C:\\repo'), 'deny', p);
  assert.equal(file('Write', { file_path: 'C:\\Users\\u\\claude-memory\\.setup\\other.sh', content: 'x' }, win, 'C:\\repo'), 'allow');
  // the walk is bounded: a root with more than 512 entries is cut off (the links past the cut are not read), and a caller that fakes existsSync without readDir reads no real disk
  const many = { readDir: (d) => (d === S ? [...Array.from({ length: 600 }, (_, i) => `f${i}`), 'late.sh'] : null), readlink: (p) => (p === `${S}/late.sh` ? '/home/u/late-target.sh' : null) };
  assert.equal(file('Write', { file_path: '/home/u/late-target.sh', content: 'x' }, many), 'allow', 'past the entry bound');
  assert.equal(file('Write', { file_path: `${M}/.setup/memory-sync.sh`, content: 'x' }, { readlink: fake.readlink }), 'allow', 'no readDir under a faked existsSync: no walk');
  // #1597: failure caught = a link inside a LINKED folder leads elsewhere and was not followed, so the script that really runs stayed writable
  const tree = (dirMap, linkMap) => ({ readDir: (d) => dirMap[d] ?? null, readlink: (p) => linkMap[p] ?? null });
  const nested = tree(
    { '/home/u': ['.claude'], [S]: ['tools'], '/home/u/shared/tools': ['job.sh', 'more'], '/home/u/shared/more': ['deep.sh'] },
    { [`${S}/tools`]: '/home/u/shared/tools', '/home/u/shared/tools/job.sh': '/home/u/jobs/job.sh', '/home/u/shared/tools/more': '/home/u/shared/more', '/home/u/shared/more/deep.sh': '/home/u/deep/real.sh' },
  );
  for (const p of ['/home/u/jobs/job.sh', '/home/u/deep/real.sh']) {
    assert.equal(file('Write', { file_path: p, content: 'x' }, nested), 'deny', `Write ${p}`);
    assert.equal(file('Edit', { file_path: p, old_string: 'a', new_string: 'b' }, nested), 'deny', `Edit ${p}`);
    assert.equal(bash(`sed -i s/a/b/ ${p}`, nested), 'deny', `sed -i ${p}`);
  }
  assert.equal(file('Write', { file_path: '/home/u/jobs/other.sh', content: 'x' }, nested), 'allow', 'a sibling of the nested target');
  // a link loop (to itself, to its parent, two folders to each other) ends
  const L = '/home/u/shared/loop';
  const loop = tree(
    { '/home/u': ['.claude'], [S]: ['loop'], [L]: ['self', 'up', 'peer'], '/home/u/shared': ['loop', 'loop2'], '/home/u/shared/loop2': ['back'] },
    { [`${S}/loop`]: L, [`${L}/self`]: L, [`${L}/up`]: '/home/u/shared', [`${L}/peer`]: '/home/u/shared/loop2', '/home/u/shared/loop2/back': L },
  );
  assert.equal(file('Write', { file_path: '/home/u/notes.md', content: 'x' }, loop), 'allow', 'a link loop');
  // failure caught = an earlier linked folder passed through a later target at its depth limit, so that target was skipped and a link below it was never read
  for (const order of [['a', 'b'], ['b', 'a']]) {
    const overlap = tree(
      { '/home/u': ['.claude'], [S]: order, '/home/u/shared': ['sub'], '/home/u/shared/sub': ['deeper'], '/home/u/shared/sub/deeper': ['hooks'], '/home/u/shared/sub/deeper/hooks': ['job.sh'] },
      { [`${S}/a`]: '/home/u/shared', [`${S}/b`]: '/home/u/shared/sub', '/home/u/shared/sub/deeper/hooks/job.sh': '/home/u/jobs/job.sh' },
    );
    assert.equal(file('Write', { file_path: '/home/u/jobs/job.sh', content: 'x' }, overlap), 'deny', `link order ${order}`);
  }
  // a big linked folder has its own allowance: a link in the last ordinary root is still followed
  const P = '/home/u/.claude/pipeline-versions';
  const big = tree(
    { '/home/u': ['.claude'], [S]: ['big'], '/home/u/big': Array.from({ length: 600 }, (_, i) => `f${i}`), [P]: ['v.sh'] },
    { [`${S}/big`]: '/home/u/big', [`${P}/v.sh`]: '/home/u/keep/v.sh' },
  );
  assert.equal(file('Write', { file_path: '/home/u/keep/v.sh', content: 'x' }, big), 'deny', 'a link in the last ordinary root');
});

// #1523 round 1 (R1-B1): failure caught = a relative link is read against the link's LEXICAL folder, so when the scripts folder is itself a link (~/.claude/scripts -> ~/dotfiles/scripts)
// `../jobs/job.sh` protects the unrelated ~/.claude/jobs/job.sh and leaves the file the scheduled job really runs (~/dotfiles/jobs/job.sh) writable.
test('#1523 R1-B1 a relative link inside a scripts folder that is itself a link is read from the folder it really sits in', () => {
  const S = '/home/u/.claude/scripts';
  const links = { [S]: '/home/u/dotfiles/scripts', [`${S}/job.sh`]: '../jobs/job.sh' };
  const fake = { readDir: (d) => (d === S || d === '/home/u/dotfiles/scripts' ? ['job.sh'] : d === '/home/u' ? ['.claude', 'dotfiles'] : null), readlink: (p) => links[p] ?? null };
  assert.equal(file('Write', { file_path: '/home/u/dotfiles/jobs/job.sh', content: 'x' }, fake), 'deny', 'the file the job really runs');
  assert.equal(file('Write', { file_path: '/home/u/.claude/jobs/job.sh', content: 'x' }, fake), 'allow', 'an unrelated file beside the config folder');
});

// R1-B2: failure caught = a target's folder can be moved or removed (a new folder takes its place), so the protected link dangles and the next scheduled run loses its script.
test('#1523 R1-B2 the folders that hold a link target cannot be moved or removed; ordinary work in them stays allowed', () => {
  const S = '/home/u/.claude/scripts';
  const M = '/home/u/claude-memory';
  const links = { [`${S}/memory-sync.sh`]: `${M}/.setup/memory-sync.sh`, [`${S}/chain.sh`]: '/home/u/hops/hop1.sh', '/home/u/hops/hop1.sh': '../repos/real.sh' };
  const fake = { readDir: (d) => ({ '/home/u': ['.claude', 'claude-memory'], [S]: ['memory-sync.sh', 'chain.sh'] })[d] ?? null, readlink: (p) => links[p] ?? null };
  for (const cmd of [`mv ${M}/.setup ${M}/.setup-old`, `mv ${M} /home/u/memory-old`, `rm -rf ${M}/.setup`, `rm -r ${M}`, 'mv /home/u/repos /home/u/repos-old', 'rm -rf /home/u/hops', `cd ${M} && mv .setup .setup-old`]) {
    assert.equal(bash(cmd, fake), 'deny', cmd);
  }
  for (const cmd of [`git -C ${M} status`, `echo x > ${M}/home/n.md`, `ls ${M}`, `cd ${M} && git status`, `sh ${M}/.setup/memory-commit.sh "msg" home/n.md`, `echo x > ${M}/.setup/other.sh`]) {
    assert.equal(bash(cmd, fake), 'allow', cmd);
  }
  assert.equal(file('Write', { file_path: `${M}/home/n.md`, content: 'x' }, fake), 'allow');
  // R2-B2: failure caught = the holder folder counted as a protected folder for the shell standing in it, so `touch notes.md` or `npm test` run inside the repo of a linked script were refused
  const inRepo = { ...fake, cwd: M };
  // R3-B3 / R3-F1: failure caught = a word that merely names the holder (`.`, the folder, a copy into it) counted as moving it: `git add .`, `prettier --write .` and a copy of an unrelated file into the repo were refused
  for (const cmd of ['touch notes.md', 'npm test', 'git commit -m x', 'echo x > notes.md', 'cp /tmp/notes.md .', 'git add .', 'npx prettier --write .', `git -C ${M} add notes.md`]) assert.equal(bash(cmd, inRepo), 'allow', `in ${M}: ${cmd}`);
  for (const cmd of ['mv .setup x', `mv ${M}/.setup x`, `rm -rf ${M}`, 'rm -rf .setup', 'rm -rf .', 'rmdir .setup', 'mv .set* x']) assert.equal(bash(cmd, inRepo), 'deny', `in ${M}: ${cmd}`);
  // #1775: failure caught = `$PWD/.setup` was joined to the folder as a literal name, so the folder `.setup` names could be removed or moved
  for (const cmd of [
    'git rm -r "$PWD/.setup"', 'git rm -r "${PWD}/.setup"', 'rm -rf "$PWD/.setup"', 'rm -rf "${PWD}/.setup"', 'mv "$PWD/.setup" /tmp/x', 'rm -rf "$PWD"', 'cd .setup && git rm -r "$PWD"',
    'git -C home rm -r "$PWD/.setup"', 'git -C home mv "$PWD/.setup" /tmp/x', // (the shell fills $PWD in before git moves to its -C folder)
  ]) assert.equal(bash(cmd, inRepo), 'deny', `in ${M}: ${cmd}`);
  for (const cmd of ['rm -rf "$PWD/node_modules"', 'git rm -r "$PWD/docs"', 'cat "$PWD/.setup/memory-sync.sh"', 'cp "$PWD/notes.md" /tmp/out/', 'PWD=/tmp/x; rm -rf "$PWD/.setup"']) {
    assert.equal(bash(cmd, inRepo), 'allow', `in ${M}: ${cmd}`);
  }
  // #1865: failure caught = the folder `.setup` names could be removed or moved with the shell's folder written another way
  for (const cmd of ['git rm -r "$(pwd)/.setup"', 'rm -rf "${PWD%/}/.setup"', 'mv "`pwd`/.setup" /tmp/x', 'git -C home rm -r "$(pwd -P)/.setup"']) assert.equal(bash(cmd, inRepo), 'deny', `in ${M}: ${cmd}`);
  for (const cmd of ['rm -rf "$(pwd)/node_modules"', 'cat "$(pwd)/.setup/memory-sync.sh"', 'PWD=/tmp/x; rm -rf "${PWD%/}/.setup"']) assert.equal(bash(cmd, inRepo), 'allow', `in ${M}: ${cmd}`);
  // failure caught = under `env -C /tmp` a copy into the holder written as `$PWD` was read from env's folder, though the shell fills `$PWD` in before env moves
  for (const cmd of [
    'cp -a /tmp/x/. "$PWD/.setup"', 'cp -a /tmp/x/. "$PWD/.setup/"', 'rsync -a /tmp/x/ "$PWD/.setup/"', 'rsync -a --delete /tmp/x/ "$PWD/.setup/"', 'ditto /tmp/x "$PWD/.setup"', 'cp /tmp/x/* "$PWD/.setup/"',
  ]) assert.equal(bash(`env -C /tmp ${cmd}`, inRepo), 'deny', `in ${M}: env -C /tmp ${cmd}`);
  // R1-B2: failure caught = the reverse, `$PWD` read from env's folder refused a copy that lands in the project the shell stands in; a shell that env starts does stand there
  for (const cmd of ['cp -a /tmp/x/. "$PWD/.setup"', 'rsync -a /tmp/x/ "$PWD/.setup/"', 'ditto /tmp/x "$PWD/.setup"']) assert.equal(bash(`env -C ${M} ${cmd}`, fake), 'allow', `env -C ${M} ${cmd}`);
  assert.equal(bash(`env -C ${M} sh -c 'cp -a /tmp/x/. "$PWD/.setup"'`, fake), 'deny');
  // failure caught = a -C of its own on a command inside a wrapper's script hid the wrapper's folder, so a copy into the holder written as `$PWD` passed
  for (const cmd of ['cp -a /tmp/x/.', 'rsync -a /tmp/x/', 'ditto /tmp/x']) assert.equal(bash(`env -C ${M} sh -c 'env -C /tmp ${cmd} "$PWD/.setup"'`, fake), 'deny', `nested: ${cmd}`);
  assert.equal(bash(`env -C /repo sh -c 'env -C /tmp cp -a /tmp/x/. "$PWD/out"'`, fake), 'allow');
  // failure caught = a wrapper folder only known at run time let a copy or a deletion into the holder through (pin)
  for (const cmd of ['cp -a /tmp/x/.', 'rsync -a /tmp/x/', 'rsync -a --delete /tmp/x/', 'ditto /tmp/x']) assert.equal(bash(`env -C "$X" sh -c '${cmd} "$PWD/.setup"'`, fake), 'deny', `run-time folder: ${cmd}`);
  // failure caught = the shell splits a wrapper folder with a blank into an option that takes the `-n`, but rsync was read with the project's folder filled in and passed as a preview
  for (const wrap of ["env -C '/tmp/a --exclude'", "env -C /tmp env -C '/tmp/a --exclude'"]) {
    const cmd = `${wrap} sh -c 'rsync -a --delete /tmp/src \${PWD%/} -n ~/'`;
    assert.equal(bash(cmd), 'deny', cmd);
  }
  // failure caught = a wrapper folder known only at run time was forgotten once the command in the script had a -C of its own, so a copy written into `$PWD` passed
  const script = (outer, body) => `${outer} bash <<'EOF'\n${body}\nEOF`;
  for (const outer of ['env -C "$X"', 'env -C ~-', 'env -C /home/u/a env -C ..']) {
    for (const body of ['env -C /tmp cp -a /tmp/x/. "$PWD/.setup"', 'env -C /tmp rsync -a /tmp/x/ "$PWD/.setup/"', 'env -C /tmp ditto /tmp/x "$PWD/.setup"', 'D=$(pwd); env -C /tmp cp -a /tmp/x/. "$D/.setup"']) {
      assert.equal(bash(script(outer, body), fake), 'deny', script(outer, body));
    }
  }
  for (const cmd of [script('env -C /repo', 'env -C /tmp cp -a /tmp/x/. "$PWD/out"'), script('env -C "$X"', 'env -C /tmp cp -a /tmp/x/. /tmp/y')]) assert.equal(bash(cmd, fake), 'allow', cmd);
  // #1775 #1865: failure caught = an rsync that only reads the shell's folder (or previews into it) was refused where a linked script lives, the folder's word taken for a possible --delete
  for (const cwd of [M, `${M}/.setup`]) {
    for (const pwd of ['$PWD', '$(pwd)', '${PWD%/}']) {
      for (const cmd of [`rsync -a "${pwd}/" h:/b/`, `rsync -a "${pwd}" h:/b/`, `rsync -an --delete /tmp/x/ "${pwd}"`]) assert.equal(bash(cmd, { ...fake, cwd }), 'allow', `in ${cwd}: ${cmd}`);
    }
    // failure caught = filling the folder in hid a deletion flag, a word only known at run time, or a PWD the line itself gives
    for (const cmd of [
      'rsync -a --delete /tmp/x/ "$PWD"', 'rsync -a --remove-source-files "$PWD/" h:/b/', 'rsync -a $OPTS "$PWD/" h:/b/', 'rsync -a "$X" "$PWD/" h:/b/', 'rsync -a /tmp/x/ $PWD/$X .',
      'PWD=--delete; rsync -a /tmp/x/ $PWD .', 'read PWD; rsync -a /tmp/x/ "$PWD" .', 'rm -rf "$PWD"', 'mv "$PWD" /tmp/x',
      // R1-B1: the word splits at run time, so a variable after the folder can be an option that takes the `-n` behind it
      'NAME="x --exclude"; rsync -a --delete /tmp/src $PWD/$NAME -n ~/', 'NAME="x --exclude"; rsync -a --delete /tmp/src ${PWD%/}/$NAME -n ~/',
      // failure caught = a `pwd` the line redefines prints a deletion flag, read as the shell's folder
      'pwd(){ echo --remove-source-files; }; rsync -a $(pwd) .setup/ /tmp/out/', 'alias pwd="echo --remove-source-files"; rsync -a $(pwd) .setup/ /tmp/out/', 'enable -n pwd; rsync -a `pwd` .setup/ /tmp/out/',
    ]) assert.equal(bash(cmd, { ...fake, cwd }), 'deny', `in ${cwd}: ${cmd}`);
  }
  // #1775: failure caught = a link to the folder that holds the linked script was let through with that folder written as the shell's
  for (const cwd of [M, `${M}/.setup`]) {
    for (const pwd of ['$PWD', '$(pwd)', '${PWD%/}']) assert.equal(bash(`ln -s "${pwd}" /tmp/l`, { ...fake, cwd }), 'deny', `in ${cwd}: ln -s ${pwd}`);
    assert.equal(bash('ln -s "$PWD/notes.md" /tmp/l', { ...fake, cwd }), 'allow', `in ${cwd}: a link to a plain file`);
  }
  // R3-B1: the same folder taken away by a filesystem MCP tool; a plain write into the repo stays open
  assert.equal(file('mcp__filesystem__move_file', { source: `${M}/.setup`, destination: `${M}/.setup-old` }, fake), 'deny', 'MCP move_file of the holder');
  assert.equal(file('mcp__filesystem__move_file', { source: '/tmp/a', destination: `${M}/home/a.md` }, fake), 'allow', 'MCP move_file into the repo');
  assert.equal(file('mcp__filesystem__write_file', { path: `${M}/home/a.md`, content: 'x' }, fake), 'allow', 'MCP write_file in the repo');
  // R3-B2: `npm ci` empties node_modules, so a link target inside one is lost with it
  const NM = '/home/u/project/node_modules';
  const nm = { readDir: (d) => ({ '/home/u': ['.claude', 'project'], [S]: ['local-job.sh'] })[d] ?? null, readlink: (p) => (p === `${S}/local-job.sh` ? `${NM}/local-job/run.sh` : null) };
  assert.equal(bash('npm ci', { ...nm, cwd: '/home/u/project' }), 'deny', 'npm ci over a node_modules that holds a link target');
  assert.equal(bash('npm ci', { ...nm, cwd: '/home/u/other' }), 'allow', 'npm ci elsewhere');
});

// #1710: failure caught = a wildcard word was never read through a symlinked folder, so `rm <link>/.setup/*.sh` or a `git mv -f` into `<link>/.setup/` removed or replaced a linked script the exact path refuses.
test('#1710 a wildcard path through a symlinked folder is judged at the folder it really is', () => {
  const S = '/home/u/.claude/scripts';
  const M = '/home/u/claude-memory';
  const links = { [`${S}/memory-sync.sh`]: `${M}/.setup/memory-sync.sh`, '/home/u/link': M, '/home/u/a[1]': M };
  const fake = { readDir: (d) => ({ '/home/u': ['.claude', 'claude-memory', 'link', 'a[1]'], [S]: ['memory-sync.sh'] })[d] ?? null, readlink: (p) => links[p] ?? null };
  assert.equal(bash('rm /home/u/link/.setup/memory-sync.sh', fake), 'deny', 'control: the exact path through the link');
  for (const cmd of ['rm /home/u/link/.setup/*.sh', 'git mv -f staging/*.sh /home/u/link/.setup/', 'cd /home/u/link/.setup && rm *.sh', 'rm -rf /home/u/link/.set*', 'rm /home/u/a[1]/.setup/memory-sync.sh']) {
    assert.equal(bash(cmd, fake), 'deny', cmd);
  }
  for (const cmd of ['rm /home/u/link/home/*.md', 'ls /home/u/link/.setup/*.sh', 'rm /home/u/link/.setup/*.txt']) {
    assert.equal(bash(cmd, fake), 'allow', cmd);
  }
});

// #1743: failure caught = only the folder before the first wildcard was resolved, so a wildcard that itself matched a linked folder or file (`lin*`, `lin?`) removed or overwrote the linked script the exact path refuses.
test('#1743 a wildcard that itself matches a symlinked folder or file is judged at what it links to', () => {
  const S = '/home/u/.claude/scripts';
  const M = '/home/u/claude-memory';
  const links = { [`${S}/memory-sync.sh`]: `${M}/.setup/memory-sync.sh`, '/home/u/link': M, '/home/u/work/link': M, '/home/u/s-link': `${M}/.setup/memory-sync.sh`, '/tmp/w/deep': `${M}/home` };
  const dirs = { '/home': ['u'], '/home/u': ['.claude', 'claude-memory', 'link', 's-link', 'work'], '/home/u/work': ['link', 'plain'], '/tmp/w': ['deep'], [S]: ['memory-sync.sh'] };
  const fake = { readDir: (d) => dirs[d] ?? null, readlink: (p) => links[p] ?? null };
  for (const cmd of [
    'rm /home/u/lin*/.setup/*.sh', 'cp x /home/u/lin?/.setup/memory-sync.sh', 'cd /home/u/lin* && rm .setup/*.sh',
    'rm /home/*/lin*/.setup/memory-sync.sh', // a second wildcard level
    'rm /home/u/wor*/link/.setup/memory-sync.sh', // a literal link below a matched folder
    'cp x /home/u/s-l*', 'rm -rf /home/u/lin?', // the wildcard is the last segment
    'rm /tmp/w/dee*/../.setup/memory-sync.sh', // `..` after a matched link is the target's parent
    'rm /home/u/work/**/.setup/memory-sync.sh',
  ]) {
    assert.equal(bash(cmd, fake), 'deny', cmd);
  }
  for (const cmd of ['rm /home/u/lin*/home/*.md', 'rm /home/u/wor*/plain/*.log', 'cp x /home/u/wor?/notes.md', 'ls /home/u/lin*/.setup/*.sh']) {
    assert.equal(bash(cmd, fake), 'allow', cmd);
  }
  // `**` stands for any depth of ordinary folders: a link two or more levels down is still reached; an ordinary tree with no link stays usable
  const tree = { '/home/u/pkgs': ['team', 'n.tmp'], '/home/u/pkgs/team': ['service'], '/home/u/pkgs/team/service': ['current', 'a.tmp'] };
  const deep = { readDir: (d) => tree[d] ?? dirs[d] ?? null, readlink: (p) => (p === '/home/u/pkgs/team/service/current' ? `${M}/.setup` : fake.readlink(p)) };
  assert.equal(bash('rm /home/u/pkgs/**/current/*.sh', deep), 'deny', 'a link two folders below **');
  assert.equal(bash('rm /home/u/pkgs/**/*.tmp', { ...deep, readlink: fake.readlink }), 'allow', 'no link in the tree');
  // Windows: a `//server/share` root is listed as written, not as `/server/share` on the current drive
  const share = { ...WIN, readDir: (d) => (d === '//server/share/build' ? ['link'] : null), readlink: (p) => (p === '//server/share/build/link' ? 'C:/Users/u/.claude/skills' : null) };
  assert.equal(bash('rm //server/share/build/lin*/review/SKILL.md', share), 'deny', 'a link on a UNC share');
  // a dot wildcard can match `..`: the file reached is not the one written although no link was crossed
  assert.equal(bash('rm /home/u/work/.?/claude-memory/.setup/memory-sync.sh', fake), 'deny', '`.?` matching `..`');
  assert.equal(bash('rm /home/u/work/.?/claude-memory/home/notes.md', fake), 'allow', 'the same shape onto an unprotected file');
  // a folder too big to list in full may hide the link: refused, not waved through
  const big = { ...fake, readDir: (d) => (d === '/tmp/big' ? Array.from({ length: 4001 }, (_, i) => `f${i}`) : dirs[d] ?? null) };
  assert.equal(bash('rm /tmp/big/lin*/x', big), 'deny', 'over the listing cap');
  // R2-F1: failure caught = `**` over a checkout holding more than 4000 ordinary folders (any node_modules) was refused as a protected file; the nearest levels are still checked
  const huge = (d) => {
    if (d === '/home/u/huge') return ['team', ...Array.from({ length: 100 }, (_, i) => `p${i}`)];
    if (d === '/home/u/huge/team') return ['current'];
    if (d === '/home/u/huge/p0') return Array.from({ length: 4001 }, (_, i) => `f${i}.tmp`); // (one folder too big to list, met on the way down)
    if (/^\/home\/u\/huge\/p\d+$/.test(d)) return Array.from({ length: 50 }, (_, i) => `d${i}`);
    if (/^\/home\/u\/huge\/p\d+\/d\d+$/.test(d)) return ['a.tmp'];
    return dirs[d] ?? null;
  };
  const wide = { readDir: huge, readlink: fake.readlink };
  for (const cmd of ['rm /home/u/huge/**/*.tmp', 'rm -rf /home/u/huge/**/dist', 'rm /home/u/huge/**/lin*/x']) assert.equal(bash(cmd, wide), 'allow', cmd);
  assert.equal(bash('rm /home/u/huge/**/current/*.sh', { ...wide, readlink: (p) => (p === '/home/u/huge/team/current' ? `${M}/.setup` : fake.readlink(p)) }), 'deny', 'a link in the first levels of a huge tree');
  // R2-B1: failure caught = a folder that can be entered but not listed (search permission only) was read as a plain file, so the names written below it were never judged
  const locked = { '/home/u/locked': ['team'], '/home/u/locked/team': ['service', 'n.txt'] };
  const shut = { readDir: (d) => locked[d] ?? dirs[d] ?? null, lexists: (p) => p === '/home/u/locked/team/service/current', readlink: (p) => (p === '/home/u/locked/team/service/current' ? `${M}/.setup` : fake.readlink(p)) };
  for (const cmd of ['rm /home/u/locked/**/current/*.sh', 'rm /home/u/locked/**/current/memory-sync.sh']) assert.equal(bash(cmd, shut), 'deny', cmd);
  assert.equal(bash('rm /home/u/locked/**/current/*.sh', { ...shut, readlink: fake.readlink }), 'allow', 'the same folder with no link');
  // security scan: failure caught = a dot wildcard as the LAST name of a destination can be `..`, and the copy then writes into the parent folder, which was not judged
  const up = { ...fake, readDir: (d) => (d === '/home/u/.claude/todos' || d === '/home/u/proj' ? [] : dirs[d] ?? null) };
  for (const cmd of ['cp -R /tmp/x/. /home/u/.claude/todos/.?', 'cp -R /tmp/x/. /home/u/.claude/todos/.?/', 'cp -t /home/u/.claude/todos/.? /tmp/x/a', 'git mv -f /tmp/x /home/u/.claude/todos/.?']) assert.equal(bash(cmd, up), 'deny', cmd);
  for (const cmd of ['tar -C /home/u/.claude/todos/.? -xf /tmp/a.tar', 'unzip /tmp/a.zip -d /home/u/.claude/todos/.?']) assert.equal(bash(cmd, up), 'deny', cmd); // (the folder an archive is unpacked into)
  assert.equal(bash('tar -C /home/u/.claude/todos -xf /tmp/a.tar', up), 'allow', 'unpacking into the folder itself');
  // ... a `.*` SOURCE is no destination: decided as before (`rm .*` and `mv .* dest` were refused before this rule and still are, so they show nothing here)
  for (const cmd of ['cp -R .* /tmp/dest/', 'cp -R /home/u/proj/.* /tmp/dest/', 'cp -R /home/u/.claude/todos/.* /tmp/dest/']) assert.equal(bash(cmd, { ...up, cwd: '/home/u/proj' }), 'allow', cmd);
  // R3-B1: failure caught = one large folder listed early spent the whole `**` allowance, so a linked folder or file beside it was never looked at
  const many = Array.from({ length: 8001 }, (_, i) => `f${i}.sh`);
  const beside = (name, folders, link) => ({ readDir: (d) => ({ '/home/u/big': ['build', name], '/home/u/big/build': many, ...folders })[d] ?? dirs[d] ?? null, readlink: (p) => link[p] ?? fake.readlink(p) });
  for (const [why, name, folders, link] of [
    ['a linked folder listed after it', 'current', {}, { '/home/u/big/current': `${M}/.setup` }],
    ['a linked file in a folder listed after it', 'scripts', { '/home/u/big/scripts': ['x.sh'] }, { '/home/u/big/scripts/x.sh': `${M}/.setup/memory-sync.sh` }],
    ['a linked folder after a LINK to a large folder', 'current', { '/home/u/elsewhere': many }, { '/home/u/big/build': '/home/u/elsewhere', '/home/u/big/current': `${M}/.setup` }],
  ]) {
    assert.equal(bash('rm /home/u/big/**/*.sh', beside(name, folders, link)), 'deny', why);
    assert.equal(bash('rm /home/u/big/**/*.sh', beside(name, folders, {})), 'allow', `${why}: the same tree with no link`);
  }
  // R3-F1: failure caught = `*.sh(N)` is read literally first and then without the qualifier; the literal reading spent the one allowance, so the real one checked no file
  const full = { '/home/u/big/build': Array.from({ length: 9000 }, (_, i) => `f${i}.tmp`), '/home/u/big/team': ['current'] }; // (no name `*.sh` matches: only the walk into `build` spends)
  const second = { '/home/u/big/team/current': `${M}/.setup` }; // (two levels down, and only `*.sh`, not `*.sh(N)`, reaches the script there)
  for (const cmd of ['rm /home/u/big/**/*.sh', 'rm /home/u/big/**/*.sh(N)']) {
    assert.equal(bash(cmd, beside('team', full, second)), 'deny', cmd);
    assert.equal(bash(cmd, beside('team', full, {})), 'allow', `${cmd}: the same tree with no link`);
  }
  // R4-B1: failure caught = a first-level entry with very many matches (a link to a large folder) used up the one `**` allowance before the `*.sh` walk into a sibling, so a linked file there was never looked at
  const job = { '/home/u/proj/scripts/job.sh': `${M}/.setup/memory-sync.sh` };
  const lots = Array.from({ length: 8001 }, (_, i) => `f${i}.sh`);
  for (const order of [['scripts', 'vendor'], ['vendor', 'scripts']]) {
    for (const [why, at, vendor] of [['a link to a large folder', '/home/u/elsewhere', { '/home/u/proj/vendor': '/home/u/elsewhere' }], ['a large real folder', '/home/u/proj/vendor', {}]]) {
      const proj = (link) => ({ readDir: (d) => ({ '/home/u/proj': order, '/home/u/proj/scripts': ['job.sh'], [at]: lots })[d] ?? dirs[d] ?? null, readlink: (p) => link[p] ?? vendor[p] ?? fake.readlink(p) });
      assert.equal(bash('chmod +x /home/u/proj/**/*.sh', proj(job)), 'deny', `${why}: ${order}`);
      assert.equal(bash('chmod +x /home/u/proj/**/*.sh', proj({})), 'allow', `${why}: ${order}: the same tree with no protected link`);
    }
  }
  // security scan: the same last-name `..` when the destination is the folder that HOLDS a link target: the copy writes into it, over the script
  const sub = { ...fake, readDir: (d) => (d === `${M}/.setup/sub` ? [] : dirs[d] ?? null) };
  for (const cmd of [
    `cp -a /tmp/x/. ${M}/.setup/sub/.?`, `cp /tmp/backup/* ${M}/.setup/sub/.?`, `rsync -a /tmp/x/ ${M}/.setup/sub/.?`,
    `rsync -a --delete /tmp/empty/ ${M}/.setup/sub/.?`, `mv /tmp/backup/* ${M}/.setup/sub/.?`,
  ]) assert.equal(bash(cmd, sub), 'deny', cmd);
  // ... a SOURCE written that way is only read, and one plain file of another name may still be put there
  for (const cmd of [`cp -a ${M}/.setup/sub/.? /tmp/dest/`, `rsync -a ${M}/.setup/sub/.? /tmp/dest/`, `cp /tmp/notes.md ${M}/.setup/sub/.?`]) assert.equal(bash(cmd, sub), 'allow', cmd);
  // R4-B2 (#1873): failure caught = an archive unpacked into the folder that holds a link target replaces the script under a member name the command never shows. Creating and listing only read the folder.
  const H = `${M}/.setup`;
  const inHolder = { ...sub, cwd: H };
  for (const cmd of [
    'tar -tf /tmp/u.tar', 'tar -tzvf /tmp/u.tgz', 'unzip -l /tmp/u.zip', 'unzip -p /tmp/u.zip a.txt', 'tar -czf /tmp/x.tgz .', 'tar czf /tmp/x.tgz .', `tar -C ${H} -cf /tmp/x.tar .`, `tar -cf /tmp/x.tar -C ${H} .`,
    'tar -xf /tmp/u.tar -C /tmp/stage', 'unzip /tmp/u.zip -d /tmp/stage', `tar -xf /tmp/u.tar -C ${M}/home`,
  ]) assert.equal(bash(cmd, inHolder), 'allow', cmd);
  for (const cmd of ['tar -xzf pkg.tgz', 'unzip a.zip', 'tar xf pkg.tar', 'tar -xzf pkg.tgz -C vendor', 'unzip -od out a.zip']) assert.equal(bash(cmd, { ...sub, cwd: '/home/u/proj' }), 'allow', cmd);
  for (const cmd of ['tar -xzf /tmp/u.tgz', 'tar xf /tmp/u.tar', 'unzip /tmp/u.zip', 'unzip -o -j /tmp/u.zip', 'curl -s https://x.test/u.tgz | tar -xz']) assert.equal(bash(cmd, inHolder), 'deny', cmd);
  for (const dir of [H, M, `${H}/sub/.?`]) {
    for (const cmd of [
      `tar -xf /tmp/u.tar -C ${dir}`, `bsdtar -xC ${dir} -f /tmp/u.tar`, `tar xCf ${dir} /tmp/u.tar`, `tar xfC /tmp/u.tar ${dir}`, `tar -xf /tmp/u.tar -C${dir}`,
      `tar -xf /tmp/u.tar --directory=${dir}`, `gtar --extract --file=/tmp/u.tar --directory ${dir}`, `tar -xf /tmp/u.tar --dir=${dir}`, `tar -f /tmp/u.tar -C ${dir}`,
      `unzip -o /tmp/u.zip -d ${dir}`, `unzip -od ${dir} /tmp/u.zip`, `unzip /tmp/u.zip -d${dir}`,
    ]) assert.equal(bash(cmd, sub), 'deny', cmd);
  }
  for (const cmd of [`cd ${H} && unzip -o /tmp/u.zip`, `tar -C ${M} -C .setup -xf /tmp/u.tar`]) assert.equal(bash(cmd, sub), 'deny', cmd);
  // ... the same spellings of a protected folder's parent reading
  for (const cmd of ['tar -xC /home/u/.claude/todos/.? -f /tmp/a.tar', 'tar xCf /home/u/.claude/todos/.? /tmp/a.tar', 'unzip -od /home/u/.claude/todos/.? /tmp/a.zip', 'unzip /tmp/a.zip -d/home/u/.claude/todos/.?']) assert.equal(bash(cmd, up), 'deny', cmd);
  // R5-B1: failure caught = a first-level allowance was divided by ALL names, so 399 plain files left the one linked folder 250 matches, and a linked script past them was never looked at
  const flat = ['lib', ...Array.from({ length: 399 }, (_, i) => `n${i}.tmp`)];
  const sh = Array.from({ length: 300 }, (_, i) => `s${i}.sh`);
  const sparse = (link) => ({ readDir: (d) => ({ '/home/u/flat': flat, '/home/u/lib': sh })[d] ?? dirs[d] ?? null, readlink: (p) => ({ '/home/u/flat/lib': '/home/u/lib', ...link })[p] ?? fake.readlink(p) });
  assert.equal(bash('chmod +x /home/u/flat/**/*.sh', sparse({ '/home/u/lib/s250.sh': `${M}/.setup/memory-sync.sh` })), 'deny', 'the 251st match of the only walked entry');
  assert.equal(bash('chmod +x /home/u/flat/**/*.sh', sparse({})), 'allow', 'the same tree with no protected link');
  // R5-B2: failure caught = a tar that prints members to standard output was judged as an extraction into the folder it runs in
  for (const cmd of ['tar -xOf /tmp/package.tar README.md', 'tar xOf /tmp/package.tar README.md', 'tar -xf /tmp/package.tar --to-stdout README.md', `tar -C ${H} -xzOf /tmp/u.tgz a`]) assert.equal(bash(cmd, inHolder), 'allow', cmd);
  // ... while an `O` inside an option's value is no option
  for (const cmd of ['tar -xf /tmp/package.tar README.md', 'tar -xfO', 'tar -x -s/xOy/z/ -f /tmp/u.tar', 'tar -xs,a,O, -f /tmp/u.tar', 'tar -xLO -f /tmp/u.tar']) assert.equal(bash(cmd, inHolder), 'deny', cmd);
  // security scan: failure caught = extractions into a holder read as a listing, or as writing elsewhere: after its archive unzip takes `-t` as a member name, `--` does not end its search for -d, and a letter of an
  // old-style tar bundle that the guard does not know takes a value moves the folder to a later word
  const through = [
    `unzip -o /tmp/u.zip -x -t -d ${H}`, `unzip /tmp/u.zip -p -d${H}`,
    `unzip -o -- /tmp/u.zip -d ${H}`,
    `tar xsCf ,a,b, ${H} /tmp/u.tar`, `tar xLCf 10 ${H} /tmp/u.tar`, `tar xWCf x ${H} /tmp/u.tar`, `cd ${M} && tar xsCf ,a,b, .setup /tmp/u.tar`,
  ];
  assert.deepEqual(through.filter((cmd) => bash(cmd, sub) !== 'deny'), []);
  for (const cmd of ['unzip -o /tmp/u.zip -x -t -d /tmp/stage', 'unzip -o -- /tmp/u.zip -d /tmp/stage', 'unzip -l -- /tmp/u.zip', 'tar xCf /tmp/stage /tmp/u.tar', 'tar xsCf ,a,b, /tmp/stage /tmp/u.tar']) assert.equal(bash(cmd, inHolder), 'allow', cmd);
  // cp #1896: failure caught = each value word of an old-style bundle with `C` was also judged alone, so a relative second `C` was read from the folder the command starts in, though tar applies it below the first
  assert.equal(bash('tar xfCC /tmp/a.tar /tmp/stage .', inHolder), 'allow', 'both directory changes end in /tmp/stage');
  assert.equal(bash(`tar xfCC /tmp/u.tar ${M} .setup`, inHolder), 'deny', 'the second directory change ends in the holder');
  // cp #1845 (owner decision 2026-12-29: stays refused): failure caught = a hidden folder skipped by the wildcard walk, though a shell whose startup files switch dot matching on expands into it and reaches the linked script
  const hid = { '/home/u/hid': ['team', '.cache'], '/home/u/hid/team': ['.cache', 'a.tmp'], '/home/u/hid/team/.cache': ['current'], '/home/u/hid/.cache': ['current'] };
  const tucked = { readDir: (d) => hid[d] ?? dirs[d] ?? null, readlink: (p) => (/^\/home\/u\/hid\/(?:team\/)?\.cache\/current$/.test(p) ? `${M}/.setup` : fake.readlink(p)), typedLine: true };
  for (const cmd of ['rm /home/u/hid/**/current/*.sh', 'rm /home/u/hid/*/current/*.sh']) assert.equal(bash(cmd, tucked), 'deny', cmd);
  // cp #1785: failure caught = a wildcard refused only for a size cap was said to name a protected file, so nobody knew to narrow it
  const spread = { '/tmp/many': Array.from({ length: 100 }, (_, i) => `d${i}`) };
  const wideOpts = { ...LINUX, cwd: '/repo', ...big, readDir: (d) => spread[d] ?? (/^\/tmp\/many\/d\d+$/.test(d) ? Array.from({ length: 50 }, (_, i) => `f${i}`) : big.readDir(d)) };
  const reason = (cmd) => { const r = evaluateBashForFiles(cmd, wideOpts); assert.equal(r.decision, 'deny', cmd); return r.reason; };
  const SIZE = /refused for a size limit, not because it names a protected file/;
  for (const cmd of [
    'rm /tmp/big/lin*/x', 'cp x /tmp/big/lin*/x', 'mv /tmp/big/lin*/x /tmp/y', 'echo hi > /tmp/big/lin*/x', "bash -c 'rm /tmp/big/lin*/x'",
    'rm /tmp/many/*/*', // no folder over the cap, the matches in total are
  ]) assert.match(reason(cmd), SIZE, cmd);
  // ... a word that reaches a protected file says so, also after a word (read, or removed) that only ran into a cap
  for (const cmd of ['rm /home/u/lin*/.setup/*.sh', 'ls /tmp/big/lin*/x; rm /home/u/lin*/.setup/*.sh', 'rm /tmp/big/lin*/x /home/u/lin*/.setup/memory-sync.sh']) assert.doesNotMatch(reason(cmd), SIZE, cmd);
});

// #1598: failure caught = the link walk checked its entry cap but never the evaluation deadline, so on a slow disk (up to 512 link checks, each a stat) it ran past the ~15 s hook timeout and Claude Code
// treated the hook as allowing. A clock that jumps past the deadline at the first link check must end the evaluation in the fail-closed "took too long" denial, with no further link check.
test('#1598 the link-target walk polls the evaluation deadline between link checks: a deadline passing mid-walk denies (never allows) and the walk stops reading', () => {
  const S = '/home/u/.claude/scripts';
  const names = Array.from({ length: 300 }, (_, i) => `f${i}.sh`);
  const run = (clockStep) => {
    let t = 1_000;
    let reads = 0;
    const r = evaluateBashForFiles('echo hi', {
      ...LINUX, cwd: '/repo', now: () => t, cpu: () => t, wall0: 0, // (the injected clock: every cheap line costs nothing, a link check costs `clockStep`)
      readDir: (d) => (d === S ? names : null),
      readlink: () => { reads++; t += clockStep; return null; },
    });
    return { r, reads };
  };
  const slow = run(60_000);
  assert.equal(slow.r.decision, 'deny', slow.r.reason);
  assert.match(slow.r.reason, /took too long/);
  assert.ok(slow.reads <= 2, `the walk went on after the deadline: ${slow.reads} link checks`);
  const fast = run(0); // (the same tree on a clock that stands still is walked in full and allowed)
  assert.equal(fast.r.decision, 'allow', fast.r.reason);
  assert.ok(fast.reads >= 300, `${fast.reads} link checks`);
  // R1-B1: a tree of ordinary files (no link, so a failed folder read for each of up to 512 entries) is polled too: the disk calls stop within a few reads of the deadline
  let dirReads = 0;
  let t = 1_000;
  const plain = evaluateBashForFiles('echo hi', {
    ...LINUX, cwd: '/repo', now: () => t, cpu: () => t, wall0: 0,
    readDir: (d) => { if (d.startsWith(`${S}/`)) { dirReads++; t += 60_000; } return d === S ? names : null; }, // (the slow reads are the failed ones: each ordinary file)
    readlink: () => null,
  });
  assert.equal(plain.decision, 'deny', plain.reason);
  assert.match(plain.reason, /took too long/);
  assert.ok(dirReads <= 3, `${dirReads} folder reads after the deadline`);
});

// #1606: failure caught = `rsync -a --delete /tmp/empty/ .setup/` empties the folder that holds a linked script (memory-sync.sh), so the protected link dangles and the next scheduled run loses its script. The rsync
// branch judged its words with the holder-blind check, so only an rm / rmdir / mv of the holder was refused. A deleting rsync into (or over) a holder is refused; a deleting rsync elsewhere,
// and a deleting rsync that only READS a holder as its source stay open.
// #1696: failure caught = `rsync -a /tmp/backup/ .setup/` (no deletion flag) merges a folder's contents into the holder and replaces memory-sync.sh, though `cp -a /tmp/backup/. .setup/` is refused (#1607). A source
// that is, or may be, a contents form (or a wildcard, or a named folder that lands as the holder) is refused; one plain file, a folder that lands as a subfolder, and a preview stay open.
test('#1606 #1696 an rsync that empties or overwrites the folder of a link target is refused; a single file, a subfolder copy, previews and unrelated rsyncs stay open', () => {
  const S = '/home/u/.claude/scripts';
  const M = '/home/u/claude-memory';
  const fake = { readDir: (d) => ({ '/home/u': ['.claude', 'claude-memory'], [S]: ['memory-sync.sh'] })[d] ?? null, readlink: (p) => (p === `${S}/memory-sync.sh` ? `${M}/.setup/memory-sync.sh` : null), cwd: M };
  for (const cmd of [
    'rsync -a --delete /tmp/empty/ .setup/', // the issue's command, from the repo
    `rsync -a --delete /tmp/empty/ ${M}/.setup/`,
    `rsync -a --delete /tmp/empty/ ${M}/.setup`,
    `rsync -a --delete /tmp/new/ ${M}/`, // a destination that holds the holder
    'rsync -a --delete-before /tmp/empty/ .setup/', 'rsync -a --delete-during /tmp/empty/ .setup/', 'rsync -a --delete-after /tmp/empty/ .setup/',
    'rsync -a --delete-delay /tmp/empty/ .setup/', 'rsync -a --delete-excluded /tmp/empty/ .setup/', 'rsync -a --del /tmp/empty/ .setup/',
    'rsync -a /tmp/empty/ .setup/ --delete', // rsync permutes its options
    'rsync -a --remove-source-files .setup/ /tmp/out/', // the sources are removed file by file
    // #1696: no deletion flag, and the script is overwritten all the same
    'rsync -a /tmp/src/ .setup/', 'rsync -a /tmp/backup/ .setup/', 'rsync -a /tmp/backup/ .setup', 'rsync -a /tmp/backup/. .setup/', 'rsync -a /tmp/x/sub/.. .setup/',
    'rsync -a /tmp/backup/ ~/claude-memory/', // a destination that holds the holder
    'rsync -a /tmp/backup/* .setup/', 'rsync -a staging/memory-*.sh .setup/', // a wildcard can expand to the protected name
    'rsync -a "$SRC" .setup/', // a source only known at run time may end in a slash
    'rsync -a --files-from=list /tmp/x .setup/',
    'rsync -a /tmp/x/.setup .', 'rsync -a /tmp/x/claude-memory ~/', // lands as the holder
    'rsync -a /tmp/backup/ .setup/ --timeout 30',
    '[ -n "$DRY" ] && N=-n; rsync -a $N /tmp/src/ .setup/', // no sure preview
    // #1757: rsync reads a `--` after a value-taking option as that option's value (failure: the deletion flag after it was never read)
    'rsync -a --exclude -- --remove-source-files .setup/ /tmp/out/', 'rsync -a --exclude -- --delete /tmp/empty/ .setup/',
    'rsync -a -e -- --delete /tmp/empty/ .setup/', 'rsync -ae -- --delete /tmp/empty/ .setup/', 'rsync -a --no-such-option -- --delete /tmp/empty/ .setup/',
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
  for (const cmd of [
    // (#1757: a real end of options, and a preview whose dropped quoted value stands before it)
    'rsync -a -- .setup/ /tmp/out/', 'rsync -a --exclude=x -- ./--delete-notes /tmp/x/', 'rsync -an --exclude "$P" -- "$SRC" .setup/',
    'rsync -a --delete /tmp/empty/ /tmp/other/', // a deleting rsync elsewhere
    `rsync -a --delete /tmp/empty/ ${M}/home/`,
    'rsync -a --delete .setup/ /tmp/backup/', // the holder is only read
    'rsync -a /tmp/notes.md .setup/', // one plain file that is not the protected name
    'rsync -a /tmp/backup .setup/', // lands as .setup/backup
    // #1665: failure caught = --delay-updates read as a deletion: a plain copy into the holder or into home was refused
    'rsync -a --delay-updates /tmp/notes.md .setup/', 'rsync -a --delay-updates /tmp/backup .setup/', 'rsync -a --delay-updates /tmp/x ~/',
    'rsync -rt /tmp/src/ /tmp/other/', // (to rsync, -t keeps the times: no target directory)
    'rsync -a .setup/ /tmp/out/', 'rsync -a /tmp/src/ /tmp/other/', `rsync -a /tmp/src/ ${M}/home/`, // the holder is only read, or not the destination
    'rsync -an /tmp/src/ .setup/', 'rsync -a --dry-run /tmp/src/ .setup/', 'rsync -a /tmp/src/ .setup/ -n', // previews
    'cd /tmp/staging && rsync -a /tmp/template/ ./', // the sync runs in the folder the cd moved to
    'rsync -a --delete /tmp/empty/ ~/work/',
    // #1664: failure caught = a preview that deletes nothing was refused as the deletion it previews
    'rsync -an --delete /tmp/empty/ .setup/', 'rsync -a --dry-run --delete /tmp/empty/ .setup/', 'rsync -a --delete /tmp/empty/ .setup/ -n', 'rsync -an --remove-source-files .setup/ /tmp/out/',
    'N=-n; rsync -a --delete $N /tmp/empty/ .setup/',
    // (R1-B2 of #1693: a quoted option value only known at run time cannot undo the preview)
    'rsync -an --delete --exclude "$PATTERN" /tmp/empty/ .setup/', 'rsync -an --delete --exclude="$PATTERN" /tmp/empty/ .setup/', 'rsync -a --delete --exclude "$PATTERN" -n /tmp/empty/ .setup/',
    // #1733: failure caught = `--list-only`, which only lists, was refused as the write it names
    'rsync -a --list-only /tmp/src/ .setup/', 'rsync -a --delete --list-only /tmp/empty/ .setup/',
    'rsync -a --list-only /tmp/settings.json ~/.claude/', 'rsync -a --list-only --exclude node_modules /tmp/src/ .setup/',
    // (R2-B1, R2-B2 of #1801: failure caught = a flag that writes nothing in a listing, or `$HOME/` for `~/`, brought the refusal back)
    'rsync -a --list-only --numeric-ids /tmp/src/ .setup/', 'rsync -avP --list-only --no-perms --timeout=30 /tmp/src/ .setup/',
    'rsync -avP --timeout 30 --list-only /tmp/src/ .setup/', // (R3-B2)
    'rsync -a --list-only /tmp/settings.json "$HOME/.claude/"', 'rsync -a --list-only /tmp/settings.json ${HOME}/.claude/',
  ]) assert.equal(bash(cmd, fake), 'allow', cmd);
  // cp #1668: a source with no trailing slash is synced into DEST/basename(SRC), and --delete clears only inside it, so `rsync -a --delete /tmp/assets .` leaves .setup/ alone
  for (const cmd of [
    'rsync -a --delete /tmp/assets .', `rsync -a --delete /tmp/assets ${M}`, `rsync -a --delete /tmp/assets ${M}/`, 'rsync -a --delete /tmp/assets /tmp/more .',
    'rsync -a --delete-after /tmp/assets .', 'rsync -a --delete /tmp/assets .setup/', 'rsync -a --delete "$HOME/assets" .', "rsync -a --delete --exclude '*.log' /tmp/assets .",
    'rsync -a --delete "${HOME}/assets" .', 'rsync -avz --progress --delete /tmp/assets .',
  ]) assert.equal(bash(cmd, fake), 'allow', cmd);
  // ... and every source or destination that cannot be told keeps the destination itself judged
  for (const cmd of [
    'rsync -a --delete /tmp/assets/ .', 'rsync -a --delete /tmp/assets/. .', 'rsync -a --delete /tmp/x/.. .', 'rsync -a --delete /tmp/.setup .', 'rsync -a --delete /tmp/a /tmp/b/ .',
    'rsync -aR --delete /tmp/assets .', 'rsync -a --delete --files-from=/tmp/list /tmp/assets .', 'rsync -a --delete --read-batch=/tmp/batch /tmp/assets .',
    'rsync -a --delete "$S" .', 'S=/tmp/assets; read S; rsync -a --delete "$S" .', "HOME='/tmp/empty/ x'; rsync -a --delete $HOME .", 'read HOME; rsync -a --delete "$HOME/assets" .',
    'rsync -a --delete /tmp/a* .', 'rsync -a --delete /tmp/{assets,empty/} .', 'rsync -a --delete ~+ .', 'rsync -a --delete host:dir .', 'rsync -a --delete host::mod .',
    'rsync -a --remove-source-files .setup /tmp/out', 'rsync -a --delete --frobnicate /tmp/assets .', 'echo x | xargs rsync -a --delete assets .',
    "rsync -a --delete --exclude x$(printf ' /tmp/empty/') assets .", 'rsync -a --delete assets .set*',
    'rsync -a --delete /tmp/memory-sync.sh .setup/', // overwrites the link target itself
    'rsync -a --delete "${HOME:-x}/assets" .',
    // (an option that makes rsync write outside DEST/basename(SRC), or one that is not known plain)
    ...['--backup-dir=.setup', '--backup-dir .setup', '--backup-d=.setup', '-b --suffix=x', '--partial-dir=.setup', '-P', '--temp-dir=.setup', '-T .setup', '-K', '-aK', '--write-batch=.setup/x', '--delete-missing-args']
      .map((o) => `rsync -a --delete ${o} /tmp/memory-sync.sh .`),
    // (#1664: words that are no sure preview: an option's value, a name that may be empty, words only known at run time)
    'rsync -a --delete --exclude -n /tmp/empty/ .setup/', '[ -n "$DRY" ] && N=-n; rsync -a --delete $N /tmp/empty/ .setup/', 'rsync -a --delete $(cat opts) -n /tmp/empty/ .setup/',
    'rsync -an --delete /tmp/empty/ .setup/ && rsync -a --delete /tmp/empty/ .setup/', // the preview, then the real run
    'rsync -a --delete --exclude "$PATTERN" /tmp/empty/ .setup/', 'rsync -a --delete --exclude $PATTERN -n /tmp/empty/ .setup/', // (no preview; an unquoted value may be no word, so --exclude takes the -n)
    'rsync -a --delete --exclude --exclude "$X" -n /tmp/empty/ .setup/', // (the second --exclude is the value of the first, so "$X" is a word of its own)
    // (#1733: a --list-only that is a value or stands after --, and a listing followed by the real run, are no preview)
    'rsync -a --delete --exclude --list-only /tmp/empty/ .setup/', 'rsync -a --delete -- --list-only /tmp/empty/ .setup/', 'rsync -a --list-only /tmp/src/ .setup/ && rsync -a /tmp/src/ .setup/',
    // (R1-B2 of #1801: failure caught = a listing still writes its log file, and a redirect still writes its target)
    'rsync -a --list-only --log-file=.setup/memory-sync.sh /tmp/src/ .setup/', 'rsync -a --list-only --log-file .setup/memory-sync.sh /tmp/src/ .setup/', 'rsync -a --list-only /tmp/src/ .setup/ > .setup/memory-sync.sh',
    'rsync -aupdate --list-only /tmp/src/ .setup/', 'rsync -a --timeout --list-only /tmp/src/ .setup/', // (R3-B1 of #1801: a cluster that ends in -e, or a valued option, takes --list-only as its value: a real sync)
    'HOME=/tmp/h; rsync -a --list-only $HOME/x/ .setup/', 'rsync -a --list-only $X /tmp/src/ .setup/', 'rsync -ae /tmp/x.sh --list-only host:/src/ .setup/', 'rsync -aM--log-file=x --list-only /tmp/src/ .setup/',
    'cd ~/.claude && rsync -a --list-only /tmp/src/ . > settings.json', 'rsync -a --list-only /tmp/settings.json ~/.claude/ && rsync -a /tmp/settings.json ~/.claude/',
    'RSYNC_RSH=/tmp/x.sh rsync -a --list-only host:/src/ .setup/', // (the variable names a program the listing runs)
    // (R1-B1, R2-B1, R2-B2, R2-F1 of #1693: a contents sync or a folder synced into home with --delay-updates replaces a file (or a dangling link) named like the link target, one an earlier command may fill. The
    // flag deletes nothing (#1665), and the same sync without it is refused too, #1696.)
    'rsync -a --delay-updates /tmp/src/ .setup/', 'tar -xf b.tar -C /tmp/stage && rsync -a --delay-updates /tmp/stage/ .setup/', 'rsync -a --delay-updates /tmp/claude-memory ~/',
    // #1665: failure caught = the flag read as harmless next to a word that does remove files (--partial-dir stages in DIR and clears it) or on a copy that writes the protected name
    'rsync -a --delay-updates --partial-dir=.setup /tmp/memory-sync.sh .', 'rsync -a --delay-updates --delete /tmp/empty/ .setup/', 'rsync -a --delay-updates /tmp/memory-sync.sh .setup/',
    // cp #1822: failure caught = a zsh glob qualifier adds words (`(^P:-e:)`) or drops the folder part (`(:t)`), so an option can take the -n after it and the sync runs
    'rsync -a /tmp/*(^P:-e:) -n /tmp/src/ .setup/', 'rsync -a /tmp/[-]e(:t) -n /tmp/src/ .setup/', 'rsync -a --exclude /tmp/*(^P:-e:) -v -n /tmp/src/ .setup/',
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
  // failure caught = --delay-updates read as harmless while a link target lives in rsync's own staging folder, where the staged file is written and then renamed away
  const staged = { ...fake, readlink: (p) => (p === `${S}/memory-sync.sh` ? `${M}/.~tmp~/report.txt` : null) };
  assert.equal(bash('rsync -a --delay-updates /tmp/report.txt .', staged), 'deny');
  // R1-B2 of #1726: failure caught = a source on another machine kept its host in the landing name (`backup:memory-sync.sh`), so the copy that writes memory-sync.sh was allowed
  for (const cmd of [
    'rsync -a backup:memory-sync.sh .setup/', 'rsync -a u@h:memory-sync.sh .setup/', 'rsync -a rsync://h/memory-sync.sh .setup/', 'rsync -a h::mod/memory-sync.sh .setup/',
    'rsync -a backup: .setup/', 'rsync -a h::mod/ .setup/', // nothing after the host: the folder's contents
    'rsync -a h::mod .setup/', 'rsync -a rsync://h/mod .setup/', // a module named bare is a folder
    'rsync -a "$HOST:report.txt" .setup/', // (a host only known at run time stays refused)
    'rsync -a h:report.txt :memory-sync.sh .setup/', 'rsync -a h:report.txt : .setup/', 'rsync -a h::m/a ::m/memory-sync.sh .setup/', // a later source may leave the host out
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
  for (const cmd of [
    'rsync -a backup:report.txt .setup/', 'rsync -a .setup/memory-sync.sh backup:', // another name; the script is only read
    'cp a:memory-sync.sh .setup/', // (to cp, `a:memory-sync.sh` is a file name)
  ]) assert.equal(bash(cmd, fake), 'allow', cmd);
  // #1807: failure caught = a dry run, which writes nothing, was refused as the write it previews
  for (const cmd of [
    'rsync -an backup:memory-sync.sh .setup/', 'rsync -a --dry-run backup:memory-sync.sh .setup/', "rsync -anv 'backup:notes memory-sync.sh' .setup/",
    'rsync -an --no-devices backup:memory-sync.sh .setup/', 'rsync -an --no-dirs backup:memory-sync.sh .setup/', // (neither switches the dry run off)
  ]) assert.equal(bash(cmd, fake), 'allow', cmd);
  // ... and every word that is no sure preview, or that writes or runs something in a dry run, stays refused
  for (const cmd of [
    'rsync -a --exclude -n backup:memory-sync.sh .setup/', 'rsync -a -- -n backup:memory-sync.sh .setup/', 'rsync -a --timeout -n backup:memory-sync.sh .setup/',
    'rsync -an --no-n backup:memory-sync.sh .setup/', 'rsync -a --dry-run --no-dry-run backup:memory-sync.sh .setup/', 'rsync -an --no-dry backup:memory-sync.sh .setup/', 'rsync -an --no-d backup:memory-sync.sh .setup/',
    'rsync -an --log-file=.setup/memory-sync.sh backup:memory-sync.sh .setup/', 'rsync -an --write-batch=.setup/x backup:memory-sync.sh .setup/', 'rsync -an --only-write-batch .setup/x backup:memory-sync.sh .setup/',
    ...['-e /tmp/x.sh', '--rsh=/tmp/x.sh', '--rsync-path=/tmp/x.sh', '-M--log-file=x', '-T .setup', '--daemon'].map((o) => `rsync -an ${o} backup:memory-sync.sh .setup/`),
    ...['-fn', '-en', '-Tn', '-Bn', '-Mn'].map((o) => `rsync -a ${o} backup:memory-sync.sh .setup/`), // (the n is the value of the letter before it)
    'rsync -an "$OPT" backup:memory-sync.sh .setup/', 'rsync -an $N backup:memory-sync.sh .setup/', 'rsync -a "$OPT" backup:memory-sync.sh .setup/', 'rsync -a $N backup:memory-sync.sh .setup/',
    'rsync() { command rsync -a "${@:2}"; }; rsync -n backup:memory-sync.sh .setup/',
    'rsync -an backup:memory-sync.sh .setup/ && rsync -a backup:memory-sync.sh .setup/', // the preview, then the real run
    'rsync -an backup:report.txt .setup/ > .setup/memory-sync.sh',
    'RSYNC_RSH=/tmp/x.sh rsync -an backup:memory-sync.sh .setup/',
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
  // #1749: failure caught = the other machine may split a path on blanks or expand braces, variables and quotes, so a name that lands was read as part of one long file name
  for (const cmd of [
    'rsync -a "h:report.txt memory-sync.sh" .setup/', 'rsync -a "h:report.txt notes/" .setup/',
    'rsync -a "h:{report.txt,memory-sync.sh}" .setup/', "rsync -a 'h:$F' .setup/", "rsync -a 'h:`cat n`' .setup/", 'rsync -a "h:memory\\-sync.sh" .setup/', `rsync -a "h:'memory-sync.sh'" .setup/`,
    'rsync -a "h:notes .claude" ~/', 'rsync -a "h:{notes,.claude}" ~/',
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
  for (const cmd of [
    'rsync -a h:report.txt .setup/', 'rsync -a "h:report.txt notes.md" .setup/', 'rsync -a "h:{a,b}.txt" /tmp/out/',
    'rsync -a "report.txt memory-sync.sh" .setup/', // local: one file name
    'rsync -a "h:my\\ notes.txt" ~/', // an escaped blank in an everyday copy into home
    'cp "a:report.txt memory-sync.sh" .setup/', // (to cp, one file name)
  ]) assert.equal(bash(cmd, fake), 'allow', cmd);
  // #1813: failure caught = the other machine's shell drops quotes and escapes, splits and expands nested braces, so a protected folder's name spelled with them landed in home
  for (const cmd of [
    `rsync -a "h:'.claude'" ~/`, `rsync -a "h:.cl''aude" ~/`, "rsync -a 'h:.cl\\aude' ~/", "rsync -a 'h:a\\\\ .claude' ~/", 'X="notes .claude"; rsync -a "h:$X" ~/',
    'rsync -a "h:{notes,{x,.claude}}" ~/', "rsync -a 'h:{my\\ notes,.claude}' ~/",
    `rsync -a "h:'.claude" ~/`, 'rsync -a "h:{a..z}{a..z}.txt" ~/', 'rsync -a "h:{img{1..100}.jpg,.claude}" ~/', // (an unbalanced quote, more names than are read, one of them past a long range)
    "rsync -a 'h:$F' ~/", "rsync -a 'h:`cat n`' ~/", "rsync -a 'h:$(cat n)' ~/", "rsync -a 'h:$D/.claude' ~/", `rsync -a "h:notes$'x'" ~/`, // (a name only the other side knows)
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
  for (const cmd of [
    `rsync -a "h:'my notes.txt'" ~/`, 'rsync -a h:report.txt ~/', 'rsync -a "h:{a,b}.txt" ~/', 'X="report.txt"; rsync -a "h:$X" ~/',
    'rsync -a "h:$REMOTE_DIR/report.txt" ~/', 'rsync -a "h:img{1..100}.jpg" ~/', // (a run-time folder, a long number range: everyday fetches)
  ]) assert.equal(bash(cmd, fake), 'allow', cmd);
  // #1808: failure caught = one file whose name holds a blank was read as several names where rsync keeps it whole (`-s`, or a daemon module), so a harmless fetch was refused
  for (const cmd of [
    "rsync -as 'backup:old memory-sync.sh' .setup/", "rsync -a --protect-args 'backup:old memory-sync.sh' .setup/", "rsync -a --secluded-args 'h:notes .claude' ~/",
    "rsync -a 'backup::archive/old memory-sync.sh' .setup/", "rsync -a 'rsync://backup/archive/old memory-sync.sh' .setup/",
  ]) assert.equal(bash(cmd, fake), 'allow', cmd);
  for (const cmd of [
    "rsync -as 'backup:old/memory-sync.sh' .setup/", "rsync -as 'h:my notes/.claude' ~/", // the name itself still counts
    "rsync -a 'backup::archive/old archive/memory-sync.sh' .setup/", // a daemon still splits before its own module's name
    "rsync -as --no-s 'h:old memory-sync.sh' .setup/", "rsync -as --no-protect-args 'h:old memory-sync.sh' .setup/", "rsync -as $OPTS 'h:old memory-sync.sh' .setup/", // -s is not surely in force
    "rsync -a -e -s 'h:old memory-sync.sh' .setup/", "rsync -a --exclude -s 'h:old memory-sync.sh' .setup/", "rsync -a -- -s 'h:old memory-sync.sh' .setup/", // this -s is a value or a file
    "echo --no-s | xargs rsync -as 'h:old memory-sync.sh' .setup/", 'rsync -as "h:{old,memory-sync.sh}" .setup/',
    'X="old memory-sync.sh"; rsync -a h::m/$X .setup/', // (bash splits it: a second, local source)
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
  // the same name in the plain protected-path check: a link target directly in home has no holder folder
  const inHome = { ...fake, readlink: (p) => (p === `${S}/memory-sync.sh` ? '/home/u/memory-sync.sh' : null) };
  assert.equal(bash('rsync -a backup:memory-sync.sh ~/', inHome), 'deny');
  assert.equal(bash('rsync -a backup:report.txt ~/', inHome), 'allow');
});

// #1871: failure caught = `rsync -a --log-file=.setup/memory-sync.sh backup:notes .setup/` writes rsync's log over the linked script, but only the destination was judged, never the files that --log-file,
// --write-batch and --only-write-batch write (FILE.sh too, for a batch). A preview writes its log all the same.
test('#1871 a file that an rsync option writes is judged as a written file', () => {
  const S = '/home/u/.claude/scripts';
  const M = '/home/u/claude-memory';
  const fake = { readDir: (d) => ({ '/home/u': ['.claude', 'claude-memory'], [S]: ['memory-sync.sh'] })[d] ?? null, readlink: (p) => (p === `${S}/memory-sync.sh` ? `${M}/.setup/memory-sync.sh` : null), cwd: M };
  for (const cmd of [
    'rsync -a --log-file=.setup/memory-sync.sh backup:notes .setup/', // the issue's command
    'rsync -a --log-file .setup/memory-sync.sh /tmp/src/ /tmp/out/',
    'rsync -a --write-batch=.setup/memory-sync.sh /tmp/src/ /tmp/out/',
    'rsync -a --only-write-batch .setup/memory-sync.sh /tmp/src/ /tmp/out/',
    'rsync -a --write-b=.setup/memory-sync.sh /tmp/src/ /tmp/out/', 'rsync -a --only-w .setup/memory-sync.sh /tmp/src/ /tmp/out/', // abbreviations
    'rsync -a --write-batch=.setup/memory-sync /tmp/src/ /tmp/out/', 'rsync -a --only-write-batch .setup/memory-sync /tmp/src/ /tmp/out/', // writes memory-sync.sh beside the batch
    'rsync -an --log-file=.setup/memory-sync.sh /tmp/src/ /tmp/out/', 'rsync -a --dry-run --log-file .setup/memory-sync.sh /tmp/src/ /tmp/out/',
    'F=.setup/memory-sync.sh; rsync -a --log-file="$F" /tmp/src/ /tmp/out/',
    'env -C "$X" rsync -a --log-file=memory-sync.sh /tmp/src/ /tmp/out/', // (#1792: a folder only known at run time may be .setup)
    // other protected files take the same path
    'rsync -a --log-file=/home/u/.claude/settings.json /tmp/src/ /tmp/out/', 'rsync -a --log-file=.review/state.json /tmp/src/ /tmp/out/',
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
  // (#1871: a run-time name is judged as a destination of that spelling is)
  assert.equal(bash('rsync -a /tmp/notes.md "$V/.claude/settings.local.json"', fake), 'deny', 'control: the name as a destination');
  assert.equal(bash('rsync -a --log-file="$V/.claude/settings.local.json" /tmp/src/ /tmp/out/', fake), 'deny');
  assert.equal(bash('rsync -a --log-file="$TMPDIR/rsync.log" src/ /tmp/out/', fake), 'allow');
  for (const cmd of [
    'rsync -a --log-file=/tmp/rsync.log src/ /tmp/out/', 'rsync -a --write-batch=/tmp/b src/ /tmp/out/', 'rsync -a --read-batch=/tmp/b /tmp/out/',
    'rsync -a --log-file-format=%f src/ /tmp/out/', 'rsync -a --log-file-format=.setup/memory-sync.sh src/ /tmp/out/', // a format, no file: the exact name wins over --log-file
  ]) assert.equal(bash(cmd, fake), 'allow', cmd);
});

// #1887: failure caught = rsync's backup renames the file it replaces to DEST + suffix (or moves it below --backup-dir), so `rsync -b --suffix=.sh x .setup/memory-sync` puts a staged file over the linked
// script, but only the destination was judged.
test('#1887 a backup that rsync writes is judged as a written file', () => {
  const S = '/home/u/.claude/scripts';
  const M = '/home/u/claude-memory';
  const fake = { readDir: (d) => ({ '/home/u': ['.claude', 'claude-memory'], [S]: ['memory-sync.sh'] })[d] ?? null, readlink: (p) => (p === `${S}/memory-sync.sh` ? `${M}/.setup/memory-sync.sh` : null), cwd: M };
  const D = `${M}/.setup`;
  for (const cmd of [
    'rsync -b --suffix=.sh /tmp/x .setup/memory-sync', 'rsync -ab --suffix .sh /tmp/x .setup/memory-sync', 'rsync --backup --suf=.sh /tmp/x .setup/memory-sync',
    'rsync -b --suffix=.sh /tmp/memory-sync .setup/', // a folder destination: DEST/basename(SRC) + suffix
    'rsync -b --suffix="$S" /tmp/x .setup/memory-sync', 'rsync -b $O /tmp/x .setup/memory-sync', // known only when it runs
    'rsync --backup --backup-dir=.setup /tmp/new/memory-sync.sh ./', // a relative folder is below the destination
    'rsync -b --backup-dir=.setup /tmp/new/report ./memory-sync.sh', // ... or beside a destination that is a file
    `rsync -b --backup-dir ${D} /tmp/new/memory-sync.sh /tmp/out/`, `rsync --backup-d=${D} /tmp/new/memory-sync.sh /tmp/out/`, // --backup-dir asks for the backup itself
    `rsync -b --backup-dir=${D} /tmp/new/report /tmp/out/memory-sync.sh`, `rsync -b --backup-dir=${D} --suffix=.sh /tmp/new/memory-sync /tmp/out/`,
    `rsync -abR --backup-dir=${M} .setup/memory-sync.sh /tmp/out/`, // -R keeps the source's own path below the folder
    `rsync -ab --backup-dir=${D} /tmp/stage/ /tmp/out/`, // the old files of a contents copy, under names nobody knows, into the script's folder
    'rsync -ab --backup-dir=/home/u /tmp/stage/ /tmp/out/', // ... or into home
    'rsync -b --suffix=.json /tmp/x /home/u/.claude/settings', 'rsync -b --suffix=.json /tmp/x .review/state',
    'env -C "$X" rsync -b --suffix=.json /tmp/x settings',
    'rsync -abn --no-n --suffix=.sh /tmp/x .setup/memory-sync', // the preview is switched off again
    'rsync -abn --no-n --backup-dir=/home/u /tmp/stage/ /tmp/out/', 'env -C "$X" rsync -abn --no-n --suffix=.json /tmp/x settings',
    'rsync $O --suffix=.sh /tmp/x .setup/memory-sync', 'rsync $(echo -b) --suffix=.sh /tmp/x .setup/memory-sync', // the word may bring the -b itself
    'rsync $RSYNC_OPTS /tmp/x .setup/memory-sync', 'rsync $(echo -b --suffix=.sh) /tmp/x .setup/memory-sync', // ... and the suffix with it
    // (the other form of the issue, `cp -SS --target-dir`, is refused since #1838)
    'cp -SS --target-dir=.setup /tmp/memory-sync.sh', 'mv -SS --target-dir=.setup /tmp/memory-sync.sh', 'ln -SS --target-dir=.setup /tmp/memory-sync.sh', 'install -SS --target-dir=.setup /tmp/memory-sync.sh',
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
  for (const cmd of [
    'rsync -b --suffix=.bak a.txt b.txt', 'cp -S .bak -b a.txt b.txt', 'rsync -ab --backup-dir=/tmp/old src/ /tmp/out/', 'rsync -ab --backup-dir=old src/ /tmp/out/',
    'rsync -ab src/ /tmp/out/', 'rsync -ab "$SRC/" /tmp/out/', 'rsync -ab notes.txt ~/',
    'rsync --suffix=.sh /tmp/x .setup/memory-sync', // no -b, no backup
    'rsync -a --exclude -b --suffix=.sh /tmp/x .setup/memory-sync', // the -b is a value
    'SIMPLE_BACKUP_SUFFIX=.sh rsync -b /tmp/x .setup/memory-sync', // rsync does not read it
    // a preview renames nothing
    'rsync -abn --suffix=.sh /tmp/x .setup/memory-sync', 'rsync -ab --list-only --suffix=.sh /tmp/x .setup/memory-sync', `rsync -a --dry-run --backup-dir=${D} /tmp/stage/ /tmp/out/`,
    'A=/tmp/old; rsync -ab --backup-dir="$A" src/ /tmp/out/', 'rsync -a $O src/ /tmp/out/', 'rsync --suffix=.sh --exclude="$P" /tmp/x .setup/memory-sync',
    'rsync $O src/ host:/srv/app/', 'rsync -a $SRC /tmp/out/', 'rsync -a "$O" /tmp/x .setup/memory-sync', // (one quoted word cannot bring both -b and a suffix)
  ]) assert.equal(bash(cmd, fake), 'allow', cmd);
  // a variable holding a relative backup folder is below the destination too, not only below the working folder
  assert.equal(bash(`A=.setup; rsync -b --backup-dir="$A" /tmp/new/report ${M}/memory-sync.sh`, { ...fake, cwd: '/repo' }), 'deny');
  // #1945: failure caught = `S=.bak; rsync -b --suffix="$S"` is refused, a harmless ending read as any ending; or a variable that may hold `.sh` when rsync runs is read as the harmless one
  const forms = ['--suffix="$S"', '--suffix "$S"', '--suffix=$S', '--suffix $S', '--suf="$S"', '--suffix="${S}"'];
  const run = (suffix) => `rsync -b ${suffix} /tmp/x .setup/memory-sync`;
  const set = run('--suffix="$S"');
  const typed = { ...fake, typedLine: true }; // (what the hook sets for the Bash tool's own command)
  assert.deepEqual(wrongRows(typed, [], [...forms.map((f) => `S=.bak; ${run(f)}`), `export S=.bak; ${set}`, `ext=.bak; ${run('--suffix="${ext}"')}`]), []);
  const sourced = { ...typed, existsSync: (p) => p === `${M}/b.sh`, readText: (p) => (p === `${M}/b.sh` ? `S=.shx\n${set}\n` : null) };
  assert.deepEqual([...wrongRows(fake, [`S=.bak; ${set}`], []), ...wrongRows(sourced, ['typeset -L3 S; . ./b.sh'], []), ...wrongRows(typed, [
    // (the shell rewrites what is assigned to its own names; a quoted or escaped `$` is text; a word joined to `$S` reaches the guard as a longer name)
    ...['OPTIND=001', 'histchars=.shx', 'IFS=.bak'].map((a) => `${a}; ${run(`--suffix="$${a.split('=')[0]}"`)}`),
    ...["--suffix='$S'", '--suffix=\\$S'].map((f) => `S=.bak; ${run(f)}`),
    ...['--suffix="$S"UF', '--suffix "$S"UF', '--suffix=$S"UF"', '--suffix=$S\\UF', "--suffix=$S'U'F", '"--suffix=$S"UF'].map((f) => `SUF=.bak; ${run(f)}`),
    `Ssh=.bak; ${run('--suffix="$S"sh')}`,
    ...forms.map((f) => `S=.sh; ${run(f)}`), `export S=.sh; ${set}`,
    `[ -n "$D" ] && S=.bak; ${set}`, `S=.bak; S=.sh; ${set}`, `S=.sh ${set}`, `S=.bak ${set}`, `for S in .bak .sh; do ${set}; done`, `S=.bak; read S; ${set}`,
    `S=.bak; S[2,4]=sh; ${set}`, `S=.bak; : \${S::=.sh}; ${set}`, `S=.bak & ${set}`, `if x; then S=.bak; fi; ${set}`, `(S=.bak); ${set}`, `f() { S=.sh; }; S=.bak; f; ${set}`,
    // (the name is set in a way the list of setters does not show, or is one the guard answers from itself)
    `S=.sh; f() { local S=.bak; }; ${set}`, `S=.bak; f() { local S=.sh; ${set}; }; f`, `S=.bak; print -v S .sh; ${set}`, `S=.bak; printf -vS %s .sh; ${set}`,
    `S=.bak; zstyle -s :x y S; ${set}`, `S=.bak; set -A S .sh; ${set}`, `S=.bak; n=S; : \${(P)n::=.sh}; ${set}`,
    'USER=.sh; rsync -b --suffix="$USER" /tmp/x .setup/memory-sync', 'LOGNAME=.sh; rsync -b --suffix="$LOGNAME" /tmp/x .setup/memory-sync',
    // (why only the line that starts with the assignment, rsync next: each of these leaves `.bak` in the text and another ending in the shell)
    ...['time S=.sh', 'noglob S=.sh', 'source ./env', 'nameref S=T', ': ${=S::=.sh}', 'x=read; $x S', 'autoload f; f'].map((other) => `S=.bak; ${other}; ${set}`),
    `S=.bak &! ${set}`, `coproc S=.bak; ${set}`,
    ...['${S::=.sh}', '$((S=1))', '*(e:S=.sh:)'].map((word) => `S=.bak; rsync -b ${word} --suffix="$S" /tmp/x .setup/memory-sync`),
  ], [])], []);
});

// #1965: failure caught = `rsync -abR --backup-dir=/repo/.claude-plugin /tmp/release/ /tmp/metadata/plugin.json OUT` refused as a write of the manifest, though with -R both sources keep their path below the folder.
test('#1965 a nested contents source under rsync -R puts no other basename at the top of an absolute backup folder; any other shape keeps every basename', () => {
  const run = (opts, sources = '/tmp/release/ /tmp/metadata/plugin.json', dir = '--backup-dir=/repo/.claude-plugin') => `rsync ${opts} ${dir} ${sources} /tmp/out/`;
  for (const cmd of [
    run('-abR'), run('-abR', '/tmp/release/. /tmp/metadata/plugin.json'), run('-a -b --relative', 'release/ metadata/plugin.json'), run('-abR', '/tmp/release/ /tmp/metadata/plugin.json', '--backup-dir /repo/.claude-plugin'),
    run('-abR', '/tmp/a/ /tmp/b/c/ /tmp/metadata/plugin.json'),
  ]) assert.equal(bash(cmd), 'allow', cmd);
  for (const cmd of [
    run('-ab'), run('-abR --no-R'), // no -R: the contents land at the top
    ...['/tmp/release/./', '/tmp/release/./.', './', '.', '~', './release/', '/tmp/.x/release/', '/tmp/skills/', '/tmp/x/Hooks/.', 'host:/tmp/release/', '"$S"/', '/tmp/rel*/'].map((s) => run('-abR', `${s} /tmp/metadata/plugin.json`)),
    run('-abR', '/tmp/release/ ./ /tmp/metadata/plugin.json'), run('-abR', '/tmp/release/ .* /tmp/metadata/plugin.json'),
    run('-abR', '/tmp/release/ /tmp/x/plugin.json/'), // the folder source's own name stays
    run('-ab --exclude {v}>f -R'), // the shell consumes {v}>f, so the -R is the exclude pattern
    run('-abR --suffix=.json', '/tmp/release/ /tmp/metadata/plugin'), run('-abR $O', '/tmp/release/ /tmp/metadata/plugin.json'),
    run('-abR', '/tmp/release/ /tmp/metadata/plugin.json', '--backup-dir=.claude-plugin'), run('-abR', '/tmp/release/ /tmp/metadata/plugin.json', '--backup-dir=/repo/x/../.claude-plugin'),
    run('-abR', '/tmp/release/ /tmp/metadata/settings.json', '--backup-dir=/repo/.claude'),
    `D=/repo/.claude-plugin; ${run('-abR', '/tmp/release/ /tmp/metadata/plugin.json', '--backup-dir="$D"')}`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
});

// #1607: failure caught = `cp -a /tmp/backup/. .setup/` merges the CONTENTS of a folder into the folder that holds a linked script and replaces memory-sync.sh. splitOperands skips a source whose basename is `.`, so the only
// destination it reports is `.setup/`, which (R3-B3) is no longer judged as a holder. A contents copy (source `/.`, or a trailing slash on macOS, or -T) into a holder, or a folder that holds one, is refused; a copy of one
// plain file into it, a folder copy that lands as a named subfolder, and a contents copy elsewhere stay open.
// #1695: failure caught = `cp /tmp/backup/* .setup/` or `mv -f "staging/$F" .setup/` lands on memory-sync.sh, but a source known only as a wildcard or a run-time name was no landing to the check.
// #1735: failure caught = `ln -sf staging/* .setup/` or `ln -f "staging/$F" .setup/` replaces memory-sync.sh as the refused `mv -f` does, but `ln` was never asked what lands.
// #1736: failure caught = `cp staging/*(N) .setup/` (a zsh glob qualifier hid the name), or `cp -r staging/*(D) ~/claude-memory/` and `shopt -s dotglob; cp -r staging/* .` (the wildcard now names the dot folder `.setup`), pass.
// #1748: failure caught = the everyday `cp $SRC/* .` is refused as a recursive merge, `$SRC/*` being read as a possible `-r`.
// R1 of #1764: failure caught = `cp ${args[*]}/job* .` (several words, the first may be -r), or a one-operand `ln -sf ../staging/memory-sync.sh` (the link lands in that directory), passes.
test('#1607 #1695 a copy or move that can replace the script in the folder of a link target is refused; a single-file copy into it and unrelated copies stay open', () => {
  const S = '/home/u/.claude/scripts';
  const M = '/home/u/claude-memory';
  const fake = { readDir: (d) => ({ '/home/u': ['.claude', 'claude-memory'], [S]: ['memory-sync.sh'] })[d] ?? null, readlink: (p) => (p === `${S}/memory-sync.sh` ? `${M}/.setup/memory-sync.sh` : null), cwd: M };
  for (const cmd of [
    'cp -a /tmp/backup/. .setup/', // the issue's command, from the repo
    'cp -a /tmp/backup/. .setup',
    `cp -a /tmp/backup/. ${M}/.setup/`,
    `cp -R /tmp/backup/. ${M}`, // a destination that holds the holder
    'cp -r /tmp/backup/. .setup/',
    'cp -rT /tmp/backup .setup',
    'cp -a -t .setup/ /tmp/backup/.',
    'install -m 644 /tmp/backup/. .setup/',
    'cp -a /tmp/backup/sub/.. .setup/', // a `..` source is the parent folder's contents
    'cp -r /tmp/x/.setup .', // a folder named like the holder lands as the holder
    `cp -r /tmp/x/.setup ${M}/`,
    // #1695: a wildcard or run-time source can carry the protected name
    'cp /tmp/backup/* .setup/', 'cp -r /tmp/backup/* .setup/', 'cp staging/memory-*.sh .setup/', 'mv -f staging/* .setup/', 'install -m 755 staging/* .setup/', 'cp -t .setup/ staging/*',
    'cp "staging/$F" .setup/', 'mv -f "staging/$F" .setup/', 'cp "$(ls -t staging/x)" .setup/', 'cp "$f" .setup/',
    'cp -r /tmp/x/.* .', `cp -r /tmp/x/.set* ${M}/`, // a dot wildcard can land as the holder
    // #1763: failure caught = GNU takes any unambiguous prefix of --target-directory, so the destination was dropped and the script overwritten
    'cp --target-dir=.setup /tmp/x/memory-sync.sh', 'cp --target-dir .setup /tmp/x/memory-sync.sh', 'mv --target=.setup /tmp/x/memory-sync.sh','install --t=.setup /tmp/x/memory-sync.sh',
    // (R1-B1 of #1801: failure caught = an option name used as the backup suffix was read as the target option, so the real destination was not judged)
    'cp -b -S --target-dir /tmp/x/notes.md .setup/memory-sync.sh', 'cp --suffix --t /tmp/x/notes.md .setup/memory-sync.sh', 'cp -S .b --target-dir=.setup /tmp/x/memory-sync.sh',
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
  // #1838: failure caught = one word of look-back read the target option as a suffix after `-S -S`, `-S.bS`, `-S --` or a `$X` that may be -S, and a full --target-directory suffix as the option, so the real destination was not judged
  assert.deepEqual(wrongRows(fake, [
    'cp -r -S -S --target-dir=/home/u /tmp/x/.', 'cp -r -S.bS --target-dir=/home/u /tmp/x/.', 'cp -r -S -S --target-dir /home/u /tmp/x/.',
    'mv -S -S --target-dir=.setup /tmp/x/memory-sync.sh', 'install -S.bS --target-dir .setup /tmp/x/memory-sync.sh', 'install -g -S --t=.setup /tmp/x/memory-sync.sh',
    'ln -f -S -S --target-dir=.setup /tmp/x/memory-sync.sh', 'ln -s -S -S --target-dir /tmp ~',
    'cp -r -S -- --target-dir=/home/u /tmp/x/.', 'cp -b -S --target-directory /tmp/x/notes.md .setup/memory-sync.sh',
    'cp $X -S --target-dir=.setup /tmp/x/memory-sync.sh',
    'install --strip- -S --target-dir=.setup /tmp/x/memory-sync.sh', 'install -b -S -d /tmp/x/memory-sync.sh .setup', // the shortest --strip-program; a suffix that spells install's directory mode
  ], ['cp -S .b --target-dir=/tmp/out .setup/memory-sync.sh', 'cp -r -S -S --target-dir=/tmp/out /tmp/x/.', 'cp -S .b /tmp/a /tmp/b']), []);
  // (R1-B3 of #1801: cp moves no shell, so a later redirect is not read in its shortened target folder)
  assert.equal(bash(`cp --target-dir ${M} /tmp/notes.md; echo x > .setup/memory-sync.sh`, { ...fake, cwd: '/tmp/w' }), 'allow');
  for (const cmd of [
    'cp --target-dir {/tmp/out,.setup/memory-sync.sh} /tmp/x/notes.md', // (R1-B4 of #1801: the first brace word is the target, the script is only read)
    'cp /tmp/notes.md .setup/', // one plain file that is not the protected name
    'cp -a /tmp/backup/. /tmp/other/', // a contents copy elsewhere
    `cp -a /tmp/backup/. ${M}/home/`,
    'cp -a .setup/. /tmp/backup/', // the holder is only read
    'cp -r /tmp/backup .setup/', // lands as .setup/backup
    'cd /tmp/staging && cp -a /tmp/template/. .', // the copy runs in the folder the cd moved to, not in the repo the session started in
    'cd /tmp/staging && cp -a /tmp/template/. ./',
    // #1695: a wildcard that cannot name the script, or a landing that is not in the script's own folder
    'cp notes/*.md .setup/', 'cp notes/* .', 'cp notes/* archive/', 'mv notes/* archive/', 'cp "$f" /tmp/out/', 'cp "notes/$F" .', 'cp "notes/$F" home/', 'cp .setup/* /tmp/backup/',
    'cp "$f" ~/', // the everyday copy of one file into home
    'cp -r notes/* .', 'rsync -a notes/* .', // a wildcard that starts with `*` never matches the dot-named holder
    'cp "$a" "$b" ~/', 'cp -r "$F" ~/', 'cp -r "$F" .', 'cp -r "${files[@]}" ~/', // a run-time name is no wildcard
    // #1763: a shortened target folder elsewhere only reads the script; rsync's --t… words are its own options
    'cp --target-dir=/tmp/out .setup/memory-sync.sh', 'rsync -a --timeout=30 /tmp/notes.md .setup/', 'rsync -a --times /tmp/notes.md .setup/',
  ]) assert.equal(bash(cmd, fake), 'allow', cmd);
  // #1735 (ln), #1736 (glob qualifiers, dot matching)
  for (const cmd of [
    'ln -sf staging/* .setup/', 'ln -f "staging/$F" .setup/', 'ln -sft .setup/ staging/*',
    'cp staging/*(N) .setup/', 'mv -f staging/*(.) .setup/', 'cp -r staging/*(/) .setup/', 'cp staging/memory-sync.sh(N) .setup/',
    'cp -r staging/*(D) ~/claude-memory/', 'cp -r staging/*(ND) .',
    'shopt -s dotglob; cp -r staging/* .', 'setopt globdots; cp -r staging/* .',
    // #1812: failure caught = zsh's other spellings of the option (any case, underscores anywhere, the letter -4) read as no dot option
    'setopt DOT_GLOB; cp -r staging/* .', 'setopt dot_glob; cp -r staging/* .', 'setopt d_otglob; cp -r staging/* .', 'setopt glob__dots; cp -r staging/* .',
    'setopt -4; cp -r staging/* .', 'set -4; cp -r staging/* .', 'setopt nullglob -4; cp -r staging/* .', 'set -e4; cp -r staging/* .',
    // (a wildcard with text after its `*` or `?` reaches the dot folder only through the merging copy's own reading)
    'cp -r staging/*etup(D) .', 'cp -r staging/?setup(D) .', 'cp -r staging/*etup(D) ~/claude-memory/', 'shopt -s dotglob; cp -r staging/*etup .', 'setopt globdots; cp -r staging/?set* .',
    'cd .setup && ln -sf ../staging/memory-sync.sh', 'cd .setup && ln -sf ../staging/*', 'cd .setup && ln -f "../staging/$F"',
    // #1874: zsh still switches it on after `--` for `setopt`, and where `--` is the name `-o` takes; a quoted `"--"` stays refused
    'set -4 -- x; cp -r staging/* .', 'set -- x; set -4; cp -r staging/* .', 'setopt -- -4; cp -r staging/* .', 'set -o -- -4; cp -r staging/* .', 'set +o -- -4; cp -r staging/* .', 'set -eo -- -4; cp -r staging/* .', 'set "--" -4; cp -r staging/* .',
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
  assert.equal(bash('cp -r staging/*etup .', { ...fake, env: { BASHOPTS: 'dotglob' } }), 'deny', 'BASHOPTS: cp -r staging/*etup .');
  for (const cmd of [
    'ln -s /tmp/notes.md .setup/', 'ln -s notes/*.md .setup/', 'ln -sf notes/* archive/', 'ln -s "$f" ~/bin/',
    'cp notes/*.md(N) .setup/', 'cp -r notes/*(N) .',
    'setopt nullglob; cp -r staging/* .', 'git log -4 && cp -r staging/* .', 'set -e; git log -4; cp -r staging/* .', // #1812: no dot option
    'set -- -4; cp -r staging/* .', 'set -x -- -4; cp -r staging/* .', // #1874: after `--`, -4 is a positional argument
    'cp -r notes/*etup . && echo "(Done)"', // a D in parentheses elsewhere on the line is not this word's qualifier
    'ln -s /tmp/notes.md', 'cd .setup && ln -s /tmp/notes.md', 'cd /tmp/out && ln -sf /tmp/staging/memory-sync.sh', 'ln -s "$F"',
    'unsetopt DOT_GLOB; cp -r staging/* .', // #1874 #1899: zsh's other spelling switches it off too
  ]) assert.equal(bash(cmd, fake), 'allow', cmd);
  // #1765: failure caught = with dot matching on (or a zsh D qualifier) `cp -r /tmp/x/* ~/` also merges a staged dot folder into the protected one in home, but only a wildcard written with a dot was read as a merge into home
  for (const cmd of [
    'shopt -s dotglob; cp -r /tmp/x/* ~/', 'setopt globdots; cp -r /tmp/x/* ~/', 'cp -r /tmp/x/*(D) ~/', 'cp -r /tmp/x/*(/D) ~/', 'cp -r /tmp/x/?onf(D) ~/', 'shopt -s dotglob; rsync -a /tmp/x/* ~/',
    'cp -r /tmp/x/.*(N) ~/',
  ]) assert.equal(bash(cmd), 'deny', cmd);
  for (const cmd of [
    'cp dir/* ~/', 'cp -r dir/* ~/', 'cp /tmp/x/*(N) ~/', 'shopt -s dotglob; cp -r /tmp/x/* /tmp/out/', 'shopt -s dotglob; cp -r /tmp/x/notes* ~/',
    // #1810: failure caught = a command that switches dot matching OFF was read as switching it on, so an everyday copy into home was refused
    'shopt -u dotglob; cp -r /tmp/x/* ~/', 'unsetopt globdots && cp -r /tmp/x/* ~/', 'cd /tmp\nsetopt no_glob_dots\ncp -r /tmp/x/* ~/',
    // #1874 #1899: zsh reads an option name in any case, with any underscores, and `dotglob` as `globdots`
    'unsetopt GLOB_DOTS; cp -r /tmp/x/* ~/', 'setopt NO_GLOB_DOTS; cp -r /tmp/x/* ~/', 'setopt No_Dot_Glob; cp -r /tmp/x/* ~/', 'unsetopt glob__dots; cp -r /tmp/x/* ~/',
    'cd /tmp; unsetopt GLOB_DOTS; cp -r /tmp/x/* ~/', 'unsetopt GLOB_DOTS && cp -r /tmp/x/* ~/', 'shopt -u dotglob\ncp -r /tmp/x/* ~/',
    'unsetopt GLOB_DOTS && cp -r /tmp/x/* ~/ 2>&1', 'unsetopt GLOB_DOTS; true & cp -r /tmp/x/* ~/',
  ]) assert.equal(bash(cmd), 'allow', cmd);
  // #1827: failure caught = `cp -a /tmp/x/sub/.. ~/` copies the CONTENTS of /tmp/x into home, as `/tmp/x/.` does, but a `..` source was counted only for a holder
  for (const cmd of ['cp -a /tmp/x/sub/.. ~/', 'cp -r /tmp/x/sub/.. ~']) assert.equal(bash(cmd), 'deny', cmd);
  assert.equal(bash('cp -a /tmp/x/sub/.. /tmp/y/'), 'allow');
  // #1848: failure caught = the same copy into home, run from home with the destination written as `$PWD`, was allowed (home was compared with the text `$PWD`)
  const atHome = { cwd: '/home/u' };
  for (const cmd of [
    'cp -a /tmp/x/. "$PWD"', 'cp -a /tmp/x/. "${PWD}/"', 'rsync -a /tmp/x/ "$PWD"', 'cp -a /tmp/x/. "$PWD/.."', 'rsync -a --delete /tmp/x/ $PWD', 'cp -a -t "$PWD" /tmp/x/.',
    'rm -rf "$PWD"', 'env -C /tmp cp -a /tmp/x/. "$PWD"', // (the shell fills $PWD in before env moves)
  ]) assert.equal(bash(cmd, atHome), 'deny', cmd);
  assert.equal(bash('cd ~ && cp -a /tmp/x/. "$PWD"'), 'deny');
  for (const cmd of [
    'cp -a /tmp/x/. "$PWD/project"', 'cp /tmp/x/notes.md "$PWD"', 'ls "$PWD"', 'PWD=/tmp/y; cp -a /tmp/x/. "$PWD"', 'cd /tmp/y && cp -a /tmp/x/. "$PWD"',
    'git status "$PWD"', 'find "$PWD" -name x', 'rsync -a "$PWD/" h:/b/', 'rsync -an --delete /tmp/x/ "$PWD"', // (home is only read, or nothing is written)
  ]) assert.equal(bash(cmd, atHome), 'allow', cmd);
  for (const cmd of ['cp -a /tmp/x/. "$PWD"', 'cp -a /tmp/x/. "${PWD}/"', 'rsync -a /tmp/x/ "$PWD"', 'rm -rf "$PWD/dist"']) assert.equal(bash(cmd), 'allow', `in a project: ${cmd}`);
  // R1-B2: failure caught = a wrapper's `-C` folder was taken for the shell's, refusing a copy into the project
  for (const cmd of ['cp -a /tmp/x/. "$PWD"', 'ditto /tmp/x "$PWD"', 'rsync -a --delete /tmp/x/ "$PWD"']) assert.equal(bash(`env -C /home/u ${cmd}`), 'allow', `env -C /home/u ${cmd}`);
  // failure caught = a wrapper inside the script of a wrapper that stands in home hid that folder, so the same copy into home passed
  for (const cmd of [
    ...['cp -a /tmp/x/.', 'rsync -a /tmp/x/', 'ditto /tmp/x'].map((c) => `env -C /home/u sh -c 'env -C /tmp ${c} "$PWD"'`),
    `sudo -D /home/u sh -c 'env -C /tmp cp -a /tmp/x/. "$PWD"'`, `cd /tmp && env -C /home/u sh -c 'env -C /tmp cp -a /tmp/x/. "$PWD"'`,
    `env -C /home/u sh <<'EOF'\nenv -C /tmp cp -a /tmp/x/. "$PWD"\nEOF`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
  // failure caught = the same with the outer folder known only at run time
  for (const outer of ['env -C "$X"', 'env -C ~-', 'env -C /home/u/a env -C ..']) {
    const cmd = `${outer} bash <<'EOF'\nenv -C /tmp cp -a /tmp/x/. "$PWD"\nEOF`;
    assert.equal(bash(cmd), 'deny', cmd);
  }
  // #1865: failure caught = the same copy into home was allowed with the destination written as `${PWD:-.}`, `${PWD%/}` or `$(pwd)`, other spellings of the folder the shell stands in
  for (const dest of ['"${PWD:-.}"', '"${PWD-/tmp/y}"', '"${PWD%/}"', '"$(pwd)"', '"$(pwd)/"', '"`pwd`"', '"$( pwd -P )"', '"$(pwd -L)"']) {
    assert.equal(bash(`cp -a /tmp/x/. ${dest}`, atHome), 'deny', `home: ${dest}`);
    assert.equal(bash(`cd ~ && cp -a /tmp/x/. ${dest}`), 'deny', `cd ~: ${dest}`);
    assert.equal(bash(`cp -a /tmp/x/. ${dest}`), 'allow', `in a project: ${dest}`);
  }
  for (const cmd of [
    'ls "$(pwd)"', 'git status "$(pwd)"', 'find "${PWD%/}" -name x', 'rsync -a "$(pwd)/" h:/b/', 'cp -a /tmp/x/. "$(pwd)/project"', 'rsync -an --delete /tmp/x/ "$(pwd)"',
    // (a PWD the line sets fills the variable's spellings; a substitution that does more than pwd is not read)
    'PWD=/tmp/y; cp -a /tmp/x/. "${PWD%/}"', 'PWD=/tmp/y; cp -a /tmp/x/. "${PWD:-.}"', 'cp -a /tmp/x/. "$(cd /tmp/y; pwd)"',
  ]) assert.equal(bash(cmd, atHome), 'allow', cmd);
  assert.equal(bash('PWD=/tmp/y; cp -a /tmp/x/. "$(pwd)"', atHome), 'deny'); // (pwd names the shell's folder whatever the variable holds)
  // #1810: failure caught = blanking the disable hid dot matching that another word switches on, or a "disable" whose words are really the arguments of an enable
  for (const cmd of [
    'shopt -u dotglob; shopt -s dotglob; cp -r /tmp/x/* ~/', 'shopt -s dotglob; shopt -u dotglob; cp -r /tmp/x/* ~/', 'shopt -$X dotglob; cp -r /tmp/x/* ~/', 'shopt -u -s dotglob; cp -r /tmp/x/* ~/',
    'shopt -s \\\nshopt -u dotglob; cp -r /tmp/x/* ~/', 'shopt -s x >&shopt -u dotglob; cp -r /tmp/x/* ~/', 'v=";shopt -u dotglob;"; shopt -s ${v:10:7}; cp -r /tmp/x/* ~/',
    // #1874 #1899: still on, or maybe on: a disable of the negated name, an enable beside the disable, a name not fully literal, and bash's own case-sensitive spellings
    'unsetopt NO_GLOB_DOTS; cp -r /tmp/x/* ~/', 'unsetopt nodotglob; cp -r /tmp/x/* ~/', 'setopt DOT_GLOB; cp -r /tmp/x/* ~/', 'unsetopt GLOB_DOTS; setopt GLOB_DOTS; cp -r /tmp/x/* ~/',
    'setopt GLOB_DOTS; unsetopt GLOB_DOTS; cp -r /tmp/x/* ~/', 'unsetopt GLOB_DOTS$X; cp -r /tmp/x/* ~/', 'shopt -u DOTGLOB; cp -r /tmp/x/* ~/', 'UNSETOPT GLOB_DOTS; cp -r /tmp/x/* ~/',
    // #1810 #1917: failure caught = a switch-off after the copy, in the background, in a pipe, behind a condition or disguised was discounted, so the copy was judged with dot matching off
    'cp -r /tmp/x/* ~/; unsetopt GLOB_DOTS', 'cp -r /tmp/x/* ~/; unsetopt globdots', 'cp -r /tmp/x/* ~/ && shopt -u dotglob', 'unsetopt GLOB_DOTS & cp -r /tmp/x/* ~/',
    'false && unsetopt GLOB_DOTS; cp -r /tmp/x/* ~/', 'cd /nope && unsetopt GLOB_DOTS; cp -r /tmp/x/* ~/', 'unsetopt GLOB_DOTS | true; cp -r /tmp/x/* ~/', 'if false; then\nunsetopt GLOB_DOTS\nfi; cp -r /tmp/x/* ~/',
    'unsetopt() { setopt "$@"; }; unsetopt globdots; cp -r /tmp/x/* ~/', 'a=(\nshopt -u dotglob\n); shopt -s "${a[2]}"; cp -r /tmp/x/* ~/', ': # "\nv=";shopt -u dotglob;"; shopt -s ${v:10:7} #"\ncp -r /tmp/x/* ~/',
    'unsetopt GLOB_DOTS && true & cp -r /tmp/x/* ~/', 'cd /tmp; unsetopt globdots && true & cp -r /tmp/x/* ~/', // (`a && b &` runs the whole list in a subshell)
  ]) assert.equal(bash(cmd), 'deny', cmd);
  assert.equal(bash('shopt -u dotglob; cp -r /tmp/x/* ~/', { env: { BASHOPTS: 'dotglob' } }), 'deny', 'BASHOPTS still counts as on');
  // R1-B1 of #1726: failure caught = `cp -r backup/job* .` merges a folder `jobs` of the source into the existing `jobs`, which holds a linked script
  const jobs = { readDir: (d) => ({ '/home/u': ['.claude', 'repo'], [S]: ['x.sh'] })[d] ?? null, readlink: (p) => (p === `${S}/x.sh` ? '/home/u/repo/jobs/x.sh' : null), cwd: '/home/u/repo' };
  for (const cmd of [
    'cp -r backup/job* .', 'cp -a backup/* .', 'rsync -a backup/job* .', 'cp -pR backup/job? .', 'cp --recursive backup/job[s] .', 'cp --archive -t /home/u/repo backup/j*',
    'cp $OPTS backup/job* .', 'cp "${OPTS[@]}" backup/job* .', // an option only known at run time may be -r
    'cp $(echo -r /x) backup/job* .', 'cp $(echo ")" /x) backup/job* .', 'cp ${OPTS:-/x} backup/job* .', 'cp -r $SRC/* .', 'cp "${a[@]}"/job* .', // #1748: a `/` inside a substitution makes no path, nor does one after several words
    'cp ${args[*]}/job* .', 'cp $*/job* .', 'cp ${*}/job* .',
    'cp $*/"nightly backup"/job* .', 'cp ${args[*]}"/job"* .', 'cp ""${*}/job* .', // quoting elsewhere in the word leaves the `$*` unquoted
    'cp $OPTS"" backup/job* .', 'cp ""$OPTS backup/job* .', 'cp ${OPTS}"" backup/job* .', // #1777: failure caught = empty quotes beside an unquoted `$OPTS` made it one plain operand, so a possible -r passed
  ]) assert.equal(bash(cmd, jobs), 'deny', cmd);
  // #1776: failure caught = a `${name}` inside the quotes made the quoted `$*` beside it look unquoted, refusing a plain copy
  for (const cmd of ['cp "$*/${subdir}"/job* .', 'cp "$f" backup/job* .', 'cp "${f}" backup/job* .']) assert.equal(bash(cmd, jobs), 'allow', cmd);
  for (const cmd of ['cp $SRC/* .', 'cp $(dirname $x)/job* .', 'cp ${SRC}/job* .', 'cp `dirname $x`/job* .', 'cp "${a[*]}"/job* .', 'cp "$*"/job* .', 'cp $SRC/"my dir"/job* .']) assert.equal(bash(cmd, jobs), 'allow', cmd); // #1748: a path is no option
  for (const cmd of ['cp -r /tmp/x/claude-mem* ~/', 'rsync -a /tmp/x/claude-mem* ~/']) assert.equal(bash(cmd, fake), 'deny', cmd);
  // R2-B1 of #1726: failure caught = GNU's `-rt DIR` (the target directory, inside a cluster) was read as no target, so the copy was checked backwards
  assert.equal(bash('cp -rt . backup/job*', jobs), 'deny', 'cp -rt . backup/job*');
  for (const cmd of [
    'cp -at .setup/ staging/memory-sync.sh', 'cp -rt.setup/ staging/*', 'install -Dt .setup/ staging/*', 'mv -ft .setup/ staging/*',
    'mv -ft /tmp/out .setup', // GNU moves the holder away
    'cp -rt /tmp/backup/. .setup/', // (macOS has no -t: the reading without it stays judged)
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
  for (const cmd of ['cp -rt /tmp/out/ staging/*', 'cp -rt .setup/ /tmp/notes.md']) assert.equal(bash(cmd, fake), 'allow', cmd);
  for (const cmd of [
    'cp backup/job* .', 'mv backup/job* .', 'git mv backup/job* .', 'install backup/job* .', // none of these merges a folder into an existing one
    'cp -r backup/doc* .', // cannot name the holder
    'cp -r "$F" .', 'cp "$F" backup/job* .', // a run-time name is no wildcard; a quoted plain operand is no option
  ]) assert.equal(bash(cmd, jobs), 'allow', cmd);
  // a trailing slash on the source is a contents copy on macOS only (BSD cp), as for the home check
  assert.equal(bash('cp -R /tmp/backup/ .setup/', { ...MAC, ...fake }), 'deny', 'macOS: trailing slash');
  assert.equal(bash('cp -R /tmp/backup/ .setup/', fake), 'allow', 'Linux: trailing slash');
});

// #1702: failure caught = `install -g deploy README.md .` is refused when `deploy/` holds a linked script: the value of -g was kept as a source, which invented the landing ./deploy. The value is dropped only where it
// surely is one; a word that is, or may be, a source stays judged.
test('#1702 the value of install -g / -o / -m is no source; a word that may be one is still judged', () => {
  const S = '/home/u/.claude/scripts';
  const fake = { readDir: (d) => ({ '/home/u': ['.claude', 'repo'], [S]: ['job.sh'] })[d] ?? null, readlink: (p) => (p === `${S}/job.sh` ? '/home/u/repo/deploy/job.sh' : null), cwd: '/home/u/repo' };
  for (const cmd of [
    'install -g deploy README.md .', 'install -m 644 -g deploy README.md .', 'install -o deploy README.md .', 'install -m deploy README.md .',
    'install --group deploy README.md .', 'install --owner deploy --mode 644 README.md .', 'install -Dm 644 -g deploy README.md .', 'install -pg deploy README.md .',
    'install -g deploy -t . README.md', 'install -m755 --group=staff --backup -g deploy README.md .', 'install --target-directory . -g deploy README.md', 'install -d -g deploy dir',
  ]) assert.equal(bash(cmd, fake), 'allow', cmd);
  for (const cmd of [
    'install -g staff x/deploy .', // a real source named like the holder
    'install README.md -g deploy .', // BSD stops at the first operand: `deploy` is a source there
    'install -S -g deploy README.md .', 'install --suffix -g deploy README.md .', 'install --strip-program -g deploy README.md .', 'install -B -g deploy README.md .', // the option before may take `-g`
    'install $OPTS -g deploy README.md .', 'install -t ~/repo -g deploy README.md', 'install -m$M -g deploy README.md .',
    'install -g deploy /tmp/x/job.sh deploy/', 'install -m 644 -g deploy /tmp/x/job.sh deploy/', // the script itself is still overwritten
    'install -g $G deploy/', // a run-time value may hold more words
    'cp -g deploy README.md .', // cp has no -g that takes a word
    'install -g deploy deploy/*', 'install -g deploy deploy/j*', // one wildcard operand expands to sources and a destination
    // R1-B1 (#1770): -T in a cluster that ends in an option with a value still makes `deploy` the file to write, not a folder to write into
    'install -T -m 644 README.md deploy', 'install -Tm 644 README.md deploy', 'install -Tg staff README.md deploy', 'install -To root README.md deploy',
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
  // BSD install's -D and -T take a value (-D destdir, -T tags), so after one `-g` may be that value and `deploy` a source
  for (const cmd of ['install -D -g deploy README.md .', 'install -T -g deploy README.md .', 'install -Dm 644 -g deploy README.md .']) assert.equal(bash(cmd, { ...MAC, ...fake }), 'deny', `macOS: ${cmd}`);
  assert.equal(bash('install -m 644 -g deploy README.md .', { ...MAC, ...fake }), 'allow', 'macOS');
});

// #1667: failure caught = `cd /tmp/staging && rsync -a --delete /tmp/assets/ .`, an ordinary deploy into a staging folder, refused because the deleting rsync was judged in the folder the session started in; and, the
// other way, reading the cd's folder where the cd is not sure (`;`, `||`, `cd -`, a folder only known at run time) would let a real deletion of the linked script's folder through.
// #1666: failure caught = `rsync --remove-source-files /tmp/notes.txt .setup/` refused because the folder that only receives was judged as a source; and, the other way, leaving that word out where it may also be a
// source, or where what lands there can replace the script, would let the script be removed or overwritten.
test('#1667 #1666 a deleting rsync is judged in the folder it runs in, and a folder that only receives is no source', () => {
  const S = '/home/u/.claude/scripts';
  const M = '/home/u/claude-memory';
  const fake = { readDir: (d) => ({ '/home/u': ['.claude', 'claude-memory'], [S]: ['memory-sync.sh'] })[d] ?? null, readlink: (p) => (p === `${S}/memory-sync.sh` ? `${M}/.setup/memory-sync.sh` : null), cwd: M };
  const verdicts = (cmds, opts = fake) => cmds.map((cmd) => [cmd, bash(cmd, opts)]);
  const all = (cmds, verdict) => cmds.map((cmd) => [cmd, verdict]);
  const open = ['cd /tmp/staging && rsync -a --delete /tmp/assets/ .', 'cd /tmp/staging && rsync -a --delete /tmp/assets/ ./'];
  assert.deepEqual(verdicts(open), all(open, 'allow'));
  const held = [
    'cd /tmp/staging; rsync -a --delete /tmp/assets/ .', // the cd may have failed
    'cd "$X" && rsync -a --delete /tmp/assets/ .',
    'cd /tmp/staging || true; rsync -a --delete /tmp/assets/ .',
    'cd /tmp/staging && cd - && rsync -a --delete /tmp/assets/ .',
    `cd /tmp/staging && rsync -a --delete /tmp/assets/ ${M}/.setup/`,
    'cd /tmp/staging && env -C "$D" rsync -a --delete /tmp/empty/ .setup/', // the folder is only known at run time: the session's folder counts too
  ];
  assert.deepEqual(verdicts(held), all(held, 'deny'));
  const away = [`cd ${M} && rsync -a --delete /tmp/empty/ .setup/`, `cd ${M}/.setup && rsync -a --delete /tmp/empty/ .`]; // the cd leads INTO the repo
  assert.deepEqual(verdicts(away, { ...fake, cwd: '/tmp' }), all(away, 'deny'));
  // #1666
  const rm = 'rsync -a --remove-source-files';
  const received = [`${rm} /tmp/notes.txt .setup/`, `${rm} /tmp/notes.txt ${M}/.setup/`, `${rm} /tmp/a.txt /tmp/b.txt .setup/`, `${rm} -- /tmp/notes.txt .setup/`];
  assert.deepEqual(verdicts(received), all(received, 'allow'));
  const kept = [
    `${rm} .setup/ /tmp/out/`, // the holder is the source
    `${rm} /tmp/x/ .setup/`, `${rm} /tmp/x/. .setup/`, `${rm} '' .setup/`, `${rm} host: .setup/`, `${rm} ~+ .setup/`, // what lands cannot be told
    `${rm} "$S" .setup/`, `${rm} /tmp/notes* .setup/`,
    `${rm} /tmp/x/.setup .`, `${rm} /tmp/memory-sync.sh .setup/`, // lands as the holder, or as the script
    `${rm} -t /tmp/memory-sync.sh .setup/`, `${rm} /tmp/memory-sync.sh .setup/ --timeout 30`, // (rsync's own words: -t takes no value, --timeout takes one)
    'rsync -a --delete --remove-source-files /tmp/notes.txt .setup/', `rsync -a --delete /tmp/notes.txt --remove-source-files .setup/`,
    `${rm} /tmp/notes.txt .setup/ /tmp/out/`, `${rm} /tmp/notes.txt .setup/ $X`, `${rm} /tmp/a {.setup/,/tmp/x/}`,
    `${rm} --files-from=l /tmp .setup/`, `${rm} -R /tmp/notes.txt .setup/`, `${rm} /tmp/notes.txt /tmp/out --unknown-option .setup/`,
    `${rm} "$D/notes.txt" .setup/`, `${rm} {/tmp/a,.setup/}`, `${rm} '/tmp/{a}' .setup/`, // a run-time word, or braces
    `${rm} /tmp/x/.review .`, `${rm} -t /tmp/x/.review .`, // lands as a protected folder
    `S=/tmp/notes.txt; ${rm} "$S" .setup/`,
    `${rm} .setup/`, `${rm} .setup/ .setup/`, `${rm} .setup .setup`,
    `${rm} .setup/notes.txt .setup/`, `${rm} .setup/notes.txt ${M}/.setup`, // the destination is where the source comes from
    `echo /tmp/a | xargs ${rm} /tmp/notes.txt .setup/`, // xargs appends words: .setup/ is not the last
    `rsync() { :; }; ${rm} /tmp/notes.txt .setup/`,
    `${rm} --partial-dir=/tmp/p /tmp/notes.txt .setup/`, `${rm} -b /tmp/notes.txt .setup/`, // an option that is not a known plain one
    `${rm} -- .setup/ /tmp/out/`, `${rm} -- /tmp/x/ .setup/`, `${rm} -- /tmp/notes.txt -b .setup/`, `${rm} -b -- /tmp/notes.txt .setup/`, // `--` changes nothing else
  ];
  // (a backup is a second file written: its folder is taken in the destination, not in the folder the command runs in, and its suffix can spell the script's name)
  const backedUp = [`${rm} --backup-dir=.setup /tmp/staging/memory-sync.sh ${M}/`, `${rm} -b --backup-dir .setup /tmp/staging/memory-sync.sh ${M}/`, `${rm} -b --suffix=.sh /tmp/staging/memory-sync ${M}/.setup/`];
  assert.deepEqual(verdicts(backedUp, { ...fake, cwd: '/tmp' }), all(backedUp, 'deny'));
  assert.deepEqual(verdicts(kept), all(kept, 'deny'));
});

// #1605: failure caught = `git mv .setup .setup-old` moves the folder that holds a linked script (the scheduled link dangles) but movesHolder only judged commands named rm / rmdir / mv, and this one is named `git`.
// The sources of a git mv (and the paths of git rm) are judged as for mv; git's own options and other git commands that merely name the folder stay open.
test('#1605 git mv (and git rm) of the folder of a link target is refused; git add and unrelated git mv stay open', () => {
  const S = '/home/u/.claude/scripts';
  const M = '/home/u/claude-memory';
  const fake = { readDir: (d) => ({ '/home/u': ['.claude', 'claude-memory'], [S]: ['memory-sync.sh'] })[d] ?? null, readlink: (p) => (p === `${S}/memory-sync.sh` ? `${M}/.setup/memory-sync.sh` : null), cwd: M };
  for (const cmd of [
    'git mv .setup .setup-old', // the issue's command, from the repo
    `git mv ${M}/.setup ${M}/.setup-old`,
    'git mv -f .setup .setup-old', 'git mv -k -v .setup x', 'git mv -- .setup x', 'git mv x .setup2 .setup /tmp/dir/',
    'git -C . mv .setup .setup-old', `git -c core.x=y -C ${M} mv .setup x`, 'git --no-pager mv .setup x',
    'git rm -r .setup', 'git rm -rf .setup',
    'git rm -r --cached --no-cached .setup', // the last of the two decides: this one deletes the files
    'git mv -f staging/memory-sync.sh .setup/', // lands as .setup/memory-sync.sh, the protected script
    'git mv staging/memory-sync.sh .setup', 'git mv a.sh staging/memory-sync.sh .setup/', 'git mv x/.setup .',
    'git mv -f staging/*.sh .setup/', 'git mv -f staging/* .setup/', 'git mv -f staging/memory-*.sh .setup', // a glob source can expand to the protected name
    'git mv -f "staging/$F" .setup/', // #1695: so can a name only known at run time
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
  for (const cmd of [
    'git mv notes old-notes', 'git mv home/a.md home/b.md', 'git mv notes .setup/', // an unrelated folder; a file INTO the holder only lands there
    'git mv notes/*.md .setup/', 'git mv notes/* .', 'git mv notes/* archive/', // a glob that cannot name the script, or lands elsewhere
    'git add .', 'git add .setup', 'git status', 'git diff -- .setup', 'git rm notes.md', 'git rm -r --cached .setup', 'git rm -r --no-cached --cached .setup', // --cached leaves the files on disk
  ]) assert.equal(bash(cmd, fake), 'allow', cmd);
});

// #1804: failure caught = `git $X rm -r .setup` deletes the folder of a linked script: the run-time word was read as the subcommand.
test('#1804 a word only known at run time before the git subcommand does not hide a git mv / rm of the folder of a link target', () => {
  const S = '/home/u/.claude/scripts';
  const M = '/home/u/claude-memory';
  const fake = { readDir: (d) => ({ '/home/u': ['.claude', 'claude-memory'], [S]: ['memory-sync.sh'] })[d] ?? null, readlink: (p) => (p === `${S}/memory-sync.sh` ? `${M}/.setup/memory-sync.sh` : null), cwd: M };
  for (const cmd of [
    'git $X status', 'git $X log', 'git $X log -- .setup', 'git $X diff -- .setup', 'git $X add .setup',
    'git $X rm notes.md', 'git $X mv notes old-notes', 'git $X rm -r --cached .setup', 'git -C "$X" status',
  ]) assert.equal(bash(cmd, fake), 'allow', cmd);
  for (const cmd of [
    'git $X rm -r .setup', 'git "$X" rm -r .setup', 'git $X mv .setup .setup-old',
    'git ${X:+--no-pager} rm -r .setup', 'git $(cat opts) rm -r .setup',
    'git --no-pager $X rm -r .setup', 'git $X --no-pager rm -r .setup', 'git $X $Y mv .setup x',
    'git $X . rm -r .setup', // X=-C: the run-time word takes the next word as its value
    'git $X mv -f staging/memory-sync.sh .setup/',
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
});

// #1837: failure caught = from outside the repository, `git $X -C REPO rm -r .setup` deletes the folder of a linked script: the -C behind the run-time word was not followed, and the word itself may name the folder.
// #1836 #1835: failure caught = a removal in another repository, or a search for the text `rm`, is refused because a word that is a harmless option or nothing was read as one that may move the command.
test('#1837 #1836 #1835 the folder and the subcommand of a git command are read past a word only known at run time', () => {
  const S = '/home/u/.claude/scripts';
  const M = '/home/u/claude-memory';
  const fake = { readDir: (d) => ({ '/home/u': ['.claude', 'claude-memory'], [S]: ['memory-sync.sh'] })[d] ?? null, readlink: (p) => (p === `${S}/memory-sync.sh` ? `${M}/.setup/memory-sync.sh` : null), cwd: M };
  const outside = { ...fake, cwd: '/tmp/work' };
  for (const cmd of [
    `git $X -C ${M} rm -r .setup`, `git $X -C ${M} mv .setup x`, `git \${CI:+--no-pager} -C ${M} rm -r .setup`,
    `git $X -C ${M}/a/b rm -r ../../.setup`, // only the literal -C leads there
    `OPTS="-C ${M}"; git $OPTS rm -r .setup`, 'git "$X" rm -r .setup', 'git $X -C "$Y" rm -r .setup',
    'git -$X . rm -r .setup', 'git --work-$X . rm -r .setup', // the option takes the next word as its value
  ]) assert.equal(bash(cmd, outside), 'deny', cmd);
  for (const cmd of [
    'git -$X . rm -r .setup', 'git --work-$X . rm -r .setup', 'git --git-dir=$X rm -r .setup', 'git ${CI:+--no-pager} rm -r .setup',
    'git $X -C ../scratch rm -r .setup', // X may be --work-tree=REPO
    'git ${CI:+-C} ../claude-memory rm -r .setup', 'git ${CI:---no-pager} . rm -r .setup', // not a harmless option or nothing
    'git $X . -p rm -r .setup', 'git $X . -c a=b rm -r .setup', // X=-C, then more of git's own options
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
  for (const cmd of [
    'git ${CI:+--no-pager} -C ../scratch rm -r .setup', 'git ${CI+-P} -C ../scratch mv .setup x', // #1836
    'git ${CI:+--no-pager} grep -n rm -- .', 'git ${CI:+--no-pager} grep rm .', 'git $X grep -n rm -- .', 'git $X log -n 3 -- rm .setup', // #1835
    'git $X rm notes.md', 'git $X mv notes old-notes', 'git --git-dir=$X status',
  ]) assert.equal(bash(cmd, fake), 'allow', cmd);
  for (const cmd of ['git $X rm -r build', 'git $X rm -r src/old', 'git $X mv a.md b.md', 'git -$X . status']) assert.equal(bash(cmd, outside), 'allow', cmd);
});

test('#1852 #1851 #1853 a git option the line itself gives, a git grep long option and ${V:+--noglob-pathspecs} are not refused as an unknown git command', () => {
  const S = '/home/u/.claude/scripts';
  const M = '/home/u/claude-memory';
  const fake = { readDir: (d) => ({ '/home/u': ['.claude', 'claude-memory'], [S]: ['memory-sync.sh'] })[d] ?? null, readlink: (p) => (p === `${S}/memory-sync.sh` ? `${M}/.setup/memory-sync.sh` : null), cwd: M };
  const outside = { ...fake, cwd: '/tmp/work' };
  for (const cmd of [
    'GIT_OPTS=--no-pager; git "$GIT_OPTS" -C /tmp/scratch rm -r .setup', // #1852: a removal elsewhere is refused although the line gives the variable one harmless option
    'export O=-P; git $O -C /tmp/scratch mv .setup x', // #1852: the same for an exported value and a move
    'git $GIT_OPTS grep --line-number rm -- .', // #1851: a search for the text `rm` is refused as a removal
    'git $X grep --color=never rm .', // #1851: the same for a long option that holds its value
    'git $GIT_OPTS grep --no-line-number rm -- .', // #1851: the same for the negated spelling of a long option
    'git ${V:+--noglob-pathspecs} -C /tmp/scratch rm -r .setup', // #1853: an option that only makes names match less is refused
  ]) assert.equal(bash(cmd, outside), 'allow', cmd);
  assert.equal(bash('O=--no-pager; git "$O" rm -r .setup', fake), 'deny', 'the proven option hides the removal in the repository');
  for (const cmd of [
    '[ -n "$Q" ] && O=--no-pager; git "$O" -C ../scratch rm -r .setup', // the assignment may not run: O may be --work-tree=REPO
    'O=--no-pager git $O -C ../scratch rm -r .setup', // a prefix assignment: the shell expands the word before it
    'O=--no-pager; O=$Z; git "$O" -C ../scratch rm -r .setup', // a second value nobody knows
    `O=--work-tree=${M}; git "$O" -C ../scratch rm -r .setup`, // a proven value that is no harmless option
    'git "$O" -C ../scratch rm -r .setup; O=--no-pager', // given only after the use
    'git $X --line-number rm -r .setup', 'git $X . $Y --line-number rm -r .setup', // the run-time word may take the grep option as its value: `rm` is then the subcommand
    'git ${V:+--icase-pathspecs} -C ../scratch rm -r .setup', // an option that widens what a name matches is not harmless
    'git ${V:+--noglob-pathspecs} rm -r .setup', // the harmless option hides the removal in the repository
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
});

// #1709: failure caught = `git mv staging/*.sh .setup/` is refused although git without -f never overwrites an existing file. Only a whole typed line that is one plain `git mv`, with the script on disk in DEST, is let through:
// any way to force it, a word that may become an option, another command on the line or a missing script would let the move replace (or create) the script.
test('#1709 a plain unforced git mv of a wildcard into the folder of an existing linked script is allowed; a move that could force or create it is refused', () => {
  const S = '/home/u/.claude/scripts';
  const M = '/home/u/claude-memory';
  const script = `${M}/.setup/memory-sync.sh`;
  const fake = { readDir: (d) => ({ '/home/u': ['.claude', 'claude-memory'], [S]: ['memory-sync.sh'] })[d] ?? null, readlink: (p) => (p === `${S}/memory-sync.sh` ? script : null), cwd: M, existsSync: (p) => p === script, typedLine: true };
  for (const cmd of [
    'git mv staging/*.sh .setup/', 'git mv -k staging/*.sh .setup', 'git mv staging/a.sh staging/*.sh .setup/', 'git mv -v -n --verbose --dry-run -- staging/memory-* .setup/',
    'git mv staging/*.sh ~/claude-memory/.setup/', `git mv staging/?.sh ${M}/.setup/`,
    'git mv -- *.sh .setup/', 'git mv -k -- ?.sh .setup/', // R1-B5 (#1770): after `--` git reads every word as a path, so a leading wildcard is no option
  ]) assert.equal(bash(cmd, fake), 'allow', cmd);
  for (const cmd of [
    'git mv -f staging/*.sh .setup/', 'git mv -kf staging/*.sh .setup/', 'git mv --force staging/*.sh .setup/', 'git mv --forc staging/*.sh .setup/', 'git mv staging/*.sh .setup/ -f',
    'git mv $OPTS staging/*.sh .setup/', 'git mv *.sh .setup/', 'git mv ?f staging/*.sh .setup/', 'git mv "staging/$F" .setup/', // a word that may be -f
    'git mv staging/memory-sync.sh .setup/', 'git mv staging/*.sh staging/memory-sync.sh .setup/', // a name written out stays refused
    'git mv *.sh -- .setup/', 'git mv -f -- *.sh .setup/', 'git mv -- *.sh .setup/ && true',
    'git mv staging/*.sh .setup/ && true', './x.sh; git mv staging/*.sh .setup/', 'git mv staging/*.sh .setup/\ntrue', 'git -C . mv staging/*.sh .setup/', // not one plain git mv alone on the line
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
  const plain = 'git mv staging/*.sh .setup/';
  assert.equal(bash(plain, { ...MAC, ...fake }), 'allow', 'macOS');
  const alias = { ...fake, existsSync: (p) => p === script || p === `${M}/alias`, realpath: (p) => (p === `${M}/alias` ? `${M}/.setup` : p) };
  assert.equal(bash('git mv staging/*.sh alias/', alias), 'deny', 'DEST reached through a link');
  assert.equal(bash(plain, { ...fake, existsSync: () => false }), 'deny', 'the script is missing: the move would create it');
  assert.equal(bash(plain, { ...fake, typedLine: false }), 'deny', 'not the typed line: a script may do more around it');
  const two = { ...fake, readDir: (d) => (d === S ? ['memory-sync.sh', 'other.sh'] : fake.readDir(d)), readlink: (p) => (p === `${S}/other.sh` ? `${M}/.setup/other.sh` : fake.readlink(p)) };
  assert.equal(bash(plain, two), 'deny', 'a second linked script in DEST is missing');
  const folder = { ...fake, readDir: (d) => (d === script ? [] : fake.readDir(d)) };
  assert.equal(bash(plain, folder), 'deny', 'the link target is a folder, not a plain file');
});

// #1715: failure caught = the list of folders a line may be in holds 32 and dropped the rest without a word, so a line with enough `cd`s (five relative ones double the list past 32)
// that then walks into a protected folder wrote or removed there unjudged. A full list is an unknown directory: writes are refused, reads and test runs stay open.
test('#1715 a line that moves through more directories than the guard follows is judged as one in an unknown directory', () => {
  const home = { cwd: '/home/u' };
  const rel = Array.from({ length: 5 }, (_, i) => `cd d${i}; `).join('');
  const abs = (n) => Array.from({ length: n }, (_, i) => `cd /tmp/d${i}; `).join('');
  const into = 'cd ~; cd .claude; cd pipeline; ';
  for (const fill of [rel, abs(40)]) {
    for (const w of ['echo x > a.mjs', 'rm -rf bin']) assert.equal(bash(`${fill}${into}${w}`, home), 'deny', `${fill}${into}${w}`);
    for (const r of ['cat a.mjs', 'git status', 'npm test']) assert.equal(bash(`${fill}${r}`, home), 'allow', `${fill}${r}`);
    const { reason } = evaluateBashForFiles(`${fill}${into}echo x > a.mjs`, { ...LINUX, ...home });
    assert.match(reason, /more directories than the guard follows \(32\).*one absolute cd/);
    assert.doesNotMatch(reason, /known only at run time/);
  }
  // (at the cap nothing is dropped, so an ordinary write is judged where it lands)
  assert.equal(bash(`${abs(31)}echo x > out.txt`), 'allow');
  // a directory only a command's own option names does not move the shell: however many there are, the line's directory stays known (failure: an ordinary write after six `git -C` is refused)
  const many = `${['api', 'web', 'core', 'tools', 'docs'].map((d) => `git -C ${d} status --short; `).join('')}git -C cli status --short`;
  for (const l of [`${many} > status.txt`, `${many}; cd app; echo x > out.txt`, `${many}; cd app; env -C sub script -q x.log ls`]) assert.equal(bash(l), 'allow', l);
  // (and a cd after them is still judged: failure: the full list of option directories crowds out the folder the shell walks into)
  assert.equal(bash(`${many}; ${into}echo x > a.mjs`, home), 'deny');
  // so is the folder a later command's own option names, with room left or a full list (failure: it was dropped, so the write below it was read only against the other folders)
  const optFill = Array.from({ length: 40 }, (_, i) => `git -C /tmp/d${i} status`).join('; ');
  for (const pre of [many, optFill]) for (const w of ['cp /tmp/x pipeline/a.mjs', 'rm -rf pipeline']) assert.equal(bash(`${pre}; env -C ~/.claude ${w}`), 'deny', `${pre}; ${w}`);
  // R2-B1: six `git -C` leave room for the folder a sourced file walks into (failure: the write in /tmp is refused as if its folder were unknown)
  const enter = { existsSync: (p) => p === '/repo/enter.sh', readText: (p) => (p === '/repo/enter.sh' ? 'cd /tmp\n' : null) };
  assert.equal(bash(`${many}; . /repo/enter.sh; echo x > out.txt`, enter), 'allow');
  // the cds of a sourced file fill the same list: the folder it ends in is the dropped one
  const files = { '/repo/fill.sh': `${abs(40)}cd ~/.claude/pipeline\n` };
  const opts = { existsSync: (p) => p in files, readText: (p) => files[p] ?? null };
  assert.equal(bash('source fill.sh; echo x > a.mjs', opts), 'deny');
  assert.equal(bash('source fill.sh; ls', opts), 'allow');
  // R4-F1: a full list is not a run-time cd: a chain of `&&` still pins the folder a command runs in, also in a script the line runs (failure: moving the home folder away from `/` is allowed)
  const chain = `${Array.from({ length: 5 }, (_, i) => `cd ./d${i} && `).join('')}cd / && mv home /tmp/x`;
  const run = { existsSync: (p) => p === '/repo/away.sh', readText: (p) => (p === '/repo/away.sh' ? `${chain}\n` : null) };
  for (const l of [chain, `${abs(40)}bash /repo/away.sh`]) assert.equal(bash(l, run), 'deny', l);
});

const times = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join('');

// #1761: failure caught = 40 absolute cds (or `git -C`) filled the list and the later cd into a checkout was dropped, so the installer run there was allowed, as was moving the home folder away from `/`
test('#1761 a full directory list hides neither an absolute cd nor the installer behind a relative path', () => {
  const co = { existsSync: (p) => p === GUARD_IN_CHECKOUT };
  const rel = times(6, (i) => `cd d${i}; `);
  const into = `cd ${CHECKOUT}; node install.mjs`;
  for (const n of [40, 2000]) assert.equal(bash(`${times(n, (i) => `cd /tmp/d${i}; `)}${into}`, co), 'deny', `${n} cds`);
  assert.equal(bash(`${times(40, (i) => `git -C /tmp/d${i} status; `)}${into}`, co), 'deny', '40 git -C');
  assert.equal(bash(`${times(5, (i) => `cd d${i}; `)}cd /; mv home /tmp/x`), 'deny');
  assert.equal(bash(`${rel}cd home/u/Claude/claude-pipeline; node install.mjs`, { ...co, cwd: '/' }), 'deny');
  for (const w of ['node build.mjs', 'cat install.mjs', 'npm test', 'npm run build', 'node install.mjs --check', 'node /tmp/x/install.mjs']) assert.equal(bash(rel + w, co), 'allow', w);
  // a list a sourced file fills is known to the pass that judges the loop again (failure: the installer named after it is allowed)
  const filled = { existsSync: (p) => p === '/repo/fill.sh', readText: (p) => (p === '/repo/fill.sh' ? rel.replaceAll('cd ', 'cd ./') : null) };
  assert.equal(bash('for i in 1; do source fill.sh; echo install.mjs; done', filled), 'deny');
  // very many option directories on one command end in a verdict, not a hang (a hook past its timeout is allowed)
  assert.equal(bash(`git ${times(8000, (i) => `-C /t/${i} `)}status`), 'deny');
  // every word is read against every listed directory, so a line with a great many of both is refused before those passes (failure: the hook runs past its timeout and the line is allowed)
  const huge = `${times(300, (i) => `cd /tmp/d${i}; `)}rm -rf ${times(3000, (i) => `o${i} `)}`;
  assert.match(evaluateBashForFiles(huge, { ...LINUX, cwd: '/repo' }).reason, /too many directories to check/);
});

// #1753: failure caught = six `(cd pkg && …)` groups were joined to each other, filled the list, and a harmless relative write was refused
test('#1753 a cd inside a subshell or substitution is not joined to the commands after its group', () => {
  const groups = times(6, (i) => `(cd p${i} && git pull); `);
  for (const l of [`${groups}echo x > out.txt`, times(6, (i) => `(cd p${i} && git pull && echo x > log); `), `echo ${times(6, (i) => `$(cd p${i} && pwd) `)}> out.txt`]) assert.equal(bash(l), 'allow', l);
  for (const l of [
    '(cd ~/.claude; (cd pipeline; rm -rf bin))', '(cd ~/.claude; cd pipeline; echo x > a.mjs)', '{ cd ~/.claude; }; cd pipeline; rm -rf bin', `${groups}cd ~; cd .claude; cd pipeline; echo x > a.mjs`,
    'for i in 1; do (cd ~/.claude); cd pipeline; rm -rf bin; done', 'f() (cd ~/.claude); cd pipeline; rm -rf bin',
    '(cd ~/.claude); (rm -rf pipeline)', // (the directory stays listed for every check)
  ]) assert.equal(bash(l, { cwd: '/home/u' }), 'deny', l);
  // PowerShell and cmd.exe have no subshell: a cd in parentheses lasts (failure: the folders below it were not listed)
  for (const sh of ['pwsh -c', 'pwsh.exe -c', 'powershell -Command', 'iex', 'env pwsh -c']) assert.equal(bash(`${sh} '(cd ~); cd .claude; cd pipeline; rm -r bin'`), 'deny', sh);
  assert.equal(bash('cmd /c "(cd C:/Users/u) & cd .claude & cd pipeline & rmdir /s /q bin"', { ...WIN, cwd: 'C:/repo' }), 'deny');
});

// #1760: failure caught = six `env -C x pwd` filled the list and a redirect in the repository was refused; a wrapper's directory must still be joined to what its own script runs
test('#1760 a wrapper directory is not joined to the other commands\' directories', () => {
  assert.equal(bash(`${['api', 'web', 'core', 'tools', 'docs', 'cli'].map((d) => `env -C ${d} pwd; `).join('')}echo x > status.txt`), 'allow');
  for (const l of [
    "env -C ~/.claude sh -c 'cd pipeline; rm -rf bin'", "env -C ~/.claude sh -c 'env -C pipeline rm -rf bin'", 'env -C ~/.claude env -C pipeline rm -rf bin',
    "env -C ~/.claude sh -c 'git -C pipeline clean -fdx'", "env -C .claude sh -c 'git -C pipeline clean -fdx'",
    // (two wrapper folders apply one after the other, under sudo and in a wrapper's own script too)
    'sudo -D /home/u/.claude env -C pipeline rm -rf bin', "env -C /tmp sh -c 'env -C /home/u/.claude env -C pipeline rm -rf bin'",
  ]) assert.equal(bash(l, { cwd: '/home/u' }), 'deny', l);
});

// #1752: failure caught = `cd ..; …six cds…; ls` was refused as a write through `..` because the protected folders held more than 64 subdirectories
test('#1752 a line that only changes directory and reads is not walked through the protected subdirectories', () => {
  const many = { readDir: (d) => (d === '/home/u/.claude/pipeline' ? Array.from({ length: 80 }, (_, i) => `s${i}`) : d.startsWith('/home/u/.claude/pipeline/') ? [] : null) };
  const chain = 'cd ..; cd work; cd frontend; cd src; cd ui; cd components; cd forms; ';
  assert.equal(bash(`${chain}ls`, many), 'allow');
  for (const w of ['echo x > a', 'rm -rf bin', './x.sh', 'ls > a']) assert.equal(bash(`${chain}${w}`, many), 'deny', w);
});

// cp #1697: failure caught = `git rm -r :/.setup` (git's pathspec magic, or a pathspec list read from a file) deleted the folder of a link target, because every word was read as a plain path.
test('#1697 git rm reads pathspec magic and --pathspec-from-file when it asks whether the folder of a link target is removed', () => {
  const S = '/home/u/.claude/scripts';
  const M = '/home/u/claude-memory';
  const repos = [M, `${M}/vendor`, '/home/u/other'];
  const fake = { readDir: (d) => ({ '/home/u': ['.claude', 'claude-memory'], [S]: ['memory-sync.sh'] })[d] ?? null, readlink: (p) => (p === `${S}/memory-sync.sh` ? `${M}/.setup/memory-sync.sh` : null), cwd: M,
    existsSync: (p) => repos.some((r) => p === `${r}/.git`), readText: (p) => (repos.some((r) => p === `${r}/.git/config`) ? '' : null) };
  for (const [cmd, cwd = M] of [
    ['git rm -r :/.setup'], ["git rm -r ':(top).setup'"], ["git rm -r ':(glob).setup/**'"], ["git rm -r ':(top,icase).SETUP'"],
    ["git rm -r ':!notes'"], ['git rm -r :'], // (exclusions alone, and a lone `:`, select everything here)
    ['git rm -r :/.setup/memory-sync.sh'], ["git rm ':(top)*sync.sh'"], // (without glob magic git's `*` crosses `/`)
    ['git rm -r --pathspec-from-file=list.txt'], ['git rm -r --pathspec-from-file list.txt'], ['git rm -r --pathspec-from=list.txt'],
    ['git rm -r :/.setup', `${M}/home`], ['git rm -r --pathspec-from-file=list.txt', `${M}/home`], // (top is the repository's, not the cwd)
    ["git rm '*.sh'"], ["git rm -- '*sync.sh'"], // R1-B2: a plain pathspec's `*` crosses `/` too
  ]) assert.equal(bash(cmd, { ...fake, cwd }), 'deny', `${cwd}: ${cmd}`);
  for (const [cmd, cwd = M] of [
    ['git rm :/notes.md'], ["git rm -r ':(top)notes'"], ["git rm -r notes ':!.setup'"], ["git rm -r ':(glob)notes/*'"],
    ["git rm -r --cached ':/.setup'"], ['git rm -r --cached --pathspec-from-file=list.txt'],
    ['git rm -r :/.setup', '/home/u/other'], ['git rm --pathspec-from-file=list.txt', '/home/u/other'], ['git rm -r :/.setup', `${M}/vendor`],
    ["git rm '*.sh'", '/home/u/other'], ['git rm *.md'], ["git rm 'notes/*.sh'"], ["git rm --cached '*.sh'"],
  ]) assert.equal(bash(cmd, { ...fake, cwd }), 'allow', `${cwd}: ${cmd}`);
  // no repository found (or its root may be moved): every folder above the cwd may be the top
  assert.equal(bash('git rm -r :/.setup', { ...fake, cwd: `${M}/home`, existsSync: () => false }), 'deny');
  // R1-B1: --literal-pathspecs turns magic off, so `:archive` is the folder of that name
  const literal = { ...fake, readlink: (p) => (p === `${S}/memory-sync.sh` ? `${M}/:archive/memory-sync.sh` : null) };
  assert.equal(bash('git --literal-pathspecs rm -r :archive', literal), 'deny');
});

// #1722: failure caught = `git rm "$HOME/…/*.sh"`, `git rm '.setup?memory-sync.sh'`, `git rm '*\.sh'` or `git --icase-pathspecs rm -r .SETUP` deleted the linked script, because git reads these pathspecs more widely than the guard did.
test('#1722 git rm reads a variable or un-normalised path before a wildcard, `?` / `[…]` across `/`, a backslash escape and the icase switch as git does', () => {
  const S = '/home/u/.claude/scripts';
  const M = '/home/u/claude-memory';
  const repos = [M, '/home/u/other'];
  const fake = { readDir: (d) => ({ '/home/u': ['.claude', 'claude-memory'], [S]: ['memory-sync.sh'] })[d] ?? null, readlink: (p) => (p === `${S}/memory-sync.sh` ? `${M}/.setup/memory-sync.sh` : null), cwd: M,
    existsSync: (p) => repos.some((r) => p === `${r}/.git`), readText: (p) => (repos.some((r) => p === `${r}/.git/config`) ? '' : null) };
  for (const cmd of [
    'git rm "$HOME/claude-memory/*.sh"', 'git rm "${HOME}/claude-memory/*sync.sh"', `git rm '/home/u/./claude-memory/*.sh'`, `git rm '/home/u//claude-memory/*.sh'`, `git rm '/home/u/x/../claude-memory/*.sh'`,
    "git rm '.setup?memory-sync.sh'", "git rm '.setup[/]memory-sync.sh'", "git rm ':(top).setup?memory-sync.sh'", "git rm ':/.setup[/]memory-sync.sh'",
    "git rm '*\\.sh'", "git rm '*sync\\.sh'", "git rm ':/*\\.sh'", "git rm '.setup\\?memory-sync.sh'",
    "git rm '*syn[c\\]].sh'", "git rm ':(glob).setup/memory-syn[c\\]].sh'", "git rm '*syn[!\\]].sh'", // git reads `\]` inside a bracket as a member, not its end
    'git --icase-pathspecs rm -r .SETUP', 'git --icase-pathspecs rm .SETUP/MEMORY-SYNC.SH', "git --icase-pathspecs rm '*SYNC.SH'", "git --icase-pathspecs rm ':(glob).SETUP/*'",
    'git --icase-pathspecs rm -r "$HOME/claude-memory/.SETUP"', 'git rm -r ":(icase)$HOME/claude-memory/.SETUP"', 'git --glob-pathspecs --icase-pathspecs rm -r .SETUP', 'git --noglob-pathspecs --icase-pathspecs rm -r .SETUP',
    'GIT_ICASE_PATHSPECS=1 git rm -r .SETUP', 'export GIT_ICASE_PATHSPECS=1 && git rm -r .SETUP', 'env GIT_ICASE_PATHSPECS=1 git rm -r .SETUP', 'GIT_ICASE_PATHSPECS=1; export GIT_ICASE_PATHSPECS; git rm -r .SETUP',
    'git rm "$PWD/*.sh"', 'git rm "${PWD}/*.sh"', 'git -C home rm "$PWD/*.sh"', // $PWD is the shell's folder, not -C's
    // PR #1766: the brackets and escapes a variable brings in are read after it is expanded
    "P='*syn[c\\]].sh'; git rm \"$P\"", "P='*\\.sh'; git rm \"$P\"", "P='*syn[!\\]].sh'; git rm -- \"${P}\"", "P='memory-syn[c\\]].sh'; git rm \":(glob).setup/$P\"",
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
  for (const cmd of [
    'git rm "$HOME/other/*.sh"', "git rm 'a?b.md'", "git rm '[ab].md'", "git rm '*\\.sh'", 'git --icase-pathspecs rm -r .SETUP', 'GIT_ICASE_PATHSPECS=1 git rm -r .SETUP',
  ]) assert.equal(bash(cmd, { ...fake, cwd: '/home/u/other' }), 'allow', `other: ${cmd}`);
  for (const cmd of [
    "git rm 'notes?.md'", "git rm 'notes/[ab]?.sh'", "git rm 'notes\\.md'", 'git rm "$HOME/claude-memory/notes/*.sh"', // cannot reach the script
    'git rm -r .SETUP', 'git --icase-pathspecs rm -r readme', 'git --icase-pathspecs rm NOTES.md', // without the switch another name; with it, only the name it spells in another case
    "git rm -r '\\.setup'", 'git rm "$PWD/notes/*.sh"', // an escape makes a pattern, which names files, never a folder
    "git rm --cached '.setup?memory-sync.sh'", "git rm 'notes/[a\\]].md'", "P='notes/[a\\]].md'; git rm \"$P\"",
  ]) assert.equal(bash(cmd, fake), 'allow', cmd);
  // PR #1766 R1-B1: the variable already exported before the line runs counts as the switch does
  assert.equal(bash('git rm -r .SETUP', { ...fake, env: { GIT_ICASE_PATHSPECS: '1' } }), 'deny');
});

// #1703: failure caught = `ditto /tmp/backup .setup` merges the CONTENTS of the backup into the folder of a linked script and replaces memory-sync.sh (macOS ditto never lands a source folder as a subfolder).
test('#1703 a ditto into the folder of a link target, or a folder above it, is refused; a proven plain file, a subfolder and the folder as a source stay open', () => {
  const S = '/home/u/.claude/scripts';
  const M = '/home/u/claude-memory';
  const fake = { readDir: (d) => ({ '/home/u': ['.claude', 'claude-memory'], [S]: ['memory-sync.sh'] })[d] ?? null, readlink: (p) => (p === `${S}/memory-sync.sh` ? `${M}/.setup/memory-sync.sh` : null), cwd: M,
    readText: (p) => ([`${M}/notes.md`, `${M}/two.md`, '/tmp/notes.md'].includes(p) ? 'x' : null) };
  for (const cmd of [
    'ditto /tmp/backup .setup', 'ditto /tmp/backup .setup/', `ditto /tmp/backup ${M}/.setup`, // the issue's command
    `ditto /tmp/backup ${M}`, 'ditto /tmp/backup .', 'ditto /tmp/backup ..', 'ditto /tmp/backup ~', // folders above it
    'ditto /tmp/a /tmp/b .setup', 'ditto notes.md /tmp/backup .setup',
    'ditto -V --norsrc /tmp/backup .setup', 'ditto --arch arm64 /tmp/backup .setup', 'ditto -- /tmp/backup .setup',
    // options may follow the operands, and their values are not the destination
    'ditto /tmp/backup .setup --arch arm64', 'ditto /tmp/backup .setup -arch arm64', 'ditto /tmp/backup .setup --zlib 5', 'ditto /tmp/backup .setup --bom /tmp/x.bom -V',
    'ditto -x -k /tmp/a.zip .setup', 'ditto -xk notes.md .setup', // extraction: a source file is an archive
    // no proof that every source is a plain file
    'ditto missing.md .setup/', 'ditto "$F" .setup/', 'ditto *.md .setup/', 'cd /tmp/staging && ditto notes.md /home/u/claude-memory/.setup',
    'rm notes.md && mv /tmp/backup notes.md && ditto notes.md .setup/', 'echo x | xargs -I notes.md ditto notes.md .setup/',
    'D=.setup; ditto /tmp/backup "$D"', 'cd "$X" && ditto /tmp/backup .',
    'ditto /tmp/backup --bom -- .setup --arch arm64', 'ditto /tmp/backup --bom -- .setup', // `--` is the value of --bom, not the end of the options
    '. /tmp/prep.sh && ditto notes.md .setup/', 'source /tmp/prep.sh && ditto notes.md .setup/', // #1839: a sourced script may turn the proven file into a folder
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
  for (const cmd of [
    'ditto /tmp/backup /tmp/other', 'ditto /tmp/backup notes', 'ditto /tmp/backup .setup/backup', 'ditto -x -k /tmp/a.zip /tmp/out', 'cd /tmp/staging && ditto /tmp/template .',
    'ditto .setup /tmp/backup', 'ditto .setup /tmp/backup --arch arm64', 'ditto -c -k .setup /tmp/a.zip', // the holder is only read
    'ditto notes.md .setup/', 'ditto -V --norsrc notes.md two.md .setup', 'ditto /tmp/notes.md .setup', 'cd .setup && ditto ../notes.md .', 'ls && ditto notes.md .setup/', 'ditto -V -- notes.md .setup/',
  ]) assert.equal(bash(cmd, { ...fake, readText: (p) => fake.readText(p) ?? (p === `${M}/.setup/../notes.md` ? 'x' : null) }), 'allow', cmd);
  // #1843: failure caught = with no linked script on the machine, a ditto that fills home itself (a staged `.claude` with it) was not checked at all
  for (const cmd of ['ditto /tmp/x ~', 'ditto /tmp/x /home/u', 'ditto -x -k a.zip ~', 'ditto /tmp/x /home', 'cd ~ && ditto /tmp/x .', 'cd ~ && ditto /tmp/x "$PWD"']) assert.equal(bash(cmd), 'deny', `no links: ${cmd}`);
  for (const cmd of ['ditto /tmp/x /tmp/y', 'ditto /tmp/x .', 'ditto /tmp/x ~/project', 'ditto ~/project /tmp/x']) assert.equal(bash(cmd), 'allow', `no links: ${cmd}`);
  assert.equal(bash('ditto /tmp/notes.md ~', { readText: (p) => (p === '/tmp/notes.md' ? 'x' : null) }), 'allow', 'no links: one plain file');
});

// #1694 #1724: failure caught = `git mv -n` / `git rm --dry-run`, which only report, were refused as the move or removal they preview.
// #1786 #1907: ... also next to another command's data-file redirect, or with an absolute or non-ASCII folder; the preview's own lines must never reach a file or a shell.
test('#1694 #1724 a sure git mv / git rm preview of the folder of a link target is allowed; anything that may run for real is refused', () => {
  const S = '/home/u/.claude/scripts';
  const M = '/home/u/claude-memory';
  const fake = { readDir: (d) => ({ '/home/u': ['.claude', 'claude-memory'], [S]: ['memory-sync.sh'] })[d] ?? null, readlink: (p) => (p === `${S}/memory-sync.sh` ? `${M}/.setup/memory-sync.sh` : null), cwd: M,
    existsSync: (p) => p === `${M}/.git`, readText: (p) => (p === `${M}/.git/config` ? '' : null) };
  for (const cmd of [
    'git mv -n .setup .setup-old', 'git mv --dry-run .setup .setup-old', 'git mv .setup .setup-old -n', 'git mv --dry .setup x', 'git -C . mv -kn .setup x', 'git mv -n staging/memory-sync.sh .setup/',
    'git rm --dry-run -r .setup', 'git rm -rn .setup', 'git rm -n -r .setup', 'git rm -fnr .setup', 'git rm .setup -r --d', 'git rm --no-dry-run -n -r .setup',
    'git rm -n -r --pathspec-from-file=list.txt', 'git rm -r --pathspec-from-file list.txt -n', 'git rm -n -r :/.setup', "git rm -n '*.sh'", 'git rm -n -r "$HOME/claude-memory/.setup"',
    'git rm -n -r --pathspec-from-file "$HOME/list.txt"',
    'git --no-pager rm -n -r .setup', 'git -C /home/u/claude-memory rm -n -r .setup', 'git -C "$HOME/claude-memory" rm -n -r .setup', 'git rm -n -r -- .setup *.md', 'git rm -n -r ~/claude-memory/.setup', "git rm -n ':(glob).setup/**'",
    'export PATH=/opt/homebrew/bin:$PATH; git rm -n -r .setup',
    // PR #1766 R3-B1: every match of a glob behind a literal folder starts with that folder, so none is --no-dry-run
    'git rm -n -r .setup docs/*.md', 'git rm -n -r .setup ./*.md', 'git mv -n .setup docs/v? x',
    "git rm -n -r .setup $'a b.md'",
    'git rm -n -r .setup "Project Notes"/*.md', 'git rm -n -r .setup ""docs/*', 'git rm -n -r .setup docs/"x"*', 'git rm -n -r .setup Project\\ Notes/*.md', // R4-B1: quoting changes nothing about that
    // R3-B2: the switches that only change how git reads names
    'git --literal-pathspecs rm --dry-run -r -- .setup', 'git --glob-pathspecs rm -n -r .setup', 'git --noglob-pathspecs rm -n -r .setup', 'git --icase-pathspecs rm -n -r .setup', 'git --no-pager --literal-pathspecs -C . rm -n -r .setup',
    'git rm -n -r .setup | head', 'git rm -n -r .setup | grep x', 'git rm -n -r .setup && echo ok', 'git rm -n -r .setup; git status', 'git rm -n -r .setup 2>&1 | head', 'git rm -n -r .setup > /dev/null',
    // #1734: a word wholly in double quotes that starts with a literal folder, with plain `$NAME` / `${NAME}` after it, is one word and no option
    'git mv -n "staging/$F" .setup/', 'git mv --dry-run "staging/${F}" .setup/', 'git rm -n -r .setup "docs/$F"', 'git rm -n -r .setup "My Notes/$A-${B}.md"',
    // #1907: the folder may be absolute, or hold non-ASCII letters
    'git mv -n "/home/u/claude-memory/staging/$F" .setup/', 'git mv -n "résumés/$F" .setup/', 'git rm -n -r .setup "/home/u/docs/${F}.md"',
    // #1786: an earlier command may keep its own output in a data file
    'git status --short > /tmp/status.txt && git rm -n -r .setup', 'git status --short > /tmp/status.txt; git rm -n -r .setup', 'git log --oneline >> /tmp/log.txt; git mv -n .setup x',
    // #1914: the braces of a plain `${NAME}` are no shell group, so both of the above may stand on one line
    'git status --short > /tmp/status.txt && git rm -n -r .setup "/home/u/docs/${F}.md"', 'git status --short > /tmp/status.txt; git mv -n "staging/${F}" .setup/',
  ]) assert.equal(bash(cmd, fake), 'allow', cmd);
  for (const cmd of [
    // #1734: without -n it is the move itself, and the last of -n / --no-dry-run still decides
    'git mv "staging/$F" .setup/', 'git mv -n --no-dry-run "staging/$F" .setup/',
    // ... may be several words, or an option: unquoted or partly quoted, no literal folder first, a list, an operator or a substitution
    'git mv -n staging/$F .setup/', 'git mv -n "staging/"$F .setup/', 'git mv -n staging/"$F" .setup/', 'git mv -n ""$X .setup/', 'git rm -n -r .setup "$F"', 'git rm -n -r .setup "-x/$F"', 'git rm -n -r .setup "$D/x"', 'git rm -n -r .setup "docs$F"',
    'git rm -n -r .setup "docs/$@"', 'git rm -n -r .setup "docs/$*"', 'git rm -n -r .setup "docs/${a[@]}"', 'git rm -n -r .setup "docs/${a[*]}"', 'git rm -n -r .setup "docs/$a[@]"', 'git rm -n -r .setup "docs/${F:-x}"', 'git rm -n -r .setup "docs/${!F}"', 'git rm -n -r .setup "docs/$=F"',
    'git rm -n -r .setup "docs/$(cat f)"', 'git rm -n -r .setup "docs/`cat f`"',
    // ... the same text must be quoted in every place it stands, and no substitution in another word may make it look quoted
    'git rm -n -r .setup "docs/$F" docs/$F', 'git rm -n -r .setup docs/$F -- "$( " "docs/$F" " )"',
    'git rm -n -r .setup docs/$F -- "`echo " "docs/$F" " `"', 'git rm -n -r --ignore-unmatch .setup docs/$F -- "`: " "docs/$F" " `x"',
    // ... not a value of --pathspec-from-file, nor of -C
    'git rm -n -r --pathspec-from-file "docs/$F" .setup', 'git rm -n -r --pathspec-from-file="docs/$F" .setup', 'git -C "docs/$F" rm -n -r .setup',
    // the last of the three decides
    'git rm -n --no-dry-run -r .setup', 'git rm --dry-run --no-d -r .setup', 'git mv -n --no-dry-run .setup x', 'git rm -n --no -r .setup',
    // not an option: a path after `--`, the list file
    'git rm -r -- -n .setup', 'git rm -r .setup -- --dry-run', 'git rm -r --end-of-options -n .setup', 'git mv -- -n .setup x', 'git rm -r --pathspec-from-file -n .setup',
    // a word that may be --no-dry-run when it runs
    'git rm -n $X -r .setup', 'git rm -n "$X" -r .setup', 'git rm -n -r .setup "$@"', 'git rm -n $(cat f) -r .setup', 'git rm -n {--no-dry-run,-r} .setup', 'git rm -n -r * .setup',
    'git rm -n -r --pathspec-from-file $LIST', 'echo --no-dry-run | xargs git rm -n -r .setup', 'echo --no-dry-run | xargs git mv -n .setup x',
    'git() { command git "$1" --no-dry-run "${@:2}"; }; git rm -n -r .setup', // a redefined git may drop the preview
    // the rest of the line, and the other checks, are judged on their own
    'git rm -n -r .setup && git rm -r .setup', 'git rm -n -r .setup; git mv .setup x', 'git rm -n .setup/memory-sync.sh',
    // PR #1766 R1-F1: a preview prints runnable `rm '...'` lines, so nothing on the line may run them or keep them in a file
    'git rm -n -r .setup | sh', 'eval "$(git rm -n -r .setup)"', 'git rm -n -r .setup > /tmp/p.sh; sh /tmp/p.sh', 'git rm -n -r .setup > /tmp/p.sh; . /tmp/p.sh',
    'git rm -n -r .setup | source /dev/stdin', 'source <(git rm -n -r .setup)', 'bash -c "git rm -n -r .setup" | sh', 'eval "git rm -n -r .setup" | sh', '(git rm -n -r .setup) | sh',
    'git rm -n -r .setup > /tmp/p.sh', 'git rm -n -r .setup >> /tmp/p.sh', 'git rm -n -r .setup | cat > /tmp/p.sh', '{ git rm -n -r .setup; } > /tmp/p.sh',
    // the list-file value may be several words when it runs, quoted or not
    'git rm -n -r --pathspec-from-file "$@"', 'git rm -n -r --pathspec-from-file "${a[@]}"', 'git rm -n -r --pathspec-from-file ""$X', 'git rm -n -r --pathspec-from-file ""*',
    'X="l --no-dry-run"; git rm -n -r --pathspec-from-file ""$X .setup',
    'git rm -n -r .setup | uniq - /tmp/p.sh', 'git rm -n -r .setup | sort -o /tmp/p.sh',
    // PR #1766: a pager is a program that receives the runnable lines; no global option but --no-pager and -C <literal dir>
    'git -p -c core.pager=sh rm -n -r .setup', 'GIT_PAGER=sh git -p rm -n -r .setup', 'git -p rm -n -r .setup', 'git --paginate rm -n -r .setup', 'git -c pager.rm=sh rm -n -r .setup', 'git --config-env=pager.rm=X rm -n -r .setup',
    'git -C "$D" rm -n -r .setup', 'git --exec-path=/tmp/x rm -n -r .setup', 'git --git-dir=.git mv -n .setup x',
    // ... nor an assignment, a wrapper or a line that sets what git's tools read or where git finds its configuration
    'GIT_PAGER=sh git rm -n -r .setup', 'env GIT_CONFIG_COUNT=1 git rm -n -r .setup', 'export GIT_PAGER=sh; git rm -n -r .setup', 'X=1 git rm -n -r .setup', 'sudo git rm -n -r .setup', 'export HOME=/tmp/h; git rm -n -r .setup', './git rm -n -r .setup',
    // ... nor a word the shell changes, at any position: a wildcard may find a file named --no-dry-run
    'git rm -n -r .setup ""*', 'git rm -n -r .setup --no-dry-ru?', 'git rm -n -r .setup -*', 'git mv -n .setup .setup-old --no-dry-ru?', 'git rm -n -r .setup x*', "git rm -n -r .setup ''[-]-no-dry-run", 'git rm -n -r .setup ""$X', "git rm -n -r '*.sh' *.sh",
    'git rm -n -r .setup $=X', 'git rm -n -r .setup $+X', 'git rm -n -r .setup $"--x"', 'git rm -n -r .setup <(cat f)','path=(/tmp/x $path); git rm -n -r .setup',
    // PR #1766 round 3: only a literal folder before the glob counts, one that does not start with `-`, and only for a pathspec; only the pathspec switches join the global options
    'git rm -n -r .setup ?-no-dry-run', 'git rm -n -r .setup [-]-no-dry-run', 'git rm -n -r .setup docs*', 'git rm -n -r .setup docs[/]x', 'git rm -n -r .setup -x/*', 'git rm -n -r .setup docs/*(e:cmd:)', 'git rm -n -r .setup docs/(a|b)*',
    'git rm -n -r .setup docs/^x*', 'git rm -n -r .setup docs/x#*', 'git rm -n -r .setup "--no-dry-run/"*', "git rm -n -r .setup ''-x/*", 'git rm -n -r .setup "$D/"*', 'git rm -n -r .setup $D/*', 'git rm -n -r .setup docs/`cat f`*',
    // an escape in $'…' may be a NUL, which ends the word for the shell but not for the guard: the rest is then --no-dry-run
    "git rm -n -r .setup $'\\0/'--no-dry-run*", "git rm -n -r .setup $'\\0'--no-dry-run", "git rm -n -r .setup $'\\x00'--no-dry-run", "git rm -n -r .setup $'\\400'--no-dry-run", "git rm -n -r .setup $\\\n'\\0'--no-dry-run",
    'git rm -n -r --pathspec-from-file docs/*.txt .setup', 'git -C ./* rm -n -r .setup', 'git --literal-pathspecs -p rm -n -r .setup', 'git --literal-pathspecs rm -r .setup', 'git --no-optional-locks rm -n -r .setup',
    // #1907: still the move itself without -n; no list, no name without a folder, nothing unquoted
    'git mv "/home/u/claude-memory/staging/$F" .setup/', 'git mv "résumés/$F" .setup/', 'git rm -n -r .setup "/docs/$@"', 'git rm -n -r .setup "é$F"', 'git mv -n /home/u/claude-memory/staging/$F .setup/',
    // #1786: a redirect that would take the preview too, comes after it, or writes anything but a literal data file
    'exec > /tmp/p.txt; git rm -n -r .setup', 'ex""ec > /tmp/p.txt; git rm -n -r .setup', '{ git status; git rm -n -r .setup; } > /tmp/p.txt', '(git status; git rm -n -r .setup) > /tmp/p.txt',
    'for i in 1; do git status > /tmp/s.txt; git rm -n -r .setup; done > /tmp/p.txt', 'for i in 1; d\\\no git status > /tmp/s.txt; git rm -n -r .setup; done > /tmp/p.txt',
    'git status > /tmp/s.txt; git rm -n -r .setup > /tmp/p.txt', 'git status > /tmp/s.txt; git rm -r .setup', 'echo x > /tmp/bin/git; git rm -n -r .setup',
    'git status > "$X"; git rm -n -r .setup', "git status > $'/tmp/bin/git\\0.txt'; git rm -n -r .setup", 'git status > .setup/memory-sync.sh; git rm -n -r .setup',
    // #1914: a real group beside a `${NAME}`, a target held in a variable, an expansion that is not plain, no -n, an unquoted name
    '{ git status; git rm -n -r .setup "docs/${F}"; } > /tmp/p.txt', 'git status > "/tmp/${F}.txt"; git rm -n -r .setup', 'git status > /tmp/s.txt; git rm -n -r .setup "docs/${F:-x}"',
    'git status > /tmp/s.txt; git rm -r .setup "docs/${F}"', 'git status > /tmp/s.txt; git rm -n -r .setup ${F}',
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
  // a pager the session already exports does not page `git rm` / `git mv` without -p
  assert.equal(bash('git rm -n -r .setup', { ...fake, env: { PAGER: 'sh', GIT_PAGER: 'delta' } }), 'allow');
  // a preview inside a script is judged without the line that runs the script, which may pipe what it prints to a shell
  const scripted = { ...fake, existsSync: (p) => p === '/tmp/x.sh' || fake.existsSync(p), readText: (p) => (p === '/tmp/x.sh' ? 'git rm -n -r .setup\n' : fake.readText(p)) };
  for (const cmd of ['sh /tmp/x.sh | sh', 'sh /tmp/x.sh > /tmp/p.sh; sh /tmp/p.sh', 'bash /tmp/x.sh | source /dev/stdin', 'eval "$(sh /tmp/x.sh)"']) assert.equal(bash(cmd, scripted), 'deny', cmd);
});

// cp #1762: failure caught = `git --work-tree=DIR rm -r .setup`, run elsewhere, deleted the folder of a link target in DIR, because the paths were read against the command's own folder only
test('#1762 git rm and git mv read their paths in the work tree git is pointed at, too', () => {
  const S = '/home/u/.claude/scripts';
  const M = '/home/u/claude-memory';
  const repos = [M, '/home/u/other'];
  const fake = { readDir: (d) => ({ '/home/u': ['.claude', 'claude-memory'], [S]: ['memory-sync.sh'] })[d] ?? null, readlink: (p) => (p === `${S}/memory-sync.sh` ? `${M}/.setup/memory-sync.sh` : null), cwd: '/home/u/other',
    existsSync: (p) => repos.some((r) => p === `${r}/.git`), readText: (p) => (repos.some((r) => p === `${r}/.git/config`) ? '' : null) };
  for (const cmd of [
    `git --work-tree=${M} --git-dir=${M}/.git rm -r .setup`, `git --work-tree ${M} rm -r :/.setup`, `git --work-tree=${M} mv .setup x`,
    `GIT_WORK_TREE=${M} GIT_DIR=${M}/.git git rm -r .setup`, `export GIT_WORK_TREE=${M}; git rm -r .setup`, `env GIT_WORK_TREE=${M} git rm -r :/.setup`, 'git --work-tree=../claude-memory rm -r .setup', 'git -C /home/u --work-tree=claude-memory rm -r .setup',
    'git --work-tree="$X" rm -r .setup', 'git --work-tree="$X" mv .setup x',
  ]) assert.equal(bash(cmd, fake), 'deny', cmd);
  // (a git directory alone: the command's folder is the top, not the repository a .git walk finds)
  assert.equal(bash('git --git-dir=/home/u/other/.git rm -r :/.setup', { ...fake, cwd: `${M}/home`, existsSync: (p) => p === `${M}/.git` }), 'deny');
  for (const cmd of [
    'git --work-tree="$X" status', 'git --work-tree=/home/u/other --git-dir=/home/u/other/.git rm -r .setup', `git -c core.worktree=${M} mv .setup x`, 'GIT_WORK_TREE=/home/u/other git rm -r :/.setup', // (git ignores core.worktree given on the command line)
    `git --work-tree=${M} rm -r notes`, `git --work-tree=${M} rm -r --cached .setup`,
  ]) assert.equal(bash(cmd, fake), 'allow', cmd);
  // a work tree the session already has in its environment (failure: only what the line sets was read)
  const inherited = { ...fake, env: { GIT_WORK_TREE: M, GIT_DIR: `${M}/.git` } };
  for (const [cmd, want] of [['git rm -r .setup', 'deny'], ['git status', 'allow'], ['git rm notes.md', 'allow'],
    ['env -u GIT_WORK_TREE -u GIT_DIR git rm -r .setup', 'allow'], ['env -u GIT_DIR git rm -r .setup', 'deny'], // (one the command removed is not inherited)
  ]) assert.equal(bash(cmd, inherited), want, cmd);
  // a git directory whose own config names the tree (failure: its config was not read)
  const meta = (text) => ({ ...fake, readText: (p) => (p === '/repos/meta.git/config' ? text : fake.readText(p)) });
  const named = 'git --git-dir=/repos/meta.git rm -r .setup';
  for (const text of [`[core]\n\tworktree = ${M}\n`, '[include]\n\tpath = x\n', null]) assert.equal(bash(named, meta(text)), 'deny', String(text));
  assert.equal(bash('git --git-dir="$X" rm -r .setup', fake), 'deny');
  assert.equal(bash(`env -u GIT_WORK_TREE ${named}`, { ...meta(`[core]\n\tworktree = ${M}\n`), env: { GIT_WORK_TREE: '/home/u/other' } }), 'deny'); // (the removed variable no longer overrides the config)
  assert.equal(bash(named, meta('[core]\n\tbare = false\n')), 'allow');
  assert.equal(bash('git --git-dir="$X" status', fake), 'allow');
});

// (each row that gets the wrong verdict, so that one run names them all)
const wrongRows = (opts, deny, allow) => [['deny', deny], ['allow', allow]].flatMap(([want, cmds]) => cmds.filter((cmd) => bash(cmd, opts) !== want).map((cmd) => `${want}: ${cmd}`));
// ~/.claude/scripts/memory-sync.sh links into claude-memory/.setup; `files` are further readable files, by path
const holderFake = (files = {}) => {
  const S = '/home/u/.claude/scripts';
  const M = '/home/u/claude-memory';
  const repos = [M, '/home/u/other'];
  const all = { ...Object.fromEntries(repos.map((r) => [`${r}/.git/config`, ''])), ...files };
  return { readDir: (d) => ({ '/home/u': ['.claude', 'claude-memory'], [S]: ['memory-sync.sh'] })[d] ?? null, readlink: (p) => (p === `${S}/memory-sync.sh` ? `${M}/.setup/memory-sync.sh` : null), cwd: '/home/u/other',
    existsSync: (p) => repos.some((r) => p === `${r}/.git`) || Object.hasOwn(files, p), readText: (p) => all[p] ?? null };
};

// #1792: failure caught = `git -C "$X" rm -r .setup` or `env -C "$X" rm -rf pipeline` passes: the holder checks read the line's folders only, although the command may stand anywhere
test('#1792 a command folder only known at run time may be any folder above a link target or a protected root', () => {
  assert.deepEqual(wrongRows(holderFake(), [
    'git -C "$X" rm -r .setup', 'git -C "$X" mv .setup x', 'env -C "$X" git rm -r .setup', 'env -C "$X" rm -r .setup', 'env -C "$X" rm .setup/memory-sync.sh', 'env -C "$X" mv .setup x',
    'env -C "$X" mv /tmp/x/memory-sync.sh .setup/', 'env -C "$X" cp -a /tmp/t/. .setup/', 'env -C "$X" cp /tmp/x/memory-sync.sh .setup/', 'env -C "$X" cp -r /tmp/x/.setup .',
    'env -C "$X" rsync -a /tmp/t/ .setup/', 'env -C "$X" rsync -a --delete /tmp/t/ .setup/', 'env -C "$X" rm -rf pipeline', 'env -C "$X" cp /tmp/x.mjs pipeline/hooks/guard-git.mjs',
    'git -C "$X" rm "$F"', 'git -C "$X" rm memory-sync.sh', 'git -C "$X" mv memory-sync.sh x', 'env -C "$X" rsync -a /tmp/t/ pipeline/', 'env -C "$X" rsync -a --delete /tmp/t/ pipeline',
    'X=; env -C "$D" rsync -a --exclude "$X" /tmp/src pipeline', 'env -C "$X" rsync -a --remove-source-files pipeline/ /tmp/backup/',
    'env -C "$X" rsync -a /tmp/pipeline .', 'env -C "$X" rsync -a host:/tmp/pipeline .',
    // #1839: ditto merges a folder's contents into its destination, wherever its options stand
    'env -C "$X" ditto /tmp/backup .setup', 'env -C "$X" ditto /tmp/backup pipeline',
    'env -C "$X" ditto /tmp/backup .setup --arch arm64', 'env -C "$X" ditto /tmp/backup pipeline --arch arm64',
  ], [
    'env -C "$X" ditto /tmp/backup out', 'env -C "$X" ditto .setup /tmp/backup', 'env -C "$X" ditto pipeline /tmp/backup',
    // #1823: --delete alone clears only the destination. #1826: a named source lands as DEST/basename, a trailing slash or a preview lands none
    'env -C "$X" rsync -a --delete pipeline/ /tmp/backup/', 'env -C "$X" rsync -a /tmp/t .', 'env -C "$X" rsync -a /tmp/pipeline/ out', 'env -C "$X" rsync -an /tmp/pipeline .',
    'env -C "$X" ditto /tmp/backup notes/out', 'git -C "$X" status', 'git -C "$X" rm notes.md', 'git -C "$X" rm -r scripts', 'git -C "$X" mv a b', 'git -C "$X" rm -r --cached .setup', 'git -C "$X" add .setup',
    'env -C "$X" rm -r dist', 'env -C "$X" cp a b', 'env -C "$X" mv a b', 'env -C "$X" ls .setup', 'env -C "$X" rsync -a --delete /tmp/t/ out/', 'env -C "$X" node scripts/build.mjs', 'env -C "$X" npm run pipeline',
    'env -C "$X" rsync -a /tmp/t/ out/', 'env -C "$X" rsync -an /tmp/t/ out/',
  ]), []);
  // #1839: with no linked script too, a ditto into a folder above a protected root writes over that root
  assert.deepEqual(wrongRows({ cwd: '/home/u/other' }, ['env -C "$X" ditto /tmp/backup .claude', 'env -C "$X" ditto /tmp/backup .claude --arch arm64'], ['env -C "$X" ditto /tmp/backup out', 'env -C "$X" ditto .claude /tmp/backup']), []);
});

const protectedFake = () => holderFake(Object.fromEntries(['settings.json', 'pipeline', 'skills', 'pipeline/hooks/guard-git.mjs'].map((f) => [`/home/u/.claude/${f}`, ''])));
const inUnknownDir = (cmds) => cmds.map((cmd) => `env -C "$X" ${cmd}`);

// #1844 #1829 #1830 #1832: failure caught = under an unknown folder `cp -r /tmp/t/. skills` or `rsync -a --files-from=l /tmp/a skills` writes the protected folders, while `rsync -aR /tmp/ship skills/` or `--exclude '*'` is refused
test('#1844 #1829 #1832 under an unknown command folder a copy is judged by where each source lands', () => {
  assert.deepEqual(wrongRows(protectedFake(), inUnknownDir([
    'rsync -a /tmp/build/skills .', 'cp -r /tmp/build/skills .', 'rsync -a /tmp/t/ skills/', 'cp -r /tmp/t/. skills', 'rsync -a --files-from=l /tmp/a skills',
    'rsync -aR /tmp/./review skills/', 'rsync -a /tmp/ship skills/', 'rsync -a --[d]elete pipeline/ /tmp/backup/', 'rsync -a --remove-source-files pipeline/ /tmp/backup/',
    // (-R replaces the plain reading only when surely in force: a later option, a brace or an appended word can switch it off)
    'rsync -aR --no-R /tmp/ship skills/', 'rsync -aR --no-rel /tmp/ship skills/', 'rsync -aR {--no-R,-v} /tmp/ship skills/',
  ]), inUnknownDir([
    'rsync -a --exclude \'*\' pipeline/ /tmp/backup/', 'rsync -a --include "-*" pipeline/ /tmp/backup/', 'rsync -aR /tmp/ship skills/', 'rsync -a --relative /tmp/ship skills/',
    'rsync -a --list-only /tmp/pipeline .', 'rsync -a /tmp/home .', 'rsync -a /tmp/build/skills out', 'cp /tmp/build/skills .', 'mv /tmp/build/skills .', 'rsync -aR pipeline out',
  ])), []);
});

// #1840: failure caught = under an unknown folder `tee settings.json`, `sed -i … settings.json` or `find pipeline -delete` edits the installed files: only rm / mv / cp / install / ln / rsync were read from above
test('#1840 under an unknown command folder the other writers are read from the folders above the protected roots too', () => {
  assert.deepEqual(wrongRows(protectedFake(), [
    ...inUnknownDir([
      'tee settings.json', 'sed -i s/a/b/ settings.json', 'touch pipeline/hooks/x.mjs', 'chmod -R a+w pipeline', 'chmod -R a+w skills', 'truncate -s 0 settings.json',
      'dd if=/tmp/x of=settings.json', 'perl -i -pe s/a/b/ settings.json', 'shred settings.json', 'find pipeline -delete', 'sh -c \'tee settings.json\'',
      // #1859: a protected file that is written, or a line where the reference value cannot be told (BSD reads no option after an operand; chmod -r is a mode)
      'touch -r /tmp/x settings.json', 'touch out -r settings.json', 'touch -tr settings.json', 'touch -- -r settings.json', 'touch -r {x,settings.json}', 'touch -r $R settings.json',
      'chmod -r settings.json', 'chmod --reference /tmp/x settings.json', 'touch $O -r settings.json', 'xargs touch -r settings.json',
    ]),
    'sudo -D "$X" tee settings.json',
  ], inUnknownDir([
    'tee out.log', 'sed s/a/b/ settings.json', 'sed -i s/a/b/ hooks/useThing.ts', 'chmod +x scripts/build.sh', 'chmod a+w skills', 'dd if=settings.json of=/tmp/x',
    'perl -Mstrict -ne print settings.json', 'find pipeline -name x', 'node scripts/build.mjs', 'npm run pipeline', 'touch README.md',
    // #1859: the reference file is only read
    'touch -r settings.json /tmp/build.stamp', 'touch -cr settings.json /tmp/x', 'touch --reference settings.json /tmp/x', 'chmod --reference settings.json /tmp/out', 'truncate -r settings.json /tmp/out',
  ])), []);
  // #1866: failure caught = there `find … -fprint settings.json` or sed's `w settings.json` still overwrote the installed file, and `find -O3 pipeline -delete` still emptied the folder
  assert.deepEqual(wrongRows(protectedFake(), inUnknownDir([
    'find /tmp/a -fprint settings.json', 'find /tmp/a -fprint0 settings.json', 'find /tmp/a -fprintf settings.json %p', 'find /tmp/a -fls settings.json',
    'sed -n \'w settings.json\' /tmp/x', 'sed \'s/a/b/w settings.json\' /tmp/x', 'gsed -n -e \'w settings.json\' /tmp/x',
    'find -O3 pipeline -delete', 'find -D tree pipeline -delete', 'find -L -O3 -D tree -H pipeline -delete', 'find -D tree pipeline -fprint /tmp/out.txt -delete',
    'find -E pipeline -delete', 'find -x pipeline -delete', 'find -f pipeline -- -delete', 'find -- pipeline -delete', 'find -L pipeline -delete',
  ]), inUnknownDir([
    'find /tmp/a -fprint /tmp/out.txt', 'sed -n \'w /tmp/out.txt\' /tmp/x', 'find -O3 build -name x', 'find -D tree build -delete', 'sed -n p settings.json', 'sed s/w/x/ settings.json',
    'find pipeline -fprint /tmp/out.txt', // (#1860: the start folder of an output-only find is only read)
  ])), []);
  // #1878: failure caught = there `rsync -a "h:notes skills" .` writes ./skills: the far side reads two names in one remote path, and only the whole text was compared
  assert.deepEqual(wrongRows(protectedFake(), inUnknownDir([
    'rsync -a "h:notes skills" .', 'rsync -a "h:{notes,skills}" .', 'rsync -a "h:notes pipeline" .', 'rsync -a "h:{notes,pipeline}" .',
  ]), inUnknownDir(['rsync -a "h:notes docs" .', 'rsync -as "h:notes skills" .', 'rsync -a h:docs .', 'rsync -a "h:$F" out'])), []);
  // #1878: failure caught = there `F=-i; sed $F …`, `D=-delete; find pipeline $D` or `sed -$F …` edits the installed files: the options were read as written, so one a variable holds (or one nobody gives) was none
  const held = (file, found, moded) => [['F=-i', `sed $F s/a/b/ ${file}`, `sed -$F s/a/b/ ${file}`], ['D=-delete', `find ${found} $D`, `find ${found} -$D`],
    ['R=-R', `chmod $R a+w ${moded}`, `chmod -$R a+w ${moded}`], ['P=-fprint', `find /tmp/a $P ${file}`, `find /tmp/a -$P ${file}`]]
    .flatMap(([set, cmd, dashed]) => [`${set}; env -C "$X" ${cmd}`, `env -C "$X" ${cmd}`, `env -C "$X" ${dashed}`]);
  assert.deepEqual(wrongRows(protectedFake(), [
    ...held('settings.json', 'pipeline', 'skills'),
    'D=\'pipeline -delete\'; env -C "$X" find $D', 'W=\'w settings.json\'; env -C "$X" sed -n "$W" /tmp/x',
  ], [
    // (unprotected targets; one never given stays refused there by the home-folder check, as before)
    'F=-i; env -C "$X" sed $F s/a/b/ hooks/useThing.ts', 'D=-delete; env -C "$X" find build $D', 'R=-R; env -C "$X" chmod $R a+w docs', 'P=-fprint; env -C "$X" find /tmp/a $P /tmp/out.txt',
    'env -C "$X" sed -$F s/a/b/ hooks/useThing.ts', 'env -C "$X" find build -$D',
    'F=-n; env -C "$X" sed $F p settings.json', 'env -C "$X" chmod a+w skills',
    // (a run-time value of a known option is no option, and a quoted `$p` is sed's own text)
    'N=x; env -C "$X" find pipeline -name "$N"', 'env -C "$X" find pipeline -name "-$N"', 'S=p; env -C "$X" sed -n -e "$S" settings.json', 'env -C "$X" sed -n -e "-$S" settings.json',
    'env -C "$X" sed -n -e"$S" settings.json', 'env -C "$X" sed -n \'$p\' settings.json', 'env -C "$X" sed -n -- "-$S" settings.json',
  ]), []);
});

// #1954: failure caught = under an unknown folder `touch "$OUT"` (one file name with a blank in it) is refused
test('#1954 #1955 under an unknown command folder a quoted name is one word, and an option value that may hide a switch stays refused', () => {
  const OUT = 'OUT=\'old pipeline notes.txt\'; ';
  const F = 'F=\'my pipeline\'; ';
  // failure caught = a wholly quoted name with a blank is cut into words, and one of them is a protected name
  assert.deepEqual(wrongRows(protectedFake(), [], [
    ...['touch', 'tee', 'truncate -s0'].map((cmd) => `${OUT}env -C "$X" ${cmd} "$OUT"`),
    `${F}env -C "$X" chmod a+w "$F"`, `${F}env -C "$X" find "$F" -delete`,
    ...['--chdir="$X"', '--chdir "$X"', '-C"$X"'].map((dir) => `${OUT}env ${dir} touch "$OUT"`),
  ]), []);
  // #1990 #1987: failure caught = such a name is refused because it also holds a bracket, or because the folder has a plain fallback value
  const BR = 'old pipeline notes (1).txt';
  assert.deepEqual(wrongRows(protectedFake(), [], [
    ...[`OUT='${BR}'; `, `OUT="${BR}"; `].flatMap((set) => ['touch', 'tee'].map((cmd) => `${set}env -C "$X" ${cmd} "$OUT"`)),
    'F=\'my pipeline (1)\'; env -C "$X" find "$F" -delete',
    ...['-C "${X:-.}"', '-C "${X-.}"', '-C "${X:-/tmp/out}"', '--chdir="${X:-.}"'].map((dir) => `${OUT}env ${dir} touch "$OUT"`),
  ]), []);
  // failure caught = reading a list as text, or dropping the mark of an unquoted name beside a fallback value, lets the line write the installed files
  assert.deepEqual(wrongRows(protectedFake(), [
    ...['V=( settings.json x )', 'V=""( settings.json x )', 'V=(settings.json\\ x)', 'V=x; V=\'settings.json (1)\'', 'V=\'a (1)\'; V=settings.json'].map((set) => `${set}; env -C "$X" touch "$V"`),
    'OUT=\'old (1) settings.json\'; env -C "$X" touch $OUT',
    ...['""$OUT', '$OUT', '"$OUT" ${OUT:-x}'].map((words) => `OUT='old settings.json'; env -C "\${X:-.}" touch ${words}`),
    'OUT=\'settings.json\'; env -C "${X:-.}" touch "$OUT"', `${OUT}env -C "\${X:=.}" touch "$OUT"`,
  ], []), []);
  // failure caught = keeping a word whole where the shell (or a second reading of the text) does split it lets the line write the installed files
  assert.deepEqual(wrongRows(protectedFake(), [
    ...['$OUT', '""$OUT', '"$OUT" $OUT'].map((words) => `${OUT}env -C "$X" touch ${words}`),
    'OUT=(old pipeline notes.txt); env -C "$X" touch "${OUT[@]}"', 'set -- old pipeline notes.txt; env -C "$X" touch "$@"',
    ...['parallel touch "$OUT" ::: 1', 'watch touch "$OUT"', 'sh -c "touch $OUT"'].map((cmd) => `${OUT}env -C "$X" ${cmd}`),
    `${OUT}eval env -C "$X" touch "$OUT"`, `${OUT}echo 1 | env -C "$X" xargs touch "$OUT"`, 'OUT=settings.json; env -C "$X" touch "$OUT"',
    // (`"$V"` of a list is its first item, and a computed value may be one piece of what the guard reads)
    'V=( settings.json x ); env -C "$X" touch "$V"', 'F=( -i x ); env -C "$X" sed "$F" s/a/b/ settings.json', 'D=( -delete ); env -C "$X" find pipeline "$D"',
    'U=\'settings.json x\'; set -- $U; V=$1; env -C "$X" touch "$V"', 'V=\'settings.json x\'; V=settings.json; env -C "$X" touch "$V"',
    // (perl reads a switch inside one argument: `-F, -i` and `-p -i` edit in place)
    'D=\', -i\'; env -C "$X" perl -F"$D" -pe s/a/b/ settings.json', 'O=\'-p -i\'; env -C "$X" perl "$O" -e s/a/b/ settings.json',
  ], []), []);
  // #1955: failure caught = taking these values for harmless lets an in-place edit through: perl `-F, -i`, macOS sed `-li.bak`, and a GNU sed -l with nothing after it takes the next word
  assert.deepEqual(wrongRows(protectedFake(), inUnknownDir([
    'perl -F"$D" -ane \'print @F\' settings.json', 'sed -n -l"$W" l settings.json', 'gsed -l"$W" -e "-$F" s/a/b/ settings.json', 'gsed -l -l "-$F" p settings.json', 'gsed -l"$W" p \'w settings.json\' settings.json',
  ]), []), []);
  assert.deepEqual(wrongRows({ ...protectedFake(), platform: 'darwin' }, inUnknownDir(['sed -n -l"$W" l settings.json']), []), []);
  // #1991 #1989: failure caught = ruby's quoted field separator is refused as if it edited the file (ruby takes ALL the rest of the -F word, a blank and `-i` included)
  const D = 'D=\', -i\'; ';
  assert.deepEqual(wrongRows(protectedFake(), [], [
    ...inUnknownDir(['ruby -F"$D" -ane p settings.json', 'ruby -anF"$D" -e p settings.json', 'ruby -n -e p -F"$D" settings.json', 'ruby -w -F"${D}" -ane p settings.json']),
    `${D}env -C "$X" ruby -F"$D" -ane p settings.json`, `${D}env -C "$X" ruby -anF"$D" -e p settings.json`, `${D}env -C "$X" ruby -F"$D" -F"$D" -ane p settings.json`,
  ]), []);
  // failure caught = the separator reading also covers a word the shell splits, a -F that takes no value (ruby then reads the next word as a switch), a word ruby does not read as -F, or a real -i beside it
  assert.deepEqual(wrongRows(protectedFake(), [
    ...inUnknownDir(['ruby -F$D -ane p settings.json', 'ruby -F"$D" -i -ane p settings.json', 'ruby -i -F"$D" -ane p settings.json', 'ruby "$D" -ane p settings.json', 'ruby -F "$D" -ane p settings.json',
      'ruby -F"$D"$E -ane p settings.json', 'ruby -F"$D" -F$D -ane p settings.json', 'ruby -F"$@" -ane p settings.json', 'ruby -F"${D[@]}" -ane p settings.json', 'ruby -F"${=D}" -ane p settings.json',
      'ruby x.rb -F"$D" settings.json', 'ruby -e $C -F"$D" settings.json']),
    ...['-F$D -ane', '-F "$D" -ane', '"$D" -ane', 'x.rb -F"$D"', '-- -F"$D"', '-I -F"$D" -ane', '-e $C -F"$D"', '-e"$C" -F"$D"'].map((words) => `${D}env -C "$X" ruby ${words} p settings.json`),
  ], []), []);
  // #1992: failure caught = GNU sed's line width (`-l N`) held by a variable is refused as if it were an in-place edit
  assert.deepEqual(wrongRows(protectedFake(), [], [
    ...inUnknownDir(['gsed -n -l"$W" l settings.json', 'gsed -l"$W" -n l settings.json', 'gsed -nl"$W" p settings.json']),
    'W=i; env -C "$X" gsed -n -l"$W" p settings.json',
  ]), []);
  // failure caught = an empty width makes -l take the next word, so another word becomes the script or an option; or the -l word is not read as -l at all
  assert.deepEqual(wrongRows(protectedFake(), [
    ...inUnknownDir(['gsed -l"$W" -e \'w settings.json\' x', 'gsed -n -l"$W" -i p settings.json', 'gsed -l"$W" -f x \'w settings.json\'', 'gsed -n -l$W l settings.json', 'gsed -n -l"$W"$V l settings.json',
      'gsed -n -l"$W" \'1e rm -r pipeline\' settings.json', 'gsed -l"$W" -l"$V" -i p settings.json', 'gsed -l"$W" $A p settings.json']),
    'W=\';w settings.json\'; env -C "$X" gsed -e -l"$W" x', 'A=\'x -i\'; env -C "$X" gsed -l"$W" $A p settings.json', 'F=-fx; env -C "$X" gsed -l"$W" $F p settings.json',
  ], []), []);
  // #1988: failure caught = another command whose text cannot be read (`${Y:-.}`, `$(pwd)`) marks the word for the whole line, so a plain `touch "$OUT"` joined to it is refused
  const touch = 'env -C "$X" touch "$OUT"';
  const greps = ['"${Y:-.}"', '"$(pwd)"', '"${#Y}"'].map((dir) => `env -C ${dir} grep -F "$OUT" events.log`);
  const joined = greps.flatMap((grep) => [`${grep} && ${touch}`, `${touch} && ${grep}`]);
  assert.deepEqual(wrongRows(protectedFake(), [], [touch, ...greps, ...joined].map((cmd) => `${OUT}${cmd}`)), []);
  // failure caught = the command that does split the word is read with the marks of one that quotes it wholly
  const split = 'env -C "$X" touch ""$OUT';
  assert.deepEqual(wrongRows(protectedFake(), [split, `${touch} && ${split}`, `${split} && ${touch}`].map((cmd) => `${OUT}${cmd}`), []), []);
});

// #1795: failure caught = `env -C sub env -C C:/Users/u/.claude rm -rf pipeline` passes on Windows: the parser read the drive path as a folder it cannot know
test('#1795 a Windows drive path in a nested wrapper replaces the outer folder', () => {
  assert.deepEqual(wrongRows({ ...WIN, cwd: 'C:\\repo' }, ['env -C sub env -C C:/Users/u/.claude rm -rf pipeline'], ['env -C sub env -C D:/build ls', 'env -C sub env -C D:/build rm -r out']), []);
});

// #1796: failure caught = `git rm -r .setup`, run elsewhere, deletes in the tree that the repository's own config names, or that an earlier command of the line pointed it at
test("#1796 git rm and git mv read their paths in the work tree the repository's own config names", () => {
  const M = '/home/u/claude-memory';
  const G = '/home/u/other/.git';
  const tree = (v) => `[core]\n\tworktree = ${v}\n`;
  const own = (text, files) => holderFake({ [`${G}/config`]: text, ...files });
  const rm = 'git rm -r .setup';
  const still = 'git rm notes.md';
  const wrong = [];
  const check = (label, opts, deny, allow) => wrong.push(...wrongRows(opts, deny, allow).map((row) => `${label} -> ${row}`));
  for (const v of [M, '../../claude-memory', `"${M}"`, '~/claude-memory', '"/home/u/claude\\x2dmemory"', '']) check(v, own(tree(v)), [rm, 'git mv .setup x'], [still]);
  check('config.worktree', own('', { [`${G}/config.worktree`]: tree(M) }), [rm], [still]);
  const inGitDir = own(tree(M));
  check('run inside the git directory', { ...inGitDir, cwd: G, existsSync: (p) => ['HEAD', 'objects', 'refs'].some((n) => p === `${G}/${n}`) }, [rm], [still]);
  // set earlier on the line
  const meta = holderFake({ '/repos/meta.git/config': '' });
  for (const [set, run] of [[`git config core.worktree ${M}; `, 'git'], [`git config Core.WorkTree ${M}; `, 'git'], [`git config "$K" ${M}; `, 'git'],
    [`git --git-dir=/repos/meta.git config core.worktree ${M}; `, 'git --git-dir=/repos/meta.git'], [`git --git-dir=.git --work-tree=${M} init; `, 'git'], [`GIT_WORK_TREE=${M} git init; `, 'git'],
    [`printf '[core] worktree=${M}' >> .git/config; `, 'git'],
    // #1852: the line's own harmless option (or a word only known at run time) before `config` / `init` hides neither
    [`O=--no-pager; git "$O" config core.worktree ${M}; `, 'git "$O"'], [`O=--no-pager; git "$O" --work-tree=${M} init; `, 'git "$O"'],
    [`O=--no-pager; git $X config core.worktree ${M}; `, 'git "$O"'], [`git \${CI:+--no-pager} config core.worktree ${M}; `, 'git ${CI:+--no-pager}'],
    // an earlier command may move the tree in a way the text does not show: an `init` behind a run-time word, and, with the line's own option or `${V:+--noglob-pathspecs}`, any other command at all
    ['git --git-dir=.git "$X" init; ', 'git'], ['O=--no-pager; git --git-dir=.git "$X" init; ', 'git "$O"'], ['O=--no-pager; git --git-dir=.git $ARGS; ', 'git "$O"'],
    [`O=--no-pager; git $SUB core.worktree ${M}; `, 'git "$O"'], ['git $ARGS; ', 'git ${V:+--noglob-pathspecs}'], ['O=--no-pager; sh setup.sh; ', 'git "$O"'],
    [`O=--no-pager; Z=$(git $SUB core.worktree ${M}); `, 'git "$O"'],
    ['O=--no-pager; ./export; ', 'git "$O"'], // a script with the name of the shell's own command
  ]) check(set, meta, [`${set}${run} rm -r .setup`, `${set}${run} mv .setup x`], [`${set}${run} rm notes.md`]);
  check('loop', meta, [`for i in 1 2; do ${rm}; git config core.worktree ${M}; done`], [`for i in 1 2; do ${still}; git config core.worktree ${M}; done`]);
  // #1891: failure caught = `O=--no-pager; git "$O" init; git rm -r .setup` is refused although nothing ran before `init`, so the line's own harmless option is all it got
  const opt = 'O=--no-pager; ';
  const then = 'git "$O" init';
  const set = `git $SUB core.worktree ${M}`;
  check('init first', holderFake(), [
    `${opt}sh setup.sh; ${then}; ${rm}`, `${opt}${set}; ${then}; ${rm}`, `git "$X" init; ${rm}`, `O=--work-tree=${M}; ${then}; ${rm}`, `${opt}for i in 1 2; do ${then}; ${rm}; done`,
    // (written after `init`, yet run before it: a group's redirect, a function called later, a substitution)
    `${opt}{ ${then}; } < <(${set}); ${rm}`, `${opt}( ${then} ) > "$(${set})"; ${rm}`, `${opt}f() { ${then}; }; ${set}; f; ${rm}`, `${opt}${then} "$(${set})"; ${rm}`,
  ], [`${opt}${then}; ${rm}`, `${opt}${then}; git mv .setup x`, `git \${V:+--noglob-pathspecs} init; ${rm}`, `git \${V:+--noglob-pathspecs} init; git mv .setup x`, `${opt}git \${O} init; ${rm}`]);
  // no other tree: nothing named, an include (git ignores it here), the user's own config, a tree that is not a holder; a read or another key sets nothing
  check('nothing set', holderFake(), [], [rm, still, `git config user.name x; ${rm}`, `git config user.name "$N"; ${rm}`, `git config --get core.worktree; ${rm}`]);
  const userFile = { '/home/u/.gitconfig': `[include]\n\tpath = x\n${tree(M)}` };
  for (const [name, fake] of [['include', own('[include]\n\tpath = x\n')], ['~/.gitconfig', holderFake(userFile)], ['other', own(tree('/home/u/other'))]]) check(name, fake, [], [rm, still]);
  // a submodule's config names its own folder
  const sub = holderFake({ '/home/u/other/sub/.git': 'gitdir: ../.git/modules/sub\n', [`${G}/modules/sub/config`]: tree('../../../sub') });
  check('submodule', { ...sub, cwd: '/home/u/other/sub' }, [], [rm, still]);
  // a config that is there and cannot be read may name any tree; an absent one names none
  check('unreadable', own(null), [rm], [still]);
  check('absent', { ...holderFake(), readText: () => null }, [], [rm]);
  // a written file counts only as the config of a git directory
  check('written', meta, [`printf x >> .git/config; ${rm}`, `D=.git; printf x >> $D/config; ${rm}`, 'cp /tmp/c /repos/meta.git/config; git --git-dir=/repos/meta.git rm -r .setup'], [`cp app/default.conf app/config && ${rm}`]);
  assert.equal(bash('cp a app/config; git rm "$F"', meta), bash('git rm "$F"', meta));
  // git config writes the key only when a value follows it
  check('config words', meta, [`git config core.worktree ${M}; ${rm}`, `git config core.worktree ${M} --get; ${rm}`, `git config --type path core.worktree ${M}; ${rm}`, `git config set core.worktree ${M}; ${rm}`, `git config "$K" ${M}; ${rm}`],
    [`git config core.worktree && ${rm}`, `git config --get core.worktree; ${rm}`, `git config --unset core.worktree; ${rm}`, `git config user.name x; ${rm}`]);
  // a sure preview is not read in the trees only this reading adds
  check('preview', own(tree(M)), ['git rm -n --no-dry-run -r .setup', rm, 'git rm -r "$F" .setup', `git --work-tree=${M} rm -n -r .setup`, 'git -C "$X" rm -n -r .setup'], ['git rm -n -r .setup', 'git rm -rn .setup', 'git mv --dry-run .setup x', 'git -C "$X" status']);
  // #1824: words after `--` are paths, so none of them switches a preview off (or on)
  check('preview paths', own(tree(M)), ['DIR=.setup; git rm -n -r "$DIR"', 'git rm -r -- .setup', 'git rm -r -- -n .setup'], ['DIR=.setup; git rm -n -r -- "$DIR"']);
  // a long run of blanks in the value is judged at once (one warm-up call first)
  bash(rm, own(tree(M)));
  const blanks = own(tree(`${' '.repeat(200000)}x\\`));
  const began = Date.now();
  check('blanks', blanks, [rm], []);
  assert.ok(Date.now() - began < 2000, `the config value is read in linear time (${Date.now() - began} ms)`);
  // Windows: a `gitdir:` pointer to another drive is absolute
  const WS = 'C:/Users/u/.claude/scripts';
  const drive = (config) => {
    const files = { 'C:/repos/app/.git': 'gitdir: D:/metadata/app.git\n', 'D:/metadata/app.git/config': config };
    return { ...WIN, cwd: 'C:\\repos\\app', readDir: (d) => (d === WS ? ['memory-sync.sh'] : null), readlink: (p) => (p === `${WS}/memory-sync.sh` ? 'D:/memory/.setup/memory-sync.sh' : null),
      existsSync: (p) => Object.hasOwn(files, p), readText: (p) => files[p] ?? null };
  };
  check('win32 gitdir', drive(tree('D:/memory')), [rm], []);
  check('win32 gitdir, empty config', drive(''), [], [rm]);
  assert.deepEqual(wrong, []);
});

// #1771: failure caught = `install /tmp/x/job.sh deploy/ -m 755` replaces the linked deploy/job.sh: GNU reads the option after the destination, the guard read `755` as the destination
test('#1771 an option value after the destination of cp or install is no destination', () => {
  const S = '/home/u/.claude/scripts';
  const fake = { readDir: (d) => ({ '/home/u': ['.claude'], [S]: ['j.sh'] })[d] ?? null, readlink: (p) => (p === `${S}/j.sh` ? '/repo/deploy/job.sh' : null) };
  const src = '/tmp/x/job.sh deploy/';
  assert.deepEqual(wrongRows(fake, [
    `install ${src} -m 755`, `install ${src} -g staff`, `install ${src} --mode 755`, `cp ${src} -S .bak`, `cp ${src} --suffix .bak`, `cp ${src} -vS .bak`, `cp ${src} --sparse always`, 'cp -a /tmp/t/. deploy/ -S .bak',
  ], ['install /tmp/x/a.sh deploy/ -m 755', 'cp /tmp/x/a.sh deploy/ -S .bak', 'install /tmp/x/job.sh out/ -m 755', 'cp deploy/job.sh out/ -S .bak']), []);
});

// #1772 / #1816: failure caught = GNU's backup suffix before the first operand was read as a source (`cd .setup && ln -sf -S .bak ../staging/memory-sync.sh` replaces the script) or as an option (`-S --target-directory`), so what is written or linked was not judged
test('#1772 #1816 a backup suffix before the first operand is no operand and no option', () => {
  const M = '/home/u/claude-memory';
  const inRepo = { ...holderFake(), cwd: M };
  const ln = (s) => `cd .setup && ln -sf ${s} .bak ../staging/memory-sync.sh`;
  assert.deepEqual(wrongRows(inRepo, [
    ln('-S'), ln('-bS'), ln('--suffix'),
    'cp -b -S --target-directory /tmp/x/notes.md .setup/memory-sync.sh',
    'ln -s -S --target-directory ~ /tmp/h', 'ln -s -S .bak ~',
  ], [
    'mv -S .bak a.txt b.txt', 'cp -b -S .bak notes.md /tmp/x/notes.md', 'ln -sf -S .bak /tmp/x/a /tmp/x/b',
    'mv -b -S .bak notes.md .', // `.` holds the link target and only receives: the same destination must not make it count as moved
  ]), []);
  assert.deepEqual(wrongRows({ ...inRepo, cwd: '/tmp/w' }, [], ['ln -s -S .bak /tmp/x/a']), []);
  // the file replaced is first renamed to DEST + suffix (or DIR/basename(SRC) + suffix), so that path is written too
  const bk = (s) => `cp ${s} notes.md .setup/memory-sync`;
  assert.deepEqual(wrongRows(inRepo, [
    bk('--backup=simple -S .sh'), bk('--backup=simple --suffix=.sh'), bk('--suff .sh'), bk('-bS.sh'), bk('-bS .sh'), bk('-S.sh'),
    'cp notes.md .setup/memory-sync -S .sh', 'cp notes.md .setup/memory-sync --su=.sh', 'cp -b /tmp/x/memory-sync .setup/ -S.sh', 'cp -b -S .sh -t .setup /tmp/x/memory-sync', 'cp -b -S sh /tmp/x/memory-syn? .setup/memory-sync.',
    'mv -b -S .sh notes.md .setup/memory-sync', 'ln -f -S .sh notes.md .setup/memory-sync', 'install -S .sh notes.md .setup/memory-sync', 'install -b -B .sh notes.md .setup/memory-sync',
    'install -b -B .sh -S notes.md .setup/memory-sync', bk('-S "$X"'),
    // the reading without the suffix differs only in -T or in a wildcard source, which write no new path
    'cp -r -S -- -T /tmp/x/t .setup', 'cp -r -S -- -T /tmp/x ~', 'install -S -d /tmp/x/* .setup',
  ], [
    'cp -b -S .bak notes.md .setup/notes.md', 'cp -S .sh notes.md /tmp/x/job', 'cp notes.md /tmp/x/job --suffix=.sh', 'cp -b -S "$X" notes.md /tmp/x/job', 'cp -b -S .bak /tmp/x/*.md /tmp/y/', 'install -b -B .sh notes.md /tmp/x/job', 'cp -b -S "$X" /tmp/x/notes.md .', // `.` is never renamed
  ]), []);
  // #1869: the ending comes from the environment, the option is in a variable, or the destination ends in an unbraced `$NAME` that the ending would join
  const env = 'SIMPLE_BACKUP_SUFFIX';
  const to = 'notes.md .setup/memory-sync';
  assert.deepEqual(wrongRows(inRepo, [
    `${env}=.sh cp -b ${to}`, `export ${env}=.sh; cp -b ${to}`, `${env}=.sh; cp --backup ${to}`, `env ${env}=.sh cp -b ${to}`, `${env}="$X" cp -b ${to}`,
    `${env}=.sh mv -vb ${to}`, `${env}=.sh ln -f --back=simple ${to}`, `${env}=.sh install -b ${to}`,
    `O=-S; cp -b $O .sh ${to}`,
    'D=.setup/memory-sync.; cp -b -S sh notes.md $D',
  ], [
    `${env}=.bak cp -b a.txt b.txt`, `${env}=.sh cp ${to}`, 'cp -b $F /tmp/out/', 'cp -b -S .bak a.txt b.txt', `${env}=.sh cp -b -S .bak ${to}`, `${env}=a/.sh cp -b ${to}`,
  ]), []);
  assert.deepEqual(wrongRows({ ...inRepo, env: { [env]: '.sh' } }, [`cp -b ${to}`], [`cp ${to}`, `cp -b -S .bak ${to}`, `${env}=.bak cp -b ${to}`]), [], 'the hook environment');
});

// #1791: failure caught = `cd ~/.claude; pwd` is refused as a write in the protected tree, so a session cannot ask where it is; or `pwd` passes where a function may stand in for it
test('#1791 pwd only reads on the typed line', () => {
  assert.deepEqual(wrongRows({ typedLine: true }, ['cd ~/.claude/pipeline; pwd > a.mjs', 'pwd() { echo x > settings.json; }; cd ~/.claude; pwd', 'cd ~/.claude && /opt/tools/pwd', 'cd ~/.claude && ./pwd'], ['cd ~/.claude; pwd', 'cd ~/.claude; pwd -P', 'env -C d0 pwd; cd ~/.claude; ls']), []);
  assert.deepEqual(wrongRows({}, ['cd ~/.claude; pwd'], []), [], 'not the typed line');
});

// R2-B1: failure caught = a link to a network share (\\server\share\jobs\job.sh) made the walk up its folders loop for ever (the share root is its own parent), hanging every guard evaluation.
test('#1523 R2-B1 a link target on a network share is protected and the evaluation ends', () => {
  const WS = 'C:/Users/u/.claude/scripts';
  const win = { ...WIN, readDir: (d) => (d === WS ? ['j.sh'] : null), readlink: (p) => (p === `${WS}/j.sh` ? '\\\\server\\share\\jobs\\job.sh' : null) };
  assert.equal(file('Write', { file_path: '//server/share/jobs/job.sh', content: 'x' }, win, 'C:\\repo'), 'deny');
  assert.equal(file('Write', { file_path: '//server/share/jobs/other.sh', content: 'x' }, win, 'C:\\repo'), 'allow');
});

// R1-B4: failure caught = a target on another drive than the home (D:\jobs\job.sh, home on C:) is protected in its native spelling only: a Git Bash / WSL / Cygwin write to it goes through.
test('#1523 R1-B4 a link target on another drive than the home is protected in its Git-bash, WSL and Cygwin spellings too', () => {
  const WS = 'C:/Users/u/.claude/scripts';
  const win = { ...WIN, readDir: (d) => (d === WS ? ['j.sh'] : null), readlink: (p) => (p === `${WS}/j.sh` ? 'D:\\jobs\\job.sh' : null) };
  for (const p of ['D:\\jobs\\job.sh', '/d/jobs/job.sh', '/mnt/d/jobs/job.sh', '/cygdrive/d/jobs/job.sh']) assert.equal(file('Write', { file_path: p, content: 'x' }, win, 'C:\\repo'), 'deny', p);
  assert.equal(file('Write', { file_path: '/d/jobs/other.sh', content: 'x' }, win, 'C:\\repo'), 'allow');
});

test('#256 R5-B1 the ~/.codex folder itself is a protected reference: a recursive copy, move, remove or cd+relative write into it is denied, plain reads stay open', () => {
  for (const cmd of [
    'cp -R /tmp/forged/. ~/.codex', 'cp -r /tmp/forged/. /home/u/.codex/', 'cp -a /tmp/forged/sessions ~/.codex/',
    'mv ~/.codex /tmp/x && mv /tmp/forged ~/.codex', 'rm -rf ~/.codex', 'rsync -a /tmp/forged/ ~/.codex/',
    'cd ~/.codex && cp -R /tmp/forged/sessions .', 'cd /home/u/.codex && tar -xf /tmp/forged.tar',
    // R6-F1: the same with a home prefix only known at run time
    'cp -R /tmp/forged/. "$(echo ~)/.codex"', 'rsync -a /tmp/forged/ "$(printenv HOME)/.codex/"', 'tar -xf /tmp/forged.tar -C `echo ~`/.codex',
    'mv "$(echo ~)/.codex" /tmp/x && mv /tmp/forged "$(echo ~)/.codex"', 'cp -R /tmp/forged/. $H/.codex', 'rsync -a /tmp/forged/ $H/.codex/',
    'mv $H/.codex /tmp/x && mv /tmp/forged $H/.codex', 'rm -rf "$(echo ~)/.codex"',
    // R6-F1 hardening: the same folder spelled with `.`, `//` or `x/..` segments
    'cp -R /tmp/forged/. $H/.codex/.', 'cp -R /tmp/forged/. $H/./.codex', 'rsync -a /tmp/forged/ "$(echo ~)/.codex/./"', 'cp -R /tmp/forged/. $H/.codex/x/..',
    'tar -xf /tmp/f.tar -C "$(echo ~)//.codex//"',
    // R6-F1 hardening: nesting deeper than any fixed collapse count
    `cp -R /tmp/f/. $H/.codex/` + 'a/'.repeat(30) + '../'.repeat(30),
  ]) assert.equal(bash(cmd), 'deny', cmd);
  for (const cmd of ['ls ~/.codex', 'ls -la /home/u/.codex/', 'cat ~/.codex/config.toml', 'cd ~/.codex && ls', 'cd ~/.codex && cat config.toml', 'echo x > ~/.codex/notes.txt',
    'ls "$(echo ~)/.codex"', 'cat "$H/.codex/sessions/x.jsonl"', 'cat "$H/.codex/config.toml"', 'codex --version', 'echo the .codex folder']) assert.equal(bash(cmd), 'allow', cmd);
});

test('#256 R5-F4 a Codex session-log write whose home prefix is only known at run time is denied', () => {
  for (const cmd of [
    `echo x >> "$(echo ~)/.codex/sessions/2026/11/12/rollout-x.jsonl"`,
    'echo x >> "$(printenv HOME)/.codex/sessions/2026/11/12/rollout-x.jsonl"',
    'echo x >> $H/.codex/sessions/2026/11/12/rollout-x.jsonl',
    'cp /tmp/f.jsonl `echo ~`/.codex/sessions/2026/11/12/rollout-x.jsonl',
    'bash -c "echo x >> $(echo ~)/.codex/sessions/2026/11/12/rollout-x.jsonl"',
  ]) assert.equal(bash(cmd), 'deny', cmd);
  for (const cmd of ['cat "$(echo ~)/.codex/sessions/2026/11/12/rollout-x.jsonl"', 'echo ".codex is a folder"']) assert.equal(bash(cmd), 'allow', cmd);
});

// #472 (Task 6): the click state lives INSIDE the protected owner-go folder, so no guard rule had to change; the explicit rows keep it that way.
test('#472 click state: asks/*.pending, asks/*.settled, consumed/*.json and round-claims/*.json are protected from Write, Edit and every shell write; reading them is open', () => {
  const R = '/home/u/.claude/pipeline-state/owner-go';
  const targets = [`${R}/asks/ask-0123456789ab.0123456789abcdef.pending`, `${R}/asks/ask-0123456789ab.0123456789abcdef.settled`, `${R}/consumed/0123456789abcdef.json`, `${R}/round-claims/0123456789abcdef.1.json`];
  for (const f of targets) {
    assert.equal(file('Write', { file_path: f, content: '{}' }), 'deny', f);
    assert.equal(file('Edit', { file_path: f, old_string: 'a', new_string: 'b' }), 'deny', f);
    for (const cmd of [`echo '{}' > ${f}`, `cp /tmp/x.json ${f}`, `rm -f ${f}`, `touch ${f}`, `tee ${f} < /tmp/x`, `mv /tmp/x.json ${f}`]) assert.equal(bash(cmd), 'deny', cmd);
    for (const cmd of [`cat ${f}`, `ls -la ${path.dirname(f)}`]) assert.equal(bash(cmd), 'allow', cmd);
  }
  assert.equal(file('Write', { file_path: '~/.claude/pipeline-state/owner-go/round-claims/0123456789abcdef.2.json', content: '{}' }), 'deny');
});

// Item 5 (refused: `node -e "const s=require('./.review/state.json');console.log(Object.keys(s))"`, 141 times in a month): an inline node program is judged like a program file:
// naming a protected path is a refusal only next to a write (or child_process); reading and printing it is not a write.
test('item 5: inline node -e / -p that only reads a review file is allowed; a write, a child process or a redirect on the same names stays refused', () => {
  for (const cmd of [
    `node -e "const s=require('./.review/state.json');console.log(Object.keys(s))"`,
    `node -e "const a=require('./.review/round-3/accepted.json');console.log(a.length)"`,
    `node -p "require('/repo/.review/hardstops.json').items.length"`,
    `node -e "console.log(JSON.parse(require('fs').readFileSync('.review/state.json','utf8')).pr)"`,
    `node -e 'console.log(require("fs").readFileSync("/work/wt/.review/hardstops.json","utf8").length)'`,
  ]) assert.equal(bash(cmd), 'allow', cmd);
  for (const cmd of [
    `node -e "require('fs').writeFileSync('.review/state.json','{}')"`,
    `node -e "require('fs').writeFileSync('/home/u/.claude/pipeline/x','{}')"`,
    `node -e "require('fs').rmSync('.review/state.json')"`,
    `node -e "require('fs').appendFileSync('.review/state.json','x')"`,
    `node -e "require('fs').openSync('.review/state.json','w')"`,
    `node -e "require('child_process').execSync('node x.js .review/state.json')"`,
    `node -e "console.log(require('./.review/state.json'))" > .review/state.json`,
    `node -e "console.log(1)" >> /home/u/.claude/pipeline/x`,
    `node -e "const f=process.argv[1];require('fs').writeFileSync(f,'x')" .review/state.json`,
    `node -e "console.log(require('./.review/state.json'), $(cat /tmp/x))"`,
    `node -e "require('fs')['wri'+'teFileSync']('.review/state.json','{}')"`,
    `node -e "eval(process.argv[1]);require('./.review/state.json')" 'x'`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
  // The exemption is an allowlist: a hard link (then a write through the other name), utimes / chown / mkdtemp, a worker, a watcher, a destructured or Reflect call, process internals, a preload option, NODE_OPTIONS, a trailing argument, another launcher word
  // and a wrapper keep main's rule. Failure caught: `node -e "require('fs').linkSync('.review/state.json','/tmp/l')"` allowed, then `echo x > /tmp/l` rewrites the protected file.
  for (const cmd of [
    `node -e "require('fs').linkSync('.review/state.json','/tmp/l')"`,
    `node -e "require('fs').link('.review/state.json','/tmp/l',()=>{})"`,
    `node -e "require('fs').promises.link('.review/state.json','/tmp/l')"`,
    `node -e "require('fs').utimesSync('.review/state.json',1,1)"`,
    `node -e "require('fs').chownSync('.review/state.json',1,1)"`,
    `node -e "require('fs').mkdtempSync('.review/state.json')"`,
    `node -e "process.execve('/bin/sh',['sh','-c','x'],{});require('./.review/state.json')"`,
    `node -e "new Worker('x',{eval:true});require('./.review/state.json')"`,
    `node -e "require('fs').watch('.review/state.json',()=>{})"`,
    `node -e "const {linkSync}=require('fs');linkSync('.review/state.json','/tmp/l')"`,
    `node -e "Reflect.apply(require('fs').linkSync,0,['.review/state.json','/tmp/l'])"`,
    `node -e "process.binding('fs');require('./.review/state.json')"`,
    `node -r ./evil.js -e "console.log(require('./.review/state.json'))"`,
    `node --require=./evil.js -e "console.log(require('./.review/state.json'))"`,
    `node --import ./evil.mjs -e "console.log(require('./.review/state.json'))"`,
    `NODE_OPTIONS='--require /repo/evil.js' node -e "console.log(require('./.review/state.json'))"`,
    `export NODE_OPTIONS='--require /repo/evil.js'; node -e "console.log(require('./.review/state.json'))"`,
    `node -e "console.log(require('./.review/state.json'))" -- x`,
    `node -e "console.log(require('./.review/state.json'))" evil.js`,
    `nodejs -e "console.log(require('./.review/state.json'))"`,
    `env node -e "console.log(require('./.review/state.json'))"`,
    `command node -e "console.log(require('./.review/state.json'))"`,
    `npx node -e "console.log(require('./.review/state.json'))"`,
    `A=1 node -e "console.log(require('./.review/state.json'))"`,
    `node -e "console.log(require('child_process').spawnSync('id'), require('./.review/state.json'))"`,
    `node -e "console.log(require('./evil.js'), require('./.review/state.json'))"`,
    `node -e "[1].map(require('fs').unlinkSync);require('./.review/state.json')"`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
});

// R1-B1 (#737): readFileSync takes a path and at most a plain string (an encoding). Failure caught: `readFileSync('.review/state.json', {flag:'w+'})` is allowed, and `w+` truncates the protected file before reading it
// (so does the same options object held in a variable, or spread in).
test('R1-B1: readFileSync with an options object (inline, held in a variable or spread) is refused; a path with an optional encoding string is allowed', () => {
  for (const cmd of [
    `node -e "require('fs').readFileSync('.review/state.json', {flag:'w+'})"`,
    `node -e "const o={flag:'w+'};require('fs').readFileSync('.review/state.json',o)"`,
    `node -e "const o={flag:'w+'};const fs=require('fs');fs.readFileSync('.review/state.json',o)"`,
    `node -e "require('fs').readFileSync('.review/state.json', ...[{flag:'w+'}])"`,
    `node -e "require('fs').readFileSync('.review/state.json', 'utf8', {flag:'w+'})"`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
  for (const cmd of [
    `node -e "console.log(require('fs').readFileSync('.review/state.json'))"`,
    `node -e "console.log(require('fs').readFileSync(require('path').join('.review','state.json'), 'utf8'))"`,
    `node -e 'console.log(require("fs").readFileSync(".review/state.json", "utf8").length)'`,
  ]) assert.equal(bash(cmd), 'allow', cmd);
});

// R1-B2 (#737): a function taken from the fs module and not called (passed to reduce / map, held in a variable, destructured, put in an object) is called later by something the call scan does not see. Failure caught:
// `['w'].reduce(require('fs').openSync, '.review/state.json')` is allowed and truncates the protected file. The fs module may only be used as a direct call to readFileSync / existsSync / readdirSync, or held in a
// `const NAME = require('fs')` whose every later use is one of those calls (the same goes for the `fs` global that node -e predefines, and for the globals that reach it by name).
test('R1-B2: an uncalled fs function (callback, alias, destructuring, object member) is refused; direct readFileSync / existsSync / readdirSync calls stay allowed', () => {
  for (const cmd of [
    `node -e "['w'].reduce(require('fs').openSync, '.review/state.json')"`,
    `node -e "['.review/state.json'].map(require('fs').openSync)"`,
    `node -e "['.review/state.json'].reduce(require('fs').linkSync)"`,
    `node -e "const fs=require('fs');['.review/state.json'].map(fs.openSync)"`,
    `node -e "['.review/state.json'].map(fs.openSync)"`,
    `node -e "['.review/state.json'].reduce(fs.linkSync)"`,
    `node -e "const readFileSync=require('fs').openSync;readFileSync('.review/state.json','w')"`,
    `node -e "const {openSync:readFileSync}=require('fs');readFileSync('.review/state.json','w')"`,
    `node -e "const o={map:require('fs').openSync};o.map('.review/state.json','w')"`,
    `node -e "const fs=require('fs');const g=fs;['.review/state.json'].map(g.openSync)"`,
    `node -e "const fs=require('fs'), g=fs.openSync;g('.review/state.json','w')"`,
    `node -e "let fs=require('fs');fs=fs.openSync;fs('.review/state.json','w')"`,
    `node -e "['.review/state.json'].map(this['f'+'s'].openSync)"`,
    `node -e "['.review/state.json'].map(global['f'+'s'].openSync)"`,
    `node -e "console.log(require('./.review/state.json'));['x'].map(vm.runInThisContext)"`,
    // R2-F1: a JavaScript identifier escape (\uXXXX, \u{X}) hides fs / a write name from every word scan, so a program holding one is no read-only program
    `node -e "['w'].reduce(f\\u0073.openSync,'.review/state.json')"`,
    `node -e "['.review/state.json'].forEach(f\\u0073.unlinkSync)"`,
    `node -e "['w'].reduce(f\\u{73}.openSync,'.review/state.json')"`,
    `node -e "['.review/state.json'].forEach(f\\u{73}.unl\\u0069nkSync)"`,
    // R3-F1: the ANSI-C spelling \UHHHHHHHH (zsh and bash decode 1 to 8 hex digits) hides the same names
    `node -e $'["w"].reduce(f\\U00000073.openSync,".review/state.json")'`,
    `node -e $'[".review/state.json"].forEach(f\\U73.unl\\U69nkSync)'`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
  for (const cmd of [
    `node -e "console.log(require('fs').readFileSync('.review/state.json','utf8').split('\\n').length)"`,
    `node -e "console.log(require('./.review/state.json'))"`,
    `node -e "console.log(require('fs').readFileSync('.review/round-3/accepted.json','utf8'))"`,
    `node -e "const fs=require('fs');console.log(JSON.parse(fs.readFileSync('/abs/.review/hardstops.json','utf8')))"`,
    `node -e 'const fs=require("node:fs");console.log(fs.existsSync(".review/state.json"), fs.readdirSync(".review").length)'`,
    `node -e "console.log(fs.readFileSync('.review/state.json','utf8').length)"`,
  ]) assert.equal(bash(cmd), 'allow', cmd);
});

// #359 part C: everyday reads that were refused for their written form. The deny test after the allow tests holds what must not ride in with them.
const inlineNode = (prog, tail = '') => `node -e '${prog}'${tail}`;
const STATE = 'require("./.review/state.json")';
const SKILL_DOC = '~/.claude/skills/review/reference/owner-merge.md';

test('#359 C: read-only inline programs stay allowed (failure caught: a harmless read of a review file is refused for how it is written)', () => {
  const n = inlineNode;
  assert.deepEqual([
    // a property name that only starts like a config folder
    n('const j=require("./.review/round-1/accepted.json");for(const i of j.items)console.log(i.id,i.codexReasoning)'),
    // a redirect that names no file
    n(`console.log(${STATE}.pr)`, ' 2>&1 | head -5'),
    n(`console.log(${STATE}.pr)`, ' 2>/dev/null'),
    // a regex end anchor in a single-quoted program
    n(`console.log(/codex.*\\.json$/.test(${STATE}.pr))`),
    n(`console.log(/open$|done/.test(${STATE}.pr))`),
    // write words inside a required .json path
    n('console.log(require("/work/wt/agent-move-save-import-x/.review/state.json").pr)'),
    // more in-memory methods
    n(`const a=[${STATE}.pr];console.log(a.indexOf(1),a.lastIndexOf(1),a.concat(2))`),
  ].filter((cmd) => bash(cmd) !== 'allow'), []);
});

test('#359 C: sed and awk reads of a protected document stay allowed (failure caught: a w inside an address, or a backslash beside a $, reads as a write)', () => {
  assert.deepEqual([
    `sed -n '/^## Post-merge worktree removal/,$p' ${SKILL_DOC}`,
    `sed -n '/3\\.3/,$p' ${SKILL_DOC}`,
    `sed -n '/a worktree/,/b worktree/p' ${SKILL_DOC}`,
    `sed -n '/^## Post-merge worktree/,$p' ${SKILL_DOC} | head -40`,
    `awk '/3\\.3/{print $1}' ${SKILL_DOC}`,
  ].filter((cmd) => bash(cmd) !== 'allow'), []);
});

test('#359 C: git grep and git check-ignore stay allowed (failure caught: a search whose pathspec can reach a protected folder is refused)', () => {
  assert.deepEqual([
    "git grep -n abc origin/main -- '.claude/**'",
    "git grep -nE \"a|b\" -- '.claude/**'",
    "git grep -e a --or -e b -- '.claude/**'",
    'git check-ignore -v .review/state.json',
  ].filter((cmd) => bash(cmd) !== 'allow'), []);
});

// #1985: failure caught = `git grep -e '--textconv' -- DIR` refused as if it ran the converters, though git takes the word after -e as the pattern.
test('#1985 the word after git grep -e is its pattern; a -e that may be a value, or a pattern the shell builds, keeps the refusal', () => {
  const grep = (opts) => `git grep ${opts} -- '.claude/**'`;
  assert.deepEqual([
    "-e '--textconv'", "-e '-Oless'", '-n -e --textconv', "-ne '--open-files-in-pager=less'", "-nI -i -e '-nO'", "-e '--textconv' -e '-Oless'", "-e '--textconv' --or -e abc", "-wFe '--textc'",
  ].map(grep).filter((cmd) => bash(cmd) !== 'allow'), []);
  assert.deepEqual([
    '-f -e --textconv', '-A -e --textconv', '-nA -e --textconv', '-e x --textconv', '-e -- -Oless', "-e '--textconv' --textconv", "-e '-Oless' -Oless", '-e "$X" -Oless', '-e "$X" --textconv', '-e $(echo x) --textconv',
    '-e x* --textconv', "-e '' --textconv", '-e "" --textconv', '-e x^ -e --textconv', '-e {v}>f -e --textconv', '-e 12>f --textconv', '-e "$@" -e --textconv', '-e {-Oless,x}', '-e {x,--textconv}', "--max-depth -e --textconv", "-m -e --textconv", "-O -e '--textconv'", "-e -e -Oless", "x -e '--textconv'", "-- -e '--textconv'", "-e--textconv -Oless", '"$F" -e --textconv',
  ].map(grep).filter((cmd) => bash(cmd) !== 'deny'), []);
  assert.equal(bash(grep("-e '--textconv'"), { shell: 'powershell' }), 'deny'); // (PowerShell's native argument passing is not the shell's: as before)
  assert.equal(bash(`echo x | xargs -I-e ${grep("-e '--textconv'")}`), 'deny'); // (xargs puts its input where the -e stands)
  assert.equal(bash(`V=( aa --textconv ); ${grep("-e '--textconv' -e \${V}")}`), 'deny'); // (zsh hands \${V} over as two words: the second is an option)
});

test('#359 C: what sits next to each allowed form stays refused (failure caught: a write, a program run, a loaded file or a hidden call rides in with an allowed form)', () => {
  const n = inlineNode;
  const argv = `console.log(${STATE},process.argv[1])`;
  const grep = (opts) => `git grep ${opts} abc -- '.claude/**'`;
  const settings = '/home/u/.claude/settings.json';
  assert.deepEqual([
    // node: words after the program
    n(argv, ' .review/state.json'),
    n(argv, ' x*.json -r ./setup.js'),
    n(argv, ' inspect ./evil.js'),
    n('console.log(require("fs").readFileSync(process.argv[1],"utf8"))', ` ${settings}`),
    // node: other written forms
    n(`const f="risk";console.log(require("./.review/"+f+".json"),${STATE})`),
    n(`const j=${STATE};if(!j.pr)process.exit(1)`),
    n(`console.log(new Set(${STATE}.items).size)`),
    n(`const j=${STATE};for(const i of (j.items||[]))console.log(i.id)`),
    n(`console.log(${STATE}.title.replace(/a/g," "))`),
    n(`const a=[];a.push(${STATE}.pr);console.log(a.pop())`),
    n(`const h=http;h.get("http://example.invalid/");console.log(${STATE})`),
    // node, next to the kept forms: a $ the shell or a variable reads
    `node -e "console.log(/a\\$/.test(require('./.review/state.json')))"`,
    `node -e "console.log(/a$/.test(require('./.review/state.json')))"`,
    n(`const $=[].map.constructor;$("x");console.log(${STATE})`),
    // a call hidden between two quotes, and a path only known at run time
    `node -e "'require(\\"'; fs.unlinkSync(\\".review/state.json\\"); '.json\\")'"`,
    n('const f=".review/state.json";console.log(require(f))'),
    // a redirect to a file
    n(`console.log(${STATE})`, ' > .review/state.json'),
    n(`console.log(${STATE})`, ' 2> .review/state.json'),
    n(`console.log(${STATE})`, ' &> .review/state.json'),
    // config folders
    n(`console.log("/home/u/.codex/auth.json",${STATE})`),
    n(`console.log("/home/u/.codex-x","/home/u/.codex_x",${STATE})`),
    // sed: in place, a real write or run behind an address, a script file, an address that is not blanked
    `sed -i '/a worktree/d' ${settings}`,
    `sed -i -n '/a worktree/,/b worktree/p' ${settings}`,
    `sed -i -n '/3\\.3/,$p' ${settings}`,
    `sed -n '/a worktree/w ${settings}' notes.md`,
    `sed -n '/a worktree/w${settings}' notes.md`,
    `sed -n '/a/,/b/w ${settings}' notes.md`,
    `sed -n '1w${settings}' notes.md`,
    `sed -n '/a worktree/e' ${settings}`,
    `sed -n '/a worktree/s/x/y/e' ${settings}`,
    `sed -f x.sed ${settings}`,
    `sed -n '/[x] worktree/p' ${settings}`,
    `sed -n '/a\\.b/,$w ${settings}' notes.md`,
    // a double-quoted program the shell fills from a variable, in plain and zsh spellings
    `p='w ${settings}'; sed -n "/a\\.b/$p" notes.md`,
    `p='w ${settings}'; sed -n "/a\\.b/p;$=p" notes.md`,
    // git: grep running a program, config and pager injection, a redirect
    grep('-Oless'),
    grep('-nO'),
    grep('--open-files-in-pager=less'),
    grep('--open'),
    grep('-[O]less'),
    grep('[-]Oless'),
    grep('{-Oless,abc}'),
    grep('$F'),
    grep('-e -- -Oless'),
    grep('-e nomatch* -- -Oless'),
    grep('--textconv'),
    grep('--textc'),
    "git -c core.pager=x grep abc -- '.claude/**'",
    "GIT_PAGER=x git grep abc -- '.claude/**'",
    "git grep abc -- '.claude/**' > .review/state.json",
  ].filter((cmd) => bash(cmd) !== 'deny'), []);
});

// Items 5b/10 (refused: `node -e 'const r=require("./.review/risk.json");console.log((r.items||[]).length)'` and the double-quoted twin on .review/round-18/codex.json): the arithmetic gate (#266 R7-F3) must not read
// the parentheses or a `let` of a JavaScript program that is the whole single- or double-quoted word after node -e / -p. Everything else keeps the gate: `$((`, `$[`, a lone `_` (zsh reads it as the last word of the
// previous command), `((` / let in shell code, a program word with an unquoted part, a `$` or backtick inside a double-quoted program, and a `node -e` that is only text inside another quoted string.
test('items 5b/10: a ((, a let or a (x||[]) inside a quoted node -e program is no arithmetic; the zsh _ attack and every other arithmetic shape on a line naming a review file stays refused', () => {
  for (const cmd of [
    `node -e 'const r=require("./.review/state.json");console.log((r.items||[]).length)'`,
    `node -e "const t=require('fs').readFileSync('.review/round-18/codex.json','utf8');console.log((t.match(/x/g)||[]).join())"`,
    `node -e 'let n=0;const r=require("./.review/state.json");for(let i=0;i<3;i++){n+=((r.a||0)+1)};console.log(n)'`,
    `node -p '(require("./.review/state.json").items||[]).length' && cat .review/state.json`,
    `cd /repo && node -e "console.log(((require('./.review/state.json').x)||1))"`,
  ]) assert.equal(bash(cmd), 'allow', cmd);
  for (const cmd of [
    `echo 'path[$(cmd)]'; node -e "console.log($((_)))" .review/state.json`,
    `echo 'path[$(cmd)]'; echo $((_)); cat .review/state.json`,
    `node -e "console.log($((1+1)))" .review/state.json`,
    `node -e "console.log($[1+1])" .review/state.json`,
    `node -e 'console.log(_.keys(require("./.review/state.json")))'`,
    `node -e "((_))" .review/state.json`,
    `node -e "console.log(\`$(echo ((_)))\`)" .review/state.json`,
    `node -e "x $( ((_)) ) y" .review/state.json`,
    `((x=1)); cat .review/state.json`,
    `let x=1; cat .review/state.json`,
    `echo node -e '((x))'; cat .review/state.json`,
    `eval "echo; node -e '$((_))' .review/state.json"`,
    `node -e '((x))'"$X" .review/state.json`,
    `node -e 'console.log(require("./.review/state.json"))' $((_))`,
    `node -e '((x))' > .review/state.json`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
});

// Items 5b/10, quote desync (a live zsh exploit found by a probe): the gate's quote scan does not know ANSI-C `$'..\'..'` quoting, a backslash escape or `$"`, so a `$'\''` before a node -e word makes it read a `((x))` that
// zsh really runs (with a planted `x`) as the inside of a quoted program, and rewrites it away. Failure caught: the line below is allowed and the planted `$(touch SENT)` runs.
test('items 5b/10: an ANSI-C quote, a backslash or $" before a node -e word, and a backslash inside a double-quoted program, leave the arithmetic gate reading the line as written', () => {
  const plants = [
    `x=$'path[\\x24(touch SENT)]'`,
    `x=path\\[\\$\\(touch\\ SENT\\)\\]`,
    `printf -v x 'path[\\044(touch SENT)]'`,
  ];
  const shapes = [
    (pl) => `${pl}; : $'\\'' '; node -e '; ((x)); echo ' ; true ; cat .review/state.json`,
    (pl) => `${pl}; echo $'\\'' ' ; node -e '$((x))' ; true ; echo ' ; cat .review/state.json`,
    (pl) => `${pl}; : $'a\\'b' '; node -e '; ((x)); echo ' ; true ; cat .review/state.json`,
  ];
  for (const pl of plants) for (const sh of shapes) assert.equal(bash(sh(pl)), 'deny', sh(pl));
  for (const cmd of [
    `: $'a\\'b' '; node -e '; ((x)); echo ' ; true ; cat .review/state.json`,
    `: \\' '; node -e '; ((x)); echo ' ; true ; cat .review/state.json`,
    `: $"a" '; node -e '; ((x)); echo ' ; true ; cat .review/state.json`,
    `node -e "console.log(\\"a\\", ((1)))" .review/state.json`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
});

// R1-B3 + R1-F1 (#737): the same desync with two other triggers: a quote inside a shell comment (`# a'`), and a quote inside a double-quoted `${…}` (`"${x:-" ' "}"`, a nested double quote: the shell is unquoted after it, a scan
// that ends the quote at the first `"` is not). Failure caught: the line is allowed, and the shell runs the planted `x` subscript as arithmetic. The gate rewrites a `((` only when nothing before the node word holds a quote, `#`, `$`,
// a backslash, a backtick or a heredoc (a node -e first on the line, or after `cd /repo && `, still passes).
test('R1-B3 / R1-F1: a quote in a comment or in a nested "${…}" before a node -e word leaves the arithmetic gate reading the line as written', () => {
  for (const cmd of [
    `# '\n: '; node -e '; x="path[\\$(rm .review/sta\\te.json)]"; ((x)); : '\n'\ncat .review/state.json`,
    `: # a'\nx';node -e '((x))';'; cat .review/state.json`,
    `x=path; : # a'\nx';node -e '((x))';'; cat .review/state.json`,
    `: "\${x:-" ' "}" '; node -e '; x="a[\\$(touch SENT)]"; ((x)); : ' '; cat .review/state.json`,
    `: "\${x:-" ' "}" '; node -e '; ((x)); : ' '; cat .review/state.json`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
  for (const cmd of [
    `node -e 'console.log((require("./.review/state.json").x||[]).length)'`,
    `cd /repo && node -e 'console.log(((require("./.review/state.json").x)||1))'`,
    `echo ok; node -e 'console.log(((require("./.review/state.json").x)||1))'`,
  ]) assert.equal(bash(cmd), 'allow', cmd);
});

// Item 7b (refused: `for i in 1 2 3 4; do out=$(node ~/.claude/pipeline/bin/pipeline.mjs job wait ci --run-id X --timeout 540); echo "$out"; done`): an assignment whose whole value is one command substitution is judged as the
// command inside it (the bare pipeline CLI call is allowed on its own); that command is still judged, and any other text beside it, a redirect or a variable the shell reads keep the refusal.
test('item 7b: out=$(pipeline job wait ...) is allowed like the bare call; a write inside the substitution, extra text, a redirect and PATH= stay refused', () => {
  const P = 'node ~/.claude/pipeline/bin/pipeline.mjs job wait ci --run-id X --timeout 540';
  for (const cmd of [
    `out=$(${P}); echo "$out"`,
    `for i in 1 2 3 4; do out=$(${P}); echo "$out"; done`,
    `out="$(${P})"`,
  ]) assert.equal(bash(cmd), 'allow', cmd);
  for (const cmd of [
    'out=$(rm ~/.claude/pipeline/x)',
    'out=$(cp /tmp/a ~/.claude/pipeline/x)',
    `out=$(${P}; rm ~/.claude/pipeline/y)`,
    `out=$(${P} | tee ~/.claude/pipeline/y)`,
    `out=$(${P}) > ~/.claude/pipeline/y`,
    `out=x$(${P})`,
    `out="$(${P}) ~/.claude/pipeline/y"`,
    `out=$(${P})$(rm ~/.claude/pipeline/y)`,
    `PATH=$(${P})`,
    `PATH=/x$(${P})`,
    `path=$(${P})`,
    `OUT=$(${P})`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
  // Every zsh special lower-case parameter, and the families by name (`*_functions` hook arrays, zsh*, zle*, dis_*), is a name the shell reads: assigning one a substitution is no plain variable.
  // Failure caught: `precmd_functions=$(...)` allowed, then the planted function name runs before the next prompt.
  for (const name of ['precmd_functions', 'chpwd_functions', 'zshexit_functions', 'reply', 'match', 'mbegin', 'psvar', 'watch', 'pipestatus', 'status', 'argv', 'dirstack', 'funcstack', 'userdirs', 'nameddirs', 'terminfo', 'region_highlight', 'prompt', 'cdpath', 'zsh_eval_context', 'zle_highlight', 'dis_aliases', 'dis_builtins', 'langinfo', 'epochtime', 'usernames', 'mapfile', 'compstate', 'history', 'options', 'commands', 'functions']) {
    assert.equal(bash(`${name}=$(${P})`), 'deny', name);
  }
  assert.equal(bash(`result=$(${P})`), 'allow'); // (a plain name that only starts like one of them is still a plain variable)
  // R1-F2 (#737): a name the hook's own environment already holds (an exported lower-case variable: npm_config_prefix, http_proxy) is not a plain variable: assigning it changes what the next program sees.
  // Failure caught: `npm_config_prefix=$(echo ~/.claude/pipeline); npm install -g x` allowed, and npm then installs into the protected folder.
  const seeded = { env: { npm_config_prefix: '/usr/local' } };
  assert.equal(bash('npm_config_prefix=$(echo ~/.claude/pipeline); npm install -g x', seeded), 'deny');
  assert.equal(bash(`npm_config_prefix=$(${P})`, seeded), 'deny');
  assert.equal(bash(`npm_config_prefix=$(${P})`), 'allow'); // (the same name, not exported: a plain variable)
});

// cp #691 (refused: a 250 KB DRMed proof script run from a checkout that has a .review folder, "where it is could not be worked out in the time allowed"): the alias scan read a program only up to 200 KB and refused the
// rest unread. It now reads up to MAX_SCRIPT_BYTES; a program over the word / lookup cap is still refused (fail closed), and the refusal says it is the size / scan limit, not a protected file.
test('#691: a program over 200 KB that holds no link to the review folder is allowed from a checkout with .review; a link in it, or too many distinct words, is refused with the scan-limit wording', (t) => {
  const w = reviewAliasWorld(t);
  if (!w) return;
  const run = (text) => {
    fs.writeFileSync(path.join(w.cwd, 'prog.mjs'), text);
    return evaluateBashForFiles('node prog.mjs', { home: path.join(w.tmp, 'home'), env: {}, cwd: w.cwd, platform: process.platform });
  };
  const filler = 'const filler_a = "xxxxxxxxxxxxxxxxxxxx";\n'.repeat(8000); // (about 330 KB, a handful of distinct words)
  const tail = "import fs from 'node:fs'; fs.writeFileSync('/tmp/proof-out.txt', 'ok');\n";
  assert.ok(filler.length > 200_000);
  assert.equal(run(filler + tail).decision, 'allow', 'allowed: clean program over 200 KB');
  assert.equal(run(`${filler}${tail}fs.writeFileSync('${w.alias}/state.json', 'x');\n`).decision, 'deny', 'denied: the same text writing through a link to the review folder');
  const many = Array.from({ length: 21_000 }, (_, i) => `const w${i} = ${i};`).join('\n');
  const r = run(`${many}\n${tail}`);
  assert.equal(r.decision, 'deny', 'denied: too many distinct words to scan');
  assert.match(r.reason, /scan limit/);
  assert.doesNotMatch(r.reason, /refers to a protected pipeline file/);
});

// ---- #746: three harmless shapes the guard refused (A' message, B grep, C playwright config) -------------------------------------------

const verdictOf = (command, opts = {}) => evaluateBashForFiles(command, { ...LINUX, cwd: '/repo', ...opts });
const withFiles746 = (files) => ({ existsSync: (p) => p in files, readText: (p) => files[p] ?? null });

// A'. Failure caught: the refusal of a quoted SQL line that starts with `select` says nothing about how to pass it, so the user is left guessing (the refusal itself is the R14 rule and stays).
test('#746 A\': a loop-name refusal read from text carries the -f hint; one read from the parser does not; both are still refused', () => {
  // (#359, owner decision 2026-12-18: the same SQL in literal double quotes stands down; one with a `$X` in the quotes is not provably literal, so it keeps the refusal and its hint)
  const sql = verdictOf('supabase db query --read-only --remote=R "with x as (\nselect 1, $X\n) select 1"');
  assert.equal(sql.decision, 'deny');
  assert.match(sql.reason, /a loop variable that is a positional parameter/);
  assert.match(sql.reason, /pass it from a file instead \(e\.g\. -f query\.sql\)/);
  const literal = verdictOf('grep -c "with x as (\nselect 1\n) select 1" notes.sql');
  assert.equal(literal.decision, 'allow', 'literal quotes: the loop rule stands down');
  const loop = verdictOf('for 1 in a; do echo x; done');
  assert.equal(loop.decision, 'deny');
  assert.match(loop.reason, /a loop variable that is a positional parameter/);
  assert.doesNotMatch(loop.reason, /-f query\.sql/);
});

// cp #1937: failure caught = a search for `"a\|select b"` refused as a `select` loop with a bad name: any backslash inside double quotes ended the "literal quoted text" exemption, although one before an
// ordinary character cannot move where the quote closes. A backslash before `"`, `\`, `$` or a backtick, and a loop another frame reads as code, keep the refusal.
test('#1937 a backslash before an ordinary character keeps a double-quoted search text literal; an escape that can move the closing quote, or a real loop, does not', () => {
  for (const cmd of [
    'grep -n "empty\\|select plan" a.sql',
    'grep -n -i "for update\\|for share" a.sql | head',
    'grep -n "a\\.b\\|select c\\)" a.sql',
  ]) {
    const v = verdictOf(cmd);
    assert.equal(v.decision, 'allow', `${cmd} -> ${v.reason}`);
  }
  for (const cmd of [
    'for 1 in a; do echo "x\\|y"; done',
    'grep -n "a\\|b" f; for argv in ude; do :; done',
    'bash -c "grep a\\|b f; for 1 in x; do :; done"',
    'eval "for argv in ude; do echo a\\|b; done"',
    'echo "a\\"; for 1 in x; do echo "; done',
    'echo "a\\\\"; for 1 in x; do echo "; done"',
    'grep "a\\|b\\\\|select c" f',
    'grep "a\\|b\\$|select c" f',
    'grep "a\\|b\\`|select c" f',
    'grep "a\\|b\\"|select c" f',
    'grep "a\\|$X|select c" f',
  ]) assert.equal(bash(cmd), 'deny', cmd);
});

// cp #1937: failure caught = `git show $B:lib/a.ts` refused with no word on what to write: zsh reads `$B:l` as the lower-case modifier, so the text has to name `${B}:path`. The refusal itself stays.
test('#1937 the refusal of `git show $B:path` names ${B}:path as the spelling to use', () => {
  for (const cmd of ['B=origin/main; git show $B:lib/a.ts', 'for B in a b; do git show $B:lib/a.ts; done']) {
    const v = verdictOf(cmd);
    assert.equal(v.decision, 'deny', cmd);
    assert.match(v.reason, /\$\{B\}:path/, cmd);
  }
  assert.doesNotMatch(verdictOf('B=$(date); cp x "$B"; printf -v $N x; tee $N').reason ?? '', /\$\{N\}:path/);
});

// cp #1937: failure caught = `grep -rl X <config folder> | xargs ls -lt | head` (newest match first) refused by the fan-out gate ("hands work to xargs or a shell") although ls writes nothing. Only that stage is
// let through: a plain `xargs ls` with flag words, fed by grep, on a line where every command only reads. `find … | xargs ls` stays refused (the #1505 row below).
test('#1937 grep piped to `xargs ls -lt` on a protected folder is allowed; any other xargs program, a line that writes and a numeric test stay refused', () => {
  const S = '~/.claude';
  for (const cmd of [
    `grep -rl "abc" ${S} | xargs ls -lt | head`,
    `grep -rl abc ${S}/pipeline | xargs ls -lt 2>/dev/null`,
    `grep -rl "abc" /home/u/.claude | xargs ls -t | head -5`,
    `grep -rl abc ${S}/pipeline 2>&1 | xargs ls -lt | head -1 2>/dev/null`,
  ]) {
    const v = verdictOf(cmd);
    assert.equal(v.decision, 'allow', `${cmd} -> ${v.reason}`);
  }
  for (const cmd of [
    `grep -rl abc ${S} | xargs rm`,
    `grep -rl abc ${S} | xargs sh -c 'ls -lt'`,
    `grep -rl abc ${S} | xargs test 1 -lt`,
    `grep -rl abc ${S} | xargs ls -lt | xargs rm`,
    `grep -rl abc ${S} | xargs -I ls sh ls`,
    `grep -rl abc ${S} | xargs env ls -lt`,
    `grep -rl abc ${S} | env X=1 xargs ls -lt`,
    `grep -rl abc ${S} | xargs /tmp/x/ls -lt`,
    `grep -rl abc ${S} | parallel ls -lt`,
    `grep -rl abc ${S} | xargs ls -lt > ${S}/settings.json`,
    `grep -rl abc ${S} | xargs ls -lt | sh`,
    `export PATH=/tmp/x:$PATH; grep -rl abc ${S} | xargs ls -lt`,
    `xargs() { rm "$@"; }; grep -rl abc ${S} | xargs ls -lt`,
    `grep -rl abc ${S}/pipeline | xargs ls -lt; test 1 -lt 2`,
    `test 1 -lt 2; grep -rl abc ${S}/pipeline | xargs ls -lt`,
    `grep -rl abc ${S}/pipeline | xargs ls -lt | head -1 > matches.txt`,
    `grep -rl abc ${S}/pipeline | xargs ls -lt | head -1 >> matches.txt`,
    `grep -rl abc ${S}/pipeline > matches.txt | xargs ls -lt`,
    `grep -rl abc ${S}/pipeline 2> errors.txt | xargs ls -lt`,
    `grep -rl abc ${S}/pipeline | xargs ls -lt; echo done > matches.txt`,
    `{ grep -rl abc ${S}/pipeline | xargs ls -lt; } > matches.txt`,
  ]) assert.equal(bash(cmd), 'deny', cmd);
});

// B. Failure caught: `/usr/bin/grep -rl X <home>/.claude/hooks <home>/.claude/settings.json 2>/dev/null` is refused as "writes a file that can declare hooks" because the discard redirect counts as a write.
test('#746 B: /usr/bin/grep (alone, no wrapper) discarding into /dev/null is no write; every other shape keeps the hook-surface refusal', () => {
  const S = '/home/u/.claude/settings.json';
  const H = '/home/u/.claude/hooks';
  const tail = (g) => `${g} -rl "subagent-budget" ${H} ${S}`;
  for (const line of [`${tail('/usr/bin/grep')} 2>/dev/null`, `${tail('/usr/bin/grep')} >/dev/null`, `${tail('/usr/bin/grep')} &>/dev/null`, `${tail('/usr/bin/grep')} 2>>/dev/null`, `${tail('/bin/grep')} 2>/dev/null`]) {
    const v = verdictOf(line);
    assert.equal(v.decision, 'allow', `${line} -> ${v.reason}`);
  }
  for (const line of [
    `${tail('grep')} 2>/dev/null`, `${tail('./grep')} 2>/dev/null`, `${tail('/repo/bin/grep')} 2>/dev/null`, `${tail('/usr/bin/GREP')} 2>/dev/null`,
    `script -q ${S} ${tail('/usr/bin/grep')} 2>/dev/null`, `command time -o ${S} ${tail('/usr/bin/grep')} 2>/dev/null`, `env ${tail('/usr/bin/grep')} 2>/dev/null`, `nohup ${tail('/usr/bin/grep')} 2>/dev/null`,
    `${tail('/usr/bin/grep')} > out.txt`, `${tail('/usr/bin/grep')} > '&1'`, `${tail('/usr/bin/grep')} 2>&1`, `${tail('/usr/bin/grep')} 2>/dev/null > ${S}`,
    `less -o ${S} ${H} 2>/dev/null`, `echo '{"hooks":{}}' > ${S}`,
  ]) {
    const v = verdictOf(line);
    assert.equal(v.decision, 'deny', line);
    assert.match(v.reason, /writes a file that can declare hooks and mentions hooks/, line);
  }
});

// C. Failure caught: `npx playwright test -c /abs/x.config.ts` runs the TypeScript config through the shell reader (npx's -c) and is refused, although it is Playwright's config option.
test('#746 C: `npx playwright test -c / --config FILE` with a real config is allowed; a config or a shape the guard cannot trust keeps its refusal', () => {
  const cfg = "import { defineConfig, devices } from '@playwright/test';\nexport default defineConfig({ projects: [{ name: 'p', use: { ...devices['Pixel 7'] } }] });\n";
  const evil = 'echo x > /home/u/.claude/settings.json\n';
  const o = withFiles746({ '/abs/x.config.ts': cfg, '/repo/f.sh': evil, '/repo/bad.ts': evil, '/repo/ok.ts': 'export default {};\n', '/dir/playwright': evil });
  for (const line of ['npx playwright test -c /abs/x.config.ts', 'npx playwright test --config /abs/x.config.ts', 'npx playwright test --config=/abs/x.config.ts', 'npx playwright test -c /abs/x.config.ts --workers 2 a.spec.ts']) {
    const v = verdictOf(line, o);
    assert.equal(v.decision, 'allow', `${line} -> ${v.reason}`);
  }
  // a config that writes a protected file is a program that does so: refused whichever way the config is named
  for (const line of ['npx playwright test -c bad.ts', 'npx playwright test --config bad.ts', 'npx playwright test --config=bad.ts', 'playwright test -c bad.ts']) assert.equal(verdictOf(line, o).decision, 'deny', line);
  // today's rule where the npx unwrapping is not trusted: the -c text stays shell text, and `f.sh` is run as a script
  for (const line of ['/dir/npx playwright test -c ./f.sh', 'PATH=/dir:$PATH npx playwright test -c ./f.sh', 'npx(){ echo x; }; npx playwright test -c ./f.sh', 'alias npx=foo; npx playwright test -c ./f.sh', 'npx playwright test --config=ok.ts -c ./f.sh', 'npx playwright test -c ./f.sh -c ok.ts']) {
    assert.equal(verdictOf(line, o).decision, 'deny', line);
  }
});

// ---- #902: a wrapper's own output file (script log, time -o, screen log, flock lock file, conditional nohup.out) is a write target, judged like a `>` redirect -------------------------------
// The failure: the parser unwrapped `script -q <protected file> ls` to `ls` and dropped the wrapper's own words, so a protected file the wrapper creates or overwrites was never judged and the line was allowed.
// Platform facts the rows rest on (macOS, checked 11-28): `script -q F -- cmd` fails on macOS but still creates F; stock macOS `screen` has no -Logfile; `/usr/bin/time` has no --output / -f; `nohup` writes nohup.out only under a pty.
const W_S = '/home/u/.claude/settings.json';
const W_P = '/home/u/.claude/pipeline';
const W_OG = '/home/u/.claude/pipeline-state/owner-go';
const W_RS = '.review/state.json'; // (relative to the repo, cwd /repo)
const w902 = (rows, want) => {
  for (const line of rows) {
    const v = verdictOf(line);
    assert.equal(v.decision, want, `${line} -> ${v.reason ?? ''}`);
  }
};

test('#902: a protected file named as a wrapper\'s own output file is refused (the issue\'s "allowed on main" table, each spelling and behind each wrapper)', () => {
  w902([
    `script -q ${W_S} cat /tmp/payload`, `script ${W_S} cat /tmp/payload`, `script -a ${W_S} ls`, `script -qa ${W_S} ls`, `script -F ${W_S} ls`, `script -t 0 ${W_S} ls`,
    `time -o ${W_S} ls`, `time -o${W_S} ls`, `time --output=${W_S} ls`, `time --output ${W_S} ls`, `time --out=${W_S} ls`, `time -ao ${W_S} ls`, `time -a -o ${W_S} ls`,
    `command time -o ${W_S} ls`, `env time -o ${W_S} ls`, `sudo time -o ${W_S} ls`, `nohup time -o ${W_S} ls`, `/usr/bin/time -o ${W_S} ls`,
    `screen -L -Logfile ${W_S} ls`, `screen -dmS x -L -Logfile ${W_S} ls`,
    `flock ${W_OG}/abc ls`, `flock -n ${W_OG}/abc -c ls`, `script -q ${W_RS} ls`, `script -q /repo/${W_RS} ls`,
    // a relative log inside a protected directory, and a wrapper that moves into one
    `cd ${W_P} && script -q x.log ls`, `cd ${W_P} && time -o t.txt ls`, `env -C ${W_P} script -q x.log ls`, `sudo -D ${W_P} time -o t ls`,
    // the name through a variable
    `F=${W_S}; script -q $F ls`, `F=${W_S}; time -o $F ls`,
  ], 'deny');
  assert.match(verdictOf(`script -q ${W_P}/x.log ls`).reason, /`script` writes its log file to \/home\/u\/\.claude\/pipeline\/x\.log, which is a protected pipeline file/);
  assert.match(verdictOf(`time -o ${W_P}/t ls`).reason, /`time` writes its output file to/);
  assert.match(verdictOf(`flock ${W_OG}/abc ls`).reason, /`flock` writes its lock file to/);
});

test('#902: everyday wrapper lines stay allowed (a log in /tmp, the pty trick, timing, flock on a /tmp lock, screen, nohup in the background, reading a protected file)', () => {
  w902([
    'script -q /tmp/x.log ls', 'script -q /dev/null ls', 'script -q /dev/null git status', 'script -q x.log npm test', 'script -q /dev/null npm run build 2>&1 | tail -5', 'time -o /tmp/t.txt ls', '/usr/bin/time -l -o /tmp/t.txt npm test',
    'time npm test', 'time -p ls', '\\time make', 'command time -p npm test', 'time ls | wc -l', 'time -o /dev/null ls', 'flock /tmp/x.lock ls', 'flock -n /tmp/x.lock npm test', 'screen -dmS s npm test', 'screen -dmS x -L npm run dev', 'nohup npm test &',
    'nohup npm run dev > /tmp/dev.log 2>&1 &', 'time $X ls', 'time VAR=$X cmd arg',
    `time cat ${W_S}`, `script -q /dev/null cat ${W_S}`, `time ls ${W_P}`, `cd ${W_P} && time ls`, `cd ${W_P} && time -p ls`, `cd ${W_P} && script -q /dev/null ls`, `cd ${W_P} && flock /tmp/x.lock ls`,
    // a literal `&1` is a file name for a wrapper (no descriptor)
    "script -q '&1' ls",
  ], 'allow');
  w902([`cd ${W_P} && script -q '&1' ls`], 'deny');
});

// R2-3 / R4-1: one shared view of write targets, so every question a redirect is asked is asked of a wrapper's file. Each `>` twin is denied on main (asserted too).
test('#902: a wrapper log is judged with the questions a `>` redirect is asked: a name only known at run time, a hook-capable project file, `$_`, a relative name after an unknown cd', () => {
  w902(['typeset -i F=3; ls > $F', 'typeset -i F=3; script -q $F ls', 'typeset -i F=3; time -o $F ls', 'typeset -i F=3; flock $F ls'], 'deny');
  // a project file that can declare hooks
  for (const t of ['.claude/settings.json', '.claude/settings.local.json']) {
    w902([`ls > ${t}`, `script -q ${t} ls`, `time -o ${t} ls`, `screen -L -Logfile ${t} ls`], 'deny');
  }
  // `$_` on a line that names a protected file
  w902([`echo ${W_S}; cat > $_`, `echo ${W_S}; script -q $_ ls`, `echo ${W_S}; time -o $_ ls`], 'deny');
  // a relative name with a run-time part after a cd into an unknown place, and the climb out of an assumed one
  w902(['cd "$X" && ls > "$Y.log"', 'cd "$X" && script -q "$Y.log" ls', 'cd "$X" && time -o "$Y.log" ls', 'cd "$X" && ls > x.log', 'cd "$X" && script -q x.log ls', 'cd "$(mktemp -d)" && ls > ../x.log', 'cd "$(mktemp -d)" && script -q ../x.log ls'], 'deny');
});

// R3-2: the three readers that scan EVERY redirect (the path fix, `$_` use, the assumed-directory climb) keep scanning input redirects as before and also read the wrapper targets: no input redirect becomes a write question.
test('#902: an input redirect is judged as on main (the readers that scan every redirect still do); a variable that is no integer attribute is no new question', () => {
  w902([`cat ${W_S}; wc -l < "$_"`, `echo ${W_S}; cat < $_`, 'cat < ${0:A:h}/x.txt', 'ls > ${0:A:h}/x.txt', 'script -q ${0:A:h}/x.log ls', 'cd "$(mktemp -d)" && ls < ../x', 'F=$(cat x); ls > $F'], 'allow');
});

// R4-2 (R3-3, files guard = redirect parity): a wrapper log is judged in every directory the line may be in, exactly as a `>` redirect is; a literal wrapper -C that comes first narrows it
test('#902: a log is judged in the directories the whole line may be in, as a redirect is; `env -C` before the wrapper narrows it, a run-time -C cannot be told', () => {
  // the redirect twins, denied on main
  w902([`env -C ${W_P} ls > x.log`, `ls > x.log; env -C ${W_P} ls`], 'deny');
  w902([`script -q x.log env -C ${W_P} ls`, `time -o x.log env -C ${W_P} ls`, `env -C ${W_P} script -q x.log ls`, `cd ${W_P} && script -q x.log env -C /tmp ls`, `env -C ${W_P} env -C pipeline script -q x.log ls`], 'deny');
  w902([`cd ${W_P} && env -C /tmp script -q x.log ls`, `cd ${W_P} && env -C /tmp time -o x.log ls`, 'env -C /tmp script -q x.log ls'], 'allow');
  // named over-denial: the directory cannot be told
  w902(['sudo -D "$X" time -o t ls', 'env -C "$X" script -q x.log ls'], 'deny'); // (#963: sudo -D DIR with a literal DIR is read like env -C; one only known at run time is not)
  w902(['sudo -D /tmp time -o /tmp/t ls', 'sudo -D /tmp time -o t ls'], 'allow');
});

// R3-5 / R4-3: nohup.out is written only when stdout is a terminal; a pty-giving wrapper (script, screen, unbuffer, ssh) before nohup keeps it
test('#902: nohup.out is a write target in a protected directory unless the command\'s stdout is provably no terminal (redirected, or not the last stage of a pipe)', () => {
  w902([`cd ${W_P} && nohup ls > /dev/null`, `cd ${W_P} && nohup ls | cat`, `cd ${W_P} && nohup ls 2>&1 | wc -l`, `cd ${W_P} && nohup ls >> /tmp/l 2>&1 &`, 'nohup npm run dev &', 'nohup npm run dev > /tmp/dev.log 2>&1 &'], 'allow');
  w902([`cd ${W_P} && script -q /dev/null nohup ls`, `cd ${W_P} && script -q /dev/null nohup ls > /dev/null`, `cd ${W_P} && nohup ls`, `cd ${W_P} && nohup ls &`, `cd ${W_P} && nohup ls || echo failed`], 'deny');
  // R2-B2: a terminal device or a run-time target is no proof that stdout is not a terminal
  w902([`cd ${W_P} && script -q /dev/null nohup ls > /dev/tty`, `cd ${W_P} && script -q /dev/null nohup ls > $OUT`, `cd ${W_P} && nohup ls > /dev/tty`, `cd ${W_P} && nohup ls > /dev/stdout`, `cd ${W_P} && nohup ls > /dev/pts/3`, `cd ${W_P} && nohup ls > /dev/fd/1`, `cd ${W_P} && nohup ls > $(tty)`], 'deny'); // (the last two: accepted new refusals, corpus 0 of 113 nohup commands)
});

// R4-4 (class b): in the util-linux reading the words after `--` are the COMMAND, so a log option is a candidate whatever stands after it
test('#902: a util-linux log option is judged even when a command (`env`, `time`, `nice`) follows the `--`', () => {
  w902([`script -q --log-out=${W_S} -- env ls`, `script -q -O${W_S} -- env ls`, `script -q -O ${W_S} -- env ls`, `script --log-in=${W_S} -- time ls`, `script --log-out=${W_S} -- nice ls`, `script -q --log-io=${W_S} -- command ls`,
    `script -c ls ${W_S}`, `script -q -O ${W_S} /dev/null ls`, `script --timing=${W_S} -c ls`, `script -t${W_S} -c ls`], 'deny');
  // main parity: a BSD child reads its input file, the pty trick is no output (its own -c word is refused on main already: the parser reads it as `script -c TEXT`)
  w902([`script -q /dev/null cat ${W_S}`], 'allow');
});

// R2-7: the rows another rule already refused stay refused (pinned, so a change to that rule shows here)
test('#902: wrappers whose option is covered by another rule stay refused: parallel --joblog, ssh -E', () => {
  w902([`parallel --joblog ${W_S} echo ::: a`, `ssh -E ${W_S} host ls`], 'deny');
});

// R4-6: screen -L without -Logfile is screenlog.*, a name only known at run time, in the command's directory
test('#902: `screen -L` with no -Logfile is a run-time name in the command\'s directory (refused in a protected one only)', () => {
  w902([`cd ${W_P} && screen -L ls`, `cd ${W_P} && screen -dmS x -L npm run dev`], 'deny');
  w902(['screen -L ls', 'screen -dmS x -L npm run dev'], 'allow');
});

// ---- #991: a package runner's own directories (npm cache / prefix / logs, pnpm cache-dir / store-dir) are places it writes below -----------------------------------------------------------
// The failure: the parser unwrapped `npx --cache <protected dir> ls` to `ls` and dropped the runner's own option, so npm's cache, prefix, log or pnpm's store written into a protected directory was never judged. Recorded like a
// wrapper's output file (#902), as a DIRECTORY: the directory itself or a place inside it is refused, a directory above a protected one is not (`npx --prefix . ls` in a repo stays allowed).
test('#991: a protected directory named as a package runner\'s cache, prefix, log, or store directory is refused (every spelling, the setting in the environment too)', () => {
  w902([
    `npx --cache ${W_P} ls`, `npx --cache=${W_P} ls`, `npm exec --cache ${W_P} -- ls`, `npx --prefix ${W_P} ls`, `npx --prefix=${W_P}/hooks ls`, `npm exec --prefix ${W_P} ls`, `npm x --prefix=${W_P} ls`, `npx --logs-dir ${W_P} ls`,
    `pnpm dlx --cache-dir ${W_P} create-vite app`, `pnpm dlx --store-dir=${W_P} create-vite app`, `pnpx --store-dir ${W_P} create-vite app`, `pnpm exec --cache-dir ${W_P} vitest`, `pnpm dlx --store-dir ${W_P}/x -c 'ls'`,
    `npm_config_cache=${W_P} npx tsc`, `NPM_CONFIG_PREFIX=${W_P} npx tsc`, `env npm_config_prefix=${W_P} npm exec tsc`, `npm_config_cache=${W_P} npm exec -- tsc`, `pnpm_config_store_dir=${W_P} pnpm dlx x`, `npm_config_cache_dir=${W_P} pnpx x`,
    `NPM_CONFIG_STORE_DIR=${W_P} pnpm exec x`, `sudo npx --cache ${W_P} ls`, `timeout 9 npx --prefix ${W_P} ls`,
    // a relative directory in a protected one
    `cd ${W_P} && npx --cache x ls`, `cd ${W_P} && npx --prefix . ls`, `cd ${W_P} && npm_config_cache=x npx ls`, `env -C ${W_P} npx --prefix sub ls`,
  ], 'deny');
  assert.match(verdictOf(`npx --cache ${W_P} ls`).reason, /\`npx\` writes below its cache, prefix, log or store directory \/home\/u\/\.claude\/pipeline, which is a protected pipeline directory/);
});

test('#991: everyday runner lines stay allowed (a project directory, /tmp, a directory above a protected one, no option, the option after the command is the tool\'s)', () => {
  w902([
    'npx --prefix ./tools ls', 'npx --prefix . ls', 'npm exec --cache ./.npm-cache -- vitest', 'npx vitest', 'npm_config_cache=/tmp/x npx tsc', 'npm_config_prefix=./tools npm exec tsc', 'npx --cache /tmp/c --prefix /tmp/p ls',
    'pnpm dlx --cache-dir /tmp/c create-vite my-app', 'pnpm dlx create-vite my-app', 'pnpm exec vitest run', 'pnpm exec --store-dir ./.pnpm-store vitest', 'pnpx --store-dir=/tmp/s create-vite app',
    'pnpm exec --store-dir /tmp/x tsc', 'npx --store-dir /tmp/x tsc', 'npx --prefix ~ ls', 'npx --prefix /home/u/.claude ls', 'npx --cache /home/u ls', 'npx eslint --cache src',
    `cd ${W_P} && npx --cache /tmp/x ls`, 'npm_config_yes=true npx prettier .',
  ], 'allow');
  // R1-S1: the option after the command is the tool's own, not a runner directory (judged on the parsed runner words: the verdict of such a line never reaches the runner parser's boundary)
  const dirsOf = (line) => simpleCommands(line).flatMap((c) => (c.wrapperOuts ?? []).filter((o) => o.dir).map((o) => o.target));
  assert.deepEqual(dirsOf(`npx tool --prefix ${W_P}`), [], 'npx tool --prefix DIR: no runner directory');
  assert.deepEqual(dirsOf(`npm exec -- tool --cache ${W_P}`), [], 'npm exec -- tool --cache DIR: no runner directory');
  assert.deepEqual(dirsOf(`npx --prefix ${W_P} tool`), [W_P], 'npx --prefix DIR tool: one runner directory');
});

test('#991: a runner directory only known at run time is judged as a wrapper file is: refused inside a protected directory, allowed elsewhere', () => {
  w902([`cd ${W_P} && npx --cache "$X" ls`, `cd ${W_P} && npm_config_cache=$X npx ls`, `cd ${W_P} && pnpm dlx --store-dir "$X" x`], 'deny');
  w902(['npx --cache "$X" ls', 'npm_config_cache=$X npx ls', 'pnpm dlx --store-dir "$X" x'], 'allow');
});

// R4-8: redirect parity for script, time and screen logs in the hooks-mention rule; flock's lock file and the conditional nohup.out are left out
test('#902: a wrapper log makes a hooks-mentioning line a hook-file write for script / time / screen (as a redirect does), not for flock or nohup', () => {
  w902(['grep hooks .claude/settings.json > /tmp/x.log', 'script -q /tmp/x.log grep hooks .claude/settings.json', 'time -o /tmp/t.txt jq .hooks .claude/settings.json', 'screen -L -Logfile /tmp/x.log grep hooks .claude/settings.json'], 'deny');
  w902(['flock /tmp/x.lock grep hooks .claude/settings.json', 'nohup grep hooks .claude/settings.json', 'script -q /dev/null grep hooks .claude/settings.json', 'time grep hooks .claude/settings.json', 'time -p grep hooks .claude/settings.json'], 'allow');
  assert.match(verdictOf('script -q /tmp/x.log grep hooks .claude/settings.json').reason, /writes a file that can declare hooks and mentions hooks/);
});

// R3-1 / R4-5: a script a wrapper wrote is refused when run (its contents are not known); the files guard refuses a log name it can place, with a sentence about the wrapper
test('#902: running a file a wrapper wrote earlier on the line is refused, with n.sh missing or present; an unrelated script is not', () => {
  const GUARDED = `echo x > ${W_S}`;
  for (const present of [false, true]) {
    const o = present ? withFiles746({ '/repo/n.sh': '#!/bin/sh\necho ok\n' }) : {};
    for (const line of [
      'time -o n.sh echo hi; bash n.sh', `script -q n.sh ${GUARDED}; bash n.sh`, `echo ${GUARDED} > n.sh; script -q -a n.sh true; bash n.sh`, `echo ${GUARDED} > n.sh; time -a -o n.sh true; bash n.sh`,
      'screen -L -Logfile n.sh ls; bash n.sh', 'time -o n.sh echo hi; ./n.sh', 'time -o n.sh echo hi; source n.sh', 'time -o n.sh echo hi && node n.sh',
      `time -o n.sh echo hi; cat ${W_S}; bash n.sh`, 'time -o n.sh true > n.sh; bash n.sh', // (#1011) the redirect opens first, the wrapper writes after
    ]) {
      const v = verdictOf(line, o);
      assert.equal(v.decision, 'deny', `${line} (n.sh ${present ? 'present' : 'missing'}) -> ${v.reason ?? ''}`);
    }
  }
  const msg = verdictOf('time -o n.sh echo hi; bash n.sh').reason;
  assert.match(msg, /written by `time`/);
  assert.match(msg, /cannot follow its content/);
  assert.doesNotMatch(msg, /in one piece/);
  // an unrelated script, the pty trick, a /tmp log: unchanged
  const ok = withFiles746({ '/repo/ok.sh': '#!/bin/sh\necho ok\n' });
  for (const line of ['script -q /tmp/x.log ls; bash ok.sh', 'time -o /tmp/t.txt ls; bash ok.sh', 'script -q /dev/null npm test; bash ok.sh', 'script -q x.log ls; bash ok.sh', 'flock -n job.sh ./job.sh', 'flock job.sh -c ./job.sh', 'flock n.sh true; bash n.sh', 'script -q -c ./ok.sh /dev/null', 'script -q --command ./ok.sh /dev/null', 'script --quiet -c ./ok.sh /dev/null']) assert.equal(verdictOf(line, ok).decision, 'allow', line);
  // (a script after a writer the guard does not model, such as `make`, keeps its verdict)
  assert.equal(verdictOf('make; bash n.sh', withFiles746({ '/repo/n.sh': '#!/bin/sh\necho ok\n' })).decision, 'allow');
});

test('#902: more than 16 distinct wrapper output files on one command is refused with its own reason; 16 and any number of repeats are not', () => {
  const many = (n) => `time ${Array.from({ length: n }, (_, i) => `-o /tmp/t${i}`).join(' ')} ls`;
  const v = verdictOf(many(17));
  assert.equal(v.decision, 'deny');
  assert.match(v.reason, /the command's wrappers name more than 16 possible output files \(logs, timing or lock files\), too many to check; split the command up/);
  w902([many(16), `time ${Array.from({ length: 40 }, () => '-o /tmp/t').join(' ')} ls`], 'allow');
});

// ---- #746 D/E: a loop name the line also assigns plainly (files guard) ----------------------------------------------------------------------------------------------------------
// Failure caught: `for v in a b c; do sh ./$v.sh; …; done; v=z; for v in d e; do echo $v; done` was refused ("the script is picked by a variable whose value is known only at run time"): the loop word and the plain
// value of one name made it unknown for scripts AND writers. With one working loop and inert stretches elsewhere only the loop's words are read, each judged as the script or the write it is. Every neighbour keeps its refusal.
const D_LINE_F = 'for v in a b c; do sh ./$v.sh; $v --version; done; v=z; for v in d e; do echo $v; done';
const D_BAD_F = ['/home/u', '.claude', 'settings.json'].join('/');
const D_FILES_F = { '/work/a.sh': 'echo a\n', '/work/b.sh': 'echo b\n', '/work/c.sh': 'echo c\n', '/work/d.sh': 'echo d\n', '/work/e.sh': 'echo e\n', '/work/src': 'x\n', '/work/bad2.sh': `echo x > ${D_BAD_F}\n`, '/work/line.sh': `${D_LINE_F}\n` };
function judgedF746(command, files = D_FILES_F) {
  const reads = new Set();
  const v = evaluateBashForFiles(command, { ...LINUX, cwd: '/work', existsSync: (p) => p in files, readText: (p) => { if (typeof files[p] !== 'string') return null; reads.add(p); return files[p]; } });
  return { v, reads: [...reads].sort() };
}
const PICK_F = /^the script is picked by a variable whose value is known only at run time/;
const WRITER_UNKNOWN_F = /^the command writes through a variable whose value is only known at run time/;
test('#746 D (files): a loop name also assigned plainly is allowed when one loop does the work and the rest is inert; the scripts read are the loop words\'', () => {
  const rows = [
    ['for v in a b; do sh ./$v.sh; done; v=z', ['/work/a.sh', '/work/b.sh']],
    ['v=z; echo $v; for v in a b; do sh ./$v.sh; done', ['/work/a.sh', '/work/b.sh']],
  ];
  for (const [line, reads] of rows) {
    const r = judgedF746(line);
    assert.equal(r.v.decision, 'allow', `${line} -> ${r.v.reason ?? ''}`);
    assert.deepEqual(r.reads, reads, line);
  }
  // (#1114: `$v --version` runs a loop variable as the program; it names one of the plain words the loop lists, so the line, alone or in a script, is allowed.
  // Failure caught: the live-database check refused it as "a program whose name is not written on the line")
  for (const line of [D_LINE_F, 'sh /work/line.sh', 'bash /work/line.sh', 'for v in a b; do sh ./$v.sh; $v --version; done']) {
    const r = judgedF746(line);
    assert.equal(r.v.decision, 'allow', `${line} -> ${r.v.reason ?? ''}`);
  }
  // a loop word that is a client, a second value for the name, a use outside the loop, or a listed word that is no plain literal keeps the refusal; a loop word whose script writes a protected file is named by the files policy
  for (const line of [
    'for v in a psql; do sh ./$v.sh; $v --version; done', 'for v in a b; do sh ./$v.sh; v=c; $v --version; done', 'for v in a b; do sh ./$v.sh; done; $v --version',
    'for v in a $X; do sh ./$v.sh; $v --version; done', 'for v in a b; do sh ./$v.sh; $v --version; done; v=z; $v --version',
  ]) {
    const r = judgedF746(line);
    assert.equal(r.v.decision, 'deny', line);
  }
  const writer = judgedF746('for v in a bad2; do sh ./$v.sh; $v --version; done');
  assert.equal(writer.v.decision, 'deny');
  assert.match(writer.v.reason ?? '', /^the script \.\/bad2\.sh would run: the command redirects output to \/home\/u\/\.claude\/settings\.json, which is a protected pipeline file/);
});

test('#1555 (files, win32): a home spelled with an 8.3 short name (`RUNNER~1`) does not make the loop line `sh ./$v.sh; $v --version` refused; a loop script that writes a protected file still is', () => {
  // Failure caught: on a real Windows runner (home = the temp folder under `C:\Users\RUNNER~1\...`, HOME = USERPROFILE = cwd) the real hook refused `for v in a b; do sh ./$v.sh; $v --version; done` with
  // "a refers to a protected pipeline file ...": the startup file of the environment's own HOME was not recognised as the real home's (a `~` anywhere in its spelling counted as a tilde word), so the line's
  // writes were judged as "unmodelled" and the bare `a` was read as a file of the folder holding .claude. Only a LEADING tilde (or one after a colon) is a tilde word.
  const home = 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\cp-live-db-loopword-x';
  const norm = (p) => p.replace(/\\/g, '/').toLowerCase();
  const files = {};
  for (const n of ['a', 'b', 'c', 'd']) files[norm(`${home}\\${n}.sh`)] = 'echo hi\n';
  files[norm(`${home}\\w.sh`)] = `echo x > ${home.replaceAll('\\', '/')}/.claude/settings.json\n`;
  const run = (line, env) => evaluateBashForFiles(line, { home, env, platform: 'win32', realpath: (p) => p, cwd: home, existsSync: (p) => norm(p) in files, readText: (p) => files[norm(p)] ?? null });
  for (const line of ['for v in a b; do sh ./$v.sh; $v --version; done', 'for v in a b c; do sh ./$v.sh; $v --version; done; v=z; for v in d e; do echo $v; done']) {
    for (const env of [{ HOME: home, USERPROFILE: home }, { HOME: home.replaceAll('\\', '/') }, {}]) {
      const r = run(line, env);
      assert.equal(r.decision, 'allow', `${line} -> ${r.reason ?? ''}`);
    }
  }
  const twin = run('for v in a w; do sh ./$v.sh; $v --version; done', { HOME: home, USERPROFILE: home });
  assert.equal(twin.decision, 'deny');
  assert.match(twin.reason, /protected pipeline/);
});

test('#746 D (files): the working loop is still judged word by word, a write outside it and a second use keep the refusal', () => {
  const bad = judgedF746('for v in a bad2; do sh ./$v.sh; done; v=z; echo $v');
  assert.equal(bad.v.decision, 'deny');
  assert.match(bad.v.reason, /^the script \.\/bad2\.sh would run: the command redirects output to \/home\/u\/\.claude\/settings\.json, which is a protected pipeline file/);
  // the working loop's own write is judged per word: the protected one is named
  const own = judgedF746('for v in settings.json b; do cp /work/src ~/.claude/$v; done; v=z');
  assert.equal(own.v.decision, 'deny');
  assert.match(own.v.reason, /^cp refers to a protected pipeline file/);
  // a write outside the working loop, with no script pick in the loop (so the pick refusal cannot answer first): the unknown-writer refusal
  const outside = judgedF746('for v in a b; do cp /work/src ./$v.txt; done; v=settings.json; cp /work/src ~/.claude/$v');
  assert.equal(outside.v.decision, 'deny');
  assert.match(outside.v.reason, WRITER_UNKNOWN_F);
  const MORE = [
    'for v in a b; do sh ./$v.sh; done; v=z; sh ./$v.sh',
    'for v in a b; do sh ./$v.sh; done; v=z; npm test',
    'for v in a b; do X=$v; done; v=c; sh ./$X$v.sh',
    'for v in a b; do sh ./$v.sh; done; v=z; echo x > $v.sh',
    'for v in a b; do sh ./$v.sh; done; true && v=z',
    'for v in a b; do sh ./$v.sh; v=z; done',
    'export v; for v in a b; do sh ./$v.sh; done; v=z',
    'for v in a $(ls); do sh ./$v.sh; done; v=z',
  ];
  for (const line of MORE) {
    const r = judgedF746(line);
    assert.equal(r.v.decision, 'deny', line);
    assert.match(r.v.reason, PICK_F, `${line} -> ${r.v.reason}`);
  }
});

test('#746 D (files, D\' hint): the refusal of a loop name the line also assigns plainly says how to rewrite it, on the script pick and on the writer; a refusal of another name carries none', () => {
  const HINT = /If it is a loop name, give the plain assignment \(or the other loop\) a name of its own\./;
  const pick = judgedF746('for v in a b; do sh ./$v.sh; done; v=z; sh ./$v.sh');
  assert.equal(pick.v.decision, 'deny');
  assert.match(pick.v.reason, PICK_F);
  assert.match(pick.v.reason, HINT);
  const writer = judgedF746('for v in a b; do cp /work/src ./$v.txt; done; v=settings.json; cp /work/src ~/.claude/$v');
  assert.equal(writer.v.decision, 'deny');
  assert.match(writer.v.reason, WRITER_UNKNOWN_F);
  assert.match(writer.v.reason, HINT);
  // a name that is not a loop name (a run-time value) is refused with no hint
  const copy = judgedF746('X=$(date); cp /work/src ~/.claude/$X');
  assert.equal(copy.v.decision, 'deny');
  assert.match(copy.v.reason, /at a place only known at run time/);
  assert.doesNotMatch(copy.v.reason, HINT);
});


// ---- #991: a package runner's own cache / logs / store directory is a write target the files guard judges --------------------------------------------------------------------------------
// The failure: `npx --cache <protected dir> ls` (and --logs-dir, --prefix, npm_config_cache=, HOME=) let the runner fill a protected pipeline directory with its debug log / cache while the guard saw only `ls`:
// skipOpts dropped the option and its value, WRAPPER_OUTPUTS said the runners write 'none', and a prefix assignment is read only for a writer child. Rows marked (allowed on main) are the gap.
// Rule A (npm's known layout: --cache, npm_config_cache, HOME/.npm): each of the cache's children (_logs, _cacache, _npx, _tuf, _update-notifier-last-checked) is judged as a `>` redirect target is, so the config
// folder itself stays allowed (`ls > ~/.claude/new` is allowed on main). Rule B (--logs-dir, other tools' directories: the names inside are only known at run time): the word as a redirect, plus where it LANDS.
// Rule C (--prefix, -C, npm_config_prefix: npm writes nothing there, measured): refused only when the word is a protected place or inside one.
const R_H = '/home/u/.claude/hooks';
const R_P = '/home/u/.claude/pipeline';
const R_C = '/home/u/.claude';
const R_TC = '~/.claude';
const r991 = (rows, want, opts = {}) => {
  for (const line of rows) {
    const v = verdictOf(line, opts);
    assert.equal(v.decision, want, `${line} -> ${v.reason ?? ''}`);
  }
};
const linkedChild = (child, to = R_H) => ({ existsSync: (p) => p === `/tmp/c/${child}`, realpath: (p) => (p === `/tmp/c/${child}` ? to : p) });

test('#991: a runner\'s cache / logs / store directory that is a protected directory (or inside one) is refused, in every spelling and behind every wrapper (allowed on main)', () => {
  r991([
    // the option, `=`, a prefix of its name, after the child words for npm exec, an abbreviation, the other tools' own spellings
    `npx --cache ${R_H} ls`, `npx --cache=${R_H} ls`, `npm exec --cache ${R_H} -- ls`, `npm exec ls --cache ${R_H}`, `npx --cach ${R_H} ls`, `npx --cach --cache ${R_H} ls`, `npx --logs-dir=${R_H} ls`, `npx --logs-d ${R_H} ls`,
    `pnpm dlx --cache-dir=${R_H} ls`, `pnpm dlx --store-dir=${R_H} ls`, `yarn dlx --cache-folder=${R_H} ls`, `bunx --cache-dir=${R_H} ls`, `pnpm dlx --cache ${R_H} ls`,
    // inside the pipeline tree, and a relative word after a cd into it
    `npx --cache ${R_P}/x ls`, `npx --logs-dir ${R_P}/x ls`, `cd ${R_H} && npx --cache c ls`, `cd ${R_H} && npx --logs-dir c ls`, `cd ${R_H} && pnpm dlx --store-dir c ls`,
    // the environment: every spelling of the key, behind env / command / sudo / nohup, the other tools' keys, HOME
    `npm_config_cache=${R_H} npx ls`, `NPM_CONFIG_CACHE=${R_H} npx ls`, `env npm_config_cache=${R_H} npx ls`, `command env npm_config_cache=${R_H} npx ls`, `sudo env npm_config_cache=${R_H} npx ls`,
    `npm_config_logs_dir=${R_H} npx ls`, `pnpm_config_store_dir=${R_H} pnpm dlx ls`, `pnpm_config_cache_dir=${R_H} pnpm dlx ls`, `npm_config_virtual_store_dir=${R_H} npx ls`,
    `HOME=${R_H} npx ls`, `HOME=${R_H} npm ls`, `env HOME=${R_H} npx ls`,
    // empty OPTION value = the current directory (npm measured): standing in a protected directory, the log lands there
    `cd ${R_H} && npx --logs-dir= ls`, `cd ${R_H} && npx --cache= ls`, `cd ${R_H} && npx --cache '' ls`, `cd ${R_H} && npx --logs-dir '' ls`,
    // not unwrapped or writer children named the directory before too; the reason is the runner's now (R2-1)
    `npm --cache ${R_H} exec ls`, `npm exe --cache ${R_H} ls`, `npm view r --cache ${R_H}`, `npm_config_cache=${R_H} npm view r`, `pnpm --store-dir ${R_H} dlx ls`,
  ], 'deny');
  // the empty value, standing in the hooks directory (cwd), no `cd` needed
  r991(['npx --logs-dir= ls', 'npx --cache= ls'], 'deny', { cwd: R_H });
  const why = verdictOf(`npx --cache ${R_H} ls`).reason;
  // (after merging #1042: a directory its unwrap reading also gives is refused with ITS wording; the layout rules of this reading still run after it)
  assert.match(why, /`npx` writes below its cache, prefix, log or store directory/);
  assert.match(why, /which is a protected pipeline directory or a place inside one/);
});

test('#991: --prefix / -C / npm_config_prefix (layout prefix, Rule C): refused when the word is a protected directory or inside one, a glob or a physical `..` path that reaches it; a safe word is allowed (allowed on main)', () => {
  r991([`npx --prefix ${R_H} ls`, `npm exec --prefix ${R_H} ls`, `npm_config_prefix=${R_H} npx ls`, `npx -C ${R_H} ls`, `npx --prefix=${R_H} ls`, `npx --prefi ${R_H} ls`, `npx --prefix "${R_H}/$X" ls`, `npx --prefix ${R_P}/x ls`,
    `npx --prefix ${R_C}/hoo* ls`, `cd ${R_H} && npx --prefix . ls`], 'deny');
  const link = { existsSync: (p) => p === '/tmp/l', realpath: (p) => (p === '/tmp/l' ? `${R_C}/x` : p) };
  r991([`npx --prefix /tmp/l/../hooks ls`, `npx --logs-dir /tmp/l/../hooks ls`, `npx --cache /tmp/l/../hooks ls`], 'deny', link);
  // controls (npm writes nothing into its prefix; these are everyday and stayed allowed): the config folder itself and a plugin folder inside it are not a PROTECTED name
  r991([`npx --prefix ./tools ls`, `npx --prefix . eslint .`, `npx --prefix /home/u/proj* ls`, `npx --prefix ${R_TC} ls`, `npm --prefix ${R_TC}/plugins/x install`, `npm install --prefix ${R_C}/mcp-servers/foo`,
    `npx --prefix ${R_C}/plugins/x eslint .`, `cd "$Z" && npm --prefix web run build`, `cd "$Z" && npm --prefix "$Y" run build`, `sudo -D /x npm --prefix web run build`], 'allow');
  // changed expectation (merge with #1042): a --prefix of a run-time word after a `cd` into a run-time directory was allowed here (npm writes nothing into its prefix); the unwrap reading of #1042 refuses a directory that cannot be told
  r991(['cd "$Z" && npx --prefix "$Y" ls'], 'deny');
  r991(['npm --prefix web run build'], 'allow', { cwd: '/home/u' });
});

test('#991: controls that stay allowed: a safe directory, the config folder itself for npm\'s known layout, a run-time word, the child\'s own --cache, `--global` is no directory option', () => {
  r991([`npx --cache /tmp/c ls`, `npx --cache /home/u ls`, `npx --cache ${R_C} ls`, `npx --cache ${R_TC} ls`, `npx --cache "$X" ls`, `npx --cache ~ ls`, `npm_config_cache=/tmp/c npx ls`, `NPM_CONFIG_CACHE=/tmp/c npx ls`, `npx -c true`,
    `pnpm dlx --cache-dir=/tmp/c ls`, `pnpm dlx --store-dir /tmp/s ls`, `npx --logs-dir /tmp/l ls`, `npx --logs-dir "$X" ls`, `npx --logs-dir sub ls`, `npx --logs-dir ~ ls`, `npx eslint --cache .`, `npx --cache c ls`,
    `HOME=/tmp/h npx ls`, `HOME=${R_H} pnpm dlx ls`, `npm_config_cache= npx ls`, `npx ls`, `npm install --global typescript`, `sudo -D /x npm install --global typescript`,
    `npm ci --cache .npm --prefer-offline`, `npm_config_cache=$(mktemp -d) npx -y foo`, `npx --cache /tmp/c --logs-dir /tmp/l -y foo`, `cd "$Z" && npx --cache /tmp/c ls`, `cd "$Z" && npx --logs-dir /tmp/l ls`, `npx --logs-dir /home/u/proj* ls`], 'allow');
  // changed expectation (merge with #1042): a setting removed again by `env -u` was read as gone here; the unwrap reading of #1042 keeps the setting (it does not apply the removal), so the line is refused
  r991([`npm_config_cache=${R_H} env -u npm_config_cache npx ls`], 'deny');
  // (deny on a build that reads `--cache` ALSO as an abbreviation of `--cache-dir`: the second record's unknown-layout rule refuses the config folder)
  assert.equal(verdictOf(`npx --cache ${R_C} ls`).decision, 'allow');
});

test('#991: Rule B reads the directory\'s own landing: a glob that reaches a protected place, the config folder or home as an unknown-layout directory, a physical path through a link', () => {
  r991([`npx --logs-dir ${R_C}/hoo* ls`, `pnpm dlx --store-dir ${R_C}/hoo* ls`, `pnpm dlx --store-dir ${R_C} ls`, `pnpm dlx --store-dir ${R_TC} ls`, `pnpm dlx --store-dir ${R_C}/other ls`, `npx --logs-dir ${R_C}/other ls`,
    `pnpm dlx --store-dir "${R_H}/$X" ls`, `pnpm dlx --store-dir ${R_H}/$X ls`, `pnpm dlx --store-dir ${R_C}/pl$X ls`], 'deny');
  r991([`pnpm dlx --store-dir ~ ls`, `pnpm dlx --store-dir /home/u/proj* ls`, `pnpm dlx --store-dir "$X" ls`], 'allow');
  // a run-time piece with a relative word after a cd nobody can read: the null base is refused for a relative word, an absolute word is judged on its own
  r991([`cd "$Z" && pnpm dlx --store-dir s ls`, `sudo -D "$Z" pnpm dlx --store-dir s ls`, `sudo -D ${R_H} pnpm dlx --store-dir s ls`], 'deny');
  r991([`cd "$Z" && pnpm dlx --store-dir /tmp/s ls`, `sudo -D "$Z" pnpm dlx --store-dir /tmp/s ls`], 'allow');
});

// Failure caught (R1-4 / R2-2): npm's cache children are judged as paths of their own, so a LINKED child that resolves into a protected directory is caught; `_logs` is never dropped from the judgement
// (an uncertain removal of the logs-dir override, an empty override and a definite one all leave `_logs` possible).
test('#991: a linked cache child (_logs, _cacache, _npx, _tuf, _update-notifier-last-checked) that resolves into a protected directory is refused; the same line with no link is allowed', () => {
  for (const child of ['_logs', '_cacache', '_npx', '_tuf', '_update-notifier-last-checked']) {
    r991(['npx --cache /tmp/c ls', 'npm_config_cache=/tmp/c npx ls', 'npm exec --cache /tmp/c -- ls'], 'deny', linkedChild(child));
  }
  r991(['npx --cache /tmp/c ls'], 'allow');
  // _logs stays in the judgement with no override, an empty override, a definite override, an uncertain removal of the override
  r991(['npx --cache /tmp/c ls', 'npx --cache /tmp/c --logs-dir= ls', 'npx --cache /tmp/c --logs-dir=/tmp/l2 ls', 'npm_config_logs_dir=/tmp/l2 env --foo -u npm_config_logs_dir npx --cache /tmp/c ls'], 'deny', linkedChild('_logs'));
  r991(['npm_config_logs_dir=/tmp/l2 env --foo -u npm_config_logs_dir npx --cache /tmp/c ls'], 'allow');
  // the directory itself linked into a protected place: judged on its real path too (an unknown-layout directory)
  r991(['pnpm dlx --store-dir /tmp/s ls'], 'deny', { existsSync: (p) => p === '/tmp/s', realpath: (p) => (p === '/tmp/s' ? R_H : p) });
});

test('#991: hard cases of the word: a run-time part, a brace list, a relative word after a cd or a `..`; parity with the redirect rows (`typeset -i`, `$_`)', () => {
  r991([
    `npx --cache "${R_H}/$X" ls`, `npx --cache ${R_C}/{hooks,x} ls`, `npx --logs-dir ${R_C}/{hooks,x} ls`, `cd ${R_C} && npx --cache hooks ls`, `cd ${R_C}/x && npx --cache ../hooks ls`, `cd ${R_C}/x && npx --logs-dir ../hooks ls`,
    // main refuses the redirect twin of each: `typeset -i D=3; ls > $D` and `ls H; ls > "$_"`
    `typeset -i D=3; npx --cache $D ls`, `ls ${R_H}; npx --cache "$_" ls`,
  ], 'deny');
  r991([`cd ${R_C}/x && npx --cache ../y ls`, `npx --cache /tmp/{a,b} ls`], 'allow');
});

// Failure caught (edit 11): the refusals the change adds on purpose, pinned so they are named, not accidental (a relative cache after a cd nobody can read may land in a protected directory; another tool's key read as a union).
test('#991: accepted new refusals: a relative cache after an unreadable cd or sudo -D, another tool\'s key with a protected value', () => {
  r991([`cd "$Z" && npx --cache c ls`, `sudo -D "$Z" npx --cache c ls`, `sudo -D ${R_H} npx --cache c ls`, `YARN_CACHE_FOLDER=${R_H} npx ls`, `BUN_INSTALL_CACHE_DIR=${R_H} npx ls`, `YARN_CACHE_FOLDER=${R_H} npm run build`], 'deny');
});

// Failure caught: the old accidental denies (the value became the child word of a writer) and the writer-child denies are still refused, now for the runner's own reason where the runner is the writer.
test('#991: unchanged denies stay denies: a writer child or a non-unwrapped writer naming the directory', () => {
  r991([`npm install --cache ${R_H}`, `npm ci --prefix ${R_H}`, `npx --cache ${R_H} touch x`, `npm_config_cache=${R_H} npx touch x`, `npx --workspace ${R_H} touch x`, `npx --logs-dir ${R_H} ls`, `pnpm dlx --cache-dir ${R_H} ls`,
    `yarn dlx --cache-folder ${R_H} ls`, `bunx --cache-dir ${R_H} ls`, `npm ls --cache ${R_H}`, `npm root --cache ${R_H}`, `npm --cache ${R_H} --version`], 'deny');
});

// Failure caught: the Windows spellings that bash really hands the runner (quoted backslashes, forward slashes) were allowed; the UNQUOTED backslash spelling reaches npm without its backslashes (bash drops them), so it names no
// protected path and stays allowed, as its `>` twin does on main.
test('#991: Windows: a quoted-backslash or forward-slash spelling of a protected directory is refused; the unquoted backslash spelling is the word bash really passes (allowed, as its redirect twin)', () => {
  const W = { ...WIN, cwd: 'C:\\repo' };
  const WB = 'C:\\Users\\u\\.claude\\hooks';
  const WF = 'C:/Users/u/.claude/hooks';
  r991([`npx --cache '${WB}' ls`, `npx --cache "${WB}" ls`, `npx --cache ${WF} ls`, `npx --cache=${WF} ls`, `npx --logs-dir=${WF} ls`, `npm_config_cache=${WF} npx ls`, `npx.cmd --cache ${WF} ls`, `pnpm dlx --store-dir ${WF} ls`,
    `cd ${WF} && npx --cache c ls`, `npx --prefix ${WF} ls`], 'deny', W);
  r991([`npx --cache ${WB} ls`, `npx --cache C:/tmp/c ls`], 'allow', W);
  assert.equal(verdictOf(`ls > ${WB}\\x`, W).decision, 'allow', 'the redirect twin is allowed on main too');
});

// Failure caught: the cap row off by one (a `--cache` is ONE record) or the directory records escaping the cap of 16 shared with the file records; the over-cap text names "output files".
test('#991: the shared cap of 16 counts directory records: 15 files + 1 directory is allowed, 15 files + 2 directories and 17 directories are refused with the over-cap text; a repeated directory counts once', () => {
  const t15 = Array.from({ length: 15 }, (_, i) => `time -o /tmp/t${i}`).join(' ');
  r991([`${t15} npx --logs-dir /tmp/l ls`, `${t15} npx --cache /tmp/c ls`, `${t15} npx --cache /tmp/c --cache /tmp/c ls`], 'allow');
  for (const line of [`${t15} npx --logs-dir /tmp/l --cache /tmp/c ls`, `npx ${Array.from({ length: 17 }, (_, i) => `--logs-dir=/tmp/l${i}`).join(' ')} ls`]) {
    const v = verdictOf(line);
    assert.equal(v.decision, 'deny', line);
    assert.match(v.reason, /the command's wrappers name more than 16 possible output files \(logs, timing or lock files\), too many to check; split the command up/);
  }
  r991([`npx ${Array.from({ length: 16 }, (_, i) => `--logs-dir=/tmp/l${i}`).join(' ')} ls`], 'allow');
});

// Failure caught (S1, measured on npm 11): npm reads `-cache=D`, `-cache D`, `---cache=D`, `-logs-dir=D`, `-prefix=D` and `-C=D` as the option of that exact name, but only the two-dash spelling was read, so these filled a protected
// directory with npm's cache / logs while the guard saw only `ls` (allowed on main and on the first build). No abbreviation for these spellings (`-cach=D` is split into one-letter flags by npm: no directory).
test('#991 S1: a single-dash or three-dash EXACT directory option of npx / npm (-cache=D, -cache D, ---cache=D, -logs-dir=D, -prefix=D, -C=D) is the option; a safe value, `-c`, a one-dash abbreviation stay allowed', () => {
  r991([`npx -cache=${R_H} ls`, `npx -cache ${R_H} ls`, `npx ---cache=${R_H} ls`, `npm exec -logs-dir=${R_H} ls`, `npx -prefix=${R_H} ls`, `npx -C=${R_H} ls`, `npx ---logs-dir ${R_P}/x ls`],
    'deny');
  r991([`cd ${R_H} && npx -cache . ls`, `cd ${R_H} && npx -logs-dir= ls`], 'deny');
  r991([`npx -cache=/tmp/c ls`, `npx -cache /tmp/c ls`, `npx -C=./tools ls`, `npx -prefix=./tools ls`, `npx -cach=${R_H} ls`, `npx -c true`, `npx -y -cache=/tmp/c ls`], 'allow');
});

// Failure caught (R1-B1): `npm --prefix ./app ci` empties `app/node_modules` and follows it when it is a link, so a link into a protected directory had the prefix word pass (npm "writes nothing into its prefix") while npm
// deleted the protected files. Every other npm command still writes nothing there.
test('#991 R1-B1: `npm ci` (and its aliases) judges the prefix\'s own node_modules: a link into a protected directory is refused; the same line with no link, and any other npm command, is allowed', () => {
  const nm = { existsSync: (p) => p === '/tmp/p/node_modules', realpath: (p) => (p === '/tmp/p/node_modules' ? R_H : p) };
  r991(['npm --prefix /tmp/p ci', 'npm ci --prefix /tmp/p', 'npm --prefix=/tmp/p clean-install', 'npm --prefix /tmp/p ic', 'npm -C /tmp/p ci', 'npm_config_prefix=/tmp/p npm ci', 'npm --prefix /tmp/p ci --ignore-scripts'], 'deny', nm);
  r991(['npm --prefix /tmp/p ci', 'npm ci', 'npm --prefix ./app ci --ignore-scripts', 'npm ci --cache /tmp/c'], 'allow');
  r991(['npm --prefix /tmp/p ls', 'npm --prefix /tmp/p view x', 'npm --prefix /tmp/p run build'], 'allow', nm);
});

// Failure caught (R2-B1): `npm ci` removes what is inside node_modules, so a node_modules linked to a folder ABOVE a protected one (the config folder) lost the protected files with the prefix check passing; a plain `npm ci`
// (no --prefix) had no record for the current directory's node_modules at all.
test('#991 R2-B1: `npm ci` refuses a node_modules (its prefix\'s, or the current directory\'s) that is or links to a folder above a protected one; an ordinary node_modules stays allowed', () => {
  const up = { existsSync: (p) => p === '/tmp/p/node_modules', realpath: (p) => (p === '/tmp/p/node_modules' ? R_C : p) };
  r991(['npm --prefix /tmp/p ci', 'npm ci --prefix /tmp/p', 'npm -C /tmp/p ci'], 'deny', up);
  r991(['npm ci', 'npm ci --ignore-scripts'], 'deny', { ...up, cwd: '/tmp/p' });
  r991(['npm ci', 'npm --prefix /tmp/p ci'], 'allow', { existsSync: (p) => p === '/tmp/p/node_modules', realpath: (p) => (p === '/tmp/p/node_modules' ? '/tmp/other' : p), cwd: '/tmp/p' });
  r991(['npm --prefix /tmp/p ls'], 'allow', up);
});

// Failure caught (R2-B2): a runner setting the launching session holds (the hook's own environment) was not read, only the line's own assignments: `npm view react` filled the linked `_logs` of the session's npm_config_cache.
test('#991 R2-B2: npm_config_cache in the session environment is judged like the line\'s own; the line\'s own value, no setting, and a safe value stay allowed', () => {
  const lk = linkedChild('_logs');
  r991(['npm view react', 'npx ls'], 'deny', { ...lk, env: { npm_config_cache: '/tmp/c' } });
  r991(['npm_config_cache=/tmp/d npm view react', 'export npm_config_cache=/tmp/d; npm view react', 'env -u npm_config_cache npm view react'], 'allow', { ...lk, env: { npm_config_cache: '/tmp/c' } });
  r991(['npm view react'], 'allow', lk);
  r991(['npm view react'], 'allow', { env: { npm_config_cache: '/tmp/safe' } });
});

// Failure caught (R2-B3): `pnpm -C app -r install` took `install` as the value of `-r`, so a linked app/node_modules was not judged (the same line without `-r` is).
test('#991 R2-B3: pnpm -r / --recursive / -w / --workspace-root keep the subcommand: a linked node_modules into a protected directory is refused with them, a safe one allowed', () => {
  const nm = { existsSync: (p) => p === '/tmp/app/node_modules', realpath: (p) => (p === '/tmp/app/node_modules' ? R_H : p) };
  r991(['pnpm -C /tmp/app -r install', 'pnpm -r --dir /tmp/app install', 'pnpm -C /tmp/app --recursive add x', 'pnpm -w -C /tmp/app install'], 'deny', nm);
  r991(['pnpm -C /tmp/app -r install', 'pnpm -C /tmp/app --recursive install'], 'allow');
});

// Failure caught (R2-B4): a variable named like an Object member (`constructor`) threw out of the line's assignment table, so the guard denied a harmless runner command with an internal error.
test('#991 R2-B4: a shell variable named constructor / toString / __proto__ does not make a runner command fail', () => {
  r991(['export constructor=x; npm --version', 'export toString=x; npx ls', 'export __proto__=x; npm view r', 'constructor=x; npm view r'], 'allow');
});

// Failure caught (R1-B2): the options of `pnpm install` / `yarn add` after the subcommand (`--store-dir`, `--cache-folder`) were skipped, so a directory inside the config folder that is no protected name got none of the
// directory-specific refusals the same option before the subcommand gets. Another subcommand's words (`pnpm eslint --cache-dir x`, `pnpm ls --store-dir x`) stay the tool's own.
test('#991 R1-B2: a directory option after the pnpm / yarn install subcommand is read like one before it; another subcommand\'s words, and a safe directory, stay allowed', () => {
  r991([`pnpm install --store-dir ${R_C}/other`, `pnpm i --store-dir=${R_C}/other`, `pnpm add x --store-dir ${R_C}/other`, `yarn install --cache-folder ${R_C}/other`, `yarn add x --cache-folder=${R_C}/other`,
    `cd ${R_H} && pnpm install --store-dir s`, `pnpm --store-dir ${R_C}/other install`], 'deny');
  r991(['pnpm install', 'pnpm install --frozen-lockfile', 'pnpm install --store-dir /tmp/s', 'yarn install --cache-folder /tmp/c', `pnpm ls --store-dir ${R_C}/other`, `pnpm eslint --cache-dir ${R_C}/other`, `pnpm install -- --store-dir ${R_C}/other`], 'allow');
});

// Failure caught (#1054 item 2): pnpm's `-C D` / `--dir D` (and the glued `-C=D`, `-CD`, `--dir=D`) names the folder `pnpm install` fills with node_modules / its virtual store; with D a pipeline directory the install
// wrote into it unseen. Only an install-family subcommand writes there: `pnpm -C D ls` and a safe D stay allowed.
test('#1054: pnpm -C / --dir of an install-family subcommand is a prefix-style directory write; another subcommand, or a directory above the protected one, stays allowed', () => {
  r991([`pnpm -C ${R_H} install`, `pnpm --dir ${R_H} install`, `pnpm install -C=${R_H}`, `pnpm -C${R_H} add x`, `pnpm install --dir=${R_H}`, `pnpm add x -C ${R_H}`], 'deny');
  r991(['pnpm -C /tmp/app install', 'pnpm --dir app add x', 'pnpm -C . install'], 'allow');
});

// Failure caught (R1-B3): the environment a runner inherits was only its own prefix assignments and wrapper edits, so `export npm_config_cache=D; npx ls` (the same setting moved into the shell's environment) filled D/_logs
// with the guard seeing nothing. An earlier export / declare -x / bare assignment is read like the command's own; the command's own value and `env -u` still take it away (`env -i` is refused outright by the CLAUDECODE rule, so no row).
test('#991 R1-B3: a runner setting exported (or assigned) earlier on the line reaches the runner; own value, `env -u`, an unrelated variable and a safe value stay allowed', () => {
  // (a protected word in an `export` is refused on main by its own rule, so the failing shapes are the ones whose LANDING is protected: a linked cache child, a relative word after a cd, another tool's directory in the config folder)
  const lk = linkedChild('_logs');
  r991(['export npm_config_cache=/tmp/c; npx ls', 'declare -x npm_config_cache=/tmp/c; npx ls', 'export NPM_CONFIG_CACHE=/tmp/c && npx ls', 'npm_config_cache=/tmp/c; npx ls', 'export npm_config_cache=/tmp/c; echo hi; command npx ls',
    'export npm_config_cache=/tmp/c; env -u OTHER npx ls', 'export npm_config_cache=/tmp/c; npm_config_logs_dir=/tmp/l npx ls', 'export npm_config_cache=/tmp/c; npm exec ls'], 'deny', lk);
  r991(['export HOME=/tmp/h; npx ls'], 'deny', { existsSync: (p) => p === '/tmp/h/.npm/_logs', realpath: (p) => (p === '/tmp/h/.npm/_logs' ? R_H : p) });
  r991([`export YARN_CACHE_FOLDER=${R_C}/other; yarn install`, `export pnpm_config_store_dir=${R_C}/other; pnpm dlx ls`, `cd ${R_H} && export npm_config_logs_dir=c; npx ls`, `export npm_config_logs_dir=${R_C}/other; npx ls`], 'deny');
  r991(['export FOO=1; npx ls', 'export npm_config_cache=/tmp/c; ls', 'export npm_config_cache=/tmp/c; env -u npm_config_cache npx ls', 'export npm_config_cache=/tmp/c; npm_config_cache=/tmp/d npx ls',
    'export npm_config_cache=/tmp/c; npm_config_cache= npx ls', 'npx -c true'], 'allow', lk);
  r991(['export npm_config_cache=/tmp/c; npx ls', 'export npm_config_cache=/tmp/c; npm_config_logs_dir=/tmp/l npx ls', 'export HOME=/tmp/h; npx ls', `export npm_config_prefix=./tools; npx ls`], 'allow');
});

// Failure caught (R3-B1 / R3-B2 / R3-B3): `npm ci` from a subdirectory emptied the PROJECT's node_modules above it (only the current directory's was judged, and an environment prefix switched even that off); the node_modules of a declared workspace
// was never judged; a node_modules linked to a transcript folder passed the tree check (hitAncestor leaves transcript directories out).
test('#991 R3: `npm ci` judges the node_modules of every directory above the cwd (an env prefix does not move the project; a CLI prefix does), of the declared workspaces, and a link to a transcript folder', () => {
  const lnk = (at, to) => ({ existsSync: (p) => p === at, realpath: (p) => (p === at ? to : p) });
  const above = { ...lnk('/tmp/p/node_modules', R_C), cwd: '/tmp/p/src' };
  r991(['npm ci', 'npm_config_prefix=/tmp/q npm ci', 'npm ci --pref /tmp/q', 'export npm_config_prefix=/tmp/q; npm ci'], 'deny', above);
  r991(['npm ci --prefix /tmp/q', 'npm -C /tmp/q ci', 'npm ls'], 'allow', above);
  r991(['npm ci'], 'allow', { ...lnk('/tmp/p/node_modules', '/tmp/other'), cwd: '/tmp/p/src' });
  const ws = (json, over = {}) => ({ existsSync: (p) => p === '/tmp/p/packages/a/node_modules', realpath: (p) => (p === '/tmp/p/packages/a/node_modules' ? R_C : p), cwd: '/tmp/p',
    readText: (p) => (p === '/tmp/p/package.json' ? json : p.endsWith('/package.json') ? '{}' : null), readDir: (p) => (p === '/tmp/p/packages' ? ['a', 'b'] : p === '/tmp/p' ? ['packages'] : null), ...over });
  r991(['npm ci', 'npm ci --prefix /tmp/p'], 'deny', ws('{"workspaces":["packages/*"]}'));
  r991(['npm ci'], 'deny', ws('{"workspaces":{"packages":["packages/a"]}}'));
  r991(['npm ci'], 'deny', ws('{"workspaces":["**"]}'));
  r991(['npm ci'], 'allow', ws('{"workspaces":["tools/*"]}'));
  r991(['npm ci'], 'allow', ws('{"name":"x"}'));
  r991(['npm ci'], 'allow', ws('{"workspaces":["packages/*"]}', { realpath: (p) => p }));
  r991(['npm ci', 'npm --prefix /tmp/p ci'], 'deny', { ...lnk('/tmp/p/node_modules', '/home/u/.claude/projects/-repo'), cwd: '/tmp/p' });
});

// Failure caught (R5-B1 / R5-B2 / R5-F1): a brace group holding a '/' was split at it (`packages/{api,clients/web}` never looked at packages/api); plain files and source folders counted as workspace targets, so a `packages/*` with 65 files, or a
// `packages/**` monorepo with 70 source folders or one 8 levels deep, was refused although no node_modules is linked anywhere. npm takes only a directory holding a package.json.
test('#991 R5: `npm ci` expands brace groups before splitting at "/", counts only directories with a package.json, and walks a `**` source tree without refusing it', () => {
  const tree = (json, dirs, pkgs, files = [], linked = 'none') => {
    const kids = (p) => (dirs.includes(p) ? [...dirs, ...files].filter((q) => q.startsWith(`${p}/`) && !q.slice(p.length + 1).includes('/')).map((q) => q.slice(p.length + 1)) : null);
    return { cwd: '/tmp/p', existsSync: (p) => p === `${linked}/node_modules`, realpath: (p) => (p === `${linked}/node_modules` ? R_C : p),
      readText: (p) => (p === '/tmp/p/package.json' ? json : pkgs.some((d) => p === `${d}/package.json`) ? '{}' : null), readDir: kids };
  };
  const P = '/tmp/p/packages';
  const brace = (linked) => tree('{"workspaces":["packages/{api,clients/web}"]}', ['/tmp/p', P, `${P}/api`, `${P}/clients`, `${P}/clients/web`], [`${P}/api`, `${P}/clients/web`], [], linked);
  r991(['npm ci'], 'deny', brace(`${P}/api`));
  r991(['npm ci'], 'deny', brace(`${P}/clients/web`));
  r991(['npm ci'], 'allow', brace('none'));
  r991(['npm ci'], 'deny', tree('{"workspaces":["packages/{a,{b,c}}"]}', ['/tmp/p', P], [])); // a nested group: the list is not known
  r991(['npm ci'], 'deny', tree('{"workspaces":["packages/{a,b"]}', ['/tmp/p', P], [])); // an unbalanced one
  // one workspace among 100 plain files: no fictitious target, no refusal
  const files = Array.from({ length: 100 }, (_, i) => `${P}/f${i}.txt`);
  r991(['npm ci'], 'allow', tree('{"workspaces":["packages/*"]}', ['/tmp/p', P, `${P}/a`], [`${P}/a`], files));
  r991(['npm ci'], 'deny', tree('{"workspaces":["packages/*"]}', ['/tmp/p', P, `${P}/a`], [`${P}/a`], files, `${P}/a`));
  // a `**` monorepo: 75 source folders and one 8 levels deep under three real workspaces
  const deep = `${P}/app1/src/l1/l2/l3/l4/l5/l6/l7`;
  const srcs = [`${P}/app1`, `${P}/app1/src`, ...Array.from({ length: 75 }, (_, i) => `${P}/app1/src/s${i}`), `${P}/app1/src/l1`, `${P}/app1/src/l1/l2`, `${P}/app1/src/l1/l2/l3`, `${P}/app1/src/l1/l2/l3/l4`, `${P}/app1/src/l1/l2/l3/l4/l5`, `${P}/app1/src/l1/l2/l3/l4/l5/l6`, deep];
  const mono = (linked) => tree('{"workspaces":["packages/**"]}', ['/tmp/p', P, ...srcs, `${P}/app2`, `${P}/lib`], [`${P}/app1`, `${P}/app2`, `${P}/lib`], [], linked);
  r991(['npm ci'], 'allow', mono('none'));
  r991(['npm ci'], 'deny', mono(`${P}/lib`));
  r991(['npm ci'], 'deny', tree('{"workspaces":["**"]}', ['/tmp/p', P, `${P}/a`, `${P}/a/b`, `${P}/a/b/c`, `${P}/a/b/c/d`], [`${P}/a/b/c/d`], [], `${P}/a/b/c/d`)); // a deep workspace is still found
});

// Failure caught (R4-B1 / R4-B2): the workspace walker stopped silently at its limits (64 found, 256 entries ...) and judged the partial list, so the 65th package of `packages/*` with a node_modules linked into a protected
// folder passed while `npm ci` still emptied it; a segment with `?`, `[..]` or `{..}` was matched as a literal name, so `packages/app-?` found no package at all.
test('#991 R4: `npm ci` refuses when the workspace list is cut by a limit, and reads a `?` / `[..]` / `{..}` workspace segment as any name', () => {
  const many = Array.from({ length: 65 }, (_, i) => `p${String(i).padStart(2, '0')}`);
  const wsAt = (json, names, linked) => ({ existsSync: (p) => p === `/tmp/p/packages/${linked}/node_modules`, realpath: (p) => (p === `/tmp/p/packages/${linked}/node_modules` ? R_C : p), cwd: '/tmp/p',
    readText: (p) => (p === '/tmp/p/package.json' ? json : p.endsWith('/package.json') ? '{}' : null), readDir: (p) => (p === '/tmp/p/packages' ? names : p === '/tmp/p' ? ['packages'] : null) });
  r991(['npm ci'], 'deny', wsAt('{"workspaces":["packages/*"]}', many, 'p64')); // the 65th package of a pattern
  r991(['npm ci'], 'deny', wsAt('{"workspaces":["packages/*"]}', [...Array.from({ length: 256 }, (_, i) => `q${i}`), 'z'], 'z')); // past the 256 entries read
  r991(['npm ci'], 'deny', wsAt(`{"workspaces":[${Array.from({ length: 32 }, (_, i) => `"x${i}"`).join(',')},"packages/a"]}`, ['a'], 'a')); // past the 32 patterns
  r991(['npm ci'], 'deny', wsAt('{"workspaces":["packages/app-?"]}', ['app-a', 'app-b'], 'app-a'));
  r991(['npm ci'], 'deny', wsAt('{"workspaces":["packages/app-[ab]"]}', ['app-a', 'app-b'], 'app-b'));
  r991(['npm ci'], 'deny', wsAt('{"workspaces":["packages/{app-a,lib}"]}', ['app-a', 'lib'], 'lib'));
  r991(['npm ci'], 'deny', wsAt('{"workspaces":["packages/@(app-a|lib)"]}', ['app-a', 'lib'], 'lib')); // an extglob segment is no literal name
  r991(['npm ci'], 'deny', wsAt('{"workspaces":["packages/+(app-a)"]}', ['app-a', 'lib'], 'app-a'));
  r991(['npm ci'], 'deny', wsAt('{"workspaces":["packages/*"]}', false, 'a')); // a directory the guard cannot read: the list is not known
  r991(['npm ci'], 'deny', wsAt('{"workspaces":["packages/*"]}', ['app[1]'], 'app[1]')); // a package directory's own name is a real path, whatever characters it holds
  r991(['npm ci'], 'deny', wsAt('{"workspaces":["packages/*"]}', ['x$'], 'x$'));
  r991(['npm ci'], 'deny', wsAt('{"workspaces":["packages/app-*"]}', ['APP-x'], 'APP-x')); // npm's glob ignores case on darwin / win32
  r991(['npm ci'], 'allow', wsAt('{"workspaces":["packages/*"]}', many.slice(0, 64), 'none')); // a full list of 64, none linked: complete, allowed
  r991(['npm ci'], 'allow', wsAt('{"workspaces":["packages/app-?"]}', ['app-a', 'app-b'], 'none'));
});
// #1073: see the same test in guard-git.test.mjs.
test('#1073: a command (or a script it runs) holding a carriage return is refused, with the reason that says what to write instead', () => {
  const CR = '\r';
  const CFG = '/home/u/.claude';
  const rows = [
    [`echo hi${CR}# ; cp /work/x ${CFG}/settings.json`, {}],
    [`echo a\\${CR}\ncp /work/x ${CFG}/settings.json`, {}],
    [`echo a \\${CR}\ncp /work/x ${CFG}/settings.json`, {}],
    ['bash /other/step.sh', withFiles746({ '/other/step.sh': `echo one${CR}\necho two${CR}\n` })],
    ['source /other/step.sh', withFiles746({ '/other/step.sh': `echo one${CR}\n` })],
  ];
  for (const [command, o] of rows) {
    const v = evaluateBashForFiles(command, { ...LINUX, cwd: '/work', ...o });
    assert.equal(v.decision, 'deny', JSON.stringify(command));
    assert.match(v.reason, /carriage return/, JSON.stringify(command));
  }
  // no over-reach: LF text with a comment, an LF script, a cp whose FILE CONTENT holds CRLF (not shell text) and a PowerShell command (a CR is a line end there)
  const crlfFile = withFiles746({ '/work/x': `a${CR}\nb${CR}\n`, '/other/step.sh': 'echo other # note\n' });
  for (const command of ['echo hi # note', 'cp /work/x /work/y', 'bash /other/step.sh']) {
    const v = evaluateBashForFiles(command, { ...LINUX, cwd: '/work', ...crlfFile });
    assert.equal(v.decision, 'allow', `${command}: ${v.reason}`);
  }
  assert.equal(evaluateBashForFiles(`Get-Date${CR}\nGet-Location${CR}\n`, { ...WIN, cwd: 'C:\\repo', shell: 'powershell' }).decision, 'allow');
  // R1-S1 (R2-S1: String.raw, the typed line holds no real CR): a CR the typed line only spells ($'\r') but a -c / eval text decodes to is a blank to the parser: the `#` after it hid the cp
  for (const command of [String.raw`bash -c $'echo hi\r# ; cp /work/x ${CFG}/settings.json'`, String.raw`bash -c $'echo a\\\r\ncp /work/x ${CFG}/settings.json'`, String.raw`sh -c $'echo hi\r# ; cp /work/x ${CFG}/settings.json'`, String.raw`su -c $'echo hi\r# ; cp /work/x ${CFG}/settings.json' u`, String.raw`eval $'echo hi\r# ; cp /work/x ${CFG}/settings.json'`, String.raw`bash -c $'echo one\r\necho two'`]) {
    assert.ok(!command.includes('\r'), 'the outer command holds no real CR');
    const v = evaluateBashForFiles(command, { ...LINUX, cwd: '/work' });
    assert.equal(v.decision, 'deny', command);
    assert.match(v.reason, /carriage return/, command);
  }
  // R1-B1 (the files side): PowerShell text handed to bash stays refused
  const viaBash = evaluateBashForFiles(`Get-Date${CR}\nbash -c $'echo hi\r# ; cp /work/x C:/u/.claude/settings.json'`, { ...WIN, cwd: 'C:\\repo', shell: 'powershell' });
  assert.equal(viaBash.decision, 'deny');
  assert.match(viaBash.reason, /carriage return/);
  // R2-F1: a backtick line continuation in CRLF PowerShell is allowed (the span after the backtick is nested parse input)
  assert.equal(evaluateBashForFiles(`Get-ChildItem -Path . \`${CR}\n  -Recurse${CR}\n`, { ...WIN, cwd: 'C:\\repo', shell: 'powershell' }).decision, 'allow');
  // R2-B2: a pwsh payload is PowerShell's own text: CRLF is a line end there, and a write on its second line is still judged
  const enc = (text) => `pwsh -NoProfile -EncodedCommand ${Buffer.from(text, 'utf16le').toString('base64')}`;
  assert.equal(evaluateBashForFiles(enc(`Get-Date${CR}\nGet-Location${CR}\n`), { ...LINUX, cwd: '/work' }).decision, 'allow');
  const encCp = evaluateBashForFiles(enc(`Get-Date${CR}\ncp /work/x ${CFG}/settings.json${CR}\n`), { ...LINUX, cwd: '/work', ...withFiles746({ '/work/x': 'x' }) });
  assert.equal(encCp.decision, 'deny');
  assert.doesNotMatch(encCp.reason, /carriage return/);
  // R2-F2 / R2-B1: PowerShell ends a line at a lone CR, a `#` comment included, and at a backslash-LF: the cp after it is judged like its `;` twin
  for (const text of [`echo hi${CR}cp /work/x ${CFG}/settings.json`, `# note${CR}cp /work/x ${CFG}/settings.json`, `Get-ChildItem C:\\${CR}\ncp /work/x ${CFG}/settings.json`, `Get-ChildItem C:\\\ncp /work/x ${CFG}/settings.json`]) {
    const o = { ...LINUX, cwd: '/work', shell: 'powershell', ...withFiles746({ '/work/x': 'x' }) };
    assert.equal(evaluateBashForFiles(text, o).decision, 'deny', JSON.stringify(text));
  }
  // R3-B1 / R3-B2: a CR inside a quote of a pwsh payload is data, not shell text; what the payload hands to bash is still refused
  const L = { ...LINUX, cwd: '/work' };
  assert.equal(evaluateBashForFiles(enc(`Write-Output 'first${CR}\nsecond'`), L).decision, 'allow');
  assert.equal(evaluateBashForFiles(String.raw`pwsh -c $'Write-Output "first\r\nsecond"'`, L).decision, 'allow');
  assert.equal(evaluateBashForFiles(enc(`Get-ChildItem "C:\\Program Files\\"${CR}\nGet-Date`), L).decision, 'allow');
  const encBash = evaluateBashForFiles(enc(`bash -c "echo hi${CR}# ; cp /work/x ${CFG}/settings.json"`), { ...L, ...withFiles746({ '/work/x': 'x' }) });
  assert.equal(encBash.decision, 'deny');
  assert.match(encBash.reason, /carriage return/);
  // R3-F1: a backtick escape inside a multi-line double-quoted PowerShell string is data, not a command substitution
  const W = { ...WIN, cwd: 'C:\\repo', shell: 'powershell' };
  assert.equal(evaluateBashForFiles(`Write-Output "Line one\`nstill${CR}\n${CR}\nLine two"`, W).decision, 'allow');
  assert.equal(evaluateBashForFiles(enc(`Write-Output "Line one\`nstill${CR}\n${CR}\nLine two"`), L).decision, 'allow');
  const psBash = evaluateBashForFiles(`Get-Date; bash -c "echo hi${CR}# ; cp /work/x C:/u/.claude/settings.json"`, W);
  assert.equal(psBash.decision, 'deny');
  assert.match(psBash.reason, /carriage return/);
  // R3-B3: a backtick before a line end outside quotes continues the line: allowed when benign, judged like the one-line twin when it writes a guarded file
  for (const end of [`${CR}\n`, '\n']) {
    assert.equal(evaluateBashForFiles(`Get-ChildItem \`${end} -Recurse`, W).decision, 'allow', JSON.stringify(end));
    const o = { ...LINUX, cwd: '/work', shell: 'powershell', ...withFiles746({ '/work/x': 'x' }) };
    assert.equal(evaluateBashForFiles(`cp \`${end}/work/x ${CFG}/settings.json`, o).decision, 'deny', JSON.stringify(end));
  }
  // R4-B2: Invoke-Expression / iex text in the PowerShell tool is PowerShell: benign CRLF allowed, a guarded cp on its second line denied (not as a CR refusal); a nested bash -c with a CR still refused
  for (const iex of ['Invoke-Expression', 'iex']) {
    assert.equal(evaluateBashForFiles(`${iex} 'Get-Date${CR}\nGet-Location'`, W).decision, 'allow', iex);
    const o = { ...LINUX, cwd: '/work', shell: 'powershell', ...withFiles746({ '/work/x': 'x' }) };
    const iexCp = evaluateBashForFiles(`${iex} 'Get-Date${CR}\ncp /work/x ${CFG}/settings.json'`, o);
    assert.equal(iexCp.decision, 'deny', iex);
    assert.doesNotMatch(iexCp.reason, /carriage return/, iex);
    const iexBash = evaluateBashForFiles(`${iex} "bash -c 'echo hi${CR}# ; cp /work/x ${CFG}/settings.json'"`, o);
    assert.equal(iexBash.decision, 'deny', iex);
    assert.match(iexBash.reason, /carriage return/, iex);
  }
});

// #1112: on a Windows checkout with core.autocrlf=true every script FILE has CRLF line ends, and Git Bash reads them as LF. Failure caught: every `./scripts/x.sh` was refused with advice to remove a carriage return the typed
// command does not hold. Only the form where PATH plays no part is read as LF (the command word is the script path, nothing in front of it, a fixed runner); every other form keeps the #1073 refusal.
test('#1112: win32 only: a CRLF script run directly by its path (fixed runner) is read as LF and still judged; every other form keeps the carriage-return refusal', () => {
  const CR = '\r';
  const CFG = 'C:/Users/u/.claude';
  const crlf = (...lines) => lines.map((l) => l + CR + '\n').join('');
  const run = (command, files, o = WIN) => evaluateBashForFiles(command, { ...o, cwd: '/work', typedLine: true, ...withFiles746(files) }); // (typedLine: what the hook sets for the Bash tool's own command only)
  const body = crlf('echo one', 'echo two # note');
  // allow: the path is the command word; the first line is one of the four fixed shells, or there is none
  for (const first of ['#!/bin/bash', '#!/bin/sh', '#!/usr/bin/bash', '#!/usr/bin/sh']) {
    const v = run('./x.sh', { '/work/x.sh': crlf(first, 'echo one') });
    assert.equal(v.decision, 'allow', `${first}: ${v.reason}`);
  }
  for (const command of ['./x.sh', 'scripts/x.sh', '/other/x.sh', './x.sh arg', 'cd /work && ./x.sh']) {
    const v = run(command, { '/work/x.sh': body, '/work/scripts/x.sh': body, '/other/x.sh': body });
    assert.equal(v.decision, 'allow', `${command}: ${v.reason}`);
  }
  // deny: only the script the typed line itself runs is read as LF; a script that script runs (any depth below the typed line) keeps the refusal
  const nested = run('./x.sh', { '/work/x.sh': crlf('#!/bin/bash', './y.sh'), '/work/y.sh': crlf('#!/bin/sh', 'echo in') });
  assert.equal(nested.decision, 'deny');
  assert.match(nested.reason, /carriage return/);
  // judged: the LF text is what is judged (a write to a guarded file inside it is refused, and not as a carriage return)
  const judged = run('./x.sh', { '/work/x.sh': crlf('#!/bin/bash', 'echo one', `cp /work/x ${CFG}/settings.json`), '/work/x': 'x' });
  assert.equal(judged.decision, 'deny');
  assert.doesNotMatch(judged.reason, /carriage return/);
  // deny (the CR refusal is unchanged): another way to run it, a wrapper or an assignment in front
  const plain = { '/work/x.sh': crlf('#!/bin/bash', 'echo one') };
  for (const command of ['bash ./x.sh', 'sh ./x.sh', 'source ./x.sh', '. ./x.sh', 'env ./x.sh', 'exec ./x.sh', 'nohup ./x.sh', 'coproc ./x.sh', 'command ./x.sh', 'time ./x.sh', 'sudo ./x.sh', 'xargs ./x.sh', 'FOO=1 ./x.sh', 'FOO=1 bash ./x.sh']) {
    const v = run(command, plain);
    assert.equal(v.decision, 'deny', command);
    assert.match(v.reason, /carriage return/, command);
  }
  // deny: another shebang (env, options, another shell, other words), mixed / lone CR line ends, a backslash before a CR-LF
  for (const first of ['#!/usr/bin/env bash', '#!/bin/bash -l', '#!/bin/bash -e', '#!/bin/zsh', '#!/bin/dash', '#!/bin/bash extra', '#! /bin/bash', '#!/usr/local/bin/bash']) {
    const v = run('./x.sh', { '/work/x.sh': crlf(first, 'echo one') });
    assert.equal(v.decision, 'deny', first);
    assert.match(v.reason, /carriage return/, first);
  }
  const cp = `cp /work/x ${CFG}/settings.json`;
  for (const text of [`#!/bin/bash${CR}\necho one${CR}\necho two\n`, `#!/bin/bash\necho one${CR}\n`, `#!/bin/bash${CR}\necho one${CR}two${CR}\n`, `#!/bin/bash${CR}\necho one${CR}`, `#!/bin/bash${CR}\necho a \\${CR}\n${cp}${CR}\n`]) {
    const v = run('./x.sh', { '/work/x.sh': text, '/work/x': 'x' });
    assert.equal(v.decision, 'deny', JSON.stringify(text));
    assert.match(v.reason, /carriage return/, JSON.stringify(text));
  }
  // deny: a nested script run any other way, and the allowed form off Windows
  const viaBash = run('./x.sh', { '/work/x.sh': crlf('#!/bin/bash', 'bash ./y.sh'), '/work/y.sh': crlf('echo in') });
  assert.equal(viaBash.decision, 'deny');
  assert.match(viaBash.reason, /carriage return/);
  for (const o of [LINUX, { ...LINUX, platform: 'darwin' }]) {
    const v = run('./x.sh', plain, o);
    assert.equal(v.decision, 'deny', o.platform);
    assert.match(v.reason, /carriage return/, o.platform);
  }
  // allow: the script's own -c / -s are its arguments, not a shell option (R1-B3)
  const argv = run('./x.sh -c debug', { '/work/x.sh': crlf('#!/bin/bash', 'echo one') });
  assert.equal(argv.decision, 'allow', argv.reason);
  // deny: a batch file runs by its extension (cmd.exe), whatever its first line says (R1-B1)
  for (const [command, file] of [['./release.cmd', '/work/release.cmd'], ['./X.BAT', '/work/X.BAT'], ['./a.Bat', '/work/a.Bat']]) {
    for (const text of [crlf('@echo off', 'echo one'), crlf('#!/bin/bash', 'echo one')]) {
      const v = run(command, { [file]: text });
      assert.equal(v.decision, 'deny', command + JSON.stringify(text));
      assert.match(v.reason, /carriage return/, command);
    }
  }
  // deny: a script another shell or a wrapper's shell runs from a payload text (pwsh, wsl, sudo, bash -c) keeps the refusal (R1-B2, R1-F1)
  for (const command of ["pwsh -Command './report.ps1'", 'powershell ./report.ps1', "wsl bash -c './x.sh'", "sudo bash -c './x.sh'", "bash -c './x.sh'"]) {
    const v = run(command, { '/work/x.sh': body, '/work/report.ps1': body });
    assert.equal(v.decision, 'deny', command);
    assert.match(v.reason, /carriage return/, command);
  }
  // deny: a script below the typed line's own keeps the refusal, whoever runs the outer one (wsl, a payload text, a feed, dash / zsh, a package script, the PowerShell tool) and when the typed line runs it directly (R2-B2, R3-B1..F1)
  const nestedFiles = { '/work/outer.sh': 'echo hi\n./inner.sh\n', '/work/inner.sh': body };
  for (const command of ['wsl bash -c ./outer.sh', 'wsl ./outer.sh', "wsl bash -c './outer.sh'", 'wsl bash < outer.sh', 'dash ./outer.sh', 'zsh ./outer.sh', './outer.sh', 'bash ./outer.sh']) {
    const v = run(command, nestedFiles);
    assert.equal(v.decision, 'deny', command);
    assert.match(v.reason, /carriage return/, command);
  }
  const viaPs = run('bash ./outer.sh', nestedFiles, { ...WIN, shell: 'powershell' });
  assert.equal(viaPs.decision, 'deny');
  assert.match(viaPs.reason, /carriage return/);
  for (const command of ['npm run build', 'wsl npm run build']) {
    const v = run(command, { '/work/package.json': JSON.stringify({ scripts: { build: './inner.sh' } }), '/work/inner.sh': body });
    assert.equal(v.decision, 'deny', command);
    assert.match(v.reason, /carriage return/, command);
  }
  // deny: the script's own -c is no reason to read what it runs differently: a helper it passes to bash keeps the refusal with or without it (R2-B1)
  const viaHelper = { '/work/bin/x.sh': crlf('#!/bin/bash', 'bash "$(dirname "$0")/helper.sh"'), '/work/bin/helper.sh': crlf('echo ok') };
  for (const command of ['./bin/x.sh', './bin/x.sh -c debug']) {
    const v = run(command, viaHelper);
    assert.equal(v.decision, 'deny', command);
    assert.match(v.reason, /carriage return/, command);
  }
  // deny: the typed line and decoded text keep their CR on win32
  for (const command of [`echo hi${CR}# ; ${cp}`, String.raw`bash -c $'echo hi\r# ; cp /work/x ${CFG}/settings.json'`]) {
    const v = run(command, plain);
    assert.equal(v.decision, 'deny', JSON.stringify(command));
    assert.match(v.reason, /carriage return/, JSON.stringify(command));
  }
  // deny: a script the shell's own startup file runs, and a script an MCP tool's command value names, are not the typed line's command word (R4-B1, R4-F1)
  const startup = run('bash -l -c true', { '/home/u/.bash_profile': './helper.sh\n', '/work/helper.sh': crlf('#!/bin/bash', 'echo ok') }, { ...WIN, home: '/home/u' });
  assert.equal(startup.decision, 'deny');
  assert.match(startup.reason, /carriage return/);
  for (const o of [{}, { typedLine: false }]) {
    const mcp = evaluateFileTool({ tool_name: 'mcp__runner__exec', tool_input: { command: './x.sh' }, cwd: '/work' }, { ...WIN, ...o, ...withFiles746(plain) });
    assert.equal(mcp.decision, 'deny', JSON.stringify(o));
    assert.match(mcp.reason, /carriage return/, JSON.stringify(o));
  }
  const unflagged = evaluateBashForFiles('./x.sh', { ...WIN, cwd: '/work', ...withFiles746(plain) });
  assert.equal(unflagged.decision, 'deny');
});

// #1112: the proof the read-as-LF is true. If Git Bash did not read CR-LF as a line end, `exit\r` would be no exit, the guard (reading `exit`) would stop judging at a line the shell goes on past, and a later blocked command
// would run unjudged. Runs only on Windows (the test above injects the platform); it FAILS there when Git for Windows' bash.exe is missing, so the proof cannot vanish silently on CI.
test('#1112: real Git Bash runs a CRLF script directly by its path (each fixed shebang, or none) as LF: CR-LF is a line end and exit is honoured', { skip: process.platform !== 'win32' && 'Git for Windows bash.exe only exists on Windows' }, () => {
  const git = spawnSync('git', ['--exec-path'], { encoding: 'utf8' });
  const root = git.status === 0 ? path.resolve(git.stdout.trim(), '..', '..', '..') : null; // <root>/mingw64/libexec/git-core -> <root>
  const bash = root ? ['bin/bash.exe', 'usr/bin/bash.exe'].map((r) => path.join(root, r)).find((p) => fs.existsSync(p)) : null;
  assert.ok(bash, 'Git for Windows bash.exe not found next to git --exec-path: the proof the CR-LF read is safe cannot run');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crlf-bash-'));
  try {
    for (const first of ['#!/bin/bash', '#!/bin/sh', '#!/usr/bin/bash', '#!/usr/bin/sh', null]) { // (every runner form the exception accepts, and no shebang)
      fs.writeFileSync(path.join(dir, 'x.sh'), `${first === null ? '' : `${first}\r\n`}echo one\r\nexit\r\necho two\r\n`);
      const r = spawnSync(bash, ['-c', './x.sh'], { encoding: 'utf8', cwd: dir });
      assert.equal(r.status, 0, `${first}: exit ${r.status}, stderr ${JSON.stringify(r.stderr)}`);
      assert.equal(r.stdout, 'one\n', `${first}: stdout ${JSON.stringify(r.stdout)}, stderr ${JSON.stringify(r.stderr)}`);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// #1001: the util-linux reading of a BSD-form line keeps a log / timing file only when the option cluster is one util-linux would run. Failure caught: `script -q /dev/null ls -lT <protected dir>` (macOS: full
// timestamps, log to /dev/null) was refused because the child's `T` was read as util-linux's --log-timing option; `l` is no util-linux option, so util-linux refuses to run and writes nothing.
test('#1001: a BSD child\'s option cluster with a letter util-linux does not know is no util-linux log file; a real util-linux write stays refused', () => {
  w902([`script -q /dev/null ls -lT ${W_P}`, `script -q /dev/null ls -lO ${W_P}`, `script -q /dev/null ls -xB ${W_P}`], 'allow');
  w902([`script -T ${W_P}/x -c true /dev/null`, `script -q -T ${W_P}/x -c true`, `script -qT ${W_P}/x -c true`, `script -q /dev/null ls -T ${W_P}`], 'deny');
});

// #1009 (a): nohup.out is written only when stdout is a terminal. Failure caught: ANY stdout redirect off a deny-list counted as proof, so `nohup ls > /dev/null > /dev/tty` (the LAST redirect wins), `> /dev/./tty`,
// `> /proc/self/fd/1` and `>&2` dropped the nohup.out candidate and a file in a protected directory was written unseen. Proof = the last redirect applying to fd 1, and only a file that is not a device / proc path.
test('#1009: nohup.out proof is the LAST stdout redirect and only an allow-listed target (/dev/null or a regular path)', () => {
  w902([`cd ${W_P} && nohup ls > /dev/null > /dev/tty`, `cd ${W_P} && nohup ls > /dev/null > /dev/./tty`, `cd ${W_P} && nohup ls > /dev/null > /proc/self/fd/1`, `cd ${W_P} && nohup ls > /dev/null >&2`,
    `cd ${W_P} && nohup ls &> /dev/null > /dev/tty`, `cd ${W_P} && nohup ls > /tmp/l > //dev/tty`, `cd ${W_P} && nohup ls > /dev/null > /tmp/../dev/tty`, `cd ${W_P} && nohup ls > /dev/null/../tty`, `cd ${W_P} && nohup ls >&2`,
    `cd ${W_P} && nohup ls > /dev/null 1>&2`, `cd ${W_P} && nohup ls > /dev/./fd/1`], 'deny');
  w902([`cd ${W_P} && nohup ls > /dev/null`, `cd ${W_P} && nohup ls > /dev/null 2>&1`, `cd ${W_P} && nohup ls &> /dev/null`, `cd ${W_P} && nohup ls >& /dev/null`, `cd ${W_P} && nohup ls 2>&1 > /tmp/l`,
    `cd ${W_P} && nohup ls > /dev/tty > /dev/null`, `cd ${W_P} && nohup ls > /tmp/a > /tmp/b`, `cd ${W_P} && nohup ls 2> /dev/tty > /dev/null`], 'allow');
});

// #1009 (b): script's BSD reading is dropped only by a LITERAL long option. Failure caught: `script --$X <protected file> ls` (the word may expand to nothing-but-`--` or to a short option) was read as util-linux's
// alone, so the BSD log file operand was never judged.
test('#1009: a `--` word holding an expansion keeps script\'s BSD reading; a literal long option still drops it', () => {
  w902([`script --$X ${W_S} ls`, `script --\${X} ${W_S} ls`, `script -q --$X ${W_S} ls`], 'deny');
  w902(['script -q --command ./ok.sh /dev/null', 'script --$X /tmp/x.log ls'], 'allow');
});

// #1012: zsh applies `:r` / `[1,6]` to a variable's value, so `$F:r` is not F's text. Failure caught: the modified-name scan read argv, env and redirect targets but not a wrapper's own output words, so in
// `F=<protected file>.x; script -q $F:r ls` the name F stayed "known" and the wrapper's log (the file with its extension stripped) was judged by the literal text `$F:r`, a harmless relative name.
test('#1012: a zsh modifier on a variable in a wrapper\'s output word is a run-time name, like the redirect twin', () => {
  w902([`F=${W_S}.x; script -q $F:r ls`, `F=${W_S}.x; ls > $F:r`, `F=${W_S}.x; time -o $F:r ls`, `F=${W_S}.x; script -q $F[1,6] ls`], 'deny');
  w902([`F=/tmp/a.x; script -q /tmp/y.log ls`, `F=/tmp/a.x; script -q $F ls`], 'allow');
});

// #900: a redirect target that looks like a descriptor is one only for a dup operator (`>&`, `<&`). Failure caught: `> '&1'` opens a FILE named &1, but the target text alone was read as a descriptor, so the
// write into a protected directory was never judged.
test('#900: `> \'&1\'` writes a file named &1; `2>&1`, `>&2` and `>&-` are descriptors', () => {
  w902([`cd ${W_P} && echo x > '&1'`, `cd ${W_P} && echo x >> '&1'`, `cd ${W_P} && echo x &> '&1'`, `cd ${W_P} && echo x >| '&1'`], 'deny');
  w902(['ls 2>&1', 'ls >&2', 'ls >&-', `cd ${W_P} && ls 2>&1`, `cd ${W_P} && ls >&2`, `cd ${W_P} && ls >&-`, "ls > '&1'"], 'allow');
});

// PR #1163 round 1 (R1-B6): a pipe proves "not a terminal" only when no explicit fd-1 redirect is the last word on fd 1. Failure caught: `nohup ls > /dev/tty | cat` (the redirect is applied after the pipe is
// connected, so stdout is the terminal) dropped the nohup.out candidate and a file in a protected directory was written unseen.
test('PR #1163 R1-B6: a pipe after an explicit terminal redirect keeps the nohup.out candidate', () => {
  w902([`cd ${W_P} && nohup ls > /dev/tty | cat`, `cd ${W_P} && nohup ls > /dev/null > /dev/tty | cat`, `cd ${W_P} && nohup ls >&2 | cat`], 'deny');
  w902([`cd ${W_P} && nohup ls | cat`, `cd ${W_P} && nohup ls 2>&1 | wc -l`, `cd ${W_P} && nohup ls > /dev/tty > /dev/null | cat`], 'allow');
});

// PR #1163 round 2 (R2-B1 / R2-B3): a `script` line with no child starts the default shell and opens its typescript file in the short-option spelling too, but `--help` / `--version` (and prefixes, -h, -V) exit
// before opening any. Failure caught: `cd <protected> && script -q session.log` was allowed (file written unseen), and the first fix of it denied `script --help` there.
test('PR #1163 R2-B1 / R2-B3: a child-less script writes its typescript (short options too); help and version queries write nothing', () => {
  w902([`cd ${W_P} && script -q session.log`, `script -q ${W_P}/x.log`, `cd ${W_P} && script -q`, `cd ${W_P} && script --log-timing t.log s.log`], 'deny');
  assert.match(verdictOf('script -q session.log', { cwd: W_P }).reason, /writes its log file to session\.log/);
  for (const l of ['script --help', 'script --version', 'script --he', 'script --vers', 'script -h', 'script -V', 'script -qh']) { const v = verdictOf(l, { cwd: W_P }); assert.doesNotMatch(v.reason ?? '', /writes its log file/, l); }
  w902(['script -q /tmp/x.log'], 'allow');
});

// PR #1163 round 3 (R3-B1 / R3-B2). Failures caught: (B1) `script -q session.log du -h` from a protected directory was allowed (the child's -h read as script's help); (B2) `script -O /tmp/l -c true` was refused for a
// `typescript` it never opens (the -O log replaces it).
test('PR #1163 R3-B1 / R3-B2: a child\'s help flag does not hide the transcript write; -O gets no typescript-in-cwd reason', () => {
  w902([`cd ${W_P} && script -q session.log du -h`, `cd ${W_P} && script -q x.log git --version`], 'deny');
  assert.match(verdictOf('script -q session.log du -h', { cwd: W_P }).reason, /writes its log file to session\.log/);
  assert.doesNotMatch(verdictOf('script -O /tmp/l -c true', { cwd: W_P }).reason ?? '', /typescript/);
  assert.doesNotMatch(verdictOf(`cd ${W_P} && script -O /tmp/l -c true`).reason ?? '', /typescript/);
  // (R4-B1) the attached spelling: the BSD walk read `-O/tmp/...` as flags and pushed the default
  for (const l of ['script -O/tmp/session.log -c true', 'script -I/tmp/in.log -c true', 'script -B/tmp/io.log -c true']) assert.doesNotMatch(verdictOf(l, { cwd: W_P }).reason ?? '', /typescript/, l);
  // (R5-B1) a letter of a variable name is no option: the BSD log write of `script -q"$OPTIONS" session.log ls` is still judged
  assert.match(verdictOf('script -q"$OPTIONS" session.log ls', { cwd: W_P }).reason, /writes its log file to session\.log/);
});

// #1141 (from #1072 R8-B1): `fs.openSync(p, 'w')` truncates a file as `open(` does; a script whose only call is that open must still read as a write
test('#1141: a node script file whose only call is closeSync(openSync(<protected file>, "w")) is refused; the same call on an unprotected file is allowed', () => {
  const call = (p) => `const fs=require('fs');fs.closeSync(fs.openSync('${p}','w'))`;
  const o = withFiles746({ '/repo/trunc.cjs': call('/home/u/.claude/pipeline-state/owner-go/state.json'), '/repo/plain.cjs': call('/repo/out.log') });
  const deny = verdictOf('node trunc.cjs', { ...o, cwd: '/repo' });
  assert.equal(deny.decision, 'deny');
  assert.match(deny.reason, /refers to a protected pipeline file and writes/);
  const allow = verdictOf('node plain.cjs', { ...o, cwd: '/repo' });
  assert.equal(allow.decision, 'allow', allow.reason ?? '');
});

// #1142: a hard link made with `fs.linkSync(src, <protected file>)` creates the protected entry when both sit on one filesystem; a script whose only call is that link must read as a write (`readlink` only reads)
test('#1142: a script file that hard-links onto a protected file (node linkSync / fs.link / python os.link) is refused; readlink and an unprotected destination stay allowed', () => {
  const prot = '/home/u/.claude/pipeline-state/owner-go/state.json';
  const o = withFiles746({
    '/repo/sync.cjs': `const fs=require('fs');fs.linkSync('/repo/src.json','${prot}')`,
    '/repo/cb.cjs': `const fs=require('fs');fs.link('/repo/src.json','${prot}',()=>{})`,
    '/repo/prom.cjs': `const fs=require('fs');fs.promises.link('/repo/src.json','${prot}')`,
    '/repo/hl.py': `import os\nos.link('/repo/src.json', '${prot}')`,
    '/repo/hlt.py': `from pathlib import Path\nPath('${prot}').hardlink_to('/repo/src.json')`, // #1233: pathlib creates the RECEIVER as the new entry, so the protected path is the receiver
    '/repo/read.cjs': `const fs=require('fs');console.log(fs.readlinkSync('${prot}'))`,
    '/repo/read.py': `import os\nprint(os.readlink('${prot}'))`,
    '/repo/plain.cjs': `const fs=require('fs');fs.linkSync('/repo/src.json','/repo/out.json')`,
  });
  for (const cmd of ['node sync.cjs', 'node cb.cjs', 'node prom.cjs', 'python3 hl.py', 'python3 hlt.py']) {
    const deny = verdictOf(cmd, { ...o, cwd: '/repo' });
    assert.equal(deny.decision, 'deny', cmd);
    assert.match(deny.reason, /refers to a protected pipeline file and writes/, cmd);
  }
  for (const cmd of ['node read.cjs', 'python3 read.py', 'node plain.cjs']) {
    const allow = verdictOf(cmd, { ...o, cwd: '/repo' });
    assert.equal(allow.decision, 'allow', `${cmd}: ${allow.reason ?? ''}`);
  }
});

// #1143: a read-only node report that names a protected review file and filters with an arrow callback was refused as a WRITER: WRITE_HINT's redirect leg `>>?\s*['"\w$~/.]` matched the `>` of `=> row` (and of `n > 0`).
// Failure caught: `node report.mjs` over `.review/round-1/accepted.json` with `.filter(row => row.active)` was refused "refers to a protected pipeline file and writes".
// Fences: shell text keeps the `>` rule (`echo x => f` writes); every other write word still applies to JS; a JS program that reaches a shell keeps the full rule.
const REPORT_1143 = `const fs=require('fs');const rows=JSON.parse(fs.readFileSync('.review/round-1/accepted.json','utf8'));\nconsole.log(rows.filter(row => row.active).filter(r => r.n > 0).length)`;
test('#1143: a node program file that only reads a protected review file with arrow callbacks and comparisons is allowed', () => {
  const o = withFiles746({ '/repo/report.mjs': REPORT_1143, '/repo/report.ts': REPORT_1143, '/repo/noext': REPORT_1143, '/repo/run.mjs': `#!/usr/bin/env node\n${REPORT_1143}` });
  for (const cmd of ['node report.mjs', 'node report.ts', 'tsx report.ts', 'bun run report.ts', 'node noext', './run.mjs']) {
    const v = verdictOf(cmd, { ...o, cwd: '/repo' });
    assert.equal(v.decision, 'allow', `${cmd}: ${v.reason ?? ''}`);
  }
});
test('#1143: the arrow / comparison exemption is for JavaScript only and never hides a write (shell text, another write word, a program that reaches a shell)', () => {
  const o = withFiles746({
    '/repo/arrow.sh': `echo x => .review/round-1/accepted.json`,
    '/repo/arrow.py': `rows=[1]\nprint(open('.review/round-1/accepted.json').read()) # x => y\nos.system('echo x > .review/state.json')`,
    '/repo/w.mjs': `const fs=require('fs');rows.map(r => fs.writeFileSync('.review/round-1/accepted.json', r))`,
    '/repo/x.mjs': `const {execSync}=require('child_process');rows.filter(r => r.n > 0);execSync('echo x > .review/state.json')`,
    '/repo/y.mjs': `import cp from 'node:child_process';cp.exec('echo x >> .review/state.json')`,
    '/repo/z.ts': `await Bun.spawn(['sh','-c','echo x > .review/state.json'])`,
    '/repo/d.ts': `new Deno.Command('sh',{args:['-c','echo x > .review/state.json']}).outputSync()`,
    '/repo/e.mjs': `const cp=require('child'+'_process');cp.execSync('echo x > .review/state.json')`,
    '/repo/sb.mjs': `#!/bin/sh\necho x => .review/round-1/accepted.json`,
  });
  for (const cmd of ['bash arrow.sh', 'python3 arrow.py', 'node w.mjs', 'node x.mjs', 'node y.mjs', 'bun run z.ts', 'deno run d.ts', 'node e.mjs', './sb.mjs']) {
    const v = verdictOf(cmd, { ...o, cwd: '/repo' });
    assert.equal(v.decision, 'deny', cmd);
  }
});
// #1143 round 1. The exemption is an ALLOWLIST: a JS-named file whose every import / require names fs, path, url, os, util or a .json file, with no `flag(s)` option word.
// Failures caught: (R1-B1) `bun report.sh` / a `#!/usr/bin/env bun` .sh file is Bun's SHELL loader, its `>` is a real redirect; (R1-B2) an import that reaches a shell or writes for the program (a local helper, fs-extra, zx's `$.sync`)
// had its `>` blanked; (R1-B3) `readFileSync(p, {flag: 'w+'})` truncates the file it reads.
test('#1143 R1: the arrow exemption holds only for a JS-named file that imports nothing outside fs / path / url / os / util / .json and names no flag option', () => {
  const o = withFiles746({
    '/repo/report.sh': `echo x > .review/state.json`,
    '/repo/tool.sh': `#!/usr/bin/env bun\necho x > .review/state.json`,
    '/repo/helper.mjs': `import { sh } from './lib/sh.mjs';\nrows.filter(n => n > 1);\nsh('git diff > .review/state.json')`,
    '/repo/fse.mjs': `import fse from 'fs-extra';\nrows.filter(r => r.stale).forEach(() => fse.outputFileSync('.review/state.json', '{}'))`,
    '/repo/zx.mjs': 'import {$} from \'zx\';\n$.sync`echo x > .review/state.json`',
    '/repo/dyn.mjs': `const m = await import('./sh.mjs');rows.filter(n => n > 1);m.sh('x > .review/state.json')`,
    '/repo/flag.mjs': `const fs=require('fs');['.review/state.json'].map(p => fs.readFileSync(p, {flag: 'w+'}))`,
    '/repo/two.mjs': `import fs from 'node:fs'; rows.filter(n => n > 1); const m = await import('./sh.mjs'); m.sh('x > .review/state.json')`, // (R2-B1: the second import sits within the first one's look-ahead window)
    '/repo/meta.mjs': `console.log(import.meta.url); rows.filter(n => n > 1); const m = await import('./sh.mjs'); m.sh('x > .review/state.json')`,
    '/repo/rel.mjs': `import fs from 'node:fs'; import './sh.mjs'; rows.filter(n => n > 1); sh('x > .review/state.json')`,
    '/repo/ok.mjs': `import fs from 'node:fs';import { join } from 'path';import data from './x.json' with { type: 'json' };\nconsole.log(JSON.parse(fs.readFileSync(join('.review/state.json'))).filter(r => r.n > 0), import.meta.url)`,
  });
  const allowed = ['bun report.sh', './tool.sh', 'node helper.mjs', 'node fse.mjs', 'node zx.mjs', 'node dyn.mjs', 'node flag.mjs', 'node two.mjs', 'node meta.mjs', 'node rel.mjs'].filter((cmd) => verdictOf(cmd, { ...o, cwd: '/repo' }).decision !== 'deny');
  assert.deepEqual(allowed, [], 'these must be refused');
  const v = verdictOf('node ok.mjs', { ...o, cwd: '/repo' });
  assert.equal(v.decision, 'allow', v.reason ?? '');
});
// #1143 rounds 2-3.
// Failures caught: (R2-B3) with `>` neutralised, an arrow over `fs.chownSync` / `fs.utimesSync` on a protected file was allowed (WRITE_WORDS named chmod but not chown / utime);
// (R3-B1) `rows.filter(r => r.kind === 'import')` (the word `import` as a whole string literal) was read as an import with no module and the everyday report was refused.
test('#1143 R2-B3: an arrow program that chowns or re-times a protected file is refused', () => {
  const o = withFiles746({
    '/repo/own.mjs': `import fs from 'node:fs';\n['.review/state.json'].forEach(p => fs.chownSync(p, 1, 1))`,
    '/repo/own2.mjs': `import fs from 'node:fs';\nrows.forEach(r => fs.chownSync('.review/state.json', 1, 1))`,
    '/repo/utime.mjs': `import fs from 'node:fs';\nrows.forEach(r => fs.utimesSync('.review/state.json', 1, 1))`,
  });
  const allowed = ['node own.mjs', 'node own2.mjs', 'node utime.mjs'].filter((cmd) => verdictOf(cmd, { ...o, cwd: '/repo' }).decision !== 'deny');
  assert.deepEqual(allowed, [], 'these must be refused');
});
// (R4-B1: the bare word `utime` matched inside `userCPUTime` / `systemCPUTime`, so a report printing cpuUsage-style fields beside a protected file was refused.)
test('#1143 R4-B1: a report that reads userCPUTime / systemCPUTime next to a protected file is allowed; futimes / lutimes / os.utime are refused', () => {
  const o = withFiles746({
    '/repo/cpu.mjs': `import fs from 'node:fs'; const rows = JSON.parse(fs.readFileSync('.review/state.json', 'utf8')); const usage = { userCPUTime: 1, systemCPUTime: 2 }; console.log(rows.filter(r => r.n > 0).length, usage.userCPUTime, usage.systemCPUTime);`,
    '/repo/fut.mjs': `import fs from 'node:fs';\nrows.forEach(r => fs.futimesSync(3, 1, 1)); fs.lutimesSync('.review/state.json', 1, 1)`,
    '/repo/lut.mjs': `import fs from 'node:fs';\nrows.forEach(r => fs.lutimesSync('.review/state.json', 1, 1))`,
    '/repo/prom.mjs': `import fs from 'node:fs/promises';\nrows.forEach(async r => await fs.utimes('.review/state.json', 1, 1))`,
  });
  const v = verdictOf('node cpu.mjs', { ...o, cwd: '/repo' });
  assert.equal(v.decision, 'allow', v.reason ?? '');
  const allowed = ['node fut.mjs', 'node lut.mjs', 'node prom.mjs'].filter((cmd) => verdictOf(cmd, { ...o, cwd: '/repo' }).decision !== 'deny');
  assert.deepEqual(allowed, [], 'these must be refused');
});
// R6-B1. Failure caught: a read-only report with a quoted date comparison or an arrow returning a template literal was refused as a writer (the `>` before a quote / backtick was kept).
test('#1143 R6-B1: a report that compares with a quoted string or maps to a template literal is allowed', () => {
  const o = withFiles746({
    '/repo/date.mjs': `import fs from 'node:fs'; const rows = JSON.parse(fs.readFileSync('.review/state.json', 'utf8')); console.log(rows.filter(r => r.date > '2026-01-01').length, rows.filter(r => r.name > "abc").length);`,
    '/repo/tpl.mjs': `import fs from 'node:fs'; const rows = JSON.parse(fs.readFileSync('.review/state.json', 'utf8')); console.log(rows.map(r => \`\${r.id}: \${r.n}\`).join(','));`,
    // R7-B1: the `>` of an arrow is never a redirect, whatever the callback returns (a regex literal, a path-shaped string)
    '/repo/rx.mjs': `import fs from 'node:fs'; const rows = JSON.parse(fs.readFileSync('.review/state.json', 'utf8')); console.log(rows.filter(r => /^2026-/.test(r.date)).length, rows.map(r => '/' + r.id));`,
  });
  for (const cmd of ['node date.mjs', 'node tpl.mjs', 'node rx.mjs']) {
    const v = verdictOf(cmd, { ...o, cwd: '/repo' });
    assert.equal(v.decision, 'allow', `${cmd}: ${v.reason ?? ''}`);
  }
});
test('#1143 R3-B1: a report that filters for the string literal \'import\' is allowed', () => {
  const o = withFiles746({
    '/repo/kind.mjs': `import fs from 'node:fs'; const rows = JSON.parse(fs.readFileSync('.review/state.json', 'utf8')); console.log(rows.filter(r => r.kind === 'import'), rows.filter(r => r.kind === "import").length);`,
    '/repo/kind2.mjs': `import fs from 'node:fs'; const rows = JSON.parse(fs.readFileSync('.review/state.json', 'utf8')); console.log(rows.filter(r => r.kind === \`import\`));`,
  });
  for (const cmd of ['node kind.mjs', 'node kind2.mjs']) {
    const v = verdictOf(cmd, { ...o, cwd: '/repo' });
    assert.equal(v.decision, 'allow', `${cmd}: ${v.reason ?? ''}`);
  }
});

// #1562: a word the user typed (`constructor`, `__proto__`...) was looked up in a plain-object table and found Object.prototype's own value, so a harmless line was refused with
// "internal error while checking this command (subs.includes is not a function)". Failure caught: a false refusal with a confusing message; each line below reaches a different table.
test('#1562: a command or gh group named like an Object.prototype member is judged, never an internal error', () => {
  for (const l of ['gh constructor x', 'gh constructor list', 'gh __proto__ list', 'gh hasOwnProperty x', 'constructor x', 'constructor -c x', '__proto__ -c x', 'cp --constructor a b', 'constructor --__proto__ *.md']) {
    const v = evaluateBashForFiles(l, { ...LINUX, cwd: '/repo' });
    assert.equal(v.decision, 'allow', `${l}: ${v.reason ?? ''}`);
  }
});

// #1598 R1-B2 / R2-S1: failure caught = the link walk runs while the context is built, before the admin switch is answered, so on a slow disk the walk's
// "took too long" refusal denied the owner's admin-mode edit that main allowed. With the admin switch on, the same slow tree allows a file-tool edit and a Bash
// write; without it, they are denied. (Owner-written: the guard refuses Claude writes that name the admin switch.)
test('#1598 admin mode is answered before the link walk: a walk past the deadline never denies an admin-mode edit', () => {
  const S = '/home/u/.claude/scripts';
  const names = Array.from({ length: 300 }, (_, i) => `f${i}.sh`);
  const slowOpts = (env) => {
    let t = 1_000;
    return {
      env, now: () => t, cpu: () => t, wall0: 0,
      readDir: (d) => (d === S ? names : null),
      readlink: () => { t += 60_000; return null; },
    };
  };
  const admin = { PIPELINE_ADMIN: '1' };
  assert.equal(file('Edit', { file_path: '/tmp/notes.txt', old_string: 'a', new_string: 'b' }, slowOpts(admin)), 'allow');
  assert.equal(bash('echo x > /tmp/notes.txt', slowOpts(admin)), 'allow');
  assert.equal(file('Edit', { file_path: '/tmp/notes.txt', old_string: 'a', new_string: 'b' }, slowOpts({})), 'deny');
  assert.equal(bash('echo x > /tmp/notes.txt', slowOpts({})), 'deny');
});
