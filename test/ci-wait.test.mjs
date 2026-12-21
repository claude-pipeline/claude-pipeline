// `pipeline ci-wait` state machine (lib/ci-wait.mjs), replayed against a simulated clock: nothing sleeps and nothing calls
// GitHub. The fixtures in test/fixtures/ci-wait/ are CAPTURED shapes from ianjamila/eaglewatch (check runs, statuses, a real
// same-suite re-run, branch protection, the PR 1631 draft-era race), trimmed and with URLs scrubbed. The ruleset sample at
// the bottom is synthetic: EW has no ruleset, so its shape is GitHub's documented one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KNOWN_APP_BOTS, MAX_READ_FAILURES, waitForCi } from '../pipeline/lib/ci-wait.mjs';
import { readClassicRequired, requiredFromRules } from '../pipeline/lib/protection.mjs';
import { REVIEW_COMPLETE_MARKER } from '../pipeline/lib/review-marker.mjs';

const fxDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'ci-wait');
const fx = (name) => JSON.parse(readFileSync(join(fxDir, name), 'utf8'));

const HEAD = 'a'.repeat(40);
const PR = { head: HEAD, isDraft: false, createdAt: '2026-01-01T00:00:00Z', base: 'main' };

// A world is described by values or by functions of the simulated seconds since the command started.
const at = (v, t, n) => (typeof v === 'function' ? v(t, n) : v);

function sim(world, options = {}) {
  let t = 0;
  const calls = [];
  const reads = { classic: [], rules: [], statuses: 0, checkRuns: 0, headRuns: [], markers: 0, runs: [], mergeable: 0, labels: 0, advisory: [], definitions: [], forks: [] }; // the base each policy read asked for
  const readers = {
    pr: async () => at(world.pr ?? PR, t / 1000),
    classic: async (base) => {
      reads.classic.push(base);
      return at(world.classic, t / 1000);
    },
    rules: async (base) => {
      reads.rules.push(base);
      return at(world.rules ?? [], t / 1000);
    },
    checkRuns: async () => {
      reads.checkRuns += 1;
      return at(world.checkRuns ?? [], t / 1000, reads.checkRuns);
    },
    statuses: async () => {
      reads.statuses += 1;
      return at(world.statuses ?? [], t / 1000, reads.statuses);
    },
    headRuns: async (head) => {
      reads.headRuns.push(head);
      return at(world.headRuns ?? [], t / 1000);
    },
    ...(world.workflowDefinition === undefined ? {} : {
      workflowDefinition: async (path, ref) => {
        reads.definitions.push([path, ref]);
        const v = world.workflowDefinition;
        return typeof v === 'function' ? v(t / 1000, path, ref) : v;
      },
    }),
    ...(world.forkPoint === undefined ? {} : {
      workflowForkPoint: async (path, head, base) => {
        reads.forks.push([path, head, base]);
        const v = world.forkPoint;
        return typeof v === 'function' ? v(t / 1000, path, head, base) : v;
      },
    }),
    timeline: async () => at(world.timeline ?? [], t / 1000),
    ...(world.reviewMarkers === undefined ? {} : {
      reviewMarkers: async () => {
        reads.markers += 1;
        return at(world.reviewMarkers, t / 1000, reads.markers);
      },
    }),
    ...(world.workflowRun === undefined ? {} : {
      workflowRun: async (id) => {
        reads.runs.push(id);
        return at(world.workflowRun, t / 1000, id);
      },
    }),
    ...(world.mergeable === undefined ? {} : {
      mergeable: async () => {
        reads.mergeable += 1;
        return at(world.mergeable, t / 1000, reads.mergeable);
      },
    }),
    ...(world.labels === undefined ? {} : {
      labels: async () => {
        reads.labels += 1;
        return at(world.labels, t / 1000, reads.labels);
      },
    }),
    ...(world.advisory === undefined ? {} : { advisoryChecks: async (base) => { reads.advisory.push(base); return at(world.advisory, t / 1000); } }),
    suiteRuns: async (id) => {
      calls.push(id);
      return at(world.suiteRuns ?? (() => () => []), t / 1000)(id);
    },
  };
  const clock = { now: () => t, sleep: async (ms) => { t += ms; } };
  const progress = [];
  const opts = { appearTimeoutMs: 300_000, timeoutMs: 3_600_000, intervalMs: 15_000, waitAll: false, configChecks: [], ...options };
  return {
    run: () => waitForCi({ readers, options: opts, clock, onProgress: (l) => progress.push(l) }),
    elapsed: () => t,
    progress,
    suiteCalls: calls,
    reads,
  };
}

const present = (...rows) => ({ kind: 'present', rows: rows.map((r) => (typeof r === 'string' ? { context: r, appId: null } : r)) });
const pin = (context, appId) => ({ context, appId });
const ACTIONS = 15368;
let seq = 1000;
const cr = (name, conclusion, over = {}) => ({
  id: ++seq, name, status: conclusion === null ? 'in_progress' : 'completed', conclusion, app: { id: ACTIONS }, check_suite: { id: 1 }, html_url: `https://github.example/runs/${seq}`, ...over,
});
const st = (context, state, login = 'github-actions[bot]', over = {}) => ({ id: ++seq, context, state, creator: { login }, created_at: '2026-01-01T00:00:00Z', ...over });

// ---- the Phase 6 race, on the captured PR 1631 shapes -------------------------------------------

// EW main's real protection. On the real PR 1631 the `Cross-model review` status was a draft-era FAILURE (08:38:49) until the
// ready run re-posted it as a success (08:42:55): that failure must not end the wait either.
function raceClassic() {
  return readClassicRequired({ protection: () => ({ status: 200, json: fx('protection-main.json') }) }, 'main');
}

test('the Phase 6 race: a draft-era SKIPPED Typecheck + Vitest keeps the wait open until the ready run passes', async () => {
  const readyAt = Date.parse('2026-11-04T08:42:27Z');
  const runs = fx('check-runs-race.json');
  const typecheck = 126485522095;
  const statuses = fx('statuses-race.json');
  const world = {
    pr: { head: '5fab86f7900856ea23faf1fb88e68ebdd603bd02', isDraft: false, createdAt: '2026-11-04T08:32:39Z', base: 'main' },
    classic: raceClassic(),
    timeline: fx('timeline-race.json'),
    suiteRuns: () => (id) => fx('workflow-runs-by-suite.json')[id] ?? [],
    checkRuns: (t) => {
      if (t < 30) return runs.filter((r) => Date.parse(r.started_at) < readyAt); // only the draft-era runs exist
      return runs.map((r) => (r.id === typecheck && t < 60 ? { ...r, status: 'in_progress', conclusion: null, completed_at: null } : r));
    },
    statuses: (t) => {
      if (t < 30) return statuses.filter((s) => Date.parse(s.created_at) <= readyAt);
      if (t < 45) return statuses.filter((s) => Date.parse(s.created_at) < Date.parse('2026-11-04T08:42:40Z')); // guards re-posted as pending
      return statuses;
    },
  };
  const s = sim(world);
  const r = await s.run();
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.equal(r.output.verdict, 'passed');
  assert.equal(s.elapsed(), 60_000, 'not before the ready-era Typecheck + Vitest run passed (poll 5), not at poll 1 on the skip');
  assert.equal(r.output.readyAt, '2026-11-04T08:42:27Z');
  assert.deepEqual(r.output.requiredSource, { classic: 'present', rules: 'absent' });
  const states = Object.fromEntries(r.output.checks.map((c) => [c.name, c.state]));
  assert.deepEqual(states, { 'Typecheck + Vitest': 'pass', 'Static guards': 'pass', Vercel: 'pass', 'Test integrity': 'pass', 'Hard-stop scan': 'pass', 'Cross-model review': 'pass' });
  assert.ok(s.progress.some((l) => /Cross-model review=stale-fail/.test(l)), 'the draft-era failure was waited on, not reported');
  assert.ok(s.progress.some((l) => /Typecheck \+ Vitest=stale-skip/.test(l)), s.progress.join(' | '));
  // the draft-era skip was judged by its workflow run, once (cached per suite)
  assert.deepEqual(s.suiteCalls, [113268557037]);
});

// ---- a needs:-gated aggregate appears late by design: ready-era runs still going keep the wait open (#159) ------------------

// A world where the required aggregate `Typecheck + Vitest` has only a draft-era skip until `appearAt` seconds, while a shard job
// of the ready-event workflow run (suite 7, created after the ready event) is in_progress until `shardDoneAt`.
function lateAggregate({ appearAt, shardDoneAt = appearAt, shardSuiteCreated = '2026-01-01T12:00:05Z', skipOnly = true } = {}) {
  const aggregate = cr('Typecheck + Vitest', 'success', { check_suite: { id: 7 } });
  return {
    classic: present('Typecheck + Vitest'),
    timeline: readyTimeline,
    checkRuns: (t) => [
      ...(skipOnly ? [cr('Typecheck + Vitest', 'skipped', { id: 1, check_suite: { id: 3 } })] : []),
      cr('Typecheck + Vitest (shard 1/2)', t < shardDoneAt ? null : 'success', { id: 5, check_suite: { id: 7 } }),
      ...(t >= appearAt ? [aggregate] : []),
    ],
    suiteRuns: () => (id) => [{ created_at: id === 7 ? shardSuiteCreated : '2026-01-01T11:00:00Z' }],
  };
}

test('a stale-skipped aggregate keeps waiting past the appear window while a ready-era run is in progress, then passes when it appears', async () => {
  const s = sim(lateAggregate({ appearAt: 600 }));
  const r = await s.run();
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.equal(r.output.verdict, 'passed');
  assert.equal(s.elapsed(), 600_000, 'not at the 300s appear deadline');
  assert.equal(r.output.heldBy.kind, 'check-run');
  assert.equal(r.output.heldBy.name, 'Typecheck + Vitest (shard 1/2)');
  assert.equal(r.output.heldBy.status, 'in_progress');
  assert.ok(s.progress.some((l) => /still running/.test(l) && /shard 1\/2/.test(l)), s.progress.join(' | '));
});

test('the same wait on a MISSING aggregate (no draft-era skip either) is held by an in-progress ready-era workflow run', async () => {
  const aggregate = cr('Typecheck + Vitest', 'success', { check_suite: { id: 7 } });
  // only the workflow run is visible (no check run of it yet): it is read from the head's workflow runs
  const s = sim({
    classic: present('Typecheck + Vitest'), timeline: readyTimeline,
    checkRuns: (t) => (t >= 705 ? [aggregate] : []),
    headRuns: (t) => (t < 705 ? [{ id: 55, name: 'CI', status: 'queued', created_at: '2026-01-01T12:00:05Z', html_url: 'https://github.example/actions/55' }] : []),
  });
  const r = await s.run();
  assert.equal(r.output.verdict, 'passed', JSON.stringify(r.output));
  assert.equal(s.elapsed(), 705_000);
  assert.deepEqual(r.output.heldBy, { kind: 'workflow-run', id: 55, name: 'CI', status: 'queued', createdAt: '2026-01-01T12:00:05Z', url: 'https://github.example/actions/55', predatesReady: false });
});

test('with nothing ready-era running, the appear deadline ends the wait with the old verdicts (stale-skipped / missing)', async () => {
  const skip = sim(lateAggregate({ appearAt: 99999, shardDoneAt: 0 }));
  const a = await skip.run();
  assert.equal(a.output.verdict, 'stale-skipped');
  assert.equal(skip.elapsed(), 300_000);
  assert.equal(a.output.heldBy, undefined);
  const missing = sim({ classic: present('ci'), timeline: readyTimeline, headRuns: [{ id: 9, name: 'Other', status: 'completed', created_at: '2026-01-01T12:00:05Z' }] });
  const b = await missing.run();
  assert.equal(b.output.verdict, 'missing');
  assert.equal(missing.elapsed(), 300_000);
});

test('an in-progress run created BEFORE the ready event does not hold a stale-skip, but does hold a MISSING identity (timeout, not missing)', async () => {
  const draftEra = sim(lateAggregate({ appearAt: 99999, shardSuiteCreated: '2026-01-01T11:30:00Z' }));
  const a = await draftEra.run();
  assert.equal(a.output.verdict, 'stale-skipped');
  assert.equal(draftEra.elapsed(), 300_000);
  // spec change (2026-11-09 plan B), not a loosening: a MISSING identity is now held by a pre-ready run that could produce it (the stale-skip half above is unchanged)
  const wf = sim({ classic: present('ci'), timeline: readyTimeline, headRuns: [{ id: 9, name: 'Old', status: 'in_progress', created_at: '2026-01-01T11:59:59Z' }] }, { timeoutMs: 900_000 });
  const b = await wf.run();
  assert.equal(b.output.verdict, 'timeout');
  assert.equal(wf.elapsed(), 900_000);
  assert.equal(b.output.heldBy.predatesReady, true);
});

test('an in-progress ready-era run only extends the wait up to the overall --timeout (verdict `timeout`, heldBy reported)', async () => {
  const s = sim(lateAggregate({ appearAt: 99999, shardDoneAt: 99999 }), { timeoutMs: 900_000 });
  const r = await s.run();
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.verdict, 'timeout');
  assert.equal(s.elapsed(), 900_000);
  assert.equal(r.output.heldBy.name, 'Typecheck + Vitest (shard 1/2)');
});

test('a draft-era failure also keeps waiting while a ready-era run is in progress', async () => {
  const s = sim({
    classic: present(pin('Cross-model review', ACTIONS)), timeline: readyTimeline,
    checkRuns: (t) => [cr('Playwright', t < 500 ? null : 'success', { check_suite: { id: 7 } })],
    suiteRuns: () => () => [{ created_at: '2026-01-01T12:00:05Z' }],
    statuses: (t) => [st('Cross-model review', 'failure', 'github-actions[bot]', { id: 1, created_at: '2026-01-01T11:00:00Z' }), ...(t >= 405 ? [st('Cross-model review', 'success', 'github-actions[bot]', { id: 2, created_at: '2026-01-01T12:06:40Z' })] : [])],
  });
  const r = await s.run();
  assert.equal(r.output.verdict, 'passed', JSON.stringify(r.output));
  assert.equal(s.elapsed(), 510_000); // #743: the non-required Playwright run (finishes at 500s) is waited for too, to the next poll
  assert.deepEqual(r.output.others, []);
});

// ---- a MISSING identity is held open by a run that started BEFORE ready (PR #196, 2026-11-09 plan B) ---------------------------
// The draft-era push already ran the tests; `gh pr ready` came 4 min later; the needs:-gated aggregate `test (windows)` appeared 22
// min after that. Only a missing identity relaxes the ready-era rule (a stale-skip / stale-fail needs a ready-era holder).

const PRE = '2026-01-01T11:00:00Z'; // before READY (12:00:00Z)
const HOLDER_SOURCES = ['check run', 'workflow run'];
// An unfinished pre-ready run of the head, seen as a check run (suite 9, created before ready) or only as a workflow run.
const holderRuns = (source, active = true) => (source === 'check run'
  ? { checkRuns: [cr('test (windows shard 1/3)', active ? null : 'success', { check_suite: { id: 9 } })], headRuns: [] }
  : { checkRuns: [], headRuns: active ? [{ id: 77, name: 'CI', status: 'in_progress', created_at: PRE, run_started_at: PRE, html_url: 'https://github.example/actions/77' }] : [] });
const preReadySuites = () => () => [{ created_at: PRE, run_started_at: PRE }];

for (const source of HOLDER_SOURCES) {
  test(`#196 shape (${source}): a pre-ready run in progress holds a missing aggregate past --appear-timeout, then the aggregate passes`, async () => {
    const aggregate = cr('test (windows)', 'success', { check_suite: { id: 9 } });
    const s = sim({
      classic: present('lint', 'test (windows)'), timeline: readyTimeline, suiteRuns: preReadySuites,
      statuses: (t) => [st('lint', t < 900 ? 'pending' : 'success')],
      checkRuns: (t) => [...holderRuns(source, t < 900).checkRuns, ...(t >= 900 ? [aggregate] : [])],
      headRuns: (t) => holderRuns(source, t < 900).headRuns,
    });
    const r = await s.run();
    assert.equal(r.exitCode, 0, JSON.stringify(r.output));
    assert.equal(r.output.verdict, 'passed');
    assert.equal(s.elapsed(), 900_000, 'not at the 300s appear deadline');
    assert.equal(r.output.heldBy.kind, source === 'check run' ? 'check-run' : 'workflow-run');
    assert.equal(r.output.heldBy.predatesReady, true);
    assert.ok(s.progress.some((l) => /still running/.test(l) && /started before ready/.test(l)), s.progress.join(' | '));
  });

  test(`(${source}) a missing identity with a pre-ready run that never ends: verdict timeout at --timeout`, async () => {
    const s = sim({ classic: present('ci'), timeline: readyTimeline, suiteRuns: preReadySuites, ...holderRuns(source) }, { timeoutMs: 900_000 });
    const r = await s.run();
    assert.equal(r.output.verdict, 'timeout');
    assert.equal(s.elapsed(), 900_000);
    assert.equal(r.output.heldBy.predatesReady, true);
  });

  test(`(${source}) missing + only a COMPLETED pre-ready run: missing at the appear deadline, nothing holds`, async () => {
    const s = sim({ classic: present('ci'), timeline: readyTimeline, suiteRuns: preReadySuites, ...holderRuns(source, false) });
    const r = await s.run();
    assert.equal(r.output.verdict, 'missing');
    assert.equal(s.elapsed(), 300_000);
    assert.equal(r.output.heldBy, undefined);
  });

  test(`(${source}) only a stale-skip / stale-fail absent: a pre-ready run in progress does NOT hold (ready-era rule unchanged)`, async () => {
    const skip = sim({ classic: present('ci'), timeline: readyTimeline, suiteRuns: preReadySuites, ...holderRuns(source), checkRuns: [cr('ci', 'skipped', { check_suite: { id: 3 } }), ...holderRuns(source).checkRuns] });
    const a = await skip.run();
    assert.equal(a.output.verdict, 'stale-skipped');
    assert.equal(skip.elapsed(), 300_000);
    assert.equal(a.output.heldBy, undefined);
    const fail = sim({ classic: present('ci'), timeline: readyTimeline, suiteRuns: preReadySuites, ...holderRuns(source), checkRuns: [cr('ci', 'failure', { check_suite: { id: 4 } }), ...holderRuns(source).checkRuns] });
    const b = await fail.run();
    assert.equal(b.output.verdict, 'failed');
    assert.match(b.output.message, /ci=fail .*\(result predates ready\)/);
    assert.equal(fail.elapsed(), 300_000);
    assert.equal(b.output.heldBy, undefined);
  });

  for (const stale of ['skipped', 'failure']) {
    test(`(${source}) transition: a missing identity becomes a draft-era ${stale} while the pre-ready run still runs => the relaxed hold ends`, async () => {
      // `lint` is a draft-era skip throughout (mixed with the missing `ci`: the hold lasts while `ci` is missing); at 600s `ci` appears as a draft-era result
      const s = sim({
        classic: present('lint', 'ci'), timeline: readyTimeline, suiteRuns: preReadySuites, headRuns: holderRuns(source).headRuns,
        checkRuns: (t) => [cr('lint', 'skipped', { check_suite: { id: 3 } }), ...holderRuns(source).checkRuns, ...(t >= 600 ? [cr('ci', stale, { check_suite: { id: 4 } })] : [])],
      });
      const r = await s.run();
      assert.equal(s.elapsed(), 600_000, 'held past the 300s appear deadline while `ci` was missing, released when it stopped being missing');
      if (stale === 'skipped') {
        assert.equal(r.output.verdict, 'stale-skipped');
      } else {
        assert.equal(r.output.verdict, 'failed');
        assert.match(r.output.message, /ci=fail .*\(result predates ready\)/);
      }
      assert.equal(r.output.heldBy.predatesReady, true, 'the output still names the run that held the wait until then');
    });
  }
}

test('app scoping: a missing identity pinned to a non-Actions app is not held by an Actions run; one pinned to Actions, or unpinned, is', async () => {
  const VERCEL = 8329;
  const actionsRun = holderRuns('check run');
  const wfRun = holderRuns('workflow run');
  const pinned = sim({ classic: present(pin('deploy', VERCEL)), timeline: readyTimeline, suiteRuns: preReadySuites, ...actionsRun });
  const a = await pinned.run();
  assert.equal(a.output.verdict, 'missing', 'an Actions check run cannot produce a Vercel check');
  assert.equal(pinned.elapsed(), 300_000);
  const pinnedWf = sim({ classic: present(pin('deploy', VERCEL)), timeline: readyTimeline, suiteRuns: preReadySuites, ...wfRun });
  assert.equal((await pinnedWf.run()).output.verdict, 'missing', 'a workflow run is GitHub Actions');
  for (const [label, row] of [['pinned to Actions', pin('ci', ACTIONS)], ['unpinned', 'ci']]) {
    for (const holder of [actionsRun, wfRun]) {
      const s = sim({ classic: present(row), timeline: readyTimeline, suiteRuns: preReadySuites, ...holder }, { timeoutMs: 900_000 });
      const r = await s.run();
      assert.equal(r.output.verdict, 'timeout', `${label}: ${JSON.stringify(r.output)}`);
      assert.equal(r.output.heldBy.predatesReady, true);
    }
  }
  const vercelRun = { checkRuns: [cr('Vercel build', null, { app: { id: VERCEL }, check_suite: { id: 9 } })], headRuns: [] };
  const own = sim({ classic: present(pin('deploy', VERCEL)), timeline: readyTimeline, suiteRuns: preReadySuites, ...vercelRun }, { timeoutMs: 900_000 });
  const b = await own.run();
  assert.equal(b.output.verdict, 'timeout', 'a pre-ready run of the pinned app holds');
  assert.equal(b.output.heldBy.predatesReady, true);
});

