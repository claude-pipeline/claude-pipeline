// A stand-in for `gh` that remembers the PR's comments, for the publication tests (test/review-publish.test.mjs, test/cli-triage-claude.test.mjs).
// Same script format and call log as fake-gh.mjs (PIPELINE_FAKE_GH_SCRIPT, PIPELINE_FAKE_GH_LOG) plus a state file (PIPELINE_FAKE_GH_STATE):
//   { me: "<login>", comments: [{id, body, user:{login}, created_at, updated_at}], seq, fail: { write?: true, list?: true, writeAfter?: <n comment writes allowed>, lostAnswer?: true, emptyAnswer?: true, hideReads?: <n>, noUrl?: true, rival?: true, relist?: "<stderr>", edited?: true, editedAfterRead?: true, getById?: "<stderr>", filedMeanwhile?: [issues] }, frozen?: [comments] }
// `frozen`: the listing answers THIS list (a stale read) while writes still land on the live comments: a writer that read before another one wrote.
// Routes: `api user` (the viewer), GET .../issues/N/comments --paginate, GET .../issues/comments/ID, POST .../issues/N/comments, PATCH .../issues/comments/ID. Anything else is
// answered by the script. A state file shared by two checkouts is how two worktrees of one PR see each other's publications.
// The state is written atomically (temp file + rename, retried on Windows' transient EPERM/EACCES/EBUSY) and read with a bounded retry, so a process that
// starts while another is mid-write never sees an empty or partial file (#998). The routes that change the state (POST, PATCH) run under an exclusive
// lock file (read, change, save), so two concurrent writers never both start from the same snapshot; the read-only routes take no lock.
import { appendFileSync, closeSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const joined = argv.join(' ');
const stdin = argv.includes('--input') ? (() => { try { return readFileSync(0, 'utf8'); } catch { return ''; } })() : '';
if (process.env.PIPELINE_FAKE_GH_LOG) appendFileSync(process.env.PIPELINE_FAKE_GH_LOG, `${JSON.stringify({ argv, cwd: process.cwd(), stdin })}\n`);

const file = process.env.PIPELINE_FAKE_GH_STATE;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const lockFile = `${file}.lock`;
const takeLock = () => {
  const deadline = Date.now() + 10000;
  for (;;) {
    try {
      closeSync(openSync(lockFile, 'wx'));
      process.on('exit', () => rmSync(lockFile, { force: true })); // also on a throw: the lock never outlives the process
      return;
    } catch (e) {
      if (e.code !== 'EEXIST' && e.code !== 'EPERM' && e.code !== 'EACCES' && e.code !== 'EBUSY') throw e;
    }
    // A waiter never deletes the lock (a paused holder would then overwrite a write that landed meanwhile): only a killed holder leaves one behind.
    if (Date.now() > deadline) throw new Error(`fake-gh-comments: lock ${lockFile} still held after 10 s (a holder killed mid-write? delete it)`);
    sleep(20);
  }
};
if (/^api -X (POST|PATCH) /.test(joined)) takeLock();
const readState = () => {
  for (let attempt = 0; ; attempt++) {
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      if (attempt >= 40) throw e; // ~2 s in all, then the original error
      sleep(50);
    }
  }
};
const writeState = (data) => {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, data);
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(tmp, file);
      return;
    } catch (e) {
      if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) {
        rmSync(tmp, { force: true });
        throw e;
      }
      sleep(25);
    }
  }
};
const state = readState();
// Only the routes that change the state (POST, PATCH, failures included: writable() counts the attempt) save it, through `outSaved`; a read-only route
// or a PATCH of a missing comment changed nothing and must not save its snapshot over a concurrent write's newer state.
const out = (json, code = 0, stderr = '') => {
  if (json !== undefined) process.stdout.write(typeof json === 'string' ? json : JSON.stringify(json));
  if (stderr) process.stderr.write(stderr);
  process.exitCode = code;
};
const outSaved = (...args) => {
  writeState(JSON.stringify(state));
  out(...args);
};
const stamp = () => new Date(Date.UTC(2026, 10, 5, 10, 0, 0) + (state.seq = (state.seq ?? 0) + 1) * 1000).toISOString().replace('.000Z', 'Z');
const loseLastFingerprint = (c) => { c.body = c.body.replace(/,[^, ]+ -->/, ' -->'); };
// fail.editedAfterRead: the edit lands right after the first read (listing or by id) that follows the POST, so only a later read shows it
const editAfterRead = () => {
  if (!state.editNext) return;
  loseLastFingerprint(state.comments.find((c) => c.id === state.editNext));
  delete state.editNext;
  writeState(JSON.stringify(state));
};
const writable = () => {
  state.writes = (state.writes ?? 0) + 1;
  return !(state.fail?.write || (Number.isInteger(state.fail?.writeAfter) && state.writes > state.fail.writeAfter));
};

