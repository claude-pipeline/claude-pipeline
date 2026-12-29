// #262 (live-database guard, typed go): the block Claude shows the owner before a live Supabase change, the recorder that turns the owner's typed
// `go migration <name>` / `go data <sha12>` into a record, and the reader the guard claims from (lib/live-db-guard.mjs).
//
// The block is the LAST lines of the reply, nothing after (the closing line is the ask):
//   🗄️ LIVE database change — <label> (<ref>)
//   Migration <name> · <file> @ <head12>        |   Data fix
//   Statements: <kinds>   ⚠ <destructive>        (the ⚠ part only when there is one)
//   ```sql  <the WHOLE sql: no hidden lines>  ```      (a migration over 300 lines, or one holding a character a model cannot re-type: ONE line `SQL not shown (<N> lines, <B> bytes; over 300 lines | holds characters that cannot be re-typed): <GitHub link to the file at the bound head>`, no fence; the 'summary' layout)
//   Claude's summary: <one line>
//   Live-DB <migration|data> · project <ref> · sql <sha256> · head <head40|-> · file <path|-> · repo <owner/name|-> · dir <abs top-level|->
//   🗄️ Apply to LIVE <label> — say "go migration <name>"      (data: say "go data <sha12>")
//
// Why a rebuild and not a parse: the assistant's text is the agent's own, so a harmless preview with the CORRECT hash of a destructive file would pass a parser. The recorder
// takes from the reply only the binding line and the summary, REBUILDS everything else (the SQL from git at the bound commit for a migration, the label from the owner's registry, the
// statement summary, the repo from the checkout's origin) with the one builder `present` uses, and compares it line by line (right-trimmed) with what the owner was shown.
// The claim (live-db-guard.mjs) runs the same rebuild again on the reply slot right before the verified prompt entry. The recorder never reads git in the hook's cwd (an owner session
// starts anywhere): only in the block's `dir`, after checking that it is an absolute real directory equal to its own top-level.
//
// A click's dialog question holds the block too. When the full block would not fit in a question (#1942: about 2,000 characters), the question carries its SHORT form instead: the same lines with the fence and its SQL
// replaced by one line (`SQL is in the reply right above (<N> lines, <B> bytes): …`). `shortenBlock` builds it and `verifyQuestionBlock` reads it; verifyBlock (every reply, so every typed go) refuses it. It shows no
// SQL, so a click on it also needs the reply right before the dialog to end with the full block whose short form it is (owner-go-click.mjs at the click, live-db-guard.mjs at the claim). There its SQL lines must be exactly the file's, spaces at a line's end and line endings included (`inexactSql`).
//
// The records live beside the merge records (owner-go/<session>.jsonl) as kind 'live-db-go'; the merge readers filter on kind, so nothing else sees them.
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { git } from '../../lib/git.mjs';
import { parseRemote } from '../../lib/remote-url.mjs';
import { REF_RE, isDevRef, readDbRefs } from './db-refs.mjs';
import { describeSql, tokenizeSql } from './sql-classify.mjs';
import {
  GO_PROMPT_MAX, SESSION_RE, accountHome, appendRecord, lastReply, notOwnerPrompt, notOwnerWords, parseGo, queuedAnswer, readRecords,
} from './owner-go.mjs';

export { parseGo };

export const LIVE_DB_KIND = 'live-db-go';
export const LIVE_DB_MAX_AGE_MS = 2 * 60 * 60 * 1000; // a go is used right after it is typed; a day-old one is more likely a mistake
export const MIGRATION_MAX_LINES = 300; // the most lines a migration block shows in full; a longer file gets the summary layout (#1190), and so does a file with a character a model cannot re-type (#1495)
export const MIGRATION_MAX_BYTES = 1024 * 1024; // a bigger file is refused: bounds the hook's work (hashing, statement classification)
export const DATA_MAX_LINES = 60;
export const DATA_MAX_CHARS = 4000;
export const SUMMARY_MAX = 300;
const GIT_TIMEOUT_MS = 5000;
// The git reads of the block (checkedTopLevel, repoOf, blobAt) are the one choke point of every route to verifyBlock (the typed go, a click's block, click settling). A caller that has a time
// budget sets it for the whole decision: each read then gets min(5 s, what is left) and is not started under 1 ms (it throws, which every reader here turns into "unverified": a deny).
// Without a deadline the per-call 5 s is today's behaviour.
let gitLeftMs = null;
export function withGitDeadline(leftMs, fn) {
  const prev = gitLeftMs;
  gitLeftMs = typeof leftMs === 'function' ? leftMs : null;
  try {
    return fn();
  } finally {
    gitLeftMs = prev;
  }
}
function gitTimeout() {
  if (gitLeftMs === null) return GIT_TIMEOUT_MS;
  const left = Math.floor(Math.min(GIT_TIMEOUT_MS, gitLeftMs()));
  if (!(left > 0)) throw new Error('no time is left for a git read');
  return left;
}
const READ_WINDOW_MS = 24 * 60 * 60 * 1000;
const MIGRATION_FILE = /^supabase\/migrations\/[^/\u0000\n]+\.sql$/;
const MARK = '🗄️';

