// `pipeline live-db present | apply | catalog | auto-log`: the Claude side of the live-database guard (#262; the rules are in hooks/lib/live-db-guard.mjs, the block and the recorder in hooks/lib/live-db-go.mjs).
// `present` builds the block the owner must be shown before a live Supabase change (a migration file, or a data fix); the owner's typed go is recorded only when the reply ends with exactly that block.
// `--ask` (click-to-approve, #261): also prints the choice dialog the owner may answer with a click instead of typing the go (the typed go stays as the fallback).
// `apply` (#1190) runs the committed migration file itself once the owner's go (click or typed) or auto-apply admits it: the bytes come from the git object, so no SQL is ever retyped into a tool call.
// `auto-log` lists the migration attempts the guard recorded for projects whose owner switched auto-apply on (read-only).
// `catalog` prints the fixed catalog look-up SQL that execute_sql may run on a live project without a go (hooks/lib/live-db-catalog.mjs). Both only read: neither applies anything.
import { closeSync, constants, fchmodSync, openSync, readFileSync, readSync, realpathSync, unlinkSync, writeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { EXIT, UsageError, intOption, parseCommandArgs } from '../lib/cli.mjs';
import { git } from '../lib/git.mjs';
import { GH_FALLBACK_DIRS, createResolver, findOnPosixPath, gh as runGh, run as runProcess } from '../lib/proc.mjs';
import { makePrivateTmpDir, removeTree } from '../lib/private-tmp.mjs';
import { createGitHub } from '../lib/github.mjs';
import { requireConfig } from '../lib/cmd-common.mjs';
import { askFields, clickGate } from '../lib/click-ask.mjs';
import { accountHome } from '../lib/paths.mjs';
import { CATALOG_TEMPLATES, GUC_NAMES, buildCatalogQuery } from '../hooks/lib/live-db-catalog.mjs';
import { readDbRefs } from '../hooks/lib/db-refs.mjs';
import { SESSION_RE } from '../hooks/lib/owner-go.mjs';
import { authorizeMigration } from '../hooks/lib/live-db-guard.mjs';
import { liveDbAsk } from '../hooks/lib/owner-go-click.mjs';
import { afterDeployHint, readAttemptLog } from '../hooks/lib/live-db-auto.mjs';
import { blobAt, buildBlock, canonicalDataSql, liveDbRecords, liveLabel, migrationBytesProblem, migrationLayout, migrationNoTxProblem, migrationSqlProblem, migrationTxControlProblem, migrationVersionOf, numberedMigrationReason, repoOf, sha256Of, summaryProblem, withGitDeadline } from '../hooks/lib/live-db-go.mjs';

export const meta = {
  summary: 'live-database guard: build the block the owner is shown before a live Supabase change (present), run the committed migration file once the owner\'s go admits it (apply), print the catalog look-up SQL that needs no go (catalog), list the recorded migration attempts (auto-log)',
  usage: [
    'pipeline live-db present --op migration --pr <N> --file supabase/migrations/<f>.sql --project <ref> --summary "<one line>"',
    '  -> {ok, block, sqlSha256, name, label, layout} : refuses a numbered migration (`0261_x.sql`: anything but a 14-digit date-time version; reason numbered-migration: the owner runs `supabase db push` by hand, no go can be asked for it) and refuses (like apply) a file with transaction control other than a leading BEGIN and a trailing COMMIT (reason in the message) or a statement Postgres rejects inside a transaction block (CREATE / DROP INDEX CONCURRENTLY, REINDEX … CONCURRENTLY, REINDEX SCHEMA / DATABASE / SYSTEM, ALTER TABLE … DETACH PARTITION … CONCURRENTLY, VACUUM, ALTER SYSTEM, ALTER DATABASE … SET TABLESPACE, DISCARD ALL, CREATE / DROP DATABASE or TABLESPACE, a CLUSTER without a table), and refuses unless the working-tree file equals HEAD:<file>, HEAD is the PR head on GitHub, the bytes are valid (UTF-8, no CR/NUL, at most 1 MiB; a file shown in the full layout (up to 300 lines, no character a model cannot re-type) also has no fence line) and the project is live. {…, layout}: `full` (every line of the SQL in the block) or `summary` (a file over 300 lines, or one holding a character a model cannot re-type: Unicode white space other than space, tab and newline, or a zero-width character; the block shows the statement kinds, the size and a GitHub link to the file instead of its SQL, still bound to the file\'s sha256; the checkout must have an origin remote for the link).',
    '     End your reply with `block` (its last line is the ask) and wait for the owner to type `go migration <name>`; then run `pipeline live-db apply` (below) in this checkout: it applies the committed file itself (apply_migration with the file text stays a fallback for a file in the full layout: a file in the summary layout (over 300 lines, or holding a character a model cannot re-type) is refused there, only `apply` checks that its link opens).',
    '  -> --ask (click-to-approve): also {ask: {askId, questions}}: a choice question (Yes, apply <name> | Not yet) whose text is the title and then exactly `block`, or, when that would be over 1900 characters (Claude Code cannot show a question over about 2,000), the block with one line in place of its SQL (the reply above the dialog then has to end with the full `block`, or the click is refused; a question still too long gets no ask), written as an ask file (one-time use, expires after 24 h); after the block, pass `ask.questions` to AskUserQuestion verbatim and the owner-go hook records a human click on Yes as the same go the typed `go migration <name>` records; otherwise ask: null and askSkipped (owner_approval is not chat | owner_go.click is off | Claude Code build unknown or not allowlisted for clicks | dialog hooks not approved: the owner runs `pipeline owner-go approve-dialog-hooks` once | the ask could not be issued): the owner types the go as before',
    'pipeline live-db present --op data --project <ref> --sql-file <path> --summary "<one line>"',
    '  -> {ok, block, sqlSha256, sql, sqlBytes} : the SQL is canonicalised (BOM and trailing whitespace stripped; CR, NUL, a fence line, a line with trailing spaces, a character a model cannot re-type such as NBSP, U+2028 or a zero-width character (#1499: write it as `E\'\\u00a0\'` or `chr(160)`), over 60 lines or 4000 characters are refused: make it a migration). Pass `sql` verbatim as execute_sql query; the owner types `go data <sha12>`.',
    '  -> --ask on a data fix: the same dialog (Yes, run <sha12> | Not yet), when the checkout has an origin remote; otherwise ask: null and askSkipped.',
    'pipeline live-db apply --project <ref> --file supabase/migrations/<f>.sql [--commit <40-hex sha>]',
    '  -> {ok, applied, attempted, via (go | auto), name, ref, label, sqlSha256, commit, exitCode, timedOut, stderrTail} : runs `supabase db query --remote=<ref> --yes -f /dev/stdin` with the bytes of <commit>:<f> (default HEAD, never the working tree), wrapped in BEGIN; <history stamp> … COMMIT; (the stamp, a DO block right after BEGIN, records <version>, <name> in supabase_migrations.schema_migrations inside the same transaction, so a later `supabase db push` does not run the file again: it creates that schema and table first when they are missing (IF NOT EXISTS, as the CLI does) and raises when the version is already recorded, which stops the transaction before the file\'s SQL), fed on stdin (piped on macOS, a read-only unlinked regular file on Linux, so `/dev/stdin` reopens on both and no path holds the bytes between the approval and the run; Windows is refused before the claim, reason windows: the CLI can only read a file there and its bytes cannot be proven, the owner applies it), once the owner\'s go for exactly these bytes, this project and this name is claimed (a typed go or a click of THIS session\'s main conversation: CLAUDE_CODE_SESSION_ID), else auto-apply when the project has it on (use --commit <merge sha> there, after `git fetch origin <sha>`). Run it inside the repository, after the go, from the main session only (a subagent inherits CLAUDE_CODE_SESSION_ID and could spend the go: the Bash guard refuses the command when a subagent makes the call; a non-Claude child process of the session is not stopped). The programs it starts (supabase; gh for the GitHub evidence of the auto path) run with PATH cut to absolute entries outside the repository and the working directory, and with every SUPABASE_* variable but SUPABASE_ACCESS_TOKEN removed (Windows: supabase is found by `where`, which this does not filter). Every refusal (no session id, a dev or malformed project ref - a well-formed ref the registry does not list counts as live -, a file shown in the summary layout whose link GitHub does not serve (`gh api repos/<slug>/contents/<file>?ref=<commit>`, with the repository, commit and path of the link in the owner\'s go record, must return the blob sha of this file: a 404 or another blob is reason link-unverified; GitHub not answering is exit 3 `unavailable`), a numbered file or a name that is not <14-digit version>_<lower-case letters, digits, _>.sql (reason migration-name; `present` refuses the same name for a file in the summary layout, which only apply can run), a missing or invalid file, transaction control inside the file: a mid-file COMMIT / END, ROLLBACK, ABORT, a BEGIN that is not first, PREPARE TRANSACTION, COMMIT / ROLLBACK PREPARED - savepoints, a leading BEGIN and a trailing COMMIT are allowed, `ROLLBACK [WORK | TRANSACTION] TO [SAVEPOINT]` included, reason transaction-control; a statement Postgres rejects inside a transaction block - CREATE / DROP INDEX CONCURRENTLY, REINDEX … CONCURRENTLY, REINDEX SCHEMA / DATABASE / SYSTEM, ALTER TABLE … DETACH PARTITION … CONCURRENTLY, VACUUM, ALTER SYSTEM, ALTER DATABASE … SET TABLESPACE, DISCARD ALL, CREATE / DROP DATABASE or TABLESPACE, a CLUSTER without a table - found in the statement itself, not in a comment, string or function body: the owner applies the file, reason no-transaction) is exit 1 and comes BEFORE the go is claimed, so it spends nothing; so does a version the project\'s history already holds (the read-only probe finds it in supabase_migrations.schema_migrations: reason already-recorded, the file already ran), and so does an unusable supabase CLI (exit 3, `unavailable`: no binary, or the read-only `db query --read-only --remote=<ref> -f /dev/stdin` probe fails, which also proves the CLI reads stdin; its stderrTail is returned). A claimed go is used even if supabase then fails (exit 1): check the live state read-only before asking for a new go. Exit 0 only when supabase exited 0.',
    `pipeline live-db catalog <kind> [args…]   -> {ok, sql} : the only execute_sql text a live project takes without a go; pass sql verbatim. kinds: ${Object.entries(CATALOG_TEMPLATES).map(([k, t]) => [k, ...t.args.map((a) => `<${a}>`)].join(' ')).join(' · ')}`,
    'pipeline live-db auto-log [--days N]   -> {ok, events: [{at, via (auto | go | go-import), outcome, ref, label, name, file, pr, commit, repo, session, generation, afterDeploy, deployEnv, deployedAt}], unreadable: [path]} : the migration attempts recorded on this machine for projects whose owner switched auto-apply on, newest first, the last N days (default 30). Read-only; runs anywhere. outcome `attempted` = both of its records exist: the call was allowed, or it was denied after the second record was written (making it durable failed, time ran out, a consumed-go record could not be read, or a go was consumed meanwhile), so it counts as an attempt and the live state is checked (attempted, not necessarily applied: the session\'s effect check says whether it applied), `reserved` = only one of its two records exists (a lost race or a failed write: nothing was allowed), `imported` = a go the owner\'s auto-migrations switch-on imported (nothing was allowed by it).',
    `  arguments are lower-case names (a-z 0-9 _, up to 63 characters); setting takes one of: ${GUC_NAMES.join(' ')}`,
  ].join('\n'),
};

// ---- apply (#1190) ----------------------------------------------------------------------------------------------------------------

const APPLY_TIMEOUT_MS = 15 * 60 * 1000; // a long migration may take minutes; past this the child is killed and the go stays used
const APPLY_CLAIM_MS = 60 * 1000; // the claim's time budget (the guard gives its hook 15 s; this runs in a plain command)
const APPLY_MAX_BUFFER = 4 * 1024 * 1024;
const STDERR_TAIL = 2000;
const COMMIT_RE = /^[0-9a-f]{40}$/;
const FILE_RE = /^supabase\/migrations\/[^/\u0000\n]+\.sql$/;
const resolveWindows = createResolver();

// The supabase binary and how it is run: the one seam of the command (tests pass their own). resolve -> an absolute path | null (PATH, then the usual install dirs; Windows: `where`); run -> the proc.run result.
export const defaultSupabase = {
  resolve(env) {
    if (process.platform === 'win32') return resolveWindows('supabase');
    const userHome = os.homedir();
    return findOnPosixPath('supabase', env?.PATH ?? '', [...GH_FALLBACK_DIRS, path.join(userHome, '.local', 'bin'), path.join(userHome, '.npm-global', 'bin'), path.join(userHome, '.bun', 'bin')]);
  },
  run: (file, args, opts) => runWithStdin(file, args, opts),
};

// The CLI is given `-f /dev/stdin`, which it OPENS BY PATH, so what the child has as stdin must be reopenable by path.
// macOS: Node's piped `input` is enough (opening /dev/stdin dups descriptor 0 whatever its type), so the SQL exists only in this process's memory and the pipe: no file, nothing on disk that could be changed (R5-B2).
// Linux (and anything else with /proc/self/fd): a socket cannot be reopened by path (ENXIO), so the text goes through a regular file made in the private run directory (R2-B4): created exclusive with mode 0000 on a read+write descriptor
// and unlinked at once, the bytes written and read back through that descriptor (R4-B1), then it is set to 0400 and a FRESH read-only open file description is taken from /proc/self/fd/<fd>; the read-write descriptor is closed and the
// read-only one is the child's stdin, whose /dev/stdin reopen (/proc/self/fd/0) is therefore read-only on a 0400 inode (R5-B2). The create-to-unlink window cannot be closed in Node (no O_TMPFILE): a same-user process that wins the race on the
// random name in the 0700 directory (chmod, then open for writing) keeps a descriptor that survives the unlink and the 0400, and one that ptraces this process or reads /proc/<pid>/fd (or root) can also reach the bytes (R5-B1: residual, docs/cli.md).
function runWithStdin(file, args, opts) {
  if (typeof opts?.input !== 'string' || process.platform === 'darwin') return runProcess(file, args, opts);
  let fd = null;
  let ro = null;
  try {
    const name = path.join(opts.cwd, `stdin-${randomBytes(8).toString('hex')}`);
    fd = openSync(name, 'wx+', 0o000);
    unlinkSync(name);
    writeSync(fd, opts.input, 0);
    const want = Buffer.from(opts.input, 'utf8');
    const got = Buffer.alloc(want.length + 1);
    if (readSync(fd, got, 0, got.length, 0) !== want.length || !got.subarray(0, want.length).equals(want)) throw new Error('the bytes written are not the bytes read back');
    fchmodSync(fd, 0o400);
    ro = openSync(`/proc/self/fd/${fd}`, constants.O_RDONLY);
  } catch (err) {
    if (ro !== null) closeSync(ro);
    if (fd !== null) closeSync(fd);
    return { code: 1, stdout: '', stderr: `the SQL could not be handed to the CLI (${String(err?.message ?? err).split('\n')[0]}): nothing was run`, timedOut: false, overBuffer: false, signal: null, pid: null };
  }
  closeSync(fd);
  try { return runProcess(file, args, { ...opts, input: undefined, stdinFd: ro }); } finally { closeSync(ro); }
}

// R1-B2/B3: the environment of every program this command starts (supabase, and gh for the GitHub evidence of the auto path), built once: PATH keeps only absolute entries outside the repository and the working directory (a repo-local
// `supabase` or `gh` cannot stand in for the real one), and no SUPABASE_* variable but the access token reaches the CLI (SUPABASE_API_URL would send the approved ref and file to another endpoint).
const realOr = (p) => { try { return realpathSync(p); } catch { return path.resolve(p); } };
// R2-B5: `..tools` is a directory under the root, not a parent: only a whole `..` component leaves it.
const within = (dir, root) => { const rel = path.relative(root, dir); return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)); };
// R2-B6/F1: Windows environment names are case-insensitive (the child reads `Supabase_Api_Url` as SUPABASE_API_URL, and the first PATH-like key is its PATH, the other spellings are dropped); on POSIX the program lookup reads exactly `PATH`.
export function trustedEnv(env, roots, platform = process.platform) {
  const banned = roots.filter(Boolean).flatMap((r) => [path.resolve(r), realOr(r)]);
  const windows = platform === 'win32';
  const isPath = (k) => (windows ? k.toUpperCase() === 'PATH' : k === 'PATH');
  const pathKey = Object.keys(env).find(isPath) ?? 'PATH';
  const kept = String(env[pathKey] ?? '').split(path.delimiter).filter((d) => d && path.isAbsolute(d) && !banned.some((r) => within(path.resolve(d), r) || within(realOr(d), r)));
  const out = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string' && !isPath(k) && !(k.toUpperCase().startsWith('SUPABASE_') && k.toUpperCase() !== 'SUPABASE_ACCESS_TOKEN')) out[k] = v;
  out[pathKey] = kept.join(path.delimiter);
  return out;
}

