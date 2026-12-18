// #1190: `pipeline live-db apply` runs the committed migration file once the owner's go (typed here; the click path shares the claim) or auto-apply admits it. The supabase binary is a seam (ctx.supabase),
// so nothing here depends on a real CLI or a POSIX shell: the seam records what it was asked to run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createTmpRepo } from './helpers/tmprepo.mjs';
import { OWNER_ENTRY, linesOf } from './helpers/owner-go.mjs';
import { seedRegistry } from './helpers/db-refs-owner.mjs';
import { buildBlock, liveDbGoOutcome, sha256Of } from '../pipeline/hooks/lib/live-db-go.mjs';
import { defaultSupabase, run as runCommand, trustedEnv } from '../pipeline/commands/live-db.mjs';
import { UsageError } from '../pipeline/lib/cli.mjs';

const REF = 'abcdefghij0123456789';
const OTHER = 'klmnopqrst0123456789';
const DEV = 'zyxwvutsrq9876543210';
const NAME = '20261117000000_add_col';
const FILE = `supabase/migrations/${NAME}.sql`;
const SQL = 'alter table t add column c int;\n';
const GO = `go migration ${NAME}`;
// R1-B7/R2-B1/R2-B2: what the apply sends for a file named NAME: the migration-history stamp (creates the history if missing, stops when the version is recorded) right after BEGIN, the file, a terminating `;`, COMMIT. Spelled out here, not rebuilt from the module.
const STAMP = "DO $pipeline_stamp$ BEGIN CREATE SCHEMA IF NOT EXISTS supabase_migrations; CREATE TABLE IF NOT EXISTS supabase_migrations.schema_migrations (version text NOT NULL PRIMARY KEY); IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'supabase_migrations.schema_migrations'::regclass AND attname = 'statements' AND attnum > 0 AND NOT attisdropped) THEN ALTER TABLE supabase_migrations.schema_migrations ADD COLUMN IF NOT EXISTS statements text[]; END IF; IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'supabase_migrations.schema_migrations'::regclass AND attname = 'name' AND attnum > 0 AND NOT attisdropped) THEN ALTER TABLE supabase_migrations.schema_migrations ADD COLUMN IF NOT EXISTS name text; END IF; IF EXISTS (SELECT 1 FROM supabase_migrations.schema_migrations WHERE version = '20261117000000') THEN RAISE EXCEPTION 'pipeline_recorded: migration version 20261117000000 is already in the history'; END IF; INSERT INTO supabase_migrations.schema_migrations (version, name) VALUES ('20261117000000', 'add_col'); END $pipeline_stamp$;";
const wrapOf = (sql) => `BEGIN;\n${STAMP}\n${sql}${sql.endsWith('\n') ? '' : '\n'};\nCOMMIT;\n`;
// R3-B4: the apply refuses on win32 before the probe, and the fake CLI isolates the database but not the host: every run here is a POSIX one unless a test says otherwise (the Windows refusal test passes platform: 'win32').
const run = (argv, ctx = {}) => runCommand(argv, { platform: 'linux', ...ctx });
const OK_RUN = { code: 0, stdout: '', stderr: '', timedOut: false, overBuffer: false };

// A fake supabase: records every apply run (with the SQL it was given on stdin) and answers `answer`; the read-only probe that comes before the claim is recorded apart in `probes` and answers `probe`.
function fakeSupabase(answer = OK_RUN, probe = OK_RUN) {
  const calls = [];
  const probes = [];
  return {
    calls,
    probes,
    resolve: () => '/fake/bin/supabase',
    run: (file, args, opts) => {
      const content = opts.input;
      if (args.includes('--read-only')) { probes.push({ file, args, opts, content }); return probe; }
      calls.push({ file, args, opts, content });
      return typeof answer === 'function' ? answer() : answer;
    },
  };
}

// One session: registry (REF live, OTHER live, DEV dev), a repo with the migration committed, the block shown and the owner's go typed in the session's MAIN transcript (<session>.jsonl).
// `transcriptName`: another file name or a subagent folder for the go's transcript; `typed`: false = no go at all.
function scene(t, { sql = SQL, file = FILE, transcriptName = null, typed = true, flag = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'cp-live-db-apply-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  seedRegistry(home, { refs: [
    { ref: REF, name: 'EagleWatch prod', repo: 'acme/widgets', kind: 'live', ...(flag ? { autoMigrations: true, autoSince: '2026-11-01T00:00:00Z' } : {}) },
    { ref: OTHER, name: 'Other live', repo: 'acme/widgets', kind: 'live' },
    { ref: DEV, name: 'Scratch', repo: 'acme/widgets', kind: 'dev' },
  ] });
  const repo = createTmpRepo();
  repo.git(['remote', 'add', 'origin', 'https://github.com/acme/widgets.git']);
  repo.write(file, sql);
  const head = repo.commit('init');
  const session = `sess-${randomUUID()}`;
  const folder = join(home, '.claude-t', 'projects', '-repo', ...(transcriptName?.includes('/') ? [dirname(transcriptName)] : []));
  mkdirSync(folder, { recursive: true });
  const transcript = join(folder, transcriptName?.split('/').pop() ?? `${session}.jsonl`);
  const s = { home, repo, head, session, transcript, supabase: fakeSupabase() };
  if (typed) {
    const at = Date.now() - 60_000;
    const block = buildBlock({ op: 'migration', ref: REF, label: 'EagleWatch prod', name: NAME, file, head, repo: 'acme/widgets', dir: repo.dir, sql, summary: 'adds c' }).join('\n');
    const promptId = `pid-${randomUUID()}`;
    writeFileSync(transcript, linesOf([
      { type: 'user', message: { content: 'apply' }, promptId: `pid-${randomUUID()}`, ...OWNER_ENTRY, timestamp: new Date(at - 5000).toISOString() },
      { type: 'assistant', message: { content: [{ type: 'text', text: block }] } },
      { type: 'user', message: { content: GO }, promptId, ...OWNER_ENTRY, timestamp: new Date(at).toISOString() },
    ]));
    const out = liveDbGoOutcome({ hook_event_name: 'UserPromptSubmit', session_id: session, transcript_path: transcript, cwd: repo.dir, prompt: GO, prompt_id: promptId }, { home, now: () => at });
    assert.ok(out?.record, JSON.stringify(out));
  }
  return s;
}
const apply = (s, over = [], ctx = {}) => run(['apply', '--project', REF, '--file', FILE, ...over], { home: s.home, cwd: s.repo.dir, env: { CLAUDE_CODE_SESSION_ID: s.session }, supabase: s.supabase, ...ctx });

