// Always-on preload of scripts/test.mjs (#717): `node --test --import <this file> <files>` loads this in every test-file child process.
// When CP_TEST_DEADLINE_LINES (a runner-owned path in the run's temp root) is set, the child appends { file, pid, startedAt } as it starts and
// { file, pid, endedAt } as it exits; the runner's watchdog (scripts/lib/file-watchdog.mjs) stops a file that is still running past the limit.
// Without CP_TEST_DEADLINE_LINES this does nothing.
import { appendFileSync } from 'node:fs';

const out = process.env.CP_TEST_DEADLINE_LINES;
if (out && process.argv[1]) {
  const file = process.argv[1];
  const note = (extra) => {
    try { appendFileSync(out, `${JSON.stringify({ file, pid: process.pid, ...extra })}\n`); } catch { /* the limit is best effort; never fail a test run for it */ }
  };
  note({ startedAt: Date.now() });
  process.on('exit', () => note({ endedAt: Date.now() }));
}