test('a run whose age cannot be read holds a MISSING identity (predatesReady null) but not a stale-skip', async () => {
  const noAge = {
    checkRuns: [cr('shard', null)], // no check_suite workflow run to date it by, no started_at
    headRuns: [{ id: 80, name: 'CI', status: 'queued' }], // no created_at / run_started_at
  };
  const held = sim({ classic: present('ci'), timeline: readyTimeline, ...noAge, checkRuns: [{ ...noAge.checkRuns[0], check_suite: undefined }] }, { timeoutMs: 900_000 });
  const a = await held.run();
  assert.equal(a.output.verdict, 'timeout', JSON.stringify(a.output));
  assert.equal(a.output.heldBy.kind, 'check-run');
  assert.equal(a.output.heldBy.predatesReady, null);
  assert.equal(a.output.heldBy.createdAt, null);
  const wfOnly = sim({ classic: present('ci'), timeline: readyTimeline, headRuns: noAge.headRuns }, { timeoutMs: 900_000 });
  const b = await wfOnly.run();
  assert.equal(b.output.verdict, 'timeout');
  assert.equal(b.output.heldBy.kind, 'workflow-run');
  assert.equal(b.output.heldBy.predatesReady, null);
  // the strict (stale-skip) path keeps refusing such a run
  const strict = sim({ classic: present('ci'), timeline: readyTimeline, suiteRuns: preReadySuites, headRuns: noAge.headRuns, checkRuns: [cr('ci', 'skipped', { check_suite: { id: 3 } })] });
  const c = await strict.run();
  assert.equal(c.output.verdict, 'stale-skipped');
  assert.equal(strict.elapsed(), 300_000);
});

test('the pre-ready holder completes and the aggregate appears only on the confirming re-read: passed, re-read exactly once', async () => {
  const aggregate = cr('test (windows)', 'success', { check_suite: { id: 9 } });
  // polls 1-21 (t = 0..300s) read the check runs once each; read 22 is the confirming re-read. The holder is in progress up to read 20
  // (t = 285s, before the deadline) and completed from read 21, so the deadline poll sees no holder and no aggregate => re-read once.
  const s = sim({
    classic: present('test (windows)'), timeline: readyTimeline, suiteRuns: preReadySuites,
    checkRuns: (t, n) => (n >= 22 ? [aggregate] : [cr('test (windows shard 1/3)', n >= 21 ? 'success' : null, { check_suite: { id: 9 } })]),
  });
  const r = await s.run();
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.equal(r.output.verdict, 'passed');
  assert.equal(s.elapsed(), 300_000);
  assert.equal(s.reads.checkRuns, 22, '21 polls + exactly one confirming re-read');
});

// ---- the absence verdict is confirmed by a fresh read of the check runs and statuses (#168 R1-B1) ----------------------

test('an aggregate that appears between the poll snapshot and the head-runs read is not reported missing: the check results are re-read first', async () => {
  const aggregate = cr('Typecheck + Vitest', 'success', { check_suite: { id: 7 } });
  // polls 1-21 (t = 0..300s) read the check runs once each; read 22 is the confirming re-read after the head's workflow runs showed nothing running
  const s = sim({ classic: present('Typecheck + Vitest'), timeline: readyTimeline, checkRuns: (t, n) => (n >= 22 ? [aggregate] : []) });
  const r = await s.run();
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.equal(r.output.verdict, 'passed');
  assert.equal(s.elapsed(), 300_000, 'decided at the appear deadline, no extra wait');
  assert.equal(s.reads.checkRuns, 22);
});

test('the confirming re-read happens once: still nothing there => the old verdict, with a bounded number of reads', async () => {
  const s = sim({ classic: present('ci'), timeline: readyTimeline });
  const r = await s.run();
  assert.equal(r.output.verdict, 'missing');
  assert.equal(s.elapsed(), 300_000);
  assert.equal(s.reads.checkRuns, 22, '21 polls + exactly one confirming re-read');
  assert.equal(s.reads.headRuns.length, 2, 'the head runs are read by the poll and by the one confirmed pass');
  const skip = sim(lateAggregate({ appearAt: 99999, shardDoneAt: 0 }));
  const b = await skip.run();
  assert.equal(b.output.verdict, 'stale-skipped');
  assert.equal(skip.reads.checkRuns, 22);
});

// ---- a re-run keeps its run id and created_at: it is dated by run_started_at too (#168 R1-F2) ------------------------------

test('a re-run of a draft-era workflow run (old created_at, ready-era run_started_at) in progress holds the wait; one started before ready holds a MISSING identity too', async () => {
  const rerun = (startedAt) => ({ id: 31, name: 'CI', status: 'in_progress', created_at: '2026-01-01T11:00:00Z', run_started_at: startedAt, run_attempt: 2, html_url: 'https://github.example/actions/31' });
  const held = sim({ classic: present('ci'), timeline: readyTimeline, headRuns: [rerun('2026-01-01T12:05:00Z')] }, { timeoutMs: 900_000 });
  const a = await held.run();
  assert.equal(a.output.verdict, 'timeout', JSON.stringify(a.output));
  assert.equal(held.elapsed(), 900_000);
  assert.deepEqual(a.output.heldBy, { kind: 'workflow-run', id: 31, name: 'CI', status: 'in_progress', createdAt: '2026-01-01T12:05:00Z', url: 'https://github.example/actions/31', predatesReady: false });
  // spec change (2026-11-09 plan B), not a loosening: a MISSING identity is now held by a pre-ready run that could produce it
  const old = sim({ classic: present('ci'), timeline: readyTimeline, headRuns: [rerun('2026-01-01T11:30:00Z')] }, { timeoutMs: 900_000 });
  const b = await old.run();
  assert.equal(b.output.verdict, 'timeout');
  assert.equal(old.elapsed(), 900_000);
  assert.equal(b.output.heldBy.predatesReady, true);
});

test('a check run of a re-run workflow run (old created_at, ready-era run_started_at) in progress holds the wait; one started before ready holds a MISSING identity too', async () => {
  const world = (startedAt) => ({
    classic: present('Typecheck + Vitest'), timeline: readyTimeline,
    checkRuns: [cr('Typecheck + Vitest (shard 1/2)', null, { check_suite: { id: 7 } })],
    suiteRuns: () => () => [{ created_at: '2026-01-01T11:00:00Z', run_started_at: startedAt, run_attempt: 2 }],
  });
  const held = sim(world('2026-01-01T12:05:00Z'), { timeoutMs: 900_000 });
  const a = await held.run();
  assert.equal(a.output.verdict, 'timeout');
  assert.equal(a.output.heldBy.kind, 'check-run');
  assert.equal(a.output.heldBy.name, 'Typecheck + Vitest (shard 1/2)');
  assert.equal(a.output.heldBy.predatesReady, false);
  // spec change (2026-11-09 plan B), not a loosening: a MISSING identity is now held by a pre-ready run that could produce it
  const old = sim(world('2026-01-01T11:30:00Z'), { timeoutMs: 900_000 });
  const b = await old.run();
  assert.equal(b.output.verdict, 'timeout');
  assert.equal(old.elapsed(), 900_000);
  assert.equal(b.output.heldBy.predatesReady, true);
});

// ---- a failure read from a commit status is confirmed by a fresh read before it is reported (#159 part 2) -----------

test('a Cross-model review failure superseded by a success after the poll read is not reported: statuses are re-read before the verdict', async () => {
  // read 1 (the poll) sees only the failure; the success is posted before the confirming read 2
  const s = sim({
    classic: present(pin('Cross-model review', ACTIONS)), timeline: readyTimeline,
    statuses: (t, n) => [st('Cross-model review', 'failure', 'github-actions[bot]', { id: 10, created_at: '2026-01-01T12:00:05Z' }), ...(n >= 2 ? [st('Cross-model review', 'success', 'github-actions[bot]', { id: 11, created_at: '2026-01-01T12:00:09Z' })] : [])],
  });
  const r = await s.run();
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.equal(r.output.verdict, 'passed');
  assert.equal(s.elapsed(), 0, 'decided in the same poll, no extra wait');
});

test('a status failure the re-read confirms is reported with the status id and created_at it rests on', async () => {
  const s = sim({ classic: present('lint'), timeline: readyTimeline, statuses: [st('lint', 'failure', 'x', { id: 42, created_at: '2026-01-01T12:00:05Z' })] });
  const r = await s.run();
  assert.equal(r.output.verdict, 'failed');
  assert.equal(s.reads.statuses, 2, 'one poll read + one confirming read');
  assert.deepEqual(r.output.statusEvidence, [{ context: 'lint', id: 42, state: 'failure', createdAt: '2026-01-01T12:00:05Z' }]);
  // a check-run failure needs no status re-read
  const run = sim({ classic: present('ci'), timeline: readyTimeline, checkRuns: [cr('ci', 'failure')] });
  const b = await run.run();
  assert.equal(b.output.verdict, 'failed');
  assert.equal(run.reads.statuses, 1);
  assert.equal(b.output.statusEvidence, undefined);
});

test('a stale (draft-era) status failure at the appear deadline is confirmed by a re-read too, and a newer success wins', async () => {
  const s = sim({
    classic: present(pin('Cross-model review', ACTIONS)), timeline: readyTimeline,
    // the success is posted just before the confirming read at the appear deadline (poll 21, t = 300s; read 22 is its re-read)
    statuses: (t, n) => [st('Cross-model review', 'failure', 'github-actions[bot]', { id: 1, created_at: '2026-01-01T11:00:00Z' }), ...(n >= 22 ? [st('Cross-model review', 'success', 'github-actions[bot]', { id: 2, created_at: '2026-01-01T12:04:59Z' })] : [])],
  });
  const r = await s.run();
  assert.equal(r.output.verdict, 'passed', JSON.stringify(r.output));
  assert.equal(s.elapsed(), 300_000);
});

// ---- draft-era failures are waited on like draft-era skips ---------------------------------------

const READY = '2026-01-01T12:00:00Z';
const readyTimeline = [{ event: 'ready_for_review', created_at: READY }];

test('a draft-era failure never re-posted stands as `failed` at the appear deadline, marked "result predates ready"', async () => {
  // status variant: created before the ready event
  const status = sim({ classic: present(pin('Cross-model review', ACTIONS)), timeline: readyTimeline, statuses: [st('Cross-model review', 'failure', 'github-actions[bot]', { created_at: '2026-01-01T11:00:00Z' })] });
  const a = await status.run();
  assert.equal(a.exitCode, 1);
  assert.equal(a.output.verdict, 'failed');
  assert.equal(status.elapsed(), 300_000);
  assert.match(a.output.message, /Cross-model review=fail .*\(result predates ready\)/);
  assert.equal(a.output.checks[0].state, 'stale-fail');
  assert.deepEqual(a.output.failures.map((f) => f.name), ['Cross-model review']);
  // check-run variant: its workflow run was created before the ready event
  const run = sim({ classic: present('ci'), timeline: readyTimeline, checkRuns: [cr('ci', 'failure', { check_suite: { id: 4 } })], suiteRuns: () => () => [{ created_at: '2026-01-01T11:00:00Z' }] });
  const b = await run.run();
  assert.equal(b.output.verdict, 'failed');
  assert.equal(run.elapsed(), 300_000);
  assert.match(b.output.message, /predates ready/);
  // a non-Actions check run (no workflow run) is judged by its own timestamps
  const bare = sim({ classic: present('ci'), timeline: readyTimeline, checkRuns: [cr('ci', 'cancelled', { completed_at: '2026-01-01T11:30:00Z' })] });
  const c = await bare.run();
  assert.equal(c.output.verdict, 'failed');
  assert.equal(bare.elapsed(), 300_000);
});

test('a draft-era failure that is re-posted after ready ends the wait on the new result (status and check run)', async () => {
  const status = sim({
    classic: present(pin('Cross-model review', ACTIONS)), timeline: readyTimeline,
    statuses: (t) => [st('Cross-model review', 'failure', 'github-actions[bot]', { id: 1, created_at: '2026-01-01T11:00:00Z' }), ...(t >= 30 ? [st('Cross-model review', 'success', 'github-actions[bot]', { id: 2, created_at: '2026-01-01T12:00:30Z' })] : [])],
  });
  assert.equal((await status.run()).exitCode, 0);
  assert.equal(status.elapsed(), 30_000);
  const run = sim({
    classic: present('ci'), timeline: readyTimeline,
    checkRuns: (t) => [cr('ci', 'failure', { id: 1, check_suite: { id: 4 } }), ...(t >= 30 ? [cr('ci', 'success', { id: 2, check_suite: { id: 5 } })] : [])],
    suiteRuns: () => (id) => [{ created_at: id === 4 ? '2026-01-01T11:00:00Z' : '2026-01-01T12:00:10Z' }],
  });
  assert.equal((await run.run()).exitCode, 0);
  assert.equal(run.elapsed(), 30_000);
  // a fresh failure re-posted over the stale one is then reported at once
  const again = sim({
    classic: present(pin('Cross-model review', ACTIONS)), timeline: readyTimeline,
    statuses: (t) => [st('Cross-model review', 'failure', 'github-actions[bot]', { id: 1, created_at: '2026-01-01T11:00:00Z' }), ...(t >= 30 ? [st('Cross-model review', 'failure', 'github-actions[bot]', { id: 2, created_at: '2026-01-01T12:00:30Z' })] : [])],
  });
  const r = await again.run();
  assert.equal(r.output.verdict, 'failed');
  assert.equal(again.elapsed(), 30_000);
  assert.doesNotMatch(r.output.message, /predates ready/);
});

test('a re-run (old created_at) whose run_started_at is after ready: its failure is fresh at once; one started before ready stays stale-fail (#173)', async () => {
  const world = (startedAt) => ({
    classic: present('ci'), timeline: readyTimeline,
    checkRuns: [cr('ci', 'failure', { check_suite: { id: 4 } })],
    suiteRuns: () => () => [{ created_at: '2026-01-01T11:00:00Z', run_started_at: startedAt, run_attempt: 2 }],
  });
  const fresh = sim(world('2026-01-01T12:05:00Z'));
  const a = await fresh.run();
  assert.equal(a.output.verdict, 'failed', JSON.stringify(a.output));
  assert.equal(fresh.elapsed(), 0, 'reported at once, not at --appear-timeout');
  assert.equal(a.output.checks[0].state, 'fail');
  assert.doesNotMatch(a.output.message, /predates ready/);
  const cancelled = sim({ ...world('2026-01-01T12:05:00Z'), checkRuns: [cr('ci', 'cancelled', { check_suite: { id: 4 } })] });
  assert.equal((await cancelled.run()).output.checks[0].state, 'cancelled');
  assert.equal(cancelled.elapsed(), 0);
  const old = sim(world('2026-01-01T11:30:00Z'));
  const b = await old.run();
  assert.equal(b.output.verdict, 'failed');
  assert.equal(old.elapsed(), 300_000, 'a re-run started before ready is still a draft-era result');
  assert.equal(b.output.checks[0].state, 'stale-fail');
  assert.match(b.output.message, /predates ready/);
  // a run that was never re-run (no run_started_at) is dated by created_at as before
  const plain = sim({ classic: present('ci'), timeline: readyTimeline, checkRuns: [cr('ci', 'failure', { check_suite: { id: 4 } })], suiteRuns: () => () => [{ created_at: '2026-01-01T11:00:00Z' }] });
  assert.equal((await plain.run()).output.checks[0].state, 'stale-fail');
});

test('a re-run seen on a LATER poll refreshes the cached suite start: its failure is fresh at once, not stale-fail from the draft-era cache (#173, #168 R3)', async () => {
  const s = sim({
    classic: present('ci'), timeline: readyTimeline,
    // poll 1 (t=0): the draft-era run failed; the re-run (same suite, new check run id) starts after ready and fails by poll 2 (t=15s)
    checkRuns: (t) => [t < 15 ? cr('ci', 'failure', { id: 1, check_suite: { id: 4 } }) : cr('ci', 'failure', { id: 2, check_suite: { id: 4 } })],
    suiteRuns: (t) => () => [{ created_at: '2026-01-01T11:00:00Z', run_started_at: t < 15 ? '2026-01-01T11:00:00Z' : '2026-01-01T12:05:00Z', run_attempt: t < 15 ? 1 : 2 }],
  });
  const r = await s.run();
  assert.equal(r.output.verdict, 'failed', JSON.stringify(r.output));
  assert.equal(s.elapsed(), 15_000, 'reported at poll 2, not held to --appear-timeout by the cached draft-era start');
  assert.equal(r.output.checks[0].state, 'fail');
  assert.deepEqual(s.suiteCalls, [4, 4], 'one refresh when a newer check run of the suite appeared, not one per poll');
});

test('an OLD attempt\'s failure is not dated by a re-run that started after the check runs were read: the wait goes on and the re-run decides (#174, #168 R3-B1)', async () => {
  // t=0: the check-runs read returns the draft-era failure (own times 11:00); the workflow-run read, taken afterwards, already shows
  // attempt 2 started after ready. The failure belongs to attempt 1, so it is not a fresh failure of the ready-era code.
  const old = { id: 1, name: 'ci', check_suite: { id: 4 }, started_at: '2026-01-01T11:00:10Z', completed_at: '2026-01-01T11:00:30Z' };
  const rerun = (conclusion, t) => cr('ci', t >= 30 ? conclusion : null, { id: 2, check_suite: { id: 4 }, started_at: '2026-01-01T12:05:10Z', ...(t >= 30 ? { completed_at: '2026-01-01T12:06:00Z' } : {}) });
  const world = (conclusion) => ({
    classic: present('ci'), timeline: readyTimeline,
    checkRuns: (t) => [t < 15 ? cr('ci', 'failure', old) : rerun(conclusion, t)],
    suiteRuns: () => () => [{ created_at: '2026-01-01T11:00:00Z', run_started_at: '2026-01-01T12:05:00Z', run_attempt: 2 }],
  });
  const failing = sim(world('failure'));
  const a = await failing.run();
  assert.equal(a.output.verdict, 'failed', JSON.stringify(a.output));
  assert.equal(failing.elapsed(), 30_000, 'the old failure did not end the wait at t=0; the re-run\'s own failure did');
  assert.equal(a.output.checks[0].state, 'fail');
  const passing = sim(world('success'));
  const b = await passing.run();
  assert.equal(b.exitCode, 0, JSON.stringify(b.output));
  assert.equal(passing.elapsed(), 30_000);
});

test('a failure whose own times are after its attempt\'s start (the re-run\'s own) is still fresh at once (#174)', async () => {
  const own = sim({
    classic: present('ci'), timeline: readyTimeline,
    checkRuns: [cr('ci', 'failure', { check_suite: { id: 4 }, started_at: '2026-01-01T12:05:10Z', completed_at: '2026-01-01T12:06:00Z' })],
    suiteRuns: () => () => [{ created_at: '2026-01-01T11:00:00Z', run_started_at: '2026-01-01T12:05:00Z', run_attempt: 2 }],
  });
  assert.equal((await own.run()).output.verdict, 'failed');
  assert.equal(own.elapsed(), 0);
});

// ---- a ready-era failure of a SUPERSEDED attempt waits for the newer attempt (#195) ---------------------------------------------

// Attempt 1 failed after the ready event (own times 12:01-12:02); the owner re-ran it, so the suite's workflow run is now attempt 2,
// started 12:05 after the check-runs read. The failure is not the final word on the head: the wait goes on until attempt 2 reports.
const oldAttempt = { id: 1, name: 'ci', check_suite: { id: 4 }, started_at: '2026-01-01T12:01:00Z', completed_at: '2026-01-01T12:02:00Z' };
const attempt2 = (status = 'in_progress', over = {}) => ({ id: 31, name: 'CI', status, created_at: '2026-01-01T11:00:00Z', run_started_at: '2026-01-01T12:05:00Z', run_attempt: 2, html_url: 'https://github.example/actions/31', ...over });
const supersededWorld = (conclusion, { listedAt = 30, doneAt = 45 } = {}) => ({
  classic: present('ci'), timeline: readyTimeline,
  checkRuns: (t) => [t < listedAt ? cr('ci', 'failure', oldAttempt) : cr('ci', t < doneAt ? null : conclusion, { id: 2, check_suite: { id: 4 }, started_at: '2026-01-01T12:05:10Z', ...(t >= doneAt ? { completed_at: '2026-01-01T12:06:00Z' } : {}) })],
  suiteRuns: () => () => [{ created_at: '2026-01-01T11:00:00Z', run_started_at: '2026-01-01T12:05:00Z', run_attempt: 2 }],
  headRuns: (t) => [attempt2(t < doneAt ? 'in_progress' : 'completed')],
});

test('a ready-era attempt-1 failure with attempt 2 already in flight keeps the wait open; attempt 2 passing ends it ok (#195)', async () => {
  const s = sim(supersededWorld('success'));
  const r = await s.run();
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.equal(r.output.verdict, 'passed');
  assert.equal(s.elapsed(), 45_000, 'not at t=0 on the superseded failure; when attempt 2 completed');
  assert.ok(s.progress.some((l) => /ci=superseded/.test(l)), s.progress.join(' | '));
});

test('a superseded ready-era failure does not end the wait, and attempt 2 failing too is then reported as failed (#195)', async () => {
  const s = sim(supersededWorld('failure'));
  const r = await s.run();
  assert.equal(r.output.verdict, 'failed', JSON.stringify(r.output));
  assert.equal(s.elapsed(), 45_000, 'the wait outlived the superseded failure; attempt 2\'s own failure decided');
  assert.equal(r.output.checks[0].state, 'fail');
  assert.doesNotMatch(r.output.message, /superseded|predates ready/);
});

test('a newer attempt that is listed but never reports a check run: still-running holds to --timeout (verdict timeout, never ok) (#195)', async () => {
  const s = sim({
    classic: present('ci'), timeline: readyTimeline,
    checkRuns: [cr('ci', 'failure', oldAttempt)],
    suiteRuns: () => () => [{ created_at: '2026-01-01T11:00:00Z', run_started_at: '2026-01-01T12:05:00Z', run_attempt: 2 }],
    headRuns: [attempt2()],
  }, { timeoutMs: 900_000 });
  const r = await s.run();
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.verdict, 'timeout', JSON.stringify(r.output));
  assert.equal(s.elapsed(), 900_000);
  assert.equal(r.output.heldBy.id, 31);
});