test('a typed go of this session: supabase runs once with the exact args and a file holding BEGIN + the committed bytes + COMMIT, then the temp dir is gone', async (t) => {
  // Failure caught: the apply running different bytes than the owner approved (a retyped or trimmed file), without the transaction, or leaving the SQL in a temp folder.
  const s = scene(t);
  const r = await apply(s);
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.equal(s.supabase.calls.length, 1);
  const [c] = s.supabase.calls;
  assert.equal(c.file, '/fake/bin/supabase');
  assert.deepEqual(c.args.slice(0, 6), ['db', 'query', `--remote=${REF}`, '--yes', '-f', '/dev/stdin']);
  assert.equal(c.content, wrapOf(SQL));
  assert.notEqual(c.opts.cwd, s.repo.dir, 'run from a private temp dir: no repo config is read');
  assert.equal(c.opts.timeoutMs, 15 * 60 * 1000);
  assert.equal(existsSync(c.opts.cwd), false, 'the temp dir is removed');
  assert.deepEqual({ ok: r.output.ok, applied: r.output.applied, attempted: r.output.attempted, via: r.output.via, name: r.output.name, ref: r.output.ref, label: r.output.label, sqlSha256: r.output.sqlSha256, commit: r.output.commit, exitCode: r.output.exitCode, timedOut: r.output.timedOut }, { ok: true, applied: true, attempted: true, via: 'go', name: NAME, ref: REF, label: 'EagleWatch prod', sqlSha256: sha256Of(SQL), commit: s.head, exitCode: 0, timedOut: false });
  // a file with no final newline: COMMIT is never on the file's last line
  const bare = scene(t, { sql: 'select 1;' });
  assert.equal((await apply(bare)).exitCode, 0);
  assert.equal(bare.supabase.calls[0].content, wrapOf('select 1;'));
  // the probe ran first, read-only, against the same project from the same temp dir, before the one apply
  assert.equal(s.supabase.probes.length, 1);
  assert.deepEqual(s.supabase.probes[0].args.slice(0, 6), ['db', 'query', '--read-only', `--remote=${REF}`, '-f', '/dev/stdin']);
  assert.equal(s.supabase.probes[0].opts.cwd, c.opts.cwd);
});

test('R1-B1/R2-B7: the apply and the probe get the SQL on stdin and no file holds it; Windows is refused before the claim', async (t) => {
  // Failure caught: supabase reopening a temp path after the approval check, so a same-user process can swap the bytes while the result still reports the approved hash; on Windows nothing proves which bytes the CLI read.
  const s = scene(t);
  let seenFiles = null;
  const base = fakeSupabase();
  s.supabase = { calls: base.calls, probes: base.probes, resolve: base.resolve, run: (file, args, opts) => { if (!args.includes('--read-only')) seenFiles = readdirSync(opts.cwd); return base.run(file, args, opts); } };
  assert.equal((await apply(s, [], { platform: 'linux' })).exitCode, 0);
  assert.equal(base.calls[0].content, wrapOf(SQL));
  assert.equal(base.calls[0].args.at(-1), '/dev/stdin');
  assert.equal(base.probes[0].args.at(-1), '/dev/stdin');
  assert.match(base.probes[0].opts.input, /^select case when to_regclass\('supabase_migrations\.schema_migrations'\) is null then 1 /);
  assert.deepEqual(seenFiles, [], 'no file in the run directory holds the SQL');
  assert.ok(!base.calls[0].args.some((a) => a.endsWith('.sql')), 'no -f <temp path>');

  // a CLI that cannot read /dev/stdin fails the probe: exit 3, the go is unused
  const noStdin = scene(t);
  noStdin.supabase = fakeSupabase(OK_RUN, { ...OK_RUN, code: 1, stderr: 'failed to read SQL file' });
  assert.equal((await apply(noStdin, [], { platform: 'linux' })).exitCode, 3);
  assert.equal(noStdin.supabase.calls.length, 0);
  assert.equal((await apply(noStdin, [], { platform: 'linux', supabase: fakeSupabase() })).exitCode, 0, 'the go was never claimed');

  // Windows: refused before the CLI is probed or the go claimed; the owner applies the file
  const win = scene(t);
  const w = await apply(win, [], { platform: 'win32' });
  assert.equal(w.exitCode, 1);
  assert.equal(w.output.reason, 'windows');
  assert.equal(w.output.attempted, false);
  assert.equal(win.supabase.calls.length + win.supabase.probes.length, 0);
  assert.equal((await apply(win, [], { platform: 'linux' })).exitCode, 0, 'the refusal burnt nothing');
});