export const sha256Of = (text) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
const right = (l) => l.replace(/\s+$/, '');

// ---- the byte contract ------------------------------------------------------------------------------------------------------------

// control characters (other than tab and newline) and bidirectional-text controls: they can hide or reorder what the owner is shown
const HIDING_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;

// The character rules of a migration file's text, shared with the auto-apply check (live-db-auto.mjs): empty, not valid UTF-8, a carriage return or NUL, a hiding character. -> a reason | null
export function sqlCharProblem(sql) {
  if (typeof sql !== 'string' || sql.trim() === '') return 'the file is empty';
  if (sql.includes('�')) return 'the file is not valid UTF-8';
  if (/[\r\u0000]/.test(sql)) return 'the file holds a carriage return or NUL (CRLF line ends): the owner applies it';
  if (HIDING_CHARS.test(sql)) return 'the file holds a control or bidirectional-text character (it could hide lines on screen): the owner applies it';
  return null;
}

// The rules of a migration file's bytes whatever the layout (`pipeline live-db apply` checks these and nothing about display): the character rules and the size cap. -> a reason | null
export function migrationBytesProblem(sql) {
  const chars = sqlCharProblem(sql);
  if (chars !== null) return chars;
  if (Buffer.byteLength(sql, 'utf8') > MIGRATION_MAX_BYTES) return `the file is over ${MIGRATION_MAX_BYTES} bytes (1 MiB): too big to approve here; the owner applies it`;
  return null;
}

