// Run as FAKE_CODEX_DURING by a test: marks the first item of round 1 as fixed by the default-branch merge argv[3] in the state file at argv[2], the way `state mark-implemented --fixed-by-base-merge` lands while the reviewer is still running.
import { readFileSync, writeFileSync } from 'node:fs';

const [, , file, sha] = process.argv;
const s = JSON.parse(readFileSync(file, 'utf8'));
Object.assign(s.rounds[0].items[0], { implemented: true, implementedAfterRound: 1, implementedVia: 'base-merge', baseMergeSha: sha });
writeFileSync(file, JSON.stringify(s, null, 2));
