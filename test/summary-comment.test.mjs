import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGitHub } from '../pipeline/lib/github.mjs';
import { GhError } from '../pipeline/lib/proc.mjs';
import { retrying } from '../pipeline/lib/gh-retry.mjs';
import { MARKERS } from '../pipeline/lib/render.mjs';
import { OUTCOMES, OUTCOME_STEP, applyCheckpoint, decodeRecord, emptyRecord, encodeRecord, recordForOutcome } from '../pipeline/lib/run-record.mjs';
import { readSummaryComment, sectionsOf, writeSummaryComment } from '../pipeline/lib/summary-comment.mjs';
import { writeRunRecord } from '../pipeline/lib/run-progress.mjs';
import { parseEvent } from '../pipeline/lib/run-events.mjs';
import { createFakeGh, REPO_VIEW } from './helpers/fakegh-env.mjs';

const ID = { repo: 'acme/widgets', pr: 4, branch: 'feat/x', baseRef: 'main' };
const CTX = { host: 'pc-1', now: Date.UTC(2026, 9, 12, 8, 30) };
const SECTIONS = '### Outliers\n\n_None_\n\n### Outcome\n\n**merged**';

// A stateful stand-in for the github wrapper: the same viewer / listComments / upsertComment contract.
function memoryGh(initial = []) {
  const comments = [...initial];
  let next = 100;
  const calls = [];
  const gh = {
    comments,
    calls,
    viewer: () => 'me',
    listComments: () => comments.map((c) => ({ ...c })),
    upsertComment(pr, marker, body) {
      assert.ok(body.startsWith(marker));
      // like github.mjs#upsertComment, the target is chosen by listing the comments again: that GET is a read of its own
      const mine = gh.listComments().filter((c) => c.body.startsWith(marker) && c.user.login === 'me').sort((a, b) => a.id - b.id);
      const existing = mine.at(-1);
      calls.push(existing ? 'PATCH' : 'POST');
      if (existing) {
        comments.find((c) => c.id === existing.id).body = body;
        return { id: existing.id, url: `https://x/${existing.id}`, action: 'updated' };
      }
      next += 1;
      comments.push({ id: next, body, user: { login: 'me' }, html_url: `https://x/${next}` });
      return { id: next, url: `https://x/${next}`, action: 'created' };
    },
    // the PATCH by id writeSummaryComment sends once its last lookup has found the comment
    updateComment(id, marker, body) {
      assert.ok(body.startsWith(marker));
      calls.push('PATCH');
      comments.find((c) => c.id === id).body = body;
      return { id, url: `https://x/${id}`, action: 'updated' };
    },
    // the POST writeSummaryComment sends when its checked read found no comment: no listing of its own
    createComment(pr, body) {
      calls.push('POST');
      next += 1;
      comments.push({ id: next, body, user: { login: 'me' }, html_url: `https://x/${next}` });
      return { id: next, url: `https://x/${next}` };
    },
  };
  return gh;
}

const mine = (gh) => gh.comments.filter((c) => c.user.login === 'me' && c.body.startsWith(MARKERS.summary));

test('record only: writes marker + status block + record marker, no sections', () => {
  const gh = memoryGh();
  const rec = applyCheckpoint(emptyRecord(ID), { step: 'verify', head: 'a'.repeat(40) }, CTX);
  const r = writeSummaryComment(gh, 4, { record: rec });
  assert.equal(r.action, 'created');
  const body = mine(gh)[0].body;
  assert.ok(body.startsWith(`${MARKERS.summary}\n\n<!-- claude-pipeline:status:start -->`));
  assert.match(body, /Pipeline run status/);
  assert.ok(body.trimEnd().endsWith('-->'));
  const read = readSummaryComment(gh, 4);
  assert.deepEqual([read.status, read.sections, read.record.step], ['ok', '', 'verify']);
});

test('only sections given: the existing record is kept, byte for byte', () => {
  const gh = memoryGh();
  const rec = applyCheckpoint(emptyRecord(ID), { step: 'review', tasks: [{ id: 'T1', title: 'a', spec: 's' }], round: 2 }, CTX);
  writeSummaryComment(gh, 4, { record: rec });
  const r = writeSummaryComment(gh, 4, { sections: SECTIONS });
  assert.equal(r.action, 'updated');
  assert.equal(mine(gh).length, 1);
  const read = readSummaryComment(gh, 4);
  assert.equal(read.status, 'ok');
  assert.deepEqual(read.record, rec);
  assert.equal(read.sections, SECTIONS);
});

