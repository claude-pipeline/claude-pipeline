// Test seams are for the repo checkout only (see below), kept apart from proc.mjs (which spawns processes and so loads
// node:child_process) so that code that only has to decide whether a seam is honoured, such as lib/stacks/paths.mjs on the stack
// hooks' cheap path, does not load it. proc.mjs re-exports everything here, so every existing import keeps working; seamFlag and
// overrideCommand, which build on seamValue, stay in proc.mjs. Imports: node:fs, node:path and node:url only. Lives in the same
// directory as proc.mjs, so the pipeline root (the directory above it) is unchanged. The root is worked out on first use
// (pipelineRoot), not at import: the hooks' fast path imports this module and usually needs no root at all.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ---- test seams are for the repo checkout only ----
// PIPELINE_GH / PIPELINE_CODEX / PIPELINE_VERCEL swap the tool the gate trusts for a script, PIPELINE_TEST_MODE relaxes
// the arbiter's model proof, and PIPELINE_UPDATE_REMOTE points `pipeline update` at another repository to fetch from. They exist so the test suite can run the real CLI against fakes; a production install must
// never honour them (an environment variable set by anything that can launch the CLI would otherwise decide what the
// gate sees). An installed copy is recognised by the INSTALLED.json manifest the installer writes into the pipeline root
// (the directory holding bin/); the repo checkout has none. When installed, a seam is ignored with one warning on stderr.
let cachedRoot;
export const pipelineRoot = () => (cachedRoot ??= fileURLToPath(new URL('..', import.meta.url)));
// PIPELINE_DOCKER / PS / LSOF / SUPABASE / STACKS_DEADLINE_MS belong to the stack-stop hooks: they are read through stacksSeam
// (lib/stacks/paths.mjs), which additionally requires an isolated state root.
export const SEAM_VARS = [
  'PIPELINE_GH', 'PIPELINE_CODEX', 'PIPELINE_VERCEL', 'PIPELINE_TEST_MODE', 'PIPELINE_UPDATE_REMOTE',
  'PIPELINE_DOCKER', 'PIPELINE_PS', 'PIPELINE_LSOF', 'PIPELINE_SUPABASE', 'PIPELINE_STACKS_DEADLINE_MS',
  // install.mjs: extra skill names to retire; read only together with PIPELINE_TEST_MODE=1.
  'PIPELINE_INSTALL_RETIRED_SKILLS',
  // github.mjs (outbound text guard): the home whose .claude/pipeline-local/outbound-scan.json lists the repositories whose outbound text is scanned (default: the account home).
  'PIPELINE_OUTBOUND_SCAN_HOME',
];
// The versioned install layout (#1525, lib/installer.mjs): the code runs from <home>/pipeline-versions/<id>/ (Node resolves the <home>/pipeline link), and every
// version folder carries its own INSTALLED.json, so isInstalledCopy stays true there and the seams stay off. The claude-home and the stable <home>/pipeline spelling of a
// root, for what must outlive one version (a LaunchAgent's program path, the install's manifest).
export const VERSIONS_DIR = 'pipeline-versions';
const inVersionFolder = (root) => path.basename(path.dirname(root)) === VERSIONS_DIR;
// A root inside pipeline-versions/ is an installed copy even when its INSTALLED.json is gone (the owner removed the folder under a running process): that process must not
// turn into a "checkout" that honours test seams from its environment. The same holds when `pipeline update` moved the folder into pipeline-versions/.trash/ (#1565):
// a process still running from its old path keeps that path, and a copy inside .trash/ counts as installed whether or not it still carries its INSTALLED.json.
// A moved copy whose INSTALLED.json is gone must not change trust because it moved: a root directly inside pipeline-versions/.trash/ counts too.
const inTrash = (root) => path.basename(path.dirname(root)) === '.trash' && path.basename(path.dirname(path.dirname(root))) === VERSIONS_DIR;
export const isInstalledCopy = (dir = pipelineRoot()) => inVersionFolder(dir) || inTrash(dir) || existsSync(path.join(dir, 'INSTALLED.json'));
export const claudeHomeOf = (root = pipelineRoot()) => path.dirname(inVersionFolder(root) ? path.dirname(root) : root);
export const stablePipelineRoot = (root = pipelineRoot()) => (inVersionFolder(root) ? path.join(path.dirname(path.dirname(root)), 'pipeline') : root);

const warned = new Set();
// The value of a test seam variable (call env first, then process.env), or undefined when unset or not honoured.
// `root` and `warn` are injectable for tests.
export function seamValue(name, env, { root = pipelineRoot(), warn = (m) => process.stderr.write(m) } = {}) {
  const raw = env?.[name] ?? process.env[name];
  if (raw === undefined || raw === '') return undefined;
  if (!isInstalledCopy(root)) return raw;
  if (!warned.has(name)) {
    warned.add(name);
    warn(`pipeline: ignoring ${name}: test seams are not honoured by an installed copy\n`);
  }
  return undefined;
}
