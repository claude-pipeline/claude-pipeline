// Reports the pipeline version as a stamp that says what was proven: an installed copy is hashed against its own
// INSTALLED.json (so an edited or half-finished install is labelled, not trusted), a checkout is compared with HEAD
// and the local origin/main. Suffixes: .modified .incomplete .unverified; `+unknown` when no sha is known.
// See pipeline/lib/identity.mjs for the rules.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT, parseCommandArgs } from '../lib/cli.mjs';
import { buildPlan, isCurrentVersionDir } from '../lib/installer.mjs';
import { checkoutIdentity, formatStamp, installedIdentity } from '../lib/identity.mjs';
import { claudeHomeOf } from '../lib/seams.mjs';

export const meta = {
  summary: 'print the pipeline version stamp (base+sha, with .modified/.incomplete/.unverified when not proven)',
  usage: 'pipeline version',
};

const readText = (file) => { try { return readFileSync(file, 'utf8').trim(); } catch { return ''; } };

// The report for the pipeline whose pipeline/ directory is `pipelineDir`: the installed copy when INSTALLED.json sits
// in it, else the checkout holding it. An installed copy runs from <home>/pipeline-versions/<id>/ (#1525): the report is of the install in that claude-home.
export function versionReport(pipelineDir) {
  if (existsSync(join(pipelineDir, 'INSTALLED.json'))) {
    const home = claudeHomeOf(pipelineDir);
    // A retained older folder run after a newer install: the stable link's manifest is the newer one's, so it cannot vouch for this folder's files (R1-B12).
    // Checked again after the read: an update between the check and the read would report the newer install for this folder (R4-B2).
    const read = isCurrentVersionDir(home, pipelineDir) ? installedIdentity(home) : null;
    const id = read && isCurrentVersionDir(home, pipelineDir) ? read : null;
    if (id) {
      return { ok: true, version: id.stamp, base: id.base, sourceSha: id.sourceSha, complete: id.complete, modified: id.modified, missing: id.missing, extra: id.extra, ...(id.scanError.length > 0 ? { scanError: id.scanError } : {}), kind: 'installed' };
    }
    // The manifest is there but unusable (corrupt), or belongs to a newer install than this folder: nothing vouches for the files.
    const base = readText(join(pipelineDir, 'VERSION')) || 'unknown';
    return { ok: true, version: formatStamp(base, null, ['unverified']), base, sourceSha: null, complete: false, modified: [], missing: [], extra: [], kind: 'installed' };
  }
  const root = dirname(pipelineDir);
  if (!existsSync(join(root, 'VERSION'))) {
    return { ok: true, version: 'unknown', base: 'unknown', sourceSha: null, complete: true, modified: [], missing: [], extra: [], kind: 'checkout' };
  }
  const id = checkoutIdentity(root, [...buildPlan(root).files.values()].map((f) => f.abs), { scope: 'install' });
  return { ok: true, version: id.stamp, base: id.base, sourceSha: id.sourceSha, complete: true, modified: id.modified, missing: id.missing, extra: [], kind: 'checkout' };
}

export async function run(argv) {
  parseCommandArgs(argv, {}, { allowPositionals: false });
  const pipelineDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  return { exitCode: EXIT.OK, output: versionReport(pipelineDir) };
}