test('R2-B4 / R5-B2: the default runner gives a real child the exact SQL as /dev/stdin (macOS: piped, no file; Linux: a read-only unlinked file the child cannot reopen for writing)', { skip: process.platform === 'win32' }, (t) => {
  // Failure caught: `supabase db query -f /dev/stdin` failing with ENXIO on Linux because the child's stdin was Node's socketpair, so the read-only probe refused every apply there; and (R5-B2) the SQL held by a descriptor or file that a same-user process can still rewrite after the byte check.
  const dir = mkdtempSync(join(tmpdir(), 'cp-live-db-stdin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const text = `select 'ä';\n${'x'.repeat(200_000)}\n`;
  // the child reads the way the CLI does: it OPENS the path /dev/stdin; it also reports what its working directory (the private run directory) holds while it runs, whether /dev/stdin reopens for writing, whether descriptor 0 is a regular file, and (Linux) the access mode of descriptor 0
  const probe = "const fs = require('fs'); const body = fs.readFileSync('/dev/stdin', 'utf8'); let w = 'opened'; try { fs.closeSync(fs.openSync('/dev/stdin', 'r+')); } catch (e) { w = e.code; } let acc = null; if (process.platform === 'linux') acc = parseInt(/^flags:\\s*(\\d+)/m.exec(fs.readFileSync('/proc/self/fdinfo/0', 'utf8'))[1], 8) & 3; process.stdout.write(JSON.stringify({ body, entries: fs.readdirSync('.'), w, isFile: fs.fstatSync(0).isFile(), acc }));";
  const r = defaultSupabase.run(process.execPath, ['-e', probe], { cwd: dir, env: process.env, replaceEnv: true, input: text, timeoutMs: 20_000, maxBuffer: 1 << 20 });
  assert.equal(r.code, 0, r.stderr);
  const got = JSON.parse(r.stdout);
  assert.equal(got.body, text, 'the child reads the exact bytes');
  assert.deepEqual(got.entries, [], 'no file holds the SQL in the private directory, while the child runs or after');
  assert.deepEqual(readdirSync(dir), []);
  // the write reopen is refused on Linux (/proc/self/fd/0 of a read-only description on a 0400 inode); macOS has no file at all, and root bypasses modes
  if (process.platform === 'linux' && process.getuid?.() !== 0) assert.equal(got.w, 'EACCES');
  // the reopen result alone cannot tell the two fixes from their reverts (mode 0400 denies a fresh r+ open even when the inherited descriptor is writable; on macOS the reopen is ignored), so the descriptor itself is checked
  if (process.platform === 'darwin') assert.equal(got.isFile, false, "macOS: the child's stdin is a pipe, not a file");
  if (process.platform === 'linux') assert.equal(got.acc, 0, "Linux: the child's stdin descriptor is O_RDONLY, not the read-write one");
});

test('R1-B5: transaction control inside the file is refused before the claim (mid-file COMMIT, ROLLBACK, BEGIN not first, PREPARE TRANSACTION); a self-wrapped file and savepoints run', async (t) => {
  // Failure caught: a mid-file COMMIT keeping a backfill after a later statement fails, or a trailing ROLLBACK undoing everything while the CLI still reports applied.
  const bad = {
    'a COMMIT in the middle': 'update t set a = 1;\ncommit;\nalter table t add column c int;\n',
    'a ROLLBACK at the end': 'alter table t add column c int;\nrollback;\n',
    'ABORT': 'abort;\nselect 1;\n',
    'a second BEGIN': 'begin;\nselect 1;\nbegin;\nselect 2;\ncommit;\n',
    'END before the last statement': 'select 1;\nend;\nselect 2;\n',
    'PREPARE TRANSACTION': 'begin;\nselect 1;\nprepare transaction \'x\';\n',
    'COMMIT PREPARED': 'commit prepared \'x\';\n',
    'text the tokenizer cannot read': "select 'unterminated;\n",
  };
  for (const [what, sql] of Object.entries(bad)) {
    const s = scene(t, { sql });
    const r = await apply(s);
    assert.equal(r.exitCode, 1, what);
    assert.equal(r.output.reason, 'transaction-control', what);
    assert.match(r.output.message, /transaction|SQL statements/, what);
    assert.equal(s.supabase.calls.length + s.supabase.probes.length, 0, `${what}: supabase never ran`);
  }
  // allowed: self-wrapped, savepoints (ROLLBACK TO is not a rollback), a function body with BEGIN ATOMIC ... END followed by more statements, a DO block
  const fine = [
    'begin;\nalter table t add column c int;\ncommit;\n',
    'START TRANSACTION;\nselect 1;\nEND;\n',
    'savepoint a;\nselect 1;\nrollback to savepoint a;\nrelease savepoint a;\n',
    'savepoint a;\nrollback work to savepoint a;\nrollback transaction to a;\n',
    'create function f() returns int language sql begin atomic select 1; end;\nselect 2;\n',
    'do $$ begin perform 1; end $$;\n',
  ];
  for (const sql of fine) {
    const s = scene(t, { sql });
    const r = await apply(s);
    assert.equal(r.exitCode, 0, `${sql}: ${JSON.stringify(r.output)}`);
    assert.equal(s.supabase.calls.length, 1);
  }
});

test('#1199: a statement Postgres rejects inside a transaction block is refused before the claim (reason no-transaction); the same words in a comment, a string or a function body are not', async (t) => {
  // Failure caught: `CREATE INDEX CONCURRENTLY` / `VACUUM` reaching Postgres inside the wrapper's BEGIN … COMMIT, failing only after the owner's go was claimed (the go spent for nothing); or a function body that merely says VACUUM wrongly blocking a valid file.
  const bad = {
    'CREATE INDEX CONCURRENTLY': ['create index concurrently i on t (c);\n', /CREATE INDEX CONCURRENTLY/],
    'CREATE UNIQUE INDEX CONCURRENTLY after another statement': ['alter table t add column c int;\n-- then the index\nCREATE UNIQUE INDEX CONCURRENTLY i ON t (c);\n', /CREATE UNIQUE INDEX CONCURRENTLY/],
    'DROP INDEX CONCURRENTLY': ['drop index concurrently if exists i;\n', /DROP INDEX CONCURRENTLY/],
    'REINDEX with CONCURRENTLY': ['reindex (verbose) table concurrently t;\n', /REINDEX/],
    'REINDEX SCHEMA without CONCURRENTLY': ['reindex schema public;\n', /REINDEX SCHEMA/],
    'REINDEX DATABASE with options': ['reindex (verbose) database d;\n', /REINDEX DATABASE/],
    'REINDEX SYSTEM CONCURRENTLY': ['reindex system concurrently d;\n', /REINDEX SYSTEM/],
    'ALTER TABLE DETACH PARTITION CONCURRENTLY': ['alter table t detach partition p concurrently;\n', /DETACH PARTITION/],
    'REINDEX with a long option list, CONCURRENTLY after TABLE': ['reindex (verbose, tablespace pg_default) table concurrently t;\n', /REINDEX/],
    'REINDEX with the CONCURRENTLY option': ['reindex (concurrently true) table t;\n', /REINDEX/],
    'REINDEX with the CONCURRENTLY option as a quoted lower-case name': ['reindex ("concurrently" true) table t;\n', /REINDEX/],
    'CLUSTER VERBOSE': ['cluster verbose;\n', /CLUSTER/],
    'CLUSTER (VERBOSE)': ['cluster (verbose);\n', /CLUSTER/],
    'DISCARD ALL': ['discard all;\n', /DISCARD ALL/],
    'ALTER DATABASE SET TABLESPACE': ['alter database appdb set tablespace appspace;\n', /SET TABLESPACE/],
    'VACUUM': ['vacuum (analyze) t;\n', /VACUUM/],
    'ALTER SYSTEM': ["alter system set work_mem = '64MB';\n", /ALTER SYSTEM/],
    'CREATE DATABASE': ['create database d;\n', /CREATE DATABASE/],
    'DROP DATABASE': ['drop database d;\n', /DROP DATABASE/],
    'CREATE TABLESPACE': ["create tablespace ts location '/x';\n", /CREATE TABLESPACE/],
    'DROP TABLESPACE': ['drop tablespace ts;\n', /DROP TABLESPACE/],
    'bare CLUSTER': ['cluster;\n', /CLUSTER/],
  };
  for (const [what, [sql, kind]] of Object.entries(bad)) {
    const s = scene(t, { sql });
    const r = await apply(s);
    assert.equal(r.exitCode, 1, what);
    assert.equal(r.output.reason, 'no-transaction', what);
    assert.match(r.output.message, kind, what);
    assert.match(r.output.message, /owner applies/, what);
    assert.doesNotMatch(r.output.message, /apply_migration/, `${what}: no unwrapped-fallback promise`);
    assert.equal(s.supabase.calls.length + s.supabase.probes.length, 0, `${what}: supabase never ran, the go was not claimed`);
  }
  // allowed: the words in a comment, a string, an identifier, a dollar-quoted body; statements that are fine in a transaction (CLUSTER t, REFRESH … CONCURRENTLY, ALTER TYPE … ADD VALUE, a plain REINDEX TABLE)
  const fine = [
    '-- vacuum;\n/* create index concurrently i on t (c); */\nselect 1;\n',
    "select 'vacuum; create index concurrently i on t (c);';\n",
    'create function f() returns void language plpgsql as $$ begin execute \'VACUUM t\'; perform 1; end $$;\n',
    'create function g() returns void language plpgsql as $body$ begin -- CREATE INDEX CONCURRENTLY\n perform 1; end $body$;\n',
    'create table vacuum_log (c int);\ncomment on table vacuum_log is \'cluster\';\n',
    "select 'reindex database d; alter table t detach partition p concurrently';\n-- reindex schema public;\n",
    'alter table t detach partition p;\nreindex index i;\nreindex (verbose) table t;\n',
    'reindex ("CONCURRENTLY" true) table t;\n',
    'reindex (concurrently false) table t;\ncreate index on app.concurrently (c);\nalter table parent detach partition app.concurrently;\ndiscard plans;\ncluster verbose t;\ncluster (verbose) t using i;\n',
    'cluster t using i;\nrefresh materialized view concurrently m;\nalter type e add value \'x\';\nreindex table t;\n',
  ];
  for (const sql of fine) {
    const s = scene(t, { sql });
    const r = await apply(s);
    assert.equal(r.exitCode, 0, `${sql}: ${JSON.stringify(r.output)}`);
    assert.equal(s.supabase.calls.length, 1);
  }
});

test('R1-B7: the run records the migration in the history inside its transaction (right after BEGIN, version and name from the file name); a name outside [0-9a-z_] or without a date-time version is refused before the claim', async (t) => {
  // Failure caught: a later `supabase db push` seeing the applied version as pending and running a non-idempotent migration a second time; a hostile file name reaching the stamp's SQL text.
  const s = scene(t);
  assert.equal((await apply(s)).exitCode, 0);
  const text = s.supabase.calls[0].content;
  assert.ok(text.startsWith(`BEGIN;\n${STAMP}\n${SQL}`), 'the stamp is the first statement after BEGIN');
  assert.ok(text.endsWith('COMMIT;\n'));
  for (const bad of ['supabase/migrations/20261117000000_Add-Col.sql', 'supabase/migrations/20261117000000_a\'b.sql', 'supabase/migrations/20261117000000_.sql', 'supabase/migrations/notadate.sql']) {
    const x = scene(t, { file: bad, typed: false });
    const r = await run(['apply', '--project', REF, '--file', bad], { home: x.home, cwd: x.repo.dir, env: { CLAUDE_CODE_SESSION_ID: x.session }, supabase: x.supabase });
    assert.equal(r.exitCode, 1, bad);
    assert.equal(r.output.reason, 'migration-name', bad);
    assert.equal(x.supabase.calls.length + x.supabase.probes.length, 0, bad);
  }
});

test('R2-B1/R2-B2: a version the history already holds is refused at the read-only probe (exit 1, the go unused); the run itself stamps with a creating, raising statement', async (t) => {
  // Failure caught: a non-idempotent migration run a second time after `db push` (or an earlier apply) recorded its version, and a project without a history table finishing with nothing recorded, so its first `db push` replays the file.
  const s = scene(t);
  const real = s.supabase;
  s.supabase = fakeSupabase(OK_RUN, { ...OK_RUN, code: 1, stderr: 'ERROR: invalid input syntax for type integer: "pipeline_recorded170011"' });
  const r = await apply(s);
  assert.equal(r.exitCode, 1);
  assert.equal(r.output.reason, 'already-recorded');
  assert.equal(r.output.attempted, false);
  assert.equal(s.supabase.calls.length, 0);
  s.supabase = real;
  assert.equal((await apply(s)).exitCode, 0, 'the refusal burnt nothing');
  // the stamp that runs inside the transaction: creates schema + table when missing, raises when the version is there, then records it, all before the file's SQL
  const text = real.calls[0].content;
  const at = (needle) => text.indexOf(needle);
  assert.ok(at('CREATE SCHEMA IF NOT EXISTS supabase_migrations') > 0 && at('CREATE SCHEMA IF NOT EXISTS supabase_migrations') < at('RAISE EXCEPTION'));
  assert.ok(at('RAISE EXCEPTION') < at('INSERT INTO supabase_migrations.schema_migrations'));
  assert.ok(at('INSERT INTO supabase_migrations.schema_migrations') < at(SQL));
  assert.ok(!text.includes('ON CONFLICT'), 'a conflict is never skipped over');
});

test('the stamp takes no ACCESS EXCLUSIVE lock on the history table when both columns exist, and still adds a missing one', async (t) => {
  // Failure caught (#1222): an unconditional `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` locks the history table until the end of a long apply, so another session's history probe blocks to its 60 s timeout.
  const s = scene(t);
  assert.equal((await apply(s)).exitCode, 0);
  const text = s.supabase.calls[0].content;
  const stamp = text.slice(text.indexOf('DO $pipeline_stamp$'), text.indexOf('END $pipeline_stamp$'));
  for (const col of ['statements text[]', 'name text']) {
    const at = stamp.indexOf(`ADD COLUMN IF NOT EXISTS ${col}`);
    assert.ok(at > 0, `${col} is still added when missing`);
    const guard = stamp.lastIndexOf('IF NOT EXISTS (SELECT 1 FROM pg_attribute', at);
    assert.ok(guard >= 0 && stamp.indexOf('END IF', guard) > at, `${col}: the ALTER (with IF NOT EXISTS, for a concurrent adder) sits inside a catalog check`);
  }
});

test('R1-B6: a last statement with no semicolon is terminated before COMMIT', async (t) => {
  // Failure caught: `... WHERE id = 7\nCOMMIT;` reaching the database as one unterminated statement, a syntax error after the go is spent.
  const open = scene(t, { sql: 'update t set c = 1 where id = 7' });
  assert.equal((await apply(open)).exitCode, 0);
  assert.equal(open.supabase.calls[0].content, wrapOf('update t set c = 1 where id = 7'));
  const comment = scene(t, { sql: 'update t set c = 1 where id = 7 -- done;\n' });
  assert.equal((await apply(comment)).exitCode, 0);
  assert.equal(comment.supabase.calls[0].content, wrapOf('update t set c = 1 where id = 7 -- done;\n'));
});

test('deny: a changed byte after the go, a second use, another project, another session, a subagent transcript: supabase is never run; the go survives the refusals that come before the claim', async (t) => {
  // Failure caught: applying a file that is not the one approved, a go used twice, a go of another project or another conversation (or a subagent's) used here.
  const changed = scene(t);
  changed.repo.write(FILE, `${SQL}-- one more byte\n`);
  changed.repo.commit('edit after the go');
  const r1 = await apply(changed);
  assert.equal(r1.exitCode, 1);
  assert.match(r1.output.message, /no go from the owner is recorded for this exact SQL/);
  assert.equal(changed.supabase.calls.length, 0);
  assert.equal((await apply(changed, ['--commit', changed.head])).exitCode, 0, 'the refusal burnt nothing: the committed bytes the owner approved still apply');
  assert.equal(changed.supabase.calls.length, 1);

  const twice = scene(t);
  assert.equal((await apply(twice)).exitCode, 0);
  const again = await apply(twice);
  assert.equal(again.exitCode, 1);
  assert.match(again.output.message, /already used/);
  assert.equal(twice.supabase.calls.length, 1);

  const other = scene(t);
  const r3 = await run(['apply', '--project', OTHER, '--file', FILE], { home: other.home, cwd: other.repo.dir, env: { CLAUDE_CODE_SESSION_ID: other.session }, supabase: other.supabase });
  assert.equal(r3.exitCode, 1);
  assert.equal(other.supabase.calls.length, 0);
  assert.equal((await apply(other)).exitCode, 0, 'the go is for REF only and the other project\'s refusal burnt nothing');

  const elsewhere = scene(t);
  const r4 = await run(['apply', '--project', REF, '--file', FILE], { home: elsewhere.home, cwd: elsewhere.repo.dir, env: { CLAUDE_CODE_SESSION_ID: `sess-${randomUUID()}` }, supabase: elsewhere.supabase });
  assert.equal(r4.exitCode, 1);
  assert.equal(elsewhere.supabase.calls.length, 0);

  for (const name of ['not-this-session.jsonl', 'sub/agent-1.jsonl']) {
    const wrong = scene(t, { transcriptName: name });
    const r5 = await apply(wrong);
    assert.equal(r5.exitCode, 1, name);
    assert.equal(wrong.supabase.calls.length, 0, name);
  }
});

test('refusals before the claim: no session id, a numbered file, a dev project, a missing file, bad arguments, and the go is still unused afterwards', async (t) => {
  // Failure caught: a refusal that is only noticed after the go was claimed (the owner's one go burnt by a typo or a missing tool).
  const s = scene(t);
  const noSession = await run(['apply', '--project', REF, '--file', FILE], { home: s.home, cwd: s.repo.dir, env: {}, supabase: s.supabase });
  assert.equal(noSession.exitCode, 1);
  assert.equal(noSession.output.reason, 'no-session');
  assert.equal(s.supabase.calls.length, 0);
  const f = s;
  const devRun = await run(['apply', '--project', DEV, '--file', FILE], { home: f.home, cwd: f.repo.dir, env: { CLAUDE_CODE_SESSION_ID: f.session }, supabase: f.supabase });
  assert.equal(devRun.exitCode, 1);
  assert.match(devRun.output.message, /not a live project/);
  const numbered = await run(['apply', '--project', REF, '--file', 'supabase/migrations/0261_x.sql'], { home: f.home, cwd: f.repo.dir, env: { CLAUDE_CODE_SESSION_ID: f.session }, supabase: f.supabase });
  assert.equal(numbered.output.reason, 'numbered-migration');
  const missing = await run(['apply', '--project', REF, '--file', 'supabase/migrations/20261117000009_nope.sql'], { home: f.home, cwd: f.repo.dir, env: { CLAUDE_CODE_SESSION_ID: f.session }, supabase: f.supabase });
  assert.match(missing.output.message, /is not committed at/);
  await assert.rejects(() => run(['apply', '--project', REF, '--file', '../x.sql'], { home: f.home, cwd: f.repo.dir, env: {}, supabase: f.supabase }), UsageError);
  await assert.rejects(() => run(['apply', '--project', REF, '--file', FILE, '--commit', 'HEAD'], { home: f.home, cwd: f.repo.dir, env: {}, supabase: f.supabase }), UsageError);
  await assert.rejects(() => run(['apply', '--project', REF, '--file', FILE, '--pr', '3'], { home: f.home, cwd: f.repo.dir, env: {}, supabase: f.supabase }), UsageError);
  assert.equal(f.supabase.calls.length, 0);
  assert.equal((await apply(f)).exitCode, 0, 'after all those refusals the go still applies');
  assert.equal(f.supabase.calls.length, 1);
});

test('#1574 R1-B2: a CRLF (or BOM) migration refused for its characters says to apply it only after the production deploy when it carries the plain marker, and says nothing of the deploy when it does not', async (t) => {
  // Failure caught: `live-db apply` (the main post-merge route) returning the bare carriage-return refusal for a marked file, so the owner applies it by hand before its code is deployed; or a wrong "wait" on an unmarked file.
  const marked = '-- pipeline: apply-after-deploy\r\n' + SQL.replace(/\n/g, '\r\n');
  const plain = SQL.replace(/\n/g, '\r\n');
  for (const [what, sql, wait] of [['CRLF marked', marked, true], ['BOM + CRLF marked', `\uFEFF${marked}`, true], ['CRLF unmarked', plain, false]]) {
    const s = scene(t, { sql, typed: false });
    const r = await apply(s);
    assert.equal(r.exitCode, 1, what);
    assert.match(r.output.message, /carriage return|control or bidirectional/, what);
    if (wait) assert.match(r.output.message, /marked apply-after-deploy.*only after the production deploy/, what);
    else assert.doesNotMatch(r.output.message, /deploy/, what);
    assert.equal(s.supabase.calls.length, 0, what);
  }
  // R2-F1: the same for the "the owner applies this file" refusals (no-transaction statement) that return before the marker is read
  const concurrently = `${SQL}\nCREATE INDEX CONCURRENTLY idx_b1_x ON public.b1_x (id);\n`;
  for (const [what, sql, wait] of [['CONCURRENTLY marked', `-- pipeline: apply-after-deploy\n${concurrently}`, true], ['CONCURRENTLY unmarked', concurrently, false]]) {
    const s = scene(t, { sql, typed: false });
    const r = await apply(s);
    assert.equal(r.exitCode, 1, what);
    assert.equal(r.output.reason, 'no-transaction', what);
    if (wait) assert.match(r.output.message, /marked apply-after-deploy.*only after the production deploy/, what);
    else assert.doesNotMatch(r.output.message, /deploy/, what);
    assert.equal(s.supabase.calls.length, 0, what);
  }
});

test('supabase not found: exit 3, nothing claimed, a later apply with a binary still succeeds; a failed or timed-out run is exit 1 and says the go is used', async (t) => {
  // Failure caught: a missing CLI burning the owner's go; a failed apply reported as success; a retry that would re-run a used go.
  const s = scene(t);
  const none = await apply(s, [], { supabase: { resolve: () => null, run: () => assert.fail('must not run') } });
  assert.equal(none.exitCode, 3);
  assert.equal(none.output.attempted, false);
  assert.equal((await apply(s)).exitCode, 0, 'the go was never claimed');

  // a CLI that is there but cannot run a read-only query on the project (too old, logged out, offline): exit 3, the go is still unused
  const broken = scene(t);
  const real = broken.supabase;
  broken.supabase = fakeSupabase(OK_RUN, { ...OK_RUN, code: 1, stderr: `${'y'.repeat(3000)}not logged in` });
  const probed = await apply(broken);
  assert.equal(probed.exitCode, 3);
  assert.equal(probed.output.error, 'unavailable');
  assert.equal(probed.output.attempted, false);
  assert.ok(probed.output.stderrTail.endsWith('not logged in') && probed.output.stderrTail.length === 2000);
  assert.equal(broken.supabase.calls.length, 0);
  broken.supabase = real;
  assert.equal((await apply(broken)).exitCode, 0, 'the failed probe claimed nothing: the go still applies');

  const failed = scene(t);
  failed.supabase = fakeSupabase({ ...OK_RUN, code: 1, stderr: `${'x'.repeat(3000)}ERROR boom` });
  const f = await apply(failed);
  assert.equal(f.exitCode, 1);
  assert.equal(f.output.applied, false);
  assert.equal(f.output.attempted, true);
  assert.equal(f.output.exitCode, 1);
  assert.equal(f.output.stderrTail.length, 2000);
  assert.ok(f.output.stderrTail.endsWith('ERROR boom'));
  assert.match(f.output.message, /go is used.*check the live state read-only/);
  assert.equal((await apply(failed)).exitCode, 1, 'the used go is not reused');
  assert.equal(failed.supabase.calls.length, 1);

  const slow = scene(t);
  slow.supabase = fakeSupabase({ ...OK_RUN, code: 124, timedOut: true });
  const w = await apply(slow);
  assert.equal(w.exitCode, 1);
  assert.equal(w.output.timedOut, true);
});

// ---- auto-apply: a merged PR added exactly these bytes; no go at all -----------------------------------------------------------------------------------------------------------------

const NOW = Date.parse('2026-11-17T12:00:00Z');
const COMMIT = 'a'.repeat(40);
// GitHub's git blob id for text (sha1 of `blob <bytes>\0` + bytes)
const blobOid = (text) => { const b = Buffer.from(text, 'utf8'); return createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex'); };
const ghAnswer = (text) => ({ data: { repository: { nameWithOwner: 'acme/widgets', defaultBranchRef: { name: 'main', target: { oid: 'b'.repeat(40), file: { object: { oid: blobOid(text), isBinary: false, isTruncated: false } }, history: { nodes: [{ oid: COMMIT, committedDate: new Date(NOW - 3_600_000).toISOString(), associatedPullRequests: { nodes: [{ number: 42, merged: true, mergedAt: new Date(NOW - 3_600_000).toISOString(), baseRefName: 'main', baseRepository: { nameWithOwner: 'acme/widgets' }, mergeCommit: { oid: COMMIT }, files: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ path: FILE, changeType: 'ADDED' }] } }] } }] } } } } } });

