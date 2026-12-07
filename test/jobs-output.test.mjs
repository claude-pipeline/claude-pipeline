// Full stdout capture and `job wait --until-done` (plan C §2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync, statSync, openSync, closeSync, constants as fsConstants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startJob, waitJob, readJob } from '../pipeline/lib/jobs.mjs';
import { STDOUT_CAP_BYTES } from '../pipeline/lib/job-output.mjs';
import { createTmpRepo } from './helpers/tmprepo.mjs';
import { floorEnv } from './helpers/floor-env.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const bin = join(here, '..', 'pipeline', 'bin', 'pipeline.mjs');
const ENV = { ...process.env, ...floorEnv() };
delete ENV.PIPELINE_ADMIN;

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cp-jobout-'));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ } });
  return dir;
}
const allow = () => ({ allow: true });
const start = (name, command, opts = {}) => startJob(name, command, { policy: allow, ...opts });
const node = (js) => `node -e "${js}"`;
const jobDirOf = (cwd, name) => join(cwd, '.review', 'jobs', name);
const FAST = { pollMs: 25 };

test('the full stdout is on disk before the job reads as done', async (t) => {
  const cwd = scratch(t);
  const started = start('out', node("process.stdout.write('A'.repeat(300000)+'END')"), { cwd });
  const r = await waitJob('out', { cwd, timeoutMs: 15_000, full: true, ...FAST });
  assert.equal(r.state, 'done');
  assert.equal(r.output.length, 300003);
  assert.ok(r.output.endsWith('END'));
  assert.equal(r.outputTruncated, false);
  // the file exists and is complete at the moment exit.json does
  const dir = started.jobDir;
  assert.equal(statSync(join(dir, 'stdout')).size, 300003);
  assert.equal(JSON.parse(readFileSync(join(dir, 'exit.json'), 'utf8')).outputBytes, 300003);
});

test('stdout alone is captured; stderr stays out of it but is in the log', async (t) => {
  const cwd = scratch(t);
  start('mix', node("console.log('to-out');console.error('to-err')"), { cwd });
  const r = await waitJob('mix', { cwd, timeoutMs: 15_000, full: true, ...FAST });
  assert.equal(r.output, 'to-out\n');
  assert.match(r.tail, /to-out/);
  assert.match(r.tail, /to-err/);
});

test('output over 4 MiB is cut at the cap and flagged outputTruncated', async (t) => {
  const cwd = scratch(t);
  start('big', node("const c='x'.repeat(65536);for(let i=0;i<80;i++)process.stdout.write(c)"), { cwd });
  const r = await waitJob('big', { cwd, timeoutMs: 30_000, full: true, ...FAST });
  assert.equal(r.state, 'done');
  assert.equal(r.outputTruncated, true);
  assert.equal(r.output.length, STDOUT_CAP_BYTES);
  assert.equal(statSync(join(jobDirOf(cwd, 'big'), 'stdout')).size, STDOUT_CAP_BYTES);
});

test('without full the snapshot carries no output; a running job has none', async (t) => {
  const cwd = scratch(t);
  start('plain', node("console.log('hi')"), { cwd });
  const r = await waitJob('plain', { cwd, timeoutMs: 15_000, ...FAST });
  assert.equal('output' in r, false);
  start('run', node('setTimeout(()=>{},1500)'), { cwd });
  const running = readJob('run', { cwd, full: true });
  assert.equal(running.state, 'running');
  assert.equal('output' in running, false);
  await waitJob('run', { cwd, timeoutMs: 15_000, ...FAST });
});

test('a job started by an older runner (no stdout file, no outputBytes) reads with output null', (t) => {
  const cwd = scratch(t);
  const dir = jobDirOf(cwd, 'old');
  spawnSync('mkdir', ['-p', dir]);
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ name: 'old', command: 'x', cwd, tag: 't', runId: 'r1', startedAt: new Date(Date.now() - 5000).toISOString(), runnerPid: 2 ** 22 }));
  writeFileSync(join(dir, 'exit.json'), JSON.stringify({ code: 0, signal: null, finishedAt: new Date().toISOString() }));
  writeFileSync(join(dir, 'log'), 'legacy\n');
  const r = readJob('old', { cwd, full: true });
  assert.equal(r.state, 'done');
  assert.equal(r.output, null);
  assert.equal(r.outputTruncated, false);
  assert.match(r.tail, /legacy/);
});