test('a superseded failure whose newer attempt is not running and never reports ends at --appear-timeout as failed, never ok (#195)', async () => {
  const s = sim({
    classic: present('ci'), timeline: readyTimeline,
    checkRuns: [cr('ci', 'failure', oldAttempt)],
    suiteRuns: () => () => [{ created_at: '2026-01-01T11:00:00Z', run_started_at: '2026-01-01T12:05:00Z', run_attempt: 2 }],
    headRuns: [attempt2('completed')],
  });
  const r = await s.run();
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.verdict, 'failed', JSON.stringify(r.output));
  assert.equal(s.elapsed(), 300_000);
  assert.match(r.output.message, /ci=fail .*superseded by a newer attempt that never reported/);
  assert.equal(r.output.checks[0].state, 'superseded');
});

test('a superseded-only absence is not held by a pre-ready run in progress: failed at --appear-timeout, no heldBy (ready-era-only holder rule) (#195, #196)', async () => {
  const s = sim({
    classic: present('ci'), timeline: readyTimeline,
    checkRuns: [cr('ci', 'failure', oldAttempt)],
    suiteRuns: () => () => [{ created_at: '2026-01-01T11:00:00Z', run_started_at: '2026-01-01T12:05:00Z', run_attempt: 2 }],
    headRuns: [attempt2('completed'), { id: 77, name: 'CI', status: 'in_progress', created_at: PRE, run_started_at: PRE, html_url: 'https://github.example/actions/77' }],
  });
  const r = await s.run();
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.verdict, 'failed', JSON.stringify(r.output));
  assert.equal(s.elapsed(), 300_000);
  assert.match(r.output.message, /ci=fail .*superseded by a newer attempt that never reported/);
  assert.equal(r.output.checks[0].state, 'superseded');
  assert.equal(r.output.heldBy, undefined, 'a pre-ready run holds only a MISSING identity');
});

// ---- a failed STATUS posted by a run a newer run of the same workflow superseded waits for the newer run (#1158) -------------------

// A cancelled guards run's fail-closed step posts `error`; the newer run of the same workflow on the same head posts `pending` about
// 10 s later and passes. Reading inside that window must not end the wait `failed`.
const guardRun = (id, status, over = {}) => ({ id, workflow_id: 7, name: 'Pipeline guards', status, created_at: `2026-01-01T12:00:${id === 100 ? '00' : '10'}Z`, ...over });
const guardStatus = (state, id, runId, createdAt) => st('Test integrity', state, 'github-actions[bot]', { id, created_at: createdAt, target_url: RUN_URL(runId) });
// The newer run ends when it has posted its success (t >= 30): an active run of the head is also a running `others` entry (#743), so a run that never ends holds the wait until --timeout.
const guardRun101 = (t) => (t < 30 ? guardRun(101, 'in_progress') : guardRun(101, 'completed', { conclusion: 'success' }));
const supersededGuardWorld = (over = {}) => ({
  classic: present(pin('Test integrity', ACTIONS)), timeline: readyTimeline,
  statuses: (t) => [
    guardStatus('error', 10, 100, '2026-01-01T12:00:05Z'),
    ...(t >= 15 ? [guardStatus('pending', 11, 101, '2026-01-01T12:00:15Z')] : []),
    ...(t >= 30 ? [guardStatus('success', 12, 101, '2026-01-01T12:00:30Z')] : []),
  ],
  headRuns: [guardRun(100, 'completed', { conclusion: 'cancelled' }), guardRun(101, 'in_progress')],
  ...over,
});

test('a cancelled guards run\'s fail-closed `error` status, with a newer active run of the same workflow, is waited on: the newer run passing ends it ok, not failed (#1158)', async () => {
  const s = sim(supersededGuardWorld({ headRuns: (t) => [guardRun(100, 'completed', { conclusion: 'cancelled' }), guardRun101(t)] }));
  const r = await s.run();
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.equal(r.output.verdict, 'passed');
  assert.equal(s.elapsed(), 30_000, 'not at t=0 on the superseded error; when the newer run posted success');
  assert.ok(s.progress.some((l) => /Test integrity=superseded/.test(l)), s.progress.join(' | '));
});

test('a failed status stays failed at once when no newer ACTIVE run of the SAME workflow exists: other workflow, newer run already done, only an older run, unreadable headRuns (#1158)', async () => {
  const worlds = {
    'other workflow': [guardRun(100, 'completed', { conclusion: 'cancelled' }), guardRun(101, 'in_progress', { workflow_id: 8 })],
    'newer run completed': [guardRun(100, 'completed', { conclusion: 'cancelled' }), guardRun(101, 'completed', { conclusion: 'success' })],
    'only an older run active': [guardRun(100, 'completed', { conclusion: 'cancelled' }), guardRun(99, 'in_progress')],
    'run 100 not listed and unreadable': [guardRun(101, 'in_progress')],
    'no workflow_id on run 100': [guardRun(100, 'completed', { workflow_id: undefined }), guardRun(101, 'in_progress')],
  };
  for (const [name, headRuns] of Object.entries(worlds)) {
    const s = sim(supersededGuardWorld({ headRuns }));
    const r = await s.run();
    assert.equal(r.output.verdict, 'failed', `${name}: ${JSON.stringify(r.output)}`);
    assert.equal(s.elapsed(), 0, name);
  }
  const throwing = sim(supersededGuardWorld({ headRuns: () => { throw new Error('HTTP 503'); } }));
  assert.equal((await throwing.run()).output.verdict, 'failed', 'a headRuns read that throws leaves the failure as is');
  // a status whose target_url is not an Actions run is never relaxed
  const external = sim(supersededGuardWorld({ statuses: [st('Test integrity', 'error', 'github-actions[bot]', { created_at: '2026-01-01T12:00:05Z', target_url: 'https://ci.example/build/100' })] }));
  assert.equal((await external.run()).output.verdict, 'failed');
  assert.equal(external.elapsed(), 0);
});

test('a superseded status failure whose newer run never posts is never ok: failed as soon as that run ended, timeout while it is still running (#1158)', async () => {
  const ended = sim(supersededGuardWorld({ statuses: [guardStatus('error', 10, 100, '2026-01-01T12:00:05Z')], headRuns: (t) => [guardRun(100, 'completed', { conclusion: 'cancelled' }), guardRun(101, t < 60 ? 'in_progress' : 'completed', t < 60 ? {} : { conclusion: 'cancelled' })] }));
  const e = await ended.run();
  assert.equal(e.output.verdict, 'failed', JSON.stringify(e.output));
  assert.equal(ended.elapsed(), 60_000, 'waited while the newer run was active, failed once it ended without posting');
  assert.match(e.output.message, /Test integrity=fail /);
  const running = sim(supersededGuardWorld({ statuses: [guardStatus('error', 10, 100, '2026-01-01T12:00:05Z')] }), { timeoutMs: 900_000 });
  const r = await running.run();
  assert.equal(r.output.verdict, 'timeout', JSON.stringify(r.output));
  assert.equal(running.elapsed(), 900_000);
  assert.equal(r.output.heldBy.id, 101);
});

test('the confirming pass re-reads the head\'s runs: a newer run that appeared after the first read still holds a superseded status failure (#1158)', async () => {
  let reads = 0;
  const s = sim(supersededGuardWorld({ headRuns: (t) => ((reads += 1) === 1 ? [guardRun(100, 'completed', { conclusion: 'cancelled' })] : [guardRun(100, 'completed', { conclusion: 'cancelled' }), guardRun101(t)]) }));
  const r = await s.run();
  assert.equal(r.output.verdict, 'passed', JSON.stringify(r.output));
  assert.equal(s.elapsed(), 30_000, 'not failed on the first poll from the stale run list');
});

test('the single-run fallback for a run missing from the head list only trusts a run of THIS head (#1158)', async () => {
  const headRuns = (t) => [guardRun101(t)];
  const allow = sim(supersededGuardWorld({ headRuns, workflowRun: (t, id) => ({ id: Number(id), workflow_id: 7, head_sha: HEAD }) }));
  const a = await allow.run();
  assert.equal(a.output.verdict, 'passed', JSON.stringify(a.output));
  assert.equal(allow.elapsed(), 30_000, 'run 100 read by id, its workflow 7 has a newer active run: waited on');
  const deny = sim(supersededGuardWorld({ headRuns, workflowRun: (t, id) => ({ id: Number(id), workflow_id: 7, head_sha: 'b'.repeat(40) }) }));
  const d = await deny.run();
  assert.equal(d.output.verdict, 'failed', JSON.stringify(d.output));
  assert.equal(deny.elapsed(), 0, 'a run of another head says nothing about this head: the failure stands');
});

test('a check run first seen pending and later completed refreshes the suite once: a re-run whose run read lagged is not judged by the stale start (#176, #168 R4-F1)', async () => {
  const s = sim({
    classic: present('ci', 'other'), timeline: readyTimeline,
    // t=0 the draft-era failure (attempt 1); t=15 the re-run's check run 2 is queued; t=30 the appear window is over and a
    // running workflow run holds the wait, so findHolder reads the suite while the run read still shows attempt 1; t=45 check
    // run 2 has failed and the run read now shows attempt 2 (started after ready).
    checkRuns: (t) => [t < 15 ? cr('ci', 'failure', { id: 1, check_suite: { id: 4 } }) : cr('ci', t < 45 ? null : 'failure', { id: 2, check_suite: { id: 4 } })],
    suiteRuns: (t) => () => [{ created_at: '2026-01-01T11:00:00Z', run_started_at: t < 40 ? '2026-01-01T11:00:00Z' : '2026-01-01T12:05:00Z', run_attempt: t < 40 ? 1 : 2 }],
    headRuns: [{ id: 9, name: 'CI', status: 'in_progress', created_at: '2026-01-01T12:00:10Z' }],
  }, { appearTimeoutMs: 20_000 });
  const r = await s.run();
  assert.equal(r.output.verdict, 'failed', JSON.stringify(r.output));
  assert.equal(s.elapsed(), 45_000, 'reported when check run 2 failed, not held on the stale cached start');
  assert.equal(r.output.checks[0].state, 'fail');
  assert.deepEqual(s.suiteCalls, [4, 4, 4], 'one refresh for the newer id, one when it completed; never one per poll');
});

test('a re-run (old created_at, ready-era run_started_at) that SKIPPED is still stale-skipped: it replays the draft payload (#173)', async () => {
  const s = sim({
    classic: present('lint'), timeline: readyTimeline,
    checkRuns: [cr('lint', 'skipped', { check_suite: { id: 9 } })],
    suiteRuns: () => () => [{ created_at: '2026-01-01T11:00:00Z', run_started_at: '2026-01-01T12:05:00Z', run_attempt: 2 }],
  });
  const r = await s.run();
  assert.equal(r.output.verdict, 'stale-skipped');
  assert.equal(s.elapsed(), 300_000);
});

test('a FRESH failure (after the ready event) still ends the wait at once; unreadable freshness counts as fresh', async () => {
  const status = sim({ classic: present('lint'), timeline: readyTimeline, statuses: [st('lint', 'failure', 'x', { created_at: '2026-01-01T12:00:05Z' })] });
  assert.equal((await status.run()).output.verdict, 'failed');
  assert.equal(status.elapsed(), 0);
  const run = sim({ classic: present('ci'), timeline: readyTimeline, checkRuns: [cr('ci', 'failure', { check_suite: { id: 4 } })], suiteRuns: () => () => [{ created_at: '2026-01-01T12:00:05Z' }] });
  assert.equal((await run.run()).output.verdict, 'failed');
  assert.equal(run.elapsed(), 0);
  const unreadable = sim({ classic: present('ci'), timeline: readyTimeline, checkRuns: [cr('ci', 'failure', { check_suite: { id: 4 } })], suiteRuns: () => () => { throw new Error('HTTP 502'); } });
  assert.equal((await unreadable.run()).output.verdict, 'failed');
  assert.equal(unreadable.elapsed(), 0, 'could not tell: fail fast');
  const noTimeline = sim({ classic: present('lint'), timeline: () => { throw new Error('HTTP 502'); }, statuses: [st('lint', 'failure', 'x', { created_at: '2000-01-01T00:00:00Z' })] });
  const n = await noTimeline.run();
  assert.equal(n.output.verdict, 'failed');
  assert.equal(noTimeline.elapsed(), 0);
});

test('--wait-all keeps waiting on a stale failure; a stale failure beside a missing check reports the missing one first', async () => {
  const world = { classic: present('Test integrity', 'other'), timeline: readyTimeline, statuses: [st('Test integrity', 'failure', 'x', { created_at: '2026-01-01T11:00:00Z' })], checkRuns: [cr('other', 'success')] };
  const s = sim(world, { waitAll: true });
  const r = await s.run();
  assert.equal(r.output.verdict, 'failed');
  assert.equal(s.elapsed(), 300_000);
  const m = await sim({ ...world, checkRuns: [] }).run();
  assert.equal(m.output.verdict, 'missing');
  assert.match(m.output.message, /a draft-era failure stands for: Test integrity/);
});

test('a skipped check whose workflow run only started before the ready event stays stale-skipped at the appear deadline', async () => {
  const world = {
    pr: { ...PR, createdAt: '2026-11-04T08:32:39Z' },
    classic: present(pin('Typecheck + Vitest', ACTIONS)),
    timeline: fx('timeline-race.json'),
    checkRuns: fx('check-runs-race.json').filter((r) => r.id === 126476672841),
    suiteRuns: () => (id) => fx('workflow-runs-by-suite.json')[id] ?? [],
  };
  const s = sim(world);
  const r = await s.run();
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.verdict, 'stale-skipped');
  assert.equal(s.elapsed(), 300_000);
  assert.match(r.output.message, /Typecheck \+ Vitest/);
  assert.match(r.output.message, /did not run on the ready event: re-run it or ask the owner/);
});

test('an unreadable workflow-run lookup, and a skipped run with no workflow run, read as stale (never as done)', async () => {
  const skipped = cr('lint', 'skipped', { check_suite: { id: 9 } });
  const broken = sim({ classic: present('lint'), checkRuns: [skipped], suiteRuns: () => () => { throw new Error('HTTP 502'); } }, { appearTimeoutMs: 30_000 });
  assert.equal((await broken.run()).output.verdict, 'stale-skipped');
  const nonActions = sim({ classic: present('lint'), checkRuns: [cr('lint', 'skipped', { check_suite: { id: 9 } })], suiteRuns: () => () => [] }, { appearTimeoutMs: 30_000 });
  assert.equal((await nonActions.run()).output.verdict, 'stale-skipped');
  const noSuite = sim({ classic: present('lint'), checkRuns: [{ ...cr('lint', 'skipped'), check_suite: undefined }] }, { appearTimeoutMs: 30_000 });
  assert.equal((await noSuite.run()).output.verdict, 'stale-skipped');
});

test('a fresh skip (workflow run created at or after the ready event) is done, and the wait still covers a pending check', async () => {
  const world = {
    pr: { ...PR, createdAt: '2026-01-01T00:00:00Z' },
    classic: present('A', 'B', 'C'),
    checkRuns: (t) => [cr('A', 'skipped', { id: 1, check_suite: { id: 5 } }), cr('B', t < 30 ? null : 'success', { id: 2 }), cr('C', 'success', { id: 3 })],
    suiteRuns: () => () => [{ created_at: '2026-01-01T00:10:00Z' }],
  };
  const s = sim(world);
  const r = await s.run();
  assert.equal(r.exitCode, 0);
  assert.equal(s.elapsed(), 30_000);
  assert.equal(r.output.checks.find((c) => c.name === 'A').state, 'fresh-skip');
});

test('readyAt is the latest ready_for_review event; a PR that was never a draft uses its creation time', async () => {
  const events = [{ event: 'ready_for_review', created_at: '2026-01-01T01:00:00Z' }, { event: 'labeled', created_at: '2026-01-01T09:00:00Z' }, { event: 'ready_for_review', created_at: '2026-01-01T03:00:00Z' }];
  const world = { classic: present('A'), checkRuns: [cr('A', 'skipped', { check_suite: { id: 5 } })], timeline: events, suiteRuns: () => () => [{ created_at: '2026-01-01T02:00:00Z' }] };
  const stale = sim(world, { appearTimeoutMs: 15_000 });
  const a = await stale.run();
  assert.equal(a.output.verdict, 'stale-skipped', 'the run (02:00) is older than the LATEST ready event (03:00)');
  assert.equal(a.output.readyAt, '2026-01-01T03:00:00Z');
  const never = sim({ ...world, timeline: [] });
  const b = await never.run();
  assert.equal(b.output.verdict, 'passed');
  assert.equal(b.output.readyAt, PR.createdAt);
});

// ---- appearing, disappearing, re-runs ----------------------------------------------------------

test('partial appearance: A passed, B never reported => waits the appear window, then `missing` naming B', async () => {
  const s = sim({ classic: present('A', 'B'), checkRuns: [cr('A', 'success')] });
  const r = await s.run();
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.verdict, 'missing');
  assert.equal(s.elapsed(), 300_000);
  assert.match(r.output.message, /B/);
  assert.equal(r.output.checks.find((c) => c.name === 'B').state, 'missing');
});

test('a row that disappears is not a pass: the wait goes on until it is back', async () => {
  const world = {
    classic: present('A', 'B'),
    checkRuns: (t) => [cr('A', t < 15 ? null : 'success', { id: 1 }), ...(t === 15 ? [] : [cr('B', 'success', { id: 2 })])],
  };
  const s = sim(world);
  const r = await s.run();
  assert.equal(r.exitCode, 0);
  assert.equal(s.elapsed(), 30_000, 'at 15s A passed but B was gone: no exit');
});

test('a queued re-run with null timestamps beats an older success (highest id, never startedAt)', async () => {
  const older = cr('ci', 'success', { id: 100, started_at: '2026-01-01T00:00:00Z', completed_at: '2026-01-01T00:05:00Z' });
  const requeued = (conclusion) => ({ id: 200, name: 'ci', status: conclusion ? 'completed' : 'queued', conclusion, started_at: null, completed_at: null, app: { id: ACTIONS }, check_suite: { id: 1 } });
  const s = sim({ classic: present(pin('ci', ACTIONS)), checkRuns: (t) => [older, requeued(t < 30 ? null : 'success')] });
  const r = await s.run();
  assert.equal(r.exitCode, 0);
  assert.equal(s.elapsed(), 30_000, 'the old success did not release the wait while the re-run was queued');
  const failing = sim({ classic: present(pin('ci', ACTIONS)), checkRuns: [older, requeued('failure')] });
  assert.equal((await failing.run()).output.verdict, 'failed');
});

test('real same-suite re-runs (PR 1599, PR 1617): the later run has the larger id and decides', async () => {
  const classic = present(pin('Typecheck + Vitest', ACTIONS));
  const rerun = fx('check-runs-rerun.json').filter((r) => r.name === 'Typecheck + Vitest');
  assert.equal(rerun.length, 2);
  const [newer, older] = rerun;
  assert.ok(newer.id > older.id && Date.parse(newer.started_at) > Date.parse(older.started_at), 'fixture: a re-run is a NEW, larger id');
  assert.equal(older.conclusion, 'failure');
  assert.equal(newer.conclusion, 'success');
  assert.equal((await sim({ classic, checkRuns: rerun }).run()).output.verdict, 'passed');
  const pw = fx('check-runs-rerun-playwright.json');
  const succeededLater = pw.filter((r) => r.conclusion !== 'skipped');
  assert.ok(succeededLater.length >= 2);
  assert.equal((await sim({ classic: present(pin('Playwright suite', ACTIONS)), checkRuns: succeededLater }).run()).output.verdict, 'passed');
});

// ---- two producers, statuses, pins -------------------------------------------------------------

test('the same name from two apps: a pin picks its app; an unpinned identity takes the worst of both', async () => {
  const runs = [cr('build', 'success', { id: 10, app: { id: 1 } }), cr('build', 'failure', { id: 11, app: { id: 2 } })];
  // the pin covers app 1 only: app 2's current failure of the same name is judged by no required identity, so it is an unrequired failure (#1186 R1-B1)
  const pinned = await sim({ classic: present(pin('build', 1)), checkRuns: runs }).run();
  assert.equal(pinned.output.verdict, 'failed');
  assert.deepEqual(pinned.output.failures.map((f) => [f.name, f.source]), [['build', 'unrequired']]);
  assert.equal((await sim({ classic: present(pin('build', 1)), checkRuns: [runs[0]] }).run()).output.verdict, 'passed');
  assert.equal((await sim({ classic: present(pin('build', 2)), checkRuns: runs }).run()).output.verdict, 'failed');
  const unpinned = await sim({ classic: present('build'), checkRuns: runs }).run();
  assert.equal(unpinned.output.verdict, 'failed');
  assert.deepEqual(unpinned.output.failures.map((f) => f.name), ['build']);
});

test('a legacy status context (no app): pending waits, success passes, failure and error fail at once', async () => {
  const s = sim({ classic: present('lint'), statuses: (t) => [st('lint', 'pending', 'someone', { id: 1 }), ...(t >= 30 ? [st('lint', 'success', 'someone', { id: 2 })] : [])] });
  assert.equal((await s.run()).exitCode, 0);
  assert.equal(s.elapsed(), 30_000);
  for (const state of ['failure', 'error']) {
    const f = sim({ classic: present('lint'), statuses: [st('lint', state, 'someone')] });
    const r = await f.run();
    assert.equal(r.output.verdict, 'failed');
    assert.equal(f.elapsed(), 0);
  }
});

test('a pinned identity with a success status from the wrong creator stays `missing` (never passed)', async () => {
  const wrong = sim({ classic: present(pin('Test integrity', ACTIONS)), statuses: [st('Test integrity', 'success', 'ianjamila')] });
  const r = await wrong.run();
  assert.equal(r.output.verdict, 'missing');
  assert.equal(wrong.elapsed(), 300_000);
  // an app with no known bot can never be satisfied by a status
  const unknown = sim({ classic: present(pin('Deploy', 777)), statuses: [st('Deploy', 'success', 'deploy-app[bot]')] }, { appearTimeoutMs: 30_000 });
  assert.equal((await unknown.run()).output.verdict, 'missing');
  // the same status from the app's known bot is accepted
  const right = sim({ classic: present(pin('Test integrity', ACTIONS), pin('Vercel', 8329)), statuses: [st('Test integrity', 'success', 'github-actions[bot]'), st('Vercel', 'success', 'vercel[bot]')] });
  assert.equal((await right.run()).output.verdict, 'passed');
});