if (/^api user/.test(joined)) {
  out(`${state.me ?? 'me'}\n`);
} else if (/^api repos\/[^/]+\/[^/]+\/issues\/\d+\/comments --paginate/.test(joined)) {
  if (state.fail?.list) out(undefined, 1, 'gh: Server Error (HTTP 502)');
  // fail.relist: once a comment write was attempted, every listing fails with this text (a read-back that cannot be made)
  else if (state.fail?.relist && state.writes > 0) out(undefined, 1, state.fail.relist);
  else if (state.hidden?.reads > 0) {
    // fail.hideReads: the comment just posted is missing from the next n listings (a read-back that does not show it yet)
    const hide = state.hidden;
    hide.reads -= 1;
    writeState(JSON.stringify(state));
    out((state.frozen ?? state.comments).filter((c) => c.id !== hide.id));
  } else out(state.frozen ?? state.comments);
  editAfterRead();
} else if (/^api repos\/[^/]+\/[^/]+\/issues\/comments\/\d+$/.test(joined)) {
  // fail.getById: reading one comment fails with this text; fail.noUrl: it answers without a URL, as the POST did
  const c = state.comments.find((x) => String(x.id) === /comments\/(\d+)$/.exec(joined)[1]);
  if (state.fail?.getById) out(undefined, 1, state.fail.getById);
  else if (!c) out(undefined, 1, 'gh: Not Found (HTTP 404)');
  else out(state.fail?.noUrl ? { ...c, html_url: undefined } : c);
  editAfterRead();
} else if (state.fail?.filedMeanwhile && state.writes > 0 && /^api repos\/[^/]+\/[^/]+\/issues\?creator=/.test(joined)) {
  // fail.filedMeanwhile: once a comment write was attempted, the listing of our issues shows these (another machine filed them)
  out(state.fail.filedMeanwhile);
} else if (/^api -X POST repos\/[^/]+\/[^/]+\/issues\/\d+\/comments/.test(joined)) {
  if (!writable()) {
    outSaved(undefined, 1, 'gh: Server Error (HTTP 502)');
  } else {
    const add = () => {
      const t = stamp();
      const id = 1000 + (state.comments.length + 1);
      state.comments.push({ id, body: JSON.parse(stdin).body, user: { login: state.me ?? 'me' }, created_at: t, updated_at: t, html_url: `https://github.com/x/y/pull/1#issuecomment-${id}` });
      return id;
    };
    // fail.rival: another writer of the same account posts the same text first (a lower id), after this caller's lookup
    if (state.fail?.rival) add();
    const id = add();
    // fail.edited: the stored comment's marker loses its last fingerprint before anyone reads it again
    if (state.fail?.edited) loseLastFingerprint(state.comments.at(-1));
    if (state.fail?.editedAfterRead) state.editNext = id;
    if (state.fail?.hideReads) state.hidden = { id, reads: state.fail.hideReads };
    // fail.lostAnswer: the comment IS written but the caller gets an error (a response lost on the way back)
    if (state.fail?.lostAnswer) outSaved(undefined, 1, 'gh: Server Error (HTTP 502)');
    // fail.emptyAnswer: the comment IS written and gh exits 0, but the answer is empty (the caller reads null)
    else if (state.fail?.emptyAnswer) outSaved('');
    // fail.noUrl: the comment IS written and the answer has its id but no URL
    else outSaved({ id, ...(state.fail?.noUrl ? {} : { html_url: `https://github.com/x/y/pull/1#issuecomment-${id}` }) });
  }
} else if (/^api -X PATCH repos\/[^/]+\/[^/]+\/issues\/comments\/\d+/.test(joined)) {
  const c = state.comments.find((x) => String(x.id) === /comments\/(\d+)/.exec(joined)[1]);
  if (!c) {
    out(undefined, 1, 'gh: Server Error (HTTP 502)');
  } else if (!writable()) {
    outSaved(undefined, 1, 'gh: Server Error (HTTP 502)');
  } else {
    c.body = JSON.parse(stdin).body;
    c.updated_at = stamp();
    outSaved({ id: c.id, html_url: c.html_url });
  }
} else {
  const hit = JSON.parse(readFileSync(process.env.PIPELINE_FAKE_GH_SCRIPT, 'utf8')).find((e) => new RegExp(e.match).test(joined));
  if (!hit) out(undefined, 99, `fake-gh-comments: no match for ${joined}`);
  else out(hit.stdoutJson !== undefined ? hit.stdoutJson : hit.stdout, hit.code ?? 0, hit.stderr ?? '');
}