test('a command that exits while a grandchild still holds stdout open does not hang the job', { skip: process.platform === 'win32' }, async (t) => {
  const cwd = scratch(t);
  start('gc', "sh -c 'echo first; (sleep 8 &) ; exit 0'", { cwd });
  const t0 = Date.now();
  const r = await waitJob('gc', { cwd, timeoutMs: 15_000, full: true, ...FAST });
  assert.equal(r.state, 'done');
  assert.equal(r.output, 'first\n');
  assert.ok(Date.now() - t0 < 7000);
});

test('a process the command leaves logging past the drain deadline keeps logging; the capture is flagged drainTimedOut, not outputTruncated', { skip: process.platform === 'win32' }, async (t) => {
  const cwd = scratch(t);
  const pidFile = join(cwd, 'loop.pid');
  // (not t.after: the hooks run in the order they were registered, so scratch()'s would remove loop.pid first and the loop would run on, forking a sleep a second, until the suite ends)
  const killLoop = () => { try { process.kill(Number(readFileSync(pidFile, 'utf8').trim()), 'SIGKILL'); } catch { /* already gone */ } };
  try {
    start('tick', `sh -c 'echo ready; (while :; do echo tick; sleep 1; done) & echo $! > ${pidFile}; exit 0'`, { cwd });
    const r = await waitJob('tick', { cwd, timeoutMs: 20_000, full: true, ...FAST });
    assert.equal(r.state, 'done');
    assert.match(r.output, /^ready\n/);
    assert.equal(r.outputTruncated, false);
    assert.equal(r.drainTimedOut, true);
    const exit = JSON.parse(readFileSync(join(jobDirOf(cwd, 'tick'), 'exit.json'), 'utf8'));
    assert.equal(exit.drainTimedOut, true);
    assert.equal(exit.outputTruncated, false);
    const ticks = () => (readFileSync(join(jobDirOf(cwd, 'tick'), 'log'), 'utf8').match(/tick/g) ?? []).length;
    const before = ticks();
    await new Promise((resolve) => setTimeout(resolve, 2600));
    assert.ok(ticks() > before, 'the leftover process must still be logging after the job read done');
    process.kill(Number(readFileSync(pidFile, 'utf8').trim()), 0); // not killed by SIGPIPE
  } finally { killLoop(); }
});

test('a normal job carries no drainTimedOut marker', async (t) => {
  const cwd = scratch(t);
  start('plain2', node("console.log('x')"), { cwd });
  const r = await waitJob('plain2', { cwd, timeoutMs: 15_000, full: true, ...FAST });
  assert.equal('drainTimedOut' in r, false);
});

test('after a normal job reads done its runner process is gone within ~1 s (the drain grace timer does not hold it for 3 s)', { skip: process.platform === 'win32' }, async (t) => {
  const cwd = scratch(t);
  const started = start('prompt', node("console.log('x')"), { cwd });
  const r = await waitJob('prompt', { cwd, timeoutMs: 15_000, full: true, ...FAST });
  assert.equal(r.state, 'done');
  const { runnerPid } = JSON.parse(readFileSync(join(started.jobDir, 'meta.json'), 'utf8'));
  assert.ok(Number.isInteger(runnerPid) && runnerPid > 0, 'meta.json records the runner pid');
  const alive = () => { try { process.kill(runnerPid, 0); return true; } catch { return false; } };
  const t0 = Date.now();
  while (alive() && Date.now() - t0 < 1000) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(alive(), false, 'the runner must exit once exit.json is written, not after the 3 s drain grace');
});

function cliSync(cwd, args) {
  const r = spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8', env: ENV });
  let json = null;
  try { json = r.stdout ? JSON.parse(r.stdout) : null; } catch { /* leave null */ }
  return { code: r.status, json, stdout: r.stdout, stderr: r.stderr };
}
function repoWith() {
  const repo = createTmpRepo();
  repo.write('README.md', 'x\n');
  repo.commit('base');
  return repo;
}