test('auto path: auto-apply on and a merged-PR stub runs the committed file with no go (via auto); a second run is refused and supabase is not run again', async (t) => {
  // Failure caught: the post-merge apply still needing a retyped query (no way to run a long file), or an auto apply that can run twice.
  const s = scene(t, { typed: false, flag: true });
  let asked = 0;
  const io = { gh: () => { asked += 1; return { ...OK_RUN, stdout: JSON.stringify(ghAnswer(SQL)) }; } };
  const r = await apply(s, ['--commit', s.head], { now: () => NOW, io });
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  assert.equal(r.output.via, 'auto');
  assert.equal(s.supabase.calls.length, 1);
  assert.equal(s.supabase.calls[0].content, wrapOf(SQL));
  const again = await apply(s, ['--commit', s.head], { now: () => NOW, io });
  assert.equal(again.exitCode, 1);
  assert.match(again.output.message, /already attempted/);
  assert.equal(s.supabase.calls.length, 1);
  assert.ok(asked >= 1);
  // other bytes than the merged file's: not eligible, nothing run
  const edited = scene(t, { typed: false, flag: true });
  const r2 = await apply(edited, [], { now: () => NOW, io: { gh: () => ({ ...OK_RUN, stdout: JSON.stringify(ghAnswer(`${SQL}-- other\n`)) }) } });
  assert.equal(r2.exitCode, 1);
  assert.match(r2.output.message, /not byte for byte the file/);
  assert.equal(edited.supabase.calls.length, 0);
  assert.deepEqual(readdirSync(join(edited.home, '.claude', 'pipeline-state')).includes('tmp') ? readdirSync(join(edited.home, '.claude', 'pipeline-state', 'tmp')) : [], [], 'no temp dir is left behind');
});