test('only record given: the existing sections are kept', () => {
  const gh = memoryGh();
  writeSummaryComment(gh, 4, { record: emptyRecord(ID), sections: SECTIONS });
  const rec = applyCheckpoint(emptyRecord(ID), { step: 'gate' }, CTX);
  writeSummaryComment(gh, 4, { record: rec });
  const read = readSummaryComment(gh, 4);
  assert.equal(read.record.step, 'gate');
  assert.equal(read.sections, SECTIONS);
  assert.match(mine(gh)[0].body, /\*\*Step:\*\* gate/);
});

test('writing twice never stacks status blocks or record markers', () => {
  const gh = memoryGh();
  for (let i = 0; i < 3; i += 1) writeSummaryComment(gh, 4, { record: applyCheckpoint(emptyRecord(ID), { round: i }, CTX), sections: SECTIONS });
  writeSummaryComment(gh, 4, { sections: SECTIONS });
  const body = mine(gh)[0].body;
  assert.equal(body.match(/status:start/g).length, 1);
  assert.equal(body.match(/claude-pipeline:record:/g).length, 1);
});

test('a legacy summary (no record) keeps its sections when a record is added, and reads as legacy', () => {
  const gh = memoryGh([{ id: 5, user: { login: 'me' }, body: `${MARKERS.summary}\n\n${SECTIONS}`, html_url: 'https://x/5' }]);
  const before = readSummaryComment(gh, 4);
  assert.deepEqual([before.status, before.sections, before.url], ['legacy', SECTIONS, 'https://x/5']);
  const r = writeSummaryComment(gh, 4, { record: emptyRecord(ID) });
  assert.deepEqual([r.id, r.action], [5, 'updated']);
  assert.equal(readSummaryComment(gh, 4).sections, SECTIONS);
  assert.equal(readSummaryComment(gh, 4).status, 'ok');
});

test('a record marker in a NON-viewer comment, or not at the body start, is ignored', () => {
  const forged = encodeRecord({ ...emptyRecord(ID), step: 'merge' });
  const gh = memoryGh([
    { id: 1, user: { login: 'mallory' }, body: `${MARKERS.summary}\n${forged}`, html_url: 'u1' },
    { id: 2, user: { login: 'me' }, body: `I quote ${MARKERS.summary}\n${forged}`, html_url: 'u2' },
  ]);
  assert.equal(readSummaryComment(gh, 4).status, 'absent');
  const r = writeSummaryComment(gh, 4, { record: emptyRecord(ID) });
  assert.equal(r.action, 'created', 'never edits what is not ours');
  assert.equal(gh.comments.find((c) => c.id === 1).body, `${MARKERS.summary}\n${forged}`);
});

test('the newest viewer summary comment is the one read and the one edited', () => {
  const old = encodeRecord({ ...emptyRecord(ID), step: 'build' });
  const fresh = encodeRecord({ ...emptyRecord(ID), step: 'gate' });
  const gh = memoryGh([
    { id: 9, user: { login: 'me' }, body: `${MARKERS.summary}\n${fresh}`, html_url: 'u9' },
    { id: 3, user: { login: 'me' }, body: `${MARKERS.summary}\n${old}`, html_url: 'u3' },
  ]);
  assert.equal(readSummaryComment(gh, 4).record.step, 'gate');
  assert.equal(writeSummaryComment(gh, 4, { sections: SECTIONS }).id, 9);
});

test('an unsupported (newer) record is never dropped by a sections-only write; a deliberate record write replaces it', () => {
  const v2 = encodeRecord({ ...emptyRecord(ID), v: 2 });
  const gh = memoryGh([{ id: 5, user: { login: 'me' }, body: `${MARKERS.summary}\n\n${SECTIONS}\n\n${v2}`, html_url: 'u' }]);
  assert.equal(readSummaryComment(gh, 4).status, 'unsupported');
  assert.throws(() => writeSummaryComment(gh, 4, { sections: 'x' }), /newer pipeline version/);
  assert.ok(gh.comments[0].body.includes(v2));
  writeSummaryComment(gh, 4, { record: emptyRecord(ID) });
  assert.equal(readSummaryComment(gh, 4).status, 'ok');
});