test('job read --full returns the whole stdout; job wait --full too', (t) => {
  const repo = repoWith();
  t.after(() => repo.cleanup());
  assert.equal(cliSync(repo.dir, ['job', 'start', 'f', '--', 'node', '-e', 'console.log(JSON.stringify({a:1}))']).code, 0);
  const w = cliSync(repo.dir, ['job', 'wait', 'f', '--timeout', '30', '--full']);
  assert.equal(w.code, 0, w.stdout + w.stderr);
  assert.equal(w.json.output, '{"a":1}\n');
  const r = cliSync(repo.dir, ['job', 'read', 'f', '--full']);
  assert.equal(r.json.output, '{"a":1}\n');
  assert.equal(r.json.outputTruncated, false);
  assert.equal('output' in cliSync(repo.dir, ['job', 'read', 'f']).json, false);
});

test('job wait --until-done waits past the foreground cap value and returns done; --max-minutes ends it with running (exit 0)', (t) => {
  const repo = repoWith();
  t.after(() => repo.cleanup());
  assert.equal(cliSync(repo.dir, ['job', 'start', 'slow', '--', 'node', '-e', 'setTimeout(()=>{},1500)']).code, 0);
  const done = cliSync(repo.dir, ['job', 'wait', 'slow', '--until-done', '--max-minutes', '1']);
  assert.equal(done.code, 0, done.stdout + done.stderr);
  assert.equal(done.json.state, 'done');
  assert.equal(done.json.exitCode, 0);
  // default max-minutes is accepted too
  assert.equal(cliSync(repo.dir, ['job', 'start', 'slow2', '--', 'node', '-e', '0']).code, 0);
  assert.equal(cliSync(repo.dir, ['job', 'wait', 'slow2', '--until-done']).json.state, 'done');
});

// #487: the merge job prints one `pipeline-event` line at a merge queue's first removal and keeps running; a session waiting on it must hear that at once.
// A job that prints the event `afterMs` after it starts (stamped then, like the merge job) and ends `endMs` after it starts.
const eventJob = (afterMs, endMs) => `const e={pr:12,reason:'failed_checks',failing:['ci: failure']};setTimeout(()=>console.error('pipeline-event '+new Date().toISOString()+' queue-removed-once '+JSON.stringify(e)),${afterMs});setTimeout(()=>{},${endMs})`;

test('wait --until-done wakes on a pipeline-event printed during the wait (job still running); the next wait does not wake on that same event; a plain wait ignores events', async (t) => {
  const cwd = scratch(t);
  start('ev', node(eventJob(500, 3500)), { cwd });
  const woke = await waitJob('ev', { cwd, timeoutMs: 15_000, wakeOnEvent: true, ...FAST });
  assert.equal(woke.state, 'running', 'the job keeps running');
  assert.equal(woke.event.name, 'queue-removed-once');
  assert.equal(Number.isNaN(Date.parse(woke.event.time)), false);
  assert.deepEqual(woke.event.data, { pr: 12, reason: 'failed_checks', failing: ['ci: failure'] });
  // a wait that begins after the event runs to the end of the job instead of waking again on it
  const next = await waitJob('ev', { cwd, timeoutMs: 15_000, wakeOnEvent: true, ...FAST });
  assert.equal(next.state, 'done');
  assert.equal('event' in next, false);
  // without --until-done nothing wakes: the whole wait runs to done even though the event is printed 300 ms in
  start('ev2', node(eventJob(300, 1500)), { cwd });
  const plain = await waitJob('ev2', { cwd, timeoutMs: 15_000, ...FAST });
  assert.equal(plain.state, 'done');
});

// A log line still being written (no newline yet) is no event: waking on "pipeline-event <time> <name>" with its JSON missing would return data null, and the cursor would
// then pass the finished line.
const fragmentJob = `const t=new Date().toISOString();setTimeout(()=>process.stderr.write('pipeline-event '+t+' queue-removed-once '),500);setTimeout(()=>process.stderr.write(JSON.stringify({pr:12})+'\\n'),2500);setTimeout(()=>{},4500)`;