// The SQL of a migration file as the guard hashes it: the text unchanged. Refused (a reason) when it is not valid UTF-8 (U+FFFD from the decode), holds \r or NUL, is empty, or is over MIGRATION_MAX_BYTES,
// and, for a file shown in full (at most MIGRATION_MAX_LINES lines), has a line starting with three backticks, indented or not (it would close the block's fence early). A longer file (or one with a character a model cannot re-type)
// is shown as a summary block (no SQL, so no fence to close): `migrationLayout` says which.
export function migrationSqlProblem(sql) {
  const bytes = migrationBytesProblem(sql);
  if (bytes !== null) return bytes;
  if (migrationLayout(sql) === 'full' && sql.split('\n').some((l) => /^\s*```/.test(l))) return 'a line of the file starts with three backticks (indented or not)';
  return null;
}

// R1-B5: `live-db apply` wraps the file in its own BEGIN … COMMIT, so a transaction statement inside the file could commit earlier writes before a later error, or roll everything back and still reach the wrapper's COMMIT.
// Allowed: BEGIN / START TRANSACTION as the file's first statement and COMMIT / END as its last (a self-wrapped file), and savepoints (`ROLLBACK TO` included). Anything else that controls the transaction is refused
// (ROLLBACK, ABORT anywhere; COMMIT / END before the last statement; BEGIN after the first; PREPARE TRANSACTION, COMMIT / ROLLBACK PREPARED); text the tokenizer does not understand cannot be shown free of them. -> a reason | null
// A `BEGIN ATOMIC` function body ends with its own `END` statement: that END closes the body, it is not a COMMIT.
export function migrationTxControlProblem(sql) {
  const tok = tokenizeSql(sql);
  if (!tok.ok) return 'the file could not be read as SQL statements, so it cannot be shown to hold no transaction control (BEGIN / COMMIT / ROLLBACK) in the middle: the owner applies it';
  const stmts = tok.statements;
  const last = stmts.length - 1;
  let atomic = 0;
  for (const [i, st] of stmts.entries()) {
    const words = st.map((t) => (t.t === 'word' ? t.v.toUpperCase() : '\u0000'));
    const [w0, w1] = words;
    const shown = words.slice(0, 3).filter((w) => w !== '\u0000').join(' ');
    const bad = (why) => `statement ${i + 1} of ${last + 1} (${shown}) ${why}: the wrapper already runs the file in one transaction; remove it or the owner applies the file`;
    if (w0 === 'END' && words.length === 1 && atomic > 0) { atomic -= 1; continue; }
    if (words.some((w, j) => w === 'BEGIN' && words[j + 1] === 'ATOMIC')) atomic += 1;
    if (w0 === 'BEGIN' || (w0 === 'START' && w1 === 'TRANSACTION')) { if (i !== 0) return bad('starts a transaction that is not the first statement'); continue; }
    if (w0 === 'COMMIT' || w0 === 'END') { if (w1 === 'PREPARED') return bad('commits a prepared transaction'); if (i !== last) return bad('ends the transaction before the last statement'); continue; }
    if (w0 === 'ROLLBACK' && (w1 === 'TO' || ((w1 === 'WORK' || w1 === 'TRANSACTION') && words[2] === 'TO'))) continue; // a savepoint (ROLLBACK [WORK | TRANSACTION] TO [SAVEPOINT] name)
    if (w0 === 'ROLLBACK' || w0 === 'ABORT') return bad('rolls the transaction back');
    if (w0 === 'PREPARE' && w1 === 'TRANSACTION') return bad('prepares the transaction');
  }
  return null;
}

// #1199: `live-db apply` runs the file inside its own BEGIN … COMMIT, and Postgres always rejects some statements in a transaction block: CREATE / DROP INDEX CONCURRENTLY, REINDEX … CONCURRENTLY, REINDEX SCHEMA /
// DATABASE / SYSTEM, ALTER TABLE … DETACH PARTITION … CONCURRENTLY, VACUUM, ALTER SYSTEM, ALTER DATABASE … SET TABLESPACE, CREATE / DROP DATABASE, CREATE / DROP TABLESPACE, DISCARD ALL and a CLUSTER without a table.
// Such a file would fail only after the owner's go was claimed, so it is refused before. Matched on the tokenizer's words at fixed positions of a statement, so the text in a comment, a string or a dollar-quoted body never
// counts. Forms Postgres refuses only under some conditions (a subscription's slot options, a COMMIT inside a DO block) are not checked. (REFRESH MATERIALIZED VIEW CONCURRENTLY, ALTER TYPE … ADD VALUE and CLUSTER <table>
// are fine in a transaction.) Text the tokenizer does not understand is left to migrationTxControlProblem, which refuses it. The only route named is the owner applying the file. -> a reason | null
export function migrationNoTxProblem(sql) {
  const tok = tokenizeSql(sql);
  if (!tok.ok) return null;
  const stmts = tok.statements;
  for (const [i, st] of stmts.entries()) {
    const words = st.map((t) => (t.t === 'word' ? t.v.toUpperCase() : '\u0000'));
    const [w0, w1, w2] = words;
    // an optional `( option [value], … )` list right after the first word: its tokens, and the index of the first token after it
    let opts = [];
    let after = 1;
    if (st[1]?.v === '(' && st[1].t === 'punct') {
      let close = 2;
      while (close < st.length && st[close].v !== ')') close += 1;
      opts = st.slice(2, close);
      after = close + 1;
    }
    // is the boolean option NAME turned on in the list? (no value, or anything but false / off / 0)
    const optionOn = (name) => {
      const at = opts.findIndex((t, j) => ((t.t === 'word' && t.v.toUpperCase() === name) || (t.t === 'ident' && t.v === `"${name.toLowerCase()}"`)) && (j === 0 || opts[j - 1].v === ','));
      if (at < 0) return false;
      const v = opts[at + 1];
      if (!v || v.v === ',') return true;
      return !['FALSE', 'OFF', '0', "'FALSE'", "'OFF'", "'0'"].includes(v.v.toUpperCase());
    };
    let kind = null;
    if (w0 === 'CREATE' && w1 === 'INDEX' && w2 === 'CONCURRENTLY') kind = 'CREATE INDEX CONCURRENTLY';
    else if (w0 === 'CREATE' && w1 === 'UNIQUE' && w2 === 'INDEX' && words[3] === 'CONCURRENTLY') kind = 'CREATE UNIQUE INDEX CONCURRENTLY';
    else if (w0 === 'DROP' && w1 === 'INDEX' && w2 === 'CONCURRENTLY') kind = 'DROP INDEX CONCURRENTLY';
    else if (w0 === 'REINDEX') {
      // REINDEX [( options )] { INDEX | TABLE | SCHEMA | DATABASE | SYSTEM } [CONCURRENTLY] name: SCHEMA / DATABASE / SYSTEM are refused in a transaction block with or without CONCURRENTLY
      const target = words[after];
      if (['SCHEMA', 'DATABASE', 'SYSTEM'].includes(target)) kind = `REINDEX ${target}`;
      else if (words[after + 1] === 'CONCURRENTLY' || optionOn('CONCURRENTLY')) kind = 'REINDEX … CONCURRENTLY';
    } else if (w0 === 'ALTER' && w1 === 'TABLE') {
      // … DETACH PARTITION <name> CONCURRENTLY: the keyword is the statement's last word and is not the name's last part (`app.concurrently`)
      const d = words.findIndex((w, j) => w === 'DETACH' && words[j + 1] === 'PARTITION');
      const last = st.length - 1;
      if (d >= 0 && last >= d + 3 && words[last] === 'CONCURRENTLY' && st[last - 1].v !== '.') kind = 'ALTER TABLE … DETACH PARTITION … CONCURRENTLY';
    } else if (w0 === 'VACUUM') kind = 'VACUUM';
    else if (w0 === 'ALTER' && w1 === 'SYSTEM') kind = 'ALTER SYSTEM';
    else if (w0 === 'ALTER' && w1 === 'DATABASE' && words.some((w, j) => w === 'SET' && words[j + 1] === 'TABLESPACE')) kind = 'ALTER DATABASE … SET TABLESPACE';
    else if (w0 === 'DISCARD' && w1 === 'ALL') kind = 'DISCARD ALL';
    else if ((w0 === 'CREATE' || w0 === 'DROP') && (w1 === 'DATABASE' || w1 === 'TABLESPACE')) kind = `${w0} ${w1}`;
    else if (w0 === 'CLUSTER') {
      // CLUSTER [VERBOSE | ( options )] [table [USING index]]: nothing after the options is the database-wide form
      const rest = words[after] === 'VERBOSE' && after === 1 ? 2 : after;
      if (st.length === rest) kind = 'CLUSTER (without a table)';
    }
    if (kind !== null) return `statement ${i + 1} of ${stmts.length} (${kind}) cannot run inside a transaction block, and the apply wrapper runs the file in one: the owner applies this file`;
  }
  return null;
}

// #1495: a character a model cannot reliably re-type: Unicode white space other than space, tab and newline (NBSP and the other \p{Zs} come back as a plain space, U+2028/U+2029 as a newline) and the
// zero-width and other invisible format characters (soft hyphen, direction marks, invisible operators, variation selectors: they come back dropped). A block that showed such a line could never be re-typed byte for byte, by the click or by the typed go.
const UNTYPABLE_CHARS = /(?! )[\p{Zs}\p{Zl}\p{Zp}]|[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;

// How a migration's block shows its SQL: 'full' (every line, in a fence) up to MIGRATION_MAX_LINES lines and with no character a model cannot re-type, else 'summary' (one "SQL not shown" line with a link).
// Decided by the file alone.
export const migrationLayout = (sql) => (displayLines(sql).length > MIGRATION_MAX_LINES || UNTYPABLE_CHARS.test(sql) ? 'summary' : 'full');

// Data SQL as `present` canonicalises it: one BOM stripped, trailing whitespace and newlines stripped (#1499: an interior character a model cannot re-type is refused, as the migration block does by hiding it). Returns { sql } or { problem }.
export function canonicalDataSql(text) {
  if (typeof text !== 'string') return { problem: 'the SQL is not text' };
  if (text.includes('�')) return { problem: 'the SQL is not valid UTF-8' };
  let sql = text.startsWith('﻿') ? text.slice(1) : text;
  sql = sql.replace(/\s+$/, '');
  if (sql === '') return { problem: 'the SQL is empty' };
  if (/[\r\u0000]/.test(sql)) return { problem: 'the SQL holds a carriage return or NUL' };
  const lines = sql.split('\n');
  if (lines.some((l) => /^\s*```/.test(l))) return { problem: 'a line of the SQL starts with three backticks (indented or not)' };
  if (HIDING_CHARS.test(sql)) return { problem: 'the SQL holds a control or bidirectional-text character (it could hide lines on screen)' };
  if (lines.some((l) => /\s$/.test(l))) return { problem: 'a line of the SQL ends with whitespace (it could not be copied byte for byte): remove it' };
  const odd = UNTYPABLE_CHARS.exec(sql);
  if (odd) {
    const cp = odd[0].codePointAt(0);
    const hex = cp.toString(16).toUpperCase().padStart(4, '0');
    return { problem: `line ${sql.slice(0, odd.index).split('\n').length} of the SQL holds U+${hex}, a character that cannot be re-typed (a non-breaking or other special space, a line/paragraph separator, a zero-width character, or another invisible format character such as a soft hyphen, direction mark or variation selector): if it is meant as a space, use an ordinary space (Postgres does not treat it as white space); if it is data, write it with an escape such as E'${cp > 0xffff ? `\\U${cp.toString(16).padStart(8, '0')}` : `\\u${hex.toLowerCase()}`}' or chr(${cp}); or make it a migration` };
  }
  if (lines.length > DATA_MAX_LINES || sql.length > DATA_MAX_CHARS) return { problem: `a data fix is at most ${DATA_MAX_LINES} lines and ${DATA_MAX_CHARS} characters: make it a migration` };
  return { sql };
}