test('a check run that passed and a status that failed under one unpinned name => failed', async () => {
  const r = await sim({ classic: present('ci'), checkRuns: [cr('ci', 'success')], statuses: [st('ci', 'failure', 'someone')] }).run();
  assert.equal(r.output.verdict, 'failed');
});

test('KNOWN_APP_BOTS: Actions and the Vercel login seen on real EW heads (PR 1627, PR 1631)', async () => {
  assert.equal(KNOWN_APP_BOTS[15368], 'github-actions[bot]');
  assert.equal(KNOWN_APP_BOTS[8329], 'vercel[bot]');
  for (const f of ['statuses-green.json', 'statuses-race.json']) {
    assert.ok(fx(f).some((s) => s.context === 'Vercel' && s.creator.login === 'vercel[bot]'), `${f}: a real Vercel status is created by vercel[bot]`);
  }
});

test('a whole real green head (PR 1627) under EW main\'s real protection: all six required identities pass in one poll', async () => {
  const classic = readClassicRequired({ protection: () => ({ status: 200, json: fx('protection-main.json') }) }, 'main');
  assert.equal(classic.kind, 'present');
  assert.equal(classic.rows.length, 6);
  const s = sim({ classic, rules: fx('rules-empty.json'), checkRuns: fx('check-runs-green.json'), statuses: fx('statuses-green.json') });
  const r = await s.run();
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.equal(s.elapsed(), 0);
  assert.deepEqual(r.output.requiredSource, { classic: 'present', rules: 'absent' });
  assert.equal(r.output.checks.length, 6);
  assert.ok(r.output.checks.every((c) => c.state === 'pass'));
});

// ---- failures, --wait-all ----------------------------------------------------------------------

test('a failure ends the wait at once, naming the check and its url', async () => {
  const s = sim({ classic: present('A', 'B'), checkRuns: [cr('A', 'failure', { html_url: 'https://github.example/runs/9' }), cr('B', null)] });
  const r = await s.run();
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.verdict, 'failed');
  assert.equal(s.elapsed(), 0, 'B is still pending but A already failed');
  assert.match(r.output.message, /A=fail \(https:\/\/github\.example\/runs\/9\)/);
  for (const conclusion of ['cancelled', 'timed_out', 'action_required', 'startup_failure', 'stale']) {
    assert.equal((await sim({ classic: present('A'), checkRuns: [cr('A', conclusion)] }).run()).output.verdict, 'failed', conclusion);
  }
  assert.equal((await sim({ classic: present('A'), checkRuns: [cr('A', 'neutral')] }).run()).output.verdict, 'passed');
});

test('--wait-all: an expected red guard + a pending check + a pass => waits for the pending one, then lists the failure', async () => {
  const world = {
    classic: present(pin('Test integrity', ACTIONS), 'slow', 'quick'),
    statuses: [st('Test integrity', 'failure')],
    checkRuns: (t) => [cr('slow', t < 30 ? null : 'success', { id: 1 }), cr('quick', 'success', { id: 2 })],
  };
  const s = sim(world, { waitAll: true });
  const r = await s.run();
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.verdict, 'failed');
  assert.equal(s.elapsed(), 30_000);
  assert.deepEqual(r.output.failures.map((f) => f.name), ['Test integrity']);
  assert.deepEqual(Object.fromEntries(r.output.checks.map((c) => [c.name, c.state])), { 'Test integrity': 'fail', slow: 'pass', quick: 'pass' });
  const eager = sim(world);
  await eager.run();
  assert.equal(eager.elapsed(), 0, 'without --wait-all the failure ends the wait at once');
});

test('--wait-all that never settles ends at a deadline with the deadline verdict, the failure still listed in checks', async () => {
  const s = sim({ classic: present('red', 'never'), checkRuns: [cr('red', 'failure')] }, { waitAll: true });
  const r = await s.run();
  assert.equal(r.output.verdict, 'missing');
  assert.equal(r.output.checks.find((c) => c.name === 'red').state, 'fail');
});

test('a check that stays pending past --timeout => `timeout`', async () => {
  const s = sim({ classic: present('A'), checkRuns: [cr('A', null)] }, { timeoutMs: 100_000 });
  const r = await s.run();
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.verdict, 'timeout');
  assert.ok(s.elapsed() >= 100_000 && s.elapsed() < 120_000);
});

// ---- the PR itself -----------------------------------------------------------------------------

test('a draft at the start is exit 2; going back to draft, or a moved head, later is exit 1', async () => {
  const start = await sim({ pr: { ...PR, isDraft: true }, classic: present('A') }).run();
  assert.equal(start.exitCode, 2);
  assert.equal(start.output.verdict, 'draft');
  assert.match(start.output.message, /gh pr ready/);
  const later = await sim({ pr: (t) => ({ ...PR, isDraft: t >= 15 }), classic: present('A'), checkRuns: (t) => [cr('A', t < 30 ? null : 'success')] }).run();
  assert.equal(later.exitCode, 1);
  assert.equal(later.output.verdict, 'draft');
  const moved = await sim({ pr: (t) => ({ ...PR, head: t >= 15 ? 'b'.repeat(40) : HEAD }), classic: present('A'), checkRuns: [cr('A', null)] }).run();
  assert.equal(moved.output.verdict, 'head-moved');
  assert.equal(moved.output.newHead, 'b'.repeat(40));
});

test('the PR is re-read before a success: a head that moves right at the end is `head-moved`, not a pass', async () => {
  let reads = 0;
  const world = { classic: present('A'), checkRuns: [cr('A', 'success')], pr: () => ({ ...PR, head: (reads += 1) >= 2 ? 'c'.repeat(40) : HEAD }) };
  const r = await sim(world).run();
  assert.equal(r.output.verdict, 'head-moved');
  assert.equal(r.exitCode, 1);
});

// A retarget keeps the head but changes which branch's protection decides the required set: the cached one is no longer the right one.
test('the base branch changing mid-wait (same head) => `base-changed` (exit 1), not a verdict from the old required set', async () => {
  const s = sim({ pr: (t) => ({ ...PR, base: t >= 15 ? 'release' : 'main' }), classic: present('A'), checkRuns: [cr('A', null)] });
  const r = await s.run();
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.verdict, 'base-changed');
  assert.equal(r.output.head, HEAD);
  assert.match(r.output.message, /main.*release/);
  assert.deepEqual(s.reads.classic, ['main'], 'no policy read for the new base: the wait restarts');
});

test('the base branch changing only at the final reread before a success => `base-changed`, not a pass', async () => {
  let reads = 0;
  const r = await sim({ classic: present('A'), checkRuns: [cr('A', 'success')], pr: () => ({ ...PR, base: (reads += 1) >= 2 ? 'release' : 'main' }) }).run();
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.verdict, 'base-changed');
});

test('an unchanged base keeps the cached required set: one classic and one rules read over the whole wait', async () => {
  const s = sim({ classic: present('A'), checkRuns: (t) => [cr('A', t < 45 ? null : 'success')] });
  const r = await s.run();
  assert.equal(r.output.verdict, 'passed');
  assert.deepEqual(s.reads.classic, ['main']);
  assert.deepEqual(s.reads.rules, ['main']);
});

// ---- the required set --------------------------------------------------------------------------

test('both policy sources absent => `no-required-checks` (exit 1)', async () => {
  const r = await sim({ classic: { kind: 'absent' }, rules: [] }).run();
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.verdict, 'no-required-checks');
});

test('classic unreadable + rules readable (and the reverse) => `unverified` even when everything reported passes', async () => {
  const ruleset = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci', integration_id: ACTIONS }] } }];
  const runs = [cr('ci', 'success')];
  const a = await sim({ classic: { kind: 'unreadable', reason: 'HTTP 403' }, rules: ruleset, checkRuns: runs, }, { configChecks: ['ci', 'Test integrity'] }).run();
  assert.equal(a.exitCode, 1);
  assert.equal(a.output.verdict, 'unverified');
  assert.match(a.output.message, /classic: HTTP 403/);
  assert.deepEqual(a.output.configChecks.map((c) => [c.name, c.state]), [['ci', 'pass'], ['Test integrity', 'missing']]);
  const b = await sim({ classic: present(pin('ci', ACTIONS)), rules: () => { throw new Error('HTTP 502'); }, checkRuns: runs }).run();
  assert.equal(b.output.verdict, 'unverified');
  assert.match(b.output.message, /rules: HTTP 502/);
  assert.deepEqual(b.output.requiredSource, { classic: 'present', rules: 'unreadable' });
  // a readable source that has a failing check is still reported as failed
  const c = await sim({ classic: { kind: 'unreadable', reason: 'x' }, rules: ruleset, checkRuns: [cr('ci', 'failure')] }).run();
  assert.equal(c.output.verdict, 'failed');
});

test('both sources unreadable => `unverified` straight away, listing the config checks and their states', async () => {
  const s = sim({ classic: { kind: 'unreadable', reason: 'HTTP 403' }, rules: () => { throw new Error('HTTP 403'); }, checkRuns: [cr('ci', 'success')] }, { configChecks: ['ci', 'Hard-stop scan'] });
  const r = await s.run();
  assert.equal(r.output.verdict, 'unverified');
  assert.equal(s.elapsed(), 0);
  assert.deepEqual(r.output.configChecks.map((c) => [c.name, c.state]), [['ci', 'pass'], ['Hard-stop scan', 'missing']]);
});

test('an unreadable source is asked again on the next poll and the union of both sources is required', async () => {
  let asked = 0;
  const ruleset = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'from-rules', integration_id: -1 }] } }];
  const world = {
    classic: () => ((asked += 1) === 1 ? { kind: 'unreadable', reason: 'HTTP 502' } : present('from-classic')),
    rules: ruleset,
    checkRuns: (t) => [cr('from-rules', t < 15 ? null : 'success', { id: 1 }), ...(t >= 30 ? [cr('from-classic', 'success', { id: 2 })] : [])],
  };
  const s = sim(world);
  const r = await s.run();
  assert.equal(r.output.verdict, 'passed', JSON.stringify(r.output));
  assert.equal(s.elapsed(), 30_000, 'once classic answered, its check was required too');
  assert.deepEqual(r.output.checks.map((c) => c.name).sort(), ['from-classic', 'from-rules']);
});

// ---- GitHub read failures ----------------------------------------------------------------------

test('5 reads in a row failing => exit 3 `github`; a success in between resets the count', async () => {
  const dead = sim({ pr: () => { throw new Error('HTTP 502'); }, classic: present('A') });
  const r = await dead.run();
  assert.equal(r.exitCode, 3);
  assert.equal(r.output.verdict, 'github');
  assert.equal(dead.elapsed(), 15_000 * (MAX_READ_FAILURES - 1));
  assert.match(r.output.message, /HTTP 502/);
  let polls = 0;
  const flaky = sim({
    classic: present('A'),
    checkRuns: () => {
      polls += 1;
      if (polls !== 5 && polls <= 8) throw new Error('HTTP 502'); // fails 4, ok once (pending), fails 3 more, then good
      return [cr('A', polls === 5 ? null : 'success')];
    },
  });
  const ok = await flaky.run();
  assert.equal(ok.exitCode, 0, JSON.stringify(ok.output));
});

// ---- the shared protection readers -------------------------------------------------------------

test('readClassicRequired: present (checks + legacy contexts), absent (404 not protected, no required checks), unreadable (anything else)', () => {
  const present_ = readClassicRequired({ protection: () => ({ status: 200, json: fx('protection-main.json') }) }, 'main');
  assert.deepEqual(present_.rows.find((r) => r.context === 'Vercel'), { context: 'Vercel', appId: 8329 });
  assert.deepEqual(present_.rows.find((r) => r.context === 'Test integrity'), { context: 'Test integrity', appId: ACTIONS });
  const legacy = readClassicRequired({ protection: () => ({ status: 200, json: { required_status_checks: { contexts: ['old'], checks: [{ context: 'new', app_id: -1 }] } } }) }, 'main');
  assert.deepEqual(legacy.rows, [{ context: 'new', appId: null }, { context: 'old', appId: null }], '-1 means any app; a context only in the legacy list is any app');
  assert.deepEqual(readClassicRequired({ protection: () => ({ status: 404, reason: 'not-protected', message: 'Branch not protected' }) }, 'main'), { kind: 'absent' });
  assert.deepEqual(readClassicRequired({ protection: () => ({ status: 200, json: { enforce_admins: { enabled: true } } }) }, 'main'), { kind: 'absent' });
  assert.deepEqual(readClassicRequired({ protection: () => ({ status: 200, json: { required_status_checks: { checks: [], contexts: [] } } }) }, 'main'), { kind: 'absent' });
  for (const reply of [{ status: 403, reason: 'permission', message: 'forbidden' }, { status: 404, reason: 'not-found', message: 'Not Found' }]) {
    assert.equal(readClassicRequired({ protection: () => reply }, 'main').kind, 'unreadable', reply.reason);
  }
  const thrown = readClassicRequired({ protection: () => { throw new Error('HTTP 502'); } }, 'main');
  assert.equal(thrown.kind, 'unreadable');
  assert.match(thrown.reason, /HTTP 502/);
});

test('requiredFromRules: an empty list is absent (authoritative); a required_status_checks rule is present with integration ids; junk is unreadable', () => {
  assert.deepEqual(requiredFromRules(fx('rules-empty.json')), { kind: 'absent' });
  assert.deepEqual(requiredFromRules([{ type: 'deletion' }, { type: 'pull_request', parameters: {} }]), { kind: 'absent' });
  const sample = [
    { type: 'required_status_checks', ruleset_source_type: 'Repository', ruleset_id: 1, parameters: { strict_required_status_checks_policy: false, required_status_checks: [{ context: 'ci', integration_id: 15368 }, { context: 'lint' }] } },
    { type: 'required_status_checks', ruleset_id: 2, parameters: { required_status_checks: [{ context: 'e2e', integration_id: 0 }] } },
  ];
  assert.deepEqual(requiredFromRules(sample), { kind: 'present', rows: [{ context: 'ci', appId: 15368 }, { context: 'lint', appId: null }, { context: 'e2e', appId: null }] });
  assert.equal(requiredFromRules({ message: 'x' }).kind, 'unreadable');
  assert.equal(requiredFromRules([{ type: 'required_status_checks', parameters: {} }]).kind, 'unreadable');
});

// ---- a `Cross-model review` failure older than the head's review-complete marker is stale-fail (an already-ready PR, new head) ----

const markerBody = (head = HEAD) => `${REVIEW_COMPLETE_MARKER}\n\`\`\`json\n${JSON.stringify({ contentHash: 'c'.repeat(64), base: 'b'.repeat(40), head, rounds: 1, codexModel: 'gpt-x', modelProofDigest: null })}\n\`\`\`\n`;
const marker = (created_at, head = HEAD, over = {}) => ({ id: ++seq, created_at, body: markerBody(head), user: { login: 'someone' }, ...over });
const review = (state, created_at) => st('Cross-model review', state, 'github-actions[bot]', { created_at });
const reviewWorld = (over) => ({ classic: present(pin('Cross-model review', ACTIONS)), timeline: readyTimeline, ...over });
// ready 12:00:00; the guards run posts the failure (T1) before the marker (T2) is posted; the guards recheck re-posts (T3)
const T1 = '2026-01-01T12:01:00Z';
const T2 = '2026-01-01T12:01:30Z';
const T3 = '2026-01-01T12:02:00Z';

test('a review failure older than the head\'s marker is stale-fail: the wait goes on until the guards re-post', async () => {
  const s = sim(reviewWorld({
    statuses: (t) => [{ ...review('failure', T1), id: 1 }, ...(t >= 120 ? [{ ...review('success', T3), id: 2 }] : [])],
    reviewMarkers: [marker(T2)],
  }));
  const r = await s.run();
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.equal(r.output.verdict, 'passed');
  assert.equal(s.elapsed(), 120_000);
  assert.ok(s.progress.some((l) => /Cross-model review=stale-fail/.test(l)));
});

test('a review failure posted after the marker is fresh: failed at once', async () => {
  const s = sim(reviewWorld({ statuses: [review('failure', T3)], reviewMarkers: [marker(T2)] }));
  const r = await s.run();
  assert.equal(r.output.verdict, 'failed');
  assert.equal(s.elapsed(), 0);
  assert.equal(r.output.checks[0].state, 'fail');
});

test('a marker for another head is ignored: the failure is fresh', async () => {
  const s = sim(reviewWorld({ statuses: [review('failure', T1)], reviewMarkers: [marker(T2, 'd'.repeat(40))] }));
  const r = await s.run();
  assert.equal(r.output.verdict, 'failed');
  assert.equal(s.elapsed(), 0);
});

test('a comment that is not a review-complete record is ignored', async () => {
  const s = sim(reviewWorld({ statuses: [review('failure', T1)], reviewMarkers: [{ id: 1, created_at: T2, body: 'looks good, ship it' }, { id: 2, created_at: T2, body: REVIEW_COMPLETE_MARKER + '\nno record' }] }));
  assert.equal((await s.run()).output.verdict, 'failed');
  assert.equal(s.elapsed(), 0);
});

test('an unreadable comments reader leaves today\'s verdict (ready time only)', async () => {
  const s = sim(reviewWorld({ statuses: [review('failure', T1)], reviewMarkers: () => { throw new Error('HTTP 502'); } }));
  const r = await s.run();
  assert.equal(r.output.verdict, 'failed');
  assert.equal(s.elapsed(), 0);
  assert.ok(s.reads.markers >= 1, 'the reader was asked');
  // a reader that is absent altogether behaves the same
  const none = sim({ classic: present(pin('Cross-model review', ACTIONS)), timeline: readyTimeline, statuses: [review('failure', T1)] });
  assert.equal((await none.run()).output.verdict, 'failed');
  assert.equal(none.elapsed(), 0);
});

test('a review failure never re-posted stands as failed at the appear deadline, marked as predating', async () => {
  const s = sim(reviewWorld({ statuses: [review('failure', T1)], reviewMarkers: [marker(T2)] }));
  const r = await s.run();
  assert.equal(r.output.verdict, 'failed');
  assert.equal(s.elapsed(), 300_000);
  assert.match(r.output.message, /Cross-model review=fail .*\(result predates ready\)/);
  assert.equal(r.output.checks[0].state, 'stale-fail');
});

test('a marker first visible in the pre-report re-read is seen: the wait goes on, then passes on the re-post', async () => {
  const s = sim(reviewWorld({
    statuses: (t) => [{ ...review('failure', T1), id: 1 }, ...(t >= 120 ? [{ ...review('success', T3), id: 2 }] : [])],
    reviewMarkers: (t, n) => (n >= 2 ? [marker(T2)] : []),
  }));
  const r = await s.run();
  assert.equal(r.output.verdict, 'passed', JSON.stringify(r.output));
  assert.equal(s.elapsed(), 120_000);
});

test('a failure created at the same instant as the marker is NOT stale (strict <)', async () => {
  const s = sim(reviewWorld({ statuses: [review('failure', T2)], reviewMarkers: [marker(T2)] }));
  assert.equal((await s.run()).output.verdict, 'failed');
  assert.equal(s.elapsed(), 0);
});

test('a marker with an invalid created_at is ignored: the ready-time classification stands', async () => {
  const fresh = sim(reviewWorld({ statuses: [review('failure', T1)], reviewMarkers: [marker('not a date')] }));
  assert.equal((await fresh.run()).output.verdict, 'failed');
  assert.equal(fresh.elapsed(), 0);
  // an invalid NEWER marker does not turn the failure fresh or stale, and an older valid one still dates it
  const older = sim(reviewWorld({ statuses: [review('failure', T1)], reviewMarkers: [marker(T2), marker(undefined)] }));
  assert.equal((await older.run()).output.verdict, 'failed');
  assert.equal(older.elapsed(), 300_000, 'the valid marker still makes it stale');
  // an already-stale (pre-ready) failure stays stale whatever the markers say
  const stale = sim(reviewWorld({ statuses: [review('failure', '2026-01-01T11:00:00Z')], reviewMarkers: [marker('garbage')] }));
  assert.equal((await stale.run()).output.checks[0].state, 'stale-fail');
});

test('the marker only dates the review context: another status context, and a check run, are unaffected; no read is made for them', async () => {
  const other = sim({ classic: present('Test integrity'), timeline: readyTimeline, statuses: [st('Test integrity', 'failure', 'github-actions[bot]', { created_at: T1 })], reviewMarkers: [marker(T2)] });
  const a = await other.run();
  assert.equal(a.output.verdict, 'failed');
  assert.equal(other.elapsed(), 0);
  assert.equal(other.reads.markers, 0, 'lazy: never read for another context');
  const run = sim({ classic: present('ci'), timeline: readyTimeline, checkRuns: [cr('ci', 'failure', { check_suite: { id: 4 } })], suiteRuns: () => () => [{ created_at: T1 }], reviewMarkers: [marker(T2)] });
  assert.equal((await run.run()).output.verdict, 'failed');
  assert.equal(run.elapsed(), 0);
  assert.equal(run.reads.markers, 0);
  // a passing review status never reads the comments either
  const ok = sim(reviewWorld({ statuses: [review('success', T1)], reviewMarkers: [marker(T2)] }));
  assert.equal((await ok.run()).exitCode, 0);
  assert.equal(ok.reads.markers, 0);
});

test('a ready-era run still holds a stale review failure past the appear window up to --timeout (existing holder rule)', async () => {
  const s = sim(reviewWorld({
    statuses: [review('failure', T1)], reviewMarkers: [marker(T2)],
    checkRuns: [cr('other', 'in_progress', { status: 'in_progress', conclusion: null, started_at: '2026-01-01T12:00:05Z' })],
  }), { timeoutMs: 600_000 });
  const r = await s.run();
  assert.equal(r.output.verdict, 'timeout');
  assert.equal(s.elapsed(), 600_000);
  assert.equal(r.output.heldBy.kind, 'check-run');
});