test('wait --until-done does not wake on an unterminated pipeline-event fragment; it wakes once the line is complete', async (t) => {
  const cwd = scratch(t);
  start('frag', node(fragmentJob), { cwd });
  const t0 = Date.now();
  const woke = await waitJob('frag', { cwd, timeoutMs: 15_000, wakeOnEvent: true, ...FAST });
  assert.equal(woke.state, 'running');
  assert.deepEqual(woke.event.data, { pr: 12 }, 'the event carries its JSON');
  assert.ok(Date.now() - t0 >= 2000, 'not woken by the fragment written at 500 ms');
});

// R2-F1: the relaunched merge job prints its event within seconds of `job start`, usually BEFORE the session's wait process exists; a wait must still hear it, once.
// A wait that returns an event leaves a per-run cursor; the next run of the job starts fresh. A far-future stamp must not hide a later event.
const FUTURE_JOB = `const L=(n,t)=>console.error('pipeline-event '+t+' '+n+' {}');L('first','2999-01-01T00:00:00.000Z');setTimeout(()=>L('second',new Date().toISOString()),1500);setTimeout(()=>{},4000)`;
test('an event printed before the wait begins wakes it at once; a second wait does not get it again; a new run starts fresh', async (t) => {
  const cwd = scratch(t);
  start('pre', node(eventJob(0, 6000)), { cwd });
  await new Promise((r) => setTimeout(r, 1500)); // the event is in the log before any wait exists
  const t0 = Date.now();
  const woke = await waitJob('pre', { cwd, timeoutMs: 15_000, wakeOnEvent: true, ...FAST });
  assert.equal(woke.state, 'running');
  assert.equal(woke.event?.name, 'queue-removed-once');
  assert.ok(Date.now() - t0 < 1000, 'answered at once, not at the end of the job');
  const again = await waitJob('pre', { cwd, timeoutMs: 15_000, wakeOnEvent: true, ...FAST });
  assert.equal(again.state, 'done', 'the same event does not wake a second wait');
  // a new run of the same job name clears the cursor: its event wakes its wait
  start('pre', node(eventJob(0, 6000)), { cwd });
  await new Promise((r) => setTimeout(r, 1500));
  const fresh = await waitJob('pre', { cwd, timeoutMs: 15_000, wakeOnEvent: true, ...FAST });
  assert.equal(fresh.state, 'running');
  assert.equal(fresh.event?.name, 'queue-removed-once');
});

test('a plain wait never moves the event cursor; events are answered one per wait in log order, a far-future stamp hides nothing', async (t) => {
  const cwd = scratch(t);
  start('cur', node(FUTURE_JOB), { cwd });
  await new Promise((r) => setTimeout(r, 1000));
  const plain = await waitJob('cur', { cwd, timeoutMs: 100, ...FAST });
  assert.equal(plain.state, 'running');
  const one = await waitJob('cur', { cwd, timeoutMs: 15_000, wakeOnEvent: true, ...FAST });
  assert.equal(one.event?.name, 'first', 'the plain wait left it for this one');
  const two = await waitJob('cur', { cwd, timeoutMs: 15_000, wakeOnEvent: true, ...FAST });
  assert.equal(two.state, 'running');
  assert.equal(two.event?.name, 'second', 'a stamp in the year 2999 on the first did not hide the next');
});

// R3-B2: a waiter that stalled after its run check can write its run's cursor into the directory of the run that replaced it; the new run's first event must still wake its wait.
test('an event cursor left by another run (or one with no runId) does not hide the new run\'s first event', async (t) => {
  const cwd = scratch(t);
  const started = start('stale', node(eventJob(0, 6000)), { cwd });
  await new Promise((r) => setTimeout(r, 1500));
  writeFileSync(join(started.jobDir, 'event-cursor.json'), JSON.stringify({ end: 1_000_000, runId: 'an-earlier-run' }));
  const woke = await waitJob('stale', { cwd, timeoutMs: 15_000, wakeOnEvent: true, ...FAST });
  assert.equal(woke.event?.name, 'queue-removed-once');
  writeFileSync(join(started.jobDir, 'event-cursor.json'), JSON.stringify({ end: 1_000_000 }));
  const legacy = await waitJob('stale', { cwd, timeoutMs: 15_000, wakeOnEvent: true, ...FAST });
  assert.equal(legacy.event?.name, 'queue-removed-once', 'a cursor with no runId is absent');
});

