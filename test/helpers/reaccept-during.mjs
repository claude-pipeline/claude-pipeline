// Run as FAKE_CODEX_DURING by a test: re-rules the first item of round 1 as an ACCEPT in the state file at argv[2], the way a ruling lands while the reviewer is still running.
import { readFileSync, writeFileSync } from 'node:fs';

const file = process.argv[2];
const s = JSON.parse(readFileSync(file, 'utf8'));
s.rounds[0].items[0].final = { ...s.rounds[0].items[0].final, decision: 'ACCEPT' };
writeFileSync(file, JSON.stringify(s, null, 2));