// ---- R1-F1 (#251): a failure posted just after the marker by a guards run that STARTED before it is still stale ----

const RUN_URL = (id, tail = '') => `https://github.com/acme/widgets/actions/runs/${id}${tail}`;
const reviewAt = (state, created_at, target_url, id) => ({ ...review(state, created_at), target_url, ...(id === undefined ? {} : { id }) });
const T2_PLUS_3 = '2026-01-01T12:01:33Z';
const BEFORE_MARKER = '2026-01-01T12:01:10Z';
const AFTER_MARKER = '2026-01-01T12:01:40Z';
const lateWorld = (over) => reviewWorld({
  statuses: (t) => [reviewAt('failure', T2_PLUS_3, RUN_URL(555, '/job/9'), 1), ...(t >= 120 ? [{ ...review('success', T3), id: 2 }] : [])],
  reviewMarkers: [marker(T2)],
  ...over,
});

test('R1-F1: a failure created 3 s after the marker by a run that started before it is stale: the wait goes on to the re-post', async () => {
  const s = sim(lateWorld({ workflowRun: { id: 555, run_started_at: BEFORE_MARKER, created_at: BEFORE_MARKER } }));
  const r = await s.run();
  assert.equal(r.output.verdict, 'passed', JSON.stringify(r.output));
  assert.equal(s.elapsed(), 120_000);
  assert.deepEqual([...new Set(s.reads.runs)], ['555'], 'the run id was parsed from the target url, job suffix ignored');
  assert.ok(s.progress.some((l) => /Cross-model review=stale-fail/.test(l)));
});

test('R1-F1: the run read falls back to created_at when run_started_at is absent', async () => {
  const s = sim(lateWorld({ workflowRun: { id: 555, created_at: BEFORE_MARKER } }));
  assert.equal((await s.run()).output.verdict, 'passed');
  assert.equal(s.elapsed(), 120_000);
});

test('R1-F1: the same failure whose run started after the marker is fresh: failed at once', async () => {
  const s = sim(lateWorld({ workflowRun: { id: 555, run_started_at: AFTER_MARKER, created_at: AFTER_MARKER } }));
  const r = await s.run();
  assert.equal(r.output.verdict, 'failed');
  assert.equal(s.elapsed(), 0);
});

test('R1-F1: a run that started at the marker instant is not before it (strict <)', async () => {
  const s = sim(lateWorld({ workflowRun: { id: 555, run_started_at: T2 } }));
  assert.equal((await s.run()).output.verdict, 'failed');
  assert.equal(s.elapsed(), 0);
});

test('R1-F1: an unreadable run, an unreadable start, or no run reader leaves the created_at verdict (failed at once)', async () => {
  for (const workflowRun of [() => { throw new Error('HTTP 404'); }, { id: 555 }, { id: 555, run_started_at: 'not a date' }, null]) {
    const s = sim(lateWorld({ workflowRun }));
    assert.equal((await s.run()).output.verdict, 'failed', String(workflowRun));
    assert.equal(s.elapsed(), 0);
  }
  const none = sim(lateWorld({}));
  assert.equal((await none.run()).output.verdict, 'failed');
  assert.equal(none.elapsed(), 0);
});

test('R1-F1: a target_url that is not an Actions run is not read: the created_at verdict stands', async () => {
  for (const url of ['https://vercel.com/acme/deploy/abc', 'https://github.com/acme/widgets/actions', 'https://github.com/acme/widgets/actions/runs/abc', undefined, null]) {
    const s = sim(lateWorld({
      statuses: [reviewAt('failure', T2_PLUS_3, url)],
      workflowRun: { id: 555, run_started_at: BEFORE_MARKER },
    }));
    assert.equal((await s.run()).output.verdict, 'failed', String(url));
    assert.equal(s.elapsed(), 0);
    assert.deepEqual(s.reads.runs, [], String(url));
  }
});

test('R1-F1: the run is not read for another context, or without a marker, and a run-started stale failure never re-posted stands as failed at the deadline', async () => {
  const other = sim({ classic: present(pin('Static guards', ACTIONS)), timeline: readyTimeline, statuses: [{ ...st('Static guards', 'failure'), created_at: T2_PLUS_3, target_url: RUN_URL(555) }], reviewMarkers: [marker(T2)], workflowRun: { run_started_at: BEFORE_MARKER } });
  assert.equal((await other.run()).output.verdict, 'failed');
  assert.deepEqual(other.reads.runs, []);
  const noMarker = sim(reviewWorld({ statuses: [reviewAt('failure', T2_PLUS_3, RUN_URL(555))], reviewMarkers: [], workflowRun: { run_started_at: BEFORE_MARKER } }));
  assert.equal((await noMarker.run()).output.verdict, 'failed');
  assert.deepEqual(noMarker.reads.runs, []);
  const never = sim(reviewWorld({ statuses: [reviewAt('failure', T2_PLUS_3, RUN_URL(555))], reviewMarkers: [marker(T2)], workflowRun: { run_started_at: BEFORE_MARKER } }));
  const r = await never.run();
  assert.equal(r.output.verdict, 'failed');
  assert.equal(never.elapsed(), 300_000);
  assert.equal(r.output.checks[0].state, 'stale-fail');
});

test('R1-F1: the run is read once per poll (memoised), not once per status evaluation', async () => {
  // the pinned and the unpinned Cross-model review are two identities (keyOf), so each poll evaluates the same status twice
  const s = sim(lateWorld({
    classic: present(pin('Cross-model review', ACTIONS), 'Cross-model review'),
    workflowRun: { id: 555, run_started_at: BEFORE_MARKER },
  }));
  assert.equal((await s.run()).output.verdict, 'passed');
  // 8 polls (0..105 s) read the run once each with the memo; without it each poll reads twice (16)
  assert.deepEqual([...new Set(s.reads.runs)], ['555']);
  assert.equal(s.reads.runs.length, 8, String(s.reads.runs.length));
});

// ---- a required check pending only as a commit status holds the wait (#214 residual, #190) ---------------------------------------

test('a required check pending as a commit status (no run) holds an absent check past the appear window: timeout with heldBy.kind status, not missing', async () => {
  const s = sim({
    classic: present('check A', 'check B'), timeline: readyTimeline,
    statuses: [st('check A', 'pending', 'github-actions[bot]', { id: 7, created_at: '2026-01-01T12:00:10Z', target_url: 'https://ci.example/a' })],
  }, { timeoutMs: 900_000 });
  const r = await s.run();
  assert.equal(r.output.verdict, 'timeout', JSON.stringify(r.output));
  assert.equal(s.elapsed(), 900_000, 'held to --timeout, not given up at the 300s appear deadline');
  assert.equal(r.output.heldBy.kind, 'status');
  assert.equal(r.output.heldBy.name, 'check A');
  assert.equal(r.output.heldBy.status, 'pending');
  assert.ok(s.progress.some((l) => /still running/.test(l) && /check A/.test(l)), s.progress.join(' | '));
});

test('the pending status turns success and the absent check appears: passed', async () => {
  const s = sim({
    classic: present('check A', 'check B'), timeline: readyTimeline,
    statuses: (t) => [st('check A', t < 400 ? 'pending' : 'success', 'github-actions[bot]', { id: t < 400 ? 7 : 8, created_at: '2026-01-01T12:00:10Z' })],
    checkRuns: (t) => (t >= 400 ? [cr('check B', 'success')] : []),
  });
  const r = await s.run();
  assert.equal(r.output.verdict, 'passed', JSON.stringify(r.output));
  assert.equal(r.output.heldBy.kind, 'status');
});

test('control: nothing pending and nothing running still ends `missing` at the appear deadline', async () => {
  const s = sim({
    classic: present('check A', 'check B'), timeline: readyTimeline,
    statuses: [st('check A', 'success', 'github-actions[bot]', { created_at: '2026-01-01T12:00:10Z' })],
  });
  const r = await s.run();
  assert.equal(r.output.verdict, 'missing');
  assert.equal(s.elapsed(), 300_000);
  assert.equal(r.output.heldBy, undefined);
});

test('#214 shape: queued shards plus a missing `test (windows)` aggregate are held by the check run, never `missing`', async () => {
  const shards = [1, 2, 3].map((n) => cr(`test (windows ${n}/3)`, null, { status: 'queued', check_suite: { id: 9 } }));
  const s = sim({
    classic: present('test (ubuntu)', 'test (windows)'), timeline: readyTimeline,
    checkRuns: [cr('test (ubuntu)', 'success'), ...shards],
    suiteRuns: () => () => [{ created_at: '2026-01-01T12:00:05Z' }],
  }, { timeoutMs: 900_000 });
  const r = await s.run();
  assert.equal(r.output.verdict, 'timeout', JSON.stringify(r.output));
  assert.equal(r.output.heldBy.kind, 'check-run');
  assert.match(r.output.heldBy.name, /^test \(windows \d\/3\)$/);
});

// ---- a conflicting PR runs no pull_request workflow: say so instead of `missing` (#471) ----------------------------------------

const MERGEABLE = (name) => fx(`pr-mergeable-${name}.json`); // gh pr view --json mergeable,mergeStateStatus, captured shapes

test('#471: required checks that never appeared on a CONFLICTING PR end as `conflicting` with the remedy, not `missing`', async () => {
  const s = sim({ classic: present('A', 'B'), checkRuns: [cr('A', 'success')], mergeable: MERGEABLE('conflicting') });
  const r = await s.run();
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.verdict, 'conflicting');
  assert.equal(s.elapsed(), 300_000, 'only after the appear window, like missing');
  assert.equal(r.output.message, 'merge conflict with main: merge the base, then run the resolution round');
  assert.deepEqual(r.output.mergeState, { mergeable: 'CONFLICTING', state: 'DIRTY' });
  assert.equal(r.output.checks.find((c) => c.name === 'B').state, 'missing');
});

test('#471: a draft-era-skipped required check on a DIRTY PR is `conflicting` too (stale-skipped is the other absence verdict)', async () => {
  const s = sim({ ...lateAggregate({ appearAt: 99999, shardDoneAt: 0 }), mergeable: { mergeable: null, mergeStateStatus: 'DIRTY' } });
  const r = await s.run();
  assert.equal(r.output.verdict, 'conflicting');
  assert.equal(s.elapsed(), 300_000);
  assert.match(r.output.message, /^merge conflict with main: merge the base/);
});

test('#471: mergeable still being computed is re-read once after one interval inside the wait loop: CONFLICTING then => conflicting', async () => {
  const s = sim({ classic: present('A'), mergeable: (t, n) => (n === 1 ? MERGEABLE('unknown') : MERGEABLE('conflicting')) });
  const r = await s.run();
  assert.equal(r.output.verdict, 'conflicting');
  assert.equal(s.reads.mergeable, 2);
  assert.equal(s.elapsed(), 315_000, 'one extra interval, no more');
});

test('#471: mergeable that stays unknown is never waited on forever: the second read falls back to `missing`', async () => {
  const s = sim({ classic: present('A'), mergeable: MERGEABLE('unknown') });
  const r = await s.run();
  assert.equal(r.output.verdict, 'missing');
  assert.equal(s.reads.mergeable, 2);
  assert.equal(s.elapsed(), 315_000);
});

test('#471: a mergeable PR, an unreadable mergeability, and a command without the reader all keep `missing` (never a guess)', async () => {
  const clean = sim({ classic: present('A'), mergeable: MERGEABLE('clean') });
  assert.equal((await clean.run()).output.verdict, 'missing');
  assert.equal(clean.reads.mergeable, 1);
  const broken = sim({ classic: present('A'), mergeable: () => { throw new Error('HTTP 502'); } });
  assert.equal((await broken.run()).output.verdict, 'missing');
  const none = sim({ classic: present('A') });
  assert.equal((await none.run()).output.verdict, 'missing');
});

test('#471: mergeability is only read for an absence verdict: a pass and a failure never read it', async () => {
  const pass = sim({ classic: present('A'), checkRuns: [cr('A', 'success')], mergeable: MERGEABLE('conflicting') });
  assert.equal((await pass.run()).output.verdict, 'passed');
  const fail = sim({ classic: present('A'), checkRuns: [cr('A', 'failure')], mergeable: MERGEABLE('conflicting') });
  assert.equal((await fail.run()).output.verdict, 'failed');
  assert.equal(pass.reads.mergeable + fail.reads.mergeable, 0);
});

test('#471 R1-F2: a draft-era failure that no ready-era run replaced, on a CONFLICTING PR, is `conflicting` (no workflow ran), not `failed`', async () => {
  const world = (mergeable) => ({
    classic: present('A'), timeline: readyTimeline, mergeable,
    checkRuns: [cr('A', 'failure', { id: 1, check_suite: { id: 9 } })],
    suiteRuns: () => () => [{ created_at: '2026-01-01T11:00:00Z', run_started_at: '2026-01-01T11:00:00Z' }],
  });
  const s = sim(world(MERGEABLE('conflicting')));
  const r = await s.run();
  assert.equal(r.output.verdict, 'conflicting', JSON.stringify(r.output));
  assert.equal(s.elapsed(), 300_000);
  assert.equal(s.reads.mergeable, 1);
  // a mergeable PR keeps the stale failure: failed, as before
  const clean = await sim(world(MERGEABLE('clean'))).run();
  assert.equal(clean.output.verdict, 'failed');
  assert.match(clean.output.message, /result predates ready/);
});

// ---- ci.merge_checks: checks the repo's own merge command requires although protection does not (#471, item 27) ----------------

test('merge_checks: a pending merge check holds the wait like a required one, then passes; it is listed in checks with its source', async () => {
  const s = sim({
    classic: present('A'),
    checkRuns: (t) => [cr('A', 'success', { id: 1 }), cr('Replay from zero', t < 45 ? null : 'success', { id: 2 })],
  }, { mergeChecks: ['Replay from zero'] });
  const r = await s.run();
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.equal(r.output.verdict, 'passed');
  assert.equal(s.elapsed(), 45_000, 'not at the first poll, where only the required check had passed');
  assert.deepEqual(r.output.checks.map((c) => [c.name, c.state, c.source]), [['A', 'pass', undefined], ['Replay from zero', 'pass', 'merge_checks']]);
  assert.ok(s.progress.some((l) => /Replay from zero=pending/.test(l)), s.progress.join(' | '));
});

test('merge_checks: a failing merge check fails the wait at once, naming it; without the option it still fails, as an unrequired check (#1186)', async () => {
  const world = { classic: present('A'), checkRuns: [cr('A', 'success'), cr('Replay from zero', 'failure')] };
  const withIt = await sim(world, { mergeChecks: ['Replay from zero'] }).run();
  assert.equal(withIt.exitCode, 1);
  assert.equal(withIt.output.verdict, 'failed');
  assert.match(withIt.output.message, /Replay from zero=fail/);
  assert.equal(withIt.output.failures[0].source, 'merge_checks');
  const without = await sim(world).run();
  assert.equal(without.output.verdict, 'failed');
  assert.equal(without.output.failures[0].source, 'unrequired');
});

test('merge_checks (R1-F3): a merge check with no producer at all (a path-filtered workflow that did not run) is not owed: passed at the appear deadline with notOwed, never `missing`', async () => {
  const s = sim({ classic: present('A'), checkRuns: [cr('A', 'success')] }, { mergeChecks: ['Replay from zero'] });
  const r = await s.run();
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.equal(r.output.verdict, 'passed');
  assert.equal(s.elapsed(), 300_000, 'not before the appear window: its workflow may still be starting');
  assert.deepEqual(r.output.notOwed, ['Replay from zero']);
  assert.deepEqual(r.output.checks.map((c) => c.name), ['A'], 'not listed among the checks');
});

test('merge_checks (R1-F3): a merge check with no producer does not end the wait while a required check is still pending, or a run on the head could still produce it', async () => {
  const pending = sim({ classic: present('A'), checkRuns: (t) => [cr('A', t < 400 ? null : 'success', { id: 1 })] }, { mergeChecks: ['Replay from zero'] });
  const r = await pending.run();
  assert.equal(r.output.verdict, 'passed');
  assert.equal(pending.elapsed(), 405_000);
  assert.deepEqual(r.output.notOwed, ['Replay from zero']);
  const running = sim({
    classic: present('A'), checkRuns: [cr('A', 'success')],
    headRuns: () => [{ id: 7, name: 'Replay', status: 'in_progress', created_at: '2026-01-01T00:05:00Z', html_url: 'https://github.example/w/7' }],
  }, { mergeChecks: ['Replay from zero'] });
  assert.equal((await running.run()).output.verdict, 'timeout', 'a run still going on the head holds the wait to --timeout');
});

test('merge_checks (R2-B1): --wait-all with a failed required check and a merge check with no producer ends `failed` once the merge check is notOwed, never `passed`', async () => {
  const s = sim({ classic: present('A'), checkRuns: [cr('A', 'failure', { id: 1 })] }, { mergeChecks: ['Replay from zero'], waitAll: true });
  const r = await s.run();
  assert.equal(r.exitCode, 1, JSON.stringify(r.output));
  assert.equal(r.output.verdict, 'failed');
  assert.equal(r.output.ok, false);
  assert.match(r.output.message, /A=fail/);
  assert.deepEqual(r.output.failures.map((f) => f.name), ['A']);
  assert.deepEqual(r.output.notOwed, ['Replay from zero'], 'the wait established the merge check is not owed: a failed result says so');
  assert.deepEqual(r.output.checks.map((c) => c.name), ['A'], 'the not-owed merge check is not listed as a missing check');
});

test('merge_checks (R1-F3): no notOwed field when every merge check reported', async () => {
  const r = await sim({ classic: present('A'), checkRuns: [cr('A', 'success'), cr('Replay from zero', 'success')] }, { mergeChecks: ['Replay from zero'] }).run();
  assert.equal('notOwed' in r.output, false);
});

test('merge_checks: skipped semantics match required checks: a draft-era skip waits (stale-skipped at the deadline), a ready-era skip is done', async () => {
  const world = (suiteCreated) => ({
    classic: present('A'), timeline: readyTimeline,
    checkRuns: [cr('A', 'success', { id: 1 }), cr('Replay from zero', 'skipped', { id: 2, check_suite: { id: 9 } })],
    suiteRuns: () => () => [{ created_at: suiteCreated }],
  });
  const stale = sim(world('2026-01-01T11:00:00Z'), { mergeChecks: ['Replay from zero'] });
  const a = await stale.run();
  assert.equal(a.output.verdict, 'stale-skipped');
  assert.equal(stale.elapsed(), 300_000);
  const fresh = await sim(world('2026-01-01T12:00:05Z'), { mergeChecks: ['Replay from zero'] }).run();
  assert.equal(fresh.output.verdict, 'passed', JSON.stringify(fresh.output));
  assert.equal(fresh.output.checks.find((c) => c.name === 'Replay from zero').state, 'fresh-skip');
});

test('merge_checks: a name that is already required is not waited on twice; an unreadable policy is still `unverified` straight away', async () => {
  const dup = await sim({ classic: present('A'), checkRuns: [cr('A', 'success')] }, { mergeChecks: ['A'] }).run();
  assert.deepEqual(dup.output.checks.map((c) => c.name), ['A']);
  const s = sim({ classic: { kind: 'unreadable', reason: 'HTTP 403' }, rules: () => { throw new Error('HTTP 403'); }, checkRuns: [cr('A', 'success')] }, { configChecks: ['A', 'Replay from zero'], mergeChecks: ['Replay from zero'] });
  const r = await s.run();
  assert.equal(r.output.verdict, 'unverified');
  assert.equal(s.elapsed(), 0);
});

test('merge_checks: they never turn `no-required-checks` into a wait (protection absent stays its own verdict)', async () => {
  const r = await sim({ classic: { kind: 'absent' }, rules: [], checkRuns: [cr('Replay from zero', 'success')] }, { mergeChecks: ['Replay from zero'] }).run();
  assert.equal(r.output.verdict, 'no-required-checks');
});

// ---- run-e2e PRs: a non-required check still running or red on the head is reported, so `passed` never hides it (#471) ----------------

const E2E = { e2eLabel: 'run-e2e' };
const e2ePr = (labels) => ({ ...PR, labels });

test('e2e label: `passed` lists a still-running non-required check as others [{name, status, url}]; required and green ones are left out', async () => {
  const s = sim({
    pr: PR, classic: present('A'), labels: ['run-e2e', 'x'],
    checkRuns: [cr('A', 'success', { id: 1 }), cr('Playwright suite', null, { id: 2, html_url: 'https://github.example/runs/pw' }), cr('Vercel preview', 'success', { id: 3 })],
  }, E2E);
  const r = await s.run();
  assert.equal(r.exitCode, 0);
  assert.equal(r.output.verdict, 'passed');
  assert.deepEqual(r.output.others, [{ name: 'Playwright suite', status: 'in_progress', url: 'https://github.example/runs/pw' }]);
  assert.match(r.output.message, /Playwright suite/);
  assert.equal(s.reads.labels, 0, 'the label is no longer read (#743)');
});

test('e2e label: a current failed non-required check ends the wait failed (#1186; it used to be passed with others); a cancelled one with no newer run does too (#1210); a pending status is only listed in others', async () => {
  const red = await sim({
    classic: present('A'), labels: ['run-e2e'],
    checkRuns: [cr('A', 'success', { id: 1 }), cr('Playwright suite', 'failure', { id: 2, html_url: 'https://github.example/runs/pw' })],
    statuses: [st('deploy/e2e', 'pending', 'x', { target_url: 'https://github.example/s/1' })],
  }, E2E).run();
  assert.equal(red.output.verdict, 'failed');
  assert.deepEqual(red.output.failures.map((f) => [f.name, f.source]), [['Playwright suite', 'unrequired']]);
  const s = sim({
    classic: present('A'), labels: ['run-e2e'],
    checkRuns: [cr('A', 'success', { id: 1 }), cr('Playwright suite', 'cancelled', { id: 2, html_url: 'https://github.example/runs/pw' })],
    statuses: [st('deploy/e2e', 'pending', 'x', { target_url: 'https://github.example/s/1' })],
  }, E2E);
  const r = await s.run();
  assert.equal(r.output.verdict, 'failed');
  assert.deepEqual(r.output.failures.map((f) => [f.name, f.state, f.source]), [['Playwright suite', 'cancelled', 'unrequired']]);
  const pending = await sim({
    classic: present('A'), labels: ['run-e2e'],
    checkRuns: [cr('A', 'success', { id: 1 }), cr('Playwright suite', 'success', { id: 2 })],
    statuses: [st('deploy/e2e', 'pending', 'x', { target_url: 'https://github.example/s/1' })],
  }, E2E).run();
  assert.equal(pending.output.verdict, 'passed');
  assert.deepEqual(pending.output.others, [{ name: 'deploy/e2e', status: 'pending', url: 'https://github.example/s/1' }]);
});