// R4-B1: a job whose meta.json has no runId (an older runner) reads as runId null; its cursor must still move past the event it answered.
test('a job whose meta.json has no runId answers its first event, then its second, not the first twice', async (t) => {
  const cwd = scratch(t);
  const started = start('norunid', node(`const L=(n)=>console.error('pipeline-event '+new Date().toISOString()+' '+n+' {}');L('first');setTimeout(()=>L('second'),2500);setTimeout(()=>{},6000)`), { cwd });
  await new Promise((r) => setTimeout(r, 700));
  const metaFile = join(started.jobDir, 'meta.json');
  const { runId, ...noRunId } = JSON.parse(readFileSync(metaFile, 'utf8'));
  writeFileSync(metaFile, JSON.stringify(noRunId));
  const one = await waitJob('norunid', { cwd, timeoutMs: 15_000, wakeOnEvent: true, ...FAST });
  assert.equal(one.event?.name, 'first');
  const two = await waitJob('norunid', { cwd, timeoutMs: 15_000, wakeOnEvent: true, ...FAST });
  assert.equal(two.state, 'running');
  assert.equal(two.event?.name, 'second');
});

// R2-B2: JSON.stringify leaves U+2028 / U+2029 raw in a payload (a failed check's name); a line split on LF only is still one event.
test('an event whose JSON holds U+2028 / U+2029 wakes the wait', async (t) => {
  const cwd = scratch(t);
  const js = "console.error('pipeline-event '+new Date().toISOString()+' queue-removed-once '+JSON.stringify({failing:['a\\u2028b\\u2029c']}));setTimeout(()=>{},3000)";
  start('sep', node(js), { cwd });
  const woke = await waitJob('sep', { cwd, timeoutMs: 15_000, wakeOnEvent: true, ...FAST });
  assert.equal(woke.state, 'running');
  assert.deepEqual(woke.event?.data, { failing: ['a\u2028b\u2029c'] });
});

test('job wait --until-done (the CLI) returns running + event, exit 0, and the job is still running; --timeout does not', (t) => {
  const repo = repoWith();
  // the job is still running at the end: wait it out, Windows will not remove a directory that is a live process's cwd
  t.after(() => { cliSync(repo.dir, ['job', 'wait', 'ev', '--until-done']); repo.cleanup(); });
  repo.write('ev.mjs', `${eventJob(2500, 9000)}\n`); // (a script file: the command guard reads the arrow in -e text as a redirect)
  const st = cliSync(repo.dir, ['job', 'start', 'ev', '--', 'node', 'ev.mjs']);
  assert.equal(st.code, 0, st.stdout + st.stderr);
  const r = cliSync(repo.dir, ['job', 'wait', 'ev', '--until-done']);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.json.state, 'running');
  assert.equal(r.json.event.name, 'queue-removed-once');
  assert.equal(r.json.event.data.pr, 12);
  assert.equal(cliSync(repo.dir, ['job', 'read', 'ev']).json.state, 'running');
  assert.equal(cliSync(repo.dir, ['job', 'wait', 'ev', '--timeout', '1']).json.event, undefined);
});

test('job wait --until-done: limits are validated; --max-minutes alone and --timeout together are usage errors', (t) => {
  const repo = repoWith();
  t.after(() => repo.cleanup());
  for (const args of [
    ['job', 'wait', 'x', '--until-done', '--max-minutes', '121'],
    ['job', 'wait', 'x', '--until-done', '--max-minutes', '0'],
    ['job', 'wait', 'x', '--max-minutes', '5'],
    ['job', 'wait', 'x', '--until-done', '--timeout', '5'],
  ]) {
    const r = cliSync(repo.dir, args);
    assert.equal(r.code, 2, args.join(' '));
    assert.equal(r.json.error, 'usage');
  }
});

test('foreground cap unchanged: --timeout above 570 is still a usage error, 570 is accepted', (t) => {
  const repo = repoWith();
  t.after(() => repo.cleanup());
  assert.equal(cliSync(repo.dir, ['job', 'wait', 'x', '--timeout', '571']).code, 2);
  const missing = cliSync(repo.dir, ['job', 'wait', 'x', '--timeout', '570']);
  assert.equal(missing.json.error, 'not-found'); // passed validation, then no such job
});