test('R1-B2/B3: a repo-local or relative PATH entry is not used to find supabase or gh, and no SUPABASE_* variable but the access token reaches the child', async (t) => {
  // Failure caught: a `supabase` / `gh` planted in the repository's bin folder standing in for the real one, and SUPABASE_API_URL sending the approved ref and file to another endpoint.
  const s = scene(t, { typed: false, flag: true });
  const ext = mkdtempSync(join(tmpdir(), 'cp-live-db-ext-'));
  t.after(() => rmSync(ext, { recursive: true, force: true }));
  const planted = join(s.repo.dir, 'bin');
  const dotted = join(s.repo.dir, '..tools'); // R2-B5: a folder whose NAME starts with two dots is inside the repository, not a parent of it
  mkdirSync(planted);
  mkdirSync(dotted);
  for (const d of [planted, dotted, ext]) { writeFileSync(join(d, 'supabase'), '#!/bin/sh\nexit 0\n'); chmodSync(join(d, 'supabase'), 0o755); }
  let resolved = null;
  const fake = fakeSupabase();
  s.supabase = { ...fake, resolve: (e) => { resolved = defaultSupabase.resolve(e); return '/fake/bin/supabase'; } };
  const env = { CLAUDE_CODE_SESSION_ID: s.session, Path: planted, PATH: [dotted, planted, 'bin', '', ext].join(delimiter), SUPABASE_API_URL: 'https://elsewhere.invalid', SUPABASE_DB_PASSWORD: 'x', SUPABASE_ACCESS_TOKEN: 'tok', HOME: '/h' };
  let ghEnv = null;
  const io = { gh: (args, opts) => { ghEnv = opts.env; return { ...OK_RUN, stdout: JSON.stringify(ghAnswer(SQL)) }; } };
  const r = await apply(s, ['--commit', s.head], { env, io, now: () => NOW });
  assert.equal(r.exitCode, 0, JSON.stringify(r.output));
  // the POSIX resolver is exercised on the ubuntu/macOS hosts; on a win32 host defaultSupabase.resolve uses `where`, not the PATH search (this test passes platform 'linux', so the apply itself still runs)
  if (process.platform !== 'win32') assert.equal(resolved, join(ext, 'supabase'), 'the planted supabase is skipped, the absolute folder outside the repository is used');
  for (const call of [fake.probes[0], fake.calls[0]]) {
    assert.equal(call.opts.replaceEnv, true);
    assert.equal(call.opts.env.SUPABASE_API_URL, undefined);
    assert.equal(call.opts.env.SUPABASE_DB_PASSWORD, undefined);
    assert.equal(call.opts.env.SUPABASE_ACCESS_TOKEN, 'tok');
    assert.equal(call.opts.env.HOME, '/h');
    assert.equal(call.opts.env.PATH, ext);
    assert.equal(call.opts.env.Path, planted, 'on POSIX only `PATH` finds programs: another spelling is an ordinary variable and the real PATH is still filtered (R2-F1)');
  }
  assert.equal(ghEnv.PATH, ext, 'the GitHub evidence is gathered with the same trusted PATH');
  assert.equal(ghEnv.SUPABASE_API_URL, undefined);
  // R2-B6: Windows names are case-insensitive: a mixed-case endpoint override is removed, the token in any case stays, and the first PATH spelling is the one filtered (the others dropped)
  const win = trustedEnv({ Supabase_Api_Url: 'https://elsewhere.invalid', Supabase_Access_Token: 't', Path: `/abs/ok${':'}rel`, PATH: '/other' }, [], 'win32');
  assert.equal(win.Supabase_Api_Url, undefined);
  assert.equal(win.Supabase_Access_Token, 't');
  assert.deepEqual(Object.keys(win).filter((k) => k.toUpperCase() === 'PATH'), ['Path']);
  const posix = trustedEnv({ Supabase_Api_Url: 'x', SUPABASE_API_URL: 'y' }, [], 'linux');
  assert.equal(posix.Supabase_Api_Url, undefined);
  assert.equal(posix.SUPABASE_API_URL, undefined);
});