// What `supabase db query -f` is given: a transaction around the file (the file's own bytes stay as they are), whose first statement records the migration in Supabase's history (R1-B7: a later `supabase db push` must not see it as pending
// and run it again). The stamp is inside the transaction: a self-wrapped file's own COMMIT commits it, a failure rolls it back with the migration.
// R2-B2: it creates the history schema and table the way the CLI does (IF NOT EXISTS), so a project the CLI never pushed to gets its history here instead of a replay on its first push.
// #1222: each column is added only when the catalog says it is missing: `ADD COLUMN IF NOT EXISTS` takes an ACCESS EXCLUSIVE lock even when the column exists, and the lock would be held for the whole apply; the clause stays inside the check so a concurrent apply or `db push` that added the column first is skipped, not a duplicate_column failure.
// R2-B1: a version already in the history means the file already ran (an earlier `db push` or apply): the stamp raises, so the transaction stops before the file's SQL. The raise (and the plain INSERT, which fails on the primary key when
// another transaction recorded the version first) never reaches the body.
// A newline and a lone `;` line follow the file, so COMMIT is neither part of the file's last comment line nor of a last statement that has no semicolon (a second `;` is an empty statement).
// `version` and `name` come from the validated file name ([0-9] and [0-9a-z_] only), so nothing here needs quoting.
const HISTORY = 'supabase_migrations.schema_migrations';
const RECORDED = 'pipeline_recorded';
const stampSql = (version, name) => `DO $pipeline_stamp$ BEGIN CREATE SCHEMA IF NOT EXISTS supabase_migrations; CREATE TABLE IF NOT EXISTS ${HISTORY} (version text NOT NULL PRIMARY KEY); IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = '${HISTORY}'::regclass AND attname = 'statements' AND attnum > 0 AND NOT attisdropped) THEN ALTER TABLE ${HISTORY} ADD COLUMN IF NOT EXISTS statements text[]; END IF; IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = '${HISTORY}'::regclass AND attname = 'name' AND attnum > 0 AND NOT attisdropped) THEN ALTER TABLE ${HISTORY} ADD COLUMN IF NOT EXISTS name text; END IF; IF EXISTS (SELECT 1 FROM ${HISTORY} WHERE version = '${version}') THEN RAISE EXCEPTION '${RECORDED}: migration version ${version} is already in the history'; END IF; INSERT INTO ${HISTORY} (version, name) VALUES ('${version}', '${name}'); END $pipeline_stamp$;`;
const wrapMigration = (sql, version, name) => `BEGIN;\n${stampSql(version, name)}\n${sql}${sql.endsWith('\n') ? '' : '\n'};\nCOMMIT;\n`;
// The read-only probe run before the claim: the same form the guard lets an agent run. R2-B1: it also fails, with RECORDED in the error, when the history already holds this version (the file already ran), so the go is not spent on it;
// a project without the history table answers 1. The error comes from a cast that is not folded at planning time (current_setting is stable) and holds RECORDED only after the concatenation, never in the query text.
const probeSql = (version) => `select case when to_regclass('${HISTORY}') is null then 1 when (xpath('/row/c/text()', query_to_xml(format('select count(*) c from ${HISTORY} where version = %L', '${version}'), false, true, '')))[1]::text <> '0' then ('pipeline_' || 'recorded' || current_setting('server_version_num'))::int else 1 end;\n`;
const PROBE_TIMEOUT_MS = 60 * 1000;
const LINK_TIMEOUT_MS = 30 * 1000;

