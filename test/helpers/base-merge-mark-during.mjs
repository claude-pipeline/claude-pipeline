// Run as FAKE_CODEX_DURING by a test: marks the first item of round 1 as fixed by the base-branch merge argv[3] in the state file at argv[2] (what `state mark-implemented --fixed-by-base-merge` writes), the way a mark lands while the reviewer is still running.
import { readFileSync, writeFileSync } from 'node:fs';

const [file, merge] = process.argv.slice(2);
const s = JSON.parse(readFileSync(file, 'utf8'));
Object.assign(s.rounds[0].items[0], { implemented: true, implementedAfterRound: 1, implementedVia: 'base-merge', baseMergeSha: merge });
writeFileSync(file, JSON.stringify(s, null, 2));
