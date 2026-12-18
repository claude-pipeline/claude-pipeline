// A caller process for the stdin-destroy test: runAsync with ~1 MB of input (more than a pipe holds) to a command that never reads stdin and
// survives the kill (process.kill is made a no-op here, as when the signal is refused or the child is stuck), with a short timeout.
// argv[2] = file that receives the child's pid, so the test can clean it up.
// The caller must exit on its own once the result is out; a write still pending on stdin would keep it alive for as long as the child lives.
import { writeFileSync } from 'node:fs';
import { runAsync } from '../../pipeline/lib/proc.mjs';

process.kill = () => true;
const r = await runAsync(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], {
  timeoutMs: 1000,
  input: 'x'.repeat(1024 * 1024),
  onStart: (pid) => writeFileSync(process.argv[2], String(pid)),
});
process.stdout.write(`resolved timedOut=${r.timedOut}\n`);