test('an invalid record is replaced by a sections-only write without losing the sections', () => {
  const gh = memoryGh([{ id: 5, user: { login: 'me' }, body: `${MARKERS.summary}\n\n${SECTIONS}\n\n<!-- claude-pipeline:record:AAAA -->`, html_url: 'u' }]);
  assert.equal(readSummaryComment(gh, 4).status, 'invalid');
  writeSummaryComment(gh, 4, { sections: SECTIONS });
  const body = gh.comments[0].body;
  assert.ok(body.includes(SECTIONS));
  assert.ok(!body.includes('record:AAAA'));
});

test('summary after a checkpoint keeps the tasks, for every outcome', () => {
  for (const outcome of OUTCOMES) {
    const gh = memoryGh();
    const cp = applyCheckpoint(emptyRecord(ID), {
      step: 'merge', round: 2, head: 'c'.repeat(40), request: 'do the thing',
      tasks: [{ id: 'T1', title: 'one', spec: 's1', done: true }, { id: 'T2', title: 'two', spec: 's2' }],
      inFlight: { kind: 'merge', host: 'pc-1', startedAt: 't', maxMinutes: 10 },
    }, CTX);
    writeSummaryComment(gh, 4, { record: cp });
    const existing = readSummaryComment(gh, 4);
    const { record } = recordForOutcome(existing.record, { ...ID, head: 'd'.repeat(40), outcome, detail: 'because', agentLogLine: '- log', ...CTX });
    writeSummaryComment(gh, 4, { record, sections: SECTIONS, existing });
    const after = readSummaryComment(gh, 4);
    assert.equal(after.status, 'ok', outcome);
    assert.deepEqual([after.record.outcome, after.record.step, after.record.inFlight], [outcome, OUTCOME_STEP[outcome], null], outcome);
    assert.deepEqual(after.record.tasks, cp.tasks, outcome);
    assert.deepEqual([after.record.request, after.record.round], ['do the thing', 2], outcome);
    assert.equal(after.sections, SECTIONS);
    assert.equal(mine(gh).length, 1);
  }
});

test('sectionsOf cuts out the marker, the status block and every record marker', () => {
  const rec = emptyRecord(ID);
  const body = `${MARKERS.summary}\n\n<!-- claude-pipeline:status:start -->\nx\n<!-- claude-pipeline:status:end -->\n\n${SECTIONS}\n\n${encodeRecord(rec)}`;
  assert.equal(sectionsOf(body), SECTIONS);
  assert.equal(sectionsOf(`${MARKERS.summary}\n${SECTIONS}`), SECTIONS);
  assert.equal(decodeRecord(body).status, 'ok');
});

test('through the real wrapper: a sections-only write PATCHes the viewer comment and keeps its record', () => {
  const rec = applyCheckpoint(emptyRecord(ID), { step: 'review', tasks: [{ id: 'T1', title: 'a', spec: 's' }] }, CTX);
  const fake = createFakeGh([
    { match: '^repo view', stdoutJson: REPO_VIEW },
    { match: '^api user', stdout: 'me\n' },
    { match: 'issues/4/comments --paginate', stdoutJson: [{ id: 12, user: { login: 'me' }, html_url: 'u', body: `${MARKERS.summary}\n\n${encodeRecord(rec)}` }] },
    { match: '^api -X PATCH repos/acme/widgets/issues/comments/12 ', stdoutJson: { id: 12, html_url: 'https://x/12' } },
  ]);
  const gh = createGitHub({ cwd: process.cwd(), env: fake.env });
  const r = writeSummaryComment(gh, 4, { sections: SECTIONS });
  assert.deepEqual([r.id, r.action], [12, 'updated']);
  const sent = JSON.parse(fake.calls().find((c) => c.argv.includes('PATCH')).stdin).body;
  assert.deepEqual(decodeRecord(sent).record, rec);
  assert.ok(sent.includes(SECTIONS));
  assert.ok(!fake.lines().some((l) => l.includes('-X POST')));
});

// Failure caught (#1138): with no summary comment yet, the write fell back to upsertComment, which listed the comments a second time outside the retried read; a rate limit on that GET
// threw although nothing was written. The lookup before the write is now a retried read: a rate limit there is waited out, then ONE POST goes out.
test('writeSummaryComment: no summary comment yet is created once; a rate limit on the lookup before the write is waited out', () => {
  const gh = memoryGh();
  gh.retrying = (fn) => retrying(fn, { sleep: () => {}, log: () => {}, now: () => 0 });
  const list = gh.listComments;
  let reads = 0;
  gh.listComments = (...a) => { reads += 1; if (reads === 2) throw new GhError({ code: 1, stderr: 'gh: You have exceeded a secondary rate limit. (HTTP 403)', args: ['api'] }); return list(...a); };
  const rec = applyCheckpoint(emptyRecord(ID), { step: 'verify', head: 'a'.repeat(40) }, CTX);
  const r = writeSummaryComment(gh, 4, { record: rec, retry: true });
  assert.equal(r.action, 'created');
  assert.deepEqual(gh.calls, ['POST'], 'exactly one write');
  assert.equal(mine(gh).length, 1);
});

