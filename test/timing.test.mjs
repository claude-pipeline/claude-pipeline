// The linearity helper must keep its power (a quadratic run fails) while ignoring noise (one slow sample, a tiny excess).
// The "clock" here is fake (numbers computed from the size), so these tests cannot flake themselves.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertLinear, bestOf, cpuTime, cpuTimed, measureWith } from './helpers/timing.mjs';

const fake = (cost, n) => () => cost(n);

test('assertLinear: a linear cost passes', () => {
  assert.doesNotThrow(() => assertLinear(fake((n) => n / 1000, 100_000), fake((n) => n / 1000, 200_000)));
});

test('assertLinear: a quadratic cost fails at a baseline of 50 ms (4x for double the input)', () => {
  const sq = (n) => (n * n) / 200_000_000; // 50 ms at n = 100k, 200 ms at n = 200k
  assert.throws(() => assertLinear(fake(sq, 100_000), fake(sq, 200_000), { label: 'fake' }), /fake: 50ms at n\/2 -> 200ms at n .*not linear/);
});

test('assertLinear: an exponential-looking blow-up fails too', () => {
  assert.throws(() => assertLinear(fake(() => 40, 0), fake(() => 4000, 0)), /not linear/);
});

test('assertLinear: a quadratic cost is still caught when the large run is only 3.5x slower', () => {
  assert.throws(() => assertLinear(() => 60, () => 210), /not linear/); // ratio 3.5 and 90 ms of excess
});

test('assertLinear: a slow first large sample is retried; every large sample slow still fails', () => {
  const samples = [900, 130, 120];
  assert.doesNotThrow(() => assertLinear(() => 50, () => samples.shift())); // 120/50 = 2.4
  assert.throws(() => assertLinear(() => 50, () => 900), /not linear/);
});

test('assertLinear: the baseline is the best of several runs, so one slow baseline cannot hide a quadratic', () => {
  const baselines = [500, 500, 50, 500]; // the warm-up, then three samples: the best is 50
  assert.throws(() => assertLinear(() => baselines.shift(), () => 200), /50ms at n\/2/);
});

test('assertLinear: below the timer slack (a few ms of excess) nothing is measurable, so it passes', () => {
  assert.doesNotThrow(() => assertLinear(() => 2, () => 20)); // ratio 10 but only 16 ms over linear
  assert.throws(() => assertLinear(() => 20, () => 100), /not linear/); // 60 ms over linear
});

test('assertLinear factor 4: a linear cost with a one-off 1.5x cache step (50 -> 300) passes with ratio 8', () => {
  assert.doesNotThrow(() => assertLinear(() => 50, () => 300, { factor: 4, ratio: 8 })); // 6x for 4x the input
});

test('assertLinear factor 4: a quadratic cost (50 -> 800) fails and the message says n/4', () => {
  assert.throws(() => assertLinear(() => 50, () => 800, { factor: 4, ratio: 8, label: 'fake' }), /fake: 50ms at n\/4 -> 800ms at n .*not linear/);
});

test('assertLinear factor 16: a linear cost with a 2.5x per-byte cache climb (20 -> 800) passes; a quadratic (20 -> 5120) fails and names n/16', () => {
  assert.doesNotThrow(() => assertLinear(() => 20, () => 800, { factor: 16, ratio: 64 })); // 40x for 16x the input
  assert.throws(() => assertLinear(() => 20, () => 5120, { factor: 16, ratio: 64, label: 'fake' }), /fake: 20ms at n\/16 -> 5120ms at n .*not linear/);
});

test('assertLinear: the default factor still reports n/2', () => {
  assert.throws(() => assertLinear(() => 50, () => 800), /50ms at n\/2 -> 800ms at n/);
});

test('assertLinear factor 4: the slack is measured over 4x the baseline', () => {
  assert.doesNotThrow(() => assertLinear(() => 2, () => 20, { factor: 4, ratio: 8 })); // 12 ms over linear
  assert.doesNotThrow(() => assertLinear(() => 2, () => 31, { factor: 4, ratio: 8 })); // 23 ms over linear (27 at factor 2 would fail)
  assert.throws(() => assertLinear(() => 2, () => 31), /not linear/);
  assert.throws(() => assertLinear(() => 20, () => 200, { factor: 4, ratio: 8 }), /not linear/); // ratio 10, 120 ms over linear
});

test('bestOf takes the minimum; cpuTime measures a callback in ms', () => {
  const xs = [5, 2, 9];
  assert.equal(bestOf(3, () => xs.shift()), 2);
  // #1250: burn until the CPU clock cpuTime reads has moved 20 ms, not for 30 ms of wall time: a Windows CPU clock ticks every ~15 ms
  // and a thread descheduled on a loaded runner could burn 30 wall ms yet read 0 CPU ms. The wall bound only stops a broken clock spinning forever.
  const clock = typeof process.threadCpuUsage === 'function' ? (p) => process.threadCpuUsage(p) : (p) => process.cpuUsage(p); // (the clock cpuTime reads)
  const ms = cpuTime(() => { const t0 = clock(); const stop = Date.now() + 10_000; while (Date.now() < stop) { const d = clock(t0); if (d.user + d.system >= 20_000) return; } });
  assert.ok(ms > 0, `20 ms of CPU read ${ms} ms`);
});