test('e2e label: a re-run decides (highest id): a green re-run of a red suite is not listed; an empty `others` is still reported on a labelled PR', async () => {
  const s = sim({
    classic: present('A'), labels: ['run-e2e'],
    checkRuns: [cr('A', 'success', { id: 1 }), cr('Playwright suite', 'failure', { id: 2 }), cr('Playwright suite', 'success', { id: 3 })],
  }, E2E);
  const r = await s.run();
  assert.deepEqual(r.output.others, []);
  assert.equal(r.output.message, undefined);
});

test('e2e label (R1-B1): a green check run and a pending / cancelled-like commit status of the same name are separate producers: the status is still listed; a failed one fails the wait (#1186)', async () => {
  const failed = await sim({
    classic: present('A'), labels: ['run-e2e'],
    checkRuns: [cr('A', 'success', { id: 1 }), cr('deploy/e2e', 'success', { id: 2 })],
    statuses: [st('deploy/e2e', 'failure', 'x', { target_url: 'https://github.example/s/9' })],
  }, E2E).run();
  assert.equal(failed.output.verdict, 'failed');
  for (const state of ['pending']) {
    const s = sim({
      classic: present('A'), labels: ['run-e2e'],
      checkRuns: [cr('A', 'success', { id: 1 }), cr('deploy/e2e', 'success', { id: 2 })],
      statuses: [st('deploy/e2e', state, 'x', { target_url: 'https://github.example/s/9' })],
    }, E2E);
    const r = await s.run();
    assert.equal(r.output.verdict, 'passed');
    assert.deepEqual(r.output.others, [{ name: 'deploy/e2e', status: state, url: 'https://github.example/s/9' }], state);
  }
});

test('e2e label (R1-F1): a newer skipped no-op run of the suite does not hide the older run that is still running (listed) or failed (fails the wait); a name with only skipped runs stays unlisted', async () => {
  const red = await sim({
    classic: present('A'), labels: ['run-e2e'],
    checkRuns: [cr('A', 'success', { id: 1 }), cr('Playwright suite', 'failure', { id: 2, html_url: 'https://github.example/runs/real' }), cr('Playwright suite', 'skipped', { id: 3 })],
  }, E2E).run();
  assert.equal(red.output.verdict, 'failed');
  assert.equal(red.output.failures[0].url, 'https://github.example/runs/real');
  for (const [conclusion, status] of [[null, 'in_progress']]) {
    const r = await sim({
      classic: present('A'), labels: ['run-e2e'],
      checkRuns: [cr('A', 'success', { id: 1 }), cr('Playwright suite', conclusion, { id: 2, html_url: 'https://github.example/runs/real' }), cr('Playwright suite', 'skipped', { id: 3 })],
    }, E2E).run();
    assert.deepEqual(r.output.others, [{ name: 'Playwright suite', status, url: 'https://github.example/runs/real' }], status);
  }
  const onlySkipped = await sim({ classic: present('A'), labels: ['run-e2e'], checkRuns: [cr('A', 'success', { id: 1 }), cr('Playwright suite', 'skipped', { id: 2 })] }, E2E).run();
  assert.deepEqual(onlySkipped.output.others, []);
});

// A run-e2e PR whose required checks are green returned `passed` with the Playwright suite still running; the hand-off then needed the same ci-wait job re-run by hand every few minutes.
// ci-wait keeps polling until no `others` entry is running (#743: the default, --wait-others is kept for compatibility).
test('e2e label + waitOthers: a still-running non-required check is waited for, with or without the option; a red one ends the wait failed at once (#1186)', async () => {
  const world = (suite) => ({ classic: present('A'), labels: ['run-e2e'], checkRuns: (t) => [cr('A', 'success', { id: 1 }), suite(t)] });
  const running = (t) => (t < 100 ? cr('Playwright suite', null, { id: 2 }) : cr('Playwright suite', 'success', { id: 2 }));
  const waited = sim(world(running), { ...E2E, waitOthers: true });
  const w = await waited.run();
  assert.equal(w.output.verdict, 'passed');
  assert.deepEqual(w.output.others, []);
  assert.ok(waited.elapsed() >= 100_000, 'it polled until the suite finished');
  const plain = sim(world(running), E2E);
  const p = await plain.run();
  assert.deepEqual(p.output.others, []); // #743: waited for without the option too (was: the first read answered with 1 running entry, elapsed 0)
  assert.ok(plain.elapsed() >= 100_000);
  const red = sim(world(() => cr('Playwright suite', 'failure', { id: 2 })), { ...E2E, waitOthers: true });
  const r = await red.run();
  assert.equal(r.output.verdict, 'failed');
  assert.equal(r.output.failures[0].source, 'unrequired');
  assert.equal(red.elapsed(), 0);
  const stuck = sim(world(() => cr('Playwright suite', null, { id: 2 })), { ...E2E, waitOthers: true, timeoutMs: 60_000 });
  const s = await stuck.run();
  assert.equal(s.output.others[0].status, 'in_progress', 'at the limit the running entry is still reported, never hidden');
});

// A red `others` entry is a failure that is not current (a current one ends the wait `failed`, see #1186): here a draft-era failure never re-run.
const draftFail = (name, over = {}) => cr(name, 'failure', { completed_at: PRE, ...over });

test('others (#743): no label on the PR, or no ci.e2e_label configured, makes no difference: others is reported either way and no label is read', async () => {
  const world = { classic: present('A'), timeline: readyTimeline, checkRuns: [cr('A', 'success'), draftFail('Playwright suite')] };
  const unlabelled = sim({ ...world, labels: ['bug'] }, E2E);
  const a = await unlabelled.run();
  assert.equal(a.output.verdict, 'passed');
  assert.deepEqual(a.output.others.map((o) => o.name), ['Playwright suite']);
  const unconfigured = sim({ ...world, labels: ['run-e2e'] });
  const b = await unconfigured.run();
  assert.deepEqual(b.output.others.map((o) => o.name), ['Playwright suite']);
  assert.equal(unlabelled.reads.labels + unconfigured.reads.labels, 0);
});

// The label read is gone (#743): a label reader that fails can no longer turn a pass into `github` or hide `others`.
test('others (#743): a failing label reader is never called, so it cannot end the wait as github or hide others', async () => {
  const world = { classic: present('A'), timeline: readyTimeline, checkRuns: [cr('A', 'success'), draftFail('Playwright suite')] };
  const broken = sim({ ...world, labels: () => { throw new Error('HTTP 502'); } }, E2E);
  const b = await broken.run();
  assert.equal(b.output.verdict, 'passed');
  assert.deepEqual(b.output.others.map((o) => o.name), ['Playwright suite']);
  assert.equal(broken.reads.labels, 0);
});

// ---- non-required path-triggered checks, on every PR (#743): no e2e label needed ----------------------------------------------

// Catches: the merge ask reaching the owner while the SQL test arms / Playwright suite (non-required, path-triggered) still run,
// because ci-wait answered `passed` on an unlabelled PR as soon as the required checks were green.
test('others (#743): an unlabelled PR with green required checks keeps waiting while a non-required check runs, then passes with others: []', async () => {
  const s = sim({
    classic: present('A'),
    checkRuns: (t) => [cr('A', 'success', { id: 1 }), t < 100 ? cr('SQL arms', null, { id: 2 }) : cr('SQL arms', 'success', { id: 2 })],
  });
  const r = await s.run();
  assert.equal(r.output.verdict, 'passed');
  assert.deepEqual(r.output.others, []);
  assert.ok(s.elapsed() >= 100_000, 'it polled until the non-required check finished');
  // Catches (R3-F1): the confirming re-read running on every poll while a non-Actions entry keeps the wait open (doubling the reads for up to an hour): 8 polls (0..105 s) + one re-read before the verdict.
  assert.equal(s.reads.checkRuns, 9);
});

// Catches: a stuck optional check hanging the wait forever (the timeout still ends it, with the entry reported).
test('others (#743): a non-required check still running at --timeout ends as passed with that entry in others and the restart-then-name-it message', async () => {
  const s = sim({ classic: present('A'), checkRuns: [cr('A', 'success', { id: 1 }), cr('SQL arms', null, { id: 2, html_url: 'https://github.example/runs/sql' })] }, { timeoutMs: 60_000 });
  const r = await s.run();
  assert.equal(r.output.verdict, 'passed');
  assert.deepEqual(r.output.others, [{ name: 'SQL arms', status: 'in_progress', url: 'https://github.example/runs/sql' }]);
  assert.match(r.output.message, /SQL arms=in_progress/);
  assert.match(r.output.message, /still running: SQL arms=in_progress: start ci-wait again \(up to the restart cap in the hand-off guide\), then name the still-running check to the owner and hand off/);
  assert.ok(s.elapsed() >= 60_000);
});

// Catches (R1-B5): a red non-required check telling the session "do not hand off" although it never turns green: the hand-off would never happen.
test('others (#743): a red non-required check is to be reported to the owner in the hand-off, never waited for ("do not hand off" is for running entries only)', async () => {
  const red = await sim({ classic: present('A'), timeline: readyTimeline, checkRuns: [cr('A', 'success', { id: 1 }), draftFail('Playwright suite', { id: 2 })] }).run();
  assert.equal(red.output.verdict, 'passed', JSON.stringify(red.output));
  assert.doesNotMatch(red.output.message, /do not hand off|start ci-wait again/);
  assert.match(red.output.message, /red: Playwright suite=failure: not current \(predates ready and never re-run, or superseded by a newer run that is still running\): a current failure would have ended the wait failed; name it to the owner in the hand-off/);
  const mixed = await sim({ classic: present('A'), timeline: readyTimeline, checkRuns: [cr('A', 'success', { id: 1 }), draftFail('Playwright suite', { id: 2 }), cr('SQL arms', null, { id: 3 })] }, { timeoutMs: 30_000 }).run();
  assert.match(mixed.output.message, /still running: SQL arms=in_progress: start ci-wait again/);
  assert.match(mixed.output.message, /red: Playwright suite=failure: not current/);
});

// Catches (R1-B2): a `needs:`-gated non-required job (EW "SQL arms pass lookup" -> "SQL arms (shard n/3)") has no check run until its predecessor finishes; a poll
// between the stages answered `passed, others: []` while the workflow run of the head was still queued / in progress.
test('others (#743): an unfinished workflow run of the head with no check run yet counts as a running other, bounded by --timeout', async () => {
  const wf = { id: 9, name: 'Migration replay', status: 'in_progress', created_at: '2026-01-01T12:00:05Z', html_url: 'https://github.example/actions/9' };
  const world = (headRuns) => ({ classic: present('A'), checkRuns: [cr('A', 'success', { id: 1 })], headRuns });
  const s = sim(world((t) => (t < 100 ? [wf] : [{ ...wf, status: 'completed' }])));
  const r = await s.run();
  assert.equal(r.output.verdict, 'passed');
  assert.deepEqual(r.output.others, []);
  assert.ok(s.elapsed() >= 100_000, 'it waited for the workflow run to finish');
  const stuck = await sim(world([wf]), { timeoutMs: 60_000 }).run();
  assert.deepEqual(stuck.output.others, [{ name: 'Migration replay', status: 'in_progress', url: 'https://github.example/actions/9' }]);
});

// Catches (R2-B1): the check runs are read before the head's workflow runs; a `needs:`-gated job created and failed in between left `passed, others: []` (the head run is already completed).
// Since #1186 a current failure ends the wait `failed` (it used to be listed in `others`); the one more check-run read still finds it.
test('others (#743): a non-required job that appears and fails between the check-run read and the workflow-run read is found by one more check-run read', async () => {
  const done = { id: 9, name: 'Migration replay', status: 'completed', created_at: '2026-01-01T12:00:05Z' };
  const s = sim({ classic: present('A'), headRuns: [done], checkRuns: (t, n) => [cr('A', 'success', { id: 1 }), ...(n >= 2 ? [cr('SQL arms (shard 1/3)', 'failure', { id: 2 })] : [])] });
  const r = await s.run();
  assert.equal(r.output.verdict, 'failed', JSON.stringify(r.output));
  assert.deepEqual(r.output.failures.map((f) => [f.name, f.source]), [['SQL arms (shard 1/3)', 'unrequired']]);
  assert.equal(s.reads.checkRuns, 2, 'one more read, never a third');
});

// Catches (R1-F1): the default wait for a running non-required check printing nothing for up to an hour (the last line stayed "no check is waiting").
test('others (#743): progress names the running non-required checks when that set changes', async () => {
  const s = sim({ classic: present('A'), checkRuns: (t) => [cr('A', 'success', { id: 1 }), t < 100 ? cr('SQL arms', null, { id: 2 }) : cr('SQL arms', 'success', { id: 2 })] });
  await s.run();
  assert.equal(s.progress.filter((l) => /SQL arms=in_progress/.test(l)).length, 1, s.progress.join(' | '));
});

// Catches: a red optional suite hidden from the hand-off on a PR without the e2e label (a draft-era failure never re-run: a current one fails the wait).
test('others (#743): an unlabelled PR with a not-current red non-required check passes at once with it listed in others', async () => {
  const s = sim({ classic: present('A'), timeline: readyTimeline, checkRuns: [cr('A', 'success', { id: 1 }), draftFail('Playwright suite', { id: 2, html_url: 'https://github.example/runs/pw' })] });
  const r = await s.run();
  assert.equal(r.output.verdict, 'passed');
  assert.deepEqual(r.output.others, [{ name: 'Playwright suite', status: 'failure', url: 'https://github.example/runs/pw' }]);
  assert.equal(s.elapsed(), 0);
});

// ---- a passing check that ran before the ready event is flagged, never second-guessed (#642) ---------------------------------

// Catches: `ci-wait` passing within seconds of `gh pr ready` on a guard run from the draft era with nothing telling the agent
// the pass is old (DRMed #436). Report only: the verdict stays `passed`.
test('a passing check run that started before ready is flagged predatesReady on its checks[] entry; a ready-era pass, a pass with no start time and a status pass are judged alike; verdict unchanged (#642)', async () => {
  const world = {
    classic: present('old', 'fresh', 'unknown', 'oldstatus', 'freshstatus'),
    timeline: readyTimeline,
    checkRuns: [
      cr('old', 'success', { started_at: '2026-01-01T11:00:00Z' }),
      cr('fresh', 'success', { started_at: '2026-01-01T12:01:00Z' }),
      cr('unknown', 'success'),
    ],
    statuses: [st('oldstatus', 'success', 'github-actions[bot]', { created_at: '2026-01-01T11:00:00Z' }), st('freshstatus', 'success', 'github-actions[bot]', { created_at: '2026-01-01T12:05:00Z' })],
  };
  const s = sim(world);
  const r = await s.run();
  assert.equal(r.output.verdict, 'passed', JSON.stringify(r.output));
  assert.equal(r.exitCode, 0);
  const flag = Object.fromEntries(r.output.checks.map((c) => [c.name, c.predatesReady]));
  assert.deepEqual(flag, { old: true, fresh: undefined, unknown: undefined, oldstatus: true, freshstatus: undefined });
  assert.equal(s.suiteCalls.length, 0, 'no extra workflow-run reads to date a pass');
});

// Catches: one failed timeline read turning a draft-era pass into an unflagged one while the report still prints the readyAt a later
// read found (the skill reads a missing predatesReady as "not a draft-era pass").
test('a timeline read that fails once does not hide predatesReady: the flag is judged against the readyAt the report prints', async () => {
  let reads = 0;
  const s = sim({
    classic: present('old'),
    timeline: () => { reads += 1; if (reads === 1) throw new Error('HTTP 502'); return readyTimeline; },
    checkRuns: [cr('old', 'success', { started_at: '2026-01-01T11:00:00Z' })],
  });
  const r = await s.run();
  assert.equal(r.output.verdict, 'passed', JSON.stringify(r.output));
  // the one failed read is retried by the poll loop, so the pass still carries readyAt and the draft-era flag
  assert.notEqual(r.output.readyAt, null, JSON.stringify(r.output));
  assert.equal(r.output.checks[0].predatesReady, true, JSON.stringify(r.output));
});

// Catches (R1-B2): a name with a draft-era success status AND a same-name check run skipped by a ready-era workflow: the fresh skip
// outranks the pass, so the status's age was dropped and the entry read as a clean pass.
test('#642 R1-B2: a fresh skip under the same name does not hide a draft-era passing status', async () => {
  const s = sim({
    classic: present('both'),
    timeline: readyTimeline,
    checkRuns: [cr('both', 'skipped', { check_suite: { id: 9 } })],
    suiteRuns: () => () => [{ created_at: '2026-01-01T12:00:10Z' }],
    statuses: [st('both', 'success', 'github-actions[bot]', { created_at: '2026-01-01T11:00:00Z' })],
  });
  const r = await s.run();
  assert.equal(r.output.verdict, 'passed', JSON.stringify(r.output));
  assert.equal(r.output.checks[0].state, 'fresh-skip');
  assert.equal(r.output.checks[0].predatesReady, true, JSON.stringify(r.output));
});

// Catches (R1-B1): a draft-era guards run that finishes evaluating before ready but posts its success AFTER ready: the status is
// dated after ready, so only the Actions run it links to shows the verdict is old. Without the run read it passes unflagged.
test('#642 R1-B1: a passing status created after ready by an Actions run that started before ready is flagged predatesReady; the run is read only when needed', async () => {
  const world = (over) => ({
    classic: present('late', 'fresh', 'norun'),
    timeline: readyTimeline,
    statuses: [
      st('late', 'success', 'github-actions[bot]', { created_at: '2026-01-01T12:01:00Z', target_url: RUN_URL(77, '/job/3') }),
      st('fresh', 'success', 'github-actions[bot]', { created_at: '2026-01-01T12:01:00Z', target_url: RUN_URL(78) }),
      st('norun', 'success', 'github-actions[bot]', { created_at: '2026-01-01T12:01:00Z' }),
    ],
    workflowRun: (t, id) => ({ id, run_started_at: id === '77' ? '2026-01-01T11:59:00Z' : '2026-01-01T12:00:30Z' }),
    ...over,
  });
  const s = sim(world());
  const r = await s.run();
  assert.equal(r.output.verdict, 'passed', JSON.stringify(r.output));
  assert.equal(r.exitCode, 0);
  const flag = Object.fromEntries(r.output.checks.map((c) => [c.name, c.predatesReady]));
  assert.deepEqual(flag, { late: true, fresh: undefined, norun: undefined });
  assert.deepEqual([...new Set(s.reads.runs)].sort(), ['77', '78'], 'a status without an Actions run url reads nothing');
  // a run with no readable start time falls back to the status time alone: no flag, same verdict
  for (const workflowRun of [{ id: 77 }, null]) {
    const u = await sim(world({ workflowRun })).run();
    assert.equal(u.output.verdict, 'passed', String(workflowRun));
    assert.equal(u.output.checks.some((c) => c.predatesReady !== undefined), false, String(workflowRun));
  }
  // Catches (R2-B1): a THROWN read of a recognised Actions run (a 503 on a draft-era guard's run) must not read as an unflagged pass:
  // it is reported unresolved (predatesReady: null, flagged for the hand-off), the verdict unchanged; a status with no run url stays clean
  const failed = await sim(world({ workflowRun: () => { throw new Error('HTTP 503'); } })).run();
  assert.equal(failed.output.verdict, 'passed', JSON.stringify(failed.output));
  assert.equal(failed.exitCode, 0);
  const unresolved = Object.fromEntries(failed.output.checks.map((c) => [c.name, c.predatesReady]));
  assert.deepEqual(unresolved, { late: null, fresh: null, norun: undefined });
  // no run reader: the same fallback; and a failure never reads a run on this path
  const none = await sim(world({ workflowRun: undefined })).run();
  assert.equal(none.output.checks.some((c) => c.predatesReady !== undefined), false);
});

// ---- a red NON-required check of the head ends the wait `failed` (#1186) ------------------------------------------------------------
// EW's `Embed probe` is required only by the repo's merge script, so neither protection nor ci.merge_checks names it. ci-wait returned
// `passed` over it and the owner's "merge" was spent on an enqueue the merge script refused.

test('#1186: required checks green + a CURRENT failed non-required check run or status on the head => failed, each failure marked source unrequired', async () => {
  const s = sim({
    classic: present('A'), timeline: readyTimeline,
    checkRuns: [cr('A', 'success', { id: 1 }), cr('Embed probe', 'failure', { id: 2, html_url: 'https://github.example/runs/probe', check_suite: { id: 7 } })],
    statuses: [st('deploy/preview', 'error', 'x', { id: 3, created_at: '2026-01-01T12:01:00Z', target_url: 'https://github.example/s/3' })],
    suiteRuns: () => () => [{ created_at: '2026-01-01T12:00:30Z' }],
  });
  const r = await s.run();
  assert.equal(r.exitCode, 1, JSON.stringify(r.output));
  assert.equal(r.output.verdict, 'failed');
  assert.deepEqual(r.output.failures.map((f) => ({ name: f.name, state: f.state, url: f.url, source: f.source })), [
    { name: 'Embed probe', state: 'fail', url: 'https://github.example/runs/probe', source: 'unrequired' },
    { name: 'deploy/preview', state: 'fail', url: 'https://github.example/s/3', source: 'unrequired' },
  ]);
  assert.match(r.output.message, /Embed probe/);
  assert.equal(s.elapsed(), 0, 'reported at once');
  assert.deepEqual(r.output.checks.map((c) => c.name), ['A'], 'checks still lists the required set only');
});