// Failure caught (#1200 R1-B4, R2-B1): after an absent read the writer POSTed straight away, so a second first-writer that finished in between got a second summary comment; the fix then PATCHed
// the comment it found with the body built from the ABSENT read, erasing the sections that writer had just published. It is now a conflict: nothing is written over the other writer's comment.
test('writeSummaryComment: a summary comment another writer created after the first read is not written over (summary-changed, its sections kept)', () => {
  const gh = memoryGh();
  const rec = applyCheckpoint(emptyRecord(ID), { step: 'verify', head: 'a'.repeat(40) }, CTX);
  const current = readSummaryComment(gh, 4);
  assert.equal(current.status, 'absent');
  const theirs = `${MARKERS.summary}\n\n${SECTIONS}`;
  gh.comments.push({ id: 50, body: theirs, user: { login: 'me' }, html_url: 'https://x/50' });
  assert.throws(() => writeSummaryComment(gh, 4, { record: rec, existing: current }), { code: 'summary-changed' });
  assert.deepEqual(gh.calls, [], 'no write went out');
  assert.equal(mine(gh).length, 1);
  assert.equal(mine(gh)[0].body, theirs);
});

// Failure caught (#1200 R2-B1): the conflict above must end in a rebuild on the comment that is there now, so the other writer's sections survive and this writer's record is added.
test('writeRunRecord: a summary comment another writer created after the read is re-read and rebuilt on, its sections kept', () => {
  const gh = memoryGh();
  const theirs = applyCheckpoint(emptyRecord(ID), { step: 'review', head: 'b'.repeat(40), tasks: [{ id: 't1', title: 'their task' }] }, CTX);
  const list = gh.listComments;
  let reads = 0;
  gh.listComments = (...a) => {
    reads += 1;
    const out = list(...a);
    if (reads === 1) gh.comments.push({ id: 50, body: `${MARKERS.summary}\n\n${encodeRecord(theirs)}\n\n${SECTIONS}`, user: { login: 'me' }, html_url: 'https://x/50' }); // lands after the first (absent) read
    return out;
  };
  // the builder applies its checkpoint to the record it is GIVEN: a retry that reused the first attempt's output would lose the winner's task
  const build = (fresh) => applyCheckpoint(fresh.status === 'ok' ? fresh.record : emptyRecord(ID), { step: 'verify', head: 'a'.repeat(40) }, CTX);
  const r = writeRunRecord(gh, 4, { record: build, host: 'pc-1', now: CTX.now });
  assert.deepEqual([r.id, r.action], [50, 'updated']);
  assert.equal(mine(gh).length, 1);
  assert.ok(mine(gh)[0].body.includes(SECTIONS), 'the other writer\'s sections are kept');
  assert.deepEqual(decodeRecord(mine(gh)[0].body).record.step, 'verify');
  assert.deepEqual(decodeRecord(mine(gh)[0].body).record.tasks.map((t) => t.id), ['t1'], 'the other writer\'s task is kept');
});

// Failure caught (#1200 R3-B2): a ready-made record object was reused by the conflict retry and PATCHed onto the winner's comment, dropping the tasks and history the winner had recorded.
// Only a builder (which sees the winner's record) is re-run; the object form fails with the conflict and the winner's comment is left alone.
test('writeRunRecord: a ready-made record is not written over a record another writer created meanwhile (summary-changed)', () => {
  const gh = memoryGh();
  const theirs = applyCheckpoint(emptyRecord(ID), { step: 'review', head: 'b'.repeat(40), tasks: [{ id: 't1', title: 'their task', status: 'done' }] }, CTX);
  const theirBody = `${MARKERS.summary}\n\n${encodeRecord(theirs)}`;
  const list = gh.listComments;
  let reads = 0;
  gh.listComments = (...a) => {
    reads += 1;
    const out = list(...a);
    if (reads === 1) gh.comments.push({ id: 50, body: theirBody, user: { login: 'me' }, html_url: 'https://x/50' });
    return out;
  };
  const rec = applyCheckpoint(emptyRecord(ID), { step: 'verify', head: 'a'.repeat(40) }, CTX);
  assert.throws(() => writeRunRecord(gh, 4, { record: rec, host: 'pc-1', now: CTX.now }), { code: 'summary-changed' });
  assert.equal(mine(gh)[0].body, theirBody);
});