test('R1-B9: a summary-layout file applies only when GitHub serves its blob at the commit; a 404 or another blob is exit 1, GitHub down is exit 3, and the go stays unused', async (t) => {
  // Failure caught: a go approved through a link that returns 404 (a local-only commit) or another file being spent, and a GitHub outage burning the go.
  const long = `${Array.from({ length: 310 }, (_, i) => `insert into t values (${i});`).join('\n')}\n`;
  const s = scene(t, { sql: long });
  const blob = String(s.repo.git(['rev-parse', `${s.head}:${FILE}`])).trim();
  const asked = [];
  const answer = (r) => ({ gh: (args, opts) => { asked.push({ args, env: opts.env }); return { ...OK_RUN, ...r }; } });
  const tries = [
    [{ code: 1, stderr: 'gh: Not Found (HTTP 404)' }, 1, 'link-unverified'],
    [{ stdout: JSON.stringify({ sha: 'f'.repeat(40) }) }, 1, 'link-unverified'],
    [{ stdout: 'not json' }, 1, 'link-unverified'],
    [{ code: 1, stderr: 'error connecting to api.github.com' }, 3, undefined],
    [{ code: 124, timedOut: true }, 3, undefined],
  ];
  for (const [reply, exitCode, reason] of tries) {
    const r = await apply(s, [], { io: answer(reply) });
    assert.equal(r.exitCode, exitCode, JSON.stringify([reply, r.output]));
    assert.equal(r.output.reason, reason);
    assert.equal(r.output.attempted, false);
    assert.equal(s.supabase.calls.length + s.supabase.probes.length, 0, 'supabase never ran');
  }
  assert.match(asked[0].args.join(' '), new RegExp(`api --hostname github.com repos/acme/widgets/contents/supabase/migrations/${NAME}.sql\\?ref=${s.head}$`));
  const ok = await apply(s, [], { io: answer({ stdout: JSON.stringify({ sha: blob }) }) });
  assert.equal(ok.exitCode, 0, JSON.stringify(ok.output));
  assert.equal(s.supabase.calls.length, 1, 'the go was still unused after every refusal');
  // a short file is never checked against GitHub
  const short = scene(t);
  assert.equal((await apply(short, [], { io: { gh: () => assert.fail('no GitHub call for a short file') } })).exitCode, 0);
});