test('#1186: a non-required failure that predates ready, or that a newer green run of the same name superseded, does not block `passed`', async () => {
  const draftEra = await sim({
    classic: present('A'), timeline: readyTimeline,
    checkRuns: [cr('A', 'success', { id: 1 }), cr('Embed probe', 'failure', { id: 2, check_suite: { id: 7 } })],
    statuses: [st('deploy/preview', 'failure', 'x', { id: 3, created_at: '2026-01-01T11:00:00Z' })],
    suiteRuns: () => () => [{ created_at: '2026-01-01T11:00:00Z' }],
  }).run();
  assert.equal(draftEra.output.verdict, 'passed', JSON.stringify(draftEra.output));
  const rerun = await sim({
    classic: present('A'), timeline: readyTimeline,
    checkRuns: [cr('A', 'success', { id: 1 }), cr('Embed probe', 'failure', { id: 2, check_suite: { id: 7 } }), cr('Embed probe', 'success', { id: 9, check_suite: { id: 8 } })],
    statuses: [st('deploy/preview', 'failure', 'x', { id: 3, created_at: '2026-01-01T12:01:00Z' }), st('deploy/preview', 'success', 'x', { id: 4, created_at: '2026-01-01T12:02:00Z' })],
    suiteRuns: () => () => [{ created_at: '2026-01-01T12:00:30Z' }],
  }).run();
  assert.equal(rerun.output.verdict, 'passed', JSON.stringify(rerun.output));
  // a failed status posted by a run a newer ACTIVE run of the same workflow superseded is the cancelled-run `error` of #1158: not current
  const superseded = await sim({
    classic: present('A'), timeline: readyTimeline,
    checkRuns: [cr('A', 'success', { id: 1 })],
    statuses: [st('guard', 'error', 'github-actions[bot]', { id: 3, created_at: '2026-01-01T12:01:00Z', target_url: 'https://github.example/o/r/actions/runs/10' })],
    headRuns: [{ id: 10, workflow_id: 5, status: 'completed' }, { id: 11, workflow_id: 5, status: 'in_progress' }],
  }).run();
  assert.equal(superseded.output.verdict, 'passed', JSON.stringify(superseded.output));
  // R5-B2: the red status is listed at timeout without the message asserting it predates ready (a newer run still running superseded it here)
  assert.match(superseded.output.message, /red: guard=error: not current \(predates ready and never re-run, or superseded by a newer run that is still running\)/);
});

test('#1186: a pending or skipped non-required check never changes the verdict (a pending one is waited for only until --timeout, #743; a skipped one is never listed)', async () => {
  const s = sim({
    classic: present('A'), timeline: readyTimeline,
    checkRuns: [cr('A', 'success', { id: 1 }), cr('Optional slow job', null, { id: 2 }), cr('Path-gated job', 'skipped', { id: 4 }), cr('Neutral job', 'neutral', { id: 5 })],
    statuses: [st('deploy/preview', 'pending', 'x', { id: 6, created_at: '2026-01-01T12:01:00Z' })],
  }, { timeoutMs: 60_000 });
  const r = await s.run();
  assert.equal(r.output.verdict, 'passed', JSON.stringify(r.output));
  assert.deepEqual(r.output.others.map((o) => o.name), ['Optional slow job', 'deploy/preview']);
  assert.equal(s.elapsed(), 60_000, 'the running optional checks are waited for until --timeout, never past it');
});

// #1210: the merge gate of a consuming repo blocks on cancelled as well as failed, so a non-required check whose LATEST result is
// cancelled (by hand, or by a job timeout) with no newer run of its workflow must not end `passed`. A guards workflow is cancelled by
// design on every label change, though: a newer run of the same workflow (check run of the same name, or a workflow run of the head
// with the same workflow_id and a higher id) replaces it, so then it is not a failure.
const cancelledWorld = (over = {}) => ({
  classic: present('A'), timeline: readyTimeline,
  checkRuns: [cr('A', 'success', { id: 1 }), cr('Guard', 'cancelled', { id: 2, check_suite: { id: 7 }, html_url: 'https://github.example/runs/guard' })],
  suiteRuns: () => (suite) => (suite === 7 ? [{ id: 100, workflow_id: 5, created_at: '2026-01-01T12:00:30Z', status: 'completed' }] : []),
  headRuns: [{ id: 100, workflow_id: 5, status: 'completed' }],
  ...over,
});

test('#1210 (a): a non-required check whose latest result is cancelled, with no newer run, ends the wait failed and is listed in failures (source unrequired)', async () => {
  const s = sim(cancelledWorld());
  const r = await s.run();
  assert.equal(r.exitCode, 1, JSON.stringify(r.output));
  assert.equal(r.output.verdict, 'failed');
  assert.deepEqual(r.output.failures.map((f) => [f.name, f.state, f.source, f.url]), [['Guard', 'cancelled', 'unrequired', 'https://github.example/runs/guard']]);
  assert.match(r.output.message, /Guard=cancelled/);
  assert.equal(s.elapsed(), 0, 'reported at once');
  // a pinned required identity covers only its own app's runs: another app's cancelled run of that name counts as well (app 99's own
  // Guard is green, so only the cancellation can fail the wait)
  const pinned = await sim(cancelledWorld({
    classic: present('A', pin('Guard', 99)),
    checkRuns: [cr('A', 'success', { id: 1 }), cr('Guard', 'success', { id: 3, app: { id: 99 } }), cr('Guard', 'cancelled', { id: 2, check_suite: { id: 7 } })],
  })).run();
  assert.equal(pinned.output.verdict, 'failed', JSON.stringify(pinned.output));
  assert.deepEqual(pinned.output.failures.map((f) => [f.name, f.state, f.source]), [['Guard', 'cancelled', 'unrequired']]);
});

test('#1210 (b): a cancelled non-required check with a newer ACTIVE run of the same workflow keeps the wait going (the replacement may still appear); a different workflow does not hold it', async () => {
  const stuck = sim(cancelledWorld({ headRuns: [{ id: 100, workflow_id: 5, status: 'completed' }, { id: 101, workflow_id: 5, status: 'in_progress' }] }), { timeoutMs: 60_000 });
  const t = await stuck.run();
  assert.equal(t.output.verdict, 'timeout', JSON.stringify(t.output));
  assert.match(t.output.message, /Guard/);
  assert.equal(stuck.elapsed(), 60_000, 'it waited rather than failing');
  const queued = await sim(cancelledWorld({ headRuns: [{ id: 100, workflow_id: 5, status: 'completed' }, { id: 101, workflow_id: 5, status: 'queued' }] }), { timeoutMs: 30_000 }).run();
  assert.equal(queued.output.verdict, 'timeout', JSON.stringify(queued.output));
  const other = await sim(cancelledWorld({ headRuns: [{ id: 100, workflow_id: 5, status: 'completed' }, { id: 101, workflow_id: 6, status: 'in_progress' }] }), { timeoutMs: 60_000 }).run();
  assert.equal(other.output.verdict, 'failed', JSON.stringify(other.output));
  // the replacement posts its own check run: the wait ends on its result
  const replaced = sim(cancelledWorld({
    headRuns: (t) => [{ id: 100, workflow_id: 5, status: 'completed' }, { id: 101, workflow_id: 5, status: t < 30 ? 'in_progress' : 'completed' }],
    checkRuns: (t) => [cr('A', 'success', { id: 1 }), cr('Guard', 'cancelled', { id: 2, check_suite: { id: 7 } }), ...(t < 30 ? [] : [cr('Guard', 'success', { id: 9, check_suite: { id: 8 } })])],
  }));
  const p = await replaced.run();
  assert.equal(p.output.verdict, 'passed', JSON.stringify(p.output));
  assert.equal(replaced.elapsed(), 30_000);
});

test('#1210 (c): a cancelled non-required check followed by a newer successful run of the same check is passed', async () => {
  const rerun = await sim(cancelledWorld({
    checkRuns: [cr('A', 'success', { id: 1 }), cr('Guard', 'cancelled', { id: 2, check_suite: { id: 7 } }), cr('Guard', 'success', { id: 9, check_suite: { id: 8 } })],
  })).run();
  assert.equal(rerun.output.verdict, 'passed', JSON.stringify(rerun.output));
  // a cancelled run that predates ready is draft-era, not a current failure
  const draftEra = await sim(cancelledWorld({ suiteRuns: () => () => [{ id: 100, workflow_id: 5, created_at: '2026-01-01T11:00:00Z', status: 'completed' }] })).run();
  assert.equal(draftEra.output.verdict, 'passed', JSON.stringify(draftEra.output));
});

// R1-F1 / R1-B4 / R1-B5: a newer FINISHED run of the same workflow that produced no check run of the name (a no-op run whose jobs skip, e.g. after
// a label change; one cancelled before its first job; an older run re-run later, so its id is lower) replaces nothing: the merge gate
// still sees the cancellation, so the wait must not end `passed` over it.
test('#1210 (F1): a newer FINISHED run of the same workflow (successful no-op, or cancelled before any job) never dismisses a cancelled non-required check', async () => {
  for (const conclusion of ['success', 'cancelled', undefined]) {
    const r = await sim(cancelledWorld({ headRuns: [{ id: 100, workflow_id: 5, status: 'completed' }, { id: 101, workflow_id: 5, status: 'completed', conclusion }] })).run();
    assert.equal(r.output.verdict, 'failed', `${conclusion}: ${JSON.stringify(r.output)}`);
    assert.deepEqual(r.output.failures.map((f) => [f.name, f.state, f.source]), [['Guard', 'cancelled', 'unrequired']], String(conclusion));
  }
});

// R2-B2 / R2-B3: a re-run attempt keeps its run id, so the active run that may replace the cancelled job is judged by activity, not by a
// higher id: the cancelled job's own run re-run (attempt 2, no job yet), or a LOWER-id run of the same workflow re-run, holds the wait.
test('#1210 (R2-B2/B3): the cancelled job\'s own run re-run, or a lower-id run of its workflow re-run, holds the wait until it ends; with no replacement check it then fails', async () => {
  const cases = {
    'own run (B2)': [{ id: 100, workflow_id: 5 }],
    'lower-id run (B3)': [{ id: 100, workflow_id: 5 }, { id: 90, workflow_id: 5 }],
  };
  for (const [label, runs] of Object.entries(cases)) {
    const active = runs[runs.length - 1].id;
    const s = sim(cancelledWorld({ headRuns: (t) => runs.map((w) => ({ ...w, status: w.id === active && t < 30 ? 'in_progress' : 'completed' })) }), { timeoutMs: 60_000 });
    const r = await s.run();
    assert.equal(r.output.verdict, 'failed', `${label}: ${JSON.stringify(r.output)}`);
    assert.deepEqual(r.output.failures.map((f) => [f.name, f.state]), [['Guard', 'cancelled']], label);
    assert.equal(s.elapsed(), 30_000, `${label}: it waited for the active run, then reported`);
  }
});

// #1253: an active run of the cancelled job's workflow holds the cancellation only as evidence of a LATER attempt / run. A sibling job that
// keeps the SAME run (same attempt, started before the cancelled job ended) busy past --timeout replaces nothing: the cancellation counts.
test('#1253: a cancelled non-required check is not held by its own run\'s still-running sibling job (same attempt); a later attempt, a newer run or an undatable run still hold it', async () => {
  const guard = cr('Guard', 'cancelled', { id: 2, check_suite: { id: 7 }, started_at: '2026-01-01T12:01:00Z', completed_at: '2026-01-01T12:02:00Z' });
  const world = (headRuns) => cancelledWorld({
    checkRuns: [cr('A', 'success', { id: 1 }), guard],
    suiteRuns: () => (suite) => (suite === 7 ? [{ id: 100, workflow_id: 5, created_at: '2026-01-01T12:00:30Z', run_started_at: '2026-01-01T12:00:30Z', run_attempt: 1, status: 'in_progress' }] : []),
    headRuns,
  });
  const sibling = { id: 100, workflow_id: 5, created_at: '2026-01-01T12:00:30Z', run_started_at: '2026-01-01T12:00:30Z', run_attempt: 1, status: 'in_progress' };
  const stuck = sim(world([sibling]), { timeoutMs: 60_000 });
  const r = await stuck.run();
  assert.equal(r.output.verdict, 'failed', JSON.stringify(r.output));
  assert.deepEqual(r.output.failures.map((f) => [f.name, f.state, f.source]), [['Guard', 'cancelled', 'unrequired']]);
  assert.equal(stuck.elapsed(), 0, 'reported at once');
  // a genuine re-run attempt of the same run (started after the cancelled job ended) holds until it finishes, then the cancellation counts
  const rerun = (t) => [{ ...sibling, run_started_at: '2026-01-01T12:05:00Z', run_attempt: 2, status: t < 30 ? 'in_progress' : 'completed' }];
  const again = sim(world(rerun), { timeoutMs: 60_000 });
  const a = await again.run();
  assert.equal(a.output.verdict, 'failed', JSON.stringify(a.output));
  assert.equal(again.elapsed(), 30_000, 'it waited for the later attempt');
  // a newer run of the workflow (higher id) holds even when it started before the cancelled job ended (concurrency cancelled the old one)
  const newer = await sim(world([{ ...sibling, status: 'completed' }, { id: 101, workflow_id: 5, created_at: '2026-01-01T12:01:30Z', run_started_at: '2026-01-01T12:01:30Z', run_attempt: 1, status: 'in_progress' }]), { timeoutMs: 60_000 }).run();
  assert.equal(newer.output.verdict, 'timeout', JSON.stringify(newer.output));
  // a LOWER-id run re-run (attempt 2) that started before the cancelled job ended (it caused the concurrency cancellation) holds too
  const lower = await sim(world([sibling, { id: 90, workflow_id: 5, created_at: '2026-01-01T11:00:00Z', run_started_at: '2026-01-01T12:01:00Z', run_attempt: 2, status: 'in_progress' }].map((w) => (w.id === 100 ? { ...w, status: 'completed' } : w))), { timeoutMs: 60_000 }).run();
  assert.equal(lower.output.verdict, 'timeout', JSON.stringify(lower.output));
  // an attempt-1 own run never holds, even when it started in the very second the cancelled job ended
  const sameSecond = await sim(world([{ ...sibling, run_started_at: '2026-01-01T12:02:00Z' }]), { timeoutMs: 60_000 }).run();
  assert.equal(sameSecond.output.verdict, 'failed', JSON.stringify(sameSecond.output));
  // an own-run re-run attempt whose run_started_at is unreadable holds, though created_at (the first attempt's) is early
  const noStart = await sim(world([{ id: 100, workflow_id: 5, created_at: '2026-01-01T12:00:30Z', run_attempt: 2, status: 'in_progress' }]), { timeoutMs: 60_000 }).run();
  assert.equal(noStart.output.verdict, 'timeout', JSON.stringify(noStart.output));
  // an active run with no readable start fails closed: it holds
  const undated = await sim(world([{ id: 100, workflow_id: 5, status: 'in_progress' }]), { timeoutMs: 60_000 }).run();
  assert.equal(undated.output.verdict, 'timeout', JSON.stringify(undated.output));
});

// R1-B1: two producers of one name (Actions and an external app) both cancelled; the Actions one has the higher id and a newer finished
// run of its workflow. The external app's cancellation is nobody's replacement target, so the name still ends failed.
test('#1210 (B1): a second app\'s cancelled run of the same name is not hidden by the other producer', async () => {
  const r = await sim(cancelledWorld({
    checkRuns: [cr('A', 'success', { id: 1 }), cr('Guard', 'cancelled', { id: 2, app: { id: 77 } }), cr('Guard', 'cancelled', { id: 3, check_suite: { id: 7 } })],
    headRuns: [{ id: 100, workflow_id: 5, status: 'completed' }, { id: 101, workflow_id: 5, status: 'completed' }],
  })).run();
  assert.equal(r.output.verdict, 'failed', JSON.stringify(r.output));
  assert.deepEqual(r.output.failures.map((f) => f.name), ['Guard']);
});

test('#1210 (d): a cancelled non-required check is reported in failures with or without the e2e label, never only in others', async () => {
  const plain = await sim(cancelledWorld({ labels: ['bug'] }), E2E).run();
  assert.equal(plain.output.verdict, 'failed', JSON.stringify(plain.output));
  assert.deepEqual(plain.output.failures.map((f) => f.name), ['Guard']);
  const labelled = await sim(cancelledWorld({ labels: ['run-e2e'] }), E2E).run();
  assert.equal(labelled.output.verdict, 'failed', JSON.stringify(labelled.output));
  assert.deepEqual(labelled.output.failures.map((f) => f.name), ['Guard']);
  assert.equal('others' in labelled.output, false);
});

// R1-B1: a required pin covers its own app's producers only. A failing status of the same name from a creator that is not the pinned
// app's known bot is never counted by the required evaluation, so it must be judged as an unrequired failure; the pinned bot's own
// failing status is the required path's, never doubled.
test('#1186 R1-B1: a failing status from a non-pinned creator of a pinned name is an unrequired failure; the pinned app\'s own bot is judged as required', async () => {
  const world = (login) => ({ classic: present(pin('build', ACTIONS)), checkRuns: [cr('build', 'success', { id: 1 })], statuses: [st('build', 'failure', login, { id: 2, created_at: '2026-01-01T12:01:00Z' })], timeline: readyTimeline });
  const other = await sim(world('some-other-ci')).run();
  assert.equal(other.output.verdict, 'failed', JSON.stringify(other.output));
  assert.deepEqual(other.output.failures.map((f) => [f.name, f.source]), [['build', 'unrequired']]);
  const bot = await sim(world('github-actions[bot]')).run();
  assert.equal(bot.output.verdict, 'failed');
  assert.equal(bot.output.failures[0].source, undefined, 'the pinned bot is the required check\'s own producer');
});

// R1-B3: a failure of attempt 1 that a LATER attempt of the same workflow run never re-ran (a partial re-run of other jobs) stands
// once that run has finished, as it does for a required check ("superseded by a newer attempt that never reported"); while the later
// attempt is still running it may yet replace the failure, so it is not counted.
test('#1186 R1-B3: an unrequired failure superseded by a finished later attempt that never re-ran it is failed (R2-F1: while that attempt still runs the wait goes on, to the timeout, then fails when it finishes)', async () => {
  const probe = cr('Embed probe', 'failure', { id: 2, check_suite: { id: 4 }, started_at: '2026-01-01T12:01:00Z', completed_at: '2026-01-01T12:02:00Z' });
  const world = (status) => ({
    classic: present('A'), timeline: readyTimeline,
    checkRuns: [cr('A', 'success', { id: 1 }), probe],
    suiteRuns: (t) => () => [{ created_at: '2026-01-01T11:00:00Z', run_started_at: '2026-01-01T12:05:00Z', run_attempt: 2, status: typeof status === 'function' ? status(t) : status }],
  });
  const done = await sim(world('completed')).run();
  assert.equal(done.output.verdict, 'failed', JSON.stringify(done.output));
  assert.deepEqual(done.output.failures.map((f) => [f.name, f.source]), [['Embed probe', 'unrequired']]);
  // R2-F1: attempt 2 still runs (its dependents): nothing will re-run the probe, but it may yet; never `passed` while it runs
  const stuck = sim(world('in_progress'), { timeoutMs: 60_000 });
  const running = await stuck.run();
  assert.equal(running.output.verdict, 'timeout', JSON.stringify(running.output));
  assert.match(running.output.message, /Embed probe/);
  const finishes = sim(world((t) => (t < 30 ? 'in_progress' : 'completed')));
  const later = await finishes.run();
  assert.equal(later.output.verdict, 'failed', JSON.stringify(later.output));
  assert.equal(finishes.elapsed(), 30_000, 'it kept polling until the later attempt finished');
});

// R2-B1: a pending commit status of the same name must not outrank the check run's finished-superseded failure
test('#1186 R2-B1: a pending status named like an unrequired superseded check run does not hide its standing failure', async () => {
  const r = await sim({
    classic: present('A'), timeline: readyTimeline,
    checkRuns: [cr('A', 'success', { id: 1 }), cr('Embed probe', 'failure', { id: 2, check_suite: { id: 4 }, started_at: '2026-01-01T12:01:00Z', completed_at: '2026-01-01T12:02:00Z' })],
    statuses: [st('Embed probe', 'pending', 'x', { id: 3, created_at: '2026-01-01T12:03:00Z' })],
    suiteRuns: () => () => [{ created_at: '2026-01-01T11:00:00Z', run_started_at: '2026-01-01T12:05:00Z', run_attempt: 2, status: 'completed' }],
  }).run();
  assert.equal(r.output.verdict, 'failed', JSON.stringify(r.output));
  assert.deepEqual(r.output.failures.map((f) => [f.name, f.source]), [['Embed probe', 'unrequired']]);
});

// R2-B2: a required SKIPPED job of the same suite caches the attempt-2 snapshot (still running); attempt 2 then finishes with no new
// check run id, so the cache is never refreshed by the id rules. The pass path must read the suite fresh.
test('#1186 R2-B2: a suite snapshot cached while attempt 2 ran does not hide that it has finished', async () => {
  const s = sim({
    classic: present('A', 'B'), timeline: readyTimeline,
    checkRuns: (t) => [
      cr('A', t < 30 ? null : 'success', { id: 1, check_suite: { id: 5 } }),
      cr('Embed probe', 'failure', { id: 2, check_suite: { id: 4 }, started_at: '2026-01-01T12:01:00Z', completed_at: '2026-01-01T12:02:00Z' }),
      cr('B', 'skipped', { id: 3, check_suite: { id: 4 } }),
    ],
    suiteRuns: (t) => (suite) => (suite === 4 ? [{ created_at: '2026-01-01T12:00:10Z', run_started_at: '2026-01-01T12:05:00Z', run_attempt: 2, status: t < 20 ? 'in_progress' : 'completed' }] : []),
  });
  const r = await s.run();
  assert.equal(r.output.verdict, 'failed', JSON.stringify(r.output));
  assert.equal(s.elapsed(), 30_000);
  assert.deepEqual(r.output.failures.map((f) => [f.name, f.source]), [['Embed probe', 'unrequired']]);
});