test('killing a waiting `job wait --until-done` leaves the job intact; a rerun adopts it', { skip: process.platform === 'win32' }, async (t) => {
  const repo = repoWith();
  t.after(() => repo.cleanup());
  const started = cliSync(repo.dir, ['job', 'start', 'k', '--', 'node', '-e', 'setTimeout(function(){console.log(1)},3000)']);
  assert.equal(started.code, 0);
  const waiter = spawn(process.execPath, [bin, 'job', 'wait', 'k', '--until-done', '--run-id', started.json.runId], { cwd: repo.dir, env: ENV, stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 400));
  waiter.kill('SIGKILL');
  await new Promise((r) => waiter.on('exit', r));
  const mid = cliSync(repo.dir, ['job', 'read', 'k', '--run-id', started.json.runId]);
  assert.equal(mid.json.state, 'running');
  const again = cliSync(repo.dir, ['job', 'wait', 'k', '--until-done', '--full', '--run-id', started.json.runId]);
  assert.equal(again.json.state, 'done');
  assert.equal(again.json.output, '1\n');
  assert.ok(existsSync(join(repo.dir, '.review', 'jobs', 'k', 'stdout')));
});

// R16-B1: a finished run's directory may be cleared and refilled by a new run between snapshot's meta read and its output read.
// Deterministic race: stdout is a FIFO, so the reader child blocks inside the output read (after the run-id check) until this process opens the write end;
// we then swap meta.json to run B and delete exit.json (what startJob does) before releasing the writer.
async function raceReadFull(t, extraArgs, runIdOfA = 'run-A') {
  const cwd = scratch(t);
  const dir = jobDirOf(cwd, 'race');
  spawnSync('mkdir', ['-p', dir]);
  const meta = (runId) => JSON.stringify({ name: 'race', command: 'x', cwd, tag: 't', runId, startedAt: new Date(Date.now() - 5000).toISOString(), runnerPid: 2 ** 22 });
  writeFileSync(join(dir, 'meta.json'), meta(runIdOfA));
  writeFileSync(join(dir, 'exit.json'), JSON.stringify({ code: 0, signal: null, finishedAt: new Date().toISOString(), outputBytes: 8, outputTruncated: false }));
  writeFileSync(join(dir, 'log'), 'A log\n');
  assert.equal(spawnSync('mkfifo', [join(dir, 'stdout')]).status, 0);
  const jobsUrl = new URL('../pipeline/lib/jobs.mjs', import.meta.url).href;
  const script = `import(${JSON.stringify(jobsUrl)}).then(m=>{process.stdout.write(JSON.stringify(m.readJob('race',{cwd:${JSON.stringify(cwd)},full:true${extraArgs}})))})`;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const closed = new Promise((resolve) => child.on('close', resolve));
  const { open } = await import('node:fs/promises');
  // Resolves only once the child is reading the capture; a child that exits first never will, so the open is raced against its close.
  const fifo = join(dir, 'stdout');
  const opening = open(fifo, 'w');
  const writer = await Promise.race([opening, closed.then(() => null)]);
  if (writer === null) {
    // Frees the blocked open (and its libuv thread). The reader is held until the open settles: closing it at once could leave a worker that has not entered open() yet blocked for good.
    const reader = openSync(fifo, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    await opening.then((h) => h.close(), () => {});
    closeSync(reader);
    assert.fail(`the reader child exited before it opened the capture: ${out}`);
  }
  writeFileSync(join(dir, 'meta.json'), meta('run-B'));
  rmSync(join(dir, 'exit.json'));
  await writer.write('B output');
  await writer.close();
  await closed;
  return JSON.parse(out);
}

test('--run-id A read: a run B that replaces the directory during the output read answers replaced, never A identity + B stdout', { skip: process.platform === 'win32', timeout: 60_000 }, async (t) => {
  const r = await raceReadFull(t, ',expectRunId:"run-A"');
  assert.equal(r.state, 'replaced');
  assert.equal('output' in r, false);
});

test('no run id: a run B that replaces the directory during the output read is re-read as run B, never A identity + B stdout', { skip: process.platform === 'win32', timeout: 60_000 }, async (t) => {
  const r = await raceReadFull(t, '');
  assert.notEqual(r.runId, 'run-A');
  assert.equal('output' in r, false);
  assert.notEqual(r.state, 'done');
});