// R2-B8: the name rule of `apply` (the version goes into the migration history), shared with `present` so the owner is never asked for a go that `apply` cannot spend.
const recordableName = (stamp) => stamp.kind === 'timestamp' && /^[0-9a-z_]+$/.test(stamp.name);
const nameReason = (file) => `${file} cannot be recorded in the migration history: the name must be <14-digit version>_<name>.sql with only lower-case letters, digits and underscores in <name>; the owner applies it`;

async function applyMigration(values, positionals, ctx, { env, home }) {
  for (const k of ['ask', 'days', 'op', 'pr', 'summary', 'sql-file']) if (values[k] !== undefined) throw new UsageError(`apply takes no --${k}`);
  if (positionals.length > 1) throw new UsageError('usage: pipeline live-db apply --project <ref> --file supabase/migrations/<f>.sql [--commit <40-hex sha>]');
  if (!values.project) throw new UsageError('missing --project <20-character project ref>');
  if (!values.file) throw new UsageError('missing --file supabase/migrations/<name>.sql');
  const file = values.file.replaceAll('\\', '/');
  if (!FILE_RE.test(file)) throw new UsageError('--file must be supabase/migrations/<name>.sql, relative to the repository root');
  if (values.commit !== undefined && !COMMIT_RE.test(values.commit)) throw new UsageError('--commit must be a full 40-character lower-case commit sha');
  // Every refusal below happens before the go or the auto-apply attempt is claimed: a refusal never spends one.
  const refuse = (message, extra = {}) => FAIL(message, { applied: false, attempted: false, ...extra });
  const session = env.CLAUDE_CODE_SESSION_ID;
  if (typeof session !== 'string' || !SESSION_RE.test(session)) return refuse('no CLAUDE_CODE_SESSION_ID: run this from the Claude Code session that holds the owner\'s go (the go is looked up by that session)', { reason: 'no-session' });
  const state = readDbRefs(home);
  if (!state.ok) return refuse(`the owner's database registry is ${state.reason}; the owner fixes it with \`pipeline db-refs …\``);
  const label = liveLabel(values.project, state);
  if (label === null) return refuse(`project ${values.project} is not a live project (a dev project needs no go and this command is only for a live one; a malformed ref is no project)`);
  const name = path.posix.basename(file, '.sql');
  const stamp = migrationVersionOf(path.posix.basename(file));
  if (stamp.kind === 'numbered') return refuse(numberedMigrationReason(file), { reason: 'numbered-migration' });
  if (!recordableName(stamp)) return refuse(nameReason(file), { reason: 'migration-name' });

  const cwd = ctx.cwd ?? process.cwd();
  let dir;
  try { dir = git(['rev-parse', '--show-toplevel'], { cwd }).trim(); } catch { return refuse('run this inside the repository that holds the migration'); }
  let commit = values.commit;
  if (commit === undefined) {
    try { commit = git(['rev-parse', '--verify', 'HEAD'], { cwd: dir }).trim(); } catch { return refuse('cannot read HEAD'); }
  }
  // the bytes are the git object, never the working tree: what is applied is what a commit holds
  const sql = blobAt(dir, commit, file);
  if (sql === null) return refuse(`${file} is not committed at ${commit.slice(0, 12)} in this repository (after a merge: \`git fetch origin <sha>\` first)`);
  const problem = migrationBytesProblem(sql);
  if (problem) return refuse(`${problem}${afterDeployHint(sql)}`);
  const txProblem = migrationTxControlProblem(sql);
  if (txProblem) return refuse(`${txProblem}${afterDeployHint(sql)}`, { reason: 'transaction-control' });
  const noTxProblem = migrationNoTxProblem(sql);
  if (noTxProblem) return refuse(`${noTxProblem}${afterDeployHint(sql)}`, { reason: 'no-transaction' });
  const sqlSha256 = sha256Of(sql);

  const sb = ctx.supabase ?? defaultSupabase;
  const childEnv = trustedEnv(env, [dir, cwd], ctx.platform);
  let bin = null;
  try { bin = sb.resolve(childEnv); } catch { /* not found */ }
  if (!bin) return { exitCode: EXIT.UNAVAILABLE, output: { ok: false, error: 'unavailable', applied: false, attempted: false, message: 'the supabase CLI was not found (PATH, /opt/homebrew/bin, /usr/local/bin, the user bin folders): install it, then run this again; nothing was claimed and the go is still unused' } };

  // R1-B9: a file the owner saw as a summary (over 300 lines or with a character a model cannot re-type) was approved by its link: GitHub must serve exactly this blob at the link the owner was shown, or the owner could not have opened what they approved. Before the claim: a link that
  // does not resolve to this file is exit 1, GitHub not answering is exit 3.
  // R2-B3: the link is the one in the go's own record (repository, commit and path of the block the owner saw), not the apply checkout's: a published commit B holding the same file cannot stand in for the link of commit A. Only a go
  // with a verified link is claimed (`links`); with no go record (the auto path) the checkout's own repository, commit and path are checked, and a click settled later counts only at that link.
  // R4-B2: a click still pending is settled first (settle: true), so its record's own link, not the checkout's, is the one verified.
  let links = null;
  if (migrationLayout(sql) === 'summary') {
    let blob;
    try { blob = git(['rev-parse', `${commit}:${file}`], { cwd: dir }).trim(); } catch { return refuse(`cannot read ${file} at ${commit.slice(0, 12)}`); }
    const want = new Map();
    const goRecords = liveDbRecords({ home, session, now: ctx.now ?? Date.now, settle: true }).filter((r) => r.op === 'migration' && r.projectRef === values.project && r.name === name && r.sqlSha256 === sqlSha256);
    for (const r of goRecords) if (typeof r.repo === 'string' && COMMIT_RE.test(String(r.head)) && typeof r.file === 'string' && FILE_RE.test(r.file)) want.set(`${r.repo}@${r.head}:${r.file}`, { repo: r.repo, head: r.head, file: r.file });
    if (want.size === 0) {
      const slug = repoOf(dir);
      if (slug === null) return refuse(`${file} is over 300 lines or holds characters a model cannot re-type, so its block shows a link to it, and this checkout has no origin remote to link to: the owner applies it${afterDeployHint(sql)}`, { reason: 'link-unverified' });
      want.set(`${slug}@${commit}:${file}`, { repo: slug, head: commit, file });
    }
    const verified = [];
    for (const w of want.values()) {
      const g = (ctx.io?.gh ?? runGh)(['api', '--hostname', 'github.com', `repos/${w.repo}/contents/${w.file.split('/').map(encodeURIComponent).join('/')}?ref=${w.head}`], { env: childEnv, timeoutMs: LINK_TIMEOUT_MS, maxBuffer: APPLY_MAX_BUFFER });
      if (g.timedOut === true || g.overBuffer === true || (g.code !== 0 && !/HTTP 404|Not Found/i.test(String(g.stderr ?? '')))) {
        return { exitCode: EXIT.UNAVAILABLE, output: { ok: false, error: 'unavailable', applied: false, attempted: false, message: `GitHub could not be asked whether the link in the owner's block opens (${g.timedOut ? 'timed out' : g.overBuffer ? 'printed too much' : `exit ${g.code}`}): run this again when it answers; nothing was claimed and the go is still unused`, stderrTail: String(g.stderr ?? '').slice(-STDERR_TAIL) } };
      }
      let served = null;
      if (g.code === 0) { try { served = JSON.parse(g.stdout)?.sha ?? null; } catch { /* not JSON */ } }
      if (served === blob) verified.push(w);
    }
    if (verified.length === 0) return refuse(`the link in the owner's block does not open this file: GitHub does not serve this file's blob at ${[...want.values()].map((w) => `${w.repo}@${w.head.slice(0, 12)}:${w.file}`).join(' or ')} (push the commit first); nothing was claimed`, { reason: 'link-unverified' });
    links = verified; // R3-B1: also with no record yet: a click still pending now is settled by the claim, and only a record at a verified link counts
  }

  // R1-B1: how the SQL reaches supabase: on stdin (`-f /dev/stdin`), so no file holds the approved bytes between the approval and the run. Windows has no /dev/stdin and a temp file's bytes cannot be shown to be the ones the CLI read
  // (R2-B7): it is refused here, before the claim, and the owner applies the file.
  if ((ctx.platform ?? process.platform) === 'win32') return refuse(`${file} cannot be applied from Windows: the supabase CLI can only read the SQL from a file there, and the bytes it reads from a file cannot be proven to be the approved ones; the owner applies it${afterDeployHint(sql)}`, { reason: 'windows' });
  const wrappedText = wrapMigration(sql, stamp.version, stamp.name);
  let tmp = null;
  try {
    try {
      tmp = makePrivateTmpDir(path.join(home, '.claude'), 'claude-pipeline-apply-');
    } catch (err) {
      return refuse(`the private temp directory to run the CLI from could not be made (${String(err?.message ?? err).split('\n')[0]}); nothing was claimed`);
    }

    // The CLI must work for this project before anything is claimed: a CLI too old for `--remote=<ref>` or for reading its SQL from stdin, no login or no network is exit 3, with the go (or the auto attempt) still unused.
    // R2-B1: a version the history already holds is refused here (exit 1) so the go is not spent on a file that already ran.
    const pr = sb.run(bin, ['db', 'query', '--read-only', `--remote=${values.project}`, '-f', '/dev/stdin'], { cwd: tmp, env: childEnv, replaceEnv: true, input: probeSql(stamp.version), timeoutMs: PROBE_TIMEOUT_MS, maxBuffer: APPLY_MAX_BUFFER });
    if (pr.code !== 0 && `${pr.stderr ?? ''}${pr.stdout ?? ''}`.includes(RECORDED)) return refuse(`migration version ${stamp.version} is already in ${values.project}'s history (supabase_migrations.schema_migrations): the file already ran, so it is not run again; nothing was claimed and the go is still unused`, { reason: 'already-recorded' });
    if (pr.code !== 0 || pr.timedOut === true || pr.overBuffer === true) {
      return { exitCode: EXIT.UNAVAILABLE, output: { ok: false, error: 'unavailable', applied: false, attempted: false, message: `the supabase CLI could not run a read-only query on ${values.project} (${pr.timedOut ? 'timed out' : pr.overBuffer ? 'printed too much' : `exit ${pr.code}`}): fix the CLI, its login or the network, then run this again; nothing was claimed and the go is still unused`, stderrTail: String(pr.stderr ?? '').slice(-STDERR_TAIL) } };
    }

    // The claim: the owner's go first, then auto-apply, through the one function the MCP guard uses; the CLI's transcript binding is the session's main conversation only.
    const now = ctx.now ?? Date.now;
    const deadline = Date.now() + APPLY_CLAIM_MS;
    const leftMs = () => deadline - Date.now();
    const z = withGitDeadline(leftMs, () => authorizeMigration({
      home, state, projectRef: values.project, name, query: sql, sessionId: session, transcript: { mode: 'session-main', sessionId: session }, carrier: 'cli', now, io: ctx.io, leftMs, env: childEnv, links,
    }));
    if (!z.allowed) {
      const used = z.claim.status === 'spent' || z.claim.status === 'error' ? ' A used go is never reused: check the live state read-only before asking for a new one.' : '';
      return refuse(`no owner go or auto-apply admits ${name} (sha256 ${sqlSha256}, ${Buffer.byteLength(sql, 'utf8')} bytes) on ${label} (${values.project}): ${z.claim.reason}.${z.autoNote}${used} Run \`pipeline live-db present --op migration … --ask\` for the owner's go first, then this again.`, { reason: `go-${z.claim.status}`, name, ref: values.project, label, sqlSha256, commit });
    }

    // From here the go (or the auto attempt) is used, whatever supabase says.
    const r = sb.run(bin, ['db', 'query', `--remote=${values.project}`, '--yes', '-f', '/dev/stdin'], { cwd: tmp, env: childEnv, replaceEnv: true, input: wrappedText, timeoutMs: APPLY_TIMEOUT_MS, maxBuffer: APPLY_MAX_BUFFER });
    const ok = r.code === 0 && r.timedOut !== true && r.overBuffer !== true;
    const out = { ok, applied: ok, attempted: true, via: z.via, name, ref: values.project, label, sqlSha256, commit, exitCode: r.code ?? null, timedOut: r.timedOut === true, stderrTail: String(r.stderr ?? '').slice(-STDERR_TAIL) };
    if (ok) return { exitCode: EXIT.OK, output: out };
    const what = r.timedOut ? `did not finish in ${APPLY_TIMEOUT_MS / 60000} minutes and was stopped` : r.overBuffer ? 'printed more than this command keeps' : `exited ${r.code}`;
    return { exitCode: EXIT.FAILED, output: { ...out, error: 'apply-failed', message: `supabase ${what}. The ${z.via === 'go' ? 'owner\'s go' : 'auto-apply attempt'} is used: check the live state read-only (list_migrations or a catalog query) before asking for a new go; do not run this again blindly.` } };
  } finally {
    if (tmp !== null) removeTree(tmp);
  }
}