// R2-B3: the pinned bot's NEWER success replaced another creator's older failing status of the same context
test('#1186 R2-B3: an older failing status from a non-pinned creator replaced by the pinned bot\'s newer success is not an unrequired failure', async () => {
  const r = await sim({
    classic: present(pin('build', ACTIONS)), timeline: readyTimeline,
    checkRuns: [cr('build', 'success', { id: 1 })],
    statuses: [st('build', 'failure', 'some-other-ci', { id: 2, created_at: '2026-01-01T12:01:00Z' }), st('build', 'success', 'github-actions[bot]', { id: 3, created_at: '2026-01-01T12:02:00Z' })],
  }).run();
  assert.equal(r.output.verdict, 'passed', JSON.stringify(r.output));
});

// R3-B1 (reversed by #1210 R1-B2): a CANCELLED attempt-1 run is 'superseded' by the era rules like a failure: while the later attempt of its
// workflow run is active it may yet re-run the job (the wait goes on); once it has finished without re-running it the cancellation counts.
test('#1210 R1-B2: a cancelled non-required check of an earlier attempt holds the wait while the later attempt runs, and fails it (state cancelled) once that attempt finished', async () => {
  const world = (status) => ({
    classic: present('A'), timeline: readyTimeline,
    checkRuns: [cr('A', 'success', { id: 1 }), cr('Optional job', 'cancelled', { id: 2, check_suite: { id: 4 }, started_at: '2026-01-01T12:01:00Z', completed_at: '2026-01-01T12:02:00Z' })],
    suiteRuns: (t) => () => [{ created_at: '2026-01-01T11:00:00Z', run_started_at: '2026-01-01T12:05:00Z', run_attempt: 2, status: typeof status === 'function' ? status(t) : status }],
  });
  const running = await sim(world('in_progress'), { timeoutMs: 60_000 }).run();
  assert.equal(running.output.verdict, 'timeout', JSON.stringify(running.output));
  assert.match(running.output.message, /Optional job/);
  const done = await sim(world('completed')).run();
  assert.equal(done.output.verdict, 'failed', JSON.stringify(done.output));
  assert.deepEqual(done.output.failures.map((f) => [f.name, f.state, f.source]), [['Optional job', 'cancelled', 'unrequired']]);
  const finishes = sim(world((t) => (t < 30 ? 'in_progress' : 'completed')));
  const later = await finishes.run();
  assert.equal(later.output.verdict, 'failed', JSON.stringify(later.output));
  assert.equal(finishes.elapsed(), 30_000, 'it kept polling until the later attempt finished');
});

// R4-B2: a completed run with an unknown / null conclusion is never a pass (runState), so a superseded one is promoted like a failure
test('#1186 R4-B2: a superseded non-required check with a null or unknown conclusion and a finished later attempt fails the wait, not passes it', async () => {
  for (const conclusion of [null, 'mystery']) {
    const r = await sim({
      classic: present('A'), timeline: readyTimeline,
      checkRuns: [cr('A', 'success', { id: 1 }), cr('Embed probe', conclusion, { id: 2, status: 'completed', check_suite: { id: 4 }, started_at: '2026-01-01T12:01:00Z', completed_at: '2026-01-01T12:02:00Z' })],
      suiteRuns: () => () => [{ created_at: '2026-01-01T11:00:00Z', run_started_at: '2026-01-01T12:05:00Z', run_attempt: 2, status: 'completed' }],
    }).run();
    assert.equal(r.output.verdict, 'failed', `${conclusion}: ${JSON.stringify(r.output)}`);
    assert.deepEqual(r.output.failures.map((f) => [f.name, f.source]), [['Embed probe', 'unrequired']], String(conclusion));
  }
});

// R3-B2: the failure is read from the poll's snapshot but the suite is read fresh; a re-run that posts a higher-id success and finishes
// in between would make the old failure look current. A promoted failure is confirmed by one more read of the head's check runs first.
test('#1186 R3-B2: a superseded failure replaced by a re-run success that landed after the snapshot is not reported', async () => {
  const probe = cr('Embed probe', 'failure', { id: 2, check_suite: { id: 4 }, started_at: '2026-01-01T12:01:00Z', completed_at: '2026-01-01T12:02:00Z' });
  const r = await sim({
    classic: present('A'), timeline: readyTimeline,
    checkRuns: (t, n) => [cr('A', 'success', { id: 1 }), probe, ...(n >= 2 ? [cr('Embed probe', 'success', { id: 5, check_suite: { id: 4 }, started_at: '2026-01-01T12:05:10Z', completed_at: '2026-01-01T12:06:00Z' })] : [])],
    suiteRuns: () => () => [{ created_at: '2026-01-01T11:00:00Z', run_started_at: '2026-01-01T12:05:00Z', run_attempt: 2, status: 'completed' }],
  }).run();
  assert.equal(r.output.verdict, 'passed', JSON.stringify(r.output));
});

// ---- ci.advisory_checks: a red check the repo's own merge command deliberately ignores (#1211) ----------------------------------------
// EW's `claude-review` is red-by-design and ignored by its merge script. ci-wait ended the wait `failed` on it, with nothing to fix.

test('#1211: a red non-required check listed in the base config\'s advisory_checks does not fail the wait: passed, reported in `advisory` with its url', async () => {
  const s = sim({
    classic: present('A'), timeline: readyTimeline, advisory: ['claude-review'],
    checkRuns: [cr('A', 'success', { id: 1 }), cr('claude-review', 'failure', { id: 2, html_url: 'https://github.example/runs/review', check_suite: { id: 7 } })],
    suiteRuns: () => () => [{ created_at: '2026-01-01T12:00:30Z' }],
  });
  const r = await s.run();
  assert.equal(r.output.verdict, 'passed', JSON.stringify(r.output));
  assert.equal(r.exitCode, 0);
  assert.deepEqual(r.output.advisory, [{ name: 'claude-review', state: 'fail', url: 'https://github.example/runs/review' }]);
  assert.deepEqual(s.reads.advisory, ['main'], 'read once, for the PR\'s base branch');
});

// Catches: waiting for running non-required checks by default (#743) hanging every PR on its advisory check (EW `claude-review` runs for minutes) until --timeout.
test('#1211 + #743: a still-running advisory check is neither waited on nor listed in `others`; a running non-advisory one beside it still is', async () => {
  const world = (extra) => ({ classic: present('A'), timeline: readyTimeline, advisory: ['claude-review'], checkRuns: [cr('A', 'success', { id: 1 }), cr('claude-review', null, { id: 2 }), ...extra] });
  const only = sim(world([]), { timeoutMs: 60_000 });
  const r = await only.run();
  assert.equal(r.output.verdict, 'passed', JSON.stringify(r.output));
  assert.deepEqual(r.output.others, []);
  assert.equal(only.elapsed(), 0, 'not waited on');
  const beside = sim(world([cr('SQL arms', null, { id: 3 })]), { timeoutMs: 60_000 });
  const b = await beside.run();
  assert.deepEqual(b.output.others.map((o) => o.name), ['SQL arms']);
  assert.equal(beside.elapsed(), 60_000);
});

// Catches (R5-B1): an advisory job that is the only job of its own still-running Actions workflow put back into `others` through that workflow run, hanging the wait until --timeout.
test('#1211 + #743 (R5-B1): an active workflow run whose only check runs are advisory is not waited on; one that also holds a non-advisory check run still is', async () => {
  const run = (extra) => ({ id: 20, workflow_id: 9, name: 'Claude review', status: 'in_progress', check_suite_id: 7, path: '.github/workflows/review.yml', event: 'pull_request', pull_requests: [{ number: 5, base: { ref: 'main' } }], ...extra });
  const world = (checkRuns) => ({ classic: present('A'), timeline: readyTimeline, advisory: ['claude-review'], workflowDefinition: 'jobs:\n  claude-review:\n    runs-on: x', forkPoint: { mergeBase: 'c'.repeat(40), baseUntouched: true }, headRuns: [run()], checkRuns: [cr('A', 'success', { id: 1 }), ...checkRuns] });
  const only = sim(world([cr('claude-review', null, { id: 2, check_suite: { id: 7 } })]), { timeoutMs: 60_000 });
  const r = await only.run();
  assert.equal(r.output.verdict, 'passed', JSON.stringify(r.output));
  assert.deepEqual(r.output.others, []);
  assert.equal(only.elapsed(), 0, 'the advisory-only workflow run is not waited on');
  const beside = sim(world([cr('claude-review', null, { id: 2, check_suite: { id: 7 } }), cr('SQL arms', null, { id: 3, check_suite: { id: 7 } })]), { timeoutMs: 60_000 });
  const b = await beside.run();
  assert.deepEqual(b.output.others.map((o) => o.name), ['SQL arms', 'Claude review']);
  assert.equal(beside.elapsed(), 60_000);
});

// Catches (#1594): a visible advisory job (`claude-review`) hiding its workflow run, so a downstream `needs:`-gated non-advisory job (`SQL arms`, no check run yet) is not waited on and the wait returns `passed` with `others: []` before it even starts.
const GATED_YML = [
  'name: Claude review',
  'jobs:',
  '  claude-review:',
  '    runs-on: ubuntu-latest',
  '  sql:',
  '    name: SQL arms',
  '    needs: claude-review',
  '    runs-on: ubuntu-latest',
].join('\n');
const ALL_ADVISORY_YML = ['jobs:', '  claude-review:', '    runs-on: ubuntu-latest', '  summary:', '    name: claude-review-summary', '    needs: claude-review', '    runs-on: ubuntu-latest'].join('\n');
const MERGE_BASE = 'c'.repeat(40);
const advisoryOnlyWorld = (extra = {}) => ({
  classic: present('A'), timeline: readyTimeline, advisory: ['claude-review', 'claude-review-summary'], forkPoint: { mergeBase: MERGE_BASE, baseUntouched: true },
  headRuns: [{ id: 20, workflow_id: 9, name: 'Claude review', status: 'in_progress', check_suite_id: 7, path: '.github/workflows/review.yml', event: 'pull_request', pull_requests: [{ number: 5, base: { ref: 'main' } }] }],
  checkRuns: [cr('A', 'success', { id: 1 }), cr('claude-review', null, { id: 2, check_suite: { id: 7 } })],
  ...extra,
});

test('#1594: an active workflow run whose only visible check run is advisory stays in the wait while its definition has a non-advisory job gated by needs:', async () => {
  const s = sim(advisoryOnlyWorld({ workflowDefinition: GATED_YML }), { timeoutMs: 60_000 });
  const r = await s.run();
  assert.deepEqual(r.output.others.map((o) => o.name), ['Claude review'], JSON.stringify(r.output));
  assert.equal(s.elapsed(), 60_000, 'kept waiting until --timeout instead of passing at once');
  assert.deepEqual(s.reads.definitions, [['.github/workflows/review.yml', HEAD]], 'the definition is read once, not on every poll (the head read already shows the gated job, so the fork point is not needed)');
});

test('#1594 (R5-B1 kept): a workflow whose every job is advisory or ungated (definition confirms) is still dropped and the wait passes at once', async () => {
  const s = sim(advisoryOnlyWorld({ workflowDefinition: ALL_ADVISORY_YML }), { timeoutMs: 60_000 });
  const r = await s.run();
  assert.equal(r.output.verdict, 'passed', JSON.stringify(r.output));
  assert.deepEqual(r.output.others, []);
  assert.equal(s.elapsed(), 0);
  assert.deepEqual(s.reads.definitions.map(([, ref]) => ref), [HEAD, MERGE_BASE], 'read at the head and at the merge-base');
  const spaced = sim(advisoryOnlyWorld({ workflowDefinition: ALL_ADVISORY_YML, headRuns: [{ id: 20, workflow_id: 9, name: 'Claude review', status: 'in_progress', check_suite_id: 7, path: '.github/workflows/Claude review.yml', event: 'pull_request', pull_requests: [{ number: 5, base: { ref: 'main' } }] }] }), { timeoutMs: 60_000 });
  assert.equal((await spaced.run()).output.verdict, 'passed', 'a space in the workflow file name does not make the definition unreadable (R1-B3)');
  assert.equal(spaced.elapsed(), 0);
  const prRun = { id: 20, workflow_id: 9, name: 'Claude review', status: 'in_progress', check_suite_id: 7, path: '.github/workflows/review.yml', event: 'pull_request', pull_requests: [{ number: 5, base: { ref: 'main' } }] };
  const samePr = sim(advisoryOnlyWorld({ workflowDefinition: ALL_ADVISORY_YML, headRuns: [prRun] }), { timeoutMs: 60_000 });
  const samePrResult = await samePr.run();
  assert.equal(samePrResult.output.verdict, 'passed', 'a pull_request run listing only this PR\'s base is still dropped');
  assert.deepEqual(samePrResult.output.others, []);
  assert.equal(samePr.elapsed(), 0, 'dropped at once, not held to the timeout');
  // R3-B3: a push run executes the file at the head, so a PR that edited the workflow file (head text != merge-base text, base touched it) does not hold the wait
  const push = sim(advisoryOnlyWorld({ workflowDefinition: (t, path, ref) => (ref === HEAD ? ALL_ADVISORY_YML : null), forkPoint: { mergeBase: MERGE_BASE, baseUntouched: false }, headRuns: [{ ...prRun, event: 'push', pull_requests: [] }] }), { timeoutMs: 60_000 });
  assert.equal((await push.run()).output.verdict, 'passed');
  assert.equal(push.elapsed(), 0, 'an advisory-only push run is dropped at once');
});

// Catches: an unreadable / unparseable / dynamic definition read as "all advisory", passing before a gated job runs (fail toward waiting).
test('#1594: a workflow definition that cannot be read with confidence keeps the run in the wait (no reader, reader error, file absent, bad YAML, templated name, matrix or reusable gated job, odd path)', async () => {
  const gated = (extra) => ['jobs:', '  claude-review:', '    runs-on: x', '  next:', '    needs: claude-review', ...extra].join('\n');
  const worlds = {
    'no reader': advisoryOnlyWorld(),
    'reader error': advisoryOnlyWorld({ workflowDefinition: () => { throw new Error('HTTP 503'); } }),
    'file absent': advisoryOnlyWorld({ workflowDefinition: () => null }),
    'bad YAML': advisoryOnlyWorld({ workflowDefinition: 'jobs: [unclosed' }),
    'no jobs map': advisoryOnlyWorld({ workflowDefinition: 'name: x' }),
    'templated name': advisoryOnlyWorld({ workflowDefinition: gated(['    name: ${{ matrix.arm }}']) }),
    'matrix on a gated job': advisoryOnlyWorld({ workflowDefinition: gated(['    name: claude-review-summary', '    strategy:', '      matrix: { a: [1, 2] }']) }),
    'reusable gated job': advisoryOnlyWorld({ workflowDefinition: gated(['    uses: ./.github/workflows/x.yml']) }),
    'ungated reusable-workflow caller': advisoryOnlyWorld({ workflowDefinition: ['jobs:', '  claude-review:', '    uses: ./.github/workflows/called.yml'].join('\n') }),
    'head file differs from the merge-base file though each is advisory-only (R2-B1: the merge of the two can hold a gated non-advisory job)': advisoryOnlyWorld({ workflowDefinition: (t, path, ref) => (ref === HEAD ? ALL_ADVISORY_YML : 'jobs:\n  claude-review:\n    runs-on: x') }),
    'a base commit after the merge-base touched the file, even if the base tip equals the merge-base file (R2-B2)': advisoryOnlyWorld({ workflowDefinition: ALL_ADVISORY_YML, forkPoint: { mergeBase: MERGE_BASE, baseUntouched: false } }),
    'pull_request run listing a PR that targets another base (R3-B1)': advisoryOnlyWorld({ workflowDefinition: ALL_ADVISORY_YML, headRuns: [{ id: 20, workflow_id: 9, name: 'Claude review', status: 'in_progress', check_suite_id: 7, path: '.github/workflows/review.yml', event: 'pull_request', pull_requests: [{ number: 5, base: { ref: 'release' } }] }] }),
    'pull_request run listing no PR (R3-B1)': advisoryOnlyWorld({ workflowDefinition: ALL_ADVISORY_YML, headRuns: [{ id: 20, workflow_id: 9, name: 'Claude review', status: 'in_progress', check_suite_id: 7, path: '.github/workflows/review.yml', event: 'pull_request', pull_requests: [] }] }),
    'event outside the allowlist, e.g. pull_request_review (R4-B1)': advisoryOnlyWorld({ workflowDefinition: ALL_ADVISORY_YML, headRuns: [{ id: 20, workflow_id: 9, name: 'Claude review', status: 'in_progress', check_suite_id: 7, path: '.github/workflows/review.yml', event: 'pull_request_review', pull_requests: [{ number: 5, base: { ref: 'main' } }] }] }),
    'run without an event (R4-B1)': advisoryOnlyWorld({ workflowDefinition: ALL_ADVISORY_YML, headRuns: [{ id: 20, workflow_id: 9, name: 'Claude review', status: 'in_progress', check_suite_id: 7, path: '.github/workflows/review.yml', pull_requests: [{ number: 5, base: { ref: 'main' } }] }] }),
    'fork point unreadable': advisoryOnlyWorld({ workflowDefinition: ALL_ADVISORY_YML, forkPoint: () => { throw new Error('HTTP 503'); } }),
    'no fork-point reader': advisoryOnlyWorld({ workflowDefinition: ALL_ADVISORY_YML, forkPoint: undefined }),
    'merge-base file absent': advisoryOnlyWorld({ workflowDefinition: (t, path, ref) => (ref === HEAD ? ALL_ADVISORY_YML : null) }),
    'gated job id not advisory': advisoryOnlyWorld({ workflowDefinition: gated([]) }),
    'run path outside .github/workflows': advisoryOnlyWorld({ workflowDefinition: ALL_ADVISORY_YML, headRuns: [{ id: 20, workflow_id: 9, name: 'Claude review', status: 'in_progress', check_suite_id: 7, path: 'dynamic/x', event: 'pull_request', pull_requests: [{ number: 5, base: { ref: 'main' } }] }] }),
  };
  for (const [name, world] of Object.entries(worlds)) {
    const s = sim(world, { timeoutMs: 30_000 });
    const r = await s.run();
    assert.deepEqual(r.output.others?.map((o) => o.name), ['Claude review'], `${name}: ${JSON.stringify(r.output)}`);
    assert.equal(s.elapsed(), 30_000, name);
  }
});

test('#1211 (deny): a red non-required check NOT listed as advisory still ends the wait failed, even beside an advisory one; no advisory list read = none', async () => {
  const mixed = await sim({
    classic: present('A'), timeline: readyTimeline, advisory: ['claude-review'],
    checkRuns: [cr('A', 'success', { id: 1 }), cr('claude-review', 'failure', { id: 2, check_suite: { id: 7 } }), cr('Embed probe', 'failure', { id: 3, check_suite: { id: 7 } })],
    suiteRuns: () => () => [{ created_at: '2026-01-01T12:00:30Z' }],
  }).run();
  assert.equal(mixed.output.verdict, 'failed');
  assert.deepEqual(mixed.output.failures.map((f) => [f.name, f.source]), [['Embed probe', 'unrequired']]);
  const noList = await sim({
    classic: present('A'), timeline: readyTimeline,
    checkRuns: [cr('A', 'success', { id: 1 }), cr('claude-review', 'failure', { id: 2, check_suite: { id: 7 } })],
    suiteRuns: () => () => [{ created_at: '2026-01-01T12:00:30Z' }],
  }).run();
  assert.equal(noList.output.verdict, 'failed');
});

test('#1211 (R1-F2/B2): an advisory-list read that could not look is retried, never memoized as "no list": it ends `github` (never passed, never a failed on a check with nothing to fix); a blip then success passes', async () => {
  const world = (advisory) => ({
    classic: present('A'), timeline: readyTimeline, advisory,
    checkRuns: [cr('A', 'success', { id: 1 }), cr('claude-review', 'failure', { id: 2, check_suite: { id: 7 } })],
    suiteRuns: () => () => [{ created_at: '2026-01-01T12:00:30Z' }],
  });
  const dead = await sim(world(() => { throw new Error('HTTP 502'); })).run();
  assert.equal(dead.output.verdict, 'github', JSON.stringify(dead.output));
  let n = 0;
  const blip = await sim(world(() => { n += 1; if (n === 1) throw new Error('HTTP 502'); return ['claude-review']; })).run();
  assert.equal(blip.output.verdict, 'passed', JSON.stringify(blip.output));
  assert.deepEqual(blip.output.advisory.map((a) => a.name), ['claude-review']);
});

test('#1211 (R1-S1): the advisory list is not read at all when no non-required check is red or running (an ordinary green wait pays no extra read)', async () => {
  const s = sim({ classic: present('A'), timeline: readyTimeline, advisory: () => { throw new Error('must not be read'); }, checkRuns: [cr('A', 'success', { id: 1 })] });
  const r = await s.run();
  assert.equal(r.output.verdict, 'passed', JSON.stringify(r.output));
  assert.deepEqual(s.reads.advisory, []);
});

test('#1211: an advisory commit status (red) is exempt too, and a required check named in the list is still judged as required', async () => {
  const status = await sim({
    classic: present('A'), timeline: readyTimeline, advisory: ['deploy/review'],
    checkRuns: [cr('A', 'success', { id: 1 })],
    statuses: [st('deploy/review', 'failure', 'x', { id: 3, created_at: '2026-01-01T12:01:00Z', target_url: 'https://github.example/s/3' })],
  }).run();
  assert.equal(status.output.verdict, 'passed', JSON.stringify(status.output));
  assert.deepEqual(status.output.advisory, [{ name: 'deploy/review', state: 'fail', url: 'https://github.example/s/3' }]);
  const required = await sim({
    classic: present('A'), timeline: readyTimeline, advisory: ['A'],
    checkRuns: [cr('A', 'failure', { id: 1 })],
  }).run();
  assert.equal(required.output.verdict, 'failed');
});