test("cpuTimed returns fn's value; CPU burn counts, a sleep does not (so machine load cannot trip a cap)", () => {
  assert.equal(cpuTimed(() => 42).r, 42);
  const clock = typeof process.threadCpuUsage === 'function' ? (p) => process.threadCpuUsage(p) : (p) => process.cpuUsage(p); // (the clock cpuTimed reads: stop the burn on it, not on helper-thread time it ignores)
  const burn = cpuTimed(() => { const t0 = clock(); let x = 0; for (;;) { const d = clock(t0); if (d.user + d.system >= 50_000) return x; x++; } });
  assert.ok(burn.ms >= 30, `50 ms of CPU read ${burn.ms} ms`);
  const sleep = cpuTimed(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50));
  assert.ok(sleep.ms < 25, `a 50 ms sleep read ${sleep.ms} ms of CPU`);
  assert.ok(sleep.ms < burn.ms);
});

// Fake clocks for measureWith: the process clock reports `cpuMs` of CPU for the sample, the wall clock `wallMs` of elapsed time.
const fakeClocks = (cpuMs, wallMs) => {
  const cpu = (prev) => (prev ? { user: cpuMs * 1000 - prev.user, system: 0 } : { user: 0, system: 0 });
  const walls = [100, 100 + wallMs];
  return [cpu, () => walls.shift()];
};

test("measureWith: on a process clock that also counts helper threads (CPU 2x the wall time), a sample is capped at the wall time, so Node 20 cannot read more CPU than time passed", () => {
  const [cpu, wall] = fakeClocks(40, 20);
  assert.equal(measureWith(cpu, wall, () => 7).ms, 20);
  assert.equal(measureWith(...fakeClocks(40, 20), () => 7).r, 7);
});

test("measureWith: on a loaded machine (wall 3x the CPU) the CPU time is reported, not the wall, so load still cannot trip a cap", () => {
  assert.equal(measureWith(...fakeClocks(20, 60), () => 0).ms, 20);
});

// ---- rounds: a burst of load that slows a whole round is absorbed by a fresh round; a real quadratic is slow in every round ----
// Each fake below is a script of numbers, one per call: no real timing.
const script = (xs, fallback) => () => (xs.length > 0 ? xs.shift() : fallback);

test('assertLinear rounds: a round that is slow throughout (load) is followed by a fresh, linear round, which passes', () => {
  // round 1: warm-up 50, baselines 50 x3, then 5 slow large samples; round 2: warm-up, baselines 50 x3, a linear large sample
  const smalls = script([50, 50, 50, 50, 50, 50, 50, 50], 50);
  const larges = script([900, 900, 900, 900, 900, 100], 100);
  const out = assertLinear(smalls, larges);
  assert.deepEqual(out, { lo: 50, hi: 100 });
});

test('assertLinear rounds: the baseline is re-measured in a fresh round (a baseline that was noisy-slow in round 1 does not stay)', () => {
  // round 1: baseline 50, every large sample 900 (fails); round 2: warm-up 50, then baselines of 20 and a large of 30
  const smalls = script([50, 50, 50, 50, /* round 2 */ 50, 20, 20, 20], 20);
  const larges = script([900, 900, 900, 900, 900, /* round 2 */ 30], 30);
  const out = assertLinear(smalls, larges);
  assert.equal(out.lo, 20); // round 2's own baseline, not round 1's 50
});

test('assertLinear rounds: a quadratic cost fails every round, and the message lists each round', () => {
  let calls = 0;
  const small = () => { calls++; return 50; };
  const large = () => { calls++; return 200; }; // 4x for double the input
  assert.throws(
    () => assertLinear(small, large, { label: 'fake' }),
    (e) => /fake: 50ms at n\/2 -> 200ms at n \(best of 5\): not linear in all 3 rounds/.test(e.message) && /\(lo\/hi ms per round: 50\/200, 50\/200, 50\/200\)/.test(e.message),
  );
  assert.equal(calls, 3 * (1 + 3 + 5)); // three rounds, each: warm-up + 3 baselines + 5 large samples
});

test('assertLinear rounds: the option sets the count (rounds: 1 is the old single measure; rounds: 2 stops after two)', () => {
  let rounds = 0;
  const small = () => { rounds++; return 50; };
  assert.throws(() => assertLinear(small, () => 200, { rounds: 1 }), /not linear in all 1 rounds/);
  assert.equal(rounds, 1 + 3);
  rounds = 0;
  assert.throws(() => assertLinear(small, () => 200, { rounds: 2 }), /not linear in all 2 rounds \(lo\/hi ms per round: 50\/200, 50\/200\)/);
  assert.equal(rounds, 2 * (1 + 3));
});

test('assertLinear rounds: each round keeps the ratio / factor / slack semantics (factor 4 reports n/4, a quadratic still fails)', () => {
  assert.throws(() => assertLinear(() => 50, () => 800, { factor: 4, ratio: 8, label: 'fake' }), /fake: 50ms at n\/4 -> 800ms at n .*not linear in all 3 rounds/);
});