// the lines the fence shows: the file's lines, one trailing empty line (the final newline) dropped
function displayLines(sql) {
  const lines = sql.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

// ---- #811: which migration names apply_migration may carry ------------------------------------------------------------------------------

// The CLI's own filename rule (`MigrationList.local`: `^([0-9]+)_(.*)\.sql$`; an EMPTY suffix like `0261_.sql` is still version 0261) decides what `supabase db push` reads as a version. `stem`: the name of an
// apply_migration call (no `.sql`). kind: `timestamp` = exactly 14 digits whose first 8 are a valid date YYYYMMDD (HHMMSS is not checked: EagleWatch uses it as a counter, `20260907240000_…`);
// `numbered` = any other digit run (DRMed's `0261_x.sql`); `none` = no digit run then `_`. `version` keeps leading zeros as text. -> { kind, version, name }
const DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const validDate = (d) => {
  const y = Number(d.slice(0, 4));
  const m = Number(d.slice(4, 6));
  const day = Number(d.slice(6, 8));
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  return y >= 1 && m >= 1 && m <= 12 && day >= 1 && day <= (m === 2 && leap ? 29 : DAYS[m - 1]);
};
export function migrationVersionOf(basename, { stem = false } = {}) {
  const m = (stem ? /^([0-9]+)_(.*)$/s : /^([0-9]+)_(.*)\.sql$/s).exec(String(basename ?? ''));
  if (!m) return { kind: 'none', version: null, name: null };
  return { kind: m[1].length === 14 && validDate(m[1]) ? 'timestamp' : 'numbered', version: m[1], name: m[2] };
}
// the refusal text for a numbered migration (present, verifyBlock, the guard): `what` names the file or the migration
export const numberedMigrationReason = (what) => `${what} is a numbered migration: \`apply_migration\` would record a timestamp version and break \`supabase db push\`. The owner runs \`supabase db push\` by hand.`;

// ---- the block --------------------------------------------------------------------------------------------------------------------

// `counts` (the summary layout only): one entry per kind with its count (`INSERT x120`), in order of first appearance, so a file of thousands of statements still gives a short line; the ⚠ flags are the same.
export function statementsLine(sql, { counts = false } = {}) {
  const d = describeSql(sql);
  if (d.unparsed) return 'Statements: (not understood)   ⚠ UNPARSED';
  let kinds = d.kinds;
  if (counts) {
    const n = new Map();
    for (const k of kinds) n.set(k, (n.get(k) ?? 0) + 1);
    kinds = [...n].map(([k, c]) => (c === 1 ? k : `${k} x${c}`));
  }
  return `Statements: ${kinds.join(', ')}${d.destructive.length ? `   ⚠ ${d.destructive.join(', ')}` : ''}`;
}

// The line a summary block shows in place of the SQL: its size and a link to the exact file at the bound head (the owner can open it; the hash binds the bytes).
export const SQL_NOT_SHOWN = 'SQL not shown (';
export function sqlNotShownLine({ sql, repo, head, file }) {
  return `${SQL_NOT_SHOWN}${displayLines(sql).length} lines, ${Buffer.byteLength(sql, 'utf8')} bytes; ${displayLines(sql).length > MIGRATION_MAX_LINES ? `over ${MIGRATION_MAX_LINES} lines` : 'holds characters that cannot be re-typed'}): https://github.com/${repo}/blob/${head}/${file.split('/').map(encodeURIComponent).join('/')}`;
}

// The lines a block and its short form share, around the statements line and what follows it (the fenced SQL, or the one line in its place).
const framed = ({ op, ref, label, name = null, file = null, head = null, repo = null, dir = null, sha, summary }, statements, middle) => [
  `${MARK} LIVE database change — ${label} (${ref})`,
  op === 'migration' ? `Migration ${name} · ${file} @ ${head.slice(0, 12)}` : 'Data fix',
  statements,
  ...middle,
  `Claude's summary: ${summary}`,
  `Live-DB ${op} · project ${ref} · sql ${sha} · head ${head ?? '-'} · file ${file ?? '-'} · repo ${repo ?? '-'} · dir ${dir ?? '-'}`,
  op === 'migration' ? `${MARK} Apply to LIVE ${label} — say "go migration ${name}"` : `${MARK} Apply to LIVE ${label} — say "go data ${sha.slice(0, 12)}"`,
];

// The single builder `present` and the recorder (and the claim) share. Returns the block as an array of lines. A migration over MIGRATION_MAX_LINES lines (or with a character a model cannot re-type) is built in the summary layout, which needs a repo
// (the link); callers check `migrationLayout` and the repo first, so a missing one here is a programming error.
export function buildBlock(fields) {
  const { op, repo = null, head = null, file = null, sql } = fields;
  const long = op === 'migration' && migrationLayout(sql) === 'summary';
  if (long && repo === null) throw new Error('a migration over the display limit needs the repository (origin remote) for its link');
  return framed({ ...fields, sha: sha256Of(sql) }, statementsLine(sql, { counts: long }), long ? [sqlNotShownLine({ sql, repo, head, file })] : ['```sql', ...displayLines(sql), '```']);
}

// ---- the short form (a dialog question the full block does not fit in) ---------------------------------------------------------------------

const SQL_IN_REPLY = 'SQL is in the reply right above (';
const SQL_IN_REPLY_LINE = /^SQL is in the reply right above \(\d+ lines, \d+ bytes\): this question leaves it out$/;
const sqlInReplyLine = (sql) => `${SQL_IN_REPLY}${displayLines(sql).length} lines, ${Buffer.byteLength(sql, 'utf8')} bytes): this question leaves it out`;
export const isShortBlock = (block) => String(block).split('\n')[3]?.startsWith(SQL_IN_REPLY) === true;

// The short form of a full-layout block's text, or null when the text is not one (a summary block has no SQL to leave out). The SQL is the fenced lines, plus the file's final newline when the bound hash says it has one.
export function shortenBlock(block) {
  const lines = String(block).split('\n');
  const n = lines.length;
  if (n < 9 || lines[3] !== '```sql' || lines[n - 4] !== '```') return null;
  const shown = lines.slice(4, n - 4).join('\n');
  const sha = BINDING.exec(lines[n - 2])?.[3];
  const sql = [shown, `${shown}\n`].find((s) => sha256Of(s) === sha);
  return sql === undefined ? null : [...lines.slice(0, 3), sqlInReplyLine(sql), ...lines.slice(n - 3)].join('\n');
}

// Is `body` the short form of the block verifyBlock accepted with these `fields`? Byte for byte.
export const shortFormMatches = (body, fields) => shortenBlock(buildBlock(fields).join('\n')) === body;

const BINDING = /^Live-DB (migration|data) · project ([a-z0-9]{20}) · sql ([0-9a-f]{64}) · head ([0-9a-f]{40}|-) · file (.+?) · repo ([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+|-) · dir (.+)$/;
const SUMMARY_LINE = /^Claude's summary: (\S.*)$/;

// The label for a project the owner may be asked to apply to: its registered name, or `unregistered project <ref>`; null for a dev ref or a bad one.
export function liveLabel(ref, state) {
  if (typeof ref !== 'string' || !REF_RE.test(ref) || isDevRef(ref, state)) return null;
  return state.refs.find((e) => e.ref === ref)?.name ?? `unregistered project ${ref}`;
}

export const summaryProblem = (s) => (typeof s !== 'string' || s.trim() === '' ? 'the summary is empty' : /[\r\n\u0000-\u001f]/.test(s) || HIDING_CHARS.test(s) ? 'the summary must be one line without control characters' : s.length > SUMMARY_MAX ? `the summary is over ${SUMMARY_MAX} characters` : s !== s.trim() ? 'the summary has leading or trailing spaces' : null);

// ---- git, only in the block's dir --------------------------------------------------------------------------------------------------

// `dir` must be an absolute path to a real directory (not a symlink) equal to its own `git rev-parse --show-toplevel`. Returns the dir as given, or null.
// POSIX: the two strings must be identical. Windows: git prints `D:/a/x` while the dir may be `d:\a\x` or an 8.3 short name, so both are compared in their canonical (real,
// case-folded) form; the dir is still lstat-checked as given, and what the caller gets back (and rebuilds the block from) is the dir as shown.
export function checkedTopLevel(dir, io = {}) {
  try {
    if (typeof dir !== 'string' || !path.isAbsolute(dir) || dir.includes('\u0000')) return null;
    if (!lstatSync(dir).isDirectory()) return null;
    const top = (io.git ?? git)(['rev-parse', '--show-toplevel'], { cwd: dir, timeoutMs: gitTimeout() }).trim();
    if (top === dir) return dir;
    if ((io.platform ?? process.platform) !== 'win32') return null;
    const canon = (p) => (io.realpath ?? realpathSync.native)(path.resolve(p)).replaceAll('\\', '/').toLowerCase();
    return canon(top) === canon(dir) ? dir : null;
  } catch {
    return null;
  }
}

// owner/name of the checkout's origin remote, or null (the block then says `-`)
export function repoOf(dir, io = {}) {
  try {
    const url = (io.git ?? git)(['remote', 'get-url', 'origin'], { cwd: dir, timeoutMs: gitTimeout() }).trim();
    return parseRemote(url)?.slug ?? null;
  } catch {
    return null;
  }
}

// the file's text at `head`, or null when the commit or the file is missing
export function blobAt(dir, head, file, io = {}) {
  try {
    const g = io.git ?? git;
    g(['cat-file', '-e', `${head}:${file}`], { cwd: dir, timeoutMs: gitTimeout() });
    return g(['cat-file', 'blob', `${head}:${file}`], { cwd: dir, timeoutMs: gitTimeout() });
  } catch {
    return null;
  }
}

// ---- the shared rebuild ---------------------------------------------------------------------------------------------------------------

const NO_BLOCK_REASON = 'the reply does not end with a live-database block';
// What the typed go's reader says when it found no block (#916): the reply it reads is Claude's reply to the owner's OWN message; a block shown in a turn a background notice started is skipped.
const NO_BLOCK_GO_REASON = `${NO_BLOCK_REASON}: only a block in Claude's reply to the owner's own message is read, and a block shown in a turn started by a background notice, a task notification or a subagent hand-back does not count, so present it again at the end of this reply (the reply to the owner's go)`;

// The checks a block and its short form share. `saidBy` reads the two lines above the closing line: { bind, summary } | { reason }.
function saidBy(lines) {
  const bind = BINDING.exec(right(lines[lines.length - 2]));
  if (!bind) return { reason: 'the line before the closing line is not a Live-DB binding line' };
  const sm = SUMMARY_LINE.exec(right(lines[lines.length - 3]));
  if (!sm) return { reason: 'the line before the binding line is not "Claude\'s summary: …"' };
  return summaryProblem(sm[1]) ? { reason: summaryProblem(sm[1]) } : { bind, summary: sm[1] };
}

// What the binding line names, checked against the registry, the checkout and (a migration) git at the bound commit: -> { reason } | { op, ref, label, sqlSha256, head, file, repo, dir, name, sql }.
// `name` and `sql` are a migration's (null for a data fix, whose SQL is only in a full block); `head` and `file` of a data fix are what the line says (`-`).
function boundFacts(bind, { home, io }) {
  const fail = (reason) => ({ reason });
  const [, op, ref, sha, headRaw, fileRaw, repoRaw, dirRaw] = bind;

  const state = readDbRefs(home);
  if (!state.ok) return fail(`the owner's database registry is ${state.reason}`);
  const label = liveLabel(ref, state);
  if (label === null) return fail(`project ${ref} is declared dev: no go is needed or recorded for it`);

  let repo = null;
  let dir = null;
  if (dirRaw !== '-') {
    dir = checkedTopLevel(dirRaw, io);
    if (dir === null) return fail('the dir in the binding line is not an absolute real top-level directory of a repository');
    repo = repoOf(dir, io);
  }
  if ((repoRaw === '-' ? null : repoRaw) !== repo) return fail('the repo in the binding line is not the checkout\'s origin');
  const facts = { op, ref, label, sqlSha256: sha, repo, dir, name: null, head: null, file: null, sql: null };
  if (op !== 'migration') return headRaw !== '-' || fileRaw !== '-' ? fail('a data block names no head and no file') : facts;
  if (dir === null || headRaw === '-' || !MIGRATION_FILE.test(fileRaw)) return fail('a migration block needs a dir, a full head commit and a supabase/migrations/*.sql file');
  if (migrationVersionOf(path.posix.basename(fileRaw)).kind === 'numbered') return fail(numberedMigrationReason(fileRaw));
  const sql = blobAt(dir, headRaw, fileRaw, io);
  if (sql === null) return fail(`${fileRaw} does not exist at commit ${headRaw.slice(0, 12)} in ${dir}`);
  const problem = migrationSqlProblem(sql);
  if (problem) return fail(problem);
  if (sha256Of(sql) !== sha) return fail('the bound hash is not the hash of the file at that commit');
  if (migrationLayout(sql) === 'summary' && repo === null) return fail('the file is over the display limit or holds characters that cannot be re-typed, and the checkout has no origin remote, so the owner could not open it from a link');
  return { ...facts, head: headRaw, file: fileRaw, name: path.posix.basename(fileRaw, '.sql'), sql };
}

// Reads the block at the END of a reply and rebuilds it. { ok:true, fields } | { ok:false, reason }. `fields`: op, ref, label, name, sqlSha256, head, file, repo, dir, summary, sql.
// `home` is where the registry lives. `io.git` is a test seam.
// `inexactSql` (on ok): the compare ignores spaces at a line's end and CRLF, so this says which fenced SQL line of the reply as written differs in them (null: none). Only a short question's click refuses it (#1942 R1-B1, R2-B1).
export function verifyBlock(replyText, { home = accountHome(), io = {} } = {}) {
  const fail = (reason) => ({ ok: false, reason });
  const lines = String(replyText ?? '').replace(/\r\n/g, '\n').split('\n');
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  // two layouts: the full one (the SQL in a fence, at least 9 lines) and the summary one (a migration over MIGRATION_MAX_LINES lines or with a character a model cannot re-type: one "SQL not shown" line instead of the fence, 7 lines)
  const summaryLayout = lines.length >= 7 && lines[lines.length - 4].startsWith(SQL_NOT_SHOWN);
  if (lines.length < (summaryLayout ? 7 : 9)) return fail(NO_BLOCK_REASON);
  const n = lines.length;
  const said = saidBy(lines);
  if (said.reason) return fail(said.reason);
  const { summary } = said;
  let open = -1;
  let shown = [];
  if (!summaryLayout) {
    if (right(lines[n - 4]) !== '```') return fail('the SQL fence is not closed right above the summary');
    for (let i = n - 5; i >= 0; i--) if (lines[i].startsWith('```')) { open = i; break; }
    if (open < 3 || right(lines[open]) !== '```sql') return fail('no ```sql fence opens the SQL');
    shown = lines.slice(open + 1, n - 4);
  }
  const facts = boundFacts(said.bind, { home, io });
  if (facts.reason) return fail(facts.reason);
  const { op, ref, label, name, sqlSha256, head, file, repo, dir } = facts;
  let { sql } = facts;
  if (op !== 'migration') {
    if (summaryLayout) return fail('a data block shows its SQL in full');
    sql = shown.join('\n');
    const canon = canonicalDataSql(sql);
    if (canon.problem) return fail(canon.problem);
    if (canon.sql !== sql) return fail('the fenced SQL is not in canonical form');
    if (sha256Of(sql) !== sqlSha256) return fail('the fenced SQL does not hash to the bound sha');
  }

  const built = buildBlock({ op, ref, label, name, file, head, repo, dir, sql, summary });
  const start = summaryLayout ? n - 7 : open - 3; // (the layout the text claims; the rebuild below decides whether the file at that head really has it)
  const got = lines.slice(start);
  if (got.length !== built.length) return fail('the block is not the block the pipeline builds (a different number of lines)');
  for (let i = 0; i < built.length; i++) {
    if (right(got[i]) !== right(built[i])) return fail(`block line ${i + 1} is not what the pipeline builds ("${right(got[i]).slice(0, 80)}")`);
  }
  const raw = String(replyText ?? '').split('\n'); // the same line indexes as `lines`, with each carriage return kept
  const off = summaryLayout ? -1 : displayLines(sql).findIndex((l, i) => l !== raw[open + 1 + i]);
  const inexactSql = off < 0 ? null : `line ${off + 1} of the SQL in the reply differs from the ${op === 'migration' ? 'file' : 'SQL to be applied'} in spaces or a line ending; paste the block again exactly as printed`;
  // `leading`: the lines before the block (a reply may open with prose); `blockLines`: the block's own line count. A caller that needs the text to BE the block (a dialog's question body) requires leading 0.
  return { ok: true, inexactSql, leading: start, blockLines: got.length, fields: { op, ref, label, name, sqlSha256, head, file, repo, dir, summary, sql } };
}

// Reads a dialog QUESTION's body, which must BE the block or its short form, nothing before or after. -> { ok:true, fields } | { ok:false, reason }.
// The short form of a migration is rebuilt whole from git at the bound commit. A data fix's SQL is not in it, so its statements and line-count lines and `fields.sql` (null) stay unproven here: a click on it also needs
// the full block in the reply (shortFormMatches).
export function verifyQuestionBlock(body, { home = accountHome(), io = {} } = {}) {
  const fail = (reason) => ({ ok: false, reason });
  if (!isShortBlock(body)) {
    const v = verifyBlock(body, { home, io });
    return v.ok && v.leading !== 0 ? fail('there is text before the block') : v;
  }
  const lines = body.split('\n');
  if (lines.length !== 7) return fail('the short form of a block is exactly seven lines');
  const said = saidBy(lines);
  if (said.reason) return fail(said.reason);
  const facts = boundFacts(said.bind, { home, io });
  if (facts.reason) return fail(facts.reason);
  const { sqlSha256, ...rest } = facts;
  const fields = { ...rest, sqlSha256, summary: said.summary };
  const built = facts.op === 'migration'
    ? shortFormMatches(body, fields)
    : lines[2].startsWith('Statements: ') && SQL_IN_REPLY_LINE.test(lines[3]) && framed({ ...fields, sha: sqlSha256 }, lines[2], [lines[3]]).join('\n') === body;
  return built ? { ok: true, fields } : fail('the short form is not the one the pipeline builds');
}

// ---- the recorder -------------------------------------------------------------------------------------------------------------------

// What the hook's input amounts to: null (the prompt is no go), { record } (written) or { reason } (it reads as a go and nothing was recorded; the hook prints it so Claude presents again).
export function liveDbGoOutcome(input, { home = accountHome(), now = Date.now, io = {} } = {}) {
  try {
    const go = parseGo(input?.prompt);
    if (!go) return null;
    if (notOwnerPrompt(input)) return { reason: 'not the owner\'s prompt' };
    const session = String(input?.session_id ?? '');
    if (!SESSION_RE.test(session)) return { reason: 'no session id' };
    const transcript = String(input?.transcript_path ?? '');
    if (notOwnerWords(input, transcript)) return { reason: 'the prompt is not the owner\'s own words (a notice, a peer or a scheduled turn)' };
    if (queuedAnswer(input)) return { reason: 'the owner typed it while the agent was still working' };
    const prompt = String(input.prompt);
    if (prompt.length > GO_PROMPT_MAX) return { reason: 'the prompt is too long for a go' };
    const reply = lastReply(transcript, { prompt, skipSynthetic: true, liveDb: true }).text;
    const v = verifyBlock(reply, { home, io });
    if (!v.ok) return { reason: v.reason === NO_BLOCK_REASON ? NO_BLOCK_GO_REASON : v.reason };
    const f = v.fields;
    if (go.op !== f.op) return { reason: `the owner typed a ${go.op} go but the block asks for a ${f.op}` };
    const want = f.op === 'migration' ? f.name : f.sqlSha256.slice(0, 12);
    if (go.arg !== want) return { reason: `the typed "${go.arg}" is not "${want}"` };
    const record = {
      v: 1,
      kind: LIVE_DB_KIND,
      ts: new Date(now()).toISOString(),
      session,
      cwd: typeof input.cwd === 'string' ? input.cwd : null,
      op: f.op,
      projectRef: f.ref,
      sqlSha256: f.sqlSha256,
      name: f.name,
      head: f.head,
      file: f.file,
      repo: f.repo,
      prompt_sha256: createHash('sha256').update(prompt).digest('hex'),
      prompt_id: typeof input.prompt_id === 'string' && input.prompt_id !== '' ? input.prompt_id : null,
      transcript_path: transcript !== '' ? transcript : null,
      prompt,
    };
    const written = appendRecord(home, session, record);
    return written ? { record: written, label: f.label } : { reason: 'the record could not be written' };
  } catch {
    return { reason: 'the recorder failed' };
  }
}

export const recordLiveDbGo = (input, opts) => liveDbGoOutcome(input, opts)?.record ?? null;

// The session's recorded go records the guard may claim from: kind live-db-go, whose prompt_sha256 matches its prompt, deduplicated by prompt_id (a re-delivered hook writes the same
// prompt twice: first wins). `settle` (default false): the guard must not write anything while reading; the apply command passes true so a click still pending is a record before its link is checked (R4-B2). The 2 h age is judged by the claim from the transcript entry's own timestamp, not here.
export function liveDbRecords({ home = accountHome(), session, now = Date.now, settle = false } = {}) {
  const seen = new Set();
  const out = [];
  for (const r of readRecords({ home, session, now, maxAgeMs: READ_WINDOW_MS, settle })) {
    if (r.kind !== LIVE_DB_KIND || typeof r.prompt !== 'string') continue;
    if (createHash('sha256').update(r.prompt).digest('hex') !== r.prompt_sha256) continue;
    if (typeof r.prompt_id === 'string' && r.prompt_id !== '') { if (seen.has(r.prompt_id)) continue; seen.add(r.prompt_id); }
    out.push(r);
  }
  return out;
}