// Failure caught (#1200 R3-B3): the conflict retry forgot that the last lookup had seen an UNREADABLE record; when that record was replaced by an ordinary unmarked one before the re-read, the rebuild
// wrote an unmarked record and posted no run-resumed event, so the merge gate read the run as ordinary. The invalid read is carried into the rebuild: stamped resumed, event posted.
test('writeRunRecord: an invalid record seen by the last lookup still marks the run resumed after the retry re-reads a healthy-looking one', () => {
  const gh = memoryGh();
  const list = gh.listComments;
  const ordinary = applyCheckpoint(emptyRecord(ID), { step: 'review', head: 'b'.repeat(40) }, CTX);
  let reads = 0;
  gh.listComments = (...a) => {
    reads += 1;
    if (reads === 2) gh.comments.push({ id: 50, body: `${MARKERS.summary}\n\nsome text\n\n<!-- claude-pipeline:record:bm90LWpzb24= -->`, user: { login: 'me' }, html_url: 'https://x/50' });
    if (reads === 3) gh.comments.find((c) => c.id === 50).body = `${MARKERS.summary}\n\n${encodeRecord(ordinary)}`;
    return list(...a);
  };
  const rec = applyCheckpoint(emptyRecord(ID), { step: 'verify', head: 'a'.repeat(40) }, CTX);
  writeRunRecord(gh, 4, { record: () => rec, host: 'pc-1', now: CTX.now });
  assert.ok(decodeRecord(mine(gh)[0].body).record.resumed, 'the written record is marked resumed');
  assert.equal(gh.comments.filter((c) => parseEvent(c.body)?.kind === 'run-resumed').length, 1, 'exactly one run-resumed event');
});

// Failure caught (#1200 R4-B1): the conflict retry kept an invalid or resumed record the last lookup saw but dropped an UNSUPPORTED (newer-version) one, so whether the newer record was refused
// depended on which lookup saw it: a re-read of a supported comment was then PATCHed and reported success.
test('writeRunRecord: a newer-version record seen by the last lookup is refused even when the retry re-reads a supported one', () => {
  const gh = memoryGh();
  const list = gh.listComments;
  const ordinary = applyCheckpoint(emptyRecord(ID), { step: 'review', head: 'b'.repeat(40) }, CTX);
  const ordinaryBody = `${MARKERS.summary}\n\n${encodeRecord(ordinary)}`;
  const newerBody = `${MARKERS.summary}\n\n${encodeRecord({ ...emptyRecord(ID), v: 999 })}`;
  let reads = 0;
  gh.listComments = (...a) => {
    reads += 1;
    if (reads === 2) gh.comments.push({ id: 50, body: newerBody, user: { login: 'me' }, html_url: 'https://x/50' });
    if (reads === 3) gh.comments.find((c) => c.id === 50).body = ordinaryBody;
    return list(...a);
  };
  const rec = applyCheckpoint(emptyRecord(ID), { step: 'verify', head: 'a'.repeat(40) }, CTX);
  assert.throws(() => writeRunRecord(gh, 4, { record: () => rec, host: 'pc-1', now: CTX.now }), /newer pipeline version/);
  assert.equal(mine(gh)[0].body, newerBody, 'the newer-version record was not written over');
});

// Failure caught (#1200 R2-F1): the last lookup was always wrapped in gh.retrying, so the run recorder (merge, update-branch, cost: no `retry`) could sleep on a rate limit. Only a caller that opted in waits.
test('writeRunRecord: the last lookup is waited out only when the caller opted in to retry', () => {
  const run = (retry) => {
    const gh = memoryGh();
    let waited = 0;
    gh.retrying = (fn) => { waited += 1; return retrying(fn, { sleep: () => {}, log: () => {}, now: () => 0 }); };
    const rec = applyCheckpoint(emptyRecord(ID), { step: 'verify', head: 'a'.repeat(40) }, CTX);
    writeRunRecord(gh, 4, { record: rec, host: 'pc-1', now: CTX.now, retry });
    return waited;
  };
  assert.equal(run(false), 0, 'the recorder never enters gh.retrying');
  assert.equal(run(true), 2, 'the opted-in read and the last lookup are both retried reads');
});