test('R2-B3: the link checked is the one in the owner\'s go (repository, commit, path), so a published later commit holding the same file cannot spend a go whose own link does not open', async (t) => {
  // Failure caught: the go shown with a link to commit A (not published) spent after GitHub served the same blob at commit B of the checkout, though the owner could not open what they approved.
  const long = `${Array.from({ length: 310 }, (_, i) => `insert into t values (${i});`).join('\n')}\n`;
  const s = scene(t, { sql: long });
  const blob = String(s.repo.git(['rev-parse', `${s.head}:${FILE}`])).trim();
  s.repo.write('README.md', 'later\n');
  const later = s.repo.commit('a later commit with the same migration');
  const asked = [];
  const serves = (published) => ({ gh: (args) => { const ref = args.at(-1).split('?ref=')[1]; asked.push(ref); return published.includes(ref) ? { ...OK_RUN, stdout: JSON.stringify({ sha: blob }) } : { ...OK_RUN, code: 1, stderr: 'gh: Not Found (HTTP 404)' }; } });
  const refused = await apply(s, [], { io: serves([later]) });
  assert.equal(refused.exitCode, 1);
  assert.equal(refused.output.reason, 'link-unverified');
  assert.deepEqual(asked, [s.head], 'the link of the go\'s own block was asked, not the checkout\'s HEAD');
  assert.equal(s.supabase.calls.length + s.supabase.probes.length, 0);
  const ok = await apply(s, [], { io: serves([s.head]) });
  assert.equal(ok.exitCode, 0, JSON.stringify(ok.output));
  assert.equal(s.supabase.calls.length, 1, 'the refusal burnt nothing');
});