const FAIL = (message, extra = {}) => ({ exitCode: EXIT.FAILED, output: { ok: false, error: 'refused', message, ...extra } });

export async function run(argv, ctx = {}) {
  const env = ctx.env ?? process.env;
  const home = ctx.home ?? accountHome();
  const { values, positionals } = parseCommandArgs(argv, {
    ask: { type: 'boolean' }, commit: { type: 'string' }, days: { type: 'string' }, op: { type: 'string' }, pr: { type: 'string' }, file: { type: 'string' }, project: { type: 'string' }, summary: { type: 'string' }, 'sql-file': { type: 'string' },
  });
  const sub = positionals[0];

  if (sub === 'catalog') {
    for (const k of Object.keys(values)) throw new UsageError(`catalog takes no --${k}`);
    const [, kind, ...args] = positionals;
    try {
      return { exitCode: EXIT.OK, output: { ok: true, sql: buildCatalogQuery(kind, args) } };
    } catch (err) {
      throw new UsageError(`${err.message}\nusage: pipeline live-db catalog <kind> [args…]`);
    }
  }

  if (sub === 'apply') return applyMigration(values, positionals, ctx, { env, home });
  if (values.commit !== undefined) throw new UsageError('--commit belongs to `live-db apply`');

  if (sub === 'auto-log') {
    for (const k of Object.keys(values)) if (k !== 'days') throw new UsageError(`auto-log takes no --${k}`);
    if (positionals.length > 1) throw new UsageError('usage: pipeline live-db auto-log [--days N]');
    const days = intOption(values, 'days', { min: 1, max: 3650 }) ?? 30;
    const { events, unreadable } = readAttemptLog({ home, sinceMs: (ctx.now ?? Date.now)() - days * 24 * 3600 * 1000 });
    return { exitCode: EXIT.OK, output: { ok: true, events, unreadable } };
  }

  if (sub !== 'present' || positionals.length > 1) throw new UsageError('usage: pipeline live-db present … | apply … | catalog <kind> [args…] | auto-log [--days N]');
  const op = values.op;
  if (op !== 'migration' && op !== 'data') throw new UsageError('--op must be migration or data');
  if (!values.project) throw new UsageError('missing --project <20-character project ref>');
  if (values.summary === undefined) throw new UsageError('missing --summary "<one line>"');
  const bad = summaryProblem(values.summary);
  if (bad) throw new UsageError(bad);
  if (op === 'migration' && (values['sql-file'] !== undefined || !values.file || !values.pr)) throw new UsageError('--op migration takes --pr, --file and --project (no --sql-file)');
  if (op === 'data' && (values.file !== undefined || values.pr !== undefined || !values['sql-file'])) throw new UsageError('--op data takes --sql-file and --project (no --pr, no --file)');

  const state = readDbRefs(home);
  if (!state.ok) return FAIL(`the owner's database registry (~/.claude/pipeline-state/db-refs.json) is ${state.reason}; the owner fixes it with \`pipeline db-refs …\``);
  const label = liveLabel(values.project, state);
  if (label === null) return FAIL(`project ${values.project} is not a live project (a dev project needs no go, a malformed ref is no project)`);

  const cwd = ctx.cwd ?? process.cwd();
  let dir = null;
  try { dir = git(['rev-parse', '--show-toplevel'], { cwd }).trim() || null; } catch { /* not in a repository */ }
  const repo = dir ? repoOf(dir) : null;
  // --ask: the click dialog beside the typed go (the same gate and fields as `triage round-request --ask`)
  const asked = async (parts, unaskable) => {
    if (values.ask !== true) return {};
    const where = { ...ctx, home };
    let gate;
    try {
      gate = clickGate({ config: (await requireConfig(dir ?? cwd)).config, root: dir ?? cwd, ctx: where });
    } catch {
      gate = { ok: false, reason: 'no readable .claude/pipeline.yml in this repository, so a click cannot count' };
    }
    return askFields({ gate, parts, unaskable, ctx: where });
  };

  if (op === 'data') {
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path.resolve(cwd, values['sql-file']))); } catch { return FAIL(`${values['sql-file']} cannot be read as UTF-8 text`); }
    const canon = canonicalDataSql(text);
    if (canon.problem) return FAIL(canon.problem);
    const block = buildBlock({ op, ref: values.project, label, repo, dir, sql: canon.sql, summary: values.summary });
    const sha = sha256Of(canon.sql);
    const parts = repo === null ? null : liveDbAsk({ repo, block: block.join('\n'), op, arg: sha.slice(0, 12), label, ref: values.project });
    return { exitCode: EXIT.OK, output: { ok: true, block: block.join('\n'), sqlSha256: sha, sql: canon.sql, sqlBytes: Buffer.byteLength(canon.sql, 'utf8'), label, ...await asked(parts, 'the block names no repository (no origin remote here), so a click cannot be bound: the owner types the go') } };
  }

  // migration
  if (!dir) return FAIL('run this inside the repository that holds the migration');
  const pr = Number(values.pr);
  if (!Number.isInteger(pr) || pr < 1) throw new UsageError('--pr must be a pull request number');
  const file = values.file.replaceAll('\\', '/');
  if (!/^supabase\/migrations\/[^/]+\.sql$/.test(file)) throw new UsageError('--file must be supabase/migrations/<name>.sql, relative to the repository root');
  if (migrationVersionOf(path.posix.basename(file)).kind === 'numbered') return FAIL(numberedMigrationReason(file), { reason: 'numbered-migration' });
  let head;
  try { head = git(['rev-parse', '--verify', 'HEAD'], { cwd: dir }).trim(); } catch { return FAIL('cannot read HEAD'); }
  const committed = blobAt(dir, head, file);
  if (committed === null) return FAIL(`${file} is not committed at HEAD ${head.slice(0, 12)}`);
  let working;
  try { working = readFileSync(path.join(dir, file), 'utf8'); } catch { return FAIL(`${file} cannot be read in the working tree`); }
  if (working !== committed) return FAIL(`${file} in the working tree differs from HEAD:${file}: commit it (or restore it) so what the owner approves is what is committed`);
  const problem = migrationSqlProblem(committed) ?? migrationTxControlProblem(committed) ?? migrationNoTxProblem(committed);
  if (problem) return FAIL(`${problem}${afterDeployHint(committed)}`);
  const layout = migrationLayout(committed);
  // a file in the summary layout (over 300 lines, or with a character a model cannot re-type) can only be applied by `live-db apply` (apply_migration refuses its go), which needs a recordable name
  if (layout === 'summary' && !recordableName(migrationVersionOf(path.posix.basename(file)))) return FAIL(nameReason(file), { reason: 'migration-name' });
  if (layout === 'summary' && repo === null) return FAIL(`${file} is over 300 lines or holds characters a model cannot re-type, so its block shows a link to it, and this checkout has no origin remote to link to (the owner could not open it): the owner applies it${afterDeployHint(committed)}`);
  // R3-F1: and apply refuses it on Windows (the CLI can only read a file there), so a go asked for it could never be spent
  if (layout === 'summary' && (ctx.platform ?? process.platform) === 'win32') return FAIL(`${file} is over 300 lines or holds characters a model cannot re-type and cannot be applied from Windows (the supabase CLI can only read the SQL from a file there): the owner applies it${afterDeployHint(committed)}`, { reason: 'windows' });
  let prHead;
  try {
    const gh = ctx.gh ?? createGitHub({ cwd: dir, env });
    prHead = gh.prView(pr, ['headRefOid'])?.headRefOid;
  } catch (err) {
    return FAIL(`cannot read PR #${pr} from GitHub: ${String(err?.message ?? err).split('\n')[0]}`);
  }
  if (prHead !== head) return FAIL(`HEAD ${head.slice(0, 12)} is not the head of PR #${pr} on GitHub (${String(prHead).slice(0, 12)}): push, or check out the PR head, and run this again`);
  const name = path.posix.basename(file, '.sql');
  const block = buildBlock({ op, ref: values.project, label, name, file, head, repo, dir, sql: committed, summary: values.summary });
  const parts = repo === null ? null : liveDbAsk({ repo, pr, block: block.join('\n'), op, arg: name, label, ref: values.project });
  return { exitCode: EXIT.OK, output: { ok: true, block: block.join('\n'), sqlSha256: sha256Of(committed), name, label, layout, ...await asked(parts, 'the block names no repository (no origin remote here), so a click cannot be bound: the owner types the go') } };
}
